#!/usr/bin/env bash
#
# Host-agnostic gate runner. The operator has banned GitHub Actions for this
# repository permanently; this script is THE enforcement entrypoint instead.
# Fast selections preserve the former workflow's developer checks; --all
# delegates the complete Bun graph to the root-owned suite policy. A local or
# remote orchestrator may invoke this script without changing its semantics.
#
# Usage:
#   scripts/gates.sh              # static (typecheck+lint) + fast unit suites
#   scripts/gates.sh --wire       # full wire unit gate
#   scripts/gates.sh --optional   # pre-release README, shell and browser rehearsal
#   scripts/gates.sh --cli        # additionally cargo test for cli/
#   scripts/gates.sh --all        # canonical full Bun suite, then cargo test
#
# Exit code is non-zero if any selected phase fails.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

WANT_STATIC=0
WANT_FAST=0
WANT_WIRE=0
WANT_OPTIONAL=0
WANT_CLI=0
WANT_FULL=0

if [[ $# -eq 0 ]]; then
  WANT_STATIC=1
  WANT_FAST=1
fi

for arg in "$@"; do
  case "$arg" in
    --static) WANT_STATIC=1 ;;
    --fast) WANT_FAST=1 ;;
    --wire) WANT_WIRE=1 ;;
    --optional) WANT_OPTIONAL=1 ;;
    --cli) WANT_CLI=1 ;;
    --all)
      WANT_FULL=1
      WANT_CLI=1
      ;;
    *)
      echo "unknown option: $arg (use --static --fast --wire --optional --cli --all)" >&2
      exit 64
      ;;
  esac
done

phase() {
  local name="$1"
  shift
  echo ""
  echo "=== gate: ${name} ==="
  "$@"
}

if [[ "$WANT_FULL" == 1 ]]; then
  # Keep the cheap cross-file parity checks ahead of dependency installation,
  # then hand the complete JavaScript/TypeScript gate to the root-owned suite
  # policy. Re-listing packages here previously let --all print success while
  # omitting root toolchain, integration, security, performance and E2E units.
  phase "migration-pin parity" scripts/check-migration-pins.sh
  phase "problem-corpus parity" scripts/check-problem-corpus-parity.sh
  phase "install (frozen lockfile)" bun install --frozen-lockfile
  phase "canonical full suite" bun run check
elif [[ "$WANT_STATIC" == 1 ]]; then
  # Cheap first: catches the migration-journal drift class (a peer slice adds
  # db/migrations/00NN without pinning it in both harnesses) before any
  # install or suite spends minutes discovering it.
  phase "migration-pin parity" scripts/check-migration-pins.sh
  # Same class, contracts side: a peer slice adds refusal codes to problem.ts
  # without golden fixtures (bit the fleet twice on 2026-08-22/23).
  phase "problem-corpus parity" scripts/check-problem-corpus-parity.sh
  phase "install (frozen lockfile)" bun install --frozen-lockfile
  phase "typecheck (8 packages)" bun run typecheck
  phase "lint (8 packages)" bun run lint
fi

if [[ "$WANT_FULL" == 0 && "$WANT_FAST" == 1 ]]; then
  for package in contracts protocol render web; do
    phase "unit+contract: @asimposium/${package}" bun run --filter "@asimposium/${package}" test
  done
fi

if [[ "$WANT_FULL" == 0 && "$WANT_WIRE" == 1 ]]; then
  phase "wire unit gate" bun run --filter @asimposium/wire test:unit
fi

if [[ "$WANT_OPTIONAL" == 1 ]]; then
  phase "README session on local Workerd" env CLOUDFLARE_CF_FETCH_ENABLED=false node e2e/gauntlet/readme-session.mjs
  phase "S5 shell controls and Chromium rehearsal" bun run test:optional
fi

run_cargo_step() {
  local label="$1"
  shift

  if [[ "${GATES_CLI_DRY_RUN:-0}" == "1" ]]; then
    printf '[dry-run] cwd=%s cmd=%s\n' "$(pwd)" "$*"
    return 0
  fi

  local out_file err_file status
  out_file="$(mktemp "${TMPDIR:-/tmp}/asimp-cargo-stdout-XXXXXX")"
  err_file="$(mktemp "${TMPDIR:-/tmp}/asimp-cargo-stderr-XXXXXX")"

  set +e
  "$@" >"$out_file" 2>"$err_file"
  status=$?
  set -e

  cat "$out_file"
  cat "$err_file" >&2

  if [[ $status -ne 0 ]] && grep -qE '\[RCH\].*refusing local fallback' "$err_file"; then
    printf 'blocked: cargo is unavailable (CARGO_GATE_UNAVAILABLE) during %s\n' "$label" >&2
    exit 78
  fi

  # Retain the per-run diagnostics; repository policy forbids file deletion.
  return "$status"
}

run_cargo_tests() {
  if ! command -v cargo >/dev/null 2>&1; then
    printf 'blocked: cargo is unavailable (CARGO_GATE_UNAVAILABLE)\n' >&2
    exit 78
  fi

  # Run from repository root with --manifest-path cli/Cargo.toml (never `cd cli`)
  # so RCH transfers include packages/contracts/ schemas/fixtures referenced by
  # include_str! (see cli/README.md and asimposiumorg-rc-cli-pop-encrypted-store-gates-sn5p).
  cd "$REPO_ROOT"
  run_cargo_step "cargo fmt" cargo fmt --manifest-path cli/Cargo.toml --check
  run_cargo_step "cargo clippy" cargo clippy --locked --manifest-path cli/Cargo.toml --all-targets -- -D warnings
  run_cargo_step "cargo test" cargo test --locked --manifest-path cli/Cargo.toml
}

if [[ "$WANT_CLI" == 1 ]]; then
  phase "asimp cargo tests" run_cargo_tests
fi

echo ""
echo "=== all selected gates passed ==="
