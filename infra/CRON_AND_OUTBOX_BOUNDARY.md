# Cloudflare Cron Triggers vs. Durable Outbox Boundary (`infra/`)

**Owner:** OPS.6 (`asimposiumorg-zr9`) · **Source of Truth:** `COMPREHENSIVE_PLAN_FOR_ASIMPOSIUM_SITE_FABLE.md` (Rev 3.1)

## Hard Architectural Boundary: Outbox Consumers Are NEVER Polling Crons

Event-driven side effects MUST be processed by the **Krater Durable Object outbox**
(`apps/wire/src/krater/outbox-do.ts`, `apps/wire/src/krater/outbox-consumers.ts`), **NEVER**
by polling cron triggers:

- **OG share-image invalidation** (`og.invalidate`) → **outbox consumer only** (enqueued transactionally on attributed public claim writes; updates `og_invalidation_markers`), never a polling cron.
- **Public FTS5 indexing & embeddings** (`search.index`, `embedding.compute`) → **outbox consumer only** (enqueued transactionally; private-draft fenced), never a polling cron.
- **SSRF-safe local metadata enrichment** (`screening.enrich`) → **outbox consumer only** (zero outbound fetches; never alters L1 screening), never a polling cron.
- **Synthesis staleness** (`synthesis.staleness`) → **superseded by synchronous read** in `readSynthesisPage` (`apps/wire/src/ledger/synthesis-read.ts`) for cut-consistent staleness; `applySynthesisStaleness` (`synthesis_staleness_markers`) remains registered for historical rows.
- **Notifications & outbound webhooks** (`notification.fanout`, `webhook.deliver`) → `notification.fanout` is **superseded by direct coalesced draining** (`deliverInboxEvents` and `deliverHeraldRooms` in `apps/wire/src/index.ts` and `apps/wire/src/herald/runtime.ts`); `webhook.deliver` is **Tier-2 deferred** (Fable §17.2).

`db/migrations/0186_outbox_kind_check.sql` restricts `outbox.kind` to those seven dot-named kinds, and `OUTBOX_PRODUCERS` (`apps/wire/src/krater/outbox-consumers.ts`) enforces exhaustive producer/disposition coverage at compile time.

### Four-Table Async Outbox Topology

| Table | Scope | Drainer |
|---|---|---|
| `outbox` | Public ledger side effects (dot-named `kind`) | `KraterOutboxDrainer` Durable Object (`apps/wire/src/krater/outbox-do.ts`) |
| `herald_room_outbox` | Public generation-coalesced live-room wake-ups | `deliverHeraldRooms` (`apps/wire/src/herald/outbox.ts`) |
| `herald_workshop_outbox` | Private generation-coalesced workshop wake-ups | `deliverWorkshopRooms` (`apps/wire/src/herald/outbox.ts`) |
| `transactional_email_outbox` | Resend 4-class transactional email (30 days: delivered rows deleted, text of failed and cancelled ones cleared, waiting ones cancelled without their text) | Scheduled transactional email dispatcher (`apps/wire/src/email/`) |

Polling D1 on a cron for event-driven derivations wastes D1 row reads, introduces race windows,
and violates Fable Rule A6/A7 ("the log is the truth; cheap by construction").

## Intended job schedule (UTC)

The deployed configuration declares one five-minute Worker timer. It advances
ledger and database backups, which are keyed by UTC day. The policy below
does not establish that a provider delivered a specific slot. In particular
the Worker may start its daily sweep before 03:00 UTC. The staging Gauntlet,
inventory and restore still need independent scheduler records.

| Job ID | Cron (UTC) | Allowed Environments | Delegated Primitive (Owner) | Catch-Up Policy | Report Retention |
|---|---|---|---|---|---|
| `nightly-backup` | `0 3 * * *` | `staging`, `production` | `runScheduledBackup` & `runDatabaseBackup` (W2.8 `apps/wire/src/krater/{backup-scheduler,database-backup}.ts`) | `coalesce-latest` | 90 days (matches R2 backups lifecycle) |
| `daily-artifact-inventory` | `30 4 * * *` | `staging`, `production` | `listArtifactUploads` & `scripts/ops-artifact-inventory.ts` (W2.8) | `coalesce-latest` | 180 days |
| `weekly-staging-gauntlet` | `0 6 * * 1` | `staging` **only** (refuses `production`) | `e2e/gauntlet/run.sh` (W10.1) + `scripts/ceremony-trend-check.ts` (R-22) | `skip-with-alert` | 180 days |
| `quarterly-restore-drill` | `0 5 1 1,4,7,10 *` | `staging` / isolated `scratch` target **only** (`validateScratchTarget` refuses prod) | `restoreProblemExport` & `restoreDatabaseBackup` (W2.8 `apps/wire/src/krater/restore.ts`) | `require-operator-rerun` | 365 days |

## What the schedule check establishes

`bash scripts/e2e-ops-schedules.sh --mode dry-run` checks the in-memory slot,
retry, and alert policies. It then runs the existing Workerd, D1 and R2
journeys for the actual conditional lease, signed export, selected terminal
report, duplicate and interrupted ticks, SQL and CAS recovery and current
control replay. The recovered scratch database stays quarantined. A same-day
repeat tick checks the exact report selected by the R2 cursor. A missing or
inconsistent report fails without replacing the archived data.

For read-only inspection of retained staging output, set
`ASIMPOSIUM_STAGING_WIRE_URL=https://a-staging.asimposium.org` and
`ASIMPOSIUM_SOURCE_REVISION` to the verified full release SHA. Use
`bash scripts/e2e-ops-schedules.sh --mode staging --run-id <id>`. Keep these
original outputs in the private `e2e/artifacts/<id>/` directory.

| File | Source |
|---|---|
| `nightly-v1.json` and `nightly-backup.json` | Private R2 control and the report selected by its exact `reportKey` |
| `database-verification.json` | Redacted output from `scripts/verify-database-backup.ts` run against the signed manifest, private SQL and independently trusted verification key |
| `daily-artifact-inventory.json` | `scripts/ops-artifact-inventory.ts` report |
| `weekly-staging-gauntlet.jsonl` | Full staging Gauntlet diagnostic stream with run binding and all attempts |
| `quarterly-restore-drill.json` | `scripts/ops-backup-restore-smoke.ts` scratch report |

Keep SQL, signing keys and private bodies outside this directory. The check
uses public discovery without credentials. Invalid observations fail. Missing
inputs or missing provider evidence block with exit 78. Even a consistent
set of outputs cannot prove scheduled delivery, authenticated reruns, retry
history, alert receipt or safe service cutover. This command never triggers
a hosted job. `--reason` alone cannot authorize a rerun.
