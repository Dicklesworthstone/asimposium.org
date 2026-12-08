import { eventContentHiddenSql } from "../krater/public-content";
import { offScopeClaimSql, offScopeProblemSql, offScopePublicationSql } from "./public-scope.ts";
import type { ReviewQueueSnapshot } from "./review-queue-admissions";

/** Read-only query plans. Admission order is immutable; ranking is page-local.
 * All SQL values are bound. Never derive queue priority from engagement data. */
export const REVIEW_QUEUE_MAX_DEPENDENTS = 32;

/** The scope CTE changes only the captured cut. Both entry points use the
 * identical admission/head/count query and the same scientific evaluator. */
function discoverySql(
  scope: string,
  knownProblem = false,
  excludeOffScope = false,
  areaScoped = false,
  nomination = "",
): string {
  return `
WITH review_scope AS (${scope})
  SELECT p.id AS problem_id, p.cursor,
    a.object_id AS claim_id, a.id AS admission_id, a.created_at,
    h.id AS head_id, h.object_version AS version
  FROM review_scope p
  JOIN events a ON a.problem_id = p.id AND a.object_kind = 'claim'
    AND a.type = 'claim.created' AND a.object_version = 1 AND a.seq <= p.cursor
  JOIN events h ON h.problem_id = p.id AND h.object_kind = 'claim'
    AND h.object_id = a.object_id AND h.type IN ('claim.created', 'claim.revised')
    AND h.seq = (SELECT MAX(e.seq) FROM events e WHERE e.problem_id = p.id
      AND e.object_kind = 'claim' AND e.object_id = a.object_id
      AND e.type IN ('claim.created', 'claim.revised') AND e.seq <= p.cursor)
  WHERE ${knownProblem ? "p.unlisted IN (0, 1)" : "p.unlisted = 0"}
    ${
      excludeOffScope
        ? `AND NOT ${offScopeProblemSql("p.id", "p.public_seq")}
      AND NOT ${offScopePublicationSql("h.id")}`
        : ""
    }
    AND p.status NOT IN ('private-draft', 'resolved', 'retired', 'archived')
    AND p.admission_mode <> 'archived-read-only'
    ${
      areaScoped
        ? `AND EXISTS (SELECT 1 FROM json_each(p.areas) area WHERE area.value = ?)
      AND NOT ${eventContentHiddenSql("h")}
      AND NOT ${eventContentHiddenSql("a")}`
        : ""
    }
    ${nomination}
    AND (? IS NULL OR p.id = ?)
    AND (a.created_at > ? OR (a.created_at = ? AND a.id > ?))
  ORDER BY a.created_at ASC, a.id ASC LIMIT ?`;
}

export const REVIEW_QUEUE_DISCOVERY_SQL = discoverySql(
  "SELECT p.*, p.public_seq AS cursor FROM problems p",
  false,
  true,
);
export const REVIEW_QUEUE_PROBLEM_DISCOVERY_SQL = discoverySql(
  "SELECT p.*, p.public_seq AS cursor FROM problems p",
);
/** Area membership narrows admission before the page budget, so unrelated
 * problems cannot exhaust a specialist's sample. It always retains global
 * discovery visibility even when a problem filter is also supplied. */
export const REVIEW_QUEUE_AREA_DISCOVERY_SQL = discoverySql(
  "SELECT p.*, p.public_seq AS cursor FROM problems p",
  false,
  true,
  true,
);

/** Internal, problem-scoped pack/next reads. No public query field can select
 * this mode. The three additional bindings are through, problem and through. */
const SNAPSHOT_SCOPE =
  "SELECT p.*, ? AS cursor FROM problems p WHERE p.id = ? AND p.public_seq >= ?";
/** Known-URL unlisted work is readable only at an explicit single-problem cut.
 * Reviewer nomination only removes work the ordinary post-filter would refuse;
 * canonical body/privacy/scientific checks still decide each admitted target. */
export function reviewQueueSnapshotSql(snapshot: ReviewQueueSnapshot): string {
  const reviewer = snapshot.nomination?.reviewer;
  return discoverySql(
    SNAPSHOT_SCOPE,
    snapshot.includeUnlisted === true,
    snapshot.excludeOffScope === true,
    false,
    `${
      // Authorship belongs to the original publication, never its latest editor
      // or the author's current sponsor. Null identities reach canonical checks.
      reviewer ? "AND a.actor_fellow_id IS NOT ? AND a.actor_sponsor_id IS NOT ?" : ""
    }
    ${
      snapshot.nomination?.excludeReviewed
        ? `AND NOT EXISTS (SELECT 1 FROM reviews r JOIN events e ON e.id = r.source_event_id
          AND e.problem_id = r.problem_id AND e.object_id = r.review_id
          AND e.object_kind = 'review' AND e.type = 'review.created'
          AND e.seq = r.source_seq AND e.actor_fellow_id = r.reviewer_fellow_id
          WHERE r.problem_id = p.id AND r.reviewer_fellow_id = ?
            AND r.target_claim_id = h.object_id AND r.target_version = h.object_version
            AND e.seq <= p.cursor)`
        : ""
    }
    ${
      // Review-only discovery must reach claims beyond a prefix awaiting
      // reanchoring. Exact assignments still inspect their source and explain
      // unavailability; broad evidence/private-work reads keep every target.
      reviewer && !snapshot.exactTarget
        ? `AND NOT EXISTS (SELECT 1 FROM events formulation
          WHERE formulation.problem_id = p.id AND formulation.object_kind = 'problem'
            AND formulation.object_id = p.id AND formulation.type = 'problem.statement-revised'
            AND formulation.seq > h.seq AND formulation.seq <= p.cursor
            AND NOT EXISTS (SELECT 1 FROM events anchor
              WHERE anchor.problem_id = p.id AND anchor.object_kind = 'claim'
                AND anchor.object_id = h.object_id AND anchor.object_version = h.object_version
                AND anchor.type = 'claim.reanchored' AND anchor.seq > formulation.seq
                AND anchor.seq <= p.cursor))`
        : ""
    }
    ${snapshot.exactTarget ? "AND a.object_id = ? AND h.object_version = ?" : ""}`,
  );
}

/** Body and dependency metadata are read in the same D1 batch as the shared
 * scientific fold. Present-day visibility/redaction wins over captured cursors.
 * Dependency edges are declarations, not proof of the implied mathematics. */
function metadataSql(knownProblem = false, excludeOffScope = false, areaScoped = false): string {
  return `
SELECT p.id AS problem_id, h.id AS event_id, h.object_id AS claim_id,
  h.object_version AS version, h.seq, h.payload_sha256,
  c.payload_json, screening.provenance_json AS screening_provenance_json,
  a.id AS admission_id, a.created_at, a.actor_fellow_id AS author_fellow_id,
  a.actor_sponsor_id AS author_sponsor_id, a.payload_sha256 AS author_payload_sha256,
  ac.payload_json AS author_payload_json,
  v.kind, v.statement, v.falsifier, v.content_digest,
  EXISTS (SELECT 1 FROM events formulation WHERE formulation.problem_id = p.id
    AND formulation.object_kind = 'problem' AND formulation.object_id = p.id
    AND formulation.type = 'problem.statement-revised' AND formulation.seq <= ?)
    AS has_statement_revision,
  (SELECT json_group_array(json(dependency_json)) FROM (
    SELECT json_object('event_id', de.id, 'claim_id', de.object_id,
      'payload_sha256', de.payload_sha256, 'payload_json', dc.payload_json) AS dependency_json
    FROM events de JOIN event_content dc ON dc.event_id = de.id
      AND dc.payload_sha256 = de.payload_sha256 AND dc.redacted_at IS NULL
    WHERE de.problem_id = p.id AND de.object_kind = 'claim'
      AND de.type IN ('claim.created', 'claim.revised') AND de.object_id <> h.object_id
      AND de.seq <= ? AND de.seq > h.seq
      AND NOT ${eventContentHiddenSql("de")}
      ${excludeOffScope ? `AND NOT ${offScopePublicationSql("de.id")}` : ""}
      AND de.seq = (SELECT MAX(dh.seq) FROM events dh
        WHERE dh.problem_id = de.problem_id AND dh.object_id = de.object_id
          AND dh.object_kind = 'claim' AND dh.type IN ('claim.created', 'claim.revised')
          AND dh.seq <= ?)
      AND length(CAST(dc.payload_json AS BLOB)) <= 32768
      AND EXISTS (SELECT 1 FROM json_each(
        CASE WHEN json_valid(dc.payload_json) THEN dc.payload_json ELSE '{}' END, '$.dependency_pins') pin
        WHERE pin.type = 'object'
          AND json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.claim_id') = h.object_id
          AND json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.version') = h.object_version
          AND json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.event_id') = h.id
          AND json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.payload_digest') = h.payload_sha256
          AND json_extract(CASE WHEN pin.type = 'object' THEN pin.value ELSE '{}' END, '$.content_digest') = v.content_digest)
      AND NOT EXISTS (SELECT 1 FROM retractions r JOIN events re
        ON re.problem_id = r.problem_id AND re.object_id = r.retraction_id
          AND re.object_kind = 'retraction' AND re.type = 'object.retracted' AND re.seq = r.seq
        WHERE r.problem_id = p.id AND re.seq <= ?
          AND (r.target_object = de.object_id OR r.target_object = de.object_id || '@' || de.object_version))
    ORDER BY de.seq ASC, de.id ASC LIMIT 33
  )) AS dependents_json
FROM problems p JOIN events h ON h.problem_id = p.id
  AND h.id = ? AND h.object_kind = 'claim' AND h.type IN ('claim.created', 'claim.revised')
JOIN claim_versions v ON v.problem_id = p.id AND v.claim_id = h.object_id
  AND v.version = h.object_version
JOIN events a ON a.problem_id = p.id AND a.object_id = h.object_id
  AND a.object_kind = 'claim' AND a.type = 'claim.created' AND a.object_version = 1
JOIN event_content c ON c.event_id = h.id AND c.payload_sha256 = h.payload_sha256
  AND c.redacted_at IS NULL AND length(CAST(c.payload_json AS BLOB)) <= 32768
JOIN event_content ac ON ac.event_id = a.id AND ac.payload_sha256 = a.payload_sha256
  AND ac.redacted_at IS NULL AND length(CAST(ac.payload_json AS BLOB)) <= 32768
LEFT JOIN screening_publications screening ON screening.event_id = h.id
WHERE p.id = ? AND ${knownProblem ? "p.unlisted IN (0, 1)" : "p.unlisted = 0"}
  ${
    excludeOffScope
      ? `AND NOT ${offScopeProblemSql("p.id", "p.public_seq")}
    AND NOT ${offScopePublicationSql("h.id")}
    AND NOT ${offScopeClaimSql("p.id", "h.object_id", "p.public_seq")}`
      : ""
  }
  AND p.status NOT IN ('private-draft', 'resolved', 'retired', 'archived')
  AND p.admission_mode <> 'archived-read-only'
  AND h.seq <= ? AND h.seq <= p.public_seq AND a.seq <= h.seq
  -- Recovery requires readable statement and authorship sources, separately
  -- from the scientific fold's stale flag. Exact version/event controls still
  -- withhold retained bytes, including when a broader object was restored.
  AND NOT ${eventContentHiddenSql("h")}
  AND NOT ${eventContentHiddenSql("a")}
  ${areaScoped ? "AND EXISTS (SELECT 1 FROM json_each(p.areas) area WHERE area.value = ?)" : ""}
LIMIT 1`;
}
export const REVIEW_QUEUE_METADATA_SQL = metadataSql();
export const REVIEW_QUEUE_DISCOVERY_METADATA_SQL = metadataSql(false, true);
export const REVIEW_QUEUE_KNOWN_PROBLEM_METADATA_SQL = metadataSql(true);
/** A reclassification after admission withholds the old area's card. */
export const REVIEW_QUEUE_AREA_METADATA_SQL = metadataSql(false, true, true);
