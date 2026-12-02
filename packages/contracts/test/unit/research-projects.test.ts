import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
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
  const ajv = new Ajv2020({ strict: false });
  addFormats(ajv);
  const validate = ajv.compile(schema);
  const maximum = schema.properties.description.maxLength;
  expect(maximum).toBeGreaterThan(1);
  for (const [description, valid] of [
    ["  readable text  ", true],
    [" ".repeat(5), false],
    ["x".repeat(maximum), true],
    ["𝔽".repeat(maximum), true],
    ["𝔽".repeat(maximum + 1), false],
    [` ${"x".repeat(maximum)}`, false],
  ] as const) {
    const candidate = { ...fixtures.valid, description };
    const parsed = ResearchProjectsResponseSchema.safeParse(candidate);
    expect(parsed.success, description).toBe(valid);
    expect(validate(candidate)).toBe(valid);
    if (parsed.success) expect(parsed.data.description).toBe(description);
  }
});

test("canonical source URIs agree between Zod and the served schema", () => {
  const ajv = new Ajv2020({ strict: false });
  addFormats(ajv);
  const validate = ajv.compile(JSON.parse(generateResearchProjectsSchema()));
  for (const [href, valid] of [
    ["https://safe.example/paper)", true],
    ["https://safe.example/?x=&copy;&y=2", true],
    ["https://safe.example/caf%C3%A9", true],
    ["https://safe.example/%5Bclick%5D", true],
    ["https://", false],
    ["https://safe.example/)[click](https://other.example)", false],
    ["https://safe.example/café", false],
    ["https://例え.テスト/", false],
    ["https://safe.example/\u0000", false],
    ["https://safe.example/\u007f", false],
    ["https://safe.example/\n", false],
    ["https://safe.example/%zz", false],
    ["https://safe.example:99999/", false],
    ["https://safe.example:443/", false],
    ["https://256.256.256.256/", false],
    ["https://0x100000000/", false],
    ["https://example.123/", false],
    ["https://%C0%AE/", false],
    ["https://xn--a.example/", false],
    ["https://xn--r8jz45g.xn--zckzah/", false],
    ["https://Safe.example/", false],
    ["https://safe.example./", false],
    ["https://localhost/", false],
  ] as const) {
    const project = structuredClone(fixtures.valid.projects[0]);
    if (!project?.brief.famous_guardrail) throw new Error("Missing guardrail fixture");
    project.sources = [{ href, label: "Reference" }];
    project.brief.famous_guardrail.authoritative_references = [href];
    const candidate = { ...fixtures.valid, count: 1, projects: [project] };
    expect(ResearchProjectsResponseSchema.safeParse(candidate).success, href).toBe(valid);
    expect(validate(candidate), href).toBe(valid);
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
