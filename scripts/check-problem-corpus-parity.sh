#!/usr/bin/env bash
#
# Problem-refusal corpus parity gate.
#
# packages/contracts/src/problem.ts is the closed vocabulary of refusal codes
# the platform can emit; the golden corpus under
# packages/contracts/test/fixtures/valid is what proves each code's document
# face parses. The W1.5 coverage tests inside the contracts lane enforce that
# union at test time — but three peer slices on 2026-08-22/23 landed new codes
# without fixtures and discovered the gap only when some other agent's suite
# run went red (asimposiumorg-33ks was the first repair; the W5.5 gap/revise
# codes were the second).
#
# This gate moves the failure to commit time: every code in the source enum
# must have a valid golden fixture named problem-<slug>.json OR be carried in
# the CORPUS_COVERAGE_DEBT ledger with a stated reason; and every
# problem-*.json fixture must name a live code. It is deliberately dumber than
# the runtime gate — a tripwire, not a second validator — so it costs
# milliseconds and cannot disagree about shape, only about presence.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"

PROBLEM_SRC="packages/contracts/src/problem.ts"
VALID_DIR="packages/contracts/test/fixtures/valid"
CORPUS_LEDGER="packages/contracts/test/unit/schema.test.ts"

drift=0

# Recorded debt is part of the W1.5 contract: a code may be covered by a
# fixture OR carried in CORPUS_COVERAGE_DEBT with a stated reason. Extract
# that ledger's slugs so this tripwire enforces the real rule instead of a
# stricter one that would sit permanently red on honest debt.
RECORDED_DEBT="$(sed -n '/^const CORPUS_COVERAGE_DEBT/,/^]);/p' "${CORPUS_LEDGER}" | LC_ALL=C grep -oE '"[a-z0-9-]+"' | tr -d '"' | LC_ALL=C sort -u || true)"

# Extract codes only from the three closed code arrays. A whole-file grep for
# indented uppercase strings would also match ProblemRuleSchema members (the
# rule vocabulary grew onto its own lines), inventing phantom "codes".
# Normalize the enum once. Forking tr/grep for every code and fixture made
# this cheap preflight overrun its original process-test deadlines.
LIVE_CODE_ROWS="$(LC_ALL=C awk '
  /^(export )?const (GENERAL_CONTRACT_PROBLEM_CODES|CONTRACT_PROBLEM_CODES|OPAQUE_PROBLEM_CODES) = \[/ {inarray=1; next}
  /^\] as const;/ {inarray=0}
  inarray && /^  "[A-Z][A-Z0-9_]+",?$/ {
    gsub(/[",]/, ""); sub(/^[[:space:]]+/, "")
    slug=tolower($0); gsub(/_/, "-", slug)
    printf "%s\t%s\n", $0, slug
  }
' "${PROBLEM_SRC}" | LC_ALL=C sort -u)"

if [[ -z "${LIVE_CODE_ROWS}" ]]; then
  echo "corpus-drift: ${PROBLEM_SRC} contains no live refusal codes" >&2
  exit 1
fi

# Newline boundaries and quoted patterns retain grep -qxF membership without
# spawning a process for each lookup. Code/slug rows are ASCII enum members.
LIVE_CODES=$'\n'
DEBT_ROWS=$'\n'"${RECORDED_DEBT}"$'\n'
while IFS=$'\t' read -r code slug; do
  LIVE_CODES+="${code}"$'\n'
  if [[ ! -f "${VALID_DIR}/problem-${slug}.json" ]]; then
    if [[ "${DEBT_ROWS}" == *$'\n'"${slug}"$'\n'* ]]; then
      continue
    fi
    echo "corpus-drift: ${code} exists in the enum but ${VALID_DIR}/problem-${slug}.json is missing" >&2
    drift=1
  fi
done <<<"${LIVE_CODE_ROWS}"

while IFS= read -r fixture; do
  base="${fixture##*/}"
  [[ "${base}" == problem-*.json ]] || continue
  # The canonical corpus test validates these operational fixtures against
  # their own Zod schemas before excluding them from the refusal inventory.
  # Keep every other problem-* name subject to the live-code check below.
  case "${base}" in
    problem-dormancy.json|problem-presence.json|problem-publication-reviewed.json|problem-slow-mode-set.json|problem-resolution-screening-notice.json|problem-workspace-responses.json)
      continue
      ;;
  esac
  slug="${base#problem-}"
  slug="${slug%.json}"
  code="$(printf '%s' "${slug}" | tr '[:lower:]-' '[:upper:]_')"
  if [[ "${LIVE_CODES}" != *$'\n'"${code}"$'\n'* ]]; then
    echo "corpus-drift: ${base} names no live code (${code} absent from ${PROBLEM_SRC})" >&2
    drift=1
  fi
done < <(LC_ALL=C find "${VALID_DIR}" -maxdepth 1 -name 'problem-*.json' | LC_ALL=C sort)

exit "${drift}"
