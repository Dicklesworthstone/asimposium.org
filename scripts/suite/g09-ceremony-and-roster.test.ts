import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
// @ts-expect-error untyped .mjs module in e2e/gauntlet
import { computePayloadWaterfall } from "../../e2e/gauntlet/local-product-flow.mjs";
import { planCohortRoster } from "../../e2e/gauntlet/staging-product-flow.mjs";
import { evaluateCeremonyTrend, readCeremonyStream } from "../ceremony-trend-check.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const TREND_CLI = resolve(REPO_ROOT, "scripts/ceremony-trend-check.ts");

function makeGeminiAttempt(overrides: Record<string, unknown> = {}) {
  return {
    kind: "gauntlet-attempt",
    attempt_index: 0,
    harness: "gemini",
    completed: true,
    tokens_used: 12_000,
    whole_session_tokens: 15_000,
    whole_session_token_usage: { scope: "whole_session", totalTokens: 15_000 },
    first_promotion_token_usage: {
      scope: "through_first_promotion",
      source: "gemini_request_spans",
      requests: 4,
      inputTokens: 9_000,
      outputTokens: 2_000,
      thoughtsTokenCount: 1_000,
      cachedContentTokenCount: 4_000,
      uncachedTokens: 8_000,
      totalTokens: 12_000,
    },
    missing_stages: [],
    ...overrides,
  };
}

describe("G-09: ceremony-trend CLI, Gemini telemetry, waterfall, and bipartite roster planner", () => {
  test("SHOULD-FAIL CONTROL: ceremony-trend-check.ts rejects unknown flags with exit 2 and prints .jsonl usage", () => {
    const unknown = spawnSync(process.execPath, [TREND_CLI, "--bogus-flag"], { encoding: "utf8" });
    expect(unknown.status).toBe(2);
    expect(unknown.stderr).toContain("unknown option");
    expect(unknown.stderr).toContain(".jsonl");

    const unknownShort = spawnSync(process.execPath, [TREND_CLI, "-z"], { encoding: "utf8" });
    expect(unknownShort.status).toBe(2);

    const help = spawnSync(process.execPath, [TREND_CLI, "--help"], { encoding: "utf8" });
    expect(help.status).toBe(0);
    expect(help.stdout).toContain("<file1.jsonl>");
    expect(help.stdout).not.toContain("<file1.json>");
  });

  test("evaluateCeremonyTrend accepts 25000 and rejects 25000.5", () => {
    const ok = evaluateCeremonyTrend([
      { run_id: "r1", recorded_at: "2026-12-17T00:00:00Z", tokens_to_first_valid_post: 25_000 },
    ]);
    expect(ok.status).toBe("within-budget");
    expect(ok.drift_eprocess?.n).toBe(1);
    expect(ok.drift_eprocess?.successes).toBe(0);
    expect(ok.drift_eprocess?.alarmed).toBe(false);

    const over = evaluateCeremonyTrend([
      { run_id: "r2", recorded_at: "2026-12-17T00:00:00Z", tokens_to_first_valid_post: 25_000.5 },
    ]);
    expect(over.status).toBe("over-budget");
    expect(over.drift_eprocess?.successes).toBe(1);
  });

  test("readCeremonyStream rejects tampered/unreconciled Gemini telemetry while reconciling valid spans", () => {
    const valid = makeGeminiAttempt();
    const tampered = makeGeminiAttempt({
      first_promotion_token_usage: {
        ...valid.first_promotion_token_usage,
        uncachedTokens: 999, // does not reconcile with total - cached
      },
    });
    const wrongSource = makeGeminiAttempt({
      first_promotion_token_usage: {
        ...valid.first_promotion_token_usage,
        source: "unverified_transcript_guess",
      },
    });
    // Single-attempt stream fails cohort completeness on valid (not unaccounted_usage),
    // while tampered/wrongSource fail specifically with unaccounted_usage.
    const validRes = readCeremonyStream(JSON.stringify(valid));
    expect(validRes.status).not.toBe("unaccounted_usage");

    const summary = JSON.stringify({
      kind: "gauntlet-summary",
      run_id: "r-gem",
      recorded_at: "2026-12-17T00:00:00Z",
    });
    const tamperedRes = readCeremonyStream(`${JSON.stringify(tampered)}\n${summary}`);
    expect(tamperedRes.point).toBeNull();
    const wrongSourceRes = readCeremonyStream(`${JSON.stringify(wrongSource)}\n${summary}`);
    expect(wrongSourceRes.point).toBeNull();
  });

  test("planCohortRoster finds augmenting-path matching where greedy ordering fails and preserves fixed slots", () => {
    // Attempt 0 can take A or B; attempt 1 is fixed to A.
    // A naive greedy matching picks 0->A and leaves 1 unmatched.
    const res = planCohortRoster(
      [
        { attemptIndex: 0, eligibleProblems: ["P-A", "P-B"] },
        { attemptIndex: 1, eligibleProblems: ["P-A"] },
      ],
      { "P-A": 1, "P-B": 1 },
    );
    expect(res.unmatched).toEqual([]);
    expect(res.assignments).toEqual([
      { attemptIndex: 0, problemId: "P-B" },
      { attemptIndex: 1, problemId: "P-A" },
    ]);

    // 3-node augmenting chain with equal degrees (A/B, B/C, A)
    const chain = planCohortRoster(
      [
        { attemptIndex: 0, eligibleProblems: ["P-A", "P-B"] },
        { attemptIndex: 1, eligibleProblems: ["P-A", "P-C"] },
        { attemptIndex: 2, eligibleProblems: ["P-A", "P-B"] },
        { attemptIndex: 3, eligibleProblems: ["P-C"] },
      ],
      { "P-A": 1, "P-B": 2, "P-C": 1 },
    );
    expect(chain.unmatched).toEqual([]);
    expect(chain.assignments.find((a) => a.attemptIndex === 3)?.problemId).toBe("P-C");

    // Genuine oversubscription reports exact unmatched index
    const over = planCohortRoster(
      [
        { attemptIndex: 0, eligibleProblems: ["P-A"] },
        { attemptIndex: 1, eligibleProblems: ["P-A"] },
      ],
      { "P-A": 1 },
    );
    expect(over.assignments).toHaveLength(1);
    expect(over.unmatched).toHaveLength(1);
  });

  test("computePayloadWaterfall reports gzip redundancy delta, prefix overlap, and zero raw secrets", () => {
    const shared = "SHARED_PROTOCOL_PREAMBLE_".repeat(40);
    const canary = "asimp_ag_WATERFALL_SECRET_CANARY_DO_NOT_EMIT";
    const hello = JSON.stringify({
      preamble: shared,
      token_hint: canary,
      budget: { remaining: 5 },
    });
    const pack1 = JSON.stringify({ preamble: shared, items: [{ kind: "claim", body: "Alpha" }] });
    const pack2 = JSON.stringify({
      preamble: shared,
      items: [
        { kind: "claim", body: "Alpha" },
        { kind: "review", body: "Beta" },
      ],
    });
    const wf = computePayloadWaterfall(hello, pack2, pack1);
    expect(wf.hello?.total_bytes).toBe(Buffer.byteLength(hello));
    expect(wf.pack?.total_bytes).toBe(Buffer.byteLength(pack2));
    expect(wf.gzip_redundancy_delta).toBeLessThan(0);
    expect(wf.pack_prefix_overlap_bytes).toBeGreaterThan(shared.length);
    expect(wf.pack_prefix_overlap_ratio).toBeGreaterThan(0.9);
    expect(JSON.stringify(wf)).not.toContain(canary);
    expect(JSON.stringify(wf)).not.toContain("SHARED_PROTOCOL_PREAMBLE_");
  });
});
