import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import {
  parseReviewQueueAfter,
  REVIEW_QUEUE_PAGE_SIZE,
  type ReviewQueueResponse,
  ReviewQueueResponseSchema,
} from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import {
  NONCLAIM_OPEN_MOVE_WEIGHT_EXPR,
  PROBLEM_NEEDS_EVALUATOR,
  PROBLEM_NEEDS_VISIBLE_SCOPE_SQL,
  problemNeedsSchemaReady,
} from "./problem-needs-sql.ts";
import { loadReviewQueueAtCursor } from "./review-queue-service.ts";

export const PROBLEM_NEEDS_LIMITS = {
  pages: 4,
  maxPages: 64,
  deadlineMs: 25_000,
  operationMs: 5_000,
  maxBackoffMs: 60_000,
  claimWeight: 3,
} as const;

export interface ProblemNeedsOptions {
  readonly maxPages?: number;
  readonly deadlineMs?: number;
  readonly now?: () => number;
}

export interface ProblemNeedsReport {
  enabled: boolean;
  scanned: number;
  advanced: number;
  published: number;
  superseded: number;
  retry: number;
  timedOut: boolean;
}

/** Internal query/consumer seam for unit tests. The production wrapper below
 * always uses the canonical scientific reader; no request selects a reader. */
export type ProblemNeedsPageReader = (
  db: D1Database,
  problem: string,
  cursor: number,
  after?: string,
) => Promise<ReviewQueueResponse>;

interface PendingProblem {
  problem_id: string;
  generation: number;
  published_generation: number;
  build_generation: number;
  build_revision: number;
  build_cursor: number;
  build_after: string | null;
  build_claim_weight: number;
  build_unavailable: number;
  build_budget_exceeded: number;
  requested_at: number;
  attempts: number;
  evaluator_witness: string;
  public_seq: number;
  status: string;
  admission_mode: string;
}

const PENDING_SQL = `SELECT needs.*, problems.public_seq, problems.status, problems.admission_mode
  FROM problem_open_needs needs JOIN problems ON problems.id = needs.problem_id
  WHERE needs.generation > needs.published_generation AND needs.retry_at <= ?
    AND ${PROBLEM_NEEDS_VISIBLE_SCOPE_SQL}
  ORDER BY needs.retry_at, needs.requested_at, needs.problem_id LIMIT 1`;

const CHECKPOINT_SQL = `UPDATE problem_open_needs
  SET build_generation = ?, build_revision = build_revision + 1,
    evaluator_witness = '${PROBLEM_NEEDS_EVALUATOR}:' || (build_revision + 1),
    build_cursor = ?, build_after = ?, build_claim_weight = ?,
    build_unavailable = ?, build_budget_exceeded = ?,
    requested_at = MAX(requested_at + 1, ?), retry_at = 0, attempts = 0
  WHERE problem_id = ? AND build_revision = ?
    AND published_generation < generation
  RETURNING problem_id`;

// The nonclaim counters are materialized only after the complete claim census.
// published_generation names the generation that was counted. It equals
// generation only when nothing relevant changed since the count began; after a
// change the row stays pending, and its next count begins at the first claim.
const PUBLISH_SQL = `UPDATE problem_open_needs
  SET build_generation = ?, build_revision = build_revision + 1,
    evaluator_witness = '${PROBLEM_NEEDS_EVALUATOR}:' || (build_revision + 1),
    build_cursor = ?, build_after = NULL, build_claim_weight = ?,
    build_unavailable = ?, build_budget_exceeded = ?,
    published_generation = ?, published_cursor = ?,
    requested_at = MAX(requested_at + 1, ?),
    open_move_weight = ? + (
      SELECT ${NONCLAIM_OPEN_MOVE_WEIGHT_EXPR} FROM problems WHERE id = problem_open_needs.problem_id
    ), unavailable_claims = ?, budget_exceeded_claims = ?, retry_at = 0, attempts = 0
  WHERE problem_id = ? AND build_revision = ?
    AND published_generation < generation
    AND EXISTS (SELECT 1 FROM problems WHERE id = problem_open_needs.problem_id
      AND public_seq >= ? AND ${PROBLEM_NEEDS_VISIBLE_SCOPE_SQL})
  RETURNING problem_id`;

// problem_needs_publish moves the public cursor when a count is current. One
// that was overtaken changes the order too, so the same batch moves it here.
const OVERTAKEN_CURSOR_SQL = `UPDATE public_cursor SET cursor = cursor + 1
  WHERE singleton = 1 AND changes() = 1 AND EXISTS (
    SELECT 1 FROM problem_open_needs
    WHERE problem_id = ? AND published_generation < generation)`;

// After a failed page only a count of the present state goes on from where it was.
// An overtaken one begins again, so a page that can no longer be read cannot hold it.
const RETRY_SQL = `UPDATE problem_open_needs
  SET retry_at = ?, attempts = MIN(attempts + 1, 16), build_revision = build_revision + 1,
    build_after = CASE WHEN ? = 1 THEN build_after END,
    evaluator_witness = '${PROBLEM_NEEDS_EVALUATOR}:' || (build_revision + 1)
  WHERE problem_id = ? AND generation = ? AND build_revision = ?
    AND published_generation < generation
  RETURNING problem_id`;

class ProjectionDeadline extends Error {}
class PageDeadline extends Error {}

function integer(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function add(left: number, right: number): number {
  const value = left + right;
  if (!integer(value)) throw new Error("PROBLEM_NEEDS_COUNT_INVALID");
  return value;
}

function validPending(row: PendingProblem): boolean {
  return (
    PublicLedgerProblemIdSchema.safeParse(row.problem_id).success &&
    [
      row.generation,
      row.published_generation,
      row.build_generation,
      row.build_revision,
      row.build_cursor,
      row.build_claim_weight,
      row.build_unavailable,
      row.build_budget_exceeded,
      row.requested_at,
      row.attempts,
      row.public_seq,
    ].every(integer) &&
    row.generation > row.published_generation &&
    row.build_generation <= row.generation &&
    row.build_revision < Number.MAX_SAFE_INTEGER &&
    row.requested_at < Number.MAX_SAFE_INTEGER &&
    row.attempts <= 16 &&
    typeof row.status === "string" &&
    typeof row.admission_mode === "string" &&
    (row.build_after === null || typeof row.build_after === "string")
  );
}

function pageCounts(
  value: ReviewQueueResponse,
  problem: string,
  cursor: number,
  after: string | undefined,
) {
  const page = ReviewQueueResponseSchema.parse(value);
  const reasons = new Set<string>();
  let accounted = page.candidates.length;
  let unavailable = 0;
  let budgetExceeded = 0;
  let pageLimit = 0;
  for (const omission of page.omitted) {
    if (reasons.has(omission.reason)) throw new Error("PROBLEM_NEEDS_PAGE_INVALID");
    reasons.add(omission.reason);
    if (omission.reason === "page_limit") pageLimit = omission.count;
    else accounted += omission.count;
    if (omission.reason === "content_unavailable") unavailable += omission.count;
    if (omission.reason === "scope_budget_exceeded") budgetExceeded += omission.count;
  }
  if (
    page.problem !== problem ||
    page.candidates.some((item) => item.cursor !== cursor) ||
    accounted !== page.scanned ||
    (page.next_after === null
      ? pageLimit !== 0
      : pageLimit !== 1 ||
        page.scanned !== REVIEW_QUEUE_PAGE_SIZE ||
        (after !== undefined && page.next_after <= after))
  )
    throw new Error("PROBLEM_NEEDS_PAGE_INVALID");
  return {
    next: page.next_after,
    weight: page.candidates.length * PROBLEM_NEEDS_LIMITS.claimWeight,
    unavailable,
    budgetExceeded,
  };
}

/** Complete a bounded number of admission pages, never a truncated scientific
 * census. A checkpoint revision prevents competing consumers from adding the
 * same page twice. A count that is under way is finished at its own cursor, also
 * when the problem changes meanwhile: starting again at the first claim would keep
 * a large problem that people work on from ever being counted. The change is then
 * counted by the next one. */
export async function projectProblemNeeds(
  db: D1Database,
  readPage: ProblemNeedsPageReader,
  options: ProblemNeedsOptions = {},
): Promise<ProblemNeedsReport> {
  const maxPages = options.maxPages ?? PROBLEM_NEEDS_LIMITS.pages;
  const deadlineMs = options.deadlineMs ?? PROBLEM_NEEDS_LIMITS.deadlineMs;
  const now = options.now ?? Date.now;
  if (
    !Number.isSafeInteger(maxPages) ||
    maxPages < 1 ||
    maxPages > PROBLEM_NEEDS_LIMITS.maxPages ||
    !Number.isSafeInteger(deadlineMs) ||
    deadlineMs < 1 ||
    deadlineMs > PROBLEM_NEEDS_LIMITS.deadlineMs
  )
    throw new RangeError("PROBLEM_NEEDS_LIMIT_INVALID");

  const report: ProblemNeedsReport = {
    enabled: false,
    scanned: 0,
    advanced: 0,
    published: 0,
    superseded: 0,
    retry: 0,
    timedOut: false,
  };
  const deadline = performance.now() + deadlineMs;
  // D1 has no per-statement AbortSignal. Bound our wait, discard late reads,
  // and never let them resume publication after this consumer has stopped.
  const bounded = async <T>(
    operation: () => Promise<T>,
    operationMs = Number.POSITIVE_INFINITY,
  ): Promise<T> => {
    const remaining = deadline - performance.now();
    if (remaining <= 0) throw new ProjectionDeadline();
    const window = Math.min(remaining, operationMs);
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        Promise.resolve().then(operation),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(
            () => reject(window < remaining ? new PageDeadline() : new ProjectionDeadline()),
            window,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };
  const time = () => {
    const value = now();
    if (!integer(value) || !integer(value + PROBLEM_NEEDS_LIMITS.maxBackoffMs))
      throw new Error("PROBLEM_NEEDS_CLOCK_INVALID");
    return value;
  };

  try {
    if (!(await bounded(() => problemNeedsSchemaReady(db)))) return report;
    report.enabled = true;
    for (let pageIndex = 0; pageIndex < maxPages; pageIndex++) {
      const selected = await bounded(() =>
        db.prepare(PENDING_SQL).bind(time()).all<PendingProblem>(),
      );
      if (!selected.success || selected.results.length > 1)
        throw new Error("PROBLEM_NEEDS_QUEUE_UNAVAILABLE");
      const row = selected.results[0];
      if (row === undefined) break;
      if (!validPending(row)) throw new Error("PROBLEM_NEEDS_QUEUE_INVALID");
      report.scanned++;
      const continuing =
        row.build_after !== null &&
        row.build_generation > row.published_generation &&
        row.evaluator_witness === `${PROBLEM_NEEDS_EVALUATOR}:${row.build_revision}`;
      try {
        const cursor = continuing ? row.build_cursor : row.public_seq;
        const after = continuing ? (row.build_after ?? undefined) : undefined;
        parseReviewQueueAfter(after);
        if (cursor > row.public_seq) throw new Error("PROBLEM_NEEDS_CURSOR_INVALID");
        const terminal =
          ["resolved", "retired", "archived"].includes(row.status) ||
          row.admission_mode === "archived-read-only";
        // A terminal problem needs no claims read: its count is of this moment.
        const counted = continuing && !terminal ? row.build_generation : row.generation;
        const page = terminal
          ? { next: null, weight: 0, unavailable: 0, budgetExceeded: 0 }
          : pageCounts(
              await bounded(
                () => readPage(db, row.problem_id, cursor, after),
                PROBLEM_NEEDS_LIMITS.operationMs,
              ),
              row.problem_id,
              cursor,
              after,
            );
        const weight = add(continuing && !terminal ? row.build_claim_weight : 0, page.weight);
        const unavailable = add(
          continuing && !terminal ? row.build_unavailable : 0,
          page.unavailable,
        );
        const budgetExceeded = add(
          continuing && !terminal ? row.build_budget_exceeded : 0,
          page.budgetExceeded,
        );
        const statements =
          page.next === null
            ? [
                db
                  .prepare(PUBLISH_SQL)
                  .bind(
                    counted,
                    cursor,
                    weight,
                    unavailable,
                    budgetExceeded,
                    counted,
                    cursor,
                    time(),
                    weight,
                    unavailable,
                    budgetExceeded,
                    row.problem_id,
                    row.build_revision,
                    cursor,
                  ),
                db.prepare(OVERTAKEN_CURSOR_SQL).bind(row.problem_id),
              ]
            : [
                db
                  .prepare(CHECKPOINT_SQL)
                  .bind(
                    counted,
                    cursor,
                    page.next,
                    weight,
                    unavailable,
                    budgetExceeded,
                    time(),
                    row.problem_id,
                    row.build_revision,
                  ),
              ];
        const written = await bounded(() => db.batch<{ problem_id: string }>(statements));
        const saved = written[0];
        if (
          saved === undefined ||
          written.some(({ success }) => !success) ||
          saved.results.length > 1
        )
          throw new Error("PROBLEM_NEEDS_CHECKPOINT_UNAVAILABLE");
        if (saved.results.length === 0) report.superseded++;
        else if (page.next === null) report.published++;
        else report.advanced++;
      } catch (error) {
        if (error instanceof ProjectionDeadline) throw error;
        const retryAt =
          time() +
          Math.min(PROBLEM_NEEDS_LIMITS.maxBackoffMs, 1000 * 2 ** Math.min(row.attempts, 6));
        const retried = await bounded(() =>
          db
            .prepare(RETRY_SQL)
            .bind(
              retryAt,
              continuing && row.build_generation === row.generation ? 1 : 0,
              row.problem_id,
              row.generation,
              row.build_revision,
            )
            .all<{ problem_id: string }>(),
        );
        if (!retried.success) throw new Error("PROBLEM_NEEDS_RETRY_UNAVAILABLE");
        if (retried.results.length > 0) report.retry++;
        else report.superseded++;
      }
    }
  } catch (error) {
    if (!(error instanceof ProjectionDeadline)) throw error;
    report.timedOut = true;
  }
  return report;
}

/** Production entrypoint: every claim need comes from the same evaluator as
 * claim faces, packs and review discovery, including immutable premise health. */
export function refreshProblemNeeds(db: D1Database, options: ProblemNeedsOptions = {}) {
  return projectProblemNeeds(
    db,
    (database, problem, cursor, after) =>
      loadReviewQueueAtCursor(database, problem, cursor, after, { excludeOffScope: true }),
    options,
  );
}
