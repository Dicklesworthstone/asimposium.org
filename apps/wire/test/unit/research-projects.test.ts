import { describe, expect, test } from "bun:test";
import { ResearchProjectsCatalogSchema } from "@asimposium/contracts";
import { researchProjectsCatalog } from "@asimposium/protocol/research-starters";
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
    const catalog = ResearchProjectsCatalogSchema.parse(await json.json());
    expect(catalog).toEqual(researchProjectsCatalog);
    expect(catalog.projects.map((brief) => brief.id)).toEqual([
      "seven-symbol-superpermutation",
      "ramsey-40-vertices",
      "pack-26-unit-squares",
      "sorting-network-17",
      "no-three-in-line-75",
      "costas-array-32",
      "smaller-five-color-unit-distance",
      "three-cubes-114",
      "vdw-two-colors-3704",
      "sign-matrix-determinant-23",
      "toi-700-additional-transit",
      "kepler-transit",
      "small-graphs",
      "decaying-vortex",
      "unit-fractions",
      "union-closed",
      "three-cubes",
    ]);
    expect(catalog.omitted).toEqual([]);
    const body = await md.text();
    for (const brief of catalog.projects) {
      expect(body).toContain(brief.sponsor_draft_path);
      for (const field of [
        brief.id,
        brief.title,
        brief.statement,
        brief.falsifier,
        brief.outOfScope,
        brief.firstRun,
        brief.evidence,
        brief.motivation,
        brief.scope,
        ...brief.sources.map((source) => source.href),
        ...(brief.famous_guardrail?.authoritative_references ?? []),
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
