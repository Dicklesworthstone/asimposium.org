import type { ScreeningExportContext } from "@asimposium/contracts";
import { EVENT_TAIL_PROBLEM_PATTERN } from "../../../../packages/contracts/src/event-tail-model.ts";
import { MAX_EXPORT_PAYLOAD_JSON_BYTES } from "../krater/export.ts";
import { eventContentHiddenSql, hiddenByContentControlSql } from "../krater/public-content.ts";
import { publicationScreeningNotice } from "../screening/publication-notice.ts";
import { hasDisclosedPublicEventIdentity } from "./event-tail-read.ts";

/** Every exported publication obeys current problem, object, version and
 * event controls. A historical archive cannot restore withheld bytes. */
const HIDDEN_EVENT_SQL = eventContentHiddenSql("e");
const WITHHELD_PAYLOAD_SQL = `(c.redacted_at IS NOT NULL OR ${HIDDEN_EVENT_SQL})`;
/** Whole-problem moderation applies to every payload, including non-claim events.
 * Keep this in each consuming SELECT, not a racy authorization preflight. */
const HIDDEN_PROBLEM_SQL = hiddenByContentControlSql("p.id", "'problem'");

/** This synchronous download is bounded; larger ledgers use paginated event faces. */
export const PUBLIC_EXPORT_MAX_EVENTS = 10_000;
export const PUBLIC_EXPORT_MAX_BYTES = 8 * 1024 * 1024;
const PAYLOAD_CHUNK = 50;

/** Read-only structural D1 boundary; also executable against actual SQLite. */
export interface PublicExportDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | null)[]): {
      all<T>(): Promise<{ results: T[] }>;
    };
  };
}
export interface PublicExportCut {
  readonly problemId: string;
  readonly through: number;
  readonly unlisted: boolean;
}
export interface PublicExportEventRef {
  readonly eventId: string;
  readonly problemId: string;
  readonly seq: number;
  readonly payloadSha256: string;
  /** The complete reader provides these immutable fields. Legacy callers
   * lacking them may export full payloads but cannot disclose a withheld cut. */
  readonly type?: string;
  readonly objectKind?: string;
  readonly objectId?: string;
  readonly objectVersion?: number;
  readonly createdAt?: string;
}

export interface PublicExportPayloadSnapshot {
  readonly payloads: ReadonlyMap<string, string>;
  readonly notices: ScreeningExportContext["notices"];
  /** Publication receipts cannot be updated or deleted. A changed count at
   * final validation detects a receipt inserted after the captured content. */
  readonly publicationReceiptCount: number;
  /** Internal identity set for final visibility revalidation. These IDs are
   * never included in the sparse public omission records. */
  readonly payloadOmissions: ReadonlySet<string>;
}

function disclosedIdentity(event: PublicExportEventRef): boolean {
  return hasDisclosedPublicEventIdentity({
    id: event.eventId,
    type: event.type ?? null,
    object_kind: event.objectKind ?? null,
    object_id: event.objectId ?? null,
    object_version: event.objectVersion ?? null,
    created_at: event.createdAt ?? null,
    payload_sha256: event.payloadSha256,
  });
}

/** Never include payloads, private state, identifiers or database errors in diagnostics. */
/** Events within the problem's public cut whose payload is withheld: lawfully
 * redacted, or an event a current content control hides. When this is
 * positive, a complete archive is unavailable by policy, not by failure. */
function exportRows<T>(
  result: { readonly success?: boolean; readonly results?: T[] } | null | undefined,
): T[] {
  if (!result || result.success === false || !Array.isArray(result.results)) {
    throw new PublicExportUnavailableError();
  }
  return result.results;
}

export async function countWithheldExportPayloads(
  db: PublicExportDatabase,
  problemId: string,
): Promise<number> {
  const rows = exportRows(
    await db
      .prepare(`SELECT COUNT(*) AS withheld FROM problems p
      JOIN events e ON e.problem_id = p.id AND e.seq > 0 AND e.seq <= p.public_seq
      LEFT JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
      WHERE p.id = ? AND p.status <> 'private-draft'
        AND NOT ${HIDDEN_PROBLEM_SQL}
        AND (c.event_id IS NULL OR c.redacted_at IS NOT NULL
          OR ${HIDDEN_EVENT_SQL})`)
      .bind(problemId)
      .all<{ withheld: number }>(),
  );
  const row = rows[0];
  if (rows.length !== 1 || !row || !Number.isSafeInteger(row.withheld) || row.withheld < 0) {
    throw new PublicExportUnavailableError();
  }
  return row.withheld;
}

export class PublicExportUnavailableError extends Error {
  constructor() {
    super("PUBLIC_EXPORT_UNAVAILABLE");
  }
}

/** v3 stores original hash-bound payloads and has no context-notice companion.
 * Do not silently distribute a warned publication without its required note. */
export class PublicExportNoticeRequiredError extends PublicExportUnavailableError {}

function validateCut(cut: PublicExportCut): void {
  if (
    !EVENT_TAIL_PROBLEM_PATTERN.test(cut.problemId) ||
    !Number.isSafeInteger(cut.through) ||
    cut.through < 0 ||
    cut.through > PUBLIC_EXPORT_MAX_EVENTS ||
    typeof cut.unlisted !== "boolean"
  )
    throw new PublicExportUnavailableError();
}

/** Capture a finite public cut before reading pages; no tail-chasing under appends. */
export async function readPublicExportCut(
  db: PublicExportDatabase,
  problemId: string,
): Promise<PublicExportCut> {
  if (!EVENT_TAIL_PROBLEM_PATTERN.test(problemId)) throw new PublicExportUnavailableError();
  const result = await db
    .prepare(`SELECT
    CASE WHEN typeof(public_seq) = 'integer' AND public_seq BETWEEN 0 AND ?
      THEN public_seq END AS through, unlisted
    FROM problems p WHERE p.id = ? AND p.status != 'private-draft'
      AND NOT ${HIDDEN_PROBLEM_SQL}`)
    .bind(PUBLIC_EXPORT_MAX_EVENTS, problemId)
    .all<{ through: number | null; unlisted: number }>();
  const rows = exportRows(result);
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.through === null ||
    (row.unlisted !== 0 && row.unlisted !== 1)
  )
    throw new PublicExportUnavailableError();
  const cut = { problemId, through: row.through, unlisted: row.unlisted === 1 };
  validateCut(cut);
  return cut;
}

/** v3 needs every sequence and its exact payload. A partial prefix is not an archive. */
export async function collectPublicExportEvents<T extends PublicExportEventRef>(
  cut: PublicExportCut,
  readPage: (afterSeq: number, limit: number) => Promise<readonly T[]>,
  signal?: AbortSignal,
): Promise<T[]> {
  validateCut(cut);
  const events: T[] = [];
  const ids = new Set<string>();
  let bytes = 0;
  while (events.length < cut.through) {
    signal?.throwIfAborted();
    const limit = Math.min(200, cut.through - events.length);
    const page = await readPage(events.length, limit);
    if (page.length !== limit) throw new PublicExportUnavailableError();
    for (const event of page) {
      if (
        event.problemId !== cut.problemId ||
        event.seq !== events.length + 1 ||
        typeof event.eventId !== "string" ||
        event.eventId.length === 0 ||
        ids.has(event.eventId) ||
        !/^[a-f0-9]{64}$/.test(event.payloadSha256)
      ) {
        throw new PublicExportUnavailableError();
      }
      bytes += new TextEncoder().encode(JSON.stringify(event)).byteLength;
      if (bytes > PUBLIC_EXPORT_MAX_BYTES) throw new PublicExportUnavailableError();
      ids.add(event.eventId);
      events.push(event);
    }
  }
  signal?.throwIfAborted();
  return events;
}

/** Read content and publication authority in the same SELECT. Missing/redacted,
 * wrong-problem, digest-detached and oversized content cannot become a `{}` placeholder.
 */
export async function readPublicExportPayloadSnapshot(
  db: PublicExportDatabase,
  cut: PublicExportCut,
  events: readonly PublicExportEventRef[],
  signal?: AbortSignal,
  options: { readonly allowWithheld?: boolean } = {},
): Promise<PublicExportPayloadSnapshot> {
  validateCut(cut);
  if (
    events.length !== cut.through ||
    new Set(events.map((e) => e.eventId)).size !== events.length ||
    events.some((e, i) => e.problemId !== cut.problemId || e.seq !== i + 1)
  ) {
    throw new PublicExportUnavailableError();
  }
  const payloads = new Map<string, string>();
  const payloadOmissions = new Set<string>();
  const notices: ScreeningExportContext["notices"] = [];
  let publicationReceiptCount = 0;
  let bytes = 0;
  for (let offset = 0; offset < events.length; offset += PAYLOAD_CHUNK) {
    signal?.throwIfAborted();
    const chunk = events.slice(offset, offset + PAYLOAD_CHUNK);
    const rows = await db
      .prepare(`SELECT e.id AS event_id, e.seq,
      e.payload_sha256,
      CASE WHEN ${WITHHELD_PAYLOAD_SQL} THEN 1 ELSE 0 END AS payload_withheld,
      CASE WHEN ${WITHHELD_PAYLOAD_SQL} THEN NULL ELSE c.payload_json END AS payload_json,
      CASE WHEN ${WITHHELD_PAYLOAD_SQL} THEN NULL ELSE s.provenance_json END AS screening_provenance
      FROM problems p JOIN events e ON e.problem_id = p.id
      JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
      LEFT JOIN screening_publications s ON s.event_id = e.id
      WHERE p.id = ? AND p.status != 'private-draft' AND typeof(p.public_seq) = 'integer'
        AND p.public_seq BETWEEN ? AND 9007199254740991
        AND NOT ${HIDDEN_PROBLEM_SQL}
        AND e.seq > 0 AND e.seq <= ?
        AND (${WITHHELD_PAYLOAD_SQL} OR (
          typeof(c.payload_json) = 'text' AND length(c.payload_json) <= ?
          AND length(CAST(c.payload_json AS BLOB)) <= ?))
        AND e.id IN (${chunk.map(() => "?").join(", ")}) ORDER BY e.seq`)
      .bind(
        cut.problemId,
        cut.through,
        cut.through,
        MAX_EXPORT_PAYLOAD_JSON_BYTES,
        MAX_EXPORT_PAYLOAD_JSON_BYTES,
        ...chunk.map((event) => event.eventId),
      )
      .all<{
        event_id: string;
        seq: number;
        payload_sha256: string;
        payload_json: string | null;
        payload_withheld: number;
        screening_provenance: string | null;
      }>();
    const payloadRows = exportRows(rows);
    if (payloadRows.length !== chunk.length) throw new PublicExportUnavailableError();
    for (const [index, row] of payloadRows.entries()) {
      const event = chunk[index];
      if (
        !event ||
        row.event_id !== event.eventId ||
        row.seq !== event.seq ||
        row.payload_sha256 !== event.payloadSha256 ||
        ![0, 1].includes(row.payload_withheld)
      )
        throw new PublicExportUnavailableError();
      if (row.payload_withheld === 1) {
        if (!options.allowWithheld || !disclosedIdentity(event) || row.payload_json !== null)
          throw new PublicExportUnavailableError();
        payloadOmissions.add(event.eventId);
        continue;
      }
      if (
        typeof row.payload_json !== "string" ||
        row.payload_json.length > MAX_EXPORT_PAYLOAD_JSON_BYTES
      )
        throw new PublicExportUnavailableError();
      let notice: ReturnType<typeof publicationScreeningNotice>;
      try {
        notice = publicationScreeningNotice(row.screening_provenance);
      } catch {
        throw new PublicExportUnavailableError();
      }
      if (row.screening_provenance !== null && row.screening_provenance !== undefined) {
        publicationReceiptCount += 1;
      }
      if (notice !== undefined) {
        notices.push({
          event_id: event.eventId,
          seq: event.seq,
          payload_sha256: event.payloadSha256,
          screening_notice: notice,
        });
      }
      const payloadBytes = new TextEncoder().encode(row.payload_json);
      if (payloadBytes.byteLength > MAX_EXPORT_PAYLOAD_JSON_BYTES)
        throw new PublicExportUnavailableError();
      bytes += payloadBytes.byteLength;
      if (bytes > PUBLIC_EXPORT_MAX_BYTES) throw new PublicExportUnavailableError();
      const digest = await crypto.subtle.digest("SHA-256", payloadBytes);
      const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
      if (hash !== event.payloadSha256) throw new PublicExportUnavailableError();
      payloads.set(event.eventId, row.payload_json);
    }
  }
  // A formerly refused archive must not newly disclose an unknown/private
  // producer elsewhere in the cut. The canonical tail's census is shared.
  if (payloadOmissions.size > 0 && events.some((event) => !disclosedIdentity(event)))
    throw new PublicExportUnavailableError();
  signal?.throwIfAborted();
  return { payloads, notices, publicationReceiptCount, payloadOmissions };
}

/** Legacy v3 callers must explicitly refuse warning-bearing work. Public v4
 * readers use the complete snapshot so its publication context cannot be lost. */
export async function readPublicExportPayloads(
  db: PublicExportDatabase,
  cut: PublicExportCut,
  events: readonly PublicExportEventRef[],
  signal?: AbortSignal,
): Promise<ReadonlyMap<string, string>> {
  const snapshot = await readPublicExportPayloadSnapshot(db, cut, events, signal);
  if (snapshot.notices.length > 0) throw new PublicExportNoticeRequiredError();
  return snapshot.payloads;
}

/** Check every snapshot row again immediately before serving bytes/304. A
 * withdrawal during payload reads or compression wins over a previously built body.
 * Events/content digests are immutable; redaction and visibility are not.
 */
export async function revalidatePublicExportCut(
  db: PublicExportDatabase,
  cut: PublicExportCut,
  snapshot?: Pick<PublicExportPayloadSnapshot, "notices" | "publicationReceiptCount"> &
    Partial<Pick<PublicExportPayloadSnapshot, "payloadOmissions">>,
): Promise<{ unlisted: boolean }> {
  validateCut(cut);
  const result = await db
    .prepare(`SELECT p.unlisted, COUNT(e.id) AS event_count,
    COUNT(c.event_id) AS content_count, COUNT(s.event_id) AS publication_receipt_count,
    COALESCE(json_group_array(e.id) FILTER (WHERE e.id IS NOT NULL
      AND original.event_id IS NOT NULL
      AND (original.redacted_at IS NOT NULL OR ${HIDDEN_EVENT_SQL})), '[]') AS withheld_event_ids,
    SUM(CASE WHEN s.event_id IS NOT NULL AND COALESCE(
      json_extract(s.provenance_json, '$.outcome') = 'pass'
      AND json_extract(s.provenance_json, '$.public_action.action') = 'published'
      AND json_extract(s.provenance_json, '$.public_action.notice') = 'none'
      AND json_extract(s.provenance_json, '$.public_action.category') = 'benign-context', 0) = 0
      THEN 1 ELSE 0 END) AS notice_required
    FROM problems p
    LEFT JOIN events e ON e.problem_id = p.id AND e.seq > 0 AND e.seq <= ?
    LEFT JOIN event_content original ON original.event_id = e.id
      AND original.payload_sha256 = e.payload_sha256
    LEFT JOIN event_content c ON c.event_id = e.id
      AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
      AND NOT ${HIDDEN_EVENT_SQL}
      AND typeof(c.payload_json) = 'text'
    LEFT JOIN screening_publications s ON s.event_id = e.id AND c.event_id IS NOT NULL
    WHERE p.id = ? AND p.status != 'private-draft' AND typeof(p.public_seq) = 'integer'
        AND p.public_seq BETWEEN ? AND 9007199254740991
        AND NOT ${HIDDEN_PROBLEM_SQL}
    GROUP BY p.id, p.unlisted`)
    .bind(cut.through, cut.problemId, cut.through)
    .all<{
      unlisted: number;
      event_count: number;
      content_count: number;
      publication_receipt_count: number;
      notice_required: number;
      withheld_event_ids: string;
    }>();
  const rows = exportRows(result);
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row ||
    row.event_count !== cut.through ||
    row.content_count + (snapshot?.payloadOmissions?.size ?? 0) !== cut.through ||
    (row.unlisted !== 0 && row.unlisted !== 1)
  ) {
    throw new PublicExportUnavailableError();
  }
  let withheld: unknown;
  try {
    withheld = JSON.parse(row.withheld_event_ids);
  } catch {
    throw new PublicExportUnavailableError();
  }
  const expected = snapshot?.payloadOmissions ?? new Set<string>();
  if (
    !Array.isArray(withheld) ||
    withheld.length !== expected.size ||
    new Set(withheld).size !== withheld.length ||
    withheld.some((id) => typeof id !== "string" || !expected.has(id))
  )
    throw new PublicExportUnavailableError();
  if (snapshot === undefined) {
    if (row.notice_required > 0) throw new PublicExportNoticeRequiredError();
  } else if (
    row.publication_receipt_count !== snapshot.publicationReceiptCount ||
    row.notice_required !== snapshot.notices.length
  ) {
    // The immutable receipts validated with the payloads must still be the
    // complete set. A late publication receipt cannot change a built archive
    // or let an old conditional validator suppress a newly required notice.
    throw new PublicExportUnavailableError();
  }
  return { unlisted: cut.unlisted || row.unlisted === 1 };
}
