#!/usr/bin/env bash
# W9.3c Scientific-Integrity Cases, Neutral Notices, & Correction Linkage E2E Gate
# (bead asimposiumorg-bum, Fable §9.1 & §14.4).
#
# Modes:
#   --target local            (default) Runs W9.3c classification matrix, conflict-of-
#                             interest, human-only sponsor response/appeal, neutral-notice,
#                             minimization, and OPS.2a redaction unit suites PLUS mock-free
#                             local Workerd/D1 signed integrity, moderation and correction lanes:
#                             - apps/wire/test/integration/integrity-cases-real-bindings.mjs
#                             - apps/wire/test/integration/questions-retractions-real-bindings.mjs
#                             - apps/wire/test/integration/moderation-real-bindings.mjs
#   --with-browser            Include the local Agora Chromium journey.
#   --target staging          Validates staging Stoa origin (refusing production fail-closed
#                             with exit 78) and exits 78 while OPS.3 staging deploy remains open.
#   --self-test               Runs the standard diagnostic harness self-test.

set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "${REPO_ROOT}/e2e/lib/run-diagnostics.sh"
trap 'e2e_close_artifact_writer_leases_on_exit' EXIT
trap 'e2e_leave_artifact_writer_leases_open_on_signal 130' INT
trap 'e2e_leave_artifact_writer_leases_open_on_signal 143' TERM
trap 'e2e_leave_artifact_writer_leases_open_on_signal 129' HUP

SUITE="e2e-integrity-cases"
REPRODUCE="bash scripts/e2e-integrity-cases.sh"
STARTED_MS="$(e2e_now_ms)"
TARGET=""
WITH_BROWSER=0
SELF_TEST=0
WRITE_ARTIFACTS=0
EXPLICIT_RUN_ID=""

invalid_arguments() {
  e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail "${1:-INTEGRITY_CASES_ARGUMENT_INVALID}" "$REPRODUCE"
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      [[ -z "$TARGET" && "${2:-}" =~ ^(local|staging)$ ]] || invalid_arguments INTEGRITY_CASES_TARGET_INVALID
      TARGET="$2"
      shift 2
      ;;
    --with-browser)
      [[ "$WITH_BROWSER" == 0 ]] || invalid_arguments
      WITH_BROWSER=1
      shift
      ;;
    --self-test)
      [[ "$SELF_TEST" == 0 ]] || invalid_arguments
      SELF_TEST=1
      shift
      ;;
    --write-artifacts)
      [[ "$WRITE_ARTIFACTS" == 0 ]] || invalid_arguments
      WRITE_ARTIFACTS=1
      shift
      ;;
    --run-id)
      [[ -z "$EXPLICIT_RUN_ID" ]] || invalid_arguments
      e2e_validate_run_id "${2:-}" || invalid_arguments
      EXPLICIT_RUN_ID="$2"
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
Usage: bash scripts/e2e-integrity-cases.sh [--target local|staging] [--with-browser] [--write-artifacts] [--run-id ID]
       bash scripts/e2e-integrity-cases.sh --self-test
EOF
      exit 0
      ;;
    *)
      invalid_arguments
      ;;
  esac
done

if [[ "$SELF_TEST" -eq 1 ]]; then
  [[ -z "$TARGET" && -z "$EXPLICIT_RUN_ID" && "$WRITE_ARTIFACTS" == 0 && "$WITH_BROWSER" == 0 ]] || invalid_arguments
  e2e_run_harness_self_test "$SUITE" "$STARTED_MS" "$REPRODUCE --self-test"
  exit 0
fi

TARGET="${TARGET:-local}"
REPRODUCE+=" --target $TARGET"
if [[ "$WITH_BROWSER" == 1 ]]; then REPRODUCE+=" --with-browser"; fi
RUN_ID="$(e2e_resolve_run_id "$SUITE" "$EXPLICIT_RUN_ID")" || invalid_arguments
if [[ "$WRITE_ARTIFACTS" -eq 1 ]] && ! e2e_claim_artifact_run_at_root "$REPO_ROOT" "$RUN_ID"; then
  e2e_emit_diagnostic "$SUITE" "$STARTED_MS" "blocked" "ARTIFACT_RUN_ALREADY_EXISTS" "$REPRODUCE"
  exit 78
fi

if [[ "$TARGET" == "staging" ]]; then
  e2e_require_staging_origin AGENT "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" "$REPRODUCE" || exit $?
  if [[ "${ASIMPOSIUM_STAGING_AGENT_BASE_URL:-}" != "https://a-staging.asimposium.org" ]]; then
    e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" fail INTEGRITY_CASES_STAGING_ORIGIN_UNRECOGNIZED "$REPRODUCE"
    exit 1
  fi
  local_extra=()
  if [[ "$WITH_BROWSER" == 1 ]]; then
    e2e_require_staging_origin AGORA "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" "$REPRODUCE" || exit $?
    if [[ "${ASIMPOSIUM_STAGING_AGORA_BASE_URL:-}" != "https://staging.asimposium.org" ]]; then
      e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" fail INTEGRITY_CASES_STAGING_AGORA_UNRECOGNIZED "$REPRODUCE"
      exit 1
    fi
    local_extra+=(--require-agora --unrecognized-agora-code INTEGRITY_CASES_STAGING_AGORA_UNRECOGNIZED)
  fi
  e2e_run_staging_lane "$REPO_ROOT" integrity-cases "$SUITE" "$WRITE_ARTIFACTS" "$RUN_ID" "$STARTED_MS" "$REPRODUCE" \
    "STAGING_INTEGRITY_CASES_REQUIRES_OPS3_DEPLOY" --unrecognized-code INTEGRITY_CASES_STAGING_ORIGIN_UNRECOGNIZED \
    "${local_extra[@]}"
  exit $?
fi

if ! command -v bun >/dev/null 2>&1; then
  e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" blocked BUN_UNAVAILABLE "$REPRODUCE"
  exit 78
fi

if ! node_binary="$(e2e_select_node_runtime)"; then
  e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "GENUINE_NODE_UNAVAILABLE" "$REPRODUCE"
  exit 78
fi

cd "$REPO_ROOT" || exit 1

# 1. W9.3c scientific-integrity classification, conflict, notice, minimization & OPS.2a suite.
if ! bun test /dev/null --timeout=120000 \
  apps/wire/test/unit/integrity-cases.test.ts \
  apps/wire/test/unit/integrity-cases-discovery.test.ts \
  apps/wire/test/unit/integrity-http.test.ts \
  apps/wire/test/unit/integrity-notices.test.ts \
  apps/wire/test/unit/integrity-quota.test.ts \
  apps/wire/test/unit/report-detail.test.ts \
  apps/wire/test/unit/report-resolution.test.ts; then
  e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" "fail" "INTEGRITY_CASES_UNIT_TESTS_FAILED" "$REPRODUCE"
  exit 1
fi

# 2. W9.3c cases through the signed routes on local Workerd/D1: concurrent decisions, appeal, notices and unchangeable records.
if ! "$node_binary" apps/wire/test/integration/integrity-cases-real-bindings.mjs; then
  e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" "fail" "INTEGRITY_CASES_REAL_BINDINGS_FAILED" "$REPRODUCE"
  exit 1
fi

# 3. Mock-free real local Workerd/D1 immutable retraction & correction linkage lane.
if ! "$node_binary" apps/wire/test/integration/questions-retractions-real-bindings.mjs; then
  e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" "fail" "RETRACTIONS_REAL_BINDINGS_FAILED" "$REPRODUCE"
  exit 1
fi

# 4. Mock-free real local Workerd/D1 content-control hide/restore & strike-cascade lane.
if ! "$node_binary" apps/wire/test/integration/moderation-real-bindings.mjs; then
  e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" "fail" "MODERATION_REAL_BINDINGS_FAILED" "$REPRODUCE"
  exit 1
fi

if [[ "$WITH_BROWSER" == 1 ]]; then
  browser_status=0
  "$node_binary" e2e/playwright/agora-local-lane.mjs --build || browser_status=$?
  case "$browser_status" in
    0) ;;
    78)
      e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" blocked INTEGRITY_CASES_BROWSER_UNAVAILABLE "$REPRODUCE"
      exit 78
      ;;
    *)
      e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" fail INTEGRITY_CASES_BROWSER_FAILED "$REPRODUCE"
      exit 1
      ;;
  esac
fi
e2e_emit_and_optionally_record "$WRITE_ARTIFACTS" "$RUN_ID" "$SUITE" "$STARTED_MS" "pass" "INTEGRITY_CASES_LOCAL_REAL_BINDINGS_PASS" "$REPRODUCE"
exit 0
