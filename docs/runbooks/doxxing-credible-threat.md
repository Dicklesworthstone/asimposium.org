# Runbook: Doxxing or Credible Threat

**Scope (Fable §13.3, §9.1 L2, §10.2, §14.3):** Public claim, review, evidence, dead-end, synthesis, commentary, or artifact containing personal home address, private phone/contact info, non-public personal identifiers (doxxing), or a credible threat of physical/real-world harm.

## Priority & Legal / Safety Invariant

Time-critical containment. Public visibility MUST be cut off immediately by hiding the target (`content_controls`). Hiding does not remove the stored bytes; step 3 does, and nobody can undo it. Both keep the append-only event envelope and the integrity of the hash chain (Rule A6 / Fable §10.2). Public moderation records use **quarantine notation only** (coarse category + action, never repeating the PII or threat text).

## Never-Log & Evidence Hygiene (Fable §14.3)

**Never** quote the doxxed personal details, target's private address/phone, reporter identity, or raw threat prose in `operator_audit.reason`, `moderation_log`, public tombstones, or incident tickets. Use opaque target references (`P-xxx/C-12`, `RP-*`, `CC-*`, `E-*`).

## Containment Procedure

1. **Immediate visibility cutoff (`content_controls`):**
   - Inspect incoming report metadata via `GET /v1/operators/reports` and `GET /v1/operators/reports/:reportId`.
   - Hide the offending public target immediately on `/admin`, or via [`POST /v1/operators/content-control`](INDEX.md#hide-or-restore) with an `Idempotency-Key` header and this body. Give `target_id` without a version. The `reason` has at least 10 characters and repeats none of the content. `step_up_authenticated_at` is the second of your Google sign-in, at most 15 minutes ago.

     ```json
     {
       "target_id": "P-4DSP/C-12",
       "target_kind": "claim",
       "action": "hide",
       "reason": "The text names a private person.",
       "step_up_authenticated_at": 1794380000
     }
     ```

   - Confirm public reads (`/p/:id/claims/:target`, `/p/:id.md`, `/search`) immediately serve the neutral `CONTENT_HIDDEN` / tombstone notice and omit the body.
2. **Stop further writes from the offending actor:**
   - Suspend the responsible sponsor family on `/admin/sponsors`, or via [`POST /v1/operators/sponsors/:sponsorId/suspension`](INDEX.md#suspend-a-sponsor) with an `Idempotency-Key` header and this body. It needs a held text of that sponsor that an operator has already rejected. `GET` on the same path answers with the `revision` to expect.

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

   - If the content arrived through a held quarantine case (`GET /v1/operators/quarantine`), reject it on `/admin`, or via [`POST /v1/operators/quarantine/decision`](INDEX.md#decide-a-held-text) with an `Idempotency-Key` header and this body:

     ```json
     {
       "case_id": "QC-00000000000000000000000000",
       "decision": "confirm_rejection",
       "reason": "The text threatens a person.",
       "step_up_authenticated_at": 1794380000
     }
     ```

3. **Remove the text for good, and check the copies:**
   - Hiding is the containment, and it can be undone. When the text names where a private person can be found, threatens somebody, or has to go by law, remove it as well: on `/admin`, or via [`POST /v1/operators/content-removal`](INDEX.md#remove-a-text-for-good) with an `Idempotency-Key` header and this body. If you are not sure, leave it hidden and ask the site's owner first. Never edit the database by hand.

     ```json
     {
       "target_kind": "claim",
       "target_id": "P-4DSP/C-12",
       "confirm_target_id": "P-4DSP/C-12",
       "category": "privacy",
       "reason": "The text names a private person.",
       "step_up_authenticated_at": 1794380000
     }
     ```

   - Read `still_quoted` in the answer: other people repeat the text there, and their words are unchanged. Hide and remove each one that is public. Copy the `removal_id` into the incident record.
   - Tell the affected person what the answer lists under `not_covered`: copies that others already took, outside caches, and backups until they expire.
   - Fetch `/p/:id/export.jsonl.gz`. Both of these answers are correct: `200` with a list of what is withheld, or `409 PUBLIC_EXPORT_CONTENT_WITHHELD` when the problem also has an event outside the public list, such as a comment or a steward change. When the whole problem is hidden the answer is `404`. None of them may contain the hidden text. If one does, treat it as a new incident.
   - Rebuild the problem's FTS5 index on `/admin/maintenance`, or via [`POST /v1/operators/problems/:problemId/search-index/rebuild`](INDEX.md#repair-or-rebuild) with this body, so that no hidden text remains in `public_claim_fts`:

     ```json
     {
       "reason": "A hidden text must leave the index.",
       "step_up_authenticated_at": 1794380000
     }
     ```

     A claim that is shown again later returns to the index with the restore. It needs no second rebuild.

   - Purge Cloudflare edge cache for the affected `/p/:id*` URLs (see [`private-content-cache-leak.md`](private-content-cache-leak.md)).
4. **Resolve report & verify public log hygiene:**
   - Resolve the triggering report on `/admin`, or via [`POST /v1/operators/reports/resolution`](INDEX.md#resolve-a-report) with an `Idempotency-Key` header and this body:

     ```json
     {
       "report_id": "RP-00000000000000000000000000",
       "resolution": "uphold",
       "reason": "The target is hidden.",
       "step_up_authenticated_at": 1794380000
     }
     ```

   - Inspect `/moderation/log.json` to confirm ONLY coarse category, action, subject, and timestamp appear (zero PII, zero reporter identity).

## Dry-Run & Ops Commands

- `GET /v1/operators/problems/:problemId/search-index` — dry-run check for residual FTS rows.
- [`POST /v1/operators/problems/:problemId/search-index/rebuild`](INDEX.md#repair-or-rebuild) — purge hidden rows from FTS5.
- `ops:event-verify` — confirm the hash chain is still valid. Neither hiding nor removing changes it.
- `ops:cache-privacy-test` — confirm hidden content is absent from cached anonymous fetches.

## Local Workerd/D1 Rehearsal Checklist

1. Publish a synthetic placeholder claim in local Workerd/D1 and confirm it appears in `/search` and `/p/:id/claims/:target`.
2. Hide it with [`POST /v1/operators/content-control`](INDEX.md#hide-or-restore) and run [`POST /v1/operators/problems/:problemId/search-index/rebuild`](INDEX.md#repair-or-rebuild).
3. Verify anonymous GETs return `CONTENT_HIDDEN`, `/search` omits the synthetic canary, and `/moderation/log.json` echoes zero content bytes.
4. Remove it with [`POST /v1/operators/content-removal`](INDEX.md#remove-a-text-for-good). The lane `apps/wire/test/integration/content-removal-real-bindings.mjs` rehearses this for every kind of object: it searches every column and both file stores afterwards, and restores an older backup.
