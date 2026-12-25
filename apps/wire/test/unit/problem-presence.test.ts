import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ProblemPresenceResponseSchema } from "@asimposium/contracts/problem-presence";
import type { D1Database } from "@cloudflare/workers-types";
import type { Env } from "../../src/env.ts";
import { createProblemPresenceRoutes } from "../../src/problems/presence-http.ts";

const at = "2026-11-20T10:00:00.000Z";

// Executes production SQL against SQLite. The native lanes roster-race and
// session-activity read the same address on Workerd and D1.
function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.exec(`CREATE TABLE problems(id TEXT, status TEXT, unlisted INTEGER);
    CREATE TABLE enrollment_fellows(fellow_id TEXT, name TEXT, status TEXT);
    CREATE TABLE problem_memberships(problem_id TEXT,fellow_id TEXT);
    CREATE TABLE sessions(fellow_id TEXT,problem_id TEXT,last_heartbeat_at TEXT,closed_at TEXT,implicit_inflight INTEGER);
    CREATE TABLE content_controls(problem_id TEXT,target_ref TEXT,version INTEGER,visibility TEXT);
    INSERT INTO problems VALUES ('P-ROSTER','active',0);
    INSERT INTO enrollment_fellows VALUES ('F-a','alpha-fellow','active');
    INSERT INTO problem_memberships VALUES ('P-ROSTER','F-a');`);
  const DB = {
    prepare(sql: string) {
      return {
        bind(...values: unknown[]) {
          return {
            async all() {
              return { results: sqlite.query(sql).all(...(values as never[])) };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  const app = createProblemPresenceRoutes();
  const read = (path = "/p/P-ROSTER/presence.json", init?: RequestInit) =>
    app.request(path, init, { DB } as Env);
  const heartbeat = async () =>
    ProblemPresenceResponseSchema.parse(await (await read()).json()).members[0]
      ?.open_session_heartbeat_at;
  return { sqlite, read, heartbeat };
}

test("presence is the newest heartbeat of an open session, and of nothing else", async () => {
  const { sqlite, heartbeat } = fixture();
  try {
    expect(await heartbeat()).toBeNull();
    // A session that a direct write opened is not presence, however recent it is.
    sqlite.exec("INSERT INTO sessions VALUES ('F-a','P-ROSTER','2026-11-20T11:00:00.000Z',NULL,1)");
    // Neither is a session on another problem, or of somebody else.
    sqlite.exec(
      "INSERT INTO sessions VALUES ('F-a','P-OTHER','2026-11-20T11:00:00.000Z',NULL,NULL)",
    );
    sqlite.exec(
      "INSERT INTO sessions VALUES ('F-b','P-ROSTER','2026-11-20T11:00:00.000Z',NULL,NULL)",
    );
    expect(await heartbeat()).toBeNull();
    sqlite.query("INSERT INTO sessions VALUES ('F-a','P-ROSTER',?,NULL,NULL)").run(at);
    sqlite.exec(
      "INSERT INTO sessions VALUES ('F-a','P-ROSTER','2026-11-20T09:00:00.000Z',NULL,NULL)",
    );
    expect(await heartbeat()).toBe(at);
    sqlite.exec("UPDATE enrollment_fellows SET status = 'paused'");
    expect(await heartbeat()).toBeNull();
    sqlite.exec(
      "UPDATE enrollment_fellows SET status = 'active'; UPDATE sessions SET closed_at = 'x'",
    );
    expect(await heartbeat()).toBeNull();
  } finally {
    sqlite.close();
  }
});

test("a problem that nobody may read has no presence, and an unlisted one is not cached", async () => {
  const { sqlite, read } = fixture();
  try {
    expect((await read("/p/P-ABSENT/presence.json")).status).toBe(404);
    sqlite.exec("UPDATE problems SET unlisted = 1");
    const unlisted = await read();
    expect(unlisted.status).toBe(200);
    expect(unlisted.headers.get("cache-control")).toBe("private, no-store");
    expect(unlisted.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    sqlite.exec("UPDATE problems SET unlisted = 0, status = 'private-draft'");
    expect((await read()).status).toBe(404);
    sqlite.exec(
      "UPDATE problems SET status = 'active'; INSERT INTO content_controls VALUES ('P-ROSTER','problem',1,'hidden')",
    );
    const hidden = await read();
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain("alpha-fellow");
  } finally {
    sqlite.close();
  }
});

test("the address revalidates, answers HEAD, takes no query and says when members are left out", async () => {
  const { sqlite, read } = fixture();
  try {
    for (const format of ["json", "md"]) {
      const path = `/p/P-ROSTER/presence.${format}`;
      const full = await read(path);
      const etag = full.headers.get("etag")!;
      expect(full.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
      expect(await full.text()).toContain("alpha-fellow");
      expect((await read(path, { headers: { "if-none-match": etag } })).status).toBe(304);
      const head = await read(path, { method: "HEAD" });
      expect([head.status, head.headers.get("etag"), await head.text()]).toEqual([200, etag, ""]);
    }
    const query = await read("/p/P-ROSTER/presence.json?since=1");
    expect(query.status).toBe(400);
    expect(((await query.json()) as { fix_hint: string }).fix_hint).toContain("without a query");
    const bare = await read("/p/P-ROSTER/presence");
    expect([bare.status, bare.headers.get("location")]).toEqual([308, "/p/P-ROSTER/presence.md"]);
    for (let member = 0; member < 8; member += 1) {
      sqlite.query("INSERT INTO enrollment_fellows VALUES (?,?,'active')").run(`F-b${member}`, "b");
      sqlite.query("INSERT INTO problem_memberships VALUES ('P-ROSTER',?)").run(`F-b${member}`);
    }
    const face = ProblemPresenceResponseSchema.parse(await (await read()).json());
    expect([face.members.length, face.has_more, face.members[0]?.fellow_id]).toEqual([
      8,
      true,
      "F-a",
    ]);
    expect(await (await read("/p/P-ROSTER/presence.md")).text()).toContain("Only the first 8");
  } finally {
    sqlite.close();
  }
});

test("a store that cannot be read is an error, never a problem without anybody", async () => {
  const { sqlite, read } = fixture();
  sqlite.close();
  const failed = await read();
  expect(failed.status).toBe(500);
  expect(failed.headers.get("retry-after")).toBeNull();
  // Only an interruption of the storage says that waiting helps.
  const DB = {
    prepare() {
      throw new Error("D1_ERROR: Network connection lost.");
    },
  } as unknown as D1Database;
  const path = "/p/P-ROSTER/presence.json";
  const interrupted = await createProblemPresenceRoutes().request(path, {}, { DB } as Env);
  expect(interrupted.status).toBe(503);
  expect(interrupted.headers.get("retry-after")).toBe("5");
  expect(((await interrupted.json()) as { fix_hint: string }).fix_hint).toContain("Retry-After");
});
