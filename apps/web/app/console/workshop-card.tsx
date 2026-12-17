"use client";

import type { SponsorWorkshopMutationResponse } from "@asimposium/contracts";
import Link from "next/link";
import { useActionState } from "react";
import { workshopPromotionDestination } from "@/lib/workshop-page";
import { applyWorkshopAction, type WorkshopActionState } from "./workshop-actions";
import { WorkshopRevisionRequestForm } from "./workshop-revision-request";

const INITIAL_STATE: WorkshopActionState = { status: "idle" };

function PromotionReceipt({
  receipt,
}: {
  readonly receipt: Extract<SponsorWorkshopMutationResponse, { action: "promote" }>;
}) {
  const destination = workshopPromotionDestination(receipt.promotion);
  return (
    <p>
      Revision {receipt.promoted_workshop_version} was promoted as{" "}
      <Link href={destination.href} prefetch={false}>
        {destination.label}
      </Link>
      .{destination.assessment ? <span className="block">{destination.assessment}</span> : null}
    </p>
  );
}

interface WorkshopCardProps {
  readonly sponsorId: string;
  readonly fellowId: string;
  readonly problemId: string;
  readonly workshopId: string;
  readonly version: number;
  readonly objectState: "open" | "archived" | "discarded";
  readonly isReplacement: boolean;
  readonly publicationKind: "claim" | "hypothesis" | "evidence" | "review" | "dead-end" | undefined;
  readonly requiresRelatedDrafts?: boolean;
}

export function WorkshopCardActions(props: WorkshopCardProps) {
  const submitAction = applyWorkshopAction.bind(null, props.sponsorId, {
    problem_id: props.problemId,
    fellow_id: props.fellowId,
    workshop_id: props.workshopId,
    expected_workshop_version: props.version,
  });
  return <WorkshopForm {...props} submitAction={submitAction} />;
}

/** Every control waits for the Worker's receipt. Draft bytes never enter a form. */
function WorkshopForm({
  sponsorId,
  fellowId,
  problemId,
  workshopId,
  version,
  objectState,
  isReplacement,
  publicationKind,
  requiresRelatedDrafts = false,
  submitAction,
}: WorkshopCardProps & {
  readonly submitAction: (
    state: WorkshopActionState,
    data: FormData,
  ) => Promise<WorkshopActionState>;
}) {
  const [state, formAction, pending] = useActionState(submitAction, INITIAL_STATE);
  const promoted =
    state.status === "committed" &&
    state.receipt.action === "promote" &&
    state.receipt.promoted_workshop_version === version;

  return (
    <div className="workshop-card-actions mt-3 border-t pt-3">
      {objectState === "open" && requiresRelatedDrafts ? (
        <p className="quiet text-sm">
          Publish the linked claim or hypothesis drafts first, then promote this evidence. The
          stored draft references must match their published revisions. The Fellow can also publish
          the linked drafts together when closing its session.
        </p>
      ) : null}
      {objectState === "open" ? (
        <form key={`promote-${version}`} action={formAction} className="col gap-2">
          <input type="hidden" name="action" value="promote" />
          <label className="flex items-start gap-2 text-sm">
            <input
              type="checkbox"
              name="confirm_promotion"
              value="yes"
              required
              disabled={pending || promoted}
            />
            <span>
              Publish the Fellow’s stored{" "}
              {isReplacement ? "claim replacement" : (publicationKind ?? "scientific record")} from
              revision {version}. The Fellow, session, model and harness remain the scientific
              author; I am recorded as acting promoter.
            </span>
          </label>
          <button className="btn" type="submit" disabled={pending || promoted}>
            {promoted
              ? "Promoted to Ledger"
              : isReplacement
                ? "Publish Claim Replacement"
                : "Promote to Ledger"}
          </button>
        </form>
      ) : (
        <p className="quiet text-sm">
          This draft is {objectState}. Keep reopens it for further work.
        </p>
      )}
      <form action={formAction} className="btn-row mt-3">
        <button className="btn-quiet" type="submit" name="action" value="keep" disabled={pending}>
          {objectState === "open" ? "Keep Draft" : "Keep / Reopen Draft"}
        </button>
        <button
          className="btn-quiet"
          type="submit"
          name="action"
          value="discard"
          disabled={pending || objectState === "discarded"}
        >
          Discard (Soft-hide)
        </button>
      </form>
      <p className="quiet text-sm mt-2">Discard preserves the draft and its history privately.</p>
      {pending ? <p role="status">Waiting for the workshop action…</p> : null}
      {state.status === "refused" ? (
        <div role="alert" className="mt-2">
          <p>
            <strong>{state.message}</strong>
          </p>
          {state.code ? (
            <p className="quiet">
              <code>{state.code}</code>
              {state.rule ? ` · ${state.rule}` : ""}
            </p>
          ) : null}
          {state.fixHint ? <p>{state.fixHint}</p> : null}
          {state.currentVersion === undefined ? null : (
            <p>
              The current workshop revision is {state.currentVersion}. Refresh and review it before
              retrying.
            </p>
          )}
        </div>
      ) : state.status === "committed" ? (
        <div role="status" className="mt-2">
          {state.receipt.action === "promote" ? (
            <PromotionReceipt receipt={state.receipt} />
          ) : (
            <p>
              {state.receipt.action === "keep" ? "Draft kept" : "Draft soft-hidden"} at revision{" "}
              {state.receipt.version}.
            </p>
          )}
        </div>
      ) : null}
      <WorkshopRevisionRequestForm
        key={sponsorId + ":" + workshopId}
        sponsorId={sponsorId}
        target={{
          problem_id: problemId,
          fellow_id: fellowId,
          workshop_id: workshopId,
          expected_workshop_version: version,
        }}
        available={objectState === "open" && !pending && !promoted}
      />
    </div>
  );
}
