import {
  AdminAreaRenameRequestSchema,
  AdminContentControlRequestSchema,
  AdminContentRemovalRequestSchema,
  AdminQuarantineDecisionRequestSchema,
  AdminReportResolutionRequestSchema,
  AdminSponsorReinstatementRequestSchema,
  AdminSponsorStrikeRequestSchema,
  AdminSponsorSuspensionRequestSchema,
  ExternalExpertReviewCreateRequestSchema,
  ExternalExpertReviewRevokeRequestSchema,
  OperatorFellowCapOverrideRequestSchema,
  OperatorMaintenanceRequestSchema,
  ProblemSlowModeRequestSchema,
  STEP_UP_CLOCK_SKEW_SECONDS,
  STEP_UP_NO_CLOCK_SKEW,
  type StepUpClockSkew,
} from "@asimposium/contracts";
import { ScreeningAppealDecisionSchema } from "@asimposium/contracts/appeals";
import {
  IntegrityCaseOpenRequestSchema,
  IntegrityCaseResolveRequestSchema,
} from "@asimposium/contracts/integrity-cases";
import type { ZodType } from "zod";

/**
 * Every Worker route with which an operator changes something (ejsx.9), and
 * what each one owes: a recent sign-in, a stated reason and an audit row.
 *
 * operator-route-table.test.ts compares this list with the mounted routes and
 * their contracts. operator-step-up-real-bindings.mjs sends each entry to a
 * real Worker with an old sign-in, without a reason, and in good order.
 */
export interface OperatorRoute {
  readonly path: string;
  readonly action: string;
  readonly schema: ZodType;
  readonly signIn: "step_up_authenticated_at" | "auth_issued_at";
  /** How much older than fifteen minutes, or newer than now, a sign-in may be. */
  readonly clockSkew: StepUpClockSkew;
  readonly reason: "reason" | "summary" | "rationale";
  readonly audit: { readonly table: string; readonly proof: string };
  /** These routes sign the path they are sent to; the others sign its template. */
  readonly signsPath?: true;
  /** A well-formed body about something that does not exist, without the sign-in time. */
  readonly body: Readonly<Record<string, unknown>>;
  /** The code for a malformed body, where it is not SCHEMA_INVALID. */
  readonly refusal?: string;
}

const OPERATOR_AUDIT = "operator_audit";
const REASON = "The lane checks this operator route.";
const ULID = "0".repeat(26);

const BOUNDARY = {
  verified: ["Nothing; this record is refused."],
  mechanisms: ["None."],
  independence_tiers: ["None."],
  remaining_external_validation: ["All of it."],
};

export const OPERATOR_ROUTES: readonly OperatorRoute[] = [
  {
    path: "/v1/operators/sponsors/:sponsorId/suspension",
    action: "operator.sponsor.suspension.suspend",
    schema: AdminSponsorSuspensionRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "moderation" },
    body: {
      sponsor_id: "usr_step_up_absent",
      expected_revision: 0,
      reviewed_case_id: `QC-${ULID}`,
      basis: "egregious-reviewed-case",
      reason: REASON,
    },
  },
  {
    path: "/v1/operators/sponsors/:sponsorId/strikes",
    action: "operator.sponsor.strike.record",
    schema: AdminSponsorStrikeRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "sponsor-reinstatement" },
    body: {
      sponsor_id: "usr_step_up_absent",
      expected_strikes: 0,
      reviewed_case_id: `QC-${ULID}`,
      reason: REASON,
    },
  },
  {
    path: "/v1/operators/sponsors/:sponsorId/reinstatement",
    action: "operator.sponsor.suspension.reinstate",
    schema: AdminSponsorReinstatementRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "sponsor-reinstatement" },
    body: {
      sponsor_id: "usr_step_up_absent",
      expected_revision: 1,
      suspension_event_id: `SS-${ULID}`,
      basis: "stated-error",
      reason: REASON,
    },
  },
  {
    path: "/v1/operators/problems/:problemId/slow-mode",
    action: "operator.problem.slow-mode.set",
    schema: ProblemSlowModeRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "slow-mode" },
    body: { action: "clear", problem_id: "P-ABSENT", expected_revision: 9, reason: REASON },
  },
  {
    path: "/v1/operators/fellow-cap",
    action: "operator.fellow-cap.override",
    schema: OperatorFellowCapOverrideRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_CLOCK_SKEW_SECONDS,
    reason: "reason",
    audit: { table: "sponsor_fellow_cap_audit_events", proof: "operator-step-up" },
    body: {
      sponsor_id: "usr_step_up_absent",
      expected_active_fellow_limit: 5,
      expected_sponsor_seq: 0,
      active_fellow_limit: 6,
      reason: REASON,
      confirm: "override-fellow-cap",
    },
    refusal: "OPERATOR_FELLOW_CAP_BODY_INVALID",
  },
  {
    path: "/v1/operators/quarantine/decision",
    action: "operator.quarantine.decide",
    schema: AdminQuarantineDecisionRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "operator-step-up" },
    body: { case_id: `QC-${ULID}`, decision: "release", reason: REASON },
  },
  {
    path: "/v1/operators/reports/resolution",
    action: "operator.reports.resolve",
    schema: AdminReportResolutionRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "operator-step-up" },
    body: { report_id: `RP-${ULID}`, resolution: "dismiss", reason: REASON },
  },
  {
    path: "/v1/operators/content-control",
    action: "operator.content.control",
    schema: AdminContentControlRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "operator-step-up" },
    body: { target_id: "P-ABSENT", target_kind: "problem", action: "hide", reason: REASON },
  },
  {
    path: "/v1/operators/content-removal",
    action: "operator.content.remove",
    schema: AdminContentRemovalRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "content-removal" },
    body: {
      target_id: "P-ABSENT",
      confirm_target_id: "P-ABSENT",
      target_kind: "problem",
      category: "privacy",
      reason: REASON,
    },
  },
  {
    path: "/v1/operators/areas/rename",
    action: "operator.area.rename",
    schema: AdminAreaRenameRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "area-discovery" },
    body: { area_id: "other-absent-step-up", new_title: "Absent area", reason: REASON },
  },
  {
    path: "/v1/operators/problems/:problemId/projections/repair",
    action: "operator.projections.repair",
    schema: OperatorMaintenanceRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "projection-doctor" },
    body: { reason: REASON },
  },
  {
    path: "/v1/operators/problems/:problemId/search-index/rebuild",
    action: "operator.search-index.rebuild",
    schema: OperatorMaintenanceRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "projection-doctor" },
    body: { reason: REASON },
  },
  {
    path: "/v1/operators/screening-appeals/decision",
    action: "operator.screening-appeals.decide",
    schema: ScreeningAppealDecisionSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "screening-appeals" },
    body: { appeal_id: `AP-${ULID}`, decision: "uphold", reason: REASON },
  },
  {
    path: "/v1/operators/integrity/cases/open",
    action: "operator.integrity.cases.open",
    schema: IntegrityCaseOpenRequestSchema,
    signIn: "auth_issued_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "summary",
    audit: { table: OPERATOR_AUDIT, proof: "integrity-cases" },
    body: {
      report_id: `RP-${ULID}`,
      concern: "plagiarism",
      summary: REASON,
      conflict_declaration: "no-conflict",
      public_notice: false,
    },
  },
  {
    path: "/v1/operators/integrity/cases/resolve",
    action: "operator.integrity.cases.resolve",
    schema: IntegrityCaseResolveRequestSchema,
    signIn: "auth_issued_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "rationale",
    audit: { table: OPERATOR_AUDIT, proof: "integrity-cases" },
    body: {
      case_id: `IC-${ULID}`,
      expected_revision: 1,
      outcome: "unsubstantiated",
      rationale: REASON,
      correction_refs: [],
      conflict_declaration: "no-conflict",
    },
  },
  {
    path: "/v1/operators/problems/:id/external-expert-reviews",
    signsPath: true,
    action: "operator.external-expert-reviews.create",
    schema: ExternalExpertReviewCreateRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "operator-step-up" },
    body: {
      claim_id: "C-1",
      claim_version: 1,
      reviewer: {
        name: "Absent reviewer",
        affiliation: "Step-up lane",
        identifier: "https://example.org/absent-reviewer",
      },
      attestation_locator: "https://example.org/absent-attestation",
      attestation_sha256: "a".repeat(64),
      verdict: "withheld",
      reviewed_at: "2026-12-01T00:00:00.000Z",
      no_claim_boundary: BOUNDARY,
      reason: REASON,
    },
  },
  {
    path: "/v1/operators/problems/:id/external-expert-reviews/revoke",
    signsPath: true,
    action: "operator.external-expert-reviews.revoke",
    schema: ExternalExpertReviewRevokeRequestSchema,
    signIn: "step_up_authenticated_at",
    clockSkew: STEP_UP_NO_CLOCK_SKEW,
    reason: "reason",
    audit: { table: OPERATOR_AUDIT, proof: "operator-step-up" },
    body: { review_record_id: `EER-${ULID}`, reason: "recorded-in-error" },
  },
];

/** Operator requests that only read, although they are POSTs. */
export const OPERATOR_POST_READS: readonly string[] = [
  "/v1/operators/integrity/cases/query",
  "/v1/operators/integrity/cases/read",
];
