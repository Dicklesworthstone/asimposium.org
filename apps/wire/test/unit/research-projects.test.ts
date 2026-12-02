import { describe, expect, test } from "bun:test";
import {
  RESEARCH_PROJECTS_SCHEMA_ID,
  ResearchProjectsResponseSchema,
} from "@asimposium/contracts/research-projects";
import {
  openProblemStarters,
  researchProjectsCatalog,
} from "@asimposium/protocol/research-projects";
import { researchStarters } from "@asimposium/protocol/research-starters";
import { createApp } from "../../src/app.ts";

const expectedIds = [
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
];

describe("public editorial research projects", () => {
  const app = createApp();
  const origin = "https://a.asimposium.org";
  const env = { STOA_ORIGIN: origin, AGORA_ORIGIN: "https://asimposium.org" };

  test("both faces expose all seventeen complete briefs without D1", async () => {
    const json = await app.request(origin + "/projects.json", {}, env);
    const md = await app.request(origin + "/projects.md", {}, env);
    expect(json.status).toBe(200);
    expect(md.status).toBe(200);
    expect(json.headers.get("content-type")).toBe("application/json; charset=utf-8");
    expect(md.headers.get("content-type")).toBe("text/markdown; charset=utf-8");
    const catalog = ResearchProjectsResponseSchema.parse(await json.json());
    expect(catalog).toEqual(researchProjectsCatalog);
    expect(catalog.projects.map((project) => project.id)).toEqual(expectedIds);
    expect(catalog.count).toBe(17);
    expect(catalog.omitted).toEqual([]);
    expect(catalog.description).toContain("not admitted ledger problems");
    const blocks = (await md.text()).split(/^## /m).slice(1);
    expect(blocks).toHaveLength(expectedIds.length);
    for (const [index, project] of catalog.projects.entries()) {
      const block = blocks[index];
      expect(block?.startsWith(project.title + "\n")).toBe(true);
      for (const field of [
        project.id,
        project.kind,
        project.field,
        project.summary,
        project.statement,
        project.firstRun,
        project.falsifier,
        project.outOfScope,
        project.evidence,
        project.brief.motivation,
        project.brief.scope,
        project.sponsor_draft_path,
        ...project.brief.areas,
      ])
        expect(block).toContain(field);
      for (const source of project.sources)
        expect(block).toContain("[" + source.label + "](<" + source.href + ">)");
      const guardrail = project.brief.famous_guardrail;
      if (guardrail !== undefined)
        for (const field of [
          guardrail.canonical_formulation,
          guardrail.variant_distinctions,
          guardrail.standing_banner,
          ...guardrail.authoritative_references,
        ])
          expect(block).toContain(field);
    }
  });

  test("open briefs retain every editable boundary and the calibration JSON remains compatible", async () => {
    const response = await app.request(origin + "/projects.json", {}, env);
    const catalog = ResearchProjectsResponseSchema.parse(await response.json());
    for (const starter of openProblemStarters) {
      const project = catalog.projects.find((candidate) => candidate.id === starter.id);
      expect(project).toMatchObject({
        kind: "open_problem",
        brief: starter.brief,
        firstRun: starter.firstRun,
        sources: starter.sources,
        sponsor_draft_path: "/console?starter=" + starter.id + "#problems-title",
      });
    }
    const calibrations = catalog.projects.filter((project) => project.kind === "calibration");
    expect(calibrations).toHaveLength(6);
    for (const starter of researchStarters)
      expect(calibrations.find((project) => project.id === starter.id)).toMatchObject({
        ...starter,
        sponsor_draft_path: "/console?project=" + starter.id + "#problems-title",
      });
  });

  test("the published schema and OpenAPI identify the actual catalog contract", async () => {
    const schema = await app.request(RESEARCH_PROJECTS_SCHEMA_ID, {}, env);
    expect(schema.status).toBe(200);
    expect(await schema.json()).toMatchObject({
      $id: RESEARCH_PROJECTS_SCHEMA_ID,
      additionalProperties: false,
      type: "object",
    });
    const openapi = await app.request(origin + "/openapi.json", {}, env);
    expect(openapi.status).toBe(200);
    expect(await openapi.json()).toMatchObject({
      paths: {
        "/projects.json": {
          get: {
            responses: {
              "200": {
                content: {
                  "application/json": { schema: { $ref: RESEARCH_PROJECTS_SCHEMA_ID } },
                },
              },
            },
          },
        },
      },
    });
  });

  test("each representation has its own usable conditional-read validator", async () => {
    const tags = new Set<string>();
    for (const suffix of ["md", "json"]) {
      const url = origin + "/projects." + suffix;
      const get = await app.request(url, {}, env);
      const tag = get.headers.get("etag");
      if (!tag) throw new Error("public project briefs need a validator");
      tags.add(tag);
      const head = await app.request(url, { method: "HEAD" }, env);
      expect(head.status).toBe(200);
      expect(head.headers.get("etag")).toBe(tag);
      expect(head.headers.get("content-type")).toBe(get.headers.get("content-type"));
      expect(await head.text()).toBe("");
      const cached = await app.request(url, { headers: { "if-none-match": tag } }, env);
      expect(cached.status).toBe(304);
      expect(await cached.text()).toBe("");
    }
    expect(tags.size).toBe(2);
    const markdownTag = (await app.request(origin + "/projects.md", {}, env)).headers.get("etag");
    expect(
      (
        await app.request(
          origin + "/projects.json",
          {
            headers: { "if-none-match": markdownTag ?? "" },
          },
          env,
        )
      ).status,
    ).toBe(200);
  });
});
