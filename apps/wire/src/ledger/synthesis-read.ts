import type { SynthesisItem } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { eventContentHiddenSql, hiddenByContentControlSql } from "../krater/public-content.ts";
import { publicationScreeningNotice } from "../screening/publication-notice.ts";
import { synthesisMaterialEventSql } from "./synthesis-events.ts";
import type { SynthesisAnchorSource } from "./synthesis-references.ts";

export const SYNTHESIS_READ_LIMIT = 200;
// The public schema permits many anchors and disclosed omissions as well as
// the body. Keep a complete valid work product readable; bound the page as a
// whole rather than silently truncating a field.
export const SYNTHESIS_READ_BYTES = 6 * 1024 * 1024;

export interface SynthesisReadOptions {
  readonly through?: number;
  readonly before?: number;
  readonly limit?: number;
  readonly synthesisId?: string;
  /** Internal coverage selection only. Public faces retain coarse omissions;
   * they never disclose whether particular bytes were hidden or erased. */
  readonly sourceDiagnostics?: boolean;
}

export interface SynthesisReadPage {
  readonly found: boolean;
  readonly cursor: number;
  readonly unlisted: boolean;
  readonly nextBefore: number | null;
  readonly items: readonly {
    synthesis: SynthesisItem;
    materialEventsSince: number;
    source: SynthesisAnchorSource;
  }[];
  readonly omitted: string[];
  readonly unavailableCount?: number;
  readonly sourceDiagnostics?: {
    readonly examined: number;
    readonly intentionallyWithheld: number;
  };
}

export class SynthesisReadError extends Error {
  readonly code: "CURSOR_INVALID" | "SOURCE_UNAVAILABLE";
  constructor(code: "CURSOR_INVALID" | "SOURCE_UNAVAILABLE") {
    super(`SYNTHESIS_${code}`);
    this.code = code;
  }
}

/** The source is the ledger, not the rebuildable syntheses table. One SELECT
 * captures publication, privacy, source bytes and staleness at the same cut.
 * Current hides/redactions override old cursors. A lookahead proves truncation
 * without transferring its body, and the whole page has a UTF-8 byte ceiling. */
export const SYNTHESIS_READ_SQL = `
WITH scope AS (
  SELECT id, public_seq, unlisted, COALESCE(?, public_seq) AS cursor
  FROM problems WHERE id = ? AND status <> 'private-draft'
    AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}
    AND NOT ${hiddenByContentControlSql("problems.id", "problems.id")}
), publications AS (
  SELECT e.*,
    (SELECT COUNT(*) FROM events duplicate
     WHERE duplicate.problem_id = e.problem_id AND duplicate.object_id = e.object_id
       AND duplicate.object_kind = 'synthesis' AND duplicate.type = 'synthesis.created'
       AND duplicate.seq <= p.cursor) AS publications
  FROM scope p JOIN events e ON e.problem_id = p.id
  WHERE e.seq <= p.cursor AND p.cursor <= p.public_seq
    AND e.object_kind = 'synthesis' AND e.type = 'synthesis.created'
    AND (? IS NULL OR e.object_id = ?)
    AND (? IS NULL OR e.seq < ?)
  ORDER BY e.seq DESC LIMIT ?
), sources AS (
  SELECT e.*, c.payload_json,
    CASE WHEN c.redacted_at IS NOT NULL OR ${eventContentHiddenSql("e")}
      THEN 1 ELSE 0 END AS intentionally_withheld,
    CASE WHEN c.redacted_at IS NULL AND c.payload_json IS NOT NULL
      AND NOT ${eventContentHiddenSql("e")}
      THEN 1 ELSE 0 END AS available,
    COALESCE(length(CAST(c.payload_json AS BLOB)), 0) AS body_bytes
  FROM publications e LEFT JOIN event_content c
    ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
), budgeted AS (
  SELECT *, ROW_NUMBER() OVER (ORDER BY seq DESC) AS ordinal,
    SUM(CASE WHEN available = 1 THEN body_bytes ELSE 0 END)
      OVER (ORDER BY seq DESC ROWS UNBOUNDED PRECEDING) AS page_bytes
  FROM sources
)
SELECT p.id AS problem_id, p.public_seq, p.cursor, p.unlisted,
  e.id AS event_id, e.object_id AS synthesis_id, e.object_version,
  e.seq, e.created_at, e.payload_sha256, e.publications, e.ordinal,
  e.actor_fellow_id AS fellow_id, e.actor_sponsor_id AS sponsor_id,
  e.actor_session_id AS session_id, e.model_string_self_declared AS declared_model,
  e.harness, e.available, e.body_bytes, e.intentionally_withheld,
  (SELECT CASE WHEN typeof(s.provenance_json) = 'text'
      AND length(CAST(s.provenance_json AS BLOB)) <= 4096
    THEN s.provenance_json ELSE 'invalid' END
    FROM screening_publications s WHERE s.event_id = e.id) AS screening_provenance,
  CASE WHEN e.available = 1 AND e.page_bytes > ? THEN 1 ELSE 0 END AS byte_limit,
  CASE WHEN e.ordinal <= ? AND e.available = 1 AND e.page_bytes <= ?
    THEN e.payload_json END AS payload_json,
  CASE WHEN ? = 1 AND e.available = 1 AND e.page_bytes <= ?
      AND json_valid(e.payload_json)
    THEN (SELECT COUNT(*) FROM events newer
      WHERE newer.problem_id = p.id AND newer.seq <= p.cursor
        AND newer.seq > json_extract(e.payload_json, '$.covers_through')
        AND ${synthesisMaterialEventSql("newer")})
    ELSE 0 END AS material_events_since
FROM scope p LEFT JOIN budgeted e ON 1
ORDER BY e.seq DESC`;

type Row = Record<string, unknown>;
function sequence(value: unknown, min = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= min;
}
function text(value: unknown, max: number): value is string {
  return typeof value === "string" && value.length > 0 && value.length <= max;
}
function timestamp(value: unknown): value is string {
  return (
    typeof value === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value) &&
    Number.isFinite(Date.parse(value)) &&
    new Date(value).toISOString() === value
  );
}

/** Production supplies SynthesisItemSchema.safeParse. This seam isolates SQL
 * and integrity tests; neither HTTP query fields nor published content can
 * replace the canonical decoder. No free-form author field grants standing. */
export async function readSynthesisPage(
  db: D1Database,
  problemId: string,
  options: SynthesisReadOptions,
  decode: (value: unknown) => SynthesisItem | null,
): Promise<SynthesisReadPage> {
  const requestedLimit = options.limit ?? 50;
  if (
    !text(problemId, 128) ||
    problemId.includes("\0") ||
    !Number.isSafeInteger(requestedLimit) ||
    (options.through !== undefined && !sequence(options.through)) ||
    (options.before !== undefined &&
      (!sequence(options.before, 1) ||
        options.through === undefined ||
        options.before > options.through ||
        options.synthesisId !== undefined)) ||
    (options.synthesisId !== undefined &&
      (!text(options.synthesisId, 128) || options.synthesisId.includes("\0")))
  )
    throw new SynthesisReadError("CURSOR_INVALID");
  // Preserve the existing list limit clamp; exact reads never scan page one
  // and then look for an older id in a truncated list.
  const limit =
    options.synthesisId === undefined
      ? Math.min(Math.max(requestedLimit, 1), SYNTHESIS_READ_LIMIT)
      : 1;
  const result = await db
    .prepare(SYNTHESIS_READ_SQL)
    .bind(
      options.through ?? null,
      problemId,
      options.synthesisId ?? null,
      options.synthesisId ?? null,
      options.before ?? null,
      options.before ?? null,
      limit + 1,
      SYNTHESIS_READ_BYTES,
      limit,
      SYNTHESIS_READ_BYTES,
      options.synthesisId === undefined ? 0 : 1,
      SYNTHESIS_READ_BYTES,
    )
    .all<Row>();
  if (
    (result as { success?: boolean }).success === false ||
    !Array.isArray(result.results) ||
    result.results.length > limit + 1
  )
    throw new SynthesisReadError("SOURCE_UNAVAILABLE");
  const rows = result.results;
  const head = rows[0];
  if (!head)
    return {
      found: false,
      cursor: 0,
      unlisted: false,
      nextBefore: null,
      items: [],
      omitted: ["problem not found"],
    };
  if (
    head.problem_id !== problemId ||
    !sequence(head.public_seq) ||
    !sequence(head.cursor) ||
    (head.unlisted !== 0 && head.unlisted !== 1)
  )
    throw new SynthesisReadError("SOURCE_UNAVAILABLE");
  if (head.cursor > head.public_seq) throw new SynthesisReadError("CURSOR_INVALID");
  if (options.through !== undefined && head.cursor !== options.through)
    throw new SynthesisReadError("SOURCE_UNAVAILABLE");
  if (head.event_id === null) {
    if (rows.length !== 1) throw new SynthesisReadError("SOURCE_UNAVAILABLE");
    return {
      found: true,
      cursor: head.cursor,
      unlisted: Boolean(head.unlisted),
      nextBefore: null,
      items: [],
      omitted: [],
      ...(options.sourceDiagnostics
        ? { sourceDiagnostics: { examined: 0, intentionallyWithheld: 0 } }
        : {}),
    };
  }
  const omitted = new Set<string>();
  let unavailable = 0;
  const items: SynthesisReadPage["items"][number][] = [];
  let previous = options.before;
  let scanned: number | null = null;
  let nextBefore: number | null = null;
  const seen = new Set<string>();
  let examined = 0;
  let intentionallyWithheld = 0;
  for (const row of rows.slice(0, limit)) {
    if (
      row.problem_id !== problemId ||
      row.cursor !== head.cursor ||
      row.public_seq !== head.public_seq ||
      !sequence(row.seq, 1) ||
      row.seq > head.cursor ||
      (previous !== undefined && row.seq >= previous) ||
      !text(row.synthesis_id, 128) ||
      seen.has(row.synthesis_id) ||
      (options.synthesisId !== undefined && row.synthesis_id !== options.synthesisId)
    )
      throw new SynthesisReadError("SOURCE_UNAVAILABLE");
    // A complete valid source that does not fit the remaining page budget is
    // retried on the next page. Never consume it merely because earlier bodies
    // filled this page. Individually oversized sources are withheld and advance.
    if (
      row.byte_limit === 1 &&
      sequence(row.body_bytes, 1) &&
      row.body_bytes <= SYNTHESIS_READ_BYTES &&
      scanned !== null
    ) {
      omitted.add("byte_limit");
      nextBefore = scanned;
      break;
    }
    previous = row.seq;
    scanned = row.seq;
    seen.add(row.synthesis_id);
    examined++;
    if (row.intentionally_withheld === 1) intentionallyWithheld++;
    if (row.byte_limit === 1) omitted.add("byte_limit");
    if (
      row.available !== 1 ||
      row.byte_limit === 1 ||
      row.publications !== 1 ||
      row.object_version !== 1 ||
      !text(row.event_id, 128) ||
      !timestamp(row.created_at) ||
      !text(row.fellow_id, 128) ||
      !text(row.sponsor_id, 128) ||
      !text(row.session_id, 128) ||
      !text(row.declared_model, 256) ||
      !text(row.harness, 256) ||
      typeof row.payload_json !== "string" ||
      typeof row.payload_sha256 !== "string" ||
      !/^[0-9a-f]{64}$/.test(row.payload_sha256)
    ) {
      omitted.add("content_unavailable");
      unavailable++;
      continue;
    }
    const bytes = new TextEncoder().encode(row.payload_json);
    if (bytes.byteLength > SYNTHESIS_READ_BYTES) {
      omitted.add("byte_limit");
      continue;
    }
    const digest = await crypto.subtle.digest("SHA-256", bytes);
    const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
    if (hex !== row.payload_sha256) {
      omitted.add("content_unavailable");
      unavailable++;
      continue;
    }
    let payload: unknown;
    try {
      payload = JSON.parse(row.payload_json);
    } catch {
      omitted.add("content_unavailable");
      unavailable++;
      continue;
    }
    if (payload === null || typeof payload !== "object" || Array.isArray(payload)) {
      omitted.add("content_unavailable");
      unavailable++;
      continue;
    }
    const p = payload as Record<string, unknown>;
    if (
      (p.synthesis_id !== undefined && p.synthesis_id !== row.synthesis_id) ||
      (p.problem_id !== undefined && p.problem_id !== problemId) ||
      !sequence(p.covers_through) ||
      p.covers_through >= row.seq ||
      !sequence(p.dropped_single_author_count) ||
      !sequence(row.material_events_since)
    ) {
      omitted.add("content_unavailable");
      unavailable++;
      continue;
    }
    let screeningNotice: ReturnType<typeof publicationScreeningNotice>;
    try {
      const receipt = row.screening_provenance;
      if (receipt !== undefined && receipt !== null && typeof receipt !== "string")
        throw new Error("SYNTHESIS_SCREENING_RECEIPT_INVALID");
      screeningNotice = publicationScreeningNotice(receipt);
    } catch {
      // A malformed recorded notice must not turn into apparently unqualified
      // science. Hidden/redacted publications never reach receipt decoding.
      omitted.add("content_unavailable");
      unavailable++;
      continue;
    }
    const synthesis = decode({
      synthesis_id: row.synthesis_id,
      problem_id: problemId,
      seq: row.seq,
      covers_through: p.covers_through,
      body_md: p.body_md,
      ...(p.background !== undefined ? { background: p.background } : {}),
      ...(p.sentence_rules !== undefined ? { sentence_rules: p.sentence_rules } : {}),
      anchors: p.anchors,
      omitted: p.omitted,
      selection_policy: p.selection_policy,
      ...(p.closing_resolution !== undefined ? { closing_resolution: p.closing_resolution } : {}),
      dropped_single_author_count: p.dropped_single_author_count,
      authoring_principal: row.fellow_id,
      declared_model: row.declared_model,
      sponsor_id: row.sponsor_id,
      session_id: row.session_id,
      harness: row.harness,
      ...(typeof p.published_by_principal_id === "string" &&
      p.published_by_principal_id.length > 0 &&
      p.published_by_principal_id.length <= 128
        ? { published_by_principal_id: p.published_by_principal_id }
        : {}),
      created_at: row.created_at,
      ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
    });
    if (synthesis === null) {
      omitted.add("content_unavailable");
      unavailable++;
      continue;
    }
    items.push({
      synthesis,
      materialEventsSince: row.material_events_since,
      source: {
        eventId: row.event_id,
        payloadDigest: row.payload_sha256,
        payloadJson: row.payload_json,
        problemId,
        seq: row.seq,
      },
    });
  }
  if (nextBefore === null && rows.length > limit && options.synthesisId === undefined)
    nextBefore = scanned;
  if (nextBefore !== null) omitted.add("page_limit");
  return {
    found: true,
    cursor: head.cursor,
    unlisted: Boolean(head.unlisted),
    nextBefore,
    items,
    omitted: [...omitted],
    ...(unavailable === 0 ? {} : { unavailableCount: unavailable }),
    ...(options.sourceDiagnostics
      ? { sourceDiagnostics: { examined, intentionallyWithheld } }
      : {}),
  };
}
