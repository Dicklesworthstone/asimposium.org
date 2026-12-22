"use server";

import { OperatorMaintenanceRequestSchema, ProblemIdSchema } from "@asimposium/contracts";
import { revalidatePath } from "next/cache";
import { requireOperatorSession } from "@/lib/admin";
import { stoaRebuildSearchIndex, stoaRepairProjections } from "@/lib/problem-maintenance";
import type { StoaCall } from "@/lib/stoa";

export type MaintenanceState =
  | { readonly status: "idle" }
  | { readonly status: "invalid"; readonly message: string; readonly reason: string }
  | { readonly status: "refused" | "unconfirmed"; readonly message: string }
  | { readonly status: "done"; readonly message: string; readonly auditEventId: string | null };

const FIELDS = ["expected_operator_id", "problem_id", "reason", "confirmed"] as const;

const REFUSALS: Readonly<Record<string, string>> = {
  PROJECTION_DRIFT_NOT_REPAIRABLE:
    "A stored row differs from the log or has no event behind it. The repair only inserts missing rows, so it changed nothing. Treat this as an incident.",
  PROJECTION_REBUILD_UNREPLAYABLE:
    "The log no longer holds the text of an event that these rows need, so a repair would be partial. Nothing was changed.",
  PROJECTION_LOG_INTEGRITY_FAILED:
    "The log itself does not verify. Nothing was rebuilt from it. Treat this as an incident.",
  PROJECTION_REPAIR_INCOMPLETE:
    "Missing rows were inserted, but the stored rows still differ from the log. The audit log says so too. Read the check again before anything else.",
  ROUTE_NOT_FOUND: "The Worker knows no problem with this identifier. Nothing was changed.",
};

/** One value for each field the form has, and nothing else. */
function fields(form: FormData): Record<(typeof FIELDS)[number], string> | undefined {
  for (const name of form.keys())
    if (!name.startsWith("$ACTION_") && !(FIELDS as readonly string[]).includes(name)) return undefined;
  const values: Record<string, string> = {};
  for (const name of FIELDS) {
    const given = form.getAll(name);
    if (given.length > 1 || (given[0] !== undefined && typeof given[0] !== "string")) return undefined;
    values[name] = given[0] ?? "";
  }
  return values as Record<(typeof FIELDS)[number], string>;
}

/** Stored rows feed public pages, so those are read again once rows may have changed. */
function refreshPages(): void {
  try {
    revalidatePath("/", "layout");
  } catch {
    /* A page that stays cached for a while does not undo the change. */
  }
}

async function maintain<T>(
  form: FormData,
  send: (operatorId: string, problemId: string, request: { reason: string; step_up_authenticated_at: number }) => Promise<StoaCall<T>>,
  done: (answer: T) => { readonly message: string; readonly auditEventId: string | null },
): Promise<MaintenanceState> {
  const session = await requireOperatorSession();
  const given = fields(form);
  if (session.state !== "authorized" || session.operatorId !== given?.expected_operator_id)
    return {
      status: "refused",
      message: "Sign in again as the same operator, then reload this page. No command was sent.",
    };
  const reason = given.reason.trim();
  const request = { reason, step_up_authenticated_at: session.authIssuedAt };
  if (
    given.confirmed !== "yes" ||
    !ProblemIdSchema.safeParse(given.problem_id).success ||
    !OperatorMaintenanceRequestSchema.safeParse(request).success
  )
    return {
      status: "invalid",
      message: "Give a reason of 10 to 1,000 characters and confirm that you read the check above. No command was sent.",
      reason: given.reason.slice(0, 1000),
    };
  const unconfirmed: MaintenanceState = {
    status: "unconfirmed",
    message:
      "The result could not be confirmed, and rows may have changed. Reload this page to read the present state. Running the same command again is safe.",
  };
  try {
    const result = await send(session.operatorId, given.problem_id, request);
    if (result.ok) {
      refreshPages();
      return { status: "done", ...done(result.data) };
    }
    if (result.reason === "unconfigured")
      return {
        status: "refused",
        message: "Operator controls are not configured on this deployment. No command was sent.",
      };
    if (result.reason === "refused") {
      if (result.problemCode === "SECRET_SHAPED_CONTENT")
        return {
          status: "invalid",
          message: "The reason contains something shaped like a credential. Nothing was changed. Write the reason without it.",
          reason: "",
        };
      if (result.problemCode === "PROJECTION_REPAIR_INCOMPLETE") refreshPages();
      const known = result.problemCode === undefined ? undefined : REFUSALS[result.problemCode];
      if (known !== undefined) return { status: "refused", message: known };
      if (result.status === 401 || result.status === 403)
        return {
          status: "refused",
          message: "The Worker did not accept this sign-in. Sign in again as the same operator, then reload this page. Nothing was changed.",
        };
    }
  } catch {
    /* The Worker may have made the change before the answer was lost. */
  }
  refreshPages();
  return unconfirmed;
}

export async function repairProjectionsAction(
  _previous: MaintenanceState,
  form: FormData,
): Promise<MaintenanceState> {
  return maintain(form, stoaRepairProjections, (repair) => ({
    message:
      repair.inserted === 0
        ? "No row was missing, so nothing was inserted and there is no audit entry."
        : `${repair.inserted} missing ${repair.inserted === 1 ? "row was" : "rows were"} inserted. The stored rows now equal the log.`,
    auditEventId: repair.audit_event_id,
  }));
}

export async function rebuildSearchIndexAction(
  _previous: MaintenanceState,
  form: FormData,
): Promise<MaintenanceState> {
  return maintain(form, stoaRebuildSearchIndex, ({ before, after, audit_event_id }) => ({
    message: `The index was replaced and now holds all ${after.searchable} searchable claims. Before, ${before.missing} were missing and ${before.stale} rows were out of date.`,
    auditEventId: audit_event_id,
  }));
}
