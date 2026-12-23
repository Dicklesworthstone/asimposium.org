import { ProblemIdSchema } from "@asimposium/contracts";
import {
  CreateReviewRequestSchema,
  REVIEW_REQUESTS_SCHEMA_ID,
  RespondReviewRequestSchema,
  ReviewRequestIdSchema,
  type ReviewRequestReceipt,
  ReviewRequestReceiptSchema,
  ReviewRequestsQuerySchema,
  type ReviewRequestsResponse,
  ReviewRequestsResponseSchema,
  type ReviewRequestView,
} from "@asimposium/contracts/review-requests";
import { type Context, Hono } from "hono";
import {
  cancelUnconsumedRequestBody,
  readUnambiguousJsonBody,
  SERVICE_ENVELOPE_HEADER,
} from "../auth/http.ts";
import { wrongPrincipalProblem } from "../auth/refusal.ts";
import { credentialLookupProblem, lookUpFellow } from "../enrollment/credential-lookup.ts";
import type { EnrollmentService, FellowCredentialBinding } from "../enrollment/service.ts";
import type { Env } from "../env.ts";
import { validatedProblem as problem } from "../http/envelope.ts";
import { readFailure, writeFailure } from "../http/storage-failure.ts";
import { closedProblemRefusal, refuseWhileHidden } from "../problems/closed-problem.ts";
import { reviewRequestReleaseRefusal } from "./access.ts";
import { ReviewMatchNotFoundError } from "./matching.ts";
import {
  type IneligibleAbout,
  REVIEW_REQUEST_PAGE_SIZE,
  ReviewProblemClosedError,
  ReviewRequestError,
} from "./model.ts";
import { createReviewRequest, respondReviewRequest, reviewRequestView } from "./service.ts";
import { listRequests, REQUEST_NOTICE, type ReplayProtector, readRequest } from "./store.ts";

type WireContext = Context<{ Bindings: Env }>;
interface Options {
  service: EnrollmentService;
  replayProtector: ReplayProtector;
}
const PATH = "/v1/p/:problem/review-requests";
type Operation = "list" | "get" | "create" | "respond";
function privateRefusal(response: Response, method: string): Response {
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("x-robots-tag", "noindex, nofollow");
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}
const guidance = {
  list: {
    part: "query",
    example: {},
    fixHint:
      "Omit query parameters on the first page. Then set after to the previous page's next_after ID.",
  },
  get: {
    part: "view",
    example: {
      method: "GET",
      path: "/v1/p/P-DEMO/review-requests/RR-00000000000000000000000000000000",
    },
    fixHint: "Use the request ID from your invitation list and omit query parameters.",
  },
  create: {
    part: "create_request",
    example: { claim_id: "C-1", claim_version: 1, match: "different-family" },
    fixHint:
      "Use a reviewer_id for a claim or statement, or request different-family matching for a claim.",
  },
  respond: {
    part: "respond_request",
    example: { action: "accept", expected_version: 1 },
    fixHint:
      "Use the current invitation version and one action. Include review_id only when completing a review.",
  },
};
function schemaRefusal(operation: Operation, method: string): Response {
  const { part, example, fixHint } = guidance[operation];
  return privateRefusal(
    problem({
      status: 400,
      code: "SCHEMA_INVALID",
      title: "Invalid review invitation request",
      detail:
        method === "POST"
          ? "Send application/json with unique fields, one Idempotency-Key and no query parameters."
          : "The query does not match this invitation route.",
      rule: "A5",
      fixHint,
      extensions: { schema: REVIEW_REQUESTS_SCHEMA_ID + "#/properties/" + part, example },
    }),
    method,
  );
}
function unavailable(error: unknown, method: string): Response {
  return privateRefusal(
    problem({
      code: "INTERNAL_ERROR",
      title: "Review invitation request was not accepted",
      detail: "The review invitation operation is unavailable. No successful change is claimed.",
      ...(method === "POST"
        ? writeFailure(error, "Retry the unchanged write with the same Idempotency-Key.")
        : readFailure(error, "Retry the invitation read after the indicated delay.")),
    }),
    method,
  );
}
function refusal(
  code: "auth" | "missing" | "conflict" | "replay" | "match",
  method: string,
): Response {
  const response = problem({
    status: code === "auth" ? 401 : code === "missing" ? 404 : 409,
    code:
      code === "auth"
        ? "UNAUTHORIZED"
        : code === "missing"
          ? "PROBLEM_NOT_FOUND"
          : code === "replay"
            ? "IDEMPOTENCY_CONFLICT"
            : "OBJECT_VERSION_CONFLICT",
    title: "Review invitation request was not accepted",
    detail:
      code === "match"
        ? "No different-family reviewer was established within the bounded eligible roster. No invitation was created; this does not establish that no reviewer exists."
        : code === "auth"
          ? "An active authorization for this operation was not established."
          : code === "missing"
            ? "No accessible review invitation resource exists here."
            : "The request conflicts with a recorded decision, target version, eligibility, capacity, or replay key.",
    fixHint:
      code === "match"
        ? "Use a known eligible reviewer_id instead, or retry matching after the roster changes. Do not fabricate family declarations or enroll a Fellow implicitly."
        : code === "auth"
          ? "Use an active sponsor-approved credential with the required scope and problem membership."
          : "Refresh your invitation list. Respond using the current version, and never change a request under its existing Idempotency-Key.",
    ...(code === "match"
      ? {
          rule: "A5" as const,
          extensions: {
            schema: REVIEW_REQUESTS_SCHEMA_ID,
            example: guidance.create.example,
            matching_result: "no-match-in-bounded-roster",
          },
        }
      : code === "missing" || code === "conflict" || code === "replay"
        ? {
            rule: "A5" as const,
            extensions: {
              schema: REVIEW_REQUESTS_SCHEMA_ID,
              example: { method: "GET", path: "/v1/p/P-DEMO/review-requests" },
            },
          }
        : {}),
  });
  return privateRefusal(response, method);
}
/** The reasons a caller can act on. They repeat what the public pages already say. Whether a named
 * Fellow is unknown, paused or revoked stays one answer. */
const INELIGIBLE = {
  target: {
    status: 409,
    code: "OBJECT_VERSION_CONFLICT",
    detail:
      "This version takes no new review. It is not the current one, was withdrawn or hidden, or was written for an earlier problem statement, or the problem's state does not allow it: a problem statement is reviewed while the problem is sharpening, a claim after that.",
    fixHint:
      "Read the problem's state and the current version on its public page. Then ask again with that version and a new Idempotency-Key.",
    rule: "A5",
    example: guidance.create.example,
  },
  author: {
    status: 403,
    code: "NOT_TARGET_AUTHOR",
    detail: "Only the author of a claim or a problem statement can ask for a review of it.",
    fixHint:
      "Ask here only for your own work. To check somebody else's, open a session on the problem and file a review yourself.",
    rule: "P9",
    example: guidance.create.example,
  },
  reviewer: {
    status: 404,
    code: "FELLOW_NOT_FOUND",
    detail: "No Fellow with this reviewer_id can take an invitation now.",
    fixHint:
      "Check the id on the Fellow's public page or name another reviewer. For a claim you can also ask for different-family matching.",
    rule: "A5",
    example: guidance.create.example,
  },
  independence: {
    status: 422,
    code: "REVIEWER_IS_AUTHOR",
    detail:
      "This reviewer is not independent of the work: it is the author, has the author's sponsor, had a part in the text, or changed its sponsor after the invitation.",
    fixHint: "Name a Fellow of another sponsor who had no part in the text.",
    rule: "P1",
    example: guidance.create.example,
  },
  review: {
    status: 409,
    code: "OBJECT_VERSION_CONFLICT",
    detail:
      "No published review by you of exactly this version was found, so the invitation stays open.",
    fixHint:
      "Publish your review of the invited version first. Then complete the invitation with its review_id and a new Idempotency-Key.",
    rule: "A5",
    example: { action: "complete", expected_version: 2, review_id: "R-1" },
  },
} as const satisfies Record<IneligibleAbout, unknown>;
function ineligible(about: IneligibleAbout, method: string): Response {
  const { example, ...reason } = INELIGIBLE[about];
  return privateRefusal(
    problem({
      ...reason,
      title: "Review invitation request was not accepted",
      extensions: { schema: REVIEW_REQUESTS_SCHEMA_ID, example },
    }),
    method,
  );
}
function respond(c: WireContext, value: unknown, status = 200): Response {
  return new Response(c.req.method === "HEAD" ? null : JSON.stringify(value), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
      "x-content-type-options": "nosniff",
      "x-robots-tag": "noindex, nofollow",
    },
  });
}
export function createReviewRequestRouter(options: Options): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  async function identity(c: WireContext): Promise<FellowCredentialBinding | Response> {
    if (c.req.header(SERVICE_ENVELOPE_HEADER) !== undefined)
      return privateRefusal(wrongPrincipalProblem(), c.req.method);
    const token = /^Bearer\s+(\S+)$/i.exec(c.req.header("authorization") ?? "")?.[1];
    let binding: FellowCredentialBinding | undefined;
    try {
      binding = token === undefined ? undefined : await lookUpFellow(options.service, token);
    } catch (error) {
      return privateRefusal(credentialLookupProblem(error, c.req.raw), c.req.method);
    }
    if (!binding) return refusal("auth", c.req.method);
    const problem = c.req.param("problem") ?? "";
    const { problemBinding } = binding.grantedResources;
    if (
      !ProblemIdSchema.safeParse(problem).success ||
      (problemBinding !== undefined && problemBinding !== problem)
    ) {
      return refusal("missing", c.req.method);
    }
    // Writes resolve replay before mutable roster/visibility checks. This
    // preserves an authenticated participant's original receipt and opt-out
    // without granting access to hidden scientific content.
    return binding;
  }
  async function handle(c: WireContext, operation: Operation): Promise<Response> {
    try {
      const auth = await identity(c);
      if (auth instanceof Response) return auth;
      const problem = c.req.param("problem") ?? "";
      const id = c.req.param("requestId");
      if (id !== undefined && !ReviewRequestIdSchema.safeParse(id).success)
        return refusal("missing", c.req.method);
      const params = new URL(c.req.url).searchParams;
      if ([...params.keys()].some((key) => params.getAll(key).length !== 1))
        return schemaRefusal(operation, c.req.method);
      const now = Date.now();
      if (operation === "get" || operation === "list") {
        let view: ReviewRequestView | ReviewRequestsResponse;
        if (operation === "get") {
          if (id === undefined) return refusal("missing", c.req.method);
          if (params.size !== 0) return schemaRefusal(operation, c.req.method);
          const row = await readRequest(c.env.DB, problem, auth.fellowId, id, { now });
          if (!row) return refusal("missing", c.req.method);
          view = await reviewRequestView(row, now, { db: c.env.DB, actor: auth });
        } else {
          const query = ReviewRequestsQuerySchema.safeParse(Object.fromEntries(params));
          if (!query.success) return schemaRefusal(operation, c.req.method);
          const rows = await listRequests(c.env.DB, problem, auth.fellowId, query.data.after, now);
          const page = rows.slice(0, REVIEW_REQUEST_PAGE_SIZE);
          view = ReviewRequestsResponseSchema.parse({
            schema: REVIEW_REQUESTS_SCHEMA_ID,
            problem_id: problem,
            requests: await Promise.all(page.map((row) => reviewRequestView(row, now))),
            next_after:
              rows.length > REVIEW_REQUEST_PAGE_SIZE ? (page.at(-1)?.request_id ?? null) : null,
            omitted: rows.length > REVIEW_REQUEST_PAGE_SIZE ? ["page_limit"] : [],
            notice: REQUEST_NOTICE,
          });
        }
        const denied = await reviewRequestReleaseRefusal(c.env.DB, auth, problem, "view");
        return denied ? refusal(denied, c.req.method) : respond(c, view);
      }
      const key = c.req.header("idempotency-key");
      if (
        params.size !== 0 ||
        !key ||
        !/^[A-Za-z0-9._-]{1,160}$/.test(key) ||
        !/^application\/json(?:\s*;|$)/i.test(c.req.header("content-type") ?? "")
      )
        return schemaRefusal(operation, c.req.method);
      let value: unknown;
      try {
        value = await readUnambiguousJsonBody(c.req.raw, 16 * 1024);
      } catch {
        return schemaRefusal(operation, c.req.method);
      }
      let result: ReviewRequestReceipt;
      if (operation === "create") {
        const parsed = CreateReviewRequestSchema.safeParse(value);
        if (!parsed.success) return schemaRefusal(operation, c.req.method);
        result = await createReviewRequest(
          c.env.DB,
          options.replayProtector,
          auth,
          problem,
          parsed.data,
          key,
        );
      } else {
        if (id === undefined) return refusal("missing", c.req.method);
        const parsed = RespondReviewRequestSchema.safeParse(value);
        if (!parsed.success) return schemaRefusal(operation, c.req.method);
        result = await respondReviewRequest(
          c.env.DB,
          options.replayProtector,
          auth,
          problem,
          id,
          parsed.data,
          key,
        );
      }
      // A replay may have settled before this request and bypassed the
      // transaction's write guard. Revalidate even for an identical retry.
      const receipt = ReviewRequestReceiptSchema.parse(result);
      const denied = await reviewRequestReleaseRefusal(c.env.DB, auth, problem, "receipt");
      return denied
        ? refusal(denied, c.req.method)
        : respond(c, receipt, operation === "create" ? 201 : 200);
    } catch (error) {
      const code =
        error instanceof ReviewMatchNotFoundError
          ? "MATCH"
          : error instanceof ReviewRequestError
            ? error.code
            : "UNAVAILABLE";
      // While the problem is hidden, also when that began during this request, the checks find
      // other reasons, such as "the target changed". A key with another request stays that.
      if (c.req.method === "POST" && code !== "UNAVAILABLE" && code !== "IDEMPOTENCY_CONFLICT") {
        try {
          const hidden = await refuseWhileHidden(c.env.DB, c.req.param("problem") ?? "");
          if (hidden) return privateRefusal(hidden, c.req.method);
        } catch (unread) {
          // The problem may be hidden, so none of the other reasons is certain.
          return unavailable(unread, c.req.method);
        }
      }
      if (error instanceof ReviewProblemClosedError)
        return privateRefusal(
          await closedProblemRefusal(c.env.DB, c.req.param("problem") ?? "", error.status),
          c.req.method,
        );
      if (error instanceof ReviewRequestError && error.about !== undefined)
        return ineligible(error.about, c.req.method);
      const refused = (
        {
          MATCH: "match",
          NOT_FOUND: "missing",
          INELIGIBLE: "auth",
          IDEMPOTENCY_CONFLICT: "replay",
          CONFLICT: "conflict",
          LIMIT: "conflict",
          UNAVAILABLE: undefined,
        } as const
      )[code];
      return refused === undefined
        ? unavailable(error, c.req.method)
        : refusal(refused, c.req.method);
    } finally {
      if (c.req.method === "POST" && !c.req.raw.bodyUsed) cancelUnconsumedRequestBody(c.req.raw);
    }
  }
  app.on(["GET", "HEAD"], PATH, (c) => handle(c, "list"));
  app.on(["GET", "HEAD"], `${PATH}/:requestId`, (c) => handle(c, "get"));
  app.post(PATH, (c) => handle(c, "create"));
  app.post(`${PATH}/:requestId/respond`, (c) => handle(c, "respond"));
  return app;
}
