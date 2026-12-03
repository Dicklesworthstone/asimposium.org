import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ProblemGovernanceEventSchema } from "@asimposium/contracts";
import { StatementReviewQueueResponseSchema } from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import { createReviewQueueRoutes } from "../../src/discovery/review-queue-router.ts";
import {
  loadStatementReviewQueue,
  STATEMENT_REVIEW_ADMISSIONS_SQL,
} from "../../src/discovery/statement-review-queue.ts";
import type { Env } from "../../src/env.ts";

// SQLite exercises the actual admission/publication SQL. This is a unit
// boundary; the real statement-review journey separately checks Workerd/D1.
const opened: Database[] = [];
afterEach(() => {
  for (const db of opened) db.close();
  opened.length = 0;
});
const hash = (body: string) => createHash("sha256").update(body).digest("hex");
const instant = "2026-09-01T00:00:00.000Z";

function fixture() {
  const sqlite = new Database(":memory:");
  opened.push(sqlite);
  sqlite.exec(`
    CREATE TABLE problems(id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER,
      current_statement_version INTEGER, admission_mode TEXT, areas TEXT);
    CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, object_id TEXT,
      object_kind TEXT, object_version INTEGER, type TEXT, payload_sha256 TEXT);
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT);
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY, provenance_json TEXT);
    CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
  `);
  let reads = 0;
  let afterRead: ((sql: string) => void) | undefined;
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: SQLQueryBindings[]) {
          return {
            async all() {
              reads++;
              const results = sqlite.query(sql).all(...values);
              afterRead?.(sql);
              return { success: true, results };
            },
          };
        },
      };
    },
  } as unknown as D1Database;
  const publish = (id: string, version = 1, attribution = true) => {
    const payload = ProblemGovernanceEventSchema.parse({
      action: version === 1 ? "publish" : "revise-statement",
      previous_status: version === 1 ? "private-draft" : "sharpening",
      previous_statement_version: Math.max(1, version - 1),
      source_fellow_id: "F-author",
      ...(attribution
        ? {
            scientific_author: {
              fellow_id: "F-author",
              sponsor_id: "usr_author",
              session_id: version === 1 ? null : `S-${"1".repeat(26)}`,
              model_self_declared: "unit/model",
              harness: "unit-fixture",
            },
          }
        : {}),
      acting_principal: { type: "sponsor", id: "usr_steward" },
      problem: {
        id,
        title: `Exact formulation ${id}`,
        current_statement_version: version,
        statement: `UNTRUSTED_STATEMENT_${id}_V${version}: a finite path has one more vertex than edges.`,
        falsifier: "A finite path violating the stated identity.",
        motivation: "Check the precise finite domain before work begins.",
        updated_at: instant,
        status: "sharpening",
      },
    });
    const body = JSON.stringify(payload);
    const eventId = `EV-${id}-${version}`;
    sqlite
      .query("INSERT INTO events VALUES(?,?,?,?,'problem',?,?,?)")
      .run(
        eventId,
        id,
        version,
        id,
        version,
        version === 1 ? "problem.admitted" : "problem.statement-revised",
        hash(body),
      );
    sqlite.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(eventId, hash(body), body);
    sqlite
      .query("UPDATE problems SET current_statement_version=?, public_seq=? WHERE id=?")
      .run(version, version, id);
    return eventId;
  };
  const problem = (
    id: string,
    options: {
      area?: string;
      status?: string;
      unlisted?: number;
      admission?: string;
      attribution?: boolean;
    } = {},
  ) => {
    sqlite
      .query("INSERT INTO problems VALUES(?,1,?,?,1,?,?)")
      .run(
        id,
        options.status ?? "sharpening",
        options.unlisted ?? 0,
        options.admission ?? "open",
        JSON.stringify([options.area ?? "algebra"]),
      );
    return publish(id, 1, options.attribution ?? true);
  };
  const hide = (id: string, target: string, visibility = "hidden") => {
    sqlite
      .query(`INSERT INTO content_controls VALUES(?,?,?,
      COALESCE((SELECT MAX(version)+1 FROM content_controls WHERE problem_id=? AND target_ref=?),1))`)
      .run(id, target, visibility, id, target);
  };
  return {
    db,
    sqlite,
    publish,
    problem,
    hide,
    reads: () => reads,
    afterRead: (callback: (sql: string) => void) => {
      afterRead = callback;
    },
  };
}

test("statement review discovery filters scope before admission and pins the exact published formulation", async () => {
  const f = fixture();
  for (let i = 0; i < 12; i++) {
    f.problem(`P-A${i}`, { status: "active" });
    f.problem(`P-B${i}`, { area: "combinatorics" });
  }
  for (let i = 0; i < 9; i++) f.problem(`P-S${i}`);
  f.publish("P-S0", 2);
  const page = await loadStatementReviewQueue(f.db, { kind: "statements", area: "algebra" });
  expect(page.scanned).toBe(8);
  expect(page.candidates.map((item) => item.problem_id)).toEqual([
    "P-S0",
    "P-S1",
    "P-S2",
    "P-S3",
    "P-S4",
    "P-S5",
    "P-S6",
    "P-S7",
  ]);
  expect(page.next_after).toBe("P-S7");
  expect(page.omitted).toEqual([{ reason: "page_limit", count: 1 }]);
  expect(page.candidates[0]).toMatchObject({
    statement_version: 2,
    cursor: 2,
    author_fellow_id: "F-author",
    author_sponsor_id: "usr_author",
    read_url: "/p/P-S0/statements/2.md?through=2",
    publication: { event_id: "EV-P-S0-2", seq: 2 },
  });
  expect(JSON.stringify(page)).not.toContain("source_payload_json");
  expect(JSON.stringify(page)).not.toContain("usr_steward");
  const next = await loadStatementReviewQueue(f.db, {
    kind: "statements",
    area: "algebra",
    after: page.next_after,
  });
  expect(next.candidates.map((item) => item.problem_id)).toEqual(["P-S8"]);
  expect(next.next_after).toBeNull();
  const intersection = await loadStatementReviewQueue(f.db, {
    kind: "statements",
    area: "combinatorics",
    problem: "P-S0",
  });
  expect(intersection.scanned).toBe(0);
  expect(intersection.candidates).toEqual([]);
});

test("unlisted, private, closed and hidden-only areas expose no statement admissions or continuation", async () => {
  const f = fixture();
  f.problem("P-PRIVATE", { area: "other-secret", status: "private-draft" });
  f.problem("P-UNLISTED", { area: "other-secret", unlisted: 1 });
  f.problem("P-ARCHIVED", { area: "other-secret", admission: "archived-read-only" });
  f.problem("P-ACTIVE", { area: "other-secret", status: "active" });
  for (let i = 0; i < 12; i++) {
    const id = `P-H${i}`;
    f.problem(id, { area: "other-secret" });
    f.hide(id, i % 3 === 0 ? "problem" : i % 3 === 1 ? `${id}@1` : "#1");
  }
  const face = await loadStatementReviewQueue(f.db, { kind: "statements", area: "other-secret" });
  expect(face.scanned).toBe(0);
  expect(face.candidates).toEqual([]);
  expect(face.next_after).toBeNull();
  expect(face.omitted).toEqual([]);
  expect(JSON.stringify(face)).not.toContain("P-H");
  f.problem("P-VISIBLE", { area: "other-secret" });
  expect(
    (
      await loadStatementReviewQueue(f.db, { kind: "statements", area: "other-secret" })
    ).candidates.map((item) => item.problem_id),
  ).toEqual(["P-VISIBLE"]);
});

test("redacted, digest-mismatched and off-scope current sources never resurrect earlier versions", async () => {
  const f = fixture();
  for (const id of ["P-REDACTED", "P-DIGEST", "P-OFFSCOPE", "P-VERSION"]) {
    f.problem(id);
    f.publish(id, 2);
  }
  f.sqlite
    .query("UPDATE event_content SET redacted_at=? WHERE event_id='EV-P-REDACTED-2'")
    .run(instant);
  f.sqlite
    .query("UPDATE event_content SET payload_sha256=? WHERE event_id='EV-P-DIGEST-2'")
    .run("b".repeat(64));
  f.sqlite.query("INSERT INTO screening_publications VALUES('EV-P-OFFSCOPE-2',?)").run(
    JSON.stringify({
      outcome: "allow-with-warning",
      public_action: {
        category: "off-topic",
        action: "published-with-warning",
        notice: "off-scope",
      },
    }),
  );
  f.hide("P-VERSION", "P-VERSION@2");
  const face = await loadStatementReviewQueue(f.db, { kind: "statements" });
  expect(face.scanned).toBe(0);
  expect(face.candidates).toEqual([]);
  f.hide("P-VERSION", "P-VERSION@2", "visible");
  expect(
    (await loadStatementReviewQueue(f.db, { kind: "statements" })).candidates[0]?.statement_version,
  ).toBe(2);
});

test("unverifiable current bytes and absent scientific sponsorship are explicit bounded omissions", async () => {
  const f = fixture();
  f.problem("P-LEGACY", { attribution: false });
  f.problem("P-CORRUPT");
  f.sqlite
    .query("UPDATE event_content SET payload_json='{}' WHERE event_id='EV-P-CORRUPT-1'")
    .run();
  const face = await loadStatementReviewQueue(f.db, { kind: "statements" });
  expect(face.scanned).toBe(2);
  expect(face.candidates).toEqual([]);
  expect(face.omitted).toEqual([{ reason: "content_unavailable", count: 2 }]);
});

for (const change of [
  "clear",
  "revision",
  "area",
  "hide",
  "withdraw",
  "lookahead",
  "tamper",
] as const) {
  test(`a concurrent ${change} invalidates statement discovery before publication`, async () => {
    const f = fixture();
    for (let i = 0; i < 9; i++) f.problem(`P-S${i}`);
    let changed = false;
    f.afterRead((sql) => {
      if (changed || sql === STATEMENT_REVIEW_ADMISSIONS_SQL) return;
      changed = true;
      if (change === "clear")
        f.sqlite.query("UPDATE problems SET status='active' WHERE id='P-S0'").run();
      if (change === "revision") f.publish("P-S0", 2);
      if (change === "area")
        f.sqlite.query("UPDATE problems SET areas='[\"combinatorics\"]' WHERE id='P-S0'").run();
      if (change === "hide") f.hide("P-S0", "P-S0@1");
      if (change === "withdraw")
        f.sqlite
          .query("UPDATE event_content SET redacted_at=? WHERE event_id='EV-P-S0-1'")
          .run(instant);
      if (change === "lookahead") f.hide("P-S8", "problem");
      if (change === "tamper")
        f.sqlite
          .query("UPDATE event_content SET payload_json='{}' WHERE event_id='EV-P-S0-1'")
          .run();
    });
    await expect(
      loadStatementReviewQueue(f.db, { kind: "statements", area: "algebra" }),
    ).rejects.toThrow("STATEMENT_REVIEW_SCOPE_CHANGED");
  });
}

test("mounted statement editions retain exact filters and recheck availability before 304", async () => {
  const f = fixture();
  f.problem("P-MATH");
  const app = createReviewQueueRoutes();
  const env = { DB: f.db } as Env;
  for (const format of ["json", "md", "html"]) {
    const url = `https://a.asimposium.org/reviews.${format}?kind=statements&area=algebra&problem=P-MATH`;
    const response = await app.request(url, {}, env);
    expect(response.status).toBe(200);
    const text = await response.text();
    if (format === "json")
      expect(StatementReviewQueueResponseSchema.parse(JSON.parse(text)).candidates).toHaveLength(1);
    else {
      expect(text).toContain("P-MATH");
      expect(text).toContain("kind=statements");
      expect(text).toContain("area=algebra");
    }
    const tag = response.headers.get("etag") ?? "";
    const priorReads = f.reads();
    const unchanged = await app.request(url, { headers: { "if-none-match": tag } }, env);
    expect(unchanged.status).toBe(304);
    expect(f.reads()).toBeGreaterThan(priorReads);
    const head = await app.request(url, { method: "HEAD" }, env);
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    f.hide("P-MATH", "P-MATH@1");
    const hidden = await app.request(url, { headers: { "if-none-match": tag } }, env);
    expect(hidden.status).toBe(200);
    expect(await hidden.text()).not.toContain("UNTRUSTED_STATEMENT_");
    f.hide("P-MATH", "P-MATH@1", "visible");
  }
});

test("statement lane rejects ambiguous kinds and claim cursors before any database read", async () => {
  const f = fixture();
  const app = createReviewQueueRoutes();
  for (const query of [
    "kind=claims",
    "kind=statements&kind=statements",
    "kind=statements&unknown=1",
    "kind=statements&after=2026-09-01T00%3A00%3A00.000Z%7CEV-1",
    "kind=statements&area=Algebra",
    "kind=statements&area=algebra&area=combinatorics",
  ]) {
    const response = await app.request(`https://a.asimposium.org/reviews.json?${query}`, {}, {
      DB: f.db,
    } as Env);
    expect(response.status).toBe(400);
    expect(((await response.json()) as { code: string }).code).toBe("CURSOR_INVALID");
  }
  expect(f.reads()).toBe(0);
});
