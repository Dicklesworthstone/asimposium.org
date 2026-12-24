/**
 * The claim-disposition read (W5.4's read side): a claim's current disposition
 * is COMPUTED by folding its ledger events through the state machine — never a
 * stored field (Rule A4/P4: dispositions move only via the machine). This is
 * the fold: read the events in order, apply each through the evaluator, and the
 * result is the claim's honest standing.
 */

import {
  type ClaimDisposition,
  type ClaimEvent,
  type ClaimTransitionContext,
  EMPTY_CLAIM_CONTEXT,
  evaluateClaimTransition,
  hasStatementDefect,
  type VerifiedReview,
} from "./dispositions.ts";
import { ScientificInputError } from "./scientific-checks.ts";

/**
 * Fold a claim's events (in ledger order) into its current disposition. A claim
 * starts at draft; promote moves it to open; each subsequent event routes it.
 * Events that the evaluator refuses (an illegal transition) are skipped — the
 * log is the truth, and a refused transition is simply not a move.
 */
export function computeClaimDisposition(
  events: readonly ClaimEvent[],
  contextFor: (event: ClaimEvent) => ClaimTransitionContext = () => EMPTY_CLAIM_CONTEXT,
): ClaimDisposition {
  let current: ClaimDisposition = "draft";
  for (const event of events) {
    const result = evaluateClaimTransition(current, event, contextFor(event));
    if (result.allowed) current = result.next;
  }
  return current;
}

export type VersionedClaimTimelineEvent =
  | {
      readonly kind: "claim-created";
      readonly sequence: number;
      readonly version: number;
      readonly targetClaimId?: string;
    }
  | {
      readonly kind: "claim-revised";
      readonly sequence: number;
      readonly version: number;
      readonly targetClaimId?: string;
    }
  | {
      readonly kind: "claim-retracted";
      readonly sequence: number;
      readonly targetVersion: number;
      readonly retractionId: string;
      /** Bare targets retire the identity; version pins retire only that statement. */
      readonly wholeIdentity?: boolean;
    }
  | {
      readonly kind: "claim-reduced";
      readonly sequence: number;
      readonly targetVersion: number;
      readonly targetClaimId: string;
    }
  | {
      readonly kind: "author-concession";
      readonly sequence: number;
      readonly targetVersion: number;
    }
  | {
      readonly kind: "review-created";
      readonly sequence: number;
      readonly targetVersion: number;
      readonly carriesWeight: boolean;
      readonly verdict: string;
      readonly rubric?: readonly string[];
      readonly review: Omit<VerifiedReview, "finding">;
      /** Supplied only after resolving an independent verification record. */
      readonly artifactEvidenceId?: string;
      /** Derived from a checked counterevidence record and immutable server
       * event timestamps, never a request-supplied duration or status. */
      readonly confirmedRefutation?: {
        readonly evidenceId: string;
        readonly unansweredHours: number;
      };
      /** Exact counterevidence independently found mismatched by a retained,
       * weighted verification. This review gives no positive support credit. */
      readonly resolvedRefutationEvidenceId?: string;
      /** Only explicitly named, independently answered reviews of that witness. */
      readonly resolvedRefutationReviewIds?: readonly string[];
    }
  | {
      readonly kind: "refuting-evidence";
      readonly sequence: number;
      readonly targetVersion: number;
      readonly evidenceId: string;
      readonly confirmedByIndependentReview?: boolean;
      readonly unansweredHours?: number;
    }
  | {
      readonly kind: "falsification-attempt";
      readonly sequence: number;
      readonly targetVersion: number;
      readonly attemptId: string;
      readonly checkFingerprint?: string;
      readonly attemptedFalsifier: string;
      readonly capableOfFailure: string;
      readonly result: string;
      readonly evidenceReferences?: readonly string[];
      readonly qualifyingArtifactId?: string;
    }
  | {
      readonly kind: "certified-artifact";
      readonly sequence: number;
      readonly targetVersion: number;
      readonly evidenceId: string;
    };

export interface CurrentClaimDispositionFold {
  readonly disposition: ClaimDisposition;
  readonly currentVersion: number | null;
  readonly context: ClaimTransitionContext;
  /** Current-version adverse reviews explicitly discharged by checked rebuttals. */
  readonly resolvedReviewIds?: readonly string[];
  readonly lastTransition: {
    readonly sequence: number;
    readonly from: ClaimDisposition;
    readonly to: ClaimDisposition;
    readonly cause: Exclude<VersionedClaimTimelineEvent["kind"], "certified-artifact">;
    /** Attached only after the scientific reader verifies the public source. */
    readonly eventId?: string;
  } | null;
}

function reviewFinding(
  verdict: string,
  rubric?: readonly string[],
): VerifiedReview["finding"] | null {
  if (hasStatementDefect(rubric)) {
    return "statement-defect";
  }
  if (verdict === "confirm" || verdict === "reproduces") return "support";
  if (verdict === "refute" || verdict === "fails-to-reproduce") return "dispute";
  // inform, bounds, and cannot-verify are useful review records, but none says
  // either that the exact statement is supported or that it is malformed.
  return null;
}

/**
 * Fold the actual version-pinned ledger timeline for one claim head.
 *
 * The generic state-machine fold above intentionally knows nothing about
 * storage sequence or claim versions. Pack consumers do: a review of @1 must
 * never move @2, a review committed after a revision must stay in its real
 * chronological position, and an assertion-only review moves nothing. This
 * adapter enforces those facts before handing typed events to the machine.
 */
export function computeCurrentClaimDisposition(
  timeline: readonly VersionedClaimTimelineEvent[],
): CurrentClaimDispositionFold {
  const ordered = [...timeline].sort((left, right) => left.sequence - right.sequence);
  let priorSequence = 0;
  let currentVersion: number | null = null;
  let identityWithdrawn = false;
  let disposition: ClaimDisposition = "draft";
  let activeSource: VersionedClaimTimelineEvent | undefined;
  let lastTransition: CurrentClaimDispositionFold["lastTransition"] = null;
  let recordedRefutationAttempts = 0;
  let verifiedReviews: VerifiedReview[] = [];
  let hasCertifiedArtifact = false;
  const qualifyingArtifacts = new Set<string>();
  const seenAttemptIds = new Set<string>();
  const unresolvedEvidence = new Set<string>();
  const unresolvedReviews = new Set<string>();
  const recordedReviewObjections = new Set<string>();
  const resolvedReviews = new Set<string>();
  let reductionTarget: string | undefined;

  const context = (): ClaimTransitionContext => ({
    recorded_refutation_attempts: recordedRefutationAttempts,
    verified_reviews: verifiedReviews,
    has_certified_artifact: hasCertifiedArtifact,
  });
  const recordDisposition = (next: ClaimDisposition, reestablish = false): void => {
    if (
      activeSource &&
      activeSource.kind !== "certified-artifact" &&
      (next !== disposition || reestablish)
    ) {
      lastTransition = {
        sequence: activeSource.sequence,
        from: disposition,
        to: next,
        cause: activeSource.kind,
      };
    }
    disposition = next;
  };
  const apply = (event: ClaimEvent): void => {
    const result = evaluateClaimTransition(disposition, event, context());
    if (result.allowed) recordDisposition(result.next, event.kind === "new-version");
  };
  // Transitions mutate this closed-over state; read its declared full type
  // rather than TypeScript's narrower view of direct assignments in the loop.
  const currentDisposition = (): ClaimDisposition => disposition;
  const applySupport = (review: VerifiedReview): void => {
    apply({ kind: "review-verified", review });
    // A ledger cut can satisfy both gates at once. Evaluate to the fixed point
    // without requiring an extra review publication just to trigger a reader.
    if (disposition === "corroborated") apply({ kind: "review-verified", review });
  };

  for (const event of ordered) {
    if (
      !Number.isSafeInteger(event.sequence) ||
      event.sequence <= priorSequence ||
      ("version" in event && (!Number.isSafeInteger(event.version) || event.version < 1)) ||
      ("targetVersion" in event &&
        (!Number.isSafeInteger(event.targetVersion) || event.targetVersion < 1))
    ) {
      throw new ScientificInputError("The claim's history is not a strict sequence.");
    }
    priorSequence = event.sequence;
    activeSource = event;

    if (event.kind === "claim-created") {
      if (currentVersion !== null || event.version !== 1) {
        throw new ScientificInputError("The claim's first version is missing or not version 1.");
      }
      currentVersion = 1;
      recordedRefutationAttempts = 0;
      verifiedReviews = [];
      hasCertifiedArtifact = false;
      qualifyingArtifacts.clear();
      seenAttemptIds.clear();
      unresolvedEvidence.clear();
      unresolvedReviews.clear();
      recordedReviewObjections.clear();
      resolvedReviews.clear();
      reductionTarget = event.targetClaimId;
      apply({ kind: "promote" });
      if (event.targetClaimId) {
        apply({ kind: "reduced-to", target_claim_id: event.targetClaimId });
      }
      continue;
    }
    if (event.kind === "claim-revised") {
      if (currentVersion === null || event.version !== currentVersion + 1) {
        throw new ScientificInputError("The claim's history skips a version.");
      }
      // Refutation settles an exact statement, not every future version of
      // the identity. P9 gives a genuinely new statement fresh standing.
      // Whole-claim withdrawal remains terminal until an explicit repair.
      const priorDisposition = currentDisposition();
      lastTransition = null;
      if (identityWithdrawn) recordDisposition("withdrawn", true);
      else if (priorDisposition === "refuted" || priorDisposition === "withdrawn")
        recordDisposition("open", true);
      else apply({ kind: "new-version", new_version: event.version });
      if (event.targetClaimId) {
        apply({ kind: "reduced-to", target_claim_id: event.targetClaimId });
      }
      currentVersion = event.version;
      recordedRefutationAttempts = 0;
      verifiedReviews = [];
      hasCertifiedArtifact = false;
      qualifyingArtifacts.clear();
      seenAttemptIds.clear();
      unresolvedEvidence.clear();
      unresolvedReviews.clear();
      recordedReviewObjections.clear();
      resolvedReviews.clear();
      reductionTarget = event.targetClaimId;
      continue;
    }
    if (currentVersion === null || event.targetVersion !== currentVersion) {
      // Old/future pins remain visible on their own timelines but never move
      // the current head merely because the identity later revised.
      continue;
    }
    if (event.kind === "claim-retracted") {
      if (event.wholeIdentity !== false) identityWithdrawn = true;
      apply({ kind: "author-withdrawal" });
      continue;
    }
    if (event.kind === "claim-reduced") {
      apply({ kind: "reduced-to", target_claim_id: event.targetClaimId });
      if (currentDisposition() === "reduced-to") reductionTarget = event.targetClaimId;
      continue;
    }
    if (event.kind === "author-concession") {
      apply({ kind: "author-concession" });
      continue;
    }
    if (event.kind === "certified-artifact") {
      qualifyingArtifacts.add(event.evidenceId);
      continue;
    }
    if (event.kind === "falsification-attempt") {
      if (event.qualifyingArtifactId) qualifyingArtifacts.add(event.qualifyingArtifactId);
      if (
        event.attemptedFalsifier.trim().length === 0 ||
        event.capableOfFailure.trim().length === 0
      ) {
        // Empty checks cannot advance standing
        continue;
      }
      if (event.result !== "survived" || !event.evidenceReferences?.length) {
        // Only a grounded surviving check reaches this event. A fired or
        // unspecified outcome is not an unsuccessful falsification.
        continue;
      }
      const checkIdentity = event.checkFingerprint ?? event.attemptId;
      if (seenAttemptIds.has(checkIdentity)) {
        // Duplicate checks cannot advance standing
        continue;
      }
      seenAttemptIds.add(checkIdentity);
      apply({ kind: "refutation-attempt-recorded", attempt_id: event.attemptId });
      recordedRefutationAttempts += 1;
      // A check can arrive after a review. Re-evaluate the existing support
      // against the newly available ledger fact; do not invent another review.
      const priorSupport = verifiedReviews.at(-1);
      if (priorSupport) applySupport(priorSupport);
      continue;
    }
    if (event.kind === "refuting-evidence") {
      unresolvedEvidence.add(event.evidenceId);
      apply({
        kind: "evidence-refuted",
        evidence_id: event.evidenceId,
        confirmed_by_independent_review: event.confirmedByIndependentReview ?? false,
        unanswered_hours: event.unansweredHours ?? 0,
      });
      recordedRefutationAttempts += 1;
      continue;
    }
    if (event.kind === "review-created") {
      const finding = reviewFinding(event.verdict, event.rubric);
      if (event.resolvedRefutationEvidenceId !== undefined) {
        if (
          finding !== "dispute" &&
          finding !== "statement-defect" &&
          event.carriesWeight &&
          event.review.tier !== "T0" &&
          ["open", "disputed", "corroborated", "strongly-supported", "reduced-to"].includes(
            currentDisposition(),
          )
        ) {
          // A failed counterexample is neither a surviving falsification check
          // nor a substitute for any independent review of the claim itself.
          let removed = unresolvedEvidence.delete(event.resolvedRefutationEvidenceId) ? 1 : 0;
          for (const reviewId of event.resolvedRefutationReviewIds ?? []) {
            if (!recordedReviewObjections.delete(reviewId)) continue;
            resolvedReviews.add(reviewId);
            if (unresolvedReviews.delete(reviewId)) removed++;
          }
          recordedRefutationAttempts = Math.max(0, recordedRefutationAttempts - removed);
          if (removed > 0 && currentDisposition() === "disputed")
            apply({
              kind: "refutation-resolved",
              evidence_id: event.resolvedRefutationEvidenceId,
              remaining_evidence_objections: unresolvedEvidence.size,
              remaining_review_objections: unresolvedReviews.size,
            });
          if (currentDisposition() === "open") {
            if (reductionTarget) apply({ kind: "reduced-to", target_claim_id: reductionTarget });
            else {
              const support = verifiedReviews.at(-1);
              if (support) applySupport(support);
            }
          }
        }
        continue;
      }
      if (finding === "dispute") recordedReviewObjections.add(event.review.review_id);
      if (!event.carriesWeight) continue;
      if (finding === null) continue;
      if (
        finding === "support" &&
        event.artifactEvidenceId !== undefined &&
        qualifyingArtifacts.has(event.artifactEvidenceId) &&
        (event.review.tier === "T1" || event.review.tier === "T2" || event.review.tier === "T3")
      ) {
        hasCertifiedArtifact = true;
      }
      const review: VerifiedReview = { ...event.review, finding };
      if (finding === "dispute") unresolvedReviews.add(review.review_id);
      if (finding === "support") applySupport(review);
      else apply({ kind: "review-verified", review });
      if (finding === "dispute" && event.confirmedRefutation) {
        apply({
          kind: "evidence-refuted",
          evidence_id: event.confirmedRefutation.evidenceId,
          confirmed_by_independent_review: true,
          unanswered_hours: event.confirmedRefutation.unansweredHours,
        });
      }
      if (finding === "support") verifiedReviews = [...verifiedReviews, review];
      if (finding === "dispute") recordedRefutationAttempts += 1;
    }
  }

  return {
    disposition,
    currentVersion,
    context: context(),
    lastTransition,
    ...(resolvedReviews.size > 0 ? { resolvedReviewIds: [...resolvedReviews] } : {}),
  };
}
