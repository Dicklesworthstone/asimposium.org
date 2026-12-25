import {
  OperatorScreeningAppealsResponseSchema,
  type ScreeningAppealDecision,
  ScreeningAppealReceiptSchema,
  type ScreeningAppealRequest,
  SponsorScreeningCasesResponseSchema,
} from "@asimposium/contracts/appeals";
import { STEP_UP_NO_CLOCK_SKEW, stepUpIsRecent } from "@asimposium/contracts/step-up";
import type { D1Database } from "@cloudflare/workers-types";
import {
  type NotificationConfig,
  sponsorNotificationStatements,
} from "../email/transactional-email.ts";
import { inboxNoticeStatement, logWrittenNotices } from "../inbox/notice-write";
import { canonicalJson, sha256Hex } from "../krater/krater";
import { checkedD1Batch, checkedD1Rows } from "../krater/public-content";
import {
  AUTOMATED_REJECTION_DECIDED_BY,
  heldCategory,
  logScreeningCaseOutcome,
  mintModerationId,
  moderationLogStatement,
  sponsorCaseActorId,
} from "./store";

export class ScreeningAppealError extends Error {
  constructor(readonly code: "NOT_FOUND" | "CONFLICT" | "STEP_UP" | "REVIEWER") {
    super(`SCREENING_APPEAL_${code}`);
  }
}
export interface AppealRow {
  appeal_id: string;
  case_id: string;
  sponsor_id: string;
  statement: string;
  request_digest: string;
  key_hash: string;
  submitted_at: string;
  state: "pending" | "released" | "upheld";
  decided_at: string | null;
  decided_by: string | null;
  decision_digest: string | null;
  decision_key_hash: string | null;
  audit_event_id: string | null;
}
const OWNED_CASE = `c.sponsor_id = ?1 AND f.sponsor_id = ?1 AND s.tombstoned_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = c.problem_id)`;
const JOIN_OWNER = `JOIN enrollment_fellows f ON f.fellow_id = c.fellow_id
  JOIN sponsors s ON s.sponsor_id = f.sponsor_id`;
const OWNED_SPONSOR_CASE = `c.sponsor_id = ?1 AND s.tombstoned_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM suspended_sponsors se WHERE se.sponsor_id = s.sponsor_id)
  AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = c.problem_id)`;
const JOIN_SPONSOR_OWNER = `JOIN sponsors s ON s.sponsor_id = c.sponsor_id`;
function isMissingSponsorAppealsTable(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("no such table: sponsor_screening_cases") ||
      error.message.includes("no such table: sponsor_screening_case_appeals"))
  );
}
// Match the operator queue when human review became mandatory on a retry.
const CASE_CATEGORY = `CASE WHEN c.boundary_review_json IS NOT NULL
  THEN 'dual-use-boundary' ELSE c.coarse_category END AS coarse_category`;
export function appealReceipt(
  row: Pick<
    AppealRow,
    "appeal_id" | "case_id" | "state" | "submitted_at" | "decided_at" | "audit_event_id"
  >,
) {
  return ScreeningAppealReceiptSchema.parse({
    appeal_id: row.appeal_id,
    case_id: row.case_id,
    state: row.state,
    submitted_at: row.submitted_at,
    decided_at: row.decided_at,
    audit_event_id: row.audit_event_id,
  });
}
export async function appealKeyDigest(key: string) {
  if (!/^[A-Za-z0-9._-]{1,160}$/.test(key)) throw new ScreeningAppealError("CONFLICT");
  return sha256Hex(key);
}
/** The checks and digests that every decision of an appeal starts with. */
export async function appealDecisionIntent(request: ScreeningAppealDecision, key: string) {
  if (!stepUpIsRecent(request.step_up_authenticated_at, STEP_UP_NO_CLOCK_SKEW))
    throw new ScreeningAppealError("STEP_UP");
  return {
    keyHash: await appealKeyDigest(key),
    // Authentication freshness is renewed on retry, not part of the durable intent.
    digest: await sha256Hex(
      canonicalJson({
        appeal_id: request.appeal_id,
        decision: request.decision,
        reason: request.reason,
      }),
    ),
  };
}
export async function sponsorScreeningCases(db: D1Database, sponsorId: string, caseId?: string) {
  let rows: Record<string, unknown>[];
  try {
    rows = checkedD1Rows(
      await db
        .prepare(`SELECT * FROM (
        SELECT c.case_id, c.problem_id, c.fellow_id, c.route, c.state, c.created_at,
        a.appeal_id, a.state AS appeal_state,
        a.submitted_at, a.decided_at AS appeal_decided_at, a.audit_event_id
        FROM screening_cases c ${JOIN_OWNER}
        LEFT JOIN screening_case_appeals a ON a.case_id = c.case_id
        WHERE ${OWNED_CASE} AND (?2 IS NULL OR c.case_id = ?2)
        UNION ALL
        SELECT c.case_id, c.problem_id, 'sponsor:' || c.sponsor_id AS fellow_id, c.route, c.state,
        c.created_at, a.appeal_id, a.state AS appeal_state,
        a.submitted_at, a.decided_at AS appeal_decided_at, a.audit_event_id
        FROM sponsor_screening_cases c ${JOIN_SPONSOR_OWNER}
        LEFT JOIN sponsor_screening_case_appeals a ON a.case_id = c.case_id
        WHERE ${OWNED_SPONSOR_CASE} AND (?2 IS NULL OR c.case_id = ?2)
      )
      ORDER BY created_at DESC, case_id DESC LIMIT 51`)
        .bind(sponsorId, caseId ?? null)
        .all<Record<string, unknown>>(),
      "Screening case read failed",
    );
  } catch (error) {
    if (!isMissingSponsorAppealsTable(error)) throw error;
    rows = checkedD1Rows(
      await db
        .prepare(`SELECT c.*, a.appeal_id, a.state AS appeal_state,
      a.submitted_at, a.decided_at AS appeal_decided_at, a.audit_event_id
      FROM screening_cases c ${JOIN_OWNER}
      LEFT JOIN screening_case_appeals a ON a.case_id = c.case_id
      WHERE ${OWNED_CASE} AND (?2 IS NULL OR c.case_id = ?2)
      ORDER BY c.created_at DESC, c.case_id DESC LIMIT 51`)
        .bind(sponsorId, caseId ?? null)
        .all<Record<string, unknown>>(),
      "Screening case read failed",
    );
  }
  return SponsorScreeningCasesResponseSchema.parse({
    has_more: rows.length > 50,
    cases: rows.slice(0, 50).map((row) => ({
      case_id: row.case_id,
      problem_id: row.problem_id,
      fellow_id: row.fellow_id,
      route: row.route,
      state: row.state,
      created_at: row.created_at,
      appeal: row.appeal_id
        ? {
            appeal_id: row.appeal_id,
            case_id: row.case_id,
            state: row.appeal_state,
            submitted_at: row.submitted_at,
            decided_at: row.appeal_decided_at,
            audit_event_id: row.audit_event_id,
          }
        : null,
    })),
  });
}
export async function submitScreeningAppeal(
  db: D1Database,
  sponsorId: string,
  request: ScreeningAppealRequest,
  key: string,
) {
  const keyHash = await appealKeyDigest(key),
    digest = await sha256Hex(canonicalJson(request));
  // Replays also recheck current ownership; old sponsorship cannot read an appeal.
  let sponsorOwned = false;
  let owned = await db
    .prepare(`SELECT ${CASE_CATEGORY}, c.decided_by FROM screening_cases c ${JOIN_OWNER}
    WHERE ${OWNED_CASE} AND c.case_id = ?2 AND c.state = 'rejected'`)
    .bind(sponsorId, request.case_id)
    .first<{ coarse_category: string; decided_by: string }>();
  if (!owned) {
    try {
      owned = await db
        .prepare(`SELECT ${CASE_CATEGORY}, c.decided_by FROM sponsor_screening_cases c ${JOIN_SPONSOR_OWNER}
        WHERE ${OWNED_SPONSOR_CASE} AND c.case_id = ?2 AND c.state = 'rejected'`)
        .bind(sponsorId, request.case_id)
        .first<{ coarse_category: string; decided_by: string }>();
      if (owned) sponsorOwned = true;
    } catch (error) {
      if (!isMissingSponsorAppealsTable(error)) throw error;
    }
  }
  if (!owned) throw new ScreeningAppealError("NOT_FOUND");
  const appealTable = sponsorOwned ? "sponsor_screening_case_appeals" : "screening_case_appeals";
  const caseTable = sponsorOwned ? "sponsor_screening_cases" : "screening_cases";
  const joinOwner = sponsorOwned ? JOIN_SPONSOR_OWNER : JOIN_OWNER;
  const ownedCase = sponsorOwned ? OWNED_SPONSOR_CASE : OWNED_CASE;
  const prior = await db
    .prepare(`SELECT a.* FROM ${appealTable} a
    JOIN ${caseTable} c ON c.case_id = a.case_id ${joinOwner}
    WHERE ${ownedCase} AND a.sponsor_id = ?1 AND (a.key_hash = ?2 OR a.case_id = ?3)`)
    .bind(sponsorId, keyHash, request.case_id)
    .all<AppealRow>();
  const priorRows = checkedD1Rows(prior, "Screening appeal read failed");
  if (priorRows.length) {
    const row = priorRows[0];
    if (
      !row ||
      priorRows.length !== 1 ||
      row.key_hash !== keyHash ||
      row.request_digest !== digest ||
      row.case_id !== request.case_id
    )
      throw new ScreeningAppealError("CONFLICT");
    return appealReceipt(row);
  }
  const appealId = mintModerationId("AP");
  await db
    .prepare(`INSERT INTO ${appealTable}
    (appeal_id,case_id,sponsor_id,statement,request_digest,key_hash,submitted_at)
    VALUES(?,?,?,?,?,?,?) ON CONFLICT DO NOTHING`)
    .bind(
      appealId,
      request.case_id,
      sponsorId,
      request.statement,
      digest,
      keyHash,
      new Date().toISOString(),
    )
    .run();
  const row = await db
    .prepare(`SELECT a.* FROM ${appealTable} a
    JOIN ${caseTable} c ON c.case_id = a.case_id ${joinOwner}
    WHERE ${ownedCase} AND a.sponsor_id = ?1 AND a.key_hash = ?2`)
    .bind(sponsorId, keyHash)
    .first<AppealRow>();
  if (!row || row.case_id !== request.case_id || row.request_digest !== digest)
    throw new ScreeningAppealError("CONFLICT");
  if (row.appeal_id === appealId)
    logScreeningCaseOutcome(
      row.case_id,
      owned.coarse_category,
      owned.decided_by,
      "pending",
      appealId,
    );
  return appealReceipt(row);
}
export async function operatorScreeningAppeals(db: D1Database, appealId?: string) {
  type OperatorAppealQueryRow = AppealRow & {
    problem_id: string;
    fellow_id: string;
    original_operator_id: string;
    route: string;
  };
  let rows: OperatorAppealQueryRow[];
  try {
    rows = checkedD1Rows(
      await db
        .prepare(`SELECT * FROM (
        SELECT a.appeal_id, a.case_id, a.sponsor_id, a.statement, a.request_digest,
        a.key_hash, a.submitted_at, a.state, a.decided_at, a.decided_by, a.decision_digest,
        a.decision_key_hash, a.audit_event_id, c.problem_id, c.fellow_id,
        c.decided_by AS original_operator_id, c.route
        FROM screening_case_appeals a JOIN screening_cases c ON c.case_id = a.case_id
        ${JOIN_OWNER} WHERE ((?1 IS NULL AND a.state = 'pending') OR a.appeal_id = ?1) AND c.state = 'rejected'
          AND c.sponsor_id = a.sponsor_id AND f.sponsor_id = a.sponsor_id AND s.tombstoned_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = c.problem_id)
        UNION ALL
        SELECT a.appeal_id, a.case_id, a.sponsor_id, a.statement, a.request_digest,
        a.key_hash, a.submitted_at, a.state, a.decided_at, a.decided_by, a.decision_digest,
        a.decision_key_hash, a.audit_event_id, c.problem_id, 'sponsor:' || c.sponsor_id AS fellow_id,
        c.decided_by AS original_operator_id, c.route
        FROM sponsor_screening_case_appeals a JOIN sponsor_screening_cases c ON c.case_id = a.case_id
        ${JOIN_SPONSOR_OWNER} WHERE ((?1 IS NULL AND a.state = 'pending') OR a.appeal_id = ?1) AND c.state = 'rejected'
          AND c.sponsor_id = a.sponsor_id AND s.tombstoned_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM suspended_sponsors se WHERE se.sponsor_id = s.sponsor_id)
          AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = c.problem_id)
      )
      ORDER BY submitted_at, appeal_id LIMIT 51`)
        .bind(appealId ?? null)
        .all<OperatorAppealQueryRow>(),
      "Screening appeal read failed",
    );
  } catch (error) {
    if (!isMissingSponsorAppealsTable(error)) throw error;
    rows = checkedD1Rows(
      await db
        .prepare(`SELECT a.*, c.problem_id, c.fellow_id, c.decided_by AS original_operator_id, c.route
      FROM screening_case_appeals a JOIN screening_cases c ON c.case_id = a.case_id
      ${JOIN_OWNER} WHERE ((?1 IS NULL AND a.state = 'pending') OR a.appeal_id = ?1) AND c.state = 'rejected'
        AND c.sponsor_id = a.sponsor_id AND f.sponsor_id = a.sponsor_id AND s.tombstoned_at IS NULL
        AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = c.problem_id)
      ORDER BY a.submitted_at, a.appeal_id LIMIT 51`)
        .bind(appealId ?? null)
        .all<OperatorAppealQueryRow>(),
      "Screening appeal read failed",
    );
  }
  return OperatorScreeningAppealsResponseSchema.parse({
    has_more: rows.length > 50,
    appeals: rows.slice(0, 50).map((row) => ({
      ...appealReceipt(row),
      sponsor_id: row.sponsor_id,
      fellow_id: row.fellow_id,
      problem_id: row.problem_id,
      statement: row.statement,
      original_operator_id:
        row.original_operator_id === AUTOMATED_REJECTION_DECIDED_BY
          ? null
          : row.original_operator_id,
    })),
  });
}
export async function decideScreeningAppeal(
  db: D1Database,
  operatorId: string,
  request: ScreeningAppealDecision,
  key: string,
  notifications?: NotificationConfig,
) {
  const { keyHash, digest } = await appealDecisionIntent(request, key);
  type DecisionRow = AppealRow & {
    fellow_id: string;
    problem_id: string;
    coarse_category: string;
    original_operator_id: string;
    route: string;
  };
  let sponsorOwned = false;
  let row = await db
    .prepare(`SELECT a.*, c.fellow_id, c.problem_id, ${CASE_CATEGORY}, c.route,
    c.decided_by AS original_operator_id FROM screening_case_appeals a
    JOIN screening_cases c ON c.case_id = a.case_id ${JOIN_OWNER}
    WHERE a.appeal_id = ? AND c.state = 'rejected' AND c.sponsor_id = a.sponsor_id
      AND f.sponsor_id = a.sponsor_id AND s.tombstoned_at IS NULL
      AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = c.problem_id)`)
    .bind(request.appeal_id)
    .first<DecisionRow>();
  if (!row) {
    try {
      const sponsorRow = await db
        .prepare(`SELECT a.*, c.problem_id, ${CASE_CATEGORY}, c.route,
        c.decided_by AS original_operator_id FROM sponsor_screening_case_appeals a
        JOIN sponsor_screening_cases c ON c.case_id = a.case_id ${JOIN_SPONSOR_OWNER}
        WHERE a.appeal_id = ? AND c.state = 'rejected' AND c.sponsor_id = a.sponsor_id
          AND s.tombstoned_at IS NULL
          AND NOT EXISTS (SELECT 1 FROM suspended_sponsors se WHERE se.sponsor_id = s.sponsor_id)
          AND NOT EXISTS (SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = c.problem_id)`)
        .bind(request.appeal_id)
        .first<Omit<DecisionRow, "fellow_id">>();
      if (sponsorRow) {
        row = { ...sponsorRow, fellow_id: sponsorCaseActorId(sponsorRow.sponsor_id) };
        sponsorOwned = true;
      }
    } catch (error) {
      if (!isMissingSponsorAppealsTable(error)) throw error;
    }
  }
  if (!row) throw new ScreeningAppealError("NOT_FOUND");
  if (
    operatorId === row.sponsor_id ||
    (row.original_operator_id !== AUTOMATED_REJECTION_DECIDED_BY &&
      operatorId === row.original_operator_id)
  )
    throw new ScreeningAppealError("REVIEWER");
  if (row.state !== "pending") {
    if (
      row.decision_digest !== digest ||
      row.decision_key_hash !== keyHash ||
      row.decided_by !== operatorId
    )
      throw new ScreeningAppealError("CONFLICT");
    return appealReceipt(row);
  }
  const at = new Date().toISOString(),
    auditId = mintModerationId("OA");
  const state = request.decision === "release" ? "released" : "upheld";
  const appealTable = sponsorOwned ? "sponsor_screening_case_appeals" : "screening_case_appeals";
  const guard = `EXISTS(SELECT 1 FROM ${appealTable} WHERE appeal_id = ? AND audit_event_id = ?)`;
  const appealStatements = [
    db
      .prepare(`UPDATE ${appealTable} SET state = ?, decided_at = ?, decided_by = ?,
      decision_reason = ?, decision_key_hash = ?, decision_digest = ?, audit_event_id = ?
      WHERE appeal_id = ? AND state = 'pending'`)
      .bind(state, at, operatorId, request.reason, keyHash, digest, auditId, row.appeal_id),
    db
      .prepare(`INSERT INTO operator_audit (event_id,seq,operator_id,action,target_id,reason,
      before_state_digest,after_state_digest,created_at)
      SELECT ?, (SELECT COALESCE(MAX(seq),0)+1 FROM operator_audit), ?, ?, ?, ?, ?, ?, ? WHERE ${guard}`)
      .bind(
        auditId,
        operatorId,
        `screening-appeal.${request.decision}`,
        row.appeal_id,
        request.reason,
        await sha256Hex(canonicalJson({ appeal: row.appeal_id, state: "pending" })),
        await sha256Hex(canonicalJson({ appeal: row.appeal_id, state })),
        at,
        row.appeal_id,
        auditId,
      ),
    moderationLogStatement(
      db,
      {
        action: state === "released" ? "released" : "rejected",
        category: heldCategory(sponsorOwned, row.case_id, row.coarse_category),
        subject: "candidate",
        problemId: row.problem_id,
        createdAt: at,
      },
      { sql: guard, bindings: [row.appeal_id, auditId] },
    ),
    ...(sponsorOwned
      ? []
      : [
          await inboxNoticeStatement(
            db,
            {
              fellowId: row.fellow_id,
              problemId: row.problem_id,
              noticeType: "moderation_outcome",
              title:
                state === "released"
                  ? "A screening appeal was released"
                  : "A rejection was upheld on appeal",
              detail:
                state === "released"
                  ? row.route === "artifact-publications"
                    ? `Case ${row.case_id}: the sponsor's appeal approved the held artifact. Read its publication status and use its recovery action with a current owned session. Fresh consent and unchanged sources are required before publication.`
                    : `Case ${row.case_id}: the sponsor's appeal was released. Resubmit exactly the original request to publish after the current authorization and context checks. No content was published by the appeal.`
                  : `Case ${row.case_id}: a different reviewer upheld the rejection after considering the sponsor's appeal. No content was published.`,
              causedByEventId: auditId,
              targetId: row.case_id,
              createdAt: Date.parse(at),
            },
            { sql: guard, bindings: [row.appeal_id, auditId] },
          ),
        ]),
    ...(await sponsorNotificationStatements(db, notifications, {
      emailClass: "moderation_notice",
      idempotencyKey: `ops7:moderation_notice:appeal:${row.appeal_id}:${state}`,
      causalEventId: auditId,
      sponsorId: row.sponsor_id,
      guard: "operator-audit",
      actionPath: "/console/appeals",
      summaryLabel: `Screening appeal ${state} (${row.appeal_id})`,
      // Sponsor lookup uses the case ID even after it leaves the most recent page.
      referenceId: row.case_id,
      occurredAt: at,
    })),
  ];
  logWrittenNotices(checkedD1Batch(await db.batch(appealStatements), appealStatements.length));
  const decided = await db
    .prepare(`SELECT * FROM ${appealTable} WHERE appeal_id = ?`)
    .bind(row.appeal_id)
    .first<AppealRow>();
  if (
    !decided ||
    decided.decision_digest !== digest ||
    decided.decided_by !== operatorId ||
    decided.decision_key_hash !== keyHash
  )
    throw new ScreeningAppealError("CONFLICT");
  if (decided.audit_event_id === auditId)
    logScreeningCaseOutcome(
      decided.case_id,
      row.coarse_category,
      row.original_operator_id,
      state,
      decided.appeal_id,
    );
  return appealReceipt(decided);
}
