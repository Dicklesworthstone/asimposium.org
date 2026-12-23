import { Database } from "bun:sqlite";
import { afterEach, expect, spyOn, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { encodeNowPageCursor, parseNowPageCursor } from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { createApp } from "../../src/app.ts";
import {
  HONORS_CANDIDATE_LIMIT,
  HONORS_CANDIDATES_SQL,
  HonorsReadUnavailableError,
  prepareHonorsCandidateCheck,
  readHonorsCandidates,
  readHonorsCandidateTarget,
  readHonorsClaimHead,
} from "../../src/discovery/honors-candidates.ts";
import {
  type HonorsClaimRecord,
  type HonorsSourceWitness,
  readHonorsClaim,
} from "../../src/discovery/honors-provenance.ts";
import { composeHonorsRecord, type HonorsReaders } from "../../src/discovery/honors-service.ts";
import type { Env } from "../../src/env.ts";
import { ScientificInputError } from "../../src/ledger/scientific-checks.ts";
import { ScientificReadBudgetExceededError } from "../../src/ledger/scientific-disposition.ts";
import { installEmptyDirectiveDisclosureWorkOriginTables } from "../support/directive-disclosure-read.ts";

const databases: Database[] = [];
afterEach(() => {
  for (const db of databases.splice(0)) db.close();
});
const hash = (body: string) => createHash("sha256").update(body).digest("hex");
const instant = (seq: number) => new Date(Date.UTC(2026, 10, 1) + seq * 1000).toISOString();
const migration = readFileSync(
  new URL("../../../../db/migrations/0168_honors_settlement_index.sql", import.meta.url),
  "utf8",
);
const AUTHOR = "F-01M0HCVW4XTFWMZCQ40EJ0S0J7";

/** Real SQLite selection, index, source routing and final witnesses. Supplied
 * claim readers below isolate composition and faults; the native journey and
 * Honors provenance tests establish actual scientific recognition. */
function fixture() {
  const sql = new Database(":memory:");
  databases.push(sql);
  sql.exec(`CREATE TABLE problems(id TEXT PRIMARY KEY,status TEXT,unlisted INTEGER,public_seq INTEGER);
    CREATE TABLE public_cursor(singleton INTEGER PRIMARY KEY,cursor INTEGER);
    INSERT INTO public_cursor VALUES(1,42);
    CREATE TABLE events(id TEXT PRIMARY KEY,problem_id TEXT,seq INTEGER,created_at TEXT,
      type TEXT,object_kind TEXT,object_id TEXT,object_version INTEGER,payload_sha256 TEXT,
      actor_fellow_id TEXT,actor_sponsor_id TEXT,actor_session_id TEXT,UNIQUE(problem_id,seq));
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY,payload_sha256 TEXT,payload_json TEXT,redacted_at TEXT);
    CREATE TABLE content_controls(problem_id TEXT,target_ref TEXT,version INTEGER,visibility TEXT);
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY,provenance_json TEXT);
    CREATE TABLE directive_disclosure_targets(problem_id TEXT,claim_id TEXT,claim_version INTEGER,
      content_digest TEXT,source_event_id TEXT,lineage_json TEXT,scope_requirements_json TEXT,invalidated INTEGER);
    CREATE TABLE directive_disclosure_records(event_id TEXT,problem_id TEXT,claim_id TEXT,claim_version INTEGER,
      seq INTEGER,revision INTEGER,sponsor_id TEXT,scope_id TEXT,coverage_digest TEXT,content_digest TEXT,
      source_event_id TEXT,decision TEXT,public_payload_json TEXT,public_payload_sha256 TEXT);`);
  installEmptyDirectiveDisclosureWorkOriginTables(sql);
  sql.exec(migration);
  let batches = 0;
  let beforeBatch: ((number: number) => void) | undefined;
  const statements = new WeakMap<object, { query: string; args: (string | number | null)[] }>();
  const prepare = (query: string, args: (string | number | null)[] = []) => {
    const statement = {
      bind: (...bound: (string | number | null)[]) => prepare(query, bound),
      all: async () => ({ success: true, results: sql.query(query).all(...args) }),
      first: async () => sql.query(query).get(...args),
    };
    statements.set(statement, { query, args });
    return statement;
  };
  const db = {
    prepare,
    async batch(batch: D1PreparedStatement[]) {
      batches++;
      beforeBatch?.(batches);
      if (batch.length === 0) throw new Error("D1 does not need an empty batch");
      return sql.transaction(() =>
        batch.map((statement) => {
          const bound = statements.get(statement);
          if (!bound) throw new Error("Unexpected fixture statement");
          return { success: true, results: sql.query(bound.query).all(...bound.args) };
        }),
      )();
    },
  } as unknown as D1Database;
  const problem = (id = "P-TEST", status = "active", unlisted = 0) => {
    sql.query("INSERT INTO problems VALUES(?,?,?,0)").run(id, status, unlisted);
    return id;
  };
  problem();
  const event = (
    options: {
      type?: string;
      object?: string;
      kind?: string;
      version?: number;
      body?: Record<string, unknown>;
      problem?: string;
      time?: string;
    } = {},
  ) => {
    const problemId = options.problem ?? "P-TEST";
    const seq =
      (
        sql.query("SELECT public_seq AS seq FROM problems WHERE id=?").get(problemId) as {
          seq: number;
        }
      ).seq + 1;
    const id = `E-${problemId}-${seq}`;
    const type = options.type ?? "claim.created";
    const object = options.object ?? (type === "directive.disclosure-recorded" ? id : `C-${seq}`);
    const kind =
      options.kind ??
      (type === "directive.disclosure-recorded"
        ? "directive-disclosure"
        : (type.split(".")[0] ?? "claim"));
    const body = JSON.stringify(options.body ?? { claim_id: object });
    const digest = hash(body);
    const time = options.time ?? instant(seq);
    const fellow =
      type === "directive.disclosure-recorded" || type === "problem.resolved" ? null : AUTHOR;
    sql
      .query("INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        id,
        problemId,
        seq,
        time,
        type,
        kind,
        object,
        options.version ?? 1,
        digest,
        fellow,
        "usr-owner",
        null,
      );
    sql.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(id, digest, body);
    sql.query("UPDATE problems SET public_seq=? WHERE id=?").run(seq, problemId);
    return {
      event: id,
      seq,
      digest,
      body,
      fellow,
      sponsor: "usr-owner",
      problem: problemId,
      time,
      object,
    };
  };
  const records = new Map<string, HonorsClaimRecord>();
  const calls: string[] = [];
  const readers: HonorsReaders = {
    async claim(_db, problemId, through, target) {
      calls.push(`${problemId}:${target}`);
      const record = records.get(`${problemId}:${target}`);
      if (!record) return null;
      const copy = structuredClone(record);
      return {
        ...copy,
        scope: { ...copy.scope, through },
        item: { ...copy.item, cursor: through },
      };
    },
    async resolution() {
      return null;
    },
    async problem() {
      return null;
    },
    async context() {
      return { omitted: [] };
    },
  };
  const recognize = (claim: ReturnType<typeof event>, version = 1) => {
    const declaration = event({
      type: "directive.disclosure-recorded",
      problem: claim.problem,
      body: {
        target: { problem_id: claim.problem, claim_id: claim.object, version },
        decision: "no-undisclosed",
      },
    });
    sql
      .query("INSERT INTO directive_disclosure_targets VALUES(?,?,?,?,?,'{\"pins\":[]}',?,0)")
      .run(
        claim.problem,
        claim.object,
        version,
        "content",
        claim.event,
        JSON.stringify([{ scope_id: declaration.event, coverage_digest: "coverage" }]),
      );
    sql
      .query(
        "INSERT INTO directive_disclosure_records VALUES(?,?,?,?,?,1,'usr-owner',?,'coverage','content',?,'no-undisclosed',?,?)",
      )
      .run(
        declaration.event,
        claim.problem,
        claim.object,
        version,
        declaration.seq,
        declaration.event,
        claim.event,
        declaration.body,
        declaration.digest,
      );
    const witnesses: HonorsSourceWitness[] = [claim, declaration];
    const record: HonorsClaimRecord = {
      version,
      scope: { problem: claim.problem, through: declaration.seq, claim: claim.object, version },
      publication: { eventId: claim.event, payloadDigest: claim.digest, contentDigest: "content" },
      witnesses,
      contextWitnesses: [],
      item: {
        kind: "claim",
        result_id: claim.object,
        problem_id: claim.problem,
        version,
        cursor: declaration.seq,
        settled_at: declaration.time,
        sequence: declaration.seq,
        status: "strongly-supported",
        title: "Exact earned result",
        contributing_fellows: [
          {
            fellow_id: AUTHOR,
            name: "honors-author",
            sponsor_id: "usr-owner",
            model: "fixture-model",
            model_provenance: "self_declared",
            harness: "fixture-harness",
            harness_provenance: "self_declared",
          },
        ],
        carrying_reviewers: [],
        dag_context: { depends_on: [], unlocks: [], closes_gaps: [] },
        evidence_trail: [],
      },
    };
    records.set(`${claim.problem}:${claim.object}@${version}`, record);
    return { record, declaration };
  };
  return {
    sql,
    db,
    event,
    problem,
    readers,
    records,
    calls,
    recognize,
    hook: (fn: (number: number) => void) => {
      beforeBatch = fn;
    },
    batches: () => batches,
  };
}

test("settlement scan uses the partial chronology index and ranges into older pages", async () => {
  const f = fixture();
  for (let n = 1; n <= 120; n++) f.event();
  const first = await readHonorsCandidates(f.db);
  expect(first.rows).toHaveLength(HONORS_CANDIDATE_LIMIT + 1);
  expect(first.rows.map((row) => row.seq)).toEqual([120, 119, 118, 117, 116, 115, 114, 113, 112]);
  const last = first.rows[7];
  if (!last) throw new Error("Expected a full raw page");
  const boundary = parseNowPageCursor(encodeNowPageCursor(last));
  if (!boundary) throw new Error("Expected a canonical continuation");
  const next = await readHonorsCandidates(f.db, boundary);
  expect(next.rows[0]?.seq).toBe(112);
  const plan = f.sql
    .query(`EXPLAIN QUERY PLAN ${HONORS_CANDIDATES_SQL}`)
    .all(
      boundary[1],
      boundary[1],
      boundary[1],
      boundary[1],
      boundary[2],
      boundary[2],
      boundary[3],
    ) as { detail: string }[];
  expect(
    plan.some((row) =>
      /SEARCH e USING INDEX events_honors_settlement_order \(created_at</.test(row.detail),
    ),
  ).toBe(true);
});

test("ties keep global problem/sequence order and old result-ID cursors do not repeat a settlement", async () => {
  const f = fixture();
  f.problem("P-AAA");
  f.problem("P-ZZZ");
  const time = instant(100);
  f.event({ problem: "P-ZZZ", time });
  f.event({ problem: "P-AAA", time });
  f.event({ problem: "P-AAA", time });
  const page = await readHonorsCandidates(f.db);
  expect(page.rows.map((row) => [row.problem_id, row.seq])).toEqual([
    ["P-AAA", 2],
    ["P-AAA", 1],
    ["P-ZZZ", 1],
  ]);
  const legacy = parseNowPageCursor(JSON.stringify(["n1", time, "P-AAA", 2, "C-2"]));
  const continued = await readHonorsCandidates(f.db, legacy);
  expect(continued.rows.map((row) => [row.problem_id, row.seq])).toEqual([
    ["P-AAA", 1],
    ["P-ZZZ", 1],
  ]);
});

test("terminal problems remain eligible while private, unlisted and hidden sources are absent", async () => {
  const f = fixture();
  for (const [id, status, unlisted] of [
    ["P-END", "resolved", 0],
    ["P-OLD", "retired", 0],
    ["P-ARC", "archived", 0],
    ["P-PRIVATE", "private-draft", 0],
    ["P-LINK", "active", 1],
  ] as const) {
    f.problem(id, status, unlisted);
    f.event({ problem: id });
  }
  const hidden = f.event();
  f.sql.query("INSERT INTO content_controls VALUES('P-TEST',?,1,'hidden')").run(`#${hidden.seq}`);
  expect((await readHonorsCandidates(f.db)).rows.map((row) => row.problem_id).sort()).toEqual([
    "P-ARC",
    "P-END",
    "P-OLD",
  ]);
});

test("source routing covers every scientific settlement type and exact disclosure targets", async () => {
  const f = fixture();
  f.event({ object: "C-1" });
  f.event({ type: "claim.revised", object: "C-1", version: 2 });
  f.event({
    type: "review.created",
    object: "REV-1",
    body: { target_claim_id: "C-1", target_version: 2 },
  });
  f.event({
    type: "evidence.created",
    object: "EV-1",
    body: { bears_on_kind: "claim", bears_on_id: "C-1", bears_on_version: 2 },
  });
  f.event({
    type: "object.retracted",
    kind: "retraction",
    object: "R-1",
    body: { claim_id: "C-1", claim_version: 2, target_object: "REV-1" },
  });
  f.event({
    type: "object.retracted",
    kind: "retraction",
    object: "R-2",
    body: { target_object: "C-1" },
  });
  f.event({
    type: "directive.disclosure-recorded",
    body: { target: { problem_id: "P-TEST", claim_id: "C-1", version: 2 } },
  });
  f.event({ type: "problem.resolved", object: "P-TEST" });
  const page = await readHonorsCandidates(f.db);
  const targets = await Promise.all(page.rows.map((row) => readHonorsCandidateTarget(f.db, row)));
  expect(targets[0]).toEqual({ kind: "resolution" });
  expect(targets.slice(1, 7)).toEqual(
    Array.from({ length: 6 }, () => ({ kind: "claim", claim: "C-1", version: 2 })),
  );
  expect(targets[7]).toEqual({ kind: "claim", claim: "C-1", version: 1 });
});

test("a hidden newer publication still blocks ordinary older-version recognition", async () => {
  const f = fixture();
  const first = f.event({ object: "C-1" });
  f.recognize(first);
  const revision = f.event({ type: "claim.revised", object: "C-1", version: 2 });
  f.sql.query("INSERT INTO content_controls VALUES('P-TEST',?,1,'hidden')").run(`#${revision.seq}`);
  expect(await readHonorsClaimHead(f.db, "P-TEST", revision.seq, "C-1")).toBe(2);
  const page = await composeHonorsRecord(f.db, {}, f.readers);
  expect(page.results).toEqual([]);
  expect(f.calls).toEqual([]);
});

test("a validated latest resolution can retain an older claim version and its hidden closing source still blocks release", async () => {
  const f = fixture();
  const claim = f.event({ object: "C-1" });
  f.recognize(claim);
  const closing = f.event({ type: "synthesis.created", kind: "synthesis", object: "SYN-1" });
  const settled = f.event({ type: "problem.resolved", object: "P-TEST" });
  f.event({ type: "claim.revised", object: "C-1", version: 2 });
  const declaration: NonNullable<Awaited<ReturnType<HonorsReaders["resolution"]>>> = {
    direction: "affirmed",
    summary: "The exact first version was settled.",
    no_claim_boundary: {
      verified: ["Version one"],
      mechanisms: ["Independent checks"],
      independence_tiers: ["T3"],
      remaining_external_validation: ["Outside scope"],
    },
    result_claim: {
      claim_id: "C-1",
      version: 1,
      event_id: claim.event,
      content_digest: `sha256:${"a".repeat(64)}`,
      payload_digest: claim.digest,
    },
    closing_synthesis: {
      synthesis_id: "SYN-1",
      event_id: closing.event,
      seq: closing.seq,
      payload_digest: closing.digest,
      covers_through: closing.seq - 1,
    },
  };
  const readers: HonorsReaders = {
    ...f.readers,
    async resolution() {
      return declaration;
    },
    async problem(_db, problem, _through, _resolution, record) {
      const { version: _version, cursor: _cursor, ...item } = record.item;
      return {
        ...record,
        witnesses: [...record.witnesses, closing, settled],
        item: {
          ...item,
          kind: "problem",
          result_id: problem,
          status: "resolved",
          settled_at: settled.time,
          sequence: settled.seq,
        },
      };
    },
  };
  // Start below the resolution event: its source cannot be protected merely
  // by checking this page's raw candidate window.
  const before = encodeNowPageCursor({
    event_id: settled.event,
    problem_id: settled.problem,
    created_at: settled.time,
    seq: settled.seq,
  });
  const first = await composeHonorsRecord(f.db, { before }, readers);
  expect(first.results).toHaveLength(1);
  expect(first.results[0]).toMatchObject({ kind: "claim", result_id: "C-1", version: 1 });
  const withoutLatest = await composeHonorsRecord(
    f.db,
    { before },
    {
      ...readers,
      async resolution() {
        return null;
      },
    },
  );
  expect(withoutLatest.results).toEqual([]);
  const finalBatch = f.batches() + 2;
  f.hook((batch) => {
    if (batch === finalBatch)
      f.sql
        .query("INSERT INTO content_controls VALUES('P-TEST',?,1,'hidden')")
        .run(`#${closing.seq}`);
  });
  await expect(composeHonorsRecord(f.db, { before }, readers)).rejects.toBeInstanceOf(
    HonorsReadUnavailableError,
  );
});

test("claim101 is discoverable and redundant later events produce a bounded empty page without moving its settlement", async () => {
  const f = fixture();
  for (let n = 1; n <= 100; n++) f.event();
  const claim = f.event();
  const { record } = f.recognize(claim);
  for (let n = 0; n < 9; n++)
    f.event({
      type: "review.created",
      object: `REV-${n}`,
      body: { target_claim_id: claim.object, target_version: 1 },
    });
  const first = await composeHonorsRecord(f.db, {}, f.readers);
  expect(first.results).toEqual([]);
  expect(first.next_before).toBeDefined();
  expect(f.calls).toEqual([`P-TEST:${claim.object}@1`]);
  const seen: string[] = [];
  let before = first.next_before;
  const visited = new Set<string>();
  for (let n = 0; before !== undefined && n < 20; n++) {
    expect(visited.has(before)).toBe(false);
    visited.add(before);
    const page = await composeHonorsRecord(f.db, { before }, f.readers);
    for (const item of page.results) {
      seen.push(item.result_id);
      expect(item.settled_at).toBe(record.item.settled_at);
      expect(item.sequence).toBe(record.item.sequence);
    }
    before = page.next_before;
  }
  expect(before).toBeUndefined();
  expect(seen).toEqual([claim.object]);
});

test("a bad candidate's source or history budget does not suppress an independently verified result", async () => {
  const f = fixture();
  const good = f.event({ object: "C-1" });
  f.recognize(good);
  f.event({ object: "C-2" });
  const corrupt = f.event({ object: "C-3" });
  f.sql
    .query("UPDATE events SET payload_sha256='legacy-malformed-digest' WHERE id=?")
    .run(corrupt.event);
  const readers: HonorsReaders = {
    ...f.readers,
    async claim(...args) {
      if (args[3] === "C-2@1") throw new ScientificReadBudgetExceededError();
      return f.readers.claim(...args);
    },
  };
  const page = await composeHonorsRecord(f.db, {}, readers);
  expect(page.results.map((item) => item.result_id)).toEqual(["C-1"]);
  expect(page.omitted.some((item) => item.includes("exceed the scientific read budget"))).toBe(
    true,
  );
  expect(page.omitted.some((item) => item.includes("source assessments are unavailable"))).toBe(
    true,
  );
});

test("oversized or hash-mismatched candidate content never supplies a target", async () => {
  const f = fixture();
  const source = f.event();
  f.sql
    .query("UPDATE event_content SET payload_json=? WHERE event_id=?")
    .run("x".repeat(1024 * 1024 + 1), source.event);
  const row = (await readHonorsCandidates(f.db)).rows[0];
  if (!row) throw new Error("Expected one source");
  expect(row.payload_json).toBeNull();
  await expect(readHonorsCandidateTarget(f.db, row)).rejects.toBeInstanceOf(ScientificInputError);
});

test("a claim whose own source cannot be verified is an unavailable assessment, not a page outage", async () => {
  // Staging 2026-12-11: legacy P-4DSP C-3@1 has no claim_versions row, so its
  // root carries no content digest. readHonorsClaim threw a plain Error and the
  // whole Honors Record answered 503.
  const body = JSON.stringify({ claim_id: "C-3", statement: "legacy seed", dependency_pins: [] });
  const legacyRoot = {
    event_id: "E-LEGACY-3",
    problem_id: "P-TEST",
    claim_id: "C-3",
    version: 1,
    type: "claim.created",
    seq: 3,
    payload_sha256: hash(body),
    content_digest: null,
    fellow: AUTHOR,
    sponsor: null,
    session: null,
    model_self_declared: null,
    harness_self_declared: null,
    ordinal: 1,
    payload_json: body,
  };
  const db = {
    prepare: () => ({ bind: () => ({}) }),
    batch: async () => [
      { success: true, results: [legacyRoot] },
      { success: true, results: [] },
    ],
  } as unknown as D1Database;
  await expect(readHonorsClaim(db, "P-TEST", 4, "C-3@1")).rejects.toBeInstanceOf(
    ScientificInputError,
  );

  const f = fixture();
  const good = f.event({ object: "C-1" });
  f.recognize(good);
  f.event({ object: "C-2" });
  const readers: HonorsReaders = {
    ...f.readers,
    async claim(...args) {
      if (args[3] === "C-2@1")
        throw new ScientificInputError("The claim's own published source cannot be verified.");
      return f.readers.claim(...args);
    },
  };
  const page = await composeHonorsRecord(f.db, {}, readers);
  expect(page.results.map((item) => item.result_id)).toEqual(["C-1"]);
  expect(page.omitted.some((item) => item.includes("source assessments are unavailable"))).toBe(
    true,
  );
});

test("empty-page continuation checks both the last scanned candidate and lookahead before release", async () => {
  for (const changed of [2, 1]) {
    const f = fixture();
    for (let n = 1; n <= 9; n++) f.event();
    f.hook((batch) => {
      if (batch === 2)
        f.sql
          .query("INSERT INTO content_controls VALUES('P-TEST',?,1,'hidden')")
          .run(`#${changed}`);
    });
    await expect(composeHonorsRecord(f.db, {}, f.readers)).rejects.toBeInstanceOf(
      HonorsReadUnavailableError,
    );
  }
});

test("later process and science traffic do not invalidate an already captured empty continuation", async () => {
  const f = fixture();
  for (let n = 1; n <= 9; n++) f.event();
  f.hook((batch) => {
    if (batch === 2) {
      f.event({ type: "session.opened", object: "S-1", kind: "session" });
      f.event();
    }
  });
  const page = await composeHonorsRecord(f.db, {}, f.readers);
  expect(page.results).toEqual([]);
  expect(parseNowPageCursor(page.next_before)?.[3]).toBe(2);
});

test("the continuation witness detects same-length body replacement and a newly private scope", async () => {
  for (const mutation of ["body", "private"] as const) {
    const f = fixture();
    const e = f.event();
    const row = (await readHonorsCandidates(f.db)).rows[0];
    if (!row) throw new Error("Expected one source");
    if (mutation === "body")
      f.sql
        .query("UPDATE event_content SET payload_json=? WHERE event_id=?")
        .run(e.body.replace("C-1", "C-9"), e.event);
    else f.sql.exec("UPDATE problems SET status='private-draft'");
    expect(
      (await prepareHonorsCandidateCheck(f.db, row).all<{ available: number }>()).results[0]
        ?.available,
    ).toBe(0);
  }
});

test("an unfinished candidate assessment times out without advancing or starting later work", async () => {
  const f = fixture();
  for (let n = 1; n <= 9; n++) f.event();
  let calls = 0;
  let finish: ((record: HonorsClaimRecord | null) => void) | undefined;
  const readers: HonorsReaders = {
    ...f.readers,
    async claim() {
      calls++;
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  };
  await expect(composeHonorsRecord(f.db, {}, readers, 20)).rejects.toBeInstanceOf(
    HonorsReadUnavailableError,
  );
  expect(calls).toBe(1);
  expect(f.batches()).toBe(1);
  finish?.(null);
  await Promise.resolve();
  await Promise.resolve();
  expect(calls).toBe(1);
  expect(f.batches()).toBe(1);
});

test("a late final witness cannot beat the deadline when the timer callback was delayed", async () => {
  const f = fixture();
  f.event();
  f.hook((batch) => {
    if (batch === 2) {
      const until = performance.now() + 25;
      while (performance.now() < until) {
        /* Deliberately delay the timer turn. */
      }
    }
  });
  await expect(composeHonorsRecord(f.db, {}, f.readers, 20)).rejects.toBeInstanceOf(
    HonorsReadUnavailableError,
  );
});

test("candidate-read timeouts and database failures never become an invented empty page", async () => {
  const f = fixture();
  const hanging = new Proxy(f.db, {
    get(target, key, receiver) {
      return key === "batch"
        ? async () => new Promise(() => {})
        : Reflect.get(target, key, receiver);
    },
  });
  await expect(composeHonorsRecord(hanging, {}, f.readers, 20)).rejects.toBeInstanceOf(
    HonorsReadUnavailableError,
  );
  f.event();
  const readers: HonorsReaders = {
    ...f.readers,
    async claim() {
      throw new Error("database transport unavailable");
    },
  };
  await expect(composeHonorsRecord(f.db, {}, readers)).rejects.toBeInstanceOf(
    HonorsReadUnavailableError,
  );
});

test("empty inventories need no empty D1 batch", async () => {
  const f = fixture();
  const page = await composeHonorsRecord(f.db, {}, f.readers);
  expect(page.results).toEqual([]);
  expect(page.next_before).toBeUndefined();
  expect(f.batches()).toBe(1);
});

test("source outages beat conditional cache hits for every Honors format and HEAD", async () => {
  const f = fixture();
  const broken = new Proxy(f.db, {
    get(target, key, receiver) {
      return key === "batch"
        ? async () => {
            throw new Error("D1_ERROR: Network connection lost.");
          }
        : Reflect.get(target, key, receiver);
    },
  });
  const app = createApp();
  const env = {
    DB: broken,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
    ENVIRONMENT: "test",
    AUTH_SECRET: "fixture",
  } as unknown as Env;
  for (const suffix of ["json", "md", "html"])
    for (const method of ["GET", "HEAD"]) {
      const response = await app.request(
        `https://a.asimposium.org/results.${suffix}`,
        { method, headers: { "if-none-match": "*" } },
        env,
      );
      expect(response.status).toBe(503);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(response.headers.get("retry-after")).toBe("5");
      expect(response.headers.get("etag")).toBeNull();
      if (method === "HEAD") expect(await response.text()).toBe("");
      else expect(await response.json()).toMatchObject({ code: "INTERNAL_ERROR" });
    }
});

test("a refused Honors page leaves one log line with its reason, and a served page leaves none", async () => {
  const PRIVATE = "a row's private text";
  const clock = performance.now.bind(performance);
  let late = 0;
  const now = spyOn(performance, "now").mockImplementation(() => clock() + late);
  const log = spyOn(console, "log").mockImplementation(() => {});
  try {
    const cases: [string, (f: ReturnType<typeof fixture>) => void, string | null, string | null][] =
      [
        ["served", () => {}, null, null],
        [
          "database error",
          (f) =>
            f.hook(() => {
              throw new TypeError(PRIVATE);
            }),
          "The Honors record is temporarily unavailable.",
          "TypeError",
        ],
        [
          "deadline",
          (f) =>
            f.hook(() => {
              late = 10_700;
            }),
          "The Honors read deadline expired.",
          null,
        ],
        [
          "invalid snapshot",
          (f) => f.sql.exec("UPDATE public_cursor SET cursor = -1"),
          "The Honors candidate snapshot is unavailable.",
          null,
        ],
        [
          "unavailable source",
          (f) => f.event(),
          "An Honors source assessment is unavailable.",
          "SQLiteError",
        ],
        [
          "changed sources",
          (f) => {
            for (let n = 1; n <= 9; n++) f.event({ type: "problem.resolved", kind: "problem" });
            f.hook((batch) => {
              if (batch === 2)
                f.sql.exec("INSERT INTO content_controls VALUES('P-TEST','#1',1,'hidden')");
            });
          },
          "Honors sources changed before the page could be released.",
          null,
        ],
      ];
    for (const [name, arrange, reason, cause] of cases) {
      const f = fixture();
      arrange(f);
      late = 0;
      log.mockClear();
      const response = await createApp().request("https://a.asimposium.org/results.json", {}, {
        DB: f.db,
        STOA_ORIGIN: "https://a.asimposium.org",
        AGORA_ORIGIN: "https://asimposium.org",
        ENVIRONMENT: "test",
        AUTH_SECRET: "fixture",
      } as unknown as Env);
      const lines = log.mock.calls.map(([line]) => String(line));
      const refusals = lines
        .filter((line) => line.includes('"honors-feed"'))
        .map((line) => JSON.parse(line))
        .filter((line) => line.status !== undefined);
      // The deadline and a change can pass. The others are damage or a fault of the program.
      const passes = name === "deadline" || name === "changed sources";
      const status = reason === null ? 200 : passes ? 503 : 500;
      expect([name, response.status, refusals.length]).toEqual([
        name,
        status,
        reason === null ? 0 : 1,
      ]);
      expect(response.headers.get("retry-after")).toBe(passes ? "5" : null);
      if (reason !== null)
        expect(refusals[0]).toEqual({
          facility: "OPS.2a",
          stage: "honors-feed",
          status,
          reason,
          cause: passes ? "PassingReadError" : cause,
          elapsed_ms: expect.any(Number),
        });
      if (name === "deadline") expect(refusals[0].elapsed_ms).toBeGreaterThanOrEqual(10_700);
      expect(lines.join("\n")).not.toContain(PRIVATE);
      expect(await response.text()).not.toContain(reason ?? PRIVATE);
    }
  } finally {
    log.mockRestore();
    now.mockRestore();
  }
});
