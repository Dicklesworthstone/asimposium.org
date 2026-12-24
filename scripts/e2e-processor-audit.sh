#!/usr/bin/env bash
# W12.4d Data-Processor Registry & Claims-vs-Behavior Audit Gate (asimposiumorg-izl).
#
# Modes:
#   --local    (default) Runs the claims-vs-behavior & static egress-host allowlist
#              audit (`scripts/legal-claims-audit.test.ts`), synthetic private-canary
#              egress scrubbing, Workerd/D1 delivery to a local HTTP receiver,
#              and never-log redaction verification (`scripts/e2e-secret-scan.sh`).
#   --staging  Fails closed (exit 78) unless non-production staging URLs and
#              synthetic canary credentials are explicitly provisioned.
set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "${REPO_ROOT}/e2e/lib/run-diagnostics.sh"

MODE=""
STARTED_MS="$(e2e_now_ms)"
RUN_ID="$(e2e_generated_run_id "processor-audit")"
SUITE="e2e-processor-audit"
REPRODUCE="bash scripts/e2e-processor-audit.sh"

invalid_arguments() {
  e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail PROCESSOR_AUDIT_ARGUMENT_INVALID "$REPRODUCE"
  exit 2
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --local|--staging)
      [[ -z "$MODE" ]] || invalid_arguments
      MODE="${1#--}"
      shift
      ;;
    -h|--help)
      [[ -z "$MODE" && $# == 1 ]] || invalid_arguments
      echo "Usage: bash scripts/e2e-processor-audit.sh [--local | --staging]"
      exit 0
      ;;
    *)
      invalid_arguments
      ;;
  esac
done

cd "$REPO_ROOT"

if [[ "$MODE" == "staging" ]]; then
  e2e_require_staging_origin AGENT 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "$REPRODUCE --staging" || exit $?
  # A foreign agent address is an error, also while the Agora address is still missing.
  if [[ "$ASIMPOSIUM_STAGING_AGENT_BASE_URL" == "https://a-staging.asimposium.org" ]]; then
    e2e_require_staging_origin AGORA 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "$REPRODUCE --staging" || exit $?
  fi
  if [[ "${ASIMPOSIUM_STAGING_AGENT_BASE_URL:-}" != "https://a-staging.asimposium.org" ||
        "${ASIMPOSIUM_STAGING_AGORA_BASE_URL:-}" != "https://staging.asimposium.org" ]]; then
    e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail PROCESSOR_AUDIT_STAGING_ORIGIN_UNRECOGNIZED "$REPRODUCE --staging"
    exit 1
  fi
  e2e_run_staging_lane "$REPO_ROOT" processor-audit "$SUITE" 0 "$RUN_ID" "$STARTED_MS" "$REPRODUCE --staging" \
    "STAGING_PROCESSOR_CANARY_NOT_PROVISIONED" --require-agora --unrecognized-code PROCESSOR_AUDIT_STAGING_ORIGIN_UNRECOGNIZED
  exit $?
fi

echo "==> [W12.4d 1/2] Checking registry claims and following enrollment, moderation and security mail through Workerd, D1 and loopback HTTP"
bash scripts/e2e-transactional-email.sh --local

echo "==> [W12.4d 2/2] Running never-log secret-scan parity check"
bash scripts/e2e-secret-scan.sh

REV="$(git rev-parse --verify HEAD 2>/dev/null || echo unknown)"
REG_SHA="$(sha256sum docs/legal/data-processor-registry.json | awk '{print $1}')"
printf '{"facility":"OPS.2a","gate":"W124D_PROCESSOR_AUDIT_LOCAL_PASS","bead":"asimposiumorg-izl","revision":"%s","source":"working-tree","run_id":"%s","registry_sha256":"%s","mode":"local","does_not_prove":["live hosted staging Sentry/Google/Workers AI/Resend canary calls","qualified legal counsel sign-off (asimposiumorg-1wu)"]}\n' "$REV" "$RUN_ID" "$REG_SHA"
e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "pass" "W124D_PROCESSOR_AUDIT_LOCAL_PASS" "$REPRODUCE"
