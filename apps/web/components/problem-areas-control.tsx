"use client";

import { SEED_AREAS } from "@asimposium/contracts";
import { useActionState } from "react";
import { type ProblemAreasActionState, setProblemAreas } from "@/app/console/problem-actions";

const INITIAL: ProblemAreasActionState = { status: "idle" };

/** Edits a private draft only. Saving changes what the sponsor has reviewed, so
 * the page reloads the draft and its publication digest. */
export function ProblemAreasControl({
  sponsorId,
  problemId,
  areas,
}: {
  readonly sponsorId: string;
  readonly problemId: string;
  readonly areas: readonly string[];
}) {
  const [state, action, pending] = useActionState(
    setProblemAreas.bind(null, sponsorId, problemId),
    INITIAL,
  );
  return (
    <section className="card" aria-labelledby="problem-areas-heading">
      <h2 id="problem-areas-heading">Areas</h2>
      {areas.length === 0 && (
        <p>
          <strong>This draft has no area.</strong> Readers find problems by area, so set at least
          one before you publish.
        </p>
      )}
      <form action={action} className="col gap-3">
        <label htmlFor="problem-areas">Areas, separated by commas</label>
        <input
          id="problem-areas"
          name="areas"
          defaultValue={state.status === "refused" ? state.typed : areas.join(", ")}
          placeholder="number-theory, combinatorics"
          autoCapitalize="none"
          spellCheck={false}
          aria-describedby="problem-areas-help"
          disabled={pending}
          required
        />
        <p className="quiet" id="problem-areas-help">
          Publication records the areas for good. For an area that is not listed, write{" "}
          <code>other-</code> and its name.
        </p>
        <details>
          <summary>Listed areas</summary>
          <ul>
            {SEED_AREAS.map((area) => (
              <li key={area.slug}>
                <code>{area.slug}</code>
              </li>
            ))}
          </ul>
        </details>
        <button className="btn" type="submit" disabled={pending}>
          {pending ? "Saving areas…" : "Save areas"}
        </button>
      </form>
      {state.status === "saved" && (
        <p role="status">Saved: {state.areas.join(", ")}. Review the draft again below.</p>
      )}
      {state.status === "refused" && <p role="alert">{state.message}</p>}
    </section>
  );
}
