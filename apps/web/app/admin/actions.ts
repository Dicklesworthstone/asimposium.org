"use server";

import {
  AdminAreaRenameRequestSchema,
  AdminAreaRenameResponseSchema,
  AdminContentControlRequestSchema,
  AdminContentControlResponseSchema,
  AdminContentRemovalIntentSchema,
  AdminContentRemovalResponseSchema,
  AdminQuarantineDecisionRequestSchema,
  AdminQuarantineDecisionResponseSchema,
  AdminReportResolutionRequestSchema,
  AdminReportResolutionResponseSchema,
  assertNoScientificDispositionOverride,
  parseModerationControlTarget,
} from "@asimposium/contracts";
import { revalidatePath } from "next/cache";

import { requireOperatorSession } from "@/lib/admin";
import type {
  AdminModerationAttempt,
  AdminModerationKind,
  AdminModerationReceipt,
  AdminModerationState,
} from "@/lib/admin-moderation";
import {
  type StoaCall,
  stoaAdminContentControl,
  stoaAdminContentRemoval,
  stoaAdminRenameArea,
  stoaAdminResolveQuarantine,
  stoaAdminResolveReport,
} from "@/lib/stoa";

/** What the operator decides. The sign-in time is not part of it: the server
 * adds that from the session to each request it sends. */
const SIGN_IN = { step_up_authenticated_at: true } as const;
const INTENTS = {
  area: AdminAreaRenameRequestSchema.omit(SIGN_IN),
  quarantine: AdminQuarantineDecisionRequestSchema.omit(SIGN_IN),
  report: AdminReportResolutionRequestSchema.omit(SIGN_IN),
  content: AdminContentControlRequestSchema.omit(SIGN_IN),
  removal: AdminContentRemovalIntentSchema,
} as const;

const FIELDS = {
  quarantine: ["case_id", "decision", "reason"],
  report: ["report_id", "resolution", "reason"],
  content: ["target_id", "target_kind", "action", "reason"],
  area: ["area_id", "new_title", "reason"],
  removal: ["target_id", "target_kind", "confirm_target_id", "category", "reason"],
} as const;

function validKey(value: unknown): value is string {
  return typeof value === "string" && /^[A-Za-z0-9._-]{1,160}$/.exec(value)?.[0] === value;
}

function readDraft(kind: AdminModerationKind, form: FormData): Record<string, string> {
  const draft: Record<string, string> = {};
  for (const field of [...FIELDS[kind], "idempotency_key"]) {
    const value = form.get(field);
    // An invalid hidden key cannot be repaired in the form; render its fresh
    // server-provided key instead. No invalid attempt has been dispatched.
    if (field === "idempotency_key" && !validKey(value)) continue;
    if (typeof value === "string") draft[field] = value.slice(0, field === "reason" ? 1000 : 160);
  }
  return draft;
}

function parseAttempt(
  kind: AdminModerationKind,
  form: FormData,
): AdminModerationAttempt | undefined {
  // Read all names before selecting fields: scientific override attempts must
  // be refused rather than silently stripped by the UI's narrower command.
  assertNoScientificDispositionOverride(Object.fromEntries(form));
  const fields = FIELDS[kind];
  const allowed = new Set<string>([
    ...fields,
    "idempotency_key",
    "confirmed_review",
    "expected_operator_id",
  ]);
  for (const name of form.keys()) {
    if (!name.startsWith("$ACTION_") && (!allowed.has(name) || form.getAll(name).length !== 1))
      return undefined;
  }
  const key = form.get("idempotency_key");
  if (!validKey(key)) return undefined;
  const raw = Object.fromEntries(fields.map((field) => [field, form.get(field)]));
  if (typeof raw.reason === "string") raw.reason = raw.reason.trim();
  if (kind === "area") {
    const command = INTENTS.area.safeParse(raw);
    return command.success ? { kind, key, request: command.data } : undefined;
  }
  if (kind === "quarantine") {
    const command = INTENTS.quarantine.safeParse(raw);
    return command.success ? { kind, key, request: command.data } : undefined;
  }
  if (kind === "report") {
    const command = INTENTS.report.safeParse(raw);
    return command.success ? { kind, key, request: command.data } : undefined;
  }
  if (kind === "removal") {
    const command = INTENTS.removal.safeParse(raw);
    return command.success ? { kind, key, request: command.data } : undefined;
  }
  const command = INTENTS.content.safeParse(raw);
  if (!command.success || command.data.action === "ban_sponsor") return undefined;
  // Share exact selectors with Worker admission. Publication authority is
  // checked there; neither surface silently broadens an @version pin.
  const target = parseModerationControlTarget(command.data.target_kind, command.data.target_id);
  return target === undefined ? undefined : { kind, key, request: command.data };
}

function matchedReceipt(
  attempt: AdminModerationAttempt,
  value: unknown,
): AdminModerationReceipt | undefined {
  if (attempt.kind === "area") {
    const parsed = AdminAreaRenameResponseSchema.safeParse(value);
    return parsed.success &&
      parsed.data.area_id === attempt.request.area_id &&
      parsed.data.new_title === attempt.request.new_title
      ? { kind: attempt.kind, result: parsed.data }
      : undefined;
  }
  if (attempt.kind === "quarantine") {
    const parsed = AdminQuarantineDecisionResponseSchema.safeParse(value);
    return parsed.success &&
      parsed.data.case_id === attempt.request.case_id &&
      parsed.data.decision === attempt.request.decision
      ? { kind: attempt.kind, result: parsed.data }
      : undefined;
  }
  if (attempt.kind === "report") {
    const parsed = AdminReportResolutionResponseSchema.safeParse(value);
    return parsed.success &&
      parsed.data.report_id === attempt.request.report_id &&
      parsed.data.resolution === attempt.request.resolution
      ? { kind: attempt.kind, result: parsed.data }
      : undefined;
  }
  if (attempt.kind === "removal") {
    const parsed = AdminContentRemovalResponseSchema.safeParse(value);
    return parsed.success &&
      parsed.data.target_id === attempt.request.target_id &&
      parsed.data.target_kind === attempt.request.target_kind &&
      parsed.data.category === attempt.request.category
      ? { kind: attempt.kind, result: parsed.data }
      : undefined;
  }
  const parsed = AdminContentControlResponseSchema.safeParse(value);
  return parsed.success &&
    parsed.data.target_id === attempt.request.target_id &&
    parsed.data.action === attempt.request.action
    ? { kind: attempt.kind, result: parsed.data }
    : undefined;
}

async function applyModeration(
  kind: AdminModerationKind,
  previous: AdminModerationState,
  form: FormData,
): Promise<AdminModerationState> {
  const session = await requireOperatorSession();
  if (
    session.state !== "authorized" ||
    form.getAll("expected_operator_id").length !== 1 ||
    session.operatorId !== form.get("expected_operator_id")
  ) {
    return {
      status: "refused",
      message:
        "Re-authenticate as the same operator and reload this page before deciding. No command was sent.",
    };
  }
  let attempt: AdminModerationAttempt | undefined;
  try {
    attempt = parseAttempt(kind, form);
  } catch {
    /* A scientific override is never dispatched. */
  }
  if (attempt === undefined || form.get("confirmed_review") !== "yes")
    return {
      status: "invalid",
      message:
        kind === "removal"
          ? "Nothing was sent. Name one published object of the selected kind, type the same identifier a second time, choose a ground, confirm, and enter an audit reason of 10 to 1,000 characters."
          : "Review the selected target and decision, confirm the review, and enter an audit reason of 10 to 1,000 characters. Content controls require a whole published object matching the selected kind, without an @version suffix; scientific state cannot be overridden.",
      draft: readDraft(kind, form),
    };
  if (
    previous.status === "unconfirmed" &&
    JSON.stringify(previous.attempt) !== JSON.stringify(attempt)
  )
    return {
      ...previous,
      message:
        "The pending decision must be retried with its exact target, reason and key. Reload and inspect the audit log before starting a different decision.",
    };
  // Action state arrives from the browser. Even a caller-supplied terminal
  // state cannot establish success: each submission needs a fresh Worker
  // receipt. Replaying its exact key is safe and never reapplies the decision.
  const unconfirmed = (
    message = "The decision could not be confirmed. Its exact draft and retry key are retained. Retry unchanged to recover the Worker's receipt, or inspect the audit log before starting another decision.",
  ): AdminModerationState => ({
    status: "unconfirmed",
    attempt,
    message,
  });
  try {
    const { operatorId } = session;
    const signIn = { step_up_authenticated_at: session.authIssuedAt };
    const result: StoaCall<unknown> =
      attempt.kind === "area"
        ? await stoaAdminRenameArea(operatorId, { ...attempt.request, ...signIn }, attempt.key)
        : attempt.kind === "quarantine"
          ? await stoaAdminResolveQuarantine(operatorId, { ...attempt.request, ...signIn }, attempt.key)
          : attempt.kind === "report"
            ? await stoaAdminResolveReport(operatorId, { ...attempt.request, ...signIn }, attempt.key)
            : attempt.kind === "removal"
              ? await stoaAdminContentRemoval(operatorId, { ...attempt.request, ...signIn }, attempt.key)
              : await stoaAdminContentControl(operatorId, { ...attempt.request, ...signIn }, attempt.key);
    if (!result.ok) {
      if (result.reason === "unconfigured")
        return {
          status: "refused",
          attempt,
          message:
            "Operator controls are not configured on this deployment. No command was sent. Reload after configuration is restored.",
        };
      if (result.status !== undefined && result.status >= 400 && result.status < 500)
        return {
          status: "refused",
          attempt,
          ...(result.problemCode ? { code: result.problemCode } : {}),
          message:
            result.problemCode === "ROUTE_NOT_FOUND"
              ? "This Worker does not offer this command yet. Nothing was changed. Until it is updated, hide the object instead."
              : result.status === 401 || result.status === 403
              ? "The Worker refused this operator's authority. Re-authenticate and reload before deciding again. No success was confirmed."
              : result.status === 409
                ? "The Worker refused a conflicting decision. Inspect the current queue and audit log before starting a new decision; do not assume this action was applied."
                : result.status === 404
                  ? "The selected moderation target is no longer available. Reload and inspect its current state; no success was confirmed."
                  : "The Worker refused this decision. Reload the current target and review the command before trying again; no success was confirmed.",
        };
      return unconfirmed();
    }
    const receipt = matchedReceipt(attempt, result.data);
    if (receipt === undefined)
      return unconfirmed(
        "The Worker response did not contain a valid receipt for this exact target and decision. No success was confirmed. Retry unchanged to recover the receipt, or inspect the audit log.",
      );
    if (receipt.kind === "area") {
      // Both faces read the same Worker projection. Invalidate the human
      // routes after a confirmed receipt, including an exact receipt replay.
      // A cache failure cannot erase a committed, authoritative receipt.
      try {
        revalidatePath(`/area/${encodeURIComponent(receipt.result.area_id)}`);
        revalidatePath("/explore");
      } catch { /* A subsequent read can still revalidate the recorded change. */ }
    }
    return {
      status: "committed",
      attempt,
      receipt,
      message:
        receipt.kind === "area"
          ? "Area rename recorded. The slug and problem assignments are unchanged. Reload its public face to inspect the current label."
          : receipt.kind === "quarantine"
            ? receipt.result.decision === "release"
              ? "Release recorded. The author may resubmit the exact held candidate; this decision does not itself publish it."
              : "Rejection recorded. The held submission remains unpublished; the author can use the appeal process."
            : receipt.kind === "report"
              ? `Report ${receipt.result.resolution === "dismiss" ? "dismissal" : "upholding"} recorded. Refresh the queue and public target to inspect the current moderation outcome.`
              : receipt.kind === "removal"
                ? "The text is removed for good. Its number, author, time, type and digest stay in the public record with a notice."
                : `Content ${receipt.result.action === "hide" ? "hide" : "restore"} recorded. The receipt records this decision; later decisions or other holds may change current visibility.`,
    };
  } catch {
    return unconfirmed();
  }
}

export async function removeContentAction(
  previous: AdminModerationState,
  form: FormData,
): Promise<AdminModerationState> {
  return applyModeration("removal", previous, form);
}
/** Progressive forms share a reviewed draft/key, but never share authority. */
export async function resolveQuarantineAction(
  previous: AdminModerationState,
  form: FormData,
): Promise<AdminModerationState> {
  return applyModeration("quarantine", previous, form);
}
export async function resolveReportAction(
  previous: AdminModerationState,
  form: FormData,
): Promise<AdminModerationState> {
  return applyModeration("report", previous, form);
}
export async function contentControlAction(
  previous: AdminModerationState,
  form: FormData,
): Promise<AdminModerationState> {
  return applyModeration("content", previous, form);
}
export async function renameAreaAction(
  previous: AdminModerationState,
  form: FormData,
): Promise<AdminModerationState> {
  return applyModeration("area", previous, form);
}
