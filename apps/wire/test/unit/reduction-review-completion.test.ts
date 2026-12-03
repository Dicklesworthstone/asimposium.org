import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  type CeilingNode,
  computeDependencyCeilings,
  type PremiseStanding,
} from "../../src/ledger/dependency-ceiling.ts";
import type { ClaimTransitionContext, VerifiedReview } from "../../src/ledger/dispositions.ts";
import {
  computeReviewCompleteTargets,
  ownReviewComplete,
} from "../../src/ledger/reduction-review-completion.ts";
import type { ScientificDisposition } from "../../src/ledger/scientific-disposition.ts";

function review(id: number, overrides: Partial<VerifiedReview> = {}): VerifiedReview {
  return {
    review_id: `R-${id}`,
    reviewer_id: `F-${id}`,
    tier: "T2",
    cross_family: true,
    full_write_up: true,
    finding: "support",
    ...overrides,
  };
}

function fold(overrides: Partial<ScientificDisposition> = {}): ScientificDisposition {
  return {
    disposition: "reduced-to",
    currentVersion: 1,
    lastTransition: null,
    stale: false,
    legacyReviews: 0,
    directiveDisclosure: "satisfied",
    reviewFacets: [{ targetVersion: 1, verdict: "confirm", carriesWeight: true, tier: "T2" }],
    context: {
      verified_reviews: [review(1), review(2)],
      recorded_refutation_attempts: 1,
      has_certified_artifact: false,
    },
    ...overrides,
  };
}

test("independent full write-up checks finish review work without upgrading a reduction", () => {
  const state = fold();
  const before = JSON.stringify(state);
  assert.equal(ownReviewComplete(state, "F-AUTHOR"), true);
  assert.equal(JSON.stringify(state), before);
  assert.equal(state.disposition, "reduced-to");
});

test("the existing certified-artifact leg still requires T2 verification and a refutation attempt", () => {
  const context = {
    ...fold().context,
    verified_reviews: [review(1, { full_write_up: false })],
    has_certified_artifact: true,
  };
  assert.equal(ownReviewComplete(fold({ context }), "F-AUTHOR"), true);
  assert.equal(
    ownReviewComplete(
      fold({ context: { ...context, recorded_refutation_attempts: 0 } }),
      "F-AUTHOR",
    ),
    false,
  );
  assert.equal(
    ownReviewComplete(
      fold({ context: { ...context, verified_reviews: [review(1, { tier: "T1" })] } }),
      "F-AUTHOR",
    ),
    false,
  );
});

const missingReviewChecks: Record<string, Partial<ClaimTransitionContext>> = {
  "no independent verification": { verified_reviews: [] },
  "no refutation attempt": { recorded_refutation_attempts: 0 },
  "only one full write-up": { verified_reviews: [review(1)] },
  "an excerpt instead of the second full write-up": {
    verified_reviews: [review(1), review(2, { full_write_up: false })],
  },
  "one reviewer filing two review IDs": {
    verified_reviews: [review(1), review(2, { reviewer_id: "F-1" })],
  },
  "an identical replay": { verified_reviews: [review(1), review(1)] },
  "conflicting copies of one review": {
    verified_reviews: [review(1), review(1, { reviewer_id: "F-2" })],
  },
  "same-sponsor reviews": {
    verified_reviews: [review(1, { tier: "T0" }), review(2, { tier: "T0" })],
  },
  "same-family reviews": {
    verified_reviews: [
      review(1, { tier: "T1", cross_family: false }),
      review(2, { tier: "T1", cross_family: false }),
    ],
  },
  "one independent and one same-sponsor reviewer": {
    verified_reviews: [review(1), review(2, { tier: "T0" })],
  },
  "author verification": {
    verified_reviews: [review(1), review(2, { reviewer_id: "F-AUTHOR" })],
  },
  "a dispute substituted for support": {
    verified_reviews: [review(1), review(2, { finding: "dispute" })],
  },
};
for (const [missing, context] of Object.entries(missingReviewChecks)) {
  test(`${missing} cannot finish a reduction's own review work`, () => {
    assert.equal(
      ownReviewComplete(fold({ context: { ...fold().context, ...context } }), "F-AUTHOR"),
      false,
    );
  });
}

for (const directiveDisclosure of ["missing", "unresolved", "unavailable"] as const) {
  test(`${directiveDisclosure} directive disclosure cannot finish reduction review`, () => {
    assert.equal(ownReviewComplete(fold({ directiveDisclosure }), "F-AUTHOR"), false);
  });
}

test("weightless current objections block completion without changing the raw reduction", () => {
  const objection = {
    targetVersion: 1,
    verdict: "refute",
    carriesWeight: false,
    tier: "T0" as const,
  };
  const state = fold({ reviewFacets: [...fold().reviewFacets, objection] });
  assert.equal(ownReviewComplete(state, "F-AUTHOR"), false);
  assert.equal(state.disposition, "reduced-to");
  // An older objection does not contest the independently checked new version.
  assert.equal(
    ownReviewComplete(
      fold({
        currentVersion: 2,
        reviewFacets: [
          { targetVersion: 2, verdict: "confirm", carriesWeight: true, tier: "T2" },
          objection,
        ],
      }),
      "F-AUTHOR",
    ),
    true,
  );
});

for (const disposition of [
  "draft",
  "open",
  "corroborated",
  "disputed",
  "malformed",
  "refuted",
  "withdrawn",
  "superseded",
] as const) {
  test(`${disposition} cannot be relabeled complete by accumulated review context`, () => {
    assert.equal(ownReviewComplete(fold({ disposition }), "F-AUTHOR"), false);
  });
}

test("stale or unavailable exact versions never finish review work", () => {
  assert.equal(ownReviewComplete(fold({ stale: true }), "F-AUTHOR"), false);
  assert.equal(ownReviewComplete(fold({ currentVersion: null }), "F-AUTHOR"), false);
});

function node(
  target: string,
  dependencies: readonly string[] | null = [],
  standing: Partial<PremiseStanding> = {},
): CeilingNode {
  return {
    target,
    dependencies,
    standing: {
      complete: true,
      disposition: dependencies?.length ? "reduced-to" : "strongly-supported",
      review_state: "independently-checked",
      stale: false,
      latest_version: 1,
      own_ceiling: "assertion",
      ...standing,
    },
  };
}

function completed(nodes: readonly CeilingNode[], own = nodes.map((item) => item.target)) {
  return computeReviewCompleteTargets(nodes, computeDependencyCeilings(nodes), new Set(own));
}

test("nested checked reductions finish bottom-up while raw grades and weakest ceilings stay intact", () => {
  const nodes = [node("C-3@1", ["C-2@1", "C-1@1"]), node("C-2@1", ["C-1@1"]), node("C-1@1")];
  const before = JSON.stringify(nodes);
  const ceilings = computeDependencyCeilings(nodes);
  for (const order of [nodes, [...nodes].reverse()]) {
    assert.deepEqual([...completed(order)].sort(), ["C-1@1", "C-2@1", "C-3@1"]);
  }
  assert.equal(JSON.stringify(nodes), before);
  assert.deepEqual(computeDependencyCeilings(nodes), ceilings);
  assert.equal(ceilings.get("C-3@1")?.ceiling, "assertion");
});

test("a supported direct target cannot conceal an open transitive premise", () => {
  const nodes = [
    node("C-3@1", ["C-2@1"]),
    node("C-2@1", ["C-1@1"], { disposition: "strongly-supported" }),
    node("C-1@1", [], { disposition: "open" }),
  ];
  assert.equal(computeDependencyCeilings(nodes).get("C-3@1")?.complete, true);
  assert.deepEqual([...completed(nodes)], []);
});

test("every branch and every reduction must finish its own independent checks", () => {
  const nodes = [
    node("C-4@1", ["C-3@1", "C-2@1"]),
    node("C-3@1", ["C-1@1"]),
    node("C-2@1"),
    node("C-1@1"),
  ];
  assert.equal(completed(nodes, ["C-1@1", "C-2@1", "C-4@1"]).has("C-4@1"), false);
  assert.equal(completed(nodes, ["C-1@1", "C-3@1", "C-4@1"]).has("C-4@1"), false);
});

for (const [condition, standing] of Object.entries({
  "a newer current version": { latest_version: 2 },
  "missing scientific inputs": { complete: false },
  "stale evidence": { stale: true },
  "a weightless objection": { review_state: "contested" },
  "refuted premise": { disposition: "refuted" },
  "withdrawn premise": { disposition: "withdrawn" },
  "corroborated premise": { disposition: "corroborated" },
} satisfies Record<string, Partial<PremiseStanding>>)) {
  test(`${condition} keeps an otherwise checked ancestor in review needs`, () => {
    const nodes = [node("C-2@1", ["C-1@1"]), node("C-1@1", [], standing)];
    assert.equal(completed(nodes).has("C-2@1"), false);
  });
}

test("missing pins, legacy history and cycles cannot masquerade as finished reductions", () => {
  for (const nodes of [
    [node("C-2@1", ["C-1@1"])],
    [node("C-2@1", ["C-1@1"]), node("C-1@1", null)],
    [node("C-1@1", [], { disposition: "reduced-to" })],
    [node("C-1@1", ["C-1@1"])],
    [node("C-1@1", ["C-2@1"]), node("C-2@1", ["C-1@1"])],
  ]) {
    assert.deepEqual([...completed(nodes)], []);
  }
});

test("completion stays within the canonical 64-node bound and refuses duplicate nodes", () => {
  const nodes = Array.from({ length: 64 }, (_, index) =>
    node(`C-${index + 1}@1`, index ? [`C-${index}@1`] : []),
  );
  assert.equal(completed(nodes).has("C-64@1"), true);
  assert.deepEqual([...completed([...nodes, node("C-65@1")])], []);
  assert.deepEqual([...completed([...nodes, node("C-1@1")])], []);
});
