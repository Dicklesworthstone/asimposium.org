import type { D1Database } from "@cloudflare/workers-types";
import {
  putPublicArtifact,
  readPublicationBytes,
  verifyPublicArtifact,
} from "./artifact-publication-bytes.ts";
import {
  livePublicationPin,
  PUBLICATION_LEASE_MS,
  PUBLICATION_LIVE_PIN_SQL,
  type PublicationDrainerOptions,
  type PublicationPin,
  publicationPinBindings,
  releaseReceiptValid,
} from "./artifact-publication-outbox.ts";
import {
  ArtifactPublicationError,
  PUBLICATION_JOIN,
  type PublicationJob,
  readPublicationJob,
} from "./artifact-publication-store.ts";

export const PUBLICATION_AUDIT_INTERVAL_MS = 86_400_000;
export const PUBLICATION_AUDIT_RETRY_MS = 300_000;
export const PUBLICATION_AUDIT_LIMIT = 4;
export const PUBLICATION_REPAIR_BINDING_LIMIT = 4;
export type PublicationReconcileOptions = Omit<PublicationDrainerOptions, "screen">;
type Failure =
  | "missing"
  | "corrupt"
  | "storage-unavailable"
  | "source-unavailable"
  | "release-unavailable"
  | "private-unavailable";
type Outcome = "available" | "repaired" | "unavailable" | "lost" | "idle";

async function currentPin(db: D1Database, job: PublicationJob) {
  try {
    return await livePublicationPin(db, job);
  } catch (error) {
    if (error instanceof ArtifactPublicationError) return null;
    throw error;
  }
}

/** Reconcile one already-delivered binding. This cannot create publication
 * consent, call a classifier, overwrite a conflicting key, delete shared CAS,
 * or change the original publication event, release receipt or delivery cursor. */
export async function reconcilePublishedArtifact(
  options: PublicationReconcileOptions,
  id: string,
): Promise<Outcome> {
  if (
    options.privateBucket === options.publicBucket ||
    !["https://artifacts.asimposium.org", "https://artifacts-staging.asimposium.org"].includes(
      options.artifactOrigin,
    )
  )
    throw new Error("ARTIFACT_PUBLICATION_BINDINGS_INVALID");
  const { db } = options;
  const clock = options.clock ?? Date.now;
  let job = await readPublicationJob(db, id);
  if (!job || job.state !== "published" || job.artifact_origin !== options.artifactOrigin)
    return "idle";
  const token = crypto.randomUUID().replaceAll("-", "");
  const now = clock();
  const claimed = await db
    .prepare(`UPDATE artifact_publication_availability SET lease_token = ?, lease_until = ?
      WHERE artifact_origin = ? AND sha256 = ? AND next_check_at <= ?
        AND (lease_until IS NULL OR lease_until <= ?)`)
    .bind(token, now + PUBLICATION_LEASE_MS, job.artifact_origin, job.sha256, now, now)
    .run();
  if (!claimed.success) throw new Error("ARTIFACT_PUBLICATION_AUDIT_UNAVAILABLE");
  if ((claimed.meta.changes ?? 0) !== 1) return "idle";
  const leased = await db
    .prepare(`SELECT binding_after FROM artifact_publication_availability
      WHERE artifact_origin = ? AND sha256 = ? AND lease_token = ?`)
    .bind(job.artifact_origin, job.sha256, token)
    .first<{ binding_after: string }>();
  if (!leased) return "lost";
  let bindingAfter = leased.binding_after;

  async function record(
    failure: Failure | null,
    finish: boolean,
    pin?: PublicationPin,
  ): Promise<boolean> {
    const checkedAt = clock();
    // A state change also advances the poll generation via migration 0183.
    // D1 counts that trigger write in meta.changes. Only the guarded row
    // itself can establish that this auditor still held the lease.
    const result = await db
      .prepare(`UPDATE artifact_publication_availability
        SET state = ?, failure_code = ?, checked_at = ?, next_check_at = ?, binding_after = ?,
          lease_token = ${finish ? "NULL" : "lease_token"},
          lease_until = ${finish ? "NULL" : "lease_until"}
        WHERE artifact_origin = ? AND sha256 = ? AND lease_token = ? AND lease_until > ?
          ${pin === undefined ? "" : `AND ${PUBLICATION_LIVE_PIN_SQL}`}
        RETURNING 1 AS recorded`)
      .bind(
        failure === null ? "available" : "unavailable",
        failure,
        checkedAt,
        checkedAt + (failure === null ? PUBLICATION_AUDIT_INTERVAL_MS : PUBLICATION_AUDIT_RETRY_MS),
        bindingAfter,
        options.artifactOrigin,
        job!.sha256,
        token,
        checkedAt,
        ...(pin === undefined ? [] : publicationPinBindings(job!, pin)),
      )
      .first<{ recorded: number }>();
    if (result === null) return false;
    if (result.recorded !== 1) throw new Error("ARTIFACT_PUBLICATION_AUDIT_UNAVAILABLE");
    return true;
  }
  const unavailable = async (reason: Failure): Promise<Outcome> =>
    (await record(reason, true)) ? "unavailable" : "lost";

  const observed = await verifyPublicArtifact(options.publicBucket, job);
  if (observed === "available") return (await record(null, true)) ? "available" : "lost";

  // Stop advertising the failed copy before trying recovery. A timed-out GET
  // is not a missing object; an existing corrupt object is never clobbered.
  const failure = observed === "unavailable" ? "storage-unavailable" : observed;
  if (observed !== "missing") return unavailable(failure);
  if (!(await record("missing", false))) return "lost";
  // Shared bytes may have several public bindings. Examine only a bounded
  // page, remembering the last examined binding across retries. An unavailable
  // old source cannot permanently block another lawful current binding.
  const candidates = async (after: string) => {
    const rows = await db
      .prepare(`${PUBLICATION_JOIN} WHERE b.artifact_origin = ? AND b.sha256 = ?
        AND j.state = 'published' AND b.publication_id > ?
        ORDER BY b.publication_id LIMIT ${PUBLICATION_REPAIR_BINDING_LIMIT}`)
      .bind(options.artifactOrigin, job!.sha256, after)
      .all<PublicationJob>();
    if (!rows.success) throw new Error("ARTIFACT_PUBLICATION_AUDIT_UNAVAILABLE");
    return rows.results;
  };
  let rows = await candidates(bindingAfter);
  if (rows.length === 0 && bindingAfter !== "") rows = await candidates("");
  let pin: PublicationPin | null = null;
  let refusal: Failure = "release-unavailable";
  for (const candidate of rows) {
    bindingAfter = candidate.publication_id;
    if (!(await releaseReceiptValid(db, candidate))) continue;
    refusal = "source-unavailable";
    pin = await currentPin(db, candidate);
    if (pin) {
      job = candidate;
      break;
    }
  }
  if (!pin) return unavailable(refusal);
  let content: Awaited<ReturnType<typeof readPublicationBytes>>;
  try {
    content = await readPublicationBytes(options.privateBucket, job);
  } catch {
    return unavailable("private-unavailable");
  }
  if (
    content.screeningSha256 !== job.screening_sha256 ||
    content.artifact.contentType !== job.content_type
  )
    return unavailable("private-unavailable");
  pin = await currentPin(db, job);
  if (!pin) return unavailable("source-unavailable");
  // Hashing/storage waits may outlive a source control or this worker's lease.
  // Pin current source bytes and lease ownership again immediately before PUT.
  const admittedAt = clock();
  const admitted = await db
    .prepare(`UPDATE artifact_publication_availability SET lease_until = ?
      WHERE artifact_origin = ? AND sha256 = ? AND lease_token = ? AND lease_until > ?
        AND ${PUBLICATION_LIVE_PIN_SQL}`)
    .bind(
      admittedAt + PUBLICATION_LEASE_MS,
      options.artifactOrigin,
      job.sha256,
      token,
      admittedAt,
      ...publicationPinBindings(job, pin),
    )
    .run();
  if (!admitted.success) throw new Error("ARTIFACT_PUBLICATION_AUDIT_UNAVAILABLE");
  if ((admitted.meta.changes ?? 0) !== 1) return unavailable("source-unavailable");
  try {
    // Conditional create-only PUT also settles a lost successful acknowledgment.
    // Another writer's conflicting object can never be replaced by this call.
    await putPublicArtifact(options.publicBucket, content);
  } catch {
    return unavailable("storage-unavailable");
  }
  return (await record(null, true, pin)) ? "repaired" : "lost";
}

/** Fair bounded inventory walk, independent of the delivery queue. Failures
 * move into backoff so a damaged early publication cannot starve later files.
 * Selection is by durable due time, never an unbounded bucket listing. The
 * anchor references append-only publication/job history, so a valid inventory
 * row cannot outlive its already-published anchor, even after source erasure. */
export async function reconcilePublishedArtifacts(
  options: PublicationReconcileOptions,
  limit = PUBLICATION_AUDIT_LIMIT,
) {
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 16)
    throw new Error("ARTIFACT_PUBLICATION_AUDIT_LIMIT_INVALID");
  const now = (options.clock ?? Date.now)();
  const rows = await options.db
    .prepare(`SELECT a.anchor_publication_id AS publication_id FROM artifact_publication_availability a
      WHERE a.artifact_origin = ? AND a.next_check_at <= ?
        AND (a.lease_until IS NULL OR a.lease_until <= ?)
      ORDER BY a.next_check_at,a.sha256 LIMIT ?`)
    .bind(options.artifactOrigin, now, now, limit)
    .all<{ publication_id: string }>();
  if (!rows.success) throw new Error("ARTIFACT_PUBLICATION_AUDIT_UNAVAILABLE");
  const counts = { available: 0, repaired: 0, unavailable: 0, lost: 0, idle: 0, failed: 0 };
  for (const row of rows.results) {
    try {
      counts[await reconcilePublishedArtifact(options, row.publication_id)]++;
    } catch {
      counts.failed++;
    }
  }
  return counts;
}
