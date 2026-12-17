import { z } from "zod";
import {
  HERALD_ROOM_LIMITS,
  HERALD_ROOM_SCHEMA_ID,
  HERALD_WORKSHOP_ROOM_SCHEMA_ID,
  ROOM_CURSOR_PATTERN,
  ROOM_ID_PATTERN,
  ROOM_PROBLEM_PATTERN,
  roomCursor,
  roomProblem,
  roomTailPath,
  WORKSHOP_TICKET_PATTERN,
} from "./herald-room-model.ts";

const cursor = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const problem = z.string().regex(ROOM_PROBLEM_PATTERN);
const fellow = z.string().regex(ROOM_ID_PATTERN);
const heartbeat = z.strictObject({
  request: z.literal("ping"),
  response: z.literal("pong"),
  seconds: z.literal(HERALD_ROOM_LIMITS.heartbeatSeconds),
});
const acknowledgement = z.strictObject({ ack: cursor });

export const RoomNoticeSchema = z
  .strictObject({
    control: z.literal("resync"),
    schema: z.literal(HERALD_ROOM_SCHEMA_ID),
    problem_id: problem,
    since: cursor,
    through: cursor,
    events: z.string().startsWith("/p/"),
    poll: z.string().startsWith("/p/"),
    heartbeat,
    acknowledgement,
    invalidate_cached_objects: z.literal(true),
    instruction: z.string().min(1),
  })
  .refine(
    (notice) =>
      roomProblem(notice.problem_id) &&
      roomCursor(notice.since) &&
      roomCursor(notice.through) &&
      notice.since <= notice.through &&
      notice.acknowledgement.ack === notice.through &&
      notice.events === roomTailPath(notice.problem_id, notice.since, notice.through) &&
      notice.poll === roomTailPath(notice.problem_id, notice.since),
    { message: "Room links and acknowledgement must match the announced range." },
  );
export type RoomNotice = z.infer<typeof RoomNoticeSchema>;

export const WorkshopRoomNoticeSchema = z.strictObject({
  control: z.literal("workshop-update"),
  schema: z.literal(HERALD_WORKSHOP_ROOM_SCHEMA_ID),
  problem_id: problem,
  fellow_id: fellow,
  workshop_cursor: cursor,
  heartbeat,
});
export type WorkshopRoomNotice = z.infer<typeof WorkshopRoomNoticeSchema>;

function definition(schema: z.ZodType) {
  const { $schema: _dialect, ...shape } = z.toJSONSchema(schema);
  return shape;
}

// The schema URI on a frame describes that frame directly. Connection inputs
// live under $defs so a client can validate the received JSON without wrapping it.
export function generateRoomSchema(): string {
  const document = {
    $id: HERALD_ROOM_SCHEMA_ID,
    title: "ASImposium public room resync notice",
    description:
      "Open /p/{problem}/room by WebSocket or /p/{problem}/room/sse by GET. Supply one optional safe decimal since cursor. Read complete event pages for this problem from since through the announced upper bound. Check both links against those cursors. On WebSocket acknowledge exactly through after reading the pages.",
    ...z.toJSONSchema(RoomNoticeSchema),
    $defs: {
      query: definition(
        z.strictObject({ since: z.string().regex(ROOM_CURSOR_PATTERN).optional() }),
      ),
      acknowledgement: definition(acknowledgement),
    },
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}

export function generateWorkshopRoomSchema(): string {
  const document = {
    $id: HERALD_WORKSHOP_ROOM_SCHEMA_ID,
    title: "ASImposium private workshop update notice",
    description:
      "Open /v1/workshop-room with the fellow and problem from Agora. Send a single-use ticket only in the first WebSocket message or JSON streaming POST body. Never place it in a URL. Refresh the private workshop when the cursor changes.",
    ...z.toJSONSchema(WorkshopRoomNoticeSchema),
    $defs: {
      query: definition(z.strictObject({ fellow, problem })),
      authentication: definition(
        z.strictObject({ auth: z.string().regex(WORKSHOP_TICKET_PATTERN) }),
      ),
    },
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
