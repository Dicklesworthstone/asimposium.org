import {
  SESSION_DIRECTORY_DEFAULT_LIMIT,
  SESSION_DIRECTORY_MAX_LIMIT,
  SESSION_DIRECTORY_SCHEMA_URI,
  SessionDirectoryCursorSchema,
  type SessionDirectoryQuery,
  SessionDirectoryResponseSchema,
  sessionDirectoryPath,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { PRIVATE_FELLOW_READ_AUTHORITY_FROM_SQL } from "../directives/active-source.ts";
import type { FellowCredentialBinding } from "../enrollment/service.ts";
import { hiddenByContentControlSql } from "../krater/public-content.ts";

interface SessionDirectoryRow {
  readonly session_id: string;
  readonly problem_id: string;
  readonly intent: string | null;
  readonly opened_at: string;
  readonly idle_close_at: string;
  readonly closed_at: string | null;
}

/** Set-based form of existing session read access. Archived admission permits
 * recovery; private ownership/binding and restricted membership still apply. */
const directorySelection = `SELECT s.session_id, s.problem_id, s.intent,
  s.opened_at, s.idle_close_at, s.closed_at
FROM sessions s JOIN problems p ON p.id = s.problem_id
WHERE s.fellow_id = ?1
  AND (?7 IS NULL OR s.problem_id = ?7)
  AND NOT EXISTS (SELECT 1 FROM private_draft_erasures erased WHERE erased.problem_id = p.id)
  AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
  AND (p.status <> 'private-draft' OR
    (p.sponsor_id = ?2 AND (p.created_by_fellow_id = ?1 OR p.id = ?7)))
  AND (p.admission_mode NOT IN ('approval-required', 'invite-only')
    OR p.sponsor_id = ?2
    OR EXISTS (SELECT 1 FROM problem_memberships membership
      WHERE membership.problem_id = p.id AND membership.fellow_id = ?1)
    OR EXISTS (SELECT 1 FROM problem_stewards steward
      WHERE steward.problem_id = p.id AND steward.sponsor_id = ?2))`;
const directoryOrder = "ORDER BY s.opened_at DESC, s.session_id DESC LIMIT ?10";
export const SESSION_DIRECTORY_SQL = `${directorySelection}\n${directoryOrder}`;
export const SESSION_DIRECTORY_AFTER_SQL = `${directorySelection}
  AND (s.opened_at, s.session_id) < (?8, ?9)\n${directoryOrder}`;

// Continue the canonically authenticated identity; this is not a second
// authentication path. Match scalar resources and scopes without depending
// on JSON key/order serialization, as the private inbox reader does.
const directoryAuthoritySql = `SELECT f.fellow_id ${PRIVATE_FELLOW_READ_AUTHORITY_FROM_SQL}
  AND t.issued_at >= g.granted_at
  AND t.issued_at = json_extract(?6, '$.issuedAt')
  AND t.expires_at = json_extract(?6, '$.expiresAt')
  AND t.credential_profile = json_extract(?6, '$.credentialProfile')
  AND f.status = json_extract(?6, '$.fellowStatus')
  AND f.name = json_extract(?6, '$.name')
  AND f.model = json_extract(?6, '$.model')
  AND f.harness = json_extract(?6, '$.harness')
  AND (SELECT COUNT(*) FROM json_each(t.granted_scopes_json)) =
      (SELECT COUNT(*) FROM json_each(?6, '$.grantedScopes'))
  AND NOT EXISTS (SELECT type, atom FROM json_each(t.granted_scopes_json)
    EXCEPT SELECT type, atom FROM json_each(?6, '$.grantedScopes'))
  AND NOT EXISTS (SELECT type, atom FROM json_each(?6, '$.grantedScopes')
    EXCEPT SELECT type, atom FROM json_each(t.granted_scopes_json))
  AND (SELECT COUNT(*) FROM json_each(t.granted_resources_json)) =
      (SELECT COUNT(*) FROM json_each(?6, '$.grantedResources'))
  AND NOT EXISTS (SELECT key, type, atom FROM json_each(t.granted_resources_json)
    EXCEPT SELECT key, type, atom FROM json_each(?6, '$.grantedResources'))
  AND NOT EXISTS (SELECT key, type, atom FROM json_each(?6, '$.grantedResources')
    EXCEPT SELECT key, type, atom FROM json_each(t.granted_resources_json))`;

function directorySnapshotSql(selection: string): string {
  return `WITH authority AS (${directoryAuthoritySql})
    SELECT EXISTS (SELECT 1 FROM authority) AS authorized,
      CASE WHEN EXISTS (SELECT 1 FROM authority) THEN (
        SELECT json_group_array(json_object('session_id', session_id, 'problem_id', problem_id,
          'intent', intent, 'opened_at', opened_at, 'idle_close_at', idle_close_at,
          'closed_at', closed_at)) FROM (${selection})
      ) ELSE NULL END AS items_json`;
}

export class SessionDirectoryUnavailable extends Error {
  constructor() {
    super("Private session directory unavailable");
  }
}

export class SessionDirectoryAuthorityChanged extends Error {
  constructor() {
    super("Private session read authority changed");
  }
}

/** No work-product store is consulted. The lookahead is rechecked together
 * with the visible rows so inaccessible history cannot leak through paging. */
export async function readSessionDirectory(
  db: D1Database,
  binding: FellowCredentialBinding,
  query: SessionDirectoryQuery,
  now: string,
) {
  const limit = Number(query.limit ?? SESSION_DIRECTORY_DEFAULT_LIMIT);
  if (
    !Number.isSafeInteger(limit) ||
    limit < 1 ||
    limit > SESSION_DIRECTORY_MAX_LIMIT ||
    (query.after !== undefined && !SessionDirectoryCursorSchema.safeParse(query.after).success)
  )
    throw new SessionDirectoryUnavailable();
  const [openedAt, sessionId] = query.after?.split("|") ?? [];
  const read = async (current: FellowCredentialBinding) => {
    const result = await db
      .prepare(
        directorySnapshotSql(
          query.after === undefined ? SESSION_DIRECTORY_SQL : SESSION_DIRECTORY_AFTER_SQL,
        ),
      )
      .bind(
        current.fellowId,
        current.sponsorId,
        null,
        current.credentialId,
        current.tokenHash,
        JSON.stringify({
          issuedAt: current.issuedAt,
          expiresAt: current.expiresAt,
          credentialProfile: current.credentialProfile,
          fellowStatus: current.fellowStatus,
          name: current.name,
          model: current.model,
          harness: current.harness,
          grantedScopes: current.grantedScopes,
          grantedResources: current.grantedResources,
        }),
        current.grantedResources.problemBinding ?? null,
        openedAt ?? null,
        sessionId ?? null,
        limit + 1,
      )
      .first<{ authorized: number; items_json: string | null }>();
    if (result?.authorized === 0) throw new SessionDirectoryAuthorityChanged();
    if (result?.authorized !== 1 || typeof result.items_json !== "string")
      throw new SessionDirectoryUnavailable();
    const rows: SessionDirectoryRow[] = JSON.parse(result.items_json);
    if (!Array.isArray(rows) || rows.length > limit + 1) throw new SessionDirectoryUnavailable();
    return rows;
  };
  const found = await read(binding);
  let previous = query.after ?? null;
  for (const row of found) {
    const position = `${row.opened_at}|${row.session_id}`;
    if (
      !SessionDirectoryCursorSchema.safeParse(position).success ||
      (previous !== null && position >= previous)
    )
      throw new SessionDirectoryUnavailable();
    previous = position;
  }
  const selected = found.slice(0, limit);
  const last = selected.at(-1);
  const nextAfter = found.length > limit && last ? `${last.opened_at}|${last.session_id}` : null;
  const page = SessionDirectoryResponseSchema.parse({
    schema: SESSION_DIRECTORY_SCHEMA_URI,
    fellow_id: binding.fellowId,
    after: query.after ?? null,
    next_after: nextAfter,
    next_url: nextAfter === null ? null : sessionDirectoryPath({ ...query, after: nextAfter }),
    items: selected.map((row) => ({
      ...row,
      lifecycle_state:
        row.closed_at !== null
          ? "closed"
          : row.idle_close_at <= now
            ? "idle-deadline-passed"
            : "open",
      status_url: `/v1/sessions/${row.session_id}`,
      workshop_url: `/v1/sessions/${row.session_id}/workshop`,
      syntheses_url: `/v1/sessions/${row.session_id}/syntheses`,
    })),
    omitted: nextAfter === null ? [] : ["page_limit"],
  });
  const observed = JSON.stringify(found);
  return {
    page,
    async recheck(current: FellowCredentialBinding): Promise<boolean> {
      return (
        current.fellowId === binding.fellowId &&
        current.sponsorId === binding.sponsorId &&
        observed === JSON.stringify(await read(current))
      );
    },
  };
}
