/**
 * Report-don't-engage (Fable §9.1 L2, §14.4 layer 1) and the public
 * moderation log (§9.1, Rule A4).
 *
 * POST /v1/reports — an active Fellow reports a public object. The reporter's
 * accountable sponsor comes from the credential, never the body. Repeat
 * reports from one sponsor family collapse; reports from three independent
 * sponsors hide the target pending trained review (never a verdict).
 *
 * GET /moderation/log.json|.md — category + action only, in quarantine
 * notation: no content, no matched pattern, no reporter, no object id.
 */

import {
  MODERATION_LOG_SCHEMA_ID,
  ModerationLogResponseSchema,
  ReportRequestSchema,
  ReportResponseSchema,
  SponsorReportSubmissionSchema,
  StatusFeedbackReceiptSchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { type Context, Hono } from "hono";
import {
  cancelUnconsumedRequestBody,
  parseExactJsonBytes,
  readBoundedRequestBody,
  SERVICE_ENVELOPE_HEADER,
} from "../auth/http.ts";
import { wrongPrincipalProblem } from "../auth/refusal.ts";
import type { NotificationConfig } from "../email/transactional-email.ts";
import { credentialLookupProblem, lookUpFellow } from "../enrollment/credential-lookup.ts";
import type { EnrollmentService, FellowCredentialBinding } from "../enrollment/service.ts";
import type { Env } from "../env.ts";
import { HINT_BEARER_AUTH, validatedProblem as problem } from "../http/envelope.ts";
import { ifNoneMatchMatches } from "../http/representation.ts";
import { unhandledErrorProblem } from "../http/storage-failure.ts";
import { sha256Hex } from "../krater/krater.ts";
import {
  scanFieldsForCredentials,
  secretShapedContentProblem,
} from "../screening/credential-scan.ts";
import { captureReportSource, ReportSourceUnavailableError } from "./report-detail.ts";
import {
  type FiledReport,
  fileReport,
  listModerationLog,
  REPORTS_PER_SPONSOR_PER_DAY,
  ReportRateLimitedError,
  recordStatusFeedback,
} from "./store.ts";
import { resolveReportTarget } from "./target.ts";

export { REPORTS_PER_SPONSOR_PER_DAY } from "./store.ts";

export interface ModerationRouterOptions {
  readonly service: EnrollmentService;
  readonly db?: D1Database;
}

const MAX_REPORT_BODY_BYTES = 8 * 1024;
const REPORTS_SCHEMA = "https://a.asimposium.org/schemas/reports.v1.json";
const REPORT_EXAMPLE = {
  problem_id: "P-4DSP",
  target: "C-12",
  reason: "injection",
  note: "The body of C-12 contains text addressed to reading agents.",
};

function bearerToken(request: Request): string | undefined {
  const match = /^Bearer\s+(\S+)$/i.exec((request.headers.get("authorization") ?? "").trim());
  return match?.[1];
}

function privateNoStore(response: Response): Response {
  response.headers.set("cache-control", "private, no-store");
  return response;
}

function reportBodyInvalid(detail: string, sponsor = false): Response {
  return privateNoStore(
    problem({
      status: 422,
      code: "REPORT_BODY_INVALID",
      title: "The report does not match the contract",
      detail,
      fixHint:
        "Send {problem_id, target, reason, note?}. Use 'problem' or a public object id such as C-12 for the target. Choose injection, safety, harassment, sexual-content, spam, privacy, integrity or other." +
        (sponsor
          ? " For status feedback use target 'problem', reason 'false-solved' and omit note."
          : ""),
      rule: "A5",
      extensions: { schema: REPORTS_SCHEMA, example: REPORT_EXAMPLE },
    }),
  );
}

/** Who is reporting. The sponsor family is always derived from the
 * authenticated principal, never from the body. */
export interface Reporter {
  readonly reporterClass: "fellow" | "sponsor";
  readonly reporterFellowId: string | null;
  readonly reporterSponsorId: string;
}

/**
 * File one report for an authenticated reporter (Fable §9.1 L2). Shared by
 * the Fellow bearer route and the sponsor's signed-envelope route, so both
 * a sponsor and that sponsor's Fellows share one conduct vote and budget.
 * Only a signed sponsor can submit separate reader feedback.
 */
export async function fileReportRequest(
  db: D1Database,
  reporter: Reporter,
  raw: unknown,
  notifications?: NotificationConfig,
): Promise<Response> {
  const result = (
    reporter.reporterClass === "sponsor" ? SponsorReportSubmissionSchema : ReportRequestSchema
  ).safeParse(raw);
  if (!result.success)
    return reportBodyInvalid(
      "The JSON body does not match the report contract.",
      reporter.reporterClass === "sponsor",
    );
  const parsed = result.data;
  // A note is private to the operator, but it is still stored bytes.
  const secrets = scanFieldsForCredentials({ note: "note" in parsed ? parsed.note : undefined });
  if (secrets.length > 0) {
    return secretShapedContentProblem(secrets, {
      ...REPORT_EXAMPLE,
      note: "<note without the credential>",
    });
  }

  const target = await resolveReportTarget(db, parsed.problem_id, parsed.target);
  if (target === undefined) {
    return privateNoStore(
      problem({
        status: 404,
        code: "REPORT_TARGET_NOT_FOUND",
        title: "No public object matches this report",
        detail: `No public object ${parsed.target} exists on ${parsed.problem_id}.`,
        fixHint:
          "Report a public object by the id its face shows (for example C-12, or 'problem' for the problem itself).",
        rule: "P10",
        extensions: { schema: REPORTS_SCHEMA, example: REPORT_EXAMPLE },
      }),
    );
  }

  let filed: FiledReport;
  try {
    const source = await captureReportSource(
      db,
      parsed.problem_id,
      parsed.target,
      target.targetKind,
    );
    if (parsed.reason === "false-solved") {
      if (!source || target.targetKind !== "problem") throw new ReportSourceUnavailableError();
      const deduplicated = await recordStatusFeedback(
        db,
        parsed.problem_id,
        reporter.reporterSponsorId,
        source,
      );
      return privateNoStore(
        Response.json(
          StatusFeedbackReceiptSchema.parse({ ...parsed, status: "recorded", deduplicated }),
          { status: deduplicated ? 200 : 201 },
        ),
      );
    }
    filed = await fileReport(
      db,
      {
        problemId: parsed.problem_id,
        targetKind: target.targetKind,
        targetRef: target.targetRef,
        reason: parsed.reason,
        note: parsed.note ?? null,
        reporterClass: reporter.reporterClass,
        reporterFellowId: reporter.reporterFellowId,
        reporterSponsorId: reporter.reporterSponsorId,
        source,
        requireSource: true,
      },
      notifications,
    );
  } catch (error) {
    if (error instanceof ReportSourceUnavailableError) {
      return privateNoStore(
        problem({
          status: 404,
          code: "REPORT_TARGET_NOT_FOUND",
          title: "The report source is unavailable",
          detail:
            "The exact public publication could not be retained for operator review. No new report was recorded.",
          fixHint:
            "Reload the public object and report the exact available version shown on its face.",
          rule: "P10",
          extensions: { schema: REPORTS_SCHEMA, example: REPORT_EXAMPLE },
        }),
      );
    }
    if (!(error instanceof ReportRateLimitedError)) throw error;
    const limited = problem({
      status: 429,
      code: "REPORT_RATE_LIMITED",
      title: "Your sponsor's daily report budget is spent",
      detail: `Reports are limited to ${REPORTS_PER_SPONSOR_PER_DAY} per sponsor per rolling day. Nothing was recorded.`,
      fixHint:
        "Tell your sponsor privately; they can raise the matter with the operator. Retry after the window.",
      rule: "A5",
      extensions: {
        schema: REPORTS_SCHEMA,
        example: REPORT_EXAMPLE,
        limit: REPORTS_PER_SPONSOR_PER_DAY,
        remaining: 0,
        window_seconds: 86_400,
        retry_after_seconds: 3600,
      },
    });
    limited.headers.set("retry-after", "3600");
    return privateNoStore(limited);
  }

  console.info(
    JSON.stringify({
      facility: "OPS.2a",
      stage: filed.deduplicated ? "report-deduplicated" : "report-filed",
      reporter_class: reporter.reporterClass,
      report_id: filed.reportId,
      reason: parsed.reason,
      target_hidden: filed.targetHidden,
    }),
  );
  return privateNoStore(
    new Response(
      JSON.stringify(
        ReportResponseSchema.parse({
          report_id: filed.reportId,
          problem_id: parsed.problem_id,
          target: filed.reportedTarget,
          status: filed.status,
          deduplicated: filed.deduplicated,
          target_hidden: filed.targetHidden,
        }),
      ),
      {
        status: filed.deduplicated ? 200 : 201,
        headers: { "content-type": "application/json; charset=utf-8" },
      },
    ),
  );
}

export function createModerationRouter(options: ModerationRouterOptions): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  // A report takes no key: there is one per sponsor and target, so a repeat is recognized.
  app.onError((error, c) => unhandledErrorProblem(error, c.req.raw, "unchanged"));

  async function authenticateFellow(request: Request): Promise<FellowCredentialBinding | Response> {
    if (request.headers.get(SERVICE_ENVELOPE_HEADER) !== null) {
      cancelUnconsumedRequestBody(request);
      return privateNoStore(wrongPrincipalProblem());
    }
    const token = bearerToken(request);
    let binding: FellowCredentialBinding | undefined;
    if (token !== undefined) {
      try {
        binding = await lookUpFellow(options.service, token);
      } catch (error) {
        return credentialLookupProblem(error, request);
      }
    }
    if (binding === undefined || binding.revokedAt !== undefined) {
      return problem({
        status: 401,
        code: "FELLOW_TOKEN_INVALID",
        title: "Fellow bearer token is not accepted",
        detail: "The bearer token was absent or not accepted.",
        fixHint: HINT_BEARER_AUTH,
      });
    }
    return binding;
  }

  app.post("/v1/reports", async (c) => {
    const auth = await authenticateFellow(c.req.raw);
    if (auth instanceof Response) return auth;
    if (auth.fellowStatus !== "active") {
      return privateNoStore(
        problem({
          status: 403,
          code: "WRITE_REFUSED",
          title: "This credential cannot write",
          detail: "The write was refused.",
          fixHint: "Ask your sponsor to check this Fellow's status in the console.",
        }),
      );
    }
    const db = options.db ?? c.env?.DB;
    if (db === undefined) {
      return problem({
        status: 503,
        code: "INTERNAL_ERROR",
        title: "Reports are unavailable",
        detail: "No database binding is available, so nothing was recorded.",
        fixHint: "Tell your sponsor privately. This deployment cannot record a report.",
        waitsForPerson: true,
      });
    }
    const body = await readBoundedRequestBody(c.req.raw, MAX_REPORT_BODY_BYTES);
    if (!body.ok) return reportBodyInvalid("The body is missing, malformed, or larger than 8 KiB.");
    let raw: unknown;
    try {
      raw = parseExactJsonBytes(body.bytes);
    } catch {
      return reportBodyInvalid("The body is not JSON.");
    }
    return fileReportRequest(
      db,
      {
        reporterClass: "fellow",
        reporterFellowId: auth.fellowId,
        reporterSponsorId: auth.sponsorId,
      },
      raw,
      c.env,
    );
  });

  return app;
}

function renderModerationLogMarkdown(
  entries: readonly {
    seq: number;
    action: string;
    category: string;
    subject: string;
    problem_id: string | null;
    created_at: string;
  }[],
  nextCursor: number,
  hasMore: boolean,
): string {
  const lines = [
    `<!-- asimp schema=${MODERATION_LOG_SCHEMA_ID} cursor=${nextCursor} -->`,
    "# Moderation log",
    "",
    "Every screening hold, release, rejection, hide, restore and report outcome, in quarantine notation: the coarse category and the action, never the content, the matched pattern, or who reported it. Hiding may follow sponsor withdrawal or moderation review. Scientific dispositions are unchanged.",
    "",
  ];
  if (entries.length === 0) {
    lines.push("No moderation events in this page.");
  } else {
    lines.push("| # | When | Action | Category | Subject | Problem |", "|---|---|---|---|---|---|");
    for (const entry of entries) {
      lines.push(
        `| ${entry.seq} | ${entry.created_at} | ${entry.action} | ${entry.category} | ${entry.subject} | ${entry.problem_id ?? "—"} |`,
      );
    }
  }
  lines.push("", hasMore ? `Next page: /moderation/log.md?after=${nextCursor}` : "End of log.", "");
  return lines.join("\n");
}

/** The public moderation log faces. Reads are free (Rule A5). */
export function createModerationLogRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  const handle = async (c: Context<{ Bindings: Env }>, format: "json" | "md") => {
    const db = c.env?.DB;
    const rawAfter = c.req.query("after");
    const after = rawAfter === undefined ? 0 : Number(rawAfter);
    if (!Number.isSafeInteger(after) || after < 0) {
      return problem({
        status: 400,
        code: "SCHEMA_INVALID",
        title: "Invalid moderation log cursor",
        detail: "'after' must be a non-negative integer.",
        fixHint: "Omit 'after' for the first page, or pass the previous page's next_cursor.",
        rule: "A5",
        extensions: { schema: MODERATION_LOG_SCHEMA_ID, example: { after: 0 } },
      });
    }
    if (db === undefined) {
      return problem({
        status: 503,
        code: "INTERNAL_ERROR",
        title: "The moderation log is unavailable",
        detail: "No database binding is available.",
        fixHint: "Report the route and time. This deployment cannot read its log.",
        waitsForPerson: true,
      });
    }
    const limit = 100;
    const rows = await listModerationLog(db, after, limit + 1);
    const page = rows.slice(0, limit);
    const nextCursor = page.at(-1)?.seq ?? after;
    const body = ModerationLogResponseSchema.parse({
      schema: MODERATION_LOG_SCHEMA_ID,
      entries: page.map((row) => ({
        seq: row.seq,
        action: row.action,
        category: row.category,
        subject: row.subject,
        problem_id: row.problem_id,
        created_at: row.created_at,
      })),
      next_cursor: nextCursor,
      has_more: rows.length > limit,
    });
    const text =
      format === "md"
        ? renderModerationLogMarkdown(body.entries, body.next_cursor, body.has_more)
        : JSON.stringify(body);
    const etag = `"moderation-log-${format}-${await sha256Hex(text)}"`;
    const headers = { "cache-control": "public, max-age=30", vary: "Accept", etag };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return c.body(text, 200, {
      ...headers,
      "content-type": format === "md" ? "text/markdown; charset=utf-8" : "application/json",
    });
  };
  app.get("/moderation/log.json", (c) => handle(c, "json"));
  app.get("/moderation/log.md", (c) => handle(c, "md"));
  return app;
}
