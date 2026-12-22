import { describe, expect, test } from "bun:test";
import problemSchema from "../../generated/problem.schema.json" with { type: "json" };
import { ERROR_DEFINITIONS } from "../../src/error-dictionary.ts";
import { errorDictionary, errorDocumentation } from "../../src/error-documentation.ts";
import {
  CONTRACT_PROBLEM_CODES,
  ContractProblemSchema,
  OPAQUE_PROBLEM_CODES,
  PROBLEM_TYPE_PREFIX,
} from "../../src/problem.ts";
import { ScreeningPromotionDeniedResponseSchema } from "../../src/screening.ts";

describe("public refusal references", () => {
  test("the index exactly covers the canonical public vocabulary without duplicates", () => {
    const codes = [
      ...CONTRACT_PROBLEM_CODES,
      ...OPAQUE_PROBLEM_CODES,
      ScreeningPromotionDeniedResponseSchema.options[0].shape.code.value,
    ].sort();
    const dictionary = errorDictionary();
    expect(dictionary.errors.map((entry) => entry.code)).toEqual(codes);
    expect(new Set(codes).size).toBe(codes.length);
    for (const entry of dictionary.errors) {
      expect(errorDocumentation(entry.code)?.type).toBe(`${PROBLEM_TYPE_PREFIX}${entry.code}`);
    }
  });

  test("code-level meaning and validated published specimen stay distinct", () => {
    const candidate = problemSchema.examples.find((entry) => entry.code === "MISSING_FALSIFIER");
    const specimen = ContractProblemSchema.parse(candidate);
    const reference = errorDocumentation(specimen.code)!;
    expect(reference).toMatchObject({
      title: specimen.title,
      meaning: ERROR_DEFINITIONS.errors.find((entry) => entry.code === specimen.code)?.meaning,
      fix_hint: specimen.fix_hint,
      recovery: "response-dependent",
      specimen,
    });
    expect(reference.specimen?.detail).toBe(specimen.detail);
    expect(reference.specimen_notice).toContain("not the response to your request");
    expect(reference.recovery_guidance).toContain(
      "unchanged request with its original Idempotency-Key",
    );
    expect(reference.recovery_guidance).toContain("new key for a corrected payload");
  });

  test("opaque codes have one identical help block and never expose a specimen", () => {
    const help = (code: string) => {
      const { code: _code, type: _type, ...document } = errorDocumentation(code)!;
      return document;
    };
    const expected = help("UNAUTHORIZED");
    expect(expected.recovery).toBe("undisclosed");
    expect(expected.specimen).toBeUndefined();
    for (const code of [...OPAQUE_PROBLEM_CODES, "POLICY_DENIED"]) {
      expect(help(code)).toEqual(expected);
    }
  });

  test("unknown names and prototype keys are not aliases for registered codes", () => {
    for (const code of [
      "",
      "missing_falsifier",
      "MISSING_FALSIFIER.json",
      "__proto__",
      "constructor",
      "NOT_A_PUBLIC_CODE",
    ]) {
      expect(errorDocumentation(code)).toBeUndefined();
    }
  });

  test("callers cannot mutate a specimen or dictionary into later public responses", () => {
    const first = errorDocumentation("MISSING_FALSIFIER")!;
    const original = first.specimen!.detail;
    (first.specimen as { detail: string }).detail = "mutated";
    const dictionary = errorDictionary();
    (dictionary.guidance.contract as { meaning: string }).meaning = "mutated";
    dictionary.errors.splice(0);
    expect(errorDocumentation("MISSING_FALSIFIER")!.specimen!.detail).toBe(original);
    expect(errorDictionary().guidance.contract.meaning).not.toBe("mutated");
    expect(errorDictionary().errors.length).toBeGreaterThan(1);
  });
});
