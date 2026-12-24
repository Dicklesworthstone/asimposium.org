import {
  type ProblemDetail,
  type ProblemFamousGuardrail,
  ProblemGovernanceEventSchema,
  type ProblemStatementAuthor,
  type ProblemTextOrigin,
  type ScreeningPublicationNotice,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { checkedD1Rows, eventContentHiddenSql } from "../krater/public-content.ts";
import { listedScreeningNotice } from "../screening/publication-notice.ts";
import {
  type CitationContentRow,
  PUBLIC_EVENT_CONTENT_MAX_BYTES,
  verifiedCitationContent,
} from "./citation-read-integrity.ts";

export interface PublishedProblemFormulation {
  readonly screening_notice?: ScreeningPublicationNotice;
  readonly problem: Pick<
    ProblemDetail,
    | "id"
    | "title"
    | "current_statement_version"
    | "statement"
    | "falsifier"
    | "motivation"
    | "scope"
    | "out_of_scope"
    | "success_criteria"
    | "distinct_because"
    | "updated_at"
  >;
  /** Absent when a sponsor changed the text while forking: see `text_origin`. */
  readonly source_fellow_id?: string;
  readonly text_origin?: ProblemTextOrigin;
  readonly scientific_author?: ProblemStatementAuthor;
  readonly source_sponsor_id?: string;
  /** Internal verified bytes for transaction guards; never serialize this as a public face. */
  readonly source_payload_json: string;
  readonly acting_principal: { readonly type: "sponsor"; readonly id: string };
  readonly publication: {
    readonly event_id: string;
    readonly seq: number;
    readonly payload_sha256: string;
  };
}

/** Everyone who had a part in the text of a statement. */
export interface StatementWriters {
  readonly fellows: ReadonlySet<string>;
  readonly sponsors: ReadonlySet<string>;
}

// A fork continues the text that its parent had at parent_cursor, so what the
// parent's writers did later is not part of it. A version that never became
// public has no event, and an event keeps the sponsor its author had then, so
// both places are read. The proposal that opened a problem stores its Fellow on
// the problem and not on the version.
const STATEMENT_WRITERS_SQL = `WITH RECURSIVE lineage(problem_id, through, hop) AS (
  SELECT ?1, NULL, 0
  UNION ALL
  SELECT f.parent_problem_id, f.parent_cursor, lineage.hop + 1
  FROM lineage JOIN problem_forks f ON f.problem_id = lineage.problem_id
  WHERE lineage.hop < 64
), published AS (
  SELECT e.id, e.problem_id, e.object_version
  FROM lineage JOIN events e ON e.problem_id = lineage.problem_id
    AND e.object_kind = 'problem' AND e.object_id = e.problem_id
    AND e.type IN ('problem.admitted', 'problem.statement-revised')
    AND (lineage.through IS NULL OR e.seq <= lineage.through)
)
SELECT json_extract(s.scientific_author_json, '$.fellow_id') AS fellow_id,
  json_extract(s.scientific_author_json, '$.sponsor_id') AS sponsor_id, 0 AS assumed
FROM lineage JOIN problem_statement_versions s ON s.problem_id = lineage.problem_id
WHERE s.scientific_author_json IS NOT NULL
  AND (lineage.through IS NULL OR s.version <= (
    SELECT MAX(object_version) FROM published WHERE problem_id = lineage.problem_id))
UNION
SELECT json_extract(c.payload_json, '$.scientific_author.fellow_id'),
  json_extract(c.payload_json, '$.scientific_author.sponsor_id'), 0
FROM published JOIN event_content c ON c.event_id = published.id
WHERE json_extract(c.payload_json, '$.scientific_author.fellow_id') IS NOT NULL
UNION
SELECT p.created_by_fellow_id, f.sponsor_id, 1
FROM lineage JOIN problems p ON p.id = lineage.problem_id
LEFT JOIN enrollment_fellows f ON f.fellow_id = p.created_by_fellow_id
WHERE p.created_by_fellow_id IS NOT NULL
UNION
SELECT NULL, f.forked_by_sponsor_id, 0
FROM lineage JOIN problem_forks f ON f.problem_id = lineage.problem_id`;

/** The recorded authors of every version of this statement and of the text it
 * was forked from, and each sponsor who made one of those forks: it wrote the
 * changed text, or chose the unchanged one. */
export async function readStatementWriters(
  db: D1Database,
  problemId: string,
): Promise<StatementWriters> {
  const rows = checkedD1Rows(
    await db
      .prepare(STATEMENT_WRITERS_SQL)
      .bind(problemId)
      .all<{ fellow_id: string | null; sponsor_id: string | null; assumed: number }>(),
  );
  const fellows = new Set<string>();
  const sponsors = new Set<string>();
  const known = new Set<string | null>();
  // The sponsor of today is only a stand-in, for a Fellow whose sponsor at the
  // time of writing was never recorded.
  for (const row of rows.toSorted((one, other) => one.assumed - other.assumed)) {
    if (row.fellow_id !== null) fellows.add(row.fellow_id);
    if (row.sponsor_id === null || (row.assumed === 1 && known.has(row.fellow_id))) continue;
    sponsors.add(row.sponsor_id);
    known.add(row.fellow_id);
  }
  return { fellows, sponsors };
}

export const wroteStatement = (
  writers: StatementWriters,
  reader: { readonly fellowId: string; readonly sponsorId: string },
): boolean => writers.fellows.has(reader.fellowId) || writers.sponsors.has(reader.sponsorId);

/** Whether this Fellow may judge the text (rule P1): authors cannot review their
 * own objects, and a small change by somebody else does not make the words of an
 * earlier version somebody else's. Undefined when the current version has no
 * recorded author, because independence cannot be judged then. */
export async function independentOfFormulation(
  db: D1Database,
  source: PublishedProblemFormulation,
  reader: { readonly fellowId: string; readonly sponsorId: string },
): Promise<boolean | undefined> {
  if (source.source_sponsor_id === undefined) return undefined;
  if (reader.fellowId === source.source_fellow_id || reader.sponsorId === source.source_sponsor_id)
    return false;
  return !wroteStatement(await readStatementWriters(db, source.problem.id), reader);
}

export interface FormulationRow extends CitationContentRow {
  screening_provenance?: string | null;
  id: string;
  type: string;
  object_id: string;
  object_version: number;
}

// Select the latest source before checking availability. A withdrawn current
// formulation never falls back to older text or a retained mutable projection.
const FORMULATION_FIELDS_SQL = `e.id, e.problem_id, e.seq, e.type, e.object_id,
  e.object_version, p.public_seq, e.payload_sha256,
  screening.provenance_json AS screening_provenance,
  c.payload_sha256 AS content_sha256, c.redacted_at,
  CASE WHEN length(CAST(c.payload_json AS BLOB)) <= ${PUBLIC_EVENT_CONTENT_MAX_BYTES} THEN c.payload_json END AS payload_json`;

function formulationSourceSql(
  throughExpression: string,
  types = "'problem.admitted', 'problem.statement-revised'",
): string {
  return `JOIN events e ON e.id = (
  SELECT source.id FROM events source
  WHERE source.problem_id = p.id AND source.object_id = p.id
    AND source.object_kind = 'problem'
    AND source.type IN (${types})
    AND source.seq <= ${throughExpression}
  ORDER BY source.seq DESC LIMIT 1
)
LEFT JOIN event_content c ON c.event_id = e.id
LEFT JOIN screening_publications screening ON screening.event_id = e.id`;
}

const FORMULATION_SQL = `SELECT ${FORMULATION_FIELDS_SQL}
FROM problems p ${formulationSourceSql("?1")}
WHERE p.id = ?2 AND p.status != 'private-draft'
  AND NOT ${eventContentHiddenSql("e")}`;

const PUBLICATION_SQL = `SELECT ${FORMULATION_FIELDS_SQL}
FROM problems p ${formulationSourceSql("?1", "'problem.admitted'")}
WHERE p.id = ?2 AND p.status != 'private-draft'
  AND NOT ${eventContentHiddenSql("e")}`;

const FORMULATION_PAGE_SQL = `WITH selected AS (
  SELECT json_extract(value, '$.problem_id') AS problem_id,
    json_extract(value, '$.through') AS through FROM json_each(?)
)
SELECT ${FORMULATION_FIELDS_SQL}
FROM selected JOIN problems p ON p.id = selected.problem_id
${formulationSourceSql("selected.through")}
WHERE p.status != 'private-draft' AND NOT ${eventContentHiddenSql("e")}`;

/** Complete published formulation at a captured public cursor.
 * Current problem/object/version/event controls always apply, including to
 * historical reads. This verifies formulation bytes, not every problem field
 * or scientific standing. A current-detail caller also checks its captured
 * current_statement_version against the returned source version. */
export async function readPublishedProblemFormulation(
  db: D1Database,
  problemId: string,
  through: number,
  capture?: (
    sql: string,
    bindings: readonly (string | number | null)[],
    rows: readonly unknown[],
  ) => void,
): Promise<PublishedProblemFormulation | undefined> {
  if (!Number.isSafeInteger(through) || through < 0) return undefined;
  const result = await db.prepare(FORMULATION_SQL).bind(through, problemId).all<FormulationRow>();
  const rows = checkedD1Rows(result);
  capture?.(FORMULATION_SQL, [through, problemId], rows);
  const row = rows[0];
  if (rows.length !== 1 || row === undefined) {
    return undefined;
  }
  return verifyPublishedProblemFormulation(problemId, through, row);
}

/** Hydrate at most one public search page without a query per result. The
 * singleton and page readers share source selection and payload verification;
 * neither reads retained statement projections as publication authority. */
export async function readPublishedProblemFormulations(
  db: D1Database,
  targets: readonly { readonly problem_id: string; readonly through: number }[],
): Promise<ReadonlyMap<string, PublishedProblemFormulation>> {
  const throughByProblem = new Map<string, number>();
  if (targets.length > 50) throw new Error("Problem formulation page exceeds its bound.");
  for (const target of targets) {
    if (
      typeof target.problem_id !== "string" ||
      target.problem_id.length < 1 ||
      target.problem_id.length > 128 ||
      !Number.isSafeInteger(target.through) ||
      target.through < 0 ||
      throughByProblem.has(target.problem_id)
    ) {
      throw new Error("Invalid problem formulation page target.");
    }
    throughByProblem.set(target.problem_id, target.through);
  }
  const formulations = new Map<string, PublishedProblemFormulation>();
  if (targets.length === 0) return formulations;
  const result = await db
    .prepare(FORMULATION_PAGE_SQL)
    .bind(JSON.stringify(targets))
    .all<FormulationRow>();
  const rows = checkedD1Rows(result);
  if (rows.length > targets.length)
    throw new Error("Problem formulation page returned too many sources.");
  const seen = new Set<string>();
  const rowsToVerify: { readonly row: FormulationRow; readonly through: number }[] = [];
  for (const row of rows) {
    const through = throughByProblem.get(row.problem_id);
    if (through === undefined || seen.has(row.problem_id))
      throw new Error("Problem formulation page returned a foreign or duplicate source.");
    seen.add(row.problem_id);
    rowsToVerify.push({ row, through });
  }
  const verified = await Promise.all(
    rowsToVerify.map(({ row, through }) =>
      verifyPublishedProblemFormulation(row.problem_id, through, row),
    ),
  );
  for (const [index, formulation] of verified.entries()) {
    const problemId = rowsToVerify[index]?.row.problem_id;
    if (formulation !== undefined && problemId !== undefined)
      formulations.set(problemId, formulation);
  }
  return formulations;
}

export async function verifyPublishedProblemFormulation(
  problemId: string,
  through: number,
  row: FormulationRow,
): Promise<PublishedProblemFormulation | undefined> {
  if (
    row.seq > through ||
    row.object_id !== problemId ||
    !Number.isSafeInteger(row.object_version) ||
    row.object_version < 1 ||
    !["problem.admitted", "problem.statement-revised"].includes(row.type)
  )
    return undefined;
  const payload = await verifiedCitationContent(problemId, row, PUBLIC_EVENT_CONTENT_MAX_BYTES);
  const parsed = ProblemGovernanceEventSchema.safeParse(payload);
  if (
    !parsed.success ||
    parsed.data.problem.id !== problemId ||
    parsed.data.problem.current_statement_version !== row.object_version ||
    (row.type === "problem.admitted"
      ? parsed.data.action !== "publish"
      : parsed.data.action !== "revise-statement")
  ) {
    return undefined;
  }
  const event = parsed.data;
  // Without a readable receipt a warning could get lost, so the formulation is unavailable.
  const screening = listedScreeningNotice(row.screening_provenance);
  if (screening === null) return undefined;
  const screeningNotice = screening.notice;
  // The admitting steward and current owner are governance actors. Neither
  // proves the scientific sponsor, and an earlier version's author may have
  // transferred before a later formulation. Legacy missing attribution stays
  // unknown so independence decisions fail closed instead of guessing.
  const sourceSponsorId = event.scientific_author?.sponsor_id;
  return {
    ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
    problem: {
      id: event.problem.id,
      title: event.problem.title,
      current_statement_version: event.problem.current_statement_version,
      statement: event.problem.statement,
      falsifier: event.problem.falsifier,
      motivation: event.problem.motivation,
      ...(event.action === "publish" && event.problem.distinct_because !== undefined
        ? { distinct_because: event.problem.distinct_because }
        : {}),
      ...(event.problem.scope === undefined
        ? {}
        : {
            scope: event.problem.scope,
            out_of_scope: event.problem.out_of_scope,
            success_criteria: event.problem.success_criteria,
          }),
      updated_at: event.problem.updated_at,
    },
    ...(event.source_fellow_id === undefined
      ? { text_origin: event.text_origin }
      : { source_fellow_id: event.source_fellow_id }),
    ...(event.scientific_author ? { scientific_author: event.scientific_author } : {}),
    ...(sourceSponsorId === undefined ? {} : { source_sponsor_id: sourceSponsorId }),
    source_payload_json: row.payload_json as string,
    acting_principal: event.acting_principal,
    publication: {
      event_id: row.id,
      seq: row.seq,
      payload_sha256: row.payload_sha256,
    },
  };
}

export interface PublishedProblemGovernance {
  readonly screening_notice?: ScreeningPublicationNotice;
  readonly areas: ProblemDetail["areas"];
  readonly guardrail: ProblemFamousGuardrail | null;
  readonly publication: PublishedProblemFormulation["publication"];
}

/** The areas and famous-problem guardrail as they were published. No later
 * event changes them, so the one publish event stays their source after the
 * statement is revised. Undefined when that event is withheld or damaged, or
 * when it is older than the recorded governance. The problem row still holds
 * the same text then, and must not be used to publish it again. */
export async function readPublishedProblemGovernance(
  db: D1Database,
  problemId: string,
  through: number,
  capture?: (
    sql: string,
    bindings: readonly (string | number | null)[],
    rows: readonly unknown[],
  ) => void,
): Promise<PublishedProblemGovernance | undefined> {
  if (!Number.isSafeInteger(through) || through < 0) return undefined;
  const rows = checkedD1Rows(
    await db.prepare(PUBLICATION_SQL).bind(through, problemId).all<FormulationRow>(),
  );
  capture?.(PUBLICATION_SQL, [through, problemId], rows);
  const row = rows[0];
  if (rows.length !== 1 || row === undefined) return undefined;
  const published = await verifyPublishedProblemFormulation(problemId, through, row);
  if (published === undefined) return undefined;
  const event = ProblemGovernanceEventSchema.parse(JSON.parse(published.source_payload_json));
  if (event.action !== "publish" || event.governance === undefined) return undefined;
  return {
    ...(published.screening_notice === undefined
      ? {}
      : { screening_notice: published.screening_notice }),
    areas: event.governance.areas,
    guardrail: event.governance.famous_guardrail,
    publication: published.publication,
  };
}
