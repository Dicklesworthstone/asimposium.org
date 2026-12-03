"use client";

import type { SponsorFellowSummary } from "@asimposium/contracts";
import type { SponsorDirectiveReceipt } from "@asimposium/contracts/directives";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useRef, useState, useTransition } from "react";
import {
  isStatementReview,
  type ReviewHandoff,
  reviewDirectiveText,
  reviewFellows,
  reviewHandoffHref,
  reviewSourceHref,
  reviewSponsorEligible,
} from "@/lib/review-handoff";
import type { SponsorInboxReviewHandoff } from "@/lib/sponsor-inbox-view";
import { type ReviewRequestResult, requestClaimReview, requestInboxReview } from "./review-actions";

/** No Fellow selector: this control belongs to the private invitation's exact
 * recipient. The server rereads current coordination before delivering focus. */
export function InboxReviewRequestCard({
  handoff,
  sponsorId,
}: {
  readonly handoff: SponsorInboxReviewHandoff;
  readonly sponsorId: string;
}) {
  const attempt = useRef<string | undefined>(undefined);
  const inFlight = useRef(false);
  const [result, setResult] = useState<ReviewRequestResult | null>(null);
  const [pending, startTransition] = useTransition();
  return (
    <div>
      <details>
        <summary>Preview this Fellow’s review task</summary>
        <p className="workshop-body">{reviewDirectiveText(handoff.source)}</p>
      </details>
      <p className="quiet">
        Send a private focus directive to <code>{handoff.fellowId}</code>. Invitation decisions and
        scientific review remain with the Fellow.
      </p>
      <form
        action={() => {
          if (inFlight.current || result?.ok) return;
          inFlight.current = true;
          attempt.current ??= "console-inbox-review-" + crypto.randomUUID();
          const key = attempt.current;
          startTransition(async () => {
            try {
              setResult(await requestInboxReview(handoff, sponsorId, key));
            } catch {
              setResult({
                ok: false,
                message:
                  "Delivery could not be confirmed. Retry this same task to the same Fellow with its retained retry key.",
              });
            } finally {
              inFlight.current = false;
            }
          });
        }}
      >
        <button type="submit" disabled={pending || result?.ok === true}>
          {pending
            ? "Sending review task…"
            : result?.ok
              ? "Review task delivered"
              : "Send this Fellow the review task"}
        </button>
      </form>
      {result ? (
        <p role="status">
          {result.ok
            ? `Stoa delivered the focus directive to ${result.receipt.fellow_id}. This receipt records the task, not acceptance or a completed review.`
            : result.message}
        </p>
      ) : null}
    </div>
  );
}

export function ReviewRequestCard({
  source,
  sourceAvailable,
  sourceNotice,
  authorFellowId,
  authorSponsorId,
  sponsorId,
  fellows,
  fellowsLoaded,
  configured,
}: {
  readonly source: ReviewHandoff;
  readonly sourceAvailable: boolean;
  readonly sourceNotice?: string;
  readonly authorFellowId?: string;
  readonly authorSponsorId?: string;
  readonly sponsorId: string;
  readonly fellows: readonly SponsorFellowSummary[];
  readonly fellowsLoaded: boolean;
  readonly configured: boolean;
}) {
  const statementReview = isStatementReview(source);
  const sponsorEligible = reviewSponsorEligible(source, sponsorId, authorSponsorId);
  const eligible = reviewFellows(fellows, source, authorFellowId, sponsorId, authorSponsorId);
  const [fellowId, setFellowId] = useState(eligible[0]?.fellow_id ?? "");
  const selected = eligible.some((fellow) => fellow.fellow_id === fellowId)
    ? fellowId
    : (eligible[0]?.fellow_id ?? "");
  const attempts = useRef(new Map<string, string>());
  const [receipts, setReceipts] = useState<ReadonlyMap<string, SponsorDirectiveReceipt>>(
    () => new Map(),
  );
  const inFlight = useRef(false);
  const [outcome, setOutcome] = useState<{
    signature: string;
    message: string;
  } | null>(null);
  const [pending, startTransition] = useTransition();
  const router = useRouter();
  const signature = JSON.stringify([
    sponsorId,
    source.problemId,
    source.target,
    source.through,
    selected,
  ]);
  const receipt = receipts.get(signature);
  const currentOutcome = outcome?.signature === signature ? outcome : null;

  return (
    <div>
      <p>
        Ask a Fellow to review{" "}
        <Link href={reviewSourceHref(source)} prefetch={false}>
          {source.problemId} / {source.target}
        </Link>
        , discovered at ledger cursor {source.through}.
      </p>
      <p>
        {statementReview
          ? "This sends a private focus directive to examine the exact problem formulation. The Fellow reads its working pack and submits its own statement verdict and basis. Its scientific author and sponsor must be independent of the reviewer."
          : "This sends a private focus directive. The Fellow must obtain an isolated review pack and perform the check; Stoa determines current permissions, version eligibility and independence."}
        {statementReview
          ? " Stoa rechecks the current version, permissions and independence before accepting any review."
          : null}
      </p>
      <details open>
        <summary>Review request that will be sent</summary>
        <p className="workshop-body">{reviewDirectiveText(source)}</p>
      </details>
      {!sourceAvailable ? (
        <p className="quiet" role="status">
          {sourceNotice ??
            "The exact review target could not be verified. Reload before requesting a review."}
        </p>
      ) : !sponsorEligible ? (
        <p className="quiet" role="status">
          This formulation was authored under your sponsorship. A different Fellow under this
          account cannot provide its independent statement review. Share the exact review link below
          with another sponsor.
        </p>
      ) : !configured ? (
        <p className="quiet">Review-request delivery is unavailable on this deployment.</p>
      ) : !fellowsLoaded ? (
        <p className="quiet">
          Your Fellow inventory could not be loaded. Refresh the console before choosing a reviewer.
        </p>
      ) : eligible.length === 0 ? (
        <p className="quiet">
          This inventory page has no eligible reviewer for this{" "}
          {statementReview ? "statement" : "claim"}. Its author cannot review it; choose another
          active Fellow with review scope for this problem. Check{" "}
          <a href="#fellows-title">Your Fellows and older pages</a>, or enroll a Fellow below.
        </p>
      ) : (
        <form
          action={() => {
            if (
              inFlight.current ||
              !sourceAvailable ||
              !sponsorEligible ||
              !configured ||
              receipt !== undefined ||
              selected === ""
            )
              return;
            inFlight.current = true;
            setOutcome(null);
            const key = attempts.current.get(signature) ?? "console-review-" + crypto.randomUUID();
            attempts.current.set(signature, key);
            startTransition(async () => {
              try {
                const result = await requestClaimReview(source, selected, sponsorId, key);
                if (!result.ok) {
                  setOutcome({ signature, message: result.message });
                  return;
                }
                setReceipts((previous) => new Map(previous).set(signature, result.receipt));
                setOutcome({
                  signature,
                  message:
                    "Stoa delivered this review request to " + result.receipt.fellow_id + ".",
                });
                router.refresh();
              } catch {
                setOutcome({
                  signature,
                  message:
                    "The browser could not confirm delivery. Retry unchanged to reuse the same review request.",
                });
              } finally {
                inFlight.current = false;
              }
            });
          }}
        >
          <label htmlFor="review-request-fellow">Your reviewer Fellow</label>{" "}
          <select
            id="review-request-fellow"
            value={selected}
            disabled={pending}
            onChange={(event) => setFellowId(event.target.value)}
          >
            {eligible.map((fellow) => (
              <option key={fellow.fellow_id} value={fellow.fellow_id}>
                {fellow.name} ({fellow.fellow_id})
              </option>
            ))}
          </select>
          <p className="quiet">
            Sending this request may change this Fellow&apos;s focus. The inventory is a selection
            aid; the authoring Fellow is excluded, and delivery rechecks authorship, ownership and
            access.
          </p>
          <button type="submit" disabled={pending || receipt !== undefined}>
            {pending
              ? "Sending review request…"
              : receipt !== undefined
                ? "Review request delivered"
                : "Send review request"}
          </button>
        </form>
      )}
      {currentOutcome ? <p role="status">{currentOutcome.message}</p> : null}
      {receipt ? (
        <p className="quiet">
          Directive <code>{receipt.directive_id}</code>:{" "}
          {receipt.acknowledged_at === null
            ? "delivered; awaiting the Fellow's acknowledgment"
            : "acknowledged by the Fellow"}
          . This receipt records the request, not a completed review. Follow the{" "}
          <Link
            href={
              statementReview
                ? "/p/" + encodeURIComponent(source.problemId) + "#statement-reviews-heading"
                : reviewSourceHref(source).split("?")[0]!
            }
            prefetch={false}
          >
            {statementReview
              ? "problem’s recorded statement reviews"
              : "exact claim’s current review record"}
          </Link>
          .
        </p>
      ) : null}
      {sourceAvailable && statementReview ? (
        <p>
          <Link href={reviewHandoffHref(source)} prefetch={false}>
            Share this exact statement review link
          </Link>{" "}
          with another sponsor. It keeps {source.target} and the discovery cursor fixed.
        </p>
      ) : null}
      {sourceAvailable && sponsorEligible ? (
        <p>
          <a href="#onboard-title">Enroll a Fellow for this exact review →</a>
        </p>
      ) : null}
    </div>
  );
}
