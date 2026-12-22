import { describe, expect, test } from "bun:test";
import { createApp } from "../../src/app.ts";
import { generateWellKnownDocument } from "../../src/discovery/discovery.ts";
import type { Env } from "../../src/env.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";
import { PROBLEM as STMT_PROBLEM, statementsFixture } from "../support/statements-fixture.ts";

describe("G-10: merged-problem 308 redirects, toon in well-known, events?format=md, /p/:id.{bib,csl.json}", () => {
  test("well-known derives formats from PUBLIC_RESOURCE_REGISTRY and includes toon", () => {
    const doc = JSON.parse(generateWellKnownDocument()) as { formats: string[] };
    expect(doc.formats).toEqual(["md", "json", "ndjson", "toon"]);
  });

  test("merged problems return 308 to canonical ID (preserving suffix/query), respect ?redirect=false, guard cycles, and hide before redirecting", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const app = createApp();
      const env = {
        DB: db,
        STOA_ORIGIN: "https://a.asimposium.org",
        AGORA_ORIGIN: "https://asimposium.org",
      } as unknown as Env;

      const now = "2026-12-17T00:00:00.000Z";
      sqlite.run(
        `INSERT INTO problems (id, title, status, created_at, updated_at, public_seq)
         VALUES ('P-CANON', 'Canonical problem', 'active', ?, ?, 0)`,
        [now, now],
      );
      sqlite.run(
        `INSERT INTO problems (id, title, status, canonical_problem_id, created_at, updated_at, public_seq)
         VALUES ('P-MID', 'Middle merged problem', 'retired', 'P-CANON', ?, ?, 0)`,
        [now, now],
      );
      sqlite.run(
        `INSERT INTO problems (id, title, status, canonical_problem_id, created_at, updated_at, public_seq)
         VALUES ('P-OLD', 'Old merged problem', 'retired', 'P-MID', ?, ?, 0)`,
        [now, now],
      );
      // Cycle pair
      sqlite.run(
        `INSERT INTO problems (id, title, status, created_at, updated_at, public_seq)
         VALUES ('P-CYC-A', 'Cycle A', 'active', ?, ?, 0), ('P-CYC-B', 'Cycle B', 'active', ?, ?, 0)`,
        [now, now, now, now],
      );
      sqlite.run(
        `UPDATE problems SET status = 'retired', canonical_problem_id = 'P-CYC-B' WHERE id = 'P-CYC-A'`,
      );
      sqlite.run(
        `UPDATE problems SET status = 'retired', canonical_problem_id = 'P-CYC-A' WHERE id = 'P-CYC-B'`,
      );

      // 1. Unmerged returns 200
      const canonRes = await app.fetch(new Request("https://a.asimposium.org/p/P-CANON.json"), env);
      expect(canonRes.status).toBe(200);

      // 2. Multi-hop merged P-OLD -> P-MID -> P-CANON collapses to single 308 preserving suffix + query
      const oldJson = await app.fetch(
        new Request("https://a.asimposium.org/p/P-OLD.json?foo=bar"),
        env,
      );
      expect(oldJson.status).toBe(308);
      expect(oldJson.headers.get("location")).toBe("/p/P-CANON.json?foo=bar");
      expect(oldJson.headers.get("cache-control")).toBe("private, no-store");

      // 3. Bare /p/P-OLD collapses to single 308 /p/P-CANON.md
      const oldBare = await app.fetch(new Request("https://a.asimposium.org/p/P-OLD"), env);
      expect(oldBare.status).toBe(308);
      expect(oldBare.headers.get("location")).toBe("/p/P-CANON.md");

      // 4. HEAD parity
      const oldHead = await app.fetch(
        new Request("https://a.asimposium.org/p/P-OLD.md", { method: "HEAD" }),
        env,
      );
      expect(oldHead.status).toBe(308);
      expect(oldHead.headers.get("location")).toBe("/p/P-CANON.md");

      // 5. An address below the merged problem keeps the merged problem's record
      const oldClaims = await app.fetch(
        new Request("https://a.asimposium.org/p/P-OLD/claims.json"),
        env,
      );
      expect(oldClaims.status).toBe(200);
      expect(oldClaims.headers.get("location")).toBeNull();
      expect(await oldClaims.text()).toContain("P-OLD");

      // 6. ?redirect=false serves merged problem directly (200)
      const noRedir = await app.fetch(
        new Request("https://a.asimposium.org/p/P-OLD.json?redirect=false"),
        env,
      );
      expect(noRedir.status).toBe(200);

      // 7. SHOULD-FAIL CONTROL: cycle guard does NOT emit a redirect loop
      const cycRes = await app.fetch(new Request("https://a.asimposium.org/p/P-CYC-A.json"), env);
      expect(cycRes.status).toBe(200);
      expect(cycRes.headers.get("location")).toBeNull();

      // 8. SHOULD-FAIL CONTROL: hidden merged problem NEVER leaks Location
      sqlite.run(
        `INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref, visibility, source, reason_category, actor, reason, version, created_at)
         VALUES ('CC-MERGE', 'P-OLD', 'problem', 'problem', 'hidden', 'operator', 'moderation-review', 'op_1', 'hidden', 1, ?)`,
        [now],
      );
      const hiddenMerged = await app.fetch(
        new Request("https://a.asimposium.org/p/P-OLD.json"),
        env,
      );
      expect(hiddenMerged.status).not.toBe(308);
      expect(hiddenMerged.headers.get("location")).toBeNull();
      const hiddenBare = await app.fetch(new Request("https://a.asimposium.org/p/P-OLD"), env);
      expect(hiddenBare.status).toBe(403);
      expect(hiddenBare.headers.get("location")).toBeNull();

      // 9. /p/:id/events?format=md reconciles with /p/:id/events.md
      const evMd = await app.fetch(
        new Request("https://a.asimposium.org/p/P-CANON/events?format=md"),
        env,
      );
      expect(evMd.status).toBe(200);
      expect(evMd.headers.get("content-type")).toContain("text/markdown");

      // 10. /p/:id.bib and /p/:id.csl.json return 404 when no published statement exists,
      // and never accidentally route .csl.json into serveProblemDigest (.json).
      const missingBib = await app.fetch(
        new Request("https://a.asimposium.org/p/P-CANON.bib"),
        env,
      );
      expect(missingBib.status).toBe(404);
      const missingCsl = await app.fetch(
        new Request("https://a.asimposium.org/p/P-CANON.csl.json"),
        env,
      );
      expect(missingCsl.status).toBe(404);
    } finally {
      sqlite.close();
    }
  });

  test("problem-level .bib and .csl.json serve published statement citations and refuse hidden problems", async () => {
    const f = await statementsFixture();
    try {
      const bibRes = await f.read(`/p/${STMT_PROBLEM}.bib`);
      expect(bibRes.status).toBe(200);
      expect(bibRes.headers.get("content-type")).toContain("application/x-bibtex");
      const bibText = await bibRes.text();
      expect(bibText).toContain(`@misc{asimposium_statement_`);
      expect(bibText).toContain(STMT_PROBLEM);

      const cslRes = await f.read(`/p/${STMT_PROBLEM}.csl.json`);
      expect(cslRes.status).toBe(200);
      expect(cslRes.headers.get("content-type")).toContain(
        "application/vnd.citationstyles.csl+json",
      );
      const csl = (await cslRes.json()) as { id?: string; type?: string; note?: string };
      expect(csl.type).toBe("webpage");
      expect(csl.note).toContain(STMT_PROBLEM);

      // Hide the problem: both .bib and .csl.json must withhold content.
      f.sql.run(
        `INSERT INTO content_controls(control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
         VALUES('CC-bib-hide',?,'problem','problem','hidden','operator','privacy','op','hidden',1,'2026-12-17T00:00:00Z')`,
        [STMT_PROBLEM],
      );
      expect((await f.read(`/p/${STMT_PROBLEM}.bib`)).status).toBeGreaterThanOrEqual(403);
      expect((await f.read(`/p/${STMT_PROBLEM}.csl.json`)).status).toBeGreaterThanOrEqual(403);
    } finally {
      f.sql.close();
    }
  });
});
