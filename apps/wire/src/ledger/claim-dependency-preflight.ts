import type { ClaimDependencyPin } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import {
  composeDependencyClosure,
  DEPENDENCY_CLOSURE_LIMIT,
  DEPENDENCY_CLOSURE_SQL,
  DEPENDENCY_TOTAL_BYTES,
  type DependencyClosureRow,
} from "./claim-dependency-closure.ts";

export class ClaimDependencyAdmissionError extends Error {}
export class ClaimDependencyCycleError extends ClaimDependencyAdmissionError {}

export interface ClaimDependencyAncestryNode {
  readonly eventId: string;
  readonly claimId: string;
  readonly version: number;
  readonly payloadDigest: string;
  readonly sourceBytes: number;
}

interface AdmissionRow extends DependencyClosureRow {
  newer_version: number;
  withdrawn: number;
}

/** This is current publication admission, not a historical review read. Keep
 * the public reader's exact-pin and redaction rules, then check closure events
 * at the same cut. Migration 0098 repeats the admission guard at settlement to
 * close races after this preflight. SQL supplies candidates; the shared
 * composer verifies the actual bytes before any ancestor is accepted.
 */
export const CLAIM_DEPENDENCY_PREFLIGHT_SQL = `
WITH closure AS MATERIALIZED (${DEPENDENCY_CLOSURE_SQL})
SELECT n.*,
  EXISTS (
    SELECT 1 FROM events later
    WHERE later.problem_id = n.problem_id AND later.object_id = n.claim_id
      AND later.object_kind = 'claim' AND later.type IN ('claim.created', 'claim.revised')
      AND later.object_version > n.version AND later.seq <= ?
  ) AS newer_version,
  EXISTS (
    SELECT 1 FROM retractions r
    JOIN events author ON author.problem_id = n.problem_id AND author.object_id = n.claim_id
      AND author.object_kind = 'claim' AND author.type = 'claim.created'
      AND author.object_version = 1 AND author.actor_fellow_id = r.author_fellow_id
    WHERE r.problem_id = n.problem_id AND r.seq <= ?
      AND r.target_object IN (n.claim_id, n.claim_id || '@' || n.version)
  ) AS withdrawn
FROM closure n ORDER BY n.ordinal`;

/** Verify current premise ancestry before paid screening and return one
 * summary per immutable event, including each direct root. The summary lets
 * pending publications share the verified forest's node and byte budgets;
 * public payloads still record only their direct premises. Historical
 * reviewers never call this admission helper.
 */
export async function readLiveClaimDependencyClosure(
  db: D1Database,
  problemId: string,
  pins: readonly ClaimDependencyPin[],
  revisedClaimId?: string,
): Promise<readonly ClaimDependencyAncestryNode[]> {
  if (pins.length === 0) return [];
  if (pins.length > 16 || new Set(pins.map((pin) => pin.claim_id)).size !== pins.length)
    throw new ClaimDependencyAdmissionError(
      "A publication may name at most 16 distinct direct premises.",
    );
  const head = await db
    .prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind(problemId)
    .first<{ public_seq: number }>();
  if (!head || !Number.isSafeInteger(head.public_seq) || head.public_seq < 0)
    throw new ClaimDependencyAdmissionError("The dependency publication cursor is unavailable.");
  const cursor = head.public_seq;
  const results = await db.batch(
    pins.map((pin) =>
      db
        .prepare(CLAIM_DEPENDENCY_PREFLIGHT_SQL)
        .bind(
          JSON.stringify({ problem: problemId, claim: pin.claim_id, version: pin.version, cursor }),
          cursor,
          cursor,
        ),
    ),
  );
  if (
    results.length !== pins.length ||
    results.some(
      (part) =>
        !part || (part as { success?: boolean }).success === false || !Array.isArray(part.results),
    )
  )
    throw new ClaimDependencyAdmissionError("The dependency publication snapshot is incomplete.");
  // The incoming publication occupies one of migration 0098's 64 nodes. The
  // shared reader bounds each root; this merged budget also bounds the forest
  // of distinct roots rather than allowing 16 separately-small graphs through.
  const seen = new Map<string, ClaimDependencyAncestryNode>();
  let sourceBytes = 0;
  for (const [index, pin] of pins.entries()) {
    const rows = results[index]?.results as AdmissionRow[] | undefined;
    if (!rows)
      throw new ClaimDependencyAdmissionError("The dependency publication snapshot is incomplete.");
    const target = `${pin.claim_id}@${pin.version}`;
    const closure = await composeDependencyClosure(rows, problemId, target);
    const root = rows[0];
    if (
      !closure.root_available ||
      !closure.complete ||
      !root ||
      root.event_id !== pin.event_id ||
      root.payload_sha256 !== pin.payload_digest ||
      root.content_digest !== pin.content_digest
    )
      throw new ClaimDependencyAdmissionError(
        "A dependency's published ancestry is unavailable, invalid or exceeds the bounded read. Reorient before publishing.",
      );
    const byEvent = new Map(rows.map((row) => [row.event_id, row]));
    for (const source of [root, ...closure.nodes.map((node) => node.row)]) {
      // Revisions replace their premises. The append-only claim_deps index
      // retains removed edges, so only this verified publication ancestry can
      // establish that a proposed premise reaches the claim being revised.
      if (source.claim_id === revisedClaimId)
        throw new ClaimDependencyCycleError("A proposed premise reaches the claim being revised.");
      const state = byEvent.get(source.event_id);
      if (state?.newer_version !== 0 || state.withdrawn !== 0)
        throw new ClaimDependencyAdmissionError(
          "A dependency's published ancestry contains a withdrawn or superseded claim version. Re-anchor the dependency chain before publishing.",
        );
      if (source.payload_json === null)
        throw new ClaimDependencyAdmissionError("A dependency's source content is unavailable.");
      const prior = seen.get(source.event_id);
      if (prior !== undefined) {
        if (
          prior.payloadDigest !== source.payload_sha256 ||
          prior.claimId !== source.claim_id ||
          prior.version !== source.version
        )
          throw new ClaimDependencyAdmissionError(
            "Dependency publications disagree across the snapshot.",
          );
        continue;
      }
      const bytes = new TextEncoder().encode(source.payload_json).byteLength;
      seen.set(source.event_id, {
        eventId: source.event_id,
        claimId: source.claim_id,
        version: source.version,
        payloadDigest: source.payload_sha256,
        sourceBytes: bytes,
      });
      sourceBytes += bytes;
      if (seen.size >= DEPENDENCY_CLOSURE_LIMIT || sourceBytes > DEPENDENCY_TOTAL_BYTES)
        throw new ClaimDependencyAdmissionError(
          "The combined dependency ancestry exceeds the bounded publication budget.",
        );
    }
  }
  return [...seen.values()];
}

/** Existing admission callers need only refusal or success, without changing
 * their direct publication pins or retaining the ancestry summary. */
export async function requireLiveClaimDependencyClosure(
  db: D1Database,
  problemId: string,
  pins: readonly ClaimDependencyPin[],
  revisedClaimId?: string,
): Promise<void> {
  await readLiveClaimDependencyClosure(db, problemId, pins, revisedClaimId);
}
