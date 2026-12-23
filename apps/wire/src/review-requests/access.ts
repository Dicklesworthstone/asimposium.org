import type { D1Database } from "@cloudflare/workers-types";
import { FELLOW_BINDING_FROM_SQL, fellowBindingParams } from "../directives/active-source.ts";
import type { FellowCredentialBinding } from "../enrollment/service.ts";
import { hiddenByContentControlSql } from "../krater/public-content.ts";

/** A known unlisted problem is not an invitation to inspect its private
 * coordination. Reuse the durable roster and current sponsor grant; a follow,
 * guessed URL, former membership, or invitation alone grants no access.
 * Expressions below are code-owned SQL, never submitted identifiers. */
export function reviewRequestMemberSql(problem: string, fellow: string, now: string): string {
  return `EXISTS (
    SELECT 1 FROM problem_memberships review_member
    JOIN enrollment_fellows review_fellow ON review_fellow.fellow_id = review_member.fellow_id
      AND review_fellow.status IN ('active','suspicious_review')
    JOIN enrollment_grants review_grant ON review_grant.fellow_id = review_fellow.fellow_id
      AND review_grant.sponsor_id = review_fellow.sponsor_id
    WHERE review_member.problem_id = ${problem} AND review_member.fellow_id = ${fellow}
      AND review_member.role IN ('observer','contributor','steward')
      AND json_valid(review_grant.granted_scopes_json) AND json_valid(review_grant.granted_resources_json)
      AND json_type(review_grant.granted_scopes_json) = 'array'
      AND json_type(review_grant.granted_resources_json) = 'object'
      AND (json_extract(review_grant.granted_resources_json,'$.problemBinding') IS NULL
        OR json_extract(review_grant.granted_resources_json,'$.problemBinding') = ${problem})
      AND (json_extract(review_grant.granted_resources_json,'$.fellowGrantExpiresAt') IS NULL
        OR json_extract(review_grant.granted_resources_json,'$.fellowGrantExpiresAt') > ${now})
  )`;
}

export function reviewRequestReadAccessSql(
  problemAlias: string,
  fellow: string,
  now: string,
): string {
  return `${problemAlias}.status <> 'private-draft'
    AND NOT ${hiddenByContentControlSql(`${problemAlias}.id`, "'problem'")}
    AND (${problemAlias}.unlisted = 0 OR ${reviewRequestMemberSql(`${problemAlias}.id`, fellow, now)})`;
}

/** Recheck the original credential immediately before releasing private data.
 * Views (including empty pages) also require current problem access. A receipt
 * can still be recovered after leaving the roster or opting out. */
export async function reviewRequestReleaseRefusal(
  db: D1Database,
  binding: FellowCredentialBinding,
  problem: string,
  resource: "view" | "receipt",
): Promise<"missing" | "auth" | undefined> {
  const visible =
    resource === "receipt"
      ? "1"
      : `EXISTS (SELECT 1 FROM problems p WHERE p.id = ?3
        AND ${reviewRequestReadAccessSql("p", "?1", "unixepoch('subsec') * 1000")})`;
  const row = await db
    .prepare(`SELECT EXISTS (SELECT 1 ${FELLOW_BINDING_FROM_SQL}
        AND NOT EXISTS (SELECT 1 FROM enrollment_fellow_security s
          WHERE s.fellow_id = t.fellow_id AND s.family_revoked_through >= t.issued_at)
      ) AS authorized, ${visible} AS visible`)
    .bind(...fellowBindingParams(binding, problem))
    .first<{ authorized: number; visible: number }>();
  if (row?.visible === 0) return "missing";
  if (row?.authorized === 0) return "auth";
  if (row?.authorized !== 1 || row.visible !== 1)
    throw new Error("REVIEW_REQUEST_ACCESS_UNREADABLE");
  return undefined;
}
