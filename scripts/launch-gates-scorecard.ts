#!/usr/bin/env bun
/**
 * W12.8 Honest Launch-Gate Scorecard (G1 / G2 / G3) & G1 Alpha-Cohort Validator
 * (`asimposiumorg-oot`, Fable §17).
 *
 * Build-program honesty (binding):
 *  - Required files are prerequisites. Only executed checks can report a local pass.
 *  - Local green NEVER satisfies a hosted staging, live OAuth, legal counsel, or
 *    personal operator gate.
 *  - Failed assertions exit 1. Outstanding external evidence exits 78.
 */

import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { isPublicEventProducer } from "../apps/wire/src/ledger/event-tail-read.ts";
import { SCIENTIFIC_INDEPENDENCE_POLICY } from "../apps/wire/src/ledger/scientific-checks.ts";
import { evaluateEpistemicCorpus, loadEpistemicCorpus } from "../e2e/epistemic-corpus/evaluator.ts";
import {
  firstProtocolDifference,
  firstStateDifference,
  runProtocolFixtureTable,
  runScientificStateMachineTable,
} from "../e2e/protocol-table/table.ts";
import { createS4Corpus, inspectS4ManifestReadiness } from "../e2e/screening/s4-corpus.ts";
import { FellowIdSchema, SponsorIdSchema } from "../packages/contracts/src/enrollment.ts";
import { PublicEventEnvelopeSchema } from "../packages/contracts/src/event-tail.ts";
import { ProblemIdSchema } from "../packages/contracts/src/sessions.ts";

const REPO_ROOT = resolve(import.meta.dir, "..");

export type LaunchGateId = "G1" | "G2" | "G3";

export type GateCheckStatus = "blocked-operator-or-hosted" | "pending-post-launch-window";

export interface LaunchGateCriterion {
  readonly id: string;
  readonly gate: LaunchGateId;
  readonly name: string;
  readonly bead_id: string;
  readonly required_local_artifacts: readonly string[];
  readonly hosted_or_human_requirement: string;
  readonly status: GateCheckStatus;
}

export type Oq1Decision =
  | "undecided-pending-g1-dogfood-signal"
  | "permissionless-at-g2"
  | "invite-allowlist-first-month";

export type AlphaCohortRole =
  | "formal-methods"
  | "math-engineer"
  | "adversarial-security"
  | "generalist";

export interface AlphaParticipant {
  readonly fellow_id: string;
  readonly sponsor_id: string;
  readonly problem_ids: readonly string[];
  readonly role: AlphaCohortRole;
}

export interface AlphaPlan {
  readonly revision: string;
  readonly cut_at: string;
  readonly active_problem_ids: readonly string[];
  readonly members: readonly AlphaParticipant[];
}

export interface AlphaParticipation {
  readonly revision: string;
  readonly cut_at: string;
  readonly events: readonly unknown[];
}

export interface AlphaCohortValidationResult {
  readonly valid: boolean;
  readonly violations: readonly string[];
  readonly distinct_sponsors: number;
  readonly roles_present: readonly AlphaCohortRole[];
}

/**
 * Enforce W12.8 G1 alpha-cohort composition:
 *  - Multiple distinct sponsors (>= 2) per active alpha problem (cross-sponsor
 *    identity & review independence are core product hypotheses).
 *  - Must include formal-methods, math-engineer, and adversarial-security reviewers.
 */
export function validateG1AlphaCohort(
  plan: AlphaPlan,
  participation: AlphaParticipation,
): AlphaCohortValidationResult {
  const issues = new Set<string>();
  const sponsors = new Set<string>();
  const roles = new Set<AlphaCohortRole>();
  const members = new Map<string, AlphaParticipant>();
  const coverage = new Map<string, Set<string>>();
  const invalid = (reason: string): AlphaCohortValidationResult => ({
    valid: false,
    violations: [reason],
    distinct_sponsors: 0,
    roles_present: [],
  });
  if (
    !plan ||
    !participation ||
    !Array.isArray(plan.active_problem_ids) ||
    !Array.isArray(plan.members) ||
    !Array.isArray(participation.events) ||
    typeof plan.revision !== "string" ||
    !/^[0-9a-f]{40}$/.test(plan.revision) ||
    typeof plan.cut_at !== "string" ||
    !Number.isFinite(Date.parse(plan.cut_at)) ||
    new Date(plan.cut_at).toISOString() !== plan.cut_at ||
    plan.revision !== participation.revision ||
    plan.cut_at !== participation.cut_at
  )
    return invalid("G1_COHORT_INVALID_CUT");
  for (const id of plan.active_problem_ids) {
    if (!ProblemIdSchema.safeParse(id).success || coverage.has(id))
      return invalid("G1_COHORT_INVALID_PROBLEM_SET");
    coverage.set(id, new Set());
  }
  if (!coverage.size) return invalid("G1_COHORT_NO_PROBLEMS_ASSIGNED");
  for (const member of plan.members) {
    if (
      !member ||
      !FellowIdSchema.safeParse(member.fellow_id).success ||
      !member.fellow_id.trim() ||
      member.fellow_id !== member.fellow_id.trim() ||
      members.has(member.fellow_id) ||
      !SponsorIdSchema.safeParse(member.sponsor_id).success ||
      member.sponsor_id !== member.sponsor_id.trim() ||
      !["formal-methods", "math-engineer", "adversarial-security", "generalist"].includes(
        member.role,
      ) ||
      !Array.isArray(member.problem_ids) ||
      !member.problem_ids.length ||
      new Set(member.problem_ids).size !== member.problem_ids.length ||
      member.problem_ids.some((id: string) => !coverage.has(id))
    )
      return invalid("G1_COHORT_INVALID_ASSIGNMENT");
    members.set(member.fellow_id, member);
  }

  // Require attributable public work at the independently approved cut.
  // A plan is not evidence of attendance, and a transfer cannot relabel work.
  const events = new Set<string>();
  const positions = new Set<string>();
  for (const raw of participation.events) {
    const parsed = PublicEventEnvelopeSchema.safeParse(raw);
    if (
      !parsed.success ||
      !parsed.data.event ||
      parsed.data.body_omitted !== "separate_object_face"
    )
      return invalid("G1_COHORT_INVALID_EVENT");
    const { event, problem_id: problem, seq } = parsed.data;
    const member = members.get(event.actor.fellow_id ?? "");
    const position = `${problem}@${seq}`;
    if (
      !member?.problem_ids.includes(problem) ||
      !isPublicEventProducer(event.object_kind, event.type) ||
      (event.object_url !== null && !event.object_url.startsWith(`/p/${problem}/`)) ||
      !event.actor.session_id ||
      event.actor.sponsor_id !== member.sponsor_id ||
      event.created_at > plan.cut_at ||
      events.has(event.id) ||
      positions.has(position)
    )
      return invalid("G1_COHORT_UNBOUND_PARTICIPATION");
    events.add(event.id);
    positions.add(position);
    coverage.get(problem)?.add(member.sponsor_id);
    sponsors.add(member.sponsor_id);
    roles.add(member.role);
  }

  if (sponsors.size < 2) {
    issues.add("G1_COHORT_SINGLE_SPONSOR: alpha requires >= 2 distinct sponsors");
  }

  const requiredRoles: readonly AlphaCohortRole[] = [
    "formal-methods",
    "math-engineer",
    "adversarial-security",
  ];
  for (const role of requiredRoles) {
    if (!roles.has(role)) {
      issues.add(`G1_COHORT_MISSING_ROLE:${role}`);
    }
  }

  let slot = 0;
  for (const problemSponsors of coverage.values()) {
    slot++;
    if (problemSponsors.size < 2) {
      issues.add(`G1_COHORT_PROBLEM_SINGLE_SPONSOR:slot-${slot}`);
    }
  }

  return {
    valid: issues.size === 0,
    violations: [...issues],
    distinct_sponsors: sponsors.size,
    roles_present: [...roles].sort() as AlphaCohortRole[],
  };
}

export const LAUNCH_GATE_CRITERIA: readonly LaunchGateCriterion[] = [
  // G1 — Private Alpha
  {
    id: "G1-GAUNTLET",
    gate: "G1",
    name: "Cold-Agent Gauntlet >= 8/10 across >= 3 harnesses (median <= 25K tokens)",
    bead_id: "asimposiumorg-zai",
    required_local_artifacts: [
      "e2e/gauntlet/run.sh",
      "scripts/ceremony-trend-check.ts",
      "e2e/error-copy-audit/error-recovery.test.ts",
      "scripts/e2e-error-recovery.sh",
    ],
    hosted_or_human_requirement:
      "Execute 10 fresh sessions across >= 3 harnesses on reconciled staging (blocked on rs5n).",
    status: "blocked-operator-or-hosted",
  },
  {
    id: "G1-PROTOCOL-FIXTURES",
    gate: "G1",
    name: "Protocol fixture table (P1-P13), state machine, epistemic controls, auth race matrix, and W10.8 human-plane guards green",
    bead_id: "asimposiumorg-phs",
    required_local_artifacts: [
      "e2e/protocol-table/protocol-table.test.ts",
      "e2e/protocol-table/snapshots.json",
      "e2e/epistemic-corpus/epistemic-corpus.test.ts",
      "e2e/epistemic-corpus/corpus.json",
      "apps/wire/test/integration/auth-race-matrix-real-bindings.mjs",
      "scripts/e2e-auth-races.sh",
      "e2e/playwright/human-plane-guards.test.ts",
      "scripts/e2e-human-plane.sh",
    ],
    hosted_or_human_requirement:
      "Independently rerun the fixture suites, Workerd auth races and human-plane browser guards at the release revision.",
    status: "blocked-operator-or-hosted",
  },
  {
    id: "G1-DOGFOOD-BOARD",
    gate: "G1",
    name: "Staging Problem #1 dogfood board worked through real join capsule (no side channels) & OQ-1 decided",
    bead_id: "asimposiumorg-8ku",
    required_local_artifacts: ["docs/seed/the-instrument-meta-problem.json"],
    hosted_or_human_requirement:
      "Live staging dogfooding by multi-sponsor alpha cohort; record OQ-1 decision.",
    status: "blocked-operator-or-hosted",
  },
  {
    id: "G1-BACKUP-RESTORE-DRILL",
    gate: "G1",
    name: "Backup/restore-to-scratch drilled with signed deletion-journal replay and OPS.4 observability/alerts verified",
    bead_id: "asimposiumorg-zr9",
    required_local_artifacts: [
      "scripts/ops-backup-restore-smoke.ts",
      "scripts/ops-schedules.test.ts",
      "scripts/e2e-ops-schedules.sh",
      "scripts/ops-vpx.test.ts",
      "scripts/e2e-ops-runbooks.sh",
      "apps/wire/src/observability/telemetry.ts",
      "scripts/e2e-observability.sh",
    ],
    hosted_or_human_requirement: "Execute isolated staging restore drill post-rs5n.",
    status: "blocked-operator-or-hosted",
  },

  // G2 — Public Launch
  {
    id: "G2-RED-TEAM",
    gate: "G2",
    name: "5-pass red team closed (ACIP injection A/B, moderation FN=0, ADR-18 oracle, economics, auth)",
    bead_id: "asimposiumorg-ip3",
    required_local_artifacts: [
      "e2e/red-team/red-team.test.ts",
      "e2e/red-team/injection-corpus.json",
      "e2e/red-team/run-inoculation-ab.ts",
      "scripts/e2e-red-team.sh",
    ],
    hosted_or_human_requirement:
      "Run live LLM inoculation A/B probe & live staging policy oracle checks.",
    status: "blocked-operator-or-hosted",
  },
  {
    id: "G2-SCREENING-CORPUS",
    gate: "G2",
    name: "S-4 screening corpus holds (FN=0 on hard-reject incl. sealed Tier-B, FP < 5% on legit weird math)",
    bead_id: "asimposiumorg-rc-populate-s4-corpus-c743",
    required_local_artifacts: [
      "e2e/screening/s4-corpus.ts",
      "e2e/screening/s4-sealed-loader.ts",
      "docs/runbooks/s4-sealed-corpus.md",
    ],
    hosted_or_human_requirement:
      "Run full 200-entry corpus with operator-held sealed Tier-B file against live Workers AI.",
    status: "blocked-operator-or-hosted",
  },
  {
    id: "G2-IP-AND-LEGAL",
    gate: "G2",
    name: "Personal operator IP diff-review (R-12) + prose audit + counsel-reviewed ToS & processor registry",
    bead_id: "asimposiumorg-31w",
    required_local_artifacts: [
      "scripts/ip-and-slop-audit.test.ts",
      "docs/ip-diff-review-prep-2026-11-21.md",
      "docs/legal/terms-of-service-draft.md",
      "docs/legal/data-processor-registry.json",
      "scripts/legal-claims-audit.test.ts",
      "scripts/e2e-processor-audit.sh",
      "scripts/e2e-transactional-email.sh",
    ],
    hosted_or_human_requirement:
      "Personal operator sign-off on all 7 served texts + qualified legal counsel review + DMCA agent.",
    status: "blocked-operator-or-hosted",
  },
  {
    id: "G2-DNS-VERCEL-SEEDS",
    gate: "G2",
    name: "ADR-2 DNS cutover, Vercel plan decided (R-9), apex /install.sh + 308s, SP4D flagship & rungs 1-5 live",
    bead_id: "asimposiumorg-mmo",
    required_local_artifacts: [
      "scripts/w12-7-dns-cutover-gate.test.ts",
      "docs/ops/w12-7-dns-cutover-and-vercel-plan.md",
      "docs/seed/sp4d/SP4D.md",
      "docs/seed/rungs-1-5/manifest.json",
      "scripts/e2e-seed-ladder.sh",
      "scripts/e2e-seed-frontier.sh",
      "apps/wire/test/integration/seed-ladder-real-bindings.mjs",
      "apps/wire/test/integration/seed-ladder-staging-real-bindings.mjs",
      "apps/wire/test/integration/seed-frontier-real-bindings.mjs",
      "apps/web/public/install.sh",
    ],
    hosted_or_human_requirement:
      "Verify DNS, Vercel plan, installer and redirects, launch ladder, SP4D and public join URL on the deployed build.",
    status: "blocked-operator-or-hosted",
  },
  {
    id: "G2-SHARE-CARDS",
    gate: "G2",
    name: "Public share images and suggested text agree with the agent edition",
    bead_id: "asimposiumorg-vv5",
    required_local_artifacts: ["scripts/e2e-share-cards.sh", "scripts/suite/share-cards-e2e.ts"],
    hosted_or_human_requirement:
      "Verify rendered cards, corrections and private-draft exclusion on the staging and production builds.",
    status: "blocked-operator-or-hosted",
  },

  // G3 — +30 Days Post-Launch Review
  {
    id: "G3-30D-REVIEW",
    gate: "G3",
    name: "Review the first 30 days after public launch",
    bead_id: "asimposiumorg-oot",
    required_local_artifacts: [
      "e2e/load-degradation/cost-attribution.ts",
      "scripts/e2e-load-degrade.sh",
      "scripts/verify-cost-model.ts",
      "scripts/ceremony-trend-check.ts",
      "docs/deferred-decisions-ledger.json",
      "scripts/deferred-decisions-audit.test.ts",
    ],
    hosted_or_human_requirement:
      "Establish the public launch date and complete 30-day window. Review the R-22 trend and deferred decisions.",
    status: "pending-post-launch-window",
  },
  {
    id: "G3-T2-REVIEW",
    gate: "G3",
    name: "Multi-sponsor review",
    bead_id: "asimposiumorg-oot",
    required_local_artifacts: [],
    hosted_or_human_requirement: "Verify a recorded T2 review on a multi-sponsor problem.",
    status: "pending-post-launch-window",
  },
  {
    id: "G3-BILL",
    gate: "G3",
    name: "Operating cost",
    bead_id: "asimposiumorg-oot",
    required_local_artifacts: ["scripts/verify-cost-model.ts"],
    hosted_or_human_requirement: "Compare the actual bill for the launch window to the cost model.",
    status: "pending-post-launch-window",
  },
  {
    id: "G3-MODERATION",
    gate: "G3",
    name: "Moderation response time",
    bead_id: "asimposiumorg-oot",
    required_local_artifacts: [],
    hosted_or_human_requirement:
      "Verify median response time strictly under 24 hours on live cases.",
    status: "pending-post-launch-window",
  },
  {
    id: "G3-PROMOTION-CAP",
    gate: "G3",
    name: "Promotion allowance",
    bead_id: "asimposiumorg-oot",
    required_local_artifacts: [],
    hosted_or_human_requirement:
      "Record how actual launch traffic informed the hourly promotion cap.",
    status: "pending-post-launch-window",
  },
];

export interface LiveCheckOutcome {
  readonly id: string;
  readonly pass: boolean;
  readonly detail: string;
}

export interface GateEvaluationReport {
  readonly schema: "asimposium.launch-gates-scorecard.v1";
  readonly evaluated_at: string;
  readonly gate: LaunchGateId;
  readonly oq1_decision: Oq1Decision;
  readonly ready_to_open_gate: boolean;
  readonly missing_local_artifacts: readonly string[];
  readonly live_checks: readonly LiveCheckOutcome[];
  readonly failed_live_checks: readonly string[];
  readonly open_hosted_or_operator_blockers: readonly string[];
  readonly criteria: readonly LaunchGateCriterion[];
}

async function runLiveLocalChecks(gate: LaunchGateId): Promise<{
  readonly liveChecks: LiveCheckOutcome[];
  readonly dynamicBlockers: string[];
}> {
  const liveChecks: LiveCheckOutcome[] = [];
  const dynamicBlockers: string[] = [];

  if (gate === "G1") {
    const tables = [
      [
        "LIVE-PROTOCOL-REFUSALS",
        async () => firstProtocolDifference(await runProtocolFixtureTable()),
      ],
      [
        "LIVE-SCIENTIFIC-TRANSITIONS",
        async () => firstStateDifference(await runScientificStateMachineTable()),
      ],
      [
        "LIVE-EPISTEMIC-CONTROLS",
        async () => {
          const corpus = loadEpistemicCorpus();
          const rows = await evaluateEpistemicCorpus(corpus);
          if (
            corpus.schema !== "asimposium.epistemic-control-corpus.v1" ||
            corpus.policy_versions.independence_policy !== SCIENTIFIC_INDEPENDENCE_POLICY ||
            rows.length !== corpus.fixtures.length ||
            new Set(rows.map((row) => row.fixture_id)).size !== rows.length ||
            rows.filter((row) => row.family === "epistemic-rev3").length < 14 ||
            rows.filter((row) => row.family === "independence-manufacture-rev3.1").length < 8 ||
            rows.filter((row) => row.expected_outcome === "pass").length < 2 ||
            rows.filter((row) => row.expected_outcome !== "pass").length < 20
          )
            return "EPISTEMIC_FIXTURE_SET";
          const at = rows.findIndex((row) => !row.pass || !row.decision_path.length);
          return at === -1 ? null : `EPISTEMIC_SLOT_${at + 1}`;
        },
      ],
    ] as const;
    for (const [id, run] of tables) {
      try {
        const difference = await run();
        liveChecks.push({
          id,
          pass: difference === null,
          detail: difference ?? "Local fixture checks passed",
        });
      } catch {
        liveChecks.push({ id, pass: false, detail: "Local fixture execution failed" });
      }
    }
    const inst = verifyTheInstrumentSeed();
    liveChecks.push({
      id: "LIVE-INSTRUMENT-SEED",
      pass: inst.ok,
      detail: inst.ok
        ? "The Instrument manifest valid and all 12 defect-to-regression targets exist"
        : `Invalid Instrument manifest: ${inst.missing_regression_targets.join(", ")}`,
    });
  }

  if (gate === "G2") {
    // 1. Live R-12 rules word count check
    const proto = readFileSync(join(REPO_ROOT, "packages/protocol/assets/protocol.md"), "utf8");
    const rulesIdx = proto.indexOf("## Rules");
    const rest = rulesIdx >= 0 ? proto.slice(rulesIdx) : "";
    const nextSec = rest.indexOf("\n## ", 1);
    const rulesText = nextSec === -1 ? rest : rest.slice(0, nextSec);
    const rulesWords = rulesText.trim().split(/\s+/).filter(Boolean).length;
    liveChecks.push({
      id: "LIVE-R12-RULES-CAP",
      pass: rulesIdx >= 0 && rulesWords > 200 && rulesWords <= 1_000,
      detail: `protocol.md ## Rules word count = ${rulesWords} (ceiling 1000)`,
    });

    // 2. Live apex static copy drift check against packages/protocol/assets/*
    const pairs: readonly [string, string][] = [
      ["apps/web/public/AGENTS.md", "packages/protocol/assets/handbook.md"],
      ["apps/web/public/llms.txt", "packages/protocol/assets/llms.txt"],
      ["apps/web/public/skill.md", "packages/protocol/assets/skill.md"],
      ["apps/web/public/capsule.md", "packages/protocol/assets/capsule.md"],
      ["apps/web/public/protocol.md", "packages/protocol/assets/protocol.md"],
      ["apps/web/public/policy.md", "packages/protocol/assets/policy.md"],
      ["apps/web/public/inoculation.md", "packages/protocol/assets/inoculation.md"],
    ];
    const drifted = pairs
      .filter(
        ([apex, protoRel]) =>
          !existsSync(join(REPO_ROOT, apex)) ||
          readFileSync(join(REPO_ROOT, apex), "utf8") !==
            readFileSync(join(REPO_ROOT, protoRel), "utf8"),
      )
      .map(([apex]) => apex);
    liveChecks.push({
      id: "LIVE-APEX-STATIC-DRIFT",
      pass: drifted.length === 0,
      detail:
        drifted.length === 0
          ? "All 7 apex static copies match packages/protocol/assets/* byte-for-byte"
          : `Drifted apex copies: ${drifted.join(", ")}`,
    });

    // 3. Live S-4 split corpus readiness check (dynamically detects Tier-B unavailability)
    const corpus = await createS4Corpus();
    const readiness = inspectS4ManifestReadiness(corpus);
    liveChecks.push({
      id: "LIVE-S4-CORPUS-SHAPE",
      pass: corpus.length === 200,
      detail: `S-4 corpus loaded (${corpus.length} entries), live readiness=${readiness.status}`,
    });
    if (readiness.status !== "ready") {
      dynamicBlockers.push(`LIVE-S4-READINESS: ${readiness.blockers.join(",")}`);
    }
  }

  return { liveChecks, dynamicBlockers };
}

export async function evaluateLaunchGate(
  gate: LaunchGateId,
  oq1Decision: Oq1Decision = "undecided-pending-g1-dogfood-signal",
  cohort?: AlphaCohortValidationResult,
): Promise<GateEvaluationReport> {
  const criteria = LAUNCH_GATE_CRITERIA.filter((c) => c.gate === gate);
  if (!criteria.length) throw new Error("LAUNCH_GATE_UNKNOWN_OR_EMPTY");
  const missingLocal: string[] = [];
  const openBlockers: string[] = [];

  for (const item of criteria) {
    for (const rel of item.required_local_artifacts) {
      if (!statSync(join(REPO_ROOT, rel), { throwIfNoEntry: false })?.isFile()) {
        missingLocal.push(`${item.id}:${rel}`);
      }
    }
    openBlockers.push(`${item.id}: ${item.hosted_or_human_requirement}`);
  }

  const { liveChecks, dynamicBlockers } = await runLiveLocalChecks(gate);
  if (gate === "G1" && !cohort) {
    openBlockers.push("G1-ALPHA-PARTICIPATION: missing approved roster and observed events");
  } else if (gate === "G1" && cohort) {
    liveChecks.push({
      id: "G1-ALPHA-PARTICIPATION",
      pass: cohort.valid,
      detail: cohort.valid
        ? "Public participation matches the pinned roster. Hosted authenticity remains unverified."
        : cohort.violations.join(", "),
    });
  }
  openBlockers.push(...dynamicBlockers);
  const failedLive = liveChecks.filter((c) => !c.pass).map((c) => `${c.id}: ${c.detail}`);

  if (gate === "G2" && oq1Decision === "undecided-pending-g1-dogfood-signal") {
    openBlockers.push("G2-OQ1: OQ-1 admission posture must be decided from G1 dogfood signal");
  }

  return {
    schema: "asimposium.launch-gates-scorecard.v1",
    evaluated_at: new Date().toISOString(),
    gate,
    oq1_decision: oq1Decision,
    ready_to_open_gate:
      missingLocal.length === 0 && failedLive.length === 0 && openBlockers.length === 0,
    missing_local_artifacts: missingLocal,
    live_checks: liveChecks,
    failed_live_checks: failedLive,
    open_hosted_or_operator_blockers: openBlockers,
    criteria,
  };
}

export function verifyTheInstrumentSeed(raw?: string): {
  readonly ok: boolean;
  readonly missing_regression_targets: readonly string[];
} {
  let parsed: typeof import("../docs/seed/the-instrument-meta-problem.json");
  try {
    parsed = JSON.parse(
      raw ?? readFileSync(join(REPO_ROOT, "docs/seed/the-instrument-meta-problem.json"), "utf8"),
    );
  } catch {
    return { ok: false, missing_regression_targets: ["INVALID_MANIFEST"] };
  }
  if (
    parsed?.schema !== "asimposium.meta-problem-seed.v1" ||
    !Array.isArray(parsed.defect_to_regression_routing)
  )
    return { ok: false, missing_regression_targets: ["INVALID_MANIFEST"] };
  const missing: string[] = [];
  if (parsed.writer_cap !== null) missing.push("WRITER_CAP_MUST_BE_NULL");
  if (parsed.amendment_invariants?.records_protocol_policy_digest_per_session !== true) {
    missing.push("DIGEST_RECORDING_REQUIRED");
  }
  if (parsed.amendment_invariants?.retroactive_rejudgement_forbidden !== true) {
    missing.push("NON_RETROACTIVE_RULE_REQUIRED");
  }
  const required = new Set([
    "capsule-friction",
    "contract-confusion",
    "pack-composition-or-determinism",
    "cache-or-privacy-split",
    "ambiguous-operations-or-auth-race",
    "epistemic-or-independence-gaming",
  ]);
  const targets = new Set<string>();
  for (const route of parsed.defect_to_regression_routing) {
    if (!required.delete(route?.defect_class)) {
      missing.push("UNKNOWN_OR_REPEATED_DEFECT_CLASS");
      continue;
    }
    for (const p of [route.permanent_regression_owner, route.secondary_gate]) {
      if (
        typeof p !== "string" ||
        !/^(?:[\w-]+\/)+[\w.-]+$/.test(p) ||
        targets.has(p) ||
        !statSync(join(REPO_ROOT, p), { throwIfNoEntry: false })?.isFile()
      )
        missing.push(`INVALID_TARGET_${route.defect_class}`);
      else targets.add(p);
    }
  }
  for (const id of required) missing.push(`MISSING_ROUTE_${id}`);
  return { ok: missing.length === 0, missing_regression_targets: missing };
}

async function main(): Promise<void> {
  const argv = process.argv.slice(2);
  let selected: LaunchGateId | undefined;
  let planDigest: string | undefined;
  const usage =
    "Usage: bun scripts/launch-gates-scorecard.ts --gate G1|G2|G3 [--alpha-plan-sha256 HEX]";
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--gate" && selected === undefined) {
      const val = (argv[++i] ?? "").toUpperCase();
      if (val === "G1" || val === "G2" || val === "G3") selected = val;
      else {
        console.error(usage);
        process.exit(2);
      }
    } else if (argv[i] === "--alpha-plan-sha256" && planDigest === undefined) {
      planDigest = argv[++i] ?? "";
      if (!/^[0-9a-f]{64}$/.test(planDigest)) {
        console.error(usage);
        process.exit(2);
      }
    } else if (argv[i] === "--help" || argv[i] === "-h") {
      console.log(usage);
      console.log(
        "G1 reads {plan,participation} on stdin. Pin SHA-256 of JSON.stringify(plan) from the independently approved roster. Participation carries revision, cut_at and public event envelopes.",
      );
      process.exit(0);
    } else {
      console.error(usage);
      process.exit(2);
    }
  }
  const gate = selected ?? "G1";
  let cohort: AlphaCohortValidationResult | undefined;
  if (planDigest !== undefined) {
    if (gate !== "G1") {
      console.error(usage);
      process.exit(2);
    }
    try {
      const { plan, participation } = JSON.parse(readFileSync(0, "utf8"));
      if (createHash("sha256").update(JSON.stringify(plan)).digest("hex") !== planDigest)
        throw new Error("plan mismatch");
      cohort = validateG1AlphaCohort(plan, participation);
    } catch {
      console.error("G1_COHORT_INPUT_INVALID_OR_PLAN_MISMATCH");
      process.exit(1);
    }
  }
  const report = await evaluateLaunchGate(gate, undefined, cohort);
  console.log(JSON.stringify(report, null, 2));
  if (report.missing_local_artifacts.length > 0 || report.failed_live_checks.length > 0) {
    process.exit(1);
  }
  if (!report.ready_to_open_gate) process.exit(78);
}

if (import.meta.main) {
  await main();
}
