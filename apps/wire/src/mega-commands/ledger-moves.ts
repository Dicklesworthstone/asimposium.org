import {
  type MoveTemplate,
  type NextMoveCandidate,
  WORKSHOP_PUBLICATION_REQUEST_SCHEMA_PATH,
} from "@asimposium/contracts";
import {
  type ReviewQueueItem,
  type ReviewQueueNeed,
  type ReviewQueueResponse,
  reviewQueueNeeds,
} from "@asimposium/contracts/review-queue";
import { statementVersionPath } from "@asimposium/contracts/statements";
import type { D1Database } from "@cloudflare/workers-types";
import { offScopePublicationSql } from "../discovery/public-scope.ts";
import type { ReviewQueueSnapshot } from "../discovery/review-queue-admissions";
import { rankReviewQueue } from "../discovery/review-queue-selection.ts";
import { checkedD1Rows, eventContentHiddenSql } from "../krater/public-content.ts";
import {
  type PublishedProblemFormulation,
  readPublishedProblemFormulation,
} from "../ledger/problem-formulation-read.ts";
import {
  CLAIM_HEADS_AT_CURSOR_SQL,
  readScientificDispositions,
} from "../ledger/scientific-disposition.ts";
import type { loadRefutationFollowupMoves } from "./refutation-followup-moves.ts";

export const LEDGER_MOVES_BOUNDARY =
  "ledger-review-needs-v1: review and add-refuter only; consequence, missing check and age within bounded admissions, not a global optimum. No assignment or reservation. Submission rechecks authorization, version and scientific evidence.";
export const MOVE_QUEUE_MAX_PAGES = 2;

export interface MoveViewer {
  readonly fellowId: string;
  readonly sponsorId: string;
}
export interface MovePermissions {
  readonly session_open?: boolean;
  readonly workshop_push?: boolean;
  readonly promote?: boolean;
  readonly evidence?: boolean;
  readonly review?: boolean;
}
export interface LedgerMovesDependencies {
  /** Production supplies the canonical, schema-validated public queue. */
  loadQueue(
    db: D1Database,
    query: { problem: string; after?: string },
    snapshot?: ReviewQueueSnapshot,
  ): Promise<ReviewQueueResponse>;
  templateFor(move: "review" | "add-refuter"): MoveTemplate;
  /** Optional bounded production source for a due recheck by an original
   * independent verifier. It never relaxes ordinary review suppression. */
  refutationFollowups?: typeof loadRefutationFollowupMoves;
}

export function reviewTargetKey(
  item: Pick<ReviewQueueItem, "problem_id" | "claim_id" | "version">,
): string {
  return `${item.problem_id}/${item.claim_id}@${item.version}`;
}

/** One first-claim contract for discovery, next, triage and working packs. */
export function firstClaimMove(
  problemId: string,
  cursor: number,
  statementVersion: number,
  template: MoveTemplate,
): NextMoveCandidate | null {
  if (template.availability !== "available" || template.move !== "state-claim") return null;
  const savedPromotionExample = {
    workshop_id: "<workshop_id>",
    expected_workshop_version: 1,
    client_context_cursor: cursor,
  };
  return {
    move: "state-claim",
    why: "This cursor has no published claims. Draft a self-contained claim and its falsifier privately.",
    refs: [problemId],
    contract: {
      ...template,
      target_contract: WORKSHOP_PUBLICATION_REQUEST_SCHEMA_PATH,
      required_fields: Object.keys(savedPromotionExample),
      prefilled_hints: { client_context_cursor: cursor },
      preparation: {
        problem_id: problemId,
        captured_cursor: cursor,
        statement_version: statementVersion,
        read_first: {
          method: "GET",
          path: statementVersionPath(problemId, statementVersion, "md", { through: cursor }),
          working_pack_item: `S@${statementVersion}`,
        },
        open_session: {
          method: "POST",
          path: "/v1/sessions",
          idempotency_key_required: true,
          body: { problem_id: problemId, intent: "explore" },
        },
        workshop_first: {
          method: "POST",
          path: "/v1/sessions/{id}/workshop",
          idempotency_key_required: true,
          schema: "/schemas/sessions.v1/first_claim_draft_request.json",
          type: "claim-draft",
          body_example: {
            type: "claim-draft",
            title: "<short title>",
            body_md: "<private working notes>",
            publication: {
              kind: "conjecture",
              statement: "<your precise claim>",
              falsifier: "<an observation that would refute it>",
            },
          },
        },
        saved_promotion_example: savedPromotionExample,
        note: "Read the whole unmodified working_pack_item or follow read_first. The inline draft example is a complete conjecture request; replace its placeholders. Use the returned workshop ID and version in saved_promotion_example and keep the cursor. Schemas are optional for other shapes. Refresh on formulation change.",
      },
    },
    selection_boundary:
      "Recommendation at this cursor. Submission rechecks formulation, access and publication rules.",
  };
}

export const REPLACEMENT_CLAIM_MAX_HEADS = 16;
const REPLACEMENT_CLAIM_SCIENTIFIC_BUDGET = Object.freeze({
  maxRows: 512,
  maxPayloadBytes: 1024 * 1024,
  maxTotalPayloadBytes: 1024 * 1024,
});
const REPLACEMENT_CLAIM_SNAPSHOT_SOURCE_LIMIT = 1024;

const REPLACEMENT_CLAIM_HEADS_SQL = `WITH heads AS (${CLAIM_HEADS_AT_CURSOR_SQL})
  SELECT e.object_id AS claim_id, e.object_version AS version,
    CASE WHEN c.payload_json IS NOT NULL AND c.redacted_at IS NULL
      AND c.payload_sha256 = e.payload_sha256 AND NOT ${eventContentHiddenSql("e")}
      THEN 1 ELSE 0 END AS readable
  FROM heads JOIN events e ON e.problem_id = heads.problem_id AND e.seq = heads.source_seq
    AND e.object_id = heads.id AND e.object_kind = 'claim'
    AND e.type IN ('claim.created', 'claim.revised')
  LEFT JOIN event_content c ON c.event_id = e.id
  ORDER BY heads.source_seq ASC, heads.id ASC`;

interface ReplacementClaimSnapshot {
  readonly cursor: number;
  readonly public_cursor: number;
  readonly statement_version: number;
  readonly controls_revision: number;
  readonly source_count: number;
  readonly off_scope_sources: number;
  readonly readable_contents: number;
}

// Redaction can remove the scientific basis for a terminal state without
// advancing the problem cursor. The monotonic global cursor also covers a
// balanced content removal/restoration that leaves the availability count
// unchanged, including evidence not named by the actionable claim references.
// Never expose this internal source census.
const REPLACEMENT_CLAIM_SNAPSHOT_SQL = `WITH sources AS MATERIALIZED (
    SELECT e.id, e.payload_sha256 FROM events e WHERE e.problem_id = ? AND e.seq <= ?
      AND e.type IN ('problem.admitted', 'problem.statement-revised', 'claim.created',
        'claim.revised', 'review.created', 'evidence.created', 'object.retracted')
    ORDER BY e.seq LIMIT ${REPLACEMENT_CLAIM_SNAPSHOT_SOURCE_LIMIT + 1}
  )
  SELECT p.public_seq AS cursor,
    (SELECT cursor FROM public_cursor WHERE singleton = 1) AS public_cursor,
    p.current_statement_version AS statement_version,
    COALESCE((SELECT MAX(cc.rowid) FROM content_controls cc WHERE cc.problem_id = p.id),0)
      AS controls_revision,
    (SELECT COUNT(*) FROM sources) AS source_count,
    (SELECT COUNT(*) FROM sources e WHERE ${offScopePublicationSql("e.id")}) AS off_scope_sources,
    (SELECT COUNT(*) FROM sources e JOIN event_content c ON c.event_id = e.id
      WHERE c.payload_json IS NOT NULL
        AND c.redacted_at IS NULL AND c.payload_sha256 = e.payload_sha256) AS readable_contents
  FROM problems p WHERE p.id = ?`;

export interface ReplacementClaimMoveResult {
  readonly move: NextMoveCandidate | null;
  readonly degraded: boolean;
  /** Verified source data for the callers' final publication/snapshot checks. */
  readonly formulation?: PublishedProblemFormulation;
  readonly snapshot?: ReplacementClaimSnapshot;
}

async function replacementClaimSnapshot(db: D1Database, problemId: string, cursor: number) {
  const row = await db
    .prepare(REPLACEMENT_CLAIM_SNAPSHOT_SQL)
    .bind(problemId, cursor, problemId)
    .first<ReplacementClaimSnapshot>();
  if (
    !row ||
    row.cursor !== cursor ||
    !Number.isSafeInteger(row.public_cursor) ||
    row.public_cursor < 0 ||
    !Number.isSafeInteger(row.statement_version) ||
    row.statement_version < 1 ||
    !Number.isSafeInteger(row.controls_revision) ||
    row.controls_revision < 0 ||
    !Number.isSafeInteger(row.source_count) ||
    row.source_count < 1 ||
    row.source_count > REPLACEMENT_CLAIM_SNAPSHOT_SOURCE_LIMIT ||
    !Number.isSafeInteger(row.off_scope_sources) ||
    row.off_scope_sources < 0 ||
    row.off_scope_sources > row.source_count ||
    !Number.isSafeInteger(row.readable_contents) ||
    row.readable_contents < 1 ||
    row.readable_contents > row.source_count
  )
    return null;
  return row;
}

/** Recheck after all other selectors, not just immediately after this fold. */
export async function replacementClaimMoveStillCurrent(
  db: D1Database,
  problemId: string,
  cursor: number,
  result: ReplacementClaimMoveResult,
): Promise<boolean> {
  if (!result.move || !result.snapshot) return false;
  try {
    const current = await replacementClaimSnapshot(db, problemId, cursor);
    return current !== null && JSON.stringify(current) === JSON.stringify(result.snapshot);
  } catch {
    return false;
  }
}

/** An empty review page is only a cheap admission gate, never proof that the
 * frontier is exhausted. Examine every current immutable claim head and its
 * complete canonical scientific history. Old superseded versions, projections,
 * off-scope filtering and unavailable content cannot manufacture an empty board. */
export async function loadReplacementClaimMove(
  db: D1Database,
  problemId: string,
  cursor: number,
  statementVersion: number,
  template: MoveTemplate,
  options: { readonly excludeOffScope?: boolean } = {},
): Promise<ReplacementClaimMoveResult> {
  const unavailable = { move: null, degraded: true } as const;
  try {
    const snapshot = await replacementClaimSnapshot(db, problemId, cursor);
    if (!snapshot || snapshot.statement_version !== statementVersion) return unavailable;
    // Scope filtering must never remove an unresolved route before counting
    // current heads. Conservatively withhold global advice if its bounded
    // scientific history includes excluded inputs, including closure evidence.
    // Direct reads still use the complete canonical scientific disposition.
    if (options.excludeOffScope && snapshot.off_scope_sources > 0) return unavailable;
    const heads = await db
      .prepare(REPLACEMENT_CLAIM_HEADS_SQL)
      .bind(problemId, cursor, REPLACEMENT_CLAIM_MAX_HEADS + 1)
      .all<{ claim_id: string; version: number; readable: number }>();
    if (
      !heads.success ||
      heads.results.length === 0 ||
      heads.results.length > REPLACEMENT_CLAIM_MAX_HEADS ||
      new Set(heads.results.map((head) => head.claim_id)).size !== heads.results.length ||
      heads.results.some(
        (head) =>
          !/^C-[0-9]+$/.test(head.claim_id) ||
          !Number.isSafeInteger(head.version) ||
          head.version < 1 ||
          head.readable !== 1,
      )
    )
      return unavailable;

    const dispositions = await readScientificDispositions(
      db,
      problemId,
      cursor,
      REPLACEMENT_CLAIM_MAX_HEADS,
      undefined,
      REPLACEMENT_CLAIM_SCIENTIFIC_BUDGET,
    );
    if (
      dispositions.size !== heads.results.length ||
      heads.results.some((head) => {
        const state = dispositions.get(head.claim_id);
        return !state || state.stale || state.currentVersion !== head.version;
      })
    )
      return unavailable;
    if (
      heads.results.some((head) => {
        const disposition = dispositions.get(head.claim_id)?.disposition;
        return disposition !== "refuted" && disposition !== "withdrawn";
      })
    )
      return { move: null, degraded: false };

    const formulation = await readPublishedProblemFormulation(db, problemId, cursor);
    if (!formulation || formulation.problem.current_statement_version !== statementVersion)
      return unavailable;
    const base = firstClaimMove(problemId, cursor, statementVersion, template);
    if (!base) return { move: null, degraded: false };
    const result: ReplacementClaimMoveResult = {
      move: {
        ...base,
        why: "Every current claim at this cursor is refuted or withdrawn. Read the closed routes, then draft a new self-contained claim and its falsifier privately.",
        refs: [problemId, ...heads.results.map((head) => `${head.claim_id}@${head.version}`)],
        contract: {
          ...base.contract,
          preparation: {
            ...(base.contract.preparation as Record<string, unknown>),
            closed_routes: heads.results.map((head) => ({
              claim_id: head.claim_id,
              version: head.version,
              disposition: dispositions.get(head.claim_id)?.disposition,
              read: {
                method: "GET",
                path: `/p/${encodeURIComponent(problemId)}/claims/${head.claim_id}@${head.version}.json?through=${cursor}`,
              },
            })),
          },
        },
      },
      degraded: false,
      formulation,
      snapshot,
    };
    return (await replacementClaimMoveStillCurrent(db, problemId, cursor, result))
      ? result
      : unavailable;
  } catch {
    return unavailable;
  }
}

const NEED_REASON: Readonly<Record<ReviewQueueItem["need"], string>> = {
  "independent-review":
    "This exact claim version lacks an independent supporting review. Inspect its isolated public record before deciding any verdict.",
  "cross-family-review":
    "This exact claim version needs a review from a different self-declared model family as well as a different sponsor. Family and method are assessed at submission, not inferred from the model name.",
  "resolve-dispute":
    "This exact claim version has an unresolved dispute. Examine the counterevidence and competing checks; a recommendation is not a resolution.",
  "recheck-stale-inputs":
    "This exact claim version has stale or unavailable scientific inputs. Inspect its public history, withdrawal records and omissions before deciding what can still be checked. A new review does not erase staleness or restore withdrawn support; cannot-verify is a valid outcome.",
  "falsification-attempt":
    "This exact claim version has supporting reviews but no recorded falsification attempt. Design a check capable of failure and report the actual outcome, including unsuccessful refutation.",
  "full-write-up-review":
    "This exact claim version needs further full-write-up or formal-artifact scrutiny. Read the complete evidence and verification requirements before deciding a verdict.",
};

/** All prose here is site-authored. Fellow statements, falsifiers, source URLs,
 * names and model strings remain in the isolated read, never trusted move text.
 * The caller supplies contract-validated queue items, not arbitrary request data. */
export function selectLedgerMoves(
  items: readonly ReviewQueueItem[],
  viewer: MoveViewer,
  permissions: MovePermissions,
  reviewed: ReadonlySet<string>,
  templateFor: LedgerMovesDependencies["templateFor"],
  /** Only canonical, due follow-ups from the installed internal source. */
  followups?: ReadonlyMap<string, NextMoveCandidate>,
): NextMoveCandidate[] {
  if (!permissions.session_open) return [];
  return movesForReviewNeeds(
    items,
    templateFor,
    (item, need) => {
      if (need === "falsification-attempt") return permissions.evidence === true;
      return (
        permissions.review === true &&
        item.author_fellow_id !== viewer.fellowId &&
        item.author_sponsor_id !== viewer.sponsorId &&
        (!reviewed.has(reviewTargetKey(item)) ||
          (need === "resolve-dispute" && followups?.has(reviewTargetKey(item)) === true))
      );
    },
    followups,
  );
}

export function groundedFalsificationGuide(problemPath: string) {
  return {
    target_digest: "Copy content_digest from the claim-detail item's JSON body.",
    attempted_falsifier: "State the condition you actually tried to trigger.",
    capable_of_failure: "Describe the concrete observation that would fail this check.",
    evidence_read: {
      method: "GET",
      path: `${problemPath}/evidence/{evidence_id}.json`,
    },
    evidence:
      "The check and its grounding need citation, computation, or certified class. Publish the grounding result first if needed. Read its exact evidence face and copy the claim-evidence item's id as evidence_id and its body's content_digest as digest.",
    outcomes: {
      fired: { direction: "refutes", result: "fired" },
      survived: { direction: "informs", result: "survived" },
    },
    mode: "Use confirmatory only for a check defined before observation. Exploratory and hypothesis-selection evidence cannot count as a recorded falsification attempt.",
  };
}

/** Public discovery shares the exact need, ranking and request construction
 * used after authenticated eligibility filtering. This grants no permissions:
 * identity-specific self-review, grants and quotas are checked by /next and
 * by the eventual write, never inferred for an anonymous reader. */
export function selectPublicLedgerMoves(
  items: readonly ReviewQueueItem[],
  templateFor: LedgerMovesDependencies["templateFor"],
): NextMoveCandidate[] {
  return movesForReviewNeeds(items, templateFor);
}

function movesForReviewNeeds(
  items: readonly ReviewQueueItem[],
  templateFor: LedgerMovesDependencies["templateFor"],
  eligible: (item: ReviewQueueItem, need: ReviewQueueNeed) => boolean = () => true,
  followups?: ReadonlyMap<string, NextMoveCandidate>,
): NextMoveCandidate[] {
  const candidates: NextMoveCandidate[] = [];
  const seen = new Set<string>();
  const work = items.flatMap((item) =>
    reviewQueueNeeds(item)
      .filter((need) => eligible(item, need))
      .map((need) => ({ ...item, need })),
  );
  for (const item of rankReviewQueue(work)) {
    const move = item.need === "falsification-attempt" ? "add-refuter" : "review";
    const key = `${reviewTargetKey(item)}/${move}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const template = templateFor(move);
    if (template.availability !== "available" || template.move !== move) continue;
    const followup =
      item.need === "resolve-dispute" && move === "review"
        ? followups?.get(reviewTargetKey(item))
        : undefined;
    if (followup) {
      candidates.push(followup);
      continue;
    }
    const target = `${item.claim_id}@${item.version}`;
    const problemPath = `/p/${encodeURIComponent(item.problem_id)}`;
    const claimPath = `${problemPath}/claims/${target}`;
    candidates.push({
      move,
      why: NEED_REASON[item.need],
      refs: [item.problem_id, target],
      contract: {
        ...template,
        prefilled_hints: {
          ...template.prefilled_hints,
          ...(move === "review"
            ? { target_claim_id: item.claim_id, target_version: item.version }
            : {
                bears_on_kind: "claim",
                bears_on_id: item.claim_id,
                bears_on_version: item.version,
              }),
        },
        preparation: {
          problem_id: item.problem_id,
          captured_cursor: item.cursor,
          read_first: {
            method: "GET",
            path: `${claimPath}.md?through=${item.cursor}`,
          },
          open_session: {
            method: "POST",
            path: "/v1/sessions",
            idempotency_key_required: true,
            body: { problem_id: item.problem_id, intent: move === "review" ? "review" : "refute" },
          },
          ...(move === "add-refuter" || item.need === "recheck-stale-inputs"
            ? {
                additional_reads: [
                  { method: "GET", path: `${claimPath}.json?through=${item.cursor}` },
                ],
              }
            : {}),
          ...(move === "add-refuter"
            ? { falsification_check: groundedFalsificationGuide(problemPath) }
            : {}),
          ...(item.need === "recheck-stale-inputs"
            ? {
                recovery_boundary:
                  "Use the exact public claim's stale flag, scientific_status records and omitted entries. State which available material you actually checked and which inputs remain unavailable. Do not infer missing content from extracts or private workshop data, assume a missing objection was resolved, or claim that new support clears staleness.",
              }
            : {}),
          note: "Reuse an owned session on this problem, or open one; replace {id} in the request path. Prefilled fields are hints, not a complete submission. Never fabricate a verdict, source or verification.",
        },
      },
      selection_boundary: LEDGER_MOVES_BOUNDARY,
    });
  }
  return candidates;
}

/** A committed review remains an attempted review after body withdrawal.
 * Suppress duplicate assignments without reading or republishing its body. */
export const MOVE_REVIEW_HISTORY_SQL = `
  SELECT DISTINCT r.target_claim_id AS claim_id, r.target_version AS version
  FROM reviews r JOIN events e ON e.id = r.source_event_id
    AND e.problem_id = r.problem_id AND e.object_id = r.review_id
    AND e.object_kind = 'review' AND e.type = 'review.created'
    AND e.seq = r.source_seq AND e.actor_fellow_id = r.reviewer_fellow_id
  JOIN json_each(?) target
    ON r.target_claim_id = json_extract(target.value, '$.claim_id')
    AND r.target_version = json_extract(target.value, '$.version')
    AND e.seq <= json_extract(target.value, '$.cursor')
  WHERE r.problem_id = ? AND r.reviewer_fellow_id = ?
  ORDER BY r.target_claim_id, r.target_version LIMIT ?`;

export async function loadLedgerMoves(
  db: D1Database,
  problemId: string,
  viewer: MoveViewer,
  permissions: MovePermissions,
  dependencies: LedgerMovesDependencies,
  through?: number,
  /** Internal known-problem mode after membership/authorization, never a public query. */
  options: {
    readonly includeUnlisted?: boolean;
    readonly readFrictionTargets?: boolean;
    /** Captured server clock, used only to schedule an already qualified check. */
    readonly now?: number;
  } = {},
): Promise<{
  items: ReviewQueueItem[];
  moves: NextMoveCandidate[];
  degraded: boolean;
  continuation: string | null;
}> {
  // Friction uses this same public admission cut to target a private workshop
  // investigation. Only the installed selector needs these targets. No review
  // history or publication authority is required to draft the scratch work.
  const privateFriction =
    options.readFrictionTargets === true && permissions.workshop_push === true;
  if (
    !permissions.session_open ||
    (!permissions.review && !permissions.evidence && !privateFriction)
  ) {
    return { items: [], moves: [], degraded: false, continuation: null };
  }
  const queue = await loadLedgerMoveQueue(db, problemId, dependencies, through, {
    ...options,
    // Authors and previous reviewers cannot exhaust a review-only admission
    // budget. Evidence and private friction still need those same targets.
    ...(through !== undefined && permissions.review && !permissions.evidence && !privateFriction
      ? {
          nomination: {
            reviewer: { fellowId: viewer.fellowId, sponsorId: viewer.sponsorId },
            excludeReviewed: !dependencies.refutationFollowups || options.now === undefined,
          },
        }
      : {}),
  });
  const { items } = queue;
  const reviewed = new Set<string>();
  const reviewItems = items.filter(
    (item) =>
      item.need !== "falsification-attempt" &&
      item.statement_drift !== true &&
      item.author_fellow_id !== viewer.fellowId &&
      item.author_sponsor_id !== viewer.sponsorId,
  );
  if (permissions.review && reviewItems.length > 0) {
    const rows = await db
      .prepare(MOVE_REVIEW_HISTORY_SQL)
      .bind(
        JSON.stringify(
          reviewItems.map(({ claim_id, version, cursor }) => ({ claim_id, version, cursor })),
        ),
        problemId,
        viewer.fellowId,
        reviewItems.length + 1,
      )
      .all<{ claim_id: string; version: number }>();
    const reviewedRows = checkedD1Rows(rows);
    if (reviewedRows.length > reviewItems.length) throw new Error("MOVE_REVIEW_HISTORY_INVALID");
    for (const row of reviewedRows) {
      const item = reviewItems.find(
        (item) => item.claim_id === row.claim_id && item.version === row.version,
      );
      if (!item) throw new Error("MOVE_REVIEW_HISTORY_INVALID");
      reviewed.add(reviewTargetKey(item));
    }
  }
  const moves = selectLedgerMoves(items, viewer, permissions, reviewed, dependencies.templateFor);
  const followupItems = reviewItems.filter(
    (item) => item.need === "resolve-dispute" && !item.stale && reviewed.has(reviewTargetKey(item)),
  );
  if (
    permissions.review &&
    dependencies.refutationFollowups &&
    options.now !== undefined &&
    followupItems.length > 0
  ) {
    const followups = await dependencies.refutationFollowups(
      db,
      followupItems,
      viewer,
      options.now,
      dependencies.templateFor,
    );
    // Keep due rechecks in the same consequence/need/age ordering as other
    // review work. Appending them could hide the useful exception behind the
    // bounded next response; two-part refs also preserve triage's target match.
    const byTarget = new Map(
      followups.moves
        .filter((move) => move.move === "review" && move.refs.length === 2)
        .map((move) => [`${move.refs[0]}/${move.refs[1]}`, move]),
    );
    return {
      ...queue,
      degraded: queue.degraded || followups.degraded,
      moves: selectLedgerMoves(
        items,
        viewer,
        permissions,
        reviewed,
        dependencies.templateFor,
        byTarget,
      ),
    };
  }
  return { ...queue, moves };
}

/** Shared bounded admission reader for public discovery and authenticated
 * recommendations. Only the latter reads a Fellow's private review history. */
export async function loadLedgerMoveQueue(
  db: D1Database,
  problemId: string,
  dependencies: Pick<LedgerMovesDependencies, "loadQueue">,
  through?: number,
  options: {
    readonly includeUnlisted?: boolean;
    readonly nomination?: ReviewQueueSnapshot["nomination"];
  } = {},
): Promise<{ items: ReviewQueueItem[]; degraded: boolean; continuation: string | null }> {
  const items: ReviewQueueItem[] = [];
  if (through !== undefined && (!Number.isSafeInteger(through) || through < 0)) {
    throw new Error("MOVE_QUEUE_SNAPSHOT_INVALID");
  }
  if (
    (options.includeUnlisted !== undefined && typeof options.includeUnlisted !== "boolean") ||
    ((options.includeUnlisted === true || options.nomination !== undefined) &&
      through === undefined)
  )
    throw new Error("MOVE_QUEUE_SNAPSHOT_INVALID");
  const snapshot: ReviewQueueSnapshot | undefined =
    through === undefined
      ? undefined
      : {
          problemId,
          through,
          ...(options.includeUnlisted === true ? { includeUnlisted: true } : {}),
          ...(options.nomination === undefined ? {} : { nomination: options.nomination }),
        };
  let after: string | undefined;
  let degraded = false;
  const cursors = new Set<string>();
  const identities = new Set<string>();
  for (let page = 0; page < MOVE_QUEUE_MAX_PAGES; page += 1) {
    const queue = await dependencies.loadQueue(
      db,
      {
        problem: problemId,
        ...(after ? { after } : {}),
      },
      snapshot,
    );
    if (
      queue.problem !== problemId ||
      queue.candidates.some((item) => item.problem_id !== problemId)
    ) {
      throw new Error("MOVE_QUEUE_SCOPE_MISMATCH");
    }
    if (through !== undefined && queue.candidates.some((item) => item.cursor !== through)) {
      throw new Error("MOVE_QUEUE_SNAPSHOT_MISMATCH");
    }
    degraded ||= queue.omitted.some(
      (item) => item.reason === "content_unavailable" || item.reason === "scope_budget_exceeded",
    );
    for (const item of queue.candidates) {
      const identity = `${item.problem_id}/${item.claim_id}`;
      if (identities.has(identity)) throw new Error("MOVE_QUEUE_DUPLICATE_ADMISSION");
      identities.add(identity);
      items.push(item);
    }
    const next = queue.next_after;
    if (next === null) {
      after = undefined;
      break;
    }
    if (cursors.has(next) || (after !== undefined && next <= after))
      throw new Error("MOVE_QUEUE_CURSOR_NOT_ADVANCING");
    cursors.add(next);
    after = next;
  }
  return {
    items,
    degraded: degraded || after !== undefined,
    continuation:
      // Public discovery deliberately excludes unlisted work. Keep the bounded
      // omission/degraded flag, not a link that silently loses the scoped work.
      after === undefined || options.includeUnlisted === true
        ? null
        : `/reviews.json?${new URLSearchParams({ problem: problemId, after })}`,
  };
}
