import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { InboxAckRequestSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { INSERT_INBOX_NOTICE_SQL } from "../../src/inbox/notice-write.ts";
import {
  ackInboxNotices,
  createInboxNotice,
  getInboxNotices,
  type NoticeCreateInput,
  notifyProblemFollowersOfStatementRevision,
} from "../../src/inbox/store.ts";
import { installEmptyDirectiveDisclosureTables } from "../support/directive-disclosure-read.ts";
import { installLeaseTable } from "../support/migrated-sqlite.ts";
import { statementRevisionEventPayload } from "../support/statements-fixture.ts";
import { installCitationReuseReadSchema } from "./citation-reuse-schema.ts";

function retainRevisionSource(sql: Database, eventId: string, problemId = "P-DEMO") {
  const head = sql
    .query("SELECT COALESCE(MAX(seq), 0) AS seq FROM events WHERE problem_id = ?")
    .get(problemId) as { seq: number };
  const seq = head.seq + 1;
  const payload = JSON.stringify(
    statementRevisionEventPayload(
      problemId,
      seq + 1,
      "fellow-a",
      "usr_notice_fixture",
      new Date(0).toISOString(),
    ),
  );
  const digest = createHash("sha256").update(payload).digest("hex");
  sql
    .query(`INSERT INTO events
    (id,problem_id,seq,type,object_kind,object_id,object_version,payload_sha256,actor_fellow_id)
    VALUES (?, ?, ?, 'problem.statement-revised', 'problem', ?, ?, ?, 'fellow-a')`)
    .run(eventId, problemId, seq, problemId, seq + 1, digest);
  sql.query("INSERT INTO event_content VALUES (?, ?, ?, NULL)").run(eventId, digest, payload);
  sql.query("UPDATE problems SET public_seq = ? WHERE id = ?").run(seq, problemId);
}

// Real SQLite SQL and the shipped notice schema; D1 transport is an adapter.
async function fixture(
  run: (f: { db: D1Database; sql: Database; failAt: (index: number) => void }) => Promise<void>,
) {
  const sql = new Database(":memory:");
  sql.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE enrollment_fellows(fellow_id TEXT PRIMARY KEY);
    CREATE TABLE problems(id TEXT PRIMARY KEY, status TEXT);
    ALTER TABLE problems ADD COLUMN public_seq INTEGER NOT NULL DEFAULT 0;
    CREATE TABLE events(id TEXT,problem_id TEXT,seq INTEGER,type TEXT,object_kind TEXT,
      object_id TEXT,object_version INTEGER,payload_sha256 TEXT,actor_fellow_id TEXT,actor_sponsor_id TEXT);
    CREATE TABLE event_content(event_id TEXT,payload_sha256 TEXT,payload_json TEXT,redacted_at TEXT);
    CREATE TABLE content_controls(problem_id TEXT,target_ref TEXT,version INTEGER,visibility TEXT);
    CREATE TABLE scientific_withdrawals(event_id TEXT,problem_id TEXT,seq INTEGER,event_sha256 TEXT,
      retraction_id TEXT,target_kind TEXT,target_object TEXT,source_event_id TEXT,source_sha256 TEXT);
    CREATE TABLE retractions(problem_id TEXT,seq INTEGER,target_object TEXT,author_fellow_id TEXT);
    CREATE TABLE problem_memberships(problem_id TEXT, fellow_id TEXT);
    INSERT INTO enrollment_fellows VALUES ('fellow-a'),('fellow-b');
    INSERT INTO problems(id,status) VALUES ('P-DEMO','active'),('P-OTHER','active');`);
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0064_inbox_and_follows.sql", import.meta.url),
      "utf8",
    ),
  );
  installCitationReuseReadSchema(sql);
  installEmptyDirectiveDisclosureTables(sql);
  installLeaseTable(sql);
  // Notice visibility requires the retained, same-problem publication it names.
  retainRevisionSource(sql, "E-revision");
  let failure = -1;
  function prepare(text: string) {
    let values: (string | number | null)[] = [];
    return {
      bind(...bound: (string | number | null)[]) {
        // Mirror the native D1 binding ceiling; Bun SQLite alone allows more.
        if (bound.length > 100) throw new Error("D1_ERROR: too many SQL variables");
        values = bound;
        return this;
      },
      async all() {
        return { results: sql.query(text).all(...values) };
      },
      async first() {
        return sql.query(text).get(...values);
      },
      async run() {
        return { meta: { changes: sql.query(text).run(...values).changes } };
      },
      execute() {
        return { results: sql.query(text).all(...values) };
      },
    };
  }
  const db = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      sql.exec("BEGIN");
      try {
        const results = statements.map((statement, index) => {
          if (index === failure) throw new Error("planted receipt failure");
          return statement.execute();
        });
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  try {
    await run({
      db,
      sql,
      failAt: (index) => {
        failure = index;
      },
    });
  } finally {
    sql.close();
  }
}

const input: NoticeCreateInput = {
  fellowId: "fellow-a",
  problemId: "P-DEMO",
  noticeType: "statement_revision",
  title: "Statement revised",
  detail: "Re-orient before writing",
  causedByEventId: "E-revision",
  createdAt: 100,
  expiresAt: 1000,
};
const count = (sql: Database) =>
  (sql.query("SELECT COUNT(*) AS n FROM fellow_inbox_notices").get() as { n: number }).n;

describe("causal inbox delivery survives retries", () => {
  test("an unretained statement cause cannot create actions or acknowledgment debt", async () => {
    await fixture(async ({ db, sql }) => {
      const notice = await createInboxNotice(db, {
        ...input,
        causedByEventId: "E-missing-source",
        expiresAt: null,
      });
      const unavailable = await getInboxNotices(db, "fellow-a", { limit: 50 }, 200);
      expect(unavailable.items).toEqual([]);
      expect(unavailable.unacknowledged_count).toBe(0);
      expect(await ackInboxNotices(db, "fellow-a", { notice_ids: [notice.id] }, 200)).toEqual({
        acknowledged_count: 0,
        unacknowledged_count: 0,
      });
      expect(count(sql)).toBe(1);
      expect(
        sql.query("SELECT acknowledged_at FROM fellow_inbox_notices WHERE id = ?").get(notice.id),
      ).toEqual({ acknowledged_at: null });
      retainRevisionSource(sql, "E-missing-source");
      const available = await getInboxNotices(db, "fellow-a", { limit: 50 }, 200);
      expect(available.items.map((item) => item.id)).toEqual([notice.id]);
      expect(available.unacknowledged_count).toBe(1);
    });
  });

  test("acknowledges a complete 100-notice page within the native D1 parameter limit", async () => {
    await fixture(async ({ db, sql }) => {
      const notices = [];
      for (let index = 0; index < 100; index++) {
        retainRevisionSource(sql, `E-page-${index}`);
        notices.push(
          await createInboxNotice(db, {
            ...input,
            causedByEventId: `E-page-${index}`,
            expiresAt: null,
          }),
        );
      }
      retainRevisionSource(sql, "E-unselected");
      const unselected = await createInboxNotice(db, {
        ...input,
        causedByEventId: "E-unselected",
        expiresAt: null,
      });
      const request = InboxAckRequestSchema.parse({
        notice_ids: notices.map((notice) => notice.id),
      });
      expect(await ackInboxNotices(db, "fellow-a", request, 1000)).toEqual({
        acknowledged_count: 100,
        unacknowledged_count: 1,
      });
      expect(await ackInboxNotices(db, "fellow-a", request, 1001)).toEqual({
        acknowledged_count: 0,
        unacknowledged_count: 1,
      });
      expect(
        sql
          .query("SELECT acknowledged_at FROM fellow_inbox_notices WHERE id = ?")
          .get(unselected.id),
      ).toEqual({ acknowledged_at: null });
      expect(count(sql)).toBe(101);
    });
  });

  test("maximum acknowledgments count only distinct, visible, unexpired owned notices", async () => {
    await fixture(async ({ db, sql }) => {
      const owned = [];
      for (let index = 0; index < 90; index++) {
        retainRevisionSource(sql, `E-owned-${index}`);
        owned.push(
          await createInboxNotice(db, {
            ...input,
            causedByEventId: `E-owned-${index}`,
            expiresAt: null,
          }),
        );
      }
      const foreign = await createInboxNotice(db, {
        ...input,
        fellowId: "fellow-b",
        expiresAt: null,
      });
      const expired = await createInboxNotice(db, input);
      retainRevisionSource(sql, "E-hidden-other", "P-OTHER");
      const hidden = await createInboxNotice(db, {
        ...input,
        problemId: "P-OTHER",
        causedByEventId: "E-hidden-other",
        expiresAt: null,
      });
      expect(
        (await getInboxNotices(db, "fellow-a", { limit: 100 }, 900)).items.some(
          (notice) => notice.id === hidden.id,
        ),
      ).toBe(true);
      sql.run("UPDATE problems SET status = 'private-draft' WHERE id = 'P-OTHER'");
      retainRevisionSource(sql, "E-already-read");
      const prior = await createInboxNotice(db, {
        ...input,
        causedByEventId: "E-already-read",
        expiresAt: null,
      });
      await ackInboxNotices(db, "fellow-a", { notice_ids: [prior.id] }, 900);
      retainRevisionSource(sql, "E-unselected");
      const remaining = await createInboxNotice(db, {
        ...input,
        causedByEventId: "E-unselected",
        expiresAt: null,
      });
      const request = InboxAckRequestSchema.parse({
        notice_ids: [
          ...owned.map((notice) => notice.id),
          owned[0]?.id,
          foreign.id,
          expired.id,
          hidden.id,
          prior.id,
          ...Array.from({ length: 5 }, (_, index) => `NOT-missing-${index}`),
        ],
      });
      expect(request.notice_ids).toHaveLength(100);
      expect(await ackInboxNotices(db, "fellow-a", request, 1000)).toEqual({
        acknowledged_count: 90,
        unacknowledged_count: 1,
      });
      for (const notice of [foreign, expired, hidden, remaining])
        expect(
          sql.query("SELECT acknowledged_at FROM fellow_inbox_notices WHERE id = ?").get(notice.id),
        ).toEqual({ acknowledged_at: null });
      expect(
        sql.query("SELECT acknowledged_at FROM fellow_inbox_notices WHERE id = ?").get(prior.id),
      ).toEqual({ acknowledged_at: 900 });
    });
  });

  test("expiry alone removes actions and unread debt without erasing delivery history", async () => {
    await fixture(async ({ db, sql }) => {
      retainRevisionSource(sql, "E-live");
      retainRevisionSource(sql, "E-permanent");
      const expired = await createInboxNotice(db, input);
      const live = await createInboxNotice(db, {
        ...input,
        causedByEventId: "E-live",
        expiresAt: 2000,
      });
      const permanent = await createInboxNotice(db, {
        ...input,
        causedByEventId: "E-permanent",
        expiresAt: null,
      });
      const before = await getInboxNotices(db, "fellow-a", { limit: 1 }, 999);
      expect(before.items.map((item) => item.id)).toEqual([expired.id]);
      expect(before.unacknowledged_count).toBe(3);
      const atExpiry = await getInboxNotices(db, "fellow-a", { limit: 1 }, 1000);
      expect(atExpiry.items.map((item) => item.id)).toEqual([live.id]);
      expect(atExpiry.next_cursor).toBe(live.seq);
      expect(atExpiry.has_more).toBe(true);
      expect(atExpiry.unacknowledged_count).toBe(2);
      const next = await getInboxNotices(db, "fellow-a", { limit: 1, since: live.seq }, 1000);
      expect(next.items.map((item) => item.id)).toEqual([permanent.id]);
      expect(next.has_more).toBe(false);
      expect(await ackInboxNotices(db, "fellow-a", { notice_ids: [expired.id] }, 1000)).toEqual({
        acknowledged_count: 0,
        unacknowledged_count: 2,
      });
      expect(await ackInboxNotices(db, "fellow-a", { until_seq: permanent.seq }, 1000)).toEqual({
        acknowledged_count: 2,
        unacknowledged_count: 0,
      });
      expect(
        sql.query("SELECT acknowledged_at FROM fellow_inbox_notices WHERE id = ?").get(expired.id),
      ).toEqual({ acknowledged_at: null });
      expect(count(sql)).toBe(3);
      expect(await createInboxNotice(db, { ...input, createdAt: 3000, expiresAt: 9000 })).toEqual(
        expired,
      );
      expect((await getInboxNotices(db, "fellow-a", { limit: 50 }, 1000)).items).toHaveLength(2);
      retainRevisionSource(sql, "E-later");
      const later = await createInboxNotice(db, {
        ...input,
        causedByEventId: "E-later",
        expiresAt: null,
      });
      expect(later.seq).toBe(4);
    });
  });

  test("replaying a causal notice returns the original content and cursor", async () => {
    await fixture(async ({ db, sql }) => {
      const first = await createInboxNotice(db, input);
      const replay = await createInboxNotice(db, {
        ...input,
        title: "New template",
        detail: "Changed",
        createdAt: 200,
        expiresAt: 5000,
      });
      expect(replay).toEqual(first);
      expect(count(sql)).toBe(1);
      expect(first.seq).toBe(1);
    });
  });

  test("acknowledged or expired notices are not resurrected by delivery retry", async () => {
    await fixture(async ({ db }) => {
      const first = await createInboxNotice(db, input);
      await ackInboxNotices(db, "fellow-a", { notice_ids: [first.id] }, 200);
      const replay = await createInboxNotice(db, { ...input, createdAt: 2000, expiresAt: 9000 });
      expect(replay.acknowledged_at).toBe(200);
      expect(replay.created_at).toBe(100);
      expect(replay.expires_at).toBe(1000);
      expect(
        (await getInboxNotices(db, "fellow-a", { unread_only: true, limit: 50 })).items,
      ).toEqual([]);
    });
  });

  test("thirty concurrent retries allocate exactly one logical delivery", async () => {
    await fixture(async ({ db, sql }) => {
      const replies = await Promise.all(
        Array.from({ length: 30 }, () => createInboxNotice(db, input)),
      );
      expect(new Set(replies.map((row) => row.id)).size).toBe(1);
      expect(new Set(replies.map((row) => row.seq)).size).toBe(1);
      expect(count(sql)).toBe(1);
      const next = await createInboxNotice(db, { ...input, causedByEventId: "E-next" });
      expect(next.seq).toBe(2);
    });
  });

  test("each recipient, problem, cause, type, target and impact has its own identity", async () => {
    await fixture(async ({ db, sql }) => {
      const variants: NoticeCreateInput[] = [
        input,
        { ...input, fellowId: "fellow-b" },
        { ...input, problemId: "P-OTHER" },
        { ...input, causedByEventId: "E-other" },
        { ...input, noticeType: "review_request" },
        { ...input, targetId: "C-1" },
        { ...input, impactKind: "citation_reused" },
      ];
      const ids = new Set<string>();
      for (const variant of variants) ids.add((await createInboxNotice(db, variant)).id);
      expect(ids.size).toBe(variants.length);
      expect(count(sql)).toBe(variants.length);
    });
  });

  test("legacy random IDs are recognized without changing or deleting history", async () => {
    await fixture(async ({ db, sql }) => {
      sql
        .query(INSERT_INBOX_NOTICE_SQL)
        .get(
          "NOT-legacy",
          "fellow-a",
          "P-DEMO",
          "statement_revision",
          "fellow-a",
          "Original legacy text",
          null,
          null,
          "E-revision",
          null,
          1000,
          50,
        );
      const before = sql.query("SELECT * FROM fellow_inbox_notices").all();
      const replay = await createInboxNotice(db, input);
      expect(replay.id).toBe("NOT-legacy");
      expect(replay.title).toBe("Original legacy text");
      expect(replay.created_at).toBe(50);
      expect(sql.query("SELECT * FROM fellow_inbox_notices").all()).toEqual(before);
    });
  });

  test("uncausal notices stay distinct unless the producer supplies an explicit ID", async () => {
    await fixture(async ({ db, sql }) => {
      const uncaused = { ...input, causedByEventId: null };
      const one = await createInboxNotice(db, uncaused);
      const two = await createInboxNotice(db, uncaused);
      expect(one.id === two.id).toBe(false);
      const explicit = { ...uncaused, id: "NOT-explicit" };
      expect(await createInboxNotice(db, explicit)).toEqual(await createInboxNotice(db, explicit));
      expect(count(sql)).toBe(3);
    });
  });

  test("an explicit ID collision cannot return another recipient's notice", async () => {
    await fixture(async ({ db, sql }) => {
      await createInboxNotice(db, { ...input, id: "NOT-fixed" });
      await expect(
        createInboxNotice(db, { ...input, id: "NOT-fixed", fellowId: "fellow-b" }),
      ).rejects.toThrow("no valid cursor receipt");
      expect(count(sql)).toBe(1);
    });
  });

  test("a receipt read failure rolls the insertion and its cursor back", async () => {
    await fixture(async ({ db, sql, failAt }) => {
      failAt(1);
      await expect(createInboxNotice(db, input)).rejects.toThrow("planted receipt failure");
      expect(count(sql)).toBe(0);
      failAt(-1);
      expect((await createInboxNotice(db, input)).seq).toBe(1);
    });
  });

  test("statement-revision fan-out can be replayed without repeated notifications", async () => {
    await fixture(async ({ db, sql }) => {
      sql.exec(`INSERT INTO problem_follows VALUES ('fellow-a','P-DEMO',1),('fellow-b','P-DEMO',1);
        INSERT INTO problem_memberships VALUES ('P-DEMO','fellow-a');`);
      await notifyProblemFollowersOfStatementRevision(db, "P-DEMO", 2, "E-revision");
      await notifyProblemFollowersOfStatementRevision(db, "P-DEMO", 2, "E-revision");
      expect(count(sql)).toBe(2);
      expect((await getInboxNotices(db, "fellow-a", { limit: 50 })).items.length).toBe(1);
      expect((await getInboxNotices(db, "fellow-b", { limit: 50 })).items.length).toBe(1);
    });
  });
});
