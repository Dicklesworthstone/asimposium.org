import type { ReviewQueueQuery } from "@asimposium/contracts/review-queue";
import { parseReviewQueueAfter, REVIEW_QUEUE_PAGE_SIZE } from "@asimposium/contracts/review-queue";
import type { D1Database, D1PreparedStatement, D1Result } from "@cloudflare/workers-types";
import { checkedD1Rows, hiddenByContentControlSql } from "../krater/public-content";
import type { ReviewAdmission } from "./review-queue-read";
import {
  REVIEW_QUEUE_AREA_DISCOVERY_SQL,
  REVIEW_QUEUE_DISCOVERY_SQL,
  REVIEW_QUEUE_PROBLEM_DISCOVERY_SQL,
  reviewQueueSnapshotSql,
} from "./review-queue-sql";

/** A captured problem cursor, supplied by a session/next reader, never a
 * public queue parameter. It must not be inferred from a returned candidate:
 * even a wholly filtered first page needs to retain this same cut. */
export interface ReviewQueueSnapshot {
  readonly problemId: string;
  readonly through: number;
  /** Internal known-URL read only, never global discovery or a public query.
   * The session caller has already established ownership and membership. */
  readonly includeUnlisted?: boolean;
  /** Internal global recommendation selection at a captured cut. Direct
   * problem collaboration retains off-scope science and its visible notice. */
  readonly excludeOffScope?: boolean;
  /** Internal review-only selection before the admission budget. This is not
   * review authority; immutable authorship and canonical science are rechecked.
   * A caller with a due-refutation source must retain previously reviewed work. */
  readonly nomination?: {
    readonly reviewer: { readonly fellowId: string; readonly sponsorId: string };
    readonly excludeReviewed: boolean;
  };
  /** An accepted private assignment can name a target beyond the ordinary
   * page budget. Only its current exact version at this cut may be nominated. */
  readonly exactTarget?: { readonly claimId: string; readonly version: number };
}

export function reviewQueueExcludesOffScope(
  query: ReviewQueueQuery,
  snapshot?: ReviewQueueSnapshot,
): boolean {
  return (
    query.area !== undefined ||
    snapshot?.excludeOffScope === true ||
    (snapshot === undefined && query.problem === undefined)
  );
}

export const REVIEW_QUEUE_SNAPSHOT_HEAD_SQL = `SELECT id, public_seq FROM problems
  WHERE id = ? AND unlisted = 0
    AND status NOT IN ('private-draft', 'resolved', 'retired', 'archived')`;
export const REVIEW_QUEUE_KNOWN_PROBLEM_HEAD_SQL = `SELECT id, public_seq FROM problems
  WHERE id = ? AND unlisted IN (0, 1)
    AND status NOT IN ('private-draft', 'resolved', 'retired', 'archived')
    AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}`;

/** The read worked and this problem offers no reviews: it is finished, archived, private or
 * hidden. Its message does not say which, so that a hidden problem looks like any other. */
export class ReviewQueueClosedError extends Error {
  constructor() {
    super("REVIEW_QUEUE_CLOSED");
    this.name = "ReviewQueueClosedError";
  }
}

export interface PreparedReviewAdmissions {
  readonly statements: readonly D1PreparedStatement[];
  decode(results: readonly D1Result<unknown>[]): ReviewAdmission[];
}

/**
 * Prepare the admission-window query statements and fail-closed decoder so
 * callers (such as post-evaluation revalidation) can fuse admission checks with
 * selected-metadata rechecks inside a single atomic D1 batch.
 */
export function prepareReviewAdmissions(
  db: D1Database,
  query: ReviewQueueQuery,
  snapshot?: ReviewQueueSnapshot,
): PreparedReviewAdmissions {
  const nomination = snapshot?.nomination;
  const reviewer = nomination?.reviewer;
  const exactTarget = snapshot?.exactTarget;
  const identifier = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}(?![\s\S])/;
  if (
    snapshot !== undefined &&
    (query.area !== undefined ||
      snapshot.problemId !== query.problem ||
      typeof snapshot.problemId !== "string" ||
      /^(?!.*--)[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.exec(snapshot.problemId)?.[0] !==
        snapshot.problemId ||
      !Number.isSafeInteger(snapshot.through) ||
      snapshot.through < 0 ||
      (snapshot.includeUnlisted !== undefined && typeof snapshot.includeUnlisted !== "boolean") ||
      (snapshot.excludeOffScope !== undefined && typeof snapshot.excludeOffScope !== "boolean") ||
      (snapshot.excludeOffScope === true && snapshot.includeUnlisted === true) ||
      (nomination !== undefined &&
        (!reviewer ||
          ![reviewer.fellowId, reviewer.sponsorId].every(
            (value) => typeof value === "string" && identifier.test(value),
          ) ||
          typeof nomination.excludeReviewed !== "boolean")) ||
      (exactTarget !== undefined &&
        (!exactTarget ||
          typeof exactTarget.claimId !== "string" ||
          !/^C-[0-9]{1,45}(?![\s\S])/.test(exactTarget.claimId) ||
          !Number.isSafeInteger(exactTarget.version) ||
          exactTarget.version < 1)))
  )
    throw new Error("REVIEW_QUEUE_SNAPSHOT_INVALID");

  const after = parseReviewQueueAfter(query.after);
  const bindings = [
    query.problem ?? null,
    query.problem ?? null,
    after?.createdAt ?? "",
    after?.createdAt ?? "",
    after?.eventId ?? "",
    REVIEW_QUEUE_PAGE_SIZE + 1,
  ];
  const excludeOffScope = reviewQueueExcludesOffScope(query, snapshot);
  const statements: D1PreparedStatement[] =
    snapshot === undefined
      ? [
          db
            .prepare(
              query.area !== undefined
                ? REVIEW_QUEUE_AREA_DISCOVERY_SQL
                : excludeOffScope
                  ? REVIEW_QUEUE_DISCOVERY_SQL
                  : REVIEW_QUEUE_PROBLEM_DISCOVERY_SQL,
            )
            .bind(...(query.area === undefined ? bindings : [query.area, ...bindings])),
        ]
      : [
          // Capture current privacy and publication boundaries with the admissions.
          // A missing, hidden or future cut is unavailable, not an empty queue.
          db
            .prepare(
              snapshot.includeUnlisted === true
                ? REVIEW_QUEUE_KNOWN_PROBLEM_HEAD_SQL
                : REVIEW_QUEUE_SNAPSHOT_HEAD_SQL,
            )
            .bind(snapshot.problemId),
          db
            .prepare(reviewQueueSnapshotSql(snapshot))
            .bind(
              snapshot.through,
              snapshot.problemId,
              snapshot.through,
              ...(reviewer ? [reviewer.fellowId, reviewer.sponsorId] : []),
              ...(nomination?.excludeReviewed && reviewer ? [reviewer.fellowId] : []),
              ...(exactTarget ? [exactTarget.claimId, exactTarget.version] : []),
              ...bindings,
            ),
        ];

  return {
    statements,
    decode(results: readonly D1Result<unknown>[]): ReviewAdmission[] {
      let rows: unknown;
      if (snapshot === undefined) {
        if (results.length !== 1 || !results[0]) {
          throw new Error("REVIEW_QUEUE_READ_FAILED");
        }
        rows = checkedD1Rows(results[0] as D1Result<ReviewAdmission>, "REVIEW_QUEUE_READ_FAILED");
      } else {
        if (
          results.length !== 2 ||
          results.some(
            (part) =>
              !part ||
              (part as { success?: boolean }).success === false ||
              !Array.isArray(part.results),
          )
        ) {
          throw new Error("REVIEW_QUEUE_SNAPSHOT_UNAVAILABLE");
        }
        const heads = results[0]?.results;
        if (heads?.length === 0) throw new ReviewQueueClosedError();
        const head = heads?.[0] as { id?: unknown; public_seq?: unknown } | undefined;
        if (
          !Array.isArray(heads) ||
          heads.length !== 1 ||
          head?.id !== snapshot.problemId ||
          typeof head.public_seq !== "number" ||
          !Number.isSafeInteger(head.public_seq) ||
          head.public_seq < snapshot.through
        ) {
          throw new Error("REVIEW_QUEUE_SNAPSHOT_UNAVAILABLE");
        }
        rows = results[1]?.results;
      }
      if (!Array.isArray(rows) || rows.length > REVIEW_QUEUE_PAGE_SIZE + 1) {
        throw new Error("REVIEW_QUEUE_DISCOVERY_INVALID");
      }
      if (
        snapshot !== undefined &&
        rows.some(
          (row) =>
            row === null ||
            typeof row !== "object" ||
            row.problem_id !== snapshot.problemId ||
            row.cursor !== snapshot.through ||
            (exactTarget !== undefined &&
              (row.claim_id !== exactTarget.claimId || row.version !== exactTarget.version)),
        )
      ) {
        throw new Error("REVIEW_QUEUE_SNAPSHOT_INVALID");
      }
      return rows as ReviewAdmission[];
    },
  };
}

export async function readReviewAdmissions(
  db: D1Database,
  query: ReviewQueueQuery,
  snapshot?: ReviewQueueSnapshot,
): Promise<ReviewAdmission[]> {
  const prepared = prepareReviewAdmissions(db, query, snapshot);
  if (snapshot === undefined) {
    const first = prepared.statements[0];
    if (!first) throw new Error("REVIEW_QUEUE_READ_FAILED");
    return prepared.decode([await first.all<ReviewAdmission>()]);
  }
  return prepared.decode(await db.batch([...prepared.statements]));
}
