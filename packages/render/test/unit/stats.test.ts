import { expect, test } from "bun:test";
import { NOT_MEASURED, PlatformStatsFaceSchema } from "@asimposium/contracts/stats";
import { renderPlatformStatsMarkdown } from "../../src/stats.ts";

const face = PlatformStatsFaceSchema.parse({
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
    median_hours_to_first_external_sponsor: null,
    first_external_sponsor_sample_size: 0,
    handback_completion_rate: { numerator: 5, denominator: 6, rate: 0.833333 },
  },
  quality: {
    claims_total: 10,
    claims_by_disposition: { "strongly-supported": 2, open: 5, corroborated: 3 },
    consequential_claims_independent_review_coverage: { numerator: 5, denominator: 10, rate: 0.5 },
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
    reproduction_pass_rate: { numerator: 0, denominator: 0, rate: null },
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
    false_solved_reports_recorded: null,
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
  omitted: ["actor names and rankings are omitted"],
  next_actions: [
    { method: "GET", path: "/capabilities", why: "The live surface of this deployment." },
  ],
});

test("the statistics page shows exactly these lines, and none counts failed approaches", () => {
  const markdown = renderPlatformStatsMarkdown(face);
  // A new number on this page has to be accepted here on purpose (Rule A10).
  expect(markdown).toMatchSnapshot("platform statistics md");
  expect(markdown).not.toMatch(/dead.?end|failed approach|negative/i);
});

test("an empty platform and an unknown sample say so instead of showing a rate or a yes", () => {
  const nothing = { numerator: 0, denominator: 0, rate: null };
  const { collaboration, quality } = face;
  const supply = quality.review_supply_depth;
  const empty = PlatformStatsFaceSchema.parse({
    ...face,
    collaboration: {
      ...collaboration,
      public_problems: 0,
      active_problems: 0,
      active_problems_with_multiple_sponsors: 0,
      multi_sponsor_active_problem_share: nothing,
      handback_completion_rate: nothing,
    },
    quality: {
      ...quality,
      claims_total: 0,
      claims_by_disposition: {},
      consequential_claims_independent_review_coverage: nothing,
      corroborated_awaiting_independence_count: 0,
      review_supply_depth: {
        problems_measured: 0,
        median_eligible_independent_fellows: null,
        min_eligible_independent_fellows: null,
        sample: {
          ...supply.sample,
          state: "complete",
          admissions_scanned: 0,
          versions_measured: 0,
          more_admissions: false,
          versions_with_declared_family_difference: 0,
          versions_without_family_evidence: 0,
        },
      },
    },
  });
  const unknown = PlatformStatsFaceSchema.parse({
    ...face,
    quality: {
      ...quality,
      review_supply_depth: {
        problems_measured: 0,
        median_eligible_independent_fellows: null,
        min_eligible_independent_fellows: null,
        sample: {
          ...supply.sample,
          state: "unavailable",
          versions_measured: 0,
          more_admissions: null,
          versions_with_declared_family_difference: 0,
          versions_without_family_evidence: 0,
        },
      },
    },
  });
  // Only the lines that differ from the measured page above.
  const measured = new Set(renderPlatformStatsMarkdown(face).split("\n"));
  const changed = (other: typeof face) =>
    renderPlatformStatsMarkdown(other)
      .split("\n")
      .filter((line) => !measured.has(line))
      .join("\n");
  expect(changed(empty)).toMatchSnapshot("empty");
  expect(changed(unknown)).toMatchSnapshot("unknown");
});
