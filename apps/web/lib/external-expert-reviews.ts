import "server-only";

import {
  ExternalExpertReviewRecordSchema,
  ExternalExpertReviewRevokeRequestSchema,
  PublicLedgerProblemIdSchema,
  type ExternalExpertReviewRecord,
  type ExternalExpertReviewRevokeRequest,
} from "@asimposium/contracts";
import {
  type ExternalReviewAttestation,
  ExternalReviewAttestationSchema,
  serializeExternalReviewRequest,
} from "./external-expert-review-recovery";
import { callStoa, type StoaCall } from "./stoa";

/** Fifty ingress-bounded attestations plus their immutable record metadata. */
export const MAX_EXTERNAL_REVIEW_LIST_RESPONSE_BYTES = 4 * 1024 * 1024;

function validProblem(problemId: string): boolean {
  return typeof problemId === "string" && problemId.trim() === problemId &&
    PublicLedgerProblemIdSchema.safeParse(problemId).success;
}

export function stoaRevokeExternalExpertReview(
  operatorId: string, problemId: string, input: ExternalExpertReviewRevokeRequest,
): Promise<StoaCall<ExternalExpertReviewRecord>> {
  const parsed = ExternalExpertReviewRevokeRequestSchema.safeParse(input);
  if (!validProblem(problemId) || !parsed.success)
    return Promise.resolve({ ok: false, reason: "refused", status: 400 });
  const path = "/v1/operators/problems/" + encodeURIComponent(problemId) + "/external-expert-reviews/revoke";
  return callStoa({
    method: "POST", route: path, path, action: "operator.external-expert-reviews.revoke",
    principalId: operatorId, principalType: "operator", body: JSON.stringify(parsed.data),
    responseMaxBytes: 262_144,
    parse: (value) => {
      const record = ExternalExpertReviewRecordSchema.parse(value);
      if (record.problem_id !== problemId || record.review_record_id !== parsed.data.review_record_id ||
          record.revoked_at === null) throw new Error("Revocation receipt does not match the selected review");
      return record;
    },
  });
}

/** Private operator inspection never substitutes for scientific admission. */
export function stoaExternalExpertReviews(
  operatorId: string,
  problemId: string,
): Promise<StoaCall<readonly ExternalExpertReviewRecord[]>> {
  if (!validProblem(problemId)) return Promise.resolve({ ok: false, reason: "refused", status: 400 });
  const path = "/v1/operators/problems/" + encodeURIComponent(problemId) + "/external-expert-reviews";
  return callStoa({
    method: "GET", route: path, path, action: "operator.external-expert-reviews.list",
    principalId: operatorId, principalType: "operator", body: "", responseMaxBytes: MAX_EXTERNAL_REVIEW_LIST_RESPONSE_BYTES,
    parse: (value) => {
      if (!value || typeof value !== "object" || Array.isArray(value) ||
          Object.keys(value).sort().join(",") !== "problem_id,reviews")
        throw new Error("Invalid external review list");
      const data = value as { problem_id: unknown; reviews: unknown };
      if (data.problem_id !== problemId || !Array.isArray(data.reviews) || data.reviews.length > 50)
        throw new Error("External review scope mismatch");
      const records = data.reviews.map((record) => ExternalExpertReviewRecordSchema.parse(record));
      if (records.some((record) => record.problem_id !== problemId) ||
          new Set(records.map((record) => record.review_record_id)).size !== records.length)
        throw new Error("External review record mismatch");
      return records;
    },
  });
}

/** Send the exact reviewed payload and retry key, then match the entire receipt. */
export function stoaRecordExternalExpertReview(
  operatorId: string,
  problemId: string,
  input: ExternalReviewAttestation,
  authenticatedAt: number,
  idempotencyKey: string,
): Promise<StoaCall<ExternalExpertReviewRecord>> {
  const parsed = ExternalReviewAttestationSchema.safeParse(input);
  if (!validProblem(problemId) || !parsed.success || typeof idempotencyKey !== "string" ||
      !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey) || idempotencyKey.trim() !== idempotencyKey)
    return Promise.resolve({ ok: false, reason: "refused", status: 400 });
  const body = serializeExternalReviewRequest(parsed.data, authenticatedAt);
  if (body === null)
    return Promise.resolve({ ok: false, reason: "refused", status: 413, problemCode: "REQUEST_BODY_TOO_LARGE" });
  const path = "/v1/operators/problems/" + encodeURIComponent(problemId) + "/external-expert-reviews";
  return callStoa({
    method: "POST", route: path, path, action: "operator.external-expert-reviews.create",
    principalId: operatorId, principalType: "operator", body,
    idempotencyKey, responseMaxBytes: 262_144,
    parse: (value) => {
      const record = ExternalExpertReviewRecordSchema.parse(value);
      const requested = ExternalReviewAttestationSchema.parse({
        claim_id: record.claim_id, claim_version: record.claim_version, reviewer: record.reviewer,
        attestation_locator: record.attestation_locator, attestation_sha256: record.attestation_sha256,
        verdict: record.verdict, reviewed_at: record.reviewed_at, no_claim_boundary: record.no_claim_boundary,
        // The reason is in the operator audit. The receipt does not repeat it.
        reason: parsed.data.reason,
      });
      if (record.problem_id !== problemId || record.verified_by_operator_id !== operatorId ||
          JSON.stringify(requested) !== JSON.stringify(parsed.data))
        throw new Error("External review receipt does not match the confirmed attestation");
      return record;
    },
  });
}
