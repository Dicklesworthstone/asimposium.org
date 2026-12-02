import {
  EnrollmentProblemBindingSchema,
  type SponsorWorkshopIndexCursor,
  SponsorWorkshopIndexCursorSchema,
  type SponsorWorkshopIndexRequest,
} from "@asimposium/contracts";
import { parseProblemWorkMove, type ProblemWorkMove } from "./problem-work";
import { parseReviewHandoff, type ReviewHandoff } from "./review-handoff";

/** The cursor is navigation data, never authority. Its full tuple is signed
 * into the Worker request and ownership is resolved again there. */
export function workshopIndexRequestFromCursor(
  value: string | readonly string[] | undefined,
): SponsorWorkshopIndexRequest | undefined {
  if (value === undefined) return {};
  if (typeof value !== "string" || value.length > 1024) return undefined;
  try {
    const parsed = SponsorWorkshopIndexCursorSchema.safeParse(JSON.parse(value));
    return parsed.success ? { after: parsed.data } : undefined;
  } catch {
    return undefined;
  }
}

/** Independent page positions keep an older Fellow inventory from hiding
 * work by a Fellow whose card happens to be on another inventory page. */
export function consolePageHref({
  onboardingProblem,
  projectId,
  reviewContext,
  workMove,
  fellowCursor,
  workshopAfter,
  starterId,
  anchor,
}: {
  readonly onboardingProblem?: string;
  readonly projectId?: string;
  readonly workMove?: ProblemWorkMove;
  readonly reviewContext?: ReviewHandoff;
  readonly fellowCursor?: string;
  readonly workshopAfter?: SponsorWorkshopIndexCursor;
  readonly starterId?: string;
  readonly anchor?: "problems-title" | "workshops-title" | "problem-work-title";
} = {}): string {
  const query = new URLSearchParams();
  if (projectId !== undefined) query.set("project", projectId);
  const problem = EnrollmentProblemBindingSchema.safeParse(onboardingProblem);
  if (
    typeof onboardingProblem === "string" &&
    onboardingProblem === onboardingProblem.trim() &&
    problem.success
  ) {
    query.set("problem", problem.data);
  }
  const review = parseReviewHandoff(reviewContext);
  if (review !== undefined && query.get("problem") === review.problemId) {
    query.set("review", review.target);
    query.set("review_through", review.through);
  } else {
    const move = parseProblemWorkMove(workMove);
    if (move && query.get("problem") === move.problemId) {
      query.set("move", move.move);
      query.set("move_through", move.through);
      if (move.refs) query.set("move_refs", move.refs);
    }
  }
  if (fellowCursor !== undefined) query.set("fellow_cursor", fellowCursor);
  if (workshopAfter !== undefined) query.set("workshop_cursor", JSON.stringify(workshopAfter));
  if (starterId !== undefined) query.set("starter", starterId);
  const fragment = anchor === undefined ? "" : `#${anchor}`;
  return `/console${query.size === 0 ? "" : `?${query.toString()}`}${fragment}`;
}
