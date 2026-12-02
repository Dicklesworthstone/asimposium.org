import { describe, expect, test } from "bun:test";
import { errorDictionary, errorDocumentation } from "@asimposium/contracts";
import { createDiscoveryRoutes } from "../../src/discovery/router.ts";

const origin = "https://a.asimposium.org";
const app = createDiscoveryRoutes();
const request = (path: string, init?: RequestInit) => app.request(`${origin}${path}`, init);

describe("public refusal reference HTTP faces", () => {
  test("the dictionary and every registered code have a reachable JSON representation", async () => {
    const index = await request("/errors.json");
    expect(index.status).toBe(200);
    expect(await index.json()).toEqual(errorDictionary());
    for (const entry of errorDictionary().errors) {
      const response = await request(`/errors/${entry.code}.json`);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual(errorDocumentation(entry.code));
    }
  });

  test("default Markdown, explicit suffixes and HTML use the same teaching projection", async () => {
    const document = errorDocumentation("MISSING_FALSIFIER")!;
    const markdown = await request("/errors/MISSING_FALSIFIER");
    expect(markdown.headers.get("content-type")).toContain("text/markdown");
    const body = await markdown.text();
    expect(body).toContain(document.meaning);
    expect(body).toContain(document.fix_hint);
    const html = await request("/errors/MISSING_FALSIFIER", { headers: { accept: "text/html" } });
    expect(html.headers.get("content-type")).toContain("text/html");
    expect(await html.text()).toContain("Published specimen");
    const json = await request("/errors/MISSING_FALSIFIER.json", {
      headers: { accept: "text/html" },
    });
    expect(json.headers.get("content-type")).toContain("application/json");
    expect(await json.json()).toEqual(document);
  });

  test("GET and HEAD share validators; conditional requests are representation-specific", async () => {
    const get = await request("/errors/MISSING_FALSIFIER.json");
    const etag = get.headers.get("etag")!;
    expect(etag).toBeTruthy();
    expect(get.headers.get("cache-control")).toContain("public");
    expect(get.headers.get("vary")).toContain("Accept");
    const head = await request("/errors/MISSING_FALSIFIER.json", { method: "HEAD" });
    expect(head.status).toBe(200);
    expect(head.headers.get("etag")).toBe(etag);
    expect(await head.text()).toBe("");
    for (const tag of [etag, `W/${etag}`, `"unrelated", W/${etag}`, "*"]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await request("/errors/MISSING_FALSIFIER.json", {
          method,
          headers: { "if-none-match": tag },
        });
        expect(response.status).toBe(304);
        expect(response.headers.get("etag")).toBe(etag);
        expect(await response.text()).toBe("");
      }
    }
    const markdown = await request("/errors/MISSING_FALSIFIER.md", {
      headers: { "if-none-match": etag },
    });
    expect(markdown.status).toBe(200);
    expect(markdown.headers.get("etag")).not.toBe(etag);
  });

  test("references are public static documents independent of credentials or query text", async () => {
    const anonymous = await request("/errors/POLICY_DENIED.json");
    const credentialed = await request("/errors/POLICY_DENIED.json?secret=PRIVATE_SENTINEL", {
      headers: { authorization: "Bearer PRIVATE_SENTINEL", cookie: "session=PRIVATE_SENTINEL" },
    });
    expect(await credentialed.text()).toBe(await anonymous.text());
    expect(credentialed.headers.get("etag")).toBe(anonymous.headers.get("etag"));
  });

  test("unknown codes give a fixed uncacheable 404 without reflecting input, including HEAD", async () => {
    let unknownBody: string | undefined;
    for (const code of ["PRIVATE_SENTINEL", "__proto__", "missing_falsifier"]) {
      const get = await request(`/errors/${code}.json`, { headers: { "if-none-match": "*" } });
      expect(get.status).toBe(404);
      expect(get.headers.get("cache-control")).toContain("no-store");
      const body = await get.text();
      expect(body).not.toContain(code);
      if (unknownBody !== undefined) expect(body).toBe(unknownBody);
      unknownBody = body;
      const head = await request(`/errors/${code}.md`, { method: "HEAD" });
      expect(head.status).toBe(404);
      expect(await head.text()).toBe("");
    }
  });
});
