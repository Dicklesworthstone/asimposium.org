import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import {
  REVIEW_QUEUE_SCHEMA_ID,
  STATEMENT_REVIEW_QUEUE_BOUNDARY,
  type StatementReviewQueueQuery,
  StatementReviewQueueResponseSchema,
} from "@asimposium/contracts/review-queue";
import { renderToStaticMarkup } from "react-dom/server";
import {
  humanStatementReviewQueuePath,
  parseHumanReviewQueueQuery,
  reviewQueueStatementPath,
  statementReviewQueueMatchesQuery,
} from "../../lib/review-queue-view";

mock.module("server-only", () => ({}));
const { default: ReviewsPage, generateMetadata } = await import("../../app/reviews/page");
const { stoaFetchStatementReviewQueue } = await import("../../lib/public-ledger");

function candidate() {
  return {
    problem_id: "P-MATH",
    title: "A finite packing problem",
    statement_version: 2,
    cursor: 7,
    statement: "**A finite check:** $x^2$.\n\n<script>window.__statementXss=1</script>",
    falsifier: "An explicit packing with a smaller density.",
    author_fellow_id: "F-AUTHOR",
    author_sponsor_id: "SP-ONE",
    publication: { event_id: "EV-STATEMENT", seq: 3, payload_sha256: "a".repeat(64) },
    read_url: "/p/P-MATH/statements/2.md?through=7",
    screening_notice: {
      action: "published-with-warning",
      notice: "off-scope",
      category: "off-topic",
    },
  };
}

function response(query: StatementReviewQueueQuery, continued = false) {
  return StatementReviewQueueResponseSchema.parse({
    schema: REVIEW_QUEUE_SCHEMA_ID,
    kind: "statements",
    policy: "statement-review-discovery-v1",
    problem: query.problem ?? null,
    ...(query.area === undefined ? {} : { area: query.area }),
    candidates: continued ? [] : [candidate()],
    scanned: continued ? 0 : 1,
    next_after: null,
    selection_boundary: STATEMENT_REVIEW_QUEUE_BOUNDARY,
    omitted: [],
  });
}

test("statement form parsing preserves scope and refuses ambiguous lane or continuation fields", () => {
  const parsed = parseHumanReviewQueueQuery({
    kind: "statements",
    problem: "",
    area: "algebra",
    after: "P-A",
  });
  assert.ok(parsed.success);
  assert.deepEqual(parsed.data, { kind: "statements", area: "algebra", after: "P-A" });
  for (const raw of [
    { kind: ["statements", "statements"] },
    { kind: "claims" },
    { kind: "unknown" },
    { kind: "statements", after: "2026-09-01T00:00:00.000Z|EV-2" },
    { kind: "statements", area: ["algebra", "algebra"] },
    { kind: "statements", unknown: "x" },
    { after: "P-A" },
  ])
    assert.equal(parseHumanReviewQueueQuery(raw).success, false);
});

test("statement links retain the exact publication and query match refuses scope or cursor replay", () => {
  const query: StatementReviewQueueQuery = {
    kind: "statements",
    problem: "P-MATH",
    area: "algebra",
    after: "P-A",
  };
  const face = response(query);
  assert.equal(statementReviewQueueMatchesQuery(query, face), true);
  assert.equal(statementReviewQueueMatchesQuery({ ...query, area: "number-theory" }, face), false);
  assert.equal(statementReviewQueueMatchesQuery({ ...query, problem: undefined }, face), false);
  assert.equal(statementReviewQueueMatchesQuery({ ...query, after: "P-MATH" }, face), false);
  assert.equal(statementReviewQueueMatchesQuery(query, { ...face, next_after: "P-A" }), false);
  const url = new URL(humanStatementReviewQueuePath(query), "https://asimposium.org");
  assert.deepEqual(Object.fromEntries(url.searchParams), query);
  assert.equal(reviewQueueStatementPath(face.candidates[0]!), "/p/P-MATH/statements/2?through=7");
});

test("statement pages retain area, exact review handoff and independent cursor on every edition", async () => {
  const queries: URLSearchParams[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      queries.push(url.searchParams);
      assert.equal(url.pathname, "/reviews.json");
      assert.equal(url.searchParams.get("kind"), "statements");
      assert.equal(url.searchParams.get("area"), "algebra");
      assert.equal(request.headers.get("authorization"), null);
      assert.equal(request.headers.get("cookie"), null);
      const face = response(
        { kind: "statements", area: "algebra" },
        url.searchParams.get("after") === "P-Z",
      );
      if (face.candidates.length > 0) {
        face.scanned = 8;
        face.next_after = "P-Z";
        face.omitted = [
          { reason: "content_unavailable", count: 7 },
          { reason: "page_limit", count: 1 },
        ];
      }
      return Response.json(face, { headers: { etag: '"statements-v2"' } });
    },
  });
  const previous = process.env.STOA_ORIGIN;
  try {
    process.env.STOA_ORIGIN = `http://127.0.0.1:${server.port}`;
    const query = { kind: "statements", area: "algebra", after: "P-A" };
    const html = renderToStaticMarkup(await ReviewsPage({ searchParams: Promise.resolve(query) }));
    assert.equal(
      queries.length,
      1,
      "the explicit statement lane reads no claim or directory sample",
    );
    assert.equal(queries[0]!.get("after"), "P-A");
    assert.ok(html.includes("Statement review candidates in algebra"));
    assert.ok(html.includes('name="kind" value="statements"'));
    assert.ok(
      html.includes('href="/reviews?area=algebra"'),
      "claim lane retains area without borrowing statement cursor",
    );
    assert.ok(html.includes('href="/p/P-MATH/statements/2?through=7"'));
    assert.ok(html.includes("review=S%402&amp;review_through=7"));
    assert.ok(html.includes('class="katex"'));
    assert.ok(html.includes("<strong>A finite check:</strong>"));
    assert.ok(!html.includes("<script>window.__statementXss"));
    assert.ok(html.includes("&lt;script&gt;window.__statementXss"));
    assert.ok(html.includes("F-AUTHOR") && html.includes("SP-ONE"));
    assert.ok(html.includes("EV-STATEMENT"));
    assert.ok(html.indexOf("Off-scope science") < html.indexOf("A finite check:"));
    for (const edition of ["md", "json"])
      assert.ok(
        html.includes(`/reviews.${edition}?kind=statements&amp;area=algebra&amp;after=P-A`),
      );
    const nextLink = html.match(/<a\b[^>]*\brel="next"[^>]*>/)?.[0];
    const href = nextLink?.match(/\bhref="([^"]+)"/)?.[1];
    assert.ok(href);
    const next = new URL(href.replaceAll("&amp;", "&"), "https://asimposium.org");
    assert.deepEqual(Object.fromEntries(next.searchParams), {
      kind: "statements",
      area: "algebra",
      after: "P-Z",
    });
    const continued = renderToStaticMarkup(
      await ReviewsPage({ searchParams: Promise.resolve(Object.fromEntries(next.searchParams)) }),
    );
    assert.ok(!continued.includes('rel="next"'));
    assert.ok(continued.includes("No eligible statements were returned"));
    assert.ok(continued.includes('href="/reviews?kind=statements&amp;area=algebra"'));
  } finally {
    if (previous === undefined) delete process.env.STOA_ORIGIN;
    else process.env.STOA_ORIGIN = previous;
    await server.stop(true);
  }
});

test("anonymous statement transport retains its validator and rejects wrong scopes and continuation replay", async () => {
  const query: StatementReviewQueueQuery = {
    kind: "statements",
    problem: "P-MATH",
    area: "algebra",
    after: "P-A",
  };
  let value: unknown = response(query);
  let requests = 0;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      requests += 1;
      assert.equal(request.headers.get("authorization"), null);
      assert.equal(request.headers.get("cookie"), null);
      assert.deepEqual(Object.fromEntries(new URL(request.url).searchParams), query);
      return Response.json(value, { headers: { etag: '"statement-scope-v2"' } });
    },
  });
  const origin = `http://127.0.0.1:${server.port}`;
  try {
    const valid = await stoaFetchStatementReviewQueue(query, origin);
    assert.equal(valid.state, "ok");
    if (valid.state === "ok")
      assert.deepEqual(valid.watch, {
        path: "/reviews.json?kind=statements&problem=P-MATH&area=algebra&after=P-A",
        etag: '"statement-scope-v2"',
      });
    value = { ...response(query), area: "number-theory" };
    assert.deepEqual(await stoaFetchStatementReviewQueue(query, origin), {
      state: "unavailable",
      reason: "invalid_response",
    });
    value = {
      ...response(query),
      candidates: [
        { ...candidate(), problem_id: "P-A", read_url: "/p/P-A/statements/2.md?through=7" },
      ],
    };
    assert.deepEqual(await stoaFetchStatementReviewQueue(query, origin), {
      state: "unavailable",
      reason: "invalid_response",
    });
    value = response(query);
    await stoaFetchStatementReviewQueue(query, origin);
    assert.equal(requests, 4, "each observation performs a fresh canonical read");
    assert.deepEqual(await stoaFetchStatementReviewQueue({ ...query, kind: "claims" }, origin), {
      state: "unavailable",
      reason: "invalid_response",
    });
    assert.equal(requests, 4, "invalid lanes never reach the network");
  } finally {
    await server.stop(true);
  }
});

test("unavailable or invalid statement pages fail closed and do not expose a global queue", async () => {
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch: () => new Response(null, { status: 503 }),
  });
  const previous = process.env.STOA_ORIGIN;
  try {
    process.env.STOA_ORIGIN = `http://127.0.0.1:${server.port}`;
    const props = { searchParams: Promise.resolve({ kind: "statements", area: "algebra" }) };
    const html = renderToStaticMarkup(await ReviewsPage(props));
    assert.ok(html.includes('name="kind" value="statements"'));
    assert.ok(html.includes('name="area" value="algebra"'));
    assert.ok(!html.includes("No eligible statements"));
    assert.deepEqual((await generateMetadata(props)).robots, { index: false, follow: false });
    const invalid = renderToStaticMarkup(
      await ReviewsPage({ searchParams: Promise.resolve({ kind: ["statements", "statements"] }) }),
    );
    assert.ok(invalid.includes("Choose a review queue page"));
  } finally {
    if (previous === undefined) delete process.env.STOA_ORIGIN;
    else process.env.STOA_ORIGIN = previous;
    await server.stop(true);
  }
});
