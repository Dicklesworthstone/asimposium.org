import {
  HERALD_ROOM_LIMITS as LIMITS,
  parseWorkshopRoomAuth,
  workshopRoomNotice,
} from "../../../../packages/contracts/src/herald-room-model.ts";
import { PassingReadError } from "../http/passing-read.ts";
import type { HeraldRoomDependencies, RoomRefusal } from "./room-controller.ts";

type WorkshopScope = { readonly fellowId: string; readonly problemId: string };
interface WorkshopStreamDependencies
  extends Pick<
    HeraldRoomDependencies,
    "verifyWorkshopTicket" | "workshopHead" | "refuse" | "now" | "operationTimeoutMs"
  > {
  consumeTicketNonce(nonce: string, expMs: number, now: number): Promise<boolean>;
  socketCount(sponsorId?: string): number;
  readonly lifetimeMs?: number;
  readonly pollIntervalMs?: number;
}

const stopped = () => new PassingReadError("WORKSHOP_STREAM_STOPPED");

function alive(signal: AbortSignal): void {
  if (signal.aborted) throw stopped();
}

/** Observe late provider results, but never let them continue after a deadline. */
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
    const deadline = new Promise<never>((_, reject) => {
      stop = () => reject(stopped());
      controller.signal.addEventListener("abort", stop, { once: true });
      if (controller.signal.aborted) stop();
    });
    const work = Promise.resolve().then(() => {
      alive(controller.signal);
      return run(controller.signal);
    });
    return await Promise.race([work, deadline]);
  } finally {
    clearTimeout(timer);
    incoming.removeEventListener("abort", abort);
    if (stop) controller.signal.removeEventListener("abort", stop);
    controller.abort();
  }
}

async function readAuth(request: Request, signal: AbortSignal): Promise<string | undefined> {
  if (!/^application\/json(?:\s*;|$)/i.test(request.headers.get("content-type") ?? ""))
    return undefined;
  const reader = request.body?.getReader();
  if (!reader) return undefined;
  const cancel = () => {
    void reader.cancel().catch(() => undefined);
  };
  signal.addEventListener("abort", cancel, { once: true });
  const bytes = new Uint8Array(LIMITS.authInputBytes);
  let length = 0;
  try {
    while (true) {
      alive(signal);
      const part = await reader.read();
      alive(signal);
      if (part.done) break;
      if (length + part.value.byteLength > bytes.byteLength) {
        cancel();
        return undefined;
      }
      bytes.set(part.value, length);
      length += part.value.byteLength;
    }
    let message: string;
    try {
      message = new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, length));
    } catch {
      return undefined;
    }
    return parseWorkshopRoomAuth(message);
  } finally {
    signal.removeEventListener("abort", cancel);
    reader.releaseLock();
  }
}

function pause(milliseconds: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const finish = () => {
      clearTimeout(timer);
      signal.removeEventListener("abort", finish);
      resolve();
    };
    const timer = setTimeout(finish, milliseconds);
    signal.addEventListener("abort", finish, { once: true });
  });
}

/** These bounded streams live in the same DO as WebSockets, sharing the durable
 * one-use ticket authority and connection caps. Only cursor notices cross the
 * stream; each D1 read rechecks the current sponsor and Fellow lifecycle. */
export class WorkshopRoomStreams {
  private readonly connections = new Map<symbol, string | null>();
  constructor(private readonly deps: WorkshopStreamDependencies) {}

  count(sponsorId?: string): number {
    return sponsorId === undefined
      ? this.connections.size
      : [...this.connections.values()].filter((sponsor) => sponsor === sponsorId).length;
  }

  async fetch(request: Request, scope: WorkshopScope): Promise<Response> {
    const deps = this.deps;
    const now = deps.now ?? Date.now;
    const verifyWorkshopTicket = deps.verifyWorkshopTicket;
    const workshopHead = deps.workshopHead;
    const refuse = (kind: RoomRefusal, error?: unknown) =>
      deps.refuse(kind, request.method, "workshop", error);
    if (!verifyWorkshopTicket || !workshopHead) return refuse("unconfigured");
    if (this.count() + deps.socketCount() >= LIMITS.connections) return refuse("capacity");
    const connection = Symbol();
    this.connections.set(connection, null);
    let streaming = false;
    try {
      const authorized = await bounded(
        async (signal) => {
          const ticket = await readAuth(request, signal);
          alive(signal);
          if (ticket === undefined) return null;
          const verified = await verifyWorkshopTicket(ticket, now());
          alive(signal);
          if (
            verified === null ||
            verified.fellowId !== scope.fellowId ||
            verified.problemId !== scope.problemId
          )
            return null;
          const fresh = await deps.consumeTicketNonce(verified.nonce, verified.expMs, now());
          alive(signal);
          if (!fresh) return null;
          const head = await workshopHead(verified.sponsorId, scope.fellowId, scope.problemId);
          alive(signal);
          return head === null ? null : { sponsorId: verified.sponsorId, cursor: head.cursor };
        },
        deps.operationTimeoutMs ?? 4_000,
        request.signal,
      );
      if (authorized === null) return refuse("auth");
      if (
        this.count(authorized.sponsorId) + deps.socketCount(authorized.sponsorId) >=
        LIMITS.perSponsor
      )
        return refuse("capacity");
      this.connections.set(connection, authorized.sponsorId);
      const controller = new AbortController();
      const abort = () => controller.abort();
      request.signal.addEventListener("abort", abort, { once: true });
      if (request.signal.aborted) abort();
      const release = () => {
        abort();
        request.signal.removeEventListener("abort", abort);
        this.connections.delete(connection);
      };
      const lifetimeMs = Math.max(
        10,
        Math.min(deps.lifetimeMs ?? LIMITS.sseLifetimeMs, LIMITS.sseLifetimeMs),
      );
      const pollIntervalMs = Math.max(5, Math.min(deps.pollIntervalMs ?? 1_500, 5_000));
      const encoder = new TextEncoder();
      const stream = new ReadableStream<Uint8Array>({
        async start(output) {
          const enqueue = (chunk: string): boolean => {
            if (controller.signal.aborted || (output.desiredSize ?? 0) <= 0) return false;
            output.enqueue(encoder.encode(chunk));
            return true;
          };
          const reconnect = () => enqueue('event: reconnect\ndata: {"retry_ms":5000}\n\n');
          const lifetime = setTimeout(() => {
            reconnect();
            abort();
          }, lifetimeMs);
          try {
            const started = now();
            let announced = authorized.cursor;
            let lastKeepalive = started;
            if (
              !enqueue(
                `retry: ${LIMITS.retrySeconds * 1000}\nevent: workshop-update\ndata: ${workshopRoomNotice(scope.problemId, scope.fellowId, announced)}\n\n`,
              )
            )
              return;
            while (!controller.signal.aborted) {
              await pause(pollIntervalMs, controller.signal);
              alive(controller.signal);
              const current = now();
              if (current < started || current - started >= lifetimeMs) {
                reconnect();
                break;
              }
              // One queued frame is the entire budget. A stalled consumer
              // must not occupy a sponsor slot and keep polling private state.
              if ((output.desiredSize ?? 0) <= 0) break;
              const head = await bounded(
                () => workshopHead(authorized.sponsorId, scope.fellowId, scope.problemId),
                deps.operationTimeoutMs ?? 4_000,
                controller.signal,
              );
              alive(controller.signal);
              const deliveredAt = now();
              if (deliveredAt < current || deliveredAt - started >= lifetimeMs) {
                reconnect();
                break;
              }
              if (head === null) {
                enqueue('event: closed\ndata: {"reason":"access-ended"}\n\n');
                break;
              }
              if (head.cursor < announced) {
                reconnect();
                break;
              }
              if (head.cursor > announced) {
                if (
                  !enqueue(
                    `event: workshop-update\ndata: ${workshopRoomNotice(scope.problemId, scope.fellowId, head.cursor)}\n\n`,
                  )
                )
                  break;
                announced = head.cursor;
                lastKeepalive = deliveredAt;
              } else if (deliveredAt - lastKeepalive >= 15_000) {
                if (!enqueue(": keepalive\n\n")) break;
                lastKeepalive = deliveredAt;
              }
            }
          } catch {
            if (!controller.signal.aborted) reconnect();
          } finally {
            clearTimeout(lifetime);
            release();
            try {
              output.close();
            } catch {
              // Cancellation already closed the consumer's stream.
            }
          }
        },
        cancel: release,
      });
      streaming = true;
      return new Response(stream, {
        headers: {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "private, no-store",
          "referrer-policy": "no-referrer",
          "x-content-type-options": "nosniff",
        },
      });
    } catch (error) {
      return refuse("unavailable", error);
    } finally {
      if (!streaming) this.connections.delete(connection);
    }
  }
}
