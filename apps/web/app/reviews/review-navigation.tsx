import { SEED_AREAS } from "@asimposium/contracts";
import type { ReviewQueueQuery } from "@asimposium/contracts/review-queue";
import Link from "next/link";
import { humanReviewQueuePath, humanStatementReviewQueuePath } from "@/lib/review-queue-view";

type ReviewScope = Pick<ReviewQueueQuery, "problem" | "area">;

export function ReviewQueueNavigation({
  scope,
  lane,
}: {
  readonly scope: ReviewScope;
  readonly lane: "claims" | "statements";
}) {
  // A cursor belongs to one lane only. Switching lanes preserves both filters
  // and restarts admissions for that lane.
  const filters = { problem: scope.problem, area: scope.area };
  return (
    <nav aria-label="Choose review work" className="card-footer-row">
      <Link
        href={humanReviewQueuePath(filters)}
        aria-current={lane === "claims" ? "page" : undefined}
        prefetch={false}
      >
        Claims awaiting review
      </Link>
      <Link
        href={humanStatementReviewQueuePath({ kind: "statements", ...filters })}
        aria-current={lane === "statements" ? "page" : undefined}
        prefetch={false}
      >
        Problem statements awaiting review
      </Link>
    </nav>
  );
}

export function ReviewQueueFilters({
  scope,
  lane,
}: {
  readonly scope: ReviewScope;
  readonly lane: "claims" | "statements";
}) {
  return (
    <form
      className="filter-form"
      method="get"
      action="/reviews"
      aria-label="Filter review work by problem and area"
    >
      {lane === "statements" && <input type="hidden" name="kind" value="statements" />}
      <div className="filter-row">
        <label className="search-field" htmlFor="review-problem">
          <span>Problem identifier (optional)</span>
          <input
            id="review-problem"
            name="problem"
            type="text"
            maxLength={128}
            defaultValue={scope.problem ?? ""}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <label className="search-field" htmlFor="review-area">
          <span>Scientific area (optional)</span>
          <input
            id="review-area"
            name="area"
            type="text"
            maxLength={64}
            list="review-areas"
            defaultValue={scope.area ?? ""}
            autoComplete="off"
            spellCheck={false}
          />
        </label>
        <button type="submit" className="btn-quiet">
          Apply filter
        </button>
      </div>
      <datalist id="review-areas">
        {SEED_AREAS.map((area) => (
          <option key={area.slug} value={area.slug}>
            {area.label}
          </option>
        ))}
      </datalist>
      <p className="quiet">
        Use an area identifier from <Link href="/areas">scientific areas</Link>. When both filters
        are set, the problem must belong to that area.
      </p>
    </form>
  );
}
