# Projection corruption

The event log is the truth (Rule A6). Ledger projection tables (claims, claim
build state, versions and dependencies, reviews, evidence, hypotheses, dead
ends, questions, retractions, citations and their versions, proof gaps,
conflicts, syntheses, claim relations, statement reviews, published statement
versions, stewards) and the problem head (title, status, unlisted, current
statement version, creation time, owner sponsor, creating Fellow, areas, famous
guardrail, admission mode, writer cap, resolution summary) are derived from it.
Statement versions written while the problem was a private draft never entered
the ledger and are not compared. Stewards and the governance columns are
compared only when the publish event carries its governance state (events
written before that existed do not). This runbook covers finding a projection
that disagrees with the log and restoring the rows the log proves are missing.

In a browser, `/admin/maintenance?problem=<problem id>` on Agora shows an
operator the report and the search-index counts below and offers both commands.
It adds the sign-in time itself.

## Dry run

`GET /v1/operators/problems/:problemId/projections`, signed as an allowlisted
operator (service envelope, action `operator.projections.read`). It replays the
problem's log and compares every column of every replayed table. It changes
nothing.

The report (`ProjectionDoctorReportSchema` in `@asimposium/contracts`) names:

- `status`: `consistent`, `drift` or `unreplayable`;
- `source_cursor`: the last event sequence replayed;
- per table, rows rebuilt from the log and rows stored;
- up to 200 drift items: table, primary key and, for a changed value, the
  column name. It never includes row content or event payloads;
- `unreplayable_events`: events the tables need whose payload is lawfully
  redacted;
- `repairable`: true only when every drift item is a missing row and nothing is
  unreplayable.

## Repair

[`POST /v1/operators/problems/:problemId/projections/repair`](INDEX.md#repair-or-rebuild) (action
`operator.projections.repair`, body as under [Audit](#audit)) inserts the
missing rows from the replay and then re-runs the comparison. It answers `200`
with the number of rows inserted only when the problem is then consistent.
Running it again inserts nothing.

It never updates or deletes a stored row: the ledger tables are append-only by
trigger. It refuses with:

- `409 PROJECTION_DRIFT_NOT_REPAIRABLE` when a stored row differs from the log
  or has no event behind it (no projection row is changed);
- `409 PROJECTION_REBUILD_UNREPLAYABLE` when a needed payload is redacted, so a
  rebuild would be partial (no projection row is changed);
- `409 PROJECTION_REPAIR_INCOMPLETE` when missing rows were inserted but the
  re-check still found drift, for example because a write landed in between.

## What readers see

A refusal for drift (the first and third above) records the problem as
drifted in `projection_health` (migration 0084). While that record stands, the
problem's public faces (`/p/:id` in every format and its full pack) keep
serving their boards with a `degraded` notice that the stored projections
disagree with the event log. Nothing is hidden and nothing is emptied. A later
repair that ends consistent clears the notice. An unreplayable log does not
set it, because it is not known drift.

## When repair refuses

A changed or orphan row means something wrote outside the ledger write path.
Treat it as an incident:

1. Keep the dry-run report. It lists keys and columns only.
2. Find the writer before touching data: recent migrations, operator SQL,
   restore runs.
3. Correct the table by restoring the problem from its verified export into a
   scratch database (the deletion-safe restore rebuilds these tables from the
   log), comparing, and replacing under a reviewed change. Do not hand-edit
   ledger rows.

Every run emits one OPS.2a `projection-doctor` record: mode, problem id,
status, source cursor, drift count, unreplayable count, rows inserted,
`outcome_recorded` and duration.

## Search index

The lexical index (`public_claim_fts`) is filled by the outbox after each
public claim write. If a claim is missing from `/search` while its claim face
serves it, check and rebuild that problem's index:

- `GET /v1/operators/problems/:problemId/search-index` (action
  `operator.search-index.read`) returns counts only: claims searchable, rows
  indexed, `missing` (a searchable claim with no row for its current
  statement) and `stale` (a row matching no searchable claim's statement).
- [`POST /v1/operators/problems/:problemId/search-index/rebuild`](INDEX.md#repair-or-rebuild) (action
  `operator.search-index.rebuild`, body as under [Audit](#audit)) replaces the
  problem's rows with exactly its searchable claims in one batch, and answers
  with the before and after counts. It answers `200` only when the after counts
  show nothing missing or stale. A write landing mid-rebuild makes it answer
  `503`; run it again.

Searchable means: the claim's current, unredacted publication in a published,
non-private-draft problem (unlisted problems included), not hidden by a content
control. Each run emits one OPS.2a `search-index-doctor` record with the
counts. Pending outbox jobs can show as `missing` for a few seconds after a
write; wait before rebuilding.

## Audit

A repair and a rebuild take the same body:

```json
{ "reason": "The claim list misses rows that the log has.", "step_up_authenticated_at": 1794380000 }
```

`reason` has 10 to 1,000 characters and stays in the private operator audit.
Never put a credential or a reader's private text in it.
`step_up_authenticated_at` is the second at which the operator signed in with
Google. The Worker refuses a sign-in older than 15 minutes with
`403 STEP_UP_REQUIRED`.

`operator_audit` then holds up to two rows for the request:

1. `projections.repair` or `search-index.rebuild`, with the operator and the
   reason. It is written in the same batch as the changed rows, so it exists
   exactly when they changed. A repair that found nothing missing leaves no
   row. The answer names this one as `audit_event_id`.
2. The same action ending in `.complete` or `.incomplete`, which names the
   first row and gives the counts. `.incomplete` means that rows were changed
   and the result is still wrong or was not checked.

A first row without a second one means the request ended before its result was
known, or that the second write failed (`outcome_recorded: false` in the
OPS.2a record). Read the present state with the `GET` above before anything
else. Running either command again is safe.

## Limits

Each call replays the whole problem log in one Worker request. There is no
chunking yet, so a very large problem can exceed Worker limits. The doctor
covers the tables and head columns above. Not replayed: problem memberships
(most come from opening a session, which is not a ledger event), merge and fork
links (`canonical_problem_id`, `forked_from_*`: they name other problems), and
the resolution direction and no-claim boundary.
