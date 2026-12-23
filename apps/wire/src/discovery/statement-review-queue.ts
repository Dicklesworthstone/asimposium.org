import {
  REVIEW_QUEUE_SCHEMA_ID,
  STATEMENT_REVIEW_QUEUE_BOUNDARY,
  STATEMENT_REVIEW_QUEUE_PAGE_SIZE,
  type StatementReviewQueueItem,
  StatementReviewQueueQuerySchema,
  type StatementReviewQueueResponse,
  StatementReviewQueueResponseSchema,
} from "@asimposium/contracts/review-queue";
import { statementVersionPath } from "@asimposium/contracts/statements";
import type { D1Database } from "@cloudflare/workers-types";
import { PassingReadError } from "../http/passing-read.ts";
import { eventContentHiddenSql } from "../krater/public-content.ts";
import { PUBLIC_EVENT_CONTENT_MAX_BYTES } from "../ledger/citation-read-integrity.ts";
import { readPublishedProblemFormulations } from "../ledger/problem-formulation-read.ts";
import { offScopeProblemSql } from "./public-scope.ts";

interface StatementAdmission {
  readonly problem_id: string;
  readonly cursor: number;
  readonly statement_version: number;
  readonly event_id: string;
  readonly seq: number;
  readonly payload_sha256: string;
}

/** Select the latest publication before checking its present availability.
 * A hidden or withdrawn current statement must never resurrect an older one.
 * Scope and content controls precede LIMIT, including for the lookahead row,
 * so hidden-only areas do not expose counts or continuation identifiers. */
export const STATEMENT_REVIEW_ADMISSIONS_SQL = `SELECT p.id AS problem_id,
  p.public_seq AS cursor, p.current_statement_version AS statement_version,
  e.id AS event_id, e.seq, e.payload_sha256
FROM problems p JOIN events e ON e.id = (
  SELECT source.id FROM events source WHERE source.problem_id = p.id
    AND source.object_id = p.id AND source.object_kind = 'problem'
    AND source.type IN ('problem.admitted', 'problem.statement-revised')
    AND source.seq <= p.public_seq ORDER BY source.seq DESC LIMIT 1
)
JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
  AND c.redacted_at IS NULL
  AND length(CAST(c.payload_json AS BLOB)) <= ${PUBLIC_EVENT_CONTENT_MAX_BYTES}
WHERE p.status = 'sharpening' AND p.unlisted = 0
  AND p.admission_mode <> 'archived-read-only'
  AND e.object_version = p.current_statement_version
  AND NOT ${eventContentHiddenSql("e")}
  AND NOT ${offScopeProblemSql("p.id", "p.public_seq")}
  AND (? IS NULL OR p.id = ?)
  AND (? IS NULL OR EXISTS (SELECT 1 FROM json_each(p.areas) area WHERE area.value = ?))
  AND p.id > ?
ORDER BY p.id COLLATE BINARY LIMIT ?`;

function positiveInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

/** Independent statement review opens the claims board; it is not a claim
 * disposition or a grant of review authority. Claim pack readers never call
 * this lane and retain their own captured admission protocol. */
export async function loadStatementReviewQueue(
  db: D1Database,
  input: unknown,
): Promise<StatementReviewQueueResponse> {
  const query = StatementReviewQueueQuerySchema.parse(input);
  const readAdmissions = async (): Promise<StatementAdmission[]> => {
    const result = await db
      .prepare(STATEMENT_REVIEW_ADMISSIONS_SQL)
      .bind(
        query.problem ?? null,
        query.problem ?? null,
        query.area ?? null,
        query.area ?? null,
        query.after ?? "",
        STATEMENT_REVIEW_QUEUE_PAGE_SIZE + 1,
      )
      .all<StatementAdmission>();
    if (
      !result.success ||
      !Array.isArray(result.results) ||
      result.results.length > STATEMENT_REVIEW_QUEUE_PAGE_SIZE + 1
    )
      throw new Error("STATEMENT_REVIEW_ADMISSIONS_UNAVAILABLE");
    let previous = query.after ?? "";
    for (const row of result.results) {
      if (
        typeof row.problem_id !== "string" ||
        row.problem_id <= previous ||
        (query.problem !== undefined && row.problem_id !== query.problem) ||
        !positiveInteger(row.cursor) ||
        !positiveInteger(row.statement_version) ||
        !positiveInteger(row.seq) ||
        row.seq > row.cursor ||
        typeof row.event_id !== "string" ||
        typeof row.payload_sha256 !== "string"
      )
        throw new Error("STATEMENT_REVIEW_ADMISSIONS_INVALID");
      previous = row.problem_id;
    }
    return result.results;
  };

  const admissions = await readAdmissions();
  const page = admissions.slice(0, STATEMENT_REVIEW_QUEUE_PAGE_SIZE);
  const targets = page.map((row) => ({ problem_id: row.problem_id, through: row.cursor }));
  const formulations = await readPublishedProblemFormulations(db, targets);
  const candidates: StatementReviewQueueItem[] = [];
  let unavailable = 0;
  for (const row of page) {
    const source = formulations.get(row.problem_id);
    if (
      source === undefined ||
      source.source_sponsor_id === undefined ||
      source.source_fellow_id === undefined ||
      source.problem.current_statement_version !== row.statement_version ||
      source.publication.event_id !== row.event_id ||
      source.publication.seq !== row.seq ||
      source.publication.payload_sha256 !== row.payload_sha256
    ) {
      unavailable++;
      continue;
    }
    candidates.push({
      problem_id: row.problem_id,
      statement_version: row.statement_version,
      cursor: row.cursor,
      title: source.problem.title,
      statement: source.problem.statement,
      falsifier: source.problem.falsifier,
      author_fellow_id: source.source_fellow_id,
      author_sponsor_id: source.source_sponsor_id,
      publication: source.publication,
      read_url: statementVersionPath(row.problem_id, row.statement_version, "md", {
        through: row.cursor,
      }),
      ...(source.screening_notice === undefined
        ? {}
        : { screening_notice: source.screening_notice }),
    });
  }

  // Recheck both immutable bytes and the whole bounded admission identity,
  // including lookahead. Revision, clear review, reclassification, hiding and
  // source withdrawal invalidate this read before any cached 304 can be sent.
  const currentFormulations = await readPublishedProblemFormulations(db, targets);
  if (
    page.some(
      (row) =>
        JSON.stringify(currentFormulations.get(row.problem_id)) !==
        JSON.stringify(formulations.get(row.problem_id)),
    ) ||
    JSON.stringify(await readAdmissions()) !== JSON.stringify(admissions)
  )
    throw new PassingReadError("STATEMENT_REVIEW_SCOPE_CHANGED");

  const next = admissions.length > page.length ? (page.at(-1)?.problem_id ?? null) : null;
  return StatementReviewQueueResponseSchema.parse({
    schema: REVIEW_QUEUE_SCHEMA_ID,
    kind: "statements",
    policy: "statement-review-discovery-v1",
    problem: query.problem ?? null,
    ...(query.area === undefined ? {} : { area: query.area }),
    candidates,
    scanned: page.length,
    next_after: next,
    selection_boundary: STATEMENT_REVIEW_QUEUE_BOUNDARY,
    omitted: [
      ...(unavailable === 0 ? [] : [{ reason: "content_unavailable", count: unavailable }]),
      ...(next === null ? [] : [{ reason: "page_limit", count: 1 }]),
    ],
  });
}
