#!/usr/bin/env bash
# OPS.4 Observability, Pre-Egress Scrubbing, Launch Alerts, & /stats Parity E2E Gate
# (`asimposiumorg-286`).
#
# Modes:
#   --target local    (default) Runs OPS.4 correlation, canary-scrubbing property tests,
#                     all 6 launch-alert trip/dedupe/recovery checks, metric-boundary
#                     tests, and /stats.json vs /stats.md semantic parity checks.
#   --target staging  Refuses production origins fail-closed (exit 78) and exits 78
#                     when hosted OPS.3 staging telemetry endpoints are unprovisioned.

set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "${REPO_ROOT}/e2e/lib/run-diagnostics.sh"

TARGET=""
STARTED_MS="$(e2e_now_ms)"
RUN_ID="$(e2e_generated_run_id "observability")"
SUITE="e2e-observability"
REPRODUCE="bash scripts/e2e-observability.sh"

invalid_arguments() {
  e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail "${1:-OBSERVABILITY_ARGUMENT_INVALID}" "$REPRODUCE"
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ -z "$TARGET" && "${2:-}" =~ ^(local|staging)$ ]] || invalid_arguments OBSERVABILITY_TARGET_INVALID
      TARGET="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bash scripts/e2e-observability.sh [--target local|staging]
EOF
      exit 0
      ;;
    *)
      invalid_arguments
      ;;
  esac
done

if [[ "$TARGET" == "staging" ]]; then
  e2e_require_staging_origin AGENT 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "$REPRODUCE --target staging" || exit $?
  if [[ "${ASIMPOSIUM_STAGING_AGENT_BASE_URL:-}" != "https://a-staging.asimposium.org" ]]; then
    e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" fail OBSERVABILITY_STAGING_ORIGIN_UNRECOGNIZED "$REPRODUCE --target staging"
    exit 1
  fi
  e2e_run_staging_lane "$REPO_ROOT" observability "$SUITE" 0 "$RUN_ID" "$STARTED_MS" "$REPRODUCE --target staging" \
    "STAGING_OBSERVABILITY_REQUIRES_OPS3_DEPLOY" --unrecognized-code OBSERVABILITY_STAGING_ORIGIN_UNRECOGNIZED
  exit $?
fi

if ! command -v bun >/dev/null 2>&1; then
  e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" blocked BUN_UNAVAILABLE "$REPRODUCE --target local"
  exit 78
fi

node_binary="$(e2e_select_node_runtime)" || {
  e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "GENUINE_NODE_UNAVAILABLE" "$REPRODUCE --target local"
  exit 78
}

cd "$REPO_ROOT" || exit 1
base_revision="$(git rev-parse --verify HEAD 2>/dev/null || true)"
[[ "$base_revision" =~ ^[a-f0-9]{40}$ ]] || base_revision=unavailable
e2e_validate_run_id "$RUN_ID" || invalid_arguments
printf '{"stage":"observability-local","run_id":"%s","base_revision":"%s","source":"working-tree","sink":"local-worker-logs"}\n' "$RUN_ID" "$base_revision"

local_failure() {
  e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail "$1" "$REPRODUCE --target local"
  exit 1
}

if ! bun test /dev/null --timeout=120000 \
  apps/wire/test/unit/observability-telemetry.test.ts \
  apps/wire/test/unit/face-log.test.ts \
  scripts/verify-cost-model.test.ts; then
  local_failure OBSERVABILITY_UNIT_FAILED
fi

if ! "$node_binary" apps/wire/test/integration/observability-real-bindings.mjs; then
  local_failure OBSERVABILITY_REAL_BINDINGS_FAILED
fi
if ! "$node_binary" apps/wire/test/integration/backup-scheduler-real-bindings.mjs; then
  local_failure OBSERVABILITY_BACKUP_FAILED
fi

e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "pass" "OBSERVABILITY_LOCAL_REAL_BINDINGS_PASS" "$REPRODUCE --target local"
