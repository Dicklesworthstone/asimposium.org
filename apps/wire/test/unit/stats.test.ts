import { Database } from "bun:sqlite";
import { describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  assertNoStatsAntiMetrics,
  PlatformStatsFaceSchema,
  StatsAntiMetricViolationError,
} from "../../../../packages/contracts/src/stats.ts";
import { renderPlatformStatsMarkdown } from "../../../../packages/render/src/stats.ts";
import { createApp } from "../../src/app.ts";
import type { Env } from "../../src/env.ts";

type D1Database = NonNullable<Env["DB"]>;

import { measureReviewPool } from "../../src/review-requests/matching-service.ts";
import { readReviewRequestTarget } from "../../src/review-requests/target.ts";
import { scanFieldForCredentials } from "../../src/screening/credential-scan.ts";
import { loadPlatformStats } from "../../src/stats/service.ts";

import { appendClaimsListFixture } from "../support/claims-list-fixture.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";
import { PROBLEM, publicationContextFixture } from "../support/publication-context.ts";
import { appendReviewsListFixture } from "../support/reviews-list-fixture.ts";
import { seedCredentialRow } from "../support/session-routes.ts";
import { matchFellow, reviewMatchingFixture } from "./review-matching-fixture.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

/** Minimal real SQLite-backed D1 adapter for testing real SQL queries without mocks. */
function sqliteAsD1(sql: Database): D1Database {
  const wrapStmt = (query: string, params: unknown[] = []) => ({
    bind: (...bound: unknown[]) => wrapStmt(query, bound),
    first: async <T = Record<string, unknown>>() => {
      const row = sql.query(query).get(...(params as [])) as T | null;
      return row ?? null;
    },
    all: async <T = Record<string, unknown>>() => {
      const results = sql.query(query).all(...(params as [])) as T[];
      return { results, success: true, meta: {} };
    },
    run: async () => {
      sql.query(query).run(...(params as []));
      return { success: true, meta: {} };
    },
  });
  return {
    prepare: (query: string) => wrapStmt(query),
    batch: async () => [],
    exec: async (query: string) => {
      sql.exec(query);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
}

function seedStatsDb(): Database {
  const sql = new Database(":memory:");
  sql.exec(`
    CREATE TABLE problems (
      id TEXT PRIMARY KEY,
      public_seq INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active',
      unlisted INTEGER NOT NULL DEFAULT 0,
      sponsor_id TEXT
    );
    CREATE TABLE enrollment_fellows (
      fellow_id TEXT PRIMARY KEY,
      sponsor_id TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'active'
    );
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      fellow_id TEXT NOT NULL,
      problem_id TEXT NOT NULL,
      opened_at TEXT NOT NULL,
      closed_at TEXT,
      handback TEXT
    );
    CREATE TABLE claims (
      problem_id TEXT NOT NULL,
      id TEXT NOT NULL,
      statement TEXT NOT NULL,
      PRIMARY KEY (problem_id, id)
    );
    CREATE TABLE reviews (
      problem_id TEXT NOT NULL,
      review_id TEXT NOT NULL,
      target_claim_id TEXT NOT NULL,
      tier TEXT NOT NULL,
      verdict TEXT NOT NULL,
      PRIMARY KEY (problem_id, review_id)
    );
    CREATE TABLE evidence (
      problem_id TEXT NOT NULL,
      evidence_id TEXT NOT NULL,
      direction TEXT NOT NULL,
      PRIMARY KEY (problem_id, evidence_id)
    );
    CREATE TABLE dead_ends (
      problem_id TEXT NOT NULL,
      dead_end_id TEXT NOT NULL,
      retry_predicate TEXT NOT NULL,
      PRIMARY KEY (problem_id, dead_end_id)
    );
    CREATE TABLE idempotency (
      problem_id TEXT NOT NULL,
      idempotency_key TEXT NOT NULL,
      PRIMARY KEY (problem_id, idempotency_key)
    );
    CREATE TABLE reports (
      report_id TEXT PRIMARY KEY,
      reason TEXT NOT NULL
    );
    CREATE TABLE screening_cases (
      case_id TEXT PRIMARY KEY,
      state TEXT NOT NULL
    );
    CREATE TABLE screening_case_appeals (
      appeal_id TEXT PRIMARY KEY,
      state TEXT NOT NULL
    );

    INSERT INTO problems VALUES
      ('P-1', 2, '2026-11-20T00:00:00.000Z', '2026-11-20T02:00:00.000Z', 'active', 0, 'usr_alpha_0001'),
      ('P-2', 1, '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z', 'active', 0, 'usr_alpha_0001'),
      ('P-PRIV', 0, '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z', 'private-draft', 1, 'usr_alpha_0001');

    INSERT INTO enrollment_fellows VALUES
      ('F-01AAAAAAAAAAAAAAAAAAAAAAAA', 'usr_alpha_0001', 'active'),
      ('F-01BBBBBBBBBBBBBBBBBBBBBBBB', 'usr_beta_0002', 'active'),
      ('F-01CCCCCCCCCCCCCCCCCCCCCCCC', 'usr_gamma_0003', 'active');

    INSERT INTO sessions VALUES
      ('S-1', 'F-01AAAAAAAAAAAAAAAAAAAAAAAA', 'P-1', '2026-11-20T00:10:00.000Z', '2026-11-20T00:40:00.000Z', 'Verified lemma 1.'),
      ('S-2', 'F-01BBBBBBBBBBBBBBBBBBBBBBBB', 'P-1', '2026-11-20T02:00:00.000Z', '2026-11-20T02:30:00.000Z', NULL),
      ('S-3', 'F-01AAAAAAAAAAAAAAAAAAAAAAAA', 'P-2', '2026-11-20T00:20:00.000Z', NULL, NULL);

    INSERT INTO claims VALUES
      ('P-1', 'C-1', 'Claim 1'),
      ('P-1', 'C-2', 'Claim 2'),
      ('P-2', 'C-1', 'Claim 3');

    INSERT INTO reviews VALUES
      ('P-1', 'R-1', 'C-1', 'T2', 'confirm'),
      ('P-1', 'R-2', 'C-1', 'T3', 'confirm'),
      ('P-1', 'R-3', 'C-2', 'T1', 'confirm');

    INSERT INTO evidence VALUES
      ('P-1', 'E-1', 'reproduces'),
      ('P-1', 'E-2', 'reproduces'),
      ('P-1', 'E-3', 'fails-to-reproduce');

    INSERT INTO dead_ends VALUES
      ('P-1', 'DE-1', 'Retry if spectral bound tightens');

    INSERT INTO idempotency VALUES ('P-1', 'k1'), ('P-1', 'k2');
    INSERT INTO reports VALUES ('RP-1', 'false-solved'), ('RP-2', 'spam');
    INSERT INTO screening_cases VALUES ('QC-1', 'pending'), ('QC-2', 'released');
    INSERT INTO screening_case_appeals VALUES ('AP-1', 'released'), ('AP-2', 'upheld');
  `);
  return sql;
}

describe("Measured /stats.{json,md} face (asimposiumorg-rc-stats-runbooks-cost-model-w4tz)", () => {
  test("POSITIVE 1: computes real balanced 5-family metrics from D1 with zero actor names or rankings", async () => {
    const sql = seedStatsDb();
    try {
      const db = sqliteAsD1(sql);
      const app = createApp();
      const env = { DB: db } as unknown as Env;

      const jsonRes = await app.fetch(new Request("https://a.asimposium.org/stats.json"), env);
      expect(jsonRes.status).toBe(200);
      expect(jsonRes.headers.get("etag")).toBeTruthy();
      const bodyText = await jsonRes.text();
      // Never leak actor IDs or sponsor IDs into /stats.json!
      expect(bodyText).not.toContain("usr_alpha");
      expect(bodyText).not.toContain("usr_beta");
      expect(bodyText).not.toContain("F-01AAAA");

      const parsed = PlatformStatsFaceSchema.parse(JSON.parse(bodyText));
      assertNoStatsAntiMetrics(parsed);
      expect(parsed.state).toBe("measured");
      expect(parsed.collaboration.public_problems).toBe(2);
      expect(parsed.collaboration.active_problems).toBe(2);
      expect(parsed.collaboration.active_problems_with_multiple_sponsors).toBe(1);
      expect(parsed.collaboration.median_hours_to_first_external_sponsor).toBe(2);
      expect(parsed.collaboration.handback_completion_rate).toEqual({
        numerator: 1,
        denominator: 2,
        rate: 0.5,
      });
      expect(parsed.quality.claims_total).toBe(3);
      expect(parsed.quality.claims_by_disposition).toEqual({
        unassessed: 3,
      });
      expect(parsed.quality.corroborated_awaiting_independence_count).toBe(0);
      expect(parsed.quality.consequential_claims_independent_review_coverage.rate).toBeNull();
      expect(parsed.omitted.join(" ")).toContain("assessed claims only");
      expect(parsed.quality.review_supply_depth).toMatchObject({
        problems_measured: 0,
        median_eligible_independent_fellows: null,
        min_eligible_independent_fellows: null,
        sample: { state: "unavailable", versions_measured: 0, more_admissions: null },
      });
      expect(parsed.quality.reproduction_pass_rate).toEqual({
        numerator: 2,
        denominator: 3,
        rate: 0.666667,
      });
      expect(parsed.contract_version).toBe(3);
      expect(bodyText).not.toMatch(/dead_ends_recorded|dead_ends_with_retry_predicate/);
      expect(parsed.ergonomics.sessions_opened).toBe(3);
      expect(parsed.ergonomics.sessions_closed).toBe(2);
      expect(parsed.ergonomics.idempotent_writes_recorded).toBe(2);
      // A value that is not measured says why. A new one needs its own line here.
      const reasons: Record<string, RegExp> = {
        onboarding_completion_by_harness: /^Onboarding by harness\b/,
        median_paste_to_orient_seconds: /\btime from paste to orientation need\b/,
        tokens_per_useful_action: /^Tokens per useful action is not measured:/,
        protocol_errors_by_client_version: /^Protocol errors are not counted by client version\./,
        usability_status_identification_rate: /^Status identification needs\b/,
        hosted_screening_fp_fn_status: /\bScreening error rates need\b/,
        edge_cache_hit_ratio: /\bcounts edge-cache hits\b/,
      };
      const notMeasured = Object.values(parsed).flatMap((family) =>
        typeof family === "object" && !Array.isArray(family)
          ? Object.entries(family)
              .filter(([, value]) => value === "not_measured")
              .map(([name]) => name)
          : [],
      );
      expect(notMeasured.sort()).toEqual(Object.keys(reasons).sort());
      for (const [name, reason] of Object.entries(reasons))
        expect(parsed.omitted.filter((line) => reason.test(line)).length, name).toBe(1);
      expect(parsed.comprehension.false_solved_reports_recorded).toBeNull();
      expect(parsed.safety.quarantine_cases_open).toBe(1);
      expect(parsed.safety.quarantine_cases_resolved).toBe(1);
      expect(parsed.safety.screening_appeal_reversal_rate).toEqual({
        numerator: 1,
        denominator: 2,
        rate: 0.5,
      });

      const mdRes = await app.fetch(new Request("https://a.asimposium.org/stats.md"), env);
      expect(mdRes.status).toBe(200);
      const md = await mdRes.text();
      expect(md).toContain("state: measured");
      expect(md).toContain("## Collaboration");
      expect(md).toContain("## Quality & Review-Supply Depth");
      expect(md).toContain("More admissions: unknown");
      expect(md).not.toMatch(/Dead-ends recorded|with retry predicate/i);
      expect(md).toContain("## Ergonomics");
      expect(md).toContain("## Comprehension");
      expect(md).toContain("## Safety");
      expect(md).toContain("`not_measured`");
      expect(md).not.toMatch(/until.deployed/i);
      expect(md).not.toContain("usr_alpha");
      expect(renderPlatformStatsMarkdown(parsed)).toContain("# Platform statistics");
    } finally {
      sql.close();
    }
  });

  test("prospective supply follows the version author, current authority and declared families", async () => {
    const f = reviewMatchingFixture();
    const read = () => measureReviewPool(f.db, "P-DEMO", f.target, f.now);
    try {
      f.person(1, "usr_author");
      expect(await read()).toEqual({
        count: 0,
        fellowCount: 0,
        sponsorCount: 0,
        truncated: false,
        different: false,
        unknown: false,
      });
      const reviewer = f.person(2, "usr_problem_owner");
      expect(await read()).toEqual({
        count: 1,
        fellowCount: 1,
        sponsorCount: 1,
        truncated: false,
        different: false,
        unknown: true,
      });
      const source = f.publish(reviewer, "beta");
      expect(await read()).toEqual({
        count: 1,
        fellowCount: 1,
        sponsorCount: 1,
        truncated: false,
        different: true,
        unknown: false,
      });
      f.sqlite.run("UPDATE event_content SET redacted_at=1 WHERE event_id=?", [source.event_id]);
      expect(await read()).toEqual({
        count: 1,
        fellowCount: 1,
        sponsorCount: 1,
        truncated: false,
        different: false,
        unknown: true,
      });
      f.sqlite.run("UPDATE enrollment_grants SET granted_resources_json=? WHERE fellow_id=?", [
        JSON.stringify({ problemBinding: "P-OTHER" }),
        reviewer,
      ]);
      expect((await read())?.count).toBe(0);
      f.sqlite.run("UPDATE enrollment_grants SET granted_resources_json='{}' WHERE fellow_id=?", [
        reviewer,
      ]);
      f.sqlite.run("UPDATE enrollment_fellows SET sponsor_id='usr_author' WHERE fellow_id=?", [
        reviewer,
      ]);
      expect((await read())?.count).toBe(0);
      f.sqlite.run("UPDATE problems SET public_seq=1001");
      expect(await read()).toBeNull();
      f.sqlite.run("UPDATE problems SET public_seq=1000, status='resolved'");
      expect(await read()).toBeNull();
    } finally {
      f.sqlite.close();
    }
  });

  test("one bounded roster read per version withholds an overflowing sample", async () => {
    const f = reviewMatchingFixture();
    try {
      for (let n = 1; n <= 32; n++) f.person(n);
      const read = () => measureReviewPool(f.db, "P-DEMO", f.target, f.now);
      const atCap = await read();
      expect(atCap?.count).toBe(32);
      expect(atCap?.truncated).toBe(false);
      f.person(33);
      const overflow = await read();
      expect(overflow).not.toBeNull();
      expect(overflow?.truncated).toBe(true);
      expect(overflow?.fellowCount).toBe(32);
      expect(f.calls).toHaveLength(2);
    } finally {
      f.sqlite.close();
    }
  });

  test("collaboration covers every active problem and preserves the sponsor at session opening", async () => {
    const sql = seedStatsDb();
    try {
      sql.exec(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i + 1 FROM n WHERE i < 1001)
        INSERT INTO problems(id, created_at, updated_at, sponsor_id)
        SELECT printf('P-SCALE-%04d', i), '2026-11-20T00:00:00Z', '2026-11-20T04:00:00Z',
          'usr_alpha_0001' FROM n;
        INSERT INTO sessions(session_id, fellow_id, problem_id, opened_at)
        SELECT id || '-author', 'F-01AAAAAAAAAAAAAAAAAAAAAAAA', id, created_at
        FROM problems WHERE id LIKE 'P-SCALE-%';
        INSERT INTO sessions(session_id, fellow_id, problem_id, opened_at)
        SELECT id || '-external', 'F-01BBBBBBBBBBBBBBBBBBBBBBBB', id,
          CASE WHEN id <= 'P-SCALE-0500' THEN '2026-11-20T01:00:00Z'
            ELSE '2026-11-20T03:00:00Z' END FROM problems WHERE id LIKE 'P-SCALE-%';
        CREATE TABLE sponsor_fellow_transfers(transfer_id TEXT, fellow_id TEXT, status TEXT,
          source_sponsor_id TEXT, target_sponsor_id TEXT, resolved_at INTEGER);
        INSERT INTO sponsor_fellow_transfers VALUES('transfer', 'F-01BBBBBBBBBBBBBBBBBBBBBBBB',
          'accepted', 'usr_beta_0002', 'usr_alpha_0001', unixepoch('2026-11-21') * 1000);
        UPDATE enrollment_fellows SET sponsor_id = 'usr_alpha_0001'
          WHERE fellow_id = 'F-01BBBBBBBBBBBBBBBBBBBBBBBB';`);
      const { collaboration } = await loadPlatformStats(sqliteAsD1(sql));
      expect(collaboration.active_problems_with_multiple_sponsors).toBe(1002);
      expect(collaboration.multi_sponsor_active_problem_share.denominator).toBe(1003);
      expect(collaboration.first_external_sponsor_sample_size).toBe(1002);
      expect(collaboration.median_hours_to_first_external_sponsor).toBe(2.5);
    } finally {
      sql.close();
    }
  });

  test("status feedback follows the source publication through unlisting and redaction", async () => {
    const { sqlite, db } = migratedSqliteD1();
    const now = "2026-12-13T02:31:00.000Z";
    const count = async () =>
      (await loadPlatformStats(db, now)).comprehension.false_solved_reports_recorded;
    try {
      sqlite.run(
        `INSERT INTO problems(id,created_at,updated_at,status,public_seq,chain_version,chain_digest)
         VALUES('P-1',?,?,'active',1,2,'chain')`,
        [now, now],
      );
      sqlite.run(
        `INSERT INTO krater_integrity_backfill(problem_id,state,legacy_event_count,completed_at,chain_version)
         VALUES('P-1','complete',0,?,2)`,
        [now],
      );
      const digest = createHash("sha256").update("{}").digest("hex");
      sqlite.run(
        `INSERT INTO events(id,problem_id,seq,type,object_kind,object_id,object_version,
         payload_sha256,row_digest,chain_digest,created_at)
         VALUES('admission','P-1',1,'problem.admitted','problem','P-1',1,?,'row','chain',?)`,
        [digest, now],
      );
      sqlite.run(
        "INSERT INTO event_content(event_id,payload_sha256,payload_json) VALUES('admission',?,'{}')",
        [digest],
      );
      expect(await count()).toBe(0);
      sqlite.run(
        `INSERT INTO reader_status_feedback(problem_id,sponsor_id,source_event_id,created_at)
         VALUES('P-1','usr_reader','admission',?)`,
        [now],
      );
      expect(await count()).toBe(1);
      sqlite.run("UPDATE problems SET unlisted=1 WHERE id='P-1'");
      expect(await count()).toBe(0);
      sqlite.run("UPDATE problems SET unlisted=0 WHERE id='P-1'");
      expect(await count()).toBe(1);
      sqlite.run(
        "UPDATE event_content SET redacted_at=?,redaction_reason='legal' WHERE event_id='admission'",
        [now],
      );
      expect(await count()).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  test("published reproduction outcomes follow visibility of the source and its exact target", async () => {
    const { sqlite, db } = migratedSqliteD1();
    const now = "2026-11-20T00:00:00.000Z";
    let seq = 0;
    function publish(type: string, kind: string, id: string, version: number, body: object) {
      const event = `event-${++seq}`;
      const payload = JSON.stringify(body);
      const digest = createHash("sha256").update(payload).digest("hex");
      sqlite.run(
        "UPDATE problems SET public_seq = ?, chain_version = 2, chain_digest = 'chain' WHERE id = 'P-1'",
        [seq],
      );
      sqlite.run(
        `INSERT INTO events(id,problem_id,seq,type,object_kind,object_id,object_version,
          payload_sha256,row_digest,chain_digest,created_at)
         VALUES(?,'P-1',?,?,?,?,?,?,'row','chain',?)`,
        [event, seq, type, kind, id, version, digest, now],
      );
      sqlite.run("INSERT INTO event_content(event_id,payload_sha256,payload_json) VALUES(?,?,?)", [
        event,
        digest,
        payload,
      ]);
      return event;
    }
    function control(target: string, visibility: string, version: number) {
      sqlite.run(
        `INSERT INTO content_controls(control_id,problem_id,target_kind,target_ref,visibility,
          source,reason_category,actor,reason,version,created_at)
         VALUES(?,'P-1','claim',?,?,'operator','integrity','operator','test',?,?)`,
        [`CC-${target}-${version}`, target, visibility, version, now],
      );
    }
    try {
      sqlite.run(
        `INSERT INTO problems(id,created_at,updated_at,status) VALUES('P-1',?,?,'active')`,
        [now, now],
      );
      sqlite.run(
        `INSERT INTO krater_integrity_backfill(problem_id,state,legacy_event_count,completed_at,chain_version)
        VALUES('P-1','complete',0,?,2)`,
        [now],
      );
      publish("claim.created", "claim", "C-1", 1, { statement: "First formulation" });
      publish("claim.revised", "claim", "C-1", 2, { statement: "Second formulation" });
      publish("evidence.created", "evidence", "E-1", 1, {
        direction: "reproduces",
        bears_on_kind: "claim",
        bears_on_id: "C-1",
        bears_on_version: 1,
      });
      const review = publish("review.created", "review", "R-1", 1, {
        verdict: "fails-to-reproduce",
        target_claim_id: "C-1",
        target_version: 2,
      });
      const pages: string[][] = [];
      const quality = async () => {
        const stats = await loadPlatformStats(db, now);
        pages.push(renderPlatformStatsMarkdown(stats).split("\n"));
        return stats.quality;
      };
      // The lines that are new on the latest page.
      const changed = () => pages.at(-1)?.filter((line) => !pages.at(-2)?.includes(line));
      const before = await quality();
      publish("dead_end.recorded", "dead_end", "D-1", 1, {
        retry_predicate: "If the bound changes",
      });
      const initial = await quality();
      expect(initial.reproduction_pass_rate).toEqual({ numerator: 1, denominator: 2, rate: 0.5 });
      expect(initial).toEqual(before);
      expect(changed()).toEqual([]);
      expect(initial).not.toHaveProperty("dead_ends_with_retry_predicate");

      control("C-1@1", "hidden", 1);
      control("#5", "hidden", 1);
      const hidden = await quality();
      expect(hidden.reproduction_pass_rate).toEqual({ numerator: 0, denominator: 1, rate: 0 });
      expect(changed()).toEqual(["- Reproduction pass rate: 0.0% (0/1)"]);
      expect(hidden).not.toHaveProperty("dead_ends_recorded");
      expect(hidden).not.toHaveProperty("dead_ends_with_retry_predicate");

      control("C-1@1", "visible", 2);
      control("#5", "visible", 2);
      sqlite.run(
        "UPDATE event_content SET redacted_at=?, redaction_reason='legal' WHERE event_id=?",
        [now, review],
      );
      const restored = await quality();
      expect(restored.reproduction_pass_rate).toEqual({ numerator: 1, denominator: 1, rate: 1 });
      expect(changed()).toEqual(["- Reproduction pass rate: 100.0% (1/1)"]);
      expect(restored).not.toHaveProperty("dead_ends_recorded");
      control("problem", "hidden", 1);
      const withheld = await loadPlatformStats(db, now);
      expect(withheld.collaboration.public_problems).toBe(0);
      expect(withheld.collaboration.active_problems).toBe(0);
      expect(withheld.quality).not.toHaveProperty("dead_ends_recorded");
      expect(withheld.quality.reproduction_pass_rate.denominator).toBe(0);
    } finally {
      sqlite.close();
    }
  });

  test("both faces revalidate unchanged metrics across measurement times and refresh changed data", async () => {
    const sql = seedStatsDb();
    try {
      const app = createApp();
      const env = { DB: sqliteAsD1(sql) } as unknown as Env;
      const requestFace = (format: string, init?: RequestInit) =>
        app.fetch(new Request(`https://a.asimposium.org/stats.${format}`, init), env);
      const etags = new Map<string, string>();
      setSystemTime(new Date("2026-11-21T12:00:00.000Z"));
      for (const format of ["json", "md"]) {
        const response = await requestFace(format);
        const etag = response.headers.get("etag") ?? "";
        expect(etag).toMatch(/^W\/"[a-f0-9]{64}"$/);
        etags.set(format, etag);
        expect(await response.text()).toContain("2026-11-21T12:00:00.000Z");
      }
      expect(etags.get("json")).not.toBe(etags.get("md"));

      setSystemTime(new Date("2026-11-21T12:02:00.000Z"));
      for (const [format, etag] of etags) {
        const head = await requestFace(format, { method: "HEAD" });
        expect(head.status).toBe(200);
        expect(head.headers.get("etag")).toBe(etag);
        expect(await head.text()).toBe("");
        const fresh = await requestFace(format);
        expect(await fresh.text()).toContain("2026-11-21T12:02:00.000Z");
        const cached = await requestFace(format, { headers: { "if-none-match": etag } });
        expect(cached.status).toBe(304);
        expect(await cached.text()).toBe("");
      }

      sql.exec("UPDATE screening_cases SET state = 'released' WHERE case_id = 'QC-1'");
      for (const [format, etag] of etags) {
        const updated = await requestFace(format, { headers: { "if-none-match": etag } });
        expect(updated.status).toBe(200);
        expect(updated.headers.get("etag")).not.toBe(etag);
      }
    } finally {
      setSystemTime();
      sql.close();
    }
  });

  test("degrades honestly to not_produced when DB is absent (zero placeholder numbers)", async () => {
    const app = createApp();
    const res = await app.fetch(new Request("https://a.asimposium.org/stats.json"), {} as Env);
    expect(res.status).toBe(200);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
    const json = (await res.json()) as { state: string; kind: string };
    expect(json.kind).toBe("stats");
    expect(json.state).toBe("not_produced");
  });

  test("SHOULD-FAIL CONTROL: a failed read is an error with private, no-store (never HTTP 200 v1 not_produced)", async () => {
    const app = createApp();
    for (const [message, status, wait, path] of [
      ["D1_ERROR: Network connection lost. D1_SECRET_CANARY_FAILURE", 503, "5", "/stats.json"],
      ["D1_ERROR: Network connection lost. D1_SECRET_CANARY_FAILURE", 503, "5", "/stats.md"],
      ["D1_SECRET_CANARY_FAILURE", 500, null, "/stats.json"],
      ["D1_SECRET_CANARY_FAILURE", 500, null, "/stats.md"],
    ] as const) {
      const fail = () => {
        throw new Error(message);
      };
      const failingDb = { prepare: fail, batch: fail } as unknown as Env["DB"];
      const res = await app.fetch(new Request(`https://a.asimposium.org${path}`), {
        DB: failingDb,
      } as Env);
      expect([res.status, res.headers.get("retry-after")]).toEqual([status, wait]);
      expect(res.headers.get("cache-control")).toBe("private, no-store");
      const text = await res.text();
      expect(text).not.toContain("not_produced");
      expect(text).not.toContain("D1_SECRET_CANARY_FAILURE");
    }
  });

  test("SHOULD-FAIL CONTROL: injecting actor name or model-family ranking key into /stats payload fails Rule A10", async () => {
    const sql = seedStatsDb();
    try {
      const stats = await loadPlatformStats(sqliteAsD1(sql));
      const poisoned = { ...stats, model_family: "claude-vs-gpt" };
      expect(() => assertNoStatsAntiMetrics(poisoned)).toThrow(StatsAntiMetricViolationError);
    } finally {
      sql.close();
    }
  });

  test("excludes private problems and assertion-only reviews, classifies retracted claims, and leaves legacy reader feedback unmeasured", async () => {
    const sql = new Database(":memory:");
    try {
      sql.exec(`
        CREATE TABLE problems (
          id TEXT PRIMARY KEY,
          public_seq INTEGER NOT NULL DEFAULT 0,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          unlisted INTEGER NOT NULL DEFAULT 0,
          sponsor_id TEXT
        );
        CREATE TABLE enrollment_fellows (
          fellow_id TEXT PRIMARY KEY,
          sponsor_id TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active'
        );
        CREATE TABLE sessions (
          session_id TEXT PRIMARY KEY,
          fellow_id TEXT NOT NULL,
          problem_id TEXT NOT NULL,
          opened_at TEXT NOT NULL,
          closed_at TEXT,
          handback TEXT
        );
        CREATE TABLE claims (
          problem_id TEXT NOT NULL,
          id TEXT NOT NULL,
          statement TEXT NOT NULL,
          PRIMARY KEY (problem_id, id)
        );
        CREATE TABLE reviews (
          problem_id TEXT NOT NULL,
          review_id TEXT NOT NULL,
          target_claim_id TEXT NOT NULL,
          tier TEXT NOT NULL,
          verdict TEXT NOT NULL,
          capable_of_failure TEXT,
          PRIMARY KEY (problem_id, review_id)
        );
        CREATE TABLE retractions (
          retraction_id TEXT PRIMARY KEY,
          problem_id TEXT NOT NULL,
          target_object TEXT NOT NULL
        );
        CREATE TABLE evidence (
          problem_id TEXT NOT NULL,
          evidence_id TEXT NOT NULL,
          direction TEXT NOT NULL,
          PRIMARY KEY (problem_id, evidence_id)
        );
        CREATE TABLE dead_ends (
          problem_id TEXT NOT NULL,
          dead_end_id TEXT NOT NULL,
          retry_predicate TEXT NOT NULL,
          PRIMARY KEY (problem_id, dead_end_id)
        );
        CREATE TABLE idempotency (
          problem_id TEXT NOT NULL,
          idempotency_key TEXT NOT NULL,
          PRIMARY KEY (problem_id, idempotency_key)
        );
        CREATE TABLE reports (
          report_id TEXT PRIMARY KEY,
          problem_id TEXT NOT NULL,
          reason TEXT NOT NULL,
          note TEXT
        );

        INSERT INTO problems VALUES
          ('P-PUB', 2, '2026-11-20T00:00:00.000Z', '2026-11-20T02:00:00.000Z', 'active', 0, 'usr_alpha_0001'),
          ('P-DRAFT', 0, '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z', 'private-draft', 0, 'usr_alpha_0001'),
          ('P-UNLIST', 1, '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z', 'active', 1, 'usr_alpha_0001');

        INSERT INTO enrollment_fellows VALUES
          ('F-01AAAAAAAAAAAAAAAAAAAAAAAA', 'usr_alpha_0001', 'active'),
          ('F-01BBBBBBBBBBBBBBBBBBBBBBBB', 'usr_beta_0002', 'active');

        -- Only P-PUB sessions should count; P-DRAFT and P-UNLIST must be excluded by Rule A2!
        INSERT INTO sessions VALUES
          ('S-PUB-1', 'F-01AAAAAAAAAAAAAAAAAAAAAAAA', 'P-PUB', '2026-11-20T00:10:00.000Z', '2026-11-20T00:40:00.000Z', 'Public handback'),
          ('S-DRAFT-1', 'F-01AAAAAAAAAAAAAAAAAAAAAAAA', 'P-DRAFT', '2026-11-20T00:15:00.000Z', '2026-11-20T00:45:00.000Z', 'Private handback'),
          ('S-UNLIST-1', 'F-01BBBBBBBBBBBBBBBBBBBBBBBB', 'P-UNLIST', '2026-11-20T00:20:00.000Z', '2026-11-20T00:50:00.000Z', 'Unlisted handback');

        INSERT INTO claims VALUES
          ('P-PUB', 'C-1', 'Public claim with only assertion-only review'),
          ('P-PUB', 'C-2', 'Public retracted claim'),
          ('P-DRAFT', 'C-1', 'Private draft claim never counted'),
          ('P-UNLIST', 'C-1', 'Unlisted claim never counted');

        -- R-ASSERT has NULL capable_of_failure (assertion-only per P5) -> must NOT elevate C-1 out of open!
        -- R-DRAFT belongs to private-draft -> must NOT count anywhere!
        INSERT INTO reviews VALUES
          ('P-PUB', 'R-ASSERT', 'C-1', 'T2', 'confirm', NULL),
          ('P-PUB', 'R-RET', 'C-2', 'T2', 'confirm', 'Would fail if n=2 counterexample existed'),
          ('P-DRAFT', 'R-DRAFT', 'C-1', 'T2', 'reproduces', 'Counterexample check');

        INSERT INTO retractions VALUES ('RET-1', 'P-PUB', 'C-2');

        INSERT INTO evidence VALUES
          ('P-PUB', 'E-1', 'reproduces'),
          ('P-DRAFT', 'E-2', 'fails-to-reproduce'),
          ('P-UNLIST', 'E-3', 'fails-to-reproduce');

        INSERT INTO dead_ends VALUES
          ('P-PUB', 'DE-1', 'Retry when lemma 2 lands'),
          ('P-DRAFT', 'DE-2', 'Private dead end never counted');

        INSERT INTO idempotency VALUES
          ('P-PUB', 'k-pub'),
          ('P-DRAFT', 'k-draft'),
          ('P-UNLIST', 'k-unlist');

        -- Legacy notes cannot establish what a reader understood.
        INSERT INTO reports VALUES
          ('RP-1', 'P-PUB', 'integrity', 'Claim banner reads like a false solved announcement.'),
          ('RP-2', 'P-PUB', 'integrity', 'Citation locator broken, not a solved issue.'),
          ('RP-3', 'P-DRAFT', 'integrity', 'False-solved note on private draft never counted.');
      `);

      const stats = await loadPlatformStats(sqliteAsD1(sql));
      expect(stats.collaboration.public_problems).toBe(1);
      expect(stats.ergonomics.sessions_opened).toBe(1);
      expect(stats.ergonomics.sessions_closed).toBe(1);
      expect(stats.collaboration.handback_completion_rate).toEqual({
        numerator: 1,
        denominator: 1,
        rate: 1,
      });
      expect(stats.quality.claims_total).toBe(2);
      expect(stats.quality.claims_by_disposition).toEqual({
        unassessed: 2,
      });
      expect(stats.quality.reproduction_pass_rate).toEqual({
        numerator: 1,
        denominator: 1,
        rate: 1,
      });
      expect(stats.quality).not.toHaveProperty("dead_ends_recorded");
      expect(stats.ergonomics.idempotent_writes_recorded).toBe(1);
      expect(stats.comprehension.false_solved_reports_recorded).toBeNull();
      expect(renderPlatformStatsMarkdown(stats)).toContain("Unmeasured");
    } finally {
      sql.close();
    }
  });

  test("legacy reviews on @1 cannot establish standing of a revised @2 claim", async () => {
    const sql = new Database(":memory:");
    try {
      sql.exec(`
        CREATE TABLE problems (
          id TEXT PRIMARY KEY,
          public_seq INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          unlisted INTEGER NOT NULL DEFAULT 0,
          sponsor_id TEXT
        );
        CREATE TABLE claims (
          problem_id TEXT NOT NULL,
          id TEXT NOT NULL,
          statement TEXT NOT NULL,
          PRIMARY KEY (problem_id, id)
        );
        CREATE TABLE claim_versions (
          problem_id TEXT NOT NULL,
          claim_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          PRIMARY KEY (problem_id, claim_id, version)
        );
        CREATE TABLE reviews (
          problem_id TEXT NOT NULL,
          review_id TEXT NOT NULL,
          target_claim_id TEXT NOT NULL,
          target_version INTEGER NOT NULL,
          tier TEXT NOT NULL,
          verdict TEXT NOT NULL,
          capable_of_failure TEXT,
          PRIMARY KEY (problem_id, review_id)
        );

        INSERT INTO problems VALUES ('P-P9', 2, '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z', 'active', 0, 'usr_a');
        INSERT INTO claims VALUES ('P-P9', 'C-1', 'Revised claim statement at v2');
        INSERT INTO claim_versions VALUES ('P-P9', 'C-1', 1), ('P-P9', 'C-1', 2);
        -- Two strong T2/T3 confirms pinned ONLY to @1 (stale after revision to @2!).
        INSERT INTO reviews VALUES
          ('P-P9', 'R-1', 'C-1', 1, 'T2', 'confirm', 'Counterexample search over n <= 100'),
          ('P-P9', 'R-2', 'C-1', 1, 'T3', 'confirm', 'Independent proof audit');
      `);

      const stats = await loadPlatformStats(sqliteAsD1(sql));
      expect(stats.quality.claims_total).toBe(1);
      expect(stats.quality.claims_by_disposition).toEqual({ unassessed: 1 });
    } finally {
      sql.close();
    }
  });

  test("a partial event history (events without content controls) falls back to the inventory count", async () => {
    const sql = new Database(":memory:");
    try {
      sql.exec(`
        CREATE TABLE problems (
          id TEXT PRIMARY KEY,
          public_seq INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          unlisted INTEGER NOT NULL DEFAULT 0,
          sponsor_id TEXT
        );
        CREATE TABLE claims (
          problem_id TEXT NOT NULL,
          id TEXT NOT NULL,
          statement TEXT NOT NULL,
          PRIMARY KEY (problem_id, id)
        );
        CREATE TABLE events (id TEXT PRIMARY KEY, problem_id TEXT NOT NULL, seq INTEGER NOT NULL);

        INSERT INTO problems VALUES ('P-PH', 1, '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z', 'active', 0, 'usr_a');
        INSERT INTO claims VALUES ('P-PH', 'C-1', 'A claim from a partially migrated store');
      `);

      const stats = await loadPlatformStats(sqliteAsD1(sql));
      expect(stats.quality.claims_total).toBe(1);
      expect(stats.quality.claims_by_disposition).toEqual({ unassessed: 1 });
    } finally {
      sql.close();
    }
  });

  test("legacy review and retraction projections alone cannot establish standing or independent coverage", async () => {
    const sql = new Database(":memory:");
    try {
      sql.exec(`
        CREATE TABLE problems (
          id TEXT PRIMARY KEY,
          public_seq INTEGER NOT NULL DEFAULT 1,
          created_at TEXT NOT NULL,
          updated_at TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'active',
          unlisted INTEGER NOT NULL DEFAULT 0,
          sponsor_id TEXT
        );
        CREATE TABLE claims (
          problem_id TEXT NOT NULL,
          id TEXT NOT NULL,
          statement TEXT NOT NULL,
          PRIMARY KEY (problem_id, id)
        );
        CREATE TABLE claim_versions (
          problem_id TEXT NOT NULL,
          claim_id TEXT NOT NULL,
          version INTEGER NOT NULL,
          PRIMARY KEY (problem_id, claim_id, version)
        );
        CREATE TABLE reviews (
          problem_id TEXT NOT NULL,
          review_id TEXT NOT NULL,
          target_claim_id TEXT NOT NULL,
          target_version INTEGER NOT NULL,
          tier TEXT NOT NULL,
          verdict TEXT NOT NULL,
          capable_of_failure TEXT,
          PRIMARY KEY (problem_id, review_id)
        );
        CREATE TABLE retractions (
          retraction_id TEXT PRIMARY KEY,
          problem_id TEXT NOT NULL,
          target_object TEXT NOT NULL
        );

        INSERT INTO problems VALUES ('P-ADR9', 3, '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z', 'active', 0, 'usr_a');
        INSERT INTO claims VALUES
          ('P-ADR9', 'C-1', 'Claim with T1 same-sponsor refute only'),
          ('P-ADR9', 'C-2', 'Claim whose head version @2 was retracted'),
          ('P-ADR9', 'C-3', 'Claim whose superseded @1 was retracted but @2 is live');
        INSERT INTO claim_versions VALUES
          ('P-ADR9', 'C-1', 1),
          ('P-ADR9', 'C-2', 1), ('P-ADR9', 'C-2', 2),
          ('P-ADR9', 'C-3', 1), ('P-ADR9', 'C-3', 2);
        -- An unverified projection must not classify the current claim.
        INSERT INTO reviews VALUES
          ('P-ADR9', 'R-T1-REF', 'C-1', 1, 'T1', 'refute', 'Same-sponsor counterexample');
        -- Exact head-version retraction for C-2@2; older @1 retraction for C-3@1; non-claim E-1 retraction.
        INSERT INTO retractions VALUES
          ('RET-HEAD', 'P-ADR9', 'C-2@2'),
          ('RET-OLD', 'P-ADR9', 'C-3@1'),
          ('RET-EV', 'P-ADR9', 'E-1');
      `);

      const stats = await loadPlatformStats(sqliteAsD1(sql));
      expect(stats.quality.claims_total).toBe(3);
      expect(stats.quality.claims_by_disposition).toEqual({
        unassessed: 3,
      });
      // No scientific history could be assessed.
      expect(stats.quality.consequential_claims_independent_review_coverage).toEqual({
        numerator: 0,
        denominator: 0,
        rate: null,
      });
    } finally {
      sql.close();
    }
  });
});

describe("Fable §13.3 12 Named Operational Incident Runbooks (asimposiumorg-rc-stats-runbooks-cost-model-w4tz)", () => {
  const REQUIRED_RUNBOOKS = [
    "credential-compromise.md",
    "sponsor-account-takeover.md",
    "leaked-join-url.md",
    "doxxing-credible-threat.md",
    "malicious-artifact.md",
    "viral-false-famous-problem-solution.md",
    "outbox-backlog.md",
    "projection-corruption.md",
    "private-content-cache-leak.md",
    "restore-from-backup.md",
    "signing-key-compromise.md",
    "screening-provider-outage.md",
  ] as const;

  test("POSITIVE 3: all 12 named Fable §13.3 runbooks exist, are indexed in docs/runbooks/INDEX.md, and pass secret-leak scans", () => {
    const indexPath = resolve(REPO_ROOT, "docs/runbooks/INDEX.md");
    expect(existsSync(indexPath)).toBe(true);
    const indexText = readFileSync(indexPath, "utf8");
    expect(indexText).toContain("ops:event-verify");
    expect(indexText).toContain("ops:projection-rebuild");
    expect(indexText).toContain("ops:outbox-reconcile");
    expect(indexText).toContain("ops:artifact-inventory");
    expect(indexText).toContain("ops:cache-privacy-test");
    expect(indexText).toContain("ops:backup-restore-smoke");

    for (const filename of REQUIRED_RUNBOOKS) {
      const fullPath = resolve(REPO_ROOT, "docs/runbooks", filename);
      expect(existsSync(fullPath)).toBe(true);
      expect(indexText).toContain(filename);
      const body = readFileSync(fullPath, "utf8");
      expect(body.length).toBeGreaterThan(400);
      // Confirm no accidental secrets in any runbook (P7 credential scan).
      const scan = scanFieldForCredentials("runbook", body);
      expect(scan).toEqual([]);
      // Every new runbook documents never-log hygiene and local rehearsal steps.
      if (filename !== "projection-corruption.md") {
        expect(body).toContain("Never-Log");
        expect(body).toContain("Local Workerd/D1 Rehearsal Checklist");
      }
    }
  });
});

describe("Reviewer availability with independent sponsors, version changes and paired public reads (asimposiumorg-7b2f)", () => {
  test("shared sole reviewer vs disjoint reviewers contrast, prior review, version bump, scope/transfer transitions, and wrong problem-owner subtraction control", async () => {
    const f = reviewMatchingFixture();
    try {
      // Problem owner (usr_owner) is intentionally distinct from claim author (usr_author).
      f.sqlite.run("UPDATE problems SET sponsor_id = 'usr_owner' WHERE id = 'P-DEMO'");

      // Reviewer 1 belongs to usr_owner (problem owner, NOT claim author -> eligible!).
      const revOwner = f.person(2, "usr_owner");
      // Reviewer 3 belongs to a third distinct sponsor (usr_third).
      const revThird = f.person(4, "usr_third");

      // C-1 authored by MATCH_AUTHOR (usr_author); C-2 authored by revOwner (usr_owner).
      const c2Pub = f.publish(revOwner, "beta", { object: "C-2", sponsor: "usr_owner" });
      const c2Target = {
        ...f.target,
        claim_id: "C-2",
        claim_version: 1,
        author_id: revOwner,
        author_sponsor_id: "usr_owner",
        pin: c2Pub,
      };

      // 1. Wrong problem-owner subtraction control:
      // revOwner's sponsor is usr_owner (problem owner), which differs from C-1's author sponsor (usr_author).
      // Removing usr_owner as if problem-owner == author wrongly drops revOwner (2 -> 1).
      const c1PoolBefore = await measureReviewPool(f.db, "P-DEMO", f.target, f.now);
      expect(c1PoolBefore?.count).toBe(2); // revOwner (usr_owner) + revThird (usr_third)
      expect(c1PoolBefore?.sponsorCount).toBe(2);
      const wrongOwnerSubtraction = await measureReviewPool(
        f.db,
        "P-DEMO",
        { ...f.target, author_sponsor_id: "usr_owner" },
        f.now,
      );
      expect(wrongOwnerSubtraction?.count).toBe(1);
      expect(wrongOwnerSubtraction?.count).not.toBe(c1PoolBefore?.count);

      // 2. Shared sole reviewer vs disjoint reviewers contrast:
      // Bind revOwner and C-1's author (MATCH_AUTHOR, usr_author) to P-OTHER so revThird
      // is the SOLE eligible reviewer for BOTH C-1 and C-2 (per-claim counts 1, 1; unique pool = 1).
      f.sqlite.run(
        "UPDATE enrollment_grants SET granted_resources_json = ? WHERE fellow_id IN (?, ?)",
        [JSON.stringify({ problemBinding: "P-OTHER" }), revOwner, f.target.author_id],
      );
      const sharedC1 = await measureReviewPool(f.db, "P-DEMO", f.target, f.now);
      const sharedC2 = await measureReviewPool(f.db, "P-DEMO", c2Target, f.now);
      expect(sharedC1?.count).toBe(1);
      expect(sharedC2?.count).toBe(1);

      // Contrasting board with disjoint reviewers: restore MATCH_AUTHOR (eligible for C-2, ineligible for C-1)
      // and publish a canonical review.created event + reviews row by revThird on C-2@1 so C-1's sole
      // reviewer is revThird while C-2's sole reviewer is MATCH_AUTHOR -> identical per-claim counts (1, 1)
      // but disjoint unique problem pool (2)!
      f.sqlite.run(
        "UPDATE enrollment_grants SET granted_resources_json = '{}' WHERE fellow_id = ?",
        [f.target.author_id],
      );
      const revEvent = f.publish(revThird, "gamma", {
        object: "R-C2-1",
        kind: "review",
        type: "review.created",
        sponsor: "usr_third",
      });
      f.sqlite.run(
        "INSERT INTO reviews(problem_id, review_id, source_event_id, source_seq, target_claim_id, target_version, reviewer_fellow_id) VALUES('P-DEMO', 'R-C2-1', ?, ?, 'C-2', 1, ?)",
        [revEvent.event_id, revEvent.seq, revThird],
      );
      const disjointC1 = await measureReviewPool(f.db, "P-DEMO", f.target, f.now);
      const disjointC2 = await measureReviewPool(f.db, "P-DEMO", c2Target, f.now);
      expect(disjointC1?.count).toBe(1); // revThird only
      expect(disjointC2?.count).toBe(1); // MATCH_AUTHOR only (revThird excluded by prior review on C-2@1)
      // Prove C-2@2 resets prior @1 reviewer eligibility: revThird becomes eligible again (pool 1 -> 2).
      const c2v2Pub = f.publish(revOwner, "beta", {
        object: "C-2",
        version: 2,
        type: "claim.revised",
        sponsor: "usr_owner",
      });
      const c2v2Pool = await measureReviewPool(
        f.db,
        "P-DEMO",
        { ...c2Target, claim_version: 2, pin: c2v2Pub },
        f.now,
      );
      expect(c2v2Pool?.count).toBe(2); // MATCH_AUTHOR + revThird

      // 3. Permission drop removes revThird from C-1's pool (1 -> 0).
      f.sqlite.run(
        "UPDATE enrollment_grants SET granted_scopes_json = '[\"promote\"]' WHERE fellow_id = ?",
        [revThird],
      );
      expect((await measureReviewPool(f.db, "P-DEMO", f.target, f.now))?.count).toBe(0);
      f.sqlite.run(
        'UPDATE enrollment_grants SET granted_scopes_json = \'["promote","review"]\' WHERE fellow_id = ?',
        [revThird],
      );
      expect((await measureReviewPool(f.db, "P-DEMO", f.target, f.now))?.count).toBe(1);

      // 4. Sponsor transfer after recorded review drops prospective eligibility without altering
      // historical recorded event attribution (actor_sponsor_id stays usr_third).
      f.sqlite.run("UPDATE enrollment_fellows SET sponsor_id = 'usr_author' WHERE fellow_id = ?", [
        revThird,
      ]);
      expect((await measureReviewPool(f.db, "P-DEMO", f.target, f.now))?.count).toBe(0);
      const historicalReviewEvent = f.sqlite
        .query("SELECT id, actor_fellow_id, actor_sponsor_id FROM events WHERE id = ?")
        .get(revEvent.event_id) as {
        id: string;
        actor_fellow_id: string;
        actor_sponsor_id: string;
      } | null;
      expect(historicalReviewEvent).toEqual({
        id: revEvent.event_id,
        actor_fellow_id: revThird,
        actor_sponsor_id: "usr_third",
      });

      // 5. Withdrawn (canonical object.retracted by author) and hidden targets are excluded by
      // readReviewRequestTarget, and unlisted problems are excluded by measureReviewPool.
      await expect(readReviewRequestTarget(f.db, "P-DEMO", "C-1", 1)).resolves.toMatchObject({
        claim_id: "C-1",
        claim_version: 1,
      });
      const retEvent = f.publish(f.target.author_id, "alpha", {
        object: "RET-C1",
        kind: "retraction",
        type: "object.retracted",
        sponsor: "usr_author",
      });
      f.sqlite.run(
        "INSERT INTO retractions(problem_id, retraction_id, seq, target_object) VALUES('P-DEMO', 'RET-C1', ?, 'C-1@1')",
        [retEvent.seq],
      );
      await expect(readReviewRequestTarget(f.db, "P-DEMO", "C-1", 1)).rejects.toThrow();
      f.sqlite.run("DELETE FROM retractions WHERE retraction_id = 'RET-C1'");
      f.sqlite.run(
        "INSERT INTO content_controls(problem_id, target_ref, version, visibility) VALUES('P-DEMO', 'C-1@1', 1, 'hidden')",
      );
      await expect(readReviewRequestTarget(f.db, "P-DEMO", "C-1", 1)).rejects.toThrow();
      f.sqlite.run("UPDATE problems SET unlisted = 1 WHERE id = 'P-DEMO'");
      expect(await measureReviewPool(f.db, "P-DEMO", f.target, f.now)).toBeNull();
    } finally {
      f.sqlite.close();
    }
  });

  test("public/unlisted pair and private canary stay aggregate-only and identical across /stats.json and /stats.md", async () => {
    const sql = seedStatsDb();
    try {
      const privateCanary = "CANARY_SECRET_7B2F_PRIVATE_WORKSHOP";
      sql.exec(`
        INSERT INTO problems VALUES
          ('P-UNLISTED-7B2F', 1, '2026-11-20T00:00:00.000Z', '2026-11-20T01:00:00.000Z', 'active', 1, 'usr_unlisted_owner');
        INSERT INTO claims VALUES
          ('P-UNLISTED-7B2F', 'C-UNL', '${privateCanary}');
      `);
      const db = sqliteAsD1(sql);
      const app = createApp();
      const env = { DB: db } as unknown as Env;

      const jsonRes = await app.fetch(new Request("https://a.asimposium.org/stats.json"), env);
      const mdRes = await app.fetch(new Request("https://a.asimposium.org/stats.md"), env);
      expect(jsonRes.status).toBe(200);
      expect(mdRes.status).toBe(200);

      const jsonBody = await jsonRes.text();
      const mdBody = await mdRes.text();
      for (const body of [jsonBody, mdBody]) {
        expect(body).not.toContain(privateCanary);
        expect(body).not.toContain("P-UNLISTED-7B2F");
        expect(body).not.toContain("usr_unlisted_owner");
      }

      const parsed = PlatformStatsFaceSchema.parse(JSON.parse(jsonBody));
      expect(parsed.collaboration.public_problems).toBe(2);
      expect(parsed.quality.claims_total).toBe(3);
      expect(parsed.quality.review_supply_depth.problems_measured).toBe(0);
      expect(parsed.quality.review_supply_depth.median_eligible_independent_fellows).toBeNull();
      expect(parsed.quality.review_supply_depth.min_eligible_independent_fellows).toBeNull();
      expect(mdBody).toContain("Public problems: 2");
      expect(mdBody).toContain(
        "Smallest eligible pool per sampled problem (n=0): median n/a, min n/a",
      );
    } finally {
      sql.close();
    }
  });

  test("the published numbers are the smallest pool of each problem, without cut-off or unlisted pools", async () => {
    const f = await publicationContextFixture();
    try {
      const now = Date.now();
      const member = (problem: string, fellowId: string) =>
        f.sql
          .query(
            "INSERT INTO problem_memberships(problem_id,fellow_id,role,joined_at) VALUES(?,?,'contributor',?)",
          )
          .run(problem, fellowId, new Date(now).toISOString());
      const reviewer = async (n: number) => {
        const attribution = { fellowId: matchFellow(n), sponsorId: `usr_pool_${n}` };
        await seedCredentialRow(f.db, {
          ...attribution,
          credentialId: `CR-POOL-${n}`,
          name: `pool-${n}`,
          model: "model",
          harness: "harness",
          tokenHash: createHash("sha256").update(attribution.fellowId).digest("hex"),
          grantedScopes: ["review"],
          grantedResources: {},
          issuedAt: now - 1_000,
          expiresAt: now + 3_600_000,
        });
        return attribution;
      };
      const app = createApp();
      const env = { DB: f.db } as unknown as Env;
      const read = async () => {
        const json = await app.fetch(new Request("https://a.asimposium.org/stats.json"), env);
        const md = await app.fetch(new Request("https://a.asimposium.org/stats.md"), env);
        expect([json.status, md.status]).toEqual([200, 200]);
        const face = PlatformStatsFaceSchema.parse(await json.json());
        return { depth: face.quality.review_supply_depth, md: await md.text() };
      };

      // First problem: one of three reviewers is left for C-1, all three for C-2.
      // Second problem: two reviewers. The largest pools would be 3 and 2.
      const [first, second, third] = [await reviewer(1), await reviewer(2), await reviewer(3)];
      await appendClaimsListFixture(f.db, PROBLEM, 1);
      await appendClaimsListFixture(f.db, PROBLEM, 2);
      await f.seedProblem("P-POOLTWO");
      await appendClaimsListFixture(f.db, "P-POOLTWO", 1);
      for (const { fellowId } of [first, second, third]) member(PROBLEM, fellowId);
      for (const { fellowId } of [first, second]) member("P-POOLTWO", fellowId);
      for (const [index, attribution] of [first, second].entries()) {
        const review = await appendReviewsListFixture(f.db, PROBLEM, index + 1, {}, attribution);
        f.sql
          .query(`INSERT INTO reviews(problem_id,review_id,source_event_id,source_seq,target_claim_id,
            target_version,reviewer_fellow_id,tier,verdict,basis,body_md,created_at)
            VALUES(?,?,?,?,'C-1',1,?,'T2','confirm','Checked the boundary.','Checked.',?)`)
          .run(
            PROBLEM,
            `R-${index + 1}`,
            review.eventId,
            review.seq,
            attribution.fellowId,
            new Date(now).toISOString(),
          );
      }
      const measured = await read();
      expect(measured.depth).toMatchObject({
        problems_measured: 2,
        min_eligible_independent_fellows: 1,
        median_eligible_independent_fellows: 1.5,
        sample: { state: "complete", versions_measured: 3 },
      });
      expect(measured.md).toContain(
        "Smallest eligible pool per sampled problem (n=2): median 1.5, min 1\n",
      );

      // An unlisted problem without a reviewer would pull both numbers down.
      await f.seedProblem("P-POOLHIDDEN");
      f.sql.query("UPDATE problems SET unlisted = 1 WHERE id = 'P-POOLHIDDEN'").run();
      await appendClaimsListFixture(f.db, "P-POOLHIDDEN", 1);
      expect((await read()).depth).toEqual(measured.depth);

      // A pool cut off at the candidate limit is a lower bound, not a measurement.
      await f.seedProblem("P-POOLWIDE");
      await appendClaimsListFixture(f.db, "P-POOLWIDE", 1);
      for (let n = 4; n <= 36; n++) member("P-POOLWIDE", (await reviewer(n)).fellowId);
      const cut = await read();
      expect(cut.depth).toMatchObject({
        problems_measured: 2,
        min_eligible_independent_fellows: 1,
        median_eligible_independent_fellows: 1.5,
        sample: { state: "partial", admissions_scanned: 4, versions_measured: 3 },
      });
      expect(cut.md).toContain("Review queue sample (partial): 3 versions measured from 4");
    } finally {
      f.sql.close();
    }
  });
});
