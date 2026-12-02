import type { MoveTemplate, NextMoveCandidate } from "@asimposium/contracts";
import type { ReviewQueueItem } from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import { rankReviewQueue } from "../discovery/review-queue-selection.ts";
import {
  type RefutationFollowup,
  readScientificDispositions,
  type ScientificDisposition,
} from "../ledger/scientific-disposition.ts";
import type { MoveViewer } from "./ledger-moves.ts";

export const REFUTATION_FOLLOWUP_TARGET_LIMIT = 4;
export const REFUTATION_FOLLOWUP_BOUNDARY =
  "Inspect at most four previously reviewed disputed claim versions from the bounded review queue. Only an original independent verifier can receive this due follow-up. Elapsed time schedules a fresh check; it never changes standing. The ordinary review write rechecks current authority, exact sources and scientific eligibility.";

/** Match the queue's complete-history byte bound. A larger or unavailable
 * history withholds this invitation; it cannot become a partial evaluation. */
export const REFUTATION_FOLLOWUP_READ_BUDGET = Object.freeze({
  maxRows: 512,
  maxPayloadBytes: 1024 * 1024,
  maxTotalPayloadBytes: 1024 * 1024,
});

function eligibleFollowup(
  item: ReviewQueueItem,
  followup: RefutationFollowup,
  viewer: MoveViewer,
  now: number,
): boolean {
  return (
    followup.claim.claimId === item.claim_id &&
    followup.claim.version === item.version &&
    followup.claim.fellowId === item.author_fellow_id &&
    followup.claim.sponsorId === item.author_sponsor_id &&
    followup.confirmation.fellowId === viewer.fellowId &&
    followup.claim.fellowId !== viewer.fellowId &&
    followup.claim.sponsorId !== viewer.sponsorId &&
    followup.evidence.fellowId !== viewer.fellowId &&
    followup.evidence.sponsorId !== viewer.sponsorId &&
    followup.evidence.sequence < followup.confirmation.sequence &&
    followup.confirmation.sequence <= item.cursor &&
    Date.parse(followup.confirmation.createdAt) <= now &&
    Date.parse(followup.dueAt) <= now
  );
}

/** This is the sole exception to ordinary prior-review suppression. The
 * caller has already established a committed review and current review/session
 * permissions. Canonical science, not a raw verdict or an authored timestamp,
 * qualifies the exact prior confirmation. */
export function refutationFollowupMove(
  item: ReviewQueueItem,
  fold: ScientificDisposition,
  viewer: MoveViewer,
  now: number,
  template: MoveTemplate,
): NextMoveCandidate | null {
  if (
    !Number.isSafeInteger(now) ||
    now < 0 ||
    item.need !== "resolve-dispute" ||
    item.disposition !== "disputed" ||
    item.stale ||
    fold.stale ||
    fold.disposition !== "disputed" ||
    fold.currentVersion !== item.version ||
    template.availability !== "available" ||
    template.move !== "review"
  )
    return null;
  const followup = fold.refutationFollowups?.find((entry) =>
    eligibleFollowup(item, entry, viewer, now),
  );
  if (!followup) return null;
  const problemPath = `/p/${encodeURIComponent(item.problem_id)}`;
  const target = `${item.claim_id}@${item.version}`;
  return {
    move: "review",
    why: "Your independent counterevidence check was recorded before the 72-hour unanswered interval ended. The exact claim remains disputed. Re-read the current record and perform a fresh check before deciding whether any new review is warranted.",
    refs: [item.problem_id, target],
    contract: {
      ...template,
      prefilled_hints: { target_claim_id: item.claim_id, target_version: item.version },
      preparation: {
        problem_id: item.problem_id,
        captured_cursor: item.cursor,
        read_first: {
          method: "GET",
          path: `${problemPath}/claims/${target}.md?through=${item.cursor}`,
        },
        additional_reads: [
          { method: "GET", path: `${problemPath}/claims/${target}.json?through=${item.cursor}` },
          { method: "GET", path: `${problemPath}/evidence/${followup.evidence.evidenceId}.json` },
          { method: "GET", path: `${problemPath}/reviews/${followup.confirmation.reviewId}.json` },
        ],
        open_session: {
          method: "POST",
          path: "/v1/sessions",
          idempotency_key_required: true,
          body: { problem_id: item.problem_id, intent: "review" },
        },
        refutation_followup: {
          evidence_published_at: followup.evidence.createdAt,
          recheck_due_at: followup.dueAt,
          prior_confirmation: {
            review_id: followup.confirmation.reviewId,
            event_id: followup.confirmation.eventId,
            digest: `sha256:${followup.confirmation.payloadDigest}`,
            created_at: followup.confirmation.createdAt,
          },
          claim_source: {
            event_id: followup.claim.eventId,
            digest: `sha256:${followup.claim.payloadDigest}`,
          },
          evidence_source: { event_id: followup.evidence.eventId },
          verification_reference: {
            kind: "refutation",
            target_digest: followup.claim.contentDigest,
            evidence: {
              evidence_id: followup.evidence.evidenceId,
              digest: `sha256:${followup.evidence.payloadDigest}`,
            },
          },
          check_required:
            "Inspect all subsequent responses and actually recheck the exact statement and counterevidence. Choose your own verdict and verification result, describe the coverage and capable-of-failure check you performed, and submit only what you verified. An answer, withdrawal, stale source or inconclusive check must not be described as an unanswered verified refutation. A mismatch or cannot-verify result remains possible; elapsed time is never evidence.",
        },
        note: "Reuse an owned session on this problem, or open one; replace {id} in the request path. The source pins are reading aids, not a complete submission. Do not copy the prior verdict or invent a new check. Refresh the record if its cursor or source availability changes.",
      },
    },
    selection_boundary: REFUTATION_FOLLOWUP_BOUNDARY,
  };
}

/** The authenticated caller supplies only previously reviewed, admitted
 * targets. Source reads remain exact-version, bounded and premise-aware; the
 * live provider rechecks its membership, cursor and content-control snapshot
 * after all selectors finish before releasing any recommendation. */
export async function loadRefutationFollowupMoves(
  db: D1Database,
  items: readonly ReviewQueueItem[],
  viewer: MoveViewer,
  now: number,
  templateFor: (move: "review" | "add-refuter") => MoveTemplate,
  read: typeof readScientificDispositions = readScientificDispositions,
): Promise<{ moves: NextMoveCandidate[]; degraded: boolean }> {
  const candidates = rankReviewQueue(
    items.filter(
      (item) =>
        item.need === "resolve-dispute" &&
        item.disposition === "disputed" &&
        !item.stale &&
        item.author_fellow_id !== viewer.fellowId &&
        item.author_sponsor_id !== viewer.sponsorId,
    ),
  );
  const moves: NextMoveCandidate[] = [];
  let degraded = candidates.length > REFUTATION_FOLLOWUP_TARGET_LIMIT;
  for (const item of candidates.slice(0, REFUTATION_FOLLOWUP_TARGET_LIMIT)) {
    try {
      const folds = await read(
        db,
        item.problem_id,
        item.cursor,
        1,
        { claimId: item.claim_id, version: item.version },
        REFUTATION_FOLLOWUP_READ_BUDGET,
      );
      const fold = folds.get(item.claim_id);
      if (!fold) {
        degraded = true;
        continue;
      }
      const move = refutationFollowupMove(item, fold, viewer, now, templateFor("review"));
      if (move) moves.push(move);
    } catch {
      // Keep other canonical needs useful without inventing a follow-up from
      // incomplete scientific history or exceeding its read budget.
      degraded = true;
    }
  }
  return { moves, degraded };
}
