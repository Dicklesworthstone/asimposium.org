import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import { isClosedProblem } from "@asimposium/contracts/closed-problems";
import {
  CLAIM_MAPPING_MAX_ENTRIES,
  type MergedHere,
  MergeSourceClaimSchema,
  MergeTargetClaimSchema,
  PROBLEM_MERGES_PAGE_LIMIT,
  PROBLEM_MERGES_SCHEMA_ID,
  type ProblemMergesResponse,
  ProblemMergesResponseSchema,
} from "@asimposium/contracts/problem-merges";
import type { MergeNotice } from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import {
  checkedD1Batch,
  checkedD1Rows,
  eventContentHiddenSql,
  hiddenByContentControlSql,
} from "../krater/public-content.ts";

/** A redirect follows at most this many merges, and never a loop. */
export const MAX_MERGE_HOPS = 8;

export interface MergeDestination {
  /** The end of the chain, or null when it cannot be named to a reader. */
  readonly problem_id: string | null;
  /** A current control hides it: its address gives the ordinary refusal. */
  readonly hidden: boolean;
  /** It ended too, so new work does not belong there either. */
  readonly closed: boolean;
}

const nameableSql = (problem: string) =>
  `(${problem}.status <> 'private-draft' AND ${problem}.unlisted = 0
    AND NOT ${hiddenByContentControlSql(`${problem}.id`, "'problem'")})`;

const DESTINATION_SQL = `WITH RECURSIVE chain(id, next, hop) AS (
  SELECT id, canonical_problem_id, 0 FROM problems
  WHERE id = ? AND status <> 'private-draft' AND canonical_problem_id IS NOT NULL
    AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}
  UNION ALL
  SELECT step.id, step.canonical_problem_id, chain.hop + 1
  FROM chain JOIN problems step ON step.id = chain.next
  WHERE chain.hop < ${MAX_MERGE_HOPS} AND step.status <> 'private-draft'
)
SELECT last.id, last.next, last.hop,
  ${hiddenByContentControlSql("last.id", "'problem'")} AS hidden,
  ${nameableSql("destination")} AS nameable, destination.status
FROM chain last JOIN problems destination ON destination.id = last.id
ORDER BY last.hop DESC LIMIT 1`;

interface DestinationRow {
  id: string;
  next: string | null;
  hop: number;
  hidden: number;
  nameable: number;
  status: string;
}

function destinationOf(rows: readonly DestinationRow[]): MergeDestination | null {
  const last = rows[0];
  if (last === undefined) return null;
  if (rows.length !== 1 || ![0, 1].includes(last.hidden) || ![0, 1].includes(last.nameable))
    throw new Error("PROBLEM_MERGES_INVALID");
  // A loop, a chain that is too long, or a problem that is not public.
  const unnamed = { problem_id: null, closed: false };
  if (last.hop === 0 || last.next !== null) return { ...unnamed, hidden: false };
  if (last.hidden === 1) return { ...unnamed, hidden: true };
  return {
    problem_id:
      last.nameable === 1 && PublicLedgerProblemIdSchema.safeParse(last.id).success
        ? last.id
        : null,
    hidden: false,
    closed: isClosedProblem(last.status),
  };
}

/** Where a merged problem's work went, or null when it was never merged. It
 * follows the same visibility rule as the other faces of both problems. */
export async function readMergeDestination(
  db: D1Database,
  problemId: string,
): Promise<MergeDestination | null> {
  return destinationOf(
    checkedD1Rows(
      await db.prepare(DESTINATION_SQL).bind(problemId).all<DestinationRow>(),
      "PROBLEM_MERGES_UNAVAILABLE",
    ),
  );
}

/** Whether a public problem ended without a merge, so that no other one took over its work. */
export async function closedWithoutMerge(db: D1Database, problemId: string): Promise<boolean> {
  const rows = checkedD1Rows(
    await db
      .prepare(
        "SELECT status FROM problems WHERE id = ? AND canonical_problem_id IS NULL AND status <> 'private-draft'",
      )
      .bind(problemId)
      .all<{ status: string }>(),
    "PROBLEM_MERGES_UNAVAILABLE",
  );
  return rows[0] !== undefined && isClosedProblem(rows[0].status);
}

/** Whether a reader may be told this problem's id. The destination of a merge
 * and the source of a fork follow this one rule. */
export async function canNameProblem(db: D1Database, problemId: string): Promise<boolean> {
  const rows = checkedD1Rows(
    await db
      .prepare(`SELECT ${nameableSql("named")} AS nameable FROM problems named WHERE named.id = ?`)
      .bind(problemId)
      .all<{ nameable: number }>(),
    "PROBLEM_MERGES_UNAVAILABLE",
  );
  return rows[0]?.nameable === 1;
}

/** The first entry of a proposed mapping that names no recorded claim. Public
 * claims and their versions are never deleted, so an entry that is right when
 * the command is checked is still right when the merge is written. */
export async function unknownMappedClaim(
  db: D1Database,
  problemId: string,
  canonicalProblemId: string,
  mapping: Readonly<Record<string, string>>,
): Promise<{ readonly problem_id: string; readonly claim: string } | undefined> {
  const rows = checkedD1Rows(
    await db
      .prepare(
        `SELECT entry.key AS claim, entry.value AS maps_to,
           EXISTS (SELECT 1 FROM claims WHERE problem_id = ? AND id = entry.key) AS source_found,
           EXISTS (SELECT 1 FROM claim_versions WHERE problem_id = ?
             AND claim_id = ${TARGET_CLAIM} AND version = ${TARGET_VERSION}) AS target_found
         FROM json_each(?) entry`,
      )
      .bind(problemId, canonicalProblemId, JSON.stringify(mapping))
      .all<{ claim: string; maps_to: string; source_found: number; target_found: number }>(),
    "PROBLEM_MERGES_UNAVAILABLE",
  );
  if (rows.length !== Object.keys(mapping).length) throw new Error("PROBLEM_MERGES_UNAVAILABLE");
  for (const row of rows) {
    if (row.source_found !== 1) return { problem_id: problemId, claim: row.claim };
    if (row.target_found !== 1) return { problem_id: canonicalProblemId, claim: row.maps_to };
  }
  return undefined;
}

/** One published claim version that a reader can open now. The two SQL
 * expressions are code-owned; the values they read are recorded merge data. */
const readableClaimSql = (problem: string, claim: string, version: string) => `EXISTS (
  SELECT 1 FROM events claim_event
  WHERE claim_event.problem_id = ${problem}.id AND claim_event.object_id = ${claim}
    AND claim_event.object_version = ${version} AND claim_event.object_kind = 'claim'
    AND claim_event.type IN ('claim.created', 'claim.revised')
    AND claim_event.seq <= ${problem}.public_seq
    AND NOT ${eventContentHiddenSql("claim_event")}
)`;

const TARGET_CLAIM = "substr(entry.value, 1, instr(entry.value, '@') - 1)";
const TARGET_VERSION = "CAST(substr(entry.value, instr(entry.value, '@') + 1) AS INTEGER)";

/** Every recorded entry, and whether both of its claims can be shown. */
const MAPPING_SELECT = `SELECT merged.problem_id AS source, merged.canonical_problem_id AS target,
  entry.key AS claim, CASE WHEN entry.type = 'text' THEN entry.value END AS maps_to,
  CASE WHEN entry.type = 'text' AND ${nameableSql("target_problem")}
    AND ${readableClaimSql("source_problem", "entry.key", "1")}
    AND ${readableClaimSql("target_problem", TARGET_CLAIM, TARGET_VERSION)}
    THEN 1 ELSE 0 END AS shown
FROM problem_merges merged
JOIN problems source_problem ON source_problem.id = merged.problem_id
JOIN problems target_problem ON target_problem.id = merged.canonical_problem_id
JOIN json_each(merged.claim_mapping_json) entry`;

interface MappingRow {
  source: string;
  target: string;
  claim: string;
  maps_to: string | null;
  shown: number;
}

const claimNumberOrder = (left: string, right: string) =>
  left.length - right.length || (left < right ? -1 : left > right ? 1 : 0);

function mappingOf(
  rows: readonly MappingRow[],
): Pick<MergedHere, "claim_mapping" | "mappings_withheld"> {
  const shown = rows
    .filter(
      (row) =>
        row.shown === 1 &&
        MergeSourceClaimSchema.safeParse(row.claim).success &&
        MergeTargetClaimSchema.safeParse(row.maps_to).success,
    )
    .sort((left, right) => claimNumberOrder(left.claim, right.claim))
    .slice(0, CLAIM_MAPPING_MAX_ENTRIES);
  return {
    claim_mapping: shown.map((row) => ({ claim: row.claim, maps_to: row.maps_to! })),
    mappings_withheld: rows.length - shown.length,
  };
}

/** What to say on an address below a merged problem. Null: it was not merged. */
export async function readMergeNotice(
  db: D1Database,
  problemId: string,
  claimId?: string,
): Promise<{ readonly destination: MergeDestination; readonly notice: MergeNotice } | null> {
  const destination = await readMergeDestination(db, problemId);
  if (destination === null) return null;
  const notice = { problem_id: problemId, surviving_problem_id: destination.problem_id };
  if (claimId === undefined) return { destination, notice };
  const [entry] = checkedD1Rows(
    await db
      .prepare(`${MAPPING_SELECT} WHERE merged.problem_id = ? AND entry.key = ?`)
      .bind(problemId, claimId)
      .all<MappingRow>(),
    "PROBLEM_MERGES_UNAVAILABLE",
  );
  const mapped = entry === undefined ? undefined : mappingOf([entry]).claim_mapping[0];
  const mapped_to =
    mapped === undefined ? null : { problem_id: entry!.target, claim: mapped.maps_to };
  return { destination, notice: { ...notice, claim: { id: claimId, mapped_to } } };
}

interface HeadRow {
  id: string;
  status: string;
  unlisted: number;
  target: string | null;
  merged_at: string | null;
  target_nameable: number | null;
  withheld: number;
}

/** The merge record of one problem, in both directions, from one snapshot. */
export async function readProblemMerges(
  db: D1Database,
  problemId: string,
  after?: string,
): Promise<{ readonly face: ProblemMergesResponse; readonly unlisted: boolean } | null> {
  const statements = [
    db
      .prepare(
        `SELECT problem.id, problem.status, problem.unlisted, merged.canonical_problem_id AS target,
           merged.created_at AS merged_at,
           (SELECT ${nameableSql("target_problem")} FROM problems target_problem
            WHERE target_problem.id = merged.canonical_problem_id) AS target_nameable,
           (SELECT COUNT(*) FROM problem_merges here JOIN problems source ON source.id = here.problem_id
            WHERE here.canonical_problem_id = problem.id AND NOT ${nameableSql("source")}) AS withheld
         FROM problems problem LEFT JOIN problem_merges merged ON merged.problem_id = problem.id
         WHERE problem.id = ? AND problem.status <> 'private-draft'
           AND NOT ${hiddenByContentControlSql("problem.id", "'problem'")}`,
      )
      .bind(problemId),
    db.prepare(DESTINATION_SQL).bind(problemId),
    db
      .prepare(
        `SELECT here.problem_id, here.created_at AS merged_at
         FROM problem_merges here JOIN problems source ON source.id = here.problem_id
         WHERE here.canonical_problem_id = ? AND here.problem_id > ? AND ${nameableSql("source")}
         ORDER BY here.problem_id LIMIT ${PROBLEM_MERGES_PAGE_LIMIT + 1}`,
      )
      .bind(problemId, after ?? ""),
    db.prepare(`${MAPPING_SELECT} WHERE merged.problem_id = ?`).bind(problemId),
    db
      .prepare(
        `${MAPPING_SELECT} WHERE merged.problem_id IN (
           SELECT here.problem_id FROM problem_merges here JOIN problems source ON source.id = here.problem_id
           WHERE here.canonical_problem_id = ? AND here.problem_id > ? AND ${nameableSql("source")}
           ORDER BY here.problem_id LIMIT ${PROBLEM_MERGES_PAGE_LIMIT})`,
      )
      .bind(problemId, after ?? ""),
  ];
  const [headRows, destinationRows, mergedRows, ownRows, mappingRows] = checkedD1Batch(
    await db.batch(statements),
    statements.length,
    "PROBLEM_MERGES_UNAVAILABLE",
  ).map((result) => checkedD1Rows(result, "PROBLEM_MERGES_UNAVAILABLE"));
  const head = headRows?.[0] as HeadRow | undefined;
  if (head === undefined) return null;
  if (head.id !== problemId || ![0, 1].includes(head.unlisted))
    throw new Error("PROBLEM_MERGES_INVALID");
  const destination = destinationOf(destinationRows as DestinationRow[]);
  const merged = mergedRows as { problem_id: string; merged_at: string }[];
  const mappings = mappingRows as MappingRow[];
  const page = merged.slice(0, PROBLEM_MERGES_PAGE_LIMIT);
  const hasMore = merged.length > page.length;
  return {
    unlisted: head.unlisted === 1,
    face: ProblemMergesResponseSchema.parse({
      schema: PROBLEM_MERGES_SCHEMA_ID,
      problem_id: problemId,
      problem_status: head.status as ProblemMergesResponse["problem_status"],
      merged_into:
        head.target === null
          ? null
          : {
              problem_id: head.target_nameable === 1 ? head.target : null,
              surviving_problem_id: destination?.problem_id ?? null,
              merged_at: head.merged_at,
              ...mappingOf(ownRows as MappingRow[]),
            },
      merged_here: page.map((row) => ({
        problem_id: row.problem_id,
        merged_at: row.merged_at,
        ...mappingOf(mappings.filter((entry) => entry.source === row.problem_id)),
      })),
      merged_here_withheld: head.withheld,
      has_more: hasMore,
      next_after: hasMore ? page.at(-1)!.problem_id : null,
    }),
  };
}
