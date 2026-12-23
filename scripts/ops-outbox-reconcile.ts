#!/usr/bin/env bun
/**
 * Operator reconciliation & observability inspection tool for Krater's
 * transactional outbox (Fable §10.2, §13.3; bead cn2n).
 *
 * Consumes ZERO secrets. Defaults to --dry-run (read-only).
 * Usage:
 *   bun scripts/ops-outbox-reconcile.ts --sqlite <path-to-d1-sqlite> [--dry-run] [--json]
 */

import { Database } from "bun:sqlite";
import { existsSync } from "node:fs";
import { OUTBOX_LAUNCH_KINDS } from "../apps/wire/src/krater/outbox-consumers.ts";
import {
  type OldestPendingAgeAlert,
  type OldestPendingAgeStatus,
  OUTBOX_OLDEST_PENDING_AGE_ALERT_THRESHOLD_MS,
  oldestPendingAge,
  oldestPendingAgeAlert,
  pendingRoomAge,
  QUEUE_SNAPSHOT_SQL,
  type QueueSnapshot,
} from "../apps/wire/src/krater/outbox-do.ts";
import { PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL } from "../apps/wire/src/krater/public-content.ts";

interface QueueReport {
  readonly pending: number;
  readonly oldest_pending_age_ms: number | null;
  readonly oldest_pending_age_status: OldestPendingAgeStatus;
  readonly oldest_pending_age_alert: OldestPendingAgeAlert;
}

function queueReport(pending: number, age: ReturnType<typeof oldestPendingAge>): QueueReport {
  return {
    pending,
    oldest_pending_age_ms: age.ageMs,
    oldest_pending_age_status: age.status,
    oldest_pending_age_alert: oldestPendingAgeAlert(age.ageMs, age.status),
  };
}

export interface OutboxReconcileReport extends QueueReport {
  readonly mode: "dry-run";
  readonly observed_at: string;
  readonly sqlite_path: string;
  readonly rooms: { readonly public: QueueReport; readonly workshop: QueueReport };
  readonly quarantined_count: number;
  readonly by_kind_pending: Readonly<Record<string, number>>;
  readonly by_kind_quarantined: Readonly<Record<string, number>>;
  readonly oldest_pending_age_alert_threshold_ms: number;
  readonly unindexed_public_claims: number;
}

export function inspectOutboxDb(
  db: Database,
  sqlitePath: string,
  nowMs = Date.now(),
): OutboxReconcileReport {
  const nowIso = new Date(nowMs).toISOString();
  const snapshot = db.prepare(QUEUE_SNAPSHOT_SQL).get(nowIso) as QueueSnapshot | null;
  if (!snapshot) throw new Error("OUTBOX_SNAPSHOT_UNAVAILABLE");

  // Malformed kinds are themselves a quarantine reason. Group them before
  // they leave SQLite so neither arbitrary text nor object keys escape.
  const kinds = db
    .prepare(
      `SELECT CASE WHEN kind IN (${OUTBOX_LAUNCH_KINDS.map(() => "?").join(",")})
                   THEN kind ELSE 'unknown' END AS job_kind,
              quarantined_at IS NOT NULL AS quarantined, COUNT(*) AS n
         FROM outbox WHERE state = 'pending'
        GROUP BY job_kind, quarantined ORDER BY job_kind, quarantined`,
    )
    .all(...OUTBOX_LAUNCH_KINDS) as { job_kind: string; quarantined: number; n: number }[];
  const breakdown = (quarantined: 0 | 1) =>
    Object.fromEntries(
      kinds.filter((row) => row.quarantined === quarantined).map((row) => [row.job_kind, row.n]),
    );
  const byKindPending = breakdown(0);
  const byKindQuarantined = breakdown(1);
  const quarantinedTotal = Object.values(byKindQuarantined).reduce((sum, n) => sum + n, 0);

  // The index must hold the claim's current text: an outdated row does not count.
  const gap = db
    .prepare(
      `SELECT COUNT(*) AS n FROM claims
         JOIN problems p ON p.id = claims.problem_id AND p.status <> 'private-draft'
         WHERE ${PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL}
         AND NOT EXISTS (
           SELECT 1 FROM public_claim_fts f
           WHERE f.claim_id = claims.id AND f.problem_id = claims.problem_id
             AND f.statement = claims.statement
         )`,
    )
    .get() as { n: number } | null;
  if (!gap) throw new Error("OUTBOX_INDEX_GAP_UNAVAILABLE");

  return {
    mode: "dry-run",
    observed_at: nowIso,
    sqlite_path: sqlitePath,
    ...queueReport(snapshot.count, oldestPendingAge(snapshot, nowMs)),
    rooms: {
      public: queueReport(
        snapshot.public_count,
        pendingRoomAge(snapshot.first_public, snapshot.last_public, nowMs),
      ),
      workshop: queueReport(
        snapshot.workshop_count,
        pendingRoomAge(snapshot.first_workshop, snapshot.last_workshop, nowMs),
      ),
    },
    quarantined_count: quarantinedTotal,
    by_kind_pending: byKindPending,
    by_kind_quarantined: byKindQuarantined,
    oldest_pending_age_alert_threshold_ms: OUTBOX_OLDEST_PENDING_AGE_ALERT_THRESHOLD_MS,
    unindexed_public_claims: gap.n,
  };
}

export function inspectOutboxSqlite(sqlitePath: string, nowMs = Date.now()): OutboxReconcileReport {
  if (!existsSync(sqlitePath)) {
    throw new Error("SQLITE_PATH_NOT_FOUND");
  }
  const db = new Database(sqlitePath, { readonly: true });
  try {
    // Hold one read view across the age, kind and search queries.
    return db.transaction(() => inspectOutboxDb(db, sqlitePath, nowMs))();
  } finally {
    db.close();
  }
}

function parseArgs(argv: readonly string[]): {
  sqlitePath: string | null;
  help: boolean;
  unknownArg: string | null;
} {
  let sqlitePath: string | null = null;
  let help = false;
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i] ?? "";
    if (arg === "--help" || arg === "-h") help = true;
    else if (
      arg === "--sqlite" &&
      sqlitePath === null &&
      argv[i + 1] &&
      !argv[i + 1]?.startsWith("-")
    )
      sqlitePath = argv[++i] ?? null;
    else if (arg === "--dry-run" || arg === "--json") continue;
    else return { sqlitePath: null, help: false, unknownArg: arg };
  }
  return { sqlitePath, help, unknownArg: null };
}

if (import.meta.main) {
  const args = parseArgs(process.argv.slice(2));
  if (args.unknownArg !== null) {
    console.error(JSON.stringify({ error: "UNKNOWN_ARGUMENT" }));
    process.exit(2);
  }
  if (args.help || !args.sqlitePath) {
    console.log(
      JSON.stringify({
        usage: "bun scripts/ops-outbox-reconcile.ts --sqlite <path-to-d1-sqlite> [--dry-run]",
        secrets_required: false,
      }),
    );
    process.exit(args.help ? 0 : 2);
  }
  let report: OutboxReconcileReport;
  try {
    report = inspectOutboxSqlite(args.sqlitePath);
  } catch {
    console.error(JSON.stringify({ error: "OUTBOX_SNAPSHOT_UNAVAILABLE" }));
    process.exit(2);
  }
  // The operator's local path is not part of the incident record.
  const { sqlite_path: _path, ...output } = report;
  console.log(JSON.stringify(output, null, 2));
  const alerts = [report, report.rooms.public, report.rooms.workshop].map(
    (q) => q.oldest_pending_age_alert,
  );
  if (alerts.includes("degraded")) process.exit(2);
  process.exit(alerts.includes("at-or-above-threshold") ? 1 : 0);
}
