import {
  type AdminSponsorReinstatementReceipt,
  AdminSponsorReinstatementReceiptSchema,
  type AdminSponsorReinstatementRequest,
  type AdminSponsorSuspensionReceipt,
  AdminSponsorSuspensionReceiptSchema,
  type AdminSponsorSuspensionRequest,
  type AdminSponsorSuspensionState,
  AdminSponsorSuspensionStateSchema,
  SPONSOR_SUSPENSION_HISTORY_LIMIT,
  SPONSOR_SUSPENSION_STEP_UP_SECONDS,
  type SponsorSuspensionStatus,
  SponsorSuspensionStatusSchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import {
  type NotificationConfig,
  sponsorNotificationStatements,
} from "../email/transactional-email.ts";
import { validatedProblem } from "../http/envelope";
import { checkedD1Batch } from "../krater/public-content.ts";
import { createRetentionControlRecord, deletionJournalStatement } from "../krater/retention.ts";
import {
  type SponsorReinstatementSnapshot,
  SponsorReinstatementSnapshotSchema,
  sponsorReinstatementInsert,
} from "../krater/sponsor-standing-retention.ts";
import { sha256Hex } from "../split/policy";
import { AUTOMATED_REJECTION_DECIDED_BY, mintModerationId, runModerationBatch } from "./store";

interface SuspensionRow {
  event_id: string;
  sponsor_id: string;
  revision: number;
  operator_id: string;
  reviewed_case_id: string;
  basis: "egregious-reviewed-case";
  reason: string;
  created_at: number;
  request_digest: string;
  paused_fellows: number;
  revoked_credentials: number;
  cancelled_enrollments: number;
  cancelled_transfers: number;
}

export class SponsorSuspensionError extends Error {
  constructor(
    readonly code:
      | "NOT_FOUND"
      | "TARGET"
      | "STEP_UP"
      | "CASE"
      | "APPEAL"
      | "REVIEWER"
      | "CONFLICT"
      | "REPLAY_CONFLICT",
  ) {
    super(code);
    this.name = "SponsorSuspensionError";
  }
}

function receipt(row: SuspensionRow): AdminSponsorSuspensionReceipt {
  return AdminSponsorSuspensionReceiptSchema.parse({
    sponsor_id: row.sponsor_id,
    event_id: row.event_id,
    audit_event_id: `OA-${row.event_id.slice(3)}`,
    revision: row.revision,
    status: "suspended",
    reviewed_case_id: row.reviewed_case_id,
    basis: row.basis,
    applied_at: new Date(row.created_at).toISOString(),
    affected: {
      paused_fellows: row.paused_fellows,
      revoked_credentials: row.revoked_credentials,
      cancelled_enrollments: row.cancelled_enrollments,
      cancelled_transfers: row.cancelled_transfers,
    },
  });
}

/** Whether this operator has to leave the end of a suspension to another one.
 * Nobody decides about their own account, whoever suspended it. The operator who
 * suspended also stands back while the site has a colleague who could decide. */
function needsOtherOperator(
  operatorId: string,
  operatorIds: ReadonlySet<string>,
  suspendedBy: string,
  sponsorId: string,
): boolean {
  if (operatorId === sponsorId) return true;
  return (
    operatorId === suspendedBy &&
    [...operatorIds].some((id) => id !== suspendedBy && id !== sponsorId)
  );
}

interface HistoryRow {
  event_id: string;
  revision: number;
  action: "suspended" | "reinstated";
  operator_id: string;
  reviewed_case_id: string;
  basis: string;
  reason: string;
  created_at: number;
  reverses_event_id: string | null;
  same_operator: number | null;
}

function historyEntry(row: HistoryRow) {
  return {
    event_id: row.event_id,
    audit_event_id: `OA-${row.event_id.slice(3)}`,
    revision: row.revision,
    action: row.action,
    operator_id: row.operator_id,
    reviewed_case_id: row.reviewed_case_id,
    basis: row.basis,
    reason: row.reason,
    applied_at: new Date(row.created_at).toISOString(),
    ...(row.action === "suspended"
      ? {}
      : { reverses_event_id: row.reverses_event_id, same_operator: row.same_operator === 1 }),
  };
}

/** The state, with what this operator may decide about it. */
export async function readSponsorSuspension(
  db: D1Database,
  sponsorId: string,
  operatorId: string,
  operatorIds: ReadonlySet<string>,
  now = Date.now(),
): Promise<AdminSponsorSuspensionState> {
  type StateRow = Omit<SuspensionRow, "event_id" | "revision"> & {
    event_id: string | null;
    current_revision: number;
    appeal_won: number;
    active_fellows: number;
    unrevoked_credentials: number;
    pending_enrollments: number;
    pending_transfers: number;
  };
  // One batch is one snapshot: the standing and its history cannot disagree.
  const [standing, decisions] = checkedD1Batch(
    await db.batch<StateRow | HistoryRow>([
      db
        .prepare(`SELECT s.sponsor_id, e.event_id, e.operator_id, e.reviewed_case_id, e.basis, e.reason, e.created_at,
      (SELECT COALESCE(MAX(revision), 0) FROM sponsor_suspension_events
        WHERE sponsor_id = s.sponsor_id) AS current_revision,
      EXISTS (SELECT 1 FROM screening_case_appeals
        WHERE case_id = e.reviewed_case_id AND state = 'released') AS appeal_won,
      (SELECT COUNT(*) FROM enrollment_fellows WHERE sponsor_id = s.sponsor_id
        AND status IN ('active', 'suspicious_review')) AS active_fellows,
      (SELECT COUNT(*) FROM fellow_tokens WHERE sponsor_id = s.sponsor_id AND revoked_at IS NULL) AS unrevoked_credentials,
      (SELECT COUNT(*) FROM enrollment_records r WHERE r.sponsor_id = s.sponsor_id AND r.invalidated = 0
        AND r.secret_expires_at > ? AND NOT EXISTS (SELECT 1 FROM enrollment_proposals p
          WHERE p.enrollment_id = r.enrollment_id AND p.status <> 'pending')) AS pending_enrollments,
      (SELECT COUNT(*) FROM sponsor_fellow_transfers WHERE status = 'pending'
        AND (source_sponsor_id = s.sponsor_id OR target_sponsor_id = s.sponsor_id)) AS pending_transfers
      FROM sponsors s LEFT JOIN suspended_sponsors e ON e.sponsor_id = s.sponsor_id
      WHERE s.sponsor_id = ? AND s.tombstoned_at IS NULL`)
        .bind(now, sponsorId),
      db
        .prepare(`SELECT e.event_id, e.revision, e.action, e.operator_id, e.reviewed_case_id, e.basis,
        e.reason, e.created_at, e.reverses_event_id,
        (SELECT ended.operator_id = e.operator_id FROM sponsor_suspension_events ended
          WHERE ended.event_id = e.reverses_event_id) AS same_operator
      FROM sponsor_suspension_events e WHERE e.sponsor_id = ? ORDER BY e.revision DESC LIMIT ?`)
        .bind(sponsorId, SPONSOR_SUSPENSION_HISTORY_LIMIT),
    ]),
    2,
  );
  const row = standing?.results[0] as StateRow | undefined;
  if (row === undefined) throw new SponsorSuspensionError("NOT_FOUND");
  return AdminSponsorSuspensionStateSchema.parse({
    sponsor_id: sponsorId,
    revision: row.current_revision,
    status: row.event_id == null ? "active" : "suspended",
    history: {
      // Revisions count from one without gaps.
      total: row.current_revision,
      entries: ((decisions?.results ?? []) as HistoryRow[]).map(historyEntry),
    },
    ...(row.event_id == null
      ? {}
      : {
          reinstatement: {
            appeal_won: row.appeal_won === 1,
            needs_other_operator: needsOtherOperator(
              operatorId,
              operatorIds,
              row.operator_id,
              sponsorId,
            ),
          },
        }),
    suspension:
      row.event_id == null
        ? null
        : {
            event_id: row.event_id,
            audit_event_id: `OA-${row.event_id.slice(3)}`,
            reviewed_case_id: row.reviewed_case_id,
            basis: row.basis,
            reason: row.reason,
            applied_at: new Date(row.created_at).toISOString(),
          },
    impact: {
      active_fellows: row.active_fellows,
      unrevoked_credentials: row.unrevoked_credentials,
      pending_enrollments: row.pending_enrollments,
      pending_transfers: row.pending_transfers,
    },
  });
}

export async function readSponsorSuspensionStatus(
  db: D1Database,
  sponsorId: string,
): Promise<SponsorSuspensionStatus> {
  const row = await db
    .prepare(`SELECT e.event_id, e.created_at, r.event_id AS reinstated_id, r.created_at AS reinstated_at
      FROM sponsors s LEFT JOIN suspended_sponsors e ON e.sponsor_id = s.sponsor_id
      LEFT JOIN sponsor_suspension_events r ON r.sponsor_id = s.sponsor_id AND r.action = 'reinstated'
        AND r.revision = (SELECT MAX(revision) FROM sponsor_suspension_events
          WHERE sponsor_id = s.sponsor_id)
      WHERE s.sponsor_id = ? AND s.tombstoned_at IS NULL`)
    .bind(sponsorId)
    .first<{
      event_id: string | null;
      created_at: number | null;
      reinstated_id: string | null;
      reinstated_at: number | null;
    }>();
  if (row === null) throw new SponsorSuspensionError("NOT_FOUND");
  return SponsorSuspensionStatusSchema.parse({
    sponsor_id: sponsorId,
    status: row.event_id === null ? "active" : "suspended",
    ...(row.reinstated_id === null
      ? {}
      : {
          reinstated: {
            event_id: row.reinstated_id,
            audit_event_id: `OA-${row.reinstated_id.slice(3)}`,
            applied_at: new Date(row.reinstated_at as number).toISOString(),
          },
        }),
    suspension:
      row.event_id === null
        ? null
        : {
            event_id: row.event_id,
            audit_event_id: `OA-${row.event_id.slice(3)}`,
            applied_at: new Date(row.created_at as number).toISOString(),
            appeal: "SPONSOR_APPEAL_AVAILABLE",
          },
  });
}

/** No missing-table fallback: unreadable moderation authority must fail closed. */
export async function sponsorMutationRefusal(
  db: D1Database,
  sponsorId: string,
  method: string,
  action: string,
): Promise<Response | undefined> {
  if (
    method === "GET" ||
    method === "HEAD" ||
    [
      "sponsor.bootstrap",
      "sponsor.account.export",
      "sponsor.account.export-page",
      "sponsor.account.delete-preview",
      "sponsor.account.delete",
      "workshop.read",
      "workshop.list",
      "workshop.search",
      "inbox.read",
      "fellow.activity.read",
      "sponsor.reports.list",
      "sponsor.syntheses.drafts.list",
      "lease.list",
      "sponsor.screening-appeals.submit",
      "sponsor.integrity.cases.query",
      "sponsor.integrity.cases.read",
      "sponsor.integrity.cases.respond",
    ].includes(action)
  )
    return undefined;
  const suspended = await db
    .prepare("SELECT event_id FROM suspended_sponsors WHERE sponsor_id = ?")
    .bind(sponsorId)
    .first<{ event_id: string }>();
  if (suspended === null) return undefined;
  return validatedProblem({
    status: 403,
    code: "WRITE_REFUSED",
    title: "Account authority is not available for this action",
    detail: "This account cannot authorize new work or credentials.",
    fixHint:
      "Read your account status in the sponsor console. The accountable human may appeal; account export remains available.",
    headers: { "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" },
  });
}

export async function suspendSponsor(
  db: D1Database,
  sponsorId: string,
  operatorId: string,
  command: AdminSponsorSuspensionRequest,
  idempotencyKey: string,
  now = Date.now(),
  notifications?: NotificationConfig,
): Promise<AdminSponsorSuspensionReceipt> {
  if (command.sponsor_id !== sponsorId) throw new SponsorSuspensionError("TARGET");
  const keyHash = await sha256Hex(idempotencyKey);
  const { step_up_authenticated_at: _authTime, ...intent } = command;
  const digest = await sha256Hex(JSON.stringify(intent));
  const replay = async () => {
    const row = await db
      .prepare(`SELECT * FROM sponsor_suspension_events
        WHERE sponsor_id = ? AND operator_id = ? AND idempotency_key_hash = ?`)
      .bind(sponsorId, operatorId, keyHash)
      .first<SuspensionRow>();
    if (row === null) return null;
    if (row.request_digest !== digest) throw new SponsorSuspensionError("REPLAY_CONFLICT");
    return receipt(row);
  };
  // An already accepted command returns its historical receipt even after the
  // authentication window or account changes. It performs no mutation.
  const prior = await replay();
  if (prior !== null) return prior;
  const age = Math.floor(now / 1000) - command.step_up_authenticated_at;
  if (age < 0 || age > SPONSOR_SUSPENSION_STEP_UP_SECONDS)
    throw new SponsorSuspensionError("STEP_UP");
  // The same rule ends a suspension: nobody decides about their own account. On a
  // site with one operator nobody could undo this one.
  if (operatorId === sponsorId) throw new SponsorSuspensionError("REVIEWER");
  const state = await readSponsorSuspension(db, sponsorId, operatorId, new Set(), now);
  if (state.status !== "active" || state.revision !== command.expected_revision)
    throw new SponsorSuspensionError("CONFLICT");
  // An overturned rejection supports no suspension, and neither does a case that
  // supported one which has been lifted.
  const reviewed = await db
    .prepare(`SELECT case_id FROM screening_cases c WHERE case_id = ? AND sponsor_id = ?
      AND state = 'rejected' AND decided_by IS NOT NULL AND decided_by <> ?
      AND NOT EXISTS (SELECT 1 FROM screening_case_appeals a
        WHERE a.case_id = c.case_id AND a.state = 'released')
      AND NOT EXISTS (SELECT 1 FROM sponsor_suspension_events e
        WHERE e.reviewed_case_id = c.case_id AND e.action = 'reinstated')`)
    .bind(command.reviewed_case_id, sponsorId, AUTOMATED_REJECTION_DECIDED_BY)
    .first<{ case_id: string }>();
  if (reviewed === null) throw new SponsorSuspensionError("CASE");
  const eventId = mintModerationId("SS");
  const control = await createRetentionControlRecord({
    action: "suspend-sponsor",
    targetType: "sponsor",
    targetId: sponsorId,
    issuedAt: new Date(now).toISOString(),
    payload: { event_id: eventId, reviewed_case_id: command.reviewed_case_id },
  });
  try {
    // Consequence counts are captured by the INSERT's own snapshot, not the
    // UI preview. The trigger validates them and applies the whole cascade.
    await runModerationBatch(
      db,
      [
        db
          .prepare(`INSERT INTO sponsor_suspension_events (
        event_id, sponsor_id, operator_id, reviewed_case_id, basis, reason, created_at,
        step_up_authenticated_at, idempotency_key_hash, request_digest, revision,
        paused_fellows, revoked_credentials, cancelled_enrollments, cancelled_transfers
      ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11,
        (SELECT COUNT(*) FROM enrollment_fellows WHERE sponsor_id = ?2 AND status IN ('active', 'suspicious_review')),
        (SELECT COUNT(*) FROM fellow_tokens WHERE sponsor_id = ?2 AND revoked_at IS NULL),
        (SELECT COUNT(*) FROM enrollment_records e WHERE e.sponsor_id = ?2 AND e.invalidated = 0
          AND e.secret_expires_at > ?7 AND NOT EXISTS (SELECT 1 FROM enrollment_proposals p
            WHERE p.enrollment_id = e.enrollment_id AND p.status <> 'pending')),
        (SELECT COUNT(*) FROM sponsor_fellow_transfers WHERE status = 'pending'
          AND (source_sponsor_id = ?2 OR target_sponsor_id = ?2))`)
          .bind(
            eventId,
            sponsorId,
            operatorId,
            command.reviewed_case_id,
            command.basis,
            command.reason,
            now,
            command.step_up_authenticated_at,
            keyHash,
            digest,
            command.expected_revision + 1,
          ),
        deletionJournalStatement(db, control, {
          sql: "EXISTS (SELECT 1 FROM sponsor_suspension_events WHERE event_id = ?)",
          bindings: [eventId],
        }),
        ...(await sponsorNotificationStatements(db, notifications, {
          emailClass: "security_alert",
          idempotencyKey: `ops7:security_alert:suspension:${eventId}`,
          causalEventId: eventId,
          sponsorId,
          guard: "suspension",
          actionPath: "/console/account",
          summaryLabel: "Sponsor account suspension notice",
          referenceId: eventId,
          occurredAt: now,
        })),
      ],
      "SPONSOR_SUSPENSION_STORAGE_FAILED",
    );
  } catch (error) {
    const concurrent = await replay();
    if (concurrent !== null) return concurrent;
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("SPONSOR_SUSPENSION_NOT_CURRENT") ||
      message.includes("UNIQUE constraint failed")
    )
      throw new SponsorSuspensionError("CONFLICT");
    throw error;
  }
  const committed = await replay();
  if (committed === null) throw new Error("SPONSOR_SUSPENSION_RECEIPT_MISSING");
  return committed;
}

function reinstatementReceipt(
  row: SponsorReinstatementSnapshot,
  sameOperator: boolean,
): AdminSponsorReinstatementReceipt {
  return AdminSponsorReinstatementReceiptSchema.parse({
    sponsor_id: row.sponsor_id,
    event_id: row.event_id,
    audit_event_id: `OA-${row.event_id.slice(3)}`,
    revision: row.revision,
    status: "active",
    reverses_event_id: row.reverses_event_id,
    reviewed_case_id: row.reviewed_case_id,
    basis: row.basis,
    same_operator: sameOperator,
    applied_at: new Date(row.created_at).toISOString(),
  });
}

/** End the suspension in force. Fellows stay paused and revoked tokens stay
 * revoked: the sponsor resumes each Fellow and issues new tokens. */
export async function reinstateSponsor(
  db: D1Database,
  sponsorId: string,
  operatorId: string,
  operatorIds: ReadonlySet<string>,
  command: AdminSponsorReinstatementRequest,
  idempotencyKey: string,
  now = Date.now(),
  notifications?: NotificationConfig,
): Promise<AdminSponsorReinstatementReceipt> {
  if (command.sponsor_id !== sponsorId) throw new SponsorSuspensionError("TARGET");
  const keyHash = await sha256Hex(idempotencyKey);
  const { step_up_authenticated_at: _authTime, ...intent } = command;
  const digest = await sha256Hex(JSON.stringify(intent));
  const replay = async () => {
    const row = await db
      .prepare(`SELECT e.*, (SELECT ended.operator_id = e.operator_id
          FROM sponsor_suspension_events ended WHERE ended.event_id = e.reverses_event_id) AS same_operator
        FROM sponsor_suspension_events e
        WHERE e.sponsor_id = ? AND e.operator_id = ? AND e.idempotency_key_hash = ?`)
      .bind(sponsorId, operatorId, keyHash)
      .first<SponsorReinstatementSnapshot & { same_operator: number | null }>();
    if (row === null) return null;
    if (row.request_digest !== digest) throw new SponsorSuspensionError("REPLAY_CONFLICT");
    return reinstatementReceipt(row, row.same_operator === 1);
  };
  const prior = await replay();
  if (prior !== null) return prior;
  const age = Math.floor(now / 1000) - command.step_up_authenticated_at;
  if (age < 0 || age > SPONSOR_SUSPENSION_STEP_UP_SECONDS)
    throw new SponsorSuspensionError("STEP_UP");
  const state = await readSponsorSuspension(db, sponsorId, operatorId, operatorIds, now);
  if (
    state.status !== "suspended" ||
    state.revision !== command.expected_revision ||
    state.suspension.event_id !== command.suspension_event_id
  )
    throw new SponsorSuspensionError("CONFLICT");
  if (state.reinstatement?.needs_other_operator !== false)
    throw new SponsorSuspensionError("REVIEWER");
  if (command.basis === "won-appeal" && state.reinstatement?.appeal_won !== true)
    throw new SponsorSuspensionError("APPEAL");
  const decision = SponsorReinstatementSnapshotSchema.parse({
    event_id: mintModerationId("SS"),
    sponsor_id: sponsorId,
    revision: command.expected_revision + 1,
    operator_id: operatorId,
    reviewed_case_id: state.suspension.reviewed_case_id,
    reverses_event_id: command.suspension_event_id,
    basis: command.basis,
    reason: command.reason,
    created_at: now,
    step_up_authenticated_at: command.step_up_authenticated_at,
    idempotency_key_hash: keyHash,
    request_digest: digest,
  });
  const control = await createRetentionControlRecord({
    action: "reinstate-sponsor",
    targetType: "sponsor",
    targetId: sponsorId,
    issuedAt: new Date(now).toISOString(),
    payload: decision,
  });
  try {
    await runModerationBatch(
      db,
      [
        sponsorReinstatementInsert(db, decision),
        deletionJournalStatement(db, control, {
          sql: "EXISTS (SELECT 1 FROM sponsor_suspension_events WHERE event_id = ?)",
          bindings: [decision.event_id],
        }),
        ...(await sponsorNotificationStatements(db, notifications, {
          emailClass: "security_alert",
          idempotencyKey: `ops7:security_alert:reinstatement:${decision.event_id}`,
          causalEventId: decision.event_id,
          sponsorId,
          guard: "suspension",
          actionPath: "/console/account",
          summaryLabel: "Sponsor account reinstatement notice",
          referenceId: decision.event_id,
          occurredAt: now,
        })),
      ],
      "SPONSOR_REINSTATEMENT_STORAGE_FAILED",
    );
  } catch (error) {
    const concurrent = await replay();
    if (concurrent !== null) return concurrent;
    const message = error instanceof Error ? error.message : String(error);
    if (
      message.includes("SPONSOR_SUSPENSION_NOT_CURRENT") ||
      message.includes("SPONSOR_REINSTATEMENT_NOT_CURRENT") ||
      message.includes("UNIQUE constraint failed")
    )
      throw new SponsorSuspensionError("CONFLICT");
    throw error;
  }
  const committed = await replay();
  if (committed === null) throw new Error("SPONSOR_REINSTATEMENT_RECEIPT_MISSING");
  return committed;
}
