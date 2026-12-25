"use server";

import {
  type AdminSponsorReinstatementReceipt,
  type AdminSponsorReinstatementRequest,
  AdminSponsorReinstatementRequestSchema,
  type AdminSponsorStrikeReceipt,
  type AdminSponsorStrikeRequest,
  AdminSponsorStrikeRequestSchema,
  type AdminSponsorSuspensionReceipt,
  type AdminSponsorSuspensionRequest,
  AdminSponsorSuspensionRequestSchema,
  type AdminSponsorSuspensionState,
} from "@asimposium/contracts";
import { requireOperatorSession, sponsorSuspensionAuthIsRecent } from "@/lib/admin";
import { isCanonicalSponsorId } from "@/lib/sponsor-id";
import {
  stoaAdminSponsorSuspension, stoaReinstateSponsor, stoaStrikeSponsor, stoaSuspendSponsor,
} from "@/lib/stoa";

export type SponsorSuspensionInput = Omit<
  AdminSponsorSuspensionRequest,
  "sponsor_id" | "step_up_authenticated_at"
> & { readonly confirm_reviewed_egregious_case: true };

export type SponsorReinstatementInput = Omit<
  AdminSponsorReinstatementRequest,
  "sponsor_id" | "step_up_authenticated_at"
> & { readonly confirm_reviewed_suspension: true };

export type SponsorStrikeInput = Omit<
  AdminSponsorStrikeRequest,
  "sponsor_id" | "step_up_authenticated_at"
> & { readonly confirm_reviewed_strike: true };

export type SponsorSuspensionActionResult =
  | {
      readonly ok: true;
      readonly receipt:
        | AdminSponsorSuspensionReceipt
        | AdminSponsorStrikeReceipt
        | AdminSponsorReinstatementReceipt;
      readonly current: AdminSponsorSuspensionState | null;
    }
  | {
      readonly ok: false;
      readonly message: string;
      readonly retryable: boolean;
      readonly refreshRequired?: true;
    };

/** Every invocation derives its authority and authentication time afresh. */
export async function suspendSponsor(
  expectedOperatorId: string,
  sponsorId: string,
  input: SponsorSuspensionInput,
  idempotencyKey: string,
): Promise<SponsorSuspensionActionResult> {
  const session = await requireOperatorSession();
  if (session.state !== "authorized" || !sponsorSuspensionAuthIsRecent(session.authIssuedAt)) {
    return {
      ok: false, retryable: false, refreshRequired: true,
      message: session.state === "forbidden"
        ? "This account is not authorized to suspend sponsors."
        : "Re-authenticate with Google, then reload the sponsor and reviewed case. Suspension requires authentication within the last 15 minutes.",
    };
  }
  if (expectedOperatorId !== session.operatorId) {
    return {
      ok: false, retryable: false, refreshRequired: true,
      message: "Your signed-in operator account changed. Reload and review this sponsor again.",
    };
  }
  if (
    !isCanonicalSponsorId(sponsorId) || !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey) ||
    typeof input !== "object" || input === null || Array.isArray(input) ||
    "sponsor_id" in input || "step_up_authenticated_at" in input
  ) {
    return { ok: false, retryable: false, message: "The sponsor or command is invalid. Reload the sponsor before trying again." };
  }
  const { confirm_reviewed_egregious_case: confirmed, ...requested } = input;
  if (confirmed !== true) {
    return {
      ok: false, retryable: false,
      message: "Explicitly confirm that you reviewed the rejected case and judged it egregious enough to suspend this sponsor.",
    };
  }
  const command = AdminSponsorSuspensionRequestSchema.safeParse({
    ...requested,
    sponsor_id: sponsorId,
    step_up_authenticated_at: session.authIssuedAt,
  });
  if (!command.success) {
    return {
      ok: false, retryable: false,
      message: "Use the inspected sponsor revision, a rejected screening case, and a reason of 10 to 1000 characters.",
    };
  }

  const uncertain: SponsorSuspensionActionResult = {
    ok: false, retryable: true,
    message: "The suspension could not be confirmed. Retry this exact decision with its original retry key, or reload the sponsor before starting another decision.",
  };
  let result: Awaited<ReturnType<typeof stoaSuspendSponsor>>;
  try {
    result = await stoaSuspendSponsor(session.operatorId, sponsorId, command.data, idempotencyKey);
  } catch {
    return uncertain;
  }
  if (!result.ok) {
    if (result.reason === "unconfigured") {
      return { ok: false, retryable: false, message: "Sponsor suspension controls are not configured on this deployment." };
    }
    if (result.reason === "refused" && result.status === 409) {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "The sponsor state changed, the reviewed case is no longer eligible, or the retry key belongs to another decision. Reload and review the current state before continuing.",
      };
    }
    if (result.reason === "refused" && result.status === 403 && result.problemCode === "MODERATION_STATE_CONFLICT") {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "This is your own account. Nothing was changed: another operator has to decide about it.",
      };
    }
    if (result.reason === "refused" && (result.status === 401 || result.status === 403)) {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "Stoa requires current operator authority and recent authentication. Re-authenticate with Google, then reload this sponsor.",
      };
    }
    if (result.reason === "refused" && result.status === 404) {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "The sponsor or reviewed screening case is unavailable. Reload and verify both identifiers.",
      };
    }
    if (result.reason === "refused" && (result.status === 400 || result.status === 422)) {
      return {
        ok: false, retryable: false,
        message: "Stoa refused the decision. Use a rejected case belonging to this sponsor and a documented egregious-case reason of 10 to 1000 characters; do not include credentials or personal data.",
      };
    }
    return uncertain;
  }

  // A receipt establishes the committed cascade. Current account standing is
  // a separate read so a recovered response never impersonates a fresh read.
  let current: AdminSponsorSuspensionState | null = null;
  try {
    const read = await stoaAdminSponsorSuspension(session.operatorId, sponsorId);
    if (
      read.ok && read.data.revision >= result.data.revision &&
      read.data.suspension?.event_id === result.data.event_id
    ) current = read.data;
  } catch {
    // Keep the confirmed receipt even when the follow-up read is unavailable.
  }
  return { ok: true, receipt: result.data, current };
}

/** Record one strike for the reviewed case. The third that counts suspends the sponsor. */
export async function strikeSponsor(
  expectedOperatorId: string,
  sponsorId: string,
  input: SponsorStrikeInput,
  idempotencyKey: string,
): Promise<SponsorSuspensionActionResult> {
  const session = await requireOperatorSession();
  if (session.state !== "authorized" || !sponsorSuspensionAuthIsRecent(session.authIssuedAt)) {
    return {
      ok: false, retryable: false, refreshRequired: true,
      message: session.state === "forbidden"
        ? "This account is not authorized to record strikes."
        : "Re-authenticate with Google, then reload the sponsor and reviewed case. A strike requires authentication within the last 15 minutes.",
    };
  }
  if (expectedOperatorId !== session.operatorId) {
    return {
      ok: false, retryable: false, refreshRequired: true,
      message: "Your signed-in operator account changed. Reload and review this sponsor again.",
    };
  }
  if (
    !isCanonicalSponsorId(sponsorId) || !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey) ||
    typeof input !== "object" || input === null || Array.isArray(input) ||
    "sponsor_id" in input || "step_up_authenticated_at" in input
  ) {
    return { ok: false, retryable: false, message: "The sponsor or command is invalid. Reload the sponsor before trying again." };
  }
  const { confirm_reviewed_strike: confirmed, ...requested } = input;
  if (confirmed !== true) {
    return { ok: false, retryable: false, message: "Confirm that you reviewed the rejected case and what this strike does." };
  }
  const command = AdminSponsorStrikeRequestSchema.safeParse({
    ...requested,
    sponsor_id: sponsorId,
    step_up_authenticated_at: session.authIssuedAt,
  });
  if (!command.success) {
    return {
      ok: false, retryable: false,
      message: "Use the inspected number of strikes, a rejected screening case, and a reason of 10 to 1000 characters.",
    };
  }

  const uncertain: SponsorSuspensionActionResult = {
    ok: false, retryable: true,
    message: "The strike could not be confirmed. Retry this exact decision with its original retry key, or reload the sponsor before starting another decision.",
  };
  let result: Awaited<ReturnType<typeof stoaStrikeSponsor>>;
  try {
    result = await stoaStrikeSponsor(session.operatorId, sponsorId, command.data, idempotencyKey);
  } catch {
    return uncertain;
  }
  if (!result.ok) {
    if (result.reason === "unconfigured") {
      return { ok: false, retryable: false, message: "Sponsor standing controls are not configured on this deployment." };
    }
    if (result.reason !== "refused") return uncertain;
    if (result.status === 409) {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "Nothing was changed. The number of strikes changed, the sponsor is suspended, or this case supports no strike. Reload and review the current state.",
      };
    }
    if (result.status === 403 && result.problemCode === "MODERATION_STATE_CONFLICT") {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "This is your own account. Nothing was changed: another operator has to decide about it.",
      };
    }
    if (result.status === 401 || result.status === 403) {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "Stoa requires current operator authority and recent authentication. Re-authenticate with Google, then reload this sponsor.",
      };
    }
    if (result.status === 404) {
      return { ok: false, retryable: false, refreshRequired: true, message: "This sponsor account is unavailable. Reload and verify the identifier." };
    }
    if (result.status === 400 || result.status === 422) {
      return {
        ok: false, retryable: false,
        message: "Stoa refused the decision. Use a rejected case of this sponsor and a reason of 10 to 1000 characters; do not include credentials or personal data.",
      };
    }
    return uncertain;
  }

  let current: AdminSponsorSuspensionState | null = null;
  try {
    const read = await stoaAdminSponsorSuspension(session.operatorId, sponsorId);
    if (
      read.ok &&
      read.data.strikes?.entries.some((strike) => strike.strike_id === result.data.strike_id)
    ) current = read.data;
  } catch {
    // Keep the confirmed receipt even when the follow-up read is unavailable.
  }
  return { ok: true, receipt: result.data, current };
}

/** End the suspension in force. Fellows stay paused and revoked tokens stay revoked. */
export async function reinstateSponsor(
  expectedOperatorId: string,
  sponsorId: string,
  input: SponsorReinstatementInput,
  idempotencyKey: string,
): Promise<SponsorSuspensionActionResult> {
  const session = await requireOperatorSession();
  if (session.state !== "authorized" || !sponsorSuspensionAuthIsRecent(session.authIssuedAt)) {
    return {
      ok: false, retryable: false, refreshRequired: true,
      message: session.state === "forbidden"
        ? "This account is not authorized to reinstate sponsors."
        : "Re-authenticate with Google, then reload the sponsor. Reinstatement requires authentication within the last 15 minutes.",
    };
  }
  if (expectedOperatorId !== session.operatorId) {
    return {
      ok: false, retryable: false, refreshRequired: true,
      message: "Your signed-in operator account changed. Reload and review this sponsor again.",
    };
  }
  if (
    !isCanonicalSponsorId(sponsorId) || !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey) ||
    typeof input !== "object" || input === null || Array.isArray(input) ||
    "sponsor_id" in input || "step_up_authenticated_at" in input
  ) {
    return { ok: false, retryable: false, message: "The sponsor or command is invalid. Reload the sponsor before trying again." };
  }
  const { confirm_reviewed_suspension: confirmed, ...requested } = input;
  if (confirmed !== true) {
    return { ok: false, retryable: false, message: "Confirm that you reviewed the suspension this decision ends." };
  }
  const command = AdminSponsorReinstatementRequestSchema.safeParse({
    ...requested,
    sponsor_id: sponsorId,
    step_up_authenticated_at: session.authIssuedAt,
  });
  if (!command.success) {
    return {
      ok: false, retryable: false,
      message: "Choose one ground for the suspension you reviewed and enter a reason of 10 to 1000 characters.",
    };
  }

  const uncertain: SponsorSuspensionActionResult = {
    ok: false, retryable: true,
    message: "The reinstatement could not be confirmed. Retry this exact decision with its original retry key, or reload the sponsor before starting another decision.",
  };
  let result: Awaited<ReturnType<typeof stoaReinstateSponsor>>;
  try {
    result = await stoaReinstateSponsor(session.operatorId, sponsorId, command.data, idempotencyKey);
  } catch {
    return uncertain;
  }
  if (!result.ok) {
    if (result.reason === "unconfigured") {
      return { ok: false, retryable: false, message: "Sponsor standing controls are not configured on this deployment." };
    }
    if (result.reason === "refused" && result.status === 403 && result.problemCode === "MODERATION_STATE_CONFLICT") {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "Another operator has to decide this. Neither the operator who suspended this sponsor nor the sponsor can.",
      };
    }
    if (result.reason === "refused" && (result.status === 401 || result.status === 403)) {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "Stoa requires current operator authority and recent authentication. Re-authenticate with Google, then reload this sponsor.",
      };
    }
    if (result.reason === "refused" && result.status === 409) {
      return {
        ok: false, retryable: false, refreshRequired: true,
        message: "Nothing was changed. The suspension you reviewed is no longer in force, no appeal of its case was won, or the retry key belongs to another decision. Reload and review the current state.",
      };
    }
    if (result.reason === "refused" && result.status === 404) {
      return { ok: false, retryable: false, refreshRequired: true, message: "This sponsor account is unavailable. Reload and verify the identifier." };
    }
    if (result.reason === "refused" && (result.status === 400 || result.status === 422)) {
      return {
        ok: false, retryable: false,
        message: "Stoa refused the decision. Use one of the three grounds and a reason of 10 to 1000 characters; do not include credentials or personal data.",
      };
    }
    return uncertain;
  }

  let current: AdminSponsorSuspensionState | null = null;
  try {
    const read = await stoaAdminSponsorSuspension(session.operatorId, sponsorId);
    if (read.ok && read.data.revision >= result.data.revision) current = read.data;
  } catch {
    // Keep the confirmed receipt even when the follow-up read is unavailable.
  }
  return { ok: true, receipt: result.data, current };
}
