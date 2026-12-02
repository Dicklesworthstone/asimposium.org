import { expect, test } from "bun:test";
import { SaveProblemBriefRequestSchema } from "../../src/problems.ts";
import {
  generateResearchProjectsSchema,
  RESEARCH_PROJECTS_SCHEMA_ID,
  ResearchProjectSchema,
  ResearchProjectsResponseSchema,
} from "../../src/research-projects.ts";
import fixtures from "../fixtures/research-projects.json";

test("valid editorial fixtures fill private editors without creating identities", () => {
  const catalog = ResearchProjectsResponseSchema.parse(fixtures.valid);
  expect(catalog.projects.map((project) => project.kind)).toEqual(["open_problem", "calibration"]);
  for (const project of catalog.projects) {
    expect(SaveProblemBriefRequestSchema.parse(project.brief)).toEqual(project.brief);
    expect(project.brief).not.toHaveProperty("id");
    expect(project.brief).not.toHaveProperty("assigned_fellow_id");
  }
});

test("invalid golden patches reject forged handoffs, unsafe sources and metadata drift", () => {
  const project = fixtures.valid.projects[0];
  if (project === undefined) throw new Error("Missing open-project golden");
  for (const invalid of fixtures.invalid_project_patches)
    expect(
      ResearchProjectSchema.safeParse({ ...project, ...invalid.patch }).success,
      invalid.name,
    ).toBe(false);
  for (const key of ["id", "expected_version", "assigned_fellow_id"])
    expect(
      ResearchProjectSchema.safeParse({
        ...project,
        brief: { ...project.brief, [key]: key === "expected_version" ? 1 : "foreign" },
      }).success,
      key,
    ).toBe(false);
  expect(
    ResearchProjectSchema.safeParse({
      ...project,
      brief: { ...project.brief, scope: undefined },
    }).success,
  ).toBe(false);
  expect(
    ResearchProjectSchema.safeParse({
      ...project,
      sources: [{ href: "https://example.org/different", label: "A different source" }],
    }).success,
  ).toBe(false);
});

test("calibration aliases cannot disagree with the shared source or editable experiment", () => {
  const calibration = fixtures.valid.projects[1];
  if (calibration === undefined) throw new Error("Missing calibration golden");
  for (const patch of [
    { source: { href: "https://example.org/different", label: "A different source" } },
    { area: "combinatorics" },
    { firstRun: "A different calibration experiment." },
  ])
    expect(ResearchProjectSchema.safeParse({ ...calibration, ...patch }).success).toBe(false);
});

test("editorial text keeps its bytes and agrees with the served schema at the edges", () => {
  const schema = JSON.parse(generateResearchProjectsSchema());
  const maximum = schema.properties.description.maxLength;
  expect(maximum).toBeGreaterThan(1);
  for (const [description, valid] of [
    ["  readable text  ", true],
    [" ".repeat(5), false],
    ["x".repeat(maximum), true],
    [` ${"x".repeat(maximum)}`, false],
  ] as const) {
    const candidate = { ...fixtures.valid, description };
    const parsed = ResearchProjectsResponseSchema.safeParse(candidate);
    expect(parsed.success, description).toBe(valid);
    if (parsed.success) expect(parsed.data.description).toBe(description);
  }
});

test("complete catalog bounds reject dropped rows, duplicate identities and invented omissions", () => {
  const catalog = fixtures.valid;
  for (const patch of [
    { projects: catalog.projects.slice(1) },
    { projects: [catalog.projects[0], catalog.projects[0]] },
    { count: 0, projects: [] },
    { count: 65 },
    { omitted: ["page_limit"] },
    { ledger_status: "published" },
  ])
    expect(ResearchProjectsResponseSchema.safeParse({ ...catalog, ...patch }).success).toBe(false);
  const schema = JSON.parse(generateResearchProjectsSchema());
  expect(schema.$id).toBe(RESEARCH_PROJECTS_SCHEMA_ID);
  expect(schema.additionalProperties).toBe(false);
  expect(schema.properties.projects.maxItems).toBe(64);
});
