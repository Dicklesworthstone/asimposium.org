/**
 * W2.8 restore: rebuild one problem's durable Krater state from a v3 export
 * bundle — the inverse of backup.ts's nightly export.
 *
 * The verify-first law: the export's integrity chain is verified BEFORE any
 * write is attempted, so a tampered or truncated bundle can never become a
 * half-restored problem. Refusals throw `KraterRestoreRefusedError` (code
 * `KRATER_RESTORE_REFUSED`) and no row is written by the refused restore.
 *
 * What is rebuilt, per verified event in sequence order:
 *   - the `problems` head row (public_seq/chain_digest advanced to each event,
 *     created_at from the first event, updated_at from the last event);
 *   - the `krater_integrity_backfill` completion marker the chain-head trigger
 *     requires;
 *   - the `events` envelope row, its `event_content` payload bytes, and the
 *     v2 chain sidecars (installed by the schema's own insert triggers);
 *   - the `integrity_checkpoints` rows carried in the header.
 *
 * Claim events must carry a statement (checked before any write). Claims,
 * their versions and dependencies, and the other replayed ledger tables are
 * then rebuilt from the restored log by projection-replay.ts (W2.6, z3or).
 * Repeating the same verified export against an explicitly named scratch
 * target resumes projection rebuilding after an interruption. Existing
 * history must match exactly; no event, payload or checkpoint is overwritten.
 *
 * Staged D1/R2 restore (pointing this routine at a live database with a
 * bucket-resident bundle) is provider execution and remains an ops item.
 */

import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";

import { parseProblemExport, verifyProblemExportChain } from "./export.ts";
import { genesisChainDigest } from "./krater.ts";
import { applyReplayedProblemHead, repairProjections } from "./projection-replay.ts";
import { checkedD1Batch } from "./public-content.ts";
import { createRestoreFence } from "./restore-fence.ts";

/** Refusal of a restore BEFORE any durable write (the verify-first law). */
export class KraterRestoreRefusedError extends Error {
  readonly code = "KRATER_RESTORE_REFUSED";
}

export const FORBIDDEN_RESTORE_TARGET_PATTERNS = [
  /prod/i,
  /production/i,
  /staging/i,
  /live/i,
  /primary/i,
  /main/i,
];

export const ALLOWED_SCRATCH_PATTERNS = [
  /^scratch/i,
  /^quarantine/i,
  /^test/i,
  /^drill/i,
  /^local-scratch/i,
  /^:memory:$/,
];

/**
 * Validates that a database target identifier is an explicit scratch or quarantine database.
 * Refuses any non-scratch or production/staging target.
 */
export function validateScratchTarget(targetIdentifier: string): void {
  const trimmed = targetIdentifier.trim();
  if (trimmed.length === 0) {
    throw new KraterRestoreRefusedError(
      "RESTORE_NON_SCRATCH_TARGET_REFUSED: restore target identifier cannot be empty",
    );
  }
  for (const forbidden of FORBIDDEN_RESTORE_TARGET_PATTERNS) {
    if (forbidden.test(trimmed)) {
      throw new KraterRestoreRefusedError(
        `RESTORE_NON_SCRATCH_TARGET_REFUSED: target '${trimmed}' indicates a production or staging database; restores may only target validated scratch databases`,
      );
    }
  }
  const isAllowed = ALLOWED_SCRATCH_PATTERNS.some((pattern) => pattern.test(trimmed));
  if (!isAllowed) {
    throw new KraterRestoreRefusedError(
      `RESTORE_NON_SCRATCH_TARGET_REFUSED: target '${trimmed}' is not an explicitly allowed scratch or quarantine target`,
    );
  }
}

export interface RestoreResult {
  /** The problem id the bundle restored (header problem authority). */
  readonly restored: string;
  readonly eventCount: number;
  readonly finalSeq: number;
  /** The last restored event's chain digest — the restored problem head. */
  readonly chainDigest: string;
  /**
   * Replayed projection rows (reviews, evidence, hypotheses) rebuilt from the
   * restored log, or why that rebuild was refused (the log itself is restored).
   */
  readonly projections: { readonly inserted: number } | { readonly refused: string };
}

/** The restored problem row is a bare chain head: give it the head the governance log
 * determines (48js), then rebuild the tables. */
export async function rebuildRestoredProjections(
  db: D1Database,
  problemId: string,
  unchanged: () => Promise<boolean> = async () => true,
): Promise<RestoreResult["projections"]> {
  try {
    await applyReplayedProblemHead(db, problemId);
    const inserted = await repairProjections(db, problemId);
    if (!(await unchanged())) throw new Error("RESTORE_TARGET_CHANGED");
    return { inserted };
  } catch (error) {
    return { refused: error instanceof Error ? error.message : "PROJECTION_REBUILD_FAILED" };
  }
}

function refused(detail: string): never {
  throw new KraterRestoreRefusedError(`restore refused: ${detail}`);
}

export async function restoreProblemExport(
  db: D1Database,
  ndjson: string,
  options?: { readonly targetIdentifier?: string },
): Promise<RestoreResult> {
  if (options?.targetIdentifier !== undefined) {
    validateScratchTarget(options.targetIdentifier);
  }
  // Verify-first: refuse before any write. No problem row, no event row, no
  // sidecar may exist until the bundle has proven its own chain.
  const verification = await verifyProblemExportChain(ndjson);
  if (!verification.intact) {
    refused(
      verification.brokenAtSeq === null
        ? verification.detail
        : `${verification.detail} (broken at seq ${verification.brokenAtSeq})`,
    );
  }

  const parsed = parseProblemExport(ndjson);
  if (!parsed.ok) {
    // Unreachable: verifyProblemExportChain runs the same grammar. Refuse
    // rather than invent a write path from an unparseable bundle.
    refused(parsed.detail);
  }
  const problemId = parsed.header.problem;
  const events = parsed.events;
  const checkpoints = parsed.header.checkpoints;
  const first = events[0];
  const last = events[events.length - 1];
  if (first === undefined || last === undefined) {
    refused("an export with no events carries no restorable problem state");
  }

  // Prepare every write before committing; semantic refusal and database
  // failures must leave the target unchanged. D1 executes batch in order
  // and rolls it back if any statement fails.
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        "INSERT INTO problems (id, public_seq, created_at, updated_at, chain_digest, chain_version) VALUES (?, 0, ?, ?, ?, 2)",
      )
      .bind(problemId, first.createdAt, first.createdAt, await genesisChainDigest(problemId)),
  ];
  statements.push(
    db
      .prepare(
        "INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, completed_at, chain_version) VALUES (?, 'complete', 0, ?, 2)",
      )
      .bind(problemId, last.createdAt),
  );

  let nextCheckpoint = 0;
  for (const event of events) {
    statements.push(
      db
        .prepare(
          "UPDATE problems SET public_seq = ?, chain_digest = ?, updated_at = ? WHERE id = ?",
        )
        .bind(event.seq, event.chainDigest, event.createdAt, problemId),
    );
    statements.push(
      db
        .prepare(
          "INSERT INTO events (id, problem_id, seq, type, object_kind, object_id, object_version, payload_sha256, row_digest, chain_digest, created_at, actor_fellow_id, actor_sponsor_id, actor_session_id, model_string_self_declared, harness, writer_credential_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
        )
        .bind(
          event.eventId,
          problemId,
          event.seq,
          event.type,
          event.objectKind,
          event.objectId,
          event.objectVersion,
          event.payloadSha256,
          event.rowDigest,
          event.chainDigest,
          event.createdAt,
          event.actorFellowId,
          event.actorSponsorId,
          event.actorSessionId,
          event.modelStringSelfDeclared,
          event.harness,
          event.writerCredentialId,
        ),
    );
    statements.push(
      db
        .prepare(
          "INSERT INTO event_content (event_id, payload_sha256, payload_json, redacted_at, redaction_reason) VALUES (?, ?, ?, ?, ?)",
        )
        .bind(
          event.eventId,
          event.payloadSha256,
          event.payloadJson,
          event.removed?.at ?? null,
          event.removed?.category ?? null,
        ),
    );

    const checkpoint = checkpoints[nextCheckpoint];
    if (checkpoint && checkpoint.checkpointSeq === event.seq) {
      statements.push(
        db
          .prepare(
            "INSERT INTO integrity_checkpoints (problem_id, checkpoint_seq, root_chain_digest, checkpoint_digest, checkpoint_version, checkpoint_mode, created_at) VALUES (?, ?, ?, ?, 1, 'unsigned-v0', ?)",
          )
          .bind(
            problemId,
            checkpoint.checkpointSeq,
            checkpoint.rootChainDigest,
            checkpoint.checkpointDigest,
            event.createdAt,
          ),
      );
      nextCheckpoint += 1;
    }

    if (event.objectKind === "claim" && event.removed === undefined) {
      let statement: unknown;
      try {
        const payload: unknown = JSON.parse(event.payloadJson);
        statement =
          payload !== null && typeof payload === "object" && "statement" in payload
            ? payload.statement
            : undefined;
      } catch {
        statement = undefined;
      }
      if (typeof statement !== "string") {
        refused(`claim event ${event.eventId} payload does not carry a statement`);
      }
    }
  }
  const fence = createRestoreFence(db, parsed);
  // Large synchronous prepare/bind loops can delay connection events in a
  // host-side D1 bridge. Let it process pending I/O before the first lookup.
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const existing = await db
    .prepare("SELECT id FROM problems WHERE id = ?")
    .bind(problemId)
    .first<{ id: string }>();
  if (existing !== null) {
    // A bare database handle is not enough authority to reuse existing data.
    // Keep the original fresh-target behavior unless scratch authority is explicit.
    if (options?.targetIdentifier === undefined)
      refused("resuming an existing restore requires an explicit scratch target identifier");
    if (!(await fence.matches()))
      refused("existing target does not exactly match the verified export or has content controls");
  } else {
    // The ordinary INSERT still arbitrates concurrent first restorers. A
    // losing or disconnected caller can safely retry the unchanged export.
    checkedD1Batch(await db.batch(statements), statements.length);
  }

  // W2.6: rebuild the replayed projections from the restored log, so a
  // restored problem has its boards back, not only its events.
  const projections = await rebuildRestoredProjections(fence.database, problemId, fence.matches);
  return {
    restored: problemId,
    eventCount: events.length,
    finalSeq: parsed.trailer.finalCursor,
    chainDigest: last.chainDigest,
    projections,
  };
}
