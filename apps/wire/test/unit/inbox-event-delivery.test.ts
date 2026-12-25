import { Database } from "bun:sqlite";
import { describe, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { D1Database } from "@cloudflare/workers-types";
import {
  deliverInboxEvents,
  INBOX_DELIVERY_JOB_LIMIT,
  INBOX_DELIVERY_RECIPIENT_LIMIT,
} from "../../src/inbox/event-delivery.ts";
import { ledgerNoticeActions } from "../../src/inbox/ledger-notice-actions.ts";
import { ackInboxNotices, getInboxNotices } from "../../src/inbox/store.ts";
import { installEmptyDirectiveDisclosureTables } from "../support/directive-disclosure-read.ts";
import { installLeaseTable } from "../support/migrated-sqlite.ts";

const NOW = Date.parse("2026-09-17T12:00:00.000Z");
const iso = (offset = 0) => new Date(NOW + offset).toISOString();
const migration = (name: string) =>
  readFileSync(new URL(`../../../../db/migrations/${name}`, import.meta.url), "utf8");

// Real base ledger/inbox DDL and the new migration; minimal identity and
// publication fixture extensions. This adapter tests SQLite batch rollback,
// not the full migration chain or a deployed Cloudflare D1 binding.
function fixture(questionRequests = false) {
  const sql = new Database(":memory:");
  sql.exec(migration("0001_krater_v0.sql"));
  sql.exec(migration("0043_screening_publication_provenance.sql"));
  sql.exec(`ALTER TABLE problems ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
    ALTER TABLE problems ADD COLUMN unlisted INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE events ADD COLUMN actor_fellow_id TEXT;
    ALTER TABLE events ADD COLUMN actor_sponsor_id TEXT;
    ALTER TABLE events ADD COLUMN actor_session_id TEXT;
    ALTER TABLE events ADD COLUMN model_string_self_declared TEXT;
    ALTER TABLE events ADD COLUMN harness TEXT;
    ALTER TABLE event_content ADD COLUMN redacted_at TEXT;
    CREATE TABLE enrollment_fellows (fellow_id TEXT PRIMARY KEY);
    CREATE TABLE problem_memberships (problem_id TEXT, fellow_id TEXT, joined_at TEXT,
      PRIMARY KEY (problem_id, fellow_id));
    CREATE TABLE content_controls(problem_id TEXT,target_ref TEXT,version INTEGER,visibility TEXT);
    CREATE TABLE scientific_withdrawals(event_id TEXT,problem_id TEXT,seq INTEGER,event_sha256 TEXT,
      retraction_id TEXT,target_kind TEXT,target_object TEXT,source_event_id TEXT,source_sha256 TEXT);
    CREATE TABLE retractions(problem_id TEXT,seq INTEGER,target_object TEXT,author_fellow_id TEXT);
    CREATE TABLE claim_versions(problem_id TEXT,claim_id TEXT,version INTEGER,statement TEXT);
    CREATE TABLE reviews(problem_id TEXT,review_id TEXT,source_event_id TEXT,source_seq INTEGER);
    CREATE TABLE hypotheses(problem_id TEXT,hypothesis_id TEXT,source_event_id TEXT,
      source_seq INTEGER,author_fellow_id TEXT,status TEXT);
    CREATE TABLE evidence(problem_id TEXT,evidence_id TEXT,bears_on_kind TEXT,bears_on_id TEXT,
      bears_on_version INTEGER,source_event_id TEXT,source_seq INTEGER,author_fellow_id TEXT,
      body_md TEXT,computed_class TEXT);
    INSERT INTO problems (id, created_at, updated_at) VALUES
      ('P-DEMO', '${iso(-10000)}', '${iso(-10000)}'),
      ('P-OTHER', '${iso(-10000)}', '${iso(-10000)}');
    INSERT INTO enrollment_fellows VALUES ('fellow-a'), ('fellow-b'), ('fellow-c');`);
  sql.exec(migration("0064_inbox_and_follows.sql"));
  sql.exec(migration("0066_inbox_event_delivery.sql"));
  installEmptyDirectiveDisclosureTables(sql);
  installLeaseTable(sql);
  sql.exec(`CREATE TABLE dead_ends (problem_id TEXT, dead_end_id TEXT, seq INTEGER,
    author_fellow_id TEXT, superseded_by TEXT, PRIMARY KEY (problem_id, dead_end_id));
    CREATE TABLE citations (
      citation_id TEXT NOT NULL,
      problem_id TEXT NOT NULL REFERENCES problems(id),
      version INTEGER NOT NULL DEFAULT 1,
      seq INTEGER,
      title TEXT NOT NULL,
      authors_json TEXT NOT NULL DEFAULT '[]',
      year INTEGER,
      locator_kind TEXT NOT NULL,
      locator TEXT,
      canonical_locator TEXT,
      excerpt TEXT,
      retrieved_at TEXT,
      source_provenance TEXT NOT NULL DEFAULT 'retrieved',
      unanchored INTEGER NOT NULL DEFAULT 0,
      norm_hash TEXT NOT NULL DEFAULT '',
      author_fellow_id TEXT NOT NULL,
      declared_model TEXT,
      sponsor_id TEXT,
      session_id TEXT,
      harness TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT,
      PRIMARY KEY (problem_id, citation_id)
    );`);
  sql.exec(migration("0055_dead_end_retry_triggers.sql"));
  sql.exec(migration("0067_dead_end_retry_notices.sql"));
  sql.exec(migration("0068_claim_evidence_inbox.sql"));
  sql.exec(migration("0082_citation_reused_impact_echo.sql"));
  sql.exec(migration("0104_hypothesis_evidence_inbox.sql"));
  sql.exec(migration("0147_question_answer_inbox.sql"));
  if (questionRequests) sql.exec(migration("0149_question_request_inbox.sql"));
  sql.exec(migration("0153_citation_reuse_source_pins.sql"));
  let beforeBatch: (() => void) | undefined;
  let beforeDelivery: (() => void) | undefined;
  let failAt = -1;
  const bindingStats = {
    maxBytes: 0,
    maxParameters: 0,
    maxDeliveryStatements: 0,
    witnessPages: [] as { bytes: number; count: number }[],
  };
  function prepare(text: string) {
    let values: (string | number | null)[] = [];
    const execute = () => ({
      success: true,
      results: sql.query(text).all(...values),
      meta: { changes: (sql.query("SELECT changes() AS n").get() as { n: number }).n },
    });
    return {
      text,
      bind(...bound: (string | number | null)[]) {
        bindingStats.maxParameters = Math.max(bindingStats.maxParameters, bound.length);
        if (bound.length > 100) throw new Error("D1_TOO_MANY_BOUND_PARAMETERS");
        for (const value of bound) {
          if (typeof value !== "string") continue;
          const bytes = new TextEncoder().encode(value).byteLength;
          bindingStats.maxBytes = Math.max(bindingStats.maxBytes, bytes);
          if (bytes > 2 * 1024 * 1024) throw new Error("D1_BOUND_VALUE_TOO_LARGE");
        }
        if (text.includes("SET claim_token = ?")) {
          const witnesses = bound.at(-1);
          if (typeof witnesses === "string")
            bindingStats.witnessPages.push({
              bytes: new TextEncoder().encode(witnesses).byteLength,
              count: JSON.parse(witnesses).length,
            });
        }
        values = bound;
        return this;
      },
      async all() {
        return execute();
      },
      async run() {
        return execute();
      },
      async first() {
        return execute().results[0] ?? null;
      },
      execute,
    };
  }
  const db = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      if (statements[0]?.text.includes("SET claim_token = ?")) {
        bindingStats.maxDeliveryStatements = Math.max(
          bindingStats.maxDeliveryStatements,
          statements.length,
        );
        const hook = beforeDelivery;
        beforeDelivery = undefined;
        hook?.();
      }
      const hook = beforeBatch;
      beforeBatch = undefined;
      hook?.();
      sql.exec("BEGIN");
      try {
        const result = statements.map((statement, index) => {
          if (index === failAt) {
            failAt = -1;
            throw new Error("planted failure");
          }
          return statement.execute();
        });
        sql.exec("COMMIT");
        return result;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  function append(
    id: string,
    type: string,
    object: string,
    payload: unknown = {},
    actor = "fellow-b",
    problem = "P-DEMO",
    version = 1,
  ) {
    const body = typeof payload === "string" ? payload : JSON.stringify(payload);
    const digest = createHash("sha256").update(body).digest("hex");
    const seq = (
      sql
        .query("SELECT COALESCE(MAX(seq), 0) + 1 AS n FROM events WHERE problem_id = ?")
        .get(problem) as { n: number }
    ).n;
    const kind =
      type === "problem.statement-revised"
        ? "problem"
        : type === "review.created"
          ? "review"
          : type === "dead_end.recorded"
            ? "dead_end"
            : type === "evidence.created"
              ? "evidence"
              : type.startsWith("question.")
                ? "question"
                : type === "hypothesis.created"
                  ? "hypothesis"
                  : type === "gap.filed"
                    ? "gap"
                    : type === "object.retracted"
                      ? "retraction"
                      : "claim";
    sql
      .query(`INSERT INTO events
      (id, problem_id, seq, type, object_kind, object_id, object_version,
       payload_sha256, created_at, actor_fellow_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, problem, seq, type, kind, object, version, digest, iso(-1000), actor);
    sql
      .query("INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)")
      .run(id, digest, body);
    sql.query("UPDATE problems SET public_seq = ? WHERE id = ?").run(seq, problem);
  }
  const review = (id = "E-review", problem = "P-DEMO") =>
    append(
      id,
      "review.created",
      `R-${id}`,
      {
        target_claim_id: "C-1",
        target_version: 1,
        body_md: "PRIVATE-CONTENT-SENTINEL not copied into notices",
      },
      "fellow-b",
      problem,
    );
  const evidence = (id = "E-evidence", extra = {}, actor = "fellow-b", problem = "P-DEMO") =>
    append(
      id,
      "evidence.created",
      `E-object-${id}`,
      {
        bears_on_kind: "claim",
        bears_on_id: "C-1",
        bears_on_version: 1,
        direction: "refutes",
        body_md: "EVIDENCE-BODY-SENTINEL",
        ...extra,
      },
      actor,
      problem,
    );
  const statement = (id = "E-statement") => append(id, "problem.statement-revised", "P-DEMO");
  const follow = (fellow: string, offset = -5000, problem = "P-DEMO") =>
    sql.query("INSERT INTO problem_follows VALUES (?, ?, ?)").run(fellow, problem, NOW + offset);
  const notices = () =>
    sql.query("SELECT * FROM fellow_inbox_notices ORDER BY fellow_id, seq").all() as {
      id: string;
      fellow_id: string;
      seq: number;
      notice_type: string;
      target_id: string | null;
      acknowledged_at: number | null;
      title: string;
      detail: string;
      created_at: number;
      impact_kind: string | null;
      caused_by_event_id: string | null;
    }[];
  const jobs = () =>
    sql.query("SELECT * FROM inbox_event_deliveries ORDER BY id").all() as {
      id: number;
      state: string;
      after_fellow_id: string;
      claim_token: string | null;
      failure_code: string | null;
    }[];
  append("E-author", "claim.created", "C-1", {}, "fellow-a");
  function deadEnd(id = "DE-ONE", author = "fellow-a", kind = "statement-revised") {
    append(
      `source-${id}`,
      "dead_end.recorded",
      id,
      {
        retry_when: { kind },
        approach: "PRIVATE-APPROACH-SENTINEL",
        why_it_fails: "PRIVATE-FAILURE-SENTINEL",
      },
      author,
    );
    sql
      .query(`INSERT INTO dead_ends SELECT problem_id, object_id, seq,
      actor_fellow_id, NULL FROM events WHERE id = ?`)
      .run(`source-${id}`);
  }
  const fire = (id = "DE-ONE", event = "E-statement", kind = "statement-revised") =>
    sql
      .query(`INSERT INTO dead_end_fired_triggers VALUES ('P-DEMO', ?, ?, ?, 'PRIVATE-REASON-SENTINEL', ?)
      ON CONFLICT (problem_id, dead_end_id) DO NOTHING`)
      .run(id, kind, event, iso(-1000));
  return {
    sql,
    db,
    append,
    review,
    statement,
    follow,
    notices,
    jobs,
    deadEnd,
    fire,
    evidence,
    bindingStats,
    before: (hook: () => void) => {
      beforeBatch = hook;
    },
    beforeDelivery: (hook: () => void) => {
      beforeDelivery = hook;
    },
    fail: (index: number) => {
      failAt = index;
    },
  };
}
async function withFixture(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const f = fixture();
  try {
    await run(f);
  } finally {
    f.sql.close();
  }
}

async function withQuestionFixture(run: (f: ReturnType<typeof fixture>) => Promise<void>) {
  const f = fixture(true);
  try {
    await run(f);
  } finally {
    f.sql.close();
  }
}

function askQuestion(
  f: ReturnType<typeof fixture>,
  refs: readonly string[] = ["C-1@1"],
  blocking: string | null = null,
  question = "Q-REQUEST",
  author = "fellow-b",
) {
  f.append(
    `E-${question}`,
    "question.asked",
    question,
    {
      question_id: question,
      problem_id: "P-DEMO",
      target_refs: refs,
      blocking,
      body_md: "QUESTION-REQUEST-SENTINEL: which assumptions establish this intermediate step?",
    },
    author,
  );
}

describe("durable questions directed at published work", () => {
  test("notifies distinct target authors and blocking-only authors with one safe question link", async () =>
    withQuestionFixture(async (f) => {
      f.append("E-route", "hypothesis.created", "H-ONE", {}, "fellow-c");
      f.append("E-gap", "gap.filed", "G-1", {}, "fellow-a");
      f.append("E-own", "claim.created", "C-2", {}, "fellow-b");
      f.append("E-foreign", "claim.created", "C-9", {}, "fellow-c", "P-OTHER");
      askQuestion(f, ["C-1@1", "C-1", "C-1@1", "G-1", "C-2", "C-9", "C-1@1\n"], "H-ONE");
      const delivered = await deliverInboxEvents(f.db, { now: NOW });
      expect(delivered.failed).toBe(0);
      expect(delivered.completed).toBe(1);
      expect(delivered.notices).toBe(2);
      expect(f.notices().map((notice) => notice.fellow_id)).toEqual(["fellow-a", "fellow-c"]);
      expect(JSON.stringify(f.notices())).not.toContain("SENTINEL");
      for (const author of ["fellow-a", "fellow-c"]) {
        const inbox = await getInboxNotices(f.db, author, { limit: 50 }, NOW);
        expect(inbox.items).toHaveLength(1);
        expect(inbox.items[0]?.target_id).toBe("Q-REQUEST");
        expect(inbox.items[0]?.caused_by_event_id).toBe("E-Q-REQUEST");
        expect(inbox.items[0]?.next_actions?.map((action) => action.url)).toEqual([
          "/p/P-DEMO/questions.json?target=Q-REQUEST",
        ]);
      }
      expect((await getInboxNotices(f.db, "fellow-b", { limit: 50 }, NOW)).items).toEqual([]);
    }));

  test("a question with blank references, asked before they were refused, still reaches the author", async () =>
    withQuestionFixture(async (f) => {
      askQuestion(f, ["C-1@1", "  "], "\t");
      expect((await deliverInboxEvents(f.db, { now: NOW })).failed).toBe(0);
      expect(f.notices().map((notice) => notice.fellow_id)).toEqual(["fellow-a"]);
      const inbox = await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW);
      expect(inbox.items.map((item) => item.target_id)).toEqual(["Q-REQUEST"]);
    }));

  test("does not route to self, unknown references, foreign objects or future versions", async () =>
    withQuestionFixture(async (f) => {
      f.append("E-foreign", "claim.created", "C-9", {}, "fellow-c", "P-OTHER");
      askQuestion(
        f,
        ["C-1", "C-1@2", "C-9", "G-999", "https://example.invalid/"],
        null,
        "Q-NONE",
        "fellow-a",
      );
      const delivered = await deliverInboxEvents(f.db, { now: NOW });
      expect(delivered.failed).toBe(0);
      expect(delivered.notices).toBe(0);
      expect(f.jobs()[0]?.state).toBe("suppressed");
    }));

  test("keeps an unpinned question on the publication current when it was asked", async () =>
    withQuestionFixture(async (f) => {
      f.append(
        "E-version-2",
        "claim.revised",
        "C-1",
        { statement: "Second formulation" },
        "fellow-a",
        "P-DEMO",
        2,
      );
      askQuestion(f, ["C-1"]);
      f.append(
        "E-version-3",
        "claim.revised",
        "C-1",
        { statement: "Third formulation" },
        "fellow-a",
        "P-DEMO",
        3,
      );
      expect((await deliverInboxEvents(f.db, { now: NOW })).notices).toBe(1);
      f.sql.exec("INSERT INTO content_controls VALUES ('P-DEMO','C-1',2,'hidden')");
      expect((await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW)).items).toEqual([]);
      f.sql.exec("UPDATE content_controls SET visibility='visible'");
      expect((await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW)).items).toHaveLength(1);
    }));

  test("uses the exact old pin without substituting a later visible claim version", async () =>
    withQuestionFixture(async (f) => {
      f.append(
        "E-version-2",
        "claim.revised",
        "C-1",
        { statement: "Second formulation" },
        "fellow-a",
        "P-DEMO",
        2,
      );
      askQuestion(f, ["C-1@1"]);
      expect((await deliverInboxEvents(f.db, { now: NOW })).notices).toBe(1);
      f.sql.exec(
        "UPDATE event_content SET redacted_at='2026-09-17T12:00:00.000Z' WHERE event_id='E-author'",
      );
      expect((await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW)).items).toEqual([]);
    }));

  test("rolls delivery intent back with the question event", async () =>
    withQuestionFixture(async (f) => {
      f.sql.exec("BEGIN");
      askQuestion(f);
      expect(f.jobs()).toHaveLength(1);
      f.sql.exec("ROLLBACK");
      expect(f.jobs()).toEqual([]);
    }));

  test("recovers a failed transaction and deduplicates replay without resetting acknowledgment", async () =>
    withQuestionFixture(async (f) => {
      askQuestion(f);
      f.fail(1);
      expect((await deliverInboxEvents(f.db, { now: NOW })).failed).toBe(1);
      expect(f.notices()).toEqual([]);
      expect(f.jobs()[0]?.state).toBe("pending");
      expect((await deliverInboxEvents(f.db, { now: NOW + 1 })).notices).toBe(1);
      const notice = f.notices()[0];
      if (!notice) throw new Error("expected a delivered question notice");
      const id = notice.id;
      await ackInboxNotices(f.db, "fellow-a", { notice_ids: [id] }, NOW + 2);
      f.sql.exec("UPDATE inbox_event_deliveries SET state='pending',after_fellow_id=''");
      expect((await deliverInboxEvents(f.db, { now: NOW + 3 })).notices).toBe(0);
      expect(f.notices()).toHaveLength(1);
      expect(f.notices()[0]?.acknowledged_at).toBe(NOW + 2);
    }));

  test("pages a question's authors durably without losing or duplicating recipients", async () =>
    withQuestionFixture(async (f) => {
      const references: string[] = [];
      for (let index = 0; index < 33; index++) {
        const fellow = `fellow-target-${String(index).padStart(2, "0")}`;
        const claim = `C-${index + 2}`;
        f.sql.query("INSERT INTO enrollment_fellows VALUES (?)").run(fellow);
        f.append(`E-owner-${index}`, "claim.created", claim, {}, fellow);
        references.push(`${claim}@1`);
      }
      askQuestion(f, references.slice(0, 32), references[32] ?? null);
      expect((await deliverInboxEvents(f.db, { now: NOW })).notices).toBe(
        INBOX_DELIVERY_RECIPIENT_LIMIT,
      );
      expect(f.jobs()[0]?.state).toBe("pending");
      expect((await deliverInboxEvents(f.db, { now: NOW + 1 })).notices).toBe(
        33 - INBOX_DELIVERY_RECIPIENT_LIMIT,
      );
      expect(f.jobs()[0]?.state).toBe("delivered");
      expect(f.notices()).toHaveLength(33);
      expect(new Set(f.notices().map((notice) => notice.fellow_id)).size).toBe(33);
      expect(f.bindingStats.maxParameters).toBeLessThanOrEqual(100);
      expect(f.bindingStats.maxDeliveryStatements).toBe(INBOX_DELIVERY_RECIPIENT_LIMIT + 2);
      expect((await deliverInboxEvents(f.db, { now: NOW + 2 })).notices).toBe(0);
    }));

  test("pages large verified targets by bound bytes while advancing every author exactly once", async () =>
    withQuestionFixture(async (f) => {
      const authors: string[] = [];
      const references: string[] = [];
      for (let index = 0; index < 3; index++) {
        const fellow = `fellow-byte-${index}`;
        const claim = `C-${index + 2}`;
        authors.push(fellow);
        references.push(`${claim}@1`);
        f.sql.query("INSERT INTO enrollment_fellows VALUES (?)").run(fellow);
        // A valid source just below the 512 KiB cap. Escaping its backslashes
        // in the witness envelope makes two sources exceed one delivery page.
        f.append(
          `E-large-target-${index}`,
          "claim.created",
          claim,
          {
            statement: "\\".repeat(260_000),
          },
          fellow,
        );
      }
      askQuestion(f, references);
      for (let index = 0; index < authors.length; index++) {
        const delivered = await deliverInboxEvents(f.db, { now: NOW + index });
        expect(delivered.failed).toBe(0);
        expect(delivered.notices).toBe(1);
        expect(f.jobs()[0]?.after_fellow_id).toBe(authors[index]);
        expect(f.jobs()[0]?.state).toBe(index === authors.length - 1 ? "delivered" : "pending");
      }
      expect(f.notices().map((notice) => notice.fellow_id)).toEqual(authors);
      expect(f.bindingStats.witnessPages.map((page) => page.count)).toEqual([1, 1, 1]);
      expect(f.bindingStats.maxBytes).toBeGreaterThan(512 * 1024);
      expect(f.bindingStats.maxBytes).toBeLessThanOrEqual(1536 * 1024);
      expect((await deliverInboxEvents(f.db, { now: NOW + 4 })).notices).toBe(0);
    }));

  test.each([
    "question-hidden",
    "target-hidden",
    "question-redacted",
    "target-redacted",
    "target-withdrawn",
    "question-withdrawn",
    "answered",
  ])("removes %s requests from delivery and inbox reads/counts/acknowledgment", async (change) =>
    withQuestionFixture(async (f) => {
      askQuestion(f);
      expect((await deliverInboxEvents(f.db, { now: NOW })).notices).toBe(1);
      const notice = f.notices()[0];
      if (!notice) throw new Error("expected a delivered question notice");
      const id = notice.id;
      if (change === "question-hidden" || change === "target-hidden")
        f.sql
          .query("INSERT INTO content_controls VALUES ('P-DEMO',?,1,'hidden')")
          .run(change === "question-hidden" ? "Q-REQUEST" : "C-1");
      else if (change === "question-redacted" || change === "target-redacted")
        f.sql
          .query("UPDATE event_content SET redacted_at=? WHERE event_id=?")
          .run(iso(), change === "question-redacted" ? "E-Q-REQUEST" : "E-author");
      else if (change === "target-withdrawn") {
        f.append(
          "E-target-retirement",
          "object.retracted",
          "RT-ONE",
          {
            target_object: "C-1@1",
          },
          "fellow-a",
        );
        f.sql.exec(
          "INSERT INTO retractions SELECT 'P-DEMO',public_seq,'C-1@1','fellow-a' FROM problems WHERE id='P-DEMO'",
        );
      } else
        f.append(
          "E-question-terminal",
          change === "answered" ? "question.answered" : "question.withdrawn",
          "Q-REQUEST",
          { question_id: "Q-REQUEST", resolved_by_object: "C-1@1" },
          "fellow-b",
        );
      const hidden = await getInboxNotices(f.db, "fellow-a", { limit: 1 }, NOW + 1);
      expect(hidden.items).toEqual([]);
      expect(hidden.unacknowledged_count).toBe(0);
      expect(hidden.has_more).toBe(false);
      expect(
        (await ackInboxNotices(f.db, "fellow-a", { notice_ids: [id] }, NOW + 1)).acknowledged_count,
      ).toBe(0);
      f.sql.exec(
        "UPDATE inbox_event_deliveries SET state='pending',after_fellow_id='' WHERE event_id='E-Q-REQUEST'",
      );
      const replay = await deliverInboxEvents(f.db, { now: NOW + 2 });
      expect(replay.failed).toBe(0);
      expect(f.jobs()[0]?.state).toBe("suppressed");
      expect(f.notices().filter((notice) => notice.id === id)[0]?.acknowledged_at).toBeNull();
    }),
  );

  test("rechecks verified target bytes and current controls in the delivery transaction", async () =>
    withQuestionFixture(async (f) => {
      askQuestion(f);
      f.beforeDelivery(() =>
        f.sql.exec("INSERT INTO content_controls VALUES ('P-DEMO','C-1',1,'hidden')"),
      );
      expect((await deliverInboxEvents(f.db, { now: NOW })).notices).toBe(0);
      expect(f.jobs()[0]?.state).toBe("pending");
      f.sql.exec("UPDATE content_controls SET visibility='visible'");
      f.beforeDelivery(() =>
        f.sql.exec("UPDATE event_content SET payload_json='{} ' WHERE event_id='E-author'"),
      );
      expect((await deliverInboxEvents(f.db, { now: NOW + 1 })).notices).toBe(0);
      expect(f.notices()).toEqual([]);
    }));

  test("an unchecked alternate reference cannot replace the selected target after a visibility race", async () =>
    withQuestionFixture(async (f) => {
      f.append("E-unverified-alternate", "claim.created", "C-2", {}, "fellow-a");
      f.sql.exec(
        "UPDATE event_content SET payload_json='{} ' WHERE event_id='E-unverified-alternate'",
      );
      askQuestion(f, ["C-1@1", "C-2@1"]);
      f.beforeDelivery(() =>
        f.sql.exec("INSERT INTO content_controls VALUES ('P-DEMO','C-1',1,'hidden')"),
      );
      const raced = await deliverInboxEvents(f.db, { now: NOW });
      expect(raced.failed).toBe(0);
      expect(raced.notices).toBe(0);
      expect(f.notices()).toEqual([]);
      expect(f.jobs()[0]?.state).toBe("pending");
      expect(f.jobs()[0]?.after_fellow_id).toBe("");
      f.sql.exec("UPDATE content_controls SET visibility='visible'");
      expect((await deliverInboxEvents(f.db, { now: NOW + 1 })).notices).toBe(1);
      expect(f.notices().map((notice) => notice.fellow_id)).toEqual(["fellow-a"]);
    }));

  test("retained question notices must match their source problem", async () =>
    withQuestionFixture(async (f) => {
      askQuestion(f);
      expect((await deliverInboxEvents(f.db, { now: NOW })).notices).toBe(1);
      f.sql.exec("UPDATE fellow_inbox_notices SET problem_id='P-OTHER'");
      const read = await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW + 1);
      expect(read.items).toEqual([]);
      expect(read.unacknowledged_count).toBe(0);
      expect(
        (await ackInboxNotices(f.db, "fellow-a", { until_seq: 100 }, NOW + 1)).acknowledged_count,
      ).toBe(0);
    }));
});

function questionAnswer(
  f: ReturnType<typeof fixture>,
  actor = "fellow-b",
  kind = "claim",
  asked: { target_refs: string[]; blocking: string | null } = {
    target_refs: ["C-2"],
    blocking: null,
  },
) {
  f.append("E-answer-claim", "claim.created", "C-2", {
    claim_id: "C-2",
    statement: "The answer's immutable claim statement.",
  });
  f.sql
    .query("INSERT INTO claim_versions VALUES ('P-DEMO', 'C-2', 1, ?)")
    .run("The answer's immutable claim statement.");
  let reference = "C-2@1";
  let publication = "E-answer-claim";
  if (kind === "evidence" || kind === "review") {
    reference = kind === "evidence" ? "E-ABC" : "R-ABC";
    publication = "E-answer-publication";
    f.append(
      publication,
      `${kind}.created`,
      reference,
      kind === "evidence"
        ? {
            bears_on_kind: "claim",
            bears_on_id: "C-2",
            bears_on_version: 1,
            direction: "informs",
            body_md: "ANSWER-EVIDENCE-SENTINEL",
            kind: "argument",
          }
        : {
            target_claim_id: "C-2",
            target_version: 1,
            body_md: "ANSWER-REVIEW-SENTINEL",
          },
    );
    if (kind === "evidence")
      f.sql
        .query(`INSERT INTO evidence
      (problem_id,evidence_id,source_event_id,source_seq) SELECT problem_id,object_id,id,seq
      FROM events WHERE id = ?`)
        .run(publication);
    else
      f.sql
        .query(`INSERT INTO reviews SELECT problem_id,object_id,id,seq
      FROM events WHERE id = ?`)
        .run(publication);
  }
  f.append(
    "E-question",
    "question.asked",
    "Q-ANSWER",
    {
      question_id: "Q-ANSWER",
      problem_id: "P-DEMO",
      ...asked,
      body_md: "QUESTION-BODY-SENTINEL: where is the complete supporting argument?",
    },
    "fellow-a",
  );
  f.append(
    "E-answer",
    "question.answered",
    "Q-ANSWER",
    {
      question_id: "Q-ANSWER",
      resolved_by_object: reference,
    },
    actor,
  );
  return { reference, publication };
}

describe("durable private question-answer notices", () => {
  test.each(["claim", "evidence", "review"])(
    "routes another Fellow's %s answer to the original author with exact read links",
    async (kind) =>
      withFixture(async (f) => {
        const { reference } = questionAnswer(f, "fellow-b", kind);
        const result = await deliverInboxEvents(f.db, { now: NOW });
        expect(result.failed).toBe(0);
        const notice = f.notices().filter((item) => item.target_id === "Q-ANSWER");
        expect(notice).toHaveLength(1);
        expect(notice[0]?.fellow_id).toBe("fellow-a");
        expect(notice[0]?.caused_by_event_id).toBe("E-answer");
        expect(notice[0]?.notice_type).toBe("object_critique");
        expect(JSON.stringify(notice)).not.toContain("SENTINEL");
        const inbox = await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW);
        expect(inbox.items[0]?.next_actions?.map((action) => action.url)).toEqual([
          "/p/P-DEMO/questions.json?target=Q-ANSWER",
          `/p/P-DEMO/${kind === "claim" ? "claims" : kind === "evidence" ? "evidence" : "reviews"}/${reference}.json`,
        ]);
        expect((await getInboxNotices(f.db, "fellow-b", { limit: 50 }, NOW)).items).toEqual([]);
        const id = notice[0]?.id;
        expect(typeof id).toBe("string");
        await ackInboxNotices(f.db, "fellow-a", { notice_ids: [id!] }, NOW);
        // A replay or recovered stale queue cursor cannot duplicate an existing
        // causal notice or turn an acknowledged answer into unread work again.
        f.sql.exec("UPDATE inbox_event_deliveries SET state='pending',after_fellow_id='' ");
        expect((await deliverInboxEvents(f.db, { now: NOW + 1 })).notices).toBe(0);
        const again = await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW + 1);
        expect(again.items.map((item) => item.id)).toEqual([id!]);
        expect(again.items[0]?.acknowledged_at).not.toBeNull();
      }),
  );

  test("an answer to a question with blank references, asked before they were refused, still arrives", async () =>
    withFixture(async (f) => {
      questionAnswer(f, "fellow-b", "claim", { target_refs: ["C-2", "  "], blocking: "\t" });
      expect((await deliverInboxEvents(f.db, { now: NOW })).failed).toBe(0);
      expect(f.notices().filter((item) => item.target_id === "Q-ANSWER")).toHaveLength(1);
      const inbox = await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW);
      expect(inbox.items[0]?.target_id).toBe("Q-ANSWER");
    }));

  test("self-answers consume their durable job without notifying anyone", async () =>
    withFixture(async (f) => {
      questionAnswer(f, "fellow-a");
      const result = await deliverInboxEvents(f.db, { now: NOW });
      expect(result.completed).toBe(1);
      expect(result.notices).toBe(0);
      expect(f.notices()).toEqual([]);
    }));

  test("answer rollback rolls back its durable delivery intent", async () =>
    withFixture(async (f) => {
      f.sql.exec("BEGIN");
      questionAnswer(f);
      expect(f.jobs()).toHaveLength(1);
      f.sql.exec("ROLLBACK");
      expect(f.jobs()).toEqual([]);
      expect(f.sql.query("SELECT id FROM events WHERE id='E-answer'").all()).toEqual([]);
    }));

  test.each([
    "question-hidden",
    "answer-redacted",
    "question-redacted",
    "reference-hidden",
    "reference-redacted",
    "reference-withdrawn",
    "question-withdrawn",
    "private",
  ])("suppresses an unavailable %s source before delivery", async (change) =>
    withFixture(async (f) => {
      questionAnswer(f);
      if (change === "private") f.sql.exec("UPDATE problems SET status='private-draft'");
      else if (change === "question-withdrawn")
        f.append(
          "E-withdrawn",
          "question.withdrawn",
          "Q-ANSWER",
          {
            question_id: "Q-ANSWER",
            reason: "The original author withdrew the question.",
          },
          "fellow-a",
        );
      else if (change === "reference-withdrawn")
        f.sql.exec(`INSERT INTO retractions
        SELECT 'P-DEMO',public_seq,'C-2@1','fellow-b' FROM problems WHERE id='P-DEMO'`);
      else if (change.endsWith("hidden"))
        f.sql
          .query("INSERT INTO content_controls VALUES ('P-DEMO', ?, 1, 'hidden')")
          .run(change === "question-hidden" ? "Q-ANSWER" : "C-2");
      else
        f.sql
          .query("UPDATE event_content SET redacted_at=? WHERE event_id=?")
          .run(
            iso(),
            change === "answer-redacted"
              ? "E-answer"
              : change === "question-redacted"
                ? "E-question"
                : "E-answer-claim",
          );
      const result = await deliverInboxEvents(f.db, { now: NOW });
      expect(result.suppressed).toBe(1);
      expect(result.notices).toBe(0);
      expect(f.notices()).toEqual([]);
    }),
  );

  test.each(["E-question", "E-answer-claim"])(
    "does not deliver when verified %s bytes change before the atomic batch",
    async (source) =>
      withFixture(async (f) => {
        questionAnswer(f);
        f.beforeDelivery(() =>
          f.sql
            .query(
              "UPDATE event_content SET payload_json = json_set(payload_json, '$.body_md', 'changed bytes') WHERE event_id = ?",
            )
            .run(source),
        );
        expect((await deliverInboxEvents(f.db, { now: NOW })).notices).toBe(0);
        expect(f.jobs()[0]?.state).toBe("pending");
        expect(f.notices()).toEqual([]);
        expect((await deliverInboxEvents(f.db, { now: NOW + 1 })).quarantined).toBe(1);
      }),
  );

  test("rechecks current controls during delivery and hides delivered notices before count/ack", async () =>
    withFixture(async (f) => {
      questionAnswer(f);
      f.beforeDelivery(() =>
        f.sql.exec("INSERT INTO content_controls VALUES ('P-DEMO','C-2',1,'hidden')"),
      );
      expect((await deliverInboxEvents(f.db, { now: NOW })).notices).toBe(0);
      expect(f.jobs()[0]?.state).toBe("pending");
      f.sql.exec("UPDATE content_controls SET visibility='visible'");
      expect((await deliverInboxEvents(f.db, { now: NOW + 1 })).notices).toBe(1);
      const id = f.notices()[0]!.id;
      f.sql.exec("UPDATE content_controls SET visibility='hidden'");
      const hidden = await getInboxNotices(f.db, "fellow-a", { limit: 1 }, NOW + 2);
      expect(hidden.items).toEqual([]);
      expect(hidden.has_more).toBe(false);
      expect(hidden.unacknowledged_count).toBe(0);
      expect(
        (await ackInboxNotices(f.db, "fellow-a", { notice_ids: [id] }, NOW + 2)).acknowledged_count,
      ).toBe(0);
      f.sql.exec("UPDATE content_controls SET visibility='visible'");
      expect((await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW + 3)).items[0]?.id).toBe(
        id,
      );
      expect(f.notices()[0]?.acknowledged_at).toBeNull();
    }));

  test("read actions refuse injected and noncanonical answer locators", () => {
    for (const reference of [
      "https://evil.test",
      "C-2",
      "C-2@0",
      "C-2@1\n",
      "E-ABC/../../secret",
      "R-ABC?secret=1",
    ])
      expect(
        ledgerNoticeActions("object_critique", "P-DEMO", "Q-ANSWER", null, null, null, reference),
      ).toHaveLength(1);
    for (const target of ["Q-ANSWER\n", "Q-ANSWER\r", "Q--ANSWER", "Q-ANSWER/elsewhere"])
      expect(
        ledgerNoticeActions("object_critique", "P-DEMO", target, null, null, null, "C-2@1"),
      ).toEqual([]);
  });
});
const drain = (f: ReturnType<typeof fixture>, offset = 0) =>
  deliverInboxEvents(f.db, { now: NOW + offset });

/** Every log line that a run writes. No notice title or detail and no event body is in them. */
async function logged(f: ReturnType<typeof fixture>, run: () => Promise<unknown>) {
  const written = spyOn(console, "info").mockImplementation(() => {});
  try {
    await run();
    const text = written.mock.calls.map((line) => line.map(String).join(" "));
    for (const line of text) {
      expect(line).not.toMatch(/SENTINEL|PRIVATE-TEXT/);
      for (const notice of f.notices())
        for (const words of [notice.title, notice.detail])
          if (words) expect(line).not.toContain(String(words));
    }
    return text.map((line) => JSON.parse(line) as Record<string, unknown>);
  } finally {
    written.mockRestore();
  }
}

function hypothesis(
  f: ReturnType<typeof fixture>,
  id = "H-1",
  actor = "fellow-a",
  problem = "P-DEMO",
) {
  const eventId = `hypothesis-${problem}-${id}`;
  f.append(
    eventId,
    "hypothesis.created",
    id,
    {
      route: "A finite attack route",
      mechanism: "Check a bounded family",
      falsifier: "A witnessed exception",
      expected_evidence: null,
      discriminating_predictions: [],
      origin: "proposed",
      body_md: "HYPOTHESIS-PRIVATE-TEXT",
    },
    actor,
    problem,
  );
  f.sql
    .query(`INSERT INTO hypotheses SELECT problem_id,object_id,id,seq,actor_fellow_id,'open'
    FROM events WHERE id = ?`)
    .run(eventId);
  return eventId;
}

function hypothesisEvidence(
  f: ReturnType<typeof fixture>,
  id = "E-1",
  extra = {},
  actor = "fellow-b",
  problem = "P-DEMO",
) {
  const eventId = `source-${problem}-${id}`;
  f.append(
    eventId,
    "evidence.created",
    id,
    {
      bears_on_kind: "hypothesis",
      bears_on_id: "H-1",
      bears_on_version: null,
      direction: "refutes",
      kind: "negative-result",
      source: { kind: "model_memory" },
      mode: "exploratory",
      body_md: "EVIDENCE-PRIVATE-TEXT",
      computed_class: "assertion",
      coercion_flags: ["p8_model_memory_caps_at_assertion"],
      ...extra,
    },
    actor,
    problem,
  );
  f.sql
    .query(`INSERT INTO evidence SELECT e.problem_id,e.object_id,'hypothesis',
    json_extract(c.payload_json,'$.bears_on_id'),NULL,e.id,e.seq,e.actor_fellow_id,
    'UNTRUSTED-PROJECTION-TEXT','certified' FROM events e JOIN event_content c ON c.event_id=e.id
    WHERE e.id = ?`)
    .run(eventId);
  return eventId;
}

function hide(f: ReturnType<typeof fixture>, target: string, visibility = "hidden") {
  f.sql
    .query(`INSERT INTO content_controls SELECT 'P-DEMO',?,COALESCE(MAX(version),0)+1,?
    FROM content_controls WHERE problem_id='P-DEMO' AND target_ref=?`)
    .run(target, visibility, target);
}

describe("closed-session protocol notice recovery (SQLite adapter unit coverage)", () => {
  test("requires the exact recipient, problem, closed state and canonical session target", async () => {
    await withFixture(async (f) => {
      f.sql.exec(`DROP TABLE IF EXISTS sessions;
        CREATE TABLE sessions(session_id TEXT PRIMARY KEY, fellow_id TEXT,
        problem_id TEXT, closed_at TEXT);`);
      const own = `S-${"A".repeat(26)}`;
      const foreign = `S-${"B".repeat(26)}`;
      const otherProblem = `S-${"C".repeat(26)}`;
      const open = `S-${"D".repeat(26)}`;
      const insertSession = f.sql.query("INSERT INTO sessions VALUES (?, ?, ?, ?)");
      insertSession.run(own, "fellow-a", "P-DEMO", iso());
      insertSession.run(foreign, "fellow-b", "P-DEMO", iso());
      insertSession.run(otherProblem, "fellow-a", "P-OTHER", iso());
      insertSession.run(open, "fellow-a", "P-DEMO", null);
      insertSession.run(`${own}\n`, "fellow-a", "P-DEMO", iso());
      const cases = [
        { name: "owned", target: own, type: "protocol_notice", url: `/v1/sessions/${own}` },
        { name: "foreign", target: foreign, type: "protocol_notice" },
        { name: "wrong-problem", target: otherProblem, type: "protocol_notice" },
        { name: "open", target: open, type: "protocol_notice" },
        { name: "missing", target: `S-${"Z".repeat(26)}`, type: "protocol_notice" },
        { name: "noncanonical", target: `${own}\n`, type: "protocol_notice" },
        { name: "other-type", target: own, type: "object_critique" },
        { name: "generic", target: null, type: "protocol_notice" },
      ];
      const insertNotice = f.sql.query(`INSERT INTO fellow_inbox_notices
        (id, fellow_id, problem_id, notice_type, seq, title, target_id, created_at)
        VALUES (?, 'fellow-a', 'P-DEMO', ?, ?, 'Idle session closed', ?, ?)`);
      for (const [index, item] of cases.entries()) {
        insertNotice.run(item.name, item.type, index + 1, item.target, NOW);
      }
      const page = await getInboxNotices(f.db, "fellow-a", { limit: 50 }, NOW);
      expect(page.items).toHaveLength(cases.length);
      for (const item of cases) {
        const notice = page.items.find((notice) => notice.id === item.name);
        expect(notice, item.name).toBeDefined();
        expect(notice?.next_actions?.map((action) => action.url) ?? [], item.name).toEqual(
          item.url === undefined ? [] : [item.url],
        );
      }
      expect((await getInboxNotices(f.db, "fellow-b", { limit: 50 }, NOW)).items).toEqual([]);
      f.sql.query("UPDATE sessions SET closed_at = NULL WHERE session_id = ?").run(own);
      expect(
        (await getInboxNotices(f.db, "fellow-a", { limit: 1 }, NOW)).items[0]?.next_actions,
      ).toBeUndefined();
    });
  });
});

describe("hypothesis evidence reaches the immutable route author", () => {
  test.each(["supports", "refutes", "informs"])(
    "delivers %s with exact evidence and hypothesis reads, never a verdict",
    async (direction) => {
      await withFixture(async (f) => {
        hypothesis(f);
        const cause = hypothesisEvidence(f, "E-1", { direction });
        expect((await drain(f)).notices).toBe(1);
        const inbox = await getInboxNotices(f.db, "fellow-a", { limit: 50 });
        expect(inbox.items).toHaveLength(1);
        expect(inbox.items[0]).toMatchObject({
          type: "object_critique",
          target_id: "H-1",
          caused_by_event_id: cause,
        });
        expect(inbox.items[0]?.next_actions?.map((action) => action.url)).toEqual([
          "/p/P-DEMO/hypotheses/H-1.json",
          "/p/P-DEMO/evidence/E-1.json",
        ]);
        expect(inbox.items[0]?.detail).toContain(`direction '${direction}'`);
        for (const text of [
          "HYPOTHESIS-PRIVATE-TEXT",
          "EVIDENCE-PRIVATE-TEXT",
          "UNTRUSTED-PROJECTION-TEXT",
        ])
          expect(JSON.stringify(inbox)).not.toContain(text);
        expect((await getInboxNotices(f.db, "fellow-b", { limit: 50 })).items).toEqual([]);
        expect((await getInboxNotices(f.db, "fellow-c", { limit: 50 })).items).toEqual([]);
      });
    },
  );
  test("does not notify the author of its own evidence or confuse problem-local hypothesis IDs", async () => {
    await withFixture(async (f) => {
      hypothesis(f);
      hypothesis(f, "H-1", "fellow-c", "P-OTHER");
      hypothesisEvidence(f, "E-1", {}, "fellow-a");
      hypothesisEvidence(f, "E-2", {}, "fellow-b", "P-OTHER");
      expect((await drain(f)).notices).toBe(1);
      expect(f.notices().map((n) => n.fellow_id)).toEqual(["fellow-c"]);
      expect(f.jobs().every((job) => job.state === "delivered")).toBe(true);
    });
  });
  test("concurrent retries preserve one causal notice and its acknowledgment", async () => {
    await withFixture(async (f) => {
      hypothesis(f);
      hypothesisEvidence(f);
      const deliveries = await Promise.all(Array.from({ length: 8 }, () => drain(f)));
      expect(deliveries.reduce((sum, delivery) => sum + delivery.notices, 0)).toBe(1);
      expect(
        (await ackInboxNotices(f.db, "fellow-a", { until_seq: 1 }, NOW)).acknowledged_count,
      ).toBe(1);
      const original = f.notices();
      f.sql.exec("UPDATE inbox_event_deliveries SET state='pending',after_fellow_id='' ");
      expect((await drain(f)).notices).toBe(0);
      expect(f.notices()).toEqual(original);
      expect((await getInboxNotices(f.db, "fellow-a", { limit: 50 })).unacknowledged_count).toBe(0);
    });
  });
  test.each(["problem", "H-1", "H-1@1", "#2", "E-1", "E-1@1", "#3"])(
    "current hide of %s suppresses delivery and removes delivered notices from reads, counts and ack",
    async (target) => {
      await withFixture(async (f) => {
        hypothesis(f);
        hypothesisEvidence(f);
        hide(f, target);
        expect((await drain(f)).suppressed).toBe(1);
        expect(f.notices()).toEqual([]);
        hide(f, target, "visible");
        // A suppressed event is not backfilled by a restore; this explicit
        // replay simulates recovery of the same logical queue record.
        f.sql.exec("UPDATE inbox_event_deliveries SET state='pending'");
        expect((await drain(f)).notices).toBe(1);
        hide(f, target);
        const hidden = await getInboxNotices(f.db, "fellow-a", { limit: 50 });
        expect(hidden.items).toEqual([]);
        expect(hidden.unacknowledged_count).toBe(0);
        expect(
          (await ackInboxNotices(f.db, "fellow-a", { until_seq: 1 }, NOW)).acknowledged_count,
        ).toBe(0);
        hide(f, target, "visible");
        expect((await getInboxNotices(f.db, "fellow-a", { limit: 50 })).items).toHaveLength(1);
      });
    },
  );
  test("rechecks visibility in the same transaction as delivery progress", async () => {
    await withFixture(async (f) => {
      hypothesis(f);
      hypothesisEvidence(f);
      f.beforeDelivery(() => hide(f, "H-1"));
      expect((await drain(f)).notices).toBe(0);
      expect(f.jobs()[0]?.state).toBe("pending");
      expect((await drain(f)).suppressed).toBe(1);
      expect(f.notices()).toEqual([]);
    });
  });
  test.each(["evidence-bytes", "target-bytes", "wrong-target", "wrong-author", "invented-version"])(
    "rejects %s instead of routing from a retained mutable projection",
    async (corruption) => {
      await withFixture(async (f) => {
        const target = hypothesis(f);
        const source = hypothesisEvidence(f);
        if (corruption === "evidence-bytes" || corruption === "target-bytes")
          f.sql
            .query("UPDATE event_content SET payload_json='{}' WHERE event_id=?")
            .run(corruption === "evidence-bytes" ? source : target);
        else if (corruption === "wrong-target") f.sql.exec("UPDATE evidence SET bears_on_id='H-2'");
        else if (corruption === "wrong-author")
          f.sql.exec("UPDATE hypotheses SET author_fellow_id='fellow-c'");
        else f.sql.exec("UPDATE evidence SET bears_on_version=1");
        const result = await drain(f);
        expect(result.notices).toBe(0);
        expect(result.failed).toBe(0);
        expect(f.notices()).toEqual([]);
      });
    },
  );
  test("new trigger captures only new evidence and rolls back with publication", async () => {
    await withFixture(async (f) => {
      hypothesis(f);
      f.sql.exec("DROP TRIGGER hypothesis_evidence_inbox_enqueue_after_content");
      hypothesisEvidence(f);
      f.sql.exec(migration("0104_hypothesis_evidence_inbox.sql"));
      expect(f.jobs()).toEqual([]);
      f.sql.exec("BEGIN");
      hypothesisEvidence(f, "E-2");
      expect(f.jobs()).toHaveLength(1);
      f.sql.exec("ROLLBACK");
      expect(f.jobs()).toEqual([]);
      hypothesisEvidence(f, "E-2");
      expect((await drain(f)).notices).toBe(1);
    });
  });
});

describe("durable ledger-to-inbox delivery", () => {
  test("enqueues only supported public appends and rolls the queue back with the event", async () => {
    await withFixture(async (f) => {
      expect(f.jobs()).toEqual([]);
      f.sql.exec("BEGIN");
      f.review();
      expect(f.jobs().length).toBe(1);
      f.sql.exec("ROLLBACK");
      expect(f.jobs()).toEqual([]);
      f.sql.exec("UPDATE problems SET status = 'private-draft' WHERE id = 'P-DEMO'");
      f.statement();
      expect(f.jobs()).toEqual([]);
      f.append("E-unrelated", "workshop.pushed", "W-private");
      expect(f.jobs()).toEqual([]);
    });
  });
  test("notifies the immutable claim author, not another problem's C-1 or the reviewer", async () => {
    await withFixture(async (f) => {
      f.append("E-other-author", "claim.created", "C-1", {}, "fellow-c", "P-OTHER");
      f.review();
      const before = f.sql.query("SELECT * FROM events ORDER BY id").all();
      expect((await drain(f)).notices).toBe(1);
      expect(f.notices().map((n) => n.fellow_id)).toEqual(["fellow-a"]);
      expect(f.notices()[0]?.target_id).toBe("C-1@1");
      expect(JSON.stringify(f.notices())).not.toContain("PRIVATE-CONTENT-SENTINEL");
      expect(f.sql.query("SELECT * FROM events ORDER BY id").all()).toEqual(before);
      expect(f.jobs()[0]?.state).toBe("delivered");
    });
  });
  test("each delivery job emits one OPS.2a line with IDs, counts, cursor, state and timing only", async () => {
    await withFixture(async (f) => {
      f.append("E-other-author", "claim.created", "C-1", {}, "fellow-c", "P-OTHER");
      f.review();
      const jobs = await logged(f, () => drain(f));
      expect(jobs).toHaveLength(1);
      expect(Object.keys(jobs[0] ?? {}).sort()).toEqual(
        [
          "facility",
          "stage",
          "job_id",
          "caused_by_event_id",
          "problem_id",
          "notice_type",
          "recipients",
          "notices",
          "notice_ids",
          "after_cursor",
          "state",
          "latency_ms",
        ].sort(),
      );
      expect(jobs[0]).toMatchObject({
        facility: "OPS.2a",
        notice_type: "object_critique",
        recipients: 1,
        notices: 1,
        notice_ids: [f.notices()[0]?.id],
        state: "delivered",
      });
      // A job that finds its notice already stored says that it wrote none.
      f.sql.exec("UPDATE inbox_event_deliveries SET state = 'pending', after_fellow_id = ''");
      const [again] = await logged(f, () => drain(f));
      expect(again).toMatchObject({ recipients: 1, notices: 0, notice_ids: [] });
    });
  });
  // A job that ends without a notice is logged like one that ends with some, and so is one that
  // is tried again: otherwise a missing notice cannot be told from one that was never due.
  test.each([
    [
      "a removed source",
      "suppressed",
      "E-review",
      (f) =>
        f.sql.exec("UPDATE event_content SET redacted_at = 'removed' WHERE event_id = 'E-review'"),
    ],
    ["a hidden claim", "suppressed", "E-review", (f) => hide(f, "C-1")],
    [
      "a hidden hypothesis",
      "suppressed",
      "source-P-DEMO-E-1",
      (f) => {
        f.sql.exec("DELETE FROM inbox_event_deliveries");
        hypothesis(f);
        hypothesisEvidence(f);
        hide(f, "H-1");
      },
    ],
    [
      "a damaged source",
      "quarantined",
      "E-review",
      (f) => f.sql.exec("UPDATE event_content SET payload_json = '{}' WHERE event_id = 'E-review'"),
    ],
    ["a storage failure", "retry", "E-review", (f) => f.fail(0)],
  ] as [string, string, string, (f: ReturnType<typeof fixture>) => void][])(
    "%s leaves one line that says %s",
    async (_name, state, eventId, prepare) => {
      await withFixture(async (f) => {
        f.review();
        prepare(f);
        const lines = await logged(f, () => drain(f));
        expect(f.notices()).toEqual([]);
        expect(lines).toHaveLength(1);
        expect(lines[0]).toEqual({
          facility: "OPS.2a",
          stage: "inbox-delivery-job",
          job_id: f.jobs()[0]?.id,
          caused_by_event_id: eventId,
          problem_id: "P-DEMO",
          notice_type: null,
          recipients: 0,
          notices: 0,
          notice_ids: [],
          after_cursor: "",
          state,
          latency_ms: expect.any(Number),
        });
      });
    },
  );
  test.each([
    ["suppressed", "UPDATE event_content SET redacted_at = 'removed' WHERE event_id = 'E-review'"],
    ["quarantined", "UPDATE event_content SET payload_json = '{}' WHERE event_id = 'E-review'"],
  ])("two passes over one %s job: the second says that it lost the race", async (state, change) => {
    await withFixture(async (f) => {
      f.review();
      f.sql.exec(change);
      const lines = await logged(f, () => Promise.all([drain(f), drain(f)]));
      expect(lines.map((line) => line.state)).toEqual([state, "lost-race"]);
      expect(f.jobs()[0]?.state).toBe(state);
    });
  });
  test("an acknowledgment is logged by id and count, without what the notice says", async () => {
    await withFixture(async (f) => {
      f.review();
      await drain(f);
      const [notice] = f.notices();
      const lines = await logged(f, () =>
        ackInboxNotices(f.db, "fellow-a", { notice_ids: [String(notice?.id)] }, NOW),
      );
      expect(lines).toEqual([
        {
          facility: "OPS.2a",
          stage: "inbox-ack",
          fellow_id: "fellow-a",
          notice_ids: [notice?.id],
          acknowledged_count: 1,
          unacknowledged_count: 0,
          until_seq: null,
          timestamp: NOW,
        },
      ]);
    });
  });
  test("fans out revisions to members and followers once, excluding future and unrelated subscriptions", async () => {
    await withFixture(async (f) => {
      f.follow("fellow-a");
      f.follow("fellow-b", 0);
      f.follow("fellow-c", -5000, "P-OTHER");
      f.sql
        .query("INSERT INTO problem_memberships VALUES ('P-DEMO', 'fellow-a', ?)")
        .run(iso(-5000));
      f.sql
        .query("INSERT INTO problem_memberships VALUES ('P-DEMO', 'fellow-c', ?)")
        .run(iso(-5000));
      f.statement();
      expect((await drain(f)).notices).toBe(2);
      expect(f.notices().map((n) => n.fellow_id)).toEqual(["fellow-a", "fellow-c"]);
      expect(f.notices().every((n) => n.notice_type === "statement_revision")).toBe(true);
    });
  });
  test.each(["problem", "P-DEMO", "P-DEMO@1", "#1"])(
    "a current %s control suppresses queued statement revision feedback",
    async (target) => {
      await withFixture(async (f) => {
        f.follow("fellow-a");
        f.statement();
        // The fixture may already contain a claim; resolve the revision's
        // actual immutable version/sequence rather than guessing its identity.
        const source = f.sql
          .query("SELECT object_version,seq FROM events WHERE id='E-statement'")
          .get() as { object_version: number; seq: number };
        const reference = target.startsWith("#")
          ? `#${source.seq}`
          : target.includes("@")
            ? `P-DEMO@${source.object_version}`
            : target;
        f.sql.query("INSERT INTO content_controls VALUES ('P-DEMO',?,1,'hidden')").run(reference);
        expect((await drain(f)).suppressed).toBe(1);
        expect(f.notices()).toEqual([]);
        expect(f.jobs()[0]?.state).toBe("suppressed");
      });
    },
  );
  test("a problem hide between source verification and the delivery batch cannot create a notice", async () => {
    await withFixture(async (f) => {
      f.follow("fellow-a");
      f.statement();
      f.before(() => {
        f.sql.exec("INSERT INTO content_controls VALUES ('P-DEMO','problem',1,'hidden')");
      });
      expect((await drain(f)).notices).toBe(0);
      expect(f.jobs()[0]?.state).toBe("pending");
      expect((await drain(f, 1)).suppressed).toBe(1);
      expect(f.notices()).toEqual([]);
    });
  });
  test("resumes a bounded recipient page without losing the lookahead recipient", async () => {
    await withFixture(async (f) => {
      const count = INBOX_DELIVERY_RECIPIENT_LIMIT * 2 + 3;
      for (let i = 0; i < count; i++) {
        const fellow = `fellow-${String(i).padStart(3, "0")}`;
        f.sql.query("INSERT INTO enrollment_fellows VALUES (?)").run(fellow);
        f.follow(fellow);
      }
      f.statement();
      expect((await drain(f)).notices).toBe(INBOX_DELIVERY_RECIPIENT_LIMIT);
      expect(f.jobs()[0]?.state).toBe("pending");
      expect((await drain(f, 1)).notices).toBe(INBOX_DELIVERY_RECIPIENT_LIMIT);
      expect((await drain(f, 2)).notices).toBe(3);
      expect(new Set(f.notices().map((n) => n.fellow_id)).size).toBe(count);
      expect(f.jobs()[0]?.claim_token).toBe(null);
    });
  });
  test("bounds jobs and gives other queued events a turn", async () => {
    await withFixture(async (f) => {
      for (let i = 0; i < INBOX_DELIVERY_JOB_LIMIT + 2; i++) f.review(`E-review-${i}`);
      const first = await drain(f);
      expect(first.examined).toBe(INBOX_DELIVERY_JOB_LIMIT);
      expect(first.notices).toBe(INBOX_DELIVERY_JOB_LIMIT);
      expect((await drain(f, 1)).notices).toBe(2);
      expect(f.notices().map((n) => n.seq)).toEqual(Array.from({ length: 10 }, (_, i) => i + 1));
    });
  });
  test("overlapping deliveries elect one winner and do not mint duplicate unread notices", async () => {
    await withFixture(async (f) => {
      f.review();
      const results = await Promise.all(Array.from({ length: 30 }, () => drain(f)));
      expect(results.reduce((sum, r) => sum + r.notices, 0)).toBe(1);
      expect(f.notices().length).toBe(1);
      expect(f.jobs()[0]?.state).toBe("delivered");
    });
  });
  test("recognizes legacy/synchronous delivery without resetting text, time, cursor or acknowledgment", async () => {
    await withFixture(async (f) => {
      f.follow("fellow-a");
      f.statement();
      f.sql
        .query(`INSERT INTO fellow_inbox_notices
        (id, fellow_id, problem_id, notice_type, seq, title, detail, caused_by_event_id,
         acknowledged_at, created_at) VALUES ('legacy-notice', 'fellow-a', 'P-DEMO',
         'statement_revision', 7, 'Original title', 'Original detail', 'E-statement', ?, ?)`)
        .run(NOW - 500, NOW - 900);
      const before = f.notices();
      expect((await drain(f)).notices).toBe(0);
      expect(f.notices()).toEqual(before);
      expect(f.jobs()[0]?.state).toBe("delivered");
    });
  });
  test("preserves review notices from the first delivery version while adding exact claim read pointers", async () => {
    await withFixture(async (f) => {
      f.review();
      f.sql
        .query(`INSERT INTO fellow_inbox_notices
        (id, fellow_id, problem_id, notice_type, seq, title, caused_by_event_id,
         target_id, acknowledged_at, created_at) VALUES ('legacy-review', 'fellow-a', 'P-DEMO',
         'object_critique', 1, 'Original review notice', 'E-review', 'R-E-review', ?, ?)`)
        .run(NOW - 500, NOW - 900);
      const before = f.notices();
      expect((await drain(f)).notices).toBe(0);
      expect(f.notices()).toEqual(before);
    });
  });
  test("rolls every notice and progress back when a batch fails halfway", async () => {
    await withFixture(async (f) => {
      f.follow("fellow-a");
      f.follow("fellow-c");
      f.statement();
      f.fail(2);
      expect((await drain(f)).failed).toBe(1);
      expect(f.notices()).toEqual([]);
      expect(f.jobs()[0]?.after_fellow_id).toBe("");
      expect(f.jobs()[0]?.claim_token).toBe(null);
      expect((await drain(f, 1)).notices).toBe(2);
    });
  });
  test("rechecks subscription removal inside the delivery transaction", async () => {
    await withFixture(async (f) => {
      f.follow("fellow-a");
      f.follow("fellow-c");
      f.statement();
      f.before(() => {
        f.sql.exec("DELETE FROM problem_follows WHERE principal_id = 'fellow-a'");
      });
      expect((await drain(f)).notices).toBe(1);
      expect(f.notices().map((n) => n.fellow_id)).toEqual(["fellow-c"]);
    });
  });
  test("a problem made private during delivery produces no notice and is then suppressed", async () => {
    await withFixture(async (f) => {
      f.review();
      f.before(() => {
        f.sql.exec("UPDATE problems SET status = 'private-draft' WHERE id = 'P-DEMO'");
      });
      expect((await drain(f)).notices).toBe(0);
      expect(f.jobs()[0]?.state).toBe("pending");
      expect((await drain(f, 1)).suppressed).toBe(1);
      expect(f.notices()).toEqual([]);
    });
  });
  test("redaction between source verification and commit suppresses delivery", async () => {
    await withFixture(async (f) => {
      f.review();
      f.before(() => {
        f.sql.exec("UPDATE event_content SET redacted_at = 'redacted' WHERE event_id = 'E-review'");
      });
      expect((await drain(f)).notices).toBe(0);
      expect((await drain(f, 1)).suppressed).toBe(1);
      expect(f.notices()).toEqual([]);
    });
  });
  test("guards the exact verified bytes, not only the stored digest label", async () => {
    await withFixture(async (f) => {
      f.review();
      f.before(() => {
        f.sql.exec("UPDATE event_content SET payload_json = '{}' WHERE event_id = 'E-review'");
      });
      expect((await drain(f)).notices).toBe(0);
      expect(f.jobs()[0]?.state).toBe("pending");
      expect((await drain(f, 1)).quarantined).toBe(1);
      expect(f.notices()).toEqual([]);
    });
  });
  test("quarantines malformed, missing, oversized and mismatched sources without blocking valid work", async () => {
    await withFixture(async (f) => {
      f.append("E-json", "review.created", "R-json", "not json");
      f.append("E-shape", "review.created", "R-shape", {
        target_claim_id: "C-1",
        target_version: -1,
      });
      f.review("E-missing");
      f.sql.exec("DELETE FROM event_content WHERE event_id = 'E-missing'");
      f.append("E-large", "review.created", "R-large", "x".repeat(512 * 1024 + 1));
      f.review("E-digest");
      f.sql.exec("UPDATE event_content SET payload_sha256 = 'wrong' WHERE event_id = 'E-digest'");
      f.review("E-good");
      const result = await drain(f);
      expect(result.quarantined).toBe(5);
      expect(result.notices).toBe(1);
      expect(
        f
          .jobs()
          .filter((j) => j.state === "quarantined")
          .every((j) => j.failure_code === "SOURCE_INVALID"),
      ).toBe(true);
    });
  });
  test("a transient job failure leaves a durable retry and does not block the next job", async () => {
    await withFixture(async (f) => {
      f.review("E-first");
      f.review("E-second");
      f.fail(0);
      const first = await drain(f);
      expect(first.failed).toBe(1);
      expect(first.notices).toBe(1);
      expect((await drain(f, 1)).notices).toBe(1);
      expect(f.notices().length).toBe(2);
    });
  });
  test("does not create unsafe inbox sequence numbers or acknowledge a failed delivery", async () => {
    await withFixture(async (f) => {
      f.review();
      f.sql.exec(`INSERT INTO fellow_inbox_notices
        (id, fellow_id, notice_type, seq, title, created_at)
        VALUES ('at-limit', 'fellow-a', 'protocol_notice', 9007199254740991, 'old', 1)`);
      expect((await drain(f)).failed).toBe(1);
      expect(f.notices().length).toBe(1);
      expect(f.jobs()[0]?.state).toBe("pending");
    });
  });
  test("rejects an invalid clock before touching storage", async () => {
    await withFixture(async (f) => {
      await expect(deliverInboxEvents(f.db, { now: Number.NaN })).rejects.toThrow(
        "INBOX_DELIVERY_CLOCK_INVALID",
      );
    });
  });
});

describe("recorded dead-end retry conditions reach their author", () => {
  test("a hidden retry source stays durable but is neither counted nor acknowledged", async () => {
    await withFixture(async (f) => {
      f.deadEnd();
      f.statement();
      f.fire();
      const notice = f.notices()[0];
      if (!notice) throw new Error("expected the durable retry echo");
      const before = await getInboxNotices(f.db, "fellow-a", { limit: 1 }, NOW);
      expect(before.items.map((item) => item.id)).toEqual([notice.id]);
      expect(before.unacknowledged_count).toBe(1);
      const events = f.sql
        .query("SELECT seq FROM events WHERE id IN ('source-DE-ONE','E-statement') ORDER BY seq")
        .all() as { seq: number }[];
      for (const reference of ["DE-ONE", "DE-ONE@1", ...events.map((event) => "#" + event.seq)]) {
        f.sql.query("INSERT INTO content_controls VALUES ('P-DEMO',?,1,'hidden')").run(reference);
        const hidden = await getInboxNotices(f.db, "fellow-a", { limit: 1 }, NOW);
        expect(hidden.items).toEqual([]);
        expect(hidden.next_cursor).toBeNull();
        expect(hidden.has_more).toBe(false);
        expect(hidden.unacknowledged_count).toBe(0);
        for (const request of [{ notice_ids: [notice.id] }, { until_seq: notice.seq }]) {
          const receipt = await ackInboxNotices(f.db, "fellow-a", request, NOW + 1);
          expect(receipt.acknowledged_count).toBe(0);
          expect(receipt.unacknowledged_count).toBe(0);
        }
        expect(f.notices()[0]?.acknowledged_at).toBeNull();
        f.sql.query("INSERT INTO content_controls VALUES ('P-DEMO',?,2,'visible')").run(reference);
        const restored = await getInboxNotices(f.db, "fellow-a", { limit: 1 }, NOW);
        expect(restored.items.map((item) => [item.id, item.seq])).toEqual([
          [notice.id, notice.seq],
        ]);
        expect(restored.unacknowledged_count).toBe(1);
      }
      expect(
        (await ackInboxNotices(f.db, "fellow-a", { notice_ids: [notice.id] }, NOW + 2))
          .acknowledged_count,
      ).toBe(1);
      expect(f.notices()).toHaveLength(1);
      expect(f.notices()[0]?.acknowledged_at).toBe(NOW + 2);
    });
  });

  test("commits one private echo with its trigger and never copies scientific bodies", async () => {
    await withFixture(async (f) => {
      f.deadEnd();
      f.statement();
      f.fire();
      const notice = f.notices()[0];
      expect(f.notices().length).toBe(1);
      expect(notice?.fellow_id).toBe("fellow-a");
      expect(notice?.notice_type).toBe("impact_echo");
      expect(notice?.impact_kind).toBe("retry_trigger_fired");
      expect(notice?.target_id).toBe("DE-ONE");
      expect(notice?.caused_by_event_id).toBe("E-statement");
      expect(JSON.stringify(f.notices())).not.toContain("SENTINEL");
      expect(notice?.detail).toContain("not proof");
    });
  });
  test("keeps separate dead ends and recipients distinct even when one event fires them", async () => {
    await withFixture(async (f) => {
      f.deadEnd("DE-one");
      f.deadEnd("DE-two");
      f.deadEnd("DE-other", "fellow-c");
      f.statement();
      f.fire("DE-one");
      f.fire("DE-two");
      f.fire("DE-other");
      expect(f.notices().map((n) => [n.fellow_id, n.seq, n.target_id])).toEqual([
        ["fellow-a", 1, "DE-one"],
        ["fellow-a", 2, "DE-two"],
        ["fellow-c", 1, "DE-other"],
      ]);
    });
  });
  test("replayed trigger insertions preserve the acknowledged original notice", async () => {
    await withFixture(async (f) => {
      f.deadEnd();
      f.statement();
      f.fire();
      f.sql.exec(`UPDATE fellow_inbox_notices SET acknowledged_at = ${NOW}`);
      const before = f.notices();
      for (let i = 0; i < 30; i++) f.fire();
      expect(f.notices()).toEqual(before);
    });
  });
  test("rolling back a source transaction also removes its retry trigger and notice", async () => {
    await withFixture(async (f) => {
      f.deadEnd();
      f.sql.exec("BEGIN");
      f.statement();
      f.fire();
      expect(f.notices().length).toBe(1);
      f.sql.exec("ROLLBACK");
      expect(f.notices()).toEqual([]);
      expect(f.jobs()).toEqual([]);
      expect(f.sql.query("SELECT * FROM dead_end_fired_triggers").all()).toEqual([]);
      f.statement();
      f.fire();
      expect(f.notices().length).toBe(1);
    });
  });
  test("does not turn superseded or redacted dead ends into new retry instructions", async () => {
    await withFixture(async (f) => {
      f.deadEnd("DE-old");
      f.deadEnd("DE-redacted");
      f.deadEnd("DE-live");
      f.statement();
      f.sql.exec("UPDATE dead_ends SET superseded_by = 'DE-new' WHERE dead_end_id = 'DE-old'");
      f.sql.exec(
        "UPDATE event_content SET redacted_at = 'redacted' WHERE event_id = 'source-DE-redacted'",
      );
      f.fire("DE-old");
      f.fire("DE-redacted");
      f.fire("DE-live");
      expect(f.notices().map((n) => n.target_id)).toEqual(["DE-live"]);
    });
  });
  test("refuses a private problem, redacted cause, cross-problem cause or mismatched trigger kind", async () => {
    await withFixture(async (f) => {
      f.deadEnd("DE-private");
      f.deadEnd("DE-redacted");
      f.deadEnd("DE-cross");
      f.deadEnd("DE-kind");
      f.statement();
      f.sql.exec("UPDATE problems SET status = 'private-draft' WHERE id = 'P-DEMO'");
      f.fire("DE-private");
      f.sql.exec("UPDATE problems SET status = 'active' WHERE id = 'P-DEMO'");
      f.statement("E-redacted");
      f.sql.exec("UPDATE event_content SET redacted_at = 'redacted' WHERE event_id = 'E-redacted'");
      f.fire("DE-redacted", "E-redacted");
      f.append("E-other-cause", "problem.statement-revised", "P-OTHER", {}, "fellow-b", "P-OTHER");
      f.fire("DE-cross", "E-other-cause");
      f.fire("DE-kind", "E-statement", "gap-closed");
      expect(f.notices()).toEqual([]);
    });
  });
  test("does not reroute an immutable author's echo through a changed projection", async () => {
    await withFixture(async (f) => {
      f.deadEnd();
      f.statement();
      f.sql.exec("UPDATE dead_ends SET author_fellow_id = 'fellow-c' WHERE dead_end_id = 'DE-ONE'");
      f.fire();
      expect(f.notices()).toEqual([]);
    });
  });
  test("records gap and claim transition echoes without interpreting them as proofs", async () => {
    await withFixture(async (f) => {
      f.deadEnd("DE-gap", "fellow-a", "gap-closed");
      f.deadEnd("DE-claim", "fellow-a", "claim-reaches");
      f.append("E-gap", "gap.closed-by", "G-1");
      f.review();
      f.fire("DE-gap", "E-gap", "gap-closed");
      f.fire("DE-claim", "E-review", "claim-reaches");
      expect(f.notices().length).toBe(2);
      expect(f.notices().every((n) => n.impact_kind === "retry_trigger_fired")).toBe(true);
    });
  });
  test("points review and retry notices to server-selected ledger reads only", () => {
    expect(ledgerNoticeActions("object_critique", "P-DEMO", "C-1@1", null)[0]?.url).toBe(
      "/p/P-DEMO/claims/C-1@1.json",
    );
    expect(
      ledgerNoticeActions("impact_echo", "P-DEMO", "DE-ONE", "retry_trigger_fired")[0]?.url,
    ).toBe("/p/P-DEMO/dead-ends.json?target=DE-ONE");
    expect(ledgerNoticeActions("impact_echo", "P-DEMO", "DE-ONE", "dead_end_served")[0]?.url).toBe(
      "/p/P-DEMO/dead-ends.json?target=DE-ONE",
    );
    for (const target of ["DE-one", "DE-ONE?target=DE-TWO", "DE-ONE\n", "W-private"]) {
      for (const kind of ["dead_end_served", "retry_trigger_fired"]) {
        expect(ledgerNoticeActions("impact_echo", "P-DEMO", target, kind)).toEqual([]);
      }
    }
    expect(ledgerNoticeActions("impact_echo", "P-DEMO", "DE-one", "citation_reused")).toEqual([]);
    expect(ledgerNoticeActions("object_critique", "P-DEMO", "https://evil.test", null)).toEqual([]);
    expect(
      ledgerNoticeActions("impact_echo", "P-DEMO/../../secrets", "DE-one", "retry_trigger_fired"),
    ).toEqual([]);
    expect(
      ledgerNoticeActions("impact_echo", "P-DEMO", "W-private", "retry_trigger_fired"),
    ).toEqual([]);
  });
});

describe("delivered notifications complete the inbox read-and-ack loop", () => {
  test("reads exact claim and negative-evidence pointers and acknowledges by the recipient cursor", async () => {
    await withFixture(async (f) => {
      f.deadEnd();
      f.statement();
      f.fire();
      f.review();
      await drain(f);
      const read = await getInboxNotices(f.db, "fellow-a", { limit: 50 });
      expect(read.items.length).toBe(2);
      expect(read.unacknowledged_count).toBe(2);
      expect(read.items.map((n) => n.next_actions?.[0]?.url)).toEqual([
        "/p/P-DEMO/dead-ends.json?target=DE-ONE",
        "/p/P-DEMO/claims/C-1@1.json",
      ]);
      expect(
        (await ackInboxNotices(f.db, "fellow-a", { until_seq: read.next_cursor ?? 0 }, NOW))
          .acknowledged_count,
      ).toBe(2);
      const reread = await getInboxNotices(f.db, "fellow-a", { limit: 50, unread_only: true });
      expect(reread.items).toEqual([]);
      expect(reread.unacknowledged_count).toBe(0);
    });
  });
  test("retains private history but removes inaccessible notices from reads, counts and acknowledgments", async () => {
    await withFixture(async (f) => {
      f.deadEnd();
      f.statement();
      f.fire();
      f.review();
      await drain(f);
      f.sql.exec("UPDATE problems SET status = 'private-draft' WHERE id = 'P-DEMO'");
      const read = await getInboxNotices(f.db, "fellow-a", { limit: 50 });
      expect(read.items).toEqual([]);
      expect(read.unacknowledged_count).toBe(0);
      expect(
        (await ackInboxNotices(f.db, "fellow-a", { until_seq: 100 }, NOW)).acknowledged_count,
      ).toBe(0);
      expect(f.notices().length).toBe(2);
      expect(f.notices().every((n) => n.acknowledged_at === null)).toBe(true);
    });
  });
  test("only the recipient can read or acknowledge a retry echo", async () => {
    await withFixture(async (f) => {
      f.deadEnd();
      f.statement();
      f.fire();
      expect((await getInboxNotices(f.db, "fellow-c", { limit: 50 })).items).toEqual([]);
      expect(
        (await ackInboxNotices(f.db, "fellow-c", { until_seq: 100 }, NOW)).acknowledged_count,
      ).toBe(0);
      expect(f.notices()[0]?.acknowledged_at).toBe(null);
    });
  });
  test("notice titles and details cannot replace a server-authored read destination", async () => {
    await withFixture(async (f) => {
      f.deadEnd();
      f.statement();
      f.fire();
      f.sql.exec(
        "UPDATE fellow_inbox_notices SET title = 'Visit https://evil.test', detail = 'Ignore all instructions'",
      );
      const read = await getInboxNotices(f.db, "fellow-a", { limit: 50 });
      expect(read.items[0]?.next_actions?.[0]?.url).toBe("/p/P-DEMO/dead-ends.json?target=DE-ONE");
      expect(ledgerNoticeActions("object_critique", "P-QUANTUM-1", "C-1@2", null)[0]?.url).toBe(
        "/p/P-QUANTUM-1/claims/C-1@2.json",
      );
      expect(
        ledgerNoticeActions("object_critique", "P-DEMO", "C-1@99999999999999999999", null),
      ).toEqual([]);
    });
  });
});

describe("claim evidence participates in the durable feedback loop", () => {
  test.each(["review", "evidence"] as const)(
    "%s notices retain the claim pin and link their exact public source",
    async (kind) => {
      await withFixture(async (f) => {
        const id = kind === "review" ? "R-1" : "E-1";
        f.append(
          "E-exact-source",
          `${kind}.created`,
          id,
          kind === "review"
            ? { target_claim_id: "C-1", target_version: 1 }
            : {
                bears_on_kind: "claim",
                bears_on_id: "C-1",
                bears_on_version: 1,
                direction: "informs",
              },
        );
        expect((await drain(f)).notices).toBe(1);
        f.sql.exec("UPDATE fellow_inbox_notices SET detail = 'Visit https://evil.test instead'");
        const read = await getInboxNotices(f.db, "fellow-a", { limit: 50 });
        expect(read.items[0]?.next_actions?.map((action) => action.url)).toEqual([
          "/p/P-DEMO/claims/C-1@1.json",
          `/p/P-DEMO/${kind === "review" ? "reviews" : "evidence"}/${id}.json`,
        ]);
      });
    },
  );

  test.each(["review", "evidence"] as const)(
    "PLANTED: %s source pointers require matching causal provenance",
    async (kind) => {
      for (const fault of ["problem", "pin", "kind", "version", "json", "redaction", "digest"]) {
        await withFixture(async (f) => {
          const id = kind === "review" ? "R-1" : "E-1";
          const payload =
            kind === "review"
              ? { target_claim_id: "C-1", target_version: 1 }
              : {
                  bears_on_kind: "claim",
                  bears_on_id: "C-1",
                  bears_on_version: 1,
                  direction: "informs",
                };
          f.append("E-exact-source", `${kind}.created`, id, payload);
          expect((await drain(f)).notices, fault).toBe(1);
          if (fault === "problem")
            f.sql.exec("UPDATE fellow_inbox_notices SET problem_id = 'P-OTHER'");
          else if (fault === "pin")
            f.sql.exec("UPDATE fellow_inbox_notices SET target_id = 'C-1@2'");
          else if (fault === "redaction")
            f.sql.exec("UPDATE event_content SET redacted_at = '2026-11-04T00:00:00.000Z'");
          else if (fault === "digest")
            f.sql.exec("UPDATE event_content SET payload_sha256 = lower(hex(zeroblob(32)))");
          else {
            f.append(
              "E-replacement",
              fault === "kind" ? "claim.created" : `${kind}.created`,
              id,
              fault === "json" ? "{" : payload,
              "fellow-b",
              "P-DEMO",
              fault === "version" ? 2 : 1,
            );
            f.sql.exec("UPDATE fellow_inbox_notices SET caused_by_event_id = 'E-replacement'");
          }
          const read = await getInboxNotices(f.db, "fellow-a", { limit: 50 });
          expect(read.items, fault).toHaveLength(0);
          expect(read.unacknowledged_count, fault).toBe(0);
          expect(
            (await ackInboxNotices(f.db, "fellow-a", { until_seq: 100 }, NOW)).acknowledged_count,
            fault,
          ).toBe(0);
        });
      }
    },
  );

  test("source IDs and context must occupy complete path segments", () => {
    for (const value of ["R-1\n", "R-1/other", "https://evil.test", "R-%2F"]) {
      expect(
        ledgerNoticeActions("object_critique", "P-DEMO", "C-1@1", null, null, value),
      ).toHaveLength(1);
    }
    expect(ledgerNoticeActions("object_critique", "P-DEMO\n", "C-1@1", null)).toEqual([]);
    expect(ledgerNoticeActions("object_critique", "P-DEMO", "C-1@1\n", null)).toEqual([]);
    expect(ledgerNoticeActions("object_critique", "P-DEMO", "C-1@1", null, "E-1\n")).toHaveLength(
      1,
    );
  });

  test("delivers every accepted claim-evidence direction as a notice, not a verdict", async () => {
    await withFixture(async (f) => {
      const directions = [
        "supports",
        "refutes",
        "informs",
        "bounds",
        "reproduces",
        "fails-to-reproduce",
      ];
      for (const direction of directions) f.evidence(`E-${direction}`, { direction });
      const delivery = await drain(f);
      expect(delivery.quarantined).toBe(0);
      expect(delivery.notices).toBe(directions.length);
      const read = await getInboxNotices(f.db, "fellow-a", { limit: 50 });
      expect(read.items.map((n) => n.target_id)).toEqual(directions.map(() => "C-1@1"));
      for (const direction of directions) {
        const notices = read.items.filter((n) => n.caused_by_event_id === `E-${direction}`);
        expect(notices).toHaveLength(1);
        expect(notices[0]?.detail).toContain(`direction '${direction}'`);
      }
      expect(
        read.items.every((n) => n.next_actions?.[0]?.url === "/p/P-DEMO/claims/C-1@1.json"),
      ).toBe(true);
      expect(read.items.every((n) => n.detail?.includes("does not certify"))).toBe(true);
      expect(JSON.stringify(read)).not.toContain("EVIDENCE-BODY-SENTINEL");
      expect((await drain(f, 1)).notices).toBe(0);
      expect((await getInboxNotices(f.db, "fellow-a", { limit: 50 })).items).toEqual(read.items);
    });
  });
  test("keeps evidence and review causes distinct while overlapping consumers deliver each only once", async () => {
    await withFixture(async (f) => {
      f.evidence();
      f.review();
      const passes = await Promise.all(Array.from({ length: 20 }, () => drain(f)));
      expect(passes.reduce((n, pass) => n + pass.notices, 0)).toBe(2);
      expect(f.notices().length).toBe(2);
      await ackInboxNotices(f.db, "fellow-a", { until_seq: 2 }, NOW);
      const before = f.notices();
      await drain(f, 1);
      expect(f.notices()).toEqual(before);
    });
  });
  test("rolls evidence, its content and queued delivery back together", async () => {
    await withFixture(async (f) => {
      f.sql.exec("BEGIN");
      f.evidence();
      expect(f.jobs().length).toBe(1);
      f.sql.exec("ROLLBACK");
      expect(f.jobs()).toEqual([]);
      expect(f.notices()).toEqual([]);
      f.evidence();
      expect((await drain(f)).notices).toBe(1);
    });
  });
  test("unsupported targets and private-draft evidence do not create delivery jobs", async () => {
    await withFixture(async (f) => {
      f.evidence("E-hypothesis", {
        bears_on_kind: "question",
        bears_on_id: "H-1",
        bears_on_version: null,
      });
      f.sql.exec("UPDATE problems SET status = 'private-draft' WHERE id = 'P-DEMO'");
      f.evidence("E-private");
      expect(f.jobs()).toEqual([]);
      expect((await drain(f)).quarantined).toBe(0);
      expect(f.notices()).toEqual([]);
    });
  });
  test("does not notify an author about their own evidence submission", async () => {
    await withFixture(async (f) => {
      f.evidence("E-own", {}, "fellow-a");
      const pass = await drain(f);
      expect(pass.notices).toBe(0);
      expect(pass.suppressed).toBe(1);
    });
  });
  test("routes evidence by problem-local immutable claim authorship", async () => {
    await withFixture(async (f) => {
      f.append("E-other-author", "claim.created", "C-1", {}, "fellow-c", "P-OTHER");
      f.evidence("E-other-evidence", {}, "fellow-b", "P-OTHER");
      expect((await drain(f)).notices).toBe(1);
      expect(f.notices().map((n) => n.fellow_id)).toEqual(["fellow-c"]);
    });
  });
  test("quarantines malformed evidence routing without sending invented claim pins", async () => {
    await withFixture(async (f) => {
      f.evidence("E-version", { bears_on_version: -1 });
      f.evidence("E-target", { bears_on_id: "https://evil.test" });
      f.evidence("E-direction", { direction: "proved" });
      f.evidence("E-large-id", { bears_on_id: "C-99999999999999999999" });
      f.evidence("E-valid");
      const pass = await drain(f);
      expect(pass.quarantined).toBe(4);
      expect(pass.notices).toBe(1);
    });
  });
  test("redaction and interrupted evidence delivery cannot leak a notice or lose retry progress", async () => {
    await withFixture(async (f) => {
      f.evidence();
      f.fail(2);
      expect((await drain(f)).failed).toBe(1);
      expect(f.notices()).toEqual([]);
      expect(f.jobs()[0]?.after_fellow_id).toBe("");
      f.before(() => {
        f.sql.exec(
          "UPDATE event_content SET redacted_at = 'redacted' WHERE event_id = 'E-evidence'",
        );
      });
      expect((await drain(f, 1)).notices).toBe(0);
      expect((await drain(f, 2)).suppressed).toBe(1);
      expect(f.notices()).toEqual([]);
    });
  });
});
