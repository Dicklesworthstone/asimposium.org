import {
  type HypothesesResponse,
  type PublicHypothesis,
  PublicHypothesisIdSchema,
} from "@asimposium/contracts/hypotheses";
import type { D1Database } from "@cloudflare/workers-types";
import { hiddenByContentControlSql } from "../krater/public-content";
import { listedScreeningNotice } from "../screening/publication-notice.ts";
import { hypothesisIsIncomplete } from "./hypotheses-face.ts";

export const HYPOTHESIS_PAGE_SIZE = 8;
// The strict request admits 83,536 scientific UTF-16 code units. JSON escaping
// can use six bytes each; leave room for canonical server attribution/ancestry.
// Public response pages are independently bounded after complete decoding.
export const HYPOTHESIS_CONTENT_BYTES = 512 * 1024;
const SCHEMA = "https://a.asimposium.org/schemas/hypotheses.v1.json";
const ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const HASH = /^[0-9a-f]{64}$/;

export interface HypothesisDecoders {
  publication(value: unknown): PublicHypothesis["content"];
  kill(value: unknown): PublicHypothesis["kill"];
  lifecycle?(value: unknown): PublicHypothesis["lifecycle"];
}
export interface HypothesisReadQuery {
  through?: number;
  after?: number;
}
export class HypothesisReadError extends Error {
  readonly code: "CURSOR_INVALID" | "HYPOTHESES_UNAVAILABLE";
  constructor(code: "CURSOR_INVALID" | "HYPOTHESES_UNAVAILABLE") {
    super(code);
    this.code = code;
  }
}
export const HYPOTHESIS_HEAD_SQL = `SELECT id, public_seq,
  COALESCE(?, public_seq) AS cursor, unlisted
  FROM problems WHERE id = ? AND status <> 'private-draft'
    AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}
`;

/** Current controls withhold bodies, even at an older scientific cursor.
 * List admissions remain in place as unavailable records: removing them
 * before pagination could manufacture an empty or two-route frontier. */
function visibleContentSql(event: string): string {
  return `NOT ${hiddenByContentControlSql(`${event}.problem_id`, `${event}.object_id`)}
    AND NOT ${hiddenByContentControlSql(`${event}.problem_id`, `${event}.object_id || '@' || ${event}.object_version`)}
    AND NOT ${hiddenByContentControlSql(`${event}.problem_id`, `'#' || ${event}.seq`)}`;
}

/** First admission controls pagination, latest envelope controls lifecycle.
 * Exact reads constrain admissions before grouping, not after paging through
 * unrelated history. The shared decoder owns both list and item semantics.
 * Eliminated-route selection happens before LIMIT, not by filtering one page
 * of active work. A recorded kill with an unknown later lifecycle is retained
 * as unavailable rather than silently erased from negative knowledge. Generic
 * leases share the object identity but do not change its scientific history;
 * exclude only their known events, before selecting heads or computing LAG. */
function hypothesisRowsSql(exact: boolean, killedOnly = false): string {
  return `
WITH cut AS (
  SELECT id, COALESCE(?, public_seq) AS cursor FROM problems
  WHERE id = ? AND status <> 'private-draft'
    AND COALESCE(?, public_seq) <= public_seq
    AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}
), admissions AS (
  SELECT e.object_id, MIN(e.seq) AS first_seq, COUNT(*) AS creations
  FROM events e JOIN cut p ON p.id = e.problem_id
  WHERE e.object_kind = 'hypothesis' AND e.type = 'hypothesis.created' AND e.seq <= p.cursor
    ${exact ? "AND e.object_id = ?" : ""}
  GROUP BY e.object_id
), page AS (
  SELECT a.object_id, a.creations, c.id AS creation_id, h.id AS head_id
  FROM admissions a JOIN cut p
  JOIN events c ON c.problem_id = p.id AND c.seq = a.first_seq
  JOIN events h ON h.problem_id = p.id AND h.seq = (
    SELECT MAX(e.seq) FROM events e WHERE e.problem_id = p.id
      AND e.object_kind = 'hypothesis' AND e.object_id = a.object_id AND e.seq <= p.cursor
      AND e.type NOT IN ('lease.acquired', 'lease.released', 'lease.challenged')
  )
  WHERE a.first_seq > ? AND (? = 0 OR h.type NOT IN (
    'hypothesis.killed', 'hypothesis.deferred', 'hypothesis.narrowed', 'hypothesis.superseded'
  ))
    ${
      killedOnly
        ? `AND EXISTS (
      SELECT 1 FROM events killed WHERE killed.problem_id = p.id
        AND killed.object_kind = 'hypothesis' AND killed.object_id = a.object_id
        AND killed.type = 'hypothesis.killed' AND killed.seq <= p.cursor
    )`
        : ""
    }
    ${exact ? `AND NOT ${hiddenByContentControlSql("p.id", "a.object_id")}` : ""}
  ORDER BY a.first_seq LIMIT ?
), history AS (
  SELECT e.object_id, e.id, e.type, e.object_version, e.actor_fellow_id,
    LAG(e.id) OVER (PARTITION BY e.object_id ORDER BY e.seq) AS previous_event_id,
    LAG(e.type) OVER (PARTITION BY e.object_id ORDER BY e.seq) AS previous_type
  FROM page p JOIN cut scope
  JOIN events e ON e.problem_id = scope.id AND e.object_kind = 'hypothesis'
    AND e.object_id = p.object_id AND e.seq <= scope.cursor
    AND e.type NOT IN ('lease.acquired', 'lease.released', 'lease.challenged')
)
SELECT p.object_id AS hypothesis_id, p.creations,
  c.problem_id, c.id AS event_id, c.seq, c.object_version, c.created_at, c.payload_sha256,
  c.actor_fellow_id AS fellow_id, c.actor_sponsor_id AS sponsor_id,
  c.actor_session_id AS session_id, c.model_string_self_declared AS model_self_declared,
  c.harness AS harness_self_declared,
  screen.provenance_json AS screening_provenance_json,
  last_screen.provenance_json AS last_screening_provenance_json,
  CASE WHEN cc.redacted_at IS NULL
    AND ${visibleContentSql("c")}
    AND length(CAST(cc.payload_json AS BLOB)) <= ? THEN cc.payload_json END AS payload_json,
  h.id AS last_event_id, h.seq AS last_seq, h.type AS last_type, h.object_version AS last_version,
  h.created_at AS last_created_at, h.payload_sha256 AS last_payload_sha256,
  h.actor_fellow_id AS last_fellow_id, h.actor_sponsor_id AS last_sponsor_id,
  h.actor_session_id AS last_session_id, h.model_string_self_declared AS last_model_self_declared,
  h.harness AS last_harness_self_declared,
  state.previous_event_id,
  EXISTS (
    SELECT 1 FROM history invalid WHERE invalid.object_id = p.object_id AND (
      invalid.object_version <> 1 OR NOT (
        (invalid.type = 'hypothesis.created' AND invalid.previous_event_id IS NULL) OR
        (invalid.type = 'hypothesis.deferred' AND invalid.previous_type IN ('hypothesis.created', 'hypothesis.resumed')) OR
        (invalid.type = 'hypothesis.resumed' AND invalid.previous_type = 'hypothesis.deferred') OR
        (invalid.type IN ('hypothesis.killed', 'hypothesis.narrowed', 'hypothesis.superseded')
          AND invalid.previous_type IN ('hypothesis.created', 'hypothesis.resumed', 'hypothesis.deferred'))
      ) OR (invalid.type IN ('hypothesis.deferred', 'hypothesis.resumed', 'hypothesis.narrowed', 'hypothesis.superseded')
        AND invalid.actor_fellow_id IS NOT c.actor_fellow_id)
    )
  ) AS invalid_history,
  CASE WHEN hc.redacted_at IS NULL
    AND ${visibleContentSql("h")}
    AND length(CAST(hc.payload_json AS BLOB)) <= ? THEN hc.payload_json END AS last_payload_json
FROM page p JOIN events c ON c.id = p.creation_id JOIN events h ON h.id = p.head_id
JOIN history state ON state.id = h.id
LEFT JOIN event_content cc ON cc.event_id = c.id AND cc.payload_sha256 = c.payload_sha256
LEFT JOIN event_content hc ON hc.event_id = h.id AND hc.payload_sha256 = h.payload_sha256
LEFT JOIN screening_publications screen ON screen.event_id = c.id
LEFT JOIN screening_publications last_screen ON last_screen.event_id = h.id
ORDER BY c.seq`;
}
export const HYPOTHESIS_ROWS_SQL = hypothesisRowsSql(false);
export const HYPOTHESIS_ITEM_SQL = hypothesisRowsSql(true);
export const HYPOTHESIS_KILLED_SQL = hypothesisRowsSql(false, true);

type Row = Record<string, unknown>;
function unavailable(): never {
  throw new HypothesisReadError("HYPOTHESES_UNAVAILABLE");
}
function sequence(value: unknown, minimum = 0): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= minimum;
}
/** The sequence belongs to the snapshot, so a wrong one fails the read. `undefined` says
 * that this one event cannot be shown. */
function envelope(row: Row, prefix = ""): PublicHypothesis["publication"] | undefined {
  const get = (key: string) => row[prefix + key];
  const id = get("event_id"),
    seq = get("seq"),
    at = get("created_at"),
    hash = get("payload_sha256");
  if (!sequence(seq, 1)) unavailable();
  if (
    typeof id !== "string" ||
    !ID.test(id) ||
    typeof at !== "string" ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(at) ||
    !Number.isFinite(Date.parse(at)) ||
    new Date(at).toISOString() !== at ||
    typeof hash !== "string" ||
    !HASH.test(hash) ||
    ["fellow_id", "sponsor_id", "session_id"].some((key) => {
      const value = get(key);
      return value !== null && (typeof value !== "string" || !ID.test(value));
    }) ||
    ["model_self_declared", "harness_self_declared"].some((key) => {
      const value = get(key);
      return value !== null && (typeof value !== "string" || value.length > 256);
    })
  )
    return undefined;
  return {
    event_id: id,
    seq,
    created_at: at,
    payload_sha256: hash,
    fellow_id: get("fellow_id") as string | null,
    sponsor_id: get("sponsor_id") as string | null,
    session_id: get("session_id") as string | null,
    model_self_declared: get("model_self_declared") as string | null,
    harness_self_declared: get("harness_self_declared") as string | null,
  };
}
async function verifiedContent(raw: unknown, expected: string): Promise<unknown> {
  if (typeof raw !== "string") return undefined;
  const bytes = new TextEncoder().encode(raw);
  if (bytes.length > HYPOTHESIS_CONTENT_BYTES) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  if (hex !== expected) return undefined;
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/** Selection controls are internal, never arbitrary public SQL or filters. */
export async function readHypotheses(
  db: D1Database,
  problemId: string,
  query: HypothesisReadQuery,
  decoders: HypothesisDecoders,
  selection: { liveOnly?: boolean; killedOnly?: boolean; limit?: number; target?: string } = {},
): Promise<{ face: HypothesesResponse; unlisted: boolean; leftOut: readonly number[] } | null> {
  const after = query.after ?? 0;
  const exact = selection.target !== undefined;
  const limit = exact ? 1 : (selection.limit ?? HYPOTHESIS_PAGE_SIZE);
  if (
    !/^(?!.*--)[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(problemId) ||
    !sequence(after) ||
    (selection.liveOnly !== undefined && typeof selection.liveOnly !== "boolean") ||
    (selection.killedOnly !== undefined && typeof selection.killedOnly !== "boolean") ||
    (selection.liveOnly === true && selection.killedOnly === true) ||
    (query.through !== undefined && (!sequence(query.through) || query.through < after)) ||
    (exact &&
      (!PublicHypothesisIdSchema.safeParse(selection.target).success ||
        query.after !== undefined ||
        selection.liveOnly !== undefined ||
        selection.killedOnly !== undefined ||
        selection.limit !== undefined))
  )
    throw new HypothesisReadError("CURSOR_INVALID");
  if (!sequence(limit, 1) || limit > HYPOTHESIS_PAGE_SIZE) unavailable();
  const through = query.through ?? null;
  const values: (string | number | null)[] = [through, problemId, through];
  if (selection.target !== undefined) values.push(selection.target);
  values.push(
    after,
    selection.liveOnly ? 1 : 0,
    exact ? 1 : limit + 1,
    HYPOTHESIS_CONTENT_BYTES,
    HYPOTHESIS_CONTENT_BYTES,
  );
  const result = await db.batch([
    db.prepare(HYPOTHESIS_HEAD_SQL).bind(through, problemId),
    db
      .prepare(
        exact
          ? HYPOTHESIS_ITEM_SQL
          : selection.killedOnly
            ? HYPOTHESIS_KILLED_SQL
            : HYPOTHESIS_ROWS_SQL,
      )
      .bind(...values),
  ]);
  if (
    result.length !== 2 ||
    result.some(
      (part) =>
        !part || (part as { success?: boolean }).success === false || !Array.isArray(part.results),
    ) ||
    !Array.isArray(result[0]?.results) ||
    !Array.isArray(result[1]?.results)
  )
    unavailable();
  const head = result[0].results[0] as Row | undefined;
  if (!head) return null;
  if (
    result[0].results.length !== 1 ||
    head.id !== problemId ||
    !sequence(head.public_seq) ||
    !sequence(head.cursor) ||
    (head.unlisted !== 0 && head.unlisted !== 1)
  )
    unavailable();
  const cursor = head.cursor;
  if (cursor > head.public_seq || after > cursor) throw new HypothesisReadError("CURSOR_INVALID");
  const rows = result[1].results as Row[];
  if (rows.length > (exact ? 1 : limit + 1)) unavailable();
  if (exact && rows.length === 0) return null;
  const items: PublicHypothesis[] = [];
  const omissions = new Set<HypothesesResponse["omitted"][number]>();
  const ids = new Set<string>();
  const leftOut: number[] = [];
  let previous = after;
  for (const row of rows.slice(0, limit)) {
    const id = row.hypothesis_id;
    if (
      row.problem_id !== problemId ||
      typeof id !== "string" ||
      ids.has(id) ||
      (exact && id !== selection.target) ||
      !sequence(row.seq, 1) ||
      !sequence(row.last_seq, 1) ||
      row.seq <= previous ||
      row.seq > row.last_seq ||
      row.last_seq > cursor
    )
      unavailable();
    ids.add(id);
    previous = row.seq;
    const publication = envelope(row),
      last = envelope(row, "last_");
    if (!PublicHypothesisIdSchema.safeParse(id).success || !publication || !last) {
      if (exact) unavailable();
      leftOut.push(row.seq);
      omissions.add("content_unavailable");
      continue;
    }
    const lifecycleStatus = {
      "hypothesis.deferred": "deferred",
      "hypothesis.resumed": "active",
      "hypothesis.narrowed": "narrowed",
      "hypothesis.superseded": "superseded",
    } as const;
    const lifecycleAction = {
      "hypothesis.deferred": "defer",
      "hypothesis.resumed": "resume",
      "hypothesis.narrowed": "narrow",
      "hypothesis.superseded": "supersede",
    } as const;
    const lifecycleType =
      typeof row.last_type === "string" && Object.hasOwn(lifecycleStatus, row.last_type)
        ? (row.last_type as keyof typeof lifecycleStatus)
        : null;
    let status: PublicHypothesis["status"] =
      row.creations !== 1 ||
      row.object_version !== 1 ||
      row.last_version !== 1 ||
      row.invalid_history !== 0
        ? "unavailable"
        : row.last_type === "hypothesis.killed"
          ? "killed"
          : row.last_type === "hypothesis.created" && publication.event_id === last.event_id
            ? "active"
            : lifecycleType === null
              ? "unavailable"
              : lifecycleStatus[lifecycleType];
    // Creation and lifecycle have distinct immutable screening receipts. Bind
    // this context only to the visible, verified original work product. A
    // malformed receipt withholds its own text instead of laundering a warning away.
    const screening = listedScreeningNotice(
      row.screening_provenance_json as string | null | undefined,
    );
    const lastScreening = listedScreeningNotice(
      row.last_screening_provenance_json as string | null | undefined,
    );
    const content =
      screening === null
        ? null
        : decoders.publication(await verifiedContent(row.payload_json, publication.payload_sha256));
    const screeningNotice = content === null ? undefined : screening?.notice;
    let kill =
      status === "killed" && lastScreening !== null
        ? decoders.kill(await verifiedContent(row.last_payload_json, last.payload_sha256))
        : null;
    if (kill !== null && kill.hypothesis_id !== id) {
      kill = null;
      status = "unavailable";
    }
    let lifecycle =
      lifecycleType !== null && status !== "unavailable" && lastScreening !== null
        ? (decoders.lifecycle?.(
            await verifiedContent(row.last_payload_json, last.payload_sha256),
          ) ?? null)
        : null;
    if (
      lifecycle !== null &&
      (lifecycle.hypothesis_id !== id ||
        lifecycleType === null ||
        lifecycle.action !== lifecycleAction[lifecycleType] ||
        lifecycle.expected_last_event_id !== row.previous_event_id)
    ) {
      lifecycle = null;
      status = "unavailable";
    }
    // An unreadable postponement/replacement remains inactive. A resume needs
    // its verified optimistic-concurrency reference before restoring a route
    // to the live frontier; redacted or damaged bytes never reactivate work.
    if (lifecycleType === "hypothesis.resumed" && lifecycle === null) status = "unavailable";
    const lastScreeningNotice =
      kill === null && lifecycle === null ? undefined : lastScreening?.notice;
    if (
      content === null ||
      (status === "killed" && kill === null) ||
      (lifecycleType !== null && lifecycle === null)
    )
      omissions.add("content_unavailable");
    if (status === "unavailable") omissions.add("lifecycle_unavailable");
    items.push({
      hypothesis_id: id,
      status,
      publication,
      content,
      ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
      last_event: last,
      ...(lastScreeningNotice === undefined
        ? {}
        : { last_event_screening_notice: lastScreeningNotice }),
      kill,
      ...(lifecycleType === null ? {} : { lifecycle }),
    });
  }
  const notShown = leftOut.length + items.filter(hypothesisIsIncomplete).length;
  const next = !exact && rows.length > limit ? previous : null;
  if (next !== null) omissions.add("page_limit");
  return {
    face: {
      schema: SCHEMA,
      problem_id: problemId,
      cursor,
      after,
      hypotheses: items,
      next_after: next,
      omitted: [...omissions],
      ...(notShown === 0 ? {} : { unavailable_count: notShown }),
    },
    unlisted: head.unlisted === 1,
    leftOut,
  };
}
