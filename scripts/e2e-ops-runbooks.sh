#!/usr/bin/env bash
# OPS.5 Runbook Index, Never-Log Redaction, and Audit-Logged Ops Commands Gate
# (bead asimposiumorg-vpx, Fable §13.3 / §14.3).
#
# Modes:
#   --local    (default) Exercises:
#              1. All 12 Fable §13.3 runbooks, docs/runbooks/INDEX.md, rehearsal log,
#                 never-log redaction corpus, append-only SHA-256 audit log, and dry-run /
#                 scratch-execute ops commands + planted detectors (`scripts/ops-vpx.test.ts`).
#              2. CLI `--help` contracts across all 6 `scripts/ops-*.ts` operator commands.
#              3. Live `scripts/ops-outbox-reconcile.ts` dry-run against a scratch SQLite DB
#                 proving healthy exit 0, stale backlog exit 1 and degraded exit 2.
#              4. Scheduled Workerd delivery, independent recovery and private R2 backups.
#   --staging  Fails closed (exit 78) unless non-production staging authority is
#              explicitly provisioned. Never touches production data.
set -euo pipefail
set +x

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "${SCRIPT_DIR}/.." && pwd)"
# shellcheck source=e2e/lib/run-diagnostics.sh
source "${REPO_ROOT}/e2e/lib/run-diagnostics.sh"

MODE=""
STARTED_MS="$(e2e_now_ms)"
RUN_ID="$(e2e_generated_run_id "ops-runbooks")"
SUITE="e2e-ops-runbooks"
REPRODUCE="bash scripts/e2e-ops-runbooks.sh"

invalid_arguments() {
  e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail OPS_RUNBOOK_ARGUMENT_INVALID "$REPRODUCE"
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
      echo "Usage: bash scripts/e2e-ops-runbooks.sh [--local | --staging]"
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
  if [[ "${ASIMPOSIUM_STAGING_AGENT_BASE_URL:-}" != "https://a-staging.asimposium.org" ]]; then
    e2e_emit_diagnostic "$SUITE" "$STARTED_MS" fail OPS_RUNBOOK_STAGING_ORIGIN_UNRECOGNIZED "$REPRODUCE --staging"
    exit 1
  fi
  e2e_run_staging_lane "$REPO_ROOT" ops-runbooks "$SUITE" 0 "$RUN_ID" "$STARTED_MS" "$REPRODUCE --staging" \
    "STAGING_OPS_RUNBOOK_DRILL_NOT_PROVISIONED" --unrecognized-code OPS_RUNBOOK_STAGING_ORIGIN_UNRECOGNIZED
  exit $?
fi

if ! command -v bun >/dev/null 2>&1; then
  e2e_emit_diagnostic "$SUITE" "$STARTED_MS" blocked BUN_UNAVAILABLE "$REPRODUCE --local"
  exit 78
fi
echo "==> [OPS.5 1/4] Running OPS.5 runbook index, never-log corpus, audit log & ops:* command suite"
bun test /dev/null --timeout=30000 scripts/ops-vpx.test.ts

echo "==> [OPS.5 2/4] Verifying CLI --help contracts for all 6 ops:* commands"
for cmd in \
  scripts/ops-event-verify.ts \
  scripts/ops-projection-rebuild.ts \
  scripts/ops-outbox-reconcile.ts \
  scripts/ops-artifact-inventory.ts \
  scripts/ops-cache-privacy-test.ts \
  scripts/ops-backup-restore-smoke.ts; do
  if [[ ! -f "$cmd" ]]; then
    echo "ERROR: missing contracted ops command: $cmd" >&2
    exit 1
  fi
  bun "$cmd" --help >/dev/null
done

echo "==> [OPS.5 3/4] Rehearsing ops-outbox-reconcile on migrated SQLite and planted failures"
SCRATCH="$(mktemp -d "${TMPDIR:-/tmp}/asimposium-ops-runbooks.XXXXXX")"
cleanup_scratch() {
  if [[ -n "${SCRATCH:-}" && -d "$SCRATCH" && ! -L "$SCRATCH" && "$SCRATCH" == "${TMPDIR:-/tmp}/asimposium-ops-runbooks."* ]]; then
    rm -rf -- "$SCRATCH"
  fi
}
trap cleanup_scratch EXIT
# shellcheck disable=SC2016 # JavaScript template literals intentionally run inside single-quoted bun -e
bun -e '
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { migratedSqlite } from "./apps/wire/test/support/migrated-sqlite.ts";
const directory = process.argv[1];
const db = migratedSqlite();
const timestamp = "2020-01-01T00:00:00.000Z";
const digest = "a".repeat(64);
const save = (name) => writeFileSync(join(directory, `${name}.sqlite`), db.serialize());
db.run(`INSERT INTO problems (id, public_seq, chain_version, chain_digest, created_at, updated_at)
        VALUES (?, 1, 2, ?, ?, ?)`,
  ["P-1", digest, timestamp, timestamp]);
db.run(`INSERT INTO krater_integrity_backfill
          (problem_id, state, legacy_event_count, completed_at, chain_version)
        VALUES (?, ?, 0, ?, 2)`, ["P-1", "complete", timestamp]);
db.run(`INSERT INTO events
          (id, problem_id, seq, type, object_kind, object_id, object_version,
           payload_sha256, row_digest, chain_digest, created_at)
        VALUES (?, ?, 1, ?, ?, ?, 1, ?, ?, ?, ?)`,
  ["EV-1", "P-1", "claim.created", "claim", "C-1", digest, digest, digest, timestamp]);
db.run("INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)",
  ["EV-1", digest, "{}"]);
db.run(`INSERT INTO claims (id, problem_id, statement, payload_sha256, source_seq, created_at)
        VALUES (?, ?, ?, ?, 1, ?)`, ["C-1", "P-1", "Finite sums", digest, timestamp]);
db.run(`INSERT INTO outbox (event_id, problem_id, kind, dedupe_key, payload_sha256, state, created_at)
        VALUES (?, ?, ?, ?, ?, ?, ?)`,
  ["EV-1", "P-1", "search.index", "search.index:EV-1", digest, "pending", timestamp]);
save("lagging");
db.run("UPDATE outbox SET created_at = ?", ["invalid"]);
save("unknown-age");
db.run("UPDATE outbox SET state = ?, created_at = ?, delivered_at = ?", ["delivered", timestamp, timestamp]);
save("index-gap");
const control = (version, visibility) => db.run(`INSERT INTO content_controls
  (control_id, problem_id, target_kind, target_ref, visibility, source,
   reason_category, actor, reason, version, created_at)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  [`CC-${version}`, "P-1", "claim", "C-1@1", visibility, "operator",
    "integrity", "test", "Fixture control", version, timestamp]);
control(1, "hidden");
save("hidden");
control(2, "visible");
save("restored");
db.run("INSERT INTO public_claim_fts (claim_id, problem_id, statement) VALUES (?, ?, ?)",
  ["C-1", "P-1", "An earlier version"]);
save("outdated-text");
db.run("UPDATE public_claim_fts SET statement = ?", ["Finite sums"]);
save("healthy");
const retry = Date.now() + 600_000;
db.run("UPDATE herald_room_outbox SET generation = generation + 1, requested_at = ?, retry_at = ? WHERE problem_id = ?",
  [Date.parse(timestamp), retry, "P-1"]);
save("public-room");
db.run(`INSERT INTO herald_workshop_outbox
  (fellow_id, problem_id, generation, requested_at, retry_at) VALUES (?, ?, 1, ?, ?)`,
  ["private-canary", "P-1", retry, retry]);
save("mixed-unknown");
db.run("UPDATE herald_room_outbox SET delivered_generation = generation WHERE problem_id = ?", ["P-1"]);
db.run("UPDATE herald_workshop_outbox SET requested_at = ? WHERE problem_id = ?", [Date.parse(timestamp), "P-1"]);
save("workshop");
db.run("UPDATE herald_workshop_outbox SET delivered_generation = generation WHERE problem_id = ?", ["P-1"]);
save("delivered-rooms");
// Confirm 0186 outbox-kind guard refuses unrecognized kinds on fresh writes,
// then drop the trigger on this ephemeral scratch snapshot to seed legacy
// pre-0186 unrecognized-kind rows for ops-outbox-reconcile safety coverage.
let rejectedUnknownKind = false;
try {
  db.run(`INSERT INTO outbox
    (event_id, problem_id, kind, dedupe_key, payload_sha256, state, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)`,
    ["EV-1", "P-1", "private-canary", "guard-check", digest, "pending", timestamp]);
} catch (err) {
  rejectedUnknownKind = String(err).includes("INVALID_OUTBOX_KIND");
}
if (!rejectedUnknownKind) {
  throw new Error("expected 0186 trigger to reject unrecognized outbox kind");
}
db.run("DROP TRIGGER IF EXISTS outbox_kind_check_insert");
for (const [index, kind] of ["search.index", "__proto__", "private-canary", "private-canary", "__proto__"].entries()) {
  const held = index >= 3;
  db.run(`INSERT INTO outbox
    (event_id, problem_id, kind, dedupe_key, payload_sha256, state, created_at, quarantine_code, quarantined_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ["EV-1", "P-1", kind, "sample-" + index, digest, "pending", timestamp,
     held ? "OUTBOX_KIND_INVALID" : null, held ? timestamp : null]);
}
save("unrecognized-kinds");
db.run("DROP TABLE public_claim_fts");
save("incomplete");
db.close();
' "${SCRATCH}"

for snapshot in healthy index-gap hidden restored outdated-text lagging unknown-age public-room mixed-unknown workshop delivered-rooms unrecognized-kinds incomplete; do
  case "$snapshot" in
    healthy | index-gap | hidden | restored | outdated-text | delivered-rooms) want_rc=0 ;;
    lagging | public-room | workshop | unrecognized-kinds) want_rc=1 ;;
    unknown-age | mixed-unknown | incomplete) want_rc=2 ;;
  esac
  rc=0
  bun scripts/ops-outbox-reconcile.ts --sqlite "${SCRATCH}/${snapshot}.sqlite" --dry-run \
    >"${SCRATCH}/${snapshot}.json" 2>"${SCRATCH}/${snapshot}.err" || rc=$?
  if [[ "$rc" -ne "$want_rc" ]]; then
    echo "ERROR: ops:outbox-reconcile ${snapshot} exited ${rc}, expected ${want_rc}" >&2
    exit 1
  fi
  if grep -Eq 'private-canary|__proto__|sqlite_path|asimposium-ops-runbooks\.' "${SCRATCH}/${snapshot}.json" "${SCRATCH}/${snapshot}.err"; then
    echo "ERROR: ops:outbox-reconcile exported private labels or a local path" >&2
    exit 1
  fi
done

reject_snapshot_arguments() {
  local output rc=0
  output="$(bun scripts/ops-outbox-reconcile.ts "$@" 2>&1)" || rc=$?
  if [[ "$rc" != 2 || "$output" != '{"error":"UNKNOWN_ARGUMENT"}' ]]; then
    echo "ERROR: snapshot command failed to reject invalid inputs safely" >&2
    exit 1
  fi
}
reject_snapshot_arguments --sqlite "${SCRATCH}/healthy.sqlite" --sqlite "${SCRATCH}/lagging.sqlite"
reject_snapshot_arguments --sqlite --dry-run
reject_snapshot_arguments --canary

# shellcheck disable=SC2016 # JavaScript template literals intentionally run inside single-quoted bun -e
bun -e '
import assert from "node:assert/strict";
import { join } from "node:path";
const result = (name, ext = "json") => Bun.file(join(process.argv[1], `${name}.${ext}`)).json();
assert.equal((await result("healthy")).unindexed_public_claims, 0);
assert.equal((await result("index-gap")).unindexed_public_claims, 1);
assert.equal((await result("hidden")).unindexed_public_claims, 0);
assert.equal((await result("restored")).unindexed_public_claims, 1);
assert.equal((await result("outdated-text")).unindexed_public_claims, 1);
assert.equal((await result("lagging")).oldest_pending_age_alert, "at-or-above-threshold");
assert.equal((await result("unknown-age")).oldest_pending_age_alert, "degraded");
const kinds = await result("unrecognized-kinds");
assert.equal(kinds.pending, 3);
assert.equal(kinds.quarantined_count, 2);
assert.deepEqual(kinds.by_kind_pending, { "search.index": 1, unknown: 2 });
assert.deepEqual(kinds.by_kind_quarantined, { unknown: 2 });
assert.equal((await result("public-room")).rooms.public.oldest_pending_age_alert, "at-or-above-threshold");
const mixed = (await result("mixed-unknown")).rooms;
assert.equal(mixed.public.oldest_pending_age_alert, "at-or-above-threshold");
assert.equal(mixed.workshop.oldest_pending_age_alert, "degraded");
const pending = (await result("workshop")).rooms;
assert.equal(pending.public.pending, 0);
assert.equal(pending.workshop.pending, 1);
assert.equal(pending.workshop.oldest_pending_age_alert, "at-or-above-threshold");
for (const room of Object.values((await result("delivered-rooms")).rooms)) {
  assert.equal(room.pending, 0);
  assert.equal(room.oldest_pending_age_alert, "not-pending");
}
assert.deepEqual(await result("incomplete", "err"), { error: "OUTBOX_SNAPSHOT_UNAVAILABLE" });
' "${SCRATCH}"

echo "==> [OPS.5 4/4] Rehearsing scheduled delivery and recovery in local Workerd, D1 and R2"
bash scripts/e2e-observability.sh --target local

REV="$(git rev-parse --short HEAD 2>/dev/null || echo unknown)"
printf '{"facility":"OPS.2a","gate":"OPS5_RUNBOOKS_LOCAL_PASS","bead":"asimposiumorg-vpx","revision":"%s","mode":"local","runbooks_verified":12,"ops_commands_verified":6,"does_not_prove":["hosted staging restore drill (rs5n)","live Cloudflare R2/D1 incident execution"]}\n' "$REV"
e2e_emit_and_optionally_record 0 "$RUN_ID" "$SUITE" "$STARTED_MS" "pass" "OPS5_RUNBOOKS_LOCAL_PASS" "$REPRODUCE"
