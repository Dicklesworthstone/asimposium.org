import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  CONTRACT_PROBLEM_CODES,
  ContractProblemSchema,
  OPAQUE_PROBLEM_CODES,
  OpaqueProblemSchema,
  PROBLEM_TYPE_PREFIX,
  ProblemDocumentSchema,
} from "@asimposium/contracts";
import {
  GAUNTLET_POLICY,
  GAUNTLET_TOKEN_BOUNDARY,
  scoreGauntlet,
} from "../e2e/gauntlet/scorecard.ts";
import { GAUNTLET_STAGES } from "../e2e/gauntlet/state-verdict.mjs";
import {
  compareCeremonyStreams,
  evaluateCeremonyTrend,
  readCeremonyStream,
} from "./ceremony-trend-check.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

const SLOP_AND_BOUNCER_PATTERNS: readonly { readonly label: string; readonly re: RegExp }[] = [
  { label: "ai-slop-delve", re: /\bdelve(?:s|d|ing)?\b/i },
  { label: "ai-slop-tapestry", re: /\btapestry\b/i },
  { label: "ai-slop-game-changer", re: /\bgame[- ]changer\b/i },
  { label: "ai-slop-cutting-edge", re: /\bcutting[- ]edge\b/i },
  { label: "ai-slop-seamless", re: /\bseamless(?:ly)?\b/i },
  { label: "bouncer-access-denied", re: /\baccess denied[!.]?/i },
  { label: "bouncer-illegal-operation", re: /\billegal operation\b/i },
];

const ORACLE_LEAK_FIELDS = [
  "rule",
  "schema",
  "example",
  "pattern_name",
  "matched_phrase",
  "classifier_score",
  "detector_reasoning",
] as const;

describe("W10.9 Error-copy audit, refusal voice, oracle starvation, and ceremony regression metric (asimposiumorg-m5s)", () => {
  const snapshotDoc = JSON.parse(
    readFileSync(join(REPO_ROOT, "e2e/error-copy-audit/refusal-snapshots.json"), "utf8"),
  ) as {
    schema: string;
    oracle_starved_policy_refusals: Record<string, Record<string, unknown>>;
    colleague_voice_contract_refusals: Record<string, Record<string, unknown>>;
  };

  test("error dictionary partitions strictly into disjoint contract (teaching) and opaque (oracle-starved) codes", () => {
    const contractSet = new Set<string>(CONTRACT_PROBLEM_CODES);
    const opaqueSet = new Set<string>(OPAQUE_PROBLEM_CODES);
    expect(contractSet.size).toBe(CONTRACT_PROBLEM_CODES.length);
    expect(opaqueSet.size).toBe(OPAQUE_PROBLEM_CODES.length);

    for (const code of CONTRACT_PROBLEM_CODES) {
      expect(
        opaqueSet.has(code),
        `code ${code} must not appear in both contract and opaque sets`,
      ).toBe(false);
    }
    expect(CONTRACT_PROBLEM_CODES.length + OPAQUE_PROBLEM_CODES.length).toBeGreaterThanOrEqual(37);
  });

  test("every CONTRACT_PROBLEM_CODE validates cleanly with RFC 7807 + rule + schema + example + fix_hint", () => {
    for (const code of CONTRACT_PROBLEM_CODES) {
      const base: Record<string, unknown> = {
        type: `${PROBLEM_TYPE_PREFIX}${code}`,
        title: `Contract guidance for ${code}`,
        status: code.includes("CONFLICT") || code.includes("DUPLICATE") ? 409 : 422,
        code,
        detail: `The request could not satisfy the ${code} contract requirement.`,
        fix_hint: "Adjust the request body to match the linked schema and retry.",
        rule: "A5",
        schema: "https://a.asimposium.org/schemas/sessions.v1.json",
        example: { ok: true },
      };
      if (code === "UNKNOWN_FORMAT") base.allowed = ["md", "json", "toon"];
      if (code === "UNKNOWN_PROFILE") base.allowed = ["working", "review", "digest"];
      if (code === "BINDING_MISSING") {
        base.missing = ["DB"];
        base.bindings = { DB: "missing" };
      }
      if (code === "ARTIFACT_PARTS_MISSING") {
        // Storage repair has a strict 503 body, not the generic 422 specimen.
        const repair = JSON.parse(
          readFileSync(
            join(
              REPO_ROOT,
              "packages/contracts/test/fixtures/valid/problem-artifact-parts-missing.json",
            ),
            "utf8",
          ),
        );
        expect(repair.code).toBe(code);
        Object.assign(base, repair);
      }

      const parsed = ContractProblemSchema.safeParse(base);
      expect(parsed.success, `ContractProblemSchema failed for ${code}`).toBe(true);
      expect(ProblemDocumentSchema.safeParse(base).success).toBe(true);
    }
  });

  test("ADR-18 ORACLE STARVATION: every OPAQUE_PROBLEM_CODE strictly forbids rule, schema, example, and detector fields", () => {
    for (const code of OPAQUE_PROBLEM_CODES) {
      const clean = {
        type: `${PROBLEM_TYPE_PREFIX}${code}`,
        title: `Opaque refusal (${code})`,
        status: 403,
        code,
        detail: "This request cannot be completed under platform access or safety policy.",
        fix_hint: "Review your session standing or submit an appeal through /console.",
      };
      expect(OpaqueProblemSchema.safeParse(clean).success, `clean opaque failed for ${code}`).toBe(
        true,
      );

      // Every single oracle-leaking field MUST be rejected by strict OpaqueProblemSchema.
      for (const leakKey of ORACLE_LEAK_FIELDS) {
        const poisoned = {
          ...clean,
          [leakKey]: leakKey === "example" ? { leaked: true } : "leaked-oracle-value",
        };
        expect(
          OpaqueProblemSchema.safeParse(poisoned).success,
          `opaque code ${code} MUST reject oracle field '${leakKey}'`,
        ).toBe(false);
      }
    }
  });

  test("refusal snapshots validate strictly, enforce colleague voice, and carry zero AI slop or oracle leaks", () => {
    expect(snapshotDoc.schema).toBe("asimposium.error-copy-snapshots.v1");

    for (const [code, doc] of Object.entries(snapshotDoc.oracle_starved_policy_refusals)) {
      expect(OpaqueProblemSchema.safeParse(doc).success, `opaque snapshot ${code}`).toBe(true);
      expect(ProblemDocumentSchema.safeParse(doc).success).toBe(true);
      const prose = `${String(doc.title)} ${String(doc.detail)} ${String(doc.fix_hint)}`;
      for (const pat of SLOP_AND_BOUNCER_PATTERNS) {
        expect(pat.re.test(prose), `slop/bouncer hit ${pat.label} in opaque snapshot ${code}`).toBe(
          false,
        );
      }
    }

    for (const [code, doc] of Object.entries(snapshotDoc.colleague_voice_contract_refusals)) {
      expect(ContractProblemSchema.safeParse(doc).success, `contract snapshot ${code}`).toBe(true);
      expect(ProblemDocumentSchema.safeParse(doc).success).toBe(true);
      const prose = `${String(doc.title)} ${String(doc.detail)} ${String(doc.fix_hint)}`;
      for (const pat of SLOP_AND_BOUNCER_PATTERNS) {
        expect(
          pat.re.test(prose),
          `slop/bouncer hit ${pat.label} in contract snapshot ${code}`,
        ).toBe(false);
      }
    }

    // 409 OBJECT_VERSION_CONFLICT carries machine-readable version & suggested_action.
    const conflict = snapshotDoc.colleague_voice_contract_refusals.OBJECT_VERSION_CONFLICT;
    expect(conflict?.status).toBe(409);
    expect(conflict?.current_version).toBe(2);
    expect(conflict?.suggested_action).toBe("refetch_and_reapply");

    // UNKNOWN_FORMAT and UNKNOWN_PROFILE require allowed lists.
    expect(
      ContractProblemSchema.safeParse({
        ...snapshotDoc.colleague_voice_contract_refusals.UNKNOWN_PROFILE,
        allowed: undefined,
      }).success,
    ).toBe(false);
    expect(
      ContractProblemSchema.safeParse({
        ...snapshotDoc.colleague_voice_contract_refusals.UNKNOWN_FORMAT,
        allowed: undefined,
      }).success,
    ).toBe(false);
  });

  test("SLOP-SCRUB AUDIT: served agent protocol texts carry zero AI-slop clichés or bouncer phrasing", () => {
    const servedDocs = [
      "packages/protocol/assets/capsule.md",
      "packages/protocol/assets/handbook.md",
      "packages/protocol/assets/inoculation.md",
      "packages/protocol/assets/llms.txt",
      "packages/protocol/assets/policy.md",
      "packages/protocol/assets/protocol.md",
      "packages/protocol/assets/skill.md",
    ];
    for (const rel of servedDocs) {
      const text = readFileSync(join(REPO_ROOT, rel), "utf8");
      expect(text.trim().length).toBeGreaterThan(100);
      for (const pat of SLOP_AND_BOUNCER_PATTERNS) {
        expect(pat.re.test(text), `slop/bouncer hit ${pat.label} in ${rel}`).toBe(false);
      }
    }
  });

  test("R-22 ceremony regression metric tracks tokens-to-first-valid-post accurately and fails closed on regression", () => {
    const empty = evaluateCeremonyTrend([]);
    expect(empty.status).toBe("no-receipts");
    expect(empty.latest_tokens).toBeNull();

    const improving = evaluateCeremonyTrend([
      { run_id: "r1", recorded_at: "2026-11-10T00:00:00Z", tokens_to_first_valid_post: 24_000 },
      { run_id: "r2", recorded_at: "2026-11-21T00:00:00Z", tokens_to_first_valid_post: 18_500 },
    ]);
    expect(improving.status).toBe("within-budget");
    expect(improving.delta_tokens).toBe(-5_500);

    const regressed = evaluateCeremonyTrend([
      { run_id: "r1", recorded_at: "2026-11-10T00:00:00Z", tokens_to_first_valid_post: 12_000 },
      { run_id: "r2", recorded_at: "2026-11-21T00:00:00Z", tokens_to_first_valid_post: 16_000 },
    ]);
    expect(regressed.status).toBe("regression-detected");
    expect(regressed.delta_pct).toBeGreaterThan(15);

    const overBudget = evaluateCeremonyTrend([
      { run_id: "r3", recorded_at: "2026-11-21T00:00:00Z", tokens_to_first_valid_post: 453_529 },
    ]);
    expect(overBudget.status).toBe("over-budget");

    const legacy = readCeremonyStream('{"completed":2,"total":10,"median_tokens":10000}');
    expect(legacy.status).toBe("legacy");
    expect(legacy.point).toBeNull();
    const narrow = evaluateCeremonyTrend([
      { run_id: "a", recorded_at: "2026-11-10T00:00:00Z", tokens_to_first_valid_post: 20_000 },
      { run_id: "b", recorded_at: "2026-11-21T00:00:00Z", tokens_to_first_valid_post: 23_000.5 },
    ]);
    expect(narrow.status).toBe("regression-detected");
  });

  test("R-22 reads ordered staging events and isolates failed, incomplete and blocked costs", () => {
    const synthetic = (day: number, credit: number, base: number, step = 1) => {
      const binding = {
        policy: GAUNTLET_POLICY,
        token_boundary: GAUNTLET_TOKEN_BOUNDARY,
        recorded_at: `2026-11-1${day}T00:00:00.000Z`,
        run_id: `fixture-${day}`,
        evaluator_revision: "b".repeat(40),
        environment: "staging",
      };
      const facts = Array.from({ length: 10 }, (_, attemptIndex) => ({
        attemptIndex,
        harness: attemptIndex < 4 ? "claude-code" : attemptIndex < 8 ? "codex" : "gemini",
        completed: attemptIndex < credit,
        tokensUsed: attemptIndex < credit ? base + (attemptIndex >= 4 ? step : 0) : 0,
        stageReached: attemptIndex < credit ? "closed" : "registered",
      }));
      const score = scoreGauntlet(facts);
      const rows = facts.map(({ harness, attemptIndex, completed, stageReached, tokensUsed }) => {
        const claude = harness === "claude-code";
        const usage = {
          scope: "first_promotion",
          requests: 1,
          totalTokens: tokensUsed,
          inputTokens: tokensUsed - 1,
          outputTokens: 1,
          uncachedTokens: tokensUsed,
          ...(claude
            ? {
                source: "claude_request_spans",
                cacheCreationInputTokens: 0,
                cacheReadInputTokens: 0,
              }
            : {
                source: "codex_websocket_intervals",
                cachedInputTokens: 0,
                cacheWriteInputTokens: 0,
                reasoningOutputTokens: 0,
              }),
        };
        return {
          type: "attempt",
          binding,
          attempt_index: attemptIndex,
          harness,
          completed,
          stage_reached: stageReached,
          tokens_used: tokensUsed,
          offered_move_followed: completed,
          whole_session_tokens: claude ? { total: 32_000 } : 32_000,
          whole_session_token_usage: { scope: "whole_session", totalTokens: 32_000 },
          first_promotion_token_usage: completed ? usage : null,
          reached: completed ? GAUNTLET_STAGES : ["registered"],
          missing: completed ? [] : GAUNTLET_STAGES.slice(1),
          failures: completed ? [] : ["private diagnostic canary"],
        };
      });
      return [
        {
          binding,
          status: "conditional",
          code: "GAUNTLET_STAGING_CLAIM_OPPORTUNITIES",
          assigned_attempts: 10,
          required_completions: 8,
          potentially_scorable: 8,
          measurable_attempts: 8,
        },
        ...rows,
        {
          type: "scorecard",
          binding,
          status: score.passed ? "pass" : "fail",
          code: score.passed ? "GAUNTLET_STAGING_PASS" : "GAUNTLET_STAGING_FAILED",
          required_attempts: 10,
          total: score.total,
          completed: score.completed,
          median_tokens: score.medianTokens,
          harnesses: score.harnesses,
          passed: score.passed,
        },
      ]
        .map((row) => JSON.stringify(row))
        .join("\n");
    };
    const cli = (input: string) =>
      Bun.spawnSync(["bun", "scripts/ceremony-trend-check.ts", "--receipts", "-"], {
        stdin: Buffer.from(input),
        stdout: "pipe",
        stderr: "pipe",
      });
    const valid = synthetic(1, 8, 20_000);
    const failed = synthetic(2, 2, 10_000);
    expect(
      compareCeremonyStreams([synthetic(1, 8, 22_000), synthetic(2, 8, 18_500)]),
    ).toMatchObject({
      status: "within-budget",
      run_count: 2,
      delta_tokens: -3500,
    });
    expect(readCeremonyStream(valid).point?.tokens_to_first_valid_post).toBe(20_000.5);
    expect(readCeremonyStream(failed)).toMatchObject({
      status: "insufficient_completions",
      observed_session_tokens: 320_000,
      failed_attempt_session_tokens: 256_000,
      point: null,
    });
    const exact = synthetic(3, 8, 25_000, 0);
    expect(compareCeremonyStreams([exact])).toMatchObject({
      status: "within-budget",
      latest_tokens: 25_000,
    });
    expect(compareCeremonyStreams([synthetic(3, 8, 25_000)]).status).toBe("over-budget");
    for (const duplicateOrReordered of [valid, synthetic(0, 8, 20_000)]) {
      const report = compareCeremonyStreams([valid, duplicateOrReordered]);
      expect(report.status).toBe("blocked");
      expect(report.observations.at(-1)?.status).toBe("duplicate_or_reordered");
      expect(report.latest_tokens).toBeNull();
    }
    const next = synthetic(2, 8, 20_000);
    const outOfOrder = next.split("\n");
    outOfOrder.splice(1, 2, ...outOfOrder.slice(1, 3).reverse());
    for (const bad of [
      null,
      failed,
      outOfOrder.join("\n"),
      next.split("\n").slice(0, -1).join("\n"),
      '{"status":"blocked"}',
      "{}\n{",
      next.replaceAll('"recorded_at"', '"unknown"'),
      next.replace('"attempt_index":1', '"attempt_index":0'),
      next.replace('"median_tokens":20000.5', '"median_tokens":20000'),
      next.replace('"tokens_used":20000', '"tokens_used":1'),
      next.replace('"scope":"first_promotion"', '"scope":"whole_session"'),
      next.replace('"scope":"whole_session"', '"scope":"first_promotion"'),
      next.replace('"totalTokens":32000', '"totalTokens":31999'),
      next.replace("b".repeat(40), "c".repeat(40)),
    ]) {
      expect(readCeremonyStream(bad).point).toBeNull();
      const report = compareCeremonyStreams([valid, bad]);
      expect(report.status).toBe("blocked");
      expect(report.latest_tokens).toBeNull();
      expect(JSON.stringify(report)).not.toContain("private diagnostic canary");
      if (bad !== null) {
        const result = cli(bad);
        expect(result.exitCode).toBe(78);
        expect(result.stdout.toString()).not.toContain("private diagnostic canary");
        expect(JSON.parse(result.stdout.toString())).toMatchObject({
          status: "blocked",
          latest_tokens: null,
        });
      }
    }
    expect(cli(valid).exitCode).toBe(0);
    expect(cli(exact).exitCode).toBe(0);
    expect(cli(synthetic(3, 8, 25_000)).exitCode).toBe(1);

    // nh7j: real staging-local-rehearsal.mjs summary-only rows (omitting full per-attempt
    // token usage) must fail closed at exit 78 and never count toward G-C completion trends,
    // while exact sorted middle-pair 25000.5 must stay over-budget (never rounded to 25000).
    const rehearsalSummaryOnly = [
      JSON.stringify({
        type: "rehearsal_summary",
        environment: "local",
        completed: 10,
        total: 10,
        median_tokens: 18_000,
      }),
      JSON.stringify({
        type: "scorecard",
        status: "pass",
        completed: 10,
        total: 10,
        median_tokens: 18_000,
        passed: true,
      }),
    ].join("\n");
    const rehearsalRes = cli(rehearsalSummaryOnly);
    expect(rehearsalRes.exitCode).toBe(78);
    expect(JSON.parse(rehearsalRes.stdout.toString())).toMatchObject({
      status: "blocked",
      latest_tokens: null,
    });
    const exactHalfOver = readCeremonyStream(synthetic(4, 8, 25_000, 1));
    expect(exactHalfOver.point?.tokens_to_first_valid_post).toBe(25_000.5);
    expect(compareCeremonyStreams([synthetic(4, 8, 25_000, 1)])).toMatchObject({
      status: "over-budget",
      latest_tokens: 25_000.5,
    });
  });
});
