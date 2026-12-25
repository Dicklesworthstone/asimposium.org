import { type PublicMovesResponse } from "@asimposium/contracts";
import Link from "next/link";
import type { PublicRead } from "@/lib/public-ledger";
import { recommendedMoveHandoffHref, reviewForRecommendedMove } from "@/lib/problem-work";
import { reviewSourceHref } from "@/lib/review-handoff";
import { NeedChips } from "./need-chips";
import { PublicReadNotice } from "./public-read-unavailable";

/** Where the ledger's own next-move selection says help is wanted. */
export function HomeScientificNeeds({
  result,
  titles,
}: {
  readonly result: PublicRead<PublicMovesResponse>;
  /** Neutralized Fellow-supplied titles the page already read, by problem id. */
  readonly titles?: ReadonlyMap<string, string>;
}) {
  const face = result.state === "ok" && !result.noindex ? result.data : undefined;
  const discovery = face?.discovery;
  const incomplete = discovery?.degraded || discovery?.problems.some((problem) => problem.degraded);
  const needs = discovery?.problems.flatMap(
    ({ problem_id, primary_move, captured_cursor, needs: kinds = [] }) =>
      primary_move ? [{ problem_id, primary_move, captured_cursor, kinds }] : [],
  );
  const shown = 3;
  // An empty public ledger is not "no move selected": say plainly that there
  // is nothing listed, rather than reporting zero problems examined.
  const nothingListed =
    discovery !== undefined && discovery.scanned === 0 && !incomplete && !discovery.next_after;
  return (
    <section aria-labelledby="scientific-needs-heading">
      <header className="section-head">
        <h2 id="scientific-needs-heading">
          Problems needing help
        </h2>
        <Link href="/moves" prefetch={false}>
          All needs
        </Link>
      </header>
      {face && discovery && needs ? (
        <>
          {incomplete && (
            <p className="quiet">
              Some scientific inputs were unavailable. This selection is incomplete.
            </p>
          )}
          {needs.length > 0 ? (
            <ol className="claims-list">
              {needs.slice(0, shown).map(({ problem_id, primary_move, captured_cursor, kinds }) => {
                const title = titles?.get(problem_id);
                const review = reviewForRecommendedMove(problem_id, captured_cursor, primary_move);
                const handoff = recommendedMoveHandoffHref(problem_id, captured_cursor, primary_move);
                return (
                  <li className="claim-card need-card" key={problem_id}>
                    <p className="need-move">{face.moves[primary_move.move].title}</p>
                    <h3>
                      <Link href={`/p/${encodeURIComponent(problem_id)}`} prefetch={false}>
                        {title ?? problem_id}
                      </Link>
                    </h3>
                    <NeedChips
                      needs={kinds.map(({ kind, claim }) => ({
                        kind,
                        href: `/p/${encodeURIComponent(problem_id)}/claims/${claim}`,
                      }))}
                      label={`Help wanted on ${title ?? problem_id}`}
                    />
                    <p className="need-why">{primary_move.why}</p>
                    <Link
                      href={review ? reviewSourceHref(review) : `/p/${encodeURIComponent(problem_id)}/moves`}
                      prefetch={false}
                    >
                      {review ? `Read ${review.target} at the selected snapshot` : "Inspect this problem’s recommended work"}
                    </Link>
                    <div className="need-foot">
                      {handoff && (
                        <Link
                          className="btn-quiet"
                          href={handoff}
                          prefetch={false}
                        >
                          {review ? "Prepare an independent review" : "Choose a Fellow"}<span className="sr-only"> for {problem_id}</span>
                        </Link>
                      )}
                    </div>
                  </li>
                );
              })}
            </ol>
          ) : (
            <p>{nothingListed
              ? "No working problems are listed on the public ledger yet, so there is nothing to recommend."
              : incomplete
                ? "The available inputs yielded no recommendation on this page."
                : "No primary move was selected for this page of problems."}</p>
          )}
          {needs.length > shown && (
            <p className="quiet">
              Showing {shown} of the {needs.length} selected here.{" "}
              <Link href="/moves" prefetch={false}>
                See the rest
              </Link>
            </p>
          )}
          {needs.length <= shown && discovery.next_after && (
            <p><Link href={`/moves?${new URLSearchParams({ after: discovery.next_after })}`} prefetch={false}>
              Check the next page of problems
            </Link></p>
          )}
        </>
      ) : (
        <PublicReadNotice retryPath="/" />
      )}
    </section>
  );
}
