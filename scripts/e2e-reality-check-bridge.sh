#!/usr/bin/env bash
# End-to-end local multi-actor Reality-Check Bridge verification & pre-deploy
# dry-run gate (Stages A-F, beads asimposiumorg-rc-final-bridge-e2e-gate-uxmh
# and asimposiumorg-rc1217-final-bridge-integration-gate-iwoj).
#
# Emits deterministic secret-safe NDJSON step trace (`step`, `duration_ms`,
# `verdict`, `failures[]`) and a final summary with an explicit local-vs-hosted
# no-claim boundary.
#
# Usage:
#   bash scripts/e2e-reality-check-bridge.sh [--quick] [--verify-regressions]
#
# Flags:
#   --quick               Skip the ~90s local Workerd gauntlet reference run
#                         (still runs all Stage A-F tests + loopback staging).
#   --verify-regressions  Also execute the 10 zero-mutation planted-regression
#                         should-fail controls (4 baseline + 6 Dec 17 classes)
#                         and verify every one fails cleanly nonzero.
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

QUICK=0
VERIFY_REGRESSIONS=0
for arg in "$@"; do
  case "$arg" in
    --quick) QUICK=1 ;;
    --verify-regressions) VERIFY_REGRESSIONS=1 ;;
    --help|-h)
      sed -n '2,18p' "$0"
      exit 0
      ;;
    *)
      echo "{\"type\":\"error\",\"code\":\"UNKNOWN_ARGUMENT\",\"arg\":\"$arg\"}" >&2
      exit 64
      ;;
  esac
done

now_ms() {
  bun -e 'console.log(Date.now())'
}

FAIL_COUNT=0
PASS_COUNT=0
FAILED_STEPS=()

run_step() {
  local step_name="$1"
  shift
  local t0 t1 dur rc out
  t0="$(now_ms)"
  set +e
  out="$("$@" 2>&1)"
  rc=$?
  set -e
  t1="$(now_ms)"
  dur=$((t1 - t0))
  if [[ "$rc" -eq 0 ]]; then
    PASS_COUNT=$((PASS_COUNT + 1))
    printf '{"type":"step","step":"%s","duration_ms":%d,"exit_code":0,"verdict":"pass","failures":[]}\n' \
      "$step_name" "$dur"
  else
    FAIL_COUNT=$((FAIL_COUNT + 1))
    FAILED_STEPS+=("$step_name")
    local snippet_json
    snippet_json="$(printf '%s' "$out" | bun -e '
      const raw = await new Response(Bun.stdin.stream()).text();
      const tail = raw.split(/\r?\n/).slice(-6).join(" ")
        .replace(/asimp_ag_[A-Za-z0-9_-]+/g, "[REDACTED_TOKEN]")
        .replace(/v1\.[A-Za-z0-9_-]{8,}/g, "[REDACTED_SECRET]")
        .slice(0, 400);
      console.log(JSON.stringify(tail));
    ')"
    printf '{"type":"step","step":"%s","duration_ms":%d,"exit_code":%d,"verdict":"fail","failures":[%s]}\n' \
      "$step_name" "$dur" "$rc" "$snippet_json"
  fi
}

# ── Stage A: Pre-Deploy Readiness, Bindings, Bundle Purity & CI Readiness ────
run_step "stage_a_infra_validators" \
  bash -c 'bun infra/validate-environments.mjs && bun infra/validate-scaffold.mjs && bun infra/generate-wrangler.mjs --check'

run_step "stage_a_prod_bundle_exclusions" \
  bash -c 'cd apps/wire && bun test --timeout=60000 ./test/unit/deploy-bundle-exclusions.test.ts'

run_step "stage_a_ci_readiness_check" \
  bun test --timeout=30000 ./scripts/suite/e2e-ci-pipeline.test.ts

# ── Stage B: Contracts, Ontology, Render/TOON, Protocol, Wire Bridge Suites ─
run_step "stage_b_contracts_drift_and_ontology" \
  bash -c 'bun run --filter @asimposium/contracts check:drift && cd packages/contracts && bun test --timeout=30000 ./test/contract/ontology-consumers.test.ts ./test/unit/public-watch.test.ts'

run_step "stage_b_render_and_protocol" \
  bash -c 'bun run --filter @asimposium/render test && bun run --filter @asimposium/protocol test'

run_step "stage_b_wire_bridge_subsystems" \
  bash -c 'cd apps/wire && bun test --timeout=60000 ./test/unit/public-moves.test.ts ./test/unit/herald-human-workshop-rooms.test.ts ./test/unit/outbox-consumers.test.ts ./test/unit/outbox-bijection.test.ts ./test/unit/problem-and-export-log.test.ts ./test/unit/typestate-and-registries.test.ts ./test/unit/screening-eprocess.test.ts ./test/unit/pack-delta-and-include-pack.test.ts ./test/unit/write-ops-log.test.ts ./test/security/ifc-lattice.test.ts ./test/unit/synthesis-draft-famous-resolve.test.ts ./test/unit/problem-resolution-lifecycle.test.ts ./test/unit/stats.test.ts ./test/unit/screening-appeals-http.test.ts ./test/unit/public-write-quota-routes.test.ts ./test/unit/discovery-generation.test.ts'

run_step "stage_b_m02_pbt_and_differential_oracles" \
  bash -c 'bun test /dev/null --timeout=120000 ./e2e/property-suite/invariants.property.test.ts ./e2e/property-suite/shrinking-oracles.property.test.ts'

run_step "stage_b_s2_source_closure" \
  bash -c 'cd apps/wire && bun test --timeout=30000 ./test/unit/s2-krater-harness.test.ts -t "declared source list is closed"'

# ── Stage C: Cold-Agent Gauntlet (Staging Rehearsal + Real Local Workerd) ──
run_step "stage_c_gauntlet_staging_and_unit" \
  bash -c 'cd e2e/gauntlet && bun test --timeout=30000 ./staging-product-flow.test.ts ./orchestrate.test.ts ./gemini-sandbox.test.ts ./harness-agent.test.ts ./state-verdict.test.ts ./scorecard.test.ts ./token-accounting.test.ts ./token-accounting-codex.test.ts'

if [[ "$QUICK" -eq 0 ]]; then
  run_step "stage_c_gauntlet_local_workerd_12_cases" \
    bash e2e/gauntlet/run.sh --target local
fi

# ── Stage D/E: Agora Human UI, Diptych, Scholarly, Security & Herald Clients ─
run_step "stage_de_agora_bridge_tests" \
  bash -c 'cd apps/web && bun test --timeout=30000 ./test/unit/proxy-wrong-principal-and-report.test.ts ./test/unit/join-paste.test.ts ./test/unit/agora-scientific-wiring.test.tsx ./test/unit/protocol-admin.test.ts ./test/unit/public-ledger.test.ts ./test/unit/public-watch.test.ts ./test/unit/workshop-watch.test.ts ./test/unit/screening-appeal-transport.test.ts ./test/contract/agora-package.test.ts'

# ── Stage F: Ops, Cost Model, Artifact Archival, Beads Graph Hygiene ───────
run_step "stage_f_ops_archival_cost_and_beads_graph" \
  bash -c 'bun test --timeout=30000 ./scripts/check-beads-graph.test.ts ./scripts/archive-e2e-artifacts.test.ts ./scripts/verify-cost-model.test.ts ./scripts/suite/e2e-gate-fail-closed.test.ts && bun run scripts/check-beads-graph.ts && bash scripts/e2e-ops-runbooks.sh --local && bash scripts/e2e-error-recovery.sh --local'

# ── Planted-Regression Should-Fail Controls (10x, Zero Repo Mutation) ──────
if [[ "$VERIFY_REGRESSIONS" -eq 1 ]]; then
  run_step "planted_regression_controls_10x" \
    bun -e '
import { spawnSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { auditBeadsGraph } from "./scripts/check-beads-graph.ts";
import { validateStagingAgentOrigin } from "./e2e/gauntlet/staging-product-flow.mjs";
import { scoreGauntlet } from "./e2e/gauntlet/scorecard.ts";
import { createApp } from "./apps/wire/src/app.ts";
import { OUTBOX_LAUNCH_KINDS, OUTBOX_PRODUCERS } from "./apps/wire/src/krater/outbox-consumers.ts";
import {
  assertPackCandidateIfc,
  flowToSink,
  IfcViolationError,
  ifcViolationResponse,
  stampIfcTag,
} from "./apps/wire/src/ifc/lattice.ts";

// 1. Production origin passed to staging Gauntlet MUST fail closed (exit 64).
const prod = spawnSync(process.execPath, ["e2e/gauntlet/run-gauntlet.ts"], {
  encoding: "utf8",
  env: { ...process.env, ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://a.asimposium.org" },
});
if (prod.status !== 64 || !prod.stdout.includes("STAGING_ORIGIN_PRODUCTION_FORBIDDEN")) {
  throw new Error("regression-1 failed: production origin was not refused fail-closed");
}

// 2. Validate origin helper refuses canonical production origin.
if (validateStagingAgentOrigin("https://asimposium.org").ok !== false) {
  throw new Error("regression-2 failed: apex origin was not refused");
}

// 3. Ungated launch target MUST fail Beads graph audit.
const graph = auditBeadsGraph(
  [
    { id: "asimposiumorg-rs5n", title: "OPERATOR ACTION: deploy", status: "open", issue_type: "task", priority: 0 },
    { id: "asimposiumorg-7ft", title: "S-7 G0 exit", status: "open", issue_type: "task", priority: 1 },
    { id: "asimposiumorg-oot", title: "W12.8 Launch gates", status: "open", issue_type: "task", priority: 1 },
  ],
  [{ issue_id: "asimposiumorg-7ft", depends_on_id: "asimposiumorg-rs5n", type: "blocks" }],
);
if (graph.ok !== false || !graph.violations.some((v) => v.code === "LAUNCH_GATE_UNGATED")) {
  throw new Error("regression-3 failed: ungated launch target passed audit");
}

// 4. 7/10 gauntlet completions MUST fail scorecard.
const sc = scoreGauntlet(
  Array.from({ length: 10 }, (_, i) => ({
    attemptIndex: i,
    harness: ["claude-code", "codex", "gemini"][i % 3],
    completed: i < 7,
    tokensUsed: 12000,
    stageReached: i < 7 ? "closed" : "pack_read",
  })),
);
if (sc.passed !== false) {
  throw new Error("regression-4 failed: 7/10 gauntlet cohort falsely passed");
}

// 5 (iwoj a). 3b9 <-> ksq parent-child cycle + blocked-parent leaf MUST fail auditBeadsGraph.
const cycleGraph = auditBeadsGraph(
  [
    { id: "asimposiumorg-3b9", title: "Parent epic", status: "open", issue_type: "epic", priority: 1 },
    { id: "asimposiumorg-ksq", title: "Child task", status: "open", issue_type: "task", priority: 1 },
    { id: "asimposiumorg-blocker", title: "External blocker", status: "open", issue_type: "task", priority: 0 },
    { id: "asimposiumorg-leaf", title: "Leaf under blocked parent", status: "open", issue_type: "task", priority: 2 },
  ],
  [
    { issue_id: "asimposiumorg-ksq", depends_on_id: "asimposiumorg-3b9", type: "parent-child" },
    { issue_id: "asimposiumorg-3b9", depends_on_id: "asimposiumorg-ksq", type: "blocks" },
    { issue_id: "asimposiumorg-3b9", depends_on_id: "asimposiumorg-blocker", type: "blocks" },
    { issue_id: "asimposiumorg-leaf", depends_on_id: "asimposiumorg-3b9", type: "parent-child" },
  ],
);
if (
  cycleGraph.ok !== false ||
  !cycleGraph.violations.some(
    (v) => v.code === "DEPENDENCY_CYCLE" || v.code === "EPIC_BLOCKS_OWN_CHILD",
  )
) {
  throw new Error("regression-5 failed: 3b9<->ksq parent-child cycle was not caught");
}

// 6 (iwoj b). HTTP 200 v1 stats fallback without Cache-Control: private, no-store MUST fail guard,
// and live Worker /stats.json fallback MUST emit private, no-store (and 503 on DB failure).
const assertStatsFallbackCacheSafety = (status: number, cacheControl: string | null): boolean => {
  if (status === 200) {
    const cc = (cacheControl ?? "").toLowerCase();
    return cc.includes("private") && cc.includes("no-store");
  }
  return status === 503 && (cacheControl ?? "").toLowerCase().includes("no-store");
};
if (assertStatsFallbackCacheSafety(200, "public, max-age=60") !== false) {
  throw new Error("regression-6a failed: cacheable HTTP 200 stats fallback was not rejected");
}
const app = createApp();
const liveStatsFallback = await app.request("https://a.asimposium.org/stats.json");
if (!assertStatsFallbackCacheSafety(liveStatsFallback.status, liveStatsFallback.headers.get("cache-control"))) {
  throw new Error("regression-6b failed: live /stats.json fallback violated private, no-store discipline");
}
const brokenDb = {
  prepare: () => {
    throw new Error("SIMULATED_D1_OUTAGE");
  },
} as unknown as NonNullable<Parameters<typeof app.request>[2]>["DB"];
const liveStatsError = await app.request("https://a.asimposium.org/stats.json", undefined, { DB: brokenDb });
if (liveStatsError.status !== 503 || !(liveStatsError.headers.get("cache-control") ?? "").includes("no-store")) {
  throw new Error("regression-6c failed: live /stats.json DB failure did not fail closed with 503 + no-store");
}

// 7 (iwoj c). Invalid "Wed, 31 Dec 2026 23:59:59 GMT" Sunset header (Thursday weekday bug)
// MUST fail RFC 9110 IMF-fixdate check, while live 0.1.0 Sunset header passes it.
const isCanonicalRfc9110Date = (raw: string | null): boolean => {
  if (!raw) return false;
  const parsed = new Date(raw);
  return !Number.isNaN(parsed.getTime()) && parsed.toUTCString() === raw;
};
if (isCanonicalRfc9110Date("Wed, 31 Dec 2026 23:59:59 GMT") !== false) {
  throw new Error("regression-7a failed: invalid Wed 31 Dec 2026 Sunset weekday was not caught");
}
const v010Res = await app.request("https://a.asimposium.org/capabilities", {
  headers: { "asimp-protocol-version": "0.1.0" },
});
if (!isCanonicalRfc9110Date(v010Res.headers.get("sunset"))) {
  throw new Error("regression-7b failed: live 0.1.0 Sunset header is not canonical RFC 9110 IMF-fixdate");
}

// 8 (iwoj d). Unproduced OutboxJobKind MUST fail bijection check closed.
const validateOutboxBijection = (
  kinds: readonly string[],
  producers: Readonly<Record<string, { readonly disposition: string }>>,
): string[] => {
  const errors: string[] = [];
  for (const kind of kinds) {
    const spec = producers[kind];
    if (!spec || typeof spec.disposition !== "string") errors.push("UNPRODUCED_OUTBOX_KIND:" + kind);
  }
  return errors;
};
if (validateOutboxBijection(OUTBOX_LAUNCH_KINDS, OUTBOX_PRODUCERS).length !== 0) {
  throw new Error("regression-8a failed: live OUTBOX_LAUNCH_KINDS bijection check failed");
}
const ghostErrors = validateOutboxBijection([...OUTBOX_LAUNCH_KINDS, "ghost.unproduced"], OUTBOX_PRODUCERS);
if (!ghostErrors.includes("UNPRODUCED_OUTBOX_KIND:ghost.unproduced")) {
  throw new Error("regression-8b failed: unproduced OutboxJobKind was not caught");
}

// 9 (iwoj e). Unvalidated problem import (including "problem as problemDocument" alias)
// outside http/envelope.ts MUST fail static guard, while live apps/wire/src has 0 offenders.
const findUnvalidatedProblemImports = (source: string): string[] => {
  const findings: string[] = [];
  const importRe = new RegExp("import\\s*\\{([^}]*)\\}\\s*from\\s*[\x22\x27][^\x22\x27]*http/envelope(?:\\.ts)?[\x22\x27]", "g");
  for (const match of source.matchAll(importRe)) {
    for (const rawSpec of (match[1] ?? "").split(",")) {
      const spec = rawSpec.replace(/\/\/[^\n]*/g, "").replace(/\/\*[\s\S]*?\*\//g, "").trim();
      if (!spec || spec.startsWith("type ")) continue;
      if (/^problem(?:\s+as\s+[A-Za-z_\x24][A-Za-z0-9_\x24]*)?$/.test(spec)) findings.push(spec);
    }
  }
  return findings;
};
if (
  findUnvalidatedProblemImports("import { problem as problemDocument } from \"../http/envelope\";").length !== 1 ||
  findUnvalidatedProblemImports("import { validatedProblem as problem } from \"../http/envelope.ts\";").length !== 0
) {
  throw new Error("regression-9a failed: unvalidated problem alias guard misbehaved");
}
const wireSrc = resolve("apps/wire/src");
const envelopeFile = resolve(wireSrc, "http/envelope.ts");
const walk = (dir: string, out: string[] = []): string[] => {
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) walk(full, out);
    else if (entry.isFile() && /\.(?:ts|tsx|mts)$/.test(entry.name)) out.push(full);
  }
  return out;
};
for (const file of walk(wireSrc)) {
  if (file === envelopeFile) continue;
  if (findUnvalidatedProblemImports(readFileSync(file, "utf8")).length > 0) {
    throw new Error("regression-9b failed: production module imports unvalidated problem: " + file);
  }
}

// 10 (iwoj f). Forged unlabeled IFC egress item (and WorkshopPrivate smuggled as ledger)
// MUST fail closed with 500 IFC_LABEL_MISSING and 0 body bytes.
let caughtUnlabeled: unknown = null;
try {
  flowToSink({ forged: true } as unknown as Parameters<typeof flowToSink>[0], "Public", "UntrustedFloor", "forged-egress", "bridge:public");
} catch (err) {
  caughtUnlabeled = err;
}
if (!(caughtUnlabeled instanceof IfcViolationError) || caughtUnlabeled.code !== "IFC_LABEL_MISSING") {
  throw new Error("regression-10a failed: forged unlabeled IFC item did not throw IFC_LABEL_MISSING");
}
const ifcResp = ifcViolationResponse(caughtUnlabeled);
if (
  ifcResp.status !== 500 ||
  ifcResp.headers.get("x-asimp-error-code") !== "IFC_LABEL_MISSING" ||
  (await ifcResp.arrayBuffer()).byteLength !== 0
) {
  throw new Error("regression-10b failed: ifcViolationResponse did not return 500 IFC_LABEL_MISSING with 0 body bytes");
}
let caughtWorkshopSmuggle: unknown = null;
try {
  const smuggled = stampIfcTag(
    {
      kind: "claim",
      id: "W-SMUGGLE",
      scope: "ledger" as const,
      tokens: 10,
      untrusted: true as const,
      body: "PRIVATE_DRAFT_CANARY",
      why_included: "smuggled",
      stable_prefix: 50,
    },
    "WorkshopPrivate",
    "UntrustedFloor",
  );
  assertPackCandidateIfc(smuggled, "review");
} catch (err) {
  caughtWorkshopSmuggle = err;
}
if (!(caughtWorkshopSmuggle instanceof IfcViolationError) || caughtWorkshopSmuggle.code !== "IFC_LABEL_MISSING") {
  throw new Error("regression-10c failed: WorkshopPrivate smuggled into P12 review pack was not blocked");
}

console.log(JSON.stringify({ planted_regressions_caught: 10, ok: true }));
'
fi

TOTAL=$((PASS_COUNT + FAIL_COUNT))
if [[ "$FAIL_COUNT" -eq 0 ]]; then
  printf '{"type":"summary","status":"pass","code":"REALITY_CHECK_BRIDGE_LOCAL_PASS","passed_steps":%d,"failed_steps":0,"total_steps":%d,"quick_mode":%s,"regressions_verified":%s,"local_only":true,"does_not_prove":["hosted_cloudflare_deploy (rs5n)","hosted_google_oauth (xeg/qnh)","hosted_workers_ai_s4_accuracy (xeg)","hosted_s2_edge_cache_cost (doa)","live_10_session_staging_gauntlet (zai/oot)"]}\n' \
    "$PASS_COUNT" "$TOTAL" "$( [[ "$QUICK" -eq 1 ]] && echo true || echo false )" "$( [[ "$VERIFY_REGRESSIONS" -eq 1 ]] && echo true || echo false )"
  exit 0
else
  failed_json="$(printf '%s\n' "${FAILED_STEPS[@]}" | bun -e '
    const raw = await new Response(Bun.stdin.stream()).text();
    console.log(JSON.stringify(raw.split(/\r?\n/).filter(Boolean)));
  ')"
  printf '{"type":"summary","status":"fail","code":"REALITY_CHECK_BRIDGE_LOCAL_FAIL","passed_steps":%d,"failed_steps":%d,"total_steps":%d,"failed_step_names":%s,"local_only":true}\n' \
    "$PASS_COUNT" "$FAIL_COUNT" "$TOTAL" "$failed_json"
  exit 1
fi
