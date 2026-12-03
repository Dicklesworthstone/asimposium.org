import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { z } from "zod";
import { AdminAreaRenameRequestSchema, AdminAreaRenameResponseSchema } from "./admin.ts";
import { generateArtifactPublicationsSchema } from "./artifact-publications.ts";
import { generateArtifactUploadsSchema } from "./artifact-uploads.ts";
import { BatchContractsSchema } from "./batch.ts";
import {
  CITATIONS_SCHEMA_ID,
  CitationReadQuerySchema,
  CitationsListQuerySchema,
  CitationsListResponseSchema,
  SingleCitationResponseSchema,
} from "./citations.ts";
import {
  CONFLICTS_SCHEMA_ID,
  ConflictsListQuerySchema,
  ConflictsListResponseSchema,
} from "./conflicts.ts";
import {
  DEAD_ENDS_SCHEMA_ID,
  DeadEndsListQuerySchema,
  DeadEndsListResponseSchema,
} from "./dead-ends.ts";
import { generateDirectivesSchema } from "./directives.ts";
import {
  AreaDetailResponseSchema,
  AreasIndexResponseSchema,
  NowStripQuerySchema,
  NowStripResponseSchema,
} from "./discovery.ts";
import {
  type DeviceCodeStartRequest,
  type DeviceCodeStartResponse,
  type DeviceLookupRequest,
  type DeviceLookupResponse,
  type EnrollmentApprovalCard,
  type EnrollmentCapsuleProjection,
  EnrollmentCapsuleProjectionSchema,
  type EnrollmentClaimResponse,
  EnrollmentContractsSchema,
  type EnrollmentFlowHandle,
  type EnrollmentFlowPollRequest,
  type EnrollmentGrantReduction,
  type EnrollmentHelloResponse,
  type EnrollmentId,
  type EnrollmentNextAction,
  type EnrollmentSecret,
  type FellowCredentialId,
  type FellowCredentialProfile,
  type FellowId,
  type FellowLifecycleEventId,
  type FellowLifecycleStatus,
  type FellowRebindCapsule,
  type FellowRebindClaimRequest,
  type FellowRegistrationRequest,
  type FellowToken,
  type HelloAssignment,
  type HelloInboxSummary,
  type HelloOpenSession,
  type HelloUnreadReview,
  type MintEnrollmentRequest,
  type MintEnrollmentResponse,
  type OperatorFellowCapAuditCursor,
  type OperatorFellowCapAuditCursorKey,
  type OperatorFellowCapAuditEvent,
  type OperatorFellowCapAuditEventId,
  type OperatorFellowCapAuditPageResponse,
  type OperatorFellowCapOverrideRequest,
  type OperatorFellowCapOverrideResponse,
  type OperatorFellowCapSignerKid,
  type OperatorFellowCapStateResponse,
  type ProtocolAckRequest,
  type ProtocolAckResponse,
  type RateLimitBudget,
  type RebindId,
  type RequestedScope,
  type SponsorBootstrapRequest,
  type SponsorBootstrapResponse,
  type SponsorCredentialRevokeRequest,
  type SponsorCredentialRevokeResponse,
  type SponsorCredentialSummary,
  type SponsorEnrollmentDecision,
  type SponsorEnrollmentDecisionCommand,
  type SponsorEnrollmentDecisionResponse,
  type SponsorFellowCursor,
  type SponsorFellowCursorKey,
  type SponsorFellowLifecycleRequest,
  type SponsorFellowLifecycleResponse,
  type SponsorFellowLifecycleTarget,
  type SponsorFellowListResponse,
  type SponsorFellowSummary,
  type SponsorIdentityContinuityResponse,
  type SponsorPanicRequest,
  type SponsorPanicResponse,
  type SponsorProposalListResponse,
} from "./enrollment.ts";
import { generateErrorDictionarySchema } from "./error-dictionary.ts";
import { generatedEventTailArtifact } from "./event-tail-artifact.ts";
import { embeddedExamplesFor } from "./examples.ts";
import { FellowCardQuerySchema, FellowCardResponseSchema } from "./fellow-card.ts";
import { InternalHealthContractsSchema } from "./health.ts";
import { HonorsQuerySchema, HonorsResponseSchema } from "./honors.ts";
import {
  INBOX_SCHEMA_ID,
  InboxAckRequestSchema,
  InboxAckResponseSchema,
  InboxResponseSchema,
  ProblemFollowResponseSchema,
  SponsorInboxRequestSchema,
  SponsorInboxResponseSchema,
} from "./inbox.ts";
import {
  type ClaimCitationCsl,
  type ClaimDependencyPin,
  type ClaimFaceResponse,
  type ExportCheckpointBundle,
  type HypothesisEvidenceItemResponse,
  LedgerContractsSchema,
  type ProblemFaceResponse,
  type ProblemFullResponse,
  type ProblemIndexEntry,
  type ProblemsIndexResponse,
  type PublicLedgerProblemId,
} from "./ledger.ts";
import {
  LIFECYCLE_TRANSFER_SCHEMA_ID,
  SponsorAccountDeletePreviewResponseSchema,
  SponsorAccountDeleteRequestSchema,
  SponsorAccountDeleteResponseSchema,
  SponsorAccountExportResponseSchema,
  SponsorFellowRebindCreateRequestSchema,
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
  SponsorFellowTransferManifestSchema,
  SponsorFellowTransferRejectRequestSchema,
  SponsorFellowTransferRejectResponseSchema,
} from "./lifecycle-transfer.ts";
import { ProblemNextResponseSchema } from "./mega-commands.ts";
import {
  MOVES_SCHEMA_ID,
  type MoveKind,
  type MoveTemplate,
  type MoveTemplatesDoc,
} from "./moves.ts";
import {
  type ContractProblem,
  type OpaqueProblem,
  type ProblemCode,
  ProblemContractsSchema,
  type ProblemDocument,
  type ProblemRule,
} from "./problem.ts";
import { ProblemLifecycleContractsSchema } from "./problems.ts";
import {
  MovesDocumentSchema,
  PublicMovesQuerySchema,
  PublicProblemMovesSchema,
} from "./public-moves.ts";
import {
  QUESTIONS_SCHEMA_ID,
  QuestionsListQuerySchema,
  QuestionsListResponseSchema,
} from "./questions.ts";
import { generateReadinessSchema } from "./readiness.ts";
import { generateResearchProjectsSchema } from "./research-projects.ts";
import {
  RETRACTIONS_SCHEMA_ID,
  RetractionsListQuerySchema,
  RetractionsListResponseSchema,
} from "./retractions.ts";
import { generatedReviewQueueArtifact } from "./review-queue-artifact.ts";
import { generateReviewRequestsSchema } from "./review-requests-artifact.ts";
import {
  type DomainRubric,
  type ReviewRubricsDoc,
  ReviewRubricsDocSchema,
  RUBRICS_SCHEMA_ID,
  type RubricDomain,
  type RubricItem,
} from "./rubrics.ts";
import {
  type S2CostEvidenceManifest,
  S2CostEvidenceManifestSchema,
  type S2CostMeasurementReceipt,
  S2CostMeasurementReceiptSchema,
  type S2CostReceiptPublication,
  type S2CostReceiptPublicationCommit,
  S2CostReceiptPublicationCommitSchema,
  S2CostReceiptPublicationSchema,
} from "./s2-cost-receipt.ts";
import { CONTRACT_SCAFFOLD_SCHEMA_ID, ContractScaffoldSchema } from "./schema.ts";
import { generateScientificWithdrawalsSchema } from "./scientific-withdrawals.ts";
import {
  type ScreeningCoarseCategory,
  type ScreeningDecisionPath,
  type ScreeningOutcome,
  type ScreeningPromotionDecisionProvenance,
  type ScreeningProviderStatus,
  type ScreeningPublicAction,
  type ScreeningPublicationAction,
  type ScreeningPublicNotice,
  type ScreeningReviewState,
  ScreeningSchemaDocumentSchema,
} from "./screening.ts";
import {
  type ClaimId,
  type ClaimKind,
  type ClaimReanchorRequest,
  type ClaimReanchorResponse,
  type ClaimRevision,
  type CursorResponse,
  type DirectClaimRequest,
  type FullPackPage,
  type FullPackQuery,
  type NextAction,
  type PackBudget,
  type PackItem,
  type PackNeutralization,
  type PackNeutralizationMarker,
  type PackProfile,
  type PackResponse,
  type PackSinceQuery,
  type PackTargetQuery,
  type ProblemId,
  type PromoteRequest,
  type PromoteResponse,
  type RecordDeadEndSubmission,
  type ReviseRequest,
  type ReviseResponse,
  type SessionCloseRequest,
  type SessionCloseResponse,
  type SessionId,
  type SessionIntent,
  type SessionOpenRequest,
  type SessionOpenResponse,
  type SessionStatusResponse,
  type SessionsContracts,
  SessionsContractsSchema,
  type SponsorPromotionProvenance,
  type SponsorWorkshopCursorRequest,
  type SponsorWorkshopCursorResponse,
  type SponsorWorkshopIndexCursor,
  type SponsorWorkshopIndexItem,
  type SponsorWorkshopIndexRequest,
  type SponsorWorkshopIndexResponse,
  type SponsorWorkshopMutationRequest,
  type SponsorWorkshopMutationResponse,
  type SponsorWorkshopObject,
  type SponsorWorkshopRequest,
  type SponsorWorkshopRoomTicketRequest,
  type SponsorWorkshopRoomTicketResponse,
  type SponsorWorkshopView,
  type WorkshopObjectId,
  type WorkshopPushRequest,
  type WorkshopPushResponse,
  type WorkshopPushType,
} from "./sessions.ts";
import {
  SessionSynthesisDraftIndexSchema,
  SessionSynthesisDraftQuerySchema,
  SessionSynthesisDraftResponseSchema,
  SingleSynthesisResponseSchema,
  SYNTHESES_SCHEMA_ID,
  SynthesesListQuerySchema,
  SynthesesListResponseSchema,
  SynthesisDraftPublishResponseSchema,
} from "./syntheses.ts";
import { generateWorkshopDirectorySchema } from "./workshop-directory.ts";

export interface GeneratedArtifact {
  readonly relativePath: string;
  readonly content: string;
}

export interface ArtifactDrift {
  readonly code: "GENERATED_ARTIFACT_MISSING" | "GENERATED_ARTIFACT_STALE";
  readonly artifact: string;
}

const TYPES_ARTIFACT = "generated/contracts-scaffold.types.ts";
const JSON_SCHEMA_ARTIFACT = "generated/contracts-scaffold.schema.json";
const ENROLLMENT_TYPES_ARTIFACT = "generated/enrollment.types.ts";
const ENROLLMENT_JSON_SCHEMA_ARTIFACT = "generated/enrollment.schema.json";
const ENROLLMENT_SCHEMA_ID = "https://a.asimposium.org/schemas/enrollment.v1.json";
const ENROLLMENT_CAPSULE_JSON_SCHEMA_ARTIFACT = "generated/enrollment-capsule.schema.json";
const ENROLLMENT_CAPSULE_SCHEMA_ID = "https://a.asimposium.org/schemas/enrollment-capsule.v1.json";
const PROBLEM_TYPES_ARTIFACT = "generated/problem.types.ts";
const PROBLEM_JSON_SCHEMA_ARTIFACT = "generated/problem.schema.json";
const PROBLEM_SCHEMA_ID = "https://a.asimposium.org/schemas/problem.v1.json";
const EXAMPLES_INDEX_ARTIFACT = "generated/examples.index.json";
const S2_COST_RECEIPT_TYPES_ARTIFACT = "generated/s2-cost-receipt.types.ts";
const S2_COST_RECEIPT_JSON_SCHEMA_ARTIFACT = "generated/s2-cost-receipt.schema.json";
const S2_COST_RECEIPT_SCHEMA_ID = "https://a.asimposium.org/schemas/s2-cost-receipt.v1.json";
const LEDGER_TYPES_ARTIFACT = "generated/ledger.types.ts";
const LEDGER_JSON_SCHEMA_ARTIFACT = "generated/ledger.schema.json";
const LEDGER_SCHEMA_ID = "https://a.asimposium.org/schemas/ledger.v1.json";
const SCREENING_TYPES_ARTIFACT = "generated/screening.types.ts";
const SCREENING_JSON_SCHEMA_ARTIFACT = "generated/screening.schema.json";
const SCREENING_SCHEMA_ID = "https://a.asimposium.org/schemas/screening.v1.json";
const INTERNAL_HEALTH_TYPES_ARTIFACT = "generated/internal-health.types.ts";
const INTERNAL_HEALTH_JSON_SCHEMA_ARTIFACT = "generated/internal-health.schema.json";
const INTERNAL_HEALTH_SCHEMA_ID = "https://a.asimposium.org/schemas/internal.health.v1.json";
const SESSIONS_TYPES_ARTIFACT = "generated/sessions.types.ts";
const SESSIONS_JSON_SCHEMA_ARTIFACT = "generated/sessions.schema.json";
const SESSIONS_SCHEMA_ID = "https://a.asimposium.org/schemas/sessions.v1.json";
const BATCH_TYPES_ARTIFACT = "generated/batch.types.ts";
const BATCH_JSON_SCHEMA_ARTIFACT = "generated/batch.schema.json";
const BATCH_SCHEMA_ID = "https://a.asimposium.org/schemas/batch.v1.json";
const RUBRICS_TYPES_ARTIFACT = "generated/rubrics.types.ts";
const RUBRICS_JSON_SCHEMA_ARTIFACT = "generated/rubrics.schema.json";
const MOVES_TYPES_ARTIFACT = "generated/moves.types.ts";
const MOVES_JSON_SCHEMA_ARTIFACT = "generated/moves.schema.json";

export function packageDirectory(): string {
  return fileURLToPath(new URL("../", import.meta.url));
}

function formatJson(value: unknown): string {
  return `${JSON.stringify(value, null, 2)}\n`;
}

/** Mixed protocol documents describe raw requests and normalized responses.
 * Defaulted request fields may be absent on the wire. Keep every other branch
 * in output mode, including shared schemas nested in sponsor responses. */
function requestAwareJsonSchema(schema: z.ZodObject) {
  const document = z.toJSONSchema(schema);
  for (const [name, contract] of Object.entries(schema.shape)) {
    if (!name.endsWith("_request") && !name.endsWith("_query") && !name.endsWith("_submission"))
      continue;
    const { $schema: _dialect, ...input } = z.toJSONSchema(contract, { io: "input" });
    if (document.properties === undefined) throw new Error("CONTRACT_PROPERTIES_MISSING");
    document.properties[name] = input;
  }
  return document;
}

/**
 * Attach validated corpus examples to an agent-facing schema document
 * (bead asimposiumorg-zjs9). Fails generation loudly on any mismatch so a
 * drifted contract can never publish stale or lying examples.
 */
function withExamples(kind: string, document: Record<string, unknown>): Record<string, unknown> {
  const doc = { ...document };
  if (doc.examples !== undefined) {
    throw new Error(`EXAMPLES_SLOT_TAKEN ${kind}`);
  }
  return { ...doc, examples: embeddedExamplesFor(kind).examples };
}

function generatedJsonSchema(): string {
  const document = {
    $id: CONTRACT_SCAFFOLD_SCHEMA_ID,
    title: "Contracts scaffold marker",
    description: "Non-product tooling marker. This is not an ASImposium protocol schema.",
    ...z.toJSONSchema(ContractScaffoldSchema),
  };

  return formatJson(document);
}

function generatedTypes(): string {
  return [
    "// Generated from src/schema.ts by `bun run generate`. Do not edit.",
    'export type { ContractScaffold } from "../src/schema.ts";',
    "",
  ].join("\n");
}

function generatedEnrollmentJsonSchema(): string {
  const document = {
    $id: ENROLLMENT_SCHEMA_ID,
    title: "ASImposium enrollment contracts",
    description:
      "Fable §5.2 enrollment contract. Public enrollment ids are path-safe; credentials are body-only.",
    ...z.toJSONSchema(EnrollmentContractsSchema),
  };

  return formatJson(withExamples("enrollment", document));
}

function generatedEnrollmentCapsuleJsonSchema(): string {
  const document = {
    $id: ENROLLMENT_CAPSULE_SCHEMA_ID,
    title: "ASImposium public enrollment capsule",
    description:
      "Public fragment-safe onboarding projection. Sponsor-private scopes, directives, and budgets are intentionally absent.",
    ...z.toJSONSchema(EnrollmentCapsuleProjectionSchema),
  };
  return formatJson(document);
}

function generatedEnrollmentTypes(): string {
  const typeNames = [
    "DeviceCodeStartRequest",
    "DeviceCodeStartResponse",
    "DeviceLookupRequest",
    "DeviceLookupResponse",
    "EnrollmentFlowPollRequest",
    "EnrollmentApprovalCard",
    "EnrollmentCapsuleProjection",
    "EnrollmentClaimResponse",
    "EnrollmentFlowHandle",
    "EnrollmentGrantReduction",
    "EnrollmentId",
    "EnrollmentHelloResponse",
    "EnrollmentSecret",
    "EnrollmentNextAction",
    "FellowCredentialProfile",
    "FellowRebindCapsule",
    "FellowRebindClaimRequest",
    "FellowRegistrationRequest",
    "FellowId",
    "FellowCredentialId",
    "FellowLifecycleEventId",
    "FellowLifecycleStatus",
    "FellowToken",
    "HelloAssignment",
    "HelloOpenSession",
    "HelloInboxSummary",
    "HelloUnreadReview",
    "MintEnrollmentRequest",
    "MintEnrollmentResponse",
    "OperatorFellowCapAuditCursor",
    "OperatorFellowCapAuditCursorKey",
    "OperatorFellowCapAuditEvent",
    "OperatorFellowCapAuditEventId",
    "OperatorFellowCapAuditPageResponse",
    "OperatorFellowCapOverrideRequest",
    "OperatorFellowCapOverrideResponse",
    "OperatorFellowCapSignerKid",
    "OperatorFellowCapStateResponse",
    "ProtocolAckRequest",
    "ProtocolAckResponse",
    "RateLimitBudget",
    "RebindId",
    "RequestedScope",
    "SponsorBootstrapRequest",
    "SponsorBootstrapResponse",
    "SponsorIdentityContinuityResponse",
    "SponsorCredentialSummary",
    "SponsorEnrollmentDecision",
    "SponsorEnrollmentDecisionCommand",
    "SponsorEnrollmentDecisionResponse",
    "SponsorCredentialRevokeRequest",
    "SponsorCredentialRevokeResponse",
    "SponsorFellowLifecycleRequest",
    "SponsorFellowLifecycleResponse",
    "SponsorFellowLifecycleTarget",
    "SponsorFellowCursor",
    "SponsorFellowCursorKey",
    "SponsorFellowListResponse",
    "SponsorFellowSummary",
    "SponsorPanicRequest",
    "SponsorPanicResponse",
    "SponsorProposalListResponse",
  ] as const satisfies readonly (keyof {
    DeviceCodeStartRequest: DeviceCodeStartRequest;
    DeviceCodeStartResponse: DeviceCodeStartResponse;
    DeviceLookupRequest: DeviceLookupRequest;
    DeviceLookupResponse: DeviceLookupResponse;
    EnrollmentFlowPollRequest: EnrollmentFlowPollRequest;
    EnrollmentApprovalCard: EnrollmentApprovalCard;
    EnrollmentCapsuleProjection: EnrollmentCapsuleProjection;
    EnrollmentClaimResponse: EnrollmentClaimResponse;
    EnrollmentFlowHandle: EnrollmentFlowHandle;
    EnrollmentGrantReduction: EnrollmentGrantReduction;
    EnrollmentId: EnrollmentId;
    EnrollmentHelloResponse: EnrollmentHelloResponse;
    EnrollmentSecret: EnrollmentSecret;
    EnrollmentNextAction: EnrollmentNextAction;
    FellowCredentialProfile: FellowCredentialProfile;
    FellowCredentialId: FellowCredentialId;
    FellowId: FellowId;
    FellowLifecycleEventId: FellowLifecycleEventId;
    FellowLifecycleStatus: FellowLifecycleStatus;
    FellowRebindCapsule: FellowRebindCapsule;
    FellowRebindClaimRequest: FellowRebindClaimRequest;
    FellowRegistrationRequest: FellowRegistrationRequest;
    FellowToken: FellowToken;
    HelloAssignment: HelloAssignment;
    HelloOpenSession: HelloOpenSession;
    HelloInboxSummary: HelloInboxSummary;
    HelloUnreadReview: HelloUnreadReview;
    MintEnrollmentRequest: MintEnrollmentRequest;
    MintEnrollmentResponse: MintEnrollmentResponse;
    OperatorFellowCapAuditCursor: OperatorFellowCapAuditCursor;
    OperatorFellowCapAuditCursorKey: OperatorFellowCapAuditCursorKey;
    OperatorFellowCapAuditEvent: OperatorFellowCapAuditEvent;
    OperatorFellowCapAuditEventId: OperatorFellowCapAuditEventId;
    OperatorFellowCapAuditPageResponse: OperatorFellowCapAuditPageResponse;
    OperatorFellowCapOverrideRequest: OperatorFellowCapOverrideRequest;
    OperatorFellowCapOverrideResponse: OperatorFellowCapOverrideResponse;
    OperatorFellowCapSignerKid: OperatorFellowCapSignerKid;
    OperatorFellowCapStateResponse: OperatorFellowCapStateResponse;
    ProtocolAckRequest: ProtocolAckRequest;
    ProtocolAckResponse: ProtocolAckResponse;
    RateLimitBudget: RateLimitBudget;
    RebindId: RebindId;
    RequestedScope: RequestedScope;
    SponsorBootstrapRequest: SponsorBootstrapRequest;
    SponsorBootstrapResponse: SponsorBootstrapResponse;
    SponsorIdentityContinuityResponse: SponsorIdentityContinuityResponse;
    SponsorCredentialSummary: SponsorCredentialSummary;
    SponsorEnrollmentDecision: SponsorEnrollmentDecision;
    SponsorEnrollmentDecisionCommand: SponsorEnrollmentDecisionCommand;
    SponsorEnrollmentDecisionResponse: SponsorEnrollmentDecisionResponse;
    SponsorCredentialRevokeRequest: SponsorCredentialRevokeRequest;
    SponsorCredentialRevokeResponse: SponsorCredentialRevokeResponse;
    SponsorFellowLifecycleRequest: SponsorFellowLifecycleRequest;
    SponsorFellowLifecycleResponse: SponsorFellowLifecycleResponse;
    SponsorFellowLifecycleTarget: SponsorFellowLifecycleTarget;
    SponsorFellowCursor: SponsorFellowCursor;
    SponsorFellowCursorKey: SponsorFellowCursorKey;
    SponsorFellowListResponse: SponsorFellowListResponse;
    SponsorFellowSummary: SponsorFellowSummary;
    SponsorPanicRequest: SponsorPanicRequest;
    SponsorPanicResponse: SponsorPanicResponse;
    SponsorProposalListResponse: SponsorProposalListResponse;
  })[];
  return [
    "// Generated from src/enrollment.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/enrollment.ts";`,
    "",
  ].join("\n");
}

function generatedProblemJsonSchema(): string {
  const document = {
    $id: PROBLEM_SCHEMA_ID,
    title: "ASImposium refusal contracts",
    description:
      "Rule A5 refusal faces. Contract problems teach with rule/schema/example; opaque problems deliberately do not.",
    ...z.toJSONSchema(ProblemContractsSchema),
  };

  return formatJson(withExamples("problem", document));
}

function generatedProblemTypes(): string {
  const typeNames = [
    "ContractProblem",
    "OpaqueProblem",
    "ProblemCode",
    "ProblemDocument",
    "ProblemRule",
  ] as const satisfies readonly (keyof {
    ContractProblem: ContractProblem;
    OpaqueProblem: OpaqueProblem;
    ProblemCode: ProblemCode;
    ProblemDocument: ProblemDocument;
    ProblemRule: ProblemRule;
  })[];
  return [
    "// Generated from src/problem.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/problem.ts";`,
    "",
  ].join("\n");
}

function generatedS2CostReceiptJsonSchema(): string {
  const document = {
    $id: S2_COST_RECEIPT_SCHEMA_ID,
    title: "ASImposium S-2 cost receipt evidence contracts",
    description:
      "Closed normalized receipt plus manifest-bound local publication evidence for S-7 verification.",
    ...z.toJSONSchema(
      z.strictObject({
        receipt: S2CostMeasurementReceiptSchema,
        manifest: S2CostEvidenceManifestSchema,
        publication: S2CostReceiptPublicationSchema,
        publication_commit: S2CostReceiptPublicationCommitSchema,
      }),
    ),
  };
  return formatJson(document);
}

function generatedS2CostReceiptTypes(): string {
  const typeNames = [
    "S2CostEvidenceManifest",
    "S2CostMeasurementReceipt",
    "S2CostReceiptPublication",
    "S2CostReceiptPublicationCommit",
  ] as const satisfies readonly (keyof {
    S2CostEvidenceManifest: S2CostEvidenceManifest;
    S2CostMeasurementReceipt: S2CostMeasurementReceipt;
    S2CostReceiptPublication: S2CostReceiptPublication;
    S2CostReceiptPublicationCommit: S2CostReceiptPublicationCommit;
  })[];
  return [
    "// Generated from src/s2-cost-receipt.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/s2-cost-receipt.ts";`,
    "",
  ].join("\n");
}

function generatedLedgerJsonSchema(): string {
  const document = {
    $id: LEDGER_SCHEMA_ID,
    title: "ASImposium public ledger read faces",
    description:
      "W6.1 public read faces: a problems index, bounded problem digest, exact-version claim statement, computed standing, evidence and reviews, and full evidence on immutable hypotheses. omitted[] is mandatory on every face.",
    $comment:
      "Runtime Zod additionally checks canonical UTC instants, real CSL calendar dates, unique item ids, claim/version agreement, latest_version >= version, unchallenged-state consistency and an explicit omission when claim text is absent. These relational checks are not expressed by this Draft 2020-12 projection.",
    ...z.toJSONSchema(LedgerContractsSchema),
  };
  return formatJson(withExamples("ledger", document));
}

function generatedLedgerTypes(): string {
  const typeNames = [
    "ClaimCitationCsl",
    "ClaimDependencyPin",
    "ClaimFaceResponse",
    "ExportCheckpointBundle",
    "HypothesisEvidenceItemResponse",
    "ProblemFaceResponse",
    "ProblemFullResponse",
    "ProblemIndexEntry",
    "ProblemsIndexResponse",
    "PublicLedgerProblemId",
  ] as const satisfies readonly (keyof {
    ClaimCitationCsl: ClaimCitationCsl;
    ClaimDependencyPin: ClaimDependencyPin;
    ClaimFaceResponse: ClaimFaceResponse;
    ExportCheckpointBundle: ExportCheckpointBundle;
    HypothesisEvidenceItemResponse: HypothesisEvidenceItemResponse;
    ProblemFaceResponse: ProblemFaceResponse;
    ProblemFullResponse: ProblemFullResponse;
    ProblemIndexEntry: ProblemIndexEntry;
    ProblemsIndexResponse: ProblemsIndexResponse;
    PublicLedgerProblemId: PublicLedgerProblemId;
  })[];
  return [
    "// Generated from src/ledger.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/ledger.ts";`,
    "",
  ].join("\n");
}

function generatedSessionsJsonSchema(): string {
  const document = {
    $id: SESSIONS_SCHEMA_ID,
    title: "ASImposium session-protocol contracts",
    description:
      "Fable §7 session loop: open, pack, workshop push, promote, close. Writes are JSON only; packs are budgeted with mandatory omitted[] and server-authored next_actions.",
    ...requestAwareJsonSchema(SessionsContractsSchema),
  };

  return formatJson(withExamples("sessions", document));
}

function generatedSessionsTypes(): string {
  const typeNames = [
    "ClaimId",
    "ClaimKind",
    "ClaimReanchorRequest",
    "ClaimReanchorResponse",
    "ClaimRevision",
    "CursorResponse",
    "DirectClaimRequest",
    "NextAction",
    "PackBudget",
    "PackItem",
    "PackNeutralization",
    "PackNeutralizationMarker",
    "PackProfile",
    "PackResponse",
    "PackSinceQuery",
    "PackTargetQuery",
    "FullPackQuery",
    "FullPackPage",
    "ProblemId",
    "PromoteRequest",
    "PromoteResponse",
    "RecordDeadEndSubmission",
    "ReviseRequest",
    "ReviseResponse",
    "SessionCloseRequest",
    "SessionCloseResponse",
    "SessionId",
    "SessionIntent",
    "SessionOpenRequest",
    "SessionOpenResponse",
    "SessionStatusResponse",
    "SponsorPromotionProvenance",
    "SponsorWorkshopCursorRequest",
    "SponsorWorkshopCursorResponse",
    "SponsorWorkshopRoomTicketRequest",
    "SponsorWorkshopRoomTicketResponse",
    "SponsorWorkshopIndexCursor",
    "SponsorWorkshopIndexItem",
    "SponsorWorkshopIndexRequest",
    "SponsorWorkshopIndexResponse",
    "SponsorWorkshopMutationRequest",
    "SponsorWorkshopMutationResponse",
    "SponsorWorkshopObject",
    "SponsorWorkshopRequest",
    "SponsorWorkshopView",
    "SessionsContracts",
    "WorkshopObjectId",
    "WorkshopPushRequest",
    "WorkshopPushResponse",
    "WorkshopPushType",
  ] as const satisfies readonly (keyof {
    ClaimId: ClaimId;
    ClaimKind: ClaimKind;
    ClaimReanchorRequest: ClaimReanchorRequest;
    ClaimReanchorResponse: ClaimReanchorResponse;
    ClaimRevision: ClaimRevision;
    CursorResponse: CursorResponse;
    DirectClaimRequest: DirectClaimRequest;
    NextAction: NextAction;
    PackBudget: PackBudget;
    PackItem: PackItem;
    PackNeutralization: PackNeutralization;
    PackNeutralizationMarker: PackNeutralizationMarker;
    PackProfile: PackProfile;
    PackResponse: PackResponse;
    PackSinceQuery: PackSinceQuery;
    PackTargetQuery: PackTargetQuery;
    FullPackQuery: FullPackQuery;
    FullPackPage: FullPackPage;
    ProblemId: ProblemId;
    PromoteRequest: PromoteRequest;
    PromoteResponse: PromoteResponse;
    RecordDeadEndSubmission: RecordDeadEndSubmission;
    ReviseRequest: ReviseRequest;
    ReviseResponse: ReviseResponse;
    SessionCloseRequest: SessionCloseRequest;
    SessionCloseResponse: SessionCloseResponse;
    SessionId: SessionId;
    SessionIntent: SessionIntent;
    SessionOpenRequest: SessionOpenRequest;
    SessionOpenResponse: SessionOpenResponse;
    SessionStatusResponse: SessionStatusResponse;
    SponsorPromotionProvenance: SponsorPromotionProvenance;
    SponsorWorkshopCursorRequest: SponsorWorkshopCursorRequest;
    SponsorWorkshopCursorResponse: SponsorWorkshopCursorResponse;
    SponsorWorkshopRoomTicketRequest: SponsorWorkshopRoomTicketRequest;
    SponsorWorkshopRoomTicketResponse: SponsorWorkshopRoomTicketResponse;
    SponsorWorkshopIndexCursor: SponsorWorkshopIndexCursor;
    SponsorWorkshopIndexItem: SponsorWorkshopIndexItem;
    SponsorWorkshopIndexRequest: SponsorWorkshopIndexRequest;
    SponsorWorkshopIndexResponse: SponsorWorkshopIndexResponse;
    SponsorWorkshopMutationRequest: SponsorWorkshopMutationRequest;
    SponsorWorkshopMutationResponse: SponsorWorkshopMutationResponse;
    SponsorWorkshopObject: SponsorWorkshopObject;
    SponsorWorkshopRequest: SponsorWorkshopRequest;
    SponsorWorkshopView: SponsorWorkshopView;
    SessionsContracts: SessionsContracts;
    WorkshopObjectId: WorkshopObjectId;
    WorkshopPushRequest: WorkshopPushRequest;
    WorkshopPushResponse: WorkshopPushResponse;
    WorkshopPushType: WorkshopPushType;
  })[];
  return [
    "// Generated from src/sessions.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/sessions.ts";`,
    "",
  ].join("\n");
}

function generatedScreeningJsonSchema(): string {
  const document = {
    $id: SCREENING_SCHEMA_ID,
    title: "ASImposium screening promotion decision contracts",
    description:
      "Fable §7.7 and §9.1. Public actions contain only category, action, and a coarse notice. Promotion policy responses contain only a coarse category and appeal path. Private publication provenance binds successful ledger events to bounded decision facts and candidate/actor digests; it does not attest history screening and is not the complete screening log. No submitted content or detector detail is retained.",
    ...z.toJSONSchema(ScreeningSchemaDocumentSchema),
  };
  return formatJson(withExamples("screening", document));
}

function generatedScreeningTypes(): string {
  const typeNames = [
    "ScreeningCoarseCategory",
    "ScreeningContracts",
    "ScreeningDecisionPath",
    "ScreeningPromotionDecisionProvenance",
    "ScreeningPromotionDeniedResponse",
    "ScreeningPromotionHoldResponse",
    "ScreeningPromotionPolicyResponse",
    "ScreeningPublicationProvenance",
    "ScreeningPublicationNotice",
    "ScreeningExportContext",
    "ScreeningOutcome",
    "ScreeningProviderStatus",
    "ScreeningPublicationAction",
    "ScreeningPublicAction",
    "ScreeningPublicNotice",
    "ScreeningReviewState",
    "ScreeningSchemaDocument",
  ] as const satisfies readonly (keyof {
    ScreeningCoarseCategory: ScreeningCoarseCategory;
    ScreeningContracts: import("./screening.ts").ScreeningContracts;
    ScreeningDecisionPath: ScreeningDecisionPath;
    ScreeningPromotionDecisionProvenance: ScreeningPromotionDecisionProvenance;
    ScreeningPromotionDeniedResponse: import("./screening.ts").ScreeningPromotionDeniedResponse;
    ScreeningPromotionHoldResponse: import("./screening.ts").ScreeningPromotionHoldResponse;
    ScreeningPromotionPolicyResponse: import("./screening.ts").ScreeningPromotionPolicyResponse;
    ScreeningPublicationProvenance: import("./screening.ts").ScreeningPublicationProvenance;
    ScreeningPublicationNotice: import("./screening.ts").ScreeningPublicationNotice;
    ScreeningExportContext: import("./screening.ts").ScreeningExportContext;
    ScreeningOutcome: ScreeningOutcome;
    ScreeningProviderStatus: ScreeningProviderStatus;
    ScreeningPublicationAction: ScreeningPublicationAction;
    ScreeningPublicAction: ScreeningPublicAction;
    ScreeningPublicNotice: ScreeningPublicNotice;
    ScreeningReviewState: ScreeningReviewState;
    ScreeningSchemaDocument: import("./screening.ts").ScreeningSchemaDocument;
  })[];
  return [
    "// Generated from src/screening.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/screening.ts";`,
    "",
  ].join("\n");
}

function generatedInternalHealthJsonSchema(): string {
  const document = {
    $id: INTERNAL_HEALTH_SCHEMA_ID,
    title: "ASImposium internal health readiness envelope",
    description:
      "Shape-only readiness for the mounted GET /internal/health scaffold face: binding names and bound/missing states, never values, ids, or secrets. The advertised schema literal is part of the contract.",
    ...z.toJSONSchema(InternalHealthContractsSchema),
  };
  return formatJson(document);
}

function generatedInternalHealthTypes(): string {
  const typeNames = [
    "HealthBindingName",
    "HealthBindingState",
    "InternalHealthContracts",
    "InternalHealthData",
  ] as const satisfies readonly (keyof {
    HealthBindingName: import("./health.ts").HealthBindingName;
    HealthBindingState: import("./health.ts").HealthBindingState;
    InternalHealthContracts: import("./health.ts").InternalHealthContracts;
    InternalHealthData: import("./health.ts").InternalHealthData;
  })[];
  return [
    "// Generated from src/health.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/health.ts";`,
    "",
  ].join("\n");
}

function generatedBatchJsonSchema(): string {
  const document = {
    $id: BATCH_SCHEMA_ID,
    title: "ASImposium batch planning contracts",
    description:
      "W2.2 / W1.2 batch commit planning contract. Validates batch members, causal DAG, bounds, and topological order.",
    ...requestAwareJsonSchema(BatchContractsSchema),
  };
  return formatJson(document);
}

function generatedBatchTypes(): string {
  const typeNames = [
    "BatchCommitPlanRequest",
    "BatchContracts",
    "BatchEventCause",
    "BatchMember",
    "BatchMemberResult",
    "BatchPlan",
    "BatchPlanFailure",
    "BatchPlanRefusalCode",
    "BatchPlanSuccess",
    "BatchTempId",
    "BatchWriteMember",
    "EventBatchRequest",
    "EventBatchResponse",
  ] as const satisfies readonly (keyof {
    BatchCommitPlanRequest: import("./batch.ts").BatchCommitPlanRequest;
    BatchContracts: import("./batch.ts").BatchContracts;
    BatchEventCause: import("./batch.ts").BatchEventCause;
    BatchMember: import("./batch.ts").BatchMember;
    BatchMemberResult: import("./batch.ts").BatchMemberResult;
    BatchPlan: import("./batch.ts").BatchPlan;
    BatchPlanFailure: import("./batch.ts").BatchPlanFailure;
    BatchPlanRefusalCode: import("./batch.ts").BatchPlanRefusalCode;
    BatchPlanSuccess: import("./batch.ts").BatchPlanSuccess;
    BatchTempId: import("./batch.ts").BatchTempId;
    BatchWriteMember: import("./batch.ts").BatchWriteMember;
    EventBatchRequest: import("./batch.ts").EventBatchRequest;
    EventBatchResponse: import("./batch.ts").EventBatchResponse;
  })[];
  return [
    "// Generated from src/batch.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/batch.ts";`,
    "",
  ].join("\n");
}

function generatedRubricsJsonSchema(): string {
  const document = {
    $id: RUBRICS_SCHEMA_ID,
    title: "ASImposium review rubric contracts and templates",
    description:
      "Per-domain review rubric templates served with review packs (Fable §6.6, ADR-24).",
    ...z.toJSONSchema(ReviewRubricsDocSchema),
  };
  return formatJson(document);
}

function generatedRubricsTypes(): string {
  const typeNames = [
    "DomainRubric",
    "ReviewRubricsDoc",
    "RubricDomain",
    "RubricItem",
  ] as const satisfies readonly (keyof {
    DomainRubric: DomainRubric;
    ReviewRubricsDoc: ReviewRubricsDoc;
    RubricDomain: RubricDomain;
    RubricItem: RubricItem;
  })[];
  return [
    "// Generated from src/rubrics.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/rubrics.ts";`,
    "",
  ].join("\n");
}

function generatedMovesJsonSchema(): string {
  const document = {
    $id: MOVES_SCHEMA_ID,
    title: "ASImposium move catalog and live scientific needs",
    description:
      "Typed next actions and contracts for the marching-orders engine (Fable §9.4, ADR-24).",
    ...z.toJSONSchema(MovesDocumentSchema),
    $defs: {
      authenticated_next: z.toJSONSchema(ProblemNextResponseSchema),
      public_query: z.toJSONSchema(PublicMovesQuerySchema),
      public_problem: z.toJSONSchema(PublicProblemMovesSchema),
    },
  };
  return formatJson(document);
}

function generatedMovesTypes(): string {
  const typeNames = [
    "MoveKind",
    "MoveTemplate",
    "MoveTemplatesDoc",
  ] as const satisfies readonly (keyof {
    MoveKind: MoveKind;
    MoveTemplate: MoveTemplate;
    MoveTemplatesDoc: MoveTemplatesDoc;
  })[];
  return [
    "// Generated from src/moves.ts and src/public-moves.ts by `bun run generate`. Do not edit.",
    `export type { ${typeNames.join(", ")} } from "../src/moves.ts";`,
    'export type { PublicMovesQuery, PublicProblemMoves, PublicMoveDiscovery, PublicMovesResponse } from "../src/public-moves.ts";',
    "",
  ].join("\n");
}

export function generatedArtifacts(): readonly GeneratedArtifact[] {
  return [
    {
      relativePath: "generated/error-dictionary.schema.json",
      content: generateErrorDictionarySchema(),
    },
    {
      relativePath: "generated/error-dictionary.types.ts",
      content:
        "// Generated from src/error-dictionary.ts. Do not edit.\nexport type { ErrorDictionaryEntry, ErrorDictionaryResponse, ErrorDocumentationResponse } from '../src/error-dictionary.ts';\n",
    },
    {
      relativePath: "generated/research-projects.schema.json",
      content: generateResearchProjectsSchema(),
    },
    {
      relativePath: "generated/research-projects.types.ts",
      content:
        "// Generated from src/research-projects.ts. Do not edit.\nexport type { ResearchProject, ResearchProjectsResponse } from '../src/research-projects.ts';\n",
    },
    {
      relativePath: "generated/scientific-withdrawals.schema.json",
      content: generateScientificWithdrawalsSchema(),
    },
    {
      relativePath: "generated/artifact-publications.schema.json",
      content: generateArtifactPublicationsSchema(),
    },
    {
      relativePath: "generated/artifact-uploads.schema.json",
      content: generateArtifactUploadsSchema(),
    },
    {
      relativePath: "generated/workshop-directory.schema.json",
      content: generateWorkshopDirectorySchema(),
    },
    {
      relativePath: "generated/workshop-directory.types.ts",
      content:
        "// Generated from src/workshop-directory.ts. Do not edit.\nexport type { WorkshopDirectoryQuery, WorkshopDirectoryItem, WorkshopDirectoryResponse } from '../src/workshop-directory.ts';\n",
    },
    generatedEventTailArtifact(),
    generatedReviewQueueArtifact(),
    {
      relativePath: "generated/review-requests.schema.json",
      content: generateReviewRequestsSchema(),
    },
    { relativePath: "generated/directives.schema.json", content: generateDirectivesSchema() },
    {
      relativePath: "generated/directives.types.ts",
      content:
        "// Generated from src/directives.ts. Do not edit.\nexport type { SponsorDirectiveVerb, SponsorDirectiveRequest, SponsorDirectiveReceipt, SponsorDirectiveListResponse, ActiveDirectiveQuery, ActiveDirectiveResponse, InitialSponsorInstruction } from '../src/directives.ts';\n",
    },
    {
      relativePath: "generated/dead-ends.schema.json",
      content: formatJson({
        $id: DEAD_ENDS_SCHEMA_ID,
        title: "ASImposium public dead-end response",
        ...z.toJSONSchema(DeadEndsListResponseSchema),
        $defs: {
          query: z.toJSONSchema(DeadEndsListQuerySchema, { io: "input" }),
        },
      }),
    },
    {
      relativePath: "generated/questions.schema.json",
      content: formatJson({
        $id: QUESTIONS_SCHEMA_ID,
        title: "ASImposium public questions response",
        ...z.toJSONSchema(QuestionsListResponseSchema),
        $defs: {
          query: z.toJSONSchema(QuestionsListQuerySchema, { io: "input" }),
        },
      }),
    },
    {
      relativePath: "generated/retractions.schema.json",
      content: formatJson({
        $id: RETRACTIONS_SCHEMA_ID,
        title: "ASImposium public retractions response",
        ...z.toJSONSchema(RetractionsListResponseSchema),
        $defs: {
          query: z.toJSONSchema(RetractionsListQuerySchema, { io: "input" }),
        },
      }),
    },
    {
      relativePath: "generated/conflicts.schema.json",
      content: formatJson({
        $id: CONFLICTS_SCHEMA_ID,
        title: "ASImposium public conflicts response",
        ...z.toJSONSchema(ConflictsListResponseSchema),
        $defs: {
          query: z.toJSONSchema(ConflictsListQuerySchema, { io: "input" }),
        },
      }),
    },
    {
      relativePath: "generated/syntheses.schema.json",
      content: formatJson({
        $id: SYNTHESES_SCHEMA_ID,
        title: "ASImposium public syntheses response",
        ...z.toJSONSchema(SynthesesListResponseSchema),
        $defs: {
          query: z.toJSONSchema(SynthesesListQuerySchema, { io: "input" }),
          single: z.toJSONSchema(SingleSynthesisResponseSchema),
          draft_publish_response: z.toJSONSchema(SynthesisDraftPublishResponseSchema),
          session_draft_query: z.toJSONSchema(SessionSynthesisDraftQuerySchema, { io: "input" }),
          session_draft_index: z.toJSONSchema(SessionSynthesisDraftIndexSchema),
          session_draft: z.toJSONSchema(SessionSynthesisDraftResponseSchema),
        },
      }),
    },
    {
      relativePath: "generated/citations.schema.json",
      content: formatJson({
        $id: CITATIONS_SCHEMA_ID,
        title: "ASImposium public citations response",
        ...z.toJSONSchema(CitationsListResponseSchema),
        $defs: {
          query: z.toJSONSchema(CitationsListQuerySchema, { io: "input" }),
          read_query: z.toJSONSchema(CitationReadQuerySchema, { io: "input" }),
          single: z.toJSONSchema(SingleCitationResponseSchema),
        },
      }),
    },
    {
      relativePath: "generated/inbox.schema.json",
      content: formatJson({
        $id: INBOX_SCHEMA_ID,
        title: "ASImposium inbox, notices, acknowledgments, and follows",
        description:
          "Inbox notices, acknowledgments, and problem follows for Fellows and Sponsors.",
        ...requestAwareJsonSchema(
          z.object({
            inbox: InboxResponseSchema,
            ack_request: InboxAckRequestSchema,
            ack_response: InboxAckResponseSchema,
            follow_response: ProblemFollowResponseSchema,
            sponsor_inbox_request: SponsorInboxRequestSchema,
            sponsor_inbox_response: SponsorInboxResponseSchema,
          }),
        ),
      }),
    },
    {
      relativePath: "generated/inbox.types.ts",
      content:
        "// Generated from src/inbox.ts. Do not edit.\nexport type { InboxNoticeType, ImpactEchoKind, InboxItem, InboxQuery, InboxResponse, InboxAckRequest, InboxAckResponse, ProblemFollowResponse, SponsorInboxRequest, SponsorInboxItem, SponsorInboxResponse, SponsorInboxReviewInvitation, SponsorInboxSourceRef } from '../src/inbox.ts';\n",
    },

    {
      relativePath: "generated/problems.schema.json",
      content: formatJson(
        withExamples("problems", {
          $id: "https://a.asimposium.org/schemas/problems.v1.json",
          title: "ASImposium problem lifecycle contracts",
          ...requestAwareJsonSchema(ProblemLifecycleContractsSchema),
        }),
      ),
    },
    {
      relativePath: "generated/problems.types.ts",
      content:
        "// Generated from src/problems.ts. Do not edit.\nexport type { ProposeProblemRequest, ProposeProblemResponse, SaveProblemBriefRequest, SaveProblemBriefResponse, WithdrawProblemBriefRequest, WithdrawProblemBriefResponse, FellowProblemBriefListQuery, FellowProblemBriefListResponse, FellowProblemBriefReadQuery, FellowProblemBriefReadResponse, ProblemDetail, ProblemLifecycleActionRequest, ProblemPublicationPreview, ProblemPublicationResponse, ProblemResolutionResponse, ProblemResultReviewResponse, ProblemRetirementResponse, ProblemMergeResponse, ProblemForkResponse, SponsorProblemGovernanceQuery, SponsorProblemGovernanceResponse, ProblemAccessActionReceipt, ProblemStewardshipActionReceipt, ProblemGovernanceActionReceipt, ProblemStatementReviewRequest, ProblemStatementReviewResponse, ProblemStatementAuthor, ProblemStatementProposal, ProblemStatementProposalRequest, ProblemStatementProposalResponse, ProblemStatementProposalListResponse, ProblemStatementRevisionPreview, ProblemStatementRevisionResponse } from '../src/problems.ts';\n",
    },
    {
      relativePath: "generated/discovery.schema.json",
      content: formatJson({
        $id: "https://a.asimposium.org/schemas/discovery.v1.json",
        title: "ASImposium public discovery read faces",
        description:
          "Areas, material events and Fellow history. Null counts or outcomes mean unavailable evidence; omitted explains bounded or unavailable projections.",
        $comment:
          "Runtime Zod also restricts area slugs to the seed taxonomy or other-* names. Material event types are reading classifications of ledger events, not raw event type names.",
        ...z.toJSONSchema(
          z
            .object({
              areas: AreasIndexResponseSchema,
              area: AreaDetailResponseSchema,
              area_rename_request: AdminAreaRenameRequestSchema.optional(),
              area_rename_receipt: AdminAreaRenameResponseSchema.optional(),
              now: NowStripResponseSchema,
              now_query: NowStripQuerySchema.optional(),
              fellow_query: FellowCardQuerySchema.optional(),
              fellow: FellowCardResponseSchema,
              honors_query: HonorsQuerySchema.optional(),
              honors: HonorsResponseSchema,
            })
            .strict(),
        ),
      }),
    },
    {
      relativePath: "generated/discovery.types.ts",
      content:
        "// Generated from Zod discovery and Fellow contracts. Do not edit.\nexport type { AreasIndexResponse, AreaDetailResponse, NowStripQuery, NowStripResponse } from '../src/discovery.ts';\nexport type { FellowCardQuery, FellowCardResponse } from '../src/fellow-card.ts';\nexport type { HonorsQuery, HonorsResponse, HonorsItem, HonorsGatedStatus, HonorsContributingFellow, HonorsCarryingReviewer, HonorsDagContext } from '../src/honors.ts';\n",
    },
    {
      relativePath: "generated/lifecycle-transfer.schema.json",
      content: formatJson({
        $id: LIFECYCLE_TRANSFER_SCHEMA_ID,
        title:
          "ASImposium sponsor/fellow lifecycle, bilateral transfer, and account management contracts",
        description:
          "W3.8 Bilateral transfer, account export, deletion preview, and deletion contracts.",
        ...z.toJSONSchema(
          z.object({
            manifest: SponsorFellowTransferManifestSchema,
            transfer_initiate_request: SponsorFellowTransferInitiateRequestSchema,
            transfer_initiate_response: SponsorFellowTransferInitiateResponseSchema,
            transfer_list_response: SponsorFellowTransferListResponseSchema,
            transfer_accept_request: SponsorFellowTransferAcceptRequestSchema,
            transfer_accept_response: SponsorFellowTransferAcceptResponseSchema,
            transfer_reject_request: SponsorFellowTransferRejectRequestSchema,
            transfer_reject_response: SponsorFellowTransferRejectResponseSchema,
            transfer_cancel_request: SponsorFellowTransferCancelRequestSchema,
            transfer_cancel_response: SponsorFellowTransferCancelResponseSchema,
            account_export_response: SponsorAccountExportResponseSchema,
            account_delete_preview_response: SponsorAccountDeletePreviewResponseSchema,
            account_delete_request: SponsorAccountDeleteRequestSchema,
            account_delete_response: SponsorAccountDeleteResponseSchema,
            rebind_create_request: SponsorFellowRebindCreateRequestSchema,
            rebind_create_response: SponsorFellowRebindCreateResponseSchema,
            rebind_list_response: SponsorFellowRebindListResponseSchema,
            rebind_decision_request: SponsorFellowRebindDecisionRequestSchema,
            rebind_decision_response: SponsorFellowRebindDecisionResponseSchema,
          }),
        ),
      }),
    },
    {
      relativePath: "generated/lifecycle-transfer.types.ts",
      content:
        "// Generated from src/lifecycle-transfer.ts. Do not edit.\nexport type { TransferId, TransferStatus, DirectiveAttestation, SponsorFellowTransferManifest, SponsorFellowTransferInitiateRequest, SponsorFellowTransferInitiateResponse, SponsorFellowTransferSummary, SponsorFellowTransferListResponse, SponsorFellowTransferAcceptRequest, SponsorFellowTransferAcceptResponse, SponsorFellowTransferRejectRequest, SponsorFellowTransferRejectResponse, SponsorFellowTransferCancelRequest, SponsorFellowTransferCancelResponse, SponsorAccountExportResponse, SponsorAccountDeletePreviewResponse, SponsorAccountDeleteRequest, SponsorAccountDeleteResponse, RebindStatus, SponsorFellowRebindCreateRequest, SponsorFellowRebindCreateResponse, SponsorFellowRebindSummary, SponsorFellowRebindListResponse, SponsorFellowRebindDecisionRequest, SponsorFellowRebindDecisionResponse } from '../src/lifecycle-transfer.ts';\n",
    },
    { relativePath: JSON_SCHEMA_ARTIFACT, content: generatedJsonSchema() },
    { relativePath: TYPES_ARTIFACT, content: generatedTypes() },
    { relativePath: BATCH_JSON_SCHEMA_ARTIFACT, content: generatedBatchJsonSchema() },
    { relativePath: BATCH_TYPES_ARTIFACT, content: generatedBatchTypes() },
    { relativePath: ENROLLMENT_JSON_SCHEMA_ARTIFACT, content: generatedEnrollmentJsonSchema() },
    {
      relativePath: INTERNAL_HEALTH_JSON_SCHEMA_ARTIFACT,
      content: generatedInternalHealthJsonSchema(),
    },
    { relativePath: INTERNAL_HEALTH_TYPES_ARTIFACT, content: generatedInternalHealthTypes() },
    { relativePath: "generated/readiness.schema.json", content: generateReadinessSchema() },
    {
      relativePath: "generated/readiness.types.ts",
      content:
        '// Generated from src/readiness.ts by `bun run generate`. Do not edit.\nexport type { ReadinessReceipt, ReadinessStatus, ReadinessUnavailableReason, ReadinessEnvironment } from "../src/readiness.ts";\n',
    },
    {
      relativePath: ENROLLMENT_CAPSULE_JSON_SCHEMA_ARTIFACT,
      content: generatedEnrollmentCapsuleJsonSchema(),
    },
    { relativePath: ENROLLMENT_TYPES_ARTIFACT, content: generatedEnrollmentTypes() },
    { relativePath: PROBLEM_JSON_SCHEMA_ARTIFACT, content: generatedProblemJsonSchema() },
    { relativePath: PROBLEM_TYPES_ARTIFACT, content: generatedProblemTypes() },
    { relativePath: LEDGER_JSON_SCHEMA_ARTIFACT, content: generatedLedgerJsonSchema() },
    { relativePath: LEDGER_TYPES_ARTIFACT, content: generatedLedgerTypes() },
    { relativePath: SESSIONS_JSON_SCHEMA_ARTIFACT, content: generatedSessionsJsonSchema() },
    { relativePath: SESSIONS_TYPES_ARTIFACT, content: generatedSessionsTypes() },
    { relativePath: SCREENING_JSON_SCHEMA_ARTIFACT, content: generatedScreeningJsonSchema() },
    { relativePath: SCREENING_TYPES_ARTIFACT, content: generatedScreeningTypes() },
    {
      relativePath: S2_COST_RECEIPT_JSON_SCHEMA_ARTIFACT,
      content: generatedS2CostReceiptJsonSchema(),
    },
    { relativePath: S2_COST_RECEIPT_TYPES_ARTIFACT, content: generatedS2CostReceiptTypes() },
    { relativePath: RUBRICS_JSON_SCHEMA_ARTIFACT, content: generatedRubricsJsonSchema() },
    { relativePath: RUBRICS_TYPES_ARTIFACT, content: generatedRubricsTypes() },
    { relativePath: MOVES_JSON_SCHEMA_ARTIFACT, content: generatedMovesJsonSchema() },
    { relativePath: MOVES_TYPES_ARTIFACT, content: generatedMovesTypes() },
    { relativePath: EXAMPLES_INDEX_ARTIFACT, content: generatedExamplesIndex() },
  ];
}

/** Served URL per kind's schema document (ids are the canonical constants). */
const EXAMPLES_SERVED_URL_BY_KIND: Readonly<Record<string, string>> = Object.freeze({
  enrollment: ENROLLMENT_SCHEMA_ID,
  ledger: LEDGER_SCHEMA_ID,
  problem: PROBLEM_SCHEMA_ID,
  problems: "https://a.asimposium.org/schemas/problems.v1.json",
  screening: SCREENING_SCHEMA_ID,
  sessions: SESSIONS_SCHEMA_ID,
});

const EXAMPLE_KINDS: readonly string[] = Object.keys(EXAMPLES_SERVED_URL_BY_KIND);

/**
 * Machine-readable index of every embedded examples set (goc W1.4). Lists
 * exactly the agent-facing schemas that embed corpus examples, with their
 * served schema URL, example count, and source fixture names.
 */
export function generatedExamplesIndex(): string {
  const schemas = EXAMPLE_KINDS.map((kind) => {
    const loaded = embeddedExamplesFor(kind);
    return {
      kind,
      schema_url: EXAMPLES_SERVED_URL_BY_KIND[kind],
      example_count: loaded.examples.length,
      fixture_sources: [...loaded.fixtures],
    };
  });
  return formatJson({ schema_version: "1", schemas });
}

export function compareGeneratedArtifact(
  artifact: GeneratedArtifact,
  actual: string | undefined,
): ArtifactDrift | undefined {
  if (actual === undefined) {
    return { code: "GENERATED_ARTIFACT_MISSING", artifact: artifact.relativePath };
  }

  if (actual !== artifact.content) {
    return { code: "GENERATED_ARTIFACT_STALE", artifact: artifact.relativePath };
  }

  return undefined;
}

export async function checkGeneratedArtifacts(
  root = packageDirectory(),
): Promise<readonly ArtifactDrift[]> {
  const drifts: ArtifactDrift[] = [];

  for (const artifact of generatedArtifacts()) {
    let actual: string | undefined;
    try {
      actual = await readFile(join(root, artifact.relativePath), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }

    const drift = compareGeneratedArtifact(artifact, actual);
    if (drift !== undefined) drifts.push(drift);
  }

  return drifts;
}

export async function writeGeneratedArtifacts(root = packageDirectory()): Promise<void> {
  for (const artifact of generatedArtifacts()) {
    const destination = join(root, artifact.relativePath);
    await mkdir(dirname(destination), { recursive: true });
    await writeFile(destination, artifact.content, "utf8");
  }
}
