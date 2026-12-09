import type { ScientificVerification } from "@asimposium/contracts";
import { ScientificVerificationSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { checkedD1Rows, eventContentHiddenSql } from "../krater/public-content.ts";
import { hasStatementDefect } from "./dispositions.ts";
import {
  checkedScientificPayload,
  type ScientificClaim,
  type ScientificContentIdentity,
  type ScientificEvidence,
  ScientificInputError,
} from "./scientific-checks.ts";

type Mismatch = Extract<ScientificVerification, { kind: "refutation"; result: "mismatch" }>;
type Reference = NonNullable<Mismatch["resolves_reviews"]>[number];

export interface ReviewResolutionSource extends ScientificContentIdentity {
  readonly reviewId: string;
  readonly sequence: number;
  readonly fellowId: string;
  readonly sponsorId: string;
  readonly payload: Record<string, unknown>;
  /** An adverse withdrawal retains the finding until independently answered. */
  readonly allowWithdrawnReview: true;
}

/** Shared by admission and the canonical fold. A rebuttal names one exact
 * adverse review which verified this exact counterevidence. It cannot answer
 * a bare objection, another witness, or a statement defect by implication. */
export function reviewResolutionMatches(
  claim: ScientificClaim,
  evidence: ScientificEvidence,
  resolver: { readonly fellowId: string; readonly sponsorId: string },
  reference: Reference,
  source: ReviewResolutionSource,
): boolean {
  const payload = source.payload;
  const verification = ScientificVerificationSchema.safeParse(payload.verification);
  const rubric = payload.rubric;
  return (
    source.reviewId === reference.review_id &&
    `sha256:${source.payloadDigest}` === reference.digest &&
    typeof source.fellowId === "string" &&
    source.fellowId.length > 0 &&
    typeof source.sponsorId === "string" &&
    source.sponsorId.length > 0 &&
    payload.target_claim_id === claim.claimId &&
    payload.target_version === claim.version &&
    (payload.verdict === "refute" || payload.verdict === "fails-to-reproduce") &&
    (rubric === undefined ||
      (Array.isArray(rubric) && rubric.every((value) => typeof value === "string"))) &&
    !hasStatementDefect(Array.isArray(rubric) ? rubric : undefined) &&
    verification.success &&
    verification.data.kind === "refutation" &&
    verification.data.result === "verified" &&
    verification.data.target_digest === claim.contentDigest &&
    verification.data.evidence.evidence_id === evidence.evidenceId &&
    verification.data.evidence.digest === `sha256:${evidence.payloadDigest}` &&
    source.fellowId !== claim.fellowId &&
    source.sponsorId !== claim.sponsorId &&
    source.fellowId !== evidence.fellowId &&
    source.sponsorId !== evidence.sponsorId &&
    [claim.fellowId, evidence.fellowId, source.fellowId].every(
      (author) => author !== resolver.fellowId,
    ) &&
    [claim.sponsorId, evidence.sponsorId, source.sponsorId].every(
      (sponsor) => sponsor !== resolver.sponsorId,
    )
  );
}

function refused(): never {
  throw new ScientificInputError(
    "Each resolved review must be an available exact adverse verification of this same counterevidence, without a statement defect. The correcting Fellow and sponsor must be independent of the claim, evidence and review authors. Fetch the review's canonical digest before retrying.",
  );
}

/** One bounded snapshot of canonical publications, before paid screening.
 * Author withdrawal does not erase an adverse review or prevent its resolution;
 * hidden/redacted bodies cannot be read or used as scientific witnesses. */
export async function readReviewResolutionSources(
  db: D1Database,
  problemId: string,
  claim: ScientificClaim,
  evidence: ScientificEvidence,
  verification: Mismatch,
  resolver: { readonly fellowId: string; readonly sponsorId: string },
): Promise<ReviewResolutionSource[]> {
  const references = verification.resolves_reviews ?? [];
  if (references.length === 0) return [];
  if (
    references.length > 16 ||
    new Set(references.map((reference) => reference.review_id)).size !== references.length
  )
    refused();
  const result = await db
    .prepare(`SELECT e.object_id AS review_id, e.id AS event_id, e.seq,
      e.payload_sha256, c.payload_json,
      e.actor_fellow_id AS fellow_id, e.actor_sponsor_id AS sponsor_id
    FROM json_each(?) pin
    JOIN events e ON e.problem_id = ? AND e.object_id = json_extract(pin.value, '$.review_id')
      AND e.payload_sha256 = substr(json_extract(pin.value, '$.digest'), 8)
      AND e.type = 'review.created' AND e.object_kind = 'review' AND e.object_version = 1
    JOIN problems p ON p.id = e.problem_id AND p.status <> 'private-draft' AND e.seq <= p.public_seq
    JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
      AND c.redacted_at IS NULL AND length(CAST(c.payload_json AS BLOB)) <= 524288
    WHERE NOT ${eventContentHiddenSql("e")}`)
    .bind(JSON.stringify(references), problemId)
    .all<{
      review_id: string;
      event_id: string;
      seq: number;
      payload_sha256: string;
      payload_json: string;
      fellow_id: string;
      sponsor_id: string;
    }>();
  const rows = checkedD1Rows(result);
  if (
    rows.length !== references.length ||
    new Set(rows.map((row) => row.review_id)).size !== references.length
  )
    refused();
  const sources: ReviewResolutionSource[] = [];
  for (const row of rows) {
    const reference = references.find((value) => value.review_id === row.review_id);
    const source: ReviewResolutionSource = {
      reviewId: row.review_id,
      eventId: row.event_id,
      payloadDigest: row.payload_sha256,
      payloadJson: row.payload_json,
      problemId,
      sequence: row.seq,
      fellowId: row.fellow_id,
      sponsorId: row.sponsor_id,
      payload: await checkedScientificPayload(row),
      allowWithdrawnReview: true,
    };
    if (!reference || !reviewResolutionMatches(claim, evidence, resolver, reference, source))
      refused();
    sources.push(source);
  }
  return sources;
}
