import { Database } from "bun:sqlite";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import type { D1Database } from "@cloudflare/workers-types";
import {
  RETRY_MEMBER_AVAILABLE_SQL,
  RETRY_MEMBER_HEAD_SQL,
  RETRY_MEMBER_PAGE_SQL,
  type RetryReadDependencies,
  readDeadEndRetries,
} from "../../src/ledger/dead-end-retries.ts";

// Actual SQLite admission/content queries and hashes. The condition fixture
// deliberately isolates membership policy; the native journey uses the full
// production decoder and evaluator against Workerd's D1 bindings.
function fixture() {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE problems(id TEXT PRIMARY KEY, public_seq INTEGER, unlisted INTEGER, status TEXT);
    INSERT INTO problems VALUES('P-DEMO',3,1,'active'),('P-OTHER',3,1,'active');
    CREATE TABLE problem_memberships(problem_id TEXT, fellow_id TEXT, role TEXT);
    INSERT INTO problem_memberships VALUES('P-DEMO','F-MEMBER','contributor'),
      ('P-OTHER','F-OTHER','contributor');
    CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, type TEXT,
      object_kind TEXT, object_id TEXT, object_version INTEGER, actor_fellow_id TEXT,
      actor_sponsor_id TEXT, payload_sha256 TEXT);
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT,
      payload_json TEXT, redacted_at TEXT);
    CREATE TABLE dead_ends(problem_id TEXT, dead_end_id TEXT, superseded_by TEXT);
    INSERT INTO dead_ends VALUES('P-DEMO','DE-1',NULL);
    CREATE TABLE dead_end_fired_triggers(problem_id TEXT, dead_end_id TEXT,
      trigger_kind TEXT, event_id TEXT);
    INSERT INTO dead_end_fired_triggers VALUES('P-DEMO','DE-1','statement-revised','TRIGGER-1');
    CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
  `);
  const request = {
    approach: "Extend the original path bound.",
    why_it_fails: "The original domain excludes repeated vertices.",
    retry_predicate: "Revisit after a statement revision.",
    retry_when: { kind: "statement-revised" as const },
  };
  for (const [id, seq, kind, object, version, type, payload] of [
    [
      "SOURCE-1",
      2,
      "dead_end",
      "DE-1",
      1,
      "dead_end.recorded",
      { ...request, dead_end_id: "DE-1" },
    ],
    [
      "TRIGGER-1",
      3,
      "problem",
      "P-DEMO",
      2,
      "problem.statement-revised",
      { action: "revise-statement" },
    ],
  ] as const) {
    const body = JSON.stringify(payload);
    const digest = createHash("sha256").update(body).digest("hex");
    sql
      .query("INSERT INTO events VALUES(?, 'P-DEMO', ?, ?, ?, ?, ?, 'F-MEMBER', 'usr-member', ?)")
      .run(id, seq, type, kind, object, version, digest);
    sql.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(id, digest, body);
  }
  const state = { beforeQuery: undefined as ((query: string) => void) | undefined };
  const db = {
    prepare(query: string) {
      return {
        args: [] as unknown[],
        bind(...args: unknown[]) {
          this.args = args;
          return this;
        },
        async first() {
          state.beforeQuery?.(query);
          return sql.query(query).get(...(this.args as never[])) ?? null;
        },
        async all() {
          state.beforeQuery?.(query);
          return { results: sql.query(query).all(...(this.args as never[])) };
        },
      };
    },
  } as unknown as D1Database;
  const dependencies: RetryReadDependencies = {
    decodeSource: () => request,
    condition: async () => "holds",
  };
  return {
    sql,
    state,
    read: (fellowId?: string) =>
      readDeadEndRetries(
        db,
        "P-DEMO",
        3,
        dependencies,
        undefined,
        fellowId === undefined ? undefined : { fellowId },
      ),
  };
}

test("unlisted retries require a current member scope while public defaults remain listed-only", async () => {
  const f = fixture();
  try {
    const page = await f.read("F-MEMBER");
    assert.deepEqual(
      page.items.map((item) => item.dead_end_id),
      ["DE-1"],
    );
    assert.deepEqual(page.omitted, []);
    assert.equal(page.items[0]?.publication.event_id, "SOURCE-1");
    assert.equal(page.items[0]?.firing.event_id, "TRIGGER-1");
    await assert.rejects(f.read(), /UNAVAILABLE/);
    await assert.rejects(f.read("F-OTHER"), /UNAVAILABLE/);
    await assert.rejects(f.read("F-OUTSIDER"), /UNAVAILABLE/);
    await assert.rejects(f.read("F-MEMBER\n"), /INVALID/);
    f.sql.exec("UPDATE problems SET unlisted=0 WHERE id='P-DEMO'");
    assert.deepEqual((await f.read()).items, page.items);
  } finally {
    f.sql.close();
  }
});

for (const phase of [RETRY_MEMBER_HEAD_SQL, RETRY_MEMBER_PAGE_SQL, RETRY_MEMBER_AVAILABLE_SQL]) {
  test(`unlisted membership removal is enforced by the ${phase === RETRY_MEMBER_HEAD_SQL ? "head" : phase === RETRY_MEMBER_PAGE_SQL ? "page" : "final availability"} query`, async () => {
    const f = fixture();
    try {
      let revoked = false;
      f.state.beforeQuery = (query) => {
        if (query === phase) {
          f.sql.exec(
            "DELETE FROM problem_memberships WHERE problem_id='P-DEMO' AND fellow_id='F-MEMBER'",
          );
          revoked = true;
        }
      };
      if (phase === RETRY_MEMBER_HEAD_SQL) await assert.rejects(f.read("F-MEMBER"), /UNAVAILABLE/);
      else {
        const page = await f.read("F-MEMBER");
        assert.deepEqual(page.items, []);
        if (phase === RETRY_MEMBER_AVAILABLE_SQL)
          assert.ok(page.omitted.includes("content_unavailable"));
      }
      assert.equal(revoked, true);
    } finally {
      f.sql.close();
    }
  });
}

test("scoped membership cannot override invalid roles or current content controls", async () => {
  const f = fixture();
  try {
    for (const role of ["contributor", "steward", "observer"]) {
      f.sql.query("UPDATE problem_memberships SET role=? WHERE problem_id='P-DEMO'").run(role);
      assert.equal((await f.read("F-MEMBER")).items.length, 1);
    }
    f.sql.exec("UPDATE problem_memberships SET role='former' WHERE problem_id='P-DEMO'");
    await assert.rejects(f.read("F-MEMBER"), /UNAVAILABLE/);
    f.sql.exec("UPDATE problem_memberships SET role='contributor' WHERE problem_id='P-DEMO'");
    f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','DE-1@1','hidden',1)");
    assert.deepEqual((await f.read("F-MEMBER")).items, []);
  } finally {
    f.sql.close();
  }
});
