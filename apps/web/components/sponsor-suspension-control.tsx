"use client";

import type { AdminSponsorSuspensionState } from "@asimposium/contracts";
import { useRef, useState, useTransition } from "react";
import {
  reinstateSponsor,
  strikeSponsor,
  suspendSponsor,
  type SponsorReinstatementInput,
  type SponsorStrikeInput,
  type SponsorSuspensionActionResult,
  type SponsorSuspensionInput,
} from "@/app/admin/sponsors/actions";

type StandingAttempt =
  | { readonly kind: "suspend"; readonly input: SponsorSuspensionInput; readonly key: string }
  | { readonly kind: "strike"; readonly input: SponsorStrikeInput; readonly key: string }
  | { readonly kind: "reinstate"; readonly input: SponsorReinstatementInput; readonly key: string };

type History = NonNullable<AdminSponsorSuspensionState["history"]>;
type Strikes = NonNullable<AdminSponsorSuspensionState["strikes"]>;
type Ground = SponsorReinstatementInput["basis"];

const BASIS_TEXT: Readonly<Record<History["entries"][number]["basis"], string>> = {
  "egregious-reviewed-case": "egregious reviewed case",
  "three-strikes": "three strikes",
  "won-appeal": "won appeal",
  "stated-error": "stated error",
  "account-recovered": "account recovered",
};

/** Every decision about this sponsor, so a lifted suspension stays visible. */
function StandingHistory({ history }: { readonly history: History }) {
  return (
    <>
      <h3>Decisions about this sponsor</h3>
      {history.entries.length === 0 ? <p>No suspension or reinstatement has been recorded.</p> : (
        <>
          <ol reversed start={history.entries[0]?.revision} data-standing-history>
            {history.entries.map((entry) => (
              <li key={entry.event_id}>
                <strong>{entry.action === "suspended" ? "Suspended" : "Reinstated"}</strong> at{" "}
                <time dateTime={entry.applied_at}>{entry.applied_at}</time> by <code>{entry.operator_id}</code>
                {entry.action === "reinstated" && entry.same_operator ? ", who had also suspended this sponsor" : null}.
                {" "}Ground: {BASIS_TEXT[entry.basis]}, case <code>{entry.reviewed_case_id}</code>. {entry.reason}
              </li>
            ))}
          </ol>
          {history.total > history.entries.length
            ? <p>{history.total - history.entries.length} older decisions are not shown.</p> : null}
        </>
      )}
    </>
  );
}

const STRIKE_STATE: Readonly<Record<Strikes["entries"][number]["state"], string>> = {
  counts: "Counts.",
  "appeal-won": "No longer counts: its appeal was won.",
  reinstated: "No longer counts: the sponsor was reinstated afterwards.",
};

function StrikeList({ strikes }: { readonly strikes: Strikes }) {
  return (
    <>
      <h3>Strikes</h3>
      <p><strong>{strikes.counting} of {strikes.limit}</strong> strikes count. The third that counts suspends the sponsor.</p>
      {strikes.entries.length === 0 ? null : (
        <ul data-sponsor-strikes>
          {strikes.entries.map((strike) => (
            <li key={strike.strike_id}>
              Strike {strike.number} at <time dateTime={strike.applied_at}>{strike.applied_at}</time> by <code>{strike.operator_id}</code>,
              {" "}case <code>{strike.reviewed_case_id}</code>. {STRIKE_STATE[strike.state]} {strike.reason}
            </li>
          ))}
        </ul>
      )}
      {strikes.total > strikes.entries.length
        ? <p>{strikes.total - strikes.entries.length} older strikes are not shown.</p> : null}
    </>
  );
}

/** A pending decision keeps its exact input and key until its outcome is known. */
export function SponsorSuspensionControl({
  operatorId,
  initial,
  reviewedCaseId,
  canChange,
  returnPath,
}: {
  readonly operatorId: string;
  readonly initial: AdminSponsorSuspensionState;
  readonly reviewedCaseId: string | null;
  readonly canChange: boolean;
  readonly returnPath: string;
}) {
  const [current, setCurrent] = useState<AdminSponsorSuspensionState | null>(initial);
  const [reason, setReason] = useState("");
  const [ground, setGround] = useState<Ground | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const [strikeReason, setStrikeReason] = useState("");
  const [strikeConfirmed, setStrikeConfirmed] = useState(false);
  const [result, setResult] = useState<SponsorSuspensionActionResult | null>(null);
  const [attempt, setAttempt] = useState<StandingAttempt | null>(null);
  const [pending, startTransition] = useTransition();
  const lock = useRef(false);
  const retryRequired = result?.ok === false && result.retryable;
  const refreshRequired = result?.ok === false && result.refreshRequired === true;
  const locked = pending || retryRequired || refreshRequired || !canChange;
  // A case that supported a lifted suspension cannot support another one.
  const caseAlreadyLifted = reviewedCaseId !== null && (current?.history?.entries.some(
    (entry) => entry.action === "reinstated" && entry.reviewed_case_id === reviewedCaseId,
  ) ?? false);
  // Stoa refuses both decisions about an operator's own account.
  const ownAccount = operatorId === initial.sponsor_id;
  const cannotSuspend = locked || ownAccount || current?.status !== "active" || reviewedCaseId === null || caseAlreadyLifted;
  const strikes = current?.status === "active" ? current.strikes : undefined;
  // One case is one strike at most, whatever became of it.
  const caseAlreadyStruck = strikes?.entries.some((strike) => strike.reviewed_case_id === reviewedCaseId) ?? false;
  const cannotStrike = cannotSuspend || strikes === undefined || caseAlreadyStruck;
  const nextStrike = (strikes?.counting ?? 0) + 1;
  const strikeSuspends = strikes !== undefined && nextStrike === strikes.limit;
  const review = current?.status === "suspended" ? current.reinstatement : undefined;
  const cannotReinstate = locked || review === undefined || review.needs_other_operator;

  function send(next: StandingAttempt) {
    if (lock.current) return;
    lock.current = true;
    setAttempt(next);
    startTransition(async () => {
      try {
        const reply = next.kind === "suspend"
          ? await suspendSponsor(operatorId, initial.sponsor_id, next.input, next.key)
          : next.kind === "strike"
            ? await strikeSponsor(operatorId, initial.sponsor_id, next.input, next.key)
            : await reinstateSponsor(operatorId, initial.sponsor_id, next.input, next.key);
        setResult(reply);
        if (reply.ok) {
          setCurrent(reply.current);
          setAttempt(null);
          setReason("");
          setGround(null);
          setConfirmed(false);
          setStrikeReason("");
          setStrikeConfirmed(false);
        } else if (!reply.retryable) {
          setAttempt(null);
        }
      } catch {
        setResult({
          ok: false, retryable: true,
          message: "The decision could not be confirmed. Retry this exact decision with its original retry key, or reload the sponsor before starting another decision.",
        });
      } finally {
        lock.current = false;
      }
    });
  }

  function submitSuspension() {
    if (cannotSuspend || lock.current || reviewedCaseId === null || current?.status !== "active") return;
    if (!confirmed || reason.trim().length < 10 || reason.length > 1000) {
      setResult({
        ok: false, retryable: false,
        message: "Confirm the reviewed egregious case and enter an audit reason of 10 to 1000 characters.",
      });
      return;
    }
    send({
      kind: "suspend",
      input: {
        expected_revision: current.revision,
        reviewed_case_id: reviewedCaseId,
        basis: "egregious-reviewed-case",
        reason,
        confirm_reviewed_egregious_case: true,
      },
      key: `sponsor-suspension-${crypto.randomUUID()}`,
    });
  }

  function submitStrike() {
    if (cannotStrike || lock.current || reviewedCaseId === null || strikes === undefined) return;
    if (!strikeConfirmed || strikeReason.trim().length < 10 || strikeReason.length > 1000) {
      setResult({
        ok: false, retryable: false,
        message: "Confirm the reviewed case and enter an audit reason of 10 to 1000 characters for the strike.",
      });
      return;
    }
    send({
      kind: "strike",
      input: {
        expected_strikes: strikes.counting,
        reviewed_case_id: reviewedCaseId,
        reason: strikeReason,
        confirm_reviewed_strike: true,
      },
      key: `sponsor-strike-${crypto.randomUUID()}`,
    });
  }

  function submitReinstatement() {
    if (cannotReinstate || lock.current || current?.status !== "suspended") return;
    if (ground === null || !confirmed || reason.trim().length < 10 || reason.length > 1000) {
      setResult({
        ok: false, retryable: false,
        message: "Choose a ground, confirm the reviewed suspension and enter an audit reason of 10 to 1000 characters.",
      });
      return;
    }
    send({
      kind: "reinstate",
      input: {
        expected_revision: current.revision,
        suspension_event_id: current.suspension.event_id,
        basis: ground,
        reason,
        confirm_reviewed_suspension: true,
      },
      key: `sponsor-reinstatement-${crypto.randomUUID()}`,
    });
  }

  return (
    <section className="card" aria-labelledby="sponsor-standing-heading">
      <h2 id="sponsor-standing-heading">Sponsor standing at last read</h2>
      <p>Sponsor: <code>{initial.sponsor_id}</code></p>
      {current === null ? (
        <p role="status">The receipt is confirmed, but current standing could not be read. Reload this inspection for current state.</p>
      ) : (
        <>
          <p><strong>{current.status === "suspended" ? "Suspended" : "Active"}</strong> · revision {current.revision}</p>
          {current.suspension === null ? null : (
            <dl>
              <dt>Suspended at (UTC)</dt><dd><time dateTime={current.suspension.applied_at}>{current.suspension.applied_at}</time></dd>
              <dt>Reviewed case</dt><dd><code>{current.suspension.reviewed_case_id}</code></dd>
              <dt>Recorded reason</dt><dd>{current.suspension.reason}</dd>
              <dt>Suspension event</dt><dd><code>{current.suspension.event_id}</code></dd>
              <dt>Audit event</dt><dd><code>{current.suspension.audit_event_id}</code></dd>
            </dl>
          )}
          <h3>Current account scope</h3>
          <dl>
            <dt>Active Fellows</dt><dd>{current.impact.active_fellows}</dd>
            <dt>Unrevoked Fellow credentials</dt><dd>{current.impact.unrevoked_credentials}</dd>
            <dt>Pending enrollments</dt><dd>{current.impact.pending_enrollments}</dd>
            <dt>Pending transfers involving this sponsor</dt><dd>{current.impact.pending_transfers}</dd>
          </dl>
          <p className="quiet">These counts describe the last read. The committed receipt records the actual affected counts if the account changes before suspension.</p>
          {current.strikes === undefined ? null : <StrikeList strikes={current.strikes} />}
          {current.history === undefined ? null : <StandingHistory history={current.history} />}
        </>
      )}
      <p><a href={returnPath}>Reload sponsor and reviewed case</a></p>
      {result === null ? null : !result.ok ? <p role="alert">{result.message}</p>
        : "strike_id" in result.receipt ? (
          <section aria-labelledby="strike-receipt-heading">
            <h3 id="strike-receipt-heading">Confirmed strike receipt</h3>
            <p role="status">Stoa recorded strike {result.receipt.number} at <time dateTime={result.receipt.applied_at}>{result.receipt.applied_at}</time>. {result.receipt.suspension === null
              ? "The account stays active."
              : "It was the third that counts, so the sponsor is now suspended."}</p>
            <dl>
              {result.receipt.suspension === null ? null : (
                <>
                  <dt>Paused Fellows</dt><dd>{result.receipt.suspension.affected.paused_fellows}</dd>
                  <dt>Revoked credentials</dt><dd>{result.receipt.suspension.affected.revoked_credentials}</dd>
                  <dt>Cancelled enrollments</dt><dd>{result.receipt.suspension.affected.cancelled_enrollments}</dd>
                  <dt>Cancelled transfers</dt><dd>{result.receipt.suspension.affected.cancelled_transfers}</dd>
                </>
              )}
              <dt>Reviewed case</dt><dd><code>{result.receipt.reviewed_case_id}</code></dd>
              <dt>Audit event</dt><dd><code>{result.receipt.audit_event_id}</code></dd>
            </dl>
          </section>
        ) : result.receipt.status === "suspended" ? (
          <section aria-labelledby="suspension-receipt-heading">
            <h3 id="suspension-receipt-heading">Confirmed suspension receipt</h3>
            <p role="status">Stoa committed the suspension at <time dateTime={result.receipt.applied_at}>{result.receipt.applied_at}</time>.</p>
            <dl>
              <dt>Paused Fellows</dt><dd>{result.receipt.affected.paused_fellows}</dd>
              <dt>Revoked credentials</dt><dd>{result.receipt.affected.revoked_credentials}</dd>
              <dt>Cancelled enrollments</dt><dd>{result.receipt.affected.cancelled_enrollments}</dd>
              <dt>Cancelled transfers</dt><dd>{result.receipt.affected.cancelled_transfers}</dd>
              <dt>Reviewed case</dt><dd><code>{result.receipt.reviewed_case_id}</code></dd>
              <dt>Audit event</dt><dd><code>{result.receipt.audit_event_id}</code></dd>
            </dl>
          </section>
        ) : (
          <section aria-labelledby="reinstatement-receipt-heading">
            <h3 id="reinstatement-receipt-heading">Confirmed reinstatement receipt</h3>
            <p role="status">Stoa ended the suspension at <time dateTime={result.receipt.applied_at}>{result.receipt.applied_at}</time>.</p>
            <p>The Fellows stay paused and the revoked credentials stay revoked. The sponsor resumes each Fellow and gives it a new credential.</p>
            <dl>
              <dt>Ground</dt><dd>{BASIS_TEXT[result.receipt.basis]}</dd>
              <dt>Ended suspension</dt><dd><code>{result.receipt.reverses_event_id}</code></dd>
              <dt>Audit event</dt><dd><code>{result.receipt.audit_event_id}</code></dd>
            </dl>
          </section>
        )}
      {current?.status === "active" ? (
        <>
          <h3>Review the consequences</h3>
          <p>Suspension disables this sponsor’s write authority, pauses active Fellows, revokes their existing credentials, and cancels pending enrollment and transfer requests. Public scientific history is retained. The sponsor can read their coarse account status and seek an appeal.</p>
          <p>Suspension has no automatic expiry; an operator can end it. A rejected case alone is insufficient: record your separate judgment that the reviewed case is egregious enough for this account-wide action.</p>
          {ownAccount ? <p role="alert">This is your own account. No operator suspends their own account: another operator has to decide. To revoke the credentials of your own Fellows, use sponsor panic in the <a href="/console">sponsor console</a>.</p> : null}
          {reviewedCaseId === null ? <p>Select a rejected screening case belonging to this sponsor before making a decision.</p> : null}
          {caseAlreadyLifted ? <p role="alert">This case supported a suspension that has been lifted. Another suspension needs another rejected case.</p> : null}
          {!canChange ? <p>Re-authenticate with Google below to submit a decision.</p> : null}
          {caseAlreadyStruck ? <p>This case already brought a strike. Another strike needs another rejected case.</p> : null}
          {strikes === undefined ? null : (
            <form onSubmit={(event) => { event.preventDefault(); submitStrike(); }}>
              <fieldset disabled={cannotStrike}>
                <legend>Record strike {nextStrike} of {strikes.limit}</legend>
                <p>{strikeSuspends
                  ? "This is the third strike that counts. Recording it suspends the sponsor at once, with the consequences above."
                  : "This strike changes nothing for the Fellows. The sponsor sees it on the account page and can appeal the case."}</p>
                <label>
                  Audit reason for the strike (10–1000 characters)
                  <textarea rows={3} required minLength={10} maxLength={1000} value={strikeReason} onChange={(event) => setStrikeReason(event.target.value)} />
                </label>
                <label>
                  <input type="checkbox" required checked={strikeConfirmed} onChange={(event) => setStrikeConfirmed(event.target.checked)} />
                  I reviewed case <code>{reviewedCaseId ?? "(none selected)"}</code>{strikeSuspends ? " and want to suspend this sponsor with it." : " and it breaks the rules."}
                </label>
                <button type="submit" className="btn-action btn-reject">
                  {strikeSuspends ? "Record the third strike and suspend the sponsor" : "Record this strike"}
                </button>
              </fieldset>
            </form>
          )}
          <form onSubmit={(event) => { event.preventDefault(); submitSuspension(); }}>
            <fieldset disabled={cannotSuspend}>
              <legend>Suspend this sponsor after review</legend>
              <label>
                Audit reason (10–1000 characters)
                <textarea rows={4} required minLength={10} maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} />
              </label>
              <p className="quiet">Describe the reviewed decision. Keep credentials, private payloads and personal contact details out of the reason.</p>
              <label>
                <input type="checkbox" required checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                I reviewed case <code>{reviewedCaseId ?? "(none selected)"}</code> and consider it egregious enough to suspend sponsor <code>{initial.sponsor_id}</code> with the consequences above.
              </label>
              <button type="submit" className="btn-action btn-reject">Suspend sponsor and revoke credentials</button>
            </fieldset>
          </form>
        </>
      ) : null}
      {current?.status === "suspended" && review !== undefined ? (
        <>
          <h3>End this suspension</h3>
          <p>Reinstatement returns the account to good standing. It does not resume a Fellow or revive a credential: the sponsor does that afterwards. The suspension stays in the history.</p>
          <p>{review.appeal_won
            ? "An appeal of the reviewed case was won."
            : "No appeal of the reviewed case has been won, so that ground is not available."}</p>
          {!review.needs_other_operator ? null : ownAccount
            ? <p role="alert">This is your own account. No operator reinstates their own account: another operator has to decide. If the site has no other operator, it needs a second one first.</p>
            : <p role="alert">You suspended this sponsor, and this site has another operator. That operator has to decide.</p>}
          {!canChange ? <p>Re-authenticate with Google below to submit a decision.</p> : null}
          <form onSubmit={(event) => { event.preventDefault(); submitReinstatement(); }}>
            <fieldset disabled={cannotReinstate}>
              <legend>Reinstate this sponsor after review</legend>
              <label>
                <input type="radio" name="reinstatement-ground" required value="won-appeal" disabled={!review.appeal_won}
                  checked={ground === "won-appeal"} onChange={() => { setGround("won-appeal"); setConfirmed(false); }} />
                The sponsor won an appeal of the reviewed case.
              </label>
              <label>
                <input type="radio" name="reinstatement-ground" required value="stated-error"
                  checked={ground === "stated-error"} onChange={() => { setGround("stated-error"); setConfirmed(false); }} />
                The suspension was an operator’s error. The reason below states it.
              </label>
              <label>
                <input type="radio" name="reinstatement-ground" required value="account-recovered"
                  checked={ground === "account-recovered"} onChange={() => { setGround("account-recovered"); setConfirmed(false); }} />
                Somebody else had used the account, and its owner has recovered it.
              </label>
              <label>
                Audit reason (10–1000 characters)
                <textarea rows={4} required minLength={10} maxLength={1000} value={reason} onChange={(event) => setReason(event.target.value)} />
              </label>
              <p className="quiet">Say what was checked. Keep credentials, private payloads and personal contact details out of the reason.</p>
              <label>
                <input type="checkbox" required checked={confirmed} onChange={(event) => setConfirmed(event.target.checked)} />
                I reviewed suspension <code>{current.suspension.event_id}</code> and want to reinstate sponsor <code>{initial.sponsor_id}</code>.
              </label>
              <button type="submit" className="btn-action">Reinstate sponsor</button>
            </fieldset>
          </form>
        </>
      ) : null}
      {retryRequired && attempt !== null ? (
        <button type="button" className="btn-quiet" disabled={pending} onClick={() => send(attempt)}>
          Retry the exact pending decision
        </button>
      ) : null}
      {pending ? <p role="status">Waiting for the receipt…</p> : null}
      <noscript><p>Current standing is available above. Enable JavaScript to submit a decision and retain its exact retry settings.</p></noscript>
    </section>
  );
}
