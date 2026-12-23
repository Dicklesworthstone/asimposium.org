import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { EventTailResponseSchema } from "@asimposium/contracts/event-tail";
import { createApp } from "../../src/app.ts";
import type { Env } from "../../src/env.ts";

/** Real SQLite query execution through the mounted app; not a deployed D1 proof. */
function fixture() {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE problems (id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER,
      canonical_problem_id TEXT);
    CREATE TABLE events (id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, type TEXT,
      object_kind TEXT, object_id TEXT, object_version INTEGER, created_at TEXT,
      payload_sha256 TEXT, actor_fellow_id TEXT, actor_sponsor_id TEXT, actor_session_id TEXT,
      model_string_self_declared TEXT, harness TEXT, writer_credential_id TEXT);
    CREATE TABLE event_content (event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT,
      redaction_reason TEXT);
    CREATE TABLE screening_publications (event_id TEXT PRIMARY KEY, provenance_json TEXT NOT NULL);
    CREATE TABLE content_controls (problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    INSERT INTO problems VALUES ('P-DEMO', 1, 'open', 0, NULL);`);
  const digest = "a".repeat(64);
  sql
    .prepare(
      "INSERT INTO events VALUES ('E-1','P-DEMO',1,'claim.created','claim','C-1',1,?,?, 'F-1','S-1','SES-1','model','harness','PRIVATE-CREDENTIAL-CANARY')",
    )
    .run("2026-09-15T00:00:00.000Z", digest);
  sql
    .prepare("INSERT INTO event_content VALUES ('E-1', ?, 'PRIVATE-CONTENT-CANARY', NULL, NULL)")
    .run(digest);
  let reads = 0;
  const db = {
    prepare(query: string) {
      reads++;
      return {
        bind(...values: (string | number | null)[]) {
          return { all: async <T>() => ({ results: sql.prepare(query).all(...values) as T[] }) };
        },
      };
    },
  };
  // No enrollment credentials: anonymous event reads must not construct that stack.
  const production = {
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
  };
  const app = createApp();
  return {
    sql,
    readCount: () => reads,
    call: (
      path: string,
      init: RequestInit = {},
      origins: Pick<Env, "STOA_ORIGIN" | "AGORA_ORIGIN"> = production,
    ) =>
      app.request(`https://a.asimposium.org${path}`, init, {
        DB: db,
        ...origins,
      } as unknown as Env),
  };
}

describe("W6.4 production dispatch", () => {
  test("JSON and NDJSON are public mounted routes, not quarantine or enrollment fallbacks", async () => {
    const f = fixture();
    try {
      const json = await f.call("/p/P-DEMO/events.json");
      expect(json.status).toBe(200);
      const page = EventTailResponseSchema.parse(await json.json());
      expect(page.events.map((event) => event.seq)).toEqual([1]);
      expect(page.page_end.next_cursor).toBe(1);
      const ndjson = await f.call("/p/P-DEMO/events.ndjson");
      expect(ndjson.status).toBe(200);
      expect(ndjson.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
      const text = await ndjson.text();
      expect(text).not.toContain("PRIVATE-");
      const lines = text
        .trimEnd()
        .split("\n")
        .map((line) => JSON.parse(line));
      expect(lines.slice(0, -1)).toEqual(page.events);
      expect(lines.at(-1).control).toBe("page_end");
      expect(lines.at(-1).next_cursor).toBe(1);
      expect(f.readCount()).toBe(2);
    } finally {
      f.sql.close();
    }
  });
  test("each tail and feed response emits one OPS.2a line without bodies or private refs", async () => {
    const f = fixture();
    const lines: string[] = [];
    const original = console.info;
    console.info = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      for (const path of [
        "/p/P-DEMO/events.json",
        "/p/P-DEMO/events?format=sse",
        "/p/P-DEMO/feed.rss",
      ])
        expect((await f.call(path)).status).toBe(200);
    } finally {
      console.info = original;
      f.sql.close();
    }
    const records = lines
      .filter((line) => line.includes('"facility":"OPS.2a"') && line.includes('"stage":"event-'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.map((r) => [r.stage, r.format, r.status, r.events])).toEqual([
      ["event-tail", "json", 200, 1],
      ["event-tail", "sse", 200, 1],
      ["event-feed", "rss", 200, 1],
    ]);
    expect(Object.keys(records[0] ?? {}).sort()).toEqual(
      [
        "facility",
        "stage",
        "problem_id",
        "format",
        "since",
        "through",
        "next_cursor",
        "has_more",
        "events",
        "omitted",
        "bytes",
        "etag",
        "status",
        "wait",
        "render_ms",
      ].sort(),
    );
    const joined = lines.join("\n");
    expect(joined).not.toContain("PRIVATE-CONTENT-CANARY");
    expect(joined).not.toContain("PRIVATE-CREDENTIAL-CANARY");
  });

  test("invalid/repeated query parameters are refused before D1 without reflection", async () => {
    const f = fixture();
    try {
      for (const query of [
        "since=01",
        "since=0&since=1",
        "limit=201",
        "token=PRIVATE-QUERY-CANARY",
        "wait=26",
        "wait=01",
        "wait=1.5",
        "wait=1&wait=1",
      ]) {
        const response = await f.call(`/p/P-DEMO/events.json?${query}`);
        expect(response.status).toBe(400);
        const text = await response.text();
        expect(text).toContain("CURSOR_INVALID");
        expect(text).not.toContain("PRIVATE-QUERY-CANARY");
      }
      expect(f.readCount()).toBe(0);
    } finally {
      f.sql.close();
    }
  });
  test("private and missing problems are indistinguishable even with a previous ETag", async () => {
    const f = fixture();
    try {
      const first = await f.call("/p/P-DEMO/events.json");
      const etag = first.headers.get("etag") ?? "";
      f.sql.exec("UPDATE problems SET status='private-draft'");
      const hidden = await f.call("/p/P-DEMO/events.json", { headers: { "if-none-match": etag } });
      const missing = await f.call("/p/P-MISSING/events.json");
      expect(hidden.status).toBe(404);
      expect(await hidden.text()).toBe(await missing.text());
      expect(hidden.headers.get("cache-control")).toBe("private, no-store");
    } finally {
      f.sql.close();
    }
  });
  test("HEAD and ETag work; a missing sequence is an error, never a completed page", async () => {
    const f = fixture();
    try {
      const first = await f.call("/p/P-DEMO/events.json");
      const head = await f.call("/p/P-DEMO/events.json", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(await head.text()).toBe("");
      expect(head.headers.get("etag")).toBe(first.headers.get("etag"));
      const cached = await f.call("/p/P-DEMO/events.json", {
        headers: { "if-none-match": first.headers.get("etag") ?? "" },
      });
      expect(cached.status).toBe(304);
      f.sql.exec("UPDATE problems SET public_seq=2");
      const broken = await f.call("/p/P-DEMO/events.ndjson");
      expect(broken.status).toBe(500);
      const text = await broken.text();
      expect(text).toContain("INTERNAL_ERROR");
      expect(text).not.toContain('"control":"page_end"');
      expect(text).not.toContain("PRIVATE-");
    } finally {
      f.sql.close();
    }
  });
  test("unsupported nested spellings remain quarantined without reading D1", async () => {
    const f = fixture();
    try {
      for (const path of [
        "/p/P-DEMO/events.sse",
        "/p/P-DEMO/events.json/extra",
        "/p/P-DEMO%2Fprivate/events.json",
      ]) {
        const response = await f.call(path);
        expect(response.status).toBe(404);
        expect(await response.text()).toContain("ROUTE_NOT_FOUND");
      }
      expect(f.readCount()).toBe(0);
    } finally {
      f.sql.close();
    }
  });
  test("TOON format emits canonical @toon-format/toon after lossless round-trip check", async () => {
    const f = fixture();
    try {
      const jsonResponse = await f.call("/p/P-DEMO/events.json");
      expect(jsonResponse.status).toBe(200);
      const canonical = EventTailResponseSchema.parse(await jsonResponse.json());

      const response = await f.call("/p/P-DEMO/events.toon");
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("text/toon; charset=utf-8");
      const text = await response.text();
      expect(text).not.toContain("id|seq|type|object_id|created_at|caused_by|causality_omitted");
      expect(text).not.toContain("[control:page_end|");
      const { parseEventTailToon } = await import("../../src/ledger/event-tail-http.ts");
      const parsed = parseEventTailToon(text);
      expect(parsed).toEqual(canonical);
      expect(parsed.events[0]?.event?.id).toBe("E-1");
      expect(parsed.events[0]?.event?.type).toBe("claim.created");
      expect(parsed.events[0]?.event?.actor.fellow_id).toBeTruthy();
      expect(parsed.page_end.next_cursor).toBe(1);
      expect(parsed.page_end.has_more).toBe(false);
    } finally {
      f.sql.close();
    }
  });
  test("negotiated /events route handles format param and Accept headers", async () => {
    const f = fixture();
    try {
      const toonRes = await f.call("/p/P-DEMO/events?format=toon");
      expect(toonRes.status).toBe(200);
      expect(toonRes.headers.get("content-type")).toBe("text/toon; charset=utf-8");
      const toonAcceptRes = await f.call("/p/P-DEMO/events", {
        headers: { accept: "text/toon" },
      });
      expect(toonAcceptRes.status).toBe(200);
      expect(toonAcceptRes.headers.get("content-type")).toBe("text/toon; charset=utf-8");
      const plainAcceptRes = await f.call("/p/P-DEMO/events", {
        headers: { accept: "text/plain" },
      });
      expect(plainAcceptRes.status).toBe(200);
      expect(plainAcceptRes.headers.get("content-type")).toBe("application/json; charset=utf-8");
      const ndjsonRes = await f.call("/p/P-DEMO/events", {
        headers: { accept: "application/x-ndjson" },
      });
      expect(ndjsonRes.status).toBe(200);
      expect(ndjsonRes.headers.get("content-type")).toBe("application/x-ndjson; charset=utf-8");
      const badRes = await f.call("/p/P-DEMO/events?format=yaml");
      expect(badRes.status).toBe(400);
      expect(await badRes.text()).toContain("UNKNOWN_FORMAT");
    } finally {
      f.sql.close();
    }
  });
  test("an SSE reconnect advances beyond the URL cursor without rewinding it", async () => {
    const f = fixture();
    try {
      for (const format of ["format=sse&", ""]) {
        const path = `/p/P-DEMO/events?${format}since=0&limit=1&through=1`;
        const headers = { accept: "text/event-stream" };
        const initial = await f.call(path, { headers });
        expect(await initial.text()).toContain("id: 1\n");
        const resume = { ...headers, "last-event-id": "1" };
        const next = await f.call(path, {
          headers: { ...resume, "if-none-match": initial.headers.get("etag") ?? "" },
        });
        expect(next.status).toBe(200);
        const body = await next.text();
        expect(body).not.toContain("id: 1\n");
        expect(body).toContain('"since":1');
        expect(body).toContain('"next_cursor":1');
        const head = await f.call(path, { method: "HEAD", headers: resume });
        expect(head.headers.get("etag")).toBe(next.headers.get("etag"));
        expect(await head.text()).toBe("");
        const cached = await f.call(path, {
          headers: { ...resume, "if-none-match": next.headers.get("etag") ?? "" },
        });
        expect(cached.status).toBe(304);
        expect(cached.headers.get("vary")?.toLowerCase()).toContain("last-event-id");
      }
      const lower = await f.call("/p/P-DEMO/events?format=sse&since=1", {
        headers: { "last-event-id": "0" },
      });
      expect(await lower.text()).toContain('"since":1');
      const explicit = await f.call("/p/P-DEMO/events?format=json&since=0", {
        headers: { "last-event-id": "1", accept: "text/event-stream" },
      });
      expect(EventTailResponseSchema.parse(await explicit.json()).page_end.since).toBe(0);
    } finally {
      f.sql.close();
    }
  });
  test("invalid SSE resume coordinates cannot mask one another", async () => {
    const f = fixture();
    try {
      for (const [query, last] of [
        ["since=0", "01"],
        ["since=0", "1,2"],
        ["since=0", "9007199254740992"],
        ["since=0&since=1", "1"],
        ["since=00", "1"],
        ["since=0&through=0", "1"],
      ] as const) {
        const response = await f.call(`/p/P-DEMO/events?format=sse&${query}`, {
          headers: { "last-event-id": last },
        });
        expect(response.status).toBe(400);
        expect(await response.text()).toContain("CURSOR_INVALID");
      }
      expect(f.readCount()).toBe(0);
    } finally {
      f.sql.close();
    }
  });
  test("event and feed negotiation respects quality, exclusions, aliases and explicit URLs", async () => {
    const f = fixture();
    try {
      for (const [path, accept, expected] of [
        ["events", "text/event-stream;q=0, application/json", "application/json"],
        ["events", "text/event-stream;q=.1, application/x-ndjson;q=.8", "application/x-ndjson"],
        ["events", "TEXT/TOON", "text/toon"],
        ["events", 'application/json;note="text/event-stream, text/toon"', "application/json"],
        ["events", "text/toon-extra", "application/json"],
        ["events", "*/*", "application/json"],
        ["events?format=toon", "application/json", "text/toon"],
        ["events.ndjson", "text/event-stream", "application/x-ndjson"],
        ["feed", "application/atom+xml;q=0, application/rss+xml", "application/rss+xml"],
        ["feed", "application/atom+xml;q=.3, application/json", "application/feed+json"],
        ["feed", "application/feed+json;q=0, */*", "application/rss+xml"],
        ["feed", "APPLICATION/ATOM+XML", "application/atom+xml"],
        ["feed", "*/*", "application/rss+xml"],
        ["feed.atom", "application/json", "application/atom+xml"],
      ] as const) {
        const res = await f.call(`/p/P-DEMO/${path}`, { headers: { accept } });
        expect(res.status).toBe(200);
        expect(res.headers.get("content-type")).toBe(`${expected}; charset=utf-8`);
      }
      const bad = await f.call("/p/P-DEMO/events?format=private-format-marker");
      expect(bad.status).toBe(400);
      expect(await bad.text()).not.toContain("private-format-marker");
    } finally {
      f.sql.close();
    }
  });
  test("a wildcard inside an unrelated opaque tag cannot suppress events or feeds", async () => {
    const f = fixture();
    try {
      for (const path of ["events.json", "events?format=sse", "feed", "feed.atom"]) {
        const url = `/p/P-DEMO/${path}`;
        const fresh = await f.call(url, { headers: { "if-none-match": 'W/"a,*,b"' } });
        expect(fresh.status).toBe(200);
        expect(await fresh.text()).toContain("E-1");
        const header = `"other\\", W/${fresh.headers.get("etag")}`;
        const cached = await f.call(url, { headers: { "if-none-match": header } });
        expect(cached.status).toBe(304);
      }
    } finally {
      f.sql.close();
    }
  });
  test("Last-Event-ID header resumes from cursor when since is omitted", async () => {
    const f = fixture();
    try {
      const res = await f.call("/p/P-DEMO/events.json", { headers: { "last-event-id": "1" } });
      expect(res.status).toBe(200);
      const page = EventTailResponseSchema.parse(await res.json());
      expect(page.events).toHaveLength(0);
      expect(page.page_end.since).toBe(1);
      expect(page.page_end.next_cursor).toBe(1);
    } finally {
      f.sql.close();
    }
  });
  for (const path of ["events.md?since=0&through=1", "feed.rss", "feed.atom", "feed.json"]) {
    test(`${path} revalidates current withdrawal at an unchanged public cursor`, async () => {
      const f = fixture();
      try {
        const url = `/p/P-DEMO/${path}`;
        const before = await f.call(url);
        const original = await before.text();
        const etag = before.headers.get("etag");
        expect(before.status).toBe(200);
        if (!etag) throw new Error(`Missing initial ETag for ${path}`);
        f.sql.exec("INSERT INTO content_controls VALUES ('P-DEMO','C-1@1','hidden',1)");
        const hidden = await f.call(url, { headers: { "If-None-Match": etag } });
        expect(hidden.status).toBe(200);
        expect(hidden.headers.get("etag")).not.toBe(etag);
        expect(hidden.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
        const text = await hidden.text();
        expect(text).toContain("E-1");
        expect(text).toContain("Content unavailable");
        expect(text).not.toContain("/claims/C-1@1");
        expect(text).not.toContain("PRIVATE-");
        const hiddenTag = hidden.headers.get("etag");
        if (!hiddenTag) throw new Error(`Missing withheld ETag for ${path}`);
        const current = { "If-None-Match": hiddenTag };
        expect((await f.call(url, { headers: current })).status).toBe(304);
        f.sql.exec("INSERT INTO content_controls VALUES ('P-DEMO','C-1@1','visible',2)");
        const restored = await f.call(url, { headers: current });
        expect(restored.status).toBe(200);
        expect(restored.headers.get("etag")).toBe(etag);
        expect(await restored.text()).toBe(original);
        if (path.startsWith("events.")) {
          expect(original).toContain("/p/P-DEMO/claims/C-1@1.json?through=1");
          expect(original).toContain("Event envelopes only");
        } else {
          expect(original).toContain("https://asimposium.org/r/p/P-DEMO/events/1");
          expect(text).toContain("https://asimposium.org/r/p/P-DEMO/events/1");
        }
      } finally {
        f.sql.close();
      }
    });
  }
  test("listed Markdown histories point to current feeds while keeping the next poll separate", async () => {
    const f = fixture();
    try {
      const path = "/p/P-DEMO/events.md?since=0&through=1";
      const listed = await f.call(path);
      const text = await listed.text();
      for (const suffix of ["rss", "atom", "json"]) {
        expect(text).toContain(`(/p/P-DEMO/feed.${suffix})`);
      }
      expect(text).toContain("Poll: /p/P-DEMO/events.json?since=1&limit=50");
      const etag = listed.headers.get("etag");
      if (!etag) throw new Error("Missing history ETag");
      f.sql.exec("UPDATE problems SET unlisted=1");
      const unlisted = await f.call(path, {
        headers: { "If-None-Match": etag },
      });
      expect(unlisted.status).toBe(200);
      expect(unlisted.headers.get("cache-control")).toBe("private, no-store");
      expect(await unlisted.text()).not.toContain("/feed.");
    } finally {
      f.sql.close();
    }
  });

  test("feeds are served at exact suffixes and via Accept negotiation", async () => {
    const f = fixture();
    try {
      const rss = await f.call("/p/P-DEMO/feed.rss");
      expect(rss.status).toBe(200);
      expect(rss.headers.get("content-type")).toBe("application/rss+xml; charset=utf-8");
      expect(await rss.text()).toContain('<rss version="2.0"');

      const atom = await f.call("/p/P-DEMO/feed.atom");
      expect(atom.status).toBe(200);
      expect(atom.headers.get("content-type")).toBe("application/atom+xml; charset=utf-8");
      const xml = await atom.text();
      expect(xml).toContain('<feed xmlns="http://www.w3.org/2005/Atom"');
      expect(xml.split("<entry>")[0]).toContain("<author><name>ASImposium public ledger</name>");

      const jsonFeed = await f.call("/p/P-DEMO/feed.json");
      expect(jsonFeed.status).toBe(200);
      expect(jsonFeed.headers.get("content-type")).toBe("application/feed+json; charset=utf-8");
      expect(await jsonFeed.text()).toContain("https://jsonfeed.org/version/1.1");

      const neg = await f.call("/p/P-DEMO/feed", { headers: { accept: "application/atom+xml" } });
      expect(neg.status).toBe(200);
      expect(neg.headers.get("content-type")).toBe("application/atom+xml; charset=utf-8");
      expect(neg.headers.get("vary")).toBe("Accept");
    } finally {
      f.sql.close();
    }
  });
  for (const [suffix, accept] of [
    ["rss", "application/rss+xml"],
    ["atom", "application/atom+xml"],
    ["json", "application/feed+json"],
  ] as const) {
    test(`${suffix} feed links and validators follow the configured deployment`, async () => {
      const f = fixture();
      const staging = {
        STOA_ORIGIN: "https://a-staging.asimposium.org",
        AGORA_ORIGIN: "https://staging.asimposium.org",
      };
      try {
        const feed = "/p/P-DEMO/feed";
        const path = `${feed}.${suffix}`;
        const production = await f.call(path);
        const prior = production.headers.get("etag");
        if (!prior) throw new Error("missing production feed validator");
        const original = await production.text();
        expect(original).toContain(`https://a.asimposium.org${path}`);
        expect(original).toContain("https://asimposium.org/r/p/P-DEMO/events/1");
        expect(original).toContain("urn:asimposium:P-DEMO:event:E-1");
        const current = await f.call(path, { headers: { "if-none-match": prior } }, staging);
        expect(current.status).toBe(200);
        const tag = current.headers.get("etag");
        if (!tag) throw new Error("missing staging feed validator");
        expect(tag).not.toBe(prior);
        const body = await current.text();
        expect(body).toBe(
          original
            .replaceAll("https://a.asimposium.org", staging.STOA_ORIGIN)
            .replaceAll("https://asimposium.org", staging.AGORA_ORIGIN),
        );
        const negotiated = await f.call(feed, { headers: { accept } }, staging);
        expect(await negotiated.text()).toBe(body);
        expect(negotiated.headers.get("etag")).toBe(tag);
        const cached = await f.call(
          feed,
          { method: "HEAD", headers: { accept, "if-none-match": tag } },
          staging,
        );
        expect(cached.status).toBe(304);
        expect(cached.headers.get("vary")).toBe("Accept");
        expect(await cached.text()).toBe("");
      } finally {
        f.sql.close();
      }
    });
  }
  test("feeds refuse missing or mismatched origins before reading the ledger", async () => {
    const f = fixture();
    try {
      for (const origins of [
        {},
        { STOA_ORIGIN: "https://a.asimposium.org", AGORA_ORIGIN: "https://staging.asimposium.org" },
        { STOA_ORIGIN: "https://a-staging.asimposium.org", AGORA_ORIGIN: "https://asimposium.org" },
        { STOA_ORIGIN: "http://127.0.0.1:8787", AGORA_ORIGIN: "http://127.0.0.1:3000" },
      ]) {
        const result = await f.call("/p/P-DEMO/feed.json", {}, origins);
        expect(result.status).toBe(500);
        expect(result.headers.get("cache-control")).toBe("private, no-store");
        const head = await f.call("/p/P-DEMO/feed", { method: "HEAD" }, origins);
        expect(head.status).toBe(result.status);
        expect(await head.text()).toBe("");
      }
      expect(f.readCount()).toBe(0);
      expect((await f.call("/p/P-DEMO/events.json", {}, {})).status).toBe(200);
    } finally {
      f.sql.close();
    }
  });
  test("capabilities, schema and OpenAPI disclose the mounted representations", async () => {
    const f = fixture();
    try {
      const capabilities = (await (await f.call("/capabilities")).json()) as {
        operations: { method: string; path: string }[];
      };
      const reads = capabilities.operations
        .filter((operation) => operation.method === "GET")
        .map((operation) => operation.path);
      expect(reads).toContain("/p/{id}/events.json");
      expect(reads).toContain("/p/{id}/events.ndjson");
      const schema = await f.call("/schemas/event-tail.v1.json");
      expect(schema.status).toBe(200);
      const schemaText = await schema.text();
      expect(schemaText).toContain('"ndjson_page_end"');
      expect(schemaText).toContain('"wait":{"type":"string"');
      expect(schemaText).toContain("Optional wait is 0-25 seconds");
      const openapi = await (await f.call("/openapi.json")).text();
      expect(openapi).toContain('"/p/{id}/events.ndjson"');
      expect(openapi).toContain("application/x-ndjson");
      expect(openapi).toContain("#/properties/query/properties/since");
      expect(f.readCount()).toBe(0);
    } finally {
      f.sql.close();
    }
  });
});

describe("W7.3 mounted event waits", () => {
  for (const route of [
    "events.json",
    "events.ndjson",
    "events.toon",
    "events",
    "events?format=ndjson",
  ]) {
    test(`${route} accepts wait while returning an existing event immediately`, async () => {
      const f = fixture();
      try {
        const separator = route.includes("?") ? "&" : "?";
        const result = await f.call(`/p/P-DEMO/${route}${separator}since=0&wait=25`);
        expect(result.status).toBe(200);
        expect(result.headers.get("x-asimposium-wait")).toBe("immediate");
        expect(result.headers.get("cache-control")).toBe("private, no-store");
        expect(await result.text()).not.toContain("PRIVATE-");
        expect(f.readCount()).toBe(1);
      } finally {
        f.sql.close();
      }
    });
  }
  test("Last-Event-ID plus wait expires with an exact NDJSON completion witness", async () => {
    const f = fixture();
    try {
      const result = await f.call("/p/P-DEMO/events.ndjson?wait=1", {
        headers: { "last-event-id": "1" },
      });
      expect(result.status).toBe(200);
      expect(result.headers.get("x-asimposium-wait")).toBe("timeout");
      expect(result.headers.get("retry-after")).toBe("5");
      const lines = (await result.text()).trim().split("\n");
      expect(lines).toHaveLength(1);
      const end = JSON.parse(lines[0] ?? "");
      expect(end.control).toBe("page_end");
      expect(end.next_cursor).toBe(1);
      expect(end.has_more).toBe(false);
      expect(end.poll).toBe("/p/P-DEMO/events.ndjson?since=1&limit=50&wait=1");
      expect(f.readCount()).toBe(2);
    } finally {
      f.sql.close();
    }
  });
  test("a problem becoming private during a mounted wait produces no cursor", async () => {
    const f = fixture();
    const timer = setTimeout(() => f.sql.exec("UPDATE problems SET status='private-draft'"), 20);
    try {
      const result = await f.call("/p/P-DEMO/events.json?since=1&wait=1");
      expect(result.status).toBe(404);
      const body = await result.text();
      expect(body).not.toContain('"page_end"');
      expect(body).not.toContain("PRIVATE-");
    } finally {
      clearTimeout(timer);
      f.sql.close();
    }
  });
  test("HEAD and a pinned empty snapshot never hold a connection", async () => {
    const f = fixture();
    try {
      const head = await f.call("/p/P-DEMO/events.json?since=1&wait=25", { method: "HEAD" });
      expect(head.status).toBe(200);
      expect(head.headers.get("x-asimposium-wait")).toBe("immediate");
      expect(await head.text()).toBe("");
      const pinned = await f.call("/p/P-DEMO/events.json?since=1&through=1&wait=25");
      expect(pinned.status).toBe(200);
      expect(pinned.headers.get("x-asimposium-wait")).toBe("immediate");
      const page = EventTailResponseSchema.parse(await pinned.json());
      expect(page.page_end.poll).toBe("/p/P-DEMO/events.json?since=1&limit=50&wait=25");
      expect(f.readCount()).toBe(2);
    } finally {
      f.sql.close();
    }
  });
});
