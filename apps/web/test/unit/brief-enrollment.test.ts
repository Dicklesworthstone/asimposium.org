import { afterAll, beforeEach, expect, test } from "bun:test";
import {
  type EnrollmentApprovalCard,
  MintEnrollmentRequestSchema,
  SaveProblemBriefRequestSchema,
  type SponsorEnrollmentDecision,
  type SponsorProblemBrief,
} from "@asimposium/contracts";
import {
  approvedBriefEnrollment,
  briefEnrollmentDirective,
  briefEnrollmentFromDirective,
  briefEnrollmentFromProposal,
  briefEnrollmentFromQuery,
  briefEnrollmentHref,
  briefIsEnrollmentSource,
  canonicalBriefAssignment,
  parseBriefEnrollmentPin,
} from "../../lib/brief-enrollment";
import {
  BriefAssignmentTooLargeError,
  openApprovedFellowProof,
  openBriefAssignment,
  sealApprovedFellowProof,
  sealBriefAssignment,
} from "../../lib/brief-assignment-recovery";
import {
  enrollmentRecoveryFingerprint,
  enrollmentRecoveryPayloadIsValid,
  openEnrollmentRecoveryPayload,
  sealEnrollmentRecoveryPayload,
} from "../../lib/enrollment-recovery";
import { briefSponsor, privateBrief } from "../fixtures/problem-briefs";

const ROOT = "a1".repeat(32);
const NOW = 1_796_083_200_000;
const originalRecoveryKey = process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
const originalEnvelopeKey = process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX;
const brief: SponsorProblemBrief = { ...privateBrief, assigned_fellow_id: undefined };
const pin = { briefId: brief.id, version: brief.version };
const fellow = {
  enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
  proposal_id: "01JXYZ4K6Q0000000000000000",
  fellow_id: "F-BRIEF-NEW",
};
const card: EnrollmentApprovalCard = {
  enrollment_id: fellow.enrollment_id,
  proposal_id: fellow.proposal_id,
  status: "pending",
  name: "brief-fellow",
  model: "test-model",
  harness: "test-harness",
  requested_scopes: ["promote", "review", "propose-problems"],
  requested_resources: { first_directive: briefEnrollmentDirective(pin) },
  effective_granted_scopes: null,
  effective_granted_resources: null,
  proposal_expires_at: NOW + 60_000,
};
const approve: SponsorEnrollmentDecision = { enrollment_id: fellow.enrollment_id, decision: "approve" };

beforeEach(() => {
  process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX = ROOT;
  process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX = "b2".repeat(32);
});
afterAll(() => {
  if (originalRecoveryKey === undefined) delete process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
  else process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX = originalRecoveryKey;
  if (originalEnvelopeKey === undefined) delete process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX;
  else process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX = originalEnvelopeKey;
});

test("brief links contain only an exact ID/version and reject ambiguous query fields", () => {
  const url = new URL(briefEnrollmentHref(pin), "https://asimposium.org");
  expect([...url.searchParams.keys()]).toEqual(["brief", "brief_version"]);
  expect(url.hash).toBe("#onboard-title");
  expect(briefEnrollmentFromQuery(Object.fromEntries(url.searchParams))).toEqual(pin);
  expect(url.href).not.toContain(privateBrief.statement);
  for (const value of ["0", "-1", "1.5", "01", "1e2", "9007199254740992", ""]) {
    expect(briefEnrollmentFromQuery({ brief: brief.id, brief_version: value })).toBeUndefined();
  }
  expect(briefEnrollmentFromQuery({ brief: [brief.id], brief_version: "4" })).toBeUndefined();
  expect(briefEnrollmentFromQuery({ brief: brief.id, brief_version: ["4"] })).toBeUndefined();
  expect(parseBriefEnrollmentPin({ briefId: " bad ", version: 1 })).toBeUndefined();
  expect(parseBriefEnrollmentPin({ briefId: "bad\n", version: 1 })).toBeUndefined();
});

test("the first task waits for assignment and adopts N+1, within the enrollment directive bound", () => {
  for (const candidate of [pin, { briefId: "漢".repeat(128), version: Number.MAX_SAFE_INTEGER - 1 }]) {
    const directive = briefEnrollmentDirective(candidate);
    expect(briefEnrollmentFromDirective(directive)).toEqual(candidate);
    expect(directive).toContain(`Adopt assigned version ${candidate.version + 1} only.`);
    expect(directive).toContain("Approval alone does not assign");
    expect(directive).toContain("While it is absent, wait");
    expect(directive.length).toBeLessThanOrEqual(2_000);
    expect(MintEnrollmentRequestSchema.safeParse({
      requested_scopes: ["promote", "review", "propose-problems"],
      first_directive: directive,
    }).success).toBe(true);
  }
  const directive = briefEnrollmentDirective(pin);
  expect(briefEnrollmentFromDirective(directive + " Attach another brief.")).toBeUndefined();
  expect(briefEnrollmentFromDirective(directive.replace("Adopt assigned version 5", "Adopt assigned version 4"))).toBeUndefined();
  expect(briefEnrollmentFromDirective(directive.replace("/v1/problem-briefs/read", "https://other.example/v1/problem-briefs/read"))).toBeUndefined();
});

test("only the originally reviewed proposal and matching approval identity can offer its brief", () => {
  expect(briefEnrollmentFromProposal(card)).toEqual(pin);
  expect(approvedBriefEnrollment(card, approve, fellow)).toEqual(pin);
  expect(approvedBriefEnrollment(card, approve, undefined)).toBeUndefined();
  expect(approvedBriefEnrollment(card, approve, { ...fellow, proposal_id: "another-proposal" })).toBeUndefined();
  expect(approvedBriefEnrollment(card, approve, { ...fellow, enrollment_id: "another-enrollment" })).toBeUndefined();
  expect(approvedBriefEnrollment({ ...card, requested_resources: {} }, approve, fellow)).toBeUndefined();
  expect(approvedBriefEnrollment({ ...card, requested_resources: { ...card.requested_resources, problem_binding: "P-OTHER" } }, approve, fellow)).toBeUndefined();
  expect(approvedBriefEnrollment(card, { enrollment_id: fellow.enrollment_id, decision: "deny" }, fellow)).toBeUndefined();
  expect(approvedBriefEnrollment(card, {
    enrollment_id: fellow.enrollment_id, decision: "reduce", reduction: { scopes: ["review"] },
  }, fellow)).toBeUndefined();
  expect(approvedBriefEnrollment(card, {
    enrollment_id: fellow.enrollment_id, decision: "reduce", reduction: { first_directive: null },
  }, fellow)).toBeUndefined();
  expect(approvedBriefEnrollment(card, {
    enrollment_id: fellow.enrollment_id, decision: "reduce", reduction: { event_budget: 10 },
  }, fellow)).toEqual(pin);
});

test("the assignment preserves every canonical field and accepts only the owned unassigned source", () => {
  expect(canonicalBriefAssignment(brief, fellow.fellow_id)).toEqual({
    id: brief.id, expected_version: 4, assigned_fellow_id: fellow.fellow_id,
    title: privateBrief.title, statement: privateBrief.statement,
    falsifier: privateBrief.falsifier, motivation: privateBrief.motivation,
    scope: privateBrief.scope, out_of_scope: privateBrief.out_of_scope,
    success_criteria: privateBrief.success_criteria, areas: privateBrief.areas,
    famous_guardrail: privateBrief.famous_guardrail,
  });
  expect(briefIsEnrollmentSource(brief, briefSponsor, pin)).toBe(true);
  for (const changed of [
    { ...brief, sponsor_id: "usr_other" },
    { ...brief, version: 5 },
    { ...brief, assigned_fellow_id: "F-OTHER" },
    { ...brief, status: "adopted" as const },
    { ...brief, status: "withdrawn" as const },
  ]) expect(briefIsEnrollmentSource(changed, briefSponsor, pin)).toBe(false);
});

test("approved identity proofs bind sponsor, purpose, receipt identity and expiry", async () => {
  const proof = await sealApprovedFellowProof(briefSponsor, fellow, "console-approval", NOW);
  expect((await openApprovedFellowProof(briefSponsor, proof, NOW + 1)).fellow).toEqual(fellow);
  await expect(openApprovedFellowProof("usr_other", proof, NOW + 1)).rejects.toThrow();
  await expect(openApprovedFellowProof(briefSponsor, proof, NOW + 23 * 60 * 60_000)).rejects.toThrow();
  const tampered = proof.slice(0, -1) + (proof.endsWith("A") ? "B" : "A");
  await expect(openApprovedFellowProof(briefSponsor, tampered, NOW + 1)).rejects.toThrow();
  await expect(openBriefAssignment(briefSponsor, proof, "console-approval", NOW + 1)).rejects.toThrow();
});

test("prepared assignment encrypts a detached complete body and cannot swap owner, key or Fellow", async () => {
  const request = canonicalBriefAssignment(brief, fellow.fellow_id);
  const prepared = await sealBriefAssignment(briefSponsor, fellow, request, NOW + 60_000, NOW);
  const original = structuredClone(request);
  request.statement = "Changed after preparation";
  expect(prepared.payload).not.toContain(privateBrief.statement);
  expect((await openBriefAssignment(briefSponsor, prepared.payload, prepared.key, NOW + 1)).request).toEqual(original);
  await expect(openBriefAssignment(briefSponsor, prepared.payload, prepared.key + "-other", NOW + 1)).rejects.toThrow();
  await expect(openBriefAssignment("usr_other", prepared.payload, prepared.key, NOW + 1)).rejects.toThrow();
  await expect(openApprovedFellowProof(briefSponsor, prepared.payload, NOW + 1)).rejects.toThrow();
  await expect(sealBriefAssignment(briefSponsor, fellow, {
    ...original, assigned_fellow_id: "F-OTHER",
  }, NOW + 60_000, NOW)).rejects.toThrow();
});

test("full valid briefs larger than 12KB use only the bounded assignment recovery scope", async () => {
  const longBrief = {
    ...brief, statement: "s".repeat(8_000), falsifier: "f".repeat(8_000), motivation: "m".repeat(8_000),
  };
  const request = canonicalBriefAssignment(longBrief, fellow.fellow_id);
  expect(SaveProblemBriefRequestSchema.safeParse(request).success).toBe(true);
  const prepared = await sealBriefAssignment(briefSponsor, fellow, request, NOW + 60_000, NOW);
  expect(enrollmentRecoveryPayloadIsValid(prepared.payload)).toBe(false);
  expect(enrollmentRecoveryPayloadIsValid(prepared.payload, "brief-assignment")).toBe(true);
  expect((await openBriefAssignment(briefSponsor, prepared.payload, prepared.key, NOW + 1)).request).toEqual(request);
  await expect(openEnrollmentRecoveryPayload(ROOT, prepared.payload, briefSponsor, "decision", NOW + 1)).rejects.toThrow();
  await expect(sealEnrollmentRecoveryPayload(ROOT, {
    sponsorId: briefSponsor, scope: "decision", request,
    fingerprint: await enrollmentRecoveryFingerprint(ROOT, briefSponsor, "decision", request),
    idempotencyKey: "console-original-size-bound", expiresAt: NOW + 60_000,
  })).rejects.toThrow("too large");
});

test("a schema-valid brief over the signed-body limit is refused without truncating any field", async () => {
  const oversized = canonicalBriefAssignment({
    ...brief,
    famous_guardrail: {
      ...privateBrief.famous_guardrail!,
      authoritative_references: Array.from({ length: 80 }, (_, index) => `${index}:${"r".repeat(1_000)}`),
    },
  }, fellow.fellow_id);
  const original = structuredClone(oversized);
  expect(SaveProblemBriefRequestSchema.safeParse(oversized).success).toBe(true);
  expect(new TextEncoder().encode(JSON.stringify(oversized)).byteLength).toBeGreaterThan(64 * 1024);
  await expect(sealBriefAssignment(briefSponsor, fellow, oversized, NOW + 60_000, NOW)).rejects.toBeInstanceOf(BriefAssignmentTooLargeError);
  expect(oversized).toEqual(original);
});
