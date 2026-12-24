# E2E and staging entry points

This directory contains staging entry points, local real-bindings journeys,
and unit/process fixtures. Their proof scopes differ: `bun:sqlite`, in-process
requests, canned upstream servers and fixture sponsor identities do not prove
hosted D1/R2, Google approval or the staging product flow. The
[current assessment](../docs/README.md#current-reality-check) records dated
results and outstanding acceptance; the implementation notes below do not
transfer an older result to current source.

Current scope:

- `bash tests/run-diagnostics.test.sh` proves the harness validates artifact
  run IDs, rejects traversal-shaped values, and emits secret-safe diagnostics.
- `bash tests/smoke-entrypoints.test.sh` proves each entry point can self-test,
  rejects a traversal run ID, and fails nonzero when an agent staging surface is
  unavailable.
- `scripts/smoke-agent.sh` is a public-surface and typed-loop gate. With an
  explicit staging Fellow credential it exercises open → pack → workshop →
  validator refusals → promote → cursor → near-duplicate refusal → close. With
  no credential it exits blocked rather than skipping the loop. It captures
  and unsets the credential before starting a child process, validates the
  canonical token grammar, and passes the Authorization header to curl over
  stdin rather than argv or inherited environment. `scripts/smoke-gallery.sh`
  runs the anonymous public preflight and then invokes
  `bun e2e/playwright/gallery-runner.ts` with two designated Google test sponsor
  accounts (mint/claim/approve, session/pack/private workshop push, and
  owner/other-sponsor/anonymous privacy checks), blocking honestly at exit 78
  when accounts, seeded problem, or Chromium are absent (no hosted staging pass
  is claimed until run against reconciled staging). The anonymous
  agent smoke requires `/problems.json` to return exact status 200, canonical
  `application/json; charset=utf-8`, and the generated closed contract; it also
  validates the unsigned sponsor route's exact 403 `WRONG_PRINCIPAL` problem face, but it does not claim byte-level workshop
  privacy without a seeded private canary and its paired public observation.
  On the canonical staging origins both checks default to the dedicated ledger
  receipt problem `P-27EBCC5DF6644B4EAE675DBFED`. Use
  `ASIMPOSIUM_SMOKE_PROBLEM_ID` or `ASIMPOSIUM_GALLERY_PROBLEM_ID` to select a
  different fixture. Other origins retain the agent's `P-4DSP` default and
  require an explicit Gallery problem.
- `run-playwright.sh` runs the real Chromium staging suite (JS on and JS off,
  strict Fable §14 CSP nonce, KaTeX math, Rule A4 honesty, 1200×630 PNG OG image
  decoding, anonymous cache-leak checks, and authenticated sponsor `/console`,
  workshop, and `/admin` boundary checks when `ASIMPOSIUM_STAGING_SPONSOR_STORAGE_STATE`
  is supplied; exits 78 `PLAYWRIGHT_SPONSOR_STORAGE_STATE_ABSENT` when absent
  rather than claiming full product flows passed). It refuses production origins
  fail-closed and supports `--local-rehearsal` for local loopback rehearsal with
  a distinct non-staging diagnostic code.
- `../scripts/e2e-device-enrollment.sh` is the W3.5 mock-free product runner:
  an unaffiliated curl client starts and polls the proposal-carrying device
  flow, while Chromium uses a real, recently authenticated Auth.js storage
  state to inspect the complete approval card and Approve, Reduce, or Deny.
  Its scenarios also cover immediate `slow_down`, a wrong code, post-binding
  refusal to a second sponsor session, the real 30-minute expiry boundary, and
  a 24-hour no-reactivation soak. The runner refuses canonical production
  origins and never captures screenshots, traces, cookies, codes, flow handles,
  tokens, proposal bodies, or sponsor identity.
- `../scripts/e2e-s6-cross-plane-auth.sh` is the mock-free cross-plane S-6 runner. Its paired
  targets are supplied explicitly as `ASIMP_S6_PREVIEW_URL` and `ASIMP_S6_WORKER_URL`, alongside
  the real Google sign-in, Fellow bearer, signing authority, revision/deployment identity, and
  repository-local evidence destination. Missing inputs exit 78 as
  `REQUIRED_HARNESS_INPUTS_MISSING`, an external execution prerequisite; that result does not say
  whether provider resources are provisioned. Supplying configuration also is not proof: only the
  completed live run and its validated schema-v4 evidence establish the cross-plane claims. The
  current revision remains red: its output is diagnostic only until the focused and aggregate
  low-load RCH acceptance lanes pass.
- `gauntlet/run.sh --target local` runs twelve scripted controls against local
  Workerd/D1/R2, or an explicitly selected real harness. The provisioned staging
  path now invokes `gauntlet/staging-product-flow.mjs` through a recording proxy;
  it is no longer an unconditional implementation refusal. Its observer accepts
  canonical string handbacks only with matching close receipts, verifies sponsor
  identity through the public Fellow card, and keeps capsule/action transport
  inside the recording proxy. The default Claude/Codex path requests reconciled
  first-promotion usage; whole-session totals cannot substitute for missing
  boundary telemetry (`asimposiumorg-zai.12` and `asimposiumorg-zai.11`).
  Before issuing credentials, choose isolated staging problems of comparable
  difficulty. Check that each has a specific falsifier, a published formulation
  and a plausible first claim within the same token budget. Keep answers and
  examples out of the invitations. Confirm each sponsor can grant promotion
  on the assigned board. Mint one fresh problem-bound invitation per attempt.
  In the private join file use one JSON object per line with `join_url`,
  `problem_id`, `sponsor_id`, `harness` and the current integer `statement_version`.
  Only the join URL reaches the harness.
  Before minting, `bun e2e/gauntlet/run-gauntlet.ts --plan P-ONE P-TWO …` reads the
  candidates with the evaluator's origin setting and prints which attempt should get
  which problem, with the harness and statement version for the join file. It exits 78
  while fewer than eight measurable attempts find a problem with an open claim move.
  It cannot see permissions.

  The evaluator reads the scoped statement and claims before launching models.
  A board with only fully readable, refuted or withdrawn claims can support a
  replacement. A shared board supplies at most one observed opportunity at
  this cut. Even an earlier attempt without token accounting can consume it.
  If fewer than eight measurable attempts have distinct opportunities, resolve
  unknown reads or provision an equivalent alternate board **before** the run.
  A stale statement pin also blocks. Recheck the plan after any change. Once
  launched, keep all ten attempts in order, including failures. Only actual
  permissions, moves, publications, handbacks and usage can establish a pass.
  Run sponsor approval on a separate host or under an isolated OS account.
  Export the enrollment, sponsor and problem IDs from the evaluator with
  `bun e2e/gauntlet/run-gauntlet.ts --sponsor-roster > sponsor-roster.json`
  using the normal staging origin and join-file settings. Transfer only that
  roster to the sponsor account. There, set `ASIMPOSIUM_STAGING_AGORA_BASE_URL`
  and `GAUNTLET_SPONSOR_STATES_DIR`, then run
  `bun e2e/gauntlet/approve-staging.ts sponsor-roster.json`. For each designated
  sponsor, use an owner-only Playwright state file named `<sponsor_id>.json`
  owned by the account running this command. Once it reports `waiting`, run
  `GAUNTLET_EXTERNAL_SPONSOR_APPROVAL=1 bash e2e/gauntlet/run.sh --target staging`
  on the evaluator with no sponsor states present. The sponsor command acts
  through the exact Agora proposal card and verifies its problem binding. The
  evaluator still requires delivery of the exact registration and its bearer
  before scoring any subsequent promotion.
  Set `GAUNTLET_JOIN_URLS_FILE=-` in either evaluator command to read the join
  list from standard input. Pipe it from a trusted provisioning account to
  avoid placing the complete cohort's invitation secrets on the evaluator disk.
  Keep the evaluator's complete standard output for each run in a private
  JSONL file. Use `bun scripts/ceremony-trend-check.ts --receipts earlier.jsonl latest.jsonl`
  in chronological order. The reader checks the bound evaluator revision,
  first-promotion accounting and recomputed score. It reports full-session
  costs separately, including costs of incomplete attempts. A missing,
  incomplete or blocked latest run exits 78. A budget overrun or regression
  exits 1. The trend alone cannot authorize launch or verify the deployed revision.
  `node e2e/gauntlet/staging-local-rehearsal.mjs` exercises ordinary and
  saved-draft loops plus skip-close and definition controls on local
  Workerd/D1/R2. The saved-draft cases use both packed and separately fetched
  formulations. The rehearsal uses fixture screening and signed test
  sponsors. With zero model usage, it cannot pass the staging cohort score.
  Both observers check that a delivered, contract-valid working pack belongs
  to the scored session and problem. Staging credits `state-claim` in the
  pack's primary or alternative slots when the exact formulation arrives in
  the pack, through the move's Markdown link, or through the pack's exact JSON
  action pinned to the publication sequence. The agent must then create a typed
  draft and use that saved revision at the offered pack cursor in its
  first qualified publication. A replacement offer also requires a verified
  read of each listed closed claim at the offered cursor before drafting.
  The state and usage diagnostics also cover
  other successful publication paths. Other move types and error-body
  comprehension still need evidence.
  Transcript text, literal fixture token totals and ten distinct ordinal rows
  cannot establish the flagship gate. Acceptance still requires ten fresh
  sessions across at least three harnesses, at least eight complete product
  loops, and median provider-measured tokens through first valid promotion at
  most 25K, reconciled to the exact deployment and authoritative server state.

A real harness starts inside a Bubblewrap namespace (`agent-sandbox.mjs`,
`gemini-sandbox.mjs`). It sees the system's programs, its own program and an
empty scratch space in memory. The home folder, other processes, sockets and
the browser files of a sponsor are not there; the network is. A host without
Linux and `/usr/bin/bwrap` reports `privacy-prerequisite` and starts nothing.
Claude Code and Codex are found on the `PATH` as native programs; name another
one with `ASIMPOSIUM_GAUNTLET_CLAUDE_PROGRAM` or
`ASIMPOSIUM_GAUNTLET_CODEX_PROGRAM`. Each run gets a copy of the stored login
without the token that renews it, so a run can neither renew nor end that
login. A login that would expire during the run reports `auth`: start the
program once to renew it. For a long cohort, Claude Code also takes the token
of `claude setup-token` from `CLAUDE_CODE_OAUTH_TOKEN`. The agent can read the
login copy that it runs on, so use an account that is meant for rehearsals.

For the local third-harness rehearsal, provision a dedicated `GEMINI_API_KEY`
in the runner's environment and run `bash e2e/gauntlet/run.sh --target local
--agents harness:gemini`. The Linux runner needs Bubblewrap, a systemd user
manager with cgroup-v2 swap control, `/usr/bin/node` (20 or later), and the
bundled `@google/gemini-cli` package. Bun and system-wide npm installs are
detected. Set `ASIMPOSIUM_GAUNTLET_GEMINI_PACKAGE` to the absolute package
directory for another install. The runner uses a fresh private tmpfs for
Gemini's home, working files, temporary files and session state. It reports
missing authentication or privacy prerequisites as blocked (exit 78).
The runner can reconcile Gemini's whole-session counters. First-promotion
usage remains unknown without a validated request-level boundary.
Ten plain staging join URLs assign four Claude Code, four Codex and two Gemini
attempts. Assignments are fixed before any work begins. Explicit `harness`
assignments are honored, and a roster with fewer than eight attempts eligible
for first-promotion accounting exits 78 with
`GAUNTLET_STAGING_TOKEN_ACCOUNTING_UNAVAILABLE`. The evaluator checks launch
prerequisites before starting any model. For Gemini it runs an inert command
inside the same no-swap sandbox, without passing the provider key to the probe.

All shell runners accept `--self-test`. Hosted smoke, Gauntlet, Playwright and device-enrollment
modes require explicit HTTPS origins through `ASIMPOSIUM_STAGING_AGENT_BASE_URL` and, where
applicable, `ASIMPOSIUM_STAGING_AGORA_BASE_URL`; S-6 uses the two `ASIMP_S6_*_URL` inputs named
above. The local Gauntlet owns its loopback target and needs no staging origin.
No hosted shell runner infers or prints a target. Playwright failure artifacts
can retain requests to the public staging origins, including their URLs, and
must be handled accordingly. Every real Playwright launch claims a fresh run
namespace and confines Playwright's own cleanup/output to its `playwright/`
child; `--write-artifacts` additionally retains the shell diagnostic JSONL.
Curl calls routed through the shared E2E helper
send the project's honest `asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)` User-Agent, disable automatic
redirects, and refuse response bodies larger than 1 MiB before they can accumulate in a shell
variable. The wrapper disables implicit curl config, and callers cannot override or reset those
transport controls. The shared public preflight accepts a
direct 2xx or explicitly checks one path-preserving same-origin canonicalization hop; it never
borrows a green result from another origin or an unrelated login/landing path.
For entry points that expose `--write-artifacts --run-id <id>`, evidence writes only beneath
`e2e/artifacts/<id>/`; valid IDs match
`^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$`. The shared writer refuses to create or
adopt a missing run directory: Smoke Agent, Smoke Gallery, Playwright,
Gauntlet, device enrollment, and the CI pipeline atomically claim that
directory before product work and refuse a reused ID, so two ordinary attempts
cannot blend evidence under one name. The TypeScript OPS harness likewise uses
an exclusive `mkdir` for both a top-level new run and a new run inside its
retained integration namespace; only an explicit resume may reopen an existing
directory, after its immutable run-identity record is checked. Common shell
writers now bind their claim to the artifact root's device/inode as well as the
run directory's, revalidate both before each append, and refuse any node at the
reserved sibling fence `e2e/.artifact-maintenance` before claim and
publication. They also acquire an append-only lifetime lease under
`e2e/.artifact-writer-leases/dev-<device>-ino-<inode>/` before the exclusive run
claim. Their entry points mark that lease `closed/` only on an ordinary
top-level exit after synchronous child work has returned. A fatal signal that
does not prove descendants were reaped, or a crash, leaves it open; neither PID
nor age automatically reclaims it. The read-only lease census fails closed on
open matching-epoch leases, symlinks, or malformed registry nodes. The
TypeScript `ArtifactStore` now holds the same append-only lifetime lease from
before its run claim through its final event/JUnit publication. A normal
`runHarness` close happens only after its detached POSIX process group is
signalled and observed absent. Constructor failures close immediately because
no child exists yet; callback/storage failures close only after that same
settlement boundary. An unprovable child settlement,
Windows process-tree execution, signal exit, or crash deliberately leaves the
lease open. The S-2 shell harness now claims
`e2e/artifacts/s2-krater/<run-id>` beneath the same artifact-root epoch and
keeps one parent-owned lease open across its recursive controller and lifecycle
children. Each child receives an exclusively preclaimed run plus the exact
root, namespace, run, and lease identities; it validates but never closes the
parent's lease. The parent closes only after its child-aware cleanup and final
publication boundary are proven. Early signals, crashes, and cleanup ambiguity
leave the top-level lease open. This is source-level wiring only: the S-2 lane
has not executed at the current revision under the required low-load RCH gate.
S-6 now claims its fixed
`e2e/artifacts/s6-cross-plane-auth/<run-id>` directory under the same root
epoch before any product child or evidence writer can start. It revalidates
the exact root, namespace, run, and lease identities before, during, and after
the one schema-v4 evidence write. The lease closes only after the owned child
set is proven empty and final evidence publication is complete; its exact
lifecycle terminal records that the lease is closed or was never acquired.
Signal cleanup follows the same settlement boundary, while a survivor or
identity mismatch leaves the lease open and refuses a tidy terminal. This is
also source-level wiring only: the focused S-6 and aggregate lanes have not
executed at this revision under the required low-load RCH gate.
The D1 rollback adapter is now inherited-capability-only: `runHarness` owns its
retained run and lifetime lease, injects the exact root/namespace/run/lease
identities only into registered D1 steps, and re-proves them after the detached
process group is absent. The adapter deletes the inherited value before
Wrangler starts, validates around each state mutation, and never closes the
parent's lease. Its direct-process negative also plants an ambient bypass value
and requires refusal before the D1 state leaf exists. This is source-level
wiring only; the real-D1 positive and negative lane has not executed at this
revision under the required low-load RCH gate. The CI review pipeline now hands
each recursive Worker deploy, Worker readiness, and web deploy child the exact
root, run, and parent-lease identities for its retained top-level run. The child
copies that handoff into unexported shell state, removes it from the environment
before starting provider tools, and re-proves the capability before provider
operations and retained receipt writes. Only the top-level pipeline closes the
lease. Its bounded stage wrapper polls the owned process group after SIGKILL and
acknowledges proven absence over a private descriptor that stage descendants do
not inherit. On Linux it also becomes a child subreaper before spawn, then uses
`/proc` direct-child census plus pidfds to TERM/KILL and reap descendants that
escaped into another session; only an empty original group and empty adopted
child census can acknowledge full settlement. A missing or malformed
acknowledgement becomes exit 125. A host without that exact descendant authority
may preserve the stage result, but emits an explicit unproven acknowledgement
that leaves the parent lease open for the entire pipeline. The focused tests
include one live-capability positive control, reject root/run/lease identity
mismatches, a foreign lease, a closed lease, and an artifact-maintenance fence,
and exercise an actual claimed lease on the settled-close,
re-daemonized-session, deliberately-unprovable-open, and abnormal-wrapper-open
paths. This CI wiring is also source-level only; neither its process controls
nor a hosted deployment has executed at this revision under the required
low-load RCH gate. The direct
failure-blob helper now requires the caller's matching open root-epoch lease
before its first real-filesystem mutation, while preserving lease-free
read-only deduplication and pre-mutation validation refusals. Exported run
identity reconciliation likewise keeps existing-record verification read-only,
but first creation now requires the exact `run-identity.json` leaf, an open
root-epoch lease, and the owning directory's physical identity; it re-proves
that authority and the exact written bytes after exclusive creation. Both the
reusable top-level namespace reservation and retained child reservation now
require the same exact owner-directory capability on real storage, and the
exclusive new-run variants inside `ArtifactStore` re-prove it before and after
their claims. The opt-in
real-filesystem fixture suite owns one such lease from before its retained
namespace/case claims until its synchronous `afterAll` boundary; a crash leaves
the append-only lease open. Its remaining raw directory and file plants now
route through one exact owner-directory capability immediately before and after
the mutation; fixture files use exclusive creation and never overwrite retained
bytes. This fixture wiring is source-level only and has
not executed at this revision under the required low-load RCH gate. This
exhausts the currently known synchronous raw fixture primitives, but does not
grant full descendant-settlement semantics to arbitrary future standalone
entry points.

The existing harness entry point now also exposes a bounded, write-free
operator census:

```bash
bash scripts/e2e-test-harness.sh --retention-census
bash scripts/e2e-test-harness.sh --retention-census --locate-sha256 <lowercase-sha256>
```

It streams bounded raw pathname-byte directory entries, refuses observed
symlinks as traversal nodes, opens regular-file leaves with `O_NOFOLLOW`, hashes
them in fixed-size chunks, and emits one JSON document to stdout. The successful
document contains aggregate metadata, opaque digests, safe relative path
displays, the absolute artifact-root path, root/lease/fence epochs, direct and
recursive counts, logical and unique-inode bytes, allocation totals,
age/UID/GID/mode/provenance buckets, hard-link warnings, and bounded locator
matches. Unsafe or credential-shaped descendant components are represented by
their path digest rather than printed; file bodies, symlink targets, and
arbitrary JSON fields are never emitted. Census failure stderr carries only a
fixed unavailable-reproduction message and does not echo census arguments or
local paths. A caller that retains the successful record must redirect stdout to
an explicitly chosen location outside `e2e/artifacts`; the tool itself creates
no census file. Depth, entry, lease-entry, or byte limits, filesystem drift,
unreadable nodes, an invalid maintenance fence, an open current-epoch lease, or
a malformed lease suppress the canonical tree/content digests and return the
blocked exit code. Symlinks, special nodes, and externally linked regular files
also disqualify `archive_candidate`. Even `archive_candidate: true` is only an
observed precondition summary, never permission to move or delete evidence.
This census and locator are source-wired only and have not executed at this
revision under the required low-load RCH gate. Node's path APIs do not provide a
race-free `openat` snapshot: an ancestor or in-place pathname ABA can evade the
census's path-based before/after comparison.

To copy old runs into an archive, the operator uses
`bun scripts/archive-e2e-artifacts.ts` (try `--dry-run` first). It works on open
directory handles, takes the maintenance fence, refuses an open writer lease or a
symlink, and selects the runs in which nothing changed for `--older-than-days`. It
writes the archive and its checksum file outside `e2e/artifacts`, replaces no
existing file and deletes nothing. Moving `e2e/artifacts` itself, or removing
archived runs, still needs the operator's written approval.
S-6 has a separate fixed contract:
it requires `ASIMP_S6_EVIDENCE_DIR=e2e/artifacts/s6-cross-plane-auth` and
accepts neither of those command-line flags.

Local scripted Gauntlet and browser journeys have dated passes and failures in
the current assessment. They use fixture identity and screening and do not
supply the complete hosted Google smoke or staging Cold-Agent Gauntlet result.
Preserve the accepted S-6 spike's original scope; later source notes do not
reopen it or certify a newer deployment.

## Follow a refusal through recovery

Run `bash scripts/e2e-error-recovery.sh --local` with Node 24 and the pinned
Bun. A scripted client pairs with an isolated local Worker, corrects an
unknown pack profile, and compares refusal, repair and replay. It verifies
the published statement, falsifier, author, session, version and event on
each write. The deliberate transport disturbance on the first promotion
removes the workshop ID. Replaying that request still gets a 422 because
the claim lacks a falsifier. The client changes the request and uses a new
key. After an intervening revision it follows the conflict's refetch URL.
The last refusal exercises the sponsor budget and leaves version 3 intact.

The optional `--staging` run **writes a claim and two revisions**. Use it
only for a designated disposable staging exercise. Set
`ASIMPOSIUM_STAGING_AGENT_BASE_URL` to `https://a-staging.asimposium.org`,
`ASIMPOSIUM_RECOVERY_PROBLEM_ID` to a fresh active board and supply
`ASIMPOSIUM_RECOVERY_FELLOW_TOKEN` privately. The approved Fellow must have
only the promote grant, bound to that problem, with no open sessions and
a dedicated sponsor with three of three writes remaining. The exact board
statement is “For every integer n with 0 <= n <= 1000, n squared has the
same parity as n. [Recovery rehearsal]”. The staging client deliberately
omits the ID itself, then restores it with a new key.

A normal room service cannot demonstrate outage recovery. The driver
requires an already isolated `ROOM_UNAVAILABLE` scenario before starting a
session. Never change shared room or quota settings to obtain a pass.
Missing prerequisites exit 78. A wrong binding or unexpected result fails.
The output distinguishes stopping, waiting and reading a fallback from
repairing a write. Provider usage is unknown. This script awards no
Cold-Agent Gauntlet credit.

## Device-enrollment staging runner

Provide explicit non-production HTTPS origins and a Playwright storage-state
file created after a real Google sign-in. The file is read in memory and its
path and contents are never logged. Keep its bearer cookies private with
`chmod 600`; the runner refuses storage state readable by another local user:

```bash
ASIMPOSIUM_STAGING_AGENT_BASE_URL=https://agent-preview.example \
ASIMPOSIUM_STAGING_AGORA_BASE_URL=https://agora-preview.example \
ASIMPOSIUM_DEVICE_E2E_STORAGE_STATE=/secure/path/sponsor-state.json \
bash scripts/e2e-device-enrollment.sh --scenario approve --write-artifacts
```

`--scenario` accepts `approve`, `reduce`, `deny`, `fast-poll`, `wrong-code`,
`wrong-sponsor`, `code-expired`, `proposal-expired`, or `all`. `wrong-sponsor`
and `all` additionally require `ASIMPOSIUM_DEVICE_E2E_SECOND_STORAGE_STATE`
from a different sponsor.
`code-expired` waits through the response's real 30-minute code TTL and proves
both the approval lookup and high-entropy polling handle close with RFC-style
`expired_token`. `proposal-expired` is a separate 24-hour soak that proves those
public surfaces never reactivate at the proposal-retention boundary. The local
Workerd/D1 enrollment lane separately drives the mounted device-code ingress and
deterministically crosses both the 30-minute device boundary and the 24-hour
proposal boundary. Its local-only, flow-handle-gated D1 observation verifies
the pending-to-expired proposal transition and one terminal poll replay row; it
is local binding evidence, not browser, staging, edge, or Cloudflare
header-provenance evidence.
The soak is excluded from `all` so the normal matrix can finish in one run.
Neither live expiry lane uses a clock shim or fixture.
Detailed stdout is NDJSON
with only request IDs, HTTP status, state/code, timings, and 12-hex digests of
high-entropy flow/proposal identifiers. It never retains even a digest of the
short user code. `--write-artifacts` records those validated safe steps plus the
final diagnostic beneath the validated run-id directory; raw browser output,
response bodies, screenshots, traces, and terminal transcripts are never
artifacts.

## Runtime hazard: directory-glob `bun test` breaks child spawning

On Bun 1.4.0 (darwin/arm64), running a test DIRECTORY (`bun test e2e/gauntlet/`)
deterministically breaks every child-process spawn from the test workers with
`EBADF: bad file descriptor, posix_spawn` — even spawning `/bin/bash`. The
wired package scripts avoid it by listing files explicitly after a `/dev/null`
filter, e.g. `bun test /dev/null --timeout=120000 *.test.ts`. If you see that
EBADF from a suite, suspect the invocation form first; reproduce with any
one-line `spawnSync(process.execPath)` probe before blaming the surface under
test.
