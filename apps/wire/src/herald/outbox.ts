import {
  roomCursor,
  roomId,
  roomName,
  roomProblem,
  workshopRoomName,
} from "../../../../packages/contracts/src/herald-room-model.ts";
import { checkedD1Rows, hiddenByContentControlSql } from "../krater/public-content.ts";

export interface HeraldDatabase {
  prepare(sql: string): {
    bind(...values: (string | number | null)[]): { all<T>(): Promise<{ results: T[] }> };
  };
}
export interface HeraldNamespace {
  idFromName(name: string): unknown;
  get(id: unknown): { fetch(request: Request): Promise<Response> };
}
export const HERALD_DELIVERY_LIMITS = { batch: 4, timeoutMs: 5_000, maxBackoffMs: 60_000 } as const;
// Every handshake, acknowledgement and wake uses the same current visibility
// rule as public event tails. A retained problem row is not publication authority.
// Dormant problems retain their ledger but also release live room sockets.
const HERALD_HEAD_SCOPE_SQL = `FROM problems
  WHERE id = ? AND status NOT IN ('private-draft', 'dormant')
    AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}`;
export const HERALD_HEAD_SQL = `SELECT public_seq AS seq ${HERALD_HEAD_SCOPE_SQL}`;
export async function publicRoomHead(
  db: HeraldDatabase,
  id: string,
): Promise<{ seq: number } | null> {
  if (!roomProblem(id)) throw new Error("HERALD_ROOM_ID_INVALID");
  const results = checkedD1Rows(
    await db.prepare(HERALD_HEAD_SQL).bind(id).all<{ seq: number }>(),
    "HERALD_HEAD_UNAVAILABLE",
  );
  if (results.length === 0) return null;
  if (results.length !== 1 || !roomCursor(results[0]?.seq))
    throw new Error("HERALD_HEAD_UNAVAILABLE");
  return { seq: results[0].seq };
}

/** Persistent SSE readers also need same-cursor visibility changes. Read the
 * coalesced delivery generation in the same snapshot as the authorized head;
 * this private transport marker is never exposed as a scientific cursor. */
export async function publicRoomStreamHead(
  db: HeraldDatabase,
  id: string,
): Promise<{ seq: number; generation: number } | null> {
  if (!roomProblem(id)) throw new Error("HERALD_ROOM_ID_INVALID");
  const results = checkedD1Rows(
    await db
      .prepare(`SELECT public_seq AS seq,
      COALESCE((SELECT generation FROM herald_room_outbox WHERE problem_id = problems.id), 0)
        AS generation ${HERALD_HEAD_SCOPE_SQL}`)
      .bind(id)
      .all<{ seq: number; generation: number }>(),
    "HERALD_HEAD_UNAVAILABLE",
  );
  const row = results[0];
  if (results.length === 0) return null;
  if (results.length !== 1 || !roomCursor(row?.seq) || !roomCursor(row?.generation))
    throw new Error("HERALD_HEAD_UNAVAILABLE");
  return { seq: row.seq, generation: row.generation };
}
export const HERALD_PENDING_SQL = `SELECT problem_id, generation, attempts FROM herald_room_outbox
  WHERE generation > delivered_generation AND retry_at <= ?
  ORDER BY retry_at, requested_at, problem_id LIMIT ?`;
export const HERALD_ACK_SQL = `UPDATE herald_room_outbox
  SET delivered_generation = ?, retry_at = 0, attempts = 0
  WHERE problem_id = ? AND generation = ? AND delivered_generation < generation
  RETURNING problem_id`;
export const HERALD_RETRY_SQL = `UPDATE herald_room_outbox SET retry_at = ?, attempts = MIN(attempts + 1, 16)
  WHERE problem_id = ? AND generation = ? AND delivered_generation < generation RETURNING problem_id`;
interface Pending {
  problem_id: string;
  generation: number;
  attempts: number;
}

/** A nudge contains only a delivery generation. The room reads D1 for visibility
 * and cursor authority; a queue row can never manufacture an event or its body. */
async function nudge(namespace: HeraldNamespace, row: Pending): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("HERALD_DELIVERY_TIMEOUT"));
      }, HERALD_DELIVERY_LIMITS.timeoutMs);
    });
    const attempt = Promise.resolve().then(async () => {
      const stub = namespace.get(namespace.idFromName(roomName(row.problem_id)));
      const response = await stub.fetch(
        new Request(`https://herald.internal/_herald/${encodeURIComponent(row.problem_id)}/nudge`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify({ generation: row.generation }),
          signal: controller.signal,
        }),
      );
      void response.body?.cancel().catch(() => {});
      if (response.status !== 204) throw new Error("HERALD_DELIVERY_UNAVAILABLE");
    });
    await Promise.race([attempt, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** At-least-once delivery, bounded and reconstructible after process death.
 * Compare-and-swap ACKs cannot erase a newer concurrent commit. Failures get a
 * future retry slot so an unavailable room cannot monopolize the first page. */
export async function deliverHeraldRooms(
  db: HeraldDatabase,
  namespace: HeraldNamespace | undefined,
  clock: () => number = Date.now,
) {
  const report = {
    enabled: namespace !== undefined,
    scanned: 0,
    delivered: 0,
    superseded: 0,
    retry: 0,
  };
  if (namespace === undefined) return report;
  const now = clock();
  if (!roomCursor(now) || !roomCursor(now + HERALD_DELIVERY_LIMITS.maxBackoffMs))
    throw new Error("HERALD_CLOCK_INVALID");
  const results = checkedD1Rows(
    await db.prepare(HERALD_PENDING_SQL).bind(now, HERALD_DELIVERY_LIMITS.batch).all<Pending>(),
    "HERALD_QUEUE_INVALID",
  );
  if (results.length > HERALD_DELIVERY_LIMITS.batch) throw new Error("HERALD_QUEUE_INVALID");
  for (const row of results) {
    if (
      !roomProblem(row.problem_id) ||
      !roomCursor(row.generation) ||
      row.generation < 1 ||
      !roomCursor(row.attempts) ||
      row.attempts > 16
    )
      throw new Error("HERALD_QUEUE_INVALID");
    report.scanned++;
    try {
      await nudge(namespace, row);
      const ack = checkedD1Rows(
        await db.prepare(HERALD_ACK_SQL).bind(row.generation, row.problem_id, row.generation).all(),
        "HERALD_DELIVERY_UNAVAILABLE",
      );
      if (ack.length > 0) report.delivered++;
      else report.superseded++;
    } catch {
      // Backoff begins after the failed attempt, not before a potentially slow
      // network timeout. A backward wall clock cannot rewind the due time.
      const failedAt = Math.max(now, clock());
      if (!roomCursor(failedAt) || !roomCursor(failedAt + HERALD_DELIVERY_LIMITS.maxBackoffMs))
        throw new Error("HERALD_CLOCK_INVALID");
      const retryAt =
        failedAt +
        Math.min(HERALD_DELIVERY_LIMITS.maxBackoffMs, 1000 * 2 ** Math.min(row.attempts, 6));
      checkedD1Rows(
        await db.prepare(HERALD_RETRY_SQL).bind(retryAt, row.problem_id, row.generation).all(),
        "HERALD_DELIVERY_UNAVAILABLE",
      );
      report.retry++;
    }
  }
  return report;
}

export const HERALD_WORKSHOP_PENDING_SQL = `SELECT fellow_id, problem_id, generation, attempts
  FROM herald_workshop_outbox WHERE generation > delivered_generation AND retry_at <= ?
  ORDER BY retry_at, requested_at, fellow_id, problem_id LIMIT ?`;
export const HERALD_WORKSHOP_ACK_SQL = `UPDATE herald_workshop_outbox
  SET delivered_generation = ?, retry_at = 0, attempts = 0
  WHERE fellow_id = ? AND problem_id = ? AND generation = ? AND delivered_generation < generation
  RETURNING fellow_id`;
export const HERALD_WORKSHOP_RETRY_SQL = `UPDATE herald_workshop_outbox
  SET retry_at = ?, attempts = MIN(attempts + 1, 16)
  WHERE fellow_id = ? AND problem_id = ? AND generation = ? AND delivered_generation < generation
  RETURNING fellow_id`;

interface PendingWorkshop extends Pending {
  fellow_id: string;
}

export const HERALD_WORKSHOP_SCHEMA_OBJECTS = [
  ["table", "herald_workshop_outbox"],
  ["index", "herald_workshop_outbox_pending"],
  ["index", "herald_workshop_outbox_problem"],
  ["trigger", "herald_workshop_insert"],
  ["trigger", "herald_workshop_change"],
  ["trigger", "herald_workshop_fellow_change"],
  ["trigger", "herald_workshop_sponsor_tombstone"],
  ["trigger", "herald_workshop_sponsor_suspension"],
  ["trigger", "herald_workshop_membership_delete"],
  ["trigger", "herald_workshop_membership_move"],
  ["trigger", "herald_workshop_problem_change"],
  ["trigger", "herald_workshop_problem_delete"],
  ["trigger", "herald_workshop_draft_erasure"],
] as const;
const workshopSchemaReady = new WeakSet<object>();

/** Old deployments keep cursor polling, but must not open a room whose writes
 * or privacy transitions cannot durably wake it. Only positive checks cache. */
export async function workshopRoomSchemaReady(db: HeraldDatabase): Promise<boolean> {
  if (workshopSchemaReady.has(db)) return true;
  const predicates = HERALD_WORKSHOP_SCHEMA_OBJECTS.map(() => "(type = ? AND name = ?)").join(
    " OR ",
  );
  const results = checkedD1Rows(
    await db
      .prepare(`SELECT COUNT(*) AS n FROM sqlite_master WHERE ${predicates}`)
      .bind(...HERALD_WORKSHOP_SCHEMA_OBJECTS.flat())
      .all<{ n: number }>(),
    "HERALD_SCHEMA_UNAVAILABLE",
  );
  const ready = results.length === 1 && results[0]?.n === HERALD_WORKSHOP_SCHEMA_OBJECTS.length;
  if (ready) workshopSchemaReady.add(db);
  return ready;
}

/** Register even an empty workshop before releasing a room ticket. Lifecycle
 * triggers can then wake its watchers without depending on draft rows that an
 * erasure may already have removed. Reconnecting never acknowledges pending work. */
export async function registerWorkshopRoom(
  db: HeraldDatabase,
  fellowId: string,
  problemId: string,
): Promise<void> {
  if (!roomId(fellowId) || !roomProblem(problemId)) throw new Error("HERALD_ROOM_ID_INVALID");
  checkedD1Rows(
    await db
      .prepare(`INSERT INTO herald_workshop_outbox
      (fellow_id, problem_id, generation, delivered_generation, requested_at)
      VALUES (?, ?, 1, 1, CAST(strftime('%s','now') AS INTEGER) * 1000)
      ON CONFLICT(fellow_id, problem_id) DO NOTHING`)
      .bind(fellowId, problemId)
      .all(),
    "HERALD_WORKSHOP_REGISTER_UNAVAILABLE",
  );
}

/** Delivery metadata is never cursor or authorization authority. The room
 * rechecks D1 for every wake, including same-cursor revocation and transfer. */
async function nudgeWorkshopRoom(namespace: HeraldNamespace, row: PendingWorkshop): Promise<void> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const deadline = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new Error("HERALD_WORKSHOP_NUDGE_TIMEOUT"));
      }, HERALD_DELIVERY_LIMITS.timeoutMs);
    });
    const attempt = Promise.resolve().then(async () => {
      const stub = namespace.get(
        namespace.idFromName(workshopRoomName(row.fellow_id, row.problem_id)),
      );
      const response = await stub.fetch(
        new Request(
          `https://herald.internal/_herald/workshop/${encodeURIComponent(row.fellow_id)}/${encodeURIComponent(row.problem_id)}/nudge`,
          {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify({ generation: row.generation }),
            signal: controller.signal,
          },
        ),
      );
      void response.body?.cancel().catch(() => {});
      if (response.status !== 204) throw new Error("HERALD_WORKSHOP_DELIVERY_UNAVAILABLE");
    });
    await Promise.race([attempt, deadline]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

/** The private queue is independent of the public one: a workshop-only write
 * never wakes public readers, and a failing public delivery cannot starve it.
 * Trigger-enqueued generations survive a lost waitUntil and coalesce writes. */
export async function deliverWorkshopRooms(
  db: HeraldDatabase,
  namespace: HeraldNamespace | undefined,
  clock: () => number = Date.now,
) {
  const report = {
    enabled: namespace !== undefined,
    scanned: 0,
    delivered: 0,
    superseded: 0,
    retry: 0,
  };
  if (namespace === undefined) return report;
  const now = clock();
  if (!roomCursor(now) || !roomCursor(now + HERALD_DELIVERY_LIMITS.maxBackoffMs))
    throw new Error("HERALD_CLOCK_INVALID");
  const results = checkedD1Rows(
    await db
      .prepare(HERALD_WORKSHOP_PENDING_SQL)
      .bind(now, HERALD_DELIVERY_LIMITS.batch)
      .all<PendingWorkshop>(),
    "HERALD_QUEUE_INVALID",
  );
  if (results.length > HERALD_DELIVERY_LIMITS.batch) throw new Error("HERALD_QUEUE_INVALID");
  for (const row of results) {
    if (
      !roomId(row.fellow_id) ||
      !roomProblem(row.problem_id) ||
      !roomCursor(row.generation) ||
      row.generation < 1 ||
      !roomCursor(row.attempts) ||
      row.attempts > 16
    )
      throw new Error("HERALD_QUEUE_INVALID");
    report.scanned++;
    try {
      await nudgeWorkshopRoom(namespace, row);
      const ack = checkedD1Rows(
        await db
          .prepare(HERALD_WORKSHOP_ACK_SQL)
          .bind(row.generation, row.fellow_id, row.problem_id, row.generation)
          .all(),
        "HERALD_WORKSHOP_DELIVERY_UNAVAILABLE",
      );
      if (ack.length > 0) report.delivered++;
      else report.superseded++;
    } catch {
      const failedAt = Math.max(now, clock());
      if (!roomCursor(failedAt) || !roomCursor(failedAt + HERALD_DELIVERY_LIMITS.maxBackoffMs))
        throw new Error("HERALD_CLOCK_INVALID");
      const retryAt =
        failedAt +
        Math.min(HERALD_DELIVERY_LIMITS.maxBackoffMs, 1000 * 2 ** Math.min(row.attempts, 6));
      checkedD1Rows(
        await db
          .prepare(HERALD_WORKSHOP_RETRY_SQL)
          .bind(retryAt, row.fellow_id, row.problem_id, row.generation)
          .all(),
        "HERALD_WORKSHOP_DELIVERY_UNAVAILABLE",
      );
      report.retry++;
    }
  }
  return report;
}
