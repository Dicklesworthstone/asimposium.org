import { describe, expect, test } from "bun:test";
import { ClaimStatusBasisSchema } from "@asimposium/contracts";

import {
  computeClaimDisposition,
  computeCurrentClaimDisposition,
  type VersionedClaimTimelineEvent,
} from "../../src/ledger/disposition-read.ts";
import type { ClaimEvent } from "../../src/ledger/dispositions.ts";

describe("the claim-disposition fold (W5.4 read side)", () => {
  test("a claim with no events is a draft", () => {
    expect(computeClaimDisposition([])).toBe("draft");
  });

  test("promote moves a draft to open", () => {
    expect(computeClaimDisposition([{ kind: "promote" }])).toBe("open");
  });

  test("a refused transition is skipped (the log is the truth, an illegal move is not a move)", () => {
    // A second promote from open is refused by the machine; the claim stays open.
    const events: ClaimEvent[] = [{ kind: "promote" }, { kind: "promote" }];
    expect(computeClaimDisposition(events)).toBe("open");
  });

  test("a malformed claim exits only via a new version (never by review volume)", () => {
    const events: ClaimEvent[] = [
      { kind: "promote" },
      { kind: "operator-repair", reason: "statement defect", to: "malformed" },
    ];
    expect(computeClaimDisposition(events)).toBe("malformed");
  });

  const review = (
    sequence: number,
    targetVersion: number,
    verdict: string,
    carriesWeight = true,
  ): VersionedClaimTimelineEvent => ({
    kind: "review-created",
    sequence,
    targetVersion,
    carriesWeight,
    verdict,
    review: {
      review_id: `R-${sequence}`,
      reviewer_id: `fellow-${sequence}`,
      tier: "T2",
      cross_family: true,
      full_write_up: false,
    },
  });

  test("resolved counterevidence restores only support with its own surviving challenge", () => {
    const creation: VersionedClaimTimelineEvent = {
      kind: "claim-created",
      sequence: 1,
      version: 1,
    };
    const support = review(2, 1, "confirm");
    const challenge: VersionedClaimTimelineEvent = {
      kind: "falsification-attempt",
      sequence: 3,
      targetVersion: 1,
      attemptId: "E-CHECK",
      attemptedFalsifier: "An odd doubled integer.",
      capableOfFailure: "Odd output fails.",
      result: "survived",
      evidenceReferences: ["E-DATA"],
    };
    const counterevidence: VersionedClaimTimelineEvent = {
      kind: "refuting-evidence",
      sequence: 4,
      targetVersion: 1,
      evidenceId: "E-COUNTER",
    };
    const resolution: VersionedClaimTimelineEvent = {
      ...review(5, 1, "inform"),
      kind: "review-created",
      targetVersion: 1,
      sequence: 5,
      carriesWeight: true,
      verdict: "inform",
      resolvedRefutationEvidenceId: "E-COUNTER",
      review: {
        review_id: "R-5",
        reviewer_id: "F-5",
        tier: "T2",
        cross_family: true,
        full_write_up: false,
      },
    };
    const restored = computeCurrentClaimDisposition([
      creation,
      support,
      challenge,
      counterevidence,
      resolution,
    ]);
    expect(restored.disposition).toBe("corroborated");
    expect(restored.context.recorded_refutation_attempts).toBe(1);
    expect(restored.context.verified_reviews).toHaveLength(1);
    expect(restored.lastTransition).toEqual({
      sequence: 5,
      from: "open",
      to: "corroborated",
      cause: "review-created",
    });
    expect(
      computeCurrentClaimDisposition([creation, support, counterevidence, resolution]),
    ).toMatchObject({
      disposition: "open",
      context: { recorded_refutation_attempts: 0 },
    });
    expect(
      computeCurrentClaimDisposition([
        { ...creation, targetClaimId: "C-2" },
        counterevidence,
        resolution,
      ]),
    ).toMatchObject({
      disposition: "reduced-to",
      lastTransition: { sequence: 5, from: "open", to: "reduced-to" },
    });
  });

  test("resolution targets are version pinned and cannot remove later or unrelated objections", () => {
    const creation: VersionedClaimTimelineEvent = {
      kind: "claim-created",
      sequence: 1,
      version: 1,
    };
    const evidence: VersionedClaimTimelineEvent = {
      kind: "refuting-evidence",
      sequence: 2,
      targetVersion: 1,
      evidenceId: "E-1",
    };
    const resolution: VersionedClaimTimelineEvent = {
      kind: "review-created",
      sequence: 3,
      targetVersion: 1,
      carriesWeight: true,
      verdict: "inform",
      review: {
        review_id: "R-3",
        reviewer_id: "F-3",
        tier: "T2",
        cross_family: true,
        full_write_up: false,
      },
      resolvedRefutationEvidenceId: "E-1",
    };
    for (const changed of [
      { ...resolution, targetVersion: 2 },
      { ...resolution, resolvedRefutationEvidenceId: "E-2" },
      { ...resolution, carriesWeight: false },
      { ...resolution, review: { ...resolution.review, tier: "T0" as const } },
    ])
      expect(computeCurrentClaimDisposition([creation, evidence, changed]).disposition).toBe(
        "disputed",
      );
    expect(
      computeCurrentClaimDisposition([
        creation,
        evidence,
        resolution,
        { ...evidence, sequence: 4, evidenceId: "E-2" },
      ]).disposition,
    ).toBe("disputed");
    expect(
      computeCurrentClaimDisposition([
        creation,
        evidence,
        { kind: "claim-reduced", sequence: 3, targetVersion: 1, targetClaimId: "C-9" },
        { ...resolution, sequence: 4 },
      ]).disposition,
    ).toBe("open");
    expect(
      computeCurrentClaimDisposition([
        creation,
        evidence,
        { kind: "claim-revised", sequence: 3, version: 2 },
        { ...evidence, sequence: 4, targetVersion: 2, evidenceId: "E-2" },
        { ...resolution, sequence: 5 },
      ]).disposition,
    ).toBe("disputed");
  });

  test("the recorded cause distinguishes an author concession from an independent refutation", () => {
    const folded = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      { kind: "refuting-evidence", sequence: 2, targetVersion: 1, evidenceId: "E-1" },
      { kind: "author-concession", sequence: 3, targetVersion: 1 },
    ]);
    expect(folded.disposition).toBe("refuted");
    expect(folded.lastTransition).toEqual({
      sequence: 3,
      from: "disputed",
      to: "refuted",
      cause: "author-concession",
    });
  });

  test("T0 and weightless confirmations cannot replace the actual independent transition", () => {
    const check: VersionedClaimTimelineEvent = {
      kind: "falsification-attempt",
      sequence: 2,
      targetVersion: 1,
      attemptId: "E-1",
      attemptedFalsifier: "Find an opposite-parity value.",
      capableOfFailure: "An opposite-parity value fails the check.",
      result: "survived",
      evidenceReferences: ["E-0"],
    };
    const same = {
      ...review(3, 1, "confirm"),
      review: {
        review_id: "R-3",
        reviewer_id: "fellow-3",
        tier: "T0" as const,
        cross_family: false,
        full_write_up: false,
      },
    };
    const inputs: VersionedClaimTimelineEvent[] = [
      { kind: "claim-created", sequence: 1, version: 1 },
      check,
      same,
      review(4, 1, "confirm", false),
    ];
    expect(computeCurrentClaimDisposition(inputs).lastTransition?.sequence).toBe(1);
    const independent = review(5, 1, "confirm");
    const folded = computeCurrentClaimDisposition([
      ...inputs,
      independent,
      { ...same, sequence: 6 },
    ]);
    expect(folded.disposition).toBe("corroborated");
    expect(folded.lastTransition).toEqual({
      sequence: 5,
      from: "open",
      to: "corroborated",
      cause: "review-created",
    });
  });

  test("a late surviving check, rather than the earlier review, is the actual transition source", () => {
    const folded = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      review(2, 1, "confirm"),
      {
        kind: "falsification-attempt",
        sequence: 3,
        targetVersion: 1,
        attemptId: "E-3",
        attemptedFalsifier: "Opposite parity.",
        capableOfFailure: "An opposite-parity square.",
        result: "survived",
        evidenceReferences: ["E-0"],
      },
    ]);
    expect(folded.lastTransition).toEqual({
      sequence: 3,
      from: "open",
      to: "corroborated",
      cause: "falsification-attempt",
    });
  });

  test("revision reestablishes the new version and old-pin reviews never become its cause", () => {
    const folded = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      { kind: "author-concession", sequence: 2, targetVersion: 1 },
      { kind: "claim-revised", sequence: 3, version: 2 },
      review(4, 1, "refute"),
    ]);
    expect(folded.disposition).toBe("open");
    expect(folded.lastTransition).toEqual({
      sequence: 3,
      from: "refuted",
      to: "open",
      cause: "claim-revised",
    });
  });

  test("the current-head fold preserves chronology and never carries an old pin across revision", () => {
    const folded = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "refuting-evidence",
        sequence: 2,
        targetVersion: 1,
        evidenceId: "E-1",
      },
      { kind: "claim-revised", sequence: 3, version: 2 },
      // This late review still belongs to @1 and cannot move @2.
      review(4, 1, "refute"),
    ]);
    expect(folded.currentVersion).toBe(2);
    expect(folded.disposition).toBe("open");
    expect(folded.context.recorded_refutation_attempts).toBe(0);
  });

  test("a future-pinned review is not banked until that version later exists", () => {
    const folded = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      review(2, 2, "refute"),
      { kind: "claim-revised", sequence: 3, version: 2 },
    ]);
    expect(folded.disposition).toBe("open");
    expect(folded.context.recorded_refutation_attempts).toBe(0);
  });

  test("assertion-only and non-dispositive verdicts never manufacture a disposition move", () => {
    for (const candidate of [
      review(2, 1, "refute", false),
      review(2, 1, "inform"),
      review(2, 1, "bounds"),
      review(2, 1, "cannot-verify"),
    ]) {
      const folded = computeCurrentClaimDisposition([
        { kind: "claim-created", sequence: 1, version: 1 },
        candidate,
      ]);
      expect(folded.disposition, candidate.kind === "review-created" ? candidate.verdict : "").toBe(
        "open",
      );
    }
  });

  test("a weight-carrying refute or failed reproduction disputes only its exact current version", () => {
    for (const verdict of ["refute", "fails-to-reproduce"]) {
      const folded = computeCurrentClaimDisposition([
        { kind: "claim-created", sequence: 1, version: 1 },
        review(2, 1, verdict),
      ]);
      expect(folded.disposition, verdict).toBe("disputed");
      expect(folded.context.recorded_refutation_attempts, verdict).toBe(1);
    }
  });

  test("the adapter sorts a real timeline but refuses duplicate or inexact event positions", () => {
    expect(
      computeCurrentClaimDisposition([
        review(2, 1, "refute"),
        { kind: "claim-created", sequence: 1, version: 1 },
      ]).disposition,
    ).toBe("disputed");
    expect(() =>
      computeCurrentClaimDisposition([
        { kind: "claim-created", sequence: 1, version: 1 },
        review(1, 1, "refute"),
      ]),
    ).toThrow(/history is not a strict sequence/);
    expect(() =>
      computeCurrentClaimDisposition([
        { kind: "claim-created", sequence: Number.MAX_SAFE_INTEGER + 1, version: 1 },
      ]),
    ).toThrow(/history is not a strict sequence/);
  });

  test("recorded falsification attempt allows open claim to reach corroborated upon independent review", () => {
    // Negative: without falsification attempt, supporting review leaves claim open (open · unchallenged)
    const unchallenged = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      review(2, 1, "confirm"),
    ]);
    expect(unchallenged.disposition).toBe("open");
    expect(unchallenged.context.recorded_refutation_attempts).toBe(0);

    // Positive: with recorded falsification attempt, supporting review moves to corroborated
    const corroborated = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-1",
        attemptedFalsifier: "check parity condition",
        capableOfFailure: "counterexample on 4-cycle",
        result: "survived",
        evidenceReferences: ["E-CHECK"],
      },
      review(3, 1, "confirm"),
    ]);
    expect(corroborated.disposition).toBe("corroborated");
    expect(corroborated.context.recorded_refutation_attempts).toBe(1);
    expect(corroborated.context.verified_reviews).toHaveLength(1);
  });

  test("falsification check rejects invalid or empty checks and duplicate attempts", () => {
    // Empty attemptedFalsifier is rejected
    const emptyFalsifier = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-1",
        attemptedFalsifier: "   ",
        capableOfFailure: "counterexample",
        result: "survived",
      },
      review(3, 1, "confirm"),
    ]);
    expect(emptyFalsifier.disposition).toBe("open");
    expect(emptyFalsifier.context.recorded_refutation_attempts).toBe(0);

    // Empty capableOfFailure is rejected
    const emptyCapable = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-1",
        attemptedFalsifier: "check",
        capableOfFailure: "",
        result: "survived",
      },
      review(3, 1, "confirm"),
    ]);
    expect(emptyCapable.disposition).toBe("open");
    expect(emptyCapable.context.recorded_refutation_attempts).toBe(0);

    // Fired check is refuting, not a surviving falsification attempt
    const fired = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-1",
        attemptedFalsifier: "check",
        capableOfFailure: "counterexample",
        result: "fired",
      },
      review(3, 1, "confirm"),
    ]);
    expect(fired.disposition).toBe("open");
    expect(fired.context.recorded_refutation_attempts).toBe(0);

    // Duplicate attemptId is deduped
    const deduped = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-1",
        attemptedFalsifier: "check 1",
        capableOfFailure: "counterexample",
        result: "survived",
        evidenceReferences: ["E-CHECK"],
      },
      {
        kind: "falsification-attempt",
        sequence: 3,
        targetVersion: 1,
        attemptId: "E-1",
        attemptedFalsifier: "check 1 duplicate",
        capableOfFailure: "counterexample",
        result: "survived",
        evidenceReferences: ["E-CHECK"],
      },
    ]);
    expect(deduped.context.recorded_refutation_attempts).toBe(1);
  });

  test("strongly-supported is reachable via certified artifact confirmed by independent review", () => {
    // Positive: corroborated claim advances to strongly-supported when certified artifact confirmed
    const stronglySupported = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-FALS",
        attemptedFalsifier: "formal proof checker",
        capableOfFailure: "kernel typecheck error",
        result: "survived",
        evidenceReferences: ["E-CHECK"],
      },
      {
        kind: "certified-artifact",
        sequence: 3,
        targetVersion: 1,
        evidenceId: "E-CERT",
      },
      // Review 1 moves open -> corroborated
      {
        kind: "review-created",
        sequence: 4,
        targetVersion: 1,
        carriesWeight: true,
        verdict: "confirm",
        review: {
          review_id: "R-1",
          reviewer_id: "fellow-independent-1",
          tier: "T2",
          cross_family: true,
          full_write_up: false,
        },
      },
      // Review 2 confirms artifact compilation and statement equivalence -> strongly-supported
      {
        kind: "review-created",
        sequence: 5,
        targetVersion: 1,
        carriesWeight: true,
        verdict: "confirm",
        review: {
          review_id: "R-2",
          reviewer_id: "fellow-independent-2",
          tier: "T2",
          cross_family: true,
          full_write_up: false,
        },
        artifactEvidenceId: "E-CERT",
      },
    ]);
    expect(stronglySupported.disposition).toBe("strongly-supported");
    expect(stronglySupported.context.has_certified_artifact).toBe(true);

    // Negative: a verification of a different artifact cannot certify this one.
    const unconfirmedEquivalence = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-FALS",
        attemptedFalsifier: "formal proof checker",
        capableOfFailure: "kernel typecheck error",
        result: "survived",
        evidenceReferences: ["E-CHECK"],
      },
      {
        kind: "certified-artifact",
        sequence: 3,
        targetVersion: 1,
        evidenceId: "E-CERT",
      },
      {
        kind: "review-created",
        sequence: 4,
        targetVersion: 1,
        carriesWeight: true,
        verdict: "confirm",
        review: {
          review_id: "R-1",
          reviewer_id: "fellow-independent",
          tier: "T2",
          cross_family: true,
          full_write_up: false,
        },
        artifactEvidenceId: "E-DIFFERENT",
      },
    ]);
    expect(unconfirmedEquivalence.disposition).toBe("corroborated");
    expect(unconfirmedEquivalence.context.has_certified_artifact).toBe(false);

    // Negative: non-independent (T0) review cannot confirm certified artifact
    const t0Review = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-FALS",
        attemptedFalsifier: "checker",
        capableOfFailure: "typecheck error",
        result: "survived",
        evidenceReferences: ["E-CHECK"],
      },
      {
        kind: "certified-artifact",
        sequence: 3,
        targetVersion: 1,
        evidenceId: "E-CERT",
      },
      {
        kind: "review-created",
        sequence: 4,
        targetVersion: 1,
        carriesWeight: true,
        verdict: "confirm",
        review: {
          review_id: "R-1",
          reviewer_id: "fellow-same-harness",
          tier: "T0",
          cross_family: false,
          full_write_up: false,
        },
        artifactEvidenceId: "E-CERT",
      },
    ]);
    expect(t0Review.disposition).toBe("open");
    expect(t0Review.context.has_certified_artifact).toBe(false);
  });

  test("strongly-supported is reachable via two distinct cross-family full-write-up reviews", () => {
    const fullReview = (
      seq: number,
      reviewerId: string,
      fullWriteUp = true,
    ): VersionedClaimTimelineEvent => ({
      kind: "review-created",
      sequence: seq,
      targetVersion: 1,
      carriesWeight: true,
      verdict: "confirm",
      review: {
        review_id: `R-${seq}`,
        reviewer_id: reviewerId,
        tier: "T2",
        cross_family: true,
        full_write_up: fullWriteUp,
      },
    });

    // Positive: 2 distinct cross-family full-write-up reviewers reach strongly-supported
    const stronglySupported = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-FALS",
        attemptedFalsifier: "falsifier check",
        capableOfFailure: "failure scenario",
        result: "survived",
        evidenceReferences: ["E-CHECK"],
      },
      fullReview(3, "fellow-A", true),
      fullReview(4, "fellow-B", true),
    ]);
    expect(stronglySupported.disposition).toBe("strongly-supported");

    // Negative: same reviewer twice does not satisfy the 2-reviewer requirement
    const sameReviewer = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-FALS",
        attemptedFalsifier: "falsifier check",
        capableOfFailure: "failure scenario",
        result: "survived",
        evidenceReferences: ["E-CHECK"],
      },
      fullReview(3, "fellow-A", true),
      fullReview(4, "fellow-A", true),
    ]);
    expect(sameReviewer.disposition).toBe("corroborated");

    // Negative: one review without full_write_up stays corroborated
    const missingFullWriteUp = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-FALS",
        attemptedFalsifier: "falsifier check",
        capableOfFailure: "failure scenario",
        result: "survived",
        evidenceReferences: ["E-CHECK"],
      },
      fullReview(3, "fellow-A", true),
      fullReview(4, "fellow-B", false),
    ]);
    expect(missingFullWriteUp.disposition).toBe("corroborated");
  });

  test("author retraction transitions open, corroborated, or strongly-supported to withdrawn", () => {
    // Open -> Withdrawn
    const openWithdrawn = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      { kind: "claim-retracted", sequence: 2, targetVersion: 1, retractionId: "R-1" },
    ]);
    expect(openWithdrawn.disposition).toBe("withdrawn");

    // Corroborated -> Withdrawn
    const corroboratedWithdrawn = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "falsification-attempt",
        sequence: 2,
        targetVersion: 1,
        attemptId: "E-FALS",
        attemptedFalsifier: "check",
        capableOfFailure: "fail",
        result: "survived",
        evidenceReferences: ["E-1"],
      },
      review(3, 1, "confirm"),
      { kind: "claim-retracted", sequence: 4, targetVersion: 1, retractionId: "R-2" },
    ]);
    expect(corroboratedWithdrawn.disposition).toBe("withdrawn");
  });

  test("author retraction cannot overwrite a terminal refutation", () => {
    const disposition = computeClaimDisposition([
      { kind: "promote" },
      { kind: "author-concession" },
      { kind: "author-withdrawal" },
    ]);
    expect(disposition).toBe("refuted");
  });

  test("withdrawn claim is terminal: cannot be revised or reviewed back to open", () => {
    const withdrawnThenReviewed = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      { kind: "claim-retracted", sequence: 2, targetVersion: 1, retractionId: "R-1" },
      review(3, 1, "confirm"),
    ]);
    expect(withdrawnThenReviewed.disposition).toBe("withdrawn");

    const withdrawnThenRevised = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      { kind: "claim-retracted", sequence: 2, targetVersion: 1, retractionId: "R-1" },
      { kind: "claim-revised", sequence: 3, version: 2 },
    ]);
    expect(withdrawnThenRevised.disposition).toBe("withdrawn");
  });

  test("retraction on an earlier version does not move a newer head version", () => {
    const folded = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      { kind: "claim-revised", sequence: 2, version: 2 },
      { kind: "claim-retracted", sequence: 3, targetVersion: 1, retractionId: "R-1" },
    ]);
    expect(folded.currentVersion).toBe(2);
    expect(folded.disposition).toBe("open");
  });

  test("review with statement-defect rubric transitions claim to malformed, and revision resets to open", () => {
    const malformed = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "review-created",
        sequence: 2,
        targetVersion: 1,
        carriesWeight: true,
        verdict: "refute",
        rubric: ["statement-defect"],
        review: {
          review_id: "R-DEFECT",
          reviewer_id: "fellow-independent",
          tier: "T2",
          cross_family: true,
          full_write_up: true,
        },
      },
    ]);
    expect(malformed.disposition).toBe("malformed");

    // Revising the malformed claim exits malformed and resets to open (Rule P9)
    const revised = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "review-created",
        sequence: 2,
        targetVersion: 1,
        carriesWeight: true,
        verdict: "refute",
        rubric: ["statement-defect"],
        review: {
          review_id: "R-DEFECT",
          reviewer_id: "fellow-independent",
          tier: "T2",
          cross_family: true,
          full_write_up: true,
        },
      },
      { kind: "claim-revised", sequence: 3, version: 2 },
    ]);
    expect(revised.disposition).toBe("open");
    expect(revised.currentVersion).toBe(2);
  });

  test("claim-reduced event transitions claim to reduced-to", () => {
    const reduced = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "claim-reduced",
        sequence: 2,
        targetVersion: 1,
        targetClaimId: "C-TARGET",
      },
    ]);
    expect(reduced.disposition).toBe("reduced-to");
  });

  test("author-concession transitions live claim to refuted", () => {
    const conceded = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "author-concession",
        sequence: 2,
        targetVersion: 1,
      },
    ]);
    expect(conceded.disposition).toBe("refuted");
  });

  test("whole-claim withdrawal after concession preserves the refuted past and retires later versions", () => {
    const history = [
      { kind: "claim-created", sequence: 1, version: 1 },
      { kind: "author-concession", sequence: 2, targetVersion: 1 },
      {
        kind: "claim-retracted",
        sequence: 3,
        targetVersion: 1,
        retractionId: "R-1",
        wholeIdentity: true,
      },
    ] as const;
    expect(computeCurrentClaimDisposition(history).disposition).toBe("refuted");
    const revised = computeCurrentClaimDisposition([
      ...history,
      { kind: "claim-revised", sequence: 4, version: 2 },
    ]);
    expect(revised.disposition).toBe("withdrawn");
    expect(revised.lastTransition).toEqual({
      sequence: 4,
      from: "refuted",
      to: "withdrawn",
      cause: "claim-revised",
    });
    expect(
      ClaimStatusBasisSchema.safeParse({
        kind: "transition",
        event_id: "EVT-REVISION",
        seq: revised.lastTransition?.sequence,
        from: revised.lastTransition?.from,
        to: revised.lastTransition?.to,
        cause: revised.lastTransition?.cause,
      }).success,
    ).toBe(true);
  });

  test("a version-pinned withdrawal does not retire future statements", () => {
    expect(
      computeCurrentClaimDisposition([
        { kind: "claim-created", sequence: 1, version: 1 },
        {
          kind: "claim-retracted",
          sequence: 2,
          targetVersion: 1,
          retractionId: "R-1",
          wholeIdentity: false,
        },
        { kind: "claim-revised", sequence: 3, version: 2 },
      ]).disposition,
    ).toBe("open");
  });

  test("whole-identity withdrawal while malformed remains authoritative on a new version", () => {
    const revised = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "review-created",
        sequence: 2,
        targetVersion: 1,
        carriesWeight: true,
        verdict: "refute",
        rubric: ["statement-defect"],
        review: {
          review_id: "R-DEFECT",
          reviewer_id: "F-OTHER",
          tier: "T2",
          cross_family: true,
          full_write_up: true,
        },
      },
      {
        kind: "claim-retracted",
        sequence: 3,
        targetVersion: 1,
        retractionId: "R-1",
        wholeIdentity: true,
      },
      { kind: "claim-revised", sequence: 4, version: 2 },
    ]);
    expect(revised.disposition).toBe("withdrawn");
    expect(revised.lastTransition).toEqual({
      sequence: 4,
      from: "malformed",
      to: "withdrawn",
      cause: "claim-revised",
    });
    expect(
      ClaimStatusBasisSchema.safeParse({
        kind: "transition",
        event_id: "EVT-REVISION",
        seq: revised.lastTransition?.sequence,
        from: revised.lastTransition?.from,
        to: revised.lastTransition?.to,
        cause: revised.lastTransition?.cause,
      }).success,
    ).toBe(true);
  });

  test("a fresh version resets independently settled refutation without reviving the old statement", () => {
    const folded = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "refuting-evidence",
        sequence: 2,
        targetVersion: 1,
        evidenceId: "E-REFUTE",
        confirmedByIndependentReview: true,
        unansweredHours: 72,
      },
      { kind: "claim-revised", sequence: 3, version: 2 },
    ]);
    expect(folded.disposition).toBe("open");
    expect(folded.currentVersion).toBe(2);
    expect(folded.context.recorded_refutation_attempts).toBe(0);
  });

  test("refuting evidence with independent confirmation and 72h unanswered settles as refuted", () => {
    const refuted = computeCurrentClaimDisposition([
      { kind: "claim-created", sequence: 1, version: 1 },
      {
        kind: "refuting-evidence",
        sequence: 2,
        targetVersion: 1,
        evidenceId: "E-REFUTE",
        confirmedByIndependentReview: true,
        unansweredHours: 72,
      },
    ]);
    expect(refuted.disposition).toBe("refuted");
  });
});
