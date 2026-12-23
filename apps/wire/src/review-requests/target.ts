import { ProblemStatementReviewEventSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { checkedD1Rows, eventContentHiddenSql } from "../krater/public-content.ts";
import {
  type ClaimStatementContextRow,
  decodeClaimStatementContext,
  isClaimStatementTargetId,
  prepareClaimStatementContext,
} from "../ledger/claim-statement-context.ts";
import {
  readPublishedProblemFormulations,
  readStatementWriters,
  type StatementWriters,
} from "../ledger/problem-formulation-read.ts";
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
  /** Everyone who had a part in a statement's text. None of them can review it. */
  statement_writers?: StatementWriters;
  pin: ContentPin;
  /** Verified formulation/reanchor sources used only to settle new work. */
  statementPins?: readonly ContentPin[];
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
    throw new ReviewRequestError("INELIGIBLE", "target");
  const formulation = (
    await readPublishedProblemFormulations(db, [{ problem_id: problem, through: row.cursor }])
  ).get(problem);
  if (
    !formulation ||
    formulation.problem.current_statement_version !== version ||
    !formulation.source_sponsor_id ||
    !formulation.source_fellow_id ||
    formulation.scientific_author?.fellow_id !== formulation.source_fellow_id
  )
    throw new ReviewRequestError("INELIGIBLE", "target");
  return {
    target_kind: "statement",
    cursor: row.cursor,
    unlisted: row.unlisted === 1,
    claim_id: problem,
    claim_version: version,
    author_id: formulation.source_fellow_id,
    author_sponsor_id: formulation.source_sponsor_id,
    statement_writers: await readStatementWriters(db, problem),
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
  if (reviewRows.length !== 1 || !row) throw new ReviewRequestError("INELIGIBLE", "review");
  const parsed = ProblemStatementReviewEventSchema.safeParse(await verifiedPayload(row, "review"));
  if (
    !parsed.success ||
    parsed.data.problem_id !== problem ||
    parsed.data.statement_version !== version ||
    parsed.data.verdict !== row.verdict ||
    parsed.data.basis !== row.basis
  )
    throw new ReviewRequestError("INELIGIBLE", "review");
  return row;
}
export const REVIEW_REQUEST_TARGET_SQL = `SELECT p.public_seq AS cursor, p.unlisted, e.object_id AS claim_id,
  e.object_version AS claim_version, origin.actor_fellow_id AS author_id,
  e.actor_sponsor_id AS author_sponsor_id, e.id AS event_id, e.payload_sha256 AS digest,
  EXISTS (SELECT 1 FROM events formulation WHERE formulation.problem_id = p.id
    AND formulation.object_kind = 'problem' AND formulation.object_id = p.id
    AND formulation.type = 'problem.statement-revised' AND formulation.seq <= p.public_seq) AS has_statement_revision,
  CASE WHEN length(CAST(c.payload_json AS BLOB)) <= 32768 THEN c.payload_json END AS payload_json
  FROM problems p JOIN events e ON e.problem_id = p.id AND e.object_kind = 'claim'
    AND e.object_id = ? AND e.type IN ('claim.created','claim.revised')
    AND e.seq = (SELECT MAX(seq) FROM events WHERE problem_id = p.id AND object_id = e.object_id
      AND object_kind = 'claim' AND type IN ('claim.created','claim.revised') AND seq <= p.public_seq)
  JOIN events origin ON origin.problem_id = p.id AND origin.object_id = e.object_id
    AND origin.type = 'claim.created' AND origin.object_kind = 'claim' AND origin.object_version = 1
  JOIN claims head ON head.problem_id = p.id AND head.id = e.object_id AND head.statement_drift = 0
  JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
  WHERE p.id = ? AND p.status IN ('active','dormant','under-result-review')
    AND p.admission_mode <> 'archived-read-only'
    AND NOT ${eventContentHiddenSql("e")}
    AND e.object_version = ? AND NOT EXISTS (
      SELECT 1 FROM retractions r JOIN events re ON re.problem_id = r.problem_id
        AND re.object_id = r.retraction_id AND re.seq = r.seq AND re.type = 'object.retracted'
        AND re.actor_fellow_id = origin.actor_fellow_id
      WHERE r.problem_id = p.id AND r.target_object IN (e.object_id, e.object_id || '@' || e.object_version)
        AND re.seq <= p.public_seq
    ) LIMIT 2`;
async function verifiedPayload(
  row: ContentPin,
  about: "target" | "review" = "target",
): Promise<Record<string, unknown>> {
  if (
    typeof row.payload_json !== "string" ||
    new TextEncoder().encode(row.payload_json).length > 32768 ||
    !/^[0-9a-f]{64}$/.test(row.digest) ||
    (await hashText(row.payload_json)) !== row.digest
  ) {
    throw new ReviewRequestError("INELIGIBLE", about);
  }
  let payload: unknown;
  try {
    payload = JSON.parse(row.payload_json);
  } catch {
    throw new ReviewRequestError("INELIGIBLE", about);
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    throw new ReviewRequestError("INELIGIBLE", about);
  return payload as Record<string, unknown>;
}
/** New invitations must target a current head that the review writer permits.
 * Scientific standing remains separate: authors may request scrutiny of disputes. */
export async function readReviewRequestTarget(
  db: D1Database,
  problem: string,
  claim: string,
  version: number,
): Promise<ReviewRequestTarget> {
  const result = await db
    .prepare(REVIEW_REQUEST_TARGET_SQL)
    .bind(claim, problem, version)
    .all<
      Omit<ReviewRequestTarget, "pin" | "unlisted"> &
        ContentPin & { unlisted: number; has_statement_revision: number }
    >();
  const targetRows = checkedD1Rows(result);
  const row = targetRows[0];
  if (
    targetRows.length !== 1 ||
    !row ||
    // A retained id outside the public grammar has no claim face to review.
    !isClaimStatementTargetId(claim) ||
    !Number.isSafeInteger(row.cursor) ||
    row.cursor < 1 ||
    (row.unlisted !== 0 && row.unlisted !== 1) ||
    ![0, 1].includes(row.has_statement_revision) ||
    row.claim_id !== claim ||
    row.claim_version !== version ||
    typeof row.author_id !== "string" ||
    typeof row.author_sponsor_id !== "string"
  )
    throw new ReviewRequestError("INELIGIBLE", "target");
  const pin = { event_id: row.event_id, digest: row.digest, payload_json: row.payload_json };
  const payload = await verifiedPayload(pin);
  if (
    payload.claim_id !== claim ||
    typeof payload.statement !== "string" ||
    (version > 1 && payload.base_version !== version - 1)
  )
    throw new ReviewRequestError("INELIGIBLE", "target");
  const statementPins: ContentPin[] = [];
  // Legacy initial formulations cannot have drifted. Once any revision exists,
  // require the latest canonical sources; hidden/corrupt sources never fall back
  // to the mutable zero-drift flag or an older visible formulation/reanchor.
  if (row.has_statement_revision === 1) {
    const target = { claimId: claim, version };
    const sources = await prepareClaimStatementContext(
      db,
      problem,
      target,
      row.cursor,
    ).all<ClaimStatementContextRow>();
    const context = await decodeClaimStatementContext(problem, target, row.cursor, sources);
    if (!context || context.drifted) throw new ReviewRequestError("INELIGIBLE", "target");
    for (const source of checkedD1Rows(sources)) {
      if (source.id === pin.event_id || statementPins.some((item) => item.event_id === source.id))
        continue;
      if (typeof source.payload_json !== "string")
        throw new ReviewRequestError("INELIGIBLE", "target");
      statementPins.push({
        event_id: source.id,
        digest: source.payload_sha256,
        payload_json: source.payload_json,
      });
    }
  }
  return {
    cursor: row.cursor,
    unlisted: row.unlisted === 1,
    claim_id: claim,
    claim_version: version,
    author_id: row.author_id,
    author_sponsor_id: row.author_sponsor_id,
    pin,
    statementPins,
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
  if (reviewRows.length !== 1 || !row) throw new ReviewRequestError("INELIGIBLE", "review");
  const payload = await verifiedPayload(row, "review");
  if (payload.target_claim_id !== claim || payload.target_version !== version)
    throw new ReviewRequestError("INELIGIBLE", "review");
  return row;
}
