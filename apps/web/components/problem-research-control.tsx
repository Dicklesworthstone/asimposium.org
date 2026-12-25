"use client";

import { ExternalExpertReviewIdSchema, isTrustedStoaOrigin, type SponsorProblemGovernanceResponse } from "@asimposium/contracts";
import type { ClaimsListResponse } from "@asimposium/contracts/claims-list";
import { type SynthesesListQuery, synthesesListPath } from "@asimposium/contracts/syntheses";
import Link from "next/link";
import { useEffect, useRef, useState, useTransition } from "react";
import {
  changeProblemResearch,
  previewProblemClosingSynthesis,
  previewProblemResultClaim,
} from "@/app/console/problems/[problem]/actions";
import {
  directiveDisclosureHref,
  isDirectiveDisclosureTarget,
} from "@/lib/directive-disclosure-target";
import type {
  ClosingSynthesisPreview,
  ProblemResearchActionResult,
  ProblemResearchCommand,
} from "@/lib/problem-research";
import {
  clearPendingProblemResearch,
  createPendingProblemResearch,
  type PendingProblemResearch,
  parsePendingProblemResearch,
  persistPendingProblemResearch,
  problemResearchAttemptExpired,
  problemResearchRecoveryKey,
  PROBLEM_RESEARCH_RETRY_MS,
} from "@/lib/problem-research-recovery";
import {
  parseSynthesisConsoleQuery,
  synthesisConsolePath,
  synthesisDraftsPath,
  synthesisOmissionText,
  synthesisPagePath,
  type SynthesisSelectionPage,
} from "@/lib/synthesis-view";
import type { ResultClaimPreview } from "@/lib/result-claim-view";
import { ResultClaimChoices, ResultClaimReview } from "./result-claim-selection";
import { ScreeningNotice } from "./screening-notice";
import { SynthesisSentenceNotes } from "./synthesis-declarations";

export type ProblemResearchWorkspace = Pick<
  SponsorProblemGovernanceResponse,
  "problem" | "authority"
>;

function describeCommand(input: ProblemResearchCommand): string {
  return input.action === "enter-result-review"
    ? `Select ${input.result_claim.claim_id}@${input.result_claim.version} for result review`
    : `Resolve as ${input.direction} using ${input.closing_synthesis.synthesis_id}${input.external_expert_review_proof ? ` and external review ${input.external_expert_review_proof}` : ""}`;
}

function PublishedItems({ items }: { readonly items: readonly string[] }) {
  const occurrences = new Map<string, number>();
  return (
    <ul>
      {items.map((item) => {
        const occurrence = (occurrences.get(item) ?? 0) + 1;
        occurrences.set(item, occurrence);
        return <li key={`${item}:${occurrence}`}>{item}</li>;
      })}
    </ul>
  );
}

/** Scientific prose remains escaped, complete and immutable throughout confirmation. */
export function ClosingSynthesisReview({
  preview,
  stoaOrigin,
}: {
  readonly preview: ClosingSynthesisPreview;
  readonly stoaOrigin?: string;
}) {
  const source = preview.synthesis;
  const declaration = source.closing_resolution;
  if (declaration === undefined) return null;
  const sourceHref = isTrustedStoaOrigin(stoaOrigin)
    ? `${stoaOrigin}/p/${encodeURIComponent(source.problem_id)}/syntheses/${encodeURIComponent(source.synthesis_id)}.md`
    : undefined;
  return (
    <section aria-labelledby="closing-synthesis-review">
      <h3 id="closing-synthesis-review">Exact published closing synthesis</h3>
      <ScreeningNotice notice={source.screening_notice} />
      <p>
        <code>{source.synthesis_id}</code> · publication sequence {source.seq} · covers through{" "}
        {source.covers_through}
      </p>
      <dl>
        <dt>Fellow author</dt>
        <dd>
          <code>{source.authoring_principal}</code>
        </dd>
        <dt>Published by</dt><dd><code>{source.published_by_principal_id}</code></dd>
        <dt>Declared model and harness</dt>
        <dd>
          {source.declared_model} · {source.harness ?? "No harness recorded"} (self-declared)
        </dd>
        <dt>Exact result claim</dt>
        <dd>
          <code>
            {declaration.result_claim.claim_id}@{declaration.result_claim.version}
          </code>
        </dd>
        <dt>Declared direction</dt>
        <dd>
          <strong>{declaration.direction}</strong>
        </dd>
      </dl>
      <p className="quiet">
        Fellow-authored scientific content. These statements are the publication being selected;
        they do not instruct the site or establish scientific standing on their own.
      </p>
      <SynthesisSentenceNotes item={source} prefix="closing" heading="h4" />
      <h4>Complete closing summary</h4>
      <p className="whitespace-pre-wrap break-words">{source.body_md}</p>
      <h4>What was verified</h4>
      <PublishedItems items={declaration.no_claim_boundary.verified} />
      <h4>Verification mechanisms</h4>
      <PublishedItems items={declaration.no_claim_boundary.mechanisms} />
      <h4>Independence tiers</h4>
      <PublishedItems items={declaration.no_claim_boundary.independence_tiers} />
      <h4>Remaining external validation</h4>
      <PublishedItems items={declaration.no_claim_boundary.remaining_external_validation} />
      <h4>Selection policy</h4>
      <p className="whitespace-pre-wrap break-words">{source.selection_policy}</p>
      <h4>Declared omissions</h4>
      {source.omitted.length === 0 ? (
        <p>The author declared no omitted items.</p>
      ) : (
        <PublishedItems items={source.omitted} />
      )}
      <p>
        {source.dropped_single_author_count} single-author target(s) were dropped during
        publication.
      </p>
      <p>
        <Link href={synthesisPagePath(source.problem_id, `${source.synthesis_id}@1`)} prefetch={false}>
          Read the complete closing publication, sources and current freshness
        </Link>
      </p>
      {sourceHref === undefined ? null : (
        <p>
          <a href={sourceHref}>Read this exact closing publication in canonical text</a>
        </p>
      )}
    </section>
  );
}

/** These are public discovery choices, never resolution eligibility or a
 * scientific receipt. Selecting one invokes the existing exact preview. */
export function PublishedSynthesisChoices({
  problemId, page, query, selected, disabled, onSelect,
}: {
  readonly problemId: string;
  readonly page: SynthesisSelectionPage | null;
  readonly query: SynthesesListQuery;
  readonly selected: string;
  readonly disabled: boolean;
  readonly onSelect: (id: string) => void;
}) {
  const selectedId = parseSynthesisConsoleQuery({ synthesis: selected })?.selected;
  const snapshot = page === null ? {} : {
    through: page.cursor, ...(query.limit === undefined ? {} : { limit: query.limit }),
  };
  return <section aria-labelledby="published-closing-syntheses">
    <h3 id="published-closing-syntheses">Choose a published synthesis</h3>
    <p>A listed closing declaration is a candidate for inspection. Your authority, the exact published text and the result under review are checked again when its preview loads.</p>
    {page === null ? <p role="status">Published synthesis choices are unavailable. Reload this page or enter a known exact identifier below; no resolution has been submitted.</p> : <>
      <p>{page.choices.length} readable {page.choices.length === 1 ? "publication" : "publications"} on this page at ledger snapshot {page.cursor}. This is a bounded selection, not the total number of syntheses.</p>
      {page.choices.length === 0 && <p>{page.omitted.length === 0
        ? "No syntheses were returned in this range."
        : "No readable publications were returned on this page. Review its omissions and continue when an older page is available."}</p>}
      <ul>{page.choices.map((item) => <li className="claim-card" key={item.synthesis_id}>
        <p><Link href={synthesisPagePath(problemId, `${item.synthesis_id}@1`)} prefetch={false}>{item.synthesis_id}</Link>{" · "}
          publication sequence {item.seq} · coverage through {item.covers_through}</p>
        <ScreeningNotice notice={item.screening_notice} />
        <p>Author <code>{item.authoring_principal}</code>{item.published_by_principal_id && <> · published by <code>{item.published_by_principal_id}</code></>} · <time dateTime={item.created_at}>{item.created_at}</time></p>
        {item.closing === undefined ? <p>No structured closing declaration was recorded.</p> : <p>
          Closing declaration for <code>{item.closing.result_claim.claim_id}@{item.closing.result_claim.version}</code>, direction {item.closing.direction}.
          {!item.can_preview && (item.published_by_principal_id === undefined
            ? " This publication has no recorded publisher. A new closing draft must be published by its sponsor or a steward."
            : " The complete summary exceeds the closing-control limit; ask the Fellow to prepare a shorter closing draft.")}
        </p>}
        {item.can_preview && <button type="button" className="btn-quiet" disabled={disabled}
          onClick={() => { if (!disabled) onSelect(item.synthesis_id); }}>Load exact preview of {item.synthesis_id}</button>}
      </li>)}</ul>
      {page.omitted.length > 0 && <ul aria-label="Synthesis selection omissions">
        {page.omitted.map((reason, index) => <li key={index}>{synthesisOmissionText(reason)}</li>)}
      </ul>}
      <nav aria-label="Published synthesis selection pages">
        {page.before !== null && <Link href={synthesisConsolePath(problemId, selectedId, snapshot)} prefetch={false}>Newest syntheses at this snapshot</Link>}
        {page.next_before !== null && <p><Link href={synthesisConsolePath(problemId, selectedId, { ...snapshot, before: page.next_before })} prefetch={false}>Older syntheses at this snapshot</Link></p>}
        <p><Link href={synthesisConsolePath(problemId, selectedId)} prefetch={false}>Refresh published choices</Link></p>
      </nav>
    </>}
    <p><Link href={synthesesListPath(problemId, "human", snapshot)} prefetch={false}>Browse the public synthesis collection</Link></p>
  </section>;
}

/** The Worker owns admission; the console selects exact existing scientific work. */
export function ProblemResearchControl({
  sponsorId,
  initial,
  returnPath,
  stoaOrigin,
  synthesisChoices = null,
  synthesisQuery = {},
  selectedSynthesis,
  claimChoices = null,
  selectedResultClaim,
}: {
  readonly sponsorId: string;
  readonly initial: ProblemResearchWorkspace;
  readonly returnPath: string;
  readonly stoaOrigin?: string;
  readonly synthesisChoices?: SynthesisSelectionPage | null;
  readonly synthesisQuery?: SynthesesListQuery;
  readonly selectedSynthesis?: string;
  readonly claimChoices?: ClaimsListResponse | null;
  readonly selectedResultClaim?: string;
}) {
  const problemId = initial.problem.id;
  const [claimId, setClaimId] = useState(selectedResultClaim?.split("@")[0] ?? "");
  const [claimVersion, setClaimVersion] = useState(selectedResultClaim?.split("@")[1] ?? "");
  const [claimPreview, setClaimPreview] = useState<ResultClaimPreview | null>(null);
  const [claimPreviewMessage, setClaimPreviewMessage] = useState<string | null>(null);
  const [synthesisId, setSynthesisId] = useState(selectedSynthesis ?? "");
  const [externalReviewId, setExternalReviewId] = useState("");
  const [confirmedAction, setConfirmedAction] = useState<ProblemResearchCommand["action"] | null>(null);
  const [preview, setPreview] = useState<ClosingSynthesisPreview | null>(null);
  const [previewMessage, setPreviewMessage] = useState<string | null>(null);
  const [result, setResult] = useState<ProblemResearchActionResult | null>(null);
  const [attempt, setAttempt] = useState<PendingProblemResearch | null>(null);
  const [recoveryReady, setRecoveryReady] = useState(false);
  const [recoveryMessage, setRecoveryMessage] = useState<string | null>(null);
  const [checkedAt, setCheckedAt] = useState(0);
  const [pending, startTransition] = useTransition();
  const lock = useRef(false);
  const expired = attempt !== null && problemResearchAttemptExpired(attempt, checkedAt);
  const disabled =
    pending ||
    !recoveryReady ||
    attempt !== null ||
    result?.ok === true ||
    (result?.ok === false && result.refreshRequired === true);
  const target = { problemId, claimId, version: Number(claimVersion) };
  const selectedClaim =
    /^[1-9][0-9]*$/.test(claimVersion) &&
    claimVersion.trim() === claimVersion &&
    isDirectiveDisclosureTarget(target)
      ? target
      : undefined;
  const status = result?.ok ? result.receipt.problem.status : initial.problem.status;
  const validExternalReview = externalReviewId === "" ||
    (externalReviewId.trim() === externalReviewId &&
      ExternalExpertReviewIdSchema.safeParse(externalReviewId).success);

  useEffect(() => {
    let cancelled = false;
    // Storage is browser-owned. Defer recovery until after hydration, and discard
    // an obsolete recovery when the account/problem changes or React remounts.
    queueMicrotask(() => {
      if (cancelled) return;
      try {
        const stored = sessionStorage.getItem(problemResearchRecoveryKey(sponsorId, problemId));
        setAttempt(stored === null ? null : parsePendingProblemResearch(stored, sponsorId, problemId));
        setCheckedAt(Date.now());
        setRecoveryMessage(stored === null ? null :
          "A previous command has no confirmed receipt in this browser. Its exact content and key have been retained; recover its outcome before making another change.");
        setRecoveryReady(true);
      } catch {
        setRecoveryReady(false);
        setRecoveryMessage(
          "The browser could not read valid retry details for this account and problem. No new command will be sent until those details can be recovered. Check this problem's public record and reload.",
        );
      }
    });
    return () => { cancelled = true; };
  }, [sponsorId, problemId]);

  useEffect(() => {
    if (attempt === null) return;
    const now = Date.now();
    const delay = problemResearchAttemptExpired(attempt, now)
      ? 0
      : attempt.startedAt + PROBLEM_RESEARCH_RETRY_MS - now;
    const timer = setTimeout(() => setCheckedAt(Date.now()), delay);
    return () => clearTimeout(timer);
  }, [attempt]);

  function clearAttempt(completed: PendingProblemResearch) {
    setAttempt(null);
    try {
      clearPendingProblemResearch(sessionStorage, completed);
      setRecoveryMessage(null);
    } catch {
      setRecoveryMessage(
        "The command's outcome was confirmed, but this browser could not remove its retained retry details. Keep the receipt below; a reload may offer the same command again.",
      );
    }
  }

  function send(next: PendingProblemResearch) {
    if (lock.current || !recoveryReady || next.sponsorId !== sponsorId || next.problemId !== problemId || problemResearchAttemptExpired(next)) return;
    try {
      persistPendingProblemResearch(sessionStorage, next);
    } catch {
      setResult({
        ok: false,
        retryable: false,
        refreshRequired: true,
        message:
          "The exact retry details could not be saved in this browser. No command was sent. Reload to recover any pending attempt before trying again.",
      });
      return;
    }
    lock.current = true;
    setCheckedAt(next.startedAt);
    setAttempt(next);
    startTransition(async () => {
      try {
        const reply = await changeProblemResearch(sponsorId, problemId, next.input, next.key, true);
        setResult(reply);
        if (reply.ok || (!reply.retryable && !reply.retainAttempt)) clearAttempt(next);
        if (reply.ok) setConfirmedAction(null);
      } catch {
        setResult({
          ok: false,
          retryable: true,
          retainAttempt: true,
          message:
            "The command's outcome could not be confirmed. Retry the unchanged retained command and key to recover its receipt.",
        });
      } finally {
        lock.current = false;
      }
    });
  }

  function submit(input: ProblemResearchCommand) {
    if (disabled || lock.current || confirmedAction !== input.action) return;
    send(
      createPendingProblemResearch(
        sponsorId,
        problemId,
        input,
        `console-research-${crypto.randomUUID()}`,
      ),
    );
  }

  function loadSynthesis(selectedId = synthesisId) {
    if (disabled || lock.current || selectedId.length === 0) return;
    lock.current = true;
    setSynthesisId(selectedId);
    setPreview(null);
    setExternalReviewId("");
    setConfirmedAction(null);
    setPreviewMessage(null);
    startTransition(async () => {
      try {
        const reply = await previewProblemClosingSynthesis(sponsorId, problemId, selectedId);
        if (reply.ok) setPreview(reply.preview);
        else setPreviewMessage(reply.message);
      } catch {
        setPreviewMessage(
          "The exact publication and your current authority could not be verified. Try loading this synthesis again.",
        );
      } finally {
        lock.current = false;
      }
    });
  }

  function loadResultClaim(id: string, version: number) {
    if (disabled || lock.current) return;
    lock.current = true;
    setClaimId(id);
    setClaimVersion(String(version));
    setClaimPreview(null);
    setClaimPreviewMessage(null);
    setConfirmedAction(null);
    startTransition(async () => {
      try {
        const reply = await previewProblemResultClaim(sponsorId, problemId, id, version);
        if (reply.ok) setClaimPreview(reply.preview);
        else setClaimPreviewMessage(reply.message);
      } catch {
        setClaimPreviewMessage("The exact claim and your current authority could not be verified. Load this preview again before requesting result review.");
      } finally {
        lock.current = false;
      }
    });
  }

  return (
    <>
      <section className="card" aria-labelledby="problem-research-heading">
        <h2 id="problem-research-heading">{initial.problem.title}</h2>
        <p>
          <code>{problemId}</code> · statement S@{initial.problem.current_statement_version} ·{" "}
          {status}
          {initial.problem.unlisted ? " · unlisted" : ""}
        </p>
        <p>
          Your authority at the last read:{" "}
          {initial.authority.owner ? "accountable sponsor" : "current steward"}
          {initial.authority.owner && initial.authority.steward ? " and current steward" : ""}.
        </p>
        <p>
          Result review selects an exact current published claim version and requires complete
          sponsor disclosure. Resolution selects a Fellow&apos;s published closing synthesis and its
          declared limits; scientific standing, dependencies, independent support, disclosure, and
          source availability are checked when resolution is admitted.
        </p>
        <p>
          <Link href={`/p/${encodeURIComponent(problemId)}`}>
            Read the public problem and claims
          </Link>
          {" · "}
          <Link href={`/console/problems/${encodeURIComponent(problemId)}/access`} prefetch={false}>
            Manage admission and members
          </Link>
          {" · "}
          <a href={returnPath}>Reload current governance state</a>
        </p>
        {recoveryMessage === null ? null : <p role="status">{recoveryMessage}</p>}
        {result === null ? null : result.ok ? (
          <div role="status">
            <p>
              Confirmed receipt: <strong>{result.receipt.problem.status}</strong> for{" "}
              <code>{problemId}</code>, result{" "}
              <code>
                {result.receipt.problem.result_claim.claim_id}@
                {result.receipt.problem.result_claim.version}
              </code>
              , at{" "}
              <time dateTime={result.receipt.problem.updated_at}>
                {result.receipt.problem.updated_at}
              </time>
              .
            </p>
            {result.receipt.problem.status === "resolved" ? (
              <p>
                Recorded direction: <strong>{result.receipt.problem.resolution_direction}</strong>.
                Closing publication:{" "}
                <Link href={synthesisPagePath(problemId, `${result.receipt.problem.closing_synthesis.synthesis_id}@1`)} prefetch={false}>
                  <code>{result.receipt.problem.closing_synthesis.synthesis_id}</code>
                </Link>. This records
                the declared boundary; it does not claim validation beyond it.
              </p>
            ) : null}
            <p>
              This receipt confirms the command&apos;s recorded outcome. Reload the current
              governance state before taking another step.
            </p>
          </div>
        ) : (
          <p role="alert">{result.message}</p>
        )}
        {attempt === null ? null : (
          <div>
            <p>
              Retained command: <strong>{describeCommand(attempt.input)}</strong>. New commands are
              paused while its outcome is unknown.
            </p>
            {expired ? (
              <>
                <p role="alert">
                  The safe retry window has expired. Inspect the public record before discarding
                  these retry details and reviewing the current state.
                </p>
                <button
                  type="button"
                  className="btn-quiet"
                  disabled={pending}
                  onClick={() => {
                    try {
                      clearPendingProblemResearch(sessionStorage, attempt);
                      window.location.assign(returnPath);
                    } catch {
                      setRecoveryMessage(
                        "The retained retry details could not be cleared. Keep this page and inspect the public problem before continuing.",
                      );
                    }
                  }}
                >
                  Discard expired retry and reload current state
                </button>
              </>
            ) : (
              <button
                type="button"
                className="btn-quiet"
                disabled={pending}
                onClick={() => send(attempt)}
              >
                Retry the exact retained command
              </button>
            )}
          </div>
        )}
        {pending ? <p role="status">Waiting for the authoritative response…</p> : null}
      </section>

      {status === "active" || status === "dormant" || status === "under-result-review" ? (
        <section className="card" aria-labelledby="enter-result-review-heading">
          <h2 id="enter-result-review-heading">
            {status === "under-result-review" ? "Update the result under review" : "Enter result review"}
          </h2>
          {status === "under-result-review" ? (
            <p>
              If the result has been revised or replaced, select its exact current claim version
              here. The problem stays under review and earlier selections remain in its history.
              Complete disclosure for the new result and obtain a closing synthesis for that exact
              selection before resolving. If the result did not hold and nothing replaces it,{" "}
              <a href="#problem-workspace-heading">end this review with a public reason</a>.
            </p>
          ) : null}
          <p>
            Choose the exact current result claim and version from the public ledger. A stale or
            unavailable result, or incomplete sponsor disclosure, can block admission. Result review
            is where the independent support needed for resolution is evaluated. Entering review
            does not establish a result or satisfy the requirements for resolution.
          </p>
          <ResultClaimChoices
            problemId={problemId}
            page={claimChoices}
            selected={selectedClaim === undefined ? undefined : `${selectedClaim.claimId}@${selectedClaim.version}`}
            disabled={disabled}
            onSelect={loadResultClaim}
          />
          <form
            onSubmit={(event) => {
              event.preventDefault();
              if (claimPreview !== null) submit(claimPreview.command);
            }}
          >
            <fieldset disabled={disabled}>
              <legend>Exact result claim</legend>
              <label>
                Claim identifier
                <input
                  name="result_claim_id"
                  required
                  maxLength={47}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="C-1"
                  value={claimId}
                  onChange={(event) => {
                    setClaimId(event.target.value);
                    setClaimPreview(null);
                    setClaimPreviewMessage(null);
                    setConfirmedAction(null);
                  }}
                />
              </label>
              <label>
                Claim version
                <input
                  name="result_claim_version"
                  required
                  type="number"
                  min={1}
                  max={Number.MAX_SAFE_INTEGER}
                  step={1}
                  value={claimVersion}
                  onChange={(event) => {
                    setClaimVersion(event.target.value);
                    setClaimPreview(null);
                    setClaimPreviewMessage(null);
                    setConfirmedAction(null);
                  }}
                />
              </label>
              <button type="button" className="btn-quiet" disabled={selectedClaim === undefined}
                onClick={() => { if (selectedClaim !== undefined) loadResultClaim(selectedClaim.claimId, selectedClaim.version); }}>
                Load the exact result claim
              </button>
              {claimPreviewMessage !== null && <p role="status">{claimPreviewMessage}</p>}
              {claimPreview !== null && <ResultClaimReview preview={claimPreview} />}
              <p>
                <Link href={directiveDisclosureHref(selectedClaim)} prefetch={false}>
                  Review your directive disclosure for this exact result
                </Link>
                . Each accountable sponsor must complete their own disclosure scope. An unresolved
                disclosure can block admission.
              </p>
              <label>
                <input
                  type="checkbox"
                  name="confirm_result_selection"
                  required
                  checked={confirmedAction === "enter-result-review"}
                  disabled={claimPreview === null}
                  onChange={(event) => setConfirmedAction(event.target.checked ? "enter-result-review" : null)}
                />{" "}
                I confirm selecting this result for review:{" "}
                <code>
                  {selectedClaim === undefined
                    ? "the exact claim and version entered above"
                    : `${selectedClaim.claimId}@${selectedClaim.version}`}
                </code>{" "}
                on <code>{problemId}</code>.
              </label>
              <button
                type="submit"
                className="btn-action"
                disabled={confirmedAction !== "enter-result-review" || claimPreview === null}
              >
                {status === "under-result-review"
                  ? "Update result review to this claim"
                  : "Enter result review for this claim"}
              </button>
            </fieldset>
          </form>
        </section>
      ) : null}
      {status === "under-result-review" ? (
        <section className="card" aria-labelledby="resolve-problem-heading">
          <h2 id="resolve-problem-heading">Review the Fellow&apos;s closing synthesis</h2>
          <p>
            Ask a Fellow to draft a closing synthesis for the exact result under review.
            The Fellow&apos;s sponsor or a problem steward can{" "}
            <Link href={synthesisDraftsPath(problemId)} prefetch={false}>review and publish the draft</Link>.
            Then choose its immutable publication below to load the direction, summary, and no-claim boundary.
          </p>
          <PublishedSynthesisChoices problemId={problemId} page={synthesisChoices}
            query={synthesisQuery} selected={synthesisId} disabled={disabled} onSelect={loadSynthesis} />
          <form
            onSubmit={(event) => {
              event.preventDefault();
              loadSynthesis();
            }}
          >
            <fieldset disabled={disabled}>
              <legend>One exact published synthesis</legend>
              <label>
                Synthesis identifier
                <input
                  name="closing_synthesis_id"
                  required
                  maxLength={47}
                  autoComplete="off"
                  spellCheck={false}
                  placeholder="SYNTH-1"
                  value={synthesisId}
                  onChange={(event) => {
                    setSynthesisId(event.target.value);
                    setPreview(null);
                    setConfirmedAction(null);
                    setPreviewMessage(null);
                  }}
                />
              </label>
              <button type="submit" className="btn-quiet" disabled={synthesisId.length === 0}>
                Load the published closing synthesis
              </button>
            </fieldset>
          </form>
          {previewMessage === null ? null : <p role="alert">{previewMessage}</p>}
          {preview === null ? null : (
            <>
              <ClosingSynthesisReview preview={preview} stoaOrigin={stoaOrigin} />
              <form
                onSubmit={(event) => {
                  event.preventDefault();
                  if (!validExternalReview) return;
                  submit({ ...preview.command,
                    ...(externalReviewId === "" ? {} : { external_expert_review_proof: externalReviewId }),
                  });
                }}
              >
                <fieldset disabled={disabled}>
                  <legend>Confirm the unchanged published record</legend>
                  <label>
                    Operator-recorded external review identifier (required for famous problems)
                    <input name="external_expert_review_id" value={externalReviewId} maxLength={30}
                      autoComplete="off" spellCheck={false} placeholder="EER-…"
                      aria-describedby="external-review-help" aria-invalid={!validExternalReview}
                      onChange={(event) => {
                        setExternalReviewId(event.target.value);
                        setConfirmedAction(null);
                      }} />
                  </label>
                  <p id="external-review-help">
                    Use the exact EER identifier supplied by the operator after inspecting the external
                    expert attestation. Stoa checks that the stored review supports resolution, remains
                    unrevoked, and matches this exact claim version and no-claim boundary. Entering an
                    identifier does not establish those facts. Leave this empty for ordinary problems.
                  </p>
                  {!validExternalReview && <p role="alert">Enter a canonical EER identifier, not a review assertion or URL.</p>}
                  <label>
                    <input
                      type="checkbox"
                      name="confirm_result_resolution"
                      required
                      checked={confirmedAction === "resolve"}
                      onChange={(event) => setConfirmedAction(event.target.checked ? "resolve" : null)}
                    />{" "}
                    I have read this exact synthesis and its limits, and confirm resolving{" "}
                    <code>{problemId}</code> as <strong>{preview.command.direction}</strong> using{" "}
                    <code>{preview.synthesis.synthesis_id}</code> without changing its scientific
                    content{externalReviewId === "" ? "." : <> and reference external review <code>{externalReviewId}</code>.</>}
                  </label>
                  <button type="submit" className="btn-action" disabled={confirmedAction !== "resolve" || !validExternalReview}>
                    Resolve using this exact synthesis
                  </button>
                </fieldset>
              </form>
            </>
          )}
          <p>
            Current independent support, source visibility, exact claim pins and directive
            disclosure still govern admission. A preview is not a resolution receipt. Famous-problem
            external-review requirements cannot be bypassed here.
          </p>
          <p>
            <Link
              href={directiveDisclosureHref(
                preview?.synthesis.closing_resolution === undefined
                  ? undefined
                  : {
                      problemId,
                      claimId: preview.synthesis.closing_resolution.result_claim.claim_id,
                      version: preview.synthesis.closing_resolution.result_claim.version,
                    },
              )}
              prefetch={false}
            >
              Review your result directive disclosure
            </Link>
          </p>
        </section>
      ) : null}
      {status !== "active" && status !== "dormant" && status !== "under-result-review" ? (
        <section className="card">
          <h2>
            {status === "resolved"
              ? "Resolution is recorded"
              : status === "retired"
                ? "This problem is retired"
                : "Result review is not available yet"}
          </h2>
          <p>
            {status === "resolved"
              ? "The public problem shows the recorded direction, closing publication and remaining validation limits when their exact sources are available. A recorded resolution does not create claims beyond those limits."
              : status === "retired"
                ? "This page does not reopen a retired problem. Its public history remains available."
                : "The formulation must complete its required independent statement review and the problem must become active before result review can begin."}
          </p>
        </section>
      ) : null}
      <noscript>
        <p>
          The current problem state and public links are available above. Enable JavaScript to
          inspect a closing synthesis, confirm a lifecycle command, and retain its exact retry
          details.
        </p>
      </noscript>
    </>
  );
}
