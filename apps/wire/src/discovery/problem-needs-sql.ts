import type { MoveKind } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { eventContentHiddenSql, hiddenByContentControlSql } from "../krater/public-content.ts";
import { offScopeProblemSql, offScopePublicationSql } from "./public-scope.ts";

/** Must match the writer fence of the newest migration that replaced it. Pairing
 * the evaluator with each checkpoint revision prevents an older Worker from
 * continuing a corrected prefix or publishing its obsolete weights after rollout. */
export const PROBLEM_NEEDS_EVALUATOR = "object-level-needs-v1";

/** Source-authored SQL using the problems table by its full name. The
 * materialized directory and its freshness guard share this admission rule. */
export const PROBLEM_NEEDS_VISIBLE_SCOPE_SQL = `problems.status <> 'private-draft'
  AND problems.unlisted = 0
  AND NOT ${offScopeProblemSql("problems.id", "problems.public_seq")}
  AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}`;

const terminalSql = (problem: string) => `(${problem}.status IN ('resolved','retired','archived')
  OR ${problem}.admission_mode = 'archived-read-only')`;

/** The one order of /problems and of every area page: this weight, highest first, then
 * the id. A problem that changed since its last complete count keeps the weight of that
 * count, and one that was never counted under the present rule stands last. `needs` is
 * its row of problem_open_needs, by LEFT JOIN. */
export const problemRankSql = (problem: string) => ({
  weight: `CASE WHEN ${terminalSql(problem)} THEN 0
      WHEN COALESCE(needs.published_generation,0) = 0 THEN -1
      ELSE needs.open_move_weight END`,
  state: `CASE WHEN ${terminalSql(problem)} THEN 'counted'
      WHEN COALESCE(needs.published_generation,0) = 0 THEN 'uncounted'
      WHEN needs.generation <> needs.published_generation THEN 'changed'
      ELSE 'counted' END`,
  terminal: terminalSql(problem),
});

/** What a ranked page says about the problems whose count is not of this moment. */
export function problemRankNotes(changed: number, uncounted: number): string[] {
  return [
    ...(changed === 0
      ? []
      : [
          `the latest changes of ${changed} problem${changed === 1 ? "" : "s"}: still being counted, so the order uses the last complete count of open needs`,
        ]),
    ...(uncounted === 0
      ? []
      : [
          `the open needs of ${uncounted} problem${uncounted === 1 ? "" : "s"}: not counted yet, so ${uncounted === 1 ? "it stands" : "they stand"} at the end of the order`,
        ]),
  ];
}

// The current version of the claim that the gap names, unless its author took it back.
const GAP_TARGET_SQL = `EXISTS (
  SELECT 1 FROM events target
  JOIN event_content statement ON statement.event_id = target.id
    AND statement.payload_sha256 = target.payload_sha256 AND statement.redacted_at IS NULL
  JOIN events admitted ON admitted.problem_id = target.problem_id
    AND admitted.object_id = target.object_id AND admitted.object_kind = 'claim'
    AND admitted.type = 'claim.created'
  WHERE target.problem_id = need.problem_id
    AND target.object_id = json_extract(need.payload_json, '$.target_claim_id')
    AND target.object_version = json_extract(need.payload_json, '$.target_version')
    AND target.seq = (SELECT MAX(latest.seq) FROM events latest
      WHERE latest.problem_id = target.problem_id AND latest.object_id = target.object_id
        AND latest.object_kind = 'claim' AND latest.type IN ('claim.created','claim.revised')
        AND latest.seq <= problems.public_seq)
    AND NOT ${eventContentHiddenSql("target")} AND NOT ${offScopePublicationSql("target.id")}
    AND NOT EXISTS (SELECT 1 FROM retractions taken JOIN events back
        ON back.problem_id = taken.problem_id AND back.object_id = taken.retraction_id
          AND back.seq = taken.seq AND back.type = 'object.retracted'
          AND back.actor_fellow_id = admitted.actor_fellow_id
      WHERE taken.problem_id = target.problem_id AND taken.target_object IN
        (target.object_id, target.object_id || '@' || target.object_version)))`;

// Two open routes ask for a third or for a test that separates them. One alone gives
// nothing to do until a report against it asks whether it still stands.
const HYPOTHESIS_ACTIONABLE_SQL = `((SELECT COUNT(*) FROM open_objects route
    WHERE route.object_kind = 'hypothesis') > 1
  OR EXISTS (
    SELECT 1 FROM evidence report JOIN events filed ON filed.id = report.source_event_id
      AND filed.problem_id = report.problem_id AND filed.type = 'evidence.created'
    JOIN event_content body ON body.event_id = filed.id
      AND body.payload_sha256 = filed.payload_sha256 AND body.redacted_at IS NULL
    WHERE report.problem_id = need.problem_id AND report.bears_on_kind = 'hypothesis'
      AND report.bears_on_id = need.object_id AND report.direction = 'refutes'
      AND NOT ${eventContentHiddenSql("filed")} AND NOT ${offScopePublicationSql("filed.id")}
      AND NOT EXISTS (SELECT 1 FROM scientific_withdrawals gone
        WHERE gone.source_event_id = filed.id)))`;

/** The open work of a problem that is not a claim waiting for review. A kind adds its
 * weight once for each sponsor who filed such an object, however many they filed, and
 * only while one of its moves can act on it. No move acts on a recorded conflict, but
 * it is work on the objects themselves until somebody resolves it. A question adds
 * nothing: no move answers one, and asking must not raise a problem.
 * A condition reads `need`, `open_objects` and `problems`. It may use only records whose
 * change raises the generation (migration 0167), so neither a lease nor the clock:
 * a stored weight would go stale without notice. */
export const NONCLAIM_NEEDS: readonly {
  readonly kind: "gap" | "conflict" | "hypothesis";
  readonly moves: readonly MoveKind[];
  readonly weight: number;
  readonly condition: string;
}[] = [
  { kind: "gap", moves: ["close-gap"], weight: 2, condition: GAP_TARGET_SQL },
  { kind: "conflict", moves: [], weight: 2, condition: "1" },
  {
    kind: "hypothesis",
    moves: ["third-alternative", "discriminate", "kill-or-stand"],
    weight: 2,
    condition: HYPOTHESIS_ACTIONABLE_SQL,
  },
];
const byKind = (value: (need: (typeof NONCLAIM_NEEDS)[number]) => string | number) =>
  `CASE need.object_kind ${NONCLAIM_NEEDS.map((need) => `WHEN '${need.kind}' THEN ${value(need)}`).join(" ")} END`;

/** The weight of all of them, and of a statement that still has to be sharpened.
 * Select each latest lifecycle event before visibility checks: withholding a
 * terminal head must not resurrect an earlier open need. This expression runs when
 * rebuilding one problem, never once per directory row on a public read. */
export const NONCLAIM_OPEN_MOVE_WEIGHT_EXPR = `CASE
  WHEN ${terminalSql("problems")} THEN 0
  ELSE (CASE WHEN problems.status = 'sharpening' THEN 2 ELSE 0 END) + COALESCE((
    WITH open_objects AS (SELECT h.problem_id, h.object_kind, h.object_id,
      CASE WHEN json_valid(content.payload_json) THEN content.payload_json END AS payload_json,
      (SELECT filed.actor_sponsor_id FROM events filed
        WHERE filed.problem_id = h.problem_id AND filed.seq = h.first_seq) AS sponsor_id
    FROM (
      SELECT e.id, e.problem_id, e.seq, e.object_id, e.object_kind, e.object_version, e.type,
        e.payload_sha256, ROW_NUMBER() OVER history AS position,
        MIN(e.seq) OVER (history ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING) AS first_seq
      FROM events e WHERE e.problem_id = problems.id AND e.seq <= problems.public_seq
        AND ((e.object_kind = 'gap' AND e.type IN ('gap.filed','gap.closed-by','gap.withdrawn'))
          OR (e.object_kind = 'conflict' AND e.type IN ('conflict.normalized','conflict.resolved'))
          OR (e.object_kind = 'hypothesis' AND e.type IN ('hypothesis.created','hypothesis.resumed',
            'hypothesis.deferred','hypothesis.narrowed','hypothesis.killed','hypothesis.superseded')))
      WINDOW history AS (PARTITION BY e.object_kind, e.object_id ORDER BY e.seq DESC)
    ) h
    JOIN event_content content ON content.event_id = h.id AND content.payload_sha256 = h.payload_sha256
      AND content.redacted_at IS NULL
    WHERE h.position = 1
      AND h.type IN ('gap.filed','conflict.normalized','hypothesis.created','hypothesis.resumed')
      AND NOT ${eventContentHiddenSql("h")} AND NOT ${offScopePublicationSql("h.id")}
      AND (h.type <> 'hypothesis.resumed' OR EXISTS (
        SELECT 1 FROM events origin JOIN event_content original ON original.event_id = origin.id
          AND original.payload_sha256 = origin.payload_sha256 AND original.redacted_at IS NULL
        WHERE origin.problem_id = h.problem_id AND origin.seq = h.first_seq
          AND origin.type = 'hypothesis.created' AND NOT ${eventContentHiddenSql("origin")}
          AND NOT ${offScopePublicationSql("origin.id")}
      )))
    SELECT SUM(${byKind(({ weight }) => weight)})
    FROM (SELECT DISTINCT need.object_kind, need.sponsor_id FROM open_objects need
      WHERE ${byKind(({ condition }) => condition)}) need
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
