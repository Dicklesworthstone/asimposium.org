import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import Ajv2020 from "ajv/dist/2020.js";
import addFormats from "ajv-formats";
import {
  AdminSponsorReinstatementReceiptSchema,
  AdminSponsorReinstatementRequestSchema,
  AdminSponsorStrikeReceiptSchema,
  AdminSponsorStrikeRequestSchema,
  AdminSponsorSuspensionReceiptSchema,
  AdminSponsorSuspensionRequestSchema,
  AdminSponsorSuspensionStateSchema,
  generateSponsorSuspensionsSchema,
  SPONSOR_REINSTATEMENT_GROUNDS,
  SponsorSuspensionStatusSchema,
} from "../../src/admin.ts";

const command = JSON.parse(
  readFileSync(new URL("../fixtures/valid/sponsor-suspension.json", import.meta.url), "utf8"),
);
const reinstatement = JSON.parse(
  readFileSync(new URL("../fixtures/valid/sponsor-reinstatement.json", import.meta.url), "utf8"),
);
const withoutGrounds = JSON.parse(
  readFileSync(
    new URL("../fixtures/invalid/sponsor-reinstatement-without-grounds.json", import.meta.url),
    "utf8",
  ),
);
const automatic = JSON.parse(
  readFileSync(
    new URL("../fixtures/invalid/sponsor-suspension-automatic.json", import.meta.url),
    "utf8",
  ),
);
const ajv = new Ajv2020({ strict: true, allErrors: true });
addFormats(ajv);
ajv.addSchema(JSON.parse(generateSponsorSuspensionsSchema()), "suspension");

test("only an explicit reviewed-case decision may request suspension; caller authority is rejected", () => {
  const validate = ajv.compile({ $ref: "suspension#/properties/request" });
  expect(AdminSponsorSuspensionRequestSchema.safeParse(command).success).toBe(true);
  expect(validate(command)).toBe(true);
  // A sponsor reinstated once can be suspended again, at revision 2.
  expect(
    AdminSponsorSuspensionRequestSchema.safeParse({ ...command, expected_revision: 2 }).success,
  ).toBe(true);
  expect(validate({ ...command, expected_revision: 2 })).toBe(true);
  for (const invalid of [
    automatic,
    { ...command, sponsor_id: "not-a-sponsor" },
    { ...command, expected_revision: 1 },
    { ...command, step_up_authenticated_at: null },
    { ...command, reviewed_case_id: "RP-unreviewed" },
    { ...command, reason: "short" },
    { ...command, operator_id: "usr_forged" },
    { ...command, action: "reinstate" },
  ]) {
    expect(AdminSponsorSuspensionRequestSchema.safeParse(invalid).success).toBe(false);
    expect(validate(invalid)).toBe(false);
  }
});

const receipt = {
  sponsor_id: command.sponsor_id,
  event_id: `SS-${"0".repeat(26)}`,
  audit_event_id: `OA-${"0".repeat(26)}`,
  revision: 1,
  status: "suspended",
  reviewed_case_id: command.reviewed_case_id,
  basis: command.basis,
  applied_at: "2026-10-26T11:00:00.000Z",
  affected: {
    paused_fellows: 3,
    revoked_credentials: 5,
    cancelled_enrollments: 2,
    cancelled_transfers: 1,
  },
};

test("a strike names one reviewed case and the count the operator read", () => {
  const validate = ajv.compile({ $ref: "suspension#/properties/strike_request" });
  const strike = {
    sponsor_id: command.sponsor_id,
    expected_strikes: 0,
    reviewed_case_id: command.reviewed_case_id,
    reason: "The rejected text broke the rules.",
    step_up_authenticated_at: command.step_up_authenticated_at,
  };
  for (const expected_strikes of [0, 1, 2]) {
    expect(AdminSponsorStrikeRequestSchema.safeParse({ ...strike, expected_strikes }).success).toBe(
      true,
    );
    expect(validate({ ...strike, expected_strikes })).toBe(true);
  }
  const { reviewed_case_id: _case, ...withoutCase } = strike;
  for (const invalid of [
    withoutCase,
    { ...strike, expected_strikes: 3 },
    { ...strike, expected_strikes: -1 },
    { ...strike, reviewed_case_id: "RP-unreviewed" },
    { ...strike, reason: "short" },
    { ...strike, operator_id: "usr_forged" },
    { ...strike, basis: "three-strikes" },
  ]) {
    expect(AdminSponsorStrikeRequestSchema.safeParse(invalid).success).toBe(false);
    expect(validate(invalid)).toBe(false);
  }
  // Nobody asks for this basis: only the third strike brings it.
  expect(
    AdminSponsorSuspensionRequestSchema.safeParse({ ...command, basis: "three-strikes" }).success,
  ).toBe(false);
});

test("only the receipt of a third strike holds a suspension", () => {
  const validate = ajv.compile({ $ref: "suspension#/properties/strike_receipt" });
  const second = {
    sponsor_id: command.sponsor_id,
    strike_id: `SX-${"0".repeat(26)}`,
    audit_event_id: `OA-${"0".repeat(26)}`,
    number: 2,
    status: "active",
    reviewed_case_id: command.reviewed_case_id,
    applied_at: "2026-10-26T11:00:00.000Z",
    suspension: null,
  };
  const third = {
    ...second,
    number: 3,
    status: "suspended",
    suspension: { ...receipt, basis: "three-strikes" },
  };
  for (const valid of [second, { ...second, number: 1 }, third]) {
    expect(AdminSponsorStrikeReceiptSchema.safeParse(valid).success).toBe(true);
    expect(validate(valid)).toBe(true);
  }
  for (const invalid of [
    { ...second, number: 3 },
    { ...second, suspension: third.suspension },
    { ...third, suspension: null },
    { ...third, number: 2 },
    { ...second, reason: "Private rationale" },
  ]) {
    expect(AdminSponsorStrikeReceiptSchema.safeParse(invalid).success).toBe(false);
    expect(validate(invalid)).toBe(false);
  }
});

test("a reinstatement names one suspension, one of three grounds and a reason", () => {
  const validate = ajv.compile({ $ref: "suspension#/properties/reinstatement_request" });
  const grounds = ["won-appeal", "stated-error", "account-recovered"];
  expect(SPONSOR_REINSTATEMENT_GROUNDS as readonly string[]).toEqual(grounds);
  for (const basis of grounds) {
    const valid = { ...reinstatement, basis };
    expect(AdminSponsorReinstatementRequestSchema.safeParse(valid).success).toBe(true);
    expect(validate(valid)).toBe(true);
  }
  const { suspension_event_id: _event, ...unnamed } = reinstatement;
  const { step_up_authenticated_at: _time, ...unauthenticated } = reinstatement;
  for (const invalid of [
    withoutGrounds,
    unnamed,
    unauthenticated,
    { ...reinstatement, sponsor_id: "not-a-sponsor" },
    { ...reinstatement, expected_revision: 0 },
    { ...reinstatement, suspension_event_id: command.reviewed_case_id },
    { ...reinstatement, basis: "egregious-reviewed-case" },
    { ...reinstatement, basis: "other" },
    { ...reinstatement, reason: "short" },
    { ...reinstatement, operator_id: "usr_forged" },
    { ...reinstatement, resume_fellows: true },
  ]) {
    expect(AdminSponsorReinstatementRequestSchema.safeParse(invalid).success).toBe(false);
    expect(validate(invalid)).toBe(false);
  }
});

test("a reinstatement receipt says who decided and never claims a revived Fellow", () => {
  const validate = ajv.compile({ $ref: "suspension#/properties/reinstatement_receipt" });
  const valid = {
    sponsor_id: command.sponsor_id,
    event_id: `SS-${"1".repeat(26)}`,
    audit_event_id: `OA-${"1".repeat(26)}`,
    revision: 2,
    status: "active",
    reverses_event_id: `SS-${"0".repeat(26)}`,
    reviewed_case_id: command.reviewed_case_id,
    basis: "stated-error",
    same_operator: true,
    applied_at: "2026-12-22T12:00:00.000Z",
  };
  expect(AdminSponsorReinstatementReceiptSchema.safeParse(valid).success).toBe(true);
  expect(validate(valid)).toBe(true);
  const { same_operator: _same, ...undisclosed } = valid;
  for (const invalid of [
    undisclosed,
    { ...valid, revision: 1 },
    { ...valid, status: "suspended" },
    { ...valid, reason: "Private rationale" },
    { ...valid, resumed_fellows: 3 },
  ]) {
    expect(AdminSponsorReinstatementReceiptSchema.safeParse(invalid).success).toBe(false);
    expect(validate(invalid)).toBe(false);
  }
});

test("receipts and current state preserve exact target, case, effects and revision", () => {
  const validate = ajv.compile({ $ref: "suspension#/properties/receipt" });
  expect(AdminSponsorSuspensionReceiptSchema.safeParse(receipt).success).toBe(true);
  expect(validate(receipt)).toBe(true);
  for (const value of [
    { ...receipt, reason: "Private rationale" },
    { ...receipt, revision: 0 },
    { ...receipt, status: "active" },
    { ...receipt, affected: { ...receipt.affected, revoked_credentials: -1 } },
  ]) {
    expect(AdminSponsorSuspensionReceiptSchema.safeParse(value).success).toBe(false);
    expect(validate(value)).toBe(false);
  }
  const impact = {
    active_fellows: 0,
    unrevoked_credentials: 0,
    pending_enrollments: 0,
    pending_transfers: 0,
  };
  const state = {
    sponsor_id: command.sponsor_id,
    status: "active",
    revision: 0,
    suspension: null,
    impact,
  };
  const check = ajv.compile({ $ref: "suspension#/properties/state" });
  expect(AdminSponsorSuspensionStateSchema.safeParse(state).success).toBe(true);
  expect(check(state)).toBe(true);
  expect(
    AdminSponsorSuspensionStateSchema.safeParse({ ...state, status: "suspended" }).success,
  ).toBe(false);
  expect(check({ ...state, status: "suspended" })).toBe(false);

  const entry = {
    event_id: receipt.event_id,
    audit_event_id: receipt.audit_event_id,
    revision: 1,
    action: "suspended",
    operator_id: "usr_first_operator",
    reviewed_case_id: command.reviewed_case_id,
    basis: command.basis,
    reason: command.reason,
    applied_at: receipt.applied_at,
  };
  const ended = {
    ...entry,
    event_id: `SS-${"1".repeat(26)}`,
    audit_event_id: `OA-${"1".repeat(26)}`,
    revision: 2,
    action: "reinstated",
    basis: "stated-error",
    reverses_event_id: entry.event_id,
    same_operator: false,
  };
  const again = { ...state, revision: 2, history: { total: 2, entries: [ended, entry] } };
  expect(AdminSponsorSuspensionStateSchema.safeParse(again).success).toBe(true);
  expect(check(again)).toBe(true);
  const { same_operator: _same, ...undisclosed } = ended;
  for (const invalid of [
    { ...again, revision: 1 },
    { ...again, history: { total: 2, entries: [undisclosed, entry] } },
    { ...again, history: { total: 1, entries: [{ ...entry, basis: "stated-error" }] } },
    { ...again, reinstatement: { appeal_won: false, needs_other_operator: false } },
  ]) {
    expect(AdminSponsorSuspensionStateSchema.safeParse(invalid).success).toBe(false);
    expect(check(invalid)).toBe(false);
  }
  const suspended = {
    ...again,
    revision: 3,
    status: "suspended",
    suspension: {
      event_id: `SS-${"2".repeat(26)}`,
      audit_event_id: `OA-${"2".repeat(26)}`,
      reviewed_case_id: command.reviewed_case_id,
      basis: command.basis,
      reason: command.reason,
      applied_at: receipt.applied_at,
    },
    reinstatement: { appeal_won: true, needs_other_operator: true },
  };
  expect(AdminSponsorSuspensionStateSchema.safeParse(suspended).success).toBe(true);
  expect(check(suspended)).toBe(true);
});

test("a sponsor who is active again learns only when that happened", () => {
  const validate = ajv.compile({ $ref: "suspension#/properties/sponsor_status" });
  const status = {
    sponsor_id: command.sponsor_id,
    status: "active",
    suspension: null,
    reinstated: {
      event_id: `SS-${"1".repeat(26)}`,
      audit_event_id: `OA-${"1".repeat(26)}`,
      applied_at: "2026-12-22T12:00:00.000Z",
    },
  };
  expect(SponsorSuspensionStatusSchema.safeParse(status).success).toBe(true);
  expect(validate(status)).toBe(true);
  for (const field of ["reason", "basis", "operator_id", "reviewed_case_id"]) {
    const leaked = { ...status, reinstated: { ...status.reinstated, [field]: "private" } };
    expect(SponsorSuspensionStatusSchema.safeParse(leaked).success).toBe(false);
    expect(validate(leaked)).toBe(false);
  }
});

test("affected sponsors get coarse diagnosis and an appeal affordance without operator evidence", () => {
  const status = {
    sponsor_id: command.sponsor_id,
    status: "suspended",
    suspension: {
      event_id: receipt.event_id,
      audit_event_id: receipt.audit_event_id,
      applied_at: receipt.applied_at,
      appeal: "SPONSOR_APPEAL_AVAILABLE",
    },
  };
  const validate = ajv.compile({ $ref: "suspension#/properties/sponsor_status" });
  expect(SponsorSuspensionStatusSchema.safeParse(status).success).toBe(true);
  expect(validate(status)).toBe(true);
  for (const field of ["reason", "reviewed_case_id", "candidate", "operator_id"]) {
    const leaked = { ...status, suspension: { ...status.suspension, [field]: "private" } };
    expect(SponsorSuspensionStatusSchema.safeParse(leaked).success).toBe(false);
    expect(validate(leaked)).toBe(false);
  }
});
