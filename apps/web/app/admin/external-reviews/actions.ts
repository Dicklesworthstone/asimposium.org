"use server";

import {
  ExternalExpertReviewRevokeRequestSchema,
  PublicLedgerProblemIdSchema,
  type ExternalExpertReviewRecord,
} from "@asimposium/contracts";
import { requireOperatorSession } from "@/lib/admin";
import { stoaRecordExternalExpertReview, stoaRevokeExternalExpertReview } from "@/lib/external-expert-reviews";
import {
  type ExternalReviewAttestation,
  ExternalReviewAttestationSchema,
  externalReviewRequestFits,
} from "@/lib/external-expert-review-recovery";

export type RecordExternalReviewActionResult =
  | { readonly ok: true; readonly record: ExternalExpertReviewRecord }
  | { readonly ok: false; readonly message: string; readonly retainAttempt: boolean; readonly reauthenticate?: true };

export async function revokeExternalReviewAction(
  expectedOperatorId: string, problemId: string, reviewId: string, form: FormData,
): Promise<{ ok: true; revokedAt: string } | { ok: false; message: string }> {
  try {
    const session = await requireOperatorSession();
    if (session.state !== "authorized" || session.operatorId !== expectedOperatorId)
      return { ok: false, message: "Sign in again as the same operator to revoke this attestation." };
    const parsed = ExternalExpertReviewRevokeRequestSchema.safeParse({
      review_record_id: reviewId, reason: form.get("reason"),
      step_up_authenticated_at: session.authIssuedAt,
    });
    if (!parsed.success || !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
        form.get("confirmed") !== "yes")
      return { ok: false, message: "Select a reason and confirm the revocation of this review." };
    const result = await stoaRevokeExternalExpertReview(session.operatorId, problemId, parsed.data);
    if (result.ok && result.data.revoked_at !== null) return { ok: true, revokedAt: result.data.revoked_at };
    if (!result.ok && result.reason === "refused" && result.status === 404)
      return { ok: false, message: "This problem has no matching external review. Reload the review history." };
  } catch { /* The Worker may have committed before a response was lost. */ }
  return { ok: false, message: "Revocation could not be confirmed. Retry this review or reload its current status." };
}

/** The operator records a checked attestation; scientific admission stays separate. */
export async function recordExternalReviewAction(
  expectedOperatorId: string,
  problemId: string,
  input: ExternalReviewAttestation,
  idempotencyKey: string,
  confirmed: boolean,
): Promise<RecordExternalReviewActionResult> {
  const uncertain: RecordExternalReviewActionResult = { ok: false, retainAttempt: true,
    message: "The external review record could not be confirmed. Recover the unchanged attestation and retry key before recording another review." };
  try {
    const session = await requireOperatorSession();
    if (session.state !== "authorized" || session.operatorId !== expectedOperatorId)
      return { ok: false, retainAttempt: true, reauthenticate: true,
        message: "Sign in again as the same allowlisted operator. Current operator authority and recent Google authentication are required; keep the pending attestation for recovery." };
    const parsed = ExternalReviewAttestationSchema.safeParse(input);
    if (typeof problemId !== "string" || problemId.trim() !== problemId ||
        !PublicLedgerProblemIdSchema.safeParse(problemId).success || !parsed.success ||
        typeof idempotencyKey !== "string" || !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey) ||
        idempotencyKey.trim() !== idempotencyKey || confirmed !== true)
      return { ok: false, retainAttempt: true,
        message: "Review an exact claim version, reviewer attribution, permanent attestation reference and digest, verdict, date, complete no-claim boundary, and audit reason. Confirm that you checked the attestation before recording it." };
    if (!externalReviewRequestFits(parsed.data))
      return { ok: false, retainAttempt: true,
        message: "This retained attestation exceeds the 64 KiB signed-request limit and was not resent. Its original command and key remain intact. Inspect recorded reviews before changing the target or scientific boundary." };
    const result = await stoaRecordExternalExpertReview(
      session.operatorId, problemId, parsed.data, session.authIssuedAt, idempotencyKey);
    if (result.ok) return { ok: true, record: result.data };
    if (result.reason === "refused" && result.problemCode !== undefined && [400, 422].includes(result.status ?? 0))
      return { ok: false, retainAttempt: false,
        message: result.problemCode === "SECRET_SHAPED_CONTENT"
          ? "Credential-shaped material was refused. Remove it from the attestation metadata and the audit reason before reviewing a new command."
          : "Stoa refused this attestation. Check the exact current claim version, the permanent source and digest, and every required boundary field before reviewing a new command." };
    if (result.reason === "refused" && result.status === 404 &&
        (result.problemCode === "CLAIM_NOT_FOUND" || result.problemCode === "PROBLEM_NOT_FOUND"))
      return { ok: false, retainAttempt: false,
        message: "Stoa confirmed that no record was created because the published problem or active claim version was unavailable. Inspect the exact current target, then review a new attestation." };
    if (result.reason === "refused" && [401, 403].includes(result.status ?? 0))
      return { ok: false, retainAttempt: true, reauthenticate: true,
        message: "Stoa could not confirm current operator authority. Re-authenticate as the same operator, then recover the retained command." };
    if (result.reason === "refused" && result.status === 409)
      return { ok: false, retainAttempt: true,
        message: "The target changed or this retry key belongs to a different attestation. Inspect the records below and recover the original command before recording another review." };
    return uncertain;
  } catch {
    return uncertain;
  }
}
