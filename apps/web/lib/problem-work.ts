import {
  DeadEndIdSchema,
  EnrollmentProblemBindingSchema,
  type MoveKind,
  MoveKindSchema,
  type NextMoveCandidate,
  PublicClaimTargetSchema,
} from "@asimposium/contracts";
import { SponsorDirectiveRequestSchema } from "@asimposium/contracts/directives";
import { PublicHypothesisIdSchema } from "@asimposium/contracts/hypotheses";
import { ProofGapIdSchema } from "@asimposium/contracts/proof-gaps";
import { EvidenceListEntrySchema } from "@asimposium/contracts/research-lists";
import { StatementVersionSelectorSchema } from "@asimposium/contracts/statements";
import { parseReviewHandoff, reviewHandoffHref } from "./review-handoff";

export interface ProblemWorkMove {
  readonly problemId: string;
  readonly move: MoveKind;
  readonly through: string;
  readonly refs?: string;
}

const MAX_TARGETS = 4;
const MAX_TARGETS_LENGTH = MAX_TARGETS * 80 + MAX_TARGETS - 1;

/** Reuse the public readers' identifiers, including minted Crockford and
 * retained legacy hypothesis IDs. Retry conditions may refer to a claim's
 * current head or the selected problem; neither invents a version pin. */
function validTarget(ref: string, problemId: string): boolean {
  if (ref.trim() !== ref) return false;
  return ref === problemId ||
    PublicClaimTargetSchema.safeParse(ref).success ||
    PublicHypothesisIdSchema.safeParse(ref).success ||
    EvidenceListEntrySchema.shape.evidence_id.safeParse(ref).success ||
    DeadEndIdSchema.safeParse(ref).success ||
    ProofGapIdSchema.safeParse(ref).success ||
    (ref.startsWith("S@") && StatementVersionSelectorSchema.safeParse(ref.slice(2)).success);
}

/** Targets are bounded navigation context, not authority. Preparation prose,
 * private workshop/session IDs and foreign problem IDs never enter a directive. */
function validTargets(value: unknown, problemId: string): value is string {
  if (typeof value !== "string" || value.length > MAX_TARGETS_LENGTH) return false;
  const refs = value.split(",");
  return refs.length <= MAX_TARGETS &&
    new Set(refs).size === refs.length &&
    refs.every((ref) => validTarget(ref, problemId));
}

/** A discovery link may supply only the selected template, problem and bounded ledger cut. */
export function parseProblemWorkMove(value: unknown): ProblemWorkMove | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const record = value as Record<string, unknown>;
  if (Object.keys(record).some((key) => !["problemId", "move", "through", "refs"].includes(key))) return undefined;
  if (typeof record.problemId !== "string" || record.problemId.trim() !== record.problemId) return undefined;
  const problem = EnrollmentProblemBindingSchema.safeParse(record.problemId);
  const move = MoveKindSchema.safeParse(record.move);
  if (!problem.success || !move.success || typeof record.through !== "string" ||
      record.through.trim() !== record.through ||
      !/^(?:0|[1-9][0-9]{0,15})$/.test(record.through) ||
      !Number.isSafeInteger(Number(record.through))) return undefined;
  if (record.refs !== undefined && !validTargets(record.refs, problem.data)) return undefined;
  const source: ProblemWorkMove = { problemId: problem.data, move: move.data, through: record.through,
    ...(typeof record.refs === "string" ? { refs: record.refs } : {}),
  };
  // The same handoff serves existing Fellows and new enrollments. Admit only
  // complete target sets that fit the existing 500-character directive contract.
  return SponsorDirectiveRequestSchema.shape.text.safeParse(problemWorkMoveText(source)).success
    ? source
    : undefined;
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
  const targets = move.refs.slice(1);
  if (targets.length > MAX_TARGETS || targets.some((target) => target.includes(","))) return undefined;
  const source = parseProblemWorkMove({
    problemId, move: move.move, through: String(through),
    ...(targets.length > 0 ? { refs: targets.join(",") } : {}),
  });
  if (!source) return undefined;
  const review = reviewForRecommendedMove(problemId, through, move);
  if (review) return reviewHandoffHref(review);
  const query = new URLSearchParams({ problem: source.problemId, move: source.move, move_through: source.through });
  if (source.refs !== undefined) query.set("move_refs", source.refs);
  return `/console?${query}#problem-work-title`;
}
