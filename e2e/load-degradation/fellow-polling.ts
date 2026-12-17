/** Public reads used by the local Workerd rehearsal and the staging driver. */
import { createHash } from "node:crypto";
import { setTimeout as sleep } from "node:timers/promises";
import { CursorResponseSchema } from "@asimposium/contracts";
import {
  EVENT_TAIL_MAX_BYTES,
  EVENT_TAIL_PROBLEM_PATTERN,
  EventTailResponseSchema,
  eventTailPath,
} from "../../packages/contracts/src/event-tail.ts";

export type PublicRead = (path: string, signal: AbortSignal) => Promise<Response>;

export interface LatencyDistributionMs {
  readonly samples: number;
  readonly min_ms: number;
  readonly p50_ms: number;
  readonly p95_ms: number;
  readonly p99_ms: number;
  readonly max_ms: number;
}

export function computeLatencyDistribution(
  samplesMs: readonly number[],
  expected = samplesMs.length,
): LatencyDistributionMs {
  if (!Number.isSafeInteger(expected) || expected < 1 || samplesMs.length !== expected)
    throw new Error(`LOAD_SAMPLE_INCOMPLETE expected=${expected} measured=${samplesMs.length}`);
  // Iteration visits holes, unlike Array.every. Preserve the raw nearest rank
  // for strict budget comparisons, including values just under the ceiling.
  for (const duration of samplesMs) {
    if (!Number.isFinite(duration) || duration < 0) throw new Error("LOAD_SAMPLE_INVALID");
  }
  const sorted = [...samplesMs].sort((a, b) => a - b);
  const pick = (percent: number) => {
    const value = sorted[Math.max(0, Math.ceil((sorted.length * percent) / 100) - 1)];
    if (value === undefined) throw new Error("LOAD_SAMPLE_INCOMPLETE");
    return value;
  };
  return {
    samples: sorted.length,
    min_ms: pick(0),
    p50_ms: pick(50),
    p95_ms: pick(95),
    p99_ms: pick(99),
    max_ms: pick(100),
  };
}

class PollFailure extends Error {}

async function readText(response: Response, type: string, maxBytes: number): Promise<string> {
  if (
    response.status !== 200 ||
    response.redirected ||
    response.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !== type ||
    !response.body ||
    Number(response.headers.get("content-length")) > maxBytes
  ) {
    await response.body?.cancel();
    throw new PollFailure(`LOAD_RESPONSE_INVALID status=${response.status}`);
  }
  const reader = response.body.getReader();
  // ignoreBOM keeps a leading U+FEFF in the text. Silently dropping it would
  // let a different response pass the original byte digest and cursor checks.
  const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
  let text = "";
  let bytes = 0;
  try {
    for (;;) {
      const part = await reader.read();
      if (part.done) return text + decoder.decode();
      bytes += part.value.byteLength;
      if (bytes > maxBytes) throw new PollFailure("LOAD_RESPONSE_OVERSIZED");
      text += decoder.decode(part.value, { stream: true });
    }
  } finally {
    await reader.cancel();
  }
}

export async function readCursor(response: Response): Promise<number> {
  const text = await readText(response, "text/plain", 16);
  const cursor = CursorResponseSchema.safeParse(Number(text));
  if (
    !cursor.success ||
    String(cursor.data) !== text ||
    response.headers.get("etag") !== `"${createHash("sha256").update(text).digest("hex")}"`
  )
    throw new PollFailure("LOAD_CURSOR_INVALID");
  return cursor.data;
}

export interface PollSchedule {
  clients: number;
  rounds: number;
  intervalMs: number;
  maxConcurrent: number;
  timeoutMs: number;
  maxLagMs: number;
  burst?: boolean;
}

export const SUSTAINED_POLLING = {
  clients: 100,
  rounds: 60,
  intervalMs: 10_000,
  maxConcurrent: 16,
  timeoutMs: 5000,
  maxLagMs: 500,
} as const;

export interface PollObservation {
  client: number;
  planned_ms: number;
  dispatched_ms: number;
  cursor_ms: number;
  delta_ms: number;
  cursor: number;
  cursor_age_s: number | null;
  cursor_cache: string | null;
  delta_cache: string | null;
  since: number;
  next: number;
  events: number;
  last_event_id: string | null;
}

// Preserve only observations supplied by the edge. An absent header cannot
// establish a cache hit, a miss, or a D1 read.
function edgeCacheStatus(response: Response): string | null {
  const status = response.headers.get("cf-cache-status");
  return status && /^(HIT|MISS|EXPIRED|STALE|BYPASS|REVALIDATED|UPDATING|DYNAMIC)$/.test(status)
    ? status
    : null;
}

// The global cursor is only a change hint. Each client resumes the problem
// feed from its own page_end.next_cursor, including when the page is empty.
async function poll(read: PublicRead, problem: string, since: number, signal: AbortSignal) {
  const start = performance.now();
  const hint = await read("/cursor", signal);
  const cursor = await readCursor(hint);
  const afterCursor = performance.now();
  const age = hint.headers.get("age");
  if (age !== null && !/^[0-9]{1,10}$/.test(age)) throw new PollFailure("LOAD_CURSOR_AGE_INVALID");
  signal.throwIfAborted();
  const path = eventTailPath(problem, "json", { since, limit: 200 });
  const response = await read(path, signal);
  const bytes = await readText(response, "application/json", EVENT_TAIL_MAX_BYTES);
  const end = performance.now();
  const digest = createHash("sha256").update(bytes).digest("hex");
  if (response.headers.get("etag") !== `"event-tail-json-${digest}"`)
    throw new PollFailure("LOAD_DELTA_ETAG_INVALID");
  let body: unknown;
  try {
    body = JSON.parse(bytes);
  } catch {
    throw new PollFailure("LOAD_DELTA_INVALID");
  }
  const page = EventTailResponseSchema.safeParse(body);
  if (!page.success) throw new PollFailure("LOAD_DELTA_INVALID");
  if (page.data.page_end.problem_id !== problem || page.data.page_end.since !== since)
    throw new PollFailure("LOAD_DELTA_MISMATCH");
  return {
    cursor_ms: afterCursor - start,
    delta_ms: end - afterCursor,
    cursor,
    cursor_age_s: age === null ? null : Number(age),
    cursor_cache: edgeCacheStatus(hint),
    delta_cache: edgeCacheStatus(response),
    since,
    next: page.data.page_end.next_cursor,
    events: page.data.events.length,
    last_event_id: page.data.events.at(-1)?.event?.id ?? null,
  };
}

/** Schedule from a monotonic epoch. Never slow the offered load to fit the
 * server or silently replace dropped samples with successful retries. */
export async function pollFellows(
  read: PublicRead,
  problem: string,
  schedule: PollSchedule,
  initialSince = 0,
) {
  const { clients, rounds, intervalMs, maxConcurrent, timeoutMs, maxLagMs, burst } = schedule;
  if (
    !EVENT_TAIL_PROBLEM_PATTERN.test(problem) ||
    !CursorResponseSchema.safeParse(initialSince).success ||
    ![clients, rounds, intervalMs, maxConcurrent, timeoutMs, maxLagMs].every(
      (n) => Number.isSafeInteger(n) && n > 0,
    ) ||
    clients > 100 ||
    rounds > 60 ||
    intervalMs > 10_000 ||
    maxConcurrent > 100 ||
    timeoutMs > 10_000 ||
    maxLagMs > 1000
  )
    throw new PollFailure("LOAD_SCHEDULE_INVALID");
  const total = clients * rounds;
  const observations: PollObservation[] = [];
  const since = Array<number>(clients).fill(initialSince);
  const busy = new Set<number>();
  const pending = new Set<Promise<void>>();
  const stop = new AbortController();
  const start = performance.now();
  let firstError: string | undefined;
  let dispatched = 0;
  let peak = 0;
  function fail(code: string, index: number) {
    if (firstError !== undefined) return;
    firstError = `${code} index=${index} pending=${pending.size} elapsed=${Math.round(performance.now() - start)}`;
    stop.abort();
  }
  for (let index = 0; index < total && !stop.signal.aborted; index++) {
    const client = index % clients;
    const planned_ms = burst
      ? Math.floor(index / clients) * intervalMs
      : (index * intervalMs) / clients;
    const delay = start + planned_ms - performance.now();
    if (delay > 0)
      await sleep(Math.ceil(delay), undefined, { signal: stop.signal }).catch((error: unknown) => {
        if (!stop.signal.aborted) throw error;
      });
    if (stop.signal.aborted) break;
    const dispatched_ms = performance.now() - start;
    if (
      dispatched_ms - planned_ms > maxLagMs ||
      pending.size >= maxConcurrent ||
      busy.has(client)
    ) {
      fail("LOAD_DISPATCH_MISSED", index);
      break;
    }
    busy.add(client);
    dispatched++;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = AbortSignal.any([stop.signal, deadline]);
    const task = poll(read, problem, since[client] ?? initialSince, signal)
      .then((result) => {
        if (deadline.aborted || performance.now() - start - dispatched_ms > timeoutMs)
          throw new PollFailure("LOAD_POLL_TIMEOUT");
        observations[index] = { client, planned_ms, dispatched_ms, ...result };
        since[client] = result.next;
      })
      .catch((error: unknown) => {
        fail(
          deadline.aborted
            ? "LOAD_POLL_TIMEOUT"
            : error instanceof PollFailure
              ? error.message
              : "LOAD_POLL_FAILED",
          index,
        );
      })
      .finally(() => {
        busy.delete(client);
        pending.delete(task);
      });
    pending.add(task);
    peak = Math.max(peak, pending.size);
  }
  await Promise.all(pending);
  const completed = observations.filter(Boolean).length;
  if (firstError || completed !== total)
    throw new PollFailure(
      `${firstError ?? "LOAD_INCOMPLETE"} planned=${total} dispatched=${dispatched} completed=${completed} outstanding=${pending.size}`,
    );
  // Include the last arrival interval in the measurement window.
  const remaining = rounds * intervalMs - (performance.now() - start);
  if (remaining > 0) await sleep(Math.ceil(remaining));
  return {
    observations,
    peak,
    heads: since,
    elapsed_ms: performance.now() - start,
    cursor_ms: computeLatencyDistribution(
      observations.map((r) => r.cursor_ms),
      total,
    ),
    delta_ms: computeLatencyDistribution(
      observations.map((r) => r.delta_ms),
      total,
    ),
    dispatch_lag_ms: computeLatencyDistribution(
      observations.map((r) => Math.max(0, r.dispatched_ms - r.planned_ms)),
      total,
    ),
  };
}
