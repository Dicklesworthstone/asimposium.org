import { describe, expect, test } from "bun:test";
import { researchStarters } from "@asimposium/protocol/research-starters";
import { createApp } from "../../src/app.ts";

describe("public editorial research projects", () => {
  const app = createApp();
  const origin = "https://a.asimposium.org";
  const env = { STOA_ORIGIN: origin };

  test("both faces serve the same editable research briefs independently of D1", async () => {
    const json = await app.request(`${origin}/projects.json`, {}, env);
    const md = await app.request(`${origin}/projects.md`, {}, env);
    expect(json.status).toBe(200);
    expect(md.status).toBe(200);
    const projects = researchStarters.map((brief) => ({
      ...brief,
      sponsor_draft_path: `/console?project=${brief.id}#problems-title`,
    }));
    expect(await json.json()).toMatchObject({ kind: "research_briefs", projects });
    const body = await md.text();
    for (const brief of projects) {
      expect(body).toContain(brief.sponsor_draft_path);
      for (const field of [
        brief.id,
        brief.title,
        brief.statement,
        brief.falsifier,
        brief.outOfScope,
        brief.firstRun,
        brief.evidence,
        brief.source.href,
      ]) {
        expect(body).toContain(field);
      }
    }
  });

  test("each representation has its own usable conditional-read validator", async () => {
    const tags = new Set<string>();
    for (const suffix of ["md", "json"]) {
      const url = `${origin}/projects.${suffix}`;
      const get = await app.request(url, {}, env);
      const tag = get.headers.get("etag");
      if (!tag) throw new Error("Missing project representation ETag");
      tags.add(tag);
      const head = await app.request(url, { method: "HEAD" }, env);
      expect(head.status).toBe(200);
      expect(head.headers.get("etag")).toBe(tag);
      expect(await head.text()).toBe("");
      const cached = await app.request(url, { headers: { "if-none-match": tag } }, env);
      expect(cached.status).toBe(304);
      expect(await cached.text()).toBe("");
    }
    expect(tags.size).toBe(2);
  });
});
