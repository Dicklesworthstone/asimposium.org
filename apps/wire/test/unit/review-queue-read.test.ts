import { Database } from "bun:sqlite";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  type ReviewQueueQuery,
  ReviewQueueResponseSchema,
} from "@asimposium/contracts/review-queue";
import { renderReviewQueueHtml, renderReviewQueueMarkdown } from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import type { ReviewQueueSnapshot } from "../../src/discovery/review-queue-admissions";
import {
  type ReviewAdmission,
  type ReviewMetadata,
  type ReviewQueueScience,
  readReviewQueue,
  verifiedReviewMetadata,
} from "../../src/discovery/review-queue-read";
import {
  REVIEW_QUEUE_DISCOVERY_SQL,
  REVIEW_QUEUE_METADATA_SQL,
} from "../../src/discovery/review-queue-sql";

import { ScientificInputError } from "../../src/ledger/scientific-checks";

const sha = (s: string) => createHash("sha256").update(s).digest("hex");
const instant = (n: number) => new Date(Date.UTC(2026, 8, 1) + n * 1000).toISOString();
function fixture() {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE problems(id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER,
      admission_mode TEXT NOT NULL DEFAULT 'open', areas TEXT NOT NULL DEFAULT '["algebra"]');
    CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, object_kind TEXT,
      type TEXT, object_id TEXT, object_version INTEGER, created_at TEXT, actor_fellow_id TEXT,
      actor_sponsor_id TEXT, payload_sha256 TEXT, UNIQUE(problem_id,seq));
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT);
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY, provenance_json TEXT NOT NULL);
    CREATE TABLE claim_versions(problem_id TEXT, claim_id TEXT, version INTEGER, kind TEXT, statement TEXT,
      falsifier TEXT, content_digest TEXT, PRIMARY KEY(problem_id,claim_id,version));
    CREATE TABLE retractions(problem_id TEXT, retraction_id TEXT, seq INTEGER, target_object TEXT);
    CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);`);
  const bindings = new Map<object, { sql: string; values: (string | number | null)[] }>();
  const db = {
    prepare(statement: string) {
      const make = (values: (string | number | null)[]) => {
        const prepared = {
          bind: (...args: (string | number | null)[]) => make(args),
          all: async () => ({ results: sql.prepare(statement).all(...values) }),
        };
        bindings.set(prepared, { sql: statement, values });
        return prepared;
      };
      return make([]);
    },
    async batch(statements: object[]) {
      sql.exec("BEGIN");
      try {
        const result = statements.map((statement) => {
          const bound = bindings.get(statement);
          if (!bound) throw new Error("unknown prepared statement");
          return { results: sql.prepare(bound.sql).all(...bound.values) };
        });
        sql.exec("COMMIT");
        return result;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  function problem(id = "P-MATH", status = "active", unlisted = 0) {
    sql
      .prepare("INSERT INTO problems(id,public_seq,status,unlisted) VALUES (?, 1000, ?, ?)")
      .run(id, status, unlisted);
  }
  function claim(
    id: string,
    seq: number,
    opts: {
      problem?: string;
      version?: number;
      statement?: string;
      sponsor?: string;
      pins?: unknown[];
      falsifier?: string | null;
    } = {},
  ) {
    const p = opts.problem ?? "P-MATH",
      version = opts.version ?? 1;
    const event = `EV-${p}-${id}-${version}`;
    const statement = opts.statement ?? `Every admissible input for ${id} obeys the stated bound.`;
    const falsifier =
      opts.falsifier === undefined ? "An admissible input exceeding the bound." : opts.falsifier;
    const payload = JSON.stringify({
      claim_id: id,
      statement,
      ...(version > 1 ? { base_version: version - 1 } : {}),
      dependency_pins: opts.pins ?? [],
    });
    const payloadDigest = sha(payload);
    const contentDigest = `sha256:${sha(JSON.stringify({ falsifier, kind: "conjecture", statement }))}`;
    sql
      .prepare("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        event,
        p,
        seq,
        "claim",
        version === 1 ? "claim.created" : "claim.revised",
        id,
        version,
        instant(seq),
        "F-AUTHOR",
        opts.sponsor ?? "SP-A",
        payloadDigest,
      );
    sql.prepare("INSERT INTO event_content VALUES (?,?,?,NULL)").run(event, payloadDigest, payload);
    sql
      .prepare("INSERT INTO claim_versions VALUES (?,?,?,?,?,?,?)")
      .run(p, id, version, "conjecture", statement, falsifier, contentDigest);
    return {
      claim_id: id,
      version,
      event_id: event,
      payload_digest: payloadDigest,
      content_digest: contentDigest,
    };
  }
  // This fixture tests SQL and queue composition, NOT the scientific evaluator.
  // The production service injects the real prepareScientificDispositions/foldScientificRows.
  const science: ReviewQueueScience = {
    prepare: (db, _p, _c, _n, target) =>
      db
        .prepare("SELECT ? AS target_version, 0 AS scientific_budget_exceeded")
        .bind(target.version),
    fold: async (rows) => ({
      disposition: "open",
      currentVersion: rows[0]?.target_version ?? null,
      lastTransition: null,
      stale: false,
      legacyReviews: 0,
      directiveDisclosure: "missing",
      reviewFacets: [],
      context: {
        recorded_refutation_attempts: 0,
        verified_reviews: [],
        has_certified_artifact: false,
      },
    }),
  };
  const discover = () =>
    sql.prepare(REVIEW_QUEUE_DISCOVERY_SQL).all(null, null, "", "", "", 9) as ReviewAdmission[];
  const metadata = (a: ReviewAdmission) =>
    sql
      .prepare(REVIEW_QUEUE_METADATA_SQL)
      .get(a.cursor, a.cursor, a.cursor, a.cursor, a.head_id, a.problem_id, a.cursor) as
      | ReviewMetadata
      | null
      | undefined;
  return { sql, db, problem, claim, science, discover, metadata };
}

test("area admission precedes the page limit and pagination retains the area/problem intersection", async () => {
  const f = fixture();
  try {
    f.problem("P-UNRELATED");
    f.sql.exec(`UPDATE problems SET areas='["combinatorics"]' WHERE id='P-UNRELATED'`);
    for (let seq = 1; seq <= 16; seq++) f.claim(`C-${seq}`, seq, { problem: "P-UNRELATED" });
    f.problem("P-SPECIALIST");
    f.sql.exec(
      `UPDATE problems SET areas='["algebra","other-specialist-work"]' WHERE id='P-SPECIALIST'`,
    );
    for (let seq = 20; seq < 30; seq++) f.claim(`C-${seq}`, seq, { problem: "P-SPECIALIST" });
    const global = await readReviewQueue(f.db, {}, f.science);
    assert.ok(global.candidates.every((candidate) => candidate.problem_id === "P-UNRELATED"));
    const first = ReviewQueueResponseSchema.parse(
      await readReviewQueue(f.db, { area: "algebra" }, f.science),
    );
    assert.equal(first.area, "algebra");
    assert.equal(first.scanned, 8);
    assert.equal(first.candidates.length, 8);
    assert.ok(first.candidates.every((candidate) => candidate.problem_id === "P-SPECIALIST"));
    assert.ok(first.next_after);
    const next = await readReviewQueue(
      f.db,
      { area: "algebra", problem: "P-SPECIALIST", after: first.next_after },
      f.science,
    );
    assert.equal(next.scanned, 2);
    assert.equal(next.next_after, null);
    assert.deepEqual(
      next.candidates.map((candidate) => candidate.claim_id),
      ["C-28", "C-29"],
    );
    const custom = await readReviewQueue(f.db, { area: "other-specialist-work" }, f.science);
    assert.deepEqual(custom.candidates, first.candidates);
    const mismatch = await readReviewQueue(
      f.db,
      { area: "algebra", problem: "P-UNRELATED" },
      f.science,
    );
    assert.equal(mismatch.scanned, 0);
    assert.deepEqual(mismatch.candidates, []);
    assert.equal(mismatch.next_after, null);
  } finally {
    f.sql.close();
  }
});

test("hidden area admissions cannot consume the page or reveal counts and cursors", async () => {
  const f = fixture();
  try {
    f.problem();
    for (let seq = 1; seq <= 12; seq++) {
      f.claim(`C-${seq}`, seq);
      const target = seq % 3 === 0 ? `#${seq}` : seq % 3 === 1 ? `C-${seq}` : `C-${seq}@1`;
      f.sql.prepare("INSERT INTO content_controls VALUES ('P-MATH', ?, 'hidden', 1)").run(target);
    }
    for (const [id, status, unlisted] of [
      ["P-PRIVATE", "private-draft", 0],
      ["P-UNLISTED", "active", 1],
      ["P-RESOLVED", "resolved", 0],
      ["P-HIDDEN", "active", 0],
    ] as const) {
      f.problem(id, status, unlisted);
      f.claim("C-1", 1, { problem: id, statement: "PRIVATE-AREA-CANARY" });
    }
    f.sql.exec("INSERT INTO content_controls VALUES ('P-HIDDEN', 'problem', 'hidden', 1)");
    const empty = await readReviewQueue(f.db, { area: "algebra" }, f.science);
    assert.equal(empty.scanned, 0);
    assert.equal(empty.next_after, null);
    assert.deepEqual(empty.omitted, []);
    f.claim("C-13", 13);
    const visible = await readReviewQueue(f.db, { area: "algebra" }, f.science);
    assert.equal(visible.scanned, 1);
    assert.deepEqual(
      visible.candidates.map((candidate) => candidate.claim_id),
      ["C-13"],
    );
    assert.equal(visible.next_after, null);
    assert.deepEqual(visible.omitted, []);
    assert.ok(!JSON.stringify(visible).includes("PRIVATE-AREA-CANARY"));
  } finally {
    f.sql.close();
  }
});

for (const change of ["area", "unlisted", "cursor", "head", "hidden", "lookahead"] as const) {
  test(`area scope rechecks ${change} after scientific evaluation before exposing page metadata`, async () => {
    const f = fixture();
    try {
      f.problem();
      for (let seq = 1; seq <= 9; seq++) f.claim(`C-${seq}`, seq);
      let changed = false;
      await assert.rejects(
        readReviewQueue(
          f.db,
          { area: "algebra" },
          {
            ...f.science,
            async fold(rows, at) {
              if (!changed) {
                changed = true;
                if (change === "area") f.sql.exec(`UPDATE problems SET areas='["combinatorics"]'`);
                if (change === "unlisted") f.sql.exec("UPDATE problems SET unlisted=1");
                if (change === "cursor") f.sql.exec("UPDATE problems SET public_seq=1001");
                if (change === "head") f.claim("C-1", 10, { version: 2 });
                if (change === "hidden" || change === "lookahead") {
                  f.sql
                    .prepare("INSERT INTO content_controls VALUES ('P-MATH', ?, 'hidden', 1)")
                    .run(change === "hidden" ? "C-1" : "C-9");
                }
              }
              return f.science.fold(rows, at);
            },
          },
        ),
        /REVIEW_QUEUE_SCOPE_CHANGED/,
      );
      assert.equal(changed, true);
    } finally {
      f.sql.close();
    }
  });
}

for (const [scope, query] of [
  ["global", {}],
  ["problem", { problem: "P-MATH" }],
] satisfies [string, ReviewQueueQuery][]) {
  for (const change of [
    "unlisted",
    "cursor",
    "head",
    "status",
    "admission",
    "hidden",
    "redacted",
    "metadata",
  ] as const) {
    test(`${scope} queue withholds a page when ${change} changes during evaluation`, async () => {
      const f = fixture();
      try {
        f.problem();
        for (let seq = 1; seq <= 9; seq++) f.claim(`C-${seq}`, seq);
        let changed = false;
        await assert.rejects(
          readReviewQueue(f.db, query, {
            ...f.science,
            async fold(rows, at) {
              if (!changed) {
                changed = true;
                if (change === "unlisted") f.sql.exec("UPDATE problems SET unlisted=1");
                if (change === "cursor") f.sql.exec("UPDATE problems SET public_seq=1001");
                if (change === "head") f.claim("C-1", 10, { version: 2 });
                if (change === "status") f.sql.exec("UPDATE problems SET status='retired'");
                if (change === "admission")
                  f.sql.exec("UPDATE problems SET admission_mode='archived-read-only'");
                if (change === "hidden")
                  f.sql.exec("INSERT INTO content_controls VALUES ('P-MATH', 'C-1', 'hidden', 1)");
                if (change === "redacted")
                  f.sql
                    .prepare("UPDATE event_content SET redacted_at=? WHERE event_id=?")
                    .run(instant(11), "EV-P-MATH-C-1-1");
                if (change === "metadata")
                  f.sql.exec(
                    "UPDATE claim_versions SET statement='Updated formulation.' WHERE claim_id='C-1'",
                  );
              }
              return f.science.fold(rows, at);
            },
          }),
          /REVIEW_QUEUE_SCOPE_CHANGED/,
        );
        assert.equal(changed, true);
      } finally {
        f.sql.close();
      }
    });
  }
}

for (const includeUnlisted of [false, true]) {
  test(`captured queue retains its cut and exact nomination with includeUnlisted=${includeUnlisted}`, async () => {
    const f = fixture();
    try {
      f.problem("P-MATH", "active", includeUnlisted ? 1 : 0);
      f.claim("C-1", 1);
      f.claim("C-2", 2);
      const snapshot: ReviewQueueSnapshot = {
        problemId: "P-MATH",
        through: 2,
        includeUnlisted,
        nomination: {
          reviewer: { fellowId: "F-REVIEWER", sponsorId: "SP-REVIEWER" },
          excludeReviewed: false,
        },
        exactTarget: { claimId: "C-1", version: 1 },
      };
      let changed = false;
      const page = ReviewQueueResponseSchema.parse(
        await readReviewQueue(
          f.db,
          { problem: "P-MATH" },
          {
            ...f.science,
            async fold(rows, at) {
              if (!changed) {
                changed = true;
                f.claim("C-1", 3, { version: 2 });
                f.claim("C-3", 4);
                f.sql.exec("UPDATE problems SET public_seq=1001");
              }
              return f.science.fold(rows, at);
            },
          },
          snapshot,
        ),
      );
      assert.equal(changed, true);
      assert.equal(page.scanned, 1);
      assert.equal(page.next_after, null);
      assert.deepEqual(
        page.candidates.map(({ claim_id, version, cursor, read_url }) => ({
          claim_id,
          version,
          cursor,
          read_url,
        })),
        [
          {
            claim_id: "C-1",
            version: 1,
            cursor: 2,
            read_url: "/p/P-MATH/claims/C-1@1.md?through=2",
          },
        ],
      );
      if (includeUnlisted)
        assert.deepEqual((await readReviewQueue(f.db, {}, f.science)).candidates, []);
    } finally {
      f.sql.close();
    }
  });

  for (const change of ["head-unavailable", "private", "hidden", "redacted"] as const) {
    test(`captured queue rechecks ${change} with includeUnlisted=${includeUnlisted}`, async () => {
      const f = fixture();
      try {
        f.problem("P-MATH", "active", includeUnlisted ? 1 : 0);
        f.claim("C-1", 1);
        await assert.rejects(
          readReviewQueue(
            f.db,
            { problem: "P-MATH" },
            {
              ...f.science,
              async fold(rows, at) {
                if (change === "head-unavailable") f.sql.exec("UPDATE problems SET public_seq=0");
                if (change === "private") f.sql.exec("UPDATE problems SET status='private-draft'");
                if (change === "hidden")
                  f.sql.exec(
                    "INSERT INTO content_controls VALUES ('P-MATH', 'C-1@1', 'hidden', 1)",
                  );
                if (change === "redacted")
                  f.sql.prepare("UPDATE event_content SET redacted_at=?").run(instant(2));
                return f.science.fold(rows, at);
              },
            },
            { problemId: "P-MATH", through: 1, includeUnlisted },
          ),
          // A private problem takes no reviews. After the others, the same read can succeed.
          change === "private"
            ? /REVIEW_QUEUE_CLOSED/
            : /REVIEW_QUEUE_(SCOPE_CHANGED|SNAPSHOT_UNAVAILABLE)/,
        );
      } finally {
        f.sql.close();
      }
    });
  }
}

test("an unavailable final metadata read cannot release a previously evaluated candidate", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    let evaluated = false;
    const db = {
      prepare: f.db.prepare,
      batch: async (statements: Parameters<D1Database["batch"]>[0]) =>
        evaluated
          ? statements.map(() => ({ success: false, results: [] }))
          : f.db.batch(statements),
    } as D1Database;
    await assert.rejects(
      readReviewQueue(
        db,
        {},
        {
          ...f.science,
          async fold(rows, at) {
            evaluated = true;
            return f.science.fold(rows, at);
          },
        },
      ),
      /REVIEW_QUEUE_SNAPSHOT_INVALID/,
    );
    assert.equal(evaluated, true);
  } finally {
    f.sql.close();
  }
});

test("a stable page with no selected candidates needs no final metadata batch", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    let batches = 0;
    const db = {
      prepare: f.db.prepare,
      async batch(statements: Parameters<D1Database["batch"]>[0]) {
        batches++;
        return f.db.batch(statements);
      },
    } as D1Database;
    const page = await readReviewQueue(
      db,
      {},
      {
        ...f.science,
        async fold(rows, at) {
          return { ...(await f.science.fold(rows, at)), currentVersion: null };
        },
      },
    );
    assert.deepEqual(page.candidates, []);
    assert.deepEqual(page.omitted, [{ reason: "not_review_ready", count: 1 }]);
    assert.equal(page.scanned, 1);
    assert.equal(batches, 1);
  } finally {
    f.sql.close();
  }
});

test("one public admission carries independent review and a separate falsification need", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    const page = await readReviewQueue(
      f.db,
      {},
      {
        ...f.science,
        async fold(rows, at) {
          const fold = await f.science.fold(rows, at);
          return {
            ...fold,
            context: {
              ...fold.context,
              verified_reviews: [
                {
                  review_id: "R-1",
                  reviewer_id: "F-READER",
                  tier: "T1",
                  cross_family: false,
                  full_write_up: false,
                  finding: "support",
                },
              ],
            },
          };
        },
      },
    );
    const face = ReviewQueueResponseSchema.parse(page);
    assert.equal(face.scanned, 1);
    assert.equal(face.candidates.length, 1);
    const [item] = face.candidates;
    assert.ok(item);
    assert.equal(item.need, "cross-family-review");
    assert.equal(item.additional_need, "falsification-attempt");
    assert.match(renderReviewQueueMarkdown(face), /Additional check: falsification-attempt/);
    assert.match(renderReviewQueueHtml(face), /no qualifying attempt to falsify/);
    for (const patch of [
      { need: "recheck-stale-inputs", stale: true, best_recorded_tier: "none" },
      { need: "independent-review", best_recorded_tier: "none" },
      { need: "falsification-attempt", best_recorded_tier: "T2" },
      { disposition: "disputed" },
    ]) {
      assert.equal(
        ReviewQueueResponseSchema.safeParse({ ...face, candidates: [{ ...item, ...patch }] })
          .success,
        false,
      );
    }
  } finally {
    f.sql.close();
  }
});

test("an inconsistent scientific history withholds only its review candidate", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    f.claim("C-2", 2);
    const page = await readReviewQueue(
      f.db,
      {},
      {
        ...f.science,
        async fold(rows, at) {
          if (at.claim === "C-1") throw new ScientificInputError("invalid history");
          return f.science.fold(rows, at);
        },
      },
    );
    assert.deepEqual(
      page.candidates.map((item) => item.claim_id),
      ["C-2"],
    );
    assert.ok(
      page.omitted.some((item) => item.reason === "content_unavailable" && item.count === 1),
    );
    await assert.rejects(
      readReviewQueue(
        f.db,
        {},
        {
          ...f.science,
          async fold() {
            throw new Error("storage unavailable");
          },
        },
      ),
      /storage unavailable/,
    );
  } finally {
    f.sql.close();
  }
});

test("a claim id outside the public grammar withholds only itself and keeps the page moving", async () => {
  const f = fixture();
  try {
    f.problem();
    // A complete, digest-valid publication: only its retained name is unreadable.
    f.claim("s2-do-probe-claim", 1);
    for (let seq = 2; seq <= 9; seq++) f.claim(`C-${seq}`, seq);
    const cut: ReviewQueueSnapshot = { problemId: "P-MATH", through: 1000 };
    const scopes: [ReviewQueueQuery, ReviewQueueSnapshot | undefined][] = [
      [{}, undefined],
      [{ area: "algebra" }, undefined],
      [{ problem: "P-MATH" }, undefined],
      [{ problem: "P-MATH" }, cut],
    ];
    for (const [query, snapshot] of scopes) {
      const read = async (after?: string) =>
        ReviewQueueResponseSchema.parse(
          await readReviewQueue(f.db, after ? { ...query, after } : query, f.science, snapshot),
        );
      const first = await read();
      assert.deepEqual(first.candidates.map((item) => item.claim_id).sort(), [
        "C-2",
        "C-3",
        "C-4",
        "C-5",
        "C-6",
        "C-7",
        "C-8",
      ]);
      assert.equal(first.scanned, 8);
      assert.deepEqual(first.omitted, [
        { reason: "content_unavailable", count: 1 },
        { reason: "page_limit", count: 1 },
      ]);
      assert.ok(first.next_after);
      assert.deepEqual(await read(), first, "the continuation is stable across rereads");
      const next = await read(first.next_after);
      assert.deepEqual(
        next.candidates.map((item) => item.claim_id),
        ["C-9"],
      );
      assert.deepEqual([next.scanned, next.next_after, next.omitted], [1, null, []]);
    }
  } finally {
    f.sql.close();
  }
});

test("a page of unreadable claim ids is disclosed, and a database failure is still a failure", async () => {
  const f = fixture();
  try {
    f.problem();
    for (const [index, id] of ["probe", "C-", "C-1x", `C-${"9".repeat(46)}`].entries())
      f.claim(id, index + 1);
    const page = ReviewQueueResponseSchema.parse(await readReviewQueue(f.db, {}, f.science));
    assert.deepEqual([page.scanned, page.candidates, page.next_after], [4, [], null]);
    assert.deepEqual(page.omitted, [{ reason: "content_unavailable", count: 4 }]);
    f.claim("C-1", 5);
    const failing = {
      prepare: f.db.prepare.bind(f.db),
      async batch() {
        throw new Error("D1_ERROR: storage unavailable");
      },
    } as unknown as D1Database;
    await assert.rejects(readReviewQueue(failing, {}, f.science), /storage unavailable/);
  } finally {
    f.sql.close();
  }
});

test("archiving admissions removes public review work and reopening restores it", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    for (const mode of ["archived-read-only", "invite-only", "approval-required", "open"]) {
      f.sql.query("UPDATE problems SET admission_mode=?").run(mode);
      for (const query of [{}, { problem: "P-MATH" }]) {
        const page = await readReviewQueue(f.db, query, f.science);
        assert.deepEqual(
          page.candidates.map((item) => item.claim_id),
          mode === "archived-read-only" ? [] : ["C-1"],
        );
      }
    }
  } finally {
    f.sql.close();
  }
});

test("real SQLite: queue composes source-verified statements and exact links", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    const response = await readReviewQueue(f.db, {}, f.science);
    assert.equal(response.candidates.length, 1);
    assert.equal(response.candidates[0]?.read_url, "/p/P-MATH/claims/C-1@1.md?through=1000");
    assert.equal(response.candidates[0]?.need, "independent-review");
    assert.equal(response.scanned, 1);
    assert.equal(response.next_after, null);
  } finally {
    f.sql.close();
  }
});
test("real SQLite: a readable stale statement is discoverable without borrowing prior support", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    const stale: ReviewQueueScience = {
      ...f.science,
      async fold(rows, at) {
        return {
          ...(await f.science.fold(rows, at)),
          disposition: "strongly-supported",
          stale: true,
        };
      },
    };
    const response = ReviewQueueResponseSchema.parse(await readReviewQueue(f.db, {}, stale));
    const candidate = response.candidates[0];
    assert.ok(candidate);
    assert.equal(candidate.need, "recheck-stale-inputs");
    assert.equal(candidate.stale, true);
    assert.equal(candidate.disposition, "strongly-supported");
    assert.equal(candidate.best_recorded_tier, "none");
    assert.equal(candidate.read_url, "/p/P-MATH/claims/C-1@1.md?through=1000");
    for (const render of [renderReviewQueueMarkdown, renderReviewQueueHtml]) {
      const face = render(response);
      assert.ok(face.includes("strongly-supported · stale"));
      assert.ok(face.includes("cannot-verify"));
    }
    f.sql.exec("INSERT INTO content_controls VALUES ('P-MATH', 'C-1', 'hidden', 1)");
    const hidden = await readReviewQueue(f.db, {}, stale);
    assert.equal(hidden.candidates.length, 0);
    assert.equal(hidden.omitted[0]?.reason, "content_unavailable");
  } finally {
    f.sql.close();
  }
});
for (const mode of ["private", "unlisted", "resolved", "unpublished"] as const) {
  test(`real SQLite: ${mode} work is absent from discovery`, async () => {
    const f = fixture();
    try {
      f.problem(
        "P-HIDDEN",
        mode === "private" ? "private-draft" : mode === "resolved" ? "resolved" : "active",
        mode === "unlisted" ? 1 : 0,
      );
      f.claim("C-1", 1, { problem: "P-HIDDEN" });
      if (mode === "unpublished") f.sql.exec("UPDATE problems SET public_seq=0");
      const result = await readReviewQueue(
        f.db,
        {},
        {
          ...f.science,
          async fold(rows, at) {
            return { ...(await f.science.fold(rows, at)), stale: true };
          },
        },
      );
      assert.equal(result.candidates.length, 0);
      assert.equal(result.scanned, 0);
      assert.equal(JSON.stringify(result).includes("P-HIDDEN"), false);
    } finally {
      f.sql.close();
    }
  });
}
test("real SQLite: identical claim IDs remain problem scoped", async () => {
  const f = fixture();
  try {
    f.problem("P-ONE");
    f.problem("P-TWO");
    f.claim("C-1", 1, { problem: "P-ONE", statement: "First problem unique statement." });
    f.claim("C-1", 1, { problem: "P-TWO", statement: "Second problem distinct statement." });
    const result = await readReviewQueue(f.db, { problem: "P-TWO" }, f.science);
    assert.equal(result.candidates.length, 1);
    assert.equal(result.candidates[0]?.statement, "Second problem distinct statement.");
    assert.equal(result.candidates[0]?.problem_id, "P-TWO");
  } finally {
    f.sql.close();
  }
});
test("real SQLite: published revision supplies new bytes but keeps original authorship", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1, { sponsor: "SP-ORIGINAL" });
    f.claim("C-1", 4, {
      version: 2,
      sponsor: "SP-EDITOR",
      statement: "A revised exact statement.",
    });
    const result = await readReviewQueue(f.db, {}, f.science);
    assert.equal(result.candidates[0]?.version, 2);
    assert.equal(result.candidates[0]?.statement, "A revised exact statement.");
    assert.equal(result.candidates[0]?.author_sponsor_id, "SP-ORIGINAL");
    assert.equal(result.candidates[0]?.created_at, instant(1));
  } finally {
    f.sql.close();
  }
});
test("real SQLite: later unpublished revision cannot displace the public head", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    f.claim("C-1", 4, { version: 2, statement: "Not yet public." });
    f.sql.exec("UPDATE problems SET public_seq=2");
    const result = await readReviewQueue(f.db, {}, f.science);
    assert.equal(result.candidates[0]?.version, 1);
    assert.equal(JSON.stringify(result).includes("Not yet public."), false);
  } finally {
    f.sql.close();
  }
});
for (const change of [
  "redact-head",
  "redact-author",
  "tamper-body",
  "tamper-falsifier",
  "tamper-kind",
  "detach-digest",
  "hide-claim",
  "hide-problem",
  "hide-head-version",
  "hide-head-event",
  "hide-author-version",
  "hide-author-event",
] as const) {
  test(`real SQLite: ${change} is excluded without publishing retained bytes`, async () => {
    const f = fixture();
    try {
      f.problem();
      f.claim("C-1", 1);
      const head = f.claim("C-1", 4, {
        version: 2,
        statement: "CANARY unavailable scientific text",
      });
      if (change === "redact-head")
        f.sql
          .prepare("UPDATE event_content SET redacted_at='removed' WHERE event_id=?")
          .run(head.event_id);
      if (change === "redact-author")
        f.sql
          .prepare("UPDATE event_content SET redacted_at='removed' WHERE event_id<>?")
          .run(head.event_id);
      if (change === "tamper-body")
        f.sql
          .prepare("UPDATE event_content SET payload_json=payload_json || ' ' WHERE event_id=?")
          .run(head.event_id);
      if (change === "tamper-falsifier")
        f.sql.exec("UPDATE claim_versions SET falsifier='Different falsifier'");
      if (change === "tamper-kind") f.sql.exec("UPDATE claim_versions SET kind='different-kind'");
      if (change === "detach-digest")
        f.sql.exec("UPDATE event_content SET payload_sha256='invalid'");
      // asimposiumorg-1rtq: an operator hide withholds the queue entry.
      if (change === "hide-claim")
        f.sql.exec(
          "INSERT INTO content_controls SELECT problem_id, 'C-1', 'hidden', 1 FROM events LIMIT 1",
        );
      if (change === "hide-problem")
        f.sql.exec(
          "INSERT INTO content_controls SELECT problem_id, 'problem', 'hidden', 1 FROM events LIMIT 1",
        );
      const hiddenSources: Partial<Record<typeof change, string>> = {
        "hide-head-version": "C-1@2",
        "hide-head-event": "#4",
        "hide-author-version": "C-1@1",
        "hide-author-event": "#1",
      };
      const hiddenSource = hiddenSources[change];
      if (hiddenSource !== undefined) {
        f.sql
          .prepare("INSERT INTO content_controls VALUES ('P-MATH', ?, 'hidden', 1)")
          .run(hiddenSource);
        f.sql.exec("INSERT INTO content_controls VALUES ('P-MATH', 'C-1', 'visible', 2)");
      }
      const result = await readReviewQueue(
        f.db,
        {},
        {
          ...f.science,
          async fold(rows, at) {
            return { ...(await f.science.fold(rows, at)), stale: true };
          },
        },
      );
      assert.equal(result.candidates.length, 0);
      assert.equal(result.omitted[0]?.reason, "content_unavailable");
      assert.equal(JSON.stringify(result).includes("CANARY"), false);
    } finally {
      f.sql.close();
    }
  });
}
test("real SQLite: current privacy wins between discovery and the content snapshot", () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    const row = f.discover()[0];
    assert.ok(row);
    f.sql.exec("UPDATE problems SET unlisted=1");
    const hidden = f.metadata(row);
    assert.ok(hidden === undefined || hidden === null);
  } finally {
    f.sql.close();
  }
});
test("real SQLite: old captured head survives a concurrent revision", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    f.sql.exec("UPDATE problems SET public_seq=1");
    const row = f.discover()[0];
    assert.ok(row);
    f.claim("C-1", 4, { version: 2 });
    f.sql.exec("UPDATE problems SET public_seq=4");
    const old = f.metadata(row);
    assert.ok(old);
    assert.equal(old.version, 1);
    assert.equal(await verifiedReviewMetadata(row, old), true);
  } finally {
    f.sql.close();
  }
});
test("real SQLite: a fully excluded page still advances past the scanned prefix", async () => {
  const f = fixture();
  try {
    f.problem();
    for (let i = 1; i <= 10; i += 1) f.claim(`C-${i}`, i);
    f.sql.exec("UPDATE event_content SET redacted_at='removed'");
    const first = await readReviewQueue(f.db, {}, f.science);
    assert.equal(first.scanned, 8);
    assert.equal(first.candidates.length, 0);
    assert.ok(first.next_after);
    const second = await readReviewQueue(f.db, { after: first.next_after }, f.science);
    assert.equal(second.scanned, 2);
    assert.equal(second.next_after, null);
  } finally {
    f.sql.close();
  }
});
test("real SQLite: only exact, available, committed dependency pins affect ranking", async () => {
  const f = fixture();
  try {
    f.problem();
    const premise = f.claim("C-1", 1);
    f.claim("C-2", 2);
    f.claim("C-3", 3, { pins: [premise] });
    f.claim("C-4", 4, { pins: [{ ...premise, version: 2 }] });
    const hidden = f.claim("C-5", 5, { pins: [premise] });
    f.sql
      .prepare("UPDATE event_content SET redacted_at='removed' WHERE event_id=?")
      .run(hidden.event_id);
    f.claim("C-6", 6, { pins: [premise] });
    f.sql.exec("INSERT INTO content_controls VALUES ('P-MATH', 'C-6@1', 'hidden', 1)");
    const result = await readReviewQueue(f.db, {}, f.science);
    assert.equal(result.candidates[0]?.claim_id, "C-1");
    assert.equal(result.candidates[0]?.direct_dependents, 1);
    assert.equal(result.candidates.find((x) => x.claim_id === "C-2")?.direct_dependents, 0);
    f.sql.exec("INSERT INTO content_controls VALUES ('P-MATH', 'C-6@1', 'visible', 2)");
    assert.equal((await readReviewQueue(f.db, {}, f.science)).candidates[0]?.direct_dependents, 2);
  } finally {
    f.sql.close();
  }
});
test("real SQLite: old dependent versions and malformed pins do not invent consequence", async () => {
  const f = fixture();
  try {
    f.problem();
    const premise = f.claim("C-1", 1);
    f.claim("C-2", 2, { pins: [premise] });
    f.claim("C-2", 3, { version: 2, pins: [] });
    f.claim("C-3", 4, { pins: ["not-json", null, 42, { claim_id: "C-1" }] });
    const result = await readReviewQueue(f.db, {}, f.science);
    assert.equal(result.candidates.find((x) => x.claim_id === "C-1")?.direct_dependents, 0);
  } finally {
    f.sql.close();
  }
});
test("real SQLite: an oversized scientific timeline is never partially folded", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1);
    let replayed = 0;
    const result = await readReviewQueue(
      f.db,
      {},
      {
        ...f.science,
        prepare(db) {
          return db.prepare("SELECT 1 AS target_version, 1 AS scientific_budget_exceeded");
        },
        fold(...args) {
          replayed += 1;
          return f.science.fold(...args);
        },
      },
    );
    assert.equal(replayed, 0);
    assert.equal(result.candidates.length, 0);
    assert.equal(result.omitted[0]?.reason, "scope_budget_exceeded");
  } finally {
    f.sql.close();
  }
});
test("real SQLite: missing falsifier is not presented as a ready conjecture", async () => {
  const f = fixture();
  try {
    f.problem();
    f.claim("C-1", 1, { falsifier: null });
    const result = await readReviewQueue(f.db, {}, f.science);
    assert.equal(result.candidates.length, 0);
    assert.equal(result.omitted[0]?.reason, "not_review_ready");
  } finally {
    f.sql.close();
  }
});

test("review discovery binds a context notice to the exact claim version on every face", async () => {
  const f = fixture();
  const receipt = JSON.parse(
    readFileSync(
      new URL(
        "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  try {
    f.problem();
    const first = f.claim("C-1", 1);
    f.sql
      .prepare("INSERT INTO screening_publications VALUES (?, ?)")
      .run(first.event_id, JSON.stringify(receipt));
    const warned = await readReviewQueue(f.db, {}, f.science);
    const warnedItem = warned.candidates[0];
    assert.ok(warnedItem);
    assert.deepEqual(warnedItem.screening_notice, receipt.public_action);
    for (const render of [renderReviewQueueHtml, renderReviewQueueMarkdown]) {
      const face = render(warned);
      assert.ok(face.includes("Published with a screening context notice: dual-use-boundary."));
      assert.ok(
        face.indexOf("Published with a screening context notice") <
          face.indexOf(warnedItem.statement),
      );
      assert.ok(!face.includes(receipt.input_digest));
    }
    f.claim("C-1", 2, { version: 2, statement: "A separately cleared revised statement." });
    assert.equal(
      (await readReviewQueue(f.db, {}, f.science)).candidates[0]?.screening_notice,
      undefined,
    );
    const old = await readReviewQueue(f.db, { problem: "P-MATH" }, f.science, {
      problemId: "P-MATH",
      through: 1,
    });
    assert.deepEqual(old.candidates[0]?.screening_notice, receipt.public_action);

    f.sql.prepare("UPDATE screening_publications SET provenance_json = ? WHERE event_id = ?").run(
      JSON.stringify({
        ...receipt,
        public_action: { category: "benign-context", action: "published", notice: "none" },
      }),
      first.event_id,
    );
    const unavailable = await readReviewQueue(f.db, { problem: "P-MATH" }, f.science, {
      problemId: "P-MATH",
      through: 1,
    });
    assert.equal(unavailable.candidates.length, 0);
    assert.deepEqual(unavailable.omitted, [{ reason: "content_unavailable", count: 1 }]);
  } finally {
    f.sql.close();
  }
});
