import {
  PackResponseSchema,
  PackTargetQuerySchema,
  type SessionOpenResponse,
  SessionOpenResponseSchema,
} from "@asimposium/contracts";
import { Hono } from "hono";
import { cancelUnconsumedRequestBody } from "../auth/http.ts";
import { createProtocolConflictRouter } from "../directives/protocol-conflict-router.ts";
import { CredentialLookupError, credentialLookupProblem } from "../enrollment/credential-lookup.ts";
import type { Env } from "../env.ts";
import { validatedProblem } from "../http/envelope.ts";
import { readFailure, unhandledErrorProblem, writeFailure } from "../http/storage-failure.ts";
import { createReviewRequestRouter } from "../review-requests/router.ts";
import { recoverIdleSessionSlots } from "./admission-recovery.ts";
import { createDiscriminationRouter } from "./discrimination-router.ts";
import { createFrictionRouter } from "./friction-router.ts";
import { hypothesisKillAdmissionResponse } from "./hypothesis-kill-admission.ts";
import {
  archivedProblemWriteProblem,
  isArchivedProblemWriteError,
} from "./problem-archive-admission.ts";
import {
  isProblemMembershipAdmissionError,
  problemMembershipAdmissionProblem,
} from "./problem-membership-admission.ts";
import { admitFellowRead, fellowReadBudgetHeaders } from "./read-quota.ts";
import { narrowSessionRefusalSchema } from "./refusal-schema.ts";
import { ReviewPackSelectionError, selectIsolatedReviewPack } from "./review-pack-selection.ts";
import {
  authenticateSessionFellow,
  createSessionRouter as createLedgerSessionRouter,
  type SessionRouterOptions,
} from "./router-core.ts";
import { createScientificWithdrawalRouter } from "./scientific-withdrawal-router.ts";
import { createSponsorLeasesRouter } from "./sponsor-leases.ts";
import { createSponsorWorkshopCursorRouter } from "./sponsor-workshop-cursor.ts";
import { createSponsorWorkshopIndexRouter } from "./sponsor-workshop-index.ts";
import { createSponsorWorkshopRoomTicketRouter } from "./sponsor-workshop-room-ticket.ts";

// Keep every existing session helper/type available to callers and tests. The
// ledger implementation is moved byte-for-byte, not rewritten to add a route.
export * from "./router-core.ts";

/** The pack is already in the answer, so its address comes last and says so: a second
 * read of the same pack would cost the reader what the first one saved. */
function afterEmbeddedPack(
  actions: SessionOpenResponse["next_actions"],
): SessionOpenResponse["next_actions"] {
  const embedded = ({ method, url }: SessionOpenResponse["next_actions"][number]) =>
    method === "GET" && url.endsWith("/pack?profile=working");
  return [
    ...actions.filter((action) => !embedded(action)),
    ...actions.filter(embedded).map((action) => ({
      ...action,
      why: "The answer holds this pack in working_pack; follow its next_actions. Read this address again only for later changes.",
    })),
  ];
}

export function createSessionRouter(options: SessionRouterOptions): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  // For the routers below without an answer of their own to an unexpected error.
  app.onError((error, c) => unhandledErrorProblem(error, c.req.raw));
  // The ledger router installs the narrow schema middleware for session
  // writers. Problem-level review/evidence writers are mounted through this
  // wrapper instead; give their 400/422 contract refusals the same small
  // request slices without changing the underlying authorization or writer.
  app.use("/v1/p/*", narrowSessionRefusalSchema);
  // Writers recover their accepted replay before an uncaught transaction
  // refusal reaches this boundary. Never relabel a successful or uncertain
  // response based on a fresh mutable-state read.
  app.use("/v1/*", async (c, next) => {
    await next();
    if (c.res.status >= 500 && isArchivedProblemWriteError(c.error))
      c.res = archivedProblemWriteProblem();
    if (c.res.status >= 500 && isProblemMembershipAdmissionError(c.error))
      c.res = problemMembershipAdmissionProblem();
  });
  app.use("/v1/sessions", async (c, next) => {
    try {
      await recoverIdleSessionSlots(c.req.raw, c.env?.DB, options.service);
    } catch (error) {
      if (error instanceof CredentialLookupError) return credentialLookupProblem(error, c.req.raw);
      cancelUnconsumedRequestBody(c.req.raw);
      return validatedProblem({
        code: "INTERNAL_ERROR",
        title: "Session recovery is unavailable",
        detail: "Expired work slots could not be reconciled. No new session was opened.",
        ...writeFailure(error, "Retry the unchanged request with the same Idempotency-Key."),
      });
    }
    await next();
    if (
      c.req.method === "POST" &&
      c.res.headers.get("x-asimp-internal-include-pack") === "working"
    ) {
      // Clear from current c.res before replacing so Hono's `set res` header merge never re-attaches it.
      c.res.headers.delete("x-asimp-internal-include-pack");
      const resHeaders = new Headers(c.res.headers);
      resHeaders.delete("x-asimp-internal-include-pack");
      if (c.res.status === 200 || c.res.status === 201) {
        const openedText = await c.res.text();
        try {
          const opened = SessionOpenResponseSchema.parse(JSON.parse(openedText));
          const packUrl = new URL(
            `/v1/sessions/${opened.session_id}/pack?profile=working`,
            c.req.url,
          );
          const packHeaders = new Headers();
          const authHeader = c.req.header("authorization");
          if (authHeader !== undefined) packHeaders.set("authorization", authHeader);
          let execution: Parameters<typeof app.fetch>[2];
          try {
            execution = c.executionCtx;
          } catch {
            execution = undefined;
          }
          const packRes = await app.fetch(
            new Request(packUrl.toString(), { method: "GET", headers: packHeaders }),
            c.env,
            execution,
          );
          if (packRes.status === 200) {
            const packJson = PackResponseSchema.parse(await packRes.json());
            const combined = SessionOpenResponseSchema.parse({
              ...opened,
              next_actions: afterEmbeddedPack(opened.next_actions),
              working_pack: packJson,
            });
            for (const key of [
              "x-asimp-base-digest",
              "ratelimit-limit",
              "ratelimit-remaining",
              "ratelimit-reset",
            ]) {
              const val = packRes.headers.get(key);
              if (val !== null) resHeaders.set(key, val);
            }
            resHeaders.set("cache-control", "private, no-store");
            resHeaders.set("content-type", "application/json; charset=utf-8");
            c.res = new Response(JSON.stringify(combined), {
              status: c.res.status,
              headers: resHeaders,
            });
            return;
          }
          resHeaders.set("x-asimp-include-pack-status", "deferred");
        } catch {
          resHeaders.set("x-asimp-include-pack-status", "deferred");
        }
        c.res = new Response(openedText, {
          status: c.res.status,
          headers: resHeaders,
        });
        return;
      }
      c.res = new Response(c.res.body, {
        status: c.res.status,
        statusText: c.res.statusText,
        headers: resHeaders,
      });
    }
    return;
  });
  // The nested writer first recovers an existing receipt. Only its final
  // uncaught 0099 abort becomes a teaching refusal; an uncertain outcome or a
  // successful replay must not be relabelled by a fresh source-state read.
  app.use("/v1/sessions/:id/hypotheses/:hid/kill", async (c, next) => {
    await next();
    const response = hypothesisKillAdmissionResponse(c.error, c.res, () =>
      validatedProblem({
        status: 422,
        code: "EVIDENCE_BODY_INVALID",
        title: "The elimination no longer has an available refuting source",
        detail:
          "The hypothesis, its cited refuting evidence, or their recorded source identities changed before publication. This attempt was rolled back.",
        fixHint:
          "Fetch current hypothesis and evidence records. Cite available evidence that refutes this exact hypothesis, or stop if the route is already eliminated. Retry unchanged input with the same Idempotency-Key; use a new key only for a deliberately revised request.",
        rule: "P6",
        extensions: {
          schema: "https://a.asimposium.org/schemas/sessions.v1/hypothesis_kill_request.json",
          example: {
            hypothesis_id: "H-1",
            killed_by_evidence_id: "E-1",
            reason: "The recorded observation fires this route's falsifier.",
          },
        },
        headers: { "cache-control": "private, no-store" },
      }),
    );
    if (response !== c.res) c.res = response;
  });
  const ledger = createLedgerSessionRouter(options);
  app.get("/v1/sessions/:id/pack", async (c, next) => {
    const auth = await authenticateSessionFellow(c.req.raw, options.service);
    if (!auth.ok) {
      auth.response.headers.set("cache-control", "private, no-store");
      return auth.response;
    }
    const readBudget = await admitFellowRead(c.env?.DB, auth.binding.fellowId);
    if (readBudget instanceof Response) return readBudget;
    const withBudget = (response: Response): Response => {
      const headers = new Headers(response.headers);
      headers.set("cache-control", "private, no-store");
      for (const [name, value] of Object.entries(fellowReadBudgetHeaders(readBudget)))
        headers.set(name, value);
      return new Response(response.body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    };
    try {
      // A local Hono request may not carry a Worker execution context.
      let execution: Parameters<typeof ledger.fetch>[2];
      try {
        execution = c.executionCtx;
      } catch {
        execution = undefined;
      }
      const response = await selectIsolatedReviewPack(c.req.raw, c.req.param("id"), {
        read: async (request) => ledger.fetch(request, c.env, execution),
        parsePack: (value) => PackResponseSchema.parse(value),
        parseTarget: (value) => PackTargetQuerySchema.parse(value),
      });
      if (response === undefined) {
        await next();
        c.res = withBudget(c.res);
        return c.res;
      }
      return withBudget(response);
    } catch (error) {
      const kind = error instanceof ReviewPackSelectionError ? error.kind : "unavailable";
      if (kind === "unavailable")
        return withBudget(
          validatedProblem({
            code: "INTERNAL_ERROR",
            title: "Review selection is unavailable",
            detail:
              "An isolated review target could not be read safely. No broad review context was returned.",
            ...readFailure(
              error,
              "Retry the unchanged request, or request an isolated review pack with an explicit public claim@version.",
            ),
          }),
        );
      const closed = kind === "problem-closed";
      return withBudget(
        validatedProblem({
          status: 400,
          code: "SCHEMA_INVALID",
          title: closed ? "This problem takes no reviews now" : "An exact review target is needed",
          detail: closed
            ? "No review work is offered on this problem in its present state. An accepted invitation does not change that. No review context was returned."
            : "The bounded authenticated queue did not supply an eligible exact claim version. No broad claims context, private invitations, workshop or handback was returned.",
          fixHint: closed
            ? "Repeating this request will not help. Read /v1/hello for your other assignments, or /reviews.json for problems that still need reviews."
            : "Read this session's review-queue pack or supply profile=review&target=C-1@1 using an actual public claim version. Selection does not reserve work or grant publication permission.",
          rule: "A5",
          extensions: {
            schema: "https://a.asimposium.org/schemas/sessions.v1/pack_target_query.json",
            example: closed
              ? { method: "GET", path: "/reviews.json" }
              : { profile: "review", target: "C-1@1" },
          },
          headers: { "cache-control": "private, no-store" },
        }),
      );
    }
  });
  app.route("/", createSponsorWorkshopCursorRouter(options));
  app.route("/", createSponsorWorkshopRoomTicketRouter(options));
  app.route("/", createSponsorWorkshopIndexRouter(options));
  app.route("/", createSponsorLeasesRouter(options));
  app.route("/", createProtocolConflictRouter(options));
  app.route("/", createScientificWithdrawalRouter(options));
  app.route("/", createReviewRequestRouter(options));
  app.route("/", createFrictionRouter(ledger));
  app.route("/", createDiscriminationRouter(ledger));
  app.route("/", ledger);
  return app;
}
