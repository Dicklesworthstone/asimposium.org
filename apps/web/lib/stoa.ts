import "server-only";

import {
  ADMIN_REPORT_DETAIL_MAX_RESPONSE_BYTES,
  type AdminAreaRenameRequest,
  AdminAreaRenameRequestSchema,
  type AdminAreaRenameResponse,
  AdminAreaRenameResponseSchema,
  type AdminAuditHistoryResponse,
  AdminAuditHistoryResponseSchema,
  type AdminContentControlRequest,
  type AdminContentRemovalRequest,
  AdminContentRemovalRequestSchema,
  type AdminContentRemovalResponse,
  AdminContentRemovalResponseSchema,
  AdminContentControlRequestSchema,
  type AdminContentControlResponse,
  AdminContentControlResponseSchema,
  type AdminQuarantineCaseDetail,
  AdminQuarantineCaseDetailSchema,
  type AdminQuarantineDecisionRequest,
  AdminQuarantineDecisionRequestSchema,
  type AdminQuarantineDecisionResponse,
  AdminQuarantineDecisionResponseSchema,
  type AdminQuarantineQueueResponse,
  AdminQuarantineQueueResponseSchema,
  type AdminReportDetail,
  AdminReportDetailSchema,
  AdminReportIdSchema,
  type AdminReportResolutionRequest,
  AdminReportResolutionRequestSchema,
  type AdminReportResolutionResponse,
  AdminReportResolutionResponseSchema,
  type AdminReportsQueueResponse,
  AdminReportsQueueResponseSchema,
  type AdminSponsorReinstatementReceipt,
  AdminSponsorReinstatementReceiptSchema,
  type AdminSponsorReinstatementRequest,
  AdminSponsorReinstatementRequestSchema,
  type AdminSponsorStrikeReceipt,
  AdminSponsorStrikeReceiptSchema,
  type AdminSponsorStrikeRequest,
  AdminSponsorStrikeRequestSchema,
  type AdminSponsorSuspensionReceipt,
  AdminSponsorSuspensionReceiptSchema,
  type AdminSponsorSuspensionRequest,
  AdminSponsorSuspensionRequestSchema,
  type AdminSponsorSuspensionState,
  AdminSponsorSuspensionStateSchema,
  assertNoScientificDispositionOverride,
  type CommentaryItem,
  CommentaryItemSchema,
  type DeviceLookupResponse,
  DeviceLookupResponseSchema,
  DirectorCapCommandSchema,
  isTrustedStoaOrigin,
  type EnrollmentLinkState,
  type MintEnrollmentRequest,
  type MintEnrollmentResponse,
  MintEnrollmentResponseSchema,
  type OperatorFellowCapAuditCursor,
  OperatorFellowCapAuditCursorSchema,
  type OperatorFellowCapAuditPageResponse,
  OperatorFellowCapAuditPageResponseSchema,
  type OperatorFellowCapOverrideRequest,
  OperatorFellowCapOverrideRequestSchema,
  type OperatorFellowCapOverrideResponse,
  OperatorFellowCapOverrideResponseSchema,
  type OperatorFellowCapStateResponse,
  OperatorFellowCapStateResponseSchema,
  type ProblemAreasResponse,
  ProblemAreasResponseSchema,
  type ProblemCode,
  ProblemCodeSchema,
  type ProblemDetail,
  ProblemDetailSchema,
  ProblemDocumentSchema,
  ProblemIdSchema,
  type ProblemLifecycleActionRequest,
  ProblemLifecycleActionRequestSchema,
  type ProblemPublicationPreview,
  ProblemPublicationPreviewSchema,
  type ProblemPublicationResponse,
  ProblemPublicationResponseSchema,
  type ProblemSlowModeReceipt,
  ProblemSlowModeReceiptSchema,
  type ProblemSlowModeRequest,
  ProblemSlowModeRequestSchema,
  type ProblemSlowModeState,
  ProblemSlowModeStateSchema,
  PublicLedgerProblemIdSchema,
  parseStoaJoinUrl,
  type SaveProblemBriefRequest,
  SaveProblemBriefRequestSchema,
  SaveProblemBriefResponseSchema,
  ScreeningPromotionDeniedResponseSchema,
  ScreeningPromotionHoldResponseSchema,
  type ScreeningPromotionPolicyResponse,
  SPONSOR_ACTIVITY_MAX_RESPONSE_BYTES,
  SPONSOR_INBOX_MAX_RESPONSE_BYTES,
  SPONSOR_REPORTS_MAX_RESPONSE_BYTES,
  SPONSOR_WORKSHOP_CURSOR_MAX_RESPONSE_BYTES,
  SPONSOR_WORKSHOP_INDEX_MAX_RESPONSE_BYTES,
  SPONSOR_WORKSHOP_MAX_RESPONSE_BYTES,
  SPONSOR_WORKSHOP_ROOM_TICKET_MAX_RESPONSE_BYTES,
  type SponsorActivityRequest,
  SponsorActivityRequestSchema,
  type SponsorActivityResponse,
  SponsorActivityResponseSchema,
  type SponsorBootstrapResponse,
  SponsorBootstrapResponseSchema,
  type SponsorCommentaryPostRequest,
  SponsorCommentaryPostRequestSchema,
  type SponsorCommentaryTombstoneRequest,
  SponsorCommentaryTombstoneRequestSchema,
  type SponsorCredentialRevokeRequest,
  type SponsorCredentialRevokeResponse,
  SponsorCredentialRevokeResponseSchema,
  type SponsorEmailPreference,
  SponsorEmailPreferenceSchema,
  type SponsorEmailPreferencesUpdate,
  SponsorEmailPreferencesUpdateSchema,
  type SponsorEnrollmentDecisionCommand,
  type SponsorEnrollmentDecisionResponse,
  SponsorEnrollmentDecisionResponseSchema,
  type SponsorFellowCursor,
  SponsorFellowCursorSchema,
  type SponsorFellowLifecycleRequest,
  type SponsorFellowLifecycleResponse,
  SponsorFellowLifecycleResponseSchema,
  type SponsorFellowListResponse,
  SponsorFellowListResponseSchema,
  type SponsorFellowRebindCreateRequest,
  type SponsorFellowRebindCreateResponse,
  SponsorFellowRebindCreateResponseSchema,
  type SponsorFellowRebindDecisionRequest,
  type SponsorFellowRebindDecisionResponse,
  SponsorFellowRebindDecisionResponseSchema,
  type SponsorFellowRebindListResponse,
  SponsorFellowRebindListResponseSchema,
  type SponsorFellowTransferAcceptRequest,
  type SponsorFellowTransferAcceptResponse,
  SponsorFellowTransferAcceptResponseSchema,
  type SponsorFellowTransferCancelRequest,
  type SponsorFellowTransferCancelResponse,
  SponsorFellowTransferCancelResponseSchema,
  type SponsorFellowTransferInitiateRequest,
  type SponsorFellowTransferInitiateResponse,
  SponsorFellowTransferInitiateResponseSchema,
  type SponsorFellowTransferListResponse,
  SponsorFellowTransferListResponseSchema,
  type SponsorFellowTransferRejectRequest,
  type SponsorFellowTransferRejectResponse,
  SponsorFellowTransferRejectResponseSchema,
  type SponsorFollowListResponse,
  SponsorFollowListResponseSchema,
  type SponsorFollowQuery,
  SponsorFollowQuerySchema,
  type SponsorFollowReceipt,
  SponsorFollowReceiptSchema,
  type SponsorFollowRequest,
  SponsorFollowRequestSchema,
  type SponsorInboxRequest,
  SponsorInboxRequestSchema,
  type SponsorInboxResponse,
  SponsorInboxResponseSchema,
  type SponsorPanicRequest,
  type SponsorPanicResponse,
  SponsorPanicResponseSchema,
  type SponsorPostureClearRequest,
  SponsorPostureClearRequestSchema,
  type SponsorPostureClearResponse,
  SponsorPostureClearResponseSchema,
  type SponsorProblemBrief,
  type SponsorProblemBriefListResponse,
  SponsorProblemBriefListResponseSchema,
  type SponsorProblemHideReceipt,
  SponsorProblemHideReceiptSchema,
  type SponsorProblemHideRequest,
  SponsorProblemHideRequestSchema,
  type SponsorProblemListResponse,
  SponsorProblemListResponseSchema,
  type SponsorLinkCancelResponse,
  SponsorLinkCancelResponseSchema,
  type SponsorProposalListResponse,
  SponsorProposalListResponseSchema,
  type SponsorUnusedLinksResponse,
  SponsorUnusedLinksResponseSchema,
  type SponsorReportReceipt,
  SponsorReportReceiptSchema,
  type SponsorReportSubmission,
  SponsorReportSubmissionSchema,
  type SponsorReportsRequest,
  SponsorReportsRequestSchema,
  type SponsorReportsResponse,
  SponsorReportsResponseSchema,
  type SponsorScreeningPostureResponse,
  SponsorScreeningPostureResponseSchema,
  type SponsorSuspensionStatus,
  SponsorSuspensionStatusSchema,
  type SponsorWorkshopCursorRequest,
  SponsorWorkshopCursorRequestSchema,
  type SponsorWorkshopCursorResponse,
  SponsorWorkshopCursorResponseSchema,
  type SponsorWorkshopIndexRequest,
  SponsorWorkshopIndexRequestSchema,
  type SponsorWorkshopIndexResponse,
  SponsorWorkshopIndexResponseSchema,
  type SponsorWorkshopMutationRequest,
  SponsorWorkshopMutationRequestSchema,
  type SponsorWorkshopMutationResponse,
  SponsorWorkshopMutationResponseSchema,
  type SponsorWorkshopRequest,
  SponsorWorkshopRequestSchema,
  type SponsorWorkshopRoomTicketRequest,
  SponsorWorkshopRoomTicketRequestSchema,
  type SponsorWorkshopRoomTicketResponse,
  SponsorWorkshopRoomTicketResponseSchema,
  type SponsorWorkshopView as SponsorWorkshopViewContract,
  SponsorWorkshopViewSchema,
  sponsorActivityMatchesRequest,
  sponsorInboxPageIsValid,
  sponsorReportsMatchRequest,
  sponsorWorkshopIndexPageIsValid,
  type WithdrawProblemBriefRequest,
  WithdrawProblemBriefRequestSchema,
  type WithdrawProblemBriefResponse,
  WithdrawProblemBriefResponseSchema,
} from "@asimposium/contracts";
import {
  type SponsorDirectiveListResponse,
  SponsorDirectiveListResponseSchema,
  type SponsorDirectiveReceipt,
  SponsorDirectiveReceiptSchema,
  type SponsorDirectiveRequest,
  SponsorDirectiveRequestSchema,
} from "@asimposium/contracts/directives";

export type { SponsorWorkshopObject, SponsorWorkshopView } from "@asimposium/contracts";

import {
  enrollmentRecoveryConfigurationIsValid,
  enrollmentRecoveryOwner,
} from "./enrollment-recovery";
import { importEd25519PrivateSeedHex } from "./service-envelope";
import { isCanonicalSponsorId } from "./sponsor-id";
import {
  dispatchSignedSponsorRequest,
  MAX_SPONSOR_WORKSHOP_PREVIEW_REQUESTS,
} from "./stoa-sponsor";

/**
 * Agora's typed client for the Stoa sponsor surface. Server-only: it reads the
 * envelope signing key from the environment at call time (never at module
 * scope) and must never be imported by a client component.
 *
 * The route templates and action strings here are the contract with
 * `apps/wire/src/enrollment/router.ts`; the Worker's envelope verification
 * signs over exactly these strings, so a rename on one side without the other
 * fails closed as `bad_signature`, never as a silent mismatch.
 */

const ROUTE_MINT = "/v1/enrollments";
const ROUTE_PROPOSALS = "/v1/enrollments/proposals";
const ROUTE_DECISION = "/v1/enrollments/:enrollmentId/decision";
const ROUTE_UNUSED_LINKS = "/v1/enrollments/links";
const ROUTE_LINK_CANCEL = "/v1/enrollments/:enrollmentId/cancel";
const ROUTE_FELLOWS = "/v1/fellows";
const ROUTE_FELLOWS_AFTER = "/v1/fellows/after/:cursor";
const ROUTE_CREDENTIAL_REVOKE = "/v1/fellows/credentials/revoke";
const ROUTE_FELLOW_LIFECYCLE = "/v1/fellows/lifecycle";
const ROUTE_SPONSOR_PANIC = "/v1/sponsors/panic";
const ROUTE_SPONSOR_TRANSFERS = "/v1/sponsors/transfers";
const ROUTE_SPONSOR_WORKSHOP = "/v1/sponsors/workshop";
const ROUTE_SPONSOR_WORKSHOP_CURSOR = "/v1/sponsors/workshop/cursor";
const ROUTE_SPONSOR_WORKSHOP_ROOM_TICKET = "/v1/sponsors/workshop/room-ticket";
const ROUTE_SPONSOR_WORKSHOP_INDEX = "/v1/sponsors/workshops";
const ROUTE_SPONSOR_WORKSHOP_ACTION = "/v1/sponsors/workshop/action";
const ROUTE_BOOTSTRAP = "/v1/sponsors/bootstrap";
const ROUTE_DEVICE_LOOKUP = "/v1/device-lookup";
const ROUTE_SPONSOR_DIRECTIVES = "/v1/sponsors/directives";
const ROUTE_SPONSOR_PROHIBITIONS = "/v1/sponsors/directives/prohibitions";
const ROUTE_OPERATOR_FELLOW_CAP = "/v1/operators/fellow-cap";
const ROUTE_OPERATOR_FELLOW_CAP_STATE = "/v1/operators/sponsors/:sponsorId/fellow-cap";
const ROUTE_OPERATOR_FELLOW_CAP_HISTORY = "/v1/operators/sponsors/:sponsorId/fellow-cap/history";
const ROUTE_OPERATOR_FELLOW_CAP_HISTORY_AFTER =
  "/v1/operators/sponsors/:sponsorId/fellow-cap/history/after/:cursor";
const ROUTE_OPERATOR_QUARANTINE = "/v1/operators/quarantine";
const ROUTE_OPERATOR_QUARANTINE_CASE = "/v1/operators/quarantine/:caseId";
const ROUTE_OPERATOR_QUARANTINE_DECISION = "/v1/operators/quarantine/decision";
const ROUTE_OPERATOR_REPORTS = "/v1/operators/reports";
const ROUTE_OPERATOR_REPORT_DETAIL = "/v1/operators/reports/:reportId";
const ROUTE_OPERATOR_REPORTS_RESOLUTION = "/v1/operators/reports/resolution";
const ROUTE_OPERATOR_CONTENT_CONTROL = "/v1/operators/content-control";
const ROUTE_OPERATOR_CONTENT_REMOVAL = "/v1/operators/content-removal";
const ROUTE_OPERATOR_AREA_RENAME = "/v1/operators/areas/rename";
const ROUTE_OPERATOR_AUDIT_HISTORY = "/v1/operators/audit-history";
const ROUTE_SPONSOR_EMAIL_PREFERENCES = "/v1/sponsors/email-preferences";

const ACTION_MINT = "enrollment.mint";
const ACTION_PROPOSALS = "enrollment.proposals.list";
const ACTION_DECIDE = "enrollment.decide";
const ACTION_UNUSED_LINKS = "enrollment.links.list";
const ACTION_LINK_CANCEL = "enrollment.cancel";
const ACTION_FELLOWS = "fellows.list";
const ACTION_CREDENTIAL_REVOKE = "fellow.credential.revoke";
const ACTION_FELLOW_LIFECYCLE = "fellow.lifecycle.change";
const ACTION_SPONSOR_PANIC = "sponsor.panic";
const ROUTE_SPONSOR_REPORTS = "/v1/sponsors/reports";
const ROUTE_SPONSOR_POSTURE = "/v1/sponsors/screening-posture";
const ROUTE_SPONSOR_POSTURE_CLEAR = "/v1/sponsors/screening-posture/clear";
const ACTION_SPONSOR_REPORT = "sponsor.report";
const ACTION_WORKSHOP_READ = "workshop.read";
const ACTION_WORKSHOP_LIST = "workshop.list";
const ACTION_WORKSHOP_ACTION = "workshop.action";
const ACTION_BOOTSTRAP = "sponsor.bootstrap";
const ACTION_DEVICE_LOOKUP = "enrollment.device.lookup";
const ACTION_DIRECTIVE_ISSUE = "issue-directive";
const ACTION_DIRECTIVE_LIST = "list-directives";
const ACTION_OPERATOR_FELLOW_CAP_OVERRIDE = "operator.fellow-cap.override";
const ACTION_OPERATOR_FELLOW_CAP_READ = "operator.fellow-cap.read";
const ACTION_OPERATOR_FELLOW_CAP_HISTORY = "operator.fellow-cap.history";
const ACTION_OPERATOR_QUARANTINE_LIST = "operator.quarantine.list";
const ACTION_OPERATOR_QUARANTINE_READ = "operator.quarantine.read";
const ACTION_OPERATOR_QUARANTINE_DECIDE = "operator.quarantine.decide";
const ACTION_OPERATOR_REPORTS_LIST = "operator.reports.list";
const ACTION_OPERATOR_REPORT_READ = "operator.reports.read";
const ACTION_OPERATOR_REPORTS_RESOLVE = "operator.reports.resolve";
const ACTION_OPERATOR_CONTENT_CONTROL = "operator.content.control";
const ACTION_OPERATOR_CONTENT_REMOVE = "operator.content.remove";
const ACTION_OPERATOR_AREA_RENAME = "operator.area.rename";
const ACTION_OPERATOR_AUDIT_HISTORY = "operator.audit.history";
const ACTION_EMAIL_PREFERENCES_READ = "email-preferences.read";
const ACTION_EMAIL_PREFERENCES_WRITE = "email-preferences.write";

export type StoaCall<T> =
  | { readonly ok: true; readonly data: T }
  | {
      readonly ok: false;
      /** `unconfigured`: no signing key here. `unreachable`: host down or bad body. `refused`: a problem, screening denial, or private hold. */
      readonly reason: "unconfigured" | "unreachable" | "refused";
      readonly status?: number;
      readonly detail?: string;
      readonly problemCode?: ProblemCode;
      /** Canonical screening outcomes are not ProblemDocuments or public write receipts. */
      readonly screening?: ScreeningPromotionPolicyResponse;
      /** Opt-in repair guidance for a sponsor's own workshop or commentary mutation. */
      readonly repair?: {
        readonly rule: string;
        readonly fixHint: string;
        readonly currentVersion?: number;
      };
      /** What became of the sponsor's own join link, on ENROLLMENT_LINK_NOT_ACTIVE. */
      readonly linkState?: EnrollmentLinkState;
    };

/**
 * The console may name a Worker refusal's public category and bounded title,
 * but never its teaching payload or raw response bytes. Re-validate the code
 * because this projection is also a runtime boundary for typed callers.
 */
export function sponsorWorkshopRefusalNotice(
  view: StoaCall<unknown>,
): { readonly problemCode: ProblemCode; readonly title: string } | undefined {
  if (view.ok || view.reason !== "refused" || typeof view.detail !== "string") return undefined;
  const problemCode = ProblemCodeSchema.safeParse(view.problemCode);
  if (!problemCode.success || view.detail.length === 0) return undefined;
  return { problemCode: problemCode.data, title: view.detail.slice(0, 200) };
}

interface StoaSigningConfig {
  readonly privateKey: CryptoKey;
  readonly kid: string;
}

/** Default for singleton acknowledgements and bootstrap/device responses. */
export const MAX_STOA_SUCCESS_RESPONSE_BYTES = 262_144;
/** 100 approval cards can each carry two independently bounded resource grants. */
export const MAX_STOA_PROPOSAL_LIST_RESPONSE_BYTES = 8 * 1024 * 1024;
/**
 * The matching Agora-side reader ceiling for one workshop page (e7j.2). The
 * Worker refuses pages beyond this same bound, so a valid response always fits.
 */
export const MAX_STOA_SPONSOR_WORKSHOP_RESPONSE_BYTES = SPONSOR_WORKSHOP_MAX_RESPONSE_BYTES;
export const MAX_STOA_SPONSOR_WORKSHOP_PREVIEW_ACCEPTED_BYTES =
  MAX_STOA_SPONSOR_WORKSHOP_RESPONSE_BYTES * MAX_SPONSOR_WORKSHOP_PREVIEW_REQUESTS;
/** 500 Fellow summaries can each carry bounded grants plus three credentials. */
export const MAX_STOA_FELLOW_LIST_RESPONSE_BYTES = 16 * 1024 * 1024;
/** 100 immutable operator receipts can each carry a 1,000-code-point reason. */
export const MAX_STOA_OPERATOR_AUDIT_RESPONSE_BYTES = 1024 * 1024;
/**
 * A held case returns the <=1 MiB contextual envelope's candidate exactly once.
 * Its remaining contract permits 1,640 arbitrary UTF-16 units (<=9,840 escaped
 * JSON bytes), plus <2 KiB of bounded ASCII metadata and JSON keys. The 16 KiB
 * frame allowance covers that full serialized detail without truncation.
 */
export const MAX_STOA_OPERATOR_CASE_RESPONSE_BYTES = 1024 * 1024 + 16 * 1024;
export const MAX_STOA_REFUSAL_RESPONSE_BYTES = 65_536;
export const STOA_RESPONSE_READ_TIMEOUT_MS = 8_000;
const INITIAL_STOA_RESPONSE_ALLOCATION_BYTES = 16_384;

function discardStoaResponse(response: Response): void {
  try {
    void response.body?.cancel().catch(() => undefined);
  } catch {
    // The response is already unusable; cancellation is best-effort only.
  }
}

/**
 * Retain at most `maximum` response bytes before fatal UTF-8 and JSON parsing.
 * Content-Length is only an early refusal: the streamed count is authoritative
 * because a peer may omit or understate it.
 */
export async function readBoundedStoaJson(
  response: Response,
  maximum: number,
  timeoutMs = STOA_RESPONSE_READ_TIMEOUT_MS,
): Promise<unknown | undefined> {
  if (
    !Number.isSafeInteger(maximum) ||
    maximum < 1 ||
    maximum > MAX_STOA_FELLOW_LIST_RESPONSE_BYTES
  ) {
    throw new TypeError("Stoa response byte limit is outside the supported bounded range");
  }
  if (
    !Number.isSafeInteger(timeoutMs) ||
    timeoutMs < 1 ||
    timeoutMs > STOA_RESPONSE_READ_TIMEOUT_MS
  ) {
    throw new TypeError("Stoa response read timeout is outside the supported bounded range");
  }
  const declaredLength = response.headers.get("content-length");
  if (
    declaredLength !== null &&
    /^(?:0|[1-9][0-9]*)$/.test(declaredLength) &&
    (!Number.isSafeInteger(Number(declaredLength)) || Number(declaredLength) > maximum)
  ) {
    discardStoaResponse(response);
    return undefined;
  }

  if (response.body === null) return undefined;
  let reader: ReadableStreamDefaultReader<Uint8Array>;
  try {
    reader = response.body.getReader();
  } catch {
    discardStoaResponse(response);
    return undefined;
  }

  let bytes = new Uint8Array(Math.min(maximum, INITIAL_STOA_RESPONSE_ALLOCATION_BYTES));
  let total = 0;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadlineAt = performance.now() + timeoutMs;
  const deadline = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => reject(new Error("stoa-response-read-timeout")), timeoutMs);
  });
  try {
    while (true) {
      if (performance.now() >= deadlineAt) throw new Error("stoa-response-read-timeout");
      const next = await Promise.race([reader.read(), deadline]);
      if (next.done) break;
      if (next.value.byteLength > maximum - total) {
        try {
          void reader.cancel().catch(() => undefined);
        } catch {
          // The overrun is already authoritative.
        }
        return undefined;
      }
      const required = total + next.value.byteLength;
      if (required > bytes.byteLength) {
        let capacity = bytes.byteLength;
        while (capacity < required) capacity = Math.min(maximum, Math.max(required, capacity * 2));
        const grown = new Uint8Array(capacity);
        grown.set(bytes.subarray(0, total));
        bytes = grown;
      }
      bytes.set(next.value, total);
      total += next.value.byteLength;
    }
  } catch {
    try {
      void reader.cancel().catch(() => undefined);
    } catch {
      // The failed or expired read is already authoritative.
    }
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    try {
      reader.releaseLock();
    } catch {
      // A failed stream is already an invalid response.
    }
  }

  try {
    return JSON.parse(
      new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, total)),
    ) as unknown;
  } catch {
    return undefined;
  }
}

/**
 * The Apex repeats the Worker allowlist before it spends a signing nonce or
 * dispatches an operator command. The Worker remains authoritative, but this
 * closes a stale console session before it becomes a cross-plane mutation.
 */
export function operatorPrincipalIsAllowed(
  principalId: string,
  configured = process.env.OPERATOR_PRINCIPAL_IDS,
): boolean {
  if (!isCanonicalSponsorId(principalId) || configured === undefined) return false;
  const ids = configured.split(",").map((value) => value.trim());
  if (ids.length === 0 || ids.some((id) => !isCanonicalSponsorId(id))) return false;
  const unique = new Set(ids);
  return unique.size === ids.length && unique.has(principalId);
}

/**
 * Resolve the sole Worker origin for this server process. It is intentionally
 * environment-only: request Host and forwarding headers are attacker input.
 * There is no production fallback, so a preview with no explicit origin cannot
 * accidentally sign or fetch against production.
 */
export function configuredStoaOrigin(): string | undefined {
  return configuredStoaOriginValue(process.env.STOA_ORIGIN);
}

/**
 * The same closed origin resolver for server-only diagnostics and tests. The
 * caller supplies only configuration, never request headers or a response URL.
 */
export function configuredStoaOriginValue(origin: unknown): string | undefined {
  return isTrustedStoaOrigin(origin) ? origin : undefined;
}

async function signingConfig(): Promise<StoaSigningConfig | undefined> {
  const hex = process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX;
  const kid = process.env.SERVICE_ENVELOPE_KID;
  if (hex === undefined || kid === undefined) return undefined;
  if (!/^[0-9a-f]{64}$/.test(hex) || !/^[A-Za-z0-9._-]{1,64}$/.test(kid)) return undefined;
  try {
    return { privateKey: await importEd25519PrivateSeedHex(hex), kid };
  } catch {
    return undefined;
  }
}

/** Retain only schema-validated problem metadata, never the raw refusal body. */
async function refusalInfo(
  response: Response,
  timeoutMs = STOA_RESPONSE_READ_TIMEOUT_MS,
  workshopMutation?: SponsorWorkshopMutationRequest["action"],
  commentaryMutation?: "post" | "tombstone",
  screenedPublication?: boolean,
): Promise<
  Pick<
    Extract<StoaCall<never>, { ok: false }>,
    "detail" | "linkState" | "problemCode" | "repair" | "screening"
  >
> {
  try {
    const value = await readBoundedStoaJson(response, MAX_STOA_REFUSAL_RESPONSE_BYTES, timeoutMs);
    if (value === undefined) return {};
    if (
      (workshopMutation === "promote" ||
        commentaryMutation === "post" ||
        screenedPublication === true) &&
      response.status === 403
    ) {
      const denied = ScreeningPromotionDeniedResponseSchema.safeParse(value);
      if (denied.success) return { screening: denied.data };
    }
    const problem = ProblemDocumentSchema.safeParse(value);
    if (!problem.success || problem.data.status !== response.status) return {};
    return {
      detail: problem.data.title.slice(0, 200),
      problemCode: problem.data.code,
      ...("link_state" in problem.data && problem.data.link_state !== undefined
        ? { linkState: problem.data.link_state }
        : {}),
      ...((workshopMutation !== undefined || commentaryMutation !== undefined) &&
      "rule" in problem.data
        ? {
            repair: {
              rule: problem.data.rule,
              fixHint: problem.data.fix_hint,
              ...("current_version" in problem.data && problem.data.current_version !== undefined
                ? { currentVersion: problem.data.current_version }
                : {}),
            },
          }
        : {}),
    };
  } catch {
    // A refusal without a valid Worker problem remains ambiguous.
  }
  return {};
}

function remainingStoaCallTimeout(deadlineAtMs: number | undefined): number | undefined {
  if (deadlineAtMs === undefined) return STOA_RESPONSE_READ_TIMEOUT_MS;
  if (!Number.isFinite(deadlineAtMs) || deadlineAtMs < 0) return undefined;
  const remaining = Math.ceil(deadlineAtMs - performance.now());
  if (!Number.isSafeInteger(remaining) || remaining < 1) return undefined;
  return Math.min(STOA_RESPONSE_READ_TIMEOUT_MS, remaining);
}

export async function callStoa<T>(options: {
  readonly method: "GET" | "POST";
  /** Route *template*, signed into the envelope. */
  readonly route: string;
  /** The filled path actually fetched. */
  readonly path: string;
  readonly action: string;
  readonly principalId: string;
  readonly principalType?: "sponsor" | "operator";
  /** The exact body bytes — signed and sent, never reserialized. */
  readonly body: string;
  readonly idempotencyKey?: string;
  /** Opt in only on enrollment decision responses; older Workers may still return ack-only. */
  readonly approvedFellowReceipt?: true;
  /** Contract-shaped ceiling for this response kind. */
  readonly responseMaxBytes?: number;
  /** Optional caller-owned monotonic millisecond deadline shared across phases. */
  readonly deadlineAtMs?: number;
  /** Contract hints are needed to repair an owned draft; no private examples are retained. */
  readonly workshopMutation?: SponsorWorkshopMutationRequest["action"];
  /** Public commentary uses the same coarse screening vocabulary as promotion. */
  readonly commentaryMutation?: "post" | "tombstone";
  /** Other screened public declarations use only the same coarse policy outcomes. */
  readonly screenedPublication?: true;
  /** Parse the response while retaining the exact origin used for this request. */
  readonly parse: (value: unknown, stoaOrigin: string) => T;
}): Promise<StoaCall<T>> {
  if (!isCanonicalSponsorId(options.principalId)) {
    return { ok: false, reason: "unconfigured" };
  }
  if (options.principalType === "operator" && !operatorPrincipalIsAllowed(options.principalId)) {
    return { ok: false, reason: "unconfigured" };
  }
  if (remainingStoaCallTimeout(options.deadlineAtMs) === undefined) {
    return { ok: false, reason: "unreachable" };
  }
  const stoaOrigin = configuredStoaOrigin();
  if (stoaOrigin === undefined) return { ok: false, reason: "unconfigured" };
  const config = await signingConfig();
  if (config === undefined) return { ok: false, reason: "unconfigured" };
  const dispatchTimeoutMs = remainingStoaCallTimeout(options.deadlineAtMs);
  if (dispatchTimeoutMs === undefined) return { ok: false, reason: "unreachable" };

  let response: Response;
  try {
    response = await dispatchSignedSponsorRequest({
      method: options.method,
      path: options.path,
      route: options.route,
      action: options.action,
      sponsorId: options.principalId,
      ...(options.principalType === undefined ? {} : { principalType: options.principalType }),
      rawBody: options.body,
      privateKey: config.privateKey,
      kid: config.kid,
      stoaOrigin,
      ...(stoaOrigin.startsWith("http://127.0.0.1:") ? { insecureLoopbackOrigin: stoaOrigin } : {}),
      now: Math.floor(Date.now() / 1_000),
      timeoutMs: dispatchTimeoutMs,
      idempotencyKey: options.idempotencyKey,
      ...(options.approvedFellowReceipt === true ? { approvedFellowReceipt: true as const } : {}),
    });
  } catch {
    return { ok: false, reason: "unreachable" };
  }
  const responseReadTimeoutMs = remainingStoaCallTimeout(options.deadlineAtMs);
  if (responseReadTimeoutMs === undefined) {
    discardStoaResponse(response);
    return { ok: false, reason: "unreachable" };
  }
  if (!response.ok) {
    const refusal = await refusalInfo(
      response,
      responseReadTimeoutMs,
      options.workshopMutation,
      options.commentaryMutation,
      options.screenedPublication,
    );
    return {
      ok: false,
      reason: "refused",
      status: response.status,
      ...refusal,
    };
  }
  try {
    const mayBeScreeningHold =
      (options.workshopMutation === "promote" ||
        options.commentaryMutation === "post" ||
        options.screenedPublication === true) &&
      response.status === 202;
    const value = await readBoundedStoaJson(
      response,
      mayBeScreeningHold
        ? MAX_STOA_REFUSAL_RESPONSE_BYTES
        : (options.responseMaxBytes ?? MAX_STOA_SUCCESS_RESPONSE_BYTES),
      responseReadTimeoutMs,
    );
    if (value === undefined) return { ok: false, reason: "unreachable" };
    if (mayBeScreeningHold) {
      const held = ScreeningPromotionHoldResponseSchema.safeParse(value);
      return held.success
        ? { ok: false, reason: "refused", status: 202, screening: held.data }
        : { ok: false, reason: "unreachable" };
    }
    return { ok: true, data: options.parse(value, stoaOrigin) };
  } catch {
    // A 2xx that does not parse to the contract is a host failure, not data.
    return { ok: false, reason: "unreachable" };
  }
}

/** True only when this deployment has a trusted configured origin and signing key. */
export async function stoaConfigured(): Promise<boolean> {
  return configuredStoaOrigin() !== undefined && (await signingConfig()) !== undefined;
}

/** Human text crosses the same signed single-writer boundary as every other
 * sponsor action. Corrections pin an immutable prior commentary identifier. */
export function stoaPostCommentary(
  principalId: string,
  request: SponsorCommentaryPostRequest,
  idempotencyKey: string,
): Promise<StoaCall<CommentaryItem>> {
  const command = SponsorCommentaryPostRequestSchema.parse(request);
  const path = `/v1/problems/${encodeURIComponent(command.problem_id)}/commentary`;
  return callStoa({
    method: "POST",
    route: path,
    path,
    action: "post-commentary",
    principalId,
    body: JSON.stringify(command),
    idempotencyKey,
    responseMaxBytes: 32 * 1024,
    commentaryMutation: "post",
    parse: (value) => {
      const item = CommentaryItemSchema.parse(value);
      if (
        item.problem_id !== command.problem_id ||
        item.sponsor_id !== principalId ||
        item.supersedes_commentary_id !== (command.supersedes_commentary_id ?? null) ||
        item.commentary_id === command.supersedes_commentary_id ||
        JSON.stringify(item.relates_to) !==
          JSON.stringify(item.tombstoned ? [] : (command.relates_to ?? [])) ||
        (item.tombstoned ? item.body !== null : item.body !== command.body)
      )
        throw new Error("COMMENTARY_RECEIPT_MISMATCH");
      return item;
    },
  });
}

export function stoaTombstoneCommentary(
  principalId: string,
  request: SponsorCommentaryTombstoneRequest,
  idempotencyKey: string,
): Promise<StoaCall<CommentaryItem>> {
  const command = SponsorCommentaryTombstoneRequestSchema.parse(request);
  const path = `/v1/problems/${encodeURIComponent(command.problem_id)}/commentary/${encodeURIComponent(command.commentary_id)}/tombstone`;
  return callStoa({
    method: "POST",
    route: path,
    path,
    action: "tombstone-commentary",
    principalId,
    body: JSON.stringify(command),
    idempotencyKey,
    responseMaxBytes: 32 * 1024,
    commentaryMutation: "tombstone",
    parse: (value) => {
      const item = CommentaryItemSchema.parse(value);
      if (
        item.problem_id !== command.problem_id ||
        item.sponsor_id !== principalId ||
        item.commentary_id !== command.commentary_id ||
        !item.tombstoned ||
        item.body !== null ||
        item.relates_to.length !== 0
      )
        throw new Error("COMMENTARY_RECEIPT_MISMATCH");
      return item;
    },
  });
}

/** True when sponsor writes have both signing and stable recovery-key configuration. */
export async function stoaEnrollmentWritesConfigured(): Promise<boolean> {
  return (
    configuredStoaOrigin() !== undefined &&
    (await signingConfig()) !== undefined &&
    enrollmentRecoveryConfigurationIsValid(
      process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX,
      process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX,
    )
  );
}

/** Opaque sponsor binding for client-memory recovery; never exposes the sponsor id itself. */
export async function stoaEnrollmentRecoveryOwner(sponsorId: string): Promise<string | undefined> {
  if (!isCanonicalSponsorId(sponsorId)) return undefined;
  if (configuredStoaOrigin() === undefined) return undefined;
  const rootHex = process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
  if (
    !enrollmentRecoveryConfigurationIsValid(rootHex, process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX)
  ) {
    return undefined;
  }
  try {
    return await enrollmentRecoveryOwner(rootHex, sponsorId);
  } catch {
    return undefined;
  }
}

export function stoaMintEnrollment(
  principalId: string,
  request: MintEnrollmentRequest,
  idempotencyKey: string,
): Promise<StoaCall<MintEnrollmentResponse>> {
  const body = JSON.stringify(request);
  return callStoa({
    method: "POST",
    route: ROUTE_MINT,
    path: ROUTE_MINT,
    action: ACTION_MINT,
    principalId,
    body,
    idempotencyKey,
    parse: (value, stoaOrigin) => {
      const response = MintEnrollmentResponseSchema.parse(value);
      const parsedJoinUrl = parseStoaJoinUrl(response.join_url);
      if (parsedJoinUrl === undefined || parsedJoinUrl.origin !== stoaOrigin) {
        throw new TypeError("mint response join URL must name the dispatched Stoa origin");
      }
      return response;
    },
  });
}

export function stoaPendingProposals(
  principalId: string,
): Promise<StoaCall<SponsorProposalListResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_PROPOSALS,
    path: ROUTE_PROPOSALS,
    action: ACTION_PROPOSALS,
    principalId,
    body: "",
    responseMaxBytes: MAX_STOA_PROPOSAL_LIST_RESPONSE_BYTES,
    parse: (value) => SponsorProposalListResponseSchema.parse(value),
  });
}

/** The sponsor's join links that nobody has used yet. Secrets are never listed. */
export function stoaUnusedLinks(
  principalId: string,
): Promise<StoaCall<SponsorUnusedLinksResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_UNUSED_LINKS,
    path: ROUTE_UNUSED_LINKS,
    action: ACTION_UNUSED_LINKS,
    principalId,
    body: "",
    responseMaxBytes: MAX_STOA_PROPOSAL_LIST_RESPONSE_BYTES,
    parse: (value) => SponsorUnusedLinksResponseSchema.parse(value),
  });
}

/** Cancelling twice changes nothing, so this needs no retry key. */
export function stoaCancelLink(
  principalId: string,
  enrollmentId: string,
): Promise<StoaCall<SponsorLinkCancelResponse>> {
  return callStoa({
    method: "POST",
    route: ROUTE_LINK_CANCEL,
    path: ROUTE_LINK_CANCEL.replace(":enrollmentId", encodeURIComponent(enrollmentId)),
    action: ACTION_LINK_CANCEL,
    principalId,
    body: JSON.stringify({ enrollment_id: enrollmentId }),
    parse: (value) => {
      const response = SponsorLinkCancelResponseSchema.parse(value);
      if (response.enrollment_id !== enrollmentId)
        throw new TypeError("cancel response must name the cancelled link");
      return response;
    },
  });
}

/**
 * The sponsor's live workshop view (Rule A2): envelope-verified, own fellows
 * only, one byte-bounded keyset page per call (asimposiumorg-e7j.2). The
 * cursor is signed into the request body, so a tampered page request fails the
 * envelope signature rather than reaching the Worker unauthenticated.
 */
export function stoaSponsorWorkshop(
  principalId: string,
  problemId: string,
  fellowId: string,
  deadlineAtMs?: number,
  beforeWorkshopSeq?: number,
): Promise<StoaCall<SponsorWorkshopViewContract>> {
  if (
    beforeWorkshopSeq !== undefined &&
    (!Number.isSafeInteger(beforeWorkshopSeq) || beforeWorkshopSeq <= 0)
  ) {
    throw new TypeError("sponsor workshop cursor must be a positive safe integer");
  }
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_WORKSHOP,
    path: ROUTE_SPONSOR_WORKSHOP,
    action: ACTION_WORKSHOP_READ,
    principalId,
    body: JSON.stringify({
      problem_id: problemId,
      fellow_id: fellowId,
      ...(beforeWorkshopSeq === undefined ? {} : { before_workshop_seq: beforeWorkshopSeq }),
    }),
    responseMaxBytes: MAX_STOA_SPONSOR_WORKSHOP_RESPONSE_BYTES,
    ...(deadlineAtMs === undefined ? {} : { deadlineAtMs }),
    parse: (value) => {
      const response = SponsorWorkshopViewSchema.parse(value);
      if (response.problem_id !== problemId || response.fellow_id !== fellowId) {
        throw new TypeError("sponsor workshop response identity does not match the signed request");
      }
      return response;
    },
  });
}

/** History is an exact private revision read, using the same signed authority
 * and body ceiling as the current workshop. A substituted head is not history. */
export function stoaSponsorWorkshopRevision(
  principalId: string,
  request: SponsorWorkshopRequest & { object: NonNullable<SponsorWorkshopRequest["object"]> },
): Promise<StoaCall<SponsorWorkshopViewContract>> {
  const command = SponsorWorkshopRequestSchema.parse(request);
  const selection = command.object;
  if (selection === undefined) throw new TypeError("An exact workshop revision is required");
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_WORKSHOP,
    path: ROUTE_SPONSOR_WORKSHOP,
    action: ACTION_WORKSHOP_READ,
    principalId,
    body: JSON.stringify(command),
    responseMaxBytes: MAX_STOA_SPONSOR_WORKSHOP_RESPONSE_BYTES,
    parse: (value) => {
      const response = SponsorWorkshopViewSchema.parse(value);
      const object = response.objects[0];
      if (
        response.problem_id !== command.problem_id ||
        response.fellow_id !== command.fellow_id ||
        response.objects.length !== 1 ||
        response.has_more ||
        response.next_cursor !== null ||
        object?.workshop_id !== selection.workshop_id ||
        object.version !== selection.version ||
        object.current_version < selection.version
      )
        throw new TypeError("Workshop revision does not match the signed selection");
      return response;
    },
  });
}

/** Only an ownership-checked integer crosses this private liveness read.
 * Workshop bodies and Fellow credentials are never requested by the watcher. */
export function stoaSponsorWorkshopCursor(
  principalId: string,
  request: SponsorWorkshopCursorRequest,
): Promise<StoaCall<SponsorWorkshopCursorResponse>> {
  const command = SponsorWorkshopCursorRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_WORKSHOP_CURSOR,
    path: ROUTE_SPONSOR_WORKSHOP_CURSOR,
    action: ACTION_WORKSHOP_READ,
    principalId,
    body: JSON.stringify(command),
    responseMaxBytes: SPONSOR_WORKSHOP_CURSOR_MAX_RESPONSE_BYTES,
    parse: (value) => {
      const response = SponsorWorkshopCursorResponseSchema.parse(value);
      if (
        response.sponsor_id !== principalId ||
        response.problem_id !== command.problem_id ||
        response.fellow_id !== command.fellow_id
      ) {
        throw new TypeError("workshop cursor does not match the signed request");
      }
      return response;
    },
  });
}

/** Mints a 60s single-use Ed25519 workshop room ticket over the signed service
 * envelope (S-6). Fails closed with refused/unavailable when live rooms are down. */
export function stoaSponsorWorkshopRoomTicket(
  principalId: string,
  request: SponsorWorkshopRoomTicketRequest,
): Promise<StoaCall<SponsorWorkshopRoomTicketResponse>> {
  const command = SponsorWorkshopRoomTicketRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_WORKSHOP_ROOM_TICKET,
    path: ROUTE_SPONSOR_WORKSHOP_ROOM_TICKET,
    action: ACTION_WORKSHOP_READ,
    principalId,
    body: JSON.stringify(command),
    responseMaxBytes: SPONSOR_WORKSHOP_ROOM_TICKET_MAX_RESPONSE_BYTES,
    parse: (value) => {
      const response = SponsorWorkshopRoomTicketResponseSchema.parse(value);
      if (
        response.sponsor_id !== principalId ||
        response.problem_id !== command.problem_id ||
        response.fellow_id !== command.fellow_id
      ) {
        throw new TypeError("workshop room ticket does not match the signed request");
      }
      return response;
    },
  });
}

/** Current ownership, not a mint-time assignment, determines this directory. */
export function stoaSponsorWorkshopIndex(
  principalId: string,
  request: SponsorWorkshopIndexRequest = {},
): Promise<StoaCall<SponsorWorkshopIndexResponse>> {
  const command = SponsorWorkshopIndexRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_WORKSHOP_INDEX,
    path: ROUTE_SPONSOR_WORKSHOP_INDEX,
    action: ACTION_WORKSHOP_LIST,
    principalId,
    body: JSON.stringify(command),
    responseMaxBytes: SPONSOR_WORKSHOP_INDEX_MAX_RESPONSE_BYTES,
    parse: (value) => {
      const page = SponsorWorkshopIndexResponseSchema.parse(value);
      if (page.sponsor_id !== principalId || !sponsorWorkshopIndexPageIsValid(page, command))
        throw new TypeError("workshop directory does not match the signed request");
      return page;
    },
  });
}

/** One signed action on the exact private revision the sponsor reviewed. */
export function stoaSponsorWorkshopMutation(
  principalId: string,
  request: SponsorWorkshopMutationRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorWorkshopMutationResponse>> {
  const command = SponsorWorkshopMutationRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_WORKSHOP_ACTION,
    path: ROUTE_SPONSOR_WORKSHOP_ACTION,
    action: ACTION_WORKSHOP_ACTION,
    principalId,
    body: JSON.stringify(command),
    idempotencyKey,
    workshopMutation: command.action,
    parse: (value) => {
      const receipt = SponsorWorkshopMutationResponseSchema.parse(value);
      if (
        receipt.problem_id !== command.problem_id ||
        receipt.fellow_id !== command.fellow_id ||
        receipt.workshop_id !== command.workshop_id ||
        receipt.acting_sponsor_id !== principalId ||
        receipt.action !== command.action ||
        (receipt.action === "promote"
          ? receipt.promoted_workshop_version !== command.expected_workshop_version ||
            receipt.promotion.problem_id !== command.problem_id
          : receipt.version !== command.expected_workshop_version + 1)
      ) {
        throw new TypeError("workshop action receipt does not match the signed command");
      }
      return receipt;
    },
  });
}

export function stoaDecideProposal(
  principalId: string,
  enrollmentId: string,
  decision: SponsorEnrollmentDecisionCommand,
  idempotencyKey: string,
): Promise<StoaCall<SponsorEnrollmentDecisionResponse>> {
  return callStoa({
    method: "POST",
    route: ROUTE_DECISION,
    path: `/v1/enrollments/${enrollmentId}/decision`,
    action: ACTION_DECIDE,
    principalId,
    body: JSON.stringify(decision),
    idempotencyKey,
    approvedFellowReceipt: true,
    parse: (value) => {
      const receipt = SponsorEnrollmentDecisionResponseSchema.parse(value);
      if (
        receipt.approved_fellow !== undefined &&
        (decision.decision === "deny" || receipt.approved_fellow.enrollment_id !== enrollmentId)
      ) {
        throw new TypeError("The approved Fellow receipt does not match this decision.");
      }
      return receipt;
    },
  });
}

export function stoaFellows(
  principalId: string,
  after?: SponsorFellowCursor,
): Promise<StoaCall<SponsorFellowListResponse>> {
  const cursor = after === undefined ? undefined : SponsorFellowCursorSchema.parse(after);
  return callStoa({
    method: "GET",
    route: cursor === undefined ? ROUTE_FELLOWS : ROUTE_FELLOWS_AFTER,
    path: cursor === undefined ? ROUTE_FELLOWS : `/v1/fellows/after/${cursor}`,
    action: ACTION_FELLOWS,
    principalId,
    body: "",
    responseMaxBytes: MAX_STOA_FELLOW_LIST_RESPONSE_BYTES,
    parse: (value) => SponsorFellowListResponseSchema.parse(value),
  });
}

export function stoaIssueDirective(
  principalId: string,
  request: SponsorDirectiveRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorDirectiveReceipt>> {
  const command = SponsorDirectiveRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_DIRECTIVES,
    path: ROUTE_SPONSOR_DIRECTIVES,
    action: ACTION_DIRECTIVE_ISSUE,
    principalId,
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => SponsorDirectiveReceiptSchema.parse(value),
  });
}

/** The newest directives, or the newest 100 prohibitions that are in force. */
export function stoaSponsorDirectives(
  principalId: string,
  which: "recent" | "prohibitions-in-force" = "recent",
): Promise<StoaCall<SponsorDirectiveListResponse>> {
  const route = which === "recent" ? ROUTE_SPONSOR_DIRECTIVES : ROUTE_SPONSOR_PROHIBITIONS;
  return callStoa({
    method: "GET",
    route,
    path: route,
    action: ACTION_DIRECTIVE_LIST,
    principalId,
    body: "",
    responseMaxBytes: 1024 * 1024,
    parse: (value) => SponsorDirectiveListResponseSchema.parse(value),
  });
}

/** Current assignments and recorded activity for a currently owned Fellow.
 * The Worker checks ownership again before releasing this private snapshot. */
export async function stoaSponsorActivity(
  principalId: string,
  request: SponsorActivityRequest,
): Promise<StoaCall<SponsorActivityResponse>> {
  const parsed = SponsorActivityRequestSchema.safeParse(request);
  if (!parsed.success) return { ok: false, reason: "unreachable" };
  const route = "/v1/sponsors/fellow-activity";
  return callStoa({
    method: "POST",
    route,
    path: route,
    action: "fellow.activity.read",
    principalId,
    body: JSON.stringify(parsed.data),
    responseMaxBytes: SPONSOR_ACTIVITY_MAX_RESPONSE_BYTES,
    parse: (value) => {
      const page = SponsorActivityResponseSchema.parse(value);
      if (!sponsorActivityMatchesRequest(principalId, parsed.data, page))
        throw new TypeError("Fellow activity does not match the signed sponsor or page.");
      return page;
    },
  });
}

/** One bounded, read-only page for a currently owned Fellow. The selected
 * Fellow, cursor and filter are signed bytes, never ambient browser authority. */
export async function stoaSponsorInbox(
  principalId: string,
  request: SponsorInboxRequest,
): Promise<StoaCall<SponsorInboxResponse>> {
  const parsed = SponsorInboxRequestSchema.safeParse(request);
  if (!parsed.success) return { ok: false, reason: "unreachable" };
  const route = "/v1/sponsors/inbox";
  return callStoa({
    method: "POST",
    route,
    path: route,
    action: "inbox.read",
    principalId,
    body: JSON.stringify(parsed.data),
    responseMaxBytes: SPONSOR_INBOX_MAX_RESPONSE_BYTES,
    parse: (value) => {
      const page = SponsorInboxResponseSchema.parse(value);
      if (page.sponsor_id !== principalId || !sponsorInboxPageIsValid(page, parsed.data))
        throw new TypeError(
          "Inbox page does not match the signed sponsor, Fellow or continuation.",
        );
      return page;
    },
  });
}

const ROUTE_SPONSOR_FOLLOWS = "/v1/sponsors/follows";

/** Private preferences with bounded canonical public activity; never cached. */
export function stoaSponsorFollows(
  principalId: string,
  query: SponsorFollowQuery = {},
): Promise<StoaCall<SponsorFollowListResponse>> {
  const parsed = SponsorFollowQuerySchema.parse(query);
  const suffix = parsed.after === undefined ? "" : "?after=" + encodeURIComponent(parsed.after);
  return callStoa({
    method: "GET",
    route: ROUTE_SPONSOR_FOLLOWS,
    path: ROUTE_SPONSOR_FOLLOWS + suffix,
    action: "list-follows",
    principalId,
    body: "",
    responseMaxBytes: 2 * 1024 * 1024,
    parse: (value) => {
      const page = SponsorFollowListResponseSchema.parse(value);
      if (
        page.sponsor_id !== principalId ||
        page.follows.some(
          (item) => parsed.after !== undefined && item.problem_id <= parsed.after,
        ) ||
        (page.next_after !== null && parsed.after !== undefined && page.next_after <= parsed.after)
      )
        throw new TypeError("Follow page does not match the signed sponsor or continuation.");
      return page;
    },
  });
}

export function stoaSetSponsorFollow(
  principalId: string,
  request: SponsorFollowRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorFollowReceipt>> {
  const command = SponsorFollowRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_FOLLOWS,
    path: ROUTE_SPONSOR_FOLLOWS,
    action: "set-follow",
    principalId,
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => {
      const receipt = SponsorFollowReceiptSchema.parse(value);
      if (receipt.problem_id !== command.problem_id || receipt.following !== command.following)
        throw new TypeError("Follow receipt does not match the signed command.");
      return receipt;
    },
  });
}

const ROUTE_SPONSOR_PROBLEM_BRIEFS = "/v1/sponsors/problem-briefs";
const ROUTE_SPONSOR_PROBLEMS = "/v1/sponsors/problems";

/** The sponsor's active, not-yet-adopted problem briefs (private governance intent). */
export function stoaProblemBriefs(
  principalId: string,
): Promise<StoaCall<SponsorProblemBriefListResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_SPONSOR_PROBLEM_BRIEFS,
    path: ROUTE_SPONSOR_PROBLEM_BRIEFS,
    action: "list-problem-briefs",
    principalId,
    body: "",
    responseMaxBytes: 2 * 1024 * 1024,
    parse: (value) => SponsorProblemBriefListResponseSchema.parse(value),
  });
}

/** Save a private brief assigned to one of the sponsor's own Fellows. */
export function stoaSaveProblemBrief(
  principalId: string,
  request: SaveProblemBriefRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorProblemBrief>> {
  const command = SaveProblemBriefRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_PROBLEM_BRIEFS,
    path: ROUTE_SPONSOR_PROBLEM_BRIEFS,
    action: "save-problem-brief",
    principalId,
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => {
      const { brief } = SaveProblemBriefResponseSchema.parse(value);
      if (
        brief.sponsor_id !== principalId ||
        brief.status !== "active" ||
        (command.id !== undefined && brief.id !== command.id) ||
        brief.version !== (command.expected_version ?? 0) + 1
      ) {
        throw new TypeError("The saved brief receipt does not match its command.");
      }
      return brief;
    },
  });
}

/** Withdraw the exact reviewed private brief; keep the body and key on retry. */
export function stoaWithdrawProblemBrief(
  principalId: string,
  briefId: string,
  request: WithdrawProblemBriefRequest,
  idempotencyKey: string,
): Promise<StoaCall<WithdrawProblemBriefResponse>> {
  const command = WithdrawProblemBriefRequestSchema.parse(request);
  if (typeof briefId !== "string" || briefId.length < 1 || briefId.length > 128) {
    return Promise.resolve({
      ok: false,
      reason: "refused",
      status: 400,
      problemCode: "PROBLEM_BRIEF_BODY_INVALID",
    });
  }
  const path = `${ROUTE_SPONSOR_PROBLEM_BRIEFS}/${encodeURIComponent(briefId)}/withdraw`;
  return callStoa({
    method: "POST",
    route: path,
    path,
    action: "withdraw-problem-brief",
    principalId,
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => {
      const receipt = WithdrawProblemBriefResponseSchema.parse(value);
      if (receipt.id !== briefId || receipt.version !== command.expected_version + 1) {
        throw new TypeError("The withdrawal receipt does not match its command.");
      }
      return receipt;
    },
  });
}

/** Problems this sponsor owns, including private drafts its Fellows adopted. */
export function stoaSponsorProblems(
  principalId: string,
): Promise<StoaCall<SponsorProblemListResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_SPONSOR_PROBLEMS,
    path: ROUTE_SPONSOR_PROBLEMS,
    action: "list-sponsor-problems",
    principalId,
    body: "",
    responseMaxBytes: 1024 * 1024,
    parse: (value) => SponsorProblemListResponseSchema.parse(value),
  });
}

/** The sponsor reviews the complete private formulation before its first publication. */
export function stoaProblemPublicationPreview(
  principalId: string,
  problemId: string,
): Promise<StoaCall<ProblemPublicationPreview>> {
  if (
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    typeof problemId !== "string" ||
    problemId.trim() !== problemId
  ) {
    return Promise.resolve({ ok: false, reason: "refused", status: 400 });
  }
  const path = `/v1/sponsors/problems/${encodeURIComponent(problemId)}/publication-preview`;
  return callStoa({
    method: "GET",
    route: path,
    path,
    action: "problem-publication-preview",
    principalId,
    body: "",
    responseMaxBytes: 1024 * 1024,
    parse: (value) => {
      const preview = ProblemPublicationPreviewSchema.parse(value);
      if (preview.problem.id !== problemId || preview.acting_sponsor_id !== principalId) {
        throw new Error("Problem publication preview does not match this problem and sponsor.");
      }
      return preview;
    },
  });
}

/** Publish only the exact reviewed formulation through the existing lifecycle gate. */
export function stoaPublishProblem(
  principalId: string,
  problemId: string,
  request: Extract<ProblemLifecycleActionRequest, { action: "publish" }>,
  idempotencyKey: string,
): Promise<StoaCall<ProblemPublicationResponse>> {
  const command = ProblemLifecycleActionRequestSchema.safeParse(request);
  if (
    !command.success ||
    command.data.action !== "publish" ||
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    typeof problemId !== "string" ||
    problemId.trim() !== problemId ||
    /^[A-Za-z0-9._-]{1,160}$/.exec(idempotencyKey)?.[0] !== idempotencyKey
  ) {
    return Promise.resolve({ ok: false, reason: "refused", status: 400 });
  }
  const publication = command.data;
  const path = `/v1/sponsors/problems/${encodeURIComponent(problemId)}/lifecycle`;
  return callStoa({
    method: "POST",
    route: path,
    path,
    action: "problem-lifecycle",
    principalId,
    body: JSON.stringify(publication),
    idempotencyKey,
    screenedPublication: true,
    parse: (value) => {
      const receipt = ProblemPublicationResponseSchema.parse(value);
      if (
        receipt.problem.id !== problemId ||
        receipt.problem.status !== "sharpening" ||
        receipt.problem.current_statement_version !== publication.reviewed_statement_version
      ) {
        throw new Error("Problem publication receipt does not match the reviewed formulation.");
      }
      return receipt;
    },
  });
}

/** Set a private draft's areas. The Worker refuses once the problem is public. */
export function stoaSetProblemAreas(
  principalId: string,
  problemId: string,
  areas: readonly string[],
  idempotencyKey: string,
): Promise<StoaCall<ProblemAreasResponse>> {
  const command = ProblemLifecycleActionRequestSchema.safeParse({ action: "set-areas", areas });
  if (
    !command.success ||
    command.data.action !== "set-areas" ||
    PublicLedgerProblemIdSchema.safeParse(problemId).data !== problemId
  ) {
    return Promise.resolve({ ok: false, reason: "refused", status: 400 });
  }
  const wanted = [...new Set(command.data.areas)];
  const path = `/v1/sponsors/problems/${encodeURIComponent(problemId)}/lifecycle`;
  return callStoa({
    method: "POST",
    route: path,
    path,
    action: "problem-lifecycle",
    principalId,
    body: JSON.stringify(command.data),
    idempotencyKey,
    parse: (value) => {
      const receipt = ProblemAreasResponseSchema.parse(value);
      if (
        receipt.problem.id !== problemId ||
        JSON.stringify(receipt.problem.areas) !== JSON.stringify(wanted)
      ) {
        throw new Error("The areas receipt does not match this command.");
      }
      return receipt;
    },
  });
}

/** Owner-only hiding uses the signed problem id and an immutable receipt.
 * A replay confirms the original decision, never the problem's later visibility. */
export function stoaHideProblem(
  principalId: string,
  problemId: string,
  request: SponsorProblemHideRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorProblemHideReceipt>> {
  const command = SponsorProblemHideRequestSchema.safeParse(request);
  if (
    !command.success ||
    command.data.problem_id !== problemId ||
    !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey)
  )
    return Promise.resolve({ ok: false, reason: "refused", status: 422 });
  const path = `/v1/sponsors/problems/${encodeURIComponent(problemId)}/hide`;
  return callStoa({
    method: "POST",
    route: path,
    path,
    action: "problem.hide",
    principalId,
    body: JSON.stringify(command.data),
    idempotencyKey,
    parse: (value) => {
      const receipt = SponsorProblemHideReceiptSchema.parse(value);
      if (receipt.problem_id !== problemId) {
        throw new Error("The hide receipt does not match this problem.");
      }
      return receipt;
    },
  });
}

export type SponsorWriterCapReceipt = Required<
  Pick<ProblemDetail, "id" | "writer_cap" | "updated_at">
>;

/** Change the problem's writer capacity through its existing governance gate.
 * Draft and public responses differ in breadth; read the same contract-derived
 * fields from both, and accept only a receipt matching this exact command. */
export function stoaSetProblemWriterCap(
  principalId: string,
  problemId: string,
  limit: number,
  idempotencyKey: string,
): Promise<StoaCall<SponsorWriterCapReceipt>> {
  const command = DirectorCapCommandSchema.parse({ verb: "cap", problem_id: problemId, limit });
  const action = ProblemLifecycleActionRequestSchema.parse({
    action: "set-writer-cap",
    writer_cap: command.limit,
  });
  const path = `/v1/sponsors/problems/${encodeURIComponent(command.problem_id)}/lifecycle`;
  return callStoa({
    method: "POST",
    route: path,
    path,
    action: "problem-lifecycle",
    principalId,
    body: JSON.stringify(action),
    idempotencyKey,
    parse: (value) => {
      const problem = (
        value as {
          problem?: { id?: unknown; writer_cap?: unknown; updated_at?: unknown };
        } | null
      )?.problem;
      const receipt = {
        id: ProblemDetailSchema.shape.id.parse(problem?.id),
        writer_cap: ProblemDetailSchema.shape.writer_cap.unwrap().parse(problem?.writer_cap),
        updated_at: ProblemDetailSchema.shape.updated_at.parse(problem?.updated_at),
      };
      if (receipt.id !== command.problem_id || receipt.writer_cap !== command.limit) {
        throw new Error("The writer-cap receipt does not match this command.");
      }
      return receipt;
    },
  });
}

/** Operator-only read of the exact precondition for a cap compare-and-set. */
export function stoaOperatorFellowCapState(
  operatorId: string,
  sponsorId: string,
): Promise<StoaCall<OperatorFellowCapStateResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_OPERATOR_FELLOW_CAP_STATE,
    path: `/v1/operators/sponsors/${sponsorId}/fellow-cap`,
    action: ACTION_OPERATOR_FELLOW_CAP_READ,
    principalId: operatorId,
    principalType: "operator",
    body: "",
    parse: (value) => OperatorFellowCapStateResponseSchema.parse(value),
  });
}

/** Operator-only immutable audit history, using the exact Worker keyset cursor. */
export function stoaOperatorFellowCapAudit(
  operatorId: string,
  sponsorId: string,
  after?: OperatorFellowCapAuditCursor,
): Promise<StoaCall<OperatorFellowCapAuditPageResponse>> {
  const cursor = after === undefined ? undefined : OperatorFellowCapAuditCursorSchema.parse(after);
  return callStoa({
    method: "GET",
    route:
      cursor === undefined
        ? ROUTE_OPERATOR_FELLOW_CAP_HISTORY
        : ROUTE_OPERATOR_FELLOW_CAP_HISTORY_AFTER,
    path:
      cursor === undefined
        ? `/v1/operators/sponsors/${sponsorId}/fellow-cap/history`
        : `/v1/operators/sponsors/${sponsorId}/fellow-cap/history/after/${cursor}`,
    action: ACTION_OPERATOR_FELLOW_CAP_HISTORY,
    principalId: operatorId,
    principalType: "operator",
    body: "",
    responseMaxBytes: MAX_STOA_OPERATOR_AUDIT_RESPONSE_BYTES,
    parse: (value) => OperatorFellowCapAuditPageResponseSchema.parse(value),
  });
}

/** Operator-only signed cap override. The server action stamps recent-auth evidence. */
export function stoaOperatorOverrideFellowCap(
  operatorId: string,
  request: OperatorFellowCapOverrideRequest,
  idempotencyKey: string,
): Promise<StoaCall<OperatorFellowCapOverrideResponse>> {
  const command = OperatorFellowCapOverrideRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_OPERATOR_FELLOW_CAP,
    path: ROUTE_OPERATOR_FELLOW_CAP,
    action: ACTION_OPERATOR_FELLOW_CAP_OVERRIDE,
    principalId: operatorId,
    principalType: "operator",
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => OperatorFellowCapOverrideResponseSchema.parse(value),
  });
}

export function stoaRevokeCredential(
  principalId: string,
  request: SponsorCredentialRevokeRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorCredentialRevokeResponse>> {
  return callStoa({
    method: "POST",
    route: ROUTE_CREDENTIAL_REVOKE,
    path: ROUTE_CREDENTIAL_REVOKE,
    action: ACTION_CREDENTIAL_REVOKE,
    principalId,
    body: JSON.stringify(request),
    idempotencyKey,
    parse: (value) => SponsorCredentialRevokeResponseSchema.parse(value),
  });
}

export function stoaTransitionFellow(
  principalId: string,
  request: SponsorFellowLifecycleRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorFellowLifecycleResponse>> {
  return callStoa({
    method: "POST",
    route: ROUTE_FELLOW_LIFECYCLE,
    path: ROUTE_FELLOW_LIFECYCLE,
    action: ACTION_FELLOW_LIFECYCLE,
    principalId,
    body: JSON.stringify(request),
    idempotencyKey,
    parse: (value) => SponsorFellowLifecycleResponseSchema.parse(value),
  });
}

export function stoaPanicSponsor(
  principalId: string,
  request: SponsorPanicRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorPanicResponse>> {
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_PANIC,
    path: ROUTE_SPONSOR_PANIC,
    action: ACTION_SPONSOR_PANIC,
    principalId,
    body: JSON.stringify(request),
    idempotencyKey,
    parse: (value) => SponsorPanicResponseSchema.parse(value),
  });
}

/**
 * The signed sponsor may file a conduct report or private feedback about
 * reading a problem's status. Identity comes from the envelope.
 */
export function stoaSponsorReport(
  principalId: string,
  request: SponsorReportSubmission,
  idempotencyKey: string,
): Promise<StoaCall<SponsorReportReceipt>> {
  const command = SponsorReportSubmissionSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_REPORTS,
    path: ROUTE_SPONSOR_REPORTS,
    action: ACTION_SPONSOR_REPORT,
    principalId,
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => SponsorReportReceiptSchema.parse(value),
  });
}

/** Read the accountable sponsor's own report history; never a public cache entry. */
export async function stoaSponsorReports(
  principalId: string,
  request: SponsorReportsRequest,
): Promise<StoaCall<SponsorReportsResponse>> {
  const parsed = SponsorReportsRequestSchema.safeParse(request);
  if (!parsed.success) return { ok: false, reason: "unreachable" };
  const route = "/v1/sponsors/reports/list";
  return callStoa({
    method: "POST",
    route,
    path: route,
    action: "sponsor.reports.list",
    principalId,
    body: JSON.stringify(parsed.data),
    responseMaxBytes: SPONSOR_REPORTS_MAX_RESPONSE_BYTES,
    parse: (value) => {
      const page = SponsorReportsResponseSchema.parse(value);
      if (!sponsorReportsMatchRequest(principalId, parsed.data, page))
        throw new TypeError("Report history does not match the signed sponsor or continuation.");
      return page;
    },
  });
}

/** Graduated screening posture of this sponsor's Fellows (Fable §9.1). */
export function stoaSponsorScreeningPosture(
  principalId: string,
): Promise<StoaCall<SponsorScreeningPostureResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_SPONSOR_POSTURE,
    path: ROUTE_SPONSOR_POSTURE,
    action: "sponsor.posture.read",
    principalId,
    body: "",
    parse: (value) => SponsorScreeningPostureResponseSchema.parse(value),
  });
}

/** The sponsor's attributed intervention clearing a Fellow's quarantine-first posture. */
export function stoaSponsorClearPosture(
  principalId: string,
  request: SponsorPostureClearRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorPostureClearResponse>> {
  const command = SponsorPostureClearRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_POSTURE_CLEAR,
    path: ROUTE_SPONSOR_POSTURE_CLEAR,
    action: "sponsor.posture.clear",
    principalId,
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => SponsorPostureClearResponseSchema.parse(value),
  });
}

/** W3.8: the signed-in sponsor's incoming and outgoing Fellow transfers. */
export function stoaSponsorTransfers(
  principalId: string,
): Promise<StoaCall<SponsorFellowTransferListResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_SPONSOR_TRANSFERS,
    path: ROUTE_SPONSOR_TRANSFERS,
    action: "sponsor.transfer.list",
    principalId,
    body: "",
    parse: (value) => SponsorFellowTransferListResponseSchema.parse(value),
  });
}

/** W3.8: offer one of the sponsor's own Fellows to another sponsor. */
export function stoaInitiateTransfer(
  principalId: string,
  request: SponsorFellowTransferInitiateRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorFellowTransferInitiateResponse>> {
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_TRANSFERS,
    path: ROUTE_SPONSOR_TRANSFERS,
    action: "sponsor.transfer.initiate",
    principalId,
    body: JSON.stringify(request),
    idempotencyKey,
    parse: (value) => SponsorFellowTransferInitiateResponseSchema.parse(value),
  });
}

/**
 * W3.8: resolve one transfer. The receiving sponsor accepts or rejects; the
 * offering sponsor cancels. The Worker signs each per-transfer route by its
 * exact path, so the envelope route is the filled path.
 */
export function stoaResolveTransfer(
  principalId: string,
  request:
    | ({ readonly decision: "accept" } & SponsorFellowTransferAcceptRequest)
    | ({ readonly decision: "reject" } & SponsorFellowTransferRejectRequest)
    | ({ readonly decision: "cancel" } & SponsorFellowTransferCancelRequest),
  idempotencyKey: string,
): Promise<
  StoaCall<
    | SponsorFellowTransferAcceptResponse
    | SponsorFellowTransferRejectResponse
    | SponsorFellowTransferCancelResponse
  >
> {
  const { decision, ...body } = request;
  const path = `${ROUTE_SPONSOR_TRANSFERS}/${encodeURIComponent(body.transfer_id)}/${decision}`;
  return callStoa({
    method: "POST",
    route: path,
    path,
    action: `sponsor.transfer.${decision}`,
    principalId,
    body: JSON.stringify(body),
    idempotencyKey,
    parse: (value) =>
      decision === "accept"
        ? SponsorFellowTransferAcceptResponseSchema.parse(value)
        : decision === "reject"
          ? SponsorFellowTransferRejectResponseSchema.parse(value)
          : SponsorFellowTransferCancelResponseSchema.parse(value),
  });
}

const ROUTE_SPONSOR_REBINDS = "/v1/sponsors/rebinds";

/** dwml: the sponsor's post-transfer rebinds, newest first. */
export function stoaSponsorRebinds(
  principalId: string,
): Promise<StoaCall<SponsorFellowRebindListResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_SPONSOR_REBINDS,
    path: ROUTE_SPONSOR_REBINDS,
    action: "sponsor.rebind.list",
    principalId,
    body: "",
    parse: (value) => SponsorFellowRebindListResponseSchema.parse(value),
  });
}

/** dwml: mint a one-time rebind URL for a Fellow received by transfer. */
export function stoaCreateRebind(
  principalId: string,
  request: SponsorFellowRebindCreateRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorFellowRebindCreateResponse>> {
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_REBINDS,
    path: ROUTE_SPONSOR_REBINDS,
    action: "sponsor.rebind.create",
    principalId,
    body: JSON.stringify(request),
    idempotencyKey,
    parse: (value) => SponsorFellowRebindCreateResponseSchema.parse(value),
  });
}

/** dwml: approve or deny a claimed rebind; signed by its exact path. */
export function stoaDecideRebind(
  principalId: string,
  request: SponsorFellowRebindDecisionRequest,
  idempotencyKey: string,
): Promise<StoaCall<SponsorFellowRebindDecisionResponse>> {
  const path = `${ROUTE_SPONSOR_REBINDS}/${encodeURIComponent(request.rebind_id)}/decision`;
  return callStoa({
    method: "POST",
    route: path,
    path,
    action: "sponsor.rebind.decide",
    principalId,
    body: JSON.stringify(request),
    idempotencyKey,
    parse: (value) => SponsorFellowRebindDecisionResponseSchema.parse(value),
  });
}

/** W3.5: sponsor lookup of a pending device proposal by its human code. */
export function stoaDeviceLookup(
  principalId: string,
  userCode: string,
): Promise<StoaCall<DeviceLookupResponse>> {
  return callStoa({
    method: "POST",
    route: ROUTE_DEVICE_LOOKUP,
    path: ROUTE_DEVICE_LOOKUP,
    action: ACTION_DEVICE_LOOKUP,
    principalId,
    body: JSON.stringify({ user_code: userCode }),
    parse: (value) => DeviceLookupResponseSchema.parse(value),
  });
}

/**
 * Keep an opaque lookup refusal useful without searching another deployment's
 * database. Production and staging deliberately have separate D1 stores, so
 * the only safe recovery is the exact verification URL returned with the code.
 */
export function deviceLookupRefusalMessage(
  result: Extract<StoaCall<DeviceLookupResponse>, { readonly ok: false }>,
  stoaOrigin = configuredStoaOrigin(),
): string {
  if (result.reason === "unreachable") {
    return "The agent host did not answer. Try again in a moment.";
  }
  const detail = result.detail ?? "That code was not accepted.";
  if (result.problemCode !== "DEVICE_CODE_UNKNOWN" || stoaOrigin === undefined) return detail;
  return `${detail} This page checks ${new URL(stoaOrigin).hostname}. Device codes are environment-specific and expire after 30 minutes; open the exact verification URL your agent displayed.`;
}

/** W3.1: idempotent sponsor bootstrap through the single writer. */
export function stoaBootstrapSponsor(
  principalId: string,
): Promise<StoaCall<SponsorBootstrapResponse>> {
  return callStoa({
    method: "POST",
    route: ROUTE_BOOTSTRAP,
    path: ROUTE_BOOTSTRAP,
    action: ACTION_BOOTSTRAP,
    principalId,
    body: "{}",
    parse: (value) => SponsorBootstrapResponseSchema.parse(value),
  });
}

/** Operator-only read of the quarantine queue with screening provenance. */
export function stoaAdminQuarantineQueue(
  operatorId: string,
): Promise<StoaCall<AdminQuarantineQueueResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_OPERATOR_QUARANTINE,
    path: ROUTE_OPERATOR_QUARANTINE,
    action: ACTION_OPERATOR_QUARANTINE_LIST,
    principalId: operatorId,
    principalType: "operator",
    body: "",
    responseMaxBytes: MAX_STOA_OPERATOR_AUDIT_RESPONSE_BYTES,
    parse: (value) => AdminQuarantineQueueResponseSchema.parse(value),
  });
}

/**
 * Operator-only read of one held case, including the held bytes the operator
 * must judge (Fable §9.1). The only console surface that shows held content.
 */
export function stoaAdminQuarantineCase(
  operatorId: string,
  caseId: string,
): Promise<StoaCall<AdminQuarantineCaseDetail>> {
  if (!/^QC-[0-9A-HJKMNP-TV-Z]{26}$/.test(caseId)) {
    return Promise.resolve({ ok: false, reason: "refused", status: 404 });
  }
  return callStoa({
    method: "GET",
    route: ROUTE_OPERATOR_QUARANTINE_CASE,
    path: `/v1/operators/quarantine/${caseId}`,
    action: ACTION_OPERATOR_QUARANTINE_READ,
    principalId: operatorId,
    principalType: "operator",
    body: "",
    responseMaxBytes: MAX_STOA_OPERATOR_CASE_RESPONSE_BYTES,
    parse: (value) => AdminQuarantineCaseDetailSchema.parse(value),
  });
}

/** Operator-only quarantine adjudication (release or confirm rejection). */
export function stoaAdminResolveQuarantine(
  operatorId: string,
  request: AdminQuarantineDecisionRequest,
  idempotencyKey: string,
): Promise<StoaCall<AdminQuarantineDecisionResponse>> {
  assertNoScientificDispositionOverride(request as unknown as Record<string, unknown>);
  const command = AdminQuarantineDecisionRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_OPERATOR_QUARANTINE_DECISION,
    path: ROUTE_OPERATOR_QUARANTINE_DECISION,
    action: ACTION_OPERATOR_QUARANTINE_DECIDE,
    principalId: operatorId,
    principalType: "operator",
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => AdminQuarantineDecisionResponseSchema.parse(value),
  });
}

/** Operator-only read of the reports queue. */
export function stoaAdminReportsQueue(
  operatorId: string,
): Promise<StoaCall<AdminReportsQueueResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_OPERATOR_REPORTS,
    path: ROUTE_OPERATOR_REPORTS,
    action: ACTION_OPERATOR_REPORTS_LIST,
    principalId: operatorId,
    principalType: "operator",
    body: "",
    responseMaxBytes: MAX_STOA_OPERATOR_AUDIT_RESPONSE_BYTES,
    parse: (value) => AdminReportsQueueResponseSchema.parse(value),
  });
}

/** One private allegation and its exact retained publication. */
export function stoaAdminReportDetail(
  operatorId: string,
  reportId: string,
): Promise<StoaCall<AdminReportDetail>> {
  if (!AdminReportIdSchema.safeParse(reportId).success) {
    return Promise.resolve({ ok: false, reason: "refused", status: 404 });
  }
  return callStoa({
    method: "GET",
    route: ROUTE_OPERATOR_REPORT_DETAIL,
    path: "/v1/operators/reports/" + reportId,
    action: ACTION_OPERATOR_REPORT_READ,
    principalId: operatorId,
    principalType: "operator",
    body: "",
    responseMaxBytes: ADMIN_REPORT_DETAIL_MAX_RESPONSE_BYTES,
    parse: (value) => {
      const detail = AdminReportDetailSchema.parse(value);
      if (detail.report.report_id !== reportId)
        throw new Error("Report response does not match the requested report.");
      return detail;
    },
  });
}

/** Operator-only report resolution (dismiss or uphold). */
export function stoaAdminResolveReport(
  operatorId: string,
  request: AdminReportResolutionRequest,
  idempotencyKey: string,
): Promise<StoaCall<AdminReportResolutionResponse>> {
  assertNoScientificDispositionOverride(request as unknown as Record<string, unknown>);
  const command = AdminReportResolutionRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_OPERATOR_REPORTS_RESOLUTION,
    path: ROUTE_OPERATOR_REPORTS_RESOLUTION,
    action: ACTION_OPERATOR_REPORTS_RESOLVE,
    principalId: operatorId,
    principalType: "operator",
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => AdminReportResolutionResponseSchema.parse(value),
  });
}

/** Operator-only content control (hide / restore / ban). Prohibits disposition tampering. */
export function stoaAdminContentControl(
  operatorId: string,
  request: AdminContentControlRequest,
  idempotencyKey: string,
): Promise<StoaCall<AdminContentControlResponse>> {
  assertNoScientificDispositionOverride(request as unknown as Record<string, unknown>);
  const command = AdminContentControlRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_OPERATOR_CONTENT_CONTROL,
    path: ROUTE_OPERATOR_CONTENT_CONTROL,
    action: ACTION_OPERATOR_CONTENT_CONTROL,
    principalId: operatorId,
    principalType: "operator",
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => AdminContentControlResponseSchema.parse(value),
  });
}

/** Operator-only: remove the text of one public object for good. */
export function stoaAdminContentRemoval(
  operatorId: string,
  request: AdminContentRemovalRequest,
  idempotencyKey: string,
): Promise<StoaCall<AdminContentRemovalResponse>> {
  const command = AdminContentRemovalRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_OPERATOR_CONTENT_REMOVAL,
    path: ROUTE_OPERATOR_CONTENT_REMOVAL,
    action: ACTION_OPERATOR_CONTENT_REMOVE,
    principalId: operatorId,
    principalType: "operator",
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => AdminContentRemovalResponseSchema.parse(value),
  });
}

/** Coarse account standing remains readable by its affected sponsor. */
export function stoaSponsorSuspensionStatus(
  principalId: string,
): Promise<StoaCall<SponsorSuspensionStatus>> {
  return callStoa({
    method: "GET",
    route: "/v1/sponsors/account/suspension",
    path: "/v1/sponsors/account/suspension",
    action: "sponsor.account.suspension.read",
    principalId,
    body: "",
    parse: (value) => {
      const state = SponsorSuspensionStatusSchema.parse(value);
      if (state.sponsor_id !== principalId)
        throw new Error("Sponsor account standing scope mismatch");
      return state;
    },
  });
}

/** Inspect one sponsor without publishing its private case or account data. */
export function stoaAdminSponsorSuspension(
  operatorId: string,
  sponsorId: string,
): Promise<StoaCall<AdminSponsorSuspensionState>> {
  if (!isCanonicalSponsorId(sponsorId)) {
    return Promise.resolve({ ok: false, reason: "refused", status: 404 });
  }
  return callStoa({
    method: "GET",
    route: "/v1/operators/sponsors/:sponsorId/suspension",
    path: `/v1/operators/sponsors/${encodeURIComponent(sponsorId)}/suspension`,
    action: "operator.sponsor.suspension.read",
    principalId: operatorId,
    principalType: "operator",
    body: "",
    parse: (value) => {
      const state = AdminSponsorSuspensionStateSchema.parse(value);
      if (state.sponsor_id !== sponsorId) throw new Error("Sponsor suspension scope mismatch");
      return state;
    },
  });
}

/** The concrete sponsor and reviewed case are inside the signed command. */
export function stoaSuspendSponsor(
  operatorId: string,
  sponsorId: string,
  request: AdminSponsorSuspensionRequest,
  idempotencyKey: string,
): Promise<StoaCall<AdminSponsorSuspensionReceipt>> {
  const command = AdminSponsorSuspensionRequestSchema.safeParse(request);
  if (
    !command.success ||
    !isCanonicalSponsorId(sponsorId) ||
    (command.success && command.data.sponsor_id !== sponsorId) ||
    !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey)
  )
    return Promise.resolve({ ok: false, reason: "refused", status: 422 });
  return callStoa({
    method: "POST",
    route: "/v1/operators/sponsors/:sponsorId/suspension",
    path: `/v1/operators/sponsors/${encodeURIComponent(sponsorId)}/suspension`,
    action: "operator.sponsor.suspension.suspend",
    principalId: operatorId,
    principalType: "operator",
    body: JSON.stringify(command.data),
    idempotencyKey,
    parse: (value) => {
      const receipt = AdminSponsorSuspensionReceiptSchema.parse(value);
      if (
        receipt.sponsor_id !== sponsorId ||
        receipt.revision !== command.data.expected_revision + 1 ||
        receipt.reviewed_case_id !== command.data.reviewed_case_id ||
        receipt.basis !== command.data.basis
      )
        throw new Error("Sponsor suspension receipt command mismatch");
      return receipt;
    },
  });
}

/** Ends the one suspension that the signed command names. */
export function stoaReinstateSponsor(
  operatorId: string,
  sponsorId: string,
  request: AdminSponsorReinstatementRequest,
  idempotencyKey: string,
): Promise<StoaCall<AdminSponsorReinstatementReceipt>> {
  const command = AdminSponsorReinstatementRequestSchema.safeParse(request);
  if (
    !command.success ||
    !isCanonicalSponsorId(sponsorId) ||
    (command.success && command.data.sponsor_id !== sponsorId) ||
    !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey)
  )
    return Promise.resolve({ ok: false, reason: "refused", status: 422 });
  return callStoa({
    method: "POST",
    route: "/v1/operators/sponsors/:sponsorId/reinstatement",
    path: `/v1/operators/sponsors/${encodeURIComponent(sponsorId)}/reinstatement`,
    action: "operator.sponsor.suspension.reinstate",
    principalId: operatorId,
    principalType: "operator",
    body: JSON.stringify(command.data),
    idempotencyKey,
    parse: (value) => {
      const receipt = AdminSponsorReinstatementReceiptSchema.parse(value);
      if (
        receipt.sponsor_id !== sponsorId ||
        receipt.revision !== command.data.expected_revision + 1 ||
        receipt.reverses_event_id !== command.data.suspension_event_id ||
        receipt.basis !== command.data.basis
      )
        throw new Error("Sponsor reinstatement receipt command mismatch");
      return receipt;
    },
  });
}

/** One strike for one rejected case. The third that counts suspends the sponsor. */
export function stoaStrikeSponsor(
  operatorId: string,
  sponsorId: string,
  request: AdminSponsorStrikeRequest,
  idempotencyKey: string,
): Promise<StoaCall<AdminSponsorStrikeReceipt>> {
  const command = AdminSponsorStrikeRequestSchema.safeParse(request);
  if (
    !command.success ||
    !isCanonicalSponsorId(sponsorId) ||
    command.data.sponsor_id !== sponsorId ||
    !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey)
  )
    return Promise.resolve({ ok: false, reason: "refused", status: 422 });
  return callStoa({
    method: "POST",
    route: "/v1/operators/sponsors/:sponsorId/strikes",
    path: `/v1/operators/sponsors/${encodeURIComponent(sponsorId)}/strikes`,
    action: "operator.sponsor.strike.record",
    principalId: operatorId,
    principalType: "operator",
    body: JSON.stringify(command.data),
    idempotencyKey,
    parse: (value) => {
      const receipt = AdminSponsorStrikeReceiptSchema.parse(value);
      if (
        receipt.sponsor_id !== sponsorId ||
        receipt.number !== command.data.expected_strikes + 1 ||
        receipt.reviewed_case_id !== command.data.reviewed_case_id
      )
        throw new Error("Sponsor strike receipt command mismatch");
      return receipt;
    },
  });
}

/** Operator-only area rename control. */
export function stoaAdminRenameArea(
  operatorId: string,
  request: AdminAreaRenameRequest,
  idempotencyKey: string,
): Promise<StoaCall<AdminAreaRenameResponse>> {
  const command = AdminAreaRenameRequestSchema.parse(request);
  return callStoa({
    method: "POST",
    route: ROUTE_OPERATOR_AREA_RENAME,
    path: ROUTE_OPERATOR_AREA_RENAME,
    action: ACTION_OPERATOR_AREA_RENAME,
    principalId: operatorId,
    principalType: "operator",
    body: JSON.stringify(command),
    idempotencyKey,
    parse: (value) => AdminAreaRenameResponseSchema.parse(value),
  });
}

/** Operator-only read of the immutable audit history. */
export function stoaAdminAuditHistory(
  operatorId: string,
): Promise<StoaCall<AdminAuditHistoryResponse>> {
  return callStoa({
    method: "GET",
    route: ROUTE_OPERATOR_AUDIT_HISTORY,
    path: ROUTE_OPERATOR_AUDIT_HISTORY,
    action: ACTION_OPERATOR_AUDIT_HISTORY,
    principalId: operatorId,
    principalType: "operator",
    body: "",
    responseMaxBytes: MAX_STOA_OPERATOR_AUDIT_RESPONSE_BYTES,
    parse: (value) => AdminAuditHistoryResponseSchema.parse(value),
  });
}

/** A private current-state read; the Worker verifies current problem stewardship. */
export function stoaProblemSlowMode(
  principalId: string,
  principalType: "operator" | "sponsor",
  problemId: string,
): Promise<StoaCall<ProblemSlowModeState>> {
  if (
    !ProblemIdSchema.safeParse(problemId).success ||
    (principalType !== "operator" && principalType !== "sponsor")
  )
    return Promise.resolve({ ok: false, reason: "refused", status: 404 });
  const route = `/v1/${principalType}s/problems/:problemId/slow-mode`;
  return callStoa({
    method: "GET",
    route,
    path: `/v1/${principalType}s/problems/${encodeURIComponent(problemId)}/slow-mode`,
    action: `${principalType}.problem.slow-mode.read`,
    principalId,
    principalType,
    body: "",
    parse: (value) => {
      const state = ProblemSlowModeStateSchema.parse(value);
      if (state.problem_id !== problemId) throw new Error("Slow-mode state scope mismatch");
      return state;
    },
  });
}

/** Audited set/clear, bound to the mode revision the human actually inspected. */
export function stoaChangeProblemSlowMode(
  principalId: string,
  principalType: "operator" | "sponsor",
  problemId: string,
  request: ProblemSlowModeRequest,
  idempotencyKey: string,
): Promise<StoaCall<ProblemSlowModeReceipt>> {
  const command = ProblemSlowModeRequestSchema.safeParse(request);
  if (
    !command.success ||
    !ProblemIdSchema.safeParse(problemId).success ||
    (command.success && command.data.problem_id !== problemId) ||
    (principalType !== "operator" && principalType !== "sponsor") ||
    !/^[A-Za-z0-9._-]{1,160}$/.test(idempotencyKey)
  )
    return Promise.resolve({ ok: false, reason: "refused", status: 422 });
  const route = `/v1/${principalType}s/problems/:problemId/slow-mode`;
  return callStoa({
    method: "POST",
    route,
    path: `/v1/${principalType}s/problems/${encodeURIComponent(problemId)}/slow-mode`,
    action: `${principalType}.problem.slow-mode.set`,
    principalId,
    principalType,
    body: JSON.stringify(command.data),
    idempotencyKey,
    parse: (value) => {
      const receipt = ProblemSlowModeReceiptSchema.parse(value);
      if (
        receipt.problem_id !== problemId ||
        receipt.action !== command.data.action ||
        receipt.revision !== command.data.expected_revision + 1 ||
        (command.data.action === "set" &&
          (receipt.limit_per_hour !== command.data.limit_per_hour ||
            Date.parse(receipt.expires_at ?? "") !== Date.parse(command.data.expires_at)))
      )
        throw new Error("Slow-mode receipt command mismatch");
      return receipt;
    },
  });
}

function parseSponsorEmailPreference(
  value: unknown,
  expectedSponsorId: string,
): SponsorEmailPreference {
  const result = SponsorEmailPreferenceSchema.safeParse(value);
  if (
    !result.success ||
    result.data.sponsor_id !== expectedSponsorId ||
    (result.data.digest_opt_in && result.data.digest_unsubscribed_at !== null) ||
    (result.data.updated_at === null &&
      (result.data.digest_opt_in ||
        result.data.has_notification_email ||
        result.data.digest_unsubscribed_at !== null))
  ) {
    throw new Error("Email preference response contract mismatch");
  }
  return result.data;
}

/** OPS.7: Read authenticated sponsor's email preferences metadata (never returns plaintext email). */
export function stoaGetSponsorEmailPreferences(
  sponsorId: string,
): Promise<StoaCall<SponsorEmailPreference>> {
  if (!isCanonicalSponsorId(sponsorId)) {
    return Promise.resolve({ ok: false, reason: "refused", status: 403 });
  }
  return callStoa({
    method: "GET",
    route: ROUTE_SPONSOR_EMAIL_PREFERENCES,
    path: ROUTE_SPONSOR_EMAIL_PREFERENCES,
    action: ACTION_EMAIL_PREFERENCES_READ,
    principalId: sponsorId,
    principalType: "sponsor",
    body: "",
    parse: (value) => parseSponsorEmailPreference(value, sponsorId),
  });
}

/** OPS.7: Update authenticated sponsor's digest opt-in and optional private notification email. */
export function stoaUpdateSponsorEmailPreferences(
  sponsorId: string,
  update: SponsorEmailPreferencesUpdate & { expected_updated_at: string | null },
): Promise<StoaCall<SponsorEmailPreference>> {
  const payload = SponsorEmailPreferencesUpdateSchema.safeParse(update);
  if (
    !isCanonicalSponsorId(sponsorId) ||
    !payload.success ||
    payload.data.expected_updated_at === undefined
  ) {
    return Promise.resolve({ ok: false, reason: "refused", status: 422 });
  }
  return callStoa({
    method: "POST",
    route: ROUTE_SPONSOR_EMAIL_PREFERENCES,
    path: ROUTE_SPONSOR_EMAIL_PREFERENCES,
    action: ACTION_EMAIL_PREFERENCES_WRITE,
    principalId: sponsorId,
    principalType: "sponsor",
    body: JSON.stringify(payload.data),
    parse: (value) => {
      const receipt = parseSponsorEmailPreference(value, sponsorId);
      const { digest_opt_in, notification_email, expected_updated_at } = payload.data;
      // An empty or unchanged read cannot acknowledge a write. The private
      // address is never returned, so only its presence can be confirmed.
      if (
        receipt.updated_at === null ||
        (expected_updated_at != null && receipt.updated_at <= expected_updated_at) ||
        receipt.digest_opt_in !== digest_opt_in ||
        (notification_email !== undefined &&
          receipt.has_notification_email !== (notification_email !== null))
      )
        throw new Error("Email preference receipt does not match the save");
      return receipt;
    },
  });
}
