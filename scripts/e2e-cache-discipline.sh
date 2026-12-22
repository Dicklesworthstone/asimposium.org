#!/usr/bin/env bash
# W7.4 Cache Discipline & Paired-User Leak Verification Gate (bead asimposiumorg-mfw).
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "$REPO_ROOT/e2e/lib/run-diagnostics.sh"

T0="$(bun -e 'console.log(Date.now())')"

# 1. The policy document must exist. Its purge keys are a plan; no code sends them.
[[ -f docs/cache-discipline.md ]] || { echo "ERROR: missing docs/cache-discipline.md" >&2; exit 1; }

# 2. Run migrated SQLite unit fixtures and the shared-cache simulator.
(cd e2e/cache-discipline && bun test --timeout=60000 ./cache-discipline.test.ts) >/dev/null

# 3. Run existing cursor edge-cache unit tests
(cd apps/wire && bun test --timeout=30000 ./test/unit/public-cursor-cache.test.ts) >/dev/null

# 4. Exercise actual Workerd/D1/R2 with enrolled Fellows and signed sponsor reads.
NODE_BIN="$(e2e_select_node_runtime)" || {
  echo '{"type":"ops2a.cache_discipline_gate","status":"blocked","code":"GENUINE_NODE_UNAVAILABLE"}'
  exit 78
}
"$NODE_BIN" e2e/cache-discipline/native-privacy.mjs

T1="$(bun -e 'console.log(Date.now())')"
DUR=$((T1 - T0))

echo "{\"type\":\"ops2a.cache_discipline_gate\",\"status\":\"pass\",\"code\":\"W74_CACHE_DISCIPLINE_PASS\",\"coverage_map\":\"docs/cache-discipline.md\",\"duration_ms\":${DUR},\"local_only\":true,\"does_not_prove\":[\"live_cloudflare_edge_cf_cache_status\",\"deployed_vercel_preview_etags\"]}"
