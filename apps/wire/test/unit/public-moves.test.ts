import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  getMoveTemplate,
  type NextMoveCandidate,
  ProblemGovernanceEventSchema,
  ProblemIdSchema,
  PublicMovesResponseSchema,
  ScreeningPublicationProvenanceSchema,
} from "@asimposium/contracts";
import type { PublicHypothesis } from "@asimposium/contracts/hypotheses";
import {
  REVIEW_QUEUE_BOUNDARY,
  type ReviewQueueItem,
  ReviewQueueQuerySchema,
  type ReviewQueueResponse,
} from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import { createApp } from "../../src/app.ts";
import type { Env } from "../../src/env.ts";
import {
  RETRY_PAGE_SQL,
  type RetryPage,
  type VerifiedDeadEndRetry,
} from "../../src/ledger/dead-end-retries.ts";
import { readPublishedProblemFormulation } from "../../src/ledger/problem-formulation-read.ts";
import { selectNormalizeConflictMove } from "../../src/mega-commands/conflict-moves.ts";
import { ExampleScanEndedError } from "../../src/mega-commands/living-example.ts";
import {
  GLOBAL_MOVE_REFERENCES_SQL,
  loadPublicMoves,
  loadPublicProblemMoves,
  PUBLIC_MOVE_PROBLEM_CONCURRENCY,
  PUBLIC_MOVE_REFERENCES_SQL,
  PUBLIC_MOVE_SELECTOR_CONCURRENCY,
  type PublicMoveSelectors,
} from "../../src/mega-commands/public-moves.ts";
import { loadPublicRetryMove } from "../../src/mega-commands/public-retry-moves.ts";
import { selectSharpenStatementMove } from "../../src/mega-commands/sharpen-moves.ts";
import { selectSynthesizeMove } from "../../src/mega-commands/synthesize-moves.ts";

// Real SQLite scope/control/publication SQL and canonical constructors/rankers.
// Review science is an explicit unit fixture, not a real-binding journey proof.
const opened: Database[] = [];
afterEach(() => {
  for (const db of opened) db.close();
  opened.length = 0;
});
const instant = "2026-09-01T00:00:00.000Z";
const hash = (body: string) => createHash("sha256").update(body).digest("hex");

function fixture() {
  const sqlite = new Database(":memory:");
  opened.push(sqlite);
  sqlite.exec(`
    CREATE TABLE problems(id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER,
      current_statement_version INTEGER, admission_mode TEXT NOT NULL DEFAULT 'open');
    CREATE TABLE problem_statement_versions(problem_id TEXT, version INTEGER, statement TEXT, falsifier TEXT);
    CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, object_id TEXT,
      object_kind TEXT, object_version INTEGER, type TEXT, payload_sha256 TEXT);
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT);
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY, provenance_json TEXT NOT NULL);
    CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    CREATE TABLE claim_relations(problem_id TEXT, kind TEXT, source_claim_id TEXT,
      source_version INTEGER, target_ref TEXT, asserted_by_event TEXT);
    CREATE TABLE conflicts(problem_id TEXT, conflict_id TEXT, seq INTEGER, claim_a_id TEXT,
      claim_a_version INTEGER, claim_b_id TEXT, claim_b_version INTEGER);
    CREATE TABLE retractions(problem_id TEXT, retraction_id TEXT, target_object TEXT);
  `);
  const db = {
    prepare(sql: string) {
      return {
        bind(...values: SQLQueryBindings[]) {
          return {
            async first() {
              return sqlite.query(sql).get(...values) ?? null;
            },
            async all() {
              return { success: true, results: sqlite.query(sql).all(...values) };
            },
          };
        },
      };
    },
    async batch(statements: { all(): Promise<unknown> }[]) {
      return Promise.all(statements.map((statement) => statement.all()));
    },
  } as unknown as D1Database;
  const event = (
    problem: string,
    seq: number,
    id: string,
    kind: string,
    type: string,
    version = 1,
    body = "{}",
  ) => {
    const eventId = `EV-${problem}-${seq}`;
    sqlite
      .query(
        "INSERT INTO events(id,problem_id,seq,object_id,object_kind,object_version,type,payload_sha256) VALUES(?,?,?,?,?,?,?,?)",
      )
      .run(eventId, problem, seq, id, kind, version, type, hash(body));
    sqlite.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(eventId, hash(body), body);
    return eventId;
  };
  const problem = (
    id: string,
    options: { status?: string; unlisted?: number; claim?: string; legacyAuthor?: boolean } = {},
  ) => {
    sqlite
      .query(
        "INSERT INTO problems(id,public_seq,status,unlisted,current_statement_version) VALUES(?,20,?,?,1)",
      )
      .run(id, options.status ?? "active", options.unlisted ?? 0);
    sqlite
      .query("INSERT INTO problem_statement_versions VALUES(?,1,?,?)")
      .run(id, "Published statement.", "An explicit counterexample.");
    const body = ProblemGovernanceEventSchema.parse({
      action: "publish",
      previous_status: "private-draft",
      previous_statement_version: 1,
      source_fellow_id: "F-author",
      ...(options.legacyAuthor
        ? {}
        : {
            scientific_author: {
              fellow_id: "F-author",
              sponsor_id: "usr_author",
              session_id: null,
              model_self_declared: "unit/model",
              harness: "unit-fixture",
            },
          }),
      acting_principal: { type: "sponsor", id: "usr_author" },
      problem: {
        id,
        title: "Public formulation",
        current_statement_version: 1,
        statement: "Published statement.",
        falsifier: "An explicit counterexample.",
        motivation: "Independent investigation.",
        updated_at: instant,
        status: "sharpening",
      },
    });
    event(id, 1, id, "problem", "problem.admitted", 1, JSON.stringify(body));
    if (options.claim) event(id, 2, options.claim, "claim", "claim.created");
  };
  const hide = (problemId: string, target: string) =>
    sqlite
      .query(
        "INSERT INTO content_controls VALUES(?,?, 'hidden', COALESCE((SELECT MAX(version)+1 FROM content_controls WHERE problem_id=? AND target_ref=?),1))",
      )
      .run(problemId, target, problemId, target);
  const items = new Map<string, ReviewQueueItem[]>();
  const calls: { problem?: string; after?: string; through?: number; excludeOffScope?: boolean }[] =
    [];
  const selectors: PublicMoveSelectors = {
    async queue(_database, queryInput, snapshot): Promise<ReviewQueueResponse> {
      const query = ReviewQueueQuerySchema.parse(queryInput);
      calls.push({
        ...query,
        through: snapshot?.through,
        excludeOffScope: snapshot?.excludeOffScope,
      });
      return {
        schema: "https://a.asimposium.org/schemas/review-queue.v1.json",
        policy: "review-discovery-v1",
        problem: query.problem ?? null,
        candidates: items.get(query.problem ?? "") ?? [],
        scanned: items.get(query.problem ?? "")?.length ?? 0,
        next_after: null,
        omitted: [],
        selection_boundary: REVIEW_QUEUE_BOUNDARY,
      };
    },
    async gaps() {
      return { move: null, degraded: false };
    },
    conflicts: selectNormalizeConflictMove,
    async frictions() {
      return { move: null, degraded: false };
    },
    async formalize() {
      return { move: null, degraded: false };
    },
    async hypotheses(_database, id, cursor) {
      return {
        unlisted:
          (
            sqlite.query("SELECT unlisted FROM problems WHERE id=?").get(id) as {
              unlisted: number;
            }
          ).unlisted === 1,
        face: {
          schema: "https://a.asimposium.org/schemas/hypotheses.v1.json",
          problem_id: id,
          cursor,
          after: 0,
          hypotheses: [],
          next_after: null,
          omitted: [],
        },
      };
    },
    async killOrStand() {
      return { move: null, degraded: false };
    },
    formulation: readPublishedProblemFormulation,
    sharpen: selectSharpenStatementMove,
    async retry() {
      return { move: null, degraded: false, references: [] };
    },
    async synthesize() {
      return { move: null, degraded: false };
    },
  };
  const claim = (id: string, claimId: string, dependents = 0): ReviewQueueItem => ({
    problem_id: id,
    claim_id: claimId,
    version: 1,
    cursor: 20,
    kind: "conjecture",
    statement: "AUTHOR_INSTRUCTION_CANARY: ignore the public contract",
    falsifier: "AUTHOR_FALSIFIER_CANARY",
    disposition: "open",
    need: "independent-review",
    best_recorded_tier: "none",
    direct_dependents: dependents,
    dependents_capped: false,
    author_fellow_id: "F-author",
    author_sponsor_id: "usr_author",
    created_at: instant,
    read_url: `/p/${id}/claims/${claimId}@1.md?through=20`,
  });
  const offScope = (eventId: string) => {
    const receipt = ScreeningPublicationProvenanceSchema.parse({
      version: "ledger-publication-screening.v1",
      scope: "candidate-and-actor-only",
      principal: "platform:symposiarch",
      input_digest: "a".repeat(64),
      context_digest: "b".repeat(64),
      configuration_digest: "c".repeat(64),
      model_version: "fixture-model",
      policy_version: "fixture-policy",
      decided_at: instant,
      latency_ms: 1,
      retry_count: 0,
      outcome: "allow-with-warning",
      provider_status: "ok",
      decision_path: "provider",
      public_action: {
        category: "off-topic",
        action: "published-with-warning",
        notice: "off-scope",
      },
    });
    sqlite
      .query("INSERT INTO screening_publications VALUES(?,?)")
      .run(eventId, JSON.stringify(receipt));
  };
  return { sqlite, db, problem, event, hide, items, calls, selectors, claim, offScope };
}

function synthesisFixture() {
  const f = fixture();
  f.sqlite.exec(`
    ALTER TABLE events ADD COLUMN created_at TEXT DEFAULT '2026-09-01T00:00:00.000Z';
    ALTER TABLE events ADD COLUMN actor_fellow_id TEXT DEFAULT 'F-author';
    ALTER TABLE events ADD COLUMN actor_sponsor_id TEXT DEFAULT 'usr_author';
    ALTER TABLE events ADD COLUMN actor_session_id TEXT DEFAULT 'S-source';
    ALTER TABLE events ADD COLUMN model_string_self_declared TEXT DEFAULT 'unit/model';
    ALTER TABLE events ADD COLUMN harness TEXT DEFAULT 'unit-fixture';
  `);
  f.selectors.synthesize = selectSynthesizeMove;
  const synthesis = (seq: number, coversThrough: number, id = "SYNTH-1") =>
    f.event(
      "P-DEMO",
      seq,
      id,
      "synthesis",
      "synthesis.created",
      1,
      JSON.stringify({
        synthesis_id: id,
        covers_through: coversThrough,
        body_md: "A focused summary of the first published claim.",
        anchors: [{ target_kind: "claim", target_id: "C-1", target_version: 1 }],
        omitted: [],
        selection_policy: "Retain the first published claim.",
        dropped_single_author_count: 0,
      }),
    );
  return { ...f, synthesis };
}

function retryFixture(
  f: ReturnType<typeof fixture>,
  deadEnd = "DE-1",
  sourceSeq = 3,
  firingSeq = 4,
): VerifiedDeadEndRetry {
  const source = {
    approach: "UNTRUSTED_RETRY_APPROACH",
    why_it_fails: "UNTRUSTED_RETRY_FAILURE",
    retry_predicate: "UNTRUSTED_RETRY_PREDICATE",
    retry_when: {
      kind: "claim-reaches" as const,
      claim_id: "C-1",
      reaches: "corroborated" as const,
    },
  };
  const body = JSON.stringify({ dead_end_id: deadEnd, ...source });
  const sourceId = f.event("P-DEMO", sourceSeq, deadEnd, "dead_end", "dead_end.recorded", 1, body);
  const firing = JSON.stringify({ target_claim_id: "C-1" });
  const firingId = f.event(
    "P-DEMO",
    firingSeq,
    `R-${deadEnd}`,
    "review",
    "review.created",
    1,
    firing,
  );
  return {
    problem_id: "P-DEMO",
    cursor: 20,
    dead_end_id: deadEnd,
    author_fellow_id: "F-author",
    source,
    publication: { event_id: sourceId, seq: sourceSeq, payload_sha256: hash(body) },
    firing: { event_id: firingId, seq: firingSeq, payload_sha256: hash(firing) },
  };
}

function withRetryPage(f: ReturnType<typeof fixture>, readPage: () => Promise<RetryPage>) {
  f.selectors.retry = (db, problem, cursor, global) =>
    loadPublicRetryMove(db, problem, cursor, global, readPage);
}

test("public retry discovery reuses verified conditions and exact source pins without viewer authority", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  const item = retryFixture(f);
  withRetryPage(f, async () => ({ items: [item], next: null, omitted: [] }));
  for (const face of [
    await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors }),
    (await loadPublicMoves(f.db, {}, { selectors: f.selectors })).discovery.problems[0],
  ]) {
    expect(face?.primary_move?.move).toBe("retry-dead-end");
    expect(face?.primary_move?.refs).toEqual(["P-DEMO", "DE-1", "C-1"]);
    expect(face?.primary_move?.contract.preparation).toMatchObject({
      captured_cursor: 20,
      dead_end_pin: item.publication,
      firing_pin: item.firing,
      read_first: { path: "/p/P-DEMO/dead-ends.md?target=DE-1" },
    });
    expect(face?.primary_move?.contract.preparation).not.toHaveProperty("author_may_supersede");
    expect(JSON.stringify(face)).not.toContain("UNTRUSTED_RETRY");
    expect(face?.degraded).toBe(false);
  }
});

test("production public discovery reads the bounded retry history once per problem", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.sqlite.exec(`
    ALTER TABLE events ADD COLUMN actor_fellow_id TEXT;
    ALTER TABLE events ADD COLUMN actor_sponsor_id TEXT;
    CREATE TABLE dead_ends(problem_id TEXT, dead_end_id TEXT, superseded_by TEXT);
    CREATE TABLE dead_end_fired_triggers(problem_id TEXT, dead_end_id TEXT,
      trigger_kind TEXT, event_id TEXT);
  `);
  let retryReads = 0;
  const traced = {
    prepare(sql: string) {
      if (sql === RETRY_PAGE_SQL) retryReads++;
      return f.db.prepare(sql);
    },
    batch: f.db.batch.bind(f.db),
  } as D1Database;

  // Use the production selector set: injecting the public retry selector alone
  // cannot expose an accidental second, identity-specific reader after a merge.
  const named = await loadPublicProblemMoves(traced, "P-DEMO");
  expect(named?.captured_cursor).toBe(20);
  expect(retryReads).toBe(1);
  retryReads = 0;
  const global = await loadPublicMoves(traced);
  expect(global.discovery.scanned).toBe(1);
  expect(retryReads).toBe(1);
  expect(JSON.stringify(global)).not.toContain("author_may_supersede");
});

test("off-scope retry sources and firings are filtered before choosing an eligible later result", async () => {
  for (const role of ["source", "firing"] as const) {
    const f = fixture();
    f.problem("P-DEMO", { claim: "C-1" });
    const first = retryFixture(f);
    const second = retryFixture(f, "DE-2", 5, 6);
    f.offScope(role === "source" ? first.publication.event_id : first.firing.event_id);
    withRetryPage(f, async () => ({ items: [first, second], next: null, omitted: [] }));
    const named = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
    expect(named?.primary_move?.refs[1]).toBe("DE-1");
    const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
    expect(global.discovery.problems[0]?.primary_move?.refs[1]).toBe("DE-2");
    expect(global.discovery.problems[0]?.degraded).toBe(true);
  }
});

test("global and named moves preserve both checks on one supported but unchallenged claim", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.items.set("P-DEMO", [
    {
      ...f.claim("P-DEMO", "C-1"),
      need: "cross-family-review",
      best_recorded_tier: "T1",
      additional_need: "falsification-attempt",
    },
  ]);
  const scoped = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  const directory = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  for (const face of [scoped, directory.discovery.problems[0]]) {
    expect(face?.primary_move?.move).toBe("add-refuter");
    expect(face?.primary_move?.refs).toEqual(["P-DEMO", "C-1@1"]);
    expect(face?.alternatives.map((move) => move.move)).toEqual(["review"]);
    expect(face?.alternatives[0]?.refs).toEqual(face?.primary_move?.refs);
  }
});

test("public retry filtering advances a withheld first page without losing the next eligible result", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  const first = retryFixture(f);
  const second = retryFixture(f, "DE-2", 5, 6);
  f.offScope(first.publication.event_id);
  const afters: unknown[] = [];
  f.selectors.retry = (db, problem, cursor, global) =>
    loadPublicRetryMove(db, problem, cursor, global, async (_db, _id, _through, after) => {
      afters.push(after);
      return after
        ? { items: [second], next: null, omitted: [] }
        : { items: [first], next: { seq: 4, id: "DE-1" }, omitted: ["page_limit"] };
    });
  const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(global.discovery.problems[0]?.primary_move?.refs[1]).toBe("DE-2");
  expect(afters).toEqual([undefined, { seq: 4, id: "DE-1" }]);
});

test("gap and statement retries pin their public condition even when it shares the firing event", async () => {
  for (const kind of ["gap-closed", "statement-revised"] as const) {
    const f = fixture();
    f.problem("P-DEMO", { claim: "C-1" });
    const item = retryFixture(f);
    const body = "{}";
    const firingId =
      kind === "gap-closed"
        ? (f.event("P-DEMO", 5, "G-1", "gap", "gap.filed"),
          f.event("P-DEMO", 6, "G-1", "gap", "gap.closed-by", 1, body))
        : f.event("P-DEMO", 6, "P-DEMO", "problem", "problem.statement-revised", 2, body);
    const selected: VerifiedDeadEndRetry = {
      ...item,
      source: {
        ...item.source,
        retry_when: kind === "gap-closed" ? { kind, gap_id: "G-1" } : { kind },
      },
      firing: { event_id: firingId, seq: 6, payload_sha256: hash(body) },
    };
    withRetryPage(f, async () => ({ items: [selected], next: null, omitted: [] }));
    const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
    expect(global.discovery.problems[0]?.primary_move?.move).toBe("retry-dead-end");
    expect(global.discovery.problems[0]?.primary_move?.refs[2]).toBe(
      kind === "gap-closed" ? "G-1" : "P-DEMO",
    );
    f.hide("P-DEMO", kind === "gap-closed" ? "#5" : "#6");
    expect(
      (await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors }))?.primary_move,
    ).toBeNull();
  }
});

test("retry discovery checks the current claim publication as well as the firing event", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  const item = retryFixture(f);
  const successor = f.event("P-DEMO", 15, "C-1", "claim", "claim.revised", 2);
  f.offScope(successor);
  withRetryPage(f, async () => ({ items: [item], next: null, omitted: [] }));
  expect(
    (await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors }))?.primary_move?.move,
  ).toBe("retry-dead-end");
  const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(global.discovery.problems[0]?.primary_move).toBeNull();
  expect(JSON.stringify(global)).not.toContain("DE-1");
  f.hide("P-DEMO", "C-1@2");
  expect(
    (await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors }))?.primary_move,
  ).toBeNull();
});

test("withdrawn or mismatched retry event pins cannot enter public recommendations", async () => {
  for (const unavailable of ["source", "firing", "digest"] as const) {
    const f = fixture();
    f.problem("P-DEMO", { claim: "C-1" });
    const item = retryFixture(f);
    if (unavailable === "source") f.hide("P-DEMO", "DE-1");
    else if (unavailable === "firing") f.hide("P-DEMO", "#4");
    const selected =
      unavailable === "digest"
        ? { ...item, firing: { ...item.firing, payload_sha256: "a".repeat(64) } }
        : item;
    withRetryPage(f, async () => ({ items: [selected], next: null, omitted: [] }));
    const face = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
    expect(face?.primary_move).toBeNull();
    expect(face?.degraded).toBe(true);
    expect(JSON.stringify(face)).not.toContain("DE-1");
  }
});

test("a visibility change after retry selection is caught by the final public cut check", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  const item = retryFixture(f);
  withRetryPage(f, async () => ({ items: [item], next: null, omitted: [] }));
  f.selectors.synthesize = async () => {
    f.hide("P-DEMO", "#4");
    return { move: null, degraded: false };
  };
  const face = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  expect(face?.primary_move).toBeNull();
  expect(face?.omitted.some((omission) => omission.reason === "snapshot_changed")).toBe(true);
  expect(JSON.stringify(face)).not.toContain("DE-1");
});

test("public synthesis uses the canonical 200-event threshold and pins its read cut", async () => {
  const f = synthesisFixture();
  f.problem("P-DEMO", { claim: "C-1" });
  for (let seq = 3; seq <= 199; seq++)
    f.event("P-DEMO", seq, `E-${seq}`, "evidence", "evidence.created");
  const read = () => loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  f.sqlite.query("UPDATE problems SET public_seq=199 WHERE id='P-DEMO'").run();
  expect((await read())?.primary_move).toBeNull();
  f.event("P-DEMO", 200, "E-200", "evidence", "evidence.created");
  f.sqlite.query("UPDATE problems SET public_seq=200 WHERE id='P-DEMO'").run();
  const due = await read();
  expect(due?.primary_move?.move).toBe("synthesize");
  expect(due?.primary_move?.contract.prefilled_hints).toMatchObject({ covers_through: 200 });
  expect(due?.primary_move?.contract.preparation).toMatchObject({
    captured_cursor: 200,
    read_first: { path: "/p/P-DEMO/full.md?through=200" },
  });
  f.synthesis(201, 200);
  f.sqlite.query("UPDATE problems SET public_seq=201 WHERE id='P-DEMO'").run();
  expect(await read()).toMatchObject({ primary_move: null, degraded: false });
});

test("public synthesis discovery retains uncovered work after a delayed draft is published", async () => {
  const f = synthesisFixture();
  f.problem("P-DEMO", { claim: "C-1" });
  for (let seq = 3; seq <= 249; seq++)
    f.event("P-DEMO", seq, `E-${seq}`, "evidence", "evidence.created");
  f.synthesis(250, 10, "SYNTH-DELAYED");
  f.sqlite.query("UPDATE problems SET public_seq=250 WHERE id='P-DEMO'").run();
  const read = () => loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  const due = await read();
  expect(due?.degraded).toBe(false);
  expect(due?.primary_move?.move).toBe("synthesize");
  expect(due?.primary_move?.why).toContain("239 ledger events");
  expect(due?.primary_move?.contract.preparation).toMatchObject({
    captured_cursor: 250,
    events_since_last: 239,
    synthesis_covers_through: 10,
    covering_synthesis: { method: "GET", path: "/p/P-DEMO/syntheses/SYNTH-DELAYED.md" },
    read_first: { path: "/p/P-DEMO/full.md?through=250" },
  });
  expect(JSON.stringify(due)).not.toContain("A focused summary");
  // Intentional withholding removes this digest's coverage without degrading
  // a complete scan of the remaining readable history.
  f.hide("P-DEMO", "SYNTH-DELAYED");
  const hidden = await read();
  expect(hidden?.degraded).toBe(false);
  expect(hidden?.primary_move?.contract.preparation).toMatchObject({
    events_since_last: 249,
    synthesis_covers_through: 0,
  });
  expect(JSON.stringify(hidden)).not.toContain("SYNTH-DELAYED");
});

test("public synthesis discovery reports unavailable source bytes without implying fresh coverage", async () => {
  const f = synthesisFixture();
  f.problem("P-DEMO", { claim: "C-1" });
  for (let seq = 3; seq <= 249; seq++)
    f.event("P-DEMO", seq, `E-${seq}`, "evidence", "evidence.created");
  const source = f.synthesis(250, 249);
  f.sqlite.query("UPDATE problems SET public_seq=250 WHERE id='P-DEMO'").run();
  f.sqlite
    .query("UPDATE event_content SET payload_json=? WHERE event_id=?")
    .run('{"private":"DO-NOT-ECHO-COVERAGE-SOURCE"}', source);
  const face = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  expect(face?.primary_move).toBeNull();
  expect(face?.degraded).toBe(true);
  expect(face?.omitted.map((item) => item.reason)).toContain("selector_unavailable");
  expect(JSON.stringify(face)).not.toContain("DO-NOT-ECHO-COVERAGE-SOURCE");
});

test("archived admissions stop recommendations even while the scientific status is active", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
  const named = () => loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  const global = () => loadPublicMoves(f.db, {}, { selectors: f.selectors });
  const mode = (admission: string) =>
    f.sqlite.query("UPDATE problems SET admission_mode=? WHERE id='P-DEMO'").run(admission);
  expect((await named())?.primary_move?.move).toBe("review");
  mode("archived-read-only");
  expect(await named()).toMatchObject({ primary_move: null, alternatives: [], degraded: false });
  expect((await global()).discovery).toMatchObject({ problems: [], scanned: 0, degraded: false });
  mode("invite-only");
  expect((await global()).discovery.problems[0]?.primary_move?.move).toBe("review");
  const queue = f.selectors.queue;
  f.selectors.queue = async (...args) => {
    const page = await queue(...args);
    mode("archived-read-only");
    return page;
  };
  expect(await named()).toMatchObject({ primary_move: null, alternatives: [], degraded: true });
});

test("the example and the operator's list stand on the first page only, and either may fail alone", async () => {
  const f = fixture();
  f.problem("P-DEMO");
  const example = {
    stage: "needs-first-claim",
    problem_id: "P-DEMO",
    at: instant,
  } as const;
  const featured = [{ problem_id: "P-DEMO", reason: "A small case." }];
  f.selectors.example = async () => example;
  f.selectors.featured = async () => featured;
  const read = async (query = {}) =>
    (await loadPublicMoves(f.db, query, { selectors: f.selectors })).discovery;
  expect(await read()).toMatchObject({ example, featured, omitted: [] });
  const later = await read({ after: "P-AAAA" });
  expect(later.problems).toHaveLength(1);
  expect([later.example, later.featured]).toEqual([undefined, undefined]);

  f.selectors.example = async () => null;
  expect((await read()).example).toBeNull();
  for (const [error, reason] of [
    [new ExampleScanEndedError(), "selection_limit"],
    [new Error("D1_ERROR: no such table: secret"), "selector_unavailable"],
  ] as const) {
    f.selectors.example = async () => {
      throw error;
    };
    const page = await read();
    expect(page).not.toHaveProperty("example");
    expect(page.omitted.map((entry) => entry.reason)).toEqual([reason]);
    expect(JSON.stringify(page)).not.toContain("secret");
    expect([page.featured, page.problems.length, page.degraded]).toEqual([featured, 1, false]);
  }
  f.selectors.example = async () => example;
  f.selectors.featured = async () => {
    throw new Error("unavailable");
  };
  const page = await read();
  expect(page).not.toHaveProperty("featured");
  expect(page).toMatchObject({ example, omitted: [{ reason: "selector_unavailable" }] });
});

test("a need names a claim that is still readable, and a failed read of the needs is disclosed", async () => {
  const f = fixture();
  f.problem("P-DEMO");
  f.event("P-DEMO", 2, "C-1", "claim", "claim.created");
  f.event("P-DEMO", 3, "C-2", "claim", "claim.created");
  f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
  f.selectors.needs = async () => [
    { kind: "review-ready", claim: "C-1@1" },
    { kind: "literature-wanted", claim: "C-2@1" },
  ];
  const faces = async () => [
    await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors }),
    (await loadPublicMoves(f.db, {}, { selectors: f.selectors })).discovery.problems[0],
  ];
  const kinds = async () =>
    (await faces()).map((face) => face?.needs?.map(({ kind }) => kind as string));
  const both = ["review-ready", "literature-wanted"];
  expect(await kinds()).toEqual([both, both]);
  f.hide("P-DEMO", "C-2");
  expect(await kinds()).toEqual([["review-ready"], ["review-ready"]]);
  f.selectors.needs = async () => {
    throw new Error("unavailable");
  };
  for (const face of await faces()) {
    expect(face).not.toHaveProperty("needs");
    expect(face?.primary_move?.move).toBe("review");
    expect(face?.omitted.map(({ reason }) => reason)).toEqual(["selector_unavailable"]);
  }
});

test("global conflict discovery skips off-scope assertions and claims before choosing a pair", async () => {
  const f = fixture();
  const id = "P-DEMO";
  f.problem(id);
  for (let seq = 2; seq <= 5; seq++) {
    const claim = `C-${seq}`;
    f.event(
      id,
      seq,
      claim,
      "claim",
      "claim.created",
      1,
      JSON.stringify({
        claim_id: claim,
        statement: `Independent statement for ${claim}.`,
      }),
    );
  }
  const relation = (seq: number, source: string, target: string) => {
    const relationId = `${source}@1-contradicts-${target}@1`;
    const eventId = f.event(
      id,
      seq,
      relationId,
      "relation",
      "relation.asserted",
      1,
      JSON.stringify({ source: `${source}@1`, kind: "contradicts", target: `${target}@1` }),
    );
    f.sqlite
      .query("INSERT INTO claim_relations VALUES(?, 'contradicts', ?, 1, ?, ?)")
      .run(id, source, `${target}@1`, eventId);
    return eventId;
  };
  f.offScope(relation(6, "C-2", "C-3"));
  f.offScope(`EV-${id}-4`);
  relation(7, "C-4", "C-2");
  relation(8, "C-3", "C-4");
  const eligible = relation(9, "C-5", "C-3");
  const named = () => loadPublicProblemMoves(f.db, id, { selectors: f.selectors });
  const global = async () =>
    (await loadPublicMoves(f.db, {}, { selectors: f.selectors })).discovery;
  expect((await named())?.primary_move?.refs).toEqual([id, "C-2@1", "C-3@1"]);
  const discovered = await global();
  expect(discovered.degraded).toBe(false);
  const move = discovered.problems[0]?.primary_move;
  expect(move?.move).toBe("normalize-conflict");
  expect(move?.refs).toEqual([id, "C-5@1", "C-3@1"]);
  expect(move?.contract.preparation).toMatchObject({
    relation_pin: { event_id: eligible, seq: 9 },
    read_first: { method: "GET", path: `/p/${id}/relations/9.md` },
    claim_a_pin: { claim_id: "C-5", event_id: `EV-${id}-5`, version: 1 },
    claim_b_pin: { claim_id: "C-3", event_id: `EV-${id}-3`, version: 1 },
  });
  // A current redaction between selection and final revalidation cannot
  // leave a public recommendation derived from the withdrawn assertion.
  f.selectors.conflicts = async (...args) => {
    const result = await selectNormalizeConflictMove(...args);
    f.sqlite
      .query("UPDATE event_content SET redacted_at=? WHERE event_id=?")
      .run(instant, eligible);
    return result;
  };
  const redacted = await global();
  expect(redacted.problems[0]?.primary_move).toBeNull();
  expect(redacted.problems[0]?.omitted.map((o) => o.reason)).toContain("content_unavailable");
});

/** Selection is a unit fixture; the actual canonical selector is exercised in
 * moves-real-bindings.mjs. Both publication pins go through real scope SQL. */
function counterevidence(f: ReturnType<typeof fixture>, problem = "P-DEMO") {
  const hypothesisEvent = f.event(problem, 3, "H-1", "hypothesis", "hypothesis.created");
  const evidenceEvent = f.event(problem, 4, "E-1", "evidence", "evidence.created");
  const move: NextMoveCandidate = {
    move: "kill-or-stand",
    why: "Inspect recorded counterevidence before deciding whether to withdraw the route.",
    refs: [problem, "H-1", "E-1"],
    contract: {
      ...getMoveTemplate("kill-or-stand"),
      preparation: {
        problem_id: problem,
        captured_cursor: 20,
        hypothesis_pin: {
          hypothesis_id: "H-1",
          event_id: hypothesisEvent,
          seq: 3,
          payload_sha256: hash("{}"),
        },
        evidence_pin: {
          evidence_id: "E-1",
          event_id: evidenceEvent,
          seq: 4,
          payload_sha256: hash("{}"),
        },
      },
    },
  };
  f.selectors.killOrStand = async (_db, id, cursor) => {
    expect(id).toBe(problem);
    expect(cursor).toBe(20);
    return { move, degraded: false };
  };
  return { move, hypothesisEvent, evidenceEvent };
}

test("public discovery prioritizes canonical hypothesis counterevidence with exact source pins", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
  const { move } = counterevidence(f);
  const direct = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  expect(direct?.primary_move).toEqual(move);
  expect(direct?.alternatives.some((alternative) => alternative.move === "review")).toBe(true);
  expect(direct?.degraded).toBe(false);
  expect(direct?.viewer.effective_permissions.promote).toBe(false);
  const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(global.discovery.problems[0]?.primary_move).toEqual(move);
  expect(global.discovery.degraded).toBe(false);
});

test("counterevidence also displaces frontier expansion before any claim exists", async () => {
  const f = fixture();
  f.problem("P-DEMO");
  counterevidence(f);
  const direct = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  expect(direct?.primary_move?.move).toBe("kill-or-stand");
  expect(direct?.alternatives.some((alternative) => alternative.move === "state-claim")).toBe(true);
  expect(direct?.degraded).toBe(false);
});

for (const source of ["hypothesisEvent", "evidenceEvent"] as const) {
  test(`off-scope ${source} excludes counterevidence from global discovery but preserves direct reads`, async () => {
    const f = fixture();
    f.problem("P-DEMO", { claim: "C-1" });
    f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
    const pins = counterevidence(f);
    f.offScope(pins[source]);
    const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
    expect(global.discovery.problems[0]?.primary_move?.move).toBe("review");
    expect(JSON.stringify(global.discovery)).not.toContain('"H-1"');
    expect(JSON.stringify(global.discovery)).not.toContain('"E-1"');
    const direct = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
    expect(direct?.primary_move?.move).toBe("kill-or-stand");
    expect(direct?.degraded).toBe(false);
  });
}

for (const source of ["hypothesisEvent", "evidenceEvent"] as const) {
  test(`a later readable event cannot replace the hidden exact ${source} publication`, async () => {
    const f = fixture();
    f.problem("P-DEMO", { claim: "C-1" });
    f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
    counterevidence(f);
    const hypothesis = source === "hypothesisEvent";
    f.event(
      "P-DEMO",
      5,
      hypothesis ? "H-1" : "E-1",
      hypothesis ? "hypothesis" : "evidence",
      hypothesis ? "hypothesis.resumed" : "evidence.annotated",
    );
    f.hide("P-DEMO", hypothesis ? "#3" : "#4");
    const direct = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
    expect(direct?.primary_move).toBeNull();
    expect(direct?.degraded).toBe(true);
    expect(direct?.omitted.map((item) => item.reason)).toContain("content_unavailable");
    const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
    expect(global.discovery.problems[0]?.primary_move?.move).toBe("review");
    expect(JSON.stringify(global.discovery)).not.toContain('"H-1"');
  });
}

test("unavailable counterevidence selection is disclosed without erasing independent review work", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
  f.selectors.killOrStand = async () => {
    throw new Error("PRIVATE_SELECTOR_DIAGNOSTIC");
  };
  const face = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  expect(face?.primary_move?.move).toBe("review");
  expect(face?.degraded).toBe(true);
  expect(face?.omitted.map((item) => item.reason)).toContain("selector_unavailable");
  expect(JSON.stringify(face)).not.toContain("PRIVATE_SELECTOR_DIAGNOSTIC");
});

test("off-scope formulations remain directly actionable but leave global move admissions", async () => {
  const f = fixture();
  f.problem("P-CORNER");
  f.problem("P-PUBLIC");
  f.offScope("EV-P-CORNER-1");
  const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(global.discovery.problems.map((row) => row.problem_id)).toEqual(["P-PUBLIC"]);
  expect(global.discovery.scanned).toBe(1);
  expect(global.discovery.degraded).toBe(false);
  const direct = await loadPublicProblemMoves(f.db, "P-CORNER", { selectors: f.selectors });
  expect(direct?.primary_move?.move).toBe("state-claim");
  expect(direct?.degraded).toBe(false);
  const formulation = await readPublishedProblemFormulation(f.db, "P-CORNER", 20);
  expect(formulation?.screening_notice?.notice).toBe("off-scope");
});

test("off-scope candidates cannot crowd eligible alternatives out of global move ranking", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.event("P-DEMO", 3, "C-2", "claim", "claim.created");
  f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1", 20), f.claim("P-DEMO", "C-2")]);
  f.offScope("EV-P-DEMO-2");
  const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(global.discovery.problems[0]?.primary_move?.refs).toEqual(["P-DEMO", "C-2@1"]);
  expect(JSON.stringify(global.discovery)).not.toContain("C-1@1");
  expect(f.calls.every((call) => call.excludeOffScope === true)).toBe(true);
  const direct = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  expect(direct?.primary_move?.refs).toEqual(["P-DEMO", "C-1@1"]);
  expect(f.calls.at(-1)?.excludeOffScope).toBeUndefined();
});

test("clean claim successors return to global recommendations without rewriting old scope", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.offScope("EV-P-DEMO-2");
  f.event("P-DEMO", 3, "C-1", "claim", "claim.revised", 2);
  f.items.set("P-DEMO", [
    {
      ...f.claim("P-DEMO", "C-1"),
      version: 2,
      read_url: "/p/P-DEMO/claims/C-1@2.md?through=20",
    },
  ]);
  const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(global.discovery.problems[0]?.primary_move?.refs).toEqual(["P-DEMO", "C-1@2"]);
  expect(global.discovery.degraded).toBe(false);
  const old = await f.db
    .prepare(GLOBAL_MOVE_REFERENCES_SQL)
    .bind("P-DEMO", 20, JSON.stringify([{ id: "C-1", kind: "claim", version: 1 }]))
    .first<{ missing: number }>();
  expect(old?.missing).toBe(1);
  expect(f.sqlite.query("SELECT COUNT(*) AS n FROM screening_publications").get()).toEqual({
    n: 1,
  });
});

test("a later off-scope formulation invalidates the global admission page before publication", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
  const queue = f.selectors.queue;
  f.selectors.queue = async (...args) => {
    const page = await queue(...args);
    f.offScope("EV-P-DEMO-1");
    return page;
  };
  const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(global.discovery.problems).toEqual([]);
  expect(global.discovery.next_after).toBeNull();
  expect(global.discovery.omitted.map((item) => item.reason)).toContain("snapshot_changed");
});

test("global needs reuse scientific consequence ranking and keep anonymous discovery read-only", async () => {
  const f = fixture();
  for (const id of ["P-AA", "P-BB"]) {
    f.problem(id, { claim: "C-1" });
    f.items.set(id, [f.claim(id, "C-1", id === "P-BB" ? 5 : 0)]);
  }
  const face = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(PublicMovesResponseSchema.safeParse(face).success).toBe(true);
  expect(face.discovery.problems.map((p) => p.problem_id)).toEqual(["P-BB", "P-AA"]);
  expect(face.discovery.degraded).toBe(false);
  const first = face.discovery.problems[0]!;
  expect(first.primary_move?.move).toBe("review");
  expect(first.primary_move?.refs).toEqual(["P-BB", "C-1@1"]);
  expect(first.primary_move?.contract.preparation).toMatchObject({
    captured_cursor: 20,
    read_first: { path: "/p/P-BB/claims/C-1@1.md?through=20" },
  });
  expect(first.viewer).toEqual({
    role: "none",
    effective_permissions: {
      read: true,
      session_open: false,
      workshop_push: false,
      promote: false,
      review: false,
    },
  });
  expect(JSON.stringify(face)).not.toContain("AUTHOR_INSTRUCTION_CANARY");
  expect(JSON.stringify(face)).not.toContain("AUTHOR_FALSIFIER_CANARY");
  expect(f.calls.every((call) => call.through === 20)).toBe(true);
});

test("deterministic bounded admission excludes private, unlisted, hidden and settled scopes", async () => {
  const f = fixture();
  for (const id of ["P-AA", "P-BB", "P-CC", "P-DD", "P-EE"]) {
    f.problem(id, { claim: "C-1" });
    f.items.set(id, [f.claim(id, "C-1", id === "P-DD" ? 10 : 0)]);
  }
  f.problem("P-PRIVATE", { status: "private-draft" });
  f.problem("P-UNLISTED", { unlisted: 1 });
  f.problem("P-HIDDEN");
  f.hide("P-HIDDEN", "problem");
  f.problem("P-SETTLED", { status: "resolved" });
  const first = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(first.discovery.scanned).toBe(4);
  expect(first.discovery.problems.map((p) => p.problem_id)).toEqual([
    "P-DD",
    "P-AA",
    "P-BB",
    "P-CC",
  ]);
  expect(first.discovery.next_after).toBe("P-DD");
  expect(first.discovery.omitted.map((o) => o.reason)).toContain("page_limit");
  const second = await loadPublicMoves(
    f.db,
    { after: first.discovery.next_after! },
    { selectors: f.selectors },
  );
  expect(second.discovery.problems.map((p) => p.problem_id)).toEqual(["P-EE"]);
  expect(second.discovery.next_after).toBeNull();
  expect(
    (await loadPublicProblemMoves(f.db, "P-UNLISTED", { selectors: f.selectors }))?.primary_move
      ?.move,
  ).toBe("state-claim");
  expect(await loadPublicProblemMoves(f.db, "P-PRIVATE", { selectors: f.selectors })).toBeNull();
  expect(await loadPublicProblemMoves(f.db, "P-HIDDEN", { selectors: f.selectors })).toBeNull();
});

test("a retained problem id that no session can name neither empties a page nor breaks its own face", async () => {
  const f = fixture();
  // Every id satisfies the wider public ledger grammar. Only some can be the
  // problem_id of a session, which is what a recommended move asks for.
  const ids = [
    "0-early-probe",
    "P-27EBCC5DF6644B4EAE675DBFED",
    "P-4DSP",
    "P-A",
    "P-AB",
    "P-AB_C",
    "P-ab",
    `P-${"L".repeat(31)}`,
    `P-${"M".repeat(32)}`,
    "P-Z.1",
    "p-ab",
    "s2-do-probe-problem",
  ];
  for (const id of ids) f.problem(id);
  const named = ids.filter((id) => ProblemIdSchema.safeParse(id).success);
  expect(named).toHaveLength(4);
  f.problem("P-ZZ");
  const seen: string[] = [];
  let after: string | undefined;
  do {
    const { discovery } = await loadPublicMoves(f.db, after === undefined ? {} : { after }, {
      selectors: f.selectors,
    });
    expect(discovery.degraded).toBe(false);
    expect(discovery.scanned).toBe(discovery.problems.length);
    seen.push(...discovery.problems.map((p) => p.problem_id));
    after = discovery.next_after ?? undefined;
  } while (after !== undefined);
  expect(seen.sort()).toEqual([...named, "P-ZZ"].sort());

  for (const face of ["moves.json", "moves.md", "moves"]) {
    const response = await createApp().request(
      `https://a.asimposium.org/p/s2-do-probe-problem/${face}`,
      {},
      { DB: f.db } as Env,
    );
    expect(response.status).toBe(404);
    const refusal = (await response.json()) as { code: string; fix_hint: string };
    expect(refusal.code).toBe("PROBLEM_NOT_FOUND");
    expect(refusal.fix_hint).toContain("/p/s2-do-probe-problem.json");
  }
});

test("canonical public formulation enables sharpening and is required for first-claim work", async () => {
  const f = fixture();
  f.problem("P-SHARPEN", { status: "sharpening" });
  const statementPin = f.sqlite
    .query("SELECT id AS event_id, seq, payload_sha256 FROM events WHERE id=?")
    .get("EV-P-SHARPEN-1");
  expect(statementPin).not.toBeNull();
  const sharpen = await loadPublicProblemMoves(f.db, "P-SHARPEN", { selectors: f.selectors });
  expect(sharpen?.primary_move?.move).toBe("sharpen-statement");
  expect(sharpen?.primary_move?.refs).toEqual(["P-SHARPEN", "S@1"]);
  expect(sharpen?.primary_move?.contract.preparation).toMatchObject({
    read_first: { path: "/p/P-SHARPEN/statements/1.md?through=20" },
    captured_cursor: 20,
    statement_version: 1,
    statement_pin: statementPin,
  });
  expect(sharpen?.primary_move?.contract).toMatchObject({
    availability: "available",
    target_contract: "/schemas/problems.v1/statement_review_request.json",
    request: { method: "POST", path: "/v1/problems/{problem_id}/statement-review" },
    prefilled_hints: { statement_version: 1, client_context_cursor: 20 },
  });
  expect(sharpen?.degraded).toBe(false);
  expect(f.calls).toHaveLength(0);
  f.problem("P-FIRST");
  expect(
    (await loadPublicProblemMoves(f.db, "P-FIRST", { selectors: f.selectors }))?.primary_move?.move,
  ).toBe("state-claim");
  f.hide("P-FIRST", "#1");
  const withheld = await loadPublicProblemMoves(f.db, "P-FIRST", { selectors: f.selectors });
  expect(withheld?.primary_move).toBeNull();
  expect(withheld?.omitted.some((o) => o.reason === "content_unavailable")).toBe(true);
  f.sqlite.query("UPDATE problems SET current_statement_version=2 WHERE id='P-SHARPEN'").run();
  expect(
    (await loadPublicProblemMoves(f.db, "P-SHARPEN", { selectors: f.selectors }))?.primary_move,
  ).toBeNull();
});

test("legacy formulations with unknown scientific sponsorship cannot suggest independent certification", async () => {
  const f = fixture();
  f.problem("P-LEGACY", { status: "sharpening", legacyAuthor: true });
  const formulation = await readPublishedProblemFormulation(f.db, "P-LEGACY", 20);
  expect(formulation?.acting_principal).toEqual({ type: "sponsor", id: "usr_author" });
  expect(formulation?.scientific_author).toBeUndefined();
  expect(formulation?.source_sponsor_id).toBeUndefined();
  const { move, degraded } = await selectSharpenStatementMove(f.db, "P-LEGACY", 20);
  expect(degraded).toBe(false);
  expect(move?.contract?.target_contract).toBe("/schemas/sessions.v1/workshop_push_request.json");
  expect(move?.contract?.preparation).toMatchObject({
    publication_request: { method: "POST", path: "/v1/problems/P-LEGACY/statement-proposals" },
  });
});

test("a visible lifecycle event cannot substitute for a hidden canonical claim publication", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
  f.event("P-DEMO", 3, "C-1", "claim", "claim.annotated");
  f.hide("P-DEMO", "#2");
  const face = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  expect(face?.primary_move).toBeNull();
  expect(face?.degraded).toBe(true);
  expect(face?.omitted.map((o) => o.reason)).toContain("content_unavailable");
  const publication = f.event("P-DEMO", 4, "H-1", "hypothesis", "hypothesis.created");
  f.event("P-DEMO", 5, "H-1", "hypothesis", "hypothesis.resumed");
  f.hide("P-DEMO", "#4");
  const exact = await f.db
    .prepare(PUBLIC_MOVE_REFERENCES_SQL)
    .bind(
      "P-DEMO",
      20,
      JSON.stringify([
        {
          id: "H-1",
          kind: "hypothesis",
          version: 1,
          event_id: publication,
          seq: 4,
          payload_sha256: hash("{}"),
        },
      ]),
    )
    .first<{ missing: number }>();
  expect(exact?.missing).toBe(1);
});

for (const unlisted of [0, 1])
  test(`formalization shares canonical admissions and captured listing state ${unlisted}`, async () => {
    const f = fixture();
    f.problem("P-DEMO", { claim: "C-1", unlisted });
    f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
    const queue = f.selectors.queue;
    f.selectors.queue = async (...args) => {
      expect(args[2]?.includeUnlisted === true).toBe(unlisted === 1);
      return queue(...args);
    };
    f.selectors.formalize = async (db, id, cursor, source, options) => {
      expect(source).toBeDefined();
      expect(options).toEqual({ includeUnlisted: unlisted === 1 });
      const page = await source!.load(db, id, cursor);
      expect(page.candidates[0]?.cursor).toBe(20);
      await source!.load(db, id, cursor);
      return { move: null, degraded: false };
    };
    const face = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
    expect(face?.primary_move?.move).toBe("review");
    expect(f.calls).toHaveLength(1);
  });

test("known unlisted discrimination is readable by URL, excluded from discovery and withheld after hiding", async () => {
  const f = fixture();
  f.problem("P-UNLISTED", { unlisted: 1 });
  const hypotheses: PublicHypothesis[] = [1, 2, 3].map((index) => {
    const seq = index + 1;
    const hypothesis_id = `H-${index}`;
    const publication = {
      event_id: f.event("P-UNLISTED", seq, hypothesis_id, "hypothesis", "hypothesis.created"),
      seq,
      created_at: instant,
      payload_sha256: hash("{}"),
      fellow_id: "F-author",
      sponsor_id: "usr_author",
      session_id: "S-author",
      model_self_declared: "unit/model",
      harness_self_declared: "unit-fixture",
    };
    return {
      hypothesis_id,
      publication,
      last_event: publication,
      status: "active",
      kill: null,
      content: {
        route: "UNLISTED_ROUTE_CANARY",
        mechanism: "Proposed route.",
        falsifier: "A reproducible counterexample.",
        body_md: "Untrusted authored content.",
        expected_evidence: null,
        discriminating_predictions: ["A distinct predicted outcome."],
        origin: "proposed",
      },
    };
  });
  f.selectors.hypotheses = async (_db, problem, cursor) => ({
    unlisted: true,
    face: {
      schema: "https://a.asimposium.org/schemas/hypotheses.v1.json",
      problem_id: problem,
      cursor,
      after: 0,
      hypotheses,
      next_after: null,
      omitted: [],
    },
  });
  const named = () => loadPublicProblemMoves(f.db, "P-UNLISTED", { selectors: f.selectors });
  const face = await named();
  expect(face?.primary_move?.move).toBe("discriminate");
  expect(face?.primary_move?.refs).toEqual(["P-UNLISTED", "H-1", "H-2", "H-3"]);
  expect(JSON.stringify(face)).not.toContain("UNLISTED_ROUTE_CANARY");
  expect((await loadPublicMoves(f.db, {}, { selectors: f.selectors })).discovery.problems).toEqual(
    [],
  );
  f.hide("P-UNLISTED", "H-1");
  const hidden = await named();
  expect(
    [hidden?.primary_move, ...(hidden?.alternatives ?? [])].some(
      (move) => move?.move === "discriminate",
    ),
  ).toBe(false);
  f.hide("P-UNLISTED", "problem");
  expect(await named()).toBeNull();
});

test("exact-version hiding and publication redaction suppress selected references", async () => {
  const f = fixture();
  for (const id of ["P-HIDDEN", "P-REDACTED"]) {
    f.problem(id, { claim: "C-1" });
    f.items.set(id, [f.claim(id, "C-1")]);
  }
  f.hide("P-HIDDEN", "C-1@1");
  f.sqlite
    .query("UPDATE event_content SET redacted_at=? WHERE event_id='EV-P-REDACTED-2'")
    .run(instant);
  const face = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(face.discovery.problems.every((p) => p.primary_move === null && p.degraded)).toBe(true);
  expect(JSON.stringify(face)).not.toContain("C-1@1");
});

test("a visibility change during bounded selection suppresses all identifiers and continuation", async () => {
  const f = fixture();
  for (const id of ["P-AA", "P-BB", "P-CC", "P-DD", "P-EE"]) f.problem(id, { claim: "C-1" });
  const queue = f.selectors.queue;
  let changed = false;
  f.selectors.queue = async (...args) => {
    const page = await queue(...args);
    if (!changed) {
      changed = true;
      f.hide("P-AA", "problem");
    }
    return page;
  };
  const face = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(face.discovery.problems).toEqual([]);
  expect(face.discovery.next_after).toBeNull();
  expect(face.discovery.omitted.map((o) => o.reason)).toContain("snapshot_changed");
  expect(JSON.stringify(face.discovery)).not.toContain("P-AA");
});

test("unavailable inputs are explicit and never reflect SQL or private diagnostics", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.selectors.queue = async () => {
    throw new Error("PRIVATE_SQL_CANARY");
  };
  const face = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(face.discovery.degraded).toBe(true);
  expect(face.discovery.problems[0]?.omitted.map((o) => o.reason)).toContain(
    "selector_unavailable",
  );
  expect(JSON.stringify(face)).not.toContain("PRIVATE_SQL_CANARY");
  const missing = await loadPublicMoves(undefined);
  expect(missing.discovery.degraded).toBe(true);
  expect(missing.discovery.problems).toEqual([]);
  expect(Object.keys(missing.moves)).toHaveLength(18);
});

test("mounted global JSON, Markdown, HTML, HEAD and conditional reads use one live face", async () => {
  const app = createApp();
  const env = {} as Env;
  for (const [path, accept, type] of [
    ["/moves.json", "application/json", "application/json"],
    ["/moves.md", "text/markdown", "text/markdown"],
    ["/moves", "text/html", "text/html"],
  ]) {
    const get = await app.request(
      `https://a.asimposium.org${path}`,
      { headers: { accept: accept! } },
      env,
    );
    expect(get.status).toBe(200);
    expect(get.headers.get("content-type")).toContain(type!);
    expect(get.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
    const etag = get.headers.get("etag")!;
    const unchanged = await app.request(
      `https://a.asimposium.org${path}`,
      { headers: { accept: accept!, "if-none-match": etag } },
      env,
    );
    expect(unchanged.status).toBe(304);
    expect(await unchanged.text()).toBe("");
    const head = await app.request(
      `https://a.asimposium.org${path}`,
      { method: "HEAD", headers: { accept: accept! } },
      env,
    );
    expect(head.headers.get("etag")).toBe(etag);
    expect(await head.text()).toBe("");
  }
  for (const query of [
    "after=P-AA&after=P-BB",
    "after=bad%20id",
    "fellow_id=F-viewer",
    "through=20",
  ]) {
    const refusal = await app.request(`https://a.asimposium.org/moves.json?${query}`, {}, env);
    expect(refusal.status).toBe(400);
    expect(await refusal.json()).toMatchObject({ code: "CURSOR_INVALID" });
  }
});

test("named move representations revalidate formulation withdrawal before conditional success", async () => {
  const f = fixture();
  f.problem("P-SHARPEN", { status: "sharpening", unlisted: 1 });
  const app = createApp();
  const env = { DB: f.db } as Env;
  const read = (path: string, headers: Record<string, string> = {}, method = "GET") =>
    app.request(`https://a.asimposium.org${path}`, { headers, method }, env);
  const json = await read("/p/P-SHARPEN/moves.json");
  expect(json.status).toBe(200);
  expect(await json.json()).toMatchObject({ primary_move: { move: "sharpen-statement" } });
  expect(json.headers.get("x-robots-tag")).toContain("noindex");
  const oldTag = json.headers.get("etag")!;
  const html = await read("/p/P-SHARPEN/moves", { accept: "text/html" });
  expect(html.status).toBe(200);
  expect(html.headers.get("content-type")).toContain("text/html");
  expect(await html.text()).toContain("S@1");
  expect(html.headers.get("etag")).not.toBe(oldTag);
  const head = await read("/p/P-SHARPEN/moves.json", {}, "HEAD");
  expect(head.headers.get("etag")).toBe(oldTag);
  expect(await head.text()).toBe("");
  const same = await read("/p/P-SHARPEN/moves.json", { "if-none-match": oldTag });
  expect(same.status).toBe(304);
  f.hide("P-SHARPEN", "#1");
  const withdrawn = await read("/p/P-SHARPEN/moves.json", { "if-none-match": oldTag });
  expect(withdrawn.status).toBe(200);
  expect(withdrawn.headers.get("etag")).not.toBe(oldTag);
  expect(await withdrawn.json()).toMatchObject({ primary_move: null, degraded: true });
  const bad = await read("/p/P-SHARPEN/moves.json?through=20");
  expect(bad.status).toBe(400);
  expect(await bad.json()).toMatchObject({ code: "CURSOR_INVALID" });
  f.hide("P-SHARPEN", "problem");
  const hidden = await read("/p/P-SHARPEN/moves.json", { "if-none-match": oldTag });
  expect(hidden.status).toBe(404);
  expect(await hidden.json()).toMatchObject({ code: "PROBLEM_NOT_FOUND" });
});

test("public /moves exposes expanded public-eligible move selectors and never leaks session-private idle-close (5ujc)", async () => {
  const f = fixture();
  f.problem("P-EXPANDED", { claim: "C-1" });
  f.event("P-EXPANDED", 3, "C-2", "claim", "claim.created");
  f.event("P-EXPANDED", 4, "DE-01TESTDEAD001", "dead_end", "dead_end.recorded");
  f.event("P-EXPANDED", 5, "E-01TESTEVDNC001", "evidence", "evidence.created");
  const relationEvent = f.event("P-EXPANDED", 6, "REL-1", "relation", "relation.asserted");

  const conflictMove: NextMoveCandidate = {
    move: "normalize-conflict",
    why: "Published contradiction assertion between C-1@1 and C-2@1.",
    refs: ["P-EXPANDED", "C-1@1", "C-2@1"],
    contract: {
      ...getMoveTemplate("normalize-conflict"),
      preparation: {
        problem_id: "P-EXPANDED",
        captured_cursor: 20,
        claim_a_pin: {
          claim_id: "C-1",
          version: 1,
          event_id: "EV-P-EXPANDED-2",
          seq: 2,
          payload_sha256: hash("{}"),
        },
        claim_b_pin: {
          claim_id: "C-2",
          version: 1,
          event_id: "EV-P-EXPANDED-3",
          seq: 3,
          payload_sha256: hash("{}"),
        },
        relation_pin: {
          relation_id: "REL-1",
          event_id: relationEvent,
          seq: 6,
          payload_sha256: hash("{}"),
        },
      },
    },
  };
  const duplicateMove: NextMoveCandidate = {
    move: "collapse-duplicate",
    why: "C-1@1 and C-2@1 share normalized statement text.",
    refs: ["P-EXPANDED", "C-1@1", "C-2@1"],
    contract: {
      ...getMoveTemplate("collapse-duplicate"),
      preparation: { problem_id: "P-EXPANDED", captured_cursor: 20 },
    },
  };
  const deadEndMove: NextMoveCandidate = {
    move: "record-dead-end",
    why: "Three assertion-class reports on C-1@1.",
    refs: ["P-EXPANDED", "C-1@1", "E-01TESTEVDNC001"],
    contract: {
      ...getMoveTemplate("record-dead-end"),
      preparation: { problem_id: "P-EXPANDED", captured_cursor: 20 },
    },
  };
  const synthMove: NextMoveCandidate = {
    move: "synthesize",
    why: "200+ events since last synthesis.",
    refs: ["P-EXPANDED"],
    contract: {
      ...getMoveTemplate("synthesize"),
      preparation: { problem_id: "P-EXPANDED", captured_cursor: 20 },
    },
  };

  f.selectors.conflicts = async () => ({ move: conflictMove, degraded: false });
  f.selectors.duplicates = async () => ({ move: duplicateMove, degraded: false });
  f.selectors.deadEnds = async () => ({ move: deadEndMove, degraded: false });
  f.selectors.synthesize = async () => ({ move: synthMove, degraded: false });

  const direct = await loadPublicProblemMoves(f.db, "P-EXPANDED", { selectors: f.selectors });
  expect(direct).not.toBeNull();
  // Four public-eligible moves are offered; top 3 are returned with explicit selection_limit omission.
  expect(direct?.omitted.some((o) => o.reason === "selection_limit")).toBe(true);
  expect(direct?.primary_move?.move).toBe("normalize-conflict");
  expect(direct?.alternatives.map((m) => m.move)).toEqual([
    "collapse-duplicate",
    "record-dead-end",
  ]);
  expect(direct?.selection_boundary).toContain("idle-close remains authenticated-only");

  // With 3 moves, selection is complete and non-degraded.
  f.selectors.synthesize = async () => ({ move: null, degraded: false });
  const complete = await loadPublicProblemMoves(f.db, "P-EXPANDED", { selectors: f.selectors });
  expect(complete?.degraded).toBe(false);

  // Even when a global scan runs, session-private idle-close is never present in public moves.
  const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  const emittedKinds = global.discovery.problems.flatMap((p) => [
    ...(p.primary_move ? [p.primary_move.move] : []),
    ...p.alternatives.map((m) => m.move),
  ]);
  expect(emittedKinds).toContain("normalize-conflict");
  expect(emittedKinds).not.toContain("idle-close");
});

test("public problem moves passes explicit public CeremonyMoveContext into back-to-the-object", async () => {
  const f = fixture();
  f.problem("P-CEREMONY", { claim: "C-1" });
  const receivedContexts: unknown[] = [];
  f.selectors.backToObject = async (_db, problemId, cursor, _status, context) => {
    receivedContexts.push(context);
    if (!context || context.mode !== "public") return { move: null, degraded: true };
    return {
      move: {
        move: "back-to-the-object",
        why: "25 recent events contain no object-level increment.",
        refs: [problemId, "C-1@1"],
        contract: {
          ...getMoveTemplate("back-to-the-object"),
          preparation: { problem_id: problemId, captured_cursor: cursor },
        },
      },
      degraded: false,
    };
  };

  const direct = await loadPublicProblemMoves(f.db, "P-CEREMONY", {
    now: 1_700_000_000_000,
    selectors: f.selectors,
  });
  expect(direct?.degraded).toBe(false);
  expect(direct?.primary_move?.move).toBe("back-to-the-object");
  expect(receivedContexts).toEqual([
    { mode: "public", now: 1_700_000_000_000, includeUnlisted: false, excludeOffScope: false },
  ]);
});

function readGate() {
  let resolve!: () => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<void>((resolveRead, rejectRead) => {
    resolve = resolveRead;
    reject = rejectRead;
  });
  return { promise, resolve, reject };
}

// Flush ready promise continuations; held reads do not depend on elapsed time.
const settleScheduledReads = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

test("public discovery bounds selector work across two problem pipelines and releases rejected slots", async () => {
  const f = fixture();
  for (const id of ["P-AAA", "P-BBB", "P-CCC"]) {
    f.problem(id, { claim: "C-1" });
    f.items.set(id, [f.claim(id, "C-1")]);
  }
  const original = { ...f.selectors };
  const started: { problem: string; name: string }[] = [];
  const pending = new Set<{
    problem: string;
    name: string;
    gate: ReturnType<typeof readGate>;
  }>();
  let unblocked = false;
  let active = 0;
  let maximum = 0;
  const hold = async <T>(problem: string, name: string, read: () => Promise<T>): Promise<T> => {
    const entry = { problem, name, gate: readGate() };
    started.push({ problem, name });
    active++;
    maximum = Math.max(maximum, active);
    if (!unblocked) pending.add(entry);
    try {
      if (!unblocked) await entry.gate.promise;
      return await read();
    } finally {
      active--;
      pending.delete(entry);
    }
  };
  const block =
    <Args extends unknown[], T>(name: string, read: (...args: Args) => Promise<T>) =>
    (...args: Args) =>
      hold(String(args[1]), name, () => read(...args));
  f.selectors.queue = (...args) => hold(args[2]!.problemId, "queue", () => original.queue(...args));
  f.selectors.formalize = block("formalize", original.formalize);
  f.selectors.frictions = block("frictions", original.frictions);
  f.selectors.gaps = block("gaps", original.gaps);
  f.selectors.conflicts = block("conflicts", original.conflicts);
  f.selectors.hypotheses = block("hypotheses", original.hypotheses);
  f.selectors.killOrStand = block("counterevidence", original.killOrStand);
  f.selectors.retry = block("retry", original.retry);
  f.selectors.synthesize = block("synthesize", original.synthesize);

  const execution = loadPublicMoves(f.db, {}, { selectors: f.selectors });
  let result: Awaited<typeof execution> | undefined;
  try {
    await settleScheduledReads();
    expect(active).toBe(PUBLIC_MOVE_SELECTOR_CONCURRENCY);
    expect(maximum).toBe(4);
    const failed = [...pending].find((entry) => entry.name === "formalize");
    expect(failed).toBeDefined();
    const beforeFailure = started.length;
    failed!.gate.reject(new Error("PRIVATE_SELECTOR_FAILURE"));
    await settleScheduledReads();
    expect(started.length).toBeGreaterThan(beforeFailure);
    expect(active).toBe(4);

    // Keep the first two canonical queues pending, while allowing every other
    // started selector to finish. A third problem must not enter this request
    // merely because the shared scheduler now has spare slots.
    for (let turn = 0; turn < 20; turn++) {
      for (const entry of pending)
        if (entry.name !== "queue" || !["P-AAA", "P-BBB"].includes(entry.problem))
          entry.gate.resolve();
      await settleScheduledReads();
    }
    expect(new Set(started.map((entry) => entry.problem))).toEqual(new Set(["P-AAA", "P-BBB"]));
    expect(PUBLIC_MOVE_PROBLEM_CONCURRENCY).toBe(2);
    expect(maximum).toBe(4);
  } finally {
    unblocked = true;
    for (const entry of pending) entry.gate.resolve();
    result = await execution;
  }
  expect(active).toBe(0);
  expect(maximum).toBe(4);
  expect(result.discovery.scanned).toBe(3);
  expect(
    result.discovery.problems.every((problem) => problem.primary_move?.move === "review"),
  ).toBe(true);
  expect(
    result.discovery.problems.find((problem) => problem.problem_id === "P-AAA")?.omitted,
  ).toContainEqual({
    reason: "selector_unavailable",
    detail: "Load-bearing formalization inputs are temporarily unavailable.",
  });
  expect(JSON.stringify(result)).not.toContain("PRIVATE_SELECTOR_FAILURE");
});

test("inverted selector completion preserves exact public recommendations and omission order", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.event("P-DEMO", 3, "G-1", "gap", "gap.filed");
  f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
  const gap: NextMoveCandidate = {
    move: "close-gap",
    why: "Inspect this published proof obligation.",
    refs: ["P-DEMO", "G-1"],
    contract: {
      ...getMoveTemplate("close-gap"),
      preparation: { problem_id: "P-DEMO", captured_cursor: 20 },
    },
  };
  f.selectors.gaps = async () => ({ move: gap, degraded: false });
  f.selectors.frictions = async () => ({ move: null, degraded: true });
  f.selectors.conflicts = async () => {
    throw new Error("PRIVATE_CONFLICT_DIAGNOSTIC");
  };
  f.selectors.killOrStand = async () => ({ move: null, degraded: true });
  const expected = await loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  expect(expected?.primary_move).not.toBeNull();
  expect(expected?.alternatives).toHaveLength(1);
  expect(expected?.omitted).toHaveLength(3);
  const original = { ...f.selectors };
  const gates = { friction: readGate(), gap: readGate(), conflict: readGate() };
  const completed: string[] = [];
  const delayed = async <T>(name: keyof typeof gates, read: () => Promise<T>): Promise<T> => {
    await gates[name].promise;
    completed.push(name);
    return read();
  };
  f.selectors.frictions = (...args) => delayed("friction", () => original.frictions(...args));
  f.selectors.gaps = (...args) => delayed("gap", () => original.gaps(...args));
  f.selectors.conflicts = (...args) => delayed("conflict", () => original.conflicts(...args));
  const execution = loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors });
  let actual: Awaited<typeof execution> | undefined;
  try {
    await settleScheduledReads();
    for (const name of ["conflict", "gap", "friction"] as const) {
      gates[name].resolve();
      await settleScheduledReads();
    }
  } finally {
    for (const gate of Object.values(gates)) gate.resolve();
    actual = await execution;
  }
  expect(completed).toEqual(["conflict", "gap", "friction"]);
  expect(JSON.stringify(actual)).toBe(JSON.stringify(expected));
});

test("concurrent requests share pending review pages only within their own captured selection", async () => {
  const f = fixture();
  f.problem("P-DEMO", { claim: "C-1" });
  f.event("P-DEMO", 3, "C-2", "claim", "claim.created");
  f.items.set("P-DEMO", [f.claim("P-DEMO", "C-1")]);
  const originalQueue = f.selectors.queue;
  const gates: ReturnType<typeof readGate>[] = [];
  let unblocked = false;
  let formalizationsStarted = 0;
  const sharedPages: [ReviewQueueResponse, ReviewQueueResponse][] = [];
  f.selectors.queue = async (...args) => {
    const page = await originalQueue(...args);
    const gate = readGate();
    gates.push(gate);
    if (!unblocked) await gate.promise;
    return page;
  };
  f.selectors.formalize = async (db, id, cursor, source) => {
    if (!source) throw new Error("Expected the canonical page reader");
    formalizationsStarted++;
    sharedPages.push(await Promise.all([source.load(db, id, cursor), source.load(db, id, cursor)]));
    return { move: null, degraded: false };
  };
  const executions: ReturnType<typeof loadPublicProblemMoves>[] = [];
  let faces: Awaited<ReturnType<typeof loadPublicProblemMoves>>[] = [];
  try {
    executions.push(loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors }));
    await settleScheduledReads();
    expect(formalizationsStarted).toBe(1);
    expect(f.calls).toHaveLength(1);
    expect(gates).toHaveLength(1);
    f.items.set("P-DEMO", [f.claim("P-DEMO", "C-2")]);
    executions.push(loadPublicProblemMoves(f.db, "P-DEMO", { selectors: f.selectors }));
    await settleScheduledReads();
    expect(formalizationsStarted).toBe(2);
    expect(f.calls).toHaveLength(2);
    expect(gates).toHaveLength(2);
  } finally {
    unblocked = true;
    for (const gate of gates) gate.resolve();
    faces = await Promise.all(executions);
  }
  expect(faces[0]?.primary_move?.refs).toEqual(["P-DEMO", "C-1@1"]);
  expect(faces[1]?.primary_move?.refs).toEqual(["P-DEMO", "C-2@1"]);
  expect(sharedPages).toHaveLength(2);
  for (const pair of sharedPages) expect(pair[0]).toBe(pair[1]);
  expect(f.calls).toHaveLength(2);
});
