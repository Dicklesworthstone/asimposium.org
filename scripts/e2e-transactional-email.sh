#!/usr/bin/env bash
# OPS.7 Minimal Transactional Email via D1 Outbox E2E Gate (bead asimposiumorg-d5x).
set -euo pipefail
set +x

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "$REPO_ROOT/e2e/lib/run-diagnostics.sh"

started="$(e2e_now_ms)"
reproduce="bash scripts/e2e-transactional-email.sh"
if [[ $# -gt 1 || ( $# == 1 && "$1" != --local && "$1" != --staging ) ]]; then
  e2e_emit_diagnostic transactional-email "$started" fail EMAIL_ARGUMENT_INVALID "$reproduce"
  exit 2
fi
if [[ "${1:-}" == --staging ]]; then
  if [[ -z "${ASIMPOSIUM_STAGING_AGENT_BASE_URL:-}" ]]; then
    e2e_emit_diagnostic transactional-email "$started" blocked STAGING_EMAIL_SINK_NOT_PROVISIONED "$reproduce --staging"
    exit 78
  fi
  run_id="$(e2e_generated_run_id "transactional-email")"
  e2e_require_staging_lane_origin AGENT 0 "$run_id" transactional-email "$started" "$reproduce --staging" || exit $?
  e2e_run_staging_lane "$REPO_ROOT" transactional-email transactional-email 0 "$run_id" "$started" "$reproduce --staging" \
    "STAGING_EMAIL_SINK_NOT_PROVISIONED"
  exit $?
fi
if ! command -v bun >/dev/null 2>&1; then
  e2e_emit_diagnostic transactional-email "$started" blocked BUN_UNAVAILABLE "$reproduce --local"
  exit 78
fi
node_binary="$(e2e_select_node_runtime)" || {
  e2e_emit_diagnostic transactional-email "$started" blocked GENUINE_NODE_UNAVAILABLE "$reproduce --local"
  exit 78
}

T0="$(bun -e 'console.log(Date.now())')"

(cd apps/wire && bun test /dev/null --timeout=30000 ./test/unit/transactional-email.test.ts)
bun test /dev/null --timeout=60000 scripts/legal-claims-audit.test.ts
"$node_binary" apps/wire/test/integration/processor-audit-real-bindings.mjs

T1="$(bun -e 'console.log(Date.now())')"
DUR=$((T1 - T0))

echo "{\"type\":\"ops2a.transactional_email_gate\",\"status\":\"pass\",\"code\":\"OPS7_TRANSACTIONAL_EMAIL_PASS\",\"provider\":\"resend-native-fetch\",\"allowed_classes\":4,\"duration_ms\":${DUR},\"local_only\":true,\"does_not_prove\":[\"live_resend_api_delivery_with_production_dkim_spf\"]}"
