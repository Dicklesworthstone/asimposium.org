import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  generateResearchProjectsSchema,
  ResearchProjectsCatalogSchema,
} from "../../src/research-projects.ts";
import fixtures from "../fixtures/research-projects.json";

test("catalog fixtures agree between Zod and the served JSON Schema", () => {
  const ajv = new Ajv2020({ strict: false });
  addFormats(ajv);
  const document = JSON.parse(generateResearchProjectsSchema());
  ajv.addSchema(document);
  const validate = ajv.compile({ $ref: `${document.$id}#/properties/catalog` });
  expect(JSON.stringify(ResearchProjectsCatalogSchema.parse(fixtures.valid))).toBe(
    JSON.stringify(fixtures.valid),
  );
  expect(validate(fixtures.valid)).toBe(true);
  for (const invalid of fixtures.invalid) {
    const candidate = {
      ...fixtures.valid,
      ...invalid.patch,
      projects: invalid.project_patch
        ? [{ ...fixtures.valid.projects[0], ...invalid.project_patch }]
        : fixtures.valid.projects,
    };
    expect(ResearchProjectsCatalogSchema.safeParse(candidate).success, invalid.reason).toBe(false);
    expect(validate(candidate), invalid.reason).toBe(false);
  }
});
