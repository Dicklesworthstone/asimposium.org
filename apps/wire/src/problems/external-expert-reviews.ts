/**
 * Operator-audited ExternalExpertReviewRecord storage & lookup (Fable §6.2 &
 * 2026-11-02 decision; bead nkz2).
 *
 * Famous problems (`famous_guardrail IS NOT NULL`) cannot resolve on bare
 * caller-supplied prose. An operator records a verifiable, attributed external
 * expert review record anchored to the exact `(claim_id, claim_version,
 * content_digest)` and `no_claim_boundary`, and `prepareProblemResolution`
 * binds that exact unrevoked row into its atomic terminal SQL guard.
 */

import {
  ExternalExpertReviewCreateRequestSchema,
  ExternalExpertReviewIdPattern,
  type ExternalExpertReviewRecord,
  ExternalExpertReviewRecordSchema,
  type ExternalExpertReviewRevokeRequest,
  type ProblemNoClaimBoundary,
  ProblemNoClaimBoundarySchema,
  STEP_UP_NO_CLOCK_SKEW,
  stepUpIsRecent,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { canonicalJson, sha256Hex } from "../krater/krater.ts";
import { checkedD1Batch, checkedD1Rows, eventContentHiddenSql } from "../krater/public-content.ts";
import { findScientificClaim, ScientificInputError } from "../ledger/scientific-checks.ts";
import { mintModerationId } from "../moderation/store.ts";
import { scanFieldsForCredentials } from "../screening/credential-scan.ts";

const CROCKFORD = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

function mintExternalReviewId(): string {
  const bytes = new Uint8Array(26);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const b of bytes) out += CROCKFORD[b & 31];
  return `EER-${out}`;
}

interface ExternalReviewRow {
  review_record_id: string;
  problem_id: string;
  claim_id: string;
  claim_version: number;
  claim_content_digest: string;
  reviewer_name: string;
  reviewer_affiliation: string;
  reviewer_identifier: string;
  attestation_locator: string;
  attestation_sha256: string;
  verdict: "supports-resolution" | "withheld" | "rejects-resolution";
  reviewed_at: string;
  no_claim_boundary_json: string;
  verified_by_operator_id: string;
  created_at: string;
  revoked_at: string | null;
  create_key_digest: string | null;
  create_request_digest: string | null;
}

function rowToRecord(row: ExternalReviewRow): ExternalExpertReviewRecord {
  return ExternalExpertReviewRecordSchema.parse({
    review_record_id: row.review_record_id,
    problem_id: row.problem_id,
    claim_id: row.claim_id,
    claim_version: row.claim_version,
    claim_content_digest: row.claim_content_digest,
    reviewer: {
      name: row.reviewer_name,
      affiliation: row.reviewer_affiliation,
      identifier: row.reviewer_identifier,
    },
    attestation_locator: row.attestation_locator,
    attestation_sha256: row.attestation_sha256,
    verdict: row.verdict,
    reviewed_at: row.reviewed_at,
    no_claim_boundary: ProblemNoClaimBoundarySchema.parse(JSON.parse(row.no_claim_boundary_json)),
    verified_by_operator_id: row.verified_by_operator_id,
    created_at: row.created_at,
    revoked_at: row.revoked_at,
  });
}

/** An attestation must name readable, digest-verified publication bytes, not
 * merely a retained claim_versions projection. Historical versions and
 * unlisted public problems remain eligible; present-day content controls and
 * withdrawals still override those pins. */
async function findExternalReviewClaim(
  db: D1Database,
  problemId: string,
  claimId: string,
  version: number,
) {
  let claim: Awaited<ReturnType<typeof findScientificClaim>>;
  try {
    claim = await findScientificClaim(db, problemId, claimId, version);
  } catch (error) {
    if (!(error instanceof ScientificInputError)) throw error;
    return null;
  }
  if (claim === null || typeof claim.payloadJson !== "string") return null;
  const retracted = await db
    .prepare(
      `SELECT 1 FROM retractions
       WHERE problem_id = ? AND target_object IN (?, ?) LIMIT 1`,
    )
    .bind(problemId, claimId, `${claimId}@${version}`)
    .first();
  return retracted === null ? { ...claim, payloadJson: claim.payloadJson } : null;
}

export type RecordExternalReviewResult =
  | { readonly ok: true; readonly record: ExternalExpertReviewRecord }
  | {
      readonly ok: false;
      readonly status: 400 | 403 | 404 | 409 | 422;
      readonly code:
        | "STEP_UP_REQUIRED"
        | "PROBLEM_NOT_FOUND"
        | "CLAIM_NOT_FOUND"
        | "SCHEMA_INVALID"
        | "SECRET_SHAPED_CONTENT"
        | "IDEMPOTENCY_KEY_INVALID"
        | "IDEMPOTENCY_CONFLICT";
      readonly detail: string;
    };

export async function recordExternalExpertReview(
  db: D1Database,
  problemId: string,
  operatorId: string,
  rawInput: unknown,
  idempotencyKey?: string,
): Promise<RecordExternalReviewResult> {
  const parsed = ExternalExpertReviewCreateRequestSchema.safeParse(rawInput);
  if (!parsed.success) {
    return {
      ok: false,
      status: 422,
      code: "SCHEMA_INVALID",
      detail: "External expert review record payload does not match the contract.",
    };
  }
  // A new sign-in must not turn an exact retry into a different attestation.
  const { step_up_authenticated_at: signedInAt, ...input } = parsed.data;
  if (signedInAt !== undefined && !stepUpIsRecent(signedInAt, STEP_UP_NO_CLOCK_SKEW)) {
    return {
      ok: false,
      status: 403,
      code: "STEP_UP_REQUIRED",
      detail: "Recording an outside expert review needs a sign-in from the last fifteen minutes.",
    };
  }
  if (
    idempotencyKey !== undefined &&
    /^[A-Za-z0-9._-]{1,160}$/.exec(idempotencyKey)?.[0] !== idempotencyKey
  ) {
    return {
      ok: false,
      status: 400,
      code: "IDEMPOTENCY_KEY_INVALID",
      detail: "Retain one Idempotency-Key of 1–160 letters, digits, dots, underscores or hyphens.",
    };
  }
  const keyDigest = idempotencyKey === undefined ? null : await sha256Hex(idempotencyKey);
  const requestDigest = keyDigest === null ? null : await sha256Hex(canonicalJson(input));

  // An authenticated retry recovers its original review even after the claim
  // changes. It never creates another attestation or replaces the reviewed bytes.
  // Return current revocation metadata so recovery cannot revive a revoked review.
  const replay = async (): Promise<RecordExternalReviewResult | undefined> => {
    if (keyDigest === null) return undefined;
    const saved = await db
      .prepare(
        `SELECT * FROM external_expert_reviews
         WHERE problem_id = ? AND verified_by_operator_id = ? AND create_key_digest = ?`,
      )
      .bind(problemId, operatorId, keyDigest)
      .first<ExternalReviewRow>();
    if (!saved) return undefined;
    if (saved.create_request_digest !== requestDigest) {
      return {
        ok: false,
        status: 409,
        code: "IDEMPOTENCY_CONFLICT",
        detail: "This key already identifies a different external expert review. Nothing changed.",
      };
    }
    return { ok: true, record: rowToRecord(saved) };
  };
  const previous = await replay();
  if (previous !== undefined) return previous;
  const boundaryJson = canonicalJson(input.no_claim_boundary);

  // P7 / Rule A9 hard egress wall: never store credential-shaped material in review records.
  const credentialHits = scanFieldsForCredentials({
    reviewer_name: input.reviewer.name,
    reviewer_affiliation: input.reviewer.affiliation,
    reviewer_identifier: input.reviewer.identifier,
    attestation_locator: input.attestation_locator,
    no_claim_boundary_json: boundaryJson,
    reason: input.reason,
  });
  if (credentialHits.length > 0) {
    return {
      ok: false,
      status: 422,
      code: "SECRET_SHAPED_CONTENT",
      detail: "External expert review fields contain credential-shaped text and were refused.",
    };
  }

  const problem = await db
    .prepare("SELECT id, status FROM problems WHERE id = ?")
    .bind(problemId)
    .first<{ id: string; status: string }>();
  if (!problem || problem.status === "private-draft") {
    const concurrent = await replay();
    if (concurrent !== undefined) return concurrent;
    return {
      ok: false,
      status: 404,
      code: "PROBLEM_NOT_FOUND",
      detail: `No published problem with id '${problemId}' exists.`,
    };
  }

  const claim = await findExternalReviewClaim(db, problemId, input.claim_id, input.claim_version);
  if (claim === null) {
    const concurrent = await replay();
    if (concurrent !== undefined) return concurrent;
    return {
      ok: false,
      status: 404,
      code: "CLAIM_NOT_FOUND",
      detail: `No active canonical claim version ${input.claim_id}@${input.claim_version} exists on problem '${problemId}'.`,
    };
  }

  const reviewRecordId = mintExternalReviewId();
  const createdAt = new Date().toISOString();
  const record = ExternalExpertReviewRecordSchema.parse({
    review_record_id: reviewRecordId,
    problem_id: problemId,
    claim_id: input.claim_id,
    claim_version: input.claim_version,
    claim_content_digest: claim.contentDigest,
    reviewer: input.reviewer,
    attestation_locator: input.attestation_locator,
    attestation_sha256: input.attestation_sha256,
    verdict: input.verdict,
    reviewed_at: input.reviewed_at,
    no_claim_boundary: input.no_claim_boundary,
    verified_by_operator_id: operatorId,
    created_at: createdAt,
    revoked_at: null,
  });
  const afterStateDigest = await sha256Hex(canonicalJson(record));
  const auditEventId = `OA-${reviewRecordId.slice(4)}`;
  const auditTarget = `${problemId}/${input.claim_id}@${input.claim_version}`.slice(0, 128);
  const auditReason =
    input.reason ??
    `Recorded external expert review ${reviewRecordId} (${input.verdict}) anchored to ${claim.contentDigest}.`.slice(
      0,
      1000,
    );

  // Atomically commit both the structured review record and its immutable
  // operator_audit row ONLY IF the exact bytes verified above remain public
  // and unchanged at commit time. Digest columns alone cannot detect a body
  // changed after validation without updating its advertised hash.
  let inserted: number;
  try {
    const batchResults = checkedD1Batch(
      await db.batch([
        db
          .prepare(
            `INSERT INTO external_expert_reviews
             (review_record_id, problem_id, claim_id, claim_version, claim_content_digest,
              reviewer_name, reviewer_affiliation, reviewer_identifier,
              attestation_locator, attestation_sha256, verdict, reviewed_at,
              no_claim_boundary_json, verified_by_operator_id, created_at,
              create_key_digest, create_request_digest)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
           WHERE EXISTS (
             SELECT 1
             FROM problems p
             JOIN claim_versions cv ON cv.problem_id = p.id
             JOIN events e ON e.id = ? AND e.problem_id = cv.problem_id
               AND e.object_kind = 'claim' AND e.object_id = cv.claim_id
               AND e.object_version = cv.version
               AND e.type = CASE WHEN cv.version = 1 THEN 'claim.created' ELSE 'claim.revised' END
             JOIN event_content ec ON ec.event_id = e.id
               AND ec.payload_sha256 = e.payload_sha256
             WHERE p.id = ?
               AND p.status <> 'private-draft'
               AND e.seq <= p.public_seq
               AND cv.claim_id = ?
               AND cv.version = ?
               AND cv.content_digest = ?
               AND cv.statement = ?
               AND e.payload_sha256 = ?
               AND ec.payload_json = ?
               AND ec.redacted_at IS NULL
               AND NOT ${eventContentHiddenSql("e")}
               AND NOT EXISTS (
                 SELECT 1 FROM retractions r
                 WHERE r.problem_id = cv.problem_id
                   AND r.target_object IN (cv.claim_id, cv.claim_id || '@' || cv.version)
               )
               AND NOT EXISTS (
                 SELECT 1 FROM scientific_withdrawals retired WHERE retired.source_event_id = e.id
               )
           )`,
          )
          .bind(
            reviewRecordId,
            problemId,
            input.claim_id,
            input.claim_version,
            claim.contentDigest,
            input.reviewer.name,
            input.reviewer.affiliation,
            input.reviewer.identifier,
            input.attestation_locator,
            input.attestation_sha256,
            input.verdict,
            input.reviewed_at,
            boundaryJson,
            operatorId,
            createdAt,
            keyDigest,
            requestDigest,
            claim.eventId,
            problemId,
            input.claim_id,
            input.claim_version,
            claim.contentDigest,
            claim.statement,
            claim.payloadDigest,
            claim.payloadJson,
          ),
        db
          .prepare(
            `INSERT INTO operator_audit
             (event_id, seq, operator_id, action, target_id, reason, before_state_digest, after_state_digest, created_at)
           SELECT ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM operator_audit), ?, ?, ?, ?, NULL, ?, ?
           WHERE EXISTS (SELECT 1 FROM external_expert_reviews WHERE review_record_id = ?)`,
          )
          .bind(
            auditEventId,
            operatorId,
            "external-expert-review-recorded",
            auditTarget,
            auditReason,
            afterStateDigest,
            createdAt,
            reviewRecordId,
          ),
      ]),
      2,
    );
    inserted = batchResults[0]?.meta?.changes ?? 0;
  } catch (error) {
    // The unique command index rolls back both inserts for a concurrent loser.
    const concurrent = await replay();
    if (concurrent !== undefined) return concurrent;
    throw error;
  }

  if (inserted !== 1) {
    const concurrent = await replay();
    if (concurrent !== undefined) return concurrent;
    return {
      ok: false,
      status: 404,
      code: "CLAIM_NOT_FOUND",
      detail: `Claim version ${input.claim_id}@${input.claim_version} on problem '${problemId}' is no longer active.`,
    };
  }

  return { ok: true, record };
}

export async function listExternalExpertReviews(
  db: D1Database,
  problemId: string,
): Promise<ExternalExpertReviewRecord[]> {
  const rows = await db
    .prepare(
      `SELECT * FROM external_expert_reviews
       WHERE problem_id = ?
       ORDER BY created_at DESC LIMIT 50`,
    )
    .bind(problemId)
    .all<ExternalReviewRow>();
  return checkedD1Rows(rows, "External expert review read failed").map(rowToRecord);
}

/** A review can be revoked only once. Concurrent operators and lost-response
 * retries recover the first decision without rewriting its audit entry. */
export async function revokeExternalExpertReview(
  db: D1Database,
  problemId: string,
  operatorId: string,
  input: ExternalExpertReviewRevokeRequest,
): Promise<ExternalExpertReviewRecord | null> {
  const read = db
    .prepare("SELECT * FROM external_expert_reviews WHERE problem_id = ? AND review_record_id = ?")
    .bind(problemId, input.review_record_id);
  const row = await read.first<ExternalReviewRow>();
  if (!row) return null;
  const before = rowToRecord(row);
  if (before.revoked_at !== null) return before;

  const revokedAt = new Date().toISOString();
  const after = { ...before, revoked_at: revokedAt };
  const [beforeDigest, afterDigest] = await Promise.all([
    sha256Hex(canonicalJson(before)),
    sha256Hex(canonicalJson(after)),
  ]);
  const results = checkedD1Batch(
    await db.batch([
      db
        .prepare(
          `INSERT INTO operator_audit
         (event_id, seq, operator_id, action, target_id, reason, before_state_digest, after_state_digest, created_at)
         SELECT ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM operator_audit), ?,
                'external-expert-review-revoked', review_record_id, ?, ?, ?, ?
         FROM external_expert_reviews
         WHERE problem_id = ? AND review_record_id = ? AND revoked_at IS NULL`,
        )
        .bind(
          mintModerationId("OA"),
          operatorId,
          input.reason,
          beforeDigest,
          afterDigest,
          revokedAt,
          problemId,
          input.review_record_id,
        ),
      db
        .prepare(
          `UPDATE external_expert_reviews SET revoked_at = ?, revoked_by_operator_id = ?
         WHERE problem_id = ? AND review_record_id = ? AND revoked_at IS NULL`,
        )
        .bind(revokedAt, operatorId, problemId, input.review_record_id),
      read,
    ]),
    3,
  );
  const settled = results[2]?.results[0] as ExternalReviewRow | undefined;
  if (!settled || settled.revoked_at === null)
    throw new Error("External review revocation was not recorded");
  return rowToRecord(settled);
}

/** Verify a stored operator-audited external expert review record against the
 * exact claim version, content digest, verdict, and no-claim boundary. */
export async function findVerifiedExternalExpertReview(
  db: D1Database,
  input: {
    readonly reviewRecordId: string;
    readonly problemId: string;
    readonly claimId: string;
    readonly claimVersion: number;
    readonly claimContentDigest: string;
    readonly noClaimBoundary: ProblemNoClaimBoundary;
  },
): Promise<{ readonly record: ExternalExpertReviewRecord; readonly boundaryJson: string } | null> {
  if (!ExternalExpertReviewIdPattern.test(input.reviewRecordId)) return null;
  let row: ExternalReviewRow | null;
  try {
    row = await db
      .prepare(
        `SELECT eer.* FROM external_expert_reviews eer
         WHERE eer.review_record_id = ? AND eer.problem_id = ?
           AND eer.claim_id = ? AND eer.claim_version = ?
           AND eer.claim_content_digest = ?
           AND eer.verdict = 'supports-resolution'
           AND eer.revoked_at IS NULL
           AND NOT EXISTS (
             SELECT 1 FROM retractions r
             WHERE r.problem_id = eer.problem_id
               AND r.target_object IN (eer.claim_id, eer.claim_id || '@' || eer.claim_version)
           )
           AND NOT EXISTS (
             SELECT 1 FROM events e
             JOIN event_content ec ON ec.event_id = e.id AND ec.payload_sha256 = e.payload_sha256
             WHERE e.problem_id = eer.problem_id
               AND e.object_kind = 'claim'
               AND e.object_id = eer.claim_id
               AND e.object_version = eer.claim_version
               AND ec.redacted_at IS NOT NULL
           )`,
      )
      .bind(
        input.reviewRecordId,
        input.problemId,
        input.claimId,
        input.claimVersion,
        input.claimContentDigest,
      )
      .first<ExternalReviewRow>();
  } catch {
    return null;
  }
  if (!row) return null;
  const claim = await findExternalReviewClaim(
    db,
    input.problemId,
    input.claimId,
    input.claimVersion,
  );
  if (claim === null || claim.contentDigest !== input.claimContentDigest) return null;
  const record = rowToRecord(row);
  if (canonicalJson(record.no_claim_boundary) !== canonicalJson(input.noClaimBoundary)) {
    return null;
  }
  return { record, boundaryJson: row.no_claim_boundary_json };
}
