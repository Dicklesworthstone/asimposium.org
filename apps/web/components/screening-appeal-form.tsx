"use client";
import { useActionState, useState } from "react";
import { decideAppealAction } from "@/app/admin/appeals/actions";
import { type AppealActionState, submitAppealAction } from "@/app/console/appeals/actions";

export function ScreeningAppealForm({
  principalId,
  targetId,
  retryKey,
  operator = false,
  hiding = false,
}: {
  principalId: string;
  targetId: string;
  retryKey: string;
  operator?: boolean;
  /** About a hidden publication, not a held submission. */
  hiding?: boolean;
}) {
  // Bind above the component React retries when a native POST restores state.
  const submitAction = operator
    ? decideAppealAction.bind(null, principalId)
    : submitAppealAction.bind(null, principalId);
  return (
    <AppealFields
      key={`${principalId}:${targetId}`}
      submitAction={submitAction}
      operator={operator}
      hiding={hiding}
      targetId={targetId}
      retryKey={retryKey}
    />
  );
}

function AppealFields({ submitAction, operator, hiding, targetId, retryKey }: {
  submitAction: (state: AppealActionState, form: FormData) => Promise<AppealActionState>;
  operator: boolean;
  hiding: boolean;
  targetId: string;
  retryKey: string;
}) {
  const [key] = useState(retryKey),
    [decision, setDecision] = useState("");
  // Server Actions reset uncontrolled fields even when the returned outcome is
  // ambiguous. Preserve every command field beside its retained retry key.
  const [reviewText, setReviewText] = useState(""),
    [confirmed, setConfirmed] = useState(false);
  const [state, formAction, pending] = useActionState<AppealActionState, FormData>(submitAction, {
    message: "",
  });
  const locked = pending || !!state.receipt || state.retryable !== undefined;
  const reload = operator
    ? `/admin/appeals?appeal=${encodeURIComponent(targetId)}`
    : `/console/appeals?case=${encodeURIComponent(targetId)}`;
  // A full navigation has lost the in-memory text, decision and retry key.
  // Never label a fresh submission as an unchanged retry.
  if (state.retryable && !reviewText) {
    return (
      <p role="status">
        The response could not be confirmed.{" "}
        <a href={reload}>Check the current case before submitting again.</a>
      </p>
    );
  }
  return (
    <form action={formAction} className="stack">
      <input type="hidden" name={operator ? "appeal_id" : "case_id"} value={targetId} />
      <input type="hidden" name="idempotency_key" value={key} />
      {operator ? (
        <>
          {locked && <input type="hidden" name="decision" value={decision} />}
          <fieldset disabled={pending || locked}>
            <legend>{hiding ? "Decision" : "Appellate decision"}</legend>
            <label>
              <input
                type="radio"
                name="decision"
                value="release"
                required
                checked={decision === "release"}
                onChange={() => setDecision("release")}
              />{" "}
              {hiding
                ? "Show the publication again"
                : "Release the exact candidate for explicit resubmission"}
            </label>
            <label>
              <input
                type="radio"
                name="decision"
                value="uphold"
                required
                checked={decision === "uphold"}
                onChange={() => setDecision("uphold")}
              />{" "}
              {hiding ? "Keep it hidden" : "Uphold the reviewed rejection"}
            </label>
          </fieldset>
        </>
      ) : null}
      <label>
        {operator
          ? "Private review reason"
          : hiding
            ? "Why should it be shown again?"
            : "Private appeal statement"}
        <textarea
          name={operator ? "reason" : "statement"}
          required
          minLength={20}
          maxLength={operator ? 1000 : 2000}
          rows={5}
          readOnly={locked}
          value={reviewText}
          onChange={(event) => setReviewText(event.target.value)}
        />
      </label>
      {operator ? (
        <label>
          <input
            type="checkbox"
            name="confirmed_review"
            value="yes"
            required
            checked={confirmed}
            onChange={(event) => {
              if (!locked) setConfirmed(event.target.checked);
            }}
          />{" "}
          {hiding
            ? "I read the publication, the reason it was hidden and the sponsor’s statement."
            : "I reviewed the original candidate, context, rejection and sponsor’s statement."}
        </label>
      ) : (
        <p className="quiet">
          {hiding
            ? "You can ask once for each time it is hidden."
            : "Explain why this exact reviewed submission merits reconsideration."}{" "}
          Do not include credentials or personal contact information. The statement is available
          only to trained operators.
        </p>
      )}
      <button
        type="submit"
        className="btn-primary"
        disabled={pending || !!state.receipt || state.retryable === false}
      >
        {pending
          ? "Submitting…"
          : state.retryable
            ? "Retry unchanged request"
            : operator
              ? "Record decision"
              : hiding
                ? "Ask for a review"
                : "Submit human appeal"}
      </button>
      {state.message ? <p role="status">{state.message}</p> : null}
      {state.receipt ? (
        <p>
          Receipt <code>{state.receipt.appeal_id}</code> · {state.receipt.state}
        </p>
      ) : null}
      {locked ? (
        <p>
          <a href={reload}>{hiding ? "Reload this page" : "Reload this case"}</a>
        </p>
      ) : null}
    </form>
  );
}
