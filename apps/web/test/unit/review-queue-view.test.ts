import { mock, test } from "bun:test";
import assert from "node:assert/strict";
import {
  REVIEW_QUEUE_BOUNDARY,
  REVIEW_QUEUE_SCHEMA_ID,
  type ReviewQueueItem,
  type ReviewQueueResponse,
  ReviewQueueResponseSchema,
  STATEMENT_REVIEW_QUEUE_BOUNDARY,
  StatementReviewQueueResponseSchema,
} from "@asimposium/contracts/review-queue";
import { renderToStaticMarkup } from "react-dom/server";
import {
  humanReviewQueuePath,
  normalizeReviewQueueForm,
  reviewQueueClaimPath,
  reviewQueueMatchesQuery,
} from "../../lib/review-queue-view";

mock.module("server-only", () => ({}));
const { default: ReviewsPage } = await import("../../app/reviews/page");

function face(
  problem: string | null = null,
  next: string | null = null,
  scanned = 8,
): ReviewQueueResponse {
  return { problem, next_after: next, scanned } as ReviewQueueResponse;
}
test("blank form clears problem and area filters", () => {
  assert.deepEqual(normalizeReviewQueueForm({ problem: "", area: "", after: undefined }), {});
  assert.deepEqual(normalizeReviewQueueForm({ problem: "P-MATH", after: "cursor" }), {
    problem: "P-MATH",
    after: "cursor",
  });
  assert.deepEqual(normalizeReviewQueueForm({ problem: "", area: "algebra" }), { area: "algebra" });
});
test("duplicate/unknown form fields are not silently dropped before schema validation", () => {
  const input = { problem: ["P-ONE", "P-TWO"], unknown: "x" };
  assert.deepEqual(normalizeReviewQueueForm(input), input);
  assert.deepEqual(normalizeReviewQueueForm({ after: "" }), { after: "" });
});
test("global and scoped responses cannot impersonate one another", () => {
  assert.equal(reviewQueueMatchesQuery({}, face()), true);
  assert.equal(reviewQueueMatchesQuery({}, face("P-MATH")), false);
  assert.equal(reviewQueueMatchesQuery({ problem: "P-MATH" }, face()), false);
  assert.equal(reviewQueueMatchesQuery({ problem: "P-MATH" }, face("P-OTHER")), false);
  assert.equal(reviewQueueMatchesQuery({ problem: "P-MATH" }, face("P-MATH")), true);
});
test("continuations must advance past the requested admission", () => {
  const after = "2026-09-01T00:00:00.000Z|EV-2";
  assert.equal(reviewQueueMatchesQuery({ after }, face(null, after)), false);
  assert.equal(
    reviewQueueMatchesQuery({ after }, face(null, "2026-09-01T00:00:00.000Z|EV-1")),
    false,
  );
  assert.equal(
    reviewQueueMatchesQuery({ after }, face(null, "2026-09-01T00:00:00.000Z|EV-3")),
    true,
  );
  assert.equal(reviewQueueMatchesQuery({ after }, face()), true);
});
test("area-scoped responses must match the requested area exactly", () => {
  const scoped = { ...face(), area: "algebra" };
  assert.equal(reviewQueueMatchesQuery({ area: "algebra" }, scoped), true);
  assert.equal(reviewQueueMatchesQuery({}, scoped), false);
  assert.equal(reviewQueueMatchesQuery({ area: "algebra" }, face()), false);
  assert.equal(reviewQueueMatchesQuery({ area: "number-theory" }, scoped), false);
  assert.equal(reviewQueueMatchesQuery({ problem: "P-MATH", area: "algebra" }, scoped), false);
  assert.equal(
    reviewQueueMatchesQuery(
      { problem: "P-MATH", area: "algebra" },
      {
        ...scoped,
        problem: "P-MATH",
      },
    ),
    true,
  );
});
test("a zero-scan response cannot invent another page", () => {
  assert.equal(reviewQueueMatchesQuery({}, face(null, "2026-09-01T00:00:00.000Z|EV-3", 0)), false);
});
test("human queue links retain scope and cursor without query injection", () => {
  const after = "2026-09-01T00:00:00.000Z|EV-2";
  const url = new URL(humanReviewQueuePath({ problem: "P-MATH", after }), "https://asimposium.org");
  assert.equal(url.pathname, "/reviews");
  assert.equal(url.searchParams.get("problem"), "P-MATH");
  assert.equal(url.searchParams.get("after"), after);
  assert.equal(url.searchParams.size, 2);
  assert.equal(humanReviewQueuePath({}), "/reviews");
  const scoped = new URL(humanReviewQueuePath({ problem: "P-MATH", area: "algebra", after }), url);
  assert.equal(scoped.searchParams.get("area"), "algebra");
  assert.equal(scoped.searchParams.get("problem"), "P-MATH");
  assert.equal(scoped.searchParams.get("after"), after);
  assert.equal(scoped.searchParams.size, 3);
});
test("claim links retain both immutable version and problem-local cut", () => {
  const item = { problem_id: "P-MATH", claim_id: "C-1", version: 2, cursor: 5 } as ReviewQueueItem;
  assert.equal(reviewQueueClaimPath(item), "/p/P-MATH/claims/C-1@2?through=5");
  assert.equal(
    reviewQueueClaimPath({ ...item, problem_id: "P-OTHER" }),
    "/p/P-OTHER/claims/C-1@2?through=5",
  );
});

test("the first review page discovers pending statements even without any claim candidates", async () => {
  const paths: string[] = [];
  let indexAvailable = true;
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      paths.push(url.pathname + url.search);
      assert.equal(request.headers.get("authorization"), null);
      assert.equal(request.headers.get("cookie"), null);
      assert.equal(url.pathname, "/reviews.json");
      if (url.searchParams.get("kind") === "statements") {
        if (!indexAvailable) return new Response(null, { status: 503 });
        return Response.json(
          StatementReviewQueueResponseSchema.parse({
            schema: REVIEW_QUEUE_SCHEMA_ID,
            kind: "statements",
            policy: "statement-review-discovery-v1",
            problem: null,
            candidates: [
              {
                problem_id: "P-PENDING",
                title: "Square packing",
                statement_version: 2,
                cursor: 7,
                statement: "Determine the least square packing density.",
                falsifier: "A smaller explicit packing.",
                author_fellow_id: "F-AUTHOR",
                author_sponsor_id: "SP-ONE",
                publication: { event_id: "EV-STATEMENT", seq: 3, payload_sha256: "a".repeat(64) },
                read_url: "/p/P-PENDING/statements/2.md?through=7",
              },
            ],
            scanned: 8,
            next_after: "P-Z",
            selection_boundary: STATEMENT_REVIEW_QUEUE_BOUNDARY,
            omitted: [
              { reason: "content_unavailable", count: 7 },
              { reason: "page_limit", count: 1 },
            ],
          }),
        );
      }
      return Response.json(
        ReviewQueueResponseSchema.parse({
          schema: REVIEW_QUEUE_SCHEMA_ID,
          policy: "review-discovery-v1",
          problem: null,
          candidates: [],
          scanned: 0,
          next_after: null,
          selection_boundary: REVIEW_QUEUE_BOUNDARY,
          omitted: [],
        }),
      );
    },
  });
  const previous = process.env.STOA_ORIGIN;
  try {
    process.env.STOA_ORIGIN = `http://127.0.0.1:${server.port}`;
    const html = renderToStaticMarkup(await ReviewsPage({}));
    assert.deepEqual(paths.sort(), ["/reviews.json", "/reviews.json?kind=statements"]);
    assert.ok(html.includes('href="/p/P-PENDING/statements/2?through=7"'));
    assert.ok(html.includes("Square packing"));
    assert.ok(!html.includes("Already open"));
    assert.ok(html.includes("Further admissions are available in the statement queue"));
    assert.ok(html.includes('href="/reviews?kind=statements"'));
    assert.ok(html.includes("No eligible claims were returned"));

    indexAvailable = false;
    const degraded = renderToStaticMarkup(await ReviewsPage({}));
    assert.ok(degraded.includes("The statement list is temporarily unavailable"));
    assert.ok(degraded.includes("No eligible claims were returned"));
    assert.ok(!degraded.includes("Square packing"));
  } finally {
    if (previous === undefined) delete process.env.STOA_ORIGIN;
    else process.env.STOA_ORIGIN = previous;
    await server.stop(true);
  }
});

test("review candidates render safe mathematics and retain distinct complete sources and canonical order", async () => {
  const statement = String.raw`**A finite check:** $\frac{n(n+1)}{2}$.[^source]

| n | sum |
| --- | --- |
| 2 | 3 |

<script>window.__reviewXss=1</script><img src=x onerror="window.__reviewXss=2">
[unsafe](javascript:window.__reviewXss=3)

[^source]: An independently checkable calculation.`;
  const falsifier = String.raw`A finite $n$ with $\frac{n(n+1)}{2} \ne \sum_{k=1}^n k$.[^source]

Malformed TeX remains readable: $\frac{1}{$.

[^source]: A specific counterexample, not a claim of certainty.`;
  const candidate = (claim_id: string, body: string, counterexample: string | null) => ({
    problem_id: "P-MATH",
    claim_id,
    version: 2,
    cursor: 5,
    kind: "conjecture",
    statement: body,
    falsifier: counterexample,
    disposition: "open",
    need: "cross-family-review",
    best_recorded_tier: "T1",
    direct_dependents: 2,
    dependents_capped: false,
    author_fellow_id: "F-AUTHOR",
    author_sponsor_id: "usr_author",
    created_at: "2026-11-14T00:00:00.000Z",
    read_url: `/p/P-MATH/claims/${claim_id}@2.md?through=5`,
    screening_notice: {
      action: "published-with-warning",
      notice: "off-scope",
      category: "off-topic",
    },
  });
  const data = ReviewQueueResponseSchema.parse({
    schema: REVIEW_QUEUE_SCHEMA_ID,
    policy: "review-discovery-v1",
    problem: "P-MATH",
    candidates: [
      candidate("C-2", statement, falsifier),
      candidate("C-1", statement, falsifier),
      {
        ...candidate("C-3", "A claim kind with no recorded falsifier.", null),
        statement_drift: true,
      },
    ],
    scanned: 3,
    next_after: null,
    selection_boundary: REVIEW_QUEUE_BOUNDARY,
    omitted: [],
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      assert.equal(url.pathname, "/reviews.json");
      assert.equal(url.searchParams.get("problem"), "P-MATH");
      assert.equal(request.headers.get("authorization"), null);
      assert.equal(request.headers.get("cookie"), null);
      if (url.searchParams.get("kind") === "statements")
        return Response.json({
          schema: REVIEW_QUEUE_SCHEMA_ID,
          kind: "statements",
          policy: "statement-review-discovery-v1",
          problem: "P-MATH",
          candidates: [],
          scanned: 0,
          next_after: null,
          selection_boundary: STATEMENT_REVIEW_QUEUE_BOUNDARY,
          omitted: [],
        });
      assert.equal(url.search, "?problem=P-MATH");
      return Response.json(data);
    },
  });
  const previous = process.env.STOA_ORIGIN;
  try {
    process.env.STOA_ORIGIN = `http://127.0.0.1:${server.port}`;
    const html = renderToStaticMarkup(
      await ReviewsPage({
        searchParams: Promise.resolve({ problem: "P-MATH" }),
      }),
    );
    assert.ok(html.includes('class="katex"'));
    assert.ok(html.includes("<mfrac>"));
    assert.ok(html.includes("<strong>A finite check:</strong>"));
    assert.ok(html.includes("<table>"));
    assert.ok(html.includes('data-math-rendered="false"'));
    assert.equal((html.match(/class="asimp-source"/g) ?? []).length, 5);
    const footnotes = [...html.matchAll(/id="([^"]+-fn-1)"/g)].map((match) => match[1]);
    assert.equal(footnotes.length, 4);
    assert.equal(
      new Set(footnotes).size,
      4,
      "claim and field namespaces cannot borrow another footnote",
    );
    assert.ok(html.includes("&lt;script&gt;window.__reviewXss=1&lt;/script&gt;"));
    assert.ok(!html.includes("<script>window.__reviewXss"));
    assert.ok(!html.includes('<img src="x"'));
    assert.ok(!html.includes('href="javascript:'));
    assert.ok(html.includes("Not recorded for this claim kind."));
    assert.ok(html.indexOf("P-MATH / C-2@2") < html.indexOf("P-MATH / C-1@2"));
    assert.ok(html.includes('href="/p/P-MATH/claims/C-2@2?through=5"'));
    assert.ok(html.includes("review=C-2%402&amp;review_through=5"));
    assert.ok(html.includes("Review unavailable:"));
    assert.ok(html.includes("author reanchors or revises"));
    assert.ok(!html.includes("review=C-3%402"));
    assert.ok(html.includes('href="' + process.env.STOA_ORIGIN + '/reviews.md?problem=P-MATH"'));
    assert.ok(html.includes("Best recorded qualifying review tier: T1"));
    assert.ok(html.includes("F-AUTHOR") && html.includes("usr_author"));
    assert.ok(html.indexOf("Off-scope science") < html.indexOf("A finite check:"));
    assert.ok(html.includes(REVIEW_QUEUE_BOUNDARY));
  } finally {
    if (previous === undefined) delete process.env.STOA_ORIGIN;
    else process.env.STOA_ORIGIN = previous;
    await server.stop(true);
  }
});

test("area review pages request and retain their scope through human and agent navigation", async () => {
  const after = "2026-09-01T00:00:00.000Z|EV-2";
  const requests: URL[] = [];
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: 0,
    fetch(request) {
      const url = new URL(request.url);
      requests.push(url);
      assert.equal(url.pathname, "/reviews.json");
      assert.equal(url.searchParams.get("area"), "algebra");
      assert.equal(request.headers.get("authorization"), null);
      assert.equal(request.headers.get("cookie"), null);
      if (url.searchParams.get("kind") === "statements")
        return Response.json({
          schema: REVIEW_QUEUE_SCHEMA_ID,
          kind: "statements",
          policy: "statement-review-discovery-v1",
          problem: null,
          area: "algebra",
          candidates: [],
          scanned: 0,
          next_after: null,
          selection_boundary: STATEMENT_REVIEW_QUEUE_BOUNDARY,
          omitted: [],
        });
      const first = !url.searchParams.has("after");
      return Response.json(
        ReviewQueueResponseSchema.parse({
          schema: REVIEW_QUEUE_SCHEMA_ID,
          policy: "review-discovery-v1",
          problem: null,
          area: "algebra",
          candidates: [],
          scanned: first ? 8 : 0,
          next_after: first ? after : null,
          selection_boundary: REVIEW_QUEUE_BOUNDARY,
          omitted: first ? [{ reason: "page_limit", count: 1 }] : [],
        }),
      );
    },
  });
  const previous = process.env.STOA_ORIGIN;
  try {
    process.env.STOA_ORIGIN = `http://127.0.0.1:${server.port}`;
    const html = renderToStaticMarkup(
      await ReviewsPage({
        searchParams: Promise.resolve({ area: "algebra", problem: "" }),
      }),
    );
    assert.equal(
      requests.length,
      2,
      "claim and statement discovery must both use the requested area",
    );
    assert.equal(requests.filter((url) => url.searchParams.get("kind") === "statements").length, 1);
    assert.ok(html.includes('href="/reviews?kind=statements&amp;area=algebra"'));
    assert.ok(html.includes("Claim review candidates in algebra"));
    assert.ok(html.includes('href="/reviews?area=algebra"'));
    assert.ok(html.includes('/reviews.md?area=algebra"'));
    assert.ok(html.includes('/reviews.json?area=algebra"'));
    assert.ok(html.includes('name="area"'));
    assert.ok(html.includes('value="algebra"'));
    const nextLink = html.match(/<a\b[^>]*\brel="next"[^>]*>/)?.[0];
    const continuation = nextLink?.match(/\bhref="([^"]+)"/)?.[1];
    assert.ok(continuation);
    const next = new URL(continuation.replaceAll("&amp;", "&"), "https://asimposium.org");
    assert.equal(next.searchParams.get("area"), "algebra");
    assert.equal(next.searchParams.get("after"), after);
    const nextHtml = renderToStaticMarkup(
      await ReviewsPage({
        searchParams: Promise.resolve(Object.fromEntries(next.searchParams)),
      }),
    );
    assert.equal(requests.length, 3);
    assert.equal(requests[2]!.searchParams.get("after"), after);
    assert.ok(nextHtml.includes('href="/reviews?area=algebra"'));
    assert.ok(nextHtml.includes("area=algebra&amp;after="));
    assert.ok(!nextHtml.includes('rel="next"'));
  } finally {
    if (previous === undefined) delete process.env.STOA_ORIGIN;
    else process.env.STOA_ORIGIN = previous;
    await server.stop(true);
  }
});
