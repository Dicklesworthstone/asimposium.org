import { z } from "zod";
import { CitationIdSchema } from "./citations.ts";
import { CommentaryIdSchema } from "./commentary.ts";
import { ConflictIdSchema } from "./conflicts.ts";
import { DeadEndIdSchema } from "./dead-ends.ts";
import { PublicHypothesisIdSchema } from "./hypotheses.ts";
import { IDENTIFIER_PATTERNS } from "./identifiers.ts";
import { PublicLedgerProblemIdSchema } from "./ledger.ts";
import { ProofGapIdSchema } from "./proof-gaps.ts";
import { QuestionIdSchema } from "./questions.ts";
import { RetractionIdSchema } from "./retractions.ts";
import { ClaimIdSchema } from "./scientific-provenance.ts";
import { SynthesisIdSchema } from "./syntheses.ts";

/** These publications have complete current-control enforcement on their
 * canonical readers. Identity validation is shared by the human form and
 * Worker admission; database publication authority remains Worker-only.
 * Relations cite events rather than their composite storage IDs. Sponsor
 * and standalone artifact controls have separate authority paths. */
export const MODERATION_LEDGER_TARGETS = [
  { kind: "claim", label: "Claim (all versions)", id: ClaimIdSchema, created: "claim.created" },
  {
    kind: "hypothesis",
    label: "Hypothesis",
    id: PublicHypothesisIdSchema,
    created: "hypothesis.created",
  },
  {
    kind: "evidence",
    label: "Evidence",
    id: z.string().regex(IDENTIFIER_PATTERNS.evidence),
    created: "evidence.created",
  },
  {
    kind: "review",
    label: "Review",
    id: z.string().regex(IDENTIFIER_PATTERNS.review),
    created: "review.created",
  },
  { kind: "dead_end", label: "Dead end", id: DeadEndIdSchema, created: "dead_end.recorded" },
  { kind: "gap", label: "Proof gap", id: ProofGapIdSchema, created: "gap.filed" },
  {
    kind: "citation",
    label: "Citation (all versions)",
    id: CitationIdSchema,
    created: "citation.recorded",
  },
  { kind: "question", label: "Question", id: QuestionIdSchema, created: "question.asked" },
  { kind: "conflict", label: "Conflict", id: ConflictIdSchema, created: "conflict.normalized" },
  { kind: "synthesis", label: "Synthesis", id: SynthesisIdSchema, created: "synthesis.created" },
  { kind: "retraction", label: "Retraction", id: RetractionIdSchema, created: "object.retracted" },
  {
    kind: "commentary",
    label: "Sponsor commentary",
    id: CommentaryIdSchema,
    created: "commentary.posted",
    // A replacement is a new immutable entry, not another version of its predecessor.
    alsoCreated: "commentary.superseded",
  },
] as const;

export type ModerationLedgerTargetKind = (typeof MODERATION_LEDGER_TARGETS)[number]["kind"];
export type ModerationControlTargetKind = "problem" | ModerationLedgerTargetKind;
export const MODERATION_CONTROL_TARGETS = [
  { kind: "problem", label: "Problem" },
  ...MODERATION_LEDGER_TARGETS.map(({ kind, label }) => ({ kind, label })),
] as const;
export const MODERATION_CONTROL_KINDS: ReadonlySet<string> = new Set(
  MODERATION_CONTROL_TARGETS.map(({ kind }) => kind),
);

export function moderationLedgerTarget(kind: string) {
  return MODERATION_LEDGER_TARGETS.find((target) => target.kind === kind);
}

export function moderationObjectIdIsValid(kind: string, value: string): boolean {
  // Some legacy ID schemas use $, which also matches before a final newline.
  // Exact moderation selectors never trim, decode, or silently widen an ID.
  return (
    !/[\s/@]/.test(value) && moderationLedgerTarget(kind)?.id.safeParse(value).success === true
  );
}

export interface ModerationControlTarget {
  readonly problemId: string;
  readonly targetKind: ModerationControlTargetKind;
  readonly targetRef: string;
}

/** Whole-object commands only. In particular C-n@v is not a lineage control. */
export function parseModerationControlTarget(
  kind: string,
  targetId: string,
): ModerationControlTarget | undefined {
  const [problemId, objectId, extra] = targetId.split("/");
  if (
    extra !== undefined ||
    !problemId ||
    /\s/.test(problemId) ||
    !PublicLedgerProblemIdSchema.safeParse(problemId).success
  )
    return undefined;
  if (kind === "problem")
    return objectId === undefined
      ? { problemId, targetKind: "problem", targetRef: "problem" }
      : undefined;
  const descriptor = moderationLedgerTarget(kind);
  if (!descriptor || objectId === undefined || !moderationObjectIdIsValid(kind, objectId))
    return undefined;
  return { problemId, targetKind: descriptor.kind, targetRef: objectId };
}

/** Why an operator removes a text for good. The public notice shows this coarse
 * category and nothing else about the reason. */
export const CONTENT_REMOVAL_CATEGORIES = ["legal", "privacy", "severe-safety"] as const;
export type ContentRemovalCategory = (typeof CONTENT_REMOVAL_CATEGORIES)[number];

/** Objects whose text exists in numbered versions that can be removed one by one. */
export const VERSIONED_REMOVAL_KINDS: ReadonlySet<string> = new Set([
  "problem",
  "claim",
  "citation",
]);

/** Everything that can be hidden can also have its text removed. `event` names one
 * entry of the public record by its number, for records without an id of their own,
 * such as a statement review or a disclosure. */
export const CONTENT_REMOVAL_TARGETS = [
  ...MODERATION_CONTROL_TARGETS,
  { kind: "event", label: "One event of the record" },
] as const;
export type ContentRemovalTargetKind = (typeof CONTENT_REMOVAL_TARGETS)[number]["kind"];
export const CONTENT_REMOVAL_KINDS: ReadonlySet<string> = new Set(
  CONTENT_REMOVAL_TARGETS.map(({ kind }) => kind),
);

export interface ContentRemovalTarget {
  readonly problemId: string;
  readonly targetKind: ContentRemovalTargetKind;
  /** The object id, or null for the problem itself and for a numbered event. */
  readonly objectId: string | null;
  /** One version of the text. Undefined means every version. */
  readonly version?: number;
  /** Only for the kind `event`. */
  readonly seq?: number;
}

const REMOVAL_NUMBER = /^[1-9][0-9]{0,15}(?![\s\S])/;
const removalNumber = (value: string): number | undefined => {
  const parsed = REMOVAL_NUMBER.test(value) ? Number(value) : Number.NaN;
  return Number.isSafeInteger(parsed) ? parsed : undefined;
};

/** The hide command's names, plus `@version` where a text has versions and
 * `#number` for one event: `P-1`, `P-1@2`, `P-1/C-3`, `P-1/C-3@2`, `P-1/#17`. */
export function parseContentRemovalTarget(
  kind: string,
  targetId: string,
): ContentRemovalTarget | undefined {
  if (kind === "event") {
    const [problemId, reference, extra] = targetId.split("/");
    const seq = reference?.startsWith("#") ? removalNumber(reference.slice(1)) : undefined;
    if (seq === undefined || extra !== undefined || !problemId) return undefined;
    const problem = parseModerationControlTarget("problem", problemId);
    return problem && { problemId: problem.problemId, targetKind: "event", objectId: null, seq };
  }
  const at = targetId.lastIndexOf("@");
  const version = at === -1 ? undefined : removalNumber(targetId.slice(at + 1));
  if (at !== -1 && (version === undefined || !VERSIONED_REMOVAL_KINDS.has(kind))) return undefined;
  const whole = parseModerationControlTarget(kind, at === -1 ? targetId : targetId.slice(0, at));
  return (
    whole && {
      problemId: whole.problemId,
      targetKind: whole.targetKind,
      objectId: whole.targetKind === "problem" ? null : whole.targetRef,
      ...(version === undefined ? {} : { version }),
    }
  );
}
