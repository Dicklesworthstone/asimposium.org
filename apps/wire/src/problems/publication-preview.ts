import {
  canonicalJson,
  type ProblemPublicationPreview,
  ProblemPublicationPreviewSchema,
  ProblemStatementAuthorSchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { sha256Hex } from "../krater/krater.ts";
import { hiddenByContentControlSql } from "../krater/public-content.ts";
import { problemBoundaryFields, type StoredProblemBoundaries } from "./boundaries.ts";

interface PublicationRow extends StoredProblemBoundaries {
  id: string;
  sponsor_id: string | null;
  created_by_fellow_id: string | null;
  title: string;
  status: "private-draft";
  current_statement_version: number;
  unlisted: number;
  created_at: string;
  areas: string;
  famous_guardrail: string | null;
  admission_mode: string;
  writer_cap: number | null;
  statement: string;
  falsifier: string;
  motivation: string;
  distinct_because: string | null;
  statement_created_at: string;
  statement_steward: string | null;
  author_name: string | null;
  author_model: string | null;
  author_harness: string | null;
  stewards_json: string;
  scientific_author_json: string | null;
  submitted_by_sponsor: number;
}

const STEWARDS = `(SELECT json_group_array(json_object(
  'sponsor_id', sponsor_id, 'is_founding', is_founding, 'created_at', created_at))
  FROM (SELECT sponsor_id, is_founding, created_at FROM problem_stewards
    WHERE problem_id = ? ORDER BY sponsor_id))`;

/** A fork command carries its text in without a Fellow's session. The sponsor
 * who forks then submits the draft. Its recorded author, if any, wrote the text
 * for the problem it came from, and needs no authority over this one. */
const SUBMITTED_BY_SPONSOR = `(json_extract(s.scientific_author_json,'$.session_id') IS NULL
  AND EXISTS (SELECT 1 FROM problem_forks WHERE problem_id = p.id))`;

/** The sponsor changed the text in the fork command, so no Fellow wrote it. */
const CHANGED_BY_SPONSOR = `(p.created_by_fellow_id IS NULL AND s.scientific_author_json IS NULL
  AND EXISTS (SELECT 1 FROM problem_forks WHERE problem_id = p.id))`;

export interface ProblemPublicationSnapshot {
  readonly submittedBySponsor: boolean;
  readonly preview: ProblemPublicationPreview;
  readonly row: PublicationRow;
}

/** One SQL snapshot resolves both authorization and all reviewed bytes.
 * A missing, foreign, erased or already-public draft has the same absent
 * result, and so has a Fellow's draft whose author is not active. Neither an
 * anonymous nor a Fellow read reaches this path. */
export async function loadProblemPublicationSnapshot(
  db: D1Database,
  problemId: string,
  sponsorId: string,
): Promise<ProblemPublicationSnapshot | undefined> {
  const row = await db
    .prepare(`SELECT p.*, s.statement, s.falsifier, s.motivation,
    s.scope, s.out_of_scope, s.success_criteria, s.distinct_because,
    s.created_at AS statement_created_at, s.steward_accepted_by AS statement_steward, s.scientific_author_json,
    f.name AS author_name, f.model AS author_model, f.harness AS author_harness,
    ${SUBMITTED_BY_SPONSOR} AS submitted_by_sponsor,
    ${STEWARDS} AS stewards_json
    FROM problems p JOIN problem_statement_versions s
      ON s.problem_id = p.id AND s.version = p.current_statement_version
    LEFT JOIN enrollment_fellows f ON f.fellow_id = COALESCE(json_extract(s.scientific_author_json,'$.fellow_id'),p.created_by_fellow_id)
      AND (${SUBMITTED_BY_SPONSOR} OR (f.status = 'active'
        AND f.sponsor_id = COALESCE(json_extract(s.scientific_author_json,'$.sponsor_id'),f.sponsor_id)
        AND (s.scientific_author_json IS NULL OR (f.model = json_extract(s.scientific_author_json,'$.model_self_declared')
          AND f.harness = json_extract(s.scientific_author_json,'$.harness')))))
    WHERE p.id = ? AND p.status = 'private-draft' AND p.public_seq = 0
      AND (f.fellow_id IS NOT NULL OR ${CHANGED_BY_SPONSOR})
      AND NOT EXISTS (SELECT 1 FROM events WHERE problem_id = p.id)
      AND EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = ? AND tombstoned_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = ?)
       AND (${SUBMITTED_BY_SPONSOR} OR s.scientific_author_json IS NULL OR EXISTS(SELECT 1 FROM enrollment_grants source_grant
         JOIN sponsors source_sponsor ON source_sponsor.sponsor_id = source_grant.sponsor_id AND source_sponsor.tombstoned_at IS NULL
         JOIN problem_memberships source_member ON source_member.fellow_id = source_grant.fellow_id
           AND source_member.problem_id = p.id
         WHERE source_grant.fellow_id = f.fellow_id AND source_grant.sponsor_id = f.sponsor_id
           AND (json_extract(s.scientific_author_json,'$.session_id') IS NULL OR EXISTS(
             SELECT 1 FROM sessions source_session WHERE source_session.session_id = json_extract(s.scientific_author_json,'$.session_id')
               AND source_session.fellow_id = f.fellow_id AND source_session.problem_id = p.id))
           AND p.sponsor_id = f.sponsor_id AND (p.created_by_fellow_id = f.fellow_id OR
             COALESCE(json_extract(source_grant.granted_resources_json,'$.problemBinding'),
               json_extract(source_grant.granted_resources_json,'$.problem_binding')) = p.id)
           AND source_grant.granted_at > COALESCE((SELECT panic_at FROM enrollment_sponsor_security WHERE sponsor_id = f.sponsor_id),-1)
           AND NOT EXISTS(SELECT 1 FROM suspended_sponsors WHERE sponsor_id = f.sponsor_id)
           AND COALESCE(json_extract(source_grant.granted_resources_json,'$.problemBinding'),
             json_extract(source_grant.granted_resources_json,'$.problem_binding'),p.id) = p.id
           AND COALESCE(json_extract(source_grant.granted_resources_json,'$.fellowGrantExpiresAt'),
             json_extract(source_grant.granted_resources_json,'$.fellow_grant_expires_at'),9007199254740991) > unixepoch('subsec') * 1000))
      AND (p.sponsor_id = ? OR EXISTS (SELECT 1 FROM problem_stewards
        WHERE problem_id = p.id AND sponsor_id = ?))`)
    .bind(problemId, problemId, sponsorId, sponsorId, sponsorId, sponsorId)
    .first<PublicationRow>();
  if (!row) return undefined;
  const scientificAuthor =
    row.scientific_author_json === null
      ? undefined
      : ProblemStatementAuthorSchema.parse(JSON.parse(row.scientific_author_json));
  const authorFellow = scientificAuthor?.fellow_id ?? row.created_by_fellow_id;
  const stewards = JSON.parse(row.stewards_json) as { sponsor_id: string }[];
  // The digest covers the checked preview, so the first check runs without it.
  const { review_digest: _unset, ...value } = ProblemPublicationPreviewSchema.parse({
    review_digest: "0".repeat(64),
    problem: {
      id: row.id,
      title: row.title,
      status: row.status,
      unlisted: row.unlisted === 1,
      current_statement_version: row.current_statement_version,
      statement: row.statement,
      falsifier: row.falsifier,
      motivation: row.motivation,
      ...(row.distinct_because == null ? {} : { distinct_because: row.distinct_because }),
      ...problemBoundaryFields(row),
      areas: JSON.parse(row.areas),
      famous_guardrail: row.famous_guardrail === null ? null : JSON.parse(row.famous_guardrail),
      admission_mode: row.admission_mode,
      publication_admission_mode:
        row.admission_mode === "approval-required" && row.unlisted !== 1
          ? "open"
          : row.admission_mode,
      writer_cap: row.writer_cap,
      stewards: stewards.map((steward) => steward.sponsor_id),
    },
    ...(authorFellow === null
      ? { text_origin: "sponsor-changed-fork" }
      : {
          author: {
            fellow_id: authorFellow,
            name: row.author_name,
            model_self_declared: scientificAuthor?.model_self_declared ?? row.author_model,
            harness: scientificAuthor?.harness ?? row.author_harness,
            session_id: scientificAuthor?.session_id ?? null,
          },
        }),
    acting_sponsor_id: sponsorId,
    ...(scientificAuthor ? { scientific_author: scientificAuthor } : {}),
  });
  const review_digest = await sha256Hex(
    canonicalJson({
      version: "problem-publication-review.v1",
      preview: value,
      sponsor_id: row.sponsor_id,
      created_at: row.created_at,
      statement_created_at: row.statement_created_at,
      statement_steward: row.statement_steward,
      stewards: JSON.parse(row.stewards_json),
    }),
  );
  return {
    submittedBySponsor: row.submitted_by_sponsor === 1,
    preview: ProblemPublicationPreviewSchema.parse({ ...value, review_digest }),
    row,
  };
}

export async function readProblemPublicationPreview(
  db: D1Database,
  problemId: string,
  sponsorId: string,
): Promise<ProblemPublicationPreview | undefined> {
  return (await loadProblemPublicationSnapshot(db, problemId, sponsorId))?.preview;
}

const FORMULATION_FIELDS = [
  // The statement without its white space, so that spacing alone is no new text.
  "norm_hash",
  "falsifier",
  "motivation",
  "scope",
  "out_of_scope",
  "success_criteria",
];
/** A fork follows the visibility rule of the problems it comes from: of its
 * direct source, and of an earlier one whose words it still repeats. */
const ORIGIN_HIDDEN_SQL = `EXISTS (
  WITH RECURSIVE origin(draft, id, next, hop) AS (
    SELECT fork.id, source.id, source.forked_from_problem_id, 1
      FROM problems fork JOIN problems source ON source.id = fork.forked_from_problem_id
     WHERE fork.id = ?
    UNION ALL
    SELECT origin.draft, source.id, source.forked_from_problem_id, origin.hop + 1
      FROM origin JOIN problems source ON source.id = origin.next)
  SELECT 1 FROM origin
   WHERE ${hiddenByContentControlSql("origin.id", "'problem'")}
     AND (origin.hop = 1 OR EXISTS (SELECT 1 FROM problem_statement_versions own
       JOIN problem_statement_versions earlier ON earlier.problem_id = origin.id
       WHERE own.problem_id = origin.draft
         AND (${FORMULATION_FIELDS.map((field) => `earlier.${field} = own.${field}`).join(" OR ")}))))`;

export async function forkOriginHidden(db: D1Database, problemId: string): Promise<boolean> {
  const row = await db
    .prepare(`SELECT ${ORIGIN_HIDDEN_SQL} AS hidden`)
    .bind(problemId)
    .first<{ hidden: number }>();
  return row?.hidden !== 0;
}

/** Reused by the sequence increment and event insert inside Krater's batch.
 * The public cursor itself changes within that batch, so this predicate pins
 * the reviewed content/authority and absence of a prior event instead. */
export function problemPublicationGuard(snapshot: ProblemPublicationSnapshot) {
  const row = snapshot.row;
  const submittedBySponsor = snapshot.submittedBySponsor ? 1 : 0;
  const authorFellow = snapshot.preview.author?.fellow_id ?? null;
  return {
    sql: ` AND EXISTS (SELECT 1 FROM problems reviewed WHERE reviewed.id = ?
      AND reviewed.unlisted = ? AND reviewed.areas = ? AND reviewed.famous_guardrail IS ?
      AND reviewed.created_at = ?)
      AND NOT EXISTS (SELECT 1 FROM events WHERE problem_id = ?)
      AND NOT ${ORIGIN_HIDDEN_SQL}
      AND EXISTS (SELECT 1 FROM problem_statement_versions WHERE problem_id = ?
        AND version = ? AND statement = ? AND falsifier = ? AND motivation = ?
        AND scope IS ? AND out_of_scope IS ? AND success_criteria IS ? AND distinct_because IS ?
        AND created_at = ? AND steward_accepted_by IS ? AND scientific_author_json IS ?)
      AND (? IS NULL OR EXISTS (SELECT 1 FROM enrollment_fellows WHERE fellow_id = ?
        AND name = ? AND model = ? AND harness = ?
        AND (? = 1 OR (status = 'active' AND (? IS NULL OR sponsor_id = ?)))))
      AND (? = 1 OR ? IS NULL OR EXISTS(SELECT 1 FROM enrollment_grants source_grant
        JOIN sponsors source_sponsor ON source_sponsor.sponsor_id = source_grant.sponsor_id AND source_sponsor.tombstoned_at IS NULL
        JOIN problems source_problem ON source_problem.id = ?
        JOIN problem_memberships source_member ON source_member.fellow_id = source_grant.fellow_id
          AND source_member.problem_id = source_problem.id
        WHERE source_grant.fellow_id = ? AND source_grant.sponsor_id = ?
          AND (? IS NULL OR EXISTS(SELECT 1 FROM sessions source_session
            WHERE source_session.session_id = ? AND source_session.fellow_id = source_grant.fellow_id
              AND source_session.problem_id = source_problem.id))
          AND source_problem.sponsor_id = source_grant.sponsor_id
          AND (source_problem.created_by_fellow_id = source_grant.fellow_id OR COALESCE(
            json_extract(source_grant.granted_resources_json,'$.problemBinding'),
            json_extract(source_grant.granted_resources_json,'$.problem_binding')) = source_problem.id)
          AND source_grant.granted_at > COALESCE((SELECT panic_at FROM enrollment_sponsor_security WHERE sponsor_id = source_grant.sponsor_id),-1)
          AND NOT EXISTS(SELECT 1 FROM suspended_sponsors WHERE sponsor_id = source_grant.sponsor_id)
          AND COALESCE(json_extract(source_grant.granted_resources_json,'$.fellowGrantExpiresAt'),
            json_extract(source_grant.granted_resources_json,'$.fellow_grant_expires_at'),9007199254740991) > unixepoch('subsec') * 1000
          AND COALESCE(json_extract(source_grant.granted_resources_json,'$.problemBinding'),
            json_extract(source_grant.granted_resources_json,'$.problem_binding'),source_problem.id) = source_problem.id))
      AND EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = ? AND tombstoned_at IS NULL)
      AND NOT EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = ?)
      AND ${STEWARDS} = ?`,
    bindings: [
      row.id,
      row.unlisted,
      row.areas,
      row.famous_guardrail,
      row.created_at,
      row.id,
      row.id,
      row.id,
      row.current_statement_version,
      row.statement,
      row.falsifier,
      row.motivation,
      row.scope ?? null,
      row.out_of_scope ?? null,
      row.success_criteria ?? null,
      row.distinct_because ?? null,
      row.statement_created_at,
      row.statement_steward,
      row.scientific_author_json,
      authorFellow,
      authorFellow,
      row.author_name,
      row.author_model,
      row.author_harness,
      submittedBySponsor,
      snapshot.preview.scientific_author?.sponsor_id ?? null,
      snapshot.preview.scientific_author?.sponsor_id ?? null,
      submittedBySponsor,
      snapshot.preview.scientific_author?.sponsor_id ?? null,
      row.id,
      authorFellow,
      snapshot.preview.scientific_author?.sponsor_id ?? null,
      snapshot.preview.scientific_author?.session_id ?? null,
      snapshot.preview.scientific_author?.session_id ?? null,
      snapshot.preview.acting_sponsor_id,
      snapshot.preview.acting_sponsor_id,
      row.id,
      row.stewards_json,
    ],
  };
}
