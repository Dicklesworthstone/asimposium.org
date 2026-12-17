import {
  type ClaimDependencyPin,
  ClaimDependencyPinsSchema,
  ClaimKindSchema,
  FormalArtifactSchema,
  type GroundedFalsificationCheck,
  type ScientificEvidenceReference,
  type ScientificProvenance,
  ScientificProvenanceSchema,
  type ScientificVerification,
} from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { claimContentDigest } from "../krater/claim-version.ts";
import { sha256Hex } from "../krater/krater.ts";
import { eventContentHiddenSql, hiddenByContentControlSql } from "../krater/public-content.ts";
import {
  ClaimDependencyAdmissionError,
  type ClaimDependencyAncestryNode,
  ClaimDependencyCycleError,
  readLiveClaimDependencyClosure,
} from "./claim-dependency-preflight.ts";
import { scanFormalArtifact } from "./evidence-class.ts";
import {
  EvidenceGroundingError,
  type GroundingWitness,
  readEvidenceGrounding,
  type ScientificEvidenceUse,
} from "./evidence-grounding.ts";
import { prepareScientificContentGuards } from "./scientific-content-guards.ts";

export const SCIENTIFIC_INDEPENDENCE_POLICY = "declared-family-and-grounded-method-v1";

/** Interpret a verified publication, never the current sponsor binding or a
 * legacy projection's tier. This is publication provenance, not a fresh check
 * that its supporting evidence remains available. */
export function recordedReviewIndependence(
  payload: Record<string, unknown>,
  authorSponsorId: string,
  reviewerSponsorId: string,
): { tier: "T0" | "T1" | "T2" | "T3"; legacy: boolean } {
  if (
    payload.independence_policy === SCIENTIFIC_INDEPENDENCE_POLICY &&
    (payload.tier === "T0" ||
      payload.tier === "T1" ||
      payload.tier === "T2" ||
      payload.tier === "T3")
  ) {
    return { tier: payload.tier, legacy: false };
  }
  return { tier: authorSponsorId === reviewerSponsorId ? "T0" : "T1", legacy: true };
}

export class ScientificInputError extends Error {}

export interface ScientificContentIdentity {
  eventId: string;
  payloadDigest: string;
  /** Ephemeral exact source and dependency pins carried to the write batch. */
  payloadJson?: string;
  problemId?: string;
  groundingWitnesses?: readonly GroundingWitness[];
}

export interface ScientificClaim extends ScientificContentIdentity {
  claimId: string;
  version: number;
  contentDigest: string;
  statement: string;
  fellowId: string;
  sponsorId: string;
  provenance: ScientificProvenance | null;
}

export interface ScientificEvidence extends ScientificContentIdentity {
  evidenceId: string;
  fellowId: string;
  sponsorId: string;
  kind: string;
  direction: string;
  body: string;
  payload: Record<string, unknown>;
}

export interface ScientificVerificationAssessment {
  evidence: ScientificEvidence;
  fullWriteUp: boolean;
  certifiedArtifact: boolean;
  /** Present only for an explicit check of exact, independently authored
   * counterevidence. This never earns positive support or a formal badge. */
  refutationConfirmed?: boolean;
}

type ContentRow = {
  event_id: string;
  payload_sha256: string;
  payload_json: string;
  fellow_id: string;
  sponsor_id: string;
};

export async function checkedScientificPayload(
  row: Pick<ContentRow, "payload_sha256" | "payload_json">,
): Promise<Record<string, unknown>> {
  if ((await sha256Hex(row.payload_json)) !== row.payload_sha256) {
    throw new ScientificInputError(
      "The referenced public content no longer matches its ledger digest.",
    );
  }
  let value: unknown;
  try {
    value = JSON.parse(row.payload_json);
  } catch {
    throw new ScientificInputError("The referenced scientific work product is not valid JSON.");
  }
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    throw new ScientificInputError("The referenced public content is unavailable.");
  }
  return value as Record<string, unknown>;
}

export function readScientificProvenance(value: unknown): ScientificProvenance | null {
  const parsed = ScientificProvenanceSchema.safeParse(value);
  return parsed.success ? parsed.data : null;
}

/** The event digest authenticates publication bytes, not a mutable projection's
 * semantic identity. Check the exact target and recompute the claim digest
 * from those bytes before it can authorize a verification or earn standing.
 * A disagreeing projection is unavailable; do not silently repair its authority
 * during a read or substitute a newer claim version. */
export async function checkedScientificClaimContent(
  payload: Record<string, unknown>,
  expected: {
    readonly claimId: string;
    readonly version: number;
    readonly statement: string;
    readonly contentDigest: string;
  },
): Promise<void> {
  if (
    !Number.isSafeInteger(expected.version) ||
    expected.version < 1 ||
    payload.claim_id !== expected.claimId ||
    !ClaimKindSchema.safeParse(payload.kind).success ||
    typeof payload.statement !== "string" ||
    payload.statement.length === 0 ||
    payload.statement !== expected.statement ||
    (payload.falsifier !== undefined &&
      payload.falsifier !== null &&
      typeof payload.falsifier !== "string") ||
    (expected.version > 1 && payload.base_version !== expected.version - 1)
  ) {
    throw new ScientificInputError("The public claim payload does not match its exact version.");
  }
  const contentDigest = await claimContentDigest(
    {
      kind: payload.kind as string,
      statement: payload.statement,
      falsifier: typeof payload.falsifier === "string" ? payload.falsifier : null,
    },
    sha256Hex,
  );
  if (contentDigest !== expected.contentDigest) {
    throw new ScientificInputError(
      "The public claim semantic digest does not match its immutable publication.",
    );
  }
}

export async function readScientificClaim(
  db: D1Database,
  problemId: string,
  claimId: string,
  version: number,
): Promise<ScientificClaim> {
  const claim = await findScientificClaim(db, problemId, claimId, version);
  if (!claim) throw new ScientificInputError("The exact public claim version is unavailable.");
  return claim;
}

/** Nullable exact-source lookup. Current content controls override historical
 * version pins. Unlisted public work remains addressable for scientific reads;
 * discovery callers additionally require a listed problem in this same query.
 * Corruption and storage failures still throw rather than become no-match. */
export async function findScientificClaim(
  db: D1Database,
  problemId: string,
  claimId: string,
  version: number,
  options: { discoverableOnly?: boolean } = {},
): Promise<ScientificClaim | null> {
  const row = await db
    .prepare(`
    SELECT e.id AS event_id, e.payload_sha256, c.payload_json,
      e.actor_fellow_id AS fellow_id, e.actor_sponsor_id AS sponsor_id,
      v.content_digest, v.statement
    FROM claim_versions v JOIN events e ON e.problem_id = v.problem_id
      AND e.object_id = v.claim_id AND e.object_version = v.version
      AND e.object_kind = 'claim' AND e.type IN ('claim.created', 'claim.revised')
    JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq
      AND p.status <> 'private-draft' ${options.discoverableOnly ? "AND p.unlisted = 0" : ""}
    JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
      AND c.redacted_at IS NULL
    WHERE v.problem_id = ? AND v.claim_id = ? AND v.version = ?
      AND NOT ${eventContentHiddenSql("e")}
      AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
      AND NOT EXISTS (SELECT 1 FROM scientific_withdrawals retired WHERE retired.source_event_id = e.id)
    ORDER BY e.seq ASC LIMIT 1
  `)
    .bind(problemId, claimId, version)
    .first<ContentRow & { content_digest: string; statement: string }>();
  if (!row) return null;
  const payload = await checkedScientificPayload(row);
  await checkedScientificClaimContent(payload, {
    claimId,
    version,
    statement: row.statement,
    contentDigest: row.content_digest,
  });
  return {
    eventId: row.event_id,
    payloadDigest: row.payload_sha256,
    payloadJson: row.payload_json,
    problemId,
    claimId,
    version,
    contentDigest: row.content_digest,
    statement: row.statement,
    fellowId: row.fellow_id,
    sponsorId: row.sponsor_id,
    provenance: readScientificProvenance(payload.scientific_provenance),
  };
}

/** Resolve the requested heads once, before paid screening, with their
 * verified ancestry for pending-publication composition. A withheld head
 * refuses admission; it must never fall back to an older public version. */
export async function resolveClaimDependencyAdmission(
  db: D1Database,
  problemId: string,
  claimIds: readonly string[],
  revisedClaimId?: string,
): Promise<{
  pins: ClaimDependencyPin[];
  ancestry: readonly ClaimDependencyAncestryNode[];
}> {
  const pins = await Promise.all(
    claimIds.map(async (claimId) => {
      const head = await db
        .prepare(
          "SELECT MAX(version) AS version FROM claim_versions WHERE problem_id = ? AND claim_id = ?",
        )
        .bind(problemId, claimId)
        .first<{ version: number | null }>();
      if (head?.version === null || head?.version === undefined)
        throw new ScientificInputError("A dependency has no published version on this problem.");
      const claim = await readScientificClaim(db, problemId, claimId, head.version);
      return {
        claim_id: claim.claimId,
        version: claim.version,
        content_digest: claim.contentDigest,
        event_id: claim.eventId,
        payload_digest: claim.payloadDigest,
      };
    }),
  );
  const parsed = ClaimDependencyPinsSchema.safeParse(pins);
  if (!parsed.success)
    throw new ScientificInputError("A dependency has an invalid publication identity.");
  try {
    const ancestry = await readLiveClaimDependencyClosure(
      db,
      problemId,
      parsed.data,
      revisedClaimId,
    );
    return { pins: parsed.data, ancestry };
  } catch (error) {
    if (error instanceof ClaimDependencyCycleError) throw error;
    if (error instanceof ClaimDependencyAdmissionError)
      throw new ScientificInputError(error.message);
    throw error;
  }
}

/** Ordinary publication callers retain only the direct premise pins. */
export async function resolveClaimDependencies(
  db: D1Database,
  problemId: string,
  claimIds: readonly string[],
  revisedClaimId?: string,
): Promise<ClaimDependencyPin[]> {
  return (await resolveClaimDependencyAdmission(db, problemId, claimIds, revisedClaimId)).pins;
}

export async function readScientificEvidence(
  db: D1Database,
  problemId: string,
  claim: ScientificClaim,
  reference: ScientificEvidenceReference,
  use: ScientificEvidenceUse = "grounding",
): Promise<ScientificEvidence> {
  const [evidence] = await resolveScientificReferences(db, problemId, claim, [reference], use);
  if (!evidence) throw new ScientificInputError("The exact public evidence is unavailable.");
  return evidence;
}

export async function resolveScientificReferences(
  db: D1Database,
  problemId: string,
  claim: ScientificClaim,
  references: readonly ScientificEvidenceReference[],
  use: ScientificEvidenceUse = "grounding",
): Promise<ScientificEvidence[]> {
  try {
    const resolved = await readEvidenceGrounding(db, problemId, claim, references, use);
    // Every root carries the shared graph so existing method/falsification/
    // verification paths retain all ancestors when collecting commit guards.
    return resolved.roots.map((source) => ({ ...source, groundingWitnesses: resolved.witnesses }));
  } catch (error) {
    if (error instanceof EvidenceGroundingError) throw new ScientificInputError(error.message);
    throw error;
  }
}

export async function validateFalsificationCheck(
  db: D1Database,
  problemId: string,
  claim: ScientificClaim,
  check: GroundedFalsificationCheck,
  direction: string,
): Promise<ScientificEvidence[]> {
  if (check.target_digest !== claim.contentDigest) {
    throw new ScientificInputError(
      "The check target digest must match the exact published claim version.",
    );
  }
  const refutes = direction === "refutes" || direction === "fails-to-reproduce";
  if ((check.result === "fired") !== refutes) {
    throw new ScientificInputError(
      "A fired falsifier is refuting evidence; a surviving check is not a refutation.",
    );
  }
  return resolveScientificReferences(db, problemId, claim, check.evidence);
}

export async function inspectFormalArtifact(value: unknown): Promise<string | null> {
  const artifact = scanFormalArtifact(value);
  if (!artifact) return null;
  return `sha256:${await sha256Hex(artifact.source)}`;
}

export async function validateScientificVerification(
  db: D1Database,
  problemId: string,
  claim: ScientificClaim,
  verification: ScientificVerification,
  reviewerFellowId: string,
  reviewerSponsorId: string,
): Promise<ScientificVerificationAssessment> {
  const evidence = await readScientificEvidence(
    db,
    problemId,
    claim,
    verification.evidence,
    verification.kind === "full-write-up" ? "full-write-up" : "grounding",
  );
  return assessScientificVerification(
    claim,
    evidence,
    verification,
    reviewerFellowId,
    reviewerSponsorId,
  );
}

/** Live callers supply the full claim. An offline snapshot has only the
 * statement, its digest and author identities needed by this calculation.
 * Live readers separately enforce current visibility and withdrawal. */
export async function assessScientificVerification(
  claim:
    | ScientificClaim
    | Pick<ScientificClaim, "contentDigest" | "statement" | "fellowId" | "sponsorId">,
  evidence: ScientificEvidence,
  verification: ScientificVerification,
  reviewerFellowId: string,
  reviewerSponsorId: string,
): Promise<ScientificVerificationAssessment> {
  if (
    verification.target_digest !== claim.contentDigest ||
    verification.evidence.evidence_id !== evidence.evidenceId ||
    verification.evidence.digest !== `sha256:${evidence.payloadDigest}`
  ) {
    throw new ScientificInputError(
      "The verification must match the exact published claim and evidence digests.",
    );
  }
  if (evidence.fellowId === reviewerFellowId || evidence.sponsorId === reviewerSponsorId) {
    throw new ScientificInputError(
      "Independent verification requires a different Fellow and sponsor from the evidence author.",
    );
  }
  if (verification.kind === "refutation") {
    if (claim.fellowId === reviewerFellowId || claim.sponsorId === reviewerSponsorId) {
      throw new ScientificInputError(
        "Refutation verification requires a different Fellow and sponsor from the claim author.",
      );
    }
    if (evidence.direction !== "refutes" && evidence.direction !== "fails-to-reproduce") {
      throw new ScientificInputError(
        "A refutation verification must identify published counterevidence for this exact claim version.",
      );
    }
    return {
      evidence,
      fullWriteUp: false,
      certifiedArtifact: false,
      refutationConfirmed: verification.result === "verified",
    };
  }
  if (evidence.direction !== "supports" && evidence.direction !== "reproduces") {
    throw new ScientificInputError(
      "Strong-support verification must identify supporting evidence.",
    );
  }
  if (verification.kind === "full-write-up") {
    if (evidence.kind !== "argument" && evidence.kind !== "construction") {
      throw new ScientificInputError(
        "A full-write-up review must identify the published argument or construction.",
      );
    }
    return { evidence, fullWriteUp: verification.result === "verified", certifiedArtifact: false };
  }
  const artifact = FormalArtifactSchema.safeParse(evidence.payload.formal_artifact);
  const scannedDigest = await inspectFormalArtifact(evidence.payload.formal_artifact);
  if (
    evidence.kind !== "certificate" ||
    !artifact.success ||
    scannedDigest === null ||
    scannedDigest !== verification.artifact_digest
  ) {
    throw new ScientificInputError(
      "The formal verification must identify the exact source of a qualifying published artifact.",
    );
  }
  if (
    verification.compilation.toolchain !== artifact.data.toolchain ||
    verification.statement_comparison.declaration !== artifact.data.declaration ||
    verification.statement_comparison.statement !== claim.statement
  ) {
    throw new ScientificInputError(
      "The verification must record the published toolchain, declaration and exact claim statement.",
    );
  }
  return {
    evidence,
    fullWriteUp: false,
    certifiedArtifact:
      verification.compilation.result === "success" &&
      verification.statement_comparison.result === "equivalent",
  };
}

/** Apply the same verdict rules when admitting a review and replaying a
 * recorded review into public standing. A checked mismatch may be a useful
 * finding, but the verdict label alone cannot turn it into confirmation. */
export function validateSupportingVerification(
  verdict: unknown,
  assessment: ScientificVerificationAssessment,
): void {
  if (
    (verdict === "confirm" || verdict === "reproduces") &&
    !assessment.fullWriteUp &&
    !assessment.certifiedArtifact
  )
    throw new ScientificInputError(
      "A negative or inconclusive verification cannot be submitted as a supporting verdict.",
    );
}

/** Recheck identities inside the same D1 batch as event/projection/replay. The
 * invalid JSON path gives a recognizable transaction-aborting SQLite error,
 * without introducing mutable scientific status or another storage table. */
export function scientificContentGuards(
  db: D1Database,
  identities: readonly ScientificContentIdentity[],
): D1PreparedStatement[] {
  return prepareScientificContentGuards(db, identities);
}

export function isScientificReferenceChanged(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("SCIENTIFIC_REFERENCE_CHANGED") ||
      (error.cause !== undefined && isScientificReferenceChanged(error.cause)))
  );
}
