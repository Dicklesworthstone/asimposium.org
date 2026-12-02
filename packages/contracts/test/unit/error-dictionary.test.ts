import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import {
  ERROR_DEFINITIONS,
  ERROR_DICTIONARY_SCHEMA_ID,
  ErrorDictionaryEntrySchema,
  ErrorDictionaryResponseSchema,
  ErrorDocumentationQuerySchema,
  generateErrorDictionarySchema,
  OPAQUE_ERROR_CODES,
  OPAQUE_ERROR_MEANING,
} from "../../src/error-dictionary.ts";
import { ERROR_DICTIONARY, errorDocumentation } from "../../src/error-documentation.ts";
import { CONTRACT_PROBLEM_CODES } from "../../src/problem.ts";
import fixtures from "../fixtures/error-dictionary.json";

test("the complete dictionary covers each canonical code once in stable order", () => {
  const codes = [...CONTRACT_PROBLEM_CODES, ...OPAQUE_ERROR_CODES].sort();
  expect(ERROR_DICTIONARY.errors.map((entry) => entry.code)).toEqual(codes);
  expect(new Set(codes).size).toBe(codes.length);
  expect(ERROR_DICTIONARY.omitted).toEqual([]);
  expect(ErrorDictionaryResponseSchema.parse(ERROR_DICTIONARY)).toEqual(ERROR_DICTIONARY);
  for (const entry of ERROR_DICTIONARY.errors) {
    expect(entry.meaning.length).toBeGreaterThan(20);
    expect(entry.meaning).not.toMatch(/[\r\n]/);
    expect(errorDocumentation(entry.code)).toMatchObject({
      code: entry.code,
      meaning: entry.meaning,
      recoverable: entry.recoverable,
      transparency: entry.transparency,
    });
  }
  expect(errorDocumentation("NOT_A_DECLARED_CODE")).toBeUndefined();
  expect(errorDocumentation("constructor")).toBeUndefined();
  expect(errorDocumentation("__proto__")).toBeUndefined();
});

test("opaque codes share one explanation and never advertise a payload repair", () => {
  for (const code of OPAQUE_ERROR_CODES) {
    const entry = ERROR_DEFINITIONS.errors.find((entry) => entry.code === code);
    expect(entry).toEqual({
      code,
      transparency: "opaque",
      meaning: OPAQUE_ERROR_MEANING,
      recoverable: false,
    });
    expect(ErrorDictionaryEntrySchema.safeParse({ ...entry, recoverable: true }).success).toBe(
      false,
    );
    expect(
      ErrorDictionaryEntrySchema.safeParse({ ...entry, meaning: "A specific internal check" })
        .success,
    ).toBe(false);
  }
  expect(errorDocumentation("MISSING_FALSIFIER")?.recoverable).toBe(true);
  expect(errorDocumentation("NEGATIVE_KNOWLEDGE_PERMANENT")?.recoverable).toBe(false);
  expect(errorDocumentation("BINDING_MISSING")?.recoverable).toBe(true);
});

test("entry and query golden fixtures agree between Zod and generated JSON Schema", () => {
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  ajv.addSchema(JSON.parse(generateErrorDictionarySchema()));
  const error = ajv.getSchema(ERROR_DICTIONARY_SCHEMA_ID + "#/properties/entry");
  const query = ajv.getSchema(ERROR_DICTIONARY_SCHEMA_ID + "#/properties/query");
  if (!error || !query)
    throw new Error("Generated dictionary schema must expose error and query contracts");
  for (const entry of [fixtures.valid, ...ERROR_DEFINITIONS.errors]) {
    expect(ErrorDictionaryEntrySchema.safeParse(entry).success).toBe(true);
    expect(error(entry), JSON.stringify(error.errors)).toBe(true);
  }
  for (const entry of fixtures.invalid) {
    expect(ErrorDictionaryEntrySchema.safeParse(entry).success).toBe(false);
    expect(error(entry)).toBe(false);
  }
  for (const value of fixtures.valid_queries) {
    expect(ErrorDocumentationQuerySchema.safeParse(value).success).toBe(true);
    expect(query(value)).toBe(true);
  }
  for (const value of fixtures.invalid_queries) {
    expect(ErrorDocumentationQuerySchema.safeParse(value).success).toBe(false);
    expect(query(value)).toBe(false);
  }
  expect(fixtures.query_error_code).toBe("UNKNOWN_FORMAT");
});
