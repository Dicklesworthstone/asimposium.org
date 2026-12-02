import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { authoredHandbackSql } from "../../src/sessions/implicit-session.ts";

// Execute the shared source predicate in SQLite. The native direct-append
// journey separately proves the complete close/write/resume flow on Workerd.
function fixture() {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE sessions (
    session_id TEXT PRIMARY KEY, problem_id TEXT, fellow_id TEXT,
    closed_at TEXT, handback TEXT, implicit_inflight INTEGER,
    close_keep_json TEXT, close_discard_json TEXT
  )`);
  const add = (
    id: string,
    options: {
      problem?: string;
      fellow?: string;
      closed?: string | null;
      body?: string | null;
      inflight?: number | null;
      keep?: string | null;
      discard?: string | null;
    } = {},
  ) =>
    sql
      .query("INSERT INTO sessions VALUES(?,?,?,?,?,?,?,?)")
      .run(
        id,
        options.problem ?? "P-OWN",
        options.fellow ?? "F-OWN",
        options.closed === undefined ? "2026-12-01T12:00:00.000Z" : options.closed,
        options.body === undefined ? id : options.body,
        options.inflight ?? null,
        options.keep ?? null,
        options.discard ?? null,
      );
  return {
    sql,
    add,
    latest: () =>
      sql
        .query(`SELECT previous.session_id, previous.handback FROM sessions previous
          WHERE previous.problem_id = ? AND previous.fellow_id = ?
            AND ${authoredHandbackSql("previous")}
          ORDER BY previous.closed_at DESC, previous.session_id DESC LIMIT 1`)
        .get("P-OWN", "F-OWN"),
  };
}

test("authored handbacks retain legacy continuity across automatic closes and private scopes", () => {
  const f = fixture();
  try {
    f.add("S-1-legacy", { body: "Retain the unproved odd boundary case." });
    f.add("S-2-success", { inflight: 0, body: "Direct append" });
    f.add("S-3-failure", { inflight: 0, body: "Direct append failed" });
    f.add("S-4-partial", { inflight: 0, keep: "[]" });
    f.add("S-5-open", { closed: null });
    f.add("S-6-empty", { body: null });
    f.add("S-7-other-fellow", { fellow: "F-OTHER" });
    f.add("S-8-other-problem", { problem: "P-OTHER" });
    expect(f.latest()).toEqual({
      session_id: "S-1-legacy",
      handback: "Retain the unproved odd boundary case.",
    });
  } finally {
    f.sql.close();
  }
});

test.each([0, 1])(
  "authored close of an implicit session is retained with inflight=%s",
  (inflight) => {
    const f = fixture();
    try {
      f.add("S-1-legacy");
      // The author may use these literal words. Provenance, not the body,
      // distinguishes an explicit handback from an automatic close marker.
      f.add("S-2-authored", { inflight, keep: "[]", discard: "[]", body: "Direct append failed" });
      f.add("S-3-auto", { inflight: 0, body: "A different automatic summary." });
      expect(f.latest()).toEqual({ session_id: "S-2-authored", handback: "Direct append failed" });
    } finally {
      f.sql.close();
    }
  },
);

test("automatic close markers alone do not claim a prior authored handback", () => {
  const f = fixture();
  try {
    f.add("S-1", { inflight: 0, body: "Direct append" });
    f.add("S-2", { inflight: 0, body: "Direct append failed" });
    expect(f.latest()).toBeNull();
  } finally {
    f.sql.close();
  }
});
