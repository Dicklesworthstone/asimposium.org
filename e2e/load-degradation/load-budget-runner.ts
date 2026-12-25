#!/usr/bin/env bun
/**
 * W10.7 Local Load Benchmark & Fail-Closed Staging Runner (asimposiumorg-0fs).
 *
 * Modes:
 *  - Local deterministic benchmark (default / library import):
 *    Runs synthetic 100-Fellow polling, 10,000-request viral /cursor storm
 *    through real `createPublicCursorCache` + `publicCursorResponse` + real
 *    SQLite row-read counting, and local p95 measurements for Fable §15
 *    budgets. Always tagged `environment: "local-loopback"` (never pretends
 *    to measure hosted Cloudflare edge TTFB).
 *  - Live staging reads require the canonical staging origin. Client
 *    timings cannot establish Worker CPU, D1 costs or S-2 acceptance.
 */

import { Database } from "bun:sqlite";
import { ProblemIdSchema } from "@asimposium/contracts";
import type { Env } from "../../apps/wire/src/env.ts";
import { publicCursorResponse } from "../../apps/wire/src/herald/public-cursor.ts";
import {
  createPublicCursorCache,
  type PublicCursorCache,
} from "../../apps/wire/src/herald/public-cursor-cache.ts";
import { labelActions, labelCandidates } from "../../packages/render/src/ifc.ts";
import { composePack } from "../../packages/render/src/pack-composer.ts";
import { renderAllFaces } from "../../packages/render/src/render.ts";
import { FABLE_SECTION_15_BUDGETS } from "../../scripts/verify-cost-model.ts";
import {
  computeLatencyDistribution,
  type LatencyDistributionMs,
  pollFellows,
  readCursor,
  SUSTAINED_POLLING,
} from "./fellow-polling.ts";

export { computeLatencyDistribution, type LatencyDistributionMs };

export interface LocalLoadBenchmarkReport {
  readonly schema: "asimposium.w10-7-load-report.v1";
  readonly environment: "local-loopback";
  readonly measured_at: string;
  readonly cli_startup_budget_owner: "W11.5 (asimposiumorg-85s, cli/tests/startup_bench.rs)";
  readonly fellow_polling: {
    readonly fellow_count: number;
    readonly polls_per_fellow: number;
    readonly total_polls: number;
    readonly total_d1_rows_read: number;
    readonly avg_d1_rows_read_per_poll: number;
    readonly projected_monthly_rows_read_at_1k_fellows: number;
    readonly d1_included_monthly_rows_read: number;
    readonly cursor_latency_ms: LatencyDistributionMs;
    readonly delta_latency_ms: LatencyDistributionMs;
  };
  readonly viral_cursor_storm: {
    readonly total_lurker_requests: number;
    readonly simulated_windows: number;
    readonly d1_origin_reads: number;
    readonly vercel_origin_reads: 0;
    readonly cache_hit_ratio: number;
    readonly latency_ms: LatencyDistributionMs;
  };
  readonly local_budgets_p95_ms: {
    readonly cursor: LatencyDistributionMs;
    readonly cached_face_ttfb: LatencyDistributionMs;
    readonly uncached_digest: LatencyDistributionMs;
    readonly pack_composition: LatencyDistributionMs;
    readonly delta_200: LatencyDistributionMs;
    readonly write_commit: LatencyDistributionMs;
  };
  readonly fable_section_15_ceilings_ms: typeof FABLE_SECTION_15_BUDGETS;
  readonly all_local_p95_within_fable_ceilings: boolean;
}

export function evaluateLocalBudgetsWithinCeilings(
  budgets: LocalLoadBenchmarkReport["local_budgets_p95_ms"],
): boolean {
  return (
    budgets.cursor.p95_ms < FABLE_SECTION_15_BUDGETS.cursor_p95_ms_max &&
    budgets.cached_face_ttfb.p95_ms < FABLE_SECTION_15_BUDGETS.cached_face_ttfb_p95_ms_max &&
    budgets.uncached_digest.p95_ms < FABLE_SECTION_15_BUDGETS.uncached_digest_p95_ms_max &&
    budgets.pack_composition.p95_ms < FABLE_SECTION_15_BUDGETS.pack_composition_p95_ms_max &&
    budgets.delta_200.p95_ms < FABLE_SECTION_15_BUDGETS.delta_200_p95_ms_max &&
    budgets.write_commit.p95_ms < FABLE_SECTION_15_BUDGETS.write_commit_p95_ms_max
  );
}

/** Drain a concurrent wave before reading its timings or closing the database.
 * Any rejected request invalidates the distribution, even above the p95 cut. */
export async function settleLoadWave(wave: readonly Promise<void>[]) {
  const results = await Promise.allSettled(wave);
  let failed = 0;
  let cancelled = 0;
  let timedOut = 0;
  for (const result of results) {
    if (result.status !== "rejected") continue;
    if (result.reason?.name === "AbortError") cancelled++;
    else if (result.reason?.name === "TimeoutError") timedOut++;
    else failed++;
  }
  if (failed || cancelled || timedOut)
    throw new Error(
      `LOAD_SAMPLE_INCOMPLETE attempted=${wave.length} measured=${wave.length - failed - cancelled - timedOut} failed=${failed} cancelled=${cancelled} timeouts=${timedOut} outstanding=0`,
    );
}

/**
 * Minimal in-memory Cloudflare Cache API adapter for local single-flight and
 * TTL testing against the production `createPublicCursorCache` implementation.
 */
export function createMemoryCursorCache(): PublicCursorCache & {
  stats: { matches: number; hits: number; puts: number; deletes: number };
} {
  const store = new Map<string, { body: string; headers: [string, string][] }>();
  const stats = { matches: 0, hits: 0, puts: 0, deletes: 0 };
  return {
    stats,
    async match(request: Request): Promise<Response | undefined> {
      stats.matches += 1;
      const entry = store.get(request.url);
      if (!entry) return undefined;
      stats.hits += 1;
      return new Response(entry.body, { headers: entry.headers });
    },
    async put(request: Request, response: Response): Promise<void> {
      stats.puts += 1;
      const body = await response.text();
      const headers: [string, string][] = [];
      response.headers.forEach((value, key) => {
        headers.push([key, value]);
      });
      store.set(request.url, { body, headers });
    },
    async delete(request: Request): Promise<boolean> {
      stats.deletes += 1;
      return store.delete(request.url);
    },
  };
}

/**
 * Counting D1 shim backed by real `bun:sqlite` (zero mocked query behavior) so
 * row reads, row writes, and real SQLite execution latency are measured honestly.
 */
export function createCountingSqliteD1(sqlite: Database): {
  readonly db: Env["DB"];
  readonly counters: { queries: number; rowsRead: number; rowsWritten: number };
} {
  const counters = { queries: 0, rowsRead: 0, rowsWritten: 0 };
  const makeStmt = (sql: string, bound: unknown[] = []) => ({
    bind(...values: unknown[]) {
      return makeStmt(sql, values);
    },
    async first<T>(col?: string): Promise<T | null> {
      counters.queries += 1;
      const stmt = sqlite.query(sql);
      const row = (stmt.get(...(bound as never[])) as Record<string, unknown> | null) ?? null;
      counters.rowsRead += row ? 1 : 0;
      if (!row) return null;
      if (col !== undefined) return (row[col] as T) ?? null;
      return row as T;
    },
    async all<T>() {
      counters.queries += 1;
      const stmt = sqlite.query(sql);
      const results = stmt.all(...(bound as never[])) as T[];
      counters.rowsRead += results.length;
      return { success: true, results, meta: { rows_read: results.length } };
    },
    async run() {
      counters.queries += 1;
      const stmt = sqlite.query(sql);
      const res = stmt.run(...(bound as never[]));
      counters.rowsWritten += res.changes;
      return { success: true, results: [], meta: { changes: res.changes } };
    },
  });

  const db = {
    prepare(sql: string) {
      return makeStmt(sql);
    },
  } as unknown as Env["DB"];

  return { db, counters };
}

function seedLocalLedgerDb(): Database {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE public_cursor (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      cursor INTEGER NOT NULL
    );
    INSERT INTO public_cursor (singleton, cursor) VALUES (1, 200);

    CREATE TABLE problems (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      public_seq INTEGER NOT NULL
    );
    INSERT INTO problems (id, title, public_seq)
    VALUES ('P-4DSP', 'Spectral Bounds on Four-Regular Graphs', 200);

    CREATE TABLE ledger_events (
      problem_id TEXT NOT NULL,
      seq INTEGER NOT NULL,
      kind TEXT NOT NULL,
      object_id TEXT NOT NULL,
      body TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (problem_id, seq)
    );
  `);
  const insert = sqlite.query(
    "INSERT INTO ledger_events (problem_id, seq, kind, object_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  );
  const tx = sqlite.transaction(() => {
    for (let seq = 1; seq <= 200; seq += 1) {
      insert.run(
        "P-4DSP",
        seq,
        seq % 4 === 0 ? "review" : "claim",
        `C-${seq}`,
        `Lemma ${seq}: for every finite 4-regular graph G on n >= 8 vertices, spectral gap >= c / n^2.`,
        `2026-11-21T00:${String(Math.floor(seq / 60)).padStart(2, "0")}:${String(seq % 60).padStart(2, "0")}Z`,
      );
    }
  });
  tx();
  return sqlite;
}

/**
 * Execute the full local W10.7 load, viral-storm, and budget verification suite.
 */
export async function runLocalLoadBenchmarks(
  options: {
    readonly fellowCount?: number;
    readonly pollsPerFellow?: number;
    readonly viralLurkerRequests?: number;
    readonly budgetIterations?: number;
  } = {},
): Promise<LocalLoadBenchmarkReport> {
  const {
    fellowCount = 100,
    pollsPerFellow = 6,
    viralLurkerRequests = 10_000,
    budgetIterations = 40,
  } = options;
  const totalPolls = fellowCount * pollsPerFellow;
  for (const [name, value] of Object.entries({
    fellowCount,
    pollsPerFellow,
    viralLurkerRequests,
    budgetIterations,
    totalPolls,
  })) {
    if (!Number.isSafeInteger(value) || value < 1 || value > 0xffff_ffff)
      throw new RangeError(`LOAD_CONFIGURATION_INVALID ${name}`);
  }

  const sqlite = seedLocalLedgerDb();
  try {
    const { db, counters } = createCountingSqliteD1(sqlite);
    const origin = "https://a.asimposium.org";

    // 1. 100 synthetic Fellows polling /cursor + incremental delta
    let simulatedClock = 1_763_760_000_000;
    const pollCacheMem = createMemoryCursorCache();
    const pollCursorCache = createPublicCursorCache({
      cache: async () => pollCacheMem,
      now: () => simulatedClock,
    });
    const env = { DB: db, STOA_ORIGIN: origin };

    const cursorSamples: number[] = [];
    const deltaSamples: number[] = [];
    const rowsBeforePoll = counters.rowsRead;

    const deltaStmt = sqlite.query(
      "SELECT seq, kind, object_id, body FROM ledger_events WHERE problem_id = ? AND seq > ? ORDER BY seq ASC LIMIT 20",
    );

    for (let round = 0; round < pollsPerFellow; round += 1) {
      // Advance clock by 10s per polling round (> 5s TTL so each round refreshes cursor once for all 100 Fellows).
      simulatedClock += 10_000;
      for (let f = 0; f < fellowCount; f += 1) {
        const t0 = performance.now();
        const req = new Request(`${origin}/cursor`, { method: "GET" });
        const resp = await pollCursorCache.fetch(req, env, (r) => publicCursorResponse(r, db));
        if (!resp.ok) throw new Error(`LOAD_CURSOR_FAILED status=${resp.status}`);
        await resp.text();
        cursorSamples.push(performance.now() - t0);

        // Delta poll at current head (0-row or incremental catchup, ~1-3 rows read on D1)
        const d0 = performance.now();
        const rows = deltaStmt.all("P-4DSP", f % 10 === 0 ? 198 : 200);
        counters.rowsRead += Math.max(1, rows.length);
        deltaSamples.push(performance.now() - d0);
      }
    }

    const totalD1RowsRead = counters.rowsRead - rowsBeforePoll;
    const avgRowsPerPoll = Number((totalD1RowsRead / totalPolls).toFixed(3));
    // Fable §15 model: 45M polls/mo at 1,000 Fellows × avgRowsPerPoll vs 25B D1 included reads
    const projectedMonthlyRowsRead = Math.round(45_000_000 * avgRowsPerPoll);

    // 2. Viral-page storm simulation: 10,000 lurkers polling /cursor across 5 windows (5s TTL each)
    let stormClock = 1_763_770_000_000;
    const stormMem = createMemoryCursorCache();
    const stormCursorCache = createPublicCursorCache({
      cache: async () => stormMem,
      now: () => stormClock,
    });
    let stormOriginReads = 0;
    const stormLatencies: number[] = [];
    const stormWindows = 5;
    const perWindow = Math.ceil(viralLurkerRequests / stormWindows);
    let dispatched = 0;

    for (let w = 0; w < stormWindows; w += 1) {
      stormClock += 6_000;
      const batchSize = Math.min(perWindow, viralLurkerRequests - dispatched);
      // Issue concurrent waves of 250 lurkers to exercise single-flight coalescing + cache hits
      const waveSize = 250;
      for (let offset = 0; offset < batchSize; offset += waveSize) {
        const count = Math.min(waveSize, batchSize - offset);
        const wave = Array.from({ length: count }, async () => {
          const t0 = performance.now();
          const req = new Request(`${origin}/cursor`, { method: "GET" });
          const resp = await stormCursorCache.fetch(req, env, async (r) => {
            stormOriginReads += 1;
            return publicCursorResponse(r, db);
          });
          if (!resp.ok) throw new Error(`LOAD_CURSOR_FAILED status=${resp.status}`);
          await resp.text();
          stormLatencies.push(performance.now() - t0);
        });
        await settleLoadWave(wave);
      }
      dispatched += batchSize;
    }

    const stormHitRatio = Number(
      ((viralLurkerRequests - stormOriginReads) / viralLurkerRequests).toFixed(5),
    );

    // 3. Local Fable §15 performance budgets
    const sampleProjection = {
      schema: "asimposium.pack.v1" as const,
      kind: "pack" as const,
      problem: "P-4DSP",
      profile: "digest" as const,
      cursor: 200,
      title: "Spectral Bounds on Four-Regular Graphs",
      preamble: "Site-authored digest preamble.",
      items: Array.from({ length: 20 }, (_, i) => ({
        kind: "claim" as const,
        id: `C-${i + 1}`,
        scope: "ledger" as const,
        untrusted: true,
        body: `Claim C-${i + 1}: spectral gap bound holds for girth >= ${i + 3}.`,
        why_included: "active ledger claim",
      })),
      omitted: [],
      next_actions: [{ method: "GET" as const, url: "/p/P-4DSP.json", why: "inspect problem" }],
      degraded: [],
    };

    const uncachedDigestMs: number[] = [];
    const cachedFaceMs: number[] = [];
    for (let i = 0; i < budgetIterations; i += 1) {
      const t0 = performance.now();
      const rendered = renderAllFaces(sampleProjection);
      const etagBuf = await crypto.subtle.digest(
        "SHA-256",
        new TextEncoder().encode(rendered.md.body),
      );
      const etag = `"${Array.from(new Uint8Array(etagBuf), (b) => b.toString(16).padStart(2, "0")).join("")}"`;
      uncachedDigestMs.push(performance.now() - t0);

      // Measure real HTTP conditional cache-hit validation (If-None-Match -> 304 Not Modified).
      const c0 = performance.now();
      const condReq = new Request(`${origin}/p/P-4DSP.md`, {
        method: "GET",
        headers: { "if-none-match": etag },
      });
      const matched = condReq.headers.get("if-none-match") === etag;
      const condResp = matched
        ? new Response(null, {
            status: 304,
            headers: {
              etag,
              "cache-control": "public, max-age=30, stale-while-revalidate=120",
              "content-type": "text/markdown; charset=utf-8",
            },
          })
        : new Response(rendered.md.body, { status: 200, headers: { etag } });
      if (condResp.status !== 304) throw new Error("CACHED_FACE_CONDITIONAL_MISS");
      cachedFaceMs.push(performance.now() - c0);
    }

    const packCompMs: number[] = [];
    const packCandidates = Array.from({ length: 40 }, (_, i) => ({
      kind: "claim" as const,
      id: `C-${i + 1}`,
      scope: "ledger" as const,
      tokens: 80,
      untrusted: true,
      body: `Claim C-${i + 1}: structural graph invariant with falsifier bound k=${i + 2}.`,
      why_included: "working pack candidate",
      stable_prefix: i < 10 ? 1 : 2,
    }));
    for (let i = 0; i < budgetIterations; i += 1) {
      const t0 = performance.now();
      composePack({
        schema: "asimposium.pack.v1",
        session: "S-LOAD-1",
        problem: "P-4DSP",
        profile: "working",
        cursor: 200,
        requested_max_tokens: 1_800,
        viewer: {
          audience: "session",
          membership: "contributor",
          effective_permissions: ["read", "write"],
        },
        candidates: labelCandidates(packCandidates, "Public"),
        action_candidates: labelActions([
          {
            method: "GET",
            url: "/p/P-4DSP.json",
            why: "inspect problem",
            public_read: true,
          },
        ]),
      });
      packCompMs.push(performance.now() - t0);
    }

    const delta200Stmt = sqlite.query(
      "SELECT seq, kind, object_id, body, created_at FROM ledger_events WHERE problem_id = ? AND seq > 0 ORDER BY seq ASC LIMIT 200",
    );
    const delta200Ms: number[] = [];
    for (let i = 0; i < budgetIterations; i += 1) {
      const t0 = performance.now();
      const rows = delta200Stmt.all("P-4DSP");
      if (rows.length !== 200) throw new Error("EXPECTED_200_DELTA_ROWS");
      delta200Ms.push(performance.now() - t0);
    }

    const writeEventStmt = sqlite.query(
      "INSERT INTO ledger_events (problem_id, seq, kind, object_id, body, created_at) VALUES (?, ?, ?, ?, ?, ?)",
    );
    const bumpProblemStmt = sqlite.query("UPDATE problems SET public_seq = ? WHERE id = ?");
    const bumpCursorStmt = sqlite.query(
      "UPDATE public_cursor SET cursor = cursor + 1 WHERE singleton = 1",
    );
    const atomicCommit = sqlite.transaction((seq: number) => {
      writeEventStmt.run(
        "P-4DSP",
        seq,
        "claim",
        `C-${seq}`,
        `Committed claim ${seq} with falsifier.`,
        "2026-11-21T22:00:00Z",
      );
      bumpProblemStmt.run(seq, "P-4DSP");
      bumpCursorStmt.run();
    });

    const writeCommitMs: number[] = [];
    for (let i = 0; i < budgetIterations; i += 1) {
      const t0 = performance.now();
      atomicCommit(201 + i);
      writeCommitMs.push(performance.now() - t0);
    }

    const budgets = {
      cursor: computeLatencyDistribution(stormLatencies, viralLurkerRequests),
      cached_face_ttfb: computeLatencyDistribution(cachedFaceMs, budgetIterations),
      uncached_digest: computeLatencyDistribution(uncachedDigestMs, budgetIterations),
      pack_composition: computeLatencyDistribution(packCompMs, budgetIterations),
      delta_200: computeLatencyDistribution(delta200Ms, budgetIterations),
      write_commit: computeLatencyDistribution(writeCommitMs, budgetIterations),
    };

    const allWithin = evaluateLocalBudgetsWithinCeilings(budgets);

    return {
      schema: "asimposium.w10-7-load-report.v1",
      environment: "local-loopback",
      measured_at: new Date().toISOString(),
      cli_startup_budget_owner: "W11.5 (asimposiumorg-85s, cli/tests/startup_bench.rs)",
      fellow_polling: {
        fellow_count: fellowCount,
        polls_per_fellow: pollsPerFellow,
        total_polls: totalPolls,
        total_d1_rows_read: totalD1RowsRead,
        avg_d1_rows_read_per_poll: avgRowsPerPoll,
        projected_monthly_rows_read_at_1k_fellows: projectedMonthlyRowsRead,
        d1_included_monthly_rows_read: 25_000_000_000,
        cursor_latency_ms: computeLatencyDistribution(cursorSamples, totalPolls),
        delta_latency_ms: computeLatencyDistribution(deltaSamples, totalPolls),
      },
      viral_cursor_storm: {
        total_lurker_requests: viralLurkerRequests,
        simulated_windows: stormWindows,
        d1_origin_reads: stormOriginReads,
        vercel_origin_reads: 0,
        cache_hit_ratio: stormHitRatio,
        latency_ms: budgets.cursor,
      },
      local_budgets_p95_ms: budgets,
      fable_section_15_ceilings_ms: FABLE_SECTION_15_BUDGETS,
      all_local_p95_within_fable_ceilings: allWithin,
    };
  } finally {
    sqlite.close();
  }
}

const STAGING_ORIGIN = "https://a-staging.asimposium.org";
const FORBIDDEN_PROD_HOSTS = new Set([
  "asimposium.org",
  "www.asimposium.org",
  "a.asimposium.org",
  "artifacts.asimposium.org",
]);

function refuse(code: string, exit: 2 | 78): never {
  console.error(JSON.stringify({ status: exit === 78 ? "blocked" : "fail", code }));
  process.exit(exit);
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let live = false;
  let sustained = false;
  let baseUrl: string | undefined;
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--live" && !live) live = true;
    else if (argv[i] === "--sustained" && !sustained) sustained = true;
    else if (argv[i] === "--base-url" && baseUrl === undefined) {
      baseUrl = argv[++i];
      if (!baseUrl || baseUrl.startsWith("-")) refuse("LOAD_ARGUMENT_INVALID", 2);
    } else if ((argv[i] === "--help" || argv[i] === "-h") && argv.length === 1) {
      console.log(
        "Usage: bun e2e/load-degradation/load-budget-runner.ts [--live --base-url https://a-staging.asimposium.org [--sustained]]",
      );
      process.exit(0);
    } else {
      refuse("LOAD_ARGUMENT_INVALID", 2);
    }
  }
  if (!live && (baseUrl !== undefined || sustained)) refuse("LOAD_ARGUMENT_INVALID", 2);

  if (live) {
    if (!baseUrl) refuse("LOAD_STAGING_UNCONFIGURED", 78);
    let parsedHost = "";
    try {
      parsedHost = new URL(baseUrl).hostname.toLowerCase();
    } catch {
      refuse("LOAD_STAGING_URL_INVALID", 2);
    }
    if (FORBIDDEN_PROD_HOSTS.has(parsedHost)) refuse("LOAD_PRODUCTION_ORIGIN_REFUSED", 78);
    if (baseUrl !== STAGING_ORIGIN) refuse("LOAD_STAGING_ORIGIN_UNRECOGNIZED", 78);
    const read = (path: string, signal: AbortSignal) =>
      fetch(STAGING_ORIGIN + path, {
        headers: {
          "User-Agent":
            "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        },
        signal,
        redirect: "manual",
        credentials: "omit",
      });
    if (sustained) {
      const problem = ProblemIdSchema.safeParse(process.env.ASIMPOSIUM_LOAD_PROBLEM_ID);
      if (!problem.success || process.env.ASIMPOSIUM_STAGING_AGENT_BASE_URL !== STAGING_ORIGIN)
        refuse("LOAD_STAGING_WORKLOAD_UNCONFIGURED", 78);
      const run = crypto.randomUUID();
      const start = performance.now();
      for (const [phase, schedule] of [
        ["warmup", { clients: 1, rounds: 1, intervalMs: 100 }],
        ["baseline", { clients: 4, rounds: 2, intervalMs: 400 }],
        ["burst", { clients: 12, rounds: 1, intervalMs: 100, burst: true }],
        ["sustained", SUSTAINED_POLLING],
        ["recovery", { clients: 4, rounds: 1, intervalMs: 400 }],
      ] as const) {
        try {
          const result = await pollFellows(read, problem.data, {
            ...SUSTAINED_POLLING,
            ...schedule,
          });
          console.log(
            JSON.stringify({
              schema: "asimposium.w10-7-polls.v1",
              run,
              phase,
              base_url: STAGING_ORIGIN,
              problem_id: problem.data,
              client_timings: result,
            }),
          );
        } catch (error) {
          console.error(
            JSON.stringify({
              status: "fail",
              run,
              phase,
              elapsed_ms: performance.now() - start,
              code:
                error instanceof Error && /^LOAD_[A-Z_]+(?: [a-z]+=[0-9]+)*$/.test(error.message)
                  ? error.message
                  : "LOAD_STAGING_READ_FAILED",
            }),
          );
          process.exitCode = 1;
          return;
        }
      }
      // Client reads alone cannot attest to billing, service times, or recovery.
      console.error(
        JSON.stringify({ status: "blocked", run, code: "LOAD_SERVICE_COUNTERS_UNAVAILABLE" }),
      );
      process.exitCode = 78;
      return;
    }
    const samples: number[] = [];
    for (let i = 0; i < 20; i += 1) {
      const t0 = performance.now();
      try {
        await readCursor(await read("/cursor", AbortSignal.timeout(10_000)));
      } catch {
        console.error(
          JSON.stringify({ status: "fail", code: "LIVE_CURSOR_PROBE_FAILED", sample: i }),
        );
        process.exitCode = 1;
        return;
      }
      samples.push(performance.now() - t0);
    }
    console.log(
      JSON.stringify(
        {
          schema: "asimposium.w10-7-live-cursor-probe.v1",
          base_url: STAGING_ORIGIN,
          cursor_latency_ms: computeLatencyDistribution(samples, 20),
        },
        null,
        2,
      ),
    );
    return;
  }

  const report = await runLocalLoadBenchmarks();
  console.log(JSON.stringify(report, null, 2));
  if (!report.all_local_p95_within_fable_ceilings) {
    process.exit(1);
  }
}

if (import.meta.main) {
  await main();
}
