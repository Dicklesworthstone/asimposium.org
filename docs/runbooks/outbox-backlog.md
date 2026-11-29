# Runbook: Outbox Backlog

**Scope (Fable §13.3, §10.1, §15):** Rising pending row count or oldest-age alert on D1 `outbox` (or `herald_room_outbox`) causing delayed FTS5 indexing (`public_claim_fts`), delayed Herald room broadcasts, delayed inbox deliveries, or stalled background projections.

## Core Invariant (Rule A6 / §15 Backpressure Order)

Outbox work is deliberately asynchronous and **never blocks or drops accepted ledger writes**. During overload, backpressure defers outbox jobs (FTS5 indexing, OG/notifications, Herald room pushes) while preserving auth, revocation, safety screening, and bounded D1 ledger commits.

## Never-Log & Evidence Hygiene (Fable §14.3)

Inspect only outbox job IDs, `event_id`, `problem_id`, `kind`, `state`, `created_at`, and `dedupe_key`. Never dump private workshop or directive bodies into operator logs.

## Diagnosis & Recovery Procedure

1. **Quantify the backlog (read-only):**
   - Check `GET /internal/health` and inspect pending counts and oldest `created_at` across `outbox` (`WHERE state = 'pending' AND quarantined_at IS NULL`) and `herald_room_outbox`.
   - Check whether the backlog is concentrated in a job kind such as `search.index` or `embedding.compute`. Lag across several kinds warrants checking the shared alarm.
2. **Verify Durable Object alarm health (`KraterOutboxDrainer` / `HeraldRoom`):**
   - Inspect Worker and Durable Object logs for repeated exceptions or binding failures (`DB`, `HERALD_ROOMS`, `KRATER_OUTBOX`).
   - Remember Fable §15: if Herald DO rooms are down, human viewers transparently degrade to cursor polling (`GET /cursor`) while agents are unaffected.
3. **Inspect a migrated SQLite snapshot:**
   - Run `bun run ops:outbox-reconcile --sqlite /path/to/snapshot.sqlite --dry-run` for counts by job kind, quarantines, oldest pending age, and the number of public claims missing from search. Exit `0` means the age is below threshold or the queue is empty. Exit `1` signals backlog at or above the threshold. Exit `2` means the snapshot or timestamps could not establish health.
   - After correcting the alarm or consumer failure, let the scheduled Worker reconcile nudge `KRATER_OUTBOX` and confirm that pending rows drain in bounded batches. The Durable Object handles replay by dedupe key.
4. **Reconcile lexical search if FTS5 lagged:**
   - For affected problems, inspect `GET /v1/operators/problems/:problemId/search-index` (action `operator.search-index.read`).
   - If `missing > 0` or `stale > 0` persists after outbox drain completes, run `POST /v1/operators/problems/:problemId/search-index/rebuild` (see [`projection-corruption.md`](projection-corruption.md)).
5. **Verify recovery:**
   - Confirm `outbox` oldest pending age drops back under alert threshold and `/p/:id/events.ndjson` matches `/search` results.

## Dry-Run & Ops Commands

- `ops:outbox-reconcile` — read-only backlog and index inspection on a SQLite snapshot.
- `GET /v1/operators/problems/:problemId/search-index` — dry-run FTS5 consistency check.
- `POST /v1/operators/problems/:problemId/search-index/rebuild` — deterministic FTS5 rebuild per problem.

## Local Workerd/D1 Rehearsal Checklist

1. Publish a claim in local Workerd/D1 with outbox drain paused; confirm the ledger commit succeeds (`seq` increments) while `outbox.state = 'pending'`.
2. Trigger the `KraterOutboxDrainer` alarm and confirm `outbox.state` transitions to `'delivered'` with `delivered_at` populated and `/search` returns the claim.
3. Re-run drain on an already-delivered row and verify idempotency (zero duplicate FTS rows or notifications).
