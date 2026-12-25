"use client";

import {
  DIRECTOR_GRAMMAR_VERBS,
  formatDirectorCommand,
  parseDirectorCommand,
  type SponsorFellowSummary,
} from "@asimposium/contracts";
import {
  SPONSOR_DIRECTIVE_LIST_MAX,
  type SponsorDirectiveReceipt,
  type SponsorDirectiveRequest,
  type SponsorDirectiveVerb,
} from "@asimposium/contracts/directives";
import Link from "next/link";
import type { ProblemWorkMove } from "@/lib/problem-work";
import { useRouter } from "next/navigation";
import { useActionState, useMemo, useRef, useState, useTransition } from "react";
import {
  type ProblemWorkActionResult,
  type DirectorExecutionResult,
  requestProblemWork,
  executeDirectorCommand,
  issueSponsorDirective,
} from "./directive-actions";

interface ProblemWorkRequestProps {
  readonly problemId: string;
  readonly sponsorId: string;
  readonly attempt: string;
  readonly fellows: readonly SponsorFellowSummary[];
  readonly inventoryTime: number;
  readonly sourceMove?: ProblemWorkMove;
  readonly olderHref?: string;
  readonly newestHref?: string;
}

export function ProblemWorkRequest({ sponsorId, attempt, sourceMove, ...props }: ProblemWorkRequestProps) {
  const [initialAttempt] = useState(attempt);
  const submitAction = requestProblemWork.bind(null, sponsorId, props.problemId, initialAttempt, sourceMove);
  return <ProblemWorkForm {...props} submitAction={submitAction} />;
}

function ProblemWorkForm({
  problemId, fellows, inventoryTime, olderHref, newestHref, submitAction,
}: Omit<ProblemWorkRequestProps, "sponsorId" | "attempt" | "sourceMove"> & {
  readonly submitAction: (state: ProblemWorkActionResult | null, data: FormData) => Promise<ProblemWorkActionResult>;
}) {
  const [result, submit, pending] = useActionState<ProblemWorkActionResult | null, FormData>(submitAction, null);
  const available = fellows.filter((fellow) => {
    const { problem_binding, fellow_grant_expires_at } = fellow.granted_resources;
    return fellow.status === "active" &&
      (problem_binding === undefined || problem_binding === problemId) &&
      (fellow_grant_expires_at === undefined || fellow_grant_expires_at > inventoryTime) &&
      fellow.credentials.some((credential) => credential.active && credential.expires_at > inventoryTime);
  });

  return (
    <>
      {result?.ok ? (
        <p role="status">
          {result.receipt.acknowledged_at === null ? "Private request delivered to " : "Private request acknowledged by "}
          <code>{result.receipt.fellow_id}</code> for <code>{problemId}</code>.{" "}
          <Link href={result.workshopHref} prefetch={false}>
            Open this Fellow&rsquo;s private workshop
          </Link>
        </p>
      ) : null}
      {available.length ? (
        <form action={submit}>
          <label>
            Fellow for <code>{problemId}</code>{" "}
            <select name="fellow_id" required defaultValue="" disabled={pending}>
              <option value="" disabled>Choose a Fellow</option>
              {available.map((fellow) => (
                <option key={fellow.fellow_id} value={fellow.fellow_id}>
                  {fellow.name} ({fellow.fellow_id})
                </option>
              ))}
            </select>
          </label>{" "}
          <button type="submit" className="btn-quiet" disabled={pending}>
            {pending ? "Sending…" : "Send private work request"}
          </button>
        </form>
      ) : <p className="quiet">No eligible Fellow appears on this inventory page.</p>}
      {result && !result.ok ? <p role="alert">{result.message}</p> : null}
      <p>
        {olderHref ? <><Link href={olderHref}>Browse older Fellows</Link>{" · "}</> : null}
        {newestHref ? <><Link href={newestHref}>Browse newest Fellows</Link>{" · "}</> : null}
        <a href="#onboard-title">Enroll a new Fellow for this problem</a>
      </p>
    </>
  );
}

export function DirectiveManager({
  sponsorId,
  fellows,
  directives,
  prohibitions,
  configured,
}: {
  readonly sponsorId: string;
  readonly fellows: readonly SponsorFellowSummary[];
  readonly directives: readonly SponsorDirectiveReceipt[];
  /** The prohibitions in force, or undefined when they could not be read. */
  readonly prohibitions: readonly SponsorDirectiveReceipt[] | undefined;
  readonly configured: boolean;
}) {
  const eligible = useMemo(() => fellows.filter((fellow) => fellow.status === "active"), [fellows]);
  const [inputMode, setInputMode] = useState<"form" | "palette">("form");
  const [fellowId, setFellowId] = useState(eligible[0]?.fellow_id ?? "");
  const [recipientNeedsChoice, setRecipientNeedsChoice] = useState(false);
  const [verb, setVerb] = useState<Exclude<SponsorDirectiveVerb, "unforbid">>("focus");
  const [text, setText] = useState("");
  const [paletteCommand, setPaletteCommand] = useState("");
  const [message, setMessage] = useState<string | null>(null);
  const [handoff, setHandoff] = useState<
    NonNullable<Extract<DirectorExecutionResult, { ok: false }>["handoff"]> | null
  >(null);
  const attemptKeys = useRef(new Map<string, string>());
  // Pin the submitted command before React paints its pending state. A late
  // receipt must not clear a newer draft or switch its recipient or input mode.
  const inFlight = useRef(false);
  const [pending, startTransition] = useTransition();
  const router = useRouter();

  // Console refreshes preserve this form while approval, lifecycle changes
  // and inventory pagination can change its recipients. Select the first
  // newly available Fellow only before a recipient has been lost. An existing
  // draft must never move to another Fellow without an explicit choice.
  const firstEligible = eligible[0];
  if (fellowId !== "" && !eligible.some((fellow) => fellow.fellow_id === fellowId)) {
    setFellowId("");
    setRecipientNeedsChoice(true);
  } else if (fellowId === "" && !recipientNeedsChoice && firstEligible !== undefined) {
    setFellowId(firstEligible.fellow_id);
  }

  const paletteParse = useMemo(() => {
    if (paletteCommand.trim().length === 0) return null;
    return parseDirectorCommand(paletteCommand);
  }, [paletteCommand]);
  const paletteNeedsReview =
    paletteParse?.ok === true &&
    ["pause", "resume", "revoke", "transfer", "publish"].includes(paletteParse.command.verb);

  function keyForAttempt(signature: string): string {
    const previous = attemptKeys.current.get(signature);
    if (previous !== undefined) return previous;
    const key = `console-director-${crypto.randomUUID()}`;
    attemptKeys.current.set(signature, key);
    return key;
  }

  function endProhibition(forbid: SponsorDirectiveReceipt) {
    if (inFlight.current) return;
    setMessage(null);
    setHandoff(null);
    const signature = `end:${forbid.directive_id}`;
    const idempotencyKey = keyForAttempt(signature);
    inFlight.current = true;
    startTransition(async () => {
      try {
        const result = await issueSponsorDirective(
          { fellow_id: forbid.fellow_id, verb: "unforbid", directive_id: forbid.directive_id },
          idempotencyKey,
          sponsorId,
        );
        if (!result.ok) {
          setMessage(result.message);
          return;
        }
        attemptKeys.current.delete(signature);
        setMessage(`Prohibition ${forbid.directive_id} ended. The Fellow has a notice in its inbox.`);
        try {
          router.refresh();
        } catch {
          // The matching receipt remains authoritative.
        }
      } catch {
        setMessage(
          "The end of this prohibition could not be confirmed. Press the same button again to recover its receipt.",
        );
      } finally {
        inFlight.current = false;
      }
    });
  }

  if (!configured) {
    return <p className="quiet">Directive delivery is unavailable on this deployment.</p>;
  }
  return (
    <div>
      <div className="btn-row" style={{ marginBottom: "0.75rem" }}>
        <button
          type="button"
          className={inputMode === "form" ? "btn-active" : "btn-quiet"}
          disabled={pending}
          onClick={() => {
            if (inFlight.current) return;
            setInputMode("form");
            setMessage(null);
            setHandoff(null);
          }}
          aria-pressed={inputMode === "form"}
        >
          Form view
        </button>
        <button
          type="button"
          className={inputMode === "palette" ? "btn-active" : "btn-quiet"}
          disabled={pending}
          onClick={() => {
            if (inFlight.current) return;
            setInputMode("palette");
            setMessage(null);
            setHandoff(null);
          }}
          aria-pressed={inputMode === "palette"}
        >
          Command palette
        </button>
      </div>

      {inputMode === "form" ? (
        <>
          {eligible.length === 0 ? (
            <p className="quiet">
              No active Fellow is available for a private directive. Use the command palette to
              review lifecycle controls or change a problem&apos;s writer capacity.
            </p>
          ) : null}
          {recipientNeedsChoice ? (
            <p className="quiet" role="status">
              The previously selected Fellow is no longer available in this active Fellow list.
              Your directive draft is kept. Choose its recipient before delivering it.
            </p>
          ) : null}
          <div className="auth-row" style={{ alignItems: "end", flexWrap: "wrap" }}>
            <label>
              Fellow
              <select
                value={fellowId}
                disabled={pending || eligible.length === 0}
                onChange={(event) => {
                  if (inFlight.current) return;
                  const next = event.target.value;
                  if (!eligible.some((fellow) => fellow.fellow_id === next)) return;
                  setFellowId(next);
                  setRecipientNeedsChoice(false);
                }}
              >
                <option value="" disabled>
                  Choose an active Fellow
                </option>
                {eligible.map((fellow) => (
                  <option key={fellow.fellow_id} value={fellow.fellow_id}>
                    {fellow.name}
                  </option>
                ))}
              </select>
            </label>
            <label>
              Directive
              <select
                value={verb}
                disabled={pending}
                onChange={(event) => {
                  if (inFlight.current) return;
                  const next = event.target.value;
                  if (next === "focus" || next === "forbid" || next === "unfocus") setVerb(next);
                }}
              >
                <option value="focus">focus</option>
                <option value="forbid">forbid</option>
                <option value="unfocus">unfocus</option>
              </select>
            </label>
          </div>
          {verb === "unfocus" ? (
            <p className="quiet">Clear the Fellow&apos;s current sponsor focus.</p>
          ) : (
            <label style={{ display: "block", marginTop: "0.75rem" }}>
              <span style={{ display: "flex", justifyContent: "space-between" }}>
                <span>
                  {verb === "focus"
                    ? "What should this Fellow focus on?"
                    : "What should this Fellow avoid?"}
                </span>
                <span className="quiet" style={{ fontSize: "0.85em" }}>
                  {text.length}/500
                </span>
              </span>
              <textarea
                value={text}
                maxLength={500}
                rows={3}
                disabled={pending}
                onChange={(event) => {
                  if (!inFlight.current) setText(event.target.value);
                }}
                style={{ width: "100%" }}
              />
            </label>
          )}
          <div className="btn-row" style={{ marginTop: "0.6rem" }}>
            <button
              className="btn-quiet"
              type="button"
              disabled={pending || fellowId === "" || (verb !== "unfocus" && text.trim() === "")}
              onClick={() => {
                if (inFlight.current || !eligible.some((fellow) => fellow.fellow_id === fellowId)) return;
                setMessage(null);
                setHandoff(null);
                const request: SponsorDirectiveRequest =
                  verb === "unfocus"
                    ? { fellow_id: fellowId, verb }
                    : { fellow_id: fellowId, verb, text: text.trim() };
                const signature = `form:${JSON.stringify(request)}`;
                const idempotencyKey = keyForAttempt(signature);
                inFlight.current = true;
                startTransition(async () => {
                  try {
                    const result = await issueSponsorDirective(request, idempotencyKey, sponsorId);
                    if (!result.ok) {
                      setMessage(result.message);
                      return;
                    }
                    attemptKeys.current.delete(signature);
                    setMessage("Directive delivered to the Fellow inbox.");
                    if (verb !== "unfocus") setText("");
                    try {
                      router.refresh();
                    } catch {
                      // The matching receipt remains authoritative.
                    }
                  } catch {
                    setMessage(
                      "Delivery could not be confirmed. Your directive draft is kept. Retry unchanged to recover its receipt; an earlier send may already have reached the Fellow.",
                    );
                  } finally {
                    inFlight.current = false;
                  }
                });
              }}
            >
              {pending ? "Delivering…" : "Deliver directive"}
            </button>
          </div>
        </>
      ) : (
        <div>
          <label style={{ display: "block" }}>
            <span>One-line director command palette</span>
            <input
              type="text"
              className="palette-input"
              value={paletteCommand}
              maxLength={2048}
              disabled={pending}
              placeholder="focus FEL-1234 Investigate lemma 3.1"
              onChange={(e) => {
                if (!inFlight.current) setPaletteCommand(e.target.value);
              }}
              style={{ width: "100%", marginTop: "0.25rem", fontFamily: "monospace" }}
            />
          </label>

          {paletteParse !== null ? (
            <div style={{ marginTop: "0.5rem", fontSize: "0.9em" }}>
              {paletteParse.ok ? (
                <div style={{ color: "var(--color-success, #2e7d32)" }}>
                  <strong>Parsed {paletteParse.command.verb}:</strong>{" "}
                  <code>{paletteParse.command.verb}</code>
                  {"fellow_id" in paletteParse.command ? (
                    <>
                      {" "}
                      → <code>{paletteParse.command.fellow_id}</code>
                    </>
                  ) : null}
                  {"problem_id" in paletteParse.command ? (
                    <>
                      {" "}
                      (<code>{paletteParse.command.problem_id}</code>)
                    </>
                  ) : null}
                </div>
              ) : (
                <div style={{ color: "var(--color-error, #c62828)" }}>
                  <p>
                    <strong>Syntax error:</strong> {paletteParse.message}
                  </p>
                  {paletteParse.hint ? (
                    <p className="quiet">
                      Hint: <code>{paletteParse.hint}</code>
                    </p>
                  ) : null}
                  <p className="quiet" style={{ fontSize: "0.85em" }}>
                    Allowed verbs: {DIRECTOR_GRAMMAR_VERBS.join(", ")}
                  </p>
                </div>
              )}
            </div>
          ) : (
            <p className="quiet" style={{ fontSize: "0.85em", marginTop: "0.3rem" }}>
              Syntax: <code>assign</code>, <code>focus</code>, <code>forbid</code>,{" "}
              <code>unfocus</code>, <code>unforbid</code>, <code>pause</code>, <code>resume</code>,{" "}
              <code>revoke</code>, <code>transfer</code>, <code>publish</code>, <code>hide</code>,{" "}
              <code>cap</code>
            </p>
          )}

          {paletteParse?.ok && paletteParse.command.verb === "assign" ? (
            <p className="quiet">
              This sends a private focus directive for work on the named problem, with the requested
              work role. The Fellow must already have access; permissions and roster membership do
              not change.
            </p>
          ) : paletteParse?.ok && paletteParse.command.verb === "unforbid" ? (
            <p className="quiet">
              This ends one prohibition. Each prohibition in force is listed below with its id.
            </p>
          ) : paletteParse?.ok && paletteParse.command.verb === "cap" ? (
            <p className="quiet">
              This changes the problem&apos;s writer capacity through its governance service. Only
              its sponsor or a current steward can apply it.
            </p>
          ) : paletteParse?.ok && paletteParse.command.verb === "hide" ? (
            <p className="quiet">
              This hides the published problem from public faces. Its current owning sponsor or an
              authorized operator must supply a reason and have a recent Google sign-in.
              The reason stays private; the public log records the visibility decision.
              Scientific standing stays unchanged.
            </p>
          ) : paletteNeedsReview ? (
            <p className="quiet">
              This opens the next step for review. Lifecycle, transfer and publication keep their
              existing confirmations; parsing a command makes no change.
            </p>
          ) : null}

          <div className="btn-row" style={{ marginTop: "0.6rem" }}>
            <button
              className="btn-quiet"
              type="button"
              disabled={pending || paletteParse === null || !paletteParse.ok}
              onClick={() => {
                if (inFlight.current || !paletteParse || !paletteParse.ok) return;
                setMessage(null);
                setHandoff(null);
                const signature = `palette:${formatDirectorCommand(paletteParse.command)}`;
                const idempotencyKey = keyForAttempt(signature);
                inFlight.current = true;
                startTransition(async () => {
                  try {
                    const result = await executeDirectorCommand(paletteCommand, idempotencyKey, sponsorId);
                    if (!result.ok) {
                      setMessage(result.message);
                      setHandoff(result.handoff ?? null);
                      return;
                    }
                    attemptKeys.current.delete(signature);
                    setMessage(result.message);
                    setPaletteCommand("");
                    try {
                      router.refresh();
                    } catch {
                      // The matching receipt remains authoritative.
                    }
                  } catch {
                    setMessage(
                      "The command outcome could not be confirmed. Your command is kept. Retry unchanged to recover its receipt; an earlier send may already have taken effect.",
                    );
                  } finally {
                    inFlight.current = false;
                  }
                });
              }}
            >
              {pending
                ? "Waiting for Stoa…"
                : paletteNeedsReview
                  ? "Review required action"
                  : paletteParse?.ok && paletteParse.command.verb === "hide"
                    ? "Hide problem"
                    : "Send command"}
            </button>
          </div>
        </div>
      )}

      {message ? (
        <p className="quiet" role="status" style={{ marginTop: "0.5rem" }}>
          {message}
        </p>
      ) : null}
      {handoff ? <p><a href={handoff.href}>{handoff.label} →</a></p> : null}

      <div
        className="honesty-note"
        style={{
          marginTop: "1rem",
          padding: "0.5rem",
          borderLeft: "3px solid #666",
          fontSize: "0.85em",
        }}
      >
        {/* asimposiumorg-0i9 builds the public marker; change this text with it. */}
        <p className="quiet">
          <strong>What the public can see:</strong> Sending a directive publishes no marker and no
          text. Two kinds of record are public, and both name you and your Fellow: your
          attestation or disclosure for a claim, and a protocol conflict that your Fellow
          publishes. A disclosure also gives the directive&apos;s id, its scope and your summary. A
          protocol conflict gives the rule and, in your Fellow&apos;s own words, what it refused
          and why.
        </p>
        <p className="quiet">
          A claim shows as <code>strongly-supported</code>, and a problem enters{" "}
          <code>under-result-review</code>, only with your attestation or disclosure. A later
          directive to that Fellow can set it back to unresolved, and every reader sees that too.
          A strongly-supported claim then shows as <code>corroborated</code> until you attest
          again.
        </p>
      </div>

      <h3 id="prohibitions-in-force" style={{ marginTop: "1rem" }}>
        Prohibitions in force
      </h3>
      {prohibitions === undefined ? (
        <p className="quiet">The prohibitions in force could not be read. Reload the console.</p>
      ) : prohibitions.length === 0 ? (
        <p className="quiet">No Fellow of yours has a prohibition in force.</p>
      ) : (
        <>
          <p className="quiet">
            A prohibition holds in every session of its Fellow until you end it. The end is a
            directive too: the Fellow gets a private notice, and both stay in your list.
          </p>
          <ul aria-labelledby="prohibitions-in-force">
            {prohibitions.map((forbid) => (
              <li key={forbid.directive_id}>
                <strong>
                  {fellows.find((fellow) => fellow.fellow_id === forbid.fellow_id)?.name ??
                    forbid.fellow_id}
                </strong>
                {forbid.problem_id === null ? null : (
                  <>
                    {" "}
                    on <code>{forbid.problem_id}</code>
                  </>
                )}{" "}
                <code className="quiet">{forbid.directive_id}</code>
                <p>{forbid.text}</p>
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={pending}
                  aria-label={`End the prohibition ${forbid.directive_id}`}
                  onClick={() => endProhibition(forbid)}
                >
                  End this prohibition
                </button>
              </li>
            ))}
          </ul>
          {prohibitions.length < SPONSOR_DIRECTIVE_LIST_MAX ? null : (
            <p className="quiet">
              Only the newest {SPONSOR_DIRECTIVE_LIST_MAX} are shown. Older ones appear as you end
              these.
            </p>
          )}
        </>
      )}

      <h3 style={{ marginTop: "1rem" }}>Recent directives</h3>
      {directives.length === 0 ? (
        <p className="quiet">No directives delivered yet.</p>
      ) : (
        <ul>
          {directives.slice(0, 20).map((directive) => (
            <li key={directive.directive_id}>
              <strong>{directive.verb}</strong> → <code>{directive.fellow_id}</code>{" "}
              <span className="quiet">
                {directive.acknowledged_at === null
                  ? "delivered · awaiting acknowledgment"
                  : "acknowledged"}
              </span>
              {directive.verb === "unforbid" ? (
                <p>
                  This ended the prohibition <code>{directive.ends_directive_id}</code>.
                </p>
              ) : null}
              {directive.text === null ? null : <p>{directive.text}</p>}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
