"use client";

import { type AdminContentRemovalResponse, CONTENT_REMOVAL_TARGETS } from "@asimposium/contracts";
import { useActionState } from "react";
import type { AdminModerationState } from "@/lib/admin-moderation";
import { removeContentAction } from "./actions";
import { AdminModerationResult } from "./moderation-control";

const INITIAL: AdminModerationState = { status: "idle" };

/** What the Worker found, in the order an operator has to act on it. */
export function RemovalReport({ result }: { readonly result: AdminContentRemovalResponse }) {
  const waiting = result.files.filter(({ outcome }) => outcome === "pending").length;
  const { short_texts, further_texts, long_drafts, unlisted_rows } = result.incomplete;
  const missed = [
    [short_texts, "short texts of this object, too common to look for in other places"],
    [further_texts, "further texts of this object, beyond the longest ones"],
    [long_drafts, "long private drafts, most of them by other people"],
    [unlisted_rows, "places that repeat the text and do not fit into the list above"],
  ].flatMap(([count, what]) => (count === 0 ? [] : [`${count} ${what}`]));
  return (
    <>
      <p>
        {result.events.length} {result.events.length === 1 ? "event" : "events"} and{" "}
        {result.cleared_total} stored {result.cleared_total === 1 ? "row" : "rows"} lost their text.
        The reference for the work on old backups is <code>{result.removal_id}</code>.
      </p>
      {result.still_quoted.length > 0 ? (
        <>
          <p>
            <strong>Other people repeat a part of this text.</strong> Their words were not changed.
            Read each place and decide it on its own; one with an identifier can be removed here as
            “One event of the record”.
          </p>
          <ul>
            {result.still_quoted.map(({ table, key, target_id }) => (
              <li key={`${table}/${key}`}>
                <code>{target_id ?? `${table}: ${key}`}</code>
              </li>
            ))}
          </ul>
        </>
      ) : null}
      {missed.length > 0 ? (
        <>
          <p>
            <strong>The command did not look everywhere.</strong> The words may still stand in what
            it left out:
          </p>
          <ul>
            {missed.map((line) => (
              <li key={line}>{line}</li>
            ))}
          </ul>
        </>
      ) : null}
      {waiting > 0 ? (
        <p>
          {waiting} stored {waiting === 1 ? "file is" : "files are"} not deleted yet. The Worker
          tries again every five minutes.
        </p>
      ) : null}
      <p>
        This cannot reach copies that readers or search engines already took, outside caches until
        they expire, or backups that are older than this removal. A restore from such a backup
        removes the text again.
      </p>
    </>
  );
}

/** Next to hiding, but apart from it: hiding can be undone, this cannot. The shared
 * action keeps an unanswered request with its key, so a retry never removes twice. */
export function ContentRemovalControl({
  operatorId,
  initialKey,
  permalink = "/admin",
}: {
  readonly operatorId: string;
  readonly initialKey: string;
  readonly permalink?: string;
}) {
  const [state, formAction, pending] = useActionState(removeContentAction, INITIAL, permalink);
  const attempt =
    "attempt" in state && state.attempt?.kind === "removal" ? state.attempt : undefined;
  const draft: Readonly<Record<string, string>> =
    attempt === undefined
      ? state.status === "invalid"
        ? state.draft
        : {}
      : { ...attempt.request, idempotency_key: attempt.key };
  const key = draft.idempotency_key ?? initialKey;
  const locked = ["unconfirmed", "refused", "committed"].includes(state.status);

  return (
    <div className="admin-moderation-control">
      <AdminModerationResult state={state} />
      {state.status === "committed" && state.receipt.kind === "removal" ? (
        <RemovalReport result={state.receipt.result} />
      ) : null}
      <p id="admin-removal-effect">
        For a text that the law forbids, that exposes a private person, or that endangers somebody.
        It deletes the words of the object in the record, the search, held copies and stored files.
        The author’s private drafts lose the same words and keep the rest. Number, author, time,
        type and digest stay public with a notice that names only the ground.{" "}
        <strong>This cannot be undone.</strong> If you are not sure, hide the object instead.
      </p>
      <form action={formAction} className="admin-action-form col">
        <input type="hidden" name="expected_operator_id" value={operatorId} />
        <input type="hidden" name="idempotency_key" value={key} />
        <fieldset
          key={`${state.status}:${key}`}
          disabled={pending || locked}
          aria-describedby="admin-removal-effect"
        >
          <legend>Remove the text of one published object</legend>
          <label htmlFor="admin-removal-kind">Kind</label>
          <select
            id="admin-removal-kind"
            name="target_kind"
            required
            defaultValue={draft.target_kind ?? ""}
            className="admin-select"
          >
            <option value="" disabled>
              Choose the kind of the object
            </option>
            {CONTENT_REMOVAL_TARGETS.map(({ kind, label }) => (
              <option key={kind} value={kind}>
                {label}
              </option>
            ))}
          </select>
          <label htmlFor="admin-removal-target">Identifier</label>
          <input
            id="admin-removal-target"
            name="target_id"
            type="text"
            required
            maxLength={128}
            defaultValue={draft.target_id ?? ""}
            placeholder="P-4DSP/C-12"
            aria-describedby="admin-removal-target-help"
            className="admin-input"
          />
          <p id="admin-removal-target-help" className="quiet">
            Without a version all versions lose their text. For one version of a problem, claim or
            citation add it: <code>P-4DSP/C-12@2</code>. For one event of the record use its number:{" "}
            <code>P-4DSP/#17</code>.
          </p>
          <label htmlFor="admin-removal-category">Ground, shown in public</label>
          <select
            id="admin-removal-category"
            name="category"
            required
            defaultValue={draft.category ?? ""}
            className="admin-select"
          >
            <option value="" disabled>
              Choose one
            </option>
            <option value="legal">The law requires it</option>
            <option value="privacy">It exposes private information about a person</option>
            <option value="severe-safety">It endangers a person</option>
          </select>
          <label htmlFor="admin-removal-reason">Audit reason (10 to 1,000 characters)</label>
          <textarea
            id="admin-removal-reason"
            name="reason"
            required
            minLength={10}
            maxLength={1000}
            rows={3}
            defaultValue={draft.reason ?? ""}
            aria-describedby="admin-removal-reason-help"
            className="admin-input"
          />
          <p id="admin-removal-reason-help" className="quiet">
            Private, and kept for good. Do not repeat the text or name the person.
          </p>
          <label htmlFor="admin-removal-confirm">Type the identifier again to confirm</label>
          <input
            id="admin-removal-confirm"
            name="confirm_target_id"
            type="text"
            required
            maxLength={128}
            autoComplete="off"
            defaultValue=""
            className="admin-input"
          />
          <label htmlFor="admin-removal-understood">
            <input
              id="admin-removal-understood"
              name="confirmed_review"
              type="checkbox"
              value="yes"
              required
            />{" "}
            I reviewed this exact object. I know that nobody can bring its text back.
          </label>
          <button className="btn-action btn-primary" type="submit">
            Remove the text for good
          </button>
        </fieldset>
        {state.status === "unconfirmed" && attempt !== undefined ? (
          <>
            {Object.entries(attempt.request).map(([name, value]) => (
              <input key={name} type="hidden" name={name} value={value} />
            ))}
            <input type="hidden" name="confirmed_review" value="yes" />
            <button type="submit" className="btn-action" disabled={pending}>
              Ask again for the answer to this exact removal
            </button>
          </>
        ) : null}
        {pending ? <p role="status">Waiting for the Worker’s answer…</p> : null}
      </form>
    </div>
  );
}
