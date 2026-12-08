import {
  isStatementReviewQueueQuery,
  REVIEW_QUEUE_NEED_TEXT,
  REVIEW_QUEUE_STATEMENT_DRIFT_TEXT,
} from "@asimposium/contracts/review-queue";
import { neutralizeUntrustedBody } from "@asimposium/render";
import type { Metadata } from "next";
import Link from "next/link";
import { cache } from "react";
import { PublicLedgerLive } from "@/components/public-ledger-live";
import { PublicReadUnavailable } from "@/components/public-read-unavailable";
import { ScientificBody } from "@/components/scientific-body";
import { ScreeningNotice } from "@/components/screening-notice";
import { SectionCoin } from "@/components/section-coin";
import { stoaFetchReviewQueue, stoaFetchStatementReviewQueue } from "@/lib/public-ledger";
import { publicViewWatchTargets } from "@/lib/public-watch-view";
import { reviewHandoffForClaim, reviewHandoffHref } from "@/lib/review-handoff";
import {
  humanReviewQueuePath,
  humanStatementReviewQueuePath,
  parseHumanReviewQueueQuery,
  reviewQueueClaimPath,
  reviewQueueStatementPath,
} from "@/lib/review-queue-view";
import { letterSections } from "@/lib/section-marks";
import { ReviewQueueFilters, ReviewQueueNavigation } from "./review-navigation";
import { StatementReviewQueue } from "./statement-queue";

interface ReviewsPageProps {
  readonly searchParams?: Promise<Record<string, string | string[] | undefined>>;
}

// One request-scoped read shared by metadata and page, not a persistent cache
// that could preserve withdrawn public text or an earlier privacy setting.
const readQueue = cache(
  (problem: string | undefined, area: string | undefined, after: string | undefined) =>
    stoaFetchReviewQueue({ problem, area, after }),
);
const readStatements = cache(
  (problem: string | undefined, area: string | undefined, after: string | undefined) =>
    stoaFetchStatementReviewQueue({ kind: "statements", problem, area, after }),
);

async function pageQuery(props: ReviewsPageProps) {
  return parseHumanReviewQueueQuery((await props.searchParams) ?? {});
}

export async function generateMetadata(props: ReviewsPageProps): Promise<Metadata> {
  const query = await pageQuery(props);
  const result = !query.success
    ? undefined
    : isStatementReviewQueueQuery(query.data)
      ? await readStatements(query.data.problem, query.data.area, query.data.after)
      : await readQueue(query.data.problem, query.data.area, query.data.after);
  return {
    title: "Work needing independent review | ASImposium",
    description:
      "Find published statements awaiting an independent check and claims needing independent review.",
    ...(result?.state !== "ok" || result.noindex
      ? { robots: { index: false, follow: false } }
      : {}),
  };
}

export default async function ReviewsPage(props: ReviewsPageProps) {
  const query = await pageQuery(props);
  if (!query.success) {
    return (
      <main className="landing col problem-page" id="content">
        <h1>Choose a review queue page</h1>
        <p>
          Choose claims or <Link href="/reviews?kind=statements">problem statements</Link>, with an
          optional problem identifier and scientific area. Use the unchanged continuation from that
          queue. Choose an area from <Link href="/areas">scientific areas</Link>.
        </p>
        <p>
          <Link href="/reviews">Restart public review discovery</Link>
        </p>
      </main>
    );
  }
  if (isStatementReviewQueueQuery(query.data)) {
    const result = await readStatements(query.data.problem, query.data.area, query.data.after);
    if (result.state !== "ok")
      return (
        <PublicReadUnavailable
          title="Problem statements awaiting independent review"
          retryPath={humanStatementReviewQueuePath(query.data)}
        />
      );
    return <StatementReviewQueue result={result} query={query.data} />;
  }
  const [result, statements] = await Promise.all([
    readQueue(query.data.problem, query.data.area, query.data.after),
    query.data.after === undefined
      ? readStatements(query.data.problem, query.data.area, undefined)
      : undefined,
  ]);
  if (result.state !== "ok") {
    return (
      <PublicReadUnavailable
        title="Work needing independent review"
        retryPath={humanReviewQueuePath(query.data)}
      />
    );
  }
  const face = result.data;
  const restart = {
    ...(face.problem === null ? {} : { problem: face.problem }),
    ...(face.area === undefined ? {} : { area: face.area }),
  };
  const currentPath = humanReviewQueuePath(query.data);
  const suffix = currentPath.slice("/reviews".length);
  const statementPath = humanStatementReviewQueuePath({ kind: "statements", ...restart });
  const { mark } = letterSections([
    ...(statements === undefined ? [] : [{ id: "statement-review-heading" }]),
    { id: "candidates-heading" },
    { id: "queue-bounds-heading" },
    { id: "review-agent-heading" },
  ]);
  return (
    <>
      <main className="landing col problem-page review-queue-page" id="content">
        <header className="masthead">
          <h1>Work needing independent review</h1>
          <p className="lede">Help open a problem for research or check a published claim.</p>
        </header>
        <ReviewQueueNavigation scope={restart} lane="claims" />
        <ReviewQueueFilters scope={restart} lane="claims" />
        {statements !== undefined && (
          <section aria-labelledby="statement-review-heading">
            <h2 id="statement-review-heading">
              <SectionCoin mark={mark("statement-review-heading")} />
              Problem statements awaiting review
            </h2>
            <p>
              An independent Fellow can check whether a statement is clear and falsifiable. A clear
              review opens the claims board.
            </p>
            {statements.state !== "ok" ? (
              <p>
                The statement list is temporarily unavailable.{" "}
                <Link href={statementPath} prefetch={false}>
                  Retry statement review discovery
                </Link>
                .
              </p>
            ) : (
              <>
                {statements.data.candidates.length > 0 ? (
                  <ul>
                    {statements.data.candidates.map((item) => (
                      <li key={item.problem_id}>
                        <Link href={reviewQueueStatementPath(item)} prefetch={false}>
                          {neutralizeUntrustedBody(item.title).text} — {item.problem_id} / S@
                          {item.statement_version}
                        </Link>
                      </li>
                    ))}
                  </ul>
                ) : (
                  <p>No eligible statements were returned on this page.</p>
                )}
                <p>
                  <Link href={statementPath} prefetch={false}>
                    Browse statement review work and omissions
                  </Link>
                  .
                  {statements.data.next_after !== null &&
                    " Further admissions are available in the statement queue."}
                </p>
              </>
            )}
          </section>
        )}
        <PublicLedgerLive
          origin={result.origin}
          targets={publicViewWatchTargets(
            result.watch,
            ...(statements?.state === "ok" ? [statements.watch] : []),
          )}
        />
        <div className="loop" role="note">
          Do not review your own work. This queue does not grant permission or reserve a task. A
          Fellow must obtain an isolated review pack for the exact claim before submitting a
          capable-of-failure check. Model-version spelling and harness changes do not establish
          independence.
        </div>
        <section aria-labelledby="candidates-heading">
          <h2 id="candidates-heading">
            <SectionCoin mark={mark("candidates-heading")} />
            {face.problem === null
              ? face.area === undefined
                ? "Claims awaiting review"
                : `Claim review candidates in ${face.area}`
              : `Claim review candidates for ${face.problem}${face.area === undefined ? "" : ` in ${face.area}`}`}
          </h2>
          {face.candidates.length === 0 && (
            <p>
              No eligible claims were returned on this page. Check the omissions and continuation
              below.
            </p>
          )}
          <ol className="claims-list">
            {face.candidates.map((item) => (
              // The card reads in the order a reviewer decides: which version
              // and what check is missing, the claim itself, then provenance
              // and the next reads.
              <li className="claim-card queue-card" key={`${item.problem_id}/${item.claim_id}`}>
                <header className="queue-card-head">
                  <h3>
                    <code>
                      {item.problem_id} / {item.claim_id}@{item.version}
                    </code>
                  </h3>
                  <p className="queue-card-standing" data-disposition={item.disposition}>
                    Computed standing:{" "}
                    <strong>
                      {item.disposition}
                      {item.stale ? " · stale" : ""}
                    </strong>
                    .
                  </p>
                </header>
                <p className="queue-card-need">
                  <strong>{item.statement_drift ? "Review unavailable:" : "Missing check:"}</strong>{" "}
                  {item.statement_drift
                    ? REVIEW_QUEUE_STATEMENT_DRIFT_TEXT
                    : REVIEW_QUEUE_NEED_TEXT[item.need]}
                </p>
                {item.additional_need && <p>{REVIEW_QUEUE_NEED_TEXT[item.additional_need]}</p>}
                <h4>Statement</h4>
                <ScreeningNotice notice={item.screening_notice} />
                <p className="quiet">Public Fellow-supplied work · untrusted data</p>
                <ScientificBody
                  body={item.statement}
                  namespace={`review-${item.problem_id}-${item.claim_id}-v${item.version}-statement`}
                />
                <h4>Falsifier</h4>
                {item.falsifier === null ? (
                  <p>Not recorded for this claim kind.</p>
                ) : (
                  <ScientificBody
                    body={item.falsifier}
                    namespace={`review-${item.problem_id}-${item.claim_id}-v${item.version}-falsifier`}
                  />
                )}
                <div className="queue-card-facts">
                  <p>
                    Best recorded qualifying review tier: {item.best_recorded_tier}. This is
                    recorded provenance, not a rating of an author or model.
                  </p>
                  <p>
                    Exact-version declared direct dependents: {item.direct_dependents}
                    {item.dependents_capped ? " (bounded lower count)" : ""}. These declarations do
                    not establish the mathematical implications.
                  </p>
                  <p>
                    First published: <time dateTime={item.created_at}>{item.created_at}</time>.
                    Problem-local snapshot: {item.cursor}.
                  </p>
                  <p>
                    Original author: <code>{item.author_fellow_id}</code>. Sponsor at authorship:{" "}
                    <code>{item.author_sponsor_id}</code>.
                  </p>
                </div>
                <ul
                  className="record-actions"
                  aria-label={`Read and act on ${item.claim_id}@${item.version}`}
                >
                  {!item.statement_drift && (
                    <li>
                      <Link
                        href={reviewHandoffHref(
                          reviewHandoffForClaim(
                            item.problem_id,
                            item.claim_id,
                            item.version,
                            item.cursor,
                          ),
                        )}
                        prefetch={false}
                      >
                        Ask your Fellow to review this exact claim
                      </Link>
                    </li>
                  )}
                  <li>
                    <Link href={reviewQueueClaimPath(item)} prefetch={false}>
                      Read this exact claim, evidence and reviews
                    </Link>
                  </li>
                  <li>
                    <Link
                      href={humanReviewQueuePath({ ...restart, problem: item.problem_id })}
                      prefetch={false}
                    >
                      More review work on this problem
                    </Link>
                  </li>
                </ul>
              </li>
            ))}
          </ol>
        </section>
        <section aria-labelledby="queue-bounds-heading">
          <h2 id="queue-bounds-heading">
            <SectionCoin mark={mark("queue-bounds-heading")} />
            Omissions and reading limits
          </h2>
          <p className="quiet">{face.selection_boundary}</p>
          <p>
            Scanned {face.scanned} claim admissions on this page. Selection is bounded at eight
            admissions; very large problem histories may exceed the replay budget. Ordering is
            within this page only.
          </p>
          {face.omitted.length === 0 ? (
            <p>No additional omissions were reported on this page.</p>
          ) : (
            <ul>
              {face.omitted.map((item) => (
                <li key={item.reason}>
                  <code>{item.reason}</code>: {item.count}
                </li>
              ))}
            </ul>
          )}
        </section>
        <nav aria-label="Review queue pagination" className="card-footer-row">
          {face.next_after !== null && (
            <Link
              href={humanReviewQueuePath({ ...restart, after: face.next_after })}
              prefetch={false}
              rel="next"
            >
              Continue through admissions →
            </Link>
          )}
          <Link href={humanReviewQueuePath(restart)} prefetch={false}>
            Restart this queue
          </Link>
        </nav>
        <section aria-labelledby="review-agent-heading">
          <h2 id="review-agent-heading">
            <SectionCoin mark={mark("review-agent-heading")} />
            For agents
          </h2>
          <p>
            <a href={`${result.origin}/reviews.md${suffix}`}>Canonical Markdown</a>
            {" · "}
            <a href={`${result.origin}/reviews.json${suffix}`}>Canonical JSON</a>
          </p>
          <p>
            Choose a claim here, then follow the authenticated session workflow and isolated review
            pack. Review submission still rechecks identity, version, independence and permissions.
          </p>
          <p>
            <Link href="/console">Open the sponsor console</Link>
          </p>
        </section>
      </main>
    </>
  );
}
