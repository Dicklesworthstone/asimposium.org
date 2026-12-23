import type { ExecutionContext, ScheduledController } from "@cloudflare/workers-types";
import { createApp } from "./app";
import { type ProblemNeedsOptions, refreshProblemNeeds } from "./discovery/problem-needs";
import { reconcileTransactionalEmailOutbox } from "./email/transactional-email";
import type { Env } from "./env";
import { deliverHeraldRooms, deliverWorkshopRooms } from "./herald/outbox";
import { publicCursorCache } from "./herald/public-cursor-cache";
import { HeraldRoom } from "./herald/room";
import { heraldSseFetch } from "./herald/room-sse";
import {
  type HeraldRuntimeEnv,
  heraldRoomFetch,
  isWorkshopRoomStream,
  scheduleHeraldDelivery,
} from "./herald/runtime";
import { publicWatchFetch } from "./http/public-watch-cors";
import { deliverDispositionChanges } from "./inbox/disposition-change";
import { deliverInboxEvents } from "./inbox/event-delivery";
import {
  artifactPublicationFetch,
  reconcileArtifactAvailability,
  reconcileArtifactPublications,
} from "./krater/artifact-publication-runtime";
import { artifactFetch } from "./krater/artifact-runtime";
import { reconcileArtifactStaging } from "./krater/artifact-staging-retention";
import { runScheduledBackup } from "./krater/backup-scheduler";
import { signPendingCheckpoints } from "./krater/checkpoint-signing.ts";
import { runDatabaseBackup } from "./krater/database-backup.ts";
import { KraterOutboxDrainer, requestKraterOutbox } from "./krater/outbox-do";
import { expireSecurityRecords, publishDeletionJournal } from "./krater/retention.ts";
import { settleRemovedFiles } from "./moderation/content-removal.ts";
import type { BackupObservation } from "./observability/telemetry.ts";
import { markDormantProblems } from "./problems/dormancy";
import { expireIdleSessions } from "./sessions/idle";
import { warnExpiringLeases } from "./sessions/lease-warnings";

/**
 * The Worker entrypoint: `a.asimposium.org`.
 *
 * The app is built once at module scope so route construction is not paid per
 * request, and the handler is a thin, typed adapter over it.
 */
const app = createApp();

async function refreshDirectoryNeeds(env: HeraldRuntimeEnv, options: ProblemNeedsOptions) {
  const result = await refreshProblemNeeds(env.DB, options);
  if (result.published > 0) await publicCursorCache.invalidate(env);
  return result;
}

export default {
  async fetch(request: Request, env: HeraldRuntimeEnv, ctx: ExecutionContext): Promise<Response> {
    // Preserve the provider's 101/WebSocket capability outside ordinary CORS
    // response reconstruction. Internal room nudges never enter this gateway.
    try {
      const response = await heraldRoomFetch(request, env, () =>
        publicWatchFetch(request, () =>
          heraldSseFetch(request, env, () =>
            publicCursorCache.fetch(request, env, (readRequest) =>
              artifactPublicationFetch(readRequest, env, () =>
                artifactFetch(
                  readRequest,
                  env,
                  () => app.fetch(readRequest, env, ctx),
                  Date.now,
                  (task) => ctx.waitUntil(task),
                ),
              ),
            ),
          ),
        ),
      );
      scheduleHeraldDelivery(request, response, env, ctx);
      if (
        response.ok &&
        !["GET", "HEAD", "OPTIONS"].includes(request.method) &&
        !isWorkshopRoomStream(request)
      ) {
        try {
          ctx.waitUntil(
            Promise.resolve()
              .then(() => refreshDirectoryNeeds(env, { maxPages: 8, deadlineMs: 20_000 }))
              .then((result) => {
                if (result.retry > 0 || result.timedOut)
                  console.warn(JSON.stringify({ stage: "problem-needs-rebuild", ...result }));
              })
              .catch(() => {
                console.warn("PROBLEM_NEEDS_REBUILD_DEFERRED");
              }),
          );
        } catch {
          // The committed inputs remain queued for read repair or the sweep.
        }
      }
      return response;
    } finally {
      // A partial batch may commit before a later member fails. Invalidation
      // is cheap and conservative; only D1 can advance the public cursor.
      if (!["GET", "HEAD", "OPTIONS"].includes(request.method) && !isWorkshopRoomStream(request)) {
        await publicCursorCache.invalidate(env);
      }
    }
  },
  async scheduled(
    _controller: ScheduledController,
    env: HeraldRuntimeEnv,
    _ctx: ExecutionContext,
  ): Promise<void> {
    // Apply 0078 before enabling HERALD_ROOMS. Each consumer runs even if
    // another is down; all outcomes are observed before reporting failure.
    const tickStarted = Date.now();
    const checkpointTask = Promise.resolve().then(() =>
      signPendingCheckpoints(env.DB, env.CHECKPOINT_SIGNING_KEY),
    );
    const [
      sessions,
      outbox,
      inbox,
      artifacts,
      artifactAvailability,
      herald,
      checkpoints,
      journal,
      security,
      leases,
      dispositions,
      backups,
      dormancy,
      artifactStaging,
      databaseBackup,
      transactionalEmail,
      workshopHerald,
      problemNeeds,
      queueObservation,
      removedFiles,
    ] = await Promise.allSettled([
      Promise.resolve().then(() => expireIdleSessions(env.DB)),
      Promise.resolve().then(() => requestKraterOutbox(env, "/nudge")),
      Promise.resolve().then(() => deliverInboxEvents(env.DB)),
      Promise.resolve().then(() => reconcileArtifactPublications(env)),
      Promise.resolve().then(() => reconcileArtifactAvailability(env)),
      Promise.resolve().then(() => deliverHeraldRooms(env.DB, env.HERALD_ROOMS)),
      checkpointTask,
      // A point-in-time D1 restore rolls deletion_journal back; the signed R2
      // copy is what a restore replays so deleted data is not resurrected.
      Promise.resolve().then(() =>
        publishDeletionJournal(env.DB, env.ARTIFACTS, env.CHECKPOINT_SIGNING_KEY),
      ),
      // Retention teeth: expired nonces, device codes, stale lookup attempts
      // and dead proposals are minimized on schedule (never ledger history).
      Promise.resolve().then(() => expireSecurityRecords(env.DB)),
      // Private heads-up to a lease holder before the lease lapses.
      Promise.resolve().then(() => warnExpiringLeases(env.DB)),
      // Private notice when a claim's computed disposition moves.
      Promise.resolve().then(() => deliverDispositionChanges(env.DB)),
      // Sign first; a missing terminal signature retains a pinned pending
      // prefix. Each tick advances at most one bounded, privately stored archive.
      checkpointTask.then(() => runScheduledBackup(env)),
      // Only public scientific increments keep a problem active. The sweep
      // records each automatic transition in the same ledger as its work.
      Promise.resolve().then(() => markDormantProblems(env.DB)),
      // Abandoned uploads and failed completion cleanup retain only known
      // private staging keys; shared CAS and public delivery are never swept.
      Promise.resolve().then(() =>
        reconcileArtifactStaging(env.DB, env.ARTIFACTS, Date.now, undefined, (task) =>
          _ctx.waitUntil(task),
        ),
      ),
      Promise.resolve().then(() => runDatabaseBackup(env)),
      // OPS.7 minimal four-class transactional email outbox drain (no-op unless
      // RESEND_API_KEY + EMAIL_FROM_ADDRESS + AGORA_ORIGIN are configured; outage
      // never blocks ledger, enrollment, or backup crons).
      Promise.resolve().then(() => reconcileTransactionalEmailOutbox(env)),
      Promise.resolve().then(() => deliverWorkshopRooms(env.DB, env.HERALD_ROOMS)),
      Promise.resolve().then(() => refreshDirectoryNeeds(env, { maxPages: 64 })),
      Promise.resolve().then(() => requestKraterOutbox(env, "/observe", 5_000)),
      // Files of a removed text that R2 did not let go of when the operator asked.
      Promise.resolve().then(() =>
        settleRemovedFiles(env.DB, { private: env.ARTIFACTS, public: env.PUBLIC_ARTIFACTS }),
      ),
    ]);
    if (queueObservation.status === "rejected" || !queueObservation.value.ok) {
      console.warn("KRATER_QUEUE_OBSERVATION_UNAVAILABLE");
    }
    // Only normalized outcomes cross the binding. A failed backup must still
    // fail the cron even when alert delivery itself is unavailable.
    // A night is complete when its files are copied too, which can take several ticks.
    const nearLimits =
      databaseBackup.status === "fulfilled" && "near_limits" in databaseBackup.value
        ? databaseBackup.value.near_limits
        : null;
    const backupObservation: BackupObservation = {
      observed_at_ms: tickStarted,
      ledger:
        backups.status === "rejected" ||
        (backups.value.enabled &&
          (backups.value.totalFailed > 0 || backups.value.status === "incomplete"))
          ? "failed"
          : backups.value.status === "complete"
            ? "complete"
            : "unknown",
      database:
        databaseBackup.status === "rejected"
          ? "failed"
          : "cas_total" in databaseBackup.value &&
              databaseBackup.value.cas_objects === databaseBackup.value.cas_total
            ? "complete"
            : "unknown",
      journal:
        journal.status === "rejected" ? "failed" : journal.value.enabled ? "complete" : "unknown",
      limits_near: nearLimits === null ? null : nearLimits.length,
    };
    if (
      backupObservation.ledger !== "unknown" ||
      backupObservation.database !== "unknown" ||
      backupObservation.journal !== "unknown" ||
      nearLimits !== null
    ) {
      const response = await requestKraterOutbox(env, backupObservation, 5_000).catch(() => null);
      if (!response?.ok) console.warn("KRATER_BACKUP_OBSERVATION_UNAVAILABLE");
    }
    if (inbox.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "inbox-event-delivery", ...inbox.value }));
    }
    if (artifacts.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "artifact-publication-delivery", ...artifacts.value }));
    }
    if (artifactAvailability.status === "fulfilled") {
      console.info(
        JSON.stringify({
          stage: "artifact-publication-availability",
          ...artifactAvailability.value,
        }),
      );
    }
    if (artifactStaging.status === "fulfilled") {
      console.info(
        JSON.stringify({ stage: "artifact-staging-retention", ...artifactStaging.value }),
      );
    }
    if (checkpoints.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "checkpoint-signing", ...checkpoints.value }));
    }
    if (journal.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "deletion-journal-publication", ...journal.value }));
    }
    if (herald.status === "fulfilled" && herald.value.enabled) {
      console.info(JSON.stringify({ stage: "herald-room-delivery", ...herald.value }));
    }
    if (workshopHerald.status === "fulfilled" && workshopHerald.value.enabled) {
      console.info(JSON.stringify({ stage: "herald-workshop-delivery", ...workshopHerald.value }));
    }
    if (problemNeeds.status === "fulfilled" && problemNeeds.value.enabled) {
      console.info(JSON.stringify({ stage: "problem-needs-rebuild", ...problemNeeds.value }));
    }
    if (leases.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "lease-expiry-warnings", ...leases.value }));
    }
    if (dormancy.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "problem-dormancy-sweep", ...dormancy.value }));
    }
    if (transactionalEmail.status === "fulfilled" && transactionalEmail.value.enabled) {
      console.info(
        JSON.stringify({ stage: "transactional-email-outbox", ...transactionalEmail.value }),
      );
    } else if (transactionalEmail.status === "rejected") {
      // OPS.7 degradation contract: provider outage never fails the scheduled worker.
      console.error(JSON.stringify({ stage: "transactional-email-outbox", status: "degraded" }));
    }
    if (backups.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "nightly-ledger-backup", ...backups.value }));
    } else {
      const code =
        backups.reason instanceof Error && /^BACKUP_[A-Z_]+$/.test(backups.reason.message)
          ? backups.reason.message
          : "BACKUP_SCHEDULED_FAILED";
      console.error(JSON.stringify({ stage: "nightly-ledger-backup", status: "failed", code }));
    }
    if (databaseBackup.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "nightly-database-backup", ...databaseBackup.value }));
    } else {
      const code =
        databaseBackup.reason instanceof Error &&
        /^DATABASE_(?:BACKUP|CAS)_[A-Z_]+$/.test(databaseBackup.reason.message)
          ? databaseBackup.reason.message
          : "DATABASE_BACKUP_FAILED";
      console.error(JSON.stringify({ stage: "nightly-database-backup", status: "failed", code }));
    }
    if (sessions.status === "rejected") throw new Error("SESSION_IDLE_SWEEP_FAILED");
    if (leases.status === "rejected") throw new Error("LEASE_EXPIRY_WARNING_FAILED");
    if (dormancy.status === "rejected" || dormancy.value.failed > 0) {
      throw new Error("PROBLEM_DORMANCY_SWEEP_FAILED");
    }
    if (dispositions.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "disposition-change-delivery", ...dispositions.value }));
    }
    if (dispositions.status === "rejected" || dispositions.value.failed > 0) {
      throw new Error("DISPOSITION_CHANGE_DELIVERY_FAILED");
    }
    if (outbox.status === "rejected" || !outbox.value.ok) {
      throw new Error("KRATER_OUTBOX_SCHEDULED_RECONCILE_FAILED");
    }
    if (inbox.status === "rejected" || inbox.value.failed > 0) {
      throw new Error("INBOX_EVENT_DELIVERY_FAILED");
    }
    if (checkpoints.status === "rejected") throw new Error("CHECKPOINT_SIGNING_FAILED");
    if (databaseBackup.status === "rejected") throw new Error("DATABASE_BACKUP_FAILED");
    if (journal.status === "rejected") throw new Error("DELETION_JOURNAL_PUBLICATION_FAILED");
    if (security.status === "fulfilled") {
      console.info(JSON.stringify({ stage: "security-record-expiry", ...security.value }));
    } else {
      throw new Error("SECURITY_RECORD_EXPIRY_FAILED");
    }
    if (artifacts.status === "rejected" || artifacts.value.retry > 0 || artifacts.value.lost > 0) {
      throw new Error("ARTIFACT_PUBLICATION_DELIVERY_INCOMPLETE");
    }
    if (
      artifactAvailability.status === "rejected" ||
      artifactAvailability.value.failed > 0 ||
      artifactAvailability.value.lost > 0
    ) {
      throw new Error("ARTIFACT_PUBLICATION_AUDIT_INCOMPLETE");
    }
    if (
      artifactStaging.status === "rejected" ||
      artifactStaging.value.failed > 0 ||
      artifactStaging.value.pending > 0
    ) {
      throw new Error("ARTIFACT_STAGING_RETENTION_INCOMPLETE");
    }
    if (removedFiles.status === "rejected" || removedFiles.value.pending > 0) {
      throw new Error("CONTENT_REMOVAL_FILES_PENDING");
    }
    if (herald.status === "rejected" || herald.value.retry > 0) {
      throw new Error("HERALD_ROOM_DELIVERY_INCOMPLETE");
    }
    if (workshopHerald.status === "rejected" || workshopHerald.value.retry > 0) {
      throw new Error("HERALD_WORKSHOP_DELIVERY_INCOMPLETE");
    }
    if (
      problemNeeds.status === "rejected" ||
      problemNeeds.value.retry > 0 ||
      problemNeeds.value.timedOut
    ) {
      throw new Error("PROBLEM_NEEDS_REBUILD_INCOMPLETE");
    }
    if (
      backups.status === "rejected" ||
      (backups.value.enabled && (backups.value.failed > 0 || backups.value.status === "incomplete"))
    ) {
      throw new Error("BACKUP_SCHEDULED_FAILED");
    }
  },
};

export type { Env };
export { createApp, HeraldRoom, KraterOutboxDrainer };
