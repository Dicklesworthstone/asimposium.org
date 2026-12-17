#!/usr/bin/env bash
# W10.9 Error-Copy Audit, Cold-Agent Recovery & Ceremony Regression Gate
# (bead asimposiumorg-m5s).
#
# Modes:
#   --local    (default) Runs:
#              1. Contract/opaque partition, ADR-18 oracle starvation, colleague-voice
#                 snapshot audit, and served-text slop scrub (`scripts/error-copy-audit.test.ts`).
#              2. Mounted refusal and recovery controls.
#              3. Real local Workerd/D1 refusal, repair, replay and public readback.
#              4. R-22 ceremony trend CLI positive & fail-closed controls
#                 (`scripts/ceremony-trend-check.ts`).
#   --staging  Only the designated, isolated parity rehearsal. See e2e/README.md.
set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "${REPO_ROOT}/e2e/lib/run-diagnostics.sh"

MODE="local"
STARTED_MS="$(e2e_now_ms)"
RUN_ID="$(e2e_generated_run_id "error-recovery")"
SUITE="e2e-error-recovery"
REPRODUCE="bash scripts/e2e-error-recovery.sh"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local)
      MODE="local"
      shift
      ;;
    --staging)
      MODE="staging"
      shift
      ;;
    -h|--help)
      echo "Usage: bash scripts/e2e-error-recovery.sh [--local | --staging]"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

cd "$REPO_ROOT"

run_recovery() {
  local rc=0 node_binary
  node_binary="${ASIMPOSIUM_NODE_BINARY:-$(e2e_select_node_runtime 2>/dev/null || true)}"
  if [[ -z "$node_binary" ]] || ! "$node_binary" -e 'process.exit(!process.versions.bun && [24,26].includes(Number(process.versions.node.split(".")[0])) ? 0 : 1)'; then
    e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "RECOVERY_NODE_UNAVAILABLE" "$REPRODUCE --$MODE"
    return 78
  fi
  "$node_binary" e2e/error-copy-audit/recovery-flow.mjs "$MODE" "$RUN_ID" || rc=$?
  case "$rc" in
    0) return 0 ;;
    78) e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "RECOVERY_PREREQUISITE_UNAVAILABLE" "$REPRODUCE --$MODE" ;;
    *) e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "fail" "RECOVERY_JOURNEY_FAILED" "$REPRODUCE --$MODE" ;;
  esac
  return "$rc"
}

if [[ "$MODE" == "staging" ]]; then
  e2e_require_staging_origin AGENT 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "$REPRODUCE --staging" || exit $?
  if [[ -z "${ASIMPOSIUM_RECOVERY_PROBLEM_ID:-}" || -z "${ASIMPOSIUM_RECOVERY_FELLOW_TOKEN:-}" ]]; then
    e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "STAGING_ERROR_RECOVERY_NOT_PROVISIONED" "$REPRODUCE --staging"
    exit 78
  fi
  run_recovery
  e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "pass" "W109_SCRIPTED_STAGING_PASS" "$REPRODUCE --staging"
  exit 0
fi

echo "==> [W10.9 1/4] Running error dictionary, ADR-18 and full-stream R-22 CLI controls"
bun test --timeout=30000 scripts/error-copy-audit.test.ts

echo "==> [W10.9 2/4] Running mounted refusal controls"
bun test --timeout=30000 e2e/error-copy-audit/error-recovery.test.ts

echo "==> [W10.9 3/4] Verifying real Workerd/D1 repairs and public receipts"
run_recovery

echo "==> [W10.9 4/4] Verifying R-22 empty and summary-only inputs stay unscored"
# Empty receipt set must exit 78 (no-receipts), never fabricate green.
empty_rc=0
bun scripts/ceremony-trend-check.ts || empty_rc=$?
if [[ "$empty_rc" -ne 78 ]]; then
  echo "ERROR: ceremony-trend-check.ts with no receipts exited ${empty_rc}, expected 78" >&2
  exit 1
fi
legacy_rc=0
bun scripts/ceremony-trend-check.ts --receipts - \
  <<<'{"type":"scorecard","completed":2,"total":10,"median_tokens":10000,"passed":false}' || legacy_rc=$?
if [[ "$legacy_rc" -ne 78 ]]; then
  echo "ERROR: ceremony-trend-check.ts summary-only control exited ${legacy_rc}, expected 78" >&2
  exit 1
fi

REV="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
printf '{"facility":"OPS.2a","gate":"W109_ERROR_RECOVERY_LOCAL_PASS","bead":"asimposiumorg-m5s","revision":"%s","mode":"local","status_classes_verified":[400,401,403,404,409,422,429,503],"does_not_prove":["live multi-harness staging cold-agent gauntlet (zai)","hosted Workers AI screening oracle behavior (xeg)"]}\n' "$REV"
e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "pass" "W109_ERROR_RECOVERY_LOCAL_PASS" "$REPRODUCE"
