#!/usr/bin/env bash
#
# S-3 local binding gate. The positive phase starts a real local workerd with
# Wrangler's D1 and R2 bindings, writes a private workshop spill, reads it
# back only through its D1-bound private route, and renders public faces from
# D1 events. It intentionally leaves its unique workerd state directory
# behind; no test cleanup deletes data.
#
# The final staging record remains blocked with exit 78. Local proof cannot
# establish production routes, Propylon/OAuth identity, a paired browser view,
# or a deployed R2 namespace.

set -u -o pipefail
# shellcheck disable=SC2016 # Embedded child programs expand only inside their child shells.

readonly BLOCKED_EXIT=78
readonly REPRODUCE="bash scripts/e2e-s3-split.sh"
readonly WRANGLER="apps/wire/node_modules/.bin/wrangler"
readonly CONFIG="apps/wire/src/split/wrangler.s3.toml"
readonly ENTRYPOINT="apps/wire/src/split/local-worker.ts"
readonly CHECKER="apps/wire/src/split/local-check.ts"
readonly STARTED_SECONDS="${SECONDS}"
readonly CHECKER_DEADLINE_SECONDS=90

emit() {
  printf '%s\n' "$1"
}

json_string() {
  S3_JSON_VALUE="$1" bun --eval 'process.stdout.write(JSON.stringify(process.env.S3_JSON_VALUE));'
}

duration_ms() {
  printf '%s' "$(( (SECONDS - STARTED_SECONDS) * 1000 ))"
}

is_retained_signal_status() {
  [[ "$1" == "129" || "$1" == "130" || "$1" == "143" ]]
}

mint_hex_token() {
  local byte_count="$1"
  [[ "${byte_count}" =~ ^([1-9]|[1-9][0-9]|1[0-2][0-8])$ ]] || return 1
  # /dev/urandom through od avoids a Bun process boot per token. Under load a
  # bun --eval spawn cost more wall time than every verification ps combined,
  # and these two tokens sit on every self-test plant's critical path ahead of
  # its semantic deadline. Entropy source and output format are unchanged:
  # byte_count cryptographic bytes as lowercase hex, no separators.
  od -An -N"${byte_count}" -tx1 /dev/urandom | tr -d ' \n'
}

port_is_busy() {
  (exec 3<>"/dev/tcp/127.0.0.1/$1") 2>/dev/null && exec 3<&- && return 0
  return 1
}

S3_NO_WORKER_PORT_PRESTART=0
if [[ "${S3_SELF_TEST_CHECKER_TIMEOUT:-0}" == "1" || \
  "${S3_SELF_TEST_CHECKER_CONTAINMENT_FAILURE:-0}" == "1" || \
  "${S3_SELF_TEST_CHECKER_EXIT_1:-0}" == "1" || \
  "${S3_SELF_TEST_IDENTITY_MISMATCH:-0}" == "1" || \
  "${S3_SELF_TEST_TERM_RESISTANT_CHILD:-0}" == "1" || \
  "${S3_SELF_TEST_SECOND_SIGNAL_DURING_CLEANUP:-0}" == "1" || \
  "${S3_SELF_TEST_POST_REAP_INSPECTION_FAILURE:-0}" == "1" || \
  "${S3_SELF_TEST_POST_KILL_REAP_UNCERTAINTY:-0}" == "1" || \
  -n "${S3_SELF_TEST_KILL_DISPATCH_SIGNAL_OWNER:-}" || \
  -n "${S3_SELF_TEST_ORDINARY_SIGNAL_HANDOFF:-}" || \
  -n "${S3_SELF_TEST_DISPATCH_STARTUP_SIGNAL:-}" || \
  -n "${S3_SELF_TEST_STARTUP_SIGNAL_WINDOW:-}" ]]; then
  S3_NO_WORKER_PORT_PRESTART=1
fi
readonly S3_NO_WORKER_PORT_PRESTART
S3_PORT_EXPLICIT=0
if [[ -n "${S3_PORT:-}" ]]; then
  if ! [[ "${S3_PORT}" =~ ^[0-9]{2,5}$ ]] || (( S3_PORT < 1024 || S3_PORT > 65535 )); then
    emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"S3_PORT_INVALID","reproduce":"bash scripts/e2e-s3-split.sh"}'
    exit 1
  fi
  S3_PORT_EXPLICIT=1
elif (( S3_NO_WORKER_PORT_PRESTART == 1 )); then
  # These self-tests either exit before Worker launch or terminate the exact
  # startup supervisor before listener proof. Allocating and releasing an
  # unrelated fixed port here created a bind gap in which a concurrent local
  # process could divert the ownership proof through S3_PORT_OCCUPIED. Port 0
  # leaves any startup bind atomically owned by the child.
  S3_PORT=0
else
  # The production child binds port 0 itself. The controller discovers the
  # already-owned listener by exact process group plus its random readiness
  # nonce; there is no parent allocate/close/later-bind gap to steal.
  S3_PORT=0
fi
readonly S3_PORT S3_PORT_EXPLICIT
ORIGIN="http://127.0.0.1:${S3_PORT}"
S3_RUN_TOKEN="$(mint_hex_token 32)" || {
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"S3_AUTHORITY_TOKEN_UNAVAILABLE","reproduce":"bash scripts/e2e-s3-split.sh"}'
  exit 1
}
S3_READINESS_NONCE="s3-ready-$(mint_hex_token 16)" || {
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"S3_READINESS_NONCE_UNAVAILABLE","reproduce":"bash scripts/e2e-s3-split.sh"}'
  exit 1
}
if ! [[ "${S3_RUN_TOKEN}" =~ ^[a-f0-9]{64}$ && "${S3_READINESS_NONCE}" =~ ^s3-ready-[a-f0-9]{32}$ ]]; then
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"S3_LOCAL_TOKEN_FORMAT_INVALID","reproduce":"bash scripts/e2e-s3-split.sh"}'
  exit 1
fi
readonly S3_RUN_TOKEN S3_READINESS_NONCE

if (( S3_PORT_EXPLICIT == 1 )) && port_is_busy "${S3_PORT}"; then
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"S3_PORT_OCCUPIED","reproduce":"bash scripts/e2e-s3-split.sh"}'
  exit 1
fi


# Trailing X's are required by GNU mktemp; BSD mktemp accepts them too.
STATE_DIR="$(mktemp -d "${TMPDIR:-/tmp}/asimposium-s3-local.XXXXXXXX")"
readonly STATE_DIR
readonly SERVER_LOG="${STATE_DIR}/wrangler.log"
readonly CHECK_LOG="${STATE_DIR}/check.log"
readonly TERM_RESISTANT_STATE_FILE="${STATE_DIR}/term-resistant-held-open"
readonly SERVER_RESOURCE_PORT_FILE="${STATE_DIR}/server-resource-port"
readonly CHECKER_RESISTANT_STATE_FILE="${STATE_DIR}/checker-resistant-held-open"
readonly CHECKER_RESOURCE_PORT_FILE="${STATE_DIR}/checker-resource-port"
if [[ ! -d "${STATE_DIR}" || -L "${STATE_DIR}" ]]; then
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"LOCAL_PERSIST_DIR_INVALID","reproduce":"bash scripts/e2e-s3-split.sh"}'
  exit 1
fi

SERVER_SUPERVISOR_PID=""
SERVER_PGID=""
SERVER_SUPERVISOR_STARTED_AT=""
SERVER_SUPERVISOR_TOKEN=""
SERVER_PAYLOAD_PID=""
SERVER_PAYLOAD_PID_FILE=""
SERVER_PAYLOAD_STATUS_FILE=""
SERVER_SUPERVISOR_REAPED=0
SERVER_SUPERVISOR_KILL_DISPATCHED=0
SERVER_RESOURCE_PORT=""
SERVER_LISTENER_OWNERSHIP_OBSERVED=0
CLEANUP_PENDING_PGID=""
CHECKER_SUPERVISOR_PID=""
CHECKER_PGID=""
CHECKER_SUPERVISOR_STARTED_AT=""
CHECKER_SUPERVISOR_TOKEN=""
CHECKER_PAYLOAD_PID=""
CHECKER_PAYLOAD_PID_FILE=""
CHECKER_PAYLOAD_STATUS_FILE=""
CHECKER_SUPERVISOR_REAPED=0
CHECKER_SUPERVISOR_KILL_DISPATCHED=0
CHECKER_CLEANUP_PENDING_PGID=""
CHECKER_RESOURCE_PORT=""
CHECKER_LISTENER_OWNERSHIP_OBSERVED=0
CONTROLLER_PGID=""
SUPERVISOR_PID=""
SUPERVISOR_PGID=""
SUPERVISOR_STARTED_AT=""
SUPERVISOR_TOKEN=""
SUPERVISOR_PAYLOAD_PID_FILE=""
SUPERVISOR_PAYLOAD_STATUS_FILE=""
SUPERVISOR_DIRECT_CHILD=0
SUPERVISOR_READY=0
SUPERVISOR_KILL_DISPATCHED=0
STARTUP_SIGNAL_STATUS=0
STARTUP_SIGNAL_NAME=""
STARTUP_SIGNAL_HANDOFF_ACTIVE=0
ORDINARY_SIGNAL_HANDOFF_ACTIVE=0
SIGNAL_TRAP_PHASE="uninstalled"
KILL_DISPATCH_PREVIOUS_SIGNAL_TRAP_PHASE=""
KILL_DISPATCH_SIGNAL_STATUS=0
KILL_DISPATCH_SIGNAL_NAME=""
TEST_STARTUP_SIGNAL_WINDOW=""
TEST_STARTUP_SIGNAL_TRIGGERED=0
TEST_DISPATCH_STARTUP_SIGNAL_OWNER=""
TEST_GROUP_INSPECTION_FAILURES_REMAINING=0
TEST_REPEAT_SIGNAL_DURING_CLEANUP=0
TEST_REPEATED_SIGNALS_SENT=0
TEST_EXPECT_PAYLOAD_LEADER_EXIT=0
TEST_PAYLOAD_LEADER_EXIT_OBSERVED=0
TEST_KILLED_SUPERVISOR_REAPED_BEFORE_SCAN=0
TEST_POST_REAP_GROUP_INSPECTION_FAILURES_REMAINING=0
TEST_POST_REAP_GROUP_INSPECTION_FAILURE_OBSERVED=0
TEST_POST_REAP_INSPECTION_ONLY_RETRY_OBSERVED=0
TEST_POST_REAP_SIGNAL_ATTEMPTS=0
TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING=0
TEST_POST_KILL_REAP_UNCERTAINTY_OBSERVED_COUNT=0
TEST_POST_KILL_REAP_WAIT_ONLY_RETRY_COUNT=0
TEST_POST_KILL_SIGNAL_ATTEMPTS=0
TEST_KILL_DISPATCH_SIGNAL_OWNER=""
TEST_KILL_DISPATCH_SIGNAL_TRIGGERED=0
TEST_KILL_DISPATCH_STATE_VISIBLE_BEFORE_REDELIVERY=0
TEST_KILL_DISPATCH_SIGNAL_REDELIVERED=0
TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_RESTORE=0
TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_STARTUP_RESTORE=0
TEST_KILL_DISPATCH_SECOND_SIGNAL_TRIGGERED=0
TEST_KILL_DISPATCH_SIGNAL_PGID=""
TEST_ORDINARY_SIGNAL_HANDOFF=""
TEST_ORDINARY_SIGNAL_FIRST_TRIGGERED=0
TEST_ORDINARY_SIGNAL_SECOND_TRIGGERED=0
TEST_ORDINARY_SIGNAL_HANDOFF_COMPLETED=0
REAPED_GROUP_MEMBERS=""
TEST_IDENTITY_RECOVERY=0
TEST_IDENTITY_REAL_STARTED_AT=""
TEST_IDENTITY_REAL_TOKEN=""
TEST_PROVISIONAL_REAL_STARTED_AT=""
TEST_PROVISIONAL_REAL_TOKEN=""
TEST_PROVISIONAL_RECOVERY=0
TEST_EXACT_CHECK_FAILURES_REMAINING=0
TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_PID=""
TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_FILE=""
TEST_STATE_HOLDER_RELEASED_AFTER_BROAD_FILE=""
TEST_STATE_HOLDER_BROAD_ERROR_PLANT=""
CLEANUP_ATTEMPTS_USED=0
SERVER_SUPERVISOR_LIFECYCLE_STATUS="not_started"
SERVER_PAYLOAD_LIFECYCLE_STATUS="not_started"
CHECKER_SUPERVISOR_LIFECYCLE_STATUS="not_started"
CHECKER_PAYLOAD_LIFECYCLE_STATUS="not_started"
readonly CLEANUP_TERM_ATTEMPTS=30
readonly CLEANUP_KILL_ATTEMPTS=20
readonly CLEANUP_RETRY_ATTEMPTS=2
readonly DIRECT_IDENTITY_ATTEMPTS=20
term_mode="${S3_SELF_TEST_TERM_RESISTANT_CHILD:-0}"
identity_mode="${S3_SELF_TEST_IDENTITY_MISMATCH:-0}"
second_signal_mode="${S3_SELF_TEST_SECOND_SIGNAL_DURING_CLEANUP:-0}"
post_reap_inspection_mode="${S3_SELF_TEST_POST_REAP_INSPECTION_FAILURE:-0}"
post_kill_reap_mode="${S3_SELF_TEST_POST_KILL_REAP_UNCERTAINTY:-0}"
provisional_exact_mode="${S3_SELF_TEST_PROVISIONAL_EXACT_FAILURE:-0}"
pid_reuse_mode="${S3_SELF_TEST_PID_REUSE:-0}"
checker_timeout_mode="${S3_SELF_TEST_CHECKER_TIMEOUT:-0}"
checker_containment_mode="${S3_SELF_TEST_CHECKER_CONTAINMENT_FAILURE:-0}"
checker_exit_one_mode="${S3_SELF_TEST_CHECKER_EXIT_1:-0}"
state_holder_recheck_mode="${S3_SELF_TEST_STATE_HOLDER_RECHECK:-0}"
TEST_DISPATCH_STARTUP_SIGNAL_OWNER="${S3_SELF_TEST_DISPATCH_STARTUP_SIGNAL:-}"
TEST_STARTUP_SIGNAL_WINDOW="${S3_SELF_TEST_STARTUP_SIGNAL_WINDOW:-}"
TEST_KILL_DISPATCH_SIGNAL_OWNER="${S3_SELF_TEST_KILL_DISPATCH_SIGNAL_OWNER:-}"
TEST_ORDINARY_SIGNAL_HANDOFF="${S3_SELF_TEST_ORDINARY_SIGNAL_HANDOFF:-}"
if [[ "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" == "provisional_startup_restore_int" ]]; then
  TEST_KILL_DISPATCH_SIGNAL_OWNER="provisional"
  TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_STARTUP_RESTORE=1
elif [[ "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" == *_restore_int ]]; then
  TEST_KILL_DISPATCH_SIGNAL_OWNER="${TEST_KILL_DISPATCH_SIGNAL_OWNER%_restore_int}"
  TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_RESTORE=1
fi
if [[ ! "${term_mode}" =~ ^[01]$ || ! "${identity_mode}" =~ ^[01]$ || \
  ! "${second_signal_mode}" =~ ^[01]$ || ! "${post_reap_inspection_mode}" =~ ^[01]$ || \
  ! "${post_kill_reap_mode}" =~ ^[01]$ || \
  ! "${provisional_exact_mode}" =~ ^[01]$ || \
  ! "${pid_reuse_mode}" =~ ^[01]$ || ! "${checker_timeout_mode}" =~ ^[01]$ || \
  ! "${checker_containment_mode}" =~ ^[01]$ || ! "${checker_exit_one_mode}" =~ ^[01]$ || \
  ! "${state_holder_recheck_mode}" =~ ^[01]$ ]] || \
  { [[ -n "${TEST_DISPATCH_STARTUP_SIGNAL_OWNER}" ]] && [[ ! "${TEST_DISPATCH_STARTUP_SIGNAL_OWNER}" =~ ^(server|checker)$ ]]; } || \
  { [[ -n "${TEST_STARTUP_SIGNAL_WINDOW}" ]] && [[ ! "${TEST_STARTUP_SIGNAL_WINDOW}" =~ ^(background_spawn|scratch_assignment|stop_proof|adoption|cont_release|return)$ ]]; } || \
  { [[ -n "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" ]] && [[ ! "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" =~ ^(server|checker|provisional)$ ]]; } || \
  { [[ -n "${TEST_ORDINARY_SIGNAL_HANDOFF}" ]] && [[ ! "${TEST_ORDINARY_SIGNAL_HANDOFF}" =~ ^(runtime_to_startup|startup_to_runtime)$ ]]; } || \
  (( term_mode + identity_mode + second_signal_mode + post_reap_inspection_mode + post_kill_reap_mode + provisional_exact_mode + \
    pid_reuse_mode + checker_timeout_mode + checker_containment_mode + checker_exit_one_mode + \
    state_holder_recheck_mode + \
    (${#TEST_STARTUP_SIGNAL_WINDOW} > 0) + (${#TEST_DISPATCH_STARTUP_SIGNAL_OWNER} > 0) + \
    (${#TEST_KILL_DISPATCH_SIGNAL_OWNER} > 0) + (${#TEST_ORDINARY_SIGNAL_HANDOFF} > 0) > 1 )); then
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"S3_SELF_TEST_MODE_INVALID","reproduce":"bash scripts/e2e-s3-split.sh"}'
  exit 1
fi
if [[ ! -x "${WRANGLER}" ]]; then
  emit '{"tool":"wrangler","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"WRANGLER_UNAVAILABLE","reproduce":"bash scripts/e2e-s3-split.sh"}'
  exit 1
fi
# The shell-only self-test modes run bash/sleep/lsof fixtures and exit
# before any Worker launch or checker phase; their transcripts never embed
# WRANGLER_VERSION_JSON. The version probe is a full Node/Wrangler boot
# (2-3.5s under load) on every such plant's critical path ahead of its
# semantic deadline, so it runs only where a transcript can consume it.
shell_only_selftest=0
if (( term_mode == 1 || identity_mode == 1 || second_signal_mode == 1 || \
  post_reap_inspection_mode == 1 || post_kill_reap_mode == 1 || provisional_exact_mode == 1 || \
  pid_reuse_mode == 1 || state_holder_recheck_mode == 1 )) || \
  [[ -n "${TEST_STARTUP_SIGNAL_WINDOW}" || -n "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" || \
    -n "${TEST_ORDINARY_SIGNAL_HANDOFF}" ]]; then
  shell_only_selftest=1
fi
readonly SHELL_ONLY_SELFTEST="${shell_only_selftest}"
if (( SHELL_ONLY_SELFTEST == 1 )); then
  # Never emitted on this path; the placeholder keeps downstream JSON valid.
  WRANGLER_VERSION="unavailable"
  WRANGLER_VERSION_JSON='"unavailable"'
else
  WRANGLER_VERSION="$("${WRANGLER}" --version)"
  WRANGLER_VERSION_JSON="$(json_string "${WRANGLER_VERSION}")" || {
    emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"WRANGLER_VERSION_ENCODING_FAILED","reproduce":"bash scripts/e2e-s3-split.sh"}'
    exit 1
  }
fi
readonly WRANGLER_VERSION
readonly WRANGLER_VERSION_JSON

process_group_of() {
  local pid="$1" pgid status
  [[ "${pid}" =~ ^[0-9]+$ ]] || return 2
  pgid="$(ps -o pgid= -p "${pid}" 2>/dev/null)"
  status=$?
  (( status == 0 )) || return 2
  pgid="${pgid//[[:space:]]/}"
  [[ "${pgid}" =~ ^[0-9]+$ ]] || return 2
  printf '%s\n' "${pgid}"
}

mint_supervisor_token() {
  # Same rationale as mint_hex_token: 16 urandom bytes as 32 hex chars, no Bun
  # boot. Satisfies the same ^[A-Za-z0-9]{32}$ authority format.
  od -An -N16 -tx1 /dev/urandom | tr -d ' \n'
}

supervisor_identity_is_exact() {
  local pid="$1" pgid="$2" started_at="$3" token="$4"
  local observation observed_pid observed_pgid l1 l2 l3 l4 l5
  local observed_started observed_command status
  [[ "${pid}" =~ ^[0-9]+$ && "${pgid}" =~ ^[0-9]+$ ]] || return 1
  [[ -n "${started_at}" && "${token}" =~ ^[A-Za-z0-9]{32}$ ]] || return 1
  # One ps snapshot yields every field from the same kernel sample. Four
  # separate spawns sampled the process at four different instants (weaker
  # evidence) and their accumulated fork/exec latency under load pushed the
  # bounded self-test plants past their semantic deadlines. command= is last,
  # so -ww cannot truncate it into the parsed fields; LC_ALL=C pins the
  # lstart token count. Trailing lstart padding is rebuilt away on BOTH the
  # capture side (pin_provisional_supervisor_identity) and this comparison
  # side, so exact equality semantics are unchanged.
  observation="$(LC_ALL=C ps -ww -o pid=,pgid=,lstart=,command= -p "${pid}" 2>/dev/null)"; status=$?
  (( status == 0 )) || return 1
  read -r observed_pid observed_pgid l1 l2 l3 l4 l5 observed_command <<< "${observation}"
  [[ "${observed_pid}" =~ ^[0-9]+$ && "${observed_pgid}" =~ ^[0-9]+$ ]] || return 1
  [[ -n "${l5}" && -n "${observed_command}" ]] || return 1
  observed_started="${l1} ${l2} ${l3} ${l4} ${l5}"
  [[ "${observed_pid}" == "${pid}" && "${observed_pgid}" == "${pgid}" ]] || return 1
  [[ "${observed_started}" == "${started_at}" ]] || return 1
  [[ "${observed_command}" == *"s3-pinned-supervisor:${token}"* ]]
}

supervisor_direct_child_is_exact() {
  local pid="$1" started_at="$2" token="$3"
  local observation observed_pid l1 l2 l3 l4 l5
  local observed_started observed_command status
  [[ "${pid}" =~ ^[0-9]+$ && -n "${started_at}" ]] || return 1
  [[ "${token}" =~ ^[A-Za-z0-9]{32}$ ]] || return 1
  if (( TEST_EXACT_CHECK_FAILURES_REMAINING > 0 )); then
    TEST_EXACT_CHECK_FAILURES_REMAINING=$((TEST_EXACT_CHECK_FAILURES_REMAINING - 1))
    return 1
  fi
  # Single atomic snapshot: same fields, one kernel sample, one spawn. See the
  # snapshot note in supervisor_identity_is_exact for the deadline rationale.
  observation="$(LC_ALL=C ps -ww -o pid=,lstart=,command= -p "${pid}" 2>/dev/null)"; status=$?
  (( status == 0 )) || return 1
  read -r observed_pid l1 l2 l3 l4 l5 observed_command <<< "${observation}"
  [[ "${observed_pid}" =~ ^[0-9]+$ && -n "${l5}" && -n "${observed_command}" ]] || return 1
  observed_started="${l1} ${l2} ${l3} ${l4} ${l5}"
  [[ "${observed_pid}" == "${pid}" ]] || return 1
  [[ "${observed_started}" == "${started_at}" ]] || return 1
  [[ "${observed_command}" == *"s3-pinned-supervisor:${token}"* ]]
}

pin_provisional_supervisor_identity() {
  local observation l1 l2 l3 l4 l5
  local observed_started observed_command status
  (( SUPERVISOR_DIRECT_CHILD == 1 )) || return 1
  [[ "${SUPERVISOR_PID}" =~ ^[0-9]+$ ]] || return 1
  [[ "${SUPERVISOR_TOKEN}" =~ ^[A-Za-z0-9]{32}$ ]] || return 1
  for _attempt in $(seq 1 "${DIRECT_IDENTITY_ATTEMPTS}"); do
    # One atomic snapshot feeds both the initial marker probe and the stored
    # lstart anchor; the rebuilt started_at drops only ps column padding.
    observation="$(LC_ALL=C ps -ww -o lstart=,command= -p "${SUPERVISOR_PID}" 2>/dev/null)"; status=$?
    (( status == 0 )) || { sleep 0.05; continue; }
    read -r l1 l2 l3 l4 l5 observed_command <<< "${observation}"
    [[ -n "${l5}" ]] || { sleep 0.05; continue; }
    observed_started="${l1} ${l2} ${l3} ${l4} ${l5}"
    if [[ -n "${observed_started}" && \
      "${observed_command}" == *"s3-pinned-supervisor:${SUPERVISOR_TOKEN}"* ]]; then
      if [[ -z "${SUPERVISOR_STARTED_AT}" ]]; then
        SUPERVISOR_STARTED_AT="${observed_started}"
      fi
      supervisor_direct_child_is_exact \
        "${SUPERVISOR_PID}" "${SUPERVISOR_STARTED_AT}" "${SUPERVISOR_TOKEN}" && return 0
      return 1
    fi
    sleep 0.05
  done
  return 1
}

signal_exact_direct_supervisor() {
  local signal="$1" pid="$2" started_at="$3" token="$4"
  # A successful KILL dispatch consumes the provisional supervisor's live
  # identity authority. Until reap is confirmed, retries may wait only.
  if (( SUPERVISOR_KILL_DISPATCHED == 1 )) && [[ "${pid}" == "${SUPERVISOR_PID}" ]]; then
    TEST_POST_KILL_SIGNAL_ATTEMPTS=$((TEST_POST_KILL_SIGNAL_ATTEMPTS + 1))
    return 1
  fi
  supervisor_direct_child_is_exact "${pid}" "${started_at}" "${token}" || return 1
  kill -"${signal}" "${pid}" 2>/dev/null
}

signal_exact_group() {
  local signal="$1" pid="$2" pgid="$3" started_at="$4" token="$5"
  # Once KILL has been dispatched, the remembered PGID is observation state
  # only, including the interval before the direct-child reap is confirmed.
  # It can never authorize another group signal on a cleanup retry.
  if (( SERVER_SUPERVISOR_KILL_DISPATCHED == 1 || SERVER_SUPERVISOR_REAPED == 1 )) && \
    [[ "${pid}" == "${SERVER_SUPERVISOR_PID}" && "${pgid}" == "${SERVER_PGID}" ]]; then
    TEST_POST_KILL_SIGNAL_ATTEMPTS=$((TEST_POST_KILL_SIGNAL_ATTEMPTS + 1))
    (( SERVER_SUPERVISOR_REAPED == 1 )) && TEST_POST_REAP_SIGNAL_ATTEMPTS=$((TEST_POST_REAP_SIGNAL_ATTEMPTS + 1))
    return 1
  fi
  if (( CHECKER_SUPERVISOR_KILL_DISPATCHED == 1 || CHECKER_SUPERVISOR_REAPED == 1 )) && \
    [[ "${pid}" == "${CHECKER_SUPERVISOR_PID}" && "${pgid}" == "${CHECKER_PGID}" ]]; then
    TEST_POST_KILL_SIGNAL_ATTEMPTS=$((TEST_POST_KILL_SIGNAL_ATTEMPTS + 1))
    (( CHECKER_SUPERVISOR_REAPED == 1 )) && TEST_POST_REAP_SIGNAL_ATTEMPTS=$((TEST_POST_REAP_SIGNAL_ATTEMPTS + 1))
    return 1
  fi
  supervisor_identity_is_exact "${pid}" "${pgid}" "${started_at}" "${token}" || return 1
  kill -"${signal}" -- "-${pgid}" 2>/dev/null
}

signal_exact_group_supervisor() {
  local signal="$1" pid="$2" pgid="$3" started_at="$4" token="$5"
  if { (( SERVER_SUPERVISOR_KILL_DISPATCHED == 1 || SERVER_SUPERVISOR_REAPED == 1 )) && [[ "${pid}" == "${SERVER_SUPERVISOR_PID}" && "${pgid}" == "${SERVER_PGID}" ]]; } || \
    { (( CHECKER_SUPERVISOR_KILL_DISPATCHED == 1 || CHECKER_SUPERVISOR_REAPED == 1 )) && [[ "${pid}" == "${CHECKER_SUPERVISOR_PID}" && "${pgid}" == "${CHECKER_PGID}" ]]; }; then
    TEST_POST_KILL_SIGNAL_ATTEMPTS=$((TEST_POST_KILL_SIGNAL_ATTEMPTS + 1))
    return 1
  fi
  supervisor_identity_is_exact "${pid}" "${pgid}" "${started_at}" "${token}" || return 1
  kill -"${signal}" "${pid}" 2>/dev/null
}

wait_supports_full_completion() {
  LC_ALL=C help wait 2>/dev/null | LC_ALL=C grep -Eq '^wait: wait \[-[^]]*f'
}

kill_dispatch_matches_pid() {
  local pid="$1"
  { (( SUPERVISOR_KILL_DISPATCHED == 1 )) && [[ "${pid}" == "${SUPERVISOR_PID}" ]]; } || \
    { (( SERVER_SUPERVISOR_KILL_DISPATCHED == 1 )) && [[ "${pid}" == "${SERVER_SUPERVISOR_PID}" ]]; } || \
    { (( CHECKER_SUPERVISOR_KILL_DISPATCHED == 1 )) && [[ "${pid}" == "${CHECKER_SUPERVISOR_PID}" ]]; }
}

wait_for_killed_direct_child_reap() {
  local pid="$1" state status wait_status process_absent
  [[ "${pid}" =~ ^[0-9]+$ ]] || return 1
  # `wait` is a reap only after the kernel has observed death. In particular,
  # plain `wait PID` can return for a stopped job on Bash versions without -f.
  # Polling first also keeps this cleanup bounded if an assumed SIGKILL ever did
  # not terminate the exact direct child.
  for _wait in $(seq 1 "${CLEANUP_KILL_ATTEMPTS}"); do
    process_absent=0
    state="$(ps -o stat= -p "${pid}" 2>/dev/null)"; status=$?
    if (( status == 1 )) && [[ -z "${state}" ]]; then
      process_absent=1
    elif (( status != 0 )); then
      return 1
    elif [[ "${state}" != *Z* ]]; then
      sleep 0.05
      continue
    fi
    if wait_supports_full_completion; then
      if wait -f "${pid}" 2>/dev/null; then wait_status=0; else wait_status=$?; fi
    else
      if wait "${pid}" 2>/dev/null; then wait_status=0; else wait_status=$?; fi
    fi
    if (( wait_status == 127 )); then
      # Bash may already have collected the dead direct child after the exact
      # KILL. An absent PID plus the matching dispatch record is sufficient to
      # confirm there is no child left to reap, but never authorizes a signal.
      if (( process_absent == 1 )) && kill_dispatch_matches_pid "${pid}"; then
        return 0
      fi
      return 1
    fi
    if (( TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING > 0 )); then
      # Plant uncertainty after the kernel/Bash reap so the retry must handle
      # an already-collected direct child without re-signalling its old PGID.
      TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING=$((TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING - 1))
      TEST_POST_KILL_REAP_UNCERTAINTY_OBSERVED_COUNT=$((TEST_POST_KILL_REAP_UNCERTAINTY_OBSERVED_COUNT + 1))
      return 1
    fi
    return 0
  done
  return 1
}

clear_supervisor_scratch() {
  SUPERVISOR_PID=""
  SUPERVISOR_PGID=""
  SUPERVISOR_STARTED_AT=""
  SUPERVISOR_TOKEN=""
  SUPERVISOR_PAYLOAD_PID_FILE=""
  SUPERVISOR_PAYLOAD_STATUS_FILE=""
  SUPERVISOR_DIRECT_CHILD=0
  SUPERVISOR_READY=0
  SUPERVISOR_KILL_DISPATCHED=0
}

reap_provisional_supervisor() {
  local pid="${SUPERVISOR_PID}"
  (( SUPERVISOR_DIRECT_CHILD == 1 )) || return 0
  [[ "${pid}" =~ ^[0-9]+$ ]] || return 1
  # An unreaped child relationship is not identity authority: the numeric PID
  # can be stale or planted. Unknown or mismatched marker+lstart retains these
  # ownership fields for the next bounded cleanup attempt and sends no signal.
  if (( SUPERVISOR_KILL_DISPATCHED == 0 )); then
    pin_provisional_supervisor_identity || return 1
    dispatch_exact_direct_supervisor_kill \
      "${pid}" "${SUPERVISOR_STARTED_AT}" "${SUPERVISOR_TOKEN}" || return $?
  else
    TEST_POST_KILL_REAP_WAIT_ONLY_RETRY_COUNT=$((TEST_POST_KILL_REAP_WAIT_ONLY_RETRY_COUNT + 1))
  fi
  wait_for_killed_direct_child_reap "${pid}" || return 1
  clear_supervisor_scratch
}

# shellcheck disable=SC2329 # Startup traps invoke this signal deferral handler.
remember_startup_signal() {
  local status="$1" name="$2"
  if (( STARTUP_SIGNAL_HANDOFF_ACTIVE == 1 )); then
    remember_kill_dispatch_signal "${status}" "${name}"
    return
  fi
  if (( STARTUP_SIGNAL_STATUS == 0 )); then
    # A KILL-dispatch record predates any signal that can reach a restored
    # startup handler. Promote that older record before considering this one.
    if (( KILL_DISPATCH_SIGNAL_STATUS != 0 )); then
      STARTUP_SIGNAL_STATUS="${KILL_DISPATCH_SIGNAL_STATUS}"
      STARTUP_SIGNAL_NAME="${KILL_DISPATCH_SIGNAL_NAME}"
    else
      STARTUP_SIGNAL_STATUS="${status}"
      STARTUP_SIGNAL_NAME="${name}"
    fi
  fi
}

install_startup_signal_traps() {
  local previous_phase="${SIGNAL_TRAP_PHASE}" ordinary_handoff=0
  if [[ "${previous_phase}" == "runtime" ]]; then
    ORDINARY_SIGNAL_HANDOFF_ACTIVE=1
    ordinary_handoff=1
  fi
  trap 'remember_startup_signal 129 HUP' HUP
  if [[ "${TEST_ORDINARY_SIGNAL_HANDOFF}" == "runtime_to_startup" && \
    "${previous_phase}" == "runtime" ]]; then
    TEST_ORDINARY_SIGNAL_FIRST_TRIGGERED=1
    kill -HUP "${BASHPID:-$$}" 2>/dev/null
    TEST_ORDINARY_SIGNAL_SECOND_TRIGGERED=1
    kill -INT "${BASHPID:-$$}" 2>/dev/null
  fi
  trap 'remember_startup_signal 130 INT' INT
  if (( TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_STARTUP_RESTORE == 1 )) && \
    [[ "${previous_phase}" == "kill_dispatch" ]]; then
    TEST_KILL_DISPATCH_SECOND_SIGNAL_TRIGGERED=1
    kill -INT "${BASHPID:-$$}" 2>/dev/null
  fi
  trap 'remember_startup_signal 143 TERM' TERM
  SIGNAL_TRAP_PHASE="startup"
  if (( ordinary_handoff == 1 )); then ORDINARY_SIGNAL_HANDOFF_ACTIVE=0; fi
}

begin_startup_ownership_transition() {
  STARTUP_SIGNAL_STATUS=0
  STARTUP_SIGNAL_NAME=""
  install_startup_signal_traps
}

# shellcheck disable=SC2329 # Runtime traps invoke this handler.
handle_runtime_signal() {
  local status="$1" name="$2"
  if (( ORDINARY_SIGNAL_HANDOFF_ACTIVE == 1 )); then
    remember_startup_signal "${status}" "${name}"
    return
  fi
  exit "${status}"
}

install_runtime_signal_traps() {
  local previous_phase="${SIGNAL_TRAP_PHASE}" ordinary_handoff=0
  if [[ "${previous_phase}" == "startup" ]]; then
    ORDINARY_SIGNAL_HANDOFF_ACTIVE=1
    ordinary_handoff=1
  fi
  trap 'handle_runtime_signal 130 INT' INT
  if [[ "${TEST_ORDINARY_SIGNAL_HANDOFF}" == "startup_to_runtime" && \
    "${previous_phase}" == "startup" ]]; then
    TEST_ORDINARY_SIGNAL_FIRST_TRIGGERED=1
    kill -HUP "${BASHPID:-$$}" 2>/dev/null
    TEST_ORDINARY_SIGNAL_SECOND_TRIGGERED=1
    kill -INT "${BASHPID:-$$}" 2>/dev/null
  fi
  if (( TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_RESTORE == 1 )) && \
    [[ "${previous_phase}" == "kill_dispatch" ]]; then
    TEST_KILL_DISPATCH_SECOND_SIGNAL_TRIGGERED=1
    kill -INT "${BASHPID:-$$}" 2>/dev/null
  fi
  trap 'handle_runtime_signal 143 TERM' TERM
  trap 'handle_runtime_signal 129 HUP' HUP
  SIGNAL_TRAP_PHASE="runtime"
  if (( ordinary_handoff == 1 )); then ORDINARY_SIGNAL_HANDOFF_ACTIVE=0; fi
}

# shellcheck disable=SC2329 # The temporary dispatch traps invoke this handler.
remember_kill_dispatch_signal() {
  local status="$1" name="$2"
  if (( KILL_DISPATCH_SIGNAL_STATUS == 0 )); then
    KILL_DISPATCH_SIGNAL_STATUS="${status}"
    KILL_DISPATCH_SIGNAL_NAME="${name}"
  fi
}

begin_kill_dispatch_transition() {
  case "${SIGNAL_TRAP_PHASE}" in
    exit)
      # EXIT cleanup has already ignored all three signals for its bounded
      # retry. Preserve that policy instead of making it interruptible again.
      KILL_DISPATCH_PREVIOUS_SIGNAL_TRAP_PHASE="exit"
      ;;
    runtime | startup)
      KILL_DISPATCH_PREVIOUS_SIGNAL_TRAP_PHASE="${SIGNAL_TRAP_PHASE}"
      KILL_DISPATCH_SIGNAL_STATUS=0
      KILL_DISPATCH_SIGNAL_NAME=""
      trap 'remember_kill_dispatch_signal 129 HUP' HUP
      trap 'remember_kill_dispatch_signal 130 INT' INT
      trap 'remember_kill_dispatch_signal 143 TERM' TERM
      SIGNAL_TRAP_PHASE="kill_dispatch"
      ;;
    *) return 1 ;;
  esac
}

plant_kill_dispatch_window_signal() {
  local owner="$1"
  [[ "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" == "${owner}" ]] || return 0
  TEST_KILL_DISPATCH_SIGNAL_TRIGGERED=1
  kill -HUP "${BASHPID:-$$}" 2>/dev/null
}

kill_dispatch_state_visible_for_test_owner() {
  case "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" in
    server) (( SERVER_SUPERVISOR_KILL_DISPATCHED == 1 )) ;;
    checker) (( CHECKER_SUPERVISOR_KILL_DISPATCHED == 1 )) ;;
    provisional) (( SUPERVISOR_KILL_DISPATCHED == 1 )) ;;
    *) return 1 ;;
  esac
}

kill_dispatch_signal_record_is_valid() {
  local status="$1" name="$2"
  [[ "${status}:${name}" =~ ^(129:HUP|130:INT|143:TERM)$ ]]
}

transfer_kill_dispatch_signal_to_startup() {
  local remembered_status="${KILL_DISPATCH_SIGNAL_STATUS}"
  local remembered_name="${KILL_DISPATCH_SIGNAL_NAME}"
  (( remembered_status != 0 )) || return 0
  kill_dispatch_signal_record_is_valid "${remembered_status}" "${remembered_name}" || return 1
  if (( STARTUP_SIGNAL_STATUS == 0 )); then
    STARTUP_SIGNAL_STATUS="${remembered_status}"
    STARTUP_SIGNAL_NAME="${remembered_name}"
  fi
}

finish_kill_dispatch_transition() {
  local dispatch_status="$1" remembered_status remembered_name
  case "${KILL_DISPATCH_PREVIOUS_SIGNAL_TRAP_PHASE}" in
    exit)
      SIGNAL_TRAP_PHASE="exit"
      KILL_DISPATCH_PREVIOUS_SIGNAL_TRAP_PHASE=""
      return "${dispatch_status}"
      ;;
    startup)
      # Keep every partially restored handler writing the same first-wins KILL
      # record. Transfer before restoration, while bridged, and after lowering
      # the bridge; a signal in any snapshot window remains observable.
      transfer_kill_dispatch_signal_to_startup || return 1
      STARTUP_SIGNAL_HANDOFF_ACTIVE=1
      install_startup_signal_traps
      transfer_kill_dispatch_signal_to_startup || return 1
      STARTUP_SIGNAL_HANDOFF_ACTIVE=0
      transfer_kill_dispatch_signal_to_startup || return 1
      KILL_DISPATCH_PREVIOUS_SIGNAL_TRAP_PHASE=""
      KILL_DISPATCH_SIGNAL_STATUS=0
      KILL_DISPATCH_SIGNAL_NAME=""
      if (( STARTUP_SIGNAL_STATUS != 0 )); then
        if [[ -n "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" ]]; then
          [[ "${STARTUP_SIGNAL_NAME}" == "HUP" ]] || return 1
          kill_dispatch_state_visible_for_test_owner || return 1
          TEST_KILL_DISPATCH_STATE_VISIBLE_BEFORE_REDELIVERY=1
        fi
        return "${STARTUP_SIGNAL_STATUS}"
      fi
      return "${dispatch_status}"
      ;;
    runtime) install_runtime_signal_traps ;;
    *) return 1 ;;
  esac
  # Read the deferred record only after restoring the prior policy. A signal
  # before restoration updates this record; one after restoration is handled
  # directly by that policy, and cannot be lost between a stale read and it.
  remembered_status="${KILL_DISPATCH_SIGNAL_STATUS}"
  remembered_name="${KILL_DISPATCH_SIGNAL_NAME}"
  KILL_DISPATCH_PREVIOUS_SIGNAL_TRAP_PHASE=""
  if (( remembered_status != 0 )); then
    kill_dispatch_signal_record_is_valid "${remembered_status}" "${remembered_name}" || return 1
    # The old policy sees the signal only after KILL_DISPATCHED is visible.
    if [[ -n "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" ]]; then
      [[ "${remembered_name}" == "HUP" ]] || return 1
      kill_dispatch_state_visible_for_test_owner || return 1
      TEST_KILL_DISPATCH_STATE_VISIBLE_BEFORE_REDELIVERY=1
      TEST_KILL_DISPATCH_SIGNAL_REDELIVERED=1
    fi
    # Keep the first record live through redelivery. If another restored signal
    # enters EXIT first, on_exit consumes this earlier status. A normal runtime
    # redelivery exits through the restored trap and never reaches the clears.
    kill -"${remembered_name}" "${BASHPID:-$$}" 2>/dev/null || return 1
    KILL_DISPATCH_SIGNAL_STATUS=0
    KILL_DISPATCH_SIGNAL_NAME=""
    return "${remembered_status}"
  fi
  KILL_DISPATCH_SIGNAL_STATUS=0
  KILL_DISPATCH_SIGNAL_NAME=""
  return "${dispatch_status}"
}

dispatch_exact_direct_supervisor_kill() {
  local pid="$1" started_at="$2" token="$3" dispatch_status plant_status=0
  begin_kill_dispatch_transition || return 1
  if signal_exact_direct_supervisor KILL "${pid}" "${started_at}" "${token}"; then
    plant_kill_dispatch_window_signal provisional || plant_status=$?
    SUPERVISOR_KILL_DISPATCHED=1
    dispatch_status="${plant_status}"
  else
    dispatch_status=$?
  fi
  finish_kill_dispatch_transition "${dispatch_status}"
}

dispatch_exact_group_kill() {
  local pid="$1" pgid="$2" started_at="$3" token="$4" owner="$5" dispatch_status plant_status=0
  [[ "${owner}" =~ ^(server|checker)$ ]] || return 1
  begin_kill_dispatch_transition || return 1
  if signal_exact_group KILL "${pid}" "${pgid}" "${started_at}" "${token}"; then
    plant_kill_dispatch_window_signal "${owner}" || plant_status=$?
    case "${owner}" in
      server) SERVER_SUPERVISOR_KILL_DISPATCHED=1 ;;
      checker) CHECKER_SUPERVISOR_KILL_DISPATCHED=1 ;;
    esac
    dispatch_status="${plant_status}"
  else
    dispatch_status=$?
  fi
  finish_kill_dispatch_transition "${dispatch_status}"
}

plant_startup_window_signal() {
  local window="$1"
  [[ "${TEST_STARTUP_SIGNAL_WINDOW}" == "${window}" ]] || return 0
  TEST_STARTUP_SIGNAL_TRIGGERED=1
  kill -HUP "${BASHPID:-$$}" 2>/dev/null
}

launch_pinned_supervisor() {
  local log_file="$1"
  shift
  local deadline state status
  (( SUPERVISOR_DIRECT_CHILD == 0 )) || return 1
  [[ -z "${SUPERVISOR_PID}" ]] || return 1
  SUPERVISOR_TOKEN="$(mint_supervisor_token)" || SUPERVISOR_TOKEN=""
  [[ "${SUPERVISOR_TOKEN}" =~ ^[A-Za-z0-9]{32}$ ]] || return 1
  SUPERVISOR_PAYLOAD_PID_FILE="${STATE_DIR}/supervisor-${SUPERVISOR_TOKEN}.payload-pid"
  SUPERVISOR_PAYLOAD_STATUS_FILE="${STATE_DIR}/supervisor-${SUPERVISOR_TOKEN}.status"

  # The direct child stops before it can execute the payload. Only after the
  # controller pins pid + pgid + lstart + the random argv marker is it resumed.
  # After its payload leader exits, it records that fact and remains stopped in
  # the same group so a later escalation still has an exact live identity.
  set -m
  bash -c '
    token="$1"
    payload_pid_file="$2"
    payload_status_file="$3"
    shift 3
    kill -STOP "$$"
    set +m
    trap ":" TERM INT HUP
    trap "exit 0" USR1
    "$@" &
    child="$!"
    printf "%s\\n" "${child}" >"${payload_pid_file}"
    child_status=0
    while kill -0 "${child}" 2>/dev/null; do
      if wait "${child}"; then child_status=0; else child_status=$?; fi
    done
    printf "payload_exited:%s:%s\\n" "${child}" "${child_status}" >"${payload_status_file}"
    while :; do kill -STOP "$$"; done
  ' "s3-pinned-supervisor:${SUPERVISOR_TOKEN}" "${SUPERVISOR_TOKEN}" \
    "${SUPERVISOR_PAYLOAD_PID_FILE}" "${SUPERVISOR_PAYLOAD_STATUS_FILE}" "$@" \
    >>"${log_file}" 2>&1 &
  plant_startup_window_signal background_spawn
  SUPERVISOR_PID=$!
  SUPERVISOR_DIRECT_CHILD=1
  plant_startup_window_signal scratch_assignment
  set +m

  pin_provisional_supervisor_identity || return 1
  SUPERVISOR_PGID="$(process_group_of "${SUPERVISOR_PID}")"; status=$?
  if (( status != 0 )) || [[ "${SUPERVISOR_PID}" != "${SUPERVISOR_PGID}" ]] || \
    [[ "${SUPERVISOR_PGID}" == "${CONTROLLER_PGID}" ]]; then
    reap_provisional_supervisor || return 1
    return 1
  fi

  deadline=$((SECONDS + 10))
  while (( SECONDS < deadline )); do
    state="$(ps -o stat= -p "${SUPERVISOR_PID}" 2>/dev/null)"; status=$?
    if (( status == 0 )) && [[ "${state}" == *T* ]] && \
      supervisor_identity_is_exact "${SUPERVISOR_PID}" "${SUPERVISOR_PGID}" \
        "${SUPERVISOR_STARTED_AT}" "${SUPERVISOR_TOKEN}" && \
      [[ ! -e "${SUPERVISOR_PAYLOAD_PID_FILE}" && ! -e "${SUPERVISOR_PAYLOAD_STATUS_FILE}" ]]; then
      SUPERVISOR_READY=1
      plant_startup_window_signal stop_proof
      return 0
    fi
    ps -o pid= -p "${SUPERVISOR_PID}" >/dev/null 2>&1 || break
    sleep 0.05
  done
  return 1
}

adopt_supervisor() {
  local owner="$1"
  (( SUPERVISOR_READY == 1 && SUPERVISOR_DIRECT_CHILD == 1 )) || return 1
  case "${owner}" in
    server)
      [[ -z "${SERVER_SUPERVISOR_PID}" ]] || return 1
      SERVER_SUPERVISOR_PID="${SUPERVISOR_PID}"
      SERVER_PGID="${SUPERVISOR_PGID}"
      SERVER_SUPERVISOR_STARTED_AT="${SUPERVISOR_STARTED_AT}"
      SERVER_SUPERVISOR_TOKEN="${SUPERVISOR_TOKEN}"
      SERVER_PAYLOAD_PID_FILE="${SUPERVISOR_PAYLOAD_PID_FILE}"
      SERVER_PAYLOAD_STATUS_FILE="${SUPERVISOR_PAYLOAD_STATUS_FILE}"
      SERVER_SUPERVISOR_REAPED=0
      SERVER_SUPERVISOR_KILL_DISPATCHED=0
      CLEANUP_PENDING_PGID="${SERVER_PGID}"
      ;;
    checker)
      [[ -z "${CHECKER_SUPERVISOR_PID}" ]] || return 1
      CHECKER_SUPERVISOR_PID="${SUPERVISOR_PID}"
      CHECKER_PGID="${SUPERVISOR_PGID}"
      CHECKER_SUPERVISOR_STARTED_AT="${SUPERVISOR_STARTED_AT}"
      CHECKER_SUPERVISOR_TOKEN="${SUPERVISOR_TOKEN}"
      CHECKER_PAYLOAD_PID_FILE="${SUPERVISOR_PAYLOAD_PID_FILE}"
      CHECKER_PAYLOAD_STATUS_FILE="${SUPERVISOR_PAYLOAD_STATUS_FILE}"
      CHECKER_SUPERVISOR_REAPED=0
      CHECKER_SUPERVISOR_KILL_DISPATCHED=0
      CHECKER_CLEANUP_PENDING_PGID="${CHECKER_PGID}"
      ;;
    *) return 1 ;;
  esac
  clear_supervisor_scratch
  plant_startup_window_signal adoption
}

# The supervisor's own record that this payload has ended. An empty file is no record yet.
payload_exit_is_recorded() {
  local file="$1" payload_pid="$2" line=""
  [[ -f "${file}" ]] || return 1
  IFS= read -r line <"${file}" || return 1
  [[ "${line}" =~ ^payload_exited:${payload_pid}:[0-9]+$ ]]
}

resume_pinned_supervisor() {
  local owner="$1" pid pgid started_at token payload_pid_file payload_status_file
  local deadline payload_pid payload_pgid status
  case "${owner}" in
    server)
      pid="${SERVER_SUPERVISOR_PID}"; pgid="${SERVER_PGID}"
      started_at="${SERVER_SUPERVISOR_STARTED_AT}"; token="${SERVER_SUPERVISOR_TOKEN}"
      payload_pid_file="${SERVER_PAYLOAD_PID_FILE}"; payload_status_file="${SERVER_PAYLOAD_STATUS_FILE}"
      ;;
    checker)
      pid="${CHECKER_SUPERVISOR_PID}"; pgid="${CHECKER_PGID}"
      started_at="${CHECKER_SUPERVISOR_STARTED_AT}"; token="${CHECKER_SUPERVISOR_TOKEN}"
      payload_pid_file="${CHECKER_PAYLOAD_PID_FILE}"; payload_status_file="${CHECKER_PAYLOAD_STATUS_FILE}"
      ;;
    *) return 1 ;;
  esac
  [[ ! -e "${payload_pid_file}" && ! -e "${payload_status_file}" ]] || return 1
  signal_exact_group_supervisor CONT "${pid}" "${pgid}" "${started_at}" "${token}" || return 1
  plant_startup_window_signal cont_release
  deadline=$((SECONDS + 10))
  while (( SECONDS < deadline )); do
    supervisor_identity_is_exact "${pid}" "${pgid}" "${started_at}" "${token}" || return 1
    # The file exists for a moment before its line is written: an empty read waits on.
    if [[ -f "${payload_pid_file}" ]] && IFS= read -r payload_pid <"${payload_pid_file}"; then
      [[ "${payload_pid}" =~ ^[0-9]+$ ]] || return 1
      # A payload that ends at once can be gone before its group is looked up. The self-test
      # pauses here, so that it always is.
      if [[ "${owner}" == "checker" && "${checker_exit_one_mode}" == "1" ]]; then sleep 0.5; fi
      payload_pgid="$(process_group_of "${payload_pid}")"; status=$?
      if payload_exit_is_recorded "${payload_status_file}" "${payload_pid}" || \
        { (( status == 0 )) && [[ "${payload_pgid}" == "${pgid}" ]]; }; then
        if [[ "${owner}" == "server" ]]; then SERVER_PAYLOAD_PID="${payload_pid}"; else CHECKER_PAYLOAD_PID="${payload_pid}"; fi
        return 0
      fi
      # Gone without a record yet: the supervisor is about to write it. Any other group is refused.
      (( status == 0 )) && return 1
    fi
    sleep 0.05
  done
  return 1
}

start_supervised_payload() {
  local owner="$1" log_file="$2" launch_status=0
  shift 2
  begin_startup_ownership_transition
  launch_pinned_supervisor "${log_file}" "$@" || launch_status=$?
  if (( launch_status == 0 )); then adopt_supervisor "${owner}" || launch_status=$?; fi
  if (( launch_status == 0 )); then resume_pinned_supervisor "${owner}" || launch_status=$?; fi
  plant_startup_window_signal return
  if [[ "${TEST_DISPATCH_STARTUP_SIGNAL_OWNER}" == "${owner}" ]]; then
    TEST_STARTUP_SIGNAL_TRIGGERED=1
    kill -HUP "${BASHPID:-$$}" 2>/dev/null || return 1
  fi
  install_runtime_signal_traps
  if (( STARTUP_SIGNAL_STATUS != 0 )); then return "${STARTUP_SIGNAL_STATUS}"; fi
  return "${launch_status}"
}

# A blank answer means the kernel and a complete, parsable process table agree
# that the group is gone. An unreadable or partial table is never an empty group.
group_members() {
  local pgid="$1" table row members status
  [[ "${pgid}" =~ ^[0-9]+$ ]] || return 2
  table="$(ps -eo pid=,pgid= 2>/dev/null)"
  status=$?
  (( status == 0 )) || return 2
  [[ -n "${table}" ]] || return 2
  while IFS= read -r row; do
    [[ -z "${row//[[:space:]]/}" ]] && continue
    [[ "${row}" =~ ^[[:space:]]*[0-9]+[[:space:]]+[0-9]+[[:space:]]*$ ]] || return 2
  done <<<"${table}"
  members="$(printf '%s\n' "${table}" | awk -v group="${pgid}" '$2 == group { print $1 }')"
  if [[ -n "${members}" ]]; then
    printf '%s\n' "${members}"
    return 0
  fi
  # `ps` can be syntactically valid but omit the whole worker group. Ask the
  # kernel independently before accepting the table's zero as a real zero.
  if kill -0 -- "-${pgid}" 2>/dev/null; then return 2; fi
  return 0
}

# Linux lsof prints a paired "can't stat()" diagnostic for every mount it
# cannot stat while inspecting unrelated processes: kernel tracing, and on
# container hosts Docker overlay2 and netns (nsfs) mounts (same class as wocj in
# e2e-s2-krater.sh). Such a warning cannot hide a descriptor under STATE_DIR,
# which lives on a different, stat-able mount. Strip only leading exact
# two-line pairs for real mount points listed in /proc/self/mountinfo that are
# neither "/" nor an ancestor of STATE_DIR, and retain each on stderr. Any other
# diagnostic still invalidates the observation.
s3_filter_lsof_ambient_warnings() {
  local output="$1" first rest second mount
  local tail_line='      Output information may be incomplete.'
  local pattern="^lsof: WARNING: can't stat\\(\\) [a-z0-9_.-]+ file system (/[^[:space:]]+)\$"
  [[ -r /proc/self/mountinfo ]] || { printf '%s' "${output}"; return 0; }
  while [[ -n "${output}" ]]; do
    first="${output%%$'\n'*}"
    [[ "${first}" =~ ${pattern} ]] || break
    mount="${BASH_REMATCH[1]}"
    [[ "${output}" == *$'\n'* ]] || break
    rest="${output#*$'\n'}"
    second="${rest%%$'\n'*}"
    [[ "${second}" == "${tail_line}" ]] || break
    [[ "${mount}" != "/" ]] || break
    awk -v m="${mount}" '$5 == m { found = 1 } END { exit found ? 0 : 1 }' \
      /proc/self/mountinfo || break
    if [[ -n "${STATE_DIR:-}" && "${STATE_DIR}/" == "${mount}/"* ]]; then break; fi
    printf '%s\n%s\n' "${first}" "${second}" >&2
    if [[ "${rest}" == *$'\n'* ]]; then output="${rest#*$'\n'}"; else output=""; fi
  done
  printf '%s' "${output}"
}

listener_pids() {
  local port="$1" pids pid status
  command -v lsof >/dev/null 2>&1 || return 2
  pids="$(lsof -nP -a -t +w "-iTCP@127.0.0.1:${port}" -sTCP:LISTEN 2>&1)"
  status=$?
  pids="$(s3_filter_lsof_ambient_warnings "${pids}")"
  if (( status > 1 )) || { (( status == 1 )) && [[ -n "${pids}" ]]; }; then return 2; fi
  while IFS= read -r pid; do
    [[ -z "${pid}" ]] && continue
    [[ "${pid}" =~ ^[0-9]+$ ]] || return 2
  done <<<"${pids}"
  if [[ -n "${pids}" ]]; then printf '%s\n' "${pids}"; fi
  return 0
}

listener_pids_are_in_group() {
  local port="$1" expected_pgid="$2" pids pid observed_pgid status
  [[ "${expected_pgid}" =~ ^[0-9]+$ ]] || return 1
  pids="$(listener_pids "${port}")"; status=$?
  (( status == 0 )) || return 1
  [[ -n "${pids}" ]] || return 1
  while IFS= read -r pid; do
    [[ -z "${pid}" ]] && continue
    observed_pgid="$(process_group_of "${pid}")"; status=$?
    (( status == 0 && observed_pgid == expected_pgid )) || return 1
  done <<<"${pids}"
}

owned_listener_ports_in_group() {
  local pgid="$1" members status pid rows line port ports="" seen_pid
  [[ "${pgid}" =~ ^[0-9]+$ ]] || return 2
  members="$(group_members "${pgid}")"; status=$?
  (( status == 0 )) || return 2
  [[ -n "${members}" ]] || return 1
  while IFS= read -r pid; do
    [[ "${pid}" =~ ^[0-9]+$ ]] || return 2
    rows="$(lsof -nP +w -a -p "${pid}" -iTCP@127.0.0.1 -sTCP:LISTEN -Fpn 2>&1)"
    status=$?
    rows="$(s3_filter_lsof_ambient_warnings "${rows}")"
    if (( status == 1 )) && [[ -z "${rows}" ]]; then continue; fi
    (( status == 0 )) && [[ -n "${rows}" ]] || return 2
    seen_pid=0
    while IFS= read -r line; do
      case "${line}" in
        "p${pid}")
          (( seen_pid == 0 )) || return 2
          seen_pid=1
          ;;
        f[0-9]*)
          (( seen_pid == 1 )) && [[ "${line}" =~ ^f[0-9]+[A-Za-z]*$ ]] || return 2
          ;;
        n127.0.0.1:*)
          (( seen_pid == 1 )) || return 2
          port="${line#n127.0.0.1:}"
          [[ "${port}" =~ ^[0-9]+$ ]] || return 2
          (( port >= 1024 && port <= 65535 )) || return 2
          ports="${ports}${ports:+$'\n'}${port}"
          ;;
        *) return 2 ;;
      esac
    done <<<"${rows}"
    (( seen_pid == 1 )) || return 2
  done <<<"${members}"
  [[ -n "${ports}" ]] || return 1
  printf '%s\n' "${ports}" | sort -n -u
}

discover_owned_worker_origin() {
  local pgid="$1" ports status candidate candidate_origin health discovered=""
  local expected_health candidate_count=0
  supervisor_identity_is_exact "${SERVER_SUPERVISOR_PID}" "${pgid}" \
    "${SERVER_SUPERVISOR_STARTED_AT}" "${SERVER_SUPERVISOR_TOKEN}" || return 1
  ports="$(owned_listener_ports_in_group "${pgid}")"; status=$?
  (( status == 0 )) || return 1
  expected_health="{\"status\":\"ok\",\"bindings\":[\"DB\",\"ARTIFACTS\"],\"readiness_nonce\":\"${S3_READINESS_NONCE}\"}"
  while IFS= read -r candidate; do
    [[ "${candidate}" =~ ^[0-9]+$ ]] || return 1
    candidate_count=$((candidate_count + 1))
    (( candidate_count <= 32 )) || return 1
    if (( S3_PORT_EXPLICIT == 1 )) && [[ "${candidate}" != "${S3_PORT}" ]]; then
      continue
    fi
    candidate_origin="http://127.0.0.1:${candidate}"
    health="$(curl --silent --fail --noproxy '*' --connect-timeout 1 --max-time 1 \
      --user-agent "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)" \
      "${candidate_origin}/__s3/health" 2>/dev/null || true)"
    if [[ "${health}" == "${expected_health}" ]]; then
      supervisor_identity_is_exact "${SERVER_SUPERVISOR_PID}" "${pgid}" \
        "${SERVER_SUPERVISOR_STARTED_AT}" "${SERVER_SUPERVISOR_TOKEN}" || return 1
      listener_pids_are_in_group "${candidate}" "${pgid}" || return 1
      # Wrangler may expose the same exact local Worker through more than one
      # owned loopback entry when `--port 0` is used. Candidate ports are
      # numerically sorted; retain the first exact nonce+ownership match, then
      # let the unchanged full checker prove that selected origin end to end.
      if [[ -z "${discovered}" ]]; then discovered="${candidate}"; fi
    fi
  done <<<"${ports}"
  [[ -n "${discovered}" ]] || return 1
  if (( S3_PORT_EXPLICIT == 1 )) && [[ "${discovered}" != "${S3_PORT}" ]]; then
    return 1
  fi
  candidate_origin="http://127.0.0.1:${discovered}"
  health="$(curl --silent --fail --noproxy '*' --connect-timeout 1 --max-time 1 \
    --user-agent "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)" \
    "${candidate_origin}/__s3/health" 2>/dev/null || true)"
  [[ "${health}" == "${expected_health}" ]] || return 1
  supervisor_identity_is_exact "${SERVER_SUPERVISOR_PID}" "${pgid}" \
    "${SERVER_SUPERVISOR_STARTED_AT}" "${SERVER_SUPERVISOR_TOKEN}" || return 1
  listener_pids_are_in_group "${discovered}" "${pgid}" || return 1
  SERVER_RESOURCE_PORT="${discovered}"
  ORIGIN="http://127.0.0.1:${SERVER_RESOURCE_PORT}"
  SERVER_LISTENER_OWNERSHIP_OBSERVED=1
}

state_holder_pids() {
  local pids pid status rechecked recheck_status confirmed="" released_line=""
  local -a candidates=()
  command -v lsof >/dev/null 2>&1 || return 2
  case "${TEST_STATE_HOLDER_BROAD_ERROR_PLANT}" in
    "")
      pids="$(lsof -nP -t +w +D "${STATE_DIR}" 2>&1)"
      status=$?
      pids="$(s3_filter_lsof_ambient_warnings "${pids}")"
      ;;
    warning) pids="planted lsof traversal warning"; status=1 ;;
    malformed) pids="not-a-pid"; status=0 ;;
    *) return 2 ;;
  esac
  # macOS lsof may return 1 while still printing numeric matches when warnings
  # are enabled. Numeric-only output is therefore a candidate set for either
  # documented status; only status 1 with empty output proves no match.
  if (( status == 1 )) && [[ -z "${pids}" ]]; then return 0; fi
  (( status == 0 || status == 1 )) && [[ -n "${pids}" ]] || return 2
  while IFS= read -r pid; do
    [[ -z "${pid}" ]] && continue
    [[ "${pid}" =~ ^[0-9]+$ ]] || return 2
    candidates+=("${pid}")
  done <<<"${pids}"
  (( ${#candidates[@]} > 0 )) || return 2

  if [[ -n "${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_PID}" ]]; then
    [[ "${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_PID}" =~ ^[0-9]+$ && \
      " ${candidates[*]} " == *" ${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_PID} "* && \
      -n "${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_FILE}" && \
      -n "${TEST_STATE_HOLDER_RELEASED_AFTER_BROAD_FILE}" && \
      ! -e "${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_FILE}" && \
      ! -L "${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_FILE}" ]] || return 2
    (umask 077; set -o noclobber; \
      printf 'release %s\n' "${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_PID}" \
        >"${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_FILE}") 2>/dev/null || return 2
    for _ in $(seq 1 100); do
      if [[ -f "${TEST_STATE_HOLDER_RELEASED_AFTER_BROAD_FILE}" && \
        ! -L "${TEST_STATE_HOLDER_RELEASED_AFTER_BROAD_FILE}" ]]; then
        {
          IFS= read -r released_line || released_line=""
          if IFS= read -r _; then released_line=""; fi
        } <"${TEST_STATE_HOLDER_RELEASED_AFTER_BROAD_FILE}"
        [[ "${released_line}" == \
          "released ${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_PID}" ]] && break
      fi
      sleep 0.05
    done
    [[ "${released_line}" == \
      "released ${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_PID}" ]] || return 2
  elif [[ -n "${TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_FILE}" || \
    -n "${TEST_STATE_HOLDER_RELEASED_AFTER_BROAD_FILE}" ]]; then
    return 2
  fi

  for pid in "${candidates[@]}"; do
    rechecked="$(lsof -nP -t +w -a -p "${pid}" +D "${STATE_DIR}" 2>&1)"
    recheck_status=$?
    rechecked="$(s3_filter_lsof_ambient_warnings "${rechecked}")"
    if (( recheck_status == 1 )) && [[ -z "${rechecked}" ]]; then
      continue
    fi
    (( recheck_status == 0 || recheck_status == 1 )) && \
      [[ "${rechecked}" == "${pid}" ]] || return 2
    confirmed="${confirmed}${confirmed:+$'\n'}${pid}"
  done
  if [[ -n "${confirmed}" ]]; then printf '%s\n' "${confirmed}"; fi
  return 0
}

fixture_state_holder_pids() {
  local pids pid status
  command -v lsof >/dev/null 2>&1 || return 2
  pids="$(lsof -t -- "${TERM_RESISTANT_STATE_FILE}" 2>/dev/null)"
  status=$?
  if (( status > 1 )) || { (( status == 1 )) && [[ -n "${pids}" ]]; }; then return 2; fi
  while IFS= read -r pid; do
    [[ -z "${pid}" ]] && continue
    [[ "${pid}" =~ ^[0-9]+$ ]] || return 2
  done <<<"${pids}"
  if [[ -n "${pids}" ]]; then printf '%s\n' "${pids}"; fi
  return 0
}

checker_state_holder_pids() {
  local pids pid status path
  command -v lsof >/dev/null 2>&1 || return 2
  pids=""
  for path in "${CHECK_LOG}" "${CHECKER_RESISTANT_STATE_FILE}"; do
    [[ -e "${path}" ]] || continue
    local observed
    observed="$(lsof -t -- "${path}" 2>/dev/null)"
    status=$?
    if (( status > 1 )) || { (( status == 1 )) && [[ -n "${observed}" ]]; }; then return 2; fi
    if [[ -n "${observed}" ]]; then pids="${pids}${pids:+$'\n'}${observed}"; fi
  done
  while IFS= read -r pid; do
    [[ -z "${pid}" ]] && continue
    [[ "${pid}" =~ ^[0-9]+$ ]] || return 2
  done <<<"${pids}"
  if [[ -n "${pids}" ]]; then printf '%s\n' "${pids}" | sort -u; fi
  return 0
}

assert_group_empty() {
  local pgid="$1" members status
  members="$(group_members "${pgid}")"
  status=$?
  (( status == 0 )) || return 1
  [[ -z "${members}" ]]
}

assert_owned_server_listener_retired() {
  local pgid="$1"
  # Readiness already proved every listener on the published port belonged to
  # this exact group. After release, the durable invariant is that owned group
  # is empty—not that an unrelated process has not legitimately reused the
  # now-free numeric port.
  (( SERVER_LISTENER_OWNERSHIP_OBSERVED == 1 )) || return 1
  assert_group_empty "${pgid}"
}

assert_state_holders_empty() {
  local holders status
  holders="$(state_holder_pids)"
  status=$?
  (( status == 0 )) || return 1
  [[ -z "${holders}" ]]
}

assert_owned_checker_listener_retired() {
  local pgid="$1"
  (( CHECKER_LISTENER_OWNERSHIP_OBSERVED == 1 )) || return 1
  assert_group_empty "${pgid}"
}

assert_checker_state_holders_empty() {
  local holders status
  holders="$(checker_state_holder_pids)"
  status=$?
  (( status == 0 )) || return 1
  [[ -z "${holders}" ]]
}

assert_no_survivors() {
  local pgid="$1"
  assert_group_empty "${pgid}" || return 1
  assert_state_holders_empty
}

supervisor_reports_payload_exit() {
  local payload_pid="$1" status_line
  supervisor_identity_is_exact "${SERVER_SUPERVISOR_PID}" "${SERVER_PGID}" \
    "${SERVER_SUPERVISOR_STARTED_AT}" "${SERVER_SUPERVISOR_TOKEN}" || return 1
  [[ -f "${SERVER_PAYLOAD_STATUS_FILE}" ]] || return 1
  IFS= read -r status_line <"${SERVER_PAYLOAD_STATUS_FILE}" || return 1
  [[ "${status_line}" == "payload_exited:${payload_pid}:"* ]]
}

# Parse the real process table before applying the one planted failure seam.
# Output travels through a parent-shell global so the countdown and observation
# markers cannot disappear inside command substitution.
inspect_reaped_group_members() {
  local pgid="$1" parsed status
  REAPED_GROUP_MEMBERS=""
  parsed="$(group_members "${pgid}")"; status=$?
  (( status == 0 )) || return "${status}"
  REAPED_GROUP_MEMBERS="${parsed}"
  if (( TEST_POST_REAP_GROUP_INSPECTION_FAILURES_REMAINING > 0 )); then
    TEST_POST_REAP_GROUP_INSPECTION_FAILURES_REMAINING=$((TEST_POST_REAP_GROUP_INSPECTION_FAILURES_REMAINING - 1))
    TEST_POST_REAP_GROUP_INSPECTION_FAILURE_OBSERVED=1
    return 1
  fi
}

# SIGKILL has already been delivered while the exact supervisor was live, and
# that direct child has been reaped. A retry may only inspect the remembered
# group until it is empty; it must never signal a bare, recyclable PGID.
wait_for_reaped_group_empty() {
  local pgid="$1" status
  if (( TEST_POST_REAP_GROUP_INSPECTION_FAILURE_OBSERVED == 1 )); then
    TEST_POST_REAP_INSPECTION_ONLY_RETRY_OBSERVED=1
  fi
  for _wait in $(seq 1 "${CLEANUP_KILL_ATTEMPTS}"); do
    inspect_reaped_group_members "${pgid}"; status=$?
    (( status == 0 )) || return 1
    [[ -z "${REAPED_GROUP_MEMBERS}" ]] && return 0
    sleep 0.1
  done
  return 1
}

stop_group() {
  local pgid="$1" supervisor_pid="$2" started_at="$3" token="$4" owner="$5"
  local members status compact listeners holders release_sent=0 supervisor_reaped kill_dispatched
  [[ "${pgid}" =~ ^[0-9]+$ ]] || return 1
  [[ "${pgid}" != "${CONTROLLER_PGID}" ]] || return 1

  case "${owner}" in
    server)
      supervisor_reaped="${SERVER_SUPERVISOR_REAPED}"
      kill_dispatched="${SERVER_SUPERVISOR_KILL_DISPATCHED}"
      ;;
    checker)
      supervisor_reaped="${CHECKER_SUPERVISOR_REAPED}"
      kill_dispatched="${CHECKER_SUPERVISOR_KILL_DISPATCHED}"
      ;;
    *) return 1 ;;
  esac
  [[ "${supervisor_reaped}" =~ ^[01]$ && "${kill_dispatched}" =~ ^[01]$ ]] || return 1
  # Reaped without a recorded exact KILL dispatch is an impossible state and
  # must not be allowed to inherit the inspection-only authority below.
  (( supervisor_reaped == 0 || kill_dispatched == 1 )) || return 1
  if (( supervisor_reaped == 1 )); then
    wait_for_reaped_group_empty "${pgid}"
    return
  fi
  if (( kill_dispatched == 1 )); then
    TEST_POST_KILL_REAP_WAIT_ONLY_RETRY_COUNT=$((TEST_POST_KILL_REAP_WAIT_ONLY_RETRY_COUNT + 1))
    wait_for_killed_direct_child_reap "${supervisor_pid}" || return 1
    case "${owner}" in
      server) SERVER_SUPERVISOR_REAPED=1 ;;
      checker) CHECKER_SUPERVISOR_REAPED=1 ;;
      *) return 1 ;;
    esac
    wait_for_reaped_group_empty "${pgid}"
    return
  fi

  if (( TEST_GROUP_INSPECTION_FAILURES_REMAINING > 0 )); then
    TEST_GROUP_INSPECTION_FAILURES_REMAINING=$((TEST_GROUP_INSPECTION_FAILURES_REMAINING - 1))
    return 1
  fi
  members="$(group_members "${pgid}")"; status=$?
  (( status == 0 )) || return 1
  [[ -n "${members}" ]] || return 0
  signal_exact_group TERM "${supervisor_pid}" "${pgid}" "${started_at}" "${token}" || return 1

  for _wait in $(seq 1 "${CLEANUP_TERM_ATTEMPTS}"); do
    members="$(group_members "${pgid}")"; status=$?
    (( status == 0 )) || return 1
    [[ -n "${members}" ]] || return 0
    compact="${members//$'\n'/}"
    if [[ "${compact}" == "${supervisor_pid}" && ${release_sent} -eq 0 ]]; then
      signal_exact_group_supervisor USR1 \
        "${supervisor_pid}" "${pgid}" "${started_at}" "${token}" || return 1
      signal_exact_group_supervisor CONT \
        "${supervisor_pid}" "${pgid}" "${started_at}" "${token}" || return 1
      release_sent=1
    fi
    if [[ "${owner}" == "server" ]] && (( TEST_EXPECT_PAYLOAD_LEADER_EXIT == 1 )) && \
      supervisor_reports_payload_exit "${SERVER_PAYLOAD_PID}" && \
      [[ "${compact}" != "${supervisor_pid}" ]]; then
      listeners="$(listener_pids "${SERVER_RESOURCE_PORT:-${S3_PORT}}")"; status=$?
      (( status == 0 )) || return 1
      holders="$(fixture_state_holder_pids)"; status=$?
      (( status == 0 )) || return 1
      [[ -n "${listeners}" && -n "${holders}" ]] || return 1
      TEST_PAYLOAD_LEADER_EXIT_OBSERVED=1
      break
    fi
    sleep 0.1
  done

  members="$(group_members "${pgid}")"; status=$?
  (( status == 0 )) || return 1
  if [[ -n "${members}" ]]; then
    # The exact supervisor deliberately survives TERM, so it pins the group id
    # until the escalation decision. A remembered numeric PGID is never enough.
    dispatch_exact_group_kill \
      "${supervisor_pid}" "${pgid}" "${started_at}" "${token}" "${owner}" || return $?
    # Reap the direct supervisor before asking `ps` for an empty group. Waiting
    # only after stop_group returned made the post-KILL scan depend on Bash's
    # asynchronous child reaper and could exhaust the bounded scan under load.
    wait_for_killed_direct_child_reap "${supervisor_pid}" || return 1
    case "${owner}" in
      server) SERVER_SUPERVISOR_REAPED=1 ;;
      checker) CHECKER_SUPERVISOR_REAPED=1 ;;
      *) return 1 ;;
    esac
    if [[ "${owner}" == "server" ]] && (( TEST_EXPECT_PAYLOAD_LEADER_EXIT == 1 )); then
      TEST_KILLED_SUPERVISOR_REAPED_BEFORE_SCAN=1
    fi
    wait_for_reaped_group_empty "${pgid}"
    return
  fi
}

stop_worker() {
  local cleanup_status=0
  if [[ -z "${SERVER_PGID}" ]]; then
    [[ -z "${SERVER_SUPERVISOR_PID}" ]] && return 0
    return 1
  fi
  stop_group "${SERVER_PGID}" "${SERVER_SUPERVISOR_PID}" \
    "${SERVER_SUPERVISOR_STARTED_AT}" "${SERVER_SUPERVISOR_TOKEN}" server || cleanup_status=$?
  # Ownership is cleared only after successful cleanup. Before reaping, a
  # transient failure retains exact signal identity; after reaping, the same
  # fields authorize bounded inspection only and can never authorize a signal.
  (( cleanup_status == 0 )) || return "${cleanup_status}"
  if [[ -n "${SERVER_SUPERVISOR_PID}" ]] && (( SERVER_SUPERVISOR_REAPED == 0 )); then
    if ! wait "${SERVER_SUPERVISOR_PID}" 2>/dev/null; then :; fi
  fi
  SERVER_SUPERVISOR_PID=""
  SERVER_PGID=""
  SERVER_SUPERVISOR_STARTED_AT=""
  SERVER_SUPERVISOR_TOKEN=""
  SERVER_PAYLOAD_PID=""
  SERVER_PAYLOAD_PID_FILE=""
  SERVER_PAYLOAD_STATUS_FILE=""
  SERVER_SUPERVISOR_REAPED=0
  SERVER_SUPERVISOR_KILL_DISPATCHED=0
  SUPERVISOR_DIRECT_CHILD=0
  SUPERVISOR_READY=0
}

stop_checker() {
  local cleanup_status=0
  if [[ -z "${CHECKER_PGID}" ]]; then
    [[ -z "${CHECKER_SUPERVISOR_PID}" ]] && return 0
    return 1
  fi
  stop_group "${CHECKER_PGID}" "${CHECKER_SUPERVISOR_PID}" \
    "${CHECKER_SUPERVISOR_STARTED_AT}" "${CHECKER_SUPERVISOR_TOKEN}" checker || cleanup_status=$?
  (( cleanup_status == 0 )) || return "${cleanup_status}"
  if [[ -n "${CHECKER_SUPERVISOR_PID}" ]] && (( CHECKER_SUPERVISOR_REAPED == 0 )); then
    if ! wait "${CHECKER_SUPERVISOR_PID}" 2>/dev/null; then :; fi
  fi
  CHECKER_SUPERVISOR_PID=""
  CHECKER_PGID=""
  CHECKER_SUPERVISOR_STARTED_AT=""
  CHECKER_SUPERVISOR_TOKEN=""
  CHECKER_PAYLOAD_PID=""
  CHECKER_PAYLOAD_PID_FILE=""
  CHECKER_PAYLOAD_STATUS_FILE=""
  CHECKER_SUPERVISOR_REAPED=0
  CHECKER_SUPERVISOR_KILL_DISPATCHED=0
}

cleanup_checker_and_verify() {
  local pgid="${CHECKER_PGID:-${CHECKER_CLEANUP_PENDING_PGID}}"
  [[ -n "${pgid}" ]] || return 0
  stop_checker || return 1
  assert_group_empty "${pgid}" || return 1
  assert_checker_state_holders_empty || return 1
  CHECKER_CLEANUP_PENDING_PGID=""
}

cleanup_and_verify() {
  local pgid="${SERVER_PGID:-${CLEANUP_PENDING_PGID}}"
  reap_provisional_supervisor || return 1
  cleanup_checker_and_verify || return 1
  [[ -n "${pgid}" ]] || return 0
  stop_worker || return 1
  assert_no_survivors "${pgid}" || return 1
  CLEANUP_PENDING_PGID=""
}

cleanup_with_retry() {
  local attempt
  CLEANUP_ATTEMPTS_USED=0
  for attempt in $(seq 1 "${CLEANUP_RETRY_ATTEMPTS}"); do
    CLEANUP_ATTEMPTS_USED="${attempt}"
    cleanup_and_verify && return 0
    if (( TEST_REPEAT_SIGNAL_DURING_CLEANUP == 1 && attempt == 1 )); then
      # These are synchronous self-signals while EXIT has all three masked; no
      # background sender or recyclable foreign PID is involved.
      kill -HUP "${BASHPID:-$$}" 2>/dev/null || return 1
      kill -INT "${BASHPID:-$$}" 2>/dev/null || return 1
      kill -TERM "${BASHPID:-$$}" 2>/dev/null || return 1
      TEST_REPEATED_SIGNALS_SENT=1
    fi
    (( attempt < CLEANUP_RETRY_ATTEMPTS )) && sleep 0.25
  done
  return 1
}

checker_payload_result() {
  local status_line label payload_pid payload_status extra
  supervisor_identity_is_exact "${CHECKER_SUPERVISOR_PID}" "${CHECKER_PGID}" \
    "${CHECKER_SUPERVISOR_STARTED_AT}" "${CHECKER_SUPERVISOR_TOKEN}" || return 1
  [[ -f "${CHECKER_PAYLOAD_STATUS_FILE}" ]] || return 1
  IFS= read -r status_line <"${CHECKER_PAYLOAD_STATUS_FILE}" || return 1
  IFS=: read -r label payload_pid payload_status extra <<<"${status_line}"
  [[ "${label}" == "payload_exited" && "${payload_pid}" == "${CHECKER_PAYLOAD_PID}" ]] || return 1
  [[ "${payload_status}" =~ ^[0-9]+$ && -z "${extra}" ]] || return 1
  printf '%s\n' "${payload_status}"
}

wait_for_checker_completion() {
  local deadline="$1" checker_status status
  while (( SECONDS < deadline )); do
    if [[ -f "${CHECKER_PAYLOAD_STATUS_FILE}" ]]; then
      checker_status="$(checker_payload_result)"; status=$?
      if (( status != 0 )); then
        CHECKER_SUPERVISOR_LIFECYCLE_STATUS="status_file_invalid"
        CHECKER_PAYLOAD_LIFECYCLE_STATUS="unreadable"
        return 125
      fi
      CHECKER_SUPERVISOR_LIFECYCLE_STATUS="exact_before_cleanup"
      CHECKER_PAYLOAD_LIFECYCLE_STATUS="exited_${checker_status}"
      cleanup_checker_and_verify || {
        CHECKER_SUPERVISOR_LIFECYCLE_STATUS="cleanup_unproven"
        return 125
      }
      CHECKER_SUPERVISOR_LIFECYCLE_STATUS="reaped"
      return "${checker_status}"
    fi
    supervisor_identity_is_exact "${CHECKER_SUPERVISOR_PID}" "${CHECKER_PGID}" \
      "${CHECKER_SUPERVISOR_STARTED_AT}" "${CHECKER_SUPERVISOR_TOKEN}" || {
        CHECKER_SUPERVISOR_LIFECYCLE_STATUS="identity_unproven"
        CHECKER_PAYLOAD_LIFECYCLE_STATUS="not_observed"
        return 125
      }
    sleep 0.1
  done
  CHECKER_SUPERVISOR_LIFECYCLE_STATUS="deadline_cleanup"
  CHECKER_PAYLOAD_LIFECYCLE_STATUS="timeout"
  cleanup_checker_and_verify || {
    CHECKER_SUPERVISOR_LIFECYCLE_STATUS="cleanup_unproven"
    return 125
  }
  CHECKER_SUPERVISOR_LIFECYCLE_STATUS="reaped"
  return 124
}

run_owned_checker() {
  local deadline_seconds="$1" start_status
  shift
  start_supervised_payload checker "${CHECK_LOG}" "$@"
  start_status=$?
  if (( start_status != 0 )); then
    CHECKER_SUPERVISOR_LIFECYCLE_STATUS="start_exit_${start_status}"
    CHECKER_PAYLOAD_LIFECYCLE_STATUS="not_started"
    cleanup_checker_and_verify || {
      CHECKER_SUPERVISOR_LIFECYCLE_STATUS="cleanup_unproven"
      return 125
    }
    return "${start_status}"
  fi
  CHECKER_SUPERVISOR_LIFECYCLE_STATUS="running"
  CHECKER_PAYLOAD_LIFECYCLE_STATUS="running"
  wait_for_checker_completion "$((SECONDS + deadline_seconds))"
}

emit_checked_checker_jsonl() {
  # The embedded Bun program must remain literal; shell expansion here would corrupt the evidence boundary.
  # shellcheck disable=SC2016
  S3_CHECKER_LOG="${CHECK_LOG}" bun --eval '
    const text = await Bun.file(process.env.S3_CHECKER_LOG ?? "").text();
    const lines = text.split("\n").filter((line) => line.length > 0);
    if (lines.length === 0) process.exit(1);
    const seen = new Set();
    for (const line of lines) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        process.exit(1);
      }
      if (
        record === null ||
        typeof record !== "object" ||
        Array.isArray(record) ||
        record.suite !== "e2e-s3-split-local" ||
        record.reproduce !== "bash scripts/e2e-s3-split.sh" ||
        typeof record.assertion !== "string" ||
        !["pass", "fail"].includes(record.status) ||
        seen.has(record.assertion)
      ) {
        process.exit(1);
      }
      seen.add(record.assertion);
      // Evidence fields are re-published only after being validated here. The
      // allowlist is exhaustive and the shapes are narrow — identifiers, route
      // templates, non-negative integers, and one fixed word — so a body,
      // token, cookie, fragment, extract, or raw query cannot pass through a
      // field that is only supposed to carry an id. A record that carries an
      // unknown key, or a known key with the wrong shape, fails the run rather
      // than being quietly dropped: silently stripping evidence is how the
      // retained log stopped being evidence in the first place.
      const STRING_EVIDENCE = [
        "principal",
        "counter_principal",
        "problem_id",
        "workshop_id",
        "session_id",
        "counter_session_id",
        "route",
        "request_id",
        "event_id",
        "code",
      ];
      const INTEGER_EVIDENCE = [
        "public_seq_before",
        "public_seq_after",
        "workshop_seq_before",
        "workshop_seq_after",
        "counter_own_workshop_count_before",
        "counter_own_workshop_count_after",
        "counter_workshop_seq_before",
        "counter_workshop_seq_after",
        "duration_ms",
      ];
      const SAFE_EVIDENCE_STRING = /^[A-Za-z0-9][A-Za-z0-9._:/ -]{0,127}$/u;
      const published = {
        suite: record.suite,
        reproduce: record.reproduce,
        assertion: record.assertion,
        status: record.status,
      };
      for (const [key, value] of Object.entries(record)) {
        // `detail` and `scope` are prose. They were never republished and still
        // are not: only shaped evidence crosses this boundary.
        if (["suite", "reproduce", "assertion", "status", "detail", "scope"].includes(key)) {
          continue;
        }
        if (STRING_EVIDENCE.includes(key)) {
          if (typeof value !== "string" || !SAFE_EVIDENCE_STRING.test(value)) process.exit(1);
          published[key] = value;
          continue;
        }
        if (INTEGER_EVIDENCE.includes(key)) {
          if (!Number.isSafeInteger(value) || value < 0) process.exit(1);
          published[key] = value;
          continue;
        }
        if (key === "cache_search_export") {
          if (
            ![
              "absent",
              "present",
              "not-probed",
              "public-digest-404-before-after",
            ].includes(value)
          ) {
            process.exit(1);
          }
          published[key] = value;
          continue;
        }
        process.exit(1);
      }
      process.stdout.write(JSON.stringify(published) + "\n");
    }
  '
}

checker_exit_diagnostics() {
  S3_CHECKER_LOG="${CHECK_LOG}" bun --eval '
    const text = await Bun.file(process.env.S3_CHECKER_LOG ?? "").text();
    const lines = text.split("\n").filter((line) => line.length > 0);
    const summary = { kind: "empty", records: 0, failed_records: 0 };
    for (const line of lines) {
      let record;
      try {
        record = JSON.parse(line);
      } catch {
        summary.kind = "non_jsonl";
        break;
      }
      if (
        record === null ||
        typeof record !== "object" ||
        Array.isArray(record) ||
        record.suite !== "e2e-s3-split-local" ||
        record.reproduce !== "bash scripts/e2e-s3-split.sh" ||
        typeof record.assertion !== "string" ||
        !/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(record.assertion) ||
        !["pass", "fail"].includes(record.status)
      ) {
        summary.kind = "invalid_jsonl";
        break;
      }
      summary.records += 1;
      if (record.status === "fail") summary.failed_records += 1;
    }
    if (summary.kind === "empty" && summary.records > 0) {
      summary.kind = summary.failed_records > 0 ? "reported_failure" : "no_failure_record";
    }
    process.stdout.write(JSON.stringify(summary));
  ' 2>/dev/null
}

emit_checker_failure() {
  local checker_status="$1" checker_diagnostics supervisor_status payload_status
  [[ "${checker_status}" =~ ^[1-9][0-9]*$ ]] || return 1
  supervisor_status="${CHECKER_SUPERVISOR_LIFECYCLE_STATUS}"
  payload_status="${CHECKER_PAYLOAD_LIFECYCLE_STATUS}"
  [[ "${supervisor_status}" =~ ^[a-z0-9_-]{1,64}$ ]] || supervisor_status="unavailable"
  [[ "${payload_status}" =~ ^[a-z0-9_-]{1,64}$ ]] || payload_status="unavailable"
  checker_diagnostics="$(checker_exit_diagnostics)" || \
    checker_diagnostics='{"kind":"unavailable","records":0,"failed_records":0}'
  emit "{\"tool\":\"wrangler+bun\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"fail\",\"code\":\"LOCAL_SPLIT_ASSERTION_FAILED\",\"checker_exit_status\":${checker_status},\"checker_lifecycle\":{\"supervisor\":\"${supervisor_status}\",\"payload\":\"${payload_status}\"},\"checker_diagnostics\":${checker_diagnostics},\"reproduce\":\"${REPRODUCE}\"}"
}

show_redacted() {
  local label="$1" file="$2"
  local line_count
  line_count="$(wc -l <"${file}" 2>/dev/null)" || line_count="0"
  line_count="${line_count//[[:space:]]/}"
  [[ "${line_count}" =~ ^[0-9]+$ ]] || line_count="0"
  # Raw worker/checker logs can carry untrusted exception text. Report only a
  # bounded count; structured failure code and checker summary stay on stdout.
  printf '%s\n' "--- ${label} diagnostic withheld (${line_count} log lines) ---" >&2
}

CONTROLLER_PGID="$(process_group_of "$$")" || {
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"LOCAL_CONTROLLER_GROUP_UNAVAILABLE","reproduce":"bash scripts/e2e-s3-split.sh"}'
  exit 1
}
readonly CONTROLLER_PGID

read_server_resource_port() {
  local mode size port extra
  [[ -f "${SERVER_RESOURCE_PORT_FILE}" && ! -L "${SERVER_RESOURCE_PORT_FILE}" ]] || return 1
  mode="$(stat -c '%a' "${SERVER_RESOURCE_PORT_FILE}" 2>/dev/null || stat -f '%Lp' "${SERVER_RESOURCE_PORT_FILE}" 2>/dev/null)" || return 1
  size="$(stat -c '%s' "${SERVER_RESOURCE_PORT_FILE}" 2>/dev/null || stat -f '%z' "${SERVER_RESOURCE_PORT_FILE}" 2>/dev/null)" || return 1
  [[ "${mode}" == "600" && "${size}" =~ ^[0-9]+$ ]] || return 1
  {
    IFS= read -r port || return 1
    if IFS= read -r extra; then return 1; fi
  } <"${SERVER_RESOURCE_PORT_FILE}"
  [[ "${port}" =~ ^[0-9]+$ ]] || return 1
  (( port >= 1024 && port <= 65535 && size == ${#port} + 1 )) || return 1
  SERVER_RESOURCE_PORT="${port}"
}

start_term_resistant_fixture() {
  TEST_EXPECT_PAYLOAD_LEADER_EXIT=1
  TEST_PAYLOAD_LEADER_EXIT_OBSERVED=0
  SERVER_RESOURCE_PORT=""
  SERVER_LISTENER_OWNERSHIP_OBSERVED=0
  [[ ! -e "${SERVER_RESOURCE_PORT_FILE}" && ! -L "${SERVER_RESOURCE_PORT_FILE}" ]] || return 1
  # shellcheck disable=SC2016 # This program expands only in the payload shell.
  start_supervised_payload server "${SERVER_LOG}" bash -c '
    state_file="$1"
    port_file="$2"
    trap "exit 0" TERM
    (
      trap "" TERM INT HUP
      exec 9>"${state_file}"
      S3_FIXTURE_PORT_FILE="${port_file}" exec bun --eval '\''
        import { writeFileSync } from "node:fs";
        const portFile = process.env.S3_FIXTURE_PORT_FILE;
        if (typeof portFile !== "string" || portFile.length === 0) process.exit(1);
        const server = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("fixture") });
        writeFileSync(portFile, `${server.port}\n`, { encoding: "utf8", flag: "wx", mode: 0o600 });
      '\''
    ) &
    child="$!"
    while kill -0 "${child}" 2>/dev/null; do
      if ! wait "${child}"; then :; fi
    done
  ' s3-term-resistant-payload "${TERM_RESISTANT_STATE_FILE}" "${SERVER_RESOURCE_PORT_FILE}" || return 1

  local members listeners holders status
  for _wait in {1..200}; do
    if [[ -z "${SERVER_RESOURCE_PORT}" ]] && ! read_server_resource_port; then
      sleep 0.05
      continue
    fi
    members="$(group_members "${SERVER_PGID}")"; status=$?
    (( status == 0 )) || return 1
    listeners="$(listener_pids "${SERVER_RESOURCE_PORT}")"; status=$?
    (( status == 0 )) || return 1
    holders="$(fixture_state_holder_pids)"; status=$?
    (( status == 0 )) || return 1
    if [[ "${members}" == *$'\n'* && -n "${listeners}" && -n "${holders}" ]] && \
      listener_pids_are_in_group "${SERVER_RESOURCE_PORT}" "${SERVER_PGID}"; then
      SERVER_LISTENER_OWNERSHIP_OBSERVED=1
      return 0
    fi
    sleep 0.05
  done
  return 1
}

run_provisional_exact_check_self_test() {
  local cleanup_status
  begin_startup_ownership_transition
  launch_pinned_supervisor "${SERVER_LOG}" bash -c 'exit 0' s3-provisional-exact-fixture || {
    install_runtime_signal_traps
    return 1
  }
  install_runtime_signal_traps
  TEST_PROVISIONAL_REAL_STARTED_AT="${SUPERVISOR_STARTED_AT}"
  TEST_PROVISIONAL_REAL_TOKEN="${SUPERVISOR_TOKEN}"
  TEST_PROVISIONAL_RECOVERY=1
  TEST_EXACT_CHECK_FAILURES_REMAINING="${CLEANUP_RETRY_ATTEMPTS}"
  cleanup_with_retry; cleanup_status=$?
  (( cleanup_status != 0 && SUPERVISOR_DIRECT_CHILD == 1 )) || return 1
  supervisor_direct_child_is_exact "${SUPERVISOR_PID}" \
    "${TEST_PROVISIONAL_REAL_STARTED_AT}" "${TEST_PROVISIONAL_REAL_TOKEN}" || return 1
  cleanup_with_retry || return 1
  TEST_PROVISIONAL_RECOVERY=0
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"provisional_exact_check_failure_sent_no_signal_retained_ownership_and_retried","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
}

run_pid_reuse_self_test() {
  local cleanup_status
  begin_startup_ownership_transition
  launch_pinned_supervisor "${SERVER_LOG}" bash -c 'exit 0' s3-pid-reuse-fixture || {
    install_runtime_signal_traps
    return 1
  }
  install_runtime_signal_traps
  TEST_PROVISIONAL_REAL_STARTED_AT="${SUPERVISOR_STARTED_AT}"
  TEST_PROVISIONAL_REAL_TOKEN="${SUPERVISOR_TOKEN}"
  TEST_PROVISIONAL_RECOVERY=1
  # Keep the marker valid: this case must reach the lstart comparison rather
  # than merely failing an argv-token check.
  SUPERVISOR_STARTED_AT="${SUPERVISOR_STARTED_AT} planted-recycled-lstart"
  cleanup_with_retry; cleanup_status=$?
  (( cleanup_status != 0 && SUPERVISOR_DIRECT_CHILD == 1 )) || return 1
  supervisor_direct_child_is_exact "${SUPERVISOR_PID}" \
    "${TEST_PROVISIONAL_REAL_STARTED_AT}" "${TEST_PROVISIONAL_REAL_TOKEN}" || return 1
  SUPERVISOR_STARTED_AT="${TEST_PROVISIONAL_REAL_STARTED_AT}"
  cleanup_with_retry || return 1
  TEST_PROVISIONAL_RECOVERY=0
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"planted_pid_reuse_lstart_mismatch_sent_no_signal","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
}

run_startup_signal_window_self_test() {
  local start_status
  start_supervised_payload server "${SERVER_LOG}" bash -c \
    'trap "exit 0" TERM; while :; do sleep 1; done' s3-startup-window-fixture
  start_status=$?
  (( start_status == 129 && TEST_STARTUP_SIGNAL_TRIGGERED == 1 )) || return 1
  exit "${start_status}"
}

run_ordinary_signal_handoff_self_test() {
  local handoff_status
  case "${TEST_ORDINARY_SIGNAL_HANDOFF}" in
    runtime_to_startup)
      begin_startup_ownership_transition
      ;;
    startup_to_runtime)
      begin_startup_ownership_transition
      install_runtime_signal_traps
      ;;
    *) return 1 ;;
  esac
  TEST_ORDINARY_SIGNAL_HANDOFF_COMPLETED=1
  handoff_status="${STARTUP_SIGNAL_STATUS}"
  (( handoff_status == 129 )) && [[ "${STARTUP_SIGNAL_NAME}" == "HUP" ]] || return 1
  return "${handoff_status}"
}

run_kill_dispatch_signal_window_self_test() {
  case "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" in
    server)
      start_term_resistant_fixture || return 1
      TEST_KILL_DISPATCH_SIGNAL_PGID="${SERVER_PGID}"
      stop_worker
      ;;
    checker)
      start_checker_resource_fixture 1 || return 1
      TEST_KILL_DISPATCH_SIGNAL_PGID="${CHECKER_PGID}"
      stop_checker
      ;;
    provisional)
      begin_startup_ownership_transition
      launch_pinned_supervisor "${SERVER_LOG}" bash -c 'while :; do sleep 1; done' \
        s3-kill-dispatch-signal-provisional-fixture || {
        install_runtime_signal_traps
        return 1
      }
      TEST_KILL_DISPATCH_SIGNAL_PGID="${SUPERVISOR_PGID}"
      if (( TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_STARTUP_RESTORE == 1 )); then
        reap_provisional_supervisor
        return $?
      fi
      install_runtime_signal_traps
      reap_provisional_supervisor
      ;;
    *) return 1 ;;
  esac
  # Runtime plants exit during redelivery before reaching here. The startup
  # restoration plant returns its retained status to the top-level caller.
  return 1
}

read_checker_resource_port() {
  local mode size port extra
  [[ -f "${CHECKER_RESOURCE_PORT_FILE}" && ! -L "${CHECKER_RESOURCE_PORT_FILE}" ]] || return 1
  mode="$(stat -c '%a' "${CHECKER_RESOURCE_PORT_FILE}" 2>/dev/null || stat -f '%Lp' "${CHECKER_RESOURCE_PORT_FILE}" 2>/dev/null)" || return 1
  size="$(stat -c '%s' "${CHECKER_RESOURCE_PORT_FILE}" 2>/dev/null || stat -f '%z' "${CHECKER_RESOURCE_PORT_FILE}" 2>/dev/null)" || return 1
  [[ "${mode}" == "600" && "${size}" =~ ^[0-9]+$ ]] || return 1
  {
    IFS= read -r port || return 1
    if IFS= read -r extra; then return 1; fi
  } <"${CHECKER_RESOURCE_PORT_FILE}"
  [[ "${port}" =~ ^[0-9]+$ ]] || return 1
  (( port >= 1024 && port <= 65535 && size == ${#port} + 1 )) || return 1
  [[ "${port}" != "${S3_PORT}" ]] || return 1
  CHECKER_RESOURCE_PORT="${port}"
}

start_checker_resource_fixture() {
  local resist_signals="$1" members listeners holders status
  [[ "${resist_signals}" =~ ^[01]$ ]] || return 1
  CHECKER_LISTENER_OWNERSHIP_OBSERVED=0
  [[ ! -e "${CHECKER_RESOURCE_PORT_FILE}" && ! -L "${CHECKER_RESOURCE_PORT_FILE}" ]] || return 1
  # The payload binds port 0 itself and publishes that already-owned port. A
  # parent-side allocate/close followed by a later child bind is inherently
  # racy and made concurrent containment plants collide with one another.
  # shellcheck disable=SC2016 # Embedded Bun source expands only in the child.
  S3_CHECKER_FIXTURE_STATE="${CHECKER_RESISTANT_STATE_FILE}" \
    S3_CHECKER_FIXTURE_PORT_FILE="${CHECKER_RESOURCE_PORT_FILE}" \
    S3_CHECKER_FIXTURE_RESIST="${resist_signals}" \
    start_supervised_payload checker "${CHECK_LOG}" bun --eval '
      import { closeSync, constants, fsyncSync, openSync, writeSync } from "node:fs";
      const stateFile = process.env.S3_CHECKER_FIXTURE_STATE;
      const portFile = process.env.S3_CHECKER_FIXTURE_PORT_FILE;
      const resist = process.env.S3_CHECKER_FIXTURE_RESIST;
      if (!stateFile || !portFile || !["0", "1"].includes(resist ?? "")) {
        process.exit(2);
      }
      openSync(stateFile, "w");
      if (resist === "1") {
        for (const signal of ["SIGTERM", "SIGINT", "SIGHUP"]) process.on(signal, () => {});
      }
      const server = Bun.serve({
        hostname: "127.0.0.1",
        port: 0,
        fetch: () => new Response("checker-fixture"),
      });
      const portRecord = `${server.port}\n`;
      const portFd = openSync(
        portFile,
        constants.O_WRONLY |
          constants.O_CREAT |
          constants.O_EXCL |
          (constants.O_NOFOLLOW ?? 0),
        0o600,
      );
      try {
        let offset = 0;
        while (offset < portRecord.length) {
          const written = writeSync(portFd, portRecord.slice(offset), offset, "utf8");
          if (written <= 0) process.exit(2);
          offset += written;
        }
        fsyncSync(portFd);
      } finally {
        closeSync(portFd);
      }
    ' || return 1
  for _wait in {1..200}; do
    if [[ -z "${CHECKER_RESOURCE_PORT}" ]] && ! read_checker_resource_port; then
      sleep 0.05
      continue
    fi
    members="$(group_members "${CHECKER_PGID}")"; status=$?
    (( status == 0 )) || return 1
    listeners="$(listener_pids "${CHECKER_RESOURCE_PORT}")"; status=$?
    (( status == 0 )) || return 1
    holders="$(checker_state_holder_pids)"; status=$?
    (( status == 0 )) || return 1
    if [[ "${members}" == *$'\n'* && -n "${listeners}" && -n "${holders}" ]] && \
      listener_pids_are_in_group "${CHECKER_RESOURCE_PORT}" "${CHECKER_PGID}"; then
      CHECKER_LISTENER_OWNERSHIP_OBSERVED=1
      return 0
    fi
    sleep 0.05
  done
  return 1
}

run_checker_timeout_self_test() {
  local checker_pgid checker_status
  start_checker_resource_fixture 1 || return 1
  checker_pgid="${CHECKER_PGID}"
  wait_for_checker_completion "$((SECONDS + 1))"; checker_status=$?
  (( checker_status == 124 )) || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"checker_timeout_uses_exact_bounded_term_kill_and_wait","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  assert_group_empty "${checker_pgid}" || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"checker_timeout_has_zero_group_or_descendant_survivors","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  assert_owned_checker_listener_retired "${checker_pgid}" || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"checker_timeout_retires_its_owned_listener","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  assert_checker_state_holders_empty || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"checker_timeout_has_zero_state_fd_survivors","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
}

run_checker_containment_self_test() {
  local checker_pgid cleanup_status members listeners holders status
  start_checker_resource_fixture 0 || return 1
  checker_pgid="${CHECKER_PGID}"
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"checker_containment_fixture_has_owned_group_listener_and_state_fd","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'

  # This first refusal sends no signal. Arm only the fault it is about to
  # consume: if an outer watchdog interrupts this phase, EXIT cleanup must not
  # inherit two planted failures and exhaust both of its bounded attempts.
  TEST_GROUP_INSPECTION_FAILURES_REMAINING=1
  CHECKER_SUPERVISOR_LIFECYCLE_STATUS="injected_inspection_failure"
  CHECKER_PAYLOAD_LIFECYCLE_STATUS="not_observed"
  cleanup_checker_and_verify; cleanup_status=$?
  (( cleanup_status != 0 && TEST_GROUP_INSPECTION_FAILURES_REMAINING == 0 )) || return 1
  [[ "${CHECKER_PGID}" == "${checker_pgid}" ]] || return 1
  supervisor_identity_is_exact "${CHECKER_SUPERVISOR_PID}" "${CHECKER_PGID}" \
    "${CHECKER_SUPERVISOR_STARTED_AT}" "${CHECKER_SUPERVISOR_TOKEN}" || return 1
  members="$(group_members "${checker_pgid}")"; status=$?
  (( status == 0 )) && [[ "${members}" == *$'\n'* ]] || return 1
  listeners="$(listener_pids "${CHECKER_RESOURCE_PORT}")"; status=$?
  (( status == 0 )) && [[ -n "${listeners}" ]] || return 1
  listener_pids_are_in_group "${CHECKER_RESOURCE_PORT}" "${checker_pgid}" || return 1
  holders="$(checker_state_holder_pids)"; status=$?
  (( status == 0 )) && [[ -n "${holders}" ]] || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"checker_containment_refusal_sends_no_signal_and_retains_exact_ownership","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  # Plant exactly one EXIT-attempt uncertainty only after the foreground
  # refusal has been observed. The second bounded cleanup attempt must then
  # reclaim the same exact group.
  TEST_GROUP_INSPECTION_FAILURES_REMAINING=1
  CHECKER_SUPERVISOR_LIFECYCLE_STATUS="cleanup_unproven"
  return 125
}

run_checker_exit_one_self_test() {
  local checker_status
  run_owned_checker "${CHECKER_DEADLINE_SECONDS}" bash -c 'sleep 0.25; exit 1'
  checker_status=$?
  (( checker_status == 1 )) || return 1
  emit_checker_failure "${checker_status}" || return 1
  return 1
}

# shellcheck disable=SC2329 # The shell invokes this function through the EXIT trap.
on_exit() {
  local original_status=$?
  local kill_dispatch_delivery_proven=0 startup_signal_delivery_proven=0
  local remembered_startup_signal_name="${STARTUP_SIGNAL_NAME}"
  # Mask every terminal signal before doing any cleanup work. A second HUP,
  # INT, or TERM cannot interrupt the bounded retry or bypass survivor checks.
  trap '' HUP INT TERM
  SIGNAL_TRAP_PHASE="exit"
  # A restored runtime signal can enter EXIT while an earlier signal remains
  # recorded by either transition bridge. Preserve the earliest valid terminal
  # status, then consume both records so EXIT cleanup cannot replay stale state.
  if (( KILL_DISPATCH_SIGNAL_STATUS != 0 )); then
    if kill_dispatch_signal_record_is_valid \
      "${KILL_DISPATCH_SIGNAL_STATUS}" "${KILL_DISPATCH_SIGNAL_NAME}"; then
      original_status="${KILL_DISPATCH_SIGNAL_STATUS}"
      if (( TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_RESTORE == 1 )) && \
        [[ "${KILL_DISPATCH_SIGNAL_STATUS}:${KILL_DISPATCH_SIGNAL_NAME}" == "129:HUP" ]] && \
        kill_dispatch_state_visible_for_test_owner; then
        TEST_KILL_DISPATCH_STATE_VISIBLE_BEFORE_REDELIVERY=1
      fi
    else
      original_status=1
    fi
  elif (( STARTUP_SIGNAL_STATUS != 0 )); then
    if kill_dispatch_signal_record_is_valid \
      "${STARTUP_SIGNAL_STATUS}" "${STARTUP_SIGNAL_NAME}"; then
      original_status="${STARTUP_SIGNAL_STATUS}"
      if [[ "${STARTUP_SIGNAL_STATUS}:${STARTUP_SIGNAL_NAME}" == "129:HUP" ]]; then
        startup_signal_delivery_proven=1
      fi
    else
      original_status=1
    fi
  fi
  KILL_DISPATCH_PREVIOUS_SIGNAL_TRAP_PHASE=""
  KILL_DISPATCH_SIGNAL_STATUS=0
  KILL_DISPATCH_SIGNAL_NAME=""
  STARTUP_SIGNAL_STATUS=0
  STARTUP_SIGNAL_NAME=""
  trap - EXIT
  if ! cleanup_with_retry; then
    emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"status\":\"fail\",\"code\":\"LOCAL_WORKER_CLEANUP_FAILED\",\"original_status\":${original_status},\"reproduce\":\"${REPRODUCE}\"}"
    if (( TEST_IDENTITY_RECOVERY == 1 )); then
      local members status preserved=0
      members="$(group_members "${SERVER_PGID}")"; status=$?
      if (( status == 0 )) && [[ -n "${members}" ]] && \
        supervisor_identity_is_exact "${SERVER_SUPERVISOR_PID}" "${SERVER_PGID}" \
          "${TEST_IDENTITY_REAL_STARTED_AT}" "${TEST_IDENTITY_REAL_TOKEN}"; then
        preserved=1
      fi
      SERVER_SUPERVISOR_STARTED_AT="${TEST_IDENTITY_REAL_STARTED_AT}"
      SERVER_SUPERVISOR_TOKEN="${TEST_IDENTITY_REAL_TOKEN}"
      if (( preserved == 1 )) && cleanup_with_retry; then
        emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"marker_only_mismatch_refuses_group_signals_and_preserves_ownership","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
        exit "${original_status}"
      fi
    fi
    if (( TEST_PROVISIONAL_RECOVERY == 1 )); then
      local provisional_preserved=0
      TEST_EXACT_CHECK_FAILURES_REMAINING=0
      if (( SUPERVISOR_DIRECT_CHILD == 1 )) && supervisor_direct_child_is_exact \
        "${SUPERVISOR_PID}" "${TEST_PROVISIONAL_REAL_STARTED_AT}" \
        "${TEST_PROVISIONAL_REAL_TOKEN}"; then
        provisional_preserved=1
      fi
      SUPERVISOR_STARTED_AT="${TEST_PROVISIONAL_REAL_STARTED_AT}"
      SUPERVISOR_TOKEN="${TEST_PROVISIONAL_REAL_TOKEN}"
      if (( provisional_preserved == 1 )) && cleanup_with_retry; then
        emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"provisional_identity_mismatch_sent_no_signal_and_recovered","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
        exit "${original_status}"
      fi
    fi
    exit 1
  fi

  if [[ -n "${TEST_ORDINARY_SIGNAL_HANDOFF}" ]]; then
    if (( original_status != 129 || startup_signal_delivery_proven != 1 || \
      TEST_ORDINARY_SIGNAL_FIRST_TRIGGERED != 1 || \
      TEST_ORDINARY_SIGNAL_SECOND_TRIGGERED != 1 || \
      TEST_ORDINARY_SIGNAL_HANDOFF_COMPLETED != 1 || S3_PORT != 0 )); then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"status\":\"fail\",\"code\":\"ORDINARY_SIGNAL_HANDOFF_UNPROVEN\",\"direction\":\"${TEST_ORDINARY_SIGNAL_HANDOFF}\",\"original_status\":${original_status},\"reproduce\":\"${REPRODUCE}\"}"
      exit 1
    fi
    emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"ordinary_signal_handoff_${TEST_ORDINARY_SIGNAL_HANDOFF}_preserves_first_hup\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
  fi

  if [[ -n "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" ]]; then
    if (( TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_RESTORE == 0 && \
      TEST_KILL_DISPATCH_SIGNAL_REDELIVERED == 1 )); then
      kill_dispatch_delivery_proven=1
    elif (( TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_RESTORE == 1 && \
      TEST_KILL_DISPATCH_SECOND_SIGNAL_TRIGGERED == 1 && \
      TEST_KILL_DISPATCH_SIGNAL_REDELIVERED == 0 )); then
      kill_dispatch_delivery_proven=1
    elif (( TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_STARTUP_RESTORE == 1 && \
      TEST_KILL_DISPATCH_SECOND_SIGNAL_TRIGGERED == 1 && \
      TEST_KILL_DISPATCH_SIGNAL_REDELIVERED == 0 )); then
      kill_dispatch_delivery_proven=1
    fi
    if (( original_status != 129 || TEST_KILL_DISPATCH_SIGNAL_TRIGGERED != 1 || \
      TEST_KILL_DISPATCH_STATE_VISIBLE_BEFORE_REDELIVERY != 1 || \
      kill_dispatch_delivery_proven != 1 || TEST_POST_KILL_SIGNAL_ATTEMPTS != 0 )) || \
      (( S3_PORT != 0 )) || \
      [[ ! "${TEST_KILL_DISPATCH_SIGNAL_PGID}" =~ ^[0-9]+$ ]] || \
      { [[ "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" == "server" ]] && \
        { [[ ! "${SERVER_RESOURCE_PORT}" =~ ^[0-9]+$ ]] || \
          (( SERVER_LISTENER_OWNERSHIP_OBSERVED != 1 )); }; } || \
      { [[ "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" == "checker" ]] && \
        { [[ ! "${CHECKER_RESOURCE_PORT}" =~ ^[0-9]+$ ]] || \
          (( CHECKER_LISTENER_OWNERSHIP_OBSERVED != 1 )); }; } || \
      ! assert_group_empty "${TEST_KILL_DISPATCH_SIGNAL_PGID}"; then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"status\":\"fail\",\"code\":\"KILL_DISPATCH_SIGNAL_WINDOW_UNPROVEN\",\"owner\":\"${TEST_KILL_DISPATCH_SIGNAL_OWNER}\",\"original_status\":${original_status},\"reproduce\":\"${REPRODUCE}\"}"
      exit 1
    fi
    emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"kill_dispatch_window_${TEST_KILL_DISPATCH_SIGNAL_OWNER}_uses_no_preallocated_worker_port\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
    emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"kill_dispatch_window_${TEST_KILL_DISPATCH_SIGNAL_OWNER}_publishes_wait_only_state_before_hup\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
    if (( TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_RESTORE == 1 )); then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"kill_dispatch_restore_int_preserves_first_deferred_hup\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
    elif (( TEST_KILL_DISPATCH_SECOND_SIGNAL_DURING_STARTUP_RESTORE == 1 )); then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"kill_dispatch_startup_restore_int_preserves_first_deferred_hup\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
    fi
  fi

  if (( checker_containment_mode == 1 )); then
    if (( CLEANUP_ATTEMPTS_USED != CLEANUP_RETRY_ATTEMPTS )); then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"status\":\"fail\",\"code\":\"CHECKER_CONTAINMENT_EXIT_RETRY_NOT_EXERCISED\",\"original_status\":${original_status},\"reproduce\":\"${REPRODUCE}\"}"
      exit 1
    fi
    emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"checker_containment_exit_retry_reclaims_exact_group","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
    emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"checker_containment_exit_retry_releases_listener","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
    emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"checker_containment_exit_retry_releases_state_fd","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  fi

  if (( TEST_REPEAT_SIGNAL_DURING_CLEANUP == 1 )); then
    if (( TEST_REPEATED_SIGNALS_SENT != 1 || CLEANUP_ATTEMPTS_USED != CLEANUP_RETRY_ATTEMPTS )); then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"status\":\"fail\",\"code\":\"SECOND_SIGNAL_CLEANUP_BYPASS\",\"original_status\":${original_status},\"reproduce\":\"${REPRODUCE}\"}"
      exit 1
    fi
    emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"second_signals_are_masked_during_bounded_exit_cleanup_retry","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  fi
  if [[ -n "${TEST_STARTUP_SIGNAL_WINDOW}" ]]; then
    if (( TEST_STARTUP_SIGNAL_TRIGGERED != 1 )) || \
      [[ "${remembered_startup_signal_name}" != "HUP" ]]; then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"status\":\"fail\",\"code\":\"STARTUP_SIGNAL_WINDOW_NOT_EXERCISED\",\"window\":\"${TEST_STARTUP_SIGNAL_WINDOW}\",\"reproduce\":\"${REPRODUCE}\"}"
      exit 1
    fi
    if (( S3_PORT != 0 )); then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"status\":\"fail\",\"code\":\"STARTUP_SIGNAL_WINDOW_CLAIMED_UNUSED_PORT\",\"window\":\"${TEST_STARTUP_SIGNAL_WINDOW}\",\"reproduce\":\"${REPRODUCE}\"}"
      exit 1
    fi
    emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"startup_signal_window_${TEST_STARTUP_SIGNAL_WINDOW}_uses_no_worker_port\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
    emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"startup_signal_window_${TEST_STARTUP_SIGNAL_WINDOW}_retained_exact_ownership\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
  fi
  if [[ -n "${TEST_DISPATCH_STARTUP_SIGNAL_OWNER}" ]]; then
    if (( TEST_STARTUP_SIGNAL_TRIGGERED != 1 )) || \
      [[ "${remembered_startup_signal_name}" != "HUP" ]]; then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"status\":\"fail\",\"code\":\"DISPATCH_STARTUP_SIGNAL_NOT_EXERCISED\",\"owner\":\"${TEST_DISPATCH_STARTUP_SIGNAL_OWNER}\",\"reproduce\":\"${REPRODUCE}\"}"
      exit 1
    fi
    if (( S3_PORT != 0 )); then
      emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"status\":\"fail\",\"code\":\"DISPATCH_STARTUP_SIGNAL_CLAIMED_UNUSED_PORT\",\"owner\":\"${TEST_DISPATCH_STARTUP_SIGNAL_OWNER}\",\"reproduce\":\"${REPRODUCE}\"}"
      exit 1
    fi
    emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"dispatch_startup_signal_${TEST_DISPATCH_STARTUP_SIGNAL_OWNER}_uses_no_preallocated_worker_port\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
    emit "{\"tool\":\"bash\",\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"dispatch_startup_signal_${TEST_DISPATCH_STARTUP_SIGNAL_OWNER}_preserves_exit_129\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
  fi
  exit "${original_status}"
}

trap on_exit EXIT
install_runtime_signal_traps

run_term_resistant_descendant_self_test() {
  local pgid
  start_term_resistant_fixture || return 1
  pgid="${SERVER_PGID}"
  stop_worker || return 1
  (( TEST_PAYLOAD_LEADER_EXIT_OBSERVED == 1 )) || return 1
  (( TEST_KILLED_SUPERVISOR_REAPED_BEFORE_SCAN == 1 )) || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"payload_leader_exits_while_pinned_supervisor_and_resistant_descendant_remain","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"term_resistant_supervisor_reaped_before_group_zero_scan","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  assert_group_empty "${pgid}" || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"term_resistant_group_has_zero_survivors","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  assert_owned_server_listener_retired "${pgid}" || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"term_resistant_fixture_retires_its_owned_listener","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  assert_state_holders_empty || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"term_resistant_state_fd_has_zero_survivors","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  CLEANUP_PENDING_PGID=""
}

run_identity_mismatch_self_test() {
  start_supervised_payload server "${SERVER_LOG}" bash -c \
    'trap "exit 0" TERM; trap ":" INT HUP; while :; do sleep 1; done' \
    s3-identity-mismatch-fixture || return 1
  TEST_IDENTITY_REAL_STARTED_AT="${SERVER_SUPERVISOR_STARTED_AT}"
  TEST_IDENTITY_REAL_TOKEN="${SERVER_SUPERVISOR_TOKEN}"
  TEST_IDENTITY_RECOVERY=1
  # Keep lstart unchanged so `supervisor_identity_is_exact` reaches the argv
  # marker comparison. This is distinct from the PID-reuse lstart mismatch.
  SERVER_SUPERVISOR_TOKEN="00000000000000000000000000000000"
  exit 19
}

run_second_signal_cleanup_self_test() {
  start_term_resistant_fixture || return 1
  TEST_GROUP_INSPECTION_FAILURES_REMAINING=1
  TEST_REPEAT_SIGNAL_DURING_CLEANUP=1
  exit 0
}

run_post_reap_inspection_failure_self_test() {
  local pgid cleanup_status
  start_term_resistant_fixture || return 1
  pgid="${SERVER_PGID}"
  TEST_POST_REAP_GROUP_INSPECTION_FAILURES_REMAINING=1
  stop_worker; cleanup_status=$?
  (( cleanup_status != 0 )) || return 1
  (( SERVER_SUPERVISOR_REAPED == 1 )) || return 1
  (( TEST_POST_REAP_GROUP_INSPECTION_FAILURE_OBSERVED == 1 )) || return 1
  (( TEST_POST_REAP_GROUP_INSPECTION_FAILURES_REMAINING == 0 )) || return 1
  (( TEST_POST_REAP_SIGNAL_ATTEMPTS == 0 )) || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_reap_inspection_failure_retains_inspection_only_ownership","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'

  cleanup_with_retry || return 1
  (( TEST_POST_REAP_INSPECTION_ONLY_RETRY_OBSERVED == 1 )) || return 1
  (( TEST_POST_REAP_SIGNAL_ATTEMPTS == 0 )) || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_reap_retry_inspects_without_resignalling_remembered_pgid","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  assert_group_empty "${pgid}" || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_reap_retry_has_zero_group_survivors","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  assert_owned_server_listener_retired "${pgid}" || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_reap_retry_retires_its_owned_listener","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  assert_state_holders_empty || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_reap_retry_has_zero_state_fd_survivors","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
}

run_post_kill_reap_uncertainty_self_test() {
  local server_pgid checker_pgid provisional_pgid

  start_term_resistant_fixture || return 1
  server_pgid="${SERVER_PGID}"
  TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING=1
  cleanup_with_retry || return 1
  (( CLEANUP_ATTEMPTS_USED == 2 )) || return 1
  (( TEST_POST_KILL_REAP_UNCERTAINTY_OBSERVED_COUNT == 1 )) || return 1
  (( TEST_POST_KILL_REAP_WAIT_ONLY_RETRY_COUNT == 1 )) || return 1
  (( TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING == 0 )) || return 1
  (( TEST_POST_KILL_SIGNAL_ATTEMPTS == 0 )) || return 1
  assert_group_empty "${server_pgid}" || return 1
  assert_owned_server_listener_retired "${server_pgid}" || return 1
  assert_state_holders_empty || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_kill_reap_uncertainty_server_retries_wait_only","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'

  start_checker_resource_fixture 1 || return 1
  checker_pgid="${CHECKER_PGID}"
  TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING=1
  cleanup_with_retry || return 1
  (( CLEANUP_ATTEMPTS_USED == 2 )) || return 1
  (( TEST_POST_KILL_REAP_UNCERTAINTY_OBSERVED_COUNT == 2 )) || return 1
  (( TEST_POST_KILL_REAP_WAIT_ONLY_RETRY_COUNT == 2 )) || return 1
  (( TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING == 0 )) || return 1
  (( TEST_POST_KILL_SIGNAL_ATTEMPTS == 0 )) || return 1
  assert_group_empty "${checker_pgid}" || return 1
  assert_owned_checker_listener_retired "${checker_pgid}" || return 1
  assert_checker_state_holders_empty || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_kill_reap_uncertainty_checker_retries_wait_only","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'

  begin_startup_ownership_transition
  launch_pinned_supervisor "${SERVER_LOG}" bash -c 'while :; do sleep 1; done' \
    s3-post-kill-provisional-fixture || {
    install_runtime_signal_traps
    return 1
  }
  install_runtime_signal_traps
  provisional_pgid="${SUPERVISOR_PGID}"
  TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING=1
  cleanup_with_retry || return 1
  (( CLEANUP_ATTEMPTS_USED == 2 )) || return 1
  (( TEST_POST_KILL_REAP_UNCERTAINTY_OBSERVED_COUNT == 3 )) || return 1
  (( TEST_POST_KILL_REAP_WAIT_ONLY_RETRY_COUNT == 3 )) || return 1
  (( TEST_POST_KILL_REAP_UNCERTAINTY_FAILURES_REMAINING == 0 )) || return 1
  (( TEST_POST_KILL_SIGNAL_ATTEMPTS == 0 )) || return 1
  assert_group_empty "${provisional_pgid}" || return 1
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_kill_reap_uncertainty_provisional_retries_wait_only","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'

  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_kill_reap_retries_never_resignal_remembered_identity","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_kill_reap_retry_has_zero_group_survivors","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_kill_reap_retry_retires_all_owned_listeners","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
  emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"post_kill_reap_retry_has_zero_state_fd_survivors","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
}

run_state_holder_recheck_self_test() {
  local holders status holder_pid ready_line holder_status
  local held_file ready_file release_file released_file prefix holder_lease_fd

  start_state_holder_recheck_child() {
    prefix="$1"
    holder_pid=""
    holder_lease_fd=""
    held_file="${STATE_DIR}/state-holder-recheck-${prefix}.held"
    ready_file="${STATE_DIR}/state-holder-recheck-${prefix}.ready"
    release_file="${STATE_DIR}/state-holder-recheck-${prefix}.release"
    released_file="${STATE_DIR}/state-holder-recheck-${prefix}.released"
    [[ ! -e "${held_file}" && ! -L "${held_file}" && \
      ! -e "${ready_file}" && ! -L "${ready_file}" && \
      ! -e "${release_file}" && ! -L "${release_file}" && \
      ! -e "${released_file}" && ! -L "${released_file}" ]] || return 1
    # The holder must outlive both observations, however long traversal takes
    # within the caller's unchanged deadline. A ten-second self-expiry could
    # close FD 9 between the two scans and counterfeit a disappearing holder.
    # Bash coprocess descriptors are closed on exec: lsof and other observers
    # cannot inherit the parent-only writer and keep this lease alive.
    coproc S3_HOLDER_LEASE { exec bash -c '
    held_file="$1"
    ready_file="$2"
    release_file="$3"
    released_file="$4"
    exec 9>"${held_file}" || exit 125
    printf "ready %s\n" "$$" >"${ready_file}" || exit 125
    lease_open=1
    while :; do
      if [[ -f "${release_file}" && ! -L "${release_file}" ]] && \
        IFS= read -r release_line <"${release_file}" && \
        [[ "${release_line}" == "release $$" ]]; then
        exec 9>&-
        printf "released %s\n" "$$" >"${released_file}" || exit 125
        exit 0
      fi
      # Recheck the release marker after EOF, since normal release publishes
      # it before closing the lease. EOF without that marker is parent loss,
      # never a successful release acknowledgment.
      (( lease_open == 1 )) || { exec 9>&-; exit 125; }
      if IFS= read -r -t 0.05 unexpected; then
        exec 9>&-
        exit 125
      else
        lease_status=$?
        (( lease_status > 128 )) || lease_open=0
      fi
    done
    ' s3-state-holder-recheck "${held_file}" "${ready_file}" "${release_file}" \
      "${released_file}"; }
    holder_pid=${S3_HOLDER_LEASE_PID}
    holder_lease_fd=${S3_HOLDER_LEASE[1]}
    ready_line=""
    for _ in $(seq 1 100); do
      if [[ -f "${ready_file}" && ! -L "${ready_file}" ]]; then
        {
          IFS= read -r ready_line || ready_line=""
          if IFS= read -r _; then ready_line=""; fi
        } <"${ready_file}"
        [[ "${ready_line}" == "ready ${holder_pid}" ]] && return 0
      fi
      sleep 0.05
    done
    return 1
  }

  release_state_holder_recheck_child() {
    if [[ ! -e "${release_file}" && ! -L "${release_file}" ]]; then
      (umask 077; set -o noclobber; printf 'release %s\n' "${holder_pid}" \
        >"${release_file}") 2>/dev/null || :
    fi
    # A released child may already have caused Bash to retire its coprocess
    # descriptors. Never close a remembered number after that ownership ends.
    if [[ -n "${holder_lease_fd}" && \
      "${S3_HOLDER_LEASE_PID:-}" == "${holder_pid}" && \
      "${S3_HOLDER_LEASE[1]:-}" == "${holder_lease_fd}" ]]; then
      exec {holder_lease_fd}>&- || :
    fi
    holder_lease_fd=""
    if wait "${holder_pid}" 2>/dev/null; then holder_status=0; else holder_status=$?; fi
    (( holder_status == 0 ))
  }

  start_state_holder_recheck_child transient || {
    [[ -n "${holder_pid:-}" ]] && release_state_holder_recheck_child || :
    return 1
  }
  TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_PID="${holder_pid}"
  TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_FILE="${release_file}"
  TEST_STATE_HOLDER_RELEASED_AFTER_BROAD_FILE="${released_file}"
  holders="$(state_holder_pids)"; status=$?
  if ! release_state_holder_recheck_child || (( status != 0 )) || [[ -n "${holders}" ]]; then
    return 1
  fi
  TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_PID=""
  TEST_STATE_HOLDER_RELEASE_AFTER_BROAD_FILE=""
  TEST_STATE_HOLDER_RELEASED_AFTER_BROAD_FILE=""
  emit '{"tool":"bash+lsof","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"live_recursive_lsof_holder_released_after_broad_scan_is_rechecked_to_no_match","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'

  start_state_holder_recheck_child persistent || {
    [[ -n "${holder_pid:-}" ]] && release_state_holder_recheck_child || :
    return 1
  }
  holders="$(state_holder_pids)"; status=$?
  if (( status != 0 )) || [[ "${holders}" != "${holder_pid}" ]] || \
    assert_state_holders_empty; then
    release_state_holder_recheck_child || :
    return 1
  fi
  emit '{"tool":"bash+lsof","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"confirmed_recursive_lsof_holder_remains_a_cleanup_refusal","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'

  release_state_holder_recheck_child || return 1
  holders="$(state_holder_pids)"; status=$?
  if (( status != 0 )) || [[ -n "${holders}" ]]; then return 1; fi
  emit '{"tool":"bash+lsof","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"released_recursive_lsof_holder_converges_to_no_match","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'

  TEST_STATE_HOLDER_BROAD_ERROR_PLANT=warning
  if state_holder_pids >/dev/null; then return 1; else status=$?; fi
  (( status == 2 )) || return 1
  TEST_STATE_HOLDER_BROAD_ERROR_PLANT=malformed
  if state_holder_pids >/dev/null; then return 1; else status=$?; fi
  (( status == 2 )) || return 1
  TEST_STATE_HOLDER_BROAD_ERROR_PLANT=""
  # Exercise the ordinary command-result parser, beyond the explicit plants
  # above. An incomplete scan with no numeric rows is not an empty scan.
  lsof() {
    printf '%s\n' 'lsof: WARNING: Output information may be incomplete.' >&2
    return 1
  }
  holders="$(state_holder_pids)"; status=$?
  unset -f lsof
  (( status == 2 )) && [[ -z "${holders}" ]] || return 1
  emit '{"tool":"bash+lsof","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"recursive_lsof_warning_and_malformed_output_fail_closed","status":"pass","reproduce":"bash scripts/e2e-s3-split.sh"}'
}

if (( term_mode == 1 )); then
  if ! run_term_resistant_descendant_self_test; then
    emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","assertion":"term_resistant_cleanup","status":"fail","reproduce":"bash scripts/e2e-s3-split.sh"}'
    exit 1
  fi
  exit 0
fi
if [[ -n "${TEST_KILL_DISPATCH_SIGNAL_OWNER}" ]]; then
  run_kill_dispatch_signal_window_self_test
  kill_dispatch_status=$?
  exit "${kill_dispatch_status}"
fi
if [[ -n "${TEST_ORDINARY_SIGNAL_HANDOFF}" ]]; then
  run_ordinary_signal_handoff_self_test
  ordinary_signal_handoff_status=$?
  exit "${ordinary_signal_handoff_status}"
fi
if (( identity_mode == 1 )); then
  run_identity_mismatch_self_test || exit 1
fi
if (( second_signal_mode == 1 )); then
  run_second_signal_cleanup_self_test || exit 1
fi
if (( post_reap_inspection_mode == 1 )); then
  run_post_reap_inspection_failure_self_test || exit 1
  exit 0
fi
if (( post_kill_reap_mode == 1 )); then
  run_post_kill_reap_uncertainty_self_test || exit 1
  exit 0
fi
if (( state_holder_recheck_mode == 1 )); then
  run_state_holder_recheck_self_test || exit 1
  exit 0
fi
if (( provisional_exact_mode == 1 )); then
  run_provisional_exact_check_self_test || exit 1
  exit 0
fi
if (( pid_reuse_mode == 1 )); then
  run_pid_reuse_self_test || exit 1
  exit 0
fi
if (( checker_timeout_mode == 1 )); then
  run_checker_timeout_self_test || exit 1
  exit 0
fi
if (( checker_exit_one_mode == 1 )); then
  run_checker_exit_one_self_test || exit 1
fi
if (( checker_containment_mode == 1 )); then
  run_checker_containment_self_test; checker_status=$?
  if (( checker_status != 125 )); then
    emit '{"tool":"bash","package":"@asimposium/wire","suite":"s3-local-bindings","status":"fail","code":"CHECKER_CONTAINMENT_FIXTURE_INVALID","reproduce":"bash scripts/e2e-s3-split.sh"}'
    exit 1
  fi
  emit "{\"tool\":\"wrangler+bun\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"fail\",\"code\":\"LOCAL_SPLIT_CHECKER_CONTAINMENT_FAILED\",\"reproduce\":\"${REPRODUCE}\"}"
  exit 1
fi
if [[ -n "${TEST_STARTUP_SIGNAL_WINDOW}" ]]; then
  run_startup_signal_window_self_test || exit 1
fi
if [[ "${TEST_DISPATCH_STARTUP_SIGNAL_OWNER}" == "checker" ]]; then
  # The planted HUP is synchronous inside the exact production checker
  # supervisor dispatch, before checker response semantics can run. Exercise
  # that real argv directly; starting an unrelated Worker first would require
  # an allocate/release port gap and could divert this ownership proof.
  run_owned_checker "${CHECKER_DEADLINE_SECONDS}" env \
    S3_LOCAL_ORIGIN="${ORIGIN}" S3_LOCAL_RUN_TOKEN="${S3_RUN_TOKEN}" \
    S3_LOCAL_READINESS_NONCE="${S3_READINESS_NONCE}" bun "${CHECKER}"
  checker_status=$?
  exit "${checker_status}"
fi

start_supervised_payload server "${SERVER_LOG}" "${WRANGLER}" dev "${ENTRYPOINT}" \
  --config "${CONFIG}" \
  --local \
  --ip 127.0.0.1 \
  --persist-to "${STATE_DIR}" \
  --port "${S3_PORT}" \
  --inspector-port 0 \
  --log-level error \
  --show-interactive-dev-session=false \
  --var "S3_RUN_TOKEN:${S3_RUN_TOKEN}" \
  --var "S3_READINESS_NONCE:${S3_READINESS_NONCE}"
server_start_status=$?
if is_retained_signal_status "${server_start_status}"; then
  exit "${server_start_status}"
fi
if (( server_start_status != 0 )); then
  SERVER_SUPERVISOR_LIFECYCLE_STATUS="start_exit_${server_start_status}"
  SERVER_PAYLOAD_LIFECYCLE_STATUS="not_started"
  emit "{\"tool\":\"wrangler\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"fail\",\"code\":\"LOCAL_WORKER_SUPERVISOR_UNAVAILABLE\",\"server_start_status\":${server_start_status},\"server_lifecycle\":{\"supervisor\":\"${SERVER_SUPERVISOR_LIFECYCLE_STATUS}\",\"payload\":\"${SERVER_PAYLOAD_LIFECYCLE_STATUS}\"},\"reproduce\":\"${REPRODUCE}\"}"
  exit 1
fi
SERVER_SUPERVISOR_LIFECYCLE_STATUS="started"
SERVER_PAYLOAD_LIFECYCLE_STATUS="released"

ready=0
for _attempt in {1..60}; do
  if ! supervisor_identity_is_exact "${SERVER_SUPERVISOR_PID}" "${SERVER_PGID}" \
    "${SERVER_SUPERVISOR_STARTED_AT}" "${SERVER_SUPERVISOR_TOKEN}"; then break; fi
  if discover_owned_worker_origin "${SERVER_PGID}" && \
    supervisor_identity_is_exact "${SERVER_SUPERVISOR_PID}" "${SERVER_PGID}" \
      "${SERVER_SUPERVISOR_STARTED_AT}" "${SERVER_SUPERVISOR_TOKEN}"; then
    ready=1
    break
  fi
  sleep 0.25
done
if [[ ${ready} -ne 1 ]]; then
  show_redacted "wrangler" "${SERVER_LOG}"
  emit "{\"tool\":\"wrangler\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"fail\",\"code\":\"LOCAL_WORKER_UNAVAILABLE\",\"reproduce\":\"${REPRODUCE}\"}"
  exit 1
fi
run_owned_checker "${CHECKER_DEADLINE_SECONDS}" env \
  S3_LOCAL_ORIGIN="${ORIGIN}" S3_LOCAL_RUN_TOKEN="${S3_RUN_TOKEN}" \
  S3_LOCAL_READINESS_NONCE="${S3_READINESS_NONCE}" bun "${CHECKER}"
checker_status=$?
if is_retained_signal_status "${checker_status}"; then
  exit "${checker_status}"
fi
if (( checker_status == 124 )); then
  show_redacted "local binding checker" "${CHECK_LOG}"
  show_redacted "wrangler" "${SERVER_LOG}"
  emit "{\"tool\":\"wrangler+bun\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"fail\",\"code\":\"LOCAL_SPLIT_CHECKER_TIMEOUT\",\"reproduce\":\"${REPRODUCE}\"}"
  exit 1
fi
if (( checker_status == 125 )); then
  show_redacted "local binding checker" "${CHECK_LOG}"
  show_redacted "wrangler" "${SERVER_LOG}"
  emit "{\"tool\":\"wrangler+bun\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"fail\",\"code\":\"LOCAL_SPLIT_CHECKER_CONTAINMENT_FAILED\",\"reproduce\":\"${REPRODUCE}\"}"
  exit 1
fi
if (( checker_status != 0 )); then
  emit_checker_failure "${checker_status}" || {
    emit "{\"tool\":\"wrangler+bun\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"fail\",\"code\":\"LOCAL_SPLIT_ASSERTION_FAILED\",\"checker_exit_status\":${checker_status},\"checker_diagnostics\":{\"kind\":\"unavailable\",\"records\":0,\"failed_records\":0},\"reproduce\":\"${REPRODUCE}\"}"
  }
  exit 1
fi
if ! emit_checked_checker_jsonl; then
  show_redacted "local binding checker" "${CHECK_LOG}"
  show_redacted "wrangler" "${SERVER_LOG}"
  emit "{\"tool\":\"wrangler+bun\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"fail\",\"code\":\"LOCAL_SPLIT_CHECKER_OUTPUT_INVALID\",\"reproduce\":\"${REPRODUCE}\"}"
  exit 1
fi
if ! cleanup_with_retry; then
  emit "{\"tool\":\"wrangler+bun\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"fail\",\"code\":\"LOCAL_WORKER_CLEANUP_FAILED\",\"reproduce\":\"${REPRODUCE}\"}"
  exit 1
fi

emit "{\"tool\":\"wrangler+bun\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"duration_ms\":$(duration_ms),\"status\":\"pass\",\"bindings\":{\"d1\":\"DB\",\"r2\":\"ARTIFACTS\"},\"reproduce\":\"${REPRODUCE}\"}"
if (( S3_PORT_EXPLICIT == 0 )); then
  emit "{\"tool\":\"wrangler\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-local-bindings\",\"assertion\":\"default_worker_port_is_child_owned_and_nonce_discovered\",\"status\":\"pass\",\"reproduce\":\"${REPRODUCE}\"}"
fi
emit "{\"tool\":\"wrangler\",\"tool_version\":${WRANGLER_VERSION_JSON},\"package\":\"@asimposium/wire\",\"suite\":\"s3-staging-paired-principal\",\"duration_ms\":$(duration_ms),\"status\":\"blocked\",\"exit_code\":78,\"code\":\"S3_STAGING_ENVIRONMENT_ABSENT\",\"blocked_on\":\"a deployed staging Worker with Propylon authentication, a configured R2 namespace, and a paired sponsor plus anonymous browser proof\",\"forbidden_substitutes\":\"local-workerd behavior presented as staging proof, test headers as OAuth proof, or in-memory SplitService tests as D1/R2 evidence\",\"reproduce\":\"${REPRODUCE}\"}"
printf '%s\n' 'BLOCKED s3-staging-paired-principal (exit 78): staging identity and paired-browser proof are not configured' >&2
exit "${BLOCKED_EXIT}"
