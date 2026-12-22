"use client";

import { useActionState } from "react";
import {
  type MaintenanceState,
  rebuildSearchIndexAction,
  repairProjectionsAction,
} from "@/app/admin/maintenance/actions";

const IDLE: MaintenanceState = { status: "idle" };

const TASKS = {
  repair: {
    action: repairProjectionsAction,
    legend: "Insert the missing rows",
    button: "Insert missing rows",
  },
  rebuild: {
    action: rebuildSearchIndexAction,
    legend: "Replace this problem’s index rows",
    button: "Rebuild the index",
  },
} as const;

/** One reason and one confirmation for each command. Works without JavaScript. */
export function ProblemMaintenanceForm({
  task,
  operatorId,
  problemId,
  enabled,
  returnPath,
}: {
  readonly task: keyof typeof TASKS;
  readonly operatorId: string;
  readonly problemId: string;
  readonly enabled: boolean;
  readonly returnPath: string;
}) {
  const { action, legend, button } = TASKS[task];
  const [state, formAction, pending] = useActionState(action, IDLE, returnPath);
  const id = `maintenance-${task}`;
  return (
    <>
      <MaintenanceResult state={state} />
      <form action={formAction}>
        <input type="hidden" name="expected_operator_id" value={operatorId} />
        <input type="hidden" name="problem_id" value={problemId} />
        <fieldset disabled={pending || !enabled}>
          <legend>{legend}</legend>
          <label htmlFor={`${id}-reason`}>Audit reason (10 to 1,000 characters)</label>
          <textarea
            id={`${id}-reason`}
            name="reason"
            required
            minLength={10}
            maxLength={1000}
            rows={3}
            defaultValue={state.status === "invalid" ? state.reason : ""}
          />
          <label htmlFor={`${id}-confirm`}>
            <input id={`${id}-confirm`} type="checkbox" name="confirmed" value="yes" required /> I read the
            check above for <code>{problemId}</code>. The reason goes into the permanent audit log.
          </label>
          <button type="submit" className="btn-action">
            {button}
          </button>
        </fieldset>
        {pending ? <p role="status">Waiting for the Worker’s answer…</p> : null}
      </form>
    </>
  );
}

export function MaintenanceResult({ state }: { readonly state: MaintenanceState }) {
  if (state.status === "idle") return null;
  return (
    <div role={state.status === "done" ? "status" : "alert"} className="admin-action-result">
      <p>
        <strong>{state.message}</strong>
      </p>
      {state.status === "done" && state.auditEventId !== null ? (
        <p>
          Audit entry <code>{state.auditEventId}</code>
        </p>
      ) : null}
    </div>
  );
}
