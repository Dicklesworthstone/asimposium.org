/**
 * The operator command that removes the text of one public object for good
 * (asimposiumorg-r8l). What it finds and clears is decided in krater/content-removal.ts;
 * this module names the object, keeps the record of the decision, deletes the stored
 * files after the commit, and answers. A second try with the same key gets the first
 * answer; only a file that could not be deleted then may have moved on.
 */
import {
  type AdminContentRemovalRequest,
  type AdminContentRemovalResponse,
  AdminContentRemovalResponseSchema,
  CONTENT_REMOVAL_MAX_EVENTS,
  CONTENT_REMOVAL_MAX_ROWS,
  CONTENT_REMOVAL_NOT_COVERED,
  type ContentRemovalTarget,
  canonicalJson,
  parseContentRemovalTarget,
} from "@asimposium/contracts";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { validatedProblem } from "../http/envelope.ts";
import { publicArtifactKey } from "../krater/artifact-publication-bytes.ts";
import { casKeyForHash } from "../krater/cas.ts";
import {
  ContentRemovalError,
  contentRemovalStatements,
  planContentRemoval,
  type RemovalEvent,
  type RemovalHeader,
  type RemovalPlan,
  readRemovalEvents,
  removalChangedMeanwhile,
  removalStateDigests,
  removedTextDigests,
  repeatsRemovedText,
  storeRewrittenBodies,
} from "../krater/content-removal.ts";
import { contentRemovalSnapshotOf } from "../krater/content-removal-retention.ts";
import { checkedD1Batch, checkedD1Rows } from "../krater/public-content.ts";
import { createRetentionControlRecord, deletionJournalStatement } from "../krater/retention.ts";
import { operatorReplayConflict, operatorSignInRefusal } from "./operator-command.ts";
import { mintModerationId, moderationLogStatement, operatorAuditStatement } from "./store.ts";
import { resolveModerationTarget } from "./target.ts";

/** Where the bytes lie. Without a binding a file stays pending and is named as such. */
export interface RemovalStores {
  readonly private?: R2Bucket | undefined;
  readonly public?: R2Bucket | undefined;
}

const ATTEMPTS = 3;
export const CONTENT_REMOVAL_EXAMPLE = {
  target_kind: "claim",
  target_id: "P-4DSP/C-12",
  confirm_target_id: "P-4DSP/C-12",
  category: "privacy",
  reason: "The text names a private person and where they live.",
  step_up_authenticated_at: 1794380000,
};

/* ---------------------------------------------------------------- the answers */

const headers = { "cache-control": "private, no-store", "x-robots-tag": "noindex, nofollow" };
const extensions = {
  schema: "https://a.asimposium.org/schemas/screening.v1.json",
  example: CONTENT_REMOVAL_EXAMPLE,
};

const notFound = () =>
  validatedProblem({
    status: 404,
    code: "MODERATION_TARGET_NOT_FOUND",
    title: "No such public object",
    detail: "No published object, version or event matches this kind and id. Nothing was changed.",
    fixHint:
      "Copy the id from the public page: P-…, P-…/object-id, either of them with @version, or P-…/#number for one event of the record.",
    rule: "A5",
    extensions,
    headers,
  });

const stateConflict = (detail: string, fixHint: string) =>
  validatedProblem({
    status: 409,
    code: "MODERATION_STATE_CONFLICT",
    title: "This text cannot be removed in this state",
    detail: `${detail} Nothing was changed.`,
    fixHint,
    rule: "A5",
    extensions: { ...extensions, suggested_action: "refetch_and_reapply" },
    headers,
  });

const reasonRepeatsText = () =>
  validatedProblem({
    status: 422,
    code: "SCHEMA_INVALID",
    title: "The reason repeats the text that is to disappear",
    detail:
      "The reason stays in the private audit record, so it must not carry the removed text. Nothing was changed.",
    fixHint: "Describe why the text has to go, without quoting it.",
    rule: "A5",
    extensions,
    headers,
  });

/* ------------------------------------------------------------- what is removed */

/** The events that carry an object's text, by kind. A lease names the object it holds
 * but is not a part of it. */
const OBJECT_EVENTS: Readonly<Record<string, readonly string[]>> = {
  claim: ["claim.created", "claim.revised", "claim.reanchored"],
  hypothesis: [
    "hypothesis.created",
    "hypothesis.killed",
    "hypothesis.deferred",
    "hypothesis.resumed",
    "hypothesis.narrowed",
    "hypothesis.superseded",
  ],
  evidence: ["evidence.created"],
  review: ["review.created"],
  dead_end: ["dead_end.recorded"],
  gap: ["gap.filed", "gap.closed-by", "gap.withdrawn"],
  citation: ["citation.recorded", "citation.corrected"],
  question: ["question.asked", "question.leased", "question.answered", "question.withdrawn"],
  conflict: ["conflict.normalized", "conflict.resolved"],
  synthesis: ["synthesis.created"],
  retraction: ["object.retracted"],
  commentary: ["commentary.posted", "commentary.superseded", "commentary.tombstoned"],
};
const PUBLISHED = `EXISTS (SELECT 1 FROM problems p WHERE p.id = e.problem_id
  AND p.status <> 'private-draft' AND e.seq <= p.public_seq)`;

interface TargetEvents {
  readonly condition: string;
  readonly bindings: readonly (string | number)[];
}

async function targetEvents(
  db: D1Database,
  target: ContentRemovalTarget,
): Promise<TargetEvents | undefined> {
  const version = target.version === undefined ? "" : " AND e.object_version = ?";
  const versionValue = target.version === undefined ? [] : [target.version];
  let found: TargetEvents;
  if (target.targetKind === "event") {
    found = {
      condition: `e.problem_id = ? AND e.seq = ? AND ${PUBLISHED}`,
      bindings: [target.problemId, target.seq ?? 0],
    };
  } else if (target.targetKind === "problem") {
    if ((await resolveModerationTarget(db, target.problemId, "problem", "problem")) === undefined)
      return undefined;
    // Every governance event repeats the whole formulation. A review of the statement
    // is somebody else's text and is removed as an event of its own.
    found = {
      condition: `e.problem_id = ? AND e.object_id = e.problem_id
        AND e.type LIKE 'problem.%' AND e.type <> 'problem.statement-reviewed'${version}`,
      bindings: [target.problemId, ...versionValue],
    };
  } else {
    const objectId = target.objectId ?? "";
    if (
      (await resolveModerationTarget(db, target.problemId, objectId, target.targetKind)) ===
      undefined
    )
      return undefined;
    const types = OBJECT_EVENTS[target.targetKind] ?? [];
    found = {
      condition: `e.problem_id = ? AND e.object_id = ?
        AND e.type IN (${types.map(() => "?").join(", ")})${version}`,
      bindings: [target.problemId, objectId, ...types, ...versionValue],
    };
  }
  const exists = await db
    .prepare(`SELECT 1 AS found FROM events e WHERE ${found.condition} LIMIT 1`)
    .bind(...found.bindings)
    .first<{ found: number }>();
  return exists === null ? undefined : found;
}

/* ------------------------------------------------------------------- the files */

const LIVE_PUBLICATION = `EXISTS (SELECT 1 FROM artifact_publications a
  JOIN event_content published ON published.event_id = a.event_id AND published.redacted_at IS NULL
  JOIN event_content source ON source.event_id = a.evidence_event_id AND source.redacted_at IS NULL
  WHERE a.sha256 = ?1)`;
/** A private file has more users: saved drafts, and an upload of somebody else. */
const PRIVATE_USE = `(${LIVE_PUBLICATION}
  OR EXISTS (SELECT 1 FROM artifact_uploads u WHERE u.sha256 = ?1 AND u.state = 'verified'
    AND NOT EXISTS (SELECT 1 FROM artifact_publications a WHERE a.upload_id = u.upload_id))
  OR ${["workshop_objects", "workshop_revisions", "reviews", "evidence", "dead_ends", "syntheses"]
    .map((table) => `EXISTS (SELECT 1 FROM ${table} WHERE cas_hash IN (?1, 'sha256:' || ?1))`)
    .join(" OR ")})`;

/** Delete the files that removals left behind. R2 has no part in the D1 transaction,
 * so this runs after it, and again until every file is settled. */
export async function settleRemovedFiles(
  db: D1Database,
  stores: RemovalStores,
  removalId?: string,
): Promise<{ readonly deleted: number; readonly stillUsed: number; readonly pending: number }> {
  const rows = checkedD1Rows(
    await db
      .prepare(
        `SELECT removal_id, store, sha256 FROM content_redaction_files
          WHERE state = 'pending' AND (?1 IS NULL OR removal_id = ?1)
          ORDER BY removal_id, store, sha256 LIMIT 200`,
      )
      .bind(removalId ?? null)
      .all<{ removal_id: string; store: "private" | "public"; sha256: string }>(),
    "CONTENT_REMOVAL_FILES_UNAVAILABLE",
  );
  const count = { deleted: 0, stillUsed: 0, pending: 0 };
  for (const { removal_id, store, sha256 } of rows) {
    try {
      const use = store === "public" ? LIVE_PUBLICATION : PRIVATE_USE;
      const used = await db.prepare(`SELECT ${use} AS used`).bind(sha256).first<{ used: number }>();
      if (used === null) throw new Error("CONTENT_REMOVAL_FILES_UNAVAILABLE");
      if (used.used === 0) {
        const bucket = stores[store];
        const key = store === "public" ? publicArtifactKey(sha256) : casKeyForHash(sha256);
        if (bucket === undefined) throw new Error("CONTENT_REMOVAL_STORE_UNBOUND");
        await bucket.delete(key);
        if ((await bucket.head(key)) !== null) throw new Error("CONTENT_REMOVAL_FILE_REMAINS");
      }
      await db
        .prepare(
          `UPDATE content_redaction_files SET state = ?
            WHERE removal_id = ? AND store = ? AND sha256 = ? AND state = 'pending'`,
        )
        .bind(used.used === 0 ? "deleted" : "still-used", removal_id, store, sha256)
        .run();
      if (used.used === 0) count.deleted += 1;
      else count.stillUsed += 1;
    } catch {
      // The row stays pending: the answer says so and the scheduled job tries again.
      count.pending += 1;
    }
  }
  return count;
}

/* ----------------------------------------------------------------- the command */

async function sha256(value: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** The answer, always read back from what the transaction recorded. */
async function removalAnswer(
  db: D1Database,
  removalId: string,
): Promise<AdminContentRemovalResponse> {
  const [head, events, rows, files] = checkedD1Batch(
    await db.batch<Record<string, unknown>>([
      db.prepare("SELECT * FROM content_removals WHERE removal_id = ?").bind(removalId),
      db
        .prepare(
          `SELECT e.id AS event_id, e.seq, e.type, e.payload_sha256 FROM content_redactions r
             JOIN events e ON e.id = r.event_id WHERE r.removal_id = ? ORDER BY e.seq`,
        )
        .bind(removalId),
      db
        .prepare(
          `SELECT table_name, row_key, outcome, target_id FROM content_redaction_rows
            WHERE removal_id = ? ORDER BY table_name, row_key`,
        )
        .bind(removalId),
      db
        .prepare(
          `SELECT store, sha256, state AS outcome FROM content_redaction_files
            WHERE removal_id = ? ORDER BY store, sha256`,
        )
        .bind(removalId),
    ]),
    4,
  );
  const removal = head?.results[0];
  if (removal === undefined || removal.sealed_at === null)
    throw new Error("CONTENT_REMOVAL_RECORD_INCOMPLETE");
  const named = (rows?.results ?? []) as {
    table_name: string;
    row_key: string;
    outcome: string;
    target_id: string | null;
  }[];
  const cleared = named.filter(({ outcome }) => outcome === "cleared");
  return AdminContentRemovalResponseSchema.parse({
    ok: true,
    removal_id: removal.removal_id,
    audit_event_id: removal.audit_event_id,
    target_kind: removal.target_kind,
    target_id: removal.target_id,
    category: removal.category,
    applied_at: removal.created_at,
    events: events?.results,
    cleared: cleared
      .slice(0, CONTENT_REMOVAL_MAX_ROWS)
      .map(({ table_name, row_key }) => ({ table: table_name, key: row_key })),
    cleared_total: cleared.length,
    still_quoted: named
      .filter(({ outcome }) => outcome === "quoted")
      .map(({ table_name, row_key, target_id }) => ({
        table: table_name,
        key: row_key,
        ...(target_id === null ? {} : { target_id }),
      })),
    files: files?.results,
    incomplete: JSON.parse(String(removal.incomplete_json)),
    not_covered: [...CONTENT_REMOVAL_NOT_COVERED],
  });
}

const success = (body: AdminContentRemovalResponse) =>
  new Response(JSON.stringify(body), {
    headers: { ...headers, "content-type": "application/json; charset=utf-8" },
  });

export async function operatorContentRemoval(
  db: D1Database,
  operatorId: string,
  signed: AdminContentRemovalRequest,
  idempotencyKey: string,
  stores: RemovalStores,
  requestId: string | null = null,
): Promise<Response> {
  const startedAt = performance.now();
  const { step_up_authenticated_at: signedInAt, ...request } = signed;
  const stale = operatorSignInRefusal(signedInAt);
  if (stale !== undefined) return stale;
  const keyHash = await sha256(idempotencyKey);
  const requestDigest = await sha256(canonicalJson({ operation: "content-removal", request }));

  const replay = async (): Promise<Response | undefined> => {
    const saved = await db
      .prepare(
        `SELECT removal_id, request_digest FROM content_removals
          WHERE operator_id = ? AND idempotency_key_hash = ?`,
      )
      .bind(operatorId, keyHash)
      .first<{ removal_id: string; request_digest: string }>();
    if (saved === null) return undefined;
    if (saved.request_digest !== requestDigest) return operatorReplayConflict();
    await settleRemovedFiles(db, stores, saved.removal_id);
    return success(await removalAnswer(db, saved.removal_id));
  };
  const previous = await replay();
  if (previous !== undefined) return previous;

  const target = parseContentRemovalTarget(request.target_kind, request.target_id);
  if (target === undefined) return notFound();
  for (let attempt = 1; ; attempt += 1) {
    const scope = await targetEvents(db, target);
    if (scope === undefined) return notFound();
    const events = await readRemovalEvents(db, scope.condition, scope.bindings);
    if (events.length === 0)
      return stateConflict(
        "This object holds no text any more: it was removed before, or it never had one.",
        "Open the public page. If text is still there, it belongs to another object: name that one.",
      );
    if (events.length > CONTENT_REMOVAL_MAX_EVENTS)
      return stateConflict(
        `This object has more than ${CONTENT_REMOVAL_MAX_EVENTS} texts, too many for one transaction.`,
        "Remove it version by version: add @version to the id, or name single events as P-…/#number.",
      );
    try {
      const removed = await removeOnce(db, operatorId, request, events, {
        keyHash,
        requestDigest,
        signedInAt,
        stores,
      });
      if (removed === "reason-repeats-text") return reasonRepeatsText();
      const answer = await replay();
      if (answer === undefined) throw new Error("CONTENT_REMOVAL_RECORD_MISSING");
      console.info(
        JSON.stringify({
          facility: "OPS.2a",
          stage: "operator-content-removal",
          ...removed,
          operator_id: operatorId,
          target_kind: request.target_kind,
          target_id: request.target_id,
          category: request.category,
          request_id: requestId,
          duration_ms: Math.round(performance.now() - startedAt),
        }),
      );
      return answer;
    } catch (error) {
      // Covers a lost answer and a second request with the same key.
      const committed = await replay();
      if (committed !== undefined) return committed;
      if (error instanceof ContentRemovalError && error.code === "TOO_LARGE")
        return stateConflict(
          "The text stands in more places than one transaction can clear.",
          "Remove it version by version: add @version to the id, or name single events as P-…/#number.",
        );
      // Somebody wrote in between. Search again, on the new state.
      const lost =
        removalChangedMeanwhile(error) || /UNIQUE constraint failed/i.test(String(error));
      if (!lost) throw error;
      if (attempt === ATTEMPTS)
        return stateConflict(
          "The object changed while its text was being removed, more than once.",
          "Send the same request again. If it keeps changing, hide the problem first, then remove the text.",
        );
    }
  }
}

/** What the log says about a removal: names, digests and numbers, never a text. */
type RemovalState = Awaited<ReturnType<typeof removalStateDigests>>;
interface RemovalLog {
  readonly removal_id: string;
  readonly audit_event_id: string;
  readonly state_digest_before: string;
  readonly state_digest_after: string;
  /** Each event with the digest of the content it had. The digest stays public. */
  readonly content: readonly { readonly event_id: string; readonly content_digest: string }[];
  readonly before: RemovalState;
  /** Null when the state could not be read again. The removal is done all the same. */
  readonly after: RemovalState | null;
  readonly events: number;
  readonly cleared: number;
  readonly still_quoted: number;
  readonly files: number;
  readonly incomplete: RemovalPlan["incomplete"];
}

async function removeOnce(
  db: D1Database,
  operatorId: string,
  request: Omit<AdminContentRemovalRequest, "step_up_authenticated_at">,
  events: readonly RemovalEvent[],
  command: {
    readonly keyHash: string;
    readonly requestDigest: string;
    readonly signedInAt: number;
    readonly stores: RemovalStores;
  },
): Promise<RemovalLog | "reason-repeats-text"> {
  const plan = await planContentRemoval(db, events, { bucket: command.stores.private });
  if (repeatsRemovedText(request.reason, plan)) return "reason-repeats-text";
  await storeRewrittenBodies(plan, command.stores.private);
  const createdAt = new Date().toISOString();
  const header: RemovalHeader = {
    removalId: mintModerationId("CR"),
    operatorId,
    targetKind: request.target_kind,
    targetId: request.target_id,
    category: request.category,
    auditEventId: mintModerationId("OA"),
    idempotencyKeyHash: command.keyHash,
    requestDigest: command.requestDigest,
    stepUpAuthenticatedAt: command.signedInAt,
    createdAt,
  };
  const removedTexts = await removedTextDigests(plan.texts, plan.mainTexts);
  const control = await createRetentionControlRecord({
    action: "remove-content",
    targetId: header.removalId,
    targetType: "content_removal",
    issuedAt: createdAt,
    payload: contentRemovalSnapshotOf(header, plan, removedTexts),
  });
  const content = events.map(({ id, payloadSha256 }) => ({
    event_id: id,
    content_digest: payloadSha256,
  }));
  const state = await removalStateDigests(db, plan);
  const before = await sha256(canonicalJson({ content, ...state }));
  const statements = contentRemovalStatements(db, plan, header, removedTexts, [
    operatorAuditStatement(db, {
      eventId: header.auditEventId,
      operatorId,
      action: "content.remove",
      targetId: request.target_id,
      reason: request.reason,
      before,
      after: control.controlDigest,
      createdAt,
    }),
    moderationLogStatement(db, {
      action: "text-removed",
      category: request.category,
      subject: request.target_kind === "problem" ? "problem" : "ledger-object",
      problemId: plan.problemId,
      createdAt,
    }),
    deletionJournalStatement(db, control),
  ]);
  checkedD1Batch(await db.batch(statements), statements.length, "CONTENT_REMOVAL_STORAGE_FAILED");
  return {
    removal_id: header.removalId,
    audit_event_id: header.auditEventId,
    state_digest_before: before,
    state_digest_after: control.controlDigest,
    content,
    before: state,
    after: await removalStateDigests(db, plan).catch(() => null),
    events: plan.events.length,
    cleared: plan.cleared.length,
    still_quoted: plan.quoted.length,
    files: plan.files.length,
    incomplete: plan.incomplete,
  };
}
