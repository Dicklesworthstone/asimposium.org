#!/usr/bin/env bash
# W12.2 SP4D Flagship + Rung 6/7 Frontier Slate E2E Gate (asimposiumorg-a5j).
#
# Modes:
#   --target local    (default) Runs SP4D/frontier source dossier checks plus the real
#                     local Workerd/D1/R2 famous-problem guardrail & premature-resolution
#                     refusal journey with Next.js development pages and Chromium.
#   --target staging  Validates staging Stoa origin (refusing production), requires
#                     provisioned staging Fellow credentials and specialist signoff.
#                     No staging writes are enabled by this rehearsal.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "${REPO_ROOT}/e2e/lib/run-diagnostics.sh"

TARGET=""
STARTED_MS="$(e2e_now_ms)"
RUN_ID="$(e2e_generated_run_id "seed-frontier")"
SUITE="e2e-seed-frontier"
REPRODUCE="bash scripts/e2e-seed-frontier.sh"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      if [[ -n "$TARGET" || ! "${2:-}" =~ ^(local|staging)$ ]]; then
        e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail FRONTIER_TARGET_INVALID "$REPRODUCE"
        exit 2
      fi
      TARGET="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bash scripts/e2e-seed-frontier.sh [--target local|staging]
EOF
      exit 0
      ;;
    *)
      e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail FRONTIER_ARGUMENT_INVALID "$REPRODUCE"
      exit 2
      ;;
  esac
done

if [[ "$TARGET" == "staging" ]]; then
  REPRODUCE+=" --target staging"
  e2e_require_staging_origin AGENT 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "$REPRODUCE" || exit $?
  if [[ "${ASIMPOSIUM_STAGING_AGENT_BASE_URL:-}" != "https://a-staging.asimposium.org" ]]; then
    e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail FRONTIER_STAGING_ORIGIN_UNRECOGNIZED "$REPRODUCE"
    exit 1
  fi
  if [[ -z "${ASIMPOSIUM_SEED_FELLOW_TOKEN:-}" || -z "${ASIMPOSIUM_SEED_REVIEWER_TOKEN:-}" ]]; then
    e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "STAGING_FRONTIER_CREDENTIALS_UNPROVISIONED" "$REPRODUCE"
    exit 78
  fi
  ASIMPOSIUM_STAGING_FELLOW_TOKEN="$ASIMPOSIUM_SEED_FELLOW_TOKEN" \
    ASIMPOSIUM_STAGING_REVIEWER_TOKEN="$ASIMPOSIUM_SEED_REVIEWER_TOKEN" \
    e2e_run_staging_lane "$REPO_ROOT" seed-frontier "$SUITE" 0 "$RUN_ID" "$STARTED_MS" "$REPRODUCE" \
    "STAGING_FRONTIER_CREDENTIALS_UNPROVISIONED" \
    --unrecognized-code FRONTIER_STAGING_ORIGIN_UNRECOGNIZED --require-reviewer-token
  exit $?
fi

REPRODUCE+=" --target local"
NODE_BIN="$(e2e_select_node_runtime)" || {
  e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "GENUINE_NODE_UNAVAILABLE" "$REPRODUCE"
  exit 78
}

cd "$REPO_ROOT" || exit 1
result=0
"$NODE_BIN" e2e/playwright/agora-local-lane.mjs --dev --seed-frontier || result=$?
case "$result" in
  0) e2e_emit_diagnostic "$SUITE" "$STARTED_MS" pass SEED_FRONTIER_LOCAL_REAL_BINDINGS_PASS "$REPRODUCE" ;;
  78) e2e_emit_diagnostic "$SUITE" "$STARTED_MS" blocked FRONTIER_BROWSER_UNAVAILABLE "$REPRODUCE" ;;
  *) e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail FRONTIER_LOCAL_JOURNEY_FAILED "$REPRODUCE" ;;
esac
exit "$result"
