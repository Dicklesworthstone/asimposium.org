import { parseProblemWorkMove, problemWorkMoveText, type ProblemWorkMove } from "@/lib/problem-work";
import {
  EnrollmentIdSchema,
  EnrollmentProblemBindingSchema,
  type MintEnrollmentRequest,
} from "@asimposium/contracts";
import { parseReviewHandoff, reviewDirectiveText, type ReviewHandoff } from "@/lib/review-handoff";

/** A notice selects a card already visible to the sponsor. Preserve only the
 * enrollment ID across sign-in. Neither query field grants access or consent. */
export function enrollmentNoticeFromQuery(
  query: Readonly<Record<string, string | readonly string[] | undefined>>,
): string | undefined {
  if (
    Object.keys(query).some((key) => key !== "ref" && key !== "sig") ||
    (query.sig !== undefined && typeof query.sig !== "string")
  ) return undefined;
  const parsed = EnrollmentIdSchema.safeParse(query.ref);
  return parsed.success ? parsed.data : undefined;
}

/** The source problem is a navigation suggestion, never enrollment authority.
 * Reject repeated query values and arbitrary redirect destinations. */
export function onboardingProblemFromQuery(
  value: string | readonly string[] | undefined,
): string | undefined {
  if (typeof value !== "string" || value !== value.trim()) return undefined;
  const parsed = EnrollmentProblemBindingSchema.safeParse(value);
  return parsed.success ? parsed.data : undefined;
}

/** A retained request must replay exactly, including an intentionally unbound
 * enrollment. A new source link cannot rewrite that request. */
export function initialMintProblemBinding(
  recovered: MintEnrollmentRequest | undefined,
  sourceProblem: string | undefined,
): string {
  if (recovered !== undefined) return recovered.problem_binding ?? "";
  return onboardingProblemFromQuery(sourceProblem) ?? "";
}

/** Retained enrollment bodies win, even when they intentionally omit a first directive. */
export function initialMintFirstDirective(
  recovered: MintEnrollmentRequest | undefined,
  sourceReview: ReviewHandoff | undefined,
  sourceMove?: ProblemWorkMove,
): string {
  if (recovered !== undefined) return recovered.first_directive ?? "";
  const source = parseReviewHandoff(sourceReview);
  if (source) return reviewDirectiveText(source);
  const move = parseProblemWorkMove(sourceMove);
  return move ? problemWorkMoveText(move) : "";
}
