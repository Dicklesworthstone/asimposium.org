import { z } from "zod";
import { AreaSlugSchema } from "./discovery.ts";
import { SponsorIdSchema } from "./enrollment.ts";
import { IntegrityCaseIdSchema } from "./integrity-cases.ts";
import { ReportReasonSchema } from "./moderation.ts";
import { publishedJsonSchema } from "./published-schema.ts";
import {
  ScreeningCategoryScoreBandsSchema,
  ScreeningCoarseCategorySchema,
  ScreeningDecisionPathSchema,
  ScreeningDigestSchema,
  ScreeningOutcomeSchema,
  ScreeningProviderStatusSchema,
  ScreeningPublicationContextInputSchema,
  ScreeningReviewStateSchema,
  ScreeningVersionIdentifierSchema,
} from "./screening.ts";
import { StepUpAuthenticatedAtSchema } from "./step-up.ts";

export const ADMIN_TARGET_KINDS = [
  "problem",
  "claim",
  "commentary",
  "sponsor",
  "hypothesis",
  "evidence",
  "review",
  "dead_end",
  "gap",
  "relation",
  "artifact",
  "citation",
  "question",
  "conflict",
  "synthesis",
  "retraction",
] as const;
export const AdminTargetKindSchema = z.enum(ADMIN_TARGET_KINDS);
export type AdminTargetKind = z.infer<typeof AdminTargetKindSchema>;

export const ADMIN_CONTENT_ACTIONS = ["hide", "restore", "ban_sponsor"] as const;
export const AdminContentActionSchema = z.enum(ADMIN_CONTENT_ACTIONS);
export type AdminContentAction = z.infer<typeof AdminContentActionSchema>;

export const ADMIN_QUARANTINE_DECISIONS = ["release", "confirm_rejection"] as const;
export const AdminQuarantineDecisionSchema = z.enum(ADMIN_QUARANTINE_DECISIONS);
export type AdminQuarantineDecision = z.infer<typeof AdminQuarantineDecisionSchema>;

export const ADMIN_REPORT_STATUSES = ["pending", "dismissed", "upheld"] as const;
export const AdminReportStatusSchema = z.enum(ADMIN_REPORT_STATUSES);
export type AdminReportStatus = z.infer<typeof AdminReportStatusSchema>;

/**
 * The first real verdict on a case that opened while screening was down. The
 * author's answer never changes with it; a reviewer needs it to judge the case.
 */
export const AdminLaterScreeningSchema = z
  .object({
    observed_at: z.string().datetime({ offset: true }).max(40),
    verdict: ScreeningOutcomeSchema,
    coarse_category: ScreeningCoarseCategorySchema,
    /** False when the public context differed from the one this case retains. */
    same_context: z.boolean(),
    category_score_bands: ScreeningCategoryScoreBandsSchema.optional(),
  })
  .strict();
export type AdminLaterScreening = z.infer<typeof AdminLaterScreeningSchema>;

/**
 * Quarantine item representation for the operator admin queue.
 * Provenance and coarse score bands are included; body, detector prompt, raw
 * regex patterns, raw scores, and hidden reasoning are excluded (Rule A5/A11 /
 * Fable §7.7 / ADR-18).
 */
const QuarantineItemFields = {
  id: z.string().min(1).max(128),
  target_id: z.string().min(1).max(128),
  created_at: z.string().datetime({ offset: true }).max(40),
  input_digest: ScreeningDigestSchema,
  context_frontier_digest: ScreeningDigestSchema,
  reviewer_state: ScreeningReviewStateSchema,
  appeal_status: z.enum(["none", "pending", "adjudicated"]).default("none"),
  category_score_bands: ScreeningCategoryScoreBandsSchema.optional(),
  later_screening: AdminLaterScreeningSchema.optional(),
};
export const AdminQuarantineItemSchema = z.union([
  z
    .object({
      ...QuarantineItemFields,
      coarse_category: ScreeningCoarseCategorySchema,
      decision_path: ScreeningDecisionPathSchema,
      provider_status: ScreeningProviderStatusSchema,
      model_version: ScreeningVersionIdentifierSchema,
      policy_version: ScreeningVersionIdentifierSchema,
      configuration_digest: ScreeningDigestSchema,
    })
    .strict(),
  // An exhausted interrupted artifact has no classifier observation. Keep
  // that absence explicit instead of inventing a verdict or provider identity.
  z
    .object({
      ...QuarantineItemFields,
      target_id: z.string().max(128).endsWith("/artifact-publications"),
      coarse_category: z.literal("not-recorded"),
      decision_path: z.literal("artifact-screening-interrupted"),
      provider_status: z.literal("not-recorded"),
      model_version: z.literal("not-recorded"),
      policy_version: z.literal("not-recorded"),
      configuration_digest: z.literal("not-recorded"),
    })
    .strict(),
]);
export type AdminQuarantineItem = z.infer<typeof AdminQuarantineItemSchema>;

export const AdminQuarantineQueueResponseSchema = z
  .object({
    items: z.array(AdminQuarantineItemSchema),
    total_pending: z.number().int().nonnegative(),
  })
  .strict();
export type AdminQuarantineQueueResponse = z.infer<typeof AdminQuarantineQueueResponseSchema>;

/**
 * One held candidate, for the operator who must judge it (Fable §9.1). This
 * is the only surface that shows held bytes, and only to an operator; the
 * queue listing above never carries them.
 */
export const AdminQuarantineCaseDetailSchema = z
  .object({
    item: AdminQuarantineItemSchema,
    problem_id: z.string().min(1).max(64),
    route: z.string().min(1).max(64),
    fellow_id: z.string().min(1).max(128),
    sponsor_id: z.string().min(1).max(128),
    outcome: z.enum(["quarantine", "allow-with-warning", "provider-unavailable"]),
    state: z.enum(["pending", "released", "rejected", "superseded"]),
    candidate: z
      .object({
        kind: z.string().min(1).max(64),
        statement: z.string().max(1024 * 1024),
        falsifier: z
          .string()
          .max(1024 * 1024)
          .nullable(),
        context: ScreeningPublicationContextInputSchema.optional(),
      })
      .strict(),
    decided_at: z.string().datetime({ offset: true }).max(40).nullable(),
    decision_reason: z.string().max(1000).nullable(),
  })
  .strict();
export type AdminQuarantineCaseDetail = z.infer<typeof AdminQuarantineCaseDetailSchema>;

export const AdminQuarantineDecisionRequestSchema = z
  .object({
    case_id: z.string().min(1).max(128),
    decision: AdminQuarantineDecisionSchema,
    reason: z.string().trim().min(10).max(1000),
    step_up_authenticated_at: StepUpAuthenticatedAtSchema,
  })
  .strict();
export type AdminQuarantineDecisionRequest = z.infer<typeof AdminQuarantineDecisionRequestSchema>;

export const AdminQuarantineDecisionResponseSchema = z
  .object({
    ok: z.literal(true),
    case_id: z.string().min(1).max(128),
    decision: AdminQuarantineDecisionSchema,
    audit_event_id: z.string().min(1).max(128),
    decided_at: z.string().datetime({ offset: true }).max(40),
  })
  .strict();
export type AdminQuarantineDecisionResponse = z.infer<typeof AdminQuarantineDecisionResponseSchema>;

/**
 * Content control request for hide/restore/ban actions.
 * Explicitly rejects any disposition override or event rewrite.
 */
export const AdminContentControlRequestSchema = z
  .object({
    target_id: z.string().min(1).max(128),
    target_kind: AdminTargetKindSchema,
    action: AdminContentActionSchema,
    reason: z.string().trim().min(10).max(1000),
    step_up_authenticated_at: StepUpAuthenticatedAtSchema,
  })
  .strict();
export type AdminContentControlRequest = z.infer<typeof AdminContentControlRequestSchema>;

export const AdminContentControlResponseSchema = z
  .object({
    ok: z.literal(true),
    target_id: z.string().min(1).max(128),
    action: AdminContentActionSchema,
    audit_event_id: z.string().min(1).max(128),
    applied_at: z.string().datetime({ offset: true }).max(40),
  })
  .strict();
export type AdminContentControlResponse = z.infer<typeof AdminContentControlResponseSchema>;

/** A reviewed egregious case requires an explicit operator decision (Fable §9.1). */
export const SPONSOR_SUSPENSION_SCHEMA_ID =
  "https://a.asimposium.org/schemas/sponsor-suspensions.v1.json";
const SponsorSuspensionEventIdSchema = z.string().regex(/^SS-[0-9A-HJKMNP-TV-Z]{26}$/);
const SponsorSuspensionAuditIdSchema = z.string().regex(/^OA-[0-9A-HJKMNP-TV-Z]{26}$/);
const SponsorSuspensionCaseIdSchema = z.string().regex(/^QC-[0-9A-HJKMNP-TV-Z]{26}$/);
/** An operator chooses the first. The third strike that counts brings the second. */
const SuspensionBasisSchema = z.enum(["egregious-reviewed-case", "three-strikes"]);
const SuspensionTimeSchema = z.string().datetime({ offset: true }).max(40);
const SuspensionCountSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
/** The history alternates: odd revisions suspend, even revisions reinstate. */
const ActiveRevisionSchema = z
  .number()
  .int()
  .nonnegative()
  .multipleOf(2)
  .max(Number.MAX_SAFE_INTEGER);
const SuspendedRevisionSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const AdminSponsorSuspensionRequestSchema = z
  .object({
    /** Bound to the signed body as well as the path; a route template is not a target. */
    sponsor_id: SponsorIdSchema,
    expected_revision: ActiveRevisionSchema,
    reviewed_case_id: SponsorSuspensionCaseIdSchema,
    basis: z.literal("egregious-reviewed-case"),
    reason: z.string().trim().min(10).max(1000),
    step_up_authenticated_at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type AdminSponsorSuspensionRequest = z.infer<typeof AdminSponsorSuspensionRequestSchema>;

/** Three strikes suspend a sponsor (Fable §9.1). */
export const SPONSOR_STRIKE_LIMIT = 3;
const SponsorStrikeIdSchema = z.string().regex(/^SX-[0-9A-HJKMNP-TV-Z]{26}$/);
export const AdminSponsorStrikeRequestSchema = z
  .object({
    sponsor_id: SponsorIdSchema,
    /** The strikes that count, as the operator read them. This command adds one. */
    expected_strikes: z
      .number()
      .int()
      .nonnegative()
      .max(SPONSOR_STRIKE_LIMIT - 1),
    reviewed_case_id: SponsorSuspensionCaseIdSchema,
    reason: z.string().trim().min(10).max(1000),
    step_up_authenticated_at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type AdminSponsorStrikeRequest = z.infer<typeof AdminSponsorStrikeRequestSchema>;

/** Why a suspension ends: its own case was overturned, it was an operator's
 * mistake, or its owner has recovered an account that somebody else had used. */
export const SPONSOR_REINSTATEMENT_GROUNDS = [
  "won-appeal",
  "stated-error",
  "account-recovered",
] as const;
const ReinstatementGroundSchema = z.enum(SPONSOR_REINSTATEMENT_GROUNDS);

export const AdminSponsorReinstatementRequestSchema = z
  .object({
    sponsor_id: SponsorIdSchema,
    expected_revision: SuspendedRevisionSchema,
    /** The suspension this decision ends. */
    suspension_event_id: SponsorSuspensionEventIdSchema,
    basis: ReinstatementGroundSchema,
    reason: z.string().trim().min(10).max(1000),
    step_up_authenticated_at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type AdminSponsorReinstatementRequest = z.infer<
  typeof AdminSponsorReinstatementRequestSchema
>;

const SuspensionRecordSchema = z
  .object({
    event_id: SponsorSuspensionEventIdSchema,
    audit_event_id: SponsorSuspensionAuditIdSchema,
    reviewed_case_id: SponsorSuspensionCaseIdSchema,
    basis: SuspensionBasisSchema,
    reason: z.string().min(10).max(1000),
    applied_at: SuspensionTimeSchema,
  })
  .strict();
const SuspensionImpactSchema = z
  .object({
    active_fellows: SuspensionCountSchema,
    unrevoked_credentials: SuspensionCountSchema,
    pending_enrollments: SuspensionCountSchema,
    pending_transfers: SuspensionCountSchema,
  })
  .strict();
const SuspensionHistoryFields = {
  event_id: SponsorSuspensionEventIdSchema,
  audit_event_id: SponsorSuspensionAuditIdSchema,
  revision: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  operator_id: SponsorIdSchema,
  reviewed_case_id: SponsorSuspensionCaseIdSchema,
  reason: z.string().min(10).max(1000),
  applied_at: SuspensionTimeSchema,
} as const;
export const SPONSOR_SUSPENSION_HISTORY_LIMIT = 50;
/** Every decision about one sponsor's standing, newest first. */
const SuspensionHistorySchema = z
  .object({
    total: SuspensionCountSchema,
    entries: z
      .array(
        z.discriminatedUnion("action", [
          z
            .object({
              ...SuspensionHistoryFields,
              action: z.literal("suspended"),
              basis: SuspensionBasisSchema,
            })
            .strict(),
          z
            .object({
              ...SuspensionHistoryFields,
              action: z.literal("reinstated"),
              basis: ReinstatementGroundSchema,
              reverses_event_id: SponsorSuspensionEventIdSchema,
              /** True when the operator who suspended also reinstated. */
              same_operator: z.boolean(),
            })
            .strict(),
        ]),
      )
      .max(SPONSOR_SUSPENSION_HISTORY_LIMIT),
  })
  .strict();
/** Whether a strike still counts, and if not, what ended it. */
const SponsorStrikeStateSchema = z.enum(["counts", "appeal-won", "reinstated"]);
const SponsorStrikeFields = {
  strike_id: SponsorStrikeIdSchema,
  /** Which strike it was when it was recorded, among those that counted then. */
  number: z.number().int().min(1).max(SPONSOR_STRIKE_LIMIT),
  reviewed_case_id: SponsorSuspensionCaseIdSchema,
  applied_at: SuspensionTimeSchema,
  state: SponsorStrikeStateSchema,
} as const;
const SponsorStrikeCountFields = {
  limit: z.literal(SPONSOR_STRIKE_LIMIT),
  counting: z.number().int().nonnegative().max(SPONSOR_STRIKE_LIMIT),
  total: SuspensionCountSchema,
} as const;
/** The strikes of one sponsor, newest first. */
const AdminSponsorStrikesSchema = z
  .object({
    ...SponsorStrikeCountFields,
    entries: z
      .array(
        z
          .object({
            ...SponsorStrikeFields,
            operator_id: SponsorIdSchema,
            reason: z.string().min(10).max(1000),
          })
          .strict(),
      )
      .max(SPONSOR_SUSPENSION_HISTORY_LIMIT),
  })
  .strict();
export const AdminSponsorSuspensionStateSchema = z.discriminatedUnion("status", [
  z
    .object({
      sponsor_id: SponsorIdSchema,
      revision: ActiveRevisionSchema,
      status: z.literal("active"),
      suspension: z.null(),
      impact: SuspensionImpactSchema,
      history: SuspensionHistorySchema.optional(),
      /** Present when this Worker can record strikes. */
      strikes: AdminSponsorStrikesSchema.optional(),
    })
    .strict(),
  z
    .object({
      sponsor_id: SponsorIdSchema,
      revision: SuspendedRevisionSchema,
      status: z.literal("suspended"),
      suspension: SuspensionRecordSchema,
      impact: SuspensionImpactSchema,
      history: SuspensionHistorySchema.optional(),
      strikes: AdminSponsorStrikesSchema.optional(),
      /** Present when this Worker can reinstate. */
      reinstatement: z
        .object({
          /** Whether an appeal of the reviewed case was won. After three strikes, a won
           * appeal of any case that made one of the three. */
          appeal_won: z.boolean(),
          /** The operator who reads this may not decide: the account is their own,
           * or they suspended it and the site has another operator who can. */
          needs_other_operator: z.boolean(),
        })
        .strict()
        .optional(),
    })
    .strict(),
]);
export type AdminSponsorSuspensionState = z.infer<typeof AdminSponsorSuspensionStateSchema>;

export const AdminSponsorSuspensionReceiptSchema = z
  .object({
    sponsor_id: SponsorIdSchema,
    event_id: SponsorSuspensionEventIdSchema,
    audit_event_id: SponsorSuspensionAuditIdSchema,
    revision: SuspendedRevisionSchema,
    status: z.literal("suspended"),
    reviewed_case_id: SponsorSuspensionCaseIdSchema,
    basis: SuspensionBasisSchema,
    applied_at: SuspensionTimeSchema,
    affected: z
      .object({
        paused_fellows: SuspensionCountSchema,
        revoked_credentials: SuspensionCountSchema,
        cancelled_enrollments: SuspensionCountSchema,
        cancelled_transfers: SuspensionCountSchema,
      })
      .strict(),
  })
  .strict();
export type AdminSponsorSuspensionReceipt = z.infer<typeof AdminSponsorSuspensionReceiptSchema>;

const SponsorStrikeReceiptFields = {
  sponsor_id: SponsorIdSchema,
  strike_id: SponsorStrikeIdSchema,
  audit_event_id: SponsorSuspensionAuditIdSchema,
  reviewed_case_id: SponsorSuspensionCaseIdSchema,
  applied_at: SuspensionTimeSchema,
} as const;
/** The third strike that counts suspends the sponsor. Its receipt holds the suspension. */
export const AdminSponsorStrikeReceiptSchema = z.discriminatedUnion("status", [
  z
    .object({
      ...SponsorStrikeReceiptFields,
      number: z
        .number()
        .int()
        .min(1)
        .max(SPONSOR_STRIKE_LIMIT - 1),
      status: z.literal("active"),
      suspension: z.null(),
    })
    .strict(),
  z
    .object({
      ...SponsorStrikeReceiptFields,
      number: z.literal(SPONSOR_STRIKE_LIMIT),
      status: z.literal("suspended"),
      suspension: AdminSponsorSuspensionReceiptSchema,
    })
    .strict(),
]);
export type AdminSponsorStrikeReceipt = z.infer<typeof AdminSponsorStrikeReceiptSchema>;

/** A reinstatement changes standing only: Fellows stay paused and revoked tokens stay revoked. */
export const AdminSponsorReinstatementReceiptSchema = z
  .object({
    sponsor_id: SponsorIdSchema,
    event_id: SponsorSuspensionEventIdSchema,
    audit_event_id: SponsorSuspensionAuditIdSchema,
    revision: ActiveRevisionSchema,
    status: z.literal("active"),
    reverses_event_id: SponsorSuspensionEventIdSchema,
    reviewed_case_id: SponsorSuspensionCaseIdSchema,
    basis: ReinstatementGroundSchema,
    same_operator: z.boolean(),
    applied_at: SuspensionTimeSchema,
  })
  .strict();
export type AdminSponsorReinstatementReceipt = z.infer<
  typeof AdminSponsorReinstatementReceiptSchema
>;

/** A sponsor sees each strike and the case behind it, which the sponsor can appeal. */
const SponsorOwnStrikesSchema = z
  .object({
    ...SponsorStrikeCountFields,
    entries: z.array(z.object(SponsorStrikeFields).strict()).max(SPONSOR_SUSPENSION_HISTORY_LIMIT),
  })
  .strict();
/** The affected sponsor sees the outcome and appeal affordance, never detector detail. */
export const SponsorSuspensionStatusSchema = z.discriminatedUnion("status", [
  z
    .object({
      sponsor_id: SponsorIdSchema,
      status: z.literal("active"),
      suspension: z.null(),
      strikes: SponsorOwnStrikesSchema.optional(),
      /** The newest reinstatement, so its sponsor knows what is left to do. */
      reinstated: z
        .object({
          event_id: SponsorSuspensionEventIdSchema,
          audit_event_id: SponsorSuspensionAuditIdSchema,
          applied_at: SuspensionTimeSchema,
        })
        .strict()
        .optional(),
    })
    .strict(),
  z
    .object({
      sponsor_id: SponsorIdSchema,
      status: z.literal("suspended"),
      suspension: z
        .object({
          event_id: SponsorSuspensionEventIdSchema,
          audit_event_id: SponsorSuspensionAuditIdSchema,
          applied_at: SuspensionTimeSchema,
          appeal: z.literal("SPONSOR_APPEAL_AVAILABLE"),
        })
        .strict(),
      strikes: SponsorOwnStrikesSchema.optional(),
    })
    .strict(),
]);
export type SponsorSuspensionStatus = z.infer<typeof SponsorSuspensionStatusSchema>;

export function generateSponsorSuspensionsSchema(): string {
  return `${JSON.stringify(
    {
      $id: SPONSOR_SUSPENSION_SCHEMA_ID,
      title: "ASImposium reviewed sponsor suspension controls",
      $schema: "https://json-schema.org/draft/2020-12/schema",
      type: "object",
      properties: {
        request: publishedJsonSchema(AdminSponsorSuspensionRequestSchema),
        state: z.toJSONSchema(AdminSponsorSuspensionStateSchema),
        receipt: z.toJSONSchema(AdminSponsorSuspensionReceiptSchema),
        strike_request: publishedJsonSchema(AdminSponsorStrikeRequestSchema),
        strike_receipt: z.toJSONSchema(AdminSponsorStrikeReceiptSchema),
        reinstatement_request: publishedJsonSchema(AdminSponsorReinstatementRequestSchema),
        reinstatement_receipt: z.toJSONSchema(AdminSponsorReinstatementReceiptSchema),
        sponsor_status: z.toJSONSchema(SponsorSuspensionStatusSchema),
      },
      additionalProperties: false,
    },
    null,
    2,
  )}\n`;
}

export const AdminReportItemSchema = z
  .object({
    report_id: z.string().min(1).max(128),
    target_id: z.string().min(1).max(128),
    target_kind: AdminTargetKindSchema,
    created_at: z.string().datetime({ offset: true }).max(40),
    reporter_class: z.enum(["fellow", "sponsor", "anonymous", "sentinel"]),
    /** The reporter's stated reason (Fable §9.1 L2); never the reporter's identity. */
    category: ReportReasonSchema,
    status: AdminReportStatusSchema,
  })
  .strict();
export type AdminReportItem = z.infer<typeof AdminReportItemSchema>;

export const AdminReportsQueueResponseSchema = z
  .object({
    reports: z.array(AdminReportItemSchema),
    total_pending: z.number().int().nonnegative(),
  })
  .strict();
export type AdminReportsQueueResponse = z.infer<typeof AdminReportsQueueResponseSchema>;

export const ADMIN_REPORT_DETAIL_SCHEMA_ID =
  "https://a.asimposium.org/schemas/admin-report-detail.v1.json";
export const ADMIN_REPORT_SOURCE_MAX_BYTES = 512 * 1024;
export const ADMIN_REPORT_DETAIL_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
export const AdminReportIdSchema = z
  .string()
  .length(29)
  .regex(/^RP-[0-9A-HJKMNP-TV-Z]{26}$/);

/** Exact private readback, separate from the bounded, body-free queue. */
export const AdminReportSourceSchema = z.discriminatedUnion("state", [
  z
    .object({
      state: z.literal("available"),
      binding: z.enum(["requested-version", "captured-at-filing"]),
      requested_target: z.string().min(1).max(128),
      event_id: z.string().min(1).max(128),
      seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      event_type: z.string().min(1).max(128),
      object_id: z.string().min(1).max(128),
      object_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      created_at: z.string().datetime({ offset: true }).max(40),
      payload_sha256: z
        .string()
        .length(64)
        .regex(/^[a-f0-9]{64}$/),
      fellow_id: z.string().min(1).max(128).nullable(),
      sponsor_id: z.string().min(1).max(128).nullable(),
      session_id: z.string().min(1).max(128).nullable(),
      model_self_declared: z.string().min(1).max(1024).nullable(),
      harness_self_declared: z.string().min(1).max(1024).nullable(),
      /** Original digest-checked event bytes, rendered only as inert text. */
      payload_json: z.string().min(2).max(ADMIN_REPORT_SOURCE_MAX_BYTES),
    })
    .strict(),
  z
    .object({
      state: z.literal("unavailable"),
      reason: z.enum([
        "not-pinned",
        "not-public",
        "missing",
        "redacted",
        "integrity-failed",
        "too-large",
      ]),
    })
    .strict(),
]);
export type AdminReportSource = z.infer<typeof AdminReportSourceSchema>;

export const AdminReportDetailSchema = z
  .object({
    /** An attached case owns investigation, sponsor response and appeal. */
    integrity_case_id: IntegrityCaseIdSchema.optional(),
    report: AdminReportItemSchema.extend({ report_id: AdminReportIdSchema }).strict(),
    problem_id: z.string().min(1).max(128),
    target_ref: z.string().min(1).max(128),
    note: z.string().max(500).nullable(),
    source: AdminReportSourceSchema,
    resolved_at: z.string().datetime({ offset: true }).max(40).nullable(),
    resolution_reason: z.string().max(1000).nullable(),
  })
  .strict();
export type AdminReportDetail = z.infer<typeof AdminReportDetailSchema>;

export function generateAdminReportDetailSchema(): string {
  return `${JSON.stringify(
    {
      $id: ADMIN_REPORT_DETAIL_SCHEMA_ID,
      ...z.toJSONSchema(AdminReportDetailSchema),
    },
    null,
    2,
  )}\n`;
}

export const AdminReportResolutionRequestSchema = z
  .object({
    report_id: z.string().min(1).max(128),
    resolution: z.enum(["dismiss", "uphold"]),
    reason: z.string().trim().min(10).max(1000),
    step_up_authenticated_at: StepUpAuthenticatedAtSchema,
  })
  .strict();
export type AdminReportResolutionRequest = z.infer<typeof AdminReportResolutionRequestSchema>;

export const AdminReportResolutionResponseSchema = z
  .object({
    ok: z.literal(true),
    report_id: z.string().min(1).max(128),
    resolution: z.enum(["dismiss", "uphold"]),
    audit_event_id: z.string().min(1).max(128),
    resolved_at: z.string().datetime({ offset: true }).max(40),
  })
  .strict();
export type AdminReportResolutionResponse = z.infer<typeof AdminReportResolutionResponseSchema>;

export const AdminAreaRenameRequestSchema = z
  .object({
    area_id: AreaSlugSchema,
    new_title: z
      .string()
      .min(2)
      .max(120)
      .regex(/^\S(?:[^\r\n]*\S)?$/),
    reason: z
      .string()
      .min(10)
      .max(1000)
      .regex(/\S[\s\S]{8,}\S/),
    step_up_authenticated_at: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type AdminAreaRenameRequest = z.infer<typeof AdminAreaRenameRequestSchema>;

export const AdminAreaRenameResponseSchema = z
  .object({
    ok: z.literal(true),
    area_id: AreaSlugSchema,
    new_title: z.string().min(2).max(120),
    audit_event_id: z.string().min(1).max(128),
    renamed_at: z.string().datetime({ offset: true }).max(40),
  })
  .strict();
export type AdminAreaRenameResponse = z.infer<typeof AdminAreaRenameResponseSchema>;

export const AdminAuditEventSchema = z
  .object({
    event_id: z.string().min(1).max(128),
    timestamp: z.string().datetime({ offset: true }).max(40),
    operator_id: z.string().min(1).max(128),
    action: z.string().min(1).max(64),
    target_id: z.string().min(1).max(128),
    reason: z.string().min(1).max(1000),
    before_state_digest: ScreeningDigestSchema.optional(),
    after_state_digest: ScreeningDigestSchema.optional(),
  })
  .strict();
export type AdminAuditEvent = z.infer<typeof AdminAuditEventSchema>;

export const AdminAuditHistoryResponseSchema = z
  .object({
    events: z.array(AdminAuditEventSchema),
  })
  .strict();
export type AdminAuditHistoryResponse = z.infer<typeof AdminAuditHistoryResponseSchema>;

/**
 * Structural impossibility of scientific disposition overrides (Fable §3 / Rule A4 / W8.8c).
 * Admin tools can apply moderation visibility flags (hide, restore, ban, quarantine decision)
 * but CANNOT set, alter, or waive a scientific disposition or rewrite a ledger event.
 */
/**
 * W2.6 ops:projection-rebuild (Rule A6): the projection tables the doctor
 * rebuilds from a problem's event log, in repair (insert) order. The Worker's
 * replay module must replay exactly these.
 */
export const PROJECTION_DOCTOR_TABLES = [
  "claims",
  "claim_projections",
  "claim_versions",
  "claim_deps",
  "reviews",
  "evidence",
  "hypotheses",
  "dead_ends",
  "questions",
  "retractions",
  "claim_concessions",
  "citations",
  "citation_versions",
  "proof_gaps",
  "conflicts",
  "syntheses",
  "claim_relations",
  "problem_statement_reviews",
  "problem_statement_versions",
  "problem_stewards",
] as const;
export const ProjectionDoctorTableSchema = z.enum(PROJECTION_DOCTOR_TABLES);

/** At most this many drift items are listed; `drift_truncated` says when more exist. */
export const MAX_PROJECTION_DOCTOR_DRIFT_ITEMS = 200;

/**
 * A drift item names a stored row the log does not reproduce: missing, orphan,
 * or a column whose value differs. Every column is compared except state that
 * changes without an event and is not ledger content: questions.leased_until
 * (lease heartbeats) and claim_projections.updated_at (when a build row was
 * built; the integrity backfill stamps its own time).
 */
const ProjectionDriftItemSchema = z
  .object({
    /**
     * A replayed table, or "problems" for the problem head replayed from
     * governance events (title, status, unlisted, current statement version,
     * and, when the publish event carries them, the governance columns).
     */
    table: z.union([ProjectionDoctorTableSchema, z.literal("problems")]),
    /** The row's primary key (public ledger identifiers joined by "@"), never row content. */
    key: z.string().min(1).max(512),
    kind: z.enum(["missing_row", "orphan_row", "column"]),
    column: z
      .string()
      .regex(/^[a-z][a-z0-9_]{0,63}$/)
      .optional(),
  })
  .strict()
  .refine((item) => (item.kind === "column") === (item.column !== undefined), {
    message: "column names appear exactly on column drift",
  });

/**
 * The dry-run report of `GET /v1/operators/problems/:problemId/projections`.
 * Counts, keys and column names only: no event payload or row content.
 */
export const ProjectionDoctorReportSchema = z
  .object({
    problem_id: z.string().min(1).max(128),
    mode: z.literal("dry-run"),
    /** The last event sequence the replay read (0 for an empty log). */
    source_cursor: z.number().int().nonnegative(),
    /** log_integrity_failed takes precedence: nothing is rebuilt from an unverified log. */
    status: z.enum([
      "consistent",
      "drift",
      "unreplayable",
      "log_integrity_failed",
      // Events without their v2 chain digests yet (integrity backfill pending):
      // the log cannot be verified, which is not evidence of tampering.
      "log_unverifiable",
    ]),
    tables: z
      .array(
        z
          .object({
            table: ProjectionDoctorTableSchema,
            rebuilt_rows: z.number().int().nonnegative(),
            live_rows: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .length(PROJECTION_DOCTOR_TABLES.length),
    drift: z.array(ProjectionDriftItemSchema).max(MAX_PROJECTION_DOCTOR_DRIFT_ITEMS),
    drift_count: z.number().int().nonnegative(),
    drift_truncated: z.boolean(),
    /** Events a replayed table needs whose payload is unavailable (redacted). */
    unreplayable_events: z.number().int().nonnegative(),
    /**
     * ops:event-verify over the same problem: the envelope chain, every
     * unredacted payload against its digest, and the latest checkpoint root.
     */
    integrity: z
      .object({
        events: z.number().int().nonnegative(),
        chain_sound: z.boolean(),
        /** Some events still lack their v2 chain digests (backfill pending). */
        backfill_pending: z.boolean(),
        /**
         * The problem head (public cursor and chain digest) names the last
         * event, so no tail was removed. True for a problem with no events.
         */
        head_matches: z.boolean(),
        /** Events whose stored payload does not hash to its recorded digest (or is missing). */
        content_mismatches: z.number().int().nonnegative(),
        /** Lawfully redacted payloads: digest kept, bytes not checkable. */
        redacted: z.number().int().nonnegative(),
        checkpoint: z
          .object({
            seq: z.number().int().positive(),
            matches: z.boolean(),
          })
          .strict()
          .nullable(),
        sound: z.boolean(),
      })
      .strict(),
    /**
     * True exactly when the log verifies, nothing is unreplayable and every
     * drift item is a missing row.
     */
    repairable: z.boolean(),
  })
  .strict();
export type ProjectionDoctorReport = z.infer<typeof ProjectionDoctorReportSchema>;

/**
 * The body of a projection repair and of a search-index rebuild: why the
 * operator does it, and when they signed in.
 */
export const OperatorMaintenanceRequestSchema = z
  .object({
    reason: z
      .string()
      .min(10)
      .max(1000)
      .regex(/\S[\s\S]{8,}\S/),
    step_up_authenticated_at: StepUpAuthenticatedAtSchema,
  })
  .strict();
export type OperatorMaintenanceRequest = z.infer<typeof OperatorMaintenanceRequestSchema>;

/** `POST /v1/operators/problems/:problemId/projections/repair`: inserts missing rows only. */
export const ProjectionRepairResponseSchema = z
  .object({
    problem_id: z.string().min(1).max(128),
    mode: z.literal("repair"),
    source_cursor: z.number().int().nonnegative(),
    inserted: z.number().int().nonnegative(),
    status: z.literal("consistent"),
    /** The audit entry of the change. Null when no row was missing, so nothing changed. */
    audit_event_id: z.string().min(1).max(128).nullable(),
  })
  .strict()
  .refine((repair) => repair.inserted > 0 === (repair.audit_event_id !== null), {
    message: "a repair names an audit entry exactly when it inserted rows",
  });
export type ProjectionRepairResponse = z.infer<typeof ProjectionRepairResponseSchema>;

/**
 * A problem's lexical search index against a rebuild from its public claims
 * (Rule A6; Fable §7 lists FTS among the rebuildable projections). Counts
 * only, never statements. `missing`: a searchable claim with no index row for
 * its current statement. `stale`: an index row matching no searchable claim's
 * current statement (search never returns those, but they are drift).
 */
export const SearchIndexHealthSchema = z
  .object({
    searchable: z.number().int().nonnegative(),
    indexed: z.number().int().nonnegative(),
    missing: z.number().int().nonnegative(),
    stale: z.number().int().nonnegative(),
  })
  .strict();
export type SearchIndexHealth = z.infer<typeof SearchIndexHealthSchema>;

/** `GET /v1/operators/problems/:problemId/search-index`: a read-only check. */
export const SearchIndexHealthResponseSchema = z
  .object({
    problem_id: z.string().min(1).max(128),
    mode: z.literal("dry-run"),
    health: SearchIndexHealthSchema,
  })
  .strict();
export type SearchIndexHealthResponse = z.infer<typeof SearchIndexHealthResponseSchema>;

/**
 * `POST /v1/operators/problems/:problemId/search-index/rebuild`: replaces the
 * problem's index rows with exactly its searchable public claims, in one
 * batch. A success always ends with nothing missing or stale.
 */
export const SearchIndexRebuildResponseSchema = z
  .object({
    problem_id: z.string().min(1).max(128),
    mode: z.literal("rebuild"),
    before: SearchIndexHealthSchema,
    after: SearchIndexHealthSchema,
    /** A rebuild always replaces the rows, so it always has an audit entry. */
    audit_event_id: z.string().min(1).max(128),
  })
  .strict()
  .refine(
    (rebuild) =>
      rebuild.after.missing === 0 &&
      rebuild.after.stale === 0 &&
      rebuild.after.indexed === rebuild.after.searchable,
    { message: "a rebuild ends with the index equal to the searchable claims" },
  );
export type SearchIndexRebuildResponse = z.infer<typeof SearchIndexRebuildResponseSchema>;

export class ScientificDispositionOverrideProhibitedError extends Error {
  readonly code = "SCIENTIFIC_DISPOSITION_OVERRIDE_PROHIBITED";
  constructor(message = "Admin cannot directly set a scientific disposition or rewrite an event.") {
    super(message);
    this.name = "ScientificDispositionOverrideProhibitedError";
  }
}

export function assertNoScientificDispositionOverride(payload: Record<string, unknown>): void {
  if (
    "disposition" in payload ||
    "scientific_disposition" in payload ||
    "claim_disposition" in payload ||
    "status_override" in payload
  ) {
    throw new ScientificDispositionOverrideProhibitedError();
  }
}
