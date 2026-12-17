#!/usr/bin/env bash
# W10.7 Load Tests, Performance Budgets & Degradation-Table Fault Injection Gate
# (bead asimposiumorg-0fs).
#
# Runs:
#   1. Local deterministic fault-injection & cost-attribution matrix
#      (`e2e/load-degradation/degradation-matrix.test.ts` on real migrated SQLite/D1).
#   2. Local synthetic load benchmark (`e2e/load-degradation/load-budget-runner.ts`):
#      100-Fellow polling, 10K viral /cursor storm, local p95 budget checks, and
#      explicit W11.5 ownership for the CLI warm-startup budget (never counted green/waived).
#   3. Fail-closed negative controls proving `--live` without `--base-url` and
#      `--live --base-url https://a.asimposium.org` both refuse with exit 78.
#
# Honest scope boundary:
#   - Local mode proves deterministic local loopback p95, cache-coalescing, cost
#     attribution math, and fault-injection degradation/recovery on local bindings.
#   - The Workerd rehearsal uses the mounted public reads and a real claim commit.
#   - Only the exact staging origin is accepted. Sustained staging reads also
#     require the designated problem and staging binding. No hosted writes.
set -euo pipefail
set +x

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"

# shellcheck source=e2e/lib/run-diagnostics.sh
source "$ROOT/e2e/lib/run-diagnostics.sh"
MODE=""
BASE_URL=""
EXTRA=()
invalid() {
  echo "LOAD_ARGUMENT_INVALID" >&2
  exit 2
}
while [[ $# -gt 0 ]]; do
  case "$1" in
    --local|--staging) [[ -z "$MODE" ]] || invalid; MODE="${1#--}"; shift ;;
    --sustained) [[ ${#EXTRA[@]} == 0 ]] || invalid; EXTRA=(--sustained); shift ;;
    --base-url)
      [[ -z "$BASE_URL" && -n "${2:-}" && "$2" != -* ]] || invalid
      BASE_URL="$2"
      shift 2
      ;;
    -h|--help)
      [[ $# == 1 && -z "$MODE" && -z "$BASE_URL" && ${#EXTRA[@]} == 0 ]] || invalid
      echo "Usage: scripts/e2e-load-degrade.sh [--local | --staging --base-url https://a-staging.asimposium.org] [--sustained]"
      echo "Sustained mode polls for ten minutes. For staging, set ASIMPOSIUM_STAGING_AGENT_BASE_URL and ASIMPOSIUM_LOAD_PROBLEM_ID for an approved isolated problem."
      exit 0
      ;;
    *) invalid ;;
  esac
done

[[ -z "$BASE_URL" || "$MODE" == staging ]] || invalid
REV="$(git rev-parse --verify HEAD || echo unknown)"

if [[ "$MODE" == "staging" ]]; then
  if [[ -n "$BASE_URL" ]]; then
    exec bun e2e/load-degradation/load-budget-runner.ts --live --base-url "$BASE_URL" "${EXTRA[@]}"
  else
    exec bun e2e/load-degradation/load-budget-runner.ts --live "${EXTRA[@]}"
  fi
fi

node_binary="$(e2e_select_node_runtime)" || {
  echo GENUINE_NODE_UNAVAILABLE >&2
  exit 78
}
echo "==> [W10.7 1/4] Running fault-injection degradation matrix & cost-attribution suite"
bun test /dev/null --timeout=30000 ./e2e/load-degradation/degradation-matrix.test.ts

echo "==> [W10.7 2/4] Running local deterministic load & budget benchmark (CLI startup owned by W11.5)"
REPORT_JSON="$(bun e2e/load-degradation/load-budget-runner.ts)"
echo "$REPORT_JSON" | bun -e '
  const report = JSON.parse(await new Response(Bun.stdin.stream()).text());
  if (report.environment !== "local-loopback") {
    throw new Error("Expected local-loopback environment tag");
  }
  if (!String(report.cli_startup_budget_owner || "").includes("W11.5")) {
    throw new Error("Expected explicit W11.5 ownership for CLI warm-start budget");
  }
  if (report.all_local_p95_within_fable_ceilings !== true) {
    throw new Error("Local p95 exceeded Fable section 15 ceilings");
  }
  if (report.viral_cursor_storm?.vercel_origin_reads !== 0) {
    throw new Error("Viral /cursor storm must have 0 Vercel origin reads");
  }
'

echo "==> [W10.7 3/4] Checking public cursor and delta reads against migrated Workerd"
"$node_binary" apps/wire/test/integration/load-degradation-real-bindings.mjs "${EXTRA[@]}"

echo "==> [W10.7 4/4] Checking missing and production targets"
set +e
bun e2e/load-degradation/load-budget-runner.ts --live
RC_MISSING=$?
bun e2e/load-degradation/load-budget-runner.ts --live --base-url https://a.asimposium.org
RC_PROD=$?
set -e

if [[ "$RC_MISSING" -ne 78 ]]; then
  echo "FAIL: --live without --base-url exited $RC_MISSING (expected 78)" >&2
  exit 1
fi
if [[ "$RC_PROD" -ne 78 ]]; then
  echo "FAIL: --live against production origin exited $RC_PROD (expected 78)" >&2
  exit 1
fi

printf '{"facility":"OPS.2a","gate":"W107_LOAD_DEGRADE_PASS","bead":"asimposiumorg-0fs","revision":"%s","mode":"local-loopback","cli_warm_start":"not-yet-applicable (owner: W11.5 / asimposiumorg-85s)","does_not_prove":["hosted Cloudflare edge TTFB","live staging D1 billing/row-read telemetry","W11.5 release-binary CLI warm-start latency"]}\n' "$REV"
echo "W107_LOAD_DEGRADE_PASS"
