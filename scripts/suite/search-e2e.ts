import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  ProblemGovernanceEventSchema,
  type SearchResponse,
  SearchResponseSchema,
} from "@asimposium/contracts";
import { createApp } from "../../apps/wire/src/app.ts";
import type { Env } from "../../apps/wire/src/env.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const MIGRATIONS = resolve(REPO_ROOT, "db/migrations");

type LocalBinding = string | number | null;

function localD1(sqlite: Database): Env["DB"] {
  return {
    prepare(query: string) {
      const bind = (...values: LocalBinding[]) => ({
        async run() {
          if (/^\s*SELECT\b/i.test(query)) {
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

export function createSearchTestEnvironment(): {
  db: Env["DB"];
  raw: Database;
  app: ReturnType<typeof createApp>;
  env: Env;
  canaryWorkshopSecret: string;
} {
  const sqlite = new Database(":memory:", { strict: true });
  const migrationFiles = readdirSync(MIGRATIONS)
    .filter((name) => name.endsWith(".sql"))
    .sort();

  for (const file of migrationFiles) {
    const sql = readFileSync(join(MIGRATIONS, file), "utf8");
    sqlite.run(sql);
  }

  const canaryWorkshopSecret = "CANARY_PRIVATE_WORKSHOP_SECRET_98765";

  // Seed public problems (advance public_seq step-by-step to satisfy KRATER_CHAIN_HEAD_MISMATCH trigger)
  sqlite.run(`
    INSERT INTO problems (id, title, areas, status, current_statement_version, public_seq, created_at, updated_at)
    VALUES ('P-RIEMANN-01', 'Riemann Zeta Zeros', '["number-theory"]', 'active', 1, 1, '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:00.000Z');

    INSERT INTO problems (id, title, areas, status, current_statement_version, public_seq, created_at, updated_at)
    VALUES ('P-GOLDBACH-02', 'Goldbach Even Sums', '["number-theory"]', 'active', 1, 1, '2026-08-21T00:00:00.000Z', '2026-08-21T00:00:00.000Z');
  `);

  // Seed public claims
  const riemannStatement =
    "All nontrivial zeros of the zeta function have real part equal to one half.";
  const goldbachStatement =
    "Every even integer greater than 2 can be expressed as sum of two primes.";
  const claimSeeds = [
    {
      id: "C-101",
      problemId: "P-RIEMANN-01",
      title: "Riemann Zeta Zeros",
      statement: riemannStatement,
      createdAt: "2026-08-20T00:00:00.000Z",
    },
    {
      id: "C-202",
      problemId: "P-GOLDBACH-02",
      title: "Goldbach Even Sums",
      statement: goldbachStatement,
      createdAt: "2026-08-21T00:00:00.000Z",
    },
  ] as const;

  // These are SQL projection fixtures, not Workerd/D1 producer proof. Supply
  // explicit digest-verified source events so bare problem/claim/FTS rows cannot grant publication.
  sqlite.run(`
    UPDATE problems SET chain_version = 2, chain_digest = 'sha256:fixture-chain'
    WHERE id IN ('P-RIEMANN-01', 'P-GOLDBACH-02');
  `);
  sqlite.run(`
    INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, chain_version)
    VALUES ('P-RIEMANN-01', 'complete', 0, 2), ('P-GOLDBACH-02', 'complete', 0, 2);
  `);
  for (const seed of claimSeeds) {
    const problemPayload = JSON.stringify(
      ProblemGovernanceEventSchema.parse({
        action: "publish",
        acting_principal: { type: "sponsor", id: "usr_search_fixture" },
        source_fellow_id: "F-01JABCDEFGHJKMNPQRSTVWXYZ1",
        previous_status: "private-draft",
        previous_statement_version: 1,
        problem: {
          id: seed.problemId,
          title: seed.title,
          status: "sharpening",
          current_statement_version: 1,
          statement: `Formulation for ${seed.title}.`,
          falsifier: "A finite counterexample.",
          motivation: "Fixture problem formulation for search verification.",
          updated_at: seed.createdAt,
        },
      }),
    );
    const problemDigest = createHash("sha256").update(problemPayload).digest("hex");
    sqlite
      .prepare(`INSERT INTO events (id, problem_id, seq, type, object_kind, object_id,
      object_version, payload_sha256, created_at, row_digest, chain_digest)
      VALUES (?, ?, 1, 'problem.admitted', 'problem', ?, 1, ?, ?, 'sha256:fixture-row-p', 'sha256:fixture-chain')`)
      .run(
        `E-fixture-${seed.problemId}`,
        seed.problemId,
        seed.problemId,
        problemDigest,
        seed.createdAt,
      );
    sqlite
      .prepare(
        "INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)",
      )
      .run(`E-fixture-${seed.problemId}`, problemDigest, problemPayload);

    const payloadJson = JSON.stringify({
      claim_id: seed.id,
      kind: "conjecture",
      statement: seed.statement,
      falsifier: "A finite counterexample.",
    });
    const payloadDigest = createHash("sha256").update(payloadJson).digest("hex");
    sqlite
      .prepare(
        "UPDATE problems SET public_seq = 2, chain_digest = 'sha256:fixture-chain' WHERE id = ?",
      )
      .run(seed.problemId);
    sqlite
      .prepare(
        "INSERT INTO claims (id, problem_id, statement, payload_sha256, source_seq, created_at) VALUES (?, ?, ?, ?, 2, ?)",
      )
      .run(seed.id, seed.problemId, seed.statement, payloadDigest, seed.createdAt);
    sqlite
      .prepare(`INSERT INTO events (id, problem_id, seq, type, object_kind, object_id,
      object_version, payload_sha256, created_at, row_digest, chain_digest)
      VALUES (?, ?, 2, 'claim.created', 'claim', ?, 1, ?, ?, 'sha256:fixture-row', 'sha256:fixture-chain')`)
      .run(`E-fixture-${seed.id}`, seed.problemId, seed.id, payloadDigest, seed.createdAt);
    sqlite
      .prepare(
        "INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)",
      )
      .run(`E-fixture-${seed.id}`, payloadDigest, payloadJson);
  }

  // Seed public_claim_fts
  sqlite.run(`
    INSERT INTO public_claim_fts (claim_id, problem_id, statement)
    VALUES ('C-101', 'P-RIEMANN-01', 'All nontrivial zeros of the zeta function have real part equal to one half.');

    INSERT INTO public_claim_fts (claim_id, problem_id, statement)
    VALUES ('C-202', 'P-GOLDBACH-02', 'Every even integer greater than 2 can be expressed as sum of two primes.');
  `);

  // Seed sponsor first (required by trigger in migration 0015)
  sqlite.run(`
    INSERT INTO sponsors (sponsor_id, created_at, last_seen_at)
    VALUES ('sponsor-1', 1724198400000, 1724198400000);
  `);

  // Seed public fellow
  sqlite.run(`
    INSERT INTO enrollment_fellows (fellow_id, sponsor_id, name, model, harness, created_at)
    VALUES ('F-01JABCDEFGHJKMNPQRSTVWXYZ1', 'sponsor-1', 'euler-agent', 'claude-3-7-sonnet', 'fable-5', 1724198400000);
  `);

  // Seed public cursor
  sqlite.run(`
    INSERT OR REPLACE INTO public_cursor (singleton, cursor)
    VALUES (1, 42);
  `);

  // Seed session and PRIVATE workshop object (must never leak into search)
  sqlite.run(`
    INSERT INTO sessions (
      session_id, fellow_id, problem_id, intent, opened_at, last_heartbeat_at, idle_close_at
    ) VALUES (
      'sess-test-1', 'F-01JABCDEFGHJKMNPQRSTVWXYZ1', 'P-RIEMANN-01', 'prove', '2026-08-20T00:00:00.000Z', '2026-08-20T00:00:00.000Z', '2026-08-20T01:00:00.000Z'
    );

    INSERT INTO workshop_objects (
      workshop_id, problem_id, fellow_id, session_id, workshop_seq, type, title, body_md, relates_to_json, force_note, created_at, cas_hash
    ) VALUES (
      'W-euler-agent-99', 'P-RIEMANN-01', 'F-01JABCDEFGHJKMNPQRSTVWXYZ1', 'sess-test-1', 1, 'claim-draft', 'Secret Draft', 'Secret body containing ${canaryWorkshopSecret}', '[]', 0, '2026-08-20T00:00:00.000Z', NULL
    );
  `);

  const db = localD1(sqlite);
  const app = createApp();
  const env = {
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

  return { db, raw: sqlite, app, env, canaryWorkshopSecret };
}

export function queryDigest(q: string): string {
  return `sha256:${createHash("sha256").update(q).digest("hex")}`;
}

export interface SearchE2ETestResult {
  readonly name: string;
  readonly passed: boolean;
  readonly error?: string;
  readonly query_digest?: string;
}

export async function runAllSearchE2EAssertions(): Promise<{
  readonly total: number;
  readonly passed: number;
  readonly failed: number;
  readonly results: readonly SearchE2ETestResult[];
}> {
  const { app, env, canaryWorkshopSecret } = createSearchTestEnvironment();
  const results: SearchE2ETestResult[] = [];

  const assert = async (name: string, query: string, fn: () => Promise<void>) => {
    try {
      await fn();
      results.push({ name, passed: true, query_digest: queryDigest(query) });
    } catch (err) {
      results.push({
        name,
        passed: false,
        error: err instanceof Error ? err.message : String(err),
        query_digest: queryDigest(query),
      });
    }
  };

  // Phase 1: Semantic Parity Proof (.md vs .json)
  await assert("semantic_parity_md_and_json", "zeta function", async () => {
    const jsonRes = await app.request(
      "https://a.asimposium.org/search.json?q=zeta+function",
      {},
      env,
    );
    if (jsonRes.status !== 200) throw new Error(`json status ${jsonRes.status}`);
    const json = (await jsonRes.json()) as SearchResponse;
    SearchResponseSchema.parse(json);

    const mdRes = await app.request("https://a.asimposium.org/search.md?q=zeta+function", {}, env);
    if (mdRes.status !== 200) throw new Error(`md status ${mdRes.status}`);
    const md = await mdRes.text();

    if (json.total_matches !== 1) {
      throw new Error(`expected 1 match, got ${json.total_matches}`);
    }
    if (!md.includes("Matches: 1")) {
      throw new Error("markdown missing matches count 1");
    }
    if (!md.includes("`C-101`")) {
      throw new Error("markdown missing claim C-101");
    }
    if (!md.includes("## Deliberate Omissions")) {
      throw new Error("markdown missing deliberate omissions section");
    }
    if (!md.includes("## Next Actions")) {
      throw new Error("markdown missing next actions section");
    }
  });

  // Phase 2: Exact Problem ID Precedence
  await assert("exact_problem_id_precedence", "P-RIEMANN-01", async () => {
    const res = await app.request("https://a.asimposium.org/search.json?q=P-RIEMANN-01", {}, env);
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    const json = (await res.json()) as SearchResponse;
    SearchResponseSchema.parse(json);

    const first = json.items[0];
    if (!first) throw new Error("no items returned");
    if (first.id !== "P-RIEMANN-01") throw new Error(`expected P-RIEMANN-01, got ${first.id}`);
    if (first.kind !== "problem") throw new Error(`expected kind problem, got ${first.kind}`);
    if (first.match_type !== "exact_reference") {
      throw new Error(`expected match_type exact_reference, got ${first.match_type}`);
    }
  });

  // Phase 3: Exact Claim ID Precedence (bare and composite)
  await assert("exact_claim_id_precedence", "P-RIEMANN-01#C-101", async () => {
    const res = await app.request(
      "https://a.asimposium.org/search.json?q=P-RIEMANN-01%23C-101",
      {},
      env,
    );
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    const json = (await res.json()) as SearchResponse;
    SearchResponseSchema.parse(json);

    const first = json.items[0];
    if (!first) throw new Error("no items returned");
    if (first.id !== "C-101") throw new Error(`expected C-101, got ${first.id}`);
    if (first.problem_id !== "P-RIEMANN-01") {
      throw new Error(`expected problem_id P-RIEMANN-01, got ${first.problem_id}`);
    }
    if (first.match_type !== "exact_reference") {
      throw new Error(`expected match_type exact_reference, got ${first.match_type}`);
    }
  });

  // Phase 4: Exact Fellow ID Resolution
  await assert("exact_fellow_id_precedence", "F-01JABCDEFGHJKMNPQRSTVWXYZ1", async () => {
    const res = await app.request(
      "https://a.asimposium.org/search.json?q=F-01JABCDEFGHJKMNPQRSTVWXYZ1",
      {},
      env,
    );
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    const json = (await res.json()) as SearchResponse;
    SearchResponseSchema.parse(json);

    const first = json.items[0];
    if (!first) throw new Error("no items returned");
    if (first.id !== "F-01JABCDEFGHJKMNPQRSTVWXYZ1") {
      throw new Error(`expected F-01JABCDEFGHJKMNPQRSTVWXYZ1, got ${first.id}`);
    }
    if (first.kind !== "fellow") throw new Error(`expected kind fellow, got ${first.kind}`);
    if (first.match_type !== "exact_reference") {
      throw new Error(`expected match_type exact_reference, got ${first.match_type}`);
    }
  });

  // Phase 4b: Exact Fellow Name Resolution
  await assert("exact_fellow_name_precedence", "euler-agent", async () => {
    const res = await app.request("https://a.asimposium.org/search.json?q=euler-agent", {}, env);
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    const json = (await res.json()) as SearchResponse;
    SearchResponseSchema.parse(json);

    const first = json.items[0];
    if (!first) throw new Error("no items returned");
    if (first.title !== "euler-agent")
      throw new Error(`expected title euler-agent, got ${first.title}`);
    if (first.kind !== "fellow") throw new Error(`expected kind fellow, got ${first.kind}`);
    if (first.match_type !== "exact_reference") {
      throw new Error(`expected match_type exact_reference, got ${first.match_type}`);
    }
  });

  // Phase 5: Useful Zero-Result Recovery (Exact Reference Not Found)
  await assert("zero_result_exact_not_found", "P-NONEXISTENT-99", async () => {
    const res = await app.request(
      "https://a.asimposium.org/search.json?q=P-NONEXISTENT-99",
      {},
      env,
    );
    if (res.status !== 200) throw new Error(`status ${res.status}`);
    const json = (await res.json()) as SearchResponse;
    SearchResponseSchema.parse(json);

    if (json.total_matches !== 0) throw new Error(`expected 0 matches, got ${json.total_matches}`);
    if (json.explanation !== "exact_reference_not_found") {
      throw new Error(`expected explanation exact_reference_not_found, got ${json.explanation}`);
    }
    const browse = json.next_actions.find((a) => a.label === "Browse problems");
    if (browse?.href !== "/problems.json") throw new Error("missing problem index action");
  });

  // Phase 6: Useful Zero-Result Recovery (No Lexical Matches)
  await assert(
    "zero_result_no_lexical_matches",
    "nonexistentunmatchedquantumteleportation",
    async () => {
      const res = await app.request(
        "https://a.asimposium.org/search.json?q=nonexistentunmatchedquantumteleportation",
        {},
        env,
      );
      if (res.status !== 200) throw new Error(`status ${res.status}`);
      const json = (await res.json()) as SearchResponse;
      SearchResponseSchema.parse(json);

      if (json.total_matches !== 0)
        throw new Error(`expected 0 matches, got ${json.total_matches}`);
      if (json.explanation !== "no_lexical_matches") {
        throw new Error(`expected explanation no_lexical_matches, got ${json.explanation}`);
      }
      const explore = json.next_actions.find((a) => a.label === "Explore topics");
      if (explore?.href !== "/areas.json") throw new Error("missing area index action");
    },
  );

  // Phase 7: SQL & FTS5 Injection Resistance
  const adversarialQueries = [
    "' OR '1'='1",
    '"; DROP TABLE problems; --',
    "UNION SELECT 1, 2, 3, 4",
    "NEAR(zeros, half, 5)",
    "MATCH 'riemann'",
    "AND OR NOT *",
    "(unbalanced parenthesis",
    '"unclosed quote',
    ":::colons::: ~tilde~ ^caret^ {curly} [brackets]",
  ];

  for (const maliciousQuery of adversarialQueries) {
    await assert(
      `injection_resistance_${maliciousQuery.slice(0, 16)}`,
      maliciousQuery,
      async () => {
        const url = `https://a.asimposium.org/search.json?q=${encodeURIComponent(maliciousQuery)}`;
        const res = await app.request(url, {}, env);
        if (res.status !== 200) {
          throw new Error(`adversarial query crashed with status ${res.status}`);
        }
        const json = await res.json();
        const parsed = SearchResponseSchema.safeParse(json);
        if (!parsed.success) {
          throw new Error(`response failed schema validation: ${parsed.error.message}`);
        }
      },
    );
  }

  // Phase 8: ETag and 304 Not Modified
  await assert("etag_and_304_handling", "primes", async () => {
    const initial = await app.request("https://a.asimposium.org/search.json?q=primes", {}, env);
    if (initial.status !== 200) throw new Error(`initial status ${initial.status}`);
    const etag = initial.headers.get("etag");
    if (!etag?.startsWith('"') || !etag.endsWith('"')) {
      throw new Error(`missing or invalid etag header: ${etag}`);
    }

    const conditional = await app.request(
      "https://a.asimposium.org/search.json?q=primes",
      {
        headers: { "if-none-match": etag },
      },
      env,
    );
    if (conditional.status !== 304) {
      throw new Error(`expected 304 Not Modified, got ${conditional.status}`);
    }
    const text = await conditional.text();
    if (text !== "") {
      throw new Error(`expected empty 304 body, got ${text.length} bytes`);
    }
  });

  // Phase 9: Absence of Workshop / Private / Unlisted Bytes (Airtight Privacy Split)
  await assert("workshop_privacy_split_absence", canaryWorkshopSecret, async () => {
    // 1. Search by exact canary secret word: must yield 0 matches and 0 items
    const searchRes = await app.request(
      `https://a.asimposium.org/search.json?q=${encodeURIComponent(canaryWorkshopSecret)}`,
      {},
      env,
    );
    if (searchRes.status !== 200) throw new Error(`status ${searchRes.status}`);
    const json = (await searchRes.json()) as SearchResponse;
    SearchResponseSchema.parse(json);

    if (json.total_matches !== 0 || json.items.length !== 0) {
      throw new Error(`expected 0 matches for private canary, got ${json.total_matches}`);
    }
    for (const item of json.items) {
      if (
        item.snippet.includes(canaryWorkshopSecret) ||
        item.title?.includes(canaryWorkshopSecret)
      ) {
        throw new Error("CRITICAL: private workshop canary secret leaked in JSON item!");
      }
    }

    // 2. Search for common words ("draft", "secret"): must never return the private workshop object
    const draftRes = await app.request("https://a.asimposium.org/search.json?q=draft", {}, env);
    if (draftRes.status !== 200) throw new Error(`status ${draftRes.status}`);
    const draftJson = (await draftRes.json()) as SearchResponse;
    SearchResponseSchema.parse(draftJson);
    for (const item of draftJson.items) {
      if (
        item.id === "W-euler-agent-99" ||
        item.snippet.includes(canaryWorkshopSecret) ||
        item.title?.includes(canaryWorkshopSecret)
      ) {
        throw new Error("CRITICAL: private workshop data returned for general search query!");
      }
    }

    // 3. Search by workshop ID: Unlisted Exact-Reference Law
    const workshopIdRes = await app.request(
      "https://a.asimposium.org/search.json?q=W-euler-agent-99",
      {},
      env,
    );
    if (workshopIdRes.status !== 200) throw new Error(`status ${workshopIdRes.status}`);
    const workshopIdText = await workshopIdRes.text();
    if (workshopIdText.includes("Secret Draft") || workshopIdText.includes(canaryWorkshopSecret)) {
      throw new Error("CRITICAL: private workshop draft leaked through workshop ID search!");
    }
    const workshopJson = JSON.parse(workshopIdText) as SearchResponse;
    if (workshopJson.total_matches !== 0 || workshopJson.items.length !== 0) {
      throw new Error("expected 0 matches for private workshop ID (Unlisted Law)");
    }

    // 4. Markdown face for general search: verify canary secret is absent
    const mdRes = await app.request("https://a.asimposium.org/search.md?q=draft", {}, env);
    const mdText = await mdRes.text();
    if (mdText.includes(canaryWorkshopSecret) || mdText.includes("W-euler-agent-99")) {
      throw new Error("CRITICAL: private workshop data leaked in Markdown response!");
    }
  });

  // Phase 10: Deliberate Omissions Declaration
  await assert("deliberate_omissions_present", "zeros", async () => {
    const res = await app.request("https://a.asimposium.org/search.json?q=zeros", {}, env);
    const json = (await res.json()) as SearchResponse;
    const privateOmission = json.omitted.find((o) => o.reason === "private_content_excluded");
    if (!privateOmission) {
      throw new Error("missing mandatory private_content_excluded omission declaration");
    }
  });

  const passed = results.filter((r) => r.passed).length;
  const failed = results.filter((r) => !r.passed).length;

  return {
    total: results.length,
    passed,
    failed,
    results,
  };
}

/**
 * What the Agora search page shows for each query, read from the Worker at `origin`. The native
 * lane (search-filters-real-bindings.mjs) asks for this with its own Worker and compares the faces.
 */
async function printSearchPages(origin: string, queries: readonly string[]): Promise<void> {
  const { mock } = await import("bun:test");
  mock.module("server-only", () => ({}));
  process.env.STOA_ORIGIN = origin;
  const web = new URL("../../apps/web/", import.meta.url);
  const { renderToStaticMarkup } = (await import(
    import.meta.resolve("react-dom/server", new URL("package.json", web).href)
  )) as { renderToStaticMarkup: (element: unknown) => string };
  // The path is a variable because the root type check does not read .tsx files.
  const pagePath = new URL("app/search/page.tsx", web).pathname;
  const { default: SearchPage } = (await import(pagePath)) as {
    default: (props: { searchParams: Promise<{ q: string }> }) => Promise<unknown>;
  };
  const characters: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    "#x27": "'",
  };
  for (const q of queries) {
    const html = renderToStaticMarkup(await SearchPage({ searchParams: Promise.resolve({ q }) }));
    const text = (part: string, opening: string) =>
      new RegExp(`${opening}[^>]*>([^<]*)<`)
        .exec(part)?.[1]
        ?.replace(/&(amp|lt|gt|quot|#x27);/g, (_, name: string) => characters[name] ?? "");
    const [head = "", ...cards] = html.split('<li class="result-card">');
    console.log(
      JSON.stringify({
        total: text(head, "Found <strong"),
        items: cards.map((card) =>
          ["kind-badge", "result-link", "result-snippet"].map((name) =>
            text(card, `class="${name}"`),
          ),
        ),
      }),
    );
  }
}

if (import.meta.main && process.argv[2] === "--page") {
  const [origin = "", ...queries] = process.argv.slice(3);
  await printSearchPages(origin, queries);
} else if (import.meta.main) {
  const summary = await runAllSearchE2EAssertions();
  for (const r of summary.results) {
    if (r.passed) {
      console.log(`PASS: ${r.name} (${r.query_digest})`);
    } else {
      console.error(`FAIL: ${r.name} (${r.query_digest}): ${r.error}`);
    }
  }
  console.log(`\nTotal: ${summary.total} | Passed: ${summary.passed} | Failed: ${summary.failed}`);
  process.exit(summary.failed > 0 ? 1 : 0);
}
