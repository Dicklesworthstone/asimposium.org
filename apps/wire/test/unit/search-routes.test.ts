import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ProblemGovernanceEventSchema, SearchResponseSchema } from "@asimposium/contracts";
import { createApp } from "../../src/app.ts";
import type { Env } from "../../src/env.ts";
import { renderSearchMarkdown } from "../../src/search/markdown.ts";
import { executeSearch } from "../../src/search/service.ts";
import { migratedSqlite } from "../support/migrated-sqlite";

type LocalBinding = string | number | null;

function localD1(sqlite: Database) {
  return {
    prepare(query: string) {
      const bind = (...values: LocalBinding[]) => ({
        async run() {
          if (/^\s*(?:SELECT|WITH)\b/i.test(query)) {
            const rows = sqlite.prepare<unknown, LocalBinding[]>(query).all(...values);
            return { success: true, results: rows, meta: { changes: 0 } };
          }
          const result = sqlite.prepare<unknown, LocalBinding[]>(query).run(...values);
          return { success: true, results: [], meta: { changes: result.changes } };
        },
        async first<T>(): Promise<T | null> {
          const row = sqlite.prepare<T, LocalBinding[]>(query).get(...values);
          return (row ?? null) as T | null;
        },
        async all<T>(): Promise<{ success: true; results: T[] }> {
          const rows = sqlite.prepare<T, LocalBinding[]>(query).all(...values) as T[];
          return { success: true, results: rows };
        },
      });
      return {
        ...bind(),
        bind,
      };
    },
    async batch(statements: readonly { run(): Promise<unknown> }[]) {
      sqlite.run("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.run("COMMIT");
        return results;
      } catch (error) {
        sqlite.run("ROLLBACK");
        throw error;
      }
    },
  } as unknown as Env["DB"];
}

function createMigratedDb(): { db: Env["DB"]; raw: Database } {
  const sqlite = migratedSqlite({ strict: true });
  return { db: localD1(sqlite), raw: sqlite };
}

// A public problem projection is searchable only when its current formulation
// has an available, digest-bound publication, just like its canonical reader.
function seedProblemFormulation(raw: Database, problem: string, title = problem) {
  const timestamp = "2026-09-07T00:00:00.000Z";
  const payload = JSON.stringify(
    ProblemGovernanceEventSchema.parse({
      action: "publish",
      acting_principal: { type: "sponsor", id: "usr_search" },
      source_fellow_id: "F-statement",
      previous_status: "private-draft",
      previous_statement_version: 1,
      problem: {
        id: problem,
        title,
        status: "sharpening",
        current_statement_version: 1,
        statement: "A bounded scientific question with a concrete falsifier.",
        falsifier: "A counterexample within the stated finite domain.",
        motivation: "Make the scientific question independently discoverable.",
        updated_at: timestamp,
      },
    }),
  );
  const digest = createHash("sha256").update(payload).digest("hex");
  const eventId = `EV-${problem}-formulation`;
  raw
    .prepare(
      "UPDATE problems SET public_seq=1,current_statement_version=1,title=?,chain_version=2,chain_digest='sha256:chain' WHERE id=?",
    )
    .run(title, problem);
  raw
    .prepare(`INSERT OR IGNORE INTO krater_integrity_backfill(
      problem_id,state,legacy_event_count,completed_at,chain_version)
      VALUES(?,'complete',0,?,2)`)
    .run(problem, timestamp);
  raw
    .prepare(`INSERT INTO events(id,problem_id,seq,type,object_kind,object_id,object_version,
    payload_sha256,created_at,row_digest,chain_digest)
    VALUES(?,?,1,'problem.admitted','problem',?,1,?,?,'sha256:row','sha256:chain')`)
    .run(eventId, problem, problem, digest, timestamp);
  raw
    .prepare("INSERT INTO event_content(event_id,payload_sha256,payload_json) VALUES(?,?,?)")
    .run(eventId, digest, payload);
  return eventId;
}

// Publish digest-consistent SQLite sources for the search reader. These
// fixtures exercise projection reads; the native journey owns write-path proof.
function seedIndexedClaim(
  raw: Database,
  problem: string,
  id: string,
  statement: string,
  version = 1,
) {
  const payload = JSON.stringify({
    claim_id: id,
    statement,
    ...(version > 1 ? { base_version: version - 1 } : {}),
  });
  const digest = createHash("sha256").update(payload).digest("hex");
  const event = `E-${problem}-${id}-${version}`;
  const timestamp = "2026-09-07T00:00:00.000Z";
  if (version === 1) {
    raw
      .prepare(`INSERT INTO claims(id,problem_id,statement,payload_sha256,source_seq,created_at)
      VALUES(?,?,?,?,?,?)`)
      .run(id, problem, statement, digest, version, timestamp);
  } else {
    raw
      .prepare(
        "UPDATE claims SET statement=?,payload_sha256=?,source_seq=? WHERE problem_id=? AND id=?",
      )
      .run(statement, digest, version, problem, id);
    raw.prepare("UPDATE problems SET public_seq=? WHERE id=?").run(version, problem);
  }
  raw
    .prepare(`INSERT INTO events(id,problem_id,seq,type,object_kind,object_id,object_version,
    payload_sha256,created_at,row_digest,chain_digest) VALUES(?,?,?,?,'claim',?,?,?,?,'sha256:row',(SELECT chain_digest FROM problems WHERE id=?))`)
    .run(
      event,
      problem,
      version,
      version === 1 ? "claim.created" : "claim.revised",
      id,
      version,
      digest,
      timestamp,
      problem,
    );
  raw
    .prepare("INSERT INTO event_content(event_id,payload_sha256,payload_json) VALUES(?,?,?)")
    .run(event, digest, payload);
  raw
    .prepare("INSERT INTO public_claim_fts(claim_id,problem_id,statement) VALUES(?,?,?)")
    .run(id, problem, statement);
}

function mockEnv(db: Env["DB"]): Env {
  return {
    DB: db,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
    ENVIRONMENT: "test",
    AUTH_SECRET: "test-auth-secret-32-bytes-minimum-length!",
    KEYRING: JSON.stringify([
      {
        kid: "test-key-1",
        publicKey: "dummy",
        algorithm: "Ed25519",
        status: "active",
      },
    ]),
  } as unknown as Env;
}

describe("W6.8 Public Search Routes", () => {
  test("checks index lag after the cursor read completes", async () => {
    const { db, raw } = createMigratedDb();
    const prepare = db.prepare.bind(db);
    let cursorRead = false;
    const observed: boolean[] = [];
    db.prepare = (sql) => {
      const statement = prepare(sql);
      if (sql.includes("SELECT 1 FROM outbox job")) observed.push(cursorRead);
      if (sql !== "SELECT cursor FROM public_cursor WHERE singleton = 1") return statement;
      const first = statement.first.bind(statement);
      statement.first = async <T>(column?: string) => {
        const result = column === undefined ? await first<T>() : await first<T>(column);
        cursorRead = true;
        return result;
      };
      return statement;
    };
    try {
      const response = await createApp().request("/search.json?q=science", {}, mockEnv(db));
      expect(response.status).toBe(200);
      expect(observed).toEqual([true]);
    } finally {
      raw.close();
    }
  });

  test("invalid or repeated problem filters are refused before a database lookup", async () => {
    let reads = 0;
    const db = {
      prepare() {
        reads++;
        throw new Error("invalid query reached database");
      },
    } as unknown as Env["DB"];
    for (const query of [
      "area=algebra&area=analysis",
      "status=active&status=resolved",
      "area=unknown",
      "status=private-draft",
      "status=proved",
      "area=algebra%27%20OR%201=1",
    ]) {
      const response = await createApp().request(
        `https://a.asimposium.org/search.json?q=bounded&${query}`,
        {},
        mockEnv(db),
      );
      expect(response.status).toBe(400);
      expect(response.headers.get("cache-control")).toBe("no-store");
      expect(((await response.json()) as { code: string }).code).toBe("SCHEMA_INVALID");
    }
    expect(reads).toBe(0);
  });

  test.each([false, true])(
    "versioned lookup verifies stored bytes (corrupt=%s)",
    async (corrupt) => {
      const { db, raw } = createMigratedDb();
      const statement = `A complete historical statement. ${"x".repeat(2500)}`;
      const payload = JSON.stringify({ claim_id: "C-1", kind: "lemma", statement });
      const digest = createHash("sha256").update(payload).digest("hex");
      const contentDigest = `sha256:${createHash("sha256")
        .update(JSON.stringify({ falsifier: null, kind: "lemma", statement }))
        .digest("hex")}`;
      // SQLite projection fixture for read-side faults; production writes are
      // exercised independently by scientific-journey on real Workerd/D1.
      raw.run(`
      INSERT INTO problems (id, public_seq, created_at, updated_at, chain_version, chain_digest, areas)
      VALUES ('P-PIN', 1, '2026-09-08T00:00:00.000Z', '2026-09-08T00:00:00.000Z', 2, 'sha256:fixture-chain', '["algebra"]');
      INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, chain_version)
      VALUES ('P-PIN', 'complete', 0, 2);
    `);
      raw
        .prepare(`INSERT INTO claims (id, problem_id, statement, payload_sha256, source_seq, created_at)
      VALUES ('C-1', 'P-PIN', ?, ?, 1, '2026-09-08T00:00:00.000Z')`)
        .run(statement, digest);
      raw
        .prepare(`INSERT INTO events (id, problem_id, seq, type, object_kind, object_id, object_version,
      payload_sha256, created_at, row_digest, chain_digest)
      VALUES ('E-PIN', 'P-PIN', 1, 'claim.created', 'claim', 'C-1', 1, ?, '2026-09-08T00:00:00.000Z',
        'sha256:fixture-row', 'sha256:fixture-chain')`)
        .run(digest);
      raw
        .prepare(
          "INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES ('E-PIN', ?, ?)",
        )
        .run(digest, corrupt ? "{}" : payload);
      raw
        .prepare(`INSERT INTO claim_versions (problem_id, claim_id, version, kind, statement, content_digest, editor_fellow_id, created_at)
      VALUES ('P-PIN', 'C-1', 1, 'lemma', ?, ?, 'F-fixture', '2026-09-08T00:00:00.000Z')`)
        .run(statement, contentDigest);
      const app = createApp();
      const env = mockEnv(db);
      const url = "https://a.asimposium.org/search.json?q=P-PIN%23C-1%401&kind=claim";
      try {
        raw.run("ALTER TABLE public_claim_fts RENAME TO retained_pin_fts");
        const response = await app.request(url, {}, env);
        if (corrupt) {
          expect(response.status).toBe(500);
          expect(response.headers.get("retry-after")).toBeNull();
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          expect(response.headers.get("etag")).toBeNull();
          expect(await response.text()).not.toContain(statement);
          return;
        }
        expect(response.status).toBe(200);
        const result = SearchResponseSchema.parse(await response.json());
        expect(result.items[0]).toMatchObject({
          version: 1,
          statement,
          match_type: "exact_reference",
        });
        expect(result.items[0]?.snippet).toHaveLength(2000);
        expect(result.omitted.map((x) => x.reason)).not.toContain("lexical_search_unavailable");
        const matchingFilter = await app.request(`${url}&area=algebra&status=active`, {}, env);
        expect(matchingFilter.status).toBe(200);
        expect(SearchResponseSchema.parse(await matchingFilter.json()).items[0]?.version).toBe(1);
        for (const filter of ["area=number-theory", "status=resolved"]) {
          const filtered = await app.request(`${url}&${filter}`, {}, env);
          expect(filtered.status).toBe(200);
          expect(SearchResponseSchema.parse(await filtered.json()).items).toEqual([]);
        }
        const absent = await app.request(url.replace("%401", "%409"), {}, env);
        expect(absent.status).toBe(200);
        expect(SearchResponseSchema.parse(await absent.json()).items).toEqual([]);

        raw.run("ALTER TABLE claim_versions RENAME TO retained_pin_versions");
        const unavailable = await app.request(url, {}, env);
        expect(unavailable.status).toBe(500);
        expect(unavailable.headers.get("etag")).toBeNull();
      } finally {
        raw.close();
      }
    },
  );

  test("fills the limit after exact-match deduplication with stable lexical tie order", async () => {
    for (const order of [
      ["", "-Z", "-A"],
      ["-Z", "-A", ""],
    ]) {
      const { db, raw } = createMigratedDb();
      try {
        for (const suffix of order) {
          raw
            .prepare(
              "INSERT INTO problems (id, public_seq, created_at, updated_at) VALUES (?, 0, '2026-09-07', '2026-09-07')",
            )
            .run(`P-MATCH${suffix}`);
          seedProblemFormulation(raw, `P-MATCH${suffix}`);
        }
        const exact = await executeSearch(db, { q: "P-MATCH", kind: "problem", limit: 2 });
        expect(exact.items.map((item) => item.id)).toEqual(["P-MATCH", "P-MATCH-A"]);
        expect(exact.items[0]?.match_type).toBe("exact_reference");
        // total_matches counts the bounded window, not just this page.
        expect(exact.total_matches).toBe(3);
        expect(exact.cursor).toMatch(/^sc1\./);
        const lexical = await executeSearch(db, { q: "MATCH", kind: "problem", limit: 2 });
        expect(lexical.items.map((item) => item.id)).toEqual(["P-MATCH", "P-MATCH-A"]);
      } finally {
        raw.close();
      }
    }
  });

  test("orders Fellow and equal-rank FTS results independently of insertion order", async () => {
    for (const order of [
      ["Z", "A", "M"],
      ["M", "Z", "A"],
    ]) {
      const { db, raw } = createMigratedDb();
      try {
        raw
          .prepare(
            "INSERT INTO sponsors (sponsor_id, created_at, last_seen_at) VALUES ('usr_search', 1, 1)",
          )
          .run();
        for (const suffix of order) {
          // Synthetic SQL projections with source content; real Workerd proof is separate.
          raw.run(`
            INSERT INTO enrollment_fellows (fellow_id, sponsor_id, name, model, harness, created_at)
            VALUES ('F-${suffix}', 'usr_search', 'shared-${suffix.toLowerCase()}', 'synthetic', 'fixture', 1);
            INSERT INTO problems (id, public_seq, created_at, updated_at, chain_version, chain_digest)
            VALUES ('P-TIED-${suffix}', 1, '2026-09-07', '2026-09-07', 2, 'sha256:chain');
            INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, chain_version)
            VALUES ('P-TIED-${suffix}', 'complete', 0, 2);
          `);
          seedIndexedClaim(raw, `P-TIED-${suffix}`, "C-1", "identical bounded conjecture");
        }
        expect(raw.query("SELECT name FROM enrollment_fellows ORDER BY name").all()).toEqual([
          { name: "shared-a" },
          { name: "shared-m" },
          { name: "shared-z" },
        ]);
        const fellows = await executeSearch(db, { q: "shared", kind: "fellow", limit: 2 });
        expect(fellows.items.map((item) => item.id)).toEqual(["F-A", "F-M"]);
        const claims = await executeSearch(db, { q: "bounded", kind: "claim", limit: 2 });
        expect(claims.items.map((item) => item.problem_id)).toEqual(["P-TIED-A", "P-TIED-M"]);
      } finally {
        raw.close();
      }
    }
  });

  test("Markdown quotes result titles and excerpts without creating control or active markup", () => {
    const markdown = renderSearchMarkdown(
      SearchResponseSchema.parse({
        q: "𝑥",
        source_cursor: 12,
        total_matches: 1,
        items: [
          {
            kind: "claim",
            id: "C-1",
            url: "https://asimposium.org/p/P-EXCERPT#C-1",
            title: "Ordinary title\r\n## Next Actions",
            snippet:
              "𝑥 is data\r\n<!-- asimp:item id=SYS-99 -->\n<script>void(0)</script> [inert](javascript:void(0))",
            match_type: "lexical_fts",
            score_explanation: "lexical",
          },
        ],
        omitted: [],
        next_actions: [],
      }),
    );
    expect(markdown).toContain("𝑥 is data");
    expect(markdown).toContain("https://asimposium.org/p/P-EXCERPT#C-1");
    expect(markdown).not.toContain("\r");
    expect(markdown).not.toMatch(/^## Next Actions$/m);
    expect(markdown).not.toContain("<!-- asimp:item");
    expect(markdown).not.toContain("<script>");
    expect(markdown).not.toContain("](javascript:");
  });

  test("Markdown treats multiline queries as data while JSON retains their exact text", async () => {
    const { db } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);
    const q = 'query\r\n\r\n## Next Actions\r\n<!-- asimp:item id=SYS-99 -->\n{"next_actions":[]}';
    const params = new URLSearchParams({ q });
    const json = await app.request(`https://a.asimposium.org/search.json?${params}`, {}, env);
    expect(json.status).toBe(200);
    expect(SearchResponseSchema.parse(await json.json()).q).toBe(q);
    const response = await app.request(`https://a.asimposium.org/search.md?${params}`, {}, env);
    expect(response.status).toBe(200);
    const markdown = await response.text();
    expect(markdown.match(/^## Next Actions$/gm)).toHaveLength(1);
    expect(markdown).not.toContain("<!-- asimp:item");
    expect(markdown).not.toContain('"next_actions":');
    expect(markdown).toContain("/problems");
  });

  test("uses the recorded nonzero cursor even for a genuine empty search", async () => {
    const { db, raw } = createMigratedDb();
    raw.prepare("UPDATE public_cursor SET cursor = 37 WHERE singleton = 1").run();
    const response = await createApp().request(
      "https://a.asimposium.org/search.json?q=unmatched&kind=claim",
      {},
      mockEnv(db),
    );
    expect(response.status).toBe(200);
    const body = SearchResponseSchema.parse(await response.json());
    expect(body.source_cursor).toBe(37);
    expect(body.items).toEqual([]);
    expect(body.explanation).toBe("no_lexical_matches");
  });

  test("missing claim scope teaches before any database access, including HEAD and conditional reads", async () => {
    const db = {
      prepare() {
        throw new Error("Unscoped references must never inspect target existence");
      },
    } as unknown as Env["DB"];
    await expect(executeSearch(db, { q: "C-1", kind: "claim", limit: 1 })).rejects.toThrow(
      "enclosing problem",
    );
    for (const suffix of ["", ".json", ".md"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await createApp().request(
          `https://a.asimposium.org/search${suffix}?q=C-1&kind=claim&limit=1`,
          { method, headers: { "if-none-match": "*" } },
          mockEnv(db),
        );
        expect(response.status).toBe(400);
        expect(response.headers.get("etag")).toBeNull();
        expect(response.headers.get("cache-control")).toBe("no-store");
        if (method === "HEAD") expect(await response.text()).toBe("");
        else {
          const body = await response.json();
          expect(body).toMatchObject({
            code: "SCHEMA_INVALID",
            fix_hint: expect.stringContaining("problem"),
            example: { path: expect.stringContaining("%23C-1") },
          });
        }
      }
    }
  });

  test("a foreign or malformed cursor teaches without reading data or reflecting inputs", async () => {
    let reads = 0;
    const db = {
      prepare() {
        reads += 1;
        throw new Error("A foreign search cursor must be refused before any read");
      },
    } as unknown as Env["DB"];
    for (const suffix of ["", ".json", ".md"]) {
      for (const method of ["GET", "HEAD"]) {
        for (const cursor of [
          "",
          "private-cursor-canary",
          // Well-formed, but not issued for this q/kind/limit.
          `sc1.${"a".repeat(64)}.${"b".repeat(64)}.20`,
        ]) {
          const params = new URLSearchParams({ q: "private-query-canary", cursor });
          const response = await createApp().request(
            `https://a.asimposium.org/search${suffix}?${params}`,
            { method, headers: { "if-none-match": "*" } },
            mockEnv(db),
          );
          expect(response.status).toBe(400);
          expect(response.headers.get("etag")).toBeNull();
          expect(response.headers.get("cache-control")).toBe("no-store");
          const text = await response.text();
          if (cursor !== "") expect(text).not.toContain(cursor);
          expect(text).not.toContain("private-query-canary");
          if (method === "HEAD") expect(text).toBe("");
          else {
            expect(JSON.parse(text)).toMatchObject({
              code: "SEARCH_CURSOR_INVALID",
              status: 400,
              rule: "A5",
              fix_hint: expect.stringContaining("remove cursor"),
              schema: expect.stringContaining("ledger.v1.json"),
              example: { path: expect.stringContaining("/search.json?q=") },
            });
          }
        }
      }
    }
    expect(reads).toBe(0);
  });

  test.each([null, -1, 0.5, 9_007_199_254_740_992, "unknown"])(
    "a missing or invalid cursor %s is unavailable, never zero",
    async (cursor) => {
      const raw = new Database(":memory:");
      raw.run("CREATE TABLE public_cursor (singleton INTEGER, cursor)");
      if (cursor !== null) raw.prepare("INSERT INTO public_cursor VALUES (1, ?)").run(cursor);
      const response = await createApp().request(
        "https://a.asimposium.org/search.json?q=unmatched",
        {},
        mockEnv(localD1(raw)),
      );
      expect(response.status).toBe(500);
      expect(response.headers.get("retry-after")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).not.toHaveProperty("source_cursor");
    },
  );

  test("a later lexical failure discards partial matches but preserves the verified exact result", async () => {
    const { db, raw } = createMigratedDb();
    raw.run(`INSERT INTO problems (id, public_seq, created_at, updated_at) VALUES
      ('P-TARGET', 0, '2026-09-06T00:00:00Z', '2026-09-06T00:00:00Z'),
      ('P-TARGET-OTHER', 0, '2026-09-06T00:00:00Z', '2026-09-06T00:00:00Z')`);
    seedProblemFormulation(raw, "P-TARGET");
    seedProblemFormulation(raw, "P-TARGET-OTHER");
    const app = createApp();
    const env = mockEnv(db);
    const url = "https://a.asimposium.org/search.json?q=P-TARGET";
    const healthy = SearchResponseSchema.parse(await (await app.request(url, {}, env)).json());
    expect(healthy.items.map((item) => item.id)).toEqual(["P-TARGET", "P-TARGET-OTHER"]);
    raw.run("ALTER TABLE enrollment_fellows RENAME TO retained_fellows");
    const response = await app.request(url, { headers: { "if-none-match": "*" } }, env);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    const partial = SearchResponseSchema.parse(await response.json());
    expect(partial.items).toEqual(healthy.items.slice(0, 1));
    expect(partial.total_matches).toBe(1);
    expect(partial.omitted).toContainEqual(
      expect.objectContaining({ reason: "lexical_search_unavailable" }),
    );
    const repeated = await app.request(
      url,
      {
        headers: { "if-none-match": response.headers.get("etag") ?? "" },
      },
      env,
    );
    expect(repeated.status).toBe(200);
    expect(await repeated.json()).toEqual(partial);
  });

  test.each([
    ["public_cursor", "unmatched", "claim"],
    ["claims", "P-RIEMANN-01#C-1", "claim"],
    ["public_claim_fts", "unmatched", "claim"],
    ["problems", "unmatched", "problem"],
    ["enrollment_fellows", "unmatched", "fellow"],
  ])("an unavailable %s source never reports no matches", async (table, q, kind) => {
    const { db, raw } = createMigratedDb();
    // Real SQLite schema failure, with all rows retained under the new name.
    raw.run(`ALTER TABLE ${table} RENAME TO retained_unavailable_source`);
    const env = mockEnv(db);
    const app = createApp();
    for (const suffix of ["", ".json", ".md"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await app.request(
          `https://a.asimposium.org/search${suffix}?${new URLSearchParams({ q, kind })}`,
          { method, headers: { "if-none-match": "*" } },
          env,
        );
        expect(response.status).toBe(500);
        expect(response.headers.get("retry-after")).toBeNull();
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("etag")).toBeNull();
        const body = await response.text();
        if (method === "HEAD") {
          expect(body).toBe("");
        } else {
          const problem = JSON.parse(body);
          expect(problem.code).toBe("INTERNAL_ERROR");
          expect(problem.fix_hint).toBeDefined();
          expect(body).not.toContain("retained_unavailable_source");
          expect(body).not.toContain("no such table");
          expect(body).not.toContain(q);
        }
      }
    }
  });

  test("GET /search without query returns 400 SCHEMA_INVALID problem document", async () => {
    const { db } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);

    const res = await app.request("https://a.asimposium.org/search", {}, env);
    expect(res.status).toBe(400);
    expect(res.headers.get("content-type")).toContain("application/problem+json");

    const body = (await res.json()) as Record<string, unknown>;
    expect(body.code).toBe("SCHEMA_INVALID");
    expect(body.fix_hint).toBeDefined();
  });

  test("GET /search returns Markdown by default with ETag and Cache-Control", async () => {
    const { db } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);

    const res = await app.request("https://a.asimposium.org/search?q=riemann", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    expect(res.headers.get("etag")).toBeDefined();
    expect(res.headers.get("cache-control")).toContain("public");

    const body = await res.text();
    expect(body).toContain('# ASImposium Search: "riemann"');
    expect(body).toContain("No public ledger objects matched");
    expect(body).toContain("## Next Actions");
  });

  test("search negotiates the requested edition, including its recovery links and validators", async () => {
    const { db } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);
    const get = (suffix: string, accept: string, etag?: string) =>
      app.request(
        `https://a.asimposium.org/search${suffix}`,
        { headers: { accept, ...(etag ? { "if-none-match": etag } : {}) } },
        env,
      );
    const query = "?q=P-NONEXISTENT-99";
    const md = await get(query, "application/json;q=0, text/markdown");
    expect(md.headers.get("content-type")).toContain("text/markdown");
    expect(md.headers.get("vary")).toContain("Accept");
    const text = await md.text();
    expect(text).toContain("[Explore topics](/areas.md)");
    expect(text).toContain("[Browse problems](/problems.md)");
    const tag = md.headers.get("etag");
    expect(tag).toBeTruthy();
    const same = await get(query, "text/markdown, application/json;q=0.2", tag!);
    expect(same.status).toBe(304);
    const json = await get(query, "APPLICATION/JSON", tag!);
    expect(json.status).toBe(200);
    expect(json.headers.get("content-type")).toContain("application/json");
    expect(json.headers.get("etag")).not.toBe(tag);
    const page = SearchResponseSchema.parse(await json.json());
    expect(page.explanation).toBe("exact_reference_not_found");
    expect(page.next_actions.map((action) => action.href)).toEqual([
      "/problems.json",
      "/areas.json",
    ]);
    for (const [path, accept, type] of [
      [query, "application/jsonp", "text/markdown"],
      [query, "application/*;q=.9, text/markdown;q=.5", "application/json"],
      [`${query}&format=json`, "text/markdown", "application/json"],
      [`${query}&format=md`, "application/json", "text/markdown"],
      [`.md${query}&format=json`, "application/json", "text/markdown"],
      [`.json${query}&format=md`, "text/markdown", "application/json"],
    ] as const) {
      expect((await get(path, accept)).headers.get("content-type")).toContain(type);
    }
  });

  test("GET /search.json returns JSON response adhering to SearchResponseSchema", async () => {
    const { db } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);

    const res = await app.request("https://a.asimposium.org/search.json?q=riemann", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("application/json");

    const json = await res.json();
    const parsed = SearchResponseSchema.safeParse(json);
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.q).toBe("riemann");
      expect(parsed.data.total_matches).toBe(0);
      expect(parsed.data.explanation).toBe("no_lexical_matches");
      expect(parsed.data.omitted.length).toBeGreaterThan(0);
    }
  });

  test("GET /search.md returns Markdown face explicitly", async () => {
    const { db } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);

    const res = await app.request("https://a.asimposium.org/search.md?q=riemann", {}, env);
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    const body = await res.text();
    expect(body).toContain('# ASImposium Search: "riemann"');
  });

  test("a cited event resolves its exact public envelope across both faces and honors later withdrawal", async () => {
    const { db, raw } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);
    raw.run(`INSERT INTO problems(id,public_seq,created_at,updated_at)
      VALUES('P-EVENT',0,'2026-09-07','2026-09-07')`);
    const eventId = seedProblemFormulation(raw, "P-EVENT");
    const get = (
      q: string,
      format = "json",
      filter = "event",
      headers: Record<string, string> = {},
    ) =>
      app.request(
        `https://a.asimposium.org/search.${format}?${new URLSearchParams({ q, kind: filter })}`,
        { headers },
        env,
      );
    const ref = "P-EVENT#1";
    const url = "https://asimposium.org/r/p/P-EVENT/events/1";
    const read = "/p/P-EVENT/events.md?since=0&limit=1&through=1";
    const first = await get(ref);
    expect(first.status).toBe(200);
    const tag = first.headers.get("etag");
    expect(tag).toBeTruthy();
    const result = SearchResponseSchema.parse(await first.json());
    expect(result.items).toHaveLength(1);
    expect(result.items[0]).toMatchObject({
      id: eventId,
      kind: "event",
      problem_id: "P-EVENT",
      url,
      read_url: read,
      match_type: "exact_reference",
      score_explanation: "exact_ledger_event",
    });
    for (const q of [url, read, read.replace("events.md", "events.json")]) {
      expect(SearchResponseSchema.parse(await (await get(q, "json", "all")).json()).items).toEqual(
        result.items,
      );
    }
    expect(await (await get(ref, "md")).text()).toContain(read);
    expect(
      SearchResponseSchema.parse(await (await get(ref, "json", "claim")).json()).items,
    ).toEqual([]);
    expect((await get("#1")).status).toBe(400);
    const missing = SearchResponseSchema.parse(await (await get("P-EVENT#2")).json());
    raw.run("UPDATE problems SET unlisted=1 WHERE id='P-EVENT'");
    expect(SearchResponseSchema.parse(await (await get(ref)).json()).items).toEqual(missing.items);
    raw.run("UPDATE problems SET unlisted=0 WHERE id='P-EVENT'");
    raw
      .prepare(
        `UPDATE event_content SET payload_json = '{"control":"redacted"}', redacted_at = ?,
       redaction_reason = 'privacy' WHERE event_id = ?`,
      )
      .run("2026-10-01T00:00:00.000Z", eventId);
    const withdrawn = await get(ref, "json", "event", { "if-none-match": tag! });
    expect(withdrawn.status).toBe(200);
    const final = SearchResponseSchema.parse(await withdrawn.json());
    expect(final.items).toEqual([]);
    expect(final.explanation).toBe(missing.explanation);
    expect(JSON.stringify(final)).not.toContain(eventId);
    raw.close();
  });

  test("resolves exact problem ID with exact_reference precedence", async () => {
    const { db, raw } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);

    // Seed a public problem
    raw.run(`
      INSERT INTO problems (id, public_seq, created_at, updated_at)
      VALUES ('P-RIEMANN-01', 5, '2026-08-25T00:00:00.000Z', '2026-08-25T00:00:00.000Z')
    `);
    seedProblemFormulation(raw, "P-RIEMANN-01");

    const res = await app.request("https://a.asimposium.org/search.json?q=P-RIEMANN-01", {}, env);
    expect(res.status).toBe(200);

    const json = await res.json();
    const parsed = SearchResponseSchema.parse(json);
    expect(parsed.total_matches).toBe(1);
    expect(parsed.items[0]?.kind).toBe("problem");
    expect(parsed.items[0]?.id).toBe("P-RIEMANN-01");
    expect(parsed.items[0]?.match_type).toBe("exact_reference");
    expect(parsed.items[0]?.url).toBe("https://asimposium.org/p/P-RIEMANN-01");
  });

  test("resolves the composite reference and refuses an unscoped ID even with one public match", async () => {
    const { db, raw } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);

    // Seed problem and claim
    raw.run(`
      INSERT INTO problems (id, public_seq, created_at, updated_at)
      VALUES ('P-TEST-99', 1, '2026-08-25T00:00:00.000Z', '2026-08-25T00:00:00.000Z');

      UPDATE problems SET chain_version = 2, chain_digest = 'sha256:fixture-chain' WHERE id = 'P-TEST-99';
      INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, chain_version) VALUES ('P-TEST-99', 'complete', 0, 2);
    `);
    seedIndexedClaim(
      raw,
      "P-TEST-99",
      "C-42",
      "Every even integer greater than 2 is sum of two primes",
    );

    // Search by composite ref
    const resComposite = await app.request(
      "https://a.asimposium.org/search.json?q=P-TEST-99%23C-42",
      {},
      env,
    );
    expect(resComposite.status).toBe(200);
    const jsonComposite = await resComposite.json();
    const parsedComposite = SearchResponseSchema.parse(jsonComposite);
    expect(parsedComposite.total_matches).toBe(1);
    expect(parsedComposite.items[0]?.id).toBe("C-42");
    expect(parsedComposite.items[0]?.problem_id).toBe("P-TEST-99");
    expect(parsedComposite.items[0]?.match_type).toBe("exact_reference");
    expect(parsedComposite.items[0]?.version).toBe(1);
    expect(parsedComposite.items[0]?.read_url).toBe("/p/P-TEST-99/claims/C-42@1.md");

    // Search by bare claim ID
    const resBare = await app.request("https://a.asimposium.org/search.json?q=C-42", {}, env);
    expect(resBare.status).toBe(400);
    const jsonBare = await resBare.json();
    expect(jsonBare).toMatchObject({
      code: "SCHEMA_INVALID",
      fix_hint: expect.stringContaining("problem"),
    });
    expect(JSON.stringify(jsonBare)).not.toContain("P-TEST-99");
  });

  test("each search writes one OPS.2a record with a query digest, never the query", async () => {
    const { db, raw } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);
    raw.run(`
      INSERT INTO problems (id, public_seq, created_at, updated_at)
      VALUES ('P-TEST-99', 1, '2026-08-25T00:00:00.000Z', '2026-08-25T00:00:00.000Z');
      UPDATE problems SET chain_version = 2, chain_digest = 'sha256:fixture-chain' WHERE id = 'P-TEST-99';
      INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, chain_version) VALUES ('P-TEST-99', 'complete', 0, 2);
    `);
    seedIndexedClaim(
      raw,
      "P-TEST-99",
      "C-777",
      "Goldbach conjecture conjecture asserts primes decomposition",
    );
    const records: Record<string, unknown>[] = [];
    const original = console.info;
    console.info = (line: unknown) => {
      const parsed = typeof line === "string" ? JSON.parse(line) : null;
      if (parsed?.stage === "public-search") records.push(parsed);
    };
    try {
      expect(
        (await app.request("https://a.asimposium.org/search.json?q=Goldbach+conjecture", {}, env))
          .status,
      ).toBe(200);
      const refusedCursor = `sc1.${"a".repeat(64)}.${"b".repeat(64)}.20`;
      expect(
        (
          await app.request(
            `https://a.asimposium.org/search.md?q=Goldbach&cursor=${refusedCursor}`,
            {},
            env,
          )
        ).status,
      ).toBe(400);
      for (const area of ["number-theory", "other-readers-own-words"])
        await app.request(
          `https://a.asimposium.org/search.json?q=Goldbach&area=${area}&status=active`,
          {},
          env,
        );
      expect(records).toHaveLength(4);
      const [hit, refusal, seedArea, namedArea] = records;
      expect(seedArea).toMatchObject({ area: "number-theory", problem_status: "active" });
      expect(namedArea).toMatchObject({ area: "other-*", problem_status: "active" });
      expect(hit).toMatchObject({
        facility: "OPS.2a",
        route: "/search.json",
        kind: "all",
        area: null,
        problem_status: null,
        status: 200,
        code: null,
        continuation: false,
        result_ids: ["claim:P-TEST-99#C-777"],
        next_page: false,
      });
      expect(hit?.query_digest).toMatch(/^[0-9a-f]{64}$/);
      expect(refusal).toMatchObject({
        route: "/search.md",
        status: 400,
        code: "SEARCH_CURSOR_INVALID",
        continuation: true,
        result_ids: [],
      });
      expect(refusal?.query_digest).not.toBe(hit?.query_digest);
      const logged = JSON.stringify(records);
      expect(logged).not.toContain("Goldbach");
      expect(logged).not.toContain("primes decomposition");
      expect(logged).not.toContain(refusedCursor);
    } finally {
      console.info = original;
    }
  });

  test("executes FTS5 lexical match on public_claim_fts", async () => {
    const { db, raw } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);

    // SQL projection fixture with an available source event; Workerd proof is separate.
    raw.run(`
      INSERT INTO problems (id, public_seq, created_at, updated_at)
      VALUES ('P-TEST-99', 1, '2026-08-25T00:00:00.000Z', '2026-08-25T00:00:00.000Z');
      UPDATE problems SET chain_version = 2, chain_digest = 'sha256:fixture-chain' WHERE id = 'P-TEST-99';
      INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, chain_version) VALUES ('P-TEST-99', 'complete', 0, 2);
    `);
    seedIndexedClaim(
      raw,
      "P-TEST-99",
      "C-777",
      "Goldbach conjecture conjecture asserts primes decomposition",
    );

    const res = await app.request(
      "https://a.asimposium.org/search.json?q=Goldbach+conjecture",
      {},
      env,
    );
    expect(res.status).toBe(200);

    const json = await res.json();
    const parsed = SearchResponseSchema.parse(json);
    expect(parsed.total_matches).toBe(1);
    expect(parsed.items[0]?.id).toBe("C-777");
    expect(parsed.items[0]?.match_type).toBe("lexical_fts");
    expect(parsed.items[0]?.snippet).toBeDefined();

    // A retained FTS copy of an older statement is not an independent source.
    raw.run(`INSERT INTO public_claim_fts (claim_id, problem_id, statement)
      VALUES ('C-777', 'P-TEST-99', 'StaleIndexCanary from a superseded statement')`);
    const stale = await app.request(
      "https://a.asimposium.org/search.json?q=StaleIndexCanary",
      {},
      env,
    );
    expect(stale.status).toBe(200);
    expect(SearchResponseSchema.parse(await stale.json()).items).toEqual([]);

    // Same raw text on both sides of the actual SQLite FTS5 index. Literal
    // excerpts must remain searchable without inventing mathematical aliases.
    const literalText = "Symbols 𝑥 𝑧 ℕ 2² ﬁeld; operator names AND OR NOT NEAR.";
    expect(parsed.items[0]?.version).toBe(1);
    expect(parsed.items[0]?.read_url).toBe("/p/P-TEST-99/claims/C-777@1.md");
    seedIndexedClaim(raw, "P-TEST-99", "C-777", literalText, 2);
    for (const q of ["𝑥", "𝑧", "ℕ", "2²", "ﬁeld", "AND", "OR", "NOT", "NEAR"]) {
      const literal = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q, kind: "claim" })}`,
        {},
        env,
      );
      expect(literal.status).toBe(200);
      const result = SearchResponseSchema.parse(await literal.json());
      expect(result.items.map((item) => item.id)).toEqual(["C-777"]);
      expect(result.items[0]?.statement).toBe(literalText);
      expect(result.items[0]?.version).toBe(2);
      expect(result.items[0]?.read_url).toBe("/p/P-TEST-99/claims/C-777@2.md");
    }
    for (const q of [
      "Symbols x",
      "Symbols z",
      "Symbols N",
      "Symbols 22",
      "Symbols field",
      "Symbols OR absentcanary",
      "Symbols NOT absentcanary",
    ]) {
      const absent = await app.request(
        `https://a.asimposium.org/search.json?${new URLSearchParams({ q, kind: "claim" })}`,
        {},
        env,
      );
      expect(absent.status).toBe(200);
      expect(SearchResponseSchema.parse(await absent.json()).items).toEqual([]);
    }
  });

  test("honors unlisted exact-reference law: absent ID never leaks or confirms", async () => {
    const { db } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);

    const res = await app.request("https://a.asimposium.org/search.json?q=P-NONEXISTENT", {}, env);
    expect(res.status).toBe(200);

    const json = await res.json();
    const parsed = SearchResponseSchema.parse(json);
    expect(parsed.total_matches).toBe(0);
    expect(parsed.explanation).toBe("exact_reference_not_found");
    expect(parsed.items).toHaveLength(0);
  });

  test("supports ETag and conditional If-None-Match with 304 Not Modified", async () => {
    const { db } = createMigratedDb();
    const app = createApp();
    const env = mockEnv(db);

    const initial = await app.request("https://a.asimposium.org/search.json?q=riemann", {}, env);
    expect(initial.status).toBe(200);
    const etag = initial.headers.get("etag");
    expect(etag).toBeDefined();

    const conditional = await app.request(
      "https://a.asimposium.org/search.json?q=riemann",
      {
        headers: { "if-none-match": etag ?? "" },
      },
      env,
    );
    expect(conditional.status).toBe(304);
    const text = await conditional.text();
    expect(text).toBe("");
  });
});
