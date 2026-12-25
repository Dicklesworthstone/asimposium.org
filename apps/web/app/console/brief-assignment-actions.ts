"use server";

import type { SponsorFellowCursor, SponsorFellowSummary } from "@asimposium/contracts";
import { revalidatePath } from "next/cache";
import { auth } from "@/auth";
import {
  briefIsEnrollmentSource,
  canonicalBriefAssignment,
  parseBriefEnrollmentPin,
} from "@/lib/brief-enrollment";
import {
  BriefAssignmentTooLargeError,
  openApprovedFellowProof,
  openBriefAssignment,
  type PreparedBriefAssignment,
  sealBriefAssignment,
} from "@/lib/brief-assignment-recovery";
import { isCanonicalSponsorId } from "@/lib/sponsor-id";
import {
  stoaEnrollmentRecoveryOwner,
  stoaFellows,
  stoaProblemBriefs,
  stoaSaveProblemBrief,
} from "@/lib/stoa";

export type PrepareBriefAssignmentResult =
  | { readonly ok: true; readonly prepared: PreparedBriefAssignment }
  | { readonly ok: false; readonly message: string };

export type AssignBriefResult =
  | {
      readonly ok: true;
      readonly briefId: string;
      readonly version: number;
      readonly fellowId: string;
    }
  | { readonly ok: false; readonly message: string };

async function currentSponsor(expectedOwner: unknown): Promise<string | undefined> {
  const session = await auth();
  const sponsorId = session?.user?.id;
  if (!isCanonicalSponsorId(sponsorId) ||
    typeof expectedOwner !== "string" || !/^[a-f0-9]{64}$/.test(expectedOwner)) return undefined;
  return await stoaEnrollmentRecoveryOwner(sponsorId) === expectedOwner ? sponsorId : undefined;
}

/** A just-approved Fellow can fall outside the console's currently rendered roster page. */
async function eligibleOwnedFellow(
  sponsorId: string,
  fellowId: string,
): Promise<SponsorFellowSummary | undefined> {
  let cursor: SponsorFellowCursor | undefined;
  const visited = new Set<string>();
  for (let page = 0; page < 20; page += 1) {
    const result = await stoaFellows(sponsorId, cursor);
    if (!result.ok) return undefined;
    const fellow = result.data.fellows.find((row) => row.fellow_id === fellowId);
    if (fellow !== undefined) {
      const expiresAt = fellow.granted_resources.fellow_grant_expires_at;
      return fellow.status === "active" &&
        fellow.credentials.some((credential) => credential.active) &&
        fellow.granted_scopes.includes("propose-problems") &&
        fellow.granted_resources.problem_binding === undefined &&
        (expiresAt === undefined || expiresAt > Date.now()) ? fellow : undefined;
    }
    const next = result.data.next_cursor;
    if (next === null || visited.has(next)) return undefined;
    visited.add(next);
    cursor = next;
  }
  return undefined;
}

/** Read only: approval is already complete; this prepares a separately confirmed assignment. */
export async function prepareEnrolledBriefAssignment(
  expectedRecoveryOwner: string,
  requestedPin: unknown,
  approvalProof: string,
): Promise<PrepareBriefAssignmentResult> {
  try {
    const sponsorId = await currentSponsor(expectedRecoveryOwner);
    if (sponsorId === undefined) {
      return { ok: false, message: "Sign in to the sponsor who approved this Fellow before preparing its private brief assignment." };
    }
    const pin = parseBriefEnrollmentPin(requestedPin);
    if (pin === undefined) return { ok: false, message: "Reload and inspect the exact private brief before assigning it." };
    const proof = await openApprovedFellowProof(sponsorId, approvalProof);
    const [briefs, fellow] = await Promise.all([
      stoaProblemBriefs(sponsorId),
      eligibleOwnedFellow(sponsorId, proof.fellow.fellow_id),
    ]);
    if (fellow === undefined) {
      return {
        ok: false,
        message: "Approval is confirmed, but a current eligible Fellow you own could not be verified. Assignment needs an active credential and an unexpired, unbound propose-problems grant. No assignment was sent by this step. Inspect Your Fellows and the private brief before continuing.",
      };
    }
    if (!briefs.ok) {
      return { ok: false, message: "Approval is confirmed, but the current private brief could not be read. No assignment was sent. Try preparing it again." };
    }
    const brief = briefs.data.briefs.find((row) => briefIsEnrollmentSource(row, sponsorId, pin));
    if (brief === undefined) {
      return {
        ok: false,
        message: "Approval is confirmed, but this brief was edited, assigned, adopted, withdrawn, or is no longer available to this account. No assignment was sent. Inspect the current brief; it will not be replaced automatically.",
      };
    }
    try {
      // A brief that was saved before blank texts were refused is no valid request either.
      const canonicalRequest = canonicalBriefAssignment(brief, proof.fellow.fellow_id);
      const prepared = await sealBriefAssignment(
        sponsorId, proof.fellow, canonicalRequest, proof.expiresAt,
      );
      return { ok: true, prepared };
    } catch (cause) {
      if (cause instanceof BriefAssignmentTooLargeError) {
        return {
          ok: false,
          message: "Approval is confirmed, but the complete brief exceeds the 64 KiB sponsor-write limit. No assignment was sent and no text was truncated. Review the brief's scope in its editor before preparing a new assignment.",
        };
      }
      return {
        ok: false,
        message: "Approval is confirmed, but this deployment could not prepare a recoverable assignment for the complete brief. No assignment was sent. Keep all of its text intact and use Edit brief and assignment in Private problem briefs to assign this exact Fellow.",
      };
    }
  } catch {
    return {
      ok: false,
      message: "Approval remains separate from assignment. Its handoff expired or could not be verified. No assignment was sent. Inspect Your Fellows and use the current brief's assignment editor; do not enroll a replacement merely to retry this step.",
    };
  }
}

/**
 * Authentication precedes every replay. The sealed canonical body and original
 * key are unchanged: the Worker's receipt lookup can succeed after assignment
 * increments the brief version; without a receipt, its version CAS refuses a
 * changed, reassigned, adopted or withdrawn brief.
 */
export async function assignEnrolledBrief(
  expectedRecoveryOwner: string,
  preparedPayload: string,
  idempotencyKey: string,
  confirmed: boolean,
): Promise<AssignBriefResult> {
  try {
    const sponsorId = await currentSponsor(expectedRecoveryOwner);
    if (sponsorId === undefined) {
      return { ok: false, message: "Your sponsor session changed or could not be verified. Return to the original account before retrying this unchanged assignment." };
    }
    if (confirmed !== true) {
      return { ok: false, message: "Confirm assigning the reviewed private brief to this exact Fellow before continuing." };
    }
    const intent = await openBriefAssignment(sponsorId, preparedPayload, idempotencyKey);
    if (await eligibleOwnedFellow(sponsorId, intent.fellow.fellow_id) === undefined) {
      return {
        ok: false,
        message: "This Fellow's current ownership, active status or proposal grant could not be confirmed. No new assignment was sent. If an earlier reply was lost, its outcome remains unconfirmed; inspect the current brief before making a different change.",
      };
    }
    const result = await stoaSaveProblemBrief(sponsorId, intent.request, idempotencyKey);
    if (!result.ok) {
      return {
        ok: false,
        message: result.reason === "refused" && [400, 403, 404, 409, 422].includes(result.status ?? 0)
          ? "Stoa refused this unchanged assignment. The brief or Fellow may have changed. An earlier lost reply is still unconfirmed; inspect the current brief before starting a different change."
          : "The assignment outcome could not be confirmed. Keep this page open and retry the same prepared assignment to recover its original receipt.",
      };
    }
    const receipt = result.data;
    const received = {
      ...canonicalBriefAssignment(receipt, intent.fellow.fellow_id),
      expected_version: intent.request.expected_version,
    };
    if (receipt.sponsor_id !== sponsorId || receipt.id !== intent.pin.briefId ||
      receipt.version !== intent.pin.version + 1 || receipt.status !== "active" ||
      receipt.assigned_fellow_id !== intent.fellow.fellow_id ||
      JSON.stringify(received) !== JSON.stringify(intent.request)) {
      return {
        ok: false,
        message: "The returned receipt did not match this exact assignment. Keep the prepared request and retry unchanged; do not assume assignment succeeded or failed.",
      };
    }
    try { revalidatePath("/console"); } catch { /* The matching receipt remains authoritative. */ }
    return {
      ok: true,
      briefId: receipt.id,
      version: receipt.version,
      fellowId: receipt.assigned_fellow_id,
    };
  } catch {
    return {
      ok: false,
      message: "The prepared assignment could not be verified or its delivery was interrupted. An earlier send may have succeeded. Keep the original request for an unchanged retry, or inspect the current private brief before making a different change.",
    };
  }
}
