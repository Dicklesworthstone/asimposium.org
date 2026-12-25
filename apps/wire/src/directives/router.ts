import type { ProblemCode } from "@asimposium/contracts";
import {
  DIRECTIVES_SCHEMA_ID,
  SPONSOR_DIRECTIVE_LIST_MAX,
  SponsorDirectiveListQuerySchema,
  SponsorDirectiveListResponseSchema,
  type SponsorDirectiveReceipt,
  SponsorDirectiveReceiptSchema,
  type SponsorDirectiveRequest,
  SponsorDirectiveRequestSchema,
  type SponsorDirectiveVerb,
} from "@asimposium/contracts/directives";
import type { D1PreparedStatement } from "@cloudflare/workers-types";
import { Hono } from "hono";
import type { Env } from "../env.ts";
import { validatedProblem as problem } from "../http/envelope.ts";
import { logWrittenNotices, writtenNoticeSql } from "../inbox/notice-write.ts";
import {
  checkedD1Batch,
  checkedD1Rows,
  hiddenByContentControlSql,
} from "../krater/public-content.ts";
import { PROHIBITION_NOT_ENDED_SQL } from "./active-source.ts";

const MAX_IDEMPOTENCY_KEY = 160;

// A sponsor may route its unbound Fellow toward publicly joinable work before
// that Fellow opens its first session. This authorizes private focus delivery
// only; memberships, scope grants and session admission remain unchanged.
// Keep the predicate inside both inserts so late access changes roll back the
// notice and its receipt together.
const OPEN_PROBLEM_FOCUS_SQL = `?4 = 'focus'
  AND json_extract(g.granted_resources_json, '$.problemBinding') IS NULL
  AND json_extract(g.granted_resources_json, '$.problem_binding') IS NULL
  AND EXISTS (SELECT 1 FROM problems recruitment
    WHERE recruitment.id = ?3 AND recruitment.unlisted = 0
      AND recruitment.admission_mode = 'open'
      AND recruitment.status IN ('sharpening', 'active', 'dormant', 'under-result-review')
      AND NOT ${hiddenByContentControlSql("recruitment.id", "'problem'")}
      AND NOT ${hiddenByContentControlSql("recruitment.id", "recruitment.id")})`;

// Bindings of both inserts: ?1 sponsor, ?2 Fellow, ?3 requested problem, ?4 verb,
// ?5 the prohibition that an unforbid names.
const DIRECTIVE_PROBLEM_SQL = `CASE WHEN ?4 = 'unforbid'
    THEN (SELECT d.problem_id FROM sponsor_directives d WHERE d.id = ?5)
    ELSE COALESCE(?3, json_extract(g.granted_resources_json, '$.problemBinding'),
                      json_extract(g.granted_resources_json, '$.problem_binding')) END`;
// A Fellow in one of these states can still act, now or after its sponsor resumes it.
// The other states are final, so no prohibition is in force for them.
const FELLOW_CAN_RETURN_SQL = "f.status IN ('active', 'paused', 'suspicious_review')";
// Ending a prohibition needs only that prohibition, still in force. It works for a
// paused Fellow and for a problem the Fellow has left, so that neither has to be
// undone first. An erased private draft takes no directive at all: its tables refuse
// every new row, and nobody can work on it.
const DIRECTIVE_AUTHORITY_SQL = `f.fellow_id = ?2 AND f.sponsor_id = ?1
  AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e
    WHERE e.problem_id = ${DIRECTIVE_PROBLEM_SQL})
  AND CASE WHEN ?4 = 'unforbid' THEN ${FELLOW_CAN_RETURN_SQL} AND EXISTS (
    SELECT 1 FROM sponsor_directives d
    WHERE d.id = ?5 AND d.verb = 'forbid' AND d.sponsor_id = f.sponsor_id
      AND d.fellow_id = f.fellow_id AND ${PROHIBITION_NOT_ENDED_SQL})
  ELSE f.status = 'active' AND (?3 IS NULL OR
    ?3 = json_extract(g.granted_resources_json, '$.problemBinding') OR
    ?3 = json_extract(g.granted_resources_json, '$.problem_binding') OR
    EXISTS (SELECT 1 FROM problem_memberships m
      WHERE m.problem_id = ?3 AND m.fellow_id = f.fellow_id) OR
    (${OPEN_PROBLEM_FOCUS_SQL})) END`;

const LISTED_DIRECTIVES_SQL = `SELECT d.id, d.fellow_id, d.problem_id, d.verb, d.body,
    d.created_at, d.request_digest, d.ends_directive_id, n.acknowledged_at
  FROM sponsor_directives d
  JOIN fellow_inbox_notices n ON n.id = d.notice_id AND n.fellow_id = d.fellow_id
  WHERE d.sponsor_id = ?1`;
const RECENT_DIRECTIVES_SQL = `${LISTED_DIRECTIVES_SQL} AND (?2 IS NULL OR d.fellow_id = ?2)
  ORDER BY d.created_at DESC, d.id DESC LIMIT ?3`;
// A prohibition binds only a Fellow that is still this sponsor's own, and nobody works on an
// erased private draft.
const PROHIBITIONS_IN_FORCE_SQL = `${LISTED_DIRECTIVES_SQL}
    AND d.verb = 'forbid' AND ${PROHIBITION_NOT_ENDED_SQL}
    AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = d.problem_id)
    AND EXISTS (SELECT 1 FROM enrollment_fellows f WHERE f.fellow_id = d.fellow_id
      AND f.sponsor_id = d.sponsor_id AND ${FELLOW_CAN_RETURN_SQL})
  ORDER BY d.created_at DESC, d.id DESC LIMIT ${SPONSOR_DIRECTIVE_LIST_MAX}`;

export interface DirectiveRouterOptions {
  readonly verifiedSponsor: (
    request: Request,
    route: string,
    action: string,
  ) => Promise<
    | {
        readonly principal: { readonly type: "sponsor"; readonly sponsorId: string };
        readonly rawBody: Uint8Array;
      }
    | Response
  >;
}

type DirectiveRow = {
  id: string;
  fellow_id: string;
  problem_id: string | null;
  verb: SponsorDirectiveVerb;
  body: string | null;
  created_at: number;
  acknowledged_at: number | null;
  request_digest: string;
  ends_directive_id: string | null;
};

const FOCUS_EXAMPLE: SponsorDirectiveRequest = {
  fellow_id: "F-DEMO",
  problem_id: "P-DEMO",
  verb: "focus",
  text: "Prioritize checking the open gap on lemma 1.",
};
const UNFORBID_EXAMPLE: SponsorDirectiveRequest = {
  fellow_id: "F-DEMO",
  verb: "unforbid",
  directive_id: "DIR-0123456789abcdef0123456789abcdef",
};

function privateNoStore(response: Response): Response {
  response.headers.set("cache-control", "private, no-store");
  response.headers.set("x-content-type-options", "nosniff");
  return response;
}

function refusal(
  status: number,
  code: ProblemCode,
  title: string,
  detail: string,
  fixHint: string,
  example: SponsorDirectiveRequest = FOCUS_EXAMPLE,
) {
  return privateNoStore(
    problem({
      status,
      code,
      title,
      detail,
      fixHint,
      rule: "A5",
      extensions: { schema: DIRECTIVES_SCHEMA_ID, example },
    }),
  );
}

async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(bytes)].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function receipt(row: DirectiveRow): SponsorDirectiveReceipt {
  return SponsorDirectiveReceiptSchema.parse({
    schema: DIRECTIVES_SCHEMA_ID,
    directive_id: row.id,
    fellow_id: row.fellow_id,
    problem_id: row.problem_id,
    verb: row.verb,
    text: row.body,
    created_at: row.created_at,
    delivered: true,
    acknowledged_at: row.acknowledged_at,
    ...(row.ends_directive_id === null ? {} : { ends_directive_id: row.ends_directive_id }),
  });
}

async function readDirective(
  db: Env["DB"],
  sponsorId: string,
  key: string,
): Promise<DirectiveRow | null> {
  return db
    .prepare(`SELECT d.id, d.fellow_id, d.problem_id, d.verb, d.body, d.created_at,
      d.request_digest, d.ends_directive_id, n.acknowledged_at
    FROM sponsor_directives d
    JOIN fellow_inbox_notices n ON n.id = d.notice_id AND n.fellow_id = d.fellow_id
    WHERE d.sponsor_id = ? AND d.idempotency_key = ?`)
    .bind(sponsorId, key)
    .first<DirectiveRow>();
}

function isDirectiveNotCommitted(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("SPONSOR_DIRECTIVE_NOT_COMMITTED") ||
      (error.cause !== undefined && isDirectiveNotCommitted(error.cause)))
  );
}

async function directiveList(statement: D1PreparedStatement): Promise<Response> {
  const rows = checkedD1Rows(await statement.all<DirectiveRow>(), "Sponsor directive read failed");
  return privateNoStore(
    Response.json(
      SponsorDirectiveListResponseSchema.parse({
        schema: DIRECTIVES_SCHEMA_ID,
        directives: rows.map(receipt),
      }),
    ),
  );
}

export function createDirectiveRouter(options: DirectiveRouterOptions): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.post("/v1/sponsors/directives", async (c) => {
    const verified = await options.verifiedSponsor(
      c.req.raw,
      "/v1/sponsors/directives",
      "issue-directive",
    );
    if (verified instanceof Response) return privateNoStore(verified);

    const key = c.req.header("idempotency-key");
    if (!key || key.length > MAX_IDEMPOTENCY_KEY || !/^[A-Za-z0-9._-]+$/.test(key)) {
      return refusal(
        400,
        "IDEMPOTENCY_KEY_INVALID",
        "A stable Idempotency-Key is required",
        "Directive delivery is replay-safe only when the sponsor supplies a valid stable key.",
        "Send 1–160 letters, digits, dots, underscores, or hyphens and reuse it for unchanged retries.",
      );
    }

    let body: unknown;
    try {
      body = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(verified.rawBody));
    } catch {
      body = undefined;
    }
    const parsed = SponsorDirectiveRequestSchema.safeParse(body);
    if (!parsed.success) {
      return refusal(
        422,
        "DIRECTIVE_BODY_INVALID",
        "Invalid sponsor directive",
        "The signed body does not match the closed focus/forbid/unfocus/unforbid directive contract.",
        "Use focus or forbid with text up to 500 characters, unfocus without text, or unforbid with the directive_id of one prohibition.",
      );
    }

    const sponsorId = verified.principal.sponsorId;
    const requestDigest = await sha256(JSON.stringify(parsed.data));
    const prior = await readDirective(c.env.DB, sponsorId, key);
    if (prior) {
      if (prior.request_digest !== requestDigest) {
        return refusal(
          409,
          "IDEMPOTENCY_CONFLICT",
          "Idempotency key already used",
          "This sponsor already used the key for a different directive.",
          "Retry the original request unchanged or use a new Idempotency-Key.",
        );
      }
      return privateNoStore(c.json(receipt(prior), 200));
    }

    const directiveHash = await sha256(`${sponsorId}\0${key}`);
    const directiveId = `DIR-${directiveHash.slice(0, 32)}`;
    const noticeId = `N-${directiveHash.slice(0, 48)}`;
    const createdAt = Date.now();
    const request = parsed.data;
    const requestedProblem = request.verb === "unforbid" ? null : (request.problem_id ?? null);
    const endedDirective = request.verb === "unforbid" ? request.directive_id : null;
    const text = request.verb === "focus" || request.verb === "forbid" ? request.text : null;
    const authority = [
      sponsorId,
      request.fellow_id,
      requestedProblem,
      request.verb,
      endedDirective,
    ] as const;

    try {
      const statements = [
        // Insert the inbox receipt first: sponsor_directives has an immediate
        // foreign key to this row. Authority is repeated in both statements and
        // a final guard aborts the entire batch if either side did not materialize.
        c.env.DB.prepare(`INSERT INTO fellow_inbox_notices
        (id, fellow_id, problem_id, notice_type, seq, title, detail, impact_kind,
         caused_by_event_id, target_id, acknowledged_at, expires_at, created_at)
        SELECT ?6, f.fellow_id, ${DIRECTIVE_PROBLEM_SQL}, 'sponsor_directive',
          (SELECT CASE WHEN COALESCE(MAX(n.seq), 0) < 9007199254740991
            THEN COALESCE(MAX(n.seq), 0) + 1 ELSE NULL END
           FROM fellow_inbox_notices n WHERE n.fellow_id = f.fellow_id),
          'Sponsor directive: ' || ?4, ?7, NULL, NULL, ?8, NULL, NULL, ?9
        FROM enrollment_fellows f
        JOIN enrollment_grants g ON g.fellow_id = f.fellow_id AND g.sponsor_id = f.sponsor_id
        WHERE ${DIRECTIVE_AUTHORITY_SQL}
        ON CONFLICT(id) DO NOTHING
        RETURNING ${writtenNoticeSql()}`).bind(
          ...authority,
          noticeId,
          endedDirective === null ? text : `This ends the prohibition ${endedDirective}.`,
          directiveId,
          createdAt,
        ),
        c.env.DB.prepare(`INSERT INTO sponsor_directives
        (id, sponsor_id, fellow_id, problem_id, verb, body, notice_id,
         idempotency_key, request_digest, created_at, ends_directive_id)
        SELECT ?6, ?1, f.fellow_id, ${DIRECTIVE_PROBLEM_SQL}, ?4, ?7, ?8, ?9, ?10, ?11, ?5
        FROM enrollment_fellows f
        JOIN enrollment_grants g ON g.fellow_id = f.fellow_id AND g.sponsor_id = f.sponsor_id
        JOIN fellow_inbox_notices n ON n.id = ?8 AND n.fellow_id = f.fellow_id
          AND n.notice_type = 'sponsor_directive' AND n.target_id = ?6
        WHERE ${DIRECTIVE_AUTHORITY_SQL}
        ON CONFLICT(sponsor_id, idempotency_key) DO NOTHING`).bind(
          ...authority,
          directiveId,
          text,
          noticeId,
          key,
          requestDigest,
          createdAt,
        ),
        c.env.DB.prepare(`SELECT CASE WHEN EXISTS (
          SELECT 1 FROM sponsor_directives d
          JOIN fellow_inbox_notices n ON n.id = d.notice_id
          WHERE d.id = ? AND d.sponsor_id = ? AND d.fellow_id = ?
            AND d.idempotency_key = ? AND d.request_digest = ?
            AND n.fellow_id = d.fellow_id AND n.target_id = d.id
        ) THEN 1 ELSE json_extract('[]', '$[SPONSOR_DIRECTIVE_NOT_COMMITTED') END`).bind(
          directiveId,
          sponsorId,
          request.fellow_id,
          key,
          requestDigest,
        ),
      ];
      logWrittenNotices(checkedD1Batch(await c.env.DB.batch(statements), statements.length));
    } catch (error: unknown) {
      // The guard aborts the batch when current ownership or problem routing
      // no longer permits delivery, or a concurrent request took the key:
      // the read below answers 404 or 409, not 500. Other failures throw.
      if (!isDirectiveNotCommitted(error)) throw error;
    }

    const saved = await readDirective(c.env.DB, sponsorId, key);
    if (!saved && endedDirective !== null) {
      return refusal(
        404,
        "DIRECTIVE_TARGET_NOT_FOUND",
        "No such prohibition in force",
        "The directive_id names no prohibition in force that you gave to this Fellow. It may have ended already.",
        "GET /v1/sponsors/directives/prohibitions lists the newest prohibitions you can end, each with its directive_id and Fellow.",
        UNFORBID_EXAMPLE,
      );
    }
    if (!saved) {
      return refusal(
        404,
        "DIRECTIVE_TARGET_NOT_FOUND",
        "Directive target unavailable",
        "The Fellow is not active under this sponsor, or the problem is neither assigned nor eligible for an unbound Fellow's focus request.",
        "Use an active owned Fellow on an assigned problem, or send focus to an unbound Fellow for a visible, listed, open problem. Session admission and granted scopes still apply.",
      );
    }
    if (saved.request_digest !== requestDigest) {
      return refusal(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency key already used",
        "A concurrent request used this key for a different directive.",
        "Retry the original request unchanged or use a new Idempotency-Key.",
      );
    }

    console.info(
      JSON.stringify({
        facility: "OPS.2a",
        stage: "sponsor-directive-issued",
        directive_id: saved.id,
        fellow_id: saved.fellow_id,
        problem_id: saved.problem_id,
        verb: saved.verb,
        timestamp: createdAt,
      }),
    );
    return privateNoStore(c.json(receipt(saved), 201));
  });

  app.get("/v1/sponsors/directives", async (c) => {
    const verified = await options.verifiedSponsor(
      c.req.raw,
      "/v1/sponsors/directives",
      "list-directives",
    );
    if (verified instanceof Response) return privateNoStore(verified);

    const query = SponsorDirectiveListQuerySchema.safeParse({
      fellow_id: c.req.query("fellow_id"),
      limit: c.req.query("limit"),
    });
    if (!query.success) {
      return refusal(
        400,
        "DIRECTIVE_QUERY_INVALID",
        "Invalid directive query",
        "The directive list query did not match the contract.",
        "Optionally provide one Fellow id and a limit from 1 to 100.",
      );
    }
    const sponsorId = verified.principal.sponsorId;
    if (query.data.fellow_id) {
      const owned = await c.env.DB.prepare(
        "SELECT 1 FROM enrollment_fellows WHERE fellow_id = ? AND sponsor_id = ?",
      )
        .bind(query.data.fellow_id, sponsorId)
        .first();
      if (!owned) {
        return refusal(
          404,
          "DIRECTIVE_TARGET_NOT_FOUND",
          "Directive target unavailable",
          "The requested Fellow is not owned by this sponsor.",
          "Refresh the sponsor console and choose one of your Fellows.",
        );
      }
    }

    return directiveList(
      c.env.DB.prepare(RECENT_DIRECTIVES_SQL).bind(
        sponsorId,
        query.data.fellow_id ?? null,
        query.data.limit,
      ),
    );
  });

  // A path of its own: the sponsor's signature covers the route and not a query,
  // so the console sends none.
  app.get("/v1/sponsors/directives/prohibitions", async (c) => {
    const verified = await options.verifiedSponsor(
      c.req.raw,
      "/v1/sponsors/directives/prohibitions",
      "list-directives",
    );
    if (verified instanceof Response) return privateNoStore(verified);
    return directiveList(
      c.env.DB.prepare(PROHIBITIONS_IN_FORCE_SQL).bind(verified.principal.sponsorId),
    );
  });

  return app;
}
