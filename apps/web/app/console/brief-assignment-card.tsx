"use client";

import Link from "next/link";
import { useRouter } from "next/navigation";
import { useEffect, useRef, useState, useTransition } from "react";
import type { ApprovedEnrollmentFellow, BriefEnrollmentPin } from "@/lib/brief-enrollment";
import type { PreparedBriefAssignment } from "@/lib/brief-assignment-recovery";
import {
  type AssignBriefResult,
  assignEnrolledBrief,
  prepareEnrolledBriefAssignment,
} from "./brief-assignment-actions";

export interface ApprovedBriefHandoff {
  readonly enrollmentId: string;
  readonly proposalId: string;
  readonly pin: BriefEnrollmentPin;
  readonly fellow?: ApprovedEnrollmentFellow;
  readonly approvalProof?: string;
  readonly unavailable?: string;
}

export interface AssignmentState {
  readonly prepared?: PreparedBriefAssignment;
  readonly outcome?: Extract<AssignBriefResult, { readonly ok: true }>;
  readonly uncertain?: boolean;
  readonly message?: string;
}

// These private handoffs survive same-document navigation only. Nothing here is
// written to Web Storage. A full reload must never pair an unrelated recovered
// approval with the brief currently named in the URL.
const handoffs = new Map<string, readonly ApprovedBriefHandoff[]>();
const attempts = new Map<string, AssignmentState>();

export function briefHandoffsForOwner(owner: string | undefined): readonly ApprovedBriefHandoff[] {
  return owner === undefined ? [] : (handoffs.get(owner) ?? []);
}

export function rememberBriefHandoff(
  owner: string,
  handoff: ApprovedBriefHandoff,
): readonly ApprovedBriefHandoff[] {
  const current = handoffs.get(owner) ?? [];
  const next = [...current.filter((entry) => entry.enrollmentId !== handoff.enrollmentId), handoff];
  handoffs.set(owner, next);
  return next;
}

export function retainBriefAssignmentState(
  recoveryOwner: string,
  handoff: Pick<ApprovedBriefHandoff, "enrollmentId" | "proposalId">,
  state: AssignmentState,
): void {
  attempts.set(`${recoveryOwner}:${handoff.enrollmentId}:${handoff.proposalId}`, state);
}

/** Keep delivery uncertainty separate from ancillary refresh failures. */
export async function dispatchPreparedBriefAssignment({
  recoveryOwner,
  prepared,
  remember,
  refresh,
  send = assignEnrolledBrief,
}: {
  readonly recoveryOwner: string;
  readonly prepared: PreparedBriefAssignment;
  readonly remember: (state: AssignmentState) => void;
  readonly refresh: () => void;
  readonly send?: typeof assignEnrolledBrief;
}): Promise<void> {
  remember({ prepared, uncertain: true });
  let result: AssignBriefResult;
  try {
    result = await send(recoveryOwner, prepared.payload, prepared.key, true);
  } catch {
    remember({
      prepared, uncertain: true,
      message: "The browser lost the assignment reply. Retry this exact prepared assignment; it may already have been recorded.",
    });
    return;
  }
  if (!result.ok) {
    remember({ prepared, uncertain: true, message: result.message });
    return;
  }
  if (result.briefId !== prepared.pin.briefId || result.version !== prepared.pin.version + 1 ||
    result.fellowId !== prepared.fellow.fellow_id) {
    remember({
      prepared, uncertain: true,
      message: "The reply did not identify this exact private brief assignment. Keep the original request and retry unchanged.",
    });
    return;
  }
  remember({ outcome: result });
  try { refresh(); } catch { /* Keep the confirmed assignment receipt. */ }
}

export function BriefAssignmentCard({
  recoveryOwner,
  handoff,
}: {
  readonly recoveryOwner: string;
  readonly handoff: ApprovedBriefHandoff;
}) {
  const router = useRouter();
  const attemptId = `${recoveryOwner}:${handoff.enrollmentId}:${handoff.proposalId}`;
  const [state, setState] = useState<AssignmentState>(() => attempts.get(attemptId) ?? {});
  const [confirmed, setConfirmed] = useState(false);
  const [expired, setExpired] = useState(false);
  const [pending, startTransition] = useTransition();
  const inFlight = useRef(false);
  const remember = (next: AssignmentState): void => {
    retainBriefAssignmentState(recoveryOwner, handoff, next);
    setState(next);
  };

  useEffect(() => {
    if (state.uncertain !== true || state.outcome !== undefined) return;
    const warn = (event: BeforeUnloadEvent): void => {
      event.preventDefault();
      event.returnValue = "";
    };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [state.uncertain, state.outcome]);

  const prepared = state.prepared;
  const expiresAt = prepared?.expiresAt;
  useEffect(() => {
    if (expiresAt === undefined) return;
    const timer = setTimeout(() => setExpired(true), Math.max(0, expiresAt - Date.now()));
    return () => clearTimeout(timer);
  }, [expiresAt]);
  return (
    <section className="reduce-panel" aria-label="Private brief assignment after approval">
      <h3>Fellow approved; private brief assignment is separate</h3>
      <p>
        Reviewed brief <code>{handoff.pin.briefId}</code>, version {handoff.pin.version}.
        {handoff.fellow === undefined ? null : <> Approved Fellow: <code>{handoff.fellow.fellow_id}</code>.</>}
      </p>
      {state.outcome !== undefined ? (
        <p role="status" aria-live="polite">
          Assignment recorded for <code>{state.outcome.briefId}</code> at version {state.outcome.version},
          assigned to <code>{state.outcome.fellowId}</code>. Its reviewed text was preserved. Ask the
          Fellow to refresh its hello and read the assigned brief before proposing its own private
          formulation. This receipt records that assignment; the current brief may have later changes.
        </p>
      ) : prepared === undefined && (handoff.approvalProof === undefined || handoff.fellow === undefined) ? (
        <p role="status">
          {handoff.unavailable ??
            "This approval did not include the authoritative Fellow identity needed for this handoff. No brief assignment was sent. Inspect Your Fellows and the current private brief before assigning it manually."}
        </p>
      ) : prepared === undefined ? (
        <>
          <p>
            This flow has not assigned the brief. Review a separate assignment to this exact Fellow.
            Preparation checks the original version, current ownership and proposal grant; it changes
            neither the brief nor the grant.
          </p>
          <button className="btn-quiet" type="button" disabled={pending}
            onClick={() => {
              if (inFlight.current) return;
              inFlight.current = true;
              remember({});
              startTransition(async () => {
                try {
                  const result = await prepareEnrolledBriefAssignment(
                    recoveryOwner, handoff.pin, handoff.approvalProof as string,
                  );
                  remember(result.ok ? { prepared: result.prepared } : { message: result.message });
                } catch {
                  remember({ message: "The assignment review could not be loaded. Approval is already confirmed; no assignment was sent. Try preparing it again." });
                } finally {
                  inFlight.current = false;
                }
              });
            }}
          >
            {pending ? "Reading current brief and grant…" : "Review private brief assignment"}
          </button>
        </>
      ) : (
        <>
          <p>
            Assign <code>{prepared.pin.briefId}</code> from reviewed version {prepared.pin.version} to{" "}
            <code>{prepared.fellow.fellow_id}</code>, preserving every field. A successful assignment
            records version {prepared.pin.version + 1}. It creates no public problem or new grant.
          </p>
          {state.uncertain ? (
            <p role="status">
              Assignment is not yet confirmed. This page retained the exact assignment you reviewed.
              Keep this page open and retry the same assignment; a later error cannot
              prove an earlier send failed. Full reload loses this handoff, so inspect the current
              private brief before making any replacement change.
            </p>
          ) : (
            <label className="check">
              <input type="checkbox" checked={confirmed} disabled={pending}
                onChange={(event) => setConfirmed(event.target.checked)} />
              I confirm assigning this reviewed private brief to this exact Fellow.
            </label>
          )}
          {expired ? (
            <p role="alert">
              This assignment review expired. Do not start a replacement from this
              old review. Inspect the current private brief and its recorded assignee first.
            </p>
          ) : (
            <button className="btn-quiet" type="button"
              disabled={pending || (!confirmed && state.uncertain !== true)}
              onClick={() => {
                if (inFlight.current || (!confirmed && state.uncertain !== true)) return;
                inFlight.current = true;
                startTransition(async () => {
                  try {
                    await dispatchPreparedBriefAssignment({
                      recoveryOwner, prepared, remember, refresh: () => router.refresh(),
                    });
                  } finally {
                    inFlight.current = false;
                  }
                });
              }}
            >
              {pending ? "Confirming assignment…" : state.uncertain
                ? "Retry the same assignment" : "Confirm private assignment"}
            </button>
          )}
        </>
      )}
      {state.message === undefined ? null : <p role="status" aria-live="polite">{state.message}</p>}
      <p>
        <Link href="/console#problems-title" prefetch={false}>Inspect current private problem briefs</Link>
        {" · "}
        <Link href="/console#fellows-title" prefetch={false}>Inspect Your Fellows</Link>
      </p>
    </section>
  );
}
