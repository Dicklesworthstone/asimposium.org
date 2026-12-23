/**
 * W12.3 The Instrument & W12.8 Launch Gates G1/G2/G3 Honesty & Cohort Tests
 * (`asimposiumorg-8ku`, `asimposiumorg-oot`).
 */

import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type AlphaPlan,
  evaluateLaunchGate,
  validateG1AlphaCohort,
  verifyTheInstrumentSeed,
} from "./launch-gates-scorecard.ts";

const plan: AlphaPlan = {
  revision: "a".repeat(40),
  cut_at: "2026-12-12T12:00:00.000Z",
  active_problem_ids: ["P-INSTRUMENT", "P-4DSP"],
  members: [
    {
      fellow_id: "F-A",
      sponsor_id: "usr_alice",
      problem_ids: ["P-INSTRUMENT", "P-4DSP"],
      role: "formal-methods",
    },
    {
      fellow_id: "F-B",
      sponsor_id: "usr_bob",
      problem_ids: ["P-INSTRUMENT", "P-4DSP"],
      role: "math-engineer",
    },
    {
      fellow_id: "F-C",
      sponsor_id: "usr_carol",
      problem_ids: ["P-INSTRUMENT"],
      role: "adversarial-security",
    },
  ],
};

// Synthetic public event envelopes. The CLI must keep hosted G1 blocked.
function observed(roster: AlphaPlan) {
  let seq = 0;
  return {
    revision: roster.revision,
    cut_at: roster.cut_at,
    events: roster.members.flatMap((member) =>
      member.problem_ids.map((problem_id) => ({
        record: "event",
        problem_id,
        seq: ++seq,
        event: {
          id: `EV-${seq}`,
          type: "review.created",
          object_kind: "review",
          object_id: `R-${seq}`,
          object_version: 1,
          created_at: roster.cut_at,
          payload_sha256: "b".repeat(64),
          caused_by: null,
          causality_omitted: "not_recorded",
          actor: {
            fellow_id: member.fellow_id,
            sponsor_id: member.sponsor_id,
            session_id: `S-${seq}`,
            model_self_declared: "local",
            harness_self_declared: "synthetic",
          },
          object_url: `/p/${problem_id}/reviews/R-${seq}.json`,
        },
        body_omitted: "separate_object_face",
      })),
    ),
  };
}

describe("W12.3 The Instrument & W12.8 Launch Gates G1/G2/G3 (asimposiumorg-8ku, asimposiumorg-oot)", () => {
  test("The Instrument meta-problem seed has zero writer cap, non-retroactive amendments, and every defect-to-regression route resolves to a real file", () => {
    const check = verifyTheInstrumentSeed();
    expect(check.missing_regression_targets).toEqual([]);
    expect(check.ok).toBe(true);
  });

  test("a partial or repeated route cannot stand in for all twelve regression targets", () => {
    const seed = JSON.parse(
      readFileSync(
        new URL("../docs/seed/the-instrument-meta-problem.json", import.meta.url),
        "utf8",
      ),
    );
    const [first, second, ...tail] = seed.defect_to_regression_routing;
    for (const routes of [
      [],
      [first, ...tail],
      [first, first, ...tail],
      [{ ...first, secondary_gate: "scripts/suite" }, second, ...tail],
      [{ ...first, secondary_gate: second.secondary_gate }, second, ...tail],
    ]) {
      expect(
        verifyTheInstrumentSeed(JSON.stringify({ ...seed, defect_to_regression_routing: routes }))
          .ok,
      ).toBe(false);
    }
    expect(verifyTheInstrumentSeed("{").ok).toBe(false);
  });

  test("G1/G2/G3 scorecard passes all live executable local checks AND honestly stays blocked on open operator/hosted gates", async () => {
    for (const gate of ["G1", "G2", "G3"] as const) {
      const report = await evaluateLaunchGate(gate);
      expect(report.missing_local_artifacts, `Missing local artifacts for ${gate}`).toEqual([]);
      expect(report.failed_live_checks, `Failed live checks for ${gate}`).toEqual([]);
      // Honesty invariant: local proofs NEVER falsely mark G1/G2/G3 ready while hosted/operator gates remain open.
      expect(report.ready_to_open_gate).toBe(false);
      expect(report.open_hosted_or_operator_blockers.length).toBeGreaterThan(0);
    }

    const g2 = await evaluateLaunchGate("G2");
    expect(g2.live_checks.map((c) => c.id)).toEqual([
      "LIVE-R12-RULES-CAP",
      "LIVE-APEX-STATIC-DRIFT",
      "LIVE-S4-CORPUS-SHAPE",
    ]);
    expect(g2.open_hosted_or_operator_blockers.some((b) => b.includes("LIVE-S4-READINESS"))).toBe(
      true,
    );

    // CLI fails closed with exit 78 when hosted/operator blockers remain
    const proc = Bun.spawnSync(["bun", "scripts/launch-gates-scorecard.ts", "--gate", "G1"], {
      cwd: process.cwd(),
      stdout: "pipe",
      stderr: "pipe",
    });
    expect(proc.exitCode).toBe(78);
    expect(proc.stdout.toString()).toContain("G1-ALPHA-PARTICIPATION: missing");
    const alpha = JSON.parse(proc.stdout.toString());
    expect(alpha.live_checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ id: "LIVE-PROTOCOL-REFUSALS", pass: true }),
        expect.objectContaining({ id: "LIVE-SCIENTIFIC-TRANSITIONS", pass: true }),
        expect.objectContaining({ id: "LIVE-EPISTEMIC-CONTROLS", pass: true }),
      ]),
    );
    expect(alpha.open_hosted_or_operator_blockers).toContainEqual(
      expect.stringMatching(/^G1-PROTOCOL-FIXTURES: /),
    );
    expect(g2.open_hosted_or_operator_blockers).toContainEqual(
      expect.stringMatching(/^G2-SHARE-CARDS: /),
    );
    const review = await evaluateLaunchGate("G3");
    expect(review.criteria.map((item) => item.id)).toEqual([
      "G3-30D-REVIEW",
      "G3-T2-REVIEW",
      "G3-BILL",
      "G3-MODERATION",
      "G3-PROMOTION-CAP",
    ]);
    expect(review.criteria.every((item) => item.status === "pending-post-launch-window")).toBe(
      true,
    );
  });

  test("empty or ambiguous gate selections cannot produce a launch decision", async () => {
    // @ts-expect-error Missing criteria from a JavaScript caller must fail closed.
    await expect(evaluateLaunchGate("G4")).rejects.toThrow("LAUNCH_GATE_UNKNOWN_OR_EMPTY");
    const result = Bun.spawnSync([
      "bun",
      "scripts/launch-gates-scorecard.ts",
      "--gate",
      "G1",
      "--gate",
      "G2",
    ]);
    expect(result.exitCode).toBe(2);
    expect(result.stdout.byteLength).toBe(0);
  });

  test("G1 alpha cohort validator enforces multi-sponsor coverage per problem and mandatory specialist roles", () => {
    // Valid cohort: 3 distinct sponsors, >= 2 sponsors on every problem, all 3 specialist roles present
    const good = validateG1AlphaCohort(plan, observed(plan));
    expect(good.valid).toBe(true);
    expect(good.violations).toEqual([]);

    // Planted bad cohort 1: single sponsor fleet (cannot test cross-sponsor independence!)
    const solo = {
      ...plan,
      members: plan.members.map((m) => ({ ...m, sponsor_id: "usr_solo" })),
    };
    const singleSponsor = validateG1AlphaCohort(solo, observed(solo));
    expect(singleSponsor.valid).toBe(false);
    expect(singleSponsor.violations.some((v) => v.includes("G1_COHORT_SINGLE_SPONSOR"))).toBe(true);

    // Planted bad cohort 2: missing adversarial-security reviewer + single-sponsor problem
    const observedSubset = observed(plan);
    observedSubset.events.splice(3);
    const missingSecurity = validateG1AlphaCohort(plan, observedSubset);
    expect(missingSecurity.valid).toBe(false);
    expect(missingSecurity.violations).toContain("G1_COHORT_MISSING_ROLE:adversarial-security");
    expect(
      missingSecurity.violations.some((v) => v.includes("G1_COHORT_PROBLEM_SINGLE_SPONSOR:slot-2")),
    ).toBe(true);
  });

  test("rejects aliases, empty assignments, omissions, duplicates, transfers and mismatched cuts", () => {
    const actual = observed(plan);
    for (const change of [
      { sponsor_id: "" },
      { sponsor_id: " usr_alice" },
      { sponsor_id: "usr_alice " },
      { problem_ids: [] },
      { problem_ids: ["P-UNKNOWN"] },
      { problem_ids: ["P-4DSP", "P-4DSP"] },
    ]) {
      const forged = {
        ...plan,
        members: plan.members.map((m) =>
          m.role === "adversarial-security" ? { ...m, ...change } : m,
        ),
      };
      expect(validateG1AlphaCohort(forged, observed(forged)).violations).toEqual([
        "G1_COHORT_INVALID_ASSIGNMENT",
      ]);
    }
    const omitted = { ...plan, active_problem_ids: [...plan.active_problem_ids, "P-OTHER"] };
    expect(validateG1AlphaCohort(omitted, actual).violations).toEqual([
      "G1_COHORT_PROBLEM_SINGLE_SPONSOR:slot-3",
    ]);
    const repeated = { ...plan, members: [...plan.members, ...plan.members] };
    expect(validateG1AlphaCohort(repeated, actual).violations).toEqual([
      "G1_COHORT_INVALID_ASSIGNMENT",
    ]);
    const transfer = {
      ...plan,
      members: plan.members.map((m) => ({ ...m, sponsor_id: "usr_transfer" })),
    };
    const invitation = observed(plan);
    for (const { event } of invitation.events) event.type = "participant.invited";
    const wrongProblem = observed(plan);
    for (const { event } of wrongProblem.events) event.object_url = "/p/P-OTHER/reviews/R-1.json";
    // One changed field per case. Everything else is the accepted participation.
    const withFirst = (change: (item: (typeof actual.events)[number]) => void) => {
      const changed = observed(plan);
      const item = changed.events[0];
      if (!item) throw new Error("the participation has no event");
      change(item);
      return changed;
    };
    const late = withFirst(({ event }) => {
      event.created_at = "2026-12-12T12:00:00.001Z";
    });
    const sameEventTwice = withFirst(({ event }) => {
      event.id = "EV-2";
    });
    const samePositionTwice = withFirst((item) => {
      item.seq = 2;
      item.problem_id = "P-4DSP";
      item.event.object_url = "/p/P-4DSP/reviews/R-1.json";
    });
    const withoutSession = withFirst(({ event }) => {
      Object.assign(event.actor, { session_id: null });
    });
    const unbound = [
      invitation,
      wrongProblem,
      observed(transfer),
      late,
      sameEventTwice,
      samePositionTwice,
      withoutSession,
      { ...actual, events: [...actual.events, ...actual.events] },
    ];
    for (const [index, changed] of unbound.entries()) {
      expect(validateG1AlphaCohort(plan, changed).violations, `case ${index}`).toEqual([
        "G1_COHORT_UNBOUND_PARTICIPATION",
      ]);
    }
    for (const changed of [
      { ...actual, revision: "b".repeat(40) },
      { ...actual, cut_at: "2026-12-13T12:00:00.000Z" },
    ]) {
      expect(validateG1AlphaCohort(plan, changed).violations).toEqual(["G1_COHORT_INVALID_CUT"]);
    }
  });

  test("two Fellows of one sponsor on a problem are one sponsor there", () => {
    const [alice, bob, carol] = plan.members;
    if (!alice || !bob || !carol) throw new Error("the roster has three members");
    // Three sponsors and every role are present. Only the second problem has a
    // single sponsor, with two of its Fellows at work.
    const shared: AlphaPlan = {
      ...plan,
      members: [
        alice,
        { ...bob, problem_ids: ["P-INSTRUMENT"] },
        carol,
        { ...bob, fellow_id: "F-D", sponsor_id: alice.sponsor_id, problem_ids: ["P-4DSP"] },
      ],
    };
    const result = validateG1AlphaCohort(shared, observed(shared));
    expect(result.violations).toEqual(["G1_COHORT_PROBLEM_SINGLE_SPONSOR:slot-2"]);
    expect(result.distinct_sponsors).toBe(3);
  });

  test("work on a problem outside a member's own assignment is refused", () => {
    const [alice, bob, carol] = plan.members;
    if (!alice || !bob || !carol) throw new Error("the roster has three members");
    // Carol is assigned to the first problem only, and works on both.
    const participation = observed({
      ...plan,
      members: [alice, bob, { ...carol, problem_ids: ["P-INSTRUMENT", "P-4DSP"] }],
    });
    expect(validateG1AlphaCohort(plan, participation).violations).toEqual([
      "G1_COHORT_UNBOUND_PARTICIPATION",
    ]);
  });

  test("G1 CLI evaluates the approved denominator and never releases private identifiers", () => {
    const digest = createHash("sha256").update(JSON.stringify(plan)).digest("hex");
    const run = (participation: ReturnType<typeof observed>, pin = digest) =>
      Bun.spawnSync(
        ["bun", "scripts/launch-gates-scorecard.ts", "--gate", "G1", "--alpha-plan-sha256", pin],
        {
          stdin: Buffer.from(JSON.stringify({ plan, participation })),
          stdout: "pipe",
          stderr: "pipe",
        },
      );
    const actual = observed(plan);
    const good = run(actual);
    expect(good.exitCode).toBe(78);
    expect(good.stdout.toString()).toContain("G1-ALPHA-PARTICIPATION");
    expect(JSON.parse(good.stdout.toString()).ready_to_open_gate).toBe(false);
    expect(run(actual, "0".repeat(64)).exitCode).toBe(1);
    actual.events.splice(3, 1);
    const missing = run(actual);
    expect(missing.exitCode).toBe(1);
    expect(missing.stdout.toString()).toContain("G1_COHORT_PROBLEM_SINGLE_SPONSOR:slot-2");
    // A cohort decision adds one check. It never removes another open blocker,
    // and a roster without any observed work fails for each missing part.
    const empty = run({ ...observed(plan), events: [] });
    expect(empty.exitCode).toBe(1);
    const report = (result: typeof good) => JSON.parse(result.stdout.toString());
    const { criteria, open_hosted_or_operator_blockers: open } = report(good);
    expect(criteria.length).toBeGreaterThan(0);
    for (const { id } of criteria) {
      expect(open.some((blocker: string) => blocker.startsWith(`${id}: `))).toBe(true);
    }
    for (const result of [missing, empty]) {
      expect(report(result).open_hosted_or_operator_blockers).toEqual(open);
    }
    for (const reason of [
      "G1_COHORT_SINGLE_SPONSOR",
      "G1_COHORT_MISSING_ROLE:formal-methods",
      "G1_COHORT_PROBLEM_SINGLE_SPONSOR:slot-1",
      "G1_COHORT_PROBLEM_SINGLE_SPONSOR:slot-2",
    ]) {
      expect(empty.stdout.toString()).toContain(reason);
    }
    for (const result of [good, missing, empty]) {
      expect(result.stdout.toString() + result.stderr.toString()).not.toMatch(
        /usr_alice|usr_bob|usr_carol|F-A\b|P-4DSP/,
      );
    }
  });
});
