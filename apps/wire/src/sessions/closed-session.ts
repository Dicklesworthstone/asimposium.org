import type { D1Database } from "@cloudflare/workers-types";
import { validatedProblem } from "../http/envelope.ts";

/** The one answer for work on a closed session. */
export function sessionClosedProblem(problemId: string): Response {
  return validatedProblem({
    status: 409,
    code: "SESSION_CLOSED",
    title: "The session is closed",
    detail: "A closed session accepts no packs or writes. Its status remains readable.",
    fixHint: "Open a new session on the same problem; your previous handback is included.",
    rule: "A5",
    extensions: {
      schema: "https://a.asimposium.org/schemas/sessions.v1.json",
      example: {
        method: "POST",
        path: "/v1/sessions",
        body: { problem_id: problemId, intent: "explore" },
      },
    },
    headers: { "cache-control": "private, no-store" },
  });
}

/** Finds a row when a write did commit under this principal and key. A batch first reserves its
 * key with a row that still carries its claim token; that one says nothing yet. */
export const COMMITTED_RECEIPT_SQL = `SELECT 1 FROM session_write_replays
  WHERE principal_scope = ? AND idempotency_key = ?
    AND NOT (scope = 'events_batch' AND claim_token IS NOT NULL)`;

/**
 * Why a write failed, when its session closed after the write had started. Every session-scoped
 * write checks the session once at the start and again inside its transaction; the second check
 * can only abort, and an abort alone reads as a fault of the Worker.
 *
 * Asked only after a failure. It gives nothing when the session is still open, belongs to
 * somebody else, or cannot be read: then the original answer stands. It also gives nothing when
 * this key has a stored receipt, because then the write did commit and only its answer was
 * lost: a retry gets the receipt, and "open a new session" would make the agent write twice.
 */
export async function closedSessionRefusal(
  db: D1Database,
  input: {
    readonly sessionId: string;
    readonly fellowId: string;
    /** Absent for a write whose own store has already shown that it did not commit. */
    readonly idempotencyKey?: string | null;
  },
): Promise<Response | undefined> {
  try {
    const row = await db
      .prepare(
        `SELECT problem_id, EXISTS (${COMMITTED_RECEIPT_SQL}) AS committed
           FROM sessions
          WHERE session_id = ? AND fellow_id = ? AND closed_at IS NOT NULL`,
      )
      .bind(input.fellowId, input.idempotencyKey ?? null, input.sessionId, input.fellowId)
      .first<{ problem_id: string; committed: number }>();
    return row === null || row === undefined || row.committed !== 0
      ? undefined
      : sessionClosedProblem(row.problem_id);
  } catch {
    return undefined;
  }
}
