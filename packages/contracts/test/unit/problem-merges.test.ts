import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  CLAIM_MAPPING_MAX_ENTRIES,
  ClaimMappingSchema,
  generateProblemMergesSchema,
  ProblemMergesQuerySchema,
  ProblemMergesResponseSchema,
  problemMergesPath,
} from "../../src/problem-merges.ts";
import {
  ProblemGovernanceEventSchema,
  ProblemLifecycleActionRequestSchema,
} from "../../src/problems.ts";

async function fixture(path: string): Promise<unknown> {
  return JSON.parse(await Bun.file(new URL(`../fixtures/${path}.json`, import.meta.url)).text());
}

const ajv = new Ajv2020({ strict: false, allErrors: true });
addFormats(ajv);
ajv.addSchema(JSON.parse(generateProblemMergesSchema()), "merges");

test("the served schema and Zod agree on every merge fixture", async () => {
  const mapping = ajv.compile({ $ref: "merges#/properties/claim_mapping" });
  const response = ajv.compile({ $ref: "merges#/properties/response" });
  const accepted = await fixture("valid/claim-mapping");
  expect(ClaimMappingSchema.safeParse(accepted).success).toBe(true);
  expect(mapping(accepted)).toBe(true);
  for (const name of [
    "claim-mapping-unversioned-target",
    "claim-mapping-versioned-source",
    "claim-mapping-prototype-key",
  ]) {
    const rejected = await fixture(`invalid/${name}`);
    expect(ClaimMappingSchema.safeParse(rejected).success, name).toBe(false);
    expect(mapping(rejected), name).toBe(false);
  }
  for (const name of [
    "ledger-merges",
    "ledger-merges-unnamed-target",
    "ledger-merges-none",
  ] as const) {
    const value = await fixture(`valid/${name}`);
    expect(ProblemMergesResponseSchema.safeParse(value).success, name).toBe(true);
    expect(response(value), name).toBe(true);
  }
  // No answer says why a problem is not named.
  const reason = await fixture("invalid/ledger-merges-names-reason");
  expect(ProblemMergesResponseSchema.safeParse(reason).success).toBe(false);
  expect(response(reason)).toBe(false);
  expect(
    ProblemMergesResponseSchema.safeParse(
      await fixture("invalid/ledger-merges-mapping-without-problem"),
    ).success,
  ).toBe(false);
});

test("a mapping holds at most 32 claims, in Zod and in the served schema", () => {
  const entries = (count: number) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`C-${i + 1}`, "C-1@1"]));
  const mapping = ajv.compile({ $ref: "merges#/properties/claim_mapping" });
  const full = entries(CLAIM_MAPPING_MAX_ENTRIES);
  const over = entries(CLAIM_MAPPING_MAX_ENTRIES + 1);
  expect(ClaimMappingSchema.safeParse(full).success).toBe(true);
  expect(mapping(full)).toBe(true);
  expect(ClaimMappingSchema.safeParse(over).success).toBe(false);
  expect(mapping(over)).toBe(false);
});

test("the merge command is strict, and events recorded before the rule stay readable", async () => {
  const command = (claim_mapping: unknown) =>
    ProblemLifecycleActionRequestSchema.safeParse({
      action: "merge",
      canonical_problem_id: "P-TARGET",
      claim_mapping,
    }).success;
  expect(command(await fixture("valid/claim-mapping"))).toBe(true);
  expect(command(undefined)).toBe(true);
  for (const refused of [
    { "C-1": "C-1" },
    { "C-1@1": "C-1@1" },
    { "any text": "C-1@1" },
    { "C-1": "any text" },
    { "C-1": "C-1@0" },
    { "C-1": "https://attacker.invalid" },
  ])
    expect(command(refused), JSON.stringify(refused)).toBe(false);

  const { action: _action, ...record } = (await fixture("valid/governance-retired")) as Record<
    string,
    unknown
  >;
  const merged = {
    ...record,
    action: "merge",
    canonical_problem_id: "P-TARGET",
    claim_mapping: { "source text": "C-1" },
  };
  expect(ProblemGovernanceEventSchema.safeParse(merged).success).toBe(true);
});

test("pages continue from their last problem and never list the problem itself", async () => {
  const page = ProblemMergesResponseSchema.parse(await fixture("valid/ledger-merges"));
  const first = page.merged_here[0]!;
  const accepts = (value: unknown) => ProblemMergesResponseSchema.safeParse(value).success;
  expect(accepts({ ...page, has_more: true, next_after: first.problem_id })).toBe(true);
  expect(accepts({ ...page, has_more: true, next_after: "P-OTHER" })).toBe(false);
  expect(accepts({ ...page, has_more: true })).toBe(false);
  expect(accepts({ ...page, merged_here: [first, first] })).toBe(false);
  expect(accepts({ ...page, merged_here: [{ ...first, problem_id: page.problem_id }] })).toBe(
    false,
  );
  expect(
    accepts({ ...page, merged_into: { ...page.merged_into, problem_id: page.problem_id } }),
  ).toBe(false);
  expect(ProblemMergesQuerySchema.safeParse({ after: "P-FIRST" }).success).toBe(true);
  expect(ProblemMergesQuerySchema.safeParse({ before: "P-FIRST" }).success).toBe(false);
  expect(problemMergesPath("P-MIDDLE", "json")).toBe("/p/P-MIDDLE/merges.json");
  expect(problemMergesPath("P-MIDDLE", "human", "P-FIRST")).toBe(
    "/p/P-MIDDLE/merges?after=P-FIRST",
  );
});
