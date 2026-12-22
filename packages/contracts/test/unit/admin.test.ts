import { describe, expect, test } from "bun:test";
import {
  AdminAreaRenameRequestSchema,
  AdminAuditEventSchema,
  AdminContentControlRequestSchema,
  AdminQuarantineDecisionRequestSchema,
  AdminQuarantineItemSchema,
  AdminReportItemSchema,
  AdminReportResolutionRequestSchema,
  assertNoScientificDispositionOverride,
  OperatorMaintenanceRequestSchema,
  PROJECTION_DOCTOR_TABLES,
  ProjectionDoctorReportSchema,
  ProjectionRepairResponseSchema,
  ScientificDispositionOverrideProhibitedError,
  SearchIndexRebuildResponseSchema,
} from "../../src/admin.ts";
import {
  ExternalExpertReviewCreateRequestSchema,
  ExternalExpertReviewRevokeRequestSchema,
} from "../../src/problem-resolution.ts";

describe("W2.6 projection doctor contracts", () => {
  const report = {
    problem_id: "P-4DSP",
    mode: "dry-run",
    source_cursor: 12,
    status: "drift",
    tables: PROJECTION_DOCTOR_TABLES.map((table) => ({ table, rebuilt_rows: 1, live_rows: 1 })),
    drift: [
      { table: "reviews", key: "R-01", kind: "missing_row" },
      { table: "claims", key: "C-1", kind: "column", column: "norm_hash" },
    ],
    drift_count: 2,
    drift_truncated: false,
    unreplayable_events: 0,
    integrity: {
      events: 12,
      chain_sound: true,
      backfill_pending: false,
      head_matches: true,
      content_mismatches: 0,
      redacted: 0,
      checkpoint: { seq: 12, matches: true },
      sound: true,
    },
    repairable: false,
  };

  test("a dry-run report carries keys, column names and counts", () => {
    expect(ProjectionDoctorReportSchema.safeParse(report).success).toBe(true);
  });

  test("row content, a column on row drift, or a partial table list is refused", () => {
    expect(ProjectionDoctorReportSchema.safeParse({ ...report, body_md: "x" }).success).toBe(false);
    expect(
      ProjectionDoctorReportSchema.safeParse({
        ...report,
        drift: [{ table: "reviews", key: "R-01", kind: "missing_row", column: "basis" }],
      }).success,
    ).toBe(false);
    expect(
      ProjectionDoctorReportSchema.safeParse({
        ...report,
        drift: [{ table: "reviews", key: "R-01", kind: "column" }],
      }).success,
    ).toBe(false);
    expect(
      ProjectionDoctorReportSchema.safeParse({ ...report, tables: report.tables.slice(1) }).success,
    ).toBe(false);
  });

  test("a repair response only ever reports a consistent result", () => {
    const repaired = {
      problem_id: "P-4DSP",
      mode: "repair",
      source_cursor: 12,
      inserted: 3,
      status: "consistent",
      audit_event_id: "OA-00000000000000000000000001",
    };
    expect(ProjectionRepairResponseSchema.safeParse(repaired).success).toBe(true);
    // The audit entry belongs to a change: neither may be named without the other.
    for (const [inserted, audit_event_id, accepted] of [
      [0, null, true],
      [3, null, false],
      [0, repaired.audit_event_id, false],
    ] as const) {
      expect(
        ProjectionRepairResponseSchema.safeParse({ ...repaired, inserted, audit_event_id }).success,
      ).toBe(accepted);
    }
    expect(ProjectionRepairResponseSchema.safeParse({ ...repaired, status: "drift" }).success).toBe(
      false,
    );
  });
});

describe("operator change requests (ejsx.9)", () => {
  const schemas = {
    quarantine_decision: AdminQuarantineDecisionRequestSchema,
    report_resolution: AdminReportResolutionRequestSchema,
    content_control: AdminContentControlRequestSchema,
    maintenance: OperatorMaintenanceRequestSchema,
    external_review_create: ExternalExpertReviewCreateRequestSchema,
    external_review_revoke: ExternalExpertReviewRevokeRequestSchema,
  };
  for (const [directory, valid] of [
    ["valid", true],
    ["invalid", false],
  ] as const) {
    test(`the ${directory} corpus carries a sign-in time and a reason`, async () => {
      const corpus = await Bun.file(
        new URL(`../fixtures/${directory}/operator-change-requests.json`, import.meta.url),
      ).json();
      expect(Object.keys(corpus).sort()).toEqual(Object.keys(schemas).sort());
      for (const [name, schema] of Object.entries(schemas)) {
        expect([name, schema.safeParse(corpus[name]).success]).toEqual([name, valid]);
      }
    });
  }

  test("neither the sign-in time nor the reason can be left out", async () => {
    const corpus = await Bun.file(
      new URL("../fixtures/valid/operator-change-requests.json", import.meta.url),
    ).json();
    for (const [name, schema] of Object.entries(schemas)) {
      for (const field of ["step_up_authenticated_at", "reason"]) {
        const { [field]: left_out, ...rest } = corpus[name];
        expect(left_out).toBeDefined();
        const parsed = schema.safeParse(rest);
        expect([name, field, parsed.error?.issues.map((issue) => issue.path)]).toEqual([
          name,
          field,
          [[field]],
        ]);
      }
    }
  });
});

describe("search-index rebuild contract", () => {
  const health = { searchable: 3, indexed: 3, missing: 0, stale: 0 };
  test("a rebuild may start drifted but must end equal to the searchable claims", () => {
    const rebuilt = {
      problem_id: "P-4DSP",
      mode: "rebuild",
      before: { searchable: 3, indexed: 2, missing: 2, stale: 1 },
      after: health,
      audit_event_id: "OA-00000000000000000000000001",
    };
    expect(SearchIndexRebuildResponseSchema.safeParse(rebuilt).success).toBe(true);
    expect(
      SearchIndexRebuildResponseSchema.safeParse({ ...rebuilt, audit_event_id: null }).success,
    ).toBe(false);
    for (const after of [
      { ...health, missing: 1 },
      { ...health, stale: 1 },
      { ...health, indexed: 2 },
    ]) {
      expect(SearchIndexRebuildResponseSchema.safeParse({ ...rebuilt, after }).success).toBe(false);
    }
  });
});

describe("W8.8c Admin Contracts & Protections", () => {
  test("AdminQuarantineItemSchema accepts valid screening provenance without leaks", () => {
    const valid = {
      id: "case-01",
      target_id: "submission-99",
      created_at: "2026-09-21T12:00:00Z",
      coarse_category: "dual-use-boundary",
      decision_path: "provider-contextual-hold",
      provider_status: "ok",
      input_digest: "a".repeat(64),
      context_frontier_digest: "b".repeat(64),
      model_version: "symposiarch-l1-v2",
      policy_version: "policy-v0.1.0",
      configuration_digest: "c".repeat(64),
      reviewer_state: "pending-operator-review",
      appeal_status: "pending",
    };

    const parsed = AdminQuarantineItemSchema.safeParse(valid);
    expect(parsed.success).toBe(true);

    // Rejects if extra uncontracted properties (e.g. raw prompt or score) are passed
    const withLeak = { ...valid, raw_prompt: "canary-prompt", score: 0.99 };
    const leakParsed = AdminQuarantineItemSchema.safeParse(withLeak);
    expect(leakParsed.success).toBe(false);
  });

  test("AdminQuarantineDecisionRequest requires valid decision and min 10-char reason", () => {
    const valid = {
      case_id: "case-01",
      decision: "release",
      reason: "Reviewed by operator: confirmed legitimate mathematical reasoning.",
      step_up_authenticated_at: 1794380000,
    };
    expect(AdminQuarantineDecisionRequestSchema.safeParse(valid).success).toBe(true);

    // Refuses empty or short reason
    const shortReason = { ...valid, reason: "Too short" };
    expect(AdminQuarantineDecisionRequestSchema.safeParse(shortReason).success).toBe(false);

    // Refuses invalid decision
    const invalidDecision = { ...valid, decision: "arbitrary_status" };
    expect(AdminQuarantineDecisionRequestSchema.safeParse(invalidDecision).success).toBe(false);
  });

  test("interrupted artifact review records absent provider provenance explicitly", async () => {
    const interrupted = await Bun.file(
      new URL("../fixtures/valid/admin-artifact-interrupted-review.json", import.meta.url),
    ).json();
    expect(AdminQuarantineItemSchema.safeParse(interrupted).success).toBe(true);
    const inventedResult = await Bun.file(
      new URL(
        "../fixtures/invalid/admin-artifact-interrupted-provider-result.json",
        import.meta.url,
      ),
    ).json();
    expect(AdminQuarantineItemSchema.safeParse(inventedResult).success).toBe(false);
    for (const invented of [
      { coarse_category: "benign-context" },
      { provider_status: "ok" },
      { model_version: "classifier-v1" },
      { policy_version: "policy-v1" },
      { configuration_digest: "0".repeat(64) },
      { decision_path: "provider-error-fail-closed" },
      { target_id: "P-DEMO/claims" },
      { decision: "pass" },
    ])
      expect(AdminQuarantineItemSchema.safeParse({ ...interrupted, ...invented }).success).toBe(
        false,
      );
  });

  test("a queue item may carry the later verdict and coarse bands, never a raw score", async () => {
    const fixture = (path: string) =>
      Bun.file(new URL(`../fixtures/${path}`, import.meta.url)).json();
    const later = await fixture("valid/admin-quarantine-later-screening.json");
    expect(AdminQuarantineItemSchema.safeParse(later).success).toBe(true);
    const { later_screening: _later, ...plain } = later;
    expect(AdminQuarantineItemSchema.safeParse(plain).success).toBe(true);
    expect(
      AdminQuarantineItemSchema.safeParse(await fixture("invalid/admin-quarantine-raw-score.json"))
        .success,
    ).toBe(false);
    for (const bands of [{ "provider-unavailable": "low" }, { invented: "low" }, { injection: 1 }])
      expect(
        AdminQuarantineItemSchema.safeParse({ ...plain, category_score_bands: bands }).success,
      ).toBe(false);
  });

  test("AdminContentControlRequest accepts hide/restore/ban with mandatory reason", () => {
    const validHide = {
      target_id: "P-4DSP",
      target_kind: "problem",
      action: "hide",
      reason: "Spam statement with commercial external links.",
      step_up_authenticated_at: 1794380000,
    };
    expect(AdminContentControlRequestSchema.safeParse(validHide).success).toBe(true);

    const validRestore = {
      target_id: "C-123",
      target_kind: "claim",
      action: "restore",
      reason: "Appeal granted: content does not violate floor policy.",
      step_up_authenticated_at: 1794380000,
    };
    expect(AdminContentControlRequestSchema.safeParse(validRestore).success).toBe(true);

    const validBan = {
      target_id: "usr_malicious_sponsor_01",
      target_kind: "sponsor",
      action: "ban_sponsor",
      reason: "Persistent terms-of-service abuse and credential sharing.",
      step_up_authenticated_at: 1794380000,
    };
    expect(AdminContentControlRequestSchema.safeParse(validBan).success).toBe(true);
  });

  test("assertNoScientificDispositionOverride strictly prohibits disposition tampering", () => {
    // Innocent payload passes
    expect(() =>
      assertNoScientificDispositionOverride({ action: "hide", reason: "Spam notice" }),
    ).not.toThrow();

    // Any attempt to set disposition by fiat throws ScientificDispositionOverrideProhibitedError
    expect(() =>
      assertNoScientificDispositionOverride({
        action: "hide",
        disposition: "strongly-supported",
      }),
    ).toThrow(ScientificDispositionOverrideProhibitedError);

    expect(() =>
      assertNoScientificDispositionOverride({
        scientific_disposition: "falsified",
      }),
    ).toThrow(ScientificDispositionOverrideProhibitedError);

    expect(() =>
      assertNoScientificDispositionOverride({
        claim_disposition: "conclusively-settled",
      }),
    ).toThrow(ScientificDispositionOverrideProhibitedError);

    expect(() =>
      assertNoScientificDispositionOverride({
        status_override: "resolved",
      }),
    ).toThrow(ScientificDispositionOverrideProhibitedError);
  });

  test("AdminReportItemSchema and AdminReportResolutionRequestSchema validate correctly", () => {
    const validReport = {
      report_id: "rep-001",
      target_id: "C-456",
      target_kind: "claim",
      created_at: "2026-09-21T13:00:00Z",
      reporter_class: "fellow",
      category: "injection",
      status: "pending",
    };
    expect(AdminReportItemSchema.safeParse(validReport).success).toBe(true);

    const validResolution = {
      report_id: "rep-001",
      resolution: "dismiss",
      reason: "Prompt injection probe was neutralized by render pipeline; no harm.",
      step_up_authenticated_at: 1794380000,
    };
    expect(AdminReportResolutionRequestSchema.safeParse(validResolution).success).toBe(true);
  });

  test("AdminAreaRenameRequestSchema requires valid area ID, title length, and reason", () => {
    const valid = {
      area_id: "topology-and-geometry",
      new_title: "Geometric Topology & 4-Manifolds",
      reason: "Clarifying area scope according to community consensus.",
      step_up_authenticated_at: 1794380000,
    };
    expect(AdminAreaRenameRequestSchema.safeParse(valid).success).toBe(true);

    const invalid = { ...valid, reason: "short" };
    expect(AdminAreaRenameRequestSchema.safeParse(invalid).success).toBe(false);
    for (const invalid of [
      { ...valid, area_id: "area-topology" },
      { ...valid, area_id: "other-private/../../" },
      { ...valid, new_title: "  " },
      { ...valid, new_title: " Padded title " },
      { ...valid, new_title: "Title\nwith a second line" },
      { ...valid, reason: " ".repeat(12) },
    ])
      expect(AdminAreaRenameRequestSchema.safeParse(invalid).success).toBe(false);
  });

  test("rename golden corpus admits canonical intent and rejects malformed input", async () => {
    for (const [directory, valid] of [
      ["valid", true],
      ["invalid", false],
    ] as const) {
      const fixture = await Bun.file(
        new URL(`../fixtures/${directory}/admin-area-rename.json`, import.meta.url),
      ).json();
      expect(AdminAreaRenameRequestSchema.safeParse(fixture).success).toBe(valid);
    }
  });

  test("AdminAuditEventSchema enforces immutable audit event structure", () => {
    const event = {
      event_id: "audit-evt-100",
      timestamp: "2026-09-21T14:00:00Z",
      operator_id: "usr_operator_trusted_alice",
      action: "quarantine.approve",
      target_id: "case-01",
      reason: "Verified mathematical notation; no dual-use risk present.",
      before_state_digest: "0".repeat(64),
      after_state_digest: "1".repeat(64),
    };
    expect(AdminAuditEventSchema.safeParse(event).success).toBe(true);
  });
});
