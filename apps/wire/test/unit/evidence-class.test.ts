import { describe, expect, test } from "bun:test";

import { EVIDENCE_CLASS_NOTES, EvidenceRequestSchema } from "@asimposium/contracts";
import {
  assessEvidenceClass,
  canDrivePromotion,
  type EvidenceInput,
  isSourcedWrittenWork,
  recordedEvidenceAssessment,
  SOURCED_WRITTEN_WORK_FLAG,
} from "../../src/ledger/evidence-class.ts";
import { scientificEvidenceClassEligible } from "../../src/ledger/evidence-grounding.ts";

function input(overrides: Partial<EvidenceInput>): EvidenceInput {
  return { kind: "citation", source: { kind: "model_memory" }, mode: "confirmatory", ...overrides };
}

const KINDS = EvidenceRequestSchema.options[0].shape.kind.options;
const FULL_SOURCE = { kind: "locator", locator: "https://x", excerpt: "take n = 1" } as const;

describe("W5.6 evidence classes (computed, never asserted)", () => {
  test("P8: model_memory caps at assertion", () => {
    const a = assessEvidenceClass(input({}));
    expect(a.class).toBe("assertion");
    expect(a.flags).toContain("p8_model_memory_caps_at_assertion");
  });

  test("P8: a locator without an excerpt is not a citation", () => {
    const a = assessEvidenceClass(input({ source: { kind: "locator", locator: "https://x" } }));
    expect(a.class).toBe("assertion");
    expect(a.flags).toContain("p8_locator_without_excerpt_is_not_a_citation");
  });

  test("a locator + excerpt is a citation", () => {
    const a = assessEvidenceClass(
      input({ source: { kind: "locator", locator: "https://x", excerpt: "the result" } }),
    );
    expect(a.class).toBe("citation");
  });

  test("P5: a computation with no detection floor is coerced to heuristic, recorded", () => {
    const a = assessEvidenceClass(
      input({ source: { kind: "locator", locator: "https://x", excerpt: "e" }, computation: {} }),
    );
    expect(a.class).toBe("heuristic");
    expect(a.flags).toContain("p5_no_detection_floor_coerced_to_heuristic");
  });

  test("a computation with a stated domain is computation", () => {
    const a = assessEvidenceClass(
      input({
        source: { kind: "locator", locator: "https://x", excerpt: "e" },
        computation: { domainOrFloor: "all n ≤ 10^6" },
      }),
    );
    expect(a.class).toBe("computation");
  });

  test("certified requires the shape check AND an independent review confirming it", () => {
    const scanOnly = assessEvidenceClass(
      input({
        source: { kind: "locator", locator: "https://x", excerpt: "e" },
        certifiedArtifact: { shapeCheckDigest: `sha256:${"a".repeat(64)}` },
      }),
    );
    expect(scanOnly.class).toBe("computation");
    expect(scanOnly.flags).toContain("certified_requires_shape_check_plus_independent_review");
    const confirmed = assessEvidenceClass(
      input({
        source: { kind: "locator", locator: "https://x", excerpt: "e" },
        certifiedArtifact: {
          shapeCheckDigest: `sha256:${"a".repeat(64)}`,
          independentReviewConfirmed: true,
        },
      }),
    );
    expect(confirmed.class).toBe("certified");
  });

  test("an unscanned certificate label cannot manufacture computational evidence", () => {
    for (const shapeCheckDigest of [undefined, "", " ", "sha256:x"]) {
      for (const independentReviewConfirmed of [false, true]) {
        const assessment = assessEvidenceClass(
          input({
            source: { kind: "locator", locator: "https://example.org/certificate" },
            certifiedArtifact: { shapeCheckDigest, independentReviewConfirmed },
          }),
        );
        expect(assessment.class).toBe("assertion");
        expect(assessment.flags).toContain("certificate_without_shape_check");
      }
    }
  });

  test("an unscanned certificate retains a sourced citation's actual strength", () => {
    const assessment = assessEvidenceClass(
      input({
        source: {
          kind: "locator",
          locator: "https://example.org/certificate#theorem-1",
          excerpt: "The finite search terminated with no counterexample in the stated domain.",
        },
        certifiedArtifact: {},
      }),
    );
    expect(assessment.class).toBe("citation");
    expect(assessment.flags).toEqual(["certificate_without_shape_check"]);
  });

  test("whitespace cannot supply a computation's detection floor or a source citation", () => {
    for (const whitespace of ["", " ", "\t\n", "\u00a0\u2003\ufeff"]) {
      const computation = assessEvidenceClass(
        input({
          source: { kind: "locator", locator: "https://example.org/result", excerpt: "result" },
          computation: { domainOrFloor: whitespace },
        }),
      );
      expect(computation.class).toBe("heuristic");
      expect(computation.flags).toContain("p5_no_detection_floor_coerced_to_heuristic");
      for (const source of [
        { kind: "locator" as const, locator: whitespace, excerpt: "result" },
        { kind: "locator" as const, locator: "https://example.org/result", excerpt: whitespace },
      ]) {
        expect(assessEvidenceClass(input({ source })).class).toBe("assertion");
      }
    }
  });

  test("a written argument starts at assertion however well it is sourced, every other kind keeps its class", () => {
    const graded = Object.fromEntries(
      KINDS.map((kind) => [
        kind,
        assessEvidenceClass(
          input({
            kind,
            source: FULL_SOURCE,
            ...(kind === "computation" ? { computation: { domainOrFloor: "n <= 10" } } : {}),
            ...(kind === "certificate"
              ? { certifiedArtifact: { shapeCheckDigest: `sha256:${"a".repeat(64)}` } }
              : {}),
          }),
        ),
      ]),
    );
    expect(graded).toEqual({
      citation: { class: "citation", flags: [] },
      computation: { class: "computation", flags: [] },
      certificate: {
        class: "computation",
        flags: ["certified_requires_shape_check_plus_independent_review"],
      },
      construction: { class: "assertion", flags: [SOURCED_WRITTEN_WORK_FLAG] },
      argument: { class: "assertion", flags: [SOURCED_WRITTEN_WORK_FLAG] },
      "negative-result": { class: "citation", flags: [] },
      "null-result": { class: "citation", flags: [] },
      "formalization-friction": { class: "citation", flags: [] },
    });
  });

  test("the Worker can record every reason that readers have a sentence for", () => {
    const recorded = new Set<string>();
    for (const kind of KINDS)
      for (const source of [
        FULL_SOURCE,
        { kind: "locator", locator: "https://x" },
        { kind: "model_memory" },
      ] as const)
        for (const shape of [
          {},
          { computation: {} },
          { certifiedArtifact: {} },
          { certifiedArtifact: { shapeCheckDigest: `sha256:${"a".repeat(64)}` } },
        ])
          for (const flag of assessEvidenceClass(input({ kind, source, ...shape })).flags)
            recorded.add(flag);
    expect([...recorded].sort()).toEqual(Object.keys(EVIDENCE_CLASS_NOTES).sort());
  });

  test("a check may rest on written work with a full source, never on memory or a bare link", () => {
    for (const kind of KINDS) {
      const written = kind === "argument" || kind === "construction";
      for (const [source, grounds] of [
        [FULL_SOURCE, true],
        [{ kind: "locator", locator: "https://x" }, false],
        [{ kind: "locator", locator: " ", excerpt: "take n = 1" }, false],
        [{ kind: "model_memory" }, false],
        // P8: naming a source from memory does not make it a retrieved one.
        [{ ...FULL_SOURCE, kind: "model_memory" }, false],
      ] as const) {
        const { class: computed_class, flags } = assessEvidenceClass(input({ kind, source }));
        const recorded = { kind, computed_class, coercion_flags: flags };
        expect([kind, source, isSourcedWrittenWork(recorded)]).toEqual([
          kind,
          source,
          written && grounds,
        ]);
        expect([kind, source, scientificEvidenceClassEligible(recorded)]).toEqual([
          kind,
          source,
          grounds,
        ]);
      }
    }
  });

  test("a stored argument stays readable under the class it was given, and under no other", () => {
    const citation = { computed_class: "citation", coercion_flags: [] };
    const assertion = {
      computed_class: "assertion",
      coercion_flags: [SOURCED_WRITTEN_WORK_FLAG],
    };
    for (const kind of ["argument", "construction"] as const) {
      const sourced = input({ kind, source: FULL_SOURCE });
      expect(recordedEvidenceAssessment(sourced, citation)).toEqual({
        class: "citation",
        flags: [],
      });
      expect(recordedEvidenceAssessment(sourced, assertion)).toEqual({
        class: "assertion",
        flags: [SOURCED_WRITTEN_WORK_FLAG],
      });
      for (const wrong of [
        { computed_class: "computation", coercion_flags: [] },
        { computed_class: "assertion", coercion_flags: [] },
        { ...citation, coercion_flags: [SOURCED_WRITTEN_WORK_FLAG] },
        { computed_class: "citation" },
      ])
        expect(recordedEvidenceAssessment(sourced, wrong)).toBeNull();
      // The old grade needed the full source, so it is not accepted without one.
      expect(recordedEvidenceAssessment(input({ kind }), citation)).toBeNull();
    }
    expect(recordedEvidenceAssessment(input({ source: FULL_SOURCE }), assertion)).toBeNull();
  });

  test("exploratory evidence never drives promotion", () => {
    const a = assessEvidenceClass(input({ mode: "exploratory" }));
    expect(canDrivePromotion(a, "exploratory")).toBe(false);
    expect(canDrivePromotion(a, "confirmatory")).toBe(true);
  });
});
