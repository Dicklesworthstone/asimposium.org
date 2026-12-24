import type { GapFileRequest, GapTransitionRequest } from "@asimposium/contracts";
import type {
  ProofGapEvent,
  ProofGapRecord,
  ProofGapsQuery,
  ProofGapsResponse,
} from "@asimposium/contracts/proof-gaps";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { eventContentHiddenSql, hiddenByContentControlSql } from "../krater/public-content.ts";
import { listedScreeningNotice } from "../screening/publication-notice.ts";
import { DEPENDENCY_CLOSURE_SQL } from "./claim-dependency-closure.ts";

const PAGE_SIZE = 8;
const MAX_CONTENT_BYTES = 16384;
// Generic leases use the gap's object identity. They coordinate work without
// changing its scientific history; every other unknown event remains visible
// to the canonical decoder as an unavailable lifecycle.
const COORDINATION_TYPES_SQL = "'lease.acquired', 'lease.released', 'lease.challenged'";
export class ProofGapReadError extends Error {
  readonly code: "query" | "not-found" | "unavailable";
  constructor(code: "query" | "not-found" | "unavailable") {
    super(`PROOF_GAPS_${code}`);
    this.code = code;
  }
}
/** Production supplies the existing write schemas. These are decoders, not a
 * scientific evaluator: a recorded closure is not independent verification. */
export interface ProofGapDecoders {
  filed(value: unknown): GapFileRequest | null;
  settled(value: unknown): GapTransitionRequest | null;
}
export interface ProofGapPage {
  face: ProofGapsResponse;
  unlisted: boolean;
  problemStatus: string;
  /** Filings of this page that cannot be shown at all. The continuation still passes them. */
  leftOut?: readonly number[];
}
interface Head {
  id: string;
  public_seq: number;
  unlisted: number;
  status: string;
}
interface Row {
  gap_id: string;
  event_count: number;
  filed_version: number;
  last_version: number;
  last_type: string;
  filing_json: string;
  last_json: string;
  filed_body: string | null;
  last_body: string | null;
  screening_provenance_json: string | null;
  last_screening_provenance_json: string | null;
}
export const PROOF_GAPS_HEAD_SQL = `SELECT id, public_seq, unlisted, status FROM problems
  WHERE id = ? AND status <> 'private-draft'
    AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}
    AND NOT ${hiddenByContentControlSql("problems.id", "problems.id")}`;
const eventJson = (alias: string) => `json_object(
  'event_id', ${alias}.id, 'seq', ${alias}.seq, 'payload_sha256', ${alias}.payload_sha256,
  'created_at', ${alias}.created_at, 'fellow_id', ${alias}.actor_fellow_id,
  'sponsor_id', ${alias}.actor_sponsor_id, 'session_id', ${alias}.actor_session_id,
  'model_string_self_declared', ${alias}.model_string_self_declared, 'harness', ${alias}.harness)`;

/** Fixed query text; only bound values vary. Eight admissions plus lookahead,
 * two bounded bodies per admission, and at most three envelope-count rows.
 * The event stream, not proof_gaps, determines both content and lifecycle.
 * Internal claim selection nominates candidates from privacy-masked source
 * fields and the bounded publication-pin walk before the admission limit.
 * Digest/lifecycle decoding and the verified closure remain authoritative;
 * nomination is not an exhaustive integrity audit of excluded source fields.
 * Nominal-open context selection includes filings with no later scientific
 * envelope. It must accompany ordinary history, never establish that an
 * excluded terminal envelope is a verified settlement. Public history remains
 * unfiltered, and context selection never filters current leases. */
export function proofGapsSql(unowned: boolean, claimScoped = false, nominalOpen = false): string {
  // Move discovery only needs work against a current claim version. Decide
  // which filings to examine before the page limit, using only readable
  // filing fields and canonical revision envelopes at the captured cursor.
  // Retain unreadable/malformed nominations for normal omission handling.
  const targetFilter = claimScoped
    ? `EXISTS (SELECT 1 FROM claim_scope scoped_claim
          WHERE scoped_claim.claim_id = json_extract(g.candidate_json, '$.target_claim_id')
            AND scoped_claim.version = json_extract(g.candidate_json, '$.target_version'))`
    : `NOT EXISTS (SELECT 1 FROM events revision
          WHERE revision.problem_id = g.problem_id AND revision.object_kind = 'claim'
            AND revision.object_id = json_extract(g.candidate_json, '$.target_claim_id')
            AND revision.type = 'claim.revised' AND revision.seq <= g.candidate_cursor
            AND revision.object_version > json_extract(g.candidate_json, '$.target_version'))`;
  const filterTargets = claimScoped || unowned;
  return `WITH cut AS (
    SELECT id, ? AS cursor FROM problems WHERE id = ? AND public_seq >= ? AND status <> 'private-draft'
      AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}
      AND NOT ${hiddenByContentControlSql("problems.id", "problems.id")}
  ), ${claimScoped ? `claim_scope AS MATERIALIZED (${DEPENDENCY_CLOSURE_SQL}),` : ""}
  nominees AS (
    SELECT g.*${
      filterTargets
        ? `, cut.cursor AS candidate_cursor, CASE WHEN scoped_content.redacted_at IS NULL
        AND length(CAST(scoped_content.payload_json AS BLOB)) <= ${MAX_CONTENT_BYTES}
        AND NOT ${eventContentHiddenSql("g")}
        THEN scoped_content.payload_json END AS candidate_json`
        : ""
    }
    FROM cut JOIN events g ON g.problem_id = cut.id
    ${
      filterTargets
        ? `LEFT JOIN event_content scoped_content ON scoped_content.event_id = g.id
        AND scoped_content.payload_sha256 = g.payload_sha256`
        : ""
    }
    WHERE g.object_kind = 'gap' AND g.type = 'gap.filed' AND g.seq <= cut.cursor
      AND g.seq > ? AND (? IS NULL OR g.object_id = ?)
      AND g.seq = (SELECT MIN(a.seq) FROM events a WHERE a.problem_id = g.problem_id
        AND a.object_kind = 'gap' AND a.object_id = g.object_id AND a.type = 'gap.filed')
      ${
        nominalOpen
          ? `AND NOT EXISTS (SELECT 1 FROM events later WHERE later.problem_id = g.problem_id
        AND later.object_kind = 'gap' AND later.object_id = g.object_id
        AND later.seq > g.seq AND later.seq <= cut.cursor
        AND later.type NOT IN (${COORDINATION_TYPES_SQL}))`
          : ""
      }
      ${
        unowned
          ? `AND NOT EXISTS (SELECT 1 FROM events done WHERE done.problem_id = g.problem_id
        AND done.object_kind = 'gap' AND done.object_id = g.object_id
        AND done.seq > g.seq AND done.seq <= cut.cursor
        AND done.type IN ('gap.closed-by', 'gap.withdrawn'))
      AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.problem_id = g.problem_id
        AND (l.object_id = g.object_id OR l.object_ref = g.object_id)
        AND l.status IN ('active', 'challenged') AND l.leased_until > ?)`
          : ""
      }
  ), admitted AS (
    SELECT g.*, ROW_NUMBER() OVER (ORDER BY g.seq, g.id) AS admission_ordinal
    FROM nominees g
    ${
      filterTargets
        ? `WHERE CASE
        WHEN g.candidate_json IS NULL THEN 1
        WHEN json_valid(g.candidate_json) = 0 THEN 1
        WHEN json_type(g.candidate_json) <> 'object' THEN 1
        WHEN json_type(g.candidate_json, '$.target_claim_id') IS NOT 'text'
          OR json_type(g.candidate_json, '$.target_version') IS NOT 'integer' THEN 1
        ELSE ${targetFilter} END`
        : ""
    }
    ORDER BY g.seq, g.id LIMIT 9
  )
  SELECT g.object_id AS gap_id, g.object_version AS filed_version,
    h.object_version AS last_version, h.type AS last_type,
    (SELECT COUNT(*) FROM (SELECT 1 FROM events n WHERE n.problem_id = g.problem_id
      AND n.object_kind = 'gap' AND n.object_id = g.object_id AND n.seq <= cut.cursor
      AND n.type NOT IN (${COORDINATION_TYPES_SQL}) LIMIT 3)) AS event_count,
    ${eventJson("g")} AS filing_json, ${eventJson("h")} AS last_json,
    CASE WHEN g.admission_ordinal <= ${PAGE_SIZE}
      AND c.redacted_at IS NULL AND length(CAST(c.payload_json AS BLOB)) <= ${MAX_CONTENT_BYTES}
      AND NOT ${hiddenByContentControlSql("g.problem_id", "g.object_id")}
      AND NOT ${hiddenByContentControlSql("g.problem_id", "g.object_id || '@' || g.object_version")}
      AND NOT ${hiddenByContentControlSql("g.problem_id", "'#' || g.seq")}
      THEN c.payload_json END AS filed_body,
    CASE WHEN g.admission_ordinal <= ${PAGE_SIZE}
      AND hc.redacted_at IS NULL AND length(CAST(hc.payload_json AS BLOB)) <= ${MAX_CONTENT_BYTES}
      AND NOT ${hiddenByContentControlSql("h.problem_id", "h.object_id")}
      AND NOT ${hiddenByContentControlSql("h.problem_id", "h.object_id || '@' || h.object_version")}
      AND NOT ${hiddenByContentControlSql("h.problem_id", "'#' || h.seq")}
      THEN hc.payload_json END AS last_body,
    CASE WHEN g.admission_ordinal <= ${PAGE_SIZE} AND screening.event_id IS NOT NULL
      THEN CASE WHEN length(CAST(screening.provenance_json AS BLOB)) <= 4096
        THEN screening.provenance_json ELSE '' END
      END AS screening_provenance_json,
    CASE WHEN g.admission_ordinal <= ${PAGE_SIZE} AND last_screening.event_id IS NOT NULL
      THEN CASE WHEN length(CAST(last_screening.provenance_json AS BLOB)) <= 4096
        THEN last_screening.provenance_json ELSE '' END
      END AS last_screening_provenance_json
  FROM admitted g JOIN cut ON cut.id = g.problem_id
  JOIN events h ON h.id = (SELECT n.id FROM events n WHERE n.problem_id = g.problem_id
    AND n.object_kind = 'gap' AND n.object_id = g.object_id AND n.seq <= cut.cursor
    AND n.type NOT IN (${COORDINATION_TYPES_SQL})
    ORDER BY n.seq DESC LIMIT 1)
  LEFT JOIN event_content c ON c.event_id = g.id AND c.payload_sha256 = g.payload_sha256
  LEFT JOIN event_content hc ON hc.event_id = h.id AND hc.payload_sha256 = h.payload_sha256
  LEFT JOIN screening_publications screening ON screening.event_id = g.id
  LEFT JOIN screening_publications last_screening ON last_screening.event_id = h.id
  ORDER BY g.seq, g.id`;
}
export async function gapPayload(
  text: string | null,
  expected: string,
): Promise<unknown | undefined> {
  if (
    typeof text !== "string" ||
    text.length > MAX_CONTENT_BYTES ||
    !/^[0-9a-f]{64}$/.test(expected)
  )
    return undefined;
  const bytes = new TextEncoder().encode(text);
  if (bytes.length > MAX_CONTENT_BYTES) return undefined;
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  if (
    [...new Uint8Array(digest)].map((byte) => byte.toString(16).padStart(2, "0")).join("") !==
    expected
  )
    return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}
function exact(pattern: RegExp, value: unknown): value is string {
  return typeof value === "string" && pattern.exec(value)?.[0] === value;
}
/** The sequence belongs to the snapshot, so a wrong one fails the read. Whether the rest
 * of the event can be shown is this one record's matter (`readableEvent`). */
function event(value: string, cursor: number): ProofGapEvent {
  const row = JSON.parse(value) as ProofGapEvent;
  if (!row || !Number.isSafeInteger(row.seq) || row.seq < 1 || row.seq > cursor)
    throw new ProofGapReadError("unavailable");
  return row;
}
function readableEvent(row: ProofGapEvent): boolean {
  return (
    exact(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, row.event_id) &&
    exact(/^[0-9a-f]{64}$/, row.payload_sha256) &&
    typeof row.created_at === "string" &&
    Number.isFinite(Date.parse(row.created_at)) &&
    new Date(row.created_at).toISOString() === row.created_at
  );
}
function checkedHead(head: Head | null, problem: string): Head {
  if (!head) throw new ProofGapReadError("not-found");
  if (
    head.id !== problem ||
    !Number.isSafeInteger(head.public_seq) ||
    head.public_seq < 0 ||
    ![0, 1].includes(head.unlisted) ||
    typeof head.status !== "string" ||
    head.status === "private-draft"
  ) {
    throw new ProofGapReadError("unavailable");
  }
  return head;
}

function checkQuery(
  problem: string,
  query: ProofGapsQuery,
  unownedAt?: string,
  claimTarget?: string,
  selection?: "nominal-open",
): void {
  const after = query.after ?? 0;
  if (
    !exact(/^(?!.*--)P-[A-Z0-9][A-Z0-9-]{1,30}$/, problem) ||
    !Number.isSafeInteger(after) ||
    after < 0 ||
    (query.through !== undefined && (!Number.isSafeInteger(query.through) || query.through < 0)) ||
    (query.through !== undefined && after > query.through) ||
    (query.target !== undefined &&
      (!exact(/^G-[0-9]+$/, query.target) || query.after !== undefined)) ||
    (claimTarget !== undefined &&
      (!exact(/^C-[0-9]+@[1-9][0-9]*$/, claimTarget) ||
        claimTarget.length > 64 ||
        !Number.isSafeInteger(Number(claimTarget.split("@")[1])) ||
        query.target !== undefined ||
        unownedAt !== undefined)) ||
    (unownedAt !== undefined &&
      (!Number.isFinite(Date.parse(unownedAt)) ||
        new Date(unownedAt).toISOString() !== unownedAt)) ||
    (selection !== undefined &&
      (selection !== "nominal-open" ||
        unownedAt !== undefined ||
        claimTarget !== undefined ||
        query.target !== undefined))
  ) {
    throw new ProofGapReadError("query");
  }
}

/** unownedAt and selection are internal candidate selection, never public
 * query parameters. Current leases are never called historical facts. */
export async function readProofGaps(
  db: D1Database,
  problem: string,
  query: ProofGapsQuery,
  decoders: ProofGapDecoders,
  unownedAt?: string,
  selection?: "nominal-open",
): Promise<ProofGapPage> {
  checkQuery(problem, query, unownedAt, undefined, selection);
  const first = checkedHead(
    await db.prepare(PROOF_GAPS_HEAD_SQL).bind(problem).first<Head>(),
    problem,
  );
  const cursor = query.through ?? first.public_seq;
  if (cursor > first.public_seq) throw new ProofGapReadError("query");
  const cut = { ...query, through: cursor };
  const batch = await db.batch(
    prepareProofGapSnapshot(db, problem, cut, unownedAt, undefined, selection),
  );
  return composeProofGapSnapshot(batch, problem, cut, decoders);
}

/** Claim/review faces can include these two statements in their OWN batch.
 * The same decoder then supplies obligation history without a second cut or
 * another lifecycle machine. A lookahead carries envelopes, never bodies.
 * claimTarget is internal candidate selection, never a public query parameter.
 * Unreadable/malformed filings remain candidates without inspecting private
 * targets; returned associations still require the verified premise closure. */
export function prepareProofGapSnapshot(
  db: D1Database,
  problem: string,
  query: ProofGapsQuery & { through: number },
  unownedAt?: string,
  claimTarget?: string,
  selection?: "nominal-open",
): D1PreparedStatement[] {
  checkQuery(problem, query, unownedAt, claimTarget, selection);
  const cursor = query.through;
  const values: (string | number | null)[] = [cursor, problem, cursor];
  if (claimTarget !== undefined) {
    const [claim, version] = claimTarget.split("@");
    values.push(JSON.stringify({ problem, claim, version: Number(version), cursor }));
  }
  values.push(query.after ?? 0, query.target ?? null, query.target ?? null);
  if (unownedAt !== undefined) values.push(unownedAt);
  // Recheck current privacy with the bodies in one read transaction. Later
  // appends cannot move this cut; present-day withdrawal always applies.
  return [
    db.prepare(PROOF_GAPS_HEAD_SQL).bind(problem),
    db
      .prepare(
        proofGapsSql(
          unownedAt !== undefined,
          claimTarget !== undefined,
          selection === "nominal-open",
        ),
      )
      .bind(...values),
  ];
}

export async function composeProofGapSnapshot(
  batch: readonly { results: unknown[]; success?: boolean }[],
  problem: string,
  query: ProofGapsQuery & { through: number },
  decoders: ProofGapDecoders,
): Promise<ProofGapPage> {
  checkQuery(problem, query);
  const cursor = query.through;
  const after = query.after ?? 0;
  if (
    batch.length !== 2 ||
    batch.some((part) => !part || part.success === false || !Array.isArray(part.results)) ||
    !Array.isArray(batch[0]?.results) ||
    batch[0].results.length > 1 ||
    !Array.isArray(batch[1]?.results) ||
    batch[1].results.length > PAGE_SIZE + 1
  )
    throw new ProofGapReadError("unavailable");
  const head = checkedHead((batch[0].results[0] ?? null) as Head | null, problem);
  if (head.public_seq < cursor) throw new ProofGapReadError("unavailable");
  const rows = batch[1].results as unknown as Row[];
  const omitted = new Set<ProofGapsResponse["omitted"][number]>();
  const gaps: ProofGapRecord[] = [];
  const leftOut: number[] = [];
  let previous = after;
  const seen = new Set<string>();
  for (const row of rows.slice(0, PAGE_SIZE)) {
    const filing = event(row.filing_json, cursor),
      last = event(row.last_json, cursor);
    if (
      filing.seq <= previous ||
      seen.has(row.gap_id) ||
      (query.target !== undefined && row.gap_id !== query.target)
    )
      throw new ProofGapReadError("unavailable");
    previous = filing.seq;
    seen.add(row.gap_id);
    if (row.gap_id !== `G-${filing.seq}` || !readableEvent(filing) || !readableEvent(last)) {
      leftOut.push(filing.seq);
      omitted.add("content_unavailable");
      continue;
    }
    const raw = await gapPayload(row.filed_body, filing.payload_sha256);
    // The notice belongs to the filing, never a later settlement or mutable
    // gap projection. Withheld work carries neither its prose nor its notice,
    // and a filing whose receipt is unreadable is withheld itself.
    const screening = listedScreeningNotice(row.screening_provenance_json);
    const content = raw === undefined || screening === null ? null : decoders.filed(raw);
    if (content === null) omitted.add("content_unavailable");
    let status: ProofGapRecord["status"] = "unavailable",
      closedBy: string | null = null;
    // Only the verified settlement may qualify its own decision. A missing,
    // hidden, redacted, corrupt or mismatched decision cannot lend a notice
    // to the filing, and historical open reads never borrow a future notice.
    const settlement = listedScreeningNotice(row.last_screening_provenance_json);
    if (
      row.filed_version === 1 &&
      row.last_version === 1 &&
      row.event_count === 1 &&
      last.event_id === filing.event_id &&
      row.last_type === "gap.filed"
    ) {
      status = "open";
    } else if (
      row.filed_version === 1 &&
      row.last_version === 1 &&
      row.event_count === 2 &&
      last.seq > filing.seq &&
      ["gap.closed-by", "gap.withdrawn"].includes(row.last_type)
    ) {
      status = row.last_type === "gap.closed-by" ? "closed-by" : "withdrawn";
      const settled = await gapPayload(row.last_body, last.payload_sha256);
      if (settled === undefined || settlement === null) {
        omitted.add("content_unavailable");
        status = "unavailable";
      } else {
        const outcome = decoders.settled(settled);
        if (!outcome || outcome.gap_id !== row.gap_id || outcome.outcome !== status)
          status = "unavailable";
        else closedBy = outcome.closed_by ?? null;
      }
    }
    // A withheld filing cannot establish which statement was settled. Never
    // present an unreadable closure as proof that an obligation disappeared.
    if (content === null) {
      status = "unavailable";
      closedBy = null;
    }
    if (status === "unavailable") omitted.add("history_unavailable");
    const screeningNotice = content === null ? undefined : screening?.notice;
    const lastScreeningNotice =
      status === "closed-by" || status === "withdrawn" ? settlement?.notice : undefined;
    gaps.push({
      gap_id: row.gap_id,
      status,
      filing,
      last_event: last,
      content,
      closed_by: closedBy,
      ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
      ...(lastScreeningNotice === undefined
        ? {}
        : { last_event_screening_notice: lastScreeningNotice }),
    });
  }
  const unavailable =
    leftOut.length +
    gaps.filter(({ content, status }) => content === null || status === "unavailable").length;
  const more = rows.length > PAGE_SIZE;
  if (more) omitted.add("page_limit");
  return {
    unlisted: head.unlisted === 1,
    problemStatus: head.status,
    leftOut,
    face: {
      schema: "https://a.asimposium.org/schemas/proof-gaps.v1.json",
      problem_id: problem,
      cursor,
      after,
      target: query.target ?? null,
      next_after: more ? previous : null,
      gaps,
      omitted: [...omitted],
      ...(unavailable === 0 ? {} : { unavailable_count: unavailable }),
    },
  };
}
