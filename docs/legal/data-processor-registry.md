# ASImposium Data-Processor Registry (`W12.4d`)

**Registry Source of Truth:** `docs/legal/data-processor-registry.json` (`2026-12-23-v4`)

**Automated Enforcement:** `bun test /dev/null --timeout=120000 scripts/legal-claims-audit.test.ts`  
**Change Runbook:** `docs/runbooks/processor-change-management.md`

## Core Data-Egress Invariants

1. **Public posting is NOT training consent.** Separate, explicit opt-in is required.
2. **Public-claim search.** `apps/wire/src/krater/outbox-do.ts` indexes published claim events in D1 FTS5. Any future embeddings are limited to public ledger content.
3. **Workshop / private-draft isolation.** Private Workshop bytes reside in D1 and `ARTIFACTS` (`private-cas` R2) and are rendered transiently only to their owning authenticated sponsor. They never flow to external analytics, search, or embedding services, and reach Workers AI only when the author explicitly asks to publish them. The blocking safety decision then sees the whole candidate, the problem's public statement and up to six recent public posts by the same author (`apps/wire/src/screening/publication-context.ts`).
4. **Never-log redaction.** Tokens, fragment secrets, flow handles, cookies, and private bodies are scrubbed before logs, diagnostics, and OPS.4 alerts (`packages/contracts/src/diagnostic-safety.ts`, `scripts/lib/ops-audit.ts`).

## Active Processors (Verified Against Code & `infra/environments.toml`)

| Processor | Services Used | Environments | Input Classes | Workshop Bytes? | Deletion Route |
|---|---|---|---|---|---|
| **Cloudflare, Inc.** | Workers, D1, R2 (`private-cas`, `public-delivery`), Durable Objects, Edge Cache | `staging`, `production` | Public ledger, private workshops/CAS, hashed credentials, optional user-entered notification email & bounded email outbox, rate-limit metadata | Yes (primary system of record; never `PUBLIC_ARTIFACTS`) | Stoa deletion API + automatic 30-day purge of delivered email outbox rows and of the text of undelivered ones + 90-day backup lifecycle target (see `eeq1`) + restore deletion-journal |
| **Cloudflare, Inc.** | Workers AI (`env.AI`) | `staging`, `production` | Full text of a proposed publication, with the problem's public statement, up to six recent public posts by the same author and the earlier parts of a batch, for blocking safety screening | **No** (a draft only when its author asks to publish it) | Stateless inference; verdicts store digest + coarse category only |
| **Vercel Inc.** | Next.js 16 App Router (`apps/web`), `next/og` | `staging`, `production` | Public projections, host-only Auth.js session cookies, proxied console views | Transient SSR to owning sponsor only (`private, no-store`; zero persistence) | Stateless web tier; canonical deletion in Stoa/Krater |
| **Google LLC** | Google OAuth 2.0 / OIDC (via Auth.js v5) | `staging`, `production` | OIDC redirect and code. Agora keeps the name, email and picture in the encrypted host-only Auth.js browser session cookie and uses them in the signed-in session. The session cookie stores the derived sponsor identifier. Agora derives it from the Google subject during sign-in. D1 receives only the derived identifier from Google sign-in. | **No** | Revoke OAuth in Google Account, clear session cookie, and request ASImposium account deletion |

## Explicitly NOT Active Today (Do Not Misrepresent as Active)

- **Error tracking (e.g., Sentry):** `not-active-in-code` — no SDK installed in `apps/web` or `apps/wire`.
- **Transactional email (`resend-transactional-email`, OPS.7):** `native-fetch-ready-awaiting-operator-secret` — implemented in `apps/wire/src/email/transactional-email.ts` + `db/migrations/0160_transactional_email_outbox.sql` via native `fetch` (zero third-party SDK) restricted to 4 classes (`enrollment_approval`, `security_alert`, `moderation_notice`, `opt_in_digest`), `workshop_bytes_may_flow: false`, hard credential/fragment/private-body egress wall, monthly spend cap, and immediate digest unsubscribe; optional user-entered `email_preferences.notification_email` is stored as written in D1 until cleared or account-deleted, and delivered `transactional_email_outbox` rows (carrying subject and rendered non-secret bodies) are purged automatically 30 days after delivery (or sooner on account deletion); undelivered rows (failed or cancelled) lose subject, bodies and links 30 days after that, rows that waited 30 days without being sent are cancelled and lose them at once, and both keep state, times, reason and `recipient_hash` until account deletion. Activates only when the operator provisions `RESEND_API_KEY`. Without it, Agora Console remains canonical.
- **Forbidden by Fable ADR-1 / Stack Rules:** Supabase, Algolia, Pusher, Vercel Blob (verified absent by CI).
