import type { RelationFileRequest } from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { eventContentHiddenSql } from "../krater/public-content.ts";
import { readClaimRelations } from "../ledger/claim-relations-read.ts";
import { ProofGapReadError } from "../ledger/proof-gaps-read.ts";
import { loadProofGaps } from "../ledger/proof-gaps-service.ts";
import { parseRelationTarget, relationObjectId } from "../ledger/relations.ts";
import {
  checkedScientificPayload,
  findScientificClaim,
  type ScientificContentIdentity,
  ScientificInputError,
  scientificContentGuards,
} from "../ledger/scientific-checks.ts";
import {
  findSettlementReference,
  type SettlementReference,
  settlementReferenceGuards,
} from "../ledger/settlement-references.ts";

interface RelationGapSource {
  readonly problemId: string;
  readonly gapId: string;
  readonly sources: readonly ScientificContentIdentity[];
}

export interface RelationEndpoints {
  readonly sources: readonly ScientificContentIdentity[];
  readonly liveClaims: readonly SettlementReference[];
  readonly gap?: RelationGapSource;
}

/** Capture the exact bytes already decoded by the canonical relation/gap
 * reader. The second read cannot revive a source hidden after that snapshot. */
async function sourceBytes(
  db: D1Database,
  problemId: string,
  eventId: string,
  payloadDigest?: string,
): Promise<ScientificContentIdentity | null> {
  const row = await db
    .prepare(`SELECT e.payload_sha256, c.payload_json
      FROM events e JOIN problems p ON p.id = e.problem_id
      JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
        AND c.redacted_at IS NULL
      WHERE e.id = ? AND e.problem_id = ? AND p.status <> 'private-draft'
        AND e.seq <= p.public_seq AND NOT ${eventContentHiddenSql("e")}
        AND NOT EXISTS (SELECT 1 FROM scientific_withdrawals w WHERE w.source_event_id = e.id)
        AND length(CAST(c.payload_json AS BLOB)) <= 65536`)
    .bind(eventId, problemId)
    .first<{ payload_sha256: string; payload_json: string }>();
  if (row === null || (payloadDigest !== undefined && row.payload_sha256 !== payloadDigest))
    return null;
  try {
    await checkedScientificPayload(row);
  } catch (error) {
    if (error instanceof ScientificInputError) return null;
    throw error;
  }
  return { eventId, problemId, payloadDigest: row.payload_sha256, payloadJson: row.payload_json };
}

async function claimSource(
  db: D1Database,
  problemId: string,
  claimId: string,
  version: number,
  live: boolean,
) {
  try {
    const source = await findScientificClaim(db, problemId, claimId, version);
    if (source === null) return null;
    // New assertions cannot enlist author-withdrawn work. A dispute still
    // needs to inspect an old edge after its claim author retracts a pin.
    const settlement = live
      ? await findSettlementReference(db, problemId, `${claimId}@${version}`)
      : null;
    if (
      live &&
      (settlement === null ||
        settlement.eventId !== source.eventId ||
        settlement.payloadDigest !== source.payloadDigest ||
        settlement.payloadJson !== source.payloadJson)
    )
      return null;
    return { source, settlement };
  } catch (error) {
    if (error instanceof ScientificInputError) return null;
    throw error;
  }
}

/** Pin exact publications, never the existence of a larger projection head.
 * Historical versions remain usable; current content controls always apply. */
export async function findRelationEndpoints(
  db: D1Database,
  problemId: string,
  input: RelationFileRequest,
  live = true,
): Promise<RelationEndpoints | { failure: "claim" | "gap" }> {
  const target = parseRelationTarget(input.target);
  if (target === null) return { failure: "claim" };
  if (
    target.kind === "claim" &&
    (target.claimId === input.source_claim_id ||
      input.target !== `${target.claimId}@${target.version}`)
  )
    return { failure: "claim" };
  const [source, claimTarget] = await Promise.all([
    claimSource(db, problemId, input.source_claim_id, input.source_version, live),
    target.kind === "claim" && target.claimId !== undefined && target.version !== undefined
      ? claimSource(db, problemId, target.claimId, target.version, live)
      : null,
  ]);
  if (source === null || (target.kind === "claim" && claimTarget === null))
    return { failure: "claim" };
  const claims = [source, ...(claimTarget === null ? [] : [claimTarget])];
  const sources = claims.map((claim) => claim.source);
  const liveClaims = claims.flatMap((claim) =>
    claim.settlement === null ? [] : [claim.settlement],
  );
  if (target.kind === "claim") return { sources, liveClaims };
  if (target.gapId === undefined) return { failure: "gap" };
  let page: Awaited<ReturnType<typeof loadProofGaps>>;
  try {
    page = await loadProofGaps(db, problemId, { target: target.gapId });
  } catch (error) {
    if (error instanceof ProofGapReadError && error.code !== "query") return { failure: "gap" };
    throw error;
  }
  const gap = page.face.gaps.find((candidate) => candidate.gap_id === target.gapId);
  if (
    gap === undefined ||
    gap.content === null ||
    gap.status === "unavailable" ||
    (live && gap.status === "withdrawn")
  )
    return { failure: "gap" };
  const envelopes =
    gap.filing.event_id === gap.last_event.event_id ? [gap.filing] : [gap.filing, gap.last_event];
  const gapSources = await Promise.all(
    envelopes.map((event) => sourceBytes(db, problemId, event.event_id, event.payload_sha256)),
  );
  const availableGapSources = gapSources.filter((source) => source !== null);
  if (availableGapSources.length !== gapSources.length) return { failure: "gap" };
  return {
    sources,
    liveClaims,
    gap: { problemId, gapId: target.gapId, sources: availableGapSources },
  };
}

function endpointGuards(db: D1Database, endpoints: RelationEndpoints): D1PreparedStatement[] {
  const gap = endpoints.gap;
  return [
    ...scientificContentGuards(db, [...endpoints.sources, ...(gap?.sources ?? [])]),
    ...endpoints.liveClaims.flatMap((claim) => settlementReferenceGuards(db, claim)),
    ...(gap === undefined
      ? []
      : [
          db
            .prepare(`SELECT CASE WHEN NOT EXISTS (
          SELECT 1 FROM events e WHERE e.problem_id = ? AND e.object_kind = 'gap'
            AND e.object_id = ? AND e.type NOT IN ('lease.acquired', 'lease.released', 'lease.challenged')
            AND e.id NOT IN (${gap.sources.map(() => "?").join(",")})
        ) THEN 1 ELSE json_extract('[]', '$[SCIENTIFIC_REFERENCE_CHANGED') END`)
            .bind(gap.problemId, gap.gapId, ...gap.sources.map((source) => source.eventId)),
        ]),
  ];
}

function objectId(input: RelationFileRequest): string {
  return relationObjectId({
    kind: input.kind,
    sourceClaimId: input.source_claim_id,
    sourceVersion: input.source_version,
    targetRef: input.target,
  });
}

/** Guards run after this attempt's event, projection and replay in one batch;
 * an unavailable source aborts all of them, including quota settlement. */
export function relationAssertionGuards(
  db: D1Database,
  problemId: string,
  input: RelationFileRequest,
  endpoints: RelationEndpoints,
  eventId: string,
): D1PreparedStatement[] {
  return [
    ...endpointGuards(db, endpoints),
    db
      .prepare(`SELECT CASE WHEN NOT EXISTS (
      SELECT 1 FROM events e WHERE e.problem_id = ? AND e.object_kind = 'relation'
        AND e.object_id = ? AND e.id <> ?
    ) THEN 1 ELSE json_extract('[]', '$[SCIENTIFIC_REFERENCE_CHANGED') END`)
      .bind(problemId, objectId(input), eventId),
  ];
}

export interface RelationAssertionSource {
  readonly problemId: string;
  readonly objectId: string;
  readonly assertion: ScientificContentIdentity;
  readonly assertedByFellow: string;
  readonly status: "asserted" | "disputed";
  readonly endpoints: RelationEndpoints;
}

/** A projection locates the write target but cannot invent the assertion,
 * its author, or its dispute state. Exact-event reads avoid inventory caps. */
export async function findRelationAssertionSource(
  db: D1Database,
  problemId: string,
  input: RelationFileRequest,
): Promise<RelationAssertionSource | null> {
  const relationId = objectId(input);
  const row = await db
    .prepare(`SELECT r.status, r.asserted_by_fellow, r.disputed_by_event,
      e.id, e.seq, p.public_seq
    FROM claim_relations r JOIN events e ON e.id = r.asserted_by_event
      AND e.problem_id = r.problem_id AND e.object_id = ? AND e.object_kind = 'relation'
      AND e.type = 'relation.asserted' AND e.object_version = 1
    JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq
    WHERE r.problem_id = ? AND r.kind = ? AND r.source_claim_id = ?
      AND r.source_version = ? AND r.target_ref = ?`)
    .bind(
      relationId,
      problemId,
      input.kind,
      input.source_claim_id,
      input.source_version,
      input.target,
    )
    .first<{
      status: string;
      asserted_by_fellow: string;
      disputed_by_event: string | null;
      id: string;
      seq: number;
      public_seq: number;
    }>();
  if (row === null) return null;
  const read = await readClaimRelations(db, problemId, row.public_seq, { relationSeq: row.seq });
  const edge = read.relations.find((candidate) => candidate.event === row.id);
  if (
    !read.scopeAvailable ||
    edge === undefined ||
    edge.status === "unavailable" ||
    edge.pins === "unavailable" ||
    edge.kind !== input.kind ||
    edge.source !== `${input.source_claim_id}@${input.source_version}` ||
    edge.target !== input.target ||
    edge.provenance.fellow === null ||
    edge.provenance.fellow !== row.asserted_by_fellow ||
    edge.status !== row.status ||
    (edge.status === "disputed" && edge.dispute?.event !== row.disputed_by_event)
  )
    return null;
  const [assertion, endpoints] = await Promise.all([
    sourceBytes(db, problemId, row.id),
    findRelationEndpoints(db, problemId, input, false),
  ]);
  if (assertion === null || "failure" in endpoints) return null;
  return {
    problemId,
    objectId: relationId,
    assertion,
    endpoints,
    assertedByFellow: edge.provenance.fellow,
    status: edge.status,
  };
}

export function relationDisputeGuards(
  db: D1Database,
  source: RelationAssertionSource,
  eventId: string,
  evidence: SettlementReference | null,
): D1PreparedStatement[] {
  return [
    ...endpointGuards(db, source.endpoints),
    ...scientificContentGuards(db, [source.assertion]),
    ...(evidence === null ? [] : settlementReferenceGuards(db, evidence)),
    db
      .prepare(`SELECT CASE WHEN EXISTS (
      SELECT 1 FROM claim_relations r WHERE r.problem_id = ? AND r.asserted_by_event = ?
        AND r.asserted_by_fellow = ? AND r.status = 'disputed' AND r.disputed_by_event = ?
    ) AND NOT EXISTS (
      SELECT 1 FROM events e WHERE e.problem_id = ? AND e.object_kind = 'relation'
        AND e.object_id = ? AND e.id NOT IN (?, ?)
    ) THEN 1 ELSE json_extract('[]', '$[SCIENTIFIC_REFERENCE_CHANGED') END`)
      .bind(
        source.problemId,
        source.assertion.eventId,
        source.assertedByFellow,
        eventId,
        source.problemId,
        source.objectId,
        source.assertion.eventId,
        eventId,
      ),
  ];
}
