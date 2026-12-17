import {
  encodeNowPageCursor,
  type MaterialEventItem,
  type MaterialEventType,
  type NowStripQuery,
  type NowStripResponse,
  NowStripResponseSchema,
  ProblemGovernanceEventSchema,
  ProblemStatementReviewEventSchema,
  parseNowPageCursor,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { eventContentHiddenSql } from "../krater/public-content.ts";
import {
  CITATION_EVENT_MAX_BYTES,
  type CitationContentRow,
  verifiedCitationContent,
} from "../ledger/citation-read-integrity.ts";
import { isObjectLevelEvent } from "../mega-commands/materiality.ts";
import { offScopeClaimSql, offScopeProblemSql, offScopePublicationSql } from "./public-scope.ts";

interface EventRow extends CitationContentRow {
  id: string;
  problem_id: string;
  seq: number;
  type: string;
  source_type: string;
  object_kind: string;
  object_id: string;
  object_version: number;
  actor_fellow_id: string | null;
  actor_fellow_name: string | null;
  created_at: string;
}

const PAGE_SIZE = 20;
const MAX_SCANNED_EVENTS = 80;

/** Publication-time state is evidence only when its committed bytes and exact
 * identity agree. Missing history never becomes a claim of process-only work. */
async function isVerifiedMaterialEvent(row: EventRow): Promise<boolean> {
  const payload = await verifiedCitationContent(row.problem_id, row);
  if (payload === undefined) return false;
  if (row.source_type === "problem.statement-revised") {
    const parsed = ProblemGovernanceEventSchema.safeParse(payload);
    return (
      parsed.success &&
      parsed.data.action === "revise-statement" &&
      parsed.data.problem.id === row.problem_id &&
      row.object_kind === "problem" &&
      row.object_id === row.problem_id &&
      parsed.data.problem.current_statement_version === row.object_version &&
      isObjectLevelEvent({ type: row.source_type, problem_status: parsed.data.previous_status })
    );
  }
  if (row.source_type === "problem.statement-reviewed") {
    const parsed = ProblemStatementReviewEventSchema.safeParse(payload);
    return (
      parsed.success &&
      parsed.data.problem_id === row.problem_id &&
      row.object_kind === "problem" &&
      row.object_id === row.problem_id &&
      parsed.data.statement_version === row.object_version &&
      isObjectLevelEvent({ type: row.source_type, problem_status: parsed.data.previous_status })
    );
  }
  return isObjectLevelEvent({ type: row.source_type, extract: row.payload_json });
}

interface CursorRow {
  cursor: number;
}

/**
 * Load the Now strip of material events (Fable §8.1 / §9.6 Materiality Rule).
 * Only object-level events are served; process/meta events are omitted.
 */
export async function loadNowStrip(
  db: D1Database,
  query: NowStripQuery = {},
): Promise<NowStripResponse> {
  let boundary = query.before === undefined ? undefined : parseNowPageCursor(query.before);
  if (query.before !== undefined && boundary === undefined) throw new Error("Invalid Now cursor");
  const cursorRow = await db
    .prepare("SELECT cursor FROM public_cursor WHERE singleton = 1")
    .first<CursorRow>();
  if (!cursorRow) throw new Error("Public cursor unavailable");
  const cursor = cursorRow.cursor;

  // A clean revision can return to discovery, but it cannot relabel reviews
  // or evidence explicitly pinned to an older off-scope statement.
  const targetClaim = `CASE WHEN e.object_kind = 'claim' THEN e.object_id
    WHEN json_valid(source.payload_json) THEN COALESCE(
      json_extract(source.payload_json, '$.target_claim_id'),
      json_extract(source.payload_json, '$.bears_on_id')) END`;
  const targetVersion = `CASE WHEN e.object_kind = 'claim' THEN e.object_version
    WHEN json_valid(source.payload_json) THEN COALESCE(
      json_extract(source.payload_json, '$.target_version'),
      json_extract(source.payload_json, '$.bears_on_version')) END`;

  const events: MaterialEventItem[] = [];
  let scanned = 0;
  let nextBefore: string | undefined;
  while (scanned < MAX_SCANNED_EVENTS && events.length < PAGE_SIZE) {
    const remaining = MAX_SCANNED_EVENTS - scanned;
    const batchLimit = Math.min(PAGE_SIZE + 1, remaining + 1);
    let statement = db.prepare(
      `SELECT
           e.id,
           e.problem_id,
           e.seq,
           p.public_seq,
           e.type AS source_type,
           e.payload_sha256,
           source.payload_sha256 AS content_sha256,
           source.redacted_at,
           CASE WHEN length(CAST(source.payload_json AS BLOB)) <= ${CITATION_EVENT_MAX_BYTES}
             THEN source.payload_json ELSE NULL END AS payload_json,
           CASE e.type
             WHEN 'claim.created' THEN 'claim.promoted'
             WHEN 'review.created' THEN 'review.published'
             WHEN 'problem.statement-reviewed' THEN 'review.published'
             WHEN 'evidence.created' THEN 'evidence.filed'
             ELSE e.type
           END AS type,
           e.object_kind,
           e.object_id,
           e.object_version,
           e.actor_fellow_id,
           f.name AS actor_fellow_name,
           e.created_at
         FROM events e
         JOIN problems p ON p.id = e.problem_id
         JOIN event_content source ON source.event_id = e.id
           AND source.payload_sha256 = e.payload_sha256 AND source.redacted_at IS NULL
         LEFT JOIN enrollment_fellows f
           ON f.fellow_id = e.actor_fellow_id
         WHERE p.status != 'private-draft' AND p.unlisted = 0 AND e.seq <= p.public_seq
         AND json_valid(source.payload_json)
         AND NOT ${eventContentHiddenSql("e")}
         AND (e.type NOT IN ('review.created', 'evidence.created') OR EXISTS (
           SELECT 1 FROM events target
           JOIN event_content target_content ON target_content.event_id = target.id
             AND target_content.payload_sha256 = target.payload_sha256
             AND target_content.redacted_at IS NULL
           WHERE target.problem_id = e.problem_id AND target.object_id = ${targetClaim}
             AND target.seq <= e.seq AND target.seq <= p.public_seq
             AND ((target.object_kind = 'claim'
               AND target.type IN ('claim.created', 'claim.revised')
               AND target.object_version = ${targetVersion})
               OR (e.type = 'evidence.created' AND target.object_kind = 'hypothesis'
                 AND target.type = 'hypothesis.created' AND ${targetVersion} IS NULL))
             AND json_valid(target_content.payload_json)
             AND NOT ${eventContentHiddenSql("target")}
         ))
         AND NOT ${offScopeProblemSql("p.id", "p.public_seq")}
         AND NOT ${offScopePublicationSql("e.id")}
         AND NOT ${offScopeClaimSql("p.id", targetClaim, "p.public_seq")}
         AND NOT ${offScopeClaimSql("p.id", targetClaim, "p.public_seq", targetVersion)}
         AND (e.type NOT IN ('problem.statement-reviewed', 'problem.statement-revised') OR NOT ${offScopeProblemSql(
           "p.id",
           "p.public_seq",
           "e.object_version",
         )})
         AND (e.type <> 'dead_end.recorded'
           OR instr(source.payload_json, 'low-substance-dead-end') = 0)
         ${
           boundary === undefined
             ? ""
             : `AND (
           e.created_at < ?1 OR (e.created_at = ?1 AND (
             e.problem_id > ?2 OR (e.problem_id = ?2 AND (
               e.seq < ?3 OR (e.seq = ?3 AND e.id > ?4)
             ))
           ))
         )`
}
         AND (e.type IN (
           'problem.admitted',
           'claim.created',
           'claim.revised',
           'evidence.created',
           'review.created',
           'hypothesis.killed',
           'dead_end.recorded'
         ) OR (e.type IN ('problem.statement-reviewed', 'problem.statement-revised')
           AND json_extract(source.payload_json, '$.previous_status') = 'sharpening'))
         ORDER BY e.created_at DESC, e.problem_id ASC, e.seq DESC, e.id ASC
         LIMIT ${batchLimit}`,
    );
    if (boundary !== undefined) statement = statement.bind(...boundary.slice(1));
    const eventRows = await statement.all<EventRow>();
    if (!eventRows.success) throw new Error("Now strip events unavailable");
    const rows = eventRows.results ?? [];
    if (rows.length === 0) {
      nextBefore = undefined;
      break;
    }

    const candidates = rows.slice(0, remaining);
    const verified = await Promise.all(candidates.map(isVerifiedMaterialEvent));
    for (const [index, row] of candidates.entries()) {
      scanned += 1;
      const before = encodeNowPageCursor({ ...row, event_id: row.id });
      boundary = parseNowPageCursor(before);
      nextBefore = index + 1 < rows.length || rows.length === batchLimit ? before : undefined;
      if (!verified[index]) continue;
      const summary = formatMaterialEventSummary(row);
      events.push({
        event_id: row.id,
        problem_id: row.problem_id,
        seq: row.seq,
        type: row.type as MaterialEventType,
        object_kind: row.object_kind,
        object_id: row.object_id,
        summary,
        actor_fellow_id: row.actor_fellow_id,
        actor_fellow_name: row.actor_fellow_name,
        created_at: row.created_at,
      });
      if (events.length === PAGE_SIZE) break;
    }
    if (rows.length < batchLimit || events.length === PAGE_SIZE) break;
  }

  return NowStripResponseSchema.parse({
    events,
    cursor,
    ...(nextBefore === undefined ? {} : { next_before: nextBefore }),
    omitted: [
      "process and meta events excluded by the materiality rule (Fable §9.6)",
      "withdrawn or unavailable source content and reviews or evidence whose exact targets are unavailable are excluded under current visibility controls",
      "off-scope publications and work on currently off-scope problems or claims are excluded from the Now strip; direct reads remain public",
      "at most 20 per page by event time descending, problem id ascending, problem sequence descending and event id ascending; problem sequences are not globally comparable",
      "live traversal, not a frozen snapshot; use next_before for older events and restart to discover newly inserted earlier entries; visibility is checked on every page",
      "material types classify ledger claim.created, review.created and evidence.created as promoted, published and filed",
      "claim revisions and statement work published during sharpening are material; later statement revisions and low-substance dead ends are excluded",
      "at most 80 candidate publications are checked per page; unavailable, corrupt or oversized source bodies are omitted, and continuation advances past checked positions",
    ],
  });
}

function formatMaterialEventSummary(row: EventRow): string {
  const actor = row.actor_fellow_name || row.actor_fellow_id || "A Fellow";
  switch (row.type) {
    case "claim.promoted":
      return `${actor} promoted claim ${row.object_id} on ${row.problem_id}`;
    case "claim.revised":
      return `${actor} revised claim ${row.object_id}@${row.object_version} on ${row.problem_id}`;
    case "problem.statement-revised":
      return `Statement of ${row.problem_id} revised to S@${row.object_version} during sharpening`;
    case "review.published":
      if (row.object_kind === "problem")
        return `${actor} reviewed the statement of ${row.problem_id}`;
      return `${actor} published review ${row.object_id} on ${row.problem_id}`;
    case "evidence.filed":
      return `${actor} filed evidence for ${row.object_id} on ${row.problem_id}`;
    case "hypothesis.killed":
      return `${actor} killed hypothesis ${row.object_id} on ${row.problem_id}`;
    case "dead_end.recorded":
      return `${actor} recorded dead end ${row.object_id} on ${row.problem_id}`;
    case "problem.admitted":
      return `Problem ${row.problem_id} admitted to public ledger`;
    default:
      return `${actor} recorded material increment on ${row.problem_id}`;
  }
}
