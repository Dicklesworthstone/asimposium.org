#!/usr/bin/env bash
# W2.1 (asimposiumorg-jfi) forward-migration rehearsal.
#
#   scripts/e2e-migrations.sh            # local (default): real local D1, no account
#   scripts/e2e-migrations.sh staging    # blocked (exit 78) until the operator deploy path exists
#
# Local: a disposable local D1 is bootstrapped at the manifest baseline, seeded
# with sentinel rows, checkpointed (SQLite online backup), then migrated forward
# with infra/migrate.mjs. The local runner is SIGKILLed before the first write
# and after a selected commit. The resumed run must finish the forward plan, a second run must apply
# nothing, and the invariants must hold: the journal is the exact contiguous
# forward suffix with the files' digests, the sentinel rows are unchanged, and
# SQLite's integrity and foreign-key checks are clean. The runner's own lineage
# classification then pins the final catalog to the manifest's schema head.
#
# Logs are one JSON object per phase (OPS.2a): environment, revision, migration
# ids/digests, phase, digests, status/code, duration. Never row contents,
# credentials, cookies, tokens, fragments or production identifiers.
#
# Exit: 0 pass, 1 fail, 78 blocked.
set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "$REPO_ROOT/e2e/lib/run-diagnostics.sh"

if [ "$#" -gt 1 ]; then
  printf 'usage: scripts/e2e-migrations.sh [local|staging]\n' >&2
  exit 2
fi
TARGET="${1-local}"
if ! command -v python3 >/dev/null 2>&1; then
  printf '%s\n' '{"suite":"migration-e2e","phase":"toolchain","status":"blocked","code":"PYTHON_UNAVAILABLE"}'
  exit 78
fi
RUN_ID="migration-$(python3 -c 'import secrets; print(secrets.token_hex(6))')"
VERSION="$(bun --version 2>/dev/null || printf unavailable)"
BLOCKED_EXIT_CODE=78
REVISION="$(git rev-parse HEAD)"
DATABASE_NAME="asimposium-local"
WRANGLER_CONFIG="infra/wrangler.toml"
WRANGLER_ENTRY="apps/wire/node_modules/wrangler/bin/wrangler.js"

now_ms() { python3 -c 'import time; print(int(time.time() * 1000))'; }
PHASE_STARTED_AT="$(now_ms)"

emit() {
  # emit <phase> <status> <code> <detail> [extra-json-object]
  local phase="$1" status="$2" code="$3" detail="$4" extra="${5:-}"
  [ -n "$extra" ] || extra="{}"
  local finished
  finished="$(now_ms)"
  python3 -c '
import json, sys
record = {
    "tool": "bash", "package": "infra", "suite": "migration-e2e",
    "environment": sys.argv[1], "revision": sys.argv[2], "phase": sys.argv[3],
    "status": sys.argv[4], "code": sys.argv[5], "detail": sys.argv[6],
    "duration_ms": int(sys.argv[7]),
    "version": sys.argv[10], "run_id": sys.argv[9], "correlation_id": sys.argv[9] + "-" + sys.argv[3],
    "expected": "pass", "observed": sys.argv[4], "retries": 0,
    "first_difference": None if sys.argv[4] == "pass" else sys.argv[5],
    "reproduce": "scripts/e2e-migrations.sh " + sys.argv[1],
}
record.update(json.loads(sys.argv[8]))
print(json.dumps(record, separators=(",", ":")))
' "$TARGET" "$REVISION" "$phase" "$status" "$code" "$detail" \
    "$((finished - PHASE_STARTED_AT))" "$extra" "$RUN_ID" "$VERSION"
  PHASE_STARTED_AT="$finished"
}

fail_phase() {
  emit "$1" "fail" "$2" "$3" "${4:-}"
  exit 1
}

case "$TARGET" in
  local) ;;
  staging)
    # The disposable staging database, its deploy and smoke need the operator's
    # deploy authority (asimposiumorg-rs5n). Presence is tested, nothing is read
    # or simulated. A wrong origin is an error, not a missing setting, and comes first.
    if [ -n "${ASIMPOSIUM_STAGING_AGENT_BASE_URL:-}" ]; then
      e2e_require_staging_lane_origin AGENT 0 "$RUN_ID" migration-e2e "$PHASE_STARTED_AT" \
        "scripts/e2e-migrations.sh staging" || exit $?
    fi
    missing=()
    for required in CLOUDFLARE_API_TOKEN CLOUDFLARE_ACCOUNT_ID ASIMP_D1_DATABASE_ID_STAGING; do
      if [ -z "${!required:-}" ]; then missing+=("$required"); fi
    done
    if [ ${#missing[@]} -gt 0 ]; then
      emit "credentials" "blocked" "CREDENTIALS_ABSENT" \
        "Not set in this environment: ${missing[*]}. Presence was tested; no value was read."
      exit "$BLOCKED_EXIT_CODE"
    fi
    if [ -z "${ASIMPOSIUM_STAGING_AGENT_BASE_URL:-}" ] \
      || { [ -z "${ASIMPOSIUM_STAGING_TOKEN_FD:-}" ] && [ -z "${ASIMPOSIUM_STAGING_FELLOW_TOKEN:-}" ]; }; then
      emit "staging" "blocked" "STAGING_REHEARSAL_NOT_IMPLEMENTED" \
        "Cloudflare credentials are present, but staging origin/token fd are not provisioned; nothing was run."
      exit "$BLOCKED_EXIT_CODE"
    fi
    e2e_run_staging_lane "$REPO_ROOT" migrations migration-e2e 0 "$RUN_ID" "$PHASE_STARTED_AT" \
      "scripts/e2e-migrations.sh staging" "STAGING_REHEARSAL_NOT_IMPLEMENTED"
    exit $?
    ;;
  *)
    printf 'usage: scripts/e2e-migrations.sh [local|staging]\n' >&2
    exit 2
    ;;
esac

for tool in bun node python3 timeout; do
  if ! command -v "$tool" >/dev/null 2>&1; then
    emit "toolchain" "blocked" "TOOL_UNAVAILABLE" "$tool is not on PATH."
    exit "$BLOCKED_EXIT_CODE"
  fi
done
if [ ! -f "$WRANGLER_ENTRY" ]; then
  emit "toolchain" "blocked" "PINNED_WRANGLER_UNAVAILABLE" \
    "The workspace Wrangler is not installed. Run bun install --frozen-lockfile."
  exit "$BLOCKED_EXIT_CODE"
fi
emit "toolchain" "pass" "OK" "bun, node, python3, timeout and the pinned Wrangler are present"

# Reject an unknown binding or an invalid interruption before opening D1.
if ! FORWARD_COUNT="$(bun infra/migration-rehearsal.mjs count 2>/dev/null)"; then
  fail_phase "setup" "REHEARSAL_PLAN_REFUSED" "Could not confirm the exact local binding and forward migration range."
fi
KILL_AFTER="${E2E_MIGRATIONS_KILL_AFTER-$((RANDOM % (FORWARD_COUNT - 1) + 1))}"
if ! [[ "$KILL_AFTER" =~ ^[1-9][0-9]{0,3}$ ]] || [ "$KILL_AFTER" -ge "$FORWARD_COUNT" ]; then
  fail_phase "setup" "INVALID_KILL_TARGET" "E2E_MIGRATIONS_KILL_AFTER must be 1..$((FORWARD_COUNT - 1))."
fi
umask 077
PERSIST="$REPO_ROOT/e2e/artifacts/$RUN_ID"
if [ -L e2e ] || [ -L e2e/artifacts ] || ! mkdir -p e2e/artifacts || ! mkdir "$PERSIST"; then
  fail_phase "setup" "REHEARSAL_ROOT_UNAVAILABLE" "A fresh repository-local rehearsal directory is required."
fi
ARTIFACT="$(python3 -c 'import json; print(json.load(open("db/bootstrap/manifest.json"))["default_artifact_id"])')"

wrangler_local() {
  local node_binary
  node_binary="$(e2e_select_node_runtime)" || {
    emit "toolchain" "blocked" "GENUINE_NODE_UNAVAILABLE" "Genuine Node runtime is required for Wrangler."
    exit "$BLOCKED_EXIT_CODE"
  }
  "$node_binary" "$WRANGLER_ENTRY" d1 "$@" --local --persist-to "$PERSIST" --config "$WRANGLER_CONFIG"
}

# The local D1 file behind the binding, read only while no runner is live.
d1_file() {
  python3 -c '
import glob, os, sys
files = [path for path in glob.glob(os.path.join(sys.argv[1], "v3", "d1", "*", "*.sqlite"))
         if os.path.basename(path) != "metadata.sqlite"]
if len(files) != 1:
    sys.exit(1)
print(files[0])
' "$PERSIST"
}

# --- 1. bootstrap ------------------------------------------------------------
if ! output="$(bun infra/migrate.mjs --env local --local-persist-to "$PERSIST" --bootstrap "$ARTIFACT" --apply 2>&1)"; then
  code="$(printf '%s' "$output" | sed -n 's/.*"code":"\([A-Z_]*\)".*/\1/p' | head -1)"
  fail_phase "bootstrap" "${code:-BOOTSTRAP_FAILED}" "The disposable local D1 could not be bootstrapped."
fi
emit "bootstrap" "pass" "OK" "disposable local D1 bootstrapped at the manifest baseline" \
  "{\"bootstrap_artifact\":\"$ARTIFACT\"}"

# --- 2. sentinels and checkpoint ---------------------------------------------
SEED_SQL="INSERT INTO sponsors (sponsor_id, created_at, last_seen_at) VALUES ('usr_e2e_migrations_sentinel', 1760000000000, 1760000000001);
INSERT INTO problems (id, public_seq, created_at, updated_at) VALUES ('P-E2EMIGRATIONSENTINEL', 0, '2026-10-06T00:00:00.000Z', '2026-10-06T00:00:00.000Z');"
if ! wrangler_local execute "$DATABASE_NAME" --command "$SEED_SQL" >/dev/null 2>&1; then
  fail_phase "seed" "SEED_FAILED" "The sentinel rows could not be written at the baseline."
fi

SENTINEL_DIGEST_SQL="SELECT 'sponsor' AS kind, sponsor_id, created_at, last_seen_at FROM sponsors WHERE sponsor_id = 'usr_e2e_migrations_sentinel'
UNION ALL SELECT 'problem', id, created_at, updated_at FROM problems WHERE id = 'P-E2EMIGRATIONSENTINEL'"
sentinel_digest() {
  python3 -c '
import hashlib, json, sqlite3, sys
connection = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
rows = connection.execute(sys.argv[2]).fetchall()
if len(rows) != 2:
    sys.exit(1)
print(hashlib.sha256(json.dumps(sorted(map(list, rows)), sort_keys=True).encode()).hexdigest())
' "$(d1_file)" "$SENTINEL_DIGEST_SQL"
}
SENTINEL_BEFORE="$(sentinel_digest)" || fail_phase "seed" "SENTINEL_UNREADABLE" "The sentinel rows were not found after seeding."

# wrangler d1 export cannot target a --persist-to database, so the checkpoint
# is SQLite's own online backup of the local D1 file (restorable as is) and
# the digest of its SQL dump.
if ! CHECKPOINT_DIGEST="$(python3 -c '
import hashlib, sqlite3, sys
source = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
target = sqlite3.connect(sys.argv[2])
source.backup(target)
digest = hashlib.sha256()
for line in target.iterdump():
    digest.update(line.encode() + b"\n")
print(digest.hexdigest())
' "$(d1_file)" "$PERSIST/checkpoint-before.sqlite")"; then
  fail_phase "checkpoint" "CHECKPOINT_FAILED" "The baseline checkpoint of the local D1 could not be taken."
fi
emit "checkpoint" "pass" "OK" "sentinels seeded and the baseline checkpointed" \
  "{\"sentinel_digest\":\"$SENTINEL_BEFORE\",\"checkpoint_sha256\":\"$CHECKPOINT_DIGEST\"}"

# Take a consistent read only after the runner exits. The full dump covers
# catalog, application data, counters, lineage and all journal timestamps.
state_digest() {
  python3 -c '
import hashlib, json, sqlite3, sys
connection = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
connection.execute("BEGIN")
digest = hashlib.sha256()
if sys.argv[2] == "all":
    for line in connection.iterdump():
        digest.update(line.encode() + b"\n")
else:
    rows = connection.execute("SELECT * FROM _asimposium_migrations ORDER BY sequence LIMIT ?", (int(sys.argv[2]),)).fetchall()
    if len(rows) != int(sys.argv[2]):
        sys.exit(1)
    digest.update(json.dumps(rows).encode())
print(digest.hexdigest())
' "$(d1_file)" "${1:-all}"
}

journal_count() {
  python3 -c '
import sqlite3, sys
connection = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
print(connection.execute("SELECT COUNT(*) FROM _asimposium_migrations").fetchone()[0])
' "$(d1_file)"
}

# --- 3. Interrupt on both sides of a D1 commit ------------------------------
# Polling the journal can miss the requested step. The child now stops inside
# the actual apply loop, before it can launch the next Wrangler process.
interrupt_at() {
  local phase="$1" index="$2" exit_code=0 observed
  # Collect Bash's expected signal diagnostic separately from the JSON stream.
  { timeout 600s bun infra/migration-rehearsal.mjs interrupt "$index" "$RUN_ID" \
    >"$PERSIST/$phase.log" 2>&1 || exit_code=$?; } 2>"$PERSIST/$phase.stderr"
  observed="$(journal_count)" || fail_phase "$phase" "JOURNAL_UNREADABLE" "Could not read the stopped journal."
  if [ "$exit_code" -ne 137 ] || ! grep -Fxq "interrupt $index" "$PERSIST/$phase.log" || [ "$observed" -ne "$index" ]; then
    fail_phase "$phase" "INTERRUPTION_NOT_OBSERVED" "The runner did not stop at the selected boundary." \
      "{\"journal_records\":$observed,\"kill_after\":$index,\"exit_code\":$exit_code}"
  fi
  emit "$phase" "pass" "OK" "SIGKILL and the stopped journal agree at the selected boundary" \
    "{\"journal_records\":$observed,\"forward_migrations\":$FORWARD_COUNT,\"kill_after\":$index}"
}
interrupt_at "before-first-commit" 0
if [ "$(state_digest)" != "$CHECKPOINT_DIGEST" ]; then
  fail_phase "precommit" "BASELINE_CHANGED" "An interrupted first step changed the checkpointed database."
fi
interrupt_at "interrupt" "$KILL_AFTER"
interrupted_at="$KILL_AFTER"
prefix="$(state_digest "$interrupted_at")" || fail_phase "interrupt" "JOURNAL_UNREADABLE" "Could not fingerprint the committed prefix."

# --- 4. resume and idempotence -----------------------------------------------
if ! resumed="$(bun infra/migrate.mjs --env local --local-persist-to "$PERSIST" --apply 2>&1)"; then
  code="$(printf '%s' "$resumed" | sed -n 's/.*"code":"\([A-Z_]*\)".*/\1/p' | head -1)"
  fail_phase "resume" "${code:-RESUME_FAILED}" \
    "The resumed apply after the crash failed; re-run infra/migrate.mjs on the retained database for the diagnostic." \
    "{\"retained_database\":\"e2e/artifacts/$RUN_ID\"}"
fi
resumed_applied="$(printf '%s' "$resumed" | bun infra/migration-rehearsal.mjs verify "$interrupted_at" 2>/dev/null)" ||
  fail_phase "resume" "INVALID_APPLY_RECEIPT" "The resumed steps differ from the exact pending suffix."
if [ "$((interrupted_at + resumed_applied))" -ne "$FORWARD_COUNT" ]; then
  fail_phase "resume" "RESUME_INCOMPLETE" "The resumed apply did not finish exactly the remaining migrations." \
    "{\"journal_records_before\":$interrupted_at,\"applied\":$resumed_applied,\"forward_migrations\":$FORWARD_COUNT}"
fi
if [ "$(state_digest "$interrupted_at")" != "$prefix" ]; then
  fail_phase "resume" "HISTORY_CHANGED" "A committed journal row changed during resume."
fi
before_repeat="$(state_digest)" || fail_phase "resume" "SNAPSHOT_UNREADABLE" "Could not fingerprint the resumed database."
emit "resume" "pass" "OK" "the resumed apply finished exactly the remaining migrations" \
  "{\"applied\":$resumed_applied,\"journal_prefix_sha256\":\"$prefix\",\"database_sha256\":\"$before_repeat\"}"

if ! wrangler_local execute "$DATABASE_NAME" --command "$SENTINEL_DIGEST_SQL" --json 2>/dev/null |
  python3 -c '
import hashlib, json, sys
result, = json.load(sys.stdin)
rows = [[row["kind"], row["sponsor_id"], row["created_at"], row["last_seen_at"]]
        for row in result["results"]]
if result["success"] is not True or hashlib.sha256(json.dumps(sorted(rows)).encode()).hexdigest() != sys.argv[1]:
    sys.exit(1)
' "$SENTINEL_BEFORE" 2>/dev/null; then
  fail_phase "smoke" "SENTINEL_READ_FAILED" "Local D1 could not return both original sentinel rows after resume."
fi
emit "smoke" "pass" "OK" "Local D1 returned the original sponsor and problem" \
  "{\"sentinel_digest\":\"$SENTINEL_BEFORE\"}"

if ! again="$(bun infra/migrate.mjs --env local --local-persist-to "$PERSIST" --apply 2>&1)"; then
  fail_phase "idempotent" "SECOND_APPLY_FAILED" "The second apply after the resume failed."
fi
again_applied="$(printf '%s' "$again" | bun infra/migration-rehearsal.mjs verify "$FORWARD_COUNT" 2>/dev/null)" ||
  fail_phase "idempotent" "INVALID_APPLY_RECEIPT" "The second result did not confirm an empty plan at the expected head."
if [ "$again_applied" -ne 0 ]; then
  fail_phase "idempotent" "NOT_IDEMPOTENT" "The second apply applied migrations again."
fi
if [ "$(state_digest)" != "$before_repeat" ]; then
  fail_phase "idempotent" "DATABASE_CHANGED" "Catalog, journal or data changed on the second apply."
fi
emit "idempotent" "pass" "OK" "the second apply preserved the catalog, journal, counters and data" \
  "{\"applied\":0,\"database_sha256\":\"$before_repeat\"}"

# --- 5. invariants -----------------------------------------------------------
SENTINEL_AFTER="$(sentinel_digest)" || fail_phase "invariants" "SENTINEL_LOST" "A sentinel row did not survive the forward migration."
if [ "$SENTINEL_AFTER" != "$SENTINEL_BEFORE" ]; then
  fail_phase "invariants" "SENTINEL_CHANGED" "A sentinel row changed across the forward migration." \
    "{\"before\":\"$SENTINEL_BEFORE\",\"after\":\"$SENTINEL_AFTER\"}"
fi
if ! invariant="$(python3 -c '
import glob, hashlib, json, sqlite3, sys
connection = sqlite3.connect("file:" + sys.argv[1] + "?mode=ro", uri=True)
journal = connection.execute("SELECT id, sequence, digest FROM _asimposium_migrations ORDER BY sequence").fetchall()
manifest = json.load(open("db/bootstrap/manifest.json"))
head = next(a for a in manifest["artifacts"] if a["id"] == manifest["default_artifact_id"])["head_sequence"]
files = sorted(path for path in glob.glob("db/migrations/[0-9][0-9][0-9][0-9]_*.sql") if int(path.split("/")[-1][:4]) > head)
expected = [(path.split("/")[-1], int(path.split("/")[-1][:4]), hashlib.sha256(open(path, "rb").read()).hexdigest()) for path in files]
problems = []
if [tuple(row) for row in journal] != expected:
    problems.append("journal is not the exact forward suffix with file digests")
if connection.execute("PRAGMA integrity_check").fetchone()[0] != "ok":
    problems.append("integrity_check")
if connection.execute("PRAGMA foreign_key_check").fetchall():
    problems.append("foreign_key_check")
print(json.dumps({"problems": problems, "journal_records": len(journal), "head": journal[-1][1] if journal else None}))
sys.exit(1 if problems else 0)
' "$(d1_file)")"; then
  fail_phase "invariants" "INVARIANT_FAILED" "Post-migration invariants failed." "$invariant"
fi
emit "invariants" "pass" "OK" "journal is the exact forward suffix; sentinels unchanged; integrity and foreign keys clean" \
  "$(printf '%s' "$invariant" | python3 -c 'import json, sys; d = json.loads(sys.stdin.read()); d.pop("problems"); print(json.dumps(d))')"

emit "summary" "pass" "OK" "forward migration survived a mid-run crash, resumed, and is idempotent on a real local D1" \
  "{\"retained_database\":\"e2e/artifacts/$RUN_ID\"}"
