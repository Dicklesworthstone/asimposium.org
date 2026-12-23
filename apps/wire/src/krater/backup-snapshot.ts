import type { D1Database } from "@cloudflare/workers-types";
import type { ExportRemovedText, ProblemExportEvent } from "./export.ts";
import type { KraterCheckpoint } from "./krater.ts";
import { checkedD1Rows, REDACTED_PAYLOAD_JSON } from "./public-content.ts";

const PAGE = 200;
export interface BackupSnapshotCut {
  readonly cursor: number;
  readonly chainDigest: string;
}
export interface BackupSnapshotLimits {
  readonly maxEvents: number;
  readonly maxPayloadBytes: number;
}
interface Head {
  publicSeq: number;
  chainDigest: string;
  chainVersion: number;
}
type EventRow = Omit<ProblemExportEvent, "payloadJson" | "removed"> & {
  payloadJson: string | null;
  contentSha256: string | null;
  redactedAt: string | null;
  /** Set only for a text that an operator removed for good. */
  removedCategory: ExportRemovedText["category"] | null;
  sidecarProblem: string | null;
  sidecarSeq: number | null;
};

/** Capture one committed head, then read only its immutable prefix. Later
 * appends neither extend the run nor invalidate its pin. Envelopes and current
 * content availability are read together. The caller MUST still run the
 * canonical export-chain verifier before publishing these bytes.
 *
 * This is not an atomic D1/R2 erasure boundary: the deletion journal still
 * governs older backups and changes arriving after a payload page was read.
 */
export async function readBackupSnapshot(
  db: D1Database,
  problemId: string,
  options: {
    readonly cut?: BackupSnapshotCut;
    readonly limits?: BackupSnapshotLimits;
    /** A verified earlier segment boundary; omitted for ordinary full exports. */
    readonly after?: BackupSnapshotCut;
  } = {},
): Promise<{
  events: ProblemExportEvent[];
  checkpoints: KraterCheckpoint[];
  chainDigest: string;
  cursor: number;
} | null> {
  const head = await db
    .prepare(`SELECT p.public_seq AS publicSeq, p.chain_digest AS chainDigest,
      p.chain_version AS chainVersion
    FROM problems p WHERE p.id = ?`)
    .bind(problemId)
    .first<Head>();
  if (!head) throw new Error("BACKUP_PROBLEM_NOT_FOUND");
  if (!Number.isSafeInteger(head.publicSeq) || head.publicSeq < 0)
    throw new Error("BACKUP_HEAD_INVALID");
  if (head.publicSeq === 0) {
    if (
      options.cut !== undefined ||
      (await db
        .prepare("SELECT 1 FROM events WHERE problem_id = ? LIMIT 1")
        .bind(problemId)
        .first()) !== null
    )
      throw new Error("BACKUP_HEAD_INVALID");
    return null;
  }
  if (head.chainVersion !== 2 || !/^[a-f0-9]{64}$/.test(head.chainDigest))
    throw new Error("BACKUP_HEAD_INVALID");
  const cut = options.cut ?? { cursor: head.publicSeq, chainDigest: head.chainDigest };
  const start = options.after?.cursor ?? 0;
  if (
    !Number.isSafeInteger(cut.cursor) ||
    cut.cursor < 1 ||
    cut.cursor > head.publicSeq ||
    !/^[a-f0-9]{64}$/.test(cut.chainDigest)
  )
    throw new Error("BACKUP_CUT_INVALID");
  if (!Number.isSafeInteger(start) || start < 0 || start >= cut.cursor)
    throw new Error("BACKUP_CUT_INVALID");
  if (options.after && start > 0) {
    const prior = await db
      .prepare(`SELECT chain_digest AS digest FROM event_chain_v2
      WHERE problem_id = ? AND seq = ?`)
      .bind(problemId, start)
      .first<{ digest: string }>();
    if (prior?.digest !== options.after.chainDigest) throw new Error("BACKUP_HEAD_PREFIX_MISMATCH");
  }
  const limits = options.limits;
  if (
    limits &&
    (!Number.isSafeInteger(limits.maxEvents) ||
      limits.maxEvents < 1 ||
      !Number.isSafeInteger(limits.maxPayloadBytes) ||
      limits.maxPayloadBytes < 1)
  )
    throw new Error("BACKUP_LIMITS_INVALID");
  if (limits && cut.cursor - start > limits.maxEvents) throw new Error("BACKUP_LIMIT_EXCEEDED");
  // Do not count an unbounded live history before enforcing the scheduled
  // event cap. The selected prefix is indexed and at most maxEvents rows.
  const eventCount = await db
    .prepare("SELECT COUNT(*) AS n FROM events WHERE problem_id = ? AND seq > ? AND seq <= ?")
    .bind(problemId, start, cut.cursor)
    .first<{ n: number }>();
  if (eventCount?.n !== cut.cursor - start) throw new Error("BACKUP_HEAD_INVALID");
  if (limits) {
    // Bound allocation before fetching a page of bodies. The event-count cap
    // bounds this aggregate too; a single large row cannot defeat the budget.
    const size = await db
      .prepare(`SELECT COALESCE(SUM(LENGTH(CAST(c.payload_json AS BLOB))), 0) AS bytes
      FROM events e LEFT JOIN event_content c ON c.event_id = e.id
      WHERE e.problem_id = ? AND e.seq > ? AND e.seq <= ?`)
      .bind(problemId, start, cut.cursor)
      .first<{ bytes: number }>();
    if (!size || !Number.isSafeInteger(size.bytes) || size.bytes < 0)
      throw new Error("BACKUP_SIZE_UNAVAILABLE");
    if (size.bytes > limits.maxPayloadBytes) throw new Error("BACKUP_LIMIT_EXCEEDED");
  }

  const events: ProblemExportEvent[] = [];
  let payloadBytes = 0;
  let after = start;
  while (after < cut.cursor) {
    const limit = Math.min(PAGE, cut.cursor - after);
    const page = await db
      .prepare(`SELECT e.id AS eventId, e.problem_id AS problemId,
        e.seq, e.type, e.object_kind AS objectKind, e.object_id AS objectId,
        e.object_version AS objectVersion, e.payload_sha256 AS payloadSha256,
        e.created_at AS createdAt, e.actor_fellow_id AS actorFellowId,
        e.actor_sponsor_id AS actorSponsorId, e.actor_session_id AS actorSessionId,
        e.model_string_self_declared AS modelStringSelfDeclared, e.harness,
        e.writer_credential_id AS writerCredentialId,
        ch.row_digest AS rowDigest, ch.chain_digest AS chainDigest, ch.chain_version AS chainVersion,
        ch.problem_id AS sidecarProblem, ch.seq AS sidecarSeq,
        c.payload_json AS payloadJson, c.payload_sha256 AS contentSha256, c.redacted_at AS redactedAt,
        removal.category AS removedCategory
      FROM events e LEFT JOIN event_chain_v2 ch ON ch.event_id = e.id
      LEFT JOIN event_content c ON c.event_id = e.id
      LEFT JOIN content_redactions kept ON kept.event_id = e.id
      LEFT JOIN content_removals removal ON removal.removal_id = kept.removal_id
      WHERE e.problem_id = ? AND e.seq > ? AND e.seq <= ? ORDER BY e.seq LIMIT ?`)
      .bind(problemId, after, cut.cursor, limit)
      .all<EventRow>();
    const eventRows = checkedD1Rows(page, "BACKUP_EVENT_PREFIX_INCOMPLETE");
    if (eventRows.length !== limit) throw new Error("BACKUP_EVENT_PREFIX_INCOMPLETE");
    for (const row of eventRows) {
      const {
        payloadJson,
        contentSha256,
        redactedAt,
        removedCategory,
        sidecarProblem,
        sidecarSeq,
        ...event
      } = row;
      if (
        row.seq !== after + 1 ||
        row.problemId !== problemId ||
        row.chainVersion !== 2 ||
        sidecarProblem !== problemId ||
        sidecarSeq !== row.seq
      )
        throw new Error("BACKUP_EVENT_IDENTITY_INVALID");
      const removed =
        redactedAt !== null && removedCategory !== null && payloadJson === REDACTED_PAYLOAD_JSON
          ? { category: removedCategory, at: redactedAt }
          : undefined;
      if (
        typeof payloadJson !== "string" ||
        (redactedAt !== null && removed === undefined) ||
        contentSha256 !== row.payloadSha256
      )
        throw new Error(
          `backup of ${problemId} is missing event_content payload bytes for ${row.eventId}`,
        );
      payloadBytes += new TextEncoder().encode(payloadJson).byteLength;
      if (limits && payloadBytes > limits.maxPayloadBytes) throw new Error("BACKUP_LIMIT_EXCEEDED");
      events.push({ ...event, payloadJson, ...(removed === undefined ? {} : { removed }) });
      after = row.seq;
    }
  }
  if (events.at(-1)?.chainDigest !== cut.chainDigest)
    throw new Error("BACKUP_HEAD_PREFIX_MISMATCH");

  const checkpoints: KraterCheckpoint[] = [];
  after = start;
  while (after < cut.cursor) {
    const page = await db
      .prepare(`SELECT c.problem_id AS problemId, c.checkpoint_seq AS checkpointSeq,
        ch.root_chain_digest AS rootChainDigest, ch.checkpoint_digest AS checkpointDigest,
        c.checkpoint_version AS checkpointVersion, c.checkpoint_mode AS checkpointMode,
        ch.chain_version AS chainVersion
      FROM integrity_checkpoints c LEFT JOIN checkpoint_chain_v2 ch
        ON ch.problem_id = c.problem_id AND ch.checkpoint_seq = c.checkpoint_seq
      WHERE c.problem_id = ? AND c.checkpoint_seq > ? AND c.checkpoint_seq <= ?
      ORDER BY c.checkpoint_seq LIMIT ?`)
      .bind(problemId, after, cut.cursor, PAGE)
      .all<KraterCheckpoint>();
    const checkpointRows = checkedD1Rows(page, "BACKUP_CHECKPOINT_PAGE_INVALID");
    if (checkpointRows.length > PAGE) throw new Error("BACKUP_CHECKPOINT_PAGE_INVALID");
    for (const pin of checkpointRows) {
      if (
        !Number.isSafeInteger(pin.checkpointSeq) ||
        pin.checkpointSeq <= after ||
        pin.checkpointSeq > cut.cursor ||
        pin.problemId !== problemId ||
        pin.chainVersion !== 2 ||
        pin.checkpointVersion !== 1 ||
        pin.checkpointMode !== "unsigned-v0"
      )
        throw new Error("BACKUP_CHECKPOINT_IDENTITY_INVALID");
      checkpoints.push(pin);
      after = pin.checkpointSeq;
    }
    if (page.results.length < PAGE) break;
  }
  return { events, checkpoints, chainDigest: cut.chainDigest, cursor: cut.cursor };
}
