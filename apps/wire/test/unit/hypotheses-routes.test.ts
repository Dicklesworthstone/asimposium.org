import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { HypothesesResponseSchema } from "@asimposium/contracts/hypotheses";
import { createApp } from "../../src/app";
import type { Env } from "../../src/env";

// Mounted application seam; reader SQL is exercised by hypotheses-read.test.
function fixture(hypothesisId = "H-1", problemId = "P-DEMO") {
  let reads = 0,
    hidden = false,
    withdrawn = false;
  const moderationTargets: [unknown, unknown][] = [];
  let moderationResult: unknown = {
    success: true,
    results: [{ problem_hidden: 0, claim_hidden: 0 }],
  };
  const payload = JSON.stringify({
    route: "Distinct route",
    mechanism: "A construction",
    falsifier: "Counterexample",
    expected_evidence: null,
    discriminating_predictions: [],
    origin: "proposed",
    body_md: "Published work product",
  });
  const digest = createHash("sha256").update(payload).digest("hex");
  const event = {
    event_id: "EV-1",
    seq: 1,
    object_version: 1,
    created_at: "2026-09-01T00:00:00.000Z",
    payload_sha256: digest,
    fellow_id: "F-A",
    sponsor_id: "SP-A",
    session_id: "S-A",
    model_self_declared: "declared-model",
    harness_self_declared: "harness",
  };
  const db = {
    prepare(query: string) {
      // The gateway's moderation read (app.ts faceIsHidden) answers "nothing
      // hidden" and stays outside this fixture's snapshot-read accounting.
      if (query.includes("AS problem_hidden")) {
        return {
          bind(scope: unknown, claim: unknown) {
            moderationTargets.push([scope, claim]);
            return {
              all: async () => {
                // A different problem is visible: querying a canonical prefix
                // cannot stand in for checking the actual legacy problem.
                if (scope !== problemId)
                  return { success: true, results: [{ problem_hidden: 0, claim_hidden: 0 }] };
                if (moderationResult instanceof Error) throw moderationResult;
                return moderationResult;
              },
            };
          },
        };
      }
      reads++;
      return {
        bind() {
          return {};
        },
      };
    },
    async batch() {
      const row = {
        problem_id: problemId,
        hypothesis_id: hypothesisId,
        creations: 1,
        ...event,
        payload_json: withdrawn ? null : payload,
        last_event_id: event.event_id,
        last_seq: 1,
        last_type: "hypothesis.created",
        last_version: 1,
        last_created_at: event.created_at,
        last_payload_sha256: digest,
        last_payload_json: withdrawn ? null : payload,
        last_fellow_id: "F-A",
        last_sponsor_id: "SP-A",
        last_session_id: "S-A",
        last_model_self_declared: "declared-model",
        last_harness_self_declared: "harness",
      };
      return [
        { results: hidden ? [] : [{ id: problemId, public_seq: 1, cursor: 1, unlisted: 0 }] },
        { results: [row] },
      ];
    },
  } as unknown as Env["DB"];
  const env = {
    DB: db,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
  } as Env;
  const app = createApp();
  return {
    get: (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://a.asimposium.org${path}`, init), env),
    reads: () => reads,
    moderationTargets: () => moderationTargets,
    hide: () => {
      hidden = true;
    },
    withdraw: () => {
      withdrawn = true;
    },
    moderation: (result: unknown) => {
      moderationResult = result;
    },
  };
}
test("exact legacy atomic hypothesis ids retain item redirects and all complete public faces", async () => {
  const id = `H-${"abcdef01".repeat(8)}`;
  const f = fixture(id);
  const redirect = await f.get(`/p/P-DEMO/hypotheses/${id}`);
  expect(redirect.status).toBe(308);
  expect(redirect.headers.get("location")).toBe(`/p/P-DEMO/hypotheses/${id}.md`);
  for (const format of ["json", "md", "html"]) {
    const response = await f.get(`/p/P-DEMO/hypotheses/${id}.${format}`);
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain(id);
    expect(body).toContain("Published work product");
  }
  for (const invalid of [`H-${"a".repeat(63)}`, `H-${"a".repeat(65)}`, `H-${"g".repeat(64)}`])
    expect((await f.get(`/p/P-DEMO/hypotheses/${invalid}.json`)).status).toBe(404);
});
for (const format of ["json", "md", "html"]) {
  test(`mounted hypothesis ${format} route is not swallowed by legacy quarantine`, async () => {
    const f = fixture(),
      res = await f.get(`/p/P-DEMO/hypotheses.${format}`);
    expect(res.status).toBe(200);
    expect(res.headers.get("etag")).toBeTruthy();
    const body = await res.text();
    expect(body).toContain("Distinct route");
    if (format === "json")
      expect(HypothesesResponseSchema.parse(JSON.parse(body)).hypotheses[0]?.hypothesis_id).toBe(
        "H-1",
      );
  });
}
test("invalid repeated queries and unsupported suffixes do not touch D1", async () => {
  const f = fixture();
  for (const q of ["?after=01", "?through=1&through=2", "?liveOnly=true", "?after=2&through=1"]) {
    expect((await f.get(`/p/P-DEMO/hypotheses.json${q}`)).status).toBe(400);
  }
  const unknown = await f.get("/p/P-DEMO/hypotheses.toon");
  expect(unknown.status).toBe(404);
  expect(((await unknown.json()) as any).code).toBe("ROUTE_NOT_FOUND");
  expect(f.reads()).toBe(0);
});
test("current withdrawal invalidates prior conditional responses", async () => {
  const f = fixture(),
    path = "/p/P-DEMO/hypotheses.json";
  const first = await f.get(path),
    etag = first.headers.get("etag")!;
  expect((await f.get(path, { headers: { "if-none-match": etag } })).status).toBe(304);
  f.withdraw();
  const changed = await f.get(path, { headers: { "if-none-match": etag } });
  expect(changed.status).toBe(200);
  expect(((await changed.json()) as any).hypotheses[0].content).toBeNull();
  f.hide();
  const missing = await f.get(path, { headers: { "if-none-match": etag } });
  expect(missing.status).toBe(404);
  expect(((await missing.json()) as any).code).toBe("PROBLEM_NOT_FOUND");
});
test("HEAD never returns scientific bytes and anonymous discovery publishes these routes", async () => {
  const f = fixture(),
    head = await f.get("/p/P-DEMO/hypotheses.md", { method: "HEAD" });
  expect(head.status).toBe(200);
  expect(await head.text()).toBe("");
  const schema = await f.get("/schemas/hypotheses.v1.json");
  expect(schema.status).toBe(200);
  expect(((await schema.json()) as any).properties.response).toBeDefined();
  const capabilities = await f.get("/capabilities");
  expect(
    ((await capabilities.json()) as { operations: { method: string; path: string }[] }).operations
      .filter((operation) => operation.method === "GET")
      .map((operation) => operation.path),
  ).toContain("/p/{id}/hypotheses.json");
});

for (const [name, result, status = 500] of [
  ["lost connection", new Error("D1_ERROR: Network connection lost."), 503],
  ["failed D1 result", { success: false, results: [] }],
  [
    "failure carrying a clear-looking row",
    { success: false, results: [{ problem_hidden: 0, claim_hidden: 0 }] },
  ],
  ["missing success marker", { results: [{ problem_hidden: 0, claim_hidden: 0 }] }],
  ["missing row", { success: true, results: [] }],
  ["missing field", { success: true, results: [{ problem_hidden: 0 }] }],
  ["non-boolean flag", { success: true, results: [{ problem_hidden: 0, claim_hidden: 2 }] }],
  ["text flag", { success: true, results: [{ problem_hidden: "0", claim_hidden: 0 }] }],
  [
    "ambiguous rows",
    {
      success: true,
      results: [
        { problem_hidden: 0, claim_hidden: 0 },
        { problem_hidden: 1, claim_hidden: 0 },
      ],
    },
  ],
  [
    "missing moderation table",
    new Error("D1_ERROR: no such table: content_controls: SQLITE_ERROR"),
  ],
] as [string, unknown, number?][]) {
  test(`public moderation recheck fails closed on ${name}, including conditional and HEAD reads`, async () => {
    const f = fixture();
    const path = "/p/P-DEMO/hypotheses.json";
    const before = await f.get(path);
    expect(before.status).toBe(200);
    expect(await before.text()).toContain("Published work product");
    const etag = before.headers.get("etag");
    expect(etag).toBeTruthy();
    if (etag === null) throw new Error("The visible hypothesis has no validator.");
    expect((await f.get(path, { headers: { "if-none-match": etag } })).status).toBe(304);
    f.moderation(result);
    for (const method of ["GET", "HEAD"]) {
      for (const headers of [new Headers(), new Headers({ "if-none-match": etag })]) {
        const response = await f.get(path, { method, headers });
        expect(response.status).toBe(status);
        expect(response.headers.get("retry-after")).toBe(status === 503 ? "5" : null);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        expect(response.headers.get("content-type")).toBe(
          "application/problem+json; charset=utf-8",
        );
        for (const name of ["etag", "last-modified", "content-length", "content-location", "link"])
          expect(response.headers.get(name)).toBeNull();
        const text = await response.text();
        expect(text).not.toContain("Published work product");
        expect(text).not.toContain("Distinct route");
        if (method === "HEAD") expect(text).toBe("");
        else expect(JSON.parse(text)).toMatchObject({ code: "INTERNAL_ERROR", status });
      }
    }
  });
}

test("a successful late moderation hide overrides a previously cacheable response", async () => {
  const f = fixture();
  const path = "/p/P-DEMO/hypotheses.json";
  const before = await f.get(path);
  expect(before.status).toBe(200);
  const etag = before.headers.get("etag");
  if (etag === null) throw new Error("The visible hypothesis has no validator.");
  for (const flags of [
    { problem_hidden: 1, claim_hidden: 0 },
    { problem_hidden: 0, claim_hidden: 1 },
  ]) {
    f.moderation({ success: true, results: [flags] });
    const hidden = await f.get(path, { headers: { "if-none-match": etag } });
    expect(hidden.status).toBe(403);
    expect(hidden.headers.get("etag")).toBeNull();
    expect(hidden.headers.get("cache-control")).toBe("no-store");
    expect(await hidden.json()).toMatchObject({ code: "CONTENT_HIDDEN" });
  }
});

for (const [problemId, path] of [
  ["P-DEMO", "/p/%50-DEMO/hypotheses.json"],
  ["p.legacy", "/p/p.legacy/hypotheses.json"],
  ["P-DEMO.legacy", "/p/P-DEMO.legacy/hypotheses/H-1.json"],
  ["P-DEMO.md", "/p/P-DEMO.md/hypotheses.json"],
  ["p:legacy", "/%70/p%3Alegacy/hypotheses.json"],
] as const) {
  test(`the accepted ${path} spelling rechecks its complete decoded problem scope`, async () => {
    const f = fixture("H-1", problemId);
    const before = await f.get(path);
    expect(before.status).toBe(200);
    expect(await before.text()).toContain("Published work product");
    const etag = before.headers.get("etag");
    if (etag === null) throw new Error("The visible hypothesis has no validator.");
    expect((await f.get(path, { headers: { "if-none-match": etag } })).status).toBe(304);
    for (const [state, status, code] of [
      [{ success: true, results: [{ problem_hidden: 1, claim_hidden: 0 }] }, 403, "CONTENT_HIDDEN"],
      [
        { success: false, results: [{ problem_hidden: 0, claim_hidden: 0 }] },
        500,
        "INTERNAL_ERROR",
      ],
    ] as const) {
      f.moderation(state);
      for (const method of ["GET", "HEAD"]) {
        const response = await f.get(path, { method, headers: { "if-none-match": etag } });
        expect(response.status).toBe(status);
        expect(response.headers.get("cache-control")).toContain("no-store");
        expect(response.headers.get("etag")).toBeNull();
        const body = await response.text();
        expect(body).not.toContain("Published work product");
        expect(body).not.toContain("Distinct route");
        if (method === "HEAD") expect(body).toBe("");
        else expect(JSON.parse(body)).toMatchObject({ code, status });
      }
    }
    expect(f.moderationTargets()).toEqual(Array.from({ length: 6 }, () => [problemId, null]));
  });
}

test("rejected encoded scopes and redirects perform no scientific or moderation reads", async () => {
  const f = fixture();
  for (const [path, status] of [
    ["/p/P-DEMO%2Fchild/hypotheses.json", 400],
    ["/p/P-DEMO%252Fchild/hypotheses.json", 400],
    ["/p/P-DEMO%ZZ/hypotheses.json", 400],
    ["/p%2FP-DEMO/hypotheses.json", 404],
    ["/%70/%50-DEMO/hypotheses", 308],
  ] as const) {
    const response = await f.get(path);
    expect(response.status).toBe(status);
    expect(await response.text()).not.toContain("Published work product");
  }
  expect(f.reads()).toBe(0);
  expect(f.moderationTargets()).toEqual([]);
});
