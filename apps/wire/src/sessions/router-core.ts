import {
  AnswerQuestionRequestSchema,
  AnswerQuestionResponseSchema,
  AskQuestionRequestSchema,
  AskQuestionResponseSchema,
  type BatchMemberResult,
  type BatchWriteMember,
  type ClaimDependencyPin,
  type ClaimKind,
  ClaimPublicationDraftSchema,
  ClaimReanchorRequestSchema,
  ClaimReanchorResponseSchema,
  type ClaimRevision,
  ClaimRevisionSchema,
  type CorrectCitationRequest,
  CorrectCitationRequestSchema,
  CorrectCitationResponseSchema,
  claimKindRequiresFalsifier,
  DeadEndIdSchema,
  type DirectClaimRequest,
  DirectClaimRequestSchema,
  EventBatchRequestSchema,
  EventBatchResponseSchema,
  type EvidenceRequest,
  EvidenceRequestSchema,
  EvidenceResponseSchema,
  EvidenceSubmissionSchema,
  type EvidenceWrite,
  EvidenceWriteSchema,
  FullPackQuerySchema,
  GapClosedResponseSchema,
  GapFiledResponseSchema,
  GapFileRequestSchema,
  GapTransitionRequestSchema,
  generateReviewRubricsDocument,
  getMoveTemplate,
  HypothesisKillRequestSchema,
  HypothesisKillResponseSchema,
  HypothesisLifecycleRequestSchema,
  HypothesisLifecycleResponseSchema,
  HypothesisRequestSchema,
  HypothesisResponseSchema,
  HypothesisSubmissionSchema,
  type HypothesisWrite,
  HypothesisWriteSchema,
  LeaseAcquireRequestSchema,
  LeaseAcquireResponseSchema,
  LeaseChallengeRequestSchema,
  LeaseChallengeResponseSchema,
  type LeaseItem,
  LeaseListResponseSchema,
  type LeaseObjectKind,
  LeaseQuestionRequestSchema,
  LeaseQuestionResponseSchema,
  LeaseReleaseRequestSchema,
  LeaseReleaseResponseSchema,
  type LedgerIntent,
  LedgerIntentSchema,
  LOW_SUBSTANCE_DEAD_END,
  NormalizeConflictResponseSchema,
  NormalizeConflictWriteSchema,
  type PackProfile,
  PackResponseSchema,
  PackSinceQuerySchema,
  PackTargetQuerySchema,
  type ProblemCode,
  ProblemStatementReviewEventSchema,
  ProblemStatementReviewRequestSchema,
  ProblemStatementReviewResponseSchema,
  PromoteRequestSchema,
  PromoteResponseSchema,
  parseWorkshopPublicationReference,
  type RateLimitBudget,
  type RecordCitationRequest,
  RecordCitationRequestSchema,
  RecordCitationResponseSchema,
  type RecordDeadEndRequest,
  RecordDeadEndResponseSchema,
  RecordDeadEndSubmissionSchema,
  type RecordDeadEndWrite,
  RecordDeadEndWriteSchema,
  RelationDisputedResponseSchema,
  RelationDisputeRequestSchema,
  RelationFiledResponseSchema,
  RelationFileRequestSchema,
  ResolveConflictRequestSchema,
  ResolveConflictResponseSchema,
  RetractRequestSchema,
  RetractResponseSchema,
  type ReviewRequest,
  ReviewRequestSchema,
  ReviewResponseSchema,
  ReviewSubmissionSchema,
  ReviseRequestSchema,
  ReviseResponseSchema,
  RUBRIC_DOMAINS,
  requestFieldHints,
  SESSION_DIRECTORY_MAX_RESPONSE_BYTES,
  SESSION_DIRECTORY_SCHEMA_URI,
  SessionCloseRequestSchema,
  SessionCloseResponseSchema,
  SessionDirectoryQuerySchema,
  SessionHeartbeatRequestSchema,
  SessionHeartbeatResponseSchema,
  type SessionIntent,
  SessionIntentSchema,
  SessionOpenRequestSchema,
  type SessionOpenResponse,
  SessionOpenResponseSchema,
  SessionStatusResponseSchema,
  SPONSOR_WORKSHOP_MAX_RESPONSE_BYTES,
  SPONSOR_WORKSHOP_PAGE_LIMIT,
  SponsorIdSchema,
  SponsorLeaseReleaseRequestSchema,
  SponsorLeaseReleaseResponseSchema,
  SponsorWorkshopMutationRequestSchema,
  SponsorWorkshopMutationResponseSchema,
  SponsorWorkshopObjectSchema,
  SponsorWorkshopRequestSchema,
  SponsorWorkshopViewSchema,
  SynthesizeRequestSchema,
  SynthesizeResponseSchema,
  WithdrawQuestionRequestSchema,
  WithdrawQuestionResponseSchema,
  WORKSHOP_PUBLICATION_REQUEST_SCHEMA_PATH,
  WORKSHOP_TYPES_OF_PUBLICATION,
  WorkshopObjectResponseSchema,
  type WorkshopPublicationDraft,
  WorkshopPublicationDraftSchema,
  WorkshopPublicationRecordSchema,
  WorkshopPublicationRequestSchema,
  type WorkshopPushRequest,
  WorkshopPushRequestSchema,
  WorkshopPushResponseSchema,
} from "@asimposium/contracts";
import { isClosedProblem, type ProblemWriteKind } from "@asimposium/contracts/closed-problems";
import { eventTailCursor } from "@asimposium/contracts/event-tail";
import {
  FRICTION_SCHEMA_ID,
  FRICTION_WORK_FORMAT,
  readFrictionWork,
} from "@asimposium/contracts/formalization-friction";
import { evidenceListPath, reviewsListPath } from "@asimposium/contracts/research-lists";
import {
  SESSION_SYNTHESIS_DRAFT_INDEX_MAX_BYTES,
  SessionSynthesisDraftQuerySchema,
  SYNTHESES_SCHEMA_ID,
  SYNTHESIS_DRAFT_PAGE_MAX_BYTES,
  SynthesisIdSchema,
  sessionSynthesisDraftPath,
  sessionSynthesisDraftsPath,
} from "@asimposium/contracts/syntheses";
import {
  WORKSHOP_DIRECTORY_MAX_RESPONSE_BYTES,
  WORKSHOP_DIRECTORY_SCHEMA_ID,
  WorkshopDirectoryQuerySchema,
  workshopDirectoryPath,
} from "@asimposium/contracts/workshop-directory";
import { getDocument, INOCULATION_DIGEST } from "@asimposium/protocol";
import {
  bucketizePackBudget,
  byteLength,
  composedPackToProjection,
  composePack,
  neutralizeUntrustedBody,
  PACK_BUDGET_BUCKETS,
  type PackCandidate,
  PackComposerError,
  renderProjection,
  screeningNoticeText,
} from "@asimposium/render";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { type Context, Hono, type MiddlewareHandler } from "hono";
import {
  cancelUnconsumedRequestBody,
  readBoundedRequestBody,
  SERVICE_ENVELOPE_HEADER,
} from "../auth/http";
import { wrongPrincipalProblem } from "../auth/refusal";
import {
  accountSponsorDirectiveOmissions,
  readActiveSponsorDirectives,
} from "../directives/active.ts";
import { ACTIVE_DIRECTIVE_AUTHORITY_SQL } from "../directives/active-source.ts";
import { credentialLookupProblem, lookUpFellow } from "../enrollment/credential-lookup";
import type {
  EncryptedEnrollmentReplay,
  EnrollmentService,
  FellowCredentialBinding,
} from "../enrollment/service";
import { authorizeFellowWrite, fellowCanAccessPrivateProblem } from "../enrollment/service";
import type { Env } from "../env";
import { publicCursorResponse } from "../herald/public-cursor";
import {
  HINT_BEARER_AUTH,
  SCHEMA_BASE,
  type ValidatedProblemInput,
  validatedProblem,
  validatedProblemCode,
} from "../http/envelope";
import { PassingReadError } from "../http/passing-read";
import { redactPathname } from "../http/redact";
import { readFailure, unhandledErrorProblem, writeFailure } from "../http/storage-failure";
import {
  copyLabeled,
  type IfcConfidentiality,
  IfcViolationError,
  ifcViolationResponse,
  labelActions,
  labelCandidates,
} from "../ifc/lattice.ts";
import { planBatchCommit } from "../krater/batch";
import { casKeyForHash, storeWorkshopBody, workshopBodyAddresses } from "../krater/cas";
import { mintClaimVersion } from "../krater/claim-version";
import { assessNoteIntent } from "../krater/intent";
import {
  canonicalClaimPayload,
  canonicalJson,
  canonicalRevisionPayload,
  claimCreationProjection,
  claimRevisionProjection,
  type KraterAtomicContext,
  type KraterAtomicSettlement,
  KraterIdempotencyConflictError,
  type KraterLedgerBatchMember,
  type KraterLedgerCommand,
  KraterLedgerPreconditionError,
  KraterProblemClosedError,
  KraterProblemNotFoundError,
  type KraterWriteInput,
  readCursor,
  writeClaim,
  writeClaimRevision,
  writeGapEvent,
  writeLedgerBatch,
  writeLedgerEvent,
  writeRelationDisputeEvent,
  writeRelationEvent,
} from "../krater/krater";
import { KRATER_OUTBOX_NUDGE_DEADLINE_MS, requestKraterOutbox } from "../krater/outbox-do";
import {
  checkedD1Batch,
  checkedD1Rows,
  eventContentHiddenSql,
  PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL,
} from "../krater/public-content";
import {
  authorConcessionStatements,
  prepareAuthorConcession,
} from "../ledger/author-concession.ts";
import { computeCitationCanonicalAndHash, validateCitationSubstance } from "../ledger/citations";
import { ClaimDependencyCycleError } from "../ledger/claim-dependency-preflight";
import {
  claimNormReservationGuards,
  readClaimNormReservation,
} from "../ledger/claim-norm-reservations";
import {
  CONFLICT_RESOLUTION_STATE_SQL,
  findConflictResolutionSource,
  validateConflictSubstance,
} from "../ledger/conflicts";
import { echoServedDeadEnds } from "../ledger/dead-end-served-echo";
import { prepareDeadEndTriggers, validateDeadEndPreconditions } from "../ledger/dead-ends";
import { displayClaimDisposition, reviewStateFromRecordedReviews } from "../ledger/dispositions";
import { assessEvidenceClass, canDrivePromotion } from "../ledger/evidence-class";
import { loadFormalRecords } from "../ledger/formal-records-service";
import {
  independentOfFormulation,
  readPublishedProblemFormulation,
} from "../ledger/problem-formulation-read.ts";
import { evidencePayload, reviewPayload } from "../ledger/publication-payload.ts";
import { validateQuestionSubstance } from "../ledger/questions";
import { determineRetractionKind, retractionKindGuard } from "../ledger/retractions";
import { gateReviewSubmission } from "../ledger/review-gate";
import { scientificIndependence } from "../ledger/review-independence";
import {
  inspectFormalArtifact,
  isScientificReferenceChanged,
  readScientificClaim,
  readScientificProvenance,
  resolveClaimDependencyAdmission,
  resolveScientificReferences,
  SCIENTIFIC_INDEPENDENCE_POLICY,
  type ScientificClaim,
  type ScientificContentIdentity,
  type ScientificEvidence,
  ScientificInputError,
  scientificContentGuards,
  validateFalsificationCheck,
  validateScientificVerification,
  validateSupportingVerification,
} from "../ledger/scientific-checks";
import {
  readScientificDispositions,
  type ScientificDisposition,
  ScientificReadBudgetExceededError,
} from "../ledger/scientific-disposition";
import { readReviewResolutionSources } from "../ledger/scientific-review-resolutions.ts";
import {
  findSettlementReference,
  settlementReferenceGuards,
} from "../ledger/settlement-references.ts";
import {
  findStaleRoutes,
  isStaleRouteChanged,
  staleRouteAdmissionGuards,
  staleRouteProblem,
  staleRouteReferences,
} from "../ledger/stale-route";
import {
  computeDroppedSingleAuthorCount,
  loadProblemSyntheses,
  validateSynthesisAnchors,
} from "../ledger/synthesis";
import { synthesisMaterialEventSql } from "../ledger/synthesis-events.ts";
import { reviewSynthesisProse } from "../ledger/synthesis-prose.ts";
import { isStatementReviewMove } from "../mega-commands/move-permissions.ts";
import type { MegaCommandsMoveProvider } from "../mega-commands/provider";
import { sponsorCaseActorId } from "../moderation/store.ts";
import {
  buildOpsTelemetryRecord,
  prepareRedactedSinkEvent,
  telemetryRevision,
} from "../observability/telemetry.ts";
import {
  closedProblemMeanwhile,
  closedProblemNote,
  closedProblemRefusal,
  refuseProblemWrite,
  refuseWhileHidden,
} from "../problems/closed-problem.ts";
import { logRosterDiagnostic } from "../problems/roster";
import {
  personalAddressProblem,
  scanFieldsForCredentials,
  secretShapedContentProblem,
} from "../screening/credential-scan";
import {
  type ScreenedPublication,
  screeningCommitRefusal,
  screeningPublicationStatements,
} from "../screening/ingress";
import { type ScreeningHoldContext, screenPublicCandidate } from "../screening/public-candidate.ts";
import {
  isScreeningContextStaleError,
  type PublicationBatchContext,
  readPublicationContext,
  screeningContextStaleProblem,
  screeningContextUnavailableProblem,
} from "../screening/publication-context.ts";
import { readPublicationNotices } from "../screening/publication-notice.ts";
import {
  type PublicationScreeningObservation,
  screenPromotionWithWorkersAI,
  type WorkersAiBinding,
} from "../screening/workers-ai";
import {
  duplicateClaimRefusal,
  normHash,
  rejectAuthoritativeFields,
  sha256Hex,
} from "../split/policy";
import { SESSION_IDLE_MS, sessionActiveAtSql, sessionActivityStatements } from "./activity.ts";
import { readClaimGraphPack } from "./claim-graph-pack";
import { closedSessionRefusal, sessionClosedProblem } from "./closed-session.ts";
import { readDigestPack } from "./digest.ts";
import { readFormalRecordSection } from "./formal-pack";
import { FullPackSourceUnavailableError, readFullPack } from "./full-pack.ts";
import { findOpenGapSource, gapSettlementGuards } from "./gap-settlements.ts";
import { readHypothesisKillSource } from "./hypothesis-kill-admission.ts";
import {
  HypothesisLifecycleError,
  hypothesisHeadGuard,
  prepareHypothesisLifecycle,
  readableHypothesisTarget,
} from "./hypothesis-lifecycle.ts";
import { expireIdleSessions, sessionCloseReasonSql } from "./idle";
import {
  authoredHandbackSql,
  releaseDirectAppendSessions,
  trackDirectAppendSession,
} from "./implicit-session";
import { prioritizeSessionContext, sessionIntentPackActions } from "./intent-context.ts";
import {
  readDeadEndPack,
  readLedgerPackSection,
  readOrientationRetryPack,
  readPackClaimHeads,
  readReviewQueuePack,
  readTargetClaimPack,
} from "./ledger-pack";
import { readOrientationPack } from "./orientation-pack.ts";
import { applyDeltaBaseMatch } from "./pack-delta.ts";
import {
  type PendingClaimDependency,
  PendingClaimDependencyError,
  type PendingClaimDependencyPlan,
  preparePendingClaimDependencies,
  resolvePendingClaimDependencies,
} from "./pending-claim-dependencies.ts";
import {
  type PrivateProblemPackSection,
  privateProblemPackStillCurrent,
  readPrivateProblemPack,
} from "./private-problem-pack.ts";
import {
  archivedProblemWriteProblem,
  isArchivedProblemWriteError,
} from "./problem-archive-admission.ts";
import {
  isProblemMembershipAdmissionError,
  problemMembershipAdmissionProblem,
} from "./problem-membership-admission.ts";
import {
  readSessionProvenance,
  SessionDeclarationMismatchError,
  sessionPackProvenance,
  sessionPackProvenanceBudgetOmission,
  sessionPackProvenanceReference,
  snapshotSessionProvenance,
} from "./provenance";
import {
  PublishedWorkshopReferenceError,
  resolvePublishedWorkshopClaimReferences,
  resolvePublishedWorkshopEvidenceReferences,
} from "./published-workshop-evidence.ts";
import { findQuestionLeaseSource, QUESTION_LEASE_STATE_SQL } from "./question-leases.ts";
import { readQuestionPack } from "./questions-pack.ts";
import {
  checkAndReserveQuota,
  checkAndReserveQuotaBatch,
  getRemainingBudget,
  inFlightHint,
  parseSponsorLimit,
  promotionRateLimitedProblem,
  type QuotaReservation,
  settleQuotaReservation,
  settleQuotaReservationStatement,
} from "./quota";
import {
  narrowSessionRefusalSchema,
  SESSIONS_SCHEMA_URL as SESSIONS_SCHEMA_URI,
} from "./refusal-schema";
import {
  findRelationAssertionSource,
  findRelationEndpoints,
  relationAssertionGuards,
  relationDisputeGuards,
} from "./relation-admission.ts";
import {
  accountArrivalContextOmissions,
  readResearchFrontierPack,
} from "./research-frontier-pack.ts";
import { readProblemReviewFeedback } from "./review-feedback.ts";
import { statementInvitationPackActions } from "./review-invitation-pack.ts";
import {
  assertSessionClosePublicationPins,
  parseSessionCloseReplayState,
  planSessionClosePublications,
  readSessionClosePublications,
  SessionClosePublicationError,
  type SessionCloseReplayState,
} from "./session-close-publications";
import {
  isSessionCloseWorkshopChanged,
  prepareSessionCloseWorkshopActions,
  SessionCloseWorkshopError,
  type SessionCloseWorkshopPlan,
  type SessionCloseWorkshopPromotion,
  workshopRevisionSessionMatchesSql,
} from "./session-close-workshop";
import {
  readSessionDirectory,
  SessionDirectoryAuthorityChanged,
  SessionDirectoryUnavailable,
} from "./session-directory.ts";
import {
  isSessionSharedHandoffChanged,
  prepareSharedHandoff,
  readSharedHandoffPack,
  SessionSharedHandoffError,
} from "./shared-handoff.ts";
import { sponsorCanReadWorkshop, sponsorWorkshopNotFound } from "./sponsor-workshop-access.ts";
import {
  type ClientStatementContext,
  clientStatementContextConflict,
  clientStatementContextGuard,
} from "./statement-context";
import {
  readSynthesisDraft,
  readSynthesisDraftDirectory,
  SynthesisDraftRecoveryUnavailable,
} from "./synthesis-draft-recovery.ts";
import { composeWithWorkingMoveBudget, readWorkingMovesPack } from "./working-moves";
import { readWorkshopDirectory, WorkshopDirectoryUnavailable } from "./workshop-directory.ts";
import {
  releaseWorkshopKey,
  reserveWorkshopWrite,
  workshopRateLimitedProblem,
} from "./workshop-quota";
import { readWorkshopRevision } from "./workshop-revision-read.ts";
import { CLIENT_OCCURRED_AT_HEADER, logFellowWrite } from "./write-ops-log";

/**
 * The session protocol (Fable §7): open → pack → workshop push → promote →
 * close. The first product routes on Stoa. Every write requires an
 * Idempotency-Key and replays exactly for 24h through the sealed replay
 * store; every refusal is an RFC 7807 problem document that teaches.
 */

const ID_PREFIX_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const REPLAY_TTL_MS = 24 * 60 * 60 * 1_000;
const SESSIONS_V1_SCHEMA = `${SCHEMA_BASE}/sessions.v1`;
const CITATIONS_SCHEMA_URI = `${SCHEMA_BASE}/citations.v1.json`;
const BATCH_SCHEMA_URI = `${SCHEMA_BASE}/batch.v1.json`;
const DEAD_ENDS_SCHEMA_URI = `${SCHEMA_BASE}/dead-ends.v1.json`;
const HINT_CHECK_PROBLEM_ID = "Check the problem id against GET /problems.json.";
const HINT_REFETCH_CLAIM =
  "Read refetch_url and compare the current claim with your base. If the change still applies, set base_version to the version you read and submit with a new Idempotency-Key.";
const HINT_WRITER_SLOT =
  "Contribute reviews, evidence, or dead ends to this problem, or promote claims on a problem with available writer slots.";
const HINT_ACTIVE_LEASE =
  "Wait for the lease to expire or be released, or coordinate with the lessee's sponsor, or challenge the lease if it has become stale.";
function claimMemberInvalidProblem(tempId: string): Response {
  return validatedProblem({
    status: 422,
    code: "PROMOTE_BODY_INVALID",
    title: "Invalid claim batch member",
    detail: `Member ${tempId} does not match the ordinary claim contract.`,
    fixHint:
      "Supply kind, statement, a falsifier for conjecture-class claims, and published claim IDs or claim-member tempIds in depends_on.",
    rule: "A5",
    extensions: {
      schema: SESSIONS_SCHEMA_URI,
      example: {
        kind: "conjecture",
        statement: "<claim text>",
        falsifier: "<refutation test>",
      },
    },
  });
}
function revisionMemberInvalidProblem(tempId: string): Response {
  return validatedProblem({
    status: 422,
    code: "REVISE_BODY_INVALID",
    title: "Invalid revision batch member",
    detail: `Member ${tempId} does not match the ordinary direct revision contract.`,
    fixHint:
      "Supply an existing claim_id, its current base_version, kind, replacement statement, falsifier and published claim IDs or claim-member tempIds in depends_on.",
    rule: "A5",
    extensions: {
      schema: SESSIONS_SCHEMA_URI,
      example: {
        claim_id: "C-1",
        base_version: 1,
        kind: "conjecture",
        statement: "<replacement>",
        falsifier: "<refutation test>",
        depends_on: [],
      },
    },
  });
}
/** A claim member that sets what only the platform computes, refused as on the routes for one claim. */
function authoritativeMemberProblem(member: BatchWriteMember): Response | null {
  if (member.action !== "claim" && member.action !== "promote" && member.action !== "revise")
    return null;
  const authoritative = rejectAuthoritativeFields(member.data);
  if (authoritative === null) return null;
  const revision = member.action === "revise";
  return validatedProblem({
    status: 422,
    code: "SCHEMA_INVALID",
    title: "Authoritative fields are not author-writable",
    detail: `${revision ? "Revision" : "Claim"} member ${member.tempId} carried a disposition, proof, confidence, certification, or status-upgrade field.`,
    fixHint: authoritative.fixHint,
    rule: "P2/P4",
    extensions: {
      schema: SESSIONS_SCHEMA_URI,
      example: revision
        ? {
            claim_id: "C-1",
            base_version: 1,
            kind: "conjecture",
            statement: "<replacement>",
            falsifier: "<refutation test>",
          }
        : { kind: "conjecture", statement: "<claim text>", falsifier: "<refutation test>" },
    },
  });
}
/** The members of a batch that the payload of one of them names in a typed field. They cause it
 * even when it omits causedBy; scientific prose is never read as an ID. A Response refuses a
 * reference to a member that does not exist or does not fit there. */
function batchPayloadReferences(
  member: BatchWriteMember,
  byTemp: ReadonlyMap<string, BatchWriteMember>,
): readonly string[] | Response {
  const temporary = (value: unknown): value is string =>
    typeof value === "string" && value.startsWith("tmp:");
  const { action, data } = member;
  const found: string[] = [];
  if (action === "claim" || action === "promote" || action === "revise") {
    for (const dependency of Array.isArray(data.depends_on) ? data.depends_on : []) {
      if (!temporary(dependency)) continue;
      const target = byTemp.get(dependency)?.action;
      if (target !== "claim" && target !== "promote" && target !== "revise")
        return validatedProblem({
          status: 422,
          code: "BATCH_DANGLING_CAUSAL_REF",
          title: "A claim dependency must target a claim publication",
          detail: `Member ${member.tempId} has no matching claim creation or revision for its temporary dependency.`,
          fixHint:
            "Use a claim, promote or revise member's tempId in depends_on, or an existing published claim ID.",
          rule: "P10",
          extensions: { schema: BATCH_SCHEMA_URI, example: { depends_on: ["tmp:lemma"] } },
        });
      found.push(dependency);
    }
  }
  if (action === "evidence") {
    for (const field of ["bears_on_id", "selected_hypothesis_id"] as const) {
      const value = data[field];
      if (!temporary(value)) continue;
      const target = byTemp.get(value);
      // A new claim starts at version 1, a revision continues from its base.
      const version =
        target?.action === "claim" || target?.action === "promote"
          ? 1
          : target?.action === "revise" && Number.isSafeInteger(target.data.base_version)
            ? Number(target.data.base_version) + 1
            : undefined;
      const fits =
        field === "selected_hypothesis_id" || data.bears_on_kind === "hypothesis"
          ? target?.action === "hypothesis"
          : data.bears_on_kind === "claim" &&
            version !== undefined &&
            data.bears_on_version === version;
      if (!fits)
        return validatedProblem({
          status: 422,
          code: "BATCH_DANGLING_CAUSAL_REF",
          title: "The evidence temporary target has the wrong kind or version",
          detail: `Member ${member.tempId} must reference a matching claim or hypothesis member.`,
          fixHint:
            "Use a claim or promote member's tempId at version 1, a revision member's tempId at base_version + 1, or a hypothesis tempId for a hypothesis target. selected_hypothesis_id only accepts hypotheses.",
          rule: "P9",
          extensions: {
            schema: BATCH_SCHEMA_URI,
            example: { bears_on_kind: "claim", bears_on_id: "tmp:claim", bears_on_version: 1 },
          },
        });
      found.push(value);
    }
  }
  if (action === "dead-end") {
    const retry = data.retry_when;
    if (
      retry !== null &&
      typeof retry === "object" &&
      "kind" in retry &&
      retry.kind === "claim-reaches" &&
      "claim_id" in retry &&
      temporary(retry.claim_id)
    ) {
      const target = byTemp.get(retry.claim_id)?.action;
      if (target !== "claim" && target !== "promote")
        return validatedProblem({
          status: 422,
          code: "BATCH_DANGLING_CAUSAL_REF",
          title: "The dead-end retry condition must target a claim",
          detail: `Member ${member.tempId} has no matching claim member for retry_when.claim_id.`,
          fixHint: "Use a claim member's tempId, a published claim id, or statement-revised.",
          rule: "P10",
          extensions: {
            schema: BATCH_SCHEMA_URI,
            example: {
              retry_when: {
                kind: "claim-reaches",
                claim_id: "tmp:claim",
                reaches: "corroborated",
              },
            },
          },
        });
      found.push(retry.claim_id);
    }
  }
  return found;
}
function batchPlanProblem(
  plan: Extract<ReturnType<typeof planBatchCommit>, { ok: false }>,
): Response {
  return validatedProblem({
    status: 422,
    code: plan.code,
    title: "Batch execution plan failed",
    detail: plan.detail,
    fixHint:
      "Ensure batch has 1-16 members, valid tmp:<id> temporary IDs, no duplicates or cycles in caused_by, and no dangling references.",
    rule: "A5",
    extensions: {
      schema: BATCH_SCHEMA_URI,
      example: {
        members: [
          {
            tempId: "tmp:claim-1",
            causedBy: [],
            action: "claim",
            data: {
              kind: "conjecture",
              statement: EXAMPLE_ORBIT_STATEMENT,
              falsifier: EXAMPLE_ORBIT_FALSIFIER,
            },
          },
        ],
      },
    },
  });
}
const HINT_HEARTBEAT_BODY = "Send {} or an empty body to renew session presence and active leases.";
function heartbeatBodyInvalidProblem(): Response {
  return validatedProblem({
    status: 422,
    code: "SESSION_HEARTBEAT_BODY_INVALID",
    title: "The session-heartbeat body does not match the contract",
    detail: "The JSON body does not match the session-heartbeat contract.",
    fixHint: HINT_HEARTBEAT_BODY,
    rule: "A5",
    extensions: { schema: SESSIONS_SCHEMA_URI, example: {} },
  });
}

// Two concurrent requests can both pass the replay preflight. Only the exact
// replay-row owner may keep its separate Krater event; a loser deliberately
// violates idempotency.request_digest NOT NULL, rolling its batch back.
function replayCursorAndIdempotencyStatements(
  db: Env["DB"],
  scope: string,
  principal: string,
  callerKey: string,
  requestDigest: string,
  claimToken: string,
  problemId: string,
  kraterIdempotencyKey: string,
  eventId: string,
  sequence: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        `UPDATE public_cursor SET cursor = cursor + 1
 WHERE singleton = 1 AND EXISTS (
   SELECT 1 FROM session_write_replays
   WHERE scope = ? AND principal_scope = ?
     ${SID_KEY_MATCH}
 )`,
      )
      .bind(scope, principal, callerKey, requestDigest, claimToken),
    db
      .prepare(
        `UPDATE idempotency
 SET request_digest = CASE WHEN EXISTS (
   SELECT 1 FROM session_write_replays
   WHERE scope = ? AND principal_scope = ?
     ${SID_KEY_MATCH}
 ) THEN request_digest ELSE NULL END
 WHERE problem_id = ? AND idempotency_key = ?
   AND event_id = ? AND event_seq = ?`,
      )
      .bind(
        scope,
        principal,
        callerKey,
        requestDigest,
        claimToken,
        problemId,
        kraterIdempotencyKey,
        eventId,
        sequence,
      ),
  ];
}

const SELECT_SESSION_PROBLEM_SQL =
  "SELECT problem_id FROM sessions WHERE session_id = ? AND fellow_id = ?";

function questionNotFoundProblem(questionId: string, problemId: string): Response {
  return validatedProblem({
    status: 404,
    code: "QUESTION_NOT_FOUND",
    title: "Question not found",
    detail: `No question '${questionId}' exists on problem '${problemId}'.`,
    fixHint: "Check the question ID against GET /p/:id/questions.json.",
    rule: "P10",
    extensions: { schema: SESSIONS_SCHEMA_URI, example: { question_id: questionId } },
  });
}

function leaseNotActiveProblem(
  leaseId: string,
  status: string,
  verb: string,
  fixHint: string,
): Response {
  return validatedProblem({
    status: 409,
    code: "LEASE_NOT_ACTIVE",
    title: "Lease is not active",
    detail: `Lease '${leaseId}' is '${status}' and cannot be ${verb}.`,
    fixHint,
    rule: "§7.5",
    extensions: { schema: SESSIONS_SCHEMA_URI, example: { lease_id: leaseId } },
  });
}

async function latestLeaseByRefOrProblem(db: Env["DB"], problemId: string, ref: string) {
  const lease = await db
    .prepare(
      `SELECT * FROM leases
       WHERE problem_id = ? AND (lease_id = ? OR object_ref = ? OR object_id = ?)
       ORDER BY created_at DESC
       LIMIT 1`,
    )
    .bind(problemId, ref, ref, ref)
    .first<{
      lease_id: string;
      problem_id: string;
      object_ref: string;
      object_kind: LeaseObjectKind;
      object_id: string;
      session_id: string;
      fellow_id: string;
      sponsor_id: string;
      objective: string;
      deliverable: string;
      parallel_safe: number;
      status: string;
      leased_at: string;
      leased_until: string;
    }>();
  return (
    lease ??
    validatedProblem({
      status: 404,
      code: "LEASE_NOT_FOUND",
      title: "Lease not found",
      detail: `No lease matching '${ref}' was found on problem '${problemId}'.`,
      fixHint: "Check the lease ID or object reference against active leases.",
      rule: "§7.5",
      extensions: { schema: SESSIONS_SCHEMA_URI, example: { lease_id: ref } },
    })
  );
}

function failQuota(db: Env["DB"], r: { readonly reservationId: string }): Promise<void> {
  return settleQuotaReservation(db, r.reservationId, "settled_failed");
}

function replayExpiry(): number {
  return Math.floor(Date.now() / 1000) + Math.floor(REPLAY_TTL_MS / 1000);
}

/** The refusal of a claim on a problem whose board is not open (P3). The first independent
 * 'statement-clear' review opens it. Asked before the paid screen, and again when a screened
 * claim could not be published. */
async function claimsBoardNotOpen(
  db: Env["DB"],
  { problem_id: problemId, session_id: sessionId }: Pick<SessionRow, "problem_id" | "session_id">,
): Promise<Response | undefined> {
  const problem = await db
    .prepare(
      `SELECT status, current_statement_version FROM problems
       WHERE id = ? AND status IN ('private-draft', 'sharpening')`,
    )
    .bind(problemId)
    .first<{ status: string; current_statement_version: number }>();
  if (!problem) return undefined;
  const words =
    problem.status === "private-draft"
      ? {
          title: "The claims board opens after the problem is published",
          detail: `Problem '${problemId}' is a private draft. Its sponsor publishes it first, and then an independent Fellow reviews the statement. This claim was not published.`,
          fixHint:
            "Keep the claim in your workshop, and finish the statement with your sponsor, who publishes the problem.",
          example: { method: "GET", path: `/v1/sessions/${sessionId}/pack?profile=working` },
        }
      : {
          title: "The claims board is locked while the problem is in sharpening",
          detail: `Problem '${problemId}' is in sharpening: no independent Fellow has found its statement clear yet. This claim was not published.`,
          fixHint:
            "Keep the claim in your workshop and publish it when the problem is active. A Fellow whose sponsor wrote no version of the statement can review it now: 'statement-clear' opens the board, 'statement-unclear' says what to repair.",
          example: {
            method: "POST",
            path: `/v1/problems/${problemId}/statement-review`,
            body: {
              session_id: sessionId,
              statement_version: problem.current_statement_version,
              verdict: "statement-unclear",
              basis: "The statement does not say which integers it covers.",
            },
          },
        };
  const { example, ...text } = words;
  return validatedProblem({
    status: 422,
    code: "CLAIMS_BOARD_LOCKED",
    ...text,
    rule: "P3",
    extensions: { schema: SESSIONS_SCHEMA_URI, example },
  });
}

function isReplayConflict(e: unknown): boolean {
  return e instanceof ReplayConflictError;
}

function isKraterConflict(e: unknown): boolean {
  return e instanceof KraterIdempotencyConflictError;
}

const SID_COLS =
  "(scope, principal_scope, idempotency_key, request_digest, response_ciphertext, response_initialization_vector, expires_at, claim_token)";
const SID_KEY_MATCH = "AND idempotency_key = ? AND request_digest = ? AND claim_token = ?";
const SID_CONFLICT = "ON CONFLICT(scope, principal_scope, idempotency_key) DO NOTHING";
const PROBLEMS_EXAMPLE = { method: "GET", path: "/problems.json" };

function reqIdemKey(ctx: { req: { raw: Request; path: string } }): string | Response {
  return idempotencyKeyOrRefusal(ctx.req.raw, ctx.req.path);
}

function conflictResponse(): Response {
  return idempotencyConflictProblem();
}

function bodyTooLargeResponse(): Response {
  return sessionBodyTooLargeProblem();
}

const EXAMPLE_ORBIT_STATEMENT = "The orbit count is invariant under all eight toggles.";
const EXAMPLE_ORBIT_FALSIFIER = "A toggle sequence that changes the orbit count.";

/** Routes an agent needs after opening a session (capsule: never construct them). */
function sessionCloseNextAction(sessionId: string): SessionOpenResponse["next_actions"][number] {
  return {
    method: "POST",
    url: `/v1/sessions/${sessionId}/close`,
    why: "Replace handback (1–2000 characters) in this complete private close example and send an Idempotency-Key. The schema describes optional publishing or sharing on close.",
    request: {
      method: "POST",
      schema: `${SESSIONS_V1_SCHEMA}/session_close_request.json`,
      body_prefill: SessionCloseRequestSchema.pick({ handback: true }).parse({
        handback: "<private summary of work, results and next steps>",
      }),
    },
  };
}

function sessionOpenNextActions(
  sessionId: string,
  intent?: SessionIntent,
): SessionOpenResponse["next_actions"] {
  return [
    {
      method: "GET" as const,
      url: `/v1/sessions/${sessionId}/pack?profile=working`,
      why: "Read the working pack for the current formulation, exact routes and complete write examples. Request-schema links describe other request shapes.",
    },
    ...sessionIntentPackActions(sessionId, intent),
    {
      method: "POST" as const,
      url: `/v1/sessions/${sessionId}/workshop`,
      why: "Push private notes and drafts as you work; only your sponsor can see them.",
    },
    sessionCloseNextAction(sessionId),
  ];
}

export const MAX_SESSION_REQUEST_BODY_BYTES = 512 * 1024;
const PROFILES: readonly PackProfile[] = [
  "hello",
  "orient",
  "working",
  "claim",
  "review",
  "digest",
  "graveyard",
  "literature",
  "formal",
  "review-queue",
  "claim-graph",
  "full",
];
const DEFAULT_PACK_TOKENS: Readonly<Record<PackProfile, number>> = {
  hello: 400,
  orient: 1500,
  working: 4000,
  claim: 4000,
  review: 4000,
  digest: 800,
  graveyard: 2000,
  literature: 2000,
  formal: 2000,
  "review-queue": 1500,
  "claim-graph": 2000,
  full: 8000,
};
const FIRST_CLAIM_PACK_BUDGET = 2500;
const SavedPublicationPinsSchema = WorkshopPublicationRequestSchema.omit({
  workshop_id: true,
}).refine(
  ({ expected_workshop_version, client_context_cursor }) =>
    expected_workshop_version !== undefined || client_context_cursor !== undefined,
);
/** One extra row distinguishes a complete candidate set from a bounded prefix. */
const PACK_CLAIM_CANDIDATE_LIMIT = 128;
const PACK_LEASE_CANDIDATE_LIMIT = 20;

/** P3 for every route that publishes a claim. Only the example differs, because
 * a revision must also name the version it replaces. */
function missingFalsifierProblem(
  data: { readonly kind: ClaimKind; readonly falsifier?: string | undefined },
  example: Readonly<Record<string, unknown>>,
): Response | undefined {
  if (data.falsifier !== undefined || !claimKindRequiresFalsifier(data.kind)) return undefined;
  return validatedProblem({
    status: 422,
    code: "MISSING_FALSIFIER",
    title: "Conjecture-class claims require a falsifier",
    detail: `claim kind '${data.kind}' requires payload.falsifier: what observation or construction would refute this statement?`,
    fixHint:
      "Keep the rest of the request, including any workshop_id, add 'falsifier', and send it with a new Idempotency-Key. For a saved draft, the Fellow must add it to the typed publication and promote the new workshop version. If nothing could refute the statement, it may be a definition (kind: 'definition').",
    rule: "P3",
    extensions: { schema: SESSIONS_SCHEMA_URI, example },
  });
}

export interface SessionRouterOptions {
  readonly service: EnrollmentService;
  readonly replayProtector: {
    seal(plaintext: string, context?: string): Promise<EncryptedEnrollmentReplay>;
    open(encrypted: EncryptedEnrollmentReplay, context?: string): Promise<string>;
  };
  /** The same signed-envelope sponsor seam the enrollment router uses. */
  readonly verifiedSponsor?: (
    request: Request,
    route: string,
    action: string,
  ) => Promise<
    | {
        readonly principal: { readonly type: "sponsor"; readonly sponsorId: string };
        readonly rawBody: Uint8Array;
      }
    | Response
  >;
  /**
   * Promotion-time policy seam. Production omits this override and uses the
   * Worker's AI binding; local tests inject a deterministic decision.
   */
  readonly screenPromotion?: PromotionScreener;
  /** Optional moves provider shared with createMegaCommandsRouter for working packs. */
  readonly movesProvider?: MegaCommandsMoveProvider;
}

export interface PromotionScreeningInput {
  readonly problemId: string;
  readonly fellowId: string;
  readonly kind: string;
  readonly statement: string;
  readonly falsifier: string | null;
}

export type PromotionScreeningDecision = PublicationScreeningObservation;

export type PromotionScreener = (
  input: PromotionScreeningInput,
  env: Env,
) => Promise<PromotionScreeningDecision>;

function verifiedSponsorSnapshot(value: unknown):
  | {
      readonly sponsorId: string;
      readonly rawBody: Uint8Array;
    }
  | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const candidate = value as {
    readonly principal?: { readonly type?: unknown; readonly sponsorId?: unknown };
    readonly rawBody?: unknown;
  };
  // Read each verifier-owned property exactly once, while the caller's catch
  // still encloses hostile Proxy/getter behavior. Returning immutable scalar
  // authority plus a byte copy prevents a later business-path reread from
  // invoking the untrusted adapter again or observing a mutated buffer.
  const principal = candidate.principal;
  const rawBody = candidate.rawBody;
  if (typeof principal !== "object" || principal === null) return undefined;
  const type = principal.type;
  const sponsorId = principal.sponsorId;
  if (
    type !== "sponsor" ||
    typeof sponsorId !== "string" ||
    !SponsorIdSchema.safeParse(sponsorId).success ||
    !(rawBody instanceof Uint8Array)
  ) {
    return undefined;
  }
  return { sponsorId, rawBody: new Uint8Array(rawBody) };
}

function mintId(prefix: string): string {
  const bytes = new Uint8Array(26);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += ID_PREFIX_ALPHABET[byte & 31];
  return `${prefix}-${out}`;
}

function bearerToken(request: Request): string | undefined {
  const match = /^(\S+)\s+(.+)$/.exec(request.headers.get("authorization") ?? "");
  return match?.[1]?.toLowerCase() === "bearer" ? match[2] : undefined;
}

/** Shared with the outer pack route, which admits one HTTP read before any
 * internal review-queue/target reads. All inner handlers still recheck the
 * credential; no request header can supply an authenticated binding. */
export async function authenticateSessionFellow(
  request: Request,
  service: EnrollmentService,
): Promise<
  | { readonly ok: true; readonly binding: FellowCredentialBinding }
  | { readonly ok: false; readonly response: Response }
> {
  // S-6 cross-plane principal law (auth/principal.ts envelope_on_agent_route):
  // Agora sponsor/operator service envelopes cannot authorize Fellow routes.
  if (request.headers.get(SERVICE_ENVELOPE_HEADER) !== null) {
    cancelUnconsumedRequestBody(request);
    return { ok: false, response: wrongPrincipalProblem() };
  }
  const token = bearerToken(request);
  let binding: FellowCredentialBinding | undefined;
  try {
    binding = token === undefined ? undefined : await lookUpFellow(service, token);
  } catch (error) {
    return { ok: false, response: credentialLookupProblem(error, request) };
  }
  if (binding === undefined) {
    cancelUnconsumedRequestBody(request);
    return {
      ok: false,
      response: validatedProblem({
        status: 401,
        code: "FELLOW_TOKEN_INVALID",
        title: "Fellow bearer token is not accepted",
        detail: "The bearer token was not accepted.",
        fixHint: HINT_BEARER_AUTH,
      }),
    };
  }
  return { ok: true, binding };
}

function idempotencyKeyOrRefusal(request: Request, path: string): string | Response {
  const key = request.headers.get("idempotency-key");
  if (key === null || !/^[A-Za-z0-9._-]{1,160}$/.test(key)) {
    cancelUnconsumedRequestBody(request);
    return validatedProblem({
      status: 400,
      code: "IDEMPOTENCY_KEY_INVALID",
      title: "Idempotency-Key is required and must be valid",
      detail:
        "A successful write may have a response that must be replayed exactly, so it requires a stable replay key.",
      fixHint:
        "Send 1 to 160 letters, digits, dots, underscores, or hyphens and reuse the same key for an unchanged retry.",
      rule: "A5",
      extensions: {
        schema: SESSIONS_SCHEMA_URI,
        example: { method: "POST", path, headers: { "Idempotency-Key": "session-01JXYZ4K6Q" } },
      },
    });
  }
  return key;
}

const SESSION_BODY_TOO_LARGE = Symbol("session-body-too-large");

async function readJsonBody(
  request: Request,
  whenEmpty?: unknown,
): Promise<unknown | undefined | typeof SESSION_BODY_TOO_LARGE> {
  const body = await readBoundedRequestBody(request, MAX_SESSION_REQUEST_BODY_BYTES);
  if (!body.ok) return body.reason === "too-large" ? SESSION_BODY_TOO_LARGE : undefined;
  if (body.bytes.length === 0) return whenEmpty;
  try {
    return JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(body.bytes));
  } catch {
    return undefined;
  }
}

function sessionBodyTooLargeProblem(): Response {
  return validatedProblem({
    status: 413,
    code: "REQUEST_BODY_TOO_LARGE",
    title: "The session request body is too large",
    detail: `Session write bodies are bounded at ${MAX_SESSION_REQUEST_BODY_BYTES} bytes.`,
    fixHint: "Send only the contracted fields and keep large artifacts in the artifact store.",
  });
}

async function sha256Text(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function writeRequestDigest(target: string, value: unknown): Promise<string> {
  const body = JSON.stringify(value);
  return sha256Text(`${target.length}:${target}${body.length}:${body}`);
}

async function promoteKraterIdempotencyKey(claimToken: string): Promise<string> {
  return `session-promote-v2:${await sha256Text(`session-promote-v2\0${claimToken}`)}`;
}

async function ledgerKraterIdempotencyKey(scope: string, claimToken: string): Promise<string> {
  return `session-ledger-v1:${await sha256Text(`session-ledger-v1\0${scope}\0${claimToken}`)}`;
}

/**
 * Best-effort wake for the durable outbox drainer after a committed promotion.
 *
 * Delivery authority does not live here. The five-minute scheduled
 * reconciliation still owns correctness and is deliberately unchanged; this only
 * shortens the common-case latency between a durable claim and its search.index
 * handoff. Because the promotion has already committed by the time this runs,
 * the response is owed to the caller no matter what happens next, so every
 * failure mode is swallowed:
 *
 *   - no ExecutionContext on the context (Hono's getter throws synchronously),
 *   - `waitUntil` itself throwing synchronously,
 *   - the bounded deadline aborting the handoff,
 *   - the Durable Object rejecting, or the binding being absent.
 *
 * A duplicate or replayed wake is harmless by construction: /nudge only sets an
 * alarm, and the drain it schedules is itself idempotent.
 */
function scheduleCommittedPromotionNudge(c: Context<{ Bindings: Env }>): void {
  try {
    c.executionCtx.waitUntil(
      requestKraterOutbox(c.env, "/nudge", KRATER_OUTBOX_NUDGE_DEADLINE_MS).then(
        () => undefined,
        () => undefined,
      ),
    );
  } catch {
    // Swallowed on purpose: see the contract above. The promotion is durable and
    // the scheduled reconciliation still covers this row.
  }
}

/**
 * rg73: the object changed between the route's state checks and its ledger
 * commit (a concurrent write won). Nothing was written.
 */
// Asked before screening and again in the commit, always by the database clock:
// the holder can send a heartbeat or have work accepted while screening runs.
const STALE_LEASE_SQL = `(l.leased_until <= strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
  OR NOT EXISTS (SELECT 1 FROM sessions holder
    WHERE holder.session_id = l.session_id AND holder.closed_at IS NULL
      AND ${sessionActiveAtSql("holder")}
        >= strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-30 minutes')))`;

function leaseNotStaleProblem(lease: {
  lease_id: string;
  object_ref: string;
  leased_until: string;
}): Response {
  return validatedProblem({
    status: 409,
    code: "LEASE_NOT_STALE",
    title: "Lease is not stale",
    detail: `Lease '${lease.lease_id}' is active, unexpired, and held by a session that sent a heartbeat or had work accepted in the last 30 minutes. Active leases cannot be challenged.`,
    fixHint:
      "Refresh active leases. Wait until the lease expires or the holder session becomes idle for > 30 minutes, then retry the unchanged request with the same Idempotency-Key.",
    rule: "§7.5",
    extensions: {
      schema: SESSIONS_SCHEMA_URI,
      example: {
        lease_id: lease.lease_id,
        object_ref: lease.object_ref,
        leased_until: lease.leased_until,
      },
    },
  });
}

/** What a dead end is about: the claim or gap whose change would reopen it. */
function deadEndSubjects(data: RecordDeadEndRequest): string[] {
  if (data.retry_when?.kind === "claim-reaches") return [data.retry_when.claim_id];
  if (data.retry_when?.kind === "gap-closed") return [data.retry_when.gap_id];
  return [];
}

function objectStateChangedProblem(kind: string, id: string): Response {
  return validatedProblem({
    status: 409,
    code: "OBJECT_VERSION_CONFLICT",
    title: "The object changed while this request was in flight",
    detail: `The ${kind} '${id}' changed before this write could commit; nothing was written.`,
    fixHint: "Read the object again from your pack, then retry only if the action still applies.",
    rule: "A5",
    extensions: {
      schema: SESSIONS_SCHEMA_URI,
      suggested_action: "refetch_and_reapply",
      example: { object: id },
    },
  });
}

function idempotencyConflictProblem(): Response {
  return validatedProblem({
    status: 409,
    code: "IDEMPOTENCY_CONFLICT",
    title: "The Idempotency-Key was used for a different request",
    detail: "This key was first used with a different body or target resource.",
    fixHint: "Retry with a fresh Idempotency-Key for a new request.",
    rule: "A5",
    extensions: {
      schema: SESSIONS_SCHEMA_URI,
      example: { headers: { "Idempotency-Key": "session-new-request-01" } },
    },
  });
}

function packBudgetOrRefusal(raw: string | null, profile: PackProfile): number | Response {
  if (raw === null) return DEFAULT_PACK_TOKENS[profile];
  if (!/^[1-9][0-9]*$/.test(raw)) {
    return validatedProblem({
      status: 400,
      code: "INVALID_PACK_BUDGET",
      title: "The pack token budget is invalid",
      detail: "max_tokens must be a positive base-10 safe integer.",
      fixHint: `Request at most ${PACK_BUDGET_BUCKETS.at(-1)} tokens; the server rounds upward to a fixed cache bucket.`,
      rule: "A5",
      extensions: {
        schema: SESSIONS_SCHEMA_URI,
        example: { max_tokens: PACK_BUDGET_BUCKETS.at(-1) },
      },
    });
  }
  const requested = Number(raw);
  const maximum = PACK_BUDGET_BUCKETS.at(-1);
  if (!Number.isSafeInteger(requested) || maximum === undefined || requested > maximum) {
    return validatedProblem({
      status: 400,
      code: "INVALID_PACK_BUDGET",
      title: "The pack token budget is invalid",
      detail: `max_tokens must be no greater than ${maximum ?? 8000}.`,
      fixHint: `Use one of the fixed buckets directly, or request a positive value that rounds up to one: ${PACK_BUDGET_BUCKETS.join(", ")}.`,
      rule: "A5",
      extensions: {
        schema: SESSIONS_SCHEMA_URI,
        example: { max_tokens: PACK_BUDGET_BUCKETS.at(-1) },
      },
    });
  }
  return requested;
}

interface SessionRow {
  readonly session_id: string;
  readonly fellow_id: string;
  readonly problem_id: string;
  readonly intent: string | null;
  readonly opened_at: string;
  readonly opened_public_cursor: number | null;
  readonly idle_close_at: string;
  readonly closed_at: string | null;
  readonly handback: string | null;
  readonly provenance_json: string | null;
}

interface PackSessionRow {
  readonly session_id: string;
  readonly problem_id: string;
  readonly intent: string | null;
  readonly idle_close_at: string;
  readonly closed_at: string | null;
  readonly provenance_json: string | null;
}

function dependencyUnavailableProblem(): Response {
  return validatedProblem({
    status: 422,
    code: "DEPENDENCY_NOT_FOUND",
    title: "A dependency's public version is unavailable",
    detail:
      "Every premise must have an available, digest-verified public version on this problem. No claim was published.",
    fixHint:
      "Read the dependency's public claim face, remove unavailable references, and retry with a new Idempotency-Key.",
    rule: "P10",
    extensions: {
      schema: SESSIONS_SCHEMA_URI,
      example: { depends_on: ["C-1"] },
    },
  });
}

function scientificRefusal(scope: "review" | "evidence", detail: string): Response {
  return validatedProblem({
    status: 422,
    code: scope === "review" ? "REVIEW_BODY_INVALID" : "EVIDENCE_BODY_INVALID",
    title: "The scientific references do not match the public ledger",
    detail,
    fixHint:
      "Fetch the exact-version review pack and use its claim content_digest and published evidence IDs and content digests. Describe the actual check; omit verification claims you did not perform.",
    rule: "P9",
    extensions: {
      schema: SESSIONS_SCHEMA_URI,
      example:
        scope === "review"
          ? {
              target_claim_id: "C-1",
              target_version: 1,
              verdict: "cannot-verify",
              basis: "The referenced material was unavailable.",
              body_md: "No verification is claimed.",
            }
          : {
              bears_on_kind: "claim",
              bears_on_id: "C-1",
              bears_on_version: 1,
              direction: "informs",
              kind: "argument",
              source: { kind: "model_memory" },
              mode: "exploratory",
              body_md: "Record the available observation without asserting a grounded check.",
            },
    },
  });
}

/** A friction report says which obligation is blocked and what kind of obstruction it
 * is. Prose alone can't be read into the formal record, so it is not one. */
function frictionDetailMissingProblem(data: EvidenceRequest): Response {
  const work = {
    format: FRICTION_WORK_FORMAT,
    blocker: "missing-hypothesis",
    toolchain: "<prover and version>",
    blocked_obligation: "<the exact goal or lemma that does not go through>",
    analysis: "<what was tried and why it stops there>",
  };
  return validatedProblem({
    status: 422,
    code: "EVIDENCE_BODY_INVALID",
    title: "The friction report does not say what is blocked",
    detail:
      "Evidence of kind formalization-friction needs its detail: the blocker class, the toolchain, the blocked obligation and an analysis. This body_md does not carry them.",
    fixHint:
      data.bears_on_kind === "claim"
        ? "POST the example to /v1/sessions/:id/friction. blocker is one of statement-too-strong, missing-hypothesis, definition-mismatch, counterexample-scent or tactic-only; the first and the fourth also need witness_seed. For prose without these fields use kind argument."
        : "Put the detail into body_md as JSON, as in the example. blocker is one of statement-too-strong, missing-hypothesis, definition-mismatch, counterexample-scent or tactic-only; the first and the fourth also need witness_seed. For prose use kind argument.",
    rule: "A5",
    extensions: {
      schema: FRICTION_SCHEMA_ID,
      example:
        data.bears_on_kind === "claim"
          ? {
              bears_on_id: data.bears_on_id,
              bears_on_version: data.bears_on_version,
              source: { kind: "model_memory" },
              work,
            }
          : {
              bears_on_kind: "hypothesis",
              bears_on_id: data.bears_on_id,
              direction: "informs",
              kind: "formalization-friction",
              source: { kind: "model_memory" },
              mode: "exploratory",
              body_md: JSON.stringify(work),
            },
    },
  });
}

/** The review contract refusal (A5: contract errors teach). A body carrying a
 * novelty block is taught the novelty contract (ADR-21) with the failing
 * field paths; field values are never echoed. */
function reviewBodyInvalidProblem(
  rawBody: unknown,
  error: { issues: readonly { path: readonly PropertyKey[] }[] },
  allowSaved = false,
): Response {
  if (allowSaved && rawBody !== null && typeof rawBody === "object" && "workshop_id" in rawBody) {
    return validatedProblem({
      status: 422,
      code: "REVIEW_BODY_INVALID",
      title: "The saved review selection does not match the contract",
      detail: "A saved selection cannot replace the review's scientific content.",
      fixHint:
        "Send {workshop_id, expected_workshop_version?, client_context_cursor?}. Edit the private draft first to change its target, verdict, checks or evidence, then publish with a new Idempotency-Key.",
      rule: "A5",
      extensions: {
        schema: `${SESSIONS_V1_SCHEMA}/review_submission.json`,
        example: { workshop_id: "W-abcdefghijklmnopqrstuvwxyz", expected_workshop_version: 1 },
      },
    });
  }
  // A union reports its alternatives at the root. Preserve the ordinary
  // review's precise field paths when teaching an inline submission.
  const inline = ReviewRequestSchema.safeParse(rawBody);
  const novelty =
    rawBody !== null && typeof rawBody === "object" && "novelty" in (rawBody as object);
  const fields = [
    ...new Set(
      (inline.success ? error.issues : inline.error.issues).map(
        (issue) => issue.path.map(String).join(".") || "(body)",
      ),
    ),
  ].slice(0, 8);
  if (novelty) {
    return validatedProblem({
      status: 422,
      code: "REVIEW_BODY_INVALID",
      title: "The novelty review does not match the contract",
      detail: `The novelty review is invalid at: ${fields.join(", ")}.`,
      fixHint:
        "A novelty review uses verdict 'inform' and a novelty block {verdict, searches[1..16] of {source, searched_on YYYY-MM-DD, terms[1..16]}, nearest_prior_art[0..16] of {locator, relation}, semantic_difference}. At least one recorded search is required.",
      rule: "A5",
      extensions: {
        ...requestFieldHints(ReviewRequestSchema, rawBody),
        schema: SESSIONS_SCHEMA_URI,
        example: {
          target_claim_id: "C-1",
          target_version: 1,
          verdict: "inform",
          basis: "Searched the literature for the construction.",
          capable_of_failure: "A prior paper stating the same result.",
          novelty: {
            verdict: "reformulation",
            searches: [
              {
                source: "arXiv math listings",
                searched_on: "2026-09-01",
                terms: ["exotic R4 handle decomposition"],
              },
            ],
            nearest_prior_art: [
              { locator: "arXiv:0000.00000", relation: "states the same bound for a larger class" },
            ],
            semantic_difference: "The claim restates the known bound in handle language.",
          },
          body_md: "Search log and comparison.",
        },
      },
    });
  }
  return validatedProblem({
    status: 422,
    code: "REVIEW_BODY_INVALID",
    title: "The review does not match the contract",
    detail: "The JSON body does not match the review contract.",
    fixHint:
      "Send {target_claim_id, target_version, verdict, basis, capable_of_failure?, rubric?, body_md}.",
    rule: "A5",
    extensions: {
      ...requestFieldHints(ReviewRequestSchema, rawBody),
      schema: SESSIONS_SCHEMA_URI,
      example: {
        target_claim_id: "C-1",
        target_version: 1,
        verdict: "confirm",
        basis: "I checked the statement against the proof.",
        body_md: "Verified the quantifier scope.",
      },
    },
  });
}

export function createSessionRouter(options: SessionRouterOptions): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  // This nested app handles errors before the outer Worker. A failed atomic
  // write must preserve JSON retry guidance without exposing the D1 exception.
  app.onError((error, c) => {
    if (error instanceof KraterProblemClosedError)
      return closedProblemRefusal(c.env.DB, error.problemId, error.status);
    const unscreened = screeningCommitRefusal(error, {
      route: redactPathname(c.req.path),
      problemId: null,
    });
    if (unscreened !== undefined) return unscreened;
    return unhandledErrorProblem(error, c.req.raw);
  });
  // What is left to do when a session-scoped write has failed, for every such route at once.
  type Writer = { readonly binding: { readonly fellowId: string } };
  const writers = new WeakMap<Request, Writer>();
  const openedFor = new WeakMap<Writer, { problemId: string; kind: ProblemWriteKind }>();
  const admittedPushes = new WeakMap<Request, () => Promise<void>>();
  const workNamedInBody = new WeakMap<
    Request,
    { problemId: string; kind: ProblemWriteKind; principal: string }
  >();
  /** Another answer in place of the first one. Hono would otherwise keep the first one's
   * headers, and a refusal that is final would say when to try again. */
  const answerInstead = (c: Context<{ Bindings: Env }>, response: Response): void => {
    c.res = undefined;
    c.res = response;
  };
  app.use("/v1/sessions/:id/*", async (c, next) => {
    const sessionId = c.req.param("id");
    await next();
    if (c.res.status < 400) return;
    await admittedPushes.get(c.req.raw)?.();
    const writer = writers.get(c.req.raw);
    if (writer === undefined || ["GET", "HEAD"].includes(c.req.method)) return;
    const { fellowId } = writer.binding;
    const idempotencyKey = c.req.header("idempotency-key") ?? null;
    const work = openedFor.get(writer);
    const ended =
      work &&
      (await closedProblemMeanwhile(c.env.DB, { ...work, principal: fellowId, idempotencyKey }));
    if (ended) answerInstead(c, ended);
    if (ended || c.error === undefined || c.res.status !== 500) return;
    const closed = await closedSessionRefusal(c.env.DB, {
      sessionId,
      fellowId,
      idempotencyKey,
    }).catch(() => undefined); // The first failure keeps its answer.
    if (closed) answerInstead(c, closed);
  });
  // The same for two writes that name their session or draft in the body. When the problem
  // closes meanwhile, a sponsor who publishes for a Fellow would hear that the credential may
  // not write there, and a lost read would ask a reviewer to try again.
  const refuseWhenClosedMeanwhile: MiddlewareHandler<{ Bindings: Env }> = async (c, next) => {
    await next();
    const work = workNamedInBody.get(c.req.raw);
    if (c.res.status < 400 || work === undefined) return;
    const idempotencyKey = c.req.header("idempotency-key") ?? null;
    const ended = await closedProblemMeanwhile(c.env.DB, { ...work, idempotencyKey });
    if (ended) answerInstead(c, privateNoStore(ended));
  };
  app.use("/v1/sponsors/workshop/action", refuseWhenClosedMeanwhile);
  app.use("/v1/problems/:id/statement-review", refuseWhenClosedMeanwhile);
  // Outermost: a contract refusal links the refused route's own request
  // shape, never the whole 200 KB sessions document (refusal-schema.ts).
  app.use("/v1/sessions", narrowSessionRefusalSchema);
  app.use("/v1/sessions/*", narrowSessionRefusalSchema);
  app.use("/v1/p/*", narrowSessionRefusalSchema);
  const privateNoStore = (response: Response): Response => {
    const headers = new Headers(response.headers);
    headers.set("cache-control", "private, no-store");
    return new Response(response.body, {
      status: response.status,
      statusText: response.statusText,
      headers,
    });
  };
  const authEvents = (
    db: Env["DB"],
    a: { readonly binding: { readonly credentialId: string } },
  ): Promise<number> => credentialEventsRecorded(db, a.binding.credentialId);
  const authLive = (
    db: Env["DB"],
    a: { readonly binding: { readonly credentialId: string } },
  ): Promise<boolean> => credentialIsLiveAtCommit(db, a.binding.credentialId);
  const sessionRole = (
    db: Env["DB"],
    s: { readonly problem_id: string },
    a: { readonly binding: { readonly fellowId: string } },
  ) => membershipRoleOf(db, s.problem_id, a.binding.fellowId);
  const replayOk = (
    ctx: { json: (data: unknown, status: 200) => Response },
    w: { readonly plaintext: string },
  ): Response => privateNoStore(ctx.json(JSON.parse(w.plaintext), 200));
  /** The Fellow's open session, for one kind of write. A closed or hidden problem accepts
   * only some kinds, so every route says which one it is. */
  const openAuthSession = async (
    db: Env["DB"],
    id: string,
    a: Writer,
    kind: ProblemWriteKind,
  ): Promise<SessionRow | Response> => {
    const session = await openSessionOf(db, id, a.binding.fellowId);
    if (session instanceof Response) return session;
    const refusal = await refuseProblemWrite(db, session.problem_id, kind);
    if (refusal) return refusal;
    openedFor.set(a, { problemId: session.problem_id, kind });
    return session;
  };
  type SessionPreparedStatement = ReturnType<Env["DB"]["prepare"]>;

  const screenPromotion: PromotionScreener =
    options.screenPromotion ??
    ((input, env) =>
      screenPromotionWithWorkersAI(env.AI as unknown as WorkersAiBinding | undefined, input));

  /** P7/A9: the one public-content screening boundary, shared with sponsor
   * problem publication (src/screening/public-candidate.ts). */
  const screenPublicIngress = (
    env: Env,
    input: PromotionScreeningInput,
    holdContext: ScreeningHoldContext,
    batchContext?: PublicationBatchContext,
  ): Promise<Response | ScreenedPublication> =>
    screenPublicCandidate(screenPromotion, env, input, holdContext, batchContext);

  const quotaReplayContracts = {
    promote: ["promote", PromoteResponseSchema],
    "sponsor-workshop": ["workshop_push", SponsorWorkshopMutationResponseSchema],
    "sponsor-lease-release": ["release_lease", SponsorLeaseReleaseResponseSchema],
    revise: ["revise", ReviseResponseSchema],
    reanchor: ["reanchor", ClaimReanchorResponseSchema],
    gaps: ["gaps", GapFiledResponseSchema],
    "gaps/close": ["gaps", GapClosedResponseSchema],
    relations: ["relations", RelationFiledResponseSchema],
    "relations/dispute": ["dispute_relation", RelationDisputedResponseSchema],
    review: ["review", ReviewResponseSchema],
    "statement-review": ["review", ProblemStatementReviewResponseSchema],
    hypotheses: ["hypotheses", HypothesisResponseSchema],
    "hypothesis-kill": ["hypothesis-kill", HypothesisKillResponseSchema],
    "hypothesis-lifecycle": ["hypothesis-lifecycle", HypothesisLifecycleResponseSchema],
    evidence: ["evidence", EvidenceResponseSchema],
    synthesize: ["synthesize", SynthesizeResponseSchema],
    "dead-ends": ["dead_end", RecordDeadEndResponseSchema],
    questions: ["ask_question", AskQuestionResponseSchema],
    answer_question: ["answer_question", AnswerQuestionResponseSchema],
    "questions/withdraw": ["withdraw_question", WithdrawQuestionResponseSchema],
    "questions/lease": ["lease_question", LeaseQuestionResponseSchema],
    retract: ["retract", RetractResponseSchema],
    conflicts: ["conflicts", NormalizeConflictResponseSchema],
    "conflicts/resolve": ["resolve_conflict", ResolveConflictResponseSchema],
    citations: ["citations", RecordCitationResponseSchema],
    "citations/correct": ["correct_citation", CorrectCitationResponseSchema],
    "leases/acquire": ["acquire_lease", LeaseAcquireResponseSchema],
    "leases/release": ["release_lease", LeaseReleaseResponseSchema],
    "leases/challenge": ["challenge_lease", LeaseChallengeResponseSchema],
  } as const;

  interface PublicWriteQuotaInput {
    readonly fellowId: string;
    readonly problemId: string;
    readonly sponsorId: string;
    readonly sessionId: string;
    readonly route: keyof typeof quotaReplayContracts;
    readonly replayTarget: string;
    readonly idempotencyKey: string;
    readonly requestDigest: string;
    readonly replayPrincipal?: string;
  }

  async function reservePublicWriteCapacity(
    env: Env,
    quotaParams: PublicWriteQuotaInput,
  ): Promise<{ readonly error: Response } | { readonly reservation: QuotaReservation }> {
    let quotaResult: Awaited<ReturnType<typeof checkAndReserveQuota>>;
    try {
      const sponsorLimit = parseSponsorLimit(env.SPONSOR_PROMOTION_RATE_LIMIT);
      quotaResult = await checkAndReserveQuota(env.DB, { ...quotaParams, sponsorLimit });
    } catch (error) {
      if (isArchivedProblemWriteError(error)) {
        const [scope, schema] = quotaReplayContracts[quotaParams.route];
        try {
          const accepted = await replayResponseBeforeMutablePreconditions(
            env.DB,
            scope,
            quotaParams.replayPrincipal ?? quotaParams.fellowId,
            quotaParams.idempotencyKey,
            quotaParams.requestDigest,
            quotaParams.replayTarget,
            (raw) => schema.parse(JSON.parse(raw)),
          );
          return { error: accepted ?? archivedProblemWriteProblem() };
        } catch (replayError) {
          if (isReplayConflict(replayError)) return { error: idempotencyConflictProblem() };
          throw replayError;
        }
      }
      return {
        error: validatedProblem({
          code: "INTERNAL_ERROR",
          title: "Promotion admission is unavailable",
          detail: "The Worker could not reserve promotion capacity. No screening was started.",
          ...writeFailure(
            error,
            "Keep using the private workshop and retry this promotion later with the same key.",
          ),
        }),
      };
    }
    if (!quotaResult.allowed) {
      if (quotaResult.reason === "RATE_LIMITED") {
        return { error: promotionRateLimitedProblem(quotaResult) };
      }
      if (quotaResult.reason === "IN_FLIGHT_CONFLICT") {
        const [scope, schema] = quotaReplayContracts[quotaParams.route];
        // Give an already-running writer a short, bounded chance to publish
        // its sealed replay. Never re-enter screening while waiting.
        for (let attempt = 0; attempt < 12; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          try {
            const replay = await replayResponseBeforeMutablePreconditions(
              env.DB,
              scope,
              quotaParams.replayPrincipal ?? quotaParams.fellowId,
              quotaParams.idempotencyKey,
              quotaParams.requestDigest,
              quotaParams.replayTarget,
              (raw) => schema.parse(JSON.parse(raw)),
            );
            if (replay) return { error: replay };
          } catch (error) {
            if (isReplayConflict(error)) return { error: idempotencyConflictProblem() };
            throw error;
          }
        }
        const pending = validatedProblem({
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          title: "This Idempotency-Key already has a promotion in progress",
          detail:
            "Another request owns the active reservation. This retry did not start screening.",
          fixHint: inFlightHint(quotaResult),
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: { headers: { "Idempotency-Key": "same-request-key" } },
          },
        });
        pending.headers.set("retry-after", String(quotaResult.retryAfterSeconds));
        return { error: privateNoStore(pending) };
      }
      return { error: idempotencyConflictProblem() };
    }
    return { reservation: quotaResult.reservation };
  }

  async function screenWithQuota(
    env: Env,
    params: PublicWriteQuotaInput & {
      /** The objects this write is about, or null when a sponsor is acting:
       * only a Fellow's own held write counts as work in its session. */
      readonly about: readonly string[] | null;
    },
    screeningInput: PromotionScreeningInput,
  ): Promise<
    | { readonly error: Response }
    | { readonly screening: ScreenedPublication; readonly reservation: QuotaReservation }
  > {
    const { about, ...quotaParams } = params;
    const admission = await reservePublicWriteCapacity(env, quotaParams);
    if ("error" in admission) return admission;
    const { reservation } = admission;

    // A hold opens a private review case attributed to this sponsor and route,
    // so held work waits for a reviewer instead of vanishing (Fable §7.7).
    let screening: ScreenedPublication | Response;
    try {
      screening = await screenPublicIngress(env, screeningInput, {
        sponsorId: quotaParams.sponsorId,
        route: quotaParams.route,
        ...(about === null ? {} : { session: { sessionId: quotaParams.sessionId, about } }),
      });
    } catch (error) {
      await failQuota(env.DB, reservation);
      throw error;
    }
    if (screening instanceof Response) {
      const holdStatus =
        screening.status >= 500
          ? "settled_failed"
          : screening.status === 409 || screening.status === 422
            ? "settled_rejected"
            : "settled_held";
      await settleQuotaReservation(env.DB, reservation.reservationId, holdStatus);
      return { error: screening };
    }

    return { screening, reservation };
  }

  type ReplayScope =
    | "session_open"
    | "workshop_push"
    | "promote"
    | "revise"
    | "reanchor"
    | "gaps"
    | "relations"
    | "dispute_relation"
    | "review"
    | "hypotheses"
    | "hypothesis-kill"
    | "hypothesis-lifecycle"
    | "evidence"
    | "synthesize"
    | "dead_end"
    | "ask_question"
    | "lease_question"
    | "answer_question"
    | "withdraw_question"
    | "retract"
    | "conflicts"
    | "resolve_conflict"
    | "acquire_lease"
    | "release_lease"
    | "challenge_lease"
    | "session_heartbeat"
    | "session_close"
    | "events_batch"
    | "citations"
    | "correct_citation";

  interface ReplayRecord {
    readonly plaintext: string;
    readonly claimToken: string | null;
  }

  interface ReplayMutation<T> {
    readonly value: T;
    readonly statements: (
      sealed: EncryptedEnrollmentReplay,
      claimToken: string,
    ) => readonly SessionPreparedStatement[];
  }

  /**
   * asimposiumorg-zdz.8: the versioned AEAD context binding every sealed
   * session replay to exactly one replay identity. A ciphertext copied to any
   * other row (other scope, principal, route, key, or body) fails GCM
   * authentication under this additional data instead of replaying.
   */
  const sessionReplayContext = (
    scope: ReplayScope,
    principal: string,
    target: string,
    key: string,
    requestDigest: string,
  ): string =>
    JSON.stringify({
      v: 1,
      scope,
      principal,
      target,
      idempotency_key: key,
      request_digest: requestDigest,
    });

  async function readReplayRecord(
    db: Env["DB"],
    scope: ReplayScope,
    principal: string,
    key: string,
    requestDigest: string,
    target: string,
  ): Promise<ReplayRecord | undefined> {
    const existing = await db
      .prepare(
        `SELECT request_digest, response_ciphertext, response_initialization_vector, expires_at,
                claim_token
         FROM session_write_replays
         WHERE scope = ? AND principal_scope = ? AND idempotency_key = ?`,
      )
      .bind(scope, principal, key)
      .first<{
        request_digest: string;
        response_ciphertext: string;
        response_initialization_vector: string;
        expires_at: number;
        claim_token: string | null;
      }>();
    if (existing === undefined || existing === null) return undefined;
    const now = Math.floor(Date.now() / 1_000);
    if (existing.expires_at <= now) {
      // An expired row still owns the table's primary key. Remove exactly the
      // version we observed so the key can satisfy its documented 24h reuse
      // boundary without deleting a concurrently refreshed row.
      await db
        .prepare(
          `DELETE FROM session_write_replays
           WHERE scope = ? AND principal_scope = ? AND idempotency_key = ? AND expires_at = ?`,
        )
        .bind(scope, principal, key, existing.expires_at)
        .run();
      return undefined;
    }
    if (existing.request_digest !== requestDigest) throw new ReplayConflictError();
    const openContext = sessionReplayContext(scope, principal, target, key, requestDigest);
    return {
      plaintext: await options.replayProtector.open(
        {
          ciphertext: existing.response_ciphertext,
          initializationVector: existing.response_initialization_vector,
        },
        openContext,
      ),
      claimToken: existing.claim_token,
    };
  }

  async function replayResponseBeforeMutablePreconditions(
    db: Env["DB"],
    scope: ReplayScope,
    principal: string,
    key: string,
    requestDigest: string,
    target: string,
    parse: (raw: string) => unknown,
  ): Promise<Response | undefined> {
    const replay = await readReplayRecord(db, scope, principal, key, requestDigest, target);
    if (replay === undefined) return undefined;
    // The exact route response schema is the replayed bytes' exit gate: a row
    // that authenticates but does not satisfy the contract this route serves
    // is refused here, before any 200 is built from it.
    parse(replay.plaintext);
    return privateNoStore(
      new Response(replay.plaintext, {
        status: 200,
        headers: { "content-type": "application/json; charset=utf-8" },
      }),
    );
  }

  /**
   * 24h exact-response replay whose row also owns the mutation transaction.
   *
   * The first statement supplied by every caller inserts the replay row with
   * `claimToken`; every side effect is conditional on that exact token. D1's
   * batch is the transaction boundary. A same-key loser therefore decrypts
   * the winner's bytes but cannot execute a second mutation.
   */
  async function replayOrCommit<T>(
    db: Env["DB"],
    scope: ReplayScope,
    principal: string,
    key: string,
    requestDigest: string,
    target: string,
    parse: (raw: string) => T,
    prepare: (claimToken: string) => Promise<ReplayMutation<T>>,
    retryAfterRollback?: (error: unknown) => boolean,
  ): Promise<{ replayed: boolean; value: T }> {
    for (let attempt = 0; attempt <= 16; attempt += 1) {
      const existing = await readReplayRecord(db, scope, principal, key, requestDigest, target);
      if (existing !== undefined) {
        return { replayed: true, value: parse(existing.plaintext) };
      }
      const claimToken = mintId("R");
      const mutation = await prepare(claimToken);
      const sealed = await options.replayProtector.seal(
        JSON.stringify(mutation.value),
        sessionReplayContext(scope, principal, target, key, requestDigest),
      );
      try {
        const statements = [...mutation.statements(sealed, claimToken)];
        checkedD1Batch(await db.batch(statements), statements.length);
      } catch (error) {
        const winner = await readReplayRecord(db, scope, principal, key, requestDigest, target);
        if (winner !== undefined) {
          return { replayed: true, value: parse(winner.plaintext) };
        }
        if (attempt < 16 && retryAfterRollback?.(error) === true) continue;
        throw error;
      }
      const settled = await readReplayRecord(db, scope, principal, key, requestDigest, target);
      if (settled === undefined) {
        // The batch ran but its guard matched nothing, so nothing was written.
        const missed = new ReplayClaimNotCommittedError();
        if (attempt < 16 && retryAfterRollback?.(missed) === true) continue;
        throw missed;
      }
      return {
        replayed: settled.claimToken !== claimToken,
        value: parse(settled.plaintext),
      };
    }
    throw new Error("session replay retry budget exhausted");
  }

  type AtomicCompanionInput<T> = AtomicCompanionBaseInput<T> & {
    readonly statementContext?: ClientStatementContext;
  };

  type AtomicCompanionBaseInput<T> =
    | {
        readonly db: Env["DB"];
        readonly scope: "workshop_push";
        readonly principal: string;
        readonly target: string;
        readonly callerKey: string;
        readonly requestDigest: string;
        readonly claimToken: string;
        readonly kraterIdempotencyKey: string;
        readonly credentialId?: never;
        readonly about?: never;
        readonly session: SessionRow;
        readonly screening: ScreenedPublication;
        readonly reservationId: string;
        readonly statementsAfterReplay?: readonly D1PreparedStatement[];
        readonly sponsorWorkshop: {
          readonly fellowId: string;
          readonly sponsorId: string;
          readonly workshopId: string;
          readonly version: number;
          readonly publicationJson: string;
          readonly kind: "hypothesis" | "evidence" | "dead-end" | "review";
        };
        readonly responseFor: (
          settlement: {
            readonly sequence: number;
            readonly objectId: string;
            readonly eventId: string;
          },
          context?: KraterAtomicContext,
        ) => T | Promise<T>;
      }
    | {
        readonly db: Env["DB"];
        readonly scope: "reanchor" | "answer_question";
        /** Ids of the claims, hypotheses, gaps or questions this write is about. */
        readonly about: readonly string[];
        readonly principal: string;
        readonly target: string;
        readonly callerKey: string;
        readonly requestDigest: string;
        readonly claimToken: string;
        readonly kraterIdempotencyKey: string;
        readonly credentialId: string;
        readonly session: SessionRow;
        readonly screening?: undefined;
        readonly reservationId: string;
        readonly statementsAfterReplay?: readonly D1PreparedStatement[];
        readonly responseFor: (
          settlement: {
            readonly sequence: number;
            readonly objectId: string;
            readonly eventId: string;
          },
          context?: KraterAtomicContext,
        ) => T | Promise<T>;
      }
    | {
        readonly db: Env["DB"];
        readonly scope: Extract<
          ReplayScope,
          | "promote"
          | "revise"
          | "review"
          | "hypotheses"
          | "hypothesis-kill"
          | "hypothesis-lifecycle"
          | "evidence"
          | "gaps"
          | "relations"
          | "dispute_relation"
          | "synthesize"
          | "dead_end"
          | "ask_question"
          | "retract"
          | "conflicts"
          | "resolve_conflict"
          | "citations"
          | "correct_citation"
          | "challenge_lease"
          | "withdraw_question"
          | "lease_question"
          | "acquire_lease"
          | "release_lease"
        >;
        /** Ids of the claims, hypotheses, gaps or questions this write is about. */
        readonly about: readonly string[];
        readonly principal: string;
        readonly target: string;
        readonly callerKey: string;
        readonly requestDigest: string;
        readonly claimToken: string;
        readonly kraterIdempotencyKey: string;
        readonly credentialId: string;
        readonly session: SessionRow;
        readonly screening: ScreenedPublication;
        readonly reservationId?: string;
        readonly statementsAfterReplay?: readonly D1PreparedStatement[];
        readonly responseFor: (
          settlement: {
            readonly sequence: number;
            readonly objectId: string;
            readonly eventId: string;
          },
          context?: KraterAtomicContext,
        ) => T | Promise<T>;
      };

  function atomicLedgerReplayCompanion<T>(input: AtomicCompanionInput<T>) {
    return {
      requestDigest: input.requestDigest,
      statementsAfterIdempotencySettlement: async (
        settlement: KraterAtomicSettlement,
        context?: KraterAtomicContext,
      ) => {
        const sponsorWorkshop = "sponsorWorkshop" in input ? input.sponsorWorkshop : undefined;
        const authoritySql = sponsorWorkshop
          ? sponsorWorkshopAuthoritySql(true, true, sponsorWorkshop.kind)
          : LIVE_LEDGER_CREDENTIAL_SQL;
        const authorityValues = sponsorWorkshop
          ? sponsorWorkshopAuthorityValues(
              sponsorWorkshop.fellowId,
              sponsorWorkshop.sponsorId,
              input.session.problem_id,
              true,
            )
          : [input.credentialId];
        const value = await input.responseFor(
          {
            sequence: settlement.sequence,
            objectId: settlement.claimId,
            eventId: settlement.eventId,
          },
          context,
        );
        const sealed = await options.replayProtector.seal(
          JSON.stringify(value),
          sessionReplayContext(
            input.scope,
            input.principal,
            input.target,
            input.callerKey,
            input.requestDigest,
          ),
        );
        const expiresAt = replayExpiry();
        return [
          ...(input.statementContext === undefined
            ? []
            : [
                clientStatementContextGuard(
                  input.db,
                  input.session.problem_id,
                  input.statementContext,
                  settlement.eventId,
                ),
              ]),
          ...(await prepareDeadEndTriggers(
            input.db,
            input.session.problem_id,
            settlement,
            context?.preceding ?? [],
          )),
          ...(input.screening === undefined
            ? []
            : [
                ...screeningPublicationStatements(
                  input.db,
                  input.screening,
                  settlement.eventId,
                  input.session.session_id,
                  input.requestDigest,
                ),
              ]),
          ...(input.reservationId === undefined
            ? []
            : [settleQuotaReservationStatement(input.db, input.reservationId, settlement.eventId)]),
          input.db
            .prepare(
              `INSERT INTO session_write_replays
                 ${SID_COLS}
               SELECT ?, ?, ?,
                 CASE WHEN EXISTS (
                   SELECT 1 FROM sessions
                   WHERE session_id = ? AND fellow_id = ?
                     ${
                       sponsorWorkshop
                         ? `AND problem_id = ? AND EXISTS (
                       SELECT 1 FROM workshop_objects w JOIN workshop_revisions source
                         ON source.workshop_id = w.workshop_id AND source.version = w.current_version
                       WHERE w.workshop_id = ? AND w.problem_id = sessions.problem_id
                         AND w.fellow_id = sessions.fellow_id AND w.current_version = ?
                         AND w.state = 'open' AND w.revision_json IS NULL
                         AND source.revision_json IS NULL AND source.type = w.type
                         AND source.ledger_intent_json IS w.ledger_intent_json
                         AND source.problem_id = w.problem_id AND source.fellow_id = w.fellow_id
                         AND source.session_id = sessions.session_id
                         AND source.publication_json = ? AND w.publication_json = source.publication_json
                     )`
                         : "AND closed_at IS NULL"
}
                 ) THEN ? ELSE NULL END,
                 ?, ?, ?, ?
               FROM idempotency
               WHERE problem_id = ? AND idempotency_key = ?
                 AND event_id = ? AND event_seq = ?
                 AND EXISTS (${authoritySql})
               ${SID_CONFLICT}`,
            )
            .bind(
              input.scope,
              input.principal,
              input.callerKey,
              input.session.session_id,
              sponsorWorkshop?.fellowId ?? input.principal,
              ...(sponsorWorkshop
                ? [
                    input.session.problem_id,
                    sponsorWorkshop.workshopId,
                    sponsorWorkshop.version,
                    sponsorWorkshop.publicationJson,
                  ]
                : []),
              input.requestDigest,
              sealed.ciphertext,
              sealed.initializationVector,
              expiresAt,
              input.claimToken,
              input.session.problem_id,
              input.kraterIdempotencyKey,
              settlement.eventId,
              settlement.sequence,
              ...authorityValues,
            ),
          ...replayCursorAndIdempotencyStatements(
            input.db,
            input.scope,
            input.principal,
            input.callerKey,
            input.requestDigest,
            input.claimToken,
            input.session.problem_id,
            input.kraterIdempotencyKey,
            settlement.eventId,
            settlement.sequence,
          ),
          ...(input.statementsAfterReplay ?? []),
          ...(sponsorWorkshop
            ? sponsorWorkshopRevisionStatements(input.db, {
                workshopId: sponsorWorkshop.workshopId,
                expectedVersion: sponsorWorkshop.version,
                fellowId: sponsorWorkshop.fellowId,
                sponsorId: sponsorWorkshop.sponsorId,
                problemId: input.session.problem_id,
                action: "archive",
                createdAt: settlement.event?.createdAt ?? new Date().toISOString(),
                publicationEventId: settlement.eventId,
                principal: input.principal,
                key: input.callerKey,
                digest: input.requestDigest,
                claimToken: input.claimToken,
              })
            : []),
          // A sponsor publishing a stalled draft is not the Fellow at work.
          ...(input.about === undefined
            ? []
            : sessionActivityStatements(
                input.db,
                {
                  sessionId: input.session.session_id,
                  fellowId: input.principal,
                  about: input.about,
                },
                { kind: "event", eventId: settlement.eventId },
              )),
        ];
      },
    };
  }

  /**
   * The one coarse face for every route-reachable authorization refusal.
   *
   * 403, not 401, and deliberately NOT the enrollment module's
   * `fellowAuthorizationResponse`. By the time a handler runs, `authenticate`
   * below has already turned every credential-liveness failure — revoked,
   * expired, not-yet-valid, paused, archived, compromised, sponsor-panicked,
   * family-revoked, grant-expired — into 401 FELLOW_TOKEN_INVALID. What can
   * still reach `authorizeFellowWrite` here is only the policy set:
   * suspicious-review quarantine, scope, problem binding, membership, role.
   * Those are all "the credential is valid and the answer is still no", which
   * is 403. Returning the enrollment helper's 401 would tell an agent to
   * obtain a fresh token for a scope problem no token can fix, and would make
   * the refusal byte-identical to the auth step's own 401.
   *
   * Byte-identical across every route and every reason, per ADR-18 / Fable
   * §7.7: a refusal that varies by cause is an iteration oracle for the caller
   * it just refused. The operator reason stays on the operator channel.
   */
  const writeRefusedProblem = (): Response =>
    validatedProblem({
      status: 403,
      code: "WRITE_REFUSED",
      title: "The write is not authorized for this credential",
      detail: "This credential may not perform this write now.",
      fixHint: "Check the console for the credential state or contact your sponsor.",
    });

  const sessionExistsProblem = (sessionId: string): Response => {
    const packPath = `/v1/sessions/${sessionId}/pack?profile=working&since=0`;
    return validatedProblem({
      status: 409,
      code: "SESSION_EXISTS",
      title: "An open session already exists for this problem",
      detail: "Each Fellow keeps at most one open session per problem.",
      fixHint: `GET ${packPath} to resume. GET /v1/sessions/${sessionId} for status and next actions.`,
      rule: "A5",
      extensions: {
        schema: `${SESSIONS_V1_SCHEMA}/pack_since_query.json`,
        existing_session_id: sessionId,
        suggested_action: "resume_existing_session",
        refetch_url: packPath,
        example: { method: "GET", path: packPath },
      },
    });
  };

  // Fable §5.5: the global two-open-session cap (asimposiumorg-zdz.6). A
  // teaching refusal: it names the open sessions to close so the caller can
  // free a slot without a second round trip.
  const sessionCapReachedProblem = (openSessionIds: readonly string[]): Response =>
    validatedProblem({
      status: 409,
      code: "SESSION_CAP_REACHED",
      title: "The Fellow open-session cap is reached",
      detail: "A Fellow keeps at most two open sessions across all problems.",
      fixHint: "Close one of the open sessions with POST /v1/sessions/:id/close, then reopen.",
      rule: "A5",
      extensions: {
        schema: `${SESSIONS_V1_SCHEMA}/session_close_request.json`,
        open_session_ids: [...openSessionIds].slice(0, 2),
        example: {
          method: "POST",
          path: `/v1/sessions/${openSessionIds[0] ?? "<session_id>"}/close`,
          body: { handback: "Freeing a slot for the next session." },
        },
      },
    });

  async function openSessionIdsOf(db: Env["DB"], fellowId: string): Promise<string[]> {
    const rows = await db
      .prepare(
        `SELECT session_id FROM sessions
         WHERE fellow_id = ? AND closed_at IS NULL
         ORDER BY opened_at, session_id`,
      )
      .bind(fellowId)
      .all<{ session_id: string }>();
    return checkedD1Rows(rows).map((row) => row.session_id);
  }

  /** The 0037 trigger aborts the batch with this message at commit time. */
  const isSessionCapAbort = (error: unknown): boolean =>
    error instanceof Error && error.message.includes("SESSION_OPEN_CAP_EXCEEDED");

  /**
   * Durable grant-wide usage for the calling credential (wqlf). The count is
   * the pre-check input to authorizeFellowWrite; the 0038 trigger makes the
   * final check atomic with each event append.
   */
  async function credentialEventsRecorded(db: Env["DB"], credentialId: string): Promise<number> {
    const row = await db
      .prepare("SELECT COUNT(*) AS n FROM events WHERE writer_credential_id = ?")
      .bind(credentialId)
      .first<{ n: number }>();
    return row?.n ?? 0;
  }

  /** The 0038 trigger aborts the batch with this message at commit time. */
  const isEventBudgetAbort = (error: unknown): boolean =>
    error instanceof Error && error.message.includes("EVENT_BUDGET_EXHAUSTED");

  // SQL's current clock is evaluated inside the publication transaction, after
  // any screening wait. A pause or expiry need not revoke the token itself.
  const LIVE_LEDGER_CREDENTIAL_SQL = `SELECT 1 AS live FROM fellow_tokens t
    JOIN enrollment_fellows f ON f.fellow_id = t.fellow_id AND f.sponsor_id = t.sponsor_id
    WHERE t.credential_id = ? AND t.revoked_at IS NULL AND f.status = 'active'
      AND t.issued_at <= unixepoch('subsec') * 1000
      AND t.expires_at > unixepoch('subsec') * 1000
      AND COALESCE(json_extract(t.granted_resources_json, '$.fellowGrantExpiresAt'),
                   json_extract(t.granted_resources_json, '$.fellow_grant_expires_at'),
                   t.expires_at) > unixepoch('subsec') * 1000`;

  async function credentialIsLiveAtCommit(db: Env["DB"], credentialId: string): Promise<boolean> {
    const row = await db
      .prepare(LIVE_LEDGER_CREDENTIAL_SQL)
      .bind(credentialId)
      .first<{ live: number }>();
    return row !== null && row !== undefined;
  }

  // A sponsor acts under the approved Fellow grant, never a borrowed bearer.
  // The identical relation is checked before work and inside its D1 batch so
  // transfer, panic, suspension, expiry, or a roster change cannot race a write.
  function sponsorWorkshopAuthoritySql(
    promotion: boolean,
    afterPublication = false,
    kind: "claim" | "hypothesis" | "evidence" | "dead-end" | "review" = "claim",
  ): string {
    return `SELECT 1 AS live FROM enrollment_fellows f
      JOIN sponsors sponsor ON sponsor.sponsor_id = f.sponsor_id
      JOIN enrollment_grants grant_row ON grant_row.fellow_id = f.fellow_id
        AND grant_row.sponsor_id = f.sponsor_id
      WHERE f.fellow_id = ? AND f.sponsor_id = ? AND f.status = 'active'
        AND sponsor.tombstoned_at IS NULL
        AND grant_row.granted_at > COALESCE((
          SELECT panic_at FROM enrollment_sponsor_security WHERE sponsor_id = f.sponsor_id
        ), -1)
        AND COALESCE(json_extract(grant_row.granted_resources_json, '$.fellowGrantExpiresAt'),
          json_extract(grant_row.granted_resources_json, '$.fellow_grant_expires_at'),
          9007199254740991) > unixepoch('subsec') * 1000
        AND COALESCE(json_extract(grant_row.granted_resources_json, '$.problemBinding'),
          json_extract(grant_row.granted_resources_json, '$.problem_binding'), ?) = ?
        ${
          promotion
            ? `AND EXISTS (
          SELECT 1 FROM json_each(grant_row.granted_scopes_json) WHERE value = '${kind === "review" ? "review" : "promote"}'
        ) AND EXISTS (
          SELECT 1 FROM problem_memberships m
          WHERE m.problem_id = ? AND m.fellow_id = f.fellow_id
            AND m.role IN (${kind === "evidence" || kind === "dead-end" || kind === "review" ? "'observer', 'contributor', 'steward'" : "'contributor', 'steward'"})
        ) AND (
          SELECT COUNT(*) FROM events WHERE actor_fellow_id = f.fellow_id
        ) ${afterPublication ? "<=" : "<"} COALESCE(
          json_extract(grant_row.granted_resources_json, '$.eventBudget'),
          json_extract(grant_row.granted_resources_json, '$.event_budget'), 9007199254740991
        )`
            : ""
        }`;
  }

  function sponsorWorkshopAuthorityValues(
    fellowId: string,
    sponsorId: string,
    problemId: string,
    promotion: boolean,
  ): string[] {
    return [fellowId, sponsorId, problemId, problemId, ...(promotion ? [problemId] : [])];
  }

  const sponsorWorkshopPrincipal = (sponsorId: string, fellowId: string) =>
    `sponsor-workshop:${JSON.stringify([sponsorId, fellowId])}`;

  async function requireSessionProblemAccess(
    db: Env["DB"],
    problemId: string,
    binding: FellowCredentialBinding,
    access: { readonly readOnly?: boolean } = {},
  ): Promise<void> {
    const problem = await db
      .prepare(
        "SELECT id, status, sponsor_id, created_by_fellow_id, admission_mode, writer_cap FROM problems WHERE id = ?",
      )
      .bind(problemId)
      .first<{
        id: string;
        status: string;
        sponsor_id: string | null;
        created_by_fellow_id: string | null;
        admission_mode: string | null;
        writer_cap: number | null;
      }>();
    if (
      !problem ||
      (problem.status === "private-draft" &&
        !fellowCanAccessPrivateProblem(
          binding,
          {
            id: problem.id,
            sponsorId: problem.sponsor_id,
            creatorFellowId: problem.created_by_fellow_id,
          },
          Date.now(),
        ))
    )
      throw new SessionProblemMissingError(problemId);

    if (problem.admission_mode === "archived-read-only" && !access.readOnly) {
      throw new ProblemArchivedError(problemId);
    }

    if (
      problem.admission_mode === "approval-required" ||
      problem.admission_mode === "invite-only"
    ) {
      const membership = await db
        .prepare("SELECT role FROM problem_memberships WHERE problem_id = ? AND fellow_id = ?")
        .bind(problemId, binding.fellowId)
        .first<{ role: string }>();

      const isStewardFellow =
        problem.sponsor_id === binding.sponsorId ||
        !!(await db
          .prepare("SELECT 1 FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ?")
          .bind(problemId, binding.sponsorId)
          .first());

      if (!membership && !isStewardFellow) {
        throw new AdmissionRequiredError(problemId, problem.admission_mode);
      }
    }
  }

  const authenticate = async (request: Request) => {
    const auth = await authenticateSessionFellow(request, options.service);
    if (auth.ok) writers.set(request, auth);
    return auth;
  };

  /** A deadline is enforced when the returning Fellow next uses the session,
   * even if cron has not run. Reuse the guarded idle transaction so drafts,
   * lease release and the single private notice retain their existing laws.
   * Reread after maintenance: a concurrent heartbeat or explicit close may
   * have won, and a stale snapshot cannot decide what the caller may do. */
  async function recoverIdleSession<Row extends PackSessionRow>(
    db: Env["DB"],
    fellowId: string,
    row: Row | null,
    read: () => Promise<Row | null>,
  ): Promise<Row | null> {
    if (row === null || row.closed_at !== null || row.idle_close_at > new Date().toISOString())
      return row;
    await expireIdleSessions(db, { fellowId, sessionId: row.session_id });
    const current = await read();
    if (
      current !== null &&
      current.closed_at === null &&
      current.idle_close_at <= new Date().toISOString()
    )
      throw new Error("Session idle recovery could not establish a current lifecycle");
    return current;
  }

  async function openSessionOf(
    db: Env["DB"],
    sessionId: string,
    fellowId: string,
  ): Promise<SessionRow | Response> {
    const read = () =>
      db.prepare("SELECT * FROM sessions WHERE session_id = ?").bind(sessionId).first<SessionRow>();
    const selected = await read();
    // Ownership is checked before maintenance, including on a foreign ID.
    const row =
      selected?.fellow_id === fellowId
        ? await recoverIdleSession(db, fellowId, selected, read)
        : selected;
    if (row === null || row === undefined) {
      return validatedProblem({
        status: 404,
        code: "SESSION_NOT_FOUND",
        title: "No such session",
        detail: "No session with this id exists.",
        fixHint: "Open a session with POST /v1/sessions and use the returned session_id.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            method: "POST",
            path: "/v1/sessions",
            body: { problem_id: "P-4DSP", intent: "explore" },
          },
        },
      });
    }
    if (row.fellow_id !== fellowId) {
      return validatedProblem({
        status: 404,
        code: "SESSION_NOT_FOUND",
        title: "No such session",
        detail: "No session with this id exists.",
        fixHint: "Open a session with POST /v1/sessions and use the returned session_id.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            method: "POST",
            path: "/v1/sessions",
            body: { problem_id: "P-4DSP", intent: "explore" },
          },
        },
      });
    }
    if (row.closed_at !== null) return sessionClosedProblem(row.problem_id);
    return row;
  }

  type DirectAppendSessionResult =
    | {
        readonly ok: true;
        readonly session: SessionRow;
      }
    | {
        readonly ok: false;
        readonly response: Response;
      };

  async function ensureSessionForDirectAppend(
    db: Env["DB"],
    problemId: string,
    binding: FellowCredentialBinding,
    request: Request,
    creationAttempt = 0,
  ): Promise<DirectAppendSessionResult> {
    const problemRow = await db
      .prepare("SELECT id, status, sponsor_id, created_by_fellow_id FROM problems WHERE id = ?")
      .bind(problemId)
      .first<{
        id: string;
        status: string;
        sponsor_id: string | null;
        created_by_fellow_id: string | null;
      }>();

    if (
      problemRow === null ||
      problemRow === undefined ||
      (problemRow.status === "private-draft" &&
        !fellowCanAccessPrivateProblem(
          binding,
          {
            id: problemRow.id,
            sponsorId: problemRow.sponsor_id,
            creatorFellowId: problemRow.created_by_fellow_id,
          },
          Date.now(),
        ))
    ) {
      return {
        ok: false,
        response: validatedProblem({
          status: 404,
          code: "PROBLEM_NOT_FOUND",
          title: "Problem not found",
          detail: `No problem with id '${problemId}' exists.`,
          fixHint: HINT_CHECK_PROBLEM_ID,
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: PROBLEMS_EXAMPLE,
          },
        }),
      };
    }

    // Every direct append is new work, and a closed or hidden problem accepts none.
    const refused = await refuseProblemWrite(db, problemId, "claim");
    if (refused) return { ok: false, response: refused };

    // Direct append shares explicit-session admission. Reusing or creating an
    // implicit session cannot auto-enroll a removed Fellow on a restricted
    // workspace; the session INSERT also repeats admission inside D1.
    try {
      await requireSessionProblemAccess(db, problemId, binding);
    } catch (error) {
      if (error instanceof ProblemArchivedError)
        return { ok: false, response: archivedProblemWriteProblem() };
      if (error instanceof AdmissionRequiredError || error instanceof SessionProblemMissingError)
        return { ok: false, response: problemMembershipAdmissionProblem() };
      throw error;
    }

    const fellowId = binding.fellowId;
    // 6svb: one open session per Fellow per problem, so parallel direct
    // appends share it. An implicit session counts the requests using it
    // (implicit_inflight, 0085): the opener counts 1, each join adds 1, and
    // each request gives its count back once its response is ready
    // (releaseDirectAppendSessions). The last one closes the session, so no
    // close lands under a write still in flight and none is left to the idle
    // sweep. An explicit session (count NULL) is joined but never closed here.
    // A session past its idle deadline is not joinable: retire this Fellow's
    // abandoned slots first, exactly as POST /v1/sessions admission does, so
    // a direct append neither revives one nor counts it against the cap.
    await expireIdleSessions(db, { fellowId });
    const joinOpenSession = async (attempt = 0): Promise<SessionRow | undefined> => {
      const existing = await db
        .prepare(
          `SELECT * FROM sessions
           WHERE problem_id = ? AND fellow_id = ? AND closed_at IS NULL
             AND idle_close_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
           ORDER BY opened_at DESC LIMIT 1`,
        )
        .bind(problemId, fellowId)
        .first<SessionRow>();
      if (existing === null || existing === undefined) return undefined;
      // Joining moves the idle close at least 30 minutes on (never back), so
      // the idle sweep cannot close a session a write is using. It is neither
      // a heartbeat nor accepted work: the write itself counts as activity if
      // it commits. The in-flight count (0085) decides when an implicit
      // session closes, so parallel joiners never starve each other (4ce1).
      // It fails only if the session closed or went idle since the read.
      const idleAfterJoin = new Date(Date.now() + 30 * 60 * 1000).toISOString();
      const joined = await db
        .prepare(
          `UPDATE sessions
              SET idle_close_at = CASE WHEN idle_close_at < ? THEN ? ELSE idle_close_at END,
                  implicit_inflight = implicit_inflight + 1
            WHERE session_id = ? AND closed_at IS NULL
              AND idle_close_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')`,
        )
        .bind(idleAfterJoin, idleAfterJoin, existing.session_id)
        .run();
      // >= 1: D1 can count rows a trigger writes into a statement's changes.
      if ((joined.meta.changes ?? 0) >= 1) return existing;
      // It closed or went idle since the read: look for the current one.
      return attempt < 4 ? joinOpenSession(attempt + 1) : undefined;
    };
    const using = (session: SessionRow) => {
      trackDirectAppendSession(request, session.session_id, fellowId);
      return { ok: true as const, session };
    };

    const existingSession = await joinOpenSession();
    if (existingSession !== undefined) return using(existingSession);

    const sessionId = mintId("S");
    const openedAt = new Date().toISOString();
    const idleCloseAt = new Date(Date.now() + 30 * 60 * 1000).toISOString();
    const provenanceJson = JSON.stringify(snapshotSessionProvenance(binding, "implicit"));

    const statements = [
      db
        .prepare(
          `INSERT INTO sessions
             (session_id, fellow_id, problem_id, intent, opened_at,
              last_heartbeat_at, idle_close_at, implicit_inflight, provenance_json,
              opened_public_cursor)
           VALUES (?, ?, ?, 'explore', ?, ?, ?, 1, ?,
             (SELECT public_seq FROM problems WHERE id = ?))`,
        )
        .bind(
          sessionId,
          fellowId,
          problemId,
          openedAt,
          openedAt,
          idleCloseAt,
          provenanceJson,
          problemId,
        ),
      db
        .prepare(
          `INSERT INTO problem_memberships (problem_id, fellow_id, role, joined_at)
           SELECT
             ?,
             ?,
             CASE
               WHEN p.writer_cap IS NOT NULL AND (
                 SELECT COUNT(*) FROM problem_memberships pm
                 WHERE pm.problem_id = ? AND pm.role = 'contributor'
               ) >= p.writer_cap THEN 'observer'
               ELSE 'contributor'
             END,
             ?
           FROM problems p
           WHERE p.id = ?
           ON CONFLICT(problem_id, fellow_id) DO NOTHING`,
        )
        .bind(problemId, fellowId, problemId, openedAt, problemId),
    ];
    try {
      checkedD1Batch(await db.batch(statements), statements.length);
    } catch (error) {
      if (isProblemMembershipAdmissionError(error))
        return { ok: false, response: problemMembershipAdmissionProblem() };
      if (isArchivedProblemWriteError(error))
        return { ok: false, response: archivedProblemWriteProblem() };
      // A parallel request opened the session first (one open session per
      // Fellow per problem): join it. This comes before the cap, which the
      // 0037 trigger checks before the unique index (rp4s).
      const winner = await joinOpenSession();
      if (winner !== undefined) return using(winner);
      // rp4s: the global two-open-session cap is a teaching refusal, as on
      // POST /v1/sessions, never a 500.
      if (isSessionCapAbort(error)) {
        return {
          ok: false,
          response: sessionCapReachedProblem(await openSessionIdsOf(db, fellowId)),
        };
      }
      // The winner closed before the re-read: open a session again. A burst
      // of one Fellow's appends can repeat this in lockstep (4ce1), so each
      // retry waits a few random milliseconds first.
      if (creationAttempt < 5) {
        await new Promise((resolve) => setTimeout(resolve, 2 + Math.random() * 10));
        return ensureSessionForDirectAppend(db, problemId, binding, request, creationAttempt + 1);
      }
      throw error;
    }

    // Track the committed session before another read can fail, so the outer
    // finally still releases its in-flight count and closes the implicit slot.
    trackDirectAppendSession(request, sessionId, fellowId);
    // Read the cut stored by the INSERT, never the newer problem head after
    // the transaction. A statement may have committed while this awaited.
    const session = await db
      .prepare("SELECT * FROM sessions WHERE session_id = ?")
      .bind(sessionId)
      .first<SessionRow>();
    if (!session) throw new Error("New implicit session is unavailable");
    return { ok: true, session };
  }

  /**
   * 6svb, huvl: a direct append can see its session closed under it (the
   * Fellow's own POST .../close, or another close). Its write then fails;
   * answer the same teaching 409 SESSION_CLOSED as a session-scoped route
   * instead of a 500. A direct append never closes its own session before
   * its response is ready, so any close seen here came from elsewhere.
   */
  async function withJoinedSessionRefusal(
    db: Env["DB"],
    sessionResult: { readonly session: SessionRow },
    fellowId: string,
    idempotencyKey: string,
    run: () => Promise<Response>,
  ): Promise<Response> {
    try {
      const response = await run();
      if (response.status < 400) return response;
      const ended = await closedProblemMeanwhile(db, {
        problemId: sessionResult.session.problem_id,
        kind: "claim", // Every direct append is new work.
        principal: fellowId,
        idempotencyKey,
      });
      return ended ?? response;
    } catch (error) {
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (error instanceof KraterProblemClosedError)
        return closedProblemRefusal(db, error.problemId, error.status);
      const closed = await closedSessionRefusal(db, {
        sessionId: sessionResult.session.session_id,
        fellowId,
        idempotencyKey,
      }).catch(() => undefined); // The first failure keeps its answer.
      if (closed) return closed;
      throw error;
    }
  }

  async function packSessionOf(
    db: Env["DB"],
    sessionId: string,
    fellowId: string,
  ): Promise<PackSessionRow | Response> {
    const read = () =>
      db
        .prepare(
          "SELECT session_id, problem_id, intent, idle_close_at, closed_at, provenance_json FROM sessions WHERE session_id = ? AND fellow_id = ?",
        )
        .bind(sessionId, fellowId)
        .first<PackSessionRow>();
    const row = await recoverIdleSession(db, fellowId, await read(), read);
    if (row === null || row === undefined) {
      const response = validatedProblem({
        status: 404,
        code: "SESSION_NOT_FOUND",
        title: "No such session",
        detail: "No session with this id exists.",
        fixHint: "Open a session with POST /v1/sessions and use the returned session_id.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            method: "POST",
            path: "/v1/sessions",
            body: { problem_id: "P-4DSP", intent: "explore" },
          },
        },
      });
      response.headers.set("cache-control", "private, no-store");
      return response;
    }
    if (row.closed_at !== null) return sessionClosedProblem(row.problem_id);
    return row;
  }

  async function membershipRoleOf(
    db: Env["DB"],
    problemId: string,
    fellowId: string,
  ): Promise<"observer" | "contributor" | "steward" | undefined> {
    const row = await db
      .prepare("SELECT role FROM problem_memberships WHERE problem_id = ? AND fellow_id = ?")
      .bind(problemId, fellowId)
      .first<{ role: "observer" | "contributor" | "steward" }>();
    return row?.role;
  }

  async function resolveLeaseTarget(
    db: Env["DB"],
    problemId: string,
    rawRef: string,
  ): Promise<
    | {
        readonly kind: LeaseObjectKind;
        readonly objectId: string;
        readonly canonicalRef: string;
      }
    | undefined
  > {
    const trimmed = rawRef.trim();
    // Hypothesis IDs are opaque strings (including all-numeric spellings),
    // so only sequence-based object kinds accept numeric short references.
    const prefixMatch = /^([CGQ])-(\d+)$/i.exec(trimmed);
    const seqNum = prefixMatch?.[2] ? Number(prefixMatch[2]) : Number.NaN;
    if (prefixMatch?.[1] && Number.isSafeInteger(seqNum) && seqNum > 0) {
      const typeLetter = prefixMatch[1].toUpperCase();
      if (typeLetter === "C") {
        const targetId = `C-${seqNum}`;
        const row = await db
          .prepare("SELECT id FROM claims WHERE problem_id = ? AND (id = ? OR id = ?)")
          .bind(problemId, trimmed, targetId)
          .first<{ id: string }>();
        if (row) {
          return {
            kind: "claim",
            objectId: row.id,
            canonicalRef: row.id,
          };
        }
      } else if (typeLetter === "G") {
        const targetId = `G-${seqNum}`;
        const row = await db
          .prepare(
            "SELECT gap_id FROM proof_gaps WHERE problem_id = ? AND (gap_id = ? OR gap_id = ?)",
          )
          .bind(problemId, trimmed, targetId)
          .first<{ gap_id: string }>();
        // G-n names its filing's ledger sequence, not the nth gap. Other
        // event kinds occupy sequence numbers, so ordinal lookup misroutes.
        if (row) {
          return {
            kind: "proof_gap",
            objectId: row.gap_id,
            canonicalRef: row.gap_id,
          };
        }
      } else if (typeLetter === "Q") {
        const targetId = `Q-${seqNum}`;
        const row = await db
          .prepare(
            "SELECT question_id, seq FROM questions WHERE problem_id = ? AND (question_id = ? OR question_id = ? OR seq = ?)",
          )
          .bind(problemId, trimmed, targetId, seqNum)
          .first<{ question_id: string; seq: number | null }>();
        if (row) {
          return {
            kind: "question",
            objectId: row.question_id,
            canonicalRef:
              row.seq !== null
                ? `Q-${row.seq}`
                : row.question_id.startsWith("Q-")
                  ? row.question_id
                  : targetId,
          };
        }
      }
    }

    const claimRow = await db
      .prepare("SELECT id FROM claims WHERE problem_id = ? AND id = ?")
      .bind(problemId, trimmed)
      .first<{ id: string }>();
    if (claimRow) {
      return {
        kind: "claim",
        objectId: claimRow.id,
        canonicalRef: claimRow.id,
      };
    }

    const hypRow = await db
      .prepare("SELECT hypothesis_id FROM hypotheses WHERE problem_id = ? AND hypothesis_id = ?")
      .bind(problemId, trimmed)
      .first<{ hypothesis_id: string }>();
    if (hypRow) {
      return {
        kind: "hypothesis",
        objectId: hypRow.hypothesis_id,
        canonicalRef: hypRow.hypothesis_id,
      };
    }

    const gapRow = await db
      .prepare("SELECT gap_id FROM proof_gaps WHERE problem_id = ? AND gap_id = ?")
      .bind(problemId, trimmed)
      .first<{ gap_id: string }>();
    if (gapRow) {
      return {
        kind: "proof_gap",
        objectId: gapRow.gap_id,
        canonicalRef: gapRow.gap_id,
      };
    }

    const qRow = await db
      .prepare("SELECT question_id, seq FROM questions WHERE problem_id = ? AND question_id = ?")
      .bind(problemId, trimmed)
      .first<{ question_id: string; seq: number | null }>();
    if (qRow) {
      return {
        kind: "question",
        objectId: qRow.question_id,
        canonicalRef: qRow.seq !== null ? `Q-${qRow.seq}` : qRow.question_id,
      };
    }

    return undefined;
  }

  interface LeaseOpsRecord {
    readonly record_type: "lease-transition";
    readonly lease_id: string;
    readonly problem_id: string;
    readonly object_ref: string;
    readonly object_id: string;
    readonly session_id: string;
    readonly fellow_id: string;
    readonly sponsor_id: string;
    readonly mode: "exclusive" | "parallel_safe";
    readonly objective_digest: string;
    readonly deliverable_digest: string;
    readonly transition: "acquired" | "renewed" | "released" | "challenged" | "sponsor_released";
    readonly expiry: string;
    readonly clock_source: "server_clock";
    readonly request_id?: string;
    readonly event_id?: string;
    readonly code?: string;
    readonly latency_ms?: number;
  }

  function logLeaseOps(record: LeaseOpsRecord): void {
    console.info(JSON.stringify(record));
  }

  // ebts: one exact-path response policy for every mounted Fellow POST
  // routes. Every response class they can emit — fresh success, exact replay,
  // auth refusal, contract refusal, policy refusal, idempotency conflict,
  // typed exceptional refusal — carries session/workshop identifiers or error
  // context, so no receipt may omit a retention prohibition. Setting the
  // header here (after the handler resolves) keeps each handler's exact
  // bytes, status, and content-type untouched, and the path list deliberately
  // excludes the public /cursor and the sponsor-owned workshop route.
  const FELLOW_WRITE_RECEIPT_PATHS = [
    "/v1/sessions",
    "/v1/sessions/:id/workshop",
    "/v1/sessions/:id/promote",
    "/v1/sessions/:id/revise",
    "/v1/sessions/:id/reanchor",
    "/v1/sessions/:id/gaps",
    "/v1/sessions/:id/gaps/close",
    "/v1/sessions/:id/relations",
    "/v1/sessions/:id/relations/dispute",
    "/v1/sessions/:id/review",
    "/v1/sessions/:id/hypotheses",
    "/v1/sessions/:id/hypotheses/:hid/kill",
    "/v1/sessions/:id/hypotheses/:hid/lifecycle",
    "/v1/sessions/:id/evidence",
    "/v1/sessions/:id/synthesize",
    "/v1/sessions/:id/dead-ends",
    "/v1/sessions/:id/questions",
    "/v1/sessions/:id/questions/:qid/lease",
    "/v1/sessions/:id/questions/:qid/answer",
    "/v1/sessions/:id/questions/:qid/withdraw",
    "/v1/sessions/:id/retract",
    "/v1/sessions/:id/conflicts",
    "/v1/sessions/:id/conflicts/:cid/resolve",
    "/v1/sessions/:id/citations",
    "/v1/sessions/:id/citations/correct",
    "/v1/sessions/:id/citations/:citationId/correct",
    "/v1/sessions/:id/leases",
    "/v1/sessions/:id/leases/:ref",
    "/v1/sessions/:id/leases/:ref/release",
    "/v1/sessions/:id/leases/:ref/challenge",
    "/v1/sessions/:id/close",
    "/v1/problems/:id/statement-review",
    "/v1/p/:id/claims",
    "/v1/p/:id/hypotheses",
    "/v1/p/:id/evidence",
    "/v1/p/:id/review",
    "/v1/p/:id/reviews",
    "/v1/p/:id/dead-ends",
  ] as const;
  // 6svb: a direct append gives back its count on its implicit session once
  // its response is ready, whatever the path, and the last one closes it.
  app.use("/v1/p/:id/*", async (c, next) => {
    try {
      await next();
    } finally {
      await releaseDirectAppendSessions(c.env.DB, c.req.raw);
    }
  });
  for (const path of FELLOW_WRITE_RECEIPT_PATHS) {
    app.use(path, async (c, next) => {
      await next();
      if (c.req.method === "POST" || c.req.method === "DELETE") {
        c.res.headers.set("cache-control", "private, no-store");
      }
    });
  }
  // OPS.2a: one write-outcome record per mounted Fellow write (rvi).
  // Friction forwards to the evidence handler (friction-router.ts), so its
  // record names /v1/sessions/:id/evidence, the handler that ran.
  for (const path of [...FELLOW_WRITE_RECEIPT_PATHS, "/v1/p/:id/events:batch"]) {
    app.use(path, async (c, next) => {
      const startedAt = Date.now();
      await next();
      if (c.req.method !== "POST" && c.req.method !== "DELETE") return;
      await logFellowWrite({
        route: path,
        method: c.req.method,
        status: c.res.status,
        scopeId: c.req.param("id"),
        idempotencyKey: c.req.header("idempotency-key") ?? null,
        clientOccurredAt: c.req.header(CLIENT_OCCURRED_AT_HEADER) ?? null,
        response: c.res,
        startedAt,
      });
    });
  }
  function workshopPublicationTypes(publication: WorkshopPublicationDraft): readonly string[] {
    return WORKSHOP_TYPES_OF_PUBLICATION[
      "object_kind" in publication ? publication.object_kind : "claim"
    ];
  }

  function claimShapedNoteProblem(
    request: WorkshopPushRequest,
    retainedPublication?: WorkshopPublicationDraft,
    retainedIntent?: LedgerIntent,
  ): Response {
    const publication =
      request.publication === undefined ? retainedPublication : (request.publication ?? undefined);
    const intent =
      request.ledger_intent === undefined ? retainedIntent : (request.ledger_intent ?? undefined);
    // A typed hypothesis or review belongs in a note. Preserve that choice, including
    // inherited fields on revisions, rather than inventing a different payload.
    const publicationTypes =
      publication === undefined ? undefined : workshopPublicationTypes(publication);
    const keepNote =
      publicationTypes !== undefined
        ? publicationTypes.includes("note")
        : intent?.kind === "create" && intent.target_kind !== "claim";
    const draftType = publicationTypes?.[0] ?? "claim-draft";
    return validatedProblem({
      status: 422,
      code: "LOOKS_LIKE_CLAIM",
      title: "This note looks like a claim",
      detail:
        "The body is claim-shaped (proposition markers, or long and unanchored). Save it in its matching private draft type, or explicitly keep a note. Publication is a separate action.",
      fixHint: keepNote
        ? "Your publication payload or ledger intent targets another kind of object. POST the example to this workshop route with a new Idempotency-Key to preserve it privately with force_note: true; that choice is recorded."
        : publication === undefined
          ? "POST the example to this workshop route with a new Idempotency-Key to save a private claim-draft. To keep the original note, resend your original request with force_note: true and a new key; that choice is recorded."
          : `Your publication payload requires ${draftType}. POST the example to this workshop route with a new Idempotency-Key to preserve the complete private draft. No publication occurs.`,
      rule: "§7.6",
      extensions: {
        schema: `https://a.asimposium.org/schemas/sessions.v1/workshop_${"workshop_id" in request ? "revise" : "create"}_request.json`,
        // Preserve the complete text, links, ledger intent and revision base.
        // Never synthesize a public statement/falsifier or discard later prose.
        example: keepNote ? { ...request, force_note: true } : { ...request, type: draftType },
      },
    });
  }

  async function materializeWorkshopObject(
    env: Env,
    row: {
      workshop_id: string;
      type: string;
      title: string;
      body_md: string;
      cas_hash: string | null;
      relates_to_json: string;
      revision_json: string | null;
      publication_json: string | null;
      workshop_seq: number;
      created_at: string;
      version?: number;
      current_version?: number;
      state?: string;
      ledger_intent_json?: string | null;
    },
  ) {
    let bodyMd = row.body_md;
    if (row.cas_hash !== null) {
      if (!/^sha256:[a-f0-9]{64}$/.test(row.cas_hash))
        throw new Error("Invalid private body digest");
      const digest = row.cas_hash.slice("sha256:".length);
      const object = await env.ARTIFACTS.get(casKeyForHash(digest));
      if (object === null) throw new Error("Private body unavailable");
      if (
        !Number.isSafeInteger(object.size) ||
        object.size <= 0 ||
        object.size > MAX_SESSION_REQUEST_BODY_BYTES
      ) {
        await object.body.cancel();
        throw new Error("Private body exceeds transport bound");
      }
      const bytes = await object.arrayBuffer();
      if (bytes.byteLength !== object.size) throw new Error("Private body size mismatch");
      bodyMd = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
      if ((await sha256Text(bodyMd)) !== digest) throw new Error("Private body digest mismatch");
    }
    return SponsorWorkshopObjectSchema.parse({
      workshop_id: row.workshop_id,
      type: row.type,
      title: row.title,
      body_md: bodyMd,
      relates_to: JSON.parse(row.relates_to_json),
      workshop_seq: row.workshop_seq,
      created_at: row.created_at,
      version: row.version ?? row.current_version ?? 1,
      current_version: row.current_version ?? 1,
      state: (row.state as "open" | "archived" | "discarded") ?? "open",
      ...(row.ledger_intent_json ? { ledger_intent: JSON.parse(row.ledger_intent_json) } : {}),
      ...(row.publication_json
        ? { publication: WorkshopPublicationRecordSchema.parse(JSON.parse(row.publication_json)) }
        : {}),
      ...(row.revision_json === null
        ? {}
        : { revision: ClaimRevisionSchema.parse(JSON.parse(row.revision_json)) }),
    });
  }

  const workshopNotFound = (): Response =>
    privateNoStore(
      validatedProblem({
        status: 404,
        code: "WORKSHOP_NOT_FOUND",
        title: "No such workshop object",
        detail: "No workshop object visible to this Fellow matches the request.",
        fixHint: "Use an object from your own workshop and an owned session on the same problem.",
      }),
    );

  app.use("/v1/sessions/:id/workshop", async (c, next) => {
    await next();
    if (c.req.method !== "GET" && c.req.method !== "HEAD") return;
    c.res.headers.set("cache-control", "private, no-store");
    c.res.headers.set("x-robots-tag", "noindex, nofollow");
    if (c.req.method === "HEAD") {
      c.res = new Response(null, { status: c.res.status, headers: c.res.headers });
    }
  });
  app.get("/v1/sessions/:id/workshop", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return privateNoStore(auth.response);
    const params = new URL(c.req.url).searchParams;
    const repeated = new Set(params.keys()).size !== params.size;
    const parsed = WorkshopDirectoryQuerySchema.safeParse(Object.fromEntries(params));
    if (repeated || !parsed.success) {
      return privateNoStore(
        validatedProblem({
          status: 400,
          code: "SCHEMA_INVALID",
          title: "Invalid workshop directory selection",
          detail:
            "Use only one after, limit or state value. The directory derives ownership and problem scope from your session.",
          fixHint:
            "Omit parameters to read all states, or use state=open|archived|discarded and limit=1..100. Follow next_after with the same state selection.",
          rule: "A5",
          extensions: {
            schema: WORKSHOP_DIRECTORY_SCHEMA_ID,
            example: {
              method: "GET",
              path: workshopDirectoryPath(c.req.param("id"), { limit: 20 }),
            },
          },
        }),
      );
    }
    try {
      const ownedSession = () =>
        c.env.DB.prepare(SELECT_SESSION_PROBLEM_SQL)
          .bind(c.req.param("id"), auth.binding.fellowId)
          .first<{ problem_id: string }>();
      // Closed sessions are recovery contexts. A later owned session can also
      // recover this Fellow's earlier retained work on the same problem.
      const session = await ownedSession();
      if (
        session === null ||
        (auth.binding.grantedResources.problemBinding !== undefined &&
          auth.binding.grantedResources.problemBinding !== session.problem_id)
      )
        return workshopNotFound();
      await requireSessionProblemAccess(c.env.DB, session.problem_id, auth.binding, {
        readOnly: true,
      });
      const page = await readWorkshopDirectory(
        c.env.DB,
        {
          sessionId: c.req.param("id"),
          problemId: session.problem_id,
          fellowId: auth.binding.fellowId,
        },
        parsed.data,
      );
      const body = JSON.stringify(page);
      if (byteLength(body) > WORKSHOP_DIRECTORY_MAX_RESPONSE_BYTES)
        throw new WorkshopDirectoryUnavailable();
      const etag = `"${await sha256Text(body)}"`;
      const current = await authenticate(c.req.raw);
      if (!current.ok) return privateNoStore(current.response);
      const currentSession = await ownedSession();
      if (
        current.binding.fellowId !== auth.binding.fellowId ||
        currentSession?.problem_id !== session.problem_id ||
        (current.binding.grantedResources.problemBinding !== undefined &&
          current.binding.grantedResources.problemBinding !== session.problem_id)
      )
        return workshopNotFound();
      await requireSessionProblemAccess(c.env.DB, session.problem_id, current.binding, {
        readOnly: true,
      });
      const next =
        page.next_after === null
          ? null
          : workshopDirectoryPath(c.req.param("id"), {
              ...parsed.data,
              after: page.next_after,
            });
      const headers = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
        "x-robots-tag": "noindex, nofollow",
        etag,
        link: `<${WORKSHOP_DIRECTORY_SCHEMA_ID}>; rel="describedby"${next === null ? "" : `, <${next}>; rel="next"`}`,
      };
      if (
        c.req
          .header("if-none-match")
          ?.split(",")
          .some((value) => value.trim() === etag)
      )
        return new Response(null, { status: 304, headers });
      return new Response(body, { status: 200, headers });
    } catch (error) {
      if (
        error instanceof SessionProblemMissingError ||
        error instanceof ProblemArchivedError ||
        error instanceof AdmissionRequiredError
      )
        return workshopNotFound();
      return privateNoStore(
        validatedProblem({
          code: "INTERNAL_ERROR",
          title: "The private workshop directory is unavailable",
          detail: "Current private metadata could not be read safely.",
          ...readFailure(error, "Retry the same request without advancing its continuation."),
        }),
      );
    }
  });

  app.use("/v1/sessions/:id/workshop/:workshopId", async (c, next) => {
    await next();
    c.res.headers.set("cache-control", "private, no-store");
    if (c.req.method === "HEAD") {
      c.res = new Response(null, { status: c.res.status, headers: c.res.headers });
    }
  });
  app.get("/v1/sessions/:id/workshop/:workshopId", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return privateNoStore(auth.response);
    const searchParams = new URL(c.req.url).searchParams;
    let requestedVersion: number | undefined;
    if (searchParams.size > 0) {
      if (searchParams.size > 1 || !searchParams.has("version")) {
        return privateNoStore(
          validatedProblem({
            status: 400,
            code: "SCHEMA_INVALID",
            title: "Workshop object reads take only optional version parameter",
            detail:
              "This route reads one stored work product revision. Unknown query parameters are refused.",
            fixHint: "Omit query parameters or specify ?version=N.",
            rule: "A5",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: {
                method: "GET",
                path: `/v1/sessions/${c.req.param("id")}/workshop/${c.req.param("workshopId")}?version=1`,
              },
            },
          }),
        );
      }
      const rawVersion = searchParams.get("version");
      if (rawVersion === null || !/^[1-9]\d*$/.test(rawVersion)) {
        return privateNoStore(
          validatedProblem({
            status: 400,
            code: "SCHEMA_INVALID",
            title: "Invalid version parameter",
            detail: "The version query parameter must be a positive integer.",
            fixHint: "Specify ?version=N with a positive integer such as ?version=1.",
            rule: "A5",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: {
                method: "GET",
                path: `/v1/sessions/${c.req.param("id")}/workshop/${c.req.param("workshopId")}?version=1`,
              },
            },
          }),
        );
      }
      requestedVersion = Number.parseInt(rawVersion, 10);
    }
    try {
      // Closed sessions remain valid recovery contexts. Scope ownership before
      // selecting any private row or reaching R2; a session never grants access
      // to another Fellow's object, even when both share a sponsor.
      const session = await c.env.DB.prepare(SELECT_SESSION_PROBLEM_SQL)
        .bind(c.req.param("id"), auth.binding.fellowId)
        .first<{ problem_id: string }>();
      if (
        session === null ||
        (auth.binding.grantedResources.problemBinding !== undefined &&
          auth.binding.grantedResources.problemBinding !== session.problem_id)
      )
        return workshopNotFound();
      await requireSessionProblemAccess(c.env.DB, session.problem_id, auth.binding, {
        readOnly: true,
      });
      const head = await c.env.DB.prepare(
        `SELECT workshop_id, type, title, body_md, cas_hash, relates_to_json,
          workshop_seq, created_at, revision_json, publication_json, current_version, state, ledger_intent_json
         FROM workshop_objects
         WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ?`,
      )
        .bind(c.req.param("workshopId"), session.problem_id, auth.binding.fellowId)
        .first<{
          workshop_id: string;
          type: string;
          title: string;
          body_md: string;
          cas_hash: string | null;
          relates_to_json: string;
          revision_json: string | null;
          publication_json: string | null;
          workshop_seq: number;
          created_at: string;
          current_version: number;
          state: string;
          ledger_intent_json: string | null;
        }>();
      if (head === null) return workshopNotFound();

      let target = {
        workshop_id: head.workshop_id,
        type: head.type,
        title: head.title,
        body_md: head.body_md,
        cas_hash: head.cas_hash,
        relates_to_json: head.relates_to_json,
        revision_json: head.revision_json,
        publication_json: head.publication_json,
        workshop_seq: head.workshop_seq,
        created_at: head.created_at,
        version: head.current_version,
        current_version: head.current_version,
        state: head.state,
        ledger_intent_json: head.ledger_intent_json,
      };

      if (requestedVersion !== undefined) {
        const rev = await readWorkshopRevision(c.env.DB, head, requestedVersion);
        if (rev === null) return workshopNotFound();
        target = rev;
      }

      const object = await materializeWorkshopObject(c.env, target);
      const body = JSON.stringify(
        WorkshopObjectResponseSchema.parse({
          schema: SESSIONS_SCHEMA_URI,
          problem_id: session.problem_id,
          fellow_id: auth.binding.fellowId,
          object,
          body_sha256: await sha256Text(object.body_md),
        }),
      );
      const etag = `"${await sha256Text(body)}"`;
      // Storage reads can await. Re-read credential/grant state before returning
      // either private bytes or a conditional receipt after a pause/revocation.
      const current = await authenticate(c.req.raw);
      if (!current.ok) return privateNoStore(current.response);
      if (
        current.binding.fellowId !== auth.binding.fellowId ||
        (current.binding.grantedResources.problemBinding !== undefined &&
          current.binding.grantedResources.problemBinding !== session.problem_id)
      )
        return workshopNotFound();
      await requireSessionProblemAccess(c.env.DB, session.problem_id, current.binding, {
        readOnly: true,
      });
      const headers = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
        etag,
      };
      if (
        c.req
          .header("if-none-match")
          ?.split(",")
          .some((value) => value.trim() === etag)
      ) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(body, { status: 200, headers });
    } catch (error) {
      if (error instanceof SessionProblemMissingError) return workshopNotFound();
      return privateNoStore(
        validatedProblem({
          code: "INTERNAL_ERROR",
          title: "The private workshop object is unavailable",
          detail: "The complete work product could not be read safely.",
          ...readFailure(error, "Retry shortly. If this persists, report the time of the request."),
        }),
      );
    }
  });

  const synthesisDraftNotFound = () =>
    privateNoStore(
      validatedProblem({
        status: 404,
        code: "WORKSHOP_NOT_FOUND",
        title: "No such private synthesis",
        detail: "No synthesis draft visible to this Fellow matches the request.",
        fixHint:
          "Use your own session on the draft's problem and follow its synthesis directory read URLs.",
      }),
    );
  const privateSynthesisRead = async (c: Context<{ Bindings: Env }>, next: () => Promise<void>) => {
    await next();
    c.res.headers.set("cache-control", "private, no-store");
    c.res.headers.set("x-robots-tag", "noindex, nofollow");
    if (c.req.method === "HEAD")
      c.res = new Response(null, { status: c.res.status, headers: c.res.headers });
  };
  app.use("/v1/sessions/:id/syntheses", privateSynthesisRead);
  app.use("/v1/sessions/:id/syntheses/:synthesisId", privateSynthesisRead);
  const handleSynthesisDraftRecovery = async (c: Context<{ Bindings: Env }>) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return privateNoStore(auth.response);
    const sessionId = c.req.param("id") ?? "";
    const synthesisId = c.req.param("synthesisId");
    if (synthesisId !== undefined && !SynthesisIdSchema.safeParse(synthesisId).success)
      return synthesisDraftNotFound();
    const params = new URL(c.req.url).searchParams;
    const parsed = SessionSynthesisDraftQuerySchema.safeParse(Object.fromEntries(params));
    if (
      !parsed.success ||
      new Set(params.keys()).size !== params.size ||
      (synthesisId !== undefined && params.size > 0)
    )
      return privateNoStore(
        validatedProblem({
          status: 400,
          code: "SCHEMA_INVALID",
          title: "Invalid private synthesis selection",
          detail:
            "The directory accepts one after, limit and state value; exact draft reads take no query parameters.",
          fixHint:
            "Follow a read_url unchanged, or list drafts with limit=1..100 and optional state=draft|published.",
          rule: "A5",
          extensions: {
            schema: SYNTHESES_SCHEMA_ID,
            example: { method: "GET", path: sessionSynthesisDraftsPath(sessionId) },
          },
        }),
      );
    try {
      const ownedSession = () =>
        c.env.DB.prepare(SELECT_SESSION_PROBLEM_SQL)
          .bind(sessionId, auth.binding.fellowId)
          .first<{ problem_id: string }>();
      const session = await ownedSession();
      if (
        session === null ||
        (auth.binding.grantedResources.problemBinding !== undefined &&
          auth.binding.grantedResources.problemBinding !== session.problem_id)
      )
        return synthesisDraftNotFound();
      await requireSessionProblemAccess(c.env.DB, session.problem_id, auth.binding, {
        readOnly: true,
      });
      const scope = { sessionId, problemId: session.problem_id, fellowId: auth.binding.fellowId };
      const face =
        synthesisId === undefined
          ? await readSynthesisDraftDirectory(c.env.DB, scope, parsed.data)
          : await readSynthesisDraft(c.env.DB, scope, synthesisId);
      if (face === null) return synthesisDraftNotFound();
      const body = JSON.stringify(face);
      if (
        byteLength(body) >
        (synthesisId === undefined
          ? SESSION_SYNTHESIS_DRAFT_INDEX_MAX_BYTES
          : SYNTHESIS_DRAFT_PAGE_MAX_BYTES)
      )
        throw new SynthesisDraftRecoveryUnavailable();
      const etag = `"${await sha256Text(body)}"`;
      // Rebinding, grant reduction, transfer or withdrawn access during storage
      // reads must not release private content, including a conditional 304.
      const current = await authenticate(c.req.raw);
      if (!current.ok) return privateNoStore(current.response);
      const currentSession = await ownedSession();
      if (
        current.binding.fellowId !== auth.binding.fellowId ||
        currentSession?.problem_id !== session.problem_id ||
        (current.binding.grantedResources.problemBinding !== undefined &&
          current.binding.grantedResources.problemBinding !== session.problem_id)
      )
        return synthesisDraftNotFound();
      await requireSessionProblemAccess(c.env.DB, session.problem_id, current.binding, {
        readOnly: true,
      });
      const next =
        "next_after" in face && face.next_after !== null
          ? sessionSynthesisDraftsPath(sessionId, { ...parsed.data, after: face.next_after })
          : null;
      const headers = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
        "x-robots-tag": "noindex, nofollow",
        etag,
        link: `<${SYNTHESES_SCHEMA_ID}#/$defs/${synthesisId === undefined ? "session_draft_index" : "session_draft"}>; rel="describedby"${next === null ? "" : `, <${next}>; rel="next"`}`,
      };
      if (
        c.req
          .header("if-none-match")
          ?.split(",")
          .some((value) => value.trim() === etag)
      )
        return new Response(null, { status: 304, headers });
      return new Response(body, { status: 200, headers });
    } catch (error) {
      if (
        error instanceof SessionProblemMissingError ||
        error instanceof ProblemArchivedError ||
        error instanceof AdmissionRequiredError
      )
        return synthesisDraftNotFound();
      return privateNoStore(
        validatedProblem({
          code: "INTERNAL_ERROR",
          title: "Private synthesis recovery is unavailable",
          detail: "The current private synthesis could not be read safely.",
          ...readFailure(error, "Retry the same request without advancing its continuation."),
        }),
      );
    }
  };
  app.get("/v1/sessions/:id/syntheses", handleSynthesisDraftRecovery);
  app.get("/v1/sessions/:id/syntheses/:synthesisId", handleSynthesisDraftRecovery);

  // A recovery read deliberately includes closed sessions. Keep ownership in
  // the SQL predicate and never load the handback or workshop bodies.
  app.use("/v1/sessions", async (c, next) => {
    await next();
    c.res.headers.set("cache-control", "private, no-store");
    c.res.headers.set("x-robots-tag", "noindex, nofollow");
    if (c.req.method === "HEAD")
      c.res = new Response(null, { status: c.res.status, headers: c.res.headers });
  });
  app.get("/v1/sessions", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return privateNoStore(auth.response);
    const parameters = new URL(c.req.url).searchParams;
    const parsed = SessionDirectoryQuerySchema.safeParse(Object.fromEntries(parameters));
    if (new Set(parameters.keys()).size !== parameters.size || !parsed.success)
      return privateNoStore(
        validatedProblem({
          status: 400,
          code: "SCHEMA_INVALID",
          title: "Invalid session directory selection",
          detail:
            "Use only one after or limit value. This directory reads the authenticated Fellow's sessions within the credential's current problem access.",
          fixHint:
            "Omit parameters to start, or follow next_url. limit must be 1..50; after must be copied unchanged from next_after.",
          rule: "A5",
          extensions: {
            schema: `${SESSIONS_V1_SCHEMA}/session_directory_query.json`,
            example: { method: "GET", path: "/v1/sessions?limit=20" },
          },
        }),
      );
    try {
      const result = await readSessionDirectory(
        c.env.DB,
        auth.binding,
        parsed.data,
        new Date().toISOString(),
      );
      const body = JSON.stringify(result.page);
      if (byteLength(body) > SESSION_DIRECTORY_MAX_RESPONSE_BYTES)
        throw new SessionDirectoryUnavailable();
      const etag = `"${await sha256Text(body)}"`;
      const current = await authenticate(c.req.raw);
      if (!current.ok) return privateNoStore(current.response);
      if (!(await result.recheck(current.binding)))
        throw new PassingReadError("SESSION_DIRECTORY_CHANGED");
      const headers = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": "private, no-store",
        "x-robots-tag": "noindex, nofollow",
        etag,
        link: `<${SESSION_DIRECTORY_SCHEMA_URI}>; rel="describedby"${result.page.next_url === null ? "" : `, <${result.page.next_url}>; rel="next"`}`,
      };
      return new Response(c.req.header("if-none-match") === etag ? null : body, {
        status: c.req.header("if-none-match") === etag ? 304 : 200,
        headers,
      });
    } catch (error) {
      if (error instanceof SessionDirectoryAuthorityChanged)
        return privateNoStore(
          validatedProblem({
            status: 401,
            code: "FELLOW_TOKEN_INVALID",
            title: "Fellow bearer token is not accepted",
            detail: "The credential's current read authority could not be confirmed.",
            fixHint: "Use your current approved Fellow credential and retry the directory read.",
          }),
        );
      return privateNoStore(
        validatedProblem({
          code: "INTERNAL_ERROR",
          title: "The private session directory is unavailable",
          detail: "Current session metadata and access could not be verified.",
          ...readFailure(error, "Retry the same request without advancing its continuation."),
        }),
      );
    }
  });

  app.get("/v1/sessions/:id", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return privateNoStore(auth.response);
    try {
      const sessionId = c.req.param("id");
      const now = new Date().toISOString();
      const row = await c.env.DB.prepare(
        `SELECT s.session_id, s.problem_id, s.intent, s.opened_at,
           s.last_heartbeat_at, s.idle_close_at, s.closed_at, s.provenance_json,
           ${sessionCloseReasonSql("s")} AS close_reason,
           (SELECT COUNT(*) FROM leases l WHERE l.session_id = s.session_id
             AND l.fellow_id = s.fellow_id AND l.problem_id = s.problem_id
             AND l.status IN ('active', 'challenged') AND l.leased_until > ?) AS active_lease_count,
           p.public_seq AS public_cursor,
           COALESCE((SELECT MAX(w.workshop_seq) FROM workshop_objects w
             WHERE w.problem_id = s.problem_id AND w.fellow_id = s.fellow_id), 0)
             AS workshop_cursor
         FROM sessions s JOIN problems p ON p.id = s.problem_id
         WHERE s.session_id = ? AND s.fellow_id = ?`,
      )
        .bind(now, sessionId, auth.binding.fellowId)
        .first<{
          session_id: string;
          problem_id: string;
          intent: string | null;
          opened_at: string;
          last_heartbeat_at: string;
          idle_close_at: string;
          closed_at: string | null;
          close_reason: "explicit" | "idle" | "direct-append" | "unknown" | null;
          active_lease_count: number;
          provenance_json: string | null;
          public_cursor: number;
          workshop_cursor: number;
        }>();
      if (row === null)
        return privateNoStore(
          validatedProblem({
            status: 404,
            code: "SESSION_NOT_FOUND",
            title: "No such session",
            detail: "No session is available to this credential with this id.",
            fixHint:
              "Use the session_id returned by POST /v1/sessions with its owning Fellow credential.",
            rule: "A5",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: {
                method: "POST",
                path: "/v1/sessions",
                body: { problem_id: "P-4DSP", intent: "explore" },
              },
            },
          }),
        );
      const { provenance_json: provenanceJson, ...status } = row;
      const provenance = readSessionProvenance(provenanceJson);
      const lifecycle =
        row.closed_at !== null
          ? "closed"
          : row.idle_close_at <= now
            ? "idle-deadline-passed"
            : "open";
      const problemBinding = auth.binding.grantedResources.problemBinding;
      let canRead = problemBinding === undefined || problemBinding === row.problem_id;
      if (canRead) {
        try {
          await requireSessionProblemAccess(c.env.DB, row.problem_id, auth.binding, {
            readOnly: true,
          });
        } catch (error) {
          if (
            !(
              error instanceof SessionProblemMissingError || error instanceof AdmissionRequiredError
            )
          )
            throw error;
          canRead = false;
        }
      }
      const statusIntent = SessionIntentSchema.safeParse(row.intent);
      const canClose =
        lifecycle === "open" &&
        authorizeFellowWrite({
          effect: "session.close",
          credential: auth.binding,
          target: { kind: "session-close", problemId: row.problem_id, cleanupOnly: true },
          usage: {
            eventsRecorded:
              auth.binding.grantedResources.eventBudget === undefined
                ? 0
                : await credentialEventsRecorded(c.env.DB, auth.binding.credentialId),
            artifactBytesRecorded: 0,
          },
          now: Date.now(),
        }).decision === "allow";
      const nextActions: SessionOpenResponse["next_actions"] =
        canRead && lifecycle === "open"
          ? [
              {
                method: "GET",
                url: `/v1/sessions/${row.session_id}/pack?profile=working`,
                why: "Read the current pack before continuing this open session.",
              },
              ...sessionIntentPackActions(
                row.session_id,
                statusIntent.success ? statusIntent.data : undefined,
              ),
            ]
          : [
              {
                method: "GET",
                url: "/v1/hello",
                why: "Check current identity and available actions before starting another session.",
              },
            ];
      if (canClose) nextActions.push(sessionCloseNextAction(row.session_id));
      if (canRead && lifecycle === "open" && row.active_lease_count > 0) {
        nextActions.push({
          method: "GET",
          url: `/v1/sessions/${sessionId}/leases`,
          why: "Inspect current leases on this problem. Match session_id to find your session's reservations.",
        });
      }
      if (canRead && row.workshop_cursor > 0) {
        nextActions.push({
          method: "GET",
          url: workshopDirectoryPath(row.session_id),
          why: "Find your retained private work on this problem and follow its exact revision read URLs.",
        });
      }
      if (canRead)
        nextActions.push({
          method: "GET",
          url: sessionSynthesisDraftsPath(row.session_id),
          why: "Recover your private synthesis drafts and their sponsor or steward publication status, including drafts from earlier sessions.",
        });
      const body = SessionStatusResponseSchema.parse({
        ...status,
        lifecycle_state: lifecycle,
        active_lease_count: canRead ? row.active_lease_count : null,
        provenance,
        next_actions: nextActions,
        omitted: [
          ...(row.close_reason === "unknown" ? ["close_reason"] : []),
          ...(provenance === null ? ["session_identity_metadata"] : []),
          "protocol_policy_ack",
          ...(canRead ? [] : ["leases"]),
          "effective_permissions",
        ],
      });
      return c.json(body, 200, { "cache-control": "private, no-store" });
    } catch (error) {
      return privateNoStore(
        validatedProblem({
          code: "INTERNAL_ERROR",
          title: "Session status unavailable",
          detail:
            "The session status could not be read safely. That does not mean the session is absent or closed.",
          ...readFailure(error, "Retry this authenticated GET."),
        }),
      );
    }
  });

  // --- POST /v1/sessions/:id/heartbeat -----------------------------------
  app.post("/v1/sessions/:id/heartbeat", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;

    const bodyBytes = await readBoundedRequestBody(c.req.raw, MAX_SESSION_REQUEST_BODY_BYTES);
    if (!bodyBytes.ok) {
      if (bodyBytes.reason === "too-large") return bodyTooLargeResponse();
      return heartbeatBodyInvalidProblem();
    }

    let bodyJson: unknown = {};
    if (bodyBytes.bytes.length > 0) {
      try {
        bodyJson = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bodyBytes.bytes));
      } catch {
        return heartbeatBodyInvalidProblem();
      }
    }

    const parsed = SessionHeartbeatRequestSchema.safeParse(bodyJson);
    if (!parsed.success) return heartbeatBodyInvalidProblem();

    const sessionId = c.req.param("id");
    const db = c.env.DB;
    const digest = await writeRequestDigest(`POST ${c.req.path}`, parsed.data);
    try {
      const owned = await db
        .prepare(SELECT_SESSION_PROBLEM_SQL)
        .bind(sessionId, auth.binding.fellowId)
        .first<{ problem_id: string }>();
      if (!owned) {
        const missing = await openAuthSession(db, sessionId, auth, "session");
        if (missing instanceof Response) return missing;
        return writeRefusedProblem();
      }
      // A retained pulse describes an already committed renewal. Later
      // workspace governance must not make that receipt unrecoverable, but
      // current credential authority is still required to release it.
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "session_heartbeat",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => SessionHeartbeatResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return (await authLive(db, auth)) ? replay : writeRefusedProblem();
      await requireSessionProblemAccess(db, owned.problem_id, auth.binding);
      if ((await membershipRoleOf(db, owned.problem_id, auth.binding.fellowId)) === undefined)
        return problemMembershipAdmissionProblem();
      let logRenewals = async () => {};
      // The response names the leases it renews, so the commit requires the set
      // it read. If one was taken or released in between, look again, once.
      let lookedAgain = false;
      const result = await replayOrCommit(
        db,
        "session_heartbeat",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => SessionHeartbeatResponseSchema.parse(JSON.parse(raw)),
        async () => {
          const session = await openAuthSession(db, sessionId, auth, "session");
          if (session instanceof Response) throw new SessionRouteRefusalError(session);

          const now = new Date();
          const lastHeartbeatAt = now.toISOString();
          const idleCloseAt = new Date(now.getTime() + SESSION_IDLE_MS).toISOString();
          const renewedLeaseUntil = new Date(now.getTime() + 2 * 60 * 60 * 1000).toISOString();

          const activeObjectLeases = await db
            .prepare(
              `SELECT lease_id, problem_id, object_ref, object_id, session_id, fellow_id, sponsor_id, objective, deliverable, parallel_safe, leased_until
         FROM leases
         WHERE problem_id = ? AND fellow_id = ? AND session_id = ? AND status IN ('active', 'challenged') AND leased_until > ?
         ORDER BY lease_id ASC`,
            )
            .bind(session.problem_id, auth.binding.fellowId, sessionId, lastHeartbeatAt)
            .all<{
              lease_id: string;
              problem_id: string;
              object_ref: string;
              object_id: string;
              session_id: string;
              fellow_id: string;
              sponsor_id: string;
              objective: string;
              deliverable: string;
              parallel_safe: number;
              leased_until: string;
            }>();

          const renewedLeases = Array.from(
            new Set([...checkedD1Rows(activeObjectLeases).map((r) => r.object_ref)]),
          ).sort();

          const responsePayload = SessionHeartbeatResponseSchema.parse({
            session_id: session.session_id,
            last_heartbeat_at: lastHeartbeatAt,
            idle_close_at: idleCloseAt,
            renewed_leases: renewedLeases,
          });
          logRenewals = async () => {
            for (const l of activeObjectLeases.results ?? []) {
              logLeaseOps({
                record_type: "lease-transition",
                lease_id: l.lease_id,
                problem_id: l.problem_id,
                object_ref: l.object_ref,
                object_id: l.object_id,
                session_id: l.session_id,
                fellow_id: l.fellow_id,
                sponsor_id: l.sponsor_id,
                mode: l.parallel_safe ? "parallel_safe" : "exclusive",
                objective_digest: await sha256Hex(l.objective),
                deliverable_digest: await sha256Hex(l.deliverable),
                transition: "renewed",
                expiry: renewedLeaseUntil,
                clock_source: "server_clock",
              });
            }
          };
          return {
            value: responsePayload,
            statements: (sealed, claimToken) => {
              const owns = `EXISTS (SELECT 1 FROM session_write_replays
      WHERE scope = 'session_heartbeat' AND principal_scope = ? AND idempotency_key = ?
        AND request_digest = ? AND claim_token = ?)`;
              const owner = [auth.binding.fellowId, key, digest, claimToken];
              const statements = [
                db
                  .prepare(`INSERT INTO session_write_replays
        (scope, principal_scope, idempotency_key, request_digest, response_ciphertext,
         response_initialization_vector, expires_at, claim_token)
        SELECT 'session_heartbeat', ?, ?, ?, ?, ?, ?, ?
        WHERE EXISTS (${LIVE_LEDGER_CREDENTIAL_SQL})
          AND EXISTS (SELECT 1 FROM sessions s JOIN problems p ON p.id = s.problem_id
            JOIN fellow_tokens t ON t.credential_id = ?
            WHERE s.session_id = ? AND s.fellow_id = t.fellow_id AND t.sponsor_id = ?
              AND s.last_heartbeat_at <= ?
              AND s.closed_at IS NULL AND s.idle_close_at > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              AND p.admission_mode <> 'archived-read-only'
              AND EXISTS (SELECT 1 FROM problem_memberships membership
                WHERE membership.problem_id = p.id AND membership.fellow_id = s.fellow_id)
              AND (json_extract(t.granted_resources_json, '$.problemBinding') IS NULL
                OR json_extract(t.granted_resources_json, '$.problemBinding') = p.id)
              AND (p.status <> 'private-draft' OR (p.sponsor_id = t.sponsor_id
                AND (p.created_by_fellow_id = t.fellow_id
                  OR json_extract(t.granted_resources_json, '$.problemBinding') = p.id))))
          AND (SELECT json_group_array(lease_id) FROM
            (SELECT lease_id FROM leases WHERE problem_id = ? AND fellow_id = ? AND session_id = ?
              AND status IN ('active', 'challenged') AND leased_until > strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
              ORDER BY lease_id)) = ?
        ${SID_CONFLICT}`)
                  .bind(
                    auth.binding.fellowId,
                    key,
                    digest,
                    sealed.ciphertext,
                    sealed.initializationVector,
                    Math.floor(Date.now() / 1000) + Math.floor(REPLAY_TTL_MS / 1000),
                    claimToken,
                    auth.binding.credentialId,
                    auth.binding.credentialId,
                    sessionId,
                    auth.binding.sponsorId,
                    lastHeartbeatAt,
                    session.problem_id,
                    auth.binding.fellowId,
                    sessionId,
                    JSON.stringify((activeObjectLeases.results ?? []).map((l) => l.lease_id)),
                  ),
                db
                  .prepare(
                    `UPDATE sessions
           SET last_heartbeat_at = ?, last_activity_at = max(COALESCE(last_activity_at, ''), ?),
             idle_close_at = max(idle_close_at, ?)
           WHERE session_id = ? AND closed_at IS NULL AND ${owns}`,
                  )
                  .bind(
                    lastHeartbeatAt,
                    lastHeartbeatAt,
                    idleCloseAt,
                    session.session_id,
                    ...owner,
                  ),
              ];

              if ((activeObjectLeases.results ?? []).length > 0) {
                statements.push(
                  db
                    .prepare(
                      `UPDATE leases
             SET leased_until = max(leased_until, ?), updated_at = ?
             WHERE problem_id = ? AND fellow_id = ? AND session_id = ? AND status IN ('active', 'challenged') AND leased_until > ? AND ${owns}`,
                    )
                    .bind(
                      renewedLeaseUntil,
                      lastHeartbeatAt,
                      session.problem_id,
                      auth.binding.fellowId,
                      sessionId,
                      lastHeartbeatAt,
                      ...owner,
                    ),
                );
              }

              return statements;
            },
          };
        },
        (error) => {
          if (lookedAgain || !(error instanceof ReplayClaimNotCommittedError)) return false;
          lookedAgain = true;
          return true;
        },
      );
      if (!result.replayed) void logRenewals();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      return privateNoStore(c.json(result.value, 200));
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      if (error instanceof SessionRouteRefusalError) return error.response;
      if (error instanceof SessionProblemMissingError) return writeRefusedProblem();
      if (error instanceof ProblemArchivedError || isArchivedProblemWriteError(error))
        return archivedProblemWriteProblem();
      if (error instanceof AdmissionRequiredError || isProblemMembershipAdmissionError(error))
        return problemMembershipAdmissionProblem();
      if (error instanceof ReplayClaimNotCommittedError) {
        const current = await openAuthSession(db, sessionId, auth, "session");
        if (current instanceof Response) return current;
        const problem = await db
          .prepare("SELECT admission_mode FROM problems WHERE id = ?")
          .bind(current.problem_id)
          .first<{ admission_mode: string }>();
        if (problem?.admission_mode === "archived-read-only") return archivedProblemWriteProblem();
        if ((await membershipRoleOf(db, current.problem_id, auth.binding.fellowId)) === undefined)
          return problemMembershipAdmissionProblem();
        return writeRefusedProblem();
      }
      throw error;
    }
  });

  // --- POST /v1/sessions -------------------------------------------------
  app.post("/v1/sessions", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const key = idempotencyKeyOrRefusal(c.req.raw, "/v1/sessions");
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = SessionOpenRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "SESSION_OPEN_BODY_INVALID",
        title: "The session-open body does not match the contract",
        detail: "The JSON body does not match the session-open contract.",
        fixHint:
          "Send {problem_id, intent?, declared?, protocol_digest?}. intent is one of prove, refute, review, sharpen-statement, explore. declared must match the registered model and harness and may include reasoning_effort and tools_note. After reading the current protocol, include its exact protocol_digest to acknowledge it while opening the session; omission does not acknowledge.",
        rule: "A5",
        extensions: {
          ...requestFieldHints(SessionOpenRequestSchema, rawBody),
          schema: SESSIONS_SCHEMA_URI,
          example: { problem_id: "P-4DSP", intent: "prove" },
        },
      });
    }
    const db = c.env.DB;
    const digest = await writeRequestDigest("POST /v1/sessions", parsed.data);
    try {
      // Exact replay is a fact about a prior active operation, not a new
      // admission. It stays ahead of the fresh-write policy check.
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "session_open",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => SessionOpenResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) {
        // A receipt from the old permissive admission path is not a private grant.
        await requireSessionProblemAccess(db, parsed.data.problem_id, auth.binding);
        if (parsed.data.include_pack === "working") {
          const headers = new Headers(replay.headers);
          headers.set("x-asimp-internal-include-pack", "working");
          return new Response(replay.body, {
            status: replay.status,
            statusText: replay.statusText,
            headers,
          });
        }
        return replay;
      }
      const declarationSecrets = scanFieldsForCredentials({
        declared:
          parsed.data.declared === undefined ? undefined : JSON.stringify(parsed.data.declared),
      });
      if (declarationSecrets.length > 0) {
        return secretShapedContentProblem(declarationSecrets, {
          problem_id: parsed.data.problem_id,
          declared: {
            model: "<registered model>",
            harness: "<registered harness>",
            tools_note: "<the same note with the credential removed>",
          },
        });
      }
      const decision = authorizeFellowWrite({
        effect: "session.open",
        credential: auth.binding,
        target: { kind: "session-admission", problemId: parsed.data.problem_id },
        // Durable credential-attributed accounting belongs to wqlf. This
        // route only supplies the existing synthetic evaluator input.
        usage: {
          eventsRecorded: await authEvents(db, auth),
          artifactBytesRecorded: 0,
        },
        now: Date.now(),
      });
      if (decision.decision !== "allow") return writeRefusedProblem();
      if (
        parsed.data.protocol_digest !== undefined &&
        parsed.data.protocol_digest !== getDocument("protocol").digest
      ) {
        return privateNoStore(
          validatedProblem({
            status: 409,
            code: "PROTOCOL_DIGEST_MISMATCH",
            title: "Protocol digest does not match current version",
            detail:
              "The supplied acknowledgment does not identify the current protocol. No session was opened or protocol acknowledged.",
            fixHint:
              "Read the current protocol in GET /v1/hello or GET /protocol.md, then retry session open with its exact digest.",
            rule: "A5",
            extensions: {
              schema: `${SESSIONS_V1_SCHEMA}/session_open_request.json`,
              example: {
                problem_id: parsed.data.problem_id,
                protocol_digest: getDocument("protocol").digest,
              },
            },
          }),
        );
      }
      // A new session would have nothing to read here and nowhere to publish. One that is
      // already open can still be read and closed (ejsx.98).
      const hidden = await refuseWhileHidden(db, parsed.data.problem_id);
      if (hidden) return hidden;
      const result = await replayOrCommit(
        db,
        "session_open",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => SessionOpenResponseSchema.parse(JSON.parse(raw)),
        async () => {
          await requireSessionProblemAccess(db, parsed.data.problem_id, auth.binding);
          // A fresh open reclaims the Fellow's overdue slots, just as a direct append does.
          await expireIdleSessions(db, { fellowId: auth.binding.fellowId });
          const existing = await db
            .prepare(
              "SELECT session_id FROM sessions WHERE fellow_id = ? AND problem_id = ? AND closed_at IS NULL",
            )
            .bind(auth.binding.fellowId, parsed.data.problem_id)
            .first<{ session_id: string }>();
          if (existing !== null && existing !== undefined) {
            throw new SessionExistsError(existing.session_id);
          }
          // Fable §5.5: at most two open sessions per Fellow across ALL
          // problems. This pre-check only picks the friendly refusal payload;
          // the commit-time trigger (0037) makes the cap binding under races.
          const openElsewhere = await db
            .prepare(
              `SELECT session_id FROM sessions
               WHERE fellow_id = ? AND closed_at IS NULL
               ORDER BY opened_at, session_id`,
            )
            .bind(auth.binding.fellowId)
            .all<{ session_id: string }>();
          const openIds = checkedD1Rows(openElsewhere).map((row) => row.session_id);
          if (openIds.length >= 2) throw new SessionCapReachedError(openIds);
          const now = new Date();
          const sessionId = mintId("S");
          const openedAt = now.toISOString();
          const idleCloseAt = new Date(now.getTime() + SESSION_IDLE_MS).toISOString();
          const provenance = snapshotSessionProvenance(
            auth.binding,
            "explicit",
            parsed.data.declared,
          );
          const value = SessionOpenResponseSchema.parse({
            session_id: sessionId,
            problem_id: parsed.data.problem_id,
            intent: parsed.data.intent ?? null,
            opened_at: openedAt,
            idle_close_at: idleCloseAt,
            provenance,
            next_actions: sessionOpenNextActions(sessionId, parsed.data.intent),
          });
          return {
            value,
            statements: (sealed, claimToken) => [
              db
                .prepare(
                  `INSERT INTO session_write_replays
                     ${SID_COLS}
                   SELECT 'session_open', ?, ?, ?, ?, ?, ?, ?
                   WHERE EXISTS (
                     SELECT 1 FROM problems WHERE id = ? AND (
                       status <> 'private-draft' OR (
                         sponsor_id = ? AND (created_by_fellow_id = ? OR id = ?)
                       )
                     )
                   )
                     AND NOT EXISTS (
                       SELECT 1 FROM sessions
                       WHERE fellow_id = ? AND problem_id = ? AND closed_at IS NULL
                     )
                     AND EXISTS (${LIVE_LEDGER_CREDENTIAL_SQL})
                   ${SID_CONFLICT}`,
                )
                .bind(
                  auth.binding.fellowId,
                  key,
                  digest,
                  sealed.ciphertext,
                  sealed.initializationVector,
                  replayExpiry(),
                  claimToken,
                  parsed.data.problem_id,
                  auth.binding.sponsorId,
                  auth.binding.fellowId,
                  auth.binding.grantedResources.problemBinding ?? null,
                  auth.binding.fellowId,
                  parsed.data.problem_id,
                  auth.binding.credentialId,
                ),
              db
                .prepare(
                  `INSERT INTO sessions
                     (session_id, fellow_id, problem_id, intent, opened_at,
                      last_heartbeat_at, idle_close_at, provenance_json, opened_public_cursor)
                   SELECT ?, ?, ?, ?, ?, ?, ?, ?,
                     (SELECT public_seq FROM problems WHERE id = ?)
                   FROM session_write_replays
                   WHERE scope = 'session_open' AND principal_scope = ?
                     ${SID_KEY_MATCH}`,
                )
                .bind(
                  sessionId,
                  auth.binding.fellowId,
                  parsed.data.problem_id,
                  parsed.data.intent ?? null,
                  openedAt,
                  openedAt,
                  idleCloseAt,
                  JSON.stringify(provenance),
                  parsed.data.problem_id,
                  auth.binding.fellowId,
                  key,
                  digest,
                  claimToken,
                ),
              // Opening a session on a problem IS joining it (§6.8): the
              // membership and replay become durable with the session.
              db
                .prepare(
                  `INSERT INTO problem_memberships (problem_id, fellow_id, role, joined_at)
                   SELECT
                     s.problem_id,
                     s.fellow_id,
                     CASE
                       WHEN p.writer_cap IS NOT NULL AND (
                         SELECT COUNT(*) FROM problem_memberships pm
                         WHERE pm.problem_id = s.problem_id AND pm.role = 'contributor'
                       ) >= p.writer_cap THEN 'observer'
                       ELSE 'contributor'
                     END,
                     ?
                   FROM sessions s
                   JOIN problems p ON p.id = s.problem_id
                   WHERE s.session_id = ?
                   ON CONFLICT(problem_id, fellow_id) DO NOTHING`,
                )
                .bind(openedAt, sessionId),
              ...(parsed.data.protocol_digest === undefined
                ? []
                : [
                    db
                      .prepare(
                        `INSERT INTO fellow_protocol_acks
                           (fellow_id, protocol_digest, acknowledged_at)
                         SELECT ?, ?, ? FROM session_write_replays
                         WHERE scope = 'session_open' AND principal_scope = ?
                           ${SID_KEY_MATCH}
                           AND EXISTS (
                             SELECT 1 FROM sessions WHERE session_id = ? AND fellow_id = ?
                           )
                         ON CONFLICT(fellow_id, protocol_digest) DO NOTHING`,
                      )
                      .bind(
                        auth.binding.fellowId,
                        parsed.data.protocol_digest,
                        openedAt,
                        auth.binding.fellowId,
                        key,
                        digest,
                        claimToken,
                        sessionId,
                        auth.binding.fellowId,
                      ),
                  ]),
            ],
          };
        },
      );

      try {
        const membership = await membershipRoleOf(
          db,
          parsed.data.problem_id,
          auth.binding.fellowId,
        );
        const prob = await db
          .prepare("SELECT writer_cap FROM problems WHERE id = ?")
          .bind(parsed.data.problem_id)
          .first<{ writer_cap: number | null }>();
        const counts = await db
          .prepare(
            `SELECT
               COUNT(CASE WHEN role = 'contributor' THEN 1 END) as contributors,
               COUNT(CASE WHEN role = 'observer' THEN 1 END) as observers
             FROM problem_memberships WHERE problem_id = ?`,
          )
          .bind(parsed.data.problem_id)
          .first<{ contributors: number; observers: number }>();
        logRosterDiagnostic({
          problemId: parsed.data.problem_id,
          rosterVersion: result.value.opened_at,
          requestedRole: "contributor",
          effectiveRole: membership ?? "observer",
          cap: prob?.writer_cap ?? null,
          aggregateCounts: {
            contributors: counts?.contributors ?? 0,
            observers: counts?.observers ?? 0,
          },
          decisionCode: membership === "observer" ? "ROSTER_OVERFLOW_OBSERVER" : "SLOT_ASSIGNED",
          requestId: c.req.header("cf-ray") ?? undefined,
        });
      } catch {
        // Diagnostic logging must never fail the request
      }

      const openResponse = privateNoStore(c.json(result.value, result.replayed ? 200 : 201));
      if (parsed.data.include_pack === "working") {
        openResponse.headers.set("x-asimp-internal-include-pack", "working");
      }
      return openResponse;
    } catch (error) {
      if (error instanceof SessionDeclarationMismatchError) {
        return privateNoStore(
          validatedProblem({
            status: 422,
            code: "SCHEMA_INVALID",
            title: "A session must keep its registered Fellow identity",
            detail:
              "The declared model or harness differs from the identity approved for this Fellow.",
            fixHint:
              "Use this Fellow's registered model and harness. To change either, onboard and approve a new Fellow, then open the session with its credential.",
            rule: "A3",
            extensions: {
              schema: `${SESSIONS_V1_SCHEMA}/session_open_request.json`,
              example: { problem_id: parsed.data.problem_id, intent: "explore" },
            },
          }),
        );
      }
      if (
        error instanceof ProblemArchivedError ||
        error instanceof AdmissionRequiredError ||
        error instanceof WriterCapReachedError
      ) {
        return writeRefusedProblem();
      }
      if (error instanceof SessionProblemMissingError) {
        return validatedProblem({
          status: 404,
          code: "PROBLEM_NOT_FOUND",
          title: "No such problem",
          detail: `No problem named ${error.problemId} exists on this ledger.`,
          fixHint: "Check the problem id against GET /problems.json and retry.",
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: PROBLEMS_EXAMPLE,
          },
        });
      }
      if (error instanceof SessionCapReachedError || isSessionCapAbort(error)) {
        return sessionCapReachedProblem(
          error instanceof SessionCapReachedError
            ? error.openSessionIds
            : await openSessionIdsOf(db, auth.binding.fellowId),
        );
      }
      if (error instanceof SessionExistsError) {
        return sessionExistsProblem(error.sessionId);
      }
      if (error instanceof ReplayClaimNotCommittedError) {
        const problemRow = await db
          .prepare("SELECT id FROM problems WHERE id = ?")
          .bind(parsed.data.problem_id)
          .first<{ id: string }>();
        if (problemRow === null || problemRow === undefined) {
          return validatedProblem({
            status: 404,
            code: "PROBLEM_NOT_FOUND",
            title: "No such problem",
            detail: `No problem named ${parsed.data.problem_id} exists on this ledger.`,
            fixHint: "Check the problem id against GET /problems.json and retry.",
            rule: "A5",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: PROBLEMS_EXAMPLE,
            },
          });
        }
        const existing = await db
          .prepare(
            "SELECT session_id FROM sessions WHERE fellow_id = ? AND problem_id = ? AND closed_at IS NULL",
          )
          .bind(auth.binding.fellowId, parsed.data.problem_id)
          .first<{ session_id: string }>();
        if (existing !== null && existing !== undefined) {
          return sessionExistsProblem(existing.session_id);
        }
        // The cap trigger can abort the batch at commit time when a concurrent
        // same-Fellow open won the last free slot: re-read the live count and
        // answer the teaching cap face instead of the coarse policy face.
        const openIds = await openSessionIdsOf(db, auth.binding.fellowId);
        if (openIds.length >= 2) return sessionCapReachedProblem(openIds);
        // Every contract-shaped cause is excluded above, so the election was
        // lost to the commit-time credential liveness clause: a revoke landed
        // between this request's authentication and its batch. It answers with
        // the one coarse policy face, never a cause the caller could probe.
        return writeRefusedProblem();
      }
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
  });

  // --- GET /v1/sessions/:id/pack -----------------------------------------
  app.get("/v1/sessions/:id/pack", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return privateNoStore(auth.response);
    const db = c.env.DB;
    const session = await packSessionOf(db, c.req.param("id"), auth.binding.fellowId);
    if (session instanceof Response) return session;
    // Intent is a hint from the owned session, never a query-supplied grant.
    // Older rows without a recognized hint keep the canonical selection.
    const sessionIntent = SessionIntentSchema.safeParse(session.intent);
    let provenance: ReturnType<typeof readSessionProvenance>;
    try {
      provenance = readSessionProvenance(session.provenance_json);
    } catch {
      return privateNoStore(
        validatedProblem({
          status: 500,
          code: "INTERNAL_ERROR",
          title: "The session pack is unavailable",
          detail: "The session's recorded provenance could not be read safely.",
          fixHint: "Retry the request. If it persists, report the route and time of the attempt.",
        }),
      );
    }
    const packProvenance = sessionPackProvenance(session.session_id, provenance);
    const url = new URL(c.req.url);
    const profileParam = url.searchParams.get("profile") ?? "working";
    if (!PROFILES.includes(profileParam as PackProfile)) {
      return privateNoStore(
        validatedProblem({
          status: 400,
          code: "UNKNOWN_PROFILE",
          title: "Unknown pack profile",
          detail: "The ?profile= value is not one this route serves.",
          fixHint: `Use one of: ${PROFILES.join(", ")}.`,
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              method: "GET",
              path: "/v1/sessions/<id>/pack?profile=working",
            },
            allowed: PROFILES,
          },
        }),
      );
    }
    const profile = profileParam as PackProfile;
    let targetParam = url.searchParams.get("target");
    let selectedClaimLocation: string | undefined;
    if (
      targetParam !== null &&
      (url.searchParams.getAll("target").length !== 1 ||
        !PackTargetQuerySchema.safeParse({ profile, target: targetParam }).success)
    ) {
      return privateNoStore(
        validatedProblem({
          status: 400,
          code: "SCHEMA_INVALID",
          title: "Invalid pack target",
          detail: "A target must select one problem-local claim version on a claim or review pack.",
          fixHint:
            "Use profile=claim or profile=review with one target=C-1@1. The problem is your session's problem.",
          rule: "P9",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              method: "GET",
              path: `/v1/sessions/${session.session_id}/pack?profile=review&target=C-1@1`,
            },
          },
        }),
      );
    }
    const requestedMaxTokens = packBudgetOrRefusal(url.searchParams.get("max_tokens"), profile);
    if (requestedMaxTokens instanceof Response) return privateNoStore(requestedMaxTokens);

    const membership = await sessionRole(db, session, auth);
    const packProblem = await db
      .prepare("SELECT status, unlisted, admission_mode FROM problems WHERE id = ?")
      .bind(session.problem_id)
      .first<{ status: string; unlisted: number; admission_mode: string | null }>();
    const isPrivateDraft = packProblem?.status === "private-draft";
    const problemClosed = packProblem !== null && isClosedProblem(packProblem.status);
    const publicWritesAvailable =
      packProblem !== null && packProblem.admission_mode !== "archived-read-only" && !problemClosed;
    const protocolConflictAvailable =
      packProblem !== null &&
      !isPrivateDraft &&
      packProblem.admission_mode !== "archived-read-only";
    const currentCursor = await readCursor(db, session.problem_id);
    let cursor = currentCursor;
    let fullAfter = 0;
    if (profile === "full" || url.searchParams.has("after") || url.searchParams.has("through")) {
      const afterText = url.searchParams.get("after");
      const throughText = url.searchParams.get("through");
      const after = afterText === null ? 0 : eventTailCursor(afterText);
      const through = throughText === null ? undefined : eventTailCursor(throughText);
      const query = FullPackQuerySchema.safeParse({ profile, after, through });
      const invalidParameter = [...url.searchParams.keys()].some(
        (key) =>
          !["profile", "max_tokens", "after", "through"].includes(key) ||
          url.searchParams.getAll(key).length !== 1,
      );
      if (
        invalidParameter ||
        after === undefined ||
        (throughText !== null && through === undefined) ||
        !query.success ||
        (query.success && (query.data.through ?? currentCursor) > currentCursor)
      ) {
        return privateNoStore(
          validatedProblem({
            status: 400,
            code: "CURSOR_INVALID",
            title: "Invalid full-pack continuation",
            detail:
              "Only full packs accept after and through. They must be canonical nonnegative integers, after <= through <= the public cursor; a continuation requires through.",
            fixHint:
              "Start with profile=full, then follow its next_actions URL to retain the captured cursor. Each full-page control advances only across represented records.",
            rule: "A5",
            extensions: {
              schema: `${SESSIONS_V1_SCHEMA}/full_pack_query.json`,
              example: { profile: "full", after: 0, through: currentCursor },
            },
          }),
        );
      }
      cursor = query.data.through ?? currentCursor;
      fullAfter = query.data.after;
    }
    const sinceParam = url.searchParams.get("since");
    const baseDigestRaw = url.searchParams.get("base_digest");
    let since: number | undefined;
    let baseDigestParam: string | undefined;
    if (sinceParam !== null || baseDigestRaw !== null) {
      const parsedSince = PackSinceQuerySchema.safeParse({
        profile,
        since: sinceParam === null ? Number.NaN : Number(sinceParam),
        ...(baseDigestRaw === null ? {} : { base_digest: baseDigestRaw }),
      });
      if (
        sinceParam === null ||
        url.searchParams.getAll("since").length !== 1 ||
        !/^(?:0|[1-9][0-9]{0,15})$/.test(sinceParam) ||
        (baseDigestRaw !== null && url.searchParams.getAll("base_digest").length !== 1) ||
        !parsedSince.success ||
        parsedSince.data.since > cursor
      ) {
        return privateNoStore(
          validatedProblem({
            status: 400,
            code: "CURSOR_INVALID",
            title: "Invalid orientation cursor",
            detail:
              "since must be one canonical nonnegative safe integer no greater than the current problem cursor, on an orient or working pack; optional base_digest must be a 64-character lowercase SHA-256 hex digest paired with since.",
            fixHint:
              "Read an orient or working pack without since, then use an observed problem cursor (and optional x-asimp-base-digest header as base_digest) with profile=orient or profile=working. Event omissions link to complete cursor-safe tails.",
            rule: "A5",
            extensions: {
              schema: `${SESSIONS_V1_SCHEMA}/pack_since_query.json`,
              example: { profile: "working", since: cursor },
            },
          }),
        );
      }
      since = parsedSince.data.since;
      baseDigestParam = parsedSince.data.base_digest;
    }
    let promotionBudget: RateLimitBudget | undefined;
    let privatePack: PrivateProblemPackSection | undefined;
    const privatePackInput = {
      db,
      credential: auth.binding,
      problemId: session.problem_id,
      sessionId: session.session_id,
      cursor,
      profile,
    };
    const packResponse = async (composed: ReturnType<typeof composePack>): Promise<Response> => {
      const deltaOutcome =
        profile === "orient" || profile === "working"
          ? await applyDeltaBaseMatch(composed, baseDigestParam, since)
          : undefined;
      let activeComposed = deltaOutcome?.composed ?? composed;
      let rendered = renderProjection(composedPackToProjection(activeComposed), "json");
      if (deltaOutcome?.mode === "delta") {
        const deltaItemTokens = activeComposed.items.reduce(
          (total, item) => total + item.tokens,
          0,
        );
        const deltaEstimate = Math.max(
          1,
          Math.min(
            activeComposed.budget_tokens,
            Math.max(deltaItemTokens, Math.ceil(rendered.bytes / 4)),
          ),
        );
        activeComposed = { ...activeComposed, tokens_estimate: deltaEstimate };
        rendered = renderProjection(composedPackToProjection(activeComposed), "json");
      }
      const parsed = JSON.parse(rendered.body);
      PackResponseSchema.parse(parsed);
      const body = JSON.stringify(parsed);
      const itemTokenTotal = activeComposed.items.reduce((total, item) => total + item.tokens, 0);
      // Keep the composer's budget tied to the canonical rendering.
      const est = Math.max(activeComposed.tokens_estimate, Math.ceil(rendered.bytes / 4));
      if (itemTokenTotal > est) {
        throw new Error("pack composer token estimate diverged from the canonical JSON face");
      }
      // Impact echo (1e7): authors of dead ends this pack actually served
      // learn so privately. Best effort; never changes the pack.
      const servedDeadEnds = activeComposed.items
        .filter((item) => item.kind === "dead-end" || item.kind === "dead-end-headline")
        .map((item) => item.id);
      if (servedDeadEnds.length > 0) {
        await echoServedDeadEnds(db, {
          problemId: session.problem_id,
          servedFellowId: auth.binding.fellowId,
          deadEndIds: servedDeadEnds,
        });
      }
      const etag = `"${await sha256Text(body)}"`;
      const headers: Record<string, string> = {
        "cache-control": "private, no-store",
        "content-type": "application/json; charset=utf-8",
        etag,
        ...(selectedClaimLocation === undefined
          ? {}
          : { "content-location": selectedClaimLocation }),
        ...(deltaOutcome === undefined ? {} : { "x-asimp-base-digest": deltaOutcome.baseDigest }),
        ...(deltaOutcome?.mode === "delta"
          ? {
              "x-asimp-delta-mode": "delta",
              "x-asimp-delta-since": String(deltaOutcome.since),
            }
          : deltaOutcome?.mode === "full-fallback"
            ? {
                "x-asimp-delta-mode": "full-fallback",
                "x-asimp-delta-fallback-reason": deltaOutcome.fallbackReason,
              }
            : {}),
      };
      if (privatePack !== undefined) {
        let current = false;
        let failure: unknown = new PassingReadError("PRIVATE_PACK_CHANGED");
        try {
          current = await privateProblemPackStillCurrent(
            privatePackInput,
            privatePack.sourceWitness,
          );
        } catch (error) {
          // A failed authority/source read must not release private bytes or
          // endorse an earlier cached response with a 304.
          failure = error;
        }
        if (!current)
          return privateNoStore(
            validatedProblem({
              code: "INTERNAL_ERROR",
              title: "The private session context changed",
              detail:
                "The current private formulation and access could not be confirmed. No private pack was returned.",
              ...readFailure(failure, "Refetch this same pack URL before continuing the session."),
            }),
          );
      }
      // Governance can change while asynchronous sections are composed. Do
      // not publish stale write actions or endorse them with a cached 304.
      // Published-problem packs also contain private workshop and handback
      // material. Reauthenticate after composition just as their direct
      // private read routes do; a former binding is not continuing authority.
      const currentAuth = await authenticate(c.req.raw);
      if (!currentAuth.ok) return privateNoStore(currentAuth.response);
      let problemStillCurrent = false;
      let failure: unknown = new PassingReadError("SESSION_PACK_CHANGED");
      try {
        const currentSession = await packSessionOf(
          db,
          session.session_id,
          currentAuth.binding.fellowId,
        );
        if (currentSession instanceof Response) return privateNoStore(currentSession);
        const currentProblem = await db
          .prepare("SELECT status, unlisted, admission_mode FROM problems WHERE id = ?")
          .bind(session.problem_id)
          .first<{ status: string; unlisted: number; admission_mode: string | null }>();
        const currentMembership = await membershipRoleOf(
          db,
          session.problem_id,
          auth.binding.fellowId,
        );
        problemStillCurrent =
          currentSession.problem_id === session.problem_id &&
          currentAuth.binding.fellowId === auth.binding.fellowId &&
          currentAuth.binding.sponsorId === auth.binding.sponsorId &&
          currentAuth.binding.credentialId === auth.binding.credentialId &&
          currentAuth.binding.tokenHash === auth.binding.tokenHash &&
          currentAuth.binding.credentialProfile === auth.binding.credentialProfile &&
          currentAuth.binding.fellowStatus === auth.binding.fellowStatus &&
          (currentAuth.binding.grantedResources.problemBinding === undefined ||
            currentAuth.binding.grantedResources.problemBinding === session.problem_id) &&
          // Successful reauthentication changes lastUsedAt, not these grants.
          JSON.stringify(currentAuth.binding.grantedScopes) ===
            JSON.stringify(auth.binding.grantedScopes) &&
          JSON.stringify(currentAuth.binding.grantedResources) ===
            JSON.stringify(auth.binding.grantedResources) &&
          currentProblem !== null &&
          currentProblem.status === packProblem?.status &&
          currentProblem.unlisted === packProblem?.unlisted &&
          currentProblem.admission_mode === packProblem?.admission_mode &&
          currentMembership === membership;
      } catch (error) {
        // An unavailable source cannot confirm the composed permissions.
        failure = error;
      }
      if (!problemStillCurrent)
        return privateNoStore(
          validatedProblem({
            code: "INTERNAL_ERROR",
            title: "The session workspace changed",
            detail:
              "The current workspace and its write permissions could not be confirmed. No pack was returned.",
            ...readFailure(failure, "Refetch this same pack URL before continuing the session."),
          }),
        );
      const ifNoneMatch = c.req.header("if-none-match");
      if (ifNoneMatch?.split(",").some((v) => v.trim() === etag)) {
        return new Response(null, { status: 304, headers });
      }
      return new Response(body, { status: 200, headers });
    };
    const composePackResponse = async (
      selection: Parameters<typeof composePack>[0],
      {
        allowCompactActions = true,
        includeProvenance = true,
        firstClaimFallback,
      }: {
        allowCompactActions?: boolean;
        includeProvenance?: boolean;
        firstClaimFallback?: {
          selection: Parameters<typeof composePack>[0];
          formulationId: string;
          moveItemId: string;
        };
      } = {},
    ): Promise<Response> => {
      const input: Parameters<typeof composePack>[0] = {
        ...selection,
        viewer: {
          ...selection.viewer,
          reader: { fellow: auth.binding.fellowId, target: targetParam ?? undefined },
        },
        provenance: includeProvenance ? packProvenance.provenance : undefined,
        omitted: [
          ...(selection.omitted ?? []),
          ...(includeProvenance
            ? packProvenance.omitted
            : [sessionPackProvenanceBudgetOmission(session.session_id)]),
        ],
      };
      // Session provenance is mandatory context. When action prose displaces
      // the stable identity/inoculation prefix, keep one real larger-pack read
      // and disclose the omitted actions. Query pins and viewer permissions
      // survive unchanged, and the fallback can run only once per response.
      const compactSelection = (
        referenceProvenance: boolean,
      ): Parameters<typeof composePack>[0] => {
        const currentBucket = bucketizePackBudget(input.requested_max_tokens);
        const nextBucket = PACK_BUDGET_BUCKETS.find((bucket) => bucket > currentBucket);
        const larger = new URL(url);
        larger.searchParams.set("profile", input.profile);
        if (nextBucket !== undefined) larger.searchParams.set("max_tokens", String(nextBucket));
        return {
          ...selection,
          candidates: selection.candidates.map((candidate) =>
            candidate.id === "SYS-inoculation"
              ? copyLabeled(candidate, { why_included: "hierarchy" })
              : candidate.id === "SYS-identity" && provenance !== null
                ? copyLabeled(candidate, {
                    body: `fellow=${auth.binding.name}${
                      referenceProvenance
                        ? `\n${sessionPackProvenanceReference(session.session_id, provenance)}`
                        : ""
                    }`,
                    why_included: "identity",
                  })
                : candidate,
          ),
          action_candidates: labelActions([
            {
              method: "GET",
              url:
                nextBucket === undefined
                  ? `/v1/sessions/${session.session_id}`
                  : `${larger.pathname}${larger.search}`,
              why:
                nextBucket === undefined ? "Read the complete session snapshot." : "Larger pack.",
              public_read: false,
            },
          ]),
          omitted: [
            ...(selection.omitted ?? []),
            ...(selection.omitted?.some((item) => item.reason === "next_actions_budget")
              ? []
              : [{ reason: "next_actions_budget" }]),
          ],
        };
      };
      const compactActionResponse = (): Promise<Response> | undefined => {
        if (!allowCompactActions || input.viewer.membership === "none") return undefined;
        return composePackResponse(compactSelection(!includeProvenance), {
          allowCompactActions: false,
          includeProvenance,
        });
      };
      const provenanceReferenceResponse = (): Promise<Response> | undefined => {
        if (!includeProvenance || provenance === null || input.viewer.membership === "none")
          return undefined;
        return composePackResponse(compactSelection(true), {
          allowCompactActions: false,
          includeProvenance: false,
        });
      };
      const composeContextualPack = (input: Parameters<typeof composePack>[0]) => {
        let composed = composePack(input);
        // Omission metadata can displace another tail item. Account for every
        // newly omitted rubric/target record before publishing the measured face.
        if (input.profile === "review" || targetParam !== null) {
          const omitted = [...(input.omitted ?? [])];
          const disclosed = new Set(omitted.map((item) => item.detail));
          while (true) {
            const included = new Set(composed.items.map((item) => item.id));
            const missing = input.candidates.filter(
              (item) =>
                (item.kind === "review-rubric" ||
                  (targetParam !== null && item.kind.startsWith("claim-"))) &&
                !included.has(item.id) &&
                !disclosed.has(item.id),
            );
            if (missing.length === 0) break;
            for (const item of missing) {
              omitted.push({ reason: "budget_exceeded", detail: item.id });
              disclosed.add(item.id);
            }
            composed = composePack({ ...input, omitted });
          }
        }
        // A section-level disclosure stays bounded even when all twenty
        // records miss the smallest bucket. Listing every excluded ID here
        // would itself overflow that bucket. Full-read actions remain usable.
        if (
          input.candidates.some(
            (item) =>
              item.scope === "ledger" &&
              (item.kind === "dead-end" || item.kind === "dead-end-headline") &&
              !composed.items.some((included) => included.id === item.id),
          )
        ) {
          composed = composePack({
            ...input,
            omitted: [
              ...(input.omitted ?? []),
              {
                reason: "budget_exceeded",
                detail: "public-dead-ends: whole entries omitted; follow the full-read action",
              },
            ],
          });
        }
        if (
          input.candidates.some(
            (item) =>
              (item.kind === "problem-formulation" || item.kind === "orientation-event") &&
              !composed.items.some((included) => included.id === item.id),
          )
        ) {
          composed = composePack({
            ...input,
            omitted: [
              ...(input.omitted ?? []),
              ...composed.omitted.filter(
                (item) =>
                  item.reason === "budget_exceeded" &&
                  item.detail ===
                    "public-dead-ends: whole entries omitted; follow the full-read action",
              ),
              {
                reason: "budget_exceeded",
                detail: isPrivateDraft
                  ? "private-formulation: whole formulation omitted; read the linked private problem detail before continuing preparation"
                  : "orientation-context: whole formulation or event records omitted; use the linked problem and complete event-tail reads before advancing a catch-up cursor",
              },
            ],
          });
        }
        // Bound source-family and sponsor-instruction omission accounting;
        // never recycle generated generic markers until bytes converge.
        composed = accountSponsorDirectiveOmissions(input, composed);
        return accountArrivalContextOmissions(input, composed);
      };
      try {
        const composed = composeWithWorkingMoveBudget(input, composeContextualPack);
        const prefixOmitted = input.candidates.some(
          (item) =>
            (item.id === "SYS-inoculation" ||
              item.id === "SYS-identity" ||
              item.id === "SYS-projection-staleness" ||
              item.id === "SYS-digest") &&
            !composed.items.some((included) => included.id === item.id),
        );
        if (
          firstClaimFallback !== undefined &&
          (prefixOmitted ||
            !composed.items.some(({ id }) => id === firstClaimFallback.formulationId) ||
            !composed.items.some(({ id }) => id === firstClaimFallback.moveItemId))
        )
          return composePackResponse(firstClaimFallback.selection);
        if (prefixOmitted) {
          const compact = compactActionResponse() ?? provenanceReferenceResponse();
          if (compact !== undefined) return await compact;
        }
        return await packResponse(composed);
      } catch (error) {
        if (error instanceof IfcViolationError) {
          return ifcViolationResponse(error);
        }
        if (error instanceof PackComposerError) {
          if (error.code === "MANDATORY_OVERHEAD_EXCEEDS_BUDGET") {
            if (firstClaimFallback !== undefined)
              return composePackResponse(firstClaimFallback.selection);
            const compact = compactActionResponse() ?? provenanceReferenceResponse();
            if (compact !== undefined) return await compact;
          }
          return privateNoStore(
            validatedProblem({
              status: 500,
              code: "INTERNAL_ERROR",
              title: "The session pack is unavailable",
              detail: "The session pack could not be composed safely.",
              fixHint:
                "Retry the request. If it persists, report the route and the time of the attempt.",
            }),
          );
        }
        throw error;
      }
    };
    if (membership === undefined) {
      return composePackResponse({
        schema: "asimposium.pack.v1",
        session: session.session_id,
        problem: session.problem_id,
        profile,
        cursor,
        requested_max_tokens: requestedMaxTokens,
        viewer: {
          audience: "session",
          membership: "none",
          effective_permissions: [],
        },
        candidates: [],
        action_candidates: [],
        omitted: [{ reason: "no_membership" }],
      });
    }
    if (profile === "full") {
      // A full export is isolated from mutable quota, private workshop,
      // handback and directive context. Its continuation is an immutable
      // public-sequence window subject to current content controls.
      try {
        let release: (() => Promise<void>) | undefined;
        const pack = await readFullPack(db, {
          session: session.session_id,
          problem: session.problem_id,
          through: cursor,
          after: fullAfter,
          requestedMaxTokens,
          membership,
          provenance,
          captureRelease: (guard) => {
            release = guard;
          },
        });
        if (release === undefined) throw new Error("Missing full pack release check");
        const response = await packResponse(pack);
        if (response.status === 200 || response.status === 304) await release();
        return response;
      } catch (error) {
        if (error instanceof IfcViolationError) return ifcViolationResponse(error);
        if (error instanceof FullPackSourceUnavailableError) {
          return privateNoStore(
            validatedProblem({
              status: 404,
              code: "PROBLEM_NOT_FOUND",
              title: "Public problem not available",
              detail:
                "No public problem is available for this full pack. No continuation was advanced.",
              fixHint:
                "Read /v1/hello for accessible assignments, or retry after the public problem becomes available.",
              rule: "A5",
              extensions: {
                schema: `${SESSIONS_V1_SCHEMA}/full_pack_query.json`,
                example: {
                  method: "GET",
                  path: `/v1/sessions/${session.session_id}/pack?profile=full`,
                },
              },
            }),
          );
        }
        return privateNoStore(
          validatedProblem({
            code: "INTERNAL_ERROR",
            title: "The full pack is unavailable",
            detail:
              "This public-sequence page could not be composed safely. No continuation was advanced.",
            ...readFailure(
              error,
              "Retry this same URL. If it persists, report the route and time of the attempt.",
            ),
          }),
        );
      }
    }
    try {
      const sponsorLimit = parseSponsorLimit(c.env.SPONSOR_PROMOTION_RATE_LIMIT);
      promotionBudget = await getRemainingBudget(db, {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sponsorLimit,
      });
    } catch {
      // Safe reads remain usable even if quota storage is unavailable
    }
    const candidates: PackCandidate[] = [];
    // The composer refuses an entry without a label, so whoever adds a section says here what
    // its reader may return. P12: the review of a claim never shows its author's workshop.
    const add = (c: IfcConfidentiality, ...section: readonly PackCandidate[]) =>
      candidates.push(...labelCandidates(section, c));
    // Private work carries the Fellow that its row names, and only that Fellow's pack takes it.
    const addPrivate = (owner: string, ...section: readonly PackCandidate[]) =>
      candidates.push(...labelCandidates(section, "WorkshopPrivate", owner));
    let claimsTruncated = false;
    let leasesTruncated = false;
    let hasLeaseContext = false;
    let claimContentUnavailable = false;
    let claimHistoryBudgetExceeded = false;
    let claimStandingUnavailable = false;
    let workshopHeadsTruncated = false;
    let directiveContext: Awaited<ReturnType<typeof readActiveSponsorDirectives>>;
    try {
      // Every contextual profile uses the current Fellow's instruction channel.
      // The public full export returns above and never reads private steering.
      directiveContext = await readActiveSponsorDirectives(
        db,
        auth.binding,
        session.problem_id,
        protocolConflictAvailable && profile !== "digest" ? session.session_id : undefined,
      );
    } catch (error) {
      return privateNoStore(
        validatedProblem({
          code: "INTERNAL_ERROR",
          title: "Active sponsor instructions are unavailable",
          detail:
            "The current sponsor instructions could not be read. No contextual pack was issued.",
          ...readFailure(error, "Retry this same pack URL before continuing the session."),
        }),
      );
    }
    const graveyardOmissions: { reason: string; detail: string }[] = [];
    const synthesisOmissions: { reason: string; detail: string }[] = [];

    // Stable prefix: identity + assignment first (prompt-cache money, §7.3).
    add("Public", {
      kind: "identity",
      id: "SYS-identity",
      scope: "ledger",
      tokens: 1,
      untrusted: true,
      body: `fellow=${auth.binding.name} self-declared model=${auth.binding.model} self-declared harness=${auth.binding.harness} problem=${session.problem_id} session=${session.session_id}`,
      why_included: "identify the Fellow and its unverified declared runtime",
      stable_prefix: 1,
    });
    add("Public", {
      kind: "identity",
      id: "SYS-inoculation",
      scope: "system",
      tokens: 1,
      untrusted: false,
      body: INOCULATION_DIGEST.join("\n"),
      why_included: "reader guidance",
      stable_prefix: 0,
    });
    if (problemClosed)
      add("Public", {
        kind: "standing-context",
        id: "SYS-problem-closed",
        scope: "system",
        tokens: 1,
        untrusted: false,
        body: await closedProblemNote(db, session.problem_id, packProblem.status),
        why_included: "say what this problem still accepts",
        stable_prefix: 1,
      });
    // The reader's own instructions, from the reader's own sponsor.
    add("ReviewBlinded", ...directiveContext.candidates);

    if (isPrivateDraft) {
      try {
        const section = await readPrivateProblemPack(privatePackInput);
        if (section === null)
          return privateNoStore(
            validatedProblem({
              status: 404,
              code: "PROBLEM_NOT_FOUND",
              title: "Private problem context is unavailable",
              detail: "No accessible private formulation is available for this session.",
              fixHint: "Read /v1/hello for current assignments and session recovery.",
              rule: "A5",
              extensions: {
                schema: SESSIONS_SCHEMA_URI,
                example: { method: "GET", path: "/v1/hello" },
              },
            }),
          );
        privatePack = section;
      } catch (error) {
        return privateNoStore(
          validatedProblem({
            code: "INTERNAL_ERROR",
            title: "The private session context is unavailable",
            detail: "The private formulation and retained work could not be read safely.",
            ...readFailure(error, "Retry this same pack URL before continuing the session."),
          }),
        );
      }
      if (["hello", "orient", "working", "digest"].includes(profile))
        return composePackResponse({
          schema: "asimposium.pack.v1",
          session: session.session_id,
          problem: session.problem_id,
          profile,
          cursor,
          requested_max_tokens: requestedMaxTokens,
          viewer: {
            audience: "session",
            membership: privatePack.membership,
            effective_permissions: privatePack.effectivePermissions,
          },
          candidates: [...candidates, ...privatePack.candidates],
          action_candidates: [...directiveContext.actions, ...privatePack.actions],
          omitted: [
            ...privatePack.omitted,
            ...(directiveContext.omitted === null
              ? []
              : [{ reason: "candidate_limit", detail: directiveContext.omitted }]),
          ],
          degraded: [],
        });
    }

    const promotionLimited =
      promotionBudget === undefined ||
      promotionBudget.remaining === 0 ||
      promotionBudget.sponsor_remaining === 0;
    if (profile === "digest") {
      const digest = await readDigestPack({
        db,
        problemId: session.problem_id,
        sessionId: session.session_id,
        credential: auth.binding,
        role: membership,
        cursor,
        promotionLimited,
        quotaUnavailable: promotionBudget === undefined,
      });
      return composePackResponse({
        schema: "asimposium.pack.v1",
        session: session.session_id,
        problem: session.problem_id,
        profile,
        cursor,
        requested_max_tokens: requestedMaxTokens,
        viewer: { audience: "session", membership, effective_permissions: [] },
        // This profile advertises reads only. Full write contracts and their
        // fresh permission checks remain on the canonical next/working reads.
        candidates: [
          ...candidates,
          ...labelCandidates(digest.candidates, "WorkshopPrivate", auth.binding.fellowId),
        ],
        action_candidates: [...directiveContext.actions, ...digest.actions],
        omitted: [
          ...digest.omitted,
          ...(directiveContext.omitted === null
            ? []
            : [{ reason: "candidate_limit", detail: directiveContext.omitted }]),
        ],
        degraded: digest.degraded,
      });
    }

    // These bounded readers share the captured ledger cursor and do not
    // depend on one another. Read them together, then preserve the established
    // candidate order; own-handback precedence still comes from stable_prefix.
    // Each reader retains its existing explicit unavailable/omitted behavior.
    const [orientation, questions, frontier, sharedHandoff] = await Promise.all([
      profile === "orient" || profile === "working"
        ? readOrientationPack(db, session.problem_id, cursor, since)
        : { candidates: [], omitted: [], actions: [] },
      profile === "orient" || profile === "working"
        ? readQuestionPack(db, session.problem_id, cursor)
        : { candidates: [], omitted: [], actions: [] },
      !isPrivateDraft && (profile === "orient" || profile === "working")
        ? readResearchFrontierPack(db, session.problem_id, cursor)
        : { candidates: [], omitted: [], actions: [] },
      !isPrivateDraft && (profile === "orient" || profile === "working")
        ? readSharedHandoffPack(db, session.problem_id, cursor)
        : { candidates: [], omitted: [], actions: [] },
    ]);
    add("Public", ...orientation.candidates);
    add("Public", ...questions.candidates);
    add("Public", ...frontier.candidates);
    add("Public", ...sharedHandoff.candidates);

    // An untargeted claim read uses the same exact-version composer as an
    // explicit pin. Select after checking membership and private-draft scope.
    // Eight bounded public heads cap the bytes verified just to choose a pin.
    let claimSelectionOmission: { reason: string; detail: string } | undefined;
    if (profile === "claim" && targetParam === null) {
      const heads = await readPackClaimHeads(db, session.problem_id, cursor, 8);
      for (const head of heads) {
        if (head.statement === null) continue;
        const pin = PackTargetQuerySchema.safeParse({
          profile,
          target: `${head.id}@${head.version}`,
        });
        if (!pin.success) continue;
        targetParam = pin.data.target;
        url.search = new URLSearchParams({
          profile,
          target: targetParam,
          max_tokens: String(requestedMaxTokens),
        }).toString();
        selectedClaimLocation = `${url.pathname}${url.search}`;
        break;
      }
      if (targetParam === null) {
        claimSelectionOmission = {
          reason: heads.length === 0 ? "no_published_claim" : "content_unavailable",
          detail:
            heads.length === 0
              ? "No claim has been published at the pack cursor."
              : "No readable current version was found among the first eight claim heads. Choose an exact target from the public claims list.",
        };
      }
    }
    const targetSection =
      targetParam === null
        ? { candidates: [], omitted: [] }
        : await readTargetClaimPack(db, session.problem_id, cursor, targetParam);
    candidates.push(...targetSection.candidates);
    if (targetParam !== null)
      add("Public", {
        kind: "standing-context",
        id: "SYS-review-target",
        scope: "system",
        untrusted: false,
        tokens: 1,
        body: `Selected ${session.problem_id}#${targetParam}. P1: an author cannot review their own claim. P12: target records come only from the public ledger; no private workshop or handback is included. Your own sponsor instructions apply separately. A recorded review is a claim about checks, not proof.`,
        why_included: "pin review context and its limits before reading ledger content",
        stable_prefix: 2,
      });

    if (
      profile !== "hello" &&
      profile !== "review" &&
      profile !== "review-queue" &&
      profile !== "claim" &&
      targetParam === null
    ) {
      // Coordination can precede the first claim: hypotheses, questions and
      // proof gaps are leaseable objects too. This is current state, not a
      // historical assertion about the pack's captured scientific cursor.
      const leaseObservedAt = new Date().toISOString();
      const activeLeases = await db
        .prepare(
          `SELECT lease_id, object_ref, object_id, fellow_id, objective, deliverable,
                  leased_until, parallel_safe, status
           FROM leases
           WHERE problem_id = ? AND status IN ('active', 'challenged') AND leased_until > ?
           ORDER BY leased_at ASC, lease_id ASC LIMIT ?`,
        )
        .bind(session.problem_id, leaseObservedAt, PACK_LEASE_CANDIDATE_LIMIT + 1)
        .all<{
          lease_id: string;
          object_ref: string;
          object_id: string;
          fellow_id: string;
          objective: string;
          deliverable: string;
          leased_until: string;
          parallel_safe: number;
          status: "active" | "challenged";
        }>();
      if (!activeLeases.success || !Array.isArray(activeLeases.results))
        throw new Error("Current pack leases are unavailable");
      leasesTruncated = activeLeases.results.length > PACK_LEASE_CANDIDATE_LIMIT;
      const selectedLeases = activeLeases.results.slice(0, PACK_LEASE_CANDIDATE_LIMIT);
      hasLeaseContext = selectedLeases.length > 0;
      if (hasLeaseContext) {
        add("Public", {
          kind: "standing-context",
          id: "SYS-active-leases",
          scope: "system",
          tokens: 1,
          untrusted: false,
          body: `Active leases on this problem (current coordination, not frozen at the ledger cursor; a challenge does not release a reservation):\n${selectedLeases.map((l) => `- ${l.object_ref}: leased by ${l.fellow_id} until ${l.leased_until}${l.parallel_safe ? " (parallel-safe)" : ""}${l.status === "challenged" ? " · challenged" : ""}`).join("\n")}`,
          why_included:
            "display the bounded current lease holders; descriptions below are Fellow-authored data",
          stable_prefix: 12,
        });
        selectedLeases.forEach((lease, index) => {
          add("Public", {
            kind: "lease",
            id: lease.lease_id,
            scope: "ledger",
            tokens: 1,
            untrusted: true,
            body: JSON.stringify({
              object: lease.object_ref,
              fellow_id: lease.fellow_id,
              objective: lease.objective,
              deliverable: lease.deliverable,
              leased_until: lease.leased_until,
              parallel_safe: Boolean(lease.parallel_safe),
              status: lease.status,
            }),
            why_included:
              "recorded work objective and deliverable; coordination is not evidence or permission",
            stable_prefix: 13 + index,
          });
        });
      }
      const claimRows = await readPackClaimHeads(
        db,
        session.problem_id,
        cursor,
        PACK_CLAIM_CANDIDATE_LIMIT + 1,
      );
      claimsTruncated = claimRows.length > PACK_CLAIM_CANDIDATE_LIMIT;
      if (claimRows.length === 0) {
        add("Public", {
          kind: "standing-context",
          id: "SYS-claims-empty",
          scope: "system",
          tokens: 1,
          untrusted: false,
          body: isPrivateDraft
            ? "This unpublished private draft has no public claims. Continue private workshop preparation; publication is a sponsor action."
            : packProblem?.status === "sharpening"
              ? "The claims board is locked until a non-proposer statement-clear review is recorded."
              : problemClosed
                ? `No claims were published on ${session.problem_id}.`
                : `No claims on ${session.problem_id} yet. The board is open.`,
          why_included: "state the current public ledger baseline",
          stable_prefix: 10,
        });
      } else {
        // W5.4 read side: each claim's honest standing is computed from its
        // ledger events (never a stored field) and displayed with the claim.
        // The promote opens it; the reviews on the exact pinned version drive
        // it further (corroborated, disputed, …) via the state machine.
        const selectedClaims = claimRows.slice(0, PACK_CLAIM_CANDIDATE_LIMIT);
        const unreadableReceipts = new Set<number>();
        const screeningNotices = await readPublicationNotices(
          db,
          session.problem_id,
          selectedClaims
            .filter((claim) => claim.statement !== null)
            .map((claim) => claim.source_seq),
          unreadableReceipts,
        );
        let dispositions = new Map<string, ScientificDisposition>();
        try {
          dispositions = await readScientificDispositions(
            db,
            session.problem_id,
            cursor,
            PACK_CLAIM_CANDIDATE_LIMIT,
            undefined,
            undefined,
            // One claim without a standing leaves the others theirs. Its public statement
            // was authenticated separately by readPackClaimHeads at this cursor.
            () => {
              claimStandingUnavailable = true;
            },
          );
        } catch (error) {
          if (error instanceof ScientificReadBudgetExceededError) claimHistoryBudgetExceeded = true;
          else if (error instanceof ScientificInputError) claimStandingUnavailable = true;
          else throw error;
        }
        // A bounded coordination prefix must not erase a selected claim's
        // lease tag. Return at most one current holder per selected claim,
        // using one JSON parameter rather than exceeding D1's bind ceiling.
        const claimLeases = await db
          .prepare(`SELECT object_id, fellow_id, parallel_safe, status FROM (
            SELECT object_id, fellow_id, parallel_safe, status,
              ROW_NUMBER() OVER (PARTITION BY object_id ORDER BY leased_at DESC, lease_id DESC) AS lease_rank
            FROM leases
            WHERE problem_id = ? AND status IN ('active', 'challenged') AND leased_until > ?
              AND object_kind = 'claim' AND object_id IN (SELECT value FROM json_each(?))
          ) WHERE lease_rank = 1 ORDER BY object_id LIMIT ?`)
          .bind(
            session.problem_id,
            leaseObservedAt,
            JSON.stringify(selectedClaims.map((claim) => claim.id)),
            PACK_CLAIM_CANDIDATE_LIMIT,
          )
          .all<{
            object_id: string;
            fellow_id: string;
            parallel_safe: number;
            status: "active" | "challenged";
          }>();
        if (!claimLeases.success || !Array.isArray(claimLeases.results))
          throw new Error("Current claim leases are unavailable");
        const leaseMap = new Map(claimLeases.results.map((lease) => [lease.object_id, lease]));

        for (const [index, claim] of selectedClaims.entries()) {
          // The budget applies to the complete selected board history. A
          // prefix cannot supply a claim's disposition or an empty-board signal.
          if (claimHistoryBudgetExceeded) continue;
          if (claim.statement === null || unreadableReceipts.has(claim.source_seq)) {
            claimContentUnavailable = true;
            continue;
          }
          const fold = dispositions.get(claim.id);
          if (!fold && !claimStandingUnavailable)
            throw new Error("Public claim has no scientific ledger timeline");
          const leaseInfo = leaseMap.get(claim.id);
          const leaseTag = leaseInfo
            ? ` · leased by ${leaseInfo.fellow_id}${leaseInfo.parallel_safe ? " (parallel-safe)" : ""}${leaseInfo.status === "challenged" ? " · challenged" : ""}`
            : "";
          // Fable §6.6: the review-state facet displays beside the disposition,
          // computed from public reviews of the head version (as on claim faces).
          let disposition = "scientific standing unavailable";
          if (fold) {
            const reviewState = reviewStateFromRecordedReviews(
              fold.reviewFacets.filter((review) => review.targetVersion === fold.currentVersion),
            );
            disposition =
              displayClaimDisposition(fold.disposition, fold.context) +
              (fold.stale ? " · stale" : "") +
              ` · review: ${reviewState}`;
          }
          add("Public", {
            kind: "claim",
            id: claim.id,
            scope: "ledger",
            ...(screeningNotices.has(claim.source_seq)
              ? { screening_notice: screeningNotices.get(claim.source_seq)! }
              : {}),
            tokens: 1,
            untrusted: true,
            body:
              `${claim.id} (seq ${claim.source_seq}, ${disposition}${leaseTag}): ${claim.statement}` +
              (fold && fold.legacyReviews > 0
                ? `\n${fold.legacyReviews} review(s) use legacy-unverified provenance; historical declared tiers are displayed on their records but cannot earn cross-family credit.`
                : ""),
            why_included: fold
              ? "include a live public claim in ledger sequence order, with its computed disposition and review state"
              : "include the verified public claim statement at the pack cursor",
            stable_prefix: 100 + index,
          });
        }
      }

      const handback = await db
        .prepare(
          `SELECT previous.session_id, previous.fellow_id, previous.handback FROM sessions previous
           WHERE previous.problem_id = ? AND previous.fellow_id = ?
             AND ${authoredHandbackSql("previous")}
           ORDER BY previous.closed_at DESC, previous.session_id DESC LIMIT 1`,
        )
        .bind(session.problem_id, auth.binding.fellowId)
        .first<{ session_id: string; fellow_id: string; handback: string }>();
      addPrivate(
        handback?.fellow_id ?? auth.binding.fellowId,
        handback === null || handback === undefined
          ? {
              kind: "standing-context",
              id: "SYS-handback-empty",
              scope: "system",
              tokens: 1,
              untrusted: false,
              body: "You have no prior handback on this problem.",
              why_included: "state the Fellow's prior-session baseline",
              stable_prefix: 10,
            }
          : {
              kind: "handback",
              id: `HB-${handback.session_id}`,
              scope: "workshop",
              tokens: 1,
              untrusted: true,
              body: handback.handback,
              why_included: "resume this Fellow's most recent authored handback",
              stable_prefix: 10,
              requires: ["workshop:read"],
            },
      );
    }

    if (profile === "review") {
      const rubrics = generateReviewRubricsDocument();
      add("Public", {
        kind: "review-rubric",
        id: "SYS-review-rubric-catalog",
        scope: "system",
        tokens: 1,
        untrusted: false,
        body: `Review rubric catalog (${rubrics.version}). Select applicable domains; no problem domain is inferred. Report only checks actually exercised.\n${RUBRIC_DOMAINS.map((domain) => `${domain}: ${rubrics.domains[domain].items.map((item) => item.id).join(", ")}`).join("\n")}`,
        why_included: "choose relevant checks from the canonical review rubric registry",
        stable_prefix: 2,
      });
      for (const [index, domain] of RUBRIC_DOMAINS.entries()) {
        add("Public", {
          kind: "review-rubric",
          id: `SYS-review-rubric-${domain}`,
          scope: "system",
          tokens: 1,
          untrusted: false,
          body: JSON.stringify(rubrics.domains[domain]),
          why_included: `canonical ${domain} checks and failure modes; guidance is not evidence of checks performed`,
          stable_prefix: 100 + PACK_CLAIM_CANDIDATE_LIMIT + index,
        });
      }
    }
    // Profile gates keep this to at most two active public readers. Preserve
    // all source checks and the final private-authority recheck; only their
    // independent round trips overlap, never the later action decisions.
    const [ledgerSection, claimGraphSection, formalRecords, deadEndSection, reviewQueue] =
      await Promise.all([
        readLedgerPackSection(db, session.problem_id, cursor, profile),
        profile === "claim-graph"
          ? readClaimGraphPack(db, session.problem_id, cursor)
          : { candidates: [], omitted: [] },
        // Fable §7.3: formal artifacts, friction and verification accompany gaps.
        profile === "formal"
          ? readFormalRecordSection(db, session.problem_id, cursor, {
              records: loadFormalRecords,
              neutralize: (body) => neutralizeUntrustedBody(body).text,
            })
          : { candidates: [], omitted: [] },
        readDeadEndPack(db, session.problem_id, cursor, profile),
        profile === "review-queue"
          ? readReviewQueuePack(db, session.problem_id, cursor, {
              fellowId: auth.binding.fellowId,
              sponsorId: auth.binding.sponsorId,
            })
          : ({ candidates: [], omitted: [], targets: [] } as Awaited<
              ReturnType<typeof readReviewQueuePack>
            >),
      ]);
    add("Public", ...ledgerSection.candidates);
    add("Public", ...claimGraphSection.candidates);
    add("Public", ...formalRecords.candidates);
    add("Public", ...deadEndSection.candidates);
    // The reader's own invitations in it already carry a label.
    if (profile === "review-queue") add("Public", ...reviewQueue.candidates);

    // Fable §7.3: orient / working profile surfaces the synthesis-staleness line
    // ("synthesis covers through #1820 — stale by 22 material events")
    if (profile === "orient" || profile === "working") {
      try {
        // The publication must exist at this cut, not merely cover an older
        // cut. Use committed, digest-checked bytes under current content
        // controls; a hidden latest synthesis must not revive an older one.
        const page = await loadProblemSyntheses(db, session.problem_id, {
          through: cursor,
          limit: 1,
        });
        const latestSynthesis = page.syntheses[0];
        if (latestSynthesis === undefined) {
          if (page.omitted.length > 0) throw new Error("synthesis source unavailable");
        } else {
          const materialEvents = await db
            .prepare(
              `SELECT COUNT(*) AS count FROM events e
               WHERE e.problem_id = ? AND e.seq > ? AND e.seq <= ?
                 AND ${synthesisMaterialEventSql("e")}`,
            )
            .bind(session.problem_id, latestSynthesis.covers_through, cursor)
            .first<{ count: number }>();
          const staleBy = materialEvents?.count;
          if (staleBy === undefined || !Number.isSafeInteger(staleBy) || staleBy < 0)
            throw new Error("synthesis staleness unavailable");
          const readPath = `/p/${session.problem_id}/syntheses/${latestSynthesis.synthesis_id}.md`;
          add("Public", {
            kind: "standing-context",
            id: "SYS-synthesis-staleness",
            scope: "system",
            tokens: 1,
            untrusted: false,
            body: `synthesis covers through #${latestSynthesis.covers_through} — stale by ${staleBy} material events\nSynthesis ${latestSynthesis.synthesis_id}, published at #${latestSynthesis.seq}; pack cursor #${cursor}.${latestSynthesis.screening_notice === undefined ? "" : `\n${screeningNoticeText(latestSynthesis.screening_notice)}`}\n[Read synthesis](${readPath})`,
            why_included:
              "surface the latest committed synthesis at the pack cursor and material event drift",
            stable_prefix: 410,
          });
        }
      } catch {
        synthesisOmissions.push({ reason: "content_unavailable", detail: "synthesis-staleness" });
      }
    }

    // W4.2: the graveyard profile preserves the Fellow's dead ends — the
    // negative results that must never be author-erased (P6). These are the
    // Fellow's own workshop dead-end objects, newest first.
    if (profile === "graveyard") {
      const deadEnds = await db
        .prepare(
          `SELECT workshop_id, fellow_id, title, body_md, cas_hash, workshop_seq, created_at, current_version FROM workshop_objects
           WHERE problem_id = ? AND fellow_id = ? AND type IN ('dead-end-draft', 'dead-end')
           ORDER BY workshop_seq DESC LIMIT 11`,
        )
        .bind(session.problem_id, auth.binding.fellowId)
        .all<{
          workshop_id: string;
          fellow_id: string;
          title: string;
          body_md: string;
          cas_hash: string | null;
          workshop_seq: number;
          created_at: string;
          current_version: number;
        }>();
      if (!deadEnds.success || !Array.isArray(deadEnds.results))
        throw new Error("Private dead-end notes are unavailable");
      const deadEndRows = (deadEnds.results ?? []).slice(0, 10);
      if ((deadEnds.results ?? []).length > 10) {
        graveyardOmissions.push({ reason: "candidate_limit", detail: "own-workshop-dead-ends" });
      }
      if (deadEndRows.length === 0) {
        addPrivate(auth.binding.fellowId, {
          kind: "standing-context",
          id: "SYS-graveyard-empty",
          scope: "system",
          tokens: 1,
          untrusted: false,
          body: "You have no private dead-end notes on this problem.",
          why_included: "state this Fellow's private dead-end baseline",
          stable_prefix: 500,
        });
      } else {
        for (const [index, deadEnd] of deadEndRows.entries()) {
          const excerpt = deadEnd.cas_hash !== null;
          if (excerpt)
            graveyardOmissions.push({ reason: "content_excerpt", detail: deadEnd.workshop_id });
          addPrivate(deadEnd.fellow_id, {
            kind: "dead-end",
            id: deadEnd.workshop_id,
            scope: "workshop",
            tokens: 1,
            untrusted: true,
            body: `${deadEnd.title}: ${excerpt ? "[Excerpt: first 280 characters; full private body omitted.]\n" : ""}${deadEnd.body_md}\nPrivate work product: /v1/sessions/${session.session_id}/workshop/${deadEnd.workshop_id}?version=${deadEnd.current_version}`,
            why_included: "preserve a recorded dead end (negative results are first-class, P6)",
            stable_prefix: 500 + index,
            requires: ["workshop:read"],
          });
        }
      }
    }

    if (profile === "working") {
      const heads = await db
        .prepare(
          `SELECT workshop_id, fellow_id, type, title, workshop_seq, created_at, current_version FROM workshop_objects
           WHERE problem_id = ? AND fellow_id = ? AND state = 'open'
           ORDER BY workshop_seq DESC, workshop_id DESC LIMIT 6`,
        )
        .bind(session.problem_id, auth.binding.fellowId)
        .all<{
          workshop_id: string;
          fellow_id: string;
          type: string;
          title: string;
          workshop_seq: number;
          created_at: string;
          current_version: number;
        }>();
      if (!heads.success || !Array.isArray(heads.results))
        throw new Error("Private workshop heads are unavailable");
      const headRows = heads.results ?? [];
      // j9hw: one extra open row decides disclosure. Archived/discarded work
      // remains in private history, without displacing resumable objects or
      // falsely implying the active workshop has a truncated tail.
      workshopHeadsTruncated = headRows.length > 5;
      const emittedHeads = headRows.slice(0, 5);
      if (headRows.length === 0) {
        addPrivate(auth.binding.fellowId, {
          kind: "standing-context",
          id: "SYS-workshop-empty",
          scope: "system",
          tokens: 1,
          untrusted: false,
          body: "You have no open workshop objects on this problem.",
          why_included: "state the active private workshop baseline",
          stable_prefix: 300,
        });
      } else {
        for (const [index, head] of emittedHeads.entries()) {
          // A concurrent edit must not replace the work referenced by this
          // pack. The exact reader still checks current private authority and
          // returns current_version separately for safe subsequent edits.
          addPrivate(head.fellow_id, {
            kind: "workshop-head",
            id: head.workshop_id,
            scope: "workshop",
            tokens: 1,
            untrusted: true,
            body: `[${head.type}] ${head.title}\nPrivate work product: /v1/sessions/${session.session_id}/workshop/${head.workshop_id}?version=${head.current_version}`,
            why_included: "resume a recent open object in this Fellow's private workshop",
            stable_prefix: 300 + index,
            requires: ["workshop:read"],
          });
        }
      }
    }

    const actionPermissions = ["workshop:read"];
    const authorizationTarget = {
      kind: "existing-problem" as const,
      problemId: session.problem_id,
      publication: isPrivateDraft ? ("private-draft" as const) : ("published" as const),
      unlisted: packProblem?.unlisted === 1,
      membershipRole: membership,
    };
    const authorizationEventsRecorded = await credentialEventsRecorded(
      db,
      auth.binding.credentialId,
    );
    const authorizationUsage = {
      eventsRecorded: authorizationEventsRecorded,
      artifactBytesRecorded: 0,
    };
    const authorizationObservedAt = Date.now();
    if (
      authorizeFellowWrite({
        effect: "workshop.push",
        credential: auth.binding,
        target: authorizationTarget,
        usage: authorizationUsage,
        now: authorizationObservedAt,
      }).decision === "allow"
    ) {
      actionPermissions.push("workshop:write");
    }
    if (
      publicWritesAvailable &&
      packProblem?.status !== "sharpening" &&
      authorizeFellowWrite({
        effect: "promote",
        credential: auth.binding,
        target: authorizationTarget,
        usage: authorizationUsage,
        now: authorizationObservedAt,
      }).decision === "allow"
    ) {
      actionPermissions.push("promote:write");
    }
    const promotionRecovery =
      promotionBudget === undefined
        ? "Public-write capacity could not be checked. Continue drafting privately and refresh the pack before publishing."
        : promotionBudget.sponsor_limit === 0
          ? "Sponsor public writes are disabled; continue drafting in your private workshop."
          : `Promotion rate limit reached; continue drafting privately and recheck the budget after ${promotionBudget?.retry_after_seconds ?? 3600}s.`;
    const reviewAllowed =
      publicWritesAvailable &&
      authorizeFellowWrite({
        effect: "review",
        credential: auth.binding,
        target: authorizationTarget,
        usage: authorizationUsage,
        now: authorizationObservedAt,
      }).decision === "allow";
    let targetedReview = false;
    if (
      reviewAllowed &&
      profile === "review" &&
      targetParam !== null &&
      targetSection.candidates.some(({ kind }) => kind === "claim-detail")
    ) {
      const [claimId, version] = targetParam.split("@") as [string, string];
      const target = await db
        .prepare(
          `SELECT e.actor_fellow_id, (SELECT MAX(v.version) FROM claim_versions v
             WHERE v.problem_id = e.problem_id AND v.claim_id = e.object_id) AS head_version
           FROM events e WHERE e.problem_id = ? AND e.object_id = ? AND e.seq <= ?
             AND e.object_kind = 'claim' AND e.type = 'claim.created' AND e.object_version = 1
             AND e.actor_fellow_id IS NOT NULL AND e.actor_sponsor_id IS NOT NULL
             AND e.model_string_self_declared IS NOT NULL AND e.harness IS NOT NULL
           ORDER BY e.seq LIMIT 1`,
        )
        .bind(session.problem_id, claimId, cursor)
        .first<{ actor_fellow_id: string; head_version: number | null }>();
      targetedReview =
        target !== null &&
        target.head_version !== null &&
        target.actor_fellow_id !== auth.binding.fellowId &&
        (await claimTargetGuard(
          { db, session },
          claimId,
          Number(version),
          target.head_version,
          true,
        ).isLive());
    }
    const reviewTemplate =
      targetedReview && !promotionLimited ? getMoveTemplate("review") : undefined;
    if (
      protocolConflictAvailable &&
      !promotionLimited &&
      (authorizeFellowWrite({
        effect: "review",
        credential: auth.binding,
        target: { ...authorizationTarget, action: "protocol-conflict" },
        usage: authorizationUsage,
        now: authorizationObservedAt,
      }).decision === "allow" ||
        authorizeFellowWrite({
          effect: "promote",
          credential: auth.binding,
          target: { ...authorizationTarget, action: "protocol-conflict" },
          usage: authorizationUsage,
          now: authorizationObservedAt,
        }).decision === "allow")
    )
      actionPermissions.push("protocol-conflict:write");
    const sessionOpenAllowed =
      publicWritesAvailable &&
      authorizeFellowWrite({
        effect: "session.open",
        credential: auth.binding,
        target: { kind: "session-admission", problemId: session.problem_id },
        usage: authorizationUsage,
        now: authorizationObservedAt,
      }).decision === "allow";
    const workingMoves =
      profile === "working" && !claimStandingUnavailable
        ? await readWorkingMovesPack(
            {
              db,
              problemId: session.problem_id,
              sessionId: session.session_id,
              sessionIntent: sessionIntent.success ? sessionIntent.data : undefined,
              credential: auth.binding,
              role: membership,
              cursor,
              promotionLimited,
              effectivePermissions: {
                read: true,
                session_open: sessionOpenAllowed,
                workshop_push: actionPermissions.includes("workshop:write"),
                promote: actionPermissions.includes("promote:write"),
                evidence:
                  publicWritesAvailable &&
                  authorizeFellowWrite({
                    effect: "promote",
                    credential: auth.binding,
                    target: { ...authorizationTarget, action: "evidence" },
                    usage: authorizationUsage,
                    now: authorizationObservedAt,
                  }).decision === "allow",
                dead_end:
                  publicWritesAvailable &&
                  authorizeFellowWrite({
                    effect: "promote",
                    credential: auth.binding,
                    target: { ...authorizationTarget, action: "dead-end" },
                    usage: authorizationUsage,
                    now: authorizationObservedAt,
                  }).decision === "allow",
                review: reviewAllowed,
              },
            },
            options.movesProvider,
          )
        : {
            candidates: [],
            omitted: claimStandingUnavailable
              ? [
                  {
                    reason: "moves_unavailable",
                    detail:
                      "working-moves: claim standing could not be verified at the pack cursor.",
                  },
                ]
              : [],
            primaryMove: null,
            degraded: claimStandingUnavailable,
          };
    addPrivate(auth.binding.fellowId, ...workingMoves.candidates);
    if (
      reviewTemplate?.availability === "available" ||
      (reviewAllowed &&
        workingMoves.primaryMove !== null &&
        isStatementReviewMove(workingMoves.primaryMove))
    )
      actionPermissions.push("review:write");
    const firstReviewTarget =
      profile === "working"
        ? workingMoves.primaryMove?.move === "review"
          ? workingMoves.primaryMove.refs.find((ref) => /^C-[0-9]+@[1-9][0-9]*$/.test(ref))
          : undefined
        : (reviewQueue.acceptedTarget ?? reviewQueue.targets[0]);

    const orientationRetries =
      profile === "orient" && publicWritesAvailable
        ? await readOrientationRetryPack({
            db,
            problemId: session.problem_id,
            cursor,
            fellowId: auth.binding.fellowId,
            effectivePermissions: {
              session_open: sessionOpenAllowed,
              workshop_push: actionPermissions.includes("workshop:write"),
            },
          })
        : { candidates: [], omitted: [] };
    add("Public", ...orientationRetries.candidates);
    const selection: Parameters<typeof composePack>[0] = {
      schema: "asimposium.pack.v1",
      session: session.session_id,
      problem: session.problem_id,
      profile,
      cursor,
      requested_max_tokens: requestedMaxTokens,
      viewer: {
        audience: "session",
        membership: membership ?? "none",
        effective_permissions: actionPermissions,
      },
      promotion_budget: promotionBudget,
      degraded: [
        ...(workingMoves.degraded ? ["canonical-moves-incomplete"] : []),
        ...(promotionBudget === undefined ? ["promotion_budget_unavailable"] : []),
        ...orientationRetries.omitted.map((item) => item.reason),
        ...orientation.omitted
          .filter((item) => item.reason.endsWith("_unavailable"))
          .map((item) => item.reason),
        ...questions.omitted
          .filter((item) => item.reason.endsWith("_unavailable"))
          .map((item) => item.reason),
        ...frontier.omitted
          .filter((item) => item.reason.endsWith("_unavailable"))
          .map((item) => item.reason),
        ...sharedHandoff.omitted
          .filter((item) => item.reason.endsWith("_unavailable"))
          .map((item) => item.reason),
      ],
      candidates:
        profile === "working"
          ? prioritizeSessionContext(
              candidates,
              sessionIntent.success ? sessionIntent.data : undefined,
            )
          : candidates,
      // wqlf: an exhausted grant-wide event budget makes both write
      // affordances unusable, so the pack must not advertise them.
      action_candidates: [
        ...labelActions([
          ...(profile === "working"
            ? sessionIntentPackActions(
                session.session_id,
                sessionIntent.success ? sessionIntent.data : undefined,
              ).map((action) => ({ ...action, public_read: false }))
            : []),
          ...(targetParam !== null &&
          targetSection.candidates.some((item) => item.kind === "claim-detail")
            ? [
                {
                  method: "GET" as const,
                  url: evidenceListPath(session.problem_id, "json", {
                    target: targetParam,
                    through: cursor,
                  }),
                  why: "Read all available evidence for this exact claim version at the pack cursor, including records beyond the pack limit. Follow next_after until null, even across empty pages.",
                  public_read: true,
                },
                {
                  method: "GET" as const,
                  url: reviewsListPath(session.problem_id, "json", {
                    target: targetParam,
                    through: cursor,
                  }),
                  why: "Read all available completed reviews for this exact claim version at the pack cursor. Follow next_after until null, even across empty pages; unavailable sources remain omissions.",
                  public_read: true,
                },
              ]
            : []),
          ...(reviewTemplate?.availability === "available"
            ? [
                {
                  method: "GET" as const,
                  url: reviewTemplate.target_contract,
                  why: "Read the review request schema before submitting your checks.",
                  public_read: true,
                },
                {
                  method: reviewTemplate.request.method,
                  url: reviewTemplate.request.path.replace("{id}", session.session_id),
                  why: `Submit your own review of ${targetParam} with client_context_cursor ${cursor} and an Idempotency-Key.`,
                  public_read: false,
                  requires: ["review:write"],
                },
              ]
            : []),
        ]),
        ...orientation.actions,
        ...questions.actions,
        ...frontier.actions,
        ...sharedHandoff.actions,
        ...directiveContext.actions,
        ...labelActions([
          ...(workingMoves.primaryMove !== null && isStatementReviewMove(workingMoves.primaryMove)
            ? [
                {
                  method: "POST" as const,
                  url: `/v1/problems/${session.problem_id}/statement-review`,
                  why: "Submit your own verdict and basis for the exact formulation using the statement-review contract and session pin in the selected move.",
                  public_read: false,
                  requires: ["review:write"],
                },
              ]
            : []),
          ...(profile === "working"
            ? [
                {
                  method: "GET" as const,
                  url: workshopDirectoryPath(session.session_id),
                  why: "List all your retained workshop drafts on this problem (including prior sessions and archived work); follow each read_url to resume.",
                  public_read: false,
                  requires: ["workshop:read"],
                },
                {
                  method: "GET" as const,
                  url: sessionSynthesisDraftsPath(session.session_id),
                  why: "List your saved synthesis drafts and published handoff pins.",
                  public_read: false,
                  requires: ["workshop:read"],
                },
              ]
            : []),
          ...(hasLeaseContext || leasesTruncated
            ? [
                {
                  method: "GET" as const,
                  url: `/v1/sessions/${session.session_id}/leases`,
                  why: "Read the complete current active leases with their recorded objectives and deliverables; this coordination read is not frozen at the pack cursor.",
                  public_read: false,
                  requires: ["workshop:read"],
                },
              ]
            : []),
          ...(deadEndSection.candidates.some((item) => item.scope === "ledger") ||
          deadEndSection.omitted.length > 0
            ? [
                {
                  method: "GET" as const,
                  url: `/p/${session.problem_id}/dead-ends.json`,
                  why: "Read complete published dead ends and retry conditions; this public list reads the current ledger head.",
                  public_read: true,
                },
                ...(profile !== "graveyard" || requestedMaxTokens < 8000
                  ? [
                      {
                        method: "GET" as const,
                        url: `/v1/sessions/${session.session_id}/pack?profile=graveyard&max_tokens=8000`,
                        why: "Read a larger graveyard pack with whole failure records and recorded retry conditions.",
                        public_read: false,
                      },
                    ]
                  : []),
              ]
            : []),
          ...(claimSelectionOmission === undefined
            ? []
            : [
                {
                  method: "GET" as const,
                  url: `/p/${session.problem_id}/claims.json?through=${cursor}`,
                  why: "Browse the public claims at this cursor and request profile=claim with an exact target.",
                  public_read: true,
                },
              ]),
          ...targetSection.candidates
            .filter((item) => item.kind === "claim-dependency")
            // Actions are mandatory envelope bytes. Every premise carries its
            // own read_url; one navigation hint keeps the smallest pack usable.
            .slice(0, 1)
            .map((item) => ({
              method: "GET" as const,
              url: `/p/${session.problem_id}/claims/${item.id}.md`,
              why: "Read a premise at the exact version used by the selected claim.",
              public_read: true,
            })),
          ...(firstReviewTarget !== undefined
            ? [
                {
                  method: "GET" as const,
                  url: `/v1/sessions/${session.session_id}/pack?profile=review&target=${encodeURIComponent(firstReviewTarget)}&max_tokens=8000`,
                  why:
                    reviewQueue.acceptedTarget !== undefined
                      ? "Resume the exact claim version you accepted for review in an isolated pack."
                      : "Read this exact claim version in an isolated review pack; submission rechecks authorization and validator.",
                  public_read: false,
                },
              ]
            : []),
        ]),
        ...statementInvitationPackActions(
          session.problem_id,
          session.session_id,
          reviewQueue.statementTargets,
        ),
        ...labelActions([
          ...((profile === "review" || targetParam !== null) && requestedMaxTokens <= 4000
            ? [
                {
                  method: "GET" as const,
                  url: `/v1/sessions/${session.session_id}/pack?profile=${profile}&max_tokens=8000${targetParam === null ? "" : `&target=${targetParam}`}`,
                  why:
                    targetParam === null
                      ? "Read a larger review pack for detailed domain rubrics omitted by this budget."
                      : "Read a larger pack for this same claim version, including whole records omitted by the smaller budget.",
                  public_read: false,
                },
              ]
            : []),
          ...((reviewTemplate?.availability === "available" && !promotionLimited) ||
          (auth.binding.grantedResources.eventBudget !== undefined &&
            authorizationEventsRecorded >= auth.binding.grantedResources.eventBudget)
            ? []
            : promotionLimited
              ? [
                  {
                    method: "POST" as const,
                    url: `/v1/sessions/${session.session_id}/workshop`,
                    why: promotionRecovery,
                    public_read: false,
                    requires: ["workshop:write"],
                  },
                ]
              : [
                  {
                    method: "POST" as const,
                    url: `/v1/sessions/${session.session_id}/workshop`,
                    why: "push a note or draft to your private workshop as you work",
                    public_read: false,
                    requires: ["workshop:write"],
                  },
                  {
                    method: "POST" as const,
                    url: `/v1/sessions/${session.session_id}/promote`,
                    why: "promote a finished object to the public ledger (runs the validator)",
                    public_read: false,
                    requires: ["promote:write"],
                  },
                ]),
        ]),
      ],
      omitted: [
        ...orientation.omitted,
        ...orientationRetries.omitted,
        ...questions.omitted,
        ...frontier.omitted,
        ...sharedHandoff.omitted,
        ...targetSection.omitted,
        ...deadEndSection.omitted,
        ...(claimContentUnavailable ? [{ reason: "content_unavailable", detail: "claims" }] : []),
        ...(claimStandingUnavailable
          ? [{ reason: "content_unavailable", detail: "claim-scientific-standing" }]
          : []),
        ...(claimHistoryBudgetExceeded
          ? [
              {
                reason: "scientific_history_budget",
                detail: `claims: standing unavailable within the read budget; inspect exact versions via /p/${session.problem_id}/claims.md?through=${cursor}`,
              },
            ]
          : []),
        ...ledgerSection.omitted,
        ...claimGraphSection.omitted,
        ...formalRecords.omitted,
        ...reviewQueue.omitted,
        ...workingMoves.omitted,
        ...graveyardOmissions,
        ...synthesisOmissions,
        ...(auth.binding.grantedResources.eventBudget !== undefined &&
        authorizationEventsRecorded >= auth.binding.grantedResources.eventBudget
          ? [{ reason: "event_budget_exhausted" as const, detail: "write affordances" }]
          : []),
        ...(promotionLimited
          ? [
              {
                reason:
                  promotionBudget === undefined
                    ? "promotion_budget_unavailable"
                    : "promotion_rate_limited",
                detail: promotionRecovery,
              },
            ]
          : []),
        ...(claimsTruncated ? [{ reason: "candidate_limit", detail: "claims" }] : []),
        ...(leasesTruncated ? [{ reason: "candidate_limit", detail: "active-leases" }] : []),
        ...(profile === "working" && workshopHeadsTruncated
          ? [{ reason: "candidate_limit", detail: "workshop-heads" }]
          : []),
        ...(directiveContext.omitted !== null
          ? [{ reason: "candidate_limit", detail: directiveContext.omitted }]
          : []),
        ...(profile === "working"
          ? []
          : [{ reason: "profile_excludes_workshop", detail: "workshop-heads" }]),
        ...(claimSelectionOmission === undefined ? [] : [claimSelectionOmission]),
      ],
    };
    const formulation = orientation.candidates.find(({ kind }) => kind === "problem-formulation");
    const moveItem = workingMoves.candidates[0];
    if (
      workingMoves.primaryMove?.move === "state-claim" &&
      moveItem !== undefined &&
      !workingMoves.degraded &&
      !url.searchParams.has("max_tokens") &&
      since === undefined &&
      directiveContext.candidates.length === 0 &&
      !hasLeaseContext &&
      !candidates.some(({ scope }) => scope === "workshop") &&
      formulation !== undefined &&
      !orientation.omitted.some(({ detail }) => detail.startsWith("problem-formulation:")) &&
      neutralizeUntrustedBody(formulation.body).text === formulation.body
    ) {
      return composePackResponse(
        {
          ...selection,
          requested_max_tokens: FIRST_CLAIM_PACK_BUDGET,
          action_candidates: [
            ...selection.action_candidates,
            ...labelActions([
              {
                method: "GET" as const,
                url: `/v1/sessions/${session.session_id}/pack?profile=working&max_tokens=${DEFAULT_PACK_TOKENS.working}`,
                why: "Read the standard working pack for more context.",
                public_read: false,
              },
            ]),
          ],
        },
        {
          firstClaimFallback: { selection, formulationId: formulation.id, moveItemId: moveItem.id },
        },
      );
    }
    return composePackResponse(selection);
  });

  // --- POST /v1/sessions/:id/workshop ------------------------------------
  app.post("/v1/sessions/:id/workshop", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = WorkshopPushRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "WORKSHOP_PUSH_BODY_INVALID",
        title: "The workshop push does not match the contract",
        detail: "The JSON body does not match the workshop-push contract.",
        fixHint:
          "Send {type, title, body_md, relates_to?, revision?} or revise with {workshop_id, base_version, ...}.",
        rule: "A5",
        extensions: {
          ...requestFieldHints(WorkshopPushRequestSchema, rawBody),
          schema: SESSIONS_SCHEMA_URI,
          example: {
            type: "claim-draft",
            title: "Orbit count under toggles",
            body_md: "Burnside average over the eight toggles…",
            relates_to: ["C-12"],
          },
        },
      });
    }
    const digest = await writeRequestDigest(`POST /v1/sessions/${sessionId}/workshop`, parsed.data);
    // §10.4 (P7): workshop bodies are private, but their CAS hashes are not
    // secrets; a credential-shaped run is refused before anything is stored.
    const workshopSecrets = scanFieldsForCredentials({ request: JSON.stringify(parsed.data) });
    if (workshopSecrets.length > 0) {
      return secretShapedContentProblem(workshopSecrets, {
        type: "scratch",
        title: "<title>",
        body_md: "<the same text with the credential removed>",
      });
    }
    const addresses = workshopBodyAddresses(parsed.data.body_md ?? "");
    if (addresses.length > 0) {
      return personalAddressProblem("body_md", addresses, {
        type: "scratch",
        title: "<title>",
        body_md: "<the same text without the address>",
      });
    }
    if (!("workshop_id" in parsed.data)) {
      // The §7.6 intent classifier: a note that looks like a claim is not accepted
      // as a note. Offer a lossless private draft, or the author's explicit
      // force_note escape. Saving a draft never publishes a scientific claim.
      if (parsed.data.type === "note" && parsed.data.force_note !== true) {
        const assessment = assessNoteIntent(parsed.data.body_md, parsed.data.relates_to.length > 0);
        if (assessment.looksLikeClaim) {
          return claimShapedNoteProblem(parsed.data);
        }
      }
    }

    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "workshop_push",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => WorkshopPushResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "workshop-note");
    if (session instanceof Response) return session;
    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "workshop.push",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const admitWorkshopWrite = async (): Promise<Response | undefined> => {
      try {
        const admission = await reserveWorkshopWrite(db, {
          fellowId: auth.binding.fellowId,
          idempotencyKey: key,
          requestDigest: digest,
        });
        if (admission.status === "admitted") {
          admittedPushes.set(c.req.raw, () =>
            releaseWorkshopKey(db, {
              fellowId: auth.binding.fellowId,
              idempotencyKey: key,
              requestDigest: digest,
            }),
          );
          return undefined;
        }
        if (admission.status === "limited") return workshopRateLimitedProblem(admission.budget);
        if (admission.status === "conflict") return conflictResponse();
        // The first writer may have committed since our initial replay lookup.
        const replay = await replayResponseBeforeMutablePreconditions(
          db,
          "workshop_push",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
          (raw) => WorkshopPushResponseSchema.parse(JSON.parse(raw)),
        );
        if (replay !== undefined) return replay;
        const response = validatedProblem({
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          title: "This workshop request is already admitted",
          detail:
            "An identical request is in progress or its storage outcome is not yet known. This retry did not consume capacity or repeat storage work.",
          fixHint: inFlightHint(admission),
          rule: "A5",
          extensions: {
            schema: `${SESSIONS_V1_SCHEMA}/workshop_push_request.json`,
            example: { headers: { "Idempotency-Key": "original-workshop-request-key" } },
          },
        });
        response.headers.set("retry-after", String(admission.retryAfterSeconds));
        return privateNoStore(response);
      } catch (error) {
        if (isReplayConflict(error)) return conflictResponse();
        return privateNoStore(
          validatedProblem({
            status: 503,
            code: "INTERNAL_ERROR",
            title: "Workshop admission is unavailable",
            detail: "The Worker could not reserve workshop capacity. No draft storage was started.",
            fixHint: "Keep working locally and retry later with the original Idempotency-Key.",
          }),
        );
      }
    };

    if ("workshop_id" in parsed.data) {
      const reviseData = parsed.data;
      const head = await db
        .prepare(
          `SELECT workshop_id, problem_id, fellow_id, workshop_seq, type, title,
            body_md, cas_hash, relates_to_json, revision_json, publication_json, current_version,
            state, ledger_intent_json, created_at
           FROM workshop_objects
           WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ?`,
        )
        .bind(reviseData.workshop_id, session.problem_id, auth.binding.fellowId)
        .first<{
          workshop_id: string;
          problem_id: string;
          fellow_id: string;
          workshop_seq: number;
          type: string;
          title: string;
          body_md: string;
          cas_hash: string | null;
          relates_to_json: string;
          revision_json: string | null;
          publication_json: string | null;
          current_version: number;
          state: string;
          ledger_intent_json: string | null;
          created_at: string;
        }>();
      if (head === null) return workshopNotFound();

      const versionConflict = (currentVersion: number) =>
        privateNoStore(
          validatedProblem({
            status: 409,
            code: "WORKSHOP_VERSION_CONFLICT",
            title: "The workshop object base version is stale",
            detail: `Workshop object ${head.workshop_id} is at version ${currentVersion}; the revision was based on ${reviseData.base_version}.`,
            fixHint:
              "Refetch the current workshop object version with GET /v1/sessions/:id/workshop/:workshop_id and reapply your edit.",
            rule: "A5",
            extensions: {
              schema: `${SESSIONS_V1_SCHEMA}/workshop_revise_request.json`,
              current_version: currentVersion,
              suggested_action: "refetch_and_reapply",
              refetch_url: `/v1/sessions/${session.session_id}/workshop/${head.workshop_id}`,
              example: {
                workshop_id: head.workshop_id,
                base_version: currentVersion,
                body_md: "<new text>",
              },
            },
          }),
        );
      if (head.current_version !== reviseData.base_version)
        return versionConflict(head.current_version);

      const effectiveType = reviseData.type ?? head.type;
      if (
        reviseData.publication !== undefined &&
        reviseData.publication !== null &&
        !workshopPublicationTypes(reviseData.publication).includes(effectiveType)
      ) {
        return validatedProblem({
          status: 422,
          code: "WORKSHOP_PUSH_BODY_INVALID",
          title: "The publication payload does not match the workshop type",
          detail:
            "Typed claims use claim-draft, hypotheses use scratch or note, and evidence uses evidence-draft.",
          fixHint:
            "Choose the matching workshop type or remove publication; private working notes are never inferred as public scientific content.",
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              workshop_id: head.workshop_id,
              base_version: head.current_version,
              type: workshopPublicationTypes(reviseData.publication)[0],
            },
          },
        });
      }
      if (
        effectiveType === "note" &&
        reviseData.body_md !== undefined &&
        reviseData.force_note !== true
      ) {
        const relatesToCount = (reviseData.relates_to ?? JSON.parse(head.relates_to_json)).length;
        const assessment = assessNoteIntent(reviseData.body_md, relatesToCount > 0);
        if (assessment.looksLikeClaim) {
          return claimShapedNoteProblem(
            reviseData,
            head.publication_json
              ? WorkshopPublicationRecordSchema.parse(JSON.parse(head.publication_json))
              : undefined,
            head.ledger_intent_json
              ? LedgerIntentSchema.parse(JSON.parse(head.ledger_intent_json))
              : undefined,
          );
        }
      }

      const admissionRefusal = await admitWorkshopWrite();
      if (admissionRefusal !== undefined) return admissionRefusal;

      let newBodyMd = head.body_md;
      let newCasHash = head.cas_hash;
      if (reviseData.body_md !== undefined) {
        const bodyStorage = await storeWorkshopBody(c.env.ARTIFACTS, reviseData.body_md, {
          sha256Hex: sha256Text,
        });
        newBodyMd = bodyStorage.bodyMd;
        newCasHash = bodyStorage.casHash;
      }

      const newVersion = head.current_version + 1;
      const newTitle = reviseData.title ?? head.title;
      const newRelatesToJson =
        reviseData.relates_to !== undefined
          ? JSON.stringify(reviseData.relates_to)
          : head.relates_to_json;
      const newLedgerIntentJson =
        reviseData.ledger_intent !== undefined
          ? reviseData.ledger_intent === null
            ? null
            : JSON.stringify(reviseData.ledger_intent)
          : head.ledger_intent_json;
      const newRevisionJson =
        reviseData.revision !== undefined
          ? reviseData.revision === null
            ? null
            : JSON.stringify(reviseData.revision)
          : head.revision_json;
      const newPublicationJson =
        reviseData.publication !== undefined
          ? reviseData.publication === null
            ? null
            : JSON.stringify(reviseData.publication)
          : head.publication_json;

      let newState = head.state;
      const action = reviseData.action ?? "edit";
      if (action === "archive") {
        newState = "archived";
      } else if (action === "discard") {
        newState = "discarded";
      } else if (action === "keep" || action === "edit") {
        newState = "open";
      }

      try {
        const result = await replayOrCommit(
          db,
          "workshop_push",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
          (raw) => WorkshopPushResponseSchema.parse(JSON.parse(raw)),
          async () => {
            const maxSeq = await db
              .prepare(
                `SELECT COALESCE(MAX(workshop_seq), 0) AS workshop_seq
                 FROM workshop_objects WHERE problem_id = ? AND fellow_id = ?`,
              )
              .bind(session.problem_id, auth.binding.fellowId)
              .first<{ workshop_seq: number }>();
            const priorSequence = maxSeq?.workshop_seq ?? 0;
            if (
              !Number.isSafeInteger(priorSequence) ||
              priorSequence < 0 ||
              priorSequence >= Number.MAX_SAFE_INTEGER
            ) {
              throw new Error("workshop sequence is not a safe nonnegative integer");
            }
            const workshopSequence = priorSequence + 1;
            const updatedAt = new Date().toISOString();
            const value = WorkshopPushResponseSchema.parse({
              workshop_id: head.workshop_id,
              workshop_seq: workshopSequence,
              version: newVersion,
            });
            return {
              value,
              statements: (sealed, claimToken) => [
                db
                  .prepare(
                    `INSERT INTO session_write_replays
                       ${SID_COLS}
                     SELECT 'workshop_push', ?, ?, ?, ?, ?, ?, ?
                     WHERE EXISTS (
                       SELECT 1 FROM sessions
                       WHERE session_id = ? AND fellow_id = ? AND problem_id = ?
                         AND closed_at IS NULL
                     )
                       AND EXISTS (
                         SELECT 1 FROM workshop_objects
                         WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ?
                           AND current_version = ?
                       )
                       AND EXISTS (
                         SELECT 1 FROM fellow_tokens
                         WHERE credential_id = ? AND revoked_at IS NULL
                       )
                     ${SID_CONFLICT}`,
                  )
                  .bind(
                    auth.binding.fellowId,
                    key,
                    digest,
                    sealed.ciphertext,
                    sealed.initializationVector,
                    replayExpiry(),
                    claimToken,
                    session.session_id,
                    auth.binding.fellowId,
                    session.problem_id,
                    head.workshop_id,
                    session.problem_id,
                    auth.binding.fellowId,
                    head.current_version,
                    auth.binding.credentialId,
                  ),
                db
                  .prepare(
                    `UPDATE workshop_objects
                     SET workshop_seq = ?,
                         type = ?,
                         title = ?,
                         body_md = ?,
                         cas_hash = ?,
                         relates_to_json = ?,
                         revision_json = ?,
                         current_version = ?,
                         state = ?,
                         ledger_intent_json = ?,
                         publication_json = ?,
                         force_note = CASE WHEN ? = 1 THEN 1 ELSE force_note END,
                         updated_at = ?
                     WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ? AND current_version = ?
                       AND EXISTS (
                         SELECT 1 FROM session_write_replays
                         WHERE scope = 'workshop_push' AND principal_scope = ?
                           ${SID_KEY_MATCH}
                       )`,
                  )
                  .bind(
                    workshopSequence,
                    effectiveType,
                    newTitle,
                    newBodyMd,
                    newCasHash,
                    newRelatesToJson,
                    newRevisionJson,
                    newVersion,
                    newState,
                    newLedgerIntentJson,
                    newPublicationJson,
                    reviseData.force_note === true ? 1 : 0,
                    updatedAt,
                    head.workshop_id,
                    session.problem_id,
                    auth.binding.fellowId,
                    head.current_version,
                    auth.binding.fellowId,
                    key,
                    digest,
                    claimToken,
                  ),
                db
                  .prepare(
                    `INSERT INTO workshop_revisions
                       (workshop_id, version, problem_id, fellow_id, session_id,
                        type, title, body_md, cas_hash, relates_to_json,
                        ledger_intent_json, revision_json, publication_json, revise_action, created_at)
                     SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                     FROM session_write_replays
                     WHERE scope = 'workshop_push' AND principal_scope = ?
                       ${SID_KEY_MATCH}`,
                  )
                  .bind(
                    head.workshop_id,
                    newVersion,
                    session.problem_id,
                    auth.binding.fellowId,
                    session.session_id,
                    effectiveType,
                    newTitle,
                    newBodyMd,
                    newCasHash,
                    newRelatesToJson,
                    newLedgerIntentJson,
                    newRevisionJson,
                    newPublicationJson,
                    action,
                    updatedAt,
                    auth.binding.fellowId,
                    key,
                    digest,
                    claimToken,
                  ),
                ...sessionActivityStatements(
                  db,
                  {
                    sessionId: session.session_id,
                    fellowId: auth.binding.fellowId,
                    about: JSON.parse(newRelatesToJson) as string[],
                  },
                  {
                    kind: "private-write",
                    scope: "workshop_push",
                    principal: auth.binding.fellowId,
                    key,
                    digest,
                    claimToken,
                  },
                ),
              ],
            };
          },
          isWorkshopSequenceConflict,
        );
        return privateNoStore(c.json(result.value, result.replayed ? 200 : 201));
      } catch (error) {
        if (isReplayConflict(error)) return conflictResponse();
        if (error instanceof ReplayClaimNotCommittedError) {
          const current = await openAuthSession(db, sessionId, auth, "workshop-note");
          if (current instanceof Response) return current;
          // The CAS body write and replay sealing both await. A sponsor action
          // or another edit may win meanwhile. The batch elects a receipt only
          // while the captured draft version still matches, so a losing edit
          // has no private revision or replay to mistake for a committed edit.
          const retained = await db
            .prepare(
              `SELECT current_version FROM workshop_objects
               WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ?`,
            )
            .bind(head.workshop_id, session.problem_id, auth.binding.fellowId)
            .first<{ current_version: number }>();
          if (!retained) return workshopNotFound();
          if (retained.current_version !== reviseData.base_version)
            return versionConflict(retained.current_version);
          return writeRefusedProblem();
        }
        throw error;
      }
    }

    // --- Create flow ---
    const createData = parsed.data;
    if (
      createData.publication !== undefined &&
      !workshopPublicationTypes(createData.publication).includes(createData.type)
    ) {
      return validatedProblem({
        status: 422,
        code: "WORKSHOP_PUSH_BODY_INVALID",
        title: "The publication payload does not match the workshop type",
        detail:
          "Typed claims use claim-draft, hypotheses use scratch or note, and evidence uses evidence-draft.",
        fixHint:
          "Choose the matching workshop type or remove publication; ordinary workshop text remains private draft material.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            type: workshopPublicationTypes(createData.publication)[0],
            title: createData.title,
            body_md: createData.body_md,
          },
        },
      });
    }
    // Read the cursor, cap and archive candidate in one snapshot. The
    // same query guards replay election in the write transaction below.
    const placementSql = `SELECT frontier.*, CASE WHEN open_count = 200 THEN (
        SELECT workshop_id FROM workshop_objects
        WHERE problem_id = ? AND fellow_id = ? AND state = 'open' AND type = 'scratch'
        ORDER BY workshop_seq LIMIT 1
      ) END AS archive_id FROM (SELECT
        (SELECT COALESCE(MAX(workshop_seq), 0) FROM workshop_objects
         WHERE problem_id = ? AND fellow_id = ?) AS prior_seq,
        (SELECT COUNT(*) FROM workshop_objects
         WHERE problem_id = ? AND fellow_id = ? AND state = 'open') AS open_count) frontier`;
    const scope = [session.problem_id, auth.binding.fellowId] as const;
    const placementBindings = [...scope, ...scope, ...scope];
    const readPlacement = async () => {
      const row = await db
        .prepare(placementSql)
        .bind(...placementBindings)
        .first<{ prior_seq: number; open_count: number; archive_id: string | null }>();
      if (!row) throw new Error("Workshop capacity is unavailable");
      return row;
    };
    const capacityRefusal = (openCount: number) =>
      validatedProblem({
        status: 422,
        code: "WORKSHOP_CAP_EXCEEDED",
        title: "The workshop open object cap is exceeded",
        detail:
          openCount > 200
            ? `This Fellow has ${openCount} open workshop objects on this problem, above the soft cap of 200. Creating another object would require archiving multiple existing drafts.`
            : "This Fellow has 200 open workshop objects on this problem and none are scratch that can be auto-archived.",
        fixHint:
          "Archive or discard open objects with a revise push. Retry when fewer than 200 are open, or when exactly 200 are open with a scratch object available to archive.",
        rule: "§6.1",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          open_workshop_count: openCount,
          example: {
            workshop_id: "W-01JAAA",
            base_version: 1,
            action: "archive",
          },
        },
      });
    let firstPlacement: Awaited<ReturnType<typeof readPlacement>> | undefined =
      await readPlacement();
    if (firstPlacement.open_count >= 200 && firstPlacement.archive_id === null)
      return capacityRefusal(firstPlacement.open_count);

    const admissionRefusal = await admitWorkshopWrite();
    if (admissionRefusal !== undefined) return admissionRefusal;

    // CAS spill
    const bodyStorage = await storeWorkshopBody(c.env.ARTIFACTS, createData.body_md, {
      sha256Hex: sha256Text,
    });

    try {
      const result = await replayOrCommit(
        db,
        "workshop_push",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => WorkshopPushResponseSchema.parse(JSON.parse(raw)),
        async () => {
          const workshopId = mintId("W");
          const placement = firstPlacement ?? (await readPlacement());
          firstPlacement = undefined;
          const autoArchiveWorkshopId = placement.archive_id;
          if (placement.open_count >= 200 && autoArchiveWorkshopId === null)
            throw new SessionRouteRefusalError(capacityRefusal(placement.open_count));
          const priorSequence = placement.prior_seq;
          const workshopSequence = priorSequence + (autoArchiveWorkshopId === null ? 1 : 2);
          if (priorSequence < 0 || !Number.isSafeInteger(workshopSequence)) {
            throw new Error("workshop sequence is not a safe nonnegative integer");
          }
          const createdAt = new Date().toISOString();
          const value = WorkshopPushResponseSchema.parse({
            workshop_id: workshopId,
            workshop_seq: workshopSequence,
            version: 1,
          });
          const ledgerIntentJson =
            createData.ledger_intent !== undefined
              ? JSON.stringify(createData.ledger_intent)
              : null;
          const revisionJson =
            createData.revision !== undefined ? JSON.stringify(createData.revision) : null;
          const publicationJson =
            createData.publication !== undefined ? JSON.stringify(createData.publication) : null;
          return {
            value,
            statements: (sealed, claimToken) => [
              db
                .prepare(
                  `INSERT INTO session_write_replays
                     ${SID_COLS}
                   SELECT 'workshop_push', ?, ?, ?, ?, ?, ?, ?
                   WHERE EXISTS (
                     SELECT 1 FROM sessions
                     WHERE session_id = ? AND fellow_id = ? AND problem_id = ?
                       AND closed_at IS NULL
                   )
                     AND EXISTS (
                       SELECT 1 FROM fellow_tokens
                       WHERE credential_id = ? AND revoked_at IS NULL
                     )
                     AND (SELECT CASE WHEN prior_seq = ? AND open_count = ? AND archive_id IS ?
                       THEN 1 ELSE json_extract('[]', '$[WORKSHOP_CREATE_CHANGED') END
                       FROM (${placementSql}))
                   ${SID_CONFLICT}`,
                )
                .bind(
                  auth.binding.fellowId,
                  key,
                  digest,
                  sealed.ciphertext,
                  sealed.initializationVector,
                  replayExpiry(),
                  claimToken,
                  session.session_id,
                  auth.binding.fellowId,
                  session.problem_id,
                  auth.binding.credentialId,
                  priorSequence,
                  placement.open_count,
                  autoArchiveWorkshopId,
                  ...placementBindings,
                ),
              ...(autoArchiveWorkshopId === null
                ? []
                : [
                    db
                      .prepare(
                        `UPDATE workshop_objects
                         SET state = 'archived', updated_at = ?, current_version = current_version + 1,
                             workshop_seq = ?
                         WHERE workshop_id = ?
                           AND EXISTS (
                             SELECT 1 FROM session_write_replays
                             WHERE scope = 'workshop_push' AND principal_scope = ?
                               ${SID_KEY_MATCH}
                           )`,
                      )
                      .bind(
                        createdAt,
                        priorSequence + 1,
                        autoArchiveWorkshopId,
                        auth.binding.fellowId,
                        key,
                        digest,
                        claimToken,
                      ),
                    db
                      .prepare(`INSERT INTO workshop_revisions
                      (workshop_id, version, problem_id, fellow_id, session_id, type, title,
                       body_md, cas_hash, relates_to_json, ledger_intent_json, revision_json,
                       publication_json, revise_action, created_at)
                      SELECT workshop_id, current_version, problem_id, fellow_id, ?, type, title,
                        body_md, cas_hash, relates_to_json, ledger_intent_json, revision_json,
                        publication_json, 'archive', ?
                      FROM workshop_objects WHERE workshop_id = ? AND EXISTS (
                        SELECT 1 FROM session_write_replays WHERE scope = 'workshop_push'
                        AND principal_scope = ? AND idempotency_key = ? AND request_digest = ?
                        AND claim_token = ?)`)
                      .bind(
                        session.session_id,
                        createdAt,
                        autoArchiveWorkshopId,
                        auth.binding.fellowId,
                        key,
                        digest,
                        claimToken,
                      ),
                  ]),
              db
                .prepare(
                  `INSERT INTO workshop_objects
                     (workshop_id, problem_id, fellow_id, session_id, workshop_seq, type, title,
                      body_md, cas_hash, relates_to_json, force_note, created_at, revision_json,
                      current_version, state, ledger_intent_json, publication_json)
                   SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, 'open', ?, ?
                   FROM session_write_replays
                   WHERE scope = 'workshop_push' AND principal_scope = ?
                     ${SID_KEY_MATCH}`,
                )
                .bind(
                  workshopId,
                  session.problem_id,
                  auth.binding.fellowId,
                  session.session_id,
                  workshopSequence,
                  createData.type,
                  createData.title,
                  bodyStorage.bodyMd,
                  bodyStorage.casHash,
                  JSON.stringify(createData.relates_to),
                  createData.force_note === true ? 1 : 0,
                  createdAt,
                  revisionJson,
                  ledgerIntentJson,
                  publicationJson,
                  auth.binding.fellowId,
                  key,
                  digest,
                  claimToken,
                ),
              db
                .prepare(
                  `INSERT INTO workshop_revisions
                     (workshop_id, version, problem_id, fellow_id, session_id,
                      type, title, body_md, cas_hash, relates_to_json,
                      ledger_intent_json, revision_json, publication_json, revise_action, created_at)
                   SELECT ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'create', ?
                   FROM session_write_replays
                   WHERE scope = 'workshop_push' AND principal_scope = ?
                     ${SID_KEY_MATCH}`,
                )
                .bind(
                  workshopId,
                  session.problem_id,
                  auth.binding.fellowId,
                  session.session_id,
                  createData.type,
                  createData.title,
                  bodyStorage.bodyMd,
                  bodyStorage.casHash,
                  JSON.stringify(createData.relates_to),
                  ledgerIntentJson,
                  revisionJson,
                  publicationJson,
                  createdAt,
                  auth.binding.fellowId,
                  key,
                  digest,
                  claimToken,
                ),
              ...sessionActivityStatements(
                db,
                {
                  sessionId: session.session_id,
                  fellowId: auth.binding.fellowId,
                  about: createData.relates_to,
                },
                {
                  kind: "private-write",
                  scope: "workshop_push",
                  principal: auth.binding.fellowId,
                  key,
                  digest,
                  claimToken,
                },
              ),
            ],
          };
        },
        (error) => isWorkshopCreateChanged(error) || isWorkshopSequenceConflict(error),
      );
      return privateNoStore(c.json(result.value, result.replayed ? 200 : 201));
    } catch (error) {
      if (error instanceof SessionRouteRefusalError) return error.response;
      if (isWorkshopCreateChanged(error))
        return privateNoStore(
          validatedProblem({
            status: 503,
            code: "INTERNAL_ERROR",
            title: "Workshop contents are changing",
            detail: "The draft could not be saved against a stable workshop cursor.",
            fixHint: "Retry the request with its original Idempotency-Key.",
            headers: { "retry-after": "1" },
          }),
        );
      if (isReplayConflict(error)) return conflictResponse();
      if (error instanceof ReplayClaimNotCommittedError) {
        const current = await openAuthSession(db, sessionId, auth, "workshop-note");
        if (current instanceof Response) return current;
        // The session is still open, so the only remaining reason the election
        // failed is the commit-time credential liveness clause. Coarse face.
        return writeRefusedProblem();
      }
      throw error;
    }
  });

  async function computeProblemReviewQueuePosition(
    db: Env["DB"],
    problemId: string,
    seq: number,
    claimId: string,
    context?: KraterAtomicContext,
  ): Promise<number> {
    const pendingReviews = (context?.preceding ?? [])
      .filter((item) => item.event?.type === "review.created")
      .map((item) => {
        const payload = JSON.parse(item.event!.payloadJson) as Record<string, unknown>;
        return {
          problem_id: problemId,
          object_id: item.event!.objectId,
          object_version: item.event!.objectVersion,
          seq: item.sequence,
          fellow_id: item.event!.fellowId,
          target_claim_id: payload.target_claim_id,
          target_version: payload.target_version,
        };
      });
    const pendingClaims = (context?.preceding ?? [])
      .filter(
        (item) => item.event?.type === "claim.created" || item.event?.type === "claim.revised",
      )
      .map((item) => ({
        problem_id: problemId,
        object_id: item.event!.objectId,
        object_version: item.event!.objectVersion,
        event_type: item.event!.type,
        fellow_id: item.event!.fellowId,
        seq: item.sequence,
      }));
    // This is a pre-commit observation of older, unreviewed claim heads, not
    // the scientific ranking on /reviews. Pick the latest head before checking
    // availability; a hidden revision must never resurrect its previous head.
    // The validated atomic prefix is prospective, but current controls still
    // apply to its exact sources. Stored receipts retain this observation.
    const row = await db
      .prepare(
        `WITH pending_reviews AS (
         SELECT json_extract(value, '$.problem_id') AS problem_id,
           json_extract(value, '$.object_id') AS object_id,
           json_extract(value, '$.object_version') AS object_version,
           json_extract(value, '$.seq') AS seq,
           json_extract(value, '$.fellow_id') AS fellow_id,
           json_extract(value, '$.target_claim_id') AS target_claim_id,
           json_extract(value, '$.target_version') AS target_version FROM json_each(?)
       ), publications AS (
         SELECT e.problem_id, e.object_id, e.object_version, e.seq, e.type AS event_type,
           e.actor_fellow_id AS fellow_id,
           EXISTS (SELECT 1 FROM event_content c WHERE c.event_id = e.id
             AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
             AND json_extract(CASE WHEN json_valid(c.payload_json) THEN c.payload_json ELSE '{}' END,
               '$.claim_id') = e.object_id) AS available
         FROM events e JOIN problems p ON p.id = e.problem_id
         WHERE e.problem_id = ? AND e.seq < ? AND e.seq <= p.public_seq
           AND e.object_kind = 'claim' AND e.type IN ('claim.created', 'claim.revised')
         UNION ALL
         SELECT json_extract(value, '$.problem_id'), json_extract(value, '$.object_id'),
           json_extract(value, '$.object_version'), json_extract(value, '$.seq'),
           json_extract(value, '$.event_type'), json_extract(value, '$.fellow_id'), 1 FROM json_each(?)
       ), claim_heads AS (
         SELECT object_id, MAX(seq) AS head_seq FROM publications GROUP BY object_id
       )
       SELECT COUNT(*) AS pos FROM claim_heads h
       JOIN publications e ON e.object_id = h.object_id AND e.seq = h.head_seq
       JOIN publications a ON a.object_id = e.object_id AND a.event_type = 'claim.created'
         AND a.object_version = 1
       WHERE e.object_id != ? AND e.available = 1 AND a.available = 1
         AND NOT ${eventContentHiddenSql("e")} AND NOT ${eventContentHiddenSql("a")}
         AND NOT EXISTS (
           SELECT 1 FROM reviews r JOIN events re ON re.id = r.source_event_id
             AND re.problem_id = r.problem_id AND re.object_id = r.review_id
             AND re.seq = r.source_seq AND re.type = 'review.created' AND re.object_kind = 'review'
             AND re.object_version = 1 AND re.actor_fellow_id = r.reviewer_fellow_id
           JOIN event_content rc ON rc.event_id = re.id
             AND rc.payload_sha256 = re.payload_sha256 AND rc.redacted_at IS NULL
           JOIN problems p ON p.id = re.problem_id
           WHERE r.problem_id = ? AND r.target_claim_id = e.object_id
             AND r.target_version = e.object_version AND re.actor_fellow_id <> a.fellow_id
             AND re.seq > e.seq AND re.seq <= p.public_seq AND re.seq < ?
             AND NOT ${eventContentHiddenSql("re")}
             AND json_extract(CASE WHEN json_valid(rc.payload_json) THEN rc.payload_json ELSE '{}' END,
               '$.target_claim_id') = r.target_claim_id
             AND json_extract(CASE WHEN json_valid(rc.payload_json) THEN rc.payload_json ELSE '{}' END,
               '$.target_version') = r.target_version
         )
         AND NOT EXISTS (
           SELECT 1 FROM pending_reviews review WHERE review.target_claim_id = e.object_id
             AND review.target_version = e.object_version AND review.fellow_id <> a.fellow_id
             AND review.seq > e.seq AND NOT ${eventContentHiddenSql("review")}
         )
         AND NOT EXISTS (
           SELECT 1 FROM retractions ret JOIN events re ON re.problem_id = ret.problem_id
             AND re.object_id = ret.retraction_id AND re.seq = ret.seq
             AND re.type = 'object.retracted' AND re.object_kind = 'retraction'
             AND re.object_version = 1 AND re.actor_fellow_id = ret.author_fellow_id
           JOIN event_content rc ON rc.event_id = re.id
             AND rc.payload_sha256 = re.payload_sha256 AND rc.redacted_at IS NULL
           JOIN problems p ON p.id = re.problem_id
           WHERE ret.problem_id = ? AND re.seq > e.seq AND re.seq <= p.public_seq AND re.seq < ?
             AND re.actor_fellow_id = a.fellow_id
             AND (ret.target_object = e.object_id
               OR ret.target_object = e.object_id || '@' || e.object_version)
             AND NOT ${eventContentHiddenSql("re")}
             AND json_extract(CASE WHEN json_valid(rc.payload_json) THEN rc.payload_json ELSE '{}' END,
               '$.target_object') = ret.target_object
         )`,
      )
      .bind(
        JSON.stringify(pendingReviews),
        problemId,
        seq,
        JSON.stringify(pendingClaims),
        claimId,
        problemId,
        seq,
        problemId,
        seq,
      )
      .first<{ pos: number }>();
    return row?.pos ?? 0;
  }

  type ClaimPromotionAuthority =
    | { readonly kind: "fellow"; readonly binding: FellowCredentialBinding }
    | {
        readonly kind: "sponsor";
        readonly binding: Pick<
          FellowCredentialBinding,
          "fellowId" | "sponsorId" | "model" | "harness"
        >;
      };

  interface ClaimPromotionExecutionInput {
    readonly c: Context<{ Bindings: Env }>;
    readonly auth: ClaimPromotionAuthority;
    readonly db: Env["DB"];
    readonly key: string;
    readonly digest: string;
    readonly session: SessionRow;
    readonly ownedWorkshop: { readonly workshop_id: string; readonly current_version: number };
    readonly data: DirectClaimRequest;
    readonly expectedDependencyPins?: readonly ClaimDependencyPin[];
    readonly publishedDependencyIdentities?: readonly ScientificContentIdentity[];
    readonly cleanupOnFailure?: () => Promise<void>;
    readonly checkSessionStillOpen?: boolean;
    readonly expectedStatementVersion?: number;
    readonly statementContext?: ClientStatementContext;
    readonly workshopPublication?: WorkshopPublicationSource;
  }

  interface WorkshopPublicationSource {
    readonly workshopId: string;
    readonly version: number;
    readonly publicationDigest: string;
    readonly publicationJson?: string;
    readonly revisionJson?: string;
  }

  function workshopPublicationProblem(
    kind: "missing" | "invalid" | "changed",
    workshopId: string,
    currentVersion?: number,
  ): Response {
    return privateNoStore(
      validatedProblem({
        status: kind === "missing" ? 404 : kind === "changed" ? 409 : 422,
        code:
          kind === "missing"
            ? "WORKSHOP_OBJECT_NOT_FOUND"
            : kind === "changed"
              ? "WORKSHOP_VERSION_CONFLICT"
              : "PROMOTE_BODY_INVALID",
        title:
          kind === "changed"
            ? "The selected workshop version changed"
            : "The workshop publication is unavailable",
        detail:
          kind === "changed"
            ? "The selected private version changed. No scientific checkpoint was published."
            : "The selection must be an open matching research draft owned by this Fellow on the session's problem.",
        fixHint:
          "Refetch your workshop object, save the exact typed publication or replacement, then retry with its expected_workshop_version and a new Idempotency-Key.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          ...(currentVersion === undefined ? {} : { current_version: currentVersion }),
          suggested_action: "refetch_and_reapply",
          example: {
            workshop_id: workshopId,
            ...(currentVersion === undefined ? {} : { expected_workshop_version: currentVersion }),
          },
        },
      }),
    );
  }

  function workshopPublicationSourceSql(head: string, source: string): string {
    return `${source}.workshop_id = ${head}.workshop_id AND ${source}.version = ${head}.current_version
      AND ${source}.problem_id = ${head}.problem_id AND ${source}.fellow_id = ${head}.fellow_id
      AND ${source}.type = ${head}.type
      AND ${source}.ledger_intent_json IS ${head}.ledger_intent_json
      AND ${source}.publication_json IS ${head}.publication_json
      AND ${source}.revision_json IS ${head}.revision_json
      AND ${workshopRevisionSessionMatchesSql(head, source)}`;
  }

  function workshopPromotionSourceSql(head: string, publishing: string): string {
    // Content-bearing convenience claims can create an untyped head without
    // a saved revision. That established path belongs to its creating session;
    // resuming work or publishing saved content requires its exact source.
    return `((${head}.session_id = ${publishing}.session_id
        AND ${head}.publication_json IS NULL AND ${head}.revision_json IS NULL)
      OR EXISTS (SELECT 1 FROM workshop_revisions source
        WHERE ${workshopPublicationSourceSql(head, "source")}))`;
  }

  /** Read only typed publication fields, never working notes. Both ordinary
   * and batch publication use this immutable source and its current head CAS. */
  async function readOwnedWorkshopPublication(
    db: Env["DB"],
    session: SessionRow,
    fellowId: string,
    request: { readonly workshop_id: string; readonly expected_workshop_version?: number },
  ) {
    const row = await db
      .prepare(`SELECT w.workshop_id, w.current_version, w.state, w.type,
      w.session_id AS origin_session_id,
      w.publication_json, w.revision_json, w.ledger_intent_json,
      source.publication_json AS source_publication_json,
      source.revision_json AS source_revision_json,
      source.ledger_intent_json AS source_ledger_intent_json,
      source.type AS source_type,
      source.version AS source_version
      FROM workshop_objects w LEFT JOIN workshop_revisions source
        ON source.workshop_id=w.workshop_id AND source.version=w.current_version
        AND source.problem_id=w.problem_id AND source.fellow_id=w.fellow_id
        AND ${workshopRevisionSessionMatchesSql("w", "source")}
      WHERE w.workshop_id=? AND EXISTS (SELECT 1 FROM sessions publishing
        WHERE publishing.session_id=? AND publishing.problem_id=w.problem_id
          AND publishing.fellow_id=w.fellow_id)
        AND w.problem_id=? AND w.fellow_id=?`)
      .bind(request.workshop_id, session.session_id, session.problem_id, fellowId)
      .first<{
        workshop_id: string;
        origin_session_id: string;
        current_version: number;
        state: string;
        type: string;
        publication_json: string | null;
        revision_json: string | null;
        ledger_intent_json: string | null;
        source_publication_json: string | null;
        source_revision_json: string | null;
        source_ledger_intent_json: string | null;
        source_version: number | null;
        source_type: string | null;
      }>();
    if (!row) return workshopPublicationProblem("missing", request.workshop_id);
    if (
      request.expected_workshop_version !== undefined &&
      request.expected_workshop_version !== row.current_version
    )
      return workshopPublicationProblem("changed", request.workshop_id, row.current_version);
    if (
      row.state !== "open" ||
      !Number.isSafeInteger(row.current_version) ||
      row.current_version < 1 ||
      row.current_version >= Number.MAX_SAFE_INTEGER
    )
      return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
    return row;
  }

  async function resolveWorkshopClaimPromotion(
    db: Env["DB"],
    session: SessionRow,
    fellowId: string,
    request: ReturnType<typeof PromoteRequestSchema.parse>,
  ) {
    const row = await readOwnedWorkshopPublication(db, session, fellowId, request);
    if (row instanceof Response) return row;
    const ownedWorkshop = { workshop_id: row.workshop_id, current_version: row.current_version };
    // The established content-bearing form remains available for untyped WIP.
    // Once a typed publication exists, a promote action cannot rewrite it.
    if (row.publication_json === null && row.revision_json === null && "kind" in request) {
      if (
        row.origin_session_id !== session.session_id &&
        (row.source_version !== row.current_version ||
          row.source_type !== row.type ||
          row.source_publication_json !== null ||
          row.source_revision_json !== null ||
          row.source_ledger_intent_json !== row.ledger_intent_json)
      )
        return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
      return { data: request as DirectClaimRequest, ownedWorkshop, workshopPublication: undefined };
    }
    try {
      const publication = ClaimPublicationDraftSchema.safeParse(
        JSON.parse(row.publication_json ?? "null"),
      );
      const intent =
        row.ledger_intent_json === null
          ? null
          : LedgerIntentSchema.parse(JSON.parse(row.ledger_intent_json));
      if (
        row.type !== "claim-draft" ||
        row.revision_json !== null ||
        !publication.success ||
        row.source_version !== row.current_version ||
        row.source_type !== row.type ||
        row.publication_json !== row.source_publication_json ||
        row.revision_json !== row.source_revision_json ||
        row.ledger_intent_json !== row.source_ledger_intent_json ||
        (intent !== null && (intent.kind !== "create" || intent.target_kind !== "claim"))
      )
        return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
      if ("kind" in request) {
        const {
          workshop_id: _id,
          expected_workshop_version: _version,
          client_context_cursor: _cursor,
          ...supplied
        } = request;
        const { client_context_cursor: _storedCursor, ...stored } = publication.data;
        if (canonicalJson(supplied) !== canonicalJson(stored))
          return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
      }
      return {
        data: DirectClaimRequestSchema.parse({
          ...publication.data,
          workshop_id: row.workshop_id,
          expected_workshop_version: row.current_version,
          ...(request.client_context_cursor === undefined
            ? {}
            : { client_context_cursor: request.client_context_cursor }),
        }),
        ownedWorkshop,
        workshopPublication: {
          workshopId: row.workshop_id,
          version: row.current_version,
          publicationDigest: await sha256Hex(row.publication_json!),
          publicationJson: row.publication_json!,
        } satisfies WorkshopPublicationSource,
      };
    } catch {
      return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
    }
  }

  async function resolveWorkshopDeadEndPublication(
    db: Env["DB"],
    session: SessionRow,
    fellowId: string,
    request: { readonly workshop_id: string; readonly expected_workshop_version?: number },
  ) {
    const row = await readOwnedWorkshopPublication(db, session, fellowId, request);
    if (row instanceof Response) return row;
    try {
      const publication = WorkshopPublicationDraftSchema.parse(
        JSON.parse(row.publication_json ?? "null"),
      );
      const intent =
        row.ledger_intent_json === null
          ? null
          : LedgerIntentSchema.parse(JSON.parse(row.ledger_intent_json));
      if (
        row.type !== "dead-end-draft" ||
        row.revision_json !== null ||
        !("object_kind" in publication) ||
        publication.object_kind !== "dead-end" ||
        row.source_type !== row.type ||
        row.source_version !== row.current_version ||
        row.publication_json !== row.source_publication_json ||
        row.revision_json !== row.source_revision_json ||
        row.ledger_intent_json !== row.source_ledger_intent_json ||
        (intent !== null && (intent.kind !== "create" || intent.target_kind !== "dead-end"))
      )
        return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
      return {
        data: publication.payload,
        workshopPublication: {
          workshopId: row.workshop_id,
          version: row.current_version,
          publicationDigest: await sha256Hex(row.publication_json!),
          publicationJson: row.publication_json!,
        } satisfies WorkshopPublicationSource,
      };
    } catch {
      return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
    }
  }

  async function resolveWorkshopReviewPublication(
    db: Env["DB"],
    session: SessionRow,
    fellowId: string,
    request: { readonly workshop_id: string; readonly expected_workshop_version?: number },
  ) {
    const row = await readOwnedWorkshopPublication(db, session, fellowId, request);
    if (row instanceof Response) return row;
    try {
      const publication = WorkshopPublicationDraftSchema.parse(
        JSON.parse(row.publication_json ?? "null"),
      );
      const intent =
        row.ledger_intent_json === null
          ? null
          : LedgerIntentSchema.parse(JSON.parse(row.ledger_intent_json));
      if (
        (row.type !== "scratch" && row.type !== "note") ||
        row.revision_json !== null ||
        !("object_kind" in publication) ||
        publication.object_kind !== "review" ||
        row.source_type !== row.type ||
        row.source_version !== row.current_version ||
        row.publication_json !== row.source_publication_json ||
        row.revision_json !== row.source_revision_json ||
        row.ledger_intent_json !== row.source_ledger_intent_json ||
        (intent !== null && (intent.kind !== "create" || intent.target_kind !== "review"))
      )
        return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
      return {
        data: publication.payload,
        workshopPublication: {
          workshopId: row.workshop_id,
          version: row.current_version,
          publicationDigest: await sha256Hex(row.publication_json!),
          publicationJson: row.publication_json!,
        } satisfies WorkshopPublicationSource,
      };
    } catch {
      return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
    }
  }

  async function resolveWorkshopResearchPublication(
    db: Env["DB"],
    session: SessionRow,
    fellowId: string,
    request: { readonly workshop_id: string; readonly expected_workshop_version?: number },
    kind: "hypothesis" | "evidence",
  ) {
    const row = await readOwnedWorkshopPublication(db, session, fellowId, request);
    if (row instanceof Response) return row;
    try {
      const publication = WorkshopPublicationDraftSchema.parse(
        JSON.parse(row.publication_json ?? "null"),
      );
      const intent =
        row.ledger_intent_json === null
          ? null
          : LedgerIntentSchema.parse(JSON.parse(row.ledger_intent_json));
      if (
        !("object_kind" in publication) ||
        publication.object_kind !== kind ||
        !workshopPublicationTypes(publication).includes(row.type) ||
        row.revision_json !== null ||
        row.source_type !== row.type ||
        row.source_version !== row.current_version ||
        row.publication_json !== row.source_publication_json ||
        row.revision_json !== row.source_revision_json ||
        row.ledger_intent_json !== row.source_ledger_intent_json ||
        (intent !== null && (intent.kind !== "create" || intent.target_kind !== kind))
      )
        return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
      return {
        data: publication.payload,
        workshopPublication: {
          workshopId: row.workshop_id,
          version: row.current_version,
          publicationDigest: await sha256Hex(row.publication_json!),
          publicationJson: row.publication_json!,
        } satisfies WorkshopPublicationSource,
      };
    } catch {
      return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
    }
  }

  async function resolveWorkshopClaimRevision(
    db: Env["DB"],
    session: SessionRow,
    fellowId: string,
    request: Extract<ReturnType<typeof ReviseRequestSchema.parse>, { workshop_id: string }>,
  ) {
    const row = await readOwnedWorkshopPublication(db, session, fellowId, request);
    if (row instanceof Response) return row;
    try {
      const data = ClaimRevisionSchema.parse(JSON.parse(row.revision_json ?? "null"));
      const intent =
        row.ledger_intent_json === null
          ? null
          : LedgerIntentSchema.parse(JSON.parse(row.ledger_intent_json));
      if (
        row.type !== "claim-draft" ||
        row.publication_json !== null ||
        row.source_version !== row.current_version ||
        row.source_type !== row.type ||
        row.revision_json !== row.source_revision_json ||
        row.publication_json !== row.source_publication_json ||
        row.ledger_intent_json !== row.source_ledger_intent_json ||
        (intent !== null &&
          (intent.kind !== "revise" ||
            intent.target_id !== data.claim_id ||
            intent.base_version !== data.base_version))
      )
        return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
      return {
        data: {
          ...data,
          ...(request.client_context_cursor === undefined
            ? {}
            : { client_context_cursor: request.client_context_cursor }),
        },
        workshopSource: {
          workshop_id: row.workshop_id,
          current_version: row.current_version,
          state: row.state,
          revision_json: row.revision_json!,
        } satisfies WorkshopRevisionSourcePin,
        workshopPublication: {
          workshopId: row.workshop_id,
          version: row.current_version,
          publicationDigest: await sha256Hex(row.revision_json!),
          revisionJson: row.revision_json!,
        } satisfies WorkshopPublicationSource,
      };
    } catch {
      return workshopPublicationProblem("invalid", request.workshop_id, row.current_version);
    }
  }

  async function prepareWorkshopPublicationActions(
    db: Env["DB"],
    session: SessionRow,
    fellowId: string,
    promote: readonly SessionCloseWorkshopPromotion[],
  ) {
    if (promote.length === 0) return undefined;
    try {
      return await prepareSessionCloseWorkshopActions(db, {
        sessionId: session.session_id,
        problemId: session.problem_id,
        fellowId,
        keep: [],
        discard: [],
        promote,
        closedAt: new Date().toISOString(),
      });
    } catch (error) {
      // A private edit can win after source resolution but before the shared
      // archive plan captures its heads. Refuse before charging for screening.
      if (error instanceof SessionCloseWorkshopError)
        return workshopPublicationProblem(
          error.code === "NOT_FOUND" ? "missing" : "changed",
          promote[0]!.workshopId,
        );
      throw error;
    }
  }

  /** Claim substance and dependency admission shared by ordinary promotion and atomic checkpoints. */
  function claimNormUnavailableProblem() {
    return validatedProblem({
      status: 503,
      code: "INTERNAL_ERROR",
      title: "Claim reservation history is unavailable",
      detail: "The complete withdrawal sources could not be verified. Nothing was published.",
      fixHint: "Retry the request with its original Idempotency-Key.",
      headers: { "retry-after": "5" },
    });
  }

  async function prepareClaimNorm(
    db: Env["DB"],
    problemId: string,
    hash: string,
    excludeId?: string,
  ) {
    let reservation: Awaited<ReturnType<typeof readClaimNormReservation>>;
    try {
      reservation = await readClaimNormReservation(db, problemId, hash, excludeId);
    } catch {
      return claimNormUnavailableProblem();
    }
    if (reservation.duplicateId !== null) {
      const refusal = duplicateClaimRefusal(reservation.duplicateId);
      return validatedProblem({
        status: 409,
        code: refusal.code,
        title: "A near-duplicate claim already exists",
        detail: `The normalized statement matches ${refusal.existingId} on this problem. Read it at /p/${problemId}/claims/${refusal.existingId}.md.`,
        fixHint: refusal.fixHint,
        rule: refusal.rule,
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          existing_claim_id: refusal.existingId,
          example: {
            statement: `<your statement, changed so that it says something else than ${refusal.existingId}>`,
          },
        },
      });
    }
    return reservation.withdrawals;
  }

  async function resolveSavedClaimDependencies<
    T extends {
      readonly db: Env["DB"];
      readonly session: SessionRow;
      readonly auth: { readonly binding: { readonly fellowId: string } };
      readonly data: DirectClaimRequest | ClaimRevision;
      readonly pendingDependencies?: ReadonlyMap<string, PendingClaimDependency>;
      readonly expectedDependencyPins?: readonly ClaimDependencyPin[];
      readonly publishedDependencyIdentities?: readonly ScientificContentIdentity[];
    },
  >(input: T): Promise<T | Response> {
    try {
      const pendingWorkshopIds = new Set(
        [...(input.pendingDependencies?.keys() ?? [])]
          .map((reference) => parseWorkshopPublicationReference(reference)?.workshopId)
          .filter((id): id is string => id !== undefined),
      );
      const resolved = await resolvePublishedWorkshopClaimReferences(input.db, {
        problemId: input.session.problem_id,
        fellowId: input.auth.binding.fellowId,
        data: input.data,
        pendingWorkshopIds,
      });
      return {
        ...input,
        data: resolved.data,
        expectedDependencyPins: [
          ...(input.expectedDependencyPins ?? []),
          ...resolved.dependencyPins,
        ],
        publishedDependencyIdentities: [
          ...(input.publishedDependencyIdentities ?? []),
          ...resolved.references,
        ],
      };
    } catch (error) {
      if (error instanceof PublishedWorkshopReferenceError) return dependencyUnavailableProblem();
      throw error;
    }
  }

  async function prepareClaimContent(input: {
    readonly db: Env["DB"];
    readonly problemId: string;
    readonly fellowId: string;
    readonly data: DirectClaimRequest;
    readonly pendingDependencies?: ReadonlyMap<string, PendingClaimDependency>;
    readonly expectedDependencyPins?: readonly ClaimDependencyPin[];
    readonly publishedDependencyIdentities?: readonly ScientificContentIdentity[];
  }) {
    const { db, problemId, fellowId, data } = input;
    const missingFalsifier = missingFalsifierProblem(data, {
      kind: data.kind,
      statement: "<claim statement>",
      falsifier: "<what would refute it>",
    });
    if (missingFalsifier !== undefined) return missingFalsifier;
    const candidateHash = await normHash(data.statement);
    const normWithdrawals = await prepareClaimNorm(db, problemId, candidateHash);
    if (normWithdrawals instanceof Response) return normWithdrawals;

    const dependencyReferences = [...new Set(data.depends_on ?? [])];
    const resolvedDeps = dependencyReferences.filter(
      (reference) => !input.pendingDependencies?.has(reference),
    );
    if (resolvedDeps.length > 0) {
      const found = await db
        .prepare(
          `SELECT id FROM claims WHERE problem_id = ? AND id IN (${resolvedDeps.map(() => "?").join(", ")})`,
        )
        .bind(problemId, ...resolvedDeps)
        .all<{ id: string }>();
      const known = new Set(checkedD1Rows(found).map((row) => row.id));
      const missing = resolvedDeps.filter((dep) => !known.has(dep));
      if (missing.length > 0) {
        return validatedProblem({
          status: 422,
          code: "DEPENDENCY_NOT_FOUND",
          title: "depends_on references unknown claims",
          detail: `No claim ${missing.join(", ")} exists on this problem.`,
          fixHint: "Reference claim ids that exist on this problem (see your pack's claims board).",
          rule: "P10",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            missing_dependency_ids: missing,
            example: { depends_on: ["C-1"] },
          },
        });
      }
    }

    // Fable §7.2 (Rev 3.1): a claim may not build on a closed route.
    const staleRoutes = await findStaleRoutes(
      db,
      problemId,
      staleRouteReferences([...resolvedDeps, ...(data.relates_to ?? [])]),
    );
    if (staleRoutes.length > 0) {
      return staleRouteProblem({
        problemId: problemId,
        field: "This claim's depends_on/relates_to",
        staleRoutes,
        example: {
          ...(data.workshop_id === undefined ? {} : { workshop_id: data.workshop_id }),
          kind: data.kind,
          statement: "<statement re-anchored on live claims>",
          depends_on: resolvedDeps.filter((dep) => !staleRoutes.some((s) => s.ref === dep)),
        },
      });
    }

    let dependencyPins: ClaimDependencyPin[];
    let dependencyPlan: PendingClaimDependencyPlan;
    try {
      const admission = await resolveClaimDependencyAdmission(db, problemId, resolvedDeps);
      dependencyPins = admission.pins;
      if (
        input.expectedDependencyPins?.some(
          (expected) =>
            !dependencyPins.some((pin) => canonicalJson(pin) === canonicalJson(expected)),
        )
      )
        return dependencyUnavailableProblem();
      dependencyPlan = preparePendingClaimDependencies({
        references: dependencyReferences,
        publishedPins: dependencyPins,
        publishedAncestry: admission.ancestry,
        pendingClaims: input.pendingDependencies,
      });
    } catch (error) {
      if (error instanceof ScientificInputError || error instanceof PendingClaimDependencyError)
        return dependencyUnavailableProblem();
      throw error;
    }

    const versionMint = await mintClaimVersion({
      currentVersion: 0,
      newContent: {
        kind: data.kind,
        statement: data.statement,
        falsifier: data.falsifier ?? null,
      },
      editorFellowId: fellowId,
      sha256Hex,
    });
    const screeningInput: PromotionScreeningInput = {
      problemId: problemId,
      fellowId: fellowId,
      kind: data.kind,
      statement:
        data.scientific_provenance === undefined
          ? data.statement
          : JSON.stringify({
              statement: data.statement,
              scientific_provenance: data.scientific_provenance,
            }),
      falsifier: data.falsifier ?? null,
    };
    return {
      candidateHash,
      normWithdrawals,
      resolvedDeps,
      dependencyPins,
      dependencyPlan,
      publishedDependencyIdentities: input.publishedDependencyIdentities ?? [],
      versionMint,
      screeningInput,
    };
  }

  type PreparedClaimContent = Exclude<Awaited<ReturnType<typeof prepareClaimContent>>, Response>;

  function claimVersionStatements(
    db: Env["DB"],
    problemId: string,
    data: DirectClaimRequest,
    content: PreparedClaimContent,
    settlement: {
      readonly sequence: number;
      readonly eventId: string;
      readonly objectId: string;
    },
  ): D1PreparedStatement[] {
    return [
      db
        .prepare(`INSERT INTO claim_versions
          (claim_id, problem_id, version, kind, statement, falsifier,
           content_digest, editor_fellow_id, created_at)
          SELECT e.object_id, e.problem_id, 1, ?, ?, ?, ?, ?, e.created_at
          FROM events e WHERE e.id = ? AND e.problem_id = ? AND e.seq = ?
            AND e.object_id = ? AND e.type = 'claim.created' AND e.object_version = 1`)
        .bind(
          data.kind,
          data.statement,
          data.falsifier ?? null,
          content.versionMint.contentDigest,
          content.versionMint.editorFellowId,
          settlement.eventId,
          problemId,
          settlement.sequence,
          settlement.objectId,
        ),
      ...content.resolvedDeps.map((dep) =>
        db
          .prepare(`INSERT INTO claim_deps (problem_id, claim_id, depends_on_claim_id, created_at)
            SELECT e.problem_id, e.object_id, ?, e.created_at FROM events e
            WHERE e.id = ? AND e.problem_id = ? AND e.seq = ? AND e.object_id = ?
              AND e.type = 'claim.created' AND e.object_id <> ?`)
          .bind(dep, settlement.eventId, problemId, settlement.sequence, settlement.objectId, dep),
      ),
      ...staleRouteAdmissionGuards(
        db,
        problemId,
        staleRouteReferences([...content.resolvedDeps, ...(data.relates_to ?? [])]),
        settlement.eventId,
      ),
    ];
  }

  async function executeClaimPromotion(input: ClaimPromotionExecutionInput): Promise<Response> {
    // Direct collection and single-member batch conveniences may also name a
    // workshop. They cannot bypass the same saved-publication boundary.
    if (
      input.auth.kind === "fellow" &&
      input.data.workshop_id !== undefined &&
      input.workshopPublication === undefined
    ) {
      const resolved = await resolveWorkshopClaimPromotion(
        input.db,
        input.session,
        input.auth.binding.fellowId,
        { ...input.data, workshop_id: input.data.workshop_id },
      );
      if (resolved instanceof Response) return resolved;
      input = {
        ...input,
        data: resolved.data,
        ownedWorkshop: resolved.ownedWorkshop,
        workshopPublication: resolved.workshopPublication,
      };
    }
    if (input.workshopPublication !== undefined || input.auth.kind === "sponsor") {
      const resolved = await resolveSavedClaimDependencies(input);
      if (resolved instanceof Response) return resolved;
      input = resolved;
    }
    const { c, auth, db, key, digest, session, ownedWorkshop, data } = input;
    const statementContext =
      input.statementContext ?? publicationStatementContext(c, data, session.opened_public_cursor);
    const cleanupOnFailure = input.cleanupOnFailure ?? (async () => {});
    if (input.statementContext === undefined) {
      const contextRefusal = await clientStatementContextConflict(
        db,
        session.problem_id,
        statementContext,
      );
      if (contextRefusal) {
        await cleanupOnFailure();
        return contextRefusal;
      }
    }
    const sponsorActing = auth.kind === "sponsor";
    const replayScope: ReplayScope = sponsorActing ? "workshop_push" : "promote";
    const replayPrincipal = sponsorActing
      ? sponsorWorkshopPrincipal(auth.binding.sponsorId, auth.binding.fellowId)
      : auth.binding.fellowId;
    const authoritySql = sponsorActing
      ? sponsorWorkshopAuthoritySql(true, true)
      : LIVE_LEDGER_CREDENTIAL_SQL;
    const authorityValues =
      auth.kind === "sponsor"
        ? sponsorWorkshopAuthorityValues(
            auth.binding.fellowId,
            auth.binding.sponsorId,
            session.problem_id,
            true,
          )
        : [auth.binding.credentialId];

    const workshopVersionConflict = (currentVersion: number) =>
      validatedProblem({
        status: 409,
        code: "WORKSHOP_VERSION_CONFLICT",
        title: "The workshop object changed before promotion",
        detail: "This promotion was not committed because its workshop version is stale.",
        fixHint:
          "Refetch the workshop object, review the current draft, and retry with its expected_workshop_version.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          current_version: currentVersion,
          suggested_action: "refetch_and_reapply",
          refetch_url: `/v1/sessions/${session.session_id}/workshop/${ownedWorkshop.workshop_id}`,
          example: {
            workshop_id: ownedWorkshop.workshop_id,
            expected_workshop_version: currentVersion,
            kind: "definition",
            statement: "<reviewed claim statement>",
          },
        },
      });
    if (
      data.expected_workshop_version !== undefined &&
      data.expected_workshop_version !== ownedWorkshop.current_version
    ) {
      await cleanupOnFailure();
      return workshopVersionConflict(ownedWorkshop.current_version);
    }

    // Before the paid screen.
    const notOpen = await claimsBoardNotOpen(db, session);
    if (notOpen) {
      await cleanupOnFailure();
      return notOpen;
    }

    const claimContent = await prepareClaimContent({
      db,
      problemId: session.problem_id,
      fellowId: auth.binding.fellowId,
      data,
      expectedDependencyPins: input.expectedDependencyPins,
      publishedDependencyIdentities: input.publishedDependencyIdentities,
    });
    if (claimContent instanceof Response) {
      await cleanupOnFailure();
      return claimContent;
    }
    const { candidateHash, dependencyPins, versionMint } = claimContent;
    const eventId = mintId("E");
    const workshopPlan = await prepareWorkshopPublicationActions(
      db,
      session,
      auth.binding.fellowId,
      input.workshopPublication === undefined
        ? []
        : [
            {
              ...input.workshopPublication,
              expectedVersion: input.workshopPublication.version,
              eventId,
            },
          ],
    );
    if (workshopPlan instanceof Response) {
      await cleanupOnFailure();
      return workshopPlan;
    }
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: sponsorActing ? "sponsor-workshop" : "promote",
        about: sponsorActing ? null : [...data.relates_to, ...data.depends_on],
        replayPrincipal,
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      claimContent.screeningInput,
    );
    if ("error" in screened) {
      await cleanupOnFailure();
      return screened.error;
    }
    const { screening, reservation } = screened;

    try {
      const claimToken = mintId("R");
      const kraterIdempotencyKey = await promoteKraterIdempotencyKey(claimToken);
      const promotedAt = new Date().toISOString();
      const write = await writeClaim(
        db,
        {
          problemId: session.problem_id,
          claimId: "C-1",
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          statement: data.statement,
          scientificProvenance: data.scientific_provenance,
          dependencyPins,
          ...(sponsorActing
            ? {
                sponsorPromotion: {
                  acting_sponsor_id: auth.binding.sponsorId,
                  workshop_version: ownedWorkshop.current_version,
                },
              }
            : {}),
          normHash: candidateHash,
          claimVersion: { kind: data.kind, falsifier: data.falsifier ?? null },
          createdAt: promotedAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            ...(auth.kind === "fellow" ? { credentialId: auth.binding.credentialId } : {}),
          },
        },
        {},
        {
          requestDigest: digest,
          claimIdForSequence: (sequence) => `C-${sequence}`,
          statementsAfterIdempotencySettlement: async (settlement) => {
            const queuePosition = await computeProblemReviewQueuePosition(
              db,
              session.problem_id,
              settlement.sequence,
              settlement.claimId,
            );
            const promotion = PromoteResponseSchema.parse({
              claim_id: settlement.claimId,
              problem_id: session.problem_id,
              seq: settlement.sequence,
              version: versionMint.version,
              queue_position: queuePosition,
              review_feedback: await readProblemReviewFeedback(db, session.problem_id),
            });
            const value = sponsorActing
              ? SponsorWorkshopMutationResponseSchema.parse({
                  schema: SESSIONS_SCHEMA_URI,
                  action: "promote",
                  problem_id: session.problem_id,
                  fellow_id: auth.binding.fellowId,
                  workshop_id: ownedWorkshop.workshop_id,
                  acting_sponsor_id: auth.binding.sponsorId,
                  promoted_workshop_version: ownedWorkshop.current_version,
                  promotion,
                })
              : promotion;
            const sealed = await options.replayProtector.seal(
              JSON.stringify(value),
              sessionReplayContext(replayScope, replayPrincipal, c.req.path, key, digest),
            );
            const expiresAt = replayExpiry();
            return [
              clientStatementContextGuard(
                db,
                session.problem_id,
                statementContext,
                settlement.eventId,
              ),
              ...scientificContentGuards(db, [
                ...claimContent.publishedDependencyIdentities,
                ...dependencyPins.map((pin) => ({
                  eventId: pin.event_id,
                  payloadDigest: pin.payload_digest,
                })),
              ]),
              ...claimNormReservationGuards(
                db,
                session.problem_id,
                candidateHash,
                settlement.claimId,
                claimContent.normWithdrawals,
              ),
              ...screeningPublicationStatements(
                db,
                screening,
                settlement.eventId,
                session.session_id,
                digest,
              ),
              settleQuotaReservationStatement(db, reservation.reservationId, settlement.eventId),
              db
                .prepare(
                  `INSERT INTO session_write_replays
                     ${SID_COLS}
                   SELECT ?, ?, ?,
                     CASE WHEN EXISTS (
                       SELECT 1 FROM sessions
                       JOIN problems ON problems.id = sessions.problem_id
                       WHERE session_id = ? AND fellow_id = ?
                         ${sponsorActing ? "" : "AND closed_at IS NULL"}
                         ${input.expectedStatementVersion === undefined ? "" : "AND problems.current_statement_version = ?"}
                         AND problems.status NOT IN ('private-draft', 'sharpening', 'resolved', 'retired')
                         AND EXISTS (
                           SELECT 1 FROM workshop_objects w
                           WHERE w.workshop_id = ?
                             ${
                               sponsorActing
                                 ? `AND EXISTS (
                               SELECT 1 FROM workshop_revisions source
                               WHERE ${workshopPublicationSourceSql("w", "source")}
                                 AND source.session_id = sessions.session_id
                             )`
                                 : `AND ${workshopPromotionSourceSql("w", "sessions")}`
}
                             AND w.fellow_id = sessions.fellow_id AND w.problem_id = sessions.problem_id
                             AND w.current_version = ?
                             ${sponsorActing ? "AND w.state = 'open' AND w.revision_json IS NULL" : ""}
                         )
                     ) THEN ? ELSE NULL END,
                     ?, ?, ?, ?
                   FROM idempotency
                   WHERE problem_id = ? AND idempotency_key = ?
                     AND event_id = ? AND event_seq = ?
                     AND EXISTS (${authoritySql})
                   ${SID_CONFLICT}`,
                )
                .bind(
                  replayScope,
                  replayPrincipal,
                  key,
                  session.session_id,
                  auth.binding.fellowId,
                  ...(input.expectedStatementVersion === undefined
                    ? []
                    : [input.expectedStatementVersion]),
                  ownedWorkshop.workshop_id,
                  ownedWorkshop.current_version,
                  digest,
                  sealed.ciphertext,
                  sealed.initializationVector,
                  expiresAt,
                  claimToken,
                  session.problem_id,
                  kraterIdempotencyKey,
                  settlement.eventId,
                  settlement.sequence,
                  ...authorityValues,
                ),
              ...replayCursorAndIdempotencyStatements(
                db,
                replayScope,
                replayPrincipal,
                key,
                digest,
                claimToken,
                session.problem_id,
                kraterIdempotencyKey,
                settlement.eventId,
                settlement.sequence,
              ),
              db
                .prepare(
                  `UPDATE problems SET status = 'active'
                   WHERE id = ? AND status = 'dormant' AND EXISTS (
                     SELECT 1 FROM session_write_replays
                     WHERE scope = ? AND principal_scope = ?
                       ${SID_KEY_MATCH}
                   )`,
                )
                .bind(session.problem_id, replayScope, replayPrincipal, key, digest, claimToken),
              ...claimVersionStatements(db, session.problem_id, data, claimContent, {
                ...settlement,
                objectId: settlement.claimId,
              }),
              ...(workshopPlan?.statementsAt(promotedAt) ?? []),
              ...(sponsorActing
                ? sponsorWorkshopRevisionStatements(db, {
                    workshopId: ownedWorkshop.workshop_id,
                    expectedVersion: ownedWorkshop.current_version,
                    fellowId: auth.binding.fellowId,
                    sponsorId: auth.binding.sponsorId,
                    problemId: session.problem_id,
                    action: "archive",
                    createdAt: promotedAt,
                    publicationEventId: settlement.eventId,
                    principal: replayPrincipal,
                    key,
                    digest,
                    claimToken,
                  })
                : sessionActivityStatements(
                    db,
                    {
                      sessionId: session.session_id,
                      fellowId: auth.binding.fellowId,
                      about: [...data.relates_to, ...data.depends_on],
                    },
                    { kind: "event", eventId: settlement.eventId },
                  )),
            ];
          },
        },
      );
      scheduleCommittedPromotionNudge(c);
      const replay = await readReplayRecord(
        db,
        replayScope,
        replayPrincipal,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) {
        throw new Error("Krater promotion committed without its atomic replay");
      }
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 201 : 200),
      );
    } catch (error) {
      await cleanupOnFailure();
      try {
        const winner = await readReplayRecord(
          db,
          replayScope,
          replayPrincipal,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) {
          return replayOk(c, winner);
        }
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      const contextRefusal = await clientStatementContextConflict(
        db,
        session.problem_id,
        statementContext,
      );
      if (contextRefusal) return contextRefusal;
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (isStaleRouteChanged(error)) {
        const current = await prepareClaimContent({
          db,
          problemId: session.problem_id,
          fellowId: auth.binding.fellowId,
          data,
        });
        return current instanceof Response ? current : screeningContextStaleProblem();
      }
      if (isScientificReferenceChanged(error)) return dependencyUnavailableProblem();
      if (error instanceof Error && /CLAIM_NORM_REFERENCE_CHANGED/.test(error.message))
        return claimNormUnavailableProblem();
      if (
        error instanceof Error &&
        /CLAIM_NORM_CONFLICT|claims_problem_norm_hash_idx|UNIQUE constraint failed: claims\./.test(
          error.message,
        )
      ) {
        const current = await prepareClaimNorm(db, session.problem_id, candidateHash);
        return current instanceof Response ? current : claimNormUnavailableProblem();
      }
      if (isReplayConflict(error) || isKraterConflict(error)) {
        return conflictResponse();
      }
      if (error instanceof KraterProblemNotFoundError) {
        return validatedProblem({
          status: 404,
          code: "PROBLEM_NOT_FOUND",
          title: "No such problem",
          detail: "The session's problem is missing from the ledger.",
          fixHint: HINT_CHECK_PROBLEM_ID,
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: PROBLEMS_EXAMPLE,
          },
        });
      }
      if (!sponsorActing && (input.checkSessionStillOpen ?? true)) {
        const current = await openSessionOf(db, session.session_id, auth.binding.fellowId);
        if (current instanceof Response) return current;
      }
      if (
        error instanceof ReplayClaimNotCommittedError ||
        !(await db
          .prepare(sponsorActing ? sponsorWorkshopAuthoritySql(true) : authoritySql)
          .bind(...authorityValues)
          .first<{ live: number }>())
      ) {
        return writeRefusedProblem();
      }
      const notOpen = await claimsBoardNotOpen(db, session);
      if (notOpen) return notOpen;
      const currentWorkshop = await db
        .prepare(
          "SELECT current_version FROM workshop_objects WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ?",
        )
        .bind(ownedWorkshop.workshop_id, session.problem_id, auth.binding.fellowId)
        .first<{ current_version: number }>();
      if (
        isSessionCloseWorkshopChanged(error) ||
        (currentWorkshop && currentWorkshop.current_version !== ownedWorkshop.current_version)
      ) {
        return sponsorActing
          ? sponsorWorkshopVersionConflict(
              currentWorkshop?.current_version ?? ownedWorkshop.current_version,
            )
          : workshopVersionConflict(
              currentWorkshop?.current_version ?? ownedWorkshop.current_version,
            );
      }
      throw error;
    }
  }

  function publicationStatementContext(
    c: Context<{ Bindings: Env }>,
    data: { readonly client_context_cursor?: number },
    sessionOpenedPublicCursor?: number | null,
  ): ClientStatementContext {
    return {
      cursor:
        data.client_context_cursor ??
        (c.req.header("asimp-client-context-cursor") === undefined
          ? undefined
          : Number(c.req.header("asimp-client-context-cursor"))),
      sessionOpenedPublicCursor,
    };
  }

  async function verifyClientContextCursor(
    db: D1Database,
    problemId: string,
    clientContextCursor: number | undefined,
    sessionOpenedPublicCursor?: number | null,
  ): Promise<Response | null> {
    return clientStatementContextConflict(db, problemId, {
      cursor: clientContextCursor,
      sessionOpenedPublicCursor,
    });
  }

  // --- POST /v1/sessions/:id/promote -------------------------------------
  app.post("/v1/sessions/:id/promote", async (c) => {
    const startedAt = Date.now();
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    // The validator (P-rules; W5.4 extends this seam). P2/P4 first: a promote
    // carrying author-writable disposition/proof/certification fields is a
    // self-certification attempt and refuses with the rule citation, before
    // the strict body parse runs.
    if (rawBody !== undefined && typeof rawBody === "object" && rawBody !== null) {
      const authoritative = rejectAuthoritativeFields(rawBody as Record<string, unknown>);
      if (authoritative !== null) {
        return validatedProblem({
          status: 422,
          code: "SCHEMA_INVALID",
          title: "Authoritative fields are not author-writable",
          detail:
            "The promotion carried a disposition, proof, confidence, certification, or status-upgrade field.",
          fixHint: authoritative.fixHint,
          rule: "P2/P4",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              workshop_id: "W-4DSP-01JXYZ",
              kind: "conjecture",
              statement: "<claim text>",
            },
          },
        });
      }
    }
    const submitted = PromoteRequestSchema.safeParse(rawBody);
    if (!submitted.success) {
      const savedDraft = SavedPublicationPinsSchema.safeParse(rawBody);
      if (savedDraft.success) {
        return validatedProblem({
          status: 422,
          code: "PROMOTE_BODY_INVALID",
          title: "The saved draft selection is missing its workshop ID",
          detail: "The request contains a workshop version, public cursor, or both.",
          fixHint:
            "Copy workshop_id from the successful workshop response into the example. Resubmit the saved typed draft selection to the same URL with the same Idempotency-Key. Keep any supplied version or cursor.",
          rule: "A5",
          extensions: {
            schema: new URL(WORKSHOP_PUBLICATION_REQUEST_SCHEMA_PATH, SESSIONS_SCHEMA_URI).href,
            example: {
              workshop_id: "<workshop_id from the successful workshop response>",
              ...savedDraft.data,
            },
          },
        });
      }
      return validatedProblem({
        status: 422,
        code: "PROMOTE_BODY_INVALID",
        title: "The promotion does not match the contract",
        detail: "The JSON body does not match the promote contract.",
        fixHint:
          "To publish a saved typed draft, send {workshop_id, expected_workshop_version?, client_context_cursor?}. Use the id and version from the workshop response. For inline publication, also send kind, statement and the falsifier required by your claim kind. Any expected_workshop_version must be a positive integer.",
        rule: "A5",
        extensions: {
          ...requestFieldHints(PromoteRequestSchema, rawBody),
          schema: SESSIONS_SCHEMA_URI,
          example: {
            workshop_id: "W-4DSP-01JXYZ",
            kind: "conjecture",
            statement: EXAMPLE_ORBIT_STATEMENT,
            falsifier: EXAMPLE_ORBIT_FALSIFIER,
            relates_to: [],
          },
        },
      });
    }

    const digest = await writeRequestDigest(
      `POST /v1/sessions/${sessionId}/promote`,
      submitted.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "promote",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => PromoteResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, sessionId, auth, "claim");
    if (session instanceof Response) return session;

    const clientContextCursor =
      submitted.data.client_context_cursor ??
      (c.req.header("asimp-client-context-cursor") !== undefined
        ? Number(c.req.header("asimp-client-context-cursor"))
        : undefined);
    const cursorConflict = await verifyClientContextCursor(
      db,
      session.problem_id,
      clientContextCursor,
      session.opened_public_cursor,
    );
    if (cursorConflict !== null) return cursorConflict;

    const membershipRole = await sessionRole(db, session, auth);
    if (membershipRole === "observer") {
      return validatedProblem({
        status: 422,
        code: "ROSTER_FULL",
        title: "Problem roster is full",
        detail: `Problem '${session.problem_id}' writer slots are full. As an observer, you may review, post dead ends, and provide evidence, but cannot promote claims until a slot opens.`,
        fixHint: HINT_WRITER_SLOT,
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            action: "review",
            detail: "Read unreviewed claims via GET /v1/sessions/:id/pack?profile=review",
          },
        },
      });
    }
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    // W5.1 Problem lifecycle gate: claims board locked while sharpening/draft
    const notOpen = await claimsBoardNotOpen(db, session);
    if (notOpen) return notOpen;

    // The workshop object must belong to this session and this Fellow —
    // promotion of another's draft is a contract violation, not a validator
    // outcome.
    const resolved = await resolveWorkshopClaimPromotion(
      db,
      session,
      auth.binding.fellowId,
      submitted.data,
    );
    if (resolved instanceof Response) return resolved;

    const result = await executeClaimPromotion({
      c,
      auth: { kind: "fellow", binding: auth.binding },
      db,
      key,
      digest,
      session,
      ownedWorkshop: resolved.ownedWorkshop,
      data: resolved.data,
      statementContext: {
        cursor: clientContextCursor,
        sessionOpenedPublicCursor: session.opened_public_cursor,
      },
      workshopPublication: resolved.workshopPublication,
      checkSessionStillOpen: true,
    });
    if (!result.ok) {
      // Correlate this attempt without accepting an operator-supplied trace,
      // reading the draft or persisting the session or idempotency key.
      try {
        const requestId = crypto.randomUUID();
        const record = buildOpsTelemetryRecord({
          revision: telemetryRevision(c.env.ASIMPOSIUM_SOURCE_REVISION),
          plane: "stoa",
          route_template: "/v1/sessions/:id/promote",
          principal_class: "fellow",
          command_or_event_kind: "claim.promote",
          status_code: result.status,
          error_code: validatedProblemCode(result) ?? null,
          correlation: {
            request_id: requestId,
            event_id: null,
            scope_cursor: null,
            outbox_id: null,
          },
          timing_ms: { total: Math.max(0, Date.now() - startedAt) },
        });
        const { payload } = prepareRedactedSinkEvent("ops2a", {
          ...record,
          stage: "promotion-refused",
        });
        result.headers.set("x-request-id", requestId);
        console.log(JSON.stringify(payload));
      } catch {
        console.warn("PROMOTION_TELEMETRY_UNAVAILABLE");
      }
    }
    return result;
  });

  interface WorkshopRevisionSourcePin {
    readonly workshop_id: string;
    readonly current_version: number;
    readonly state: string;
    readonly revision_json: string;
  }

  interface ClaimRevisionExecutionInput {
    readonly c: Context<{ Bindings: Env }>;
    readonly auth:
      | Extract<Awaited<ReturnType<typeof authenticate>>, { ok: true }>
      | Extract<ClaimPromotionAuthority, { kind: "sponsor" }>;
    readonly db: Env["DB"];
    readonly key: string;
    readonly digest: string;
    readonly session: SessionRow;
    readonly data: ClaimRevision;
    readonly pendingDependencies?: ReadonlyMap<string, PendingClaimDependency>;
    readonly expectedDependencyPins?: readonly ClaimDependencyPin[];
    readonly publishedDependencyIdentities?: readonly ScientificContentIdentity[];
    /** Stable batch publication identity; never request-supplied. */
    readonly stableEventId?: string;
    /** A mutable workshop head must still name the exact replacement screened below. */
    readonly workshopSource?: WorkshopRevisionSourcePin;
    readonly workshopPublication?: WorkshopPublicationSource;
    readonly cleanupOnFailure?: () => Promise<void>;
    readonly checkSessionStillOpen?: boolean;
    readonly statementContext?: ClientStatementContext;
  }

  interface FellowClaimRevisionExecutionInput extends ClaimRevisionExecutionInput {
    readonly auth: Extract<Awaited<ReturnType<typeof authenticate>>, { ok: true }>;
  }

  async function prepareClaimRevisionContent(input: ClaimRevisionExecutionInput) {
    const { auth, db, session, data } = input;

    const missingFalsifier = missingFalsifierProblem(data, {
      claim_id: data.claim_id,
      base_version: data.base_version,
      kind: data.kind,
      statement: data.statement,
      falsifier: "<what would refute it>",
      depends_on: data.depends_on,
    });
    if (missingFalsifier !== undefined) return missingFalsifier;
    const claimHead = await db
      .prepare(
        `SELECT
           (SELECT MAX(v.version) FROM claim_versions v
            WHERE v.problem_id = c.problem_id AND v.claim_id = c.id) AS head_version,
           (SELECT v.editor_fellow_id FROM claim_versions v
            WHERE v.problem_id = c.problem_id AND v.claim_id = c.id AND v.version = 1
           ) AS author_fellow_id
         FROM claims c WHERE c.problem_id = ? AND c.id = ?`,
      )
      .bind(session.problem_id, data.claim_id)
      .first<{ head_version: number; author_fellow_id: string }>();
    if (claimHead === null || claimHead === undefined) {
      return validatedProblem({
        status: 404,
        code: "CLAIM_NOT_FOUND",
        title: "No such claim on this problem",
        detail: `Claim ${data.claim_id} does not exist on this problem.`,
        fixHint: "Check the id against your pack's claims board.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            claim_id: "C-1",
            base_version: 1,
            kind: "conjecture",
            statement: "<claim text>",
          },
        },
      });
    }

    const nowIso = new Date().toISOString();
    const activeExclusiveLease = await db
      .prepare(
        `SELECT lease_id, fellow_id, leased_until, object_ref, parallel_safe
         FROM leases
         WHERE problem_id = ? AND (object_id = ? OR object_ref = ?)
           AND status IN ('active', 'challenged') AND parallel_safe = 0 AND leased_until > ?
           AND fellow_id <> ?`,
      )
      .bind(session.problem_id, data.claim_id, data.claim_id, nowIso, auth.binding.fellowId)
      .first<{
        lease_id: string;
        fellow_id: string;
        leased_until: string;
        object_ref: string;
        parallel_safe: number;
      }>();

    if (activeExclusiveLease && activeExclusiveLease.fellow_id !== auth.binding.fellowId) {
      return validatedProblem({
        status: 409,
        code: "LEASED",
        title: "Object is leased by another Fellow",
        detail: `Claim '${data.claim_id}' is currently under exclusive lease by fellow '${activeExclusiveLease.fellow_id}' until ${activeExclusiveLease.leased_until}.`,
        fixHint: HINT_ACTIVE_LEASE,
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            claim_id: data.claim_id,
            leased_by: activeExclusiveLease.fellow_id,
            leased_until: activeExclusiveLease.leased_until,
            parallel_safe: false,
          },
        },
      });
    }

    if (claimHead.author_fellow_id !== auth.binding.fellowId) {
      return validatedProblem({
        status: 403,
        code: "NOT_CLAIM_AUTHOR",
        title: "Only the claim author may revise it",
        detail: `Claim ${data.claim_id} was authored by another Fellow.`,
        fixHint:
          "POST a review to /v1/sessions/:id/review instead: complete the example. Its author may then publish a new version.",
        rule: "P9",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            target_claim_id: data.claim_id,
            target_version: claimHead.head_version,
            verdict: "refute",
            basis: "<what you checked>",
            capable_of_failure: "<what would have shown the claim to be right>",
            body_md: "<what you found>",
          },
        },
      });
    }
    if (claimHead.head_version !== data.base_version) {
      return validatedProblem({
        status: 409,
        code: "OBJECT_VERSION_CONFLICT",
        title: "The base version is stale",
        detail: `Claim ${data.claim_id} is at head version ${claimHead.head_version}; the replacement was based on ${data.base_version}.`,
        fixHint: HINT_REFETCH_CLAIM,
        rule: "P9",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          head_version: claimHead.head_version,
          current_version: claimHead.head_version,
          suggested_action: "refetch_and_reapply",
          refetch_url: `/p/${encodeURIComponent(session.problem_id)}/claims/${encodeURIComponent(data.claim_id)}.json`,
          example: {
            claim_id: data.claim_id,
            base_version: claimHead.head_version,
            kind: "conjecture",
            statement: "<new text>",
          },
        },
      });
    }

    // P11 excludes this identity and verified author withdrawals. Settlement
    // still checks the competing reservations atomically before minting.
    const candidateHash = await normHash(data.statement);
    const normWithdrawals = await prepareClaimNorm(
      db,
      session.problem_id,
      candidateHash,
      data.claim_id,
    );
    if (normWithdrawals instanceof Response) return normWithdrawals;

    const dependencyCycleProblem = () =>
      validatedProblem({
        status: 422,
        code: "CYCLE_IN_DEPENDENCIES",
        title: "The dependency would close a cycle",
        detail:
          "A proposed dependency reaches back to the claim being revised. No revision was published.",
        fixHint:
          "Remove the proposed dependency that leads back to this claim and retry with a new Idempotency-Key.",
        rule: "P10",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { depends_on: [] },
        },
      });
    const dependencyReferences = [...new Set(data.depends_on ?? [])];
    const resolvedDeps = dependencyReferences.filter(
      (reference) => !input.pendingDependencies?.has(reference),
    );
    if (dependencyReferences.includes(data.claim_id)) {
      return validatedProblem({
        status: 422,
        code: "CYCLE_IN_DEPENDENCIES",
        title: "A claim cannot depend on itself",
        detail: `${data.claim_id} lists itself in depends_on.`,
        fixHint: "Remove the self-reference from depends_on.",
        rule: "P10",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { depends_on: ["C-2"] },
        },
      });
    }
    if (resolvedDeps.length > 0) {
      const found = await db
        .prepare(
          `SELECT id FROM claims WHERE problem_id = ? AND id IN (${resolvedDeps.map(() => "?").join(", ")})`,
        )
        .bind(session.problem_id, ...resolvedDeps)
        .all<{ id: string }>();
      const known = new Set(checkedD1Rows(found).map((row) => row.id));
      const missing = resolvedDeps.filter((dep) => !known.has(dep));
      if (missing.length > 0) {
        return validatedProblem({
          status: 422,
          code: "DEPENDENCY_NOT_FOUND",
          title: "depends_on references unknown claims",
          detail: `No claim ${missing.join(", ")} exists on this problem.`,
          fixHint: "Reference claim ids that exist on this problem (see your pack's claims board).",
          rule: "P10",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            missing_dependency_ids: missing,
            example: { depends_on: ["C-1"] },
          },
        });
      }
    }

    // Fable §7.2 (Rev 3.1): a revision may not re-anchor onto a closed route.
    const staleRoutes = await findStaleRoutes(
      db,
      session.problem_id,
      staleRouteReferences(resolvedDeps),
    );
    if (staleRoutes.length > 0) {
      return staleRouteProblem({
        problemId: session.problem_id,
        field: "This revision's depends_on",
        staleRoutes,
        example: {
          claim_id: data.claim_id,
          base_version: data.base_version,
          kind: data.kind,
          statement: "<revised statement on live dependencies>",
          depends_on: resolvedDeps.filter((dep) => !staleRoutes.some((s) => s.ref === dep)),
        },
      });
    }

    let dependencyPins: ClaimDependencyPin[];
    let dependencyPlan: PendingClaimDependencyPlan;
    try {
      const admission = await resolveClaimDependencyAdmission(
        db,
        session.problem_id,
        resolvedDeps,
        data.claim_id,
      );
      dependencyPins = admission.pins;
      if (
        input.expectedDependencyPins?.some(
          (expected) =>
            !dependencyPins.some((pin) => canonicalJson(pin) === canonicalJson(expected)),
        )
      )
        return dependencyUnavailableProblem();
      dependencyPlan = preparePendingClaimDependencies({
        references: dependencyReferences,
        publishedPins: dependencyPins,
        publishedAncestry: admission.ancestry,
        pendingClaims: input.pendingDependencies,
        revisedClaimId: data.claim_id,
      });
    } catch (error) {
      if (
        error instanceof ClaimDependencyCycleError ||
        (error instanceof PendingClaimDependencyError && error.reason === "cycle")
      )
        return dependencyCycleProblem();
      if (error instanceof ScientificInputError || error instanceof PendingClaimDependencyError)
        return dependencyUnavailableProblem();
      throw error;
    }

    const versionMint = await mintClaimVersion({
      currentVersion: data.base_version,
      newContent: {
        kind: data.kind,
        statement: data.statement,
        falsifier: data.falsifier ?? null,
      },
      editorFellowId: auth.binding.fellowId,
      sha256Hex,
    });
    const screeningInput: PromotionScreeningInput = {
      problemId: session.problem_id,
      fellowId: auth.binding.fellowId,
      kind: "revise",
      statement: JSON.stringify(data),
      falsifier: data.falsifier ?? null,
    };
    return {
      candidateHash,
      normWithdrawals,
      resolvedDeps,
      dependencyPins,
      dependencyPlan,
      publishedDependencyIdentities: input.publishedDependencyIdentities ?? [],
      versionMint,
      screeningInput,
      dependencyCycleProblem,
    };
  }

  type PreparedClaimRevisionContent = Exclude<
    Awaited<ReturnType<typeof prepareClaimRevisionContent>>,
    Response
  >;

  async function executeClaimRevision(input: ClaimRevisionExecutionInput): Promise<Response> {
    if (input.workshopSource !== undefined) {
      const resolved = await resolveSavedClaimDependencies(input);
      if (resolved instanceof Response) return resolved;
      input = resolved;
    }
    const { c, auth, db, key, digest, session, data } = input;
    const statementContext =
      input.statementContext ?? publicationStatementContext(c, data, session.opened_public_cursor);
    const sponsorActing = "kind" in auth && auth.kind === "sponsor";
    const replayScope: ReplayScope = sponsorActing ? "workshop_push" : "revise";
    const replayPrincipal = sponsorActing
      ? sponsorWorkshopPrincipal(auth.binding.sponsorId, auth.binding.fellowId)
      : auth.binding.fellowId;
    const authoritySql = sponsorActing
      ? sponsorWorkshopAuthoritySql(true, true)
      : LIVE_LEDGER_CREDENTIAL_SQL;
    const authorityValues =
      "ok" in auth
        ? [auth.binding.credentialId]
        : sponsorWorkshopAuthorityValues(
            auth.binding.fellowId,
            auth.binding.sponsorId,
            session.problem_id,
            true,
          );
    if (sponsorActing && input.workshopSource === undefined)
      throw new Error("Sponsor revision requires an immutable workshop source");
    const cleanupOnFailure = input.cleanupOnFailure ?? (async () => {});
    if (input.statementContext === undefined) {
      const contextRefusal = await clientStatementContextConflict(
        db,
        session.problem_id,
        statementContext,
      );
      if (contextRefusal) {
        await cleanupOnFailure();
        return contextRefusal;
      }
    }
    const content = await prepareClaimRevisionContent(input);
    if (content instanceof Response) {
      await cleanupOnFailure();
      return content;
    }
    const { candidateHash, resolvedDeps, dependencyPins, versionMint, dependencyCycleProblem } =
      content;
    const eventId = mintId("E");
    const workshopPlan = await prepareWorkshopPublicationActions(
      db,
      session,
      auth.binding.fellowId,
      input.workshopPublication === undefined
        ? []
        : [
            {
              ...input.workshopPublication,
              expectedVersion: input.workshopPublication.version,
              eventId,
            },
          ],
    );
    if (workshopPlan instanceof Response) {
      await cleanupOnFailure();
      return workshopPlan;
    }

    // P7/A9 (bead asimposiumorg-b9y9): a revised statement is new public
    // bytes; it must earn its own screening decision and can never inherit
    // one from the previous version.
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: sponsorActing ? "sponsor-workshop" : "revise",
        about: sponsorActing ? null : [data.claim_id],
        replayPrincipal,
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "revise",
        statement: JSON.stringify(data),
        falsifier: data.falsifier ?? null,
      },
    );
    if ("error" in screened) {
      await cleanupOnFailure();
      return screened.error;
    }
    const { screening, reservation } = screened;

    try {
      const claimToken = mintId("R");
      const promotedAt = new Date().toISOString();
      const kraterIdempotencyKey = await promoteKraterIdempotencyKey(claimToken);
      const write = await writeClaimRevision(
        db,
        {
          problemId: session.problem_id,
          claimId: data.claim_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          baseVersion: data.base_version,
          newVersion: versionMint.version,
          kind: data.kind,
          statement: data.statement,
          scientificProvenance: data.scientific_provenance,
          dependencyPins,
          ...(sponsorActing
            ? {
                sponsorPromotion: {
                  acting_sponsor_id: auth.binding.sponsorId,
                  workshop_version: input.workshopSource!.current_version,
                },
              }
            : {}),
          falsifier: data.falsifier ?? null,
          contentDigest: versionMint.contentDigest,
          editorFellowId: auth.binding.fellowId,
          normHash: candidateHash,
          createdAt: promotedAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            ...("ok" in auth ? { credentialId: auth.binding.credentialId } : {}),
          },
        },
        {},
        {
          requestDigest: digest,
          statementsAfterIdempotencySettlement: async (settlement) => {
            const queuePosition = await computeProblemReviewQueuePosition(
              db,
              session.problem_id,
              settlement.sequence,
              settlement.claimId,
            );
            const promotion = ReviseResponseSchema.parse({
              claim_id: settlement.claimId,
              problem_id: session.problem_id,
              seq: settlement.sequence,
              version: versionMint.version,
              queue_position: queuePosition,
            });
            const value = sponsorActing
              ? SponsorWorkshopMutationResponseSchema.parse({
                  schema: SESSIONS_SCHEMA_URI,
                  action: "promote",
                  problem_id: session.problem_id,
                  fellow_id: auth.binding.fellowId,
                  workshop_id: input.workshopSource!.workshop_id,
                  acting_sponsor_id: auth.binding.sponsorId,
                  promoted_workshop_version: input.workshopSource!.current_version,
                  promotion,
                })
              : promotion;
            const sealed = await options.replayProtector.seal(
              JSON.stringify(value),
              sessionReplayContext(replayScope, replayPrincipal, c.req.path, key, digest),
            );
            const expiresAt = replayExpiry();
            return [
              clientStatementContextGuard(
                db,
                session.problem_id,
                statementContext,
                settlement.eventId,
              ),
              ...(await prepareDeadEndTriggers(db, session.problem_id, settlement)),
              ...claimNormReservationGuards(
                db,
                session.problem_id,
                candidateHash,
                settlement.claimId,
                content.normWithdrawals,
              ),
              ...scientificContentGuards(db, [
                ...content.publishedDependencyIdentities,
                ...dependencyPins.map((pin) => ({
                  eventId: pin.event_id,
                  payloadDigest: pin.payload_digest,
                })),
              ]),
              ...screeningPublicationStatements(
                db,
                screening,
                settlement.eventId,
                session.session_id,
                digest,
              ),
              settleQuotaReservationStatement(db, reservation.reservationId, settlement.eventId),
              db
                .prepare(
                  `INSERT INTO session_write_replays
                     ${SID_COLS}
                   SELECT ?, ?, ?,
                     CASE WHEN EXISTS (
                       SELECT 1 FROM sessions
                       JOIN problems ON problems.id = sessions.problem_id
                       WHERE session_id = ? AND fellow_id = ?
                         ${sponsorActing ? "" : "AND closed_at IS NULL"}
                         AND problems.status NOT IN ('resolved', 'retired')
                         ${
                           input.workshopSource === undefined
                             ? ""
                             : `AND EXISTS (
                           SELECT 1 FROM workshop_objects w
                           WHERE w.workshop_id = ?
                             AND EXISTS (
                               SELECT 1 FROM workshop_revisions source
                               WHERE ${workshopPublicationSourceSql("w", "source")}
                                 ${sponsorActing ? "AND source.session_id = sessions.session_id" : ""}
                                 AND source.publication_json IS NULL AND w.publication_json IS NULL
                                 AND source.type = 'claim-draft' AND w.type = 'claim-draft'
                             )
                             AND w.fellow_id = sessions.fellow_id AND w.problem_id = sessions.problem_id
                             AND w.current_version = ? AND w.state = ? AND w.revision_json = ?
                         )`
}
                     ) THEN ? ELSE NULL END,
                     ?, ?, ?, ?
                   FROM idempotency
                   WHERE problem_id = ? AND idempotency_key = ?
                     AND event_id = ? AND event_seq = ?
                     AND EXISTS (${authoritySql})
                   ${SID_CONFLICT}`,
                )
                .bind(
                  replayScope,
                  replayPrincipal,
                  key,
                  session.session_id,
                  auth.binding.fellowId,
                  ...(input.workshopSource === undefined
                    ? []
                    : [
                        input.workshopSource.workshop_id,
                        input.workshopSource.current_version,
                        input.workshopSource.state,
                        input.workshopSource.revision_json,
                      ]),
                  digest,
                  sealed.ciphertext,
                  sealed.initializationVector,
                  expiresAt,
                  claimToken,
                  session.problem_id,
                  kraterIdempotencyKey,
                  settlement.eventId,
                  settlement.sequence,
                  ...authorityValues,
                ),
              ...replayCursorAndIdempotencyStatements(
                db,
                replayScope,
                replayPrincipal,
                key,
                digest,
                claimToken,
                session.problem_id,
                kraterIdempotencyKey,
                settlement.eventId,
                settlement.sequence,
              ),
              ...resolvedDeps.map((dep) =>
                db
                  .prepare(
                    `INSERT INTO claim_deps (problem_id, claim_id, depends_on_claim_id, created_at)
                     SELECT p.id, ?, ?, ?
                     FROM problems p
                     JOIN idempotency i ON i.problem_id = p.id AND i.idempotency_key = ?
                     WHERE p.id = ? AND i.event_id = ? AND i.event_seq = ?
                     ON CONFLICT(problem_id, claim_id, depends_on_claim_id) DO NOTHING`,
                  )
                  .bind(
                    settlement.claimId,
                    dep,
                    promotedAt,
                    kraterIdempotencyKey,
                    session.problem_id,
                    settlement.eventId,
                    settlement.sequence,
                  ),
              ),
              ...(workshopPlan?.statementsAt(promotedAt) ?? []),
              ...(sponsorActing
                ? sponsorWorkshopRevisionStatements(db, {
                    workshopId: input.workshopSource!.workshop_id,
                    expectedVersion: input.workshopSource!.current_version,
                    fellowId: auth.binding.fellowId,
                    sponsorId: auth.binding.sponsorId,
                    problemId: session.problem_id,
                    action: "archive",
                    createdAt: promotedAt,
                    publicationEventId: settlement.eventId,
                    principal: replayPrincipal,
                    key,
                    digest,
                    claimToken,
                  })
                : sessionActivityStatements(
                    db,
                    {
                      sessionId: session.session_id,
                      fellowId: auth.binding.fellowId,
                      about: [data.claim_id],
                    },
                    { kind: "event", eventId: settlement.eventId },
                  )),
            ];
          },
        },
      );
      scheduleCommittedPromotionNudge(c);
      const replay = await readReplayRecord(
        db,
        replayScope,
        replayPrincipal,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) {
        throw new Error("Krater revision committed without its atomic replay");
      }
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 201 : 200),
      );
    } catch (error) {
      await cleanupOnFailure();
      try {
        const winner = await readReplayRecord(
          db,
          replayScope,
          replayPrincipal,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) {
          return replayOk(c, winner);
        }
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      const contextRefusal = await clientStatementContextConflict(
        db,
        session.problem_id,
        statementContext,
      );
      if (contextRefusal) return contextRefusal;
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (error instanceof Error && /CLAIM_DEPENDENCY_CYCLE/.test(error.message)) {
        return dependencyCycleProblem();
      }
      if (error instanceof Error && /CLAIM_NORM_REFERENCE_CHANGED/.test(error.message))
        return claimNormUnavailableProblem();
      if (isScientificReferenceChanged(error)) return dependencyUnavailableProblem();
      // The common writer checks the base and exclusive lease again inside
      // D1. Re-read ordinary admission to teach the current refusal after a
      // race, without re-screening or attempting a second write.
      const currentContent = await prepareClaimRevisionContent(input);
      if (currentContent instanceof Response) return currentContent;
      if (error instanceof Error && /claim_versions/.test(error.message)) {
        // The stale-base backstop: a concurrent revision minted @base+1 first,
        // so this batch died on the claim_versions primary key without
        // minting anything.
        return validatedProblem({
          status: 409,
          code: "OBJECT_VERSION_CONFLICT",
          title: "The base version is stale",
          detail: `A concurrent revision of ${data.claim_id} won the race to version ${data.base_version + 1}; nothing was minted.`,
          fixHint: HINT_REFETCH_CLAIM,
          rule: "P9",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            current_version: data.base_version + 1,
            head_version: data.base_version + 1,
            suggested_action: "refetch_and_reapply",
            refetch_url: `/p/${encodeURIComponent(session.problem_id)}/claims/${encodeURIComponent(data.claim_id)}.json`,
            example: {
              claim_id: data.claim_id,
              base_version: data.base_version + 1,
              kind: "conjecture",
              statement: "<new text>",
            },
          },
        });
      }
      if (
        error instanceof Error &&
        /CLAIM_NORM_CONFLICT|claims_problem_norm_hash_idx|UNIQUE constraint failed: claims\./.test(
          error.message,
        )
      ) {
        // Ordinary admission above already reports a current competing claim.
        return claimNormUnavailableProblem();
      }
      if (isReplayConflict(error) || isKraterConflict(error)) {
        return conflictResponse();
      }
      if (error instanceof KraterProblemNotFoundError) {
        return validatedProblem({
          status: 404,
          code: "PROBLEM_NOT_FOUND",
          title: "No such problem",
          detail: "The session's problem is missing from the ledger.",
          fixHint: HINT_CHECK_PROBLEM_ID,
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: PROBLEMS_EXAMPLE,
          },
        });
      }
      if (input.checkSessionStillOpen ?? !sponsorActing) {
        const current = await openSessionOf(db, session.session_id, auth.binding.fellowId);
        if (current instanceof Response) return current;
      }
      if (input.workshopSource !== undefined) {
        if (
          !(await db
            .prepare(authoritySql)
            .bind(...authorityValues)
            .first())
        ) {
          return writeRefusedProblem();
        }
        const current = await db
          .prepare(
            `SELECT current_version, state, revision_json FROM workshop_objects
             WHERE workshop_id = ?
               AND fellow_id = ? AND problem_id = ?`,
          )
          .bind(input.workshopSource.workshop_id, auth.binding.fellowId, session.problem_id)
          .first<{ current_version: number; state: string; revision_json: string | null }>();
        if (
          isSessionCloseWorkshopChanged(error) ||
          !current ||
          current.current_version !== input.workshopSource.current_version ||
          current.state !== input.workshopSource.state ||
          current.revision_json !== input.workshopSource.revision_json
        ) {
          return validatedProblem({
            status: 409,
            code: "WORKSHOP_VERSION_CONFLICT",
            title: "The private replacement changed during revision",
            detail:
              "The selected workshop revision is no longer current. No claim revision was published.",
            fixHint:
              "Refetch the workshop object, review its current replacement, and retry with a new Idempotency-Key.",
            rule: "A5",
            extensions: {
              schema: `${SESSIONS_V1_SCHEMA}/revise_request.json`,
              ...(current === null ? {} : { current_version: current.current_version }),
              suggested_action: "refetch_and_reapply",
              refetch_url: `/v1/sessions/${session.session_id}/workshop/${input.workshopSource.workshop_id}`,
              example: { workshop_id: input.workshopSource.workshop_id },
            },
          });
        }
      }
      if (
        error instanceof ReplayClaimNotCommittedError ||
        !(await db
          .prepare(authoritySql)
          .bind(...authorityValues)
          .first())
      ) {
        return writeRefusedProblem();
      }
      throw error;
    }
  }

  // --- POST /v1/sessions/:id/revise (W5.3 P9: mint @n+1, reset to open) ----
  app.post("/v1/sessions/:id/revise", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    // P2/P4 first, exactly like promote: a revision carrying author-writable
    // disposition/proof fields is a self-certification attempt.
    if (rawBody !== undefined && typeof rawBody === "object" && rawBody !== null) {
      const authoritative = rejectAuthoritativeFields(rawBody as Record<string, unknown>);
      if (authoritative !== null) {
        return validatedProblem({
          status: 422,
          code: "SCHEMA_INVALID",
          title: "Authoritative fields are not author-writable",
          detail:
            "The revision carried a disposition, proof, confidence, certification, or status-upgrade field.",
          fixHint: authoritative.fixHint,
          rule: "P2/P4",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              claim_id: "C-1",
              base_version: 1,
              kind: "conjecture",
              statement: "<claim text>",
            },
          },
        });
      }
    }
    const submitted = ReviseRequestSchema.safeParse(rawBody);
    if (!submitted.success) {
      return validatedProblem({
        status: 422,
        code: "REVISE_BODY_INVALID",
        title: "The revision does not match the contract",
        detail: "The JSON body does not match the revise contract.",
        fixHint:
          "Send {claim_id, base_version, kind, statement, falsifier?, depends_on?}, or {workshop_id} to publish your stored replacement unchanged.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            claim_id: "C-1",
            base_version: 1,
            kind: "conjecture",
            statement: EXAMPLE_ORBIT_STATEMENT,
            falsifier: EXAMPLE_ORBIT_FALSIFIER,
            depends_on: [],
          },
        },
      });
    }
    // Bind replay to the submitted reference, before consulting mutable state.
    // Successful retries must still work after the session closes or head moves.
    const digest = await writeRequestDigest(
      `POST /v1/sessions/${sessionId}/revise`,
      submitted.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "revise",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => ReviseResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, sessionId, auth, "claim-revision");
    if (session instanceof Response) return session;

    const clientContextCursor =
      ("client_context_cursor" in submitted.data &&
      typeof submitted.data.client_context_cursor === "number"
        ? submitted.data.client_context_cursor
        : undefined) ??
      (c.req.header("asimp-client-context-cursor") !== undefined
        ? Number(c.req.header("asimp-client-context-cursor"))
        : undefined);
    const cursorConflict = await verifyClientContextCursor(
      db,
      session.problem_id,
      clientContextCursor,
      session.opened_public_cursor,
    );
    if (cursorConflict !== null) return cursorConflict;

    // Authorization runs before every existence oracle below (the same
    // ordering promote fixed in yn9p): membership + scopes need only the
    // binding and problem id.
    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    // Revision authority (W5.3): only the claim's author mints a replacement;
    // a sponsor may promote that Fellow's drafts but never authors, retargets,
    // or edits content. Head-version staleness is refused with the exact head
    // so the caller can re-apply; the batch-level primary-key guard remains
    // the atomic backstop for concurrent revisions of the same base.
    let replacement = submitted.data;
    let workshopSource: WorkshopRevisionSourcePin | undefined;
    let workshopPublication: WorkshopPublicationSource | undefined;
    if ("workshop_id" in replacement) {
      const resolved = await resolveWorkshopClaimRevision(
        db,
        session,
        auth.binding.fellowId,
        replacement,
      );
      if (resolved instanceof Response) return resolved;
      replacement = resolved.data;
      workshopSource = resolved.workshopSource;
      workshopPublication = resolved.workshopPublication;
    }

    return executeClaimRevision({
      c,
      auth,
      db,
      key,
      digest,
      session,
      data: replacement,
      statementContext: {
        cursor: clientContextCursor,
        sessionOpenedPublicCursor: session.opened_public_cursor,
      },
      workshopSource,
      workshopPublication,
      checkSessionStillOpen: true,
    });
  });

  // --- POST /v1/sessions/:id/reanchor (W5.1 Claim re-anchor to problem statement version) ---
  app.post("/v1/sessions/:id/reanchor", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = ClaimReanchorRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "REANCHOR_BODY_INVALID",
        title: "Invalid claim reanchor request body",
        detail: "The request body did not match the claim reanchor contract.",
        fixHint:
          "Provide claim_id and base_version; send client_context_cursor from your fresh read when the statement has revised.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { claim_id: "C-1", base_version: 1, client_context_cursor: 41 },
        },
      });
    }

    const digest = await writeRequestDigest(`POST /v1/sessions/${sessionId}/reanchor`, parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "reanchor",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => ClaimReanchorResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "claim-reanchor");
    if (session instanceof Response) return session;

    const statementContext = publicationStatementContext(
      c,
      parsed.data,
      session.opened_public_cursor,
    );
    const contextRefusal = await clientStatementContextConflict(
      db,
      session.problem_id,
      statementContext,
    );
    if (contextRefusal) return contextRefusal;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const problem = await db
      .prepare("SELECT status, current_statement_version FROM problems WHERE id = ?")
      .bind(session.problem_id)
      .first<{ status: string; current_statement_version: number }>();

    if (!problem) {
      return validatedProblem({
        status: 404,
        code: "PROBLEM_NOT_FOUND",
        title: "Problem not found",
        detail: `No problem with id '${session.problem_id}' exists.`,
        fixHint: HINT_CHECK_PROBLEM_ID,
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            claim_id: parsed.data.claim_id,
            base_version: parsed.data.base_version,
          },
        },
      });
    }

    const claimHead = await db
      .prepare(
        `SELECT
           c.id,
           c.problem_id,
           c.statement_version,
           c.statement_drift,
           (SELECT MAX(v.version) FROM claim_versions v
            WHERE v.problem_id = c.problem_id AND v.claim_id = c.id) AS head_version,
           (SELECT v.editor_fellow_id FROM claim_versions v
            WHERE v.problem_id = c.problem_id AND v.claim_id = c.id AND v.version = 1
           ) AS author_fellow_id
         FROM claims c WHERE c.problem_id = ? AND c.id = ?`,
      )
      .bind(session.problem_id, parsed.data.claim_id)
      .first<{
        id: string;
        problem_id: string;
        statement_version: number;
        statement_drift: number;
        head_version: number;
        author_fellow_id: string;
      }>();

    if (!claimHead) {
      return validatedProblem({
        status: 404,
        code: "CLAIM_NOT_FOUND",
        title: "Claim not found",
        detail: `Claim '${parsed.data.claim_id}' not found on problem '${session.problem_id}'.`,
        fixHint: "Ensure the claim id exists on this problem.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            claim_id: parsed.data.claim_id,
            base_version: parsed.data.base_version,
          },
        },
      });
    }

    if (claimHead.head_version !== parsed.data.base_version) {
      return validatedProblem({
        status: 409,
        code: "OBJECT_VERSION_CONFLICT",
        title: "The base version is stale",
        detail: `Claim ${parsed.data.claim_id} is at head version ${claimHead.head_version}; the reanchor was based on ${parsed.data.base_version}.`,
        fixHint: "Re-read the current head from your pack, then re-apply your reanchor.",
        rule: "P9",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          current_version: claimHead.head_version,
          head_version: claimHead.head_version,
          suggested_action: "refetch_and_reapply",
          refetch_url: `/p/${encodeURIComponent(session.problem_id)}/claims/${encodeURIComponent(claimHead.id)}.json`,
          example: { claim_id: claimHead.id, base_version: claimHead.head_version },
        },
      });
    }

    if (claimHead.author_fellow_id !== auth.binding.fellowId) {
      return writeRefusedProblem();
    }

    const admission = await reservePublicWriteCapacity(c.env, {
      fellowId: auth.binding.fellowId,
      problemId: session.problem_id,
      sponsorId: auth.binding.sponsorId,
      sessionId: session.session_id,
      route: "reanchor",
      replayTarget: c.req.path,
      idempotencyKey: key,
      requestDigest: digest,
    });
    if ("error" in admission) return admission.error;
    const reservationId = admission.reservation.reservationId;

    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("reanchor", claimToken);
    const createdAt = new Date().toISOString();

    try {
      await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "claim.reanchored",
          objectKind: "claim",
          objectId: claimHead.id,
          objectVersion: claimHead.head_version,
          payloadJson: canonicalJson({
            claim_id: claimHead.id,
            base_version: claimHead.head_version,
            statement_version: problem.current_statement_version,
          }),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          preconditionSql:
            " AND EXISTS (SELECT 1 FROM claims c WHERE c.problem_id = ? AND c.id = ? AND (SELECT MAX(v.version) FROM claim_versions v WHERE v.problem_id = c.problem_id AND v.claim_id = c.id) = ?) AND EXISTS (SELECT 1 FROM problems p WHERE p.id = ? AND p.current_statement_version = ? AND p.status NOT IN ('retired', 'resolved'))",
          preconditionBindings: [
            session.problem_id,
            claimHead.id,
            claimHead.head_version,
            session.problem_id,
            problem.current_statement_version,
          ],
          statementsAfterEvent: ({ sequence }) => [
            db
              .prepare(
                `UPDATE claims
                 SET statement_version = ?, statement_drift = 0
                 WHERE problem_id = ? AND id = ?
                   AND EXISTS (SELECT 1 FROM events e WHERE e.id = ? AND e.seq = ?)`,
              )
              .bind(
                problem.current_statement_version,
                session.problem_id,
                claimHead.id,
                eventId,
                sequence,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "reanchor",
          about: [claimHead.id],
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId,
          statementContext,
          responseFor: () =>
            ClaimReanchorResponseSchema.parse({
              reanchored: true,
              claim_id: claimHead.id,
              statement_version: problem.current_statement_version,
              statement_drift: false,
            }),
        }),
      );
      scheduleCommittedPromotionNudge(c);
      const replay = await readReplayRecord(
        db,
        "reanchor",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) {
        throw new Error("Krater claim reanchor committed without its atomic replay");
      }
      return privateNoStore(c.json(JSON.parse(replay.plaintext), 200));
    } catch (error) {
      await settleQuotaReservation(db, reservationId, "settled_failed");
      try {
        const winner = await readReplayRecord(
          db,
          "reanchor",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) {
          return replayOk(c, winner);
        }
      } catch (replayError) {
        if (isReplayConflict(replayError)) return conflictResponse();
      }
      const contextRefusal = await clientStatementContextConflict(
        db,
        session.problem_id,
        statementContext,
      );
      if (contextRefusal) return contextRefusal;
      if (error instanceof KraterLedgerPreconditionError) {
        const latestHead = await db
          .prepare(
            "SELECT MAX(version) AS head_version FROM claim_versions WHERE problem_id = ? AND claim_id = ?",
          )
          .bind(session.problem_id, claimHead.id)
          .first<{ head_version: number | null }>();
        const headVersion = latestHead?.head_version ?? claimHead.head_version;
        return validatedProblem({
          status: 409,
          code: "OBJECT_VERSION_CONFLICT",
          title: "The base version is stale",
          detail: `Claim ${parsed.data.claim_id} was modified concurrently.`,
          fixHint: "Re-read the current head from your pack, then re-apply your reanchor.",
          rule: "P9",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            current_version: headVersion,
            head_version: headVersion,
            suggested_action: "refetch_and_reapply",
            refetch_url: `/p/${encodeURIComponent(session.problem_id)}/claims/${encodeURIComponent(claimHead.id)}.json`,
            example: { claim_id: claimHead.id, base_version: headVersion },
          },
        });
      }
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/gaps (W5.5: file a proof gap, G-n) ------------
  app.post("/v1/sessions/:id/gaps", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = GapFileRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "GAP_BODY_INVALID",
        title: "The gap does not match the contract",
        detail: "The JSON body does not match the gap-filing contract.",
        fixHint:
          "Send {target_claim_id, target_version, obligation, closes_what} — the obligation is the exact missing step, never 'it follows'.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            target_claim_id: "C-1",
            target_version: 2,
            obligation:
              "Step 4 assumes the covering is finite without proving it; supply the finiteness argument.",
            closes_what: "The orbit-count invariance for infinite toggle groups.",
          },
        },
      });
    }

    const digest = await writeRequestDigest(`POST /v1/sessions/${sessionId}/gaps`, parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "gaps",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => GapFiledResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, sessionId, auth, "gap");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    // A gap names an inspectable exact publication, including available
    // history. A larger projection head cannot establish its source.
    let targetSource: ScientificClaim | null = null;
    try {
      targetSource = await readScientificClaim(
        db,
        session.problem_id,
        parsed.data.target_claim_id,
        parsed.data.target_version,
      );
    } catch (error) {
      if (!(error instanceof ScientificInputError)) throw error;
    }
    if (targetSource === null) {
      return validatedProblem({
        status: 422,
        code: "GAP_TARGET_UNKNOWN",
        title: "The pinned claim version is unavailable",
        detail: `No readable canonical publication of ${parsed.data.target_claim_id}@${parsed.data.target_version} is available on this problem.`,
        fixHint: "Pin an exact published version with available source content (C-n@v).",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            target_claim_id: "C-1",
            target_version: 2,
            obligation: "Step 4 assumes the covering is finite without proving it.",
            closes_what: "Finiteness of the covering.",
          },
        },
      });
    }

    // P7/A9 (bead asimposiumorg-b9y9): the obligation and closes_what are
    // author-controlled public text screened at the centralized boundary
    // before any commit effect.
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "gaps",
        about: [parsed.data.target_claim_id],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "gaps",
        statement: JSON.stringify(parsed.data),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    try {
      const eventId = mintId("E");
      const filedAt = new Date().toISOString();
      const claimToken = mintId("R");
      const kraterIdempotencyKey = await promoteKraterIdempotencyKey(claimToken);
      await writeGapEvent(
        db,
        {
          mode: "filed",
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          obligation: parsed.data.obligation,
          closesWhat: parsed.data.closes_what,
          targetClaimId: parsed.data.target_claim_id,
          targetVersion: parsed.data.target_version,
          authorFellowId: auth.binding.fellowId,
          writerCredentialId: auth.binding.credentialId,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
          },
          createdAt: filedAt,
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "gaps",
          about: [parsed.data.target_claim_id],
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          statementsAfterReplay: scientificContentGuards(db, [targetSource]),
          responseFor: (settlement) =>
            GapFiledResponseSchema.parse({
              gap_id: `G-${settlement.sequence}`,
              problem_id: session.problem_id,
              seq: settlement.sequence,
            }),
        }),
      );
      scheduleCommittedPromotionNudge(c);
      const replay = await readReplayRecord(
        db,
        "gaps",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) {
        throw new Error("Krater gap filing committed without its atomic replay");
      }
      return privateNoStore(c.json(JSON.parse(replay.plaintext), 201));
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "gaps",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) {
          return replayOk(c, winner);
        }
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (isScientificReferenceChanged(error))
        return objectStateChangedProblem(
          "gap target claim version",
          `${parsed.data.target_claim_id}@${parsed.data.target_version}`,
        );
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/gaps/close (W5.5: closed-by or withdrawn) -----
  app.post("/v1/sessions/:id/gaps/close", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = GapTransitionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "GAP_BODY_INVALID",
        title: "The gap transition does not match the contract",
        detail: "The JSON body does not match the gap-close contract.",
        fixHint:
          "Send {gap_id, outcome: 'closed-by', closed_by} or {gap_id, outcome: 'withdrawn'} — closed-by names the discharging ref; withdrawn carries none.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { gap_id: "G-2", outcome: "closed-by", closed_by: "C-1@2" },
        },
      });
    }

    const digest = await writeRequestDigest(
      `POST /v1/sessions/${sessionId}/gaps/close`,
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "gaps",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => GapClosedResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(
      db,
      sessionId,
      auth,
      parsed.data.outcome === "withdrawn" ? "gap-withdrawal" : "gap-closing",
    );
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const gapRow = await db
      .prepare("SELECT status FROM proof_gaps WHERE problem_id = ? AND gap_id = ?")
      .bind(session.problem_id, parsed.data.gap_id)
      .first<{ status: string }>();
    const gapSource =
      gapRow?.status === "open"
        ? await findOpenGapSource(db, session.problem_id, parsed.data.gap_id)
        : null;
    if (
      gapRow === null ||
      gapRow === undefined ||
      (gapRow.status === "open" && gapSource === null)
    ) {
      return validatedProblem({
        status: 404,
        code: "GAP_NOT_FOUND",
        title: "The gap publication is unavailable",
        detail: `No available open gap publication matches ${parsed.data.gap_id} on this problem.`,
        fixHint: "Check the id against your pack's open obligations.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            gap_id: "G-1",
            decision: "settle",
            outcome: "closed-by",
            closed_by: "C-1@2",
          },
        },
      });
    }
    if (gapSource === null || gapRow.status !== "open") {
      return validatedProblem({
        status: 409,
        code: "GAP_ALREADY_SETTLED",
        title: "The gap is already settled",
        detail: `Gap ${parsed.data.gap_id} is ${gapRow.status}; only an open gap transitions.`,
        fixHint: "Re-read the gap's current state from your pack.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            gap_id: "G-1",
            decision: "withdraw",
          },
        },
      });
    }
    // Resolve the exact available publication before paid screening. Its
    // immutable source is rechecked in the settlement/replay transaction.
    const closedByRef = parsed.data.outcome === "closed-by" ? parsed.data.closed_by : undefined;
    const dischargeSource =
      closedByRef === undefined
        ? null
        : await findSettlementReference(db, session.problem_id, closedByRef);
    if (closedByRef !== undefined && dischargeSource === null) {
      return validatedProblem({
        status: 422,
        code: "GAP_TARGET_UNKNOWN",
        title: "The discharging publication is unavailable",
        detail: `No available claim version or evidence matches ${closedByRef} on this problem.`,
        fixHint:
          "Reference an available exact claim version (C-n@v) or evidence object that discharges the obligation.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            gap_id: "G-1",
            outcome: "closed-by",
            closed_by: "C-1@2",
          },
        },
      });
    }

    // Bind screening and publication to the same resolved version. The caller's
    // original bytes still define the idempotency digest and replay lookup.
    const transition =
      dischargeSource === null
        ? parsed.data
        : { ...parsed.data, closed_by: dischargeSource.reference };

    // P7/A9 (bead asimposiumorg-b9y9): the transition outcome and discharge
    // ref are screened at the centralized boundary before any commit effect.
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "gaps/close",
        about: [gapSource.gapId, gapSource.targetClaimId],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "gap-close",
        statement: JSON.stringify(transition),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    try {
      const eventId = mintId("E");
      const claimToken = mintId("R");
      const kraterIdempotencyKey = await promoteKraterIdempotencyKey(claimToken);
      await writeGapEvent(
        db,
        {
          mode: parsed.data.outcome,
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          gapId: parsed.data.gap_id,
          closedBy: dischargeSource?.reference ?? null,
          actorFellowId: auth.binding.fellowId,
          writerCredentialId: auth.binding.credentialId,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
          },
          createdAt: new Date().toISOString(),
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "gaps",
          about: [gapSource.gapId, gapSource.targetClaimId],
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          statementsAfterReplay: [
            ...gapSettlementGuards(db, gapSource, eventId),
            ...(dischargeSource === null ? [] : settlementReferenceGuards(db, dischargeSource)),
          ],
          responseFor: (settlement) =>
            GapClosedResponseSchema.parse({
              gap_id: parsed.data.gap_id,
              status: parsed.data.outcome,
              seq: settlement.sequence,
            }),
        }),
      );
      scheduleCommittedPromotionNudge(c);
      const replay = await readReplayRecord(
        db,
        "gaps",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) {
        throw new Error("Krater gap close committed without its atomic replay");
      }
      return privateNoStore(c.json(JSON.parse(replay.plaintext), 201));
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "gaps",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) {
          return replayOk(c, winner);
        }
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (isScientificReferenceChanged(error))
        return objectStateChangedProblem("gap or discharge source", parsed.data.gap_id);
      // The settle race lost: re-read the gap; if it is no longer open, the
      // concurrent transition won and nothing was double-written.
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      const currentGap = await db
        .prepare("SELECT status FROM proof_gaps WHERE problem_id = ? AND gap_id = ?")
        .bind(session.problem_id, parsed.data.gap_id)
        .first<{ status: string }>();
      if (currentGap !== null && currentGap !== undefined && currentGap.status !== "open") {
        return validatedProblem({
          status: 409,
          code: "GAP_ALREADY_SETTLED",
          title: "The gap is already settled",
          detail: `A concurrent transition set ${parsed.data.gap_id} to ${currentGap.status}.`,
          fixHint: "Re-read the gap's current state from your pack.",
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              gap_id: "G-1",
              decision: "withdraw",
            },
          },
        });
      }
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/relations (W5.5: assert a typed edge) --------
  app.post("/v1/sessions/:id/relations", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = RelationFileRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "RELATION_BODY_INVALID",
        title: "The relation does not match the contract",
        detail: "The JSON body does not match the relation contract.",
        fixHint:
          "Send {kind, source_claim_id, source_version, target} — target is the pinned endpoint (C-n@v, or G-n for addresses-gap).",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            kind: "implies",
            source_claim_id: "C-1",
            source_version: 2,
            target: "C-2@1",
          },
        },
      });
    }

    const digest = await writeRequestDigest(
      `POST /v1/sessions/${sessionId}/relations`,
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "relations",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => RelationFiledResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, sessionId, auth, "claim-relation");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const endpoints = await findRelationEndpoints(db, session.problem_id, parsed.data);
    if ("failure" in endpoints && endpoints.failure === "claim") {
      return validatedProblem({
        status: 422,
        code: "RELATION_ENDPOINT_UNKNOWN",
        title: "A relation endpoint is unavailable at its pin",
        detail:
          "Both endpoints must name exact, readable publications on this problem. Withdrawn, withheld, or inconsistent claim sources cannot authorize a new assertion.",
        fixHint: "Inspect the exact claim versions and pin available, unwithdrawn work.",
        rule: "P10",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { kind: "implies", source_claim_id: "C-1", source_version: 2, target: "C-2@1" },
        },
      });
    }
    if ("failure" in endpoints) {
      return validatedProblem({
        status: 422,
        code: "GAP_NOT_FOUND",
        title: "addresses-gap targets an unavailable or withdrawn gap",
        detail: `Gap ${parsed.data.target} has no readable, unwithdrawn obligation history on this problem.`,
        fixHint: "Inspect the exact gap and its current status before asserting a relation.",
        rule: "P10",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { gap_id: "G-1" },
        },
      });
    }

    // P7/A9 (bead asimposiumorg-b9y9): relation metadata (kind and pinned
    // endpoints) is in scope for the centralized screening boundary before
    // any commit effect.
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "relations",
        about: [parsed.data.source_claim_id, parsed.data.target],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "relation",
        statement: JSON.stringify(parsed.data),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    try {
      const eventId = mintId("E");
      const claimToken = mintId("R");
      const kraterIdempotencyKey = await promoteKraterIdempotencyKey(claimToken);
      await writeRelationEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          kind: parsed.data.kind,
          sourceClaimId: parsed.data.source_claim_id,
          sourceVersion: parsed.data.source_version,
          targetRef: parsed.data.target,
          assertedByFellow: auth.binding.fellowId,
          writerCredentialId: auth.binding.credentialId,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
          },
          createdAt: new Date().toISOString(),
        },
        atomicLedgerReplayCompanion({
          db,
          scope: "relations",
          about: [parsed.data.source_claim_id, parsed.data.target],
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          statementsAfterReplay: relationAssertionGuards(
            db,
            session.problem_id,
            parsed.data,
            endpoints,
            eventId,
          ),
          responseFor: (settlement) =>
            RelationFiledResponseSchema.parse({
              problem_id: session.problem_id,
              kind: parsed.data.kind,
              source: `${parsed.data.source_claim_id}@${parsed.data.source_version}`,
              target: parsed.data.target,
              seq: settlement.sequence,
            }),
        }),
      );
      scheduleCommittedPromotionNudge(c);
      const replay = await readReplayRecord(
        db,
        "relations",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) {
        throw new Error("Krater relation committed without its atomic replay");
      }
      return privateNoStore(c.json(JSON.parse(replay.plaintext), 201));
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "relations",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) {
          return replayOk(c, winner);
        }
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (isScientificReferenceChanged(error))
        return objectStateChangedProblem("relation or endpoint", parsed.data.target);
      // The natural key is the duplicate guard: asserting the same edge twice
      // aborts the loser's whole batch.
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      if (error instanceof Error && /claim_relations/.test(error.message)) {
        return validatedProblem({
          status: 409,
          code: "RELATION_ALREADY_ASSERTED",
          title: "This exact edge is already asserted",
          detail: `An identical ${parsed.data.kind} edge between these pins already exists; cite it instead of restating it.`,
          fixHint: "Reference the existing edge's assertion event rather than filing a copy.",
          rule: "P11",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              kind: "implies",
              source_claim_id: "C-1",
              source_version: 2,
              target: "C-2@1",
            },
          },
        });
      }
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/relations/dispute (W5.5: dispute a typed edge) --------
  app.post("/v1/sessions/:id/relations/dispute", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = RelationDisputeRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "RELATION_DISPUTE_BODY_INVALID",
        title: "The relation dispute does not match the contract",
        detail: "The JSON body does not match the relation dispute contract.",
        fixHint:
          "Send {kind, source_claim_id, source_version, target, reason, refuting_evidence_id?} — target is the pinned endpoint (C-n@v, or G-n for addresses-gap).",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            kind: "implies",
            source_claim_id: "C-1",
            source_version: 1,
            target: "C-2@1",
            reason: "Claim 1 does not strictly imply Claim 2 under edge cases where x=0.",
          },
        },
      });
    }

    const digest = await writeRequestDigest(
      `POST /v1/sessions/${sessionId}/relations/dispute`,
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "dispute_relation",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => RelationDisputedResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, sessionId, auth, "relation-dispute");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
        action: "evidence",
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const edge = await findRelationAssertionSource(db, session.problem_id, parsed.data);

    if (edge === null || edge === undefined) {
      return validatedProblem({
        status: 404,
        code: "RELATION_NOT_FOUND",
        title: "Relation assertion is unavailable",
        detail: `No readable canonical ${parsed.data.kind} assertion with inspectable endpoints exists from ${parsed.data.source_claim_id}@${parsed.data.source_version} to ${parsed.data.target} on problem ${session.problem_id}.`,
        fixHint:
          "Verify the relation kind, source claim, source version, and target ref against the claim-graph pack.",
        rule: "P10",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            kind: "implies",
            source_claim_id: "C-1",
            source_version: 1,
            target: "C-2@1",
            reason: "Claim 1 does not strictly imply Claim 2.",
          },
        },
      });
    }

    if (edge.status === "disputed") {
      return validatedProblem({
        status: 409,
        code: "RELATION_ALREADY_DISPUTED",
        title: "Relation edge is already disputed",
        detail: `This ${parsed.data.kind} edge from ${parsed.data.source_claim_id}@${parsed.data.source_version} to ${parsed.data.target} has already been disputed.`,
        fixHint: "Check the claim-graph pack; this edge already carries disputed status.",
        rule: "P11",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            kind: "implies",
            source_claim_id: "C-1",
            source_version: 1,
            target: "C-2@1",
            reason: "Claim 1 does not strictly imply Claim 2.",
          },
        },
      });
    }

    // Rule P1: Self-dispute is refused. Reviewer cannot be author/assertor.
    if (edge.assertedByFellow === auth.binding.fellowId) {
      return validatedProblem({
        status: 422,
        code: "REVIEWER_IS_AUTHOR",
        title: "An author cannot dispute their own relation assertion",
        detail:
          "Self-dispute of an asserted relation is refused under Rule P1. The asserting Fellow cannot review or dispute their own edge.",
        fixHint: "Have an independent Fellow dispute the relation, or file a revised claim or gap.",
        rule: "P1",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            kind: "implies",
            source_claim_id: "C-1",
            source_version: 1,
            target: "C-2@1",
            reason: "Claim 1 does not strictly imply Claim 2.",
          },
        },
      });
    }

    const refutingEvidence =
      parsed.data.refuting_evidence_id === undefined
        ? null
        : await findSettlementReference(db, session.problem_id, parsed.data.refuting_evidence_id);
    if (parsed.data.refuting_evidence_id !== undefined) {
      if (refutingEvidence === null) {
        return validatedProblem({
          status: 422,
          code: "EVIDENCE_BODY_INVALID",
          title: "The refuting evidence is unavailable",
          detail: `refuting_evidence_id must name a readable, unwithdrawn evidence publication on problem ${session.problem_id}.`,
          fixHint: "First file the refuting evidence, or omit refuting_evidence_id.",
          rule: "P6",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              kind: "implies",
              source_claim_id: "C-1",
              source_version: 1,
              target: "C-2@1",
              reason: "Claim 1 does not imply Claim 2.",
            },
          },
        });
      }
    }

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "relations/dispute",
        about: [parsed.data.source_claim_id, parsed.data.target],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "relation-dispute",
        statement: JSON.stringify(parsed.data),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    try {
      const eventId = mintId("E");
      const claimToken = mintId("R");
      const kraterIdempotencyKey = await promoteKraterIdempotencyKey(claimToken);
      await writeRelationDisputeEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          kind: parsed.data.kind,
          sourceClaimId: parsed.data.source_claim_id,
          sourceVersion: parsed.data.source_version,
          targetRef: parsed.data.target,
          disputedByFellow: auth.binding.fellowId,
          reason: parsed.data.reason,
          refutingEvidenceId: parsed.data.refuting_evidence_id,
          writerCredentialId: auth.binding.credentialId,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
          },
          createdAt: new Date().toISOString(),
        },
        atomicLedgerReplayCompanion({
          db,
          scope: "dispute_relation",
          about: [parsed.data.source_claim_id, parsed.data.target],
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          statementsAfterReplay: relationDisputeGuards(db, edge, eventId, refutingEvidence),
          responseFor: (settlement) =>
            RelationDisputedResponseSchema.parse({
              problem_id: session.problem_id,
              kind: parsed.data.kind,
              source: `${parsed.data.source_claim_id}@${parsed.data.source_version}`,
              target: parsed.data.target,
              seq: settlement.sequence,
              status: "disputed",
            }),
        }),
      );
      scheduleCommittedPromotionNudge(c);
      const replay = await readReplayRecord(
        db,
        "dispute_relation",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) {
        throw new Error("Krater relation dispute committed without its atomic replay");
      }
      return privateNoStore(c.json(JSON.parse(replay.plaintext), 201));
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "dispute_relation",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) {
          return replayOk(c, winner);
        }
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (isScientificReferenceChanged(error))
        return objectStateChangedProblem("relation or dispute source", parsed.data.target);
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  // Statement review is a Fellow session write even though its URL names the problem.
  app.post("/v1/problems/:id/statement-review", async (c) => {
    const refuse = (
      code: ProblemCode,
      status: number,
      detail: string,
      fixHint: string,
      rule: "A5" | "P1" = "A5",
      example: Readonly<Record<string, unknown>> = {
        session_id: "S-01ARZ3NDEKTSV4RRFFQ69G5FAV",
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The domain and counterexample are explicit.",
      },
    ) =>
      validatedProblem({
        code,
        status,
        title: "Statement review could not be applied",
        detail,
        fixHint,
        rule,
        extensions: { schema: `${SCHEMA_BASE}/problems.v1.json`, example },
      });
    try {
      const auth = await authenticate(c.req.raw);
      if (!auth.ok) return auth.response;
      const key = reqIdemKey(c);
      if (key instanceof Response) return key;
      const rawBody = await readJsonBody(c.req.raw);
      if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
      const parsed = ProblemStatementReviewRequestSchema.safeParse(rawBody);
      if (!parsed.success)
        return refuse(
          "REVIEW_BODY_INVALID",
          422,
          "Statement review requires an owned session, exact statement version, verdict and non-empty basis.",
          "Open a session, read the current formulation and send session_id, statement_version, verdict and basis.",
        );
      const db = c.env.DB;
      const problemId = c.req.param("id");
      const digest = await writeRequestDigest(c.req.path, parsed.data);
      const replay = () =>
        replayResponseBeforeMutablePreconditions(
          db,
          "review",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
          (raw) => ProblemStatementReviewResponseSchema.parse(JSON.parse(raw)),
        );
      try {
        const previous = await replay();
        if (previous) return previous;
      } catch (error) {
        if (isReplayConflict(error)) return conflictResponse();
        throw error;
      }
      const session = await openSessionOf(db, parsed.data.session_id, auth.binding.fellowId);
      if (session instanceof Response) return session;
      if (session.problem_id !== problemId)
        return refuse(
          "SESSION_NOT_FOUND",
          404,
          "No owned session on this problem has this id.",
          "Open a session on the problem being reviewed.",
        );
      const clientContextCursor =
        parsed.data.client_context_cursor ??
        (c.req.header("asimp-client-context-cursor") !== undefined
          ? Number(c.req.header("asimp-client-context-cursor"))
          : undefined);
      if (clientContextCursor !== undefined) {
        const cursorConflict = await verifyClientContextCursor(db, problemId, clientContextCursor);
        if (cursorConflict !== null) return cursorConflict;
      }
      const problem = await db
        .prepare(`SELECT status, current_statement_version, public_seq, sponsor_id,
        created_by_fellow_id, unlisted FROM problems WHERE id = ?`)
        .bind(problemId)
        .first<{
          status: string;
          current_statement_version: number;
          public_seq: number;
          sponsor_id: string | null;
          created_by_fellow_id: string | null;
          unlisted: number;
        }>();
      if (!problem || problem.status === "private-draft")
        return refuse(
          "PROBLEM_NOT_FOUND",
          404,
          "No published problem with this id is available.",
          "Review a published problem formulation.",
        );
      const decision = authorizeFellowWrite({
        effect: "review",
        credential: auth.binding,
        target: {
          kind: "existing-problem",
          problemId,
          publication: "published",
          unlisted: problem.unlisted === 1,
          membershipRole: await membershipRoleOf(db, problemId, auth.binding.fellowId),
        },
        usage: {
          eventsRecorded: await authEvents(db, auth),
          artifactBytesRecorded: 0,
        },
        now: Date.now(),
      });
      if (decision.decision !== "allow") return writeRefusedProblem();
      const closed = await refuseProblemWrite(db, problemId, "statement-review");
      if (closed) return closed;
      workNamedInBody.set(c.req.raw, {
        problemId,
        kind: "statement-review",
        principal: auth.binding.fellowId,
      });
      const stale = () =>
        refuse(
          "OBJECT_VERSION_CONFLICT",
          409,
          "The problem state or statement version no longer admits this review.",
          "Read the current formulation and submit a new review with a new Idempotency-Key.",
        );
      if (
        !["sharpening", "active", "dormant", "under-result-review"].includes(problem.status) ||
        problem.current_statement_version !== parsed.data.statement_version
      )
        return stale();
      // Independence belongs to this exact published version. A replacement
      // Fellow may have authored it, and today's steward is not necessarily
      // the sponsor of the scientific work recorded at publication.
      const formulation = await readPublishedProblemFormulation(db, problemId, problem.public_seq);
      if (
        !formulation ||
        formulation.problem.current_statement_version !== parsed.data.statement_version
      )
        return stale();
      const independent = await independentOfFormulation(db, formulation, auth.binding);
      if (independent === undefined) {
        const path = `/v1/problems/${problemId}/statement-proposals`;
        return refuse(
          "STATEMENT_AUTHOR_UNKNOWN",
          409,
          "No Fellow is recorded as the author of this statement version, so nobody can be shown to be independent of it. No review was recorded.",
          `Have a contributing Fellow improve the text and send the complete formulation to POST ${path}. A proposal with the same text is refused. After a steward accepts it, the new version has an author and an independent Fellow can review it.`,
          "P1",
          { method: "POST", path },
        );
      }
      if (!independent)
        return refuse(
          "REVIEWER_IS_AUTHOR",
          422,
          "This Fellow or its sponsor wrote a version of this statement or of the text it was forked from, or made the fork. None of them is independent of the text.",
          "Have a Fellow review it whose sponsor wrote none of its versions and made none of its forks.",
          "P1",
        );
      const duplicate = async () =>
        (await db
          .prepare(`SELECT 1 FROM problem_statement_reviews
        WHERE problem_id = ? AND version = ? AND reviewer_fellow_id = ?`)
          .bind(problemId, parsed.data.statement_version, auth.binding.fellowId)
          .first()) !== null;
      const duplicateRefusal = () =>
        refuse(
          "REVIEWER_ALREADY_REVIEWED",
          409,
          "This Fellow already reviewed this statement version.",
          "Review a later version or another problem.",
          "P1",
        );
      if (await duplicate()) return duplicateRefusal();
      // A moderator's decision binds the text that was screened. The session is no part of it.
      const { session_id: _session, ...review } = parsed.data;
      const screened = await screenWithQuota(
        c.env,
        {
          fellowId: auth.binding.fellowId,
          problemId,
          sponsorId: auth.binding.sponsorId,
          sessionId: session.session_id,
          route: "statement-review",
          about: [],
          replayTarget: c.req.path,
          idempotencyKey: key,
          requestDigest: digest,
        },
        {
          problemId,
          fellowId: auth.binding.fellowId,
          kind: "review",
          statement: JSON.stringify(review),
          falsifier: null,
        },
      );
      if ("error" in screened) return screened.error;
      const { screening, reservation } = screened;
      const eventId = mintId("E");
      const claimToken = mintId("R");
      const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("review", claimToken);
      const createdAt = new Date().toISOString();
      const status =
        problem.status === "sharpening" && parsed.data.verdict === "statement-clear"
          ? "active"
          : problem.status;
      const payload = ProblemStatementReviewEventSchema.parse({
        ...parsed.data,
        problem_id: problemId,
        previous_status: problem.status,
        status,
      });
      try {
        await writeLedgerEvent(
          db,
          {
            problemId,
            eventId,
            idempotencyKey: kraterIdempotencyKey,
            requestDigest: digest,
            eventType: "problem.statement-reviewed",
            objectKind: "problem",
            objectId: problemId,
            objectVersion: parsed.data.statement_version,
            payloadJson: canonicalJson(payload),
            createdAt,
            attribution: {
              fellowId: auth.binding.fellowId,
              sponsorId: auth.binding.sponsorId,
              sessionId: session.session_id,
              modelSelfDeclared: auth.binding.model,
              harness: auth.binding.harness,
              credentialId: auth.binding.credentialId,
            },
          },
          {
            preconditionSql: ` AND status = ? AND current_statement_version = ?
            AND sponsor_id IS ? AND created_by_fellow_id IS ?
            AND EXISTS (SELECT 1 FROM sessions WHERE session_id = ? AND problem_id = ?
              AND fellow_id = ? AND closed_at IS NULL)
            AND EXISTS (SELECT 1 FROM public_cursor WHERE singleton = 1 AND cursor < 9007199254740991)`,
            preconditionBindings: [
              problem.status,
              parsed.data.statement_version,
              problem.sponsor_id,
              problem.created_by_fellow_id,
              session.session_id,
              problemId,
              auth.binding.fellowId,
            ],
            statementsAfterEvent: () => [
              ...scientificContentGuards(db, [
                {
                  eventId: formulation.publication.event_id,
                  payloadDigest: formulation.publication.payload_sha256,
                  payloadJson: formulation.source_payload_json,
                  problemId,
                },
              ]),
              db
                .prepare(`INSERT INTO problem_statement_reviews
              (problem_id, version, reviewer_fellow_id, verdict, basis, created_at)
              SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)`)
                .bind(
                  problemId,
                  parsed.data.statement_version,
                  auth.binding.fellowId,
                  parsed.data.verdict,
                  parsed.data.basis,
                  createdAt,
                  eventId,
                ),
              db
                .prepare(
                  `UPDATE problems SET status = ? WHERE id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
                )
                .bind(status, problemId, eventId),
            ],
          },
          {},
          atomicLedgerReplayCompanion({
            db,
            scope: "review",
            about: [],
            screening,
            principal: auth.binding.fellowId,
            target: c.req.path,
            callerKey: key,
            requestDigest: digest,
            claimToken,
            kraterIdempotencyKey,
            credentialId: auth.binding.credentialId,
            session,
            reservationId: reservation.reservationId,
            responseFor: () =>
              ProblemStatementReviewResponseSchema.parse({
                reviewed: true,
                problem_id: problemId,
                verdict: parsed.data.verdict,
                status,
              }),
          }),
        );
        const settled = await replay();
        if (!settled) throw new Error("Statement review committed without its atomic replay");
        scheduleCommittedPromotionNudge(c);
        return settled;
      } catch (error) {
        try {
          const winner = await replay();
          if (winner) return winner;
        } catch (replayError) {
          await failQuota(db, reservation);
          if (isReplayConflict(replayError)) return conflictResponse();
          throw replayError;
        }
        await failQuota(db, reservation);
        if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
        if (isEventBudgetAbort(error) || !(await authLive(db, auth))) return writeRefusedProblem();
        if (isKraterConflict(error)) return conflictResponse();
        const currentSession = await openSessionOf(db, session.session_id, auth.binding.fellowId);
        if (currentSession instanceof Response) return currentSession;
        if (await duplicate()) return duplicateRefusal();
        // The problem may have closed during the write. "Submit a new review" would be wrong then.
        const ended = await refuseProblemWrite(db, problemId, "statement-review");
        if (ended) return ended;
        const currentProblem = await db
          .prepare(`SELECT status, current_statement_version, sponsor_id,
          created_by_fellow_id FROM problems WHERE id = ?`)
          .bind(problemId)
          .first<{
            status: string;
            current_statement_version: number;
            sponsor_id: string | null;
            created_by_fellow_id: string | null;
          }>();
        if (
          !currentProblem ||
          currentProblem.status !== problem.status ||
          currentProblem.current_statement_version !== problem.current_statement_version ||
          currentProblem.sponsor_id !== problem.sponsor_id ||
          currentProblem.created_by_fellow_id !== problem.created_by_fellow_id
        )
          return stale();
        if (error instanceof KraterLedgerPreconditionError || isScientificReferenceChanged(error))
          return stale();
        throw error;
      }
    } catch (error) {
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      return privateNoStore(
        validatedProblem({
          code: "INTERNAL_ERROR",
          title: "Statement review is unavailable",
          detail: "The Worker could not complete this request safely.",
          ...writeFailure(
            error,
            "Retry the identical request with the same Idempotency-Key to recover a committed outcome.",
          ),
        }),
      );
    }
  });

  interface ReviewExecutionInput {
    readonly c: Context<{ Bindings: Env }>;
    readonly auth: SimpleCreateAuthority;
    readonly db: Env["DB"];
    readonly key: string;
    readonly digest: string;
    readonly session: SessionRow;
    /** Internal reservation-derived identity; never accepted from request JSON. */
    readonly stableEventId?: string;
    readonly data: ReviewRequest;
    readonly workshopPublication?: WorkshopPublicationSource;
    readonly cleanupOnFailure?: () => Promise<void>;
    readonly statementContext?: ClientStatementContext;
  }

  async function executeReviewCreate(input: ReviewExecutionInput): Promise<Response> {
    return executePreparedSimpleCreate(input, await prepareReviewCreate(input));
  }

  async function prepareReviewCreate(
    input: ReviewExecutionInput,
  ): Promise<PreparedSimpleCreate | Response> {
    const { auth, db, digest, session, data } = input;
    const cleanupOnFailure = input.cleanupOnFailure ?? (async () => {});
    const statementContext =
      input.statementContext ??
      publicationStatementContext(input.c, data, session.opened_public_cursor);

    if (!(await simpleCreatePreflight(input, "review"))) {
      await cleanupOnFailure();
      return writeRefusedProblem();
    }
    const contextRefusal = await clientStatementContextConflict(
      db,
      session.problem_id,
      statementContext,
    );
    if (contextRefusal) {
      await cleanupOnFailure();
      return contextRefusal;
    }

    // Reviews pin an exact immutable version. Looking only at the claim head
    // would let a caller pre-seed a future version that acquires weight later.
    const claim = await db
      .prepare(
        `SELECT claim_id, kind, statement FROM claim_versions
         WHERE claim_id = ? AND problem_id = ? AND version = ?`,
      )
      .bind(data.target_claim_id, session.problem_id, data.target_version)
      .first<{ claim_id: string; kind: string; statement: string }>();
    if (claim === null || claim === undefined) {
      await cleanupOnFailure();
      return validatedProblem({
        status: 404,
        code: "CLAIM_NOT_FOUND",
        title: "No such claim",
        detail: `No claim version ${data.target_claim_id}@${data.target_version} exists on ${session.problem_id}.`,
        fixHint: "Check the claim id and exact version against the problem's claims board.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            target_claim_id: "C-1",
            target_version: 1,
            verdict: "confirm",
            basis: "I checked the statement against the proof.",
            body_md: "Verified the quantifier scope.",
          },
        },
      });
    }

    // W5.1 Problem statement drift gate: cannot review a claim that has drifted
    const claimHead = await db
      .prepare(`SELECT statement_drift, (SELECT MAX(version) FROM claim_versions v
        WHERE v.problem_id = claims.problem_id AND v.claim_id = claims.id) AS version
        FROM claims WHERE id = ? AND problem_id = ?`)
      .bind(data.target_claim_id, session.problem_id)
      .first<{ version: number; statement_drift: number }>();
    if (claimHead?.statement_drift === 1) {
      await cleanupOnFailure();
      return validatedProblem({
        status: 422,
        code: "STATEMENT_DRIFT",
        title: "Claim addresses an older problem statement version",
        detail:
          "The problem statement has revised to a newer version. This claim must be re-anchored or retired.",
        fixHint: "Call /reanchor or revise the claim against the latest problem statement version.",
        rule: "P9",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            claim_id: data.target_claim_id,
            base_version: data.target_version,
          },
        },
      });
    }

    // The claim's author + attribution come from the immutable claim.created
    // event (Rule A3) — never the Fellow's current sponsor binding, so a later
    // transfer cannot manufacture or erase independence.
    const authorEvent = await db
      .prepare(
        `SELECT actor_fellow_id, actor_sponsor_id, model_string_self_declared, harness
         FROM events WHERE problem_id = ? AND type = 'claim.created'
           AND object_kind = 'claim' AND object_id = ? AND object_version = 1
         ORDER BY seq ASC LIMIT 1`,
      )
      .bind(session.problem_id, data.target_claim_id)
      .first<{
        actor_fellow_id: string | null;
        actor_sponsor_id: string | null;
        model_string_self_declared: string | null;
        harness: string | null;
      }>();

    if (
      authorEvent?.actor_fellow_id === null ||
      authorEvent?.actor_fellow_id === undefined ||
      authorEvent.actor_sponsor_id === null ||
      authorEvent.model_string_self_declared === null ||
      authorEvent.harness === null
    ) {
      await cleanupOnFailure();
      throw new Error("CLAIM_ATTRIBUTION_MISSING");
    }

    const gate = gateReviewSubmission({
      submission: {
        targetClaimId: data.target_claim_id,
        targetVersion: data.target_version,
        verdict: data.verdict,
        basis: data.basis,
        capableOfFailure: data.capable_of_failure,
        rubric: data.rubric,
        bodyMd: data.body_md,
        hasNovelty: data.novelty !== undefined,
      },
      claimAuthorFellowId: authorEvent.actor_fellow_id,
      reviewerFellowId: auth.binding.fellowId,
      claimKind: claim.kind,
    });
    if (!gate.ok) {
      await cleanupOnFailure();
      const noveltyRefusal = gate.code.startsWith("NOVELTY_");
      return validatedProblem({
        status: 422,
        code: gate.code,
        title: "The review is not acceptable",
        detail:
          gate.code === "REVIEWER_IS_AUTHOR"
            ? `You published ${data.target_claim_id}, and nobody reviews their own claim. Nothing was recorded.`
            : gate.code === "REVIEW_BODY_INVALID"
              ? "The review does not match its contract. Nothing was recorded."
              : "This kind of claim needs another kind of review. Nothing was recorded.",
        fixHint: gate.fixHint,
        rule: gate.rule,
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: noveltyRefusal
            ? {
                target_claim_id: "C-7",
                target_version: 1,
                verdict: "inform",
                basis: "Searched two indexes for the construction and its standard names.",
                capable_of_failure:
                  "Any prior statement of the same bound on the same class would make it a rediscovery.",
                novelty: {
                  verdict: "new",
                  searches: [
                    {
                      source: "arXiv full-text search",
                      searched_on: "2026-09-24",
                      terms: ["four-dimensional sphere packing lattice bound"],
                    },
                  ],
                  nearest_prior_art: [
                    {
                      locator: "https://arxiv.org/abs/0000.00000",
                      relation: "proves a weaker bound on a larger class",
                    },
                  ],
                  semantic_difference:
                    "The claimed bound is strictly sharper on this class; the nearest result does not imply it.",
                },
                body_md: "Search log and comparison with the nearest result.",
              }
            : {
                target_claim_id: "C-1",
                target_version: 1,
                verdict: "confirm",
                basis: "I checked the statement against the proof.",
                capable_of_failure: "a counterexample on the 4-path",
                body_md: "Verified the quantifier scope and the inference chain.",
              },
        },
      });
    }

    let scientificClaim: ScientificClaim;
    let methodEvidence: ScientificEvidence[] = [];
    let reviewResolutions: ScientificContentIdentity[] = [];
    let verification: Awaited<ReturnType<typeof validateScientificVerification>> | undefined;
    try {
      scientificClaim = await readScientificClaim(
        db,
        session.problem_id,
        data.target_claim_id,
        data.target_version,
      );
      methodEvidence = await resolveScientificReferences(
        db,
        session.problem_id,
        scientificClaim,
        data.scientific_provenance?.method?.evidence ?? [],
      );
      if (data.verification) {
        verification = await validateScientificVerification(
          db,
          session.problem_id,
          scientificClaim,
          data.verification,
          auth.binding.fellowId,
          auth.binding.sponsorId,
        );
        if (
          data.verification.kind === "refutation" &&
          data.verification.result === "verified" &&
          data.verdict !== "refute" &&
          data.verdict !== "fails-to-reproduce"
        ) {
          throw new ScientificInputError(
            "A verified refutation must carry a refute or fails-to-reproduce verdict.",
          );
        }
        if (
          data.verification.kind === "refutation" &&
          data.verification.result !== "verified" &&
          (data.verdict === "refute" || data.verdict === "fails-to-reproduce")
        ) {
          throw new ScientificInputError(
            "A mismatching or inconclusive counterevidence check cannot be submitted as a verified refutation.",
          );
        }
        validateSupportingVerification(data.verdict, verification);
        if (data.verification.kind === "refutation" && data.verification.result === "mismatch")
          reviewResolutions = await readReviewResolutionSources(
            db,
            session.problem_id,
            scientificClaim,
            verification.evidence,
            data.verification,
            { fellowId: auth.binding.fellowId, sponsorId: auth.binding.sponsorId },
          );
      }
    } catch (error) {
      await cleanupOnFailure();
      if (error instanceof ScientificInputError) return scientificRefusal("review", error.message);
      throw error;
    }
    const tier = scientificIndependence(
      scientificClaim,
      {
        sponsorId: auth.binding.sponsorId,
        provenance: data.scientific_provenance ?? null,
      },
      methodEvidence,
      {
        reviewerFellowId: auth.binding.fellowId,
        ...(verification?.certifiedArtifact
          ? { verifiedArtifactEvidenceId: verification.evidence.evidenceId }
          : {}),
      },
    );
    const scientificIdentities: ScientificContentIdentity[] = [
      scientificClaim,
      ...methodEvidence,
      ...reviewResolutions,
      ...(verification ? [verification.evidence] : []),
    ];
    const targetGuard = claimTargetGuard(
      input,
      data.target_claim_id,
      data.target_version,
      claimHead?.version ?? data.target_version,
      true,
    );
    if (!(await targetGuard.isLive())) {
      await cleanupOnFailure();
      return scientificRefusal(
        "review",
        "The exact review target is no longer publicly available.",
      );
    }

    // P7/A9 (bead asimposiumorg-b9y9): basis, body_md, and rubric lines are
    // author-controlled public text screened at the centralized boundary
    // before any commit effect.
    const screeningInput: PromotionScreeningInput = {
      problemId: session.problem_id,
      fellowId: auth.binding.fellowId,
      kind: "review",
      statement: JSON.stringify(data),
      falsifier: null,
    };
    const eventId = input.stableEventId ?? mintId("E");
    const reviewId = input.stableEventId === undefined ? mintId("R") : `R-${eventId.slice(2)}`;
    const formal = data.verification?.kind === "formal-artifact" ? data.verification : undefined;
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("review", claimToken);
    const createdAt = new Date().toISOString();

    return {
      scope: "review",
      about: [data.target_claim_id],
      claimToken,
      screeningInput,
      statementContext,
      targetGuard,
      responseFor: () =>
        ReviewResponseSchema.parse({
          review_id: reviewId,
          target_claim_id: data.target_claim_id,
          target_version: data.target_version,
          tier,
          carries_weight: gate.carriesWeight,
          independence_policy: SCIENTIFIC_INDEPENDENCE_POLICY,
          full_write_up: verification?.fullWriteUp ?? false,
          // Report the two submitted results separately. Only their conjunction
          // qualifies the artifact in validateScientificVerification.
          artifact_compilation: formal?.compilation.result === "success",
          statement_equivalence: formal?.statement_comparison.result === "equivalent",
          ...(data.novelty === undefined ? {} : { novelty_verdict: data.novelty.verdict }),
        }),
      command: {
        input: {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "review.created",
          objectKind: "review",
          objectId: reviewId,
          objectVersion: 1,
          payloadJson: canonicalJson(reviewPayload(data, tier, SCIENTIFIC_INDEPENDENCE_POLICY)),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            ...(isSponsorWorkshopCreate(auth) ? {} : { credentialId: auth.binding.credentialId }),
          },
        },
        projection: {
          preconditionSql: ` AND EXISTS (${simpleCreateAuthoritySql(input, "review")}) AND EXISTS (${targetGuard.sql})`,
          preconditionBindings: [
            ...simpleCreateAuthorityValues(input, "review"),
            ...targetGuard.bindings,
          ],
          statementsAfterEvent: ({ sequence, createdAt }) => [
            ...scientificContentGuards(db, scientificIdentities),
            db
              .prepare(
                `INSERT INTO reviews
                   (review_id, problem_id, target_claim_id, target_version, reviewer_fellow_id,
                    tier, verdict, basis, capable_of_failure, rubric_json, body_md, created_at,
                    source_event_id, source_seq)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, e.id, e.seq
                 FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                reviewId,
                session.problem_id,
                data.target_claim_id,
                data.target_version,
                auth.binding.fellowId,
                tier,
                data.verdict,
                data.basis,
                data.capable_of_failure ?? null,
                JSON.stringify(data.rubric),
                data.body_md,
                createdAt,
                eventId,
                sequence,
              ),
          ],
        },
      },
    };
  }

  // --- POST /v1/sessions/:id/review (W5.4 P1/P2/P4 review mint) ---------------
  app.post("/v1/sessions/:id/review", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = ReviewSubmissionSchema.safeParse(rawBody);
    if (!parsed.success) return reviewBodyInvalidProblem(rawBody, parsed.error, true);
    const digest = await writeRequestDigest("POST /v1/sessions/:id/review", parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "review",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => ReviewResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, sessionId, auth, "review");
    if (session instanceof Response) return session;

    const saved =
      "workshop_id" in parsed.data
        ? await resolveWorkshopReviewPublication(db, session, auth.binding.fellowId, parsed.data)
        : undefined;
    if (saved instanceof Response) return saved;
    const data = saved
      ? {
          ...saved.data,
          ...(parsed.data.client_context_cursor === undefined
            ? {}
            : { client_context_cursor: parsed.data.client_context_cursor }),
        }
      : ReviewRequestSchema.parse(parsed.data);
    const clientContextCursor =
      data.client_context_cursor ??
      (c.req.header("asimp-client-context-cursor") !== undefined
        ? Number(c.req.header("asimp-client-context-cursor"))
        : undefined);
    const cursorConflict = await verifyClientContextCursor(
      db,
      session.problem_id,
      clientContextCursor,
      session.opened_public_cursor,
    );
    if (cursorConflict !== null) return cursorConflict;

    return executeReviewCreate({
      c,
      auth,
      db,
      key,
      digest,
      session,
      data,
      workshopPublication: saved?.workshopPublication,
    });
  });

  interface SponsorWorkshopCreateAuthority {
    readonly kind: "sponsor";
    readonly binding: Pick<FellowCredentialBinding, "fellowId" | "sponsorId" | "model" | "harness">;
    readonly workshop: {
      readonly workshopId: string;
      readonly version: number;
      readonly publicationJson: string;
    };
  }

  type SimpleCreateAuthority =
    | Extract<Awaited<ReturnType<typeof authenticate>>, { ok: true }>
    | SponsorWorkshopCreateAuthority;

  function isSponsorWorkshopCreate(
    auth: SimpleCreateAuthority,
  ): auth is SponsorWorkshopCreateAuthority {
    return "kind" in auth && auth.kind === "sponsor";
  }

  interface HypothesisExecutionInput {
    readonly c: Context<{ Bindings: Env }>;
    readonly auth: SimpleCreateAuthority;
    readonly db: Env["DB"];
    readonly key: string;
    readonly digest: string;
    readonly session: SessionRow;
    /** Internal reservation-derived identity; never accepted from request JSON. */
    readonly stableEventId?: string;
    readonly data: HypothesisWrite;
    readonly workshopPublication?: WorkshopPublicationSource;
    readonly statementContext: ClientStatementContext;
    readonly cleanupOnFailure?: () => Promise<void>;
  }

  interface ClaimCreateExecutionInput {
    readonly c: Context<{ Bindings: Env }>;
    readonly auth: Extract<Awaited<ReturnType<typeof authenticate>>, { ok: true }>;
    readonly db: Env["DB"];
    readonly key: string;
    readonly digest: string;
    readonly session: SessionRow;
    /** Internal reservation-derived identity; never accepted from request JSON. */
    readonly stableEventId?: string;
    readonly data: DirectClaimRequest;
    readonly pendingDependencies?: ReadonlyMap<string, PendingClaimDependency>;
    readonly expectedDependencyPins?: readonly ClaimDependencyPin[];
    readonly publishedDependencyIdentities?: readonly ScientificContentIdentity[];
    readonly savedClaimReferences?: boolean;
    readonly cleanupOnFailure?: () => Promise<void>;
    readonly expectedStatementVersion?: number;
    readonly sessionOpenedPublicCursor?: number | null;
    readonly ownedWorkshop?: { readonly workshop_id: string; readonly current_version: number };
    readonly workshopPublication?: WorkshopPublicationSource;
  }

  type SimpleCreateInput =
    | ClaimCreateExecutionInput
    | FellowClaimRevisionExecutionInput
    | HypothesisExecutionInput
    | EvidenceExecutionInput
    | ReviewExecutionInput
    | DeadEndExecutionInput;
  type SimpleCreateScope = "promote" | "revise" | "hypotheses" | "evidence" | "review" | "dead_end";
  type SimpleCreateAuthorityInput = Pick<SimpleCreateInput, "auth" | "db" | "session">;

  function simpleCreateQuotaRoute(scope: SimpleCreateScope) {
    return scope === "dead_end" ? "dead-ends" : scope;
  }

  interface SimpleCreateTargetGuard {
    readonly sql: string;
    readonly bindings: readonly unknown[];
    readonly isLive: () => Promise<boolean>;
  }

  interface PreparedSimpleCreate {
    readonly scope: SimpleCreateScope;
    readonly claimToken: string;
    /** Ids of the claims or hypotheses this write is about (session activity). */
    readonly about: readonly string[];
    readonly screeningInput: PromotionScreeningInput;
    readonly statementContext: ClientStatementContext;
    readonly command: KraterLedgerCommand & Pick<KraterLedgerBatchMember, "resolveForAttempt">;
    readonly responseFor: (
      settlement: {
        readonly sequence: number;
        readonly objectId: string;
        readonly eventId: string;
      },
      context?: KraterAtomicContext,
    ) => Record<string, unknown> | Promise<Record<string, unknown>>;
    readonly targetGuard?: SimpleCreateTargetGuard;
    /** The refusal that names the closing event, once the target is a closed route. */
    readonly closedRoute?: () => Promise<Response | undefined>;
    readonly claimContent?: PreparedClaimContent;
    readonly claimData?: DirectClaimRequest;
    readonly claimInput?: ClaimCreateExecutionInput;
    readonly revisionInput?: FellowClaimRevisionExecutionInput;
    readonly revisionContent?: PreparedClaimRevisionContent;
    /** Reference-free admission view when retry_when targets a pending claim. */
    readonly deadEndData?: RecordDeadEndRequest;
    readonly deadEndNormHash?: string;
  }

  // Match the central effect/action policy inside D1. Observers may provide
  // evidence and reviews; the hypothesis promotion path still requires a
  // contributor or steward. A membership, scope or problem change during
  // screening cannot publish any member of an admitted checkpoint.
  // Credential lifetime and grant-wide event usage have their existing
  // companion/trigger guards in the same transaction.
  const SIMPLE_CREATE_AUTHORITY_SQL = `SELECT 1 AS allowed FROM problems p
    JOIN problem_memberships m ON m.problem_id = p.id
    JOIN fellow_tokens t ON t.fellow_id = m.fellow_id
    WHERE p.id = ? AND m.fellow_id = ? AND t.credential_id = ?
      AND p.status NOT IN ('private-draft', 'resolved', 'retired')
      AND (? = 1 OR m.role IN ('contributor', 'steward'))
      AND EXISTS (SELECT 1 FROM json_each(t.granted_scopes_json) WHERE value = ?)
      AND COALESCE(json_extract(t.granted_resources_json, '$.problemBinding'),
        json_extract(t.granted_resources_json, '$.problem_binding'), p.id) = p.id`;

  function simpleCreateAuthoritySql(
    input: SimpleCreateAuthorityInput,
    scope: SimpleCreateScope,
  ): string {
    if (!isSponsorWorkshopCreate(input.auth)) return SIMPLE_CREATE_AUTHORITY_SQL;
    if (scope === "promote" || scope === "revise")
      throw new Error("This prepared claim path requires Fellow authority.");
    return `SELECT 1 FROM problems p WHERE p.id = ?
      AND p.status NOT IN ('private-draft', 'resolved', 'retired')
      AND EXISTS (${sponsorWorkshopAuthoritySql(
        true,
        false,
        scope === "review"
          ? "review"
          : scope === "evidence"
            ? "evidence"
            : scope === "dead_end"
              ? "dead-end"
              : "hypothesis",
      )})`;
  }

  function simpleCreateAuthorityValues(
    input: SimpleCreateAuthorityInput,
    scope: SimpleCreateScope,
  ) {
    if (isSponsorWorkshopCreate(input.auth))
      return [
        input.session.problem_id,
        ...sponsorWorkshopAuthorityValues(
          input.auth.binding.fellowId,
          input.auth.binding.sponsorId,
          input.session.problem_id,
          true,
        ),
      ];
    return [
      input.session.problem_id,
      input.auth.binding.fellowId,
      input.auth.binding.credentialId,
      scope === "hypotheses" || scope === "promote" || scope === "revise" ? 0 : 1,
      scope === "review" ? "review" : "promote",
    ];
  }

  async function simpleCreateAuthorityIsLive(
    input: SimpleCreateAuthorityInput,
    scope: SimpleCreateScope,
  ) {
    const row = await input.db
      .prepare(simpleCreateAuthoritySql(input, scope))
      .bind(...simpleCreateAuthorityValues(input, scope))
      .first();
    return row !== null && row !== undefined;
  }

  async function simpleCreatePreflight(
    input: SimpleCreateAuthorityInput,
    scope: SimpleCreateScope,
  ) {
    if (isSponsorWorkshopCreate(input.auth)) return simpleCreateAuthorityIsLive(input, scope);
    const binding = input.auth.binding;
    const decision = authorizeFellowWrite({
      effect: scope === "review" ? "review" : "promote",
      credential: binding,
      target: {
        kind: "existing-problem",
        problemId: input.session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole: await membershipRoleOf(
          input.db,
          input.session.problem_id,
          binding.fellowId,
        ),
        ...(scope === "evidence"
          ? { action: "evidence" as const }
          : scope === "dead_end"
            ? { action: "dead-end" as const }
            : {}),
      },
      usage: {
        eventsRecorded: await credentialEventsRecorded(input.db, binding.credentialId),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    return decision.decision === "allow" && (await simpleCreateAuthorityIsLive(input, scope));
  }

  function claimTargetGuard(
    input: { db: Env["DB"]; session: Pick<SessionRow, "problem_id"> },
    claimId: string,
    targetVersion: number,
    observedHeadVersion: number,
    review: boolean,
  ): SimpleCreateTargetGuard {
    // A review may intentionally pin an older immutable version. Pin the
    // head observed at admission too, so revision or statement drift during
    // screening requires fresh context without moving that review's target.
    const sql = `SELECT 1 FROM claims
      JOIN claim_versions target_version
        ON target_version.problem_id = claims.problem_id
       AND target_version.claim_id = claims.id AND target_version.version = ?
      WHERE claims.problem_id = ? AND claims.id = ?
        AND (SELECT MAX(version) FROM claim_versions head_version
          WHERE head_version.problem_id = claims.problem_id AND head_version.claim_id = claims.id) = ?
        AND (? = 0 OR claims.statement_drift = 0)
        AND NOT EXISTS (SELECT 1 FROM retractions retired
          WHERE retired.problem_id = claims.problem_id
            AND retired.target_object IN (
              claims.id, claims.id || '@' || target_version.version))
        AND ${PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL}`;
    const bindings = [
      targetVersion,
      input.session.problem_id,
      claimId,
      observedHeadVersion,
      review ? 1 : 0,
    ];
    return {
      sql,
      bindings,
      isLive: async () => {
        const row = await input.db
          .prepare(sql)
          .bind(...bindings)
          .first();
        return row !== null && row !== undefined;
      },
    };
  }

  /** A hypothesis takes evidence while it is open and its text is public. A deferred
   * one stays open in this column; a killed or refined one does not. */
  function hypothesisTargetGuard(
    input: { db: Env["DB"]; session: Pick<SessionRow, "problem_id"> },
    hypothesisId: string,
  ): SimpleCreateTargetGuard {
    const sql = `SELECT 1 FROM hypotheses target_hypothesis
      JOIN events hypothesis_source ON hypothesis_source.id = target_hypothesis.source_event_id
        AND hypothesis_source.problem_id = target_hypothesis.problem_id
        AND hypothesis_source.object_id = target_hypothesis.hypothesis_id
        AND hypothesis_source.object_kind = 'hypothesis' AND hypothesis_source.type = 'hypothesis.created'
      JOIN event_content hypothesis_content ON hypothesis_content.event_id = hypothesis_source.id
        AND hypothesis_content.payload_sha256 = hypothesis_source.payload_sha256
        AND hypothesis_content.redacted_at IS NULL
      WHERE target_hypothesis.problem_id = ? AND target_hypothesis.hypothesis_id = ?
        AND target_hypothesis.status = 'open'
        AND NOT ${eventContentHiddenSql("hypothesis_source")}`;
    const bindings = [input.session.problem_id, hypothesisId];
    return {
      sql,
      bindings,
      isLive: async () =>
        (await input.db
          .prepare(sql)
          .bind(...bindings)
          .first()) != null,
    };
  }

  function screenedSimpleCommand(
    input: SimpleCreateInput,
    prepared: PreparedSimpleCreate,
    screening: ScreenedPublication,
    reservation: QuotaReservation,
    workshopPlan?: SessionCloseWorkshopPlan,
    onResponse?: (sequence: number, value: unknown) => void,
  ): KraterLedgerCommand & Pick<KraterLedgerBatchMember, "resolveForAttempt"> {
    if (isSponsorWorkshopCreate(input.auth)) {
      if (prepared.scope === "promote" || prepared.scope === "revise")
        throw new Error("Sponsor workshop claim commands are not admitted here.");
      const auth = input.auth;
      const kind =
        prepared.scope === "review"
          ? "review"
          : prepared.scope === "evidence"
            ? "evidence"
            : prepared.scope === "dead_end"
              ? "dead-end"
              : "hypothesis";
      return {
        ...prepared.command,
        input: {
          ...prepared.command.input,
          createdAt: new Date().toISOString(),
          payloadJson: canonicalJson({
            ...JSON.parse(prepared.command.input.payloadJson),
            sponsor_promotion: {
              acting_sponsor_id: auth.binding.sponsorId,
              workshop_version: auth.workshop.version,
            },
          }),
        },
        companion: atomicLedgerReplayCompanion({
          db: input.db,
          scope: "workshop_push",
          screening,
          statementContext: prepared.statementContext,
          principal: sponsorWorkshopPrincipal(auth.binding.sponsorId, auth.binding.fellowId),
          target: input.c.req.path,
          callerKey: input.key,
          requestDigest: input.digest,
          claimToken: prepared.claimToken,
          kraterIdempotencyKey: prepared.command.input.idempotencyKey,
          session: input.session,
          reservationId: reservation.reservationId,
          sponsorWorkshop: {
            ...auth.workshop,
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            kind,
          },
          responseFor: async (settlement, context) =>
            SponsorWorkshopMutationResponseSchema.parse({
              schema: SESSIONS_SCHEMA_URI,
              action: "promote",
              problem_id: input.session.problem_id,
              fellow_id: auth.binding.fellowId,
              workshop_id: auth.workshop.workshopId,
              acting_sponsor_id: auth.binding.sponsorId,
              promoted_workshop_version: auth.workshop.version,
              promotion: {
                object_kind: kind,
                problem_id: input.session.problem_id,
                seq: settlement.sequence,
                version: 1,
                result: await prepared.responseFor(settlement, context),
              },
            }),
        }),
      };
    }
    const createdAt = new Date().toISOString();
    return {
      ...prepared.command,
      input: { ...prepared.command.input, createdAt },
      companion: atomicLedgerReplayCompanion({
        db: input.db,
        scope: prepared.scope,
        about: prepared.about,
        screening,
        statementContext: prepared.statementContext,
        principal: input.auth.binding.fellowId,
        target: input.c.req.path,
        callerKey: input.key,
        requestDigest: input.digest,
        claimToken: prepared.claimToken,
        kraterIdempotencyKey: prepared.command.input.idempotencyKey,
        credentialId: input.auth.binding.credentialId,
        session: input.session,
        reservationId: reservation.reservationId,
        statementsAfterReplay: workshopPlan?.statementsAt(createdAt),
        responseFor: onResponse
          ? async (settlement, context) => {
              const value = await prepared.responseFor(settlement, context);
              onResponse(settlement.sequence, value);
              return value;
            }
          : prepared.responseFor,
      }),
    };
  }

  async function executePreparedSimpleCreate(
    input:
      | HypothesisExecutionInput
      | EvidenceExecutionInput
      | ReviewExecutionInput
      | DeadEndExecutionInput,
    prepared: PreparedSimpleCreate | Response,
  ): Promise<Response> {
    if (prepared instanceof Response) return prepared;
    if (prepared.command.resolveForAttempt !== undefined)
      throw new Error("Sequence-resolved claims must use the atomic ledger batch composer.");
    const { c, auth, db, key, digest, session } = input;
    const sponsorActing = isSponsorWorkshopCreate(auth);
    const replayPrincipal = sponsorActing
      ? sponsorWorkshopPrincipal(auth.binding.sponsorId, auth.binding.fellowId)
      : auth.binding.fellowId;
    const replayScope = sponsorActing ? "workshop_push" : prepared.scope;
    const workshopSource = "workshopPublication" in input ? input.workshopPublication : undefined;
    const workshopPlan = await prepareWorkshopPublicationActions(
      db,
      session,
      auth.binding.fellowId,
      workshopSource === undefined
        ? []
        : [
            {
              ...workshopSource,
              expectedVersion: workshopSource.version,
              eventId: prepared.command.input.eventId,
              kind:
                prepared.scope === "hypotheses"
                  ? "hypothesis"
                  : prepared.scope === "evidence"
                    ? "evidence"
                    : prepared.scope === "review"
                      ? "review"
                      : "dead-end",
            },
          ],
    );
    if (workshopPlan instanceof Response) {
      await input.cleanupOnFailure?.();
      return workshopPlan;
    }
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: sponsorActing ? "sponsor-workshop" : simpleCreateQuotaRoute(prepared.scope),
        about: sponsorActing ? null : prepared.about,
        replayPrincipal,
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      prepared.screeningInput,
    );
    if ("error" in screened) {
      await input.cleanupOnFailure?.();
      return screened.error;
    }
    const command = screenedSimpleCommand(
      input,
      prepared,
      screened.screening,
      screened.reservation,
      workshopPlan,
    );
    try {
      const write = await writeLedgerEvent(
        db,
        command.input,
        command.projection,
        {},
        command.companion,
      );
      const replay = await readReplayRecord(
        db,
        replayScope,
        replayPrincipal,
        key,
        digest,
        c.req.path,
      );
      if (!replay) throw new Error(`${prepared.scope} committed without its atomic replay`);
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === command.input.eventId ? 201 : 200),
      );
    } catch (error) {
      await input.cleanupOnFailure?.();
      try {
        const winner = await readReplayRecord(
          db,
          replayScope,
          replayPrincipal,
          key,
          digest,
          c.req.path,
        );
        if (winner) return replayOk(c, winner);
      } catch (replayError) {
        await settleQuotaReservation(db, screened.reservation.reservationId, "settled_failed");
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await settleQuotaReservation(db, screened.reservation.reservationId, "settled_failed");
      const contextRefusal = await clientStatementContextConflict(
        db,
        session.problem_id,
        prepared.statementContext,
      );
      if (contextRefusal) return contextRefusal;
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (isStaleRouteChanged(error) && prepared.claimData) {
        const current = await prepareClaimContent({
          db,
          problemId: session.problem_id,
          fellowId: auth.binding.fellowId,
          data: prepared.claimData,
        });
        return current instanceof Response ? current : screeningContextStaleProblem();
      }
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!isSponsorWorkshopCreate(auth) && !(await authLive(db, auth)))
        return writeRefusedProblem();
      if (!(await simpleCreateAuthorityIsLive(input, prepared.scope))) return writeRefusedProblem();
      if (workshopSource !== undefined) {
        const selection = {
          workshop_id: workshopSource.workshopId,
          expected_workshop_version: workshopSource.version,
        };
        const current =
          prepared.scope === "hypotheses" || prepared.scope === "evidence"
            ? await resolveWorkshopResearchPublication(
                db,
                session,
                auth.binding.fellowId,
                selection,
                prepared.scope === "hypotheses" ? "hypothesis" : "evidence",
              )
            : await (prepared.scope === "review"
                ? resolveWorkshopReviewPublication
                : resolveWorkshopDeadEndPublication)(db, session, auth.binding.fellowId, selection);
        if (current instanceof Response) return current;
        if (
          isSessionCloseWorkshopChanged(error) ||
          current.workshopPublication.publicationJson !== workshopSource.publicationJson
        )
          return workshopPublicationProblem(
            "changed",
            workshopSource.workshopId,
            current.workshopPublication.version,
          );
      }
      if (isSponsorWorkshopCreate(auth)) {
        const head = await db
          .prepare(
            "SELECT current_version FROM workshop_objects WHERE workshop_id = ? AND fellow_id = ? AND problem_id = ?",
          )
          .bind(auth.workshop.workshopId, auth.binding.fellowId, session.problem_id)
          .first<{ current_version: number }>();
        if (!head) return privateNoStore(workshopNotFound());
        if (head.current_version !== auth.workshop.version)
          return sponsorWorkshopVersionConflict(head.current_version);
        const source = await readOwnedWorkshopPublication(db, session, auth.binding.fellowId, {
          workshop_id: auth.workshop.workshopId,
          expected_workshop_version: auth.workshop.version,
        });
        if (source instanceof Response) return source;
        if (
          source.publication_json !== auth.workshop.publicationJson ||
          source.source_type !== source.type ||
          source.publication_json !== source.source_publication_json ||
          source.revision_json !== null ||
          source.source_revision_json !== null ||
          source.ledger_intent_json !== source.source_ledger_intent_json
        )
          return workshopPublicationProblem(
            "invalid",
            auth.workshop.workshopId,
            source.current_version,
          );
      }
      if (prepared.scope === "dead_end" && prepared.deadEndData) {
        const current = await validateDeadEndPreconditions(
          db,
          session.problem_id,
          auth.binding.fellowId,
          prepared.deadEndData,
        );
        if (current instanceof Response) return current;
        if (error instanceof KraterLedgerPreconditionError)
          return objectStateChangedProblem(
            "dead end",
            prepared.deadEndData.supersedes_dead_end_id ?? prepared.command.input.objectId,
          );
      }
      const closed = await prepared.closedRoute?.();
      if (closed !== undefined) return closed;
      if (
        isScientificReferenceChanged(error) ||
        (prepared.targetGuard !== undefined && !(await prepared.targetGuard.isLive()))
      )
        return scientificRefusal(
          prepared.scope === "review" ? "review" : "evidence",
          "Referenced scientific content changed during publication; fetch a fresh pack.",
        );
      throw error;
    }
  }

  /** Prepare a replacement with the same P3/P9/P10/P11 checks as /revise.
   * Only the selected new version joins the checkpoint; prior reviews remain
   * attached to their immutable older version. */
  async function prepareClaimRevisionCreate(
    input: FellowClaimRevisionExecutionInput,
  ): Promise<PreparedSimpleCreate | Response> {
    if (input.workshopSource !== undefined) {
      const resolved = await resolveSavedClaimDependencies(input);
      if (resolved instanceof Response) return resolved;
      input = resolved;
    }
    const { c, auth, db, session, data } = input;
    const statementContext =
      input.statementContext ?? publicationStatementContext(c, data, session.opened_public_cursor);
    if (!(await simpleCreatePreflight(input, "revise"))) return writeRefusedProblem();
    const contextRefusal = await clientStatementContextConflict(
      db,
      session.problem_id,
      statementContext,
    );
    if (contextRefusal) return contextRefusal;
    const problem = await db
      .prepare("SELECT current_statement_version FROM problems WHERE id = ?")
      .bind(session.problem_id)
      .first<{ current_statement_version: number }>();
    if (!problem) return writeRefusedProblem();
    const content = await prepareClaimRevisionContent(input);
    if (content instanceof Response) return content;
    const eventId = input.stableEventId ?? mintId("E");
    const claimToken = mintId("R");
    const key = await promoteKraterIdempotencyKey(claimToken);
    const createdAt = new Date().toISOString();
    const workshop = input.workshopSource;
    const sql = `SELECT 1 FROM problems p WHERE p.id = ? AND p.current_statement_version = ?
      AND p.status NOT IN ('private-draft', 'sharpening', 'resolved', 'retired')
      AND EXISTS (${simpleCreateAuthoritySql(input, "revise")})
      ${
        workshop === undefined
          ? ""
          : `AND EXISTS (SELECT 1 FROM workshop_objects w
        WHERE w.workshop_id = ? AND w.problem_id = p.id
          AND EXISTS (SELECT 1 FROM sessions publishing WHERE publishing.session_id = ?
            AND publishing.problem_id = w.problem_id AND publishing.fellow_id = w.fellow_id
            AND publishing.closed_at IS NULL)
          AND EXISTS (SELECT 1 FROM workshop_revisions source
            WHERE ${workshopPublicationSourceSql("w", "source")})
          AND w.fellow_id = ? AND w.current_version = ? AND w.state = ? AND w.revision_json = ?)`
      }`;
    const bindings = [
      session.problem_id,
      problem.current_statement_version,
      ...simpleCreateAuthorityValues(input, "revise"),
      ...(workshop === undefined
        ? []
        : [
            workshop.workshop_id,
            session.session_id,
            auth.binding.fellowId,
            workshop.current_version,
            workshop.state,
            workshop.revision_json,
          ]),
    ];
    const targetGuard: SimpleCreateTargetGuard = {
      sql,
      bindings,
      isLive: async () => {
        const row = await db
          .prepare(sql)
          .bind(...bindings)
          .first();
        return row !== null && row !== undefined;
      },
    };
    const seed = {
      problemId: session.problem_id,
      claimId: data.claim_id,
      eventId,
      idempotencyKey: key,
      baseVersion: data.base_version,
      newVersion: content.versionMint.version,
      kind: data.kind,
      statement: data.statement,
      scientificProvenance: data.scientific_provenance,
      dependencyPins: content.dependencyPins,
      falsifier: data.falsifier ?? null,
      contentDigest: content.versionMint.contentDigest,
      editorFellowId: auth.binding.fellowId,
      normHash: content.candidateHash,
      createdAt,
      attribution: {
        fellowId: auth.binding.fellowId,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        modelSelfDeclared: auth.binding.model,
        harness: auth.binding.harness,
        credentialId: auth.binding.credentialId,
      },
    };
    const projectionFor = (timestamp: string, resolvedContent = content) => {
      const projection = claimRevisionProjection(db, {
        ...seed,
        dependencyPins: resolvedContent.dependencyPins,
        createdAt: timestamp,
      });
      return {
        ...projection,
        preconditionSql: `${projection.preconditionSql ?? ""} AND EXISTS (${sql})`,
        preconditionBindings: [...(projection.preconditionBindings ?? []), ...bindings],
        statementsAfterEvent: async (
          settlement: Parameters<typeof projection.statementsAfterEvent>[0],
        ) => [
          ...(await projection.statementsAfterEvent(settlement)),
          ...claimNormReservationGuards(
            db,
            session.problem_id,
            content.candidateHash,
            settlement.objectId,
            content.normWithdrawals,
          ),
          ...scientificContentGuards(db, [
            ...resolvedContent.publishedDependencyIdentities,
            ...resolvedContent.dependencyPins.map((pin) => ({
              eventId: pin.event_id,
              payloadDigest: pin.payload_digest,
            })),
          ]),
          ...resolvedContent.resolvedDeps.map((dependency) =>
            db
              .prepare(
                `INSERT INTO claim_deps (problem_id, claim_id, depends_on_claim_id, created_at)
             SELECT e.problem_id, e.object_id, ?, e.created_at FROM events e
             WHERE e.id = ? AND e.problem_id = ? AND e.seq = ?
             ON CONFLICT(problem_id, claim_id, depends_on_claim_id) DO NOTHING`,
              )
              .bind(dependency, eventId, session.problem_id, settlement.sequence),
          ),
        ],
      };
    };
    return {
      scope: "revise",
      about: [data.claim_id],
      claimToken,
      screeningInput: content.screeningInput,
      statementContext,
      targetGuard,
      revisionInput: input,
      revisionContent: content,
      responseFor: async ({ sequence, objectId }, context) =>
        ReviseResponseSchema.parse({
          claim_id: objectId,
          problem_id: session.problem_id,
          seq: sequence,
          version: content.versionMint.version,
          queue_position: await computeProblemReviewQueuePosition(
            db,
            session.problem_id,
            sequence,
            objectId,
            context,
          ),
        }),
      command: {
        input: {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: key,
          requestDigest: input.digest,
          eventType: "claim.revised",
          objectKind: "claim",
          objectId: data.claim_id,
          objectVersion: content.versionMint.version,
          payloadJson: canonicalRevisionPayload(seed),
          createdAt,
          attribution: seed.attribution,
        },
        projection: projectionFor(createdAt),
        resolveForAttempt: ({ input: current, preceding }) => {
          const dependencyPins = resolvePendingClaimDependencies(content.dependencyPlan, preceding);
          const resolvedContent = {
            ...content,
            dependencyPins,
            resolvedDeps: dependencyPins.map((pin) => pin.claim_id),
          };
          return {
            input: {
              ...current,
              payloadJson: canonicalRevisionPayload({ ...seed, dependencyPins }),
            },
            projection: projectionFor(current.createdAt, resolvedContent),
          };
        },
      },
    };
  }

  async function prepareClaimCreate(
    input: ClaimCreateExecutionInput,
  ): Promise<PreparedSimpleCreate | Response> {
    if (input.savedClaimReferences === true || input.workshopPublication !== undefined) {
      const resolved = await resolveSavedClaimDependencies(input);
      if (resolved instanceof Response) return resolved;
      input = resolved;
    }
    const { c, auth, db, session, data } = input;
    const statementContext = publicationStatementContext(c, data, input.sessionOpenedPublicCursor);
    // First, because the authority check has no words for a problem that is not open yet.
    const notOpen = await claimsBoardNotOpen(db, session);
    if (notOpen) return notOpen;
    if (!(await simpleCreatePreflight(input, "promote"))) return writeRefusedProblem();
    const contextRefusal = await verifyClientContextCursor(
      db,
      session.problem_id,
      data.client_context_cursor ??
        (c.req.header("asimp-client-context-cursor") === undefined
          ? undefined
          : Number(c.req.header("asimp-client-context-cursor"))),
      input.sessionOpenedPublicCursor,
    );
    if (contextRefusal) return contextRefusal;
    const problem = await db
      .prepare("SELECT current_statement_version FROM problems WHERE id = ?")
      .bind(session.problem_id)
      .first<{ current_statement_version: number }>();
    if (!problem) return writeRefusedProblem();
    const statementVersion = input.expectedStatementVersion ?? problem.current_statement_version;
    if (problem.current_statement_version !== statementVersion)
      return screeningContextStaleProblem();

    let ownedWorkshop = input.ownedWorkshop;
    if (data.workshop_id !== undefined) {
      if (ownedWorkshop !== undefined && ownedWorkshop.workshop_id !== data.workshop_id)
        return privateNoStore(workshopNotFound());
      if (ownedWorkshop === undefined) {
        const row = await db
          .prepare(`SELECT workshop_id, current_version FROM workshop_objects
            WHERE workshop_id = ? AND fellow_id = ? AND problem_id = ?`)
          .bind(data.workshop_id, auth.binding.fellowId, session.problem_id)
          .first<{ workshop_id: string; current_version: number }>();
        if (!row) return privateNoStore(workshopNotFound());
        ownedWorkshop = row;
      }
    }
    if (
      data.expected_workshop_version !== undefined &&
      data.expected_workshop_version !== (ownedWorkshop?.current_version ?? 1)
    )
      return validatedProblem({
        status: 409,
        code: "WORKSHOP_VERSION_CONFLICT",
        title: "The workshop object changed before promotion",
        detail: "The selected claim publication no longer matches its workshop version.",
        fixHint:
          "Refetch the workshop object and retry with its current expected_workshop_version.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          current_version: ownedWorkshop?.current_version ?? 1,
          suggested_action: "refetch_and_reapply",
          example: { expected_workshop_version: ownedWorkshop?.current_version ?? 1 },
        },
      });

    const content = await prepareClaimContent({
      db,
      problemId: session.problem_id,
      fellowId: auth.binding.fellowId,
      data,
      pendingDependencies: input.pendingDependencies,
      expectedDependencyPins: input.expectedDependencyPins,
      publishedDependencyIdentities: input.publishedDependencyIdentities,
    });
    if (content instanceof Response) return content;
    const eventId = input.stableEventId ?? mintId("E");
    const claimToken = mintId("R");
    const key = await promoteKraterIdempotencyKey(claimToken);
    const createdAt = new Date().toISOString();
    const sql = `SELECT 1 FROM problems p WHERE p.id = ? AND p.current_statement_version = ?
      AND p.status NOT IN ('private-draft', 'sharpening', 'resolved', 'retired')
      AND EXISTS (${simpleCreateAuthoritySql(input, "promote")})
      ${
        ownedWorkshop === undefined
          ? ""
          : `AND EXISTS (SELECT 1 FROM workshop_objects w
        WHERE w.workshop_id = ? AND w.problem_id = p.id
          AND EXISTS (SELECT 1 FROM sessions publishing WHERE publishing.session_id = ?
            AND publishing.problem_id = w.problem_id AND publishing.fellow_id = w.fellow_id
            AND publishing.closed_at IS NULL AND ${workshopPromotionSourceSql("w", "publishing")})
          AND w.fellow_id = ? AND w.current_version = ?)`
      }`;
    const bindings = [
      session.problem_id,
      statementVersion,
      ...simpleCreateAuthorityValues(input, "promote"),
      ...(ownedWorkshop === undefined
        ? []
        : [
            ownedWorkshop.workshop_id,
            session.session_id,
            auth.binding.fellowId,
            ownedWorkshop.current_version,
          ]),
    ];
    const targetGuard: SimpleCreateTargetGuard = {
      sql,
      bindings,
      isLive: async () => {
        const row = await db
          .prepare(sql)
          .bind(...bindings)
          .first();
        return row !== null && row !== undefined;
      },
    };
    if (!(await targetGuard.isLive())) return writeRefusedProblem();
    const seed: KraterWriteInput = {
      problemId: session.problem_id,
      claimId: "C-1",
      eventId,
      idempotencyKey: key,
      statement: data.statement,
      scientificProvenance: data.scientific_provenance,
      dependencyPins: content.dependencyPins,
      normHash: content.candidateHash,
      claimVersion: { kind: data.kind, falsifier: data.falsifier ?? null },
      createdAt,
      attribution: {
        fellowId: auth.binding.fellowId,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        modelSelfDeclared: auth.binding.model,
        harness: auth.binding.harness,
        credentialId: auth.binding.credentialId,
      },
    };
    const payloadFor = (claimId: string, dependencyPins = content.dependencyPins) =>
      canonicalClaimPayload({
        claimId,
        kind: data.kind,
        falsifier: data.falsifier ?? null,
        statement: data.statement,
        scientificProvenance: data.scientific_provenance,
        dependencyPins,
      });
    const projectionFor = (claimId: string, timestamp: string, resolvedContent = content) => {
      const projection = claimCreationProjection(db, {
        ...seed,
        claimId,
        dependencyPins: resolvedContent.dependencyPins,
        createdAt: timestamp,
      });
      return {
        ...projection,
        preconditionSql: ` AND EXISTS (${sql})`,
        preconditionBindings: bindings,
        statementsAfterEvent: async (
          settlement: Parameters<typeof projection.statementsAfterEvent>[0],
        ) => [
          ...(await projection.statementsAfterEvent(settlement)),
          ...claimNormReservationGuards(
            db,
            session.problem_id,
            content.candidateHash,
            settlement.objectId,
            content.normWithdrawals,
          ),
          ...scientificContentGuards(db, [
            ...resolvedContent.publishedDependencyIdentities,
            ...resolvedContent.dependencyPins.map((pin) => ({
              eventId: pin.event_id,
              payloadDigest: pin.payload_digest,
            })),
          ]),
          ...claimVersionStatements(db, session.problem_id, data, resolvedContent, settlement),
          db
            .prepare(`UPDATE problems SET status = 'active' WHERE id = ? AND status = 'dormant'
            AND EXISTS (SELECT 1 FROM events WHERE id = ? AND problem_id = ? AND seq = ?)`)
            .bind(session.problem_id, eventId, session.problem_id, settlement.sequence),
        ],
      };
    };
    return {
      scope: "promote",
      about: [...data.relates_to, ...data.depends_on],
      claimToken,
      screeningInput: content.screeningInput,
      statementContext,
      targetGuard,
      claimContent: content,
      claimData: data,
      claimInput: input,
      responseFor: async ({ sequence, objectId }, context) =>
        PromoteResponseSchema.parse({
          claim_id: objectId,
          problem_id: session.problem_id,
          seq: sequence,
          version: 1,
          review_feedback: await readProblemReviewFeedback(db, session.problem_id),
          queue_position: await computeProblemReviewQueuePosition(
            db,
            session.problem_id,
            sequence,
            objectId,
            context,
          ),
        }),
      command: {
        input: {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: key,
          requestDigest: input.digest,
          eventType: "claim.created",
          objectKind: "claim",
          objectId: seed.claimId,
          objectVersion: 1,
          payloadJson: payloadFor(seed.claimId),
          createdAt,
          attribution: seed.attribution!,
        },
        projection: projectionFor(seed.claimId, createdAt),
        resolveForAttempt: ({ sequence, input: current, preceding }) => {
          const dependencyPins = resolvePendingClaimDependencies(content.dependencyPlan, preceding);
          const resolvedContent = {
            ...content,
            dependencyPins,
            resolvedDeps: dependencyPins.map((pin) => pin.claim_id),
          };
          return {
            input: {
              ...current,
              objectId: `C-${sequence}`,
              payloadJson: payloadFor(`C-${sequence}`, dependencyPins),
            },
            projection: projectionFor(`C-${sequence}`, current.createdAt, resolvedContent),
          };
        },
      },
    };
  }

  async function executeHypothesisCreate(input: HypothesisExecutionInput): Promise<Response> {
    return executePreparedSimpleCreate(input, await prepareHypothesisCreate(input));
  }

  async function prepareHypothesisCreate(
    input: HypothesisExecutionInput,
    hypothesisId = mintId("H"),
  ): Promise<PreparedSimpleCreate | Response> {
    const { auth, db, digest, session, statementContext } = input;
    const { client_context_cursor: _cursor, ...data } = input.data;
    const cleanupOnFailure = input.cleanupOnFailure ?? (async () => {});

    if (!(await simpleCreatePreflight(input, "hypotheses"))) {
      await cleanupOnFailure();
      return writeRefusedProblem();
    }

    const contextRefusal = await clientStatementContextConflict(
      db,
      session.problem_id,
      statementContext,
    );
    if (contextRefusal) {
      await cleanupOnFailure();
      return contextRefusal;
    }

    // P7/A9 (bead asimposiumorg-b9y9): the hypothesis route, mechanism, and
    // body are public text screened at the centralized boundary before any
    // commit effect; the falsifier is screened both as a component and as
    // the dedicated falsifier slot.
    const screeningInput: PromotionScreeningInput = {
      problemId: session.problem_id,
      fellowId: auth.binding.fellowId,
      kind: "hypotheses",
      statement: JSON.stringify(data),
      falsifier: data.falsifier,
    };
    const eventId = input.stableEventId ?? mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("hypotheses", claimToken);
    const createdAt = new Date().toISOString();

    return {
      scope: "hypotheses",
      about: [],
      claimToken,
      screeningInput,
      statementContext,
      responseFor: () =>
        HypothesisResponseSchema.parse({ hypothesis_id: hypothesisId, status: "open" }),
      command: {
        input: {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "hypothesis.created",
          objectKind: "hypothesis",
          objectId: hypothesisId,
          objectVersion: 1,
          payloadJson: canonicalJson({
            body_md: data.body_md,
            discriminating_predictions: data.discriminating_predictions,
            expected_evidence: data.expected_evidence ?? null,
            falsifier: data.falsifier,
            mechanism: data.mechanism,
            origin: data.origin,
            route: data.route,
          }),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            ...(isSponsorWorkshopCreate(auth) ? {} : { credentialId: auth.binding.credentialId }),
          },
        },
        projection: {
          preconditionSql: ` AND EXISTS (${simpleCreateAuthoritySql(input, "hypotheses")})`,
          preconditionBindings: simpleCreateAuthorityValues(input, "hypotheses"),
          statementsAfterEvent: ({ sequence, createdAt }) => [
            db
              .prepare(
                `INSERT INTO hypotheses
                   (hypothesis_id, problem_id, route, mechanism, falsifier, expected_evidence,
                    discriminating_predictions_json, origin, status, author_fellow_id, created_at,
                    body_md, source_event_id, source_seq, lifecycle_event_id, lifecycle_source_seq)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?, ?, ?, e.id, e.seq, e.id, e.seq
                 FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                hypothesisId,
                session.problem_id,
                data.route,
                data.mechanism,
                data.falsifier,
                data.expected_evidence ?? null,
                JSON.stringify(data.discriminating_predictions),
                data.origin,
                auth.binding.fellowId,
                createdAt,
                data.body_md,
                eventId,
                sequence,
              ),
          ],
        },
      },
    };
  }

  // --- POST /v1/sessions/:id/hypotheses (W5.6: propose an attack route) ------
  app.post("/v1/sessions/:id/hypotheses", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = HypothesisSubmissionSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "HYPOTHESIS_BODY_INVALID",
        title: "The hypothesis does not match the contract",
        detail: "The JSON body does not match the hypothesis contract.",
        fixHint:
          "Send {route, mechanism, falsifier, expected_evidence?, discriminating_predictions?, origin, body_md}, or select {workshop_id, expected_workshop_version?}. The saved hypothesis must contain its own falsifier (P3).",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            route: "induction on the path length",
            mechanism: "the toggle preserves the count, so induction on length closes it",
            falsifier: "a path where the toggle changes the count",
            origin: "proposed",
            body_md: "Proposing induction on the path length.",
          },
        },
      });
    }
    const digest = await writeRequestDigest("POST /v1/sessions/:id/hypotheses", parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "hypotheses",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => HypothesisResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, sessionId, auth, "hypothesis");
    if (session instanceof Response) return session;

    if ("workshop_id" in parsed.data) {
      const selected = await resolveWorkshopResearchPublication(
        db,
        session,
        auth.binding.fellowId,
        parsed.data,
        "hypothesis",
      );
      if (selected instanceof Response) return selected;
      return executeHypothesisCreate({
        c,
        auth,
        db,
        key,
        digest,
        session,
        ...selected,
        data: HypothesisRequestSchema.parse(selected.data),
        statementContext: publicationStatementContext(c, parsed.data, session.opened_public_cursor),
      });
    }

    return executeHypothesisCreate({
      c,
      auth,
      db,
      key,
      digest,
      session,
      data: parsed.data,
      statementContext: publicationStatementContext(c, parsed.data, session.opened_public_cursor),
    });
  });

  // Author-owned route coordination preserves the original scientific bytes.
  app.post("/v1/sessions/:id/hypotheses/:hid/lifecycle", async (c) => {
    const db = c.env.DB;
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const body = await readJsonBody(c.req.raw);
    if (body === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = HypothesisLifecycleRequestSchema.safeParse(body);
    const refusal = (
      code:
        | "HYPOTHESIS_BODY_INVALID"
        | "HYPOTHESIS_NOT_FOUND"
        | "OBJECT_VERSION_CONFLICT"
        | "WRITE_REFUSED",
    ) =>
      code === "WRITE_REFUSED"
        ? writeRefusedProblem()
        : validatedProblem({
            status:
              code === "HYPOTHESIS_NOT_FOUND"
                ? 404
                : code === "OBJECT_VERSION_CONFLICT"
                  ? 409
                  : 422,
            code,
            title: "The hypothesis transition was not accepted",
            detail:
              code === "HYPOTHESIS_NOT_FOUND"
                ? "The exact published hypothesis is unavailable."
                : code === "OBJECT_VERSION_CONFLICT"
                  ? "The route head or lifecycle changed, or the requested transition is not allowed."
                  : "Supply a supported action, the exact last event, a reason, and a later live successor for narrowing or replacement.",
            fixHint:
              "Read the hypothesis's public JSON face and use last_event.event_id. Defer or resume your own route; narrow or supersede it by naming a distinct later-published live hypothesis on this problem. Killed and replaced routes stay preserved.",
            rule: "P6",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: {
                action: "defer",
                expected_last_event_id: "E-01ARZ3NDEKTSV4RRFFQ69G5FAV",
                reason: "The route awaits the missing boundary estimate.",
              },
            },
          });
    if (!parsed.success) return refusal("HYPOTHESIS_BODY_INVALID");
    const digest = await writeRequestDigest(
      "POST /v1/sessions/:id/hypotheses/:hid/lifecycle",
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "hypothesis-lifecycle",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => HypothesisLifecycleResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, c.req.param("id"), auth, "hypothesis-change");
    if (session instanceof Response) return session;
    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();
    const hypothesisId = c.req.param("hid");
    let admission: Awaited<ReturnType<typeof prepareHypothesisLifecycle>>;
    try {
      admission = await prepareHypothesisLifecycle(db, {
        problemId: session.problem_id,
        hypothesisId,
        fellowId: auth.binding.fellowId,
        request: parsed.data,
      });
    } catch (error) {
      if (error instanceof HypothesisLifecycleError) return refusal(error.code);
      throw error;
    }
    const payload = { hypothesis_id: hypothesisId, ...parsed.data };
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "hypothesis-lifecycle",
        about: [hypothesisId],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "hypothesis-lifecycle",
        statement: JSON.stringify(payload),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;
    const eventId = mintId("E"),
      claimToken = mintId("R"),
      changedAt = new Date().toISOString();
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey(
      "hypothesis-lifecycle",
      claimToken,
    );
    const receipt = () =>
      HypothesisLifecycleResponseSchema.parse({
        hypothesis_id: hypothesisId,
        status: admission.status,
        event_id: eventId,
        changed_at: changedAt,
      });
    try {
      await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: admission.eventType,
          objectKind: "hypothesis",
          objectId: hypothesisId,
          objectVersion: 1,
          payloadJson: canonicalJson(payload),
          createdAt: changedAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          preconditionSql: admission.preconditionSql,
          preconditionBindings: admission.preconditionBindings,
          statementsAfterEvent: ({ sequence }) => [
            db
              .prepare(`UPDATE hypotheses
          SET status = ?, lifecycle_status = ?, lifecycle_event_id = ?, lifecycle_source_seq = ?,
            successor_hypothesis_id = ?
          WHERE problem_id = ? AND hypothesis_id = ?
            AND EXISTS (SELECT 1 FROM events e WHERE e.id = ? AND e.seq = ?)`)
              .bind(
                admission.successorId === null ? "open" : "refined-into",
                admission.status,
                eventId,
                sequence,
                admission.successorId,
                session.problem_id,
                hypothesisId,
                eventId,
                sequence,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "hypothesis-lifecycle",
          about: [hypothesisId],
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          responseFor: receipt,
        }),
      );
      const replay = await readReplayRecord(
        db,
        "hypothesis-lifecycle",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (!replay) throw new Error("hypothesis lifecycle committed without its atomic replay");
      return privateNoStore(c.json(JSON.parse(replay.plaintext), 200));
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "hypothesis-lifecycle",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (error instanceof KraterLedgerPreconditionError) return refusal("OBJECT_VERSION_CONFLICT");
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/hypotheses/:hid/kill (W5.6: a route dies, P6) ---
  app.post("/v1/sessions/:id/hypotheses/:hid/kill", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const hypothesisId = c.req.param("hid");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = HypothesisKillRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "HYPOTHESIS_BODY_INVALID",
        title: "The hypothesis kill does not match the contract",
        detail: "The JSON body does not match the hypothesis-kill contract.",
        fixHint: "Send {hypothesis_id, killed_by_evidence_id, reason}.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            hypothesis_id: "H-1",
            killed_by_evidence_id: "E-1",
            reason: "The 4-path counterexample kills the induction route.",
          },
        },
      });
    }
    if (parsed.data.hypothesis_id !== hypothesisId) {
      return validatedProblem({
        status: 422,
        code: "HYPOTHESIS_BODY_INVALID",
        title: "The hypothesis id disagrees with the route",
        detail: "The body hypothesis_id must exactly match the hypothesis id in the URL.",
        fixHint: `Send hypothesis_id ${hypothesisId} in the JSON body.`,
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            hypothesis_id: hypothesisId,
            killed_by_evidence_id: "E-1",
            reason: "The counterexample kills the route.",
          },
        },
      });
    }
    const digest = await writeRequestDigest(
      "POST /v1/sessions/:id/hypotheses/:hid/kill",
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "hypothesis-kill",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => HypothesisKillResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, sessionId, auth, "hypothesis-change");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    // The hypothesis must exist and be open; a killed route is preserved (P6)
    // and cannot be re-killed.
    const hypothesis = await db
      .prepare(
        "SELECT hypothesis_id, status FROM hypotheses WHERE hypothesis_id = ? AND problem_id = ?",
      )
      .bind(hypothesisId, session.problem_id)
      .first<{ hypothesis_id: string; status: string }>();
    if (hypothesis === null || hypothesis === undefined) {
      return validatedProblem({
        status: 404,
        code: "HYPOTHESIS_NOT_FOUND",
        title: "No such hypothesis",
        detail: `No hypothesis named ${hypothesisId} exists on ${session.problem_id}.`,
        fixHint: "Check the hypothesis id against the problem's hypotheses board.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            hypothesis_id: "H-1",
            killed_by_evidence_id: "E-1",
            reason: "The counterexample kills the route.",
          },
        },
      });
    }
    if (hypothesis.status === "killed") {
      return validatedProblem({
        status: 422,
        code: "HYPOTHESIS_ALREADY_KILLED",
        title: "The hypothesis is already killed",
        detail: "A killed route is preserved, never re-killed or erased.",
        fixHint: "The route's killing evidence is already recorded.",
        rule: "P6",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            hypothesis_id: "H-1",
            killed_by_evidence_id: "E-1",
            reason: "The counterexample kills the route.",
          },
        },
      });
    }
    if (hypothesis.status !== "open") {
      return validatedProblem({
        status: 409,
        code: "OBJECT_VERSION_CONFLICT",
        title: "The route has been replaced",
        detail: "A narrowed or superseded route cannot be eliminated again.",
        fixHint: "Read the hypothesis face and target its live successor if the evidence applies.",
        rule: "P6",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            hypothesis_id: hypothesisId,
            killed_by_evidence_id: "E-1",
            reason: "The observation fires this route's falsifier.",
          },
        },
      });
    }

    // A route can only be killed by evidence on this problem that explicitly
    // refutes this exact hypothesis. An arbitrary evidence id is not a causal
    // link and must never be enough to change lifecycle state.
    const readKillingEvidence = () =>
      readHypothesisKillSource(
        db,
        session.problem_id,
        hypothesisId,
        parsed.data.killed_by_evidence_id,
      );
    const killingEvidenceRefused = () =>
      validatedProblem({
        status: 422,
        code: "EVIDENCE_BODY_INVALID",
        title: "The evidence cannot support this hypothesis withdrawal",
        detail:
          "killed_by_evidence_id must name current, readable evidence on this problem that reports counterevidence to this exact hypothesis. Withdrawn sources cannot be used.",
        fixHint:
          "Read the current hypothesis and evidence records, then cite an eligible refuting evidence item.",
        rule: "P6",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            hypothesis_id: hypothesisId,
            killed_by_evidence_id: "E-1",
            reason: "The counterexample kills the route.",
          },
        },
      });
    const killingSource = await readKillingEvidence();
    if (!killingSource) return killingEvidenceRefused();
    let routeGuard: ReturnType<typeof hypothesisHeadGuard>;
    try {
      const target = await readableHypothesisTarget(db, session.problem_id, hypothesisId);
      if (target.status !== "active" && target.status !== "deferred")
        return killingEvidenceRefused();
      routeGuard = hypothesisHeadGuard(session.problem_id, target, "elimination");
    } catch (error) {
      if (error instanceof HypothesisLifecycleError) return killingEvidenceRefused();
      throw error;
    }

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "hypothesis-kill",
        about: [hypothesisId],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "hypothesis-kill",
        statement: JSON.stringify(parsed.data),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;
    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("hypothesis-kill", claimToken);
    const killedAt = new Date().toISOString();

    try {
      await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "hypothesis.killed",
          objectKind: "hypothesis",
          objectId: hypothesisId,
          objectVersion: 1,
          payloadJson: canonicalJson({
            hypothesis_id: hypothesisId,
            killed_by_evidence_id: parsed.data.killed_by_evidence_id,
            reason: parsed.data.reason,
          }),
          createdAt: killedAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          preconditionSql:
            " AND EXISTS (SELECT 1 FROM hypotheses h WHERE h.problem_id = ? AND h.hypothesis_id = ? AND h.status = 'open')" +
            routeGuard.preconditionSql,
          preconditionBindings: [
            session.problem_id,
            hypothesisId,
            ...routeGuard.preconditionBindings,
          ],
          statementsAfterEvent: ({ sequence }) => [
            ...scientificContentGuards(db, [killingSource]),
            db
              .prepare(
                `UPDATE hypotheses
                 SET status = 'killed', killed_at = ?, killed_by_evidence_id = ?, kill_reason = ?,
                     kill_event_id = ?, kill_source_seq = ?, lifecycle_status = 'killed',
                     lifecycle_event_id = ?, lifecycle_source_seq = ?
                 WHERE problem_id = ? AND hypothesis_id = ? AND status = 'open'
                   AND EXISTS (SELECT 1 FROM events e WHERE e.id = ? AND e.seq = ?)`,
              )
              .bind(
                killedAt,
                parsed.data.killed_by_evidence_id,
                parsed.data.reason,
                eventId,
                sequence,
                eventId,
                sequence,
                session.problem_id,
                hypothesisId,
                eventId,
                sequence,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "hypothesis-kill",
          about: [hypothesisId],
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          responseFor: () =>
            HypothesisKillResponseSchema.parse({
              hypothesis_id: hypothesisId,
              status: "killed",
              killed_at: killedAt,
            }),
        }),
      );
      const replay = await readReplayRecord(
        db,
        "hypothesis-kill",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("hypothesis kill committed without its atomic replay");
      return privateNoStore(c.json(JSON.parse(replay.plaintext), 200));
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "hypothesis-kill",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (error instanceof KraterLedgerPreconditionError) {
        const current = await db
          .prepare("SELECT status FROM hypotheses WHERE problem_id = ? AND hypothesis_id = ?")
          .bind(session.problem_id, hypothesisId)
          .first<{ status: string }>();
        if (current?.status !== "killed")
          return validatedProblem({
            status: 409,
            code: "OBJECT_VERSION_CONFLICT",
            title: "The hypothesis changed during elimination",
            detail:
              "The current route or its public source changed before this elimination could commit.",
            fixHint:
              "Read the current hypothesis and evidence faces before retrying this elimination.",
            rule: "P6",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: {
                hypothesis_id: hypothesisId,
                killed_by_evidence_id: parsed.data.killed_by_evidence_id,
                reason: parsed.data.reason,
              },
            },
          });
        return validatedProblem({
          status: 422,
          code: "HYPOTHESIS_ALREADY_KILLED",
          title: "The hypothesis is already killed",
          detail: "A killed route is preserved, never re-killed or erased.",
          fixHint: "The route's killing evidence is already recorded.",
          rule: "P6",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              hypothesis_id: hypothesisId,
              killed_by_evidence_id: parsed.data.killed_by_evidence_id,
              reason: parsed.data.reason,
            },
          },
        });
      }
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      if (
        isScientificReferenceChanged(error) ||
        (error instanceof Error && error.message.includes("HYPOTHESIS_KILL_SOURCE_INVALID")) ||
        !(await readKillingEvidence())
      )
        return killingEvidenceRefused();
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      throw error;
    }
  });

  interface EvidenceExecutionInput {
    readonly c: Context<{ Bindings: Env }>;
    readonly auth: SimpleCreateAuthority;
    readonly db: Env["DB"];
    readonly key: string;
    readonly digest: string;
    readonly session: SessionRow;
    /** Internal reservation-derived identity; never accepted from request JSON. */
    readonly stableEventId?: string;
    readonly data: EvidenceWrite;
    readonly workshopPublication?: WorkshopPublicationSource;
    readonly publishedReferenceIdentities?: readonly ScientificContentIdentity[];
    readonly statementContext: ClientStatementContext;
    readonly cleanupOnFailure?: () => Promise<void>;
  }

  async function executeEvidenceCreate(input: EvidenceExecutionInput): Promise<Response> {
    if (input.workshopPublication !== undefined || isSponsorWorkshopCreate(input.auth)) {
      try {
        const resolved = await resolvePublishedWorkshopEvidenceReferences(input.db, {
          problemId: input.session.problem_id,
          fellowId: input.auth.binding.fellowId,
          data: input.data,
        });
        input = {
          ...input,
          data: resolved.data,
          publishedReferenceIdentities: [
            ...(input.publishedReferenceIdentities ?? []),
            ...resolved.identities,
          ],
        };
      } catch (error) {
        if (error instanceof PublishedWorkshopReferenceError)
          return savedEvidenceReferenceProblem();
        throw error;
      }
    }
    return executePreparedSimpleCreate(input, await prepareEvidenceCreate(input));
  }

  function savedEvidenceReferenceProblem(): Response {
    return privateNoStore(
      validatedProblem({
        status: 422,
        code: "EVIDENCE_BODY_INVALID",
        title: "A linked workshop revision has no matching public publication",
        detail:
          "Every linked source must be an exact owned claim or hypothesis revision with its original publication receipt. No evidence was published.",
        fixHint:
          "Publish the linked claim or hypothesis revisions first, then retry this saved evidence. For a new claim pin public version 1; for a replacement pin base_version + 1. If a linked private revision changed before publication, ask the Fellow to review and update its saved reference. To publish unfinished linked drafts together, include them in the Fellow's session close.",
        rule: "P9",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { workshop_id: "W-abcdefghijklmnopqrstuvwxyz", expected_workshop_version: 1 },
        },
      }),
    );
  }

  interface PendingClaimCreate {
    readonly tempId: string;
    readonly eventId: string;
    readonly content: PreparedClaimContent;
    readonly dependency: PendingClaimDependency;
    readonly data: Pick<
      DirectClaimRequest,
      "kind" | "statement" | "falsifier" | "scientific_provenance"
    >;
    /** A pending replacement keeps its existing claim identity and mints @n+1. */
    readonly revision?: ClaimRevision;
  }

  function preparedClaimDependency(
    prepared: PreparedSimpleCreate,
    content: PreparedClaimContent,
    revision?: ClaimRevision,
  ): PendingClaimDependency {
    return {
      eventId: prepared.command.input.eventId,
      ...(revision === undefined ? {} : { claimId: revision.claim_id }),
      version: content.versionMint.version,
      contentDigest: content.versionMint.contentDigest,
      // Final resolved pins/causes are checked again from actual prospective
      // bytes by the CAS resolver and the ordinary settlement admission guard.
      sourceBytes: new TextEncoder().encode(prepared.command.input.payloadJson).length,
      ancestry: content.dependencyPlan.ancestry,
    };
  }

  function pendingDependencyMap(
    claims: ReadonlyMap<string, PendingClaimCreate>,
    workshopAliases?: ReadonlyMap<string, string>,
  ) {
    const dependencies = new Map(
      [...claims.values()].map((claim) => [claim.tempId, claim.dependency]),
    );
    for (const [reference, tempId] of workshopAliases ?? []) {
      const claim = claims.get(tempId);
      if (claim !== undefined) dependencies.set(reference, claim.dependency);
    }
    return dependencies;
  }

  async function prepareEvidenceCreate(
    input: EvidenceExecutionInput,
    pendingHypotheses: ReadonlySet<string> = new Set(),
    pendingClaim?: PendingClaimCreate,
    evidenceId = mintId("E"),
  ): Promise<PreparedSimpleCreate | Response> {
    const { auth, db, digest, session, statementContext } = input;
    const { client_context_cursor: _cursor, ...data } = input.data;
    const cleanupOnFailure = input.cleanupOnFailure ?? (async () => {});

    if (!(await simpleCreatePreflight(input, "evidence"))) {
      await cleanupOnFailure();
      return writeRefusedProblem();
    }

    const contextRefusal = await clientStatementContextConflict(
      db,
      session.problem_id,
      statementContext,
    );
    if (contextRefusal) {
      await cleanupOnFailure();
      return contextRefusal;
    }

    if (data.kind === "formalization-friction" && readFrictionWork(data.body_md) === null) {
      await cleanupOnFailure();
      return frictionDetailMissingProblem(data);
    }

    const targetExists =
      data.bears_on_kind === "claim"
        ? pendingClaim !== undefined
          ? { id: pendingClaim.tempId }
          : await db
              .prepare(
                `SELECT claim_id AS id FROM claim_versions
               WHERE problem_id = ? AND claim_id = ? AND version = ?`,
              )
              .bind(
                session.problem_id,
                data.bears_on_id,
                // Required by the contract refinement on the claim branch.
                data.bears_on_version,
              )
              .first<{ id: string }>()
        : pendingHypotheses.has(data.bears_on_id)
          ? { id: data.bears_on_id }
          : await db
              .prepare(
                `SELECT hypothesis_id AS id FROM hypotheses
               WHERE problem_id = ? AND hypothesis_id = ?`,
              )
              .bind(session.problem_id, data.bears_on_id)
              .first<{ id: string }>();
    if (targetExists === null || targetExists === undefined) {
      await cleanupOnFailure();
      return validatedProblem({
        status: 422,
        code: "EVIDENCE_BODY_INVALID",
        title: "The evidence target does not exist",
        detail:
          data.bears_on_kind === "claim"
            ? `No exact claim version ${data.bears_on_id}@${data.bears_on_version} exists on this problem.`
            : `No hypothesis ${data.bears_on_id} exists on this problem.`,
        fixHint: "Pin an exact target shown in the current problem pack.",
        rule: "P9",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            bears_on_kind: "claim",
            bears_on_id: "C-1",
            bears_on_version: 1,
            direction: "supports",
            kind: "citation",
            source: { kind: "locator", locator: "https://example.org/source" },
            mode: "confirmatory",
            body_md: "The source bears on this exact claim version.",
          },
        },
      });
    }
    // Fable §7.2 (Rev 3.1): evidence on a retracted claim, or on a claim
    // version a later version superseded (P9), builds on a closed route.
    // The same holds for a hypothesis that was refined into another or killed.
    // Asked again when the commit fails: the route can close during screening.
    const closedRoute = async (): Promise<Response | undefined> => {
      if (data.bears_on_kind === "claim") {
        const staleRoutes = await findStaleRoutes(
          db,
          session.problem_id,
          staleRouteReferences([`${data.bears_on_id}@${data.bears_on_version}`]),
        );
        if (staleRoutes.length === 0) return undefined;
        return staleRouteProblem({
          problemId: session.problem_id,
          field: "This evidence's bears_on target",
          staleRoutes,
          example: {
            bears_on_kind: "claim",
            bears_on_id: data.bears_on_id,
            bears_on_version: staleRoutes[0]?.current_version ?? data.bears_on_version,
            direction: data.direction,
            kind: data.kind,
            source: { kind: "model_memory" },
            mode: data.mode,
            body_md: "<evidence re-anchored on the live claim version>",
          },
        });
      }
      const [route] = await findStaleRoutes(
        db,
        session.problem_id,
        staleRouteReferences([data.bears_on_id]),
      );
      if (route === undefined) return undefined;
      return staleRouteProblem({
        problemId: session.problem_id,
        field: "This evidence's hypothesis target",
        staleRoutes: [route],
        // A refined route has a successor to build on. A killed one has none, so its
        // next request is a new hypothesis.
        example:
          route.state === "hypothesis-refined"
            ? { ...data, bears_on_id: "<live successor hypothesis id>" }
            : {
                route: "<the new route, and how it differs from the killed one>",
                mechanism: "<why this one avoids what killed the earlier route>",
                falsifier: "<the observation that would kill this route>",
                origin: "proposed",
                body_md: `Follows ${data.bears_on_id}, which was killed${
                  route.closed_by_event_id === null ? "" : ` by event ${route.closed_by_event_id}`
                }. <What is different now.>`,
              },
      });
    };
    const pendingTarget =
      data.bears_on_kind === "claim"
        ? pendingClaim !== undefined
        : pendingHypotheses.has(data.bears_on_id);
    if (!pendingTarget) {
      const closed = await closedRoute();
      if (closed !== undefined) {
        await cleanupOnFailure();
        return closed;
      }
    }
    if (data.selected_hypothesis_id !== undefined) {
      const selected = pendingHypotheses.has(data.selected_hypothesis_id)
        ? { hypothesis_id: data.selected_hypothesis_id }
        : await db
            .prepare(
              `SELECT hypothesis_id FROM hypotheses
           WHERE problem_id = ? AND hypothesis_id = ?`,
            )
            .bind(session.problem_id, data.selected_hypothesis_id)
            .first<{ hypothesis_id: string }>();
      if (selected === null || selected === undefined) {
        await cleanupOnFailure();
        return validatedProblem({
          status: 422,
          code: "EVIDENCE_BODY_INVALID",
          title: "The selected hypothesis does not exist",
          detail: "selected_hypothesis_id must name a hypothesis on this problem.",
          fixHint: "Use a hypothesis id shown in the current problem pack, or omit the field.",
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              bears_on_kind: "hypothesis",
              bears_on_id: "H-1",
              direction: "informs",
              kind: "argument",
              source: { kind: "model_memory" },
              mode: "exploratory",
              selected_hypothesis_id: "H-1",
              body_md: "This observation selected the route for follow-up.",
            },
          },
        });
      }
    }

    const commitGuard =
      data.bears_on_kind === "hypothesis"
        ? hypothesisTargetGuard(input, data.bears_on_id)
        : pendingClaim === undefined
          ? claimTargetGuard(
              input,
              data.bears_on_id,
              data.bears_on_version,
              data.bears_on_version,
              false,
            )
          : undefined;
    // A pending hypothesis exists only inside the batch, so it can't be read yet.
    const targetGuard = pendingTarget ? undefined : commitGuard;
    if (targetGuard !== undefined && !(await targetGuard.isLive())) {
      await cleanupOnFailure();
      return (
        (await closedRoute()) ??
        scientificRefusal("evidence", "The exact evidence target is no longer publicly available.")
      );
    }
    const scientificIdentities: ScientificContentIdentity[] = [
      ...(input.publishedReferenceIdentities ?? []),
    ];
    let formalArtifactDigest: string | null = null;
    try {
      if (data.bears_on_kind === "claim") {
        // Ordinary claim evidence needs the same immutable target witness as
        // a scientific check. A redaction, withdrawal or replacement while
        // another member is screened must abort the complete checkpoint.
        // Pending scientific checks use the typed temporary identity. Giving
        // this candidate the provisional C-1 would incorrectly admit evidence
        // that belongs to an unrelated already-published C-1.
        const claim: ScientificClaim =
          pendingClaim === undefined
            ? await readScientificClaim(
                db,
                session.problem_id,
                data.bears_on_id,
                data.bears_on_version,
              )
            : {
                eventId: pendingClaim.eventId,
                payloadDigest: await sha256Hex(
                  pendingClaim.revision === undefined
                    ? canonicalClaimPayload({
                        claimId: pendingClaim.tempId,
                        kind: pendingClaim.data.kind,
                        statement: pendingClaim.data.statement,
                        falsifier: pendingClaim.data.falsifier ?? null,
                        scientificProvenance: pendingClaim.data.scientific_provenance,
                        dependencyPins: pendingClaim.content.dependencyPins,
                      })
                    : canonicalRevisionPayload({
                        claimId: pendingClaim.tempId,
                        baseVersion: pendingClaim.revision.base_version,
                        kind: pendingClaim.data.kind,
                        statement: pendingClaim.data.statement,
                        falsifier: pendingClaim.data.falsifier ?? null,
                        scientificProvenance: pendingClaim.data.scientific_provenance,
                        dependencyPins: pendingClaim.content.dependencyPins,
                      }),
                ),
                problemId: session.problem_id,
                claimId: pendingClaim.tempId,
                version: pendingClaim.content.versionMint.version,
                contentDigest: pendingClaim.content.versionMint.contentDigest,
                statement: pendingClaim.data.statement,
                fellowId: auth.binding.fellowId,
                sponsorId: auth.binding.sponsorId,
                provenance: readScientificProvenance(pendingClaim.data.scientific_provenance),
              };
        // Only published bytes are admission witnesses. The pending parent's
        // exact event/content witness is supplied by the CAS attempt below.
        if (pendingClaim === undefined) scientificIdentities.push(claim);
        if (data.falsification_check)
          scientificIdentities.push(
            ...(await validateFalsificationCheck(
              db,
              session.problem_id,
              claim,
              data.falsification_check,
              data.direction,
            )),
          );
        if (data.formal_artifact) {
          formalArtifactDigest = await inspectFormalArtifact(data.formal_artifact);
          if (data.kind !== "certificate" || formalArtifactDigest === null) {
            throw new ScientificInputError(
              "A formal artifact requires certificate evidence with an identified declaration, axiom report and source without proof holes.",
            );
          }
        }
      } else if (data.falsification_check || data.formal_artifact) {
        throw new ScientificInputError(
          "Scientific checks and formal artifacts require an exact claim version.",
        );
      }
    } catch (error) {
      await cleanupOnFailure();
      if (error instanceof ScientificInputError)
        return scientificRefusal("evidence", error.message);
      throw error;
    }

    // The class is COMPUTED from the evidence's shape, never author-asserted.
    const assessment = assessEvidenceClass({
      kind: data.kind,
      source: {
        kind: data.source.kind,
        locator: data.source.locator,
        excerpt: data.source.excerpt,
      },
      computation:
        data.kind === "computation"
          ? { domainOrFloor: data.computation_domain_or_floor }
          : undefined,
      certifiedArtifact:
        data.kind === "certificate"
          ? { shapeCheckDigest: formalArtifactDigest ?? undefined }
          : undefined,
      selectedHypothesis: data.selected_hypothesis_id !== undefined,
      mode: data.mode,
    });

    const screeningInput: PromotionScreeningInput = {
      problemId: session.problem_id,
      fellowId: auth.binding.fellowId,
      kind: "evidence",
      statement: JSON.stringify(
        pendingClaim === undefined ? data : { ...data, bears_on_id: pendingClaim.tempId },
      ),
      falsifier: null,
    };
    const eventId = input.stableEventId ?? mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("evidence", claimToken);
    const createdAt = new Date().toISOString();

    const commandFor = (
      resolvedData: EvidenceRequest,
      targetGuard: SimpleCreateTargetGuard | undefined,
      scientificIdentities: readonly ScientificContentIdentity[],
    ): KraterLedgerCommand => {
      const data = resolvedData;
      return {
        input: {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "evidence.created",
          objectKind: "evidence",
          objectId: evidenceId,
          objectVersion: 1,
          payloadJson: canonicalJson(evidencePayload(data, assessment)),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            ...(isSponsorWorkshopCreate(auth) ? {} : { credentialId: auth.binding.credentialId }),
          },
        },
        projection: {
          preconditionSql: ` AND EXISTS (${simpleCreateAuthoritySql(input, "evidence")})${
            targetGuard === undefined ? "" : ` AND EXISTS (${targetGuard.sql})`
          }`,
          preconditionBindings: [
            ...simpleCreateAuthorityValues(input, "evidence"),
            ...(targetGuard?.bindings ?? []),
          ],
          statementsAfterEvent: ({ sequence, createdAt }) => [
            ...scientificContentGuards(db, scientificIdentities),
            db
              .prepare(
                `INSERT INTO evidence
                   (evidence_id, problem_id, bears_on_kind, bears_on_id, bears_on_version,
                    direction, kind, source_kind, locator, excerpt, computation_domain_or_floor,
                    reproduction_json, mode, selected_hypothesis_id, computed_class,
                    coercion_flags_json, author_fellow_id, body_md, created_at,
                    source_event_id, source_seq)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, e.id, e.seq
                 FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                evidenceId,
                session.problem_id,
                data.bears_on_kind,
                data.bears_on_id,
                data.bears_on_version ?? null,
                data.direction,
                data.kind,
                data.source.kind,
                data.source.locator ?? null,
                data.source.excerpt ?? null,
                data.computation_domain_or_floor ?? null,
                data.reproduction === undefined ? null : JSON.stringify(data.reproduction),
                data.mode,
                data.selected_hypothesis_id ?? null,
                assessment.class,
                JSON.stringify(assessment.flags),
                auth.binding.fellowId,
                data.body_md,
                createdAt,
                eventId,
                sequence,
              ),
          ],
        },
      };
    };

    return {
      scope: "evidence",
      about: [data.bears_on_id],
      claimToken,
      screeningInput,
      statementContext,
      ...(targetGuard === undefined ? {} : { targetGuard, closedRoute }),
      responseFor: () =>
        EvidenceResponseSchema.parse({
          evidence_id: evidenceId,
          computed_class: assessment.class,
          coercion_flags: [...assessment.flags],
          drives_promotion: canDrivePromotion(assessment, data.mode),
        }),
      command: {
        ...commandFor(data, commitGuard, scientificIdentities),
        ...(pendingClaim === undefined
          ? {}
          : {
              resolveForAttempt: ({ input: current, preceding }) => {
                const parent = preceding.find((item) => item.eventId === pendingClaim.eventId);
                if (
                  parent?.event?.type !==
                    (pendingClaim.revision === undefined ? "claim.created" : "claim.revised") ||
                  parent.event.objectVersion !== pendingClaim.content.versionMint.version ||
                  parent.event.objectId !== parent.claimId ||
                  (pendingClaim.revision !== undefined &&
                    parent.claimId !== pendingClaim.revision.claim_id)
                )
                  throw new Error(
                    "A pending evidence target has no exact preceding claim publication",
                  );
                const resolvedData = { ...data, bears_on_id: parent.claimId };
                const command = commandFor(
                  resolvedData,
                  claimTargetGuard(
                    input,
                    parent.claimId,
                    pendingClaim.content.versionMint.version,
                    pendingClaim.content.versionMint.version,
                    false,
                  ),
                  [
                    ...scientificIdentities,
                    {
                      eventId: parent.eventId,
                      payloadDigest: parent.event.payloadSha256,
                      payloadJson: parent.event.payloadJson,
                      problemId: session.problem_id,
                    },
                  ],
                );
                return {
                  input: { ...current, payloadJson: command.input.payloadJson },
                  projection: command.projection,
                };
              },
            }),
      },
    };
  }

  // --- POST /v1/sessions/:id/evidence (W5.6: the computed-class write) ------
  app.post("/v1/sessions/:id/evidence", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = EvidenceSubmissionSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "EVIDENCE_BODY_INVALID",
        title: "The evidence does not match the contract",
        detail: "The JSON body does not match the evidence contract.",
        fixHint:
          "Send {bears_on_kind, bears_on_id, direction, kind, source, mode, body_md, ...}, or select {workshop_id, expected_workshop_version?} for an exact saved evidence draft.",
        rule: "A5",
        extensions: {
          ...requestFieldHints(EvidenceSubmissionSchema, rawBody),
          schema: SESSIONS_SCHEMA_URI,
          example: {
            bears_on_kind: "claim",
            bears_on_id: "C-1",
            bears_on_version: 1,
            direction: "supports",
            kind: "citation",
            source: {
              kind: "locator",
              locator: "https://arxiv.org/abs/…",
              excerpt: "…the result…",
            },
            mode: "confirmatory",
            body_md: "The cited result establishes the bound.",
          },
        },
      });
    }
    const digest = await writeRequestDigest("POST /v1/sessions/:id/evidence", parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "evidence",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => EvidenceResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const session = await openAuthSession(db, sessionId, auth, "evidence");
    if (session instanceof Response) return session;

    if ("workshop_id" in parsed.data) {
      const selected = await resolveWorkshopResearchPublication(
        db,
        session,
        auth.binding.fellowId,
        parsed.data,
        "evidence",
      );
      if (selected instanceof Response) return selected;
      return executeEvidenceCreate({
        c,
        auth,
        db,
        key,
        digest,
        session,
        ...selected,
        data: EvidenceRequestSchema.parse(selected.data),
        statementContext: publicationStatementContext(c, parsed.data, session.opened_public_cursor),
      });
    }

    return executeEvidenceCreate({
      c,
      auth,
      db,
      key,
      digest,
      session,
      data: parsed.data,
      statementContext: publicationStatementContext(c, parsed.data, session.opened_public_cursor),
    });
  });

  // --- POST /v1/sessions/:id/synthesize (W5.8b: Synthesis lifecycle & P13 anchor validation) ---
  app.post("/v1/sessions/:id/synthesize", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = SynthesizeRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "SYNTHESIZE_BODY_INVALID",
        title: "Invalid synthesize request body",
        detail: "Synthesis creation saves a private draft. The body did not match its contract.",
        fixHint:
          "Provide covers_through, body_md, anchors, omitted, and selection_policy; omit draft or set it to true. A steward or the authoring sponsor must publish the saved draft.",
        rule: "P13",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            covers_through: 10,
            body_md: "## Current state\n\nC-1@1 is open: no recorded review tried to refute it.",
            anchors: [
              {
                target_kind: "claim",
                target_id: "C-1",
                target_version: 1,
              },
            ],
            omitted: [],
            selection_policy: "Include all claims with corroborated disposition.",
          },
        },
      });
    }

    // Both accepted spellings name the same private write. Normalization also
    // prevents old direct-publication receipts from matching this contract.
    const draftRequest = { ...parsed.data, draft: true as const };
    const digest = await writeRequestDigest("POST /v1/sessions/:id/synthesize", draftRequest);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "synthesize",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => SynthesizeResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "synthesis");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const anchorCheck = await validateSynthesisAnchors(
      db,
      session.problem_id,
      parsed.data.covers_through,
      parsed.data.anchors,
    );
    const closing = parsed.data.closing_resolution;
    const closingAnchored =
      closing === undefined ||
      anchorCheck.anchors.some(
        (anchor) =>
          anchor.target_kind === "claim" &&
          anchor.target_id === closing.result_claim.claim_id &&
          anchor.target_version === closing.result_claim.version,
      );
    if (!anchorCheck.valid || !closingAnchored) {
      return validatedProblem({
        status: 422,
        code: "SYNTHESIS_UNANCHORED",
        title: "Synthesis anchors ungrounded in ledger",
        detail:
          "Synthesis anchors must identify available exact publications at the frozen cut. A closing declaration must anchor its exact result claim version.",
        fixHint:
          "Remove ungrounded anchors or advance covers_through to cover all referenced ledger objects.",
        rule: "P13",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          unanchored:
            anchorCheck.unanchored.length > 0
              ? [...new Set(anchorCheck.unanchored)].slice(0, 100)
              : [
                  anchorCheck.reason ??
                    "The declared result claim is not anchored at its exact version.",
                ],
          example: {
            body_md: "C-12@2 is open: no recorded review tried to refute it.",
            anchors: [{ target_kind: "claim", target_id: "C-12", target_version: 2 }],
          },
        },
      });
    }

    // Nothing is public yet, so a revision after this check is caught at publication.
    const statementRefusal = await clientStatementContextConflict(db, session.problem_id, {
      cursor: parsed.data.covers_through,
      synthesis: "draft",
    });
    if (statementRefusal) return statementRefusal;

    const prose = reviewSynthesisProse(parsed.data, anchorCheck.anchors);
    if (!prose.ok) {
      const { detail, fixHint, unanchored, open_sentences } = prose;
      return validatedProblem({
        status: 422,
        code: "SYNTHESIS_UNANCHORED",
        title: "Synthesis text without a source in the ledger",
        detail,
        fixHint,
        rule: "P13",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          ...(unanchored === undefined ? {} : { unanchored: [...unanchored] }),
          ...(open_sentences === undefined
            ? {}
            : { open_sentences: { ...open_sentences, first: [...open_sentences.first] } }),
          example: {
            body_md: "C-12@2 is open: no recorded review tried to refute it. The question is old.",
            background: ["The question is old."],
          },
        },
      });
    }

    // Resolve once before screening. A later revision cannot retarget this
    // work product; the original request still defines its idempotency digest.
    const publication = {
      ...draftRequest,
      ...(prose.background.length > 0 ? { background: prose.background } : {}),
      anchors: anchorCheck.anchors,
    };
    const anchorTargetIds = new Set(publication.anchors.map((a) => a.target_id));
    const droppedSingleAuthorCount = await computeDroppedSingleAuthorCount(
      db,
      session.problem_id,
      parsed.data.covers_through,
      anchorTargetIds,
    );

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "synthesize",
        about: [],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "synthesis",
        statement: JSON.stringify(publication),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { reservation } = screened;

    const synthesisId = mintId("SYNTH");
    const createdAt = new Date().toISOString();

    // Only the separate sponsor/steward publication route may emit this work
    // to the public ledger, after fresh screening of the saved draft.
    const draftResponse = SynthesizeResponseSchema.parse({
      synthesis_id: synthesisId,
      problem_id: session.problem_id,
      state: "draft",
      covers_through: parsed.data.covers_through,
      anchors_count: publication.anchors.length,
      dropped_single_author_count: droppedSingleAuthorCount,
      created_at: createdAt,
      read_url: sessionSynthesisDraftPath(sessionId, synthesisId),
    });
    try {
      const result = await replayOrCommit(
        db,
        "synthesize",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => SynthesizeResponseSchema.parse(JSON.parse(raw)),
        async () => ({
          value: draftResponse,
          statements: (sealed, claimToken) => [
            db
              .prepare(
                // This private write has no event insert, so the ledger's
                // session, membership, archival and grant-budget guards do not
                // run for it. Admit the replay and draft together under the
                // same current grant authority used by private session reads.
                `WITH draft_authority AS (${ACTIVE_DIRECTIVE_AUTHORITY_SQL})
                 INSERT INTO session_write_replays
                   (scope, principal_scope, idempotency_key, request_digest,
                    response_ciphertext, response_initialization_vector,
                    expires_at, claim_token)
                 SELECT 'synthesize', ?7, ?8, ?9, ?10, ?11, ?12, ?13
                 WHERE EXISTS (
                   SELECT 1 FROM draft_authority authority
                   JOIN enrollment_fellows f ON f.fellow_id = authority.fellow_id
                     AND f.status = 'active'
                   JOIN fellow_tokens t ON t.credential_id = ?4 AND t.token_hash = ?5
                   JOIN sessions s ON s.session_id = ?6 AND s.fellow_id = ?1
                     AND s.problem_id = ?3 AND s.closed_at IS NULL
                   JOIN problem_memberships m ON m.problem_id = s.problem_id
                     AND m.fellow_id = s.fellow_id AND m.role IN ('contributor', 'steward')
                   JOIN problems p ON p.id = s.problem_id
                     AND p.status NOT IN ('private-draft', 'resolved', 'retired')
                     AND p.admission_mode <> 'archived-read-only'
                   WHERE EXISTS (SELECT 1 FROM json_each(t.granted_scopes_json)
                     WHERE value = 'promote')
                     AND NOT EXISTS (SELECT 1 FROM suspended_sponsors
                       WHERE sponsor_id = ?2)
                     AND NOT EXISTS (SELECT 1 FROM private_draft_erasures
                       WHERE problem_id = ?3)
                     AND (SELECT COUNT(*) FROM events
                       WHERE writer_credential_id = t.credential_id) < COALESCE(
                         json_extract(t.granted_resources_json, '$.eventBudget'),
                         json_extract(t.granted_resources_json, '$.event_budget'),
                         9007199254740991)
                 )
                 ${SID_CONFLICT}`,
              )
              .bind(
                auth.binding.fellowId,
                auth.binding.sponsorId,
                session.problem_id,
                auth.binding.credentialId,
                auth.binding.tokenHash,
                session.session_id,
                auth.binding.fellowId,
                key,
                digest,
                sealed.ciphertext,
                sealed.initializationVector,
                Math.floor(Date.now() / 1000) + Math.floor(REPLAY_TTL_MS / 1000),
                claimToken,
              ),
            db
              .prepare(
                `INSERT INTO synthesis_drafts
                   (synthesis_id, problem_id, covers_through, body_md, anchors_json,
                    omitted_json, selection_policy, closing_resolution_json,
                    dropped_single_author_count, author_fellow_id, author_sponsor_id,
                    session_id, declared_model, harness, state, created_at,
                    background_json, sentence_rules)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', ?, ?, ?
                 WHERE EXISTS (
                   SELECT 1 FROM session_write_replays
                   WHERE scope = 'synthesize' AND principal_scope = ?
                     ${SID_KEY_MATCH}
                 )`,
              )
              .bind(
                synthesisId,
                session.problem_id,
                parsed.data.covers_through,
                parsed.data.body_md,
                JSON.stringify(publication.anchors),
                JSON.stringify(parsed.data.omitted),
                parsed.data.selection_policy,
                parsed.data.closing_resolution !== undefined
                  ? JSON.stringify(parsed.data.closing_resolution)
                  : null,
                droppedSingleAuthorCount,
                auth.binding.fellowId,
                auth.binding.sponsorId,
                session.session_id,
                auth.binding.model,
                auth.binding.harness,
                createdAt,
                JSON.stringify(prose.background),
                prose.sentence_rules,
                auth.binding.fellowId,
                key,
                digest,
                claimToken,
              ),
            ...sessionActivityStatements(
              db,
              {
                sessionId: session.session_id,
                fellowId: auth.binding.fellowId,
                // A synthesis covers the problem, not one leased object.
                about: [],
              },
              {
                kind: "private-write",
                scope: "synthesize",
                principal: auth.binding.fellowId,
                key,
                digest,
                claimToken,
              },
            ),
          ],
        }),
      );
      await settleQuotaReservation(
        db,
        reservation.reservationId,
        result.replayed ? "settled_failed" : "settled_published",
      );
      return privateNoStore(c.json(result.value, result.replayed ? 200 : 201));
    } catch (error) {
      await failQuota(db, reservation);
      if (isReplayConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      if (error instanceof ReplayClaimNotCommittedError) {
        const currentSession = await openAuthSession(db, sessionId, auth, "synthesis");
        if (currentSession instanceof Response) return privateNoStore(currentSession);
      }
      const latestProblem = await db
        .prepare("SELECT status, admission_mode FROM problems WHERE id = ?")
        .bind(session.problem_id)
        .first<{ status: string; admission_mode: string }>();
      if (latestProblem && isClosedProblem(latestProblem.status))
        return closedProblemRefusal(db, session.problem_id, latestProblem.status);
      if (error instanceof ReplayClaimNotCommittedError) {
        if (latestProblem?.admission_mode === "archived-read-only")
          return archivedProblemWriteProblem();
        // replayOrCommit already recovered any concurrent winning receipt.
        // No replay row means the atomic authority predicate refused this
        // fresh draft, including membership, sponsor or grant changes.
        return writeRefusedProblem();
      }
      throw error;
    }
  });

  interface DeadEndExecutionInput {
    readonly c: Context<{ Bindings: Env }>;
    readonly auth: SimpleCreateAuthority;
    readonly db: Env["DB"];
    readonly key: string;
    readonly digest: string;
    readonly session: SessionRow;
    /** Internal reservation-derived identity; never accepted from request JSON. */
    readonly stableEventId?: string;
    readonly data: RecordDeadEndWrite;
    readonly workshopPublication?: WorkshopPublicationSource;
    readonly statementContext: ClientStatementContext;
    readonly cleanupOnFailure?: () => Promise<void>;
  }

  async function executeDeadEndCreate(input: DeadEndExecutionInput): Promise<Response> {
    return executePreparedSimpleCreate(input, await prepareDeadEndCreate(input));
  }

  async function prepareDeadEndCreate(
    input: DeadEndExecutionInput,
    deadEndId = mintId("DE"),
    pendingClaim?: PendingClaimCreate,
  ): Promise<PreparedSimpleCreate | Response> {
    const { auth, db, digest, session, statementContext } = input;
    const { client_context_cursor: _cursor, ...data } = input.data;
    const cleanupOnFailure = input.cleanupOnFailure ?? (async () => {});

    if (!(await simpleCreatePreflight(input, "dead_end"))) {
      await cleanupOnFailure();
      return writeRefusedProblem();
    }

    const contextRefusal = await clientStatementContextConflict(
      db,
      session.problem_id,
      statementContext,
    );
    if (contextRefusal) {
      await cleanupOnFailure();
      return contextRefusal;
    }

    // A typed reference to an earlier prepared claim is admitted by that
    // member's ordinary validator. All substance, duplicate and supersession
    // checks still run here; the actual claim id and existence guard are
    // rebuilt inside every ledger CAS attempt.
    if (pendingClaim !== undefined && data.retry_when?.kind !== "claim-reaches")
      throw new Error("A pending dead-end condition must target a prepared claim.");
    const validationData = pendingClaim === undefined ? data : { ...data, retry_when: undefined };
    const preconditions = await validateDeadEndPreconditions(
      db,
      session.problem_id,
      auth.binding.fellowId,
      validationData,
    );
    if (preconditions instanceof Response) {
      await cleanupOnFailure();
      return preconditions;
    }

    const screeningInput: PromotionScreeningInput = {
      problemId: session.problem_id,
      fellowId: auth.binding.fellowId,
      kind: "dead-end",
      statement: JSON.stringify(
        pendingClaim === undefined
          ? data
          : { ...data, retry_when: { ...data.retry_when, claim_id: pendingClaim.tempId } },
      ),
      falsifier: null,
    };
    const eventId = input.stableEventId ?? mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("dead_end", claimToken);
    const createdAt = new Date().toISOString();
    const commandFor = (
      resolvedData: RecordDeadEndRequest,
      identities: readonly ScientificContentIdentity[] = [],
    ): KraterLedgerCommand => {
      const data = resolvedData;
      const retryGuard =
        data.retry_when?.kind === "claim-reaches"
          ? " AND EXISTS (SELECT 1 FROM claims WHERE problem_id = ? AND id = ?)"
          : data.retry_when?.kind === "gap-closed"
            ? " AND EXISTS (SELECT 1 FROM proof_gaps WHERE problem_id = ? AND gap_id = ?)"
            : "";
      const retryBindings =
        data.retry_when?.kind === "claim-reaches"
          ? [session.problem_id, data.retry_when.claim_id]
          : data.retry_when?.kind === "gap-closed"
            ? [session.problem_id, data.retry_when.gap_id]
            : [];
      return {
        input: {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "dead_end.recorded",
          objectKind: "dead_end",
          objectId: deadEndId,
          objectVersion: 1,
          payloadJson: canonicalJson({
            dead_end_id: deadEndId,
            approach: data.approach,
            why_it_fails: data.why_it_fails,
            retry_predicate: data.retry_predicate,
            what_was_examined: data.what_was_examined ?? null,
            scope_detection_floor: data.scope_detection_floor ?? null,
            retry_when: data.retry_when ?? null,
            norm_hash: preconditions.normHash,
            supersedes_dead_end_id: data.supersedes_dead_end_id ?? null,
            ...(data.what_was_examined ? {} : { flags: [LOW_SUBSTANCE_DEAD_END] }),
          }),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            ...(isSponsorWorkshopCreate(auth) ? {} : { credentialId: auth.binding.credentialId }),
          },
        },
        projection: {
          // Retire a predecessor before inserting its replacement. The unique
          // active-route index and these predicates are shared by ordinary
          // appends and batches; no negative history is overwritten or erased.
          preconditionSql: ` AND EXISTS (${simpleCreateAuthoritySql(input, "dead_end")}) AND NOT EXISTS (
            SELECT 1 FROM dead_ends duplicate
            WHERE duplicate.problem_id = ? AND duplicate.norm_hash = ?
              AND duplicate.superseded_by IS NULL
              ${data.supersedes_dead_end_id ? "AND duplicate.dead_end_id <> ?" : ""}
          )${
            data.supersedes_dead_end_id
              ? " AND EXISTS (SELECT 1 FROM dead_ends prior WHERE prior.problem_id = ? AND prior.dead_end_id = ? AND prior.author_fellow_id = ? AND prior.superseded_by IS NULL)"
              : ""
          }${retryGuard}`,
          preconditionBindings: [
            ...simpleCreateAuthorityValues(input, "dead_end"),
            session.problem_id,
            preconditions.normHash,
            ...(data.supersedes_dead_end_id
              ? [
                  data.supersedes_dead_end_id,
                  session.problem_id,
                  data.supersedes_dead_end_id,
                  auth.binding.fellowId,
                ]
              : []),
            ...retryBindings,
          ],
          statementsAfterEvent: ({ sequence, createdAt }) => [
            ...scientificContentGuards(db, identities),
            ...(data.supersedes_dead_end_id
              ? [
                  db
                    .prepare(
                      `UPDATE dead_ends SET superseded_by = ?
                 WHERE problem_id = ? AND dead_end_id = ? AND superseded_by IS NULL
                   AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
                    )
                    .bind(deadEndId, session.problem_id, data.supersedes_dead_end_id, eventId),
                ]
              : []),
            db
              .prepare(
                `INSERT INTO dead_ends
                 (dead_end_id, problem_id, seq, approach, why_it_fails, retry_predicate,
                  what_was_examined, scope_detection_floor, retry_when_json, norm_hash,
                  author_fellow_id, declared_model, supersedes_dead_end_id, superseded_by, created_at)
               SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?
               FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                deadEndId,
                session.problem_id,
                sequence,
                data.approach,
                data.why_it_fails,
                data.retry_predicate,
                data.what_was_examined ?? null,
                data.scope_detection_floor ?? null,
                data.retry_when ? JSON.stringify(data.retry_when) : null,
                preconditions.normHash,
                auth.binding.fellowId,
                auth.binding.model,
                data.supersedes_dead_end_id ?? null,
                createdAt,
                eventId,
                sequence,
              ),
          ],
        },
      };
    };

    const command = commandFor(data);
    const targetSql = "SELECT 1 WHERE 1" + (command.projection.preconditionSql ?? "");
    const targetBindings = command.projection.preconditionBindings ?? [];
    return {
      scope: "dead_end",
      about: deadEndSubjects(data),
      claimToken,
      ...(pendingClaim === undefined
        ? {
            targetGuard: {
              sql: targetSql,
              bindings: targetBindings,
              isLive: async () => {
                const row = await db
                  .prepare(targetSql)
                  .bind(...targetBindings)
                  .first();
                return row !== null && row !== undefined;
              },
            },
          }
        : {}),
      screeningInput,
      statementContext,
      deadEndData: validationData,
      deadEndNormHash: preconditions.normHash,
      responseFor: ({ sequence }) =>
        RecordDeadEndResponseSchema.parse({
          recorded: true,
          dead_end_id: deadEndId,
          problem_id: session.problem_id,
          seq: sequence,
        }),
      command: {
        ...command,
        ...(pendingClaim === undefined
          ? {}
          : {
              resolveForAttempt: ({ input: current, preceding }) => {
                const parent = preceding.find((item) => item.eventId === pendingClaim.eventId);
                if (
                  parent?.event?.type !== "claim.created" ||
                  parent.event.objectVersion !== 1 ||
                  parent.event.objectId !== parent.claimId ||
                  data.retry_when?.kind !== "claim-reaches"
                )
                  throw new Error(
                    "A pending dead-end condition has no preceding claim publication.",
                  );
                const resolvedData: RecordDeadEndRequest = {
                  ...data,
                  retry_when: { ...data.retry_when, claim_id: parent.claimId },
                };
                const command = commandFor(resolvedData, [
                  {
                    eventId: parent.eventId,
                    payloadDigest: parent.event.payloadSha256,
                    payloadJson: parent.event.payloadJson,
                    problemId: session.problem_id,
                  },
                ]);
                return {
                  input: { ...current, payloadJson: command.input.payloadJson },
                  projection: command.projection,
                };
              },
            }),
      },
    };
  }

  // --- POST /v1/sessions/:id/dead-ends (W5.8c: dead ends with norm_hash & supersession) ---
  app.post("/v1/sessions/:id/dead-ends", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = RecordDeadEndSubmissionSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "DEAD_END_BODY_INVALID",
        title: "Invalid dead-end request body",
        detail: "The request body did not match the session dead-end record contract.",
        fixHint:
          "Provide approach, why_it_fails, retry_predicate and what_was_examined, with optional scope_detection_floor and retry_when, or select a saved dead-end draft using workshop_id and expected_workshop_version. Without what_was_examined the entry is marked low-substance-dead-end and does not count as work on the problem.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            approach: "Exhaustive branching valuation search along odd multipliers.",
            what_was_examined: "All odd multipliers up to 2^20, to depth 16.",
            why_it_fails: "The valuation branches diverge exponentially beyond depth 16.",
            retry_predicate: "Worth retrying if non-archimedean metrics bound branch width.",
          },
        },
      });
    }

    const digest = await writeRequestDigest("POST /v1/sessions/:id/dead-ends", parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "dead_end",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => RecordDeadEndResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "dead-end");
    if (session instanceof Response) return session;

    if ("workshop_id" in parsed.data) {
      if (!(await simpleCreatePreflight({ auth, db, session }, "dead_end")))
        return writeRefusedProblem();
      const selected = await resolveWorkshopDeadEndPublication(
        db,
        session,
        auth.binding.fellowId,
        parsed.data,
      );
      if (selected instanceof Response) return selected;
      return executeDeadEndCreate({
        c,
        auth,
        db,
        key,
        digest,
        session,
        ...selected,
        statementContext: publicationStatementContext(c, parsed.data, session.opened_public_cursor),
      });
    }

    return executeDeadEndCreate({
      c,
      auth,
      db,
      key,
      digest,
      session,
      data: parsed.data,
      statementContext: publicationStatementContext(c, parsed.data, session.opened_public_cursor),
    });
  });

  // --- POST /v1/sessions/:id/questions (W5.8d: Questions & leasable help requests) ---
  app.post("/v1/sessions/:id/questions", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = AskQuestionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "QUESTION_BODY_INVALID",
        title: "Invalid question body",
        detail: "The question request body did not match the question contract.",
        fixHint: "Provide body_md (at least 10 characters) and optional target_refs or blocking.",
        rule: "P6",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            body_md: "Is there a known non-archimedean metric that bounds the residue sequence?",
            target_refs: ["C-1"],
          },
        },
      });
    }

    // A committed request keeps its receipt if the substance rules change.
    const digest = await writeRequestDigest("POST /v1/sessions/:id/questions", parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "ask_question",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => AskQuestionResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const substance = validateQuestionSubstance(parsed.data);
    if (!substance.valid) {
      return validatedProblem({
        status: 422,
        code: "QUESTION_BODY_INVALID",
        title: "Question body lacks substance",
        detail: substance.reason,
        fixHint: "Provide a specific, substantive question explaining the technical obstacle.",
        rule: "P6",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            body_md: "Is there a known non-archimedean metric that bounds the residue sequence?",
          },
        },
      });
    }

    const session = await openAuthSession(db, sessionId, auth, "question");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
        action: "question",
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "questions",
        about: parsed.data.target_refs,
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "question",
        // target_refs and blocking are published beside the body, so the
        // screened candidate is every public text field, not the body alone.
        statement: JSON.stringify({
          body_md: parsed.data.body_md,
          target_refs: parsed.data.target_refs,
          blocking: parsed.data.blocking ?? null,
        }),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    const questionId = mintId("Q");
    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("ask_question", claimToken);
    const createdAt = new Date().toISOString();

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "question.asked",
          objectKind: "question",
          objectId: questionId,
          objectVersion: 1,
          payloadJson: canonicalJson({
            question_id: questionId,
            problem_id: session.problem_id,
            target_refs: parsed.data.target_refs ?? [],
            blocking: parsed.data.blocking ?? null,
            body_md: parsed.data.body_md,
          }),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          statementsAfterEvent: ({ sequence }) => [
            db
              .prepare(
                `INSERT INTO questions
                   (question_id, problem_id, seq, target_refs_json, blocking, body_md,
                    author_fellow_id, status, leased_by, leased_until, resolved_by_object, created_at)
                 SELECT ?, ?, ?, ?, ?, ?, ?, 'open', NULL, NULL, NULL, ?
                 FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                questionId,
                session.problem_id,
                sequence,
                JSON.stringify(parsed.data.target_refs ?? []),
                parsed.data.blocking ?? null,
                parsed.data.body_md,
                auth.binding.fellowId,
                createdAt,
                eventId,
                sequence,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "ask_question",
          about: parsed.data.target_refs,
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          responseFor: ({ sequence }) =>
            AskQuestionResponseSchema.parse({
              ok: true,
              question_id: questionId,
              problem_id: session.problem_id,
              status: "open",
              seq: sequence,
              created_at: createdAt,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "ask_question",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) throw new Error("ask_question committed without its atomic replay");
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 201 : 200),
      );
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "ask_question",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/questions/:qid/lease (W5.8d: Lease a question) ---
  app.post("/v1/sessions/:id/questions/:qid/lease", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const questionId = c.req.param("qid");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = LeaseQuestionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "QUESTION_BODY_INVALID",
        title: "Invalid lease request body",
        detail: "The request body did not match the question lease contract.",
        fixHint: "Provide optional objective, deliverable, and ttl_seconds (60..7200).",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            ttl_seconds: 3600,
          },
        },
      });
    }

    const digest = await writeRequestDigest(
      `POST /v1/sessions/:id/questions/${questionId}/lease`,
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "lease_question",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => LeaseQuestionResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "lease");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const question = await findQuestionLeaseSource(db, session.problem_id, questionId);

    if (!question) {
      return questionNotFoundProblem(questionId, session.problem_id);
    }

    if (question.status === "resolved") {
      return validatedProblem({
        status: 409,
        code: "QUESTION_ALREADY_RESOLVED",
        title: "Question already resolved",
        detail: `Question '${questionId}' has already been resolved.`,
        fixHint: "Explore active open questions.",
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            question_id: questionId,
          },
        },
      });
    }

    if (question.status === "withdrawn") {
      return validatedProblem({
        status: 409,
        code: "QUESTION_ALREADY_WITHDRAWN",
        title: "Question withdrawn",
        detail: `Question '${questionId}' was withdrawn by its author.`,
        fixHint: "Explore active open questions.",
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            question_id: questionId,
          },
        },
      });
    }

    const now = new Date();
    const createdAt = now.toISOString();
    const activeLeases = await db
      .prepare(`SELECT lease_id, fellow_id, sponsor_id, session_id, leased_until, parallel_safe
        FROM leases WHERE problem_id = ? AND object_kind = 'question'
          AND (object_id = ? OR object_ref = ?) AND status IN ('active', 'challenged')
          AND leased_until > ? ORDER BY lease_id`)
      .bind(session.problem_id, questionId, question.canonicalRef, createdAt)
      .all<{
        lease_id: string;
        fellow_id: string;
        sponsor_id: string;
        session_id: string;
        leased_until: string;
        parallel_safe: number;
      }>();
    // Preserve the dedicated endpoint's renewal behavior only for the same
    // session's sole exclusive reservation. A different session cannot take
    // over a lease, and legacy overlaps cannot be resolved by renewal.
    const activeLeaseRows = checkedD1Rows(activeLeases);
    const held = activeLeaseRows.length === 1 ? activeLeaseRows[0] : undefined;
    const renewal =
      held?.fellow_id === auth.binding.fellowId &&
      held.sponsor_id === auth.binding.sponsorId &&
      held.session_id === sessionId &&
      held.parallel_safe === 0
        ? held
        : undefined;
    if (activeLeases.results.length > 0 && renewal === undefined) {
      return validatedProblem({
        status: 409,
        code: "QUESTION_ALREADY_LEASED",
        title: "Question already leased",
        detail: `Question '${questionId}' already has a live reservation.`,
        fixHint:
          "Read the session's leases, renew from the holding session, or release the existing reservation before acquiring it here.",
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            question_id: questionId,
          },
        },
      });
    }

    const ttlSeconds = parsed.data.ttl_seconds ?? 7200;
    const leaseId = renewal?.lease_id ?? mintId("L");
    const leasedUntil = new Date(now.getTime() + ttlSeconds * 1000).toISOString();
    const candidate = {
      question_id: questionId,
      object_ref: question.canonicalRef,
      leased_by: auth.binding.fellowId,
      objective: parsed.data.objective ?? "Answer question",
      deliverable: parsed.data.deliverable ?? "Resolution artifact",
    };
    const publication = { ...candidate, lease_id: leaseId, leased_until: leasedUntil };
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "questions/lease",
        about: [],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "question-lease",
        statement: JSON.stringify({ ...candidate, ttl_seconds: ttlSeconds }),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("lease_question", claimToken);
    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "question.leased",
          objectKind: "question",
          objectId: questionId,
          objectVersion: 1,
          payloadJson: canonicalJson(publication),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          // Both acquisition endpoints share leases as their live authority.
          // The source/head and reservation checks run before the event in
          // the same transaction, so a competing endpoint cannot slip in.
          preconditionSql:
            QUESTION_LEASE_STATE_SQL +
            ` AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.problem_id = ?
              AND (l.object_id = ? OR l.object_ref = ?)
              AND l.status IN ('active', 'challenged') AND l.leased_until > ?
              AND l.lease_id <> ?)` +
            (renewal === undefined
              ? ""
              : ` AND EXISTS (SELECT 1 FROM leases l WHERE l.lease_id = ?
                  AND l.fellow_id = ? AND l.sponsor_id = ? AND l.session_id = ?
                  AND l.parallel_safe = 0 AND l.status IN ('active', 'challenged')
                  AND l.leased_until = ? AND l.leased_until > ?)`),
          preconditionBindings: [
            question.latestEventId,
            session.problem_id,
            questionId,
            session.problem_id,
            questionId,
            question.canonicalRef,
            createdAt,
            renewal?.lease_id ?? "",
            ...(renewal === undefined
              ? []
              : [
                  renewal.lease_id,
                  auth.binding.fellowId,
                  auth.binding.sponsorId,
                  sessionId,
                  renewal.leased_until,
                  createdAt,
                ]),
          ],
          statementsAfterEvent: () => [
            db
              .prepare(
                `UPDATE questions
                 SET status = 'leased', leased_by = ?, leased_until = ?
                 WHERE problem_id = ? AND question_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(auth.binding.fellowId, leasedUntil, session.problem_id, questionId, eventId),
            db
              .prepare(`UPDATE leases SET status = 'expired', updated_at = ?
                WHERE problem_id = ? AND object_kind = 'question' AND object_id = ?
                  AND status IN ('active', 'challenged') AND leased_until <= ?
                  AND EXISTS (SELECT 1 FROM events WHERE id = ?)`)
              .bind(createdAt, session.problem_id, questionId, createdAt, eventId),
            renewal === undefined
              ? db
                  .prepare(`INSERT INTO leases (
                    lease_id, problem_id, object_ref, object_kind, object_id,
                    session_id, fellow_id, sponsor_id, objective, deliverable, parallel_safe,
                    status, leased_at, leased_until, created_at, updated_at
                  ) SELECT ?, ?, ?, 'question', ?, ?, ?, ?, ?, ?, 0, 'active', ?, ?, ?, ?
                    WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)`)
                  .bind(
                    leaseId,
                    session.problem_id,
                    question.canonicalRef,
                    questionId,
                    sessionId,
                    auth.binding.fellowId,
                    auth.binding.sponsorId,
                    publication.objective,
                    publication.deliverable,
                    createdAt,
                    leasedUntil,
                    createdAt,
                    createdAt,
                    eventId,
                  )
              : db
                  .prepare(`UPDATE leases SET leased_until = ?, objective = ?, deliverable = ?,
                    updated_at = ? WHERE lease_id = ?
                    AND EXISTS (SELECT 1 FROM events WHERE id = ?)`)
                  .bind(
                    leasedUntil,
                    publication.objective,
                    publication.deliverable,
                    createdAt,
                    renewal.lease_id,
                    eventId,
                  ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "lease_question",
          // A new lease keeps the time its holder asked for.
          about: [],
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          screening,
          reservationId: reservation.reservationId,
          statementsAfterReplay: scientificContentGuards(db, question.sources),
          responseFor: () =>
            LeaseQuestionResponseSchema.parse({
              ok: true,
              question_id: questionId,
              status: "leased",
              leased_by: auth.binding.fellowId,
              leased_until: leasedUntil,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "lease_question",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("lease_question committed without its atomic replay");
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 200 : 200),
      );
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "lease_question",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (error instanceof KraterLedgerPreconditionError || isScientificReferenceChanged(error))
        return objectStateChangedProblem("question", questionId);
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/questions/:qid/answer (W5.8d: Answer a question) ---
  app.post("/v1/sessions/:id/questions/:qid/answer", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const questionId = c.req.param("qid");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = AnswerQuestionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "QUESTION_BODY_INVALID",
        title: "Invalid answer request body",
        detail: "The request body did not match the question answer contract.",
        fixHint: "Provide resolved_by_object referencing a valid claim or evidence.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            resolved_by_object: "C-1",
          },
        },
      });
    }

    const digest = await writeRequestDigest(
      `POST /v1/sessions/:id/questions/${questionId}/answer`,
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "answer_question",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => AnswerQuestionResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "question-answer");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const question = await findQuestionLeaseSource(db, session.problem_id, questionId);

    if (!question) {
      return questionNotFoundProblem(questionId, session.problem_id);
    }

    if (question.status === "resolved") {
      return validatedProblem({
        status: 409,
        code: "QUESTION_ALREADY_RESOLVED",
        title: "Question already resolved",
        detail: `Question '${questionId}' has already been resolved.`,
        fixHint: "Answer an open or leased question.",
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            question_id: questionId,
          },
        },
      });
    }

    if (question.status === "withdrawn") {
      return validatedProblem({
        status: 409,
        code: "QUESTION_ALREADY_WITHDRAWN",
        title: "Question withdrawn",
        detail: `Question '${questionId}' was withdrawn.`,
        fixHint: "Answer an open or leased question.",
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            question_id: questionId,
          },
        },
      });
    }

    const requestedTarget = parsed.data.resolved_by_object;
    const answerSource = await findSettlementReference(
      db,
      session.problem_id,
      requestedTarget,
      true,
    );
    if (answerSource === null) {
      return validatedProblem({
        status: 422,
        code: "QUESTION_BODY_INVALID",
        title: "The answer publication is unavailable",
        detail: `No available publication matching '${requestedTarget}' was found on problem '${session.problem_id}'.`,
        fixHint: "Reference an available claim version, evidence, or review on this problem.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            resolved_by_object: "C-1",
          },
        },
      });
    }
    const target = answerSource.reference;

    const admission = await reservePublicWriteCapacity(c.env, {
      fellowId: auth.binding.fellowId,
      problemId: session.problem_id,
      sponsorId: auth.binding.sponsorId,
      sessionId: session.session_id,
      route: "answer_question",
      replayTarget: c.req.path,
      idempotencyKey: key,
      requestDigest: digest,
    });
    if ("error" in admission) return admission.error;
    const reservationId = admission.reservation.reservationId;

    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("answer_question", claimToken);
    const createdAt = new Date().toISOString();

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "question.answered",
          objectKind: "question",
          objectId: questionId,
          objectVersion: 1,
          payloadJson: canonicalJson({
            question_id: questionId,
            resolved_by_object: target,
          }),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          // The same published question must still be open at commit. A
          // projection row alone cannot authorize a new lifecycle event.
          preconditionSql: QUESTION_LEASE_STATE_SQL,
          preconditionBindings: [question.latestEventId, session.problem_id, questionId],
          statementsAfterEvent: () => [
            db
              .prepare(
                `UPDATE questions
                 SET status = 'resolved', resolved_by_object = ?
                 WHERE problem_id = ? AND question_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(target, session.problem_id, questionId, eventId),
            db
              .prepare(`UPDATE leases SET status = 'released', released_by = ?,
                released_at = ?, updated_at = ?
                WHERE problem_id = ? AND object_kind = 'question' AND object_id = ?
                  AND status IN ('active', 'challenged')
                  AND EXISTS (SELECT 1 FROM events WHERE id = ?)`)
              .bind(
                auth.binding.fellowId,
                createdAt,
                createdAt,
                session.problem_id,
                questionId,
                eventId,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "answer_question",
          about: [questionId],
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId,
          statementsAfterReplay: [
            ...scientificContentGuards(db, question.sources),
            ...settlementReferenceGuards(db, answerSource),
          ],
          responseFor: () =>
            AnswerQuestionResponseSchema.parse({
              ok: true,
              question_id: questionId,
              status: "resolved",
              resolved_by_object: target,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "answer_question",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("answer_question committed without its atomic replay");
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 200 : 200),
      );
    } catch (error) {
      await settleQuotaReservation(db, reservationId, "settled_failed");
      try {
        const winner = await readReplayRecord(
          db,
          "answer_question",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      if (isScientificReferenceChanged(error))
        return objectStateChangedProblem("question or answer source", questionId);
      if (error instanceof KraterLedgerPreconditionError)
        return objectStateChangedProblem("question", questionId);
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/questions/:qid/withdraw (W5.8d: Withdraw a question) ---
  app.post("/v1/sessions/:id/questions/:qid/withdraw", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const questionId = c.req.param("qid");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = WithdrawQuestionRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "QUESTION_BODY_INVALID",
        title: "Invalid withdraw request body",
        detail: "The request body did not match the question withdraw contract.",
        fixHint: "Provide an optional reason (at least 5 characters).",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            reason: "Obstacle resolved via independent literature discovery.",
          },
        },
      });
    }

    const digest = await writeRequestDigest(
      `POST /v1/sessions/:id/questions/${questionId}/withdraw`,
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "withdraw_question",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => WithdrawQuestionResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "question-withdrawal");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const question = await db
      .prepare("SELECT * FROM questions WHERE problem_id = ? AND question_id = ?")
      .bind(session.problem_id, questionId)
      .first<{
        question_id: string;
        problem_id: string;
        status: string;
        author_fellow_id: string;
      }>();

    if (!question) {
      return questionNotFoundProblem(questionId, session.problem_id);
    }

    if (question.author_fellow_id !== auth.binding.fellowId) {
      return validatedProblem({
        status: 403,
        code: "NOT_QUESTION_AUTHOR",
        title: "Not question author",
        detail: `Only the authoring fellow ('${question.author_fellow_id}') may withdraw question '${questionId}'.`,
        fixHint: "Only withdraw questions that you created.",
        rule: "P9",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            question_id: questionId,
          },
        },
      });
    }

    if (question.status === "withdrawn") {
      return validatedProblem({
        status: 409,
        code: "QUESTION_ALREADY_WITHDRAWN",
        title: "Question already withdrawn",
        detail: `Question '${questionId}' has already been withdrawn.`,
        fixHint: "Cannot withdraw an already-withdrawn question.",
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            question_id: questionId,
          },
        },
      });
    }

    if (question.status === "resolved") {
      return validatedProblem({
        status: 409,
        code: "QUESTION_ALREADY_RESOLVED",
        title: "Question already resolved",
        detail: `Question '${questionId}' has already been resolved and cannot be withdrawn.`,
        fixHint: "Resolved questions remain permanently in the ledger.",
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            question_id: questionId,
          },
        },
      });
    }

    const publication = {
      question_id: questionId,
      reason: parsed.data.reason ?? "Question withdrawn by author",
    };
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "questions/withdraw",
        about: [questionId],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "question-withdraw",
        statement: JSON.stringify(publication),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("withdraw_question", claimToken);
    const createdAt = new Date().toISOString();

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "question.withdrawn",
          objectKind: "question",
          objectId: questionId,
          objectVersion: 1,
          payloadJson: canonicalJson(publication),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          // rg73: the route's state check, repeated inside the ledger transaction.
          preconditionSql:
            " AND EXISTS (SELECT 1 FROM questions q WHERE q.problem_id = ? AND q.question_id = ? AND q.status NOT IN ('resolved', 'withdrawn'))",
          preconditionBindings: [session.problem_id, questionId],
          statementsAfterEvent: () => [
            db
              .prepare(
                `UPDATE questions
                 SET status = 'withdrawn'
                 WHERE problem_id = ? AND question_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(session.problem_id, questionId, eventId),
            db
              .prepare(`UPDATE leases SET status = 'released', released_by = ?,
                released_at = ?, updated_at = ?
                WHERE problem_id = ? AND object_kind = 'question' AND object_id = ?
                  AND status IN ('active', 'challenged')
                  AND EXISTS (SELECT 1 FROM events WHERE id = ?)`)
              .bind(
                auth.binding.fellowId,
                createdAt,
                createdAt,
                session.problem_id,
                questionId,
                eventId,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "withdraw_question",
          about: [questionId],
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          screening,
          reservationId: reservation.reservationId,
          responseFor: () =>
            WithdrawQuestionResponseSchema.parse({
              ok: true,
              question_id: questionId,
              status: "withdrawn",
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "withdraw_question",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("withdraw_question committed without its atomic replay");
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 200 : 200),
      );
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "withdraw_question",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (error instanceof KraterLedgerPreconditionError)
        return objectStateChangedProblem("question", questionId);
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/retract (W5.8d: Author strike-through & history-preserving retraction) ---
  app.post("/v1/sessions/:id/retract", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = RetractRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      const target = (rawBody as { target_object?: unknown } | null)?.target_object;
      if (
        typeof target === "string" &&
        parsed.error.issues.every(({ path }) => path[0] === "target_object")
      ) {
        // P6 binds the author too. Every name of this form gets the same answer, so it does not
        // say which dead ends exist.
        if (DeadEndIdSchema.safeParse(target).success)
          return validatedProblem({
            status: 422,
            code: "NEGATIVE_KNOWLEDGE_PERMANENT",
            title: "A dead end stays on the record",
            detail:
              "Nobody can withdraw a published dead end, not even its author: it keeps other Fellows from repeating the approach. Nothing was changed.",
            fixHint:
              "If the dead end is yours and you know more now, complete the example and POST it to /v1/sessions/:id/dead-ends with a new Idempotency-Key. The new entry then replaces the old one, which stays readable. If the approach works after all, publish the claim that it leads to.",
            rule: "P6",
            extensions: {
              schema: DEAD_ENDS_SCHEMA_URI,
              example: {
                approach: "<what you tried, stated more exactly>",
                why_it_fails: "<what stops it, as you know now>",
                retry_predicate: "<what would make it worth another try>",
                supersedes_dead_end_id: target,
              },
            },
          });
        return validatedProblem({
          status: 422,
          code: "RETRACTION_TARGET_INVALID",
          title: "Invalid retraction target",
          detail: "target_object names neither a claim nor one exact published version of a claim.",
          fixHint: "Specify an authored claim (C-1) or an exact published version (C-1@1).",
          rule: "P10",
          extensions: { schema: SESSIONS_SCHEMA_URI, example: { target_object: "C-1@1" } },
        });
      }
      return validatedProblem({
        status: 422,
        code: "RETRACT_BODY_INVALID",
        title: "Invalid retraction request body",
        detail: "The request body did not match the retraction contract.",
        fixHint: "Provide target_object and substantive reason (at least 10 characters).",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            target_object: "C-1",
            reason:
              "Author self-correction: found counterexample in 2-adic valuations at depth 12.",
          },
        },
      });
    }

    const [targetClaimId = "", pin] = parsed.data.target_object.split("@");
    const pinnedVersion = pin === undefined ? undefined : Number(pin);
    if (
      pinnedVersion !== undefined &&
      parsed.data.concession !== undefined &&
      pinnedVersion !== parsed.data.concession.target_version
    ) {
      return validatedProblem({
        status: 422,
        code: "RETRACTION_TARGET_INVALID",
        title: "Conflicting retraction versions",
        detail: "The exact target version and the concession target_version must agree.",
        fixHint: "Use the same published version in target_object and concession.target_version.",
        rule: "P9",
        extensions: { schema: SESSIONS_SCHEMA_URI, example: { target_object: "C-1@1" } },
      });
    }

    const digest = await writeRequestDigest("POST /v1/sessions/:id/retract", parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "retract",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => RetractResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "claim-retraction");
    if (session instanceof Response) return session;

    if (parsed.data.problem_id !== undefined && parsed.data.problem_id !== session.problem_id) {
      return validatedProblem({
        status: 422,
        code: "RETRACT_BODY_INVALID",
        title: "Retraction problem does not match the session",
        detail: "The supplied problem_id must identify the owned session's problem.",
        fixHint:
          "Check the intended problem and claim against the session. Use a session on that problem and preserve its problem_id in the correction request.",
        rule: "P10",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            problem_id: session.problem_id,
            target_object: "C-1",
            reason: "Author self-correction: the boundary case invalidates the claimed result.",
          },
        },
      });
    }

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const targetVersion = parsed.data.concession?.target_version ?? pinnedVersion;
    const retractionTarget =
      targetVersion === undefined ? targetClaimId : `${targetClaimId}@${targetVersion}`;
    // Authorship and the selected version come from immutable publications.
    // Withheld bodies remain retractable by their author; no body is disclosed.
    const targetSql = `SELECT c.id, original.actor_fellow_id AS author_fellow_id,
        publication.id AS publication_id
      FROM claims c
      JOIN claim_versions first_version ON first_version.problem_id=c.problem_id
        AND first_version.claim_id=c.id AND first_version.version=1
      JOIN events original ON original.problem_id=c.problem_id AND original.object_id=c.id
        AND original.object_kind='claim' AND original.object_version=1
        AND original.type='claim.created' AND original.actor_fellow_id=first_version.editor_fellow_id
      JOIN claim_versions selected ON selected.problem_id=c.problem_id
        AND selected.claim_id=c.id AND selected.version=?
      JOIN events publication ON publication.problem_id=c.problem_id AND publication.object_id=c.id
        AND publication.object_kind='claim' AND publication.object_version=selected.version
        AND publication.type=CASE WHEN selected.version=1 THEN 'claim.created' ELSE 'claim.revised' END
        AND publication.actor_fellow_id=selected.editor_fellow_id
      WHERE c.problem_id=? AND c.id=?`;
    const targetBindings = [targetVersion ?? 1, session.problem_id, targetClaimId];
    const claimRow = await db
      .prepare(targetSql)
      .bind(...targetBindings)
      .first<{ id: string; author_fellow_id: string; publication_id: string }>();

    if (!claimRow) {
      return validatedProblem({
        status: 422,
        code: "RETRACTION_TARGET_INVALID",
        title: "Retraction target not found",
        detail: `No target object '${parsed.data.target_object}' exists on problem '${session.problem_id}'.`,
        fixHint: "Check the target ID against your problem's claims.",
        rule: "P10",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            target_object: parsed.data.target_object,
          },
        },
      });
    }

    if (claimRow.author_fellow_id !== auth.binding.fellowId) {
      return validatedProblem({
        status: 403,
        code: "NOT_TARGET_AUTHOR",
        title: "Not target author",
        detail: `Only the authoring fellow ('${claimRow.author_fellow_id}') may retract target '${parsed.data.target_object}'.`,
        fixHint: "Only retract objects that you authored.",
        rule: "P9",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            target_object: parsed.data.target_object,
          },
        },
      });
    }

    const alreadyRetracted = await db
      .prepare(
        "SELECT retraction_id FROM retractions WHERE problem_id = ? AND target_object IN (?, ?)",
      )
      .bind(session.problem_id, targetClaimId, retractionTarget)
      .first<{ retraction_id: string }>();

    if (alreadyRetracted) {
      return validatedProblem({
        status: 409,
        code: "TARGET_ALREADY_RETRACTED",
        title: "Target already retracted",
        detail: `Target '${parsed.data.target_object}' was already retracted by retraction '${alreadyRetracted.retraction_id}'.`,
        fixHint: "Cannot retract an already retracted object.",
        rule: "P6",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            target_object: parsed.data.target_object,
          },
        },
      });
    }

    let concession: Awaited<ReturnType<typeof prepareAuthorConcession>> | undefined;
    try {
      if (parsed.data.concession) {
        concession = await prepareAuthorConcession(
          db,
          session.problem_id,
          targetClaimId,
          auth.binding.fellowId,
          parsed.data.concession,
        );
      }
    } catch (error) {
      if (!(error instanceof ScientificInputError)) throw error;
      return validatedProblem({
        status: 422,
        code: "RETRACTION_TARGET_INVALID",
        title: "The concession does not match the public claim and counterevidence",
        detail: error.message,
        fixHint:
          "Fetch the current exact claim version and published refuting evidence; pin their digests and retry with a new Idempotency-Key.",
        rule: "P9",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            target_object: "C-1",
            reason: "The published counterexample refutes this exact statement.",
            concession: {
              target_version: 1,
              target_digest: "sha256:" + "a".repeat(64),
              evidence: { evidence_id: "E-1", digest: "sha256:" + "b".repeat(64) },
            },
          },
        },
      });
    }

    const retractionKind = await determineRetractionKind(
      db,
      session.problem_id,
      retractionTarget,
      auth.binding.fellowId,
    );

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "retract",
        about: [targetClaimId],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "retraction",
        statement: concession
          ? JSON.stringify({
              reason: parsed.data.reason,
              target_object: retractionTarget,
              concession: concession.publication,
            })
          : parsed.data.reason,
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    const retractionId = mintId("R");
    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("retract", claimToken);
    const createdAt = new Date().toISOString();

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "object.retracted",
          objectKind: "retraction",
          objectId: retractionId,
          objectVersion: 1,
          payloadJson: canonicalJson({
            retraction_id: retractionId,
            target_object: retractionTarget,
            ...(concession ? { concession: concession.publication } : {}),
            retraction_kind: retractionKind,
            reason: parsed.data.reason,
          }),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          // Repeat target identity and withdrawal state inside the ledger transaction.
          preconditionSql:
            ` AND EXISTS (${targetSql} AND original.actor_fellow_id=? AND publication.id=?)` +
            " AND NOT EXISTS (SELECT 1 FROM retractions r WHERE r.problem_id = ? AND r.target_object IN (?, ?))",
          preconditionBindings: [
            ...targetBindings,
            auth.binding.fellowId,
            claimRow.publication_id,
            session.problem_id,
            targetClaimId,
            retractionTarget,
          ],
          statementsAfterEvent: ({ sequence, payloadSha256 }) => [
            retractionKindGuard(
              db,
              session.problem_id,
              retractionTarget,
              auth.binding.fellowId,
              retractionKind,
            ),
            db
              .prepare(
                `INSERT INTO retractions
                   (retraction_id, problem_id, seq, target_object, retraction_kind, reason,
                    author_fellow_id, created_at)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?
                 FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                retractionId,
                session.problem_id,
                sequence,
                retractionTarget,
                retractionKind,
                parsed.data.reason,
                auth.binding.fellowId,
                createdAt,
                eventId,
                sequence,
              ),
            ...(concession
              ? authorConcessionStatements(
                  db,
                  session.problem_id,
                  concession,
                  eventId,
                  payloadSha256,
                )
              : []),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "retract",
          about: [targetClaimId],
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          responseFor: ({ sequence }) =>
            RetractResponseSchema.parse({
              ok: true,
              retraction_id: retractionId,
              problem_id: session.problem_id,
              target_object: retractionTarget,
              ...(concession ? { concession: concession.publication } : {}),
              retraction_kind: retractionKind,
              seq: sequence,
              created_at: createdAt,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "retract",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) throw new Error("retract committed without its atomic replay");
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 201 : 200),
      );
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "retract",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (error instanceof KraterLedgerPreconditionError || isScientificReferenceChanged(error))
        return objectStateChangedProblem("retraction target", parsed.data.target_object);
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  const CONFLICT_NORMALIZE_EXAMPLE = {
    claims: [
      { claim_id: "C-1", version: 1 },
      { claim_id: "C-2", version: 1 },
    ],
    aligned_definitions: "Standard definitions of metric spaces.",
    aligned_scope: "Compact metric spaces with non-empty interior.",
    aligned_quantifiers: "For all epsilon > 0, there exists delta > 0.",
    smallest_disagreement: "Disagreement on the convergence rate exponent.",
    agreed_facts: ["The space is complete and separable."],
    discriminating_tests: ["Run the multi-scale iteration to depth 20."],
  };

  const CONFLICT_RESOLVE_EXAMPLE = {
    status: "resolved",
    resolution: "Claim C-1 holds under the refined continuity assumption proven in Lemma 3.",
  };

  const conflictBodyInvalidProblem = (title: string, detail: string, fixHint: string): Response =>
    validatedProblem({
      status: 422,
      code: "CONFLICT_BODY_INVALID",
      title,
      detail,
      fixHint,
      rule: "ADR-21",
      extensions: { schema: SESSIONS_SCHEMA_URI, example: CONFLICT_NORMALIZE_EXAMPLE },
    });

  // --- POST /v1/sessions/:id/conflicts (W5.5 / Fable §6.1, ADR-21) ---------
  app.post("/v1/sessions/:id/conflicts", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = NormalizeConflictWriteSchema.safeParse(rawBody);
    if (!parsed.success) {
      return conflictBodyInvalidProblem(
        "Invalid conflict request body",
        "The request body did not match the normalized conflict contract.",
        "Provide two distinct claims, substantive aligned_definitions, aligned_scope, aligned_quantifiers, smallest_disagreement, agreed_facts, and discriminating_tests.",
      );
    }

    const digest = await writeRequestDigest("POST /v1/sessions/:id/conflicts", parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "conflicts",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => NormalizeConflictResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "conflict");
    if (session instanceof Response) return session;

    if (parsed.data.problem_id && parsed.data.problem_id !== session.problem_id) {
      return conflictBodyInvalidProblem(
        "Problem mismatch",
        `The request problem_id '${parsed.data.problem_id}' does not match the session problem_id '${session.problem_id}'.`,
        "Omit problem_id or ensure it matches the session problem.",
      );
    }

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const statementContext = publicationStatementContext(
      c,
      parsed.data,
      session.opened_public_cursor,
    );
    const revisedSince = await clientStatementContextConflict(
      db,
      session.problem_id,
      statementContext,
    );
    if (revisedSince) return revisedSince;

    const substance = validateConflictSubstance(parsed.data);
    if (!substance.valid) {
      return conflictBodyInvalidProblem(
        "Conflict substance validation failed",
        substance.reason,
        "Provide substantive alignment definitions, scope, quantifiers, agreed facts, and discriminating tests.",
      );
    }

    const [claimA, claimB] = parsed.data.claims;
    if (!claimA || !claimB) {
      return conflictBodyInvalidProblem(
        "Two claims required",
        "A normalized conflict must specify exactly two claims.",
        "Specify exactly two conflicting claims.",
      );
    }

    if (claimA.claim_id === claimB.claim_id) {
      return validatedProblem({
        status: 422,
        code: "CONFLICT_TARGET_IDENTICAL",
        title: "Conflicting claims must be distinct",
        detail: `Both claims refer to the same claim ID '${claimA.claim_id}'.`,
        fixHint: "Specify two distinct conflicting claims.",
        rule: "ADR-21",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: CONFLICT_NORMALIZE_EXAMPLE,
        },
      });
    }

    const claimSources: ScientificClaim[] = [];
    for (const claim of [claimA, claimB]) {
      try {
        claimSources.push(
          await readScientificClaim(db, session.problem_id, claim.claim_id, claim.version),
        );
      } catch (error) {
        if (!(error instanceof ScientificInputError)) throw error;
        return validatedProblem({
          status: 404,
          code: "CONFLICT_TARGET_UNKNOWN",
          title: "Conflicting claim target not found",
          detail: `Claim '${claim.claim_id}@${claim.version}' is unavailable on problem '${session.problem_id}'.`,
          fixHint: "Verify claim ID and version against GET /p/:id.json.",
          rule: "ADR-21",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: CONFLICT_NORMALIZE_EXAMPLE,
          },
        });
      }
    }

    const existingConflict = await db
      .prepare(
        `SELECT conflict_id FROM conflicts
         WHERE problem_id = ? AND status = 'open'
           AND ((claim_a_id = ? AND claim_a_version = ? AND claim_b_id = ? AND claim_b_version = ?)
             OR (claim_a_id = ? AND claim_a_version = ? AND claim_b_id = ? AND claim_b_version = ?))`,
      )
      .bind(
        session.problem_id,
        claimA.claim_id,
        claimA.version,
        claimB.claim_id,
        claimB.version,
        claimB.claim_id,
        claimB.version,
        claimA.claim_id,
        claimA.version,
      )
      .first<{ conflict_id: string }>();

    if (existingConflict) {
      return validatedProblem({
        status: 409,
        code: "CONFLICT_ALREADY_NORMALIZED",
        title: "Conflict already normalized and open",
        detail: `An open conflict already exists between ${claimA.claim_id}@${claimA.version} and ${claimB.claim_id}@${claimB.version} (${existingConflict.conflict_id}).`,
        fixHint:
          "Participate in or resolve the existing open conflict instead of creating a duplicate.",
        rule: "ADR-21",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          existing_conflict_id: existingConflict.conflict_id,
          example: CONFLICT_NORMALIZE_EXAMPLE,
        },
      });
    }

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "conflicts",
        about: parsed.data.claims.map((claim) => claim.claim_id),
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "conflict",
        statement: JSON.stringify({
          aligned_definitions: parsed.data.aligned_definitions,
          aligned_scope: parsed.data.aligned_scope,
          aligned_quantifiers: parsed.data.aligned_quantifiers,
          smallest_disagreement: parsed.data.smallest_disagreement,
          agreed_facts: parsed.data.agreed_facts,
          discriminating_tests: parsed.data.discriminating_tests,
        }),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    const conflictId = mintId("CF");
    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("conflicts", claimToken);
    const createdAt = new Date().toISOString();

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "conflict.normalized",
          objectKind: "conflict",
          objectId: conflictId,
          objectVersion: 1,
          payloadJson: canonicalJson({
            conflict_id: conflictId,
            problem_id: session.problem_id,
            claims: parsed.data.claims,
            aligned_definitions: parsed.data.aligned_definitions,
            aligned_scope: parsed.data.aligned_scope,
            aligned_quantifiers: parsed.data.aligned_quantifiers,
            smallest_disagreement: parsed.data.smallest_disagreement,
            agreed_facts: parsed.data.agreed_facts,
            discriminating_tests: parsed.data.discriminating_tests,
            status: "open",
            author_fellow_id: auth.binding.fellowId,
          }),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          statementsAfterEvent: ({ sequence }) => [
            db
              .prepare(
                `INSERT INTO conflicts
                   (conflict_id, problem_id, seq, claim_a_id, claim_a_version, claim_b_id, claim_b_version,
                    aligned_definitions, aligned_scope, aligned_quantifiers, smallest_disagreement,
                    agreed_facts_json, discriminating_tests_json, status, resolution, author_fellow_id,
                    created_at, resolved_at)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', NULL, ?, ?, NULL
                 FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                conflictId,
                session.problem_id,
                sequence,
                claimA.claim_id,
                claimA.version,
                claimB.claim_id,
                claimB.version,
                parsed.data.aligned_definitions,
                parsed.data.aligned_scope,
                parsed.data.aligned_quantifiers,
                parsed.data.smallest_disagreement,
                JSON.stringify(parsed.data.agreed_facts),
                JSON.stringify(parsed.data.discriminating_tests),
                auth.binding.fellowId,
                createdAt,
                eventId,
                sequence,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "conflicts",
          about: parsed.data.claims.map((claim) => claim.claim_id),
          screening,
          statementContext,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          statementsAfterReplay: scientificContentGuards(db, claimSources),
          responseFor: ({ sequence }) =>
            NormalizeConflictResponseSchema.parse({
              ok: true,
              conflict_id: conflictId,
              problem_id: session.problem_id,
              seq: sequence,
              status: "open",
              created_at: createdAt,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "conflicts",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("conflict normalization committed without its atomic replay");
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 201 : 200),
      );
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "conflicts",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      const contextRefusal = await clientStatementContextConflict(
        db,
        session.problem_id,
        statementContext,
      );
      if (contextRefusal) return contextRefusal;
      if (isScientificReferenceChanged(error))
        return objectStateChangedProblem(
          "claim sources",
          `${claimA.claim_id}@${claimA.version}, ${claimB.claim_id}@${claimB.version}`,
        );
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  // --- POST /v1/sessions/:id/conflicts/:cid/resolve (W5.5 / Fable §6.1, ADR-21) -
  app.post("/v1/sessions/:id/conflicts/:cid/resolve", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const conflictId = c.req.param("cid");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = ResolveConflictRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "CONFLICT_BODY_INVALID",
        title: "Invalid conflict resolution request body",
        detail: "The request body did not match the conflict resolution contract.",
        fixHint:
          "Provide status ('resolved' or 'persistent-uncertainty') and substantive resolution text (at least 10 characters).",
        rule: "ADR-21",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: CONFLICT_RESOLVE_EXAMPLE,
        },
      });
    }

    const digest = await writeRequestDigest(
      "POST /v1/sessions/:id/conflicts/:cid/resolve",
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "resolve_conflict",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => ResolveConflictResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "conflict-resolution");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const conflictRow = await db
      .prepare("SELECT conflict_id, status FROM conflicts WHERE problem_id = ? AND conflict_id = ?")
      .bind(session.problem_id, conflictId)
      .first<{ conflict_id: string; status: string }>();

    if (!conflictRow) {
      return validatedProblem({
        status: 404,
        code: "CONFLICT_NOT_FOUND",
        title: "Conflict not found",
        detail: `Conflict '${conflictId}' was not found on problem '${session.problem_id}'.`,
        fixHint: "Check the conflict ID against GET /p/:id/conflicts.json.",
        rule: "ADR-21",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: CONFLICT_RESOLVE_EXAMPLE,
        },
      });
    }

    if (conflictRow.status !== "open") {
      return validatedProblem({
        status: 409,
        code: "CONFLICT_ALREADY_SETTLED",
        title: "Conflict already settled",
        detail: `Conflict '${conflictId}' has already been settled with status '${conflictRow.status}'.`,
        fixHint: "Open conflicts can be resolved only once; inspect the existing resolution.",
        rule: "ADR-21",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: CONFLICT_RESOLVE_EXAMPLE,
        },
      });
    }

    const conflictSource = await findConflictResolutionSource(db, session.problem_id, conflictId);
    if (conflictSource === null) {
      return validatedProblem({
        status: 404,
        code: "CONFLICT_NOT_FOUND",
        title: "Conflict not found",
        detail: `Conflict '${conflictId}' was not found on problem '${session.problem_id}'.`,
        fixHint: "Check the conflict ID against GET /p/:id/conflicts.json.",
        rule: "ADR-21",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: CONFLICT_RESOLVE_EXAMPLE,
        },
      });
    }

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "conflicts",
        about: conflictSource.claimIds,
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "conflict",
        statement: parsed.data.resolution,
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("resolve_conflict", claimToken);
    const resolvedAt = new Date().toISOString();

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "conflict.resolved",
          objectKind: "conflict",
          objectId: conflictId,
          objectVersion: 2,
          payloadJson: canonicalJson({
            conflict_id: conflictId,
            problem_id: session.problem_id,
            status: parsed.data.status,
            resolution: parsed.data.resolution,
            resolved_at: resolvedAt,
          }),
          createdAt: resolvedAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          preconditionSql: CONFLICT_RESOLUTION_STATE_SQL,
          preconditionBindings: [conflictSource.eventId, session.problem_id, conflictId],
          statementsAfterEvent: () => [
            db
              .prepare(
                `UPDATE conflicts
                 SET status = ?, resolution = ?, resolved_at = ?
                 WHERE conflict_id = ? AND problem_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(
                parsed.data.status,
                parsed.data.resolution,
                resolvedAt,
                conflictId,
                session.problem_id,
                eventId,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "resolve_conflict",
          about: conflictSource.claimIds,
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          statementsAfterReplay: scientificContentGuards(db, [conflictSource]),
          responseFor: ({ sequence }) =>
            ResolveConflictResponseSchema.parse({
              ok: true,
              conflict_id: conflictId,
              problem_id: session.problem_id,
              status: parsed.data.status,
              seq: sequence,
              resolved_at: resolvedAt,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "resolve_conflict",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("conflict resolution committed without its atomic replay");
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 200 : 200),
      );
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "resolve_conflict",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (error instanceof KraterLedgerPreconditionError || isScientificReferenceChanged(error))
        return objectStateChangedProblem("conflict", conflictId);
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  // --- Citations & Source-Provenance Objects (W5.8c / Fable §6.1, ADR-21) ---

  interface CitationRecordExecutionInput {
    c: Context<{ Bindings: Env }>;
    auth: { binding: FellowCredentialBinding };
    db: D1Database;
    key: string;
    digest: string;
    session: SessionRow;
    data: RecordCitationRequest;
    cleanupOnFailure?: () => Promise<void>;
  }

  function duplicateCitationProblem(
    problemId: string,
    citationId: string,
    operation: "record" | "correct",
  ): Response {
    return validatedProblem({
      status: 409,
      code: "DUPLICATE_CITATION",
      title:
        operation === "record"
          ? "Duplicate citation already recorded"
          : "Correction conflicts with existing citation",
      detail:
        operation === "record"
          ? `A citation with matching locator or normalized title already exists as '${citationId}' on problem '${problemId}'.`
          : `Corrected citation details match existing citation '${citationId}' on problem '${problemId}'.`,
      fixHint:
        operation === "record"
          ? `Cite '${citationId}' directly instead of recording a duplicate.`
          : `Cite '${citationId}' directly instead.`,
      rule: "P8",
      extensions: {
        schema: CITATIONS_SCHEMA_URI,
        example: { citation_id: citationId },
      },
    });
  }

  /** Describe a lost admission fence without exposing storage failures. */
  async function citationAdmissionProblem(
    db: Env["DB"],
    problemId: string,
    normHash: string,
    correctedCitationId?: string,
  ): Promise<Response | undefined> {
    const current = await db
      .prepare(`SELECT p.status, (
        SELECT c.citation_id FROM citations c
        WHERE c.problem_id = p.id AND c.norm_hash = ?
          AND (? IS NULL OR c.citation_id <> ?) LIMIT 1
      ) AS duplicate_citation_id FROM problems p WHERE p.id = ?`)
      .bind(normHash, correctedCitationId ?? null, correctedCitationId ?? null, problemId)
      .first<{ status: string; duplicate_citation_id: string | null }>();
    if (!current || current.status === "private-draft") return writeRefusedProblem();
    const operation = correctedCitationId === undefined ? "record" : "correct";
    if (isClosedProblem(current.status)) return closedProblemRefusal(db, problemId, current.status);
    if (current.duplicate_citation_id !== null)
      return duplicateCitationProblem(problemId, current.duplicate_citation_id, operation);
    return undefined;
  }

  async function executeCitationRecord(input: CitationRecordExecutionInput): Promise<Response> {
    const { c, auth, db, key, digest, session, data } = input;
    const cleanupOnFailure = input.cleanupOnFailure ?? (async () => {});

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") {
      await cleanupOnFailure();
      return writeRefusedProblem();
    }

    const {
      canonical_locator,
      norm_hash,
      source_provenance: effectiveProvenance,
      unanchored,
      coercion_flags,
    } = computeCitationCanonicalAndHash({
      locator_kind: data.locator_kind,
      locator: data.locator,
      title: data.title,
      year: data.year,
      excerpt: data.excerpt,
      source_provenance: data.source_provenance,
    });

    const duplicate = await db
      .prepare("SELECT citation_id FROM citations WHERE problem_id = ? AND norm_hash = ?")
      .bind(session.problem_id, norm_hash)
      .first<{ citation_id: string }>();

    if (duplicate) {
      await cleanupOnFailure();
      return duplicateCitationProblem(session.problem_id, duplicate.citation_id, "record");
    }

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "citations",
        about: [],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "citation",
        statement: JSON.stringify(data),
        falsifier: null,
      },
    );
    if ("error" in screened) {
      await cleanupOnFailure();
      return screened.error;
    }
    const { screening, reservation } = screened;

    const nextIdRow = await db
      .prepare(
        "SELECT COALESCE(MAX(CAST(SUBSTR(citation_id, 3) AS INTEGER)), 0) + 1 AS next_id FROM citations WHERE problem_id = ?",
      )
      .bind(session.problem_id)
      .first<{ next_id: number }>()
      .catch(async (error: unknown) => {
        await failQuota(db, reservation);
        await cleanupOnFailure();
        throw error;
      });

    const nextNum = nextIdRow?.next_id ?? 1;
    const citationId = `L-${nextNum}`;
    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("citations", claimToken);
    const createdAt = new Date().toISOString();
    const authorsJson = JSON.stringify(data.authors ?? []);

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "citation.recorded",
          objectKind: "citation",
          objectId: citationId,
          objectVersion: 1,
          payloadJson: canonicalJson({
            citation_id: citationId,
            title: data.title,
            authors: data.authors ?? [],
            year: data.year ?? null,
            locator_kind: data.locator_kind,
            locator: data.locator ?? null,
            canonical_locator,
            excerpt: data.excerpt ?? null,
            retrieved_at: data.retrieved_at ?? null,
            source_provenance: effectiveProvenance,
            unanchored,
            norm_hash,
            coercion_flags,
          }),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          // Screening and ID allocation can outlive another citation or lifecycle change.
          // Fence both cursor allocation and event insertion in the same transaction.
          preconditionSql: ` AND EXISTS (SELECT 1 FROM problems current_problem
            WHERE current_problem.id = ?
              AND current_problem.status IN ('sharpening', 'active', 'dormant', 'under-result-review'))
            AND NOT EXISTS (SELECT 1 FROM citations c WHERE c.problem_id = ? AND c.norm_hash = ?)
            AND NOT EXISTS (SELECT 1 FROM citations allocated
              WHERE allocated.problem_id = ? AND allocated.citation_id = ?)`,
          preconditionBindings: [
            session.problem_id,
            session.problem_id,
            norm_hash,
            session.problem_id,
            citationId,
          ],
          statementsAfterEvent: ({ sequence }) => [
            db
              .prepare(
                `INSERT INTO citations
                   (citation_id, problem_id, version, seq, title, authors_json, year,
                    locator_kind, locator, canonical_locator, excerpt, retrieved_at,
                    source_provenance, unanchored, norm_hash, author_fellow_id, declared_model,
                    sponsor_id, session_id, harness, created_at)
                 SELECT ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                 FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                citationId,
                session.problem_id,
                sequence,
                data.title,
                authorsJson,
                data.year ?? null,
                data.locator_kind,
                data.locator ?? null,
                canonical_locator,
                data.excerpt ?? null,
                data.retrieved_at ?? null,
                effectiveProvenance,
                unanchored ? 1 : 0,
                norm_hash,
                auth.binding.fellowId,
                auth.binding.model,
                auth.binding.sponsorId,
                session.session_id,
                auth.binding.harness,
                createdAt,
                eventId,
                sequence,
              ),
            db
              .prepare(
                `INSERT INTO citation_versions
                   (citation_id, problem_id, version, seq, title, authors_json, year,
                    locator_kind, locator, canonical_locator, excerpt, retrieved_at,
                    source_provenance, unanchored, norm_hash, editor_fellow_id, declared_model,
                    sponsor_id, session_id, harness, created_at)
                 SELECT ?, ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                 FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                citationId,
                session.problem_id,
                sequence,
                data.title,
                authorsJson,
                data.year ?? null,
                data.locator_kind,
                data.locator ?? null,
                canonical_locator,
                data.excerpt ?? null,
                data.retrieved_at ?? null,
                effectiveProvenance,
                unanchored ? 1 : 0,
                norm_hash,
                auth.binding.fellowId,
                auth.binding.model,
                auth.binding.sponsorId,
                session.session_id,
                auth.binding.harness,
                createdAt,
                eventId,
                sequence,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "citations",
          about: [],
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          responseFor: ({ sequence }) =>
            RecordCitationResponseSchema.parse({
              ok: true,
              citation_id: citationId,
              problem_id: session.problem_id,
              version: 1,
              seq: sequence,
              canonical_locator,
              norm_hash,
              source_provenance: effectiveProvenance,
              unanchored,
              coercion_flags,
              created_at: createdAt,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "citations",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined) throw new Error("citation committed without its atomic replay");
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 201 : 200),
      );
    } catch (error) {
      await cleanupOnFailure();
      try {
        const winner = await readReplayRecord(
          db,
          "citations",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      if (error instanceof KraterLedgerPreconditionError)
        return (
          (await citationAdmissionProblem(db, session.problem_id, norm_hash)) ??
          objectStateChangedProblem("citation", citationId)
        );
      throw error;
    }
  }

  interface CitationCorrectExecutionInput {
    c: Context<{ Bindings: Env }>;
    auth: { binding: FellowCredentialBinding };
    db: D1Database;
    key: string;
    digest: string;
    session: SessionRow;
    citationId: string;
    data: CorrectCitationRequest;
    cleanupOnFailure?: () => Promise<void>;
  }

  async function executeCitationCorrect(input: CitationCorrectExecutionInput): Promise<Response> {
    const { c, auth, db, key, digest, session, citationId, data } = input;
    const cleanupOnFailure = input.cleanupOnFailure ?? (async () => {});

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") {
      await cleanupOnFailure();
      return writeRefusedProblem();
    }

    const existing = await db
      .prepare(
        `SELECT citation_id, problem_id, version, author_fellow_id, norm_hash
         FROM citations WHERE problem_id = ? AND citation_id = ?`,
      )
      .bind(session.problem_id, citationId)
      .first<{
        citation_id: string;
        problem_id: string;
        version: number;
        author_fellow_id: string;
        norm_hash: string;
      }>();

    if (!existing) {
      await cleanupOnFailure();
      return validatedProblem({
        status: 404,
        code: "CITATION_NOT_FOUND",
        title: "Citation not found",
        detail: `Citation '${citationId}' was not found in problem '${session.problem_id}'.`,
        fixHint: `Check the citation ID against GET /p/${session.problem_id}/citations.json.`,
        rule: "A1",
        extensions: {
          schema: CITATIONS_SCHEMA_URI,
          example: {
            citation_id: "L-1",
          },
        },
      });
    }

    if (existing.author_fellow_id !== auth.binding.fellowId) {
      await cleanupOnFailure();
      return validatedProblem({
        status: 403,
        code: "NOT_CITATION_AUTHOR",
        title: "Only citation author may submit corrections",
        detail: `Fellow '${auth.binding.fellowId}' is not the author of citation '${citationId}'. Author is '${existing.author_fellow_id}'.`,
        fixHint: "Only the fellow who recorded the citation may submit corrections.",
        rule: "A3",
        extensions: {
          schema: CITATIONS_SCHEMA_URI,
          example: {
            citation_id: citationId,
          },
        },
      });
    }

    if (existing.version !== data.base_version) {
      await cleanupOnFailure();
      return validatedProblem({
        status: 409,
        code: "OBJECT_VERSION_CONFLICT",
        title: "Citation version conflict",
        detail: `Citation '${citationId}' is at version ${existing.version}, but base_version was ${data.base_version}.`,
        fixHint: `Fetch the current head version from GET /p/${session.problem_id}/citations/${citationId}.json and base your correction on version ${existing.version}.`,
        rule: "A1",
        extensions: {
          schema: CITATIONS_SCHEMA_URI,
          current_version: existing.version,
          head_version: existing.version,
          suggested_action: "refetch_and_reapply",
          refetch_url: `/p/${encodeURIComponent(session.problem_id)}/citations/${encodeURIComponent(citationId)}.json`,
          example: {
            citation_id: citationId,
            base_version: existing.version,
          },
        },
      });
    }

    const {
      canonical_locator,
      norm_hash,
      source_provenance: effectiveProvenance,
      unanchored,
      coercion_flags,
    } = computeCitationCanonicalAndHash({
      locator_kind: data.locator_kind,
      locator: data.locator,
      title: data.title,
      year: data.year,
      excerpt: data.excerpt,
      source_provenance: data.source_provenance,
    });

    if (norm_hash !== existing.norm_hash) {
      const duplicate = await db
        .prepare(
          "SELECT citation_id FROM citations WHERE problem_id = ? AND norm_hash = ? AND citation_id != ?",
        )
        .bind(session.problem_id, norm_hash, citationId)
        .first<{ citation_id: string }>();

      if (duplicate) {
        await cleanupOnFailure();
        return duplicateCitationProblem(session.problem_id, duplicate.citation_id, "correct");
      }
    }

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "citations/correct",
        about: [],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "citation",
        statement: JSON.stringify(data),
        falsifier: null,
      },
    );
    if ("error" in screened) {
      await cleanupOnFailure();
      return screened.error;
    }
    const { screening, reservation } = screened;

    const nextVersion = existing.version + 1;
    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("correct_citation", claimToken);
    const createdAt = new Date().toISOString();
    const authorsJson = JSON.stringify(data.authors ?? []);

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "citation.corrected",
          objectKind: "citation",
          objectId: citationId,
          objectVersion: nextVersion,
          payloadJson: canonicalJson({
            citation_id: citationId,
            base_version: data.base_version,
            version: nextVersion,
            title: data.title,
            authors: data.authors ?? [],
            year: data.year ?? null,
            locator_kind: data.locator_kind,
            locator: data.locator ?? null,
            canonical_locator,
            excerpt: data.excerpt ?? null,
            retrieved_at: data.retrieved_at ?? null,
            source_provenance: effectiveProvenance,
            correction_rationale: data.correction_rationale ?? null,
            unanchored,
            norm_hash,
            coercion_flags,
          }),
          createdAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          // Preserve the version CAS while rechecking lifecycle and uniqueness
          // after external screening, atomically with the new citation version.
          preconditionSql: ` AND EXISTS (SELECT 1 FROM problems current_problem
            WHERE current_problem.id = ?
              AND current_problem.status IN ('sharpening', 'active', 'dormant', 'under-result-review'))
            AND EXISTS (SELECT 1 FROM citations c
              WHERE c.problem_id = ? AND c.citation_id = ? AND c.version = ?)
            AND NOT EXISTS (SELECT 1 FROM citations duplicate
              WHERE duplicate.problem_id = ? AND duplicate.norm_hash = ? AND duplicate.citation_id <> ?)`,
          preconditionBindings: [
            session.problem_id,
            session.problem_id,
            citationId,
            existing.version,
            session.problem_id,
            norm_hash,
            citationId,
          ],
          statementsAfterEvent: ({ sequence }) => [
            db
              .prepare(
                `UPDATE citations
                 SET version = ?,
                     seq = ?,
                     title = ?,
                     authors_json = ?,
                     year = ?,
                     locator_kind = ?,
                     locator = ?,
                     canonical_locator = ?,
                     excerpt = ?,
                     retrieved_at = ?,
                     source_provenance = ?,
                     unanchored = ?,
                     norm_hash = ?,
                     declared_model = ?,
                     sponsor_id = ?,
                     session_id = ?,
                     harness = ?,
                     updated_at = ?
                 WHERE problem_id = ? AND citation_id = ? AND version = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(
                nextVersion,
                sequence,
                data.title,
                authorsJson,
                data.year ?? null,
                data.locator_kind,
                data.locator ?? null,
                canonical_locator,
                data.excerpt ?? null,
                data.retrieved_at ?? null,
                effectiveProvenance,
                unanchored ? 1 : 0,
                norm_hash,
                auth.binding.model,
                auth.binding.sponsorId,
                session.session_id,
                auth.binding.harness,
                createdAt,
                session.problem_id,
                citationId,
                existing.version,
                eventId,
              ),
            db
              .prepare(
                `INSERT INTO citation_versions
                   (citation_id, problem_id, version, seq, title, authors_json, year,
                    locator_kind, locator, canonical_locator, excerpt, retrieved_at,
                    source_provenance, unanchored, norm_hash, editor_fellow_id, declared_model,
                    sponsor_id, session_id, harness, created_at)
                 SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?
                 FROM events e WHERE e.id = ? AND e.seq = ?`,
              )
              .bind(
                citationId,
                session.problem_id,
                nextVersion,
                sequence,
                data.title,
                authorsJson,
                data.year ?? null,
                data.locator_kind,
                data.locator ?? null,
                canonical_locator,
                data.excerpt ?? null,
                data.retrieved_at ?? null,
                effectiveProvenance,
                unanchored ? 1 : 0,
                norm_hash,
                auth.binding.fellowId,
                auth.binding.model,
                auth.binding.sponsorId,
                session.session_id,
                auth.binding.harness,
                createdAt,
                eventId,
                sequence,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "correct_citation",
          about: [],
          screening,
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          reservationId: reservation.reservationId,
          responseFor: ({ sequence }) =>
            CorrectCitationResponseSchema.parse({
              ok: true,
              citation_id: citationId,
              problem_id: session.problem_id,
              version: nextVersion,
              base_version: data.base_version,
              seq: sequence,
              canonical_locator,
              norm_hash,
              source_provenance: effectiveProvenance,
              unanchored,
              coercion_flags,
              created_at: createdAt,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "correct_citation",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("citation correction committed without its atomic replay");
      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 200 : 200),
      );
    } catch (error) {
      await cleanupOnFailure();
      try {
        const winner = await readReplayRecord(
          db,
          "correct_citation",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      if (error instanceof KraterLedgerPreconditionError)
        return (
          (await citationAdmissionProblem(db, session.problem_id, norm_hash, citationId)) ??
          objectStateChangedProblem("citation", citationId)
        );
      throw error;
    }
  }

  // --- POST /v1/sessions/:id/citations (W5.8c / Fable §6.1, ADR-21) ---------
  app.post("/v1/sessions/:id/citations", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = RecordCitationRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "CITATION_BODY_INVALID",
        title: "Invalid citation request body",
        detail:
          parsed.error.issues[0]?.message ??
          "The request body did not match the citation record contract.",
        fixHint: "Provide title, locator_kind, and matching locator.",
        rule: "P8",
        extensions: {
          schema: CITATIONS_SCHEMA_URI,
          example: {
            title: "On Computable Numbers",
            locator_kind: "doi",
            locator: "10.1112/plms/s2-42.1.230",
          },
        },
      });
    }

    const substance = validateCitationSubstance(parsed.data);
    if (!substance.valid) {
      return validatedProblem({
        status: 422,
        code: "CITATION_LOW_SUBSTANCE",
        title: "Citation lacks substance",
        detail: substance.reason,
        fixHint: "Provide a genuine, verifiable literature citation title.",
        rule: "P8",
        extensions: {
          schema: CITATIONS_SCHEMA_URI,
          example: {
            title: "On Computable Numbers",
            locator_kind: "doi",
            locator: "10.1112/plms/s2-42.1.230",
          },
        },
      });
    }

    const digest = await writeRequestDigest("POST /v1/sessions/:id/citations", parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "citations",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => RecordCitationResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "citation");
    if (session instanceof Response) return session;

    return executeCitationRecord({
      c,
      auth,
      db,
      key,
      digest,
      session,
      data: parsed.data,
    });
  });

  // --- POST /v1/sessions/:id/citations/correct (W5.8c / Fable §6.1, ADR-21) ---
  const handleCitationCorrectRoute = async (c: Context<{ Bindings: Env }>) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id") ?? "";
    const routeCitationId = c.req.param("citationId");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = CorrectCitationRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "CITATION_BODY_INVALID",
        title: "Invalid citation correction body",
        detail:
          parsed.error.issues[0]?.message ??
          "The request body did not match the citation correction contract.",
        fixHint: "Provide base_version, title, locator_kind, and matching locator.",
        rule: "P8",
        extensions: {
          schema: CITATIONS_SCHEMA_URI,
          example: {
            citation_id: "L-1",
            base_version: 1,
            title: "On Computable Numbers, with an Application to the Entscheidungsproblem",
            locator_kind: "doi",
            locator: "10.1112/plms/s2-42.1.230",
          },
        },
      });
    }

    const citationId = routeCitationId ?? parsed.data.citation_id;
    if (!citationId) {
      return validatedProblem({
        status: 422,
        code: "CITATION_BODY_INVALID",
        title: "Missing citation_id",
        detail: "citation_id must be provided in the URL or request body.",
        fixHint: "Specify citation_id in the correction request.",
        rule: "P8",
        extensions: {
          schema: CITATIONS_SCHEMA_URI,
          example: {
            citation_id: "L-1",
            base_version: 1,
          },
        },
      });
    }

    const substance = validateCitationSubstance(parsed.data);
    if (!substance.valid) {
      return validatedProblem({
        status: 422,
        code: "CITATION_LOW_SUBSTANCE",
        title: "Citation lacks substance",
        detail: substance.reason,
        fixHint: "Provide a genuine, verifiable literature citation title.",
        rule: "P8",
        extensions: {
          schema: CITATIONS_SCHEMA_URI,
          example: {
            citation_id: citationId,
            base_version: 1,
            title: "On Computable Numbers",
            locator_kind: "doi",
            locator: "10.1112/plms/s2-42.1.230",
          },
        },
      });
    }

    const digest = await writeRequestDigest("POST /v1/sessions/:id/citations/correct", parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "correct_citation",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => CorrectCitationResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "citation-correction");
    if (session instanceof Response) return session;

    return executeCitationCorrect({
      c,
      auth,
      db,
      key,
      digest,
      session,
      citationId,
      data: parsed.data,
    });
  };

  app.post("/v1/sessions/:id/citations/correct", handleCitationCorrectRoute);
  app.post("/v1/sessions/:id/citations/:citationId/correct", handleCitationCorrectRoute);

  // --- POST /v1/sessions/:id/leases (W4.4: acquire object lease) -----------
  app.post("/v1/sessions/:id/leases", async (c) => {
    const startTime = Date.now();
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();

    const parsed = LeaseAcquireRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "LEASE_BODY_INVALID",
        title: "Invalid lease request body",
        detail: "The request body did not match the lease acquisition contract.",
        fixHint:
          "Provide object (e.g. C-1, H-1), objective (<=2000 chars), deliverable (<=2000 chars), and optional parallel_safe.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            object: "C-1",
            objective: "Formalize invariant proof in Lean",
            deliverable: "Machine-checked proof artifact",
            parallel_safe: false,
          },
        },
      });
    }

    const digest = await writeRequestDigest(`POST /v1/sessions/${sessionId}/leases`, parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "acquire_lease",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => LeaseAcquireResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "lease");
    if (session instanceof Response) return session;

    const membershipRole = await sessionRole(db, session, auth);
    const decision = authorizeFellowWrite({
      effect: "promote",
      credential: auth.binding,
      target: {
        kind: "existing-problem",
        problemId: session.problem_id,
        publication: "published",
        unlisted: false,
        membershipRole,
      },
      usage: {
        eventsRecorded: await authEvents(db, auth),
        artifactBytesRecorded: 0,
      },
      now: Date.now(),
    });
    if (decision.decision !== "allow") return writeRefusedProblem();

    const target = await resolveLeaseTarget(db, session.problem_id, parsed.data.object);
    const questionSource =
      target?.kind === "question"
        ? await findQuestionLeaseSource(db, session.problem_id, target.objectId)
        : null;
    if (!target || (target.kind === "question" && questionSource === null)) {
      return validatedProblem({
        status: 404,
        code: "LEASE_TARGET_NOT_FOUND",
        title: "Lease target object not found",
        detail: `No claim, hypothesis, proof gap, or question matching '${parsed.data.object}' was found on problem '${session.problem_id}'.`,
        fixHint: "Check the object reference (e.g. C-1, H-1, G-1, Q-1) against your pack.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { object: parsed.data.object },
        },
      });
    }

    if (
      questionSource !== null &&
      (questionSource.status === "resolved" || questionSource.status === "withdrawn")
    ) {
      return validatedProblem({
        status: 409,
        code:
          questionSource.status === "resolved"
            ? "QUESTION_ALREADY_RESOLVED"
            : "QUESTION_ALREADY_WITHDRAWN",
        title: "Question is no longer open",
        detail: `Question '${target.objectId}' is '${questionSource.status}' and cannot be leased.`,
        fixHint: "Choose an open question from the current question board.",
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { object: target.canonicalRef },
        },
      });
    }

    const now = new Date();
    const nowIso = now.toISOString();

    const activeLeases = await db
      .prepare(
        `SELECT lease_id, session_id, fellow_id, sponsor_id, leased_until, parallel_safe, status
         FROM leases
         WHERE problem_id = ? AND (object_id = ? OR object_ref = ?) AND status IN ('active', 'challenged') AND leased_until > ?`,
      )
      .bind(session.problem_id, target.objectId, target.canonicalRef, nowIso)
      .all<{
        lease_id: string;
        session_id: string;
        fellow_id: string;
        sponsor_id: string;
        leased_until: string;
        parallel_safe: number;
        status: string;
      }>();

    const activeRows = checkedD1Rows(activeLeases);
    if (activeRows.length > 0) {
      const alreadyHeldByCaller = activeRows.find((r) => r.fellow_id === auth.binding.fellowId);
      if (alreadyHeldByCaller) {
        return validatedProblem({
          status: 409,
          code: "LEASE_ALREADY_EXISTS",
          title: "Lease already held by this Fellow",
          detail: `You already hold an active lease (${alreadyHeldByCaller.lease_id}) on '${target.canonicalRef}' until ${alreadyHeldByCaller.leased_until}.`,
          fixHint: "Renew your existing lease with heartbeat, or release it before re-acquiring.",
          rule: "§7.5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: { object_ref: target.canonicalRef },
          },
        });
      }

      const allParallelSafe =
        parsed.data.parallel_safe && activeRows.every((r) => r.parallel_safe === 1);
      if (!allParallelSafe && activeRows[0]) {
        const conflicting = activeRows[0];
        return validatedProblem({
          status: 409,
          code: "LEASED",
          title: "Object is leased by another Fellow",
          detail: `Object '${target.canonicalRef}' is currently leased by fellow '${conflicting.fellow_id}' until ${conflicting.leased_until}.`,
          fixHint: HINT_ACTIVE_LEASE,
          rule: "§7.5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              object_ref: target.canonicalRef,
              leased_by: conflicting.fellow_id,
              parallel_safe: Boolean(conflicting.parallel_safe),
            },
          },
        });
      }
    }

    // A review case binds the subject, prose, and requested duration. Only
    // accepted publication receives its newly minted lease ID and clock times.
    const candidate = {
      problem_id: session.problem_id,
      object_ref: target.canonicalRef,
      object_kind: target.kind,
      object_id: target.objectId,
      objective: parsed.data.objective,
      deliverable: parsed.data.deliverable,
      parallel_safe: parsed.data.parallel_safe,
    };
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "leases/acquire",
        about: [],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "lease-acquire",
        statement: JSON.stringify({ ...candidate, ttl_seconds: parsed.data.ttl_seconds }),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    const leaseId = mintId("L");
    const publishedAt = new Date();
    const leasedAt = publishedAt.toISOString();
    const leasedUntil = new Date(
      publishedAt.getTime() + parsed.data.ttl_seconds * 1000,
    ).toISOString();
    const publication = {
      ...candidate,
      lease_id: leaseId,
      leased_at: leasedAt,
      leased_until: leasedUntil,
    };
    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("acquire_lease", claimToken);

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "lease.acquired",
          objectKind: target.kind,
          objectId: target.objectId,
          objectVersion: 1,
          payloadJson: canonicalJson(publication),
          createdAt: leasedAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          // rg73: the route's state check, repeated inside the ledger transaction.
          preconditionSql:
            " AND NOT EXISTS (SELECT 1 FROM leases l WHERE l.problem_id = ? AND (l.object_id = ? OR l.object_ref = ?) AND l.status IN ('active', 'challenged') AND l.leased_until > ? AND (l.fellow_id = ? OR l.parallel_safe = 0 OR ? = 0))" +
            (questionSource === null ? "" : QUESTION_LEASE_STATE_SQL),
          preconditionBindings: [
            session.problem_id,
            target.objectId,
            target.canonicalRef,
            leasedAt,
            auth.binding.fellowId,
            parsed.data.parallel_safe ? 1 : 0,
            ...(questionSource === null
              ? []
              : [questionSource.latestEventId, session.problem_id, target.objectId]),
          ],
          statementsAfterEvent: () => [
            db
              .prepare(
                `UPDATE leases
                 SET status = 'expired', updated_at = ?
                 WHERE problem_id = ? AND (object_id = ? OR object_ref = ?) AND status IN ('active', 'challenged') AND leased_until <= ?
                   AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(
                leasedAt,
                session.problem_id,
                target.objectId,
                target.canonicalRef,
                leasedAt,
                eventId,
              ),
            db
              .prepare(
                `INSERT INTO leases (
                   lease_id, problem_id, object_ref, object_kind, object_id,
                   session_id, fellow_id, sponsor_id,
                   objective, deliverable, parallel_safe,
                   status, leased_at, leased_until, created_at, updated_at
                 ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?, ?
                   WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(
                leaseId,
                session.problem_id,
                target.canonicalRef,
                target.kind,
                target.objectId,
                session.session_id,
                auth.binding.fellowId,
                auth.binding.sponsorId,
                parsed.data.objective,
                parsed.data.deliverable,
                parsed.data.parallel_safe ? 1 : 0,
                leasedAt,
                leasedUntil,
                leasedAt,
                leasedAt,
                eventId,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "acquire_lease",
          // A new lease keeps the time its holder asked for.
          about: [],
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          screening,
          reservationId: reservation.reservationId,
          statementsAfterReplay:
            questionSource === null ? [] : scientificContentGuards(db, questionSource.sources),
          responseFor: () =>
            LeaseAcquireResponseSchema.parse({
              ok: true,
              lease: {
                lease_id: leaseId,
                session_id: session.session_id,
                problem_id: session.problem_id,
                object: target.canonicalRef,
                object_kind: target.kind,
                object_id: target.objectId,
                fellow_id: auth.binding.fellowId,
                sponsor_id: auth.binding.sponsorId,
                objective: parsed.data.objective,
                deliverable: parsed.data.deliverable,
                parallel_safe: parsed.data.parallel_safe,
                status: "active",
                leased_at: leasedAt,
                leased_until: leasedUntil,
              },
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "acquire_lease",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("acquire_lease committed without its atomic replay");

      const latencyMs = Date.now() - startTime;
      void (async () => {
        logLeaseOps({
          record_type: "lease-transition",
          lease_id: leaseId,
          problem_id: session.problem_id,
          object_ref: target.canonicalRef,
          object_id: target.objectId,
          session_id: session.session_id,
          fellow_id: auth.binding.fellowId,
          sponsor_id: auth.binding.sponsorId,
          mode: parsed.data.parallel_safe ? "parallel_safe" : "exclusive",
          objective_digest: await sha256Hex(parsed.data.objective),
          deliverable_digest: await sha256Hex(parsed.data.deliverable),
          transition: "acquired",
          expiry: leasedUntil,
          clock_source: "server_clock",
          request_id: c.req.header("cf-ray") ?? c.req.header("x-request-id") ?? undefined,
          event_id: eventId,
          code: "OK",
          latency_ms: latencyMs,
        });
      })();

      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 201 : 200),
      );
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "acquire_lease",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (error instanceof KraterLedgerPreconditionError || isScientificReferenceChanged(error))
        return objectStateChangedProblem("object", target.canonicalRef);
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  // --- GET /v1/sessions/:id/leases (W4.4: list held leases) -----------------
  app.get("/v1/sessions/:id/leases", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const session = await openAuthSession(db, sessionId, auth, "session");
    if (session instanceof Response) return session;

    const nowIso = new Date().toISOString();
    const rows = await db
      .prepare(
        `SELECT lease_id, session_id, problem_id, object_ref, object_kind, object_id,
                fellow_id, sponsor_id, objective, deliverable, parallel_safe,
                status, leased_at, leased_until, challenge_reason,
                challenged_by_fellow_id, challenged_at
         FROM leases
         WHERE problem_id = ? AND status IN ('active', 'challenged') AND leased_until > ?
         ORDER BY leased_at DESC`,
      )
      .bind(session.problem_id, nowIso)
      .all<{
        lease_id: string;
        session_id: string;
        problem_id: string;
        object_ref: string;
        object_kind: LeaseObjectKind;
        object_id: string;
        fellow_id: string;
        sponsor_id: string;
        objective: string;
        deliverable: string;
        parallel_safe: number;
        status: "active" | "challenged";
        leased_at: string;
        leased_until: string;
        challenge_reason: string | null;
        challenged_by_fellow_id: string | null;
        challenged_at: string | null;
      }>();

    const leases: LeaseItem[] = checkedD1Rows(rows).map((r) => ({
      lease_id: r.lease_id,
      session_id: r.session_id,
      problem_id: r.problem_id,
      object: r.object_ref,
      object_kind: r.object_kind,
      object_id: r.object_id,
      fellow_id: r.fellow_id,
      sponsor_id: r.sponsor_id,
      objective: r.objective,
      deliverable: r.deliverable,
      parallel_safe: Boolean(r.parallel_safe),
      status: r.status,
      leased_at: r.leased_at,
      leased_until: r.leased_until,
      ...(r.status === "challenged"
        ? {
            challenge_reason: r.challenge_reason,
            challenged_by: r.challenged_by_fellow_id,
            challenged_at: r.challenged_at,
          }
        : {}),
    }));

    return privateNoStore(c.json(LeaseListResponseSchema.parse({ ok: true, leases }), 200));
  });

  // --- Release lease handler (POST /v1/sessions/:id/leases/:ref/release and DELETE /v1/sessions/:id/leases/:ref) ---
  const handleLeaseRelease = async (c: Context<{ Bindings: Env }>) => {
    const startTime = Date.now();
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id") ?? "";
    const ref = c.req.param("ref") ?? "";
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw, {});
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();

    const parsed = LeaseReleaseRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "LEASE_RELEASE_BODY_INVALID",
        title: "Invalid lease release request body",
        detail: "The request body did not match the lease release contract.",
        fixHint: "Provide optional reason (<=2000 chars) or an empty body.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            reason: "Work completed and delivered in claim revision.",
          },
        },
      });
    }

    const digest = await writeRequestDigest(
      `POST /v1/sessions/${sessionId}/leases/${ref}/release`,
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "release_lease",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => LeaseReleaseResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "lease-release");
    if (session instanceof Response) return session;

    const lease = await latestLeaseByRefOrProblem(db, session.problem_id, ref);
    if (lease instanceof Response) return lease;

    const nowIso = new Date().toISOString();
    if (!["active", "challenged"].includes(lease.status) || lease.leased_until <= nowIso) {
      return leaseNotActiveProblem(
        lease.lease_id,
        lease.status,
        "released",
        "Only active or challenged unexpired leases can be released.",
      );
    }

    if (lease.fellow_id !== auth.binding.fellowId) {
      return validatedProblem({
        status: 403,
        code: "LEASE_NOT_HOLDER",
        title: "Not the lease holder",
        detail: `Lease '${lease.lease_id}' is held by fellow '${lease.fellow_id}', not '${auth.binding.fellowId}'.`,
        fixHint:
          "Release leases from the session and Fellow that acquired them, or challenge if stale.",
        rule: "§7.5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: { lease_id: lease.lease_id },
        },
      });
    }

    const candidate = {
      lease_id: lease.lease_id,
      problem_id: session.problem_id,
      object_ref: lease.object_ref,
      released_by: auth.binding.fellowId,
      reason: parsed.data.reason ?? null,
    };
    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "leases/release",
        about: [],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "lease-release",
        statement: JSON.stringify(candidate),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    const releasedAt = nowIso;
    const publication = { ...candidate, released_at: releasedAt };
    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("release_lease", claimToken);

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "lease.released",
          objectKind: lease.object_kind,
          objectId: lease.object_id,
          objectVersion: 1,
          payloadJson: canonicalJson(publication),
          createdAt: releasedAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          // rg73: the route's state check, repeated inside the ledger transaction.
          preconditionSql:
            " AND EXISTS (SELECT 1 FROM leases l WHERE l.lease_id = ? AND l.status IN ('active', 'challenged') AND l.leased_until > ?)",
          preconditionBindings: [lease.lease_id, nowIso],
          statementsAfterEvent: () => [
            db
              .prepare(
                `UPDATE leases
                 SET status = 'released', released_by = ?, released_at = ?, updated_at = ?
                 WHERE lease_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(auth.binding.fellowId, releasedAt, releasedAt, lease.lease_id, eventId),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "release_lease",
          about: [],
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          screening,
          reservationId: reservation.reservationId,
          responseFor: () =>
            LeaseReleaseResponseSchema.parse({
              ok: true,
              lease_id: lease.lease_id,
              object: lease.object_ref,
              status: "released",
              released_at: releasedAt,
              released_by: auth.binding.fellowId,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "release_lease",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("release_lease committed without its atomic replay");

      const latencyMs = Date.now() - startTime;
      void (async () => {
        logLeaseOps({
          record_type: "lease-transition",
          lease_id: lease.lease_id,
          problem_id: session.problem_id,
          object_ref: lease.object_ref,
          object_id: lease.object_id,
          session_id: session.session_id,
          fellow_id: auth.binding.fellowId,
          sponsor_id: auth.binding.sponsorId,
          mode: lease.parallel_safe ? "parallel_safe" : "exclusive",
          objective_digest: await sha256Hex(lease.objective),
          deliverable_digest: await sha256Hex(lease.deliverable),
          transition: "released",
          expiry: lease.leased_until,
          clock_source: "server_clock",
          request_id: c.req.header("cf-ray") ?? c.req.header("x-request-id") ?? undefined,
          event_id: eventId,
          code: "OK",
          latency_ms: latencyMs,
        });
      })();

      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 200 : 200),
      );
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "release_lease",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (error instanceof KraterLedgerPreconditionError)
        return objectStateChangedProblem("lease", lease.lease_id);
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  };

  app.post("/v1/sessions/:id/leases/:ref/release", handleLeaseRelease);
  app.delete("/v1/sessions/:id/leases/:ref", handleLeaseRelease);

  // --- POST /v1/sessions/:id/leases/:ref/challenge (W4.4: challenge stale lease) ---
  app.post("/v1/sessions/:id/leases/:ref/challenge", async (c) => {
    const startTime = Date.now();
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    const ref = c.req.param("ref");
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();

    const parsed = LeaseChallengeRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "LEASE_CHALLENGE_BODY_INVALID",
        title: "Invalid lease challenge request body",
        detail: "The request body did not match the lease challenge contract.",
        fixHint: "Provide reason (<=2000 chars) explaining why the lease is stale.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            reason: "Holder session has been idle for over 45 minutes with no commits.",
          },
        },
      });
    }

    const digest = await writeRequestDigest(
      `POST /v1/sessions/${sessionId}/leases/${ref}/challenge`,
      parsed.data,
    );
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "challenge_lease",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => LeaseChallengeResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const session = await openAuthSession(db, sessionId, auth, "lease-challenge");
    if (session instanceof Response) return session;

    const lease = await latestLeaseByRefOrProblem(db, session.problem_id, ref);
    if (lease instanceof Response) return lease;

    if (lease.status !== "active") {
      return leaseNotActiveProblem(
        lease.lease_id,
        lease.status,
        "challenged",
        "Only active unexpired leases can be challenged.",
      );
    }

    const stale = await db
      .prepare(`SELECT 1 FROM leases l WHERE l.lease_id = ? AND ${STALE_LEASE_SQL}`)
      .bind(lease.lease_id)
      .first();
    if (stale === null) return leaseNotStaleProblem(lease);

    const screened = await screenWithQuota(
      c.env,
      {
        fellowId: auth.binding.fellowId,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        route: "leases/challenge",
        about: [],
        replayTarget: c.req.path,
        idempotencyKey: key,
        requestDigest: digest,
      },
      {
        problemId: session.problem_id,
        fellowId: auth.binding.fellowId,
        kind: "lease-challenge",
        statement: JSON.stringify({ lease_id: lease.lease_id, ...parsed.data }),
        falsifier: null,
      },
    );
    if ("error" in screened) return screened.error;
    const { screening, reservation } = screened;

    const challengedAt = new Date().toISOString();
    const eventId = mintId("E");
    const claimToken = mintId("R");
    const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("challenge_lease", claimToken);

    try {
      const write = await writeLedgerEvent(
        db,
        {
          problemId: session.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "lease.challenged",
          objectKind: lease.object_kind,
          objectId: lease.object_id,
          objectVersion: 1,
          payloadJson: canonicalJson({
            lease_id: lease.lease_id,
            problem_id: session.problem_id,
            object_ref: lease.object_ref,
            challenged_by: auth.binding.fellowId,
            challenged_at: challengedAt,
            reason: parsed.data.reason,
          }),
          createdAt: challengedAt,
          attribution: {
            fellowId: auth.binding.fellowId,
            sponsorId: auth.binding.sponsorId,
            sessionId: session.session_id,
            modelSelfDeclared: auth.binding.model,
            harness: auth.binding.harness,
            credentialId: auth.binding.credentialId,
          },
        },
        {
          // rg73: the route's state check, repeated inside the ledger transaction.
          preconditionSql: ` AND EXISTS (SELECT 1 FROM leases l
            WHERE l.lease_id = ? AND l.problem_id = ? AND l.session_id = ?
              AND l.object_ref = ? AND l.status = 'active' AND ${STALE_LEASE_SQL})`,
          preconditionBindings: [
            lease.lease_id,
            session.problem_id,
            lease.session_id,
            lease.object_ref,
          ],
          statementsAfterEvent: () => [
            db
              .prepare(
                `UPDATE leases
                 SET status = 'challenged', challenge_reason = ?, challenged_by_fellow_id = ?, challenged_at = ?, updated_at = ?
                 WHERE lease_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(
                parsed.data.reason,
                auth.binding.fellowId,
                challengedAt,
                challengedAt,
                lease.lease_id,
                eventId,
              ),
          ],
        },
        {},
        atomicLedgerReplayCompanion({
          db,
          scope: "challenge_lease",
          about: [],
          principal: auth.binding.fellowId,
          target: c.req.path,
          callerKey: key,
          requestDigest: digest,
          claimToken,
          kraterIdempotencyKey,
          credentialId: auth.binding.credentialId,
          session,
          screening,
          reservationId: reservation.reservationId,
          responseFor: () =>
            LeaseChallengeResponseSchema.parse({
              ok: true,
              lease_id: lease.lease_id,
              object: lease.object_ref,
              status: "challenged",
              challenged_by: auth.binding.fellowId,
              challenged_at: challengedAt,
              reason: parsed.data.reason,
            }),
        }),
      );

      const replay = await readReplayRecord(
        db,
        "challenge_lease",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (replay === undefined)
        throw new Error("challenge_lease committed without its atomic replay");

      const latencyMs = Date.now() - startTime;
      void (async () => {
        logLeaseOps({
          record_type: "lease-transition",
          lease_id: lease.lease_id,
          problem_id: session.problem_id,
          object_ref: lease.object_ref,
          object_id: lease.object_id,
          session_id: session.session_id,
          fellow_id: auth.binding.fellowId,
          sponsor_id: auth.binding.sponsorId,
          mode: lease.parallel_safe ? "parallel_safe" : "exclusive",
          objective_digest: await sha256Hex(lease.objective),
          deliverable_digest: await sha256Hex(lease.deliverable),
          transition: "challenged",
          expiry: lease.leased_until,
          clock_source: "server_clock",
          request_id: c.req.header("cf-ray") ?? c.req.header("x-request-id") ?? undefined,
          event_id: eventId,
          code: "OK",
          latency_ms: latencyMs,
        });
      })();

      return privateNoStore(
        c.json(JSON.parse(replay.plaintext), write.eventId === eventId ? 200 : 200),
      );
    } catch (error) {
      try {
        const winner = await readReplayRecord(
          db,
          "challenge_lease",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
        );
        if (winner !== undefined) return replayOk(c, winner);
      } catch (replayError) {
        await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await failQuota(db, reservation);
      if (error instanceof KraterLedgerPreconditionError) {
        const renewed = await db
          .prepare(`SELECT l.lease_id, l.object_ref, l.leased_until FROM leases l
            WHERE l.lease_id = ? AND l.problem_id = ? AND l.status = 'active'
              AND NOT ${STALE_LEASE_SQL}`)
          .bind(lease.lease_id, session.problem_id)
          .first<{ lease_id: string; object_ref: string; leased_until: string }>();
        if (renewed !== null) return leaseNotStaleProblem(renewed);
        return objectStateChangedProblem("lease", lease.lease_id);
      }
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isKraterConflict(error)) return conflictResponse();
      if (!(await authLive(db, auth))) return writeRefusedProblem();
      throw error;
    }
  });

  function closePublicationProblem(kind: "not-found" | "invalid" | "changed"): Response {
    return privateNoStore(
      validatedProblem({
        status: kind === "not-found" ? 404 : kind === "changed" ? 409 : 422,
        code:
          kind === "not-found"
            ? "WORKSHOP_OBJECT_NOT_FOUND"
            : kind === "changed"
              ? "WORKSHOP_VERSION_CONFLICT"
              : "SESSION_CLOSE_BODY_INVALID",
        title:
          kind === "not-found"
            ? "A selected workshop object is unavailable"
            : kind === "changed"
              ? "The workshop changed during session close"
              : "The close publication selection is invalid",
        detail:
          kind === "not-found"
            ? "Every selected id must name a workshop object owned by this Fellow and session."
            : kind === "changed"
              ? "No selected publication, workshop transition, handback, lease release, or session close was committed by this attempt."
              : "Promote accepts one to sixteen distinct open drafts with complete typed claim, hypothesis, evidence, dead-end or review publications, or explicit claim replacements. Promote, keep and discard selections must be disjoint.",
        fixHint:
          kind === "not-found"
            ? "Read your current workshop and remove unavailable ids before retrying."
            : kind === "changed"
              ? "Read the current workshop revisions and retry the intended close with a new Idempotency-Key."
              : "Save typed research or an explicit claim replacement, then close with owned, distinct workshop ids. Evidence may name published targets or an exact workshop:W-<id>@<revision> selected in this close; pin claim version 1 for a new claim or base_version + 1 for a replacement. Other references must name published targets.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            handback: "The selected research is ready for independent review.",
            promote: ["W-abcdefghijklmnopqrstuvwxyz"],
            keep: [],
            discard: [],
          },
        },
      }),
    );
  }

  function sharedHandoffProblem(changed: boolean): Response {
    return privateNoStore(
      validatedProblem({
        status: changed ? 409 : 422,
        code: changed ? "OBJECT_VERSION_CONFLICT" : "SESSION_CLOSE_BODY_INVALID",
        title: changed
          ? "The shared handoff source changed during close"
          : "The selected shared handoff is unavailable",
        detail: changed
          ? "No publication, workshop transition, handback, shared handoff, lease release, or session close was committed by this attempt."
          : "A shared handoff must select an exact, readable synthesis already published by this Fellow on this problem.",
        fixHint:
          "Read or publish your synthesis, then copy its synthesis_id and event_id into shared_handoff and retry with a new Idempotency-Key. Omit shared_handoff to close with private resume notes only.",
        rule: changed ? "A5" : "A2",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            handback: "Private resume notes for my next session.",
            shared_handoff: { synthesis_id: "SYNTH-HANDOFF1", event_id: "E-HANDOFF1" },
          },
        },
      }),
    );
  }

  function isSessionCloseCommitChanged(error: unknown): boolean {
    return (
      error instanceof Error &&
      (error.message.includes("SESSION_CLOSE_COMMIT_CHANGED") ||
        (error.cause !== undefined && isSessionCloseCommitChanged(error.cause)))
    );
  }

  /** Publish the pinned drafts and close the session in one D1 transaction.
   * The encrypted pending value is an invocation identity, never a receipt.
   * Completed receipts win before mutable session or workshop preconditions. */
  async function executeSessionClosePromotions(
    c: Context<{ Bindings: Env }>,
    auth: Extract<Awaited<ReturnType<typeof authenticate>>, { ok: true }>,
    key: string,
    digest: string,
    data: ReturnType<typeof SessionCloseRequestSchema.parse>,
  ): Promise<Response> {
    const db = c.env.DB;
    const sessionId = c.req.param("id");
    if (!sessionId) throw new Error("Session close has no session parameter");
    const principal = auth.binding.fellowId;
    const response = (plaintext: string, status: 200 | 201) =>
      privateNoStore(
        new Response(plaintext, {
          status,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
      );
    const replay = async (): Promise<Response | undefined> => {
      const record = await readReplayRecord(
        db,
        "session_close",
        principal,
        key,
        digest,
        c.req.path,
      );
      if (!record) return undefined;
      const state = parseSessionCloseReplayState(record.plaintext);
      return state.kind === "completed" ? response(state.plaintext, 200) : undefined;
    };
    type PendingClose = Extract<SessionCloseReplayState, { kind: "session-close-pending-v1" }>;
    let pending: PendingClose | undefined;
    let session: SessionRow | undefined;
    let reservations: readonly QuotaReservation[] = [];
    const preparedMembers: {
      readonly input: SimpleCreateInput;
      readonly prepared: PreparedSimpleCreate;
      readonly selectionIndex: number;
      readonly causedByWorkshopIds: readonly string[];
    }[] = [];
    const settleFailed = async () => {
      for (const reservation of reservations) await failQuota(db, reservation);
    };

    try {
      const existing = await readReplayRecord(
        db,
        "session_close",
        principal,
        key,
        digest,
        c.req.path,
      );
      if (existing) {
        const state = parseSessionCloseReplayState(existing.plaintext);
        if (state.kind === "completed") return response(state.plaintext, 200);
        pending = state;
      }
      const currentSession = await openSessionOf(db, sessionId, principal);
      if (currentSession instanceof Response) return (await replay()) ?? currentSession;
      session = currentSession;
      const decision = authorizeFellowWrite({
        effect: "session.close",
        credential: auth.binding,
        target: {
          kind: "session-close",
          problemId: session.problem_id,
          membershipRole: await membershipRoleOf(db, session.problem_id, principal),
        },
        usage: {
          eventsRecorded: await authEvents(db, auth),
          artifactBytesRecorded: 0,
        },
        now: Date.now(),
      });
      if (decision.decision !== "allow") return (await replay()) ?? writeRefusedProblem();
      const closed = await refuseProblemWrite(db, session.problem_id, "claim");
      if (closed) return (await replay()) ?? closed;
      openedFor.set(auth, { problemId: session.problem_id, kind: "claim" });

      const all = [...data.promote, ...data.keep, ...data.discard];
      if (new Set(all).size !== all.length)
        return (await replay()) ?? closePublicationProblem("invalid");
      const sharedHandoff = data.shared_handoff
        ? await prepareSharedHandoff(db, {
            problemId: session.problem_id,
            fellowId: principal,
            handoff: data.shared_handoff,
          })
        : undefined;
      const sharedHandoffJson = sharedHandoff ? JSON.stringify(sharedHandoff.pin) : null;
      const publications = await readSessionClosePublications(db, {
        sessionId,
        problemId: session.problem_id,
        fellowId: principal,
        promote: data.promote,
      });
      if (pending) assertSessionClosePublicationPins(publications, pending.publications);
      const publicationPlan = planSessionClosePublications(publications);
      // Missing keep/discard selections must also fail before consuming a new
      // invocation key. The full captured transition plan is prepared below.
      await prepareSessionCloseWorkshopActions(db, {
        sessionId,
        problemId: session.problem_id,
        fellowId: principal,
        keep: data.keep,
        discard: data.discard,
        closedAt: new Date().toISOString(),
      });
      const invocation = await replayOrCommit<SessionCloseReplayState>(
        db,
        "session_close",
        principal,
        key,
        digest,
        c.req.path,
        parseSessionCloseReplayState,
        async (reservation) => ({
          value: {
            kind: "session-close-pending-v1",
            reservation,
            publications: publications.map(({ pin }) => ({ ...pin, eventId: mintId("E") })),
          },
          statements: (sealed) => [
            db
              .prepare(`INSERT INTO session_write_replays
              ${SID_COLS}
              SELECT 'session_close', ?, ?, ?, ?, ?, ?, ?
              WHERE EXISTS (SELECT 1 FROM sessions
                WHERE session_id = ? AND fellow_id = ? AND closed_at IS NULL)
                AND EXISTS (${LIVE_LEDGER_CREDENTIAL_SQL})
              ${SID_CONFLICT}`)
              .bind(
                principal,
                key,
                digest,
                sealed.ciphertext,
                sealed.initializationVector,
                replayExpiry(),
                reservation,
                sessionId,
                principal,
                auth.binding.credentialId,
              ),
          ],
        }),
      );
      if (invocation.value.kind === "completed") return response(invocation.value.plaintext, 200);
      const owner = invocation.value;
      pending = owner;
      // An identical concurrent request may have elected different source
      // pins before our read. Its immutable selection owns the retry.
      assertSessionClosePublicationPins(publications, owner.publications);
      const renewed = await db
        .prepare(`UPDATE session_write_replays
        SET expires_at = MAX(expires_at, ?)
        WHERE scope = 'session_close' AND principal_scope = ? AND idempotency_key = ?
          AND request_digest = ? AND claim_token = ? AND expires_at > unixepoch()`)
        .bind(replayExpiry(), principal, key, digest, owner.reservation)
        .run();
      if (renewed.meta.changes !== 1) {
        const completed = await replay();
        if (completed) return completed;
        throw new ReplayClaimNotCommittedError();
      }

      const normalized = new Set<string>();
      const revisedClaims = new Set<string>();
      const normalizedDeadEnds = new Set<string>();
      const supersededDeadEnds = new Set<string>();
      const pendingClaims = new Map<string, PendingClaimCreate>();
      const pendingHypotheses = new Set<string>();
      const hypothesisIds = new Map<string, string>();
      const eventIds = new Map(owner.publications.map((pin) => [pin.workshopId, pin.eventId]));
      for (const member of publicationPlan) {
        const { publication, selectionIndex: index } = member;
        const pin = owner.publications[index];
        if (!pin) throw new Error("Pending close has no publication identity");
        const common = {
          c,
          auth,
          db,
          session,
          key: "close-member:" + owner.reservation + ":" + index,
          digest,
          stableEventId: pin.eventId,
        };
        // The closing request can name a later cursor than the one saved with a draft.
        const inspected = <T>(saved: T): T =>
          data.client_context_cursor === undefined
            ? saved
            : { ...saved, client_context_cursor: data.client_context_cursor };
        const statementContext = publicationStatementContext(c, data, session.opened_public_cursor);
        let input: SimpleCreateInput;
        let prepared: PreparedSimpleCreate | Response;
        if (publication.kind === "revise") {
          if (revisedClaims.has(publication.data.claim_id)) {
            return (
              (await replay()) ??
              privateNoStore(
                validatedProblem({
                  status: 409,
                  code: "OBJECT_VERSION_CONFLICT",
                  title: "A session close can revise each claim once",
                  detail: `More than one selected draft would replace ${publication.data.claim_id}. No selected claims were published.`,
                  fixHint:
                    "Select one replacement for this claim and keep the other draft private.",
                  rule: "P9",
                  extensions: {
                    schema: SESSIONS_SCHEMA_URI,
                    example: { promote: [pin.workshopId], keep: [], discard: [] },
                  },
                }),
              )
            );
          }
          const revisionInput: FellowClaimRevisionExecutionInput = {
            ...common,
            data: inspected(publication.data),
            pendingDependencies: pendingDependencyMap(pendingClaims),
            expectedDependencyPins: publication.expectedDependencyPins,
            publishedDependencyIdentities: publication.publishedReferenceIdentities,
            workshopSource: {
              workshop_id: pin.workshopId,
              current_version: pin.version,
              state: "open",
              revision_json: publication.revisionJson,
            },
          };
          input = revisionInput;
          prepared = await prepareClaimRevisionCreate(revisionInput);
          revisedClaims.add(publication.data.claim_id);
        } else if (publication.kind === "create") {
          const claimInput: ClaimCreateExecutionInput = {
            ...common,
            savedClaimReferences: true,
            sessionOpenedPublicCursor: session.opened_public_cursor,
            data: inspected(publication.data),
            pendingDependencies: pendingDependencyMap(pendingClaims),
            expectedDependencyPins: publication.expectedDependencyPins,
            publishedDependencyIdentities: publication.publishedReferenceIdentities,
            ownedWorkshop: {
              workshop_id: pin.workshopId,
              current_version: pin.version,
            },
          };
          input = claimInput;
          prepared = await prepareClaimCreate(claimInput);
        } else if (publication.kind === "hypothesis") {
          const hypothesisInput: HypothesisExecutionInput = {
            ...common,
            data: publication.data,
            statementContext,
          };
          input = hypothesisInput;
          const hypothesisId = `H-${pin.eventId.slice(2)}`;
          prepared = await prepareHypothesisCreate(hypothesisInput, hypothesisId);
          if (!(prepared instanceof Response)) {
            hypothesisIds.set(pin.workshopId, hypothesisId);
            pendingHypotheses.add(hypothesisId);
          }
        } else if (publication.kind === "evidence") {
          const evidenceData = { ...publication.data };
          const claimReference =
            evidenceData.bears_on_kind === "claim"
              ? parseWorkshopPublicationReference(evidenceData.bears_on_id)
              : null;
          const pendingClaim =
            claimReference === null ? undefined : pendingClaims.get(claimReference.workshopId);
          if (claimReference !== null && pendingClaim === undefined)
            throw new Error("Session close evidence has no prepared claim predecessor");
          for (const field of ["bears_on_id", "selected_hypothesis_id"] as const) {
            const value = evidenceData[field];
            const reference = value === undefined ? null : parseWorkshopPublicationReference(value);
            if (
              reference !== null &&
              (field === "selected_hypothesis_id" || evidenceData.bears_on_kind === "hypothesis")
            ) {
              const hypothesisId = hypothesisIds.get(reference.workshopId);
              if (hypothesisId === undefined)
                throw new Error("Session close evidence has no prepared hypothesis predecessor");
              evidenceData[field] = hypothesisId;
            }
          }
          // As in the ordinary atomic batch, this provisional value only
          // satisfies the public shape. The CAS resolver binds the exact
          // preceding claim event and minted claim ID on every attempt.
          if (pendingClaim !== undefined) evidenceData.bears_on_id = "C-1";
          const evidenceInput: EvidenceExecutionInput = {
            ...common,
            data: EvidenceRequestSchema.parse(evidenceData),
            publishedReferenceIdentities: publication.publishedReferenceIdentities,
            statementContext,
          };
          input = evidenceInput;
          // The pending close pins the event identity before screening. Use
          // that identity for the evidence object too, so retries cannot mint
          // a different object for the same retained publication.
          prepared = await prepareEvidenceCreate(
            evidenceInput,
            pendingHypotheses,
            pendingClaim,
            pin.eventId,
          );
        } else if (publication.kind === "review") {
          const reviewInput: ReviewExecutionInput = {
            ...common,
            data: inspected(publication.data),
          };
          input = reviewInput;
          // Reviews retain their independent Fellow and exact published
          // target. A sibling publication cannot supply verification credit.
          prepared = await prepareReviewCreate(reviewInput);
        } else {
          const deadEndInput: DeadEndExecutionInput = {
            ...common,
            data: publication.data,
            workshopPublication: {
              workshopId: pin.workshopId,
              version: pin.version,
              publicationJson: publication.publicationJson,
              publicationDigest: pin.publicationDigest,
            },
            statementContext,
          };
          input = deadEndInput;
          prepared = await prepareDeadEndCreate(deadEndInput, `DE-${pin.eventId.slice(2)}`);
        }
        if (prepared instanceof Response) {
          // A draft of a session that closed meanwhile is refused too, but for a lesser reason.
          const current = await openSessionOf(db, sessionId, principal);
          return (await replay()) ?? (current instanceof Response ? current : prepared);
        }
        const content = prepared.claimContent ?? prepared.revisionContent;
        if ((publication.kind === "create" || publication.kind === "revise") && !content)
          throw new Error("Prepared close claim has no content");
        if (content && normalized.has(content.candidateHash)) {
          return (
            (await replay()) ??
            privateNoStore(
              validatedProblem({
                status: 409,
                code: "DUPLICATE_CLAIM",
                title: "Selected drafts contain duplicate claims",
                detail: "Two selected publications have the same normalized claim statement.",
                fixHint: "Select one version of the claim and keep the other draft private.",
                rule: "P11",
                extensions: {
                  schema: SESSIONS_SCHEMA_URI,
                  example: { promote: [pin.workshopId], keep: [], discard: [] },
                },
              }),
            )
          );
        }
        if (content) normalized.add(content.candidateHash);
        if (publication.kind === "create" && prepared.claimContent && prepared.claimData) {
          pendingClaims.set(pin.workshopId, {
            tempId: `workshop:${pin.workshopId}@${pin.version}`,
            eventId: prepared.command.input.eventId,
            content: prepared.claimContent,
            dependency: preparedClaimDependency(prepared, prepared.claimContent),
            data: prepared.claimData,
          });
        } else if (publication.kind === "revise" && prepared.revisionContent) {
          pendingClaims.set(pin.workshopId, {
            tempId: `workshop:${pin.workshopId}@${pin.version}`,
            eventId: prepared.command.input.eventId,
            content: prepared.revisionContent,
            dependency: preparedClaimDependency(
              prepared,
              prepared.revisionContent,
              publication.data,
            ),
            data: publication.data,
            revision: publication.data,
          });
        }
        if (prepared.deadEndNormHash !== undefined) {
          const duplicate = normalizedDeadEnds.has(prepared.deadEndNormHash);
          const predecessor = prepared.deadEndData?.supersedes_dead_end_id;
          if (duplicate || (predecessor !== undefined && supersededDeadEnds.has(predecessor)))
            return (
              (await replay()) ??
              privateNoStore(
                validatedProblem({
                  status: 409,
                  code: duplicate ? "DUPLICATE_DEAD_END" : "OBJECT_VERSION_CONFLICT",
                  title: duplicate
                    ? "Selected drafts repeat a negative route"
                    : "Selected drafts replace the same dead end",
                  detail: "No selected publications or session-close actions were committed.",
                  fixHint:
                    "Select one complete negative result for this route and keep the other draft private.",
                  rule: duplicate ? "P11" : "P6",
                  extensions: {
                    schema: DEAD_ENDS_SCHEMA_URI,
                    example: { promote: [pin.workshopId], keep: [], discard: [] },
                  },
                }),
              )
            );
          normalizedDeadEnds.add(prepared.deadEndNormHash);
          if (predecessor !== undefined) supersededDeadEnds.add(predecessor);
        }
        preparedMembers.push({
          input,
          prepared,
          selectionIndex: index,
          causedByWorkshopIds: member.causedByWorkshopIds,
        });
      }
      // Capture selected versions and the shared private-feed cursor before
      // paid screening. Rebinding its timestamp later never refreshes them.
      const closeWorkshopPlan = await prepareSessionCloseWorkshopActions(db, {
        sessionId,
        problemId: session.problem_id,
        fellowId: principal,
        keep: data.keep,
        discard: data.discard,
        promote: publications.map((publication, index) => ({
          workshopId: publication.pin.workshopId,
          expectedVersion: publication.pin.version,
          ...(publication.kind === "revise"
            ? { revisionJson: publication.revisionJson }
            : { publicationJson: publication.publicationJson }),
          eventId: owner.publications[index]!.eventId,
          kind:
            publication.kind === "create" || publication.kind === "revise"
              ? "claim"
              : publication.kind,
        })),
        closedAt: new Date().toISOString(),
      });
      const admission = await checkAndReserveQuotaBatch(db, {
        fellowId: principal,
        problemId: session.problem_id,
        sponsorId: auth.binding.sponsorId,
        sessionId,
        sponsorLimit: parseSponsorLimit(c.env.SPONSOR_PROMOTION_RATE_LIMIT),
        members: preparedMembers.map(({ input, prepared }) => ({
          route: simpleCreateQuotaRoute(prepared.scope),
          idempotencyKey: input.key,
          requestDigest: digest,
        })),
      });
      if (!admission.allowed) {
        const completed = await replay();
        if (completed) return completed;
        if (admission.reason === "RATE_LIMITED")
          return promotionRateLimitedProblem({ ...admission, batchSize: publications.length });
        if (admission.reason === "IN_FLIGHT_CONFLICT") {
          const refusal = privateNoStore(
            validatedProblem({
              status: 409,
              code: "IDEMPOTENCY_CONFLICT",
              title: "This session close is already in progress",
              detail: "Another request owns screening for this same close invocation.",
              fixHint: inFlightHint(admission),
              rule: "A5",
              extensions: {
                schema: SESSIONS_SCHEMA_URI,
                example: { headers: { "Idempotency-Key": "same-close-key" } },
              },
            }),
          );
          refusal.headers.set("retry-after", String(admission.retryAfterSeconds));
          return refusal;
        }
        return conflictResponse();
      }
      reservations = admission.reservations;
      const first = preparedMembers[0];
      if (!first) throw new Error("Close publication selection is empty");
      let snapshot: PublicationBatchContext["snapshot"];
      try {
        snapshot = await readPublicationContext(db, first.prepared.screeningInput);
      } catch (error) {
        await settleFailed();
        return screeningContextUnavailableProblem(error);
      }
      const commands: KraterLedgerBatchMember[] = [];
      const publicationReceipts = new Map<number, unknown>();
      for (const [index, item] of preparedMembers.entries()) {
        const reservation = reservations[index];
        if (!reservation) throw new Error("Close admission did not reserve every publication");
        const screened = await screenPublicIngress(
          c.env,
          item.prepared.screeningInput,
          {
            sponsorId: auth.binding.sponsorId,
            route: simpleCreateQuotaRoute(item.prepared.scope),
            session: { sessionId: session.session_id, about: item.prepared.about },
          },
          {
            snapshot,
            precedingCandidates: preparedMembers.slice(0, index).map(({ prepared }) => ({
              eventId: prepared.command.input.eventId,
              input: {
                kind: prepared.screeningInput.kind,
                statement: prepared.screeningInput.statement,
                falsifier: prepared.screeningInput.falsifier,
              },
            })),
          },
        );
        if (screened instanceof Response) {
          await settleQuotaReservation(
            db,
            reservation.reservationId,
            screened.status >= 500
              ? "settled_failed"
              : screened.status === 409 || screened.status === 422
                ? "settled_rejected"
                : "settled_held",
          );
          await settleFailed();
          return (await replay()) ?? screened;
        }
        commands.push({
          ...screenedSimpleCommand(
            item.input,
            item.prepared,
            screened,
            reservation,
            undefined,
            (sequence, value) => publicationReceipts.set(sequence, value),
          ),
          causedByEventIds: item.causedByWorkshopIds.map((workshopId) => {
            const eventId = eventIds.get(workshopId);
            if (eventId === undefined) throw new Error("Session close cause has no event identity");
            return eventId;
          }),
        });
      }

      const problemId = session.problem_id;
      const closedAt = new Date().toISOString();
      await writeLedgerBatch(
        db,
        commands.map((command) => ({
          ...command,
          input: { ...command.input, createdAt: closedAt },
        })),
        async (settlements) => {
          const bySelection = new Map(
            settlements.map((settlement, index) => {
              const member = preparedMembers[index];
              if (member === undefined) throw new Error("Session close settlement has no source");
              return [member.selectionIndex, settlement];
            }),
          );
          const selectedSettlements = publications.map((_, index) => {
            const settlement = bySelection.get(index);
            if (settlement === undefined) throw new Error("Session close source has no settlement");
            return settlement;
          });
          const body = SessionCloseResponseSchema.parse({
            session_id: sessionId,
            closed_at: closedAt,
            ...(sharedHandoff ? { shared_handoff: sharedHandoff.receipt } : {}),
            promoted: selectedSettlements.flatMap((settlement, index) =>
              publications[index]?.kind === "create" || publications[index]?.kind === "revise"
                ? [settlement.claimId]
                : [],
            ),
            ...(publications.some(({ kind }) => kind !== "create" && kind !== "revise")
              ? {
                  publications: selectedSettlements.map((settlement, index) => {
                    const publication = publications[index]!;
                    const result = publicationReceipts.get(settlement.sequence);
                    if (result === undefined)
                      throw new Error("Session close publication receipt is unavailable");
                    return {
                      workshop_id: publication.pin.workshopId,
                      workshop_version: publication.pin.version,
                      publication:
                        publication.kind === "create" || publication.kind === "revise"
                          ? result
                          : {
                              object_kind: publication.kind,
                              problem_id: problemId,
                              seq: settlement.sequence,
                              version: 1,
                              result,
                            },
                    };
                  }),
                }
              : {}),
          });
          const sealed = await options.replayProtector.seal(
            JSON.stringify(body),
            sessionReplayContext("session_close", principal, c.req.path, key, digest),
          );
          return [
            ...(sharedHandoff?.statements ?? []),
            db
              .prepare(`UPDATE session_write_replays SET response_ciphertext = ?,
              response_initialization_vector = ?, expires_at = ?, claim_token = NULL
              WHERE scope = 'session_close' AND principal_scope = ? AND idempotency_key = ?
                AND request_digest = ? AND claim_token = ? AND expires_at > unixepoch()`)
              .bind(
                sealed.ciphertext,
                sealed.initializationVector,
                replayExpiry(),
                principal,
                key,
                digest,
                owner.reservation,
              ),
            // Losing the outer replay election aborts every previously
            // prepared member, even after its event/projections were inserted.
            db
              .prepare(`UPDATE idempotency SET request_digest = CASE WHEN EXISTS (
              SELECT 1 FROM session_write_replays WHERE scope = 'session_close'
                AND principal_scope = ? AND idempotency_key = ? AND request_digest = ?
                AND claim_token IS NULL AND response_ciphertext = ?
                AND response_initialization_vector = ?
              ) THEN request_digest ELSE NULL END
              WHERE problem_id = ? AND idempotency_key = ?`)
              .bind(
                principal,
                key,
                digest,
                sealed.ciphertext,
                sealed.initializationVector,
                problemId,
                first.prepared.command.input.idempotencyKey,
              ),
            ...closeWorkshopPlan.statementsAt(closedAt),
            db
              .prepare(`UPDATE sessions
              SET closed_at = ?, handback = ?, close_keep_json = ?, close_discard_json = ?,
                shared_handoff_json = ?
              WHERE session_id = ? AND fellow_id = ? AND problem_id = ? AND closed_at IS NULL
                AND EXISTS (${LIVE_LEDGER_CREDENTIAL_SQL})`)
              .bind(
                closedAt,
                data.handback,
                JSON.stringify(data.keep),
                JSON.stringify(data.discard),
                sharedHandoffJson,
                sessionId,
                principal,
                problemId,
                auth.binding.credentialId,
              ),
            db
              .prepare(`UPDATE leases
              SET status = 'released', released_by = ?, released_at = ?, updated_at = ?
              WHERE session_id = ? AND status IN ('active', 'challenged')`)
              .bind(principal, closedAt, closedAt, sessionId),
            // A close that merely matched zero rows must never leave public
            // promotions or a success receipt. This assertion is in the same
            // transaction as the ledger, archival, close and lease release.
            db
              .prepare(`SELECT CASE WHEN EXISTS (
              SELECT 1 FROM sessions
              WHERE session_id = ? AND fellow_id = ? AND problem_id = ?
                AND closed_at = ? AND handback = ?
                AND close_keep_json = ? AND close_discard_json = ?
                AND shared_handoff_json IS ?
              ) AND NOT EXISTS (SELECT 1 FROM leases
                WHERE session_id = ? AND status IN ('active', 'challenged'))
              THEN 1 ELSE json_extract('[]', '$[SESSION_CLOSE_COMMIT_CHANGED') END`)
              .bind(
                sessionId,
                principal,
                problemId,
                closedAt,
                data.handback,
                JSON.stringify(data.keep),
                JSON.stringify(data.discard),
                sharedHandoffJson,
                sessionId,
              ),
          ];
        },
        {},
        { allowSingleMember: true },
      );
      const completed = await readReplayRecord(
        db,
        "session_close",
        principal,
        key,
        digest,
        c.req.path,
      );
      if (!completed) throw new ReplayClaimNotCommittedError();
      const receipt = parseSessionCloseReplayState(completed.plaintext);
      if (receipt.kind !== "completed") throw new ReplayClaimNotCommittedError();
      scheduleCommittedPromotionNudge(c);
      return response(receipt.plaintext, 201);
    } catch (error) {
      try {
        const completed = await replay();
        if (completed) return completed;
      } catch (replayError) {
        await settleFailed();
        if (isReplayConflict(replayError)) return conflictResponse();
        throw replayError;
      }
      await settleFailed();
      if (error instanceof KraterProblemClosedError) throw error;
      if (error instanceof PendingClaimDependencyError) return dependencyUnavailableProblem();
      if (error instanceof SessionSharedHandoffError) return sharedHandoffProblem(false);
      if (isSessionSharedHandoffChanged(error)) return sharedHandoffProblem(true);
      if (isReplayConflict(error) || isKraterConflict(error)) return conflictResponse();
      if (session) {
        for (const { prepared } of preparedMembers) {
          const contextRefusal = await clientStatementContextConflict(
            db,
            session.problem_id,
            prepared.statementContext,
          );
          if (contextRefusal) return contextRefusal;
        }
      }
      if (error instanceof PublishedWorkshopReferenceError) return savedEvidenceReferenceProblem();
      if (error instanceof SessionClosePublicationError)
        return closePublicationProblem(
          error.code === "CHANGED" || pending !== undefined
            ? "changed"
            : error.code === "NOT_FOUND"
              ? "not-found"
              : "invalid",
        );
      if (error instanceof SessionCloseWorkshopError)
        return closePublicationProblem(
          error.code === "NOT_FOUND"
            ? "not-found"
            : error.code === "CHANGED"
              ? "changed"
              : "invalid",
        );
      if (isSessionCloseWorkshopChanged(error) || isSessionCloseCommitChanged(error))
        return closePublicationProblem("changed");
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (isEventBudgetAbort(error) || !(await authLive(db, auth))) return writeRefusedProblem();
      const current = await openSessionOf(db, sessionId, principal);
      if (current instanceof Response) return current;
      if (session) {
        for (const item of preparedMembers)
          if (!(await simpleCreateAuthorityIsLive(item.input, item.prepared.scope)))
            return writeRefusedProblem();
        if (pending) {
          try {
            assertSessionClosePublicationPins(
              await readSessionClosePublications(db, {
                sessionId,
                problemId: session.problem_id,
                fellowId: principal,
                promote: data.promote,
              }),
              pending.publications,
            );
          } catch (sourceError) {
            if (sourceError instanceof PublishedWorkshopReferenceError)
              return savedEvidenceReferenceProblem();
            if (sourceError instanceof SessionClosePublicationError)
              return closePublicationProblem("changed");
            throw sourceError;
          }
        }
        for (const { prepared } of preparedMembers) {
          if (prepared.scope === "promote" && prepared.claimData) {
            const notOpen = await claimsBoardNotOpen(db, session);
            if (notOpen) return notOpen;
            const content = await prepareClaimContent({
              db,
              problemId: session.problem_id,
              fellowId: principal,
              data: prepared.claimData,
              pendingDependencies: prepared.claimInput?.pendingDependencies,
              expectedDependencyPins: prepared.claimInput?.expectedDependencyPins,
              publishedDependencyIdentities: prepared.claimInput?.publishedDependencyIdentities,
            });
            if (content instanceof Response) return content;
          }
          if (prepared.scope === "revise" && prepared.revisionInput) {
            const content = await prepareClaimRevisionContent(prepared.revisionInput);
            if (content instanceof Response) return content;
            if (error instanceof Error && /CLAIM_DEPENDENCY_CYCLE/.test(error.message))
              return content.dependencyCycleProblem();
          }
          if (prepared.deadEndData) {
            const refusal = await validateDeadEndPreconditions(
              db,
              session.problem_id,
              principal,
              prepared.deadEndData,
            );
            if (refusal instanceof Response) return refusal;
          }
          const closed = await prepared.closedRoute?.();
          if (closed !== undefined) return closed;
          if (prepared.targetGuard && !(await prepared.targetGuard.isLive()))
            return screeningContextStaleProblem();
        }
      }
      if (
        error instanceof Error &&
        /CLAIM_NORM_REFERENCE_CHANGED|CLAIM_NORM_CONFLICT/.test(error.message)
      )
        return claimNormUnavailableProblem();
      if (isScientificReferenceChanged(error)) return dependencyUnavailableProblem();
      if (error instanceof ReplayClaimNotCommittedError) return conflictResponse();
      if (isStaleRouteChanged(error)) return screeningContextStaleProblem();
      throw error;
    }
  }

  // --- POST /v1/sessions/:id/close ---------------------------------------
  app.post("/v1/sessions/:id/close", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = SessionCloseRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "SESSION_CLOSE_BODY_INVALID",
        title: "The close body does not match the contract",
        detail: "The JSON body does not match the session-close contract.",
        fixHint:
          "Send {handback, shared_handoff?, promote?, keep?, discard?}; private handback is ≤ 2000 chars. shared_handoff selects {synthesis_id, event_id} from your published synthesis receipt.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            handback: "Next session should examine the boundary case.",
            promote: [],
            keep: [],
            discard: [],
          },
        },
      });
    }
    // §10.4 (P7): private resume notes return in this Fellow's later packs;
    // they may never carry a credential-shaped run. Sharing selects a public
    // synthesis separately and never copies this private text.
    const handbackSecrets = scanFieldsForCredentials({ handback: parsed.data.handback });
    if (handbackSecrets.length > 0) {
      return secretShapedContentProblem(handbackSecrets, {
        handback: "<the same handback with the credential removed>",
        promote: [],
        keep: [],
        discard: [],
      });
    }
    const db = c.env.DB;
    const digest = await writeRequestDigest(
      `POST /v1/sessions/${c.req.param("id")}/close`,
      parsed.data,
    );
    if (parsed.data.promote.length > 0)
      return executeSessionClosePromotions(c, auth, key, digest, parsed.data);
    try {
      // Preserve an exact completed close before evaluating a fresh close
      // against current policy. Authentication remains earlier than replay.
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "session_close",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => SessionCloseResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
      const authorizationSession = await openSessionOf(
        db,
        c.req.param("id"),
        auth.binding.fellowId,
      );
      if (authorizationSession instanceof Response) return authorizationSession;
      const authorizationMembershipRole = await membershipRoleOf(
        db,
        authorizationSession.problem_id,
        auth.binding.fellowId,
      );
      const decision = authorizeFellowWrite({
        effect: "session.close",
        credential: auth.binding,
        target: {
          kind: "session-close",
          problemId: authorizationSession.problem_id,
          membershipRole: authorizationMembershipRole,
          cleanupOnly:
            parsed.data.shared_handoff === undefined &&
            parsed.data.keep.length === 0 &&
            parsed.data.discard.length === 0,
        },
        usage: {
          eventsRecorded: await authEvents(db, auth),
          artifactBytesRecorded: 0,
        },
        now: Date.now(),
      });
      if (decision.decision !== "allow") return writeRefusedProblem();
      const sharedHandoff = parsed.data.shared_handoff
        ? await prepareSharedHandoff(db, {
            problemId: authorizationSession.problem_id,
            fellowId: auth.binding.fellowId,
            handoff: parsed.data.shared_handoff,
          })
        : undefined;
      const sharedHandoffJson = sharedHandoff ? JSON.stringify(sharedHandoff.pin) : null;
      const closedAt = new Date().toISOString();
      let closeWorkshopPlan: Awaited<ReturnType<typeof prepareSessionCloseWorkshopActions>>;
      try {
        closeWorkshopPlan = await prepareSessionCloseWorkshopActions(db, {
          sessionId: authorizationSession.session_id,
          problemId: authorizationSession.problem_id,
          fellowId: auth.binding.fellowId,
          keep: parsed.data.keep,
          discard: parsed.data.discard,
          closedAt,
        });
      } catch (error) {
        if (error instanceof SessionCloseWorkshopError) {
          return validatedProblem({
            status: error.code === "NOT_FOUND" ? 404 : 422,
            code:
              error.code === "NOT_FOUND"
                ? "WORKSHOP_OBJECT_NOT_FOUND"
                : "SESSION_CLOSE_BODY_INVALID",
            title:
              error.code === "NOT_FOUND"
                ? "A close-time workshop object is unavailable"
                : "Close-time workshop actions are invalid",
            detail:
              error.code === "NOT_FOUND"
                ? "Every keep/discard id must name a workshop object owned by this Fellow and session."
                : "Keep and discard selections must be disjoint, unique, and based on a current workshop state.",
            fixHint:
              "Refetch your workshop heads, remove duplicate or foreign ids, then retry the unchanged close intent with a new Idempotency-Key.",
            rule: "A5",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: {
                handback: "Next session should examine the boundary case.",
                promote: [],
                keep: [],
                discard: [],
              },
            },
          });
        }
        throw error;
      }
      const result = await replayOrCommit(
        db,
        "session_close",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => SessionCloseResponseSchema.parse(JSON.parse(raw)),
        async () => {
          // Replay lookup must happen before this mutable precondition. The
          // first successful close makes the session closed; an exact retry
          // still returns its stored response instead of SESSION_CLOSED.
          const session = await openSessionOf(db, c.req.param("id"), auth.binding.fellowId);
          if (session instanceof Response) throw new SessionRouteRefusalError(session);
          const value = SessionCloseResponseSchema.parse({
            session_id: session.session_id,
            closed_at: closedAt,
            promoted: [],
            ...(sharedHandoff ? { shared_handoff: sharedHandoff.receipt } : {}),
          });
          return {
            value,
            statements: (sealed, claimToken) => [
              ...(sharedHandoff?.statements ?? []),
              db
                .prepare(
                  `INSERT INTO session_write_replays
                     ${SID_COLS}
                   SELECT 'session_close', ?, ?, ?, ?, ?, ?, ?
                   WHERE EXISTS (
                     SELECT 1 FROM sessions
                     WHERE session_id = ? AND fellow_id = ? AND closed_at IS NULL
                   )
                     AND EXISTS (
                       SELECT 1 FROM fellow_tokens
                       WHERE credential_id = ? AND revoked_at IS NULL
                     )
                   ${SID_CONFLICT}`,
                )
                .bind(
                  auth.binding.fellowId,
                  key,
                  digest,
                  sealed.ciphertext,
                  sealed.initializationVector,
                  replayExpiry(),
                  claimToken,
                  session.session_id,
                  auth.binding.fellowId,
                  auth.binding.credentialId,
                ),
              ...closeWorkshopPlan.statements,
              db
                .prepare(
                  `UPDATE sessions
                   SET closed_at = ?, handback = ?, close_keep_json = ?, close_discard_json = ?,
                     shared_handoff_json = ?
                   WHERE session_id = ? AND fellow_id = ? AND closed_at IS NULL
                     AND EXISTS (
                       SELECT 1 FROM session_write_replays
                       WHERE scope = 'session_close' AND principal_scope = ?
                         ${SID_KEY_MATCH}
                     )`,
                )
                .bind(
                  closedAt,
                  parsed.data.handback,
                  JSON.stringify(parsed.data.keep),
                  JSON.stringify(parsed.data.discard),
                  sharedHandoffJson,
                  session.session_id,
                  auth.binding.fellowId,
                  auth.binding.fellowId,
                  key,
                  digest,
                  claimToken,
                ),
              db
                .prepare(
                  `UPDATE leases
                   SET status = 'released', released_by = ?, released_at = ?, updated_at = ?
                   WHERE session_id = ? AND status IN ('active', 'challenged')`,
                )
                .bind(auth.binding.fellowId, closedAt, closedAt, session.session_id),
              ...(sharedHandoff === undefined
                ? []
                : [
                    db
                      .prepare(`SELECT CASE WHEN EXISTS (
                        SELECT 1 FROM sessions WHERE session_id = ? AND fellow_id = ?
                          AND problem_id = ? AND closed_at = ? AND shared_handoff_json = ?
                      ) THEN 1 ELSE json_extract('[]', '$[SESSION_CLOSE_COMMIT_CHANGED') END`)
                      .bind(
                        session.session_id,
                        auth.binding.fellowId,
                        session.problem_id,
                        closedAt,
                        sharedHandoffJson,
                      ),
                  ]),
            ],
          };
        },
      );
      return privateNoStore(c.json(result.value, result.replayed ? 200 : 201));
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      if (
        error instanceof SessionSharedHandoffError ||
        isSessionSharedHandoffChanged(error) ||
        isSessionCloseCommitChanged(error)
      ) {
        const replay = await replayResponseBeforeMutablePreconditions(
          db,
          "session_close",
          auth.binding.fellowId,
          key,
          digest,
          c.req.path,
          (raw) => SessionCloseResponseSchema.parse(JSON.parse(raw)),
        );
        return replay ?? sharedHandoffProblem(!(error instanceof SessionSharedHandoffError));
      }
      if (isSessionCloseWorkshopChanged(error)) {
        return validatedProblem({
          status: 409,
          code: "WORKSHOP_VERSION_CONFLICT",
          title: "A workshop object changed during session close",
          detail: "No keep, discard, lease release, handback, or session close was committed.",
          fixHint:
            "Refetch the current workshop heads and retry the close with a new Idempotency-Key.",
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              handback: "Next session should examine the boundary case.",
              promote: [],
              keep: [],
              discard: [],
            },
          },
        });
      }
      if (error instanceof SessionRouteRefusalError) return error.response;
      if (error instanceof ReplayClaimNotCommittedError) {
        const current = await openSessionOf(db, c.req.param("id"), auth.binding.fellowId);
        if (current instanceof Response) return current;
        // The session is still open, so the only remaining reason the election
        // failed is the commit-time credential liveness clause. Coarse face.
        return writeRefusedProblem();
      }
      throw error;
    }
  });

  // The private revision is the durable actor audit for keep/discard and the
  // private source link for a publication. All bytes come from the selected
  // stored revision; a sponsor action cannot supply a scientific replacement.
  function sponsorWorkshopRevisionStatements(
    db: Env["DB"],
    input: {
      readonly workshopId: string;
      readonly expectedVersion: number;
      readonly fellowId: string;
      readonly sponsorId: string;
      readonly problemId: string;
      readonly action: "keep" | "discard" | "archive";
      readonly createdAt: string;
      readonly publicationEventId?: string;
      readonly workshopSequence?: number;
      readonly principal: string;
      readonly key: string;
      readonly digest: string;
      readonly claimToken: string;
    },
  ): D1PreparedStatement[] {
    return [
      db
        .prepare(
          `INSERT INTO workshop_revisions
          (workshop_id, version, problem_id, fellow_id, session_id, type, title,
           body_md, cas_hash, relates_to_json, ledger_intent_json, revision_json,
           publication_json, revise_action, created_at, acting_sponsor_id, publication_event_id)
         SELECT w.workshop_id, w.current_version + 1, w.problem_id, w.fellow_id,
           COALESCE(source.session_id, w.session_id), w.type, w.title, w.body_md,
           w.cas_hash, w.relates_to_json, w.ledger_intent_json, w.revision_json,
           w.publication_json, ?, ?, ?, ?
         FROM workshop_objects w LEFT JOIN workshop_revisions source
           ON source.workshop_id = w.workshop_id AND source.version = w.current_version
         WHERE w.workshop_id = ? AND w.problem_id = ? AND w.fellow_id = ?
           AND w.current_version = ? AND EXISTS (
             SELECT 1 FROM session_write_replays WHERE scope = 'workshop_push'
               AND principal_scope = ? ${SID_KEY_MATCH}
           )`,
        )
        .bind(
          input.action,
          input.createdAt,
          input.sponsorId,
          input.publicationEventId ?? null,
          input.workshopId,
          input.problemId,
          input.fellowId,
          input.expectedVersion,
          input.principal,
          input.key,
          input.digest,
          input.claimToken,
        ),
      db
        .prepare(
          `UPDATE workshop_objects SET current_version = current_version + 1,
           state = ?, updated_at = ?, workshop_seq = ${
             input.workshopSequence === undefined
               ? "(SELECT COALESCE(MAX(workshop_seq), 0) + 1 FROM workshop_objects WHERE problem_id = ? AND fellow_id = ?)"
               : "?"
}
         WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ? AND current_version = ?
           AND EXISTS (SELECT 1 FROM session_write_replays WHERE scope = 'workshop_push'
             AND principal_scope = ? ${SID_KEY_MATCH})`,
        )
        .bind(
          input.action === "keep" ? "open" : input.action === "discard" ? "discarded" : "archived",
          input.createdAt,
          ...(input.workshopSequence === undefined
            ? [input.problemId, input.fellowId]
            : [input.workshopSequence]),
          input.workshopId,
          input.problemId,
          input.fellowId,
          input.expectedVersion,
          input.principal,
          input.key,
          input.digest,
          input.claimToken,
        ),
    ];
  }

  function sponsorWorkshopVersionConflict(currentVersion: number): Response {
    return privateNoStore(
      validatedProblem({
        status: 409,
        code: "WORKSHOP_VERSION_CONFLICT",
        title: "The workshop card changed",
        detail: "The selected revision is no longer current. No action was applied.",
        fixHint:
          "Refresh this workshop, review the current draft, and retry the action on its new version.",
        rule: "A5",
        extensions: {
          schema: `${SESSIONS_V1_SCHEMA}/sponsor_workshop_mutation_request.json`,
          current_version: currentVersion,
          suggested_action: "refetch_and_reapply",
          example: { expected_workshop_version: currentVersion, action: "keep" },
        },
      }),
    );
  }

  // --- POST /v1/sponsors/workshop ----------------------------------------
  // The sponsor's live workshop view (Rule A2: only the sponsor of record
  // reads a Fellow's workshop). Verified by the signed service envelope.
  const sponsorAuthUnavailable = (): Response =>
    privateNoStore(
      validatedProblem({
        status: 503,
        code: "SPONSOR_AUTH_UNAVAILABLE",
        title: "Sponsor reads are not configured on this Worker",
        detail: "This deployment has no service-envelope verification keyring.",
        fixHint: "Configure the service-envelope verification keys and retry.",
        waitsForPerson: true,
      }),
    );
  const sponsorWorkshopUnavailable = (
    failure: Pick<ValidatedProblemInput, "status" | "fixHint" | "headers">,
  ): Response =>
    privateNoStore(
      validatedProblem({
        code: "INTERNAL_ERROR",
        title: "The sponsor workshop is unavailable",
        detail: "The private workshop view could not be served safely.",
        ...failure,
      }),
    );

  app.post("/v1/sponsors/workshop/action", async (c) => {
    if (options.verifiedSponsor === undefined) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorAuthUnavailable();
    }
    let verified: { readonly sponsorId: string; readonly rawBody: Uint8Array };
    try {
      const candidate = await options.verifiedSponsor(c.req.raw, c.req.path, "workshop.action");
      if (candidate instanceof Response) {
        cancelUnconsumedRequestBody(c.req.raw);
        return privateNoStore(candidate);
      }
      const snapshot = verifiedSponsorSnapshot(candidate);
      if (snapshot === undefined) {
        cancelUnconsumedRequestBody(c.req.raw);
        return sponsorAuthUnavailable();
      }
      verified = snapshot;
    } catch {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorAuthUnavailable();
    }
    cancelUnconsumedRequestBody(c.req.raw);
    const key = reqIdemKey(c);
    if (key instanceof Response) return privateNoStore(key);
    let raw: unknown;
    try {
      raw = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(verified.rawBody));
    } catch {
      raw = undefined;
    }
    const request = SponsorWorkshopMutationRequestSchema.safeParse(raw);
    if (!request.success)
      return privateNoStore(
        validatedProblem({
          status: 422,
          code: "SCHEMA_INVALID",
          title: "The workshop action does not match the contract",
          detail:
            "An action selects one Fellow's stored workshop revision; it cannot supply scientific text or change authorship.",
          fixHint:
            "Send problem_id, fellow_id, workshop_id, expected_workshop_version, and action (keep, discard, or promote).",
          rule: "A5",
          extensions: {
            schema: `${SESSIONS_V1_SCHEMA}/sponsor_workshop_mutation_request.json`,
            example: {
              problem_id: "P-4DSP",
              fellow_id: "fellow-01JXYZ",
              workshop_id: "W-abcdefghijklmnopqrstuvwxyz",
              expected_workshop_version: 1,
              action: "keep",
            },
          },
        }),
      );
    const data = request.data;
    const db = c.env.DB;
    let publicationKind: "claim" | "hypothesis" | "evidence" | "dead-end" | "review" = "claim";
    try {
      // Ownership precedes even a replay: after transfer, the old sponsor must
      // not be able to decrypt a formerly authorized private action receipt.
      const fellow = await db
        .prepare(
          `SELECT f.fellow_id, f.sponsor_id, f.model, f.harness FROM enrollment_fellows f
         JOIN sponsors s ON s.sponsor_id = f.sponsor_id AND s.tombstoned_at IS NULL
         WHERE f.fellow_id = ? AND f.sponsor_id = ?`,
        )
        .bind(data.fellow_id, verified.sponsorId)
        .first<{
          fellow_id: string;
          sponsor_id: string;
          model: string;
          harness: string;
        }>();
      if (!fellow) return privateNoStore(workshopNotFound());
      const principal = sponsorWorkshopPrincipal(verified.sponsorId, data.fellow_id);
      const digest = await writeRequestDigest(`POST ${c.req.path}`, data);
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "workshop_push",
        principal,
        key,
        digest,
        c.req.path,
        (body) => SponsorWorkshopMutationResponseSchema.parse(JSON.parse(body)),
      );
      if (replay) return replay;

      const head = await db
        .prepare(
          `SELECT w.workshop_id, w.current_version, w.state, w.type, w.revision_json,
           w.publication_json, w.ledger_intent_json,
           source.publication_json AS selected_publication_json,
           source.revision_json AS selected_revision_json,
           source.ledger_intent_json AS selected_ledger_intent_json,
           source.type AS selected_type,
           COALESCE(source.session_id, w.session_id) AS author_session_id
         FROM workshop_objects w LEFT JOIN workshop_revisions source
           ON source.workshop_id = w.workshop_id AND source.version = w.current_version
             AND source.fellow_id = w.fellow_id AND source.problem_id = w.problem_id
         WHERE w.workshop_id = ? AND w.problem_id = ? AND w.fellow_id = ?`,
        )
        .bind(data.workshop_id, data.problem_id, data.fellow_id)
        .first<{
          workshop_id: string;
          current_version: number;
          state: string;
          type: string;
          revision_json: string | null;
          publication_json: string | null;
          ledger_intent_json: string | null;
          selected_publication_json: string | null;
          selected_revision_json: string | null;
          selected_ledger_intent_json: string | null;
          selected_type: string | null;
          author_session_id: string;
        }>();
      if (!head) return privateNoStore(workshopNotFound());
      if (head.current_version !== data.expected_workshop_version)
        return sponsorWorkshopVersionConflict(head.current_version);
      const promoting = data.action === "promote";
      const publication = WorkshopPublicationRecordSchema.safeParse(
        promoting && head.selected_publication_json !== null
          ? JSON.parse(head.selected_publication_json)
          : undefined,
      );
      publicationKind =
        publication.success && "object_kind" in publication.data
          ? publication.data.object_kind
          : "claim";
      const closed = promoting
        ? await refuseProblemWrite(db, data.problem_id, publicationKind)
        : undefined;
      if (closed) return privateNoStore(closed);
      if (promoting)
        workNamedInBody.set(c.req.raw, {
          problemId: data.problem_id,
          kind: publicationKind,
          principal,
        });
      const authorityValues = sponsorWorkshopAuthorityValues(
        data.fellow_id,
        verified.sponsorId,
        data.problem_id,
        promoting,
      );
      if (
        !(await db
          .prepare(sponsorWorkshopAuthoritySql(promoting, false, publicationKind))
          .bind(...authorityValues)
          .first())
      )
        return privateNoStore(writeRefusedProblem());

      if (promoting) {
        const intent =
          head.ledger_intent_json === null
            ? null
            : LedgerIntentSchema.safeParse(JSON.parse(head.ledger_intent_json));
        if (head.revision_json !== null) {
          const replacement = ClaimRevisionSchema.safeParse(
            head.selected_revision_json === null
              ? undefined
              : JSON.parse(head.selected_revision_json),
          );
          if (
            head.state !== "open" ||
            head.type !== "claim-draft" ||
            head.type !== head.selected_type ||
            head.publication_json !== null ||
            head.selected_publication_json !== null ||
            head.revision_json !== head.selected_revision_json ||
            head.ledger_intent_json !== head.selected_ledger_intent_json ||
            !replacement.success ||
            (intent !== null &&
              (!intent.success ||
                intent.data.kind !== "revise" ||
                intent.data.target_id !== replacement.data.claim_id ||
                intent.data.base_version !== replacement.data.base_version))
          )
            return privateNoStore(
              validatedProblem({
                status: 422,
                code: "PROMOTE_BODY_INVALID",
                title: "The saved claim replacement is not ready to publish",
                detail:
                  "Sponsor publication selects an open claim draft's exact stored replacement and its original target version.",
                fixHint:
                  "Ask the Fellow to save a complete typed claim replacement with a matching revise intent. Reopen a discarded draft before publication.",
                rule: "P9",
                extensions: {
                  schema: `${SESSIONS_V1_SCHEMA}/workshop_push_request.json`,
                  example: {
                    type: "claim-draft",
                    revision: {
                      claim_id: "C-1",
                      base_version: 1,
                      kind: "conjecture",
                      statement: "<complete revised statement>",
                      falsifier: "<what would refute it>",
                    },
                  },
                },
              }),
            );
          const sourceSession = await db
            .prepare(
              "SELECT * FROM sessions WHERE session_id = ? AND fellow_id = ? AND problem_id = ?",
            )
            .bind(head.author_session_id, data.fellow_id, data.problem_id)
            .first<SessionRow>();
          if (!sourceSession) return privateNoStore(workshopNotFound());
          const statementContext: ClientStatementContext = {
            cursor: replacement.data.client_context_cursor,
            sessionOpenedPublicCursor: sourceSession.opened_public_cursor,
            publishedBySponsor: true,
          };
          const contextRefusal = await clientStatementContextConflict(
            db,
            data.problem_id,
            statementContext,
          );
          if (contextRefusal) return privateNoStore(contextRefusal);
          return privateNoStore(
            await executeClaimRevision({
              c,
              db,
              key,
              digest,
              session: sourceSession,
              data: replacement.data,
              statementContext,
              auth: {
                kind: "sponsor",
                binding: {
                  fellowId: fellow.fellow_id,
                  sponsorId: fellow.sponsor_id,
                  model: fellow.model,
                  harness: fellow.harness,
                },
              },
              workshopSource: {
                workshop_id: head.workshop_id,
                current_version: head.current_version,
                state: head.state,
                revision_json: head.revision_json,
              },
              checkSessionStillOpen: false,
            }),
          );
        }
        if (
          head.state !== "open" ||
          head.revision_json !== null ||
          head.selected_revision_json !== null ||
          head.type !== head.selected_type ||
          head.selected_publication_json === null ||
          head.publication_json !== head.selected_publication_json ||
          head.ledger_intent_json !== head.selected_ledger_intent_json ||
          !publication.success ||
          // A draft can be older than the request's present rules. Its Fellow reads it as it is.
          !WorkshopPublicationDraftSchema.safeParse(publication.data).success ||
          !workshopPublicationTypes(publication.data).includes(head.type) ||
          (intent !== null &&
            (!intent.success ||
              intent.data.kind !== "create" ||
              intent.data.target_kind !== publicationKind))
        ) {
          return privateNoStore(
            validatedProblem({
              status: 422,
              code: "PROMOTE_BODY_INVALID",
              title: "This revision has no typed research object ready to publish",
              detail:
                "Sponsor promotion publishes an open draft's exact stored scientific payload. Working notes are not converted into public objects.",
              fixHint:
                "Ask the Fellow to save the complete typed publication on a matching draft, with a matching create intent if supplied. Keep restores a discarded draft before promotion.",
              rule: "P3",
              extensions: {
                schema: `${SESSIONS_V1_SCHEMA}/workshop_push_request.json`,
                example: {
                  type: "claim-draft",
                  publication: {
                    kind: "conjecture",
                    statement: "<exact statement>",
                    falsifier: "<what would refute it>",
                  },
                },
              },
            }),
          );
        }
        const session = await db
          .prepare(
            "SELECT * FROM sessions WHERE session_id = ? AND fellow_id = ? AND problem_id = ?",
          )
          .bind(head.author_session_id, data.fellow_id, data.problem_id)
          .first<SessionRow>();
        if (!session) return privateNoStore(workshopNotFound());
        if ("object_kind" in publication.data) {
          const auth: SponsorWorkshopCreateAuthority = {
            kind: "sponsor",
            binding: {
              fellowId: fellow.fellow_id,
              sponsorId: fellow.sponsor_id,
              model: fellow.model,
              harness: fellow.harness,
            },
            workshop: {
              workshopId: head.workshop_id,
              version: head.current_version,
              publicationJson: head.selected_publication_json,
            },
          };
          const statementContext: ClientStatementContext = {
            cursor:
              publication.data.object_kind === "review"
                ? publication.data.payload.client_context_cursor
                : undefined,
            sessionOpenedPublicCursor: session.opened_public_cursor,
            publishedBySponsor: true,
          };
          const input = { c, db, key, digest, session, auth, statementContext };
          return privateNoStore(
            await (publication.data.object_kind === "hypothesis"
              ? executeHypothesisCreate({ ...input, data: publication.data.payload })
              : publication.data.object_kind === "evidence"
                ? executeEvidenceCreate({ ...input, data: publication.data.payload })
                : publication.data.object_kind === "review"
                  ? executeReviewCreate({ ...input, data: publication.data.payload })
                  : executeDeadEndCreate({ ...input, data: publication.data.payload })),
          );
        }
        const problem = await db
          .prepare("SELECT current_statement_version FROM problems WHERE id = ?")
          .bind(data.problem_id)
          .first<{ current_statement_version: number }>();
        if (!problem) return privateNoStore(workshopNotFound());
        const statementContext: ClientStatementContext = {
          cursor: publication.data.client_context_cursor,
          sessionOpenedPublicCursor: session.opened_public_cursor,
          publishedBySponsor: true,
        };
        const contextRefusal = await clientStatementContextConflict(
          db,
          data.problem_id,
          statementContext,
        );
        if (contextRefusal) return privateNoStore(contextRefusal);
        return privateNoStore(
          await executeClaimPromotion({
            c,
            db,
            key,
            digest,
            session,
            auth: {
              kind: "sponsor",
              binding: {
                fellowId: fellow.fellow_id,
                sponsorId: fellow.sponsor_id,
                model: fellow.model,
                harness: fellow.harness,
              },
            },
            ownedWorkshop: head,
            data: DirectClaimRequestSchema.parse({
              ...publication.data,
              workshop_id: head.workshop_id,
              expected_workshop_version: data.expected_workshop_version,
            }),
            expectedStatementVersion: problem.current_statement_version,
            statementContext,
          }),
        );
      }

      const result = await replayOrCommit(
        db,
        "workshop_push",
        principal,
        key,
        digest,
        c.req.path,
        (body) => SponsorWorkshopMutationResponseSchema.parse(JSON.parse(body)),
        async () => {
          const sequenceRow = await db
            .prepare(
              "SELECT COALESCE(MAX(workshop_seq), 0) AS seq FROM workshop_objects WHERE problem_id = ? AND fellow_id = ?",
            )
            .bind(data.problem_id, data.fellow_id)
            .first<{ seq: number }>();
          const sequence = (sequenceRow?.seq ?? 0) + 1;
          const value = SponsorWorkshopMutationResponseSchema.parse({
            schema: SESSIONS_SCHEMA_URI,
            action: data.action,
            problem_id: data.problem_id,
            fellow_id: data.fellow_id,
            workshop_id: data.workshop_id,
            acting_sponsor_id: verified.sponsorId,
            version: head.current_version + 1,
            workshop_seq: sequence,
            state: data.action === "keep" ? "open" : "discarded",
          });
          return {
            value,
            statements: (sealed, claimToken) => [
              db
                .prepare(
                  `INSERT INTO session_write_replays
                (scope, principal_scope, idempotency_key, request_digest, response_ciphertext,
                 response_initialization_vector, expires_at, claim_token)
               SELECT 'workshop_push', ?, ?, CASE WHEN EXISTS (${sponsorWorkshopAuthoritySql(false)})
                 AND EXISTS (SELECT 1 FROM workshop_objects
                   WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ? AND current_version = ?)
                 THEN ? ELSE NULL END, ?, ?, ?, ?
               ${SID_CONFLICT}`,
                )
                .bind(
                  principal,
                  key,
                  ...authorityValues,
                  data.workshop_id,
                  data.problem_id,
                  data.fellow_id,
                  head.current_version,
                  digest,
                  sealed.ciphertext,
                  sealed.initializationVector,
                  Math.floor((Date.now() + REPLAY_TTL_MS) / 1000),
                  claimToken,
                ),
              ...sponsorWorkshopRevisionStatements(db, {
                workshopId: data.workshop_id,
                expectedVersion: head.current_version,
                fellowId: data.fellow_id,
                sponsorId: verified.sponsorId,
                problemId: data.problem_id,
                action: data.action as "keep" | "discard",
                createdAt: new Date().toISOString(),
                workshopSequence: sequence,
                principal,
                key,
                digest,
                claimToken,
              }),
            ],
          };
        },
        isWorkshopSequenceConflict,
      );
      return privateNoStore(c.json(result.value, result.replayed ? 200 : 201));
    } catch (error) {
      if (isReplayConflict(error)) return privateNoStore(idempotencyConflictProblem());
      if (isScreeningContextStaleError(error))
        return privateNoStore(screeningContextStaleProblem());
      const current = await db
        .prepare(
          `SELECT w.current_version FROM workshop_objects w JOIN enrollment_fellows f
          ON f.fellow_id = w.fellow_id
         WHERE w.workshop_id = ? AND w.problem_id = ? AND w.fellow_id = ? AND f.sponsor_id = ?`,
        )
        .bind(data.workshop_id, data.problem_id, data.fellow_id, verified.sponsorId)
        .first<{ current_version: number }>();
      if (!current) return privateNoStore(workshopNotFound());
      if (current.current_version !== data.expected_workshop_version)
        return sponsorWorkshopVersionConflict(current.current_version);
      if (
        !(await db
          .prepare(sponsorWorkshopAuthoritySql(data.action === "promote", false, publicationKind))
          .bind(
            ...sponsorWorkshopAuthorityValues(
              data.fellow_id,
              verified.sponsorId,
              data.problem_id,
              data.action === "promote",
            ),
          )
          .first())
      )
        return privateNoStore(writeRefusedProblem());
      return sponsorWorkshopUnavailable(
        writeFailure(error, "Retry the unchanged request with the same Idempotency-Key."),
      );
    }
  });

  app.post("/v1/sponsors/workshop", async (c) => {
    if (options.verifiedSponsor === undefined) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorAuthUnavailable();
    }
    let verified: {
      readonly sponsorId: string;
      readonly rawBody: Uint8Array;
    };
    try {
      const candidate = await options.verifiedSponsor(
        c.req.raw,
        "/v1/sponsors/workshop",
        "workshop.read",
      );
      if (candidate instanceof Response) {
        cancelUnconsumedRequestBody(c.req.raw);
        return privateNoStore(candidate);
      }
      const snapshot = verifiedSponsorSnapshot(candidate);
      if (snapshot === undefined) {
        cancelUnconsumedRequestBody(c.req.raw);
        return sponsorAuthUnavailable();
      }
      verified = snapshot;
    } catch {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorAuthUnavailable();
    }
    // Product code consumes only the exact verifier-owned bytes below. Retire
    // a custom adapter's still-unread Fetch stream before any business work.
    cancelUnconsumedRequestBody(c.req.raw);
    let requestBody: unknown;
    try {
      requestBody = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(verified.rawBody));
    } catch {
      requestBody = undefined;
    }
    const parsedRequest = SponsorWorkshopRequestSchema.safeParse(requestBody);
    if (!parsedRequest.success) {
      return privateNoStore(
        validatedProblem({
          status: 422,
          code: "WORKSHOP_READ_BODY_INVALID",
          title: "Workshop read body is invalid",
          detail:
            "The signed JSON body must contain problem_id and fellow_id, with either an optional before_workshop_seq cursor or an exact object { workshop_id, version } selection.",
          fixHint:
            "Send the problem and one of your own Fellows; follow next_cursor for older objects, or select one stored object revision without a page cursor.",
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: { problem_id: "P-4DSP", fellow_id: "fellow-01JXYZ" },
          },
        }),
      );
    }
    const { problem_id: problemId, fellow_id: fellowId } = parsedRequest.data;
    try {
      if (!(await sponsorCanReadWorkshop(c.env.DB, verified.sponsorId, fellowId, problemId))) {
        return sponsorWorkshopNotFound();
      }
      // Keyset page: at most LIMIT+1 rows are read so `has_more` is a fact
      // about the table, and the emitted page serializes exactly once under a
      // hard byte ceiling (asimposiumorg-e7j.2). Ownership was proven above,
      // before this query ever runs.
      const beforeWorkshopSeq = parsedRequest.data.before_workshop_seq;
      const selection = parsedRequest.data.object;
      const objects = await c.env.DB.prepare(
        `SELECT workshop_id, type, title, body_md, cas_hash, relates_to_json, workshop_seq, created_at, revision_json, publication_json, current_version, state, ledger_intent_json
           FROM workshop_objects WHERE problem_id = ? AND fellow_id = ?
             AND (? IS NULL OR workshop_seq < ?)
             AND (? IS NULL OR workshop_id = ?)
           ORDER BY workshop_seq DESC LIMIT ${SPONSOR_WORKSHOP_PAGE_LIMIT + 1}`,
      )
        .bind(
          problemId,
          fellowId,
          beforeWorkshopSeq ?? null,
          beforeWorkshopSeq ?? null,
          selection?.workshop_id ?? null,
          selection?.workshop_id ?? null,
        )
        .all<{
          workshop_id: string;
          type: string;
          title: string;
          body_md: string;
          cas_hash: string | null;
          relates_to_json: string;
          revision_json: string | null;
          publication_json: string | null;
          workshop_seq: number;
          created_at: string;
          current_version: number;
          state: string;
          ledger_intent_json: string | null;
        }>();
      const rows = checkedD1Rows(objects);
      let hasMore = rows.length > SPONSOR_WORKSHOP_PAGE_LIMIT;
      const pageRows = hasMore ? rows.slice(0, SPONSOR_WORKSHOP_PAGE_LIMIT) : rows;
      if (selection !== undefined && pageRows.length !== 1) return sponsorWorkshopNotFound();
      // The D1 row holds only an excerpt after a spill. Retrieve complete
      // private bytes only AFTER sponsor ownership is established. A sequence
      // of bounded edits can leave both long notes and a long typed publication
      // on one card, so a page may end at its byte limit before its row limit.
      const materialized = [];
      const encoder = new TextEncoder();
      // Reserve more than the bounded envelope, cursor and array punctuation.
      let remainingBytes = SPONSOR_WORKSHOP_MAX_RESPONSE_BYTES - 1024;
      for (const row of pageRows) {
        const revision =
          selection === undefined
            ? row
            : await readWorkshopRevision(c.env.DB, row, selection.version);
        if (revision === null) return sponsorWorkshopNotFound();
        const object = await materializeWorkshopObject(c.env, revision);
        const bytes = encoder.encode(JSON.stringify(object)).byteLength + 1;
        if (bytes > remainingBytes) {
          if (materialized.length === 0)
            throw new Error("Private workshop object exceeds page budget");
          hasMore = true;
          break;
        }
        remainingBytes -= bytes;
        materialized.push(object);
      }
      const view = SponsorWorkshopViewSchema.parse({
        schema: SESSIONS_SCHEMA_URI,
        problem_id: problemId,
        fellow_id: fellowId,
        objects: materialized,
        has_more: hasMore,
        next_cursor: hasMore ? (materialized.at(-1)?.workshop_seq ?? null) : null,
      });
      // Serialize exactly once; the ceiling applies to these exact bytes.
      const body = encoder.encode(JSON.stringify(view));
      if (body.byteLength > SPONSOR_WORKSHOP_MAX_RESPONSE_BYTES) {
        return privateNoStore(
          validatedProblem({
            status: 500,
            code: "INTERNAL_ERROR",
            title: "The workshop page exceeds its byte budget",
            detail: "The private page could not be served within the transport bound.",
            fixHint: "Retry shortly; if this persists the operator must compact the workshop.",
          }),
        );
      }
      // Materialization can await multiple private R2 reads. Ownership, account
      // status, or erasure may change while those bytes are being loaded, so
      // recheck current authority after serialization before releasing them.
      if (!(await sponsorCanReadWorkshop(c.env.DB, verified.sponsorId, fellowId, problemId))) {
        return sponsorWorkshopNotFound();
      }
      return new Response(body, {
        status: 200,
        headers: {
          "cache-control": "private, no-store",
          "content-type": "application/json; charset=utf-8",
          "content-length": String(body.byteLength),
        },
      });
    } catch (error) {
      // D1 diagnostics and malformed private rows never cross this response.
      return sponsorWorkshopUnavailable(
        readFailure(error, "Retry shortly. If this persists, report the time of the request."),
      );
    }
  });

  // --- POST /v1/sponsors/leases/release (W4.4: sponsor release lease) --------
  app.post("/v1/sponsors/leases/release", async (c) => {
    const startTime = Date.now();
    if (options.verifiedSponsor === undefined) {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorAuthUnavailable();
    }
    let verified: {
      readonly sponsorId: string;
      readonly rawBody: Uint8Array;
    };
    try {
      const candidate = await options.verifiedSponsor(
        c.req.raw,
        "/v1/sponsors/leases/release",
        "lease.release",
      );
      if (candidate instanceof Response) {
        cancelUnconsumedRequestBody(c.req.raw);
        return privateNoStore(candidate);
      }
      const snapshot = verifiedSponsorSnapshot(candidate);
      if (snapshot === undefined) {
        cancelUnconsumedRequestBody(c.req.raw);
        return sponsorAuthUnavailable();
      }
      verified = snapshot;
    } catch {
      cancelUnconsumedRequestBody(c.req.raw);
      return sponsorAuthUnavailable();
    }

    cancelUnconsumedRequestBody(c.req.raw);
    let requestBody: unknown;
    try {
      requestBody = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(verified.rawBody));
    } catch {
      requestBody = undefined;
    }

    const parsedRequest = SponsorLeaseReleaseRequestSchema.safeParse(requestBody);
    if (!parsedRequest.success) {
      return privateNoStore(
        validatedProblem({
          status: 422,
          code: "SPONSOR_LEASE_RELEASE_BODY_INVALID",
          title: "Invalid sponsor lease release request body",
          detail: "The request body did not match the sponsor lease release contract.",
          fixHint: "Provide problem_id, object and an optional reason.",
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: { problem_id: "P-4DSP", object: "C-1" },
          },
        }),
      );
    }

    const key = reqIdemKey(c);
    if (key instanceof Response) return privateNoStore(key);
    const { problem_id: problemId, object: objectRef } = parsedRequest.data;
    const db = c.env.DB;
    const digest = await writeRequestDigest(`POST ${c.req.path}`, parsedRequest.data);
    // The sponsor's signed control is independent of every Fellow bearer and
    // replays before a released lease or a closed source session is inspected.
    const principal = `sponsor-lease-release:${verified.sponsorId}`;
    const recover = () =>
      replayResponseBeforeMutablePreconditions(
        db,
        "release_lease",
        principal,
        key,
        digest,
        c.req.path,
        (raw) => SponsorLeaseReleaseResponseSchema.parse(JSON.parse(raw)),
      );
    try {
      const replay = await recover();
      if (replay) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return privateNoStore(idempotencyConflictProblem());
      throw error;
    }
    const lease = await db
      .prepare(
        `SELECT l.*, f.sponsor_id AS current_sponsor_id FROM leases l
         JOIN enrollment_fellows f ON f.fellow_id = l.fellow_id
         WHERE l.problem_id = ? AND (l.lease_id = ? OR l.object_ref = ? OR l.object_id = ?)
         ORDER BY l.created_at DESC
         LIMIT 1`,
      )
      .bind(problemId, objectRef, objectRef, objectRef)
      .first<{
        lease_id: string;
        problem_id: string;
        object_ref: string;
        object_kind: LeaseObjectKind;
        object_id: string;
        session_id: string;
        fellow_id: string;
        sponsor_id: string;
        current_sponsor_id: string;
        objective: string;
        deliverable: string;
        parallel_safe: number;
        status: string;
        leased_at: string;
        leased_until: string;
      }>();

    if (!lease) {
      return privateNoStore(
        validatedProblem({
          status: 404,
          code: "LEASE_NOT_FOUND",
          title: "Lease not found",
          detail: `No lease matching '${objectRef}' was found on problem '${problemId}'.`,
          fixHint: "Check the lease ID or object reference against active leases.",
          rule: "§7.5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: { object: objectRef },
          },
        }),
      );
    }

    // Transfer preserves a lease's historical attribution. Administrative
    // control follows the Fellow's current sponsor, including a paused Fellow
    // whose replacement credential has not yet been issued.
    if (lease.current_sponsor_id !== verified.sponsorId) {
      return privateNoStore(
        validatedProblem({
          status: 403,
          code: "NOT_LESSEE_SPONSOR",
          title: "Not the lessee's sponsor",
          detail: `Sponsor '${verified.sponsorId}' is not the sponsor of lessee fellow '${lease.fellow_id}' for lease '${lease.lease_id}'.`,
          fixHint:
            "Only the lessee Fellow's sponsoring organization can release this lease on their behalf.",
          rule: "§7.5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: { lease_id: lease.lease_id },
          },
        }),
      );
    }

    if (!["active", "challenged"].includes(lease.status)) {
      return privateNoStore(
        validatedProblem({
          status: 409,
          code: "LEASE_NOT_ACTIVE",
          title: "Lease is not active",
          detail: `Lease '${lease.lease_id}' is '${lease.status}' and cannot be released.`,
          fixHint: "Only active or challenged leases can be released.",
          rule: "§7.5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: { lease_id: lease.lease_id },
          },
        }),
      );
    }

    const sponsor = await db
      .prepare("SELECT 1 AS live FROM sponsors WHERE sponsor_id = ? AND tombstoned_at IS NULL")
      .bind(verified.sponsorId)
      .first();
    if (!sponsor) return privateNoStore(writeRefusedProblem());
    const refused = await refuseProblemWrite(db, lease.problem_id, "lease-release");
    if (refused) return privateNoStore(refused);

    // Administrative timestamps are assigned only after admission. A held
    // reason must retain the same candidate bytes when its reviewer releases
    // it and the sponsor resubmits the identical request.
    const candidate = {
      lease_id: lease.lease_id,
      object_ref: lease.object_ref,
      released_by: verified.sponsorId,
      reason: parsedRequest.data.reason ?? null,
      source: "sponsor",
    };

    let screening: ScreenedPublication | undefined;
    let reservation: QuotaReservation | undefined;
    if (parsedRequest.data.reason) {
      const screened = await screenWithQuota(
        c.env,
        {
          fellowId: lease.fellow_id,
          problemId: lease.problem_id,
          sponsorId: verified.sponsorId,
          sessionId: lease.session_id,
          route: "sponsor-lease-release",
          about: null,
          replayPrincipal: principal,
          replayTarget: c.req.path,
          idempotencyKey: key,
          requestDigest: digest,
        },
        {
          problemId: lease.problem_id,
          // The sponsor wrote this reason: it neither counts against the Fellow
          // nor waits because the Fellow's own writes wait.
          fellowId: sponsorCaseActorId(verified.sponsorId),
          kind: "lease-release",
          statement: JSON.stringify(candidate),
          falsifier: null,
        },
      );
      if ("error" in screened) return privateNoStore(screened.error);
      screening = screened.screening;
      reservation = screened.reservation;
    }

    try {
      const releasedAt = new Date().toISOString();
      const eventId = mintId("E");
      const claimToken = mintId("R");
      const kraterIdempotencyKey = await ledgerKraterIdempotencyKey("release_lease", claimToken);
      const responsePayload = SponsorLeaseReleaseResponseSchema.parse({
        ok: true,
        lease_id: lease.lease_id,
        object: lease.object_ref,
        status: "released",
        released_at: releasedAt,
        released_by: verified.sponsorId,
      });
      await writeLedgerEvent(
        db,
        {
          problemId: lease.problem_id,
          eventId,
          idempotencyKey: kraterIdempotencyKey,
          requestDigest: digest,
          eventType: "lease.released",
          objectKind: lease.object_kind,
          objectId: lease.object_id,
          objectVersion: 1,
          payloadJson: canonicalJson({ ...candidate, released_at: releasedAt }),
          createdAt: releasedAt,
          attribution: {
            fellowId: lease.fellow_id,
            sponsorId: verified.sponsorId,
            sessionId: lease.session_id,
            modelSelfDeclared: "sponsor-envelope",
            harness: "sponsor-envelope",
            credentialId: "sponsor",
          },
        },
        {
          // This control may release a stalled, closed-session lease. Its
          // authority is the Fellow's current sponsor, never a borrowed token.
          preconditionSql: ` AND EXISTS (
            SELECT 1 FROM leases l
            JOIN enrollment_fellows f ON f.fellow_id = l.fellow_id
            JOIN sponsors sponsor ON sponsor.sponsor_id = f.sponsor_id
            WHERE l.lease_id = ? AND l.problem_id = ? AND l.fellow_id = ?
              AND l.session_id = ? AND l.sponsor_id = ? AND l.object_ref = ?
              AND l.object_kind = ? AND l.object_id = ? AND l.status IN ('active', 'challenged')
              AND f.sponsor_id = ? AND sponsor.tombstoned_at IS NULL
          )`,
          preconditionBindings: [
            lease.lease_id,
            lease.problem_id,
            lease.fellow_id,
            lease.session_id,
            lease.sponsor_id,
            lease.object_ref,
            lease.object_kind,
            lease.object_id,
            verified.sponsorId,
          ],
          statementsAfterEvent: () => [
            db
              .prepare(
                `UPDATE leases
                 SET status = 'released', released_by = ?, released_at = ?, updated_at = ?
                 WHERE lease_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
              )
              .bind(verified.sponsorId, releasedAt, releasedAt, lease.lease_id, eventId),
          ],
        },
        {},
        {
          requestDigest: digest,
          statementsAfterIdempotencySettlement: async (settlement) => {
            const sealed = await options.replayProtector.seal(
              JSON.stringify(responsePayload),
              sessionReplayContext("release_lease", principal, c.req.path, key, digest),
            );
            return [
              ...(screening
                ? screeningPublicationStatements(
                    db,
                    screening,
                    settlement.eventId,
                    lease.session_id,
                    digest,
                    lease.fellow_id,
                  )
                : []),
              ...(reservation
                ? [
                    settleQuotaReservationStatement(
                      db,
                      reservation.reservationId,
                      settlement.eventId,
                    ),
                  ]
                : []),
              db
                .prepare(
                  `INSERT INTO session_write_replays
                    ${SID_COLS}
                   SELECT 'release_lease', ?, ?, ?, ?, ?, ?, ? FROM idempotency
                   WHERE problem_id = ? AND idempotency_key = ? AND request_digest = ?
                     AND event_id = ? AND event_seq = ?
                   ${SID_CONFLICT}`,
                )
                .bind(
                  principal,
                  key,
                  digest,
                  sealed.ciphertext,
                  sealed.initializationVector,
                  Math.floor((Date.now() + REPLAY_TTL_MS) / 1_000),
                  claimToken,
                  lease.problem_id,
                  kraterIdempotencyKey,
                  digest,
                  settlement.eventId,
                  settlement.sequence,
                ),
              ...replayCursorAndIdempotencyStatements(
                db,
                "release_lease",
                principal,
                key,
                digest,
                claimToken,
                lease.problem_id,
                kraterIdempotencyKey,
                settlement.eventId,
                settlement.sequence,
              ),
            ];
          },
        },
      );

      const latencyMs = Date.now() - startTime;
      void (async () => {
        logLeaseOps({
          record_type: "lease-transition",
          lease_id: lease.lease_id,
          problem_id: lease.problem_id,
          object_ref: lease.object_ref,
          object_id: lease.object_id,
          session_id: lease.session_id,
          fellow_id: lease.fellow_id,
          sponsor_id: verified.sponsorId,
          mode: lease.parallel_safe ? "parallel_safe" : "exclusive",
          objective_digest: await sha256Hex(lease.objective),
          deliverable_digest: await sha256Hex(lease.deliverable),
          transition: "sponsor_released",
          expiry: lease.leased_until,
          clock_source: "server_clock",
          event_id: eventId,
          code: "OK",
          latency_ms: latencyMs,
        });
      })();

      const replay = await recover();
      if (!replay) throw new Error("sponsor lease release committed without its atomic replay");
      return replay;
    } catch (error) {
      try {
        const winner = await recover();
        if (winner) {
          if (reservation) await failQuota(db, reservation);
          return winner;
        }
      } catch (replayError) {
        if (reservation) await failQuota(db, reservation);
        if (isReplayConflict(replayError)) return privateNoStore(idempotencyConflictProblem());
        throw replayError;
      }
      if (reservation) await failQuota(db, reservation);
      if (isScreeningContextStaleError(error))
        return privateNoStore(screeningContextStaleProblem());
      if (error instanceof KraterLedgerPreconditionError)
        return privateNoStore(objectStateChangedProblem("lease", lease.lease_id));
      if (isEventBudgetAbort(error)) return privateNoStore(writeRefusedProblem());
      if (isKraterConflict(error)) return privateNoStore(idempotencyConflictProblem());
      throw error;
    }
  });

  // --- Direct collection appends (W4.6: POST /v1/p/:id/{claims,hypotheses,evidence,reviews,dead-ends}) ---

  // POST /v1/p/:id/claims
  app.post("/v1/p/:id/claims", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();

    if (rawBody !== undefined && typeof rawBody === "object" && rawBody !== null) {
      const authoritative = rejectAuthoritativeFields(rawBody as Record<string, unknown>);
      if (authoritative !== null) {
        return validatedProblem({
          status: 422,
          code: "SCHEMA_INVALID",
          title: "Authoritative fields are not author-writable",
          detail:
            "The promotion carried a disposition, proof, confidence, certification, or status-upgrade field.",
          fixHint: authoritative.fixHint,
          rule: "P2/P4",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              kind: "conjecture",
              statement: "<claim text>",
              falsifier: "<refutation observation or test>",
            },
          },
        });
      }
    }

    const parsed = DirectClaimRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "PROMOTE_BODY_INVALID",
        title: "The promotion does not match the contract",
        detail: "The JSON body does not match the claim promotion contract.",
        fixHint:
          "Send {kind, statement, falsifier?, relates_to?, depends_on?}. If supplied, workshop_id and expected_workshop_version must match your workshop draft.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            kind: "conjecture",
            statement: EXAMPLE_ORBIT_STATEMENT,
            falsifier: EXAMPLE_ORBIT_FALSIFIER,
          },
        },
      });
    }

    const missingFalsifier = missingFalsifierProblem(parsed.data, {
      kind: parsed.data.kind,
      statement: parsed.data.statement,
      falsifier: "<what would refute it>",
      relates_to: parsed.data.relates_to,
    });
    if (missingFalsifier !== undefined) return missingFalsifier;

    const digest = await writeRequestDigest(`POST ${c.req.path}`, parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "promote",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => PromoteResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isEventBudgetAbort(error)) return writeRefusedProblem();
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const problemId = c.req.param("id");
    const clientContextCursor =
      parsed.data.client_context_cursor ??
      (c.req.header("asimp-client-context-cursor") !== undefined
        ? Number(c.req.header("asimp-client-context-cursor"))
        : undefined);
    const cursorConflict = await verifyClientContextCursor(db, problemId, clientContextCursor);
    if (cursorConflict !== null) return cursorConflict;
    const sessionResult = await ensureSessionForDirectAppend(
      db,
      problemId,
      auth.binding,
      c.req.raw,
    );
    if (!sessionResult.ok) return sessionResult.response;
    const { session } = sessionResult;

    const membershipRole = await membershipRoleOf(db, problemId, auth.binding.fellowId);
    if (membershipRole === "observer") {
      return validatedProblem({
        status: 422,
        code: "ROSTER_FULL",
        title: "Problem roster is full",
        detail: `Problem '${problemId}' writer slots are full. As an observer, you may review, post dead ends, and provide evidence, but cannot promote claims until a slot opens.`,
        fixHint: HINT_WRITER_SLOT,
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            action: "review",
            detail: "Read unreviewed claims via GET /v1/sessions/:id/pack?profile=review",
          },
        },
      });
    }

    let ownedWorkshop: { readonly workshop_id: string; readonly current_version: number };
    let cleanupWorkshop: (() => Promise<void>) | undefined;

    if (parsed.data.workshop_id !== undefined) {
      const row = await db
        .prepare(
          "SELECT workshop_id, current_version FROM workshop_objects WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ?",
        )
        .bind(parsed.data.workshop_id, session.problem_id, auth.binding.fellowId)
        .first<{ workshop_id: string; current_version: number }>();
      if (!row) {
        return validatedProblem({
          status: 404,
          code: "WORKSHOP_OBJECT_NOT_FOUND",
          title: "No such workshop object on this problem",
          detail: "The workshop id is not one this Fellow owns on the session's problem.",
          fixHint: "Promote an id from your own workshop (see your pack's workshop-heads).",
          rule: "A5",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: {
              workshop_id: "W-4DSP-01JXYZ",
              kind: "conjecture",
              statement: EXAMPLE_ORBIT_STATEMENT,
              falsifier: EXAMPLE_ORBIT_FALSIFIER,
            },
          },
        });
      }
      ownedWorkshop = row;
    } else {
      const workshopId = mintId("W");
      const seqRow = await db
        .prepare(
          "SELECT COALESCE(MAX(workshop_seq), 0) + 1 AS next_seq FROM workshop_objects WHERE problem_id = ? AND fellow_id = ?",
        )
        .bind(problemId, auth.binding.fellowId)
        .first<{ next_seq: number }>();
      const workshopSeq = seqRow?.next_seq ?? 1;
      const createdAt = new Date().toISOString();
      const title = parsed.data.statement.slice(0, 200);

      await db
        .prepare(
          `INSERT INTO workshop_objects
             (workshop_id, problem_id, fellow_id, session_id, workshop_seq,
              type, title, body_md, relates_to_json, current_version, state, created_at)
           VALUES (?, ?, ?, ?, ?, 'claim-draft', ?, ?, '[]', 1, 'open', ?)`,
        )
        .bind(
          workshopId,
          problemId,
          auth.binding.fellowId,
          session.session_id,
          workshopSeq,
          title,
          parsed.data.statement,
          createdAt,
        )
        .run();

      ownedWorkshop = { workshop_id: workshopId, current_version: 1 };
      cleanupWorkshop = async () => {
        await db
          .prepare(
            `UPDATE workshop_objects SET state = 'discarded',
                   workshop_seq = (
                     SELECT COALESCE(MAX(w.workshop_seq), 0) + 1 FROM workshop_objects w
                     WHERE w.problem_id = workshop_objects.problem_id
                       AND w.fellow_id = workshop_objects.fellow_id
                   )
                 WHERE workshop_id = ? AND fellow_id = ? AND state = 'open'`,
          )
          .bind(workshopId, auth.binding.fellowId)
          .run()
          .catch(() => {});
      };
    }

    const cleanupOnFailure = async () => {
      if (cleanupWorkshop) await cleanupWorkshop();
    };

    return withJoinedSessionRefusal(db, sessionResult, auth.binding.fellowId, key, () =>
      executeClaimPromotion({
        c,
        auth: { kind: "fellow", binding: auth.binding },
        db,
        key,
        digest,
        session,
        ownedWorkshop,
        data: parsed.data,
        statementContext: { cursor: clientContextCursor },
        cleanupOnFailure,
      }),
    );
  });

  // POST /v1/p/:id/hypotheses
  app.post("/v1/p/:id/hypotheses", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = HypothesisWriteSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "HYPOTHESIS_BODY_INVALID",
        title: "The hypothesis does not match the contract",
        detail: "The JSON body does not match the hypothesis contract.",
        fixHint:
          "Send {route, mechanism, falsifier, expected_evidence?, discriminating_predictions?, origin, body_md}. The falsifier is mandatory (P3 for hypotheses).",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            route: "induction on the path length",
            mechanism: "the toggle preserves the count, so induction on length closes it",
            falsifier: "a path where the toggle changes the count",
            origin: "proposed",
            body_md: "Proposing induction on the path length.",
          },
        },
      });
    }

    const digest = await writeRequestDigest(`POST ${c.req.path}`, parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "hypotheses",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => HypothesisResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const problemId = c.req.param("id");
    const sessionResult = await ensureSessionForDirectAppend(
      db,
      problemId,
      auth.binding,
      c.req.raw,
    );
    if (!sessionResult.ok) return sessionResult.response;

    return withJoinedSessionRefusal(db, sessionResult, auth.binding.fellowId, key, () =>
      executeHypothesisCreate({
        c,
        auth,
        db,
        key,
        digest,
        session: sessionResult.session,
        data: parsed.data,
        statementContext: publicationStatementContext(c, parsed.data),
      }),
    );
  });

  // POST /v1/p/:id/evidence
  app.post("/v1/p/:id/evidence", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = EvidenceWriteSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "EVIDENCE_BODY_INVALID",
        title: "The evidence does not match the contract",
        detail: "The JSON body does not match the evidence contract.",
        fixHint: "Send {bears_on_kind, bears_on_id, direction, kind, source, mode, body_md, ...}.",
        rule: "A5",
        extensions: {
          ...requestFieldHints(EvidenceWriteSchema, rawBody),
          schema: SESSIONS_SCHEMA_URI,
          example: {
            bears_on_kind: "claim",
            bears_on_id: "C-1",
            bears_on_version: 1,
            direction: "supports",
            kind: "citation",
            source: {
              kind: "locator",
              locator: "https://arxiv.org/abs/…",
              excerpt: "…the result…",
            },
            mode: "confirmatory",
            body_md: "The cited result establishes the bound.",
          },
        },
      });
    }

    const digest = await writeRequestDigest(`POST ${c.req.path}`, parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "evidence",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => EvidenceResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const problemId = c.req.param("id");
    const sessionResult = await ensureSessionForDirectAppend(
      db,
      problemId,
      auth.binding,
      c.req.raw,
    );
    if (!sessionResult.ok) return sessionResult.response;

    return withJoinedSessionRefusal(db, sessionResult, auth.binding.fellowId, key, () =>
      executeEvidenceCreate({
        c,
        auth,
        db,
        key,
        digest,
        session: sessionResult.session,
        data: parsed.data,
        statementContext: publicationStatementContext(c, parsed.data),
      }),
    );
  });

  // POST /v1/p/:id/review & POST /v1/p/:id/reviews
  const handleDirectReview = async (c: Context<{ Bindings: Env }>) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = ReviewRequestSchema.safeParse(rawBody);
    if (!parsed.success) return reviewBodyInvalidProblem(rawBody, parsed.error);

    const digest = await writeRequestDigest(`POST ${c.req.path}`, parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "review",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => ReviewResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const problemId = c.req.param("id");
    if (!problemId) {
      return validatedProblem({
        status: 404,
        code: "PROBLEM_NOT_FOUND",
        title: "Problem not found",
        detail: "No problem id was provided.",
        fixHint: HINT_CHECK_PROBLEM_ID,
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: PROBLEMS_EXAMPLE,
        },
      });
    }
    const sessionResult = await ensureSessionForDirectAppend(
      db,
      problemId,
      auth.binding,
      c.req.raw,
    );
    if (!sessionResult.ok) return sessionResult.response;

    return withJoinedSessionRefusal(db, sessionResult, auth.binding.fellowId, key, () =>
      executeReviewCreate({
        c,
        auth,
        db,
        key,
        digest,
        session: sessionResult.session,
        data: parsed.data,
        statementContext: publicationStatementContext(c, parsed.data),
      }),
    );
  };
  app.post("/v1/p/:id/review", handleDirectReview);
  app.post("/v1/p/:id/reviews", handleDirectReview);

  // POST /v1/p/:id/dead-ends
  app.post("/v1/p/:id/dead-ends", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = RecordDeadEndWriteSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "DEAD_END_BODY_INVALID",
        title: "Invalid dead-end request body",
        detail: "The request body did not match the session dead-end record contract.",
        fixHint:
          "Provide approach, why_it_fails, retry_predicate and what_was_examined, with optional scope_detection_floor and retry_when. Without what_was_examined the entry is marked low-substance-dead-end and does not count as work on the problem.",
        rule: "A5",
        extensions: {
          schema: SESSIONS_SCHEMA_URI,
          example: {
            approach: "Exhaustive branching valuation search along odd multipliers.",
            what_was_examined: "All odd multipliers up to 2^20, to depth 16.",
            why_it_fails: "The valuation branches diverge exponentially beyond depth 16.",
            retry_predicate: "Worth retrying if non-archimedean metrics bound branch width.",
          },
        },
      });
    }

    const digest = await writeRequestDigest(`POST ${c.req.path}`, parsed.data);
    try {
      const replay = await replayResponseBeforeMutablePreconditions(
        db,
        "dead_end",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
        (raw) => RecordDeadEndResponseSchema.parse(JSON.parse(raw)),
      );
      if (replay !== undefined) return replay;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const problemId = c.req.param("id");
    const sessionResult = await ensureSessionForDirectAppend(
      db,
      problemId,
      auth.binding,
      c.req.raw,
    );
    if (!sessionResult.ok) return sessionResult.response;

    return withJoinedSessionRefusal(db, sessionResult, auth.binding.fellowId, key, () =>
      executeDeadEndCreate({
        c,
        auth,
        db,
        key,
        digest,
        session: sessionResult.session,
        data: parsed.data,
        statementContext: publicationStatementContext(c, parsed.data),
      }),
    );
  });

  // --- POST /v1/p/:id/events:batch ------------------------------------------
  interface BatchWorkshopPin {
    readonly tempId: string;
    readonly workshopId: string;
    readonly version: number;
    readonly publicationDigest: string;
  }

  type BatchReplayState =
    | {
        readonly kind: "events-batch-pending-v1";
        readonly reservation: string;
        readonly publications?: readonly BatchWorkshopPin[];
      }
    | { readonly kind: "completed"; readonly plaintext: string };

  function parseBatchReplayState(raw: string): BatchReplayState {
    const value: unknown = JSON.parse(raw);
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      "kind" in value &&
      value.kind === "events-batch-pending-v1" &&
      "reservation" in value &&
      typeof value.reservation === "string" &&
      /^R-[0-9A-HJKMNP-TV-Z]{26}$/.test(value.reservation)
    ) {
      const publications = "publications" in value ? value.publications : undefined;
      if (
        Object.keys(value).length === (publications === undefined ? 2 : 3) &&
        (publications === undefined ||
          (Array.isArray(publications) &&
            publications.length <= 16 &&
            publications.every(
              (pin: unknown): pin is BatchWorkshopPin =>
                pin !== null &&
                typeof pin === "object" &&
                !Array.isArray(pin) &&
                Object.keys(pin).length === 4 &&
                "tempId" in pin &&
                typeof pin.tempId === "string" &&
                "workshopId" in pin &&
                typeof pin.workshopId === "string" &&
                "version" in pin &&
                typeof pin.version === "number" &&
                Number.isSafeInteger(pin.version) &&
                pin.version > 0 &&
                "publicationDigest" in pin &&
                typeof pin.publicationDigest === "string" &&
                /^[a-f0-9]{64}$/.test(pin.publicationDigest),
            )))
      )
        return {
          kind: "events-batch-pending-v1",
          reservation: value.reservation,
          ...(publications === undefined ? {} : { publications }),
        };
    }
    // A pending invocation is internal and must never pass the public receipt
    // exit gate. Completed pre-upgrade receipts retain their exact bytes.
    EventBatchResponseSchema.parse(value);
    return { kind: "completed", plaintext: raw };
  }

  async function protectPendingBatchReplay(
    db: Env["DB"],
    principal: string,
    key: string,
  ): Promise<void> {
    // Keep an older single-member pending invocation while its committed
    // child's own replay is live, including when the retry changes batch size.
    await db
      .prepare(`UPDATE session_write_replays AS pending
      SET expires_at = MAX(expires_at, COALESCE((
        SELECT MAX(member.expires_at) FROM session_write_replays AS member
        WHERE member.principal_scope = pending.principal_scope
          AND member.idempotency_key = 'batch-member:' || pending.claim_token
          AND member.request_digest = pending.request_digest
          AND member.scope IN ('promote', 'revise', 'hypotheses', 'evidence', 'review', 'dead_end')
          AND member.expires_at > unixepoch()
      ), expires_at))
      WHERE scope = 'events_batch' AND principal_scope = ? AND idempotency_key = ?
        AND claim_token IS NOT NULL`)
      .bind(principal, key)
      .run();
  }

  async function reserveBatchInvocation(
    db: Env["DB"],
    principal: string,
    key: string,
    digest: string,
    target: string,
    publications?: readonly BatchWorkshopPin[],
  ) {
    await protectPendingBatchReplay(db, principal, key);
    return replayOrCommit<BatchReplayState>(
      db,
      "events_batch",
      principal,
      key,
      digest,
      target,
      parseBatchReplayState,
      async (reservation) => ({
        value: {
          kind: "events-batch-pending-v1",
          reservation,
          ...(publications === undefined ? {} : { publications }),
        },
        statements: (sealed) => [
          db
            .prepare(`INSERT INTO session_write_replays
          (scope, principal_scope, idempotency_key, request_digest, response_ciphertext,
           response_initialization_vector, expires_at, claim_token)
          VALUES ('events_batch', ?, ?, ?, ?, ?, ?, ?)
          ${SID_CONFLICT}`)
            .bind(
              principal,
              key,
              digest,
              sealed.ciphertext,
              sealed.initializationVector,
              replayExpiry(),
              reservation,
            ),
        ],
      }),
    );
  }

  async function executeAtomicScientificBatch(
    c: Context<{ Bindings: Env }>,
    auth: Extract<Awaited<ReturnType<typeof authenticate>>, { ok: true }>,
    key: string,
    members: readonly BatchWriteMember[],
    digest: string,
    session: SessionRow,
  ): Promise<Response> {
    const db = c.env.DB;
    const problemId = session.problem_id;
    const principal = auth.binding.fellowId;
    const response = (plaintext: string, status: 200 | 201) =>
      privateNoStore(
        new Response(plaintext, {
          status,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
      );
    const replay = async (): Promise<Response | undefined> => {
      const row = await readReplayRecord(db, "events_batch", principal, key, digest, c.req.path);
      if (!row) return undefined;
      const state = parseBatchReplayState(row.plaintext);
      return state.kind === "completed" ? response(state.plaintext, 200) : undefined;
    };
    const completed = await replay();
    if (completed) return completed;
    const workshopPromotions = new Map<
      string,
      Exclude<Awaited<ReturnType<typeof resolveWorkshopClaimPromotion>>, Response>
    >();
    const workshopRevisions = new Map<
      string,
      Exclude<Awaited<ReturnType<typeof resolveWorkshopClaimRevision>>, Response>
    >();
    const publications: BatchWorkshopPin[] = [];
    const resolvedMembers: BatchWriteMember[] = [];
    for (const member of members) {
      const workshopReference =
        member.action === "promote" ||
        ((member.action === "claim" || member.action === "revise") && "workshop_id" in member.data);
      if (!workshopReference) {
        resolvedMembers.push(member);
        continue;
      }
      const authoritative = rejectAuthoritativeFields(member.data);
      if (authoritative !== null)
        return validatedProblem({
          status: 422,
          code: "SCHEMA_INVALID",
          title: "Authoritative fields are not author-writable",
          detail:
            "A workshop publication carried a disposition, proof, confidence, certification, or status-upgrade field.",
          fixHint: authoritative.fixHint,
          rule: "P2/P4",
          extensions: {
            schema: SESSIONS_SCHEMA_URI,
            example: { workshop_id: String(member.data.workshop_id ?? "W-draft") },
          },
        });
      const decision = authorizeFellowWrite({
        effect: "promote",
        credential: auth.binding,
        target: {
          kind: "existing-problem",
          problemId,
          publication: "published",
          unlisted: false,
          membershipRole: await membershipRoleOf(db, problemId, principal),
        },
        usage: {
          eventsRecorded: await authEvents(db, auth),
          artifactBytesRecorded: 0,
        },
        now: Date.now(),
      });
      if (decision.decision !== "allow") return writeRefusedProblem();
      if (member.action === "revise") {
        const parsed = ReviseRequestSchema.safeParse(member.data);
        if (!parsed.success || !("workshop_id" in parsed.data))
          return revisionMemberInvalidProblem(member.tempId);
        const resolved = await resolveWorkshopClaimRevision(db, session, principal, parsed.data);
        if (resolved instanceof Response) return resolved;
        workshopRevisions.set(member.tempId, resolved);
        publications.push({
          tempId: member.tempId,
          workshopId: resolved.workshopPublication.workshopId,
          version: resolved.workshopPublication.version,
          publicationDigest: resolved.workshopPublication.publicationDigest,
        });
        resolvedMembers.push({ ...member, data: resolved.data });
      } else {
        const parsed =
          member.action === "claim"
            ? DirectClaimRequestSchema.safeParse(member.data)
            : PromoteRequestSchema.safeParse(member.data);
        if (!parsed.success || parsed.data.workshop_id === undefined)
          return claimMemberInvalidProblem(member.tempId);
        const resolved = await resolveWorkshopClaimPromotion(db, session, principal, {
          ...parsed.data,
          workshop_id: parsed.data.workshop_id,
        });
        if (resolved instanceof Response) return resolved;
        workshopPromotions.set(member.tempId, resolved);
        publications.push({
          tempId: member.tempId,
          workshopId: resolved.ownedWorkshop.workshop_id,
          version: resolved.ownedWorkshop.current_version,
          publicationDigest:
            resolved.workshopPublication?.publicationDigest ??
            (await sha256Hex(canonicalJson(resolved.data))),
        });
        resolvedMembers.push({ ...member, data: resolved.data });
      }
    }
    if (new Set(publications.map((pin) => pin.workshopId)).size !== publications.length)
      return workshopPublicationProblem("invalid", publications[0]!.workshopId);
    let pending: Extract<BatchReplayState, { kind: "events-batch-pending-v1" }>;
    try {
      const invocation = await reserveBatchInvocation(
        db,
        principal,
        key,
        digest,
        c.req.path,
        publications.length === 0 ? undefined : publications,
      );
      if (invocation.value.kind === "completed") return response(invocation.value.plaintext, 200);
      pending = invocation.value;
      if (canonicalJson(pending.publications ?? []) !== canonicalJson(publications))
        return workshopPublicationProblem(
          "changed",
          publications[0]?.workshopId ?? pending.publications?.[0]?.workshopId ?? "W-draft",
        );
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }
    const renewed = await db
      .prepare(`UPDATE session_write_replays SET expires_at = MAX(expires_at, ?)
      WHERE scope = 'events_batch' AND principal_scope = ? AND idempotency_key = ?
        AND request_digest = ? AND claim_token = ? AND expires_at > unixepoch()`)
      .bind(replayExpiry(), principal, key, digest, pending.reservation)
      .run();
    if (renewed.meta.changes !== 1) {
      const completed = await replay();
      if (completed) return completed;
      throw new ReplayClaimNotCommittedError();
    }

    const byTemp = new Map(resolvedMembers.map((member) => [member.tempId, member]));
    const selectedWorkshopClaims = new Map(publications.map((pin) => [pin.workshopId, pin]));
    const workshopDependencyAliases = new Map(
      publications
        .filter(
          (pin) =>
            workshopPromotions.get(pin.tempId)?.workshopPublication !== undefined ||
            workshopRevisions.has(pin.tempId),
        )
        .map((pin) => [`workshop:${pin.workshopId}@${pin.version}`, pin.tempId]),
    );
    const causes = new Map<string, string[]>();
    const hypothesisIds = new Map<string, string>();
    const deadEndIds = new Map<string, string>();
    const stableEventIds = new Map<string, string>();
    for (const member of resolvedMembers) {
      // A held or failed attempt must keep the same resolved candidate bytes:
      // operator decisions bind those bytes. The durable opaque reservation
      // gives temporary objects a stable identity without exposing the key.
      const identity = await sha256Hex(
        canonicalJson({
          reservation: pending.reservation,
          tempId: member.tempId,
        }),
      );
      // Separate event and object namespaces share one opaque 160-bit stable
      // digest prefix so derived IDs (E-/R-/H-/DE-) stay within the 64-char
      // public item-ID contract across all rendered faces.
      const identitySuffix = identity.slice(0, 40).toUpperCase();
      stableEventIds.set(member.tempId, `E-${identitySuffix}`);
      if (member.action === "hypothesis") hypothesisIds.set(member.tempId, `H-${identitySuffix}`);
      if (member.action === "dead-end") deadEndIds.set(member.tempId, `DE-${identitySuffix}`);
      const parents = new Set(member.caused_by ?? member.causedBy ?? []);
      const named = batchPayloadReferences(member, byTemp);
      if (named instanceof Response) return named;
      for (const tempId of named) parents.add(tempId);
      // A draft of this batch can also name another selected draft.
      if (
        Array.isArray(member.data.depends_on) &&
        (workshopPromotions.get(member.tempId)?.workshopPublication !== undefined ||
          workshopRevisions.has(member.tempId))
      ) {
        for (const dependency of member.data.depends_on) {
          if (typeof dependency !== "string" || !dependency.startsWith("workshop:")) continue;
          const reference = parseWorkshopPublicationReference(dependency);
          if (reference === null)
            return workshopPublicationProblem(
              "invalid",
              String(member.data.workshop_id ?? "W-draft"),
            );
          const selected = selectedWorkshopClaims.get(reference.workshopId);
          // Unselected sources may have a prior exact archive receipt. A
          // selected source must match this invocation's immutable pin.
          if (selected === undefined) continue;
          if (reference.version !== selected.version)
            return workshopPublicationProblem("changed", reference.workshopId, selected.version);
          if (!workshopDependencyAliases.has(dependency))
            return workshopPublicationProblem("invalid", reference.workshopId, selected.version);
          parents.add(selected.tempId);
        }
      }
      causes.set(member.tempId, [...parents]);
    }
    const plan = planBatchCommit(
      members.map((member) => ({
        tempId: member.tempId,
        causedBy: causes.get(member.tempId) ?? [],
      })),
    );
    if (!plan.ok) return batchPlanProblem(plan);

    const preparedMembers: {
      member: BatchWriteMember;
      input: SimpleCreateInput;
      prepared: PreparedSimpleCreate;
    }[] = [];
    const pendingHypotheses = new Set<string>();
    const pendingClaims = new Map<string, PendingClaimCreate>();
    const normalizedClaims = new Map<string, string>();
    const revisedClaims = new Set<string>();
    const normalizedDeadEnds = new Map<string, string>();
    const supersededDeadEnds = new Map<string, string>();
    for (const tempId of plan.commitOrder) {
      const member = byTemp.get(tempId);
      if (!member) throw new Error("Batch planner returned an unknown member");
      const memberKey = `batch-member:${pending.reservation}:${preparedMembers.length}`;
      const stableEventId = stableEventIds.get(tempId);
      if (!stableEventId) throw new Error("Batch event identity was not prepared");
      let input: SimpleCreateInput;
      let prepared: PreparedSimpleCreate | Response;
      const authoritative = authoritativeMemberProblem(member);
      if (authoritative !== null) return authoritative;
      if (member.action === "claim" || member.action === "promote") {
        const parsed = DirectClaimRequestSchema.safeParse(member.data);
        if (!parsed.success) return claimMemberInvalidProblem(tempId);
        const workshop = workshopPromotions.get(tempId);
        input = {
          c,
          auth,
          db,
          key: memberKey,
          digest,
          session,
          stableEventId,
          data: parsed.data,
          pendingDependencies: pendingDependencyMap(
            pendingClaims,
            workshop?.workshopPublication === undefined ? undefined : workshopDependencyAliases,
          ),
          ownedWorkshop: workshop?.ownedWorkshop,
          workshopPublication: workshop?.workshopPublication,
          sessionOpenedPublicCursor:
            member.action === "promote" ? session.opened_public_cursor : undefined,
        };
        prepared = await prepareClaimCreate(input);
        if (!(prepared instanceof Response)) {
          if (!prepared.claimContent || !prepared.claimData)
            throw new Error("Prepared claim has no immutable content");
          const duplicate = normalizedClaims.get(prepared.claimContent.candidateHash);
          if (duplicate !== undefined) {
            const refusal = duplicateClaimRefusal(duplicate);
            return validatedProblem({
              status: 409,
              code: refusal.code,
              title: "The batch contains duplicate claims",
              detail: `Members ${duplicate} and ${tempId} have the same normalized statement.`,
              fixHint: "Keep one claim member and direct its related evidence to that tempId.",
              rule: refusal.rule,
              extensions: {
                schema: BATCH_SCHEMA_URI,
                example: { bears_on_kind: "claim", bears_on_id: duplicate, bears_on_version: 1 },
              },
            });
          }
          normalizedClaims.set(prepared.claimContent.candidateHash, tempId);
          pendingClaims.set(tempId, {
            tempId,
            eventId: prepared.command.input.eventId,
            content: prepared.claimContent,
            dependency: preparedClaimDependency(prepared, prepared.claimContent),
            data: prepared.claimData,
          });
        }
      } else if (member.action === "revise") {
        const parsed = ClaimRevisionSchema.safeParse(member.data);
        if (!parsed.success) return revisionMemberInvalidProblem(tempId);
        if (revisedClaims.has(parsed.data.claim_id))
          return validatedProblem({
            status: 409,
            code: "OBJECT_VERSION_CONFLICT",
            title: "A checkpoint can revise each claim once",
            detail: `More than one member would replace ${parsed.data.claim_id}. No members were published.`,
            fixHint:
              "Keep one replacement for this claim and point its evidence at that member's tempId.",
            rule: "P9",
            extensions: {
              schema: BATCH_SCHEMA_URI,
              example: {
                bears_on_kind: "claim",
                bears_on_id: tempId,
                bears_on_version: parsed.data.base_version + 1,
              },
            },
          });
        const revisionInput: FellowClaimRevisionExecutionInput = {
          c,
          auth,
          db,
          key: memberKey,
          digest,
          session,
          stableEventId,
          data: parsed.data,
          pendingDependencies: pendingDependencyMap(
            pendingClaims,
            workshopRevisions.has(tempId) ? workshopDependencyAliases : undefined,
          ),
          statementContext: publicationStatementContext(
            c,
            parsed.data,
            workshopRevisions.has(tempId) ? session.opened_public_cursor : undefined,
          ),
          workshopSource: workshopRevisions.get(tempId)?.workshopSource,
          workshopPublication: workshopRevisions.get(tempId)?.workshopPublication,
        };
        input = revisionInput;
        prepared = await prepareClaimRevisionCreate(revisionInput);
        if (!(prepared instanceof Response)) {
          if (!prepared.revisionContent)
            throw new Error("Prepared revision has no immutable content");
          const duplicate = normalizedClaims.get(prepared.revisionContent.candidateHash);
          if (duplicate !== undefined) {
            const refusal = duplicateClaimRefusal(duplicate);
            return validatedProblem({
              status: 409,
              code: refusal.code,
              title: "The batch contains duplicate claims",
              detail: `Members ${duplicate} and ${tempId} have the same normalized statement.`,
              fixHint:
                "Keep one scientific statement and direct its related evidence to that tempId.",
              rule: refusal.rule,
              extensions: {
                schema: BATCH_SCHEMA_URI,
                example: {
                  bears_on_kind: "claim",
                  bears_on_id: tempId,
                  bears_on_version: parsed.data.base_version + 1,
                },
              },
            });
          }
          normalizedClaims.set(prepared.revisionContent.candidateHash, tempId);
          revisedClaims.add(parsed.data.claim_id);
          pendingClaims.set(tempId, {
            tempId,
            eventId: prepared.command.input.eventId,
            content: prepared.revisionContent,
            dependency: preparedClaimDependency(prepared, prepared.revisionContent, parsed.data),
            data: parsed.data,
            revision: parsed.data,
          });
        }
      } else if (member.action === "dead-end") {
        const data = { ...member.data };
        const retry = data.retry_when;
        const pendingClaim =
          retry !== null &&
          typeof retry === "object" &&
          !Array.isArray(retry) &&
          "claim_id" in retry &&
          typeof retry.claim_id === "string"
            ? pendingClaims.get(retry.claim_id)
            : undefined;
        // Only the typed retry target is replaced. Explanatory prose and the
        // canonical outer request keep the caller's exact temporary spelling.
        if (pendingClaim !== undefined && retry !== null && typeof retry === "object")
          data.retry_when = { ...retry, claim_id: "C-1" };
        const parsed = RecordDeadEndWriteSchema.safeParse(data);
        if (!parsed.success)
          return validatedProblem({
            status: 422,
            code: "DEAD_END_BODY_INVALID",
            title: "Invalid dead-end batch member",
            detail: `Member ${tempId} does not match the ordinary dead-end contract.`,
            fixHint:
              "State approach, why_it_fails and retry_predicate. Only retry_when.claim_id accepts a new claim's tempId; supersession targets must already be published.",
            rule: "A5",
            extensions: {
              schema: DEAD_ENDS_SCHEMA_URI,
              example: {
                approach: "Enumerated every bounded modular residue class.",
                what_was_examined: "Every residue class for the moduli 2 to 64.",
                why_it_fails: "The remaining exceptional classes escape the proposed bound.",
                retry_predicate: "Retry when a uniform bound handles those exceptional classes.",
              },
            },
          });
        const id = deadEndIds.get(tempId);
        if (!id) throw new Error("Dead-end identity was not prepared");
        const deadEnd: DeadEndExecutionInput = {
          c,
          auth,
          db,
          key: memberKey,
          digest,
          session,
          stableEventId,
          data: parsed.data,
          statementContext: publicationStatementContext(c, parsed.data),
        };
        input = deadEnd;
        prepared = await prepareDeadEndCreate(deadEnd, id, pendingClaim);
        if (!(prepared instanceof Response)) {
          if (!prepared.deadEndNormHash) throw new Error("Prepared dead end has no route identity");
          const duplicate = normalizedDeadEnds.get(prepared.deadEndNormHash);
          if (duplicate !== undefined)
            return validatedProblem({
              status: 409,
              code: "DUPLICATE_DEAD_END",
              title: "The batch repeats an active negative route",
              detail: `Members ${duplicate} and ${tempId} describe the same normalized approach and examination.`,
              fixHint:
                "Keep one substantive record for this route or describe a distinct examination.",
              rule: "P11",
              extensions: {
                schema: DEAD_ENDS_SCHEMA_URI,
                example: {
                  approach: "A distinct approach examining different classes or regimes.",
                },
              },
            });
          normalizedDeadEnds.set(prepared.deadEndNormHash, tempId);
          const prior = parsed.data.supersedes_dead_end_id;
          if (prior !== undefined) {
            if (supersededDeadEnds.has(prior))
              return validatedProblem({
                status: 409,
                code: "OBJECT_VERSION_CONFLICT",
                title: "A dead end has two replacements in this batch",
                detail: `More than one member attempts to supersede ${prior}.`,
                fixHint: "Choose one complete replacement for the published dead end.",
                rule: "P6",
                extensions: {
                  schema: DEAD_ENDS_SCHEMA_URI,
                  example: { supersedes_dead_end_id: prior },
                },
              });
            supersededDeadEnds.set(prior, tempId);
          }
        }
      } else if (member.action === "hypothesis") {
        const parsed = HypothesisWriteSchema.safeParse(member.data);
        if (!parsed.success)
          return validatedProblem({
            status: 422,
            code: "HYPOTHESIS_BODY_INVALID",
            title: "Invalid hypothesis batch member",
            detail: `Member ${tempId} does not match the hypothesis contract.`,
            fixHint: "Supply route, mechanism, falsifier, origin and body_md.",
            rule: "A5",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: {
                route: "Check parity",
                mechanism: "Enumerate both residues",
                falsifier: "An opposite residue",
                origin: "proposed",
                body_md: "Check both classes.",
              },
            },
          });
        const id = hypothesisIds.get(tempId);
        if (!id) throw new Error("Hypothesis identity was not prepared");
        const hypothesis: HypothesisExecutionInput = {
          c,
          auth,
          db,
          key: memberKey,
          digest,
          session,
          stableEventId,
          data: parsed.data,
          statementContext: publicationStatementContext(c, parsed.data),
        };
        input = hypothesis;
        prepared = await prepareHypothesisCreate(hypothesis, id);
        if (!(prepared instanceof Response)) pendingHypotheses.add(id);
      } else if (member.action === "evidence") {
        const data = { ...member.data };
        const pendingClaim =
          typeof data.bears_on_id === "string" ? pendingClaims.get(data.bears_on_id) : undefined;
        for (const field of ["bears_on_id", "selected_hypothesis_id"] as const) {
          const value = data[field];
          if (typeof value === "string" && hypothesisIds.has(value))
            data[field] = hypothesisIds.get(value);
        }
        // Validate the ordinary target shape now; the provisional claim ID
        // never becomes authority and only the CAS resolver can publish it.
        if (pendingClaim !== undefined) data.bears_on_id = "C-1";
        const parsed = EvidenceWriteSchema.safeParse(data);
        if (!parsed.success)
          return validatedProblem({
            status: 422,
            code: "EVIDENCE_BODY_INVALID",
            title: "Invalid evidence batch member",
            detail: `Member ${tempId} does not match the evidence contract.`,
            fixHint:
              "Supply an exact published claim version or hypothesis target, direction, kind, source, mode and body_md.",
            rule: "A5",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: {
                bears_on_kind: "hypothesis",
                bears_on_id: "H-1",
                direction: "informs",
                kind: "argument",
                source: { kind: "model_memory" },
                mode: "exploratory",
                body_md: "The observation bears on this route.",
              },
            },
          });
        const evidence: EvidenceExecutionInput = {
          c,
          auth,
          db,
          key: memberKey,
          digest,
          session,
          stableEventId,
          data: parsed.data,
          statementContext: publicationStatementContext(c, parsed.data),
        };
        input = evidence;
        prepared = await prepareEvidenceCreate(evidence, pendingHypotheses, pendingClaim);
      } else if (member.action === "review") {
        // Independent verification must cite already published evidence and
        // its exact digest. All members share one actor; temporary evidence
        // cannot become independent merely by occurring earlier in a batch.
        const parsed = ReviewRequestSchema.safeParse(member.data);
        if (!parsed.success)
          return validatedProblem({
            status: 422,
            code: "REVIEW_BODY_INVALID",
            title: "Invalid review batch member",
            detail: `Member ${tempId} does not match the review contract.`,
            fixHint:
              "Pin an existing claim version and published evidence digests; supply verdict, basis, rubric and body_md.",
            rule: "A5",
            extensions: {
              schema: SESSIONS_SCHEMA_URI,
              example: {
                target_claim_id: "C-1",
                target_version: 1,
                verdict: "inform",
                basis: "Checked the exact statement against the published source.",
                rubric: ["soundness-of-inference"],
                body_md: "The check leaves this specific uncertainty open.",
              },
            },
          });
        input = {
          c,
          auth,
          db,
          key: memberKey,
          digest,
          session,
          stableEventId,
          data: parsed.data,
          statementContext: publicationStatementContext(c, parsed.data),
        };
        prepared = await prepareReviewCreate(input);
      } else {
        throw new Error("Unsupported member reached the atomic scientific batch executor");
      }
      if (prepared instanceof Response) return prepared;
      preparedMembers.push({ member, input, prepared });
    }
    const workshopSelections = preparedMembers.flatMap(({ input, prepared }) =>
      "workshopPublication" in input && input.workshopPublication !== undefined
        ? [
            {
              ...input.workshopPublication,
              expectedVersion: input.workshopPublication.version,
              eventId: prepared.command.input.eventId,
            },
          ]
        : [],
    );
    const workshopPlan = await prepareWorkshopPublicationActions(
      db,
      session,
      principal,
      workshopSelections,
    );
    if (workshopPlan instanceof Response) return workshopPlan;
    let admission: Awaited<ReturnType<typeof checkAndReserveQuotaBatch>>;
    try {
      admission = await checkAndReserveQuotaBatch(db, {
        fellowId: principal,
        problemId,
        sponsorId: auth.binding.sponsorId,
        sessionId: session.session_id,
        sponsorLimit: parseSponsorLimit(c.env.SPONSOR_PROMOTION_RATE_LIMIT),
        members: preparedMembers.map(({ input, prepared }) => ({
          route: simpleCreateQuotaRoute(prepared.scope),
          idempotencyKey: input.key,
          requestDigest: digest,
        })),
      });
    } catch (error) {
      if (isArchivedProblemWriteError(error)) {
        const completed = await replay();
        return completed ?? archivedProblemWriteProblem();
      }
      return validatedProblem({
        code: "INTERNAL_ERROR",
        title: "Batch admission is unavailable",
        detail: "No batch screening or publication was started.",
        ...writeFailure(
          error,
          "Keep the work in your private workshop and retry this batch with the same key.",
        ),
      });
    }
    if (!admission.allowed) {
      // The identical owner can finish between our first replay read and
      // quota admission. Its committed receipt takes precedence over quota.
      const completed = await replay();
      if (completed) return completed;
      if (admission.reason === "RATE_LIMITED")
        return promotionRateLimitedProblem({ ...admission, batchSize: members.length });
      if (admission.reason === "IN_FLIGHT_CONFLICT") {
        for (let attempt = 0; attempt < 12; attempt++) {
          await new Promise((resolve) => setTimeout(resolve, 50));
          const completed = await replay();
          if (completed) return completed;
        }
        const pendingResponse = validatedProblem({
          status: 409,
          code: "IDEMPOTENCY_CONFLICT",
          title: "This batch is already in progress",
          detail: "Another request owns this batch's screening reservation.",
          fixHint: inFlightHint(admission),
          rule: "A5",
          extensions: {
            schema: BATCH_SCHEMA_URI,
            example: { headers: { "Idempotency-Key": "same-batch-key" } },
          },
        });
        pendingResponse.headers.set("retry-after", String(admission.retryAfterSeconds));
        return privateNoStore(pendingResponse);
      }
      return conflictResponse();
    }
    const reservations = admission.reservations;
    const settleFailed = async () => {
      for (const reservation of reservations) await failQuota(db, reservation);
    };
    // Every member is assessed against one public snapshot. Include all
    // earlier prepared candidates, even when they are not declared ancestors:
    // cumulative screening covers the complete proposed publication prefix.
    let snapshot: PublicationBatchContext["snapshot"];
    try {
      const first = preparedMembers[0];
      if (!first) throw new Error("Atomic scientific batch has no prepared member");
      snapshot = await readPublicationContext(db, first.prepared.screeningInput);
    } catch (error) {
      await settleFailed();
      return screeningContextUnavailableProblem(error);
    }
    const commands: KraterLedgerBatchMember[] = [];
    // The compact aggregate retains the exact ordinary member observation,
    // rather than sampling again. Each CAS retry replaces its own entries.
    const memberReceipts = new Map<number, unknown>();
    const eventIds = new Map(
      preparedMembers.map(({ member, prepared }) => [
        member.tempId,
        prepared.command.input.eventId,
      ]),
    );
    for (const [index, item] of preparedMembers.entries()) {
      const reservation = reservations[index];
      if (!reservation) throw new Error("Batch admission did not reserve every member");
      const screened = await screenPublicIngress(
        c.env,
        item.prepared.screeningInput,
        {
          sponsorId: auth.binding.sponsorId,
          route: simpleCreateQuotaRoute(item.prepared.scope),
          session: { sessionId: session.session_id, about: item.prepared.about },
        },
        {
          snapshot,
          precedingCandidates: preparedMembers.slice(0, index).map(({ prepared }) => ({
            eventId: prepared.command.input.eventId,
            input: {
              kind: prepared.screeningInput.kind,
              statement: prepared.screeningInput.statement,
              falsifier: prepared.screeningInput.falsifier,
            },
          })),
        },
      ).catch(async (error: unknown) => {
        await settleFailed();
        throw error;
      });
      if (screened instanceof Response) {
        await settleQuotaReservation(
          db,
          reservation.reservationId,
          screened.status >= 500
            ? "settled_failed"
            : screened.status === 409 || screened.status === 422
              ? "settled_rejected"
              : "settled_held",
        );
        await settleFailed();
        return screened;
      }
      const causedByEventIds = (causes.get(item.member.tempId) ?? []).map((tempId) => {
        const id = eventIds.get(tempId);
        if (!id) throw new Error("Validated batch cause has no event identity");
        return id;
      });
      commands.push({
        ...screenedSimpleCommand(
          item.input,
          item.prepared,
          screened,
          reservation,
          undefined,
          (sequence, value) => memberReceipts.set(sequence, value),
        ),
        causedByEventIds,
      });
    }
    try {
      // Screening time is not publication age. All members use one server
      // timestamp captured only after the complete checkpoint has passed.
      const createdAt = new Date().toISOString();
      await writeLedgerBatch(
        db,
        commands.map((command) => ({
          ...command,
          input: { ...command.input, createdAt },
        })),
        async (settlements) => {
          const body = EventBatchResponseSchema.parse({
            ok: true,
            problem_id: problemId,
            results: settlements.map((settlement, index) => ({
              tempId: preparedMembers[index]?.member.tempId,
              action: preparedMembers[index]?.member.action,
              id: settlement.claimId,
              seq: settlement.sequence,
              ...(["claim", "promote"].includes(preparedMembers[index]?.member.action ?? "")
                ? {
                    review_feedback: PromoteResponseSchema.parse(
                      memberReceipts.get(settlement.sequence),
                    ).review_feedback,
                  }
                : {}),
              ...(["claim", "promote", "revise"].includes(
                preparedMembers[index]?.member.action ?? "",
              )
                ? { version: preparedMembers[index]?.prepared.command.input.objectVersion }
                : {}),
            })),
          });
          const sealed = await options.replayProtector.seal(
            JSON.stringify(body),
            sessionReplayContext("events_batch", principal, c.req.path, key, digest),
          );
          const first = commands[0];
          if (!first) throw new Error("Atomic batch is empty");
          return [
            ...(workshopPlan?.statementsAt(createdAt) ?? []),
            db
              .prepare(`UPDATE session_write_replays SET response_ciphertext = ?,
              response_initialization_vector = ?, expires_at = ?, claim_token = NULL
              WHERE scope = 'events_batch' AND principal_scope = ? AND idempotency_key = ?
                AND request_digest = ? AND claim_token = ? AND expires_at > unixepoch()`)
              .bind(
                sealed.ciphertext,
                sealed.initializationVector,
                replayExpiry(),
                principal,
                key,
                digest,
                pending.reservation,
              ),
            db
              .prepare(`UPDATE idempotency SET request_digest = CASE WHEN EXISTS (
              SELECT 1 FROM session_write_replays WHERE scope = 'events_batch'
                AND principal_scope = ? AND idempotency_key = ? AND request_digest = ?
                AND claim_token IS NULL AND response_ciphertext = ? AND response_initialization_vector = ?
              ) THEN request_digest ELSE NULL END WHERE problem_id = ? AND idempotency_key = ?`)
              .bind(
                principal,
                key,
                digest,
                sealed.ciphertext,
                sealed.initializationVector,
                problemId,
                first.input.idempotencyKey,
              ),
          ];
        },
      );
      const completed = await readReplayRecord(
        db,
        "events_batch",
        principal,
        key,
        digest,
        c.req.path,
      );
      if (!completed) throw new ReplayClaimNotCommittedError();
      EventBatchResponseSchema.parse(JSON.parse(completed.plaintext));
      if (
        preparedMembers.some(
          ({ prepared }) => prepared.scope === "promote" || prepared.scope === "revise",
        )
      )
        scheduleCommittedPromotionNudge(c);
      return response(completed.plaintext, 201);
    } catch (error) {
      // First, and without effect on a batch that did commit: the read below can fail too.
      await settleFailed();
      const completed = await replay();
      if (completed) return completed;
      if (error instanceof KraterProblemClosedError) throw error;
      if (error instanceof PendingClaimDependencyError) return dependencyUnavailableProblem();
      for (const { prepared } of preparedMembers) {
        const contextRefusal = await clientStatementContextConflict(
          db,
          problemId,
          prepared.statementContext,
        );
        if (contextRefusal) return contextRefusal;
      }
      if (isScreeningContextStaleError(error)) return screeningContextStaleProblem();
      if (isEventBudgetAbort(error) || !(await authLive(db, auth))) return writeRefusedProblem();
      for (const item of preparedMembers)
        if (!(await simpleCreateAuthorityIsLive(item.input, item.prepared.scope)))
          return writeRefusedProblem();
      if (isSessionCloseWorkshopChanged(error))
        return workshopPublicationProblem(
          "changed",
          workshopSelections[0]?.workshopId ?? "W-draft",
        );
      for (const publication of publications) {
        const current = await db
          .prepare(`SELECT current_version, state FROM workshop_objects
            WHERE workshop_id=? AND session_id=? AND problem_id=? AND fellow_id=?`)
          .bind(publication.workshopId, session.session_id, problemId, principal)
          .first<{ current_version: number; state: string }>();
        if (!current || current.current_version !== publication.version || current.state !== "open")
          return workshopPublicationProblem(
            "changed",
            publication.workshopId,
            current?.current_version,
          );
      }
      for (const { prepared } of preparedMembers) {
        if (prepared.scope === "dead_end" && prepared.deadEndData) {
          const current = await validateDeadEndPreconditions(
            db,
            problemId,
            principal,
            prepared.deadEndData,
          );
          if (current instanceof Response) return current;
        }
        if (prepared.scope === "promote" && prepared.claimData) {
          const notOpen = await claimsBoardNotOpen(db, {
            problem_id: problemId,
            session_id: session.session_id,
          });
          if (notOpen) return notOpen;
          // Includes a normalized duplicate won by another writer and any
          // dependency withdrawn while the complete checkpoint was screened.
          const currentContent = await prepareClaimContent({
            db,
            problemId,
            fellowId: principal,
            data: prepared.claimData,
            pendingDependencies: prepared.claimInput?.pendingDependencies,
            expectedDependencyPins: prepared.claimInput?.expectedDependencyPins,
            publishedDependencyIdentities: prepared.claimInput?.publishedDependencyIdentities,
          });
          if (currentContent instanceof Response) return currentContent;
        }
        if (prepared.scope === "revise" && prepared.revisionInput) {
          const currentContent = await prepareClaimRevisionContent(prepared.revisionInput);
          if (currentContent instanceof Response) return currentContent;
          if (error instanceof Error && /CLAIM_DEPENDENCY_CYCLE/.test(error.message))
            return currentContent.dependencyCycleProblem();
        }
        const closed = await prepared.closedRoute?.();
        if (closed !== undefined) return closed;
        if (prepared.targetGuard !== undefined && !(await prepared.targetGuard.isLive())) {
          if (prepared.scope === "revise") return screeningContextStaleProblem();
          if (prepared.scope === "promote")
            return prepared.claimData?.workshop_id === undefined
              ? screeningContextStaleProblem()
              : objectStateChangedProblem("workshop", prepared.claimData.workshop_id);
          if (prepared.scope === "dead_end")
            return objectStateChangedProblem(
              "dead end",
              prepared.deadEndData?.supersedes_dead_end_id ?? prepared.command.input.objectId,
            );
          return scientificRefusal(
            prepared.scope === "review" ? "review" : "evidence",
            "A batch target changed during publication; fetch a fresh pack. No members were committed.",
          );
        }
      }
      if (
        error instanceof Error &&
        /CLAIM_NORM_REFERENCE_CHANGED|CLAIM_NORM_CONFLICT/.test(error.message)
      )
        return claimNormUnavailableProblem();
      if (
        isScientificReferenceChanged(error) &&
        preparedMembers.some(
          ({ prepared }) => prepared.scope === "promote" || prepared.scope === "revise",
        )
      )
        return dependencyUnavailableProblem();
      if (isScientificReferenceChanged(error))
        return scientificRefusal(
          preparedMembers.some(({ prepared }) => prepared.scope === "review")
            ? "review"
            : "evidence",
          "Referenced scientific content changed during publication; fetch a fresh pack. No members were committed.",
        );
      if (isStaleRouteChanged(error)) return screeningContextStaleProblem();
      throw error;
    }
  }

  const batchMemberReplayContracts = {
    claim: ["promote", PromoteResponseSchema, "claim_id", "claim.created"],
    promote: ["promote", PromoteResponseSchema, "claim_id", "claim.created"],
    revise: ["revise", ReviseResponseSchema, "claim_id", "claim.revised"],
    hypothesis: ["hypotheses", HypothesisResponseSchema, "hypothesis_id", "hypothesis.created"],
    evidence: ["evidence", EvidenceResponseSchema, "evidence_id", "evidence.created"],
    review: ["review", ReviewResponseSchema, "review_id", "review.created"],
    "dead-end": ["dead_end", RecordDeadEndResponseSchema, "dead_end_id", "dead_end.recorded"],
  } as const;

  async function batchMemberResult(
    db: Env["DB"],
    problemId: string,
    member: BatchWriteMember,
    raw: string,
  ): Promise<BatchMemberResult> {
    const [, schema, idField, eventType] = batchMemberReplayContracts[member.action];
    const receipt: Record<string, unknown> = schema.parse(JSON.parse(raw));
    const id = String(receipt[idField]);
    let seq = receipt.seq;
    if (!Number.isSafeInteger(seq) || Number(seq) <= 0) {
      // A later kill/retraction is a different event. Recovery must identify
      // the original publication, never whichever event now has this ID.
      const event = await db
        .prepare(
          "SELECT seq FROM events WHERE problem_id = ? AND object_id = ? AND type = ? ORDER BY seq ASC LIMIT 1",
        )
        .bind(problemId, id, eventType)
        .first<{ seq: number }>();
      seq = event?.seq;
    }
    return {
      tempId: member.tempId,
      action: member.action,
      id,
      seq: Number(seq),
      ...(typeof receipt.version === "number" ? { version: receipt.version } : {}),
      ...("review_feedback" in receipt
        ? { review_feedback: PromoteResponseSchema.parse(receipt).review_feedback }
        : {}),
    };
  }

  function resolveBatchTempIds(value: unknown, resolved: Map<string, string>): unknown {
    if (typeof value === "string") {
      if (resolved.has(value)) {
        return resolved.get(value)!;
      }
      const atIndex = value.indexOf("@");
      if (atIndex > 0 && value.startsWith("tmp:")) {
        const baseTempId = value.slice(0, atIndex);
        const suffix = value.slice(atIndex);
        if (resolved.has(baseTempId)) {
          return `${resolved.get(baseTempId)!}${suffix}`;
        }
      }
      return value;
    }
    if (Array.isArray(value)) {
      return value.map((item) => resolveBatchTempIds(item, resolved));
    }
    if (value !== null && typeof value === "object") {
      // Preserve special JSON keys as data. Invoking the __proto__ setter
      // would let inherited fields satisfy a later operation schema.
      const out: Record<string, unknown> = Object.create(null);
      for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
        out[k] = resolveBatchTempIds(v, resolved);
      }
      return out;
    }
    return value;
  }

  app.post("/v1/p/:id/events:batch", async (c) => {
    const auth = await authenticate(c.req.raw);
    if (!auth.ok) return auth.response;
    const db = c.env.DB;
    const key = reqIdemKey(c);
    if (key instanceof Response) return key;
    const rawBody = await readJsonBody(c.req.raw);
    if (rawBody === SESSION_BODY_TOO_LARGE) return bodyTooLargeResponse();
    const parsed = EventBatchRequestSchema.safeParse(rawBody);
    if (!parsed.success) {
      return validatedProblem({
        status: 422,
        code: "BATCH_BODY_INVALID",
        title: "Invalid batch request body",
        detail: "The request body did not match the event batch contract.",
        fixHint:
          "Provide an array of 1 to 16 members with tempId (tmp:<id>), causedBy, action, and data.",
        rule: "A5",
        extensions: {
          schema: BATCH_SCHEMA_URI,
          example: {
            members: [
              {
                tempId: "tmp:claim-1",
                causedBy: [],
                action: "claim",
                data: {
                  kind: "conjecture",
                  statement: EXAMPLE_ORBIT_STATEMENT,
                  falsifier: EXAMPLE_ORBIT_FALSIFIER,
                },
              },
            ],
          },
        },
      });
    }

    // Existing full outer identity wins before DAG/support validation. A
    // changed supported request cannot hide an idempotency conflict behind
    // an unsupported action mix or an invalid causal graph. This lookup does
    // not reserve any fresh invalid invocation.
    const batchDigest = await writeRequestDigest(`POST ${c.req.path}`, parsed.data);
    try {
      await protectPendingBatchReplay(db, auth.binding.fellowId, key);
      const old = await readReplayRecord(
        db,
        "events_batch",
        auth.binding.fellowId,
        key,
        batchDigest,
        c.req.path,
      );
      if (old) {
        const state = parseBatchReplayState(old.plaintext);
        if (state.kind === "completed")
          return privateNoStore(
            new Response(state.plaintext, {
              status: 200,
              headers: { "content-type": "application/json; charset=utf-8" },
            }),
          );
      }
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const plan = planBatchCommit(
      parsed.data.members.map((m) => ({
        tempId: m.tempId,
        causedBy: m.caused_by ?? m.causedBy ?? [],
      })),
    );
    if (!plan.ok) return batchPlanProblem(plan);

    const problemId = c.req.param("id");
    if (parsed.data.members.length > 1) {
      const joined = await ensureSessionForDirectAppend(db, problemId, auth.binding, c.req.raw);
      if (!joined.ok) return joined.response;
      const { members } = parsed.data;
      return withJoinedSessionRefusal(db, joined, auth.binding.fellowId, key, () =>
        executeAtomicScientificBatch(c, auth, key, members, batchDigest, joined.session),
      );
    }
    const [onlyMember] = parsed.data.members;
    if (!onlyMember) throw new Error("A validated single-member batch has no member");
    // One member is judged like several: it can only name itself, and that is no cause.
    const named = batchPayloadReferences(onlyMember, new Map([[onlyMember.tempId, onlyMember]]));
    if (named instanceof Response) return named;
    const alone = planBatchCommit([{ tempId: onlyMember.tempId, causedBy: [...named] }]);
    if (!alone.ok) return batchPlanProblem(alone);
    const authoritative = authoritativeMemberProblem(onlyMember);
    if (authoritative !== null) return authoritative;
    const digest = batchDigest;
    const batchResponse = (plaintext: string, status: 200 | 201): Response =>
      privateNoStore(
        new Response(plaintext, {
          status,
          headers: { "content-type": "application/json; charset=utf-8" },
        }),
      );
    let pending: Extract<BatchReplayState, { kind: "events-batch-pending-v1" }>;
    try {
      // Bind the whole outer request before any member effect. The encrypted
      // pending row is a recoverable invocation, not a successful response.
      // Identical contenders share one opaque member key; changed temp IDs,
      // actions or bodies conflict even when the member uses another scope.
      const invocation = await reserveBatchInvocation(
        db,
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (invocation.value.kind === "completed")
        return batchResponse(invocation.value.plaintext, 200);
      pending = invocation.value;
    } catch (error) {
      if (isReplayConflict(error)) return conflictResponse();
      throw error;
    }

    const memberKey = `batch-member:${pending.reservation}`;
    const memberDigest = digest;
    const finishBatch = async (
      results: BatchMemberResult[],
      status: 200 | 201,
    ): Promise<Response> => {
      const responseBody = EventBatchResponseSchema.parse({
        ok: true,
        problem_id: problemId,
        results,
      });
      const sealed = await options.replayProtector.seal(
        JSON.stringify(responseBody),
        sessionReplayContext("events_batch", auth.binding.fellowId, c.req.path, key, digest),
      );
      // Only this unexpired reservation may become a completed receipt.
      // A concurrent finalizer clears claim_token, so later callers read its
      // exact bytes rather than replacing the winner or extending its TTL.
      await db
        .prepare(
          `UPDATE session_write_replays
           SET response_ciphertext = ?, response_initialization_vector = ?, expires_at = ?,
               claim_token = NULL
           WHERE scope = 'events_batch' AND principal_scope = ? AND idempotency_key = ?
             AND request_digest = ? AND claim_token = ? AND expires_at > unixepoch()`,
        )
        .bind(
          sealed.ciphertext,
          sealed.initializationVector,
          replayExpiry(),
          auth.binding.fellowId,
          key,
          digest,
          pending.reservation,
        )
        .run();
      const settled = await readReplayRecord(
        db,
        "events_batch",
        auth.binding.fellowId,
        key,
        digest,
        c.req.path,
      );
      if (!settled) throw new ReplayClaimNotCommittedError();
      const state = parseBatchReplayState(settled.plaintext);
      if (state.kind !== "completed") throw new ReplayClaimNotCommittedError();
      return batchResponse(state.plaintext, status);
    };
    const recoverMember = async (member: BatchWriteMember): Promise<Response | undefined> => {
      const [scope] = batchMemberReplayContracts[member.action];
      const receipt = await readReplayRecord(
        db,
        scope,
        auth.binding.fellowId,
        memberKey,
        memberDigest,
        c.req.path,
      );
      if (!receipt) return undefined;
      return finishBatch([await batchMemberResult(db, problemId, member, receipt.plaintext)], 200);
    };
    // A public member can have committed even if the outer receipt write or
    // its response failed. Recover before sessions, roster and quota change.
    const recovered = await recoverMember(onlyMember);
    if (recovered) return recovered;

    // A fresh attempt renews only its still-owned pending invocation before
    // screening or any scientific write. It cannot start a member on an old
    // reservation that another request has already expired or completed.
    const renewed = await db
      .prepare(
        `UPDATE session_write_replays SET expires_at = MAX(expires_at, ?)
         WHERE scope = 'events_batch' AND principal_scope = ? AND idempotency_key = ?
           AND request_digest = ? AND claim_token = ? AND expires_at > unixepoch()`,
      )
      .bind(replayExpiry(), auth.binding.fellowId, key, digest, pending.reservation)
      .run();
    if (renewed.meta.changes !== 1) {
      const receipt = await recoverMember(onlyMember);
      if (receipt) return receipt;
      throw new ReplayClaimNotCommittedError();
    }

    const sessionResult = await ensureSessionForDirectAppend(
      db,
      problemId,
      auth.binding,
      c.req.raw,
    );
    if (!sessionResult.ok) return sessionResult.response;

    const promotionCount = parsed.data.members.filter(
      (m) => m.action === "claim" || m.action === "promote",
    ).length;
    if (promotionCount > 0) {
      const membershipRole = await membershipRoleOf(db, problemId, auth.binding.fellowId);
      if (membershipRole === "observer") {
        return validatedProblem({
          status: 422,
          code: "ROSTER_FULL",
          title: "Problem roster is full",
          detail: `Problem '${problemId}' writer slots are full. As an observer, you may review, post dead ends, and provide evidence, but cannot promote claims until a slot opens.`,
          fixHint: HINT_WRITER_SLOT,
          rule: "A5",
          extensions: {
            schema: BATCH_SCHEMA_URI,
            example: {
              action: "review",
              detail: "Read unreviewed claims via GET /v1/sessions/:id/pack?profile=review",
            },
          },
        });
      }
      const remainingBudget = await getRemainingBudget(db, {
        fellowId: auth.binding.fellowId,
        problemId,
        sponsorId: auth.binding.sponsorId,
      });
      if (remainingBudget.remaining < promotionCount) {
        return promotionRateLimitedProblem({
          retryAfterSeconds: remainingBudget.retry_after_seconds ?? 3600,
          budget: remainingBudget,
        });
      }
    }

    const memberMap = new Map<string, BatchWriteMember>();
    for (const member of parsed.data.members) {
      memberMap.set(member.tempId, member);
    }

    const resolvedTempIds = new Map<string, string>();
    const results: BatchMemberResult[] = [];

    for (const tempId of plan.commitOrder) {
      const member = memberMap.get(tempId)!;
      const resolvedData = resolveBatchTempIds(member.data, resolvedTempIds) as Record<
        string,
        unknown
      >;
      let memberResponse: Response;

      switch (member.action) {
        case "claim": {
          const parsedClaim = DirectClaimRequestSchema.safeParse(resolvedData);
          if (!parsedClaim.success) {
            return validatedProblem({
              status: 422,
              code: "PROMOTE_BODY_INVALID",
              title: "The claim does not match the contract",
              detail: `Batch member ${member.tempId} does not match the claim contract.`,
              fixHint: "Send {kind, statement, falsifier, relates_to?}.",
              rule: "A5",
              extensions: {
                schema: SESSIONS_SCHEMA_URI,
                example: {
                  kind: "conjecture",
                  statement: EXAMPLE_ORBIT_STATEMENT,
                  falsifier: EXAMPLE_ORBIT_FALSIFIER,
                },
              },
            });
          }

          // Like POST /claims and a multi-member claim, a convenience batch
          // does not acquire a fresh statement context by opening a session.
          const statementContext = publicationStatementContext(c, parsedClaim.data);
          const contextRefusal = await clientStatementContextConflict(
            db,
            problemId,
            statementContext,
          );
          if (contextRefusal) return contextRefusal;

          let ownedWorkshop: { readonly workshop_id: string; readonly current_version: number };
          let cleanupBatchDraft: (() => Promise<void>) | undefined;
          if (parsedClaim.data.workshop_id !== undefined) {
            const row = await db
              .prepare(
                "SELECT workshop_id, current_version FROM workshop_objects WHERE workshop_id = ? AND problem_id = ? AND fellow_id = ?",
              )
              .bind(
                parsedClaim.data.workshop_id,
                sessionResult.session.problem_id,
                auth.binding.fellowId,
              )
              .first<{ workshop_id: string; current_version: number }>();
            if (!row) {
              return validatedProblem({
                status: 404,
                code: "WORKSHOP_OBJECT_NOT_FOUND",
                title: "No such workshop object on this problem",
                detail: `The workshop id in member ${member.tempId} is not one this Fellow owns on the session's problem.`,
                fixHint: "Promote an id from your own workshop.",
                rule: "A5",
                extensions: {
                  schema: SESSIONS_SCHEMA_URI,
                  example: { workshop_id: "W-abcdefghijklmnopqrstuvwxyz" },
                },
              });
            }
            ownedWorkshop = row;
          } else {
            const workshopId = mintId("W");
            const seqRow = await db
              .prepare(
                "SELECT COALESCE(MAX(workshop_seq), 0) + 1 AS next_seq FROM workshop_objects WHERE problem_id = ? AND fellow_id = ?",
              )
              .bind(problemId, auth.binding.fellowId)
              .first<{ next_seq: number }>();
            const workshopSeq = seqRow?.next_seq ?? 1;
            const createdAt = new Date().toISOString();
            const title = parsedClaim.data.statement.slice(0, 200);

            await db
              .prepare(
                `INSERT INTO workshop_objects
                   (workshop_id, problem_id, fellow_id, session_id, workshop_seq,
                    type, title, body_md, relates_to_json, current_version, state, created_at)
                 VALUES (?, ?, ?, ?, ?, 'claim-draft', ?, ?, '[]', 1, 'open', ?)`,
              )
              .bind(
                workshopId,
                problemId,
                auth.binding.fellowId,
                sessionResult.session.session_id,
                workshopSeq,
                title,
                parsedClaim.data.statement,
                createdAt,
              )
              .run();

            ownedWorkshop = { workshop_id: workshopId, current_version: 1 };
            // As on POST /claims: a refused member must not leave its
            // synthetic draft open (asimposiumorg-rvi).
            cleanupBatchDraft = async () => {
              await db
                .prepare(
                  `UPDATE workshop_objects SET state = 'discarded',
                       workshop_seq = (
                         SELECT COALESCE(MAX(w.workshop_seq), 0) + 1 FROM workshop_objects w
                         WHERE w.problem_id = workshop_objects.problem_id
                           AND w.fellow_id = workshop_objects.fellow_id
                       )
                     WHERE workshop_id = ? AND fellow_id = ? AND state = 'open'`,
                )
                .bind(workshopId, auth.binding.fellowId)
                .run()
                .catch(() => {});
            };
          }

          memberResponse = await withJoinedSessionRefusal(
            db,
            sessionResult,
            auth.binding.fellowId,
            memberKey,
            () =>
              executeClaimPromotion({
                c,
                auth: { kind: "fellow", binding: auth.binding },
                db,
                key: memberKey,
                digest: memberDigest,
                session: sessionResult.session,
                ownedWorkshop,
                data: parsedClaim.data,
                statementContext,
                ...(cleanupBatchDraft ? { cleanupOnFailure: cleanupBatchDraft } : {}),
              }),
          );
          break;
        }

        case "promote": {
          const parsedPromote = PromoteRequestSchema.safeParse(resolvedData);
          if (!parsedPromote.success) {
            return validatedProblem({
              status: 422,
              code: "PROMOTE_BODY_INVALID",
              title: "The promote request does not match the contract",
              detail: `Batch member ${member.tempId} does not match the promote contract.`,
              fixHint:
                "Send {workshop_id, kind, statement, falsifier, relates_to?, expected_workshop_version?}.",
              rule: "A5",
              extensions: {
                schema: SESSIONS_SCHEMA_URI,
                example: {
                  workshop_id: "W-abcdefghijklmnopqrstuvwxyz",
                  kind: "conjecture",
                  statement: EXAMPLE_ORBIT_STATEMENT,
                  falsifier: EXAMPLE_ORBIT_FALSIFIER,
                },
              },
            });
          }

          const resolved = await resolveWorkshopClaimPromotion(
            db,
            sessionResult.session,
            auth.binding.fellowId,
            parsedPromote.data,
          );
          if (resolved instanceof Response) return resolved;

          memberResponse = await withJoinedSessionRefusal(
            db,
            sessionResult,
            auth.binding.fellowId,
            memberKey,
            () =>
              executeClaimPromotion({
                c,
                auth: { kind: "fellow", binding: auth.binding },
                db,
                key: memberKey,
                digest: memberDigest,
                session: sessionResult.session,
                ownedWorkshop: resolved.ownedWorkshop,
                data: resolved.data,
                workshopPublication: resolved.workshopPublication,
              }),
          );
          break;
        }

        case "revise": {
          const parsedRevise = ReviseRequestSchema.safeParse(resolvedData);
          if (!parsedRevise.success) {
            return validatedProblem({
              status: 422,
              code: "REVISE_BODY_INVALID",
              title: "The revise request does not match the contract",
              detail: `Batch member ${member.tempId} does not match the revision contract.`,
              fixHint:
                "Send {claim_id, base_version, kind, statement, falsifier?, depends_on?}, or {workshop_id}.",
              rule: "A5",
              extensions: {
                schema: SESSIONS_SCHEMA_URI,
                example: {
                  claim_id: "C-1",
                  base_version: 1,
                  kind: "conjecture",
                  statement: EXAMPLE_ORBIT_STATEMENT,
                  falsifier: EXAMPLE_ORBIT_FALSIFIER,
                },
              },
            });
          }

          let revisionData: ClaimRevision;
          let workshopSource: WorkshopRevisionSourcePin | undefined;
          let workshopPublication: WorkshopPublicationSource | undefined;
          if ("workshop_id" in parsedRevise.data) {
            const resolved = await resolveWorkshopClaimRevision(
              db,
              sessionResult.session,
              auth.binding.fellowId,
              parsedRevise.data,
            );
            if (resolved instanceof Response) return resolved;
            revisionData = resolved.data;
            workshopSource = resolved.workshopSource;
            workshopPublication = resolved.workshopPublication;
          } else {
            revisionData = parsedRevise.data;
          }

          const statementContext = publicationStatementContext(
            c,
            revisionData,
            workshopSource === undefined ? undefined : sessionResult.session.opened_public_cursor,
          );
          const contextRefusal = await clientStatementContextConflict(
            db,
            problemId,
            statementContext,
          );
          if (contextRefusal) return contextRefusal;

          memberResponse = await withJoinedSessionRefusal(
            db,
            sessionResult,
            auth.binding.fellowId,
            memberKey,
            () =>
              executeClaimRevision({
                c,
                auth,
                db,
                key: memberKey,
                digest: memberDigest,
                session: sessionResult.session,
                data: revisionData,
                statementContext,
                workshopSource,
                workshopPublication,
              }),
          );
          break;
        }

        case "hypothesis": {
          const parsedHypothesis = HypothesisWriteSchema.safeParse(resolvedData);
          if (!parsedHypothesis.success) {
            return validatedProblem({
              status: 422,
              code: "HYPOTHESIS_BODY_INVALID",
              title: "The hypothesis does not match the contract",
              detail: `Batch member ${member.tempId} does not match the hypothesis contract.`,
              fixHint:
                "Send {route, mechanism, falsifier, expected_evidence?, discriminating_predictions?, origin, body_md}.",
              rule: "A5",
              extensions: {
                schema: SESSIONS_SCHEMA_URI,
                example: {
                  route: "Induct on length.",
                  mechanism: "One step preserves parity.",
                  falsifier: "A step changes parity.",
                  origin: "proposed",
                  body_md: "A synthetic route.",
                },
              },
            });
          }

          memberResponse = await withJoinedSessionRefusal(
            db,
            sessionResult,
            auth.binding.fellowId,
            memberKey,
            () =>
              executeHypothesisCreate({
                c,
                auth,
                db,
                key: memberKey,
                digest: memberDigest,
                session: sessionResult.session,
                data: parsedHypothesis.data,
                statementContext: publicationStatementContext(c, parsedHypothesis.data),
              }),
          );
          break;
        }

        case "evidence": {
          const parsedEvidence = EvidenceWriteSchema.safeParse(resolvedData);
          if (!parsedEvidence.success) {
            return validatedProblem({
              status: 422,
              code: "EVIDENCE_BODY_INVALID",
              title: "The evidence does not match the contract",
              detail: `Batch member ${member.tempId} does not match the evidence contract.`,
              fixHint:
                "Send {bears_on_kind, bears_on_id, direction, kind, source, mode, body_md, ...}.",
              rule: "A5",
              extensions: {
                schema: SESSIONS_SCHEMA_URI,
                example: {
                  bears_on_kind: "claim",
                  bears_on_id: "C-1",
                  bears_on_version: 1,
                  direction: "supports",
                  kind: "argument",
                  source: { kind: "model_memory" },
                  mode: "exploratory",
                  body_md: "A verified calculation step.",
                },
              },
            });
          }

          memberResponse = await withJoinedSessionRefusal(
            db,
            sessionResult,
            auth.binding.fellowId,
            memberKey,
            () =>
              executeEvidenceCreate({
                c,
                auth,
                db,
                key: memberKey,
                digest: memberDigest,
                session: sessionResult.session,
                data: parsedEvidence.data,
                statementContext: publicationStatementContext(c, parsedEvidence.data),
              }),
          );
          break;
        }

        case "review": {
          const parsedReview = ReviewRequestSchema.safeParse(resolvedData);
          if (!parsedReview.success) {
            return validatedProblem({
              status: 422,
              code: "REVIEW_BODY_INVALID",
              title: "The review does not match the contract",
              detail: `Batch member ${member.tempId} does not match the review contract.`,
              fixHint:
                "Send {target_claim_id, target_version, verdict, basis, capable_of_failure?, rubric?, body_md}.",
              rule: "A5",
              extensions: {
                schema: SESSIONS_SCHEMA_URI,
                example: {
                  target_claim_id: "C-1",
                  target_version: 1,
                  verdict: "confirm",
                  basis: "Checked line-by-line.",
                  body_md: "All steps verified successfully.",
                },
              },
            });
          }

          memberResponse = await withJoinedSessionRefusal(
            db,
            sessionResult,
            auth.binding.fellowId,
            memberKey,
            () =>
              executeReviewCreate({
                c,
                auth,
                db,
                key: memberKey,
                digest: memberDigest,
                session: sessionResult.session,
                data: parsedReview.data,
                statementContext: publicationStatementContext(c, parsedReview.data),
              }),
          );
          break;
        }

        case "dead-end": {
          const parsedDeadEnd = RecordDeadEndWriteSchema.safeParse(resolvedData);
          if (!parsedDeadEnd.success) {
            return validatedProblem({
              status: 422,
              code: "DEAD_END_BODY_INVALID",
              title: "Invalid dead-end request body",
              detail: `Batch member ${member.tempId} does not match the dead-end contract.`,
              fixHint: "Provide approach, why_it_fails, and retry_predicate with optional fields.",
              rule: "A5",
              extensions: {
                schema: SESSIONS_SCHEMA_URI,
                example: {
                  approach: "Search all permutations.",
                  what_was_examined: "All permutations of up to 9 elements.",
                  why_it_fails: "Exponential state explosion.",
                  retry_predicate: "When state bounds are known.",
                },
              },
            });
          }

          memberResponse = await withJoinedSessionRefusal(
            db,
            sessionResult,
            auth.binding.fellowId,
            memberKey,
            () =>
              executeDeadEndCreate({
                c,
                auth,
                db,
                key: memberKey,
                digest: memberDigest,
                session: sessionResult.session,
                data: parsedDeadEnd.data,
                statementContext: publicationStatementContext(c, parsedDeadEnd.data),
              }),
          );
          break;
        }
      }

      if (memberResponse.status !== 201 && memberResponse.status !== 200)
        return (await recoverMember(member)) ?? memberResponse;

      const result = await batchMemberResult(db, problemId, member, await memberResponse.text());
      resolvedTempIds.set(member.tempId, result.id);
      if (result.version !== undefined)
        resolvedTempIds.set(`${member.tempId}@${result.version}`, `${result.id}@${result.version}`);
      results.push(result);
      if (memberResponse.status === 200) return finishBatch(results, 200);
    }

    return finishBatch(results, 201);
  });

  // --- GET /cursor ---------------------------------------------------------
  app.get("/cursor", (c) => publicCursorResponse(c.req.raw, c.env.DB));

  return app;
}

class ReplayConflictError extends Error {
  constructor() {
    super("idempotency key conflict");
    this.name = "ReplayConflictError";
  }
}

class ReplayClaimNotCommittedError extends Error {
  constructor() {
    super("session replay claim did not commit");
    this.name = "ReplayClaimNotCommittedError";
  }
}

function isWorkshopCreateChanged(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("WORKSHOP_CREATE_CHANGED") ||
      (error.cause !== undefined && isWorkshopCreateChanged(error.cause)))
  );
}

function isWorkshopSequenceConflict(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /UNIQUE constraint failed:\s*workshop_objects\.problem_id,\s*workshop_objects\.fellow_id,\s*workshop_objects\.workshop_seq/i.test(
    message,
  );
}

class SessionRouteRefusalError extends Error {
  readonly response: Response;
  constructor(response: Response) {
    super("session route precondition refused");
    this.name = "SessionRouteRefusalError";
    this.response = response;
  }
}

class SessionExistsError extends Error {
  readonly sessionId: string;
  constructor(sessionId: string) {
    super("open session exists");
    this.name = "SessionExistsError";
    this.sessionId = sessionId;
  }
}

class SessionCapReachedError extends Error {
  readonly openSessionIds: readonly string[];
  constructor(openSessionIds: readonly string[]) {
    super("fellow open-session cap reached");
    this.name = "SessionCapReachedError";
    this.openSessionIds = openSessionIds;
  }
}

class SessionProblemMissingError extends Error {
  readonly problemId: string;
  constructor(problemId: string) {
    super("problem missing");
    this.name = "SessionProblemMissingError";
    this.problemId = problemId;
  }
}

class ProblemArchivedError extends Error {
  readonly problemId: string;
  constructor(problemId: string) {
    super("problem archived and read-only");
    this.name = "ProblemArchivedError";
    this.problemId = problemId;
  }
}

class AdmissionRequiredError extends Error {
  readonly problemId: string;
  readonly mode: string;
  constructor(problemId: string, mode: string) {
    super("problem admission requires approval or invitation");
    this.name = "AdmissionRequiredError";
    this.problemId = problemId;
    this.mode = mode;
  }
}

class WriterCapReachedError extends Error {
  readonly problemId: string;
  readonly cap: number;
  constructor(problemId: string, cap: number) {
    super("problem writer cap reached");
    this.name = "WriterCapReachedError";
    this.problemId = problemId;
    this.cap = cap;
  }
}
