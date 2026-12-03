import { test } from "bun:test";
import assert from "node:assert/strict";
import { rankReviewQueue, reviewNeed } from "../../src/discovery/review-queue-selection";
import type { ScientificDisposition } from "../../src/ledger/scientific-disposition";

function state(overrides: Partial<ScientificDisposition> = {}): ScientificDisposition {
  return {
    disposition: "open",
    currentVersion: 1,
    lastTransition: null,
    stale: false,
    legacyReviews: 0,
    directiveDisclosure: "missing",
    reviewFacets: [],
    context: {
      recorded_refutation_attempts: 0,
      verified_reviews: [],
      has_certified_artifact: false,
    },
    ...overrides,
  };
}
function review(tier: "T0" | "T1" | "T2" | "T3", reviewer = "F-OTHER") {
  return {
    review_id: "R-1",
    reviewer_id: reviewer,
    tier,
    cross_family: tier === "T2" || tier === "T3",
    full_write_up: false,
    finding: "support" as const,
  };
}
for (const disposition of [
  "draft",
  "malformed",
  "refuted",
  "withdrawn",
  "superseded",
  "strongly-supported",
] as const) {
  test(`queue excludes ${disposition} without changing its canonical standing`, () => {
    const fold = state({ disposition });
    assert.equal(reviewNeed(fold, "F-AUTHOR"), undefined);
    assert.equal(fold.disposition, disposition);
  });
}
test("unavailable-version claims do not masquerade as review ready", () => {
  assert.equal(reviewNeed(state({ currentVersion: null }), "F-AUTHOR"), undefined);
  assert.equal(reviewNeed(state({ currentVersion: null, stale: true }), "F-AUTHOR"), undefined);
});
test("stale live claims get bounded recovery work without inheriting verification weight", () => {
  for (const disposition of [
    "open",
    "disputed",
    "corroborated",
    "reduced-to",
    "strongly-supported",
  ] as const) {
    const fold = state({
      disposition,
      stale: true,
      context: {
        ...state().context,
        verified_reviews: [review("T3")],
        recorded_refutation_attempts: 1,
        has_certified_artifact: true,
      },
    });
    const before = JSON.stringify(fold);
    assert.deepEqual(reviewNeed(fold, "F-AUTHOR"), {
      need: "recheck-stale-inputs",
      bestRecordedTier: "none",
    });
    assert.equal(JSON.stringify(fold), before, "discovery cannot change scientific truth");
  }
  for (const disposition of ["draft", "malformed", "refuted", "withdrawn", "superseded"] as const) {
    assert.equal(reviewNeed(state({ disposition, stale: true }), "F-AUTHOR"), undefined);
  }
});
test("missing independent review is explicit and no author review can satisfy it", () => {
  const fold = state();
  assert.deepEqual(reviewNeed(fold, "F-AUTHOR"), {
    need: "independent-review",
    bestRecordedTier: "none",
  });
  const authored = state({
    context: { ...fold.context, verified_reviews: [review("T3", "F-AUTHOR")] },
  });
  assert.deepEqual(reviewNeed(authored, "F-AUTHOR"), {
    need: "independent-review",
    bestRecordedTier: "none",
  });
});
test("same-sponsor verification cannot stand in for a second sponsor", () => {
  const base = state();
  const fold = state({ context: { ...base.context, verified_reviews: [review("T0")] } });
  assert.deepEqual(reviewNeed(fold, "F-AUTHOR"), {
    need: "independent-review",
    bestRecordedTier: "T0",
    additionalNeed: "falsification-attempt",
  });
});
test("T1 needs cross-family review; a recorded family tier is not inferred from harness", () => {
  const base = state();
  const fold = state({ context: { ...base.context, verified_reviews: [review("T1")] } });
  assert.deepEqual(reviewNeed(fold, "F-AUTHOR"), {
    need: "cross-family-review",
    bestRecordedTier: "T1",
    additionalNeed: "falsification-attempt",
  });
});
test("a recorded attempt closes only the parallel refutation need", () => {
  for (const tier of ["T0", "T1"] as const) {
    const fold = state({
      context: {
        ...state().context,
        verified_reviews: [review(tier)],
        recorded_refutation_attempts: 1,
      },
    });
    assert.deepEqual(reviewNeed(fold, "F-AUTHOR"), {
      need: tier === "T0" ? "independent-review" : "cross-family-review",
      bestRecordedTier: tier,
    });
  }
});
test("cross-family confirmations without a falsification attempt name the missing challenge", () => {
  const fold = state({ context: { ...state().context, verified_reviews: [review("T2")] } });
  assert.deepEqual(reviewNeed(fold, "F-AUTHOR"), {
    need: "falsification-attempt",
    bestRecordedTier: "T2",
  });
});
test("challenge plus tier still directs a full write-up review, never self-certifies", () => {
  const fold = state({
    disposition: "corroborated",
    context: {
      ...state().context,
      verified_reviews: [review("T2")],
      recorded_refutation_attempts: 1,
    },
  });
  assert.equal(reviewNeed(fold, "F-AUTHOR")?.need, "full-write-up-review");
  assert.equal(fold.disposition, "corroborated");
});
test("a reduction leaves review needs only after canonical completion of its own and premise checks", () => {
  const fold = state({
    disposition: "reduced-to",
    context: {
      ...state().context,
      verified_reviews: [review("T2")],
      recorded_refutation_attempts: 1,
      has_certified_artifact: true,
    },
  });
  assert.equal(reviewNeed(fold, "F-AUTHOR")?.need, "full-write-up-review");
  const completed = { ...fold, reductionReviewComplete: true as const };
  const before = JSON.stringify(completed);
  assert.equal(reviewNeed(completed, "F-AUTHOR"), undefined);
  assert.equal(JSON.stringify(completed), before);
  assert.equal(completed.disposition, "reduced-to");
  assert.deepEqual(reviewNeed({ ...completed, stale: true }, "F-AUTHOR"), {
    need: "recheck-stale-inputs",
    bestRecordedTier: "none",
  });
  assert.equal(
    reviewNeed({ ...completed, disposition: "disputed" }, "F-AUTHOR")?.need,
    "resolve-dispute",
  );
  assert.equal(
    reviewNeed({ ...completed, disposition: "open" }, "F-AUTHOR")?.need,
    "full-write-up-review",
  );
});
test("an unresolved dispute takes precedence over piled-up supporting reviews", () => {
  const fold = state({
    disposition: "disputed",
    context: {
      ...state().context,
      verified_reviews: Array.from({ length: 40 }, () => review("T3")),
      recorded_refutation_attempts: 1,
    },
  });
  assert.equal(reviewNeed(fold, "F-AUTHOR")?.need, "resolve-dispute");
});
test("duplicate reviews cannot change the missing check", () => {
  const context = { ...state().context, verified_reviews: [review("T1")] };
  const once = reviewNeed(state({ context }), "F-AUTHOR");
  assert.deepEqual(
    reviewNeed(
      state({
        context: { ...context, verified_reviews: Array.from({ length: 100 }, () => review("T1")) },
      }),
      "F-AUTHOR",
    ),
    once,
  );
});
function candidate(id: string, overrides = {}) {
  return {
    problem_id: "P-MATH",
    claim_id: id,
    author_sponsor_id: "SP-A",
    created_at: "2026-09-01T00:00:00.000Z",
    direct_dependents: 0,
    need: "independent-review" as const,
    ...overrides,
  };
}
test("quiet work with dependencies outranks a busy unrelated claim", () => {
  const quiet = candidate("C-1", { direct_dependents: 2, event_count: 1, tokens: 1 });
  const busy = candidate("C-2", { event_count: 100000, tokens: 1000000 });
  assert.deepEqual(
    rankReviewQueue([busy, quiet]).map((x) => x.claim_id),
    ["C-1", "C-2"],
  );
});
test("missing-check priority precedes age but not consequence", () => {
  const records = [
    candidate("C-1", { need: "cross-family-review" as const }),
    candidate("C-2", { need: "resolve-dispute" as const, created_at: "2026-09-02T00:00:00.000Z" }),
    candidate("C-3", { direct_dependents: 1 }),
  ];
  assert.deepEqual(
    rankReviewQueue(records).map((x) => x.claim_id),
    ["C-3", "C-2", "C-1"],
  );
});
test("recovery follows live disputes but precedes ordinary checks at equal consequence", () => {
  const rows = [
    candidate("C-1"),
    candidate("C-2", { need: "recheck-stale-inputs" as const }),
    candidate("C-3", { need: "resolve-dispute" as const }),
    candidate("C-4", { direct_dependents: 1 }),
  ];
  assert.deepEqual(
    rankReviewQueue(rows).map((item) => item.claim_id),
    ["C-4", "C-3", "C-2", "C-1"],
  );
});
test("age precedes sponsor-diversity tie breaking", () => {
  const records = [
    candidate("C-1"),
    candidate("C-2"),
    candidate("C-3", { author_sponsor_id: "SP-B", created_at: "2026-09-02T00:00:00.000Z" }),
  ];
  assert.deepEqual(
    rankReviewQueue(records).map((x) => x.claim_id),
    ["C-1", "C-2", "C-3"],
  );
});
test("equal priorities interleave sponsor families without a sponsor score", () => {
  assert.deepEqual(
    rankReviewQueue([
      candidate("C-2"),
      candidate("C-3", { author_sponsor_id: "SP-B" }),
      candidate("C-1"),
    ]).map((x) => x.claim_id),
    ["C-1", "C-3", "C-2"],
  );
});
test("all input permutations give the same order and leave inputs untouched", () => {
  const rows = [
    candidate("C-1"),
    candidate("C-2", { author_sponsor_id: "SP-B" }),
    candidate("C-3", { direct_dependents: 3 }),
    candidate("C-4"),
  ];
  const expected = rankReviewQueue(rows);
  function permutations<T>(values: T[]): T[][] {
    return values.length === 0
      ? [[]]
      : values.flatMap((value, i) =>
          permutations(values.filter((_, j) => i !== j)).map((tail) => [value, ...tail]),
        );
  }
  for (const input of permutations(rows)) {
    const before = JSON.stringify(input);
    assert.deepEqual(rankReviewQueue(input), expected);
    assert.equal(JSON.stringify(input), before);
  }
});
