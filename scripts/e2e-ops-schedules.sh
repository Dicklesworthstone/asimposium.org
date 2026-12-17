#!/usr/bin/env bash
# OPS.6 Scheduled Operations Driver (asimposiumorg-zr9)
#
# Modes:
#   --mode dry-run   Run local deterministic schedule, DST, single-flight, and
#                    fault-injection verification (zero production mutations).
#   --mode staging   Read public discovery and inspect retained job outputs.
#                    This command has no job-dispatch authority.
set -euo pipefail
set +x
unset ASIMPOSIUM_STAGING_OPS_TOKEN

MODE="dry-run"
STAGING_URL="${ASIMPOSIUM_STAGING_WIRE_URL:-}"
RUN_ID=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode)
      MODE="${2:-}"
      shift 2
      ;;
    --staging-url)
      STAGING_URL="${2:-}"
      shift 2
      ;;
    --run-id)
      RUN_ID="${2:-}"
      shift 2
      ;;
    --reason)
      printf '{"status":"blocked","code":"OPS_SCHEDULE_RERUN_AUTHORITY_UNAVAILABLE"}\n' >&2
      exit 78
      ;;
    -h|--help)
      cat <<'EOF'
Usage: scripts/e2e-ops-schedules.sh [--mode dry-run|staging] [--staging-url URL] [--run-id ID]
EOF
      exit 0
      ;;
    *)
      printf 'ERROR: unknown option\n' >&2
      exit 2
      ;;
  esac
done

ROOT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$ROOT_DIR"

case "$MODE" in
  dry-run)
    bun test /dev/null --timeout=120000 scripts/ops-schedules.test.ts
    bun scripts/lib/ops-schedules.ts local
    ;;
  staging)
    if [[ -z "$STAGING_URL" ]]; then
      printf '{"status":"blocked","code":"OPS_SCHEDULES_STAGING_UNCONFIGURED"}\n' >&2
      exit 78
    fi
    if [[ "$STAGING_URL" != https://a-staging.asimposium.org ]]; then
      printf '{"status":"fail","code":"OPS_SCHEDULE_WRONG_ENVIRONMENT"}\n' >&2
      exit 2
    fi
    bun scripts/lib/ops-schedules.ts staging "$RUN_ID"
    ;;
  *)
    printf 'ERROR: unsupported --mode (expected dry-run or staging)\n' >&2
    exit 2
    ;;
esac
