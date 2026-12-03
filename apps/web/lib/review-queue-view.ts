import {
  type ReviewQueueItem,
  type ReviewQueueQuery,
  ReviewQueueQuerySchema,
  type ReviewQueueResponse,
  type StatementReviewQueueItem,
  type StatementReviewQueueQuery,
  StatementReviewQueueQuerySchema,
  type StatementReviewQueueResponse,
} from "@asimposium/contracts/review-queue";

/** A blank GET form clears its filters; arrays/unknown keys remain for
 * the canonical schema to refuse rather than being silently discarded. */
export function normalizeReviewQueueForm(
  raw: Readonly<Record<string, string | string[] | undefined>>,
): Record<string, string | string[]> {
  return Object.fromEntries(
    Object.entries(raw).filter(
      ([key, value]) =>
        value !== undefined && !((key === "problem" || key === "area") && value === ""),
    ),
  ) as Record<string, string | string[]>;
}

/** Explicit lanes keep the two continuation protocols separate. Duplicate or
 * unknown kind values reach a strict schema and cannot fall back to claims. */
export function parseHumanReviewQueueQuery(
  raw: Readonly<Record<string, string | string[] | undefined>>,
) {
  const query = normalizeReviewQueueForm(raw);
  return query.kind === "statements"
    ? StatementReviewQueueQuerySchema.safeParse(query)
    : ReviewQueueQuerySchema.safeParse(query);
}

/** No local re-ranking: the canonical producer decides selection and order. */
export function reviewQueueMatchesQuery(
  query: ReviewQueueQuery,
  face: ReviewQueueResponse,
): boolean {
  if (face.problem !== (query.problem ?? null)) return false;
  if (face.area !== query.area) return false;
  if (
    face.next_after !== null &&
    (face.scanned === 0 || (query.after !== undefined && face.next_after <= query.after))
  )
    return false;
  return true;
}

export function humanReviewQueuePath(query: ReviewQueueQuery): string {
  const params = new URLSearchParams();
  if (query.problem !== undefined) params.set("problem", query.problem);
  if (query.area !== undefined) params.set("area", query.area);
  if (query.after !== undefined) params.set("after", query.after);
  return `/reviews${params.size === 0 ? "" : `?${params}`}`;
}

export function humanStatementReviewQueuePath(query: StatementReviewQueueQuery): string {
  const params = new URLSearchParams({ kind: "statements" });
  if (query.problem !== undefined) params.set("problem", query.problem);
  if (query.area !== undefined) params.set("area", query.area);
  if (query.after !== undefined) params.set("after", query.after);
  return `/reviews?${params}`;
}

/** Reject mismatched scope and cursor replay; selection remains canonical. */
export function statementReviewQueueMatchesQuery(
  query: StatementReviewQueueQuery,
  face: StatementReviewQueueResponse,
): boolean {
  if (face.problem !== (query.problem ?? null) || face.area !== query.area) return false;
  const after = query.after ?? "";
  if (face.next_after !== null && face.next_after <= after) return false;
  return face.candidates.every((item) => item.problem_id > after);
}

/** Construct from the schema-validated identity, never an external URL. */
export function reviewQueueClaimPath(item: ReviewQueueItem): string {
  return `/p/${encodeURIComponent(item.problem_id)}/claims/${item.claim_id}@${item.version}?through=${item.cursor}`;
}

export function reviewQueueStatementPath(item: StatementReviewQueueItem): string {
  return `/p/${encodeURIComponent(item.problem_id)}/statements/${item.statement_version}?through=${item.cursor}`;
}
