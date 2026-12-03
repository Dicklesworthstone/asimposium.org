import type { D1Database } from "@cloudflare/workers-types";
import { eventContentHiddenSql, hiddenByContentControlSql } from "../krater/public-content.ts";
import { offScopeProblemSql, offScopePublicationSql } from "./public-scope.ts";

/** Must match migration0173's writer fence. Pairing the evaluator with each
 * checkpoint revision prevents an older Worker from continuing a corrected
 * prefix or publishing its obsolete scientific-need selection after rollout. */
export const PROBLEM_NEEDS_EVALUATOR = "reduction-review-needs-v1";

/** Source-authored SQL using the problems table by its full name. The
 * materialized directory and its freshness guard share this admission rule. */
export const PROBLEM_NEEDS_VISIBLE_SCOPE_SQL = `problems.status <> 'private-draft'
  AND problems.unlisted = 0
  AND NOT ${offScopeProblemSql("problems.id", "problems.public_seq")}
  AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}`;

/** Retain the directory's object-level counters while claim work comes from
 * the canonical review-need evaluator. Select each latest lifecycle event
 * before visibility checks: withholding a terminal head must not resurrect
 * an earlier open need. This expression runs when rebuilding one problem,
 * never once per directory row on a public read. */
export const NONCLAIM_OPEN_MOVE_WEIGHT_EXPR = `CASE
  WHEN problems.status IN ('resolved','retired') OR problems.admission_mode = 'archived-read-only' THEN 0
  ELSE (CASE WHEN problems.status = 'sharpening' THEN 2 ELSE 0 END) + COALESCE((
    SELECT SUM(CASE h.object_kind WHEN 'question' THEN 1 ELSE 2 END)
    FROM (
      SELECT e.id, e.problem_id, e.seq, e.object_id, e.object_kind, e.object_version, e.type,
        e.payload_sha256, ROW_NUMBER() OVER history AS position,
        MIN(e.seq) OVER (history ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS first_seq
      FROM events e WHERE e.problem_id = problems.id AND e.seq <= problems.public_seq
        AND ((e.object_kind = 'gap' AND e.type IN ('gap.filed','gap.closed-by','gap.withdrawn'))
          OR (e.object_kind = 'conflict' AND e.type IN ('conflict.normalized','conflict.resolved'))
          OR (e.object_kind = 'hypothesis' AND e.type IN ('hypothesis.created','hypothesis.resumed',
            'hypothesis.deferred','hypothesis.narrowed','hypothesis.killed','hypothesis.superseded'))
          OR (e.object_kind = 'question' AND e.type IN ('question.asked','question.answered','question.withdrawn')))
      WINDOW history AS (PARTITION BY e.object_kind, e.object_id ORDER BY e.seq DESC)
    ) h
    JOIN event_content content ON content.event_id = h.id AND content.payload_sha256 = h.payload_sha256
      AND content.redacted_at IS NULL
    WHERE h.position = 1
      AND h.type IN ('gap.filed','conflict.normalized',
        'hypothesis.created','hypothesis.resumed','question.asked')
      AND NOT ${eventContentHiddenSql("h")} AND NOT ${offScopePublicationSql("h.id")}
      AND (h.type <> 'hypothesis.resumed' OR EXISTS (
        SELECT 1 FROM events origin JOIN event_content original ON original.event_id = origin.id
          AND original.payload_sha256 = origin.payload_sha256 AND original.redacted_at IS NULL
        WHERE origin.problem_id = h.problem_id AND origin.seq = h.first_seq
          AND origin.type = 'hypothesis.created' AND NOT ${eventContentHiddenSql("origin")}
          AND NOT ${offScopePublicationSql("origin.id")}
      ))
  ), 0) END`;

/** The consumer cannot publish an apparently fresh aggregate if a required
 * invalidation or publication trigger is missing from an older deployment. */
export const PROBLEM_NEEDS_SCHEMA_OBJECTS = [
  ["table", "problem_open_needs"],
  ["index", "problem_open_needs_pending"],
  ["index", "problem_open_needs_rank"],
  ["trigger", "problem_needs_checkpoint_revision"],
  ["trigger", "problem_needs_evaluator_witness"],
  ["trigger", "problem_needs_publish"],
  ["trigger", "problem_needs_problem_insert"],
  ["trigger", "problem_needs_problem_change"],
  ["trigger", "problem_needs_event_insert"],
  ["trigger", "problem_needs_content_insert"],
  ["trigger", "problem_needs_content_change"],
  ["trigger", "problem_needs_content_delete"],
  ["trigger", "problem_needs_content_control_insert"],
  ["trigger", "problem_needs_claim_version_insert"],
  ["trigger", "problem_needs_review_insert"],
  ["trigger", "problem_needs_evidence_insert"],
  ["trigger", "problem_needs_retraction_insert"],
  ["trigger", "problem_needs_retraction_change"],
  ["trigger", "problem_needs_withdrawal_insert"],
  ["trigger", "problem_needs_concession_insert"],
  ["trigger", "problem_needs_disclosure_record_insert"],
  ["trigger", "problem_needs_disclosure_target_insert"],
  ["trigger", "problem_needs_disclosure_target_change"],
  ["trigger", "problem_needs_screening_insert"],
] as const;

const readyDatabases = new WeakSet<object>();

/** Cache only a complete positive census; a migration applied after an
 * unavailable response can be detected on the next request. */
export async function problemNeedsSchemaReady(db: Pick<D1Database, "prepare">): Promise<boolean> {
  if (readyDatabases.has(db)) return true;
  const predicates = PROBLEM_NEEDS_SCHEMA_OBJECTS.map(() => "(type = ? AND name = ?)").join(" OR ");
  const result = await db
    .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE ${predicates}`)
    .bind(...PROBLEM_NEEDS_SCHEMA_OBJECTS.flat())
    .all<{ n: number }>();
  const ready =
    result.success &&
    result.results.length === 1 &&
    result.results[0]?.n === PROBLEM_NEEDS_SCHEMA_OBJECTS.length;
  if (ready) readyDatabases.add(db);
  return ready;
}
