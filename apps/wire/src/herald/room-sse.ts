/**
 * Bounded persistent SSE fallback for public problem live rooms (Fable §11).
 *
 * Distinct from snapshot GET /p/:id/events?format=sse: this stream emits only
 * committed public_seq resync notices (never private/workshop bytes), carries
 * a bounded lifetime (60s) with explicit retry/reconnect guidance, and exits
 * immediately when the problem becomes private/dormant or the client aborts.
 */

import {
  HERALD_ROOM_LIMITS,
  parseRoomSince,
  roomNotice,
  roomProblem,
} from "../../../../packages/contracts/src/herald-room-model.ts";
import { SERVICE_ENVELOPE_HEADER } from "../auth/http.ts";
import { PassingReadError } from "../http/passing-read.ts";
import { type HeraldDatabase, publicRoomStreamHead } from "./outbox.ts";
import type { RoomRefusal } from "./room-controller.ts";
import { roomRefusal } from "./room-http.ts";
import { heraldRoomSchemaReady } from "./runtime.ts";

export interface HeraldSseOptions {
  readonly lifetimeMs?: number;
  readonly pollIntervalMs?: number;
  readonly keepaliveMs?: number;
  readonly operationTimeoutMs?: number;
  readonly now?: () => number;
}

const DEFAULT_POLL_INTERVAL_MS = 1_500;
const DEFAULT_KEEPALIVE_MS = 15_000;
const DEFAULT_OPERATION_TIMEOUT_MS = 4_000;

/** The reader has left, or the time for one storage call is over. The next request can succeed. */
const stopped = () => new PassingReadError("HERALD_STREAM_STOPPED");

function alive(signal: AbortSignal): void {
  if (signal.aborted) throw stopped();
}

/** D1 may outlive a disconnected reader or a provider deadline. Observe its
 * eventual result, but never let it schedule another read or emit late bytes. */
async function bounded<T>(
  run: (signal: AbortSignal) => Promise<T>,
  milliseconds: number,
  incoming: AbortSignal,
): Promise<T> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  incoming.addEventListener("abort", abort, { once: true });
  if (incoming.aborted) abort();
  let stop: (() => void) | undefined;
  const timer = setTimeout(abort, milliseconds);
  try {
    const stopping = new Promise<never>((_, reject) => {
      stop = () => reject(stopped());
      controller.signal.addEventListener("abort", stop, { once: true });
      if (controller.signal.aborted) stop();
    });
    const work = Promise.resolve().then(() => {
      alive(controller.signal);
      return run(controller.signal);
    });
    return await Promise.race([work, stopping]);
  } finally {
    clearTimeout(timer);
    incoming.removeEventListener("abort", abort);
    if (stop) controller.signal.removeEventListener("abort", stop);
    controller.abort();
  }
}

export function publicRoomSseRoute(pathname: string): string | undefined {
  const encoded = /^\/p\/([^/]+)\/room\/sse$/.exec(pathname)?.[1];
  if (encoded === undefined || encoded.length > 384) return undefined;
  try {
    const id = decodeURIComponent(encoded);
    return roomProblem(id) && (encoded === id || encoded === encodeURIComponent(id))
      ? id
      : undefined;
  } catch {
    return undefined;
  }
}

function sleep(ms: number, signal: AbortSignal): Promise<boolean> {
  if (signal.aborted) return Promise.resolve(false);
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve(false);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    signal.addEventListener("abort", onAbort, { once: true });
  });
}

/** Credentialless read-only SSE room stream. Runs inside publicWatchFetch so
 * wildcard CORS applies cleanly while cookies/credentials remain forbidden (S-6). */
export async function heraldSseFetch(
  request: Request,
  env: { readonly DB?: HeraldDatabase },
  next: () => Response | Promise<Response>,
  options: HeraldSseOptions = {},
): Promise<Response> {
  const url = new URL(request.url);
  const problem = publicRoomSseRoute(url.pathname);
  if (problem === undefined) return next();
  const refuse = (kind: RoomRefusal, error?: unknown) =>
    roomRefusal(kind, request.method, "sse", error);
  if (request.method !== "GET" && request.method !== "HEAD") {
    return new Response(null, {
      status: 405,
      headers: { allow: "GET, HEAD", "cache-control": "private, no-store" },
    });
  }
  // S-6 host-only cookie isolation: cookies and spoofed identity headers are
  // never accepted on public room endpoints.
  if (
    request.headers.has("cookie") ||
    request.headers.has("authorization") ||
    request.headers.has(SERVICE_ENVELOPE_HEADER) ||
    request.headers.has("x-fellow-id") ||
    request.headers.has("x-sponsor-id")
  ) {
    return refuse("auth");
  }
  const since = parseRoomSince(url.searchParams);
  if (since === undefined) return refuse("query");
  const operationTimeoutMs = options.operationTimeoutMs ?? DEFAULT_OPERATION_TIMEOUT_MS;
  let db: HeraldDatabase | undefined;
  let initialHead: { seq: number; generation: number } | null | undefined;
  try {
    db = env.DB;
    if (db === undefined) return refuse("unconfigured");
    const database = db;
    initialHead = await bounded(
      async (signal) => {
        if (!(await heraldRoomSchemaReady(database))) return undefined;
        alive(signal);
        return publicRoomStreamHead(database, problem);
      },
      operationTimeoutMs,
      request.signal,
    );
  } catch (error) {
    return refuse("unavailable", error);
  }
  if (initialHead === undefined) return refuse("unconfigured");
  if (initialHead === null) return refuse("missing");
  if (since > initialHead.seq) return refuse("query");

  const headers: Record<string, string> = {
    "content-type": "text/event-stream; charset=utf-8",
    "cache-control": "no-store",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
  };
  if (request.method === "HEAD") {
    return new Response(null, { status: 200, headers });
  }

  const now = options.now ?? Date.now;
  const lifetimeMs = Math.max(
    10,
    Math.min(
      options.lifetimeMs ?? HERALD_ROOM_LIMITS.sseLifetimeMs,
      HERALD_ROOM_LIMITS.sseLifetimeMs,
    ),
  );
  const pollIntervalMs = Math.max(
    5,
    Math.min(options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS, 5_000),
  );
  const keepaliveMs = Math.max(10, options.keepaliveMs ?? DEFAULT_KEEPALIVE_MS);
  const encoder = new TextEncoder();
  const internalAbort = new AbortController();
  const onRequestAbort = () => internalAbort.abort();
  request.signal.addEventListener("abort", onRequestAbort, { once: true });
  if (request.signal.aborted) internalAbort.abort();

  const stream = new ReadableStream<Uint8Array>({
    async start(controller) {
      const enqueue = (chunk: string) => {
        if (internalAbort.signal.aborted || (controller.desiredSize ?? 0) <= 0) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          internalAbort.abort();
          return false;
        }
      };
      const reconnect = () =>
        enqueue(
          `event: reconnect\ndata: ${JSON.stringify({ retry_ms: HERALD_ROOM_LIMITS.retrySeconds * 1000 })}\n\n`,
        );
      // A wall-clock check between D1 calls is not a lifetime bound: a single
      // stalled read can outlive it. This timer also interrupts pending reads.
      const lifetime = setTimeout(() => {
        reconnect();
        internalAbort.abort();
      }, lifetimeMs);
      try {
        const startedAt = now();
        let lastKeepalive = startedAt;
        let announced = initialHead.seq;
        let generation = initialHead.generation;
        if (
          !enqueue(
            `retry: ${HERALD_ROOM_LIMITS.retrySeconds * 1000}\n\nevent: resync\ndata: ${roomNotice(problem, since, announced)}\n\n`,
          )
        )
          return;

        while (!internalAbort.signal.aborted) {
          const elapsed = now() - startedAt;
          if (elapsed < 0 || elapsed >= lifetimeMs) {
            reconnect();
            break;
          }
          const remaining = lifetimeMs - elapsed;
          const ok = await sleep(Math.min(pollIntervalMs, remaining), internalAbort.signal);
          if (!ok || internalAbort.signal.aborted) break;
          const pollAt = now();
          if (pollAt < startedAt || pollAt - startedAt >= lifetimeMs) {
            reconnect();
            break;
          }
          // Keep at most one bounded frame queued. A reader that stops draining
          // gets the ordinary reconnect/poll recovery instead of an unbounded
          // buffer or needless D1 polling for the rest of the stream lifetime.
          if ((controller.desiredSize ?? 0) <= 0) break;

          let current: { seq: number; generation: number } | null;
          try {
            current = await bounded(
              () => publicRoomStreamHead(db, problem),
              operationTimeoutMs,
              internalAbort.signal,
            );
          } catch {
            if (!internalAbort.signal.aborted) reconnect();
            break;
          }
          if (internalAbort.signal.aborted) break;
          // The D1 result may win the timer race after the absolute deadline.
          const deliveredAt = now();
          if (deliveredAt < pollAt || deliveredAt - startedAt >= lifetimeMs) {
            reconnect();
            break;
          }
          if (current === null) {
            enqueue(`event: closed\ndata: ${JSON.stringify({ reason: "access-ended" })}\n\n`);
            break;
          }
          if (current.seq < announced) {
            reconnect();
            break;
          }
          if (current.seq > announced || current.generation !== generation) {
            if (
              !enqueue(`event: resync\ndata: ${roomNotice(problem, announced, current.seq)}\n\n`)
            ) {
              break;
            }
            announced = current.seq;
            generation = current.generation;
            lastKeepalive = deliveredAt;
          } else if (deliveredAt - lastKeepalive >= keepaliveMs) {
            if (!enqueue(": keepalive\n\n")) break;
            lastKeepalive = deliveredAt;
          }
        }
      } finally {
        clearTimeout(lifetime);
        internalAbort.abort();
        request.signal.removeEventListener("abort", onRequestAbort);
        try {
          controller.close();
        } catch {
          // Already closed or cancelled by client.
        }
      }
    },
    cancel() {
      internalAbort.abort();
      request.signal.removeEventListener("abort", onRequestAbort);
    },
  });

  return new Response(stream, { status: 200, headers });
}
