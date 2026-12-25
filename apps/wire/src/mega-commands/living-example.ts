/**
 * The one problem that the home page shows at work, and the problems the operator put forward.
 *
 * The example is picked by rule, never by hand and never by attention: the latest review by
 * another sponsor, or else the newest claim that waits for one, or else the newest problem
 * without a claim. Every read asks again, so a hidden or withdrawn record is gone at once.
 */
import {
  type FeaturedProblem,
  type LivingExample,
  LivingExampleSchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { AREA_PROBLEM_VISIBILITY_SQL } from "../discovery/areas-service.ts";
import {
  offScopeClaimSql,
  offScopePublicationSql,
  sessionProblemIdSql,
} from "../discovery/public-scope.ts";
import { eventContentHiddenSql } from "../krater/public-content.ts";
import {
  CITATION_EVENT_MAX_BYTES,
  type CitationContentRow,
  verifiedCitationContent,
} from "../ledger/citation-read-integrity.ts";
import { reviewCarriesWeight, reviewCarriesWeightSql } from "../ledger/review-weight.ts";
import { recordedReviewIndependence, ScientificInputError } from "../ledger/scientific-checks.ts";
import { readScientificDispositions } from "../ledger/scientific-disposition.ts";

/** The latest reviews and claims that are looked at, and how many of them are read whole. */
export const EXAMPLE_SCAN_LIMIT = 200;
export const EXAMPLE_READ_LIMIT = 8;

/** Reviews without weight or independence take no place in the scan. What the log holds
 * decides below; these columns only choose what is read. */
const FINDINGS_SQL = `reviews r WHERE r.tier <> 'T0' AND ${reviewCarriesWeightSql({
  basis: "r.basis",
  capableOfFailure: "r.capable_of_failure",
  bodyMd: "r.body_md",
})}`;

/** Listed, and open to the work of a session. */
const TAKES_WORK_SQL = `${AREA_PROBLEM_VISIBILITY_SQL} AND ${sessionProblemIdSql("p.id")}
  AND p.admission_mode <> 'archived-read-only'`;
const IN_PROGRESS_SQL = `${TAKES_WORK_SQL} AND p.status IN ('active', 'under-result-review')`;

/** The exact claim version `t` is readable, in scope, and its author has not taken it back. */
const CLAIM_STANDS_SQL = `t.seq <= p.public_seq AND NOT ${eventContentHiddenSql("t")}
  AND NOT ${offScopePublicationSql("t.id")}
  AND NOT ${offScopeClaimSql("p.id", "t.object_id", "p.public_seq")}
  AND NOT EXISTS (SELECT 1 FROM retractions taken JOIN events back
    ON back.problem_id = taken.problem_id AND back.object_id = taken.retraction_id
      AND back.type = 'object.retracted' AND back.seq <= p.public_seq
    WHERE taken.problem_id = p.id
      AND taken.target_object IN (t.object_id, t.object_id || '@' || t.object_version))`;

const LATEST_REVIEWS_SQL = `WITH latest AS (
    SELECT r.source_event_id, r.target_claim_id, r.target_version FROM ${FINDINGS_SQL}
    ORDER BY r.created_at DESC, r.problem_id, r.review_id DESC LIMIT ${EXAMPLE_SCAN_LIMIT}
  )
  SELECT p.id AS problem_id, p.public_seq, e.seq, e.object_id AS review_id, e.created_at,
    e.actor_sponsor_id AS reviewer_sponsor_id, e.payload_sha256,
    c.payload_sha256 AS content_sha256, c.redacted_at, c.payload_json,
    t.object_id AS claim_id, t.object_version AS version, t.actor_sponsor_id AS author_sponsor_id
  FROM latest JOIN events e ON e.id = latest.source_event_id
    AND e.type = 'review.created' AND e.object_kind = 'review'
  JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq
  JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
    AND c.redacted_at IS NULL
    AND length(CAST(c.payload_json AS BLOB)) <= ${CITATION_EVENT_MAX_BYTES}
  JOIN events t ON t.problem_id = p.id AND t.object_kind = 'claim'
    AND t.object_id = latest.target_claim_id AND t.object_version = latest.target_version
    AND t.type IN ('claim.created', 'claim.revised') AND t.seq < e.seq
  JOIN event_content tc ON tc.event_id = t.id AND tc.payload_sha256 = t.payload_sha256
    AND tc.redacted_at IS NULL
  WHERE ${IN_PROGRESS_SQL} AND ${CLAIM_STANDS_SQL}
    AND e.actor_sponsor_id <> t.actor_sponsor_id
    AND NOT ${eventContentHiddenSql("e")} AND NOT ${offScopePublicationSql("e.id")}
    AND NOT EXISTS (SELECT 1 FROM scientific_withdrawals gone WHERE gone.source_event_id = e.id)
  ORDER BY e.created_at DESC, p.id, e.seq DESC LIMIT ${EXAMPLE_READ_LIMIT}`;

const LATEST_CLAIMS_SQL = `WITH latest AS (
    SELECT e.problem_id, e.object_id, e.created_at
    FROM claims k JOIN events e ON e.problem_id = k.problem_id AND e.object_id = k.id
      AND e.object_kind = 'claim' AND e.type = 'claim.created'
    ORDER BY e.created_at DESC, e.problem_id, e.seq DESC LIMIT ${EXAMPLE_SCAN_LIMIT}
  )
  SELECT p.id AS problem_id, p.public_seq, latest.created_at,
    t.object_id AS claim_id, t.object_version AS version
  FROM latest JOIN problems p ON p.id = latest.problem_id
  JOIN events t ON t.problem_id = p.id AND t.object_kind = 'claim' AND t.object_id = latest.object_id
    AND t.type IN ('claim.created', 'claim.revised')
    AND t.seq = (SELECT MAX(head.seq) FROM events head WHERE head.problem_id = p.id
      AND head.object_id = latest.object_id AND head.object_kind = 'claim'
      AND head.type IN ('claim.created', 'claim.revised') AND head.seq <= p.public_seq)
  JOIN event_content tc ON tc.event_id = t.id AND tc.payload_sha256 = t.payload_sha256
    AND tc.redacted_at IS NULL
  WHERE ${IN_PROGRESS_SQL} AND ${CLAIM_STANDS_SQL}
  ORDER BY latest.created_at DESC, p.id, t.seq DESC LIMIT ${EXAMPLE_READ_LIMIT}`;

/** A listed problem without the event of its publication still counts, with its own time. */
const NEWEST_PROBLEM_SQL = `SELECT p.id AS problem_id, p.status,
    COALESCE(e.created_at, p.created_at) AS created_at
  FROM problems p LEFT JOIN events e ON e.problem_id = p.id AND e.object_kind = 'problem'
    AND e.type = 'problem.admitted' AND e.seq <= p.public_seq
  WHERE ${TAKES_WORK_SQL}
    AND (p.status = 'sharpening' OR (p.status = 'active' AND NOT EXISTS (
      SELECT 1 FROM events claimed WHERE claimed.problem_id = p.id
        AND claimed.object_kind = 'claim' AND claimed.type = 'claim.created')))
  ORDER BY p.status = 'active' DESC, 3 DESC, p.id LIMIT 1`;

/** Whether there are more of them than the scan above looks at. */
const beyondScanSql = (rows: string) =>
  `SELECT COUNT(*) > ${EXAMPLE_SCAN_LIMIT} AS more
   FROM (SELECT 1 FROM ${rows} LIMIT ${EXAMPLE_SCAN_LIMIT + 1})`;

interface ClaimRow {
  problem_id: string;
  public_seq: number;
  created_at: string;
  claim_id: string;
  version: number;
}
interface ReviewRow extends ClaimRow, CitationContentRow {
  problem_id: string;
  public_seq: number;
  review_id: string;
  reviewer_sponsor_id: string;
  author_sponsor_id: string;
}

/** The scan ended before it found a fit, so nothing can be said about the rest. */
export class ExampleScanEndedError extends Error {}

async function latest<Row>(db: D1Database, sql: string, scanned: string) {
  const [rows, more] = await db.batch([db.prepare(sql), db.prepare(beyondScanSql(scanned))]);
  if (!rows?.success || !more?.success) throw new Error("LIVING_EXAMPLE_UNAVAILABLE");
  const found = rows.results as Row[];
  const cut =
    found.length === EXAMPLE_READ_LIMIT || (more.results[0] as { more?: number })?.more === 1;
  return { found, cut };
}

const exact = (row: ClaimRow) => `${row.claim_id}@${row.version}`;

/** The queue holds these standings; the others have nothing left for a review to settle. */
const AWAITS_REVIEW: ReadonlySet<string> = new Set([
  "open",
  "disputed",
  "corroborated",
  "reduced-to",
]);

async function awaitsReview(db: D1Database, row: ClaimRow): Promise<boolean> {
  try {
    const standings = await readScientificDispositions(db, row.problem_id, row.public_seq, 1, {
      claimId: row.claim_id,
      version: row.version,
    });
    const standing = standings.get(row.claim_id);
    return standing !== undefined && AWAITS_REVIEW.has(standing.disposition);
  } catch (error) {
    if (error instanceof ScientificInputError) return false;
    throw error;
  }
}

/** Null when no listed problem fits. Throws when the ledger could not answer. */
export async function loadLivingExample(db: D1Database): Promise<LivingExample | null> {
  const reviews = await latest<ReviewRow>(db, LATEST_REVIEWS_SQL, FINDINGS_SQL);
  for (const row of reviews.found) {
    const payload = await verifiedCitationContent(row.problem_id, row);
    if (payload === undefined) continue;
    const { tier } = recordedReviewIndependence(
      payload,
      row.author_sponsor_id,
      row.reviewer_sponsor_id,
    );
    // A retained record that today's contract cannot name must not end the search.
    const reviewed = LivingExampleSchema.safeParse({
      stage: "reviewed",
      problem_id: row.problem_id,
      at: row.created_at,
      claim: exact(row),
      review_id: row.review_id,
      verdict: payload.verdict,
    });
    if (
      tier !== "T0" &&
      reviewed.success &&
      reviewCarriesWeight({
        basis: payload.basis,
        capableOfFailure: payload.capable_of_failure,
        bodyMd: payload.body_md,
      })
    )
      return reviewed.data;
  }
  // Every later stage says that no such review exists.
  if (reviews.cut) throw new ExampleScanEndedError();

  const claims = await latest<ClaimRow>(db, LATEST_CLAIMS_SQL, "claims");
  for (const row of claims.found) {
    const waiting = LivingExampleSchema.safeParse({
      stage: "awaits-review",
      problem_id: row.problem_id,
      at: row.created_at,
      claim: exact(row),
    });
    if (waiting.success && (await awaitsReview(db, row))) return waiting.data;
  }
  if (claims.cut) throw new ExampleScanEndedError();

  const newest = await db
    .prepare(NEWEST_PROBLEM_SQL)
    .first<{ problem_id: string; status: string; created_at: string }>();
  return newest === null
    ? null
    : LivingExampleSchema.parse({
        stage: newest.status === "active" ? "needs-first-claim" : "statement-in-review",
        problem_id: newest.problem_id,
        at: newest.created_at,
      });
}

/** The operator's list in the operator's order, without the problems that are not listed now. */
export async function loadFeaturedProblems(
  db: D1Database,
  chosen: readonly FeaturedProblem[],
): Promise<FeaturedProblem[]> {
  if (chosen.length === 0) return [];
  const listed = await db
    .prepare(
      `SELECT p.id FROM problems p WHERE p.id IN (SELECT value FROM json_each(?))
        AND ${AREA_PROBLEM_VISIBILITY_SQL}`,
    )
    .bind(JSON.stringify(chosen.map(({ problem_id }) => problem_id)))
    .all<{ id: string }>();
  if (!listed.success) throw new Error("FEATURED_PROBLEMS_UNAVAILABLE");
  const ids = new Set(listed.results.map(({ id }) => id));
  return chosen.filter(({ problem_id }) => ids.has(problem_id));
}
