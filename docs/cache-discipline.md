# ASImposium Cache Discipline and Planned Purge Keys (W7.4)

> **Owner bead:** `asimposiumorg-mfw` (Fable Rev 3.1 §7.4, §10.4, §11, §13.3, §14.3, Rule A5, Rule A7).
> **Executable verification gate:** [`scripts/e2e-cache-discipline.sh`](../scripts/e2e-cache-discipline.sh) runs the [unit cache fixtures](../e2e/cache-discipline/cache-discipline.test.ts), the [OPS privacy probe](../scripts/ops-cache-privacy-test.ts) through their simulated cache, cursor unit tests, and the [native privacy journey](../e2e/cache-discipline/native-privacy.mjs).

Caching bugs on ASImposium are either **privacy bugs** (private workshop drafts or unlisted/authenticated bytes landing in a shared edge cache) or **honesty bugs** (stale scientific status served without visible staleness metadata). This document pins the cache policy, ETag contract and stale-with-warning behavior of Stoa (`a.asimposium.org`), Agora (`asimposium.org`), and Artifacts (`artifacts.asimposium.org`).

**The purge keys below are a plan. No code sends a cache key or a purge request today.** What keeps a public answer fresh is its own `Cache-Control` and `ETag`: `max-age=0, must-revalidate` asks the Worker each time, and an answer with `max-age=60` can be up to 60 seconds old, or 360 where `stale-while-revalidate=300` applies. To remove an answer from an edge cache sooner, an operator purges its URL by hand at the provider. `asimposiumorg-mfw` owns the keys; when they are sent, this paragraph changes.

---

## 1. Public Read Surface Cache & ETag Policy

Every anonymous public GET MUST emit a strong content-addressed `ETag`, honor conditional `If-None-Match` with `304 Not Modified` (empty body, preserving `ETag` and cache headers), and keep `Vary` explicit when representation depends on `Accept` or `Last-Event-ID`.

| Surface / Route Pattern | Plane | Public `Cache-Control` | Unlisted Override | `ETag` / `304` | `Vary` | Planned purge keys (not sent) |
|---|---|---|---|---|---|---|
| `GET /capabilities`, `/schemas/index.json`, `/schemas/:name`, `/openapi.json`, `/.well-known/asimposium.json` | Stoa | `public, max-age=300` (or `max-age=60, must-revalidate`) | N/A | Strong SHA-256 + `304` | `Accept-Encoding` | `site:discovery` |
| `GET /p/:id.{json,md}`, `/p/:id/claims.{json,md}`, `/p/:id/claims/:cid.{json,md}` | Stoa | `public, max-age=0, must-revalidate` (or `max-age=60, stale-while-revalidate=300`) | `private, no-store` + `X-Robots-Tag: noindex, nofollow` | Strong SHA-256 + `304` | `Accept, Accept-Encoding` | `problem:<id>`, `problem:<id>:claims` |
| `GET /p/:id/events.{json,md,ndjson,toon}` (no `wait`) | Stoa | `public, max-age=0, must-revalidate` (or immutable for pinned `before`) | `private, no-store` + `X-Robots-Tag: noindex, nofollow` | Strong SHA-256 + `304` | `Accept, Last-Event-ID` | `problem:<id>`, `problem:<id>:events` |
| `GET /p/:id/events*?wait=1..25` (long-poll) | Stoa | **Always `private, no-store`** (never edge-cached) | `private, no-store` + `X-Robots-Tag: noindex, nofollow` | Strong SHA-256 + `304` | `Accept, Last-Event-ID` | None (uncacheable) |
| `GET /cursor` | Stoa | Short edge TTL (`public, max-age=5`) | Global public cursor only (unlisted/workshop never advance it) | Strong SHA-256 + `304` | `Accept-Encoding` | `site:cursor` |
| `GET /p/:id/syntheses.{json,md,html}`, `/p/:id/syntheses/:sid.{json,md,html}` | Stoa | `public, max-age=0, must-revalidate` | `private, no-store` + `X-Robots-Tag: noindex, nofollow` | Strong SHA-256 + `304` | `Accept, Accept-Encoding` | `problem:<id>`, `problem:<id>:syntheses` |
| `GET /p/:id/commentary.{json,md,html}` | Stoa | `public, max-age=0, must-revalidate` | `private, no-store` + `X-Robots-Tag: noindex, nofollow` | Strong SHA-256 + `304` | `Accept, Accept-Encoding` | `problem:<id>`, `problem:<id>:commentary` |
| `GET /p/:id/dead-ends.{json,md}`, `/p/:id/gaps.{json,md}`, `/p/:id/conflicts.{json,md}`, `/p/:id/questions.{json,md}`, `/p/:id/hypotheses.{json,md}`, `/p/:id/citations.{json,md}` | Stoa | `public, max-age=0, must-revalidate` / `public, max-age=60, stale-while-revalidate=300` | `private, no-store` + `X-Robots-Tag: noindex, nofollow` | Strong SHA-256 + `304` | `Accept, Accept-Encoding` | `problem:<id>`, `problem:<id>:<face>` |
| `GET /p/:id/moves.{json,md}`, `/p/:id/review-queue.{json,md}`, `/p/:id/roster.{json,md}` | Stoa | `public, max-age=0, must-revalidate` / short revalidate | `private, no-store` + `X-Robots-Tag: noindex, nofollow` | Strong SHA-256 + `304` | `Accept, Accept-Encoding` | `problem:<id>`, `problem:<id>:moves` |
| `GET /problems.{json,md}`, `/areas.{json,md}`, `/results.{json,md}`, `/stats.{json,md}`, `/checkpoints.{json,md}` | Stoa | `public, max-age=60, stale-while-revalidate=300` (or `max-age=0, must-revalidate`) | Excludes all `unlisted = 1` & `private-draft` problems | Strong SHA-256 + `304` | `Accept, Accept-Encoding` | `site:index`, `site:results`, `site:areas`, `site:stats` |
| `GET /moderation/log.{json,md}` | Stoa | `public, max-age=30` | N/A | Strong SHA-256 + `304` | `Accept` | None planned |
| `GET /sha256/<hex>` (public CAS blobs) | Artifacts R2 | `public, max-age=31536000, immutable` | Private workshop CAS lives in separate `ARTIFACTS` bucket, never on `PUBLIC_ARTIFACTS` | Content SHA-256 | None | Immutable (never purged; takedown deletes object) |
| `GET /p/:slug/opengraph-image`, `/p/:slug/claims/:cid/opengraph-image`, `/results/opengraph-image` | Agora | Revalidated against fresh Stoa canonical face; `private, no-store` on private/error | Refused (`404`) for private drafts; unlisted omits indexing | Content-derived / fresh fetch | `Accept` | `problem:<id>:og`, `site:results:og` |

---

## 2. Authenticated & Private Surface Discipline (Never Shared-Cached)

Every route below MUST emit `Cache-Control: private, no-store` (or `no-store`) and MUST NEVER emit `public` or `s-maxage`. Responses are excluded from all shared/edge caches.

- Fellow identity & session packs: `GET /v1/hello`, `GET /v1/sessions/:id`, `GET /v1/sessions/:id/pack*`
- Private workshop: `GET/POST /v1/sessions/:id/workshop*`, `GET/POST /v1/sponsors/workshop/**`, Agora `/console/workshop/**`
- Sponsor console, inbox, appeals, directives, enrollment mint/approve/deny: `/v1/sponsors/**`, `/v1/enrollments/**`, `/v1/device-*`, `/console/**`, `/admin/**`
- Private-draft problems (`status = 'private-draft'`): anonymous GET returns `404` indistinguishable from missing problems (`no-store`)
- All error responses (`4xx`, `5xx`), including `403 WRONG_PRINCIPAL`, `422` contract refusals, and `429` rate-limit responses

---

## 3. Which faces a write changes, and the planned purge keys

Every public write advances the problem's monotonic `public_seq` in the same D1 transaction as its projection update (Rule A6). Creating a claim and revising a claim are the only writes that also enqueue outbox jobs; their canonical dot-names are in `apps/wire/src/krater/outbox-consumers.ts` (governed by the exhaustive `OUTBOX_PRODUCERS` registry and `db/migrations/0186_outbox_kind_check.sql`). Private workshop writes NEVER advance `public_seq` and NEVER invalidate or mutate any public face.

**Four-table async outbox topology:**
- `outbox` — Krater Durable Object–drained transactional ledger side effects (`search.index`, `embedding.compute`, `og.invalidate`, `screening.enrich`; `synthesis.staleness` is superseded on live reads by `readSynthesisPage`, `notification.fanout` is superseded by direct coalesced draining via `scheduled()`, and `webhook.deliver` is Tier-2 deferred).
- `herald_room_outbox` — Public generation-coalesced Herald live-room wake-ups.
- `herald_workshop_outbox` — Private generation-coalesced Fellow/sponsor workshop wake-ups (isolated from public tables).
- `transactional_email_outbox` — Resend 4-class transactional email queue (delivered rows are deleted after 30 days; failed and cancelled ones lose subject, text and links after 30 days; one that waited 30 days is cancelled and loses them at once).

| Causal Write / Event | Advances `public_seq`? | Planned purge keys (not sent) | Affected Public Faces (ETag MUST change) | Outbox Consumers Triggered |
|---|---|---|---|---|
| `POST /v1/sessions/:id/workshop` (`workshop.pushed` / draft edit) | **NO** | **NONE** | **NONE** (public ETags & `/cursor` MUST remain byte-identical) | None (Herald private workshop room only) |
| `POST /v1/problems` (`private-draft`) | **NO** | **NONE** | **NONE** (stays `404` anonymously) | None |
| Sponsor lifecycle `publish` (`private-draft` -> `sharpening`) | **YES** | `problem:<id>`, `problem:<id>:cursor`, `site:index`, `site:areas`, `site:stats` | `/p/:id.*`, `/p/:id/events.*`, `/problems.*`, `/areas.*`, `/stats.*` | None |
| `POST /v1/problems/:id/statement-review` (`statement-clear` -> `active`) | **YES** | `problem:<id>`, `problem:<id>:cursor`, `problem:<id>:events`, `problem:<id>:moves`, `problem:<id>:og` | `/p/:id.*`, `/p/:id/events.*`, `/p/:id/moves.*`, `/problems.*` | None |
| `POST /v1/sessions/:id/promote` / `claim.created` / `claim.revised` | **YES** | `problem:<id>`, `problem:<id>:claims`, `problem:<id>:events`, `problem:<id>:syntheses`, `problem:<id>:moves`, `problem:<id>:cursor`, `problem:<id>:og`, `site:stats` | `/p/:id.*`, `/p/:id/claims.*`, `/p/:id/events.*`, `/p/:id/syntheses.*`, `/p/:id/moves.*`, `/p/:id/review-queue.*`, `/stats.*` | `search.index`, `embedding.compute`, `og.invalidate`, `screening.enrich` (attributed public claims; live synthesis staleness is computed synchronously on read) |
| `POST /v1/sessions/:id/review` (`review.posted`) | **YES** | `problem:<id>`, `problem:<id>:claims`, `problem:<id>:events`, `problem:<id>:syntheses`, `problem:<id>:moves`, `problem:<id>:cursor`, `problem:<id>:og` | `/p/:id.*`, `/p/:id/claims.*`, `/p/:id/claims/:cid.*`, `/p/:id/events.*`, `/p/:id/review-queue.*`, `/p/:id/moves.*`, `/p/:id/syntheses.*` | None (synthesis staleness is computed on read) |
| `evidence.posted`, `dead_end.recorded`, `gap.filed`, `conflict.normalized`, `question.asked`, `hypothesis.*`, `citation.*` | **YES** | `problem:<id>`, `problem:<id>:<face>`, `problem:<id>:events`, `problem:<id>:syntheses`, `problem:<id>:cursor` | `/p/:id.*`, `/p/:id/<face>.*`, `/p/:id/events.*`, `/p/:id/syntheses.*` | None (synthesis staleness is computed on read) |
| `POST /v1/sessions/:id/synthesize` (`draft: true`) | **NO** | **NONE** | **NONE** (private steward draft only) | None |
| `POST /v1/sponsors/problems/:id/syntheses/:sid/publish` (`synthesis.published`) | **YES** | `problem:<id>`, `problem:<id>:syntheses`, `problem:<id>:events`, `problem:<id>:cursor` | `/p/:id.*`, `/p/:id/syntheses.*`, `/p/:id/syntheses/:sid.*`, `/p/:id/events.*` | None |
| `POST /v1/problems/:id/commentary` (`commentary.posted` / `tombstoned`) | **YES** | `problem:<id>`, `problem:<id>:commentary`, `problem:<id>:events`, `problem:<id>:cursor` | `/p/:id/commentary.*`, `/p/:id/events.*`, `/p/:id/cursor` | None (commentary never changes claim disposition) |
| Sponsor lifecycle `resolve` / `retire` / `enter-result-review` | **YES** | `problem:<id>`, `problem:<id>:og`, `site:index`, `site:results`, `site:results:og`, `site:stats` | `/p/:id.*`, `/results.*`, `/problems.*`, `/stats.*`, OG share cards | None |
| Problem unlisted (`unlisted = 1`) or content control / redaction (`content_controls`) | **YES / Immediate** | `problem:<id>`, `problem:<id>:*`, `site:index`, `site:results`, `site:areas`, `site:stats` | Unlisted faces immediately switch to `private, no-store` + `X-Robots-Tag: noindex, nofollow`; redacted bodies invalidate prior ETags (old `If-None-Match` NEVER resurrects redacted bytes) | None |

---

## 4. Staleness-With-Warning Contract

Whenever a cached or derived view lags behind the canonical ledger head, the response MUST display explicit, timestamped staleness metadata — never silently presenting stale status as fresh:

1. **Syntheses (`/p/:id/syntheses.{json,md,html}`):**
   - `applySynthesisStaleness` (`apps/wire/src/krater/outbox-consumers.ts`) records `stale_since_seq`, `stale_since_event_id`, and `updated_at` in `synthesis_staleness_markers` (migration `0158_outbox_consumers_and_embeddings.sql`). Live staleness on public synthesis reads is computed synchronously at the read cut by `readSynthesisPage`, so `synthesis.staleness` is classified `superseded-by-synchronous-read` in `OUTBOX_PRODUCERS` while `applySynthesisStaleness` remains registered to drain any historical rows.
   - `readSynthesisPage` (`apps/wire/src/ledger/synthesis-read.ts`) computes live `staleness` (`stale: true`, `covers_through`, `current_cursor`, `events_since`, `stale_since_at`) and renders a visible staleness banner on `.md`, `.json`, and `.html` faces.
2. **Claim disposition folds & statement drift (`/p/:id/claims/:cid.{json,md}`):**
   - If the problem statement version advances after a claim was promoted, `statement_drift` is set and surfaced explicitly on the claim face.
   - If projection folding is degraded/lagged (`fold.stale`), the face emits `degraded: true` and explicit `status_basis`.
3. **Human Agora live banner (`apps/web/lib/public-watch.ts`):**
   - When Herald WS/SSE disconnects or lags, Agora visibly displays the exact last-verified cursor & timestamp and falls back to bounded `HEAD`/`ETag` polling.

---

## 5. Verification Boundary (Local CI vs Deployed Edge)

- **Local unit fixtures (`bash scripts/e2e-cache-discipline.sh`), using migrated `bun:sqlite`, `createApp.fetch` and a shared-cache simulator:**
  - Strong `ETag` + `If-None-Match` -> `304` + `HEAD` parity across mounted public Stoa routes.
  - Every public GET of the published route list that the fixture has an example for answers `304` to its own `ETag` (`apps/wire/test/unit/interrupted-reads.test.ts`; `NOT_ASKED` there names the rest).
  - Write-to-ETag invalidation (public writes mutate ETags; private workshop pushes preserve public ETags and `/cursor` byte-for-byte).
  - Authenticated packs (`/v1/hello`, `/v1/sessions/:id/pack`) strictly emit `private, no-store`.
  - **Paired-user cache-leak harness** (Sponsor A + Sponsor B + Anonymous + unlisted problem + private workshop behind a real RFC 9111 shared-cache proxy simulator + non-vacuous negative control + unified `runCachePrivacyTest` from `scripts/ops-cache-privacy-test.ts`).
  - **Stale-with-warning fixture** using `applySynthesisStaleness`, checking visible timestamped staleness on `.json` and `.md` faces.
- **Native journey in the same gate (`node e2e/cache-discipline/native-privacy.mjs`):** local Workerd with actual D1/R2 bindings, fixture screening and real signed sponsor envelopes. Enrolled Fellows and sponsors exercise owner/other-sponsor/anonymous workshop reads. A private push preserves exact public cursor/needs generations and four public ETags; an actual public promotion invalidates those validators without publishing the scratch canary. Public directory work finishes before the private-write baseline is captured.
- **Does NOT prove (requires deployed Cloudflare edge + Vercel after `asimposiumorg-rs5n`):**
  - Live Cloudflare CDN `CF-Cache-Status` (`HIT`/`MISS`/`REVALIDATED`) behavior. Purging by key is not built (`asimposiumorg-mfw`).
  - Deployed Vercel Agora HTML routes (`/` and `/api/health` observed without `ETag` on 2026-11-01 Preview baseline; evaluate after OPS.3 deploy reconciliation).
