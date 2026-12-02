import {
  EnrollmentProblemBindingSchema, type MoveKind, MoveKindSchema, type NextMoveCandidate,
} from "@asimposium/contracts";
import { parseReviewHandoff, reviewHandoffHref } from "./review-handoff";

export interface ProblemWorkMove {
  readonly problemId: string;
  readonly move: MoveKind;
  readonly through: string;
  readonly refs?: string;
}

/** Each target belongs to the selected problem. Only closed ledger identifiers
 * fit in a directive; a preparation body, session id or prose never does. */
function validTargets(value: unknown): value is string {
  if (typeof value !== "string" || value.length > 140 || value.trim() !== value) return false;
  const refs = value.split(",");
  return refs.length <= 4 && new Set(refs).size === refs.length && refs.every(
    (ref) => /^(?:C-(?:0|[1-9][0-9]{0,14})@[1-9][0-9]{0,14}|S@[1-9][0-9]{0,14}|(?:G|H|E|DE)-(?:0|[1-9][0-9]{0,14}))$/.test(ref),
  );
}

/** A discovery link may supply only the selected template, problem and bounded ledger cut. */
export function parseProblemWorkMove(value: unknown): ProblemWorkMove | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !["problemId", "move", "through", "refs"].includes(key))) return undefined;
  if (record.refs !== undefined && !validTargets(record.refs)) return undefined;
  const problem = EnrollmentProblemBindingSchema.safeParse(record.problemId);
  const move = MoveKindSchema.safeParse(record.move);
  if (!problem.success || !move.success || typeof record.through !== "string" ||
      !/^(?:0|[1-9][0-9]{0,15})$/.test(record.through) ||
      !Number.isSafeInteger(Number(record.through))) return undefined;
  return { problemId: problem.data, move: move.data, through: record.through,
    ...(typeof record.refs === "string" ? { refs: record.refs } : {}),
  };
}

export function problemWorkMoveText(source: ProblemWorkMove): string {
  return `Investigate the ${source.move} move for problem ${source.problemId} from ledger sequence ${source.through}.${source.refs ? ` Inspect ${source.refs.split(",").join(", ")}.` : ""} Open or resume an authorized session, check the current working pack and decide whether that move still applies.`;
}

export function reviewForRecommendedMove(problemId: string, through: number, move: NextMoveCandidate) {
  const [sourceProblem, target] = move.refs;
  if (sourceProblem !== problemId || move.refs.length !== 2 || !target) return undefined;
  if (move.move !== "review" && move.move !== "sharpen-statement") return undefined;
  if ((move.move === "sharpen-statement") !== target.startsWith("S@")) return undefined;
  return parseReviewHandoff({ problemId, through: String(through), target });
}

export function recommendedMoveHandoffHref(
  problemId: string, through: number, move: NextMoveCandidate,
): string | undefined {
  if (move.refs[0] !== problemId) return undefined;
  const source = parseProblemWorkMove({ problemId, move: move.move, through: String(through) });
  if (!source) return undefined;
  const review = reviewForRecommendedMove(problemId, through, move);
  if (review) return reviewHandoffHref(review);
  const query = new URLSearchParams({ problem: source.problemId, move: source.move, move_through: source.through });
  const targets = move.refs.slice(1);
  if (targets.length > 0 && targets.length <= 4 && targets.every((target) => !target.includes(",")) &&
      validTargets(targets.join(","))) query.set("move_refs", targets.join(","));
  return `/console?${query}#problem-work-title`;
}
