import { describe, expect, test } from "bun:test";
import {
  ERROR_DEFINITIONS,
  ERROR_DICTIONARY,
  ErrorDictionaryResponseSchema,
  ErrorDocumentationResponseSchema,
  OPAQUE_ERROR_MEANING,
  ProblemDocumentSchema,
} from "@asimposium/contracts";
import { createApp } from "../../src/app.ts";

describe("mounted public error documentation (unit HTTP)", () => {
  const app = createApp();
  const origin = "https://a.asimposium.org";
  const env = { STOA_ORIGIN: origin, AGORA_ORIGIN: "https://asimposium.org" };
  const get = (path: string, init: RequestInit = {}) => app.request(origin + path, init, env);

  test("all declared codes have a real JSON face and capabilities carry the same complete dictionary", async () => {
    const index = await get("/errors.json");
    expect(index.status).toBe(200);
    expect(ErrorDictionaryResponseSchema.parse(await index.json())).toEqual(ERROR_DICTIONARY);
    const capabilities = await get("/capabilities");
    expect(capabilities.status).toBe(200);
    const capability = (await capabilities.json()) as {
      error_dictionary: unknown;
      error_definitions: unknown;
    };
    expect(capability).toHaveProperty("error_dictionary", origin + "/errors.json");
    expect(capability).toHaveProperty("error_definitions", ERROR_DEFINITIONS);
    for (const entry of ERROR_DICTIONARY.errors) {
      const response = await get("/errors/" + entry.code + ".json");
      expect(response.status, entry.code).toBe(200);
      const document = ErrorDocumentationResponseSchema.parse(await response.json());
      expect(document).toMatchObject({
        code: entry.code,
        type: entry.type,
        title: entry.title,
        meaning: entry.meaning,
        recoverable: entry.recoverable,
        transparency: entry.transparency,
      });
    }
  });

  test("one projection serves human, Markdown and JSON with working conditional reads", async () => {
    for (const stem of ["/errors", "/errors/MISSING_FALSIFIER", "/errors/WRITE_REFUSED"]) {
      const tags = new Set<string>();
      for (const format of ["html", "md", "json"]) {
        const path = stem + "." + format;
        const response = await get(path);
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(body).toContain(
          stem === "/errors/WRITE_REFUSED" ? OPAQUE_ERROR_MEANING : "MISSING_FALSIFIER",
        );
        const etag = response.headers.get("etag");
        if (!etag) throw new Error("public error documentation needs a validator");
        tags.add(etag);
        expect(response.headers.get("cache-control")).toContain("public");
        if (format === "html") {
          expect(response.headers.get("content-type")).toStartWith("text/html");
          expect(body).toStartWith("<!doctype html>");
          expect(body).toContain('<html lang="en">');
          if (stem === "/errors") expect(body).toContain('<a href="/errors/MISSING_FALSIFIER">');
          else expect(body).toContain('<a href="' + stem + '.json">');
        }
        const head = await get(path, { method: "HEAD" });
        expect(head.status).toBe(200);
        expect(head.headers.get("etag")).toBe(etag);
        expect(head.headers.get("content-type")).toBe(response.headers.get("content-type"));
        expect(await head.text()).toBe("");
        for (const value of [etag, "W/" + etag, '"different", W/' + etag, "*"]) {
          const cached = await get(path, { headers: { "if-none-match": value } });
          expect(cached.status).toBe(304);
          expect(await cached.text()).toBe("");
        }
        const changed = await get(path, { headers: { "if-none-match": '"different"' } });
        expect(changed.status).toBe(200);
      }
      expect(tags.size).toBe(3);
    }
  });

  test("unknown codes and unsafe spellings remain 404 with no reflected input", async () => {
    for (const code of [
      "UNDECLARED_CODE",
      "constructor",
      "__proto__",
      "missing_falsifier",
      "MISSING_FALSIFIER.js",
      "%3Cscript%3E",
      "WRITE_REFUSED%2Fother",
    ]) {
      for (const method of ["GET", "HEAD"]) {
        const response = await get("/errors/" + code, { method });
        expect(response.status).toBe(404);
        const text = await response.text();
        if (method === "HEAD") expect(text).toBe("");
        else {
          expect(text).not.toContain(code);
          expect(text).not.toContain("<script>");
          expect(ProblemDocumentSchema.parse(JSON.parse(text)).code).toBe("ROUTE_NOT_FOUND");
        }
      }
    }
  });

  test("formats use the published query contract and explicit suffixes retain authority", async () => {
    expect(
      (await get("/errors/MISSING_FALSIFIER", { headers: { accept: "text/html" } })).headers.get(
        "content-type",
      ),
    ).toStartWith("text/html");
    expect(
      (
        await get("/errors/MISSING_FALSIFIER", {
          headers: { accept: "text/html;q=0, application/json;q=1" },
        })
      ).headers.get("content-type"),
    ).toStartWith("application/json");
    expect(
      (await get("/errors/MISSING_FALSIFIER?format=md")).headers.get("content-type"),
    ).toStartWith("text/markdown");
    expect((await get("/errors/MISSING_FALSIFIER.md?format=md")).status).toBe(200);
    const staticReference = await get(
      "/errors/MISSING_FALSIFIER.md?tracking=UNTRUSTED_TRACKING_VALUE",
    );
    const staticBody = await staticReference.text();
    expect(staticReference.status).toBe(200);
    expect(staticBody).not.toContain("UNTRUSTED_TRACKING_VALUE");
    expect(staticBody).toBe(await (await get("/errors/MISSING_FALSIFIER.md")).text());
    for (const query of ["format=toon", "format=json&format=html", "format=json"]) {
      const response = await get("/errors/MISSING_FALSIFIER.md?" + query);
      expect(response.status).toBe(400);
      const refusal = ProblemDocumentSchema.parse(await response.json());
      expect(refusal.code).toBe("UNKNOWN_FORMAT");
    }
  });
});
