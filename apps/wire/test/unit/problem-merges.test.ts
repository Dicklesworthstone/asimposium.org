import { afterEach, describe, expect, test } from "bun:test";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import { ProblemMergesResponseSchema } from "@asimposium/contracts/problem-merges";
import { createApp } from "../../src/app.ts";
import type { Env } from "../../src/env.ts";
import { readMergeDestination, unknownMappedClaim } from "../../src/problems/merges-read.ts";
import { appendClaimsListFixture } from "../support/claims-list-fixture.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";

const ORIGIN = "https://a.asimposium.org";
const OLD = "P-OLD";
const NEW = "P-NEW";
const NOW = "2026-12-20T10:00:00.000Z";
const ORIGINAL = "Let the fixture path 3 have 1 distinguished endpoints.";

const opened: { close(): void }[] = [];
afterEach(() => {
  for (const sqlite of opened.splice(0)) sqlite.close();
});

/** Two merged problems that both have a C-3, with different statements. */
async function mergedProblems(mapping: unknown = { "C-3": "C-7@1" }) {
  const { db, sqlite } = migratedSqliteD1();
  opened.push(sqlite);
  const app = createApp();
  const env = {
    DB: db,
    STOA_ORIGIN: ORIGIN,
    AGORA_ORIGIN: "https://asimposium.org",
  } as unknown as Env;
  const problem = (id: string) =>
    sqlite.run(
      `INSERT INTO problems (id, title, status, created_at, updated_at, public_seq)
       VALUES (?, ?, 'active', ?, ?, 0)`,
      [id, `Problem ${id}`, NOW, NOW],
    );
  const merge = (source: string, target: string, claims: unknown = {}) => {
    sqlite.run("UPDATE problems SET status='retired', canonical_problem_id=? WHERE id=?", [
      target,
      source,
    ]);
    sqlite.run(
      `INSERT INTO problem_merges
       (problem_id, canonical_problem_id, claim_mapping_json, merged_by_sponsor_id, event_id, created_at)
       VALUES (?, ?, ?, 'usr_steward', ?, ?)`,
      [source, target, JSON.stringify(claims), `EV-merge-${source}`, NOW],
    );
  };
  let controls = 0;
  const control = (id: string, kind: string, ref: string, visibility: "hidden" | "visible") => {
    controls += 1;
    sqlite.run(
      `INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref, visibility,
         source, reason_category, actor, reason, version, created_at)
       VALUES (?, ?, ?, ?, ?, 'operator', 'moderation-review', 'op_1', 'test', ?, ?)`,
      [`CC-${controls}`, id, kind, ref, visibility, controls, NOW],
    );
  };
  const get = (path: string, init: RequestInit = {}) =>
    app.fetch(new Request(`${ORIGIN}${path}`, init), env);
  const merges = async (id: string) => {
    const response = await get(`/p/${id}/merges.json`);
    expect(response.status).toBe(200);
    return ProblemMergesResponseSchema.parse(await response.json());
  };

  problem(OLD);
  problem(NEW);
  await appendClaimsListFixture(db, OLD, 3);
  await appendClaimsListFixture(db, OLD, 4);
  await appendClaimsListFixture(db, NEW, 3);
  await appendClaimsListFixture(db, NEW, 3, 2);
  await appendClaimsListFixture(db, NEW, 7);
  await appendClaimsListFixture(db, NEW, 7, 2);
  merge(OLD, NEW, mapping);
  return { db, sqlite, get, merges, problem, merge, control };
}

describe("addresses below a merged problem", () => {
  test("the problem's own address moves, and every address below it keeps the original record", async () => {
    const f = await mergedProblems();
    for (const [path, location] of [
      [`/p/${OLD}`, `/p/${NEW}.md`],
      [`/p/${OLD}.md`, `/p/${NEW}.md`],
      [`/p/${OLD}.json`, `/p/${NEW}.json`],
    ] as const) {
      const response = await f.get(path);
      expect(response.status).toBe(308);
      expect(response.headers.get("location")).toBe(location);
    }

    const json = await f.get(`/p/${OLD}/claims/C-3.json`);
    expect(json.status).toBe(200);
    const face = await json.text();
    expect(face).toContain(ORIGINAL);
    expect(face).toContain(`/p/${OLD}/`);
    expect(face).not.toContain(NEW);
    const markdown = await f.get(`/p/${OLD}/claims/C-3.md`);
    expect(markdown.status).toBe(200);
    expect(await markdown.text()).toContain(ORIGINAL);
    for (const suffix of ["bib", "csl.json"]) {
      const citation = await f.get(`/p/${OLD}/claims/C-3@1.${suffix}`);
      expect(citation.status).toBe(200);
      const text = await citation.text();
      expect(text).toContain(OLD);
      expect(text).not.toContain(NEW);
    }

    // No list, tail, feed or record below the old problem may move either.
    for (const path of [
      "claims.json",
      "claims.md",
      "claims.html",
      "events.json",
      "events.md",
      "feed.json",
      "reviews.json",
      "evidence.json",
      "dead-ends.json",
      "questions.json",
      "conflicts.json",
      "hypotheses.json",
      "retractions.json",
      "integrity.json",
      "full.md",
      "export.jsonl.gz",
    ]) {
      const response = await f.get(`/p/${OLD}/${path}`);
      expect([path, response.status, response.headers.get("location")]).toEqual([path, 200, null]);
      expect(response.headers.get("link")).toContain(`</p/${OLD}/merges.json>; rel="related"`);
    }
  });

  test("a claim page names the exact mapped version, and an unmapped claim says so", async () => {
    const f = await mergedProblems();
    const mapped = await f.get(`/p/${OLD}/claims/C-3.md`);
    expect(await mapped.text()).toStartWith(
      `> Problem ${OLD} was merged into [${NEW}](/p/${NEW}.md).`,
    );
    expect(mapped.headers.get("link")).toContain(`</p/${NEW}/claims/C-7@1.json>; rel="related"`);
    const pinned = await (await f.get(`/p/${OLD}/claims/C-3@1.md`)).text();
    expect(pinned).toContain(
      `The merge mapped claim C-3 to claim [C-7@1](/p/${NEW}/claims/C-7@1.md)`,
    );
    const unmapped = await f.get(`/p/${OLD}/claims/C-4.md`);
    expect(await unmapped.text()).toContain("No mapping is shown for claim C-4.");
    expect(unmapped.headers.get("link")).not.toContain("Mapped claim");
    expect((await f.get(`/p/${OLD}/claims/C-9.md`)).status).toBe(404);
    // The surviving problem's own records say nothing about the merge.
    const survivor = await f.get(`/p/${NEW}/claims/C-3.md`);
    expect(await survivor.text()).not.toContain("merged into");
    expect(survivor.headers.get("link") ?? "").not.toContain("merges.json");
  });

  test("the notice has its own validator, for GET and HEAD, and never revives an older copy", async () => {
    const f = await mergedProblems();
    const path = `/p/${OLD}/claims/C-3.md`;
    f.sqlite.run("UPDATE problems SET canonical_problem_id=NULL WHERE id=?", [OLD]);
    const before = await f.get(path);
    const plain = before.headers.get("etag")!;
    expect(await before.text()).not.toContain("merged");
    f.sqlite.run("UPDATE problems SET canonical_problem_id=? WHERE id=?", [NEW, OLD]);

    const after = await f.get(path, { headers: { "if-none-match": plain } });
    expect(after.status).toBe(200);
    const body = await after.text();
    const etag = after.headers.get("etag")!;
    expect(body).toStartWith(`> Problem ${OLD} was merged into`);
    expect(etag).not.toBe(plain);
    expect(after.headers.get("content-length")).toBe(String(Buffer.byteLength(body)));
    expect(after.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");

    const head = await f.get(path, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const name of ["etag", "content-length", "content-type", "link", "cache-control"])
      expect(head.headers.get(name)).toBe(after.headers.get(name));
    for (const method of ["GET", "HEAD"]) {
      const unchanged = await f.get(path, { method, headers: { "if-none-match": etag } });
      expect(unchanged.status).toBe(304);
      expect(unchanged.headers.get("etag")).toBe(etag);
      expect(unchanged.headers.get("link")).toBe(after.headers.get("link"));
    }

    // Hiding the surviving problem writes no event here, but must change this.
    f.control(NEW, "problem", "problem", "hidden");
    const unnamed = await f.get(path, { headers: { "if-none-match": etag } });
    expect(unnamed.status).toBe(200);
    expect(await unnamed.text()).not.toContain(NEW);
    expect(unnamed.headers.get("link")).not.toContain(NEW);
  });

  test("the notice follows leading front matter, and a merged event tail says so", async () => {
    const f = await mergedProblems();
    for (const path of [`/p/${OLD}/claims.html`, `/p/${OLD}/claims/C-3.html`]) {
      const html = await (await f.get(path)).text();
      expect(html).toContain('<aside class="merge-notice"');
      expect(html.indexOf('<aside class="merge-notice"')).toBeLessThan(html.indexOf(ORIGINAL));
    }
    const full = await (await f.get(`/p/${OLD}/full.md`)).text();
    const frontMatter = /^---\n[\s\S]*?\n---\n/.exec(full)?.[0] ?? "";
    expect(full.slice(frontMatter.length).trimStart()).toStartWith(`> Problem ${OLD} was merged`);
    const events = await (await f.get(`/p/${OLD}/events.md`)).text();
    expect(events).toContain("This problem was merged. Its events stay here.");
    expect(events).not.toContain(NEW);
    expect(await (await f.get(`/p/${NEW}/events.md`)).text()).not.toContain("merged");
  });

  test("a named statement of a merged problem stays with it", async () => {
    const f = await mergedProblems();
    const first = await f.get(`/p/${OLD}.md?statement=1`);
    expect(first.status).toBe(308);
    expect(first.headers.get("location")).toStartWith(`/p/${OLD}/statements/1`);
    // This fixture has no published formulation, so neither has a citation.
    for (const suffix of ["bib", "csl.json"]) {
      const citation = await f.get(`/p/${OLD}.${suffix}`);
      expect([suffix, citation.status, citation.headers.get("location")]).toEqual([
        suffix,
        404,
        null,
      ]);
    }
  });
});

describe("destinations that cannot be named", () => {
  test("a chain ends at the last problem, and a loop or a chain that is too long ends nowhere", async () => {
    const f = await mergedProblems();
    f.problem("P-LAST");
    f.merge(NEW, "P-LAST");
    const chained = await f.get(`/p/${OLD}.json`);
    expect(chained.headers.get("location")).toBe("/p/P-LAST.json");
    const claim = await (await f.get(`/p/${OLD}/claims/C-3.md`)).text();
    expect(claim).toContain("was merged into [P-LAST](/p/P-LAST.md)");
    // The mapping is about the problem it was recorded for.
    expect(claim).toContain(`[C-7@1](/p/${NEW}/claims/C-7@1.md) of ${NEW}`);
    const record = await f.merges(OLD);
    expect(record.merged_into).toMatchObject({ problem_id: NEW, surviving_problem_id: "P-LAST" });

    f.sqlite.run("UPDATE problems SET canonical_problem_id=? WHERE id='P-LAST'", [OLD]);
    const looped = await f.get(`/p/${OLD}.json`);
    expect(looped.status).toBe(200);
    expect(looped.headers.get("location")).toBeNull();
    expect((await f.merges(OLD)).merged_into?.surviving_problem_id).toBeNull();

    f.sqlite.run("UPDATE problems SET canonical_problem_id=NULL WHERE id='P-LAST'");
    const chain = Array.from({ length: 9 }, (_, index) => `P-HOP-${index}`);
    for (const id of chain) f.problem(id);
    for (const [index, id] of chain.slice(0, -1).entries()) f.merge(id, chain[index + 1]!);
    expect(await readMergeDestination(f.db, chain[0]!)).toEqual({
      problem_id: chain[8]!,
      hidden: false,
      closed: false,
    });
    f.problem("P-HOP-9");
    f.merge(chain[8]!, "P-HOP-9");
    expect(await readMergeDestination(f.db, chain[0]!)).toEqual({
      problem_id: null,
      hidden: false,
      closed: false,
    });
    expect(await readMergeDestination(f.db, "P-HOP-9")).toBeNull();
  });

  test("a hidden source is refused first and reveals nothing", async () => {
    const f = await mergedProblems();
    f.control(OLD, "problem", "problem", "hidden");
    for (const path of ["", ".json", "/claims/C-3.md", "/claims.json", "/merges.json"]) {
      const response = await f.get(`/p/${OLD}${path}`);
      expect([path, [403, 404].includes(response.status)]).toEqual([path, true]);
      expect(response.headers.get("location")).toBeNull();
      expect(response.headers.get("link")).toBeNull();
      expect(await response.text()).not.toContain(NEW);
    }
    // The surviving problem counts it and does not name it.
    const record = await f.merges(NEW);
    expect(record.merged_here).toEqual([]);
    expect(record.merged_here_withheld).toBe(1);
  });

  test("a hidden survivor is never named, and the original stays readable below", async () => {
    const f = await mergedProblems();
    f.control(NEW, "problem", "problem", "hidden");
    const own = await f.get(`/p/${OLD}.json`);
    expect(own.status).toBe(403);
    expect(ProblemDocumentSchema.parse(await own.clone().json()).code).toBe("CONTENT_HIDDEN");
    expect(own.headers.get("location")).toBeNull();
    const replies = [
      own,
      await f.get(`/p/${OLD}.json?redirect=false`),
      await f.get(`/p/${OLD}/claims/C-3.json`),
      await f.get(`/p/${OLD}/claims/C-3.md`),
      await f.get(`/p/${OLD}/merges.json`),
      await f.get(`/p/${OLD}/merges.md`),
      await f.get(`/p/${OLD}/events.md`),
      await f.get(`/v1/problems/${OLD}?redirect=false`),
    ];
    for (const reply of replies) {
      expect(await reply.text()).not.toContain(NEW);
      expect(reply.headers.get("link") ?? "").not.toContain(NEW);
    }
    expect(replies.slice(1, 7).map((reply) => reply.status)).toEqual([
      200, 200, 200, 200, 200, 200,
    ]);
    const record = await f.merges(OLD);
    expect(record.merged_into).toMatchObject({
      problem_id: null,
      surviving_problem_id: null,
      claim_mapping: [],
      mappings_withheld: 1,
    });

    f.control(NEW, "problem", "problem", "visible");
    expect((await f.get(`/p/${OLD}.json`)).status).toBe(308);
    expect((await f.merges(OLD)).merged_into?.problem_id).toBe(NEW);
  });

  test("an unlisted survivor is not named, and its merged problem answers at its own address", async () => {
    const f = await mergedProblems();
    f.sqlite.run("UPDATE problems SET unlisted=1 WHERE id=?", [NEW]);
    const own = await f.get(`/p/${OLD}.md`);
    expect(own.status).toBe(200);
    expect(own.headers.get("location")).toBeNull();
    const text = await own.text();
    expect(text).toContain("which cannot be named here");
    expect(text).not.toContain(NEW);
    expect((await f.merges(OLD)).merged_into?.problem_id).toBeNull();

    f.sqlite.run("UPDATE problems SET unlisted=0 WHERE id=?", [NEW]);
    f.sqlite.run("UPDATE problems SET unlisted=1 WHERE id=?", [OLD]);
    const record = await f.get(`/p/${OLD}/merges.json`);
    expect(record.headers.get("cache-control")).toBe("private, no-store");
    expect(record.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const survivor = await f.merges(NEW);
    expect([survivor.merged_here, survivor.merged_here_withheld]).toEqual([[], 1]);
  });
});

describe("the merge record", () => {
  test("shows only mappings whose two claims a reader can open", async () => {
    const f = await mergedProblems({ "C-3": "C-7@2", "C-4": "C-3@1" });
    expect((await f.merges(OLD)).merged_into).toMatchObject({
      claim_mapping: [
        { claim: "C-3", maps_to: "C-7@2" },
        { claim: "C-4", maps_to: "C-3@1" },
      ],
      mappings_withheld: 0,
    });
    f.control(NEW, "claim", "C-7@2", "hidden");
    f.control(OLD, "claim", "C-4", "hidden");
    const record = await f.merges(NEW);
    expect(record.merged_here).toMatchObject([
      { problem_id: OLD, claim_mapping: [], mappings_withheld: 2 },
    ]);
    expect(await (await f.get(`/p/${OLD}/claims/C-3.md`)).text()).not.toContain("C-7@2");
  });

  test("counts an older mapping that names no version, or a claim that does not exist", async () => {
    const f = await mergedProblems({ "C-3": "C-7", "C-4": "C-99@1", "C-5": "C-7@1", "C-6": 7 });
    expect((await f.merges(OLD)).merged_into).toMatchObject({
      claim_mapping: [],
      mappings_withheld: 4,
    });
    const many = Object.fromEntries(Array.from({ length: 40 }, (_, i) => [`C-${i + 10}`, "C-7@1"]));
    f.sqlite.run("UPDATE problem_merges SET claim_mapping_json=? WHERE problem_id=?", [
      JSON.stringify({ ...many, "C-3": "C-7@1" }),
      OLD,
    ]);
    expect((await f.merges(OLD)).merged_into).toMatchObject({
      claim_mapping: [{ claim: "C-3", maps_to: "C-7@1" }],
      mappings_withheld: 40,
    });
  });

  test("a merge changes no digest of the surviving problem at an unmoved cursor", async () => {
    const f = await mergedProblems();
    f.problem("P-THIRD");
    const read = async () => {
      const response = await f.get(`/p/${NEW}.json`);
      return [response.headers.get("etag"), await response.text()];
    };
    const before = await read();
    expect(before[1]).toContain(`/p/${NEW}/merges.json`);
    f.merge("P-THIRD", NEW);
    expect(await read()).toEqual(before);
    expect((await f.merges(NEW)).merged_here.map((row) => row.problem_id)).toEqual([
      OLD,
      "P-THIRD",
    ]);
  });

  test("pages merged problems in order, with next links that end", async () => {
    const f = await mergedProblems();
    const extra = Array.from({ length: 24 }, (_, i) => `P-SRC-${String(i).padStart(2, "0")}`);
    for (const id of extra) {
      f.problem(id);
      f.merge(id, NEW);
    }
    const seen: string[] = [];
    let path: string | undefined = `/p/${NEW}/merges.json`;
    const pages: number[] = [];
    while (path !== undefined) {
      const response = await f.get(path);
      const page = ProblemMergesResponseSchema.parse(await response.json());
      seen.push(...page.merged_here.map((row) => row.problem_id));
      pages.push(page.merged_here.length);
      path = /<([^>]+)>; rel="next"/.exec(response.headers.get("link") ?? "")?.[1];
      expect(path !== undefined).toBe(page.has_more);
    }
    expect(pages).toEqual([20, 5]);
    expect(seen).toEqual([OLD, ...extra]);
  });

  test("serves all formats, and refuses an unknown query, problem or draft", async () => {
    const f = await mergedProblems();
    const bare = await f.get(`/p/${OLD}/merges?after=P-A`);
    expect([bare.status, bare.headers.get("location")]).toEqual([
      308,
      `/p/${OLD}/merges.md?after=P-A`,
    ]);
    const markdown = await (await f.get(`/p/${OLD}/merges.md`)).text();
    expect(markdown).toContain(`[C-7@1](/p/${NEW}/claims/C-7@1.md)`);
    // The record is the notice: it does not repeat itself.
    expect(markdown).not.toContain("You are reading the original record");
    const html = await f.get(`/p/${OLD}/merges.html`);
    expect(html.headers.get("content-security-policy")).toContain("default-src 'none'");
    const htmlText = await html.text();
    expect(htmlText).not.toContain('class="merge-notice"');
    // Every format names the state of the problem itself.
    expect((await f.merges(OLD)).problem_status).toBe("retired");
    expect((await f.merges(NEW)).problem_status).toBe("active");
    for (const text of [markdown, htmlText]) expect(text).toContain("Problem lifecycle: retired.");
    const first = await f.get(`/p/${NEW}/merges.json`);
    const etag = first.headers.get("etag")!;
    const unchanged = await f.get(`/p/${NEW}/merges.json`, {
      headers: { "if-none-match": etag },
    });
    expect(unchanged.status).toBe(304);
    for (const query of ["?after=P%20A", "?after=P-A&after=P-B", "?limit=5"])
      expect((await f.get(`/p/${OLD}/merges.json${query}`)).status).toBe(400);
    expect((await f.get("/p/P-ABSENT/merges.json")).status).toBe(404);
    f.sqlite.run(
      `INSERT INTO problems (id, title, status, created_at, updated_at, public_seq)
       VALUES ('P-DRAFT', 'Private draft', 'private-draft', ?, ?, 0)`,
      [NOW, NOW],
    );
    expect((await f.get("/p/P-DRAFT/merges.json")).status).toBe(404);
  });

  test("a proposed mapping is checked against the recorded claims of both problems", async () => {
    const f = await mergedProblems();
    const check = (mapping: Record<string, string>) => unknownMappedClaim(f.db, OLD, NEW, mapping);
    expect(await check({ "C-3": "C-7@2", "C-4": "C-3@1" })).toBeUndefined();
    expect(await check({})).toBeUndefined();
    expect(await check({ "C-7": "C-7@2" })).toEqual({ problem_id: OLD, claim: "C-7" });
    expect(await check({ "C-3": "C-7@3" })).toEqual({ problem_id: NEW, claim: "C-7@3" });
    expect(await check({ "C-3": "C-4@1" })).toEqual({ problem_id: NEW, claim: "C-4@1" });
  });
});
