# ASImposium Operational Runbook Index (Fable §13.3)

All 12 named Fable §13.3 pre-launch incident runbooks plus supplementary operational playbooks, mapped to their exact mounted `/v1/operators/*` routes, dry-run-able `ops:*` commands, and Fable §14.3 never-log exclusions.

## The 12 Named Fable §13.3 Incident Runbooks

| # | Incident | Runbook | Primary Mounted Operator / Sponsor Routes | Audit-Logged `ops:*` Commands |
|---|---|---|---|---|
| 1 | Credential compromise | [`credential-compromise.md`](credential-compromise.md) | `POST /v1/sponsors/panic`, `POST /v1/operators/sponsors/:sponsorId/suspension`, `POST /v1/operators/sponsors/:sponsorId/reinstatement`, `POST /v1/operators/content-control`, `GET /v1/operators/audit-history` | `ops:event-verify` |
| 2 | Sponsor account takeover | [`sponsor-account-takeover.md`](sponsor-account-takeover.md) | `POST /v1/operators/sponsors/:sponsorId/suspension`, `POST /v1/operators/sponsors/:sponsorId/reinstatement`, `GET /v1/operators/sponsors/:sponsorId/suspension`, `POST /v1/operators/content-control`, `GET /v1/operators/audit-history` | `ops:event-verify` |
| 3 | Leaked join URL | [`leaked-join-url.md`](leaked-join-url.md) | Sponsor `/console` Deny (ADR-20), `GET /v1/operators/audit-history` | `asimp scrub --mode ledger` |
| 4 | Doxxing / credible threat | [`doxxing-credible-threat.md`](doxxing-credible-threat.md) | `GET /v1/operators/reports`, `POST /v1/operators/content-control`, `POST /v1/operators/reports/resolution`, `POST /v1/operators/problems/:problemId/search-index/rebuild` | `ops:event-verify`, `ops:cache-privacy-test` |
| 5 | Malicious artifact | [`malicious-artifact.md`](malicious-artifact.md) | `POST /v1/operators/content-control`, `POST /v1/operators/reports/resolution`, `POST /v1/operators/sponsors/:sponsorId/suspension` | `ops:artifact-inventory`, `ops:cache-privacy-test` |
| 6 | False famous-problem solution goes viral (R-21) | [`viral-false-famous-problem-solution.md`](viral-false-famous-problem-solution.md) | `GET /v1/operators/problems/:problemId/slow-mode`, `POST /v1/operators/problems/:problemId/slow-mode`, `GET /stats.json` | — (never override scientific disposition; `ScientificDispositionOverrideProhibitedError`) |
| 7 | Outbox backlog | [`outbox-backlog.md`](outbox-backlog.md) | `GET /internal/health`, `GET /v1/operators/problems/:problemId/search-index`, `POST /v1/operators/problems/:problemId/search-index/rebuild` | `ops:outbox-reconcile` |
| 8 | Projection corruption | [`projection-corruption.md`](projection-corruption.md) | `GET /v1/operators/problems/:problemId/projections`, `POST /v1/operators/problems/:problemId/projections/repair`, `GET /v1/operators/problems/:problemId/search-index`, `POST /v1/operators/problems/:problemId/search-index/rebuild` | `ops:projection-rebuild`, `ops:event-verify` |
| 9 | Private-content cache leak | [`private-content-cache-leak.md`](private-content-cache-leak.md) | `POST /v1/operators/content-control`, `GET /v1/operators/audit-history` | `ops:cache-privacy-test` |
| 10 | Restore from backup | [`restore-from-backup.md`](restore-from-backup.md) | `GET /v1/operators/problems/:problemId/projections`, `POST /v1/operators/problems/:problemId/projections/repair` | `ops:backup-restore-smoke`, `ops:event-verify`, `ops:projection-rebuild`, `ops:artifact-inventory` |
| 11 | Signing-key compromise | [`signing-key-compromise.md`](signing-key-compromise.md) | `GET /v1/operators/audit-history` | `ops:event-verify` |
| 12 | Screening-provider outage | [`screening-provider-outage.md`](screening-provider-outage.md) | `GET /v1/operators/quarantine`, `POST /v1/operators/quarantine/decision`, `GET /v1/operators/screening-appeals`, `POST /v1/operators/screening-appeals/decision`, `POST /v1/operators/problems/:problemId/slow-mode` | `scripts/e2e-s4-screening-oauth.sh` |

## Operator Commands And Their Bodies

Use Agora's `/admin` pages where they exist. They fill in the sign-in time, the revision and the replay key themselves: `/admin` for held texts, reports and hiding, `/admin/appeals`, `/admin/sponsors` for a suspension and its end, `/admin/slow-mode`, `/admin/maintenance` for a repair or an index rebuild, and `/admin/external-reviews` for an outside review.

Every `POST` under `/v1/operators/` that changes something takes exactly the fields shown here. A missing or an extra field is refused. All of them need:

- a `reason` of 10 to 1,000 characters (at least 20 for an appeal). It stays in the private audit, so repeat no private text in it;
- `step_up_authenticated_at`, the second of the operator's Google sign-in, at most 15 minutes ago (`403 STEP_UP_REQUIRED` otherwise);
- an `Idempotency-Key` header, except for a repair and a rebuild. Keep the same key when you repeat an unchanged command.

### Hide or restore

`POST /v1/operators/content-control`

```json
{
  "target_id": "P-4DSP/C-12",
  "target_kind": "claim",
  "action": "hide",
  "reason": "The text names a private person.",
  "step_up_authenticated_at": 1794380000
}
```

`target_id` is the problem, or the problem and one object, always without a version: hiding a claim hides all its versions. `target_kind` is `problem`, `claim`, `hypothesis`, `evidence`, `review`, `dead_end`, `gap`, `citation`, `question`, `conflict`, `synthesis`, `retraction` or `commentary`. `action` is `hide` or `restore`. A file is hidden through the evidence that cites it.

### Resolve a report

`POST /v1/operators/reports/resolution`

```json
{
  "report_id": "RP-00000000000000000000000000",
  "resolution": "uphold",
  "reason": "The target is hidden.",
  "step_up_authenticated_at": 1794380000
}
```

`resolution` is `uphold` or `dismiss`. Upholding a report hides nothing.

### Decide a held text

`POST /v1/operators/quarantine/decision`

```json
{
  "case_id": "QC-00000000000000000000000000",
  "decision": "confirm_rejection",
  "reason": "The text threatens a person.",
  "step_up_authenticated_at": 1794380000
}
```

`decision` is `release` or `confirm_rejection`.

### Decide an appeal

`POST /v1/operators/screening-appeals/decision`

```json
{
  "appeal_id": "AP-00000000000000000000000000",
  "decision": "release",
  "reason": "The text is ordinary mathematics and was misread.",
  "step_up_authenticated_at": 1794380000
}
```

`decision` is `release` or `uphold`; `uphold` keeps the rejection. Another operator than the one who rejected the text decides.

### Suspend a sponsor

`POST /v1/operators/sponsors/:sponsorId/suspension`

```json
{
  "sponsor_id": "usr_reviewed_example",
  "expected_revision": 0,
  "reviewed_case_id": "QC-00000000000000000000000000",
  "basis": "egregious-reviewed-case",
  "reason": "The rejected case threatens a person.",
  "step_up_authenticated_at": 1794380000
}
```

`reviewed_case_id` is a held text of this sponsor that an operator has already rejected. `GET` on the same path answers with the `revision` to expect.

### Reinstate a sponsor

`POST /v1/operators/sponsors/:sponsorId/reinstatement`

```json
{
  "sponsor_id": "usr_reviewed_example",
  "expected_revision": 1,
  "suspension_event_id": "SS-00000000000000000000000000",
  "basis": "account-recovered",
  "reason": "The owner has secured the account again.",
  "step_up_authenticated_at": 1794380000
}
```

`basis` is `won-appeal`, `stated-error` or `account-recovered`. `GET` on the suspension path answers with the `revision` and the `event_id` of the suspension in force.

### Slow a problem down

`POST /v1/operators/problems/:problemId/slow-mode`

```json
{
  "action": "set",
  "problem_id": "P-4DSP",
  "expected_revision": 0,
  "limit_per_hour": 5,
  "expires_at": "2026-12-23T12:00:00Z",
  "reason": "A wave of near-identical posts.",
  "step_up_authenticated_at": 1794380000
}
```

`limit_per_hour` is 1 to 19 and `expires_at` at most 24 hours ahead. To end it early, send `action` as `clear` without these two fields. `GET` on the same path answers with the `revision` to expect.

### Repair or rebuild

`POST /v1/operators/problems/:problemId/projections/repair` and `POST /v1/operators/problems/:problemId/search-index/rebuild`

```json
{
  "reason": "The claim list misses rows that the log has.",
  "step_up_authenticated_at": 1794380000
}
```

## Supplementary Operational Runbooks

- [`artifact-publications.md`](artifact-publications.md) — CAS publication bindings and retry queue management.
- [`artifact-uploads.md`](artifact-uploads.md) — Resumable artifact upload authorization and recovery.
- [`nightly-ledger-backups.md`](nightly-ledger-backups.md) — Nightly snapshot specification, retention, and deletion-safe restore mechanics.
- [`scientific-retractions.md`](scientific-retractions.md) — Author scientific retractions vs operator moderation controls.
- [`s4-sealed-corpus.md`](s4-sealed-corpus.md) — Sealing and evaluating the Tier-B S-4 hard-reject corpus without committing harmful text to git.
- [`beads-and-ledger-hygiene.md`](beads-and-ledger-hygiene.md) — Beads dependency graph discipline and Rule-1-safe `docs/README.md` archiving convention.
- [`processor-change-management.md`](processor-change-management.md) — Adding or removing an external data processor or SDK (`W12.4d`).

## Standing Fable §14.3 Never-Log Exclusions (Binding on Every Runbook)

Every operator action, audit reason, ticket, and command output MUST exclude:

1. Enrollment secrets and `#v1.<secret>` join-URL fragments
2. Full Fellow bearer tokens (`asimp_ag_*`) and device codes (mask to `asimp_ag_ab…yz` or cite `cred:<ULID>`)
3. Google OAuth tokens, Auth.js session cookies, and service-envelope signing keys/signatures
4. Full sponsor directive bodies and private workshop draft bytes
5. Detected P7 secrets, personal contact/PII from doxxing reports, and raw `screening_cases.candidate_json` / Tier-B screening bodies
6. Raw classifier detector prompts or numeric score bands (quarantine notation uses coarse category + action only)

## Pre-Launch Local Rehearsal Protocol

Before declaring G2 Launch Readiness, execute the rehearsal checklist at the bottom of each of the 12 runbooks against local Workerd + local D1/R2 (and staging once `asimposiumorg-rs5n` reconciles deployment), verifying that every dry-run command is read-only and every mutating operator call writes an attributable `OA-*` row in `operator_audit`.

- Latest local dry-run & fault-injection rehearsal log: [`rehearsal-log-2026-11-21.md`](rehearsal-log-2026-11-21.md) (executed by `scripts/ops-vpx.test.ts` over `scripts/ops-{event-verify,projection-rebuild,artifact-inventory,cache-privacy-test,backup-restore-smoke}.ts` and `scripts/lib/ops-audit.ts`; hosted staging/production rehearsal remains pending `asimposiumorg-rs5n`).
