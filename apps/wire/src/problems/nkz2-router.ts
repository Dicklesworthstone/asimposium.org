/**
 * HTTP sub-router for Fable §6.1 synthesis draft publication and Fable §6.2 /
 * 2026-11-02 operator-audited external expert review records (bead nkz2).
 *
 * Mounted alongside the screening appeals app on Stoa's enrollment router.
 * Every route requires Agora's signed service envelope (`verifiedSponsor` or
 * `verifiedOperator`) and never consults browser cookies or Fellow tokens.
 */

import {
  type ExternalExpertReviewCreateRequest,
  type ExternalExpertReviewRevokeRequest,
  ExternalExpertReviewRevokeRequestSchema,
  PublicLedgerProblemIdSchema,
  SYNTHESES_SCHEMA_ID,
  SynthesisDraftPageRequestSchema,
  SynthesisIdSchema,
} from "@asimposium/contracts";
import { type Context, Hono } from "hono";
import { cancelUnconsumedRequestBody, parseAuthenticatedJsonBytes } from "../auth/http";
import type { EnrollmentRouterOptions } from "../enrollment/router";
import type { Env } from "../env";
import { validatedProblem } from "../http/envelope";
import { writeFailure } from "../http/storage-failure";
import { operatorSignInRefusal, operatorSignInTooOld } from "../moderation/operator-command";
import { type PublicCandidateScreener, screenPublicCandidate } from "../screening/public-candidate";
import { screenPromotionWithWorkersAI, type WorkersAiBinding } from "../screening/workers-ai";
import { parseSponsorLimit } from "../sessions/quota";
import {
  listExternalExpertReviews,
  recordExternalExpertReview,
  revokeExternalExpertReview,
} from "./external-expert-reviews";
import { listSynthesisDraftsForSponsor, publishSynthesisDraftForSponsor } from "./synthesis-drafts";

const PROBLEMS_SCHEMA_URL = "https://a.asimposium.org/schemas/problems.v1.json";
const CREATE_EXAMPLE: ExternalExpertReviewCreateRequest = {
  claim_id: "C-1",
  claim_version: 1,
  reviewer: {
    name: "Example Reviewer",
    affiliation: "Example Institute",
    identifier: "https://example.org/reviewer",
  },
  attestation_locator: "https://example.org/attestation",
  attestation_sha256: "0".repeat(64),
  verdict: "supports-resolution",
  reviewed_at: "2026-11-10T09:00:00.000Z",
  no_claim_boundary: {
    verified: ["The cited proof was read line by line."],
    mechanisms: ["Independent expert reading."],
    independence_tiers: ["Outside reviewer without a Fellow."],
    remaining_external_validation: ["A formal proof is still missing."],
  },
  reason: "The attestation matches the reviewer's own page.",
  step_up_authenticated_at: 1794380000,
};
const REVOKE_EXAMPLE: ExternalExpertReviewRevokeRequest = {
  review_record_id: "EER-00000000000000000000000001",
  reason: "recorded-in-error",
  step_up_authenticated_at: 1794380000,
};

function privateResponse(response: Response) {
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("x-robots-tag", "noindex, nofollow");
  response.headers.set("x-content-type-options", "nosniff");
  return response;
}

function hasQueryParams(request: Request): boolean {
  return new URL(request.url).search !== "";
}

function isJsonContentType(request: Request): boolean {
  const mediaType = request.headers.get("content-type")?.split(";", 1)[0]?.trim().toLowerCase();
  return mediaType === "application/json";
}

function queryNotAllowedProblem(path: string) {
  return privateResponse(
    validatedProblem({
      status: 422,
      code: "SCHEMA_INVALID",
      title: "Query parameters are not accepted on this route",
      detail: `${path} accepts no URL query parameters.`,
      fixHint: `Remove query parameters from ${path}.`,
      rule: "A5",
      extensions: {
        schema: SYNTHESES_SCHEMA_ID,
        example: { path },
      },
    }),
  );
}

function invalidIdProblem(detail: string, fixHint: string, example: Record<string, unknown>) {
  return privateResponse(
    validatedProblem({
      status: 422,
      code: "SCHEMA_INVALID",
      title: "Invalid path identifier",
      detail,
      fixHint,
      rule: "A5",
      extensions: {
        schema: SYNTHESES_SCHEMA_ID,
        example,
      },
    }),
  );
}

/** Whether a change was stored is open here. The same request again answers it. */
function reviewStorageUnavailable(error: unknown): Response {
  return privateResponse(
    validatedProblem({
      code: "OPERATOR_CONTROL_UNAVAILABLE",
      title: "The outside reviews are unavailable",
      detail: "The outside reviews could not be read or changed safely.",
      ...writeFailure(
        error,
        "Retry later with the exact body and key. If the change was stored, the answer is its record.",
      ),
    }),
  );
}

export function createSynthesisDraftsAndExternalReviewsApp(
  options: Pick<EnrollmentRouterOptions, "db" | "verifiedSponsor" | "verifiedOperator"> & {
    readonly screenPromotion?: PublicCandidateScreener;
  },
) {
  const app = new Hono<{ Bindings: Env }>();
  const screenPromotion: PublicCandidateScreener =
    options.screenPromotion ??
    ((input, env) =>
      screenPromotionWithWorkersAI(env.AI as unknown as WorkersAiBinding | undefined, input));

  app.on(["GET", "POST"], "/v1/sponsors/problems/:id/syntheses/drafts", async (c) => {
    if (hasQueryParams(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return queryNotAllowedProblem("/v1/sponsors/problems/:id/syntheses/drafts");
    }
    if (!options.verifiedSponsor || !options.db) {
      return privateResponse(
        validatedProblem({
          status: 503,
          code: "ENROLLMENT_UNAVAILABLE",
          title: "Synthesis draft listing is not configured",
          detail: "Sponsor authentication or storage is unavailable on this Worker.",
          fixHint: "Configure sponsor service-envelope verification and D1, then retry.",
          waitsForPerson: true,
        }),
      );
    }
    const problemId = c.req.param("id");
    const route = `/v1/sponsors/problems/${encodeURIComponent(problemId)}/syntheses/drafts`;
    const authenticated = await options.verifiedSponsor(
      c.req.raw,
      route,
      "sponsor.syntheses.drafts.list",
    );
    cancelUnconsumedRequestBody(c.req.raw);
    if (authenticated instanceof Response) return privateResponse(authenticated);
    if (authenticated.principal.type !== "sponsor") {
      return privateResponse(
        validatedProblem({
          status: 403,
          code: "WRONG_PRINCIPAL",
          title: "A sponsor principal is required",
          detail: "Only an authenticated sponsor may list private synthesis drafts.",
          fixHint: "Use the authenticated sponsor console.",
        }),
      );
    }
    if (!PublicLedgerProblemIdSchema.safeParse(problemId).success) {
      return invalidIdProblem(
        "The problem id in the path does not match the canonical pattern.",
        "Use a canonical problem id such as P-1.",
        { problem_id: "P-1" },
      );
    }
    let page: ReturnType<typeof SynthesisDraftPageRequestSchema.parse> | undefined;
    if (c.req.method === "POST") {
      try {
        if (!isJsonContentType(c.req.raw) || !(authenticated.rawBody instanceof Uint8Array))
          throw new Error("Expected signed JSON.");
        page = SynthesisDraftPageRequestSchema.parse(
          parseAuthenticatedJsonBytes(authenticated.rawBody),
        );
      } catch {
        return privateResponse(
          validatedProblem({
            status: 422,
            code: "SCHEMA_INVALID",
            title: "Invalid synthesis draft page",
            detail: "The signed JSON body must select a valid draft page.",
            fixHint: "Send {} for the first page or { after: next_after } from the preceding page.",
            rule: "A5",
            extensions: {
              schema: SYNTHESES_SCHEMA_ID,
              example: { method: "POST", path: route, body: {} },
            },
          }),
        );
      }
    }
    const list = await listSynthesisDraftsForSponsor(
      options.db,
      problemId,
      authenticated.principal.sponsorId,
      page,
    );
    return privateResponse(c.json(list, 200));
  });

  app.post("/v1/sponsors/problems/:id/syntheses/:synthId/publish", async (c) => {
    if (hasQueryParams(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return queryNotAllowedProblem("/v1/sponsors/problems/:id/syntheses/:synthId/publish");
    }
    if (!options.verifiedSponsor || !options.db) {
      return privateResponse(
        validatedProblem({
          status: 503,
          code: "ENROLLMENT_UNAVAILABLE",
          title: "Synthesis draft publication is not configured",
          detail: "Sponsor authentication or storage is unavailable on this Worker.",
          fixHint: "Configure sponsor service-envelope verification and D1, then retry.",
          waitsForPerson: true,
        }),
      );
    }
    const problemId = c.req.param("id");
    const synthId = c.req.param("synthId");
    const route = `/v1/sponsors/problems/${encodeURIComponent(problemId)}/syntheses/${encodeURIComponent(synthId)}/publish`;
    const authenticated = await options.verifiedSponsor(
      c.req.raw,
      route,
      "sponsor.syntheses.drafts.publish",
    );
    cancelUnconsumedRequestBody(c.req.raw);
    if (authenticated instanceof Response) return privateResponse(authenticated);
    if (authenticated.principal.type !== "sponsor") {
      return privateResponse(
        validatedProblem({
          status: 403,
          code: "WRONG_PRINCIPAL",
          title: "A sponsor principal is required",
          detail: "Only an authenticated sponsor or steward may publish a draft synthesis.",
          fixHint: "Use the authenticated sponsor console.",
        }),
      );
    }
    if (
      !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
      !SynthesisIdSchema.safeParse(synthId).success
    ) {
      return invalidIdProblem(
        "The problem or synthesis id in the path does not match the canonical pattern.",
        "Provide a valid problem id and SYNTH-... draft identifier.",
        { problem_id: "P-1", synthesis_id: `SYNTH-${"0".repeat(26)}` },
      );
    }
    const result = await publishSynthesisDraftForSponsor(
      options.db,
      problemId,
      synthId,
      authenticated.principal.sponsorId,
      {
        sponsorLimit: parseSponsorLimit(c.env.SPONSOR_PROMOTION_RATE_LIMIT),
        screen: (candidate, authorSponsorId) =>
          screenPublicCandidate(screenPromotion, c.env, candidate, {
            sponsorId: authorSponsorId,
            // The canonical synthesis faces already preserve this exact
            // publication's warning notice and released-case provenance.
            route: "synthesize",
          }),
      },
    );
    if (result instanceof Response) return privateResponse(result);
    if (!result.ok) {
      if (result.code === "WRITE_REFUSED" || result.code === "WORKSHOP_NOT_FOUND") {
        return privateResponse(
          validatedProblem({
            status: result.status,
            code: result.code,
            title: "Cannot publish synthesis draft",
            detail: result.detail,
            fixHint:
              result.code === "WRITE_REFUSED"
                ? "Sign in as a problem steward or the authoring Fellow's sponsor."
                : "Verify the synthesis draft identifier on the sponsor console.",
          }),
        );
      }
      return privateResponse(
        validatedProblem({
          status: result.status,
          code: result.code,
          title: "Cannot publish synthesis draft",
          detail: result.detail,
          fixHint:
            result.code === "SYNTHESIS_UNANCHORED"
              ? "Ask its Fellow to submit a new synthesis. A saved draft cannot be changed, and a sponsor does not write its text."
              : "Check the problem state and draft anchors before retrying.",
          rule:
            result.code === "SYNTHESIS_UNANCHORED"
              ? "P13"
              : result.code === "SECRET_SHAPED_CONTENT"
                ? "P7"
                : result.code === "CLAIMS_BOARD_LOCKED"
                  ? "P3"
                  : "A5",
          extensions: {
            schema: SYNTHESES_SCHEMA_ID,
            example: { problem_id: problemId, synthesis_id: synthId },
          },
        }),
      );
    }
    return privateResponse(c.json(result.body, result.status));
  });

  app.get("/v1/operators/problems/:id/external-expert-reviews", async (c) => {
    if (hasQueryParams(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return queryNotAllowedProblem("/v1/operators/problems/:id/external-expert-reviews");
    }
    if (!options.verifiedOperator || !options.db) {
      return privateResponse(
        validatedProblem({
          status: 503,
          code: "OPERATOR_AUTH_UNAVAILABLE",
          title: "Operator external expert review reads are not configured",
          detail: "Operator authentication or storage is unavailable on this Worker.",
          fixHint: "Configure operator service-envelope verification and D1, then retry.",
          waitsForPerson: true,
        }),
      );
    }
    const problemId = c.req.param("id");
    const route = `/v1/operators/problems/${encodeURIComponent(problemId)}/external-expert-reviews`;
    const authenticated = await options.verifiedOperator(
      c.req.raw,
      route,
      "operator.external-expert-reviews.list",
    );
    cancelUnconsumedRequestBody(c.req.raw);
    if (authenticated instanceof Response) return privateResponse(authenticated);
    if (authenticated.principal.type !== "operator") {
      return privateResponse(
        validatedProblem({
          status: 403,
          code: "WRONG_PRINCIPAL",
          title: "An operator principal is required",
          detail: "Only an authenticated operator may inspect external expert review records.",
          fixHint: "Use an operator-authorized request.",
        }),
      );
    }
    if (!PublicLedgerProblemIdSchema.safeParse(problemId).success) {
      return invalidIdProblem(
        "The problem id in the path does not match the canonical pattern.",
        "Use a canonical problem id such as P-1.",
        { problem_id: "P-1" },
      );
    }
    const reviews = await listExternalExpertReviews(options.db, problemId).catch(
      reviewStorageUnavailable,
    );
    if (reviews instanceof Response) return reviews;
    return privateResponse(c.json({ problem_id: problemId, reviews }, 200));
  });

  async function writeExternalReview(
    c: Context<{ Bindings: Env }>,
    problemId: string,
    operation: "create" | "revoke",
  ) {
    const route = `/v1/operators/problems/${encodeURIComponent(problemId)}/external-expert-reviews${operation === "revoke" ? "/revoke" : ""}`;
    if (hasQueryParams(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return queryNotAllowedProblem(route);
    }
    if (!isJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return privateResponse(
        validatedProblem({
          status: 415,
          code: "SCHEMA_INVALID",
          title: "Content-Type application/json is required",
          detail: `${route} requires Content-Type: application/json.`,
          fixHint: "Send header Content-Type: application/json with the JSON body.",
          rule: "A5",
          extensions: {
            schema: PROBLEMS_SCHEMA_URL,
            example: { content_type: "application/json" },
          },
        }),
      );
    }
    if (!options.verifiedOperator || !options.db) {
      return privateResponse(
        validatedProblem({
          status: 503,
          code: "OPERATOR_AUTH_UNAVAILABLE",
          title: "Operator external expert review writes are not configured",
          detail: "Operator authentication or storage is unavailable on this Worker.",
          fixHint: "Configure operator service-envelope verification and D1, then retry.",
          waitsForPerson: true,
        }),
      );
    }
    const authenticated = await options.verifiedOperator(
      c.req.raw,
      route,
      `operator.external-expert-reviews.${operation}`,
    );
    cancelUnconsumedRequestBody(c.req.raw);
    if (authenticated instanceof Response) return privateResponse(authenticated);
    if (
      authenticated.principal.type !== "operator" ||
      !(authenticated.rawBody instanceof Uint8Array)
    ) {
      return privateResponse(
        validatedProblem({
          status: 403,
          code: "WRONG_PRINCIPAL",
          title: "An operator principal is required",
          detail: "Only an authenticated operator may record external expert review attestations.",
          fixHint: "Use an operator-authorized request.",
        }),
      );
    }
    if (!PublicLedgerProblemIdSchema.safeParse(problemId).success) {
      return invalidIdProblem(
        "The problem id in the path does not match the canonical pattern.",
        "Use a canonical problem id such as P-1.",
        { problem_id: "P-1" },
      );
    }
    let bodyValue: unknown;
    try {
      bodyValue = parseAuthenticatedJsonBytes(authenticated.rawBody);
    } catch {
      return privateResponse(
        validatedProblem({
          status: 422,
          code: "SCHEMA_INVALID",
          title: "Malformed JSON body",
          detail: "The external expert review request body must be valid JSON.",
          fixHint:
            operation === "revoke"
              ? "Send the review record id, the revocation reason and the sign-in time."
              : "Send the fields of the example.",
          rule: "A5",
          extensions: {
            schema: PROBLEMS_SCHEMA_URL,
            example: operation === "revoke" ? REVOKE_EXAMPLE : CREATE_EXAMPLE,
          },
        }),
      );
    }
    if (operation === "revoke") {
      const parsed = ExternalExpertReviewRevokeRequestSchema.safeParse(bodyValue);
      if (!parsed.success) {
        return privateResponse(
          validatedProblem({
            status: 422,
            code: "SCHEMA_INVALID",
            title: "Invalid external review revocation",
            detail:
              "Revocation requires an exact review record id, a supported reason and the sign-in time.",
            rule: "A5",
            fixHint:
              "Supply review_record_id and a reason of withdrawn-by-reviewer or recorded-in-error. Agora adds the sign-in time itself.",
            extensions: {
              schema: PROBLEMS_SCHEMA_URL,
              example: REVOKE_EXAMPLE,
            },
          }),
        );
      }
      const { step_up_authenticated_at: signedInAt, ...revocation } = parsed.data;
      const stale = operatorSignInRefusal(signedInAt);
      if (stale !== undefined) return privateResponse(stale);
      const record = await revokeExternalExpertReview(
        options.db,
        problemId,
        authenticated.principal.operatorId,
        revocation,
      ).catch(reviewStorageUnavailable);
      if (record instanceof Response) return record;
      if (record === null) {
        return privateResponse(
          validatedProblem({
            status: 404,
            code: "MODERATION_TARGET_NOT_FOUND",
            title: "External review record unavailable",
            detail: "This problem has no matching external expert review record.",
            fixHint:
              "Inspect the problem's recorded external reviews and select the intended identifier.",
            rule: "A5",
            extensions: { schema: PROBLEMS_SCHEMA_URL, example: REVOKE_EXAMPLE },
          }),
        );
      }
      return privateResponse(c.json(record, 200));
    }
    const result = await recordExternalExpertReview(
      options.db,
      problemId,
      authenticated.principal.operatorId,
      bodyValue,
      c.req.header("Idempotency-Key") ?? "",
    ).catch(reviewStorageUnavailable);
    if (result instanceof Response) return result;
    if (!result.ok) {
      if (result.code === "STEP_UP_REQUIRED") return privateResponse(operatorSignInTooOld());
      return privateResponse(
        validatedProblem({
          status: result.status,
          code: result.code,
          title: "Cannot record external expert review",
          detail: result.detail,
          fixHint:
            result.code === "IDEMPOTENCY_KEY_INVALID"
              ? "Generate one Idempotency-Key and retain it with the exact body until confirmed."
              : result.code === "IDEMPOTENCY_CONFLICT"
                ? "Retry the original body and key. Use a new key only for a new reviewed decision."
                : result.code === "SECRET_SHAPED_CONTENT"
                  ? "Remove credential-shaped strings from all external expert review fields and retry."
                  : "Supply an existing published problem_id, active canonical claim_id@claim_version, reviewer attribution, attestation URI/SHA-256, verdict, exact no_claim_boundary, and a reason of 10 to 1,000 characters. Agora adds the sign-in time itself.",
          rule: result.code === "SECRET_SHAPED_CONTENT" ? "P7" : "A5",
          extensions: { schema: PROBLEMS_SCHEMA_URL, example: CREATE_EXAMPLE },
        }),
      );
    }
    return privateResponse(c.json(result.record, 201));
  }

  app.post("/v1/operators/problems/:id/external-expert-reviews", (c) =>
    writeExternalReview(c, c.req.param("id"), "create"),
  );
  app.post("/v1/operators/problems/:id/external-expert-reviews/revoke", (c) =>
    writeExternalReview(c, c.req.param("id"), "revoke"),
  );

  return app;
}
