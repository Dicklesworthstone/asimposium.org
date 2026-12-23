import {
  HERALD_ROOM_SCHEMA_ID,
  HERALD_WORKSHOP_ROOM_SCHEMA_ID,
} from "../../../../packages/contracts/src/herald-room-model.ts";
import { validatedProblem } from "../http/envelope.ts";
import { storageRetryAfter } from "../http/storage-failure.ts";
import type { RoomRefusal } from "./room-controller.ts";

/** Teaching refusals never reflect a bearer, request URI, origin, or driver error. */
export function roomRefusal(
  kind: RoomRefusal,
  method: string,
  room: "public" | "sse" | "workshop" = "public",
  /** Why the room is "unavailable". Decides whether waiting helps; never shown. */
  error?: unknown,
): Response {
  // Only the contract refusals (missing problem, bad query) teach with a rule,
  // schema and example. Credential, upgrade, capacity and availability refusals
  // use opaque codes, which ADR-18 keeps to the base fields.
  const teaches = kind === "missing" || kind === "query";
  const workshop = room === "workshop";
  const wait = kind === "unavailable" ? storageRetryAfter(error) : undefined;
  const lasting = kind === "unavailable" && wait === undefined;
  const example = workshop
    ? "/v1/workshop-room?fellow=F-DEMO&problem=P-DEMO"
    : room === "sse"
      ? "/p/P-DEMO/room/sse?since=0"
      : "/p/P-DEMO/room?since=0";
  const detail = workshop
    ? {
        missing: "No accessible workshop room is available here.",
        auth: "A private workshop connection could not be authorized.",
        query: "Supply one fellow and one problem parameter. No other query fields are accepted.",
        upgrade: "Use a WebSocket upgrade on GET or a streaming POST from Agora.",
        capacity: "The workshop room connection allowance is full.",
        unavailable: "Workshop notifications are unavailable.",
        unconfigured: "Workshop notifications are not set up on this deployment.",
      }
    : {
        missing: "No accessible public problem room is available here.",
        auth: "The supplied credentials cannot be used for this room request.",
        query:
          "Use at most one nonnegative decimal since cursor. No other query fields are accepted.",
        upgrade: "This route accepts a WebSocket upgrade on GET only.",
        capacity: "The room connection allowance is full.",
        unavailable: "Room delivery is unavailable. Event-tail recovery remains available.",
        unconfigured:
          "Room delivery is not set up on this deployment. Event-tail recovery remains available.",
      };
  const response = validatedProblem({
    status:
      kind === "missing"
        ? 404
        : kind === "query"
          ? 400
          : kind === "auth"
            ? 401
            : kind === "upgrade"
              ? 426
              : kind === "capacity"
                ? 429
                : lasting
                  ? 500
                  : 503,
    code:
      kind === "missing"
        ? "PROBLEM_NOT_FOUND"
        : kind === "query"
          ? "SCHEMA_INVALID"
          : kind === "auth"
            ? "UNAUTHORIZED"
            : kind === "upgrade"
              ? "ROOM_UPGRADE_REQUIRED"
              : kind === "capacity"
                ? "ROOM_CAPACITY_REACHED"
                : "ROOM_UNAVAILABLE",
    title: workshop
      ? "Workshop room connection was not established"
      : "Public room connection was not established",
    detail: detail[kind],
    fixHint: workshop
      ? 'Reopen the private workshop in Agora for a fresh single-use ticket. Send {"auth":"<ticket>"} only in the first WebSocket frame or the JSON POST body. Omit cookies and authorization headers. Keep using the workshop cursor if the room is unavailable.'
      : room === "sse"
        ? "Open the public stream without cookies or credentials. Resume /p/{problem}/events.ndjson from the last complete page if the stream closes."
        : "Use a WebSocket GET with the asimposium.room.v1 protocol. Public viewers can omit credentials. Resume /p/{problem}/events.ndjson with wait=25 from the last complete page.",
    ...(teaches
      ? {
          rule: "A5" as const,
          extensions: {
            schema: workshop ? HERALD_WORKSHOP_ROOM_SCHEMA_ID : HERALD_ROOM_SCHEMA_ID,
            example: { method: "GET", path: example },
          },
        }
      : {}),
    waitsForPerson: kind === "unconfigured",
    headers: {
      "cache-control": "private, no-store",
      ...(kind === "unconfigured" || lasting ? {} : { "retry-after": String(wait ?? 5) }),
      "referrer-policy": "no-referrer",
      ...(kind === "upgrade" ? { upgrade: "websocket" } : {}),
    },
  });
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}
