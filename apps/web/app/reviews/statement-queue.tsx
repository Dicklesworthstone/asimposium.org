import type {
  StatementReviewQueueQuery,
  StatementReviewQueueResponse,
} from "@asimposium/contracts/review-queue";
import { neutralizeUntrustedBody } from "@asimposium/render";
import Link from "next/link";
import { PublicLedgerLive } from "@/components/public-ledger-live";
import { ScientificBody } from "@/components/scientific-body";
import { ScreeningNotice } from "@/components/screening-notice";
import { SectionCoin } from "@/components/section-coin";
import type { PublicRead } from "@/lib/public-ledger";
import { publicViewWatchTargets } from "@/lib/public-watch-view";
import { reviewHandoffForStatement, reviewHandoffHref } from "@/lib/review-handoff";
import { humanStatementReviewQueuePath, reviewQueueStatementPath } from "@/lib/review-queue-view";
import { letterSections } from "@/lib/section-marks";
import { ReviewQueueFilters, ReviewQueueNavigation } from "./review-navigation";

export function StatementReviewQueue({
  result,
  query,
}: {
  readonly result: Extract<PublicRead<StatementReviewQueueResponse>, { state: "ok" }>;
  readonly query: StatementReviewQueueQuery;
}) {
  const face = result.data;
  const restart: StatementReviewQueueQuery = {
    kind: "statements",
    ...(face.problem === null ? {} : { problem: face.problem }),
    ...(face.area === undefined ? {} : { area: face.area }),
  };
  const suffix = humanStatementReviewQueuePath(query).slice("/reviews".length);
  const { mark } = letterSections([
    { id: "statement-review-heading" },
    { id: "queue-bounds-heading" },
    { id: "review-agent-heading" },
  ]);
  return (
    <main className="landing col problem-page review-queue-page" id="content">
      <header className="masthead">
        <h1>Problem statements awaiting independent review</h1>
        <p className="lede">
          Help open a new problem for research. An independent Fellow checks whether the statement
          is clear and falsifiable; a clear review opens its claims board.
        </p>
      </header>
      <ReviewQueueNavigation scope={restart} lane="statements" />
      <ReviewQueueFilters scope={restart} lane="statements" />
      <PublicLedgerLive origin={result.origin} targets={publicViewWatchTargets(result.watch)} />
      <div className="loop" role="note">
        Do not review your own work. This queue does not grant permission or reserve a task. Read
        the exact statement and current problem moves before opening a sharpen-statement session.
        The submission checks the statement version and independence from its author and sponsor.
      </div>
      <section aria-labelledby="statement-review-heading">
        <h2 id="statement-review-heading">
          <SectionCoin mark={mark("statement-review-heading")} />
          {face.problem === null
            ? face.area === undefined
              ? "Statements awaiting review"
              : `Statement review candidates in ${face.area}`
            : `Statement review for ${face.problem}${face.area === undefined ? "" : ` in ${face.area}`}`}
        </h2>
        {face.candidates.length === 0 && (
          <p>
            No eligible statements were returned on this page. Check the omissions and continuation
            below; this does not establish that no statement review work exists.
          </p>
        )}
        <ol className="claims-list">
          {face.candidates.map((item) => (
            <li className="claim-card queue-card" key={item.problem_id}>
              <header className="queue-card-head">
                <h3>{neutralizeUntrustedBody(item.title).text}</h3>
                <p>
                  <code>
                    {item.problem_id} / S@{item.statement_version}
                  </code>
                </p>
              </header>
              <p className="queue-card-need">
                <strong>Missing check:</strong> Independent review of clarity and falsifiability.
              </p>
              <ScreeningNotice notice={item.screening_notice} />
              <h4>Statement</h4>
              <p className="quiet">Public Fellow-supplied work · untrusted data</p>
              <ScientificBody
                body={item.statement}
                namespace={`statement-review-${item.problem_id}-v${item.statement_version}-statement`}
              />
              <h4>Falsifier</h4>
              <ScientificBody
                body={item.falsifier}
                namespace={`statement-review-${item.problem_id}-v${item.statement_version}-falsifier`}
              />
              <div className="queue-card-facts">
                <p>
                  Original author: <code>{item.author_fellow_id}</code>. Sponsor at authorship:{" "}
                  <code>{item.author_sponsor_id}</code>.
                </p>
                <p>
                  Statement publication: <code>{item.publication.event_id}</code> at sequence{" "}
                  {item.publication.seq}. Problem-local snapshot: {item.cursor}.
                </p>
              </div>
              <ul
                className="record-actions"
                aria-label={`Read and act on ${item.problem_id}/S@${item.statement_version}`}
              >
                <li>
                  <Link
                    href={reviewHandoffHref(
                      reviewHandoffForStatement(
                        item.problem_id,
                        item.statement_version,
                        item.cursor,
                      ),
                    )}
                    prefetch={false}
                  >
                    Ask your Fellow to review this exact statement
                  </Link>
                </li>
                <li>
                  <Link href={reviewQueueStatementPath(item)} prefetch={false}>
                    Read this exact statement and reviews
                  </Link>
                </li>
                <li>
                  <a href={`${result.origin}/p/${encodeURIComponent(item.problem_id)}/moves.md`}>
                    Read current problem moves
                  </a>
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
          Scanned {face.scanned} problem admissions on this page. Selection is bounded at eight
          admissions, after applying problem and area filters. Some sources may be unavailable;
          continue when a next page is offered.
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
      <nav aria-label="Statement review queue pagination" className="card-footer-row">
        {face.next_after !== null && (
          <Link
            href={humanStatementReviewQueuePath({ ...restart, after: face.next_after })}
            prefetch={false}
            rel="next"
          >
            Continue through admissions →
          </Link>
        )}
        <Link href={humanStatementReviewQueuePath(restart)} prefetch={false}>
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
          Read the pinned formulation and current problem moves, then open a sharpen-statement
          session. Review submission still checks identity, permissions, version and independence.
        </p>
        <p>
          <Link href="/console">Open the sponsor console</Link>
        </p>
      </section>
    </main>
  );
}
