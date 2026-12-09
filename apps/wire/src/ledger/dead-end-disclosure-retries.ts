import { ClaimDependencyPinsSchema, RecordDeadEndRequestSchema } from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { readPublicDirectiveDisclosure } from "../directives/disclosure-store.ts";
import { checkedD1Rows, eventContentHiddenSql } from "../krater/public-content.ts";
import {
  composeDependencyAssessmentSnapshot,
  type DependencyScientificRow,
  prepareDependencyAssessment,
} from "./claim-dependency-assessment.ts";
import {
  composeDependencyClosure,
  type DependencyClosureRow,
  prepareDependencyClosure,
} from "./claim-dependency-closure.ts";
import { RETRY_MAX_BODY_BYTES, verifiedRetryPayload } from "./dead-end-retries.ts";
import { withPremiseStaleness } from "./scientific-dependencies.ts";
import {
  DEFAULT_SCIENTIFIC_READ_BUDGET,
  foldScientificRows,
  prepareScientificDispositions,
  type ScientificDisposition,
  type ScientificRow,
} from "./scientific-disposition.ts";

export const DISCLOSURE_RETRY_PAGE_SIZE = 16;

interface DisclosureCause {
  readonly event_id: string;
  readonly problem_id: string;
  readonly seq: number;
  readonly type: string;
  readonly object_kind: string;
  readonly object_id: string;
  readonly object_version: number;
  readonly payload_sha256: string;
  readonly payload_json: string | null;
}
interface SourcePin {
  event_id: string;
  seq: number;
  payload_sha256: string;
  payload_json: string | null;
}
interface Candidate extends SourcePin {
  dead_end_id: string;
}
export interface DisclosureRetryPage {
  readonly statements: readonly D1PreparedStatement[];
  readonly afterSourceSeq: number;
  readonly hasMore: boolean;
}

/** Exact bodies, including already withdrawn inputs, must stay as observed.
 * Withdrawal is interpreted by the canonical fold; it is not a reason to
 * reject an otherwise valid history containing an old, withdrawn review. */
function sourceGuards(db: D1Database, problem: string, inputs: readonly SourcePin[]) {
  const unique = new Map<string, SourcePin>();
  for (const row of inputs) {
    if (row.payload_json === null) continue;
    const prior = unique.get(row.event_id);
    if (
      prior &&
      (prior.seq !== row.seq ||
        prior.payload_sha256 !== row.payload_sha256 ||
        prior.payload_json !== row.payload_json)
    )
      throw new Error("DISCLOSURE_RETRY_SOURCE_CHANGED");
    unique.set(row.event_id, row);
  }
  const rows = [...unique.values()];
  const statements: D1PreparedStatement[] = [];
  for (let offset = 0; offset < rows.length; offset += 16) {
    const chunk = rows.slice(offset, offset + 16);
    statements.push(
      db
        .prepare(`WITH expected(id,seq,digest,body) AS (
      VALUES ${chunk.map(() => "(?,?,?,?)").join(",")}
    ) SELECT CASE WHEN NOT EXISTS (
      SELECT 1 FROM expected pin WHERE NOT EXISTS (
        SELECT 1 FROM events e JOIN event_content c ON c.event_id = e.id
          AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
        JOIN problems p ON p.id = e.problem_id AND p.status <> 'private-draft'
        WHERE e.id = pin.id AND e.problem_id = ? AND e.seq = pin.seq
          AND e.seq <= p.public_seq AND e.payload_sha256 = pin.digest
          AND c.payload_json = pin.body AND NOT ${eventContentHiddenSql("e")}
      )
    ) THEN 1 ELSE json_extract('[]', '$[SCIENTIFIC_REFERENCE_CHANGED') END`)
        .bind(
          ...chunk.flatMap((row) => [row.event_id, row.seq, row.payload_sha256, row.payload_json]),
          problem,
        ),
    );
  }
  return statements;
}

/** A declaration is not a scientific timeline row. Re-read the two causal
 * cuts so its coverage metadata cannot be copied backwards onto the before
 * fold. Capture the exact scientific and premise sources for the write batch. */
async function transitionGuards(
  db: D1Database,
  cause: DisclosureCause,
  claimId: string,
  version: number,
) {
  const target = { claimId, version };
  const [beforeResult, afterResult] = await Promise.all([
    prepareScientificDispositions(
      db,
      cause.problem_id,
      cause.seq - 1,
      1,
      target,
      DEFAULT_SCIENTIFIC_READ_BUDGET,
    ).all<ScientificRow>(),
    prepareScientificDispositions(
      db,
      cause.problem_id,
      cause.seq,
      1,
      target,
      DEFAULT_SCIENTIFIC_READ_BUDGET,
    ).all<ScientificRow>(),
  ]);
  const beforeRows = checkedD1Rows(beforeResult);
  const afterRows = checkedD1Rows(afterResult);
  const [before, after] = await Promise.all([
    foldScientificRows(beforeRows),
    foldScientificRows(afterRows),
  ]);
  if (
    before.stale ||
    after.stale ||
    before.currentVersion !== version ||
    after.currentVersion !== version ||
    before.disposition === "strongly-supported" ||
    after.disposition !== "strongly-supported"
  )
    throw new Error("DISCLOSURE_RETRY_SOURCE_CHANGED");
  const sources: SourcePin[] = [...beforeRows, ...afterRows];
  const publication = afterRows.find(
    (row) =>
      row.object_id === claimId &&
      row.object_version === version &&
      (row.type === "claim.created" || row.type === "claim.revised"),
  );
  if (!publication?.payload_json) throw new Error("DISCLOSURE_RETRY_SOURCE_CHANGED");
  const payload = JSON.parse(publication.payload_json) as Record<string, unknown>;
  if (payload.dependency_pins !== undefined) {
    const pins = ClaimDependencyPinsSchema.parse(payload.dependency_pins);
    if (pins.length > 0) {
      const exact = `${claimId}@${version}`;
      const [publications, science] = await db.batch([
        prepareDependencyClosure(db, cause.problem_id, cause.seq, exact),
        prepareDependencyAssessment(db, cause.problem_id, cause.seq, exact),
      ]);
      if (!publications || !science) throw new Error("DISCLOSURE_RETRY_SOURCE_CHANGED");
      const publicationRows = checkedD1Rows(publications) as DependencyClosureRow[];
      const scienceRows = checkedD1Rows(science) as DependencyScientificRow[];
      const closure = await composeDependencyClosure(publicationRows, cause.problem_id, exact);
      const { assessments } = await composeDependencyAssessmentSnapshot(
        publicationRows,
        closure,
        scienceRows,
        cause.problem_id,
        exact,
        cause.seq,
      );
      if (withPremiseStaleness(after, pins, assessments, closure.complete).stale)
        throw new Error("DISCLOSURE_RETRY_SOURCE_CHANGED");
      sources.push(...publicationRows, ...scienceRows);
    }
  }
  sources.push(cause);
  return sourceGuards(db, cause.problem_id, sources);
}

/** Prepare one durable page of retry effects for an accepted declaration.
 * `dependent_after_seq` is otherwise unused by disclosure delivery jobs; their
 * caller uses it as this negative-publication cursor until all pages settle.
 * Discovery reads never call this writer or invent a firing retrospectively. */
export async function prepareDisclosureDeadEndRetries(
  db: D1Database,
  cause: DisclosureCause,
  target: { claimId: string; version: number },
  before: ScientificDisposition | undefined,
  after: ScientificDisposition,
  afterSourceSeq: number,
): Promise<DisclosureRetryPage> {
  const empty = { statements: [], afterSourceSeq, hasMore: false };
  if (
    cause.type !== "directive.disclosure-recorded" ||
    cause.object_kind !== "directive-disclosure" ||
    cause.object_id !== cause.event_id ||
    !before ||
    before.stale ||
    after.stale ||
    before.currentVersion !== target.version ||
    after.currentVersion !== target.version ||
    before.disposition === "strongly-supported" ||
    after.disposition !== "strongly-supported"
  )
    return empty;
  const accepted = await readPublicDirectiveDisclosure(db, cause.problem_id, cause.event_id);
  const receipt = accepted?.receipt;
  if (
    !receipt ||
    receipt.seq !== cause.seq ||
    receipt.revision !== cause.object_version ||
    receipt.target.claim_id !== target.claimId ||
    receipt.target.version !== target.version ||
    receipt.decision === "withdraw" ||
    !(await verifiedRetryPayload(cause.payload_json, cause.payload_sha256))
  )
    return empty;

  // Page by the immutable negative-publication envelope before inspecting its
  // body. Hidden, oversized and malformed records advance rather than starving
  // a later valid condition, and already fired records cannot repeat an echo.
  const candidates = checkedD1Rows(
    await db
      .prepare(`
    SELECT d.dead_end_id, e.id AS event_id, e.seq, e.payload_sha256,
      CASE WHEN length(CAST(c.payload_json AS BLOB)) <= ${RETRY_MAX_BODY_BYTES}
        AND NOT ${eventContentHiddenSql("e")} THEN c.payload_json END AS payload_json
    FROM events e JOIN dead_ends d ON d.problem_id = e.problem_id
      AND d.dead_end_id = e.object_id AND d.seq = e.seq
      AND d.author_fellow_id = e.actor_fellow_id
    LEFT JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
      AND c.redacted_at IS NULL
    WHERE e.problem_id = ? AND e.type = 'dead_end.recorded' AND e.object_kind = 'dead_end'
      AND e.object_version = 1 AND e.seq > ? AND e.seq < ? AND d.superseded_by IS NULL
      AND NOT EXISTS (SELECT 1 FROM dead_end_fired_triggers fired
        WHERE fired.problem_id = d.problem_id AND fired.dead_end_id = d.dead_end_id)
    ORDER BY e.seq LIMIT ${DISCLOSURE_RETRY_PAGE_SIZE + 1}`)
      .bind(cause.problem_id, afterSourceSeq, cause.seq)
      .all<Candidate>(),
  );
  const eligible: Candidate[] = [];
  let cursor = afterSourceSeq;
  for (const row of candidates.slice(0, DISCLOSURE_RETRY_PAGE_SIZE)) {
    if (!Number.isSafeInteger(row.seq) || row.seq <= cursor || row.seq >= cause.seq)
      throw new Error("DISCLOSURE_RETRY_SOURCE_CHANGED");
    cursor = row.seq;
    const source = await verifiedRetryPayload(row.payload_json, row.payload_sha256);
    if (!source || source.dead_end_id !== row.dead_end_id) continue;
    const request = Object.fromEntries(
      [
        "approach",
        "why_it_fails",
        "retry_predicate",
        "what_was_examined",
        "scope_detection_floor",
        "retry_when",
        "supersedes_dead_end_id",
      ]
        .filter((key) => source[key] !== null && source[key] !== undefined)
        .map((key) => [key, source[key]]),
    );
    const parsed = RecordDeadEndRequestSchema.safeParse(request);
    if (
      parsed.success &&
      parsed.data.retry_when?.kind === "claim-reaches" &&
      parsed.data.retry_when.claim_id === target.claimId &&
      parsed.data.retry_when.reaches === "strongly-supported"
    )
      eligible.push(row);
  }
  // Recipient pages may continue after every retry has fired. They still make
  // the same strong-standing assertion, so preserve its sources on every page.
  const statements = await transitionGuards(db, cause, target.claimId, target.version);
  for (const row of eligible) {
    statements.push(
      db
        .prepare(`INSERT INTO dead_end_fired_triggers
      (problem_id,dead_end_id,trigger_kind,event_id,reason,fired_at)
      SELECT e.problem_id, ?, 'claim-reaches', e.id, ?, e.created_at
      FROM events e JOIN directive_disclosure_records r ON r.event_id = e.id
        AND r.problem_id = e.problem_id AND r.seq = e.seq
        AND r.revision = e.object_version AND r.sponsor_id = e.actor_sponsor_id
        AND r.public_payload_sha256 = e.payload_sha256
      JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
        AND c.redacted_at IS NULL AND c.payload_json = r.public_payload_json
      WHERE e.id = ? AND e.problem_id = ? AND e.seq = ?
        AND e.type = 'directive.disclosure-recorded' AND e.object_kind = 'directive-disclosure'
        AND e.object_id = e.id AND e.actor_fellow_id IS NULL
        AND e.payload_sha256 = ? AND r.public_payload_json = ?
        AND r.claim_id = ? AND r.claim_version = ? AND r.decision <> 'withdraw'
        AND NOT ${eventContentHiddenSql("e")}
        AND EXISTS (SELECT 1 FROM dead_ends d JOIN events source
          ON source.id = ? AND source.problem_id = d.problem_id AND source.object_id = d.dead_end_id
          AND source.seq = d.seq AND source.actor_fellow_id = d.author_fellow_id
          AND source.type = 'dead_end.recorded' AND source.object_kind = 'dead_end'
          AND source.object_version = 1
          JOIN event_content body ON body.event_id = source.id AND body.payload_sha256 = source.payload_sha256
          WHERE d.problem_id = e.problem_id AND d.dead_end_id = ? AND d.superseded_by IS NULL
            AND source.seq < e.seq AND source.payload_sha256 = ? AND body.payload_json = ?
            AND body.redacted_at IS NULL AND NOT ${eventContentHiddenSql("source")})
        AND EXISTS (SELECT 1 FROM disposition_change_deliveries job
          WHERE job.event_id = e.id AND job.state = 'pending')
      ON CONFLICT(problem_id,dead_end_id) DO NOTHING`)
        .bind(
          row.dead_end_id,
          `Claim '${target.claimId}' reached disposition 'strongly-supported'.`,
          cause.event_id,
          cause.problem_id,
          cause.seq,
          cause.payload_sha256,
          cause.payload_json,
          target.claimId,
          target.version,
          row.event_id,
          row.dead_end_id,
          row.payload_sha256,
          row.payload_json,
        ),
    );
  }
  return {
    statements,
    afterSourceSeq: cursor,
    hasMore: candidates.length > DISCLOSURE_RETRY_PAGE_SIZE,
  };
}
