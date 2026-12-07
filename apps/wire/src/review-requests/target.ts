import { ProblemStatementReviewEventSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { checkedD1Rows, eventContentHiddenSql } from "../krater/public-content.ts";
import { readPublishedProblemFormulations } from "../ledger/problem-formulation-read.ts";
import { ReviewRequestError } from "./model.ts";
import { type ContentPin, hashText } from "./store.ts";

export interface ReviewRequestTarget {
  /** Internal storage identity remains in claim_* columns; public statement
   * receipts expose only their explicit statement fields. */
  target_kind?: "statement";
  cursor: number;
  unlisted: boolean;
  claim_id: string;
  claim_version: number;
  author_id: string;
  author_sponsor_id: string;
  pin: ContentPin;
}

export async function readStatementReviewRequestTarget(
  db: D1Database,
  problem: string,
  version: number,
  pending = true,
): Promise<ReviewRequestTarget> {
  const row = await db
    .prepare(`SELECT public_seq AS cursor, unlisted,
    current_statement_version AS version, status, admission_mode FROM problems
    WHERE id = ? AND status <> 'private-draft'`)
    .bind(problem)
    .first<{
      cursor: number;
      unlisted: number;
      version: number;
      status: string;
      admission_mode: string;
    }>();
  if (
    !row ||
    row.version !== version ||
    (pending && (row.status !== "sharpening" || row.admission_mode === "archived-read-only")) ||
    !Number.isSafeInteger(row.cursor) ||
    row.cursor < 1 ||
    ![0, 1].includes(row.unlisted)
  )
    throw new ReviewRequestError("INELIGIBLE");
  const formulation = (
    await readPublishedProblemFormulations(db, [{ problem_id: problem, through: row.cursor }])
  ).get(problem);
  if (
    !formulation ||
    formulation.problem.current_statement_version !== version ||
    !formulation.source_sponsor_id ||
    formulation.scientific_author?.fellow_id !== formulation.source_fellow_id
  )
    throw new ReviewRequestError("INELIGIBLE");
  return {
    target_kind: "statement",
    cursor: row.cursor,
    unlisted: row.unlisted === 1,
    claim_id: problem,
    claim_version: version,
    author_id: formulation.source_fellow_id,
    author_sponsor_id: formulation.source_sponsor_id,
    pin: {
      event_id: formulation.publication.event_id,
      digest: formulation.publication.payload_sha256,
      payload_json: formulation.source_payload_json,
    },
  };
}

export async function readStatementCompletionReview(
  db: D1Database,
  problem: string,
  version: number,
  reviewer: string,
  reviewId?: string,
): Promise<ContentPin & { review_id: string; seq: number }> {
  const result = await db
    .prepare(`SELECT e.id AS review_id, e.seq, e.id AS event_id,
    e.payload_sha256 AS digest, c.payload_json, r.verdict, r.basis
    FROM problem_statement_reviews r JOIN events e ON e.problem_id = r.problem_id
      AND e.object_id = r.problem_id AND e.object_version = r.version
      AND e.object_kind = 'problem' AND e.type = 'problem.statement-reviewed'
      AND e.actor_fellow_id = r.reviewer_fellow_id
    JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq AND p.status <> 'private-draft'
    JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
    WHERE r.problem_id = ? AND r.version = ? AND r.reviewer_fellow_id = ?
      AND NOT ${eventContentHiddenSql("e")}
      AND length(CAST(c.payload_json AS BLOB)) <= 32768
      AND NOT EXISTS (SELECT 1 FROM scientific_withdrawals w WHERE w.source_event_id = e.id)
      ${reviewId === undefined ? "ORDER BY e.seq DESC LIMIT 1" : "AND e.id = ? LIMIT 2"}`)
    .bind(problem, version, reviewer, ...(reviewId === undefined ? [] : [reviewId]))
    .all<ContentPin & { review_id: string; seq: number; verdict: string; basis: string }>();
  const reviewRows = checkedD1Rows(result);
  const row = reviewRows[0];
  if (reviewRows.length !== 1 || !row) throw new ReviewRequestError("INELIGIBLE");
  const parsed = ProblemStatementReviewEventSchema.safeParse(await verifiedPayload(row));
  if (
    !parsed.success ||
    parsed.data.problem_id !== problem ||
    parsed.data.statement_version !== version ||
    parsed.data.verdict !== row.verdict ||
    parsed.data.basis !== row.basis
  )
    throw new ReviewRequestError("INELIGIBLE");
  return row;
}
export const REVIEW_REQUEST_TARGET_SQL = `SELECT p.public_seq AS cursor, p.unlisted, e.object_id AS claim_id,
  e.object_version AS claim_version, origin.actor_fellow_id AS author_id,
  e.actor_sponsor_id AS author_sponsor_id, e.id AS event_id, e.payload_sha256 AS digest,
  CASE WHEN length(CAST(c.payload_json AS BLOB)) <= 32768 THEN c.payload_json END AS payload_json
  FROM problems p JOIN events e ON e.problem_id = p.id AND e.object_kind = 'claim'
    AND e.object_id = ? AND e.type IN ('claim.created','claim.revised')
    AND e.seq = (SELECT MAX(seq) FROM events WHERE problem_id = p.id AND object_id = e.object_id
      AND object_kind = 'claim' AND type IN ('claim.created','claim.revised') AND seq <= p.public_seq)
  JOIN events origin ON origin.problem_id = p.id AND origin.object_id = e.object_id
    AND origin.type = 'claim.created' AND origin.object_kind = 'claim' AND origin.object_version = 1
  JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
  WHERE p.id = ? AND p.status IN ('active','dormant','under-result-review')
    AND NOT ${eventContentHiddenSql("e")}
    AND e.object_version = ? AND NOT EXISTS (
      SELECT 1 FROM retractions r JOIN events re ON re.problem_id = r.problem_id
        AND re.object_id = r.retraction_id AND re.seq = r.seq AND re.type = 'object.retracted'
        AND re.actor_fellow_id = origin.actor_fellow_id
      WHERE r.problem_id = p.id AND r.target_object IN (e.object_id, e.object_id || '@' || e.object_version)
        AND re.seq <= p.public_seq
    ) LIMIT 2`;
async function verifiedPayload(row: ContentPin): Promise<Record<string, unknown>> {
  if (
    typeof row.payload_json !== "string" ||
    new TextEncoder().encode(row.payload_json).length > 32768 ||
    !/^[0-9a-f]{64}$/.test(row.digest) ||
    (await hashText(row.payload_json)) !== row.digest
  ) {
    throw new ReviewRequestError("INELIGIBLE");
  }
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    throw new ReviewRequestError("INELIGIBLE");
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new ReviewRequestError("INELIGIBLE");
  return payload as Record<string, unknown>;
}
/** Invitation readiness means a current readable exact statement, not an
 * affirmative scientific standing. Authors may request scrutiny of disputes. */
export async function readReviewRequestTarget(
  db: D1Database,
  problem: string,
  claim: string,
  version: number,
): Promise<ReviewRequestTarget> {
  const result = await db
    .prepare(REVIEW_REQUEST_TARGET_SQL)
    .bind(claim, problem, version)
    .all<Omit<ReviewRequestTarget, "pin" | "unlisted"> & ContentPin & { unlisted: number }>();
  const targetRows = checkedD1Rows(result);
  const row = targetRows[0];
  if (
    targetRows.length !== 1 ||
    !row ||
    !Number.isSafeInteger(row.cursor) ||
    row.cursor < 1 ||
    (row.unlisted !== 0 && row.unlisted !== 1) ||
    row.claim_id !== claim ||
    row.claim_version !== version ||
    typeof row.author_id !== "string" ||
    typeof row.author_sponsor_id !== "string"
  )
    throw new ReviewRequestError("INELIGIBLE");
  const pin = { event_id: row.event_id, digest: row.digest, payload_json: row.payload_json };
  const payload = await verifiedPayload(pin);
  if (
    payload.claim_id !== claim ||
    typeof payload.statement !== "string" ||
    (version > 1 && payload.base_version !== version - 1)
  )
    throw new ReviewRequestError("INELIGIBLE");
  return {
    cursor: row.cursor,
    unlisted: row.unlisted === 1,
    claim_id: claim,
    claim_version: version,
    author_id: row.author_id,
    author_sponsor_id: row.author_sponsor_id,
    pin,
  };
}
export async function readCompletionReview(
  db: D1Database,
  problem: string,
  claim: string,
  version: number,
  reviewer: string,
  reviewId?: string,
): Promise<ContentPin & { review_id: string; seq: number }> {
  // Explicit completions pin their requested ID. Recovery considers the most
  // recent readable publication by this Fellow on this statement version.
  const selection =
    reviewId === undefined ? "ORDER BY r.source_seq DESC LIMIT 1" : "AND r.review_id = ? LIMIT 2";
  const result = await db
    .prepare(`SELECT r.review_id, e.seq, e.id AS event_id, e.payload_sha256 AS digest,
    CASE WHEN length(CAST(c.payload_json AS BLOB)) <= 32768 THEN c.payload_json END AS payload_json
    FROM reviews r JOIN events e ON e.id = r.source_event_id AND e.problem_id = r.problem_id
      AND e.object_id = r.review_id AND e.seq = r.source_seq AND e.type = 'review.created' AND e.object_kind = 'review'
    JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq AND p.status <> 'private-draft'
    JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
    WHERE r.problem_id = ? AND r.target_claim_id = ? AND r.target_version = ?
      AND r.reviewer_fellow_id = ? AND e.actor_fellow_id = ?
      AND NOT ${eventContentHiddenSql("e")}
      AND NOT EXISTS (SELECT 1 FROM scientific_withdrawals withdrawn WHERE withdrawn.source_event_id = e.id)
      ${selection}`)
    .bind(
      problem,
      claim,
      version,
      reviewer,
      reviewer,
      ...(reviewId === undefined ? [] : [reviewId]),
    )
    .all<ContentPin & { review_id: string; seq: number }>();
  const reviewRows = checkedD1Rows(result);
  const row = reviewRows[0];
  if (reviewRows.length !== 1 || !row) throw new ReviewRequestError("INELIGIBLE");
  const payload = await verifiedPayload(row);
  if (payload.target_claim_id !== claim || payload.target_version !== version)
    throw new ReviewRequestError("INELIGIBLE");
  return row;
}
