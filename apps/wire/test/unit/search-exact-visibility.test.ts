import { afterEach, describe, test } from "bun:test";
import assert from "node:assert/strict";
import { executeSearch, LEXICAL_SEARCH_UNAVAILABLE } from "../../src/search/service.ts";
import { SEARCH_CLAIM_KEYS_SQL, SEARCH_PROBLEM_KEYS_SQL } from "../../src/search/window.ts";
import { fixture as sessionFixture } from "../support/session-routes.ts";
import { searchPaginationFixture } from "./search-pagination-fixture.ts";

/** Service-level regressions execute real query, cursor and fallback paths
 * over SQLite. They do not establish HTTP middleware or deployed D1 behavior. */
describe("exact search visibility and outage recovery", () => {
  const fixtures: ReturnType<typeof searchPaginationFixture>[] = [];
  function fixture() {
    const f = searchPaginationFixture();
    fixtures.push(f);
    return f;
  }
  afterEach(() => {
    for (const f of fixtures.splice(0)) f.sqlite.close();
  });
  const request = (q: string) => ({ q, kind: "all" as const, limit: 20 });

  test("a cited statement resolves the original formulation on both faces after revision", async () => {
    const f = fixture();
    const first = f.formulation("P-A17", "The original scientific question.");
    f.formulation("P-A17", "The revised scientific question.", 2);
    const base = "/p/P-A17/statements/1";
    const cut = `?through=${first.seq}`;
    for (const q of [
      base + ".json" + cut,
      base + ".md" + cut,
      "https://asimposium.org" + base + cut,
    ]) {
      const response = await executeSearch(f.db, request(q));
      assert.equal(response.total_matches, 1);
      const result = response.items[0];
      assert.equal(result?.statement, "The original scientific question.");
      assert.equal(result?.url, "https://asimposium.org" + base + cut);
      assert.equal(result?.read_url, base + ".md" + cut);
      assert.equal(result?.version, 1);
    }
    assert.equal(
      (await executeSearch(f.db, request("P-A17#S@2"))).items[0]?.statement,
      "The revised scientific question.",
    );
    for (const q of [base + "?through=0", base + "?through=1001", "P-A17#S@3"]) {
      assert.equal((await executeSearch(f.db, request(q))).total_matches, 0);
    }
    assert.equal(
      (await executeSearch(f.db, { ...request(base), status: "retired" })).total_matches,
      0,
    );
    f.sqlite
      .query("UPDATE event_content SET redacted_at='withdrawn' WHERE event_id=?")
      .run(first.eventId);
    assert.equal((await executeSearch(f.db, request(base))).total_matches, 0);
    f.sqlite.exec("UPDATE problems SET unlisted=1");
    assert.equal((await executeSearch(f.db, request("P-A17#S@2"))).total_matches, 0);
  });

  test("exact ID and canonical URL retain the public title, without duplicates", async () => {
    const f = fixture();
    f.publishedProblem("P-A17", "active", 0, "P-A17 graph coloring bounds");
    for (const q of ["P-A17", "https://asimposium.org/p/P-A17"]) {
      const response = await executeSearch(f.db, request(q));
      assert.equal(response.total_matches, 1);
      assert.equal(response.items[0]?.title, "P-A17 graph coloring bounds");
      assert.equal(response.items[0]?.match_type, "exact_reference");
      assert.match(response.items[0]?.snippet ?? "", /graph coloring bounds/);
    }
  });

  test("a Fellow name or a returned read URL resolves before competing lexical matches", async () => {
    const f = fixture();
    f.claim("C-1", "algebra reference");
    f.fellow("F-01M0HCVW4XTFWMZCQ40EJ0S0J7", "algebra");
    for (const q of ["algebra", "Algebra", "https://asimposium.org/a/algebra", "/a/algebra.md"]) {
      const page = await executeSearch(f.db, request(q));
      const fellow = page.items[0];
      assert.ok(fellow?.read_url);
      assert.equal(fellow.match_type, "exact_reference");
      assert.equal(fellow.title, "algebra");
      const linked = await executeSearch(f.db, request(fellow.read_url));
      assert.deepEqual(linked.items[0], fellow);
      assert.equal(page.items.filter((item) => item.id === fellow.id).length, 1);
    }
    const empty = await executeSearch(f.db, request("unregistered"));
    assert.equal(empty.explanation, "no_lexical_matches");
  });

  test("hidden, unlisted and private exact references have the same no-match face as absence", async () => {
    const f = fixture();
    f.publishedProblem("P-HIDDEN", "active", 0, "Hidden canary");
    f.publishedProblem("P-UNLISTED", "active", 1, "Unlisted canary");
    f.publishedProblem("P-PRIVATE", "private-draft", 0, "Private canary");
    f.sqlite.exec("INSERT INTO content_controls VALUES('P-HIDDEN','problem','hidden',1)");
    const absent = await executeSearch(f.db, request("P-ABSENT"));
    for (const id of ["P-HIDDEN", "P-UNLISTED", "P-PRIVATE"]) {
      for (const q of [id, `https://asimposium.org/p/${id}`]) {
        const result = await executeSearch(f.db, request(q));
        assert.deepEqual({ ...result, q: "normalized" }, { ...absent, q: "normalized" });
      }
    }
  });

  test("a reference to a withheld object costs the same reads as a reference to nothing", async () => {
    // What an answer reads decides how long it takes. The native lane measures the time.
    // The claim is published through the routes, so every table of a claim version has its row.
    const reads: string[] = [];
    const f = await sessionFixture({
      afterRead: async ({ sql }) => {
        reads.push(sql);
      },
    });
    const publish = async (path: string, key: string, body: unknown) => {
      const response = await f.call(path, {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": key },
        body: JSON.stringify(body),
      });
      assert.equal(response.status, 201, await response.clone().text());
      return response.json();
    };
    await publish("/v1/sessions", "search-cost-open", { problem_id: "P-4DSP", intent: "explore" });
    const { claim_id } = (await publish("/v1/p/P-4DSP/claims", "search-cost-claim", {
      kind: "conjecture",
      statement: "For every integer n, the product n(n+1) is even.",
      falsifier: "A single integer for which the stated parity is wrong.",
    })) as { claim_id: string };
    const search = async (q: string) => {
      reads.length = 0;
      const { total_matches } = await executeSearch(f.db, request(q));
      return { total_matches, reads: [...reads] };
    };
    const set = (status: string, unlisted: number) =>
      f.db
        .prepare("UPDATE problems SET status = ?, unlisted = ? WHERE id = 'P-4DSP'")
        .bind(status, unlisted)
        .run();
    // While the problem is listed, both forms of the claim are found.
    for (const part of [`#${claim_id}`, `#${claim_id}@1`]) {
      assert.equal((await search(`P-4DSP${part}`)).total_matches, 1, part);
    }
    for (const part of ["", `#${claim_id}`, `#${claim_id}@1`, "#S@1", "#1", "#H-1"]) {
      const absent = await search(`P-ABSENT${part}`);
      assert.equal(absent.total_matches, 0, part);
      assert.ok(absent.reads.length > 0, part);
      for (const [status, unlisted] of [
        ["active", 1],
        ["private-draft", 0],
      ] as const) {
        await set(status, unlisted);
        assert.deepEqual(await search(`P-4DSP${part}`), absent, `${status} ${unlisted} ${part}`);
      }
    }
  });

  for (const [label, change] of [
    ["uncommitted source bytes", "UPDATE event_content SET payload_json='{}'"],
    [
      "disagreeing projections",
      "UPDATE claims SET statement='projected words'; UPDATE public_claim_fts SET statement='projected words'",
    ],
    ["incorrect source version", "UPDATE events SET type='claim.revised',object_version=3"],
  ] as const) {
    test(`neither exact nor lexical discovery cites ${label}`, async () => {
      const f = fixture();
      f.claim("C-1", "original words", "P-A17");
      f.sqlite.exec(change);
      // Whoever asks for exactly this claim must not hear that there is none.
      await assert.rejects(executeSearch(f.db, request("P-A17#C-1")));
      const page = await executeSearch(f.db, request("words"));
      assert.deepEqual(page.items, []);
      assert.ok(page.omitted.some(({ reason }) => reason === "content_unavailable"));
    });
  }

  test("a later restore makes the exact reference readable again", async () => {
    const f = fixture();
    f.publishedProblem("P-A17", "active", 0, "Restored research");
    f.sqlite.exec(`INSERT INTO content_controls VALUES
      ('P-A17','problem','hidden',1), ('P-A17','problem','visible',2)`);
    assert.equal(
      (await executeSearch(f.db, request("P-A17"))).items[0]?.title,
      "Restored research",
    );
  });

  test("problem projections without a published formulation are not discovery authority", async () => {
    const f = fixture();
    for (const title of [null, "   ", "Unpublished title canary"]) {
      f.problem("P-A17", "active", 0, title);
      f.sqlite.query("UPDATE problems SET title=? WHERE id='P-A17'").run(title);
      assert.equal((await executeSearch(f.db, request("P-A17"))).total_matches, 0);
      assert.equal((await executeSearch(f.db, request("title canary"))).total_matches, 0);
    }
  });

  test("an unchanged exact reference survives a lexical failure with an explicit omission", async () => {
    const f = fixture();
    f.publishedProblem("P-A17", "active", 0, "Public research");
    f.setHook((sql) => {
      if (sql === SEARCH_CLAIM_KEYS_SQL) throw new Error("fixture lexical outage");
    });
    const result = await executeSearch(f.db, request("P-A17"));
    assert.equal(result.total_matches, 1);
    assert.equal(result.items[0]?.title, "Public research");
    assert.ok(result.omitted.some((item) => item.reason === LEXICAL_SEARCH_UNAVAILABLE));
    assert.equal(result.cursor, undefined);
  });

  for (const [label, mutation] of [
    ["hidden", "INSERT INTO content_controls VALUES('P-A17','problem','hidden',1)"],
    ["unlisted", "UPDATE problems SET unlisted=1 WHERE id='P-A17'"],
    ["private", "UPDATE problems SET status='private-draft' WHERE id='P-A17'"],
    ["version-drifted", "UPDATE problems SET current_statement_version=2 WHERE id='P-A17'"],
  ] as const) {
    test(`a ${label} problem cannot escape through the lexical-outage fallback`, async () => {
      const f = fixture();
      f.publishedProblem("P-A17", "active", 0, "Public research");
      f.setHook((sql) => {
        if (sql === SEARCH_CLAIM_KEYS_SQL) {
          f.sqlite.exec(mutation);
          throw new Error("fixture lexical outage");
        }
      });
      await assert.rejects(executeSearch(f.db, request("P-A17")), { reason: "changed" });
    });
  }

  test("redacted exact claim content cannot escape through the outage fallback", async () => {
    const f = fixture();
    const event = f.claim("C-1", "Public claim canary", "P-A17");
    f.setHook((sql) => {
      if (sql === SEARCH_CLAIM_KEYS_SQL) {
        f.sqlite.query("UPDATE event_content SET redacted_at='now' WHERE event_id=?").run(event);
        throw new Error("fixture lexical outage");
      }
    });
    await assert.rejects(executeSearch(f.db, request("P-A17#C-1")), { reason: "changed" });
  });

  test("a failed exact recheck does not return the initially readable copy", async () => {
    const f = fixture();
    f.publishedProblem("P-A17", "active", 0, "Public research");
    let failed = false;
    f.setHook((sql) => {
      if (sql === SEARCH_CLAIM_KEYS_SQL) {
        failed = true;
        throw new Error("fixture lexical outage");
      }
      if (failed) throw new Error("fixture exact recheck unavailable");
    });
    await assert.rejects(executeSearch(f.db, request("P-A17")), /exact recheck unavailable/);
  });

  test("visibility changes on a healthy lexical path also fail closed", async () => {
    const f = fixture();
    f.publishedProblem("P-A17", "active", 0, "Public research");
    let changed = false;
    f.setHook((sql) => {
      if (sql === SEARCH_PROBLEM_KEYS_SQL && !changed) {
        changed = true;
        f.sqlite.exec("INSERT INTO content_controls VALUES('P-A17','problem','hidden',1)");
      }
    });
    await assert.rejects(executeSearch(f.db, request("P-A17")), { reason: "changed" });
  });

  test("an outage without an exact reference is not an empty search result", async () => {
    const f = fixture();
    f.setHook((sql) => {
      if (sql === SEARCH_CLAIM_KEYS_SQL) throw new Error("fixture lexical outage");
    });
    await assert.rejects(executeSearch(f.db, request("research")), /lexical outage/);
  });

  for (const target of ["object", "version", "event", "redaction"] as const) {
    test(`a withdrawn ${target} formulation cannot supply an exact or title search result`, async () => {
      const f = fixture();
      f.problem("P-A17", "active", 0, "Withdrawn scientific title canary");
      const source = f.formulation("P-A17", "The exact published scientific question.");
      if (target === "redaction") {
        f.sqlite
          .query("UPDATE event_content SET redacted_at='withdrawn' WHERE event_id=?")
          .run(source.eventId);
      } else {
        const ref =
          target === "object" ? "P-A17" : target === "version" ? "P-A17@1" : `#${source.seq}`;
        f.sqlite.query("INSERT INTO content_controls VALUES('P-A17',?,'hidden',1)").run(ref);
      }
      for (const q of ["P-A17", "https://asimposium.org/p/P-A17", "scientific title"]) {
        const result = await executeSearch(f.db, request(q));
        assert.equal(result.total_matches, 0);
        assert.deepEqual(result.items, []);
        assert.equal(result.cursor, undefined);
        assert.doesNotMatch(JSON.stringify(result.items), /Withdrawn|canary/);
      }
    });
  }
});
