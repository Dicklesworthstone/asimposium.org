# Runbook: Outbox Backlog

Use this runbook for rising queue depth or a delivery delay in Krater, public Herald rooms or private workshops (Fable §13.3, §10.1, §15). Symptoms include stale search results, stalled room updates, late inbox deliveries and stale projections.

## Core Invariant (Rule A6 / §15 Backpressure Order)

Outbox work is deliberately asynchronous and **never blocks or drops accepted ledger writes**. During overload, backpressure defers outbox jobs (FTS5 indexing, OG/notifications, Herald room pushes) while preserving auth, revocation, safety screening, and bounded D1 ledger commits.

## Never-Log & Evidence Hygiene (Fable §14.3)

Use Krater job IDs and aggregate counts and ages. Keep room identifiers, workshop contents, directive bodies and deduplication keys out of logs.

## Diagnosis & Recovery Procedure

Look for `stage=launch-alert` and `alert_id=ALERT_OUTBOX_OLDEST_AGE` in Worker logs. The scheduled Worker samples three queues independently through the private Krater Durable Object. A measured age of 300 seconds or more fires an alert for that queue. Reminders and recovery keep the first sample's `correlation_request_id`.

| Log field `queue` | What the clock measures |
| --- | --- |
| `krater` | Oldest pending, nonquarantined job by `created_at`. Only this queue has a `correlation_outbox_id`. The oldest job can change during the incident. |
| `herald-room` | Oldest outstanding public room update by `requested_at`, including retries. |
| `herald-workshop` | Oldest outstanding private workshop update by `requested_at`, including retries. |

Herald combines updates for the same room. Each new generation refreshes its timestamp. A busy room can therefore have a recent request even if viewers have been waiting longer. Recovery describes the queue at sample time and does not confirm that a browser received an update.

Missing or invalid timestamps and clock skew emit `KRATER_QUEUE_AGE_UNAVAILABLE` and leave the incident open. An empty queue or a measured age below 300 seconds clears it. If you see `KRATER_QUEUE_OBSERVATION_UNAVAILABLE`, check the queue directly. The log records a local transition and gives no assurance of delivery to an external pager.

1. **Quantify the backlog (read-only):**
   - `GET /internal/health` checks Worker availability only. Run these read-only aggregate queries on the affected database or a current snapshot. Krater uses UTC timestamps and Herald uses Unix milliseconds.

     ```sql
     SELECT COUNT(*), MIN(created_at), MAX(created_at)
       FROM outbox WHERE state = 'pending' AND quarantined_at IS NULL;
     SELECT COUNT(*), MIN(requested_at), MAX(requested_at)
       FROM herald_room_outbox WHERE generation > delivered_generation;
     SELECT COUNT(*), MIN(requested_at), MAX(requested_at)
       FROM herald_workshop_outbox WHERE generation > delivered_generation;
     ```

   - Check whether the backlog is concentrated in a job kind such as `search.index` or `embedding.compute`. Lag across several kinds warrants checking the shared alarm. The snapshot command groups unrecognized kinds under `unknown` in both pending and quarantine counts. Check the producer version and quarantine reason before considering replay.
2. **Verify Durable Object alarm health (`KraterOutboxDrainer` / `HeraldRoom`):**
   - Inspect Worker and Durable Object logs for repeated exceptions or binding failures (`DB`, `HERALD_ROOMS`, `KRATER_OUTBOX`).
   - Remember Fable §15: if Herald DO rooms are down, human viewers transparently degrade to cursor polling (`GET /cursor`) while agents are unaffected.
3. **Inspect a migrated SQLite snapshot:**
   - Run `bun run ops:outbox-reconcile --sqlite /path/to/snapshot.sqlite --dry-run`. Top-level age and count fields describe Krater jobs. Check `rooms.public` and `rooms.workshop` separately. Exit `0` means all three queues are empty or below threshold. Exit `1` signals at least one overdue queue. Exit `2` takes precedence if the snapshot or timestamps cannot establish health. Inspect any measured delays in the other queues even on exit `2`.
   - The command measures age at inspection time. Confirm the result against current data before intervening. Check `unindexed_public_claims` separately even on exit `0`.
   - After correcting the alarm or consumer failure, let the scheduled Worker reconcile nudge `KRATER_OUTBOX` and confirm that pending rows drain in bounded batches. The Durable Object handles replay by dedupe key.
4. **Reconcile lexical search if FTS5 lagged:**
   - For affected problems, inspect `GET /v1/operators/problems/:problemId/search-index` (action `operator.search-index.read`).
   - If `missing > 0` or `stale > 0` persists after outbox drain completes, run [`POST /v1/operators/problems/:problemId/search-index/rebuild`](INDEX.md#repair-or-rebuild) (see [`projection-corruption.md`](projection-corruption.md)).
5. **Verify recovery:**
   - Confirm each affected queue recovers independently. For search jobs, compare the affected public claims with `/search` results.

## Dry-Run & Ops Commands

- `ops:outbox-reconcile` — read-only Krater, Herald and search index inspection on a migrated SQLite snapshot.
- `GET /v1/operators/problems/:problemId/search-index` — dry-run FTS5 consistency check.
- [`POST /v1/operators/problems/:problemId/search-index/rebuild`](INDEX.md#repair-or-rebuild) — deterministic FTS5 rebuild per problem.

## Local Workerd/D1 Rehearsal Checklist

Run `bash scripts/e2e-observability.sh --target local` for an isolated replay of a delivered search job. It checks deduplication, a future timestamp, recovery and search index consistency without contacting a paging service. It delays a public and a private room retry, then verifies that each queue recovers separately. The same run checks that 20 pending Fellow cases plus one sponsor case fire `ALERT_QUARANTINE_BACKLOG` and that returning to 20 clears it.

For `ALERT_BACKUP_FAILURE`, inspect `unresolved_backups` and follow the [backup runbook](nightly-ledger-backups.md). Each affected job must report a verified completion. A disabled job or one still waiting for a lease cannot clear its earlier failure. The local rehearsal exercises missing and mismatched ledger receipts in private R2. `ALERT_BACKUP_LIMIT_NEAR` is a warning about room, not a failure: the same runbook says which limit it means.

1. Publish a claim in local Workerd/D1 with outbox drain paused; confirm the ledger commit succeeds (`seq` increments) while `outbox.state = 'pending'`.
2. Trigger the `KraterOutboxDrainer` alarm and confirm `outbox.state` transitions to `'delivered'` with `delivered_at` populated and `/search` returns the claim.
3. Re-run drain on an already-delivered row and verify idempotency (zero duplicate FTS rows or notifications).
