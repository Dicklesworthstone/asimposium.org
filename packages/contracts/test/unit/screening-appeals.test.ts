import { expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import {
  generateScreeningAppealsSchema,
  HiddenPublicationsResponseSchema,
  OperatorScreeningAppealsResponseSchema,
  SCREENING_APPEALS_SCHEMA_ID,
  ScreeningAppealDecisionSchema,
  ScreeningAppealRequestSchema,
  SponsorScreeningCasesResponseSchema,
} from "../../src/appeals.ts";

test("served screening appeal schema and Zod agree on human commands and reject authority overrides", async () => {
  const schema = JSON.parse(generateScreeningAppealsSchema());
  expect(schema.$id).toBe(SCREENING_APPEALS_SCHEMA_ID);
  const ajv = new Ajv2020({ strict: false, validateFormats: false });
  ajv.addSchema(schema, "appeals");
  for (const [property, zod, valid, invalid] of [
    [
      "request",
      ScreeningAppealRequestSchema,
      "screening-appeal-request",
      "screening-appeal-request-identity",
    ],
    [
      "request",
      ScreeningAppealRequestSchema,
      "hidden-publication-appeal-request",
      "hidden-publication-appeal-request-visibility",
    ],
    [
      "decision",
      ScreeningAppealDecisionSchema,
      "screening-appeal-decision",
      "screening-appeal-decision-override",
    ],
  ] as const) {
    const validate = ajv.compile({ $ref: `appeals#/properties/${property}` });
    for (const [directory, file, expected] of [
      ["valid", valid, true],
      ["invalid", invalid, false],
    ] as const) {
      const value = JSON.parse(
        await Bun.file(new URL(`../fixtures/${directory}/${file}.json`, import.meta.url)).text(),
      );
      expect(zod.safeParse(value).success).toBe(expected);
      expect(validate(value)).toBe(expected);
    }
  }
});

test("sponsor case summaries cannot disclose held bytes, model labels or private rationale", () => {
  const item = {
    case_id: `QC-${"0".repeat(26)}`,
    problem_id: "P-APPEAL",
    fellow_id: "fellow-appeal",
    route: "promote",
    state: "rejected",
    created_at: "2026-10-27T12:00:00.000Z",
    appeal: null,
  };
  expect(
    SponsorScreeningCasesResponseSchema.safeParse({ cases: [item], has_more: false }).success,
  ).toBe(true);
  for (const extra of [
    { candidate: "private candidate" },
    { category: "injection" },
    { decision_reason: "private reason" },
    { model_version: "provider/model" },
    { configuration_digest: "a".repeat(64) },
  ])
    expect(
      SponsorScreeningCasesResponseSchema.safeParse({
        cases: [{ ...item, ...extra }],
        has_more: false,
      }).success,
    ).toBe(false);
});

test("a notice about a hidden publication cannot name the reporter, the reason text or the operator", () => {
  const item = {
    hiding_id: `CC-${"0".repeat(26)}`,
    problem_id: "P-APPEAL",
    object_kind: "claim",
    object_id: "C-1",
    category: "spam",
    hidden_at: "2026-12-23T12:00:00.000Z",
    shown_at: null,
    accountable: true,
    can_appeal: true,
    appeal: null,
  };
  const parse = (publication: unknown) =>
    HiddenPublicationsResponseSchema.safeParse({ publications: [publication], has_more: false })
      .success;
  expect(parse(item)).toBe(true);
  for (const extra of [
    { reason: "private reason" },
    { actor: "usr_operator" },
    { source: "community-reports" },
    { reporter_sponsor_id: "usr_reporter" },
    { object_kind: "workshop" },
  ])
    expect(parse({ ...item, ...extra })).toBe(false);
});

test("the operator queue tells a hidden publication from a screening case", () => {
  const appeal = {
    appeal_id: `AP-${"0".repeat(26)}`,
    case_id: `QC-${"0".repeat(26)}`,
    state: "pending",
    submitted_at: "2026-12-23T12:00:00.000Z",
    decided_at: null,
    audit_event_id: null,
    sponsor_id: "usr_sponsor",
    fellow_id: "fellow-1",
    problem_id: "P-APPEAL",
    statement: "Please look at this again.",
    original_operator_id: null,
  };
  const parse = (item: unknown) =>
    OperatorScreeningAppealsResponseSchema.parse({ appeals: [item], has_more: false }).appeals[0];
  expect(parse(appeal)?.hiding).toBeNull();
  const hiding = {
    object_kind: "problem" as const,
    object_id: "P-APPEAL",
    category: "operator-review",
    hidden_at: "2026-12-23T11:00:00.000Z",
    shown_at: null,
    reason: "Private reason of the first operator.",
    source: null,
  };
  expect(
    parse({ ...appeal, case_id: `CC-${"0".repeat(26)}`, fellow_id: null, hiding })?.hiding,
  ).toEqual(hiding);
});
