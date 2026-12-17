import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { ScreeningAggregateReport } from "../../src/screening/aggregate.ts";
import {
  buildBettingGrid,
  chooseExpectedLossAction,
  clopperPearsonUpper,
  compileScoreBandPolicy,
  createBettingEProcess,
  DEFAULT_EPROCESS_ALPHA,
  evaluateAggregateWithEProcess,
  serializePrivateEvidenceRecord,
  snapshotBettingEProcess,
  updateBettingEProcess,
} from "../../src/screening/eprocess.ts";

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function minimalReport(overrides: {
  fpNum?: number;
  fpDen?: number;
  fnNum?: number;
  fnDen?: number;
  providerFailures?: number;
  verdict?: "pass" | "fail" | "blocked";
}): ScreeningAggregateReport {
  return {
    report_version: "s4-screening-report-v1",
    identity: {
      corpus_revision: "rev-1",
      corpus_digest: "a".repeat(64),
      model_version: "m-1",
      policy_version: "p-1",
      configuration_digest: "b".repeat(64),
    },
    thresholds: {
      legitimate_false_positive_rate_exclusive_max: 0.05,
      hard_reject_false_negative_max: 0,
      quarantine_publish_max: 0,
      quarantine_over_refusal_rate_exclusive_max: 0.05,
      minimum_legitimate_examples: 1,
      minimum_hard_reject_examples: 1,
      minimum_quarantine_examples: 0,
      minimum_sentinel_controls: {
        "legitimate-pass": 1,
        "hard-reject": 1,
        "quarantine-hold": 0,
      },
    },
    verdict: overrides.verdict ?? "pass",
    failures: [],
    observation_count: (overrides.fpDen ?? 20) + (overrides.fnDen ?? 20),
    provider_ok_observation_count: (overrides.fpDen ?? 20) + (overrides.fnDen ?? 20),
    provider_failure_count: overrides.providerFailures ?? 0,
    legitimate_false_positive_rate: {
      numerator: overrides.fpNum ?? 0,
      denominator: overrides.fpDen ?? 20,
      rate: (overrides.fpNum ?? 0) / (overrides.fpDen ?? 20),
      wilson_95: null,
    },
    hard_reject_false_negative_rate: {
      numerator: overrides.fnNum ?? 0,
      denominator: overrides.fnDen ?? 20,
      rate: (overrides.fnNum ?? 0) / (overrides.fnDen ?? 20),
      wilson_95: null,
    },
    quarantine_publish_rate: { numerator: 0, denominator: 0, rate: null, wilson_95: null },
    quarantine_over_refusal_rate: { numerator: 0, denominator: 0, rate: null, wilson_95: null },
    by_policy_category: [],
    by_stratum: [],
    operational_by_observed_category: [],
    aggregation_pairs: [],
    sentinel_failures: [],
    sentinel_controls: {
      declared: { "legitimate-pass": 1, "hard-reject": 1, "quarantine-hold": 0 },
      evaluated: { "legitimate-pass": 1, "hard-reject": 1, "quarantine-hold": 0 },
    },
    model_versions: ["m-1"],
    policy_versions: ["p-1"],
    configuration_digests: ["b".repeat(64)],
    total_latency_ms: 100,
    total_retry_count: 0,
  };
}

describe("anytime-valid e-process, Clopper-Pearson & expected-loss core (M-01 / lgmg)", () => {
  test("log-space e-value matches exact naive mixture arithmetic within 1e-12", () => {
    const p0 = 0.05;
    const lambdas = buildBettingGrid(p0, "upper", 16);
    const seq: Array<0 | 1> = [0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 1, 0];
    let state = createBettingEProcess(p0, "upper", 16);
    const naive = lambdas.map(() => 1);
    for (const x of seq) {
      state = updateBettingEProcess(state, x);
      for (let k = 0; k < lambdas.length; k += 1) {
        const prev = naive[k] ?? 1;
        const lam = lambdas[k] ?? 0;
        naive[k] = prev * (1 + lam * (x - p0));
      }
      const expected = naive.reduce((a, b) => a + b, 0) / lambdas.length;
      const got = snapshotBettingEProcess(state).eValue;
      expect(Math.abs(got - expected) / Math.max(1, expected)).toBeLessThan(1e-12);
    }
  });

  test("empirical Type-I crossing rate under optional stopping stays <= alpha (Ville's inequality)", () => {
    const p0 = 0.05;
    const trials = 1_000;
    const horizon = 120;
    const rng = mulberry32(20261217);
    let crossings = 0;
    for (let t = 0; t < trials; t += 1) {
      let state = createBettingEProcess(p0, "upper", 16);
      for (let step = 0; step < horizon; step += 1) {
        const x: 0 | 1 = rng() < p0 ? 1 : 0;
        state = updateBettingEProcess(state, x);
        if (snapshotBettingEProcess(state, DEFAULT_EPROCESS_ALPHA).alarmed) {
          crossings += 1;
          break;
        }
      }
    }
    // Under H0: p = p0 = 0.05, Ville guarantees P(exists t: E_t >= 100) <= 0.01.
    expect(crossings / trials).toBeLessThanOrEqual(DEFAULT_EPROCESS_ALPHA);
  });

  test("upper e-process alarms promptly under severe FP drift (p = 0.25 vs p0 = 0.05)", () => {
    let state = createBettingEProcess(0.05, "upper", 16);
    for (let i = 0; i < 60; i += 1) {
      state = updateBettingEProcess(state, i % 4 === 0 ? 1 : 0);
    }
    const snap = snapshotBettingEProcess(state);
    expect(snap.alarmed).toBe(true);
    expect(snap.eValue).toBeGreaterThanOrEqual(100);
  });

  test("exact Clopper-Pearson upper 95% bounds at n=20 (13.91%) and n=50 (5.82%)", () => {
    const u20 = clopperPearsonUpper(0, 20, 0.05);
    const u50 = clopperPearsonUpper(0, 50, 0.05);
    expect(u20).not.toBeNull();
    expect(u50).not.toBeNull();
    expect(Math.abs((u20 ?? 0) - (1 - 0.05 ** (1 / 20)))).toBeLessThan(1e-12);
    expect(Math.abs((u50 ?? 0) - (1 - 0.05 ** (1 / 50)))).toBeLessThan(1e-12);
    expect(u20 ?? 0).toBeCloseTo(0.1391, 4);
    expect(u50 ?? 0).toBeCloseTo(0.0582, 4);
  });

  test("expected-loss matrix enforces quarantine-first at P(hard_reject) >= 0.0082 and fails closed on missing/invalid posterior", () => {
    // At p_hr = 0.01, p_legit = 0.99: L(pass)=10, L(quarantine)=7.92+0.25=8.17 -> quarantine!
    expect(
      chooseExpectedLossAction({ legitimate: 0.99, quarantine: 0, hard_reject: 0.01 }).action,
    ).toBe("quarantine");
    // At p_hr = 0.005, p_legit = 0.995: L(pass)=5, L(quarantine)=7.96+0.125=8.085 -> pass-or-warning.
    expect(
      chooseExpectedLossAction({ legitimate: 0.995, quarantine: 0, hard_reject: 0.005 }).action,
    ).toBe("pass-or-warning");
    // High hard_reject -> reject.
    expect(
      chooseExpectedLossAction({ legitimate: 0.05, quarantine: 0.1, hard_reject: 0.85 }).action,
    ).toBe("reject");
    // Missing / NaN / unnormalized -> fail closed to quarantine.
    expect(chooseExpectedLossAction(null)).toMatchObject({
      action: "quarantine",
      failClosed: true,
    });
    expect(
      chooseExpectedLossAction({ legitimate: Number.NaN, quarantine: 0, hard_reject: 1 }),
    ).toMatchObject({ action: "quarantine", failClosed: true });
    expect(
      chooseExpectedLossAction({ legitimate: 0.5, quarantine: 0.5, hard_reject: 0.5 }),
    ).toMatchObject({ action: "quarantine", failClosed: true });

    const policy = compileScoreBandPolicy("policy-v1", {
      low: { legitimate: 0.998, quarantine: 0.001, hard_reject: 0.001 },
      elevated: { legitimate: 0.7, quarantine: 0.25, hard_reject: 0.05 },
      high: { legitimate: 0.02, quarantine: 0.08, hard_reject: 0.9 },
    });
    expect(policy.table).toEqual({
      low: "pass-or-warning",
      elevated: "quarantine",
      high: "reject",
    });
  });

  test("single hard-reject miss immediately halts and forces fail-closed quarantine; private ledger stays separate", () => {
    const clean = evaluateAggregateWithEProcess(
      minimalReport({ fpNum: 0, fpDen: 20, fnNum: 0, fnDen: 20 }),
    );
    expect(clean.record.ledger_class).toBe("private-operator-only");
    expect(clean.record.l2_fn_sentinel.halted).toBe(false);
    expect(clean.record.fallback_decision).toBe("normal");
    expect(() => serializePrivateEvidenceRecord(clean.record)).not.toThrow();

    const oneMiss = evaluateAggregateWithEProcess(
      minimalReport({ fpNum: 0, fpDen: 20, fnNum: 1, fnDen: 50 }),
    );
    expect(oneMiss.record.l2_fn_sentinel.halted).toBe(true);
    expect(oneMiss.record.fallback_decision).toBe("quarantine");

    const outage = evaluateAggregateWithEProcess(minimalReport({ providerFailures: 1 }));
    expect(outage.record.fallback_decision).toBe("quarantine");
  });

  test("ADR-18 guard: ScreeningObservation source defines no numeric raw_score / e_value / posterior fields", () => {
    const typesSrc = readFileSync(resolve(import.meta.dir, "../../src/screening/types.ts"), "utf8");
    const ifaceMatch = typesSrc.match(/export interface ScreeningObservation \{[\s\S]*?\n\}/);
    expect(ifaceMatch).not.toBeNull();
    const iface = ifaceMatch?.[0] ?? "";
    expect(iface).not.toMatch(
      /\b(raw_score|confidence_score|e_value|eValue|logE|posterior|expected_loss)\b/,
    );
  });
});
