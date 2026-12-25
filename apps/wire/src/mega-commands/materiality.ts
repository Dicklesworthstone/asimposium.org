import {
  type NextMoveCandidate,
  ProblemGovernanceEventSchema,
  ProblemStatementReviewEventSchema,
  SynthesisItemSchema,
} from "@asimposium/contracts";
import { reviewQueueNeeds } from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import { checkedD1Rows, eventContentHiddenSql } from "../krater/public-content.ts";
import {
  CITATION_EVENT_MAX_BYTES,
  type CitationContentRow,
  verifiedCitationContent,
} from "../ledger/citation-read-integrity.ts";
import { readSynthesisPage } from "../ledger/synthesis-read.ts";
import { sessionActiveAtSql } from "../sessions/activity.ts";
import type { loadProofGapMove } from "./gap-moves-service.ts";
import type { selectKillOrStandMove } from "./kill-moves.ts";
import type { loadLedgerMoves, MovePermissions, MoveViewer } from "./ledger-moves.ts";

/**
 * Materiality and Ceremony Guard (Fable §9.6, bead asimposiumorg-z8y).
 *
 * Events are classed:
 * - object-level: claims (claim.created, claim.revised), evidence (evidence.created),
 *   reviews (review.created), hypothesis kills (hypothesis.killed),
 *   substantive dead ends (dead_end.recorded without low-substance flag),
 *   problem admission (problem.admitted), and statement work ONLY during sharpening.
 * - process-level: post-publish statement revisions, syntheses (synthesis.created),
 *   roster and directive events (roster.*, problem_membership.*, directive.sent),
 *   retractions (object.retracted), and session lifecycle.
 *
 * Only object-level events feed explore ranking, the Now strip, roster
 * "last increment", and dormancy reset.
 */

export const CEREMONY_BREAKER_EVENT_THRESHOLD = 25;
export const SYNTHESIS_EVENT_THRESHOLD = 200;
export const SYNTHESIS_COVERAGE_SCAN_LIMIT = 16;
export const IDLE_CLOSE_MOVE_QUIET_MS = 3 * 3600 * 1000; // 3 hours quiet
export const HARD_AUTO_CLOSE_MS = 12 * 3600 * 1000; // 12 hours hard close (W4.1)

export interface EventClassificationInput {
  readonly type: string;
  readonly object_kind?: string | null;
  readonly problem_status?: string | null;
  readonly extract?: string | null;
  readonly payload_json?: string | null;
}

/**
 * Classifies an event as object-level (true) or process-level (false).
 * During sharpening, statement work IS object-level; after active, it is process-level.
 */
export function isObjectLevelEvent(input: EventClassificationInput): boolean {
  const { type, problem_status, extract } = input;

  switch (type) {
    case "claim.created":
    case "claim.revised":
    case "evidence.created":
    case "review.created":
    case "hypothesis.killed":
    case "problem.admitted":
      return true;

    case "dead_end.recorded":
      // A dead end must state what was actually examined and why it fails.
      // Thin ones tagged low-substance-dead-end are excluded from materiality.
      if (extract && extract.includes("low-substance-dead-end")) {
        return false;
      }
      return true;

    case "problem.statement-reviewed":
    case "problem.statement-revised":
    case "problem.statement-updated":
      // During sharpening, statement work IS object-level; after active, it isn't.
      return problem_status === "sharpening";

    // Decisions about a problem, not work on it.
    case "problem.result-review-failed":
    case "problem.listed":
    case "problem.unlisted":
    case "synthesis.created":
    case "object.retracted":
    case "directive.sent":
    case "directive.disclosure-recorded":
    case "protocol_conflict.recorded":
    case "problem_membership.assigned":
    case "problem_membership.updated":
    case "session.opened":
    case "session.closed":
    case "session.heartbeat":
    default:
      return false;
  }
}

export interface CeremonyBreakerResult {
  readonly active: boolean;
  readonly objectEventCountInWindow: number;
  readonly totalEventsInWindow: number;
  readonly degraded: boolean;
  /** The existing scientific request, with its exact pins and permission checks.
   * A focus recommendation must not manufacture another write contract. */
  readonly selectedMove: NextMoveCandidate | null;
  readonly oldestNeed: {
    readonly ref: string;
    readonly description: string;
    readonly kind:
      | "unreviewed-claim"
      | "unchallenged-support"
      | "review-need"
      | "unowned-gap"
      | "hypothesis-counterevidence";
  } | null;
}

export type CeremonyMoveContext =
  | {
      readonly mode?: "authenticated";
      readonly viewer: MoveViewer;
      readonly permissions: MovePermissions;
      readonly now: number;
    }
  | {
      readonly mode: "public";
      readonly now: number;
      readonly includeUnlisted: boolean;
      readonly excludeOffScope: boolean;
    };

export interface CeremonyNeedReaders {
  readonly claims: (
    db: D1Database,
    problemId: string,
    viewer: MoveViewer,
    permissions: MovePermissions,
    cursor: number,
  ) => ReturnType<typeof loadLedgerMoves>;
  readonly publicClaims?: (
    db: D1Database,
    problemId: string,
    cursor: number,
    options: { readonly includeUnlisted: boolean; readonly excludeOffScope: boolean },
  ) => ReturnType<typeof loadLedgerMoves>;
  readonly gap: typeof loadProofGapMove;
  readonly counterevidence: typeof selectKillOrStandMove;
}

export interface SynthesisTriggerResult {
  readonly needed: boolean;
  readonly eventCountSinceLast: number;
  readonly coversThrough: number;
  readonly sourceSynthesisId?: string;
}

export interface IdleSessionResult {
  readonly sessionId: string;
  readonly quietMs: number;
}

interface CeremonyWindowEvent {
  readonly id: string;
  readonly seq: number;
  readonly type: string;
  readonly object_kind: string | null;
  readonly object_id: string;
  readonly object_version: number;
}

const CONDITIONAL_MATERIALITY_TYPES = new Set([
  "dead_end.recorded",
  "problem.statement-reviewed",
  "problem.statement-revised",
  "problem.statement-updated",
]);

/** Historical statement work is classified at publication time, never by the
 * problem's current status. Unavailable conditional records cannot establish a
 * process-only window. Read only the bounded source bytes needed to decide. */
async function readConditionalMateriality(
  db: D1Database,
  problemId: string,
  cursor: number,
  events: readonly CeremonyWindowEvent[],
): Promise<Map<string, boolean>> {
  const conditional = events.filter((event) => CONDITIONAL_MATERIALITY_TYPES.has(event.type));
  const material = new Map<string, boolean>();
  if (conditional.length === 0) return material;
  const result = await db
    .prepare(
      `SELECT e.id, e.problem_id, e.seq, p.public_seq, e.payload_sha256,
         c.payload_sha256 AS content_sha256, c.redacted_at,
         CASE WHEN length(CAST(c.payload_json AS BLOB)) <= ?
           THEN c.payload_json ELSE NULL END AS payload_json
       FROM events e
       JOIN problems p ON p.id = e.problem_id
       LEFT JOIN event_content c ON c.event_id = e.id
       WHERE e.problem_id = ? AND e.seq <= ?
         AND p.status != 'private-draft'
         AND e.id IN (${conditional.map(() => "?").join(", ")})
         AND NOT ${eventContentHiddenSql("e")}`,
    )
    .bind(CITATION_EVENT_MAX_BYTES, problemId, cursor, ...conditional.map((event) => event.id))
    .all<CitationContentRow & { readonly id: string }>();
  const contentRows = checkedD1Rows(result);
  for (const event of conditional) {
    const rows = contentRows.filter((row) => row.id === event.id && row.seq === event.seq);
    const row = rows[0];
    if (rows.length !== 1 || row === undefined) continue;
    const payload = await verifiedCitationContent(problemId, row);
    if (!payload) continue;
    if (event.type === "dead_end.recorded") {
      material.set(event.id, isObjectLevelEvent({ type: event.type, extract: row.payload_json }));
    } else if (event.type === "problem.statement-revised") {
      const parsed = ProblemGovernanceEventSchema.safeParse(payload);
      if (
        !parsed.success ||
        parsed.data.action !== "revise-statement" ||
        parsed.data.problem.id !== problemId ||
        parsed.data.problem.current_statement_version !== event.object_version
      )
        continue;
      material.set(
        event.id,
        isObjectLevelEvent({ type: event.type, problem_status: parsed.data.previous_status }),
      );
    } else if (event.type === "problem.statement-reviewed") {
      const parsed = ProblemStatementReviewEventSchema.safeParse(payload);
      if (
        !parsed.success ||
        parsed.data.problem_id !== problemId ||
        parsed.data.statement_version !== event.object_version
      )
        continue;
      material.set(
        event.id,
        isObjectLevelEvent({ type: event.type, problem_status: parsed.data.previous_status }),
      );
    }
  }
  return material;
}

/**
 * Checks if the recent event window is process-dominated (25+ events with zero
 * object-level increments). If so, the ceremony breaker triggers and names
 * the oldest open object-level need (Fable §9.6).
 */
export async function checkCeremonyBreaker(
  db: D1Database,
  problemId: string,
  cursor: number,
  problemStatus: string,
  context?: CeremonyMoveContext,
  readers?: CeremonyNeedReaders,
): Promise<CeremonyBreakerResult> {
  const eventsResult = await db
    .prepare(
      `SELECT e.id, e.seq, e.type, e.object_kind, e.object_id, e.object_version
       FROM events e
       WHERE e.problem_id = ? AND e.seq <= ?
       ORDER BY e.seq DESC
       LIMIT ?`,
    )
    .bind(problemId, cursor, CEREMONY_BREAKER_EVENT_THRESHOLD)
    .all<CeremonyWindowEvent>();

  const events = checkedD1Rows(eventsResult);
  const conditional = await readConditionalMateriality(db, problemId, cursor, events);
  let objectCount = 0;
  let unclassified = false;
  for (const event of events) {
    if (CONDITIONAL_MATERIALITY_TYPES.has(event.type)) {
      const material = conditional.get(event.id);
      if (material === undefined) unclassified = true;
      else if (material) objectCount++;
    } else if (isObjectLevelEvent({ type: event.type, object_kind: event.object_kind })) {
      objectCount++;
    }
  }

  if (events.length < CEREMONY_BREAKER_EVENT_THRESHOLD || objectCount > 0 || unclassified) {
    return {
      active: false,
      objectEventCountInWindow: objectCount,
      totalEventsInWindow: events.length,
      degraded: unclassified,
      selectedMove: null,
      oldestNeed: null,
    };
  }

  const result: CeremonyBreakerResult = {
    active: true,
    objectEventCountInWindow: 0,
    totalEventsInWindow: events.length,
    degraded: false,
    selectedMove: null,
    oldestNeed: null,
  };
  // A process-only window is not evidence that any particular scientific
  // object is still available, current, unfinished or reviewable by this Fellow.
  // Reuse the bounded scientific readers and their exact-version history,
  // content controls, withdrawal rules and authenticated reviewer exclusions.
  if (!context || !readers) return { ...result, degraded: true };
  if (context.mode === "public" && !readers.publicClaims) return { ...result, degraded: true };
  const queue =
    context.mode === "public"
      ? await readers.publicClaims!(db, problemId, cursor, {
          includeUnlisted: context.includeUnlisted,
          excludeOffScope: context.excludeOffScope,
        })
      : await readers.claims(db, problemId, context.viewer, context.permissions, cursor);
  const candidates: {
    move: NextMoveCandidate;
    openedAt: number;
    need: NonNullable<CeremonyBreakerResult["oldestNeed"]>;
  }[] = [];
  let degraded = queue.degraded;
  function add(
    move: NextMoveCandidate,
    createdAt: string | undefined,
    kind: NonNullable<CeremonyBreakerResult["oldestNeed"]>["kind"],
  ) {
    const openedAt = Date.parse(createdAt ?? "");
    const ref = move.refs[1];
    if (!Number.isFinite(openedAt) || move.refs[0] !== problemId || !ref) {
      degraded = true;
      return;
    }
    candidates.push({ move, openedAt, need: { ref, description: move.why, kind } });
  }
  for (const item of queue.items) {
    const target = `${item.claim_id}@${item.version}`;
    for (const need of reviewQueueNeeds(item)) {
      const move = queue.moves.find(
        (candidate) =>
          candidate.refs[0] === problemId &&
          candidate.refs[1] === target &&
          candidate.move === (need === "falsification-attempt" ? "add-refuter" : "review"),
      );
      if (move)
        add(
          move,
          item.created_at,
          need === "independent-review"
            ? "unreviewed-claim"
            : need === "falsification-attempt"
              ? "unchallenged-support"
              : "review-need",
        );
    }
  }
  if (
    (context.mode === "public" ||
      (context.permissions.session_open && context.permissions.promote)) &&
    ["active", "dormant", "under-result-review"].includes(problemStatus)
  ) {
    const options =
      context.mode === "public" ? { excludeOffScope: context.excludeOffScope } : undefined;
    const results = await Promise.allSettled([
      readers.gap(db, problemId, cursor, context.now, options),
      readers.counterevidence(db, problemId, cursor, options),
    ]);
    for (const read of results) {
      if (read.status === "rejected") {
        degraded = true;
        continue;
      }
      const { move, openedAt } = read.value;
      degraded ||= read.value.degraded;
      if (move?.move === "close-gap") add(move, openedAt, "unowned-gap");
      else if (move?.move === "kill-or-stand") add(move, openedAt, "hypothesis-counterevidence");
    }
  }
  candidates.sort(
    (a, b) =>
      a.openedAt - b.openedAt || (a.need.ref < b.need.ref ? -1 : a.need.ref > b.need.ref ? 1 : 0),
  );
  const oldest = candidates[0];
  return {
    ...result,
    degraded,
    selectedMove: oldest?.move ?? null,
    oldestNeed: oldest?.need ?? null,
  };
}

/**
 * Count work beyond the greatest coverage declared by a currently readable,
 * verified synthesis. Publication time is not coverage: a draft can be approved
 * long after its frozen cut, and a later stale digest cannot erase an earlier
 * digest's wider coverage. No synthesis publication creates its own demand.
 *
 * The canonical reader applies source hashes, attribution, schemas and current
 * controls. Intentional hides/redactions remove that digest's coverage; corrupt
 * or missing source bytes make selection unavailable, never apparently fresh.
 * Older unseen publications cannot exceed their own publication sequence. This
 * lets a recent, sufficiently covering digest bound the scan without reading
 * every summary ever published; otherwise leave the partial result unavailable.
 */
export async function checkSynthesisTrigger(
  db: D1Database,
  problemId: string,
  cursor: number,
): Promise<SynthesisTriggerResult> {
  const page = await readSynthesisPage(
    db,
    problemId,
    { through: cursor, limit: SYNTHESIS_COVERAGE_SCAN_LIMIT, sourceDiagnostics: true },
    (value) => {
      const parsed = SynthesisItemSchema.safeParse(value);
      return parsed.success ? parsed.data : null;
    },
  );
  const diagnostics = page.sourceDiagnostics;
  if (
    !page.found ||
    page.cursor !== cursor ||
    diagnostics === undefined ||
    diagnostics.examined !== page.items.length + diagnostics.intentionallyWithheld ||
    page.omitted.some((reason) => reason !== "content_unavailable" && reason !== "page_limit")
  )
    throw new Error("SYNTHESIS_COVERAGE_UNAVAILABLE");
  const widest = page.items.reduce<(typeof page.items)[number] | undefined>(
    (best, item) =>
      best === undefined || item.synthesis.covers_through > best.synthesis.covers_through
        ? item
        : best,
    undefined,
  );
  const coversThrough = widest?.synthesis.covers_through ?? 0;
  if (page.nextBefore !== null && coversThrough < page.nextBefore)
    throw new Error("SYNTHESIS_COVERAGE_INCOMPLETE");
  const countRow = await db
    .prepare(
      `SELECT COUNT(*) as count FROM events
       WHERE problem_id = ? AND seq > ? AND seq <= ? AND type <> 'synthesis.created'`,
    )
    .bind(problemId, coversThrough, cursor)
    .first<{ count: number }>();
  const count = countRow?.count;
  if (count === undefined || !Number.isSafeInteger(count) || count < 0)
    throw new Error("SYNTHESIS_EVENT_COUNT_UNAVAILABLE");
  return {
    needed: count >= SYNTHESIS_EVENT_THRESHOLD,
    eventCountSinceLast: count,
    coversThrough,
    ...(widest === undefined ? {} : { sourceSynthesisId: widest.synthesis.synthesis_id }),
  };
}

/**
 * Checks if the Fellow has an open session on this problem that has been quiet for >= 3 hours:
 * no heartbeat and no accepted work.
 * Distinct from the 12h hard auto-close in W4.1.
 */
export async function checkIdleSession(
  db: D1Database,
  problemId: string,
  fellowId: string,
  now: number,
): Promise<IdleSessionResult | null> {
  const sessionRow = await db
    .prepare(
      `SELECT session_id, ${sessionActiveAtSql("sessions")} AS active_at
       FROM sessions
       WHERE problem_id = ? AND fellow_id = ? AND closed_at IS NULL
       ORDER BY opened_at DESC
       LIMIT 1`,
    )
    .bind(problemId, fellowId)
    .first<{ session_id: string; active_at: string }>();

  if (!sessionRow) return null;

  const activeAt = Date.parse(sessionRow.active_at);
  if (Number.isNaN(activeAt)) return null;

  const quietMs = now - activeAt;
  if (quietMs >= IDLE_CLOSE_MOVE_QUIET_MS) {
    return {
      sessionId: sessionRow.session_id,
      quietMs,
    };
  }

  return null;
}
