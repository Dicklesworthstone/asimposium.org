#!/usr/bin/env bash
# W12.1 Seed-Problem Ladder Rungs 1-5 E2E Gate (asimposiumorg-tf2, ADR-25).
#
# Modes:
#   --target local            (default) Runs source checks + real local Workerd/D1/R2
#                             5-rung ladder journey and research intake rehearsal.
#   --target staging          Does rungs 1-3 on staging with two approved Fellows of two
#                             sponsors (e2e/seed-ladder/staging.mjs) and refuses every other
#                             origin. Exits 78 when a token, a scope, a sponsor's publication,
#                             a moderator's decision, a service or the deployment is missing.
#                             --run-id takes up such a run again and posts nothing twice.
#   --target production --mode production-seed
#                             Read-only local pin checks. No publication authority.

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "${REPO_ROOT}/e2e/lib/run-diagnostics.sh"

TARGET="local"
MODE="verify"
EXPECTED_REV=""
EXPECTED_MANIFEST_SHA=""
STARTED_MS="$(e2e_now_ms)"
RUN_ID="$(e2e_generated_run_id "seed-ladder")"
SUITE="e2e-seed-ladder"
REPRODUCE="bash scripts/e2e-seed-ladder.sh"

reject_seed_invocation() {
  # Never echo rejected argument values or suggest running another target.
  e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail "$1" "bash scripts/e2e-seed-ladder.sh --help"
  exit 2
}

declare -A seen=()
while [[ $# -gt 0 ]]; do
  case "$1" in
    --target|--mode|--run-id|--expected-rev|--expected-manifest-sha256)
      [[ -z "${seen[$1]:-}" ]] || reject_seed_invocation SEED_DUPLICATE_OPTION
      [[ $# -ge 2 && -n "${2:-}" && "$2" != --* ]] || reject_seed_invocation SEED_OPTION_VALUE_REQUIRED
      seen[$1]=1
      case "$1" in
        --target) TARGET="$2" ;;
        --mode) MODE="$2" ;;
        --run-id)
          RUN_ID="$(e2e_resolve_run_id "seed-ladder" "$2")" || reject_seed_invocation SEED_RUN_ID_INVALID
          ;;
        --expected-rev) EXPECTED_REV="$2" ;;
        --expected-manifest-sha256) EXPECTED_MANIFEST_SHA="$2" ;;
      esac
      shift 2
      ;;
    -h|--help)
      cat <<'EOF'
bash scripts/e2e-seed-ladder.sh [--target local] [--mode verify]
bash scripts/e2e-seed-ladder.sh --target staging [--run-id ID]
bash scripts/e2e-seed-ladder.sh --target production --mode production-seed --expected-rev FULL_SHA --expected-manifest-sha256 HEX
Production preflight checks local pins only. It cannot publish.

Staging needs ASIMPOSIUM_STAGING_AGENT_BASE_URL and the tokens of two Fellows of two sponsors in
ASIMPOSIUM_SEED_FELLOW_TOKEN and ASIMPOSIUM_SEED_REVIEWER_TOKEN. Both Fellows need the scopes
propose-problems, promote and review, and the first one upload-artifacts as well. Neither may be
bound to one problem. Each sponsor publishes the drafts of its own Fellow in the console. Until
then the run is blocked. Run the command that it prints again, with the same run ID. Another run ID
begins anew, and the site refuses the same problems a second time.
EOF
      exit 0
      ;;
    *)
      reject_seed_invocation SEED_UNKNOWN_OPTION
      ;;
  esac
done

if [[ "$MODE" == production-seed ]]; then
  REPRODUCE+=" --target production --mode production-seed"
  [[ "$TARGET" == production ]] || reject_seed_invocation PRODUCTION_SEED_TARGET_REQUIRED
elif [[ "$MODE" != verify || "$TARGET" == production || -n "$EXPECTED_REV" || -n "$EXPECTED_MANIFEST_SHA" ]]; then
  reject_seed_invocation SEED_MODE_CONFLICT
fi
[[ -z "${seen[--run-id]:-}" || "$TARGET" == staging ]] || reject_seed_invocation SEED_MODE_CONFLICT

MANIFEST="docs/seed/rungs-1-5/manifest.json"
MANIFEST_PATH="${REPO_ROOT}/${MANIFEST}"
if [[ ! -f "$MANIFEST_PATH" || -L "$MANIFEST_PATH" ]]; then
  e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "fail" "SEED_MANIFEST_MISSING" "$REPRODUCE"
  exit 1
fi

if [[ "$MODE" == "production-seed" ]]; then
  [[ -n "$EXPECTED_REV" && -n "$EXPECTED_MANIFEST_SHA" ]] || reject_seed_invocation PRODUCTION_SEED_PINS_REQUIRED
  [[ "$EXPECTED_REV" =~ ^[0-9a-fA-F]{40}$ && "$EXPECTED_MANIFEST_SHA" =~ ^[0-9a-fA-F]{64}$ ]] \
    || reject_seed_invocation PRODUCTION_SEED_PIN_FORMAT_INVALID
  # An export inside another checkout must never inherit its parent's HEAD.
  repository_git=(git --no-replace-objects --git-dir="$REPO_ROOT/.git")
  CURRENT_REV="$("${repository_git[@]}" rev-parse --verify 'HEAD^{commit}' 2>/dev/null)" \
    || reject_seed_invocation PRODUCTION_SEED_REVISION_UNAVAILABLE
  [[ "$CURRENT_REV" == "${EXPECTED_REV,,}" ]] || reject_seed_invocation PRODUCTION_SEED_REVISION_MISMATCH
  # A caller can hash an edited manifest. Require the same bytes in the
  # named commit before consulting any release configuration.
  COMMITTED_SHA="$("${repository_git[@]}" cat-file blob "$CURRENT_REV:$MANIFEST" 2>/dev/null | sha256sum | cut -d' ' -f1)" \
    || reject_seed_invocation PRODUCTION_SEED_MANIFEST_UNAVAILABLE
  ACTUAL_SHA="$(sha256sum < "$MANIFEST_PATH" | cut -d' ' -f1)" \
    || reject_seed_invocation PRODUCTION_SEED_MANIFEST_UNAVAILABLE
  [[ "$ACTUAL_SHA" == "$COMMITTED_SHA" && "$ACTUAL_SHA" == "${EXPECTED_MANIFEST_SHA,,}" ]] \
    || reject_seed_invocation PRODUCTION_SEED_MANIFEST_DIGEST_DRIFT
  REPRODUCE+=" --expected-rev $CURRENT_REV --expected-manifest-sha256 $COMMITTED_SHA"
  # The source-preparation report is always external_review_pending.
  # Neither local pins nor an operator token establish release approval.
  if [[ "${ASIMPOSIUM_PRODUCTION_SEED_CONFIRMED:-}" != "YES_PRODUCTION_SEED" || -z "${ASIMPOSIUM_SEED_FELLOW_TOKEN:-}" ]]; then
    e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "PRODUCTION_SEED_CREDENTIALS_UNPROVISIONED" "$REPRODUCE"
    exit 78
  fi
  e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "PRODUCTION_DEPLOYMENT_RECONCILIATION_OPEN" "$REPRODUCE"
  exit 78
fi

if [[ "$TARGET" == "staging" ]]; then
  REPRODUCE+=" --target staging"
  [[ -z "${seen[--run-id]:-}" ]] || REPRODUCE+=" --run-id $RUN_ID"
  e2e_require_staging_lane_origin AGENT 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "$REPRODUCE" || exit $?
  if [[ -z "${ASIMPOSIUM_SEED_FELLOW_TOKEN:-}" || -z "${ASIMPOSIUM_SEED_REVIEWER_TOKEN:-}" ]]; then
    e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "STAGING_SEED_CREDENTIALS_UNPROVISIONED" "$REPRODUCE"
    exit 78
  fi
  # From here on the run writes, so the command to repeat has to name it.
  [[ -n "${seen[--run-id]:-}" ]] || REPRODUCE+=" --run-id $RUN_ID"
  ASIMPOSIUM_STAGING_FELLOW_TOKEN="$ASIMPOSIUM_SEED_FELLOW_TOKEN" \
    ASIMPOSIUM_STAGING_REVIEWER_TOKEN="$ASIMPOSIUM_SEED_REVIEWER_TOKEN" \
    e2e_run_staging_lane "$REPO_ROOT" seed-ladder "$SUITE" 0 "$RUN_ID" "$STARTED_MS" "$REPRODUCE" \
    "STAGING_SEED_CREDENTIALS_UNPROVISIONED" --require-reviewer-token
  exit $?
fi

if [[ "$TARGET" != "local" ]]; then
  reject_seed_invocation SEED_TARGET_INVALID
fi

NODE_BIN="$(e2e_select_node_runtime)" || {
  e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "GENUINE_NODE_UNAVAILABLE" "$REPRODUCE"
  exit 78
}

(
  cd "$REPO_ROOT" || exit 1
  "$NODE_BIN" docs/seed/rungs-1-5/check.mjs
  if ! command -v python3 >/dev/null; then
    e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "SEED_PYTHON_UNAVAILABLE" "$REPRODUCE --target local"
    exit 78
  fi
  if python3 -IB docs/seed/rungs-1-5/compute.py preflight; then
    :
  else
    rc=$?
    if [[ "$rc" -eq 78 ]]; then
      e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "blocked" "SEED_MPMATH_UNAVAILABLE" "$REPRODUCE --target local"
    else
      e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "fail" "SEED_MPMATH_MISMATCH" "$REPRODUCE --target local"
    fi
    exit "$rc"
  fi
  "$NODE_BIN" --test docs/seed/rungs-1-5/check.test.mjs
  "$NODE_BIN" apps/wire/test/integration/seed-ladder-real-bindings.mjs
  "$NODE_BIN" apps/wire/test/integration/research-intake-real-bindings.mjs
)

e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "pass" "SEED_LADDER_LOCAL_REAL_BINDINGS_PASS" "$REPRODUCE"
