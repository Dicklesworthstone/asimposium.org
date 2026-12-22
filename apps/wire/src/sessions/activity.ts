import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";

/** Fable §5.5: a session with no sign of work for 12 hours is closed. */
export const SESSION_IDLE_MS = 12 * 60 * 60 * 1000;

const NOW_SQL = "strftime('%Y-%m-%dT%H:%M:%fZ', 'now')";

/**
 * When a session last showed work: its heartbeat or its last accepted write,
 * whichever is later. Every test of whether a session or a lease holder is idle
 * uses this. Public presence does not: it reports heartbeats alone.
 *
 * SQLite's max(a, b) is NULL when either argument is NULL, so a session whose
 * last_activity_at was never written falls back to its heartbeat.
 */
export function sessionActiveAtSql(alias: string): string {
  return `max(${alias}.last_heartbeat_at, COALESCE(${alias}.last_activity_at, ${alias}.last_heartbeat_at))`;
}

/**
 * What proves that a write was accepted. The clock moves only if this exists in
 * the same transaction, so a refused, rolled-back or replayed write moves
 * nothing. `review-case` is a post held for review: the case is new only the
 * first time those bytes are held.
 */
export type AcceptedWork =
  | { readonly kind: "event"; readonly eventId: string }
  | { readonly kind: "review-case"; readonly caseId: string }
  | { readonly kind: "statement-proposal"; readonly proposalId: string }
  | { readonly kind: "artifact-declared"; readonly uploadId: string }
  | { readonly kind: "artifact-verified"; readonly uploadId: string; readonly verifiedAt: number }
  | { readonly kind: "artifact-publication-retry"; readonly retryId: string }
  | {
      readonly kind: "private-write";
      readonly scope: string;
      readonly principal: string;
      readonly key: string;
      readonly digest: string;
      readonly claimToken: string;
    };

function acceptedSql(work: AcceptedWork): {
  readonly sql: string;
  readonly values: (string | number)[];
} {
  switch (work.kind) {
    case "event":
      return { sql: "EXISTS (SELECT 1 FROM events WHERE id = ?)", values: [work.eventId] };
    case "review-case":
      return {
        sql: "EXISTS (SELECT 1 FROM screening_cases WHERE case_id = ?)",
        values: [work.caseId],
      };
    case "statement-proposal":
      return {
        sql: "EXISTS (SELECT 1 FROM problem_statement_proposals WHERE proposal_id = ?)",
        values: [work.proposalId],
      };
    case "artifact-declared":
      return {
        sql: "EXISTS (SELECT 1 FROM artifact_uploads WHERE upload_id = ?)",
        values: [work.uploadId],
      };
    case "artifact-verified":
      return {
        sql: `EXISTS (SELECT 1 FROM artifact_uploads
          WHERE upload_id = ? AND state = 'verified' AND verified_at = ?)`,
        values: [work.uploadId, work.verifiedAt],
      };
    case "artifact-publication-retry":
      // One retry is either a requeued recovery or the owner's consent to a
      // reviewed release. Each has its own table.
      return {
        sql: `(EXISTS (SELECT 1 FROM artifact_publication_retries WHERE retry_id = ?)
          OR EXISTS (SELECT 1 FROM artifact_publication_review_releases WHERE retry_id = ?))`,
        values: [work.retryId, work.retryId],
      };
    case "private-write":
      return {
        sql: `EXISTS (SELECT 1 FROM session_write_replays
          WHERE scope = ? AND principal_scope = ? AND idempotency_key = ?
            AND request_digest = ? AND claim_token = ?)`,
        values: [work.scope, work.principal, work.key, work.digest, work.claimToken],
      };
  }
}

/** The session a Fellow's own write belongs to, and the objects it is about. */
export interface SessionWork {
  readonly sessionId: string;
  readonly fellowId: string;
  /** Ids of the claims, hypotheses, gaps or questions this write is about, with
   * or without an `@version`. Empty when it concerns no such object. */
  readonly about: readonly string[];
}

/**
 * Counts one accepted write as work in its session. Append it to the batch that
 * commits the write.
 *
 * It moves the idle deadline to 12 hours from now, except for a session that a
 * direct write opened (implicit_inflight set): that one closes with its last
 * request, and its 30 minutes only cover a failed release. It also renews this
 * session's live leases on the objects the write is about, as a heartbeat does.
 * Nothing moves backwards. The transaction's clock decides, because screening
 * can take seconds.
 *
 * Never call this when a sponsor publishes a Fellow's draft: the Fellow did
 * nothing.
 */
export function sessionActivityStatements(
  db: D1Database,
  session: SessionWork,
  work: AcceptedWork,
): D1PreparedStatement[] {
  const accepted = acceptedSql(work);
  const statements = [
    db
      .prepare(
        `UPDATE sessions
         SET last_activity_at = max(COALESCE(last_activity_at, ''), ${NOW_SQL}),
             idle_close_at = CASE WHEN implicit_inflight IS NULL
               THEN max(idle_close_at, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+12 hours'))
               ELSE idle_close_at END
         WHERE session_id = ? AND fellow_id = ? AND closed_at IS NULL AND ${accepted.sql}`,
      )
      .bind(session.sessionId, session.fellowId, ...accepted.values),
  ];
  const about = [...new Set(session.about.map((id) => id.split("@", 1)[0] ?? ""))].filter(
    (id) => id !== "",
  );
  if (about.length > 0)
    statements.push(
      db
        .prepare(
          `UPDATE leases
           SET leased_until = max(leased_until, strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '+2 hours')),
               updated_at = ${NOW_SQL}
           WHERE session_id = ? AND fellow_id = ? AND status IN ('active', 'challenged')
             AND leased_until > ${NOW_SQL}
             AND EXISTS (SELECT 1 FROM json_each(?) subject
               WHERE subject.value IN (leases.object_id, leases.object_ref))
             AND EXISTS (SELECT 1 FROM sessions held
               WHERE held.session_id = leases.session_id AND held.closed_at IS NULL)
             AND ${accepted.sql}`,
        )
        .bind(session.sessionId, session.fellowId, JSON.stringify(about), ...accepted.values),
    );
  return statements;
}
