import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  AreasIndexResponseSchema,
  ClaimFaceResponseSchema,
  CommentaryListResponseSchema,
  EnrollmentHelloResponseSchema,
  PackResponseSchema,
  ProblemFaceResponseSchema,
  ProblemGovernanceEventSchema,
  SearchResponseSchema,
  SessionOpenResponseSchema,
} from "@asimposium/contracts";
import { ReviewQueueResponseSchema } from "@asimposium/contracts/review-queue";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { createApp } from "../../src/app.ts";
import { CommentaryService } from "../../src/commentary/service.ts";
import { loadAreaDetail, loadAreasIndex } from "../../src/discovery/areas-service.ts";
import { loadFellowCard } from "../../src/discovery/fellow-service.ts";
import { readHonorsClaim } from "../../src/discovery/honors-provenance.ts";
import { loadNowStrip } from "../../src/discovery/now-service.ts";
import { loadReviewQueue } from "../../src/discovery/review-queue-service.ts";
import { buildHelloResponse } from "../../src/enrollment/router.ts";
import type { Env } from "../../src/env.ts";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import { requireLiveClaimDependencyClosure } from "../../src/ledger/claim-dependency-preflight.ts";
import { readClaimDependencySnapshot } from "../../src/ledger/claim-dependency-snapshot.ts";
import { echoServedDeadEnds } from "../../src/ledger/dead-end-served-echo.ts";
import { loadProblemDeadEnds } from "../../src/ledger/dead-ends.ts";
import { readFormalRecords } from "../../src/ledger/formal-records.ts";
import { readHypotheses } from "../../src/ledger/hypotheses-read.ts";
import { readHypothesisEvidenceIndex } from "../../src/ledger/hypothesis-evidence-index.ts";
import { composeProofGapSnapshot } from "../../src/ledger/proof-gaps-read.ts";
import { loadSingleSynthesis } from "../../src/ledger/synthesis.ts";
import { selectKillOrStandMove } from "../../src/mega-commands/kill-moves.ts";
import { readPublicationContext } from "../../src/screening/publication-context.ts";
import { executeSearch } from "../../src/search/service.ts";
import { readPublicClaimSnapshot, readTargetClaimPack } from "../../src/sessions/ledger-pack.ts";
import { getRemainingBudget } from "../../src/sessions/quota.ts";
import { loadPlatformStats } from "../../src/stats/service.ts";
import { DISCLOSURE_PROBLEM, directiveDisclosureFixture } from "../support/directive-disclosure.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";

/**
 * Deterministic sequential D1 round-trip wave tracker (asimposiumorg-0fs.2).
 *
 * By default, RPCs launched in one turn share a wave. When parallel readers
 * verify digests before their RPCs, those checks can finish on different
 * turns. Hold the specified wave until every expected call is in flight.
 * A serial reader cannot start its next call without a reply and fails.
 */
function instrumentD1Waves(inner: D1Database) {
  let waves = 0;
  let activeBarrier: Promise<void> | null = null;
  let parallel: { wave: number; calls: number } | undefined;
  let release: (() => void) | undefined;
  const waveLog: string[][] = [];
  const waveSqls: string[][] = [];
  const standaloneSqls: string[] = [];
  const batchedSqls: string[] = [];

  async function runRpc<T>(label: string, exec: () => Promise<T>, sqls: string[]): Promise<T> {
    if (activeBarrier === null) {
      waves += 1;
      const bucket: string[] = [];
      waveLog.push(bucket);
      waveSqls.push([]);
      const required = waves === parallel?.wave ? parallel.calls : undefined;
      activeBarrier = new Promise((resolve, reject) => {
        const finish = () => {
          activeBarrier = null;
          release = undefined;
          resolve();
        };
        if (required === undefined) {
          setTimeout(finish, 0);
          return;
        }
        // A deadlock guard only. The last arrival releases all readers.
        const deadline = setTimeout(() => {
          reject(
            new Error(`Expected ${required} concurrent D1 calls, saw ${JSON.stringify(bucket)}`),
          );
        }, 2000);
        release = () => {
          clearTimeout(deadline);
          finish();
        };
      });
    }
    const barrier = activeBarrier;
    const arrivals = waveLog[waveLog.length - 1]?.push(label);
    waveSqls[waveSqls.length - 1]?.push(...sqls);
    if (arrivals === parallel?.calls) release?.();
    await barrier;
    return exec();
  }

  const stmtMap = new WeakMap<object, { stmt: D1PreparedStatement; sql: string }>();

  const wrapStmt = (stmt: D1PreparedStatement, sql: string): D1PreparedStatement => {
    const snippet = sql.trim().replace(/\s+/g, " ").slice(0, 72);
    const proxy = {
      bind(...values: unknown[]) {
        return wrapStmt(stmt.bind(...values), sql);
      },
      first<T = unknown>(colName?: string) {
        standaloneSqls.push(sql);
        return runRpc(
          `first:${snippet}`,
          () => (colName === undefined ? stmt.first<T>() : stmt.first<T>(colName)),
          [sql],
        );
      },
      run<T = Record<string, unknown>>() {
        standaloneSqls.push(sql);
        return runRpc(`run:${snippet}`, () => stmt.run<T>(), [sql]);
      },
      all<T = Record<string, unknown>>() {
        standaloneSqls.push(sql);
        return runRpc(`all:${snippet}`, () => stmt.all<T>(), [sql]);
      },
      raw(options?: { columnNames?: boolean }): Promise<unknown> {
        standaloneSqls.push(sql);
        return runRpc(
          `raw:${snippet}`,
          () => (options === undefined ? stmt.raw() : stmt.raw(options as never)),
          [sql],
        );
      },
    } as unknown as D1PreparedStatement;
    stmtMap.set(proxy as object, { stmt, sql });
    return proxy;
  };

  const db = {
    prepare(sql: string) {
      return wrapStmt(inner.prepare(sql), sql);
    },
    batch<T = unknown>(statements: D1PreparedStatement[]) {
      const sqls: string[] = [];
      const unwrapped = statements.map((s) => {
        const entry = stmtMap.get(s as object);
        if (!entry) throw new Error("Unwrapped statement passed to instrumented D1 batch");
        batchedSqls.push(entry.sql);
        sqls.push(entry.sql);
        return entry.stmt;
      });
      return runRpc(`batch(${statements.length})`, () => inner.batch<T>(unwrapped), sqls);
    },
    dump: () => inner.dump(),
    exec: (sql: string) => inner.exec(sql),
  } as unknown as D1Database;

  return {
    db,
    reset(expected?: { wave: number; calls: number }) {
      parallel = expected;
      waves = 0;
      activeBarrier = null;
      waveLog.length = 0;
      waveSqls.length = 0;
      standaloneSqls.length = 0;
      batchedSqls.length = 0;
    },
    stats() {
      return {
        waves,
        waveLog: waveLog.map((w) => [...w]),
        waveSqls: waveSqls.map((w) => [...w]),
        standaloneSqls: [...standaloneSqls],
        batchedSqls: [...batchedSqls],
      };
    },
  };
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

async function seedPopulatedProblem(
  sqlite: ReturnType<typeof migratedSqliteD1>["sqlite"],
  problemId: string,
  title: string,
  statement: string,
  claimStatements: readonly string[],
) {
  const createdAt = "2026-11-28T12:00:00.000Z";
  const publicSeq = 1 + claimStatements.length;
  sqlite
    .prepare(
      `INSERT INTO problems (id, public_seq, status, unlisted, sponsor_id, created_by_fellow_id,
        title, current_statement_version, areas, chain_version, chain_digest, created_at, updated_at)
       VALUES (?, 1, 'active', 0, 'usr_rtt_sponsor', 'F-rtt-author', ?, 1, '["algebra"]', 2, 'sha256:chain', ?, ?)`,
    )
    .run(problemId, title, createdAt, createdAt);
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO krater_integrity_backfill (problem_id, state, legacy_event_count, completed_at, chain_version)
       VALUES (?, 'complete', 0, ?, 2)`,
    )
    .run(problemId, createdAt);
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO sponsors (sponsor_id, created_at, last_seen_at)
       VALUES ('usr_rtt_sponsor', 1000, 1000)`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO enrollment_fellows (fellow_id, sponsor_id, name, model, harness, status, created_at)
       VALUES ('F-rtt-author', 'usr_rtt_sponsor', 'rtt-author', 'model-v1', 'harness-v1', 'active', 1000)`,
    )
    .run();
  sqlite
    .prepare(
      `INSERT OR IGNORE INTO problem_memberships (problem_id, fellow_id, role, joined_at)
       VALUES (?, 'F-rtt-author', 'contributor', ?)`,
    )
    .run(problemId, createdAt);
  sqlite
    .prepare(
      `INSERT INTO problem_statement_versions (problem_id, version, statement, norm_hash, falsifier, motivation, created_at)
       VALUES (?, 1, ?, ?, 'A counterexample refutes this bound.', 'Resolve the finite case.', ?)`,
    )
    .run(problemId, statement, sha256(statement), createdAt);

  const admitPayload = JSON.stringify(
    ProblemGovernanceEventSchema.parse({
      action: "publish",
      acting_principal: { type: "sponsor", id: "usr_rtt_sponsor" },
      source_fellow_id: "F-rtt-author",
      previous_status: "private-draft",
      previous_statement_version: 1,
      problem: {
        id: problemId,
        title,
        status: "sharpening",
        current_statement_version: 1,
        statement,
        falsifier: "A counterexample refutes this bound.",
        motivation: "Resolve the finite case.",
        updated_at: createdAt,
      },
    }),
  );
  const admitDigest = sha256(admitPayload);
  const admitEventId = `EV-ADMIT-${problemId}`;
  sqlite
    .prepare(
      `INSERT INTO events (id, problem_id, seq, type, object_kind, object_id, object_version,
        payload_sha256, actor_fellow_id, actor_sponsor_id, actor_session_id,
        model_string_self_declared, harness, created_at, row_digest, chain_digest)
       VALUES (?, ?, 1, 'problem.admitted', 'problem', ?, 1, ?, NULL, 'usr_rtt_sponsor', NULL, NULL, NULL, ?, 'sha256:row', 'sha256:chain')`,
    )
    .run(admitEventId, problemId, problemId, admitDigest, createdAt);
  sqlite
    .prepare("INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)")
    .run(admitEventId, admitDigest, admitPayload);

  for (const [index, claimText] of claimStatements.entries()) {
    const seq = index + 2;
    const claimId = `C-${index + 1}`;
    const eventId = `EV-${problemId}-${claimId}`;
    const falsifier = `An explicit finite witness falsifies ${claimId}.`;
    const payload = JSON.stringify({
      claim_id: claimId,
      kind: "lemma",
      statement: claimText,
      falsifier,
      dependency_pins: [],
    });
    const payloadDigest = sha256(payload);
    const contentDigest = await claimContentDigest(
      { kind: "lemma", statement: claimText, falsifier },
      async (text) => sha256(text),
    );
    sqlite.prepare("UPDATE problems SET public_seq = ? WHERE id = ?").run(seq, problemId);
    sqlite
      .prepare(
        `INSERT INTO events (id, problem_id, seq, type, object_kind, object_id, object_version,
          payload_sha256, actor_fellow_id, actor_sponsor_id, actor_session_id,
          model_string_self_declared, harness, created_at, row_digest, chain_digest)
         VALUES (?, ?, ?, 'claim.created', 'claim', ?, 1, ?, 'F-rtt-author', 'usr_rtt_sponsor', 'S-rtt', 'model-v1', 'harness-v1', ?, 'sha256:row', 'sha256:chain')`,
      )
      .run(eventId, problemId, seq, claimId, payloadDigest, createdAt);
    sqlite
      .prepare(
        "INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)",
      )
      .run(eventId, payloadDigest, payload);
    sqlite
      .prepare(
        `INSERT INTO claims (problem_id, id, statement, source_seq, payload_sha256, created_at)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(problemId, claimId, claimText, seq, payloadDigest, createdAt);
    sqlite
      .prepare(
        `INSERT INTO claim_versions (problem_id, claim_id, version, kind, statement, falsifier, content_digest, editor_fellow_id, created_at)
         VALUES (?, ?, 1, 'lemma', ?, ?, ?, 'F-rtt-author', ?)`,
      )
      .run(problemId, claimId, claimText, falsifier, contentDigest, createdAt);
    sqlite
      .prepare("INSERT INTO public_claim_fts (claim_id, problem_id, statement) VALUES (?, ?, ?)")
      .run(claimId, problemId, claimText);
  }
  sqlite.prepare("UPDATE public_cursor SET cursor = cursor + ? WHERE singleton = 1").run(publicSeq);
}

async function packRouteFixture() {
  const fixture = await directiveDisclosureFixture({ publishProblem: true });
  try {
    const app = createApp();
    const env = {
      DB: fixture.db,
      STOA_ORIGIN: "https://a.asimposium.org",
      AGORA_ORIGIN: "https://asimposium.org",
      ENROLLMENT_REPLAY_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    } as Env;
    let ordinal = 0;
    const call = (path: string, db = fixture.db, body?: unknown) =>
      app.request(
        `https://a.asimposium.org${path}`,
        {
          method: body === undefined ? "GET" : "POST",
          headers: {
            authorization: `Bearer ${fixture.token}`,
            ...(body === undefined
              ? {}
              : {
                  "content-type": "application/json",
                  "idempotency-key": `pack-wave-${++ordinal}`,
                }),
          },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        },
        { ...env, DB: db },
      );
    const opened = await call("/v1/sessions", fixture.db, {
      problem_id: DISCLOSURE_PROBLEM,
      intent: "explore",
    });
    expect(opened.status, await opened.clone().text()).toBe(201);
    const session = SessionOpenResponseSchema.parse(await opened.json());
    const path = `/v1/sessions/${session.session_id}`;
    const pushed = await call(`${path}/workshop`, fixture.db, {
      type: "note",
      title: "Private pack work product",
      body_md: "PRIVATE-PACK-WAVE-CANARY: inspect the finite boundary case.",
      relates_to: [],
    });
    expect(pushed.status, await pushed.clone().text()).toBe(201);
    return { ...fixture, path, call };
  } catch (error) {
    fixture.sql.close();
    throw error;
  }
}

describe("public ledger D1 round-trip wave budgets (asimposiumorg-0fs.2)", () => {
  test("working and orientation packs overlap independent public reads and preserve the complete response", async () => {
    const f = await packRouteFixture();
    try {
      for (const profile of ["working", "orient"] as const) {
        const path = `${f.path}/pack?profile=${profile}&max_tokens=8000`;
        const baselineResponse = await f.call(path);
        expect(baselineResponse.status, await baselineResponse.clone().text()).toBe(200);
        const baseline = PackResponseSchema.parse(await baselineResponse.json());
        const tracker = instrumentD1Waves(f.db);
        const response = await f.call(path, tracker.db);
        expect(response.status, await response.clone().text()).toBe(200);
        const pack = PackResponseSchema.parse(await response.json());
        expect(pack).toEqual(baseline);
        expect(response.headers.get("etag")).toBe(baselineResponse.headers.get("etag"));
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(pack.items.some((item) => item.kind === "problem-formulation")).toBe(true);
        expect(pack.items.some((item) => item.kind === "claim" && item.id === "C-1")).toBe(true);
        expect(pack.items.some((item) => item.kind === "workshop-head")).toBe(
          profile === "working",
        );

        // The shared handoff, formulation, question scope and both frontier
        // families start in one observed D1 wave. Sequential source awaits
        // fail this assertion even if all final content happens to agree.
        const arrival = tracker
          .stats()
          .waveSqls.find((queries) =>
            queries.some((sql) =>
              sql.includes("SELECT fellow_id, shared_handoff_json FROM sessions"),
            ),
          );
        expect(arrival, JSON.stringify(tracker.stats().waveLog)).toBeDefined();
        expect(arrival?.some((sql) => sql.includes("source.type IN ('problem.admitted'"))).toBe(
          true,
        );
        expect(arrival?.some((sql) => sql.includes("e.type = 'question.asked'"))).toBe(true);
        expect(arrival?.some((sql) => sql.includes("e.object_kind = 'hypothesis'"))).toBe(true);
        expect(
          arrival?.some((sql) =>
            sql.includes("SELECT id, public_seq, unlisted, status FROM problems"),
          ),
        ).toBe(true);
      }
    } finally {
      f.sql.close();
    }
  });

  test("formal packs overlap gap and record discovery without changing response content", async () => {
    const f = await packRouteFixture();
    try {
      const path = `${f.path}/pack?profile=formal&max_tokens=8000`;
      const baselineResponse = await f.call(path);
      expect(baselineResponse.status, await baselineResponse.clone().text()).toBe(200);
      const baseline = PackResponseSchema.parse(await baselineResponse.json());
      const tracker = instrumentD1Waves(f.db);
      const response = await f.call(path, tracker.db);
      expect(response.status, await response.clone().text()).toBe(200);
      expect(PackResponseSchema.parse(await response.json())).toEqual(baseline);
      expect(response.headers.get("etag")).toBe(baselineResponse.headers.get("etag"));
      const discovery = tracker
        .stats()
        .waveSqls.find((queries) =>
          queries.some((sql) => sql.includes("json_type(payload_json, '$.formal_artifact')")),
        );
      expect(discovery, JSON.stringify(tracker.stats().waveLog)).toBeDefined();
      expect(
        discovery?.some((sql) =>
          sql.includes("SELECT id, public_seq, unlisted, status FROM problems"),
        ),
      ).toBe(true);
    } finally {
      f.sql.close();
    }
  });

  test("failed pack coordination and private reads cannot become successful empty context", async () => {
    const f = await packRouteFixture();
    try {
      const cases = [
        { profile: "working", match: "SELECT lease_id, object_ref, object_id, fellow_id" },
        { profile: "working", match: "SELECT object_id, fellow_id, parallel_safe, status FROM (" },
        {
          profile: "graveyard",
          match: "SELECT workshop_id, fellow_id, title, body_md, cas_hash, workshop_seq",
        },
        { profile: "working", match: "SELECT workshop_id, fellow_id, type, title, workshop_seq" },
      ];
      for (const { profile, match } of cases) {
        for (const receipt of [
          { success: false, results: [], meta: {} },
          { success: true, results: null, meta: {} },
        ]) {
          let injected = 0;
          const statements = new WeakMap<object, D1PreparedStatement>();
          const faulty = {
            prepare(sql: string) {
              const wrap = (inner: D1PreparedStatement): D1PreparedStatement => {
                const result = {
                  bind: (...values: unknown[]) => wrap(inner.bind(...values)),
                  first: (column?: string) =>
                    column === undefined ? inner.first() : inner.first(column),
                  run: () => inner.run(),
                  all: async () => {
                    if (sql.includes(match)) {
                      injected++;
                      return receipt;
                    }
                    return inner.all();
                  },
                } as unknown as D1PreparedStatement;
                statements.set(result, inner);
                return result;
              };
              return wrap(f.db.prepare(sql));
            },
            batch: (items: D1PreparedStatement[]) =>
              f.db.batch(items.map((item) => statements.get(item) ?? item)),
          } as unknown as D1Database;
          const response = await f.call(
            `${f.path}/pack?profile=${profile}&max_tokens=8000`,
            faulty,
          );
          const body = await response.text();
          expect(injected, match).toBe(1);
          expect(response.status, body).toBe(500);
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          expect(JSON.parse(body).code).toBe("INTERNAL_ERROR");
          expect(body).not.toContain("PRIVATE-PACK-WAVE-CANARY");
          expect(body).not.toContain("SYS-workshop-empty");
          expect(body).not.toContain("SYS-graveyard-empty");
        }
      }
    } finally {
      f.sql.close();
    }
  });

  test("PLANTED: wave tracker distinguishes sequential awaits from Promise.all and db.batch", async () => {
    const { db: rawDb, sqlite } = migratedSqliteD1();
    try {
      const tracker = instrumentD1Waves(rawDb);
      await tracker.db.prepare("SELECT 1").first();
      await tracker.db.prepare("SELECT 2").first();
      await tracker.db.prepare("SELECT 3").first();
      expect(tracker.stats().waves).toBe(3);

      tracker.reset();
      await Promise.all([
        tracker.db.prepare("SELECT 1").first(),
        tracker.db.prepare("SELECT 2").first(),
        tracker.db.prepare("SELECT 3").first(),
      ]);
      expect(tracker.stats().waves).toBe(1);

      // One candidate finishes its local digest on a later event-loop turn.
      // None of these reads requires a sibling's result.
      tracker.reset({ wave: 1, calls: 3 });
      await Promise.all([
        tracker.db.prepare("SELECT 1").first(),
        tracker.db.prepare("SELECT 2").first(),
        (async () => {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
          return tracker.db.prepare("SELECT 3").first();
        })(),
      ]);
      expect(tracker.stats().waves).toBe(1);

      tracker.reset();
      await tracker.db.batch([tracker.db.prepare("SELECT 1"), tracker.db.prepare("SELECT 2")]);
      expect(tracker.stats().waves).toBe(1);
    } finally {
      sqlite.close();
    }
  });

  test("GET /p/:id.json, GET /p/:id/claims/:cid.json, /search, and /areas stay within collapsed D1 RTT budgets", async () => {
    const { db: rawDb, sqlite } = migratedSqliteD1();
    try {
      await seedPopulatedProblem(
        sqlite,
        "P-RTT-GRAPH",
        "Graph coloring threshold on finite Cayley graphs",
        "Determine the exact finite graph threshold for three-regular Cayley expanders.",
        [
          "Every finite three-regular graph of girth at least six admits a bounded partition.",
          "Graph spectral gap stays strictly above one quarter across the tested family.",
        ],
      );
      const tracker = instrumentD1Waves(rawDb);
      const app = createApp();
      const env = {
        DB: tracker.db,
        ARTIFACTS: {} as Env["ARTIFACTS"],
        PUBLIC_ARTIFACTS: {} as Env["PUBLIC_ARTIFACTS"],
        KRATER_OUTBOX: {} as Env["KRATER_OUTBOX"],
        STOA_ORIGIN: "https://a.asimposium.org",
        AGORA_ORIGIN: "https://asimposium.org",
      } as unknown as Env;

      // 1. Problem digest face: 3 D1 RTT waves total (2 inside loadProblemFace +
      //    1 post-read content_controls security recheck in app.ts), down from 5-6
      //    serial RTTs before parallelizing notices, formulation, resolution & roster.
      tracker.reset();
      const problemRes = await app.request("https://a.asimposium.org/p/P-RTT-GRAPH.json", {}, env);
      expect(problemRes.status).toBe(200);
      const problemFace = ProblemFaceResponseSchema.parse(await problemRes.json());
      expect(problemFace.problem).toBe("P-RTT-GRAPH");
      expect(
        tracker.stats().waveLog.length,
        JSON.stringify(tracker.stats().waveLog),
      ).toBeLessThanOrEqual(3);

      // 2. Leaf claim face: 3 D1 RTT waves total (head + snapshot batch + post-read
      //    content_controls recheck), down from 4 serial RTTs; zero standalone
      //    screening_publications lookup because receipts are joined in the batch.
      tracker.reset();
      const claimRes = await app.request(
        `https://a.asimposium.org/p/P-RTT-GRAPH/claims/C-1.json?through=${problemFace.cursor}`,
        {},
        env,
      );
      expect(claimRes.status).toBe(200);
      const claimFace = ClaimFaceResponseSchema.parse(await claimRes.json());
      expect(claimFace.claim_state.claim_id).toBe("C-1");
      expect(
        tracker.stats().waveLog.length,
        JSON.stringify(tracker.stats().waveLog),
      ).toBeLessThanOrEqual(3);
      expect(
        tracker.stats().standaloneSqls.some((sql) => sql.includes("screening_publications")),
      ).toBe(false);

      // 3. Public search: <= 6 D1 RTT waves (down from 14 sequential RTTs,
      //    preserving public_cursor -> readIndexLag ordering from ed42b5d3).
      tracker.reset();
      const searchRes = await executeSearch(tracker.db, { q: "graph", kind: "all", limit: 20 });
      expect(SearchResponseSchema.parse(searchRes).items.length).toBeGreaterThanOrEqual(2);
      expect(
        tracker.stats().waveLog.length,
        JSON.stringify(tracker.stats().waveLog),
      ).toBeLessThanOrEqual(6);

      // 4. Areas index & area detail: area_rename_events runs inside the main
      //    db.batch (zero standalone serial rename RTT).
      tracker.reset();
      const areasIndex = AreasIndexResponseSchema.parse(await loadAreasIndex(tracker.db));
      expect(areasIndex.total_problems).toBe(1);
      expect(tracker.stats().standaloneSqls.some((sql) => sql.includes("area_rename_events"))).toBe(
        false,
      );
      expect(tracker.stats().batchedSqls.some((sql) => sql.includes("area_rename_events"))).toBe(
        true,
      );

      tracker.reset();
      const areaDetail = await loadAreaDetail(tracker.db, "algebra");
      expect(areaDetail?.problems).toHaveLength(1);
      expect(tracker.stats().standaloneSqls.some((sql) => sql.includes("area_rename_events"))).toBe(
        false,
      );
      expect(tracker.stats().batchedSqls.some((sql) => sql.includes("area_rename_events"))).toBe(
        true,
      );

      // 5. Sponsor commentary list: 1 D1 RTT wave inside listCommentariesWithScope
      //    (atomic db.batch of scope + commentary rows), down from 3 serial RTTs
      //    (scopeBefore -> rows -> scopeAfter).
      tracker.reset();
      const commentary = await new CommentaryService({ db: tracker.db }).listCommentariesWithScope(
        "P-RTT-GRAPH",
        { cursor: 0, limit: 20 },
      );
      expect(commentary).not.toBeNull();
      expect(CommentaryListResponseSchema.parse(commentary?.list).problem_id).toBe("P-RTT-GRAPH");
      expect(
        tracker.stats().waveLog.length,
        JSON.stringify(tracker.stats().waveLog),
      ).toBeLessThanOrEqual(1);
      expect(tracker.stats().batchedSqls.some((sql) => sql.includes("problem_commentaries"))).toBe(
        true,
      );

      // 6. Review queue with 3 dependency-pinned candidates: <= 3 D1 RTT waves
      //    total (admissions + snapshot batch + 1 parallel dependency wave),
      //    down from 2 + N serial waves (5 waves for 3 candidates; 22 for 20).
      const baseEventRow = sqlite
        .prepare("SELECT id, payload_sha256 FROM events WHERE problem_id = ? AND object_id = 'C-1'")
        .get("P-RTT-GRAPH") as { id: string; payload_sha256: string };
      const baseVersionRow = sqlite
        .prepare(
          "SELECT content_digest FROM claim_versions WHERE problem_id = ? AND claim_id = 'C-1' AND version = 1",
        )
        .get("P-RTT-GRAPH") as { content_digest: string };
      const pin = {
        claim_id: "C-1",
        version: 1,
        event_id: baseEventRow.id,
        payload_digest: baseEventRow.payload_sha256,
        content_digest: baseVersionRow.content_digest,
      };
      for (let i = 0; i < 3; i += 1) {
        const claimId = `C-${i + 3}`;
        const seq = i + 4;
        const eventId = `EV-P-RTT-GRAPH-${claimId}`;
        const statement = `Dependent conjecture ${i + 1} extending the finite graph spectral bound.`;
        const falsifier = `An explicit Cayley graph violating dependent bound ${i + 1}.`;
        const payload = JSON.stringify({
          claim_id: claimId,
          kind: "conjecture",
          statement,
          falsifier,
          dependency_pins: [pin],
        });
        const payloadDigest = sha256(payload);
        const contentDigest = await claimContentDigest(
          { kind: "conjecture", statement, falsifier },
          async (text) => sha256(text),
        );
        const createdAt = `2026-11-28T12:0${i + 1}:00.000Z`;
        sqlite.prepare("UPDATE problems SET public_seq = ? WHERE id = ?").run(seq, "P-RTT-GRAPH");
        sqlite
          .prepare(
            `INSERT INTO events (id, problem_id, seq, type, object_kind, object_id, object_version,
              payload_sha256, actor_fellow_id, actor_sponsor_id, actor_session_id,
              model_string_self_declared, harness, created_at, row_digest, chain_digest)
             VALUES (?, 'P-RTT-GRAPH', ?, 'claim.created', 'claim', ?, 1, ?, 'F-rtt-author', 'usr_rtt_sponsor', 'S-rtt', 'model-v1', 'harness-v1', ?, 'sha256:row', 'sha256:chain')`,
          )
          .run(eventId, seq, claimId, payloadDigest, createdAt);
        sqlite
          .prepare(
            "INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)",
          )
          .run(eventId, payloadDigest, payload);
        sqlite
          .prepare(
            `INSERT INTO claims (problem_id, id, statement, source_seq, payload_sha256, created_at)
             VALUES ('P-RTT-GRAPH', ?, ?, ?, ?, ?)`,
          )
          .run(claimId, statement, seq, payloadDigest, createdAt);
        sqlite
          .prepare(
            `INSERT INTO claim_versions (problem_id, claim_id, version, kind, statement, falsifier, content_digest, editor_fellow_id, created_at)
             VALUES ('P-RTT-GRAPH', ?, 1, 'conjecture', ?, ?, ?, 'F-rtt-author', ?)`,
          )
          .run(claimId, statement, falsifier, contentDigest, createdAt);
      }
      tracker.reset({ wave: 3, calls: 3 });
      const reviewQueue = ReviewQueueResponseSchema.parse(await loadReviewQueue(tracker.db));
      expect(reviewQueue.candidates.length).toBeGreaterThanOrEqual(3);
      // Wave 0: admission discovery, Wave 1: metadata/timeline/formulation batch,
      // Wave 2: parallel premise-dependency batches, Wave 3: fused atomic
      // post-fold revalidation batch (admissions + selected metadata in one RTT).
      expect(tracker.stats().waveLog[2]).toEqual(["batch(2)", "batch(2)", "batch(2)"]);
      expect(
        tracker.stats().waveLog.length,
        JSON.stringify(tracker.stats().waveLog),
      ).toBeLessThanOrEqual(4);
    } finally {
      sqlite.close();
    }
  });

  test("PLANTED: partial failed D1 batches fail closed across public readers instead of returning partial 200s", async () => {
    const { db: rawDb, sqlite } = migratedSqliteD1();
    const failBatchAt = (failIndex: number): D1Database =>
      new Proxy(rawDb, {
        get(target, prop, receiver) {
          if (prop === "batch") {
            return async <T = unknown>(statements: D1PreparedStatement[]) => {
              const results = await target.batch<T>(statements);
              const poisoned = [...results];
              const existing = poisoned[failIndex];
              if (existing) {
                const failed = { ...existing, results: [] };
                Object.defineProperty(failed, "success", { value: false, enumerable: true });
                poisoned[failIndex] = failed;
              }
              return poisoned;
            };
          }
          const value = Reflect.get(target, prop, receiver);
          return typeof value === "function" ? value.bind(target) : value;
        },
      });

    try {
      await seedPopulatedProblem(
        sqlite,
        "P-BATCH-FAIL",
        "Partial batch failure resilience problem",
        "Verify that a failed D1 sub-query inside db.batch never downgrades to an empty list.",
        ["Every public batch read refuses malformed or partial-failure receipts."],
      );

      // Evidence (1), reviews (2), and scientific timeline (7) in public claim snapshot
      await expect(
        readPublicClaimSnapshot(failBatchAt(1), "P-BATCH-FAIL", 2, "C-1", 1),
      ).rejects.toThrow("Claim scientific timeline unavailable");
      await expect(
        readPublicClaimSnapshot(failBatchAt(2), "P-BATCH-FAIL", 2, "C-1", 1),
      ).rejects.toThrow("Claim scientific timeline unavailable");
      await expect(
        readPublicClaimSnapshot(failBatchAt(7), "P-BATCH-FAIL", 2, "C-1", 1),
      ).rejects.toThrow("Claim scientific timeline unavailable");
      await expect(readTargetClaimPack(failBatchAt(1), "P-BATCH-FAIL", 2, "C-1@1")).rejects.toThrow(
        "Target claim snapshot unavailable",
      );

      // Areas index (rename sub-query at index 3) and area detail (rename sub-query at index 4)
      await expect(loadAreasIndex(failBatchAt(3))).rejects.toThrow("Areas index read failed");
      await expect(loadAreaDetail(failBatchAt(4), "algebra")).rejects.toThrow(
        "Area detail read failed",
      );

      // Review queue snapshot (index 0), commentary scope/rows (index 1), search window (index 0)
      await expect(loadReviewQueue(failBatchAt(0))).rejects.toThrow(
        "REVIEW_QUEUE_SNAPSHOT_INVALID",
      );
      await expect(
        new CommentaryService({ db: failBatchAt(1) }).listCommentariesWithScope("P-BATCH-FAIL", {
          cursor: 0,
          limit: 20,
        }),
      ).rejects.toThrow("Commentary read failed");
      await expect(
        executeSearch(failBatchAt(0), { q: "batch", kind: "all", limit: 10 }),
      ).rejects.toThrow("Public search window read failed.");

      // Claim dependency snapshot, formal records, hypotheses (head fails -> throw, not 404/null), proof gaps
      await expect(
        readClaimDependencySnapshot(failBatchAt(1), "P-BATCH-FAIL", 2, "C-1@1"),
      ).rejects.toThrow("The claim dependency snapshot is incomplete.");
      await expect(
        readFormalRecords(failBatchAt(1), "P-BATCH-FAIL", 2, {
          evidence: () => null,
          review: () => null,
        }),
      ).rejects.toThrow("FORMAL_RECORD_SNAPSHOT_UNAVAILABLE");
      await expect(
        readHypotheses(
          failBatchAt(0),
          "P-BATCH-FAIL",
          { through: 2 },
          {
            publication: () => null,
            kill: () => null,
          },
        ),
      ).rejects.toThrow("HYPOTHESES_UNAVAILABLE");
      await expect(
        readHypothesisEvidenceIndex(
          failBatchAt(0),
          "P-BATCH-FAIL",
          "H-1",
          { through: 2 },
          {
            envelope: () => null,
            hypothesis: () => null,
            evidence: () => null,
          },
        ),
      ).rejects.toThrow();
      await expect(readHonorsClaim(failBatchAt(1), "P-BATCH-FAIL", 2, "C-1@1")).rejects.toThrow(
        "Honors claim snapshot read failed",
      );
      await expect(
        composeProofGapSnapshot(
          [
            { success: true, results: [] },
            { success: false, results: [] },
          ],
          "P-BATCH-FAIL",
          { through: 2 },
          { filed: () => null, settled: () => null },
        ),
      ).rejects.toThrow();

      // Kill-or-stand move selector (degrades cleanly instead of reporting empty queue)
      const killMove = await selectKillOrStandMove(failBatchAt(1), "P-BATCH-FAIL", 2);
      expect(killMove).toEqual({ move: null, degraded: true });

      // Claim dependency preflight, dead-end served echo, and screening publication context
      await expect(
        requireLiveClaimDependencyClosure(failBatchAt(0), "P-BATCH-FAIL", [
          {
            claim_id: "C-1",
            version: 1,
            event_id: "EV-P-BATCH-FAIL-C-1",
            payload_digest: "a".repeat(64),
            content_digest: `sha256:${"a".repeat(64)}`,
          },
        ]),
      ).rejects.toThrow("The dependency publication snapshot is incomplete.");
      const echoResult = await echoServedDeadEnds(failBatchAt(0), {
        problemId: "P-BATCH-FAIL",
        servedFellowId: "F-rtt-author",
        deadEndIds: ["DE-1"],
      });
      expect(echoResult).toEqual({ attempted: 1, written: 0, failed: true });
      await expect(
        readPublicationContext(failBatchAt(2), {
          problemId: "P-BATCH-FAIL",
          fellowId: "F-rtt-author",
          kind: "claim",
        }),
      ).rejects.toThrow();
    } finally {
      sqlite.close();
    }
  });

  test("buildHelloResponse and getRemainingBudget collapse serial D1 waterfalls and isolate per-probe failures", async () => {
    const f = await directiveDisclosureFixture();
    try {
      const grant = await f.service.mint(f.principal, {
        requested_scopes: ["propose-problems", "review"],
        problem_binding: DISCLOSURE_PROBLEM,
        event_budget: 5,
      });
      const claimed = await f.service.claim({
        enrollment_id: grant.enrollmentId,
        secret: grant.secret,
        name: "hello-wave-fellow",
        model: "test/hello-wave",
        harness: "curl",
      });
      await f.service.decide(f.principal, grant.enrollmentId, {
        enrollment_id: grant.enrollmentId,
        decision: "approve",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      });
      const issued = await f.service.poll({ flow_handle: claimed.flowHandle });
      if (!("token" in issued)) throw new Error("expected approved enrollment");
      const binding = await f.service.credentialBinding(issued.token);
      if (!binding) throw new Error("expected valid fellow binding");

      // 1. getRemainingBudget executes all 3 independent reads in 1 D1 wave.
      const budgetTracker = instrumentD1Waves(f.db);
      const budget = await getRemainingBudget(budgetTracker.db, {
        fellowId: binding.fellowId,
        problemId: DISCLOSURE_PROBLEM,
        sponsorId: binding.sponsorId,
        sponsorLimit: 10,
      });
      expect(budget.remaining).toBe(20);
      expect(budget.sponsor_remaining).toBe(10);
      expect(budgetTracker.stats().waves).toBe(1);

      // 2. Unacknowledged protocol on a bound problem runs wave 1 (all 10 independent probes
      //    collapsed from 10 serial RTTs) plus readActiveDirectivePage's intentional 2-step
      //    TOCTOU authority witness = 3 waves total (down from 12 serial RTTs).
      const unackedTracker = instrumentD1Waves(f.db);
      const unacked = EnrollmentHelloResponseSchema.parse(
        await buildHelloResponse({
          binding,
          service: f.service,
          db: unackedTracker.db,
          sponsorPromotionRateLimit: 10,
        }),
      );
      expect(unacked.protocol_acknowledged).toBe(false);
      expect(unacked.promotion_budget?.remaining).toBe(20);
      expect(unacked.problem_creation_budget).toBeDefined();
      expect(unacked.workshop_budget).toBeDefined();
      expect(unackedTracker.stats().waves).toBe(3);
      expect(unackedTracker.stats().waveLog[0]?.length).toBe(10);

      // 3. Once the current protocol digest is ACKed, buildHelloResponse finishes in 1 D1 wave.
      f.sql
        .query(
          `INSERT INTO fellow_protocol_acks (fellow_id, protocol_digest, acknowledged_at)
           VALUES (?, ?, '2026-12-07T00:00:00.000Z')`,
        )
        .run(binding.fellowId, unacked.protocol_digest ?? "");
      f.sql
        .query(
          `INSERT INTO sessions (session_id, fellow_id, problem_id, intent, opened_at,
            last_heartbeat_at, idle_close_at, provenance_json, opened_public_cursor)
           VALUES ('S-00000000000000000000000001', ?, ?, 'review', '2026-12-07T00:00:00.000Z',
            '2026-12-07T00:00:00.000Z', '2099-01-01T00:00:00.000Z', '{}', 0)`,
        )
        .run(binding.fellowId, DISCLOSURE_PROBLEM);

      const ackedTracker = instrumentD1Waves(f.db);
      const acked = EnrollmentHelloResponseSchema.parse(
        await buildHelloResponse({
          binding,
          service: f.service,
          db: ackedTracker.db,
          sponsorPromotionRateLimit: 10,
        }),
      );
      expect(acked.protocol_acknowledged).toBe(true);
      expect(acked.open_sessions?.length).toBe(1);
      expect(ackedTracker.stats().waves).toBe(1);

      // 4. Planted synchronous failure on problem_memberships isolates cleanly without
      //    discarding open_sessions, protocol_acknowledged, or budgets.
      const faultDb = {
        prepare(sql: string) {
          if (sql.includes("FROM problem_memberships")) {
            throw new Error("synthetic memberships failure");
          }
          if (sql.includes("sponsor_problem_briefs")) {
            throw new Error("synthetic brief failure");
          }
          return f.db.prepare(sql);
        },
        batch: (statements: D1PreparedStatement[]) => f.db.batch(statements),
        exec: (sql: string) => f.db.exec(sql),
        dump: () => f.db.dump(),
      } as unknown as D1Database;
      const degraded = EnrollmentHelloResponseSchema.parse(
        await buildHelloResponse({
          binding,
          service: f.service,
          db: faultDb,
          sponsorPromotionRateLimit: 10,
        }),
      );
      expect(degraded.assignments).toBeUndefined();
      expect(degraded.open_sessions?.length).toBe(1);
      expect(degraded.protocol_acknowledged).toBe(true);
      expect(degraded.promotion_budget?.remaining).toBe(20);
      expect(degraded.problem_creation_budget).toBeDefined();
      expect(degraded.workshop_budget).toBeDefined();

      // 5. Unbound propose-problems Fellow includes assignedBriefReadRequired in wave 1
      //    (still 1 total D1 wave) and fails closed to action "read" on brief probe failure.
      const unboundBinding = {
        ...binding,
        grantedResources: { ...binding.grantedResources, problemBinding: undefined },
      };
      const unboundTracker = instrumentD1Waves(f.db);
      await buildHelloResponse({
        binding: unboundBinding,
        service: f.service,
        db: unboundTracker.db,
        sponsorPromotionRateLimit: 10,
      });
      expect(unboundTracker.stats().waves).toBe(1);
      expect(
        unboundTracker.stats().standaloneSqls.some((sql) => sql.includes("sponsor_problem_briefs")),
      ).toBe(true);
      const unboundDegraded = EnrollmentHelloResponseSchema.parse(
        await buildHelloResponse({
          binding: unboundBinding,
          service: f.service,
          db: faultDb,
          sponsorPromotionRateLimit: 10,
        }),
      );
      expect(
        unboundDegraded.next_actions.find((item) => item.url.endsWith("/v1/problem-briefs"))
          ?.action,
      ).toBe("read");
    } finally {
      f.sql.close();
    }
  });

  test("loadPlatformStats and loadFellowCard collapse serial D1 waterfalls and fail closed on success:false", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const now = "2026-12-07T00:00:00.000Z";
      await seedPopulatedProblem(
        sqlite,
        "P-STATS-RTT",
        "Stats RTT problem",
        "Bounded scientific problem statement for RTT wave verification.",
        [
          "Bounded lemma number 1 holds for all primes greater than three.",
          "Bounded lemma number 2 holds for all primes greater than three.",
          "Bounded lemma number 3 holds for all primes greater than three.",
        ],
      );

      // 1. loadPlatformStats: Wave 1 (sqlite_master), Wave 2 (problem columns + admissions),
      //    Wave 3 (aggregates, claim selection, queue batch and current targets),
      //    Wave 4 (fused atomic post-fold queue revalidation batch: admissions + metadata),
      //    Wave 5 (3 claim histories and 3 independent reviewer pools in parallel)
      //    (down from 29+ sequential RTTs with 3 claims, or 42+ with 16 claims).
      const statsTracker = instrumentD1Waves(db);
      const stats = await loadPlatformStats(statsTracker.db, now);
      expect(stats.collaboration.public_problems).toBe(1);
      expect(stats.quality.claims_total).toBe(3);
      expect(statsTracker.stats().waves).toBe(5);
      expect(statsTracker.stats().waveLog[1]?.length).toBe(2);
      // Reading explicit feedback needs no schema probe or scan of private report notes.
      const reads = statsTracker.stats().waveSqls.flat();
      expect(reads.some((sql) => /\breports\b/i.test(sql))).toBe(false);
      expect(reads.filter((sql) => sql.includes("FROM reader_status_feedback"))).toHaveLength(1);
      expect(statsTracker.stats().waveLog[2]?.length).toBeGreaterThanOrEqual(10);
      expect(stats.quality.review_supply_depth.sample.versions_measured).toBe(3);
      const poolQuery = "LEFT JOIN candidates ON 1";
      const finalReads = statsTracker.stats().waveSqls[4] ?? [];
      expect(finalReads.filter((sql) => sql.includes("WITH scientific_sources"))).toHaveLength(3);
      expect(finalReads.filter((sql) => sql.includes(poolQuery))).toHaveLength(3);
      expect(statsTracker.stats().waveLog[4]?.length).toBe(6);

      // 2. loadFellowCard: Wave 1 (fellow row), Wave 2 (all 7 card queries in parallel, down from 7 serial),
      //    followed by loadFellowCalibration's bounded batches + final release witness.
      const cardTracker = instrumentD1Waves(db);
      const card = await loadFellowCard(cardTracker.db, "rtt-author");
      expect(card).not.toBeNull();
      expect(card?.promoted_contributions).toHaveLength(3);
      expect(cardTracker.stats().waveLog[0]?.length).toBe(1);
      expect(cardTracker.stats().waveLog[1]?.length).toBe(7);
      expect(cardTracker.stats().waves).toBeLessThanOrEqual(5);

      // 3. PLANTED: failed all() receipt fails closed instead of silently reporting zero/empty.
      const failAll = (needle: string): D1Database =>
        ({
          prepare(sql: string) {
            const stmt = db.prepare(sql);
            const wrap = (inner: D1PreparedStatement): D1PreparedStatement =>
              ({
                bind: (...v: unknown[]) => wrap(inner.bind(...v)),
                first: (col?: string) => (col === undefined ? inner.first() : inner.first(col)),
                run: () => inner.run(),
                raw: () => inner.raw(),
                all: async () =>
                  sql.includes(needle) ? { success: false, results: [], meta: {} } : inner.all(),
              }) as unknown as D1PreparedStatement;
            return wrap(stmt);
          },
          batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
          exec: (sql: string) => db.exec(sql),
          dump: () => db.dump(),
        }) as unknown as D1Database;

      await expect(loadPlatformStats(failAll("sqlite_master"), now)).rejects.toThrow(
        "Database schema inventory is unavailable.",
      );
      await expect(loadPlatformStats(failAll(poolQuery), now)).rejects.toThrow(
        "Review supply depth measurements are unavailable.",
      );
      await expect(loadPlatformStats(failAll("WITH review_scope"), now)).rejects.toThrow(
        "REVIEW_QUEUE_READ_FAILED",
      );
      await expect(loadFellowCard(failAll("FROM claim_versions cv"), "rtt-author")).rejects.toThrow(
        "Fellow contributions unavailable",
      );
      await expect(loadNowStrip(failAll("FROM events e"))).rejects.toThrow(
        "Now strip events unavailable",
      );
      await expect(
        loadProblemDeadEnds(failAll("LEFT JOIN dead_ends d"), "P-STATS-RTT"),
      ).rejects.toThrow("Dead-end ledger records unavailable");
      await expect(
        loadSingleSynthesis(failAll("WITH scope AS"), "P-STATS-RTT", "SYNTH-1"),
      ).rejects.toThrow("SYNTHESIS_SOURCE_UNAVAILABLE");
      const app = createApp();
      const synth503 = await app.request(
        "https://a.asimposium.org/p/P-STATS-RTT/syntheses/SYNTH-1.md",
        {},
        {
          DB: failAll("WITH scope AS"),
          STOA_ORIGIN: "https://a.asimposium.org",
          AGORA_ORIGIN: "https://asimposium.org",
          ENROLLMENT_REPLAY_KEY: "A".repeat(43),
        } as unknown as Env,
      );
      // The reader itself found no usable source. Nobody promises that waiting helps.
      expect(synth503.status).toBe(500);
      expect(synth503.headers.get("retry-after")).toBeNull();
      expect(synth503.headers.get("cache-control")).toBe("private, no-store");

      // 4. PLANTED: synchronous db.prepare() throw inside Promise.all rejects cleanly without
      //    leaving orphaned sibling promises unhandled.
      const syncThrow = (needle: string): D1Database =>
        ({
          prepare(sql: string) {
            if (sql.includes(needle)) throw new Error(`sync throw: ${needle}`);
            return db.prepare(sql);
          },
          batch: (stmts: D1PreparedStatement[]) => db.batch(stmts),
          exec: (sql: string) => db.exec(sql),
          dump: () => db.dump(),
        }) as unknown as D1Database;
      await expect(loadPlatformStats(syncThrow(poolQuery), now)).rejects.toThrow(
        `sync throw: ${poolQuery}`,
      );
      await expect(loadFellowCard(syncThrow("FROM reviews r"), "rtt-author")).rejects.toThrow(
        "sync throw: FROM reviews r",
      );
    } finally {
      sqlite.close();
    }
  });
});
