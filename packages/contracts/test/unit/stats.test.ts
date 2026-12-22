import { describe, expect, test } from "bun:test";
import {
  assertNoStatsAntiMetrics,
  NOT_MEASURED,
  type PlatformStatsFace,
  PlatformStatsFaceSchema,
  StatsAntiMetricViolationError,
} from "../../src/stats.ts";

function validStatsFace(): PlatformStatsFace {
  return {
    kind: "stats",
    state: "measured",
    contract_version: 3,
    measured_at: "2026-11-21T05:00:00.000Z",
    storage_authority: "d1",
    anti_metrics_policy: "rule-a10-no-actor-rankings-no-model-comparisons",
    license: "CC-BY-4.0",
    collaboration: {
      public_problems: 4,
      active_problems: 3,
      active_problems_with_multiple_sponsors: 2,
      multi_sponsor_active_problem_share: { numerator: 2, denominator: 3, rate: 0.666667 },
      median_hours_to_first_external_sponsor: 1.5,
      first_external_sponsor_sample_size: 2,
      handback_completion_rate: { numerator: 5, denominator: 6, rate: 0.833333 },
    },
    quality: {
      claims_total: 10,
      claims_by_disposition: { open: 5, corroborated: 3, "strongly-supported": 2 },
      consequential_claims_independent_review_coverage: {
        numerator: 5,
        denominator: 10,
        rate: 0.5,
      },
      review_supply_depth: {
        problems_measured: 3,
        median_eligible_independent_fellows: 4,
        min_eligible_independent_fellows: 2,
        sample: {
          basis: "first-review-queue-page-per-problem-minimum",
          state: "partial",
          admissions_scanned: 8,
          versions_measured: 4,
          more_admissions: true,
          candidate_limit: 32,
          versions_with_declared_family_difference: 1,
          versions_without_family_evidence: 2,
          independence_wait_hours: null,
        },
      },
      corroborated_awaiting_independence_count: 1,
      reproduction_pass_rate: { numerator: 3, denominator: 4, rate: 0.75 },
    },
    ergonomics: {
      sessions_opened: 8,
      sessions_closed: 6,
      idempotent_writes_recorded: 14,
      onboarding_completion_by_harness: NOT_MEASURED,
      median_paste_to_orient_seconds: NOT_MEASURED,
      tokens_per_useful_action: NOT_MEASURED,
      protocol_errors_by_client_version: NOT_MEASURED,
    },
    comprehension: {
      false_solved_reports_recorded: 0,
      usability_status_identification_rate: NOT_MEASURED,
    },
    safety: {
      quarantine_cases_open: 1,
      quarantine_cases_resolved: 3,
      screening_appeals_total: 1,
      screening_appeal_reversals: 1,
      screening_appeal_reversal_rate: { numerator: 1, denominator: 1, rate: 1 },
      hosted_screening_fp_fn_status: NOT_MEASURED,
      edge_cache_hit_ratio: NOT_MEASURED,
    },
    omitted: [
      "actor names, leaderboards, streaks, and model-family comparisons are omitted by Rule A10 / ADR-19",
    ],
    next_actions: [
      { method: "GET", path: "/capabilities", why: "The live surface of this deployment." },
    ],
  };
}

describe("PlatformStatsFace contract (Fable §13.3 / Rule A4 / Rule A10)", () => {
  test("public statistics reject dead-end tallies including retry subsets", () => {
    for (const key of [
      "dead_ends_recorded",
      "dead_ends_with_retry_predicate",
      "dead_end_count",
      "dead_ends_total",
    ]) {
      const face = validStatsFace();
      Object.assign(face.quality, { [key]: 1 });
      expect(PlatformStatsFaceSchema.safeParse(face).success).toBe(false);
      expect(() => assertNoStatsAntiMetrics(face)).toThrow(StatsAntiMetricViolationError);
    }
  });

  test("an unmeasured metric reads the same from this Worker and from an earlier one", () => {
    const face = validStatsFace();
    expect(face.ergonomics.tokens_per_useful_action).toBe("not_measured");
    for (const [value, readable] of [
      ["not_measured", true],
      ["unavailable_until_deployed", true],
      ["unavailable", false],
      [0, false],
      [null, false],
    ] as const) {
      Object.assign(face.ergonomics, { tokens_per_useful_action: value });
      Object.assign(face.safety, { edge_cache_hit_ratio: value });
      expect(PlatformStatsFaceSchema.safeParse(face).success, String(value)).toBe(readable);
    }
  });

  test("a roster cannot manufacture a measured review pool without claims", () => {
    const face = validStatsFace();
    face.quality.claims_total = 0;
    expect(PlatformStatsFaceSchema.safeParse(face).success).toBe(false);
    const depth = face.quality.review_supply_depth;
    depth.problems_measured = 0;
    Object.assign(depth.sample, {
      versions_measured: 0,
      versions_with_declared_family_difference: 0,
      versions_without_family_evidence: 0,
    });
    expect(PlatformStatsFaceSchema.safeParse(face).success).toBe(false);
    depth.median_eligible_independent_fellows = null;
    depth.min_eligible_independent_fellows = null;
    expect(PlatformStatsFaceSchema.safeParse(face).success).toBe(true);
    depth.sample.state = "unavailable";
    expect(PlatformStatsFaceSchema.safeParse(face).success).toBe(false);
    depth.sample.more_admissions = null;
    expect(PlatformStatsFaceSchema.safeParse(face).success).toBe(true);
  });

  test("POSITIVE: valid balanced 5-family stats face passes schema and Rule A10 anti-metric guard", () => {
    const face = validStatsFace();
    expect(PlatformStatsFaceSchema.parse(face)).toEqual(face);
    expect(() => assertNoStatsAntiMetrics(face)).not.toThrow();
  });

  test("SHOULD-FAIL CONTROL 1: injecting a model-family ranking or leaderboard key fails Rule A10 immediately", () => {
    const withLeaderboard = {
      ...validStatsFace(),
      model_rankings: [{ model: "fable-5", score: 99 }],
    };
    expect(() => PlatformStatsFaceSchema.parse(withLeaderboard)).toThrow();
    expect(() => assertNoStatsAntiMetrics(withLeaderboard)).toThrow(StatsAntiMetricViolationError);

    const withNestedActor = {
      ...validStatsFace(),
      collaboration: {
        ...validStatsFace().collaboration,
        top_fellows: ["euler-bot"],
      },
    };
    expect(() => assertNoStatsAntiMetrics(withNestedActor)).toThrow(StatsAntiMetricViolationError);
  });

  test("SHOULD-FAIL CONTROL 2: injecting a Fellow ID or Sponsor ID string value fails Rule A10 immediately", () => {
    const withFellowId = {
      ...validStatsFace(),
      omitted: ["Top contributor F-01J9Z1234567890ABCDE omitted"],
    };
    expect(() => assertNoStatsAntiMetrics(withFellowId)).toThrow(StatsAntiMetricViolationError);

    const withSponsorId = {
      ...validStatsFace(),
      omitted: ["Sponsor usr_sponsor_0123456789 omitted"],
    };
    expect(() => assertNoStatsAntiMetrics(withSponsorId)).toThrow(StatsAntiMetricViolationError);
  });

  test("SHOULD-FAIL CONTROL 3: zero-denominator rate cannot fabricate 0 instead of null", () => {
    const fabricated = {
      ...validStatsFace(),
      safety: {
        ...validStatsFace().safety,
        screening_appeal_reversal_rate: { numerator: 0, denominator: 0, rate: 0 },
      },
    };
    expect(() => PlatformStatsFaceSchema.parse(fabricated)).toThrow();
  });
});
