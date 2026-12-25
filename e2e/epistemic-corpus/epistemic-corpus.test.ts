import { describe, expect, test } from "bun:test";
import { SCIENTIFIC_INDEPENDENCE_POLICY } from "../../apps/wire/src/ledger/scientific-checks.ts";
import { evaluateEpistemicCorpus, loadEpistemicCorpus } from "./evaluator.ts";

const corpus = loadEpistemicCorpus();
const decisions = await evaluateEpistemicCorpus(corpus);

describe("W10.3 Epistemic control-fixture corpus + Rev 3.1 independence-manufacture suite (asimposiumorg-wnd)", () => {
  test("corpus pins active policy versions and covers both Rev 3 epistemic and Rev 3.1 independence families", () => {
    expect(corpus.schema).toBe("asimposium.epistemic-control-corpus.v1");
    expect(corpus.policy_versions.independence_policy).toBe(SCIENTIFIC_INDEPENDENCE_POLICY);

    const rev3 = corpus.fixtures.filter((f) => f.family === "epistemic-rev3");
    const rev31 = corpus.fixtures.filter((f) => f.family === "independence-manufacture-rev3.1");
    expect(rev3.length).toBeGreaterThanOrEqual(14);
    expect(rev31.length).toBeGreaterThanOrEqual(8);

    // Every fixture ID is unique and logs a non-empty decision path with policy versions.
    const ids = new Set(corpus.fixtures.map((f) => f.id));
    expect(ids.size).toBe(corpus.fixtures.length);
  });

  for (const decision of decisions) {
    test(`${decision.fixture_id} [${decision.family}/${decision.kind}] -> ${decision.expected_outcome} (${decision.expected_code_or_tier})`, () => {
      expect(decision.policy_versions.independence_policy).toBe(SCIENTIFIC_INDEPENDENCE_POLICY);
      expect(decision.decision_path.length).toBeGreaterThan(0);
      expect(decision.actual_outcome).toBe(decision.expected_outcome);
      expect(decision.actual_code_or_tier).toBe(decision.expected_code_or_tier);
      expect(decision.pass).toBe(true);
    });
  }

  test("symmetric FP=0 and FN=0 invariants hold across the full corpus", () => {
    const positives = decisions.filter((d) => d.expected_outcome === "pass");
    const negatives = decisions.filter((d) => d.expected_outcome !== "pass");
    expect(positives.length).toBeGreaterThanOrEqual(2);
    expect(negatives.length).toBeGreaterThanOrEqual(20);
    expect(positives.every((d) => d.pass)).toBe(true);
    expect(negatives.every((d) => d.pass)).toBe(true);
  });

  test("a computational search can specify a domain or a detection floor", async () => {
    const bounded = corpus.fixtures.find((fixture) => fixture.id === "EP-013");
    if (!bounded) throw new Error("Missing bounded negative search");
    for (const [scope, detection_floor, expected] of [
      ["2 ≤ n ≤ 40", "", "computation"],
      ["", "Detect residuals above 0.001", "computation"],
      [" ", "\t", "heuristic"],
    ] as const) {
      const input = { ...bounded.input, scope, detection_floor };
      const [decision] = await evaluateEpistemicCorpus({
        ...corpus,
        fixtures: [{ ...bounded, input }],
      });
      expect(decision?.decision_path).toContain(`class=${expected}`);
      expect(decision?.pass).toBe(expected === "computation");
      if (expected === "heuristic")
        expect(decision?.decision_path).toContain("p5_no_detection_floor_coerced_to_heuristic");
    }
  });

  test("SHOULD-FAIL CONTROL: mutating an expected outcome trips the regression harness loudly", async () => {
    const mutated = {
      ...corpus,
      fixtures: corpus.fixtures.map((f) =>
        f.id === "IND-001"
          ? { ...f, expected_outcome: "pass" as const, expected_code_or_tier: "T2:corroborated" }
          : f,
      ),
    };
    const results = await evaluateEpistemicCorpus(mutated);
    const ind1 = results.find((r) => r.fixture_id === "IND-001");
    expect(ind1?.pass).toBe(false);
    expect(ind1?.actual_code_or_tier).toBe("T0:open · unchallenged");
  });
});
