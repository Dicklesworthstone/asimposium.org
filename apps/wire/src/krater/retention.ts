/**
 * W2.8 Retention enforcement, deletion journaling, and deletion-safe restore (Fable §10.2).
 *
 * Requirements:
 * - Retention jobs that hard-delete never-published private drafts on an authenticated request.
 * - Minimize or expire raw IP and security records on schedule without changing public ledger history.
 * - Deletion journal outside the point-in-time dump tracking signed retention-control records.
 * - Restore-to-scratch tooling that counts rows, verifies event-chain and artifact digests,
 *   and refuses any non-scratch target or tampered deletion journal.
 * - Deletion-safe restore: replays deletion controls newer than snapshot to ensure deleted
 *   private drafts or revoked credentials are never reactivated.
 */

import type { D1Database, D1PreparedStatement, R2Bucket } from "@cloudflare/workers-types";
import {
  type CheckpointSigningKey,
  type CheckpointVerifyKey,
  checkpointSigningKey,
} from "./checkpoint-signing.ts";
import {
  assertContentControlReplayable,
  CONTENT_CONTROL_COLUMNS,
  type ContentControlSnapshot,
  ContentControlSnapshotSchema,
  contentControlJournalCoverageSql,
  contentControlRecoverySnapshot,
  contentControlResurrections,
  prepareContentControlReplay,
} from "./content-control-retention.ts";
import {
  contentRemovalResurrected,
  contentRemovalSnapshot,
  replayContentRemoval,
} from "./content-removal-retention.ts";
import { parseProblemExport } from "./export.ts";
import { canonicalJson, sha256Hex } from "./krater.ts";
import { checkedD1Batch, checkedD1Rows } from "./public-content.ts";
import {
  ALLOWED_SCRATCH_PATTERNS,
  FORBIDDEN_RESTORE_TARGET_PATTERNS,
  KraterRestoreRefusedError,
  type RestoreResult,
  rebuildRestoredProjections,
  restoreProblemExport,
  validateScratchTarget,
} from "./restore.ts";
import {
  sponsorReinstatementInsert,
  sponsorReinstatementSnapshot,
  sponsorReinstatementStored,
} from "./sponsor-standing-retention.ts";

export { ALLOWED_SCRATCH_PATTERNS, FORBIDDEN_RESTORE_TARGET_PATTERNS, validateScratchTarget };

export class RetentionError extends Error {
  readonly code: string;

  constructor(code: string, message: string) {
    super(`${code}: ${message}`);
    this.name = "RetentionError";
    this.code = code;
  }
}

export type RetentionControlAction =
  | "content-control"
  | "suspend-sponsor"
  | "reinstate-sponsor"
  | "delete-private-draft"
  | "revoke-credential"
  | "cancel-enrollment"
  | "cancel-transfer"
  | "delete-account-private-data"
  | "unbind-private-cas"
  | "remove-content";

export type RetentionTargetType =
  | "content_control"
  | "sponsor"
  | "problem"
  | "credential"
  | "enrollment"
  | "transfer"
  | "user_private_data"
  | "cas_artifact"
  | "content_removal";

export interface RetentionControlRecord {
  readonly controlId: string;
  readonly action: RetentionControlAction;
  readonly targetId: string;
  readonly targetType: RetentionTargetType;
  readonly issuedAt: string;
  readonly payload: Record<string, unknown>;
  readonly controlDigest: string;
}

export const DELETION_JOURNAL_FORMAT = "asimposium.deletion-journal.v1";
export const DELETION_JOURNAL_HEADER_CONTROL = "deletion_journal_header";
export const DELETION_JOURNAL_TRAILER_CONTROL = "deletion_journal_end";

/** The head of the append-only retention journal, acquired independently of
 * the point-in-time snapshot and candidate journal. The digest commits to the
 * complete ordered control sequence; a signature alone does not prove recency. */
export interface DeletionJournalHead {
  readonly recordCount: number;
  readonly finalDigest: string;
}

/** Re-read the current private journal store at both recovery boundaries.
 * A newly published control withholds success: keep the scratch target
 * quarantined and retry. This does not authorize service cutover or certify
 * controls that have not yet been published. */
export type ReadCurrentDeletionJournal = () => Promise<DeletionJournalHead | null>;

export interface DeletionReceipt {
  readonly receiptId: string;
  readonly targetId: string;
  readonly targetType: RetentionTargetType;
  readonly deletedAt: string;
  readonly backupRetentionWindowDays: null;
  readonly legalHoldException: false;
  readonly sharedPublicHashConsequence: "artifact-bytes-follow-retention-policy-shared-public-hashes-retained";
  readonly privateDraftContent: "erased-with-audit-and-quota-evidence-retained";
  readonly expectedPhysicalErasureDeadline: null;
}

export interface HardDeleteDraftResult {
  readonly ok: true;
  readonly problemId: string;
  readonly receipt: DeletionReceipt;
  readonly controlRecord: RetentionControlRecord;
  readonly rowsDeleted: {
    readonly problem: number;
    readonly statementVersions: number;
    readonly memberships: number;
    readonly stewards: number;
    readonly workshopObjects: number;
    readonly workshopRevisions: number;
    readonly sessions: number;
    readonly claims: number;
  };
}

export interface ExpireSecurityRecordsResult {
  readonly expiredNonces: number;
  readonly expiredLookupAttempts: number;
  readonly expiredDeviceCodes: number;
  readonly expiredSponsorBriefReceipts: number;
  readonly expiredProblemProposalReceipts: number;
  readonly expiredDeviceStartAttempts: number;
  readonly expiredDeliveredEmails: number;
  readonly expiredFellowClaimAttempts: number;
  readonly expiredSessionWriteReplays: number;
  readonly expiredUndeliveredEmailTexts: number;
  readonly expiredWaitingEmails: number;
}

/**
 * The device-start rate-limit window (enrollment/service.ts
 * DEVICE_START_RATE_LIMIT_WINDOW_MS; a unit test pins the two equal). Rows
 * older than it can no longer affect a rate-limit decision, and they hold a
 * keyed hash of the requester's address, so the sweep removes them even when
 * no new device start arrives to trigger the inline prune.
 */
export const DEVICE_START_SWEEP_WINDOW_MS = 15 * 60 * 1_000;

/**
 * The fellow-claim pairing-completion rate-limit window (enrollment/service.ts
 * FELLOW_CLAIM_RATE_LIMIT_WINDOW_MS; a unit test pins the two equal). Rows
 * strictly older than 1 hour can no longer affect a rate-limit decision and
 * hold a keyed hash of the requester's address, so the scheduled sweep purges
 * them even when no new claim arrives (`asimposiumorg-irg` / Fable §14.2).
 */
export const FELLOW_CLAIM_SWEEP_WINDOW_MS = 60 * 60 * 1_000;

/** The most email rows of each kind (delivered, not delivered, waiting) that one run of the sweep takes. */
export const EMAIL_SWEEP_LIMIT = 1_000;

/**
 * How long `transactional_email_outbox` keeps the text of a message after its end: delivered,
 * failed for good, or cancelled (email/transactional-email.ts `EMAIL_TEXT_RETENTION_MS`; a unit
 * test pins the two equal). The text stays only for bounded operational audit. The scheduled
 * security sweep removes it even if outbound email delivery is later disabled
 * (`asimposiumorg-ohui`, `asimposiumorg-rc1222-epic-ejsx.102`).
 */
export const EMAIL_TEXT_SWEEP_WINDOW_MS = 30 * 24 * 60 * 60 * 1_000;

/** What stands in an undelivered message in place of its text and links after that time. The
 * partial index of migration 0195 names the same words. */
export const EXPIRED_EMAIL_TEXT = "[removed after 30 days]";

/** Binds: the cutoff, the limit. A delivered message goes whole, the oldest first. */
export const DELIVERED_EMAIL_SWEEP_SQL = `DELETE FROM transactional_email_outbox WHERE rowid IN (
  SELECT rowid FROM transactional_email_outbox
   WHERE state = 'delivered'
     AND delivered_at IS NOT NULL
     AND delivered_at < ?
   ORDER BY delivered_at LIMIT ?)`;

/** Binds: the cutoff, the limit. An undelivered message keeps its state, times and reason: they
 * explain why nobody received it, and its key keeps the same notice from being queued again. */
export const UNDELIVERED_EMAIL_TEXT_SWEEP_SQL = `UPDATE transactional_email_outbox
  SET subject = '${EXPIRED_EMAIL_TEXT}', text_body = '${EXPIRED_EMAIL_TEXT}',
      html_body = '${EXPIRED_EMAIL_TEXT}', action_url = '${EXPIRED_EMAIL_TEXT}',
      list_unsubscribe_url = NULL
  WHERE rowid IN (
    SELECT rowid FROM transactional_email_outbox
     WHERE state IN ('dead_letter', 'suppressed_unsubscribed')
       AND subject <> '${EXPIRED_EMAIL_TEXT}'
       AND updated_at < ?
     ORDER BY updated_at LIMIT ?)`;

/** The reason of a message that was due for the whole time and that nobody sent. */
export const EMAIL_NOT_SENT_IN_TIME = "NOT_SENT_IN_TIME";

/** Binds: now, the cutoff, the limit. Mail waits without an end while sending is switched off or
 * the monthly limit is used up. After the same time it ends here and loses its text at once, so
 * it is not sent long after it meant something. `next_retry_at` is the time of writing until
 * somebody tries to send the message; afterwards it is the time of the next try. */
export const WAITING_EMAIL_END_SQL = `UPDATE transactional_email_outbox
  SET state = 'dead_letter', last_error_code = '${EMAIL_NOT_SENT_IN_TIME}',
      dead_lettered_at = ?1, updated_at = ?1,
      subject = '${EXPIRED_EMAIL_TEXT}', text_body = '${EXPIRED_EMAIL_TEXT}',
      html_body = '${EXPIRED_EMAIL_TEXT}', action_url = '${EXPIRED_EMAIL_TEXT}',
      list_unsubscribe_url = NULL
  WHERE rowid IN (
    SELECT rowid FROM transactional_email_outbox
     WHERE state IN ('pending', 'deferred_spend_cap')
       AND next_retry_at < ?2
     ORDER BY next_retry_at LIMIT ?3)`;

/**
 * Computes the canonical SHA-256 digest of a retention-control record.
 */
export async function computeRetentionControlDigest(
  record: Omit<RetentionControlRecord, "controlDigest">,
): Promise<string> {
  const canonical = canonicalJson({
    action: record.action,
    control_id: record.controlId,
    issued_at: record.issuedAt,
    payload: record.payload,
    target_id: record.targetId,
    target_type: record.targetType,
  });
  return sha256Hex(canonical);
}

/**
 * Creates a signed/hashed retention control record.
 */
export async function createRetentionControlRecord(input: {
  readonly action: RetentionControlAction;
  readonly targetId: string;
  readonly targetType: RetentionTargetType;
  readonly payload?: Record<string, unknown>;
  readonly issuedAt?: string;
}): Promise<RetentionControlRecord> {
  const controlId = `RC-${crypto.randomUUID().replace(/-/g, "").slice(0, 24).toUpperCase()}`;
  const issuedAt = input.issuedAt ?? new Date().toISOString();
  const payload = input.payload ?? {};

  const digest = await computeRetentionControlDigest({
    controlId,
    action: input.action,
    targetId: input.targetId,
    targetType: input.targetType,
    issuedAt,
    payload,
  });

  return {
    controlId,
    action: input.action,
    targetId: input.targetId,
    targetType: input.targetType,
    issuedAt,
    payload,
    controlDigest: digest,
  };
}

/**
 * Verifies a retention control record's fields and cryptographic digest.
 */
export async function verifyRetentionControlRecord(
  record: unknown,
): Promise<{ valid: true; record: RetentionControlRecord } | { valid: false; reason: string }> {
  if (typeof record !== "object" || record === null) {
    return { valid: false, reason: "retention control record must be an object" };
  }
  const r = record as Record<string, unknown>;
  if (typeof r.controlId !== "string" || !r.controlId.startsWith("RC-")) {
    return { valid: false, reason: "invalid controlId" };
  }
  if (
    typeof r.action !== "string" ||
    ![
      "content-control",
      "suspend-sponsor",
      "reinstate-sponsor",
      "delete-private-draft",
      "revoke-credential",
      "cancel-enrollment",
      "cancel-transfer",
      "delete-account-private-data",
      "unbind-private-cas",
      "remove-content",
    ].includes(r.action)
  ) {
    return { valid: false, reason: "invalid action" };
  }
  if (typeof r.targetId !== "string" || r.targetId.trim().length === 0) {
    return { valid: false, reason: "invalid targetId" };
  }
  if (
    typeof r.targetType !== "string" ||
    ![
      "content_control",
      "sponsor",
      "problem",
      "credential",
      "enrollment",
      "transfer",
      "user_private_data",
      "cas_artifact",
      "content_removal",
    ].includes(r.targetType)
  ) {
    return { valid: false, reason: "invalid targetType" };
  }
  if (typeof r.issuedAt !== "string" || Number.isNaN(Date.parse(r.issuedAt))) {
    return { valid: false, reason: "invalid issuedAt timestamp" };
  }
  if (typeof r.payload !== "object" || r.payload === null) {
    return { valid: false, reason: "invalid payload" };
  }
  if (typeof r.controlDigest !== "string" || !/^[a-f0-9]{64}$/.test(r.controlDigest)) {
    return { valid: false, reason: "invalid controlDigest hex" };
  }

  const typedRecord: RetentionControlRecord = {
    controlId: r.controlId,
    action: r.action as RetentionControlAction,
    targetId: r.targetId,
    targetType: r.targetType as RetentionTargetType,
    issuedAt: r.issuedAt,
    payload: r.payload as Record<string, unknown>,
    controlDigest: r.controlDigest,
  };
  if (typedRecord.action === "content-control") {
    try {
      contentControlRecoverySnapshot(typedRecord);
    } catch {
      return { valid: false, reason: "invalid content-control recovery identity or payload" };
    }
  }

  const recomputedDigest = await computeRetentionControlDigest(typedRecord);
  if (recomputedDigest !== typedRecord.controlDigest) {
    return { valid: false, reason: "controlDigest mismatch — record is tampered" };
  }

  return { valid: true, record: typedRecord };
}

/** The exact bytes an Ed25519 journal signature covers. */
export function deletionJournalSignatureMessage(
  recordCount: number,
  finalDigest: string,
  generatedAt: string,
): string {
  return [DELETION_JOURNAL_FORMAT, String(recordCount), finalDigest, generatedAt].join("\n");
}

const hexToBytes = (hex: string): Uint8Array<ArrayBuffer> => {
  const out = new Uint8Array(hex.length >> 1);
  for (let i = 0; i < out.length; i++) out[i] = Number.parseInt(hex.slice(2 * i, 2 * i + 2), 16);
  return out;
};
const bytesToHex = (bytes: Uint8Array): string =>
  Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/**
 * Serializes retention control records to NDJSON with header and trailer
 * control records. With a signing key the trailer carries an Ed25519
 * signature over the record count, final chain digest and generation time;
 * only a signed journal verifies.
 */
export async function serializeDeletionJournal(
  records: readonly RetentionControlRecord[],
  generatedAt?: string,
  signingKey?: CheckpointSigningKey,
): Promise<string> {
  const ts = generatedAt ?? new Date().toISOString();
  let chainDigest = await sha256Hex("genesis-deletion-journal");
  const lines: string[] = [];

  const header = {
    control: DELETION_JOURNAL_HEADER_CONTROL,
    format: DELETION_JOURNAL_FORMAT,
    generated_at: ts,
    record_count: records.length,
  };
  lines.push(JSON.stringify(header));

  for (const record of records) {
    lines.push(JSON.stringify(record));
    chainDigest = await sha256Hex(`${chainDigest}:${record.controlDigest}`);
  }

  const trailer: Record<string, unknown> = {
    control: DELETION_JOURNAL_TRAILER_CONTROL,
    record_count: records.length,
    final_digest: chainDigest,
  };
  if (signingKey !== undefined) {
    const signature = await crypto.subtle.sign(
      { name: "Ed25519" },
      signingKey.privateKey,
      new TextEncoder().encode(deletionJournalSignatureMessage(records.length, chainDigest, ts)),
    );
    trailer.key_id = signingKey.kid;
    trailer.signature = bytesToHex(new Uint8Array(signature));
  }
  lines.push(JSON.stringify(trailer));

  return `${lines.join("\n")}\n`;
}

/**
 * Parses and strictly verifies a deletion journal NDJSON stream. Fails closed
 * on any error, including a missing or invalid signature: the chain alone is
 * unkeyed and anyone could recompute it over a shortened journal.
 */
export async function parseAndVerifyDeletionJournal(
  ndjson: string,
  verifyKeys: readonly CheckpointVerifyKey[],
): Promise<
  | {
      valid: true;
      records: RetentionControlRecord[];
      generatedAt: string;
      keyId: string;
      head: DeletionJournalHead;
    }
  | { valid: false; reason: string }
> {
  if (ndjson.length === 0) return { valid: false, reason: "empty deletion journal" };
  if (ndjson.includes("\r")) return { valid: false, reason: "journal must use LF line endings" };
  if (!ndjson.endsWith("\n")) return { valid: false, reason: "journal must end with one LF" };

  const rawLines = ndjson.slice(0, -1).split("\n");
  if (rawLines.length < 2) {
    return { valid: false, reason: "journal missing header or trailer" };
  }

  let headerObj: Record<string, unknown>;
  let trailerObj: Record<string, unknown>;
  try {
    headerObj = JSON.parse(rawLines[0] ?? "");
    trailerObj = JSON.parse(rawLines[rawLines.length - 1] ?? "");
  } catch {
    return { valid: false, reason: "journal header or trailer is not valid JSON" };
  }

  if (
    headerObj.control !== DELETION_JOURNAL_HEADER_CONTROL ||
    headerObj.format !== DELETION_JOURNAL_FORMAT ||
    typeof headerObj.generated_at !== "string"
  ) {
    return { valid: false, reason: "invalid deletion journal header" };
  }
  if (trailerObj.control !== DELETION_JOURNAL_TRAILER_CONTROL) {
    return { valid: false, reason: "invalid deletion journal trailer" };
  }

  const recordLines = rawLines.slice(1, -1);
  if (
    trailerObj.record_count !== recordLines.length ||
    headerObj.record_count !== recordLines.length
  ) {
    return {
      valid: false,
      reason: `header/trailer record count disagrees with line count (${recordLines.length})`,
    };
  }

  let chainDigest = await sha256Hex("genesis-deletion-journal");
  const records: RetentionControlRecord[] = [];

  for (let i = 0; i < recordLines.length; i++) {
    const line = recordLines[i] ?? "";
    if (line.trim().length === 0) {
      return { valid: false, reason: `journal line ${i + 2} is blank` };
    }
    let parsedLine: unknown;
    try {
      parsedLine = JSON.parse(line);
    } catch {
      return { valid: false, reason: `journal line ${i + 2} is not valid JSON` };
    }
    const verified = await verifyRetentionControlRecord(parsedLine);
    if (!verified.valid) {
      return { valid: false, reason: `journal record ${i + 1} invalid: ${verified.reason}` };
    }
    records.push(verified.record);
    chainDigest = await sha256Hex(`${chainDigest}:${verified.record.controlDigest}`);
  }

  if (trailerObj.final_digest !== chainDigest) {
    return { valid: false, reason: "journal trailer final_digest chain mismatch" };
  }

  const keyId = trailerObj.key_id;
  const signature = trailerObj.signature;
  if (typeof keyId !== "string" || typeof signature !== "string") {
    return { valid: false, reason: "journal is unsigned" };
  }
  if (!/^[0-9a-f]{128}$/.test(signature)) {
    return { valid: false, reason: "journal signature is malformed" };
  }
  const verifyKey = verifyKeys.find((candidate) => candidate.kid === keyId);
  if (verifyKey === undefined) {
    return { valid: false, reason: `journal key '${keyId}' is not a configured verify key` };
  }
  let signatureValid = false;
  try {
    const publicKey = await crypto.subtle.importKey(
      "raw",
      hexToBytes(verifyKey.publicKeyHex),
      { name: "Ed25519" },
      false,
      ["verify"],
    );
    signatureValid = await crypto.subtle.verify(
      { name: "Ed25519" },
      publicKey,
      hexToBytes(signature),
      new TextEncoder().encode(
        deletionJournalSignatureMessage(recordLines.length, chainDigest, headerObj.generated_at),
      ),
    );
  } catch {
    signatureValid = false;
  }
  if (!signatureValid) {
    return { valid: false, reason: "journal signature does not verify" };
  }

  return {
    valid: true,
    records,
    generatedAt: headerObj.generated_at,
    keyId,
    head: { recordCount: records.length, finalDigest: chainDigest },
  };
}

/** One append to the persisted deletion journal (migration 0080). Callers put
 * it in the same D1 batch as the deletion it records. */
export function deletionJournalStatement(
  db: D1Database,
  record: RetentionControlRecord,
  /** Journal only when this SQL predicate holds at commit (e.g. the guarded
   * resolution in the same batch really changed state). */
  when?: { readonly sql: string; readonly bindings: readonly unknown[] },
): D1PreparedStatement {
  return db
    .prepare(
      `INSERT INTO deletion_journal
         (control_id, action, target_type, target_id, control_digest, record_json, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE ${when?.sql ?? "1"}`,
    )
    .bind(
      record.controlId,
      record.action,
      record.targetType,
      record.targetId,
      record.controlDigest,
      JSON.stringify(record),
      record.issuedAt,
      ...(when?.bindings ?? []),
    );
}

/** The exact visibility decision commits with its private recovery authority.
 * A mismatched inserted row aborts the batch, never silently omits its journal.
 * Stable identities let publication backfill preexisting immutable decisions. */
export async function contentControlJournalStatements(
  db: D1Database,
  input: ContentControlSnapshot,
  onlyIfMissing = false,
): Promise<D1PreparedStatement[]> {
  const snapshot = ContentControlSnapshotSchema.parse(input);
  const unsigned: Omit<RetentionControlRecord, "controlDigest"> = {
    controlId: `RC-${snapshot.control_id}`,
    action: "content-control",
    targetId: snapshot.control_id,
    targetType: "content_control",
    issuedAt: snapshot.created_at,
    payload: snapshot,
  };
  const record = { ...unsigned, controlDigest: await computeRetentionControlDigest(unsigned) };
  const exact = CONTENT_CONTROL_COLUMNS.map((column) => `${column} IS ?`).join(" AND ");
  return [
    db
      .prepare(`SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM content_controls WHERE control_id = ?)
        OR EXISTS (SELECT 1 FROM content_controls WHERE ${exact})
        THEN 1 ELSE abs(-9223372036854775808) END AS journal_control_matches`)
      .bind(snapshot.control_id, ...CONTENT_CONTROL_COLUMNS.map((column) => snapshot[column])),
    deletionJournalStatement(db, record, {
      sql: `EXISTS (SELECT 1 FROM content_controls WHERE control_id = ?)${
        onlyIfMissing ? " AND NOT EXISTS (SELECT 1 FROM deletion_journal WHERE control_id = ?)" : ""
      }`,
      bindings: [snapshot.control_id, ...(onlyIfMissing ? [record.controlId] : [])],
    }),
  ];
}

const CONTENT_CONTROL_BACKFILL_LIMIT = 100;

/** Bound each publication attempt's upgrade work. No partially covered head
 * is published: a later tick continues from the remaining immutable rows. */
async function backfillContentControlJournal(db: D1Database): Promise<void> {
  const missing = await db
    .prepare(`SELECT ${CONTENT_CONTROL_COLUMNS.map((column) => `c.${column}`).join(", ")}
      FROM content_controls c WHERE NOT EXISTS (
        SELECT 1 FROM deletion_journal j WHERE j.control_id = 'RC-' || c.control_id)
      ORDER BY c.problem_id, c.target_ref, c.version LIMIT ?`)
    .bind(CONTENT_CONTROL_BACKFILL_LIMIT + 1)
    .all<ContentControlSnapshot>();
  if (!missing.success) throw new Error("CONTENT_CONTROL_JOURNAL_UNAVAILABLE");
  const statements = (
    await Promise.all(
      missing.results
        .slice(0, CONTENT_CONTROL_BACKFILL_LIMIT)
        .map((row) => contentControlJournalStatements(db, row, true)),
    )
  ).flat();
  if (statements.length > 0) checkedD1Batch(await db.batch(statements), statements.length);
  if (missing.results.length > CONTENT_CONTROL_BACKFILL_LIMIT)
    throw new Error("CONTENT_CONTROL_JOURNAL_BACKFILL_PENDING");
  const uncovered = await db
    .prepare(`SELECT 1 AS uncovered FROM content_controls c WHERE NOT EXISTS (
      SELECT 1 FROM deletion_journal j WHERE ${contentControlJournalCoverageSql("c", "j")}) LIMIT 1`)
    .first();
  if (uncovered !== null) throw new Error("CONTENT_CONTROL_JOURNAL_CONFLICT");
}

/** Persist the exact journal authority before the atomic content erasure.
 * Migration 0112 preserves only the identity needed by immutable audit/quota
 * records; all other draft rows are removed. Restore uses this same path. */
export function privateDraftDeletionStatements(
  db: D1Database,
  record: RetentionControlRecord,
): D1PreparedStatement[] {
  if (record.action !== "delete-private-draft" || record.targetType !== "problem") {
    throw new Error("Private draft erasure requires its exact deletion control");
  }
  return [
    // An already restored identical journal record is safe. A colliding ID
    // with different bytes still attempts INSERT and fails its unique key.
    deletionJournalStatement(db, record, {
      sql: "NOT EXISTS (SELECT 1 FROM deletion_journal WHERE control_id = ? AND control_digest = ? AND record_json = ?)",
      bindings: [record.controlId, record.controlDigest, JSON.stringify(record)],
    }),
    db
      .prepare(`INSERT INTO private_draft_erasures (problem_id, control_id, erased_at)
        SELECT ?, ?, ? WHERE NOT EXISTS (
          SELECT 1 FROM private_draft_erasures WHERE problem_id = ?
        )`)
      .bind(record.targetId, record.controlId, record.issuedAt, record.targetId),
  ];
}

function privateDraftRowCounts(db: D1Database, problemId: string): D1PreparedStatement {
  return db
    .prepare(`SELECT
      (SELECT COUNT(*) FROM workshop_objects WHERE problem_id = ?1) AS workshopObjects,
      (SELECT COUNT(*) FROM workshop_revisions WHERE problem_id = ?1) AS workshopRevisions,
      (SELECT COUNT(*) FROM sessions WHERE problem_id = ?1) AS sessions,
      (SELECT COUNT(*) FROM problem_statement_versions WHERE problem_id = ?1) AS statementVersions,
      (SELECT COUNT(*) FROM problem_memberships WHERE problem_id = ?1) AS memberships,
      (SELECT COUNT(*) FROM problem_stewards WHERE problem_id = ?1) AS stewards,
      (SELECT COUNT(*) FROM claims WHERE problem_id = ?1) AS claims,
      (SELECT COUNT(*) FROM problems WHERE id = ?1) AS problem`)
    .bind(problemId);
}

/** Account-deletion authority changes, first statement = the sponsor
 * tombstone. Idempotent: replay against a restored database re-revokes. */
export function sponsorAccountDeletionStatements(
  db: D1Database,
  sponsorId: string,
  nowMs: number,
): D1PreparedStatement[] {
  return [
    db
      .prepare(
        "UPDATE sponsors SET tombstoned_at = ? WHERE sponsor_id = ? AND tombstoned_at IS NULL",
      )
      .bind(nowMs, sponsorId),
    db
      .prepare(
        `UPDATE enrollment_proposals SET status = 'denied'
          WHERE status = 'pending'
            AND enrollment_id IN (SELECT enrollment_id FROM enrollment_records WHERE sponsor_id = ?)`,
      )
      .bind(sponsorId),
    db
      .prepare(
        `UPDATE sponsor_fellow_transfers SET status = 'cancelled', resolved_at = ?
          WHERE (source_sponsor_id = ? OR target_sponsor_id = ?) AND status = 'pending'`,
      )
      .bind(nowMs, sponsorId, sponsorId),
    db
      .prepare(
        `UPDATE enrollment_fellows SET status = 'revoked', status_changed_at = ?
          WHERE sponsor_id = ? AND status != 'revoked'`,
      )
      .bind(nowMs, sponsorId),
    db
      .prepare(
        "UPDATE fellow_tokens SET revoked_at = ? WHERE sponsor_id = ? AND revoked_at IS NULL",
      )
      .bind(nowMs, sponsorId),
    db
      .prepare(`UPDATE enrollment_records SET invalidated = 1
      WHERE sponsor_id = ? AND invalidated = 0`)
      .bind(sponsorId),
    db
      .prepare(`UPDATE fellow_rebinds SET status = 'superseded'
      WHERE sponsor_id = ? AND status IN ('awaiting-claim', 'awaiting-approval', 'approved')`)
      .bind(sponsorId),
    // Replay receipts are private account metadata, not permanent audit. This
    // also runs when journal replay finds an already-tombstoned sponsor.
    db.prepare("DELETE FROM sponsor_brief_command_receipts WHERE sponsor_id = ?").bind(sponsorId),
    db
      .prepare("DELETE FROM problem_proposal_command_receipts WHERE sponsor_id = ?")
      .bind(sponsorId),
    db.prepare("DELETE FROM problem_statement_proposals WHERE sponsor_id = ?").bind(sponsorId),
    db
      .prepare("DELETE FROM problem_statement_proposal_receipts WHERE sponsor_id = ?")
      .bind(sponsorId),
    db
      .prepare("DELETE FROM private_statement_acceptance_receipts WHERE sponsor_id = ?")
      .bind(sponsorId),
    // OPS.7 transactional email preferences & outbox rows are private account
    // state and are purged on sponsor account deletion and restore replay.
    db.prepare("DELETE FROM email_preferences WHERE sponsor_id = ?").bind(sponsorId),
    db.prepare("DELETE FROM transactional_email_outbox WHERE sponsor_id = ?").bind(sponsorId),
  ];
}

/** Every journal record, oldest first, each re-verified against its digest. */
export async function readDeletionJournalRecords(
  db: D1Database,
): Promise<RetentionControlRecord[]> {
  const rows = await db
    .prepare("SELECT seq, record_json, control_digest FROM deletion_journal ORDER BY seq")
    .all<{ seq: number; record_json: string; control_digest: string }>();
  const records: RetentionControlRecord[] = [];
  for (const row of checkedD1Rows(rows, "DELETION_JOURNAL_UNAVAILABLE")) {
    const verified = await verifyRetentionControlRecord(JSON.parse(row.record_json));
    if (!verified.valid || verified.record.controlDigest !== row.control_digest) {
      throw new RetentionError(
        "DELETION_JOURNAL_CORRUPT",
        `deletion journal row ${row.seq} does not verify`,
      );
    }
    records.push(verified.record);
  }
  return records;
}

export const DELETION_JOURNAL_R2_PREFIX = "journal/deletion/v1/";

export function deletionJournalObjectKey(recordCount: number): string {
  if (!Number.isSafeInteger(recordCount) || recordCount < 0 || recordCount > 9_999_999_999)
    throw new RetentionError("DELETION_JOURNAL_KEY_INVALID", "invalid journal record count");
  return `${DELETION_JOURNAL_R2_PREFIX}${String(recordCount).padStart(10, "0")}.ndjson`;
}

export interface DeletionJournalPublication {
  readonly enabled: boolean;
  readonly recordCount: number;
  readonly published: boolean;
}

/**
 * Cron step: publish the whole journal, signed, to the private bucket under a
 * write-once key per record count. A point-in-time D1 restore rolls the
 * deletion_journal table back; this copy does not. A missing signing key
 * disables publication rather than writing an unsigned journal.
 */
export async function publishDeletionJournal(
  db: D1Database,
  bucket: R2Bucket,
  rawSigningKey: string | undefined,
  now: () => string = () => new Date().toISOString(),
): Promise<DeletionJournalPublication> {
  const key = await checkpointSigningKey(rawSigningKey);
  if (key === null) return { enabled: false, recordCount: 0, published: false };
  await backfillContentControlJournal(db);
  const records = await readDeletionJournalRecords(db);
  // A signed empty head is necessary too: absence of a journal cannot
  // establish that the source has never committed a retention control.
  const objectKey = deletionJournalObjectKey(records.length);
  if ((await bucket.head(objectKey)) !== null) {
    return { enabled: true, recordCount: records.length, published: false };
  }
  const ndjson = await serializeDeletionJournal(records, now(), key);
  const written = await bucket.put(objectKey, ndjson, {
    onlyIf: { etagDoesNotMatch: "*" },
    httpMetadata: { contentType: "application/x-ndjson" },
  });
  return { enabled: true, recordCount: records.length, published: written !== null };
}

async function latestDeletionJournalKey(bucket: R2Bucket): Promise<string | null> {
  let newest: string | undefined;
  let cursor: string | undefined;
  const seenCursors = new Set<string>();
  do {
    const page = await bucket.list({ prefix: DELETION_JOURNAL_R2_PREFIX, cursor });
    for (const object of page.objects) {
      if (!/^journal\/deletion\/v1\/\d{10}\.ndjson$/.test(object.key))
        throw new KraterRestoreRefusedError(
          "DELETION_JOURNAL_KEY_INVALID: the current journal store contains a noncanonical key",
        );
      if (newest === undefined || object.key > newest) newest = object.key;
    }
    const next = page.truncated ? page.cursor : undefined;
    if (page.truncated) {
      if (typeof next !== "string" || next.length === 0 || seenCursors.has(next))
        throw new KraterRestoreRefusedError(
          "DELETION_JOURNAL_LIST_INCOMPLETE: cannot establish the newest published journal",
        );
      seenCursors.add(next);
    }
    cursor = next;
  } while (cursor !== undefined);
  return newest ?? null;
}

/** Fetch and authenticate the newest independently stored journal. Bind its
 * signed count to the canonical storage key; a historical signed journal under
 * a newer key cannot establish current authority. Refuse concurrent publication
 * during acquisition rather than return a pin already known to be stale.
 *
 * This establishes the newest PUBLISHED controls only. Periodic publication
 * cannot prove that no later D1 controls exist; the operator must keep a restore
 * quarantined until its separate publication/cutover boundary is satisfied. */
export async function fetchLatestDeletionJournal(
  bucket: R2Bucket,
  verifyKeys: readonly CheckpointVerifyKey[],
): Promise<{ readonly ndjson: string; readonly head: DeletionJournalHead } | null> {
  const newest = await latestDeletionJournalKey(bucket);
  if (newest === null) return null;
  const object = await bucket.get(newest);
  if (object === null)
    throw new KraterRestoreRefusedError(
      "DELETION_JOURNAL_OBJECT_MISSING: the newest published journal is unavailable",
    );
  const ndjson = await object.text();
  const verified = await parseAndVerifyDeletionJournal(ndjson, verifyKeys);
  if (!verified.valid)
    throw new KraterRestoreRefusedError(`DELETION_JOURNAL_VERIFICATION_FAILED: ${verified.reason}`);
  if (deletionJournalObjectKey(verified.head.recordCount) !== newest)
    throw new KraterRestoreRefusedError(
      "DELETION_JOURNAL_HEAD_MISMATCH: the signed journal does not match its published key",
    );
  if ((await latestDeletionJournalKey(bucket)) !== newest)
    throw new KraterRestoreRefusedError(
      "DELETION_JOURNAL_CHANGED: a newer journal was published during acquisition; retry",
    );
  return { ndjson, head: verified.head };
}

/**
 * Erases a never-published private draft upon an authenticated sponsor request.
 *
 * Invariants:
 * 1. Problem must exist.
 * 2. Problem must have status 'private-draft'.
 * 3. Problem must have public_seq === 0 and 0 ledger events (strictly never published).
 * 4. Requester must be the problem's sponsor.
 * 5. Erases private draft content and authority. Immutable audit/quota records
 *    may retain a permanently inaccessible, empty problem identity.
 * 6. The receipt distinguishes database-content erasure from storage retention.
 */
export async function hardDeletePrivateDraft(
  db: D1Database,
  problemId: string,
  sponsorId: string,
  options?: { readonly now?: string },
): Promise<HardDeleteDraftResult> {
  const problem = await db.prepare("SELECT * FROM problems WHERE id = ?").bind(problemId).first<{
    id: string;
    status: string;
    public_seq: number;
    sponsor_id: string | null;
    created_by_fellow_id: string | null;
  }>();

  if (!problem) {
    throw new RetentionError("PROBLEM_NOT_FOUND", `No problem found with id '${problemId}'.`);
  }

  if (problem.status !== "private-draft") {
    throw new RetentionError(
      "CANNOT_DELETE_NON_DRAFT_PROBLEM",
      `Public scientific ledger problems cannot be deleted. Problem '${problemId}' has status '${problem.status}'. Only never-published private drafts are eligible for hard deletion.`,
    );
  }

  if (problem.public_seq > 0) {
    throw new RetentionError(
      "CANNOT_DELETE_PROBLEM_WITH_PUBLIC_EVENTS",
      `Problem '${problemId}' has committed public sequence ${problem.public_seq} and is immutable.`,
    );
  }

  const eventCheck = await db
    .prepare("SELECT COUNT(*) AS count FROM events WHERE problem_id = ?")
    .bind(problemId)
    .first<{ count: number }>();
  if (eventCheck && eventCheck.count > 0) {
    throw new RetentionError(
      "CANNOT_DELETE_PROBLEM_WITH_PUBLIC_EVENTS",
      `Problem '${problemId}' has ${eventCheck.count} committed public events and is immutable.`,
    );
  }

  if (problem.sponsor_id !== sponsorId) {
    throw new RetentionError(
      "GOVERNANCE_NOT_AUTHORIZED",
      `Sponsor '${sponsorId}' is not the governing sponsor for private draft '${problemId}'.`,
    );
  }

  const now = options?.now ?? new Date().toISOString();

  const receiptId = `DEL-${crypto.randomUUID().replace(/-/g, "").slice(0, 20).toUpperCase()}`;
  const controlRecord = await createRetentionControlRecord({
    action: "delete-private-draft",
    targetId: problemId,
    targetType: "problem",
    payload: {
      sponsor_id: sponsorId,
      receipt_id: receiptId,
      deleted_at: now,
    },
    issuedAt: now,
  });

  // Count actual removed rows in the same transaction, including cascades.
  // D1 meta.changes includes unrelated trigger writes and is not this count.
  const deletionBatch = [
    privateDraftRowCounts(db, problemId),
    ...privateDraftDeletionStatements(db, controlRecord),
    privateDraftRowCounts(db, problemId),
  ];
  const results = checkedD1Batch(
    await db.batch<Record<string, unknown>>(deletionBatch),
    deletionBatch.length,
  );
  const before = results[0]?.results[0];
  const after = results.at(-1)?.results[0];
  const countDeleted = (key: keyof HardDeleteDraftResult["rowsDeleted"]): number => {
    const first = before?.[key];
    const last = after?.[key];
    if (
      typeof first !== "number" ||
      typeof last !== "number" ||
      !Number.isSafeInteger(first) ||
      !Number.isSafeInteger(last) ||
      last < 0 ||
      first < last
    ) {
      throw new Error("Private draft erasure count readback is unavailable");
    }
    return first - last;
  };

  const receipt: DeletionReceipt = {
    receiptId,
    targetId: problemId,
    targetType: "problem",
    deletedAt: now,
    backupRetentionWindowDays: null,
    legalHoldException: false,
    sharedPublicHashConsequence:
      "artifact-bytes-follow-retention-policy-shared-public-hashes-retained",
    privateDraftContent: "erased-with-audit-and-quota-evidence-retained",
    expectedPhysicalErasureDeadline: null,
  };

  return {
    ok: true,
    problemId,
    receipt,
    controlRecord,
    rowsDeleted: {
      workshopObjects: countDeleted("workshopObjects"),
      workshopRevisions: countDeleted("workshopRevisions"),
      sessions: countDeleted("sessions"),
      statementVersions: countDeleted("statementVersions"),
      memberships: countDeleted("memberships"),
      stewards: countDeleted("stewards"),
      claims: countDeleted("claims"),
      problem: countDeleted("problem"),
    },
  };
}

/**
 * Sweeps and expires raw IP and security records on schedule without changing public ledger history.
 * Cleanup of expired nonces, device lookups, device-flow codes and brief receipts.
 */
export async function expireSecurityRecords(
  db: D1Database,
  options?: {
    readonly nowMs?: number;
    readonly lookupMaxAgeMs?: number;
    readonly emailTextMaxAgeMs?: number;
  },
): Promise<ExpireSecurityRecordsResult> {
  const nowMs = options?.nowMs ?? Date.now();
  const lookupMaxAge = options?.lookupMaxAgeMs ?? 24 * 60 * 60 * 1000;
  const lookupThreshold = nowMs - lookupMaxAge;
  const emailTextMaxAge = options?.emailTextMaxAgeMs ?? EMAIL_TEXT_SWEEP_WINDOW_MS;
  if (!Number.isFinite(emailTextMaxAge) || emailTextMaxAge < 0) {
    throw new RetentionError(
      "RETENTION_WINDOW_INVALID",
      "emailTextMaxAgeMs must be a non-negative finite number",
    );
  }
  // Clamp at epoch 0 so canonical 4-digit UTC ISO-8601 lexicographical ordering
  // holds even when tests pass small synthetic timestamps.
  const emailCutoffIso = new Date(Math.max(0, nowMs - emailTextMaxAge)).toISOString();

  // auth_envelope_nonces stores epoch SECONDS (auth/nonce.ts validEpochSecond);
  // comparing it with milliseconds would delete every live nonce and reopen
  // the signed-envelope replay window.
  const nowSeconds = Math.floor(nowMs / 1000);
  const statements = [
    db.prepare("DELETE FROM auth_envelope_nonces WHERE expires_at <= ?").bind(nowSeconds),
    db.prepare("DELETE FROM device_lookup_attempts WHERE attempted_at <= ?").bind(lookupThreshold),
    db.prepare("DELETE FROM device_codes WHERE expires_at <= ?").bind(nowMs),
    db.prepare("DELETE FROM sponsor_brief_command_receipts WHERE expires_at <= ?").bind(nowMs),
    db.prepare("DELETE FROM problem_proposal_command_receipts WHERE expires_at <= ?").bind(nowMs),
    db.prepare("DELETE FROM problem_statement_proposal_receipts WHERE expires_at <= ?").bind(nowMs),
    db
      .prepare("DELETE FROM private_statement_acceptance_receipts WHERE expires_at <= ?")
      .bind(nowMs),
    // Same predicate as the inline prune in enrollment/d1-store.ts (strictly
    // before the window start), so the sweep never changes a rate-limit decision.
    db
      .prepare("DELETE FROM device_start_attempts WHERE attempted_at < ?")
      .bind(nowMs - DEVICE_START_SWEEP_WINDOW_MS),
    // Delivered transactional email outbox rows carry subject and rendered
    // bodies; sweep rows strictly older than the 30-day retention window
    // without touching spend counters (asimposiumorg-ohui). The oldest go first, and what one run leaves the
    // next one takes, five minutes later.
    db.prepare(DELIVERED_EMAIL_SWEEP_SQL).bind(emailCutoffIso, EMAIL_SWEEP_LIMIT),
    // Same predicate as the inline prune in enrollment/d1-store.ts (strictly
    // before the 1-hour window start), appended last so prior indexes never shift
    // (asimposiumorg-irg / 0187_fellow_claim_rate_limit.sql).
    db
      .prepare("DELETE FROM fellow_claim_attempts WHERE attempted_at < ?")
      .bind(nowMs - FELLOW_CLAIM_SWEEP_WINDOW_MS),
    // A stored answer to a write holds what it said, and nobody reads it after its day.
    // An unfinished batch may be needed for as long as the answers of its members, which
    // is one more day. At most a thousand at a time; the job runs every five minutes.
    db
      .prepare(
        `DELETE FROM session_write_replays WHERE rowid IN (
           SELECT rowid FROM session_write_replays WHERE expires_at <= ? LIMIT 1000)`,
      )
      .bind(nowSeconds - 24 * 60 * 60),
    // A message that failed or was cancelled keeps its text for the same 30 days. Its row stays.
    db.prepare(UNDELIVERED_EMAIL_TEXT_SWEEP_SQL).bind(emailCutoffIso, EMAIL_SWEEP_LIMIT),
    // A message that was due all that time without being sent ends, and its text goes with it.
    db
      .prepare(WAITING_EMAIL_END_SQL)
      .bind(new Date(nowMs).toISOString(), emailCutoffIso, EMAIL_SWEEP_LIMIT),
    // enrollment_proposals is append-only (0011 enrollment_proposals_no_delete):
    // a DELETE here aborts the whole batch on real D1, so no nonce is ever
    // swept. Dead proposals stay as the sponsor's decision history.
  ];

  const results = checkedD1Batch(await db.batch(statements), statements.length);

  return {
    expiredNonces: (results[0]?.meta?.changes as number) ?? 0,
    expiredLookupAttempts: (results[1]?.meta?.changes as number) ?? 0,
    expiredDeviceCodes: (results[2]?.meta?.changes as number) ?? 0,
    expiredSponsorBriefReceipts: (results[3]?.meta?.changes as number) ?? 0,
    expiredProblemProposalReceipts: (results[4]?.meta?.changes as number) ?? 0,
    expiredDeviceStartAttempts: (results[7]?.meta?.changes as number) ?? 0,
    expiredDeliveredEmails: (results[8]?.meta?.changes as number) ?? 0,
    expiredFellowClaimAttempts: (results[9]?.meta?.changes as number) ?? 0,
    expiredSessionWriteReplays: (results[10]?.meta?.changes as number) ?? 0,
    expiredUndeliveredEmailTexts: (results[11]?.meta?.changes as number) ?? 0,
    expiredWaitingEmails: (results[12]?.meta?.changes as number) ?? 0,
  };
}

export interface DeletionSafeRestoreResult extends RestoreResult {
  readonly appliedControlsCount: number;
  readonly targetIdentifier: string;
}

export interface DeletionJournalReplay {
  readonly records: number;
  readonly appliedControlsCount: number;
}

// A recognized, authentic journal action is not necessarily implemented by
// this restore. Every action must explicitly support both replay and readback
// before recovery can report completion. Service cutover is a separate operation.
const RETENTION_CONTROL_REPLAY_SUPPORTED = {
  "content-control": true,
  "suspend-sponsor": true,
  "reinstate-sponsor": true,
  "delete-private-draft": true,
  "revoke-credential": true,
  "cancel-enrollment": true,
  "cancel-transfer": true,
  "delete-account-private-data": true,
  "unbind-private-cas": false,
  "remove-content": true,
} as const satisfies Record<RetentionControlAction, boolean>;

const RETENTION_CONTROL_REPLAY_TARGET = {
  "content-control": "content_control",
  "suspend-sponsor": "sponsor",
  "reinstate-sponsor": "sponsor",
  "delete-private-draft": "problem",
  "revoke-credential": "credential",
  "cancel-enrollment": "enrollment",
  "cancel-transfer": "transfer",
  "delete-account-private-data": "user_private_data",
  "unbind-private-cas": "cas_artifact",
  "remove-content": "content_removal",
} as const satisfies Record<RetentionControlAction, RetentionTargetType>;

function assertReplayableControls(records: readonly RetentionControlRecord[]): void {
  for (const control of records) {
    if (RETENTION_CONTROL_REPLAY_SUPPORTED[control.action] !== true) {
      throw new KraterRestoreRefusedError(
        `DELETION_CONTROL_UNSUPPORTED: this restore cannot replay or verify '${control.action}'`,
      );
    }
    if (RETENTION_CONTROL_REPLAY_TARGET[control.action] !== control.targetType)
      throw new KraterRestoreRefusedError(
        "DELETION_CONTROL_INVALID: action and target type do not agree",
      );
    if (
      control.action === "suspend-sponsor" &&
      (typeof control.payload.event_id !== "string" || control.payload.event_id.trim().length === 0)
    )
      throw new KraterRestoreRefusedError(
        "DELETION_CONTROL_INVALID: sponsor suspension requires its reviewed event identity",
      );
    if (control.action === "reinstate-sponsor") {
      try {
        sponsorReinstatementSnapshot(control);
      } catch {
        throw new KraterRestoreRefusedError(
          "DELETION_CONTROL_INVALID: a sponsor reinstatement requires its complete decision",
        );
      }
    }
    if (control.action === "remove-content") {
      try {
        contentRemovalSnapshot(control);
      } catch {
        throw new KraterRestoreRefusedError(
          "DELETION_CONTROL_INVALID: a content removal requires its complete decision",
        );
      }
    }
  }
  try {
    assertContentControlReplayable(records);
  } catch {
    throw new KraterRestoreRefusedError(
      "DELETION_CONTROL_INVALID: content-control history cannot be replayed",
    );
  }
}

/** Targets a verified journal says are deleted but the database still serves. */
export async function findResurrectedTargets(
  db: D1Database,
  records: readonly RetentionControlRecord[],
): Promise<string[]> {
  assertReplayableControls(records);
  const resurrected = await contentControlResurrections(db, records);
  for (const control of records) {
    if (control.action === "suspend-sponsor") {
      const row = await db
        .prepare(`SELECT event_id FROM sponsor_suspension_events
        WHERE sponsor_id = ? AND event_id = ?`)
        .bind(control.targetId, control.payload.event_id)
        .first<{ event_id: string }>();
      // A later reinstatement lets the sponsor issue new tokens. It never
      // brings back one that the suspension revoked.
      const live = await db
        .prepare(`SELECT COUNT(*) AS n FROM fellow_tokens t
        WHERE t.sponsor_id = ?1 AND t.revoked_at IS NULL AND (
          EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = ?1)
          OR t.issued_at <= (SELECT created_at FROM sponsor_suspension_events WHERE event_id = ?2))`)
        .bind(control.targetId, control.payload.event_id)
        .first<{ n: number }>();
      if (row === null || (live?.n ?? 0) > 0)
        resurrected.push(`suspended-sponsor:${control.targetId}`);
    } else if (control.action === "reinstate-sponsor") {
      if (
        (await sponsorReinstatementStored(db, sponsorReinstatementSnapshot(control))) !== "stored"
      )
        resurrected.push(`reinstated-sponsor:${control.targetId}`);
    } else if (control.action === "remove-content") {
      if (await contentRemovalResurrected(db, contentRemovalSnapshot(control)))
        resurrected.push(`removed-content:${control.targetId}`);
    } else if (control.action === "delete-private-draft") {
      const row = await db
        .prepare(`SELECT id FROM problems p WHERE id = ? AND NOT EXISTS (
          SELECT 1 FROM private_draft_erasures e WHERE e.problem_id = p.id
        )`)
        .bind(control.targetId)
        .first<{ id: string }>();
      if (row) resurrected.push(`problem:${control.targetId}`);
    } else if (control.action === "delete-account-private-data") {
      const sponsor = await db
        .prepare("SELECT tombstoned_at FROM sponsors WHERE sponsor_id = ?")
        .bind(control.targetId)
        .first<{ tombstoned_at: number | null }>();
      if (sponsor && sponsor.tombstoned_at === null) {
        resurrected.push(`sponsor:${control.targetId}`);
      }
      const live = await db
        .prepare(
          "SELECT COUNT(*) AS n FROM fellow_tokens WHERE sponsor_id = ? AND revoked_at IS NULL",
        )
        .bind(control.targetId)
        .first<{ n: number }>();
      if ((live?.n ?? 0) > 0) resurrected.push(`credentials-of:${control.targetId}`);
    } else if (control.action === "revoke-credential") {
      const live = await db
        .prepare("SELECT 1 AS n FROM fellow_tokens WHERE credential_id = ? AND revoked_at IS NULL")
        .bind(control.targetId)
        .first<{ n: number }>();
      if (live) resurrected.push(`credential:${control.targetId}`);
    } else if (control.action === "cancel-enrollment") {
      // A denied proposal restored as pending could be approved again.
      const pending = await db
        .prepare(
          "SELECT 1 AS n FROM enrollment_proposals WHERE proposal_id = ? AND status = 'pending'",
        )
        .bind(control.targetId)
        .first<{ n: number }>();
      if (pending) resurrected.push(`enrollment:${control.targetId}`);
    } else if (control.action === "cancel-transfer") {
      // A cancelled/rejected transfer restored as pending could be accepted.
      const pending = await db
        .prepare(
          "SELECT 1 AS n FROM sponsor_fellow_transfers WHERE transfer_id = ? AND status = 'pending'",
        )
        .bind(control.targetId)
        .first<{ n: number }>();
      if (pending) resurrected.push(`transfer:${control.targetId}`);
    }
  }
  return resurrected;
}

/**
 * Verify a signed deletion journal, reapply every control to a restored
 * scratch database, and withhold replay completion if any deleted target is
 * still serviceable. Missing, stale, unsigned or unverifiable journals refuse
 * before any write, as do unsupported controls or absent current-head authority.
 * Recheck the independent published head after replay; changed authority leaves
 * the target quarantined for retry. This function does not perform cutover.
 */
export async function applyDeletionJournal(options: {
  readonly db: D1Database;
  readonly targetIdentifier: string;
  readonly deletionJournalNdjson: string | null | undefined;
  readonly verifyKeys: readonly CheckpointVerifyKey[];
  readonly readCurrentJournal: ReadCurrentDeletionJournal;
  readonly revokeCredential?: CredentialRevoker;
  /** The restored private store, already filled. A removed text is then taken out of long
   * drafts as well, instead of clearing those drafts whole. */
  readonly privateBucket?: R2Bucket;
}): Promise<DeletionJournalReplay> {
  validateScratchTarget(options.targetIdentifier);
  const { records, head } = await verifiedJournalRecords(
    options.deletionJournalNdjson,
    options.verifyKeys,
    options.readCurrentJournal,
  );
  const contentControls = await prepareContentControlReplay(options.db, records);
  const applied = await replayControls(
    options.db,
    records,
    options.revokeCredential,
    contentControls,
    options.privateBucket,
  );
  const resurrected = await findResurrectedTargets(options.db, records);
  if (resurrected.length > 0) {
    throw new KraterRestoreRefusedError(
      `DELETION_RESURRECTION_DETECTED: ${resurrected.length} deleted target(s) remain serviceable`,
    );
  }
  await assertCurrentJournalHead(head, options.readCurrentJournal);
  return { records: records.length, appliedControlsCount: applied };
}

/** Authenticate current authority and preflight every action before a caller
 * imports historical SQL or applies its first retention write. */
export async function verifiedJournalRecords(
  ndjson: string | null | undefined,
  verifyKeys: readonly CheckpointVerifyKey[],
  readCurrentJournal: ReadCurrentDeletionJournal,
): Promise<{ records: RetentionControlRecord[]; head: DeletionJournalHead }> {
  if (ndjson === undefined || ndjson === null || ndjson.trim().length === 0) {
    throw new KraterRestoreRefusedError(
      "DELETION_JOURNAL_MISSING: restore requires the newest signed deletion journal",
    );
  }
  const verified = await parseAndVerifyDeletionJournal(ndjson, verifyKeys);
  if (!verified.valid) {
    throw new KraterRestoreRefusedError(`DELETION_JOURNAL_VERIFICATION_FAILED: ${verified.reason}`);
  }
  await assertCurrentJournalHead(verified.head, readCurrentJournal);
  // Preflight the complete authenticated journal before restoring a snapshot
  // or applying even an earlier supported control from the same journal.
  assertReplayableControls(verified.records);
  return { records: verified.records, head: verified.head };
}

async function assertCurrentJournalHead(
  expected: DeletionJournalHead,
  readCurrentJournal: ReadCurrentDeletionJournal,
): Promise<void> {
  if (typeof readCurrentJournal !== "function")
    throw new KraterRestoreRefusedError(
      "DELETION_JOURNAL_CURRENT_HEAD_REQUIRED: recovery requires an independent current journal reader",
    );
  const current = await readCurrentJournal();
  if (current === null)
    throw new KraterRestoreRefusedError(
      "DELETION_JOURNAL_CURRENT_HEAD_MISSING: cannot establish the current published controls",
    );
  if (
    typeof current !== "object" ||
    !Number.isSafeInteger(current.recordCount) ||
    current.recordCount < 0 ||
    current.recordCount > 9_999_999_999 ||
    typeof current.finalDigest !== "string" ||
    !/^[a-f0-9]{64}$/.test(current.finalDigest)
  )
    throw new KraterRestoreRefusedError(
      "DELETION_JOURNAL_CURRENT_HEAD_INVALID: the independent journal head is invalid",
    );
  if (current.recordCount !== expected.recordCount || current.finalDigest !== expected.finalDigest)
    throw new KraterRestoreRefusedError(
      "DELETION_JOURNAL_STALE: journal differs from the current published controls; keep the target quarantined and retry",
    );
}

/** Revokes one credential through the enrollment lifecycle command path. */
export type CredentialRevoker = (credential: {
  readonly credentialId: string;
  readonly fellowId: string;
  readonly sponsorId: string;
  readonly controlId: string;
}) => Promise<void>;

async function replayControls(
  db: D1Database,
  records: readonly RetentionControlRecord[],
  revokeCredential: CredentialRevoker | undefined,
  contentControls: Awaited<ReturnType<typeof prepareContentControlReplay>>,
  privateBucket: R2Bucket | undefined,
): Promise<number> {
  await contentControls.apply();
  let applied = contentControls.count;
  for (const control of records) {
    if (control.action === "suspend-sponsor") {
      // A snapshot predating the reviewed case cannot reconstruct its human
      // evidence safely. Refuse serviceability instead of reinstating the
      // sponsor or inventing a replacement moderation decision.
      const row = await db
        .prepare(`SELECT event_id FROM sponsor_suspension_events
        WHERE sponsor_id = ? AND event_id = ?`)
        .bind(control.targetId, control.payload.event_id)
        .first<{ event_id: string }>();
      if (row === null)
        throw new KraterRestoreRefusedError(
          "SPONSOR_SUSPENSION_RESTORE_REQUIRED: the signed journal names a reviewed suspension absent from this snapshot",
        );
      applied += 1;
    } else if (control.action === "reinstate-sponsor") {
      // The suspension it ends is present, or the record above has refused. The
      // database guards refuse a decision whose evidence this snapshot lacks,
      // for example an appeal that was won after the snapshot was taken.
      const decision = sponsorReinstatementSnapshot(control);
      const stored = await sponsorReinstatementStored(db, decision);
      try {
        if (stored === "different") throw new Error("SPONSOR_REINSTATEMENT_RECOVERY_CONFLICT");
        if (stored === "absent")
          checkedD1Batch(await db.batch([sponsorReinstatementInsert(db, decision)]), 1);
      } catch {
        throw new KraterRestoreRefusedError(
          "SPONSOR_REINSTATEMENT_RESTORE_REQUIRED: the signed journal names a reinstatement that this snapshot cannot carry",
        );
      }
      applied += 1;
    } else if (control.action === "remove-content") {
      try {
        await replayContentRemoval(db, contentRemovalSnapshot(control), privateBucket);
      } catch {
        throw new KraterRestoreRefusedError(
          "CONTENT_REMOVAL_RESTORE_REQUIRED: the signed journal names a removal that could not be applied to this snapshot",
        );
      }
      applied += 1;
    } else if (control.action === "delete-private-draft") {
      const exists = await db
        .prepare("SELECT status, public_seq FROM problems WHERE id = ?")
        .bind(control.targetId)
        .first<{ status: string; public_seq: number }>();
      if (exists === null || (exists.status === "private-draft" && exists.public_seq === 0)) {
        const stmts = privateDraftDeletionStatements(db, control);
        checkedD1Batch(await db.batch(stmts), stmts.length);
        applied += 1;
      }
    } else if (control.action === "delete-account-private-data") {
      const stmts = sponsorAccountDeletionStatements(
        db,
        control.targetId,
        Date.parse(control.issuedAt),
      );
      checkedD1Batch(await db.batch(stmts), stmts.length);
      applied += 1;
    } else if (control.action === "revoke-credential") {
      // Re-revoke the exact credential a restored snapshot may still hold
      // live. D1 triggers accept a revocation only through a guarded
      // credential-revoked lifecycle event, so the caller supplies the
      // enrollment store's command path (retentionCredentialRevoker). It is
      // injected, not imported: the enrollment store imports this module, and
      // the S-2 source closure refuses dynamic imports.
      const live = await db
        .prepare(
          "SELECT fellow_id, sponsor_id FROM fellow_tokens WHERE credential_id = ? AND revoked_at IS NULL",
        )
        .bind(control.targetId)
        .first<{ fellow_id: string; sponsor_id: string }>();
      if (live) {
        if (revokeCredential === undefined) {
          throw new KraterRestoreRefusedError(
            "CREDENTIAL_REVOKER_REQUIRED: a journaled credential is live and no revoker was supplied",
          );
        }
        await revokeCredential({
          credentialId: control.targetId,
          fellowId: live.fellow_id,
          sponsorId: live.sponsor_id,
          controlId: control.controlId,
        });
      }
      applied += 1;
    } else if (control.action === "cancel-enrollment") {
      // A proposal the sponsor denied must not be approvable after a restore.
      // Replay closes it as 'expired': 'denied' needs the sponsor binding a
      // restored device record may lack (bootstrap trigger), and both states
      // are terminal. Resolved proposals stay as they are.
      await db
        .prepare(
          "UPDATE enrollment_proposals SET status = 'expired' WHERE proposal_id = ? AND status = 'pending'",
        )
        .bind(control.targetId)
        .run();
      applied += 1;
    } else if (control.action === "cancel-transfer") {
      const status = control.payload.status === "rejected" ? "rejected" : "cancelled";
      await db
        .prepare(
          "UPDATE sponsor_fellow_transfers SET status = ?, resolved_at = ? WHERE transfer_id = ? AND status = 'pending'",
        )
        .bind(status, Date.parse(control.issuedAt), control.targetId)
        .run();
      applied += 1;
    }
  }
  return applied;
}

/**
 * Deletion-safe restore of one problem export into a validated scratch target.
 *
 * 1. Refuses a non-scratch target.
 * 2. Verifies the signed journal against an independently acquired current
 *    published head and checks every action BEFORE any snapshot write.
 * 3. Refuses to restore a problem the journal records as a deleted draft.
 * 4. Restores the verified export, reapplies every journal control, checks for
 *    resurrection and rechecks current authority before reporting completion.
 *    A changed head leaves the target quarantined for retry, never ready for
 *    automatic service cutover.
 */
export async function deletionSafeRestore(options: {
  readonly db: D1Database;
  readonly targetIdentifier: string;
  readonly snapshotNdjson: string;
  readonly deletionJournalNdjson: string | null | undefined;
  readonly verifyKeys: readonly CheckpointVerifyKey[];
  readonly readCurrentJournal: ReadCurrentDeletionJournal;
  readonly revokeCredential?: CredentialRevoker;
  readonly privateBucket?: R2Bucket;
}): Promise<DeletionSafeRestoreResult> {
  validateScratchTarget(options.targetIdentifier);
  const { records, head } = await verifiedJournalRecords(
    options.deletionJournalNdjson,
    options.verifyKeys,
    options.readCurrentJournal,
  );
  // Detect a conflicting control history before even creating the scratch log.
  const contentControls = await prepareContentControlReplay(options.db, records);

  const parsedSnapshot = parseProblemExport(options.snapshotNdjson);
  const snapshotProblem = parsedSnapshot.ok ? parsedSnapshot.header.problem : "";
  if (
    snapshotProblem.length > 0 &&
    records.some((c) => c.action === "delete-private-draft" && c.targetId === snapshotProblem)
  ) {
    throw new KraterRestoreRefusedError(
      `DELETION_CONTROL_CONFLICT: cannot restore deleted private draft '${snapshotProblem}'`,
    );
  }
  // An archive may leave a text out only because the operator removed it. The signed
  // journal has to name every such event, or the archive has been cut.
  const withoutText = parsedSnapshot.ok
    ? parsedSnapshot.events.filter(({ removed }) => removed !== undefined)
    : [];
  const journaled = new Set(
    records.flatMap((control) =>
      control.action === "remove-content"
        ? contentRemovalSnapshot(control).events.map(({ event_id }) => event_id)
        : [],
    ),
  );
  if (withoutText.some(({ eventId }) => !journaled.has(eventId)))
    throw new KraterRestoreRefusedError(
      "DELETION_JOURNAL_INCOMPLETE: the snapshot leaves out a text that no journaled removal names",
    );

  let restoreResult = await restoreProblemExport(options.db, options.snapshotNdjson, {
    targetIdentifier: options.targetIdentifier,
  });
  const appliedControlsCount = await replayControls(
    options.db,
    records,
    options.revokeCredential,
    contentControls,
    options.privateBucket,
  );
  // The boards need what the journal kept of a removed text, so they can only be
  // rebuilt now.
  if (withoutText.length > 0 && "refused" in restoreResult.projections)
    restoreResult = {
      ...restoreResult,
      projections: await rebuildRestoredProjections(options.db, snapshotProblem),
    };
  const resurrected = await findResurrectedTargets(options.db, records);
  if (resurrected.length > 0) {
    throw new KraterRestoreRefusedError(
      `DELETION_RESURRECTION_DETECTED: ${resurrected.length} deleted target(s) remain serviceable`,
    );
  }

  await assertCurrentJournalHead(head, options.readCurrentJournal);
  return {
    ...restoreResult,
    appliedControlsCount,
    targetIdentifier: options.targetIdentifier,
  };
}
