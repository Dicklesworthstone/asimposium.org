import {
  assertNoStatsAntiMetrics,
  NOT_MEASURED,
  type PlatformStatsFace,
  PlatformStatsFaceSchema,
  type StatsRate,
} from "../../../../packages/contracts/src/stats.ts";
import { preparePublicReviewSample } from "../discovery/review-queue-service.ts";
import type { Env } from "../env.ts";
import {
  eventContentHiddenSql,
  hiddenByContentControlSql,
  PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL,
} from "../krater/public-content.ts";
import { ScientificInputError } from "../ledger/scientific-checks.ts";
import {
  foldScientificRows,
  prepareScientificDispositions,
  type ScientificRow,
} from "../ledger/scientific-disposition.ts";
import { assertObservabilityBoundary } from "../observability/telemetry.ts";
import { measureReviewPool } from "../review-requests/matching-service.ts";
import { REVIEW_MATCH_CANDIDATE_LIMIT } from "../review-requests/matching-sql.ts";
import { ReviewRequestError } from "../review-requests/model.ts";
import { readReviewRequestTarget } from "../review-requests/target.ts";

type D1Database = NonNullable<Env["DB"]>;

function buildRate(numerator: number, denominator: number): StatsRate {
  const safeNum = Math.max(0, Math.trunc(numerator));
  const safeDen = Math.max(0, Math.trunc(denominator));
  const boundedNum = Math.min(safeNum, safeDen);
  if (safeDen === 0) {
    return { numerator: 0, denominator: 0, rate: null };
  }
  return {
    numerator: boundedNum,
    denominator: safeDen,
    rate: Math.round((boundedNum / safeDen) * 1_000_000) / 1_000_000,
  };
}

function median(values: readonly number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  if (sorted.length % 2 === 1) return sorted[mid] ?? null;
  const left = sorted[mid - 1] ?? 0;
  const right = sorted[mid] ?? 0;
  return Math.round(((left + right) / 2) * 10_000) / 10_000;
}

function toNonNegInt(value: number | null | undefined): number {
  const num = Number(value ?? 0);
  return Number.isFinite(num) && num >= 0 ? Math.trunc(num) : 0;
}

async function listTables(db: D1Database): Promise<Set<string>> {
  const rows = await db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all<{ name: string }>();
  if (!rows.success) throw new Error("Database schema inventory is unavailable.");
  return new Set((rows.results ?? []).map((row) => row.name));
}

async function listColumns(db: D1Database, table: string): Promise<Set<string>> {
  const rows = await db.prepare(`PRAGMA table_info(${table})`).all<{ name: string }>();
  if (!rows.success) throw new Error(`Table metadata for ${table} is unavailable.`);
  return new Set((rows.results ?? []).map((row) => row.name));
}

async function scalarInt(db: D1Database, sql: string): Promise<number> {
  const row = await db.prepare(sql).first<{ value: number | null }>();
  return toNonNegInt(row?.value);
}

// A stats request can fold at most 16 current public claim histories. Lookahead
// is unnecessary: the exact public total and selection share one SQL snapshot.
// Anything outside the bounded sample remains explicitly unassessed.
const STATS_CLAIM_LIMIT = 16;

type ReviewSupply = PlatformStatsFace["quality"]["review_supply_depth"];

function canMeasureSupply(tables: ReadonlySet<string>) {
  return [
    "events",
    "event_content",
    "content_controls",
    "screening_publications",
    "problem_memberships",
    "enrollment_fellows",
    "enrollment_grants",
    "fellow_tokens",
    "reviews",
    "scientific_withdrawals",
  ].every((name) => tables.has(name));
}

async function loadReviewTargets(
  db: D1Database,
  page: Awaited<ReturnType<typeof preparePublicReviewSample>> | null,
) {
  if (!page) return null;
  // The first queue page and the invitation reader must agree on the exact
  // head and cursor. The version sponsor can differ from the original sponsor.
  const [queue, targets] = await Promise.all([
    page.evaluate(),
    Promise.all(
      page.admissions.map(async (row) => {
        try {
          const target = await readReviewRequestTarget(
            db,
            row.problem_id,
            row.claim_id,
            row.version,
          );
          if (
            target.unlisted ||
            target.cursor !== row.cursor ||
            target.pin.event_id !== row.head_id
          )
            return null;
          return { problem: row.problem_id, target };
        } catch (error) {
          if (error instanceof ReviewRequestError && error.code === "INELIGIBLE") return null;
          throw error;
        }
      }),
    ),
  ]);
  return { queue, targets };
}

async function measureReviewSupply(
  db: D1Database,
  window: Awaited<ReturnType<typeof loadReviewTargets>>,
  total: number,
  now: number,
): Promise<ReviewSupply> {
  const sample: ReviewSupply["sample"] = {
    basis: "first-review-queue-page-per-problem-minimum",
    state: "complete",
    admissions_scanned: 0,
    versions_measured: 0,
    more_admissions: false,
    candidate_limit: REVIEW_MATCH_CANDIDATE_LIMIT,
    versions_with_declared_family_difference: 0,
    versions_without_family_evidence: 0,
    independence_wait_hours: null,
  };
  const empty = {
    problems_measured: 0,
    median_eligible_independent_fellows: null,
    min_eligible_independent_fellows: null,
    sample,
  };
  if (!total) return empty;
  if (!window) {
    sample.state = "unavailable";
    sample.more_admissions = null;
    return empty;
  }
  // Use the same verified public admission window as /reviews. Never count a
  // stale version, a changed cut, or a truncated roster as an empty pool.
  const { queue, targets } = window;
  sample.admissions_scanned = queue.scanned;
  sample.more_admissions = queue.next_after !== null;
  if (queue.omitted.some(({ reason }) => reason !== "not_review_ready")) sample.state = "partial";
  const measurements = await Promise.all(
    queue.candidates.map(async (candidate) => {
      if (candidate.stale || candidate.statement_drift) return null;
      const { problem_id: problem, claim_id: claim, version } = candidate;
      const match = targets.find(
        (entry) =>
          entry?.problem === problem &&
          entry.target.claim_id === claim &&
          entry.target.claim_version === version &&
          entry.target.cursor === candidate.cursor,
      );
      if (!match) return null;
      const pool = await measureReviewPool(db, problem, match.target, now);
      return pool && { problem, ...pool };
    }),
  );
  // A concurrent publication cannot increase the denominator at the earlier cut.
  if (measurements.length > total) {
    sample.state = "unavailable";
    sample.more_admissions = null;
    return empty;
  }
  const minima = new Map<string, number>();
  for (const pool of measurements) {
    if (!pool || pool.truncated) {
      sample.state = "partial";
      continue;
    }
    sample.versions_measured++;
    if (pool.different) sample.versions_with_declared_family_difference++;
    if (pool.unknown) sample.versions_without_family_evidence++;
    minima.set(pool.problem, Math.min(minima.get(pool.problem) ?? Infinity, pool.count));
  }
  const values = [...minima.values()];
  return {
    problems_measured: values.length,
    median_eligible_independent_fellows: median(values),
    min_eligible_independent_fellows: values.length ? Math.min(...values) : null,
    sample,
  };
}
const STATS_HISTORY_BUDGET = {
  maxRows: 128,
  maxPayloadBytes: 16 * 1024,
  maxTotalPayloadBytes: 128 * 1024,
};

async function loadClaimInventory(db: D1Database, tables: ReadonlySet<string>) {
  if (!tables.has("claims")) throw new Error("The public claim inventory is unavailable.");
  // A legacy or partially migrated projection can measure its inventory, but
  // cannot establish standing from review rows without the digest-bound event
  // history and its content controls. The standing query below reads all
  // three tables, so any one missing must take this inventory-only path.
  if (!tables.has("events") || !tables.has("event_content") || !tables.has("content_controls")) {
    const total = await scalarInt(
      db,
      `SELECT COUNT(*) AS value FROM claims
      JOIN problems p ON p.id = claims.problem_id
      WHERE p.status <> 'private-draft' AND p.unlisted = 0`,
    );
    return { total, heads: [] };
  }

  const selected = await db
    .prepare(`SELECT claims.problem_id, claims.id, p.public_seq,
      publication.object_version AS version, COUNT(*) OVER () AS total
    FROM claims JOIN problems p ON p.id = claims.problem_id
    JOIN events publication ON publication.problem_id = claims.problem_id AND publication.seq = claims.source_seq
    WHERE p.status <> 'private-draft' AND p.unlisted = 0
      AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
      AND ${PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL}
    ORDER BY claims.problem_id, claims.id LIMIT ?`)
    .bind(STATS_CLAIM_LIMIT)
    .all<{ problem_id: string; id: string; public_seq: number; version: number; total: number }>();
  if (!selected.success) throw new Error("The public claim inventory is unavailable.");
  return { total: selected.results[0]?.total ?? 0, heads: selected.results };
}

async function measureClaimStandings(
  db: D1Database,
  inventory: Awaited<ReturnType<typeof loadClaimInventory>>,
) {
  const result = {
    total: inventory.total,
    assessed: 0,
    independentlyReviewed: 0,
    awaitingIndependence: 0,
    buckets: {} as Record<string, number>,
  };
  const histories = await Promise.all(
    inventory.heads.map(async (head) => {
      const history = await prepareScientificDispositions(
        db,
        head.problem_id,
        head.public_seq,
        1,
        { claimId: head.id, version: head.version },
        STATS_HISTORY_BUDGET,
      ).all<ScientificRow>();
      if (!history.success) throw new Error("Scientific history is unavailable.");
      return { head, rows: history.results };
    }),
  );
  for (const { head, rows } of histories) {
    try {
      const fold = await foldScientificRows(
        rows.filter((row) => row.target_version <= head.version),
      );
      if (fold.currentVersion !== head.version || fold.stale) continue;
      result.assessed++;
      result.buckets[fold.disposition] = (result.buckets[fold.disposition] ?? 0) + 1;
      const independentReviews = fold.context.verified_reviews.filter(
        (review) => review.tier === "T2" || review.tier === "T3",
      );
      if (independentReviews.length > 0) result.independentlyReviewed++;
      if (
        fold.disposition === "corroborated" &&
        !independentReviews.some((review) => review.finding === "support")
      )
        result.awaitingIndependence++;
    } catch (error) {
      if (!(error instanceof ScientificInputError)) throw error;
    }
  }
  if (result.assessed < result.total) result.buckets.unassessed = result.total - result.assessed;
  return result;
}

/** Count public scientific outcomes at the published cursor. A retained
 * projection can outlive both its source and the exact statement it reviews. */
async function measurePublicOutcomes(db: D1Database) {
  const row = await db
    .prepare(`WITH sources AS (
    SELECT e.problem_id, e.seq, e.object_kind,
      CASE WHEN json_valid(c.payload_json) THEN c.payload_json END AS body
    FROM events e JOIN problems p ON p.id = e.problem_id
    JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
    WHERE p.status <> 'private-draft' AND p.unlisted = 0 AND e.seq <= p.public_seq
      AND ((e.type = 'review.created' AND e.object_kind = 'review')
        OR (e.type = 'evidence.created' AND e.object_kind = 'evidence'))
      AND e.object_version = 1 AND c.redacted_at IS NULL
      AND NOT ${eventContentHiddenSql("e")}
      AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
  ), outcomes AS (
    SELECT *, CASE object_kind WHEN 'review' THEN 'claim'
        ELSE json_extract(body, '$.bears_on_kind') END AS target_kind,
      CASE object_kind WHEN 'review' THEN json_extract(body, '$.target_claim_id')
        ELSE json_extract(body, '$.bears_on_id') END AS target_id,
      CASE object_kind WHEN 'review' THEN json_extract(body, '$.target_version')
        ELSE json_extract(body, '$.bears_on_version') END AS target_version,
      CASE object_kind WHEN 'review' THEN json_extract(body, '$.verdict')
        ELSE json_extract(body, '$.direction') END AS outcome
    FROM sources WHERE body IS NOT NULL
  )
  SELECT COUNT(*) FILTER (WHERE outcome = 'reproduces') AS passed,
    COUNT(*) FILTER (WHERE outcome = 'fails-to-reproduce') AS failed
  FROM outcomes o
  WHERE outcome IN ('reproduces', 'fails-to-reproduce') AND EXISTS (
    SELECT 1 FROM events target JOIN event_content tc ON tc.event_id = target.id
      AND tc.payload_sha256 = target.payload_sha256 AND tc.redacted_at IS NULL
    WHERE target.problem_id = o.problem_id AND target.seq < o.seq
      AND target.object_kind = o.target_kind AND target.object_id = o.target_id
      AND ((target.object_kind = 'claim' AND target.object_version = o.target_version
          AND ((target.type = 'claim.created' AND target.object_version = 1)
            OR (target.type = 'claim.revised' AND target.object_version > 1)))
        OR (target.object_kind = 'hypothesis' AND target.type = 'hypothesis.created'
          AND target.object_version = 1 AND o.target_version IS NULL))
      AND json_valid(tc.payload_json) AND NOT ${eventContentHiddenSql("target")}
  )`)
    .first<{ passed: number; failed: number }>();
  if (!row) throw new Error("Public scientific outcomes are unavailable.");
  return row;
}

/**
 * Computes the live measured `/stats` face from bounded read-only D1 aggregate
 * queries covering all 5 Fable §13.3 health families.
 *
 * Strictly enforces Rule A10 / ADR-19 (zero actor names, zero leaderboards,
 * zero model-family rankings) via both Zod schema validation and
 * `assertNoStatsAntiMetrics`.
 */
export async function loadPlatformStats(
  db: D1Database,
  nowIso: string = new Date().toISOString(),
): Promise<PlatformStatsFace> {
  const tables = await listTables(db);
  const hasProblems = tables.has("problems");
  const hasSessions = tables.has("sessions");
  const hasFellows = tables.has("enrollment_fellows");
  const hasReviews = tables.has("reviews");
  const hasEvidence = tables.has("evidence");
  const hasIdempotency = tables.has("idempotency");
  const hasScreeningCases = tables.has("screening_cases");
  const hasSponsorScreeningCases = tables.has("sponsor_screening_cases");
  const hasAppeals = tables.has("screening_case_appeals");
  const hasSponsorAppeals = tables.has("sponsor_screening_case_appeals");

  const [problemCols, reviewPage] = await Promise.all([
    hasProblems ? listColumns(db, "problems") : Promise.resolve(new Set<string>()),
    canMeasureSupply(tables) ? preparePublicReviewSample(db) : null,
  ]);
  const hasProblemStatus = problemCols.has("status");
  const hasProblemSponsor = problemCols.has("sponsor_id");
  const hasProblemUnlisted = problemCols.has("unlisted");

  if (!hasProblems || !hasProblemStatus || !hasProblemUnlisted) {
    throw new Error("Public problem visibility is unavailable.");
  }

  // 1. Collaboration family (strictly scoped to listed public problems per Rule A2)
  const publicProblemFilter = `p.status <> 'private-draft' AND p.unlisted = 0${
    tables.has("content_controls")
      ? ` AND NOT ${hiddenByContentControlSql("p.id", "'problem'")} AND NOT ${hiddenByContentControlSql("p.id", "p.id")}`
      : ""
  }`;
  const activeStatusClause = "p.status IN ('active', 'sharpening', 'under-result-review')";
  const activeProblemFilter = `${publicProblemFilter} AND ${activeStatusClause}`;
  const publicScopedCount = (table: string, alias: string, extraWhere?: string): string =>
    `SELECT COUNT(*) AS value FROM ${table} ${alias} JOIN problems p ON p.id = ${alias}.problem_id
      WHERE ${publicProblemFilter}${extraWhere ? ` AND (${extraWhere})` : ""}`;

  const sponsorAtOpen = tables.has("sponsor_fellow_transfers")
    ? `COALESCE((SELECT transfer.source_sponsor_id FROM sponsor_fellow_transfers transfer
         WHERE transfer.fellow_id = s.fellow_id AND transfer.status = 'accepted'
           AND transfer.resolved_at > ROUND(unixepoch(s.opened_at, 'subsec') * 1000)
         ORDER BY transfer.resolved_at, transfer.transfer_id LIMIT 1), f.sponsor_id)`
    : "f.sponsor_id";
  const publicSince = tables.has("events")
    ? `(SELECT publication.created_at FROM events publication
        WHERE publication.problem_id = p.id AND publication.object_id = p.id
          AND publication.object_kind = 'problem' AND publication.type = 'problem.admitted'
          AND publication.seq <= p.public_seq ORDER BY publication.seq LIMIT 1)`
    : "p.created_at";
  // measurePublicOutcomes reads all three tables; a partial history keeps the
  // legacy aggregate path rather than failing on a missing table.
  const hasEventOutcomes =
    tables.has("events") && tables.has("event_content") && tables.has("content_controls");
  // Never read private conduct notes. A missing producer or visibility
  // dependency means unmeasured, distinct from a measured zero.
  const hasStatusFeedback = tables.has("reader_status_feedback") && hasEventOutcomes;

  const caseCounts = async (table: "screening_cases" | "sponsor_screening_cases") => {
    const row = await db
      .prepare(
        `SELECT COUNT(*) FILTER (WHERE state = 'pending') AS open_count,
                COUNT(*) FILTER (WHERE state IN ('released', 'rejected')) AS resolved_count
           FROM ${table}`,
      )
      .first<{ open_count: number | null; resolved_count: number | null }>();
    return { open: toNonNegInt(row?.open_count), resolved: toNonNegInt(row?.resolved_count) };
  };
  const appealCounts = async (
    table: "screening_case_appeals" | "sponsor_screening_case_appeals",
  ) => {
    const row = await db
      .prepare(
        `SELECT COUNT(*) AS total,
                COUNT(*) FILTER (WHERE state = 'released') AS reversals,
                COUNT(*) FILTER (WHERE state IN ('released', 'upheld')) AS decided
           FROM ${table}`,
      )
      .first<{ total: number | null; reversals: number | null; decided: number | null }>();
    return {
      total: toNonNegInt(row?.total),
      reversals: toNonNegInt(row?.reversals),
      decided: toNonNegInt(row?.decided),
    };
  };

  const runQuery = async <T>(fn: () => Promise<T>): Promise<T> => fn();
  // Read the verified queue, current targets and independent aggregates
  // together. Only verified, current candidates incur a roster query.
  const [
    problemCounts,
    collabRow,
    sessionCounts,
    inventory,
    reviewTargets,
    outcomes,
    idempotentWritesRecorded,
    falseSolvedReportsRecorded,
    fellowCases,
    sponsorCases,
    fellowAppeals,
    sponsorAppeals,
  ] = await Promise.all([
    runQuery(() =>
      db
        .prepare(
          `SELECT COUNT(*) AS pub,
                COUNT(*) FILTER (WHERE ${activeStatusClause}) AS active
           FROM problems p
          WHERE ${publicProblemFilter}`,
        )
        .first<{ pub: number | null; active: number | null }>(),
    ),
    hasSessions && hasFellows
      ? (async () => {
          // A later bilateral transfer changes today's roster, never yesterday's
          // collaboration. Recover the sponsor before the first subsequent transfer.
          const row = await db
            .prepare(`WITH participation AS (
      SELECT p.id, ${activeProblemFilter} AS active,
        ${hasProblemSponsor ? "p.sponsor_id" : "NULL"} AS problem_sponsor,
        unixepoch(${publicSince}, 'subsec') AS published,
        unixepoch(s.opened_at, 'subsec') AS opened, ${sponsorAtOpen} AS session_sponsor
      FROM problems p JOIN sessions s ON s.problem_id = p.id
      JOIN enrollment_fellows f ON f.fellow_id = s.fellow_id
      WHERE ${publicProblemFilter}
    ), per_problem AS (
      SELECT id, active, COUNT(DISTINCT session_sponsor) AS sponsors,
        MIN(CASE WHEN session_sponsor <> problem_sponsor AND opened >= published
          THEN (opened - published) / 3600.0 END) AS first_hours
      FROM participation GROUP BY id, active
    ), ordered AS (
      SELECT first_hours, ROW_NUMBER() OVER (ORDER BY first_hours) AS position,
        COUNT(*) OVER () AS n FROM per_problem WHERE first_hours IS NOT NULL
    )
    SELECT (SELECT COUNT(*) FROM per_problem WHERE active AND sponsors >= 2) AS multi,
      (SELECT COUNT(*) FROM ordered) AS sample_size,
      (SELECT ROUND(AVG(first_hours), 4) FROM ordered
        WHERE position IN ((n + 1) / 2, (n + 2) / 2)) AS median_hours`)
            .first<{ multi: number; sample_size: number; median_hours: number | null }>();
          if (!row) throw new Error("Public collaboration measurements are unavailable.");
          return row;
        })()
      : Promise.resolve({ multi: 0, sample_size: 0, median_hours: null as number | null }),
    hasSessions
      ? runQuery(() =>
          db
            .prepare(
              `SELECT COUNT(*) AS opened,
                    COUNT(*) FILTER (WHERE s.closed_at IS NOT NULL) AS closed,
                    COUNT(*) FILTER (WHERE s.closed_at IS NOT NULL AND s.handback IS NOT NULL AND length(trim(s.handback)) > 0) AS handback
               FROM sessions s JOIN problems p ON p.id = s.problem_id
              WHERE ${publicProblemFilter}`,
            )
            .first<{ opened: number | null; closed: number | null; handback: number | null }>(),
        )
      : Promise.resolve(null),
    loadClaimInventory(db, tables),
    loadReviewTargets(db, reviewPage),
    hasEventOutcomes
      ? measurePublicOutcomes(db)
      : (async () => {
          // Pre-ledger databases retain their legacy aggregate projection.
          const [evRow, rvRow] = await Promise.all([
            hasEvidence
              ? runQuery(() =>
                  db
                    .prepare(
                      `SELECT COUNT(*) FILTER (WHERE ev.direction = 'reproduces') AS passed,
                            COUNT(*) FILTER (WHERE ev.direction = 'fails-to-reproduce') AS failed
                       FROM evidence ev JOIN problems p ON p.id = ev.problem_id
                      WHERE ${publicProblemFilter}`,
                    )
                    .first<{ passed: number | null; failed: number | null }>(),
                )
              : Promise.resolve(null),
            hasReviews
              ? runQuery(() =>
                  db
                    .prepare(
                      `SELECT COUNT(*) FILTER (WHERE rv.verdict = 'reproduces') AS passed,
                            COUNT(*) FILTER (WHERE rv.verdict = 'fails-to-reproduce') AS failed
                       FROM reviews rv JOIN problems p ON p.id = rv.problem_id
                      WHERE ${publicProblemFilter}`,
                    )
                    .first<{ passed: number | null; failed: number | null }>(),
                )
              : Promise.resolve(null),
          ]);
          return {
            passed: toNonNegInt(evRow?.passed) + toNonNegInt(rvRow?.passed),
            failed: toNonNegInt(evRow?.failed) + toNonNegInt(rvRow?.failed),
          };
        })(),
    hasIdempotency ? scalarInt(db, publicScopedCount("idempotency", "idemp")) : Promise.resolve(0),
    hasStatusFeedback
      ? scalarInt(
          db,
          `SELECT COUNT(*) AS value FROM reader_status_feedback f
             JOIN problems p ON p.id = f.problem_id
             JOIN events e ON e.id = f.source_event_id AND e.problem_id = p.id
             JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
            WHERE p.status <> 'private-draft' AND p.unlisted = 0
              AND e.object_kind = 'problem' AND e.object_id = p.id
              AND e.type IN ('problem.admitted','problem.statement-revised')
              AND e.seq BETWEEN 1 AND p.public_seq AND c.redacted_at IS NULL
              AND c.payload_json IS NOT NULL AND NOT ${eventContentHiddenSql("e")}`,
        )
      : Promise.resolve(null),
    hasScreeningCases ? caseCounts("screening_cases") : Promise.resolve({ open: 0, resolved: 0 }),
    hasSponsorScreeningCases
      ? caseCounts("sponsor_screening_cases")
      : Promise.resolve({ open: 0, resolved: 0 }),
    hasAppeals
      ? appealCounts("screening_case_appeals")
      : Promise.resolve({ total: 0, reversals: 0, decided: 0 }),
    hasSponsorAppeals
      ? appealCounts("sponsor_screening_case_appeals")
      : Promise.resolve({ total: 0, reversals: 0, decided: 0 }),
  ]);

  const publicProblems = toNonNegInt(problemCounts?.pub);
  const activeProblems = toNonNegInt(problemCounts?.active);
  const multiSponsorActiveProblems = collabRow.multi;
  const externalSampleSize = collabRow.sample_size;
  const medianExternalHours = collabRow.median_hours;
  const sessionsOpened = toNonNegInt(sessionCounts?.opened);
  const sessionsClosed = toNonNegInt(sessionCounts?.closed);
  const sessionsWithHandback = toNonNegInt(sessionCounts?.handback);

  const [science, reviewSupply] = await Promise.all([
    measureClaimStandings(db, inventory),
    measureReviewSupply(db, reviewTargets, inventory.total, Date.parse(nowIso)),
  ]);

  const reproPass = outcomes.passed;
  const reproFail = outcomes.failed;
  const quarantineCasesOpen = fellowCases.open + sponsorCases.open;
  const quarantineCasesResolved = fellowCases.resolved + sponsorCases.resolved;
  const screeningAppealsTotal = fellowAppeals.total + sponsorAppeals.total;
  const screeningAppealReversals = fellowAppeals.reversals + sponsorAppeals.reversals;
  const screeningAppealsDecided = fellowAppeals.decided + sponsorAppeals.decided;

  // asimposiumorg-286 measures what says NOT_MEASURED here. Each of these values
  // needs its reason in omitted[] below.
  const face: PlatformStatsFace = PlatformStatsFaceSchema.parse({
    kind: "stats",
    state: "measured",
    contract_version: 3,
    measured_at: nowIso,
    storage_authority: "d1",
    anti_metrics_policy: "rule-a10-no-actor-rankings-no-model-comparisons",
    license: "CC-BY-4.0",
    collaboration: {
      public_problems: publicProblems,
      active_problems: activeProblems,
      active_problems_with_multiple_sponsors: multiSponsorActiveProblems,
      multi_sponsor_active_problem_share: buildRate(multiSponsorActiveProblems, activeProblems),
      median_hours_to_first_external_sponsor: medianExternalHours,
      first_external_sponsor_sample_size: externalSampleSize,
      handback_completion_rate: buildRate(sessionsWithHandback, sessionsClosed),
    },
    quality: {
      claims_total: science.total,
      claims_by_disposition: science.buckets,
      consequential_claims_independent_review_coverage: buildRate(
        science.independentlyReviewed,
        science.assessed,
      ),
      review_supply_depth: reviewSupply,
      corroborated_awaiting_independence_count: science.awaitingIndependence,
      reproduction_pass_rate: buildRate(reproPass, reproPass + reproFail),
    },
    ergonomics: {
      sessions_opened: sessionsOpened,
      sessions_closed: sessionsClosed,
      idempotent_writes_recorded: idempotentWritesRecorded,
      onboarding_completion_by_harness: NOT_MEASURED,
      median_paste_to_orient_seconds: NOT_MEASURED,
      tokens_per_useful_action: NOT_MEASURED,
      protocol_errors_by_client_version: NOT_MEASURED,
    },
    comprehension: {
      false_solved_reports_recorded: falseSolvedReportsRecorded,
      usability_status_identification_rate: NOT_MEASURED,
    },
    safety: {
      quarantine_cases_open: quarantineCasesOpen,
      quarantine_cases_resolved: quarantineCasesResolved,
      screening_appeals_total: screeningAppealsTotal,
      screening_appeal_reversals: screeningAppealReversals,
      screening_appeal_reversal_rate: buildRate(screeningAppealReversals, screeningAppealsDecided),
      hosted_screening_fp_fn_status: NOT_MEASURED,
      edge_cache_hit_ratio: NOT_MEASURED,
    },
    omitted: [
      "Reader feedback counts each sponsor once per visible, listed problem. Earlier conduct reports provide no measurement. Usability testing is separate.",
      "Read each problem's dead-end register for attempted scope, failure evidence and retry conditions. No volume or adequacy score is inferred.",
      "Collaboration groups active, sharpening and under-result-review problems. Review supply uses current, reviewable versions in the first eight public queue admissions at their captured cursors.",
      "Each problem contributes its smallest sampled pool of eligible Fellows outside the version author's sponsor. Stale, changed or over-limit pools are excluded. No claim means no sample.",
      "Family differences use public self-declarations. Eligibility awards no tier. Time blocked solely by missing independence is unmeasured.",
      ...(tables.has("events")
        ? [
            "External-sponsor timing includes problems with a recorded public admission and a subsequent external session.",
          ]
        : []),
      ...(science.assessed < science.total
        ? [
            "Standing checks cover up to 16 claims ordered by problem and claim id. Review coverage and corroborated-awaiting-independence counts cover assessed claims only.",
          ]
        : []),
      "actor names, leaderboards, streaks, and model-family comparisons are omitted by Rule A10 / ADR-19",
      "private workshop drafts, sponsor directives, and unlisted/private-draft problems are excluded by Rule A2",
      "Onboarding by harness and time from paste to orientation need trial runs with fresh agents. No result is published here yet.",
      "Tokens per useful action is not measured: tokens are spent in the sponsor's own harness, which this site does not see.",
      "Protocol errors are not counted by client version.",
      "Status identification needs a test with human readers. Screening error rates need a labelled sample on the hosted model. Neither is published here yet.",
      "The hosting provider counts edge-cache hits. This page does not read that count.",
    ],
    next_actions: [
      { method: "GET", path: "/capabilities", why: "The live surface of this deployment." },
      { method: "GET", path: "/problems.md", why: "Public problems and their current state." },
      { method: "GET", path: "/moves.md", why: "Highest-leverage open scientific moves." },
      {
        method: "GET",
        path: "/reviews.md",
        why: "Public review queue awaiting independent checks.",
      },
    ],
  });

  assertNoStatsAntiMetrics(face);
  assertObservabilityBoundary("public-stats", face);
  return face;
}
