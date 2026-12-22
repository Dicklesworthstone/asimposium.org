"use server";

import type {
  EnrollmentApprovalCard,
  MintEnrollmentRequest,
  OperatorFellowCapOverrideRequest,
  OperatorFellowCapOverrideResponse,
  OperatorFellowCapStateResponse,
  SponsorCredentialRevokeRequest,
  SponsorEnrollmentDecision,
  SponsorFellowLifecycleRequest,
  SponsorFellowLifecycleTarget,
  SponsorPanicRequest,
} from "@asimposium/contracts";
import {
  MintEnrollmentRequestSchema,
  OperatorFellowCapOverrideRequestSchema,
  SponsorCredentialRevokeRequestSchema,
  SponsorEnrollmentDecisionCommandSchema,
  SponsorEnrollmentDecisionSchema,
  SponsorFellowLifecycleRequestSchema,
  SponsorLinkCancelRequestSchema,
  SponsorPanicRequestSchema,
} from "@asimposium/contracts";
import { revalidatePath } from "next/cache";

import { auth } from "@/auth";
import type { ApprovedEnrollmentFellow } from "@/lib/brief-enrollment";
import { sealApprovedFellowProof } from "@/lib/brief-assignment-recovery";
import {
  bestEffortEnrollmentCacheInvalidation,
  enrollmentRecoveryConfigurationIsValid,
  enrollmentRecoveryDisposition,
  enrollmentRecoveryFingerprint,
  openEnrollmentRecoveryPayload,
  sealEnrollmentRecoveryPayload,
} from "@/lib/enrollment-recovery";
import { recentAuthOk } from "@/lib/recent-auth";
import { isCanonicalSponsorId } from "@/lib/sponsor-id";
import {
  deviceLookupRefusalMessage,
  operatorPrincipalIsAllowed,
  stoaCancelLink,
  stoaDecideProposal,
  stoaDeviceLookup,
  stoaEnrollmentRecoveryOwner,
  stoaMintEnrollment,
  stoaOperatorFellowCapState,
  stoaOperatorOverrideFellowCap,
  stoaPanicSponsor,
  stoaRevokeCredential,
  stoaTransitionFellow,
  stoaUnusedLinks,
} from "@/lib/stoa";

export type MintResult =
  | {
      readonly ok: true;
      readonly joinUrl: string;
      readonly enrollmentId: string;
      readonly expiresAt: number;
      /** False when the list of unused links could not be read, so nobody knows
       * whether this link still works. */
      readonly checked: boolean;
      /** This server's clock when the check ended. */
      readonly checkedAt: number;
    }
  | {
      readonly ok: false;
      readonly message: string;
      /** Retain only when transport loss leaves the Worker's commit unknown. */
      readonly recovery: "retain" | "clear";
      /** Someone used the old link first: their request waits for a decision. */
      readonly proposalWaiting?: true;
    };

export type CancelLinkResult =
  | { readonly ok: true; readonly message: string }
  /** `linkIsClosed`: nobody can use the link any more, although this cancel did not close it. */
  | { readonly ok: false; readonly message: string; readonly linkIsClosed: boolean };

export type DeviceLookupResult =
  | { readonly ok: true; readonly card: EnrollmentApprovalCard }
  | { readonly ok: false; readonly message: string };

export type OperatorFellowCapResult =
  | { readonly ok: true; readonly receipt: OperatorFellowCapOverrideResponse }
  | { readonly ok: false; readonly message: string };

export type OperatorFellowCapStateResult =
  | { readonly ok: true; readonly state: OperatorFellowCapStateResponse }
  | { readonly ok: false; readonly message: string };

/** W3.5: find a pending device proposal by its human code. Read-only; decisions go through decideProposal with the recent-auth gate. */
export async function lookupDeviceCode(userCode: string): Promise<DeviceLookupResult> {
  const sponsor = await requireSponsorId();
  if (!sponsor.ok) return sponsor;
  const result = await stoaDeviceLookup(sponsor.sponsorId, userCode.trim().toUpperCase());
  if (!result.ok) {
    return { ok: false, message: deviceLookupRefusalMessage(result) };
  }
  return { ok: true, card: result.data.card };
}

export type DecideResult =
  | {
      readonly ok: true;
      readonly decision: SponsorEnrollmentDecision["decision"];
      readonly approvedFellow?: ApprovedEnrollmentFellow;
      readonly approvalProof?: string;
    }
  | {
      readonly ok: false;
      readonly message: string;
      /** Retain only when transport loss leaves the Worker's commit unknown. */
      readonly recovery: "retain" | "clear";
    };

export type EnrollmentAttemptFingerprintResult =
  | {
      readonly ok: true;
      readonly fingerprint: string;
      readonly recoveryPayload: string;
      readonly serverNow: number;
    }
  | { readonly ok: false; readonly message: string };

const ENROLLMENT_RECOVERY_WINDOW_MS = 24 * 60 * 60 * 1_000;

export type LifecycleAttemptScope = "credential-revoke" | "fellow-lifecycle" | "sponsor-panic";

type CredentialRevokeIntent = Omit<SponsorCredentialRevokeRequest, "step_up_authenticated_at">;
type FellowLifecycleIntent = Omit<SponsorFellowLifecycleRequest, "step_up_authenticated_at">;
type SponsorPanicIntent = Omit<SponsorPanicRequest, "step_up_authenticated_at">;

type LifecycleIntent =
  | { readonly scope: "credential-revoke"; readonly request: CredentialRevokeIntent }
  | { readonly scope: "fellow-lifecycle"; readonly request: FellowLifecycleIntent }
  | { readonly scope: "sponsor-panic"; readonly request: SponsorPanicIntent };

export type LifecycleReceipt =
  | {
      readonly kind: "credential-revoke";
      readonly eventId: string;
      readonly fellowId: string;
      readonly credentialId: string;
      readonly sponsorSeq: number;
      readonly effectiveAt: number;
    }
  | {
      readonly kind: "fellow-lifecycle";
      readonly eventId: string;
      readonly fellowId: string;
      readonly status: SponsorFellowLifecycleTarget;
      readonly sponsorSeq: number;
      readonly effectiveAt: number;
    }
  | {
      readonly kind: "sponsor-panic";
      readonly eventId: string;
      readonly sponsorSeq: number;
      readonly effectiveAt: number;
    };

export type LifecycleResult =
  | { readonly ok: true; readonly receipt: LifecycleReceipt }
  | {
      readonly ok: false;
      readonly message: string;
      /** Retain only when transport loss leaves the Worker's commit unknown. */
      readonly recovery: "retain" | "clear";
    };

function isLifecycleAttemptScope(value: unknown): value is LifecycleAttemptScope {
  return value === "credential-revoke" || value === "fellow-lifecycle" || value === "sponsor-panic";
}

function lifecycleIntent(
  scope: LifecycleAttemptScope,
  request: unknown,
): LifecycleIntent | undefined {
  switch (scope) {
    case "credential-revoke": {
      const parsed = SponsorCredentialRevokeRequestSchema.omit({
        step_up_authenticated_at: true,
      }).safeParse(request);
      return parsed.success ? { scope, request: parsed.data } : undefined;
    }
    case "fellow-lifecycle": {
      const parsed = SponsorFellowLifecycleRequestSchema.omit({
        step_up_authenticated_at: true,
      }).safeParse(request);
      return parsed.success ? { scope, request: parsed.data } : undefined;
    }
    case "sponsor-panic": {
      const parsed = SponsorPanicRequestSchema.omit({
        step_up_authenticated_at: true,
      }).safeParse(request);
      return parsed.success ? { scope, request: parsed.data } : undefined;
    }
  }
}

async function recoveryOwnerForSponsor(sponsorId: string): Promise<string | undefined> {
  return stoaEnrollmentRecoveryOwner(sponsorId);
}

/**
 * A post-signal server read used only to release the client recovery fence.
 * The response contains the existing opaque recovery digest, never a sponsor
 * id; an unauthenticated or unconfigured request deliberately releases nothing.
 */
export async function reconcileEnrollmentRecoveryOwner(): Promise<
  { readonly ok: true; readonly recoveryOwner: string | null } | { readonly ok: false }
> {
  const session = await auth();
  if (session?.user === undefined) return { ok: true, recoveryOwner: null };
  if (!isCanonicalSponsorId(session.user.id)) return { ok: false };
  const recoveryOwner = await recoveryOwnerForSponsor(session.user.id);
  return recoveryOwner === undefined ? { ok: false } : { ok: true, recoveryOwner };
}

async function recoveryOwnerMatchesSponsor(
  sponsorId: string,
  expectedRecoveryOwner: unknown,
): Promise<boolean> {
  if (typeof expectedRecoveryOwner !== "string" || !/^[a-f0-9]{64}$/.test(expectedRecoveryOwner)) {
    return false;
  }
  const currentRecoveryOwner = await recoveryOwnerForSponsor(sponsorId);
  return currentRecoveryOwner !== undefined && currentRecoveryOwner === expectedRecoveryOwner;
}

async function requireSponsorId(): Promise<
  | {
      readonly ok: true;
      readonly sponsorId: string;
      readonly authIssuedAt?: number;
    }
  | { readonly ok: false; readonly message: string }
> {
  const session = await auth();
  if (session?.user === undefined) return { ok: false, message: "Not signed in." };
  if (!isCanonicalSponsorId(session.user.id)) {
    return {
      ok: false,
      message: "Your sponsor identity has not been bootstrapped on this deployment.",
    };
  }
  return {
    ok: true,
    sponsorId: session.user.id,
    authIssuedAt: session.authIssuedAt,
  };
}

/** Operator actions are both Apex-allowlisted and rechecked by the Worker. */
async function requireOperatorId(): Promise<
  | { readonly ok: true; readonly operatorId: string; readonly authIssuedAt?: number }
  | { readonly ok: false; readonly message: string }
> {
  const session = await auth();
  if (session?.user === undefined || !isCanonicalSponsorId(session.user.id)) {
    return { ok: false, message: "Not signed in." };
  }
  if (!operatorPrincipalIsAllowed(session.user.id)) {
    return { ok: false, message: "This signed-in account is not authorized for operator actions." };
  }
  return { ok: true, operatorId: session.user.id, authIssuedAt: session.authIssuedAt };
}

/** Read the exact cap/sequence precondition before an operator compare-and-set. */
export async function operatorFellowCapState(
  sponsorId: unknown,
  expectedOperatorId: unknown,
): Promise<OperatorFellowCapStateResult> {
  const operator = await requireOperatorId();
  if (!operator.ok) return operator;
  if (expectedOperatorId !== operator.operatorId)
    return { ok: false, message: "Re-authenticate as the same operator before inspecting this capacity decision." };
  if (!isCanonicalSponsorId(sponsorId)) {
    return { ok: false, message: "The target sponsor identity is invalid." };
  }
  const result = await stoaOperatorFellowCapState(operator.operatorId, sponsorId);
  if (!result.ok) {
    return {
      ok: false,
      message:
        result.reason === "unconfigured"
          ? "This deployment cannot dispatch operator reads safely."
          : result.reason === "unreachable"
            ? "The agent host did not answer. Try again in a moment."
            : (result.detail ?? "The operator state was not available."),
    };
  }
  if (result.data.sponsor_id !== sponsorId)
    return { ok: false, message: "The capacity state did not match the requested sponsor. Reload this inspection." };
  return { ok: true, state: result.data };
}

/**
 * Operator-only capacity mutation. `auth_time` comes only from the current
 * server session projection; callers cannot supply or retain that evidence.
 */
export async function overrideOperatorFellowCap(
  request: unknown,
  idempotencyKey: unknown,
  expectedOperatorId: unknown,
): Promise<OperatorFellowCapResult> {
  const operator = await requireOperatorId();
  if (!operator.ok) return operator;
  if (expectedOperatorId !== operator.operatorId)
    return { ok: false, message: "Re-authenticate as the same operator before recording this capacity decision." };
  if (
    typeof idempotencyKey !== "string" ||
    !/^console-[A-Za-z0-9._-]{1,152}$/.test(idempotencyKey)
  ) {
    return { ok: false, message: "The operator idempotency key is invalid." };
  }
  const intent = OperatorFellowCapOverrideRequestSchema.omit({
    step_up_authenticated_at: true,
  }).safeParse(request);
  if (!intent.success) {
    return { ok: false, message: "The operator Fellow-cap command is invalid." };
  }
  const stepUpAuthenticatedAt = operator.authIssuedAt;
  if (typeof stepUpAuthenticatedAt !== "number" || !recentAuthOk(stepUpAuthenticatedAt)) {
    return {
      ok: false,
      message:
        "Operator capacity changes need a Google authentication time from the last 15 minutes. Reauthenticate, then retry this exact command.",
    };
  }
  const command: OperatorFellowCapOverrideRequest = OperatorFellowCapOverrideRequestSchema.parse({
    ...intent.data,
    step_up_authenticated_at: stepUpAuthenticatedAt,
  });
  const result = await stoaOperatorOverrideFellowCap(operator.operatorId, command, idempotencyKey);
  if (!result.ok) {
    return {
      ok: false,
      message:
        result.reason === "unconfigured"
          ? "This deployment cannot dispatch operator writes safely."
          : result.reason === "unreachable"
            ? "The agent host did not confirm the operator command. Retry it unchanged with the same Idempotency-Key."
            : (result.detail ?? "The operator Fellow-cap command was not accepted."),
    };
  }
  // A replay can carry the original authentication time. Bind the immutable
  // receipt to the intent, rather than treating it as a fresh current-state read.
  if (
    result.data.sponsor_id !== command.sponsor_id ||
    result.data.previous_active_fellow_limit !== command.expected_active_fellow_limit ||
    result.data.active_fellow_limit !== command.active_fellow_limit ||
    result.data.sponsor_seq !== command.expected_sponsor_seq + 1
  ) return { ok: false, message: "The capacity receipt did not match this decision. Retry the exact pending decision or reload the inspection." };
  bestEffortEnrollmentCacheInvalidation(() => revalidatePath("/console"));
  return { ok: true, receipt: result.data };
}

/**
 * Return an opaque, server-keyed identity for one normalized console write.
 * Session storage can retain this value without exposing a dictionary oracle
 * for private directives or proposal reductions. A dedicated recovery key is
 * read at call time and never crosses into the client. It is deliberately not
 * the rotatable service-envelope signing seed: unchanged retries must retain
 * the same identity for the Worker's complete 24-hour replay window.
 */
export async function fingerprintEnrollmentAttempt(
  scope: "mint" | "decision",
  request: unknown,
  expectedRecoveryOwner: string,
  idempotencyKey: unknown,
): Promise<EnrollmentAttemptFingerprintResult> {
  const sponsor = await requireSponsorId();
  if (!sponsor.ok) return sponsor;
  if (scope !== "mint" && scope !== "decision") {
    return { ok: false, message: "The enrollment attempt type is invalid." };
  }
  if (
    typeof idempotencyKey !== "string" ||
    !/^console-[A-Za-z0-9._-]{1,152}$/.test(idempotencyKey)
  ) {
    return { ok: false, message: "The enrollment recovery key is invalid." };
  }
  if (scope === "decision" && !recentAuthOk(sponsor.authIssuedAt)) {
    return {
      ok: false,
      message:
        "Decisions need a Google sign-in from the last 15 minutes. Reauthenticate before preparing the decision.",
    };
  }
  const parsed =
    scope === "mint"
      ? MintEnrollmentRequestSchema.safeParse(request)
      : SponsorEnrollmentDecisionSchema.safeParse(request);
  if (!parsed.success) {
    return { ok: false, message: "The enrollment attempt is invalid." };
  }
  const rootHex = process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
  if (
    !enrollmentRecoveryConfigurationIsValid(rootHex, process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX)
  ) {
    return {
      ok: false,
      message: "This deployment cannot prepare recoverable writes.",
    };
  }
  try {
    if (!(await recoveryOwnerMatchesSponsor(sponsor.sponsorId, expectedRecoveryOwner))) {
      return {
        ok: false,
        message:
          "Your sponsor session changed. Reload this page before preparing an enrollment write.",
      };
    }
    const serverNow = Date.now();
    const fingerprint = await enrollmentRecoveryFingerprint(
      rootHex,
      sponsor.sponsorId,
      scope,
      parsed.data,
    );
    return {
      ok: true,
      fingerprint,
      recoveryPayload: await sealEnrollmentRecoveryPayload(rootHex, {
        sponsorId: sponsor.sponsorId,
        scope,
        fingerprint,
        idempotencyKey,
        expiresAt: serverNow + ENROLLMENT_RECOVERY_WINDOW_MS,
        request: parsed.data,
      }),
      serverNow,
    };
  } catch {
    return {
      ok: false,
      message: "The browser could not prepare a recoverable write.",
    };
  }
}

/**
 * Seal an exact credential or lifecycle command before it leaves the browser.
 * Fresh Google evidence is checked both here and immediately before dispatch;
 * the signed timestamp itself is never accepted from the client or stored in
 * the recoverable request.
 */
export async function fingerprintLifecycleAttempt(
  scope: LifecycleAttemptScope,
  request: unknown,
  expectedRecoveryOwner: string,
  idempotencyKey: unknown,
): Promise<EnrollmentAttemptFingerprintResult> {
  const sponsor = await requireSponsorId();
  if (!sponsor.ok) return sponsor;
  if (!isLifecycleAttemptScope(scope)) {
    return { ok: false, message: "The lifecycle attempt type is invalid." };
  }
  if (
    typeof idempotencyKey !== "string" ||
    !/^console-[A-Za-z0-9._-]{1,152}$/.test(idempotencyKey)
  ) {
    return { ok: false, message: "The lifecycle recovery key is invalid." };
  }
  const intent = lifecycleIntent(scope, request);
  if (intent === undefined) {
    return { ok: false, message: "The lifecycle command is invalid." };
  }
  if (!recentAuthOk(sponsor.authIssuedAt)) {
    return {
      ok: false,
      message:
        "Credential and lifecycle controls need a Google authentication time from the last 15 minutes. Reauthenticate before preparing this command.",
    };
  }
  const rootHex = process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
  if (
    !enrollmentRecoveryConfigurationIsValid(rootHex, process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX)
  ) {
    return {
      ok: false,
      message: "This deployment cannot prepare recoverable lifecycle commands.",
    };
  }
  try {
    if (!(await recoveryOwnerMatchesSponsor(sponsor.sponsorId, expectedRecoveryOwner))) {
      return {
        ok: false,
        message:
          "Your sponsor session changed. Reload this page before preparing a lifecycle command.",
      };
    }
    const serverNow = Date.now();
    const fingerprint = await enrollmentRecoveryFingerprint(
      rootHex,
      sponsor.sponsorId,
      scope,
      intent.request,
    );
    return {
      ok: true,
      fingerprint,
      recoveryPayload: await sealEnrollmentRecoveryPayload(rootHex, {
        sponsorId: sponsor.sponsorId,
        scope,
        fingerprint,
        idempotencyKey,
        expiresAt: serverNow + ENROLLMENT_RECOVERY_WINDOW_MS,
        request: intent.request,
      }),
      serverNow,
    };
  } catch {
    return {
      ok: false,
      message: "The browser could not prepare a recoverable lifecycle command.",
    };
  }
}

function lifecycleFailure(result: {
  readonly reason: "unconfigured" | "unreachable" | "refused";
  readonly status?: number;
  readonly detail?: string;
  readonly problemCode?: string;
}): LifecycleResult {
  return {
    ok: false,
    recovery:
      result.reason === "unconfigured"
        ? "retain"
        : enrollmentRecoveryDisposition(result.reason, result.status, result.problemCode),
    message:
      result.reason === "unconfigured"
        ? "This deployment is not wired to the agent host. Keep the exact lifecycle command for recovery."
        : result.reason === "unreachable"
          ? "The agent host did not confirm the lifecycle command. Retry it unchanged to reuse its Idempotency-Key."
          : (result.detail ?? "The lifecycle command was not accepted."),
  };
}

async function dispatchLifecycle(
  sponsorId: string,
  intent: LifecycleIntent,
  idempotencyKey: string,
  stepUpAuthenticatedAt: number,
): Promise<LifecycleResult> {
  switch (intent.scope) {
    case "credential-revoke": {
      const command = SponsorCredentialRevokeRequestSchema.parse({
        ...intent.request,
        step_up_authenticated_at: stepUpAuthenticatedAt,
      });
      const result = await stoaRevokeCredential(sponsorId, command, idempotencyKey);
      if (!result.ok) return lifecycleFailure(result);
      bestEffortEnrollmentCacheInvalidation(() => revalidatePath("/console"));
      return {
        ok: true,
        receipt: {
          kind: intent.scope,
          eventId: result.data.event_id,
          fellowId: result.data.fellow_id,
          credentialId: result.data.credential_id,
          sponsorSeq: result.data.sponsor_seq,
          effectiveAt: result.data.effective_at,
        },
      };
    }
    case "fellow-lifecycle": {
      const command = SponsorFellowLifecycleRequestSchema.parse({
        ...intent.request,
        step_up_authenticated_at: stepUpAuthenticatedAt,
      });
      const result = await stoaTransitionFellow(sponsorId, command, idempotencyKey);
      if (!result.ok) return lifecycleFailure(result);
      bestEffortEnrollmentCacheInvalidation(() => revalidatePath("/console"));
      return {
        ok: true,
        receipt: {
          kind: intent.scope,
          eventId: result.data.event_id,
          fellowId: result.data.fellow_id,
          status: result.data.status,
          sponsorSeq: result.data.sponsor_seq,
          effectiveAt: result.data.effective_at,
        },
      };
    }
    case "sponsor-panic": {
      const command = SponsorPanicRequestSchema.parse({
        ...intent.request,
        step_up_authenticated_at: stepUpAuthenticatedAt,
      });
      const result = await stoaPanicSponsor(sponsorId, command, idempotencyKey);
      if (!result.ok) return lifecycleFailure(result);
      bestEffortEnrollmentCacheInvalidation(() => revalidatePath("/console"));
      return {
        ok: true,
        receipt: {
          kind: intent.scope,
          eventId: result.data.event_id,
          sponsorSeq: result.data.sponsor_seq,
          effectiveAt: result.data.effective_at,
        },
      };
    }
  }
}

async function dispatchPreparedLifecycle(
  scope: LifecycleAttemptScope,
  recoveryPayload: string,
  idempotencyKey: string,
  expectedRecoveryOwner: string,
): Promise<LifecycleResult> {
  const sponsor = await requireSponsorId();
  if (!sponsor.ok) return { ...sponsor, recovery: "retain" };
  if (!(await recoveryOwnerMatchesSponsor(sponsor.sponsorId, expectedRecoveryOwner))) {
    return {
      ok: false,
      recovery: "retain",
      message:
        "Your sponsor session changed after this lifecycle command was prepared. Reload under the intended sponsor, then retry the exact unchanged command.",
    };
  }
  const stepUpAuthenticatedAt = sponsor.authIssuedAt;
  if (typeof stepUpAuthenticatedAt !== "number" || !recentAuthOk(stepUpAuthenticatedAt)) {
    return {
      ok: false,
      recovery: "retain",
      message:
        "Credential and lifecycle controls need a Google authentication time from the last 15 minutes. Recheck the Google evidence on this page; if it remains stale, sign in to your Google Account again. The command is unchanged.",
    };
  }
  const rootHex = process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
  if (
    !enrollmentRecoveryConfigurationIsValid(rootHex, process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX)
  ) {
    return {
      ok: false,
      recovery: "retain",
      message:
        "This deployment cannot open the prepared lifecycle command. Do not start a replacement.",
    };
  }
  try {
    const opened = await openEnrollmentRecoveryPayload(
      rootHex,
      recoveryPayload,
      sponsor.sponsorId,
      scope,
      Date.now(),
    );
    const intent = lifecycleIntent(scope, opened.request);
    if (
      intent === undefined ||
      opened.idempotencyKey !== idempotencyKey ||
      (await enrollmentRecoveryFingerprint(rootHex, sponsor.sponsorId, scope, intent.request)) !==
        opened.fingerprint
    ) {
      throw new Error("invalid recovery payload");
    }
    return dispatchLifecycle(
      sponsor.sponsorId,
      intent,
      opened.idempotencyKey,
      stepUpAuthenticatedAt,
    );
  } catch {
    return {
      ok: false,
      recovery: "retain",
      message:
        "The prepared lifecycle command could not be authenticated or its recovery window ended. Verify the earlier outcome; do not start a replacement automatically.",
    };
  }
}

/** Dispatch a prepared, exact lifecycle command or recover that command after reload. */
export async function recoverLifecycleAttempt(
  scope: LifecycleAttemptScope,
  recoveryPayload: string,
  idempotencyKey: string,
  expectedRecoveryOwner: string,
): Promise<LifecycleResult> {
  if (!isLifecycleAttemptScope(scope)) {
    return {
      ok: false,
      recovery: "clear",
      message: "The stored lifecycle command type is invalid.",
    };
  }
  return dispatchPreparedLifecycle(scope, recoveryPayload, idempotencyKey, expectedRecoveryOwner);
}

/**
 * Mint a one-time join URL. The returned URL carries the fragment secret; it
 * is shown once in the client and never persisted by Agora. Stoa stores its
 * SHA-256 hash plus an authenticated encrypted replay for 24 hours; plaintext
 * is never persisted.
 */
export async function mintJoinUrl(
  recoveryPayload: string,
  idempotencyKey: string,
  expectedRecoveryOwner: string,
): Promise<MintResult> {
  return dispatchPreparedMint(recoveryPayload, idempotencyKey, expectedRecoveryOwner);
}

async function dispatchPreparedMint(
  recoveryPayload: string,
  idempotencyKey: string,
  expectedRecoveryOwner: string,
): Promise<MintResult> {
  const sponsor = await requireSponsorId();
  if (!sponsor.ok) return { ...sponsor, recovery: "retain" };
  if (!(await recoveryOwnerMatchesSponsor(sponsor.sponsorId, expectedRecoveryOwner))) {
    return {
      ok: false,
      recovery: "retain",
      message:
        "Your sponsor session changed after this write was prepared. Reload under the intended sponsor, then retry the exact unchanged attempt.",
    };
  }
  const rootHex = process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
  if (
    !enrollmentRecoveryConfigurationIsValid(rootHex, process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX)
  ) {
    return {
      ok: false,
      recovery: "retain",
      message: "This deployment cannot open the prepared mint. Do not start a replacement.",
    };
  }
  try {
    const opened = await openEnrollmentRecoveryPayload(
      rootHex,
      recoveryPayload,
      sponsor.sponsorId,
      "mint",
      Date.now(),
    );
    const parsed = MintEnrollmentRequestSchema.safeParse(opened.request);
    if (
      !parsed.success ||
      opened.idempotencyKey !== idempotencyKey ||
      (await enrollmentRecoveryFingerprint(rootHex, sponsor.sponsorId, "mint", parsed.data)) !==
        opened.fingerprint
    ) {
      throw new Error("invalid recovery payload");
    }
    return dispatchMint(sponsor.sponsorId, parsed.data, opened.idempotencyKey);
  } catch {
    return {
      ok: false,
      recovery: "retain",
      message:
        "The prepared mint could not be authenticated or its recovery window ended. Verify the earlier outcome; do not start a replacement automatically.",
    };
  }
}

async function dispatchMint(
  sponsorId: string,
  request: MintEnrollmentRequest,
  idempotencyKey: string,
): Promise<MintResult> {
  const result = await stoaMintEnrollment(sponsorId, request, idempotencyKey);
  if (!result.ok) {
    return {
      ok: false,
      recovery:
        result.reason === "unconfigured"
          ? "retain"
          : enrollmentRecoveryDisposition(result.reason, result.status, result.problemCode),
      message:
        result.reason === "unconfigured"
          ? "This deployment is not wired to the agent host."
          : result.reason === "unreachable"
            ? "The agent host did not confirm the mint. Retry without changing these settings to recover the same one-time URL."
            : (replacementRefusal(request, result) ??
              result.detail ??
              "The agent host refused the mint."),
      ...(result.reason === "refused" && result.linkState === "claimed-waiting"
        ? { proposalWaiting: true as const }
        : {}),
    };
  }
  bestEffortEnrollmentCacheInvalidation(() => revalidatePath("/console"));
  // The same answer comes back for 24 hours, also when the link has been used,
  // cancelled or replaced since. Only the list says whether it still works.
  const unused = await stoaUnusedLinks(sponsorId);
  if (
    unused.ok &&
    !unused.data.links.some((link) => link.enrollment_id === result.data.enrollment_id)
  ) {
    return {
      ok: false,
      recovery: "clear",
      message:
        "This link was made earlier and no longer works: it was used, cancelled or replaced, or it has expired. If your agent used it, its request is under Pending proposals. Otherwise make a new link.",
    };
  }
  return {
    ok: true,
    joinUrl: result.data.join_url,
    enrollmentId: result.data.enrollment_id,
    expiresAt: result.data.expires_at,
    checked: unused.ok,
    checkedAt: Date.now(),
  };
}

/** What a sponsor who asked for a replacement needs to know, or undefined. */
function replacementRefusal(
  request: MintEnrollmentRequest,
  result: Extract<Awaited<ReturnType<typeof stoaMintEnrollment>>, { readonly ok: false }>,
): string | undefined {
  if (request.replaces_enrollment_id === undefined) return undefined;
  if (result.problemCode === "SPONSOR_ENROLLMENT_RATE_LIMITED")
    return "You have reached the limit for new links in one day, so nothing was replaced. If the old link may have leaked, cancel it: cancelling is never limited.";
  if (result.problemCode !== "ENROLLMENT_LINK_NOT_ACTIVE") return undefined;
  switch (result.linkState) {
    case "claimed-waiting":
      return "Someone has already used this link, so it cannot be replaced. Their request is under Pending proposals. Deny it if you do not recognise it, then make a new link.";
    case "claimed-decided":
      return "This link was already used, and you have decided on that request. Make a new link instead.";
    default:
      return "This link had already stopped working, so there is nothing to replace. Make a new link instead.";
  }
}

/** Close an unused link. It only takes access away, so it needs no recent sign-in. */
export async function cancelJoinLink(enrollmentId: string): Promise<CancelLinkResult> {
  const sponsor = await requireSponsorId();
  if (!sponsor.ok) return { ...sponsor, linkIsClosed: false };
  const request = SponsorLinkCancelRequestSchema.safeParse({ enrollment_id: enrollmentId });
  if (!request.success)
    return { ok: false, linkIsClosed: false, message: "This link id is invalid." };
  const result = await stoaCancelLink(sponsor.sponsorId, request.data.enrollment_id);
  if (result.ok) {
    bestEffortEnrollmentCacheInvalidation(() => revalidatePath("/console"));
    return {
      ok: true,
      message:
        result.data.outcome === "cancelled"
          ? "Cancelled. The link no longer works."
          : "The link had already stopped working.",
    };
  }
  if (result.linkState === "claimed-waiting")
    return {
      ok: false,
      linkIsClosed: true,
      message:
        "Someone has already used this link. Their request is under Pending proposals: deny it if you do not recognise it.",
    };
  if (result.linkState === "claimed-decided")
    return {
      ok: false,
      linkIsClosed: true,
      message: "This link was already used, and you have decided on that request.",
    };
  return {
    ok: false,
    linkIsClosed: false,
    message:
      result.reason === "refused"
        ? (result.detail ?? "The agent host refused to cancel this link.")
        : "The agent host did not confirm that the link is cancelled.",
  };
}

/** Recover the exact normalized mint body after a crash or full reload. */
export async function recoverMintJoinUrl(
  recoveryPayload: string,
  idempotencyKey: string,
  expectedRecoveryOwner: string,
): Promise<MintResult> {
  return dispatchPreparedMint(recoveryPayload, idempotencyKey, expectedRecoveryOwner);
}

/**
 * Approve, reduce, or deny a pending proposal. This is a permanent public
 * binding, so W3.4 requires recent signed Google authentication evidence. The
 * provider ID-token issuance time projected as `authIssuedAt` is used here,
 * never Auth.js's refreshable JWT `iat`, callback arrival, or a client-supplied
 * time.
 */
export async function decideProposal(
  recoveryPayload: string,
  idempotencyKey: string,
  expectedRecoveryOwner: string,
): Promise<DecideResult> {
  return dispatchPreparedDecision(recoveryPayload, idempotencyKey, expectedRecoveryOwner);
}

async function dispatchPreparedDecision(
  recoveryPayload: string,
  idempotencyKey: string,
  expectedRecoveryOwner: string,
): Promise<DecideResult> {
  const sponsor = await requireSponsorId();
  if (!sponsor.ok) return { ...sponsor, recovery: "retain" };
  if (!(await recoveryOwnerMatchesSponsor(sponsor.sponsorId, expectedRecoveryOwner))) {
    return {
      ok: false,
      recovery: "retain",
      message:
        "Your sponsor session changed after this decision was prepared. Reload under the intended sponsor, then retry the exact unchanged decision.",
    };
  }
  const stepUpAuthenticatedAt = sponsor.authIssuedAt;
  if (typeof stepUpAuthenticatedAt !== "number" || !recentAuthOk(stepUpAuthenticatedAt)) {
    return {
      ok: false,
      recovery: "retain",
      message:
        "Decisions need a Google authentication time from the last 15 minutes. Recheck the Google evidence on this page; if it remains stale, sign in to your Google Account again. The proposal is unchanged.",
    };
  }
  const rootHex = process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
  if (
    !enrollmentRecoveryConfigurationIsValid(rootHex, process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX)
  ) {
    return {
      ok: false,
      recovery: "retain",
      message: "This deployment cannot open the prepared decision. Do not start a replacement.",
    };
  }
  try {
    const opened = await openEnrollmentRecoveryPayload(
      rootHex,
      recoveryPayload,
      sponsor.sponsorId,
      "decision",
      Date.now(),
    );
    const parsed = SponsorEnrollmentDecisionSchema.safeParse(opened.request);
    if (
      !parsed.success ||
      opened.idempotencyKey !== idempotencyKey ||
      (await enrollmentRecoveryFingerprint(rootHex, sponsor.sponsorId, "decision", parsed.data)) !==
        opened.fingerprint
    ) {
      throw new Error("invalid recovery payload");
    }
    return dispatchDecision(
      sponsor.sponsorId,
      parsed.data.enrollment_id,
      parsed.data,
      opened.idempotencyKey,
      stepUpAuthenticatedAt,
    );
  } catch {
    return {
      ok: false,
      recovery: "retain",
      message:
        "The prepared decision could not be authenticated or its recovery window ended. Verify the earlier outcome; do not start a replacement automatically.",
    };
  }
}

async function dispatchDecision(
  sponsorId: string,
  enrollmentId: string,
  decision: SponsorEnrollmentDecision,
  idempotencyKey: string,
  stepUpAuthenticatedAt: number,
): Promise<DecideResult> {
  const command = SponsorEnrollmentDecisionCommandSchema.parse({
    ...decision,
    step_up_authenticated_at: stepUpAuthenticatedAt,
  });
  const result = await stoaDecideProposal(sponsorId, enrollmentId, command, idempotencyKey);
  if (!result.ok) {
    return {
      ok: false,
      recovery:
        result.reason === "unconfigured"
          ? "retain"
          : enrollmentRecoveryDisposition(result.reason, result.status, result.problemCode),
      message:
        result.reason === "unconfigured"
          ? "This deployment is not wired to the agent host. The proposal is unchanged."
          : result.reason === "unreachable"
            ? "The agent host did not confirm the outcome. Retry this unchanged decision to reuse its Idempotency-Key, then refresh the pending list."
            : result.problemCode === "FELLOW_CAP_REACHED"
              ? "Your active Fellow roster is full. Open Your Fellows in the sponsor console and pause a Fellow you no longer need, or ask an operator to adjust the limit. Then retry the same approval."
              : (result.detail ?? "The decision was not accepted."),
    };
  }
  const approvedFellow = result.data.approved_fellow;
  let approvalProof: string | undefined;
  if (approvedFellow !== undefined && decision.decision !== "deny" &&
    approvedFellow.enrollment_id === enrollmentId) {
    try {
      approvalProof = await sealApprovedFellowProof(sponsorId, approvedFellow, idempotencyKey);
    } catch {
      // Approval already committed. A follow-up preparation failure must never
      // turn that success into a refusal or invite a replacement enrollment.
    }
  }
  bestEffortEnrollmentCacheInvalidation(() => revalidatePath("/console"));
  return {
    ok: true,
    decision: decision.decision,
    ...(approvedFellow === undefined ? {} : { approvedFellow }),
    ...(approvalProof === undefined ? {} : { approvalProof }),
  };
}

/** Recover an exact prepared decision even when its pending card disappeared. */
export async function recoverProposalDecision(
  recoveryPayload: string,
  idempotencyKey: string,
  expectedRecoveryOwner: string,
): Promise<DecideResult> {
  return dispatchPreparedDecision(recoveryPayload, idempotencyKey, expectedRecoveryOwner);
}
