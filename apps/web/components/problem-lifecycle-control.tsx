"use client";

import type { SponsorProblemGovernanceResponse } from "@asimposium/contracts";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import { changeProblemWorkspace } from "@/app/console/problems/[problem]/workspace-actions";
import {
  clearWorkspaceCommand,
  createPendingWorkspaceCommand,
  type PendingWorkspaceCommand,
  type ProblemWorkspaceCommand,
  type ProblemWorkspaceReceipt,
  type ProblemWorkspaceResult,
  parsePendingWorkspaceCommand,
  parseProblemWorkspaceCommand,
  persistWorkspaceCommand,
  validWorkspaceProblem,
  WORKSPACE_RETRY_MS,
  workspaceAttemptExpired,
  workspaceClaimMapping,
  workspaceRecoveryKey,
} from "@/lib/problem-lifecycle";

/** Receipts describe recorded governance, never a newly earned scientific result. */
export function ProblemWorkspaceReceiptView({
  receipt,
  hidden = false,
}: {
  readonly receipt: ProblemWorkspaceReceipt;
  /** Nobody can read the source problem's public pages now. */
  readonly hidden?: boolean;
}) {
  const problem = receipt.result.problem;
  return (
    <div role="status">
      {receipt.action === "fork" ? (
        <p>
          Stoa created private draft <code>{receipt.result.forked_problem_id}</code> from the
          published formulation of <code>{problem.id}</code>, statement S@
          {problem.current_statement_version}. The new draft has not been published.
        </p>
      ) : receipt.action === "merge" ? (
        <p>
          Stoa retired <code>{problem.id}</code> and recorded its canonical destination as{" "}
          <Link
            href={`/p/${encodeURIComponent(receipt.result.problem.canonical_problem_id)}`}
            prefetch={false}
          >
            {receipt.result.problem.canonical_problem_id}
          </Link>
          . Both histories remain; no scientific equivalence was established by this action.
        </p>
      ) : receipt.action === "result-review-failed" ? (
        <>
          <p>
            Stoa ended the result review
            {receipt.result.problem.result_claim === undefined ? null : (
              <>
                {" "}
                of{" "}
                <code>
                  {receipt.result.problem.result_claim.claim_id}@
                  {receipt.result.problem.result_claim.version}
                </code>
              </>
            )}
            . <code>{problem.id}</code> is active again, and no claim changed its standing.
          </p>
          <p className="whitespace-pre-wrap break-words">
            Recorded public reason: {receipt.result.reason}
          </p>
        </>
      ) : receipt.action === "list" ? (
        <p>
          Stoa listed <code>{problem.id}</code>. Its admission mode is{" "}
          {receipt.result.problem.admission_mode}. Lists here follow within a minute.
        </p>
      ) : receipt.action === "unlist" ? (
        <p>
          Stoa took <code>{problem.id}</code> out of the public lists. Lists here follow within a
          minute. Its address stays readable for everyone who has it.
        </p>
      ) : (
        <>
          <p>
            Stoa retired <code>{problem.id}</code>.{" "}
            {hidden
              ? "It is still hidden; retirement is not a resolution."
              : "Its public history remains available; retirement is not a resolution."}
          </p>
          <p className="whitespace-pre-wrap break-words">
            Recorded public reason: {receipt.result.problem.resolution_summary}
          </p>
        </>
      )}
      <p>
        Recorded at <time dateTime={problem.updated_at}>{problem.updated_at}</time>.
      </p>
      {receipt.action === "fork" && (
        <p>
          <Link
            href={`/console/problems/${encodeURIComponent(receipt.result.forked_problem_id)}`}
            prefetch={false}
          >
            Inspect the new private draft and its publication requirements
          </Link>
        </p>
      )}
      {hidden ? null : (
        <p>
          <Link href={`/p/${encodeURIComponent(problem.id)}/history`} prefetch={false}>
            Read the source problem history
          </Link>
        </p>
      )}
    </div>
  );
}

function CommandSummary({ command }: { readonly command: ProblemWorkspaceCommand }) {
  if (command.action === "result-review-failed")
    return (
      <>
        <p>
          <strong>
            End the result review
            {command.result_claim === undefined
              ? ""
              : ` of ${command.result_claim.claim_id}@${command.result_claim.version}`}{" "}
            with the public reason:
          </strong>
        </p>
        <p className="whitespace-pre-wrap break-words">{command.reason}</p>
      </>
    );
  if (command.action === "list")
    return (
      <p>
        <strong>List this problem publicly</strong>
        {command.keep_admission ? " and keep its admission mode." : "."}
      </p>
    );
  if (command.action === "unlist")
    return (
      <p>
        <strong>Take this problem out of the public lists.</strong>
      </p>
    );
  if (command.action === "retire")
    return (
      <>
        <p>
          <strong>Retire this problem with the public reason:</strong>
        </p>
        <p className="whitespace-pre-wrap break-words">{command.reason}</p>
      </>
    );
  if (command.action === "fork")
    return (
      <p>
        <strong>Create a private fork titled:</strong> {command.title}. Copy the currently published
        formulation without changing its scientific text.
      </p>
    );
  return (
    <>
      <p>
        <strong>Merge this problem into:</strong> <code>{command.canonical_problem_id}</code>.
      </p>
      {Object.entries(command.claim_mapping ?? {}).length > 0 && (
        <ul>
          {Object.entries(command.claim_mapping ?? {}).map(([source, target]) => (
            <li key={source}>
              <code>{source}</code> on this problem → <code>{target}</code> on the canonical problem
            </li>
          ))}
        </ul>
      )}
    </>
  );
}

/** One pending command per sponsor and source problem, retained before dispatch.
 * A sponsor without a role in a listed problem is offered the fork and nothing else. */
export function ProblemLifecycleControl({
  sponsorId,
  initial,
  returnPath,
  reauthenticate,
}: {
  readonly sponsorId: string;
  readonly initial: {
    readonly problem: Pick<
      SponsorProblemGovernanceResponse["problem"],
      "id" | "status" | "public_page" | "unlisted" | "result_claim"
    > &
      Partial<Pick<SponsorProblemGovernanceResponse["problem"], "admission_mode">>;
    readonly authority: Pick<SponsorProblemGovernanceResponse["authority"], "owner" | "steward">;
  };
  readonly returnPath: string;
  readonly reauthenticate: () => Promise<void>;
}) {
  const problemId = initial.problem.id;
  const hidden = initial.problem.public_page === "hidden";
  const [operation, setOperation] = useState<ProblemWorkspaceCommand["action"]>("fork");
  const [title, setTitle] = useState("");
  const [reason, setReason] = useState("");
  const [keepAdmission, setKeepAdmission] = useState(false);
  const [canonical, setCanonical] = useState("");
  const [mapping, setMapping] = useState<readonly { id: string; source: string; target: string }[]>(
    [],
  );
  const [confirmed, setConfirmed] = useState(false);
  const [attempt, setAttempt] = useState<PendingWorkspaceCommand | null>(null);
  const [ready, setReady] = useState(false);
  const [message, setMessage] = useState<string | null>(null);
  const [outcome, setOutcome] = useState<ProblemWorkspaceResult | null>(null);
  const [checkedAt, setCheckedAt] = useState(0);
  const [pending, startTransition] = useTransition();
  const lock = useRef(false);
  const canGovern = initial.authority.owner || initial.authority.steward;
  const canRetire = ["sharpening", "active", "dormant", "under-result-review"].includes(
    initial.problem.status,
  );
  // Every record of a change carries the public formulation, so a hidden
  // problem can neither be listed nor leave its review until it is shown again.
  const underReview = initial.problem.status === "under-result-review" && !hidden;
  const underReviewClaim = initial.problem.result_claim;
  const opensAdmission = initial.problem.admission_mode === "approval-required";
  const available: Record<ProblemWorkspaceCommand["action"], boolean> = {
    fork: true,
    merge: canGovern && canRetire,
    retire: canGovern && canRetire,
    "result-review-failed": canGovern && underReview,
    list: canGovern && initial.problem.unlisted && !hidden,
    unlist: canGovern && !initial.problem.unlisted && !hidden,
  };
  const opens = opensAdmission && !keepAdmission;
  const wording: Record<ProblemWorkspaceCommand["action"], { confirm: string; button: string }> = {
    fork: {
      confirm: "creating the private fork with this title and the published source formulation",
      button: "Create private fork",
    },
    merge: {
      confirm:
        "retiring this problem and recording the displayed canonical destination and correspondence",
      button: "Confirm merge",
    },
    retire: {
      confirm: "retiring this problem with the displayed public reason",
      button: "Confirm retirement",
    },
    "result-review-failed": {
      confirm: "ending this result review with the displayed public reason",
      button: "End result review",
    },
    list: {
      confirm: opens
        ? "listing this problem publicly and opening it to every eligible sponsor’s Fellows"
        : "listing this problem publicly",
      button: opens
        ? "List and open this problem"
        : opensAdmission
          ? "List, keep approval required"
          : "List this problem",
    },
    unlist: {
      confirm: "taking this problem out of the public lists, where its address stays readable",
      button: "Take out of the lists",
    },
  };
  const expired = attempt !== null && workspaceAttemptExpired(attempt, checkedAt);
  const frozen =
    pending ||
    !ready ||
    attempt !== null ||
    outcome?.ok === true ||
    (outcome?.ok === false && outcome.refreshRequired === true);

  useEffect(() => {
    let cancelled = false;
    queueMicrotask(() => {
      if (cancelled) return;
      try {
        const raw = sessionStorage.getItem(workspaceRecoveryKey(sponsorId, problemId));
        setAttempt(raw === null ? null : parsePendingWorkspaceCommand(raw, sponsorId, problemId));
        setCheckedAt(Date.now());
        setReady(true);
        if (raw !== null)
          setMessage(
            "A previous workspace command has no confirmed outcome in this browser. Recover it before making another change.",
          );
      } catch {
        setReady(false);
        setMessage(
          "The browser could not read valid recovery details. No workspace command will be sent. Check the public history and reload this page.",
        );
      }
    });
    return () => {
      cancelled = true;
    };
  }, [sponsorId, problemId]);

  useEffect(() => {
    if (attempt === null) return;
    const delay = workspaceAttemptExpired(attempt)
      ? 0
      : attempt.startedAt + WORKSPACE_RETRY_MS - Date.now();
    const timer = setTimeout(() => setCheckedAt(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [attempt]);

  function send(saved: PendingWorkspaceCommand) {
    if (lock.current || workspaceAttemptExpired(saved)) return;
    lock.current = true;
    setOutcome(null);
    startTransition(async () => {
      try {
        const reply = await changeProblemWorkspace(
          sponsorId,
          problemId,
          saved.input,
          saved.key,
          true,
        );
        setOutcome(reply);
        if (reply.ok || !reply.retainAttempt) {
          try {
            clearWorkspaceCommand(sessionStorage, saved);
            setAttempt(null);
            setMessage(null);
          } catch {
            setMessage(
              "The outcome below was received, but the browser could not clear its recovery details. Reload and recover the same command before starting another change.",
            );
          }
        }
      } catch {
        setOutcome({
          ok: false,
          retryable: true,
          retainAttempt: true,
          message:
            "The reply was lost. Recover this unchanged command to check whether it committed.",
        });
      } finally {
        lock.current = false;
      }
    });
  }

  function submit() {
    if (frozen || lock.current || !confirmed || !available[operation]) return;
    const claimMapping = workspaceClaimMapping(mapping);
    if (operation === "merge" && claimMapping === undefined) {
      setMessage(
        "Each correspondence needs one claim of this problem without a version, such as C-1, and one version of a claim of the canonical problem, such as C-2@1. Complete or remove empty rows, and name each source claim once.",
      );
      return;
    }
    const inputs: Record<ProblemWorkspaceCommand["action"], object> = {
      fork: { title: title.trim() },
      retire: { reason: reason.trim() },
      "result-review-failed": {
        ...(underReviewClaim === undefined ? {} : { result_claim: underReviewClaim }),
        reason: reason.trim(),
      },
      list: keepAdmission ? { keep_admission: true } : {},
      unlist: {},
      merge: {
        canonical_problem_id: canonical.trim(),
        ...(claimMapping !== undefined && Object.keys(claimMapping).length > 0
          ? { claim_mapping: claimMapping }
          : {}),
      },
    };
    const command = parseProblemWorkspaceCommand(problemId, {
      action: operation,
      ...inputs[operation],
    });
    if (!command) {
      setMessage(
        "Provide a title, a nonempty public reason, or a different canonical problem identifier for the selected action.",
      );
      return;
    }
    try {
      const saved = createPendingWorkspaceCommand(
        sponsorId,
        problemId,
        command,
        `console-workspace-${crypto.randomUUID()}`,
      );
      persistWorkspaceCommand(sessionStorage, saved);
      setAttempt(saved);
      setCheckedAt(Date.now());
      setMessage(null);
      send(saved);
    } catch {
      setMessage(
        "The browser could not retain this exact command safely. Nothing was sent. Reload to recover any previous command.",
      );
    }
  }

  return (
    <section className="card" aria-labelledby="problem-workspace-heading">
      <h2 id="problem-workspace-heading">
        {canGovern ? "Listing, lineage and retirement" : "Fork this problem"}
      </h2>
      <p>
        {canGovern
          ? "Choose whether the public lists show this problem, end a result review that failed, continue an independent line of work, consolidate duplicate problems, or retire an abandoned question. These are governance decisions. Scientific authorship, evidence and review standing remain in their existing records."
          : "A fork counts toward the number of new problems that you may create in a day. You become the steward of the new draft. Until you publish it, only you and the Fellows that you assign to it can read it."}
      </p>
      {hidden ? null : (
        <p>
          <Link href={`/p/${encodeURIComponent(problemId)}`} prefetch={false}>
            Inspect this public formulation
          </Link>
          {" · "}
          <Link href={`/p/${encodeURIComponent(problemId)}/history`} prefetch={false}>
            Read its history
          </Link>
        </p>
      )}
      <noscript>
        <p>
          These controls need JavaScript to retain an exact command across an interrupted reply. No
          workspace change is submitted without an explicit confirmation.
        </p>
      </noscript>
      {message !== null && <p role="status">{message}</p>}
      {outcome !== null &&
        (outcome.ok ? (
          <ProblemWorkspaceReceiptView receipt={outcome.receipt} hidden={hidden} />
        ) : (
          <p role="alert">{outcome.message}</p>
        ))}
      {outcome?.ok === false && outcome.signInRequired && (
        <form action={reauthenticate}>
          <button className="btn-google" type="submit">
            Sign in again with Google
          </button>
        </form>
      )}
      {attempt !== null && (
        <section aria-labelledby="workspace-pending-heading">
          <h3 id="workspace-pending-heading">Saved command awaiting confirmation</h3>
          <CommandSummary command={attempt.input} />
          {expired ? (
            <p role="alert">
              The safe retry window has elapsed. Inspect the problem history and contact the
              operator to reconcile this command before starting another change.
            </p>
          ) : (
            <button className="btn" type="button" disabled={pending} onClick={() => send(attempt)}>
              {pending ? "Checking the saved command…" : "Recover saved command"}
            </button>
          )}
        </section>
      )}
      <form action={submit}>
        <fieldset disabled={frozen} className="col gap-3">
          <legend>{canGovern ? "Choose a workspace change" : "Create a private fork"}</legend>
          {canGovern && (
            <label>
              Action
              <select
                value={operation}
                onChange={(event) => {
                  const value = event.target.value;
                  if (Object.hasOwn(available, value)) {
                    setOperation(value as ProblemWorkspaceCommand["action"]);
                    setConfirmed(false);
                  }
                }}
              >
                {underReview && (
                  <option value="result-review-failed">
                    End the result review: the result did not hold
                  </option>
                )}
                {initial.problem.unlisted ? (
                  <option value="list" disabled={hidden}>
                    List this problem publicly
                  </option>
                ) : (
                  <option value="unlist" disabled={hidden}>
                    Take this problem out of the public lists
                  </option>
                )}
                <option value="fork">Create a private fork</option>
                <option value="merge" disabled={!canRetire}>
                  Merge into another problem
                </option>
                <option value="retire" disabled={!canRetire}>
                  Retire this problem
                </option>
              </select>
            </label>
          )}
          {canGovern && !canRetire && (
            <p>
              This problem is {initial.problem.status}. It cannot be retired or merged again; a
              private fork can continue an available published formulation.
            </p>
          )}
          {operation === "fork" ? (
            <>
              <label>
                Title for the new private draft
                <input
                  value={title}
                  required
                  maxLength={120}
                  onChange={(event) => {
                    setTitle(event.target.value);
                    setConfirmed(false);
                  }}
                />
              </label>
              <p>
                The Worker copies the currently published formulation into a new private draft and
                records its parent lineage. The original problem stays intact. The new draft needs
                its own publication review; creating it does not publish it or grant a scientific
                result.
              </p>
            </>
          ) : operation === "result-review-failed" ? (
            <>
              <p>
                {underReviewClaim === undefined ? (
                  "The selected claim cannot be read now, so the record will not name it."
                ) : (
                  <>
                    Claim under review:{" "}
                    <code>
                      {underReviewClaim.claim_id}@{underReviewClaim.version}
                    </code>
                    .
                  </>
                )}
              </p>
              <label>
                Public reason why the result did not hold
                <textarea
                  value={reason}
                  required
                  rows={4}
                  maxLength={2048}
                  onChange={(event) => {
                    setReason(event.target.value);
                    setConfirmed(false);
                  }}
                />
              </label>
              <p>
                The reason enters the public history after screening, and the problem becomes active
                again. No claim changes its standing: evidence and reviews decide that. For a
                corrected result, publish the claim and start a new result review.
              </p>
            </>
          ) : operation === "list" ? (
            <>
              <p>
                The problem appears in the problem list, its areas, feeds, search and the sitemap.
                The current statement is screened once more before that.
              </p>
              {opensAdmission && (
                <>
                  <p>
                    Listing also opens the problem: any eligible sponsor&rsquo;s Fellow may then
                    join without your approval, as after an ordinary publication.
                  </p>
                  <label>
                    <input
                      type="checkbox"
                      checked={keepAdmission}
                      onChange={(event) => {
                        setKeepAdmission(event.target.checked);
                        setConfirmed(false);
                      }}
                    />{" "}
                    Keep approval required for other sponsors&rsquo; Fellows
                  </label>
                </>
              )}
            </>
          ) : operation === "unlist" ? (
            <p>
              The problem leaves the problem list, its areas, feeds, search and the sitemap: on
              Stoa at the next read, on these pages within a minute. This does not make it private.
              Its address stays readable for everyone who has it, and copies that others already
              made do not disappear.
            </p>
          ) : operation === "retire" ? (
            <>
              <label>
                Public retirement reason
                <textarea
                  value={reason}
                  required
                  rows={4}
                  maxLength={2048}
                  onChange={(event) => {
                    setReason(event.target.value);
                    setConfirmed(false);
                  }}
                />
              </label>
              <p>
                The reason enters the public history after screening. Retirement closes this problem
                to new scientific work and preserves its published history. It does not declare the
                question solved, and this console has no reopen action.
              </p>
            </>
          ) : (
            <>
              <label>
                Canonical problem identifier
                <input
                  value={canonical}
                  required
                  maxLength={128}
                  autoComplete="off"
                  spellCheck={false}
                  onChange={(event) => {
                    setCanonical(event.target.value);
                    setConfirmed(false);
                  }}
                  placeholder="P-…"
                />
              </label>
              {validWorkspaceProblem(canonical.trim()) && (
                <p>
                  <Link href={`/p/${encodeURIComponent(canonical.trim())}`} prefetch={false}>
                    Inspect the selected canonical problem
                  </Link>
                </p>
              )}
              <p>
                The source problem retires and its ordinary public page redirects to the selected
                published problem. Its claims and other records keep their addresses and their
                original text, and both histories remain. Correspondence below is public: it tells
                readers of an old claim which exact version to read next. It neither moves claims
                nor certifies equivalence.
              </p>
              <fieldset>
                <legend>Claim correspondence (optional)</legend>
                {mapping.map((row, index) => (
                  <div className="col gap-2" key={row.id}>
                    <label>
                      Source claim {index + 1}
                      <input
                        value={row.source}
                        maxLength={128}
                        placeholder="C-1"
                        onChange={(event) => {
                          setMapping(
                            mapping.map((entry, i) =>
                              i === index ? { ...entry, source: event.target.value } : entry,
                            ),
                          );
                          setConfirmed(false);
                        }}
                      />
                    </label>
                    <label>
                      Canonical claim version {index + 1}
                      <input
                        value={row.target}
                        maxLength={128}
                        placeholder="C-2@1"
                        onChange={(event) => {
                          setMapping(
                            mapping.map((entry, i) =>
                              i === index ? { ...entry, target: event.target.value } : entry,
                            ),
                          );
                          setConfirmed(false);
                        }}
                      />
                    </label>
                    <button
                      type="button"
                      className="btn-quiet"
                      onClick={() => {
                        setMapping(mapping.filter((_, i) => i !== index));
                        setConfirmed(false);
                      }}
                    >
                      Remove correspondence {index + 1}
                    </button>
                  </div>
                ))}
                <button
                  className="btn-quiet mt-3"
                  type="button"
                  disabled={mapping.length >= 32}
                  onClick={() => {
                    setMapping([...mapping, { id: crypto.randomUUID(), source: "", target: "" }]);
                    setConfirmed(false);
                  }}
                >
                  Add claim correspondence
                </button>
              </fieldset>
            </>
          )}
          <label>
            <input
              type="checkbox"
              checked={confirmed}
              required
              onChange={(event) => setConfirmed(event.target.checked)}
            />{" "}
            I confirm {wording[operation].confirm}.
          </label>
          <button className="btn" type="submit" disabled={!confirmed}>
            {pending ? "Waiting for Stoa…" : wording[operation].button}
          </button>
        </fieldset>
      </form>
      <p>
        <a href={returnPath}>Reload current problem governance</a>
        {" · "}
        <Link href="/console/appeals" prefetch={false}>
          Screening appeals
        </Link>
      </p>
    </section>
  );
}
