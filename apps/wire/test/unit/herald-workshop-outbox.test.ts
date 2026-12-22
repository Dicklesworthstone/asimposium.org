import { Database } from "bun:sqlite";
import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { D1Database } from "@cloudflare/workers-types";
import {
  deliverWorkshopRooms,
  HERALD_DELIVERY_LIMITS,
  type HeraldDatabase,
  type HeraldNamespace,
  registerWorkshopRoom,
  workshopRoomSchemaReady,
} from "../../src/herald/outbox.ts";
import { liveWorkshopRoomHead } from "../../src/herald/room-ticket.ts";

const FELLOW = "F-ALPHA";
const OTHER_FELLOW = "F-BETA";
const SPONSOR = "usr_alpha";
const OTHER_SPONSOR = "usr_beta";
const PROBLEM = "P-DEMO";
const OTHER_PROBLEM = "P-OTHER";
const NOW = 1_800_000_000_000;
const PRIVATE_BODY = "PRIVATE-WORKSHOP-OUTBOX-CANARY";
const migration = readFileSync(
  new URL("../../../../db/migrations/0166_herald_workshop_outbox.sql", import.meta.url),
  "utf8",
);

interface DeliveryRow {
  fellow_id: string;
  problem_id: string;
  generation: number;
  delivered_generation: number;
  retry_at: number;
  attempts: number;
}

/** Real SQLite executes the production queue triggers and authority query.
 * This focused unit fixture does not substitute for the Workerd/DO journey. */
function fixture(
  options: { existing?: boolean; migrate?: boolean; privateProblem?: boolean } = {},
) {
  const sql = new Database(":memory:");
  sql.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE sponsors(sponsor_id TEXT PRIMARY KEY, tombstoned_at INTEGER);
    CREATE TABLE enrollment_fellows(fellow_id TEXT PRIMARY KEY, sponsor_id TEXT, status TEXT);
    CREATE TABLE problems(id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT,
      unlisted INTEGER, sponsor_id TEXT);
    CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT);
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY, redacted_at TEXT, payload_json TEXT);
    CREATE TABLE workshop_objects(workshop_id TEXT PRIMARY KEY, fellow_id TEXT,
      problem_id TEXT, workshop_seq INTEGER, body_md TEXT);
    CREATE TABLE problem_memberships(problem_id TEXT, fellow_id TEXT,
      PRIMARY KEY(problem_id, fellow_id));
    CREATE TABLE sponsor_suspension_events(sponsor_id TEXT);
    CREATE VIEW suspended_sponsors AS SELECT * FROM sponsor_suspension_events;
    CREATE TABLE private_draft_erasures(problem_id TEXT PRIMARY KEY);
    INSERT INTO sponsors VALUES ('${SPONSOR}',NULL),('${OTHER_SPONSOR}',NULL);
    INSERT INTO enrollment_fellows VALUES
      ('${FELLOW}','${SPONSOR}','active'),('${OTHER_FELLOW}','${OTHER_SPONSOR}','active');
    INSERT INTO problems VALUES
      ('${PROBLEM}',${options.privateProblem ? 0 : 17},'${options.privateProblem ? "private-draft" : "active"}',0,'${SPONSOR}'),
      ('${OTHER_PROBLEM}',23,'active',0,'${OTHER_SPONSOR}');
    INSERT INTO problem_memberships VALUES ('${PROBLEM}','${FELLOW}');
    INSERT INTO events VALUES ('EV-EXISTING','${OTHER_PROBLEM}');`);
  const insertWorkshop = (id = "W-1", fellow = FELLOW, problem = PROBLEM, sequence = 1) =>
    sql
      .prepare("INSERT INTO workshop_objects VALUES (?,?,?,?,?)")
      .run(id, fellow, problem, sequence, PRIVATE_BODY);
  if (options.existing) insertWorkshop();
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0078_herald_room_outbox.sql", import.meta.url),
      "utf8",
    ),
  );
  if (options.migrate !== false) sql.exec(migration);
  const queries: string[] = [];
  const db: HeraldDatabase = {
    prepare(query) {
      queries.push(query);
      return {
        bind(...values) {
          return {
            all: async <T>() => ({ results: sql.prepare(query).all(...values) as T[] }),
            first: async <T>() => (sql.prepare(query).get(...values) as T | null) ?? null,
          };
        },
      };
    },
  };
  const calls: ReturnType<Request["clone"]>[] = [];
  const rooms: string[] = [];
  let send: (request: Request) => Promise<Response> = async () =>
    new Response(null, { status: 204 });
  const namespace: HeraldNamespace = {
    idFromName: (name) => name,
    get(id) {
      assert.ok(String(id).startsWith("private-workshop-v1:"));
      rooms.push(String(id));
      return {
        fetch: async (request) => {
          calls.push(request.clone());
          return send(request);
        },
      };
    },
  };
  const pending = () =>
    sql
      .prepare(
        "SELECT * FROM herald_workshop_outbox WHERE generation > delivered_generation ORDER BY fellow_id, problem_id",
      )
      .all() as DeliveryRow[];
  const row = (fellow = FELLOW, problem = PROBLEM) =>
    sql
      .prepare("SELECT * FROM herald_workshop_outbox WHERE fellow_id=? AND problem_id=?")
      .get(fellow, problem) as DeliveryRow | null;
  const head = (sponsor = SPONSOR, fellow = FELLOW, problem = PROBLEM) =>
    liveWorkshopRoomHead(db as unknown as D1Database, sponsor, fellow, problem);
  const change = () =>
    sql.exec("UPDATE workshop_objects SET workshop_seq=workshop_seq+1 WHERE workshop_id='W-1'");
  const assertPublicUnchanged = () => {
    assert.deepEqual(sql.prepare("SELECT id, public_seq FROM problems ORDER BY id").all(), [
      { id: PROBLEM, public_seq: options.privateProblem ? 0 : 17 },
      { id: OTHER_PROBLEM, public_seq: 23 },
    ]);
    assert.deepEqual(sql.prepare("SELECT * FROM events").all(), [
      { id: "EV-EXISTING", problem_id: OTHER_PROBLEM },
    ]);
    assert.equal(sql.prepare("SELECT * FROM herald_room_outbox").all().length, 0);
  };
  return {
    sql,
    db,
    namespace,
    calls,
    rooms,
    queries,
    insertWorkshop,
    pending,
    row,
    head,
    change,
    assertPublicUnchanged,
    send: (callback: typeof send) => {
      send = callback;
    },
  };
}

describe("durable private workshop delivery on real SQLite", () => {
  test("migration registers historical scopes without replaying private work or making public events", () => {
    const f = fixture({ existing: true });
    try {
      assert.equal(f.row()?.generation, 1);
      assert.equal(f.row()?.delivered_generation, 1);
      assert.equal(f.pending().length, 0);
      f.assertPublicUnchanged();
    } finally {
      f.sql.close();
    }
  });

  test("schema readiness discovers a newly applied migration after a negative check", async () => {
    const f = fixture({ migrate: false });
    try {
      assert.equal(await workshopRoomSchemaReady(f.db), false);
      f.sql.exec(migration);
      assert.equal(await workshopRoomSchemaReady(f.db), true);
      f.assertPublicUnchanged();
    } finally {
      f.sql.close();
    }
  });

  test("rolled-back creation, revision and revocation leave no pending wake", () => {
    const f = fixture({ existing: true });
    try {
      f.sql.exec("BEGIN");
      f.change();
      f.insertWorkshop("W-2", FELLOW, PROBLEM, 3);
      f.sql.exec(`UPDATE enrollment_fellows SET status='revoked' WHERE fellow_id='${FELLOW}'`);
      assert.equal(f.pending().length, 1);
      f.sql.exec("ROLLBACK");
      assert.equal(f.pending().length, 0);
      assert.equal(f.row()?.generation, 1);
      assert.deepEqual(f.sql.prepare("SELECT workshop_seq FROM workshop_objects").all(), [
        { workshop_seq: 1 },
      ]);
      f.assertPublicUnchanged();
    } finally {
      f.sql.close();
    }
  });

  test("committed draft changes coalesce and recover in one metadata-only delivery", async () => {
    const f = fixture();
    try {
      f.insertWorkshop();
      for (let index = 0; index < 29; index++) f.change();
      assert.equal(f.pending().length, 1);
      assert.equal(f.pending()[0]?.generation, 30);
      const result = await deliverWorkshopRooms(f.db, f.namespace, () => NOW);
      assert.equal(result.delivered, 1);
      assert.equal(f.pending().length, 0);
      assert.equal(f.calls.length, 1);
      const request = f.calls[0];
      assert.ok(request);
      assert.equal(request.method, "POST");
      assert.equal(request.headers.has("authorization"), false);
      assert.equal(request.headers.has("cookie"), false);
      assert.equal(
        request.url,
        `https://herald.internal/_herald/workshop/${FELLOW}/${PROBLEM}/nudge`,
      );
      assert.deepEqual(await request.json(), { generation: 30 });
      assert.deepEqual(f.rooms, [`private-workshop-v1:${FELLOW}:${PROBLEM}`]);
      assert.ok(!f.queries.some((query) => /body_md|payload_json|ticket|token/i.test(query)));
      assert.ok(!JSON.stringify(f.row()).includes(PRIVATE_BODY));
      f.assertPublicUnchanged();
    } finally {
      f.sql.close();
    }
  });

  test("empty-room registration is quiet and reconnecting cannot acknowledge a pending change", async () => {
    const f = fixture();
    try {
      await registerWorkshopRoom(f.db, FELLOW, PROBLEM);
      assert.equal(f.pending().length, 0);
      assert.equal(await f.head().then((head) => head?.cursor), 0);
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).scanned, 0);
      f.sql.exec(`UPDATE enrollment_fellows SET status='revoked' WHERE fellow_id='${FELLOW}'`);
      const pending = f.row();
      await registerWorkshopRoom(f.db, FELLOW, PROBLEM);
      assert.deepEqual(f.row(), pending);
      assert.equal(f.pending().length, 1);
      assert.equal(await f.head(), null);
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).delivered, 1);
      assert.equal(f.calls.length, 1);
      f.assertPublicUnchanged();
    } finally {
      f.sql.close();
    }
  });

  test("unchanged workshop and lifecycle replays do not manufacture more notifications", async () => {
    const f = fixture({ existing: true });
    try {
      await registerWorkshopRoom(f.db, FELLOW, PROBLEM);
      f.sql.exec(`UPDATE workshop_objects SET workshop_seq=workshop_seq;
        UPDATE enrollment_fellows SET sponsor_id=sponsor_id,status=status;
        UPDATE sponsors SET tombstoned_at=tombstoned_at;
        UPDATE problems SET status=status,sponsor_id=sponsor_id;
        UPDATE problem_memberships SET fellow_id=fellow_id,problem_id=problem_id;`);
      assert.equal(f.pending().length, 0);
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).scanned, 0);
      f.assertPublicUnchanged();
    } finally {
      f.sql.close();
    }
  });

  test("an older acknowledgement cannot erase a commit that races the room wake", async () => {
    const f = fixture();
    try {
      f.insertWorkshop();
      f.send(async () => {
        f.change();
        return new Response(null, { status: 204 });
      });
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).superseded, 1);
      assert.equal(f.row()?.generation, 2);
      assert.equal(f.row()?.delivered_generation, 0);
      f.send(async () => new Response(null, { status: 204 }));
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).delivered, 1);
      assert.equal(f.pending().length, 0);
      f.change();
      assert.equal(f.row()?.generation, 3);
      assert.equal(f.row()?.delivered_generation, 2);
    } finally {
      f.sql.close();
    }
  });

  test("a failed older attempt cannot postpone a new private generation", async () => {
    const f = fixture();
    try {
      f.insertWorkshop();
      f.send(async () => {
        f.change();
        throw new Error("PRIVATE-TRANSPORT-CANARY");
      });
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).retry, 1);
      assert.equal(f.row()?.generation, 2);
      assert.equal(f.row()?.retry_at, 0);
      assert.equal(f.row()?.attempts, 0);
      f.send(async () => new Response(null, { status: 204 }));
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).delivered, 1);
    } finally {
      f.sql.close();
    }
  });

  test("non-204 responses remain pending with bounded backoff beginning after the attempt", async () => {
    const f = fixture();
    let now = NOW;
    let lastDelay = 0;
    try {
      f.insertWorkshop();
      for (const status of [200, 202, 401, 403, 404, 500, 503, 503]) {
        const started = now;
        f.send(async () => {
          now += 5_000;
          return new Response(PRIVATE_BODY, { status });
        });
        const result = await deliverWorkshopRooms(f.db, f.namespace, () => now);
        assert.equal(result.retry, 1);
        assert.equal(result.delivered, 0);
        const pending = f.row();
        assert.ok(pending);
        assert.ok(pending.retry_at >= started + 6_000);
        lastDelay = pending.retry_at - now;
        assert.ok(lastDelay <= HERALD_DELIVERY_LIMITS.maxBackoffMs);
        assert.equal(
          (await deliverWorkshopRooms(f.db, f.namespace, () => pending.retry_at - 1)).scanned,
          0,
        );
        now = pending.retry_at;
      }
      assert.equal(lastDelay, HERALD_DELIVERY_LIMITS.maxBackoffMs);
      f.send(async () => new Response(null, { status: 204 }));
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => now)).delivered, 1);
      assert.equal(f.row()?.attempts, 0);
      assert.equal(f.pending().length, 0);
    } finally {
      f.sql.close();
    }
  });

  test("one unavailable room cannot consume the bounded batch forever", async () => {
    const f = fixture();
    try {
      for (let index = 0; index < HERALD_DELIVERY_LIMITS.batch + 2; index++) {
        f.sql
          .prepare("INSERT INTO enrollment_fellows VALUES (?,?,'active')")
          .run(`F-QUEUE-${index}`, SPONSOR);
        f.insertWorkshop(`W-QUEUE-${index}`, `F-QUEUE-${index}`);
      }
      f.send(
        async (request) =>
          new Response(null, { status: request.url.includes("/F-QUEUE-0/") ? 503 : 204 }),
      );
      const first = await deliverWorkshopRooms(f.db, f.namespace, () => NOW);
      assert.equal(first.scanned, HERALD_DELIVERY_LIMITS.batch);
      assert.equal(first.retry, 1);
      assert.equal(first.delivered, HERALD_DELIVERY_LIMITS.batch - 1);
      const second = await deliverWorkshopRooms(f.db, f.namespace, () => NOW);
      assert.equal(second.delivered, 2);
      assert.equal(f.pending().length, 1);
      assert.equal(f.pending()[0]?.fellow_id, "F-QUEUE-0");
      f.assertPublicUnchanged();
    } finally {
      f.sql.close();
    }
  });

  test("a missing namespace leaves pending work intact without querying the database", async () => {
    const f = fixture();
    try {
      f.insertWorkshop();
      assert.deepEqual(await deliverWorkshopRooms(f.db, undefined, () => NOW), {
        enabled: false,
        scanned: 0,
        delivered: 0,
        superseded: 0,
        retry: 0,
      });
      assert.equal(f.queries.length, 0);
      assert.equal(f.pending().length, 1);
    } finally {
      f.sql.close();
    }
  });
});

describe("private delivery follows current authority even at an unchanged workshop cursor", () => {
  const lifecycleChanges = [
    [
      "sponsorship transfer",
      `UPDATE enrollment_fellows SET sponsor_id='${OTHER_SPONSOR}',status='paused' WHERE fellow_id='${FELLOW}'`,
    ],
    [
      "Fellow revocation",
      `UPDATE enrollment_fellows SET status='revoked' WHERE fellow_id='${FELLOW}'`,
    ],
    [
      "compromised Fellow",
      `UPDATE enrollment_fellows SET status='compromised' WHERE fellow_id='${FELLOW}'`,
    ],
    [
      "archived Fellow",
      `UPDATE enrollment_fellows SET status='archived' WHERE fellow_id='${FELLOW}'`,
    ],
    [
      "sponsor tombstoning",
      `UPDATE sponsors SET tombstoned_at=${NOW} WHERE sponsor_id='${SPONSOR}'`,
    ],
    ["sponsor suspension", `INSERT INTO sponsor_suspension_events VALUES ('${SPONSOR}')`],
  ] as const;
  for (const [label, mutation] of lifecycleChanges) {
    test(`${label} wakes the affected room and withholds its former reader's cursor`, async () => {
      const f = fixture({ existing: true });
      try {
        await registerWorkshopRoom(f.db, OTHER_FELLOW, OTHER_PROBLEM);
        assert.deepEqual(await f.head(), { cursor: 1 });
        f.sql.exec(mutation);
        assert.deepEqual(
          f.pending().map((row) => [row.fellow_id, row.problem_id]),
          [[FELLOW, PROBLEM]],
        );
        assert.equal(f.row(OTHER_FELLOW, OTHER_PROBLEM)?.delivered_generation, 1);
        let authorityRechecked = false;
        f.send(async () => {
          authorityRechecked = true;
          assert.equal(await f.head(), null);
          assert.deepEqual(await f.head(OTHER_SPONSOR, OTHER_FELLOW, OTHER_PROBLEM), { cursor: 0 });
          return new Response(null, { status: 204 });
        });
        assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).delivered, 1);
        assert.equal(authorityRechecked, true);
        assert.equal(f.calls.length, 1);
        f.assertPublicUnchanged();
      } finally {
        f.sql.close();
      }
    });
  }

  for (const move of [false, true]) {
    test(`private-draft membership ${move ? "movement" : "removal"} invalidates the old watched scope`, async () => {
      const f = fixture({ privateProblem: true });
      try {
        f.sql.exec(`UPDATE problems SET sponsor_id='${OTHER_SPONSOR}' WHERE id='${PROBLEM}'`);
        await registerWorkshopRoom(f.db, FELLOW, PROBLEM);
        assert.deepEqual(await f.head(), { cursor: 0 });
        f.sql.exec(
          move
            ? `UPDATE problem_memberships SET problem_id='${OTHER_PROBLEM}' WHERE fellow_id='${FELLOW}'`
            : `DELETE FROM problem_memberships WHERE fellow_id='${FELLOW}'`,
        );
        assert.equal(await f.head(), null);
        assert.equal(f.pending().length, 1);
        assert.equal(f.pending()[0]?.problem_id, PROBLEM);
        assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).delivered, 1);
        f.assertPublicUnchanged();
      } finally {
        f.sql.close();
      }
    });
  }

  test("private problem ownership changes invalidate an empty room without requiring a draft row", async () => {
    const f = fixture({ privateProblem: true });
    try {
      f.sql.exec("DELETE FROM problem_memberships");
      await registerWorkshopRoom(f.db, FELLOW, PROBLEM);
      assert.deepEqual(await f.head(), { cursor: 0 });
      f.sql.exec(`UPDATE problems SET sponsor_id='${OTHER_SPONSOR}' WHERE id='${PROBLEM}'`);
      assert.equal(await f.head(), null);
      assert.equal(f.pending().length, 1);
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).delivered, 1);
      f.assertPublicUnchanged();
    } finally {
      f.sql.close();
    }
  });

  test("a newly private problem wakes readers whose public-only authority has ended", async () => {
    const f = fixture();
    try {
      f.sql.exec(`DELETE FROM problem_memberships;
        UPDATE problems SET sponsor_id='${OTHER_SPONSOR}' WHERE id='${PROBLEM}'`);
      await registerWorkshopRoom(f.db, FELLOW, PROBLEM);
      assert.deepEqual(await f.head(), { cursor: 0 });
      f.sql.exec(`UPDATE problems SET status='private-draft' WHERE id='${PROBLEM}'`);
      assert.equal(await f.head(), null);
      assert.equal(f.pending().length, 1);
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).delivered, 1);
      assert.equal(
        (
          f.sql.prepare("SELECT public_seq FROM problems WHERE id=?").get(PROBLEM) as {
            public_seq: number;
          }
        ).public_seq,
        17,
      );
    } finally {
      f.sql.close();
    }
  });

  test("erasure still wakes a registered room after its workshop rows were already removed", async () => {
    const f = fixture({ existing: true, privateProblem: true });
    try {
      f.sql.exec("DELETE FROM workshop_objects");
      assert.equal(f.pending().length, 0);
      f.sql.exec(`INSERT INTO private_draft_erasures VALUES ('${PROBLEM}')`);
      assert.equal(await f.head(), null);
      assert.equal(f.pending().length, 1);
      assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).delivered, 1);
      f.assertPublicUnchanged();
    } finally {
      f.sql.close();
    }
  });

  for (const cleanupFirst of [true, false]) {
    test(`erasure cleanup registered ${cleanupFirst ? "before" : "after"} the queue retains its pending identity`, async () => {
      const f = fixture({ existing: true, privateProblem: true, migrate: false });
      try {
        // Register in both orders; the queue cannot depend on finding private
        // rows before another erasure trigger deletes them and their problem.
        const cleanup = `CREATE TRIGGER private_cleanup AFTER INSERT ON private_draft_erasures
        BEGIN
          DELETE FROM workshop_objects WHERE problem_id=NEW.problem_id;
          DELETE FROM problem_memberships WHERE problem_id=NEW.problem_id;
          DELETE FROM problems WHERE id=NEW.problem_id;
        END;`;
        f.sql.exec(cleanupFirst ? cleanup : migration);
        f.sql.exec(cleanupFirst ? migration : cleanup);
        f.sql.exec(`INSERT INTO private_draft_erasures VALUES ('${PROBLEM}')`);
        assert.equal(f.sql.prepare("SELECT * FROM workshop_objects").all().length, 0);
        assert.equal(f.sql.prepare("SELECT * FROM problems WHERE id=?").get(PROBLEM), null);
        assert.equal(await f.head(), null);
        assert.equal(f.pending().length, 1);
        assert.equal(f.pending()[0]?.problem_id, PROBLEM);
        assert.equal((await deliverWorkshopRooms(f.db, f.namespace, () => NOW)).delivered, 1);
        assert.equal(f.calls.length, 1);
        assert.equal(f.row()?.delivered_generation, f.row()?.generation);
        assert.deepEqual(f.sql.prepare("SELECT * FROM events").all(), [
          { id: "EV-EXISTING", problem_id: OTHER_PROBLEM },
        ]);
      } finally {
        f.sql.close();
      }
    });
  }
});
