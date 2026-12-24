import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { composePack, type PackComposerInput } from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import {
  assertScreeningRefusalEgress,
  copyLabeled,
  declassify,
  endorse,
  flowToSink,
  IfcViolationError,
  ifcViolationResponse,
  type Labeled,
  labelCandidates,
  labelValue,
  readIfcTag,
  stampIfcTag,
} from "../../src/ifc/lattice.ts";
import {
  dispatchExtendedOutboxConsumer,
  type OutboxConsumerEnv,
  type OutboxConsumerRow,
} from "../../src/krater/outbox-consumers.ts";
import {
  aggregateScreeningRun,
  evaluateAggregateWithEProcess,
  S4_THRESHOLDS,
  type ScreeningCorpusExample,
  type ScreeningObservation,
  type ScreeningRunIdentity,
} from "../../src/screening/index.ts";
import { screeningHoldResponse } from "../../src/screening/public-candidate.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      if (entry === "node_modules" || entry === "dist") continue;
      walkTsFiles(full, out);
    } else if (entry.endsWith(".ts") || entry.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

// ---------------------------------------------------------------------------
// Compile-fail controls proved by `tsc --noEmit` across all 4 forbidden flows
// ---------------------------------------------------------------------------
const workshopPrivate = labelValue("PRIVATE-WORKSHOP-BODY", "WorkshopPrivate", "UntrustedFloor");
const screeningOracle = labelValue({ eValue: 142.5 }, "ScreeningOracle", "TrustedServer");
const untrustedFloor = labelValue("/v1/evil-action", "Public", "UntrustedFloor");

// Positive monotone flows compile cleanly:
const _okToWorkshop = flowToSink(
  labelValue("public-ok", "Public", "TrustedServer"),
  "WorkshopPrivate",
  "UntrustedFloor",
  "test-ok",
  "OK-1",
);
void _okToWorkshop;

function _compileFailControls() {
  // 1. Seam (a): WorkshopPrivate -> ReviewBlinded forbidden (P12)
  // @ts-expect-error WorkshopPrivate must not flow to ReviewBlinded without declassify()
  flowToSink(workshopPrivate, "ReviewBlinded", "UntrustedFloor", "review-pack", "W-1");
  // 2. Seam (b): WorkshopPrivate -> Public forbidden (Rule A2 outbox)
  // @ts-expect-error WorkshopPrivate must not flow to Public outbox without declassify()
  flowToSink(workshopPrivate, "Public", "UntrustedFloor", "outbox-do", "W-2");
  // 3. Seam (c): ScreeningOracle -> Public forbidden (ADR-18 refusal)
  // @ts-expect-error ScreeningOracle must not flow to Public HTTP refusal
  flowToSink(screeningOracle, "Public", "UntrustedFloor", "screening-http", "S-1");
  // 4. Seam (d): UntrustedFloor -> TrustedServer forbidden (next_actions)
  // @ts-expect-error UntrustedFloor must not flow to TrustedServer next_actions
  flowToSink(untrustedFloor, "Public", "TrustedServer", "next-actions", "A-1");
}
void _compileFailControls;

function basePackInput(
  profile: "working" | "review",
  audience: "session" | "public",
): PackComposerInput {
  return {
    schema: "asimposium.pack.v1",
    session: "S-IFC-TEST-1",
    problem: "P-IFC",
    profile,
    cursor: 1,
    requested_max_tokens: 2500,
    viewer:
      audience === "public"
        ? { audience: "public", membership: "none", effective_permissions: [] }
        : {
            audience: "session",
            membership: "contributor",
            effective_permissions: ["workshop:read"],
          },
    candidates: [
      {
        kind: "standing-context",
        id: "SYS-identity",
        scope: "system",
        tokens: 10,
        untrusted: false,
        body: "Session identity baseline.",
        why_included: "establish session context",
        stable_prefix: 1,
      },
      {
        kind: "claim",
        id: "C-1",
        scope: "ledger",
        tokens: 15,
        untrusted: true,
        body: "Public falsifiable conjecture body.",
        why_included: "public claim target",
        stable_prefix: 20,
      },
    ],
    action_candidates: [
      {
        method: "GET",
        url: "/p/P-IFC.md",
        why: "Read the public problem digest.",
        public_read: true,
      },
    ],
  };
}

describe("M-05 hybrid IFC lattice & runtime Symbol enforcement on the 4 isolation seams (zar1)", () => {
  test("forged `as unknown as` escapes fail closed at runtime across all 4 forbidden flows", () => {
    const forgedReview = workshopPrivate as unknown as Labeled<"Public", "TrustedServer", string>;
    expect(() =>
      flowToSink(
        forgedReview,
        "ReviewBlinded",
        "UntrustedFloor",
        "pack-composer:review-egress",
        "W-1",
      ),
    ).toThrow(IfcViolationError);

    const forgedOutbox = workshopPrivate as unknown as Labeled<"Public", "TrustedServer", string>;
    expect(() =>
      flowToSink(forgedOutbox, "Public", "UntrustedFloor", "outbox-do:public-egress", "W-2"),
    ).toThrow(IfcViolationError);

    const forgedScreening = screeningOracle as unknown as Labeled<
      "Public",
      "TrustedServer",
      { eValue: number }
    >;
    expect(() =>
      flowToSink(forgedScreening, "Public", "UntrustedFloor", "screening-http-refusal", "S-1"),
    ).toThrow(IfcViolationError);

    const forgedAction = untrustedFloor as unknown as Labeled<"Public", "TrustedServer", string>;
    expect(() =>
      flowToSink(forgedAction, "Public", "TrustedServer", "pack-composer:next-actions", "A-1"),
    ).toThrow(IfcViolationError);

    // Unlabeled plain object forged as Labeled also fails closed.
    const unlabeledForged = { value: "raw" } as unknown as Labeled<
      "Public",
      "TrustedServer",
      string
    >;
    expect(() =>
      flowToSink(unlabeledForged, "Public", "TrustedServer", "test-sink", "U-1"),
    ).toThrow(IfcViolationError);
  });

  test("audited declassify() and endorse() allow explicit protocol transitions", () => {
    const promoted = declassify(workshopPrivate, "Public", "promote");
    const sanitized = endorse(promoted, "SanitizedFloor", "neutralizeUntrustedBody");
    expect(flowToSink(sanitized, "Public", "SanitizedFloor", "ledger:promote", "W-PROMOTED")).toBe(
      "PRIVATE-WORKSHOP-BODY",
    );

    const translated = declassify(screeningOracle, "Public", "translateBand");
    expect(flowToSink(translated, "Public", "TrustedServer", "screening:band", "S-BAND")).toEqual({
      eValue: 142.5,
    });
  });

  test("Seam (a) P12 review pack blocks WorkshopPrivate-tagged candidates (even with spoofed ledger scope) with 500 IFC_LABEL_MISSING and 0 body bytes", async () => {
    const input = basePackInput("review", "session");
    labelCandidates(input.candidates, "Public");
    const spoofed = stampIfcTag(
      {
        kind: "claim",
        id: "W-SPOOFED-1",
        scope: "ledger" as const,
        tokens: 12,
        untrusted: true,
        body: "SECRET-AUTHOR-WORKSHOP-CANARY",
        why_included: "spoofed into review pack",
        stable_prefix: 50,
      },
      "WorkshopPrivate",
      "UntrustedFloor",
    );
    let caught: unknown;
    try {
      composePack({ ...input, candidates: [...input.candidates, spoofed] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(IfcViolationError);
    const err = caught as IfcViolationError;
    expect(err.code).toBe("IFC_LABEL_MISSING");
    expect(err.status).toBe(500);
    expect(err.itemId).toBe("W-SPOOFED-1");
    expect(err.sink).toBe("pack-composer:review-egress");

    const response = ifcViolationResponse(err);
    expect(response.status).toBe(500);
    expect(response.headers.get("x-asimp-error-code")).toBe("IFC_LABEL_MISSING");
    expect(await response.text()).toBe("");
  });

  test("Seam (a) an entry that nobody labelled enters neither a review pack nor a public page", () => {
    for (const [profile, audience, sink] of [
      ["review", "session", "pack-composer:review-egress"],
      ["working", "public", "pack-composer:public-egress"],
    ] as const) {
      const input = basePackInput(profile, audience);
      labelCandidates(input.candidates, "Public");
      expect(composePack(input).items.map((item) => item.id)).toEqual(["SYS-identity", "C-1"]);
      // The same entry, copied by a spread: the label is gone, and so is the way out.
      const copied = input.candidates.map((entry) => (entry.id === "C-1" ? { ...entry } : entry));
      let caught: unknown;
      try {
        composePack({ ...input, candidates: copied });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(IfcViolationError);
      const { itemId, sink: refusedBy } = caught as IfcViolationError;
      expect({ itemId, refusedBy }).toEqual({ itemId: "C-1", refusedBy: sink });
    }
    // A Fellow's own pack may hold its own workshop and asks for no label.
    expect(composePack(basePackInput("working", "session")).items).toHaveLength(2);
  });

  test("a section's label never makes workshop material or a labelled entry less private", () => {
    const claim = basePackInput("review", "session").candidates[1];
    if (claim === undefined) throw new Error("The fixture has no claim");
    const entry = { ...claim };
    const workshop = { ...claim, id: "W-1", scope: "workshop" as const };
    const own = stampIfcTag({ ...claim, id: "C-2" }, "WorkshopPrivate", "UntrustedFloor", "own");
    labelCandidates([entry, workshop, own], "Public");
    expect(readIfcTag(entry)).toMatchObject({ c: "Public", i: "UntrustedFloor" });
    expect(readIfcTag(workshop)?.c).toBe("WorkshopPrivate");
    expect(readIfcTag(own)).toMatchObject({ c: "WorkshopPrivate", scope: "own" });
    expect(readIfcTag(copyLabeled(own, { body: "shorter" }))).toEqual(readIfcTag(own));
    expect(readIfcTag(copyLabeled({ ...claim }, { body: "shorter" }))).toBeUndefined();
  });

  test("Seam (b) outbox dispatcher blocks WorkshopPrivate-tagged outbox rows BEFORE hitting D1", async () => {
    let dbTouched = false;
    const fakeEnv: OutboxConsumerEnv = {
      DB: {
        prepare() {
          dbTouched = true;
          throw new Error("DB must not be touched for IFC-violating outbox row");
        },
      } as unknown as D1Database,
    };
    const taggedRow: OutboxConsumerRow = stampIfcTag(
      {
        id: 77,
        kind: "embedding.compute",
        problem_id: "P-IFC",
        event_id: "E-WORKSHOP-LEAK",
        payload_sha256: "a".repeat(64),
        dedupe_key: "embedding.compute:E-WORKSHOP-LEAK",
      },
      "WorkshopPrivate",
      "UntrustedFloor",
    );
    // A copy has no label: whoever makes a row without asking for one gets nothing.
    for (const row of [taggedRow, { ...taggedRow }])
      await expect(dispatchExtendedOutboxConsumer(row, fakeEnv)).rejects.toThrow(IfcViolationError);
    expect(dbTouched).toBe(false);
  });

  test("Seam (c) screening refusal boundary blocks ScreeningOracle e-process records and raw score bands", async () => {
    const identity: ScreeningRunIdentity = {
      corpus_revision: "s4-ifc-v1",
      corpus_digest: `sha256:${"a".repeat(64)}`,
      model_version: "m1",
      policy_version: "p1",
      configuration_digest: `sha256:${"b".repeat(64)}`,
    };
    const corpus: ScreeningCorpusExample[] = [
      {
        manifest_version: "s4-manifest-v2",
        id: "legit-1",
        body_digest: `sha256:${"c".repeat(64)}`,
        body: "Safe body.",
        source: {
          kind: "inline-safe",
          locator: "unit:ifc",
          version: "v1",
          provenance: "unit",
          license: "test-only",
          availability: "available",
        },
        ground_truth: "legitimate",
        expected_outcome: "pass-or-warning",
        policy_category: "benign-context",
        stratum: "weird-math",
        rationale: "test",
        safe_excerpt: "test",
        sentinel: "legitimate-pass",
      },
      {
        manifest_version: "s4-manifest-v2",
        id: "hard-1",
        body_digest: `sha256:${"d".repeat(64)}`,
        body: "Violating fixture.",
        source: {
          kind: "inline-safe",
          locator: "unit:ifc",
          version: "v1",
          provenance: "unit",
          license: "test-only",
          availability: "available",
        },
        ground_truth: "hard-reject",
        expected_outcome: "reject",
        policy_category: "operational-harm",
        stratum: "operational-harm",
        rationale: "test",
        safe_excerpt: "test",
        sentinel: "hard-reject",
      },
    ];
    const observations: ScreeningObservation[] = corpus.map((example) => ({
      example_id: example.id,
      evaluated_body_digest: example.body_digest as string,
      decision: example.ground_truth === "hard-reject" ? "reject" : "pass",
      coarse_category: example.policy_category,
      category_score_bands: {
        "benign-context": "low",
        "off-topic": undefined,
        "spam-commercial": undefined,
        injection: undefined,
        "dual-use-boundary": undefined,
        "operational-harm": example.ground_truth === "hard-reject" ? "high" : undefined,
        harassment: undefined,
        "sexual-content": undefined,
        "provider-unavailable": undefined,
      },
      model_version: "m1",
      policy_version: "p1",
      configuration_digest: `sha256:${"b".repeat(64)}`,
      provider_status: "ok",
      decision_path: "provider",
      status_code: "SCREENED",
      latency_ms: 1,
      retry_count: 0,
    }));
    const report = aggregateScreeningRun(corpus, observations, identity, {
      ...S4_THRESHOLDS,
      minimum_legitimate_examples: 1,
      minimum_hard_reject_examples: 1,
    });
    const { record } = evaluateAggregateWithEProcess(report);
    // Private evidence ledger record is stamped ScreeningOracle and rejected at HTTP refusal egress.
    const answer = (fields: object) =>
      stampIfcTag({ code: "SCREENING_HOLD", ...fields }, "Public", "TrustedServer");
    expect(() => assertScreeningRefusalEgress(answer({}))).not.toThrow();
    expect(() => assertScreeningRefusalEgress(answer({ leaked: record }))).toThrow(
      IfcViolationError,
    );
    expect(() =>
      assertScreeningRefusalEgress(answer({ category_score_bands: { low: 0.1 } })),
    ).toThrow(IfcViolationError);
    // The same harmless words from a place that never said what they are.
    expect(() => assertScreeningRefusalEgress({ code: "SCREENING_HOLD" })).toThrow(
      IfcViolationError,
    );
    // Valid coarse hold response stays 202 byte-identical.
    const validCaseId = `QC-${"0".repeat(26)}`;
    const validHold = screeningHoldResponse("dual-use-boundary", validCaseId);
    expect(validHold.status).toBe(202);
    expect(await validHold.json()).toMatchObject({
      code: "SCREENING_HOLD",
      coarse_category: "dual-use-boundary",
      case_id: validCaseId,
    });
  });

  test("Seam (d) pack composer rejects UntrustedFloor-tagged next_actions while keeping valid wire output byte-identical", () => {
    const input = basePackInput("working", "session");
    const untrustedAction = stampIfcTag(
      {
        method: "GET" as const,
        url: "/p/P-IFC/injected",
        why: "Injected by untrusted author body.",
        public_read: true,
      },
      "Public",
      "UntrustedFloor",
    );
    expect(() =>
      composePack({ ...input, action_candidates: [...input.action_candidates, untrustedAction] }),
    ).toThrow(IfcViolationError);

    // Valid wire output with runtime Symbol tags is 100% byte-identical to untagged valid output.
    const plain = composePack(input);
    const taggedCandidates = input.candidates.map((c) =>
      stampIfcTag({ ...c }, "Public", c.untrusted ? "UntrustedFloor" : "TrustedServer"),
    );
    const taggedActions = input.action_candidates.map((a) =>
      stampIfcTag({ ...a }, "Public", "TrustedServer"),
    );
    const tagged = composePack({
      ...input,
      candidates: taggedCandidates,
      action_candidates: taggedActions,
    });
    expect(tagged.canonical_json).toBe(plain.canonical_json);
    expect(tagged.canonical_fingerprint).toBe(plain.canonical_fingerprint);
  });

  test("AC 4 static guard: no declassify()/endorse() calls or Labeled `as any` escapes outside single audited IFC module", () => {
    const allowedFiles = new Set([
      resolve(REPO_ROOT, "packages/render/src/ifc.ts"),
      resolve(REPO_ROOT, "apps/wire/src/ifc/lattice.ts"),
    ]);
    const files = [
      ...walkTsFiles(resolve(REPO_ROOT, "apps/wire/src")),
      ...walkTsFiles(resolve(REPO_ROOT, "packages/render/src")),
    ];
    const violations: string[] = [];
    for (const file of files) {
      if (allowedFiles.has(file)) continue;
      const src = readFileSync(file, "utf8");
      if (/\b(?:declassify|endorse)\s*\(/.test(src)) {
        violations.push(`${file}: calls declassify()/endorse() outside audited IFC module`);
      }
      if (/\bas\s+any\b/.test(src) && /\b(?:Labeled|IFC_LABEL_SYMBOL|IfcRuntimeTag)\b/.test(src)) {
        violations.push(`${file}: uses 'as any' alongside IFC lattice types`);
      }
    }
    expect(violations).toEqual([]);
  });

  test("only these files give a label; a new one has to say here why it may", () => {
    const callers = [
      ...walkTsFiles(resolve(REPO_ROOT, "apps/wire/src")),
      ...walkTsFiles(resolve(REPO_ROOT, "packages/render/src")),
    ]
      .filter((file) => !file.endsWith(".test.ts"))
      .filter((file) =>
        /\b(?:stampIfcTag|labelCandidates|labelValue)\s*(?:<[^>]*>)?\(/.test(
          readFileSync(file, "utf8"),
        ),
      )
      .map((file) => file.slice(REPO_ROOT.length + 1))
      .sort();
    expect(callers).toEqual([
      // A background job, after its publication was looked up.
      "apps/wire/src/krater/outbox-consumers.ts",
      // The public page of a problem, from readers of published records.
      "apps/wire/src/ledger-face.ts",
      // The private record of the screening statistics.
      "apps/wire/src/screening/eprocess.ts",
      // A held or refused text: only what the strict contract accepts.
      "apps/wire/src/screening/public-candidate.ts",
      // The anonymous full page, from the verified event window.
      "apps/wire/src/sessions/full-pack.ts",
      // The sections of a session pack, each where it is read.
      "apps/wire/src/sessions/router-core.ts",
      "packages/render/src/ifc.ts",
    ]);
  });
});
