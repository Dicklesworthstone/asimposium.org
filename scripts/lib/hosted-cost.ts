/**
 * The verdict on a hosted cost receipt (bead ejsx.27). It believes no result:
 * it reads the raw answers beside the receipt, counts again, and computes the
 * monthly bill, every p95 and the cache ratio itself.
 *
 *   0   within the limits of Fable 15;
 *   1   over a limit, a changed file, counters that differ from the raw answers,
 *       or a receipt that is malformed or states results instead of counts;
 *   78  no proof either way: absent, incomplete, made up, local, too old, of
 *       another revision, with too little traffic, or with prices that nobody
 *       compared lately.
 *
 * A reason for 78 wins over a limit that was exceeded: numbers that prove
 * nothing do not prove a breach either. The breach is still listed.
 *
 * The bill covers what Fable 15 adds up: requests, CPU time, D1 rows, R2
 * operations, Durable Objects and Workers AI. Stored bytes and Vercel are not in
 * it, and every verdict says so.
 */
import { createHash } from "node:crypto";
import {
  HOSTED_COST_ROUTES,
  type HostedCostAnswer,
  type HostedCostCounters,
  type HostedCostReceipt,
  HostedCostReceiptSchema,
  HostedCostResponsesSchema,
  type HostedCostRoute,
  hostedCostReceiptChecksumText,
} from "@asimposium/contracts/hosted-cost-receipt";
import { computeLatencyDistribution } from "../../e2e/load-degradation/fellow-polling.ts";
import {
  type CloudflareUsage,
  grossUsd,
  monthlyBillUsd,
  outdatedPrices,
} from "./cloudflare-prices.ts";

/** Below these a window says too little about a month, or a p95 about its route. */
export const HOSTED_COST_MINIMUM = {
  active_fellows: 20,
  active_fellow_seconds: 3_600,
  accepted_writes: 100,
  worker_requests: 1_000,
  responses_per_route: 100,
  /** Responses of `cached_face_ttfb` that say "hit" or "miss". */
  cache_answers: 100,
} as const;
export const HOSTED_COST_MAX_AGE_DAYS = 30;

export interface HostedCostWorkload {
  readonly fellow_hours_per_month: number;
  readonly accepted_writes_per_month: number;
  /** Readers who poll /cursor at the full peak for the whole month, on top of the Fellows. */
  readonly cursor_requests_per_month: number;
  readonly cursor_cpu_ms_per_request: number;
}

export interface HostedCostLimits {
  readonly p95_ms: Readonly<Record<HostedCostRoute, number>>;
  readonly usd_per_month: number;
  readonly cache_hit_ratio: number;
}

export interface HostedCostVerdict {
  readonly record: "hosted-cost-verdict";
  readonly status: "pass" | "fail" | "blocked";
  readonly code:
    | "COST_MODEL_PASS"
    | "COST_MODEL_EXCEEDED"
    | "RECEIPT_INVALID"
    | "S2_COST_MEASUREMENT_UNAVAILABLE"
    | "RECEIPT_PROVES_NOTHING";
  readonly exit_code: 0 | 1 | 78;
  readonly reasons: readonly string[];
  readonly over_limit: readonly string[];
  /** The time that every age was measured against. */
  readonly judged_at: string;
  readonly not_in_the_bill: readonly string[];
  /** The command that gives this verdict again. The command line adds it. */
  readonly repeat?: string;
  readonly computed?: {
    readonly run_id: string;
    readonly revision: string;
    readonly worker_version_id: string;
    readonly usd_per_month: number;
    readonly usd_per_active_fellow_hour: number;
    readonly usd_per_accepted_write: number;
    /** Null when more than five in a hundred requests of a route had no answer. */
    readonly p95_ms: Readonly<Partial<Record<HostedCostRoute, number | null>>>;
    readonly cache_hit_ratio: number | null;
  };
}

/** The raw answers do not say what the script needs. Never a pass, and no breach. */
class Incomplete extends Error {}
/** The file is not what a run writes. */
class Invalid extends Error {}

const DAY_MS = 24 * 60 * 60 * 1000;
/** A request without an answer is slower than every request with one. */
const NO_ANSWER_MS = Number.MAX_VALUE;
const sha256 = (value: Uint8Array | string) => createHash("sha256").update(value).digest("hex");

function json(bytes: Uint8Array, name: string): unknown {
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
  } catch {
    throw new Invalid(`${name}: not JSON`);
  }
}

type Row = Readonly<Record<string, unknown>>;
const object = (value: unknown): Row =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Row) : {};

/**
 * Where each count stands in Cloudflare's answers. The documentation shows sums
 * for requests, D1 rows, R2 operations and Durable Object requests. It shows none
 * for CPU time, neurons and active time: those three names are unconfirmed until
 * a first real query. A name that is wrong is missing from the answer, and a
 * missing name ends with 78.
 */
const DATA_SETS = {
  workers: "workersInvocationsAdaptive",
  d1: "d1AnalyticsAdaptiveGroups",
  r2: "r2OperationsAdaptiveGroups",
  "durable-object-requests": "durableObjectsInvocationsAdaptiveGroups",
  "durable-object-time": "durableObjectsPeriodicGroups",
  ai: "aiInferenceAdaptiveGroups",
} as const;

/** developers.cloudflare.com/r2/pricing, read on 2026-12-25. */
const R2_CLASS_A = new Set([
  "ListBuckets",
  "PutBucket",
  "ListObjects",
  "PutObject",
  "CopyObject",
  "CompleteMultipartUpload",
  "CreateMultipartUpload",
  "LifecycleStorageTierTransition",
  "ListMultipartUploads",
  "UploadPart",
  "UploadPartCopy",
  "ListParts",
  "PutBucketEncryption",
  "PutBucketCors",
  "PutBucketLifecycleConfiguration",
]);
const R2_CLASS_B = new Set([
  "HeadBucket",
  "HeadObject",
  "GetObject",
  "UsageSummary",
  "GetBucketEncryption",
  "GetBucketLocation",
  "GetBucketCors",
  "GetBucketLifecycleConfiguration",
]);
const R2_FREE = new Set(["DeleteObject", "DeleteBucket", "AbortMultipartUpload"]);

function rowsOf(answer: keyof typeof DATA_SETS, value: unknown, query: string): readonly Row[] {
  const root = object(value);
  if (root.errors !== null && root.errors !== undefined)
    throw new Incomplete(`${answer}: the answer reports errors`);
  const accounts = object(object(root.data).viewer).accounts;
  const rows =
    Array.isArray(accounts) && accounts.length === 1
      ? object(accounts[0])[DATA_SETS[answer]]
      : undefined;
  if (!Array.isArray(rows)) throw new Incomplete(`${answer}: no ${DATA_SETS[answer]}`);
  // Every run touches all six services, so nothing means a filter that names something else.
  if (rows.length === 0) throw new Incomplete(`${answer}: the answer has no rows`);
  const limit = new RegExp(`\\b${DATA_SETS[answer]}\\s*\\([^)]*\\blimit:\\s*(\\d+)`).exec(
    query,
  )?.[1];
  // As many rows as were asked for means that more may exist.
  if (limit === undefined || rows.length >= Number(limit))
    throw new Incomplete(`${answer}: the answer may be cut off`);
  return rows.map(object);
}

function total(answer: string, rows: readonly Row[], field: string): number {
  return rows.reduce((sum, row) => {
    const value = object(row.sum)[field];
    if (typeof value !== "number" || !Number.isFinite(value) || value < 0)
      throw new Incomplete(`${answer}: no sum.${field}`);
    return sum + value;
  }, 0);
}

/** Counts again from the raw answers. */
export function countAnswers(
  answers: ReadonlyMap<HostedCostAnswer, { readonly value: unknown; readonly query: string }>,
): {
  readonly counters: HostedCostCounters;
  readonly times: ReadonlyMap<HostedCostRoute, number[]>;
  readonly fromTheWorker: number;
} {
  const of = (answer: HostedCostAnswer) => {
    const found = answers.get(answer);
    if (found === undefined) throw new Incomplete(`${answer}: absent`);
    return found;
  };
  const rows = (answer: keyof typeof DATA_SETS) => {
    const { value, query } = of(answer);
    return rowsOf(answer, value, query);
  };
  const workers = rows("workers");
  const d1 = rows("d1");
  const r2 = { a: 0, b: 0 };
  for (const row of rows("r2")) {
    const action = String(object(row.dimensions).actionType);
    const requests = total("r2", [row], "requests");
    if (R2_CLASS_A.has(action)) r2.a += requests;
    else if (R2_CLASS_B.has(action)) r2.b += requests;
    else if (!R2_FREE.has(action)) throw new Incomplete(`r2: unknown operation ${action}`);
  }

  // `wrangler d1 execute --json` answers with one entry per statement.
  const ledger = of("ledger").value;
  const entry = Array.isArray(ledger) && ledger.length === 1 ? object(ledger[0]) : {};
  const line =
    entry.success === true && Array.isArray(entry.results) && entry.results.length === 1
      ? object(entry.results[0])
      : {};
  const count = (field: string) => {
    const value = line[field];
    if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0)
      throw new Incomplete(`ledger: no ${field}`);
    return value;
  };

  const parsed = HostedCostResponsesSchema.safeParse(of("responses").value);
  if (!parsed.success) throw new Incomplete("responses: not a list of timed responses");
  const { responses } = parsed.data;
  const times = new Map<HostedCostRoute, number[]>(HOSTED_COST_ROUTES.map((route) => [route, []]));
  for (const { route, ms } of responses) times.get(route)?.push(ms ?? NO_ANSWER_MS);
  const cached = (said: "hit" | "miss") =>
    responses.filter(({ route, cache }) => route === "cached_face_ttfb" && cache === said).length;

  return {
    times,
    /** Responses that Cloudflare's cache cannot have given without the Worker. */
    fromTheWorker: responses.filter(({ ms, cache }) => ms !== null && cache !== "hit").length,
    counters: {
      worker_requests: total("workers", workers, "requests"),
      worker_cpu_us: Math.round(total("workers", workers, "cpuTimeUs")),
      d1_rows_read: total("d1", d1, "rowsRead"),
      d1_rows_written: total("d1", d1, "rowsWritten"),
      r2_class_a: r2.a,
      r2_class_b: r2.b,
      durable_object_requests: total(
        "durable-object-requests",
        rows("durable-object-requests"),
        "requests",
      ),
      durable_object_active_us: Math.round(
        total("durable-object-time", rows("durable-object-time"), "activeTime"),
      ),
      ai_neurons_milli: Math.round(total("ai", rows("ai"), "totalNeurons") * 1_000),
      cache_hits: cached("hit"),
      cache_misses: cached("miss"),
      active_fellows: count("active_fellows"),
      active_fellow_seconds: count("active_fellow_seconds"),
      accepted_writes: count("accepted_writes"),
    },
  };
}

/** The counts in the units that Cloudflare bills. A Durable Object is billed as 128 MB. */
export function billedUsage(counters: HostedCostCounters): CloudflareUsage {
  return {
    worker_requests: counters.worker_requests,
    worker_cpu_ms: counters.worker_cpu_us / 1_000,
    d1_rows_read: counters.d1_rows_read,
    d1_rows_written: counters.d1_rows_written,
    r2_class_a: counters.r2_class_a,
    r2_class_b: counters.r2_class_b,
    durable_object_requests: counters.durable_object_requests,
    durable_object_gb_seconds: (counters.durable_object_active_us / 1_000_000) * 0.128,
    ai_neurons: counters.ai_neurons_milli / 1_000,
  };
}

/**
 * One month of the plan's workload at the measured rates. The window can be
 * scaled by active Fellow-hours or by accepted writes; the dearer one counts.
 */
export function projectedMonthUsd(
  counters: HostedCostCounters,
  workload: HostedCostWorkload,
): number {
  const usage = billedUsage(counters);
  const scales = [
    workload.fellow_hours_per_month / (counters.active_fellow_seconds / 3_600),
    workload.accepted_writes_per_month / counters.accepted_writes,
  ];
  const month = (scale: number) => {
    const scaled = Object.fromEntries(
      Object.entries(usage).map(([name, used]) => [name, used * scale]),
    ) as Record<keyof CloudflareUsage, number>;
    scaled.worker_requests += workload.cursor_requests_per_month;
    scaled.worker_cpu_ms += workload.cursor_requests_per_month * workload.cursor_cpu_ms_per_request;
    return monthlyBillUsd(scaled).total;
  };
  return Math.max(...scales.map(month));
}

export interface HostedCostInput {
  readonly receipt: Uint8Array | undefined;
  /** The bytes of `<answer>.json` beside the receipt. */
  readonly readAnswer: (answer: HostedCostAnswer) => Uint8Array | undefined;
  /** The revision whose cost is in question. */
  readonly revision: string;
  readonly now: Date;
  readonly workload: HostedCostWorkload;
  readonly limits: HostedCostLimits;
}

function readReceipt(bytes: Uint8Array): HostedCostReceipt {
  const value = object(json(bytes, "receipt"));
  if (value.schema_version === "s2-staging-cost-receipt-v1")
    throw new Invalid("receipt: an old file that states its own results");
  const parsed = HostedCostReceiptSchema.safeParse(value);
  if (!parsed.success) {
    const places = parsed.error.issues.map(
      ({ path, code }) => `${path.join(".") || "receipt"} ${code}`,
    );
    throw new Invalid(`receipt: ${places.slice(0, 5).join(", ")}`);
  }
  if (sha256(hostedCostReceiptChecksumText(parsed.data)) !== parsed.data.checksum_sha256)
    throw new Invalid("receipt: changed after it was written");
  return parsed.data;
}

export function judgeHostedCost(input: HostedCostInput): HostedCostVerdict {
  const common = {
    record: "hosted-cost-verdict",
    judged_at: input.now.toISOString(),
    not_in_the_bill: ["stored bytes in D1 and R2", "Vercel"],
  } as const;
  const blocked = (
    reasons: string[],
    rest: Partial<HostedCostVerdict> = {},
  ): HostedCostVerdict => ({
    ...common,
    status: "blocked",
    code: "RECEIPT_PROVES_NOTHING",
    exit_code: 78,
    reasons,
    over_limit: [],
    ...rest,
  });
  if (input.receipt === undefined)
    return blocked(["receipt: absent or unreadable"], { code: "S2_COST_MEASUREMENT_UNAVAILABLE" });
  try {
    const receipt = readReceipt(input.receipt);
    const answers = new Map<HostedCostAnswer, { value: unknown; query: string }>();
    for (const { answer, sha256: digest, bytes: size, query } of receipt.answers) {
      const bytes = input.readAnswer(answer);
      if (bytes === undefined) throw new Incomplete(`${answer}: absent or unreadable`);
      if (bytes.byteLength !== size || sha256(bytes) !== digest)
        throw new Invalid(`${answer}: changed after the run`);
      // The timed responses come from the load client, all others from a query for this window.
      if (
        answer !== "responses" &&
        !(query.includes(receipt.window.started_at) && query.includes(receipt.window.ended_at))
      )
        throw new Invalid(`${answer}: the query does not name the window`);
      answers.set(answer, { value: json(bytes, answer), query });
    }
    const { counters, times, fromTheWorker } = countAnswers(answers);
    const wrong = (Object.keys(counters) as (keyof HostedCostCounters)[]).filter(
      (name) => counters[name] !== receipt.counters[name],
    );
    if (wrong.length > 0)
      throw new Invalid(`counters: ${wrong.join(", ")} differ from the raw answers`);

    const reasons: string[] = [];
    if (receipt.synthetic) reasons.push("the data are made up");
    if (receipt.environment !== "staging") reasons.push("measured on a local run");
    if (receipt.revision !== input.revision) reasons.push("measured on another revision");
    const age = (input.now.getTime() - Date.parse(receipt.window.ended_at)) / DAY_MS;
    if (age < 0) reasons.push("judged at a time before the run ended");
    if (age > HOSTED_COST_MAX_AGE_DAYS) reasons.push("measured too long ago");
    const old = outdatedPrices(input.now);
    if (old.length > 0) reasons.push(`prices not compared lately: ${old.join(", ")}`);
    const { responses_per_route, cache_answers, ...least } = HOSTED_COST_MINIMUM;
    for (const [name, minimum] of Object.entries(least) as [keyof typeof least, number][])
      if (counters[name] < minimum) reasons.push(`too little traffic: ${name}`);
    for (const [route, samples] of times)
      if (samples.length < responses_per_route) reasons.push(`too few responses: ${route}`);
    const looked = counters.cache_hits + counters.cache_misses;
    if (looked < cache_answers)
      reasons.push("too few cached pages say whether they came from the cache");
    // A query that counts a session or an event twice makes every Fellow-hour and write cheaper.
    const { started_at, ended_at } = receipt.window;
    const seconds = (Date.parse(ended_at) - Date.parse(started_at)) / 1_000;
    if (counters.active_fellow_seconds > counters.active_fellows * seconds)
      reasons.push("impossible: more active seconds than the Fellows had in the window");
    if (counters.accepted_writes > counters.worker_requests)
      reasons.push("impossible: more accepted writes than requests");
    if (fromTheWorker > counters.worker_requests)
      reasons.push("impossible: more responses than requests");
    if (counters.active_fellow_seconds === 0 || counters.accepted_writes === 0)
      return blocked(reasons);

    const usd = projectedMonthUsd(counters, input.workload);
    const gross = grossUsd(billedUsage(counters));
    const p95_ms: Partial<Record<HostedCostRoute, number | null>> = {};
    const over_limit: string[] = [];
    for (const [route, samples] of times) {
      if (samples.length === 0) continue;
      const { p95_ms: p95 } = computeLatencyDistribution(samples);
      p95_ms[route] = p95 === NO_ANSWER_MS ? null : p95;
      if (p95 >= input.limits.p95_ms[route]) over_limit.push(`p95 ${route}`);
    }
    const ratio = looked === 0 ? null : counters.cache_hits / looked;
    if (usd > input.limits.usd_per_month) over_limit.push("usd per month");
    if (ratio !== null && ratio < input.limits.cache_hit_ratio) over_limit.push("cache hit ratio");
    const rest = {
      over_limit,
      computed: {
        run_id: receipt.run_id,
        revision: receipt.revision,
        worker_version_id: receipt.worker_version_id,
        usd_per_month: Math.ceil(usd * 100) / 100,
        usd_per_active_fellow_hour: gross / (counters.active_fellow_seconds / 3_600),
        usd_per_accepted_write: gross / counters.accepted_writes,
        p95_ms,
        cache_hit_ratio: ratio,
      },
    };
    if (reasons.length > 0) return blocked(reasons, rest);
    return over_limit.length > 0
      ? { ...common, status: "fail", code: "COST_MODEL_EXCEEDED", exit_code: 1, reasons, ...rest }
      : { ...common, status: "pass", code: "COST_MODEL_PASS", exit_code: 0, reasons, ...rest };
  } catch (error) {
    if (error instanceof Incomplete) return blocked([error.message]);
    if (!(error instanceof Invalid)) throw error;
    return {
      ...common,
      status: "fail",
      code: "RECEIPT_INVALID",
      exit_code: 1,
      reasons: [error.message],
      over_limit: [],
    };
  }
}
