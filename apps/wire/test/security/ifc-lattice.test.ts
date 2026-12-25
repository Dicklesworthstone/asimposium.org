import { describe, expect, spyOn, test } from "bun:test";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  composePack,
  type PackActionCandidate,
  type PackCandidate,
  type PackComposerInput,
} from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import { stampIfcTag } from "../../../../packages/render/src/ifc.ts";
import { createApp } from "../../src/app.ts";
import type { Env } from "../../src/env.ts";
import {
  assertPackActionIntegrityIfc,
  assertPackCandidateIfc,
  assertScreeningRefusalEgress,
  copyLabeled,
  declassify,
  endorse,
  flowToSink,
  IfcViolationError,
  ifcViolationResponse,
  type Labeled,
  labelActions,
  labelCandidates,
  labelPrivate,
  labelValue,
  readIfcTag,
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
import {
  screeningHoldResponse,
  screenPublicCandidate,
} from "../../src/screening/public-candidate.ts";
import { screenPromotionWithWorkersAI } from "../../src/screening/workers-ai.ts";
import { LATTICE_FILES, labelUse } from "../support/label-census.ts";
import { PROBLEM, problemWithWork } from "../support/problem-with-work.ts";
import { publicationContextFixture, SPONSOR } from "../support/publication-context.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");
/** The Fellow whose packs are composed here, and another one. */
const READER = "F-READER";
const OTHER = "F-OTHER";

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
  // Each way down or up begins at one place, and no other value may take it.
  // @ts-expect-error A score of the screen is not made public by a Fellow's promotion
  declassify(screeningOracle, "promote");
  // @ts-expect-error A Fellow's draft is not made public as a coarse category
  declassify(workshopPrivate, "translateBand");
  // @ts-expect-error A server value has no way up
  endorse(screeningOracle, "verifiedProjection");
}
void _compileFailControls;

function refusal(attempt: () => unknown): Pick<IfcViolationError, "itemId" | "sink"> | undefined {
  try {
    attempt();
  } catch (error) {
    if (!(error instanceof IfcViolationError)) throw error;
    return { itemId: error.itemId, sink: error.sink };
  }
  return undefined;
}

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
            reader: { fellow: READER },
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
    action_candidates: labelActions([
      {
        method: "GET",
        url: "/p/P-IFC.md",
        why: "Read the public problem digest.",
        public_read: true,
      },
    ]),
  };
}

/** The same request with the labels that the readers of published records give. */
function publishedInput(...of: Parameters<typeof basePackInput>): PackComposerInput {
  const input = basePackInput(...of);
  labelCandidates(input.candidates, "Public");
  return input;
}

const CLAIM: PackCandidate = {
  kind: "claim",
  id: "X-1",
  scope: "ledger",
  tokens: 12,
  untrusted: true,
  body: "SECRET-CANARY",
  why_included: "one more entry",
  stable_prefix: 50,
};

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

  test("each way of declassify() and endorse() begins at one label and leaves its name", () => {
    const promoted = declassify(workshopPrivate, "promote");
    const sanitized = endorse(promoted, "neutralizeUntrustedBody");
    expect(flowToSink(sanitized, "Public", "SanitizedFloor", "ledger:promote", "W-PROMOTED")).toBe(
      "PRIVATE-WORKSHOP-BODY",
    );
    expect(readIfcTag(sanitized)?.via).toBe("promote neutralizeUntrustedBody");
    expect(readIfcTag(endorse(promoted, "verifiedProjection"))).toEqual({
      c: "Public",
      i: "VerifiedProjection",
      via: "promote verifiedProjection",
    });

    const translated = declassify(screeningOracle, "translateBand");
    expect(flowToSink(translated, "Public", "TrustedServer", "screening:band", "S-BAND")).toEqual({
      eValue: 142.5,
    });

    // The same refusals as in _compileFailControls, when the compiler was talked out of them.
    const oracle = screeningOracle as unknown as Labeled<"WorkshopPrivate", "UntrustedFloor", 1>;
    const draft = workshopPrivate as unknown as Labeled<"ScreeningOracle", "TrustedServer", 1>;
    const plain = { value: 1 } as unknown as typeof oracle;
    for (const [sink, attempt] of [
      ["ifc:declassify:promote", () => declassify(oracle, "promote")],
      ["ifc:declassify:promote", () => declassify(plain, "promote")],
      ["ifc:declassify:translateBand", () => declassify(draft, "translateBand")],
      ["ifc:declassify:toString", () => declassify(oracle, "toString" as "promote")],
      ["ifc:endorse:verifiedProjection", () => endorse(oracle, "verifiedProjection")],
      ["ifc:endorse:neutralizeUntrustedBody", () => endorse(plain, "neutralizeUntrustedBody")],
      ["ifc:endorse:toString", () => endorse(oracle, "toString" as "verifiedProjection")],
    ] as const)
      expect(refusal(attempt)?.sink).toBe(sink);
  });

  test("Seam (a) P12 review pack blocks WorkshopPrivate-tagged candidates (even with spoofed ledger scope) with 500 IFC_LABEL_MISSING and 0 body bytes", async () => {
    const input = publishedInput("review", "session");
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

  const PACKS = [
    ["working", "public", "pack-composer:public-egress"],
    ["review", "session", "pack-composer:review-egress"],
    ["working", "session", "pack-composer:session-egress"],
  ] as const;

  test("Seam (a) an entry that nobody labelled enters no pack at all", () => {
    for (const [profile, audience, sink] of PACKS) {
      const input = publishedInput(profile, audience);
      expect(composePack(input).items.map((item) => item.id)).toEqual(["SYS-identity", "C-1"]);
      // The same entry, copied by a spread: the label is gone, and so is the way out.
      const copied = input.candidates.map((entry) => (entry.id === "C-1" ? { ...entry } : entry));
      expect(refusal(() => composePack({ ...input, candidates: copied }))).toEqual({
        itemId: "C-1",
        sink,
      });
    }
  });

  test("Seam (a) a pack takes private work of its own Fellow only, and a review its own target", () => {
    const target = "C-7@2";
    for (const [label, scope, ...takes] of [
      ["Public", undefined, "public", "review", "working"],
      ["ReviewBlinded", undefined, "review", "working"],
      ["ReviewBlinded", target, "review", "working"],
      ["ReviewBlinded", "C-7@1"],
      ["WorkshopPrivate", READER, "working"],
      ["WorkshopPrivate", OTHER],
      ["WorkshopPrivate", undefined],
      ["ScreeningOracle", undefined],
      ["ScreeningOracle", READER],
    ] as const)
      for (const [profile, audience, sink] of PACKS) {
        const input = publishedInput(profile, audience);
        const entry = stampIfcTag({ ...CLAIM }, label, "UntrustedFloor", scope);
        const pack = {
          ...input,
          viewer: {
            ...input.viewer,
            ...(audience === "session" ? { reader: { fellow: READER, target } } : {}),
          },
          candidates: [...input.candidates, entry],
        };
        const name = audience === "public" ? "public" : profile;
        expect(
          refusal(() => composePack(pack)),
          `${label} of ${scope} in ${name}`,
        ).toEqual(
          (takes as readonly string[]).includes(name) ? undefined : { itemId: "X-1", sink },
        );
      }
  });

  test("a malformed label is as good as none, and says nothing about the entry", () => {
    const symbol = Object.getOwnPropertySymbols(
      stampIfcTag({}, "Public", "TrustedServer"),
    )[0] as symbol;
    for (const forged of [
      "Public",
      null,
      {},
      { c: "Public" },
      { c: "toString", i: "TrustedServer" },
      { c: "Public", i: "constructor" },
      { c: "Public", i: "TrustedServer", scope: 1 },
      { c: "Public", i: "TrustedServer", via: {} },
    ]) {
      const entry = { ...CLAIM, [symbol]: forged };
      for (const [profile, audience, sink] of PACKS) {
        const input = publishedInput(profile, audience);
        expect(
          refusal(() => composePack({ ...input, candidates: [...input.candidates, entry] })),
        ).toEqual({ itemId: "X-1", sink });
      }
      const action = { method: "GET", url: "/a", why: "A", public_read: true, [symbol]: forged };
      expect(refusal(() => assertPackActionIntegrityIfc(action, "A-1"))?.itemId).toBe("A-1");
      expect(refusal(() => assertScreeningRefusalEgress({ [symbol]: forged }, "R-1"))?.itemId).toBe(
        "R-1",
      );
      const labeled = { [symbol]: forged, value: 1 } as unknown as typeof untrustedFloor;
      expect(
        refusal(() => flowToSink(labeled, "Public", "UntrustedFloor", "sink", "V-1"))?.itemId,
      ).toBe("V-1");
    }
  });

  test("a section's label never makes workshop material or a labelled entry less private", () => {
    const entry = { ...CLAIM };
    const workshop = { ...CLAIM, id: "W-1", scope: "workshop" as const };
    const mine = { ...workshop, id: "W-2" };
    const own = stampIfcTag({ ...CLAIM, id: "C-2" }, "WorkshopPrivate", "UntrustedFloor", READER);
    labelCandidates([entry, workshop, own], "Public", "C-1@1");
    labelCandidates([mine], "WorkshopPrivate", READER);
    expect(readIfcTag(entry)).toEqual({ c: "Public", i: "UntrustedFloor", scope: "C-1@1" });
    // Workshop material in a section that names no owner belongs to nobody's pack.
    expect(readIfcTag(workshop)).toEqual({ c: "WorkshopPrivate", i: "UntrustedFloor" });
    expect(readIfcTag(mine)).toMatchObject({ c: "WorkshopPrivate", scope: READER });
    expect(readIfcTag(own)).toMatchObject({ c: "WorkshopPrivate", scope: READER });
    expect(readIfcTag(copyLabeled(own, { body: "shorter" }))).toEqual(readIfcTag(own));
    expect(readIfcTag(copyLabeled({ ...CLAIM }, { body: "shorter" }))).toBeUndefined();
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
    for (const leak of [
      { category_score_bands: { low: 0.1 } },
      { bands: { low: 0.1 } },
      { cases: [{ notes: [[{ eValue: 3 }]] }] },
      { cases: [["harmless", [record]]] },
      { cases: [labelPrivate({ note: "A draft." }, "WorkshopPrivate", READER)] },
    ])
      expect(
        refusal(() => assertScreeningRefusalEgress(answer(leak), "QC-1")),
        JSON.stringify(Object.keys(leak)),
      ).toEqual({ itemId: "QC-1", sink: "screening-http-refusal" });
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

  test("Seam (c) the text that the screen reads and the scores that it gives are both private", async () => {
    const f = await publicationContextFixture();
    const text = f.input();
    let read: unknown;
    let observation: Awaited<ReturnType<typeof screenPromotionWithWorkersAI>> | undefined;
    await screenPublicCandidate(
      async (input) => {
        read = readIfcTag(input);
        observation = await screenPromotionWithWorkersAI(undefined, input);
        return observation;
      },
      { DB: f.db } as unknown as Env,
      text,
      { sponsorId: SPONSOR, route: "hypotheses" },
    );
    expect(read).toEqual({ c: "WorkshopPrivate", i: "UntrustedFloor", scope: text.fellowId });
    expect(readIfcTag(observation)?.c).toBe("ScreeningOracle");
    expect(readIfcTag(observation?.category_score_bands)?.c).toBe("ScreeningOracle");
    // So neither can stand in an answer, not even under a harmless name.
    for (const inner of [observation, observation?.category_score_bands])
      expect(
        refusal(() =>
          assertScreeningRefusalEgress(stampIfcTag({ note: inner }, "Public", "TrustedServer")),
        )?.sink,
      ).toBe("screening-http-refusal");
  });

  test("Seam (d) only an action that the server labelled is suggested", () => {
    const action: PackActionCandidate = {
      method: "GET",
      url: "/p/P-IFC/injected",
      why: "Injected by an author's body.",
      public_read: true,
    };
    const sink = "pack-composer:next-actions";
    for (const [profile, audience] of PACKS) {
      const input = publishedInput(profile, audience);
      const withAction = (one: PackActionCandidate) =>
        composePack({ ...input, action_candidates: [...input.action_candidates, one] });
      const labeled = (one: PackActionCandidate) => {
        labelActions([one]);
        return one;
      };
      expect(withAction(labeled({ ...action })).canonical_json).toContain(action.url);
      for (const unfit of [
        { ...action },
        stampIfcTag({ ...action }, "Public", "UntrustedFloor"),
        stampIfcTag({ ...action }, "Public", "SanitizedFloor"),
        stampIfcTag({ ...action }, "WorkshopPrivate", "TrustedServer", READER),
      ])
        expect(refusal(() => withAction(unfit))).toEqual({ itemId: action.url, sink });
      // An action of a session is left out of a public page, whatever its label is.
      const signedIn = labeled({ ...action, public_read: false });
      expect(withAction(signedIn).canonical_json.includes(action.url)).toBe(audience === "session");
    }
  });

  test("a label changes no byte of what is sent", () => {
    const published = publishedInput("working", "session");
    const owned = basePackInput("working", "session");
    labelCandidates(owned.candidates, "WorkshopPrivate", READER);
    const blinded = basePackInput("working", "session");
    labelCandidates(blinded.candidates, "ReviewBlinded");
    const plain = composePack(published);
    for (const input of [owned, blinded]) {
      expect(JSON.stringify(input)).toBe(JSON.stringify(published));
      expect(composePack(input).canonical_json).toBe(plain.canonical_json);
      expect(composePack(input).canonical_fingerprint).toBe(plain.canonical_fingerprint);
    }
    expect(plain.canonical_json).not.toContain(READER);
  });

  test("the checks of one pack take less than ten microseconds", () => {
    const entries = labelCandidates(
      Array.from({ length: 60 }, (_, at) => ({ ...CLAIM, id: `C-${at}` })),
      "WorkshopPrivate",
      READER,
    );
    const actions = labelActions(
      Array.from({ length: 6 }, () => ({ url: "/a", why: "A", public_read: false })),
    );
    const reader = { fellow: READER };
    let best = Number.POSITIVE_INFINITY;
    // The fastest of many rounds: another process can only make a round slower.
    for (let round = 0; round < 200; round += 1) {
      const started = performance.now();
      for (let pack = 0; pack < 50; pack += 1) {
        for (const entry of entries)
          assertPackCandidateIfc(entry, "working", "session", entry.id, reader);
        for (const action of actions) assertPackActionIntegrityIfc(action, "A-1");
      }
      best = Math.min(best, ((performance.now() - started) * 1_000) / 50);
    }
    expect(best).toBeLessThan(10);
  });
});

describe("what a reader gets when a label is missing or wrong (zar1)", () => {
  async function site(options: Parameters<typeof problemWithWork>[0] = {}) {
    const work = await problemWithWork(options);
    const app = createApp({ createEnrollmentStore: () => work.enrollmentStore });
    const env = {
      ...work.env,
      STOA_ORIGIN: "https://a.asimposium.org",
      AGORA_ORIGIN: "https://asimposium.org",
      ENROLLMENT_REPLAY_KEY: Buffer.alloc(32, 7).toString("base64url"),
    };
    const ctx = { waitUntil: () => undefined, passThroughOnException: () => undefined };
    /** The answer, and what the Worker logged about a violation. */
    const read = async (path: string, db: D1Database = work.env.DB) => {
      const logged = spyOn(console, "error").mockImplementation(() => {});
      try {
        const request = new Request(`https://a.asimposium.org${path}`);
        if (path.startsWith("/v1/")) request.headers.set("authorization", `Bearer ${work.token}`);
        const answer = await app.fetch(request, { ...env, DB: db }, ctx as never);
        return {
          status: answer.status,
          code: answer.headers.get("x-asimp-error-code"),
          body: await answer.text(),
          violations: logged.mock.calls.filter(([what]) => String(what).startsWith("[ifc]")),
        };
      } finally {
        logged.mockRestore();
      }
    };
    return { work, read };
  }

  /** The database, but each private row that a query names a Fellow for belongs to another one:
   * what a reader would get from a query that forgot to ask for its own Fellow. */
  function withForeignRows(db: D1Database, fellowId: string): D1Database {
    const foreign = (row: unknown) =>
      row !== null && typeof row === "object" && "fellow_id" in row
        ? { ...row, fellow_id: fellowId }
        : row;
    return {
      ...db,
      prepare: (sql: string) => {
        const statement = db.prepare(sql);
        if (!/^\s*SELECT\b[\s\S]*\bworkshop_objects\b/i.test(sql)) return statement;
        return {
          ...statement,
          bind: (...values: unknown[]) => {
            const bound = statement.bind(...values);
            return {
              ...bound,
              all: async () => {
                const answer = await bound.all();
                return { ...answer, results: answer.results.map(foreign) };
              },
            };
          },
        };
      },
    } as unknown as D1Database;
  }

  test("a private row of another Fellow ends the session pack with an empty 500", async () => {
    const { work, read } = await site();
    const path = `${work.mine}/pack?profile=working&max_tokens=8000`;
    const own = await read(path);
    expect(own.status, own.body.slice(0, 300)).toBe(200);
    expect(own.body).toContain("A draft");
    expect(own.violations).toEqual([]);

    const foreign = await read(path, withForeignRows(work.env.DB, work.peer.binding.fellowId));
    expect(foreign).toEqual({
      status: 500,
      code: "IFC_LABEL_MISSING",
      body: "",
      violations: [
        [
          "[ifc] boundary violation blocked",
          {
            code: "IFC_LABEL_MISSING",
            item_id: expect.stringMatching(/^W-[0-9A-Z]+$/),
            sink: "pack-composer:session-egress",
          },
        ],
      ],
    });
  }, 60_000);

  test("a violation on a public page is the same empty 500, with item and sink in the log", async () => {
    let armed = false;
    const { read } = await site({
      beforeRead: async () => {
        if (armed) throw new IfcViolationError("C-1", "pack-composer:public-egress");
      },
    });
    armed = true;
    for (const path of [`/p/${PROBLEM}.md`, `/p/${PROBLEM}.json`, `/p/${PROBLEM}/full.md`])
      expect(await read(path), path).toEqual({
        status: 500,
        code: "IFC_LABEL_MISSING",
        body: "",
        violations: [
          [
            "[ifc] boundary violation blocked",
            { code: "IFC_LABEL_MISSING", item_id: "C-1", sink: "pack-composer:public-egress" },
          ],
        ],
      });
  }, 60_000);
});

describe("who may give a label (zar1)", () => {
  const productFiles = () =>
    [
      ...walkTsFiles(resolve(REPO_ROOT, "apps/wire/src")),
      ...walkTsFiles(resolve(REPO_ROOT, "packages/render/src")),
    ]
      .filter((file) => !file.endsWith(".test.ts"))
      .map((file) => file.slice(REPO_ROOT.length + 1));

  test("nobody but the lattice lowers a label, and every file that gives one stands here", () => {
    const calls: Record<string, unknown> = {};
    const problems: string[] = [];
    const files = productFiles();
    expect(files).toEqual(expect.arrayContaining([...LATTICE_FILES]));
    for (const file of files) {
      const use = labelUse(file, readFileSync(resolve(REPO_ROOT, file), "utf8"));
      problems.push(...use.problems);
      if (Object.keys(use.calls).length > 0) calls[file] = use.calls;
    }
    expect(problems).toEqual([]);
    // A new line here has to say why the file may give this label.
    expect(calls).toEqual({
      // The sponsor's instruction is shown to its own Fellow; the action only names the notice.
      "apps/wire/src/directives/active.ts": { labelActions: 1 },
      // A background job, after its publication was looked up.
      "apps/wire/src/krater/outbox-consumers.ts": { labelPublished: 1 },
      "apps/wire/src/krater/outbox-do.ts": { labelOutboxRow: 1 },
      // The public page of a problem, from readers of published records.
      "apps/wire/src/ledger-face.ts": { labelActions: 1, labelCandidates: 1 },
      // What goes to the screen, what comes back, and its statistics: all private.
      "apps/wire/src/screening/context.ts": { labelPrivate: 1 },
      "apps/wire/src/screening/eprocess.ts": { labelPrivate: 1 },
      "apps/wire/src/screening/workers-ai.ts": { labelPrivate: 2 },
      // A held or refused text: only what the strict contract accepts.
      "apps/wire/src/screening/public-candidate.ts": { labelCoarseAnswer: 3, labelPrivate: 1 },
      // The sections of a session pack, each where it is read.
      "apps/wire/src/sessions/digest.ts": { labelActions: 1 },
      "apps/wire/src/sessions/full-pack.ts": { labelActions: 1, labelCandidates: 2 },
      "apps/wire/src/sessions/intent-context.ts": { copyLabeled: 1 },
      "apps/wire/src/sessions/ledger-pack.ts": { labelCandidates: 1 },
      "apps/wire/src/sessions/orientation-pack.ts": { labelActions: 1 },
      "apps/wire/src/sessions/private-problem-pack.ts": { labelActions: 1, labelCandidates: 1 },
      "apps/wire/src/sessions/questions-pack.ts": { labelActions: 2 },
      "apps/wire/src/sessions/research-frontier-pack.ts": { labelActions: 1 },
      "apps/wire/src/sessions/review-invitation-pack.ts": { labelActions: 1, labelCandidates: 1 },
      "apps/wire/src/sessions/router-core.ts": {
        copyLabeled: 2,
        labelActions: 5,
        labelCandidates: 3,
      },
      "apps/wire/src/sessions/shared-handoff.ts": { labelActions: 1 },
      "apps/wire/src/sessions/working-moves.ts": { copyLabeled: 1 },
    });
  });

  test("PLANTED: another name, a hidden call or `as any` is seen; ordinary code is not", () => {
    const use = (text: string) => labelUse("apps/wire/src/sessions/router-core.ts", text);
    for (const planted of [
      'import { declassify as open } from "../ifc/lattice.ts";',
      'import { labelCandidates as open } from "../ifc/lattice.ts";',
      'declassify<"promote", "UntrustedFloor", string>(draft, "promote");',
      'lattice.endorse(draft, "verifiedProjection");',
      'lattice["endorse"](draft, "verifiedProjection");',
      'const { labelAs: give } = await import("../ifc/lattice.ts");',
      'stampIfcTag(candidate, "Public", "TrustedServer");',
      "const give = labelCandidates;",
      "sections.forEach(labelPublished);",
      '(labelCandidates)(section, "Public");',
      "lattice.labelCandidates(section, c);",
      "composePack(input as any);",
      "composePack(<any>input);",
    ])
      expect(use(planted).problems, planted).toHaveLength(1);
    const ordinary = use(`import { labelCandidates, labelActions } from "../ifc/lattice.ts";
      // declassify() is named in a comment only
      labelCandidates<PackCandidate>(section, "Public");
      labelCandidates(other, "Public");
      const actions = labelActions([]) as unknown as readonly Action[];`);
    expect(ordinary).toEqual({ calls: { labelCandidates: 2, labelActions: 1 }, problems: [] });
  });
});
