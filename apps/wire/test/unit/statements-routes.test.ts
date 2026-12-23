import { afterEach, expect, test } from "bun:test";
import {
  buildStatementComparison,
  StatementComparisonResponseSchema,
  StatementHistoryResponseSchema,
  StatementResponseSchema,
} from "@asimposium/contracts/statements";
import { renderProjection } from "@asimposium/render";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { citationForStatement } from "../../src/krater/citation.ts";
import { redactEventContent } from "../../src/krater/krater.ts";
import { statementComparisonProjection } from "../../src/ledger/statements-face.ts";
import {
  loadStatementComparison,
  loadStatementHistory,
  loadStatementVersion,
} from "../../src/ledger/statements-read.ts";
import { PROBLEM, STATEMENT_BOUNDARIES, statementsFixture } from "../support/statements-fixture.ts";

type Fixture = Awaited<ReturnType<typeof statementsFixture>>;
const fixtures: Fixture[] = [];
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.sql.close();
});
async function fixture() {
  const f = await statementsFixture();
  fixtures.push(f);
  return f;
}
function control(f: Fixture, target: string, visibility: "hidden" | "visible", version: number) {
  f.sql
    .query(`INSERT INTO content_controls(control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
    VALUES(?,?,'problem',?,?,'operator','privacy','statement-test','Current availability control.',?,?)`)
    .run(
      `CC-statement-${target}-${version}`,
      PROBLEM,
      target,
      visibility,
      version,
      new Date().toISOString(),
    );
}

test("the legacy pinned statement URL cannot silently return today's formulation", async () => {
  const f = await fixture();
  const response = await f.read(`/p/${PROBLEM}.json?statement=2`);
  expect(response.status).toBe(308);
  expect(response.headers.get("location")).toBe(`/p/${PROBLEM}/statements/2.json`);
});

test("public statement history excludes private drafts and retains complete exact public versions", async () => {
  const f = await fixture();
  const response = await f.read(`/p/${PROBLEM}/statements.json`);
  expect(response.status).toBe(200);
  const face = StatementHistoryResponseSchema.parse(await response.json());
  expect(face.statements.map((statement) => statement.version)).toEqual([2, 3]);
  const original = face.statements[0];
  if (!original) throw new Error("Expected the original public statement");
  expect(original).toMatchObject(STATEMENT_BOUNDARIES);
  expect(face.statements[1]?.scope).toBe("Finite rooted trees.");
  expect((await f.read(`/p/${PROBLEM}/statements/1.json`)).status).toBe(404);
  const exact = await f.read(`/p/${PROBLEM}/statements/2.json?through=1`);
  expect(exact.status).toBe(200);
  expect(StatementResponseSchema.parse(await exact.json()).statement).toEqual(original);
});

test("history pages keep one cut across later revisions and advance over entirely withheld pages", async () => {
  const f = await fixture();
  for (let version = 4; version <= 7; version++)
    await f.revise(`Finite trees in boundary ${version}.`);
  const first = StatementHistoryResponseSchema.parse(
    await (await f.read(`/p/${PROBLEM}/statements.json`)).json(),
  );
  expect(first.cursor).toBe(6);
  expect(first.statements.map((statement) => statement.version)).toEqual([2, 3, 4, 5]);
  expect(first.next_after).toBe(4);
  await f.revise("A later formulation outside the saved cut.");
  const next = StatementHistoryResponseSchema.parse(
    await (
      await f.read(
        `/p/${PROBLEM}/statements.json?through=${first.cursor}&after=${first.next_after}`,
      )
    ).json(),
  );
  expect(next.cursor).toBe(first.cursor);
  expect(next.statements.map((statement) => statement.version)).toEqual([6, 7]);
  expect(next.next_after).toBeNull();
  for (let seq = 1; seq <= 4; seq++) control(f, `#${seq}`, "hidden", 1);
  const withheld = StatementHistoryResponseSchema.parse(
    await (await f.read(`/p/${PROBLEM}/statements.json?through=6`)).json(),
  );
  expect(withheld.statements).toEqual([]);
  expect(withheld.omitted).toEqual(["content_unavailable", "page_limit"]);
  expect(withheld.next_after).toBe(4);
  const continuation = await f.read(`/p/${PROBLEM}/statements.json?through=6&after=4`);
  expect(StatementHistoryResponseSchema.parse(await continuation.json())).toEqual(next);
});

test("current problem, version and event controls override historical ETags and restore exact bytes", async () => {
  const f = await fixture();
  const path = `/p/${PROBLEM}/statements/2.json?through=1`;
  const visible = await f.read(path);
  const body = await visible.text();
  const etag = visible.headers.get("etag");
  if (!etag) throw new Error("Expected an exact publication ETag");
  const historyEtag = (await f.read(`/p/${PROBLEM}/statements.json?through=1`)).headers.get("etag");
  if (!historyEtag) throw new Error("Expected a captured history ETag");
  for (const target of ["problem", PROBLEM, `${PROBLEM}@2`, "#1"]) {
    control(f, target, "hidden", 1);
    const hidden = await f.read(path, { headers: { "if-none-match": etag } });
    expect(hidden.status).toBe(404);
    expect(await hidden.text()).not.toContain(STATEMENT_BOUNDARIES.scope.trim());
    expect(hidden.headers.get("cache-control")).toBe("private, no-store");
    const history = await f.read(`/p/${PROBLEM}/statements.json?through=1`, {
      headers: { "if-none-match": historyEtag },
    });
    expect(history.status).toBe(target === "problem" || target === PROBLEM ? 404 : 200);
    control(f, target, "visible", 2);
    const restored = await f.read(path);
    expect(restored.status).toBe(200);
    expect(await restored.text()).toBe(body);
    expect(restored.headers.get("etag")).toBe(etag);
  }
});

test("redacted source bytes cannot be recovered through retained projection rows or old cache validators", async () => {
  const f = await fixture();
  const path = `/p/${PROBLEM}/statements/2.json`;
  const before = await f.read(path);
  const exact = StatementResponseSchema.parse(await before.json());
  const etag = before.headers.get("etag");
  if (!etag) throw new Error("Expected exact publication ETag");
  await redactEventContent(
    f.db,
    exact.statement.publication.event_id,
    "privacy",
    new Date().toISOString(),
  );
  const source = f.sql
    .query("SELECT scope FROM problem_statement_versions WHERE problem_id=? AND version=2")
    .get(PROBLEM);
  expect(source).toEqual({ scope: STATEMENT_BOUNDARIES.scope });
  const hidden = await f.read(path, { headers: { "if-none-match": etag } });
  expect(hidden.status).toBe(404);
  const page = StatementHistoryResponseSchema.parse(
    await (await f.read(`/p/${PROBLEM}/statements.json`)).json(),
  );
  expect(page.statements.map((statement) => statement.version)).toEqual([3]);
  expect(page.omitted).toEqual(["content_unavailable"]);
  expect(page.scanned_through).toBe(2);
});

test("visibility changes between head capture and source hydration are fenced by the read batch", async () => {
  const f = await fixture();
  let raced = false;
  const db = Object.assign(Object.create(f.db) as D1Database, {
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      if (!raced) {
        raced = true;
        control(f, "problem", "hidden", 1);
      }
      return f.db.batch<T>(statements);
    },
  });
  await expect(loadStatementVersion(db, PROBLEM, 2)).rejects.toMatchObject({ code: "not-found" });
  expect(raced).toBe(true);
  control(f, "problem", "visible", 2);
  let redacted = false;
  const source = (await loadStatementVersion(f.db, PROBLEM, 2)).face.statement.publication.event_id;
  const redacting = Object.assign(Object.create(f.db) as D1Database, {
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      if (!redacted) {
        redacted = true;
        await redactEventContent(f.db, source, "privacy", new Date().toISOString());
      }
      return f.db.batch<T>(statements);
    },
  });
  const result = await loadStatementHistory(redacting, PROBLEM);
  expect(result.face.statements.map((statement) => statement.version)).toEqual([3]);
  expect(result.face.omitted).toContain("content_unavailable");
});

test("JSON, Markdown, HTML and HEAD preserve the same exact versions and safe transport", async () => {
  const f = await fixture();
  for (const tail of ["statements", "statements/2"]) {
    for (const format of ["json", "md", "html"]) {
      const path = `/p/${PROBLEM}/${tail}.${format}`;
      const response = await f.read(path);
      expect(response.status).toBe(200);
      const body = await response.text();
      expect(body).toContain("Finite labelled trees.");
      expect(response.headers.get("content-location")).toContain("through=2");
      if (format === "html") {
        expect(body).not.toContain("<script>unsafe()</script>");
        expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
      }
      const head = await f.read(path, { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      expect(head.headers.get("etag")).toBe(response.headers.get("etag"));
      const conditional = await f.read(path, {
        headers: { "if-none-match": response.headers.get("etag") ?? "" },
      });
      expect(conditional.status).toBe(304);
    }
  }
  f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(PROBLEM);
  const unlisted = await f.read(`/p/${PROBLEM}/statements/2.json`);
  expect(unlisted.headers.get("cache-control")).toBe("private, no-store");
  expect(unlisted.headers.get("x-robots-tag")).toBe("noindex, nofollow");
});

test("selectors reject ambiguous or unsafe versions and cuts without falling through to the current digest", async () => {
  const f = await fixture();
  for (const query of [
    "through=01",
    "through=-1",
    "through=1e2",
    "through=9007199254740992",
    "through=3",
    "through=1&through=2",
    "through=1&after=2",
    "limit=50",
    "after=0&after=1",
  ]) {
    expect((await f.read(`/p/${PROBLEM}/statements.json?${query}`)).status, query).toBe(400);
  }
  for (const version of ["0", "01", "-1", "1e2", "9007199254740992", "2%0A", "2.0"]) {
    expect((await f.read(`/p/${PROBLEM}/statements/${version}.json`)).status, version).toBe(400);
    expect((await f.read(`/p/${PROBLEM}.md?statement=${version}`)).status, version).toBe(400);
  }
  for (const query of [
    "statement=2&statement=3",
    "statement=2&after=0",
    "statement=2&through=01",
  ]) {
    expect((await f.read(`/p/${PROBLEM}.json?${query}`)).status).toBe(400);
  }
  expect((await f.read(`/p/${PROBLEM}/statements/3.json?through=1`)).status).toBe(404);
  const empty = await f.read(`/p/${PROBLEM}/statements.json?through=0`);
  expect(empty.status).toBe(200);
  expect(StatementHistoryResponseSchema.parse(await empty.json()).statements).toEqual([]);
  expect((await f.read(`/p/${PROBLEM}/statements/2`)).headers.get("location")).toBe(
    `/p/${PROBLEM}/statements/2.md`,
  );
  expect((await f.read(`/p/${PROBLEM}.md?statement=2&through=1`)).headers.get("location")).toBe(
    `/p/${PROBLEM}/statements/2.md?through=1`,
  );
});

test("problem citations pin the exact public formulation and original author across later revisions", async () => {
  const f = await fixture();
  const readVersion = (version: number, format: string, cut: number, init?: RequestInit) =>
    f.read(`/p/${PROBLEM}/statements/${version}.${format}?through=${cut}`, init);
  const original = StatementResponseSchema.parse(await (await readVersion(2, "json", 1)).json());
  const revision = StatementResponseSchema.parse(await (await readVersion(3, "json", 2)).json());
  const scientificTitle = {
    ...revision,
    statement: { ...revision.statement, title: "Cafe\u0301\u00a0{α} & β" },
  };
  const issued = "2026-01-01T12:00:00.000Z";
  const retrieved = "2026-02-05T08:00:00.000Z";
  const styled = citationForStatement(scientificTitle, issued, retrieved, "csl.json");
  expect(JSON.parse(styled.body)).toMatchObject({
    title: "Café {α} & β",
    issued: { "date-parts": [[2026, 1, 1]] },
    accessed: { "date-parts": [[2026, 2, 5]] },
  });
  expect(citationForStatement(scientificTitle, issued, retrieved, "bib").body).toContain(
    "Café \\{α\\} \\& β",
  );
  // A sponsor changed the text while forking: there is no author to cite.
  const { source_fellow_id: _fellow, scientific_author: _author, ...text } = revision.statement;
  const changed = StatementResponseSchema.parse({
    ...revision,
    statement: { ...text, text_origin: "sponsor-changed-fork" },
  });
  for (const format of ["bib", "csl.json"] as const) {
    const { body } = citationForStatement(changed, issued, retrieved, format);
    expect(body).not.toMatch(/author["\s]*[:=]|ASImposium Fellow|undefined/);
    expect(body).toContain("no Fellow is named as its author");
  }
  const cslResponse = await readVersion(3, "csl.json", 2);
  expect(cslResponse.status).toBe(200);
  expect(cslResponse.headers.get("content-type")).toContain(
    "application/vnd.citationstyles.csl+json",
  );
  const csl = (await cslResponse.json()) as {
    id: string;
    author: unknown;
    URL: string;
    title: string;
    note: string;
  };
  expect(csl.title).toBe(revision.statement.title);
  expect(csl.author).toEqual([
    { literal: "ASImposium Fellow " + revision.statement.source_fellow_id },
  ]);
  expect(csl.URL).toBe(`https://asimposium.org/p/${PROBLEM}/statements/3`);
  expect(csl.note).toContain("S@3");
  const former = (await (await readVersion(2, "csl.json", 2)).json()) as {
    id: string;
    author: unknown;
  };
  expect(former.id).not.toBe(csl.id);
  expect(former.author).toEqual([
    { literal: "ASImposium Fellow " + original.statement.source_fellow_id },
  ]);
  const bibResponse = await readVersion(3, "bib", 2);
  const bib = await bibResponse.text();
  expect(bib).toContain(`@misc{${csl.id},`);
  expect(bib).toContain(csl.URL);
  expect(bibResponse.headers.get("content-disposition")).toBe(
    `attachment; filename="${csl.id}.bib"`,
  );
  expect(bibResponse.headers.get("content-location")).toBe(
    `/p/${PROBLEM}/statements/3.bib?through=2`,
  );
  for (const format of ["bib", "csl.json"]) {
    expect((await readVersion(1, format, 2)).status).toBe(404); // Draft.
    expect((await readVersion(3, format, 1)).status).toBe(404); // Before publication.
    const head = await readVersion(3, format, 2, { method: "HEAD" });
    expect(await head.text()).toBe("");
    const options = { headers: { "if-none-match": head.headers.get("etag") ?? "" } };
    expect((await readVersion(3, format, 2, options)).status).toBe(304);
  }
  control(f, "#2", "hidden", 1);
  for (const format of ["bib", "csl.json"]) {
    const hidden = await readVersion(3, format, 2, { headers: { "if-none-match": "*" } });
    expect(hidden.status).toBe(404);
    expect(hidden.headers.get("content-disposition")).toBeNull();
    expect(await hidden.text()).not.toContain(revision.statement.source_fellow_id);
  }
});

test("bare exact statement URLs negotiate a pinned face, and explicit suffixes keep precedence", async () => {
  const f = await fixture();
  const base = `/p/${PROBLEM}/statements/2`;
  for (const [accept, format] of [
    ["", "md"],
    ["*/*", "md"],
    ["image/png", "md"],
    ["text/html,application/json;q=0.5", "html"],
    ["application/*", "json"],
    ["application/vnd.citationstyles.csl+json", "csl.json"],
    ["application/x-bibtex;q=.9, application/json;q=.2", "bib"],
    ["text/markdown;q=0, text/*;q=.8", "html"],
    ["application/x-bibtex;q=0, application/*;q=.6, text/markdown;q=.7", "md"],
    ['application/json;note="comma,semicolon;here";q=.3,application/x-bibtex;q=.4', "bib"],
  ] as const) {
    const redirect = await f.read(base + "?through=1", { headers: { accept } });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get("vary")).toBe("Accept");
    const location = redirect.headers.get("location");
    expect(location).toBe(`${base}.${format}?through=1`);
    const explicit = await f.read(location ?? "", { headers: { accept: "image/png" } });
    expect(explicit.status).toBe(200);
    expect(explicit.headers.get("content-location")).toBe(location);
  }
  const redirect = await f.read(base, {
    method: "HEAD",
    headers: { accept: "application/x-bibtex" },
  });
  expect(redirect.headers.get("location")).toBe(base + ".bib");
  expect(redirect.headers.get("vary")).toBe("Accept");
  expect(await redirect.text()).toBe("");
  expect((await f.read(base + "?through=1&through=2")).status).toBe(400);
});

test("exact statement headers advertise downloadable citations only for a readable publication", async () => {
  const f = await fixture();
  const base = `/p/${PROBLEM}/statements/2`;
  const path = base + ".json?through=1";
  for (const method of ["GET", "HEAD"]) {
    const response = await f.read(path, { method });
    expect(response.status).toBe(200);
    expect(response.headers.get("link")).toContain(
      `<${base}.bib?through=1>; rel="alternate"; type="application/x-bibtex"`,
    );
    expect(response.headers.get("link")).toContain(
      `<${base}.csl.json?through=1>; rel="alternate"; type="application/vnd.citationstyles.csl+json"`,
    );
  }
  const history = await f.read(`/p/${PROBLEM}/statements.json?through=1`);
  expect(history.headers.get("link")).not.toContain(".bib");
  control(f, "#1", "hidden", 1);
  const redirect = await f.read(base + "?through=1", {
    headers: { accept: "application/x-bibtex" },
  });
  expect(redirect.headers.get("location")).toBe(base + ".bib?through=1");
  const withheld = await f.read(redirect.headers.get("location") ?? "", {
    method: "HEAD",
    headers: { "if-none-match": "*" },
  });
  expect(withheld.status).toBe(404);
  expect(withheld.headers.get("link")).toBeNull();
});

test("a comparison reads nonadjacent published statements at one fixed cut across all faces", async () => {
  const f = await fixture();
  await f.revise("Finite trees with a distinguished edge.");
  const base = `/p/${PROBLEM}/statements/compare`;
  const query = "?from=2&to=4";
  const json = await f.read(base + ".json" + query);
  expect(json.status).toBe(200);
  const face = StatementComparisonResponseSchema.parse(await json.json());
  expect(face.changed_fields).toContain("scope");
  expect(face.changed_fields).not.toContain("falsifier");
  expect(face.cursor).toBe(3);
  expect(face.before).toEqual((await loadStatementVersion(f.db, PROBLEM, 2)).face.statement);
  expect(face.after).toEqual((await loadStatementVersion(f.db, PROBLEM, 4)).face.statement);
  await f.revise("A later change outside the comparison.");
  const pinned = query + "&through=3";
  const pinnedJson = await f.read(base + ".json" + pinned);
  expect(await pinnedJson.json()).toEqual(face);
  expect(pinnedJson.headers.get("etag")).toBe(json.headers.get("etag"));
  for (const [format, accept] of [
    ["md", "*/*"],
    ["json", "application/json"],
    ["html", "text/html"],
  ] as const) {
    const location = base + "." + format + pinned;
    const redirect = await f.read(base + pinned, { method: "HEAD", headers: { accept } });
    expect(redirect.status).toBe(308);
    expect(redirect.headers.get("vary")).toBe("Accept");
    expect(redirect.headers.get("location")).toBe(location);
    const explicit = await f.read(location, { headers: { accept: "application/x-bibtex" } });
    expect(explicit.status).toBe(200);
    expect(explicit.headers.get("content-location")).toBe(location);
    expect(explicit.headers.get("link")).toContain('rel="canonical"');
    const body = await explicit.text();
    expect(body).toContain("Finite labelled trees.");
    expect(body).toContain("Finite trees with a distinguished edge.");
    expect(body).not.toContain("A later change outside the comparison.");
    if (format === "html") {
      expect(explicit.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(body).not.toContain("<script>");
    }
    const head = await f.read(location, { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    expect(head.headers.get("etag")).toBe(explicit.headers.get("etag"));
    expect(
      (await f.read(location, { headers: { "if-none-match": head.headers.get("etag") ?? "" } }))
        .status,
    ).toBe(304);
  }
  f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(PROBLEM);
  const unlisted = await f.read(base + ".json" + pinned);
  expect(unlisted.headers.get("cache-control")).toBe("private, no-store");
  expect(unlisted.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  const marker = "Previously recorded distinction between the two finite-tree problems.";
  const missing = buildStatementComparison(
    PROBLEM,
    face.cursor,
    { ...face.before, distinct_because: marker },
    face.after,
  );
  const markdown = renderProjection(statementComparisonProjection(missing), "md").body;
  expect(markdown).toContain(marker);
  expect(markdown).toContain("No value recorded in this publication.");
});

test("a comparison withholds both sides when either publication is unavailable", async () => {
  const f = await fixture();
  const path = `/p/${PROBLEM}/statements/compare.json?from=2&to=3&through=2`;
  const readable = await f.read(path);
  expect(readable.status).toBe(200);
  const face = StatementComparisonResponseSchema.parse(await readable.json());
  const options = { headers: { "if-none-match": readable.headers.get("etag") ?? "" } };
  for (const target of ["#1", `${PROBLEM}@3`]) {
    control(f, target, "hidden", 1);
    const hidden = await f.read(path, options);
    expect(hidden.status).toBe(404);
    expect(hidden.headers.get("etag")).toBeNull();
    expect(hidden.headers.get("link")).toBeNull();
    const body = await hidden.text();
    expect(body).not.toContain(face.before.statement);
    expect(body).not.toContain(face.after.publication.event_id);
    control(f, target, "visible", 2);
    expect((await f.read(path, options)).status).toBe(304);
  }
  let batches = 0;
  const db = Object.assign(Object.create(f.db) as D1Database, {
    async batch<T = unknown>(statements: D1PreparedStatement[]) {
      batches++;
      expect(statements).toHaveLength(3);
      await redactEventContent(
        f.db,
        face.before.publication.event_id,
        "privacy",
        new Date().toISOString(),
      );
      return f.db.batch<T>(statements);
    },
  });
  await expect(
    loadStatementComparison(db, PROBLEM, { from: 2, to: 3, through: 2 }),
  ).rejects.toMatchObject({ code: "not-found" });
  expect(batches).toBe(1);
  const redacted = await f.read(path, { ...options, method: "HEAD" });
  expect(redacted.status).toBe(404);
  expect(await redacted.text()).toBe("");
});

test("comparison selectors reject ambiguous, unpublished and outside-cut inputs", async () => {
  const f = await fixture();
  const base = `/p/${PROBLEM}/statements/compare.json?`;
  for (const bad of [
    "",
    "from=2",
    "from=3&to=2",
    "from=2&to=2",
    "from=02&to=3",
    "from=2&to=3&through=3",
    "from=2&to=3&through=1&through=2",
    "from=2&from=1&to=3",
    "from=2&to=3&after=1",
  ]) {
    expect((await f.read(base + bad)).status, bad).toBe(400);
  }
  for (const absent of ["from=1&to=3", "from=2&to=7", "from=2&to=3&through=1"]) {
    const response = await f.read(base + absent);
    expect(response.status, absent).toBe(404);
    expect(await response.json()).toMatchObject({ code: "PROBLEM_NOT_FOUND" });
  }
});
