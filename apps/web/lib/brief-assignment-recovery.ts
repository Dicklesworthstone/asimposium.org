import {
  type SaveProblemBriefRequest,
  SaveProblemBriefRequestSchema,
  SponsorEnrollmentDecisionResponseSchema,
} from "@asimposium/contracts";
import {
  type ApprovedEnrollmentFellow,
  type BriefEnrollmentPin,
  parseBriefEnrollmentPin,
} from "./brief-enrollment";
import {
  enrollmentRecoveryConfigurationIsValid,
  enrollmentRecoveryFingerprint,
  openEnrollmentRecoveryPayload,
  sealEnrollmentRecoveryPayload,
} from "./enrollment-recovery";
import { MAX_SERVICE_ENVELOPE_BODY_BYTES } from "./stoa-sponsor";

const SCOPE = "brief-assignment" as const;
const WINDOW_MS = 23 * 60 * 60 * 1_000;

export class BriefAssignmentTooLargeError extends Error {}

interface ApprovedFellowProof {
  readonly kind: "approved-fellow";
  readonly fellow: ApprovedEnrollmentFellow;
}

interface AssignmentIntent {
  readonly kind: "assign-brief";
  readonly fellow: ApprovedEnrollmentFellow;
  readonly request: SaveProblemBriefRequest;
}

export interface PreparedBriefAssignment {
  readonly payload: string;
  readonly key: string;
  readonly expiresAt: number;
  readonly pin: BriefEnrollmentPin;
  readonly fellow: ApprovedEnrollmentFellow;
}

function key(): string {
  const root = process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
  if (!enrollmentRecoveryConfigurationIsValid(root, process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX)) {
    throw new Error("Brief assignment recovery is unavailable.");
  }
  return root;
}

function approvedFellow(value: unknown): ApprovedEnrollmentFellow {
  const parsed = SponsorEnrollmentDecisionResponseSchema.parse({
    acknowledged: true,
    approved_fellow: value,
  });
  if (parsed.approved_fellow === undefined) throw new Error("Missing approval identity.");
  return parsed.approved_fellow;
}

/** Created only after an authoritative successful decision, never from client identity. */
export async function sealApprovedFellowProof(
  sponsorId: string,
  fellow: ApprovedEnrollmentFellow,
  idempotencyKey: string,
  now = Date.now(),
): Promise<string> {
  const root = key();
  const request: ApprovedFellowProof = { kind: "approved-fellow", fellow: approvedFellow(fellow) };
  return sealEnrollmentRecoveryPayload(root, {
    sponsorId,
    scope: SCOPE,
    fingerprint: await enrollmentRecoveryFingerprint(root, sponsorId, SCOPE, request),
    idempotencyKey,
    expiresAt: now + WINDOW_MS,
    request,
  });
}

export async function openApprovedFellowProof(
  sponsorId: string,
  payload: string,
  now = Date.now(),
): Promise<{ readonly fellow: ApprovedEnrollmentFellow; readonly expiresAt: number }> {
  const root = key();
  const opened = await openEnrollmentRecoveryPayload(root, payload, sponsorId, SCOPE, now);
  const value = opened.request as Partial<ApprovedFellowProof> | null;
  if (value?.kind !== "approved-fellow") throw new Error("Invalid approval proof.");
  const request: ApprovedFellowProof = {
    kind: "approved-fellow",
    fellow: approvedFellow(value.fellow),
  };
  if (await enrollmentRecoveryFingerprint(root, sponsorId, SCOPE, request) !== opened.fingerprint) {
    throw new Error("Invalid approval proof.");
  }
  return { fellow: request.fellow, expiresAt: opened.expiresAt };
}

/** The encrypted snapshot keeps private prose out of URL and browser storage. */
export async function sealBriefAssignment(
  sponsorId: string,
  fellow: ApprovedEnrollmentFellow,
  canonicalRequest: SaveProblemBriefRequest,
  proofExpiresAt: number,
  now = Date.now(),
): Promise<PreparedBriefAssignment> {
  const root = key();
  const request: AssignmentIntent = {
    kind: "assign-brief",
    fellow: approvedFellow(fellow),
    request: SaveProblemBriefRequestSchema.parse(canonicalRequest),
  };
  if (new TextEncoder().encode(JSON.stringify(request.request)).byteLength > MAX_SERVICE_ENVELOPE_BODY_BYTES) {
    throw new BriefAssignmentTooLargeError("The complete assignment exceeds the signed request body limit.");
  }
  const pin = parseBriefEnrollmentPin({
    briefId: request.request.id,
    version: request.request.expected_version,
  });
  if (pin === undefined || request.request.assigned_fellow_id !== request.fellow.fellow_id) {
    throw new Error("Invalid brief assignment.");
  }
  const expiresAt = Math.min(proofExpiresAt, now + WINDOW_MS);
  if (expiresAt <= now) throw new Error("Approval proof expired.");
  const idempotencyKey = `console-brief-assignment-${crypto.randomUUID()}`;
  const payload = await sealEnrollmentRecoveryPayload(root, {
    sponsorId,
    scope: SCOPE,
    fingerprint: await enrollmentRecoveryFingerprint(root, sponsorId, SCOPE, request),
    idempotencyKey,
    expiresAt,
    request,
  });
  return { payload, key: idempotencyKey, expiresAt, pin, fellow: request.fellow };
}

export async function openBriefAssignment(
  sponsorId: string,
  payload: string,
  idempotencyKey: string,
  now = Date.now(),
): Promise<{
  readonly request: SaveProblemBriefRequest;
  readonly fellow: ApprovedEnrollmentFellow;
  readonly pin: BriefEnrollmentPin;
}> {
  const root = key();
  const opened = await openEnrollmentRecoveryPayload(root, payload, sponsorId, SCOPE, now);
  const value = opened.request as Partial<AssignmentIntent> | null;
  if (value?.kind !== "assign-brief" || opened.idempotencyKey !== idempotencyKey) {
    throw new Error("Invalid prepared assignment.");
  }
  const intent: AssignmentIntent = {
    kind: "assign-brief",
    fellow: approvedFellow(value.fellow),
    request: SaveProblemBriefRequestSchema.parse(value.request),
  };
  const pin = parseBriefEnrollmentPin({
    briefId: intent.request.id,
    version: intent.request.expected_version,
  });
  if (pin === undefined || intent.request.assigned_fellow_id !== intent.fellow.fellow_id ||
    await enrollmentRecoveryFingerprint(root, sponsorId, SCOPE, intent) !== opened.fingerprint) {
    throw new Error("Invalid prepared assignment.");
  }
  return { request: intent.request, fellow: intent.fellow, pin };
}
