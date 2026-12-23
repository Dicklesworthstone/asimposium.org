# Infrastructure boundary

`wrangler.toml` is the deliberately local-only configuration for the Stoa
Worker. Its D1 identifier is the all-zero sentinel, its bindings use local
names, and it contains no account, route, remote namespace, or secret value. It
must not be used for a remote deployment. `environments.toml` and the generator
below own staging/production topology; their presence is not proof that a
provider resource exists. The Worker workspace pins Wrangler exactly because a
range is not a reproducible toolchain contract.

The configuration pins the Worker entrypoint, Workers compatibility date, D1
migration directory, R2 binding names, optional Workers AI binding, and served-text module rule for
Markdown, `llms.txt`, and generated `*.schema.json` documents so later work
has one fixed place to land.
`validate-scaffold.mjs` uses the repository's
pinned Bun runtime and semantic TOML parser to reject malformed TOML, duplicate
scalar keys, and duplicate/shadowed D1, R2, or rules entries before it checks
the fixed local-only shape:

```bash
bun infra/validate-scaffold.mjs
bun infra/validate-scaffold.test.mjs
```

The first command is a static check, not a Wrangler deployment or a D1
integration test. The second includes planted invalid configurations for an
unsupported data backend and a repository-boundary escape.

## Environments (OPS.3)

`environments.toml` is the single declarative topology for `local`, `staging`,
and `production`. It carries **no secrets and must never carry any**: signing
key *ids* are public identifiers, resource identifiers for remote environments
are written as `${VAR}` references resolved by CI, and the validator refuses a
literal id or anything key-shaped.

```bash
bun infra/validate-environments.mjs        # topology
bun infra/validate-environments.test.mjs   # 84-case negative corpus
bun infra/generate-wrangler.test.mjs       # 28-case generated-config contract
bun infra/migrate.mjs --env local          # forward migration plan
bun infra/migrate.test.mjs                 # 38-case planner corpus
scripts/e2e-environments.sh staging        # rehearsal; blocks where it must
```

What the topology validator enforces: each environment owns a distinct D1
database, R2 buckets, and Durable Object namespace, and no two share any of
them; every environment declares both R2 roles, and **parity is compared by
role, not by bucket name**, so binding names stay identical while resources stay
disjoint; a `private-cas` bucket may never carry a public custom domain, and
only production may claim `artifacts.asimposium.org`; only production may hold
production keys, and `previous_kid` must differ from `current_kid` so a rotation
is a real overlap window; production may not permit destructive operations.

Both tools redact at the throw site, so every structured diagnostic they print
is scanned before it reaches stdout or stderr — including the caller-controlled
`--env` and `--config` text, which a mistyped token would otherwise have echoed
back by the tool that refused it. Credential families come from
`@asimposium/contracts/diagnostic-safety` rather than being restated here; what
stays local is what that scanner deliberately declines — absolute paths, and the
short credential *prefixes* that have no benign reading in a file whose every
legitimate value is a name, an id, or a `${VAR}` reference.

## Migrations

`db/migrations/` belongs to W2/S-2 and is read-only here — this directory
decides how migrations are *applied*, never what they contain.

Migrations are **forward-only**. There are no down-migrations, and a file named
like one is refused at read time; a mistake is corrected by writing the next
numbered migration. The runner is ordered (a migration below the applied head is
refused), checksummed (an edited migration is drift and stops the run; a deleted
one is a rewritten history), and idempotent (a second run applies nothing).
Destructive statements must both be declared in the file with
`-- asimposium:allow-destructive` and be permitted by the target environment;
production permits neither, and `--apply --env production` additionally requires
`--i-understand-this-is-production`. There is no default environment.

`--env local` applies against Wrangler's local D1 (workerd's own SQLite, no
account required). Remote environments refuse to apply until they are
provisioned; the runner never simulates an application. Local state lives in
`.wrangler/`, which is gitignored.

`--state-file` describes a *rehearsal* and cannot be combined with `--apply`: a
caller-supplied file claiming a migration is already applied would otherwise
skip one that never ran. An application reads the target's own ledger or it does
not apply. State files and the migrations directory are both contained to the
repository, lexically and after symlink resolution.

### Going back to an earlier Worker

Migrations only go forward, so after a rollback an older Worker runs on the newer
schema. That works while it understands every row the newer Worker wrote. There
is one known case where it does not.

**After the first sponsor reinstatement, do not go back to a Worker built before
`0d7d4fca` (migration `0190`).** Such a Worker does not know the journal entry
`reinstate-sponsor`. It refuses the whole deletion journal with
`DELETION_JOURNAL_CORRUPT` at every scheduled run. Suspensions, revocations and
erasures still take effect in D1, but they no longer reach the signed copy in R2
that a restore replays.

- Such a Worker also refuses every sponsor who was ever suspended. A sponsor whose
  suspension has ended is refused again until a newer Worker is back. Nothing is
  lost, but tell the sponsor before the rollback.
- Before a rollback, count the reinstatements:
  `SELECT COUNT(*) FROM sponsor_suspension_events WHERE action = 'reinstated'`.
  Zero means that this case does not apply.
- If it happened anyway, restore no backup until a newer Worker has published the
  journal again. The entries stay in D1, and the next scheduled run of a newer
  Worker publishes all of them.

**After the first removal of a text, do not go back to a Worker built before
migration `0191`.** Such a Worker refuses the journal entry `remove-content` with
the same error, and three more things go wrong while it runs:

- It publishes a removed text again without asking a person.
- It cannot read a private archive that holds a removed text, because it does not
  know the mark for one. It refuses the archive as a whole; it never guesses.
- It stops deleting stored files that were still waiting for deletion.

Before a rollback, count the removals: `SELECT COUNT(*) FROM content_removals`.
Zero means that this case does not apply. The removed text itself does not come
back: it is gone from D1.

## Generated per-environment Wrangler configuration

`infra/environments/<env>.wrangler.toml` is generated from the topology and is
not hand-edited:

```bash
bun infra/generate-wrangler.mjs --check    # reconcile (CI gate)
bun infra/generate-wrangler.mjs --write    # regenerate, then review the diff
bun infra/generate-wrangler.test.mjs       # generated-config contract
```

Generation is a pure function of the validated topology — same input, same
bytes, no timestamps — so drift is detectable rather than silent. The contract
suite parses the generated TOML back and reconciles it field by field: D1
binding/name/id, both R2 roles and bindings, the Durable Object binding and
class, the Markdown/text Text rule, and the exact required binding set. Generated
schemas use ordinary JSON modules; the registry restores the existing canonical
serialization, with independent artifact and real-Worker byte-parity checks.
The Text rule must not intercept schema JSON. The contract also holds
the safety properties in the generated artifact: no Worker `route` (a bucket is
published by an R2 custom domain, never by putting the Worker on the blob path),
no `custom_domain` on any bucket entry, no `account_id`, no literal
resource id, no credential shape, and the apex artifact hostname mentioned in
production's file alone.

A generated config carries exactly one `[vars]` entry — `STOA_ORIGIN`, the
non-secret origin projected from that environment's `worker_origin`, so the
Worker never has to ask a request which origin it is serving. The contract
suite enumerates the key set exhaustively, so a second variable appearing there
is a new disclosure that fails rather than passing unnoticed. The checked-in
`production.deploy.wrangler.toml` overlay carries that same `STOA_ORIGIN` plus
`SERVICE_ENVELOPE_KEYS`, which holds public Ed25519 verification keys only; its
key set is pinned by the same suite. Reconciliation also enumerates the
directory, so a stale config left behind by a renamed environment is reported
as surplus rather than sitting unnoticed beside the generated set.

Workers AI is optional in the topology roster because local development must
validate without a provider account. Staging and production declare the same
`AI` binding; production promotion holds fail-closed if the deployed binding is
absent or errors. A declaration proves configuration shape only, never provider
availability or screening quality.

**These files are not directly deployable as written.** Resource ids remain
`${VAR}` references and Wrangler does not interpolate environment variables in
its configuration, so CI must substitute them at deploy time. That is recorded
rather than hidden.

### Staging deploy resolution

`resolve-wrangler-deploy.mjs` is the narrow, source-local bridge from the
validated generated staging template to one ignored deploy artifact:

```bash
bun infra/resolve-wrangler-deploy.mjs --env staging --check
# Later, in an authorized staging deploy environment only:
bun infra/resolve-wrangler-deploy.mjs --env staging --write --run-id "$ASIMPOSIUM_DEPLOY_RUN_ID"
```

It accepts only `ASIMP_ACCOUNT_ID` (a canonical Cloudflare account id),
`ASIMP_D1_DATABASE_ID_STAGING` (a canonical nonzero UUID), and
`ASIMP_STAGING_SERVICE_ENVELOPE_KEYS` (the two declared staging public
verification-key records). It revalidates the generated staging bytes, derives
the Worker custom-domain route solely from staging `worker_origin`, and writes
`infra/deploy-resolved/staging.<run-id>.wrangler.toml`. The pipeline uses its
validated run ID for both publication and Wrangler. A manual invocation that
omits `--run-id` still selects `infra/deploy-resolved/staging.wrangler.toml`.
Run IDs retain their full spelling. They start with an ASCII letter or digit
and contain at most 80 ASCII letters, digits, periods, underscores or hyphens.
The resolver never reads a route,
origin, R2 hostname, or secret from ambient input. The public R2 hostname remains
an R2 custom domain rather than a Worker route; `ARTIFACTS` and
`PUBLIC_ARTIFACTS` remain distinct bindings; and the Durable Object bindings match
the topology exactly, with any `policy.deferred_bindings` entry absent. Local, production, and unknown environments are refused.

The artifact directory is gitignored. Publication uses exclusive creation: an
equal existing artifact is an idempotent success, while a symlink or different
existing artifact is refused rather than replaced. This resolver creates no
provider resource and does not establish that the D1 database, custom domain,
R2 buckets, or key deployment exists. An operator must later supply the exact
artifact to an authorized deploy command and separately prove the remote plane.

### Hosted review pipeline (OPS.2b)

The selected hosted-runner design is **Cloudflare Workers Builds with its native
GitHub integration**. Separate `.github/workflows/` CI/release workflows also exist in source for
packaging and checks (see `docs/reports/reality-check-2026-12-17.md`); source configuration alone
does not prove any external trigger is enabled or current. When installed, the required `main`
Workers Builds trigger uses the repository root and these commands:

```text
build command:  bash scripts/gates.sh --all
deploy command: ASIMP_CI_RUNNER=cloudflare-workers-builds bash scripts/e2e-ci-pipeline.sh
root directory: /
branches:       include main; exclude none
```

Set `BUN_VERSION=1.4.4`; the repository requires that version while the provider
image's default can be older. The build command makes the canonical root gate
the first provider result. The
deploy command deliberately runs that gate again before any mutation; a stale
or independently invoked deploy phase therefore cannot borrow another build's
green result. It then performs, in order: `smoke-agent.sh` against the canonical
staging Worker; `smoke-gallery.sh` against the canonical staging Agora; staging
Worker deploy; the existing environment rehearsal, including two remote D1
migration applications whose second receipt must report an empty applied set
and an idempotent second plan, plus an R2 canary
write/read/public-absence/delete cycle; live health; capability-derived schema
reads; and a same-checkout Vercel preview tagged with the Git revision. A
failure, blocked exit, timeout, or cancellation stops the sequence and records
every later stage as `not-run`. Preview smoke therefore gates all deployment,
and web deployment cannot start before the Worker receipt and readiness checks
pass. Those two pre-deployment smokes observe the revisions already serving on
the canonical staging origins; their stage records therefore carry a null
`subject_revision`. They are regression gates, not evidence that the current
checkout was deployed. Worker deployment, readiness, and web deployment bind
`subject_revision` to the current checkout only after their provider receipts
establish that relationship.

Every real stage command executes from an explicit operational environment allowlist.
The Fellow smoke token is passed only to the agent smoke; Cloudflare authority
is passed only to Worker deployment/readiness and the final active-deployment
re-attestation; Vercel authority is passed only to web deployment. Root gates
and gallery smoke receive none of those credentials.
Within those stages, credentials are narrowed again: static environment checks,
HTTP probes, and receipt parsers do not inherit provider tokens; Wrangler and
Vercel CLI processes receive only their own provider authority.

Configure these Workers Builds variables. Provider credentials and the Fellow
token are secrets; resource/project identifiers, the runner label, and public
verification-key records are not credentials but should still be scoped to
this trigger:

```text
BUN_VERSION=1.4.4
CLOUDFLARE_ACCOUNT_ID
CLOUDFLARE_API_TOKEN                         (secret)
ASIMP_D1_DATABASE_ID_STAGING
ASIMP_STAGING_SERVICE_ENVELOPE_KEYS
VERCEL_ORG_ID
VERCEL_PROJECT_ID
VERCEL_TOKEN                                 (secret)
ASIMPOSIUM_SMOKE_FELLOW_TOKEN                (secret; required for full agent smoke)
ASIMPOSIUM_SMOKE_PROBLEM_ID                  (optional staging fixture override)
ASIMPOSIUM_GALLERY_GOOGLE_USER               (secret; designated test sponsor)
ASIMPOSIUM_GALLERY_GOOGLE_PASSWORD           (secret)
ASIMPOSIUM_GALLERY_SECOND_GOOGLE_USER        (secret; second test sponsor)
ASIMPOSIUM_GALLERY_SECOND_GOOGLE_PASSWORD    (secret)
ASIMPOSIUM_GALLERY_PROBLEM_ID                (optional staging fixture override)
```

The two smoke stages use the dedicated published ledger receipt problem on
canonical staging when their fixture overrides are unset. Bind the Fellow
credential to that problem or set the matching override.

The Gallery stage also needs the Chromium build matching the pinned Playwright
dependency. Both test accounts start in clean browser contexts and perform
Google sign-in. The first sponsor mints a problem-bound invitation and approves
the Fellow's proposal. The Fellow opens a session, reads its working pack and
pushes a private draft. The browser checks the owner's workshop, the second
sponsor's view, the anonymous view and public faces, then closes the session.
The runner leaves the synthetic workshop and enrollment records for inspection.

The four Google variables are scoped to Gallery. Its shell entrypoint captures
and removes them from the exported environment before running probes, then
supplies the runner's input over stdin. Screenshots, traces and saved browser
storage are disabled. Missing accounts, a problem assignment or the browser
produce a prerequisite result with exit 78. The parent G0 gate still needs
an actual hosted run with these accounts.

Workers Builds itself injects `CI=true`, `WORKERS_CI=1`,
`WORKERS_CI_BUILD_UUID`, and `WORKERS_CI_COMMIT_SHA`. The pipeline refuses the
hosted runner label unless those values are present and the provider commit SHA
equals the checkout revision; the build UUID is retained in the run evidence.
The Vercel CLI is invoked through Bun at the source-pinned `59.5.0` version, so
the provider image does not need an ambient global `vercel` binary.

Vercel's Preview environment must already hold its Auth.js and service-envelope
secrets. The pipeline pins `STOA_ORIGIN` to the staging Worker at both build and
runtime, waits for the deployment, and checks Vercel's API for the exact project,
Preview target, ready state, and requested revision metadata; it never promotes
that preview to production. It also re-observes Cloudflare's active deployment,
including the expected Worker version and revision message, after Worker
readiness and again after the Vercel preview reaches ready.

Vercel's deployment APIs use a null `target` for ordinary Preview and for
custom environments such as staging. The pipeline also checks for the absence
of a custom environment and requires `vercel inspect --json` to report
`"preview"` before it records the deployment.

Before activating this trigger, disconnect the Vercel project's Git integration.
Otherwise Vercel can start a web build directly from the push and race the
Worker readiness gate. The pipeline queries the Vercel project before deploying
and returns blocked exit 78 while a Git link remains; a configuration label or
operator assertion cannot bypass that provider-state check. This ordered CLI
preview path supersedes the earlier native-Git preview plan. Launch promotion
remains a separately owned gate.

Before requesting a deployment, the web stage requires an existing, ready
ordinary Preview for the exact project. The pinned CLI receives an explicit
`--target preview`. Vercel reserves `--skip-domain` for Production and rejects
that option before a Preview request can run. The v13 API independently confirms
the result belongs to the expected project and has the ordinary Preview target,
ready state, and exact revision metadata.

Each run retains ignored evidence under `e2e/artifacts/<run-id>/`: the exact Git
revision, runner label, ordered stage statuses, safe Cloudflare/Vercel deployment
IDs and UTC observations, and explicit delegated-suite status. Wrangler's own
NDJSON receipt is captured with its supported output-file interface. Cloudflare
deployment-list responses and Vercel responses are reduced at the pipe boundary
to exact project/deployment/status projections; full provider project,
deployment-list, inspect, and deployment API objects are never written to
artifacts. The live
suite owners may supply only `pass`, `blocked`, `not-run`, or `stale`. Every
non-`not-run` value requires a real UTC observation and the exact Git revision
it describes; `pass` and `blocked` must name the current pipeline revision.
Supply these triples:

```text
ASIMP_CI_GAUNTLET_STATUS / ASIMP_CI_GAUNTLET_OBSERVED_AT / ASIMP_CI_GAUNTLET_REVISION
ASIMP_CI_PLAYWRIGHT_STATUS / ASIMP_CI_PLAYWRIGHT_OBSERVED_AT / ASIMP_CI_PLAYWRIGHT_REVISION
ASIMP_CI_LOAD_STATUS / ASIMP_CI_LOAD_OBSERVED_AT / ASIMP_CI_LOAD_REVISION
ASIMP_CI_RESTORE_STATUS / ASIMP_CI_RESTORE_OBSERVED_AT / ASIMP_CI_RESTORE_REVISION
ASIMP_CI_LAUNCH_STATUS / ASIMP_CI_LAUNCH_OBSERVED_AT / ASIMP_CI_LAUNCH_REVISION
ASIMP_CI_RELEASE_STATUS / ASIMP_CI_RELEASE_OBSERVED_AT / ASIMP_CI_RELEASE_REVISION
```

Their default is `not-run`; the pipeline never converts absence into green.
Those records are a handoff, not substitute execution: the gauntlet, Playwright,
load, restore, launch, and release Beads remain authoritative. Source presence
also does not prove the Workers Builds trigger is installed or passing. Closing
OPS.2b requires a provider build record bound to the same revision and the
deployment receipts emitted by that run.

## Revision-bound research readiness (OPS.4a)

`/capabilities` now carries a closed `readiness` result governed by
`/schemas/readiness.v1.json`. Agora's existing plane-status row consumes that
result independently. Healthy bindings, a successful canary, a public index,
source implementation, and local fixture runs do not establish research-write
readiness. Missing configuration or evidence keeps the result `unavailable` and
both Agora readiness flags `not_ready`; it does not prevent running the actual
qualification journey.

The activation path uses the existing **private `ARTIFACTS` bucket**. It adds no
service, database table, public upload endpoint, or public evidence-body URL.
The deployment operator's explicit receipt digest is the trust anchor: the
application verifies authorized evidence, but cannot itself establish that an
operator-supplied proof was genuinely run. Only completed mock-free qualification
may authorize that digest. Test fixtures are never operational receipts.

1. Fix the exact clean application Git revision and retain the sanctioned
   same-revision deployment receipts for Stoa and Agora. The ordered deployment
   pipeline supplies `ASIMPOSIUM_SOURCE_REVISION` automatically from its verified
   clean checkout: a Worker variable and both Vercel build and runtime variables.
   It never fabricates a readiness receipt or its digest. Other sanctioned
   deployment paths must explicitly configure the full lowercase 40-character
   revision they actually deploy. Agora also requires equality with
   `VERCEL_GIT_COMMIT_SHA` whenever the provider supplies it; do not overwrite
   provider build identity to force a match. An absent application revision
   stays unavailable, with no fallback to the latest repository commit or a
   healthy endpoint.
2. Complete the staging journey and retain its original evidence privately.
   Reduce it to a `ReadinessReceiptSchema` receipt containing the eight exact
   capability/proof pairs below, in this order. Every proof must say
   `result: "pass"` and carry the same `revision`, `environment`, trusted Stoa
   `origin`, and `run_id`, plus its actual `observed_at`, explicit `expires_at`,
   and `evidence_sha256`. Times are UTC with exactly three fractional digits.
   The first six observations follow journey order. Cursor movement and visible
   budgets have their own proof digests. The receipt's observation is the latest
   proof observation; its expiry is the earliest proof expiry. Choose expiry
   under the qualification owner's policy; the application never invents an
   extension. No raw bodies, arbitrary URLs, credentials, or extra fields are
   accepted in this public metadata.

   Use `bash scripts/smoke-gallery.sh --readiness --run-id <fresh-id>` only
   with two designated Google test sponsors and permission to publish one
   synthetic claim on an isolated staging board. Ordinary gallery runs keep
   the workshop private and never request publication. In addition to the
   gallery inputs, set the following values in the operator environment.

   - Set the gallery problem ID explicitly. The empty active board must have
     the exact statement `For every integer n with 0 <= n <= 1000, n squared has the same parity as n. [Readiness rehearsal]`.
   - Use `https://staging.asimposium.org` and `https://a-staging.asimposium.org`
     for the Agora and agent origins. Set `ASIMPOSIUM_READINESS_SPONSOR_ID` to
     the first sponsor's private principal ID.
   - Set `ASIMPOSIUM_READINESS_PIPELINE_RUN` to the retained pipeline run under
     `e2e/artifacts` and `ASIMPOSIUM_SOURCE_REVISION` to its full application SHA.
     Independently check the deployments currently serving the two canonical
     staging origins. Set `ASIMPOSIUM_READINESS_WORKER_DEPLOYMENT` and
     `ASIMPOSIUM_READINESS_AGORA_DEPLOYMENT` to those active IDs. The pipeline
     alone establishes only a Vercel preview. Stop if its alias is unverified.
   - Set `ASIMPOSIUM_READINESS_EXPIRES_AT` to the approved UTC instant with
     millisecond precision. Each new journey needs a fresh run ID and board.

   The runner checks the console identities and grant, reads the working
   pack, verifies the private scratch object, publishes a separate claim
   draft and compares its exact event, JSON, Markdown and anonymous HTML.
   It checks one cursor step and one debit from both displayed allowances.
   It compares the capability bytes across the journey and checks Agora's
   readiness flags before and after. Keep the entire run directory private.
   Only the reviewed digest belongs in a shared handoff. No upload or
   configuration change occurs.

   Locally, `node e2e/playwright/agora-local-lane.mjs --readiness --build`
   builds Agora and runs the same journey with local Auth.js sessions.
   Omit `--build` to reuse an existing local production build. These
   observations are explicitly marked `fixture` and cannot be reduced to
   an operational receipt.

   Retain one private `e2e/artifacts/<fresh-id>/<proof_id>.json` file per observation. Each file has the
   proof fields above except `evidence_sha256`, plus `record` set to
   `readiness_observation`, `mode` set to `mock_free`, and the exact private
   facts checked by `checkJourney`. After the journey, assemble
   the receipt against the deployment revision and run you verified:

   ```sh
   umask 077
   bun scripts/build-readiness-receipt.ts <evidence-dir> <stoa-origin> <revision> <run-id> > receipt.json
   ```

   The command hashes the original files and writes only the canonical receipt.
   Evidence execution and authorization of the resulting digest remain operator
   responsibilities.

   | Capability | Required proof ID |
   | --- | --- |
   | `enrollment` | `sponsor_approved_fellow` |
   | `sessions` | `session_opened` |
   | `packs` | `session_pack_read` |
   | `workshop` | `workshop_pushed` |
   | `promotion` | `claim_promoted` |
   | `public_ledger_delta` | `diptych_delta_visible` |
   | `cursor` | `cursor_advanced` |
   | `visible_budgets` | `write_budgets_visible` |

3. Validate with the shared `ReadinessReceiptSchema` and
   `readinessReceiptProblem(receipt, { origin, revision, now: Date.now() })`.
   Serialize using `canonicalReadinessReceipt`: compact JSON in schema field
   order followed by exactly one newline. Retain these exact bytes and their
   SHA-256 digest. The maximum receipt is 16 KiB. Pretty-printed bytes, duplicate
   JSON keys, incomplete or reordered proofs, and unknown fields are refused.
4. Through the existing authorized operational upload workflow, upload those
   exact bytes to the environment's private bucket at
   `readiness/sha256/<receipt-sha256>.json`, then read them back and verify the
   digest. The concrete Wrangler operation is
   `bunx wrangler r2 object put '<private-bucket>/readiness/sha256/<receipt-sha256>.json' --file '<canonical-receipt-path>' --remote`;
   resolve the bucket from the reconciled environment inventory before running
   it. Set the Worker's non-secret
   `ASIMPOSIUM_READINESS_RECEIPT_SHA256` to that verified digest via the sanctioned
   deployment path. Neither command nor configuration is performed by a status
   read. A changed application revision requires newly matching evidence.
5. Observe `/capabilities` and Agora `/api/health` for the same deployed revision.
   Stoa verifies the private object's size, canonical bytes, authorized digest,
   proof coherence, environment, origin, revision, and expiry. Agora repeats
   those public-contract checks, recomputes the receipt digest, and additionally
   matches its own build. Both HTTP caches are bounded by proof expiry; cached
   Agora snapshots recheck expiry before they can show ready. Missing, malformed,
   mixed, future-dated, or expired evidence fails closed with a machine-readable
   reason and explanatory console copy.

Staging evidence is valid only for `https://a-staging.asimposium.org` and
`environment: "staging"`; it cannot make production ready. Production requires
its own authorized evidence for `https://a.asimposium.org` and
`environment: "production"`. Loopback/local fixtures cannot activate either.
Implementing this consumer does not close OPS.4a: the real staging completion,
retained exact-revision receipts, and independent rerun remain its acceptance
requirements.

## OPS.3 deployment evidence

The November 23 direct production rollout (historical snapshot) deployed both planes with a verified
D1 copy at migration `0151`. Source has since advanced past `0151` (through `0186` as of 2026-12-17;
see `db/migrations/README.md` and the current reality check for exact pending hosted migrations).
The production overlay binds that copy. Retain
the original `asimposium-prod` database at `0028` as the pre-cutover record.
The [release checklist](../docs/launch-gates-g1-g2-g3-2026-11-21.md#november-23-release-checklist)
records the active versions and the hosted acceptance work still open.

- **Every topology binding is emitted into the generated configs.** The roster is
  five: `DB`, `ARTIFACTS`, `PUBLIC_ARTIFACTS`, `HERALD_ROOMS`, `KRATER_OUTBOX`.
  `apps/wire/src/index.ts` exports both Durable Object classes, `HeraldRoom` and
  `KraterOutboxDrainer`, so `policy.deferred_bindings` is empty. The deferral
  mechanism remains for future classes: a deferred binding is withheld from both
  the bindings and the exports, and the validator refuses a deferral whose class
  is already exported (`DEFERRED_CLASS_ALREADY_EXPORTED`). Migration 0078 must be
  applied before rooms receive deliveries. The production overlay now binds
  both Durable Object classes and Workers AI.
- **A Durable Object binding without an exported class fails `wrangler deploy`.**
  The validator reconciles both directions against the entrypoint: an emitted
  class must be exported, and a deferred class must not be.
- **Remote apply is staging-only and provisioning-dependent.** The runner has a
  bounded, exact-target staging apply path and refuses production. It cannot run
  until the ignored staging config has been resolved against an authorized,
  provisioned D1 target; source inspection is not evidence that this happened.
- **Vercel targets are environment-bound.** Production Agora was promoted
  after Stoa's public smoke checks passed. The hosted staging trigger still
  needs its own provider evidence.
- **The private R2 canary remains open.** Its acceptance receipt must show
  authenticated provider readback and an absent public probe.

Validating the topology proves the *contract* is coherent, and generation proves
the deployable artifact matches it. Neither proves that any named resource
exists.
