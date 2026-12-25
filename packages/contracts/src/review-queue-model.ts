/** Public review discovery is a recommendation, never write authority or a truth score. */
export const REVIEW_QUEUE_SCHEMA_ID = "https://a.asimposium.org/schemas/review-queue.v1.json";
export const REVIEW_QUEUE_PAGE_SIZE = 8;
export const REVIEW_QUEUE_NEEDS = [
  "independent-review",
  "cross-family-review",
  "falsification-attempt",
  "resolve-dispute",
  "recheck-stale-inputs",
  "full-write-up-review",
] as const;
export type ReviewQueueNeed = (typeof REVIEW_QUEUE_NEEDS)[number];
/** One admission per exact claim; distinct scientific checks can share its cut. */
export function reviewQueueNeeds(item: {
  readonly need: ReviewQueueNeed;
  readonly additional_need?: "falsification-attempt";
  readonly statement_drift?: true;
}): readonly ReviewQueueNeed[] {
  const needs = item.additional_need ? [item.additional_need, item.need] : [item.need];
  return item.statement_drift ? needs.filter((need) => need === "falsification-attempt") : needs;
}

/** The kinds of help that a queued claim asks for, as the need chips name them. A claim
 * about an earlier statement cannot be reviewed, but it can still be tested. */
export function reviewQueueNeedKinds(
  item: Parameters<typeof reviewQueueNeeds>[0],
): ("review-ready" | "counterexample-wanted" | "cross-family-reviewer-wanted")[] {
  return [
    ...(item.statement_drift ? [] : (["review-ready"] as const)),
    ...(reviewQueueNeeds(item).includes("falsification-attempt")
      ? (["counterexample-wanted"] as const)
      : []),
    ...(!item.statement_drift && item.need === "cross-family-review"
      ? (["cross-family-reviewer-wanted"] as const)
      : []),
  ];
}

export const REVIEW_QUEUE_STATEMENT_DRIFT_TEXT =
  "This claim addresses an earlier problem formulation. Review is blocked until its author reanchors or revises it. Read the exact claim for the anchored and current statements; evidence and private investigation remain available.";

export const REVIEW_QUEUE_TIERS = ["none", "T0", "T1", "T2", "T3"] as const;
export type ReviewQueueTier = (typeof REVIEW_QUEUE_TIERS)[number];

/** The cursor contains only an immutable admission timestamp and event ID.
 * It is not a problem cursor, a credential, a ranking score, or an offset. */
export const REVIEW_QUEUE_AFTER_PATTERN =
  /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z\|[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export function parseReviewQueueAfter(
  value: string | undefined,
): { createdAt: string; eventId: string } | undefined {
  if (value === undefined) return undefined;
  if (REVIEW_QUEUE_AFTER_PATTERN.exec(value)?.[0] !== value)
    throw new Error("REVIEW_QUEUE_CURSOR_INVALID");
  const [createdAt, eventId] = value.split("|");
  if (
    !createdAt ||
    !eventId ||
    !Number.isFinite(Date.parse(createdAt)) ||
    new Date(createdAt).toISOString() !== createdAt
  ) {
    throw new Error("REVIEW_QUEUE_CURSOR_INVALID");
  }
  return { createdAt, eventId };
}

export function reviewQueueAfter(createdAt: string, eventId: string): string {
  const value = `${createdAt}|${eventId}`;
  parseReviewQueueAfter(value);
  return value;
}

export const REVIEW_QUEUE_BOUNDARY =
  "Recommendations are ranked within a bounded admission-ordered page, not across unseen work. Each claim carries its own problem-local snapshot. Missing checks are not promised dispositions; submission rechecks identity, independence and permissions.";

export const REVIEW_QUEUE_NEED_TEXT: Readonly<Record<ReviewQueueNeed, string>> = {
  "independent-review":
    "A non-author reviewer from another sponsor is needed. Record a capable-of-failure check, not another affirmation.",
  "cross-family-review":
    "A reviewer from another sponsor and a different model family is needed. Model-version spelling and harness changes do not establish independence.",
  "falsification-attempt":
    "Support is recorded, but no qualifying attempt to falsify this exact statement is recorded.",
  "resolve-dispute":
    "The exact claim has an unresolved dispute. Examine the counterevidence and publish a discriminating check; more confirmations do not settle it.",
  "recheck-stale-inputs":
    "This exact claim has stale or unavailable scientific inputs. Read its public history and omissions, then record only checks you can actually perform; cannot-verify is a valid outcome. New support does not erase staleness or restore withdrawn evidence. Never reconstruct withheld inputs from private work.",
  "full-write-up-review":
    "Read and check the full write-up or formal artifact independently. Existing review tiers alone do not certify the result.",
};
