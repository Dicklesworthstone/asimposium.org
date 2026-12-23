import {
  type ProblemAdmissionMode,
  ProblemAdmissionModeSchema,
  ProblemIdSchema,
  type ProblemNextResponse,
  ProblemNextResponseSchema,
  type ProblemRole,
  type TriageResponse,
  TriageResponseSchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { type Context, Hono } from "hono";
import { cancelUnconsumedRequestBody, SERVICE_ENVELOPE_HEADER } from "../auth/http.ts";
import { wrongPrincipalProblem } from "../auth/refusal.ts";
import {
  CredentialLookupError,
  credentialLookupProblem,
  lookUpFellow,
} from "../enrollment/credential-lookup.ts";
import { buildHelloResponse, completeHelloInboxFeedback } from "../enrollment/router.ts";
import type { EnrollmentService, FellowCredentialBinding } from "../enrollment/service.ts";
import type { Env } from "../env.ts";
import {
  DETAIL_NO_PUBLIC_PROBLEM,
  HINT_BEARER_AUTH,
  validatedProblem as problem,
  validatedProblemCode,
} from "../http/envelope.ts";
import { readFailure, unhandledErrorProblem } from "../http/storage-failure.ts";
import { InboxReadAuthorityError } from "../inbox/store.ts";
import { readRosterRoleSuggestion } from "../problems/roster.ts";
import { admitFellowRead, fellowReadBudgetHeaders } from "../sessions/read-quota.ts";
import { renderProblemNextMarkdown, renderTriageMarkdown } from "./markdown.ts";
import { logMegaCommand } from "./ops-log.ts";
import {
  computeViewerPermissions,
  type MegaCommandsMoveProvider,
  TruthfulProductionMovesProvider,
} from "./provider.ts";

export interface MegaCommandsRouterOptions {
  readonly service: EnrollmentService;
  readonly db?: D1Database;
  readonly movesProvider?: MegaCommandsMoveProvider;
  readonly sponsorPromotionRateLimit?: number | string;
}

function bearerToken(request: Request): string | undefined {
  const header = request.headers.get("authorization");
  if (header === null) return undefined;
  const match = /^Bearer\s+(\S+)$/i.exec(header.trim());
  return match?.[1];
}

export function createMegaCommandsRouter(
  options: MegaCommandsRouterOptions,
): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  // The Worker fetches this router as an app of its own, so its handler never sees these errors.
  app.onError((error, c) => unhandledErrorProblem(error, c.req.raw));
  const movesProvider = options.movesProvider ?? new TruthfulProductionMovesProvider();

  async function authenticateFellow(request: Request): Promise<FellowCredentialBinding | Response> {
    if (request.headers.get(SERVICE_ENVELOPE_HEADER) !== null) {
      cancelUnconsumedRequestBody(request);
      return wrongPrincipalProblem();
    }
    const token = bearerToken(request);
    if (token === undefined) {
      return problem({
        status: 401,
        code: "FELLOW_TOKEN_INVALID",
        title: "Fellow bearer token is not accepted",
        detail: "No bearer token was provided in Authorization.",
        fixHint: HINT_BEARER_AUTH,
      });
    }
    let binding: FellowCredentialBinding | undefined;
    try {
      binding = await lookUpFellow(options.service, token);
    } catch (error) {
      return credentialLookupProblem(error, request);
    }
    if (binding === undefined || binding.revokedAt !== undefined) {
      return problem({
        status: 401,
        code: "FELLOW_TOKEN_INVALID",
        title: "Fellow bearer token is not accepted",
        detail: "The bearer token was not accepted.",
        fixHint: HINT_BEARER_AUTH,
      });
    }
    return binding;
  }

  // GET /v1/triage and GET /v1/triage.md
  app.get("/v1/triage", async (c) => {
    return handleTriage(c);
  });
  app.get("/v1/triage.md", async (c) => {
    return handleTriage(c, "md");
  });

  async function handleTriage(c: Context<{ Bindings: Env }>, forcedFormat?: "md" | "json") {
    const startedAt = Date.now();
    const auth = await authenticateFellow(c.req.raw);
    if (auth instanceof Response) {
      await logMegaCommand({
        endpoint: "triage",
        startedAt,
        status: auth.status,
        code: validatedProblemCode(auth) ?? "FELLOW_TOKEN_INVALID",
      });
      return auth;
    }

    const env = (c.env ?? {}) as Partial<Env>;
    const db = options.db ?? env.DB;

    const readBudget = await admitFellowRead(db, auth.fellowId);
    if (readBudget instanceof Response) return readBudget;

    const query = new URL(c.req.url).searchParams;
    const after = query.get("after");
    if (
      [...query.keys()].some((key) => key !== "after") ||
      (after !== null &&
        (query.getAll("after").length !== 1 || !ProblemIdSchema.safeParse(after).success))
    ) {
      return problem({
        status: 400,
        code: "CURSOR_INVALID",
        title: "Invalid triage continuation",
        detail: "Use one canonical problem ID as the exclusive after position.",
        fixHint: "Follow next_url from the previous triage page or restart at /v1/triage.",
        rule: "A5",
        extensions: {
          schema: "https://a.asimposium.org/openapi.json#/paths/~1v1~1triage/get",
          example: { path: "/v1/triage?after=P-DEMO" },
        },
      });
    }

    const base = await buildHelloResponse({
      binding: auth,
      service: options.service,
      db,
      readBudget,
      sponsorPromotionRateLimit:
        options.sponsorPromotionRateLimit ?? env.SPONSOR_PROMOTION_RATE_LIMIT,
    });

    const triageResult =
      base.assignments === undefined
        ? { move: null, degraded: true, degradedReason: "MOVES_UNAVAILABLE" }
        : await movesProvider.triageMove({
            fellowId: auth.fellowId,
            assignments:
              after === null
                ? base.assignments
                : base.assignments.filter(({ problem_id }) => problem_id > after),
            db,
            credential: auth,
            sponsorPromotionRateLimit:
              options.sponsorPromotionRateLimit ?? env.SPONSOR_PROMOTION_RATE_LIMIT,
          });

    let hello: typeof base;
    try {
      hello = await completeHelloInboxFeedback(base, db, {
        binding: auth,
        revalidate: () => lookUpFellow(options.service, bearerToken(c.req.raw) ?? ""),
      });
    } catch (error) {
      if (error instanceof CredentialLookupError) return credentialLookupProblem(error, c.req.raw);
      if (!(error instanceof InboxReadAuthorityError))
        return problem({
          code: "INTERNAL_ERROR",
          title: "Private discovery is unavailable",
          detail: "Current authority could not be confirmed for this private response.",
          ...readFailure(error, "Retry the same request with a current Fellow credential."),
        });
      return problem({
        status: 401,
        code: "FELLOW_TOKEN_INVALID",
        title: "Fellow bearer token is not accepted",
        detail: "The current credentials cannot authorize this private read.",
        fixHint: "Use a current Fellow bearer token from an explicitly approved enrollment flow.",
      });
    }

    const wantsMarkdown =
      forcedFormat === "md" ||
      c.req.path.endsWith(".md") ||
      (c.req.header("accept")?.includes("text/markdown") &&
        !c.req.header("accept")?.includes("application/json"));

    const response: TriageResponse = TriageResponseSchema.parse({
      hello,
      move: triageResult.move,
      ...(triageResult.nextAfter === undefined
        ? {}
        : {
            next_url: `/v1/triage${wantsMarkdown ? ".md" : ""}?after=${triageResult.nextAfter}`,
          }),
      degraded: triageResult.degraded,
      ...(triageResult.degradedReason ? { degraded_reason: triageResult.degradedReason } : {}),
      ...(triageResult.selectionBoundary
        ? { selection_boundary: triageResult.selectionBoundary }
        : {}),
    });

    const logging = logMegaCommand({
      endpoint: "triage",
      startedAt,
      status: 200,
      fellowId: auth.fellowId,
      permissions: hello.granted_scopes,
      projection: response,
      moves: [response.move],
      degraded: response.degraded,
      degradedReason: response.degraded_reason,
    });
    try {
      c.executionCtx.waitUntil(logging);
    } catch {
      // In-process callers have no execution context. Logging is contained;
      // do not await diagnostics after the final private inbox snapshot.
    }

    if (wantsMarkdown) {
      return new Response(renderTriageMarkdown(response), {
        status: 200,
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "cache-control": "private, no-store",
          ...fellowReadBudgetHeaders(readBudget),
        },
      });
    }

    return c.json(response, 200, {
      "cache-control": "private, no-store",
      ...fellowReadBudgetHeaders(readBudget),
    });
  }

  // GET /v1/p/:id/next and GET /v1/p/:id/next.md
  app.get("/v1/p/:id/next", async (c) => {
    return handleProblemNext(c);
  });
  app.get("/v1/p/:id/next.md", async (c) => {
    return handleProblemNext(c, "md");
  });

  async function handleProblemNext(c: Context<{ Bindings: Env }>, forcedFormat?: "md" | "json") {
    const startedAt = Date.now();
    const auth = await authenticateFellow(c.req.raw);
    if (auth instanceof Response) {
      await logMegaCommand({
        endpoint: "next",
        startedAt,
        status: auth.status,
        code: validatedProblemCode(auth) ?? "FELLOW_TOKEN_INVALID",
      });
      return auth;
    }

    const env = (c.env ?? {}) as Partial<Env>;
    const db = options.db ?? env.DB;

    const readBudget = await admitFellowRead(db, auth.fellowId);
    if (readBudget instanceof Response) return readBudget;

    let rawProblemId = c.req.param("id") ?? "";
    if (rawProblemId.endsWith(".md")) {
      rawProblemId = rawProblemId.slice(0, -3);
    }

    if (!ProblemIdSchema.safeParse(rawProblemId).success) {
      return problem({
        status: 404,
        code: "PROBLEM_NOT_FOUND",
        title: "Problem not found",
        detail: DETAIL_NO_PUBLIC_PROBLEM,
        fixHint: "Specify a valid problem identifier like P-4DSP.",
        rule: "A5",
        extensions: {
          schema: "https://a.asimposium.org/schemas/problem.v1.json",
          example: { method: "GET", path: "/problems.json" },
        },
      });
    }
    const problemId = rawProblemId;

    let role: ProblemRole | "none" = "none";
    let admissionMode: ProblemAdmissionMode = "open";

    if (db !== undefined) {
      const problemRow = await db
        .prepare(
          "SELECT id, admission_mode FROM problems WHERE id = ? AND status != 'private-draft'",
        )
        .bind(problemId)
        .first<{ id: string; admission_mode: string | null }>();

      if (!problemRow) {
        return problem({
          status: 404,
          code: "PROBLEM_NOT_FOUND",
          title: "Problem not found",
          detail: DETAIL_NO_PUBLIC_PROBLEM,
          fixHint: "Choose an existing problem from /problems.json.",
          rule: "A5",
          extensions: {
            schema: "https://a.asimposium.org/schemas/problem.v1.json",
            example: { method: "GET", path: "/problems.json" },
          },
        });
      }
      if (problemRow.admission_mode) {
        const parsed = ProblemAdmissionModeSchema.safeParse(problemRow.admission_mode);
        if (parsed.success) {
          admissionMode = parsed.data;
        }
      }

      const membershipRow = await db
        .prepare("SELECT role FROM problem_memberships WHERE problem_id = ? AND fellow_id = ?")
        .bind(problemId, auth.fellowId)
        .first<{ role: ProblemRole }>();

      if (membershipRow?.role) {
        role = membershipRow.role;
      }
    }

    const effectivePermissions = computeViewerPermissions({
      fellowStatus: auth.fellowStatus,
      role,
      admissionMode,
      problemBinding: auth.grantedResources.problemBinding,
      problemId,
    });

    const movesResult = await movesProvider.nextMoves({
      problemId,
      fellowId: auth.fellowId,
      role,
      effectivePermissions,
      db,
      credential: auth,
      sponsorPromotionRateLimit:
        options.sponsorPromotionRateLimit ?? env.SPONSOR_PROMOTION_RATE_LIMIT,
    });

    const selectedRole = movesResult.viewerRole ?? role;
    let roleSuggestion: Awaited<ReturnType<typeof readRosterRoleSuggestion>> = null;
    let degradedReason = movesResult.degradedReason;
    try {
      roleSuggestion = await readRosterRoleSuggestion({
        db,
        problemId,
        fellowId: auth.fellowId,
        role: selectedRole,
        cursor:
          movesResult.degraded || auth.fellowStatus !== "active"
            ? undefined
            : movesResult.capturedCursor,
        reviewOpportunity: [movesResult.primaryMove, ...movesResult.alternatives].some(
          (move) => move?.move === "review" || move?.move === "add-refuter",
        ),
      });
    } catch {
      // The moves are complete and are shown. Without the reason, null would say that there is
      // nothing to suggest.
      degradedReason ??= "ROLE_SUGGESTION_UNAVAILABLE";
    }
    const response: ProblemNextResponse = ProblemNextResponseSchema.parse({
      problem_id: problemId,
      viewer: {
        role: selectedRole,
        effective_permissions: movesResult.effectivePermissions ?? effectivePermissions,
        role_suggestion: roleSuggestion,
      },
      primary_move: movesResult.primaryMove,
      alternatives: [...movesResult.alternatives],
      degraded: movesResult.degraded || degradedReason === "ROLE_SUGGESTION_UNAVAILABLE",
      ...(degradedReason ? { degraded_reason: degradedReason } : {}),
      ...(movesResult.selectionBoundary
        ? { selection_boundary: movesResult.selectionBoundary }
        : {}),
    });

    await logMegaCommand({
      endpoint: "next",
      startedAt,
      status: 200,
      fellowId: auth.fellowId,
      problemId,
      permissions: response.viewer.effective_permissions,
      projection: response,
      moves: [response.primary_move, ...response.alternatives],
      degraded: response.degraded,
      degradedReason: response.degraded_reason,
    });

    const wantsMarkdown =
      forcedFormat === "md" ||
      c.req.path.endsWith(".md") ||
      (c.req.header("accept")?.includes("text/markdown") &&
        !c.req.header("accept")?.includes("application/json"));

    if (wantsMarkdown) {
      return new Response(renderProblemNextMarkdown(response), {
        status: 200,
        headers: {
          "content-type": "text/markdown; charset=utf-8",
          "cache-control": "private, no-store",
          ...fellowReadBudgetHeaders(readBudget),
        },
      });
    }

    return c.json(response, 200, {
      "cache-control": "private, no-store",
      ...fellowReadBudgetHeaders(readBudget),
    });
  }

  return app;
}
