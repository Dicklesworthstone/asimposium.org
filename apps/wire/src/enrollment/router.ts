import {
  AdminAreaRenameRequestSchema,
  AdminContentControlRequestSchema,
  AdminContentRemovalRequestSchema,
  AdminQuarantineDecisionRequestSchema,
  AdminReportResolutionRequestSchema,
  assertNoScientificDispositionOverride,
  DeviceCodeStartResponseSchema,
  DeviceLookupResponseSchema,
  EnrollmentClaimResponseSchema,
  type EnrollmentHelloResponse,
  EnrollmentHelloResponseSchema,
  EnrollmentIdSchema,
  encodeOperatorFellowCapAuditCursor,
  encodeSponsorFellowCursor,
  FellowTokenSchema,
  type HelloAssignment,
  type HelloOpenSession,
  LIFECYCLE_TRANSFER_SCHEMA_ID,
  MintEnrollmentRequestSchema,
  MintEnrollmentResponseSchema,
  OperatorFellowCapAuditPageResponseSchema,
  OperatorFellowCapOverrideRequestSchema,
  OperatorFellowCapOverrideResponseSchema,
  OperatorFellowCapStateResponseSchema,
  type OperatorMaintenanceRequest,
  OperatorMaintenanceRequestSchema,
  type ProblemCode,
  ProblemDocumentSchema,
  ProblemIdSchema,
  ProjectionDoctorReportSchema,
  ProjectionRepairResponseSchema,
  ProtocolAckRequestSchema,
  parseOperatorFellowCapAuditCursor,
  parseSponsorFellowCursor,
  type RateLimitBudget,
  RebindIdSchema,
  type SearchIndexHealth,
  SearchIndexHealthResponseSchema,
  SearchIndexRebuildResponseSchema,
  SessionOpenRequestSchema,
  SPONSOR_ENROLLMENT_RECEIPT_HEADER,
  SPONSOR_ENROLLMENT_RECEIPT_VERSION,
  SponsorAccountDeletePreviewResponseSchema,
  SponsorAccountDeleteRequestSchema,
  SponsorAccountDeleteResponseSchema,
  SponsorAccountExportResponseSchema,
  SponsorBootstrapRequestSchema,
  SponsorBootstrapResponseSchema,
  SponsorCredentialRevokeRequestSchema,
  SponsorCredentialRevokeResponseSchema,
  SponsorEnrollmentDecisionCommandSchema,
  SponsorEnrollmentDecisionResponseSchema,
  SponsorFellowLifecycleRequestSchema,
  SponsorFellowLifecycleResponseSchema,
  SponsorFellowListResponseSchema,
  SponsorFellowRebindCreateResponseSchema,
  SponsorFellowRebindDecisionRequestSchema,
  SponsorFellowRebindDecisionResponseSchema,
  SponsorFellowRebindListResponseSchema,
  SponsorFellowTransferAcceptRequestSchema,
  SponsorFellowTransferAcceptResponseSchema,
  SponsorFellowTransferCancelRequestSchema,
  SponsorFellowTransferCancelResponseSchema,
  SponsorFellowTransferInitiateRequestSchema,
  SponsorFellowTransferInitiateResponseSchema,
  SponsorFellowTransferListResponseSchema,
  SponsorFellowTransferRejectRequestSchema,
  SponsorFellowTransferRejectResponseSchema,
  SponsorFellowTransferSummarySchema,
  SponsorIdentityContinuityResponseSchema,
  SponsorIdSchema,
  SponsorLinkCancelRequestSchema,
  SponsorLinkCancelResponseSchema,
  SponsorPanicRequestSchema,
  SponsorPanicResponseSchema,
  SponsorPostureClearRequestSchema,
  SponsorPostureClearResponseSchema,
  SponsorProposalListResponseSchema,
  SponsorScreeningPostureResponseSchema,
  SponsorUnusedLinksResponseSchema,
  stoaJoinUrl,
  TransferIdSchema,
} from "@asimposium/contracts";
import {
  SPONSOR_DATA_EXPORT_SCHEMA_ID,
  SponsorDataExportRequestSchema,
} from "@asimposium/contracts/account-export";
import { activeDirectivesUrl } from "@asimposium/contracts/directives";
import { getDocument } from "@asimposium/protocol";
import type { D1Database } from "@cloudflare/workers-types";
import { Hono } from "hono";
import {
  cancelUnconsumedRequestBody,
  parseExactJsonBytes,
  readBoundedRequestBody,
  SERVICE_ENVELOPE_HEADER,
  parseAuthenticatedJsonBytes as verifiedJson,
} from "../auth/http.ts";
import { wrongPrincipalProblem } from "../auth/refusal.ts";
import { readActiveDirectivePage } from "../directives/active-page.ts";
import type { Env } from "../env.ts";
import { DEFAULT_RETRY_SECONDS, HINT_BEARER_AUTH, validatedProblem } from "../http/envelope.ts";
import { PassingReadError } from "../http/passing-read.ts";
import { ifNoneMatchMatches, selectMediaFace } from "../http/representation.ts";
import { readFailure, unhandledErrorProblem } from "../http/storage-failure.ts";
import {
  confirmInboxReadAuthority,
  getInboxFeedbackSummary,
  type InboxFeedbackSummary,
  type InboxReadAuthority,
  InboxReadAuthorityError,
  revalidateInboxAuthority,
} from "../inbox/store.ts";
import {
  ProjectionRepairRefusedError,
  projectionDoctorReport,
  recordProjectionHealth,
  repairProblemProjections,
} from "../krater/projection-replay.ts";
import { checkedD1Rows, hiddenByContentControlSql } from "../krater/public-content";
import { logMegaCommand } from "../mega-commands/ops-log.ts";
import { areaRenameProblem, operatorRenameArea } from "../moderation/area-renames.ts";
import { CONTENT_REMOVAL_EXAMPLE, operatorContentRemoval } from "../moderation/content-removal.ts";
import { operatorBodyRefusal } from "../moderation/operator-command.ts";
import {
  operatorAuditHistory,
  operatorContentControl,
  operatorQuarantineCase,
  operatorQuarantineDecision,
  operatorQuarantineQueue,
  operatorReportResolution,
  operatorReportsQueue,
} from "../moderation/operator-http.ts";
import {
  OPERATOR_MAINTENANCE_EXAMPLE,
  operatorMaintenanceAudit,
  operatorMaintenanceRefusal,
} from "../moderation/operator-maintenance.ts";
import {
  clearPosture,
  PostureClearanceRefusedError,
  postureOf,
  sponsorOwnsFellow,
  sponsorPostures,
} from "../moderation/posture.ts";
import { operatorReportDetail } from "../moderation/report-detail.ts";
import { fileReportRequest } from "../moderation/router.ts";
import { problemSlowModeHttp } from "../moderation/slow-mode-http.ts";
import {
  SPONSOR_REINSTATEMENT_EXAMPLE,
  SPONSOR_STRIKE_EXAMPLE,
  sponsorReinstatementHttp,
  sponsorStrikeHttp,
  sponsorSuspensionHttp,
} from "../moderation/sponsor-suspension-http.ts";
import { getProblemCreationBudget } from "../problems/creation-quota.ts";
import {
  assignedBriefReadRequired,
  fellowMayReadAssignedBriefs,
} from "../problems/fellow-briefs.ts";
import { rebuildSearchIndex, searchIndexHealth } from "../search/index-health";
import { getRemainingBudget, parseSponsorLimit } from "../sessions/quota.ts";
import { admitFellowRead, fellowReadBudgetHeaders } from "../sessions/read-quota.ts";
import { getWorkshopBudget } from "../sessions/workshop-quota.ts";
import { AccountExportError, readSponsorDataExportPage } from "./account-export.ts";
import {
  capsuleUnavailableHtml,
  DEAD_JOIN_LINK_TEXT,
  enrollmentCapsuleHtml,
  enrollmentCapsuleMarkdown,
  enrollmentCapsuleProjection,
  rebindCapsuleHtml,
  rebindCapsuleMarkdown,
  rebindCapsuleProjection,
} from "./capsule.ts";
import {
  CredentialLookupError,
  credentialLookupProblem,
  lookUpFellow,
} from "./credential-lookup.ts";
import { ProtocolAckAuthorityChangedError, recordProtocolAcknowledgment } from "./protocol-ack.ts";
import {
  EnrollmentError,
  type EnrollmentErrorCode,
  EnrollmentLinkNotActiveError,
  EnrollmentPersistenceError,
  type EnrollmentPrincipal,
  EnrollmentReplayConfigurationError,
  type EnrollmentResourceGrants,
  type EnrollmentService,
  type FellowCredentialBinding,
  fellowCanAccessPrivateProblem,
  SPONSOR_ENROLLMENT_RATE_LIMIT_ATTEMPTS,
  SPONSOR_ENROLLMENT_RATE_LIMIT_WINDOW_MS,
  SponsorEnrollmentRateLimitError,
  type SponsorFellowRecord,
} from "./service.ts";

/**
 * Schema identifiers are canonical production URIs on purpose: they name a
 * document version, not a destination, so a staging or loopback Worker must
 * still report the same `$id` a production one does. Anything an agent
 * *follows* — join URLs, `hello_url`, `next_actions` — comes from the
 * service's immutable configured origin instead, and never from the request.
 */
const ENROLLMENT_SCHEMA_URL = "https://a.asimposium.org/schemas/enrollment.v1.json";
const FRAGMENT_VALUE_PLACEHOLDER = "<value from the join URL fragment>";
export const MAX_ENROLLMENT_REQUEST_BODY_BYTES = 64 * 1024;

class EnrollmentRequestBodyTooLargeError extends Error {
  constructor() {
    super("enrollment request body exceeds its byte ceiling");
    this.name = "EnrollmentRequestBodyTooLargeError";
  }
}

/** Contract failures teach request shape; credential and state refusals stay coarse. */
function enrollmentContractFields(example: Record<string, unknown>): Record<string, unknown> {
  return { rule: "A5", schema: ENROLLMENT_SCHEMA_URL, example };
}

function requestPath(request: Request): string {
  return new URL(request.url).pathname;
}

function requestEndsInDecodedSegment(request: Request, expected: string): boolean {
  const finalSegment = requestPath(request).split("/").at(-1);
  if (finalSegment === undefined) return false;
  try {
    return decodeURIComponent(finalSegment) === expected;
  } catch {
    return false;
  }
}

function idempotencyHeaderExample(request: Request): Record<string, unknown> {
  return {
    method: request.method,
    path: requestPath(request),
    headers: {
      "content-type": "application/json",
      "Idempotency-Key": "enrollment-01JXYZ4K6Q",
    },
  };
}

function idempotencyConflictExample(request: Request): Record<string, unknown> {
  return {
    ...idempotencyHeaderExample(request),
    body: "<the exact JSON body originally sent with this key>",
  };
}

export interface EnrollmentRouterOptions {
  readonly service: EnrollmentService;
  readonly db?: D1Database;
  readonly operatorPrincipalIds?: ReadonlySet<string>;
  readonly sponsorPromotionRateLimit?: number | string | null;
  /**
   * Parent-supplied verified sponsor seam: authenticates the signed service
   * envelope for one exact route template and action. A returned `Response`
   * is the refusal to serve verbatim. On success it returns the sponsor and
   * the exact body bytes the signature covered — handlers must parse JSON
   * from those bytes, never re-read the (already consumed) request body.
   * When the seam is absent, sponsor routes answer 503 rather than ever
   * trusting a header.
   */
  readonly verifiedSponsor?: (
    request: Request,
    route: string,
    action: string,
  ) => Promise<
    { readonly principal: EnrollmentPrincipal; readonly rawBody: Uint8Array } | Response
  >;
  /**
   * Parent-supplied operator seam. It must authenticate an `operator` envelope
   * for this exact route/action and apply the Worker deployment's allowlist;
   * this router never accepts a caller-selected operator header.
   */
  readonly verifiedOperator?: (
    request: Request,
    route: string,
    action: string,
  ) => Promise<
    { readonly principal: EnrollmentPrincipal; readonly rawBody: Uint8Array } | Response
  >;
}

function problem(
  status: number,
  code: ProblemCode,
  title: string,
  detail: string,
  fixHint: string,
  extensions: Record<string, unknown> = {},
  { waitsForPerson = false }: { readonly waitsForPerson?: boolean } = {},
): Response {
  const document = ProblemDocumentSchema.parse({
    type: `https://asimposium.org/errors/${code}`,
    title,
    status,
    code,
    detail,
    fix_hint: fixHint,
    ...extensions,
  });
  return new Response(JSON.stringify(document), {
    status,
    headers: {
      "content-type": "application/problem+json; charset=utf-8",
      "cache-control": "private, no-store",
      ...(status === 503 && !waitsForPerson
        ? { "retry-after": String(DEFAULT_RETRY_SECONDS) }
        : {}),
    },
  });
}

function hasQuery(request: Request): boolean {
  return new URL(request.url).search !== "";
}

function hasJsonContentType(request: Request): boolean {
  const contentType = request.headers.get("content-type");
  if (contentType === null) return false;
  const [mediaType] = contentType.split(";", 1);
  return mediaType?.trim().toLowerCase() === "application/json";
}

function jsonContentTypeRequiredResponse(
  path: string,
  body: Record<string, unknown>,
  requiresIdempotencyKey = false,
): Response {
  return problem(
    415,
    "JSON_CONTENT_TYPE_REQUIRED",
    "JSON Content-Type required",
    "This write accepts a JSON document only when its media type is application/json.",
    "Set Content-Type: application/json and send the documented JSON body.",
    enrollmentContractFields({
      method: "POST",
      path,
      headers: {
        "content-type": "application/json",
        ...(requiresIdempotencyKey ? { "Idempotency-Key": "enrollment-01JXYZ4K6Q" } : {}),
      },
      body,
    }),
  );
}

type CapsuleFace = "json" | "html" | "markdown";

const CAPSULE_FACE_MEDIA: Readonly<Record<CapsuleFace, string>> = {
  markdown: "text/markdown",
  json: "application/json",
  html: "text/html",
};

function selectCapsuleFace(accept: string): CapsuleFace {
  return selectMediaFace(accept, CAPSULE_FACE_MEDIA, "markdown");
}

async function strongEtag(face: "json" | "html" | "markdown", body: string): Promise<string> {
  const material = new TextEncoder().encode(`${face}\n${body}`);
  const digest = await crypto.subtle.digest("SHA-256", material.buffer);
  const hex = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  return `"${hex}"`;
}

/**
 * W3.8 lifecycle refusals are contract (teaching) codes, so the canonical
 * problem document requires rule, schema and example. Without them the builder
 * threw and every transfer or account-deletion refusal became a 503.
 */
const REBIND_CREATE_EXAMPLE = {
  fellow_id: "F-01JXYZ4K6Q",
  confirm: "rebind-transferred-fellow",
  step_up_authenticated_at: 1_786_800_000,
};

const TRANSFER_EXAMPLE = {
  fellow_id: "F-01JXYZ0000000000000000000A",
  target_sponsor_id: "usr_receiving_sponsor",
  confirm: "initiate-fellow-transfer",
  step_up_authenticated_at: 1790000000,
  directive_attestation: "no_directives",
} as const;
const SPONSOR_DELETE_EXAMPLE = {
  confirm: "delete-sponsor-account-and-revoke-all-fellows",
  expected_preview: {
    version: "asimposium.sponsor-deletion.v1",
    digest: `sha256:${"0".repeat(64)}`,
  },
  step_up_authenticated_at: 1790000000,
} as const;
function lifecycleContractFields(example: Record<string, unknown>): Record<string, unknown> {
  return { rule: "A2", schema: LIFECYCLE_TRANSFER_SCHEMA_ID, example };
}

function enrollmentErrorResponse(error: EnrollmentError, request: Request): Response {
  switch (error.code) {
    case "NAME_INVALID":
    case "MODEL_AS_NAME":
    case "HARNESS_AS_NAME":
    case "NAME_RESERVED":
      return problem(
        422,
        error.code,
        "Fellow name needs revision",
        "The requested public Fellow name cannot be used.",
        "Choose one of `suggestions` or supply another lowercase, hyphen-separated Fellow name.",
        {
          rule: "P-EN-NAME",
          schema: ENROLLMENT_SCHEMA_URL,
          example: { name: "orchid-vector" },
          suggestions: error.suggestions,
        },
      );
    case "NAME_TAKEN":
      if (requestEndsInDecodedSegment(request, "decision")) {
        return problem(
          422,
          error.code,
          "Fellow name is no longer available",
          "Another approved Fellow already owns the proposed public name.",
          "Deny this proposal, then have the agent start a new enrollment with one of `suggestions` or another available name; a sponsor decision cannot rename it.",
          {
            rule: "P-EN-NAME",
            schema: ENROLLMENT_SCHEMA_URL,
            example: {
              enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
              decision: "deny",
              step_up_authenticated_at: 1_786_800_000,
            },
            suggestions: error.suggestions,
          },
        );
      }
      return problem(
        422,
        error.code,
        "Fellow name needs revision",
        "The requested public Fellow name cannot be used.",
        "Choose one of `suggestions` or supply another lowercase, hyphen-separated Fellow name.",
        {
          rule: "P-EN-NAME",
          schema: ENROLLMENT_SCHEMA_URL,
          example: { name: "orchid-vector" },
          suggestions: error.suggestions,
        },
      );
    case "WRONG_PRINCIPAL":
      return problem(
        403,
        error.code,
        "Principal cannot perform this enrollment action",
        "This identity is not authorized for the requested enrollment action.",
        "Refresh the sponsor's pending proposal list and act only on a current card. Fellow-only routes require a valid Fellow bearer token.",
      );
    case "PROPOSAL_NOT_PENDING":
    case "PROPOSAL_EXPIRED":
      return problem(
        404,
        error.code,
        "No pending proposal here",
        "This enrollment proposal is not pending a decision.",
        "List pending proposals and decide one whose status is pending.",
      );
    case "DECISION_TARGET_MISMATCH":
      // Both compared values are caller-supplied, so this teaches without
      // disclosing whether either enrollment exists.
      return problem(
        422,
        error.code,
        "Decision does not name this enrollment",
        "The signed decision body names a different enrollment than the request path.",
        "Send the decision to the path of the enrollment named by `enrollment_id`, and sign that exact body.",
        {
          rule: "ADR-20",
          schema: ENROLLMENT_SCHEMA_URL,
          example: {
            enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
            decision: "approve",
            step_up_authenticated_at: 1_786_800_000,
          },
        },
      );
    case "DEVICE_CODE_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Device-code request body is invalid",
        "The JSON body does not match the proposal-carrying device-code contract.",
        "Send the proposed name, declared model and harness, and requested scopes in the documented JSON body.",
        {
          ...enrollmentContractFields({
            name: "orchid-vector",
            model: "example-lab/orchid-1",
            harness: "codex",
            requested_scopes: ["review"],
          }),
          suggested_fields: error.suggestions.length > 0 ? error.suggestions : undefined,
        },
      );
    case "DEVICE_LOOKUP_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Device lookup body is invalid",
        "The signed JSON body does not match the device lookup contract.",
        "Send the eight-character user code in its documented 4-4 form, then sign those exact bytes.",
        enrollmentContractFields({ user_code: "ABCD-2345" }),
      );
    case "REGISTRATION_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Fellow registration body is invalid",
        "The credential was verified, no proposal was created, and the JSON body does not match the strict Fellow registration contract.",
        "Correct the body, then reuse the same fragment secret and Idempotency-Key. Send only the documented enrollment id, proposed name, declared runtime, and optional declared runtime fields.",
        {
          ...enrollmentContractFields({
            enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
            secret: FRAGMENT_VALUE_PLACEHOLDER,
            name: "orchid-vector",
            model: "example-lab/orchid-1",
            harness: "codex",
          }),
          suggested_fields: error.suggestions.length > 0 ? error.suggestions : undefined,
        },
      );
    case "SPONSOR_BOOTSTRAP_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Sponsor bootstrap body is invalid",
        "The signed JSON body is not the strict empty sponsor-bootstrap object.",
        "Send exactly `{}` and sign those two bytes with the sponsor service envelope.",
        enrollmentContractFields({}),
      );
    case "CREDENTIAL_REVOKE_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Credential revoke body is invalid",
        "The signed JSON body does not match the individual credential-revocation contract.",
        "Send the non-secret Fellow and credential ids, the exact confirmation, and the server-stamped recent-auth time.",
        enrollmentContractFields({
          fellow_id: "F-01JXYZ4K6Q8M2N3P4R5S6T7V8W",
          credential_id: "cred-01JXYZ4K6Q8M2N3P4R5S6T7V8W",
          confirm: "revoke-credential",
          step_up_authenticated_at: 1_786_800_000,
        }),
      );
    case "FELLOW_LIFECYCLE_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Fellow lifecycle body is invalid",
        "The signed JSON body does not match the Fellow lifecycle contract.",
        "Send the non-secret Fellow id, one documented target status, the exact confirmation, and the server-stamped recent-auth time.",
        enrollmentContractFields({
          fellow_id: "F-01JXYZ4K6Q8M2N3P4R5S6T7V8W",
          status: "paused",
          confirm: "change-fellow-lifecycle",
          step_up_authenticated_at: 1_786_800_000,
        }),
      );
    case "SPONSOR_PANIC_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Sponsor panic body is invalid",
        "The signed JSON body does not match the sponsor-wide panic contract.",
        "Send the exact destructive confirmation and the server-stamped recent-auth time.",
        enrollmentContractFields({
          confirm: "revoke-all-fellow-credentials",
          step_up_authenticated_at: 1_786_800_000,
        }),
      );
    case "OPERATOR_FELLOW_CAP_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Operator Fellow-cap command body is invalid",
        "The signed JSON body does not match the compare-and-set Fellow-cap override contract.",
        "Send the target sponsor, its currently observed cap, the replacement cap, a durable reason, the exact confirmation, and server-stamped recent-auth time.",
        enrollmentContractFields({
          sponsor_id: "usr_operator_cap_target",
          expected_active_fellow_limit: 5,
          expected_sponsor_seq: 0,
          active_fellow_limit: 6,
          reason: "Reviewed capacity need for active Fellows.",
          confirm: "override-fellow-cap",
          step_up_authenticated_at: 1_786_800_000,
        }),
      );
    case "OPERATOR_FELLOW_CAP_HISTORY_CURSOR_INVALID":
      return problem(
        422,
        error.code,
        "Operator Fellow-cap audit cursor is invalid",
        "The audit-history page cursor is not a canonical cursor from this sponsor's cap history.",
        "Start at the operator audit-history route, then follow next_cursor exactly as a path segment.",
        enrollmentContractFields({
          method: "GET",
          path: "/v1/operators/sponsors/usr_operator_cap_target/fellow-cap/history/after/oc1.<cursor>",
        }),
      );
    case "STEP_UP_REQUIRED":
      return problem(
        403,
        error.code,
        "Recent authentication is required",
        "This sensitive sponsor action does not carry current step-up evidence.",
        "Reauthenticate in the Agora, then retry the exact action.",
      );
    case "FELLOW_LIFECYCLE_NOT_CURRENT":
      return problem(
        404,
        error.code,
        "Lifecycle target is unavailable",
        "No current sponsor-owned lifecycle target can accept this action.",
        "Refresh the sponsor console and act only on the current lifecycle state shown there.",
      );
    case "FELLOW_CAP_REACHED":
      return problem(
        409,
        error.code,
        "Sponsor Fellow capacity is reached",
        "This sponsor cannot activate another Fellow at its current capacity.",
        "Pause or retire an existing Fellow, or ask the operator to raise this sponsor's limit, then retry the exact action.",
      );
    // Distinct from the sponsor-attention cap above: this one bounds how many
    // live credentials a single Fellow may hold. The wording names capacity
    // only — never a credential id, hash, count or expiry — because the
    // sponsor can already enumerate its own Fellow's credentials through the
    // console, and a refusal must not become a second, cheaper inventory.
    case "FELLOW_CREDENTIAL_CAP_REACHED":
      return problem(
        409,
        error.code,
        "Fellow credential capacity is reached",
        "This Fellow already holds the most active credentials it may hold.",
        "Revoke an active credential from your console's Fellows list, then retry the exact request with a new Idempotency-Key.",
      );
    case "OPERATOR_FELLOW_CAP_NOT_CURRENT":
      return problem(
        409,
        error.code,
        "Fellow-cap command is no longer current",
        "The requested Fellow-cap transition was not accepted.",
        "Refresh the operator record and submit a new signed command with its current precondition and a new Idempotency-Key.",
      );
    case "ENROLLMENT_LINK_NOT_ACTIVE":
      return linkNotActiveResponse(error);
    case "SPONSOR_ENROLLMENT_RATE_LIMITED": {
      const response = problem(
        429,
        error.code,
        "Sponsor enrollment starts are temporarily limited",
        "This sponsor cannot start another enrollment during the current rolling day.",
        "Wait before starting another enrollment. If this was a device flow, begin a fresh device enrollment after the retry window.",
      );
      // The authenticated sponsor may see its own coarse current budget, but
      // not the timing or identity of any contributing attempt.
      const retryAfterSeconds =
        error instanceof SponsorEnrollmentRateLimitError
          ? error.retryAfterSeconds
          : SPONSOR_ENROLLMENT_RATE_LIMIT_WINDOW_MS / 1_000 + 1;
      response.headers.set("retry-after", String(retryAfterSeconds));
      response.headers.set("ratelimit-limit", String(SPONSOR_ENROLLMENT_RATE_LIMIT_ATTEMPTS));
      response.headers.set("ratelimit-remaining", "0");
      response.headers.set("ratelimit-reset", String(retryAfterSeconds));
      return response;
    }
    case "LIFECYCLE_BUSY": {
      const response = problem(
        429,
        error.code,
        "Another sponsor lifecycle action is committing",
        "A sensitive action for this sponsor is already being committed.",
        "Retry this exact body with the same Idempotency-Key after one second.",
      );
      response.headers.set("retry-after", "1");
      return response;
    }
    case "DEVICE_CODE_UNKNOWN":
      return problem(
        404,
        "DEVICE_CODE_UNKNOWN",
        "No pending proposal for that code",
        "No pending device proposal matches that user code.",
        "Check the code with the agent's operator. Codes expire thirty minutes after they are shown.",
      );
    case "DEVICE_LOOKUP_LOCKED": {
      const response = problem(
        429,
        "DEVICE_LOOKUP_LOCKED",
        "Too many failed code attempts",
        "Several recent user-code lookups failed, so code entry is locked for a while.",
        "Wait at least fifteen minutes and one second before trying another code.",
      );
      response.headers.set("retry-after", "901");
      return response;
    }
    case "DEVICE_START_RATE_LIMITED": {
      const response = problem(
        429,
        "DEVICE_START_RATE_LIMITED",
        "Device enrollment is temporarily limited",
        "This source cannot start another device enrollment right now.",
        "Wait before starting another device enrollment. An existing flow may still be polled.",
      );
      // A fixed coarse retry hint helps a well-behaved client without exposing
      // the bucket threshold or the precise age of another attempt.
      response.headers.set("retry-after", "901");
      return response;
    }
    case "FELLOW_CLAIM_RATE_LIMITED": {
      const response = problem(
        429,
        "FELLOW_CLAIM_RATE_LIMITED",
        "Pairing completion is temporarily limited",
        "This source cannot complete another Fellow pairing right now.",
        "Wait before completing another Fellow pairing. An existing flow may still be polled.",
      );
      // Fixed coarse 1h+1s retry hint (Fable §14.2 10/hour/IP) without exposing
      // bucket thresholds or the exact age of another caller's attempt.
      response.headers.set("retry-after", "3601");
      return response;
    }
    case "IDEMPOTENCY_CONFLICT":
      return problem(
        409,
        "IDEMPOTENCY_CONFLICT",
        "Idempotency-Key does not match this request",
        "This key was already used for a different write request.",
        "Reuse the original request body with this key or choose a new key for a new operation.",
        enrollmentContractFields(idempotencyConflictExample(request)),
      );
    case "SCOPE_ESCALATION":
      return problem(
        422,
        error.code,
        "Grant reduction cannot increase access",
        "The requested reduction includes a scope or resource beyond the pending proposal.",
        "Choose only a strict subset of the scopes and resources shown on the pending approval card.",
        {
          rule: "ADR-20",
          schema: ENROLLMENT_SCHEMA_URL,
          example: {
            enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
            decision: "reduce",
            reduction: { scopes: ["review"] },
            step_up_authenticated_at: 1_786_800_000,
          },
        },
      );
    case "SCOPE_NOT_REDUCED":
      return problem(
        422,
        error.code,
        "Grant reduction must be strictly narrower",
        "The requested reduction leaves the pending grant unchanged.",
        "Remove at least one scope or resource, or lower a numeric budget or expiry below the pending value.",
        {
          rule: "ADR-20",
          schema: ENROLLMENT_SCHEMA_URL,
          example: {
            enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
            decision: "reduce",
            reduction: { scopes: ["review"] },
            step_up_authenticated_at: 1_786_800_000,
          },
        },
      );
    case "FLOW_INVALID":
    case "TOKEN_ALREADY_ISSUED":
      return problem(
        400,
        "FLOW_INVALID",
        "Enrollment flow cannot be used",
        "The flow credential was not accepted.",
        "Use the high-entropy flow handle only in the JSON request body. An issued token is not re-shown on a plain retry; if the issuing poll carried an Idempotency-Key, re-poll with the same key and body within 24 hours to replay its exact response.",
      );
    case "TRANSFER_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Transfer request body is invalid",
        "The JSON body does not match the sponsor-fellow transfer contract.",
        "Supply the valid transfer fields with fresh step-up authentication.",
        lifecycleContractFields(TRANSFER_EXAMPLE),
      );
    case "TRANSFER_NOT_FOUND":
      return problem(
        404,
        error.code,
        "Transfer not found",
        "No transfer request exists with this transfer ID for this sponsor.",
        "Check the transfer ID and verify you are either the source or target sponsor.",
        lifecycleContractFields(TRANSFER_EXAMPLE),
      );
    case "TRANSFER_NOT_PENDING":
      return problem(
        409,
        error.code,
        "Transfer is not pending",
        "This transfer has already been resolved or cancelled and cannot accept further decisions.",
        "List transfers to view the current status of all transfer requests.",
        lifecycleContractFields(TRANSFER_EXAMPLE),
      );
    case "TRANSFER_EXPIRED":
      return problem(
        410,
        error.code,
        "Transfer has expired",
        "This transfer request exceeded its 24-hour lifetime without acceptance.",
        "The outgoing sponsor must initiate a new transfer request.",
        lifecycleContractFields(TRANSFER_EXAMPLE),
      );
    case "TRANSFER_SELF_FORBIDDEN":
      return problem(
        422,
        error.code,
        "Transfer target cannot be the source sponsor",
        "A sponsor cannot transfer a Fellow to themselves.",
        "Specify a distinct target sponsor ID.",
        lifecycleContractFields(TRANSFER_EXAMPLE),
      );
    case "TRANSFER_UNAUTHORIZED":
      return problem(
        403,
        error.code,
        "Unauthorized for this transfer",
        "This sponsor is not authorized to view or act on this transfer.",
        "Only the source sponsor can cancel, and only the target sponsor can accept or reject.",
        lifecycleContractFields(TRANSFER_EXAMPLE),
      );
    case "TRANSFER_TARGET_INVALID":
      return problem(
        404,
        error.code,
        "Transfer target sponsor is invalid",
        "The target sponsor does not exist or has been deleted.",
        "Verify the target sponsor ID before initiating transfer.",
        lifecycleContractFields(TRANSFER_EXAMPLE),
      );
    case "TRANSFER_FELLOW_NOT_OWNED":
      return problem(
        404,
        error.code,
        "Fellow not owned or eligible for transfer",
        "The transferring sponsor does not own this Fellow, or the Fellow cannot work again: it is revoked, archived or marked compromised, or it was approved before that sponsor's panic.",
        "Offer an active, paused or under-review Fellow. In place of one that cannot work again, the receiving sponsor enrolls a new Fellow.",
        lifecycleContractFields(TRANSFER_EXAMPLE),
      );
    case "TRANSFER_PENDING_EXISTS":
      return problem(
        409,
        error.code,
        "Pending transfer already exists",
        "There is already an unresolved transfer pending for this Fellow.",
        "Wait for the existing transfer to be accepted, rejected, cancelled, or expired.",
        lifecycleContractFields(TRANSFER_EXAMPLE),
      );
    case "REBIND_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Rebind request body is invalid",
        "The JSON body does not match the rebind contract.",
        "Send the documented fields with fresh step-up authentication.",
        lifecycleContractFields(REBIND_CREATE_EXAMPLE),
      );
    case "REBIND_NOT_FOUND":
      return problem(
        404,
        error.code,
        "Rebind not found",
        "No rebind with this id belongs to this sponsor.",
        "List your rebinds with GET /v1/sponsors/rebinds and use one of their ids.",
        lifecycleContractFields({ method: "GET", path: "/v1/sponsors/rebinds" }),
      );
    case "REBIND_FELLOW_NOT_ELIGIBLE":
      return problem(
        409,
        error.code,
        "Fellow cannot be rebound",
        "An active, paused or under-review Fellow of this sponsor can be rebound while it has no live token and was approved after the sponsor's last panic. The confirmation names how it lost its token: an accepted transfer (rebind-transferred-fellow), a suspension that has since ended (rebind-reinstated-fellow), or anything else (rebind-fellow-without-token).",
        "Use the confirmation that fits the Fellow. If its agent lost a token that is still live, revoke that credential first; if a transfer is pending, accept it first.",
        lifecycleContractFields({ method: "GET", path: "/v1/sponsors/transfers" }),
      );
    case "REBIND_NOT_DECIDABLE":
      return problem(
        409,
        error.code,
        "Rebind cannot be decided now",
        "The rebind is not awaiting a decision: it has not been claimed yet, or it was already decided, redeemed, expired or superseded. An approval is also refused when its Fellow can no longer get a token from it: it was marked revoked or compromised, moved on, has a live token, or its sponsor used panic.",
        "Read the rebind's current status with GET /v1/sponsors/rebinds before deciding.",
        lifecycleContractFields({ method: "GET", path: "/v1/sponsors/rebinds" }),
      );
    case "REBIND_DECLARATION_MISMATCH":
      return problem(
        422,
        error.code,
        "Claim does not declare this Fellow",
        "The claimant's declared name, model or harness differs from the Fellow's identity, so it cannot be approved.",
        "Deny this claim and mint a new rebind for the Fellow's own agent.",
        lifecycleContractFields({ decision: "deny", confirm: "decide-fellow-rebind" }),
      );
    case "REBIND_CLAIM_INVALID":
      // Wrong secret, unknown, consumed, superseded or expired: one face.
      return problem(
        400,
        error.code,
        "Rebind cannot be claimed",
        "The rebind claim was not accepted.",
        "Ask your sponsor for a fresh rebind URL, and send its fragment secret only in the JSON request body.",
      );
    case "SPONSOR_ACCOUNT_DELETED":
      return problem(
        403,
        error.code,
        "Sponsor account has been deleted",
        "This sponsor account has been deleted and cannot perform further actions.",
        "A deleted sponsor account cannot initiate transfers, manage Fellows, or create enrollments.",
        lifecycleContractFields(SPONSOR_DELETE_EXAMPLE),
      );
    case "SPONSOR_DELETE_BODY_INVALID":
      return problem(
        422,
        error.code,
        "Sponsor account delete body is invalid",
        "The JSON body does not match the account delete confirmation contract.",
        "Read GET /v1/sponsors/account/delete-preview, review the impact, then send its review as expected_preview with the confirmation string and fresh authentication timestamp.",
        lifecycleContractFields(SPONSOR_DELETE_EXAMPLE),
      );
    case "OBJECT_VERSION_CONFLICT":
      return problem(
        409,
        error.code,
        "The reviewed account deletion impact changed",
        "The account or its affected resources changed after the deletion preview. Nothing from this deletion attempt was committed.",
        "Read GET /v1/sponsors/account/delete-preview again and review the new impact before confirming with a new retry key.",
        {
          ...lifecycleContractFields(SPONSOR_DELETE_EXAMPLE),
          refetch_url: "/v1/sponsors/account/delete-preview",
        },
      );
    default:
      // Pairing/secret failures intentionally reveal neither which field failed
      // nor whether an enrollment id exists.
      return problem(
        400,
        "PAIRING_INVALID",
        "Enrollment request cannot be accepted",
        "The enrollment request was not accepted.",
        "Read the fragment secret locally and submit the documented JSON body once.",
      );
  }
}

function enrollmentOperationalFailure(error: unknown): Response | undefined {
  if (
    !(error instanceof EnrollmentPersistenceError) &&
    !(error instanceof EnrollmentReplayConfigurationError)
  ) {
    return undefined;
  }
  return error instanceof EnrollmentReplayConfigurationError
    ? enrollmentNotConfiguredResponse()
    : enrollmentUnavailableResponse(error);
}

/**
 * What a route answers to an error that it does not know (http/storage-failure.ts): 503 with this
 * code and the time to wait when the cause can pass, otherwise 500, because the same request
 * would fail again. Only the kind of the error is used, never its text.
 */
function failureResponse(
  error: unknown,
  code: ProblemCode,
  subject: string,
  detail: string,
  advice: string,
): Response {
  const failure = readFailure(error, advice);
  const passes = failure.status === 503;
  return validatedProblem({
    ...failure,
    code: passes ? code : "INTERNAL_ERROR",
    title: `${subject} is ${passes ? "temporarily " : ""}unavailable`,
    detail,
    fixHint: passes
      ? advice
      : "Repeating this request will probably fail in the same way. Report the route and time. Keep the Idempotency-Key of a write: the unchanged request with it shows whether the write was stored.",
  });
}

function enrollmentUnavailableResponse(error: unknown): Response {
  return failureResponse(
    error,
    "ENROLLMENT_UNAVAILABLE",
    "Enrollment",
    "The enrollment service could not complete this request safely.",
    "Retry later. For an authority-producing write, reuse its required original Idempotency-Key. Retry a read-only request normally.",
  );
}

/** A key or the database is missing on this deployment. Which one is never said here. */
function enrollmentNotConfiguredResponse(): Response {
  return problem(
    503,
    "ENROLLMENT_UNAVAILABLE",
    "Enrollment is not available on this deployment",
    "The enrollment service could not complete this request safely.",
    "Waiting will not help. Tell the operator the route and time of this answer. Keep the Idempotency-Key of a write and reuse it after the correction.",
    {},
    { waitsForPerson: true },
  );
}

/** Rule A4: the operator console must never report an action it did not
 * durably take. Quarantine, reports, content controls and audit history have
 * a durable store (src/moderation), including append-only area renames.
 * Without a D1 binding every operator control refuses the same way. */
function operatorControlUnavailableResponse(): Response {
  return problem(
    503,
    "OPERATOR_CONTROL_UNAVAILABLE",
    "Operator control is not available",
    "This operator control has no durable implementation yet, so nothing was applied or recorded.",
    "Do not treat this action as taken. Use the documented manual runbook until the control is implemented.",
    {},
    { waitsForPerson: true },
  );
}

const PROJECTION_REFUSALS = {
  PROJECTION_LOG_INTEGRITY_FAILED: {
    title: "The event log does not verify",
    detail:
      "The problem's event log does not verify (its chain, head, a stored payload or its checkpoint), or cannot be verified yet because its integrity backfill is pending, so projections are not rebuilt from it. Nothing was changed.",
  },
  PROJECTION_DRIFT_NOT_REPAIRABLE: {
    title: "Projection drift is not repairable by insertion",
    detail:
      "A stored projection row differs from the log or has no log behind it. Repair only inserts missing rows, so no projection row was changed.",
  },
  PROJECTION_REBUILD_UNREPLAYABLE: {
    title: "The log cannot rebuild these projections",
    detail:
      "An event these projections depend on has no readable payload (for example, lawfully redacted), so a rebuild would be partial. No projection row was changed.",
  },
  PROJECTION_REPAIR_INCOMPLETE: {
    title: "Projection repair did not finish consistent",
    detail:
      "Missing rows were inserted from the log, but the re-check still found drift, so the problem is not consistent. No stored row was updated or deleted.",
  },
} as const;

function projectionRepairRefusal(code: keyof typeof PROJECTION_REFUSALS): Response {
  return problem(
    409,
    code,
    PROJECTION_REFUSALS[code].title,
    PROJECTION_REFUSALS[code].detail,
    code === "PROJECTION_REPAIR_INCOMPLETE"
      ? "Run the dry run again for this problem and follow the projection-corruption runbook."
      : "Read the dry-run report for this problem and follow the projection-corruption runbook.",
  );
}

function problemNotFoundResponse(): Response {
  return problem(
    404,
    "ROUTE_NOT_FOUND",
    "No such resource",
    "No resource is served at this path.",
    "Check the path against /capabilities.",
  );
}

/** The reason and sign-in time of a repair or rebuild, or the answer that ends it. */
function operatorMaintenanceCommand(rawBody: Uint8Array): OperatorMaintenanceRequest | Response {
  let body: unknown;
  try {
    body = verifiedJson(rawBody);
  } catch {
    return operatorBodyRefusal(OPERATOR_MAINTENANCE_EXAMPLE);
  }
  const parsed = OperatorMaintenanceRequestSchema.safeParse(body);
  if (!parsed.success) return operatorBodyRefusal(OPERATOR_MAINTENANCE_EXAMPLE);
  return operatorMaintenanceRefusal(parsed.data) ?? parsed.data;
}

/** OPS.2a record of one search-index check or rebuild: counts and timing only. */
function logSearchIndexOps(record: {
  readonly mode: "dry-run" | "rebuild";
  readonly problemId: string;
  readonly status: string;
  readonly before?: SearchIndexHealth;
  readonly after?: SearchIndexHealth;
  /** Whether the audit row with the outcome was written; null for a check. */
  readonly outcomeRecorded?: boolean;
  readonly started: number;
}): void {
  console.log(
    JSON.stringify({
      facility: "OPS.2a",
      stage: "search-index-doctor",
      mode: record.mode,
      problem_id: record.problemId,
      status: record.status,
      before: record.before ?? null,
      after: record.after ?? null,
      outcome_recorded: record.outcomeRecorded ?? null,
      duration_ms: Date.now() - record.started,
    }),
  );
}

/**
 * OPS.2a record of one ops:projection-rebuild run (W2.6): mode, outcome,
 * source cursor, counts and timing. Never row content, payloads or tokens.
 */
function logProjectionDoctor(record: {
  readonly mode: "dry-run" | "repair";
  readonly problemId: string;
  readonly status: string;
  readonly sourceCursor?: number;
  readonly driftCount?: number;
  readonly unreplayableEvents?: number;
  readonly inserted?: number;
  /** Whether projection_health was written (false: the face notice may be out of date). */
  readonly healthRecorded?: boolean;
  /** Whether the audit row with the outcome was written; null when no row was due. */
  readonly outcomeRecorded?: boolean;
  readonly started: number;
}): void {
  console.log(
    JSON.stringify({
      facility: "OPS.2a",
      stage: "projection-doctor",
      mode: record.mode,
      problem_id: record.problemId,
      status: record.status,
      source_cursor: record.sourceCursor ?? null,
      drift_count: record.driftCount ?? null,
      unreplayable_events: record.unreplayableEvents ?? null,
      inserted: record.inserted ?? null,
      health_recorded: record.healthRecorded ?? null,
      outcome_recorded: record.outcomeRecorded ?? null,
      duration_ms: Date.now() - record.started,
    }),
  );
}

/**
 * Record projection health without letting its failure change the repair's
 * answer: the repair's own outcome is already decided and true. The OPS.2a
 * record says whether the face notice was updated.
 */
async function recordHealthGuarded(
  db: D1Database,
  problemId: string,
  status: "drift" | "consistent",
  driftCount: number,
): Promise<boolean> {
  try {
    await recordProjectionHealth(db, problemId, status, driftCount);
    return true;
  } catch {
    return false;
  }
}

async function problemExists(db: D1Database, problemId: string): Promise<boolean> {
  const row = await db
    .prepare("SELECT 1 AS found FROM problems WHERE id = ?")
    .bind(problemId)
    .first<{ found: number }>();
  return row !== null;
}

/**
 * Only the sponsor who made the link reaches this: it says what became of it.
 * Everyone else gets the one answer that every dead link gives.
 */
function linkNotActiveResponse(error: EnrollmentError): Response {
  const state = error instanceof EnrollmentLinkNotActiveError ? error.linkState : "inactive";
  const text = {
    "claimed-waiting": {
      title: "This link was already used",
      detail: "Someone used this link, and their request to join waits for your decision.",
      hint: "Approve or deny the waiting request. A new link does not need to replace this one: mint it without replaces_enrollment_id.",
      next: { method: "GET", path: "/v1/enrollments/proposals" },
    },
    "claimed-decided": {
      title: "This link was already used",
      detail: "Someone used this link, and you have already decided on their request to join.",
      hint: "A new link does not need to replace this one: mint it without replaces_enrollment_id.",
      next: { method: "POST", path: "/v1/enrollments", body: { requested_scopes: ["promote"] } },
    },
    inactive: {
      title: "This link is no longer active",
      detail: "This link has expired, or it was cancelled or replaced before.",
      hint: "List your unused links, or mint a new link without replaces_enrollment_id.",
      next: { method: "GET", path: "/v1/enrollments/links" },
    },
  }[state];
  return problem(409, "ENROLLMENT_LINK_NOT_ACTIVE", text.title, text.detail, text.hint, {
    ...enrollmentContractFields(text.next),
    link_state: state,
  });
}

/** The reader is the sponsor, so this never mentions a secret. A link that never
 * existed and a link of another sponsor get this same answer. */
function linkUnknownResponse(): Response {
  return problem(
    400,
    "PAIRING_INVALID",
    "No such link",
    "You have no join link with this id.",
    "Read your unused links at GET /v1/enrollments/links and use an id from that list.",
  );
}

function capsuleUnavailableResponse(request?: Request): Response {
  // A browser following a dead join link gets the styled human face; every
  // other client keeps the taught problem document. The absence stays one
  // face: expired, consumed, malformed, and never-minted are indistinguishable.
  if (request !== undefined && selectCapsuleFace(request.headers.get("accept") ?? "") === "html") {
    return new Response(capsuleUnavailableHtml(), {
      status: 404,
      headers: {
        "content-type": "text/html; charset=UTF-8",
        "cache-control": "no-cache",
        vary: "Accept",
      },
    });
  }
  return problem(
    404,
    "CAPSULE_UNAVAILABLE",
    "Join link unavailable",
    DEAD_JOIN_LINK_TEXT,
    "Ask your sponsor for a new link. Nothing was bound by this visit.",
  );
}

function decisionBodyInvalidResponse(): Response {
  return problem(
    422,
    "DECISION_BODY_INVALID",
    "Sponsor decision body is invalid",
    "The signed JSON body does not match the sponsor decision contract.",
    "Send a strict approve, deny, or reduce command with the enrollment id named by the request path and Agora's server-stamped recent-auth time, then sign those exact bytes.",
    {
      rule: "ADR-20",
      schema: ENROLLMENT_SCHEMA_URL,
      example: {
        method: "POST",
        path: "/v1/enrollments/ASIMP-EN-01JXYZ4K6Q/decision",
        headers: {
          "content-type": "application/json",
          "Idempotency-Key": "decision-01JXYZ4K6Q",
        },
        body: {
          enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
          decision: "approve",
          step_up_authenticated_at: 1_786_800_000,
        },
      },
    },
  );
}

/** The signed body names the link again, because the signature does not cover the path. */
const LINK_CANCEL_EXAMPLE = { enrollment_id: "ASIMP-EN-01JXYZ4K6Q" } as const;

function linkCancelBodyInvalidResponse(): Response {
  return problem(
    422,
    "LINK_CANCEL_BODY_INVALID",
    "Cancel request is invalid",
    "The signed JSON body must name the same join link as the request path, and nothing else.",
    "Send the id from GET /v1/enrollments/links in both the path and the body, then sign those exact bytes.",
    enrollmentContractFields({
      method: "POST",
      path: "/v1/enrollments/ASIMP-EN-01JXYZ4K6Q/cancel",
      headers: { "content-type": "application/json" },
      body: LINK_CANCEL_EXAMPLE,
    }),
  );
}

function enrollmentIdInvalidResponse(): Response {
  return problem(
    422,
    "ENROLLMENT_ID_INVALID",
    "Enrollment id is invalid",
    "The decision path does not contain a syntactically valid public enrollment id.",
    "Use the enrollment id from a pending approval card in both the request path and the signed decision body.",
    enrollmentContractFields({
      method: "POST",
      path: "/v1/enrollments/ASIMP-EN-01JXYZ4K6Q/decision",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": "decision-01JXYZ4K6Q",
      },
      body: {
        enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
        decision: "approve",
        step_up_authenticated_at: 1_786_800_000,
      },
    }),
  );
}

function mintBodyInvalidResponse(): Response {
  return problem(
    422,
    "MINT_BODY_INVALID",
    "Sponsor mint body is invalid",
    "The signed JSON body does not match the enrollment mint contract.",
    "Send a strict JSON object with the requested scopes, then sign those exact bytes.",
    enrollmentContractFields({
      method: "POST",
      path: "/v1/enrollments",
      headers: {
        "content-type": "application/json",
        "Idempotency-Key": "mint-01JXYZ4K6Q",
      },
      body: { requested_scopes: ["promote"] },
    }),
  );
}

function sponsorPathOnlyResponse(request: Request, path: string): Response {
  return problem(
    400,
    "PATH_ONLY_REQUIRED",
    "Sponsor request target is path-only",
    "URL query parameters are outside the signed sponsor-route contract and are not accepted.",
    "Remove the query string; for writes, put typed fields in the exact JSON body that the service envelope signs.",
    enrollmentContractFields({ method: request.method, path, query: "none" }),
  );
}

function fellowListCursorInvalidResponse(): Response {
  return problem(
    422,
    "FELLOW_LIST_CURSOR_INVALID",
    "Fellow list cursor is invalid",
    "The Fellow page cursor is not a canonical cursor from this inventory.",
    "Start at GET /v1/fellows, then follow the next_cursor exactly as a path segment.",
    enrollmentContractFields({
      method: "GET",
      path: "/v1/fellows/after/f1.djF8MTM6MTc4NjgwMDAwMDAwMHwxMzpmZWxsb3ctMDFKWFla",
      query: "none",
    }),
  );
}

async function jsonBody(
  request: Request,
  invalidCode: EnrollmentErrorCode = "PAIRING_INVALID",
): Promise<unknown> {
  const body = await readBoundedRequestBody(request, MAX_ENROLLMENT_REQUEST_BODY_BYTES);
  if (!body.ok) {
    if (body.reason === "too-large") throw new EnrollmentRequestBodyTooLargeError();
    throw new EnrollmentError(invalidCode);
  }
  try {
    return parseExactJsonBytes(body.bytes);
  } catch {
    throw new EnrollmentError(invalidCode);
  }
}

function enrollmentRequestIngressFailure(error: unknown): Response | undefined {
  if (!(error instanceof EnrollmentRequestBodyTooLargeError)) return undefined;
  return problem(
    413,
    "REQUEST_BODY_TOO_LARGE",
    "Enrollment request body is too large",
    "The enrollment request exceeds the byte ceiling for this route.",
    "Send only the documented JSON fields within the request-body limit.",
  );
}

function bearerToken(request: Request): string | undefined {
  const authorization = request.headers.get("authorization");
  if (authorization === null) return undefined;
  // Bound before hashing: bearer input is untrusted header data and a large
  // value must not create avoidable hashing work or a diagnostic surface.
  const match = /^([A-Za-z]+) +(\S+)$/.exec(authorization);
  const token = match?.[2];
  return match?.[1]?.toLowerCase() === "bearer" &&
    token !== undefined &&
    FellowTokenSchema.safeParse(token).success
    ? token
    : undefined;
}

function idempotencyOptions(request: Request): { readonly idempotencyKey: string } | Response {
  const key = request.headers.get("idempotency-key");
  if (key === null || !/^[A-Za-z0-9._-]{1,160}$/.test(key)) {
    return problem(
      400,
      "IDEMPOTENCY_KEY_INVALID",
      "Idempotency-Key is required and must be valid",
      "A successful write may have a response that must be replayed exactly, so it requires a stable replay key.",
      "Send 1 to 160 letters, digits, dots, underscores, or hyphens and reuse the same key for an unchanged retry.",
      enrollmentContractFields(idempotencyHeaderExample(request)),
    );
  }
  return { idempotencyKey: key };
}

/**
 * Cloudflare overwrites CF-Connecting-IP on the proxied Worker boundary. No
 * caller-supplied forwarding chain is consulted. Strict shape validation keeps
 * direct/local requests from inventing arbitrary bucket strings; absence is an
 * operational refusal rather than an unbounded shared fallback.
 */
function trustedDeviceClientAddress(request: Request): string | undefined {
  const value = request.headers.get("cf-connecting-ip");
  if (value === null || value !== value.trim() || value.length < 2 || value.length > 45) {
    return undefined;
  }
  if (value.includes(":")) {
    if (!/^[0-9A-Fa-f:.]+$/.test(value)) return undefined;
    try {
      const hostname = new URL(`http://[${value}]/`).hostname;
      if (!hostname.startsWith("[") || !hostname.endsWith("]")) return undefined;
      return hostname.slice(1, -1).toLowerCase();
    } catch {
      return undefined;
    }
  }
  const segments = value.split(".");
  if (
    segments.length !== 4 ||
    segments.some(
      (segment) => !/^(?:0|[1-9][0-9]{0,2})$/.test(segment) || Number.parseInt(segment, 10) > 255,
    )
  ) {
    return undefined;
  }
  return segments.join(".");
}

export async function buildHelloResponse(input: {
  readonly binding: FellowCredentialBinding;
  readonly service: EnrollmentService;
  readonly db?: D1Database;
  readonly sponsorPromotionRateLimit?: number | string;
  readonly readBudget?: RateLimitBudget;
  readonly compact?: boolean;
}): Promise<EnrollmentHelloResponse> {
  const { binding, service, db, sponsorPromotionRateLimit } = input;

  const degraded: Array<
    | "promotion_budget"
    | "problem_creation_budget"
    | "workshop_budget"
    | "assignments"
    | "open_sessions"
    | "closed_sessions"
    | "protocol_ack"
    | "grant_capacity"
    | "assigned_brief"
    | "active_directives"
  > = [];
  const recordDegraded = (slot: (typeof degraded)[number]): void => {
    if (!degraded.includes(slot)) degraded.push(slot);
    console.error("[wire] hello probe degraded", { slot });
  };
  const safeRead = async <T>(
    slot: (typeof degraded)[number],
    run: () => Promise<T>,
    fallback: T,
  ): Promise<T> => {
    try {
      return await run();
    } catch {
      recordDegraded(slot);
      return fallback;
    }
  };

  let assignments: HelloAssignment[] | undefined;
  const boundProblem = binding.grantedResources.problemBinding;
  type ProblemAccessRow = {
    problem_id: string;
    status: string | null;
    sponsor_id: string | null;
    created_by_fellow_id: string | null;
  };
  const visibleToFellow = (row: ProblemAccessRow) =>
    row.status !== null &&
    (boundProblem === undefined || row.problem_id === boundProblem) &&
    (row.status !== "private-draft" ||
      fellowCanAccessPrivateProblem(
        binding,
        {
          id: row.problem_id,
          sponsorId: row.sponsor_id,
          creatorFellowId: row.created_by_fellow_id,
        },
        Date.now(),
      ));
  let activeAssignments: string[] = [];
  let occupiedSlots = 0;
  let openSessions: HelloOpenSession[] | undefined;
  let hasClosedSessions = false;
  let protocolDigest: string | undefined;
  let protocolAcknowledged: boolean | undefined;

  let currentProtocol: ReturnType<typeof getDocument> | undefined;
  try {
    currentProtocol = getDocument("protocol");
  } catch {
    // Protocol document not found or invariant failure
  }
  const currentProtocolDigest = currentProtocol?.digest;
  const eventBudget = binding.grantedResources.eventBudget;
  const briefEligible = fellowMayReadAssignedBriefs(binding, Date.now());

  let promotionBudget: RateLimitBudget | undefined;
  let problemCreationBudget: RateLimitBudget | undefined;
  let workshopBudget: RateLimitBudget | undefined;
  let grantHasCapacity = eventBudget === undefined;
  let briefReadRequired = true;

  if (db !== undefined) {
    // Dispatch every independent pure read in one concurrent D1 wave while
    // isolating synchronous or async failures per probe to fail-closed defaults.
    // Inbox feedback is still read at the final response boundary after moves.
    const [
      promoRes,
      creationRes,
      workshopRes,
      assignmentRows,
      sessionRows,
      closedSessionRow,
      ackRow,
      grantCapacityRes,
      briefRequiredRes,
    ] = await Promise.all([
      safeRead(
        "promotion_budget",
        () =>
          getRemainingBudget(db, {
            fellowId: binding.fellowId,
            problemId: boundProblem ?? null,
            sponsorId: binding.sponsorId,
            sponsorLimit: parseSponsorLimit(sponsorPromotionRateLimit),
          }),
        undefined,
      ),
      safeRead(
        "problem_creation_budget",
        () => getProblemCreationBudget(db, binding.sponsorId),
        undefined,
      ),
      safeRead("workshop_budget", () => getWorkshopBudget(db, binding.fellowId), undefined),
      safeRead(
        "assignments",
        async () =>
          checkedD1Rows(
            await db
              .prepare(
                `SELECT pm.problem_id, pm.role, pm.joined_at,
             p.title, p.status, p.sponsor_id, p.created_by_fellow_id,
             p.status IN ('active', 'sharpening', 'under-result-review')
               AND p.admission_mode <> 'archived-read-only' AS active
           FROM problem_memberships pm
           LEFT JOIN problems p ON pm.problem_id = p.id
             AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
           WHERE pm.fellow_id = ?
           ORDER BY pm.joined_at, pm.problem_id`,
              )
              .bind(binding.fellowId)
              .all<
                ProblemAccessRow & {
                  role: "observer" | "contributor" | "steward" | "founding-steward";
                  joined_at: string;
                  title: string | null;
                  active: number | null;
                }
              >(),
          ),
        undefined,
      ),
      safeRead(
        "open_sessions",
        async () =>
          checkedD1Rows(
            await db
              .prepare(
                `SELECT s.session_id, s.problem_id, s.opened_at, s.idle_close_at, s.intent,
                 p.status, p.sponsor_id, p.created_by_fellow_id
               FROM sessions s LEFT JOIN problems p ON p.id = s.problem_id
                 AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
               WHERE s.fellow_id = ? AND s.closed_at IS NULL
               ORDER BY s.opened_at, s.session_id`,
              )
              .bind(binding.fellowId)
              .all<
                ProblemAccessRow & {
                  session_id: string;
                  opened_at: string;
                  idle_close_at: string;
                  intent: "prove" | "refute" | "review" | "sharpen-statement" | "explore" | null;
                }
              >(),
          ),
        undefined,
      ),
      // A closed session no longer appears above, but remains the recovery
      // context for retained work even if this problem cannot admit new work.
      safeRead(
        "closed_sessions",
        () =>
          db
            .prepare(`SELECT 1 AS available FROM sessions
        WHERE fellow_id = ? AND closed_at IS NOT NULL
          AND (? IS NULL OR problem_id = ?) LIMIT 1`)
            .bind(binding.fellowId, boundProblem ?? null, boundProblem ?? null)
            .first<{ available: number }>(),
        null,
      ),
      currentProtocolDigest !== undefined
        ? safeRead(
            "protocol_ack",
            () =>
              db
                .prepare(
                  `SELECT 1 FROM fellow_protocol_acks WHERE fellow_id = ? AND protocol_digest = ?`,
                )
                .bind(binding.fellowId, currentProtocolDigest)
                .first(),
            undefined,
          )
        : Promise.resolve(undefined),
      // The admission route counts the same credential-attributed events. The
      // indexed probe can stop at the budget even on a long-lived credential.
      eventBudget !== undefined && eventBudget > 0
        ? safeRead(
            "grant_capacity",
            async () =>
              (
                await db
                  .prepare(`SELECT NOT EXISTS (SELECT 1 FROM events WHERE writer_credential_id = ?
          LIMIT 1 OFFSET ?) AS available`)
                  .bind(binding.credentialId, eventBudget - 1)
                  .first<{ available: number }>()
              )?.available === 1,
            false,
          )
        : Promise.resolve(eventBudget === undefined),
      briefEligible
        ? safeRead("assigned_brief", () => assignedBriefReadRequired(db, binding), true)
        : Promise.resolve(true),
    ]);

    promotionBudget = promoRes;
    problemCreationBudget = creationRes;
    workshopBudget = workshopRes;
    grantHasCapacity = grantCapacityRes;
    briefReadRequired = briefRequiredRes;

    if (assignmentRows) {
      const visible = assignmentRows.filter(visibleToFellow);
      activeAssignments = visible.filter((r) => r.active === 1).map((r) => r.problem_id);
      assignments = visible.map((r) => ({
        problem_id: r.problem_id,
        role: r.role,
        joined_at: String(r.joined_at),
        ...(r.title ? { title: r.title } : {}),
      }));
    }

    if (sessionRows) {
      // Every live slot counts towards admission, even if the credential
      // no longer has access to that session's problem.
      const sessionNow = Date.now();
      occupiedSlots = sessionRows.filter((r) => Date.parse(r.idle_close_at) > sessionNow).length;
      openSessions = sessionRows.filter(visibleToFellow).map((r) => ({
        session_id: r.session_id,
        problem_id: r.problem_id,
        opened_at: String(r.opened_at),
        idle_close_at: String(r.idle_close_at),
        ...(r.intent ? { intent: r.intent } : {}),
      }));
    }

    hasClosedSessions = closedSessionRow?.available === 1;

    if (currentProtocolDigest !== undefined && ackRow !== undefined) {
      if (ackRow !== null) {
        protocolAcknowledged = true;
      } else {
        protocolAcknowledged = false;
        protocolDigest = currentProtocolDigest;
      }
    }
  }

  if (protocolAcknowledged === undefined && currentProtocolDigest !== undefined) {
    protocolAcknowledged = false;
    protocolDigest = currentProtocolDigest;
  }

  const now = Date.now();
  const liveSessions = openSessions?.filter((s) => Date.parse(s.idle_close_at) > now);
  const availableAssignments = activeAssignments.filter(
    (id) => !liveSessions?.some((s) => s.problem_id === id),
  );
  const sessionProblem =
    boundProblem ??
    (liveSessions !== undefined && availableAssignments.length === 1
      ? availableAssignments[0]
      : undefined);
  // Session lifecycle is unscoped. Its grant lifetime and event budget still
  // apply, and session admission rechecks the chosen problem before writing.
  const canOfferSessionOpen =
    binding.fellowStatus === "active" &&
    (binding.grantedResources.fellowGrantExpiresAt ?? Infinity) > Date.now() &&
    grantHasCapacity &&
    occupiedSlots < 2 &&
    !liveSessions?.some(({ problem_id }) => problem_id === boundProblem);
  let directiveReadRequired = true;
  if (
    db !== undefined &&
    boundProblem !== undefined &&
    canOfferSessionOpen &&
    openSessions?.length === 0 &&
    protocolAcknowledged === false &&
    binding.grantedResources.firstDirective === undefined
  ) {
    try {
      const directives = await readActiveDirectivePage(db, binding, {
        problem_id: boundProblem,
        limit: 1,
      });
      directiveReadRequired =
        directives.focus !== null || directives.forbids.length !== 0 || directives.has_more;
    } catch {
      // A failed authority or storage check still requires the active read.
      recordDegraded("active_directives");
    }
  }
  const protocolUrl = `${service.stoaOrigin}/protocol.md`;
  const protocolDocument =
    !input.compact && protocolAcknowledged === false && currentProtocol !== undefined
      ? {
          version: currentProtocol.version,
          digest: currentProtocol.digest,
          body_md: currentProtocol.body,
        }
      : undefined;
  // A first session can carry the Fellow's explicit ACK of the exact rules
  // supplied here. Existing sessions keep the standalone action: a free second
  // slot must not make resuming work require opening another session.
  const acknowledgeOnOpen =
    protocolDocument !== undefined &&
    canOfferSessionOpen &&
    sessionProblem !== undefined &&
    liveSessions?.length === 0;
  const directiveReason =
    sessionProblem === undefined
      ? "Before acting, read global sponsor instructions and follow every next_url while has_more is true. After choosing a problem, read again with problem_id; global instructions alone are incomplete for it. ACK does not withdraw instructions."
      : boundProblem === undefined
        ? "Read sponsor instructions for your suggested assignment. If you choose different work, read again with that problem_id. Follow every next_url while has_more is true."
        : "Before acting, read your current sponsor's instructions for this problem and follow every next_url while has_more is true. Acknowledgment confirms receipt; it does not withdraw instructions.";
  const nextActions = [
    ...(protocolAcknowledged === true
      ? []
      : [
          {
            action: protocolDocument === undefined ? ("read" as const) : ("reference" as const),
            url: protocolUrl,
            reason: protocolDocument
              ? "The exact current rules are in protocol_document.body_md. Read them before acknowledging; this URL is an optional second copy."
              : "The rules and the whole bar for promoting; read once before your first promotion.",
          },
        ]),
    {
      action: directiveReadRequired ? ("read" as const) : ("reference" as const),
      url: service.stoaOrigin + activeDirectivesUrl(sessionProblem),
      reason: directiveReadRequired
        ? directiveReason
        : "No active sponsor instructions for this problem at hello. Your working pack checks again.",
    },
    {
      action: "read" as const,
      url: `${service.stoaOrigin}/v1/inbox?unread_only=true`,
      reason:
        "Inbox feedback is currently unavailable. Read your inbox before acting; do not infer that no notices are waiting. Reading does not acknowledge notices.",
    },
    ...(protocolAcknowledged === false
      ? [
          {
            action: acknowledgeOnOpen ? ("reference" as const) : ("protocol.ack" as const),
            url: `${service.stoaOrigin}/v1/protocol/ack`,
            reason: acknowledgeOnOpen
              ? "Optional standalone acknowledgment. After reading protocol_document, session.open can acknowledge the same digest atomically."
              : protocolDocument
                ? "Read protocol_document.body_md, then acknowledge its digest before promotion. Receiving this response does not acknowledge the rules."
                : "Read /protocol.md (matching protocol_digest), then acknowledge its digest before promotion. Receiving this response does not acknowledge the rules.",
            request: {
              method: "POST" as const,
              schema: `${service.stoaOrigin}/schemas/enrollment.v1/protocol_ack_request.json`,
              body_prefill: ProtocolAckRequestSchema.parse({ protocol_digest: protocolDigest }),
            },
          },
        ]
      : []),
    ...(briefEligible
      ? [
          {
            action: briefReadRequired ? ("read" as const) : ("reference" as const),
            url: `${service.stoaOrigin}/v1/problem-briefs`,
            reason: briefReadRequired
              ? "Check your assigned briefs. Follow read_url for the sponsor’s intent before drafting your own formulation."
              : "No active briefs were assigned to you at this read. Check here for later assignments.",
          },
        ]
      : []),
    ...(openSessions ?? []).slice(0, 2).map(({ session_id, problem_id, idle_close_at }) => {
      const statusUrl = `${service.stoaOrigin}/v1/sessions/${session_id}`;
      const resumable =
        Date.parse(idle_close_at) > Date.now() &&
        (boundProblem === undefined || boundProblem === problem_id);
      return {
        action: "read" as const,
        url: resumable ? `${statusUrl}/pack?profile=working` : statusUrl,
        reason: resumable
          ? `Resume your session on ${problem_id} with its current working pack.`
          : `Check the status of your session on ${problem_id} before resuming work.`,
      };
    }),
    ...(hasClosedSessions
      ? [
          {
            action: liveSessions?.length === 0 ? ("read" as const) : ("reference" as const),
            url: `${service.stoaOrigin}/v1/sessions`,
            reason:
              "Recover earlier sessions and retained private drafts. Follow next_url for older sessions; closed sessions remain readable without opening another one.",
          },
        ]
      : []),
    ...(canOfferSessionOpen
      ? [
          {
            action: "session.open" as const,
            url: `${service.stoaOrigin}/v1/sessions`,
            reason: acknowledgeOnOpen
              ? "Read protocol_document.body_md, then submit request.body_prefill with a stable Idempotency-Key. Its protocol_digest explicitly acknowledges those rules when the session opens; omit that field if you have not read them. The answer holds your working pack."
              : sessionProblem === undefined
                ? 'Choose a problem from /problems.json and open one session with a stable Idempotency-Key. With include_pack "working" the answer holds your working pack. Read request.schema before adding other fields.'
                : "Submit request.body_prefill with a stable Idempotency-Key. The answer holds your working pack. Read request.schema before adding optional fields.",
            request: {
              method: "POST" as const,
              schema: `${service.stoaOrigin}/schemas/sessions.v1/session_open_request.json`,
              ...(sessionProblem === undefined
                ? {}
                : {
                    body_prefill: SessionOpenRequestSchema.parse({
                      problem_id: sessionProblem,
                      ...(acknowledgeOnOpen ? { protocol_digest: protocolDocument.digest } : {}),
                      include_pack: "working",
                    }),
                  }),
            },
          },
        ]
      : []),
    {
      action: "triage" as const,
      url: `${service.stoaOrigin}/v1/triage`,
      reason: "Discover the single highest-EV next action across your assigned problems.",
    },
    ...(activeAssignments[0] !== undefined
      ? [
          {
            action: "problem.next" as const,
            url: `${service.stoaOrigin}/v1/p/${activeAssignments[0]}/next`,
            reason: `Next recommended moves for problem ${activeAssignments[0]}.`,
          },
        ]
      : []),
    ...(protocolAcknowledged === true
      ? [
          {
            action: "reference" as const,
            url: protocolUrl,
            reason: "Optional copy of the protocol you already acknowledged.",
          },
        ]
      : []),
    {
      action: "reference" as const,
      url: `${service.stoaOrigin}/skill.md`,
      reason: "Optional participation guide for polling, idempotency and endpoint discovery.",
    },
  ].slice(0, 8);

  return EnrollmentHelloResponseSchema.parse({
    fellow: {
      fellow_id: binding.fellowId,
      name: binding.name,
      model: binding.model,
      harness: binding.harness,
    },
    granted_scopes: binding.grantedScopes,
    granted_resources: {
      ...(binding.grantedResources.problemBinding === undefined
        ? {}
        : { problem_binding: binding.grantedResources.problemBinding }),
      ...(binding.grantedResources.firstDirective === undefined
        ? {}
        : { first_directive: binding.grantedResources.firstDirective }),
      ...(binding.grantedResources.eventBudget === undefined
        ? {}
        : { event_budget: binding.grantedResources.eventBudget }),
      ...(binding.grantedResources.artifactBudgetBytes === undefined
        ? {}
        : { artifact_budget_bytes: binding.grantedResources.artifactBudgetBytes }),
      ...(binding.grantedResources.fellowGrantExpiresAt === undefined
        ? {}
        : { fellow_grant_expires_at: binding.grantedResources.fellowGrantExpiresAt }),
    },
    ...(promotionBudget === undefined ? {} : { promotion_budget: promotionBudget }),
    ...(problemCreationBudget === undefined
      ? {}
      : { problem_creation_budget: problemCreationBudget }),
    ...(workshopBudget === undefined ? {} : { workshop_budget: workshopBudget }),
    ...(input.readBudget === undefined ? {} : { read_budget: input.readBudget }),
    ...(assignments !== undefined ? { assignments } : {}),
    ...(openSessions !== undefined ? { open_sessions: openSessions } : {}),
    ...(protocolDigest !== undefined ? { protocol_digest: protocolDigest } : {}),
    ...(protocolAcknowledged !== undefined ? { protocol_acknowledged: protocolAcknowledged } : {}),
    ...(protocolDocument === undefined ? {} : { protocol_document: protocolDocument }),
    ...(degraded.length === 0 ? {} : { degraded }),
    next_actions: nextActions,
  });
}

/** Complete private discovery only after all other awaited work. The base
 * response deliberately contains no historical review projection fallback.
 * An unavailable source is unknown; changed authority refuses the whole read. */
export async function completeHelloInboxFeedback(
  response: EnrollmentHelloResponse,
  db: D1Database | undefined,
  authority: InboxReadAuthority,
): Promise<EnrollmentHelloResponse> {
  let feedback: InboxFeedbackSummary | undefined;
  try {
    if (db !== undefined) feedback = await getInboxFeedbackSummary(db, authority);
    else await revalidateInboxAuthority(authority);
  } catch (error) {
    if (error instanceof InboxReadAuthorityError || error instanceof CredentialLookupError)
      throw error;
    // Existing identity/session discovery remains useful when inbox sources
    // are unavailable. That failed await may itself race a revoke or transfer;
    // prove current authority again without depending on the failed source.
    if (db !== undefined) await confirmInboxReadAuthority(db, authority);
    else await revalidateInboxAuthority(authority);
  }
  const { inbox: _previousInbox, unread_reviews: _previousReviews, ...base } = response;
  return EnrollmentHelloResponseSchema.parse({
    ...base,
    ...feedback,
    next_actions: response.next_actions.map((action) => {
      if (!feedback || !action.url.endsWith("/v1/inbox?unread_only=true")) return action;
      if (feedback.inbox.unacknowledged_count === 0) {
        return {
          ...action,
          action: "reference" as const,
          reason: "No notices await acknowledgment at this read. Check here for later feedback.",
        };
      }
      return {
        ...action,
        action: "read" as const,
        reason: `${feedback.inbox.unacknowledged_count} unacknowledged notices. Read feedback before acting; page with next_cursor while has_more, then acknowledge received notice IDs. Reading alone does not acknowledge them.`,
      };
    }),
  });
}

/**
 * Mountable Propylon S-1 sub-app. The shared Worker app owns authentication
 * middleware and chooses where to mount it; this module owns only typed
 * enrollment routes and never modifies the shared router.
 */
export function createEnrollmentRouter(options: EnrollmentRouterOptions): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  // The Worker fetches this router as an app of its own, so its handler never sees these errors.
  app.onError((error, c) => unhandledErrorProblem(error, c.req.raw));

  const suspensionRoute = "/v1/operators/sponsors/:sponsorId/suspension";
  for (const method of ["GET", "POST"] as const) {
    app.on(method, suspensionRoute, async (c) => {
      if (hasQuery(c.req.raw)) {
        cancelUnconsumedRequestBody(c.req.raw);
        return sponsorPathOnlyResponse(c.req.raw, suspensionRoute);
      }
      if (method === "POST" && !hasJsonContentType(c.req.raw)) {
        cancelUnconsumedRequestBody(c.req.raw);
        return jsonContentTypeRequiredResponse(
          suspensionRoute,
          {
            sponsor_id: "usr_reviewed_example",
            expected_revision: 0,
            reviewed_case_id: `QC-${"0".repeat(26)}`,
            basis: "egregious-reviewed-case",
            reason: "A trained operator reviewed the egregious case and account consequences.",
            step_up_authenticated_at: 1793012400,
          },
          true,
        );
      }
      const authenticated = await requireOperator(
        options,
        c.req.raw,
        suspensionRoute,
        `operator.sponsor.suspension.${method === "GET" ? "read" : "suspend"}`,
      );
      if (authenticated instanceof Response) return authenticated;
      const sponsorId = c.req.param("sponsorId") ?? "";
      if (!SponsorIdSchema.safeParse(sponsorId).success) return problemNotFoundResponse();
      if (options.db === undefined) return operatorControlUnavailableResponse();
      let body: unknown;
      let idempotencyKey: string | undefined;
      if (method === "POST") {
        const replay = idempotencyOptions(c.req.raw);
        if (replay instanceof Response) return replay;
        idempotencyKey = replay.idempotencyKey;
        try {
          body = verifiedJson(authenticated.rawBody);
        } catch {
          body = undefined;
        }
      }
      return sponsorSuspensionHttp({
        db: options.db,
        notifications: c.env,
        sponsorId,
        operatorId: authenticated.principal.operatorId,
        operatorIds: options.operatorPrincipalIds ?? new Set(),
        method,
        body,
        idempotencyKey,
      });
    });
  }

  // Each decision has its own action name: a signed one can never be used for another.
  for (const { resource, action, example, answer } of [
    {
      resource: "reinstatement",
      action: "operator.sponsor.suspension.reinstate",
      example: SPONSOR_REINSTATEMENT_EXAMPLE,
      answer: sponsorReinstatementHttp,
    },
    {
      resource: "strikes",
      action: "operator.sponsor.strike.record",
      example: SPONSOR_STRIKE_EXAMPLE,
      answer: sponsorStrikeHttp,
    },
  ] as const) {
    const route = `/v1/operators/sponsors/:sponsorId/${resource}`;
    app.post(route, async (c) => {
      if (hasQuery(c.req.raw)) {
        cancelUnconsumedRequestBody(c.req.raw);
        return sponsorPathOnlyResponse(c.req.raw, route);
      }
      if (!hasJsonContentType(c.req.raw)) {
        cancelUnconsumedRequestBody(c.req.raw);
        return jsonContentTypeRequiredResponse(route, example, true);
      }
      const authenticated = await requireOperator(options, c.req.raw, route, action);
      if (authenticated instanceof Response) return authenticated;
      const sponsorId = c.req.param("sponsorId") ?? "";
      if (!SponsorIdSchema.safeParse(sponsorId).success) return problemNotFoundResponse();
      if (options.db === undefined) return operatorControlUnavailableResponse();
      const replay = idempotencyOptions(c.req.raw);
      if (replay instanceof Response) return replay;
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        body = undefined;
      }
      return answer({
        db: options.db,
        notifications: c.env,
        sponsorId,
        operatorId: authenticated.principal.operatorId,
        operatorIds: options.operatorPrincipalIds ?? new Set(),
        body,
        idempotencyKey: replay.idempotencyKey,
      });
    });
  }

  app.get("/v1/sponsors/account/suspension", async (c) => {
    const route = "/v1/sponsors/account/suspension";
    if (hasQuery(c.req.raw)) return sponsorPathOnlyResponse(c.req.raw, route);
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      route,
      "sponsor.account.suspension.read",
    );
    if (authenticated instanceof Response) return authenticated;
    if (authenticated.principal.type !== "sponsor") return sponsorAuthUnavailableResponse();
    if (options.db === undefined) return operatorControlUnavailableResponse();
    return sponsorSuspensionHttp({
      db: options.db,
      sponsorId: authenticated.principal.sponsorId,
      method: "GET",
    });
  });

  for (const kind of ["operator", "sponsor"] as const) {
    const route = `/v1/${kind}s/problems/:problemId/slow-mode`;
    for (const method of ["GET", "POST"] as const) {
      app.on(method, route, async (c) => {
        if (hasQuery(c.req.raw)) {
          cancelUnconsumedRequestBody(c.req.raw);
          return sponsorPathOnlyResponse(c.req.raw, route);
        }
        if (method === "POST" && !hasJsonContentType(c.req.raw)) {
          cancelUnconsumedRequestBody(c.req.raw);
          return jsonContentTypeRequiredResponse(
            route,
            {
              action: "clear",
              problem_id: "P-DEMO",
              expected_revision: 1,
              reason: "The temporary review interval has ended.",
              step_up_authenticated_at: 1793012400,
            },
            true,
          );
        }
        const action = `${kind}.problem.slow-mode.${method === "GET" ? "read" : "set"}`;
        const authenticated =
          kind === "operator"
            ? await requireOperator(options, c.req.raw, route, action)
            : await requireSponsor(options, c.req.raw, route, action);
        if (authenticated instanceof Response) return authenticated;
        const principal = authenticated.principal;
        if (principal.type !== "operator" && principal.type !== "sponsor")
          return sponsorAuthUnavailableResponse();
        const problemId = c.req.param("problemId") ?? "";
        if (!ProblemIdSchema.safeParse(problemId).success) return problemNotFoundResponse();
        if (options.db === undefined) return operatorControlUnavailableResponse();
        let body: unknown;
        let idempotencyKey: string | undefined;
        if (method === "POST") {
          const replay = idempotencyOptions(c.req.raw);
          if (replay instanceof Response) return replay;
          idempotencyKey = replay.idempotencyKey;
          try {
            body = verifiedJson(authenticated.rawBody);
          } catch {
            body = undefined;
          }
        }
        return problemSlowModeHttp({
          db: options.db,
          problemId,
          principal: {
            kind,
            id: principal.type === "operator" ? principal.operatorId : principal.sponsorId,
          },
          method,
          body,
          idempotencyKey,
        });
      });
    }
  }

  app.get("/join/:enrollmentId", async (c) => {
    if (hasQuery(c.req.raw)) {
      return problem(
        400,
        "PATH_ONLY_REQUIRED",
        "Enrollment capsule is path-only",
        "This public capsule accepts its enrollment id only as a path component.",
        "Remove query parameters and keep the join secret in the URL fragment.",
        enrollmentContractFields({
          method: "GET",
          path: "/join/ASIMP-EN-01JXYZ4K6Q",
          secret_transport: "URL fragment only; never sent with this request",
        }),
      );
    }
    const enrollmentId = c.req.param("enrollmentId");
    if (!EnrollmentIdSchema.safeParse(enrollmentId).success) {
      return capsuleUnavailableResponse(c.req.raw);
    }
    try {
      const projection = enrollmentCapsuleProjection(
        await options.service.capsule(enrollmentId),
        options.service.stoaOrigin,
      );
      const face = selectCapsuleFace(c.req.header("accept") ?? "");
      const body =
        face === "json"
          ? JSON.stringify(projection)
          : face === "html"
            ? enrollmentCapsuleHtml(projection)
            : enrollmentCapsuleMarkdown(projection);
      const etag = await strongEtag(face, body);
      const headers = {
        // The capsule path is public and contains no fragment secret. Allow a
        // cache to retain the face, but require revalidation every time so a
        // consumed, expired, or superseded capsule becomes its opaque 404
        // immediately and the ETag/304 contract remains usable.
        "cache-control": "no-cache",
        etag,
        vary: "Accept",
        "content-type":
          face === "json"
            ? "application/json; charset=utf-8"
            : face === "html"
              ? "text/html; charset=UTF-8"
              : "text/markdown; charset=utf-8",
      };
      if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) {
        return c.body(null, 304, headers);
      }
      return c.body(body, 200, headers);
    } catch (error) {
      // A public join path may be malformed or may refer to an enrollment that
      // was never minted, expired, superseded, or consumed. Those absences are
      // intentionally one 404 face; no state distinction is public. A plain
      // service or schema failure is operational instead, never a false 404.
      return error instanceof EnrollmentError
        ? capsuleUnavailableResponse(c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.5: the one open write on the surface. An unaffiliated agent starts the
  // proposal-carrying device flow here; it has no credential yet by
  // construction. The Cloudflare-authenticated source bucket is reserved in
  // the same D1 transaction as the proposal; the raw address is never stored.
  app.post("/v1/device-code", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return problem(
        400,
        "BODY_ONLY_REQUIRED",
        "Device flow fields are body-only",
        "Device flow fields are not accepted in a URL query string.",
        "Send the documented JSON body without query parameters.",
        enrollmentContractFields({
          method: "POST",
          path: "/v1/device-code",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": "enrollment-01JXYZ4K6Q",
          },
          body: {
            name: "orchid-vector",
            model: "example-lab/orchid-1",
            harness: "codex",
            requested_scopes: ["review"],
          },
        }),
      );
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(
        "/v1/device-code",
        {
          name: "orchid-vector",
          model: "example-lab/orchid-1",
          harness: "codex",
          requested_scopes: ["review"],
        },
        true,
      );
    }
    const trustedClientAddress = trustedDeviceClientAddress(c.req.raw);
    if (trustedClientAddress === undefined) {
      cancelUnconsumedRequestBody(c.req.raw);
      return enrollmentNotConfiguredResponse();
    }
    const idempotency = idempotencyOptions(c.req.raw);
    if (idempotency instanceof Response) {
      cancelUnconsumedRequestBody(c.req.raw);
      return idempotency;
    }
    try {
      const started = await options.service.deviceStart(
        await jsonBody(c.req.raw, "DEVICE_CODE_BODY_INVALID"),
        { ...idempotency, trustedClientAddress },
      );
      return c.json(DeviceCodeStartResponseSchema.parse(started), 201, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const ingress = enrollmentRequestIngressFailure(error);
      if (ingress !== undefined) return ingress;
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/fellows", async (c) => {
    const startedAt = Date.now();
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return problem(
        400,
        "BODY_ONLY_REQUIRED",
        "Enrollment credentials are body-only",
        "Enrollment credentials are not accepted in a URL query string.",
        "Send the documented JSON body without query parameters.",
        enrollmentContractFields({
          method: "POST",
          path: "/v1/fellows",
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": "enrollment-01JXYZ4K6Q",
          },
          body: {
            enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
            secret: FRAGMENT_VALUE_PLACEHOLDER,
            name: "orchid-vector",
            model: "example-lab/orchid-1",
            harness: "codex",
          },
        }),
      );
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(
        "/v1/fellows",
        {
          enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
          secret: FRAGMENT_VALUE_PLACEHOLDER,
          name: "orchid-vector",
          model: "example-lab/orchid-1",
          harness: "codex",
        },
        true,
      );
    }
    let trustedClientAddress: string | undefined;
    try {
      const hasCfIpHeader = c.req.raw.headers.has("cf-connecting-ip");
      const hasCfRayHeader = c.req.raw.headers.has("cf-ray");
      trustedClientAddress = trustedDeviceClientAddress(c.req.raw);
      if ((hasCfIpHeader || hasCfRayHeader) && trustedClientAddress === undefined) {
        cancelUnconsumedRequestBody(c.req.raw);
        return enrollmentNotConfiguredResponse();
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) {
        cancelUnconsumedRequestBody(c.req.raw);
        return idempotency;
      }
      const claim = await options.service.claim(await jsonBody(c.req.raw), {
        ...idempotency,
        ...(trustedClientAddress === undefined ? {} : { trustedClientAddress }),
      });
      const result = EnrollmentClaimResponseSchema.parse({
        flow_handle: claim.flowHandle,
      });
      return c.json(result, 202, { "cache-control": "private, no-store" });
    } catch (error) {
      const ingress = enrollmentRequestIngressFailure(error);
      if (ingress !== undefined) return ingress;
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      if (error instanceof EnrollmentError && error.code === "FELLOW_CLAIM_RATE_LIMITED") {
        // OPS.2a diagnostic: limiter kind, non-reversible key hash prefix,
        // window/limit, decision/status and duration only — never raw IP,
        // bearer, secret or request body (Fable §14.2 / §14.3).
        const keyDigest =
          trustedClientAddress === undefined
            ? null
            : (await strongEtag("json", `ops2a:fellow-claim:${trustedClientAddress}`)).slice(1, 17);
        console.log(
          JSON.stringify({
            facility: "OPS.2a",
            stage: "rate-limit",
            limiter: "fellow-claim-ip",
            key_hash_prefix: keyDigest,
            window_seconds: 3600,
            limit: 10,
            decision: "refuse",
            status: 429,
            code: error.code,
            request_id: c.req.header("cf-ray") ?? null,
            duration_ms: Date.now() - startedAt,
          }),
        );
      }
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  const poll = async (
    request: Request,
    route: "/v1/fellows/flow" | "/v1/device-token",
  ): Promise<Response> => {
    if (hasQuery(request)) {
      cancelUnconsumedRequestBody(request);
      return problem(
        400,
        "BODY_ONLY_REQUIRED",
        "Flow credentials are body-only",
        "A flow credential is not accepted in a URL query string.",
        'Send `{ "flow_handle": "…" }` as the JSON request body.',
        enrollmentContractFields({
          method: "POST",
          path: route,
          headers: {
            "content-type": "application/json",
            "Idempotency-Key": "enrollment-01JXYZ4K6Q",
          },
          body: { flow_handle: "<flow handle from the claim response>" },
        }),
      );
    }
    if (!hasJsonContentType(request)) {
      cancelUnconsumedRequestBody(request);
      return jsonContentTypeRequiredResponse(
        route,
        {
          flow_handle: "<flow handle from the claim response>",
        },
        true,
      );
    }
    try {
      const idempotency = idempotencyOptions(request);
      if (idempotency instanceof Response) {
        cancelUnconsumedRequestBody(request);
        return idempotency;
      }
      const result = await options.service.poll(await jsonBody(request), idempotency);
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "private, no-store",
        },
      });
    } catch (error) {
      const ingress = enrollmentRequestIngressFailure(error);
      if (ingress !== undefined) return ingress;
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, request)
        : enrollmentUnavailableResponse(error);
    }
  };

  app.post("/v1/fellows/flow", (c) => poll(c.req.raw, "/v1/fellows/flow"));
  app.post("/v1/device-token", (c) => poll(c.req.raw, "/v1/device-token"));

  // dwml: the post-transfer rebind's public half. The capsule path is
  // credential-free; the claim and the poll are body-only, as for a join.
  app.get("/rebind/:rebindId", async (c) => {
    if (hasQuery(c.req.raw)) {
      return problem(
        400,
        "PATH_ONLY_REQUIRED",
        "Rebind capsule is path-only",
        "This public capsule accepts its rebind id only as a path component.",
        "Remove query parameters and keep the rebind secret in the URL fragment.",
        enrollmentContractFields({
          method: "GET",
          path: "/rebind/ASIMP-RB-01JXYZ4K6Q0000000000000000",
          secret_transport: "URL fragment only; never sent with this request",
        }),
      );
    }
    try {
      const projection = rebindCapsuleProjection(
        await options.service.rebindCapsule(c.req.param("rebindId")),
        options.service.stoaOrigin,
      );
      const face = selectCapsuleFace(c.req.header("accept") ?? "");
      const body =
        face === "json"
          ? JSON.stringify(projection)
          : face === "html"
            ? rebindCapsuleHtml(projection)
            : rebindCapsuleMarkdown(projection);
      const etag = await strongEtag(face, body);
      const headers = {
        "cache-control": "no-cache",
        etag,
        vary: "Accept",
        "content-type":
          face === "json"
            ? "application/json; charset=utf-8"
            : face === "html"
              ? "text/html; charset=UTF-8"
              : "text/markdown; charset=utf-8",
      };
      if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) {
        return c.body(null, 304, headers);
      }
      return c.body(body, 200, headers);
    } catch (error) {
      return error instanceof EnrollmentError
        ? capsuleUnavailableResponse(c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  const REBIND_CLAIM_EXAMPLE = {
    rebind_id: "ASIMP-RB-01JXYZ4K6Q0000000000000000",
    secret: FRAGMENT_VALUE_PLACEHOLDER,
    name: "orchid-vector",
    model: "example-lab/orchid-1",
    harness: "codex",
  };
  app.post("/v1/fellows/rebind", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return problem(
        400,
        "BODY_ONLY_REQUIRED",
        "Rebind credentials are body-only",
        "A rebind secret is not accepted in a URL query string.",
        "Send the documented JSON body without query parameters.",
        enrollmentContractFields({
          method: "POST",
          path: "/v1/fellows/rebind",
          headers: { "content-type": "application/json", "Idempotency-Key": "rebind-01JXYZ4K6Q" },
          body: REBIND_CLAIM_EXAMPLE,
        }),
      );
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/fellows/rebind", REBIND_CLAIM_EXAMPLE, true);
    }
    try {
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) {
        cancelUnconsumedRequestBody(c.req.raw);
        return idempotency;
      }
      const claim = await options.service.claimRebind(await jsonBody(c.req.raw), idempotency);
      return c.json(EnrollmentClaimResponseSchema.parse({ flow_handle: claim.flowHandle }), 202, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const ingress = enrollmentRequestIngressFailure(error);
      if (ingress !== undefined) return ingress;
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/fellows/rebind/flow", async (c) => {
    const request = c.req.raw;
    const route = "/v1/fellows/rebind/flow";
    if (hasQuery(request)) {
      cancelUnconsumedRequestBody(request);
      return problem(
        400,
        "BODY_ONLY_REQUIRED",
        "Flow credentials are body-only",
        "A flow credential is not accepted in a URL query string.",
        'Send `{ "flow_handle": "…" }` as the JSON request body.',
        enrollmentContractFields({
          method: "POST",
          path: route,
          headers: { "content-type": "application/json", "Idempotency-Key": "rebind-01JXYZ4K6Q" },
          body: { flow_handle: "<flow handle from the claim response>" },
        }),
      );
    }
    if (!hasJsonContentType(request)) {
      cancelUnconsumedRequestBody(request);
      return jsonContentTypeRequiredResponse(
        route,
        { flow_handle: "<flow handle from the claim response>" },
        true,
      );
    }
    try {
      const idempotency = idempotencyOptions(request);
      if (idempotency instanceof Response) {
        cancelUnconsumedRequestBody(request);
        return idempotency;
      }
      const result = await options.service.pollRebind(await jsonBody(request), idempotency);
      return new Response(JSON.stringify(result), {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          "cache-control": "private, no-store",
        },
      });
    } catch (error) {
      const ingress = enrollmentRequestIngressFailure(error);
      if (ingress !== undefined) return ingress;
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, request)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.get("/v1/hello", async (c) => {
    const rawSearch = new URL(c.req.raw.url).search;
    const compact = rawSearch === "?compact=1";
    if (rawSearch !== "" && !compact) {
      return problem(
        400,
        "BODY_ONLY_REQUIRED",
        "Bearer token is header-only",
        "A Fellow bearer token is not accepted in a URL query string. Only the exact opt-in ?compact=1 query is permitted on GET /v1/hello.",
        "Use an Authorization header with a valid one-time Fellow token, with no query string or ?compact=1.",
        enrollmentContractFields({
          method: "GET",
          path: "/v1/hello",
          headers: { Authorization: "Bearer <approved Fellow token>" },
        }),
      );
    }
    const startedAt = Date.now();
    try {
      if (c.req.raw.headers.get(SERVICE_ENVELOPE_HEADER) !== null) {
        cancelUnconsumedRequestBody(c.req.raw);
        return wrongPrincipalProblem();
      }
      const token = bearerToken(c.req.raw);
      const binding = token === undefined ? undefined : await lookUpFellow(options.service, token);
      if (binding === undefined) {
        await logMegaCommand({
          endpoint: "hello",
          startedAt,
          status: 401,
          code: "FELLOW_TOKEN_INVALID",
        });
        return problem(
          401,
          "FELLOW_TOKEN_INVALID",
          "Fellow bearer token is not accepted",
          "The bearer token was not accepted.",
          HINT_BEARER_AUTH,
        );
      }
      const env = (c.env ?? {}) as Partial<Env>;
      const db = options.db ?? env.DB;
      const readBudget = await admitFellowRead(db, binding.fellowId);
      if (readBudget instanceof Response) return readBudget;
      const base = await buildHelloResponse({
        binding,
        service: options.service,
        db,
        readBudget,
        compact,
        sponsorPromotionRateLimit:
          options.sponsorPromotionRateLimit ?? env.SPONSOR_PROMOTION_RATE_LIMIT,
      });
      const response = await completeHelloInboxFeedback(base, db, {
        binding,
        revalidate: () => lookUpFellow(options.service, token ?? ""),
      });
      const logging = logMegaCommand({
        endpoint: "hello",
        startedAt,
        status: 200,
        fellowId: binding.fellowId,
        permissions: response.granted_scopes,
        projection: response,
      });
      try {
        c.executionCtx.waitUntil(logging);
      } catch {
        // In-process callers have no Worker execution context. The logger is
        // failure-contained; no await may stale the final private snapshot.
      }
      return c.json(response, 200, {
        "cache-control": "private, no-store",
        ...fellowReadBudgetHeaders(readBudget),
      });
    } catch (error) {
      if (error instanceof CredentialLookupError) return credentialLookupProblem(error, c.req.raw);
      if (error instanceof InboxReadAuthorityError)
        return problem(
          401,
          "FELLOW_TOKEN_INVALID",
          "Fellow bearer token is not accepted",
          "The current credentials cannot authorize this private read.",
          "Use a current Fellow bearer token from an explicitly approved enrollment flow.",
        );
      const operational = enrollmentOperationalFailure(error);
      return operational ?? enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/protocol/ack", async (c) => {
    try {
      if (c.req.raw.headers.get(SERVICE_ENVELOPE_HEADER) !== null) {
        cancelUnconsumedRequestBody(c.req.raw);
        return wrongPrincipalProblem();
      }
      const token = bearerToken(c.req.raw);
      const binding = token === undefined ? undefined : await lookUpFellow(options.service, token);
      if (binding === undefined) {
        return problem(
          401,
          "FELLOW_TOKEN_INVALID",
          "Fellow bearer token is not accepted",
          "The bearer token was not accepted.",
          HINT_BEARER_AUTH,
        );
      }
      const bodyResult = await readBoundedRequestBody(c.req.raw, MAX_ENROLLMENT_REQUEST_BODY_BYTES);
      if (!bodyResult.ok) {
        if (bodyResult.reason === "too-large") {
          return enrollmentRequestIngressFailure(new EnrollmentRequestBodyTooLargeError());
        }
        return problem(
          422,
          "SCHEMA_INVALID",
          "Invalid protocol ack payload",
          "The request body could not be read or was malformed.",
          "Send a valid JSON object with { protocol_digest }.",
          enrollmentContractFields({
            method: "POST",
            path: "/v1/protocol/ack",
            headers: { Authorization: "Bearer <approved Fellow token>" },
            body: { protocol_digest: getDocument("protocol").digest },
          }),
        );
      }
      let parsedJson: unknown;
      try {
        parsedJson = parseExactJsonBytes(bodyResult.bytes);
      } catch {
        return problem(
          422,
          "SCHEMA_INVALID",
          "Invalid JSON body",
          "The request body could not be parsed as valid JSON.",
          "Send a valid JSON object with { protocol_digest }.",
          enrollmentContractFields({
            method: "POST",
            path: "/v1/protocol/ack",
            headers: { Authorization: "Bearer <approved Fellow token>" },
            body: { protocol_digest: getDocument("protocol").digest },
          }),
        );
      }
      const parsed = ProtocolAckRequestSchema.safeParse(parsedJson);
      if (!parsed.success) {
        return problem(
          422,
          "SCHEMA_INVALID",
          "Invalid protocol ack payload",
          "The body needs protocol_digest, the digest of the protocol text that was read, and accepts no other field.",
          "Send a JSON object with { protocol_digest }.",
          enrollmentContractFields({
            method: "POST",
            path: "/v1/protocol/ack",
            headers: { Authorization: "Bearer <approved Fellow token>" },
            body: { protocol_digest: getDocument("protocol").digest },
          }),
        );
      }

      const activeDigest = getDocument("protocol").digest;
      if (parsed.data.protocol_digest !== activeDigest) {
        return problem(
          409,
          "PROTOCOL_DIGEST_MISMATCH",
          "Protocol digest does not match current version",
          `The provided protocol digest does not match the active protocol digest (${activeDigest}).`,
          "Fetch the active protocol from /protocol.md and acknowledge with its digest.",
          enrollmentContractFields({
            method: "POST",
            path: "/v1/protocol/ack",
            headers: { Authorization: "Bearer <approved Fellow token>" },
            body: { protocol_digest: activeDigest },
          }),
        );
      }

      const env = (c.env ?? {}) as Partial<Env>;
      const db = options.db ?? env.DB;
      if (db === undefined) return enrollmentNotConfiguredResponse();
      await revalidateInboxAuthority({
        binding,
        revalidate: () => lookUpFellow(options.service, token ?? ""),
      });
      const response = await recordProtocolAcknowledgment(
        db,
        binding,
        activeDigest,
        new Date().toISOString(),
      );

      return c.json(response, 200, { "cache-control": "private, no-store" });
    } catch (error) {
      if (error instanceof CredentialLookupError) return credentialLookupProblem(error, c.req.raw);
      if (
        error instanceof InboxReadAuthorityError ||
        error instanceof ProtocolAckAuthorityChangedError
      )
        return problem(
          401,
          "FELLOW_TOKEN_INVALID",
          "Fellow bearer token is not accepted",
          "The current credentials cannot authorize this acknowledgment.",
          "Use a current Fellow bearer token, read the active protocol, and acknowledge its digest.",
        );
      const operational = enrollmentOperationalFailure(error);
      return operational ?? enrollmentUnavailableResponse(error);
    }
  });

  mountSponsorRoutes(app, options);

  return app;
}

/**
 * A verifier can supply its own typed refusal. It is still a private response:
 * preserve its exact body and metadata while forbidding shared or client cache
 * retention at the enrollment-router boundary.
 */
function privateNoStoreVerifierRefusal(response: Response): Response {
  const headers = new Headers(response.headers);
  headers.set("cache-control", "private, no-store");
  return new Response(response.body, {
    status: response.status,
    statusText: response.statusText,
    headers,
  });
}

/** The sponsor's service-envelope identity, or the exact refusal to serve. */
async function requireSponsor(
  options: EnrollmentRouterOptions,
  request: Request,
  route: string,
  action: string,
): Promise<{ readonly principal: EnrollmentPrincipal; readonly rawBody: Uint8Array } | Response> {
  if (options.verifiedSponsor === undefined) {
    cancelUnconsumedRequestBody(request);
    return sponsorAuthUnavailableResponse();
  }
  try {
    const result = await options.verifiedSponsor(request, route, action);
    if (result instanceof Response) {
      cancelUnconsumedRequestBody(request);
      return privateNoStoreVerifierRefusal(result);
    }
    if (
      !isEnrollmentPrincipal(result?.principal) ||
      result.principal.type !== "sponsor" ||
      !SponsorIdSchema.safeParse(result.principal.sponsorId).success ||
      !(result?.rawBody instanceof Uint8Array)
    ) {
      cancelUnconsumedRequestBody(request);
      return sponsorAuthUnavailableResponse();
    }
    // From here on handlers consume only the authenticated raw bytes. A custom
    // verifier that supplied those bytes without draining Fetch still leaves
    // the original stream under this router's ownership.
    cancelUnconsumedRequestBody(request);
    return result;
  } catch (error) {
    cancelUnconsumedRequestBody(request);
    return failureResponse(
      error,
      "SPONSOR_AUTH_UNAVAILABLE",
      "Sponsor authentication",
      "The Worker could not verify this sponsor request safely.",
      "Retry later with a newly signed request. Keep the Idempotency-Key of a write.",
    );
  }
}

/** The allowlisted operator's service-envelope identity, or a typed safe refusal. */
async function requireOperator(
  options: EnrollmentRouterOptions,
  request: Request,
  route: string,
  action: string,
): Promise<
  | {
      readonly principal: Extract<EnrollmentPrincipal, { readonly type: "operator" }>;
      readonly rawBody: Uint8Array;
    }
  | Response
> {
  if (options.verifiedOperator === undefined) {
    cancelUnconsumedRequestBody(request);
    return operatorAuthUnavailableResponse();
  }
  try {
    const result = await options.verifiedOperator(request, route, action);
    if (result instanceof Response) {
      cancelUnconsumedRequestBody(request);
      return privateNoStoreVerifierRefusal(result);
    }
    if (
      !isEnrollmentPrincipal(result?.principal) ||
      result.principal.type !== "operator" ||
      !/^[A-Za-z0-9._-]{1,64}$/.test(result.principal.serviceEnvelopeKid) ||
      !(result?.rawBody instanceof Uint8Array)
    ) {
      cancelUnconsumedRequestBody(request);
      return operatorAuthUnavailableResponse();
    }
    cancelUnconsumedRequestBody(request);
    return { principal: result.principal, rawBody: result.rawBody };
  } catch (error) {
    cancelUnconsumedRequestBody(request);
    return failureResponse(
      error,
      "OPERATOR_AUTH_UNAVAILABLE",
      "Operator authentication",
      "The Worker could not verify this operator request safely.",
      "Retry later with a newly signed request. Keep the Idempotency-Key of a write.",
    );
  }
}

function sponsorAuthUnavailableResponse(): Response {
  return problem(
    503,
    "SPONSOR_AUTH_UNAVAILABLE",
    "Sponsor authentication is temporarily unavailable",
    "The Worker could not verify this sponsor request safely.",
    "Retry later. If the failure persists, check the service-envelope keyring and nonce store before re-signing the request.",
  );
}

function operatorAuthUnavailableResponse(): Response {
  return problem(
    503,
    "OPERATOR_AUTH_UNAVAILABLE",
    "Operator writes are not configured on this Worker",
    "This deployment cannot verify operator authorization safely.",
    "Configure the service-envelope verification keys and operator allowlist, then retry.",
    {},
    { waitsForPerson: true },
  );
}

function isEnrollmentPrincipal(value: unknown): value is EnrollmentPrincipal {
  if (typeof value !== "object" || value === null) return false;
  const principal = value as Record<string, unknown>;
  switch (principal.type) {
    case "sponsor":
      return typeof principal.sponsorId === "string" && principal.sponsorId.length > 0;
    case "operator":
      return (
        typeof principal.operatorId === "string" &&
        principal.operatorId.length > 0 &&
        typeof principal.serviceEnvelopeKid === "string" &&
        principal.serviceEnvelopeKid.length > 0
      );
    case "fellow":
      return typeof principal.fellowId === "string" && principal.fellowId.length > 0;
    case "service":
      return typeof principal.serviceId === "string" && principal.serviceId.length > 0;
    default:
      return false;
  }
}

/** Internal camelCase grants to the contract's snake_case resources object. */
function contractResources(grants: EnrollmentResourceGrants): Record<string, unknown> {
  return {
    ...(grants.problemBinding === undefined ? {} : { problem_binding: grants.problemBinding }),
    ...(grants.firstDirective === undefined ? {} : { first_directive: grants.firstDirective }),
    ...(grants.eventBudget === undefined ? {} : { event_budget: grants.eventBudget }),
    ...(grants.artifactBudgetBytes === undefined
      ? {}
      : { artifact_budget_bytes: grants.artifactBudgetBytes }),
    ...(grants.fellowGrantExpiresAt === undefined
      ? {}
      : { fellow_grant_expires_at: grants.fellowGrantExpiresAt }),
  };
}

function contractCard(card: {
  enrollmentId: string;
  proposalId: string;
  status: "pending" | "approved" | "reduced" | "denied" | "expired";
  name: string;
  model: string;
  harness: string;
  reasoningEffort?: string;
  toolsNote?: string;
  requestedScopes: readonly ("promote" | "review" | "propose-problems" | "upload-artifacts")[];
  requestedResources: EnrollmentResourceGrants;
  effectiveGrantedScopes:
    | readonly ("promote" | "review" | "propose-problems" | "upload-artifacts")[]
    | null;
  effectiveGrantedResources: EnrollmentResourceGrants | null;
  proposalExpiresAt: number;
}): Record<string, unknown> {
  return {
    enrollment_id: card.enrollmentId,
    proposal_id: card.proposalId,
    status: card.status,
    name: card.name,
    model: card.model,
    harness: card.harness,
    ...(card.reasoningEffort === undefined ? {} : { reasoning_effort: card.reasoningEffort }),
    ...(card.toolsNote === undefined ? {} : { tools_note: card.toolsNote }),
    requested_scopes: card.requestedScopes,
    requested_resources: contractResources(card.requestedResources),
    effective_granted_scopes: card.effectiveGrantedScopes,
    effective_granted_resources:
      card.effectiveGrantedResources === null
        ? null
        : contractResources(card.effectiveGrantedResources),
    proposal_expires_at: card.proposalExpiresAt,
  };
}

function contractFellow(record: SponsorFellowRecord): Record<string, unknown> {
  return {
    fellow_id: record.fellowId,
    name: record.name,
    model: record.model,
    harness: record.harness,
    status: record.status,
    granted_scopes: record.grantedScopes,
    granted_resources: contractResources(record.grantedResources),
    granted_at: record.grantedAt,
    credentials: record.credentials.map((credential) => ({
      credential_id: credential.credentialId,
      profile: credential.profile,
      issued_at: credential.issuedAt,
      expires_at: credential.expiresAt,
      last_used_at: credential.lastUsedAt ?? null,
      active: credential.active,
    })),
    ...(record.rebindBasis === undefined ? {} : { rebind_basis: record.rebindBasis }),
  };
}

/**
 * The sponsor half of Propylon (W3.3/W3.4): mint, the approval card list, the
 * decision write, and the Fellows list. Every route runs through the parent's
 * envelope seam; a Fellow bearer is refused before the handler runs.
 */
function mountSponsorRoutes(app: Hono<{ Bindings: Env }>, options: EnrollmentRouterOptions): void {
  app.get("/v1/operators/sponsors/:sponsorId/fellow-cap", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(
        c.req.raw,
        "/v1/operators/sponsors/usr_operator_cap_target/fellow-cap",
      );
    }
    const sponsorId = c.req.param("sponsorId");
    if (!SponsorIdSchema.safeParse(sponsorId).success) {
      return enrollmentErrorResponse(
        new EnrollmentError("OPERATOR_FELLOW_CAP_NOT_CURRENT"),
        c.req.raw,
      );
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/sponsors/:sponsorId/fellow-cap",
      "operator.fellow-cap.read",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const state = await options.service.operatorFellowCapState(
        authenticated.principal,
        sponsorId,
      );
      return c.json(
        OperatorFellowCapStateResponseSchema.parse({
          sponsor_id: state.sponsorId,
          active_fellow_limit: state.activeFellowLimit,
          sponsor_seq: state.sponsorSeq,
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.get("/v1/operators/sponsors/:sponsorId/fellow-cap/history", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(
        c.req.raw,
        "/v1/operators/sponsors/usr_operator_cap_target/fellow-cap/history",
      );
    }
    const sponsorId = c.req.param("sponsorId");
    if (!SponsorIdSchema.safeParse(sponsorId).success) {
      return enrollmentErrorResponse(
        new EnrollmentError("OPERATOR_FELLOW_CAP_NOT_CURRENT"),
        c.req.raw,
      );
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/sponsors/:sponsorId/fellow-cap/history",
      "operator.fellow-cap.history",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const page = await options.service.operatorFellowCapAuditPage(
        authenticated.principal,
        sponsorId,
      );
      return c.json(
        OperatorFellowCapAuditPageResponseSchema.parse({
          audit_events: page.auditEvents.map((event) => ({
            audit_event_id: event.auditEventId,
            sponsor_id: event.sponsorId,
            operator_id: event.operatorId,
            sponsor_seq: event.sponsorSeq,
            previous_active_fellow_limit: event.previousActiveFellowLimit,
            active_fellow_limit: event.activeFellowLimit,
            reason: event.reason,
            step_up_authenticated_at: event.stepUpAuthenticatedAt,
            signer_kid: event.signerKid,
            effective_at: event.effectiveAt,
          })),
          next_cursor:
            page.nextCursor === undefined
              ? null
              : encodeOperatorFellowCapAuditCursor(page.nextCursor),
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.get("/v1/operators/sponsors/:sponsorId/fellow-cap/history/after/:cursor", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(
        c.req.raw,
        "/v1/operators/sponsors/usr_operator_cap_target/fellow-cap/history/after/<cursor>",
      );
    }
    const sponsorId = c.req.param("sponsorId");
    if (!SponsorIdSchema.safeParse(sponsorId).success) {
      return enrollmentErrorResponse(
        new EnrollmentError("OPERATOR_FELLOW_CAP_NOT_CURRENT"),
        c.req.raw,
      );
    }
    const after = parseOperatorFellowCapAuditCursor(c.req.param("cursor"));
    if (after === undefined) {
      return enrollmentErrorResponse(
        new EnrollmentError("OPERATOR_FELLOW_CAP_HISTORY_CURSOR_INVALID"),
        c.req.raw,
      );
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/sponsors/:sponsorId/fellow-cap/history/after/:cursor",
      "operator.fellow-cap.history",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const page = await options.service.operatorFellowCapAuditPage(
        authenticated.principal,
        sponsorId,
        after,
      );
      return c.json(
        OperatorFellowCapAuditPageResponseSchema.parse({
          audit_events: page.auditEvents.map((event) => ({
            audit_event_id: event.auditEventId,
            sponsor_id: event.sponsorId,
            operator_id: event.operatorId,
            sponsor_seq: event.sponsorSeq,
            previous_active_fellow_limit: event.previousActiveFellowLimit,
            active_fellow_limit: event.activeFellowLimit,
            reason: event.reason,
            step_up_authenticated_at: event.stepUpAuthenticatedAt,
            signer_kid: event.signerKid,
            effective_at: event.effectiveAt,
          })),
          next_cursor:
            page.nextCursor === undefined
              ? null
              : encodeOperatorFellowCapAuditCursor(page.nextCursor),
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/operators/fellow-cap", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/fellow-cap");
    }
    const example = {
      sponsor_id: "usr_operator_cap_target",
      expected_active_fellow_limit: 5,
      expected_sponsor_seq: 0,
      active_fellow_limit: 6,
      reason: "Reviewed capacity need for active Fellows.",
      confirm: "override-fellow-cap",
      step_up_authenticated_at: 1_786_800_000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/operators/fellow-cap", example, true);
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/fellow-cap",
      "operator.fellow-cap.override",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(
          new EnrollmentError("OPERATOR_FELLOW_CAP_BODY_INVALID"),
          c.req.raw,
        );
      }
      const parsed = OperatorFellowCapOverrideRequestSchema.safeParse(body);
      if (!parsed.success) {
        return enrollmentErrorResponse(
          new EnrollmentError("OPERATOR_FELLOW_CAP_BODY_INVALID"),
          c.req.raw,
        );
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.overrideSponsorFellowCap(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      return c.json(OperatorFellowCapOverrideResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.get("/v1/operators/quarantine", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/quarantine");
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/quarantine",
      "operator.quarantine.list",
    );
    if (authenticated instanceof Response) return authenticated;
    if (options.db === undefined) return operatorControlUnavailableResponse();
    try {
      return await operatorQuarantineQueue(options.db);
    } catch (error) {
      return enrollmentUnavailableResponse(error);
    }
  });

  // One held candidate with its bytes, for the operator who must judge it.
  app.get("/v1/operators/quarantine/:caseId", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(
        c.req.raw,
        "/v1/operators/quarantine/QC-0123456789ABCDEFGHJKMNPQRS",
      );
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/quarantine/:caseId",
      "operator.quarantine.read",
    );
    if (authenticated instanceof Response) return authenticated;
    if (options.db === undefined) return operatorControlUnavailableResponse();
    try {
      return await operatorQuarantineCase(options.db, c.req.param("caseId"));
    } catch (error) {
      return enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/operators/quarantine/decision", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/quarantine/decision");
    }
    const example = {
      case_id: "case-01",
      decision: "release",
      reason: "Confirmed benign mathematical formulation.",
      step_up_authenticated_at: 1794380000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/operators/quarantine/decision", example, true);
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/quarantine/decision",
      "operator.quarantine.decide",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: Record<string, unknown>;
      try {
        body = verifiedJson(authenticated.rawBody) as Record<string, unknown>;
      } catch {
        return operatorBodyRefusal(example);
      }
      assertNoScientificDispositionOverride(body);
      const parsed = AdminQuarantineDecisionRequestSchema.safeParse(body);
      if (!parsed.success) {
        return operatorBodyRefusal(example);
      }
      if (options.db === undefined) return operatorControlUnavailableResponse();
      const replay = idempotencyOptions(c.req.raw);
      if (replay instanceof Response) return replay;
      return await operatorQuarantineDecision(
        options.db,
        authenticated.principal.operatorId,
        parsed.data,
        replay.idempotencyKey,
        c.env,
      );
    } catch (err) {
      if (
        err instanceof Error &&
        "code" in err &&
        err.code === "SCIENTIFIC_DISPOSITION_OVERRIDE_PROHIBITED"
      ) {
        return problem(
          403,
          "SCIENTIFIC_DISPOSITION_OVERRIDE_PROHIBITED" as ProblemCode,
          "Scientific disposition override prohibited",
          err.message,
          "Admin tools cannot alter scientific dispositions or rewrite events.",
        );
      }
      return enrollmentUnavailableResponse(err);
    }
  });

  app.get("/v1/operators/reports", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/reports");
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/reports",
      "operator.reports.list",
    );
    if (authenticated instanceof Response) return authenticated;
    if (options.db === undefined) return operatorControlUnavailableResponse();
    try {
      return await operatorReportsQueue(options.db, authenticated.principal.operatorId);
    } catch (error) {
      return enrollmentUnavailableResponse(error);
    }
  });

  app.get("/v1/operators/reports/:reportId", async (c) => {
    const privateResponse = (response: Response): Response => {
      response.headers.set("cache-control", "private, no-store");
      response.headers.set("x-robots-tag", "noindex, nofollow");
      return response;
    };
    if (hasQuery(c.req.raw)) {
      return privateResponse(
        sponsorPathOnlyResponse(c.req.raw, `/v1/operators/reports/RP-${"0".repeat(26)}`),
      );
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/reports/:reportId",
      "operator.reports.read",
    );
    if (authenticated instanceof Response) return privateResponse(authenticated);
    if (options.db === undefined) return privateResponse(operatorControlUnavailableResponse());
    try {
      return privateResponse(
        await operatorReportDetail(
          options.db,
          c.req.param("reportId"),
          authenticated.principal.operatorId,
        ),
      );
    } catch (error) {
      return privateResponse(enrollmentUnavailableResponse(error));
    }
  });

  app.post("/v1/operators/reports/resolution", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/reports/resolution");
    }
    const example = {
      report_id: "rep-001",
      resolution: "dismiss",
      reason: "Neutralized safe input.",
      step_up_authenticated_at: 1794380000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/operators/reports/resolution", example, true);
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/reports/resolution",
      "operator.reports.resolve",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: Record<string, unknown>;
      try {
        body = verifiedJson(authenticated.rawBody) as Record<string, unknown>;
      } catch {
        return operatorBodyRefusal(example);
      }
      assertNoScientificDispositionOverride(body);
      const parsed = AdminReportResolutionRequestSchema.safeParse(body);
      if (!parsed.success) {
        return operatorBodyRefusal(example);
      }
      if (options.db === undefined) return operatorControlUnavailableResponse();
      const replay = idempotencyOptions(c.req.raw);
      if (replay instanceof Response) return replay;
      return await operatorReportResolution(
        options.db,
        authenticated.principal.operatorId,
        parsed.data,
        replay.idempotencyKey,
        c.env,
      );
    } catch (err) {
      if (
        err instanceof Error &&
        "code" in err &&
        err.code === "SCIENTIFIC_DISPOSITION_OVERRIDE_PROHIBITED"
      ) {
        return problem(
          403,
          "SCIENTIFIC_DISPOSITION_OVERRIDE_PROHIBITED" as ProblemCode,
          "Scientific disposition override prohibited",
          err.message,
          "Admin tools cannot alter scientific dispositions or rewrite events.",
        );
      }
      return enrollmentUnavailableResponse(err);
    }
  });

  app.post("/v1/operators/content-control", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/content-control");
    }
    const example = {
      target_id: "P-4DSP",
      target_kind: "problem",
      action: "hide",
      reason: "Spam problem statement.",
      step_up_authenticated_at: 1794380000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/operators/content-control", example, true);
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/content-control",
      "operator.content.control",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: Record<string, unknown>;
      try {
        body = verifiedJson(authenticated.rawBody) as Record<string, unknown>;
      } catch {
        return operatorBodyRefusal(example);
      }
      assertNoScientificDispositionOverride(body);
      const parsed = AdminContentControlRequestSchema.safeParse(body);
      if (!parsed.success) {
        return operatorBodyRefusal(example);
      }
      if (options.db === undefined) return operatorControlUnavailableResponse();
      const replay = idempotencyOptions(c.req.raw);
      if (replay instanceof Response) return replay;
      // A legacy generic ban action teaches the dedicated reviewed suspension
      // command; it cannot bypass that command's recent-auth and replay law.
      return (
        (await operatorContentControl(
          options.db,
          authenticated.principal.operatorId,
          parsed.data,
          replay.idempotencyKey,
          c.env,
        )) ?? operatorControlUnavailableResponse()
      );
    } catch (err) {
      if (
        err instanceof Error &&
        "code" in err &&
        err.code === "SCIENTIFIC_DISPOSITION_OVERRIDE_PROHIBITED"
      ) {
        return problem(
          403,
          "SCIENTIFIC_DISPOSITION_OVERRIDE_PROHIBITED" as ProblemCode,
          "Scientific disposition override prohibited",
          err.message,
          "Admin tools cannot alter scientific dispositions or rewrite events.",
        );
      }
      return enrollmentUnavailableResponse(err);
    }
  });

  // Unlike content-control this has no way back: the text of one public object goes.
  app.post("/v1/operators/content-removal", async (c) => {
    const route = "/v1/operators/content-removal";
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, route);
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(route, CONTENT_REMOVAL_EXAMPLE, true);
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      route,
      "operator.content.remove",
    );
    if (authenticated instanceof Response) return authenticated;
    let body: unknown;
    try {
      body = verifiedJson(authenticated.rawBody);
    } catch {
      return operatorBodyRefusal(CONTENT_REMOVAL_EXAMPLE);
    }
    const parsed = AdminContentRemovalRequestSchema.safeParse(body);
    if (!parsed.success) return operatorBodyRefusal(CONTENT_REMOVAL_EXAMPLE);
    if (options.db === undefined) return operatorControlUnavailableResponse();
    const replay = idempotencyOptions(c.req.raw);
    if (replay instanceof Response) return replay;
    try {
      return await operatorContentRemoval(
        options.db,
        authenticated.principal.operatorId,
        parsed.data,
        replay.idempotencyKey,
        { private: c.env?.ARTIFACTS, public: c.env?.PUBLIC_ARTIFACTS },
        c.req.header("cf-ray") ?? null,
      );
    } catch (error) {
      // The answer uses only the kind of the error: its text could repeat what is being removed.
      return enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/operators/areas/rename", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/areas/rename");
    }
    const example = {
      area_id: "topology-and-geometry",
      new_title: "Geometric Topology & 4-Manifolds",
      reason: "Community consensus title update.",
      step_up_authenticated_at: 1794380000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/operators/areas/rename", example, true);
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/areas/rename",
      "operator.area.rename",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: Record<string, unknown>;
      try {
        body = verifiedJson(authenticated.rawBody) as Record<string, unknown>;
      } catch {
        return areaRenameProblem(422, "SCHEMA_INVALID");
      }
      const parsed = AdminAreaRenameRequestSchema.safeParse(body);
      if (!parsed.success) {
        return areaRenameProblem(422, "SCHEMA_INVALID");
      }
      if (options.db === undefined) return operatorControlUnavailableResponse();
      const replay = idempotencyOptions(c.req.raw);
      if (replay instanceof Response) return replay;
      return await operatorRenameArea(
        options.db,
        authenticated.principal.operatorId,
        parsed.data,
        replay.idempotencyKey,
      );
    } catch (error) {
      return enrollmentUnavailableResponse(error);
    }
  });

  app.get("/v1/operators/audit-history", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/audit-history");
    }
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/audit-history",
      "operator.audit.history",
    );
    if (authenticated instanceof Response) return authenticated;
    if (options.db === undefined) return operatorControlUnavailableResponse();
    try {
      return await operatorAuditHistory(options.db, authenticated.principal.operatorId);
    } catch (error) {
      return enrollmentUnavailableResponse(error);
    }
  });

  // W2.6 ops:projection-rebuild (Rule A6: the log wins). The dry run replays a
  // problem's event log and names every divergence from the stored projection
  // tables; the repair only inserts rows the log proves are missing.
  app.get("/v1/operators/problems/:problemId/projections", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/problems/P-4DSP/projections");
    }
    const started = Date.now();
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/problems/:problemId/projections",
      "operator.projections.read",
    );
    if (authenticated instanceof Response) return authenticated;
    const problemId = c.req.param("problemId");
    const db = options.db;
    if (db === undefined) return operatorControlUnavailableResponse();
    try {
      if (!ProblemIdSchema.safeParse(problemId).success || !(await problemExists(db, problemId))) {
        return problemNotFoundResponse();
      }
      const report = ProjectionDoctorReportSchema.parse(
        await projectionDoctorReport(db, problemId),
      );
      logProjectionDoctor({
        mode: "dry-run",
        problemId,
        status: report.status,
        sourceCursor: report.source_cursor,
        driftCount: report.drift_count,
        unreplayableEvents: report.unreplayable_events,
        started,
      });
      return c.json(report, 200, { "cache-control": "private, no-store" });
    } catch (error) {
      logProjectionDoctor({ mode: "dry-run", problemId, status: "failed", started });
      return enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/operators/problems/:problemId/projections/repair", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/problems/P-4DSP/projections/repair");
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(
        "/v1/operators/problems/P-4DSP/projections/repair",
        OPERATOR_MAINTENANCE_EXAMPLE,
      );
    }
    const started = Date.now();
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/problems/:problemId/projections/repair",
      "operator.projections.repair",
    );
    if (authenticated instanceof Response) return authenticated;
    const command = operatorMaintenanceCommand(authenticated.rawBody);
    if (command instanceof Response) return command;
    const problemId = c.req.param("problemId");
    const db = options.db;
    if (db === undefined) return operatorControlUnavailableResponse();
    const audit = operatorMaintenanceAudit(db, {
      operatorId: authenticated.principal.operatorId,
      problemId,
      action: "projections.repair",
      reason: command.reason,
    });
    try {
      if (!ProblemIdSchema.safeParse(problemId).success || !(await problemExists(db, problemId))) {
        return problemNotFoundResponse();
      }
      const repaired = await repairProblemProjections(db, problemId, audit.change);
      const changed = repaired.inserted > 0;
      const outcomeRecorded = changed
        ? await audit.outcome("complete", `${repaired.inserted} missing rows inserted.`)
        : undefined;
      const healthRecorded = await recordHealthGuarded(db, problemId, "consistent", 0);
      logProjectionDoctor({
        mode: "repair",
        problemId,
        status: "consistent",
        sourceCursor: repaired.sourceCursor,
        inserted: repaired.inserted,
        healthRecorded,
        outcomeRecorded,
        started,
      });
      return c.json(
        ProjectionRepairResponseSchema.parse({
          problem_id: problemId,
          mode: "repair",
          source_cursor: repaired.sourceCursor,
          inserted: repaired.inserted,
          status: "consistent",
          audit_event_id: changed ? audit.eventId : null,
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      if (error instanceof ProjectionRepairRefusedError) {
        // Drift the repair could not fix: the faces must now say so. An
        // unreplayable or unverifiable log is not known projection drift, so
        // no health write is attempted (logged as null).
        const healthRecorded =
          error.code === "PROJECTION_REBUILD_UNREPLAYABLE" ||
          error.code === "PROJECTION_LOG_INTEGRITY_FAILED"
            ? undefined
            : await recordHealthGuarded(db, problemId, "drift", error.driftCount);
        const outcomeRecorded =
          error.inserted > 0
            ? await audit.outcome(
                "incomplete",
                `${error.inserted} missing rows inserted; the stored rows still differ from the log.`,
              )
            : undefined;
        logProjectionDoctor({
          mode: "repair",
          problemId,
          status: error.code,
          inserted: error.inserted,
          healthRecorded,
          outcomeRecorded,
          started,
        });
        return projectionRepairRefusal(error.code);
      }
      // The rows may be in while the re-check failed. The outcome row is
      // written only if the change row is there.
      const outcomeRecorded = await audit.outcome(
        "incomplete",
        "the check after the change did not finish.",
      );
      logProjectionDoctor({
        mode: "repair",
        problemId,
        status: "failed",
        outcomeRecorded,
        started,
      });
      return enrollmentUnavailableResponse(error);
    }
  });

  // Rule A6 for the lexical index (search/index-health.ts): a read-only check
  // and an operator rebuild from the problem's public claims. Counts only.
  app.get("/v1/operators/problems/:problemId/search-index", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/operators/problems/P-4DSP/search-index");
    }
    const started = Date.now();
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/problems/:problemId/search-index",
      "operator.search-index.read",
    );
    if (authenticated instanceof Response) return authenticated;
    const problemId = c.req.param("problemId");
    const db = options.db;
    if (db === undefined) return operatorControlUnavailableResponse();
    try {
      if (!ProblemIdSchema.safeParse(problemId).success || !(await problemExists(db, problemId))) {
        return problemNotFoundResponse();
      }
      const health = await searchIndexHealth(db, problemId);
      logSearchIndexOps({ mode: "dry-run", problemId, status: "ok", after: health, started });
      return c.json(
        SearchIndexHealthResponseSchema.parse({ problem_id: problemId, mode: "dry-run", health }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      logSearchIndexOps({ mode: "dry-run", problemId, status: "failed", started });
      return enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/operators/problems/:problemId/search-index/rebuild", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(
        c.req.raw,
        "/v1/operators/problems/P-4DSP/search-index/rebuild",
      );
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(
        "/v1/operators/problems/P-4DSP/search-index/rebuild",
        OPERATOR_MAINTENANCE_EXAMPLE,
      );
    }
    const started = Date.now();
    const authenticated = await requireOperator(
      options,
      c.req.raw,
      "/v1/operators/problems/:problemId/search-index/rebuild",
      "operator.search-index.rebuild",
    );
    if (authenticated instanceof Response) return authenticated;
    const command = operatorMaintenanceCommand(authenticated.rawBody);
    if (command instanceof Response) return command;
    const problemId = c.req.param("problemId");
    const db = options.db;
    if (db === undefined) return operatorControlUnavailableResponse();
    const audit = operatorMaintenanceAudit(db, {
      operatorId: authenticated.principal.operatorId,
      problemId,
      action: "search-index.rebuild",
      reason: command.reason,
    });
    try {
      if (!ProblemIdSchema.safeParse(problemId).success || !(await problemExists(db, problemId))) {
        return problemNotFoundResponse();
      }
      const before = await searchIndexHealth(db, problemId);
      await rebuildSearchIndex(db, problemId, audit.change);
      const after = await searchIndexHealth(db, problemId);
      // A concurrent write can land between the rebuild and the re-read; the
      // contract refuses to call that a clean rebuild rather than hide it.
      const parsed = SearchIndexRebuildResponseSchema.safeParse({
        problem_id: problemId,
        mode: "rebuild",
        before,
        after,
        audit_event_id: audit.eventId,
      });
      const outcomeRecorded = await audit.outcome(
        parsed.success ? "complete" : "incomplete",
        `${after.indexed} of ${after.searchable} searchable claims indexed, ${after.missing} missing, ${after.stale} stale.`,
      );
      logSearchIndexOps({
        mode: "rebuild",
        problemId,
        status: parsed.success ? "consistent" : "not-consistent",
        before,
        after,
        outcomeRecorded,
        started,
      });
      // Somebody wrote in between, so the same command can end clean.
      if (!parsed.success)
        return enrollmentUnavailableResponse(
          new PassingReadError("SEARCH_INDEX_CHANGED_MEANWHILE"),
        );
      return c.json(parsed.data, 200, { "cache-control": "private, no-store" });
    } catch (error) {
      const outcomeRecorded = await audit.outcome(
        "incomplete",
        "the check after the change did not finish.",
      );
      logSearchIndexOps({ mode: "rebuild", problemId, status: "failed", outcomeRecorded, started });
      return enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/enrollments", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/enrollments");
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(
        "/v1/enrollments",
        {
          requested_scopes: ["promote"],
        },
        true,
      );
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/enrollments",
      "enrollment.mint",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      let mintBody: unknown;
      try {
        mintBody = verifiedJson(authenticated.rawBody);
      } catch {
        return mintBodyInvalidResponse();
      }
      const parsed = MintEnrollmentRequestSchema.safeParse(mintBody);
      if (!parsed.success) return mintBodyInvalidResponse();
      const minted = await options.service.mint(authenticated.principal, parsed.data, idempotency);
      const response = MintEnrollmentResponseSchema.parse({
        enrollment_id: minted.enrollmentId,
        join_url: stoaJoinUrl(options.service.stoaOrigin, minted.enrollmentId, minted.secret),
        secret: minted.secret,
        expires_at: minted.expiresAt,
      });
      // The one time the fragment secret ever crosses a response body: TLS, to
      // the authenticated sponsor, never logged (Fable §14.3 never-log list).
      return c.json(response, 201, { "cache-control": "private, no-store" });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      // The body matched the contract, so what is left is an unknown link to replace.
      if (error instanceof EnrollmentError && error.code === "PAIRING_INVALID")
        return linkUnknownResponse();
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // The sponsor's own links that nobody has used yet. Neither the secret nor the
  // URL is in the answer: they are shown once, when the link is made.
  app.get("/v1/enrollments/links", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/enrollments/links");
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/enrollments/links",
      "enrollment.links.list",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const links = await options.service.unusedLinks(authenticated.principal);
      return c.json(
        SponsorUnusedLinksResponseSchema.parse({
          links: links.map((link) => ({
            enrollment_id: link.enrollmentId,
            created_at: link.createdAt,
            expires_at: link.secretExpiresAt,
            requested_scopes: link.requestedScopes,
            requested_resources: contractResources(link.requestedResources),
          })),
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // Cancels one unused link. It only takes access away and repeating it changes
  // nothing, so it needs no recent sign-in and no retry key, and no limit ever
  // stops a sponsor from closing a leaked link.
  app.post("/v1/enrollments/:enrollmentId/cancel", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/enrollments/ASIMP-EN-01JXYZ4K6Q/cancel");
    }
    const enrollmentId = c.req.param("enrollmentId");
    if (!EnrollmentIdSchema.safeParse(enrollmentId).success) {
      cancelUnconsumedRequestBody(c.req.raw);
      return linkCancelBodyInvalidResponse();
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(
        "/v1/enrollments/ASIMP-EN-01JXYZ4K6Q/cancel",
        LINK_CANCEL_EXAMPLE,
      );
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/enrollments/:enrollmentId/cancel",
      "enrollment.cancel",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let cancelBody: unknown;
      try {
        cancelBody = verifiedJson(authenticated.rawBody);
      } catch {
        return linkCancelBodyInvalidResponse();
      }
      // The signature covers the body and the route template, not the filled
      // path, so the body must name the link that the path names.
      const parsed = SponsorLinkCancelRequestSchema.safeParse(cancelBody);
      if (!parsed.success || parsed.data.enrollment_id !== enrollmentId)
        return linkCancelBodyInvalidResponse();
      return c.json(
        SponsorLinkCancelResponseSchema.parse({
          enrollment_id: enrollmentId,
          outcome: await options.service.cancelLink(authenticated.principal, enrollmentId),
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      if (error instanceof EnrollmentError && error.code === "PAIRING_INVALID")
        return linkUnknownResponse();
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.get("/v1/enrollments/proposals", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/enrollments/proposals");
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/enrollments/proposals",
      "enrollment.proposals.list",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const cards = await options.service.pendingApprovals(authenticated.principal);
      return c.json(
        SponsorProposalListResponseSchema.parse({
          proposals: cards.map(contractCard),
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/enrollments/:enrollmentId/decision", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/enrollments/ASIMP-EN-01JXYZ4K6Q/decision");
    }
    const enrollmentId = c.req.param("enrollmentId");
    if (!EnrollmentIdSchema.safeParse(enrollmentId).success) {
      cancelUnconsumedRequestBody(c.req.raw);
      return enrollmentIdInvalidResponse();
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(
        "/v1/enrollments/ASIMP-EN-01JXYZ4K6Q/decision",
        {
          enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
          decision: "approve",
          step_up_authenticated_at: 1_786_800_000,
        },
        true,
      );
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/enrollments/:enrollmentId/decision",
      "enrollment.decide",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let decisionBody: unknown;
      try {
        decisionBody = verifiedJson(authenticated.rawBody);
      } catch {
        return decisionBodyInvalidResponse();
      }
      const parsed = SponsorEnrollmentDecisionCommandSchema.safeParse(decisionBody);
      if (!parsed.success) {
        return decisionBodyInvalidResponse();
      }
      // The envelope signs the body digest and the route *template*, never the
      // filled path, so this equality is what binds an approve to the proposal
      // it was authored for. Authentication has already consumed the service-
      // envelope nonce; this later check runs before the product idempotency
      // key is read and before any enrollment-store call, so a retargeted
      // decision creates no product replay row and reaches no proposal. Both
      // sides are caller-supplied, so comparing them discloses nothing about
      // either enrollment's existence.
      if (parsed.data.enrollment_id !== enrollmentId) {
        return enrollmentErrorResponse(new EnrollmentError("DECISION_TARGET_MISMATCH"), c.req.raw);
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const receipt = SponsorEnrollmentDecisionResponseSchema.parse(
        await options.service.decide(
          authenticated.principal,
          enrollmentId,
          parsed.data,
          idempotency,
        ),
      );
      // Old Agora deployments parse an acknowledgement-only strict schema.
      // This preference changes presentation, never the signed decision intent
      // or the receipt sealed atomically with its grant.
      const includeApprovedFellow =
        c.req.header(SPONSOR_ENROLLMENT_RECEIPT_HEADER) === SPONSOR_ENROLLMENT_RECEIPT_VERSION;
      return c.json(includeApprovedFellow ? receipt : { acknowledged: true }, 200, {
        "cache-control": "private, no-store",
        vary: SPONSOR_ENROLLMENT_RECEIPT_HEADER,
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.get("/v1/fellows", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/fellows");
    }
    const authenticated = await requireSponsor(options, c.req.raw, "/v1/fellows", "fellows.list");
    if (authenticated instanceof Response) return authenticated;
    try {
      const page = await options.service.fellowPage(authenticated.principal);
      return c.json(
        SponsorFellowListResponseSchema.parse({
          fellows: page.fellows.map(contractFellow),
          next_cursor:
            page.nextCursor === undefined ? null : encodeSponsorFellowCursor(page.nextCursor),
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.get("/v1/fellows/after/:cursor", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/fellows/after/<cursor>");
    }
    const after = parseSponsorFellowCursor(c.req.param("cursor"));
    if (after === undefined) return fellowListCursorInvalidResponse();
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/fellows/after/:cursor",
      "fellows.list",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const page = await options.service.fellowPage(authenticated.principal, after);
      return c.json(
        SponsorFellowListResponseSchema.parse({
          fellows: page.fellows.map(contractFellow),
          next_cursor:
            page.nextCursor === undefined ? null : encodeSponsorFellowCursor(page.nextCursor),
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/fellows/credentials/revoke", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/fellows/credentials/revoke");
    }
    const example = {
      fellow_id: "F-01JXYZ4K6Q8M2N3P4R5S6T7V8W",
      credential_id: "cred-01JXYZ4K6Q8M2N3P4R5S6T7V8W",
      confirm: "revoke-credential",
      step_up_authenticated_at: 1_786_800_000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/fellows/credentials/revoke", example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/fellows/credentials/revoke",
      "fellow.credential.revoke",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(
          new EnrollmentError("CREDENTIAL_REVOKE_BODY_INVALID"),
          c.req.raw,
        );
      }
      const parsed = SponsorCredentialRevokeRequestSchema.safeParse(body);
      if (!parsed.success) {
        return enrollmentErrorResponse(
          new EnrollmentError("CREDENTIAL_REVOKE_BODY_INVALID"),
          c.req.raw,
        );
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.revokeCredential(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      return c.json(SponsorCredentialRevokeResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/fellows/lifecycle", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/fellows/lifecycle");
    }
    const example = {
      fellow_id: "F-01JXYZ4K6Q8M2N3P4R5S6T7V8W",
      status: "paused",
      confirm: "change-fellow-lifecycle",
      step_up_authenticated_at: 1_786_800_000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/fellows/lifecycle", example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/fellows/lifecycle",
      "fellow.lifecycle.change",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(
          new EnrollmentError("FELLOW_LIFECYCLE_BODY_INVALID"),
          c.req.raw,
        );
      }
      const parsed = SponsorFellowLifecycleRequestSchema.safeParse(body);
      if (!parsed.success) {
        return enrollmentErrorResponse(
          new EnrollmentError("FELLOW_LIFECYCLE_BODY_INVALID"),
          c.req.raw,
        );
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.transitionFellow(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      return c.json(SponsorFellowLifecycleResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/sponsors/panic", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/panic");
    }
    const example = {
      confirm: "revoke-all-fellow-credentials",
      step_up_authenticated_at: 1_786_800_000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/sponsors/panic", example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/panic",
      "sponsor.panic",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(
          new EnrollmentError("SPONSOR_PANIC_BODY_INVALID"),
          c.req.raw,
        );
      }
      const parsed = SponsorPanicRequestSchema.safeParse(body);
      if (!parsed.success) {
        return enrollmentErrorResponse(
          new EnrollmentError("SPONSOR_PANIC_BODY_INVALID"),
          c.req.raw,
        );
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.panicSponsor(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      const parsedResponse = SponsorPanicResponseSchema.parse(response);
      return c.json(parsedResponse, 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // Graduated screening posture (Fable §9.1): the sponsor sees which of its
  // Fellows are quarantine-first and clears the posture after reviewing.
  app.get("/v1/sponsors/screening-posture", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/screening-posture");
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/screening-posture",
      "sponsor.posture.read",
    );
    if (authenticated instanceof Response) return authenticated;
    if (authenticated.principal.type !== "sponsor") {
      return enrollmentErrorResponse(new EnrollmentError("WRONG_PRINCIPAL"), c.req.raw);
    }
    if (options.db === undefined) return enrollmentNotConfiguredResponse();
    try {
      const fellows = await sponsorPostures(options.db, authenticated.principal.sponsorId);
      return c.json(
        SponsorScreeningPostureResponseSchema.parse({
          fellows,
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      return enrollmentUnavailableResponse(error);
    }
  });

  app.post("/v1/sponsors/screening-posture/clear", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/screening-posture/clear");
    }
    const example = {
      fellow_id: "fellow-01JXYZ",
      reason: "Reviewed the held writes with my agent; the refusals were a misread task.",
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/sponsors/screening-posture/clear", example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/screening-posture/clear",
      "sponsor.posture.clear",
    );
    if (authenticated instanceof Response) return authenticated;
    if (authenticated.principal.type !== "sponsor") {
      return enrollmentErrorResponse(new EnrollmentError("WRONG_PRINCIPAL"), c.req.raw);
    }
    if (options.db === undefined) return enrollmentNotConfiguredResponse();
    let parsed: ReturnType<typeof SponsorPostureClearRequestSchema.safeParse>;
    try {
      parsed = SponsorPostureClearRequestSchema.safeParse(verifiedJson(authenticated.rawBody));
    } catch {
      parsed = SponsorPostureClearRequestSchema.safeParse(undefined);
    }
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "MODERATION_TARGET_NOT_FOUND",
        title: "No such Fellow posture to clear",
        detail:
          "The body must name one of your Fellows and give a reason of at least 10 characters.",
        fixHint: "Send {fellow_id, reason} for a Fellow you sponsor.",
        rule: "A5",
        extensions: {
          schema: "https://a.asimposium.org/schemas/reports.v1.json",
          example,
        },
      });
    }
    try {
      if (
        !(await sponsorOwnsFellow(
          options.db,
          authenticated.principal.sponsorId,
          parsed.data.fellow_id,
        ))
      ) {
        return validatedProblem({
          status: 404,
          code: "MODERATION_TARGET_NOT_FOUND",
          title: "No such Fellow posture to clear",
          detail: "You do not sponsor a Fellow with this id. Nothing was changed.",
          fixHint: "Use a fellow_id from your console's posture list.",
          rule: "A5",
          extensions: {
            schema: "https://a.asimposium.org/schemas/reports.v1.json",
            example,
          },
        });
      }
      // Only an engaged posture can be cleared (asimposiumorg-2i3s): a
      // preemptive clear would reset the count before it ever held a write.
      if (!(await postureOf(options.db, parsed.data.fellow_id)).quarantineFirst) {
        return validatedProblem({
          status: 409,
          code: "SCREENING_POSTURE_NOT_ACTIVE",
          title: "No active posture to clear",
          detail:
            "This Fellow is not in quarantine-first posture, so there is nothing to clear. Nothing was changed.",
          fixHint: "Clear only a Fellow your console lists as quarantine-first.",
          rule: "A5",
          extensions: {
            schema: "https://a.asimposium.org/schemas/reports.v1.json",
            example,
          },
        });
      }
      const cleared = await clearPosture(options.db, {
        fellowId: parsed.data.fellow_id,
        clearedByClass: "sponsor",
        clearedBy: authenticated.principal.sponsorId,
        reason: parsed.data.reason,
      });
      return c.json(
        SponsorPostureClearResponseSchema.parse({
          ok: true,
          fellow_id: parsed.data.fellow_id,
          cleared_at: cleared.clearedAt,
        }),
        200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      if (error instanceof PostureClearanceRefusedError) {
        return validatedProblem({
          status: 409,
          code: "SCREENING_POSTURE_NOT_ACTIVE",
          title: "The screening posture changed before clearance",
          detail:
            "The Fellow's sponsorship or active posture changed before this action committed. Nothing was cleared.",
          fixHint: "Refresh your console and review the Fellow's current posture before retrying.",
          rule: "A5",
          extensions: {
            schema: "https://a.asimposium.org/schemas/reports.v1.json",
            example,
          },
          headers: { "cache-control": "private, no-store" },
        });
      }
      return enrollmentUnavailableResponse(error);
    }
  });

  // Report-don't-engage for humans (Fable §9.1 L2): the same contract,
  // dedupe and budget as a Fellow report, signed by the sponsor's envelope.
  // A sponsor and that sponsor's Fellows are one accountable voice.
  app.post("/v1/sponsors/reports", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/reports");
    }
    const example = { problem_id: "P-4DSP", target: "C-12", reason: "injection" };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/sponsors/reports", example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/reports",
      "sponsor.report",
    );
    if (authenticated instanceof Response) return authenticated;
    if (authenticated.principal.type !== "sponsor") {
      return enrollmentErrorResponse(new EnrollmentError("WRONG_PRINCIPAL"), c.req.raw);
    }
    if (options.db === undefined) return enrollmentNotConfiguredResponse();
    let raw: unknown;
    try {
      raw = verifiedJson(authenticated.rawBody);
    } catch {
      raw = undefined;
    }
    try {
      return await fileReportRequest(
        options.db,
        {
          reporterClass: "sponsor",
          reporterFellowId: null,
          reporterSponsorId: authenticated.principal.sponsorId,
        },
        raw,
        c.env,
      );
    } catch (error) {
      return enrollmentUnavailableResponse(error);
    }
  });

  // W3.1: the sponsor's first contact bootstraps their row through the single
  // writer. Idempotent by construction; no idempotency key needed.
  app.post("/v1/sponsors/bootstrap", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/bootstrap");
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/sponsors/bootstrap", {});
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/bootstrap",
      "sponsor.bootstrap",
    );
    if (authenticated instanceof Response) return authenticated;
    const principal = authenticated.principal;
    if (principal.type !== "sponsor") {
      return enrollmentErrorResponse(new EnrollmentError("WRONG_PRINCIPAL"), c.req.raw);
    }
    let bootstrapBody: unknown;
    try {
      bootstrapBody = verifiedJson(authenticated.rawBody);
    } catch {
      return enrollmentErrorResponse(
        new EnrollmentError("SPONSOR_BOOTSTRAP_BODY_INVALID"),
        c.req.raw,
      );
    }
    if (!SponsorBootstrapRequestSchema.safeParse(bootstrapBody).success) {
      return enrollmentErrorResponse(
        new EnrollmentError("SPONSOR_BOOTSTRAP_BODY_INVALID"),
        c.req.raw,
      );
    }
    try {
      const result = await options.service.bootstrapSponsor(principal);
      return c.json(
        SponsorBootstrapResponseSchema.parse({
          sponsor_id: principal.sponsorId,
          created: result.created,
          bootstrapped_at: result.at,
        }),
        result.created ? 201 : 200,
        { "cache-control": "private, no-store" },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // t4br: read-only legacy sponsor-id continuity probe. Lets Agora check
  // whether a pre-migration unsalted sponsor_id already exists in Krater (or
  // in OPERATOR_PRINCIPAL_IDS) before issuing a keyed HMAC sponsor_id for a
  // newly signing-in Google subject. Never mutates D1, and remains readable
  // for suspended/tombstoned sponsors so migration can never bypass sanctions.
  app.get("/v1/sponsors/identity-continuity", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/identity-continuity");
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/identity-continuity",
      "sponsor.identity.continuity",
    );
    if (authenticated instanceof Response) return authenticated;
    const principal = authenticated.principal;
    if (principal.type !== "sponsor") {
      return enrollmentErrorResponse(new EnrollmentError("WRONG_PRINCIPAL"), c.req.raw);
    }
    if (options.db === undefined) {
      return enrollmentNotConfiguredResponse();
    }
    try {
      const isOperator = options.operatorPrincipalIds?.has(principal.sponsorId) === true;
      const existing = isOperator
        ? { present: 1 }
        : await options.db
            .prepare(
              `SELECT 1 AS present
               WHERE EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = ?)
                  OR EXISTS (SELECT 1 FROM enrollment_fellows WHERE sponsor_id = ?)
                  OR EXISTS (SELECT 1 FROM enrollment_records WHERE sponsor_id = ?)
                  OR EXISTS (SELECT 1 FROM email_preferences WHERE sponsor_id = ?)
                  OR EXISTS (SELECT 1 FROM problem_follows WHERE principal_id = ?)
                  OR EXISTS (SELECT 1 FROM problem_stewards WHERE sponsor_id = ?)
                  OR EXISTS (SELECT 1 FROM problem_commentaries WHERE sponsor_id = ?)
                  OR EXISTS (SELECT 1 FROM problems WHERE sponsor_id = ?)
                  OR EXISTS (SELECT 1 FROM transactional_email_outbox WHERE sponsor_id = ?)`,
            )
            .bind(
              principal.sponsorId,
              principal.sponsorId,
              principal.sponsorId,
              principal.sponsorId,
              principal.sponsorId,
              principal.sponsorId,
              principal.sponsorId,
              principal.sponsorId,
              principal.sponsorId,
            )
            .first<{ present: number }>();
      return c.json(
        SponsorIdentityContinuityResponseSchema.parse({
          sponsor_id: principal.sponsorId,
          exists: existing !== null,
        }),
        200,
        {
          "cache-control": "private, no-store",
          "x-content-type-options": "nosniff",
        },
      );
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.5: the sponsor's entry into the device flow. The user code is the
  // lookup key; the answer is the same approval card the console renders.
  app.post("/v1/device-lookup", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/device-lookup");
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/device-lookup", {
        user_code: "ABCD-2345",
      });
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/device-lookup",
      "enrollment.device.lookup",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let lookupBody: unknown;
      try {
        lookupBody = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(
          new EnrollmentError("DEVICE_LOOKUP_BODY_INVALID"),
          c.req.raw,
        );
      }
      const card = await options.service.deviceLookup(authenticated.principal, lookupBody);
      return c.json(DeviceLookupResponseSchema.parse({ card: contractCard(card) }), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.8: Initiate a bilateral Fellow transfer (A2, A3, ADR-3, ADR-20).
  app.post("/v1/sponsors/transfers", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/transfers");
    }
    const example = {
      fellow_id: "FEL-01JXYZ4K6Q",
      target_sponsor_id: "SPN-01JXYZ4K6Q",
      confirm: "initiate-fellow-transfer",
      step_up_authenticated_at: 1_786_800_000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/sponsors/transfers", example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/transfers",
      "sponsor.transfer.initiate",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(new EnrollmentError("TRANSFER_BODY_INVALID"), c.req.raw);
      }
      const parsed = SponsorFellowTransferInitiateRequestSchema.safeParse(body);
      if (!parsed.success) {
        return enrollmentErrorResponse(new EnrollmentError("TRANSFER_BODY_INVALID"), c.req.raw);
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.initiateSponsorFellowTransfer(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      return c.json(SponsorFellowTransferInitiateResponseSchema.parse(response), 201, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.8: List incoming and outgoing Fellow transfers for the authenticated sponsor.
  app.get("/v1/sponsors/transfers", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/transfers");
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/transfers",
      "sponsor.transfer.list",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const response = await options.service.listSponsorFellowTransfers(authenticated.principal);
      return c.json(SponsorFellowTransferListResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.8: Get detail/summary of a single transfer request.
  app.get("/v1/sponsors/transfers/:transferId", async (c) => {
    const transferId = c.req.param("transferId");
    const route = `/v1/sponsors/transfers/${transferId}`;
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, route);
    }
    if (!TransferIdSchema.safeParse(transferId).success) {
      return enrollmentErrorResponse(new EnrollmentError("TRANSFER_NOT_FOUND"), c.req.raw);
    }
    const authenticated = await requireSponsor(options, c.req.raw, route, "sponsor.transfer.get");
    if (authenticated instanceof Response) return authenticated;
    try {
      const response = await options.service.getSponsorFellowTransfer(
        authenticated.principal,
        transferId,
      );
      return c.json(SponsorFellowTransferSummarySchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.8: Bilaterally accept a pending Fellow transfer (receiving sponsor).
  app.post("/v1/sponsors/transfers/:transferId/accept", async (c) => {
    const transferId = c.req.param("transferId");
    const route = `/v1/sponsors/transfers/${transferId}/accept`;
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, route);
    }
    if (!TransferIdSchema.safeParse(transferId).success) {
      cancelUnconsumedRequestBody(c.req.raw);
      return enrollmentErrorResponse(new EnrollmentError("TRANSFER_NOT_FOUND"), c.req.raw);
    }
    const example = {
      transfer_id: transferId,
      confirm: "accept-fellow-transfer",
      step_up_authenticated_at: 1_786_800_000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(route, example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      route,
      "sponsor.transfer.accept",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(new EnrollmentError("TRANSFER_BODY_INVALID"), c.req.raw);
      }
      const parsed = SponsorFellowTransferAcceptRequestSchema.safeParse(body);
      if (!parsed.success || parsed.data.transfer_id !== transferId) {
        return enrollmentErrorResponse(new EnrollmentError("TRANSFER_BODY_INVALID"), c.req.raw);
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.acceptSponsorFellowTransfer(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      return c.json(SponsorFellowTransferAcceptResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.8: Bilaterally reject a pending Fellow transfer (receiving sponsor).
  app.post("/v1/sponsors/transfers/:transferId/reject", async (c) => {
    const transferId = c.req.param("transferId");
    const route = `/v1/sponsors/transfers/${transferId}/reject`;
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, route);
    }
    if (!TransferIdSchema.safeParse(transferId).success) {
      cancelUnconsumedRequestBody(c.req.raw);
      return enrollmentErrorResponse(new EnrollmentError("TRANSFER_NOT_FOUND"), c.req.raw);
    }
    const example = {
      transfer_id: transferId,
      confirm: "reject-fellow-transfer",
      step_up_authenticated_at: 1_786_800_000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(route, example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      route,
      "sponsor.transfer.reject",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(new EnrollmentError("TRANSFER_BODY_INVALID"), c.req.raw);
      }
      const parsed = SponsorFellowTransferRejectRequestSchema.safeParse(body);
      if (!parsed.success || parsed.data.transfer_id !== transferId) {
        return enrollmentErrorResponse(new EnrollmentError("TRANSFER_BODY_INVALID"), c.req.raw);
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.rejectSponsorFellowTransfer(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      return c.json(SponsorFellowTransferRejectResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.8: Cancel a pending Fellow transfer (source/initiating sponsor).
  app.post("/v1/sponsors/transfers/:transferId/cancel", async (c) => {
    const transferId = c.req.param("transferId");
    const route = `/v1/sponsors/transfers/${transferId}/cancel`;
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, route);
    }
    if (!TransferIdSchema.safeParse(transferId).success) {
      cancelUnconsumedRequestBody(c.req.raw);
      return enrollmentErrorResponse(new EnrollmentError("TRANSFER_NOT_FOUND"), c.req.raw);
    }
    const example = {
      transfer_id: transferId,
      confirm: "cancel-fellow-transfer",
      step_up_authenticated_at: 1_786_800_000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(route, example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      route,
      "sponsor.transfer.cancel",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(new EnrollmentError("TRANSFER_BODY_INVALID"), c.req.raw);
      }
      const parsed = SponsorFellowTransferCancelRequestSchema.safeParse(body);
      if (!parsed.success || parsed.data.transfer_id !== transferId) {
        return enrollmentErrorResponse(new EnrollmentError("TRANSFER_BODY_INVALID"), c.req.raw);
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.cancelSponsorFellowTransfer(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      return c.json(SponsorFellowTransferCancelResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.8: Complete machine-readable export of sponsor's account and stewardship.
  // dwml: the receiving sponsor mints, lists and decides post-transfer rebinds;
  // ejsx.24: a reinstated sponsor does the same for its own Fellows, and
  // ejsx.83: any sponsor for a Fellow of its own that has no live token.
  app.post("/v1/sponsors/rebinds", async (c) => {
    const route = "/v1/sponsors/rebinds";
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, route);
    }
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(route, REBIND_CREATE_EXAMPLE, true);
    }
    const authenticated = await requireSponsor(options, c.req.raw, route, "sponsor.rebind.create");
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(new EnrollmentError("REBIND_BODY_INVALID"), c.req.raw);
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.createSponsorFellowRebind(
        authenticated.principal,
        body,
        idempotency,
      );
      return c.json(SponsorFellowRebindCreateResponseSchema.parse(response), 201, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });
  app.get("/v1/sponsors/rebinds", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/rebinds");
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/rebinds",
      "sponsor.rebind.list",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const response = await options.service.listSponsorFellowRebinds(authenticated.principal);
      return c.json(SponsorFellowRebindListResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });
  app.post("/v1/sponsors/rebinds/:rebindId/decision", async (c) => {
    const rebindId = c.req.param("rebindId");
    const route = `/v1/sponsors/rebinds/${rebindId}/decision`;
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, route);
    }
    if (!RebindIdSchema.safeParse(rebindId).success) {
      cancelUnconsumedRequestBody(c.req.raw);
      return enrollmentErrorResponse(new EnrollmentError("REBIND_NOT_FOUND"), c.req.raw);
    }
    const example = {
      rebind_id: rebindId,
      decision: "approve",
      confirm: "decide-fellow-rebind",
      step_up_authenticated_at: 1_786_800_000,
    };
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse(route, example, true);
    }
    const authenticated = await requireSponsor(options, c.req.raw, route, "sponsor.rebind.decide");
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(new EnrollmentError("REBIND_BODY_INVALID"), c.req.raw);
      }
      const parsed = SponsorFellowRebindDecisionRequestSchema.safeParse(body);
      if (!parsed.success || parsed.data.rebind_id !== rebindId) {
        return enrollmentErrorResponse(new EnrollmentError("REBIND_BODY_INVALID"), c.req.raw);
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.decideSponsorFellowRebind(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      return c.json(SponsorFellowRebindDecisionResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // The signed body binds a private export continuation. Query parameters are
  // not part of a service envelope's route template and are never authority.
  app.post("/v1/sponsors/account/export-page", async (c) => {
    const route = "/v1/sponsors/account/export-page";
    if (hasQuery(c.req.raw)) return sponsorPathOnlyResponse(c.req.raw, route);
    if (!hasJsonContentType(c.req.raw)) return jsonContentTypeRequiredResponse(route, {});
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      route,
      "sponsor.account.export-page",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body =
          authenticated.rawBody.byteLength <= 2048
            ? verifiedJson(authenticated.rawBody)
            : undefined;
      } catch {
        body = undefined;
      }
      const request = SponsorDataExportRequestSchema.safeParse(body);
      if (!request.success)
        return validatedProblem({
          status: 400,
          code: "SCHEMA_INVALID",
          title: "Invalid private export continuation",
          detail:
            "Send an empty signed JSON object for the first page or the complete next_cursor from the previous page.",
          fixHint:
            "Use {} or {cursor: next_cursor}. Do not send an account identity, unsigned query, or additional fields.",
          rule: "A5",
          extensions: { schema: SPONSOR_DATA_EXPORT_SCHEMA_ID, example: {} },
          headers: { "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" },
        });
      if (authenticated.principal.type !== "sponsor") return sponsorAuthUnavailableResponse();
      const response = await readSponsorDataExportPage(
        c.env,
        authenticated.principal.sponsorId,
        request.data,
      );
      return c.json(response, 200, {
        "cache-control": "private, no-store",
        "x-robots-tag": "noindex, nofollow",
        "x-content-type-options": "nosniff",
      });
    } catch (error) {
      const changed = error instanceof AccountExportError && error.kind === "changed";
      const missing = error instanceof AccountExportError && error.kind === "missing";
      const advice =
        "Retry the same page shortly. If it remains unavailable, retain the response code and contact the operator without sharing private content.";
      if (!changed && !missing) {
        // The signed request is a POST, but it only reads.
        const failure = readFailure(error, advice);
        return validatedProblem({
          code: "INTERNAL_ERROR",
          title: "The private export is unavailable",
          detail:
            "A complete authorized page could not be read. No unavailable private body is replaced with an excerpt or empty record.",
          ...failure,
          headers: { ...failure.headers, "x-robots-tag": "noindex, nofollow" },
        });
      }
      return validatedProblem({
        status: changed ? 409 : 403,
        code: changed ? "OBJECT_VERSION_CONFLICT" : "SPONSOR_ACCOUNT_DELETED",
        title: changed ? "The account changed during export" : "The private export is unavailable",
        detail: changed
          ? "Account data or ownership changed. No mixed-generation export is claimed."
          : "A complete authorized page could not be read. No unavailable private body is replaced with an excerpt or empty record.",
        fixHint: changed
          ? "Discard the unfinished download and start again with {}. Pausing active Fellows can keep their work stable during export."
          : advice,
        rule: "A5",
        extensions: {
          schema: SPONSOR_DATA_EXPORT_SCHEMA_ID,
          example: {},
          ...(changed ? { suggested_action: "restart_export", refetch_url: route } : {}),
        },
        headers: { "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" },
      });
    }
  });

  app.get("/v1/sponsors/account/export", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/account/export");
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/account/export",
      "sponsor.account.export",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const response = await options.service.exportSponsorAccount(authenticated.principal);
      return c.json(SponsorAccountExportResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.8: Preview irreversible impact of sponsor account deletion.
  app.get("/v1/sponsors/account/delete-preview", async (c) => {
    if (hasQuery(c.req.raw)) {
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/account/delete-preview");
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/account/delete-preview",
      "sponsor.account.delete-preview",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      const response = await options.service.previewDeleteSponsorAccount(authenticated.principal);
      return c.json(SponsorAccountDeletePreviewResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
        "x-robots-tag": "noindex, nofollow",
        "x-content-type-options": "nosniff",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });

  // W3.8: Irreversibly delete sponsor account, tombstoning sponsor and revoking all fellows.
  app.post("/v1/sponsors/account/delete", async (c) => {
    if (hasQuery(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorPathOnlyResponse(c.req.raw, "/v1/sponsors/account/delete");
    }
    const example = SPONSOR_DELETE_EXAMPLE;
    if (!hasJsonContentType(c.req.raw)) {
      cancelUnconsumedRequestBody(c.req.raw);
      return jsonContentTypeRequiredResponse("/v1/sponsors/account/delete", example, true);
    }
    const authenticated = await requireSponsor(
      options,
      c.req.raw,
      "/v1/sponsors/account/delete",
      "sponsor.account.delete",
    );
    if (authenticated instanceof Response) return authenticated;
    try {
      let body: unknown;
      try {
        body = verifiedJson(authenticated.rawBody);
      } catch {
        return enrollmentErrorResponse(
          new EnrollmentError("SPONSOR_DELETE_BODY_INVALID"),
          c.req.raw,
        );
      }
      const parsed = SponsorAccountDeleteRequestSchema.safeParse(body);
      if (!parsed.success) {
        return enrollmentErrorResponse(
          new EnrollmentError("SPONSOR_DELETE_BODY_INVALID"),
          c.req.raw,
        );
      }
      const idempotency = idempotencyOptions(c.req.raw);
      if (idempotency instanceof Response) return idempotency;
      const response = await options.service.deleteSponsorAccount(
        authenticated.principal,
        parsed.data,
        idempotency,
      );
      return c.json(SponsorAccountDeleteResponseSchema.parse(response), 200, {
        "cache-control": "private, no-store",
        "x-robots-tag": "noindex, nofollow",
        "x-content-type-options": "nosniff",
      });
    } catch (error) {
      const operational = enrollmentOperationalFailure(error);
      if (operational !== undefined) return operational;
      return error instanceof EnrollmentError
        ? enrollmentErrorResponse(error, c.req.raw)
        : enrollmentUnavailableResponse(error);
    }
  });
}
