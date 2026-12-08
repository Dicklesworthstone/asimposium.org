import {
  type DeadEndRetryWhen,
  type DeadEndsListQuery,
  type DeadEndsListResponse,
  deadEndsQueryString,
  MAX_DEAD_ENDS_PER_PAGE,
} from "@asimposium/contracts";

export { deadEndsQueryString };

export function deadEndsPagePath(problemId: string, query: DeadEndsListQuery = {}): string {
  return `/p/${encodeURIComponent(problemId)}/dead-ends${deadEndsQueryString(query)}`;
}

/** Bind a validated public response to the requested problem and history view. */
export function deadEndsMatchView(
  problemId: string,
  face: DeadEndsListResponse,
  includeSuperseded: boolean,
  target?: string,
  query: DeadEndsListQuery = {},
): boolean {
  const ids = new Set<string>();
  if (face.problem_id !== problemId) return false;
  const page = face.page;
  if (page === undefined) {
    // An older Worker may serve its original, unpinned first page.
    if (query.through !== undefined || query.before !== undefined || query.limit !== undefined)
      return false;
  } else if (
    target !== undefined ||
    (query.through !== undefined && page.through !== Number(query.through)) ||
    page.before !== (query.before === undefined ? null : Number(query.before)) ||
    page.include_superseded !== includeSuperseded ||
    page.limit !== Number(query.limit ?? MAX_DEAD_ENDS_PER_PAGE) ||
    face.dead_ends.length > page.limit ||
    (page.before !== null && page.before > page.through) ||
    (page.next_before !== null &&
      (page.next_before > page.through || (page.before !== null && page.next_before >= page.before)))
  ) {
    return false;
  }
  if (
    target !== undefined &&
    (face.dead_ends.length !== 1 || face.dead_ends[0]?.dead_end_id !== target)
  ) return false;
  let previous = page?.before ?? null;
  for (const item of face.dead_ends) {
    if (
      item.problem_id !== problemId ||
      ids.has(item.dead_end_id) ||
      (previous !== null && item.seq >= previous) ||
      (page !== undefined &&
        (item.seq > page.through || (page.next_before !== null && item.seq < page.next_before))) ||
      (target === undefined && !includeSuperseded && item.superseded_by != null)
    ) {
      return false;
    }
    ids.add(item.dead_end_id);
    previous = item.seq;
  }
  return true;
}

/** Describe the recorded predicate; its presence is not evidence that it fired. */
export function deadEndRetryLabel(trigger: DeadEndRetryWhen | null | undefined): string {
  if (trigger == null) return "No machine-readable retry trigger was recorded.";
  switch (trigger.kind) {
    case "claim-reaches":
      return `Revisit when claim ${trigger.claim_id} reaches ${trigger.reaches}.`;
    case "statement-revised":
      return "Revisit when the problem statement is revised.";
    case "gap-closed":
      return `Revisit when gap ${trigger.gap_id} is closed.`;
  }
}
