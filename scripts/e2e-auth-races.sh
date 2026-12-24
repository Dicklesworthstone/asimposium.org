#!/usr/bin/env bash
# W10.4 Auth Race Matrix Gate on Real Local Workerd/D1 Stack (bead asimposiumorg-ana).
#
# Runs `apps/wire/test/integration/auth-race-matrix-real-bindings.mjs` against the
# compiled Worker inside local Workerd with real migrated Cloudflare D1 bindings:
#   1. Simultaneous double-exchange of one join URL (exactly one 202 wins; SHA-256 at rest)
#   2. Independent 30m join-secret TTL vs 24h proposal TTL & expiry-vs-approval race
#   3. Sponsor credential revocation racing in-flight Fellow write (zero grace window)
#   4. Approval-page double-POST & cross-sponsor refusal (exactly one credential row)
#   5. Device flow RFC 8628 slow_down, bare proposal-ID rejection, query-string refusal
#   6. One-time response-loss / concurrent POST /v1/fellows/flow issuance (hash-only D1)
#   7. Bidirectional WRONG_PRINCIPAL (Fellow bearer on sponsor route; browser cookie on Stoa)
#   8. Zero secret leakage across captured Workerd logs and persistent D1 rows
#
# Honest scope boundary:
#   - Local mode proves all 8 auth races against real compiled Workerd + migrated D1.
#   - Staging mode (`--staging`) fails closed (exit 78) when live staging URL/creds are absent.
set -euo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "$ROOT/e2e/lib/run-diagnostics.sh"

MODE="local"
while [[ $# -gt 0 ]]; do
  case "$1" in
    --local) MODE="local"; shift ;;
    --staging) MODE="staging"; shift ;;
    -h|--help)
      echo "Usage: scripts/e2e-auth-races.sh [--local | --staging]"
      exit 0
      ;;
    *)
      echo "ERROR: unknown argument '$1'" >&2
      exit 2
      ;;
  esac
done

REV="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"

if [[ "$MODE" == "staging" ]]; then
  started_ms="$(e2e_now_ms)"
  run_id="$(e2e_generated_run_id "auth-races")"
  if [[ -z "${ASIMPOSIUM_STAGING_AGENT_BASE_URL:-}" ]]; then
    e2e_emit_diagnostic e2e-auth-races "$started_ms" blocked AUTH_RACES_STAGING_UNCONFIGURED "bash scripts/e2e-auth-races.sh --staging"
    exit 78
  fi
  e2e_require_staging_lane_origin AGENT 0 "$run_id" e2e-auth-races "$started_ms" "bash scripts/e2e-auth-races.sh --staging" || exit $?
  e2e_run_staging_lane "$ROOT" auth-races e2e-auth-races 0 "$run_id" "$started_ms" "bash scripts/e2e-auth-races.sh --staging" \
    "AUTH_RACES_STAGING_UNCONFIGURED"
  exit $?
fi

NODE_BIN="$(e2e_select_node_runtime)" || {
  echo '{"facility":"OPS.2a","gate":"W104_AUTH_RACES_BLOCKED","status":"blocked","code":"GENUINE_NODE_UNAVAILABLE"}'
  exit 78
}

echo "==> [W10.4] Running real-bindings Workerd + D1 auth race matrix"
"$NODE_BIN" apps/wire/test/integration/auth-race-matrix-real-bindings.mjs

printf '{"facility":"OPS.2a","gate":"W104_AUTH_RACES_PASS","bead":"asimposiumorg-ana","revision":"%s","mode":"local-workerd-d1","does_not_prove":["live hosted staging deployment","live Google OAuth step-up latency"]}\n' "$REV"
echo "W104_AUTH_RACES_PASS"
