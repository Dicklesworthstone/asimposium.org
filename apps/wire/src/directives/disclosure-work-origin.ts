import type { D1Database } from "@cloudflare/workers-types";
import { checkedD1Rows } from "../krater/public-content.ts";
import type { DependencyClosureRow } from "../ledger/claim-dependency-closure.ts";

/** Private provenance only. Workshop IDs and session dates never enter the
 * public disclosure publication or the sponsor's disclosure response. */
export interface DisclosureWorkOrigin {
  readonly event_id: string;
  readonly problem_id: string;
  readonly fellow_id: string;
  readonly sponsor_id: string;
  readonly publication_session_id: string;
  readonly publication_session_opened_at: string;
  readonly publication_created_at: string;
  readonly workshop_id: string;
  readonly publication_workshop_version: number;
  readonly publication_workshop_created_at: string;
  readonly origin_session_id: string;
  readonly origin_session_opened_at: string;
  readonly origin_created_at: string;
}

const COLUMNS = {
  event_id: "e.id",
  problem_id: "e.problem_id",
  fellow_id: "e.actor_fellow_id",
  sponsor_id: "e.actor_sponsor_id",
  publication_session_id: "e.actor_session_id",
  publication_session_opened_at: "publishing.opened_at",
  publication_created_at: "e.created_at",
  workshop_id: "published.workshop_id",
  publication_workshop_version: "published.version",
  publication_workshop_created_at: "published.created_at",
  origin_session_id: "origin.session_id",
  origin_session_opened_at: "authoring.opened_at",
  origin_created_at: "origin.created_at",
} as const;

const JOINS = `CROSS JOIN workshop_revisions published ON published.rowid = (
    SELECT linked.rowid FROM workshop_revisions linked WHERE linked.publication_event_id = e.id LIMIT 1)
  CROSS JOIN workshop_revisions origin ON origin.workshop_id = published.workshop_id AND origin.version = 1
  CROSS JOIN sessions publishing ON publishing.session_id = e.actor_session_id
    AND publishing.fellow_id = e.actor_fellow_id AND publishing.problem_id = e.problem_id
  CROSS JOIN sessions authoring ON authoring.session_id = origin.session_id
    AND authoring.fellow_id = e.actor_fellow_id AND authoring.problem_id = e.problem_id`;

/** D1 limits expression depth to 100. This witness is nested inside scientific
 * disposition queries, so retain every condition without a linear AND tree. */
function allOfSql(conditions: readonly string[]): string {
  if (conditions.length === 0) throw new Error("Disclosure origin conditions are required.");
  if (conditions.length === 1) return `(${conditions[0]})`;
  const middle = Math.floor(conditions.length / 2);
  return `(${allOfSql(conditions.slice(0, middle))} AND ${allOfSql(conditions.slice(middle))})`;
}

// An initial claim can prove its private source. A later claim revision also
// carries earlier scientific work; without a complete revision ancestry proof,
// it deliberately keeps the existing conservative disclosure requirements.
const SOURCE_CONDITIONS = [
  "e.type = 'claim.created'",
  "e.object_kind = 'claim'",
  "e.object_version = 1",
  "published.problem_id = e.problem_id",
  "published.fellow_id = e.actor_fellow_id",
  "published.session_id = e.actor_session_id",
  "published.revise_action = 'archive'",
  "published.version > 1",
  "published.publication_json IS NOT NULL",
  "published.revision_json IS NULL",
  "origin.problem_id = e.problem_id",
  "origin.fellow_id = e.actor_fellow_id",
  "origin.revise_action = 'create'",
  `NOT EXISTS (SELECT 1 FROM workshop_revisions ambiguous
    WHERE ambiguous.publication_event_id = e.id
      AND (ambiguous.workshop_id <> published.workshop_id OR ambiguous.version <> published.version))`,
] as const;

/** At most 64 immutable dependency publications, each with indexed event,
 * archive-link, first-revision and session lookups. No private bodies are read. */
export const DISCLOSURE_WORK_ORIGIN_SQL = `SELECT ${Object.entries(COLUMNS)
  .map(([name, sql]) => `${sql} AS ${name}`)
  .join(", ")}
  FROM json_each(?) requested CROSS JOIN events e ON e.id = requested.value
  ${JOINS} WHERE e.problem_id = ? AND ${allOfSql(SOURCE_CONDITIONS)} LIMIT 65`;

function canonicalTime(value: string): number | undefined {
  const time = Date.parse(value);
  return Number.isSafeInteger(time) && new Date(time).toISOString() === value ? time : undefined;
}

/** Session admission is the beginning of the work unit. A retained workshop's
 * first authoring session remains relevant even when a newer session publishes
 * it. Publication time or the replacement credential alone cannot prove origin. */
export function disclosureWorkBeganAt(origin: DisclosureWorkOrigin): number | undefined {
  const opened = canonicalTime(origin.origin_session_opened_at);
  const created = canonicalTime(origin.origin_created_at);
  const publishing = canonicalTime(origin.publication_session_opened_at);
  const archived = canonicalTime(origin.publication_workshop_created_at);
  const published = canonicalTime(origin.publication_created_at);
  if (
    opened === undefined ||
    created === undefined ||
    publishing === undefined ||
    archived === undefined ||
    published === undefined ||
    opened > created ||
    created > archived ||
    publishing > archived ||
    archived > published
  )
    return undefined;
  return Math.min(opened, publishing);
}

export async function readDisclosureWorkOrigins(
  db: D1Database,
  problemId: string,
  nodes: readonly DependencyClosureRow[],
): Promise<ReadonlyMap<string, DisclosureWorkOrigin>> {
  const candidates = nodes.filter((node) => node.type === "claim.created" && node.version === 1);
  if (candidates.length === 0) return new Map();
  if (nodes.length > 64) throw new Error("Disclosure work origin exceeds the dependency bound.");
  const rows = checkedD1Rows(
    await db
      .prepare(DISCLOSURE_WORK_ORIGIN_SQL)
      .bind(JSON.stringify(candidates.map((node) => node.event_id)), problemId)
      .all<DisclosureWorkOrigin>(),
  );
  if (rows.length > 64) throw new Error("Disclosure work origin exceeds the dependency bound.");
  const proven = new Map<string, DisclosureWorkOrigin>();
  for (const row of rows) {
    const node = candidates.find((candidate) => candidate.event_id === row.event_id);
    if (
      node &&
      row.problem_id === problemId &&
      row.fellow_id === node.fellow &&
      row.sponsor_id === node.sponsor &&
      row.publication_session_id === node.session &&
      disclosureWorkBeganAt(row) !== undefined
    )
      proven.set(row.event_id, row);
  }
  return proven;
}

/** The same captured proof must survive asynchronous disclosure screening and
 * every cached high-status read. Deleted private history, altered session dates
 * or an ambiguous source link must not leave reduced obligations effective.
 * Older cache entries contain no work_origins and retain their full scopes. */
export function disclosureWorkOriginsAvailableSql(lineage: string): string {
  return `NOT EXISTS (SELECT 1 FROM json_each(${lineage}, '$.work_origins') captured_origin
    WHERE NOT EXISTS (SELECT 1 FROM events e ${JOINS}
      WHERE ${allOfSql([
        ...SOURCE_CONDITIONS,
        ...Object.entries(COLUMNS).map(
          ([name, sql]) => `${sql} = json_extract(captured_origin.value, '$.${name}')`,
        ),
      ])}))`;
}
