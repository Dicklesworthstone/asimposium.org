import { Database } from "bun:sqlite";
import { describe, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  REVIEW_QUEUE_BOUNDARY,
  REVIEW_QUEUE_PAGE_SIZE,
  REVIEW_QUEUE_SCHEMA_ID,
  type ReviewQueueResponse,
  ReviewQueueResponseSchema,
  reviewQueueAfter,
} from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import {
  type ProblemNeedsPageReader,
  projectProblemNeeds,
  refreshProblemNeeds,
} from "../../src/discovery/problem-needs.ts";
import { appendClaimsListFixture } from "../support/claims-list-fixture.ts";
import { PROBLEM, publicationContextFixture } from "../support/publication-context.ts";

const NOW = 2_000_000_000_000;
const PROBLEM_ID = "P-MATH";
const migration = readFileSync(
  new URL("../../../../db/migrations/0167_problem_open_needs.sql", import.meta.url),
  "utf8",
);
const instant = (sequence: number) =>
  new Date(Date.UTC(2026, 10, 1) + sequence * 1000).toISOString();
const after = (sequence: number) => reviewQueueAfter(instant(sequence), `EV-${sequence}`);

interface NeedsRow {
  problem_id: string;
  generation: number;
  published_generation: number;
  build_generation: number;
  build_revision: number;
  build_cursor: number;
  build_after: string | null;
  build_claim_weight: number;
  build_unavailable: number;
  build_budget_exceeded: number;
  open_move_weight: number;
  unavailable_claims: number;
  budget_exceeded_claims: number;
  published_cursor: number;
  requested_at: number;
  retry_at: number;
  attempts: number;
}

/** Production migration, triggers, aggregate SQL and CAS execute on SQLite.
 * Page-reader fixtures below isolate the durable consumer; the final test
 * also exercises the actual canonical scientific reader. Neither replaces
 * the separate native Workerd/D1 integration journey. */
function fixture(options: { problems?: string[]; migrate?: boolean } = {}) {
  const sql = new Database(":memory:");
  sql.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE problems(id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT,
      unlisted INTEGER, admission_mode TEXT);
    CREATE TABLE public_cursor(singleton INTEGER PRIMARY KEY, cursor INTEGER);
    INSERT INTO public_cursor VALUES(1,100);
    CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER,
      object_kind TEXT, object_id TEXT, object_version INTEGER, type TEXT,
      payload_sha256 TEXT, created_at TEXT, UNIQUE(problem_id,seq));
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT,
      payload_json TEXT, redacted_at TEXT);
    CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, version INTEGER,
      visibility TEXT);
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY, provenance_json TEXT);
    CREATE TABLE claim_versions(problem_id TEXT);
    CREATE TABLE reviews(problem_id TEXT);
    CREATE TABLE evidence(problem_id TEXT);
    CREATE TABLE retractions(problem_id TEXT, retraction_id TEXT, target_object TEXT,
      seq INTEGER, author_fellow_id TEXT);
    CREATE TABLE scientific_withdrawals(problem_id TEXT);
    CREATE TABLE claim_concessions(problem_id TEXT);
    CREATE TABLE directive_disclosure_records(problem_id TEXT);
    CREATE TABLE directive_disclosure_targets(problem_id TEXT, invalidated INTEGER,
      last_event_id TEXT);`);
  if (options.migrate !== false) sql.exec(migration);
  for (const problem of options.problems ?? [PROBLEM_ID])
    sql.prepare("INSERT INTO problems VALUES(?,10,'active',0,'open')").run(problem);

  type Values = (string | number | null)[];
  const execute = (query: string, values: Values) => {
    const results = sql.prepare(query).all(...values);
    const changes = (sql.prepare("SELECT changes() AS n").get() as { n: number }).n;
    return { success: true, results, meta: { changes } };
  };
  const bindings = new Map<object, { query: string; values: Values }>();
  const prepare = (query: string, values: Values = []) => {
    const statement = {
      bind: (...bound: Values) => prepare(query, bound),
      all: async () => execute(query, values),
      run: async () => execute(query, values),
      first: async (column?: string) => {
        const row = sql.prepare(query).get(...values) as Record<string, unknown> | null;
        return column === undefined ? (row ?? null) : (row?.[column] ?? null);
      },
    };
    bindings.set(statement, { query, values });
    return statement;
  };
  const db = {
    prepare,
    async batch(statements: object[]) {
      sql.exec("BEGIN");
      try {
        const results = statements.map((statement) => {
          const bound = bindings.get(statement);
          assert.ok(bound, "batch uses this SQLite adapter's prepared statements");
          return execute(bound.query, bound.values);
        });
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  const row = (problem = PROBLEM_ID) => {
    const value = sql
      .prepare("SELECT * FROM problem_open_needs WHERE problem_id=?")
      .get(problem) as NeedsRow | null;
    assert.ok(value);
    return value;
  };
  const snapshot = () =>
    (sql.prepare("SELECT cursor FROM public_cursor WHERE singleton=1").get() as { cursor: number })
      .cursor;
  function event(
    type: string,
    kind: string,
    options: { problem?: string; object?: string; payload?: object } = {},
  ) {
    const problem = options.problem ?? PROBLEM_ID;
    const head = sql.prepare("SELECT public_seq FROM problems WHERE id=?").get(problem) as {
      public_seq: number;
    };
    const sequence = head.public_seq + 1;
    const eventId = `EV-${problem}-${sequence}`;
    const payload = JSON.stringify(options.payload ?? {});
    const digest = createHash("sha256").update(payload).digest("hex");
    sql.transaction(() => {
      sql
        .prepare("INSERT INTO events VALUES(?,?,?,?,?,1,?,?,?)")
        .run(
          eventId,
          problem,
          sequence,
          kind,
          options.object ?? `${kind}-${sequence}`,
          type,
          digest,
          instant(sequence),
        );
      sql.prepare("INSERT INTO event_content VALUES(?,?,?,NULL)").run(eventId, digest, payload);
      sql.prepare("UPDATE problems SET public_seq=? WHERE id=?").run(sequence, problem);
    })();
    return eventId;
  }
  return { sql, db, row, snapshot, event };
}

function page(
  problem: string,
  cursor: number,
  options: {
    count?: number;
    start?: number;
    next?: string | null;
    omitted?: ReviewQueueResponse["omitted"];
  } = {},
): ReviewQueueResponse {
  const omitted = [...(options.omitted ?? [])];
  const count = options.count ?? 0;
  const scanned = count + omitted.reduce((total, item) => total + item.count, 0);
  if (options.next) omitted.push({ reason: "page_limit", count: 1 });
  return ReviewQueueResponseSchema.parse({
    schema: REVIEW_QUEUE_SCHEMA_ID,
    policy: "review-discovery-v1",
    problem,
    candidates: Array.from({ length: count }, (_, index) => {
      const id = `C-${(options.start ?? 1) + index}`;
      return {
        problem_id: problem,
        claim_id: id,
        version: 1,
        cursor,
        kind: "conjecture",
        statement: `The bounded statement for ${id}.`,
        falsifier: "A reproducible counterexample.",
        disposition: "open",
        need: "independent-review",
        best_recorded_tier: "none",
        direct_dependents: 0,
        dependents_capped: false,
        author_fellow_id: "F-AUTHOR",
        author_sponsor_id: "usr_author",
        created_at: instant(index + 1),
        read_url: `/p/${problem}/claims/${id}@1.md?through=${cursor}`,
      };
    }),
    scanned,
    next_after: options.next ?? null,
    selection_boundary: REVIEW_QUEUE_BOUNDARY,
    omitted,
  });
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((complete) => {
    resolve = complete;
  });
  return { promise, resolve };
}

describe("bounded problem-needs projection on real SQLite", () => {
  test("a late migration enables the consumer without caching its earlier absence", async () => {
    const f = fixture({ migrate: false });
    try {
      let reads = 0;
      const reader: ProblemNeedsPageReader = async (_db, problem, cursor) => {
        reads++;
        return page(problem, cursor, { count: 1 });
      };
      assert.equal((await projectProblemNeeds(f.db, reader)).enabled, false);
      assert.equal(reads, 0);
      assert.equal(f.snapshot(), 100);
      f.sql.exec(migration);
      assert.equal(f.snapshot(), 101, "cutover invalidates the old ranking algorithm");
      const report = await projectProblemNeeds(f.db, reader, { now: () => NOW });
      assert.equal(report.published, 1);
      assert.equal(f.row().open_move_weight, 3);
      assert.equal(f.snapshot(), 102);
    } finally {
      f.sql.close();
    }
  });

  test("more than twenty admissions cross empty pages without publishing a partial score", async () => {
    const f = fixture();
    try {
      const width = REVIEW_QUEUE_PAGE_SIZE;
      const calls: (string | undefined)[] = [];
      const reader: ProblemNeedsPageReader = async (_db, problem, cursor, boundary) => {
        calls.push(boundary);
        if (boundary === undefined)
          return page(problem, cursor, {
            next: after(width),
            omitted: [{ reason: "content_unavailable", count: width }],
          });
        if (boundary === after(width))
          return page(problem, cursor, { count: width, next: after(width * 2) });
        if (boundary === after(width * 2))
          return page(problem, cursor, {
            next: after(width * 3),
            omitted: [{ reason: "scope_budget_exceeded", count: width }],
          });
        assert.equal(boundary, after(width * 3));
        return page(problem, cursor, { count: 2, start: width + 1 });
      };
      const snapshot = f.snapshot();
      for (let index = 0; index < 3; index++) {
        const report = await projectProblemNeeds(f.db, reader, { maxPages: 1, now: () => NOW });
        assert.equal(report.advanced, 1);
        assert.equal(report.published, 0);
        assert.equal(f.row().published_generation, 0);
        assert.equal(f.row().open_move_weight, 0);
        assert.equal(f.snapshot(), snapshot, "partial checkpoints cannot change the directory");
      }
      const final = await projectProblemNeeds(f.db, reader, { maxPages: 1, now: () => NOW });
      assert.equal(final.published, 1);
      assert.deepEqual(calls, [undefined, after(width), after(width * 2), after(width * 3)]);
      assert.equal(f.row().open_move_weight, (width + 2) * 3);
      assert.equal(f.row().unavailable_claims, width);
      assert.equal(f.row().budget_exceeded_claims, width);
      assert.equal(f.row().published_generation, f.row().generation);
      assert.equal(f.snapshot(), snapshot + 1);
      assert.equal((await projectProblemNeeds(f.db, reader, { now: () => NOW })).scanned, 0);
      assert.equal(f.snapshot(), snapshot + 1, "replaying a completed job spends no snapshot");
    } finally {
      f.sql.close();
    }
  });

  test("a competing same-generation reader cannot rewind or duplicate published progress", async () => {
    const f = fixture();
    const entered = deferred<void>();
    const slow = deferred<ReviewQueueResponse>();
    try {
      const snapshot = f.snapshot();
      const older = projectProblemNeeds(
        f.db,
        async () => {
          entered.resolve();
          return slow.promise;
        },
        { maxPages: 1, now: () => NOW },
      );
      await entered.promise;
      const width = REVIEW_QUEUE_PAGE_SIZE;
      const reader: ProblemNeedsPageReader = async (_db, problem, cursor, boundary) =>
        boundary === undefined
          ? page(problem, cursor, { count: width, next: after(width) })
          : page(problem, cursor, { count: 1, start: width + 1 });
      const winner = await projectProblemNeeds(f.db, reader, { maxPages: 2, now: () => NOW });
      assert.equal(winner.advanced, 1);
      assert.equal(winner.published, 1);
      const published = f.row();
      assert.equal(published.open_move_weight, (width + 1) * 3);
      slow.resolve(page(PROBLEM_ID, 10, { count: width, next: after(width) }));
      assert.equal((await older).superseded, 1);
      assert.deepEqual(f.row(), published);
      assert.equal(f.snapshot(), snapshot + 1);
    } finally {
      slow.resolve(page(PROBLEM_ID, 10));
      f.sql.close();
    }
  });

  test("a scientific change restarts the census and defeats an older final acknowledgement", async () => {
    const f = fixture();
    const entered = deferred<void>();
    const slow = deferred<ReviewQueueResponse>();
    try {
      const width = REVIEW_QUEUE_PAGE_SIZE;
      await projectProblemNeeds(
        f.db,
        async (_db, problem, cursor) => page(problem, cursor, { count: width, next: after(width) }),
        { maxPages: 1, now: () => NOW },
      );
      const oldGeneration = f.row().generation;
      const older = projectProblemNeeds(
        f.db,
        async (_db, _problem, cursor, boundary) => {
          assert.equal(cursor, 10);
          assert.equal(boundary, after(width));
          entered.resolve();
          return slow.promise;
        },
        { maxPages: 1, now: () => NOW },
      );
      await entered.promise;
      f.event("review.created", "review");
      assert.ok(f.row().generation > oldGeneration);
      const winner = await projectProblemNeeds(
        f.db,
        async (_db, problem, cursor, boundary) => {
          assert.equal(cursor, 11);
          assert.equal(
            boundary,
            undefined,
            "a new source generation cannot reuse its predecessor's prefix",
          );
          return page(problem, cursor, { count: 1 });
        },
        { maxPages: 1, now: () => NOW },
      );
      assert.equal(winner.published, 1);
      const published = f.row();
      assert.equal(published.open_move_weight, 3);
      assert.equal(published.published_cursor, 11);
      slow.resolve(page(PROBLEM_ID, 10, { count: width, start: width + 1 }));
      assert.equal((await older).superseded, 1);
      assert.deepEqual(f.row(), published);
    } finally {
      slow.resolve(page(PROBLEM_ID, 10));
      f.sql.close();
    }
  });

  test("session traffic preserves a bounded scientific cut instead of restarting a large problem", async () => {
    const f = fixture();
    try {
      const width = REVIEW_QUEUE_PAGE_SIZE;
      await projectProblemNeeds(
        f.db,
        async (_db, problem, cursor) => page(problem, cursor, { count: width, next: after(width) }),
        { maxPages: 1, now: () => NOW },
      );
      const generation = f.row().generation;
      f.event("session.opened", "session");
      assert.equal(f.row().generation, generation);
      const report = await projectProblemNeeds(
        f.db,
        async (_db, problem, cursor, boundary) => {
          assert.equal(cursor, 10);
          assert.equal(boundary, after(width));
          return page(problem, cursor, { count: 1, start: width + 1 });
        },
        { maxPages: 1, now: () => NOW },
      );
      assert.equal(report.published, 1);
      assert.equal(f.row().published_cursor, 10);
      assert.equal(f.row().open_move_weight, (width + 1) * 3);
      assert.equal(f.row().generation, generation);
    } finally {
      f.sql.close();
    }
  });

  test("private disclosure invalidation changes the ranking snapshot without inventing scientific events", async () => {
    const f = fixture();
    try {
      f.sql
        .prepare("INSERT INTO directive_disclosure_targets VALUES(?,0,'EV-DISCLOSURE')")
        .run(PROBLEM_ID);
      await projectProblemNeeds(f.db, async (_db, problem, cursor) => page(problem, cursor), {
        now: () => NOW,
      });
      const published = f.row();
      const snapshot = f.snapshot();
      const scientificCursor = () =>
        (
          f.sql.prepare("SELECT public_seq FROM problems WHERE id=?").get(PROBLEM_ID) as {
            public_seq: number;
          }
        ).public_seq;
      assert.equal(published.open_move_weight, 0);
      f.sql
        .prepare("UPDATE directive_disclosure_targets SET invalidated=1 WHERE problem_id=?")
        .run(PROBLEM_ID);
      const generation = f.row().generation;
      assert.ok(generation > published.published_generation);
      assert.equal(f.row().published_generation, published.published_generation);
      assert.equal(scientificCursor(), 10);
      assert.equal(f.snapshot(), snapshot, "private changes wait for a completed public aggregate");
      f.sql
        .prepare("UPDATE directive_disclosure_targets SET invalidated=1 WHERE problem_id=?")
        .run(PROBLEM_ID);
      assert.equal(f.row().generation, generation, "repeated invalidation is not another change");
      const rebuilt = await projectProblemNeeds(
        f.db,
        async (_db, problem, cursor, boundary) => {
          assert.equal(cursor, 10);
          assert.equal(boundary, undefined);
          return page(problem, cursor, { count: 1 });
        },
        { now: () => NOW },
      );
      assert.equal(rebuilt.published, 1);
      assert.equal(f.row().published_generation, generation);
      assert.equal(f.row().open_move_weight, 3);
      assert.equal(f.row().published_cursor, 10);
      assert.equal(scientificCursor(), 10);
      assert.equal(f.snapshot(), snapshot + 1);
    } finally {
      f.sql.close();
    }
  });

  test("a completed aggregate includes current nonclaim work and zeroes terminal problems", async () => {
    const f = fixture();
    try {
      const reader: ProblemNeedsPageReader = async (_db, problem, cursor) =>
        page(problem, cursor, { count: 1 });
      f.event("gap.filed", "gap", { object: "G-1" });
      f.event("question.asked", "question", { object: "Q-1" });
      await projectProblemNeeds(f.db, reader, { now: () => NOW });
      assert.equal(f.row().open_move_weight, 6, "one canonical claim plus a gap and a question");
      f.event("gap.closed-by", "gap", { object: "G-1" });
      await projectProblemNeeds(f.db, reader, { now: () => NOW });
      assert.equal(f.row().open_move_weight, 4);
      f.sql.prepare("UPDATE problems SET status='resolved' WHERE id=?").run(PROBLEM_ID);
      const terminal = await projectProblemNeeds(
        f.db,
        async () => {
          throw new Error("terminal problems must not run scientific work");
        },
        { now: () => NOW },
      );
      assert.equal(terminal.published, 1);
      assert.equal(f.row().open_move_weight, 0);
    } finally {
      f.sql.close();
    }
  });

  test("the ranking score and public snapshot roll back together on publication failure", async () => {
    const f = fixture();
    try {
      await projectProblemNeeds(
        f.db,
        async (_db, problem, cursor) => page(problem, cursor, { count: 1 }),
        {
          now: () => NOW,
        },
      );
      const published = f.row();
      const snapshot = f.snapshot();
      f.event("review.created", "review");
      f.sql.exec(`CREATE TRIGGER fail_projection_snapshot BEFORE UPDATE ON public_cursor
        BEGIN SELECT RAISE(ABORT,'FIXTURE_SNAPSHOT_UNAVAILABLE'); END;`);
      const reader: ProblemNeedsPageReader = async (_db, problem, cursor) =>
        page(problem, cursor, { count: 2 });
      assert.equal((await projectProblemNeeds(f.db, reader, { now: () => NOW })).retry, 1);
      assert.equal(f.row().published_generation, published.published_generation);
      assert.equal(f.row().open_move_weight, published.open_move_weight);
      assert.equal(f.snapshot(), snapshot);
      const retryAt = f.row().retry_at;
      f.sql.exec("DROP TRIGGER fail_projection_snapshot");
      assert.equal((await projectProblemNeeds(f.db, reader, { now: () => retryAt })).published, 1);
      assert.equal(f.row().open_move_weight, 6);
      assert.equal(f.snapshot(), snapshot + 1);
    } finally {
      f.sql.close();
    }
  });

  test("one failing problem backs off while another problem can complete", async () => {
    const f = fixture({ problems: ["P-A", "P-B"] });
    try {
      const calls: string[] = [];
      const reader: ProblemNeedsPageReader = async (_db, problem, cursor) => {
        calls.push(problem);
        if (problem === "P-A") throw new Error("fixture scientific storage unavailable");
        return page(problem, cursor, { count: 2 });
      };
      const report = await projectProblemNeeds(f.db, reader, { maxPages: 2, now: () => NOW });
      assert.equal(report.retry, 1);
      assert.equal(report.published, 1);
      assert.deepEqual(calls, ["P-A", "P-B"]);
      assert.equal(f.row("P-A").published_generation, 0);
      assert.ok(f.row("P-A").retry_at > NOW);
      assert.equal(f.row("P-B").open_move_weight, 6);
      assert.equal((await projectProblemNeeds(f.db, reader, { now: () => NOW })).scanned, 0);
      assert.deepEqual(calls, ["P-A", "P-B"]);
      const retryAt = f.row("P-A").retry_at;
      assert.equal(
        (
          await projectProblemNeeds(
            f.db,
            async (_db, problem, cursor) => page(problem, cursor, { count: 1 }),
            { now: () => retryAt },
          )
        ).published,
        1,
      );
      assert.equal(f.row("P-A").attempts, 0);
      assert.equal(f.row("P-A").open_move_weight, 3);
    } finally {
      f.sql.close();
    }
  });

  test("private, unlisted, hidden and off-scope problems do not consume the discovery budget", async () => {
    const excluded = ["P-PRIVATE", "P-UNLISTED", "P-HIDDEN", "P-OFFSCOPE"];
    const f = fixture({ problems: [...excluded, "P-READY"] });
    try {
      f.sql.exec(`UPDATE problems SET status='private-draft' WHERE id='P-PRIVATE';
        UPDATE problems SET unlisted=1 WHERE id='P-UNLISTED';
        INSERT INTO content_controls VALUES('P-HIDDEN','problem',1,'hidden');`);
      const source = f.event("problem.admitted", "problem", {
        problem: "P-OFFSCOPE",
        object: "P-OFFSCOPE",
      });
      f.sql.prepare("INSERT INTO screening_publications VALUES(?,?)").run(
        source,
        JSON.stringify({
          outcome: "allow-with-warning",
          public_action: {
            category: "off-topic",
            action: "published-with-warning",
            notice: "off-scope",
          },
        }),
      );
      const report = await projectProblemNeeds(
        f.db,
        async (_db, problem, cursor) => {
          assert.equal(problem, "P-READY");
          return page(problem, cursor, { count: 1 });
        },
        { maxPages: 1, now: () => NOW },
      );
      assert.equal(report.scanned, 1);
      assert.equal(report.published, 1);
      assert.equal(f.row("P-READY").open_move_weight, 3);
      for (const problem of excluded) assert.equal(f.row(problem).published_generation, 0);
    } finally {
      f.sql.close();
    }
  });

  test("a stalled page backs off before the invocation deadline and leaves room for other work", async () => {
    const f = fixture({ problems: ["P-A", "P-B"] });
    const slow = deferred<ReviewQueueResponse>();
    try {
      const report = await projectProblemNeeds(
        f.db,
        async (_db, problem, cursor) =>
          problem === "P-A" ? slow.promise : page(problem, cursor, { count: 1 }),
        { maxPages: 2, now: () => NOW },
      );
      assert.equal(report.timedOut, false);
      assert.equal(report.retry, 1);
      assert.equal(report.published, 1);
      assert.equal(f.row("P-B").open_move_weight, 3);
      const stopped = f.row("P-A");
      assert.ok(stopped.retry_at > NOW);
      slow.resolve(page("P-A", 10, { count: 1 }));
      await slow.promise;
      await Promise.resolve();
      assert.deepEqual(f.row("P-A"), stopped);
      assert.equal(f.row("P-A").published_generation, 0);
    } finally {
      slow.resolve(page("P-A", 10));
      f.sql.close();
    }
  }, 30_000);

  for (const mismatch of ["global-scope", "unaccounted-prefix"] as const) {
    test(`${mismatch} cannot masquerade as a complete per-problem census`, async () => {
      const f = fixture();
      try {
        const snapshot = f.snapshot();
        const report = await projectProblemNeeds(
          f.db,
          async (_db, problem, cursor) => ({
            ...page(problem, cursor, { count: 1 }),
            ...(mismatch === "global-scope"
              ? { problem: null }
              : { scanned: REVIEW_QUEUE_PAGE_SIZE }),
          }),
          { maxPages: 1, now: () => NOW },
        );
        assert.equal(report.retry, 1);
        assert.equal(report.published, 0);
        assert.equal(f.row().published_generation, 0);
        assert.equal(f.row().build_claim_weight, 0);
        assert.equal(f.snapshot(), snapshot);
      } finally {
        f.sql.close();
      }
    });
  }

  test("a stopped consumer ignores a scientific page that arrives after its deadline", async () => {
    const f = fixture();
    const slow = deferred<ReviewQueueResponse>();
    try {
      const snapshot = f.snapshot();
      const started = performance.now();
      const report = await projectProblemNeeds(f.db, async () => slow.promise, {
        maxPages: 1,
        deadlineMs: 30,
        now: () => NOW,
      });
      assert.equal(report.timedOut, true);
      assert.ok(
        performance.now() - started < 1000,
        "stalled scientific reads have a real deadline",
      );
      const stopped = f.row();
      slow.resolve(page(PROBLEM_ID, 10, { count: 1 }));
      await slow.promise;
      await Promise.resolve();
      assert.deepEqual(f.row(), stopped);
      assert.equal(f.row().published_generation, 0);
      assert.equal(f.snapshot(), snapshot);
    } finally {
      slow.resolve(page(PROBLEM_ID, 10));
      f.sql.close();
    }
  });
});

test("the production wrapper materializes canonical claim needs and current content omissions", async () => {
  const f = await publicationContextFixture();
  try {
    await appendClaimsListFixture(f.db, PROBLEM, 1);
    const read = () =>
      f.sql.prepare("SELECT * FROM problem_open_needs WHERE problem_id=?").get(PROBLEM) as NeedsRow;
    assert.equal((await refreshProblemNeeds(f.db, { now: () => NOW })).published, 1);
    assert.equal(read().open_move_weight, 3);
    assert.equal(read().unavailable_claims, 0);
    f.sql
      .prepare(`INSERT INTO content_controls
        (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
        VALUES('CC-needs-hide',?,'claim','C-1','hidden','operator','privacy','operator','fixture',1,?)`)
      .run(PROBLEM, instant(1));
    assert.equal((await refreshProblemNeeds(f.db, { now: () => NOW })).published, 1);
    assert.equal(read().open_move_weight, 0);
    assert.equal(read().unavailable_claims, 1);
    f.sql
      .prepare(`INSERT INTO content_controls
        (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
        VALUES('CC-needs-restore',?,'claim','C-1','visible','operator','privacy','operator','fixture',2,?)`)
      .run(PROBLEM, instant(2));
    assert.equal((await refreshProblemNeeds(f.db, { now: () => NOW })).published, 1);
    assert.equal(read().open_move_weight, 3);
    assert.equal(read().unavailable_claims, 0);
  } finally {
    f.sql.close();
  }
});
