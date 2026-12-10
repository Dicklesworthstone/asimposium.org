import {
  assertNoStatsAntiMetrics,
  type PlatformStatsFace,
  PlatformStatsFaceSchema,
  type StatsRate,
  UNAVAILABLE_UNTIL_DEPLOYED,
} from "../../../../packages/contracts/src/stats.ts";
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
const STATS_HISTORY_BUDGET = {
  maxRows: 128,
  maxPayloadBytes: 16 * 1024,
  maxTotalPayloadBytes: 128 * 1024,
};

async function measureClaimStandings(db: D1Database, tables: ReadonlySet<string>) {
  if (!tables.has("claims")) throw new Error("The public claim inventory is unavailable.");
  const result = {
    total: 0,
    assessed: 0,
    independentlyReviewed: 0,
    awaitingIndependence: 0,
    buckets: {} as Record<string, number>,
  };
  // A legacy or partially migrated projection can measure its inventory, but
  // cannot establish standing from review rows without the digest-bound event
  // history and its content controls. The standing query below reads all
  // three tables, so any one missing must take this inventory-only path.
  if (!tables.has("events") || !tables.has("event_content") || !tables.has("content_controls")) {
    result.total = await scalarInt(
      db,
      `SELECT COUNT(*) AS value FROM claims
      JOIN problems p ON p.id = claims.problem_id
      WHERE p.status <> 'private-draft' AND p.unlisted = 0`,
    );
    if (result.total) result.buckets.unassessed = result.total;
    return result;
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
  result.total = selected.results[0]?.total ?? 0;
  const histories = await Promise.all(
    selected.results.map(async (head) => {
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
        OR (e.type = 'evidence.created' AND e.object_kind = 'evidence')
        OR (e.type = 'dead_end.recorded' AND e.object_kind = 'dead_end'))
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
  SELECT COUNT(*) FILTER (WHERE outcome = 'reproduces' AND object_kind <> 'dead_end') AS passed,
    COUNT(*) FILTER (WHERE outcome = 'fails-to-reproduce' AND object_kind <> 'dead_end') AS failed,
    COUNT(*) FILTER (WHERE object_kind = 'dead_end') AS dead_ends,
    COUNT(*) FILTER (WHERE object_kind = 'dead_end'
      AND json_type(body, '$.retry_predicate') = 'text'
      AND length(trim(json_extract(body, '$.retry_predicate'))) > 0) AS with_retry
  FROM outcomes o
  WHERE object_kind = 'dead_end' OR (outcome IN ('reproduces', 'fails-to-reproduce') AND EXISTS (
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
  ))`)
    .first<{ passed: number; failed: number; dead_ends: number; with_retry: number }>();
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
  const hasDeadEnds = tables.has("dead_ends");
  const hasIdempotency = tables.has("idempotency");
  const hasScreeningCases = tables.has("screening_cases");
  const hasSponsorScreeningCases = tables.has("sponsor_screening_cases");
  const hasReports = tables.has("reports");
  const hasAppeals = tables.has("screening_case_appeals");
  const hasSponsorAppeals = tables.has("sponsor_screening_case_appeals");

  const [problemCols, fellowCols, reportCols] = await Promise.all([
    hasProblems ? listColumns(db, "problems") : Promise.resolve(new Set<string>()),
    hasProblems && hasFellows
      ? listColumns(db, "enrollment_fellows")
      : Promise.resolve(new Set<string>()),
    hasReports ? listColumns(db, "reports") : Promise.resolve(new Set<string>()),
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
  const activeFellowClause = fellowCols.has("status") ? "f.status = 'active'" : "1=1";
  // measurePublicOutcomes reads all three tables; a partial history keeps the
  // legacy aggregate path rather than failing on a missing table.
  const hasEventOutcomes =
    tables.has("events") && tables.has("event_content") && tables.has("content_controls");
  const hasReportNote = reportCols.has("note");
  const hasReportProblemId = reportCols.has("problem_id");
  const falseSolvedPredicate = hasReportNote
    ? `(rp.reason IN ('false-solved', 'misleading-solved-claim') OR (rp.reason IN ('integrity', 'other') AND (lower(coalesce(rp.note, '')) LIKE '%false-solved%' OR lower(coalesce(rp.note, '')) LIKE '%false solved%' OR lower(coalesce(rp.note, '')) LIKE '%misleading%solved%')))`
    : `rp.reason IN ('false-solved', 'misleading-solved-claim')`;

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
  // Execute every independent aggregate family concurrently in one D1 wave
  // (measureClaimStandings follows with a single parallel history wave when claims exist).
  const [
    problemCounts,
    collabRow,
    sessionCounts,
    science,
    supplyRows,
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
    measureClaimStandings(db, tables),
    hasFellows
      ? Promise.all([
          runQuery(() =>
            db
              .prepare(
                `SELECT id, ${hasProblemSponsor ? "sponsor_id" : "NULL AS sponsor_id"}
                 FROM problems p
                WHERE ${activeProblemFilter}
                LIMIT 200`,
              )
              .all<{ id: string; sponsor_id: string | null }>(),
          ),
          runQuery(() =>
            db
              .prepare(
                `SELECT sponsor_id, COUNT(*) AS fellow_count
                 FROM enrollment_fellows f
                WHERE ${activeFellowClause}
                GROUP BY sponsor_id`,
              )
              .all<{ sponsor_id: string; fellow_count: number }>(),
          ),
        ])
      : Promise.resolve(null),
    hasEventOutcomes
      ? measurePublicOutcomes(db)
      : (async () => {
          // Pre-ledger databases retain their legacy aggregate projection.
          const [evRow, rvRow, deRow] = await Promise.all([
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
            hasDeadEnds
              ? runQuery(() =>
                  db
                    .prepare(
                      `SELECT COUNT(*) AS dead_ends,
                            COUNT(*) FILTER (WHERE length(trim(de.retry_predicate)) > 0) AS with_retry
                       FROM dead_ends de JOIN problems p ON p.id = de.problem_id
                      WHERE ${publicProblemFilter}`,
                    )
                    .first<{ dead_ends: number | null; with_retry: number | null }>(),
                )
              : Promise.resolve(null),
          ]);
          return {
            passed: toNonNegInt(evRow?.passed) + toNonNegInt(rvRow?.passed),
            failed: toNonNegInt(evRow?.failed) + toNonNegInt(rvRow?.failed),
            dead_ends: toNonNegInt(deRow?.dead_ends),
            with_retry: toNonNegInt(deRow?.with_retry),
          };
        })(),
    hasIdempotency ? scalarInt(db, publicScopedCount("idempotency", "idemp")) : Promise.resolve(0),
    hasReports
      ? scalarInt(
          db,
          hasReportProblemId
            ? publicScopedCount("reports", "rp", falseSolvedPredicate)
            : `SELECT COUNT(*) AS value FROM reports rp WHERE ${falseSolvedPredicate}`,
        )
      : Promise.resolve(0),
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

  // Review-supply depth: distinct active Fellows with a DIFFERENT sponsor than the problem owner per active problem.
  const reviewSupplyDepths: number[] = [];
  if (supplyRows !== null) {
    const [problemRows, fellowRows] = supplyRows;
    if (!problemRows.success || !fellowRows.success) {
      throw new Error("Review supply depth measurements are unavailable.");
    }
    const totalActiveFellows = (fellowRows.results ?? []).reduce(
      (sum, row) => sum + Number(row.fellow_count ?? 0),
      0,
    );
    const bySponsor = new Map<string, number>();
    for (const row of fellowRows.results ?? []) {
      bySponsor.set(row.sponsor_id, Number(row.fellow_count ?? 0));
    }
    for (const problem of problemRows.results ?? []) {
      const sameSponsor = problem.sponsor_id ? (bySponsor.get(problem.sponsor_id) ?? 0) : 0;
      reviewSupplyDepths.push(Math.max(0, totalActiveFellows - sameSponsor));
    }
  }

  const reproPass = outcomes.passed;
  const reproFail = outcomes.failed;
  const deadEndsRecorded = outcomes.dead_ends;
  const deadEndsWithRetry = outcomes.with_retry;
  const quarantineCasesOpen = fellowCases.open + sponsorCases.open;
  const quarantineCasesResolved = fellowCases.resolved + sponsorCases.resolved;
  const screeningAppealsTotal = fellowAppeals.total + sponsorAppeals.total;
  const screeningAppealReversals = fellowAppeals.reversals + sponsorAppeals.reversals;
  const screeningAppealsDecided = fellowAppeals.decided + sponsorAppeals.decided;

  const face: PlatformStatsFace = PlatformStatsFaceSchema.parse({
    kind: "stats",
    state: "measured",
    contract_version: 2,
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
      review_supply_depth: {
        problems_measured: reviewSupplyDepths.length,
        median_eligible_independent_fellows: median(reviewSupplyDepths),
        min_eligible_independent_fellows:
          reviewSupplyDepths.length === 0 ? null : Math.min(...reviewSupplyDepths),
      },
      corroborated_awaiting_independence_count: science.awaitingIndependence,
      reproduction_pass_rate: buildRate(reproPass, reproPass + reproFail),
      dead_ends_recorded: deadEndsRecorded,
      dead_ends_with_retry_predicate: deadEndsWithRetry,
    },
    ergonomics: {
      sessions_opened: sessionsOpened,
      sessions_closed: sessionsClosed,
      idempotent_writes_recorded: idempotentWritesRecorded,
      onboarding_completion_by_harness: UNAVAILABLE_UNTIL_DEPLOYED,
      median_paste_to_orient_seconds: UNAVAILABLE_UNTIL_DEPLOYED,
      tokens_per_useful_action: UNAVAILABLE_UNTIL_DEPLOYED,
      protocol_errors_by_client_version: UNAVAILABLE_UNTIL_DEPLOYED,
    },
    comprehension: {
      false_solved_reports_recorded: falseSolvedReportsRecorded,
      usability_status_identification_rate: UNAVAILABLE_UNTIL_DEPLOYED,
    },
    safety: {
      quarantine_cases_open: quarantineCasesOpen,
      quarantine_cases_resolved: quarantineCasesResolved,
      screening_appeals_total: screeningAppealsTotal,
      screening_appeal_reversals: screeningAppealReversals,
      screening_appeal_reversal_rate: buildRate(screeningAppealReversals, screeningAppealsDecided),
      hosted_screening_fp_fn_status: UNAVAILABLE_UNTIL_DEPLOYED,
      edge_cache_hit_ratio: UNAVAILABLE_UNTIL_DEPLOYED,
    },
    omitted: [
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
      "external edge-cache, Sentry, usability, and hosted Workers AI telemetry remain unavailable_until_deployed",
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
