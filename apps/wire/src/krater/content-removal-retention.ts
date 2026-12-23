/**
 * A removal has to survive a restore: a backup from before it holds the text again.
 * The private journal therefore keeps the decision and what is left of each event,
 * never the text, and a restore runs the same search and the same transaction once
 * more on the restored database.
 */
import { CONTENT_REMOVAL_CATEGORIES, canonicalJson } from "@asimposium/contracts";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { z } from "zod";
import {
  contentRemovalStatements,
  planContentRemoval,
  type RemovalHeader,
  type RemovalPlan,
  type RetainedContent,
  readRemovalEvents,
  storeRewrittenBodies,
  type TextDigests,
} from "./content-removal.ts";
import { checkedD1Batch, checkedD1Rows } from "./public-content.ts";
import type { RetentionControlRecord } from "./retention.ts";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const identifier = z.string().min(1).max(128);

export const ContentRemovalSnapshotSchema = z
  .object({
    removal_id: z.string().regex(/^CR-[0-9A-HJKMNP-TV-Z]{26}$/),
    operator_id: z.string().min(5).max(64),
    problem_id: identifier,
    target_kind: z.string().min(1).max(32),
    target_id: identifier,
    category: z.enum(CONTENT_REMOVAL_CATEGORIES),
    audit_event_id: z.string().startsWith("OA-").max(64),
    idempotency_key_hash: digest,
    request_digest: digest,
    step_up_authenticated_at: z.number().int().nonnegative(),
    created_at: z.string().datetime(),
    events: z
      .array(z.object({ event_id: identifier, retained_json: z.string().min(2) }).strict())
      .min(1)
      .max(100),
    removed_texts: z.array(
      z.object({ whole: digest, parts: z.array(digest), main: z.boolean() }).strict(),
    ),
    /** Whose texts they were. A backup from before the publication holds only their drafts. */
    authors: z.array(identifier).max(200),
    /** The stored files that went. A restored store can hold them again. */
    files: z.array(z.object({ store: z.enum(["private", "public"]), sha256: digest }).strict()),
  })
  .strict();
export type ContentRemovalSnapshot = z.infer<typeof ContentRemovalSnapshotSchema>;

export function contentRemovalSnapshotOf(
  header: RemovalHeader,
  plan: RemovalPlan,
  removedTexts: readonly TextDigests[],
): ContentRemovalSnapshot {
  return ContentRemovalSnapshotSchema.parse({
    removal_id: header.removalId,
    operator_id: header.operatorId,
    problem_id: plan.problemId,
    target_kind: header.targetKind,
    target_id: header.targetId,
    category: header.category,
    audit_event_id: header.auditEventId,
    idempotency_key_hash: header.idempotencyKeyHash,
    request_digest: header.requestDigest,
    step_up_authenticated_at: header.stepUpAuthenticatedAt,
    created_at: header.createdAt,
    events: plan.events.map(({ id, retained }) => ({
      event_id: id,
      retained_json: canonicalJson(retained),
    })),
    removed_texts: removedTexts,
    authors: plan.authors,
    files: plan.files,
  });
}

/** The complete decision of one journal record, or an error for anything else. */
export function contentRemovalSnapshot(record: RetentionControlRecord): ContentRemovalSnapshot {
  const row = ContentRemovalSnapshotSchema.parse(record.payload);
  if (
    record.action !== "remove-content" ||
    record.targetType !== "content_removal" ||
    record.targetId !== row.removal_id ||
    record.issuedAt !== row.created_at ||
    row.events.some(({ retained_json }) => {
      const kept: unknown = JSON.parse(retained_json);
      return kept === null || typeof kept !== "object" || Array.isArray(kept);
    })
  )
    throw new Error("CONTENT_REMOVAL_RECOVERY_INVALID");
  return row;
}

const idsOf = (row: ContentRemovalSnapshot) =>
  JSON.stringify(row.events.map(({ event_id }) => event_id));

/** Events of the removal that this database holds, those with their text, and whether it
 * knows the removal at all. */
async function standing(db: D1Database, row: ContentRemovalSnapshot) {
  const found = await db
    .prepare(
      `SELECT EXISTS (SELECT 1 FROM content_removals WHERE removal_id = ?1 AND sealed_at IS NOT NULL) AS recorded,
         (SELECT COUNT(*) FROM events WHERE id IN (SELECT value FROM json_each(?2))) AS present,
         (SELECT COUNT(*) FROM events e LEFT JOIN event_content c ON c.event_id = e.id
           WHERE e.id IN (SELECT value FROM json_each(?2)) AND c.redacted_at IS NULL) AS readable`,
    )
    .bind(row.removal_id, idsOf(row))
    .first<{ recorded: number; present: number; readable: number }>();
  if (found === null) throw new Error("CONTENT_REMOVAL_READBACK_UNAVAILABLE");
  return found;
}

/** Apply one journaled removal to a restored database. A snapshot older than the object
 * can hold its text in a draft of the author, or in a case that waited for the screen; it is
 * found there by its digests. The removal is recorded in every case, so that the same text
 * sent again waits for a person. The files are pending again, for the scheduled job of
 * the restored site. Without the private store a draft whose file is gone is cleared whole. */
export async function replayContentRemoval(
  db: D1Database,
  row: ContentRemovalSnapshot,
  bucket?: R2Bucket,
): Promise<void> {
  const now = await standing(db, row);
  if (now.recorded === 1) return;
  const header: RemovalHeader = {
    removalId: row.removal_id,
    operatorId: row.operator_id,
    targetKind: row.target_kind,
    targetId: row.target_id,
    category: row.category,
    auditEventId: row.audit_event_id,
    idempotencyKeyHash: row.idempotency_key_hash,
    requestDigest: row.request_digest,
    stepUpAuthenticatedAt: row.step_up_authenticated_at,
    createdAt: row.created_at,
  };
  const events = await readRemovalEvents(db, "e.id IN (SELECT value FROM json_each(?))", [
    idsOf(row),
  ]);
  // A backup made after the removal holds these events, but not what was kept of them.
  const withoutText = checkedD1Rows(
    await db
      .prepare(
        `SELECT c.event_id FROM event_content c WHERE c.redacted_at IS NOT NULL
           AND c.event_id IN (SELECT value FROM json_each(?))
           AND NOT EXISTS (SELECT 1 FROM content_redactions r WHERE r.event_id = c.event_id)`,
      )
      .bind(idsOf(row))
      .all<{ event_id: string }>(),
    "CONTENT_REMOVAL_READBACK_UNAVAILABLE",
  ).map(({ event_id }) => event_id);
  const plan = await planContentRemoval(db, events, {
    bucket,
    restored: {
      problemId: row.problem_id,
      retained: new Map(
        row.events.map(({ event_id, retained_json }) => [
          event_id,
          JSON.parse(retained_json) as RetainedContent,
        ]),
      ),
      withoutText,
      files: row.files,
      authors: row.authors,
      digests: now.present < row.events.length ? row.removed_texts : [],
    },
  });
  await storeRewrittenBodies(plan, bucket);
  const statements = contentRemovalStatements(db, plan, header, row.removed_texts, []);
  checkedD1Batch(await db.batch(statements), statements.length);
}

/** True when the database serves a removed text again, or forgot that it was removed. */
export async function contentRemovalResurrected(
  db: D1Database,
  row: ContentRemovalSnapshot,
): Promise<boolean> {
  const now = await standing(db, row);
  return now.recorded === 0 || now.readable > 0;
}
