/**
 * Operator moderation controls (Fable §8.1 /admin, §9.1, §14.3): the durable
 * implementations behind the signed-operator routes the Agora console calls.
 * Every mutation records an operator_audit row and a public moderation-log
 * entry in the same transaction; none touches a scientific disposition or an
 * event envelope. The enrollment router authenticates the operator and parses
 * the body; these functions own the store and the response shapes.
 */

import {
  ADMIN_TARGET_KINDS,
  type AdminAuditEvent,
  AdminAuditHistoryResponseSchema,
  type AdminContentControlRequest,
  AdminContentControlResponseSchema,
  AdminLaterScreeningSchema,
  type AdminQuarantineCaseDetail,
  AdminQuarantineCaseDetailSchema,
  type AdminQuarantineDecisionRequest,
  AdminQuarantineDecisionResponseSchema,
  type AdminQuarantineItem,
  AdminQuarantineItemSchema,
  AdminQuarantineQueueResponseSchema,
  type AdminReportResolutionRequest,
  AdminReportResolutionResponseSchema,
  AdminReportsQueueResponseSchema,
  parseModerationControlTarget,
  ReportReasonSchema,
  SCREENING_DECISION_PATHS,
  SCREENING_PROVIDER_STATUSES,
  ScreeningCoarseCategorySchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import type { NotificationConfig } from "../email/transactional-email.ts";
import { validatedProblem } from "../http/envelope";
import {
  screeningContextUnavailableProblem,
  storedPublicationContextIsVisible,
} from "../screening/publication-context";
import {
  type OperatorCommand,
  operatorSignInRefusal,
  runOperatorCommand,
} from "./operator-command.ts";
import { operatorReportAccess } from "./report-detail.ts";
import {
  applyOperatorControl,
  decideScreeningCase,
  getScreeningCase,
  listOperatorAudit,
  listPendingCases,
  listPendingReports,
  resolveReport,
  type ScreeningCaseRow,
} from "./store";
import { moderationTargetGuard, resolveModerationTarget } from "./target.ts";

const SCREENING_SCHEMA = "https://a.asimposium.org/schemas/screening.v1.json";
const HEX64 = /^[a-f0-9]{64}$/;

function privateJson(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": "private, no-store",
    },
  });
}

function notFound(example: Record<string, unknown>): Response {
  const response = validatedProblem({
    status: 404,
    code: "MODERATION_TARGET_NOT_FOUND",
    title: "No such moderation target",
    detail:
      "No case, report, problem or supported public object matches this id. Nothing was changed.",
    fixHint:
      "Use an id from the operator queue or a public face. Content controls address a published problem P-… or a supported whole scientific object P-…/object-id matching its kind. Omit @version suffixes; ambiguous or unpublished identities cannot be controlled.",
    rule: "A5",
    extensions: { schema: SCREENING_SCHEMA, example },
  });
  response.headers.set("cache-control", "private, no-store");
  return response;
}

function stateConflict(detail: string, example: Record<string, unknown>): Response {
  const response = validatedProblem({
    status: 409,
    code: "MODERATION_STATE_CONFLICT",
    title: "This moderation item is not in the state the action needs",
    detail,
    fixHint: "Refetch the queue; decided items are records and are never decided twice.",
    rule: "A5",
    extensions: { schema: SCREENING_SCHEMA, example, suggested_action: "refetch_and_reapply" },
  });
  response.headers.set("cache-control", "private, no-store");
  return response;
}

function oneOf<T extends string>(values: readonly T[], value: string, fallback: T): T {
  return (values as readonly string[]).includes(value) ? (value as T) : fallback;
}

/** What the screen itself said. This plane is the only one that shows it. */
function screenRecord(
  row: ScreeningCaseRow,
): Pick<AdminQuarantineItem, "category_score_bands" | "later_screening"> {
  const later = row.later_screening_json == null ? undefined : JSON.parse(row.later_screening_json);
  return {
    ...(row.category_score_bands == null
      ? {}
      : { category_score_bands: JSON.parse(row.category_score_bands) }),
    ...(later === undefined
      ? {}
      : {
          later_screening: AdminLaterScreeningSchema.parse({
            observed_at: later.observed_at,
            verdict: later.verdict,
            coarse_category: later.coarse_category,
            same_context: later.context_digest === row.context_digest,
            category_score_bands: later.category_score_bands,
          }),
        }),
  };
}

function queueItem(row: ScreeningCaseRow): AdminQuarantineItem {
  const category = ScreeningCoarseCategorySchema.safeParse(row.coarse_category);
  const item: AdminQuarantineItem = {
    id: row.case_id,
    target_id: `${row.problem_id}/${row.route}`.slice(0, 128),
    created_at: row.created_at,
    coarse_category: category.success ? category.data : "provider-unavailable",
    decision_path: oneOf(SCREENING_DECISION_PATHS, row.decision_path, "provider-error-fail-closed"),
    provider_status: oneOf(SCREENING_PROVIDER_STATUSES, row.provider_status, "error"),
    input_digest: row.input_digest,
    context_frontier_digest: row.context_digest,
    model_version: row.model_version,
    policy_version: row.policy_version,
    configuration_digest: row.configuration_digest,
    reviewer_state: "pending-operator-review",
    appeal_status: "none",
    ...screenRecord(row),
  };
  if (
    row.route === "artifact-publications" &&
    row.decision_path === "artifact-screening-interrupted"
  )
    return AdminQuarantineItemSchema.parse({
      ...item,
      coarse_category: row.coarse_category,
      decision_path: row.decision_path,
      provider_status: row.provider_status,
    });
  return item;
}

export async function operatorQuarantineQueue(db: D1Database): Promise<Response> {
  const { rows, totalPending } = await listPendingCases(db);
  return privateJson(
    AdminQuarantineQueueResponseSchema.parse({
      items: rows.map(queueItem),
      total_pending: totalPending,
    }),
  );
}

export async function operatorQuarantineCase(db: D1Database, caseId: string): Promise<Response> {
  const row = /^QC-[0-9A-HJKMNP-TV-Z]{26}$/.test(caseId)
    ? await getScreeningCase(db, caseId)
    : undefined;
  if (row === undefined) return notFound({ case_id: "QC-0123456789ABCDEFGHJKMNPQRS" });
  let candidate: AdminQuarantineCaseDetail["candidate"];
  if (row.contextual_input_json) {
    const input = JSON.parse(row.contextual_input_json);
    candidate = { ...input.current_candidate, context: input.context };
  } else candidate = JSON.parse(row.candidate_json);
  candidate = AdminQuarantineCaseDetailSchema.shape.candidate.parse(candidate);
  if (
    candidate.context !== undefined &&
    !(await storedPublicationContextIsVisible(db, candidate.context))
  )
    return screeningContextUnavailableProblem();
  return privateJson(
    AdminQuarantineCaseDetailSchema.parse({
      item: queueItem(row),
      problem_id: row.problem_id,
      route: row.route,
      fellow_id: row.fellow_id,
      sponsor_id: row.sponsor_id,
      outcome: row.outcome,
      state: row.state,
      candidate,
      decided_at: row.decided_at,
      decision_reason: row.decision_reason,
    }),
  );
}

export async function operatorQuarantineDecision(
  db: D1Database,
  operatorId: string,
  signed: AdminQuarantineDecisionRequest,
  idempotencyKey: string,
  notifications?: NotificationConfig,
): Promise<Response> {
  // A new sign-in must not turn an exact retry into a different decision.
  const { step_up_authenticated_at: signedInAt, ...request } = signed;
  const stale = operatorSignInRefusal(signedInAt);
  if (stale !== undefined) return stale;
  return runOperatorCommand(
    db,
    {
      operatorId,
      key: idempotencyKey,
      operation: "quarantine",
      request,
      parseReceipt: (value) => AdminQuarantineDecisionResponseSchema.parse(value),
      receipt: (auditEventId, decidedAt) =>
        AdminQuarantineDecisionResponseSchema.parse({
          ok: true,
          case_id: request.case_id,
          decision: request.decision,
          audit_event_id: auditEventId,
          decided_at: decidedAt,
        }),
    },
    async (command) => {
      const result = await decideScreeningCase(
        db,
        operatorId,
        {
          caseId: request.case_id,
          decision: request.decision,
          reason: request.reason,
        },
        command,
        notifications,
      );
      if (!result.ok) {
        if (result.reason === "reviewer") {
          const refusal = validatedProblem({
            status: 403,
            code: "MODERATION_STATE_CONFLICT",
            title: "Independent review required",
            detail: "An affected sponsor cannot decide this case. The hold remains in place.",
            fixHint: "Leave the case in the queue for a different operator to review.",
            rule: "A5",
            extensions: {
              schema: SCREENING_SCHEMA,
              example: { method: "GET", path: "/v1/operators/quarantine" },
            },
          });
          refusal.headers.set("cache-control", "private, no-store");
          return refusal;
        }
        return result.reason === "not-found"
          ? notFound({
              case_id: request.case_id,
              decision: request.decision,
              reason: request.reason,
              step_up_authenticated_at: 1794380000,
            })
          : stateConflict(
              result.reason === "changed"
                ? "The screening result changed. Review the updated case before deciding."
                : "This case was already decided. Nothing was changed.",
              {
                case_id: request.case_id,
                decision: request.decision,
                reason: request.reason,
                step_up_authenticated_at: 1794380000,
              },
            );
      }
      return privateJson(command.receipt(result.auditEventId, result.decidedAt));
    },
  );
}

export async function operatorReportsQueue(db: D1Database, operatorId: string): Promise<Response> {
  const { rows, totalPending } = await listPendingReports(db, operatorId);
  return privateJson(
    AdminReportsQueueResponseSchema.parse({
      reports: rows.map((row) => ({
        report_id: row.report_id,
        target_id: `${row.problem_id}/${row.target_ref}`.slice(0, 128),
        target_kind: oneOf(ADMIN_TARGET_KINDS, row.target_kind, "problem"),
        created_at: row.created_at,
        reporter_class: row.reporter_class,
        category: ReportReasonSchema.safeParse(row.reason).success ? row.reason : "other",
        status: row.status,
      })),
      total_pending: totalPending,
    }),
  );
}

export async function operatorReportResolution(
  db: D1Database,
  operatorId: string,
  signed: AdminReportResolutionRequest,
  idempotencyKey: string,
  notifications?: NotificationConfig,
): Promise<Response> {
  const { step_up_authenticated_at: signedInAt, ...request } = signed;
  const stale = operatorSignInRefusal(signedInAt);
  if (stale !== undefined) return stale;
  // Check before replay or a state-specific error can disclose a hidden
  // report. The write also checks each affected row in its transaction.
  const example = {
    report_id: request.report_id,
    resolution: request.resolution,
    reason: "Describe the evidence for this decision.",
    step_up_authenticated_at: 1794380000,
  };
  if ((await operatorReportAccess(db, request.report_id, operatorId)) !== "allowed")
    return notFound(example);
  const response = await runOperatorCommand(
    db,
    {
      operatorId,
      key: idempotencyKey,
      operation: "report",
      request,
      parseReceipt: (value) => AdminReportResolutionResponseSchema.parse(value),
      receipt: (auditEventId, resolvedAt) =>
        AdminReportResolutionResponseSchema.parse({
          ok: true,
          report_id: request.report_id,
          resolution: request.resolution,
          audit_event_id: auditEventId,
          resolved_at: resolvedAt,
        }),
    },
    async (command) => {
      const result = await resolveReport(
        db,
        operatorId,
        {
          reportId: request.report_id,
          resolution: request.resolution,
          reason: request.reason,
        },
        command,
        notifications,
      );
      if (!result.ok) {
        return result.reason === "not-found"
          ? notFound(example)
          : stateConflict(
              result.reason === "integrity-case-required"
                ? "An integrity allegation cannot be upheld through a generic report decision. Open its typed integrity case from the retained report, or dismiss an unsupported report without opening an investigation."
                : result.reason === "integrity-case-owned"
                  ? "This report belongs to an integrity case. Read that case and use its response, decision or appeal action; generic moderation cannot replace the investigation."
                  : "This report was already resolved. Nothing was changed.",
              example,
            );
      }
      return privateJson(command.receipt(result.auditEventId, result.resolvedAt));
    },
  );
  // Eligibility may change while reading an existing receipt, even when
  // this call executed no mutation and therefore ran no write guard.
  return (await operatorReportAccess(db, request.report_id, operatorId)) === "allowed"
    ? response
    : notFound(example);
}

/**
 * Hide or restore a public problem or one public object on it. `target_id`
 * is `P-…` for the problem itself, or `P-…/<object id>` for an object.
 * Sponsor suspensions use a reviewed-case command with recent authentication
 * and replay protection; the legacy generic action teaches that exact route.
 */
export async function operatorContentControl(
  db: D1Database,
  operatorId: string,
  signed: AdminContentControlRequest,
  idempotencyKey: string,
  notifications?: NotificationConfig,
): Promise<Response> {
  const { step_up_authenticated_at: signedInAt, ...request } = signed;
  const stale = operatorSignInRefusal(signedInAt);
  if (stale !== undefined) return stale;
  return runOperatorCommand(
    db,
    {
      operatorId,
      key: idempotencyKey,
      operation: "content-control",
      request,
      parseReceipt: (value) => AdminContentControlResponseSchema.parse(value),
      receipt: (auditEventId, appliedAt) =>
        AdminContentControlResponseSchema.parse({
          ok: true,
          target_id: request.target_id,
          action: request.action,
          audit_event_id: auditEventId,
          applied_at: appliedAt,
        }),
    },
    (command) => applyContentControlCommand(db, operatorId, request, command, notifications),
  );
}

async function applyContentControlCommand(
  db: D1Database,
  operatorId: string,
  request: Omit<AdminContentControlRequest, "step_up_authenticated_at">,
  command: OperatorCommand,
  notifications?: NotificationConfig,
): Promise<Response> {
  if (request.action === "ban_sponsor")
    return validatedProblem({
      status: 422,
      code: "SCHEMA_INVALID",
      title: "Sponsor suspension requires the reviewed account control",
      detail: "A generic content action cannot suspend an account. Nothing was changed.",
      fixHint:
        "Open /admin/sponsors, review the account and a rejected case, and submit the explicit suspension command after recent authentication.",
      rule: "A5",
      extensions: {
        schema: "https://a.asimposium.org/schemas/sponsor-suspensions.v1.json",
        example: { method: "GET", path: "/v1/operators/sponsors/usr_reviewed_example/suspension" },
      },
      headers: { "cache-control": "private, no-store" },
    });
  const example = {
    target_id: "P-4DSP/C-12",
    target_kind: "claim",
    action: request.action,
    reason: request.reason,
    step_up_authenticated_at: 1794380000,
  };
  const parsed = parseModerationControlTarget(request.target_kind, request.target_id);
  if (parsed === undefined) return notFound(example);
  const target = await resolveModerationTarget(
    db,
    parsed.problemId,
    parsed.targetRef,
    parsed.targetKind,
  );
  if (target === undefined) return notFound(example);
  const result = await applyOperatorControl(
    db,
    operatorId,
    {
      ...target,
      targetGuard: moderationTargetGuard(target),
      visibility: request.action === "hide" ? "hidden" : "visible",
      reason: request.reason,
    },
    command,
    notifications,
  );
  if (!result.ok) {
    return stateConflict(
      "The target changed after it was read, or already has the requested visibility. Nothing was changed.",
      example,
    );
  }
  return privateJson(command.receipt(result.auditEventId, result.appliedAt));
}

export async function operatorAuditHistory(db: D1Database, operatorId: string): Promise<Response> {
  const rows = await listOperatorAudit(db, operatorId);
  const events: AdminAuditEvent[] = rows.map((row) => ({
    event_id: row.event_id,
    timestamp: row.created_at,
    operator_id: row.operator_id,
    action: row.action,
    target_id: row.target_id,
    reason: row.reason,
    ...(row.before_state_digest !== null && HEX64.test(row.before_state_digest)
      ? { before_state_digest: row.before_state_digest }
      : {}),
    ...(row.after_state_digest !== null && HEX64.test(row.after_state_digest)
      ? { after_state_digest: row.after_state_digest }
      : {}),
  }));
  return privateJson(AdminAuditHistoryResponseSchema.parse({ events }));
}
