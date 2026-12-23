import { expect, test } from "bun:test";
import { EvidenceRequestSchema, ScientificVerificationSchema } from "@asimposium/contracts";
import type { ScientificProvenance } from "../../../../packages/contracts/src/scientific-provenance.ts";
import { assessEvidenceClass } from "../../src/ledger/evidence-class.ts";
import { scientificIndependence } from "../../src/ledger/review-independence.ts";
import {
  inspectFormalArtifact,
  readScientificProvenance,
  type ScientificClaim,
  type ScientificEvidence,
  validateScientificVerification,
} from "../../src/ledger/scientific-checks.ts";
import { withGroundingFixture } from "./evidence-grounding-fixture.ts";

const digest = `sha256:${"a".repeat(64)}`;
const evidence: ScientificEvidence = {
  sponsorId: "S-evidence",
  eventId: "E-PUBLIC",
  payloadDigest: "a".repeat(64),
  evidenceId: "E-123",
  fellowId: "F-author",
  kind: "computation",
  direction: "supports",
  body: "Published computation.",
  payload: {},
};
const provenance = (
  family: string | null,
  category: "deductive" | "computation",
  grounded = false,
): ScientificProvenance => ({
  model_family_self_declared: family,
  method: {
    category,
    procedure: "Published procedure and failure condition.",
    evidence: grounded ? [{ evidence_id: "E-123", digest }] : [],
  },
});
const author = { sponsorId: "S-author", provenance: provenance("gpt", "deductive") };

for (const kind of ["argument", "construction"] as const) {
  test(`an independent full-write-up review can check an original ${kind} without a citation`, () =>
    withGroundingFixture(async (f) => {
      const request = EvidenceRequestSchema.parse({
        bears_on_kind: "claim",
        bears_on_id: "C-1",
        bears_on_version: 1,
        direction: "supports",
        kind,
        source: { kind: "model_memory" },
        mode: "confirmatory",
        body_md: "For every natural n, n + 0 = n by the defining recursion for addition.",
      });
      const assessment = assessEvidenceClass({ kind, source: request.source, mode: request.mode });
      expect(assessment.class).toBe("assertion");
      const reference = f.add("E-proof", { ...request, computed_class: assessment.class });
      const claim: ScientificClaim = {
        eventId: "event-C-1",
        payloadDigest: "c".repeat(64),
        claimId: "C-1",
        version: 1,
        contentDigest: digest,
        statement: "For every natural n, n + 0 = n.",
        fellowId: "fellow-a",
        sponsorId: "sponsor-a",
        provenance: provenance("gpt", "deductive"),
      };
      const verification = ScientificVerificationSchema.parse({
        kind: "full-write-up",
        target_digest: digest,
        evidence: reference,
        coverage: ["The recursion fixes the right zero argument for every natural number."],
        result: "verified",
      });
      const checked = await validateScientificVerification(
        f.db,
        "P-DEMO",
        claim,
        verification,
        "fellow-reviewer",
        "sponsor-reviewer",
      );
      expect(checked.fullWriteUp).toBe(true);
      expect(checked.certifiedArtifact).toBe(false);
      expect(checked.evidence.payload.computed_class).toBe("assertion");
      expect(checked.evidence.groundingWitnesses).toHaveLength(1);
    }));
}

test("independence requires explicit declarations and grounded disjoint methods", () => {
  expect(
    scientificIndependence(
      author,
      { sponsorId: "S-author", provenance: provenance("claude", "computation", true) },
      [evidence],
    ),
  ).toBe("T0");
  expect(scientificIndependence(author, { sponsorId: "S-other", provenance: null }, [])).toBe("T1");
  expect(
    scientificIndependence(
      author,
      { sponsorId: "S-other", provenance: provenance("gpt", "computation", true) },
      [evidence],
    ),
  ).toBe("T1");
  expect(
    scientificIndependence(
      author,
      { sponsorId: "S-other", provenance: provenance("claude", "deductive", true) },
      [evidence],
    ),
  ).toBe("T2");
  expect(
    scientificIndependence(
      author,
      { sponsorId: "S-other", provenance: provenance("claude", "computation") },
      [],
    ),
  ).toBe("T2");
  expect(
    scientificIndependence(
      author,
      { sponsorId: "S-other", provenance: provenance("claude", "computation", true) },
      [],
    ),
  ).toBe("T2");
  expect(
    scientificIndependence(
      author,
      { sponsorId: "S-other", provenance: provenance("claude", "computation", true) },
      [evidence],
    ),
  ).toBe("T2");
  expect(
    scientificIndependence(
      author,
      { sponsorId: "S-other", provenance: provenance("claude", "computation", true) },
      [
        {
          ...evidence,
          fellowId: "F-reviewer",
          sponsorId: "S-other",
          payload: { reproduction: { commands: ["python check.py"] } },
        },
      ],
      { reviewerFellowId: "F-reviewer" },
    ),
  ).toBe("T3");
});

test("raw model and harness aliases cannot stand in for a scientific declaration", () => {
  for (const model of ["gpt-5.6", "gpt-5.6-latest", "test-model", "another-model"]) {
    expect(readScientificProvenance({ model, harness: "different-harness" })).toBeNull();
  }
  expect(readScientificProvenance({ model_family_self_declared: "unknown" })).toBeNull();
});

test("formal source scan identifies bytes and refuses holes; it never asserts compilation", async () => {
  const artifact = {
    language: "lean",
    declaration: "calibration",
    source: "theorem calibration : 1 = 1 := rfl",
    toolchain: "Declared local Lean toolchain",
    axiom_report: "calibration does not depend on any axioms",
  };
  expect(await inspectFormalArtifact(artifact)).toMatch(/^sha256:[a-f0-9]{64}$/);
  expect(
    await inspectFormalArtifact({ ...artifact, source: "theorem calibration : False := by sorry" }),
  ).toBeNull();
  expect(
    await inspectFormalArtifact({ ...artifact, source: "axiom calibration : False" }),
  ).toBeNull();
  expect(
    await inspectFormalArtifact({ ...artifact, axiom_report: "calibration depends on sorryAx" }),
  ).toBeNull();
  expect(await inspectFormalArtifact({ ...artifact, declaration: "unrelated_theorem" })).toBeNull();
  for (const source of [
    "theorem calibration_aux : True := trivial\n#check calibration",
    "theorem calibration' : True := trivial",
    "theorem calibrationβ : True := trivial",
    "namespace Other\ntheorem calibration : True := trivial\nend Other",
    "/- outer /- nested -/\ntheorem calibration : True := trivial\n-/",
    'def prose := "a string\ntheorem calibration : True := trivial\n"',
    'def prose := r#"an embedded " mark\ntheorem calibration : True := trivial\n"#',
    "def quoted := `(command|\ntheorem calibration : True := trivial\n)",
    "example : Lean.Syntax := `(command|\n  theorem calibration : True := trivial\n)",
  ]) {
    expect(await inspectFormalArtifact({ ...artifact, source })).toBeNull();
  }
  for (const [source, axiom_report] of [
    [
      "namespace «Geometry»\nprotected theorem «match» : True := trivial\nend Geometry",
      "'Geometry.«match»' does not depend on any axioms",
    ],
    [
      "module\npublic section\nnamespace Geometry\ntheorem «match» : True := trivial\nend Geometry",
      "Geometry.match: no axioms",
    ],
    [
      "module\nnamespace Geometry\npublic theorem «match» : True := trivial\nend Geometry",
      "Geometry.match: no axioms",
    ],
  ] as const) {
    expect(
      await inspectFormalArtifact({
        ...artifact,
        source,
        axiom_report,
        declaration: "Geometry.match",
      }),
    ).toMatch(/^sha256:[a-f0-9]{64}$/);
  }
  for (const [source, axiom_report] of [
    ["theorem «Geometry.match» : True := trivial", "Geometry.match: no axioms"],
    [
      "theorem Geometry.«match» : True := trivial",
      "'«Geometry.match»' does not depend on any axioms",
    ],
    [
      "namespace Geometry\nprivate theorem «match» : True := trivial\nend Geometry",
      "Geometry.match: no axioms",
    ],
    [
      "module\npublic section PublicSection\nend PublicSection\nnamespace Geometry\ntheorem «match» : True := trivial\nend Geometry",
      "Geometry.match: no axioms",
    ],
  ] as const) {
    expect(
      await inspectFormalArtifact({
        ...artifact,
        source,
        axiom_report,
        declaration: "Geometry.match",
      }),
    ).toBeNull();
  }
  for (const axiom_report of [
    "'calibration_aux' depends on axioms: []",
    "another_theorem: calibration",
    "no checked declaration; expected calibration",
  ]) {
    expect(await inspectFormalArtifact({ ...artifact, axiom_report })).toBeNull();
  }
  for (const source of [
    "theorem Geometry.Parity.calibration' : True := trivial",
    "namespace Geometry.Parity\n@[simp]theorem\n  calibration' : True := trivial\nend Geometry.Parity",
    "namespace Geometry\nsection Local\nnamespace Parity\n@[simp] theorem calibration' : True := trivial\nend Parity\nend Local\nend Geometry",
    "namespace Other\nlemma _root_.Geometry.Parity.calibration' : True := trivial\nend Other",
  ]) {
    expect(
      await inspectFormalArtifact({
        ...artifact,
        source,
        declaration: "Geometry.Parity.calibration'",
        axiom_report:
          "'Geometry.Parity.calibration'' depends on axioms: [propext, Classical.choice]",
      }),
    ).toMatch(/^sha256:[a-f0-9]{64}$/);
  }
});
