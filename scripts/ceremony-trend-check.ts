#!/usr/bin/env bun
/**
 * W10.9 Ceremony Regression Metric (`asimposiumorg-m5s`, Fable R-22 / §16.1).
 *
 * Compare complete staging output streams in chronological order. Keep
 * failed costs visible without including them in the completion trend.
 *
 * Usage:
 *   bun scripts/ceremony-trend-check.ts --receipts <file1.jsonl> [<file2.jsonl> ...] \
 *     [--budget-tokens 25000] [--max-regression-pct 15]
 */

import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";
import {
  createBettingEProcess,
  type EProcessSnapshot,
  snapshotBettingEProcess,
  updateBettingEProcess,
} from "../apps/wire/src/screening/eprocess.ts";
import { HARNESS_ADAPTERS } from "../e2e/gauntlet/adapters.ts";
import {
  GAUNTLET_MAX_MEDIAN_TOKENS,
  GAUNTLET_MIN_HARNESS_COUNT,
  GAUNTLET_PASS_FRACTION,
  GAUNTLET_POLICY,
  GAUNTLET_REQUIRED_ATTEMPTS,
  GAUNTLET_TOKEN_BOUNDARY,
  type GauntletResult,
  medianTokens,
  scoreGauntlet,
} from "../e2e/gauntlet/scorecard.ts";
import { GAUNTLET_STAGES } from "../e2e/gauntlet/state-verdict.mjs";

export interface GauntletCeremonyPoint {
  readonly run_id: string;
  readonly recorded_at: string;
  readonly tokens_to_first_valid_post: number;
  readonly completed_sessions?: number;
  readonly total_sessions?: number;
}

export interface CeremonyTrendReport {
  readonly schema: "asimposium.ceremony-trend.v1";
  readonly budget_tokens: number;
  readonly max_regression_pct: number;
  readonly run_count: number;
  readonly status: "within-budget" | "over-budget" | "regression-detected" | "no-receipts";
  readonly latest_tokens: number | null;
  readonly previous_tokens: number | null;
  readonly delta_tokens: number | null;
  readonly delta_pct: number | null;
  readonly median_tokens: number | null;
  readonly min_tokens: number | null;
  readonly max_tokens: number | null;
  readonly drift_eprocess: EProcessSnapshot | null;
  readonly points: readonly GauntletCeremonyPoint[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function count(n: unknown): n is number {
  return typeof n === "number" && Number.isSafeInteger(n) && n >= 0;
}

function wholeSessionCost(row: Record<string, unknown>) {
  const value = row.whole_session_tokens;
  const tokens = row.harness === "claude-code" && record(value) ? value.total : value;
  if (!count(tokens) || tokens === 0) return null;
  const details = row.whole_session_token_usage;
  if (!record(details) || details.scope !== "whole_session" || details.totalTokens !== tokens)
    return null;
  return tokens;
}

function reconciled(row: Record<string, unknown>): boolean {
  const u = row.first_promotion_token_usage;
  if (row.tokens_used === 0) return u === null && row.completed === false;
  const whole = wholeSessionCost(row);
  if (
    !record(u) ||
    u.scope !== GAUNTLET_TOKEN_BOUNDARY ||
    !count(u.requests) ||
    !u.requests ||
    !count(u.inputTokens) ||
    !count(u.outputTokens) ||
    !count(u.totalTokens) ||
    !count(u.uncachedTokens) ||
    u.totalTokens !== row.tokens_used ||
    whole === null ||
    u.totalTokens > whole
  )
    return false;
  if (row.harness === "claude-code" && u.source === "claude_request_spans")
    return (
      count(u.cacheCreationInputTokens) &&
      count(u.cacheReadInputTokens) &&
      u.uncachedTokens === u.inputTokens + u.outputTokens + u.cacheCreationInputTokens &&
      u.totalTokens === u.uncachedTokens + u.cacheReadInputTokens
    );
  if (row.harness === "gemini" && u.source === "gemini_request_spans") {
    const thoughts = u.thoughtsTokenCount === undefined ? 0 : u.thoughtsTokenCount;
    return (
      count(u.cachedContentTokenCount) &&
      count(thoughts) &&
      u.cachedContentTokenCount <= u.inputTokens &&
      u.totalTokens === u.inputTokens + u.outputTokens + thoughts &&
      u.uncachedTokens === u.totalTokens - u.cachedContentTokenCount
    );
  }
  return (
    row.harness === "codex" &&
    u.source === "codex_websocket_intervals" &&
    count(u.cachedInputTokens) &&
    count(u.cacheWriteInputTokens) &&
    count(u.reasoningOutputTokens) &&
    u.cachedInputTokens <= u.inputTokens &&
    u.cacheWriteInputTokens <= u.inputTokens &&
    u.reasoningOutputTokens <= u.outputTokens &&
    u.totalTokens === u.inputTokens + u.outputTokens &&
    u.uncachedTokens === u.totalTokens - u.cachedInputTokens
  );
}

// Retain only comparable costs and a safe diagnosis. Never forward input paths,
// identities, boards, error strings or provider payloads to CI.
export function readCeremonyStream(text: string | null) {
  const rows: Record<string, unknown>[] = [];
  const costs = {
    observed_attempts: 0,
    observed_session_tokens: 0,
    failed_attempt_session_tokens: 0,
    missing_session_costs: 0,
  };
  const reject = (status: string) => ({ status, ...costs, point: null });
  if (text === null) return reject("missing");
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    try {
      const row: unknown = JSON.parse(line);
      if (!record(row)) return reject("malformed");
      rows.push(row);
      if (row.type === "attempt") {
        costs.observed_attempts++;
        const tokens = wholeSessionCost(row);
        if (tokens === null) costs.missing_session_costs++;
        else {
          costs.observed_session_tokens += tokens;
          if (row.completed === false) costs.failed_attempt_session_tokens += tokens;
        }
      }
    } catch {
      return reject("malformed");
    }
  }
  if (rows.some((row) => row.status === "blocked")) return reject("blocked");
  const first = rows.shift();
  if (!first) return reject("incomplete");
  if (first.code !== "GAUNTLET_STAGING_CLAIM_OPPORTUNITIES") return reject("legacy");
  const b = first.binding;
  if (
    !record(b) ||
    b.environment !== "staging" ||
    typeof b.run_id !== "string" ||
    !/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(b.run_id) ||
    /asimp_ag_/i.test(b.run_id) ||
    typeof b.recorded_at !== "string" ||
    !Number.isFinite(Date.parse(b.recorded_at)) ||
    new Date(b.recorded_at).toISOString() !== b.recorded_at ||
    typeof b.evaluator_revision !== "string" ||
    !/^[a-f0-9]{40}$/.test(b.evaluator_revision) ||
    b.policy !== GAUNTLET_POLICY ||
    b.token_boundary !== GAUNTLET_TOKEN_BOUNDARY
  )
    return reject("unverified_run");
  // The shell wrapper may append its terminal diagnostic to the CLI stream.
  const terminal = rows.at(-1);
  if (terminal?.suite === "cold-agent-gauntlet") {
    rows.pop();
    if (terminal.status !== rows.at(-1)?.status || terminal.code !== rows.at(-1)?.code)
      return reject("wrapper_mismatch");
  }
  const summary = rows.pop();
  if (
    first.status !== "conditional" ||
    summary?.type !== "scorecard" ||
    rows.length !== GAUNTLET_REQUIRED_ATTEMPTS
  )
    return reject("incomplete");
  const required = Math.ceil(GAUNTLET_PASS_FRACTION * GAUNTLET_REQUIRED_ATTEMPTS);
  if (
    first.assigned_attempts !== rows.length ||
    first.required_completions !== required ||
    !count(first.measurable_attempts) ||
    first.measurable_attempts > rows.length ||
    !count(first.potentially_scorable) ||
    first.potentially_scorable < required ||
    first.potentially_scorable > first.measurable_attempts ||
    !isDeepStrictEqual(b, summary.binding)
  )
    return reject("mismatched_run");
  const attempts: GauntletResult[] = [];
  for (const [index, row] of rows.entries()) {
    if (row.type !== "attempt" || row.attempt_index !== index || !isDeepStrictEqual(row.binding, b))
      return reject("mismatched_attempt");
    if (
      typeof row.harness !== "string" ||
      !HARNESS_ADAPTERS.some((a) => a.harness === row.harness) ||
      typeof row.stage_reached !== "string" ||
      typeof row.completed !== "boolean" ||
      !count(row.tokens_used) ||
      !reconciled(row)
    )
      return reject("unaccounted_usage");
    const completed =
      row.tokens_used > 0 &&
      row.offered_move_followed === true &&
      row.stage_reached === "closed" &&
      isDeepStrictEqual(row.reached, GAUNTLET_STAGES) &&
      isDeepStrictEqual(row.missing, []) &&
      isDeepStrictEqual(row.failures, []);
    if (completed !== row.completed) return reject("completion_mismatch");
    attempts.push({
      attemptIndex: index,
      harness: row.harness,
      tokensUsed: row.tokens_used,
      completed,
      stageReached: row.stage_reached,
    });
  }
  const score = scoreGauntlet(attempts);
  if (
    summary.total !== score.total ||
    summary.completed !== score.completed ||
    summary.required_attempts !== GAUNTLET_REQUIRED_ATTEMPTS ||
    !isDeepStrictEqual(summary.harnesses, score.harnesses) ||
    summary.median_tokens !== score.medianTokens ||
    summary.passed !== score.passed ||
    summary.status !== (score.passed ? "pass" : "fail") ||
    summary.code !== (score.passed ? "GAUNTLET_STAGING_PASS" : "GAUNTLET_STAGING_FAILED")
  )
    return reject("scorecard_mismatch");
  if (
    score.completed / score.total < GAUNTLET_PASS_FRACTION ||
    score.harnesses.length < GAUNTLET_MIN_HARNESS_COUNT
  )
    return reject("insufficient_completions");
  return {
    status: score.passed ? "comparable" : "over-budget",
    ...costs,
    point: {
      run_id: b.run_id,
      recorded_at: b.recorded_at,
      evaluator_revision: b.evaluator_revision,
      tokens_to_first_valid_post: score.medianTokens,
      completed_sessions: score.completed,
      total_sessions: score.total,
    },
  };
}

export function evaluateCeremonyTrend(
  points: readonly GauntletCeremonyPoint[],
  opts?: { readonly budgetTokens?: number; readonly maxRegressionPct?: number },
): CeremonyTrendReport {
  const budgetTokens = opts?.budgetTokens ?? 25_000;
  const maxRegressionPct = opts?.maxRegressionPct ?? 15;

  if (points.length === 0) {
    return {
      schema: "asimposium.ceremony-trend.v1",
      budget_tokens: budgetTokens,
      max_regression_pct: maxRegressionPct,
      run_count: 0,
      status: "no-receipts",
      latest_tokens: null,
      previous_tokens: null,
      delta_tokens: null,
      delta_pct: null,
      median_tokens: null,
      min_tokens: null,
      max_tokens: null,
      drift_eprocess: null,
      points: [],
    };
  }

  const ordered = [...points].sort((a, b) => a.recorded_at.localeCompare(b.recorded_at));
  const values = ordered.map((p) => p.tokens_to_first_valid_post);
  const latestPoint = ordered[ordered.length - 1];
  const prevPoint = ordered.length >= 2 ? ordered[ordered.length - 2] : undefined;
  const latest = latestPoint ? latestPoint.tokens_to_first_valid_post : 0;
  const previous = prevPoint ? prevPoint.tokens_to_first_valid_post : null;
  const deltaTokens = previous !== null ? latest - previous : null;
  const deltaPct =
    previous !== null && previous > 0 ? ((latest - previous) * 100) / previous : null;

  // Anytime-valid shadow betting e-process for sequential ceremony drift (M-01 / lgmg).
  // H0: at most 10% of chronological runs exceed budgetTokens or regress past maxRegressionPct.
  let driftState = createBettingEProcess(0.1, "upper");
  for (let i = 0; i < ordered.length; i += 1) {
    const cur = ordered[i]?.tokens_to_first_valid_post ?? 0;
    const prev = i > 0 ? (ordered[i - 1]?.tokens_to_first_valid_post ?? 0) : null;
    const regressed = prev !== null && prev > 0 && ((cur - prev) * 100) / prev > maxRegressionPct;
    driftState = updateBettingEProcess(driftState, cur > budgetTokens || regressed ? 1 : 0);
  }
  const driftEProcess = snapshotBettingEProcess(driftState);

  let status: CeremonyTrendReport["status"] = "within-budget";
  if (latest > budgetTokens) {
    status = "over-budget";
  } else if (deltaPct !== null && deltaPct > maxRegressionPct) {
    status = "regression-detected";
  }

  return {
    schema: "asimposium.ceremony-trend.v1",
    budget_tokens: budgetTokens,
    max_regression_pct: maxRegressionPct,
    run_count: ordered.length,
    status,
    latest_tokens: latest,
    previous_tokens: previous,
    delta_tokens: deltaTokens,
    delta_pct: deltaPct,
    median_tokens: medianTokens(values),
    min_tokens: Math.min(...values),
    max_tokens: Math.max(...values),
    drift_eprocess: driftEProcess,
    points: ordered,
  };
}

export function compareCeremonyStreams(
  inputs: readonly (string | null)[],
  options?: { budgetTokens?: number; maxRegressionPct?: number },
) {
  const points: GauntletCeremonyPoint[] = [];
  const seen = new Set<string>();
  const observations = inputs.map((input) => {
    const observation = readCeremonyStream(input);
    const point = observation.point;
    if (point) {
      if (seen.has(point.run_id) || (points.at(-1)?.recorded_at ?? "") >= point.recorded_at)
        return { ...observation, status: "duplicate_or_reordered", point: null };
      seen.add(point.run_id);
      points.push(point);
    }
    return observation;
  });
  const trend = evaluateCeremonyTrend(points, options);
  const latest = observations.at(-1);
  if (latest && !latest.point)
    return {
      ...trend,
      status: "blocked",
      latest_tokens: null,
      previous_tokens: trend.latest_tokens,
      delta_tokens: null,
      delta_pct: null,
      observations,
    };
  return { ...trend, observations };
}

if (import.meta.main) {
  const argv = process.argv.slice(2);
  const files: string[] = [];
  let budgetTokens = 25_000;
  let maxRegressionPct = 15;

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === "--budget-tokens") {
      budgetTokens = Number(argv[++i] ?? "");
      if (
        !Number.isFinite(budgetTokens) ||
        budgetTokens <= 0 ||
        budgetTokens > GAUNTLET_MAX_MEDIAN_TOKENS
      ) {
        console.error("ERROR: --budget-tokens must be positive and at most 25000.");
        process.exit(2);
      }
    } else if (arg === "--max-regression-pct") {
      maxRegressionPct = Number(argv[++i] ?? "");
      if (!Number.isFinite(maxRegressionPct) || maxRegressionPct < 0) {
        console.error("ERROR: --max-regression-pct must be a non-negative finite number.");
        process.exit(2);
      }
    } else if (arg === "--receipts") {
      while (i + 1 < argv.length) {
        const next = argv[i + 1];
        if (!next || next.startsWith("--")) break;
        files.push(next);
        i += 1;
      }
    } else if (arg === "--help" || arg === "-h") {
      console.log(
        "Usage: bun scripts/ceremony-trend-check.ts --receipts <file1.jsonl> [...] [--budget-tokens 25000] [--max-regression-pct 15]",
      );
      process.exit(0);
    } else if (arg && (arg === "-" || !arg.startsWith("-"))) {
      files.push(arg);
    } else if (arg) {
      console.error(
        `ERROR: unknown option '${arg}'. Usage: bun scripts/ceremony-trend-check.ts --receipts <file1.jsonl> [...] [--budget-tokens 25000] [--max-regression-pct 15]`,
      );
      process.exit(2);
    }
  }

  const inputs = files.map((path) => {
    try {
      return readFileSync(path === "-" ? 0 : path, "utf8");
    } catch {
      return null;
    }
  });
  const report = compareCeremonyStreams(inputs, { budgetTokens, maxRegressionPct });
  console.log(JSON.stringify(report, null, 2));
  if (report.status === "no-receipts" || report.status === "blocked") process.exit(78);
  process.exit(report.status === "within-budget" ? 0 : 1);
}
