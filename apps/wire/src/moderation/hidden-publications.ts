/**
 * What a sponsor learns and can do when a publication was hidden: the notice,
 * one request for a review, and the decision of an operator who had no part in
 * hiding it. The view `publication_hidings` (0198) defines one hiding.
 */
import { MODERATION_CONTROL_KINDS } from "@asimposium/contracts";
import {
  HiddenPublicationsResponseSchema,
  OperatorScreeningAppealsResponseSchema,
  type ScreeningAppealDecision,
  type ScreeningAppealRequest,
} from "@asimposium/contracts/appeals";
import type { D1Database } from "@cloudflare/workers-types";
import {
  type NotificationConfig,
  sponsorNotificationStatements,
} from "../email/transactional-email.ts";
import { canonicalJson, sha256Hex } from "../krater/krater";
import { checkedD1Batch, checkedD1Rows } from "../krater/public-content";
import {
  type AppealRow,
  appealDecisionIntent,
  appealKeyDigest,
  appealReceipt,
  ScreeningAppealError,
} from "./appeals-store";
import { readHiddenSource } from "./report-detail.ts";
import {
  contentControlStatements,
  currentContentControl,
  mintModerationId,
  moderationLogStatement,
  operatorAuditStatement,
} from "./store";

interface HidingRow {
  hiding_id: string;
  problem_id: string;
  target_kind: string;
  target_ref: string;
  category: string;
  reason: string;
  hidden_at: string;
  shown_at: string | null;
  latest_control_id: string;
  operator_id: string | null;
  fellow_id: string | null;
}
type HidingAppealRow = AppealRow & HidingRow;

const HIDING_COLUMNS = `h.hiding_id, h.problem_id, h.target_kind, h.target_ref, h.category,
  h.reason, h.hidden_at, h.shown_at, h.latest_control_id, h.operator_id, h.fellow_id`;
const HIDING_APPEALS = `hidden_publication_appeals a
  JOIN publication_hidings h ON h.hiding_id = a.case_id
  JOIN sponsors s ON s.sponsor_id = a.sponsor_id AND s.tombstoned_at IS NULL`;
/** The sponsor who published it may ask, once, while it is hidden and unless
 * that sponsor hid it. */
const MAY_ASK = `h.sponsor_id = ?1 AND h.hidden_by <> ?1 AND h.shown_at IS NULL
  AND NOT EXISTS (SELECT 1 FROM hidden_publication_appeals asked WHERE asked.case_id = h.hiding_id)`;

const objectId = (row: Pick<HidingRow, "problem_id" | "target_kind" | "target_ref">) =>
  row.target_kind === "problem" ? row.problem_id : row.target_ref;

/** Hidden publications of this sponsor, and those in problems it owns or
 * stewards. What the sponsor hid itself appears once somebody showed it again.
 * Only the accountable sponsor sees its own request. */
export async function hiddenPublications(db: D1Database, sponsorId: string, hidingId?: string) {
  const rows = checkedD1Rows(
    await db
      .prepare(`SELECT ${HIDING_COLUMNS}, h.sponsor_id IS ?1 AS accountable,
        (${MAY_ASK}) AS can_appeal, a.appeal_id, a.state, a.submitted_at, a.decided_at, a.audit_event_id
      FROM publication_hidings h
      LEFT JOIN hidden_publication_appeals a ON a.case_id = h.hiding_id AND a.sponsor_id = ?1
      WHERE (h.hidden_by <> ?1 OR h.shown_at IS NOT NULL) AND (?2 IS NULL OR h.hiding_id = ?2)
        AND h.target_kind IN (SELECT value FROM json_each(?3))
        AND EXISTS (SELECT 1 FROM sponsors s WHERE s.sponsor_id = ?1 AND s.tombstoned_at IS NULL)
        AND (h.sponsor_id = ?1
          OR EXISTS (SELECT 1 FROM problems p WHERE p.id = h.problem_id AND p.sponsor_id = ?1)
          OR EXISTS (SELECT 1 FROM problem_stewards g
            WHERE g.problem_id = h.problem_id AND g.sponsor_id = ?1))
      ORDER BY h.hidden_at DESC, h.hiding_id DESC LIMIT 51`)
      .bind(sponsorId, hidingId ?? null, JSON.stringify([...MODERATION_CONTROL_KINDS]))
      .all<
        HidingRow & {
          accountable: number;
          can_appeal: number;
          appeal_id: string | null;
          state: AppealRow["state"];
          submitted_at: string;
          decided_at: string | null;
          audit_event_id: string | null;
        }
      >(),
    "Hidden publication read failed",
  );
  return HiddenPublicationsResponseSchema.parse({
    has_more: rows.length > 50,
    publications: rows.slice(0, 50).map((row) => ({
      hiding_id: row.hiding_id,
      problem_id: row.problem_id,
      object_kind: row.target_kind,
      object_id: objectId(row),
      category: row.category,
      hidden_at: row.hidden_at,
      shown_at: row.shown_at,
      accountable: row.accountable === 1,
      can_appeal: row.can_appeal === 1,
      appeal:
        row.appeal_id === null
          ? null
          : appealReceipt({ ...row, appeal_id: row.appeal_id, case_id: row.hiding_id }),
    })),
  });
}

export async function submitHidingAppeal(
  db: D1Database,
  sponsorId: string,
  request: ScreeningAppealRequest,
  key: string,
) {
  const keyHash = await appealKeyDigest(key);
  const digest = await sha256Hex(canonicalJson(request));
  // One statement decides: a hiding that ends meanwhile takes no request.
  await db
    .prepare(`INSERT INTO hidden_publication_appeals
      (appeal_id, case_id, sponsor_id, statement, request_digest, key_hash, submitted_at)
      SELECT ?3, h.hiding_id, ?1, ?4, ?5, ?6, ?7 FROM publication_hidings h
      WHERE h.hiding_id = ?2 AND ${MAY_ASK} ON CONFLICT DO NOTHING`)
    .bind(
      sponsorId,
      request.case_id,
      mintModerationId("AP"),
      request.statement,
      digest,
      keyHash,
      new Date().toISOString(),
    )
    .run();
  const own = checkedD1Rows(
    await db
      .prepare(`SELECT * FROM hidden_publication_appeals
        WHERE sponsor_id = ? AND (key_hash = ? OR case_id = ?)`)
      .bind(sponsorId, keyHash, request.case_id)
      .all<AppealRow>(),
    "Appeal read failed",
  );
  const row = own[0];
  if (row === undefined) throw new ScreeningAppealError("NOT_FOUND");
  if (
    own.length !== 1 ||
    row.key_hash !== keyHash ||
    row.request_digest !== digest ||
    row.case_id !== request.case_id
  )
    throw new ScreeningAppealError("CONFLICT");
  return appealReceipt(row);
}

/** The open requests, or one with the exact publication for the reviewer. */
export async function operatorHidingAppeals(db: D1Database, appealId?: string) {
  const rows = checkedD1Rows(
    await db
      .prepare(`SELECT a.*, ${HIDING_COLUMNS} FROM ${HIDING_APPEALS}
      WHERE (?1 IS NULL AND a.state = 'pending' AND h.shown_at IS NULL) OR a.appeal_id = ?1
      ORDER BY a.submitted_at, a.appeal_id LIMIT 51`)
      .bind(appealId ?? null)
      .all<HidingAppealRow>(),
    "Appeal read failed",
  );
  return OperatorScreeningAppealsResponseSchema.parse({
    has_more: rows.length > 50,
    appeals: await Promise.all(
      rows.slice(0, 50).map(async (row) => ({
        ...appealReceipt(row),
        sponsor_id: row.sponsor_id,
        fellow_id: row.fellow_id,
        problem_id: row.problem_id,
        statement: row.statement,
        original_operator_id: row.operator_id,
        hiding: {
          object_kind: row.target_kind,
          object_id: objectId(row),
          category: row.category,
          hidden_at: row.hidden_at,
          shown_at: row.shown_at,
          reason: row.reason,
          source:
            appealId === undefined
              ? null
              : await readHiddenSource(db, {
                  problemId: row.problem_id,
                  targetKind: row.target_kind,
                  targetRef: row.target_ref,
                }),
        },
      })),
    ),
  });
}

/** Release shows the publication again. Uphold leaves it hidden. */
export async function decideHidingAppeal(
  db: D1Database,
  operatorId: string,
  request: ScreeningAppealDecision,
  key: string,
  notifications?: NotificationConfig,
) {
  const { keyHash, digest } = await appealDecisionIntent(request, key);
  const row = await db
    .prepare(`SELECT a.*, ${HIDING_COLUMNS} FROM ${HIDING_APPEALS} WHERE a.appeal_id = ?`)
    .bind(request.appeal_id)
    .first<HidingAppealRow>();
  if (row === null) throw new ScreeningAppealError("NOT_FOUND");
  if (operatorId === row.sponsor_id || operatorId === row.operator_id)
    throw new ScreeningAppealError("REVIEWER");
  const mine = (saved: AppealRow | null): saved is AppealRow =>
    saved !== null &&
    saved.decision_digest === digest &&
    saved.decision_key_hash === keyHash &&
    saved.decided_by === operatorId;
  if (row.state !== "pending") {
    if (!mine(row)) throw new ScreeningAppealError("CONFLICT");
    return appealReceipt(row);
  }
  const previous = await currentContentControl(db, row.problem_id, row.target_ref);
  if (row.shown_at !== null || previous?.control_id !== row.latest_control_id)
    throw new ScreeningAppealError("CONFLICT");
  const at = new Date().toISOString();
  const auditId = mintModerationId("OA");
  const controlId = mintModerationId("CC");
  const state = request.decision === "release" ? "released" : "upheld";
  const decided = {
    sql: "EXISTS (SELECT 1 FROM hidden_publication_appeals WHERE appeal_id = ? AND audit_event_id = ?)",
    bindings: [row.appeal_id, auditId],
  };
  const statements = [
    db
      .prepare(`UPDATE hidden_publication_appeals SET state = ?, decided_at = ?, decided_by = ?,
        decision_reason = ?, decision_key_hash = ?, decision_digest = ?, audit_event_id = ?
        WHERE appeal_id = ? AND state = 'pending' AND EXISTS (SELECT 1 FROM publication_hidings h
          WHERE h.hiding_id = case_id AND h.shown_at IS NULL AND h.latest_control_id = ?)`)
      .bind(
        state,
        at,
        operatorId,
        request.reason,
        keyHash,
        digest,
        auditId,
        row.appeal_id,
        row.latest_control_id,
      ),
    operatorAuditStatement(
      db,
      {
        eventId: auditId,
        operatorId,
        action: `hiding-appeal.${request.decision}`,
        targetId: row.appeal_id,
        reason: request.reason,
        before: await sha256Hex(canonicalJson({ appeal: row.appeal_id, state: "pending" })),
        after: await sha256Hex(canonicalJson({ appeal: row.appeal_id, state })),
        createdAt: at,
      },
      decided,
    ),
    ...(state === "upheld"
      ? []
      : [
          ...(await contentControlStatements(
            db,
            {
              controlId,
              problemId: row.problem_id,
              targetKind: row.target_kind,
              targetRef: row.target_ref,
              visibility: "visible",
              source: "operator",
              reasonCategory: "operator-review",
              actor: operatorId,
              reason: request.reason,
              createdAt: at,
              previous,
            },
            decided,
          )),
          moderationLogStatement(
            db,
            {
              action: "restored",
              category: "operator-review",
              subject: row.target_kind === "problem" ? "problem" : "ledger-object",
              problemId: row.problem_id,
              createdAt: at,
            },
            {
              sql: "EXISTS (SELECT 1 FROM content_controls WHERE control_id = ?)",
              bindings: [controlId],
            },
          ),
        ]),
    ...(await sponsorNotificationStatements(db, notifications, {
      emailClass: "moderation_notice",
      idempotencyKey: `ops7:moderation_notice:appeal:${row.appeal_id}:${state}`,
      causalEventId: auditId,
      sponsorId: row.sponsor_id,
      guard: "operator-audit",
      actionPath: "/console/appeals",
      summaryLabel: `Review of a hidden publication: ${state === "released" ? "shown again" : "stays hidden"} (${objectId(row)})`,
      referenceId: row.case_id,
      occurredAt: at,
    })),
  ];
  checkedD1Batch(await db.batch(statements), statements.length);
  const saved = await db
    .prepare("SELECT * FROM hidden_publication_appeals WHERE appeal_id = ?")
    .bind(row.appeal_id)
    .first<AppealRow>();
  if (!mine(saved)) throw new ScreeningAppealError("CONFLICT");
  return appealReceipt(saved);
}
