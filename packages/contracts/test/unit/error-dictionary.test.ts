import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020";
import addFormats from "ajv-formats";
import fixtures from "../fixtures/error-dictionary.json";
import {
  ERROR_DICTIONARY,
  ERROR_DICTIONARY_SCHEMA_ID,
  OPAQUE_ERROR_MEANING,
  ErrorDictionaryEntrySchema,
  ErrorDictionaryResponseSchema,
  ErrorDocumentationQuerySchema,
  errorDocumentation,
  generateErrorDictionarySchema,
} from "../../src/error-dictionary.ts";
import { CONTRACT_PROBLEM_CODES, OPAQUE_PROBLEM_CODES } from "../../src/problem.ts";

test("the complete dictionary covers each canonical code once in stable order", () => {
  const codes = [...CONTRACT_PROBLEM_CODES, ...OPAQUE_PROBLEM_CODES].sort();
  expect(ERROR_DICTIONARY.errors.map((entry) => entry.code)).toEqual(codes);
  expect(new Set(codes).size).toBe(codes.length);
  expect(ERROR_DICTIONARY.omitted).toEqual([]);
  expect(ErrorDictionaryResponseSchema.parse(ERROR_DICTIONARY)).toEqual(ERROR_DICTIONARY);
  for (const entry of ERROR_DICTIONARY.errors) {
    expect(entry.meaning.length).toBeGreaterThan(20);
    expect(entry.meaning).not.toMatch(/[\r\n]/);
    expect(errorDocumentation(entry.code)?.error).toEqual(entry);
  }
  expect(errorDocumentation("NOT_A_DECLARED_CODE")).toBeUndefined();
  expect(errorDocumentation("constructor")).toBeUndefined();
  expect(errorDocumentation("__proto__")).toBeUndefined();
});

test("opaque codes share one explanation and never advertise a payload repair", () => {
  for (const code of OPAQUE_PROBLEM_CODES) {
    const entry = errorDocumentation(code)?.error;
    expect(entry).toEqual({ code, transparency: "opaque", meaning: OPAQUE_ERROR_MEANING, recoverable: false });
    expect(ErrorDictionaryEntrySchema.safeParse({ ...entry, recoverable: true }).success).toBe(false);
    expect(ErrorDictionaryEntrySchema.safeParse({ ...entry, meaning: "A specific internal check" }).success).toBe(false);
  }
  expect(errorDocumentation("MISSING_FALSIFIER")?.error.recoverable).toBe(true);
  expect(errorDocumentation("NEGATIVE_KNOWLEDGE_PERMANENT")?.error.recoverable).toBe(false);
  expect(errorDocumentation("BINDING_MISSING")?.error.recoverable).toBe(false);
});

test("entry and query golden fixtures agree between Zod and generated JSON Schema", () => {
  const ajv = new Ajv2020({ strict: true });
  addFormats(ajv);
  ajv.addSchema(JSON.parse(generateErrorDictionarySchema()));
  const error = ajv.getSchema(ERROR_DICTIONARY_SCHEMA_ID + "#/properties/error/properties/error");
  const query = ajv.getSchema(ERROR_DICTIONARY_SCHEMA_ID + "#/properties/query");
  if (!error || !query) throw new Error("Generated dictionary schema must expose error and query contracts");
  for (const entry of [fixtures.valid, ...ERROR_DICTIONARY.errors]) {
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
