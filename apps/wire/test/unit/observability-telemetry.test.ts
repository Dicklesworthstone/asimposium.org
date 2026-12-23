import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { nearDatabaseBackupLimits } from "../../src/krater/database-backup.ts";
import {
  assertObservabilityBoundary,
  BackupObservationSchema,
  buildOpsTelemetryRecord,
  LAUNCH_ALERT_DEFINITIONS,
  LaunchAlertEvaluator,
  METRIC_CONSUMER_CATALOG,
  prepareRedactedSinkEvent,
  scrubObservabilityPayload,
  telemetryRevision,
  unresolvedBackups,
} from "../../src/observability/telemetry.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

describe("OPS.4 Observability: correlation, pre-egress scrubbing, launch alerts, & metric boundaries (asimposiumorg-286)", () => {
  test("OPS.2a structured telemetry correlates request_id/event_id/scope_cursor/outbox_id without raw queries or identities", () => {
    const rec = buildOpsTelemetryRecord({
      revision: "ee310d5b",
      plane: "stoa",
      route_template: "/v1/sessions/:id/promote",
      principal_class: "fellow",
      command_or_event_kind: "claim.created",
      status_code: 422,
      error_code: "MISSING_FALSIFIER",
      degraded_reason: null,
      correlation: {
        request_id: "req-ops4-001",
        event_id: "EV-01OPS4000000000000000001",
        scope_cursor: 42,
        outbox_id: "OB-991",
      },
      timing_ms: { total: 41.7, d1: 18.2, do: 5.1, outbox: 3.4 },
      retries: 1,
    });

    expect(rec.facility).toBe("OPS.2a");
    expect(rec.sink_ack).toBe(false);
    const revision = "ab12".repeat(10);
    expect(telemetryRevision(revision)).toBe(revision);
    expect(telemetryRevision(undefined)).toBe("unavailable");
    expect(telemetryRevision("untrusted-release-canary")).toBe("unavailable");
    expect(rec.principal_class).toBe("fellow");
    expect(rec.correlation.scope_cursor).toBe(42);
    expect(rec.timing_ms.total).toBe(42);

    // Raw query string or fragment on route_template is refused fail-closed.
    expect(() =>
      buildOpsTelemetryRecord({
        revision: "ee310d5b",
        plane: "stoa",
        route_template: "/search?q=secret_workshop_text",
        principal_class: "anonymous",
        command_or_event_kind: "search.read",
        status_code: 200,
        correlation: { request_id: "req-2", event_id: null, scope_cursor: null, outbox_id: null },
        timing_ms: { total: 10 },
      }),
    ).toThrow(/OPS2A_RAW_QUERY_OR_FRAGMENT_FORBIDDEN/);
  });

  test("CANARY PROPERTY SUITE: injects 12 secret/PII/private-body/CoT/detector canaries across every header, URL, query, error & stack path and proves ZERO survive to Sentry or Analytics", () => {
    const canaries = {
      fellowToken: ["asimp", "ag", "01JXYZ4K6QABCDEFGHJKMNPQRS", "S".repeat(43)].join("_"),
      joinFragment: "v1.superSecretEnrollmentFragment998877",
      flowHandle: `flow_v1.${"F".repeat(43)}`,
      sessionCookie: "__Host-asimp.session=cookieSecretValue887766",
      serviceSig: "x-asimposium-service-signature=hmacSecretHex11223344",
      presignedSig: "X-Amz-Signature=deadbeefcafebabe0011223344556677",
      jwt: "eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiJzcG9uc29yIn0.SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c",
      email: "sponsor.private.canary@example.org",
      ip: "203.0.113.42",
      workshopCanary: "PRIVATE_WORKSHOP_CANARY_OPS4_NEVER_EGRESS",
      detectorDetail: "ACIP_INTERNAL_REGEX_RULE_42",
      hiddenCoT: "SECRET_CHAIN_OF_THOUGHT_CANARY",
    };

    const rawSentryEvent: Record<string, unknown> = {
      request_id: "req-canary-001",
      url: `https://a.asimposium.org/join/ASIMP-EN-01/${canaries.fellowToken}?code=oauthSecret123&${canaries.presignedSig}#${canaries.joinFragment}`,
      headers: {
        Authorization: `Bearer ${canaries.fellowToken}`,
        Cookie: canaries.sessionCookie,
        "X-Asimposium-Service-Signature": canaries.serviceSig,
      },
      error_message: `Failed for ${canaries.email} from ${canaries.ip} with ${canaries.flowHandle} and ${canaries.jwt}`,
      stack: `Error: ${canaries.sessionCookie}\n  at handle (https://a.asimposium.org/v1/sessions/${canaries.flowHandle}#${canaries.joinFragment})`,
      nested: {
        workshop_body: canaries.workshopCanary,
        directive_body: "PRIVATE_DIRECTIVE_CANARY",
        detector_name: canaries.detectorDetail,
        chain_of_thought: canaries.hiddenCoT,
        raw_transcript: "RAW_HARNESS_TRANSCRIPT_CANARY",
        actor_ref: "F-01JXYZ4K6QABCDEFGHJKMNPQRS",
        sponsor_ref: "usr_sponsor_canary_001",
      },
    };

    const sentryOut = prepareRedactedSinkEvent("sentry", rawSentryEvent);
    const analyticsOut = prepareRedactedSinkEvent("analytics", rawSentryEvent);

    for (const sinkResult of [sentryOut, analyticsOut]) {
      const serialized = JSON.stringify(sinkResult.payload);
      expect(serialized).not.toContain(canaries.fellowToken);
      expect(serialized).not.toContain("superSecretEnrollmentFragment998877");
      expect(serialized).not.toContain(canaries.flowHandle);
      expect(serialized).not.toContain("cookieSecretValue887766");
      expect(serialized).not.toContain("hmacSecretHex11223344");
      expect(serialized).not.toContain("deadbeefcafebabe0011223344556677");
      expect(serialized).not.toContain(canaries.jwt);
      expect(serialized).not.toContain(canaries.email);
      expect(serialized).not.toContain(canaries.ip);
      expect(serialized).not.toContain(canaries.workshopCanary);
      expect(serialized).not.toContain("PRIVATE_DIRECTIVE_CANARY");
      expect(serialized).not.toContain(canaries.detectorDetail);
      expect(serialized).not.toContain(canaries.hiddenCoT);
      expect(serialized).not.toContain("RAW_HARNESS_TRANSCRIPT_CANARY");
      expect(serialized).not.toContain("F-01JXYZ4K6QABCDEFGHJKMNPQRS");
      expect(serialized).not.toContain("usr_sponsor_canary_001");
      expect(serialized).not.toContain("oauthSecret123");
      // Correlation ID survives cleanly.
      expect(sinkResult.payload.request_id).toBe("req-canary-001");
    }

    // Cyclic payload must not stack-overflow the scrubber.
    const cyclic: Record<string, unknown> = { ok: true };
    cyclic.self = cyclic;
    const scrubbedCyclic = scrubObservabilityPayload(cyclic) as Record<string, unknown>;
    expect(scrubbedCyclic.self).toBe("[CIRCULAR]");

    // Fresh-eyes Pass 5 & 6 regressions:
    // 1. Embedded URLs with percent-encoded email + IPv6 (full, compressed, ::1, IPv4-mapped) + generic Bearer tokens scrub cleanly.
    //    Meanwhile SQLite/ISO timestamps like "2026-11-23 05:44:03" and "std::io::Error" MUST NOT false-match IPv6!
    const embeddedCheck = prepareRedactedSinkEvent("sentry", {
      request_id: "req-canary-002",
      sqlite_timestamp: "2026-11-23 05:44:03",
      rust_symbol: "std::io::Error",
      recorded_date: new Date("2026-11-23T05:44:03.000Z"),
      err: new Error(
        "Upstream error from 2001:db8::8a2e:370:7334 and ::1 and ::ffff:192.0.2.1 and 2001:0db8:85a3:0000:0000:8a2e:0370:7334 with Bearer external_provider_secret_987654 at https://a.asimposium.org/p/1?note=alice%40example.org",
      ),
    });
    const embeddedJson = JSON.stringify(embeddedCheck.payload);
    expect(embeddedCheck.payload.sqlite_timestamp).toBe("2026-11-23 05:44:03");
    expect(embeddedCheck.payload.rust_symbol).toBe("std::io::Error");
    expect(embeddedCheck.payload.recorded_date).toBe("2026-11-23T05:44:03.000Z");
    const errPayload = embeddedCheck.payload.err as Record<string, unknown>;
    expect(errPayload.name).toBe("Error");
    expect(String(errPayload.message)).toContain("Upstream error from");
    expect(embeddedJson).not.toContain("2001:db8::8a2e:370:7334");
    expect(embeddedJson).not.toContain("::1");
    expect(embeddedJson).not.toContain("192.0.2.1");
    expect(embeddedJson).not.toContain("2001:0db8:85a3");
    expect(embeddedJson).not.toContain("external_provider_secret_987654");
    expect(embeddedJson).not.toContain("alice");

    // 2. Non-finite timings, out-of-range status codes, invalid recorded_at, and actor IDs in buildOpsTelemetryRecord fail closed.
    expect(() =>
      buildOpsTelemetryRecord({
        revision: "f713b555",
        plane: "stoa",
        route_template: "/stats.json",
        principal_class: "anonymous",
        command_or_event_kind: "stats.read",
        status_code: 200,
        recorded_at: "not-a-timestamp",
        correlation: {
          request_id: "req-bad-ts",
          event_id: null,
          scope_cursor: null,
          outbox_id: null,
        },
        timing_ms: { total: 5 },
      }),
    ).toThrow(/OPS2A_INVALID_RECORDED_AT/);
    expect(() =>
      buildOpsTelemetryRecord({
        revision: "f713b555",
        plane: "stoa",
        route_template: "/stats.json",
        principal_class: "anonymous",
        command_or_event_kind: "stats.read",
        status_code: 200,
        correlation: { request_id: "req-nan", event_id: null, scope_cursor: null, outbox_id: null },
        timing_ms: { total: Number.NaN },
      }),
    ).toThrow(/OPS2A_INVALID_TIMING_MS/);

    expect(() =>
      buildOpsTelemetryRecord({
        revision: "f713b555",
        plane: "stoa",
        route_template: "/stats.json",
        principal_class: "anonymous",
        command_or_event_kind: "stats.read",
        status_code: 999,
        correlation: {
          request_id: "req-bad-st",
          event_id: null,
          scope_cursor: null,
          outbox_id: null,
        },
        timing_ms: { total: 5 },
      }),
    ).toThrow(/OPS2A_INVALID_STATUS_CODE/);

    expect(() =>
      buildOpsTelemetryRecord({
        revision: "f713b555",
        plane: "stoa",
        route_template: "/stats.json",
        principal_class: "fellow",
        command_or_event_kind: "stats.read",
        status_code: 200,
        error_code: "usr_leaked_sponsor_id",
        correlation: {
          request_id: "req-actor",
          event_id: null,
          scope_cursor: null,
          outbox_id: null,
        },
        timing_ms: { total: 5 },
      }),
    ).toThrow(/OPS2A_TELEMETRY_CREDENTIAL_LEAK_REFUSED/);

    // 3. NaN / negative alert metrics fail closed instead of silently suppressing alerts.
    const alertEval = new LaunchAlertEvaluator();
    expect(() =>
      alertEval.evaluate({
        observed_at_ms: 1_763_760_000_000,
        request_count: Number.NaN,
        error_5xx_count: 5,
        post_revocation_acceptances: 0,
        quarantine_backlog_count: 0,
        outbox_oldest_age_seconds: 0,
        d1_storage_pct: 10,
        consecutive_backup_failures: 0,
      }),
    ).toThrow(/ALERT_SNAPSHOT_INVALID_METRIC:request_count/);
  });

  test("all 7 launch alerts fire on threshold breach, dedupe inside window, recover cleanly, and link to real existing runbooks", () => {
    expect(LAUNCH_ALERT_DEFINITIONS.length).toBe(7);
    for (const def of LAUNCH_ALERT_DEFINITIONS) {
      expect(existsSync(resolve(REPO_ROOT, def.runbook_path)), `missing ${def.runbook_path}`).toBe(
        true,
      );
      expect(def.consumer.length).toBeGreaterThan(3);
      expect(def.decision_changed.length).toBeGreaterThan(10);
    }

    const evaluator = new LaunchAlertEvaluator();
    const t0 = 1_763_760_000_000;

    // 1. All 7 breach simultaneously -> all 7 fire with correlation IDs.
    const fired = evaluator.evaluate({
      observed_at_ms: t0,
      request_count: 100,
      error_5xx_count: 10,
      post_revocation_acceptances: 1,
      quarantine_backlog_count: 25,
      outbox_oldest_age_seconds: 450,
      d1_storage_pct: 68,
      consecutive_backup_failures: 1,
      backup_limits_near: 2,
      correlation_request_id: "req-alert-001",
      correlation_outbox_id: "OB-DELAYED-1",
    });
    expect(fired.notifications.length).toBe(7);
    expect(fired.notifications.every((n) => n.state === "firing")).toBe(true);
    expect(fired.active_alerts.length).toBe(7);

    // 2. 10 seconds later, still breached -> all 7 are deduped (0 duplicate pages!).
    const dup = evaluator.evaluate({
      observed_at_ms: t0 + 10_000,
      request_count: 100,
      error_5xx_count: 12,
      post_revocation_acceptances: 1,
      quarantine_backlog_count: 26,
      outbox_oldest_age_seconds: 460,
      d1_storage_pct: 69,
      consecutive_backup_failures: 1,
      backup_limits_near: 2,
    });
    expect(dup.notifications.length).toBe(0);
    expect(dup.deduped.length).toBe(7);

    // A tick that copied nothing does not know the limits, and settles nothing.
    const silent = evaluator.evaluate({
      observed_at_ms: t0 + 20_000,
      request_count: null,
      error_5xx_count: null,
      post_revocation_acceptances: null,
      quarantine_backlog_count: null,
      outbox_oldest_age_seconds: null,
      d1_storage_pct: null,
      consecutive_backup_failures: null,
    });
    expect(silent.notifications).toEqual([]);
    expect(silent.active_alerts).toContain("ALERT_BACKUP_LIMIT_NEAR");

    // 3. Metrics return to healthy -> all 7 emit clean recovery transitions.
    const recovered = evaluator.evaluate({
      observed_at_ms: t0 + 60_000,
      request_count: 100,
      error_5xx_count: 1,
      post_revocation_acceptances: 0,
      quarantine_backlog_count: 3,
      outbox_oldest_age_seconds: 12,
      d1_storage_pct: 32,
      consecutive_backup_failures: 0,
      backup_limits_near: 0,
    });
    expect(recovered.notifications.length).toBe(7);
    expect(recovered.notifications.every((n) => n.state === "recovered")).toBe(true);
    expect(recovered.active_alerts).toEqual([]);
  });

  test("an outbox incident starts at the drainer threshold and keeps its original correlation", () => {
    const evaluator = new LaunchAlertEvaluator();
    const first = {
      observed_at_ms: 10_000,
      request_count: 40,
      error_5xx_count: 0,
      post_revocation_acceptances: 0,
      quarantine_backlog_count: 0,
      outbox_oldest_age_seconds: 300,
      d1_storage_pct: 0,
      consecutive_backup_failures: 0,
      correlation_request_id: "req-incident-a",
      correlation_outbox_id: "OB-123",
    };
    expect(
      evaluator.evaluate({
        ...first,
        observed_at_ms: 9_999,
        outbox_oldest_age_seconds: 299.999,
      }).notifications,
    ).toEqual([]);
    expect(evaluator.evaluate(first).notifications).toMatchObject([
      { alert_id: "ALERT_OUTBOX_OLDEST_AGE", state: "firing" },
    ]);
    const later = { ...first, observed_at_ms: 11_000, correlation_request_id: "req-sample-b" };
    expect(evaluator.evaluate(later).deduped).toEqual(["ALERT_OUTBOX_OLDEST_AGE"]);
    // Delivery order need not match sample order. A late healthy observation
    // cannot close an incident that a newer observation still shows firing.
    const healthy = { ...later, outbox_oldest_age_seconds: 0, correlation_outbox_id: null };
    expect(evaluator.evaluate({ ...healthy, observed_at_ms: 10_500 }).notifications).toEqual([]);
    const resumed = new LaunchAlertEvaluator(structuredClone(evaluator.snapshot()));
    expect(resumed.evaluate({ ...healthy, observed_at_ms: 11_000 }).notifications).toEqual([]);
    expect(
      resumed.evaluate({ ...healthy, observed_at_ms: 11_500, outbox_oldest_age_seconds: null })
        .active_alerts,
    ).toEqual(["ALERT_OUTBOX_OLDEST_AGE"]);
    expect(resumed.evaluate({ ...healthy, observed_at_ms: 12_000 }).notifications).toMatchObject([
      {
        state: "recovered",
        correlation_request_id: "req-incident-a",
        correlation_outbox_id: "OB-123",
      },
    ]);
    expect(resumed.evaluate({ ...first, observed_at_ms: 11_500 }).active_alerts).toEqual([]);
  });

  test("a backup names every limit of which it uses half, and none before", () => {
    const small = {
      largest: [{ name: "events", rows: 999, bytes: 512 * 1024 - 1 }],
      bytes: 4 * 1024 * 1024 - 1,
      statements: 7_999,
      files: 199,
    };
    expect(nearDatabaseBackupLimits(small)).toEqual([]);
    expect(
      nearDatabaseBackupLimits({
        largest: [
          { name: "events", rows: 1_000, bytes: 0 },
          { name: "event_content", rows: 0, bytes: 512 * 1024 },
        ],
        bytes: 4 * 1024 * 1024,
        statements: 8_000,
        files: 200,
      }),
    ).toEqual(["rows of events", "bytes of event_content", "bytes", "statements", "files"]);
    // A list of files that could not be read is no evidence of room.
    expect(nearDatabaseBackupLimits({ ...small, files: null })).toEqual(["files"]);
  });

  test("each failing backup job needs its own verified recovery", () => {
    const original = BackupObservationSchema.parse({
      observed_at_ms: 1000,
      ledger: "failed",
      database: "unknown",
      journal: "failed",
    });
    expect(BackupObservationSchema.safeParse({ ...original, body: "canary" }).success).toBe(false);
    expect(BackupObservationSchema.safeParse({ ...original, journal: "disabled" }).success).toBe(
      false,
    );
    const failed = unresolvedBackups(original);
    expect(failed).toEqual(["ledger", "journal"]);
    const later = {
      ...original,
      ledger: "complete",
      database: "failed",
      journal: "unknown",
    } as const;
    const remaining = unresolvedBackups(later, failed);
    expect(remaining).toEqual(["database", "journal"]);
    expect(
      unresolvedBackups({ ...later, database: "unknown", journal: "complete" }, remaining),
    ).toEqual(["database"]);
    expect(
      unresolvedBackups({ ...later, database: "complete", journal: "complete" }, remaining),
    ).toEqual([]);
  });

  test("invalid counts and undersized error samples cannot manufacture recovery", () => {
    const evaluator = new LaunchAlertEvaluator();
    const first = {
      observed_at_ms: 1000,
      request_count: 20,
      error_5xx_count: 2,
      post_revocation_acceptances: 0,
      quarantine_backlog_count: 0,
      outbox_oldest_age_seconds: 0,
      d1_storage_pct: 60,
      consecutive_backup_failures: 0,
    };
    expect(evaluator.evaluate(first).active_alerts).toEqual(["ALERT_ERROR_SPIKE"]);
    for (const invalid of [
      { request_count: 1 },
      { request_count: null },
      { error_5xx_count: 0.5 },
      { quarantine_backlog_count: 0.5 },
      { outbox_oldest_age_seconds: Number.NaN },
    ]) {
      expect(() => evaluator.evaluate({ ...first, ...invalid, observed_at_ms: 3000 })).toThrow(
        /ALERT_SNAPSHOT_INVALID_METRIC/,
      );
    }
    const short = evaluator.evaluate({
      ...first,
      request_count: 3,
      error_5xx_count: 0,
      observed_at_ms: 2000,
    });
    expect(short.notifications).toEqual([]);
    expect(short.active_alerts).toEqual(["ALERT_ERROR_SPIKE"]);
    expect(
      evaluator.evaluate({ ...first, error_5xx_count: 1, observed_at_ms: 3000 }).notifications,
    ).toMatchObject([{ alert_id: "ALERT_ERROR_SPIKE", state: "recovered" }]);
  });

  test("metric consumer catalog names consumer & decision per Rule A10 and blocks leaderboards, per-problem volume, and gauntlet-token leaks", () => {
    const families = new Set(METRIC_CONSUMER_CATALOG.map((m) => m.family));
    expect(families.has("COLLABORATION")).toBe(true);
    expect(families.has("QUALITY")).toBe(true);
    expect(families.has("ERGONOMICS")).toBe(true);
    expect(families.has("COMPREHENSION")).toBe(true);
    expect(families.has("SAFETY")).toBe(true);
    expect(families.has("OPERATOR_INFRA")).toBe(true);

    for (const entry of METRIC_CONSUMER_CATALOG) {
      expect(entry.consumer.trim().length).toBeGreaterThan(3);
      expect(entry.decision_changed.trim().length).toBeGreaterThan(10);
    }

    // Valid public /stats structure passes.
    expect(() =>
      assertObservabilityBoundary("public-stats", {
        kind: "stats",
        ergonomics: { tokens_per_useful_action: "not_measured" },
      }),
    ).not.toThrow();

    // Numeric gauntlet token totals MUST NOT enter production analytics, public stats, or calibration/honors.
    for (const target of [
      "public-stats",
      "production-analytics",
      "calibration-or-honors",
    ] as const) {
      expect(() =>
        assertObservabilityBoundary(target, {
          ergonomics: { tokens_per_useful_action: 19_400 },
        }),
      ).toThrow(/GAUNTLET_TOKEN_BOUNDARY_VIOLATION/);
    }

    // Actor/model rankings and per-problem volume breakdowns are refused.
    expect(() =>
      assertObservabilityBoundary("public-stats", { model_rankings: [{ model: "x", score: 1 }] }),
    ).toThrow(/STATS_RULE_A10_VIOLATION/);
    expect(() =>
      assertObservabilityBoundary("public-stats", {
        per_problem_contribution_volume: { "P-1": 42 },
      }),
    ).toThrow(/OBSERVABILITY_BOUNDARY_VIOLATION/);
  });
});
