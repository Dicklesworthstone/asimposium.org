import { type NowPageKey, PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { eventContentHiddenSql } from "../krater/public-content.ts";
import { checkedScientificPayload, ScientificInputError } from "../ledger/scientific-checks.ts";

export const HONORS_CANDIDATE_LIMIT = 8;
const MAX_CANDIDATE_BYTES = 1024 * 1024;

/** A failed or unfinished read cannot authorize advancing the public cursor. */
export class HonorsReadUnavailableError extends Error {}

export interface HonorsCandidate {
  readonly event_id: string;
  readonly problem_id: string;
  readonly through: number;
  readonly seq: number;
  readonly created_at: string;
  readonly type: string;
  readonly object_kind: string;
  readonly object_id: string;
  readonly object_version: number;
  readonly payload_sha256: string;
  readonly payload_json: string | null;
  readonly payload_bytes: number | null;
}

/** Every possible settlement key is a scientific-history event, an exact
 * sponsor disclosure, or a published resolution. Selection precedes reading
 * source bodies and scientific histories. Keep this literal predicate aligned
 * with events_honors_settlement_order (migration 0168).
 *
 * A problem-local sequence is unique, so the first three ordering fields are
 * sufficient. Older Honors cursors used the result ID as their fourth field;
 * ignoring that final tie-breaker keeps those cursors from repeating a source.
 * Current visibility applies before the limit, including terminal problems. */
export const HONORS_CANDIDATES_SQL = `WITH candidates AS MATERIALIZED (
  SELECT e.id AS event_id, e.problem_id, p.public_seq AS through, e.seq, e.created_at,
    e.type, e.object_kind, e.object_id, e.object_version, e.payload_sha256
  FROM events e JOIN problems p ON p.id = e.problem_id
  WHERE e.type IN ('claim.created','claim.revised','review.created','evidence.created','object.retracted','directive.disclosure-recorded','problem.resolved')
    AND p.status <> 'private-draft' AND p.unlisted = 0 AND e.seq <= p.public_seq
    AND NOT ${eventContentHiddenSql("e")}
    AND e.created_at <= ?
    AND (? IS NULL OR e.created_at < ? OR (e.created_at = ?
      AND (e.problem_id > ? OR (e.problem_id = ? AND e.seq < ?))))
  ORDER BY e.created_at DESC, e.problem_id ASC, e.seq DESC
  LIMIT ${HONORS_CANDIDATE_LIMIT + 1}
)
SELECT candidate.*,
  CASE WHEN c.payload_sha256 = candidate.payload_sha256 AND c.redacted_at IS NULL
    AND length(CAST(c.payload_json AS BLOB)) <= ${MAX_CANDIDATE_BYTES}
    THEN c.payload_json END AS payload_json,
  length(CAST(c.payload_json AS BLOB)) AS payload_bytes
FROM candidates candidate LEFT JOIN event_content c ON c.event_id = candidate.event_id
ORDER BY candidate.created_at DESC, candidate.problem_id ASC, candidate.seq DESC`;

export function prepareHonorsCandidates(
  db: D1Database,
  boundary?: NowPageKey,
): D1PreparedStatement {
  return db
    .prepare(HONORS_CANDIDATES_SQL)
    .bind(
      boundary?.[1] ?? "\uffff",
      boundary?.[1] ?? null,
      boundary?.[1] ?? "",
      boundary?.[1] ?? "",
      boundary?.[2] ?? "",
      boundary?.[2] ?? "",
      boundary?.[3] ?? 0,
    );
}

function boundedString(value: unknown, max: number): value is string {
  return (
    typeof value === "string" && value.length > 0 && value.length <= max && !value.includes("\0")
  );
}

export function honorsCandidateRows(value: unknown): HonorsCandidate[] {
  if (!Array.isArray(value) || value.length > HONORS_CANDIDATE_LIMIT + 1)
    throw new HonorsReadUnavailableError("The Honors candidate snapshot is unavailable.");
  for (const row of value) {
    if (
      row === null ||
      typeof row !== "object" ||
      !boundedString(row.event_id, 128) ||
      !PublicLedgerProblemIdSchema.safeParse(row.problem_id).success ||
      !Number.isSafeInteger(row.through) ||
      row.through < 0 ||
      !Number.isSafeInteger(row.seq) ||
      row.seq < 1 ||
      row.seq > row.through ||
      !boundedString(row.created_at, 64) ||
      !boundedString(row.type, 64) ||
      !boundedString(row.object_kind, 64) ||
      !boundedString(row.object_id, 128) ||
      !Number.isSafeInteger(row.object_version) ||
      row.object_version < 1 ||
      !boundedString(row.payload_sha256, 128) ||
      !(row.payload_json === null || typeof row.payload_json === "string") ||
      !(
        row.payload_bytes === null ||
        (Number.isSafeInteger(row.payload_bytes) && row.payload_bytes >= 0)
      ) ||
      (row.payload_json !== null &&
        new TextEncoder().encode(row.payload_json).byteLength > MAX_CANDIDATE_BYTES)
    )
      throw new HonorsReadUnavailableError("The Honors candidate snapshot is invalid.");
  }
  return value as HonorsCandidate[];
}

export async function readHonorsCandidates(db: D1Database, boundary?: NowPageKey) {
  const results = await db.batch<Record<string, unknown>>([
    db.prepare("SELECT cursor FROM public_cursor WHERE singleton = 1"),
    prepareHonorsCandidates(db, boundary),
  ]);
  const cursor = results[0]?.results[0]?.cursor;
  if (
    results.length !== 2 ||
    results.some((result) => !result?.success || !Array.isArray(result.results)) ||
    results[0]?.results.length !== 1 ||
    typeof cursor !== "number" ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0
  )
    throw new HonorsReadUnavailableError("The Honors candidate snapshot is unavailable.");
  return { cursor, rows: honorsCandidateRows(results[1]?.results) };
}

export interface HonorsClaimTarget {
  readonly kind: "claim";
  readonly claim: string;
  readonly version: number;
}

/** The original bounded window owns the continuation, even if it yields no
 * recognition. Check its exact envelopes, source bytes and CURRENT public
 * visibility without requiring unrelated later events to stop arriving.
 * Each statement binds at most one bounded body, never a page-wide document. */
export function prepareHonorsCandidateCheck(
  db: D1Database,
  candidate: HonorsCandidate,
): D1PreparedStatement {
  return db
    .prepare(`SELECT EXISTS (
    SELECT 1 FROM events e JOIN problems p ON p.id = e.problem_id
    LEFT JOIN event_content c ON c.event_id = e.id
    WHERE e.id = ? AND e.problem_id = ? AND e.seq = ? AND e.created_at = ?
      AND e.type = ? AND e.object_kind = ? AND e.object_id = ? AND e.object_version = ?
      AND e.payload_sha256 = ? AND p.public_seq >= ?
      AND p.status <> 'private-draft' AND p.unlisted = 0
      AND NOT ${eventContentHiddenSql("e")}
      AND (CASE WHEN c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
        AND length(CAST(c.payload_json AS BLOB)) <= ${MAX_CANDIDATE_BYTES}
        THEN c.payload_json END) IS ?
      AND length(CAST(c.payload_json AS BLOB)) IS ?
  ) AS available`)
    .bind(
      candidate.event_id,
      candidate.problem_id,
      candidate.seq,
      candidate.created_at,
      candidate.type,
      candidate.object_kind,
      candidate.object_id,
      candidate.object_version,
      candidate.payload_sha256,
      candidate.through,
      candidate.payload_json,
      candidate.payload_bytes,
    );
}

function claimTarget(claim: unknown, version: unknown): HonorsClaimTarget {
  if (
    typeof claim !== "string" ||
    !/^C-[0-9]+$/.test(claim) ||
    typeof version !== "number" ||
    !Number.isSafeInteger(version) ||
    version < 1 ||
    `${claim}@${version}`.length > 64
  )
    throw new ScientificInputError("The Honors source has no exact claim target.");
  return { kind: "claim", claim, version };
}

/** Routing comes from hash-checked immutable source bytes, never a mutable
 * review or evidence label. The canonical exact-target reader independently
 * verifies the source projections and all scientific prerequisites afterward.
 * A routing candidate alone is never recognition or scientific authority. */
export async function readHonorsCandidateTarget(
  db: D1Database,
  candidate: HonorsCandidate,
): Promise<HonorsClaimTarget | { readonly kind: "resolution" } | null> {
  if (candidate.payload_json === null)
    throw new ScientificInputError("The Honors candidate source bytes are unavailable.");
  const body = await checkedScientificPayload({
    payload_sha256: candidate.payload_sha256,
    payload_json: candidate.payload_json,
  });
  switch (candidate.type) {
    case "claim.created":
    case "claim.revised":
      if (candidate.object_kind !== "claim") break;
      return claimTarget(candidate.object_id, candidate.object_version);
    case "review.created":
      if (candidate.object_kind !== "review") break;
      return claimTarget(body.target_claim_id, body.target_version);
    case "evidence.created":
      if (candidate.object_kind !== "evidence") break;
      if (body.bears_on_kind === "hypothesis") return null;
      if (body.bears_on_kind !== "claim") break;
      return claimTarget(body.bears_on_id, body.bears_on_version);
    case "object.retracted": {
      if (candidate.object_kind !== "retraction") break;
      if (body.claim_id !== undefined || body.claim_version !== undefined)
        return claimTarget(body.claim_id, body.claim_version);
      if (body.hypothesis_id !== undefined) return null;
      if (typeof body.target_object !== "string") break;
      const target = /^(C-[0-9]+)(?:@([1-9][0-9]*))?$/.exec(body.target_object);
      if (!target) return null;
      if (target[2] !== undefined) return claimTarget(target[1], Number(target[2]));
      const head = await readHonorsClaimHead(
        db,
        candidate.problem_id,
        candidate.seq,
        target[1] ?? "",
      );
      if (head === null) break;
      return claimTarget(target[1], head);
    }
    case "directive.disclosure-recorded": {
      if (candidate.object_kind !== "directive-disclosure") break;
      const target = body.target;
      if (target === null || typeof target !== "object" || Array.isArray(target)) break;
      const pinned = target as Record<string, unknown>;
      if (pinned.problem_id !== candidate.problem_id) break;
      return claimTarget(pinned.claim_id, pinned.version);
    }
    case "problem.resolved":
      if (candidate.object_kind === "problem" && candidate.object_id === candidate.problem_id)
        return { kind: "resolution" };
  }
  throw new ScientificInputError("The Honors source routing is unavailable.");
}

/** Select the latest publication BEFORE checking any content visibility. A
 * hidden or unavailable revision must not resurrect an older ordinary honor. */
export async function readHonorsClaimHead(
  db: D1Database,
  problem: string,
  through: number,
  claim: string,
): Promise<number | null> {
  const row = await db
    .prepare(`SELECT object_version AS version FROM events
    WHERE problem_id = ? AND object_id = ? AND object_kind = 'claim'
      AND type IN ('claim.created','claim.revised') AND seq <= ?
    ORDER BY seq DESC LIMIT 1`)
    .bind(problem, claim, through)
    .first<{ version: number }>();
  if (row === null) return null;
  if (!Number.isSafeInteger(row.version) || row.version < 1)
    throw new ScientificInputError("The current claim publication is unavailable.");
  return row.version;
}
