/**
 * Anytime-valid e-processes, exact Clopper-Pearson bounds, and expected-loss
 * decision core for S-4 screening & ceremony drift monitoring (M-01 / lgmg).
 *
 * Open literature: Ville (1939), Wald (1945), Clopper & Pearson (1934),
 * Howard et al. (2021), Grunwald, de Heide & Koolen (2024),
 * Waudby-Smith & Ramdas (2024).
 *
 * Boundaries:
 *  - Pure TypeScript, zero hot-path inference or D1 overhead.
 *  - Existing `wilson95` metrics in `./aggregate.ts` stay untouched in shadow.
 *  - Hard-reject FN is strictly non-statistical: a single miss immediately halts.
 *  - Numeric e-values, posteriors, and expected-loss rows are PRIVATE-ONLY
 *    operator telemetry and MUST NEVER appear inside `ScreeningObservation`
 *    or HTTP refusal bodies (ADR-18 oracle starvation).
 */

import { containsCredentialShape } from "@asimposium/contracts/diagnostic-safety";
import { stampIfcTag } from "@asimposium/render";
import type { ScreeningAggregateReport } from "./aggregate.ts";
import { type ExpectedScreeningOutcome, S4_THRESHOLDS, type ScoreBand } from "./types.ts";

export const DEFAULT_EPROCESS_ALPHA = 0.01;
export const DEFAULT_EPROCESS_ALARM = 1 / DEFAULT_EPROCESS_ALPHA; // 100
export const DEFAULT_GRID_SIZE = 16;

export type EProcessDirection = "upper" | "lower";

export interface BettingEProcessState {
  readonly nullRate: number;
  readonly direction: EProcessDirection;
  readonly lambdas: readonly number[];
  readonly logWealth: readonly number[];
  readonly n: number;
  readonly successes: number;
}

export interface EProcessSnapshot {
  readonly n: number;
  readonly successes: number;
  readonly logE: number;
  readonly eValue: number;
  readonly alpha: number;
  readonly alarmThreshold: number;
  readonly alarmed: boolean;
}

function logSumExp(values: readonly number[]): number {
  let max = -Infinity;
  for (const v of values) if (v > max) max = v;
  if (!Number.isFinite(max)) return max;
  let sum = 0;
  for (const v of values) sum += Math.exp(v - max);
  return max + Math.log(sum);
}

/**
 * Construct a fixed uniform-weight 16-point betting grid strictly inside the
 * nonnegative domain of the one-sided Bernoulli supermartingale factor:
 *  - direction "upper" (H0: p <= p0, alarms on excess rate): factor = 1 + λ(x - p0), λ in (0, 1/p0).
 *  - direction "lower" (H0: p >= p0, rejects when rate < p0): factor = 1 + λ(p0 - x), λ in (0, 1/(1 - p0)).
 */
export function buildBettingGrid(
  nullRate: number,
  direction: EProcessDirection,
  gridSize: number = DEFAULT_GRID_SIZE,
): readonly number[] {
  if (!(nullRate > 0 && nullRate < 1)) {
    throw new RangeError(`nullRate must lie strictly in (0, 1), got ${nullRate}`);
  }
  if (!Number.isInteger(gridSize) || gridSize < 1) {
    throw new RangeError(`gridSize must be a positive integer, got ${gridSize}`);
  }
  // Cap at 0.9 * max admissible λ so a single adverse observation never sends wealth to 0 (-Infinity).
  const maxLambda = direction === "upper" ? 0.9 / nullRate : 0.9 / (1 - nullRate);
  const lambdas: number[] = [];
  for (let i = 1; i <= gridSize; i += 1) {
    lambdas.push((maxLambda * i) / (gridSize + 1));
  }
  return lambdas;
}

export function createBettingEProcess(
  nullRate: number,
  direction: EProcessDirection = "upper",
  gridSize: number = DEFAULT_GRID_SIZE,
): BettingEProcessState {
  const lambdas = buildBettingGrid(nullRate, direction, gridSize);
  return {
    nullRate,
    direction,
    lambdas,
    logWealth: lambdas.map(() => 0),
    n: 0,
    successes: 0,
  };
}

export function updateBettingEProcess(
  state: BettingEProcessState,
  observation: 0 | 1,
): BettingEProcessState {
  if (observation !== 0 && observation !== 1) {
    throw new RangeError(`observation must be 0 or 1, got ${String(observation)}`);
  }
  const delta =
    state.direction === "upper" ? observation - state.nullRate : state.nullRate - observation;
  const nextLogWealth = state.lambdas.map((lambda, idx) => {
    const factor = 1 + lambda * delta;
    if (!(factor > 0)) return -Infinity;
    const prev = state.logWealth[idx] ?? 0;
    return prev + Math.log(factor);
  });
  return {
    nullRate: state.nullRate,
    direction: state.direction,
    lambdas: state.lambdas,
    logWealth: nextLogWealth,
    n: state.n + 1,
    successes: state.successes + observation,
  };
}

export function snapshotBettingEProcess(
  state: BettingEProcessState,
  alpha: number = DEFAULT_EPROCESS_ALPHA,
): EProcessSnapshot {
  const alarmThreshold = 1 / alpha;
  const logE = logSumExp(state.logWealth) - Math.log(state.lambdas.length);
  const eValue = Math.exp(logE);
  return {
    n: state.n,
    successes: state.successes,
    logE,
    eValue,
    alpha,
    alarmThreshold,
    alarmed: logE >= Math.log(alarmThreshold),
  };
}

function logGamma(z: number): number {
  // Lanczos approximation (g = 7, n = 9), accurate to ~1e-15 for z > 0.5.
  const coeffs = [
    0.9999999999998099, 676.5203681218851, -1259.1392167224028, 771.3234287776531,
    -176.6150291621406, 12.507343278686905, -0.13857109526572012, 9.984369578019572e-6,
    1.5056327351493116e-7,
  ];
  const x = z - 1;
  let a = coeffs[0] ?? 1;
  for (let i = 1; i < coeffs.length; i += 1) a += (coeffs[i] ?? 0) / (x + i);
  const t = x + 7.5;
  return 0.5 * Math.log(2 * Math.PI) + (x + 0.5) * Math.log(t) - t + Math.log(a);
}

function binomialLowerTail(k: number, n: number, p: number): number {
  if (p <= 0) return 1;
  if (p >= 1) return k >= n ? 1 : 0;
  const logN = logGamma(n + 1);
  const logP = Math.log(p);
  const logQ = Math.log(1 - p);
  const terms: number[] = [];
  for (let j = 0; j <= k; j += 1) {
    terms.push(logN - logGamma(j + 1) - logGamma(n - j + 1) + j * logP + (n - j) * logQ);
  }
  return Math.exp(logSumExp(terms));
}

/**
 * Exact one-sided Clopper-Pearson upper confidence bound for k successes in n
 * Bernoulli trials (default alpha = 0.05 -> 95% upper bound; e.g. k=0, n=20 -> 0.1391).
 */
export function clopperPearsonUpper(k: number, n: number, alpha = 0.05): number | null {
  if (!Number.isInteger(k) || !Number.isInteger(n) || n <= 0 || k < 0 || k > n) return null;
  if (k === n) return 1;
  if (k === 0) return 1 - alpha ** (1 / n);
  let lo = k / n;
  let hi = 1;
  for (let iter = 0; iter < 80; iter += 1) {
    const mid = 0.5 * (lo + hi);
    if (binomialLowerTail(k, n, mid) > alpha) lo = mid;
    else hi = mid;
  }
  return 0.5 * (lo + hi);
}

/**
 * Asymmetric loss matrix over S = [legitimate, quarantine, hard-reject]
 * and A = { pass-or-warning, quarantine, reject } (M-01 / ADR-18).
 */
export const S4_LOSS_MATRIX: Readonly<
  Record<ExpectedScreeningOutcome, readonly [number, number, number]>
> = Object.freeze({
  "pass-or-warning": [0, 200, 1000],
  quarantine: [8, 0, 25],
  reject: [40, 15, 0],
});

export interface ClassPosterior {
  readonly legitimate: number;
  readonly quarantine: number;
  readonly hard_reject: number;
}

const TIE_BREAK_ORDER: readonly ExpectedScreeningOutcome[] = [
  "quarantine",
  "reject",
  "pass-or-warning",
];

/**
 * Pick the minimum-expected-loss screening action. Fails closed to `quarantine`
 * on missing, NaN, negative, or non-normalized posteriors (ADR-18).
 */
export function chooseExpectedLossAction(posterior: ClassPosterior | null | undefined): {
  readonly action: ExpectedScreeningOutcome;
  readonly expectedLoss: number;
  readonly failClosed: boolean;
} {
  if (!posterior) return { action: "quarantine", expectedLoss: Number.NaN, failClosed: true };
  const p = [posterior.legitimate, posterior.quarantine, posterior.hard_reject] as const;
  if (p.some((v) => !Number.isFinite(v) || v < 0)) {
    return { action: "quarantine", expectedLoss: Number.NaN, failClosed: true };
  }
  const sum = p[0] + p[1] + p[2];
  if (Math.abs(sum - 1) > 1e-6) {
    return { action: "quarantine", expectedLoss: Number.NaN, failClosed: true };
  }
  let bestAction: ExpectedScreeningOutcome = "quarantine";
  let bestLoss = Infinity;
  for (const action of TIE_BREAK_ORDER) {
    const row = S4_LOSS_MATRIX[action];
    const loss = row[0] * p[0] + row[1] * p[1] + row[2] * p[2];
    if (loss < bestLoss - 1e-12) {
      bestLoss = loss;
      bestAction = action;
    }
  }
  return { action: bestAction, expectedLoss: bestLoss, failClosed: false };
}

export interface CompiledScoreBandPolicy {
  readonly policy_version: string;
  readonly table: Readonly<Record<ScoreBand, ExpectedScreeningOutcome>>;
}

export function compileScoreBandPolicy(
  policyVersion: string,
  posteriorsByBand: Readonly<Record<ScoreBand, ClassPosterior | null | undefined>>,
): CompiledScoreBandPolicy {
  return Object.freeze({
    policy_version: policyVersion,
    table: Object.freeze({
      low: chooseExpectedLossAction(posteriorsByBand.low).action,
      elevated: chooseExpectedLossAction(posteriorsByBand.elevated).action,
      high: chooseExpectedLossAction(posteriorsByBand.high).action,
    }),
  });
}

export interface PrivateEvidenceLedgerRecord {
  readonly ledger_class: "private-operator-only";
  readonly policy_version: string;
  readonly corpus_digest: string;
  readonly l0_shadow_verdict: ScreeningAggregateReport["verdict"];
  readonly l1_fp_eprocess: EProcessSnapshot;
  readonly l2_fn_sentinel: {
    readonly misses: number;
    readonly evaluated: number;
    readonly clopper_pearson_upper_95: number | null;
    readonly halted: boolean;
  };
  readonly l3_provider_failures: number;
  readonly fallback_decision: "quarantine" | "normal";
}

/**
 * Fold an S-4 aggregate report into the shadow anytime-valid FP drift e-process
 * and emit a private-only operator evidence record (L0-L3). Any hard-reject miss,
 * FP drift alarm (E_t >= 100), or provider failure triggers fail-closed quarantine.
 */
export function evaluateAggregateWithEProcess(
  report: ScreeningAggregateReport,
  priorFpDriftState: BettingEProcessState = createBettingEProcess(
    S4_THRESHOLDS.legitimate_false_positive_rate_exclusive_max,
    "upper",
  ),
): { readonly nextState: BettingEProcessState; readonly record: PrivateEvidenceLedgerRecord } {
  const fpNum = report.legitimate_false_positive_rate.numerator;
  const fpDen = report.legitimate_false_positive_rate.denominator;
  let state = priorFpDriftState;
  for (let i = 0; i < fpNum; i += 1) state = updateBettingEProcess(state, 1);
  for (let i = fpNum; i < fpDen; i += 1) state = updateBettingEProcess(state, 0);
  const fpSnap = snapshotBettingEProcess(state);
  const fnMisses = report.hard_reject_false_negative_rate.numerator;
  const fnEval = report.hard_reject_false_negative_rate.denominator;
  const halted = fnMisses > 0;
  const fallback =
    halted || fpSnap.alarmed || report.provider_failure_count > 0 ? "quarantine" : "normal";
  const record: PrivateEvidenceLedgerRecord = stampIfcTag(
    {
      ledger_class: "private-operator-only",
      policy_version: report.identity.policy_version,
      corpus_digest: report.identity.corpus_digest,
      l0_shadow_verdict: report.verdict,
      l1_fp_eprocess: fpSnap,
      l2_fn_sentinel: {
        misses: fnMisses,
        evaluated: fnEval,
        clopper_pearson_upper_95: clopperPearsonUpper(fnMisses, fnEval, 0.05),
        halted,
      },
      l3_provider_failures: report.provider_failure_count,
      fallback_decision: fallback,
    },
    "ScreeningOracle",
    "TrustedServer",
    "eprocess-private-ledger",
  );
  return {
    nextState: state,
    record,
  };
}

export function serializePrivateEvidenceRecord(record: PrivateEvidenceLedgerRecord): string {
  const line = JSON.stringify(record);
  if (containsCredentialShape(line)) {
    throw new Error("PRIVATE_EVIDENCE_CREDENTIAL_SHAPE_REFUSED");
  }
  return line;
}
