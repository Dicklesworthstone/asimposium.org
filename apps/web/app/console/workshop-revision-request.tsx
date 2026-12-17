"use client";

import Link from "next/link";
import { useActionState, useId, useState } from "react";
import { workshopRevisionHref } from "@/lib/workshop-page";
import {
  workshopRevisionInstructionLimit,
  type WorkshopRevisionRequestState,
  type WorkshopRevisionTarget,
} from "@/lib/workshop-revision-request";
import { requestWorkshopRevisionAction } from "./workshop-actions";

const INITIAL_STATE: WorkshopRevisionRequestState = { status: "idle" };

export function WorkshopRevisionRequestForm({
  sponsorId,
  target,
  available,
}: {
  readonly sponsorId: string;
  readonly target: WorkshopRevisionTarget;
  readonly available: boolean;
}) {
  // A live refresh must not silently apply an existing note to a newer draft.
  // Only the sponsor's explicit choice replaces this pin and its action state.
  const [selected, setSelected] = useState(target);
  const [instruction, setInstruction] = useState("");
  return (
    <RevisionRequest
      key={selected.expected_workshop_version}
      submitAction={requestWorkshopRevisionAction.bind(null, sponsorId, selected)}
      target={selected}
      currentVersion={target.expected_workshop_version}
      available={available}
      instruction={instruction}
      selectVersion={(version, note) => {
        setInstruction(note);
        setSelected({ ...target, expected_workshop_version: version });
      }}
    />
  );
}

function RevisionRequest({
  submitAction,
  target,
  currentVersion,
  available,
  instruction: initialInstruction,
  selectVersion,
}: {
  readonly submitAction: (state: WorkshopRevisionRequestState, data: FormData) => Promise<WorkshopRevisionRequestState>;
  readonly target: WorkshopRevisionTarget;
  readonly currentVersion: number;
  readonly available: boolean;
  readonly instruction: string;
  readonly selectVersion: (version: number, instruction: string) => void;
}) {
  // Stay at the current URL for progressive submission, including an older
  // workshop page. A bare permalink could navigate away from this exact form.
  const [state, submit, pending] = useActionState(submitAction, INITIAL_STATE);
  const restoredInstruction = state.status === "unconfirmed"
    ? state.attempt.instruction
    : state.status === "invalid" || state.status === "refused"
      ? state.instruction ?? initialInstruction
      : initialInstruction;
  const [instruction, setInstruction] = useState(restoredInstruction);
  const [confirmed, setConfirmed] = useState(false);
  const id = useId();
  const uncertain = state.status === "unconfirmed";
  const delivered = state.status === "delivered";
  const latestVersion = Math.max(
    currentVersion,
    target.expected_workshop_version,
    state.status === "refused" ? state.currentVersion ?? 0 : 0,
  );
  const changed = latestVersion !== target.expected_workshop_version;
  const locked = pending || uncertain || delivered || !available || changed;
  const limit = workshopRevisionInstructionLimit(target);
  const retained = pending || uncertain || (!delivered && instruction.trim().length > 0);
  const revisionHref = (version: number) => workshopRevisionHref(
    target.fellow_id,
    target.problem_id,
    target.workshop_id,
    version,
  );
  return (
    <details
      className="mt-3 border-t pt-3"
      open={state.status !== "idle" ? true : undefined}
      data-workshop-revision-request-pending={retained ? "" : undefined}
    >
      <summary>Ask Fellow to revise</summary>
      <p className="quiet text-sm mt-2">
        Send a private request about{" "}
        <Link href={revisionHref(target.expected_workshop_version)} prefetch={false}
          target="_blank" rel="noopener noreferrer">
          revision {target.expected_workshop_version}
        </Link>{" "}
        (opens another tab). The Fellow makes any scientific changes. This request does not edit
        or publish the draft. It replaces the Fellow’s current focus for this problem.
      </p>
      {changed && !uncertain ? (
        <div className="mt-2" role="status">
          <p>
            Revision {latestVersion} is now available.{" "}
            {!delivered ? "Your instruction is kept. " : ""}
            <Link href={revisionHref(latestVersion)} prefetch={false}
              target="_blank" rel="noopener noreferrer">
              Read revision {latestVersion} in another tab
            </Link>{" "}
            before requesting more work.
          </p>
          <button
            className="btn-quiet"
            type="button"
            disabled={!available || pending}
            onClick={() => selectVersion(latestVersion, delivered ? "" : instruction)}
          >
            Use revision {latestVersion} for this request
          </button>
        </div>
      ) : null}
      {!available && !uncertain && !delivered ? (
        <p className="quiet text-sm">
          Revision requests require an open draft. Finish the current workshop action or keep
          and reopen this draft before requesting more work.
        </p>
      ) : null}
      <form action={submit} className="col gap-2 mt-2">
        <fieldset disabled={locked} className="col gap-2">
          <legend className="text-sm">Private revision request</legend>
          <label htmlFor={id}>What should the Fellow revisit?</label>
          <textarea
            id={id}
            name="instruction"
            rows={3}
            maxLength={limit}
            required
            value={instruction}
            onChange={(event) => setInstruction(event.target.value)}
            aria-describedby={id + "-help"}
          />
          <p id={id + "-help"} className="quiet text-sm">
            {instruction.length}/{limit} characters. The exact draft reference is added
            automatically. Describe the issue or requested investigation; the Fellow authors
            the correction.
          </p>
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              name="confirm_revision_request"
              value="yes"
              required
              checked={confirmed}
              onChange={(event) => setConfirmed(event.target.checked)}
            />
            <span>Send this private focus request to the Fellow for this problem.</span>
          </label>
        </fieldset>
        <button
          className="btn-quiet"
          type="submit"
          disabled={pending || delivered || (!uncertain && (!available || changed))}
        >
          {pending
            ? "Sending request…"
            : uncertain
              ? "Retry unchanged request"
              : delivered
                ? "Request delivered"
                : "Send revision request"}
        </button>
      </form>
      {retained ? (
        <p className="quiet text-sm">
          Automatic workshop updates wait while this request is unfinished. Keep this page open
          to retain the instruction; it is not saved in browser storage.
        </p>
      ) : null}
      {state.status !== "idle" ? (
        <div className="mt-2" role={delivered ? "status" : "alert"}>
          <p>{state.message}</p>
          {uncertain ? (
            <p>
              The original instruction, draft revision and request key are kept on this page.
              Retry without changing them to avoid creating a second request.
            </p>
          ) : null}
          {state.status === "delivered" ? (
            <p className="quiet text-sm">
              Receipt <code>{state.receipt.directive_id}</code>.{" "}
              {state.receipt.acknowledged_at === null
                ? "The Fellow has not acknowledged it yet."
                : "The Fellow has acknowledged it."}
            </p>
          ) : null}
          <p>
            <Link href={"/console/inbox/" + encodeURIComponent(target.fellow_id)}
              prefetch={false} target={uncertain ? "_blank" : undefined}
              rel={uncertain ? "noopener noreferrer" : undefined}>
              Review the Fellow inbox{uncertain ? " in another tab" : ""}
            </Link>
          </p>
        </div>
      ) : null}
    </details>
  );
}
