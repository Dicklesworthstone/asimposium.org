import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import { generatedArtifacts } from "../../src/artifacts.ts";
import {
  ActiveDirectiveQuerySchema,
  ActiveDirectiveResponseSchema,
  generateDirectivesSchema,
  SponsorDirectiveListQuerySchema,
  SponsorDirectiveReceiptSchema,
  SponsorDirectiveRequestSchema,
} from "../../src/directives.ts";
import { ContractProblemSchema } from "../../src/problem.ts";
import { getPublicSchema } from "../../src/public-schemas.ts";

const golden = JSON.parse(
  readFileSync(new URL("../fixtures/active-directive-golden.json", import.meta.url), "utf8"),
);

test("active-directive query and completion fixtures agree with generated JSON Schema", () => {
  const document = JSON.parse(generateDirectivesSchema());
  const ajv = new Ajv2020({ strict: false });
  for (const [name, schema, generated] of [
    ["query", ActiveDirectiveQuerySchema, document.active_query],
    ["response", ActiveDirectiveResponseSchema, document.active_response],
  ] as const) {
    const validate = ajv.compile(generated);
    for (const [prefix, valid] of [
      ["valid", true],
      ["invalid", false],
    ] as const) {
      const fixture = golden[`${prefix}_${name}`];
      expect(schema.safeParse(fixture).success).toBe(valid);
      expect(validate(fixture)).toBe(valid);
    }
  }
  expect(ActiveDirectiveQuerySchema.parse({})).toEqual({ limit: 50 });
  expect(ActiveDirectiveQuerySchema.safeParse({ since: 0 }).success).toBe(false);
});

test("a sponsor's request takes exactly the fields of its verb, in the parser and in the schema", () => {
  const document = JSON.parse(generateDirectivesSchema());
  const ajv = new Ajv2020({ strict: false });
  for (const [name, schema, generated] of [
    ["requests", SponsorDirectiveRequestSchema, document.request],
    ["receipts", SponsorDirectiveReceiptSchema, document.receipt],
  ] as const) {
    const validate = ajv.compile(generated);
    for (const [prefix, valid] of [
      ["valid", true],
      ["invalid", false],
    ] as const) {
      const fixtures = golden[`${prefix}_${name}`];
      expect(fixtures.length).toBeGreaterThan(0);
      for (const fixture of fixtures) {
        const label = JSON.stringify(fixture);
        expect(schema.safeParse(fixture).success, label).toBe(valid);
        expect(validate(fixture), label).toBe(valid);
      }
    }
  }
});

test("all directive continuation refusals teach and missing teaching fields are rejected", () => {
  for (const fixture of golden.valid_errors)
    expect(ContractProblemSchema.safeParse(fixture).success).toBe(true);
  for (const fixture of golden.invalid_errors)
    expect(ContractProblemSchema.safeParse(fixture).success).toBe(false);
});

test("initial instructions retain their full enrollment limit and distinct source identity", () => {
  const validate = new Ajv2020({ strict: false }).compile(
    JSON.parse(generateDirectivesSchema()).active_response,
  );
  const initial = { ...golden.valid_response.initial_instruction, text: "x".repeat(2000) };
  for (const value of [initial, null, undefined]) {
    const response = { ...golden.valid_response, initial_instruction: value };
    expect(ActiveDirectiveResponseSchema.safeParse(response).success).toBe(true);
    expect(validate(response)).toBe(true);
  }
  for (const change of [
    { text: "x".repeat(2001) },
    { text: "" },
    { directive_id: "DIR-" + "0".repeat(32) },
    { source_kind: "directive" },
    { verb: "focus" },
    { notice_id: "N-invented-receipt" },
    { sponsor_id: "another-sponsor" },
  ]) {
    const response = { ...golden.valid_response, initial_instruction: { ...initial, ...change } };
    expect(ActiveDirectiveResponseSchema.safeParse(response).success).toBe(false);
    expect(validate(response)).toBe(false);
  }
});

test("focus, scope and completion invariants are structural in the served contract", () => {
  const schema = ActiveDirectiveResponseSchema;
  for (const response of [
    { ...golden.valid_response, scope: "global" },
    {
      ...golden.valid_response,
      focus: { ...golden.valid_response.focus, text: "Cannot attach text to unfocus." },
    },
    { ...golden.valid_response, next_cursor: "ad1." + "a".repeat(64) + ".12.1" },
    { ...golden.valid_response, private_body: "Unknown field" },
  ]) {
    expect(schema.safeParse(response).success).toBe(false);
    const validate = new Ajv2020({ strict: false }).compile(
      JSON.parse(generateDirectivesSchema()).active_response,
    );
    expect(validate(response)).toBe(false);
  }
});

test("directive and teaching-error artifacts are registered and current", () => {
  expect(getPublicSchema("directives")?.body).toBe(generateDirectivesSchema());
  for (const path of [
    "generated/directives.schema.json",
    "generated/directives.types.ts",
    "generated/problem.schema.json",
  ]) {
    const expected = generatedArtifacts().find((artifact) => artifact.relativePath === path);
    expect(expected).toBeDefined();
    expect(readFileSync(new URL("../../" + path, import.meta.url), "utf8")).toBe(expected!.content);
  }
});
