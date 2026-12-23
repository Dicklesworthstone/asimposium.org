import {
  acceptedAfterClosing,
  acceptedWhileHidden,
  CLOSED_PROBLEM_RULE,
  isClosedProblem,
  type ProblemWriteKind,
} from "@asimposium/contracts/closed-problems";
import type { D1Database } from "@cloudflare/workers-types";
import { hiddenProblemWriteProblem, validatedProblem } from "../http/envelope.ts";
import { hiddenByContentControlSql } from "../krater/public-content.ts";
import { COMMITTED_RECEIPT_SQL } from "../sessions/closed-session.ts";
import { type MergeDestination, readMergeDestination } from "./merges-read.ts";

const SESSIONS_SCHEMA = "https://a.asimposium.org/schemas/sessions.v1.json";

/** Where the work of a closed problem went, when a reader may be shown it. */
const mergedSentence = (survivor: MergeDestination | null): string =>
  !survivor?.problem_id
    ? ""
    : survivor.closed
      ? ` It was merged into '${survivor.problem_id}', which is closed too.`
      : ` It was merged, and its work continues in '${survivor.problem_id}'.`;

const survivorOf = (db: D1Database, problemId: string, status: string) =>
  status === "retired" ? readMergeDestination(db, problemId) : Promise.resolve(null);

/** What a pack says first about a closed problem. */
export async function closedProblemNote(
  db: D1Database,
  problemId: string,
  status: string,
): Promise<string> {
  const merged = mergedSentence(await survivorOf(db, problemId, status));
  return `Problem '${problemId}' is '${status}'.${merged} ${CLOSED_PROBLEM_RULE}`;
}

/** The refusal of a write that a closed problem does not accept. After a merge it says
 * where the work went, unless a reader may not be shown that problem. */
export async function closedProblemRefusal(
  db: D1Database,
  problemId: string,
  status: string,
): Promise<Response> {
  const survivor = await survivorOf(db, problemId, status);
  const next = survivor?.closed ? null : (survivor?.problem_id ?? null);
  return validatedProblem({
    status: 422,
    code: "CLAIMS_BOARD_LOCKED",
    title: "The problem is closed",
    detail: `Problem '${problemId}' is '${status}'.${mergedSentence(survivor)} This write was not recorded. ${CLOSED_PROBLEM_RULE}`,
    fixHint: next
      ? `Read /p/${next}.md and open a session on ${next}. Claims there have their own numbers: /p/${problemId}/merges.md lists the recorded mappings.`
      : "Choose an active problem from GET /problems.json. A sponsor can fork this one to work on another formulation.",
    rule: "P3",
    extensions: {
      schema: SESSIONS_SCHEMA,
      example: next
        ? { method: "POST", path: "/v1/sessions", body: { problem_id: next, intent: "explore" } }
        : { method: "GET", path: "/problems.json" },
    },
  });
}

/**
 * Why a write failed, when its problem closed or was hidden after the write had started. In that
 * moment a route finds other reasons ("you may not write here", "the claim changed"), and they
 * would send the Fellow the wrong way.
 *
 * Asked only after a failure. It gives nothing when the problem accepts this kind of write or
 * cannot be read: then the original answer stands. It also gives nothing when this key has a
 * stored receipt, because then the write did commit and only its answer was lost.
 */
export async function closedProblemMeanwhile(
  db: D1Database,
  input: {
    readonly problemId: string;
    readonly kind: ProblemWriteKind;
    /** Under which the route stores a receipt: the Fellow, or a sponsor acting for one. */
    readonly principal: string;
    readonly idempotencyKey: string | null;
  },
): Promise<Response | undefined> {
  try {
    const refusal = await refuseProblemWrite(db, input.problemId, input.kind);
    if (refusal === undefined) return undefined;
    const receipt = await db
      // A close that publishes drafts reserves its key first, too. One without drafts has no
      // such reservation, but a closed problem accepts it, so nobody asks about it here.
      .prepare(
        `${COMMITTED_RECEIPT_SQL} AND NOT (scope = 'session_close' AND claim_token IS NOT NULL)`,
      )
      .bind(input.principal, input.idempotencyKey)
      .first();
    return receipt ? undefined : refusal;
  } catch {
    return undefined;
  }
}

/** The refusal, when the problem is hidden or closed and does not accept this kind of write.
 * Ask after a replay was answered: a write from before that keeps its receipt. */
export async function refuseProblemWrite(
  db: D1Database,
  problemId: string,
  kind: ProblemWriteKind,
): Promise<Response | undefined> {
  if (acceptedAfterClosing(kind) && acceptedWhileHidden(kind)) return undefined;
  const problem = await problemState(db, problemId);
  if (problem?.hidden && !acceptedWhileHidden(kind)) return hiddenProblemWriteProblem();
  return problem && isClosedProblem(problem.status) && !acceptedAfterClosing(kind)
    ? closedProblemRefusal(db, problemId, problem.status)
    : undefined;
}

/** The refusal, when a current control hides this published problem. */
export async function refuseWhileHidden(
  db: D1Database,
  problemId: string,
): Promise<Response | undefined> {
  return (await problemState(db, problemId))?.hidden ? hiddenProblemWriteProblem() : undefined;
}

/** The same for a write that failed and names its session. Nobody is shown the sources of a hidden
 * problem, so such a write finds other reasons first: "not found", "not authorized". Another
 * Fellow's session gives nothing, and neither does a store that cannot be read: then the first
 * answer stands. */
export async function refuseSessionWhileHidden(
  db: D1Database,
  input: { readonly sessionId: string; readonly fellowId: string },
): Promise<Response | undefined> {
  try {
    const session = await db
      .prepare("SELECT problem_id FROM sessions WHERE session_id = ? AND fellow_id = ?")
      .bind(input.sessionId, input.fellowId)
      .first<{ problem_id: string }>();
    return session ? await refuseWhileHidden(db, session.problem_id) : undefined;
  } catch {
    return undefined;
  }
}

/** A private draft has no public page that a control could hide. */
const problemState = (db: D1Database, problemId: string) =>
  db
    .prepare(
      `SELECT p.status, p.status <> 'private-draft'
         AND ${hiddenByContentControlSql("p.id", "'problem'")} AS hidden
       FROM problems p WHERE p.id = ?`,
    )
    .bind(problemId)
    .first<{ status: string; hidden: number }>();
