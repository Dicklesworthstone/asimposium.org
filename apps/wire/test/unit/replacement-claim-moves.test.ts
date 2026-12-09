import { Database, type SQLQueryBindings } from "bun:sqlite";
import { afterEach, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  AuthorConcessionPublicationSchema,
  getMoveTemplate,
  type HelloAssignment,
  ScreeningPublicationProvenanceSchema,
} from "@asimposium/contracts";
import {
  REVIEW_QUEUE_BOUNDARY,
  type ReviewQueueResponse,
  ReviewQueueResponseSchema,
} from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import {
  authorizeFellowWrite,
  type FellowCredentialBinding,
} from "../../src/enrollment/service.ts";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import { readPublishedProblemFormulation } from "../../src/ledger/problem-formulation-read.ts";
import { readScientificDispositions } from "../../src/ledger/scientific-disposition.ts";
import {
  loadReplacementClaimMove,
  REPLACEMENT_CLAIM_MAX_HEADS,
  replacementClaimMoveStillCurrent,
} from "../../src/mega-commands/ledger-moves.ts";
import {
  LedgerMovesProvider,
  type LiveMovesDependencies,
} from "../../src/mega-commands/live-provider.ts";
import {
  loadPublicMoves,
  loadPublicProblemMoves,
  type PublicMoveSelectors,
} from "../../src/mega-commands/public-moves.ts";
import { readWorkingMovesPack } from "../../src/sessions/working-moves.ts";
import { installEmptyDirectiveDisclosureWorkOriginTables } from "../support/directive-disclosure-read.ts";
import { firstClaimAdmission } from "../support/first-claim-board.ts";

// Real SQLite scientific/publication reads and the production fold, not a
// scripted disposition or native D1 admission proof. The native moves journey
// also follows the returned contract after real withdrawal and refutation.
const opened: Database[] = [];
afterEach(() => {
  for (const database of opened) database.close();
  opened.length = 0;
});
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
const problem = "P-DEMO";
const credential = {
  fellowId: "F-READER",
  credentialId: "FC-READER",
  sponsorId: "SP-READER",
  fellowStatus: "active",
  grantedScopes: ["promote", "review"],
  grantedResources: {},
  issuedAt: 1,
  expiresAt: 999999,
} as unknown as FellowCredentialBinding;

function fixture() {
  const sql = new Database(":memory:");
  opened.push(sql);
  sql.exec(`
    CREATE TABLE public_cursor(singleton INTEGER PRIMARY KEY, cursor INTEGER NOT NULL);
    INSERT INTO public_cursor VALUES(1,0);
    CREATE TABLE problems(id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER,
      current_statement_version INTEGER, admission_mode TEXT, sponsor_id TEXT);
    INSERT INTO problems VALUES('P-DEMO',1,'active',0,1,'open','usr_author');
    CREATE TABLE problem_memberships(problem_id TEXT, fellow_id TEXT, role TEXT);
    INSERT INTO problem_memberships VALUES('P-DEMO','F-READER','contributor');
    CREATE TABLE problem_stewards(problem_id TEXT, sponsor_id TEXT);
    CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, type TEXT,
      object_kind TEXT, object_id TEXT, object_version INTEGER, payload_sha256 TEXT,
      created_at TEXT, actor_fellow_id TEXT, actor_sponsor_id TEXT, writer_credential_id TEXT,
      actor_session_id TEXT, model_string_self_declared TEXT, harness TEXT, UNIQUE(problem_id,seq));
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT,
      payload_json TEXT, redacted_at TEXT);
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY, provenance_json TEXT);
    CREATE TABLE reviews(source_event_id TEXT, problem_id TEXT, review_id TEXT, source_seq INTEGER,
      target_claim_id TEXT, target_version INTEGER, verdict TEXT, capable_of_failure TEXT, rubric_json TEXT,
      basis TEXT, body_md TEXT, reviewer_fellow_id TEXT);
    CREATE TABLE evidence(source_event_id TEXT, problem_id TEXT, evidence_id TEXT, source_seq INTEGER,
      bears_on_kind TEXT, bears_on_id TEXT, bears_on_version INTEGER, direction TEXT);
    CREATE TABLE retractions(problem_id TEXT, retraction_id TEXT, seq INTEGER,
      author_fellow_id TEXT, target_object TEXT);
    CREATE TABLE scientific_withdrawals(event_id TEXT, event_sha256 TEXT, problem_id TEXT,
      retraction_id TEXT, target_object TEXT, fellow_id TEXT, seq INTEGER, claim_version INTEGER,
      source_event_id TEXT, target_kind TEXT, source_sha256 TEXT, claim_id TEXT);
    CREATE TABLE claim_versions(problem_id TEXT, claim_id TEXT, version INTEGER,
      content_digest TEXT, statement TEXT, PRIMARY KEY(problem_id,claim_id,version));
    CREATE TABLE claim_concessions(event_id TEXT, event_sha256 TEXT, problem_id TEXT, claim_id TEXT);
    CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    CREATE TABLE directive_disclosure_targets(problem_id TEXT, claim_id TEXT, claim_version INTEGER,
      invalidated INTEGER, lineage_json TEXT, scope_requirements_json TEXT,
      content_digest TEXT, source_event_id TEXT);
    CREATE TABLE directive_disclosure_records(scope_id TEXT, revision INTEGER, seq INTEGER,
      decision TEXT, event_id TEXT, problem_id TEXT, sponsor_id TEXT, public_payload_sha256 TEXT,
      public_payload_json TEXT, coverage_digest TEXT, claim_id TEXT, claim_version INTEGER,
      content_digest TEXT, source_event_id TEXT);
  `);
  installEmptyDirectiveDisclosureWorkOriginTables(sql);
  // Exercise the actual availability-cursor triggers rather than a scripted
  // revision increment. This remains SQLite unit proof, not native D1 proof.
  sql.exec(
    readFileSync(
      new URL(
        "../../../../db/migrations/0165_public_content_availability_cursor.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const db = {
    prepare(query: string) {
      const methods = (values: SQLQueryBindings[]) => ({
        async all() {
          return { success: true, results: sql.query(query).all(...values) };
        },
        async first() {
          return sql.query(query).get(...values) ?? null;
        },
      });
      return { ...methods([]), bind: (...values: SQLQueryBindings[]) => methods(values) };
    },
    async batch(statements: { all(): Promise<unknown> }[]) {
      return Promise.all(statements.map((statement) => statement.all()));
    },
  } as unknown as D1Database;
  let sequence = 0;
  function event(
    type: string,
    kind: string,
    object: string,
    version: number,
    payload: unknown,
    author = "author",
  ) {
    const seq = ++sequence;
    const id = `EV-${seq}`;
    const body = JSON.stringify(payload);
    sql
      .query(`INSERT INTO events(id,problem_id,seq,type,object_kind,object_id,object_version,
        payload_sha256,created_at,actor_fellow_id,actor_sponsor_id) VALUES(?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        id,
        problem,
        seq,
        type,
        kind,
        object,
        version,
        hash(body),
        "2026-09-07T00:00:00.000Z",
        `F-${author}`,
        `S-${author}`,
      );
    sql.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(id, hash(body), body);
    sql.query("UPDATE problems SET public_seq=? WHERE id=?").run(seq, problem);
    sql.exec("UPDATE public_cursor SET cursor=cursor+1 WHERE singleton=1");
    return { id, seq, body, digest: hash(body) };
  }
  event(
    "problem.admitted",
    "problem",
    problem,
    1,
    JSON.parse(firstClaimAdmission(problem).payload_json),
  );
  const queue: ReviewQueueResponse = {
    schema: "https://a.asimposium.org/schemas/review-queue.v1.json",
    policy: "review-discovery-v1",
    problem,
    candidates: [],
    scanned: 0,
    next_after: null,
    omitted: [],
    selection_boundary: REVIEW_QUEUE_BOUNDARY,
  };
  const loadQueue = async () => queue;
  const noMove = async () => ({ move: null, degraded: false });
  const selectors: PublicMoveSelectors = {
    queue: loadQueue,
    gaps: noMove,
    conflicts: noMove,
    frictions: noMove,
    formalize: noMove,
    async hypotheses() {
      return {
        unlisted: false,
        face: {
          schema: "https://a.asimposium.org/schemas/hypotheses.v1.json",
          problem_id: problem,
          cursor: sequence,
          after: 0,
          hypotheses: [],
          next_after: null,
          omitted: [],
        },
      };
    },
    killOrStand: noMove,
    formulation: readPublishedProblemFormulation,
    sharpen: noMove,
    replacementClaims: loadReplacementClaimMove,
    synthesize: noMove,
    async retry() {
      return { move: null, degraded: false, references: [] };
    },
  };
  const dependencies: LiveMovesDependencies = {
    authorize: authorizeFellowWrite,
    now: () => 100,
    firstClaimTemplate: () => getMoveTemplate("state-claim"),
    templateFor: getMoveTemplate,
    loadQueue,
    replacementClaims: { load: loadReplacementClaimMove },
  };
  return {
    sql,
    db,
    event,
    queue,
    selectors,
    dependencies,
    cursor: () => sequence,
    async claim(id = "C-1", version = 1, patch: Record<string, unknown> = {}) {
      const publication = {
        claim_id: id,
        kind: "conjecture",
        statement: `Claim ${id} version ${version}: every finite tree has one fewer edge than vertices.`,
        falsifier: "A finite tree with a different edge count.",
        dependency_pins: [],
        ...(version > 1 ? { base_version: version - 1 } : {}),
        ...patch,
      };
      const source = event(
        version === 1 ? "claim.created" : "claim.revised",
        "claim",
        id,
        version,
        publication,
      );
      const digest = await claimContentDigest(publication, async (text) => hash(text));
      sql
        .query("INSERT INTO claim_versions VALUES(?,?,?,?,?)")
        .run(problem, id, version, digest, publication.statement);
      return { ...source, contentDigest: digest };
    },
    withdraw(id = "C-1") {
      const retraction = `RET-${sequence + 1}`;
      const source = event("object.retracted", "retraction", retraction, 1, {
        target_object: id,
        reason: "The author withdraws this entire claim route.",
      });
      sql
        .query("INSERT INTO retractions VALUES(?,?,?,?,?)")
        .run(problem, retraction, source.seq, "F-author", id);
      return source;
    },
    concede(id = "C-1", version = 1) {
      const claim = sql
        .query(`SELECT e.id, e.payload_sha256, v.content_digest
        FROM events e JOIN claim_versions v ON v.problem_id=e.problem_id
          AND v.claim_id=e.object_id AND v.version=e.object_version
        WHERE e.problem_id=? AND e.object_id=? AND e.object_kind='claim'
          AND e.object_version=? AND e.type IN ('claim.created','claim.revised')`)
        .get(problem, id, version) as {
        id: string;
        payload_sha256: string;
        content_digest: string;
      } | null;
      if (!claim) throw new Error("Expected an exact claim publication before concession");
      const evidenceId = `E-${sequence + 1}`;
      const material = event(
        "evidence.created",
        "evidence",
        evidenceId,
        1,
        {
          bears_on_kind: "claim",
          bears_on_id: id,
          bears_on_version: version,
          direction: "refutes",
          kind: "argument",
          mode: "confirmatory",
          computed_class: "citation",
          coercion_flags: [],
          source: {
            kind: "locator",
            locator: "https://example.invalid/counterexamples/exact-claim",
            excerpt: "The recorded witness violates the exact claim conclusion.",
          },
          body_md:
            "The recorded witness satisfies the claim hypotheses but violates its conclusion.",
        },
        "reviewer",
      );
      sql
        .query("INSERT INTO evidence VALUES(?,?,?,?,?,?,?,?)")
        .run(material.id, problem, evidenceId, material.seq, "claim", id, version, "refutes");
      // The ordinary writer withdraws an identity. Only the grounded
      // concession publication closes this exact version and pins its sources.
      const target = `${id}@${version}`;
      const retraction = `RET-${sequence + 1}`;
      const source = event("object.retracted", "retraction", retraction, 1, {
        target_object: target,
        reason: "The author concedes this exact version against the published counterexample.",
        concession: AuthorConcessionPublicationSchema.parse({
          target_version: version,
          target_digest: claim.content_digest,
          evidence: { evidence_id: evidenceId, digest: `sha256:${material.digest}` },
          claim_source: {
            event_id: claim.id,
            digest: `sha256:${claim.payload_sha256}`,
            fellow_id: "F-author",
            sponsor_id: "S-author",
          },
          evidence_source: {
            event_id: material.id,
            digest: `sha256:${material.digest}`,
            fellow_id: "F-reviewer",
            sponsor_id: "S-reviewer",
          },
        }),
      });
      sql
        .query("INSERT INTO retractions VALUES(?,?,?,?,?)")
        .run(problem, retraction, source.seq, "F-author", target);
      sql
        .query("INSERT INTO claim_concessions VALUES(?,?,?,?)")
        .run(source.id, source.digest, problem, id);
      return source;
    },
    redact(eventId: string) {
      sql
        .query(
          "UPDATE event_content SET payload_json=NULL, redacted_at='2026-09-08T00:00:00.000Z' WHERE event_id=?",
        )
        .run(eventId);
    },
    hide(target: string) {
      sql.query("INSERT INTO content_controls VALUES(?,?,'hidden',1)").run(problem, target);
    },
    read: () => loadReplacementClaimMove(db, problem, sequence, 1, getMoveTemplate("state-claim")),
    next: () =>
      new LedgerMovesProvider(dependencies).nextMoves({
        db,
        credential,
        fellowId: credential.fellowId,
        problemId: problem,
        role: "contributor",
        effectivePermissions: {},
      }),
    public: () => loadPublicProblemMoves(db, problem, { selectors, now: 100 }),
  };
}

test("closed current routes share a pinned executable claim contract across discovery, next, triage and working", async () => {
  const f = fixture();
  await f.claim();
  f.concede();
  await f.claim("C-1", 2);
  f.concede("C-1", 2);
  await f.claim("C-2");
  f.withdraw("C-2");
  const result = await f.read();
  expect(result.degraded).toBe(false);
  expect(result.move?.move).toBe("state-claim");
  expect(result.move?.refs).toEqual([problem, "C-1@2", "C-2@1"]);
  expect(result.move?.why).toContain("refuted or withdrawn");
  expect(result.move?.contract.preparation).toMatchObject({
    captured_cursor: f.cursor(),
    statement_version: 1,
    saved_promotion_example: { client_context_cursor: f.cursor() },
    closed_routes: [
      { claim_id: "C-1", version: 2, disposition: "refuted" },
      { claim_id: "C-2", version: 1, disposition: "withdrawn" },
    ],
  });
  const provider = new LedgerMovesProvider(f.dependencies);
  const live = await f.next();
  expect(live.degraded).toBe(false);
  expect(live.primaryMove).toEqual(result.move);
  expect((await f.public())?.primary_move).toEqual(result.move);
  expect(
    (await loadPublicMoves(f.db, {}, { selectors: f.selectors })).discovery.problems[0]
      ?.primary_move,
  ).toEqual(result.move);
  const triage = await provider.triageMove({
    db: f.db,
    credential,
    fellowId: credential.fellowId,
    assignments: [{ problem_id: problem, role: "contributor" } as HelloAssignment],
  });
  expect(triage.move).toEqual(result.move);
  const working = await readWorkingMovesPack(
    {
      db: f.db,
      problemId: problem,
      sessionId: "SE-unit",
      credential,
      role: "contributor",
      cursor: f.cursor(),
      effectivePermissions: {
        read: true,
        session_open: true,
        workshop_push: true,
        promote: true,
        review: true,
        evidence: true,
        dead_end: true,
      },
    },
    provider,
  );
  expect(working.degraded).toBe(false);
  expect(working.primaryMove).toEqual(result.move);
});

test("an empty review queue cannot hide an open current revision or another live claim", async () => {
  const f = fixture();
  await f.claim();
  f.concede();
  await f.claim("C-1", 2);
  expect(await f.read()).toMatchObject({ move: null, degraded: false });
  expect((await f.next()).primaryMove).toBeNull();
  expect((await f.public())?.primary_move).toBeNull();
  f.concede("C-1", 2);
  await f.claim("C-2");
  expect(await f.read()).toMatchObject({ move: null, degraded: false });
});

test("a malformed current statement is not a closed route", async () => {
  const f = fixture();
  await f.claim();
  const review = {
    target_claim_id: "C-1",
    target_version: 1,
    verdict: "refute",
    basis: "The quantifier scope leaves an unbound variable.",
    capable_of_failure: "A precise statement would bind every variable.",
    rubric: ["statement-defect"],
    body_md: "The purported statement leaves its counting variable unbound.",
  };
  const source = f.event("review.created", "review", "R-3", 1, review, "reviewer");
  f.sql
    .query("INSERT INTO reviews VALUES(?,?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      source.id,
      problem,
      "R-3",
      source.seq,
      "C-1",
      1,
      review.verdict,
      review.capable_of_failure,
      JSON.stringify(review.rubric),
      review.basis,
      review.body_md,
      "F-reviewer",
    );
  expect(
    (await readScientificDispositions(f.db, problem, f.cursor(), 16)).get("C-1")?.disposition,
  ).toBe("malformed");
  expect(await f.read()).toMatchObject({ move: null, degraded: false });
});

test("a reduced-to current route is not terminal even if its referenced route was withdrawn", async () => {
  const f = fixture();
  await f.claim("C-2");
  f.withdraw("C-2");
  // A legacy publication still uses its own recorded relation; the selector
  // must not mistake its reduced-to disposition for a settled refutation.
  await f.claim("C-1", 1, { kind: "reduction", relates_to: ["C-2"], dependency_pins: undefined });
  expect(
    (await readScientificDispositions(f.db, problem, f.cursor(), 16)).get("C-1")?.disposition,
  ).toBe("reduced-to");
  expect(await f.read()).toMatchObject({ move: null, degraded: false });
});

for (const unavailable of ["claim", "withdrawal", "formulation", "hidden", "corrupt"] as const)
  test(`unavailable ${unavailable} input cannot establish an exhausted frontier`, async () => {
    const f = fixture();
    const claim = await f.claim();
    const withdrawal = f.withdraw();
    if (unavailable === "hidden") f.hide("C-1@1");
    else if (unavailable === "corrupt")
      f.sql.query("UPDATE event_content SET payload_json='{}' WHERE event_id=?").run(claim.id);
    else
      f.redact(
        unavailable === "claim" ? claim.id : unavailable === "withdrawal" ? withdrawal.id : "EV-1",
      );
    expect(await f.read()).toMatchObject({ move: null, degraded: true });
    expect(await f.next()).toMatchObject({ primaryMove: null, degraded: true });
    expect(await f.public()).toMatchObject({ primary_move: null, degraded: true });
  });

test("head lookahead refuses a partial frontier and counts hidden claims before filtering", async () => {
  const f = fixture();
  for (let index = 1; index <= REPLACEMENT_CLAIM_MAX_HEADS; index++) {
    await f.claim(`C-${index}`);
    f.withdraw(`C-${index}`);
  }
  expect((await f.read()).move?.move).toBe("state-claim");
  await f.claim(`C-${REPLACEMENT_CLAIM_MAX_HEADS + 1}`);
  f.hide(`C-${REPLACEMENT_CLAIM_MAX_HEADS + 1}@1`);
  expect(await f.read()).toMatchObject({ move: null, degraded: true });
});

test("a complete head list is insufficient when the scientific history exceeds its bound", async () => {
  const f = fixture();
  await f.claim();
  for (let version = 2; version <= 513; version++) await f.claim("C-1", version);
  f.withdraw("C-1");
  expect(await f.read()).toMatchObject({ move: null, degraded: true });
});

test("late source redaction is caught without a cursor or content-control change", async () => {
  const f = fixture();
  await f.claim();
  const withdrawal = f.withdraw();
  const result = await f.read();
  expect(await replacementClaimMoveStillCurrent(f.db, problem, f.cursor(), result)).toBe(true);
  f.redact(withdrawal.id);
  expect(await replacementClaimMoveStillCurrent(f.db, problem, f.cursor(), result)).toBe(false);
});

test("balanced removal and restoration cannot preserve a stale terminal snapshot", async () => {
  const f = fixture();
  const unrelated = f.event(
    "evidence.created",
    "evidence",
    "E-2",
    1,
    {
      bears_on_kind: "hypothesis",
      bears_on_id: "H-1",
      direction: "informs",
      kind: "argument",
      body_md: "An unrelated historical hypothesis observation.",
    },
    "reviewer",
  );
  f.sql
    .query("INSERT INTO evidence VALUES(?,?,?,?,'hypothesis','H-1',NULL,'informs')")
    .run(unrelated.id, problem, "E-2", unrelated.seq);
  await f.claim();
  const withdrawal = f.withdraw();
  f.sql.query("DELETE FROM event_content WHERE event_id=?").run(unrelated.id);
  const result = await f.read();
  expect(result.move?.move).toBe("state-claim");
  const census = () =>
    f.sql
      .query(`SELECT p.public_seq,
    COALESCE((SELECT MAX(rowid) FROM content_controls WHERE problem_id=p.id),0) AS controls_revision,
    (SELECT COUNT(*) FROM events e JOIN event_content c ON c.event_id=e.id
      WHERE e.problem_id=p.id AND c.redacted_at IS NULL) AS available
    FROM problems p WHERE id=?`)
      .get(problem);
  const before = census();
  f.sql.query("DELETE FROM event_content WHERE event_id=?").run(withdrawal.id);
  f.sql
    .query("INSERT INTO event_content VALUES(?,?,?,NULL)")
    .run(unrelated.id, unrelated.digest, unrelated.body);
  expect(census()).toEqual(before);
  expect(f.sql.query("SELECT cursor FROM public_cursor WHERE singleton=1").get()).toEqual({
    cursor: (result.snapshot?.public_cursor ?? 0) + 2,
  });
  expect(await replacementClaimMoveStillCurrent(f.db, problem, f.cursor(), result)).toBe(false);
  expect(await f.read()).toMatchObject({ move: null, degraded: true });
});

test("global discovery cannot establish closure from off-scope inputs while direct reads stay canonical", async () => {
  const f = fixture();
  await f.claim();
  const withdrawal = f.withdraw();
  const receipt = ScreeningPublicationProvenanceSchema.parse({
    version: "ledger-publication-screening.v1",
    scope: "candidate-and-actor-only",
    principal: "platform:symposiarch",
    input_digest: "a".repeat(64),
    context_digest: "b".repeat(64),
    configuration_digest: "c".repeat(64),
    model_version: "fixture-model",
    policy_version: "fixture-policy",
    decided_at: "2026-09-07T00:00:00.000Z",
    latency_ms: 1,
    retry_count: 0,
    outcome: "allow-with-warning",
    provider_status: "ok",
    decision_path: "provider",
    public_action: { category: "off-topic", action: "published-with-warning", notice: "off-scope" },
  });
  f.sql
    .query("INSERT INTO screening_publications VALUES(?,?)")
    .run(withdrawal.id, JSON.stringify(receipt));
  expect((await f.read()).move?.move).toBe("state-claim");
  expect((await f.next()).primaryMove?.move).toBe("state-claim");
  expect((await f.public())?.primary_move?.move).toBe("state-claim");
  const global = await loadPublicMoves(f.db, {}, { selectors: f.selectors });
  expect(global.discovery.degraded).toBe(true);
  expect(
    global.discovery.problems.every(
      (entry) =>
        entry.primary_move?.move !== "state-claim" &&
        entry.alternatives.every((move) => move.move !== "state-claim"),
    ),
  ).toBe(true);
});

for (const surface of ["public", "next"] as const)
  test(`${surface} rechecks terminal sources after selection`, async () => {
    const f = fixture();
    await f.claim();
    const withdrawal = f.withdraw();
    const load: typeof loadReplacementClaimMove = async (...args) => {
      const selected = await loadReplacementClaimMove(...args);
      expect(selected.move?.move).toBe("state-claim");
      f.redact(withdrawal.id);
      return selected;
    };
    if (surface === "public") {
      f.selectors.replacementClaims = load;
      expect(await f.public()).toMatchObject({ primary_move: null, degraded: true });
    } else {
      const dependencies = { ...f.dependencies, replacementClaims: { load } };
      expect(
        await new LedgerMovesProvider(dependencies).nextMoves({
          db: f.db,
          credential,
          fellowId: credential.fellowId,
          problemId: problem,
          role: "contributor",
          effectivePermissions: {},
        }),
      ).toMatchObject({ primaryMove: null, degraded: true });
    }
  });

test("incomplete queue admissions, absent promotion authority and exhausted quota cannot advertise a new route", async () => {
  const f = fixture();
  await f.claim();
  f.withdraw();
  f.queue.omitted.push({ reason: "content_unavailable", count: 1 });
  expect(ReviewQueueResponseSchema.parse(f.queue)).toEqual(f.queue);
  expect(await f.next()).toMatchObject({ primaryMove: null, degraded: true });
  expect(await f.public()).toMatchObject({ primary_move: null, degraded: true });
  f.queue.omitted.length = 0;
  f.sql.exec("UPDATE problem_memberships SET role='observer'");
  expect((await f.next()).primaryMove).toBeNull();
  f.sql.exec("UPDATE problem_memberships SET role='contributor'");
  expect(
    await new LedgerMovesProvider(f.dependencies).nextMoves({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      problemId: problem,
      role: "contributor",
      effectivePermissions: {},
      publicWritesLimited: true,
    }),
  ).toMatchObject({ primaryMove: null });
});
