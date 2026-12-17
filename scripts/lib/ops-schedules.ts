/**
 * OPS.6 Scheduled Job Orchestrator, Cron Parser, Single-Flight Lease Engine,
 * Missed-Run Detector, Retry/Catch-Up Policy, and OPS.4 Redacted Alerting
 * (`asimposiumorg-zr9`).
 *
 * Ownership discipline:
 *  - W2.8 owns backup/export/restore/inventory primitives (`apps/wire/src/krater/*`).
 *  - W10.1 owns the Cold-Agent Gauntlet harness (`e2e/gauntlet/run.sh`).
 *  - This module owns schedule definitions, UTC cron parsing, single-flight locks,
 *    duplicate alarm suppression, missed-run detection, bounded jittered retries,
 *    wrong-environment refusal, audited operator reruns, and redacted reporting.
 *  - OG invalidation & synthesis staleness are OUTBOX CONSUMERS, never polling crons.
 */

import { execFileSync, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { ReadinessRevisionSchema, STAGING_STOA_ORIGIN } from "@asimposium/contracts";
import { containsCredentialShape } from "@asimposium/contracts/diagnostic-safety";
import {
  BACKUP_LEASE_MS,
  BACKUP_RUN_KEY,
  SCHEDULED_BACKUP_LIMITS,
  verifyLedgerBackupReport,
} from "../../apps/wire/src/krater/backup-scheduler.ts";
import { DATABASE_BACKUP_LEASE_KEY } from "../../apps/wire/src/krater/database-backup.ts";
import {
  KraterRestoreRefusedError,
  validateScratchTarget,
} from "../../apps/wire/src/krater/restore.ts";
import { readEvidenceFile } from "../build-readiness-receipt.ts";
import { readCeremonyStream } from "../ceremony-trend-check.ts";
import { containsNeverLogMaterial, redactOpsValue } from "./ops-audit.ts";

export type OpsScheduleJobId =
  | "nightly-backup"
  | "daily-artifact-inventory"
  | "weekly-staging-gauntlet"
  | "quarterly-restore-drill";

export type OpsEnvironment = "local" | "staging" | "production";

export type CatchUpPolicy = "coalesce-latest" | "skip-with-alert" | "require-operator-rerun";

export interface OpsScheduleSpec {
  readonly id: OpsScheduleJobId;
  readonly cron_utc: string;
  readonly timezone: "UTC";
  readonly allowed_environments: readonly OpsEnvironment[];
  readonly delegated_primitive: string;
  readonly lease_ttl_ms: number;
  readonly max_retries: number;
  readonly base_retry_ms: number;
  readonly max_retry_ms: number;
  readonly catch_up_policy: CatchUpPolicy;
  readonly report_retention_days: number;
  readonly requires_scratch_target: boolean;
}

/**
 * Outbox-only event-driven consumers explicitly forbidden from becoming polling crons.
 */
export const FORBIDDEN_POLLING_CRON_CONSUMERS = [
  "og-invalidation",
  "synthesis-staleness",
  "fts5-indexing",
  "embeddings-backfill-poll",
  "sponsor-notifications-poll",
] as const;

export const OPS_SCHEDULE_SPECS: Readonly<Record<OpsScheduleJobId, OpsScheduleSpec>> = {
  "nightly-backup": {
    id: "nightly-backup",
    cron_utc: "0 3 * * *",
    timezone: "UTC",
    allowed_environments: ["staging", "production"],
    delegated_primitive: `W2.8 runScheduledBackup (${BACKUP_RUN_KEY}) + runDatabaseBackup (${DATABASE_BACKUP_LEASE_KEY})`,
    lease_ttl_ms: BACKUP_LEASE_MS,
    max_retries: 3,
    base_retry_ms: 30_000,
    max_retry_ms: 300_000,
    catch_up_policy: "coalesce-latest",
    report_retention_days: 90,
    requires_scratch_target: false,
  },
  "daily-artifact-inventory": {
    id: "daily-artifact-inventory",
    cron_utc: "30 4 * * *",
    timezone: "UTC",
    allowed_environments: ["staging", "production"],
    delegated_primitive: "W2.8 listArtifactUploads + scripts/ops-artifact-inventory.ts",
    lease_ttl_ms: 10 * 60 * 1000,
    max_retries: 3,
    base_retry_ms: 15_000,
    max_retry_ms: 180_000,
    catch_up_policy: "coalesce-latest",
    report_retention_days: 180,
    requires_scratch_target: false,
  },
  "weekly-staging-gauntlet": {
    id: "weekly-staging-gauntlet",
    cron_utc: "0 6 * * 1",
    timezone: "UTC",
    allowed_environments: ["staging"],
    delegated_primitive: "W10.1 e2e/gauntlet/run.sh + R-22 scripts/ceremony-trend-check.ts",
    lease_ttl_ms: 45 * 60 * 1000,
    max_retries: 1,
    base_retry_ms: 60_000,
    max_retry_ms: 300_000,
    catch_up_policy: "skip-with-alert",
    report_retention_days: 180,
    requires_scratch_target: false,
  },
  "quarterly-restore-drill": {
    id: "quarterly-restore-drill",
    cron_utc: "0 5 1 1,4,7,10 *",
    timezone: "UTC",
    allowed_environments: ["staging"],
    delegated_primitive:
      "W2.8 validateScratchTarget + restoreProblemExport + restoreDatabaseBackup",
    lease_ttl_ms: 60 * 60 * 1000,
    max_retries: 2,
    base_retry_ms: 60_000,
    max_retry_ms: 600_000,
    catch_up_policy: "require-operator-rerun",
    report_retention_days: 365,
    requires_scratch_target: true,
  },
};

export interface ParsedCronExpr {
  readonly minutes: ReadonlySet<number>;
  readonly hours: ReadonlySet<number>;
  readonly daysOfMonth: ReadonlySet<number>;
  readonly months: ReadonlySet<number>;
  readonly daysOfWeek: ReadonlySet<number>;
  readonly raw: string;
}

function parseCronField(field: string, min: number, max: number, label: string): Set<number> {
  const result = new Set<number>();
  const parts = field.split(",");
  if (parts.length === 0) throw new Error(`CRON_FIELD_EMPTY:${label}`);

  for (const part of parts) {
    const trimmed = part.trim();
    if (!trimmed) throw new Error(`CRON_FIELD_INVALID:${label}`);

    const [rangePart, stepPart] = trimmed.split("/");
    if (trimmed.split("/").length > 2) throw new Error(`CRON_STEP_INVALID:${label}`);
    const step = stepPart !== undefined ? Number(stepPart) : 1;
    if (!Number.isInteger(step) || step < 1) throw new Error(`CRON_STEP_INVALID:${label}`);

    let start = min;
    let end = max;
    if (rangePart !== "*") {
      if (rangePart?.includes("-")) {
        const bounds = rangePart.split("-");
        if (bounds.length !== 2) throw new Error(`CRON_RANGE_INVALID:${label}`);
        start = Number(bounds[0]);
        end = Number(bounds[1]);
      } else {
        start = Number(rangePart);
        end = stepPart !== undefined ? max : start;
      }
      if (
        !Number.isInteger(start) ||
        !Number.isInteger(end) ||
        start < min ||
        end > max ||
        start > end
      ) {
        throw new Error(`CRON_BOUNDS_INVALID:${label}:${trimmed}`);
      }
    }
    for (let v = start; v <= end; v += step) {
      result.add(v);
    }
  }
  if (result.size === 0) throw new Error(`CRON_FIELD_EMPTY:${label}`);
  return result;
}

/**
 * Parse a standard 5-field UTC cron expression: `<min> <hour> <dom> <month> <dow>`.
 * Strictly rejects non-5-field strings and out-of-range values.
 */
export function parseUtcCronExpression(expr: string): ParsedCronExpr {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) {
    throw new Error(`CRON_EXPR_INVALID:expected 5 fields, got ${fields.length}`);
  }
  const [fMin, fHour, fDom, fMonth, fDow] = fields;
  return {
    minutes: parseCronField(fMin ?? "", 0, 59, "minute"),
    hours: parseCronField(fHour ?? "", 0, 23, "hour"),
    daysOfMonth: parseCronField(fDom ?? "", 1, 31, "dayOfMonth"),
    months: parseCronField(fMonth ?? "", 1, 12, "month"),
    daysOfWeek: parseCronField(fDow ?? "", 0, 6, "dayOfWeek"),
    raw: expr.trim(),
  };
}

export function matchesUtcCron(parsed: ParsedCronExpr, utcDate: Date): boolean {
  return (
    parsed.minutes.has(utcDate.getUTCMinutes()) &&
    parsed.hours.has(utcDate.getUTCHours()) &&
    parsed.daysOfMonth.has(utcDate.getUTCDate()) &&
    parsed.months.has(utcDate.getUTCMonth() + 1) &&
    parsed.daysOfWeek.has(utcDate.getUTCDay())
  );
}

/**
 * Compute the next strictly-future UTC occurrence (minute-aligned) after `afterMs`.
 * Operates strictly in UTC milliseconds so local host DST transitions never shift,
 * skip, or double-fire scheduled jobs.
 */
export function nextUtcOccurrenceMs(expr: string, afterMs: number): number {
  if (
    !Number.isSafeInteger(afterMs) ||
    afterMs < 0 ||
    !Number.isFinite(new Date(afterMs).getTime())
  ) {
    throw new Error("OPS_SCHEDULE_CLOCK_INVALID");
  }
  const parsed = parseUtcCronExpression(expr);
  // Advance to the start of the next whole UTC minute.
  let cursorMs = Math.floor(afterMs / 60_000) * 60_000 + 60_000;
  // Bound search to 400 days (covers quarterly + leap years).
  const maxCursorMs = cursorMs + 400 * 24 * 60 * 60 * 1000;
  while (cursorMs <= maxCursorMs) {
    const d = new Date(cursorMs);
    if (!parsed.months.has(d.getUTCMonth() + 1)) {
      // Jump to 1st of next UTC month at 00:00
      cursorMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1, 0, 0, 0, 0);
      continue;
    }
    if (!parsed.daysOfMonth.has(d.getUTCDate()) || !parsed.daysOfWeek.has(d.getUTCDay())) {
      // Jump to next UTC day at 00:00
      cursorMs = Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1, 0, 0, 0, 0);
      continue;
    }
    if (!parsed.hours.has(d.getUTCHours())) {
      // Jump to next UTC hour at :00
      cursorMs = Date.UTC(
        d.getUTCFullYear(),
        d.getUTCMonth(),
        d.getUTCDate(),
        d.getUTCHours() + 1,
        0,
        0,
        0,
      );
      continue;
    }
    if (matchesUtcCron(parsed, d)) return cursorMs;
    cursorMs += 60_000;
  }
  throw new Error(`CRON_NO_NEXT_OCCURRENCE:${expr}`);
}

/**
 * Enumerate missed UTC scheduled slots between `lastCompletedMs` and `nowMs`.
 */
export function detectMissedSlots(
  jobId: OpsScheduleJobId,
  lastCompletedMs: number,
  nowMs: number,
): {
  readonly job_id: OpsScheduleJobId;
  readonly missed_slots_utc: readonly string[];
  readonly catch_up_policy: CatchUpPolicy;
  readonly recommended_action:
    | "run-once-coalesced"
    | "alert-and-skip"
    | "page-operator-rerun"
    | "none";
} {
  if (!Number.isSafeInteger(nowMs) || !Number.isFinite(new Date(nowMs).getTime()))
    throw new Error("OPS_SCHEDULE_CLOCK_INVALID");
  if (nowMs < lastCompletedMs) {
    throw new Error("OPS_SCHEDULE_CLOCK_REGRESSED");
  }
  const spec = OPS_SCHEDULE_SPECS[jobId];
  const missed: string[] = [];
  let cursor = lastCompletedMs;
  for (let i = 0; i < 64; i += 1) {
    const next = nextUtcOccurrenceMs(spec.cron_utc, cursor);
    if (next > nowMs) break;
    missed.push(new Date(next).toISOString());
    cursor = next;
  }
  if (missed.length === 0) {
    return {
      job_id: jobId,
      missed_slots_utc: [],
      catch_up_policy: spec.catch_up_policy,
      recommended_action: "none",
    };
  }
  const recommended =
    spec.catch_up_policy === "coalesce-latest"
      ? "run-once-coalesced"
      : spec.catch_up_policy === "skip-with-alert"
        ? "alert-and-skip"
        : "page-operator-rerun";
  return {
    job_id: jobId,
    missed_slots_utc: missed,
    catch_up_policy: spec.catch_up_policy,
    recommended_action: recommended,
  };
}

/**
 * Deterministic bounded exponential backoff with ±25% seeded jitter.
 */
export function computeRetryDelayMs(
  jobId: OpsScheduleJobId,
  attempt: number,
  seedKey: string,
): number | null {
  const spec = OPS_SCHEDULE_SPECS[jobId];
  if (!Number.isInteger(attempt) || attempt < 1 || attempt > spec.max_retries) return null;
  const rawDelay = Math.min(spec.max_retry_ms, spec.base_retry_ms * 2 ** (attempt - 1));
  const digest = createHash("sha256").update(`${jobId}:${attempt}:${seedKey}`).digest();
  const unit = (digest.readUInt32BE(0) / 0xffffffff) * 2 - 1; // [-1, 1]
  const jittered = Math.round(rawDelay * (1 + 0.25 * unit));
  return Math.max(1_000, Math.min(spec.max_retry_ms, jittered));
}

/**
 * Wrong-environment and forbidden-target refusal gate.
 * Delegates scratch-target validation directly to W2.8 `validateScratchTarget`.
 */
export function assertScheduleEnvironment(input: {
  readonly job_id: OpsScheduleJobId;
  readonly environment: OpsEnvironment;
  readonly target_identifier?: string;
  readonly timezone?: string;
  readonly public_bucket?: boolean;
}): void {
  if (input.timezone !== undefined && input.timezone !== "UTC") {
    throw new Error(`OPS_SCHEDULE_TIMEZONE_FORBIDDEN:${input.timezone}`);
  }
  if (input.public_bucket === true) {
    throw new Error("OPS_SCHEDULE_PUBLIC_BUCKET_FORBIDDEN");
  }
  const spec = OPS_SCHEDULE_SPECS[input.job_id];
  if (!spec.allowed_environments.includes(input.environment)) {
    throw new Error(
      `OPS_SCHEDULE_WRONG_ENVIRONMENT:${input.job_id} is forbidden in ${input.environment}`,
    );
  }
  if (spec.requires_scratch_target) {
    if (!input.target_identifier) {
      throw new KraterRestoreRefusedError(
        "Quarterly restore drill requires an explicit scratch target.",
      );
    }
    // Delegate directly to W2.8's scratch-target validator (zero forked logic).
    validateScratchTarget(input.target_identifier);
  }
}

export interface SingleFlightLease {
  readonly job_id: OpsScheduleJobId;
  readonly owner: string;
  readonly slot_utc: string;
  readonly acquired_at_ms: number;
  readonly expires_at_ms: number;
  readonly fencing_token: number;
}

export interface CompletedSlotRecord {
  readonly run_id: string;
  readonly backup_key: string;
  readonly backup_sha256: string;
  readonly completed_at_utc: string;
}

/**
 * In-memory / R2-CAS-compatible single-flight lock + duplicate alarm suppressor
 * + atomic backup immutability store (never overwrites an already-completed backup key).
 */
export class ScheduleCoordinator {
  private readonly leases = new Map<OpsScheduleJobId, SingleFlightLease>();
  private readonly completedSlots = new Map<string, CompletedSlotRecord>();
  private readonly committedObjects = new Map<string, { sha256: string; bytes: string }>();
  private nextFence = 1;

  acquire(
    jobId: OpsScheduleJobId,
    slotUtc: string,
    owner: string,
    nowMs: number,
  ):
    | { readonly acquired: true; readonly lease: SingleFlightLease }
    | {
        readonly acquired: false;
        readonly reason: "duplicate-slot" | "busy";
        readonly existing?: SingleFlightLease | CompletedSlotRecord;
      } {
    const slotKey = `${jobId}::${slotUtc}`;
    const alreadyDone = this.completedSlots.get(slotKey);
    if (alreadyDone) {
      return { acquired: false, reason: "duplicate-slot", existing: alreadyDone };
    }
    const existing = this.leases.get(jobId);
    if (existing && existing.expires_at_ms > nowMs) {
      return { acquired: false, reason: "busy", existing };
    }
    const spec = OPS_SCHEDULE_SPECS[jobId];
    const lease: SingleFlightLease = {
      job_id: jobId,
      owner,
      slot_utc: slotUtc,
      acquired_at_ms: nowMs,
      expires_at_ms: nowMs + spec.lease_ttl_ms,
      fencing_token: this.nextFence++,
    };
    this.leases.set(jobId, lease);
    return { acquired: true, lease };
  }

  /**
   * Commit a verified backup artifact immutably. Rejects stale/expired fencing tokens
   * and refuses to overwrite an already-valid backup object at the same key.
   */
  commitBackupImmutable(
    lease: SingleFlightLease,
    backupKey: string,
    payload: string,
    expectedSha256: string,
    nowMs: number,
  ):
    | { readonly ok: true; readonly record: CompletedSlotRecord }
    | {
        readonly ok: false;
        readonly code: "LOST_LEASE" | "CORRUPT_CHECKPOINT" | "IMMUTABLE_BACKUP_EXISTS";
      } {
    const current = this.leases.get(lease.job_id);
    if (
      !current ||
      current.owner !== lease.owner ||
      current.fencing_token !== lease.fencing_token ||
      current.slot_utc !== lease.slot_utc ||
      !Number.isSafeInteger(nowMs) ||
      nowMs < current.acquired_at_ms ||
      current.expires_at_ms <= nowMs
    ) {
      return { ok: false, code: "LOST_LEASE" };
    }
    const actualSha256 = createHash("sha256").update(payload).digest("hex");
    if (actualSha256 !== expectedSha256) {
      return { ok: false, code: "CORRUPT_CHECKPOINT" };
    }
    if (this.committedObjects.has(backupKey)) {
      return { ok: false, code: "IMMUTABLE_BACKUP_EXISTS" };
    }
    this.committedObjects.set(backupKey, { sha256: actualSha256, bytes: payload });
    const record: CompletedSlotRecord = {
      run_id: `run-${lease.job_id}-${lease.fencing_token}`,
      backup_key: backupKey,
      backup_sha256: actualSha256,
      completed_at_utc: new Date(nowMs).toISOString(),
    };
    this.completedSlots.set(`${lease.job_id}::${lease.slot_utc}`, record);
    this.leases.delete(lease.job_id);
    return { ok: true, record };
  }

  /**
   * Release lease ONLY if caller still owns the exact fencing token (an expired
   * worker can never accidentally release a newer worker's lease).
   */
  release(lease: SingleFlightLease): boolean {
    const current = this.leases.get(lease.job_id);
    if (
      !current ||
      current.owner !== lease.owner ||
      current.fencing_token !== lease.fencing_token ||
      current.slot_utc !== lease.slot_utc
    ) {
      return false;
    }
    this.leases.delete(lease.job_id);
    return true;
  }

  getCommittedBackup(backupKey: string): { sha256: string; bytes: string } | undefined {
    return this.committedObjects.get(backupKey);
  }
}

export interface Ops4FailureAlert {
  readonly schema: "asimposium.ops4-schedule-alert.v1";
  readonly severity: "warning" | "critical";
  readonly job_id: OpsScheduleJobId;
  readonly environment: OpsEnvironment;
  readonly run_id: string;
  readonly failure_code: string;
  readonly observed_at_utc: string;
  readonly details: unknown;
}

/**
 * Build a strictly never-log-redacted OPS.4 failure alert.
 */
export function buildOps4FailureAlert(input: {
  readonly severity: "warning" | "critical";
  readonly job_id: OpsScheduleJobId;
  readonly environment: OpsEnvironment;
  readonly run_id: string;
  readonly failure_code: string;
  readonly observed_at_utc: string;
  readonly details: Record<string, unknown>;
}): Ops4FailureAlert {
  const redactedDetails = redactOpsValue(input.details);
  const alert: Ops4FailureAlert = {
    schema: "asimposium.ops4-schedule-alert.v1",
    severity: input.severity,
    job_id: input.job_id,
    environment: input.environment,
    run_id: input.run_id,
    failure_code: input.failure_code,
    observed_at_utc: input.observed_at_utc,
    details: redactedDetails,
  };
  if (containsNeverLogMaterial(JSON.stringify(alert))) {
    throw new Error("OPS4_ALERT_REDACTION_VIOLATION");
  }
  return alert;
}

/**
 * Evaluate report retention lifecycle without deleting files (Rule 1 safe).
 */
export function classifyReportRetention(
  jobId: OpsScheduleJobId,
  reports: readonly { readonly key: string; readonly created_at_ms: number }[],
  nowMs: number,
): {
  readonly retain: readonly string[];
  readonly eligible_for_lifecycle_expiry: readonly string[];
  readonly retention_days: number;
} {
  const spec = OPS_SCHEDULE_SPECS[jobId];
  const cutoffMs = nowMs - spec.report_retention_days * 24 * 60 * 60 * 1000;
  const retain: string[] = [];
  const expired: string[] = [];
  for (const r of reports) {
    if (r.created_at_ms >= cutoffMs) retain.push(r.key);
    else expired.push(r.key);
  }
  return {
    retain,
    eligible_for_lifecycle_expiry: expired,
    retention_days: spec.report_retention_days,
  };
}

/**
 * Validate an operator manual rerun request (must provide non-empty audited reason
 * and pass environment/scratch guardrails).
 */
export function validateOperatorRerun(input: {
  readonly job_id: OpsScheduleJobId;
  readonly environment: OpsEnvironment;
  readonly reason: string;
  readonly target_identifier?: string;
}): {
  readonly approved: true;
  readonly job_id: OpsScheduleJobId;
  readonly delegated_primitive: string;
  readonly backup_segment_limits: typeof SCHEDULED_BACKUP_LIMITS;
  readonly audited_reason: string;
} {
  const trimmedReason = input.reason.trim();
  if (trimmedReason.length < 8) {
    throw new Error("OPS_RERUN_REASON_REQUIRED: --reason must be at least 8 characters");
  }
  assertScheduleEnvironment({
    job_id: input.job_id,
    environment: input.environment,
    target_identifier: input.target_identifier,
    timezone: "UTC",
  });
  return {
    approved: true,
    job_id: input.job_id,
    delegated_primitive: OPS_SCHEDULE_SPECS[input.job_id].delegated_primitive,
    backup_segment_limits: SCHEDULED_BACKUP_LIMITS,
    audited_reason: String(redactOpsValue(trimmedReason)),
  };
}

const lanes = ["backup-scheduler", "export-restore", "full-database-backup"] as const;
type Lane = (typeof lanes)[number];

/** Require the process owner's exit AND the actual delegated assertions.
 * Never echo child logs, SQL, private paths or error text. */
export function localScheduleResult(lane: Lane, exit: number | null, stdout: string) {
  if (exit !== 0) return false;
  const rows = stdout.split("\n").flatMap((line) => {
    try {
      const row = JSON.parse(line);
      return row && typeof row === "object" ? [row] : [];
    } catch {
      return [];
    }
  });
  if (
    rows.some((r) => r.status === "fail" || r.status === "blocked") ||
    !rows.some((r) => r.stage === "d1-migrated") ||
    !rows.some((r) => r.stage === "projection-parity" && r.mismatched?.length === 0)
  )
    return false;
  if (lane === "backup-scheduler")
    return rows.some(
      (r) =>
        r.kind === "backup-scheduler-real-bindings" &&
        r.status === "pass" &&
        r.conditional_lease === "real-R2" &&
        r.selected_report_verified === true &&
        r.interrupted_resume === true &&
        r.signed_archive === true &&
        r.failure_does_not_skip_other_scopes === true,
    );
  if (lane === "export-restore")
    return rows.some(
      (r) =>
        r.kind === "export-restore-real-bindings" &&
        r.status === "pass" &&
        r.visibility_controls_recovered === true &&
        r.events > 0,
    );
  return (
    rows.some(
      (r) =>
        r.stage === "full-database-current-controls-passed" &&
        r.status === "pass" &&
        r.preflight_empty_refusals > 0,
    ) &&
    rows.some(
      (r) => r.stage === "full-database-backup-passed" && r.status === "pass" && r.statements > 0,
    ) &&
    rows.some((r) => r.stage === "full-database-cas-recovery-passed" && r.objects > 0) &&
    rows.some(
      (r) =>
        r.stage === "database-backup-wrong-destination" &&
        r.refused === true &&
        r.public_objects === 0,
    )
  );
}

/** Inspect native outputs. In particular, dry-run inventory and recovery
 * summaries can expose a fault but cannot prove hosted job delivery. */
export function inspectScheduleOutputs(
  read: (name: string) => string | null,
  revision: string,
  now: number,
) {
  const checked: OpsScheduleJobId[] = [];
  const missing: OpsScheduleJobId[] = [];
  if (!Number.isSafeInteger(now) || !Number.isFinite(new Date(now).getTime()))
    throw new Error("OPS_SCHEDULE_CLOCK_INVALID");
  for (const spec of Object.values(OPS_SCHEDULE_SPECS)) {
    const id = spec.id;
    const text = read(`${id}.${id === "weekly-staging-gauntlet" ? "jsonl" : "json"}`);
    if (text === null) {
      missing.push(id);
      continue;
    }
    let observed: string;
    if (id === "weekly-staging-gauntlet") {
      const outcome = readCeremonyStream(text);
      if (
        outcome.status !== "comparable" ||
        !outcome.point ||
        outcome.point.evaluator_revision !== revision
      )
        throw new Error("OPS_SCHEDULE_GAUNTLET_UNVERIFIED");
      observed = outcome.point.recorded_at;
    } else {
      const row = JSON.parse(text);
      if (id === "nightly-backup") {
        const cursor = read("nightly-v1.json");
        const database = read("database-verification.json");
        if (cursor === null || database === null) {
          missing.push(id);
          continue;
        }
        const verified = verifyLedgerBackupReport(JSON.parse(cursor), row);
        const sql = JSON.parse(database);
        if (
          verified.source?.origin !== STAGING_STOA_ORIGIN ||
          verified.source.revision !== revision ||
          verified.status !== "complete" ||
          sql.format !== "asimposium.database-backup.v2" ||
          sql.status !== "verified" ||
          sql.source?.origin !== STAGING_STOA_ORIGIN ||
          sql.source.binding !== "DB" ||
          sql.recovery !== "quarantined-scratch-only-current-deletion-controls-required" ||
          !/^[a-f0-9]{64}$/.test(sql.sql_sha256) ||
          !/^[a-f0-9]{64}$/.test(sql.schema_sha256) ||
          !Number.isSafeInteger(sql.tables) ||
          sql.tables < 1 ||
          !Number.isSafeInteger(sql.statements) ||
          sql.statements < 1 ||
          !Number.isSafeInteger(sql.bytes) ||
          sql.bytes < 1 ||
          !Number.isFinite(Date.parse(sql.created_at)) ||
          Date.parse(sql.created_at) > now ||
          !sql.created_at.startsWith(`${verified.date}T`)
        )
          throw new Error("OPS_SCHEDULE_BACKUP_UNVERIFIED");
        observed = row.startedAt;
      } else if (id === "daily-artifact-inventory") {
        if (
          row.command !== "ops:artifact-inventory" ||
          row.mode !== "dry-run" ||
          row.sound !== true ||
          !Number.isSafeInteger(row.matched_count) ||
          row.matched_count < 0 ||
          row.db_artifact_count !== row.matched_count ||
          row.r2_object_count !== row.matched_count ||
          ![
            row.missing_in_r2,
            row.orphaned_in_r2,
            row.size_mismatches,
            row.sha256_mismatches,
          ].every((a) => Array.isArray(a) && a.length === 0)
        )
          throw new Error("OPS_SCHEDULE_INVENTORY_DIVERGENCE");
        observed = row.checked_at;
      } else {
        if (
          row.command !== "ops:backup-restore-smoke" ||
          row.mode !== "dry-run" ||
          row.target_quarantine_state !== "verified-ready-to-unquarantine" ||
          row.export_chain_intact !== true ||
          row.retention_journal_verified !== true ||
          row.negative_probes_passed !== true ||
          !Array.isArray(row.failures) ||
          row.failures.length
        )
          throw new Error("OPS_SCHEDULE_RESTORE_UNVERIFIED");
        validateScratchTarget(row.target_identifier);
        observed = row.checked_at;
      }
    }
    const time = Date.parse(observed);
    if (!Number.isFinite(time) || time > now || nextUtcOccurrenceMs(spec.cron_utc, time) <= now)
      throw new Error("OPS_SCHEDULE_STALE_REPORT");
    checked.push(id);
  }
  return { checked, missing };
}

if (import.meta.main) {
  const started = Date.now();
  const root = resolve(import.meta.dir, "../..");
  const [mode, id] = process.argv.slice(2);
  const runId = mode === "local" ? randomUUID() : id;
  const revision = execFileSync("git", ["rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
  }).trim();
  let phase = "input";
  function report(status: "blocked" | "pass" | "fail", code: string, extra: object = {}) {
    console.log(
      JSON.stringify({
        suite: "ops-schedules",
        version: 1,
        phase,
        revision,
        run_id: phase === "input" ? null : runId,
        environment: mode === "local" ? "local" : "staging",
        status,
        code,
        elapsed_ms: Date.now() - started,
        retries: 0,
        ...extra,
      }),
    );
    process.exitCode = status === "pass" ? 0 : status === "blocked" ? 78 : 1;
  }
  try {
    if (mode === "local") {
      for (const lane of lanes) {
        phase = lane;
        const child = spawnSync("node", [`apps/wire/test/integration/${lane}-real-bindings.mjs`], {
          cwd: root,
          encoding: "utf8",
          timeout: 300000,
          maxBuffer: 2 * 1024 * 1024,
          env: { PATH: process.env.PATH, HOME: process.env.HOME, WRANGLER_SEND_METRICS: "false" },
        });
        if (
          (child.error as NodeJS.ErrnoException | undefined)?.code === "ENOENT" ||
          child.status === 78
        ) {
          report("blocked", "OPS_SCHEDULE_LOCAL_PREREQUISITE");
          break;
        }
        if (!localScheduleResult(lane, child.status, child.stdout ?? "")) {
          report("fail", "OPS_SCHEDULE_LOCAL_DIVERGENCE", {
            expected_exit: 0,
            observed_exit: child.status,
          });
          break;
        }
        report("pass", "OPS_SCHEDULE_LOCAL_BINDINGS_VERIFIED", {
          hosted: false,
          quarantined: true,
        });
      }
    } else if (
      mode !== "staging" ||
      (runId &&
        (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/.test(runId) || containsCredentialShape(runId)))
    )
      report("fail", "OPS_SCHEDULE_RUN_INVALID");
    else if (!runId || !process.env.ASIMPOSIUM_SOURCE_REVISION)
      report("blocked", "OPS_SCHEDULE_REPORTS_MISSING");
    else if (
      !ReadinessRevisionSchema.safeParse(revision).success ||
      revision !== process.env.ASIMPOSIUM_SOURCE_REVISION
    )
      report("fail", "OPS_SCHEDULE_REVISION_MISMATCH");
    else {
      phase = "retained-reports";
      const directory = join(root, "e2e/artifacts", runId);
      if (realpathSync(directory) !== directory) throw new Error("OPS_SCHEDULE_PATH_INVALID");
      const outputs = inspectScheduleOutputs(
        (name) => {
          try {
            return new TextDecoder("utf-8", { fatal: true }).decode(
              readEvidenceFile(join(directory, name)),
            );
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code === "ENOENT") return null;
            throw error;
          }
        },
        revision,
        Date.now(),
      );
      if (outputs.missing.length) report("blocked", "OPS_SCHEDULE_REPORTS_MISSING", outputs);
      else {
        phase = "public-discovery";
        const response = await fetch(`${STAGING_STOA_ORIGIN}/capabilities`, {
          redirect: "error",
          signal: AbortSignal.timeout(15000),
          headers: {
            "User-Agent":
              "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
          },
        });
        if (
          response.status !== 200 ||
          ((await response.json()) as { origin?: unknown }).origin !== STAGING_STOA_ORIGIN
        )
          throw new Error("OPS_SCHEDULE_DISCOVERY_INVALID");
        // No authenticated provider trigger, retry or delivery records are
        // available via discovery. A set of output files cannot replace them.
        phase = "provider-delivery";
        report("blocked", "OPS_SCHEDULE_DELIVERY_UNVERIFIED", outputs);
      }
    }
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT")
      report("blocked", "OPS_SCHEDULE_REPORTS_MISSING");
    else
      report(
        "fail",
        error instanceof Error && /^OPS_SCHEDULE_[A-Z_]+$/.test(error.message)
          ? error.message
          : "OPS_SCHEDULE_OBSERVATION_INVALID",
      );
  }
}
