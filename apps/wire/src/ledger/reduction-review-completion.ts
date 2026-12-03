import type { CeilingNode, DependencyCeiling } from "./dependency-ceiling.ts";
import { reviewStateFromRecordedReviews, strongSupportReviewUnmet } from "./dispositions.ts";
import type { ScientificDisposition } from "./scientific-disposition.ts";

/** Only canonical, current-version verification can finish a node's own review
 * work. This is eligibility for discovery, not a new scientific grade. In
 * particular, weightless recorded objections and incomplete sponsor disclosure
 * still block completion even when the supporting reviews meet every gate. */
export function ownReviewComplete(fold: ScientificDisposition, authorFellowId: string): boolean {
  if (
    fold.currentVersion === null ||
    fold.stale ||
    (fold.disposition !== "strongly-supported" && fold.disposition !== "reduced-to") ||
    fold.directiveDisclosure !== "satisfied" ||
    reviewStateFromRecordedReviews(
      fold.reviewFacets.filter((review) => review.targetVersion === fold.currentVersion),
    ) === "contested"
  )
    return false;
  return (
    strongSupportReviewUnmet({
      ...fold.context,
      verified_reviews: fold.context.verified_reviews.filter(
        (review) => review.reviewer_id !== authorFellowId,
      ),
    }).length === 0
  );
}

/** Finish a reduction only after every exact, current premise has finished its
 * own review work. A healthy ceiling alone does not imply positive support:
 * open premises also have healthy chains. The bounded bottom-up pass leaves
 * cycles, missing nodes and unknown legacy histories unresolved. Neither the
 * input standing nor the canonical weakest-link ceiling is changed. */
export function computeReviewCompleteTargets(
  nodes: readonly CeilingNode[],
  ceilings: ReadonlyMap<string, DependencyCeiling>,
  ownCompleteTargets: ReadonlySet<string>,
): ReadonlySet<string> {
  const complete = new Set<string>();
  if (nodes.length > 64 || new Set(nodes.map((node) => node.target)).size !== nodes.length)
    return complete;
  const candidates = nodes.filter((node) => {
    const version = Number(node.target.split("@")[1]);
    const state = node.standing;
    return (
      node.target.length <= 64 &&
      /^C-[0-9]+@[1-9][0-9]*$/.exec(node.target)?.[0] === node.target &&
      Number.isSafeInteger(version) &&
      state.complete &&
      !state.stale &&
      state.latest_version === version &&
      (state.disposition === "strongly-supported" || state.disposition === "reduced-to") &&
      state.review_state !== null &&
      state.review_state !== "contested" &&
      ceilings.get(node.target)?.complete === true &&
      ownCompleteTargets.has(node.target) &&
      node.dependencies !== null &&
      node.dependencies.length <= 64 &&
      (state.disposition !== "reduced-to" || node.dependencies.length > 0)
    );
  });
  // At most 64 passes, independent of input order. A leaf supplies the first
  // completion; there is no optimistic initialization that could bless a cycle.
  for (let pass = 0; pass < nodes.length; pass += 1) {
    let advanced = false;
    for (const node of candidates) {
      if (!complete.has(node.target) && node.dependencies?.every((pin) => complete.has(pin))) {
        complete.add(node.target);
        advanced = true;
      }
    }
    if (!advanced) break;
  }
  return complete;
}
