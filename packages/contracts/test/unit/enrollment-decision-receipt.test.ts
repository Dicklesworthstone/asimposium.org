import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import generated from "../../generated/enrollment.schema.json";
import {
  SPONSOR_ENROLLMENT_RECEIPT_HEADER,
  SPONSOR_ENROLLMENT_RECEIPT_VERSION,
  SponsorEnrollmentDecisionResponseSchema,
} from "../../src/enrollment.ts";
import extra from "../fixtures/invalid/enrollment-decision-extra-response.json";
import partial from "../fixtures/invalid/enrollment-decision-partial-response.json";
import approved from "../fixtures/valid/enrollment-decision-approved-response.json";
import legacy from "../fixtures/valid/enrollment-decision-response.json";

const wireSchema = generated.properties.sponsor_enrollment_decision_response;
const validateWire = new Ajv2020({ strict: false }).compile(wireSchema);

describe("sponsor enrollment decision receipts", () => {
  test("accepts exact approved identity and retained acknowledgement-only receipts", () => {
    expect(SponsorEnrollmentDecisionResponseSchema.parse(approved)).toEqual({
      ...approved,
      acknowledged: true as const,
    });
    expect(SponsorEnrollmentDecisionResponseSchema.parse(legacy)).toEqual({
      acknowledged: true,
    });
    expect(validateWire(approved)).toBe(true);
    expect(validateWire(legacy)).toBe(true);
    expect(wireSchema.description).toContain(SPONSOR_ENROLLMENT_RECEIPT_HEADER);
    expect(wireSchema.description).toContain(SPONSOR_ENROLLMENT_RECEIPT_VERSION);
  });

  test("does not accept partial, unbounded, secret-bearing, or noncanonical identities", () => {
    for (const invalid of [
      partial,
      extra,
      { ...approved, acknowledged: false },
      { ...approved, unreviewed: true },
      { ...approved, approved_fellow: null },
      { ...approved, approved_fellow: {} },
      { ...approved, approved_fellow: { ...approved.approved_fellow, fellow_id: undefined } },
      { ...approved, approved_fellow: { ...approved.approved_fellow, proposal_id: undefined } },
      { ...approved, approved_fellow: { ...approved.approved_fellow, enrollment_id: undefined } },
      { ...approved, approved_fellow: { ...approved.approved_fellow, enrollment_id: "wrong" } },
      { ...approved, approved_fellow: { ...approved.approved_fellow, proposal_id: "" } },
      { ...approved, approved_fellow: { ...approved.approved_fellow, fellow_id: "" } },
      {
        ...approved,
        approved_fellow: { ...approved.approved_fellow, proposal_id: "p".repeat(81) },
      },
      { ...approved, approved_fellow: { ...approved.approved_fellow, fellow_id: "f".repeat(81) } },
      { ...approved, approved_fellow: { ...approved.approved_fellow, proposal_id: "p\u0000x" } },
      { ...approved, approved_fellow: { ...approved.approved_fellow, fellow_id: "f\u0000x" } },
      {
        ...approved,
        approved_fellow: { ...approved.approved_fellow, token: "not-a-receipt-field" },
      },
    ]) {
      expect(SponsorEnrollmentDecisionResponseSchema.safeParse(invalid).success).toBe(false);
      expect(validateWire(invalid)).toBe(false);
    }
  });
});
