import {
  type DirectiveAttestation,
  EnrollmentDeclaredRuntimeSchema,
  type EnrollmentGrantReduction,
  EnrollmentIdSchema,
  EnrollmentResourceGrantsSchema,
  type FellowCredentialProfile,
  type FellowLifecycleStatus,
  FellowNameSchema,
  OPERATOR_FELLOW_CAP_AUDIT_PAGE_SIZE,
  type OperatorFellowCapAuditCursorKey,
  OperatorFellowCapAuditEventSchema,
  type RequestedScope,
  RequestedScopeSchema,
  SPONSOR_ACCOUNT_EXPORT_FORMAT,
  SPONSOR_FELLOW_PAGE_SIZE,
  type SponsorAccountDeletePreviewResponse,
  type SponsorAccountDeleteResponse,
  type SponsorAccountExportResponse,
  type SponsorFellowCursorKey,
  type SponsorFellowRebindDecisionResponse,
  type SponsorFellowRebindListResponse,
  SponsorFellowRebindListResponseSchema,
  type SponsorFellowTransferAcceptResponse,
  type SponsorFellowTransferCancelResponse,
  type SponsorFellowTransferInitiateResponse,
  type SponsorFellowTransferListResponse,
  type SponsorFellowTransferManifest,
  type SponsorFellowTransferRejectResponse,
  type SponsorFellowTransferSummary,
  type TransferStatus,
} from "@asimposium/contracts";
import { fellowNameRefusal, suggestedNameStem } from "@asimposium/contracts/fellow-names";
// D1 proves JSON syntax; these schemas prove that stored authority still obeys
// the public scope vocabulary and resource bounds when it is read back.
import type { D1Database, D1PreparedStatement, D1Result } from "@cloudflare/workers-types";

import { constantTimeEqual } from "../auth/canonical.ts";
import {
  type NotificationConfig,
  sponsorNotificationStatements,
} from "../email/transactional-email.ts";
import { checkedD1Batch } from "../krater/public-content.ts";
import {
  createRetentionControlRecord,
  deletionJournalStatement,
  privateDraftDeletionStatements,
  sponsorAccountDeletionStatements,
} from "../krater/retention.ts";
import {
  accountDeletionPreview,
  accountDeletionReview,
  accountDeletionSnapshotGuard,
  isAccountDeletionSnapshotChanged,
  readAccountDeletionSnapshot,
} from "./account-deletion.ts";
import { StoredCredentialDamagedError } from "./credential-lookup.ts";
import {
  type ClaimAttempt,
  type CredentialRevokeAttempt,
  DEFAULT_SPONSOR_ACTIVE_FELLOW_LIMIT,
  type DecisionAttempt,
  type DeviceCreateInput,
  type DeviceLookupAttempt,
  type EnrollmentApprovalCard,
  type EnrollmentCapsule,
  EnrollmentError,
  EnrollmentIdempotencyRaceError,
  type EnrollmentIdempotencyReplay,
  type EnrollmentIdempotencyWrite,
  EnrollmentIdentifierCollisionError,
  EnrollmentLinkNotActiveError,
  EnrollmentPersistenceError,
  type EnrollmentRecord,
  type EnrollmentResourceGrants,
  type EnrollmentStore,
  enrollmentChangedMeanwhile,
  enrollmentGrantIsWithinRequest,
  FELLOW_TOKEN_TTL_MS,
  type FellowCredentialBinding,
  type FellowLifecycleAttempt,
  fellowLifecycleTransitionAllowed,
  generateTransferId,
  type IdempotencyAttempt,
  inactiveLinkState,
  isStrictEnrollmentScopeReduction,
  type LifecycleCommandResult,
  nextEnrollmentPollPacing,
  type OperatorFellowCapAuditPage,
  type OperatorFellowCapAuditRecord,
  type OperatorFellowCapOverrideAttempt,
  type OperatorFellowCapOverrideResult,
  type OperatorFellowCapState,
  type PollAttempt,
  type PollDecision,
  REBIND_POLL_INTERVAL_SECONDS,
  type RebindCapsuleState,
  type RebindClaimAttempt,
  type RebindCreateAttempt,
  type RebindDecisionAttempt,
  type RebindListRow,
  rebindSummary,
  reduceEnrollmentResources,
  SPONSOR_ENROLLMENT_RATE_LIMIT_WINDOW_MS,
  type SponsorAccountDeleteAttempt,
  SponsorEnrollmentRateLimitError,
  type SponsorFellowPage,
  type SponsorFellowRecord,
  type SponsorPanicAttempt,
  systemRandom,
  type TransferAcceptAttempt,
  type TransferCancelAttempt,
  type TransferInitiateAttempt,
  type TransferRejectAttempt,
  type UnusedEnrollmentLink,
  uniqueEnrollmentScopes,
} from "./service.ts";

const EXPIRE_PENDING_PROPOSAL_SQL =
  "UPDATE enrollment_proposals SET status = 'expired' WHERE proposal_id = ? AND status = 'pending'";

function checkedEnrollmentRows<T>(result: D1Result<T>, requireTrue = false): T[] {
  const success = (result as { readonly success?: boolean } | null | undefined)?.success;
  if (
    !result ||
    (requireTrue ? success !== true : success === false) ||
    !Array.isArray(result.results)
  ) {
    throw new EnrollmentPersistenceError();
  }
  return result.results;
}

type ProposalStatus = "pending" | "approved" | "reduced" | "denied" | "expired";

interface RecordRow {
  enrollment_id: string;
  sponsor_id: string;
  kind: "join-url" | "device";
  secret_hash: string;
  secret_expires_at: number;
  requested_scopes_json: string;
  requested_resources_json: string;
  invalidated: number;
  secret_consumed_at: number | null;
}

interface RecordAuthorityEvidenceRow extends RecordRow {
  record_created_at: number;
  requested_resource_key_count: number;
  requested_resource_distinct_key_count: number;
}

interface ProposalRow extends RecordAuthorityEvidenceRow {
  proposal_id: string;
  fellow_id: string;
  flow_handle_hash: string;
  name: string;
  model: string;
  harness: string;
  reasoning_effort: string | null;
  tools_note: string | null;
  created_at: number;
  expires_at: number;
  status: ProposalStatus;
  granted_scopes_json: string | null;
  granted_resources_json: string | null;
  token_hash: string | null;
  token_issued_at: number | null;
  poll_interval_seconds: number;
  last_poll_at: number | null;
  durable_granted_scopes_json: string | null;
  durable_granted_resources_json: string | null;
  durable_granted_at: number | null;
  sponsor_panic_at: number | null;
}

interface PollingProposalRow extends ProposalRow {
  enrollment_kind: "join-url" | "device";
  device_record_expires_at: number | null;
  device_mapping_expires_at: number | null;
  device_mapping_reclaimed_at: number | null;
}

interface LifecycleSponsorRow {
  lifecycle_seq: number;
  panic_at: number | null;
}

interface LifecycleCredentialRow extends LifecycleSponsorRow {
  issued_at: number;
  last_used_at: number | null;
}

interface LifecycleFellowRow extends LifecycleSponsorRow {
  status: FellowLifecycleStatus;
  created_at: number;
  status_changed_at: number | null;
  review_from: number;
}

interface OperatorFellowCapRow {
  active_fellow_limit: number;
  fellow_cap_seq: number;
}

interface OperatorFellowCapAuditRow {
  audit_event_id: string;
  sponsor_id: string;
  operator_id: string;
  sponsor_seq: number;
  previous_active_fellow_limit: number;
  active_fellow_limit: number;
  reason: string;
  step_up_authenticated_at: number;
  signer_kid: string;
  effective_at: number;
}

interface UnboundDeviceProposalRow extends ProposalRow {
  device_mapping_expires_at: number | null;
}

interface CredentialRow {
  fellow_id: string;
  credential_id: string;
  sponsor_id: string;
  name: string;
  model: string;
  harness: string;
  granted_scopes_json: string;
  granted_resources_json: string;
  token_hash: string;
  issued_at: number;
  expires_at: number;
  last_used_at: number | null;
  revoked_at: number | null;
  credential_profile: FellowCredentialProfile;
  status: FellowLifecycleStatus;
  proposal_status: "approved" | "reduced";
  requested_scopes_json: string;
  requested_resources_json: string;
  requested_record_created_at: number;
  requested_resource_key_count: number;
  requested_resource_distinct_key_count: number;
}

function credentialBindingIdentityIsValid(row: CredentialRow): boolean {
  return (
    typeof row.fellow_id === "string" &&
    row.fellow_id.length >= 1 &&
    row.fellow_id.length <= 80 &&
    !row.fellow_id.includes("\0") &&
    typeof row.credential_id === "string" &&
    row.credential_id.length >= 1 &&
    row.credential_id.length <= 160 &&
    !row.credential_id.includes("\0") &&
    typeof row.sponsor_id === "string" &&
    row.sponsor_id.length >= 1 &&
    row.sponsor_id.length <= 160 &&
    !row.sponsor_id.includes("\0") &&
    FellowNameSchema.safeParse(row.name).success &&
    EnrollmentDeclaredRuntimeSchema.safeParse(row.model).success &&
    EnrollmentDeclaredRuntimeSchema.safeParse(row.harness).success
  );
}

function credentialBindingEvidenceIsValid(row: CredentialRow): boolean {
  return (
    Number.isSafeInteger(row.issued_at) &&
    row.issued_at >= 0 &&
    Number.isSafeInteger(row.expires_at) &&
    row.expires_at > row.issued_at &&
    row.expires_at - row.issued_at <= FELLOW_TOKEN_TTL_MS &&
    (row.last_used_at === null ||
      (Number.isSafeInteger(row.last_used_at) && row.last_used_at >= 0)) &&
    (row.revoked_at === null || (Number.isSafeInteger(row.revoked_at) && row.revoked_at >= 0))
  );
}

interface IdempotencyRow {
  request_digest: string;
  response_ciphertext: string;
  response_initialization_vector: string;
  expires_at: number;
}

/** Columns selected by `pendingApprovalCardsBySponsor`: record join pending proposal. */
interface PendingProposalRow extends RecordAuthorityEvidenceRow {
  proposal_id: string;
  fellow_id: string;
  name: string;
  model: string;
  harness: string;
  reasoning_effort: string | null;
  tools_note: string | null;
  created_at: number;
  expires_at: number;
  status: ProposalStatus;
}

/** Columns selected by `fellowsBySponsor`: fellow join its approval-time grant. */
interface FellowGrantRow {
  fellow_id: string;
  name: string;
  model: string;
  harness: string;
  status: FellowLifecycleStatus;
  granted_scopes_json: string;
  granted_resources_json: string;
  granted_at: number;
  credential_id: string | null;
  credential_profile: FellowCredentialProfile | null;
  issued_at: number | null;
  expires_at: number | null;
  last_used_at: number | null;
  page_position: number;
  authority_valid: number;
  rebindable: number;
  reinstated: number;
  transferred: number;
}

function reclaimExpiredDeviceCodeStatements(
  db: D1Database,
  now: number,
  reclaimBatchSize: number,
): D1PreparedStatement[] {
  return [
    sql(
      db,
      `UPDATE enrollment_records
          SET device_mapping_reclaimed_at = ?
        WHERE enrollment_id IN (
          SELECT d.enrollment_id
            FROM device_codes d
            JOIN enrollment_records e ON e.enrollment_id = d.enrollment_id
           WHERE d.expires_at <= ? AND e.device_mapping_reclaimed_at IS NULL
           ORDER BY d.expires_at, d.enrollment_id
           LIMIT ?
        )`,
      now,
      now,
      reclaimBatchSize,
    ),
    sql(
      db,
      `DELETE FROM device_codes
        WHERE enrollment_id IN (
          SELECT d.enrollment_id
            FROM device_codes d
            JOIN enrollment_records e ON e.enrollment_id = d.enrollment_id
           WHERE d.expires_at <= ? AND e.device_mapping_reclaimed_at IS NOT NULL
           ORDER BY d.expires_at, d.enrollment_id
           LIMIT ?
        )`,
      now,
      reclaimBatchSize,
    ),
  ];
}

/**
 * A credential can serve this Fellow, now or after a resume (0090), and its sponsor's
 * last panic (6prt) came before the grant. Every other Fellow stays as it is: neither
 * a transfer nor a rebind brings it back. Arguments are SQL names in the outer query.
 */
const usableFellowSql = (fellow: string, grant: string): string =>
  `${fellow}.status IN ('active', 'paused', 'suspicious_review')
          AND ${grant}.granted_at > COALESCE((
            SELECT panic_at FROM enrollment_sponsor_security
             WHERE sponsor_id = ${fellow}.sponsor_id
          ), -1)`;

/** The Fellow of the outer query may move to another sponsor. */
const transferableFellowSql = (fellow: string): string => `EXISTS (
          SELECT 1 FROM enrollment_grants given
           WHERE given.fellow_id = ${fellow}.fellow_id
             AND given.sponsor_id = ${fellow}.sponsor_id
             AND ${usableFellowSql(fellow, "given")}
        )`;

/**
 * What every rebind needs, whatever its reason: a usable Fellow without a live token at
 * the moment `at`. A grant that has reached its own end cannot serve a new token either.
 */
const rebindableFellowSql = (fellow: string, grant: string, at: string): string =>
  `${usableFellowSql(fellow, grant)}
          AND COALESCE(
            json_extract(${grant}.granted_resources_json, '$.fellowGrantExpiresAt'), ${at} + 1
          ) > ${at}
          AND NOT EXISTS (
            SELECT 1 FROM fellow_tokens held
             WHERE held.fellow_id = ${fellow}.fellow_id
               AND held.revoked_at IS NULL
               AND held.expires_at > ${at}
          )`;

/** A transfer set the Fellow's grant, so its rebind names that transfer. */
const transferSetGrantSql = (fellow: string, grantedAt: string): string => `EXISTS (
          SELECT 1 FROM sponsor_fellow_transfers gained
           WHERE gained.fellow_id = ${fellow}.fellow_id
             AND gained.status = 'accepted'
             AND gained.resolved_at = ${grantedAt}
        )`;

/**
 * ejsx.24: a suspension revokes tokens for good, so a reinstated sponsor may give
 * a Fellow that lost one a new token. Arguments are SQL names in the outer query.
 */
const reinstatedFellowSql = (fellow: string, grantedAt: string, event = ""): string => `EXISTS (
          SELECT 1 FROM reinstated_sponsors ended
            JOIN fellow_tokens lost ON lost.sponsor_id = ended.sponsor_id
           WHERE ended.sponsor_id = ${fellow}.sponsor_id${event}
             AND lost.fellow_id = ${fellow}.fellow_id
             AND lost.revocation_suspension_event_id IS NOT NULL
        ) AND NOT ${transferSetGrantSql(fellow, grantedAt)}`;

/** The sponsor's account is suspended now: nothing of it can be rebound. */
const suspendedFellowSql = (fellow: string): string => `EXISTS (
          SELECT 1 FROM suspended_sponsors halted WHERE halted.sponsor_id = ${fellow}.sponsor_id
        )`;

/**
 * ejsx.83: a Fellow that no transfer moved and that has no live token, because the lost
 * one was revoked, reached its end, or was approved and never collected.
 */
const replaceableFellowSql = (fellow: string, grantedAt: string): string =>
  `NOT ${suspendedFellowSql(fellow)} AND NOT ${transferSetGrantSql(fellow, grantedAt)}`;

/**
 * Per reason for a rebind: the column that keeps it, and a query (inside one that names
 * fellow, grant_row and clock) for its value while it holds.
 */
const REBIND_BASES = {
  transfer: {
    column: "transfer_id",
    value: `SELECT moved.transfer_id FROM sponsor_fellow_transfers moved
             WHERE moved.fellow_id = fellow.fellow_id
               AND moved.target_sponsor_id = fellow.sponsor_id
               AND moved.status = 'accepted'
               AND moved.resolved_at = grant_row.granted_at`,
  },
  reinstatement: {
    column: "reinstatement_event_id",
    value: `SELECT newest.event_id FROM reinstated_sponsors newest
             WHERE newest.sponsor_id = fellow.sponsor_id
               AND ${reinstatedFellowSql("fellow", "grant_row.granted_at")}`,
  },
  "no-live-token": {
    column: "no_live_token_at",
    value: `SELECT clock.at WHERE ${replaceableFellowSql("fellow", "grant_row.granted_at")}`,
  },
} as const;

/**
 * hmda: a rebind (correlated as fellow_rebinds) can still issue only while its
 * own transfer is the one that moved the Fellow's current grant to its
 * sponsor, or its reinstatement is still the sponsor's newest standing entry,
 * or no transfer moved the Fellow; the Fellow must still be rebindable, so no
 * token went live and no panic passed the grant since the rebind was made.
 */
const REBIND_STILL_CURRENT_SQL = `FROM enrollment_fellows fellow
       JOIN enrollment_grants grant_row
         ON grant_row.fellow_id = fellow.fellow_id
        AND grant_row.sponsor_id = fellow.sponsor_id
       LEFT JOIN sponsor_fellow_transfers moved
         ON moved.transfer_id = fellow_rebinds.transfer_id
        AND moved.status = 'accepted'
        AND moved.target_sponsor_id = fellow.sponsor_id
        AND moved.resolved_at = grant_row.granted_at
      WHERE fellow.fellow_id = fellow_rebinds.fellow_id
        AND fellow.sponsor_id = fellow_rebinds.sponsor_id
        AND ${rebindableFellowSql("fellow", "grant_row", "fellow_rebinds.created_at")}
        AND (moved.transfer_id IS NOT NULL OR (${reinstatedFellowSql(
          "fellow",
          "grant_row.granted_at",
          " AND ended.event_id = fellow_rebinds.reinstatement_event_id",
        )}) OR (fellow_rebinds.no_live_token_at IS NOT NULL AND ${replaceableFellowSql(
          "fellow",
          "grant_row.granted_at",
        )}))`;

const sql = (db: D1Database, query: string, ...values: unknown[]): D1PreparedStatement =>
  db.prepare(query).bind(...values);

/**
 * How long a replay row stays claimable. Must match `IDEMPOTENCY_TTL_MS` in
 * `service.ts`, which is what the service tells the caller: two copies of the
 * same number in two files is how a retry window starts disagreeing with the
 * window a client was promised. Named here rather than inlined twice below.
 */
const IDEMPOTENCY_RETENTION_MS = 24 * 60 * 60 * 1_000;

function parseScopes(encoded: string): readonly RequestedScope[] {
  try {
    const value: unknown = JSON.parse(encoded);
    if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
      throw new TypeError("invalid scope payload");
    }
    const parsed = value.map((scope) => RequestedScopeSchema.parse(scope));
    const unique = uniqueEnrollmentScopes(parsed);
    if (unique.length !== parsed.length) throw new TypeError("duplicate scope payload");
    return unique;
  } catch (error) {
    throw new EnrollmentPersistenceError(error);
  }
}

function parseResources(encoded: string): EnrollmentResourceGrants {
  try {
    const value: unknown = JSON.parse(encoded);
    if (typeof value !== "object" || value === null || Array.isArray(value)) {
      throw new TypeError("invalid resource payload");
    }
    const input = value as Record<string, unknown>;
    const allowed = new Set([
      "problemBinding",
      "firstDirective",
      "eventBudget",
      "artifactBudgetBytes",
      "fellowGrantExpiresAt",
    ]);
    if (Object.keys(input).some((key) => !allowed.has(key))) {
      throw new TypeError("unknown resource grant");
    }
    const parsed = EnrollmentResourceGrantsSchema.parse({
      ...(input.problemBinding === undefined ? {} : { problem_binding: input.problemBinding }),
      ...(input.firstDirective === undefined ? {} : { first_directive: input.firstDirective }),
      ...(input.eventBudget === undefined ? {} : { event_budget: input.eventBudget }),
      ...(input.artifactBudgetBytes === undefined
        ? {}
        : { artifact_budget_bytes: input.artifactBudgetBytes }),
      ...(input.fellowGrantExpiresAt === undefined
        ? {}
        : { fellow_grant_expires_at: input.fellowGrantExpiresAt }),
    });
    return {
      ...(parsed.problem_binding === undefined ? {} : { problemBinding: parsed.problem_binding }),
      ...(parsed.first_directive === undefined ? {} : { firstDirective: parsed.first_directive }),
      ...(parsed.event_budget === undefined ? {} : { eventBudget: parsed.event_budget }),
      ...(parsed.artifact_budget_bytes === undefined
        ? {}
        : { artifactBudgetBytes: parsed.artifact_budget_bytes }),
      ...(parsed.fellow_grant_expires_at === undefined
        ? {}
        : { fellowGrantExpiresAt: parsed.fellow_grant_expires_at }),
    };
  } catch (error) {
    throw new EnrollmentPersistenceError(error);
  }
}

function encode(value: unknown): string {
  return JSON.stringify(value);
}

function requestedRecord(
  row: RecordRow,
): Pick<EnrollmentRecord, "requestedScopes" | "requestedResources"> {
  return {
    requestedScopes: parseScopes(row.requested_scopes_json),
    requestedResources: parseResources(row.requested_resources_json),
  };
}

function requestedRecordWithEvidence(
  row: RecordAuthorityEvidenceRow,
): Pick<EnrollmentRecord, "requestedScopes" | "requestedResources"> {
  if (
    !recordEvidenceIsValid(row) ||
    !Number.isSafeInteger(row.record_created_at) ||
    row.record_created_at < 1 ||
    (row.kind === "join-url" &&
      (row.secret_expires_at <= row.record_created_at ||
        row.secret_expires_at - row.record_created_at > 30 * 60 * 1_000)) ||
    (row.kind === "device" && row.secret_expires_at !== row.record_created_at) ||
    (row.secret_consumed_at !== null &&
      (row.secret_consumed_at < row.record_created_at ||
        row.secret_consumed_at >= row.secret_expires_at)) ||
    !Number.isSafeInteger(row.requested_resource_key_count) ||
    !Number.isSafeInteger(row.requested_resource_distinct_key_count) ||
    row.requested_resource_key_count !== row.requested_resource_distinct_key_count
  ) {
    throw new EnrollmentPersistenceError();
  }
  const requested = requestedRecord(row);
  const grantExpiresAt = requested.requestedResources.fellowGrantExpiresAt;
  if (
    grantExpiresAt !== undefined &&
    (grantExpiresAt <= row.record_created_at ||
      grantExpiresAt - row.record_created_at > 365 * 24 * 60 * 60 * 1_000)
  ) {
    throw new EnrollmentPersistenceError();
  }
  return requested;
}

function proposalEvidenceIsValid(row: {
  readonly created_at: number;
  readonly expires_at: number;
}) {
  return (
    Number.isSafeInteger(row.created_at) &&
    row.created_at >= 1 &&
    Number.isSafeInteger(row.expires_at) &&
    row.expires_at - row.created_at === 24 * 60 * 60 * 1_000
  );
}

function recordEvidenceIsValid(row: RecordRow): boolean {
  return (
    typeof row.enrollment_id === "string" &&
    EnrollmentIdSchema.safeParse(row.enrollment_id).success &&
    typeof row.sponsor_id === "string" &&
    (row.sponsor_id === ""
      ? row.kind === "device"
      : /^usr_[A-Za-z0-9_-]{1,60}$/.test(row.sponsor_id)) &&
    typeof row.secret_hash === "string" &&
    /^[0-9a-f]{64}$/.test(row.secret_hash) &&
    typeof row.requested_scopes_json === "string" &&
    typeof row.requested_resources_json === "string" &&
    Number.isSafeInteger(row.secret_expires_at) &&
    row.secret_expires_at > 0 &&
    (row.invalidated === 0 || row.invalidated === 1) &&
    (row.secret_consumed_at === null ||
      (Number.isSafeInteger(row.secret_consumed_at) && row.secret_consumed_at >= 0))
  );
}

function proposalStatus(value: string): ProposalStatus {
  if (["pending", "approved", "reduced", "denied", "expired"].includes(value)) {
    return value as ProposalStatus;
  }
  throw new EnrollmentPersistenceError();
}

function isUniqueNameFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    (/UNIQUE constraint failed: enrollment_fellows\.name/i.test(error.message) ||
      /Fellow name already exists/i.test(error.message))
  );
}

function isActiveFellowCapFailure(error: unknown): boolean {
  return error instanceof Error && /active Fellow cap reached/i.test(error.message);
}

/**
 * The exact nonsecret abort token raised by `enrollment_credentials_active_cap`
 * in db/migrations/0006_fellow_credential_lifecycle.sql (re-asserted by 0011).
 *
 * SQLite's RAISE(ABORT, …) takes a string literal and cannot interpolate a
 * column, so this token can never carry a credential id, hash or expiry. It is
 * exported so a test can assert the shipped migration still raises exactly this
 * spelling: the matcher below and the SQL are otherwise free to drift apart
 * silently, and a drifted matcher degrades a typed 409 into a generic 500.
 *
 * Deliberately distinct from the sponsor-attention cap's 'active Fellow cap
 * reached' (0013). Do not widen either pattern to cover both: they are
 * different caps with different remedies and different problem codes.
 */
export const FELLOW_CREDENTIAL_CAP_SQL_TOKEN = "active credential cap reached";

function isFellowCredentialCapFailure(error: unknown): boolean {
  return error instanceof Error && error.message.includes(FELLOW_CREDENTIAL_CAP_SQL_TOKEN);
}

function isOperatorFellowCapStateFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    /operator Fellow-cap audit is stale|Fellow-cap transition requires immutable operator audit|active Fellow limit is below current use/i.test(
      error.message,
    )
  );
}

function isSponsorEnrollmentRateFailure(error: unknown): boolean {
  return error instanceof Error && /sponsor enrollment rate reached/i.test(error.message);
}

function isSponsorBootstrapRequiredFailure(error: unknown): boolean {
  return (
    error instanceof Error &&
    /sponsor bootstrap required before enrollment decision/i.test(error.message)
  );
}

/**
 * The suggestion suffix law. Candidates are `<stem>-<n>` for n in
 * [2, 9_999], and a saturated range yields fewer than three suggestions rather
 * than an error. Both bounds are public behaviour, not tuning knobs.
 */
const FIRST_SUGGESTION_SUFFIX = 2;
const MAX_SUGGESTION_SUFFIX = 9_999;
const SUGGESTION_COUNT = 3;
/**
 * Rows fetched beyond the three that are returned, so the JS policy filter has
 * slack without a second statement.
 *
 * Sizing is a proof, not a guess. A candidate is `<stem>-<n>` where the stem
 * comes from `suggestedNameStem`, so its own words already pass the name rule
 * and only `-<n>` can make a candidate fail. `<stem>-<n>` is 3..29 characters
 * of the 32 a name may have. A plain number is never read as a word, a stem
 * that is only a role is never offered, and neither is one with a model name in
 * it, so `gpt-5` cannot grow into `gpt-5-6`. Two cases are left, since the rule
 * also reads a name without its hyphens: a platform word whose ending can be
 * written in digits, as `sto-4` is `stoa`, and an administrator word run
 * together with a word that adds nothing, such as `the`, when that ending can.
 *
 * packages/contracts/test/unit/fellow-names.test.ts counts them over the word
 * lists: at most two numbers after any one stem. Eight is a fourfold margin, and
 * the margin is not load-bearing on its own: the caller fails closed if the
 * filter ever removes more than this covers.
 */
const SUGGESTION_POLICY_OVERFETCH = 8;
const LIFECYCLE_LEASE_TTL_MS = 5_000;
const MAX_LIFECYCLE_LEASE_ATTEMPTS = 16;

function lifecycleLeaseRetryDelay(eventId: string, attempt: number): number {
  const jitter = eventId.charCodeAt((attempt + 4) % eventId.length) % 11;
  return Math.min(50, 10 + attempt * 3 + jitter);
}

/**
 * D1 implementation of the S-1 transition seam. All state-changing paths use
 * conditional statements or a D1 batch; no route receives a raw SQL error or
 * a plaintext credential. This is real binding code, not a D1 mock.
 *
 * D1 meta.changes includes AFTER-trigger writes, including private-export
 * revision updates. A single-row INSERT or an UPDATE constrained by a unique
 * key therefore succeeds with a positive count, not necessarily one. SQL
 * changes() guards stay exact: SQLite excludes trigger writes from that value.
 */
export class D1EnrollmentStore implements EnrollmentStore {
  readonly #db: D1Database;
  readonly #notifications: NotificationConfig | undefined;

  constructor(db: D1Database, notifications?: NotificationConfig) {
    this.#db = db;
    this.#notifications = notifications;
  }

  async #batch<T = unknown>(statements: D1PreparedStatement[]): Promise<D1Result<T>[]> {
    const results = await this.#db.batch<T>(statements);
    checkedD1Batch(results, statements.length);
    return results;
  }

  async create(
    record: EnrollmentRecord,
    replacesEnrollmentId?: string,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<boolean> {
    try {
      const sponsorRow = await sql(
        this.#db,
        "SELECT tombstoned_at FROM sponsors WHERE sponsor_id = ?",
        record.sponsorId,
      ).first<{ tombstoned_at: number | null }>();
      if (sponsorRow !== null && sponsorRow.tombstoned_at !== null) {
        throw new EnrollmentError("SPONSOR_ACCOUNT_DELETED");
      }
    } catch (error) {
      if (error instanceof EnrollmentError) throw error;
    }

    const current = await sql(
      this.#db,
      "SELECT enrollment_id FROM enrollment_records WHERE enrollment_id = ?",
      record.enrollmentId,
    ).first<{ enrollment_id: string }>();
    if (current !== null) return false;

    const insert = () =>
      sql(
        this.#db,
        `INSERT INTO enrollment_records (
           enrollment_id, sponsor_id, secret_hash, secret_expires_at,
           requested_scopes_json, requested_resources_json, invalidated, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, 0, ?)`,
        record.enrollmentId,
        record.sponsorId,
        record.secretHash,
        record.secretExpiresAt,
        encode(record.requestedScopes),
        encode(record.requestedResources),
        record.createdAt,
      );

    try {
      if (replacesEnrollmentId === undefined && idempotency === undefined) {
        checkedD1Batch([await insert().run()], 1);
        return true;
      }
      const statements: D1PreparedStatement[] = [];
      if (replacesEnrollmentId !== undefined) {
        statements.push(
          sql(
            this.#db,
            `UPDATE enrollment_records
               SET invalidated = 1
             WHERE enrollment_id = ? AND sponsor_id = ? AND kind = 'join-url'
               AND secret_consumed_at IS NULL AND invalidated = 0`,
            replacesEnrollmentId,
            record.sponsorId,
          ),
        );
        statements.push(
          sql(
            this.#db,
            `INSERT INTO enrollment_records (
               enrollment_id, sponsor_id, secret_hash, secret_expires_at,
               requested_scopes_json, requested_resources_json, invalidated, created_at
             ) SELECT ?, ?, ?, ?, ?, ?, 0, ? WHERE changes() = 1`,
            record.enrollmentId,
            record.sponsorId,
            record.secretHash,
            record.secretExpiresAt,
            encode(record.requestedScopes),
            encode(record.requestedResources),
            record.createdAt,
          ),
        );
      } else {
        statements.push(insert());
      }
      if (idempotency !== undefined) statements.push(this.idempotencyStatement(idempotency));
      const results = await this.#batch(statements);
      if (results.every((result) => result.meta.changes >= 1)) return true;
      await this.raceIfPresent(idempotency);
      if (replacesEnrollmentId !== undefined)
        throw await this.linkNotActive(record.sponsorId, replacesEnrollmentId, record.createdAt);
      throw new EnrollmentError("PAIRING_INVALID");
    } catch (error) {
      if (error instanceof EnrollmentError) throw error;
      if (error instanceof EnrollmentIdempotencyRaceError) throw error;
      const raced = await sql(
        this.#db,
        "SELECT enrollment_id FROM enrollment_records WHERE enrollment_id = ?",
        record.enrollmentId,
      ).first<{ enrollment_id: string }>();
      if (raced !== null) return false;
      await this.raceIfPresent(idempotency);
      if (isSponsorEnrollmentRateFailure(error)) {
        throw await this.sponsorEnrollmentRateLimitError(record.sponsorId, record.createdAt);
      }
      throw new EnrollmentPersistenceError(error);
    }
  }

  /** Why an own link could not be replaced or cancelled, read after the write that found it closed. */
  private async linkNotActive(
    sponsorId: string,
    enrollmentId: string,
    now: number,
  ): Promise<EnrollmentError> {
    const row = await sql(
      this.#db,
      `SELECT p.status, p.expires_at,
              json_extract(e.requested_resources_json, '$.fellowGrantExpiresAt') AS grant_expires_at
         FROM enrollment_records e
         LEFT JOIN enrollment_proposals p ON p.enrollment_id = e.enrollment_id
        WHERE e.enrollment_id = ? AND e.sponsor_id = ? AND e.kind = 'join-url'`,
      enrollmentId,
      sponsorId,
    ).first<{
      status: string | null;
      expires_at: number | null;
      grant_expires_at: number | null;
    }>();
    if (row === null) return new EnrollmentError("PAIRING_INVALID");
    const proposal =
      row.status === null || row.expires_at === null
        ? undefined
        : { status: proposalStatus(row.status), expiresAt: row.expires_at };
    return new EnrollmentLinkNotActiveError(
      inactiveLinkState(proposal, row.grant_expires_at ?? undefined, now),
    );
  }

  async unusedLinksBySponsor(
    sponsorId: string,
    now: number,
  ): Promise<readonly UnusedEnrollmentLink[]> {
    const rows = await sql(
      this.#db,
      `SELECT e.enrollment_id, e.sponsor_id, e.kind, e.secret_hash, e.secret_expires_at,
              e.requested_scopes_json, e.requested_resources_json, e.invalidated,
              e.secret_consumed_at, e.created_at AS record_created_at,
              (SELECT COUNT(*) FROM json_each(e.requested_resources_json))
                AS requested_resource_key_count,
              (SELECT COUNT(DISTINCT key) FROM json_each(e.requested_resources_json))
                AS requested_resource_distinct_key_count
         FROM enrollment_records e
        WHERE e.sponsor_id = ? AND e.kind = 'join-url' AND e.invalidated = 0
          AND e.secret_consumed_at IS NULL AND e.secret_expires_at > ?
        ORDER BY e.created_at DESC, e.enrollment_id
        LIMIT 100`,
      sponsorId,
      now,
    ).all<RecordAuthorityEvidenceRow>();
    return checkedEnrollmentRows(rows).map((row) => ({
      enrollmentId: row.enrollment_id,
      createdAt: row.record_created_at,
      secretExpiresAt: row.secret_expires_at,
      ...requestedRecordWithEvidence(row),
    }));
  }

  async cancelLink(sponsorId: string, enrollmentId: string, now: number): Promise<boolean> {
    // The same guard as a claim: whichever commits first wins, and the other
    // finds the link used or closed.
    const cancelled = await sql(
      this.#db,
      `UPDATE enrollment_records
          SET invalidated = 1
        WHERE enrollment_id = ? AND sponsor_id = ? AND kind = 'join-url' AND invalidated = 0
          AND secret_consumed_at IS NULL AND secret_expires_at > ?
        RETURNING enrollment_id`,
      enrollmentId,
      sponsorId,
      now,
    ).first<{ enrollment_id: string }>();
    if (cancelled !== null) return true;
    const refusal = await this.linkNotActive(sponsorId, enrollmentId, now);
    if (refusal instanceof EnrollmentLinkNotActiveError && refusal.linkState === "inactive")
      return false;
    throw refusal;
  }

  async claim(attempt: ClaimAttempt, idempotency?: EnrollmentIdempotencyWrite): Promise<void> {
    try {
      const rateLimit = attempt.claimRateLimit;
      const claimablePredicate = `enrollment_id = ? AND secret_hash = ? AND invalidated = 0
             AND typeof(secret_expires_at) = 'integer'
             AND secret_expires_at BETWEEN 1 AND 9007199254740991
             AND secret_consumed_at IS NULL AND secret_expires_at > ?`;
      const statements: D1PreparedStatement[] =
        rateLimit === undefined
          ? [
              sql(
                this.#db,
                `UPDATE enrollment_records
                    SET secret_consumed_at = ?
                  WHERE ${claimablePredicate}`,
                attempt.now,
                attempt.enrollmentId,
                attempt.secretHash,
                attempt.now,
              ),
              sql(
                this.#db,
                `INSERT INTO enrollment_proposals (
                   proposal_id, enrollment_id, fellow_id, flow_handle_hash, name, model, harness,
                   reasoning_effort, tools_note, created_at, expires_at, status, poll_interval_seconds
                 ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ? WHERE changes() = 1`,
                attempt.proposal.proposalId,
                attempt.enrollmentId,
                attempt.proposal.fellowId,
                attempt.proposal.flowHandleHash,
                attempt.proposal.name,
                attempt.proposal.model,
                attempt.proposal.harness,
                attempt.proposal.reasoningEffort ?? null,
                attempt.proposal.toolsNote ?? null,
                attempt.proposal.createdAt,
                attempt.proposal.expiresAt,
                attempt.proposal.pollIntervalSeconds,
              ),
            ]
          : [
              sql(
                this.#db,
                `DELETE FROM fellow_claim_attempts
                  WHERE id IN (
                    SELECT id FROM fellow_claim_attempts
                     WHERE attempted_at < ?
                     ORDER BY attempted_at, id
                     LIMIT ?
                  )`,
                rateLimit.windowBeginning,
                rateLimit.reclaimBatchSize,
              ),
              sql(
                this.#db,
                `SELECT CASE WHEN EXISTS (
                   SELECT 1 FROM enrollment_records WHERE ${claimablePredicate}
                 ) THEN 1 ELSE 0 END AS record_claimable`,
                attempt.enrollmentId,
                attempt.secretHash,
                attempt.now,
              ),
              sql(
                this.#db,
                `INSERT INTO fellow_claim_attempts (client_bucket, attempted_at)
                 SELECT ?, ?
                  WHERE EXISTS (
                    SELECT 1 FROM enrollment_records WHERE ${claimablePredicate}
                  )
                    AND (
                      SELECT COUNT(*) FROM fellow_claim_attempts
                       WHERE client_bucket = ?
                         AND attempted_at >= ?
                         AND attempted_at <= ?
                    ) < ?`,
                rateLimit.clientBucket,
                attempt.now,
                attempt.enrollmentId,
                attempt.secretHash,
                attempt.now,
                rateLimit.clientBucket,
                rateLimit.windowBeginning,
                attempt.now,
                rateLimit.limit,
              ),
              sql(
                this.#db,
                `UPDATE enrollment_records
                    SET secret_consumed_at = ?
                  WHERE changes() = 1 AND ${claimablePredicate}`,
                attempt.now,
                attempt.enrollmentId,
                attempt.secretHash,
                attempt.now,
              ),
              sql(
                this.#db,
                `INSERT INTO enrollment_proposals (
                   proposal_id, enrollment_id, fellow_id, flow_handle_hash, name, model, harness,
                   reasoning_effort, tools_note, created_at, expires_at, status, poll_interval_seconds
                 ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ? WHERE changes() = 1`,
                attempt.proposal.proposalId,
                attempt.enrollmentId,
                attempt.proposal.fellowId,
                attempt.proposal.flowHandleHash,
                attempt.proposal.name,
                attempt.proposal.model,
                attempt.proposal.harness,
                attempt.proposal.reasoningEffort ?? null,
                attempt.proposal.toolsNote ?? null,
                attempt.proposal.createdAt,
                attempt.proposal.expiresAt,
                attempt.proposal.pollIntervalSeconds,
              ),
            ];
      if (idempotency !== undefined) statements.push(this.idempotencyStatement(idempotency));
      // A lost claim changes neither proposal nor replay receipt. The notice
      // must follow both, and its own optional insert can legitimately skip.
      const required = statements.length;
      statements.push(
        ...(await sponsorNotificationStatements(this.#db, this.#notifications, {
          emailClass: "enrollment_approval",
          idempotencyKey: `ops7:enrollment_approval:${attempt.enrollmentId}`,
          causalEventId: attempt.enrollmentId,
          guard: "previous-write",
          actionPath: "/console",
          summaryLabel: `Pending Fellow enrollment approval (${attempt.enrollmentId})`,
          referenceId: attempt.enrollmentId,
          occurredAt: attempt.now,
        })),
      );
      const results = await this.#batch(statements);
      if (rateLimit !== undefined) {
        const claimableRow = (results[1]?.results?.[0] ?? undefined) as
          | { readonly record_claimable?: number }
          | undefined;
        if (claimableRow?.record_claimable !== 0 && claimableRow?.record_claimable !== 1) {
          throw new EnrollmentPersistenceError();
        }
        if (claimableRow.record_claimable === 0) {
          await this.raceIfPresent(idempotency);
          throw new EnrollmentError("PAIRING_INVALID");
        }
        if ((results[2]?.meta.changes ?? 0) === 0) {
          await this.raceIfPresent(idempotency);
          throw new EnrollmentError("FELLOW_CLAIM_RATE_LIMITED");
        }
        if (results.slice(3, required).every((result) => result.meta.changes >= 1)) return;
        await this.raceIfPresent(idempotency);
      } else {
        if (results.slice(0, required).every((result) => result.meta.changes >= 1)) return;
        await this.raceIfPresent(idempotency);
      }
    } catch (error) {
      if (error instanceof EnrollmentError || error instanceof EnrollmentIdempotencyRaceError) {
        throw error;
      }
      await this.raceIfPresent(idempotency);
      throw new EnrollmentPersistenceError(error);
    }

    throw new EnrollmentError("PAIRING_INVALID");
  }

  async verifyClaimCredentials(
    enrollmentId: string,
    secretHash: string,
    now: number,
  ): Promise<void> {
    let row: RecordAuthorityEvidenceRow | null;
    try {
      row = await sql(
        this.#db,
        `SELECT enrollment_id, sponsor_id, kind, secret_hash, secret_expires_at,
                requested_scopes_json, requested_resources_json, invalidated, secret_consumed_at,
                created_at AS record_created_at,
                (SELECT COUNT(*) FROM json_each(requested_resources_json))
                  AS requested_resource_key_count,
                (SELECT COUNT(DISTINCT key) FROM json_each(requested_resources_json))
                  AS requested_resource_distinct_key_count
           FROM enrollment_records WHERE enrollment_id = ?`,
        enrollmentId,
      ).first<RecordAuthorityEvidenceRow>();
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
    if (row === null) throw new EnrollmentError("PAIRING_INVALID");
    if (!recordEvidenceIsValid(row)) throw new EnrollmentPersistenceError();
    // Parse authority before comparing credentials. A corrupt retained record
    // is operational state, never a pairing oracle or an authorization input.
    requestedRecordWithEvidence(row);
    if (
      !constantTimeEqual(row.secret_hash, secretHash) ||
      row.invalidated === 1 ||
      now >= row.secret_expires_at ||
      row.secret_consumed_at !== null
    ) {
      throw new EnrollmentError("PAIRING_INVALID");
    }
  }

  async decision(
    attempt: DecisionAttempt,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<void> {
    let row = await this.proposalByEnrollment(attempt.enrollmentId, attempt.sponsorId);
    let bindsDeviceSponsor = false;
    if (row === null) {
      // An unbound device enrollment belongs to nobody until a decision; the
      // first decider binds it inside the same batch.
      const deviceRow = await this.unboundDeviceProposalByEnrollment(attempt.enrollmentId);
      row = deviceRow;
      bindsDeviceSponsor = deviceRow !== null;
      if (
        deviceRow !== null &&
        (deviceRow.device_mapping_expires_at === null ||
          attempt.now >= deviceRow.device_mapping_expires_at)
      ) {
        throw new EnrollmentError("PAIRING_INVALID");
      }
    }
    if (row === null) throw new EnrollmentError("WRONG_PRINCIPAL");
    if (row.status === "expired") throw new EnrollmentError("PROPOSAL_EXPIRED");
    if (row.status !== "pending") throw new EnrollmentError("PROPOSAL_NOT_PENDING");
    const expirePendingProposal = async (): Promise<never> => {
      let result: D1Result<unknown>;
      try {
        result = await sql(this.#db, EXPIRE_PENDING_PROPOSAL_SQL, row.proposal_id).run();
      } catch (error) {
        await this.raceIfPresent(idempotency);
        throw new EnrollmentPersistenceError(error);
      }
      if (result.meta.changes < 1) {
        await this.raceIfPresent(idempotency);
        throw new EnrollmentError("PROPOSAL_NOT_PENDING");
      }
      throw new EnrollmentError("PROPOSAL_EXPIRED");
    };
    if (attempt.now >= row.expires_at) {
      return expirePendingProposal();
    }
    // A signed decision is a legitimate first Worker contact for `/approve`.
    // Keep this update-then-conditional-insert pair in the same D1 batch as
    // the binding, status change, Fellow/grant, and replay. It deliberately
    // avoids INSERT OR IGNORE so the schema's duplicate-insert guard can make
    // raw INSERT OR REPLACE unable to delete an accountable sponsor row.
    const sponsorBootstrapStatements: D1PreparedStatement[] = [
      sql(
        this.#db,
        "UPDATE sponsors SET last_seen_at = ? WHERE sponsor_id = ?",
        attempt.now,
        attempt.sponsorId,
      ),
      sql(
        this.#db,
        `INSERT INTO sponsors (sponsor_id, created_at, last_seen_at)
         SELECT ?, ?, ? WHERE changes() = 0`,
        attempt.sponsorId,
        attempt.now,
        attempt.now,
      ),
    ];
    const bindingStatements: D1PreparedStatement[] = bindsDeviceSponsor
      ? [
          sql(
            this.#db,
            `UPDATE enrollment_records SET sponsor_id = ?
             WHERE enrollment_id = ? AND sponsor_id = '' AND kind = 'device'
               AND EXISTS (
                 SELECT 1 FROM enrollment_proposals p
                 JOIN device_codes d ON d.enrollment_id = p.enrollment_id
                  WHERE p.enrollment_id = enrollment_records.enrollment_id
                    AND p.proposal_id = ? AND p.status = 'pending' AND p.expires_at > ?
                    AND d.expires_at > ?
               )`,
            attempt.sponsorId,
            attempt.enrollmentId,
            row.proposal_id,
            attempt.now,
            attempt.now,
          ),
        ]
      : [];

    if (attempt.decision.decision === "deny") {
      try {
        const proposalDecision = bindsDeviceSponsor
          ? sql(
              this.#db,
              `UPDATE enrollment_proposals SET status = 'denied'
               WHERE proposal_id = ? AND status = 'pending' AND expires_at > ?
                 AND changes() = 1
                 AND EXISTS (
                   SELECT 1 FROM enrollment_records e
                    WHERE e.enrollment_id = enrollment_proposals.enrollment_id
                      AND e.kind = 'device' AND e.sponsor_id = ?
                 )`,
              row.proposal_id,
              attempt.now,
              attempt.sponsorId,
            )
          : sql(
              this.#db,
              `UPDATE enrollment_proposals SET status = 'denied'
               WHERE proposal_id = ? AND status = 'pending' AND expires_at > ?`,
              row.proposal_id,
              attempt.now,
            );
        // A denied proposal must stay denied across a restore (p4b). Written
        // last, and only if the denial really committed in this batch.
        const denialJournal = deletionJournalStatement(
          this.#db,
          await createRetentionControlRecord({
            action: "cancel-enrollment",
            targetId: row.proposal_id,
            targetType: "enrollment",
            payload: { sponsor_id: attempt.sponsorId, status: "denied" },
            issuedAt: new Date(attempt.now).toISOString(),
          }),
          {
            sql: "EXISTS (SELECT 1 FROM enrollment_proposals WHERE proposal_id = ? AND status = 'denied')",
            bindings: [row.proposal_id],
          },
        );
        const statements = [
          ...sponsorBootstrapStatements,
          ...bindingStatements,
          proposalDecision,
          ...(idempotency === undefined ? [] : [this.idempotencyStatement(idempotency)]),
          denialJournal,
        ];
        const results = await this.#batch(statements);
        // A pre-existing sponsor makes the conditional INSERT a zero-change
        // no-op. Each later statement targets one product/replay row; its D1
        // count also includes the export revision trigger's writes.
        if (
          results
            .slice(sponsorBootstrapStatements.length, -1)
            .every((result) => result.meta.changes >= 1)
        ) {
          return;
        }
        await this.raceIfPresent(idempotency);
      } catch (error) {
        if (error instanceof EnrollmentError || error instanceof EnrollmentIdempotencyRaceError) {
          throw error;
        }
        await this.raceIfPresent(idempotency);
        if (isSponsorBootstrapRequiredFailure(error)) {
          throw new EnrollmentError("FELLOW_LIFECYCLE_NOT_CURRENT");
        }
        throw new EnrollmentPersistenceError(error);
      }
      throw new EnrollmentError("PROPOSAL_NOT_PENDING");
    }

    if (!proposalEvidenceIsValid(row)) throw new EnrollmentPersistenceError();
    const requested = requestedRecordWithEvidence(row);
    const { scopes, resources } = this.reducedGrant(requested, attempt.decision, attempt.now);
    if (
      resources.fellowGrantExpiresAt !== undefined &&
      attempt.now >= resources.fellowGrantExpiresAt
    ) {
      return expirePendingProposal();
    }
    const nextStatus = attempt.decision.decision === "approve" ? "approved" : "reduced";
    try {
      const proposalDecision = bindsDeviceSponsor
        ? sql(
            this.#db,
            `UPDATE enrollment_proposals
               SET status = ?, granted_scopes_json = ?, granted_resources_json = ?
             WHERE proposal_id = ? AND status = 'pending' AND expires_at > ?
               AND changes() = 1
               AND EXISTS (
                 SELECT 1 FROM enrollment_records e
                  WHERE e.enrollment_id = enrollment_proposals.enrollment_id
                    AND e.kind = 'device' AND e.sponsor_id = ?
               )`,
            nextStatus,
            encode(scopes),
            encode(resources),
            row.proposal_id,
            attempt.now,
            attempt.sponsorId,
          )
        : sql(
            this.#db,
            `UPDATE enrollment_proposals
               SET status = ?, granted_scopes_json = ?, granted_resources_json = ?
             WHERE proposal_id = ? AND status = 'pending' AND expires_at > ?`,
            nextStatus,
            encode(scopes),
            encode(resources),
            row.proposal_id,
            attempt.now,
          );
      const statements: D1PreparedStatement[] = [
        ...sponsorBootstrapStatements,
        ...bindingStatements,
        proposalDecision,
        sql(
          this.#db,
          `INSERT INTO enrollment_fellows (fellow_id, sponsor_id, name, model, harness, created_at)
           SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1`,
          row.fellow_id,
          attempt.sponsorId,
          row.name,
          row.model,
          row.harness,
          attempt.now,
        ),
        sql(
          this.#db,
          `INSERT INTO enrollment_grants (
             proposal_id, fellow_id, sponsor_id, granted_scopes_json, granted_resources_json, granted_at
           ) SELECT ?, ?, ?, ?, ?, ? WHERE changes() = 1`,
          row.proposal_id,
          row.fellow_id,
          attempt.sponsorId,
          encode(scopes),
          encode(resources),
          attempt.now,
        ),
      ];
      if (idempotency !== undefined) statements.push(this.idempotencyStatement(idempotency));
      const results = await this.#batch(statements);
      // The device-grant statement's AFTER trigger also writes the immutable
      // rate projection, so D1/Bun may report two affected rows for that one
      // statement. Every product statement must still change at least once.
      if (
        results.slice(sponsorBootstrapStatements.length).every((result) => result.meta.changes >= 1)
      ) {
        return;
      }
      await this.raceIfPresent(idempotency);
      throw new EnrollmentError("PROPOSAL_NOT_PENDING");
    } catch (error) {
      if (error instanceof EnrollmentError) throw error;
      if (error instanceof EnrollmentIdempotencyRaceError) throw error;
      // A concurrent winner under this key is authoritative even when this
      // batch happened to lose on a product constraint first. In particular,
      // one remaining Fellow slot can make the losing batch observe the cap;
      // a different request body under the winner's key is still an
      // idempotency conflict, not a capacity refusal.
      await this.raceIfPresent(idempotency);
      if (isSponsorBootstrapRequiredFailure(error)) {
        throw new EnrollmentError("FELLOW_LIFECYCLE_NOT_CURRENT");
      }
      if (isUniqueNameFailure(error)) throw new EnrollmentError("NAME_TAKEN");
      if (isSponsorEnrollmentRateFailure(error)) {
        throw await this.sponsorEnrollmentRateLimitError(attempt.sponsorId, attempt.now);
      }
      if (isActiveFellowCapFailure(error)) throw new EnrollmentError("FELLOW_CAP_REACHED");
      throw new EnrollmentPersistenceError(error);
    }
  }

  async approvalCard(
    enrollmentId: string,
    sponsorId: string,
    now: number,
  ): Promise<EnrollmentApprovalCard> {
    const row = await this.proposalByEnrollment(enrollmentId, sponsorId);
    if (row === null) throw new EnrollmentError("WRONG_PRINCIPAL");
    if (!proposalEvidenceIsValid(row)) throw new EnrollmentPersistenceError();
    const requested = requestedRecordWithEvidence(row);
    const grantExpiresAt = requested.requestedResources.fellowGrantExpiresAt;
    if (
      row.status === "pending" &&
      (now >= row.expires_at || (grantExpiresAt !== undefined && now >= grantExpiresAt))
    ) {
      await sql(this.#db, EXPIRE_PENDING_PROPOSAL_SQL, row.proposal_id).run();
      row.status = "expired";
    }
    const granted =
      row.status === "approved" || row.status === "reduced"
        ? {
            scopes:
              row.durable_granted_scopes_json === null
                ? null
                : parseScopes(row.durable_granted_scopes_json),
            resources:
              row.durable_granted_resources_json === null
                ? null
                : parseResources(row.durable_granted_resources_json),
          }
        : { scopes: null, resources: null };
    if (
      (row.status === "approved" || row.status === "reduced") &&
      (granted.scopes === null || granted.resources === null)
    ) {
      throw new EnrollmentPersistenceError();
    }
    return {
      enrollmentId: row.enrollment_id,
      proposalId: row.proposal_id,
      fellowId: row.fellow_id,
      status: proposalStatus(row.status),
      name: row.name,
      model: row.model,
      harness: row.harness,
      ...(row.reasoning_effort === null ? {} : { reasoningEffort: row.reasoning_effort }),
      ...(row.tools_note === null ? {} : { toolsNote: row.tools_note }),
      requestedScopes: requested.requestedScopes,
      requestedResources: requested.requestedResources,
      effectiveGrantedScopes: granted.scopes,
      effectiveGrantedResources: granted.resources,
      proposalExpiresAt: row.expires_at,
    };
  }

  async pendingApprovalCardsBySponsor(
    sponsorId: string,
    now: number,
  ): Promise<EnrollmentApprovalCard[]> {
    // Lazy-expiry sweep first, including a grant lifetime that elapsed before
    // approval. A sponsor must never be sent back to an impossible card.
    await sql(
      this.#db,
      `UPDATE enrollment_proposals SET status = 'expired'
        WHERE proposal_id IN (
          SELECT proposal.proposal_id
            FROM enrollment_proposals proposal
            JOIN enrollment_records enrollment
              ON enrollment.enrollment_id = proposal.enrollment_id
           WHERE enrollment.sponsor_id = ?
             AND proposal.status = 'pending'
             AND (
               proposal.expires_at <= ?
               OR (
                 json_type(
                   enrollment.requested_resources_json,
                   '$.fellowGrantExpiresAt'
                 ) = 'integer'
                 AND json_extract(
                   enrollment.requested_resources_json,
                   '$.fellowGrantExpiresAt'
                 ) <= ?
               )
             )
        )`,
      sponsorId,
      now,
      now,
    ).run();
    const rows = await sql(
      this.#db,
      `SELECT e.enrollment_id, e.sponsor_id, e.kind, e.secret_hash, e.secret_expires_at,
              e.requested_scopes_json, e.requested_resources_json, e.invalidated,
              e.secret_consumed_at, e.created_at AS record_created_at,
              (SELECT COUNT(*) FROM json_each(e.requested_resources_json))
                AS requested_resource_key_count,
              (SELECT COUNT(DISTINCT key) FROM json_each(e.requested_resources_json))
                AS requested_resource_distinct_key_count,
              p.proposal_id, p.fellow_id, p.name, p.model, p.harness, p.reasoning_effort, p.tools_note,
              p.created_at, p.expires_at, p.status
         FROM enrollment_records e
         JOIN enrollment_proposals p ON p.enrollment_id = e.enrollment_id
        WHERE e.sponsor_id = ? AND p.status = 'pending'
        ORDER BY p.created_at ASC
        LIMIT 100`,
      sponsorId,
    ).all<PendingProposalRow>();
    return checkedEnrollmentRows(rows).map((row) => {
      if (!proposalEvidenceIsValid(row)) throw new EnrollmentPersistenceError();
      const requested = requestedRecordWithEvidence(row);
      return {
        enrollmentId: row.enrollment_id,
        proposalId: row.proposal_id,
        fellowId: row.fellow_id,
        status: "pending" as const,
        name: row.name,
        model: row.model,
        harness: row.harness,
        ...(row.reasoning_effort === null ? {} : { reasoningEffort: row.reasoning_effort }),
        ...(row.tools_note === null ? {} : { toolsNote: row.tools_note }),
        requestedScopes: requested.requestedScopes,
        requestedResources: requested.requestedResources,
        effectiveGrantedScopes: null,
        effectiveGrantedResources: null,
        proposalExpiresAt: row.expires_at,
      };
    });
  }

  async fellowsBySponsor(
    sponsorId: string,
    now: number,
    after?: SponsorFellowCursorKey,
  ): Promise<SponsorFellowPage> {
    let rows: readonly FellowGrantRow[];
    try {
      const keyDiscovery =
        after === undefined
          ? `sponsor_fellow_keys AS MATERIALIZED (
               SELECT grant_key.proposal_id, grant_key.fellow_id, grant_key.sponsor_id,
                      grant_key.granted_scopes_json, grant_key.granted_resources_json,
                      grant_key.granted_at
                 FROM enrollment_grants AS grant_key
                      INDEXED BY enrollment_grants_sponsor_page_idx
                WHERE grant_key.sponsor_id = ?
                ORDER BY grant_key.granted_at DESC, grant_key.fellow_id ASC
                LIMIT ${SPONSOR_FELLOW_PAGE_SIZE + 1}
             )`
          : `same_timestamp_keys AS MATERIALIZED (
               SELECT grant_key.proposal_id, grant_key.fellow_id, grant_key.sponsor_id,
                      grant_key.granted_scopes_json, grant_key.granted_resources_json,
                      grant_key.granted_at
                 FROM enrollment_grants AS grant_key
                      INDEXED BY enrollment_grants_sponsor_page_idx
                WHERE grant_key.sponsor_id = ?
                  AND grant_key.granted_at = ?
                  AND grant_key.fellow_id > ?
                ORDER BY grant_key.granted_at DESC, grant_key.fellow_id ASC
                LIMIT ${SPONSOR_FELLOW_PAGE_SIZE + 1}
             ), older_timestamp_keys AS MATERIALIZED (
               SELECT grant_key.proposal_id, grant_key.fellow_id, grant_key.sponsor_id,
                      grant_key.granted_scopes_json, grant_key.granted_resources_json,
                      grant_key.granted_at
                 FROM enrollment_grants AS grant_key
                      INDEXED BY enrollment_grants_sponsor_page_idx
                WHERE grant_key.sponsor_id = ?
                  AND grant_key.granted_at < ?
                ORDER BY grant_key.granted_at DESC, grant_key.fellow_id ASC
                LIMIT ${SPONSOR_FELLOW_PAGE_SIZE + 1}
             ), sponsor_fellow_keys AS MATERIALIZED (
               SELECT proposal_id, fellow_id, sponsor_id, granted_scopes_json,
                      granted_resources_json, granted_at
                 FROM same_timestamp_keys
               UNION ALL
               SELECT proposal_id, fellow_id, sponsor_id, granted_scopes_json,
                      granted_resources_json, granted_at
                 FROM older_timestamp_keys
                ORDER BY granted_at DESC, fellow_id ASC
                LIMIT ${SPONSOR_FELLOW_PAGE_SIZE + 1}
             )`;
      const bindings =
        after === undefined
          ? [sponsorId, now, now, now, now]
          : [
              sponsorId,
              after.granted_at,
              after.fellow_id,
              sponsorId,
              after.granted_at,
              now,
              now,
              now,
              now,
            ];
      const result = await sql(
        this.#db,
        `WITH ${keyDiscovery}, sponsor_fellow_page AS MATERIALIZED (
			       SELECT fellow.fellow_id, fellow.name, fellow.model, fellow.harness, fellow.status,
			              grant_row.sponsor_id, grant_row.proposal_id AS grant_proposal_id,
			              grant_row.granted_scopes_json, grant_row.granted_resources_json,
			              grant_row.granted_at,
			              CASE WHEN fellow.fellow_id IS NOT NULL
			                     AND grant_proposal.proposal_id IS NOT NULL
			                     AND grant_enrollment.enrollment_id IS NOT NULL
			                     AND fellow.name COLLATE BINARY = grant_proposal.name COLLATE BINARY
			                     AND fellow.model = grant_proposal.model
			                     AND fellow.harness = grant_proposal.harness
			                     AND grant_proposal.granted_scopes_json = grant_row.granted_scopes_json
			                     AND grant_proposal.granted_resources_json = grant_row.granted_resources_json
			                     AND (
			                       grant_proposal.status IN ('approved', 'reduced')
			                       OR (
			                         grant_proposal.status = 'expired'
			                         AND grant_proposal.token_hash IS NULL
			                         AND grant_proposal.token_issued_at IS NULL
			                         AND json_type(
			                           grant_row.granted_resources_json,
			                           '$.fellowGrantExpiresAt'
			                         ) = 'integer'
			                       )
			                     )
			                   THEN 1 ELSE 0 END AS authority_valid
			         FROM sponsor_fellow_keys grant_row
			         LEFT JOIN enrollment_fellows fellow
			           ON fellow.fellow_id = grant_row.fellow_id
			          AND fellow.sponsor_id = grant_row.sponsor_id
			         LEFT JOIN enrollment_proposals grant_proposal
			           ON grant_proposal.proposal_id = grant_row.proposal_id
			          AND grant_proposal.fellow_id = grant_row.fellow_id
			         LEFT JOIN enrollment_records grant_enrollment
			           ON grant_enrollment.enrollment_id = grant_proposal.enrollment_id
			          AND (
			            grant_enrollment.sponsor_id = grant_row.sponsor_id
			            -- W3.8: an accepted transfer moved the grant; the original
			            -- enrollment record stays with the sponsor who approved it.
			            OR EXISTS (
			              SELECT 1 FROM sponsor_fellow_transfers moved
			               WHERE moved.fellow_id = grant_row.fellow_id
			                 AND moved.target_sponsor_id = grant_row.sponsor_id
			                 AND moved.status = 'accepted'))
			        ORDER BY grant_row.granted_at DESC, grant_row.fellow_id ASC
			        LIMIT ${SPONSOR_FELLOW_PAGE_SIZE + 1}
			     ), sponsor_fellows AS MATERIALIZED (
			       SELECT sponsor_fellow_page.*,
			              ROW_NUMBER() OVER (
			                ORDER BY granted_at DESC, fellow_id ASC
			              ) AS page_position
			         FROM sponsor_fellow_page
			     )
			   SELECT f.fellow_id, f.name, f.model, f.harness, f.status,
			          f.granted_scopes_json, f.granted_resources_json, f.granted_at,
			          c.credential_id, c.credential_profile, c.issued_at, c.expires_at,
			          c.last_used_at, f.page_position, f.authority_valid,
			          (${rebindableFellowSql("f", "f", "clock.at")}
			            AND NOT ${suspendedFellowSql("f")}) AS rebindable,
			          (${reinstatedFellowSql("f", "f.granted_at")}) AS reinstated,
			          ${transferSetGrantSql("f", "f.granted_at")} AS transferred
			     FROM sponsor_fellows f
			     CROSS JOIN (SELECT ? AS at) clock
			     LEFT JOIN enrollment_sponsor_security security ON security.sponsor_id = f.sponsor_id
			     LEFT JOIN fellow_tokens c INDEXED BY enrollment_credentials_sponsor_fellow_lifecycle_idx
			       ON c.fellow_id = f.fellow_id
			      AND c.sponsor_id = f.sponsor_id
			      AND f.page_position <= ${SPONSOR_FELLOW_PAGE_SIZE}
			      AND c.revoked_at IS NULL
			      AND c.expires_at > ?
			      AND c.issued_at <= ?
			      AND (
			        json_type(c.granted_resources_json, '$.fellowGrantExpiresAt') IS NULL
			        OR (
			          json_type(c.granted_resources_json, '$.fellowGrantExpiresAt') = 'integer'
			          AND json_extract(c.granted_resources_json, '$.fellowGrantExpiresAt') > ?
			        )
			      )
			      AND c.issued_at > COALESCE(security.panic_at, -1)
			      AND f.granted_at > COALESCE(security.panic_at, -1)
			      AND c.granted_scopes_json = f.granted_scopes_json
			      AND c.granted_resources_json = f.granted_resources_json
			      AND EXISTS (
			        SELECT 1
			          FROM enrollment_proposals grant_proposal
			          JOIN enrollment_records grant_enrollment
			            ON grant_enrollment.enrollment_id = grant_proposal.enrollment_id
			         WHERE grant_proposal.proposal_id = f.grant_proposal_id
			           AND grant_proposal.fellow_id = f.fellow_id
			           AND (
			             grant_enrollment.sponsor_id = f.sponsor_id
			             OR EXISTS (
			               SELECT 1 FROM sponsor_fellow_transfers moved
			                WHERE moved.fellow_id = f.fellow_id
			                  AND moved.target_sponsor_id = f.sponsor_id
			                  AND moved.status = 'accepted'))
			           AND f.name COLLATE BINARY = grant_proposal.name COLLATE BINARY
			           AND f.model = grant_proposal.model
			           AND f.harness = grant_proposal.harness
			           AND grant_proposal.status IN ('approved', 'reduced')
			           AND grant_proposal.granted_scopes_json = f.granted_scopes_json
			           AND grant_proposal.granted_resources_json = f.granted_resources_json
			           AND (
			             (c.proposal_id IS NULL AND c.credential_origin = 'harness-migration')
			             OR (
			               c.proposal_id = grant_proposal.proposal_id
			               AND c.credential_origin = 'enrollment'
			               AND grant_proposal.token_hash = c.token_hash
			               AND grant_proposal.token_issued_at = c.issued_at
			             )
			           )
			      )
			    ORDER BY f.granted_at DESC, f.fellow_id ASC, c.issued_at DESC, c.credential_id ASC
			    LIMIT 1501`,
        ...bindings,
      ).all<FellowGrantRow>();
      const grantRows = checkedEnrollmentRows(result);
      if (grantRows.length > 1501) {
        throw new EnrollmentPersistenceError();
      }
      rows = grantRows;
    } catch (error) {
      if (error instanceof EnrollmentPersistenceError) throw error;
      throw new EnrollmentPersistenceError(error);
    }

    const fellows = new Map<string, SponsorFellowRecord>();
    let hasNextPage = false;
    let pageTail: SponsorFellowRecord | undefined;
    for (const row of rows) {
      // Key discovery deliberately happens before authority joins so each D1
      // branch stays bounded on 0011's sponsor page index. A left join makes a
      // retained/corrupt key an operational failure instead of silently
      // filtering it out and falsely terminating or truncating history.
      if (row.authority_valid !== 1) throw new EnrollmentPersistenceError();
      if (
        !Number.isInteger(row.page_position) ||
        row.page_position < 1 ||
        row.page_position > SPONSOR_FELLOW_PAGE_SIZE + 1
      ) {
        throw new EnrollmentPersistenceError();
      }
      if (row.page_position > SPONSOR_FELLOW_PAGE_SIZE) {
        hasNextPage = true;
        continue;
      }
      let fellow = fellows.get(row.fellow_id);
      if (fellow === undefined) {
        let grantedScopes: readonly RequestedScope[];
        let grantedResources: EnrollmentResourceGrants;
        try {
          grantedScopes = parseScopes(row.granted_scopes_json);
          grantedResources = parseResources(row.granted_resources_json);
        } catch (error) {
          throw new EnrollmentPersistenceError(error);
        }
        fellow = {
          fellowId: row.fellow_id,
          name: row.name,
          model: row.model,
          harness: row.harness,
          status: row.status,
          grantedScopes,
          grantedResources,
          grantedAt: row.granted_at,
          credentials: [],
          ...(row.rebindable !== 1
            ? {}
            : {
                rebindBasis:
                  row.transferred === 1
                    ? ("received-by-transfer" as const)
                    : row.reinstated === 1
                      ? ("sponsor-reinstated" as const)
                      : ("no-live-token" as const),
              }),
        };
        fellows.set(row.fellow_id, fellow);
        pageTail = fellow;
      }
      if (
        row.credential_id === null ||
        row.credential_profile === null ||
        row.issued_at === null ||
        row.expires_at === null
      ) {
        continue;
      }
      (fellow.credentials as SponsorFellowRecord["credentials"][number][]).push({
        credentialId: row.credential_id,
        profile: row.credential_profile,
        issuedAt: row.issued_at,
        expiresAt: row.expires_at,
        ...(row.last_used_at === null ? {} : { lastUsedAt: row.last_used_at }),
        active: row.status === "active" || row.status === "suspicious_review",
      });
    }
    const page = [...fellows.values()];
    if (hasNextPage && pageTail === undefined) throw new EnrollmentPersistenceError();
    return {
      fellows: page,
      ...(hasNextPage && pageTail !== undefined
        ? { nextCursor: { granted_at: pageTail.grantedAt, fellow_id: pageTail.fellowId } }
        : {}),
    };
  }

  async deviceCreate(
    input: DeviceCreateInput,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<void> {
    const identifierCollisionPredicate = `
      EXISTS (SELECT 1 FROM enrollment_records WHERE enrollment_id = ?)
      OR EXISTS (
        SELECT 1 FROM enrollment_proposals
         WHERE proposal_id = ? OR enrollment_id = ? OR fellow_id = ? OR flow_handle_hash = ?
      )
      OR EXISTS (
        SELECT 1 FROM device_codes WHERE enrollment_id = ? OR user_code_hash = ?
      )`;
    const identifierBindings = [
      input.record.enrollmentId,
      input.proposal.proposalId,
      input.record.enrollmentId,
      input.proposal.fellowId,
      input.proposal.flowHandleHash,
      input.record.enrollmentId,
      input.userCodeHash,
    ] as const;
    try {
      const statements = [
        ...reclaimExpiredDeviceCodeStatements(
          this.#db,
          input.record.createdAt,
          input.reclaimBatchSize,
        ),
        sql(
          this.#db,
          `DELETE FROM device_start_attempts
            WHERE id IN (
              SELECT id FROM device_start_attempts
               WHERE attempted_at < ?
               ORDER BY attempted_at, id
               LIMIT ?
            )`,
          input.startWindowBeginning,
          input.reclaimBatchSize,
        ),
        sql(
          this.#db,
          `SELECT CASE WHEN ${identifierCollisionPredicate} THEN 1 ELSE 0 END AS collided`,
          ...identifierBindings,
        ),
        sql(
          this.#db,
          `INSERT INTO device_start_attempts (client_bucket, attempted_at)
           SELECT ?, ?
            WHERE NOT (${identifierCollisionPredicate})
              AND (
              SELECT COUNT(*) FROM device_start_attempts
               WHERE client_bucket = ?
                 AND attempted_at >= ?
                 AND attempted_at <= ?
            ) < ?`,
          input.clientBucket,
          input.record.createdAt,
          ...identifierBindings,
          input.clientBucket,
          input.startWindowBeginning,
          input.record.createdAt,
          input.startLimit,
        ),
        sql(
          this.#db,
          `INSERT INTO enrollment_records (
             enrollment_id, sponsor_id, secret_hash, secret_expires_at,
             requested_scopes_json, requested_resources_json, invalidated, created_at,
             kind, device_expires_at
           ) SELECT ?, '', ?, ?, ?, ?, 0, ?, 'device', ? WHERE changes() = 1`,
          input.record.enrollmentId,
          input.record.secretHash,
          input.record.secretExpiresAt,
          encode(input.record.requestedScopes),
          encode(input.record.requestedResources),
          input.record.createdAt,
          input.deviceExpiresAt,
        ),
        sql(
          this.#db,
          `INSERT INTO enrollment_proposals (
             proposal_id, enrollment_id, fellow_id, flow_handle_hash, name, model, harness,
             reasoning_effort, tools_note, created_at, expires_at, status, poll_interval_seconds
           ) SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ? WHERE changes() = 1`,
          input.proposal.proposalId,
          input.record.enrollmentId,
          input.proposal.fellowId,
          input.proposal.flowHandleHash,
          input.proposal.name,
          input.proposal.model,
          input.proposal.harness,
          input.proposal.reasoningEffort ?? null,
          input.proposal.toolsNote ?? null,
          input.proposal.createdAt,
          input.proposal.expiresAt,
          input.proposal.pollIntervalSeconds,
        ),
        sql(
          this.#db,
          `INSERT INTO device_codes (enrollment_id, user_code_hash, created_at, expires_at)
           SELECT ?, ?, ?, ? WHERE changes() = 1`,
          input.record.enrollmentId,
          input.userCodeHash,
          input.record.createdAt,
          input.deviceExpiresAt,
        ),
        ...(idempotency === undefined ? [] : [this.idempotencyStatement(idempotency)]),
      ];
      const results = await this.#batch(statements);
      const collisionRow = (results[3]?.results?.[0] ?? undefined) as
        | { readonly collided?: number }
        | undefined;
      if (collisionRow?.collided !== 0 && collisionRow?.collided !== 1) {
        throw new EnrollmentPersistenceError();
      }
      if (collisionRow.collided === 1) {
        await this.raceIfPresent(idempotency);
        throw new EnrollmentIdentifierCollisionError();
      }
      const rateReservation = results[4];
      if ((rateReservation?.meta.changes ?? 0) === 0) {
        // A same-key winner may have filled the final source slot after this
        // request's replay preflight. Exact replay/conflict takes precedence
        // over the coarse rate refusal whenever that winner committed.
        await this.raceIfPresent(idempotency);
        throw new EnrollmentError("DEVICE_START_RATE_LIMITED");
      }
      const productResults = results.slice(5);
      if (productResults.every((result) => result.meta.changes >= 1)) return;
      throw enrollmentChangedMeanwhile();
    } catch (error) {
      if (error instanceof EnrollmentError) throw error;
      if (error instanceof EnrollmentIdentifierCollisionError) throw error;
      if (error instanceof EnrollmentIdempotencyRaceError) throw error;
      await this.raceIfPresent(idempotency);
      if (error instanceof EnrollmentPersistenceError) throw error;
      throw new EnrollmentPersistenceError(error);
    }
  }

  async deviceLookup(attempt: DeviceLookupAttempt): Promise<EnrollmentApprovalCard> {
    const liveCodePredicate = `
      FROM device_codes d
      JOIN enrollment_records e ON e.enrollment_id = d.enrollment_id
      JOIN enrollment_proposals p ON p.enrollment_id = e.enrollment_id
     WHERE d.user_code_hash = ?
       AND d.expires_at > ?
       AND e.kind = 'device'
       AND e.sponsor_id = ''
       AND p.status = 'pending'
       AND p.expires_at > ?
       AND (
         json_type(e.requested_resources_json, '$.fellowGrantExpiresAt') IS NULL
         OR json_type(e.requested_resources_json, '$.fellowGrantExpiresAt') <> 'integer'
         OR json_extract(e.requested_resources_json, '$.fellowGrantExpiresAt') <= 0
         OR json_extract(e.requested_resources_json, '$.fellowGrantExpiresAt') > ?
       )`;
    let results: D1Result<unknown>[];
    try {
      results = await this.#batch([
        sql(
          this.#db,
          `DELETE FROM device_lookup_attempts
            WHERE id IN (
              SELECT id FROM device_lookup_attempts
               WHERE attempted_at < ?
               ORDER BY attempted_at, id
               LIMIT ?
            )`,
          attempt.windowBeginning,
          attempt.reclaimBatchSize,
        ),
        ...reclaimExpiredDeviceCodeStatements(this.#db, attempt.now, attempt.reclaimBatchSize),
        sql(
          this.#db,
          `UPDATE enrollment_proposals
              SET status = 'expired'
            WHERE status = 'pending'
              AND enrollment_id IN (
                SELECT d.enrollment_id
                  FROM device_codes d
                  JOIN enrollment_records e ON e.enrollment_id = d.enrollment_id
                 WHERE d.user_code_hash = ?
                   AND d.expires_at > ?
                   AND e.kind = 'device'
                   AND e.sponsor_id = ''
                   AND json_type(
                     e.requested_resources_json,
                     '$.fellowGrantExpiresAt'
                   ) = 'integer'
                   AND json_extract(
                     e.requested_resources_json,
                     '$.fellowGrantExpiresAt'
                   ) > 0
                   AND json_extract(
                     e.requested_resources_json,
                     '$.fellowGrantExpiresAt'
                   ) <= ?
              )`,
          attempt.userCodeHash,
          attempt.now,
          attempt.now,
        ),
        sql(
          this.#db,
          `SELECT COUNT(*) AS failures FROM device_lookup_attempts
            WHERE sponsor_id = ? AND success = 0
              AND attempted_at >= ? AND attempted_at <= ?`,
          attempt.sponsorId,
          attempt.windowBeginning,
          attempt.now,
        ),
        sql(
          this.#db,
          `SELECT e.enrollment_id, e.sponsor_id, e.kind, e.secret_hash, e.secret_expires_at,
                  e.requested_scopes_json, e.requested_resources_json, e.invalidated,
                  e.secret_consumed_at, e.created_at AS record_created_at,
                  (SELECT COUNT(*) FROM json_each(e.requested_resources_json))
                    AS requested_resource_key_count,
                  (SELECT COUNT(DISTINCT key) FROM json_each(e.requested_resources_json))
                    AS requested_resource_distinct_key_count,
                  p.proposal_id, p.fellow_id, p.name, p.model, p.harness, p.reasoning_effort, p.tools_note,
                  p.created_at, p.expires_at, p.status
             ${liveCodePredicate}
              AND (
                SELECT COUNT(*) FROM device_lookup_attempts
                 WHERE sponsor_id = ? AND success = 0
                   AND attempted_at >= ? AND attempted_at <= ?
              ) < ?`,
          attempt.userCodeHash,
          attempt.now,
          attempt.now,
          attempt.now,
          attempt.sponsorId,
          attempt.windowBeginning,
          attempt.now,
          attempt.failureLimit,
        ),
        sql(
          this.#db,
          `INSERT INTO device_lookup_attempts (sponsor_id, attempted_at, success)
           SELECT ?, ?, 0
            WHERE NOT EXISTS (SELECT 1 ${liveCodePredicate})
              AND (
              SELECT COUNT(*) FROM device_lookup_attempts
               WHERE sponsor_id = ? AND success = 0
                 AND attempted_at >= ? AND attempted_at <= ?
            ) < ?`,
          attempt.sponsorId,
          attempt.now,
          attempt.userCodeHash,
          attempt.now,
          attempt.now,
          attempt.now,
          attempt.sponsorId,
          attempt.windowBeginning,
          attempt.now,
          attempt.failureLimit,
        ),
      ]);
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
    const countRow = (results[4]?.results?.[0] ?? undefined) as
      | { readonly failures?: number }
      | undefined;
    if (countRow === undefined || !Number.isSafeInteger(countRow.failures)) {
      throw new EnrollmentPersistenceError();
    }
    if ((countRow.failures ?? 0) >= attempt.failureLimit) {
      throw new EnrollmentError("DEVICE_LOOKUP_LOCKED");
    }
    const row = (results[5]?.results?.[0] ?? undefined) as PendingProposalRow | undefined;
    const outcome = results[6];
    const outcomeChanges = outcome?.meta.changes ?? -1;
    if (row === undefined) {
      if (outcomeChanges !== 1) throw new EnrollmentPersistenceError();
      throw new EnrollmentError("DEVICE_CODE_UNKNOWN");
    }
    if (outcomeChanges !== 0) throw new EnrollmentPersistenceError();
    if (!proposalEvidenceIsValid(row)) throw new EnrollmentPersistenceError();
    const requested = requestedRecordWithEvidence(row);
    return {
      enrollmentId: row.enrollment_id,
      proposalId: row.proposal_id,
      fellowId: row.fellow_id,
      status: "pending" as const,
      name: row.name,
      model: row.model,
      harness: row.harness,
      ...(row.reasoning_effort === null ? {} : { reasoningEffort: row.reasoning_effort }),
      ...(row.tools_note === null ? {} : { toolsNote: row.tools_note }),
      requestedScopes: requested.requestedScopes,
      requestedResources: requested.requestedResources,
      effectiveGrantedScopes: null,
      effectiveGrantedResources: null,
      proposalExpiresAt: row.expires_at,
    };
  }

  async deviceApprovalCardForDecision(
    enrollmentId: string,
    now: number,
  ): Promise<EnrollmentApprovalCard> {
    const card = await this.deviceCardByEnrollmentForDecision(enrollmentId, now);
    if (card === undefined) throw new EnrollmentError("PAIRING_INVALID");
    return card;
  }

  private async deviceCardByEnrollmentForDecision(
    enrollmentId: string,
    now: number,
  ): Promise<EnrollmentApprovalCard | undefined> {
    const row = await sql(
      this.#db,
      `SELECT e.enrollment_id, e.sponsor_id, e.kind, e.secret_hash, e.secret_expires_at,
              e.requested_scopes_json, e.requested_resources_json, e.invalidated,
              e.secret_consumed_at, e.created_at AS record_created_at,
              (SELECT COUNT(*) FROM json_each(e.requested_resources_json))
                AS requested_resource_key_count,
              (SELECT COUNT(DISTINCT key) FROM json_each(e.requested_resources_json))
                AS requested_resource_distinct_key_count,
              p.proposal_id, p.fellow_id, p.name, p.model, p.harness, p.reasoning_effort, p.tools_note,
              p.created_at, p.expires_at, p.status
         FROM enrollment_records e
         JOIN enrollment_proposals p ON p.enrollment_id = e.enrollment_id
         JOIN device_codes d ON d.enrollment_id = e.enrollment_id
        WHERE e.enrollment_id = ? AND e.kind = 'device' AND e.sponsor_id = ''
          AND d.expires_at > ?`,
      enrollmentId,
      now,
    ).first<PendingProposalRow>();
    if (row === null) return undefined;
    if (!proposalEvidenceIsValid(row)) throw new EnrollmentPersistenceError();
    const requested = requestedRecordWithEvidence(row);
    const requestedResources = requested.requestedResources;
    if (
      row.status === "pending" &&
      (now >= row.expires_at ||
        (requestedResources.fellowGrantExpiresAt !== undefined &&
          now >= requestedResources.fellowGrantExpiresAt))
    ) {
      await sql(this.#db, EXPIRE_PENDING_PROPOSAL_SQL, row.proposal_id).run();
      row.status = "expired";
    }
    return {
      enrollmentId: row.enrollment_id,
      proposalId: row.proposal_id,
      fellowId: row.fellow_id,
      status: row.status,
      name: row.name,
      model: row.model,
      harness: row.harness,
      ...(row.reasoning_effort === null ? {} : { reasoningEffort: row.reasoning_effort }),
      ...(row.tools_note === null ? {} : { toolsNote: row.tools_note }),
      requestedScopes: requested.requestedScopes,
      requestedResources,
      effectiveGrantedScopes: null,
      effectiveGrantedResources: null,
      proposalExpiresAt: row.expires_at,
    };
  }

  async bootstrapSponsor(sponsorId: string, now: number): Promise<boolean> {
    try {
      const current = await sql(
        this.#db,
        "SELECT tombstoned_at FROM sponsors WHERE sponsor_id = ?",
        sponsorId,
      ).first<{ tombstoned_at: number | null }>();
      if (current !== null && current.tombstoned_at !== null) {
        throw new EnrollmentError("SPONSOR_ACCOUNT_DELETED");
      }
    } catch (error) {
      if (error instanceof EnrollmentError) throw error;
    }

    // UPDATE first distinguishes an existing row from an absent one; the
    // conditional INSERT then creates only the latter in the same batch. This
    // avoids INSERT OR IGNORE so the schema can reject raw INSERT OR REPLACE of
    // a sponsor that already anchors enrollment authority.
    const results = await this.#batch([
      sql(this.#db, "UPDATE sponsors SET last_seen_at = ? WHERE sponsor_id = ?", now, sponsorId),
      sql(
        this.#db,
        `INSERT INTO sponsors (sponsor_id, created_at, last_seen_at)
         SELECT ?, ?, ? WHERE changes() = 0`,
        sponsorId,
        now,
        now,
      ),
    ]);
    const insert = results[1];
    return (insert?.meta.changes ?? 0) >= 1;
  }

  async revokeCredential(attempt: CredentialRevokeAttempt): Promise<LifecycleCommandResult> {
    const reservedHead = await this.acquireLifecycleLease(
      attempt.sponsorId,
      attempt.eventId,
      attempt.effectiveAt,
    );
    let committed = false;
    try {
      let current: LifecycleCredentialRow | null;
      try {
        current = await sql(
          this.#db,
          `SELECT sponsor.lifecycle_seq, security.panic_at,
                  credential.issued_at, credential.last_used_at
             FROM sponsors sponsor
             JOIN fellow_tokens credential ON credential.sponsor_id = sponsor.sponsor_id
             LEFT JOIN enrollment_sponsor_security security
               ON security.sponsor_id = sponsor.sponsor_id
            WHERE sponsor.sponsor_id = ?
              AND credential.fellow_id = ?
              AND credential.credential_id = ?
              AND credential.revoked_at IS NULL`,
          attempt.sponsorId,
          attempt.fellowId,
          attempt.credentialId,
        ).first<LifecycleCredentialRow>();
      } catch (error) {
        throw new EnrollmentPersistenceError(error);
      }
      if (current === null) {
        throw new EnrollmentError("FELLOW_LIFECYCLE_NOT_CURRENT");
      }
      if (
        !Number.isSafeInteger(current.lifecycle_seq) ||
        current.lifecycle_seq !== reservedHead ||
        !Number.isSafeInteger(current.issued_at) ||
        (current.last_used_at !== null && !Number.isSafeInteger(current.last_used_at))
      ) {
        throw enrollmentChangedMeanwhile();
      }
      if (attempt.effectiveAt < current.issued_at) {
        throw new EnrollmentError("FELLOW_LIFECYCLE_NOT_CURRENT");
      }
      const result = {
        sponsorSeq: reservedHead + 1,
        effectiveAt: attempt.effectiveAt,
      } satisfies LifecycleCommandResult;
      const replay = await attempt.replayFor?.(result);
      committed = await this.commitLifecycleCommand(
        sql(
          this.#db,
          `INSERT INTO fellow_lifecycle_events (
             event_id, sponsor_id, sponsor_seq, action, fellow_id, credential_id,
             from_status, to_status, effective_at, review_from, request_id, created_at
           ) VALUES (?, ?, ?, 'credential-revoked', ?, ?, NULL, NULL, ?, NULL, ?, ?)`,
          attempt.eventId,
          attempt.sponsorId,
          result.sponsorSeq,
          attempt.fellowId,
          attempt.credentialId,
          attempt.effectiveAt,
          attempt.requestId,
          attempt.effectiveAt,
        ),
        replay,
        // A restore from a snapshot taken before this revocation must not
        // reactivate the credential (p4b deletion-safe restore).
        deletionJournalStatement(
          this.#db,
          await createRetentionControlRecord({
            action: "revoke-credential",
            targetId: attempt.credentialId,
            targetType: "credential",
            payload: { fellow_id: attempt.fellowId, sponsor_id: attempt.sponsorId },
            issuedAt: new Date(attempt.effectiveAt).toISOString(),
          }),
        ),
      );
      if (committed) return result;
      throw enrollmentChangedMeanwhile();
    } finally {
      if (!committed) await this.releaseLifecycleLease(attempt.sponsorId, attempt.eventId);
    }
  }

  async transitionFellow(attempt: FellowLifecycleAttempt): Promise<LifecycleCommandResult> {
    const reservedHead = await this.acquireLifecycleLease(
      attempt.sponsorId,
      attempt.eventId,
      attempt.effectiveAt,
    );
    let committed = false;
    try {
      let current: LifecycleFellowRow | null;
      try {
        current = await sql(
          this.#db,
          `SELECT sponsor.lifecycle_seq, security.panic_at, fellow.status, fellow.created_at,
                  fellow.status_changed_at,
                  MAX(fellow.created_at, COALESCE((
                    SELECT MIN(credential.issued_at) FROM fellow_tokens credential
                     WHERE credential.fellow_id = fellow.fellow_id
                  ), fellow.created_at)) AS review_from
             FROM sponsors sponsor
             JOIN enrollment_fellows fellow ON fellow.sponsor_id = sponsor.sponsor_id
             LEFT JOIN enrollment_sponsor_security security
               ON security.sponsor_id = sponsor.sponsor_id
            WHERE sponsor.sponsor_id = ? AND fellow.fellow_id = ?`,
          attempt.sponsorId,
          attempt.fellowId,
        ).first<LifecycleFellowRow>();
      } catch (error) {
        throw new EnrollmentPersistenceError(error);
      }
      if (current === null) {
        throw new EnrollmentError("FELLOW_LIFECYCLE_NOT_CURRENT");
      }
      if (
        !Number.isSafeInteger(current.lifecycle_seq) ||
        current.lifecycle_seq !== reservedHead ||
        !Number.isSafeInteger(current.review_from) ||
        !Number.isSafeInteger(current.created_at) ||
        (current.status_changed_at !== null && !Number.isSafeInteger(current.status_changed_at))
      ) {
        throw enrollmentChangedMeanwhile();
      }
      if (
        attempt.effectiveAt < current.created_at ||
        !fellowLifecycleTransitionAllowed(current.status, attempt.toStatus)
      ) {
        throw new EnrollmentError("FELLOW_LIFECYCLE_NOT_CURRENT");
      }
      const effectiveAt = Math.max(
        attempt.effectiveAt,
        current.status_changed_at ?? current.created_at,
      );
      const result = {
        sponsorSeq: reservedHead + 1,
        effectiveAt,
      } satisfies LifecycleCommandResult;
      const replay = await attempt.replayFor?.(result);
      committed = await this.commitLifecycleCommand(
        sql(
          this.#db,
          `INSERT INTO fellow_lifecycle_events (
             event_id, sponsor_id, sponsor_seq, action, fellow_id, credential_id,
             from_status, to_status, effective_at, review_from, request_id, created_at
           ) VALUES (?, ?, ?, 'fellow-status-changed', ?, NULL, ?, ?, ?, ?, ?, ?)`,
          attempt.eventId,
          attempt.sponsorId,
          result.sponsorSeq,
          attempt.fellowId,
          current.status,
          attempt.toStatus,
          effectiveAt,
          attempt.toStatus === "compromised" ? current.review_from : null,
          attempt.requestId,
          effectiveAt,
        ),
        replay,
        attempt.toStatus === "revoked"
          ? await this.revocationJournal(
              { sponsorId: attempt.sponsorId, fellowId: attempt.fellowId },
              effectiveAt,
            )
          : [],
      );
      if (committed) return result;
      throw enrollmentChangedMeanwhile();
    } finally {
      if (!committed) await this.releaseLifecycleLease(attempt.sponsorId, attempt.eventId);
    }
  }

  async panicSponsor(attempt: SponsorPanicAttempt): Promise<LifecycleCommandResult> {
    const reservedHead = await this.acquireLifecycleLease(
      attempt.sponsorId,
      attempt.eventId,
      attempt.effectiveAt,
    );
    let committed = false;
    try {
      let current: LifecycleSponsorRow | null;
      try {
        current = await sql(
          this.#db,
          `SELECT sponsor.lifecycle_seq, security.panic_at
             FROM sponsors sponsor
             LEFT JOIN enrollment_sponsor_security security
               ON security.sponsor_id = sponsor.sponsor_id
            WHERE sponsor.sponsor_id = ?`,
          attempt.sponsorId,
        ).first<LifecycleSponsorRow>();
      } catch (error) {
        throw new EnrollmentPersistenceError(error);
      }
      if (current === null) {
        throw new EnrollmentError("FELLOW_LIFECYCLE_NOT_CURRENT");
      }
      if (
        !Number.isSafeInteger(current.lifecycle_seq) ||
        current.lifecycle_seq !== reservedHead ||
        (current.panic_at !== null && !Number.isSafeInteger(current.panic_at))
      ) {
        throw enrollmentChangedMeanwhile();
      }
      const effectiveAt = Math.max(attempt.effectiveAt, (current.panic_at ?? -1) + 1);
      const result = {
        sponsorSeq: reservedHead + 1,
        effectiveAt,
      } satisfies LifecycleCommandResult;
      const replay = await attempt.replayFor?.(result);
      committed = await this.commitLifecycleCommand(
        sql(
          this.#db,
          `INSERT INTO fellow_lifecycle_events (
             event_id, sponsor_id, sponsor_seq, action, fellow_id, credential_id,
             from_status, to_status, effective_at, review_from, request_id, created_at
           ) VALUES (?, ?, ?, 'sponsor-panic', NULL, NULL, NULL, NULL, ?, NULL, ?, ?)`,
          attempt.eventId,
          attempt.sponsorId,
          result.sponsorSeq,
          effectiveAt,
          attempt.requestId,
          effectiveAt,
        ),
        replay,
        await this.revocationJournal({ sponsorId: attempt.sponsorId }, effectiveAt),
        await sponsorNotificationStatements(this.#db, this.#notifications, {
          emailClass: "security_alert",
          idempotencyKey: `ops7:security_alert:panic:${attempt.eventId}`,
          causalEventId: attempt.eventId,
          sponsorId: attempt.sponsorId,
          guard: "previous-write",
          actionPath: "/console",
          summaryLabel: "Emergency panic revocation completed",
          referenceId: attempt.eventId,
          occurredAt: effectiveAt,
        }),
      );
      if (committed) return result;
      throw enrollmentChangedMeanwhile();
    } finally {
      if (!committed) await this.releaseLifecycleLease(attempt.sponsorId, attempt.eventId);
    }
  }

  async overrideSponsorFellowCap(
    attempt: OperatorFellowCapOverrideAttempt,
  ): Promise<OperatorFellowCapOverrideResult> {
    let current: OperatorFellowCapRow | null;
    try {
      current = await sql(
        this.#db,
        `SELECT active_fellow_limit, fellow_cap_seq
           FROM sponsors
          WHERE sponsor_id = ?`,
        attempt.sponsorId,
      ).first<OperatorFellowCapRow>();
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
    if (
      current === null ||
      !Number.isSafeInteger(current.active_fellow_limit) ||
      current.active_fellow_limit < 5 ||
      current.active_fellow_limit > 500 ||
      !Number.isSafeInteger(current.fellow_cap_seq) ||
      current.fellow_cap_seq < 0 ||
      current.fellow_cap_seq >= Number.MAX_SAFE_INTEGER ||
      current.active_fellow_limit !== attempt.expectedActiveFellowLimit ||
      current.fellow_cap_seq !== attempt.expectedSponsorSeq ||
      current.active_fellow_limit === attempt.activeFellowLimit
    ) {
      throw new EnrollmentError("OPERATOR_FELLOW_CAP_NOT_CURRENT");
    }
    const result = {
      sponsorSeq: attempt.expectedSponsorSeq + 1,
      previousActiveFellowLimit: current.active_fellow_limit,
      activeFellowLimit: attempt.activeFellowLimit,
      effectiveAt: attempt.effectiveAt,
    } satisfies OperatorFellowCapOverrideResult;
    const replay = await attempt.replayFor?.(result);
    try {
      const results = await this.#batch([
        sql(
          this.#db,
          `INSERT INTO sponsor_fellow_cap_audit_events (
             audit_event_id, sponsor_id, operator_id, sponsor_seq,
             previous_active_fellow_limit, active_fellow_limit, reason,
             step_up_authenticated_at, signer_kid, request_id, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          attempt.auditEventId,
          attempt.sponsorId,
          attempt.operatorId,
          result.sponsorSeq,
          result.previousActiveFellowLimit,
          result.activeFellowLimit,
          attempt.reason,
          attempt.stepUpAuthenticatedAt,
          attempt.signerKid,
          attempt.requestId,
          result.effectiveAt,
        ),
        ...(replay === undefined ? [] : [this.idempotencyStatement(replay)]),
      ]);
      if ((results[0]?.meta.changes ?? 0) < 1) {
        await this.raceIfPresent(replay);
        throw new EnrollmentError("OPERATOR_FELLOW_CAP_NOT_CURRENT");
      }
      if (replay !== undefined && (results[1]?.meta.changes ?? 0) !== 1) {
        await this.raceIfPresent(replay);
        throw enrollmentChangedMeanwhile();
      }
      return result;
    } catch (error) {
      if (error instanceof EnrollmentError || error instanceof EnrollmentIdempotencyRaceError) {
        throw error;
      }
      await this.raceIfPresent(replay);
      if (isOperatorFellowCapStateFailure(error)) {
        throw new EnrollmentError("OPERATOR_FELLOW_CAP_NOT_CURRENT");
      }
      throw new EnrollmentPersistenceError(error);
    }
  }

  async sponsorFellowCap(sponsorId: string): Promise<OperatorFellowCapState> {
    let current: OperatorFellowCapRow | null;
    try {
      current = await sql(
        this.#db,
        `SELECT active_fellow_limit, fellow_cap_seq
           FROM sponsors
          WHERE sponsor_id = ?`,
        sponsorId,
      ).first<OperatorFellowCapRow>();
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
    if (
      current === null ||
      !Number.isSafeInteger(current.active_fellow_limit) ||
      current.active_fellow_limit < 5 ||
      current.active_fellow_limit > 500 ||
      !Number.isSafeInteger(current.fellow_cap_seq) ||
      current.fellow_cap_seq < 0 ||
      current.fellow_cap_seq > Number.MAX_SAFE_INTEGER
    ) {
      throw new EnrollmentError("OPERATOR_FELLOW_CAP_NOT_CURRENT");
    }
    return {
      activeFellowLimit: current.active_fellow_limit,
      sponsorSeq: current.fellow_cap_seq,
    };
  }

  async sponsorFellowCapAudit(
    sponsorId: string,
    after?: OperatorFellowCapAuditCursorKey,
  ): Promise<OperatorFellowCapAuditPage> {
    let rows: readonly OperatorFellowCapAuditRow[];
    try {
      const statement =
        after === undefined
          ? sql(
              this.#db,
              `SELECT audit_event_id, sponsor_id, operator_id, sponsor_seq,
                      previous_active_fellow_limit, active_fellow_limit, reason,
                      step_up_authenticated_at, signer_kid, created_at AS effective_at
                 FROM sponsor_fellow_cap_audit_events INDEXED BY sponsor_fellow_cap_audit_events_sponsor_seq_idx
                WHERE sponsor_id = ?
                ORDER BY sponsor_seq DESC
                LIMIT ${OPERATOR_FELLOW_CAP_AUDIT_PAGE_SIZE + 1}`,
              sponsorId,
            )
          : sql(
              this.#db,
              `SELECT audit_event_id, sponsor_id, operator_id, sponsor_seq,
                      previous_active_fellow_limit, active_fellow_limit, reason,
                      step_up_authenticated_at, signer_kid, created_at AS effective_at
                 FROM sponsor_fellow_cap_audit_events INDEXED BY sponsor_fellow_cap_audit_events_sponsor_seq_idx
                WHERE sponsor_id = ? AND sponsor_seq < ?
                ORDER BY sponsor_seq DESC
                LIMIT ${OPERATOR_FELLOW_CAP_AUDIT_PAGE_SIZE + 1}`,
              sponsorId,
              after.sponsor_seq,
            );
      const result = await statement.all<OperatorFellowCapAuditRow>();
      rows = checkedEnrollmentRows(result);
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
    const window = rows.map((row): OperatorFellowCapAuditRecord => {
      const parsed = OperatorFellowCapAuditEventSchema.safeParse({
        audit_event_id: row.audit_event_id,
        sponsor_id: row.sponsor_id,
        operator_id: row.operator_id,
        sponsor_seq: row.sponsor_seq,
        previous_active_fellow_limit: row.previous_active_fellow_limit,
        active_fellow_limit: row.active_fellow_limit,
        reason: row.reason,
        step_up_authenticated_at: row.step_up_authenticated_at,
        signer_kid: row.signer_kid,
        effective_at: row.effective_at,
      });
      if (!parsed.success) throw new EnrollmentPersistenceError();
      return {
        auditEventId: parsed.data.audit_event_id,
        sponsorId: parsed.data.sponsor_id,
        operatorId: parsed.data.operator_id,
        sponsorSeq: parsed.data.sponsor_seq,
        previousActiveFellowLimit: parsed.data.previous_active_fellow_limit,
        activeFellowLimit: parsed.data.active_fellow_limit,
        reason: parsed.data.reason,
        stepUpAuthenticatedAt: parsed.data.step_up_authenticated_at,
        signerKid: parsed.data.signer_kid,
        effectiveAt: parsed.data.effective_at,
      };
    });
    const hasNext = window.length > OPERATOR_FELLOW_CAP_AUDIT_PAGE_SIZE;
    const auditEvents = hasNext ? window.slice(0, -1) : window;
    const final = auditEvents.at(-1);
    return {
      auditEvents,
      ...(hasNext && final !== undefined ? { nextCursor: { sponsor_seq: final.sponsorSeq } } : {}),
    };
  }

  async capsule(enrollmentId: string, now: number): Promise<EnrollmentCapsule> {
    const row = await sql(
      this.#db,
      `SELECT enrollment_id, sponsor_id, kind, secret_hash, secret_expires_at,
              requested_scopes_json, requested_resources_json, invalidated, secret_consumed_at,
              created_at AS record_created_at,
              (SELECT COUNT(*) FROM json_each(requested_resources_json))
                AS requested_resource_key_count,
              (SELECT COUNT(DISTINCT key) FROM json_each(requested_resources_json))
                AS requested_resource_distinct_key_count
         FROM enrollment_records
        WHERE enrollment_id = ? AND invalidated = 0 AND secret_consumed_at IS NULL
          AND typeof(secret_expires_at) = 'integer'
          AND secret_expires_at BETWEEN 1 AND 9007199254740991
          AND secret_expires_at > ?`,
      enrollmentId,
      now,
    ).first<RecordAuthorityEvidenceRow>();
    if (row === null) throw new EnrollmentError("PAIRING_INVALID");
    if (!recordEvidenceIsValid(row)) throw new EnrollmentPersistenceError();
    requestedRecordWithEvidence(row);
    return {
      enrollmentId: row.enrollment_id,
      secretExpiresAt: row.secret_expires_at,
    };
  }

  async poll(attempt: PollAttempt): Promise<PollDecision> {
    for (let retry = 0; retry < 2; retry += 1) {
      const row = await this.proposalByFlow(attempt.flowHandleHash);
      if (row === null) throw new EnrollmentError("FLOW_INVALID");
      if (row.token_hash !== null) return { kind: "already-issued" };
      if (!proposalEvidenceIsValid(row)) throw new EnrollmentPersistenceError();
      const requested = requestedRecordWithEvidence(row);
      const requestedResources = requested.requestedResources;
      if (
        row.status === "pending" &&
        (attempt.now >= row.expires_at ||
          (requestedResources.fellowGrantExpiresAt !== undefined &&
            attempt.now >= requestedResources.fellowGrantExpiresAt))
      ) {
        const decision: PollDecision = { kind: "expired" };
        const idempotency = await attempt.replayFor?.(decision);
        try {
          const statements = [
            sql(this.#db, EXPIRE_PENDING_PROPOSAL_SQL, row.proposal_id),
            ...(idempotency === undefined ? [] : [this.idempotencyStatement(idempotency)]),
          ];
          const results = await this.#batch(statements);
          if (results.every((result) => result.meta.changes >= 1)) return decision;
          await this.raceIfPresent(idempotency);
          continue;
        } catch (error) {
          if (error instanceof EnrollmentIdempotencyRaceError) throw error;
          await this.raceIfPresent(idempotency);
          throw new EnrollmentPersistenceError(error);
        }
      }
      if (row.enrollment_kind === "device") {
        if (row.device_record_expires_at === null) throw new EnrollmentError("FLOW_INVALID");
        if (row.device_mapping_expires_at === null) {
          if (
            row.device_mapping_reclaimed_at === null ||
            attempt.now < row.device_record_expires_at
          ) {
            throw new EnrollmentError("FLOW_INVALID");
          }
        } else if (
          row.device_mapping_reclaimed_at !== null ||
          row.device_mapping_expires_at !== row.device_record_expires_at
        ) {
          throw new EnrollmentError("FLOW_INVALID");
        }
        if (attempt.now >= row.device_record_expires_at) {
          // This is expiry of the short device mapping, not yet a durable
          // proposal terminal state. Persisting it under the stable poll key
          // would replay past the proposal's 24-hour expiry and prevent the
          // required status transition below from ever running.
          return { kind: "expired" };
        }
      }
      if (row.status === "pending") {
        const pacing = nextEnrollmentPollPacing({
          lastPollAt: row.last_poll_at ?? undefined,
          pollIntervalSeconds: row.poll_interval_seconds,
          now: attempt.now,
        });
        const decision: PollDecision =
          pacing.kind === "slow-down"
            ? { kind: "slow-down", retryAfterSeconds: pacing.retryAfterSeconds }
            : { kind: "pending", retryAfterSeconds: pacing.retryAfterSeconds };
        try {
          const [result] = await this.#batch([
            sql(
              this.#db,
              `UPDATE enrollment_proposals
                 SET poll_interval_seconds = ?, last_poll_at = ?
               WHERE proposal_id = ? AND status = 'pending'
                 AND ((last_poll_at IS NULL AND ? IS NULL) OR last_poll_at = ?)`,
              pacing.retryAfterSeconds,
              attempt.now,
              row.proposal_id,
              row.last_poll_at,
              row.last_poll_at,
            ),
          ]);
          if (result?.meta.changes === 1) return decision;
          continue;
        } catch (error) {
          throw new EnrollmentPersistenceError(error);
        }
      }
      if (row.status === "denied" || row.status === "expired") {
        const decision: PollDecision = {
          kind: row.status === "denied" ? "denied" : "expired",
        };
        const idempotency = await attempt.replayFor?.(decision);
        if (idempotency === undefined) return decision;
        try {
          const [result] = await this.#batch([this.standaloneIdempotencyStatement(idempotency)]);
          if (result?.meta.changes === 1) return decision;
          await this.raceIfPresent(idempotency);
          throw enrollmentChangedMeanwhile();
        } catch (error) {
          if (error instanceof EnrollmentIdempotencyRaceError) throw error;
          await this.raceIfPresent(idempotency);
          throw new EnrollmentPersistenceError(error);
        }
      }
      if (row.durable_granted_resources_json === null) {
        throw new EnrollmentPersistenceError();
      }
      if (row.durable_granted_scopes_json === null) {
        throw new EnrollmentPersistenceError();
      }
      if (
        typeof row.durable_granted_at !== "number" ||
        !Number.isSafeInteger(row.durable_granted_at) ||
        row.durable_granted_at < row.created_at ||
        row.durable_granted_at >= row.expires_at ||
        attempt.now < row.durable_granted_at
      ) {
        throw new EnrollmentPersistenceError();
      }
      if (row.sponsor_panic_at !== null && row.durable_granted_at <= row.sponsor_panic_at) {
        throw new EnrollmentError("FLOW_INVALID");
      }
      if (
        row.granted_scopes_json === null ||
        row.granted_resources_json === null ||
        row.granted_scopes_json !== row.durable_granted_scopes_json ||
        row.granted_resources_json !== row.durable_granted_resources_json
      ) {
        throw new EnrollmentPersistenceError();
      }
      const durableScopes = parseScopes(row.durable_granted_scopes_json);
      const durableResources = parseResources(row.durable_granted_resources_json);
      if (
        (row.status !== "approved" && row.status !== "reduced") ||
        !enrollmentGrantIsWithinRequest({
          status: row.status,
          requestedScopes: requested.requestedScopes,
          requestedResources,
          grantedScopes: durableScopes,
          grantedResources: durableResources,
        })
      ) {
        throw new EnrollmentPersistenceError();
      }
      if (
        durableResources.fellowGrantExpiresAt !== undefined &&
        attempt.now >= durableResources.fellowGrantExpiresAt
      ) {
        const decision: PollDecision = { kind: "expired" };
        const idempotency = await attempt.replayFor?.(decision);
        try {
          const statements = [
            sql(
              this.#db,
              `UPDATE enrollment_proposals
                  SET status = 'expired'
                WHERE proposal_id = ? AND status IN ('approved', 'reduced')
                  AND token_hash IS NULL`,
              row.proposal_id,
            ),
            ...(idempotency === undefined ? [] : [this.idempotencyStatement(idempotency)]),
          ];
          const results = await this.#batch(statements);
          if (results.every((result) => result.meta.changes >= 1)) return decision;
          await this.raceIfPresent(idempotency);
          continue;
        } catch (error) {
          if (error instanceof EnrollmentIdempotencyRaceError) throw error;
          await this.raceIfPresent(idempotency);
          throw new EnrollmentPersistenceError(error);
        }
      }
      const issued = await attempt.createToken();
      const decision: PollDecision = { kind: "issued", token: issued.token };
      const idempotency = await attempt.replayFor?.(decision);
      try {
        const statements: D1PreparedStatement[] = [
          sql(
            this.#db,
            `UPDATE enrollment_proposals
               SET token_hash = ?, token_issued_at = ?
             WHERE proposal_id = ? AND status = ? AND token_hash IS NULL
               AND enrollment_id = ?
               AND fellow_id = ?
               AND flow_handle_hash = ?
               AND name = ?
               AND model = ?
               AND harness = ?
               AND created_at = ?
               AND expires_at = ?
               AND granted_scopes_json = ?
               AND granted_resources_json = ?
               AND EXISTS (
                 SELECT 1
                   FROM enrollment_records current_record
                   JOIN enrollment_grants current_grant
                     ON current_grant.proposal_id = enrollment_proposals.proposal_id
                   JOIN enrollment_fellows current_fellow
                     ON current_fellow.fellow_id = current_grant.fellow_id
                    AND current_fellow.sponsor_id = current_grant.sponsor_id
                  WHERE current_record.enrollment_id = enrollment_proposals.enrollment_id
                    AND current_record.sponsor_id = ?
                    AND current_record.kind = ?
                    AND current_record.created_at = ?
                    AND current_record.requested_scopes_json = ?
                    AND current_record.requested_resources_json = ?
                    AND current_grant.fellow_id = ?
                    AND current_grant.sponsor_id = current_record.sponsor_id
                    AND current_grant.granted_scopes_json = ?
                    AND current_grant.granted_resources_json = ?
                    AND current_grant.granted_at = ?
                    AND current_grant.granted_at > COALESCE((
                      SELECT panic_at FROM enrollment_sponsor_security
                       WHERE sponsor_id = current_grant.sponsor_id
                    ), -1)
                    AND current_fellow.name COLLATE BINARY = ? COLLATE BINARY
                    AND current_fellow.model = ?
                    AND current_fellow.harness = ?
                    AND current_fellow.status IN ('active', 'suspicious_review')
               )`,
            issued.tokenHash,
            attempt.now,
            row.proposal_id,
            row.status,
            row.enrollment_id,
            row.fellow_id,
            row.flow_handle_hash,
            row.name,
            row.model,
            row.harness,
            row.created_at,
            row.expires_at,
            row.granted_scopes_json,
            row.granted_resources_json,
            row.sponsor_id,
            row.kind,
            row.record_created_at,
            row.requested_scopes_json,
            row.requested_resources_json,
            row.fellow_id,
            row.durable_granted_scopes_json,
            row.durable_granted_resources_json,
            row.durable_granted_at,
            row.name,
            row.model,
            row.harness,
          ),
          sql(
            this.#db,
            `INSERT INTO fellow_tokens (
				   credential_id, proposal_id, fellow_id, sponsor_id, token_hash,
				   granted_scopes_json, granted_resources_json, issued_at, expires_at,
				   credential_profile
				 ) SELECT ?, p.proposal_id, g.fellow_id, g.sponsor_id, ?,
				          g.granted_scopes_json, g.granted_resources_json, ?, ?, 'bearer'
                 FROM enrollment_proposals p
                 JOIN enrollment_grants g ON g.proposal_id = p.proposal_id
                WHERE p.proposal_id = ? AND changes() = 1`,
            `cred-${row.proposal_id}`,
            issued.tokenHash,
            attempt.now,
            attempt.now + FELLOW_TOKEN_TTL_MS,
            row.proposal_id,
          ),
        ];
        if (idempotency !== undefined) statements.push(this.idempotencyStatement(idempotency));
        const results = await this.#batch(statements);
        if (results.every((result) => result.meta.changes === 1)) return decision;
        await this.raceIfPresent(idempotency);
      } catch (error) {
        if (error instanceof EnrollmentIdempotencyRaceError) throw error;
        // A concurrent winner under this key stays authoritative even when this
        // batch lost on the credential cap first: a different body under the
        // winner's key is an idempotency conflict, not a capacity refusal. So
        // the race check keeps its precedence, exactly as at the Fellow-cap
        // site above.
        await this.raceIfPresent(idempotency);
        // The cap is enforced by a BEFORE INSERT trigger inside this same D1
        // batch, so the abort already rolled the credential back. Name it here
        // or it degrades into an untyped persistence failure and the sponsor
        // sees a 500 for a decision the platform made deliberately.
        if (isFellowCredentialCapFailure(error)) {
          throw new EnrollmentError("FELLOW_CREDENTIAL_CAP_REACHED");
        }
        // The sponsor made a rebind for this Fellow, because nobody had collected
        // this token. Only one of the two ways may end in a token (0192).
        if (String(error).includes("enrollment token was replaced by a rebind")) {
          throw new EnrollmentError("FLOW_INVALID");
        }
        throw new EnrollmentPersistenceError(error);
      }
    }
    const final = await this.proposalByFlow(attempt.flowHandleHash);
    if (final !== null && final.token_hash !== null) return { kind: "already-issued" };
    // nzee: both pacing CAS attempts can lose when three or more polls of one
    // flow handle race (an agent retrying on timeout is enough). If the final
    // read shows the row still healthy and pending — evidence intact, not
    // expired, device mapping unbroken, sponsor panic absent — the handle is
    // VALID and the honest answer is coarse back-pressure at the current
    // interval, never a 400 that calls a legitimate poller's handle invalid.
    // Anything suspicious below keeps the original FLOW_INVALID semantics.
    if (
      final !== null &&
      final.status === "pending" &&
      proposalEvidenceIsValid(final) &&
      attempt.now < final.expires_at &&
      final.sponsor_panic_at === null &&
      (final.enrollment_kind !== "device" ||
        (final.device_record_expires_at !== null &&
          attempt.now < final.device_record_expires_at &&
          (final.device_mapping_expires_at !== null ||
            (final.device_mapping_reclaimed_at !== null &&
              attempt.now >= final.device_mapping_reclaimed_at))))
    ) {
      return {
        kind: "slow-down",
        retryAfterSeconds: Math.max(1, final.poll_interval_seconds),
      };
    }
    throw new EnrollmentError("FLOW_INVALID");
  }

  async nameHeld(name: string): Promise<boolean> {
    try {
      const row = await sql(
        this.#db,
        "SELECT 1 AS held FROM enrollment_fellows WHERE name = ? COLLATE NOCASE LIMIT 1",
        name,
      ).first<{ held: number }>();
      return row !== null;
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
  }

  async availabilitySuggestions(name: string): Promise<readonly string[]> {
    const stem = suggestedNameStem(name);
    // One statement. The suffix series is generated inside SQLite and each
    // candidate is probed against the NOCASE unique index on
    // `enrollment_fellows.name`, so the Worker issues a single query and binds
    // five parameters however dense the namespace is. D1 allows 50 queries and
    // 100 bound parameters per invocation; a per-candidate or batched shape
    // breaches the first at saturation, which is exactly when it must not.
    //
    // What is bounded here is what crosses the Worker boundary: at most
    // `limit` rows are ever returned and held in Worker memory. The work inside
    // SQLite is not flat: the engine walks the series and performs one indexed
    // probe per candidate. Keeping this as one join is substantially faster at
    // saturation than a correlated lookup inside each recursive step. The seed
    // is explicitly cast because real D1 binds JavaScript numbers as SQL REAL;
    // without it, concatenation emits `fellow-2.0` while bun:sqlite emits
    // `fellow-2`, and the production name law correctly rejects that drift.
    //
    // Comparing generated text to stored text is also what retires a whole
    // class of parsing bugs: `<stem>-02`, `<stem>-foo` and `<stem>-2-alpha` are
    // simply names that never equal any generated candidate, so none of them
    // can suppress a free suffix, and ordering is integer ordering rather than
    // the lexicographic order that comparing stored text would have imposed.
    const limit = SUGGESTION_COUNT + SUGGESTION_POLICY_OVERFETCH;
    // The query — and reading its result shape — is the only part wrapped. A
    // transport, SQL or malformed-response failure becomes the store's typed
    // operational refusal, carrying none of the driver's text. The policy
    // invariant below raises the same type deliberately, and is deliberately
    // outside this block: re-wrapping it here would erase the distinction
    // between "D1 failed" and "SQL and the name policy disagree".
    let candidates: readonly { readonly name: string }[];
    try {
      const rows = await sql(
        this.#db,
        `WITH RECURSIVE suggestion(suffix) AS (
           SELECT CAST(? AS INTEGER)
           UNION ALL
           SELECT suggestion.suffix + 1
             FROM suggestion
            WHERE suggestion.suffix < CAST(? AS INTEGER)
         )
         SELECT ? || suggestion.suffix AS name
           FROM suggestion
           LEFT JOIN enrollment_fellows AS held
             ON held.name = ? || suggestion.suffix COLLATE NOCASE
          WHERE held.name IS NULL
          ORDER BY suggestion.suffix
          LIMIT ?`,
        FIRST_SUGGESTION_SUFFIX,
        MAX_SUGGESTION_SUFFIX,
        `${stem}-`,
        `${stem}-`,
        limit,
      ).all<{ name: string }>();
      candidates = checkedEnrollmentRows(rows);
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }

    // Defense in depth: SQL knows occupancy, the name policy lives here, and
    // the policy is re-applied to every candidate before it is offered.
    const suggestions: string[] = [];
    for (const row of candidates) {
      if (fellowNameRefusal(row.name) !== undefined) continue;
      suggestions.push(row.name);
      if (suggestions.length === SUGGESTION_COUNT) return suggestions;
    }
    // Short of three. That is the honest answer only when the statement had
    // nothing further to offer. A full page means the policy filter removed
    // more than the over-fetch was proven to cover, so SQL and this policy
    // disagree about the candidate space — refuse rather than quietly return
    // two suggestions and let a caller read that as a saturated range.
    if (candidates.length >= limit) throw new EnrollmentPersistenceError();
    return suggestions;
  }

  async authenticateCredential(
    tokenHash: string,
    now: number,
    expectedProfile: FellowCredentialProfile,
  ): Promise<FellowCredentialBinding | undefined> {
    const requestedAuthorityRelation = `FROM enrollment_grants authority_grant
                          JOIN enrollment_proposals authority_proposal
                            ON authority_proposal.proposal_id = authority_grant.proposal_id
                          JOIN enrollment_records authority_enrollment
                            ON authority_enrollment.enrollment_id = authority_proposal.enrollment_id
                         WHERE authority_grant.fellow_id = fellow_tokens.fellow_id
                           AND authority_grant.sponsor_id = fellow_tokens.sponsor_id
                           AND authority_grant.granted_scopes_json = fellow_tokens.granted_scopes_json
                           AND authority_grant.granted_resources_json = fellow_tokens.granted_resources_json`;
    const bindingColumns = `fellow_id, credential_id, sponsor_id,
			        (SELECT name FROM enrollment_fellows
			          WHERE fellow_id = fellow_tokens.fellow_id) AS name,
			        (SELECT model FROM enrollment_fellows
			          WHERE fellow_id = fellow_tokens.fellow_id) AS model,
			        (SELECT harness FROM enrollment_fellows
			          WHERE fellow_id = fellow_tokens.fellow_id) AS harness,
			        (SELECT status FROM enrollment_fellows
			          WHERE fellow_id = fellow_tokens.fellow_id) AS status,
			        granted_scopes_json, granted_resources_json, token_hash, issued_at,
				        expires_at, last_used_at, revoked_at, credential_profile,
                (SELECT authority_proposal.status ${requestedAuthorityRelation}) AS proposal_status,
                (SELECT authority_enrollment.requested_scopes_json ${requestedAuthorityRelation})
                  AS requested_scopes_json,
                (SELECT authority_enrollment.requested_resources_json ${requestedAuthorityRelation})
                  AS requested_resources_json,
                (SELECT authority_enrollment.created_at ${requestedAuthorityRelation})
                  AS requested_record_created_at,
                (SELECT COUNT(*) FROM json_each(
                  (SELECT authority_enrollment.requested_resources_json ${requestedAuthorityRelation})
                )) AS requested_resource_key_count,
                (SELECT COUNT(DISTINCT key) FROM json_each(
                  (SELECT authority_enrollment.requested_resources_json ${requestedAuthorityRelation})
                )) AS requested_resource_distinct_key_count`;
    const bindingPredicate = `token_hash = ?
			        AND credential_profile = ?
			        AND revoked_at IS NULL
			        AND issued_at <= ?
			        AND expires_at > ?
			        AND (
			          json_type(granted_resources_json, '$.fellowGrantExpiresAt') IS NULL
			          OR json_type(granted_resources_json, '$.fellowGrantExpiresAt') <> 'integer'
			          OR json_extract(granted_resources_json, '$.fellowGrantExpiresAt') <= 0
			          OR json_extract(granted_resources_json, '$.fellowGrantExpiresAt') > ?
			        )
		        AND issued_at > COALESCE((
			          SELECT panic_at FROM enrollment_sponsor_security
			           WHERE sponsor_id = fellow_tokens.sponsor_id
			        ), -1)
		        AND EXISTS (
			          SELECT 1
			            FROM enrollment_fellows fellow
			            JOIN enrollment_grants grant_row
			              ON grant_row.fellow_id = fellow.fellow_id
			             AND grant_row.sponsor_id = fellow.sponsor_id
			            JOIN enrollment_proposals grant_proposal
			              ON grant_proposal.proposal_id = grant_row.proposal_id
			            JOIN enrollment_records grant_enrollment
			              ON grant_enrollment.enrollment_id = grant_proposal.enrollment_id
		           WHERE fellow.fellow_id = fellow_tokens.fellow_id
		             AND fellow.sponsor_id = fellow_tokens.sponsor_id
			             AND grant_proposal.fellow_id = fellow.fellow_id
			             AND (
			               (
			                 grant_enrollment.sponsor_id = fellow.sponsor_id
			                 AND grant_row.granted_at >= grant_proposal.created_at
			                 AND grant_row.granted_at < grant_proposal.expires_at
			                 -- x223: a grant a transfer set is never the original
			                 -- enrollment's, even back with that sponsor.
			                 AND NOT EXISTS (
			                   SELECT 1 FROM sponsor_fellow_transfers returned
			                    WHERE returned.fellow_id = fellow.fellow_id
			                      AND returned.status = 'accepted'
			                      AND returned.resolved_at = grant_row.granted_at
			                 )
			               )
			               -- dwml: the grant an accepted transfer moved to this sponsor
			               -- (granted_at = that acceptance) admits only the fresh
			               -- harness-migration credential a redeemed rebind of that
			               -- same transfer names (x223, 0089).
			               OR (
			                 fellow_tokens.proposal_id IS NULL
			                 AND fellow_tokens.credential_origin = 'harness-migration'
			                 AND EXISTS (
			                   SELECT 1
			                     FROM sponsor_fellow_transfers moved
			                     JOIN fellow_rebinds rebind
			                       ON rebind.transfer_id = moved.transfer_id
			                    WHERE moved.fellow_id = fellow.fellow_id
			                      AND moved.target_sponsor_id = fellow.sponsor_id
			                      AND moved.status = 'accepted'
			                      AND moved.resolved_at = grant_row.granted_at
			                      AND rebind.credential_id = fellow_tokens.credential_id
			                      AND rebind.fellow_id = fellow.fellow_id
			                      AND rebind.sponsor_id = fellow.sponsor_id
			                      AND rebind.status = 'redeemed'
			                 )
			               )
			             )
			             AND fellow.name COLLATE BINARY = grant_proposal.name COLLATE BINARY
			             AND fellow.model = grant_proposal.model
			             AND fellow.harness = grant_proposal.harness
			             AND fellow.status IN ('active', 'suspicious_review')
			             AND grant_proposal.status IN ('approved', 'reduced')
			             AND grant_proposal.granted_scopes_json = grant_row.granted_scopes_json
			             AND grant_proposal.granted_resources_json = grant_row.granted_resources_json
			             AND grant_row.granted_scopes_json = fellow_tokens.granted_scopes_json
			             AND grant_row.granted_resources_json = fellow_tokens.granted_resources_json
			             AND NOT EXISTS (
			               SELECT 1
			                 FROM json_each(grant_row.granted_scopes_json) granted_scope
			                WHERE NOT EXISTS (
			                  SELECT 1
			                    FROM json_each(grant_enrollment.requested_scopes_json) requested_scope
			                   WHERE requested_scope.value = granted_scope.value
			                )
			             )
			             AND NOT EXISTS (
			               SELECT 1
			                 FROM json_each(grant_row.granted_resources_json) granted_resource
			                WHERE (
			                  granted_resource.key IN ('problemBinding', 'firstDirective')
			                  AND (
			                    json_type(
			                      grant_enrollment.requested_resources_json,
			                      '$.' || granted_resource.key
			                    ) IS NULL
			                    OR json_extract(
			                      grant_enrollment.requested_resources_json,
			                      '$.' || granted_resource.key
			                    ) IS NOT granted_resource.value
			                  )
			                )
			                   OR (
			                     granted_resource.key IN (
			                       'eventBudget', 'artifactBudgetBytes', 'fellowGrantExpiresAt'
			                     )
			                     AND json_type(
			                       grant_enrollment.requested_resources_json,
			                       '$.' || granted_resource.key
			                     ) IS NOT NULL
			                     AND granted_resource.value > json_extract(
			                       grant_enrollment.requested_resources_json,
			                       '$.' || granted_resource.key
			                     )
			                   )
			             )
			             AND NOT EXISTS (
			               SELECT 1
			                 FROM json_each(grant_enrollment.requested_resources_json) requested_resource
			                WHERE requested_resource.key IN (
			                  'eventBudget', 'artifactBudgetBytes', 'fellowGrantExpiresAt'
			                )
			                  AND json_type(
			                    grant_row.granted_resources_json,
			                    '$.' || requested_resource.key
			                  ) IS NULL
			             )
			             AND (
			               grant_proposal.status <> 'reduced'
			               OR json_array_length(grant_row.granted_scopes_json)
			                    < json_array_length(grant_enrollment.requested_scopes_json)
			               OR EXISTS (
			                 SELECT 1
			                   FROM json_each(grant_enrollment.requested_resources_json) requested_resource
			                  WHERE requested_resource.key IN ('problemBinding', 'firstDirective')
			                    AND json_type(
			                      grant_row.granted_resources_json,
			                      '$.' || requested_resource.key
			                    ) IS NULL
			               )
			               OR EXISTS (
			                 SELECT 1
			                   FROM json_each(grant_enrollment.requested_resources_json) requested_resource
			                  WHERE requested_resource.key IN (
			                    'eventBudget', 'artifactBudgetBytes', 'fellowGrantExpiresAt'
			                  )
			                    AND json_extract(
			                      grant_row.granted_resources_json,
			                      '$.' || requested_resource.key
			                    ) < requested_resource.value
			               )
			               OR EXISTS (
			                 SELECT 1
			                   FROM json_each(grant_row.granted_resources_json) granted_resource
			                  WHERE granted_resource.key IN (
			                    'eventBudget', 'artifactBudgetBytes', 'fellowGrantExpiresAt'
			                  )
			                    AND json_type(
			                      grant_enrollment.requested_resources_json,
			                      '$.' || granted_resource.key
			                    ) IS NULL
			               )
			             )
			             AND (
			               grant_proposal.status <> 'approved'
			               OR (
			                 json_array_length(grant_row.granted_scopes_json)
			                   = json_array_length(grant_enrollment.requested_scopes_json)
			                 AND (
			                   SELECT COUNT(*) FROM json_each(grant_row.granted_resources_json)
			                 ) = (
			                   SELECT COUNT(*) FROM json_each(grant_enrollment.requested_resources_json)
			                 )
			                 AND NOT EXISTS (
			                   SELECT 1
			                     FROM json_each(grant_row.granted_resources_json) granted_resource
			                    WHERE json_type(
			                      grant_enrollment.requested_resources_json,
			                      '$.' || granted_resource.key
			                    ) IS NOT granted_resource.type
			                       OR json_extract(
			                         grant_enrollment.requested_resources_json,
			                         '$.' || granted_resource.key
			                       ) IS NOT granted_resource.value
			                 )
			               )
			             )
			             AND typeof(grant_row.granted_at) = 'integer'
			             AND grant_row.granted_at BETWEEN 1 AND 9007199254740991
			             AND grant_row.granted_at > COALESCE((
			               SELECT panic_at FROM enrollment_sponsor_security
			                WHERE sponsor_id = grant_row.sponsor_id
			             ), -1)
			             AND fellow_tokens.issued_at >= grant_row.granted_at
			             AND (
			               (fellow_tokens.proposal_id IS NULL
			                 AND fellow_tokens.credential_origin = 'harness-migration')
			               OR (
			                 fellow_tokens.proposal_id = grant_proposal.proposal_id
			                 AND fellow_tokens.credential_origin = 'enrollment'
			                 AND grant_proposal.token_hash = fellow_tokens.token_hash
			                 AND grant_proposal.token_issued_at = fellow_tokens.issued_at
			               )
			             )
		        )`;
    const authorizationValues = [tokenHash, expectedProfile, now, now, now] as const;
    let candidate: CredentialRow | null;
    try {
      candidate = await sql(
        this.#db,
        `SELECT ${bindingColumns} FROM fellow_tokens WHERE ${bindingPredicate}`,
        ...authorizationValues,
      ).first<CredentialRow>();
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
    if (candidate === null) return undefined;
    if (
      !credentialBindingIdentityIsValid(candidate) ||
      !credentialBindingEvidenceIsValid(candidate)
    ) {
      throw new StoredCredentialDamagedError(candidate.fellow_id);
    }
    let grantedScopes: readonly RequestedScope[];
    let grantedResources: EnrollmentResourceGrants;
    let requestedScopes: readonly RequestedScope[];
    let requestedResources: EnrollmentResourceGrants;
    try {
      grantedScopes = parseScopes(candidate.granted_scopes_json);
      grantedResources = parseResources(candidate.granted_resources_json);
      requestedScopes = parseScopes(candidate.requested_scopes_json);
      requestedResources = parseResources(candidate.requested_resources_json);
    } catch {
      throw new StoredCredentialDamagedError(candidate.fellow_id);
    }
    if (
      candidate.requested_resource_key_count !== candidate.requested_resource_distinct_key_count ||
      !Number.isSafeInteger(candidate.requested_record_created_at) ||
      candidate.requested_record_created_at < 1 ||
      (requestedResources.fellowGrantExpiresAt !== undefined &&
        (requestedResources.fellowGrantExpiresAt <= candidate.requested_record_created_at ||
          requestedResources.fellowGrantExpiresAt - candidate.requested_record_created_at >
            FELLOW_TOKEN_TTL_MS)) ||
      !enrollmentGrantIsWithinRequest({
        status: candidate.proposal_status,
        requestedScopes,
        requestedResources,
        grantedScopes,
        grantedResources,
      })
    ) {
      throw new StoredCredentialDamagedError(candidate.fellow_id);
    }
    const updateBindingPredicate = `${bindingPredicate}
      AND EXISTS (
        SELECT 1
          FROM enrollment_grants current_grant
          JOIN enrollment_proposals current_proposal
            ON current_proposal.proposal_id = current_grant.proposal_id
          JOIN enrollment_records current_enrollment
            ON current_enrollment.enrollment_id = current_proposal.enrollment_id
         WHERE current_grant.fellow_id = fellow_tokens.fellow_id
           AND current_grant.sponsor_id = fellow_tokens.sponsor_id
           AND current_grant.granted_scopes_json = fellow_tokens.granted_scopes_json
           AND current_grant.granted_resources_json = fellow_tokens.granted_resources_json
           AND current_enrollment.requested_scopes_json = ?
           AND current_enrollment.requested_resources_json = ?
           AND current_enrollment.created_at = ?
      )`;
    let row: CredentialRow | null;
    try {
      row = await sql(
        this.#db,
        `UPDATE fellow_tokens
			        SET last_used_at = MAX(COALESCE(last_used_at, issued_at), ?)
				      WHERE ${updateBindingPredicate}
				      RETURNING ${bindingColumns}`,
        now,
        ...authorizationValues,
        candidate.requested_scopes_json,
        candidate.requested_resources_json,
        candidate.requested_record_created_at,
      ).first<CredentialRow>();
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
    if (row === null) return undefined;
    return {
      fellowId: row.fellow_id,
      credentialId: row.credential_id,
      sponsorId: row.sponsor_id,
      name: row.name,
      model: row.model,
      harness: row.harness,
      grantedScopes,
      grantedResources,
      tokenHash: row.token_hash,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
      lastUsedAt: row.last_used_at ?? undefined,
      revokedAt: row.revoked_at ?? undefined,
      credentialProfile: row.credential_profile,
      fellowStatus: row.status,
    };
  }

  async idempotencyReplay(
    attempt: IdempotencyAttempt,
  ): Promise<EnrollmentIdempotencyReplay | undefined> {
    let row: IdempotencyRow | null;
    try {
      row = await sql(
        this.#db,
        `SELECT request_digest, response_ciphertext, response_initialization_vector, expires_at
           FROM enrollment_idempotency
          WHERE scope = ? AND principal_scope = ? AND idempotency_key = ? AND expires_at > ?`,
        attempt.scope,
        attempt.principalScope,
        attempt.key,
        attempt.now,
      ).first<IdempotencyRow>();
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
    if (row === null) return undefined;
    if (!constantTimeEqual(row.request_digest, attempt.digest)) {
      throw new EnrollmentError("IDEMPOTENCY_CONFLICT");
    }
    return {
      digest: row.request_digest,
      encryptedResponse: {
        ciphertext: row.response_ciphertext,
        initializationVector: row.response_initialization_vector,
      },
    };
  }

  private async acquireLifecycleLease(
    sponsorId: string,
    eventId: string,
    effectiveAt: number,
  ): Promise<number> {
    const expiresAt = effectiveAt + LIFECYCLE_LEASE_TTL_MS;
    if (!Number.isSafeInteger(expiresAt)) throw new EnrollmentPersistenceError();
    for (let attempt = 0; attempt < MAX_LIFECYCLE_LEASE_ATTEMPTS; attempt += 1) {
      let row: { lifecycle_seq: number } | null;
      try {
        row = await sql(
          this.#db,
          `UPDATE sponsors
              SET lifecycle_lease_token = ?, lifecycle_lease_expires_at = ?
            WHERE sponsor_id = ?
              AND (lifecycle_lease_token IS NULL
                OR lifecycle_lease_expires_at <= ?
                OR lifecycle_lease_token = ?)
            RETURNING lifecycle_seq`,
          eventId,
          expiresAt,
          sponsorId,
          effectiveAt,
          eventId,
        ).first<{ lifecycle_seq: number }>();
      } catch (error) {
        await this.releaseLifecycleLease(sponsorId, eventId);
        throw new EnrollmentPersistenceError(error);
      }
      if (row !== null) {
        if (!Number.isSafeInteger(row.lifecycle_seq) || row.lifecycle_seq < 0) {
          await this.releaseLifecycleLease(sponsorId, eventId);
          throw new EnrollmentPersistenceError();
        }
        return row.lifecycle_seq;
      }
      if (attempt === 0) {
        let sponsor: { sponsor_id: string } | null;
        try {
          sponsor = await sql(
            this.#db,
            "SELECT sponsor_id FROM sponsors WHERE sponsor_id = ?",
            sponsorId,
          ).first<{ sponsor_id: string }>();
        } catch (error) {
          throw new EnrollmentPersistenceError(error);
        }
        if (sponsor === null) throw new EnrollmentError("FELLOW_LIFECYCLE_NOT_CURRENT");
      }
      if (attempt + 1 < MAX_LIFECYCLE_LEASE_ATTEMPTS) {
        await new Promise<void>((resolve) =>
          setTimeout(resolve, lifecycleLeaseRetryDelay(eventId, attempt)),
        );
      }
    }
    throw new EnrollmentError("LIFECYCLE_BUSY");
  }

  private async releaseLifecycleLease(sponsorId: string, eventId: string): Promise<void> {
    try {
      await sql(
        this.#db,
        `UPDATE sponsors
            SET lifecycle_lease_token = NULL, lifecycle_lease_expires_at = NULL
          WHERE sponsor_id = ? AND lifecycle_lease_token = ?`,
        sponsorId,
        eventId,
      ).run();
    } catch {
      // A failed command remains unauthorized and the short lease is reclaimable.
    }
  }

  /** Journal a transfer resolution so a restore cannot reopen the offer. The
   * row is written only if this batch's guarded UPDATE really resolved it. */
  private async transferResolutionJournal(
    transferId: string,
    status: "cancelled" | "rejected",
    now: number,
  ): Promise<D1PreparedStatement> {
    return deletionJournalStatement(
      this.#db,
      await createRetentionControlRecord({
        action: "cancel-transfer",
        targetId: transferId,
        targetType: "transfer",
        payload: { status },
        issuedAt: new Date(now).toISOString(),
      }),
      {
        sql: "EXISTS (SELECT 1 FROM sponsor_fellow_transfers WHERE transfer_id = ? AND status = ? AND resolved_at = ?)",
        bindings: [transferId, status, now],
      },
    );
  }

  /** One journaled revoke-credential control per credential live now in this
   * scope, so a restore from before the revocation cannot reactivate any of
   * them (p4b). Tokens issued after the command are legitimately live. */
  private async revocationJournal(
    scope: { readonly sponsorId: string; readonly fellowId?: string },
    effectiveAt: number,
    when?: Parameters<typeof deletionJournalStatement>[2],
  ): Promise<D1PreparedStatement[]> {
    const rows = await sql(
      this.#db,
      `SELECT credential_id, fellow_id FROM fellow_tokens
        WHERE sponsor_id = ? AND revoked_at IS NULL AND (? IS NULL OR fellow_id = ?)
        ORDER BY credential_id`,
      scope.sponsorId,
      scope.fellowId ?? null,
      scope.fellowId ?? null,
    ).all<{ credential_id: string; fellow_id: string }>();
    const issuedAt = new Date(effectiveAt).toISOString();
    const statements: D1PreparedStatement[] = [];
    for (const row of checkedEnrollmentRows(rows)) {
      statements.push(
        deletionJournalStatement(
          this.#db,
          await createRetentionControlRecord({
            action: "revoke-credential",
            targetId: row.credential_id,
            targetType: "credential",
            payload: { fellow_id: row.fellow_id, sponsor_id: scope.sponsorId },
            issuedAt,
          }),
          when,
        ),
      );
    }
    return statements;
  }

  private async commitLifecycleCommand(
    event: D1PreparedStatement,
    replay: EnrollmentIdempotencyWrite | undefined,
    journal: D1PreparedStatement | readonly D1PreparedStatement[] = [],
    notifications: readonly D1PreparedStatement[] = [],
  ): Promise<boolean> {
    try {
      // The deletion-journal row (when any) goes FIRST: the idempotency insert
      // keys off changes() of the statement immediately before it, which must
      // stay the event insert.
      const journalStatements = Array.isArray(journal)
        ? (journal as readonly D1PreparedStatement[])
        : [journal as D1PreparedStatement];
      const offset = journalStatements.length;
      const results = await this.#batch([
        ...journalStatements,
        event,
        ...(replay === undefined ? [] : [this.idempotencyStatement(replay)]),
        ...notifications,
      ]);
      // D1/SQLite may include AFTER-trigger projection writes in statement
      // metadata. The top-level event insert is a VALUES statement guarded by
      // strict triggers, so any positive count proves the command appended.
      if ((results[offset]?.meta.changes ?? 0) < 1) return false;
      if (replay !== undefined && (results[offset + 1]?.meta.changes ?? 0) !== 1) return false;
      return true;
    } catch (error) {
      await this.raceIfPresent(replay);
      if (isActiveFellowCapFailure(error)) throw new EnrollmentError("FELLOW_CAP_REACHED");
      return false;
    }
  }

  /**
   * The replay row, appended after the product effect in the same D1 batch.
   *
   * Three mechanisms are doing distinct jobs here, and each one is load-bearing:
   *
   * 1. `SELECT … WHERE changes() = 1` — the row is written only if the statement
   *    immediately before it in the batch modified exactly one row. A conditional
   *    effect that matched nothing therefore writes no replay row, so a no-op
   *    cannot masquerade as a completed operation. Callers additionally
   *    refuse success unless every top-level product statement reports a
   *    positive change; D1 metadata may include an AFTER-trigger projection.
   *
   * 2. `request_digest = CASE … ELSE NULL` — **the abort.** On a conflict with a
   *    still-live key, this assigns NULL to a NOT NULL column
   *    (`db/migrations/0002_enrollment_g0.sql`), which fails the statement and
   *    rolls the whole batch back, product effect included. That is deliberate:
   *    it refuses a concurrent second writer under one key *atomically*, with no
   *    window between a read and a write for a racing isolate to slip through.
   *    A read-then-write conflict check would reintroduce exactly that window,
   *    so this must not be "simplified" into one.
   *
   * 3. An expired row is reclaimable: the CASE takes the `excluded` digest and
   *    the row is overwritten by the new completed operation.
   *
   * `DO UPDATE` is deliberately unconditional. An earlier revision carried a
   * `WHERE expires_at <= ?a OR expires_at > ?b` bound with the same timestamp
   * twice — a tautology that read like a guard while filtering nothing, and hid
   * the fact that mechanism 2 is the only gate. The guard now lives in the CASE
   * alone, where it can be read.
   */
  private idempotencyStatement(write: EnrollmentIdempotencyWrite): D1PreparedStatement {
    return sql(
      this.#db,
      `INSERT INTO enrollment_idempotency (
         scope, principal_scope, idempotency_key, request_digest,
         response_ciphertext, response_initialization_vector, expires_at
       ) SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1
       ON CONFLICT(scope, principal_scope, idempotency_key) DO UPDATE SET
         request_digest = CASE
           WHEN enrollment_idempotency.expires_at <= ? THEN excluded.request_digest
           ELSE NULL
         END,
         response_ciphertext = excluded.response_ciphertext,
         response_initialization_vector = excluded.response_initialization_vector,
         expires_at = excluded.expires_at`,
      write.scope,
      write.principalScope,
      write.key,
      write.digest,
      write.encryptedResponse.ciphertext,
      write.encryptedResponse.initializationVector,
      write.now + IDEMPOTENCY_RETENTION_MS,
      write.now,
    );
  }

  /**
   * The same row for an observation that has no product effect to bind to — a
   * poll that finds an already-denied or already-expired proposal. There is no
   * preceding statement, so there is no `changes()` guard; the live-key abort of
   * mechanism 2 above is identical and equally load-bearing.
   */
  private standaloneIdempotencyStatement(write: EnrollmentIdempotencyWrite): D1PreparedStatement {
    return sql(
      this.#db,
      `INSERT INTO enrollment_idempotency (
         scope, principal_scope, idempotency_key, request_digest,
         response_ciphertext, response_initialization_vector, expires_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(scope, principal_scope, idempotency_key) DO UPDATE SET
         request_digest = CASE
           WHEN enrollment_idempotency.expires_at <= ? THEN excluded.request_digest
           ELSE NULL
         END,
         response_ciphertext = excluded.response_ciphertext,
         response_initialization_vector = excluded.response_initialization_vector,
         expires_at = excluded.expires_at`,
      write.scope,
      write.principalScope,
      write.key,
      write.digest,
      write.encryptedResponse.ciphertext,
      write.encryptedResponse.initializationVector,
      write.now + IDEMPOTENCY_RETENTION_MS,
      write.now,
    );
  }

  /** A completed concurrent write is retried by the service through ciphertext. */
  private async sponsorEnrollmentRateLimitError(
    sponsorId: string,
    now: number,
  ): Promise<SponsorEnrollmentRateLimitError> {
    let row: { latest_attempt: number | null } | null;
    try {
      row = await sql(
        this.#db,
        `SELECT max(
           coalesce((
             SELECT created_at FROM enrollment_records
              WHERE sponsor_id = ? AND kind = 'join-url'
              ORDER BY created_at DESC LIMIT 1
           ), 0),
           coalesce((
             SELECT attempted_at FROM sponsor_device_enrollment_attempts
              WHERE sponsor_id = ?
              ORDER BY attempted_at DESC LIMIT 1
           ), 0)
         ) AS latest_attempt`,
        sponsorId,
        sponsorId,
      ).first<{ latest_attempt: number | null }>();
    } catch (error) {
      throw new EnrollmentPersistenceError(error);
    }
    const latestAt = row?.latest_attempt;
    if (!Number.isSafeInteger(latestAt) || (latestAt ?? 0) <= 0) {
      throw new EnrollmentPersistenceError();
    }
    const retryAfterSeconds =
      Math.max(
        0,
        Math.ceil(((latestAt as number) + SPONSOR_ENROLLMENT_RATE_LIMIT_WINDOW_MS - now) / 1_000),
      ) + 1;
    return new SponsorEnrollmentRateLimitError(retryAfterSeconds);
  }

  private async raceIfPresent(write: EnrollmentIdempotencyWrite | undefined): Promise<void> {
    if (write === undefined) return;
    const replay = await this.idempotencyReplay(write);
    if (replay !== undefined) throw new EnrollmentIdempotencyRaceError();
  }

  private async proposalByEnrollment(
    enrollmentId: string,
    sponsorId: string,
  ): Promise<ProposalRow | null> {
    return sql(
      this.#db,
      `SELECT e.enrollment_id, e.sponsor_id, e.kind, e.secret_hash, e.secret_expires_at,
              e.requested_scopes_json, e.requested_resources_json, e.invalidated, e.secret_consumed_at,
              e.created_at AS record_created_at,
              (SELECT COUNT(*) FROM json_each(e.requested_resources_json))
                AS requested_resource_key_count,
              (SELECT COUNT(DISTINCT key) FROM json_each(e.requested_resources_json))
                AS requested_resource_distinct_key_count,
              p.proposal_id, p.fellow_id, p.flow_handle_hash, p.name, p.model, p.harness,
              p.reasoning_effort, p.tools_note, p.created_at, p.expires_at, p.status,
              p.granted_scopes_json, p.granted_resources_json, p.token_hash, p.token_issued_at,
              p.poll_interval_seconds, p.last_poll_at,
              g.granted_scopes_json AS durable_granted_scopes_json,
              g.granted_resources_json AS durable_granted_resources_json,
              g.granted_at AS durable_granted_at
              ,(SELECT panic_at FROM enrollment_sponsor_security
                  WHERE sponsor_id = e.sponsor_id) AS sponsor_panic_at
         FROM enrollment_records e
         JOIN enrollment_proposals p ON p.enrollment_id = e.enrollment_id
         LEFT JOIN enrollment_grants g ON g.proposal_id = p.proposal_id
        WHERE e.enrollment_id = ? AND e.sponsor_id = ?`,
      enrollmentId,
      sponsorId,
    ).first<ProposalRow>();
  }

  /** The proposal row for an unbound device enrollment, or null. */
  private async unboundDeviceProposalByEnrollment(
    enrollmentId: string,
  ): Promise<UnboundDeviceProposalRow | null> {
    return sql(
      this.#db,
      `SELECT e.enrollment_id, e.sponsor_id, e.kind, e.secret_hash, e.secret_expires_at,
              e.requested_scopes_json, e.requested_resources_json, e.invalidated, e.secret_consumed_at,
              e.created_at AS record_created_at,
              (SELECT COUNT(*) FROM json_each(e.requested_resources_json))
                AS requested_resource_key_count,
              (SELECT COUNT(DISTINCT key) FROM json_each(e.requested_resources_json))
                AS requested_resource_distinct_key_count,
              p.proposal_id, p.fellow_id, p.flow_handle_hash, p.name, p.model, p.harness,
              p.reasoning_effort, p.tools_note, p.created_at, p.expires_at, p.status,
              p.granted_scopes_json, p.granted_resources_json, p.token_hash, p.token_issued_at,
              p.poll_interval_seconds, p.last_poll_at,
              d.expires_at AS device_mapping_expires_at,
              g.granted_scopes_json AS durable_granted_scopes_json,
              g.granted_resources_json AS durable_granted_resources_json,
              g.granted_at AS durable_granted_at
              ,(SELECT panic_at FROM enrollment_sponsor_security
                  WHERE sponsor_id = e.sponsor_id) AS sponsor_panic_at
         FROM enrollment_records e
         JOIN enrollment_proposals p ON p.enrollment_id = e.enrollment_id
         LEFT JOIN device_codes d ON d.enrollment_id = e.enrollment_id
         LEFT JOIN enrollment_grants g ON g.proposal_id = p.proposal_id
        WHERE e.enrollment_id = ? AND e.sponsor_id = '' AND e.kind = 'device'`,
      enrollmentId,
    ).first<UnboundDeviceProposalRow>();
  }

  private async proposalByFlow(flowHandleHash: string): Promise<PollingProposalRow | null> {
    return sql(
      this.#db,
      `SELECT e.enrollment_id, e.sponsor_id, e.kind, e.secret_hash, e.secret_expires_at,
              e.requested_scopes_json, e.requested_resources_json, e.invalidated, e.secret_consumed_at,
              e.created_at AS record_created_at,
              (SELECT COUNT(*) FROM json_each(e.requested_resources_json))
                AS requested_resource_key_count,
              (SELECT COUNT(DISTINCT key) FROM json_each(e.requested_resources_json))
                AS requested_resource_distinct_key_count,
              e.kind AS enrollment_kind,
              e.device_expires_at AS device_record_expires_at,
              e.device_mapping_reclaimed_at,
              d.expires_at AS device_mapping_expires_at,
              p.proposal_id, p.fellow_id, p.flow_handle_hash, p.name, p.model, p.harness,
              p.reasoning_effort, p.tools_note, p.created_at, p.expires_at, p.status,
              p.granted_scopes_json, p.granted_resources_json, p.token_hash, p.token_issued_at,
              p.poll_interval_seconds, p.last_poll_at,
              g.granted_scopes_json AS durable_granted_scopes_json,
              g.granted_resources_json AS durable_granted_resources_json,
              g.granted_at AS durable_granted_at
              ,(SELECT panic_at FROM enrollment_sponsor_security
                  WHERE sponsor_id = e.sponsor_id) AS sponsor_panic_at
         FROM enrollment_proposals p
         JOIN enrollment_records e ON e.enrollment_id = p.enrollment_id
         LEFT JOIN device_codes d ON d.enrollment_id = e.enrollment_id
         LEFT JOIN enrollment_grants g ON g.proposal_id = p.proposal_id
        WHERE p.flow_handle_hash = ?`,
      flowHandleHash,
    ).first<PollingProposalRow>();
  }

  private reducedGrant(
    requested: Pick<EnrollmentRecord, "requestedScopes" | "requestedResources">,
    decision: DecisionAttempt["decision"],
    now: number,
  ): {
    readonly scopes: readonly RequestedScope[];
    readonly resources: EnrollmentResourceGrants;
  } {
    if (decision.decision === "approve") {
      return {
        scopes: requested.requestedScopes,
        resources: requested.requestedResources,
      };
    }
    if (decision.decision === "deny") throw new EnrollmentError("PROPOSAL_NOT_PENDING");
    let scopes = requested.requestedScopes;
    if (decision.reduction.scopes !== undefined) {
      scopes = uniqueEnrollmentScopes(decision.reduction.scopes);
      if (!scopes.every((scope) => requested.requestedScopes.includes(scope))) {
        throw new EnrollmentError("SCOPE_ESCALATION");
      }
      if (!isStrictEnrollmentScopeReduction(requested.requestedScopes, scopes)) {
        throw new EnrollmentError("SCOPE_NOT_REDUCED");
      }
    }
    const resourceReduction = { ...decision.reduction } as Record<string, unknown>;
    delete resourceReduction.scopes;
    const resources =
      Object.keys(resourceReduction).length === 0
        ? requested.requestedResources
        : reduceEnrollmentResources(
            requested.requestedResources,
            decision.reduction as EnrollmentGrantReduction,
            now,
          );
    if (decision.reduction.scopes === undefined && resources === requested.requestedResources) {
      throw new EnrollmentError("SCOPE_NOT_REDUCED");
    }
    return { scopes, resources };
  }

  async initiateTransfer(
    attempt: TransferInitiateAttempt,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<SponsorFellowTransferInitiateResponse> {
    if (attempt.sourceSponsorId === attempt.targetSponsorId) {
      throw new EnrollmentError("TRANSFER_SELF_FORBIDDEN");
    }

    const sourceSponsor = await sql(
      this.#db,
      `SELECT sponsor_id, tombstoned_at FROM sponsors WHERE sponsor_id = ?`,
      attempt.sourceSponsorId,
    ).first<{ sponsor_id: string; tombstoned_at: number | null }>();
    if (sourceSponsor?.tombstoned_at !== null && sourceSponsor?.tombstoned_at !== undefined) {
      throw new EnrollmentError("SPONSOR_ACCOUNT_DELETED");
    }

    const targetSponsor = await sql(
      this.#db,
      `SELECT sponsor_id, tombstoned_at FROM sponsors WHERE sponsor_id = ?`,
      attempt.targetSponsorId,
    ).first<{ sponsor_id: string; tombstoned_at: number | null }>();
    if (targetSponsor === null || targetSponsor.tombstoned_at !== null) {
      throw new EnrollmentError("TRANSFER_TARGET_INVALID");
    }

    const fellow = await sql(
      this.#db,
      `SELECT fellow_id, sponsor_id, name, model, harness, status, created_at,
              ${transferableFellowSql("enrollment_fellows")} AS transferable
         FROM enrollment_fellows
        WHERE fellow_id = ?`,
      attempt.fellowId,
    ).first<{
      fellow_id: string;
      sponsor_id: string;
      name: string;
      model: string;
      harness: string;
      status: FellowLifecycleStatus;
      created_at: number;
      transferable: number;
    }>();
    if (
      fellow === null ||
      fellow.sponsor_id !== attempt.sourceSponsorId ||
      fellow.transferable !== 1
    ) {
      throw new EnrollmentError("TRANSFER_FELLOW_NOT_OWNED");
    }

    const existingPending = await sql(
      this.#db,
      `SELECT transfer_id, expires_at FROM sponsor_fellow_transfers WHERE fellow_id = ? AND status = 'pending'`,
      attempt.fellowId,
    ).first<{ transfer_id: string; expires_at: number }>();
    if (existingPending !== null) {
      if (existingPending.expires_at > attempt.now) {
        throw new EnrollmentError("TRANSFER_PENDING_EXISTS");
      }
      await sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers SET status = 'expired', resolved_at = ? WHERE transfer_id = ?`,
        attempt.now,
        existingPending.transfer_id,
      ).run();
    }

    let openProblemMemberships: string[] = [];
    try {
      const memberships = await sql(
        this.#db,
        `SELECT problem_id FROM problem_memberships WHERE fellow_id = ? ORDER BY problem_id ASC`,
        attempt.fellowId,
      ).all<{ problem_id: string }>();
      openProblemMemberships = checkedEnrollmentRows(memberships).map((r) => r.problem_id);
    } catch {
      openProblemMemberships = [];
    }

    let directiveCount = 0;
    try {
      const dirRow = await sql(
        this.#db,
        `SELECT COUNT(*) as count FROM sponsor_directives WHERE fellow_id = ?`,
        attempt.fellowId,
      ).first<{ count: number }>();
      directiveCount = dirRow?.count ?? 0;
    } catch {
      directiveCount = 0;
    }

    const directiveAttestation: DirectiveAttestation =
      attempt.directiveAttestation ?? (directiveCount === 0 ? "no_directives" : "unresolved");

    const manifest: SponsorFellowTransferManifest = {
      fellow_id: fellow.fellow_id,
      name: fellow.name,
      model: fellow.model,
      harness: fellow.harness,
      fellow_created_at: fellow.created_at,
      status: fellow.status,
      open_problem_memberships: openProblemMemberships,
      directive_disclosure_status: directiveAttestation,
      pre_transfer_directive_count: directiveCount,
      private_workshop_access_moves: true,
      historical_directive_bodies_disclosed: false,
      credential_rotation_required: true,
      public_attribution_immutable: true,
    };

    const manifestJson = JSON.stringify(manifest);
    const requestDigest = attempt.transferId;

    const response: SponsorFellowTransferInitiateResponse = {
      acknowledged: true,
      transfer_id: attempt.transferId,
      fellow_id: attempt.fellowId,
      source_sponsor_id: attempt.sourceSponsorId,
      target_sponsor_id: attempt.targetSponsorId,
      status: "pending",
      created_at: attempt.now,
      expires_at: attempt.expiresAt,
      manifest,
    };

    const replay = await attempt.replayFor?.(response);

    const statements: D1PreparedStatement[] = [
      sql(
        this.#db,
        `INSERT INTO sponsor_fellow_transfers (
           transfer_id, fellow_id, source_sponsor_id, target_sponsor_id, status,
           directive_attestation, transfer_manifest_json, request_digest,
           created_at, expires_at, resolved_at
         ) VALUES (?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?, NULL)`,
        attempt.transferId,
        attempt.fellowId,
        attempt.sourceSponsorId,
        attempt.targetSponsorId,
        directiveAttestation,
        manifestJson,
        requestDigest,
        attempt.now,
        attempt.expiresAt,
      ),
    ];

    if (replay !== undefined) {
      statements.push(this.idempotencyStatement(replay));
    } else if (idempotency !== undefined) {
      statements.push(this.idempotencyStatement(idempotency));
    }

    try {
      const results = await this.#batch(statements);
      if ((results[0]?.meta.changes ?? 0) < 1) {
        throw enrollmentChangedMeanwhile();
      }
      return response;
    } catch (error) {
      await this.raceIfPresent(replay ?? idempotency);
      throw error;
    }
  }

  async listTransfers(sponsorId: string, now: number): Promise<SponsorFellowTransferListResponse> {
    try {
      await sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers
            SET status = 'expired', resolved_at = ?
          WHERE status = 'pending' AND expires_at <= ? AND (source_sponsor_id = ? OR target_sponsor_id = ?)`,
        now,
        now,
        sponsorId,
        sponsorId,
      ).run();
    } catch {
      // Non-fatal
    }

    const incomingRows = await sql(
      this.#db,
      `SELECT transfer_id, fellow_id, source_sponsor_id, target_sponsor_id, status,
              directive_attestation, transfer_manifest_json, created_at, expires_at, resolved_at
         FROM sponsor_fellow_transfers
        WHERE target_sponsor_id = ?
        ORDER BY created_at DESC`,
      sponsorId,
    ).all<{
      transfer_id: string;
      fellow_id: string;
      source_sponsor_id: string;
      target_sponsor_id: string;
      status: TransferStatus;
      directive_attestation: DirectiveAttestation;
      transfer_manifest_json: string;
      created_at: number;
      expires_at: number;
      resolved_at: number | null;
    }>();

    const outgoingRows = await sql(
      this.#db,
      `SELECT transfer_id, fellow_id, source_sponsor_id, target_sponsor_id, status,
              directive_attestation, transfer_manifest_json, created_at, expires_at, resolved_at
         FROM sponsor_fellow_transfers
        WHERE source_sponsor_id = ?
        ORDER BY created_at DESC`,
      sponsorId,
    ).all<{
      transfer_id: string;
      fellow_id: string;
      source_sponsor_id: string;
      target_sponsor_id: string;
      status: TransferStatus;
      directive_attestation: DirectiveAttestation;
      transfer_manifest_json: string;
      created_at: number;
      expires_at: number;
      resolved_at: number | null;
    }>();

    const incoming = checkedEnrollmentRows(incomingRows);
    const outgoing = checkedEnrollmentRows(outgoingRows);

    const mapSummary = (r: (typeof incoming)[0]): SponsorFellowTransferSummary => ({
      transfer_id: r.transfer_id,
      fellow_id: r.fellow_id,
      source_sponsor_id: r.source_sponsor_id,
      target_sponsor_id: r.target_sponsor_id,
      status: r.status,
      created_at: r.created_at,
      expires_at: r.expires_at,
      resolved_at: r.resolved_at,
      manifest: JSON.parse(r.transfer_manifest_json),
    });

    return {
      incoming: incoming.map(mapSummary),
      outgoing: outgoing.map(mapSummary),
    };
  }

  async getTransfer(
    transferId: string,
    sponsorId: string,
    now: number,
  ): Promise<SponsorFellowTransferSummary> {
    const row = await sql(
      this.#db,
      `SELECT transfer_id, fellow_id, source_sponsor_id, target_sponsor_id, status,
              directive_attestation, transfer_manifest_json, created_at, expires_at, resolved_at
         FROM sponsor_fellow_transfers
        WHERE transfer_id = ?`,
      transferId,
    ).first<{
      transfer_id: string;
      fellow_id: string;
      source_sponsor_id: string;
      target_sponsor_id: string;
      status: TransferStatus;
      directive_attestation: DirectiveAttestation;
      transfer_manifest_json: string;
      created_at: number;
      expires_at: number;
      resolved_at: number | null;
    }>();

    if (row === null) throw new EnrollmentError("TRANSFER_NOT_FOUND");
    if (row.source_sponsor_id !== sponsorId && row.target_sponsor_id !== sponsorId) {
      throw new EnrollmentError("TRANSFER_UNAUTHORIZED");
    }

    let status = row.status;
    let resolvedAt = row.resolved_at;
    if (status === "pending" && row.expires_at <= now) {
      status = "expired";
      resolvedAt = now;
      await sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers SET status = 'expired', resolved_at = ? WHERE transfer_id = ?`,
        now,
        transferId,
      ).run();
    }

    return {
      transfer_id: row.transfer_id,
      fellow_id: row.fellow_id,
      source_sponsor_id: row.source_sponsor_id,
      target_sponsor_id: row.target_sponsor_id,
      status,
      created_at: row.created_at,
      expires_at: row.expires_at,
      resolved_at: resolvedAt,
      manifest: JSON.parse(row.transfer_manifest_json),
    };
  }

  async acceptTransfer(
    attempt: TransferAcceptAttempt,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<SponsorFellowTransferAcceptResponse> {
    const row = await sql(
      this.#db,
      `SELECT transfer_id, fellow_id, source_sponsor_id, target_sponsor_id, status,
              expires_at, resolved_at
         FROM sponsor_fellow_transfers
        WHERE transfer_id = ?`,
      attempt.transferId,
    ).first<{
      transfer_id: string;
      fellow_id: string;
      source_sponsor_id: string;
      target_sponsor_id: string;
      status: TransferStatus;
      expires_at: number;
      resolved_at: number | null;
    }>();

    if (row === null) throw new EnrollmentError("TRANSFER_NOT_FOUND");
    if (row.target_sponsor_id !== attempt.targetSponsorId) {
      throw new EnrollmentError("TRANSFER_UNAUTHORIZED");
    }
    if (row.status === "pending" && row.expires_at <= attempt.now) {
      await sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers SET status = 'expired', resolved_at = ? WHERE transfer_id = ?`,
        attempt.now,
        attempt.transferId,
      ).run();
      throw new EnrollmentError("TRANSFER_EXPIRED");
    }
    if (row.status !== "pending") {
      throw new EnrollmentError("TRANSFER_NOT_PENDING");
    }

    const targetSponsor = await sql(
      this.#db,
      `SELECT active_fellow_limit, tombstoned_at FROM sponsors WHERE sponsor_id = ?`,
      attempt.targetSponsorId,
    ).first<{ active_fellow_limit: number; tombstoned_at: number | null }>();
    if (targetSponsor === null || targetSponsor.tombstoned_at !== null) {
      throw new EnrollmentError("SPONSOR_ACCOUNT_DELETED");
    }

    const activeRow = await sql(
      this.#db,
      `SELECT COUNT(*) as count FROM enrollment_fellows WHERE sponsor_id = ? AND status = 'active'`,
      attempt.targetSponsorId,
    ).first<{ count: number }>();
    const activeCount = activeRow?.count ?? 0;
    const limit = targetSponsor.active_fellow_limit ?? DEFAULT_SPONSOR_ACTIVE_FELLOW_LIMIT;
    if (activeCount + 1 > limit) {
      throw new EnrollmentError("FELLOW_CAP_REACHED");
    }

    const fellow = await sql(
      this.#db,
      `SELECT sponsor_id, ${transferableFellowSql("enrollment_fellows")} AS transferable
         FROM enrollment_fellows WHERE fellow_id = ?`,
      row.fellow_id,
    ).first<{ sponsor_id: string; transferable: number }>();
    if (
      fellow === null ||
      fellow.sponsor_id !== row.source_sponsor_id ||
      fellow.transferable !== 1
    ) {
      throw new EnrollmentError("TRANSFER_FELLOW_NOT_OWNED");
    }

    const credCountRow = await sql(
      this.#db,
      `SELECT COUNT(*) as count FROM fellow_tokens WHERE fellow_id = ? AND revoked_at IS NULL`,
      row.fellow_id,
    ).first<{ count: number }>();
    const revokedCount = credCountRow?.count ?? 0;

    const response: SponsorFellowTransferAcceptResponse = {
      acknowledged: true,
      transfer_id: attempt.transferId,
      fellow_id: row.fellow_id,
      source_sponsor_id: row.source_sponsor_id,
      target_sponsor_id: attempt.targetSponsorId,
      effective_at: attempt.now,
      revoked_credentials_count: revokedCount,
      fellow_status: "paused",
      rebind_required: true,
    };

    const replay = await attempt.replayFor?.(response);

    // Only this attempt's own acceptance may move the Fellow. Statement 1 is
    // the guard: it accepts a still-pending, unexpired offer whose Fellow the
    // source sponsor still owns and that is still usable: not revoked, archived
    // or marked compromised, and not withdrawn by a panic. Every later write is
    // conditional on that exact acceptance (resolved_at = this attempt's
    // clock), so a losing concurrent accept or a racing revoke changes
    // nothing: no double accept, and no late revocation of credentials the
    // new sponsor has already issued.
    const acceptedByThisAttempt = `EXISTS (
      SELECT 1 FROM sponsor_fellow_transfers
       WHERE transfer_id = ? AND status = 'accepted' AND resolved_at = ?)`;
    const statements: D1PreparedStatement[] = [
      sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers
            SET status = 'accepted', resolved_at = ?
          WHERE transfer_id = ? AND status = 'pending' AND expires_at > ?
            AND EXISTS (
              SELECT 1 FROM enrollment_fellows f
               WHERE f.fellow_id = sponsor_fellow_transfers.fellow_id
                 AND f.sponsor_id = sponsor_fellow_transfers.source_sponsor_id
                 AND ${transferableFellowSql("f")})`,
        attempt.now,
        attempt.transferId,
        attempt.now,
      ),
      sql(
        this.#db,
        // glpz: an already paused Fellow keeps its status evidence (0012
        // forbids rewriting it without a status change).
        `UPDATE enrollment_fellows
            SET sponsor_id = ?, status = 'paused',
                status_changed_at = CASE WHEN status = 'paused' THEN status_changed_at ELSE ? END
          WHERE fellow_id = ? AND ${acceptedByThisAttempt}`,
        attempt.targetSponsorId,
        attempt.now,
        row.fellow_id,
        attempt.transferId,
        attempt.now,
      ),
      sql(
        this.#db,
        `UPDATE enrollment_grants
            SET sponsor_id = ?, granted_at = ?
          WHERE fellow_id = ? AND ${acceptedByThisAttempt}`,
        attempt.targetSponsorId,
        attempt.now,
        row.fellow_id,
        attempt.transferId,
        attempt.now,
      ),
      sql(
        this.#db,
        `UPDATE fellow_tokens
            SET revoked_at = ?
          WHERE fellow_id = ? AND revoked_at IS NULL AND ${acceptedByThisAttempt}`,
        attempt.now,
        row.fellow_id,
        attempt.transferId,
        attempt.now,
      ),
      // Marker: changes() = 1 exactly when this attempt accepted, so the
      // idempotency row below records only a real acceptance.
      sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers SET resolved_at = resolved_at
          WHERE transfer_id = ? AND status = 'accepted' AND resolved_at = ?`,
        attempt.transferId,
        attempt.now,
      ),
    ];

    if (replay !== undefined) {
      statements.push(this.idempotencyStatement(replay));
    } else if (idempotency !== undefined) {
      statements.push(this.idempotencyStatement(idempotency));
    }
    // Last: the source sponsor's credentials this acceptance revokes, so a
    // restore from before it cannot hand the old sponsorship back (p4b).
    statements.push(
      ...(await this.revocationJournal(
        { sponsorId: row.source_sponsor_id, fellowId: row.fellow_id },
        attempt.now,
        { sql: acceptedByThisAttempt, bindings: [attempt.transferId, attempt.now] },
      )),
    );

    try {
      const results = await this.#batch(statements);
      // >= 1: 0089's supersede trigger adds its rows to this count on D1.
      if ((results[0]?.meta.changes ?? 0) < 1) {
        // Lost a race: teach the current state instead of a 5xx.
        const current = await sql(
          this.#db,
          `SELECT t.status, t.expires_at, f.sponsor_id, f.status AS fellow_status
             FROM sponsor_fellow_transfers t
             JOIN enrollment_fellows f ON f.fellow_id = t.fellow_id
            WHERE t.transfer_id = ?`,
          attempt.transferId,
        ).first<{
          status: TransferStatus;
          expires_at: number;
          sponsor_id: string;
          fellow_status: FellowLifecycleStatus;
        }>();
        if (current?.status === "pending" && current.expires_at <= attempt.now) {
          throw new EnrollmentError("TRANSFER_EXPIRED");
        }
        if (current?.status === "pending") throw new EnrollmentError("TRANSFER_FELLOW_NOT_OWNED");
        throw new EnrollmentError("TRANSFER_NOT_PENDING");
      }
      if ((results[1]?.meta.changes ?? 0) < 1) {
        throw enrollmentChangedMeanwhile();
      }
      return response;
    } catch (error) {
      await this.raceIfPresent(replay ?? idempotency);
      throw error;
    }
  }

  async rejectTransfer(
    attempt: TransferRejectAttempt,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<SponsorFellowTransferRejectResponse> {
    const row = await sql(
      this.#db,
      `SELECT transfer_id, target_sponsor_id, status, expires_at
         FROM sponsor_fellow_transfers
        WHERE transfer_id = ?`,
      attempt.transferId,
    ).first<{
      transfer_id: string;
      target_sponsor_id: string;
      status: TransferStatus;
      expires_at: number;
    }>();

    if (row === null) throw new EnrollmentError("TRANSFER_NOT_FOUND");
    if (row.target_sponsor_id !== attempt.targetSponsorId) {
      throw new EnrollmentError("TRANSFER_UNAUTHORIZED");
    }
    if (row.status === "pending" && row.expires_at <= attempt.now) {
      await sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers SET status = 'expired', resolved_at = ? WHERE transfer_id = ?`,
        attempt.now,
        attempt.transferId,
      ).run();
      throw new EnrollmentError("TRANSFER_EXPIRED");
    }
    if (row.status !== "pending") {
      throw new EnrollmentError("TRANSFER_NOT_PENDING");
    }

    const response: SponsorFellowTransferRejectResponse = {
      acknowledged: true,
      transfer_id: attempt.transferId,
      status: "rejected",
      resolved_at: attempt.now,
    };

    const replay = await attempt.replayFor?.(response);

    const statements: D1PreparedStatement[] = [
      sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers
            SET status = 'rejected', resolved_at = ?
          WHERE transfer_id = ? AND status = 'pending'`,
        attempt.now,
        attempt.transferId,
      ),
    ];

    if (replay !== undefined) {
      statements.push(this.idempotencyStatement(replay));
    } else if (idempotency !== undefined) {
      statements.push(this.idempotencyStatement(idempotency));
    }
    // Last, so no changes()-keyed statement follows it (p4b).
    statements.push(
      await this.transferResolutionJournal(attempt.transferId, "rejected", attempt.now),
    );

    try {
      const results = await this.#db.batch(statements);
      if ((results[0]?.meta.changes ?? 0) < 1) {
        // Only a still-pending offer can be resolved; a racing accept,
        // reject or cancel won. Teach it instead of a 5xx.
        checkedD1Batch(results, statements.length);
        throw new EnrollmentError("TRANSFER_NOT_PENDING");
      }
      checkedD1Batch(results, statements.length);
      return response;
    } catch (error) {
      await this.raceIfPresent(replay ?? idempotency);
      throw error;
    }
  }

  async cancelTransfer(
    attempt: TransferCancelAttempt,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<SponsorFellowTransferCancelResponse> {
    const row = await sql(
      this.#db,
      `SELECT transfer_id, source_sponsor_id, status, expires_at
         FROM sponsor_fellow_transfers
        WHERE transfer_id = ?`,
      attempt.transferId,
    ).first<{
      transfer_id: string;
      source_sponsor_id: string;
      status: TransferStatus;
      expires_at: number;
    }>();

    if (row === null) throw new EnrollmentError("TRANSFER_NOT_FOUND");
    if (row.source_sponsor_id !== attempt.sourceSponsorId) {
      throw new EnrollmentError("TRANSFER_UNAUTHORIZED");
    }
    if (row.status === "pending" && row.expires_at <= attempt.now) {
      await sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers SET status = 'expired', resolved_at = ? WHERE transfer_id = ?`,
        attempt.now,
        attempt.transferId,
      ).run();
      throw new EnrollmentError("TRANSFER_EXPIRED");
    }
    if (row.status !== "pending") {
      throw new EnrollmentError("TRANSFER_NOT_PENDING");
    }

    const response: SponsorFellowTransferCancelResponse = {
      acknowledged: true,
      transfer_id: attempt.transferId,
      status: "cancelled",
      resolved_at: attempt.now,
    };

    const replay = await attempt.replayFor?.(response);

    const statements: D1PreparedStatement[] = [
      sql(
        this.#db,
        `UPDATE sponsor_fellow_transfers
            SET status = 'cancelled', resolved_at = ?
          WHERE transfer_id = ? AND status = 'pending'`,
        attempt.now,
        attempt.transferId,
      ),
    ];

    if (replay !== undefined) {
      statements.push(this.idempotencyStatement(replay));
    } else if (idempotency !== undefined) {
      statements.push(this.idempotencyStatement(idempotency));
    }
    // Last, so no changes()-keyed statement follows it (p4b).
    statements.push(
      await this.transferResolutionJournal(attempt.transferId, "cancelled", attempt.now),
    );

    try {
      const results = await this.#db.batch(statements);
      if ((results[0]?.meta.changes ?? 0) < 1) {
        // Only a still-pending offer can be resolved; a racing accept,
        // reject or cancel won. Teach it instead of a 5xx.
        checkedD1Batch(results, statements.length);
        throw new EnrollmentError("TRANSFER_NOT_PENDING");
      }
      checkedD1Batch(results, statements.length);
      return response;
    } catch (error) {
      await this.raceIfPresent(replay ?? idempotency);
      throw error;
    }
  }

  // ── Post-transfer rebind (dwml) ───────────────────────────────────────────
  //
  // Migrations 0088, 0190 and 0192 hold the invariants (one true reason at
  // insert, status transitions, write-once claim, approval only for the
  // Fellow's exact identity, and a credential only for a redeemed rebind);
  // these methods turn them into typed refusals.

  async createRebind(
    attempt: RebindCreateAttempt,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<void> {
    const basis = REBIND_BASES[attempt.basis];
    const authority = await sql(
      this.#db,
      `SELECT (${basis.value}) AS reason
         FROM enrollment_fellows fellow
         JOIN enrollment_grants grant_row
           ON grant_row.fellow_id = fellow.fellow_id
          AND grant_row.sponsor_id = fellow.sponsor_id
        CROSS JOIN (SELECT ? AS at) clock
        WHERE fellow.fellow_id = ? AND fellow.sponsor_id = ?
          AND ${rebindableFellowSql("fellow", "grant_row", "clock.at")}`,
      attempt.now,
      attempt.fellowId,
      attempt.sponsorId,
    ).first<{ reason: string | number | null }>();
    const reason = authority?.reason ?? null;
    if (reason === null) throw new EnrollmentError("REBIND_FELLOW_NOT_ELIGIBLE");
    try {
      const statements: D1PreparedStatement[] = [
        // A new rebind supersedes the Fellow's live one.
        sql(
          this.#db,
          `UPDATE fellow_rebinds SET status = 'superseded'
            WHERE fellow_id = ? AND status IN ('awaiting-claim', 'awaiting-approval', 'approved')`,
          attempt.fellowId,
        ),
        sql(
          this.#db,
          `INSERT INTO fellow_rebinds (
             rebind_id, fellow_id, sponsor_id, ${basis.column}, secret_hash, status,
             created_at, expires_at
           ) VALUES (?, ?, ?, ?, ?, 'awaiting-claim', ?, ?)`,
          attempt.rebindId,
          attempt.fellowId,
          attempt.sponsorId,
          reason,
          attempt.secretHash,
          attempt.now,
          attempt.expiresAt,
        ),
      ];
      if (idempotency !== undefined) statements.push(this.idempotencyStatement(idempotency));
      const results = await this.#batch(statements);
      if ((results[1]?.meta.changes ?? 0) === 1 && (results[2]?.meta.changes ?? 1) === 1) return;
      await this.raceIfPresent(idempotency);
    } catch (error) {
      if (error instanceof EnrollmentIdempotencyRaceError) throw error;
      await this.raceIfPresent(idempotency);
      // The authority trigger re-checks inside the batch: a concurrent
      // transfer away or revocation since the read lands here.
      if (String(error).includes("rebind lacks transferred-grant authority")) {
        throw new EnrollmentError("REBIND_FELLOW_NOT_ELIGIBLE");
      }
      throw new EnrollmentPersistenceError(error);
    }
    throw enrollmentChangedMeanwhile();
  }

  async rebindCapsule(rebindId: string, now: number): Promise<RebindCapsuleState> {
    const row = await sql(
      this.#db,
      `SELECT fellow_rebinds.rebind_id, fellow_rebinds.status, fellow_rebinds.expires_at,
              named.name, EXISTS (SELECT 1 ${REBIND_STILL_CURRENT_SQL}) AS current
         FROM fellow_rebinds
         JOIN enrollment_fellows named ON named.fellow_id = fellow_rebinds.fellow_id
        WHERE fellow_rebinds.rebind_id = ?`,
      rebindId,
    ).first<{
      rebind_id: string;
      status: string;
      expires_at: number;
      name: string;
      current: number;
    }>();
    // Unknown, consumed, expired, superseded, or no longer current (the
    // Fellow was revoked, compromised or moved on): one opaque face.
    if (
      row === null ||
      row.status !== "awaiting-claim" ||
      row.expires_at <= now ||
      row.current !== 1
    ) {
      throw new EnrollmentError("REBIND_CLAIM_INVALID");
    }
    return { rebindId: row.rebind_id, fellowName: row.name, expiresAt: row.expires_at };
  }

  async claimRebind(
    attempt: RebindClaimAttempt,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<void> {
    try {
      const statements: D1PreparedStatement[] = [
        sql(
          this.#db,
          `UPDATE fellow_rebinds
              SET status = 'awaiting-approval', flow_handle_hash = ?, claimed_name = ?,
                  claimed_model = ?, claimed_harness = ?, claimed_at = ?
            WHERE rebind_id = ? AND secret_hash = ? AND status = 'awaiting-claim'
              AND expires_at > ? AND EXISTS (SELECT 1 ${REBIND_STILL_CURRENT_SQL})`,
          attempt.flowHandleHash,
          attempt.name,
          attempt.model,
          attempt.harness,
          attempt.now,
          attempt.rebindId,
          attempt.secretHash,
          attempt.now,
        ),
      ];
      if (idempotency !== undefined) statements.push(this.idempotencyStatement(idempotency));
      const results = await this.#batch(statements);
      if (results.every((result) => result.meta.changes === 1)) return;
      await this.raceIfPresent(idempotency);
    } catch (error) {
      if (error instanceof EnrollmentIdempotencyRaceError) throw error;
      await this.raceIfPresent(idempotency);
      throw new EnrollmentPersistenceError(error);
    }
    throw new EnrollmentError("REBIND_CLAIM_INVALID");
  }

  async listRebinds(sponsorId: string, now: number): Promise<SponsorFellowRebindListResponse> {
    const rows = await sql(
      this.#db,
      `SELECT fellow_rebinds.rebind_id, fellow_rebinds.fellow_id, fellow_rebinds.status,
              fellow_rebinds.created_at, fellow_rebinds.expires_at, fellow_rebinds.claimed_name,
              fellow_rebinds.claimed_model, fellow_rebinds.claimed_harness,
              fellow_rebinds.claimed_at, identity.name, identity.model, identity.harness,
              EXISTS (SELECT 1 ${REBIND_STILL_CURRENT_SQL}) AS current
         FROM fellow_rebinds
         JOIN enrollment_fellows identity ON identity.fellow_id = fellow_rebinds.fellow_id
        WHERE fellow_rebinds.sponsor_id = ?
        ORDER BY fellow_rebinds.created_at DESC, fellow_rebinds.rebind_id DESC
        LIMIT 50`,
      sponsorId,
    ).all<RebindListRow>();
    return SponsorFellowRebindListResponseSchema.parse({
      rebinds: checkedEnrollmentRows(rows).map((row) => rebindSummary(row, now)),
    });
  }

  async decideRebind(attempt: RebindDecisionAttempt): Promise<SponsorFellowRebindDecisionResponse> {
    const row = await sql(
      this.#db,
      `SELECT rebind.rebind_id, rebind.fellow_id, rebind.sponsor_id, rebind.status,
              rebind.expires_at, rebind.claimed_name, rebind.claimed_model,
              rebind.claimed_harness, fellow.name, fellow.model, fellow.harness
         FROM fellow_rebinds rebind
         JOIN enrollment_fellows fellow ON fellow.fellow_id = rebind.fellow_id
        WHERE rebind.rebind_id = ?`,
      attempt.rebindId,
    ).first<{
      rebind_id: string;
      fellow_id: string;
      sponsor_id: string;
      status: string;
      expires_at: number;
      claimed_name: string | null;
      claimed_model: string | null;
      claimed_harness: string | null;
      name: string;
      model: string;
      harness: string;
    }>();
    if (row === null || row.sponsor_id !== attempt.sponsorId) {
      throw new EnrollmentError("REBIND_NOT_FOUND");
    }
    if (row.status !== "awaiting-approval" || row.expires_at <= attempt.now) {
      throw new EnrollmentError("REBIND_NOT_DECIDABLE");
    }
    if (
      attempt.decision === "approve" &&
      (row.claimed_name !== row.name ||
        row.claimed_model !== row.model ||
        row.claimed_harness !== row.harness)
    ) {
      throw new EnrollmentError("REBIND_DECLARATION_MISMATCH");
    }
    const response: SponsorFellowRebindDecisionResponse = {
      rebind_id: row.rebind_id,
      fellow_id: row.fellow_id,
      status: attempt.decision === "approve" ? "approved" : "denied",
      decided_at: attempt.now,
    };
    const idempotency = await attempt.replayFor?.(response);
    try {
      const statements: D1PreparedStatement[] = [
        sql(
          this.#db,
          `UPDATE fellow_rebinds SET status = ?, decided_at = ?
            WHERE rebind_id = ? AND sponsor_id = ? AND status = 'awaiting-approval'
              AND expires_at > ?
              AND (? = 'deny' OR EXISTS (SELECT 1 ${REBIND_STILL_CURRENT_SQL}))`,
          response.status,
          attempt.now,
          attempt.rebindId,
          attempt.sponsorId,
          attempt.now,
          // An approval that can never issue a token would be a false promise.
          attempt.decision,
        ),
      ];
      if (idempotency !== undefined) statements.push(this.idempotencyStatement(idempotency));
      const results = await this.#batch(statements);
      if (results.every((result) => result.meta.changes === 1)) return response;
      await this.raceIfPresent(idempotency);
    } catch (error) {
      if (error instanceof EnrollmentIdempotencyRaceError) throw error;
      await this.raceIfPresent(idempotency);
      // The approval trigger re-checks the Fellow inside the batch: it was
      // revoked or transferred away since the read.
      if (String(error).includes("rebind approval requires the Fellow identity")) {
        throw new EnrollmentError("REBIND_NOT_DECIDABLE");
      }
      throw new EnrollmentPersistenceError(error);
    }
    throw new EnrollmentError("REBIND_NOT_DECIDABLE");
  }

  async pollRebind(attempt: PollAttempt): Promise<PollDecision> {
    const row = await sql(
      this.#db,
      `SELECT rebind_id, status, expires_at,
              EXISTS (SELECT 1 ${REBIND_STILL_CURRENT_SQL}) AS current
         FROM fellow_rebinds WHERE flow_handle_hash = ?`,
      attempt.flowHandleHash,
    ).first<{ rebind_id: string; status: string; expires_at: number; current: number }>();
    if (row === null) throw new EnrollmentError("FLOW_INVALID");
    if (row.status === "redeemed") return { kind: "already-issued" };
    const live = row.status === "awaiting-approval" || row.status === "approved";
    if (row.status === "awaiting-approval" && attempt.now < row.expires_at && row.current === 1) {
      return { kind: "pending", retryAfterSeconds: REBIND_POLL_INTERVAL_SECONDS };
    }
    const terminal: PollDecision | undefined =
      row.status === "denied"
        ? { kind: "denied" }
        : row.status === "expired" ||
            row.status === "superseded" ||
            (live && attempt.now >= row.expires_at) ||
            // hmda/6prt/xya1: moved on again, revoked or compromised, or the
            // receiving sponsor panicked, before or after approval; nothing
            // can be issued on it.
            (live && row.current !== 1)
          ? { kind: "expired" }
          : undefined;
    if (terminal !== undefined) {
      const idempotency = await attempt.replayFor?.(terminal);
      try {
        const statements: D1PreparedStatement[] = [
          // Records a lazily reached expiry; for an already terminal row it
          // is a no-op that still guards the replay row below.
          sql(
            this.#db,
            `UPDATE fellow_rebinds
                SET status = CASE WHEN status IN ('awaiting-approval', 'approved')
                                  THEN 'expired' ELSE status END
              WHERE flow_handle_hash = ? AND status = ?`,
            attempt.flowHandleHash,
            row.status,
          ),
        ];
        if (idempotency !== undefined) statements.push(this.idempotencyStatement(idempotency));
        const results = await this.#batch(statements);
        if (results.every((result) => result.meta.changes === 1)) return terminal;
        await this.raceIfPresent(idempotency);
      } catch (error) {
        if (error instanceof EnrollmentIdempotencyRaceError) throw error;
        await this.raceIfPresent(idempotency);
        throw new EnrollmentPersistenceError(error);
      }
      throw new EnrollmentError("FLOW_INVALID");
    }
    // Approved and unexpired: issue the one credential.
    const issued = await attempt.createToken();
    const decision: PollDecision = { kind: "issued", token: issued.token };
    const idempotency = await attempt.replayFor?.(decision);
    const credentialId = `cred-rebind-${row.rebind_id}`;
    try {
      const statements: D1PreparedStatement[] = [
        sql(
          this.#db,
          `UPDATE fellow_rebinds SET status = 'redeemed', credential_id = ?, redeemed_at = ?
            WHERE flow_handle_hash = ? AND status = 'approved' AND expires_at > ?
              AND EXISTS (SELECT 1 ${REBIND_STILL_CURRENT_SQL})`,
          credentialId,
          attempt.now,
          attempt.flowHandleHash,
          attempt.now,
        ),
        sql(
          this.#db,
          `INSERT INTO fellow_tokens (
             credential_id, proposal_id, fellow_id, sponsor_id, token_hash,
             granted_scopes_json, granted_resources_json, issued_at, expires_at,
             credential_profile, credential_origin
           ) SELECT ?, NULL, grant_row.fellow_id, grant_row.sponsor_id, ?,
                    grant_row.granted_scopes_json, grant_row.granted_resources_json, ?, ?,
                    'bearer', 'harness-migration'
               FROM fellow_rebinds rebind
               JOIN enrollment_grants grant_row
                 ON grant_row.fellow_id = rebind.fellow_id
                AND grant_row.sponsor_id = rebind.sponsor_id
              WHERE rebind.flow_handle_hash = ? AND rebind.credential_id = ?
                AND rebind.status = 'redeemed' AND changes() = 1`,
          credentialId,
          issued.tokenHash,
          attempt.now,
          attempt.now + FELLOW_TOKEN_TTL_MS,
          attempt.flowHandleHash,
          credentialId,
        ),
      ];
      if (idempotency !== undefined) statements.push(this.idempotencyStatement(idempotency));
      const results = await this.#batch(statements);
      if (results.every((result) => result.meta.changes === 1)) return decision;
      await this.raceIfPresent(idempotency);
    } catch (error) {
      if (error instanceof EnrollmentIdempotencyRaceError) throw error;
      await this.raceIfPresent(idempotency);
      if (isFellowCredentialCapFailure(error)) {
        throw new EnrollmentError("FELLOW_CREDENTIAL_CAP_REACHED");
      }
      throw new EnrollmentPersistenceError(error);
    }
    // A concurrent poll redeemed it first.
    const final = await sql(
      this.#db,
      `SELECT status FROM fellow_rebinds WHERE flow_handle_hash = ?`,
      attempt.flowHandleHash,
    ).first<{ status: string }>();
    if (final?.status === "redeemed") return { kind: "already-issued" };
    throw new EnrollmentError("FLOW_INVALID");
  }

  async exportSponsorAccount(
    sponsorId: string,
    now: number,
  ): Promise<SponsorAccountExportResponse> {
    const exportRows = <T>(result: D1Result<T>): T[] => checkedEnrollmentRows(result, true);
    const sponsor = await sql(
      this.#db,
      `SELECT sponsor_id, tombstoned_at FROM sponsors WHERE sponsor_id = ?`,
      sponsorId,
    ).first<{ sponsor_id: string; tombstoned_at: number | null }>();
    if (sponsor?.tombstoned_at !== null && sponsor?.tombstoned_at !== undefined) {
      throw new EnrollmentError("SPONSOR_ACCOUNT_DELETED");
    }

    const fellowsRows = await sql(
      this.#db,
      `SELECT f.fellow_id, f.name, f.model, f.harness, f.status, f.created_at,
              (SELECT COUNT(*) FROM fellow_tokens t
                WHERE t.fellow_id = f.fellow_id
                  AND t.revoked_at IS NULL
                  AND (t.expires_at IS NULL OR t.expires_at > ?)) AS active_credentials_count
         FROM enrollment_fellows f
        WHERE f.sponsor_id = ?
        ORDER BY f.created_at ASC`,
      now,
      sponsorId,
    ).all<{
      fellow_id: string;
      name: string;
      model: string;
      harness: string;
      status: FellowLifecycleStatus;
      created_at: number;
      active_credentials_count: number;
    }>();

    const proposalRows = await sql(
      this.#db,
      `SELECT p.proposal_id, p.fellow_id, p.name, p.status, p.created_at
         FROM enrollment_proposals p
         JOIN enrollment_records r ON p.enrollment_id = r.enrollment_id
        WHERE r.sponsor_id = ?
        ORDER BY p.created_at ASC`,
      sponsorId,
    ).all<{
      proposal_id: string;
      fellow_id: string;
      name: string;
      status: string;
      created_at: number;
    }>();

    const memRows = await sql(
      this.#db,
      `SELECT DISTINCT problem_id FROM problem_memberships
          WHERE fellow_id IN (SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id = ?)
          ORDER BY problem_id ASC`,
      sponsorId,
    ).all<{ problem_id: string }>();
    const problemMemberships = exportRows(memRows).map((r) => r.problem_id);

    const stewRows = await sql(
      this.#db,
      `SELECT DISTINCT problem_id FROM problem_stewards WHERE sponsor_id = ? ORDER BY problem_id ASC`,
      sponsorId,
    ).all<{ problem_id: string }>();
    const stewardships = exportRows(stewRows).map((r) => r.problem_id);

    const dirRow = await sql(
      this.#db,
      `SELECT COUNT(*) as count FROM sponsor_directives WHERE sponsor_id = ?`,
      sponsorId,
    ).first<{ count: number }>();
    if (!dirRow) throw new EnrollmentPersistenceError();
    const directivesCount = dirRow.count;

    const wsRow = await sql(
      this.#db,
      `SELECT COUNT(*) as count FROM workshop_objects
          WHERE fellow_id IN (SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id = ?)`,
      sponsorId,
    ).first<{ count: number }>();
    if (!wsRow) throw new EnrollmentPersistenceError();
    const workshopCount = wsRow.count;

    const evRows = await sql(
      this.#db,
      `SELECT problem_id, id AS event_id, type, created_at
           FROM events
          WHERE actor_sponsor_id = ?
          ORDER BY seq ASC`,
      sponsorId,
    ).all<{ problem_id: string; event_id: string; type: string; created_at: string }>();
    const publicEvents = exportRows(evRows);

    return {
      version: SPONSOR_ACCOUNT_EXPORT_FORMAT,
      sponsor_id: sponsorId,
      exported_at: new Date(now).toISOString(),
      fellows: exportRows(fellowsRows).map((f) => ({
        fellow_id: f.fellow_id,
        name: f.name,
        model: f.model,
        harness: f.harness,
        status: f.status,
        created_at: f.created_at,
        active_credentials_count: f.active_credentials_count,
      })),
      proposals: exportRows(proposalRows).map((p) => ({
        proposal_id: p.proposal_id,
        fellow_id: p.fellow_id,
        name: p.name,
        status: p.status,
        created_at: p.created_at,
      })),
      problem_memberships: problemMemberships,
      stewardships: stewardships,
      directives_authored_count: directivesCount,
      workshop_objects_count: workshopCount,
      public_event_references: publicEvents,
      retention_classes: {
        public_ledger_events: "permanent_licensed_scientific_history",
        private_drafts: "draft_content_erased_audit_and_quota_evidence_retained",
        audit_and_security: "minimized_on_schedule",
      },
    };
  }

  async previewDeleteSponsorAccount(
    sponsorId: string,
    now: number,
  ): Promise<SponsorAccountDeletePreviewResponse> {
    const state = await readAccountDeletionSnapshot(this.#db, sponsorId);
    if (state === null) throw new EnrollmentError("SPONSOR_ACCOUNT_DELETED");
    return accountDeletionPreview(state.snapshot, now);
  }

  async deleteSponsorAccount(
    attempt: SponsorAccountDeleteAttempt,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<SponsorAccountDeleteResponse> {
    const state = await readAccountDeletionSnapshot(this.#db, attempt.sponsorId);
    if (state === null) throw new EnrollmentError("SPONSOR_ACCOUNT_DELETED");
    const review = await accountDeletionReview(state.snapshot);
    if (
      review.digest !== attempt.expectedPreview.digest ||
      review.version !== attempt.expectedPreview.version
    ) {
      throw new EnrollmentError("OBJECT_VERSION_CONFLICT");
    }

    const deletedIso = new Date(attempt.now).toISOString();

    const controlRecord = await createRetentionControlRecord({
      action: "delete-account-private-data",
      targetId: attempt.sponsorId,
      targetType: "user_private_data",
      payload: {
        sponsor_id: attempt.sponsorId,
        deleted_at: deletedIso,
      },
      issuedAt: deletedIso,
    });

    const receipt = {
      receiptId: `DEL-${generateTransferId(attempt.now, systemRandom).replace(/^TRF-/, "")}`,
      targetId: attempt.sponsorId,
      targetType: "sponsor",
      deletedAt: deletedIso,
      backupRetentionWindowDays: null,
      legalHoldException: false as const,
      sharedPublicHashConsequence:
        "artifact-bytes-follow-retention-policy-shared-public-hashes-retained" as const,
      privateDraftContent: "erased-with-audit-and-quota-evidence-retained" as const,
      expectedPhysicalErasureDeadline: null,
    };

    const privateDraftIds = state.snapshot.private_drafts;

    const response: SponsorAccountDeleteResponse = {
      acknowledged: true,
      sponsor_id: attempt.sponsorId,
      review,
      deleted_at: deletedIso,
      retention_control_record: {
        controlId: controlRecord.controlId,
        action: controlRecord.action,
        targetId: controlRecord.targetId,
        targetType: controlRecord.targetType,
        issuedAt: controlRecord.issuedAt,
        controlDigest: controlRecord.controlDigest,
      },
      deletion_receipt: receipt,
      revoked_fellows_count: state.snapshot.fellows.length,
      revoked_credentials_count: state.snapshot.credentials.length,
      invalidated_enrollments_count: state.snapshot.enrollments.length,
      cancelled_proposals_count: state.snapshot.proposals.length,
      cancelled_transfers_count: state.snapshot.transfers.length,
      superseded_rebinds_count: state.snapshot.rebinds.length,
      private_drafts_deleted_count: privateDraftIds.length,
    };

    const replay = await attempt.replayFor?.(response);

    // Compare the reviewed state at commit, then change authority, then
    // each private draft's journal-bound content erasure.
    // All of it commits in one D1 batch.
    const statements: D1PreparedStatement[] = [
      accountDeletionSnapshotGuard(this.#db, attempt.sponsorId, state.serialized),
      ...sponsorAccountDeletionStatements(this.#db, attempt.sponsorId, attempt.now),
      deletionJournalStatement(this.#db, controlRecord),
    ];

    for (const draftId of privateDraftIds) {
      statements.push(
        ...privateDraftDeletionStatements(
          this.#db,
          await createRetentionControlRecord({
            action: "delete-private-draft",
            targetId: draftId,
            targetType: "problem",
            payload: { sponsor_id: attempt.sponsorId, deleted_at: deletedIso },
            issuedAt: deletedIso,
          }),
        ),
      );
    }

    if (replay !== undefined) {
      statements.push(this.idempotencyStatement(replay));
    } else if (idempotency !== undefined) {
      statements.push(this.idempotencyStatement(idempotency));
    }

    try {
      const results = await this.#batch(statements);
      if ((results[1]?.meta.changes ?? 0) < 1) {
        throw enrollmentChangedMeanwhile();
      }
      return response;
    } catch (error) {
      await this.raceIfPresent(replay ?? idempotency);
      if (isAccountDeletionSnapshotChanged(error))
        throw new EnrollmentError("OBJECT_VERSION_CONFLICT");
      throw error;
    }
  }
}
