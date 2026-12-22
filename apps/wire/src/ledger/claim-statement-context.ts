import type { D1Database, D1PreparedStatement, D1Result } from "@cloudflare/workers-types";
import { checkedD1Rows, eventContentHiddenSql } from "../krater/public-content";
import { PUBLIC_EVENT_CONTENT_MAX_BYTES, verifiedCitationContent } from "./citation-read-integrity";
import {
  type FormulationRow,
  type PublishedProblemFormulation,
  verifyPublishedProblemFormulation,
} from "./problem-formulation-read";

interface ClaimStatementTarget {
  readonly claimId: string;
  readonly version: number;
}

export interface ClaimStatementContextRow extends FormulationRow {
  readonly role: "publication" | "anchor" | "current" | "anchored";
  readonly object_kind: string;
  readonly actor_fellow_id: string | null;
  readonly original_author: string | null;
}

export interface ClaimStatementContext {
  readonly target: string;
  readonly anchored: PublishedProblemFormulation;
  readonly current: PublishedProblemFormulation;
  /** Describes this immutable version, not whether the current head permits review. */
  readonly drifted: boolean;
}

/** Stored rows can predate the claim-id grammar. A reader that lists rows it did
 * not choose asks this first and discloses an omission; naming such a claim to
 * prepareClaimStatementContext remains a programmer error and still throws. */
export function isClaimStatementTargetId(claimId: string): boolean {
  return /^C-[0-9]+$(?![\s\S])/.test(claimId) && claimId.length <= 47;
}

/** Select every source before applying today's content controls. A hidden or
 * corrupt reanchor/formulation must never fall back to its older visible source.
 * The four rows share the caller's claim/scientific read transaction and cut. */
export function prepareClaimStatementContext(
  db: D1Database,
  problemId: string,
  target: ClaimStatementTarget,
  through: number,
): D1PreparedStatement {
  if (
    !isClaimStatementTargetId(target.claimId) ||
    !Number.isSafeInteger(target.version) ||
    target.version < 1 ||
    !Number.isSafeInteger(through) ||
    through < 0
  )
    throw new Error("Invalid claim statement context target.");
  return db
    .prepare(`WITH publication AS (
      SELECT e.* FROM events e WHERE e.problem_id = ?1 AND e.object_kind = 'claim'
        AND e.object_id = ?2 AND e.object_version = ?3
        AND e.type IN ('claim.created', 'claim.revised') AND e.seq <= ?4
      ORDER BY e.seq DESC LIMIT 1
    ), anchor AS (
      SELECT e.* FROM events e JOIN publication h ON e.problem_id = h.problem_id
        AND e.object_id = h.object_id AND e.object_version = h.object_version
        AND e.object_kind = 'claim' AND e.seq >= h.seq AND e.seq <= ?4
        AND e.type IN ('claim.created', 'claim.revised', 'claim.reanchored')
      ORDER BY e.seq DESC LIMIT 1
    ), sources AS (
      SELECT 'publication' AS role, id FROM publication
      UNION ALL SELECT 'anchor', id FROM anchor
      UNION ALL SELECT 'current', (SELECT e.id FROM events e
        WHERE e.problem_id = ?1 AND e.object_kind = 'problem' AND e.object_id = ?1
          AND e.type IN ('problem.admitted', 'problem.statement-revised') AND e.seq <= ?4
        ORDER BY e.seq DESC LIMIT 1)
      UNION ALL SELECT 'anchored', (SELECT e.id FROM events e
        WHERE e.problem_id = ?1 AND e.object_kind = 'problem' AND e.object_id = ?1
          AND e.type IN ('problem.admitted', 'problem.statement-revised')
          AND e.seq <= (SELECT seq FROM anchor)
        ORDER BY e.seq DESC LIMIT 1)
    )
    SELECT sources.role, e.id, e.problem_id, e.seq, e.type, e.object_kind,
      e.object_id, e.object_version, e.actor_fellow_id, p.public_seq,
      original.actor_fellow_id AS original_author, e.payload_sha256,
      c.payload_sha256 AS content_sha256, c.redacted_at, c.payload_json,
      screening.provenance_json AS screening_provenance
    FROM sources JOIN events e ON e.id = sources.id
    JOIN problems p ON p.id = e.problem_id
    JOIN publication h
    JOIN events original ON original.problem_id = h.problem_id
      AND original.object_kind = 'claim' AND original.object_id = h.object_id
      AND original.type = 'claim.created' AND original.object_version = 1
      AND original.seq <= h.seq
    LEFT JOIN event_content c ON c.event_id = e.id
      AND length(CAST(c.payload_json AS BLOB)) <= ${PUBLIC_EVENT_CONTENT_MAX_BYTES}
      AND NOT ${eventContentHiddenSql("e")}
    LEFT JOIN screening_publications screening ON screening.event_id = e.id
    WHERE p.status != 'private-draft' AND p.public_seq >= ?4`)
    .bind(problemId, target.claimId, target.version, through);
}

/** The immutable publication anchors a version until its author's explicit
 * same-version reanchor. Mutable claim flags are not historical authority. */
export async function decodeClaimStatementContext(
  problemId: string,
  target: ClaimStatementTarget,
  through: number,
  result: D1Result<ClaimStatementContextRow>,
): Promise<ClaimStatementContext | undefined> {
  const rows = checkedD1Rows(result);
  const byRole = new Map(rows.map((row) => [row.role, row]));
  const publication = byRole.get("publication");
  const anchor = byRole.get("anchor");
  const current = byRole.get("current");
  const anchored = byRole.get("anchored");
  if (
    rows.length !== 4 ||
    byRole.size !== 4 ||
    !publication ||
    !anchor ||
    !current ||
    !anchored ||
    rows.some((row) => row.problem_id !== problemId || row.seq > through) ||
    publication.object_kind !== "claim" ||
    publication.object_id !== target.claimId ||
    publication.object_version !== target.version ||
    anchor.object_kind !== "claim" ||
    anchor.object_id !== target.claimId ||
    anchor.object_version !== target.version ||
    anchor.seq < publication.seq ||
    typeof publication.original_author !== "string" ||
    !publication.original_author ||
    current.object_kind !== "problem" ||
    anchored.object_kind !== "problem" ||
    anchored.seq > anchor.seq ||
    current.seq < anchored.seq
  )
    return undefined;
  const [claim, reanchor, currentFormulation, anchoredFormulation] = await Promise.all([
    verifiedCitationContent(problemId, publication, PUBLIC_EVENT_CONTENT_MAX_BYTES),
    verifiedCitationContent(problemId, anchor, PUBLIC_EVENT_CONTENT_MAX_BYTES),
    verifyPublishedProblemFormulation(problemId, through, current),
    verifyPublishedProblemFormulation(problemId, anchor.seq, anchored),
  ]);
  if (
    !claim ||
    claim.claim_id !== target.claimId ||
    !reanchor ||
    !(
      (publication.type === "claim.created" && target.version === 1) ||
      (publication.type === "claim.revised" &&
        target.version > 1 &&
        claim.base_version === target.version - 1)
    ) ||
    !currentFormulation ||
    !anchoredFormulation ||
    anchoredFormulation.problem.current_statement_version >
      currentFormulation.problem.current_statement_version
  )
    return undefined;
  if (anchor.type === "claim.reanchored") {
    if (
      anchor.seq === publication.seq ||
      anchor.actor_fellow_id !== publication.original_author ||
      reanchor.claim_id !== target.claimId ||
      reanchor.base_version !== target.version ||
      reanchor.statement_version !== anchoredFormulation.problem.current_statement_version
    )
      return undefined;
  } else if (
    anchor.id !== publication.id ||
    anchor.type !== publication.type ||
    anchor.payload_sha256 !== publication.payload_sha256
  )
    return undefined;
  return {
    target: `${target.claimId}@${target.version}`,
    anchored: anchoredFormulation,
    current: currentFormulation,
    drifted: anchoredFormulation.publication.event_id !== currentFormulation.publication.event_id,
  };
}
