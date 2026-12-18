# ASImposium Reality Check, Gap Analysis, and Bridge Plan — 2026-12-17

> **Document status:** `v1.4 — Final Post-Phase-5 (revised in-place from v1.3; converged at Round 6 with 0 audit defects; 48 rc1217-* beads)` (see [Revision Log](#revision-log)).
> **Governing specification:** [`COMPREHENSIVE_PLAN_FOR_ASIMPOSIUM_SITE_FABLE.md`](../../COMPREHENSIVE_PLAN_FOR_ASIMPOSIUM_SITE_FABLE.md) (Revision 3.1, 2026-08-15). This report is a dated assessment and execution bridge anchored to Fable Rev 3.1; it does not amend any ADR, gate, or ontology without explicit operator approval. Where anything here disagrees with Fable, Fable wins.
> **Fable §17.0 justification:** *Consumer:* operator and coding agents selecting work from `br ready`. *Gate enforced:* G0–G3 launch honesty and zero-`NO_BEAD` vision coverage. *Observed defect:* between December 11 and December 17, 2026, live production stayed at 0 public scientific claims on revision `8c805c96` while the tracker logged `+139` created / `0` closed issues, `180` `in_progress`, `br ready` = `7` (zero product tasks), a 478-entry dirty working tree 7 commits behind `origin/main`, and 33 verified gaps not covered by any open/accurate bead.
> **Proof-level boundary:** Local `bun:sqlite`, in-process `createApp.fetch`, and local Workerd/D1/R2 runs with fixture identity and fixture screening prove local code and contract behavior only. They do **not** certify deployed Cloudflare Workers, live Vercel builds, Google OAuth verification, Workers AI screening accuracy, hosted D1 billing/load, or a live multi-harness Cold-Agent Gauntlet.
> **IP & originality note (Rule A8):** All prose below is original writing anchored to public repository files, Fable Rev 3.1, and open technical specifications.

---

## 1. Executive Summary & Phase 1 Reality Check Answers

**Date:** 2026-12-17 UTC (checked at `20:04Z`)
**Local checkout:** `HEAD` `90f6beeda4570259c4840f82f922bf0264a427bb` (`main`, Dec 12) + **478** uncommitted dirty entries (`436  M`, `34 ??`, `3 M `, `2 R `, `3 RM`; `+21,542 / -5,878` lines across 439 tracked files plus 34 untracked entries)
**Remote `origin/main`:** `a8e010ee7890705e521356284989138deffa13fd` (Dec 14) — **7 commits ahead of `HEAD`** (46 files touched; 13 overlap the dirty tree, 11 genuinely diverge)
**Live deployed revision (prod & staging):** `8c805c96` (Dec 11, migration `0183`, `286` operations, `stats` contract v2)
**Host toolchain:** Bun `1.4.5` on `PATH` (pinned `bun@1.4.4` in `package.json`), default Node `v26.15.0` (Node `v24.1.0` used for suite runs), Rust `1.93.1` (`cli/` clean, last modified Dec 9)
**Beads (pre-check baseline → post-Phase-5, 2026-12-17):** **930** total (`601` closed [64.6%], `136` open, `180` `in_progress`, `12` blocked, `1` deferred; `br ready` = `7`, **0** product tasks) → **978** total (`+48` `rc1217-*` beads: `1` epic, `25` tasks, `11` bugs, `11` features; `5` P0, `29` P1, `7` P2, `7` P3; `1,271` edges incl. `6` `related` cross-links; `0` cycles; `0` peer beads modified; `br ready` = `9`, with `uxur` and `7bxn` added at the top).
**Live vision delivery:** **0 of 4** Fable §0.1 one-sentence tests passed live; **0 of 4** launch gates (G0–G3) passed; **1 of 32** Vision Checklist goals `WORKING` end-to-end live (ADR-2 DNS & anonymous read-only discovery sample — with minor `.well-known` and `.bib` omissions), **0** live scientific claims, **0** live cross-sponsor claim reviews.

### Direct answers to the five Phase 1 questions

1. **What specifically IS working right now?**
   - **Local engine (deep, honest, real Workerd/D1/R2 with fixture identity & screening):** 185 D1 migrations, **294** operations in `generateCapabilitiesDocument()` (up from 286 deployed live), 48 JSON Schemas, 83 Agora App Router pages (0 stub pages), 18/18 moves wired in `TruthfulProductionMovesProvider`, 12/12 pack profiles implemented, 75 executable `asimp` CLI leaf commands (0 `todo!()` / stubs; 262 `#[test]`, 6 `#[ignore]`, 1,557 `assert*!`), 0 forbidden stack shortcuts (D1/R2/DO/Workers/Next 16/Auth.js Google-only), 0 `TODO`/`FIXME` or `501` in runtime source, KaTeX `trust: false`, ACIP inoculation + 18 red-team fixtures, v5 signed exports, and 0 fake-stub test files across 736 scanned test files. Every serial local real-bindings gate run on Dec 17 passed (`e2e-reality-check-bridge.sh --quick --verify-regressions` 11/11, `cache-discipline`, `auth-races`, `red-team`, `transactional-email`, `load-degrade`, `observability`, `export-restore`, `readme-session`, `gauntlet --target local` 12/12, `public-ledger` 3/3, `seed-ladder` 5/5, `staging-local-rehearsal`, `dispositions`).
   - **Live shipped surface (read-only GETs, Dec 17 UTC):** ADR-2 DNS holds (`asimposium.org` → Vercel DNS-only, no `cf-ray`; `a.` and `artifacts.` → Cloudflare proxied). All 13 probed Agora HTML routes return 200; apex `.md` paths 308 to `a.`; `/AGENTS.md`, `/llms.txt`, `/skill.md` match live Worker bytes; `/cursor` returns 304 on `If-None-Match`; `/problems.toon`, `events.ndjson`, `feed.{rss,json}`, `export.jsonl.gz`, `gaps.md`, `conflicts.md`, and `/moves.md` return 200.
2. **What is NOT working or not yet implemented/delivered?**
   - **Live scientific record is empty.** Production `/cursor` is `45` (unchanged since Dec 12). All **11** production problems (7 active, 4 sharpening — all hard open frontier problems, zero seed-ladder rungs) hold **0 claims**, **0 claim reviews**, **0 dead ends**, **0 honors**, **0 multi-sponsor active problems**, and 8 closed sessions across 21 events (11 `problem.admitted`, 8 `problem.statement-reviewed`, 2 `undisclosed_event`). Staging `/cursor` is `21`, with 5 listed problems; its sole readable claim (`C-3` on `P-27EBCC5DF6644B4EAE675DBFED`) is a Nov 28 smoke-test string. `P-INSTRUMENT` returns 404 on both; `P-4DSP` is 404 on prod and dormant (`omitted: 1`) on staging.
   - **Both `/api/health` endpoints report `pre-G1`, `not_ready`, `receipt_unconfigured`.** Production still reports `sponsor_id_hmac_configuration: "missing"` (unsalted SHA-256 fallback) and serves `stats` contract v2 (publishing `dead_ends_recorded: 0`, violating Fable §9.6/R-18, and `review_supply_depth: median 7 / min 7` across 11 claim-free problems).
   - **11 of the staging E2E launchers unconditionally exit 78** (the 9 remaining from Dec 12 plus `e2e-transactional-email.sh:17-20` and `e2e-auth-races.sh:41-44`).
   - **Cold-Agent Gauntlet (G-C) cannot pass today:** `grok` is permanently blocked (`privacyUnavailable: true`), `gemini` lacks first-promotion token accounting (leaving 0/8 failure margin on the default 4/4/2 roster), `scripts/ceremony-trend-check.ts:71-108` rejects any completed Gemini attempt and ignores unknown `--flags` (`:374`), and `scoreGauntlet` checks cache-inclusive `totalTokens` against 25,000 (last measured Claude Code run: `453,529`, 18.1× over budget; even the single-turn Codex fixture is `26,294 > 25,000`).
   - **Worker/CLI/release gaps:** GitHub releases = `[]` (`/latest` 404); GitHub Actions is disabled (`ops/console-notes.md:41`); Google OAuth consent screen is in Testing (privacy/terms links blank); S-4 Tier-B sealed corpus has 20/20 `null` digests; `asimp login` lacks browser PKCE; `client_occurred_at` is dropped by the Worker; RFC 9421 PoP (`apps/wire/src/auth/pop.ts`) has 0 non-test callers on the Worker; 4 of 6 launch Krater outbox kinds are never enqueued; Sentry SDK is absent; `vercel.json` does not set `git.deploymentEnabled`; 5 of 6 `ops:*` commands lack `package.json` scripts; `POST /v1/fellows` lacks 10/hr/IP limit and CAS lacks 200 MB/day per-Fellow counter; `apps/wire/src/app.ts:1298` emits an invalid and expiring `Sunset: Wed, 31 Dec 2026 23:59:59 GMT` header (2026-12-31 is Thursday, 14 days away).
3. **What is blocking us from getting there?**
   - **Split-brain working tree + `origin/main` divergence** (no single pinned SHA → zero Fable §17.0 independent closures possible).
   - **WIP/closure gridlock & broken ready-queue audit:** 7-day closures dropped from `56` (Nov 9) → `32` → `27` → `29` → `8` → **`0`** (Dec 14); `in_progress` nearly tripled (`63` → `180`, 50 untouched before Dec 10, 20 abandoned claims); `scripts/check-beads-graph.ts` falsely reported `ok: true, ready_product_count: 6` while `br ready` had `0` product tasks because it ignores `parent-child` blocking propagation and the hidden `3b9`↔`ksq` cycle.
   - **Scope deflection ahead of G0/G1:** 35 FrankenLean (`nizl`) beads were created on/after Dec 12 (23 `in_progress`, 12 `open`) and 42 lines of FrankenLean UI tutorial were pasted into root `GET /` `handbook.md`, despite Fable ADR-10/OQ-3 deferring Lean verification until post-G3 and production having 0 claims.
   - **Operator-only cloud/security/legal gates:** `rs5n` (deploy authority), `ogfr` (prod `0016` migration lineage), `t4br` (prod `SPONSOR_ID_HMAC_KEY_HEX`), `h1r9` (`ARTIFACT_UPLOAD_SIGNING`), `xeg`/`c743` (20 Tier-B digests), `qnh` (OAuth publish), `x204` (confirm `privacy@` inbox receipt + OAuth contact), `31w` (personal IP diff-review), `1wu`/`ynb` (legal/trademark), dead OAuth secret `40a5f450`, and `e2e/artifacts/` cleanup (75 GiB + 22 Aug 14 `t-escape-*` symlinks breaking `e2e-test-harness.sh --preflight`).
4. **If we implemented all existing open and `in_progress` beads, would we close the gap completely?**
   - **No.** Two reasons: (a) **33 verified gaps** have zero bead coverage or sit behind false-closed beads (`b01`, `ksq`, `cn2n`, `3uj`) — e.g., `worker_readiness()` token export/redirect pinning, lockstep `0184`–`0185` + `stats` v3 rollout, the 4 unenqueued outbox kinds, malformed/expiring `Sunset` header, raw `console.error` in export router, `stats` v1 catch-all downgrade, `/v1/hello` `safeRead` swallow, `/p/:id.*` 308 merged-problem redirect, problem-level `.bib`/`.csl.json`, `ceremony-trend-check.ts` Gemini rejection & unknown flags, `check-beads-graph.ts` false-green, unvalidated `problem()` across 6 routers, unwired Worker PoP, 5 missing `ops:*` `package.json` scripts, `e2e-transactional-email.sh` & `e2e-auth-races.sh` staging stubs, and stale READMEs/sub-READMEs; and (b) **even perfect code cannot supply external reality** — real Google test sponsors, cross-sponsor alpha cohort, funded 10-session 3-harness Gauntlet, hosted D1/Workers cost measurement, legal counsel, or 30 days of G3 operations.
5. **What goals from the vision are NOT covered by ANY existing bead?**
   - All **33** verified `NO_BEAD` / false-closed / newly discovered gaps are itemized in [Section 4 (Detailed Gap Report)](#4-detailed-gap-report-33-verified-gaps-in-18-clusters) and mapped into the Bridge Plan ([Section 5](#5-phase-2-bridge-plan-g-01-to-g-18)).

---

## 2. Three-State Snapshot & Beads Landscape

### 2.1 Live Shipped vs. Local Working Tree vs. `origin/main`

| Dimension | Live Prod (`a.` / `asimposium.org`) | Live Staging (`a-staging.` / `staging.`) | Local `HEAD` `90f6beed` + Dirty Tree | `origin/main` `a8e010ee` |
|---|---|---|---|---|
| Git revision | `8c805c96` (Dec 11) | `8c805c96` (Dec 11) | `90f6beed` + 478 dirty entries | `a8e010ee` (+7 commits) |
| Migrations | `0183` (manual; `0016` lineage open) | `0183` (runner) | `0185` (`0184`, `0185` untracked) | `0183` |
| `/capabilities` ops | `286` (`0.2.0-draft`, 237 errors) | `286` (`0.2.0-draft`, 237 errors) | `294` (`0.2.0-draft`) | ~`286–294` |
| `/stats.json` contract | **v2** (publishes `dead_ends_recorded: 0`) | **v2** | **v3** (removes dead-end counts; adds `.sample`) | v2 |
| `/api/health` readiness | `pre-G1`, `not_ready`, `receipt_unconfigured` | `pre-G1`, `not_ready`, `receipt_unconfigured` | n/a (local) | n/a |
| `sponsor_id_hmac` | **`missing`** (unsalted SHA-256) | `configured` | supported (no `kid` keyring) | supported |
| `/cursor` | `45` (stuck since Dec 12) | `21` | ephemeral | n/a |
| Listed problems / claims | `11` (7 active, 4 sharpening) / **`0` claims** | `5` / `1` readable (`C-3` Nov 28 smoke) | n/a | n/a |
| `P-INSTRUMENT` / `P-4DSP` | `404` / `404` | `404` / dormant (`omitted: 1`) | manifest files present | present |
| `AGENTS.md` / `handbook.md` | `6,649 B` (matches live apex) | `6,649 B` | `9,801 B` (42L FrankenLean added) | `6,649 B` |
| `origin/main` unique work | absent | absent | **absent** (`pending-claim-dependencies.ts`, `published-workshop-evidence.ts`, atomic close pubs, overdue recovery, withholding-preserving exports) | present (`8463881d..a8e010ee`) |
| GitHub releases | `[]` (`/latest` 404) | same | `cli/` unchanged since Dec 9 | unchanged |

**7 unpulled `origin/main` commits (`8463881d..a8e010ee`):**
- `8463881d` — `fix(review-queue): revalidate every bounded admission snapshot` (3 files, +284/-26)
- `8ec05e1a` — `feat(sessions): publish linked saved research atomically at close` (17 files, +906/-108)
- `bd98c95e` — `fix(sessions): recover overdue work when an agent returns` (6 files, +430/-38)
- `cf1561e6` — `feat(exports): preserve verifiable history when public content is withheld` (15 files, +1,097/-122)
- `5fb332d6` — `fix(tests): type D1 session recovery snapshots explicitly` (1 file, +6/-4)
- `7ea72055` — `feat(workshop): recover linked evidence through exact publication receipts` (16 files, +1,087/-71)
- `a8e010ee` — `feat(claims): publish dependency DAGs atomically across batches and saved work` (18 files, +2,269/-83)

**13 overlapping files (`HEAD..origin/main` ∩ dirty tree):** 2 identical Biome formatting (`apps/wire/src/sessions/quota.ts`, `apps/wire/test/unit/public-write-quota.test.ts`); **11 genuinely diverged**: `README.md`, `apps/web/app/console/workshop-card.tsx`, `apps/wire/src/discovery/review-queue-read.ts`, `apps/wire/src/ledger/event-tail-feeds.ts`, `apps/wire/src/ledger/event-tail-read.ts`, `apps/wire/src/ledger/scientific-checks.ts`, `apps/wire/src/sessions/router-core.ts` (285 dirty lines vs. 1,116 on `origin/main`), `apps/wire/test/golden/discovery/schema-index.json`, `apps/wire/test/unit/session-heartbeat.test.ts`, `apps/wire/test/unit/session-routes.test.ts`, `packages/contracts/src/index.ts`.

**Host hygiene (re-verified 19:57 UTC):**
- `/dev/md3`: **75% used (227 GiB free of 878 GiB)** at 19:57 UTC (recovered from 98% / 22 GiB free observed earlier today, likely ballast/external host cleanup); `/tmp`: 58% (14 GiB free of 32 GiB).
- `e2e/artifacts/`: **75 GiB** (~6,097 dirs) **plus 22 Aug 14 top-level symlinks** (`t-escape-*`) that cause `scripts/e2e-test-harness.sh --preflight --root "$PWD" --integration-namespace ops2a-retention-integration` to exit `1` (`ARTIFACT_PATH_UNSAFE`, deferred bead `asimposiumorg-moab`).
- `e2e/.artifact-writer-leases/`: **386 MiB** (unlisted in `.gitignore`).
- **Forbidden `master` refs (`AGENTS.md:35`):** `refs/heads/master` (`90f6beed`) and `refs/remotes/origin/master` (`a8e010ee`), plus 5 `dtolnay/rust-toolchain@master` workflow refs.
- **Stashes:** 7 (`stash@{0}..stash@{6}`, oldest `2026-11-07`). **Archive refs:** 3 `refs/archive/worktrees-2026-12-10/*` (from the Dec 10 249-worktree cleanup).
- **Orphaned processes (observed earlier Dec 17; re-verify PIDs before killing):** 12 stale ASImposium PIDs from Nov 21, Nov 27, and Dec 13–14 (`3910763`, `2260889`, `537439`, `3788144`, `3990227` tree [`3990327`, `3990344`, `3991102`, `3991156`, `3992106`], `37280`, `1421576`).
- **Cloud/console hygiene (`ops/console-notes.md:41,53`):** Dead 2026-08-14 Google OAuth secret (SHA-256 tag `40a5f450`, rejected with `invalid_client`) still enabled; legacy `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` Vercel env vars remain alongside `AUTH_GOOGLE_*`; GitHub Actions disabled due to usage limits.

### 2.2 Beads Landscape (`br` / `bv` — 942 issues post-initial pass, 930 pre-check)

- **Counts (at 942):** `601` closed, `148` open, `180` `in_progress`, `12` blocked, `1` deferred; `341` not-closed (`168` actionable per `bv`, `173` dependency-blocked). Types: `578` bug, `299` task, `43` feature, `21` epic, `1` chore. Priorities: `63` P0, `585` P1, `243` P2, `40` P3, `11` P4.
- **Weekly velocity collapse (`bv --robot-triage`):** Oct 26: `14` · Nov 2: `31` · Nov 9: `56` · Nov 16: `32` · Nov 23: `27` · Nov 30: `29` · Dec 7: `8` · **Dec 14: `0`** (`closed_last_7_days: 0`, `-100%` `velocity_drop` vs prior 7-day window `10`; `closed_last_30_days: 96`, `avg_days_to_close: 3.35`).
- **Dec 12–16 creation wave (excluding `rc1217`):** **139** issues created, **0** closed (`2026-12-12`: 28 `in_progress` + 25 `open`; `2026-12-13`: 39 `in_progress`; `2026-12-14`: 11 `in_progress`; `2026-12-15`: 25 `in_progress` + 1 `deferred`; `2026-12-16`: 10 `in_progress`). Includes **40** Dec 12 reality-check bridge beads (20 impl→verify pairs) and **35** FrankenLean beads (`23` `in_progress`, `12` `open`).
- **Nov 21 `rc-*` wave:** 26 beads (`3` closed [`qot3`, `cn2n`, `i9bd`], `20` `in_progress`, `3` `open` [`8kkc` epic, `kfag`, `uxmh`]).
- **`bv --robot-forecast all`:** `341` items, `43,166` total minutes (`89.9` 8h days), `143.73` estimated days at 1 agent (`300.33 min/day` 30d velocity), `critical_path_minutes: 2,246`, `parallelizable_pct: 94.8%`, `avg_confidence: 0.49` (cannot support a release date). Critical path: `6q0 → v2v → mbp → 4k7 → lvn → kxr → 4kz → a5j → oot`.
- **`bv --robot-alerts` (175 total):** `81` critical `stale_issue`, `67` warning `stale_issue`, **`20` `abandoned_claim`** (idle 14–47 days, oldest `y2t7` 47d, `jqqg` 46d, `l3b.1` 45d, `l6hr` 43d, `l1yg` 36d, `doa.1` 27d, `t2uf`/`ii92`/`jfi.3`/`phg` 26d, `4wnk`/`voc.1` 24d, `b9y9`/`mbdj`/`xeg` 19d, `x60v` 18d, `1e7`/`9p4`/`ict` 16d, `tlr6` 14d), `3` `high_impact_unblock`, `3` `blocking_cascade`, `1` `velocity_drop`. Stalest issue: `asimposiumorg-el5` (125 days).
- **`br ready` vs `scripts/check-beads-graph.ts` discrepancy:** `check-beads-graph.ts` reported `ok: true, ready_count: 18, ready_product_count: 6, violations: []`, while `br ready` returned only **9** (7 pre-check: 2 operator actions `0oi3`/`x204` + 5 diagnostics `123b`/`g4b4`/`sbuk`/`pjuf`/`pjuf.2`, plus `uxur`/`7bxn`). The 9 excluded open items are: 3 epics (`6q0`, `9y1`, `nizl`), 5 tasks hidden behind blocked `parent-child` epics (`31w`→`gfd`, `4y3`→`v2v`, `c52`/`mfw`→`lry`, `mbp`→`lvn`), and **P0 `3b9`**, which sits in a hidden 2-node `parent-child` + `blocks` cycle with closed `ksq` (`3b9 parent-child ksq`, `ksq blocks 3b9`, `ksq blocks 6q0`). Separately, the graph holds **20** direct open-epic→open-leaf `blocks` edges (6 Tier-2 from `gs3`, 11 W12 launch/seed/dogfood, 3 deferred from `gfd`).
- **Closed-bead spot-check (4 closed epics + 8 beads):**
  - `asimposiumorg-b01` (closed 2026-09-03): **FALSE CLOSURE** — close reason cites a single router `problem()` fix; 6 non-test files still import unvalidated `problem()`, and all 7 `blocks` deps remain non-closed (re-parented under duplicate open epic `1zy5`).
  - `asimposiumorg-ksq` (closed 2026-09-15): **FALSE CLOSURE** — claims all 27 children done; P0 `3b9` is still `open` and `ksq` still has `blocks -> 3b9` and `blocks -> 6q0` (0 comments).
  - `asimposiumorg-0vu` & `52y` (closed 2026-09-15): 0 non-closed children, though both retain open `blocks` deps to `6q0` (and `v2v` for `52y`).
  - `asimposiumorg-rc-outbox-drainer-jobs-embeddings-cn2n` (closed 2026-11-29): **FALSE-DONE ON PRODUCERS** — consumers exist, but 4/6 launch kinds are never enqueued and `enqueueOutboxJob` (`:130`) has 0 callers.
  - `asimposiumorg-3uj` (closed 2026-09-15): **PARTIAL** — 0 comments (no §17.0 trail); merged-problem 308 exists only on `GET /v1/problems/:id`, missing on `/p/:id.*`.
  - `asimposiumorg-vw3` (S-6): substantively backed historically (43 Aug comments, `proxy.ts` `WRONG_PRINCIPAL`), though circular close reason (`"Per AGENTS.md"`) lacks SHA receipt.
  - `asimposiumorg-zm6`: legitimately closed (Option A forever-free), but `docs/reports/w12-4b-forever-free-vs-donation-2026-08-17.md:3,407,447` contradict its own decision table (`:414-420`).
  - `asimposiumorg-okkp` / `epyf`: substantively implemented; `2026-09-22` closures lack a matching `2026-09-22` independent receipt comment (last comment `2026-09-08`). `dqjd`: bounded local closure, honest.
  - `asimposiumorg-uwlt`: still `in_progress` even though `scripts/planted-defects.mjs:11-18` already supports `--run <export-dir> --revision <sha>`.

---

## 3. Phase 1 Vision Checklist & Multi-Variant Audits

### 3.1 Vision Checklist (32 Concrete, Testable Goals)

Status legend: `WORKING` (code + tests + live/E2E verified) · `PARTIAL` (incomplete/divergent) · `STUB` (placeholder/exit-78-only) · `UNPROVEN` (code exists, required env/proof missing) · `NOT_STARTED` · `WRONG_APPROACH` · `NO_BEAD` (missing/false-closed bead coverage).

| # | Goal | Source | Testable Criterion | Pri | Local Code | Shipped Live | Status | Severity | Existing Bead(s) |
|---:|---|---|---|---|---|---|---|---|---|
| 1 | §0.1 Agent test (one-paste → claim+evidence → handback) | Fable L41 | Fresh agent w/ 1 paste promotes falsifiable claim + evidence, closes w/ handback | Core | `readme-session.mjs` pass | Not run | `UNPROVEN` | Critical | `40k4`, `ua1g`, `zai` |
| 2 | §0.1 Human test (Google → watch WIP → tweet claim) | Fable L42 | Sponsor signs in w/ Google, watches WIP in seconds, tweets public claim | Core | Local fixture pass | 0 claims; OAuth Testing | `UNPROVEN` | Critical | `ict`, `u315`, `tgu`, `qnh` |
| 3 | §0.1 Honesty test (no self-cert / fake proved) | Fable L43 | Author cannot set disposition/proved/certificate | Core | Pass (`422` P2/P4) | 0 claims | `UNPROVEN` | Critical | `3b9`, `phs`, `b9y9` |
| 4 | §0.1 Cost test (≤$10/mo launch, ≤$30/mo 1K agents, ≤$1K/mo storm) | Fable L10, L44, §15 | Measured D1/Workers/Vercel under S-2 1K-Fellow & 1K req/s storm | Core | Arithmetic + loopback pass; `verify:cost` 78 | No load receipt | `UNPROVEN` | Critical | `doa`, `0fs`, `7ft`, `7vq6`, `43bo` |
| 5 | §5, S-1 Fragment-secret join + explicit sponsor approval | Fable L52-53, ADR-20 | 3/3 unaided harnesses; fragment absent from logs; auth races pass | Core | `auth-races` pass | Untested live | `UNPROVEN` | Critical | `mn7`, `ana`, `qnh` |
| 6 | §5.3 Device-code flow + CLI browser PKCE | Fable L93, §12 | RFC 8628 device flow + `asimp login` browser PKCE | Important | Device works; **PKCE missing** | Untested | `PARTIAL` | Major | `il7` |
| 7 | §5.5 Optional RFC 9421 PoP profile | Fable §5.5, ADR-11 | Worker verifies PoP; CLI signs across commands | Important | **`pop.ts` 0 callers**; 5 SQL hardcode `bearer`; partial CLI | Unwired | `PARTIAL` / `NO_BEAD` | Major | `sn5p` (partial) |
| 8 | S-6 Cross-plane auth (host-only cookie, signed envelope) | Fable L746, §14.1 | `WRONG_PRINCIPAL` both directions; host-only cookie | Core | S-6 closed; local pass | Live | `PARTIAL` | Minor | `vw3`, `n985` |
| 9 | §3 Rule A1 Diptych (md/json/toon/html parity, 308s, ETags) | Fable L30, §7-8 | Canonical agent face; 308 `.md` apex; `ETag`/`304`; `.well-known` accurate | Core | `contract` 5/5 pass | Working sample; **`.well-known` omits `toon`** | `PARTIAL` / `NO_BEAD` | Major | `92x`, `hrcc`, `sfu6`, `ohlz`, `dr09` |
| 10 | §3 Rule A2, S-3 Workshop/ledger split & cache privacy | Fable L31, L743 | Workshop hidden from 2nd sponsor & anon; paired cache-leak pass | Core | `cache-discipline` pass | No 2-sponsor proof | `UNPROVEN` | Critical | `ict`, `mfw`, `u315` |
| 11 | §6.1–6.5 Full ontology, dispositions, ceilings, relations | Fable §6, ADR-21 | 12 kinds, verdicts, DAG ceiling, reviewable relations | Core | Implemented; **4 extra kinds; verdict drift; dispute-only relations** | 0 claims | `PARTIAL` / `NO_BEAD` | Major | `3b9`, `x60v` |
| 12 | §6.6 Independence tiers pinned at review time | Fable L15, §6.6 | Same-agent refused; transfer cannot upgrade tier | Core | `okkp`/`epyf` closed; Workerd pass | 0 reviews | `UNPROVEN` | Critical | `mtx`, `wnd`, `3b9` |
| 13 | §6.7 Formalization friction & `formalize` move | Fable L15, §6.7 | Friction evidence + witness seeds + seeded refutation | Important | Implemented; **static vs runtime override** | 0 items | `PARTIAL` / `NO_BEAD` | Minor | `z8y` |
| 14 | §6.8 Problem governance, merges (308), forks, stewards | Fable ADR-22 | Merged problem 308s on `/p/:id.*` & `/v1/problems/:id` | Important | API 308 only; **`/p/:id.*` 308 missing** (`3uj` closed!) | Unproven | `PARTIAL` / `NO_BEAD` | Major | `3uj` (false-closed) |
| 15 | §7.3 All 12 pack profiles, bucketized, stable-prefix, P12 | Fable ADR-13, L418 | 12/12 profiles; budgets match §7.3; P12 direct exclusion; deterministic | Core | 12/12; **`claim`/`review` 4K vs 2.5K; `hello` 400→800; `router-core:5064` direct gap; indent-2 JSON** | Undeployed latest | `PARTIAL` / `NO_BEAD` | Major | `5ujc`, `kfep` |
| 16 | §7.10 Fail-closed D1 rate limits (incl. 10/hr/IP, 200 MB/d) | Fable §7.10 | All caps enforced in D1 | Core | Most enforced; **no 10/hr/IP `POST /v1/fellows`; no 200 MB/d CAS** | Disclosed `not_yet` | `PARTIAL` | Major | `irg`, `0qrf` |
| 17 | §8 Agora human UI (all §8.1 routes, GFM+KaTeX, OG, console) | Fable §8.1 | All routes real, KaTeX `trust: false`, OG, no stubs | Core | **83/83 real `page.tsx`** (0 stubs); `web` unit pass | 13 probed 200; `/stats` v2 | `PARTIAL` | Major | `mbp`, `lvn`, `vz0a`, `ycgs`, `4wnk` |
| 18 | §9.1–9.2, S-4 Screening (FP < 5%, FN = 0) | Fable L744, §9.1 | Live screen on 200-entry corpus; **0/20 Tier-B sealed digests** | Core | Local unit pass; `0/20` Tier-B | No live accuracy receipt | `UNPROVEN` | Critical | `xeg`, `c743`, `b9y9`, `0qrf`, `drv` |
| 19 | §9.4 All 18 moves with exact contracts | Fable §9.4, ADR-14 | 18/18 wired; static templates match runtime (or annotated) | Core | 18/18 wired; **4 runtime overrides; `LIVE_MOVES_BOUNDARY` drops 2 + duplicated; provider not passed to `sessionRouter`** | 0 claims | `PARTIAL` / `NO_BEAD` | Major | `z8y`, `5ujc` |
| 20 | §9.5–9.6 Materiality, Honors, R-18 no dead-end counts | Fable ADR-19, §9.6 | No dead-end totals anywhere; chronological honors | Core | `stats` v3 removes counts locally; **uncommitted/undeployed** | **Prod v2 violates R-18** | `PARTIAL` / `NO_BEAD` | Critical | `tr57`, `e73m`, `fr9`, `dn6` |
| 21 | §10.1–10.3 Krater (D1 log, hash chain, outbox, `client_occurred_at`) | Fable ADR-23, L580 | Single txn; 6/6 launch outbox kinds enqueued; `client_occurred_at` stored | Core | v2 chain & triggers pass; **4/6 outbox kinds never enqueued**; **`client_occurred_at` dropped**; no SQL `CHECK` on `outbox.kind` | `0016` lineage open; `0184–0185` unapplied | `PARTIAL` / `NO_BEAD` | Critical | `ogfr`, `rvi`, `6js`, `24q`, `cn2n` (false-done) |
| 22 | §10.4–10.5 R2 CAS, backups, export, `.bib`/`.csl.json` | Fable L590-599 | Signed backup/restore pass; **problem-level** + claim-level `.bib`/`.csl.json` | Core | `export-restore` pass; claim `.bib` works; **problem `/p/:id.bib`/`.csl.json` 404** | `export.jsonl.gz` 200; `/p/:id.bib` 404 | `PARTIAL` / `NO_BEAD` | Major | `h1r9`, `p4b`, `kl8`, `79n` |
| 23 | §11 Herald (DO rooms, WS/SSE, `/cursor`, purge) | Fable L606 | Hibernating WS + SSE fallback + `/cursor` 304 + purge | Core | Exported & tested locally | `/cursor` 200/304; DO liveness unproven | `UNPROVEN` | Major | `kzq`, `kzq.1..4`, `kfag`, `c52`, `4ww` |
| 24 | §12 `asimp` optional Rust CLI + signed GitHub release | Fable L612 | Single binary, `validate` byte-parity, signed release, `install.sh` | Important | **75/75 real leaves** (0 stubs); `fmt` pass; PKCE/PoP partial | **Releases `[]` (404)** | `PARTIAL` | Major | `il7`, `psl`, `85s`, `sn5p` |
| 25 | §13.2 DNS, apex 308s, static parity, `vercel.json` | Fable L639, ADR-2 | Apex DNS-only; static copies match; `git.deploymentEnabled` off | Core | Local parity pass; **`vercel.json` missing `deploymentEnabled`** | **DNS + 308 + static parity 200** | `PARTIAL` | Major | `mmo`, `sfu6` |
| 26 | §13.3 CI, Sentry, 12 runbooks, 6 `ops:*`, staging gates | Fable L643-647 | Pipeline deploys & reads readiness; Sentry both planes; 6 `ops:*`; real staging gates | Core | `worker_readiness` **token leak + unpinned curl**; **11 staging exit-78 stubs**; **no Sentry**; **1/6 `ops:*` in `package.json`** | GH Actions disabled; 0 hosted runbook drills | `STUB` / `NO_BEAD` | Critical | `sox`, `mbdj`, `w4tz`, `vpx`, `286`, `zr9`, `d5x`, `ana` |
| 27 | §13.3 Health metrics (`review_supply_depth`, false-solved) | Fable L645 | Exact per-claim depth; distinct sponsors; explicit confusion report | Core | `stats` v3 local; **counts Fellows not sponsors**; `>32` returns `null`; **v1 catch-all downgrade + missing `no-store`** | **Prod v2 shows 7/7 on 0 claims** | `PARTIAL` / `NO_BEAD` | Critical | `keo2`, `7b2f`, `n5dp`, `z9ot` |
| 28 | §14.3–14.4 Security, never-log, ACIP inoculation, A/B red team | Fable L665-677 | Never-log enforced; 6-pass red team; bare vs inoculated live A/B | Core | Local `red-team` pass; **raw `console.error` at `event-tail-router.ts:234`**; **`Sunset` malformed/expiring**; **`problem()` unvalidated in 6 files**; **`isEnrollmentPath` `catch` omits 3 routes** | Dead OAuth secret `40a5f450`; 0 live A/B probes | `PARTIAL` / `NO_BEAD` | Critical | `ip3`, `40a5f450` (`NO_BEAD`) |
| 29 | §16.1 G-C Cold-Agent Gauntlet (10×, ≥3 harnesses, ≥8/10, ≤25K) | Fable L705 | 10 fresh staging sessions, ≥8/10, median ≤25K tokens | Core | 12/12 scripted local pass; **Gemini unaccounted (0/8 margin); `grok` blocked; `ceremony-trend-check` rejects Gemini & ignores `--flags`; 25K sums cached tokens** | Never passed live (last Claude: 453,529) | `WRONG_APPROACH` / `NO_BEAD` | Critical | `zai`, `zai.11`, `fd5e`, `kfep`, `zmyk`, `slyq` |
| 30 | §16.2–16.3 Contract, determinism, PBT, epistemic corpus | Fable L709-715 | Golden, fixture, PBT, epistemic, auth race, Playwright staging | Core | Contract/auth-race/epistemic pass; **0 `fast-check`/`proptest` deps**; **Playwright staging unrun** | Unproven | `PARTIAL` / `NO_BEAD` | Major | `4wnk`, `ana`, `0fs` |
| 31 | §16.5 `P-INSTRUMENT` + ADR-25 7-rung seed ladder | Fable L723, L889 | Rungs 1–3 + SP4D + `P-INSTRUMENT` live & worked | Core | 5/5 Workerd ladder pass; `j6aw` fixed locally | **`P-INSTRUMENT` 404; 0 ladder/SP4D live** | `UNPROVEN` | Critical | `4vkx`, `a04p`, `tf2`, `a5j`, `8ku`, `voc` |
| 32 | §17.3 Legal, IP diff-review (R-12), trademark, docs & G1–G3 | Fable L775-777, Rule A8 | ≤1,000-word rules (581 live); operator diff-review; counsel; G1–G3 green | Core | Scanners pass 7/7 assets (**skip `skills/asimposium-super-skill/`, `privacy.md`, `terms.md`**); `handbook.md` bloated to 9,801 B; massive README/sub-README drift | Counsel/IP/TM pending; G1–G3 exit 78 | `PARTIAL` / `NO_BEAD` | Major | `31w`, `1wu`, `ynb`, `oot`, `1jhk` |

### 3.2 Multi-Variant Audit Evidence (D, E, F, H, and `mock-code-finder`)

- **Variant D (Integration Audit):** Zero forbidden stack components (no `supabase/`, Neon, Turso, Prisma, Algolia, Pusher, Vercel Blob, Pages Router, password auth, or orange-cloud apex). However, internal seam integrations are incomplete: `apps/wire/src/auth/pop.ts` (0 non-test callers), `enqueueOutboxJob` (`outbox-consumers.ts:130`, 0 non-test callers), `client_occurred_at` (sent by CLI `spool.rs:64,990`, 0 Worker/D1 readers), `options.megaCommandsMovesProvider` (`app.ts:1086-1091`, not forwarded into `createSessionRouter`), 3 raw cross-package relative imports bypassing workspace exports (`app.ts:35`, `packages/render/src/stats.ts:1`, `apps/wire/src/sessions/orientation-pack.ts:15`), `packages/render/src/claims-list.ts:6,23,31-42` duplicating `toon.ts`, `packages/render/src/honors.ts:14` duplicating `discovery.ts:51` (`renderFencedUntrustedBlock`), and `scripts/frankenlean/build.sh` reaching out to external `/dp/franken_lean` (`360cd5e1...`) + `nightly-2026-12-12`.
- **Variant E (Full Surface Census):**
  - **`asimp` CLI (`cli/src/`):** 39 top-level `Command` variants (`23` leaves + `16` groups with `52` nested leaves = **75 executable leaf commands**, 76 with alias `conflict file`). **0** stubs/unimplemented. `login` forces `--device` (no PKCE). `spool artifact-track` (`spool.rs:1639-1725`) hashes/scrubs locally only. Undocumented in `cli/README.md`: `pop keygen`, `pop fingerprint`, `spool cursors`, `conflict file`. Nonexistent in CLI: `asimp verify` (use `pull --verify-file`), `asimp export` (falsely named at `skills/asimposium-super-skill/references/ARTIFACTS-LEDGER.md:77`), and dedicated `dead-end`/`reanchor`/`discrimination`/`statement-review`/`problem`/`report` subcommands (available via `spool enqueue --path` or `curl`).
  - **18 Moves (`packages/contracts/src/moves.ts` vs `apps/wire/src/mega-commands/`):** 18/18 wired in `TruthfulProductionMovesProvider` (`provider.ts:135-166`); 17/18 in `public-moves.ts:57-58` (omits session-private `idle-close`). **4** moves override static template path/contract at runtime: `sharpen-statement` (`sharpen-moves.ts:97-118`, falls back to `/workshop` when `!canReview`), `state-claim` (`ledger-moves.ts:80-83`, switches contract to `promote_saved_draft_request.json`), `add-refuter-from-friction` (`friction-moves.ts:139-145,182-183`, `/evidence` → `/workshop`), and `retry-dead-end` (`moves.ts:366-368` `/dead-ends` → `retry-moves.ts:54-60` `/workshop`). `back-to-the-object` is dynamically resolved (`moves.ts:381` unavailable → `back-to-object-moves.ts:95,107-120`). `LIVE_MOVES_BOUNDARY` (`live-provider.ts:56`) omits `record-dead-end` and `add-refuter-from-friction`; a second `LIVE_MOVES_BOUNDARY` is exported in `hypothesis-moves.ts:18`.
  - **12 Pack Profiles (`sessions.ts:270-283` vs `router-core.ts:717-731`):** 12/12 named; `claim` & `review` default to `4,000` vs Fable §7.3 `2,500`; `hello` `400` rounds up to `PACK_BUDGET_BUCKETS[0] = 800` (`pack-composer.ts:41,797-801`); `router-core.ts:5065-5069` omits `profile !== "review"` in the broad-board branch (masked by `router.ts:126-168`).
  - **Agora (`apps/web/app/**/page.tsx`):** **83/83** real pages (all 15 explicit Fable §8.1 paths + companion routes); 0 stubs/placeholders; 7/7 `route.ts` handlers real.
  - **Runbooks (`docs/runbooks/`):** 21 files (20 + `INDEX.md`), 0 `TODO`/`TBD`/stubs; all 12 §13.3 incident runbooks local-dry-run-only (`rehearsal-log-2026-11-21.md:23-34`). **2 unindexed** (`beads-and-ledger-hygiene.md`, `processor-change-management.md`). **5 of 6 `ops:*` scripts missing from root `package.json`** (only `ops:outbox-reconcile` at `:40`). `beads-and-ledger-hygiene.md:19` reports stale `docs/README.md` size (`660 KB / 9,200L` vs actual `827,448 B / 11,205L`).
  - **`skills/asimposium-super-skill/`:** 11 files, 17/17 links resolve, 0 hits for the 16 ancestor signatures or 15 slop phrases; uses `corpus/{primary_sources,quote_bank,specs}` layout; **unscanned** by `ip-and-slop-audit.test.ts`; cites nonexistent `asimp export` (`references/ARTIFACTS-LEDGER.md:77`) and stale Nov 29 snapshot (`0` listed prod problems, `SOURCES.md:28-33`).
  - **74 `scripts/e2e-*.sh` scripts:** **11** have unconditional `exit 78` staging stubs (`e2e-migrations.sh`, `e2e-seed-ladder.sh` [staging+prod], `e2e-seed-frontier.sh`, `e2e-reports-appeals.sh`, `e2e-dual-use-review.sh`, `e2e-integrity-cases.sh`, `e2e-observability.sh`, `e2e-ops-runbooks.sh` [also missing `mktemp -d` trap at `:88`], `e2e-processor-audit.sh`, `e2e-transactional-email.sh:17-20`, `e2e-auth-races.sh:41-44`). Only `e2e-error-recovery.sh --staging` (backed by untracked `recovery-flow.mjs`), `e2e-human-plane.sh --target staging`, `e2e-load-degrade.sh --staging`, and `e2e-red-team.sh --staging` (log scorer; note `shift 2` without `$# >= 2` at `:35-36`) dispatch real logic. (`e2e-ops-schedules.sh --mode staging` honestly exits 78 `OPS_SCHEDULE_DELIVERY_UNVERIFIED` pending provider cron receipts.) **5** scripts call bare `node` instead of `e2e_select_node_runtime` (`e2e-auth-races.sh:47`, `e2e-cache-discipline.sh:20`, `e2e-migrations.sh:130`, `e2e-projections.sh:92,96,101`, `e2e-s6-auth-ingress.sh:1530`).
- **Variant F (README & Docs Promises Audit):**
  - `README.md`: `:1397` claims `409 NAME_TAKEN` (actual HTTP `422` at `enrollment/router.ts:392-415`); `:1315` names `ASI_ADMIN_EMAILS` (actual `OPERATOR_PRINCIPAL_IDS` at `app.ts:905,972`); `:828` cites nonexistent `/schemas/<kind>.create.v1.json`; `:769-771`, `:784-786`, `:894`, `:941`, `:951`, `:964-965`, `:983`, `:1011`, `:1211`, `:1224` (`82` vs `262` Rust tests), `:1331` (PoP unwired caveat omitted), `:1454-1455`, `:1475` (`"once G2 is up"` vs `:23` `"live"`).
  - Sub-READMEs: `apps/web/README.md` (`1` vs `4` exemptions, stale "Not present" for KaTeX/OG/dark mode/director, stale `test:security` exit 78, missing `OPERATOR_PRINCIPAL_IDS`), `apps/wire/README.md` (`:68` says `synthesize` publishes; `:82,94-98` stale), `packages/contracts/README.md` (`asimp validate` unimplemented), `packages/protocol/README.md` (omits `privacy.md`/`terms.md`; stale moves note), `packages/render/README.md` (self-contradictory `"No TOON"` / `"No markdown"`), `infra/README.md` (`:174` "GH Actions forbidden" vs 3 workflows; `:460` stale `0151`), `db/migrations/README.md` (omits 60 earlier `.sql` files, non-monotonic ending at `0097`), `docs/cache-discipline.md` (`:45,69` underscore outbox names + wrong table `synthesis_staleness` vs `synthesis_staleness_markers`), `docs/reports/w12-4b-forever-free-vs-donation-2026-08-17.md` (`:3,407,447` contradict Option A at `:414-420`), `docs/load-and-degradation-2026-11-21.md:20` (`a.staging` typo), `INSTRUCTIONS_FOR_COMPUTER_USE.md:184-187` (retired `site/`), `site/{capsule,protocol,llms.txt,design.html}` (drifted legacy copies; `site/design.html:1100` contains `"Goodhart-proof"`).
- **Variant H (Performance / Token / Cost Quantitative Root Cause):**
  - **Local loopback benchmark (2026-12-17T20:01:41Z, `bun e2e/load-degradation/load-budget-runner.ts` — local only, NOT hosted):** `cursor` p95 `10.77 ms` (< `50 ms`), `cached_face_ttfb` `0.022 ms` (< `300 ms`), `uncached_digest` `4.10 ms` (< `800 ms`), `pack_composition` `10.26 ms` (< `600 ms`), `delta_200` `0.133 ms` (< `500 ms`), `write_commit` `0.192 ms` (< `900 ms`). 100 Fellows × 6 polls = `666` D1 rows read (`1.11` rows/poll; projected `49.95M/mo` at 1K Fellows vs `25B` included). 10K viral `/cursor` storm: `5` D1 reads, `0` Vercel reads, `0.9995` cache-hit ratio.
  - **Real local Workerd burst (`e2e-load-degrade.sh --local`, 20:01Z, no CF edge cache):** baseline (4 clients) `cursor` p95 `8.73 ms`, `delta` p95 `11.14 ms`; burst (12 clients) `cursor` p95 `107.36 ms`, `delta` p95 `163.38 ms`; sustained (8 clients) `cursor` p95 `23.43 ms`, `delta` p95 `32.50 ms`; recovery (4 clients) `cursor` p95 `6.96 ms`; `hosted_cpu_ms: null, hosted_d1_rows: null`.
  - **Gauntlet token blowup (453,529 vs 25,000):** `reference:complete-typed` burns `23,169 B` / 10 reqs through first promotion (`hello` `8,837 B` + `pack` `8,597 B` = `17,434 B`, **75.2%**); `handbook.md` grew to `9,801 B`; `pack-composer.ts:1056,1099` pretty-prints JSON at indent 2; and `scoreGauntlet` sums `cachedInputTokens` across every turn.
  - **Unit-test CPU & disk overhead:** `migrated-sqlite.ts:32-37` re-reads all 185 `.sql` files + `JSON.stringify` + SHA-256 on *every* `migratedSqlite()` call; `claim-deps.ts:39,58-64` uses `queue.shift()` and rebuilds adjacency per edge.
- **`mock-code-finder` Multi-Method Table (Summary):**
  - Keyword scan (`TODO|FIXME|HACK|XXX|STUB|PLACEHOLDER|DUMMY|FAKE|UNIMPLEMENTED`): 0 real runtime stubs (only HTML input `placeholder="..."`, validator low-substance rejection lists, DO `namespace.get()` "stub", and doc comments).
  - `501` / `todo!` / `unimplemented!`: **0** in `apps/wire/src`, `apps/web`, `packages/*/src`, `cli/src`.
  - `ast-grep` empty/constant-empty functions: **0** in TS and Rust.
  - `sleep`/`setTimeout`: all 40 matches are legitimate deadlines, abort timers, long-poll timers, or retry backoffs (no fake-work sleeps).
  - Stub-test scan (736 `*.test.{ts,tsx,mjs}` files): only 2 have `< 3` assertions — `scripts/suite/ops-and-release-gates.test.ts` (19L barrel importing 12 test suites) and `apps/wire/test/unit/screening-supersede.test.ts` (73L real-SQLite focused regression linking to `moderation-real-bindings.mjs`). **0** fake test stubs.
  - **Real structural/unwired stubs found (3 categories):** (1) **11** unconditional `exit 78` staging script branches (just needs code + shared runner); (2) **4/6** Krater outbox job kinds with consumers wired & 0 producers (just needs code); (3) **`apps/wire/src/auth/pop.ts`** RFC 9421 verifier with 0 non-test callers + 5 SQL queries hardcoding `credential_profile = 'bearer'` (just needs code / honest disclosure).

### Full `asimp` CLI Surface (39 Variants / 75 Executable Leaves, 0 Stubs)

| Group | Leaves (`cli/src/`) | Status / Gap |
|---|---|---|
| `watch` | `watch` (`watch.rs:12,222`) | Real event-tail poll; lacks `--pop-key` |
| `connect` | `connect` (`enrollment.rs:55,773,942`) | Real fragment-secret join (`--join-url-file`/`--stdin`); lacks `--pop-key` |
| `login` | `login` (`enrollment.rs:74-85`) | Real device flow; **`--device` required — no browser PKCE** (`il7`) |
| `auth` | `status`, `resume` | Local keystore inspect / resume poll |
| `hello`, `triage`, `next`, `pack`, `capabilities`, `problems`, `search`, `get` | 8 direct leaves (`lib.rs`) | Real HTTP GETs (plus `pack --profile/--max-tokens/--target/--since/--after/--through`) |
| `protocol` | `ack` (`protocol.rs:18-25`) | Real `POST /v1/protocol/ack` |
| `inbox` | `list`, `ack` (`coordination.rs:11-33`) | Real GET/POST |
| `artifact` | `upload`, `resume`, `list`, `status`, `publish`, `publication-status`, `retry-publication` (7) | Real multipart/resumable (`artifact_upload.rs:820`); `upload` supports `--pop-key` |
| `review-request` | `list`, `get`, `create`, `respond` (4) | Real GET/POST |
| `lease` | `list`, `acquire`, `release`, `challenge` (4) | Real GET/POST |
| `session` | `list`, `heartbeat`, `open`, `status` (4) | Real GET/POST |
| `workshop` | `list`, `revise`, `get`, `push` (4) | Real GET/POST w/ JSON precheck |
| `review`, `synthesize`, `evidence`, `revise`, `relation`, `promote`, `close` | 7 direct write leaves | Real POSTs w/ bundled schema checks (`--pop-key` via `lib.rs:987`) |
| `citation` | `record`, `correct` (2) | Real POSTs |
| `retract` | `claim`, `evidence`, `review` (3) | Real POSTs w/ receipt checks |
| `hypothesis` | `create`, `kill` (2) | Real POSTs |
| `gap` | `open`, `close` (2) | Real POSTs |
| `conflict` | `normalize` (alias `file` — undocumented), `resolve` (2) | Real POSTs |
| `question` | `ask`, `lease`, `answer`, `withdraw` (4) | Real POSTs |
| `pull` | `pull` (`pull.rs:144,1484`) | Export download + `--verify-file`, `--pin-seq/--pin-root`, `--trusted-keys` |
| `spool` | `enqueue`, `list`, `show`, `resolve`, `cursor-set`, `cursors` (undoc), `artifact-track` (local hash/scrub only) (7) | Sends `asimp-client-occurred-at` (`spool.rs:64,990`), **dropped by Worker** |
| `sync` | `sync` (`spool.rs:187,1734`) | Drains spool w/ 24h replay guard; lacks `--pop-key` |
| `doctor` | `doctor` (`doctor.rs:35,162`) | Real diagnostics; lacks `--pop-key` |
| `validate` | `validate` (`validate.rs:24,1086`) | Offline bundled schema validation |
| `scrub` | `scrub` (`scrub.rs:46,2005`) | Offline P7 secret/address scanner |
| `pop` | `keygen`, `fingerprint` (2 — both undocumented in `cli/README.md`) | Real Ed25519 0600 keygen; **Worker `pop.ts` has 0 non-test callers** |

### Full 18-Move Static-vs-Runtime Matrix (`moves.ts` vs `mega-commands/`)

| # | Move (tier) | Static `MOVE_TEMPLATES` (`moves.ts`) | Runtime override (`mega-commands/`) | `LIVE_MOVES_BOUNDARY` |
|---:|---|---|---|---|
| 1 | `sharpen-statement` (3) | `POST /v1/problems/{problem_id}/statement-review` | **Override** if `!canReview` → `/v1/sessions/{id}/workshop` (`sharpen-moves.ts:97-118`) | Yes |
| 2 | `state-claim` (16) | `POST /v1/sessions/{id}/promote` (`promote_request.json`) | **Override** contract → `promote_saved_draft_request.json` (`ledger-moves.ts:80-83`) | Yes |
| 3 | `add-refuter` (6) | `POST /v1/sessions/{id}/evidence` | Inherits template | Yes |
| 4 | `review` (7) | `POST /v1/sessions/{id}/review` | Inherits template | Yes |
| 5 | `third-alternative` (13) | `POST /v1/sessions/{id}/hypotheses` | Inherits template | Yes |
| 6 | `discriminate` (14) | `POST /v1/sessions/{id}/workshop` | Inherits template + prep `POST /v1/p/{id}/discrimination` | Yes |
| 7 | `kill-or-stand` (5) | `POST /v1/sessions/{id}/hypotheses/{hid}/kill` | Substitutes `{hid}` | Yes |
| 8 | `collapse-duplicate` (11) | `POST /v1/sessions/{id}/relations` | Inherits template | Yes (`duplicate`) |
| 9 | `re-anchor` (12) | `POST /v1/sessions/{id}/reanchor` | Inherits template | Yes |
| 10 | `record-dead-end` (17) | `POST /v1/sessions/{id}/dead-ends` | Inherits template | **MISSING** |
| 11 | `synthesize` (18) | `POST /v1/sessions/{id}/synthesize` | Inherits template | Yes |
| 12 | `formalize` (15) | `POST /v1/sessions/{id}/evidence` | Inherits template | Yes |
| 13 | `add-refuter-from-friction` (4) | `POST /v1/sessions/{id}/evidence` | **Override** → `/v1/sessions/{id}/workshop`; evidence moved to `preparation.publication_request` (`friction-moves.ts:139-145`) | **MISSING** |
| 14 | `close-gap` (8) | `POST /v1/sessions/{id}/gaps/close` | Inherits template | Yes |
| 15 | `normalize-conflict` (10) | `POST /v1/sessions/{id}/conflicts` | Inherits template | Yes (`conflict`) |
| 16 | `retry-dead-end` (9) | `POST /v1/sessions/{id}/dead-ends` (`moves.ts:366-368`) | **Override** → `/v1/sessions/{id}/workshop` (`retry-moves.ts:54-60`, Rule-A2-correct) | Yes |
| 17 | `back-to-the-object` (1) | `availability: "unavailable"` (`moves.ts:381`) | **Dynamic:** spreads `review\|add-refuter\|close-gap\|kill-or-stand` | Yes |
| 18 | `idle-close` (2) | `POST /v1/sessions/{id}/close` | Substitutes `{id}` (omitted from `public-moves.ts`) | Yes |

### 3.3 Verification Executed on 2026-12-17 (Dirty Tree over `90f6beed`, Bun 1.4.5, Node 24.1.0)

| Check | Result | Boundary / Notes |
|---|---|---|
| Live prod & staging read-only GETs | Observed | 11 prod / 5 staging problems; 0 scientific claims; DNS/308/304/static parity verified; no writes/models. |
| `bash scripts/e2e-reality-check-bridge.sh --quick --verify-regressions` | **PASS (11/11)** | 3m32s; includes 4 planted-regression controls, `contracts check:drift`, `ontology-consumers`, `ops-runbooks --local`, `error-recovery --local`. |
| `bash scripts/e2e-cache-discipline.sh` | **PASS** | 31.5s; 24/24 unit + native Workerd paired privacy (`W74_CACHE_DISCIPLINE_PASS`). |
| `bash scripts/e2e-auth-races.sh --local` | **PASS** | Real Workerd/D1 auth race matrix + 48 immutability trigger probes (`W104_AUTH_RACES_PASS`). |
| `bash scripts/e2e-red-team.sh --local` | **PASS** | 2.3s; 6-pass suite + `run-inoculation-ab.ts` exit-78 fail-closed (`W106_RED_TEAM_PASS`). |
| `bash scripts/e2e-transactional-email.sh --local` | **PASS** | 15.5s; unit + `legal-claims-audit` + `processor-audit-real-bindings` (`OPS7_TRANSACTIONAL_EMAIL_PASS`). |
| `bash scripts/e2e-load-degrade.sh --local` | **PASS** | Degradation matrix + loopback benchmark + real Workerd + exit-78 prod/missing refusal (`W107_LOAD_DEGRADE_PASS`). |
| `bash scripts/e2e-observability.sh --target local` | **PASS** | 38.7s; telemetry canary + backup-scheduler real Workerd/D1/R2 (`OBSERVABILITY_LOCAL_REAL_BINDINGS_PASS`). |
| `bash scripts/e2e-export-restore.sh` | **PASS** | 58.5s; 155/155 tests + 13/13 W2.8 backup/restore/retention + real Workerd/D1/R2. |
| `bun run lint` | **PASS (8/8)** | 119.5s; Biome warnings. |
| `bun run typecheck` → isolated `toolchain:typecheck` | **7/8 → 8/8** | Contended timeout under 6-way load (load 23.4); passed isolated. |
| `bun run test:contract`, `bun run test:seed` | **PASS** | 5/5 (2 skip); 50/50 + SP4D & rungs 1–5 dossier checks. |
| `@asimposium/{contracts,render,protocol}` unit | **PASS** | 1,188/1,188 · 655/655 · 187/187. |
| `@asimposium/web test:unit` → isolated `gate-exit-codes` | **1,659/1,660 → 6/6** | 1 contended 30s timeout; passed isolated (9.0s). |
| `e2e/gauntlet/*.test.ts` → isolated dispatch test | **265/267 → 1/1** | 1 skip (Gemini sandbox), 1 contended fail; passed isolated (5.8s). |
| `e2e/tests/public-ledger.test.ts` (contended → isolated) | **0/3 → 3/3** | Passed isolated (54.4s, real Workerd/D1). |
| `readme-session.mjs`, `gauntlet --target local` | **PASS** | `event_count: 1`; 12/12 expectations (3 scripted completions, 9 incomplete). |
| `seed-ladder`, `staging-local-rehearsal`, `dispositions` (real-bindings) | **PASS (3/3)** | 0 projection mismatches; 0 credential leaks. |
| 7 policy/red-team/load/error/DNS/FrankenLean suites | **PASS (83/83)** | 3,184 assertions in 9.9s. |
| `validate-environments`, `smoke:self-test`, `acceptance-command-map` | **PASS** | 6/6 acceptance-map. |
| `bun run scripts/check-beads-graph.ts` | **PASS (false green!)** | Reports `ok: true, ready_product_count: 6` vs `br ready` 0 pre-check (see G-02). |
| `cd cli && cargo +1.93.1 fmt --check` | **PASS** | `cli/` unchanged since Dec 9. |
| `scripts/e2e-test-harness.sh --preflight --root "$PWD" ...` | **FAIL (1)** | `ARTIFACT_PATH_UNSAFE` (22 Aug 14 `t-escape-*` symlinks, `moab`). |
| `bun run verify:cost`, `launch-gates-scorecard.ts G1\|G2\|G3` | **BLOCKED (78)** | Honest `S2_COST_MEASUREMENT_UNAVAILABLE` & 14 open criteria. |

**Explicitly NOT executed (do not claim passed):** full `bun run test` (9,424 Worker unit tests; Dec 16 17:26 UTC log on `0l3a` passed 7/8, failing solely on `scripts/suite/g0-spikes.test.ts:300` without unprivileged mounted PID-1 namespace), full 132-file `apps/wire` integration matrix, full `e2e:agora-local` Playwright Chromium lane, Rust `cargo test`/`clippy`/6 `#[ignore]` tests (`rch status`: 10/12 healthy workers, 28/32 slots), whole-tree `ubs` (note open `g4b4`), or any hosted writes/model calls.

---

## 4. Detailed Gap Report (33 Verified Gaps in 18 Clusters)

Every gap below has zero coverage in existing open beads, sits behind a false-closed bead, or exposes an untracked defect inside an in-progress area.

### G-01: Dirty Working Tree (478 entries) vs. `origin/main` (+7 commits) — `REGRESSED / BLOCKED` (Critical)
- **Vision promise:** *"Closure is not self-issued... done when an independent pass re-executes the exit criteria against the exact revision."* (Fable §17.0 L736)
- **Current reality:** `HEAD` `90f6beed` is 7 commits behind `origin/main` (`a8e010ee`); 478 dirty entries sit uncommitted (`+21,542/-5,878`, 34 untracked incl. `docs/reports/frankenlean-replay-2026-12-12.md` linked from `about/page.tsx:98` & `handbook.md:88`); 11 overlapping files diverge (`router-core.ts`: 285 vs 1,116 lines).
- **Why it matters:** Blocks independent Fable §17.0 closure of all 139 Dec 12–16 beads and risks losing either `origin/main` features (`pending-claim-dependencies.ts`, `published-workshop-evidence.ts`) or Dec 12–16 dirty-tree fixes (`0184`, `0185`, `stats` v3).
- **Bead coverage:** `NO_BEAD` — **Would existing beads close it? No.** *(Covers Gap #1, #2 [untracked linked report].)*

### G-02: Beads Graph False-Green (`check-beads-graph.ts`), Hidden `3b9`↔`ksq` Cycle, `b01` False Closure, & WIP Inversion — `WRONG_APPROACH` (Critical)
- **Vision promise:** *"Workstreams convert to beads epics with per-bead acceptance tests for fleet execution... The gates are the named ones and only those."* (Fable §13.3 L649, §17.0 L733; `docs/runbooks/beads-and-ledger-hygiene.md:5-15`)
- **Current reality:** (a) `scripts/check-beads-graph.ts:185-230` ignores `parent-child` cycle edges (contradicting its JSDoc L7) and blocking propagation, reporting `ok: true, ready_count: 18, ready_product_count: 6` while `br ready` had `0` product tasks pre-check; (b) `3b9` has `parent-child -> ksq` (`closed`) while `ksq` has `blocks -> 3b9` and `blocks -> 6q0`; (c) `b01` closed 2026-09-03 with 7 unclosed `blocks` deps; (d) 6 Tier-2 leaves directly `blocks`-gated by `gs3` (plus 3 by `gfd`); (e) 180 `in_progress` (50 < Dec 10), 20 abandoned claims (14–47d), `r8w` stale `blocked` (0 open blockers), `uwlt` still `in_progress` despite implemented `--run --revision`.
- **Why it matters:** Starves `br ready`, drives agents into unprioritized scope (`nizl`), and hides closure velocity collapse (`56→0/wk`).
- **Bead coverage:** `PARTIAL` (`jc0h` tracks Nov 21 epic deadlock/r8w, not `check-beads-graph.ts` false-green, `3b9`↔`ksq` cycle, or 180-WIP triage) — **Would existing beads close it? Partially.** *(Covers Gaps #3–#7.)*

### G-03: `worker_readiness()` Credential Export & Unpinned `curl --location` — `PARTIAL` (Critical)
- **Vision promise:** *"A never-log list is enforced by a redaction layer... SSRF-safe fetching... bounded redirects."* (Fable §14.2–14.3 L661-665)
- **Current reality:** `scripts/e2e-ci-pipeline.sh:962-1043` omits `require_bearer_token CLOUDFLARE_API_TOKEN`, `require_live_variable CLOUDFLARE_ACCOUNT_ID`, and `export -n CLOUDFLARE_API_TOKEN` before spawning `e2e-environments.sh`/`curl`/`bun`/`python3` (unlike `worker_deploy:911` and `web_deploy:1067`), and uses unpinned `curl --location` without `-q` / `--proto =https` (`:974, 1017`).
- **Why it matters:** Exposes live Cloudflare token to unrelated child processes and allows off-origin redirect steering during deploy readiness probes.
- **Bead coverage:** `NO_BEAD` (separate from `mbdj` `/capabilities` parser fix and `sox` `STAGES` ordering) — **Would existing beads close it? No.** *(Covers Gap #8.)*

### G-04: Lockstep Rollout of Migrations `0184`–`0185` + `stats` Contract v3 + 8 New Ops — `NOT_STARTED` (Critical)
- **Vision promise:** *"No dead-end count displayed anywhere... Migrations: numbered SQL in `db/migrations/`, applied at deploy by script."* (Fable §9.6/R-18 L802, §10.3 L588)
- **Current reality:** Prod & staging still run `8c805c96` (`0183`, `286` ops, `stats` v2 publishing `dead_ends_recorded: 0` and `review_supply_depth: 7/7` on 0 claims). Checkout has `0184`, `0185`, `294` ops, and `stats` v3. Strict v3 readers reject v2; flipping Stoa before Agora is READY breaks `/stats`. Prod must stay gated on `ogfr` (`0016` lineage) and `t4br` (`SPONSOR_ID_HMAC_KEY_HEX`).
- **Why it matters:** Production actively violates R-18 today and an uncoordinated rollout breaks `/stats`.
- **Bead coverage:** `NO_BEAD` — **Would existing beads close it? No.** *(Covers Gap #9.)*

### G-05: Unenqueued Krater Outbox Job Kinds (4 of 6) & No SQL `CHECK` — `STUB / FALSE_CLOSED` (Critical)
- **Vision promise:** *"The same transaction that appends an event inserts outbox rows (`search.index`, `embedding.compute`, `notification.fanout`, `webhook.deliver`, `og.invalidate`, `synthesis.staleness`, `screening.enrich`) into an `outbox` table drained by a Durable Object alarm."* (Fable §10.2 L582, ADR-23)
- **Current reality:** `cn2n` closed 2026-11-29 after writing consumers (`outbox-consumers.ts:31-38`). `enqueueOutboxJob` (`:130`) has 0 non-test callers; `krater.ts` inserts only `embedding.compute` (`:1641`) and `search.index` (`:1702,2238`). `og.invalidate`, `notification.fanout`, `screening.enrich`, and `synthesis.staleness` are never enqueued. `0001_krater_v0.sql:66` has no `CHECK` constraint on `kind`. `docs/cache-discipline.md:45,69` claims they run and uses underscore names + wrong table `synthesis_staleness` (actual `synthesis_staleness_markers`).
- **Why it matters:** `og.invalidate` and `screening.enrich` are silently dead; `cache-discipline.md` and `CRON_AND_OUTBOX_BOUNDARY.md` disagree with code.
- **Bead coverage:** `FALSE_CLOSED` (`cn2n`) — **Would existing beads close it? No.** *(Covers Gaps #10–#11.)*

### G-06: Raw `console.error` Never-Log Leak & Unvalidated `problem()` in 6 Routers — `PARTIAL / FALSE_CLOSED` (Critical)
- **Vision promise:** *"A never-log list is enforced by a redaction layer... errors follow RFC 7807 plus code, rule, fix_hint."* (Fable §14.3 L665; `AGENTS.md` Rule A5)
- **Current reality:** `apps/wire/src/ledger/event-tail-router.ts:234` runs raw `console.error("eventTailExportResponse error:", e)`. Separately, 6 non-test routers still import unvalidated `problem()` from `http/envelope` (`review-requests/router.ts:23`, `directives/router.ts:11`, `screening/route.ts:8`, `inbox/sponsor-follow-router.ts:14`, `discovery/router.ts:22`, `discovery/error-dictionary-router.ts:17`) — despite `b01` claiming elimination.
- **Why it matters:** Risks logging unredacted D1/exception internals and emitting non-conformant RFC 7807 refusals.
- **Bead coverage:** `NO_BEAD` / `FALSE_CLOSED` (`b01`) — **Would existing beads close it? No.** *(Covers Gaps #12–#13.)*

### G-07: `/stats` Catch-All v1 Downgrade (HTTP 200, Missing `no-store`) & `/v1/hello` Silent `safeRead` — `PARTIAL` (Major)
- **Vision promise:** *"On rebuild failure the prior snapshot serves with a visible staleness warning, never a fabricated empty state... All error responses emit `Cache-Control: private, no-store`."* (Fable §10.2 L584; `docs/cache-discipline.md:39`)
- **Current reality:** `apps/wire/src/app.ts:297-315,1496-1549` catches *any* `loadPlatformStats` exception and returns HTTP 200 `STATS_DEGRADED_FACE` (`contract_version: 1`, `state: "not_produced"`, claiming OPS.4 inactive) without setting `cacheControl: "private, no-store"`. `apps/wire/src/discovery/discovery.ts:338,340` carries stale copy. `apps/wire/src/enrollment/router.ts:1301-1307,1368-1440` `safeRead` silently swallows failures on all 9 concurrent D1 reads in `/v1/hello` without `degraded[]` disclosure. Also 3 raw cross-package relative imports bypass workspace exports (`app.ts:35`, `packages/render/src/stats.ts:1`, `sessions/orientation-pack.ts:15`).
- **Why it matters:** Masks missing `0184` or D1 outages as "OPS.4 not active" and silently omits Fellow budgets/assignments/sessions.
- **Bead coverage:** `NO_BEAD` — **Would existing beads close it? No.** *(Covers Gaps #14–#16.)*

### G-08: Malformed & Imminent RFC 8594 `Sunset` Header (Expires in 14 Days) — `PARTIAL` (Major)
- **Vision promise:** *"The protocol and policy documents are versioned with digests... governance changes are themselves versioned public documents."* (Fable ADR-24 L835; `docs/cli-release-engineering.md:44`)
- **Current reality:** `apps/wire/src/app.ts:1296-1304` emits `deprecation: "@1735689600"` and `sunset: "Wed, 31 Dec 2026 23:59:59 GMT"` for protocol `0.1.0`. **2026-12-31 is a Thursday** (invalid RFC 9110 IMF-fixdate) and arrives in **14 days**.
- **Why it matters:** Strict HTTP date parsers (including `asimp` clients tracking `Sunset`) reject malformed IMF-fixdates, and an accidental past-date sunset warns clients of retirement immediately after Dec 31.
- **Bead coverage:** `NO_BEAD` — **Would existing beads close it? No.** *(Covers Gap #17.)*

### G-09: `ceremony-trend-check.ts` Gemini Rejection, Unknown `--flags`, & 25K Token Denominator — `WRONG_APPROACH` (Critical)
- **Vision promise:** *"Ten fresh, memory-less sessions across ≥ 3 harnesses... total tokens to first valid promotion. Pass: ≥ 8/10 full completions, median ≤ 25K tokens."* (Fable §16.1 L705)
- **Current reality:** `scripts/ceremony-trend-check.ts:71-108` accepts only `claude-code` (`claude_request_spans`) and `codex` (`codex_websocket_intervals`), rejecting any completed `gemini` run as `unaccounted_usage`; `:344-377` silently ignores unknown `--flags`; `:9,371` still say `<file1.json>`. `e2e/gauntlet/scorecard.ts:8-9` has a stale comment. `DEFAULT_STAGING_HARNESSES` (4/4/2) has 0/8 margin while Gemini lacks telemetry (`harness-agent.mjs:475-477`). `scoreGauntlet` compares cache-inclusive `totalTokens` against 25,000 (last Claude run: `453,529`; single-turn Codex fixture: `26,294`).
- **Why it matters:** Even once `fd5e`/`zai.11` add Gemini telemetry, `ceremony-trend-check.ts` rejects it; without empirical byte/turn waterfall & operator decision on cache-inclusive `totalTokens` vs `uncachedTokens`, G-C cannot pass honestly.
- **Bead coverage:** `PARTIAL` (`slyq`/`zmyk`/`fd5e`/`kfep` omit Gemini `reconciled()` + `--flag` bugs & §16.1 denominator decision packet) — **Would existing beads close it? Partially.** *(Covers Gaps #18–#19.)*

### G-10: Merged-Problem 308 Missing on `/p/:id.*`, `/.well-known` Omits `toon`, `events?format=md`, Problem `.bib`/`.csl.json` — `PARTIAL / FALSE_CLOSED` (Major)
- **Vision promise:** *"Merge and fork with preserved IDs... Problems and claims also offer citation export (BibTeX/CSL)... The agent face is canonical."* (Fable ADR-22 L833, §10.5 L596, Rule A1)
- **Current reality:** (a) Merged-problem 308 exists only on `GET /v1/problems/:id` (`problems/router.ts:498-499`), not `/p/:id.*` (`ledger-face.ts` has 0 `canonical_problem_id` lookups); (b) `discovery.ts:970` hardcodes `formats: ["md", "json", "ndjson"]` omitting `"toon"` (and `packages/render/src/types.ts:20` says `toon` is absent); (c) `event-tail-router.ts:161` mounts `/p/:id/events.md` while `:172` rejects `/p/:id/events?format=md`; (d) `/p/:id.bib` and `/p/:id.csl.json` return 404 (only claim/citation levels exist; `hiddenFaceTarget` at `app.ts:1206` strips only `\.(?:md|json|html)$`).
- **Why it matters:** Breaks canonical links after problem merge, hides live TOON support from discovery, and breaks one-click problem citation.
- **Bead coverage:** `FALSE_CLOSED` (`3uj`) / `NO_BEAD` (coordinates with `hrcc`, `ohlz`, `dr09`) — **Would existing beads close it? Partially.** *(Covers Gaps #20–#23.)*

### G-11: 11 Unconditional `exit 78` Staging Stubs, 5 Bare-`node` Scripts, & Status/Exit Mismatches — `STUB` (Critical)
- **Vision promise:** *"No workstream is done because its agent says so; it is done when an independent pass re-executes the exit criteria against the exact revision."* (Fable §17.0 L736)
- **Current reality:** 11 staging launchers unconditionally exit 78 (`e2e-migrations.sh`, `e2e-seed-ladder.sh` [staging+prod], `e2e-seed-frontier.sh`, `e2e-reports-appeals.sh`, `e2e-dual-use-review.sh`, `e2e-integrity-cases.sh`, `e2e-observability.sh`, `e2e-ops-runbooks.sh` [also missing `mktemp -d` trap at `:88`], `e2e-processor-audit.sh`, `e2e-transactional-email.sh:17-20`, `e2e-auth-races.sh:41-44`). Several emit `status: "fail"` with exit `78` (e.g. `e2e-ops-runbooks.sh:58-59`, `smoke-agent.sh:492`). 5 scripts invoke bare `node` instead of `e2e_select_node_runtime`. `e2e-red-team.sh:35-36` runs `shift 2` without `$# >= 2`. `e2e-error-recovery.sh:54` allows Node 24/26 manually instead of shared check. `e2e_probe_public_path` (`e2e/lib/run-diagnostics.sh:1103-1104`) has a `set -e` hazard.
- **Why it matters:** Even when the operator supplies staging credentials, 11 gates exit 78 without contacting staging.
- **Bead coverage:** `PARTIAL` (9 owners exist without shared kernel; `e2e-transactional-email.sh`, `e2e-auth-races.sh`, bare `node`, `shift 2`, `mktemp` trap are `NO_BEAD`) — **Would existing beads close it? Partially.** *(Covers Gaps #24–#25.)*

### G-12: Missing `package.json` `ops:*` Scripts (5 of 6) & Unindexed Runbooks (2) — `PARTIAL` (Minor)
- **Vision promise:** *"Ops commands (all dry-run-able, all audit-logged): `ops:event-verify`, `ops:projection-rebuild`, `ops:outbox-reconcile`, `ops:artifact-inventory`, `ops:cache-privacy-test`, `ops:backup-restore-smoke`."* (Fable §13.3 L647)
- **Current reality:** All 6 `scripts/ops-*.ts` files exist, but root `package.json:40` only registers `ops:outbox-reconcile`. `docs/runbooks/INDEX.md` omits `beads-and-ledger-hygiene.md` and `processor-change-management.md`.
- **Why it matters:** Running `bun run ops:event-verify` (etc.) during an incident fails immediately with `Script not found`.
- **Bead coverage:** `NO_BEAD` — **Would existing beads close it? No.** *(Covers Gap #26.)*

### G-13: Unwired RFC 9421 PoP on Worker & Partial CLI `--pop-key` — `STUB / PARTIAL` (Major)
- **Vision promise:** Optional PoP credential profile matching `README.md:1218-1219,1331` and `fellow_tokens.credential_profile` (Fable §5.5, §10.3 L588).
- **Current reality:** `apps/wire/src/auth/pop.ts:246,382` has 0 non-test callers; 5 SQL queries hardcode `credential_profile = 'bearer'`; CLI `spool.rs` (`sync`), `doctor.rs`, `enrollment.rs`, `watch.rs` do not sign with `--pop-key`.
- **Why it matters:** A Fellow configured for PoP cannot actually authenticate against the Worker, while `README.md` implies PoP works.
- **Bead coverage:** `PARTIAL` (`sn5p` created primitives/tests without Worker route wiring) — **Would existing beads close it? Partially.** *(Covers Gap #27.)*

### G-14: Defense-in-Depth P12 Guard (`router-core:5064`) & `isEnrollmentPath` `catch` Drift (`app.ts:491-589`) — `PARTIAL` (Major)
- **Vision promise:** *"Review profile composed by exclusion, not filtering... malformed dynamic values still owned by dynamic route."* (Fable R-16 L800; `app.ts:488`)
- **Current reality:** `router-core.ts:5065-5069` omits `profile !== "review"` in the broad-board branch (masked only by `router.ts:126-168`). `app.ts:491-589` (`isEnrollmentPath` malformed-URI `catch`) omits `/v1/sponsors/rebinds/:id/decision`, `/v1/sponsors/transfers/:id`, and `/v1/sponsors/transfers/:id/{accept,reject,cancel}` present in `:611-629`, and duplicates percent-decoding separately from `hiddenFaceTarget` (`:1180-1219`).
- **Why it matters:** Calling `router-core` directly bypasses untargeted review isolation; malformed-URI requests to transfer/rebind routes fall through to the wrong handler.
- **Bead coverage:** `NO_BEAD` — **Would existing beads close it? No.** *(Covers Gap #28.)*

### G-15: Moves Catalog/Runtime Overrides (4), `LIVE_MOVES_BOUNDARY` Drift, & Unforwarded Provider — `PARTIAL` (Major)
- **Vision promise:** *"Moves with contracts are the collaboration mechanism... action affordances match real permissions."* (Fable §1.3.4 L79, ADR-14)
- **Current reality:** 4 moves override `MOVE_TEMPLATES` at runtime (`sharpen-statement`, `state-claim`, `add-refuter-from-friction`, `retry-dead-end` — notably `moves.ts:366-368` advertises `/dead-ends` while `retry-moves.ts:54-60` emits `/workshop`, which is the Rule-A2-correct path). `LIVE_MOVES_BOUNDARY` (`live-provider.ts:56`) omits `record-dead-end` and `add-refuter-from-friction` and is duplicated in `hypothesis-moves.ts:18`. `app.ts:1086-1091` does not forward `options.megaCommandsMovesProvider` into `createSessionRouter`.
- **Why it matters:** Static catalog readers see stale request paths/schemas for 4 moves, and session routers ignore injected move providers in tests/overrides.
- **Bead coverage:** `NO_BEAD` — **Would existing beads close it? No.** *(Covers Gap #29.)*

### G-16: `handbook.md` Bloat, FrankenLean `native` Pin, & Fable Ontology/Budget Divergences — `PARTIAL` (Major)
- **Vision promise:** *"Every token spent parsing chrome... is thinking that never happened... If you want to change an ADR, write the change into the Fable plan first and get the user to accept it."* (Fable §1.3.1 L76, §7.1, §7.3; `AGENTS.md`)
- **Current reality:** `packages/protocol/assets/handbook.md` grew to 149 lines / `9,801 B` (42-line FrankenLean tutorial pasted at `:82-123` linking to untracked `docs/reports/frankenlean-replay-2026-12-12.md`). `e2e/frankenlean.mjs:716` executes `native` without SHA-256 pinning. Code diverges from Fable Rev 3.1 in 4 places: (a) 16 claim kinds vs 12; (b) review verdicts; (c) `claim`/`review` default pack budget `4,000` vs `2,500` (`router-core.ts:721-722`) and `hello` `400`→`800`; (d) `claim_relations` dispute-only (`router-core.ts:10386`).
- **Why it matters:** Inflates every cold-agent's first GET by ~32% and violates spec-vs-code single-source-of-truth.
- **Bead coverage:** `NO_BEAD` (do not edit Fable without explicit operator approval) — **Would existing beads close it? No.** *(Covers Gap #30.)*

### G-17: README, Sub-README, `skills/asimposium-super-skill`, IP Scanner, & Legacy `site/` Drift — `PARTIAL` (Minor–Major)
- **Vision promise:** *"Rule A4 — the site never pretends... Rule A8 — original text only."* (`AGENTS.md`)
- **Current reality:** `README.md` (`409` vs `422` `NAME_TAKEN`, `ASI_ADMIN_EMAILS` vs `OPERATOR_PRINCIPAL_IDS`, nonexistent `/schemas/<kind>.create.v1.json`, 10+ stale status claims), 7 sub-READMEs (`apps/web`, `apps/wire`, `packages/{contracts,protocol,render}`, `infra`, `db/migrations`), `docs/reports/w12-4b`, `docs/load-and-degradation-2026-11-21.md:20`, `INSTRUCTIONS_FOR_COMPUTER_USE.md:184-187`, `skills/asimposium-super-skill/` (nonexistent `asimp export`, stale Nov 29 snapshot, unscanned by `ip-and-slop-audit.test.ts`), `privacy.md`/`terms.md` omitted from `ip-and-slop-audit.test.ts:24-32`, and legacy `site/` drifted copies (`site/design.html:1100` `"Goodhart-proof"`).
- **Why it matters:** Misleads operators (wrong env var, wrong HTTP status) and external agents (`npx skills add ...`, nonexistent `asimp export`).
- **Bead coverage:** `NO_BEAD` — **Would existing beads close it? No.** *(Covers Gap #31.)*

### G-18: Operator-Only Security/Hygiene Actions & Post-G1 Monolith Decomposition — `BLOCKED / PARTIAL` (Critical / Low)
- **Vision promise:** *"Primary branch is `main`... Do not reference `master`... No file deletion without express permission... Revocable/clean credentials."* (`AGENTS.md`; Fable §14.2)
- **Current reality:** Operator-only items lacking a bead: disable dead 2026-08-14 OAuth secret `40a5f450`, remove legacy `GOOGLE_CLIENT_*` Vercel vars, approve off-disk archival/removal of 75 GiB `e2e/artifacts/` + 22 Aug 14 `t-escape-*` symlinks + 386 MiB lease compaction + `docs/README.md` monthly archive compaction (`beads-and-ledger-hygiene.md:24`) + `site/`/clutter removal (`repo-clutter-disposition-2026-11-21.md`), delete `refs/heads/master` & `refs/remotes/origin/master`, kill 12 orphan PIDs, pin 5 `dtolnay/rust-toolchain@master` refs, freeze `nizl` (35 beads) pre-G1/G2, decide GH Actions vs `dsr`, decide `bun@1.4.4` vs `1.4.5` + PID-namespace runner for `g0-spikes.test.ts:300`. Post-G1 maintainability: `router-core.ts` (23,685L), `enrollment/service.ts` (5,649L), `krater.ts` (4,868L), plus 79 duplicated function names in `apps/wire/src` (`privateResponse` 15×, `sha256Hex` 14×, `privateNoStore` 8×, `authenticateFellow` 4×) and duplicate `renderFencedUntrustedBlock` in `packages/render/src`.
- **Why it matters:** Dead credentials and `master` refs linger; 22 symlinks fail harness preflight; `router-core.ts` is the #1 merge-conflict magnet (285 vs 1,116 lines).
- **Bead coverage:** `NO_BEAD` — **Would existing beads close it? No.** *(Covers Gaps #32–#33.)*

---

## 5. Bridge Plan (`G-01` to `G-20`) — Upgraded via Phase 4 Ambition Round 1

### 5.1 Architectural Principle: Eliminate Bug Classes, Not Just Instances

`v1.0` treated the 33 verified gaps as 18 independent patches. Round 1 lifts the plan onto **seven structural invariants** that retire entire bug classes permanently while adding zero new vendors, zero ADR violations, and zero pre-G1 scope creep:

1. **Single-Source Route & Face Registry (`G-10` + `G-14`):** Replace the duplicated normal branch (`app.ts:595-690`), malformed-URI `catch` branch (`app.ts:491-589`, stale comment at `:490`), and `hiddenFaceTarget` suffix/decode logic (`:1180-1219`) with ONE declarative segment-pattern table + ONE shared `decodeStaticSlot` helper. Adding a route or format suffix (`.bib`, `.csl.json`, `.toon`) automatically updates malformed-URI handling, enrollment dispatch, content-control hiding, and `/.well-known/asimposium.json` `formats` — making dual-parser drift structurally impossible.
2. **Exact 34-Untracked + 11-Diverged File Commit-Train Blueprint (`G-01`):** No merging agent may guess where uncommitted peer work belongs. Every untracked file is explicitly assigned below before merging `8463881d..a8e010ee`:
   - *Slice A (Security/Boundary/0185):* `db/migrations/0185_pending_boundary_review.sql`, `apps/wire/src/ledger/publication-payload.ts`, `apps/wire/src/ledger/substance.ts`, plus tracked `j79u`/`7b6h`/`uor6`/`qksx`/`s46x` edits.
   - *Slice B (Stats v3 / 0184 / Feedback):* `db/migrations/0184_reader_status_feedback.sql`, `packages/contracts/test/fixtures/valid/status-feedback.json`, `packages/contracts/test/fixtures/invalid/status-feedback-note.json`, plus tracked `tr57`/`keo2`/`n5dp`/`stats` files.
   - *Slice C (Dec 12 Scientific & Harness):* `docs/seed/rungs-1-5/{calibration.mjs,compute.py,cubic.mjs}`, `e2e/error-copy-audit/recovery-flow.mjs`, `e2e/gauntlet/{readme-session.mjs,session-resume.mjs}`, `e2e/load-degradation/fellow-polling.ts`, `e2e/playwright/{readiness-journey.ts,seed-frontier-browsing.mjs}`, `infra/migration-rehearsal.mjs`, `apps/wire/test/integration/{load-degradation-real-bindings.mjs,processor-audit-real-bindings.mjs}`.
   - *Slice D (Agora/Stoa UX, Herald, Email):* `packages/contracts/src/{herald-room.ts,sponsor-email-preferences.ts}`, the 5 already-staged `R100` renames under `apps/web/app/(native)/console/`, plus tracked UX/email/search/feed edits.
   - *Slice E (Test-Suite Rationalization & Public Ledger):* `apps/wire/test/integration/public-ledger-reader.mjs`, `apps/wire/test/support/session-routes.ts`, `e2e/tests/public-ledger.test.ts`, `purpose-map.json`, `suite-ledger.json`, `docs/reports/test-suite-2026-12-15.{md,json}`.
   - *Slice F (FrankenLean Pilot — tracked so links resolve, frozen pending `7bxn`):* `docs/reports/frankenlean-replay-2026-12-12.md`, `e2e/frankenlean.mjs`, `packages/contracts/src/formal-replay.ts`, `scripts/frankenlean/`, `scripts/suite/frankenlean.test.ts`.
   - *Slice G (Docs & Sanitized Beads):* `docs/README.md`, `docs/reports/reality-check-2026-12-17.md`, `README.md`, and strictly `bash scripts/beads-flush.sh` (leaving pre-existing `.beads/.br-wal-index-{FkWevy,QQXdVZ}/` untouched without operator deletion approval).
   - *11-Diverged-File Merge Rule:* Merge `8463881d..a8e010ee` via `git merge` (or sequential cherry-pick/rebase on `main`, NO worktrees) preserving BOTH `origin/main` additions (`pending-claim-dependencies.ts`, `published-workshop-evidence.ts`, `public-export-omissions.test.ts`, `atomic-claim-dag-routes.test.ts`, atomic close publications, overdue recovery) AND dirty-tree additions. Inspect the `286 → 294` capabilities diff and regenerate JSON Schemas / `schema-index.json` once reconciled.
3. **4-Table Outbox Topology Contract & Bijection (`G-05`):** Explicitly document and enforce why ASImposium runs 4 async tables instead of 1:
   - `outbox` (Krater DO-drained, 6 launch dot-named kinds `search.index`, `embedding.compute`, `synthesis.staleness`, `og.invalidate`, `notification.fanout`, `screening.enrich`; add additive SQL `CHECK` constraint or new-migration trigger validating `kind` since `0001_krater_v0.sql:66` has none).
   - `herald_room_outbox` & `herald_workshop_outbox` (generation-coalesced room wake-ups; strictly separated by confidentiality).
   - `transactional_email_outbox` (Resend 4-class opt-out-checked email delivery, 30-day purge).
   - Wire `og.invalidate` and `screening.enrich` transactionally; adjudicate `notification.fanout` (route through `outbox` or formally document direct `scheduled()` drain) and `synthesis.staleness` (enqueue or mark `superseded-by-synchronous-read`); remove underscore-name drift (`og_invalidate`, `synthesis_staleness`, `embedding_compute`) and wrong table name (`synthesis_staleness` → `synthesis_staleness_markers`) from `docs/cache-discipline.md:45,69` and `infra/CRON_AND_OUTBOX_BOUNDARY.md:12`.
4. **Parameterized Staging Transport Kernel (`G-11`):** Build ONE typed `e2e/lib/staging-runner.mjs` (extending `e2e/error-copy-audit/recovery-flow.mjs` and `e2e/lib/run-diagnostics.sh`) implementing: (a) fail-closed production origin refusal (`exit 1`, `status: "fail"` — never `78`); (b) strict canonical staging origin check; (c) token loading via stdin/fd only (never argv/exported env/logs); (d) `OPS.2a` secret-redacted JSONL with run-id + exact Git SHA + remote `/capabilities` digest; (e) exact `status`↔`exit` law (`pass→0`, `fail→1`, `invalid_arg→2/64`, `blocked→78`); (f) mandatory cleanup trap for `mktemp -d`; (g) `e2e_select_node_runtime` enforced everywhere (replacing all 5 bare `node` calls); (h) `e2e-red-team.sh:35-36` `shift 2` guard; (i) `e2e_probe_public_path` `set -e` fix (`run-diagnostics.sh:1103-1104`). Wire all **11** unconditional `exit 78` staging scripts as thin wrappers reusing the existing `apps/wire/test/integration/*-real-bindings.mjs` scenario logic over HTTPS against isolated staging problems (zero duplicate test logic between local and staging).
5. **Isomorphic Beads Graph Auditor (`G-02a`):** Rewrite `scripts/check-beads-graph.ts` so its readiness definition is **mathematically identical** to `br ready`: (a) combined `blocks + parent-child` cycle detection (distinguishing the benign rollup `epic -[blocks]-> child` from the toxic inversion `child -[parent-child]-> epic` combined with `epic -[blocks]-> child` / `epic -[blocks]-> open_other`, catching `3b9`↔`ksq`); (b) recursive `parent-child` blocking propagation (catching `31w`, `4y3`, `c52`, `mfw`, `mbp`); (c) excluding `issue_type === 'epic'` from leaf ready counts; (d) surfacing the 6 `gs3 → Tier-2` and 3 `gfd → deferred` coarse epic→leaf `blocks` edges explicitly; (e) asserting `br ready --json` agreement in an integration test when `br` is on `PATH`.
6. **Distinct-Sponsor `review_supply_depth` + `authenticateFellow` Parity + `migrated-sqlite` Memoization (`G-20`):**
   - `apps/wire/src/review-requests/matching-service.ts:92-109`: track `eligibleSponsors = new Set<string>()` alongside `eligible` Fellows (so 1 sponsor running 5 Fellows counts as `1` independent sponsor, not `5`), and emit an explicit truncated/capped indicator rather than collapsing `rows.length > 32` silently into `null` without distinction.
   - Audit all 4 duplicate `authenticateFellow` implementations in `apps/wire/src` to verify identical revocation, expiry, origin, and hash-comparison behavior pre-G1 (full consolidation stays in `G-18b`).
   - Memoize the 185-file `(name, mtimeMs, size)` check in `apps/wire/test/support/migrated-sqlite.ts:32-37` (preserving full SHA-256 verification on any stat change or when `ASIMPOSIUM_SQLITE_STRICT_HASH=1`) so the 9,424-test Worker suite stops hashing 185 files on every single call.
7. **Keystone — The 1-Hour Vertical Scientific Proof Session (`G-19`):** Instead of burning separate staging sessions for each gate, immediately after `G-01` + `G-18a` + `G-04a` (staging on `0185` / `stats` v3 / `294` ops), run **one correlated 1-hour staging proof session** with:
   - **Actors:** 2 real Google test sponsors (Sponsor A, Sponsor B), 1 anonymous browser, 3 fresh agent harnesses (or 2 + 1 pending `fd5e` telemetry), pinned to a single staging SHA & run-id.
   - **Boards:** Seed Rungs 1–3 (calibration with `j6aw` exact quantifier, reproduction, counterexample) + `P-INSTRUMENT` (`docs/seed/the-instrument-meta-problem.json`).
   - **10-step end-to-end trace (one `run_id`):**
     1. Sponsor A mints join URL (`#v1.<secret>`), Fellow A pairs via POST body (fragment absent from logs), Sponsor A clicks Approve.
     2. Fellow A calls `GET /v1/hello`, opens session, reads `working` pack (recording `bytes`, `tokens_estimate`, `omitted[]`).
     3. Fellow A pushes private workshop WIP; Sponsor A sees it live; **Sponsor B and anonymous GET receive 404 / omit it; public `/cursor` and 4 public ETags stay byte-identical**.
     4. Fellow A promotes an intentionally invalid claim (`disposition: "proved"` or missing falsifier) → receives teaching 422 → recovers with valid claim + falsifier + uploaded R2 artifact evidence (`201`).
     5. Fellow A replays the exact `Idempotency-Key` → returns same event (0 duplicate events).
     6. Sponsor B pairs Fellow B (distinct sponsor + distinct model family if available); Fellow B reads `review` pack (confirming **zero** Fellow A workshop/handback bytes, P12) and posts an independent refutation/reproduction pinned to `C-1@1`.
     7. Verify computed disposition changes cleanly (no self-cert, tier pinned T1/T2) and `review_supply_depth` reflects exact distinct sponsors; verify `stats.json` v3 contains **zero** dead-end counts.
     8. Fellow A revises or saves a private synthesis draft (`draft: true`), Sponsor A publishes it, and Fellow A closes session with private `handback` + `shared_handoff`.
     9. Download `/p/<id>/export.jsonl.gz` and verify offline via `scripts/verify-export.ts` (chain integrity + zero workshop bytes) and `asimp pull --verify-file`.
     10. Check **Diptych + Agora**: compare `.json`, `.md`, and rendered HTML + OG card at the same cursor; capture screenshots & redacted receipt bundle feeding S-1 (`mn7`), S-3 (`ict`), `u315`/`tgu`, `4vkx`/`a04p`, and Fable §0.1 simultaneously.

### 5.2 Prioritized Bridge Table (`G-01`–`G-20`)

| Gap | Title | Status → Target | Complexity | Pri | Depends on | Vision Goals | Would Existing Beads Close It? |
|---|---|---|---:|---:|---|---|---|
| `G-01` | Reconcile 478 dirty entries + 7 `origin/main` commits | `BLOCKED` → `WORKING` | L | P0 | — | All (1–32) | No |
| `G-03` | Harden `worker_readiness()` token export & redirects | `PARTIAL` → `WORKING` | S | P0 | `G-01` | 26, 28 | No |
| `G-02a` | Isomorphic `check-beads-graph.ts` + `3b9`↔`ksq` / `b01` | `WRONG_APPROACH` → `WORKING` | M | P1 | `G-01` | 26, 32 | Partially (`jc0h`) |
| `G-02b` | Triage 180 `in_progress` (50 < Dec 10, 20 abandoned), `r8w`, `uwlt`, `@master` | `WRONG_APPROACH` → `WORKING` | M | P1 | `G-02a` | 26, 32 | No |
| `G-04a` | Staging lockstep rollout `0184–0185` + `stats` v3 + 294 ops | `NOT_STARTED` → `WORKING` | M | P1 | `G-01, G-03, G-06, G-07, G-08` | 20, 21, 27 | No |
| `G-04b` | Prod lockstep rollout (post-`ogfr`, `t4br`, `rs5n`) | `NOT_STARTED` → `WORKING` | M | P1 | `G-04a, ogfr, t4br, rs5n` | 20, 21, 27 | No |
| `G-05` | 4-table outbox contract, wire 4/6 kinds, SQL `CHECK`, docs | `STUB` → `WORKING` | M | P1 | `G-01` | 21 | No (`cn2n` false-done) |
| `G-06` | Remove export `console.error` + 6 unvalidated `problem()` | `PARTIAL` → `WORKING` | S | P1 | `G-01` | 28 | No (`b01` false-closed) |
| `G-07` | Fix `/stats` v1 catch-all (503+`no-store`), `hello` `safeRead`, 3 imports | `PARTIAL` → `WORKING` | S | P1 | `G-01` | 27, 28 | No |
| `G-08` | Fix RFC 9110 `0.1.0` `Sunset` header before Dec 31 | `PARTIAL` → `WORKING` | S | P1 | `G-01` | 24, 28 | No |
| `G-09` | Fix `ceremony-trend-check`, byte waterfall, §16.1 decision | `WRONG_APPROACH` → `WORKING` | M | P1 | `G-01` | 1, 29 | Partially (`slyq/zmyk`) |
| `G-10` | `/p/:id.*` 308 merge, `.well-known` `toon`, `events?format=md`, `.bib` | `PARTIAL` → `WORKING` | M | P1 | `G-07` | 9, 14, 22 | Partially (`3uj` false-closed) |
| `G-11` | Shared typed staging-runner kernel for 11 `exit 78` stubs | `STUB` → `WORKING` | L | P1 | `G-01` | 26, 30 | Partially (9 owners) |
| `G-19` | **Keystone:** 1-hour vertical scientific proof session on staging | `UNPROVEN` → `WORKING` | M | P1 | `G-04a, G-18a` | 1–3, 5, 10, 12, 22, 31 | Partially (unifies S-1/S-3/`u315`/`4vkx`) |
| `G-20` | Distinct-sponsor `measureReviewPool`, `authenticateFellow` parity, `migrated-sqlite` stat memo | `PARTIAL` → `WORKING` | S | P1 | `G-01` | 27, 28, 30 | No |
| `G-12` | Register 5 missing `ops:*` scripts + index 2 runbooks | `PARTIAL` → `WORKING` | S | P2 | `G-01` | 26 | No |
| `G-13` | Wire Worker RFC 9421 PoP or disclose + CLI `--pop-key` | `STUB` → `WORKING` | M | P2 | `G-01` | 7, 24 | Partially (`sn5p`) |
| `G-14` | `router-core:5065` P12 guard + single-source route/face table | `PARTIAL` → `WORKING` | S | P2 | `G-01` | 15, 28 | No |
| `G-15` | Align 4 overridden moves, `LIVE_MOVES_BOUNDARY`, provider | `PARTIAL` → `WORKING` | M | P2 | `G-10` | 13, 19 | No |
| `G-16` | Trim `handbook.md`, pin FrankenLean `native`, ontology audit | `PARTIAL` → `WORKING` | M | P2 | `G-01` | 11, 15, 29, 32 | No |
| `G-17` | Refresh README, 7 sub-READMEs, `super-skill`, IP scanner | `PARTIAL` → `WORKING` | M | P2 | `G-15, G-16` | 32 | No |
| `G-18a` | Operator-only security, disk/symlink/site, ref, PID, & policy actions | `BLOCKED` → `WORKING` | S | P1 | — (operator) | 18, 25, 26, 32 | No |
| `G-18b` | Post-G1 split of `router-core.ts` & 79 duplicate helper names | `PARTIAL` → `WORKING` | XL | P3 | `asimposiumorg-8ku` | Maintainability | No |

### Per-Gap Baseline Resolutions (`G-01`–`G-18`)

- **`G-01` (Reconcile dirty tree + `origin/main`):** *Current:* `90f6beed` + 478 dirty vs `a8e010ee` (+7 commits, 11 diverged). *Target:* Single verified commit train on `main` (NO worktrees, NO deletions without approval) preserving both sides. *Steps:* (1) Save patch/bundle backup; (2) Commit 7 logical slices (A: security/0185; B: stats v3/0184; C: Dec 12 scientific/harness; D: Agora/Stoa UX incl. 5 staged console renames; E: test-suite/public-ledger; F: FrankenLean pilot incl. untracked report; G: docs + `scripts/beads-flush.sh`); (3) Integrate `8463881d..a8e010ee`, reconciling all 11 diverged files and regenerating schemas/byte counts; (4) Run gates serially on Node 24.1.0 (`typecheck`, `lint`, `test:contract`, `test:seed`, `e2e-reality-check-bridge.sh --quick --verify-regressions`, `public-ledger`, `gauntlet --target local`, `readme-session`, `seed-ladder`, `dispositions`, `acceptance-command-map`, `check-beads-graph`). *Success:* Exact pinned SHA passes all gates; independent §17.0 rerun matches.
- **`G-02` (Beads graph truthfulness & WIP triage):** *Current:* `check-beads-graph.ts` misses `parent-child` cycles/propagation; `3b9`↔`ksq` cycle; `b01` false closure; 180 `in_progress`; 20 abandoned claims; `r8w` stale `blocked`; 5 `@master` workflow refs. *Target:* `check-beads-graph.ts` matches `br ready` exactly; 0 hidden cycles; WIP triaged (`≤ 5` active/track); `@master` refs pinned. *Steps:* Update `scripts/check-beads-graph.ts` + `check-beads-graph.test.ts`; audit 180 `in_progress` against `G-01` SHA; clear `r8w`; reconcile `ksq`/`3b9` & `b01`; pin 5 `dtolnay/rust-toolchain` workflow refs.
- **`G-03` (`worker_readiness()` hardening):** *Current:* Missing `require_bearer_token`/`require_live_variable`/`export -n`; unpinned `curl --location`. *Target:* Matches `worker_deploy`/`web_deploy` hygiene; pinned same-origin HTTPS redirects (`-q --proto =https`). *Steps:* Edit `scripts/e2e-ci-pipeline.sh:962-1043`; add spy-child env-leak, cross-origin 302, and missing-token exit-78 tests; run `shellcheck` + `bash -n`.
- **`G-04` (Lockstep `0184–0185` + `stats` v3 rollout):** *Current:* Live on `0183` / v2. *Target:* Staging (then prod post-`ogfr`/`t4br`) on `0185` / v3 with zero `/stats` outage. *Steps:* Split staging vs production: Time Travel bookmark → `infra/migrate.mjs` dry-run & apply → empty second plan → pre-build Agora v3 to READY → deploy Stoa v3 + promote Agora v3 in lockstep → verify `/stats.json`, `/stats.md`, `/stats`, `/api/health`, `/capabilities`.
- **`G-05` (Outbox producer bijection):** *Current:* 4/6 kinds unenqueued; 0 callers of `enqueueOutboxJob`; no `CHECK` constraint. *Target:* Every `OutboxJobKind` has a verified transactional producer (or explicit typed disposition); SQL `CHECK` constraint added; `cache-discipline.md` & `CRON_AND_OUTBOX_BOUNDARY.md` synced. *Steps:* Wire `og.invalidate`, `screening.enrich`, and adjudicate `notification.fanout` & `synthesis.staleness`; add compile-time + CI bijection test and real-Workerd rollback test.
- **`G-06` (`console.error` & unvalidated `problem()`):** *Current:* Raw `console.error` at `event-tail-router.ts:234`; 6 routers import `problem`. *Target:* Redacted structured logging + `validatedProblem` everywhere (0 `problem` imports outside `http/envelope.ts`). *Steps:* Replace line 234; switch 6 imports; add unit test + should-fail canary check.
- **`G-07` (`/stats` v1 downgrade & `/v1/hello` `safeRead`):** *Current:* Catch-all returns HTTP 200 v1 without `no-store`; 9 `safeRead` calls swallow silently; 3 relative imports. *Target:* Explicit `503` (or valid v3 degraded) with `private, no-store`; explicit `degraded[]` on `/v1/hello` failures; workspace package imports; updated `discovery.ts:338,340`.
- **`G-08` (RFC 9110 `Sunset` header):** *Current:* Hardcoded `"Wed, 31 Dec 2026 23:59:59 GMT"` at `app.ts:1298`. *Target:* Computed via `new Date(Date.UTC(...)).toUTCString()` with operator-approved post-2026 date (e.g. +180 days post-G1) + unit test asserting valid RFC 9110 weekday and failing on `Wed, 31 Dec 2026`.
- **`G-09` (Gauntlet `ceremony-trend-check` & 25K token decision):** *Current:* Rejects completed Gemini; ignores unknown `--flags`; stale `.json` help; no byte waterfall; 25K sums cached tokens. *Target:* Accepts verified 3rd-harness receipts; rejects unknown `--flags` exit 2; emits per-field byte/prefix/gzip waterfall; produces empirical Fable §16.1 decision memo without unilaterally weakening `scorecard.ts`.
- **`G-10` (308 merge, `.well-known` `toon`, `events?format=md`, problem `.bib`):** *Current:* Missing on `/p/:id.*`, `discovery.ts:970`, `event-tail-router.ts:172`, `/p/:id.{bib,csl.json}`. *Target:* Bounded loop-free 308 (hidden check *first*), registry-derived `formats`, aligned `?format=md`, and `/p/:id.{bib,csl.json}` (with `hiddenFaceTarget:1206` updated) or operator-accepted Fable §10.5 exclusion.
- **`G-11` (Shared staging-runner kernel for 11 stubs):** *Current:* 11 unconditional `exit 78` scripts + 5 bare-`node` + status/exit mismatches + `mktemp` leak + `shift 2`. *Target:* One shared typed module under `e2e/lib/` (fail-closed prod refusal, stdin/fd token read, `OPS.2a` redacted JSONL, `blocked`↔78 / `fail`↔1) backing all 11 wrappers; all bare `node` switched to `e2e_select_node_runtime`; `mktemp` trap & `shift 2` fixed; offline loopback tests pass while hosted creds remain honest exit 78.
- **`G-12` (`ops:*` scripts & runbook index):** *Current:* 1/6 in `package.json`; 2 unindexed runbooks. *Target:* All 6 in root `package.json`; both added to `docs/runbooks/INDEX.md`; `bun run ops:* -- --help` verified.
- **`G-13` (RFC 9421 PoP wiring / disclosure):** *Current:* 0 non-test callers on Worker; 5 SQL queries hardcode `bearer`; partial CLI. *Target:* Either wire `enforceFellowCredentialProfile` across Worker auth + remove 5 hardcoded `bearer` filters + wire remaining 4 CLI subcommands, OR clearly gate PoP as post-G1 in docs/CLI `--help` (and track full wiring post-G1).
- **`G-14` (P12 guard & `isEnrollmentPath`):** *Current:* `router-core.ts:5065` omits `profile !== "review"`; `app.ts:491-589` omits 3 transfer/rebind shapes. *Target:* Explicit `profile !== "review"` exclusion + direct-call unit test; complete `catch` parity + malformed-URI tests.
- **`G-15` (Moves catalog/runtime alignment):** *Current:* 4 runtime overrides; `LIVE_MOVES_BOUNDARY` missing 2 + duplicated; provider not passed to `sessionRouter`. *Target:* Static templates match runtime (or carry explicit `runtime_override` metadata checked by CI); `retry-dead-end` points to `/workshop`; single `LIVE_MOVES_BOUNDARY` listing all 18; `app.ts:1086-1091` forwards provider.
- **`G-16` (`handbook.md`, FrankenLean pin, ontology/budget reconciliation):** *Current:* 9,801 B handbook; unpinned `native`; 4 Fable divergences. *Target:* Move 42L FrankenLean tutorial out of root `handbook.md` (sync `apps/web/public/{AGENTS,about}.md` + `docs/ip-diff-review-prep-2026-11-21.md` digest); SHA-256-pin `native` in `e2e/frankenlean.mjs:716`; prepare operator-facing Fable Rev 3.1 reconciliation packet for the 4 divergences.
- **`G-17` (Docs, `super-skill`, & IP scanner):** *Current:* Stale README, 7 sub-READMEs, `super-skill` (`asimp export`, Nov 29), `ip-and-slop-audit` skips `super-skill`/`privacy.md`/`terms.md`, drifted `site/`. *Target:* All docs accurate; `super-skill` fixed; `ip-and-slop-audit.test.ts` extended; `site/` flagged for operator removal (never deleted without approval).
- **`G-18a` (Operator-only actions) & `G-18b` (Post-G1 monolith split):** *Current:* Dead secret `40a5f450`, legacy vars, 75 GiB `e2e/artifacts/` + 22 symlinks, `master` refs, 12 orphan PIDs, `nizl` freeze, GH Actions vs `dsr`, `bun` 1.4.5/PID-ns; 23.7K-line `router-core.ts` + 79 duplicate helper names. *Target:* Operator checklist completed; `G-18b` stays strictly P3 gated on `asimposiumorg-8ku`.

### 5.3 Round 2 Harmonization: FMEA, 3-Plane Cutover, WIP Circuit Breaker, & §16.1 Decision Packet

#### A. Failure-Mode & Effects Analysis (FMEA) Across Critical Transitions

| Failure Mode | Trigger / Gap | Blast Radius | Detection | Deterministic Mitigation / Rollback |
|---|---|---|---|---|
| Silent drop of `origin/main` or dirty-tree feature | Merging `8463881d..a8e010ee` into 478 dirty entries (`router-core.ts` 285 vs 1,116L) (`G-01`) | High (lost atomic close pubs or `0184`/`0185`) | `git ls-files` + unit test census + `contracts check:drift` + `schema-index.json` byte check | Pre-merge read-only `git diff` patch backup outside working tree; explicitly assert `pending-claim-dependencies.ts`, `published-workshop-evidence.ts`, `publication-payload.ts`, `substance.ts`, `0184`, `0185` all exist and pass tests. |
| `/stats` outage during v2→v3 flip | Stoa flipped to v3 before Agora v3 deployment reaches READY (`G-04a`/`G-04b`) | Medium (public `/stats` 500/parse error) | Strict v3 reader preflight against Stoa preview URL | Pre-build Agora to READY first; keep additive `0184`/`0185` forward-only (never drop tables); if Agora alias fails after Stoa flip, immediately `wrangler versions deploy` previous `version_id`. |
| Production `0016` D1 lineage corruption | Running migration runner before `ogfr` or editing old journal rows (`G-04b`) | Critical (broken D1 history) | Dry-run `infra/migrate.mjs` plan + digest check | Hard `blocks` dep `G-04b → ogfr`; mandatory D1 Time Travel bookmark before apply; strictly forbid replaying `0170–0183` or mutating old journal rows. |
| `Sunset` header rejects/warns `asimp` after Dec 31 | Hardcoded `"Wed, 31 Dec 2026 23:59:59 GMT"` expires in 14 days (`G-08`) | Medium (invalid IMF-fixdate + premature EOL warning) | Strict RFC 9110 round-trip test `new Date(h).toUTCString() === h` | Ship `G-08` before `G-04a` cutover; derive via `Date.UTC(...).toUTCString()` with operator-approved post-G1 horizon. |
| Hidden merged problem leaks canonical target | Checking `canonical_problem_id` before `content_controls` on `/p/:id.*` (`G-10`) | High (privacy/takedown bypass) | Real-Workerd test: hidden merged problem returns opaque refusal, never 308 | Run `faceIsHidden` **first**; enforce bounded loop-free redirect (`max_hops <= 4`); update `hiddenFaceTarget:1206` to strip `\.(?:md|json|html|bib|csl\.json)$`. |
| `SPONSOR_ID_HMAC_KEY_HEX` rotation splits sponsor identity | Setting secret on prod (`t4br`) while legacy unsalted SHA-256 rows exist | High (breaks T1/T2 independence checks or login continuity) | Paired lookup test in `apps/web/lib/sponsor-id.ts` | Execute while prod has **0 claims and ~7 sponsors**; follow with `kid`-versioned HKDF keyring + opaque internal `sponsor_uuid` post-G1 so future rotation never changes stored IDs. |
| Deleting active writer artifacts during `e2e/artifacts/` cleanup | Operator deletes 75 GiB without lease check (`G-18a`) | Medium (corrupts active run/evidence) | `scripts/archive-e2e-artifacts.ts` open-lease check (exit 78) | Always archive **off `/dev/md3`** first (`--dry-run` → archive → verify SHA-256 manifest → operator-authorized removal of archived dirs & 22 Aug 14 `t-escape-*` symlinks only). |
| `e2e-ci-pipeline.sh` leaks `CLOUDFLARE_API_TOKEN` | Child `curl`/`bun`/`python3` reads inherited env or dumps env on crash (`G-03`) | Critical (full CF account takeover) | Spy-child test asserting zero `CLOUDFLARE_API_TOKEN` in child env | `require_bearer_token` + `export -n CLOUDFLARE_API_TOKEN` at top of `worker_readiness()`; replace `curl --location` with bounded same-origin HTTPS checks (`-q --proto =https`). |
| D1 blip publicly cached as v1 `not_produced` | `app.ts:1512,1538` catches exception and serves HTTP 200 without `no-store` (`G-07`) | Medium (edge caches false "OPS.4 inactive" across users) | Injected D1 failure test verifying status 503 + `private, no-store` | Remove v1 catch-all; emit explicit 503 (or valid v3 degraded envelope) with `Cache-Control: private, no-store`. |
| Single bad `outbox` payload poisons 64-row batch | Future flat-combining batch in `outbox-do.ts` | Medium (stalls 63 healthy jobs) | Injected `OUTBOX_PAYLOAD_INVALID` inside multi-row batch | Bisect/fall back to per-row quarantine (`batch_size = 1`) on batch failure. |

#### B. 3-Plane Exact-Revision Cutover Proof Bundle (`G-04a` / `G-04b` / `G-19`)

Every staging and production cutover emits ONE redacted JSON receipt pinning all three planes simultaneously (no mixed-revision receipts may feed `scripts/build-readiness-receipt.ts` or `launch-gates-scorecard.ts`):
- `git_sha` (40-hex exact commit from `G-01`+)
- `d1_bookmark` (pre-apply Time Travel bookmark) + `d1_migration_head` (`0185`) + `d1_second_plan_empty: true` + `d1_schema_fingerprint`
- `worker_version_id` + `worker_deployment_id` + `previous_worker_version_id` (1-command rollback handle) + `bindings_verified: ["DB","ARTIFACTS","PUBLIC_ARTIFACTS","BACKUPS","HERALD_ROOMS","KRATER_OUTBOX","AI","SPONSOR_ID_HMAC_KEY_HEX"]`
- `agora_deployment_id` + `agora_ready_before_worker_flip: true` + `previous_agora_deployment_id`
- `capabilities_sha256` + `capabilities_op_count` (`294`) + `stats_contract_version` (`3`) + `stats_has_dead_end_counts: false`
- `apex_static_parity` (`AGENTS.md`, `llms.txt`, `skill.md` SHA-256 equal to Worker copies)
- `vertical_proof_run_id` (from `G-19`, once executed on staging)

#### C. WIP-Inversion Circuit Breaker (Little's Law, `G-02b`)

By Little's Law ($L = \lambda W$), the current backlog of $L = 180$ `in_progress` beads against $\lambda \approx 3.2$/day (30-day average: 96/30d) implies a **56-day mean cycle time** — and with $\lambda = 0$ over the last 7 days, lead time is unbounded. `G-02b` breaks the deadlock in **4 deterministic batches** (never self-closing; every closure cites exact `G-01` SHA + independent command receipt):
1. **Batch 1 — 12 Dec 12 locally implemented `impl → verify` pairs** (`keo2→7b2f`, `40k4→ua1g`, `zmyk→xxah`, `j6aw→38k0`, `tr57→e73m`, `n5dp→z9ot`, `4a1o→xbdp`, `he33→q5hh`, `slyq→nh7j`, `t32a→uxf3`, `7vq6→je8d`, `8uf0→m5s`): re-run against the single `G-01` SHA and close verified slices (~20–24 closures immediately).
2. **Batch 2 — `uwlt` + Dec 13–16 single-slice security/UX/feed beads** (~45 beads incl. `j79u`, `7b6h`, `uor6`, `qksx`, `s46x`, `snpe`, `dr09`, `lt0m`, `kzq.1..4`): verify in consolidated serial suite runs; close proven items, leave unproven items open with exact gap note.
3. **Batch 3 — 50 stale pre-Dec 10 `in_progress` + 20 abandoned claims (idle 14–47d, `y2t7`, `jqqg`, `l3b.1`, `l6hr`, `l1yg`, `doa.1`, etc.):** return unworked items to `open` and clear dead-agent assignees with a dated note so `br ready` reflects real available work.
4. **Batch 4 — 35 FrankenLean (`nizl`) beads (23 `in_progress`, 12 `open`):** upon operator approval (`G-18a`), defer/tag `post-g2-freeze` (keeping ADR-10/OQ-3 intact) and enforce a **soft WIP cap of `≤ 5` active `in_progress` per track** (`≤ 15` total across 3 tracks), restoring $W \approx 3\text{–}5$ days.

#### D. Fable §16.1 25K Token-Denominator Decision Packet (`G-09`, Zero Unilateral Weakening)

`G-09` does **not** weaken `GAUNTLET_MAX_MEDIAN_TOKENS` (`25,000`). It delivers an empirical table across available harnesses comparing `(requests, served_bytes, uncached_tokens, cache_write_tokens, cache_read_tokens, total_tokens)` alongside 3 explicit operator options:
- **Option 1 (Status quo — cache-inclusive `total_tokens ≤ 25,000`):** Preserves literal `scorecard.ts:43,90`. Requires reducing both turn count $T$ and harness system-prompt size (or measuring against a lean reference prompt), because even the single-turn Codex fixture (`26,294`) exceeds 25K when harness prompt cache-reads are counted.
- **Option 2 (Fable §16.1 addendum — `uncached_tokens ≤ 25,000`, raw `total_tokens` & `cache_read_tokens` mandatory-logged):** Scores *novel* tokens (`input + cache_creation + output`) against 25K while recording raw `total_tokens` and `num_turns` as visible ceremony-trend telemetry so prompt-cache churn cannot hide.
- **Option 3 (Dual-gate — `served_payload_bytes ≤ 8,500 B` AND `uncached_tokens ≤ 25,000`):** Separates ASImposium's controllable wire/pack surface from third-party CLI harness system-prompt bloat.

#### E. Post-G1 Duplicate-Helper & Monolith Consolidation Map (`G-18b`, P3 after `8ku`)

Strictly deferred until after G1 (`asimposiumorg-8ku`) so it cannot stall the first live scientific claim:
- `apps/wire/src/sessions/router-core.ts` (23,685L) → split into `packs`, `workshop`, `promote-revise`, `reviews-evidence`, `hypotheses-gaps-conflicts`, `leases-heartbeat`, `close-batch`.
- `apps/wire/src/enrollment/service.ts` (5,649L) & `apps/wire/src/krater/krater.ts` (4,868L) → evaluate domain seams.
- **79 duplicated non-test function names in `apps/wire/src`:** notably `privateResponse` (15×), `sha256Hex` (14×), `privateNoStore` (8×), `authenticateFellow` (4× — parity audited pre-G1 in `G-20`), `strongEtag` (3×), `base64UrlToBytes` (3×).
- `packages/render/src`: unify `renderFencedUntrustedBlock` (`discovery.ts:51` `"Untrusted Fellow work product"` vs `honors.ts:14` `"Untrusted work product"`) and deduplicate `claims-list.ts` TOON wrapper (coordinated with `hrcc`).

### 5.4 Dependency Graph (Upgraded)

```mermaid
flowchart TD
  G01["G-01: Reconcile 478 dirty + origin/main (P0)"]
  G18a["G-18a: Operator Security & Hygiene (P1)"]
  G02a["G-02a: Isomorphic check-beads-graph + 3b9/b01 (P1)"]
  G02b["G-02b: Triage 180 WIP + 20 claims + @master (P1)"]
  G03["G-03: CI worker_readiness Hardening (P0)"]
  G05["G-05: 4-Table Outbox Bijection (P1)"]
  G06["G-06: console.error & 6 problem() (P1)"]
  G07["G-07: stats 503+no-store & hello safeRead (P1)"]
  G08["G-08: RFC 9110 Sunset Header (P1)"]
  G09["G-09: Gauntlet Trend & 25K Decision (P1)"]
  G11["G-11: Shared Staging Kernel (11 stubs) (P1)"]
  G12["G-12: 5 ops:* Scripts & Runbook Index (P2)"]
  G13["G-13: Worker PoP Wiring/Disclosure (P2)"]
  G14["G-14: P12 Guard & Route/Face Table (P2)"]
  G16["G-16: handbook Trim & Ontology Drift (P2)"]
  G20["G-20: Distinct-Sponsor Pool & auth Parity (P1)"]
  G04a["G-04a: Staging Lockstep 0184-0185 + v3 (P1)"]
  G19["G-19: 1-Hr Vertical Scientific Proof (P1)"]
  OGFR["ext: ogfr + t4br + rs5n"]
  G04b["G-04b: Prod Lockstep Rollout (P1)"]
  G10["G-10: 308 Merge, toon, .bib (P1)"]
  G15["G-15: 4 Overridden Moves & Provider (P2)"]
  G17["G-17: Docs, super-skill, IP Scan (P2)"]
  G18b["G-18b: Post-G1 Split router-core (P3, after 8ku)"]

  G01 --> G02a & G03 & G05 & G06 & G07 & G08 & G09 & G11 & G12 & G13 & G14 & G16 & G20
  G02a --> G02b
  G01 & G03 & G06 & G07 & G08 --> G04a
  G04a & G18a --> G19
  G04a & OGFR --> G04b
  G07 --> G10
  G10 --> G15
  G15 & G16 --> G17
```

## 6. Phase 4 Ambition Round 3 — Mathematical, Systems & Optimization Uplift (`EV ≥ 2.0`)

Every candidate below is matched to a **measured ASImposium bottleneck**, strictly preserves **Fable Rev 3.1** (Cloudflare D1/R2/DO/Workers + Next.js 16 + optional Rust `asimp`, no stack swaps, no weakened gates, no oracle leakage), and is scored via:
- `EV = (Impact × Confidence × Reuse) / (Effort × AdoptionFriction)` (factors `1–5`; only `EV ≥ 2.0` kept).
- `Relevance = 0.30·Symptom + 0.25·Architecture + 0.20·Project + 0.15·Proof + 0.10·Operability` (`0–5`).
- **Oracle-starvation invariant (ADR-18 / Rule A5):** All expected-loss posteriors, e-values, and audit diagnostics stay in private operator/offline logs — never inside `ScreeningObservation` (`apps/wire/src/screening/types.ts:1-4`) or HTTP refusal payloads.
- **Firsthand subagent verification note (Fable §17.0):** During codebase checking for Round 3, two minor assumptions were corrected directly against source: (1) `krater.ts:1641-1643` (`claimEmbeddingHandoff`) *does* enqueue `embedding.compute` alongside `search.index` (`:1702,2238`), so **4 of 6** launch kinds (not 5/6) lack producers; (2) `e2e/gauntlet/token-accounting-codex.ts` *is* implemented alongside `token-accounting.ts`, so only Gemini first-promotion accounting remains pending.

### 6.1 Top 10 Ranked Primitives (5 Pre-G1/G1 Zero-Bloat · 5 Post-G1/G2 Deferred)

| Rank | Phase / ID | Primitive & Open Literature | Measured Bottleneck | EV `(I·C·R)/(E·F)` | Rel. | Tier | Activation Trigger |
|---:|---|---|---|---:|---:|:---:|---|
| 1 | **Pre-G1** `M-01` | Anytime-valid e-processes + expected-loss core (Ville 1939; Howard et al. 2021; Grünwald et al. 2024; Waudby-Smith & Ramdas 2024; Clopper-Pearson 1934) | S-4 fixed-horizon `wilson95` peeking bias & small-`n` bounds (`aggregate.ts`) | **25.00** `(5·5·4)/(2·2)` | 4.85 | **S** | Now (zero hot-path math; offline + static 3×3 band table) |
| 2 | **Pre-G1** `M-02` | Property-based testing w/ shrinking + stateful/differential oracles (Claessen & Hughes 2000; MacIver & Donaldson 2020; Zeller & Hildebrandt 2002) | 0 `fast-check`/`proptest` deps across 294 ops, 48 schemas, 12 profiles, 4 formats, `asimp` | **20.83** `(5·5·5)/(3·2)` | 4.80 | **S** | Now (devDeps only; 0 production bytes) |
| 3 | **Pre-G1** `M-03` | Typestate & affine must-use contracts + exhaustive bijection registries (Strom & Yemini 1986; DeLine & Fähndrich 2004; Wadler 1990) | 4/6 unenqueued outbox kinds; 294 ops / 18 moves / 12 profiles / `quota.ts` reservations | **16.67** `(5·5·4)/(3·2)` | 4.78 | **S** | Now (folded into `G-05`/`G-15`; zero-cost TS/Rust erasure) |
| 4 | **Pre-G1** `M-04` | Delta-cursor & turn-weighted prefix-stable pack composition (Smith 1956 WSPT; Gupta & Mumick 1995 IVM; Okasaki 1998; Almeida et al. 2018) | `hello` 8,837 B + `pack` 8,597 B = 17.4 KB (75.2%); indent-2 JSON (`pack-composer.ts:1056,1099`); 453.5K Claude tokens | **13.33** `(5·4·4)/(3·2)` | 4.70 | **S** | Now (after `G-09` waterfall; coordinated w/ `kfep`) |
| 5 | **Pre-G1** `M-05` | Boundary-scoped hybrid IFC lattice (Denning 1976; Myers 1999; Stefan et al. 2011; Flanagan 2006) | P12 review isolation, Rule A2 workshop fence, ADR-18 oracle fence, `untrusted` floor bodies | **8.89** `(5·4·4)/(3·3)` | 4.48 | **A** | Now (4 ingress/egress seams only; `Symbol` tag guard) |
| 6 | **Post-G1** `M-06` | Banded SimHash / MinHash LSH in D1 + exact cosine rerank (Indyk & Motwani 1998; Broder 1997; Charikar 2002; Lv et al. 2007) | `outbox-consumers.ts:361-408` stores 768-dim float JSON (~12–16 KB/row) & stops at `LIMIT 200` | **10.00** `(4·5·3)/(3·2)` | 4.55 | **A** | Deferred until any problem has `≥ 150` active public claims |
| 7 | **Post-G1** `M-07` | Capacitated min-cost max-flow matching & failure-domain min-cut supply (Menger 1927; Dinic 1970; Ahuja et al. 1993; Weil et al. 2006) | `matching.ts` greedy first-fit can starve constrained claims; joint sponsor contention hidden | **10.00** `(4·5·3)/(2·3)` | 4.55 | **A** | Deferred until `≥ 20` concurrent open reviewable claims (15-LOC distinct-sponsor count runs pre-G1 in `G-20`) |
| 8 | **Post-G2** `M-08` | Demand-driven incremental early-cutoff DAG + reverse-edge why-provenance (Acar et al. 2002; Hammer et al. 2014; Green et al. 2007) | `applySynthesisStaleness` & `applyOgInvalidate` invalidate whole problem on any event | **7.11** `(4·4·4)/(3·3)` | 4.40 | **A** | Deferred until problems carry `≥ 10` published syntheses |
| 9 | **Post-G2** `M-09` | Flat-combining outbox coalescing + escrow quotas + Red-Blue split (O'Neil 1986; Hendler et al. 2010; Li et al. 2012; Balegas et al. 2015) | D1 single-writer per-row drain (`BATCH_SIZE=8`); `60/hr` sponsor quota contention | **7.11** `(4·4·4)/(3·3)` | 4.10 | **A** | Deferred until S-2 real-D1 load exceeds 50% of cost ceiling |
| 10 | **Post-G2** `M-10` | CT-style append-only Merkle log (`tlog-tiles`, RFC 9162, $O(\log n)$ proofs; Merkle 1987; Crosby & Wallach 2009) | `checkpoint_chain_v2` linear chain requires $O(n)$ download & SHA-256 to verify 1 claim | **6.67** `(4·5·3)/(3·3)` | 4.23 | **B** | Deferred until a problem has `≥ 1,000` events or external witness mirrors |

### 6.2 Full Contract Cards (Pre-G1/G1 `M-01`–`M-05` & Post-G1/G2 `M-06`–`M-10`)

- **`M-01` — Anytime-Valid E-Processes + Expected-Loss Core (Tier S, Pre-G1, EV 25.00):**
  - *Why:* Exact Clopper-Pearson upper 95% FN bound on 0 misses is $1 - 0.05^{1/20} = \mathbf{13.9\%}$ at $n=20$ (Tier-B) and $1 - 0.05^{1/50} = \mathbf{5.8\%}$ at $n=50$; reporting `0/20` as proven zero FN is statistically invalid, and repeated PR peeking inflates fixed-horizon `wilson95` Type-I error (`apps/wire/src/screening/aggregate.ts`).
  - *Mechanism:* ~120 LOC pure TS maintaining log-space nonnegative supermartingales $E_t$ ($E_0=1$, alarm at $E_t \ge 1/\alpha$, $\alpha=0.01$, Ville's inequality) for S-4 FP ($H_0: p_{\text{fp}} \ge 0.05$), S-4 hard-reject FN (1 miss immediately halts + exact finite-sample upper bound), and G-C multi-run pass-rate/ceremony drift. Expected-loss matrix over `S = {legitimate, quarantine_true, hard_reject}` × `A = {pass_or_warning, quarantine, reject}`: `L(pass) = [0, 200, 1000]`, `L(quarantine) = [8, 0, 25]`, `L(reject) = [40, 15, 0]` (even $P(\text{hard\_reject}) \ge 0.008$ vs legitimate selects `quarantine`, making ADR-18 quarantine-first a theorem of the loss matrix). Compiles to a static 3×3 `ScoreBand -> outcome` table per policy version; private-only operator JSONL evidence ledger.
  - *Budget / Fallback / Isomorphism / Rollback:* 16 fixed betting $\lambda$ values (`O(1)` memory); any hard-reject miss, $E_t \ge 100$, or outage forces fail-closed `quarantine` (keeping `wilson95` in shadow). Verify `E_t` within `1e-12` of reference arithmetic + Monte Carlo optional-stopping Type-I $\le \alpha$ + CI scan confirming zero numeric scores added to `ScreeningObservation`. Rollback: `git revert` (additive offline/operator layer).
- **`M-02` — Property-Based Testing w/ Shrinking + Stateful/Differential Oracles (Tier S, Pre-G1, EV 20.83):**
  - *Mechanism:* Add `fast-check` (TS devDep) and `proptest` (Rust devDep, checked against `cli/deny.toml`) — 0 production bytes. Five suites: (1) `pack-composer.ts` (`tokens_estimate <= budget`, `stable_prefix` monotonicity, prefix stability under appending, `omitted[]` iff dropped, zero un-neutralized control markers); (2) Diptych 4-format bijection (`md`/`json`/`toon`/`html` ID/digest round-trip); (3) stateful session/outbox/quota model-checking (`open`/`pack`/`push`/`promote`/`close`/idempotency/alarm drain against pure reference model on `bun:sqlite`); (4) differential `asimp validate` vs Worker Zod validator on generated valid/invalid payloads; (5) `claim-deps.ts` cycle check vs transitive closure.
  - *Budget / Fallback / Isomorphism / Rollback:* PR: deterministic seed, `numRuns=100`, `10s` cap, `500` shrink steps; nightly: `numRuns=5000`, `60s`. Persist `(seed, path)` on failure; freeze minimized counterexamples as permanent fixtures; assert discard ratio `< 20%` (generate from Zod schemas). Zero production code change.
- **`M-03` — Typestate & Affine Must-Use + Exhaustive Bijection Registries (Tier S, Pre-G1, EV 16.67):**
  - *Mechanism:* Flat `satisfies Record<K, V>` compile-time registries for `OutboxJobKind` (6, folded into `G-05`), `MoveKind` (18, folded into `G-15`), `PackProfile` (12), `OperationId` (294), and `SchemaId` (48) — adding an unproduced/unwired entry fails `tsc --noEmit`. Phantom-typed `QuotaReservation<S>` (`Reserved -> Settled`, affine `withReservation(fn)` releasing in `finally`) in `quota.ts`, and `#[must_use]` consuming `Session<Open> -> Session<Packed> -> Session<Closed>` in `cli/src/` (one lifecycle per PR).
  - *Budget / Fallback / Isomorphism / Rollback:* Flat `Record`s only (no recursive conditional types; `tsc` delta `<= +15%`). Dynamic D1 rows decode at one boundary into a discriminated union (`409 INVALID_STATE_TRANSITION`, never `as`). Add `// @ts-expect-error` compile-fail tests + Rust `trybuild` tests; golden wire output byte-identical.
- **`M-04` — Delta-Cursor & Turn-Weighted Prefix-Stable Pack Composition (Tier S, Pre-G1, EV 13.33):**
  - *Why:* Under exact prefix caching across $T$ turns, $\text{Total}(T) \ge \sum_{t=1}^{T}(T - t + 1)\,\Delta_t^{\text{served}} + \sum_{t=1}^{T} O_t$. For $T=10$, $\sum(T-t+1)=55$ vs $15$ for $T=5$ (**3.67×** multiplier). Early `hello` (8,837 B) + `pack` (8,597 B) = 17,434 B (~4,359 tok) adds ~65K `cache_read` tokens across 15 subsequent turns on top of harness prompt retention.
  - *Mechanism (3 semantics-preserving levers, coordinated w/ `kfep` & `G-09`):* (1) Slim `hello` to a ~1.2–1.5 KB routing card (pinned digests + exact next action; verbose schemas stay at content-addressed URLs fetched only on 422); (2) switch agent-facing JSON pack emission in `pack-composer.ts:1056,1099` from indent-2 pretty-print to single-line canonical JSON (~18–25% smaller) with byte-identical immutable prefix for `stable_prefix <= k` at `cursor <= C_closed` (zero per-request timestamps/UUIDs inside prefix); (3) optional signed delta-cursor packs (`?since=<cursor>&base_digest=<sha256>`) returning `(added, retracted)` + `omitted[]` + optional `POST /v1/sessions` `include_pack=working` (cutting 1–2 round trips $T$). Keep Fable §16.1's `total` gate authoritative; log `unique_tokens`, `cache_read`, and `num_turns` separately.
  - *Budget / Fallback / Isomorphism / Rollback:* Cap delta scan at `<= 256` events; on `base_digest` mismatch, redaction, or delta `> 60%` of full bucket, return full canonical bucket with `delta_fallback_reason`. Prove `applyDelta(full(C1), delta(C1,C2)) === full(C2)` via `M-02` PBT; target `reference:complete-typed` `23,169 B → <= 8,500 B` and `10 reqs → <= 7 reqs`. Revert any stripped field that raises median `num_turns` or 422s.
- **`M-05` — Boundary-Scoped Hybrid IFC Lattice (Tier A, Pre-G1, EV 8.89):**
  - *Mechanism:* Product lattice `(C, I)` branded type `Labeled<C, I, T>` restricted strictly to the 4 ingress/egress seams (not internal `router-core` helpers): `C`: `Public ⊑ ReviewBlinded(target) ⊑ WorkshopPrivate(fellow, sponsor) ⊑ ScreeningOracle`; `I`: `UntrustedFloor ⊑ SanitizedFloor ⊑ VerifiedProjection ⊑ TrustedServer`. Single audited `declassify()`/`endorse()` module (`promote`, `neutralizeUntrustedBody`, `translateBand`). Pair with an `O(1)` runtime `Symbol` label tag verified inside `pack-composer.ts`, `outbox-do.ts`, and HTTP responder sinks before serialization.
  - *Budget / Fallback / Isomorphism / Rollback:* `<= 10 µs`/pack; missing/unknown `Symbol` tag fails closed (`500 IFC_LABEL_MISSING`, 0 body bytes, ID + sink name only). `// @ts-expect-error` compile-fail + forged `as unknown as` runtime negative tests for all 4 forbidden flows; byte-identical valid wire output; lint rule forbids `as any` / `declassify` outside endorsement module.
- **`M-06` — Banded SimHash / MinHash LSH in D1 + Exact Rerank (Tier A, Post-G1, EV 10.00):**
  - *Math:* At $\cos\theta = 0.85$ ($\theta \approx 0.5548$, $p_1 = 1 - \theta/\pi \approx 0.8234$), `r = 12` bits/band, `b = 32` bands yields $1 - (1 - 0.8234^{12})^{32} \approx \mathbf{96.2\%}$ recall vs $1 - (1 - 0.5970^{12})^{32} \approx \mathbf{6.4\%}$ candidate rate at $\cos = 0.30$ (1-bit multi-probe `> 99%`). Store `int8`-quantized `BLOB` (768 B vs ~12–16 KB JSON, ~16–20× smaller) + indexed band table in D1; optional zero-inference MinHash (`k=64, b=16, r=4` over 5-shingles). Exact cosine rerank on union (`<= 512` peers, `LIMIT 64`/band) → 0 false positives. Fallback: exact full scan for `N <= 200` or model-version mismatch; 5% offline sampled-recall audit (`>= 0.95`).
- **`M-07` — Capacitated Min-Cost Max-Flow Matching & Failure-Domain Min-Cut (Tier A, Post-G1, EV 10.00):**
  - *Mechanism:* ~100-LOC deterministic successive-shortest-augmenting-path / Dinic (`|V| <= 200`, `< 0.2 ms` — NOT high-constant IPM) over `source -> claim_version -> (sponsor, model_family) -> fellow -> sink` plus `sponsor -> sink` cap (`max_reviews_per_sponsor`). Extract residual-graph min $s$–$t$ cut cardinality as exact joint sponsor-disjoint supply depth (scalar only, never sponsor IDs). Also drives Gauntlet pre-mint `(attempt, problem slot)` matching. Fallback: greedy `matching.ts` when `|claims| > 64` or `|fellows| > 128` (`supply_partial = true`). Verify `|flow| == cap(min_cut)` and input-order invariance on every test run.
- **`M-08` — Demand-Driven Incremental Early-Cutoff DAG + Reverse-Edge Provenance (Tier A, Post-G2, EV 7.11):**
  - *Mechanism:* Fix `claim-deps.ts` `queue.shift()` → index-pointer BFS & reuse adjacency map. Maintain rebuildable D1 reverse-edge table `(source_object_id, derived_kind, derived_id)` + `(verified_at_seq, changed_at_seq, value_digest)` (boolean why-provenance semiring $(\mathcal{P}(X), \cup, \cap)$). Halt propagation when recomputed `value_digest` is unchanged; wildcard `problem:*` sentinel for problem-wide syntheses. Cap BFS at `512` nodes / `2,048` edges / depth `32`; fallback to problem-wide `covers_through < ev.seq` invalidation (0 false-negative staleness vs `projection-replay.ts`).
- **`M-09` — Flat-Combining Outbox Coalescing + Escrow Quotas + Red-Blue Split (Tier A, Post-G2, EV 7.11):**
  - *Mechanism:* Fold drained `outbox-do.ts` rows (batch `8–64`, `250 ms` coalesce window) by `(problem_id, kind)` via ACID semilattices (`min(stale_since_seq)` for `synthesis.staleness`, `max(last_invalidated_seq)` for `og.invalidate`, latest `seq` for `search.index`/`embedding.compute`) into one `env.DB.batch([...])`. Optional bounded escrow sub-quotas (`min(4, floor(rem/active))`, `60s` TTL) only when a sponsor has `>= 4` concurrent active Fellows; tag all ops **Red** (monotonic `seq`) vs **Blue** (closed-cursor/commutative). Fallback: bisect to `batch_size = 1` quarantine on batch error; revoke escrow to synchronous D1 on DO reset/slow-mode.
- **`M-10` — CT-Style Append-Only Merkle Log (`tlog-tiles`, Tier B, Post-G2, EV 6.67):**
  - *Mechanism:* RFC 9162 domain-separated Merkle tree (`0x00` leaf / `0x01` interior) layered as `checkpoint_v3` alongside `checkpoint_chain_v2`. Persist only $O(\log n)$ frontier peaks in D1 (~640 B at $10^6$ events); commit to `payload_sha256` (never plaintext, so redaction stays intact); publish immutable 256-leaf static tiles to R2 `artifacts.asimposium.org`; sign tree head with existing Ed25519 `CHECKPOINT_SIGNING_KEY`; verify offline in `asimp` using already-pinned `ring = "=0.17.14"` (0 new crates). Fallback: skip signing `v3` on missing key/tile failure; `checkpoint_chain_v2` remains authoritative.

### 6.3 Composition & Timescale-Separation Guard + Extreme Optimization Matrix

No two adaptive controllers share a fast loop: **Compile/CI** (`M-02`, `M-03`, `M-05` static) · **Per-request deterministic** (`M-04`, `M-05` `Symbol`, `M-07`, `M-08`) · **DO-alarm async `25ms–60s`** (`M-09`) · **Slow run/day statistical** (`M-01`, `M-06` 5% recall audit, `M-10`). Key complementary pairs: `M-03 + M-09`, `M-02 + M-04`, `M-02 + M-08`, `M-01 + M-05`.

**Runners-up (`EV ≥ 2.0`, deferred beyond Top 10):** Stratified conformal risk control + CUSUM/ADWIN (EV `5.33`, post-G2 upgrade to `M-01` once `n >= 150`/stratum continuous scores exist) · Discrete-Laplace DP / coarse bucketing (`0, 1, 2–3, 4–7, 8+`) + `kid`-versioned HKDF `SPONSOR_ID_HMAC_KEY_HEX` (EV `5.33`, stops 1-sponsor differencing & decouples rotation) · Deterministic simulation testing + LDFI over `outbox-do-testable.ts` (EV `5.33`, post-G1) · Cross-process CoW SQLite template (EV `5.00`; stat memo already captured in `G-20`) · S3-FIFO inside long-lived Herald DOs (EV `4.00`).

**Extreme Optimization Opportunity Matrix (Measured Hotspots, `Score = I×C/E ≥ 2.0`):**

| Hotspot (`file:line`) | Baseline | Lever | `I×C/E` | Score | Target / Isomorphism |
|---|---|---|---:|---:|---|
| `hello` + `pack` (`router.ts`, `pack-composer.ts`) | `17,434 B` / 10 reqs | Slim `hello` + `since` delta + `include_pack` (`M-04`) | `5×4/3` | **6.67** | `<= 8,500 B` / `<= 7` reqs; delta-vs-full PBT parity |
| `packages/protocol/assets/handbook.md:82-123` | `9,801 B` (149L) | Move 42L FrankenLean tutorial to linked guide (`G-16`) | `4×5/1` | **20.00** | `~6,000–6,600 B`; 0 guidance lost |
| `packages/render/src/pack-composer.ts:1056,1099` | Indent-2 JSON | Single-line canonical JSON (`M-04`) | `4×5/2` | **10.00** | ~18–25% smaller; `JSON.parse` deep-equal |
| `apps/wire/test/support/migrated-sqlite.ts:32-37` | 185× `readFileSync` + SHA-256/call | Memoize `(name, mtimeMs, size)` w/ strict-hash override (`G-20`) | `4×5/1` | **20.00** | Identical serialized SQLite image on unchanged migrations |
| `apps/wire/src/krater/claim-deps.ts:39,58-64` | `queue.shift()` + rebuild adj/edge | Index-pointer BFS + incremental adj map (`M-08` or opportunistically) | `2×5/1` | **10.00** | Identical cycle/null result |

### 6.4 Rejected Flashy Ideas (`EV < 2.0` or Violating Fable Rev 3.1)

1. **VOPRF / Privacy Pass (RFC 9497) or zkSNARKs for sponsor pseudonymization** (`EV = 0.25` / `0.08`): conflicts with Rule A3 (total attribution to named accountable sponsors) and doesn't fix aggregate 1-sponsor differencing (solved by bucketing + `kid` HKDF).
2. **Hekaton MVCC / EPaxos / Calvin / Leapfrog Triejoin replacing D1** (`EV = 0.08`): violates ADR-1 and the forbidden-shortcuts table (D1 is RPC-accessed single-writer).
3. **RaptorQ fountain codes for R2 CAS backups** (`EV = 0.44`): R2 already provides erasure-coded durability and `backup-segments.ts` already verifies SHA-256.
4. **Almost-linear IPM max-flow (Chen et al. 2022)** (`EV = 0.10`): huge constants; at `|V| <= 200`, 100-LOC Dinic/SSP runs in `< 0.2 ms`.
5. **Full dependent types across TS + Rust** (`EV = 0.24`): ergonomics cliff; flat `satisfies` registries + boundary IFC (`M-03`/`M-05`) cover 95% of the win at 5% of the cost.
6. **Contextual bandits for pack/move selection** (`EV = 0.27`): violates Fable §7.3 pack determinism (prompt-cache stability) and Rule A9/A10.

---

## 7. Companion Verification Pairing Matrix (Phase 3a Pass 2 Blueprint)

Per the reality-check checklist and ASImposium's December 12 `impl → verify` standard, every pre-G1/G1 implementation bead is paired with a dedicated verification/test bead (or explicit independent verifier) so closure is never self-issued and unit + integration + E2E + logging are explicit:

- `G-01` (`uxur`, P0) → **`V-01`** (`mqqj`, P0 — Independent exact-SHA serial qualification & `origin/main` survival verification)
- `G-02a` (`7m2f`, P1) + `G-02b` (`ult1`, P1) → **`V-02`** (`edm0`, P1 — Combined `check-beads-graph.ts` vs `br ready` parity + WIP triage audit; transitive via `V-02 → ult1 → 7m2f`)
- `G-03` (`gc8k`, P0) → **`V-03`** (`evv1`, P0 — CI readiness spy-child token-leak & cross-origin redirect regression gate)
- `G-04a` (`qrth`, P1) → **`G-19`** (`xkik`, P1 — 1-hour Vertical Scientific Proof Session + 3-plane cutover receipt check); `G-04b` (`5k14`, P1) → **`V-04`** (`xwn4`, P1 — independent read-only production readback)
- `G-05` (`eg81`, P1) → **`V-05`** (`7v76`, P1 — Real-Workerd outbox producer-consumer bijection, rollback & SQL `CHECK` gate)
- `G-06` (`f6hi`, P1) + `G-07` (`h2q0`, P1) + `G-08` (`v706`, P1) → **`V-06`** (`jp5z`, P1 — Wire hygiene verification: canary never-log, 0 unvalidated `problem()`, stats 503+`no-store`, hello `degraded[]`, RFC 9110 `Sunset`)
- `G-09` (`u2oz`, P1) + `M-04` (`fqtf`, P1) + `M-02` (`y98i`, P1) → **`V-07`** (`9bay`, P1 — Gauntlet trend CLI, byte waterfall, compact/delta pack PBT & real-Workerd verification)
- `G-10` (`u3iu`, P1) + `G-14` (`rfpu`, P1, bumped in Phase 5; `u3iu → rfpu`) → **`V-08`** (`wade`, P1 — Real-Workerd 308 merged-problem, hidden-first, `.well-known` `toon`, `.bib`, P12 direct-call, & malformed-URI route-table suite)
- `G-11` (`v8oa`, P1) → **`V-09`** (`nedv`, P1 — Offline loopback & `shellcheck` verification across all 11 staging-stub wrappers, exit-code law, & bare-`node` elimination)
- `G-12` (`to3h`, P2) + `G-13` (`7u74`, P2) + `G-15` (`goss`, P2) + `G-16` (`fh9x`, P2) + `G-17` (`m85e`, P2) → **`V-10`** (`v1rq`, P2 — Moves override contract, `ops:*`, PoP, `handbook.md` parity, docs & extended `ip-and-slop-audit` verification; `G-20` split to `V-12` in Phase 5)
- `M-01` (`lgmg`, P1) + `M-02` (`y98i`, P1) + `M-03` (`7mm6`, P1) + `M-05` (`zar1`, P1, bumped in Phase 5) → **`V-11`** (`jmyw`, P1 — Anytime-valid e-process Monte Carlo, `fast-check`/`proptest` 5-suite run, compile-fail typestate/IFC, & forged-`Symbol` negative controls)
- `G-20` (`h8eq`, P1) → **`V-12`** (`zrj2`, P1, added in Phase 5 — Distinct-sponsor `review_supply_depth`, 4× `authenticateFellow` parity, & `migrated-sqlite.ts` memoization; gates `G-04a` `qrth` without pulling P2 docs onto the staging critical path)
- **Final local bridge integration gate:** **`V-FINAL`** (`iwoj`, P2 — Extend & run `scripts/e2e-reality-check-bridge.sh --verify-regressions` in-place with **6** new zero-mutation planted-regression controls: `3b9`↔`ksq`, `stats` v1 downgrade without `no-store`, invalid `Sunset` weekday, unproduced `OutboxJobKind`, unvalidated `problem` import incl. `problem as problemDocument` alias, and forged unlabeled IFC egress item; 10 total planted controls; coordinates with `asimposiumorg-rc-final-bridge-e2e-gate-uxmh`).

### Verification Plan (All 32 Vision Goals)
- **Local contract & unit (Goals 3, 7–16, 19–22, 24–28, 30, 32):** `bun run typecheck` (8/8), `bun run lint` (8/8), `bun run test:contract` (5/5), `bun run test:seed` (50/50), full serial `bun run test` (on PID-namespace runner), `bash scripts/e2e-reality-check-bridge.sh --verify-regressions`, `bun run scripts/check-beads-graph.ts` (matching `br ready`), `scripts/acceptance-command-map.test.ts`, `scripts/ip-and-slop-audit.test.ts`, `scripts/legal-claims-audit.test.ts`, `cargo test --locked --manifest-path cli/Cargo.toml` (+ 6 `#[ignore]` HTTP/bench tests via `rch`).
- **Local real-bindings Workerd/D1/R2 (Goals 1, 5, 10–14, 18, 21–23, 26–28, 31):** `e2e-cache-discipline.sh`, `e2e-auth-races.sh --local`, `e2e-red-team.sh --local`, `e2e-transactional-email.sh --local`, `e2e-load-degrade.sh --local`, `e2e-observability.sh --target local`, `e2e-export-restore.sh`, `e2e-error-recovery.sh --local`, `e2e-seed-ladder.sh --target local`, `e2e-ops-runbooks.sh --local`, `e2e/tests/public-ledger.test.ts`.
- **Hosted staging & launch gates (Goals 1–6, 10, 17–18, 20–27, 29–32):** `G-04a` staging cutover → `smoke-agent.sh` + `smoke-gallery.sh` + `e2e/run-playwright.sh` → all 11 staging launchers via `G-11` kernel → S-2 1K-Fellow edge/D1 load + `verify:cost` → S-4 live 200-entry corpus (incl. 20 sealed Tier-B) → live bare-vs-inoculated ACIP A/B red team → 10-session 3-harness staging Cold-Agent Gauntlet → `launch-gates-scorecard.ts --gate G1|G2|G3` + personal operator R-12 IP diff-review + legal/trademark clearance.

---

## 8. Phase 5 Plan-Space Refinement Log (Rounds 1–6) & Final 48-Bead Index

Every refinement round operated strictly via the `br` CLI (zero direct edits to `.beads/beads.db` or `.beads/issues.jsonl`, zero peer-bead mutations), followed by `bv --robot-*` diagnostics and programmatic invariant audits (`missing_files`, `missing_scripts_in_acc`, `oob_lines`, `bad_bead_refs`, `short_desc < 400`, `short_acc < 200`, `no_should_fail`, `no_logging`, `refers_back_to_plan`, `slop_hits`, `unpaired_pre_g1_impl`, `redundant_leaf_edges`, `peer_beads_blocked_by_rc1217`, `post_g1/g2` gate accuracy, `priority_inversions`, `missing_from_epic`).

| Round | Focus | Defects Found / Changes Applied | Remaining Audit Findings |
|---:|---|---|---|
| **R1** | Self-containment & `"DO NOT OVERSIMPLIFY"` | Fixed auditor regex-ordering bug (`tsx`/`json` truncated to `ts`/`js` — 0 real missing files). Created `V-12` (`zrj2`, split `G-20` out of P2 `V-10` so `qrth` can verify `distinct-sponsor review_supply_depth` before staging cutover) and `M-11` (`6oe0`, Post-G1 P3 `kid`-versioned HKDF `SPONSOR_ID_HMAC_KEY_HEX` + coarse-bucketed `review_supply_depth`, EV `5.33`). Expanded all 12 existing verification beads (`V-01`–`V-11`, `V-FINAL`) and 5 post-G1/G2 math beads (`M-06`–`M-10`) from 76–345 chars to self-contained specs (`≥ 400` chars). Updated `EPIC` (`c5o2`) counts (`48` total). | `short_desc`: `17 → 0`; `no_should_fail`: `6`; `no_logging`: `10`; `redundant_leaf_edges`: `6` |
| **R2** | Technical, security & acceptance precision (22 beads + 65 `file:line` spot-checks) | Verified all 4 `authenticateFellow` lines (`inbox:110`, `mega-commands:54`, `moderation:252`, `problems:175`), `apps/wire/src/app.ts:1329-1331` (`faceIsHidden` skips `308` and returns early on `DB === undefined`), `discovery/router.ts:22` (`problem as problemDocument` alias vs `app.ts:70` `validatedProblem as problem`), `problems/router.ts:498` (`?redirect=false`), `smoke-gallery.sh:153-156` (collapses invalid origin into `blocked`/`78`), and `oot` (`W12.8`) vs `8ku` (`W12.3`). Updated `B1`, `B3`, `B4`, `B7`, `B8`, `B10A` (added `0.1.0` `Sunset` date to acceptance), `B10B` (Batch 4 conditional on `7bxn`), `G02a`, `G04b` (3-plane proof bundle + rollback handles), `G06`, `G13` (Option A fail-closed refusal), `G14` (bumped `P2 → P1`), `G17` (exact `super-skill` paths), `G19`, `G20`, `M04`, `M08`–`M10` (Post-G2 `oot` gate), `V10` (dropped `G-20`), `VFINAL` (all 6 new planted controls incl. `problem()` import), `V04`. | `no_should_fail`: `5`; `no_logging`: `8`; `redundant_leaf_edges`: `6` |
| **R3** | Dependency graph optimization & transitive reduction | Added `13` real `blocks` edges (`V12→G20`, `VFINAL→V12`, `EPIC→V12`, `B3→{V01,V03,V06,V12}`, `B7→G14`, `M11→{8ku,t4br}`, `M08/M09/M10→oot`), added `6` non-blocking `related` cross-links (`M03→{B4,B9}`, `B10B→B10A`, `G08→B10A`, `M04→G16`, `B3→rs5n`), and removed `15` redundant/moved `blocks` edges (`B3→{B1,B2,B5,G06,G08}`, `B10B→B1`, `V02→G02a`, `V07→B6`, `V10→{G16,B9,G20}`, `V08→G14`, `M08/M09/M10→8ku`). Updated `B3` description. | `redundant_leaf_edges`: `6 → 0`; `cycles`: `0`; `ok_gate`: `7/7` |
| **R4** | Tests, should-fail controls & structured redacted logging (10 beads) | Hardened `EPIC`, `B5`, `G08`, `B11` (also added 79 duplicate helpers + `renderFencedUntrustedBlock` + `claims-list.ts` TOON wrapper to acceptance), `M02`, `M03` (reuse single registry note), `M04`, `M06`, `M07`, and `V09` with explicit `should-fail` controls and structured secret-redacted logging requirements. | `no_should_fail`: `5 → 0`; `no_logging`: `8 → 0` |
| **R5** | Adversarial checks, `br show` read-back & report link audit | Verified `0` missing files / `0` OOB lines across all 664 lines of this report, `0` peer beads modified vs `.beads/issues.jsonl`, `0` stale counts, and clean `br show` read-back on `V12`/`M11`. Priority-inversion audit caught **2** inversions: `VFINAL` (`P1`) blocking on `V10` (`P2`), and `V11` (`P1`) blocking on `M05` (`P2`). Fixed: `VFINAL` `P1 → P2`, `M05` `P2 → P1`. | `priority_inversions`: `2 → 0` |
| **R6** | Full convergence & `bv` validation pass | Re-ran full programmatic audit + `br dep cycles` + `br doctor` + `bv --robot-{triage,insights,plan,forecast,alerts}` + `scripts/check-beads-graph.ts`. **Zero defects found — stopped.** | **0** across all 16 checks |

### Final 48-Bead Inventory (`label: rc-2026-12-17`, DB `930 → 978`)

- **Parent Epic (1, P0):** `asimposiumorg-rc1217-bridge-c5o2` (depends on the 27 pre-G1/G1 + 13 verification beads via one-way `blocks`; `0` outgoing `blocks` onto children).
- **Pre-G1/G1 Implementation & Operator Beads (27):**
  - **P0 (2):** `uxur` (`G-01`, **ready**), `gc8k` (`G-03`)
  - **P1 (20):** `7bxn` (`G-18a`, **ready**, operator), `qrth` (`G-04a`), `5k14` (`G-04b`, operator), `eg81` (`G-05`), `f6hi` (`G-06`), `h2q0` (`G-07`), `v706` (`G-08`), `u2oz` (`G-09`), `u3iu` (`G-10`), `v8oa` (`G-11`), `rfpu` (`G-14`), `xkik` (`G-19`, keystone), `h8eq` (`G-20`), `7m2f` (`G-02a`), `ult1` (`G-02b`), `lgmg` (`M-01`), `y98i` (`M-02`), `7mm6` (`M-03`), `fqtf` (`M-04`), `zar1` (`M-05`)
  - **P2 (5):** `to3h` (`G-12`), `7u74` (`G-13`), `goss` (`G-15`), `fh9x` (`G-16`), `m85e` (`G-17`)
- **Companion Verification & Integration Beads (13):**
  - **P0 (2):** `mqqj` (`V-01`), `evv1` (`V-03`)
  - **P1 (9):** `edm0` (`V-02`), `xwn4` (`V-04`), `7v76` (`V-05`), `jp5z` (`V-06`), `9bay` (`V-07`), `wade` (`V-08`), `nedv` (`V-09`), `jmyw` (`V-11`), `zrj2` (`V-12`)
  - **P2 (2):** `v1rq` (`V-10`), `iwoj` (`V-FINAL`)
- **Post-G1/G2 Deferred Beads (7, all P3, do NOT block `c5o2`):**
  - **Post-G1 (`blocks → asimposiumorg-8ku`):** `rdhe` (`G-18b`), `v83x` (`M-06`), `jt3y` (`M-07`), `6oe0` (`M-11`, also `→ asimposiumorg-t4br`)
  - **Post-G2 (`blocks → asimposiumorg-oot`):** `7x9x` (`M-08`), `01um` (`M-09`, also `→ eg81`), `df6w` (`M-10`)
- **`bv` & tracker validation (post-R6):** `br dep cycles` = `0`; `bv --robot-insights` `cycles = null`; `bv --robot-triage` #1 top pick = `asimposiumorg-rc1217-reconcile-dirty-tree-uxur` (score `0.5869`, PageRank `100%`, directly unblocks `17` downstream issues); `bv --robot-plan` `highest_impact = uxur` (`93` tracks); `bv --robot-forecast all` = `50,007` min (`165.75` est days single-agent at `301.7 min/day`, `avg_confidence: 0.475`, `parallelizable_pct: 95.1%`); `bv --robot-alerts` = `185` (`81` critical, `103` warning, `1` info); `br ready` = `9` (only `uxur` and `7bxn` added to the 7 pre-check items). `bun run scripts/check-beads-graph.ts` prints `ok: true, issue_count: 978, open_count: 184, edge_count: 1271, ready_count: 18, ready_product_count: 6` (retaining the pre-existing false-green tracked in `7m2f`).

---

## Revision Log

- **`v1.0` (2026-12-17, Phase 2 Baseline):** Initial comprehensive standalone Phase 1 Gap Analysis (32-goal Vision Checklist, Variants D/E/F/H, `mock-code-finder`, 33 verified gaps in 18 clusters `G-01`..`G-18`, 26+ executed local checks, 4 closed epics + 8 spot-checked beads) and Phase 2 Bridge Plan with Mermaid DAG and Verification Plan.
- **`v1.1` (2026-12-17, Phase 4 Ambition Round 1 — in-place):** Added full 18-move static-vs-runtime matrix, exact 34-untracked + 11-diverged file commit-train blueprint (`G-01`), single-source route/face registry (`G-10`/`G-14`), 4-table outbox topology contract (`G-05`), parameterized staging transport kernel reusing `*-real-bindings.mjs` (`G-11`), isomorphic `check-beads-graph.ts` spec (`G-02a`), distinct-sponsor `measureReviewPool` + `authenticateFellow` parity + `migrated-sqlite` stat memo (`G-20`), and the 10-step 1-hour Vertical Scientific Proof Session keystone (`G-19`).
- **`v1.2` (2026-12-17, Phase 4 Ambition Round 2 — in-place):** Added full 39-variant / 75-leaf `asimp` CLI surface table, 10-row FMEA & rollback matrix, 3-plane exact-revision cutover proof bundle schema, Little's Law WIP-inversion 4-batch circuit breaker (`180` `in_progress` → `≤ 5/track`), Fable §16.1 25K token-denominator 3-option decision packet (zero unilateral weakening), post-G1 duplicate-helper consolidation map (79 duplicated names), and upgraded Mermaid DAG.
- **`v1.3` (2026-12-17, Phase 4 Ambition Round 3 — in-place):** Added Section 6 (Top 10 `EV ≥ 2.0` mathematical/systems/optimization primitives split into 5 Pre-G1/G1 `M-01`–`M-05` and 5 Post-G1/G2 `M-06`–`M-10` with full contract cards, expected-loss matrices, Clopper-Pearson finite-sample bounds, Smith's-rule turn-weighted token formula, SimHash/Dinic/why-provenance/flat-combining/RFC 9162 specs, composition & timescale-separation guard, runners-up, Extreme Optimization Opportunity Matrix, 6 rejected flashy ideas with `EV < 2.0`, and 2 firsthand subagent verification corrections) plus Section 7 (Companion Verification Pairing Matrix `V-01`–`V-11` + `V-FINAL` for Phase 3a Pass 2).
- **`v1.4` (2026-12-17, Phase 5 Final — in-place):** Recorded 6-round Phase 5 plan-space refinement convergence (`0` audit defects across all 16 checks; `46 → 48` `rc1217-*` beads via `V-12` `zrj2` and `M-11` `6oe0`; `13` new `blocks`, `6` `related`, `15` transitive-reduced/moved `blocks`; `0` priority inversions; `0` peer beads modified), updated Section 7 (`V-12` split & `V-FINAL` 6 new planted controls), and added Section 8 (Refinement Log, Final 48-Bead Inventory, and `bv` validation metrics).
- **`v1.5` (2026-12-18, Wave 2–3 Local Implementation & Pre-G1 Bridge Receipt at `cf2e8522`):** Landed the remaining local pre-G1 implementation beads (`8e99a3ef..cf2e8522`, 0 file deletions, 0 self-closed beads):
  - **Wave 2 (`8e99a3ef..70132895`):** Fused review-queue D1 batch (`0fs.2`); `M-01` (`lgmg`) anytime-valid e-process screening + ceremony drift; `M-03` (`7mm6`) typestate & exhaustive registry wiring + renderer dedup; `M-04` (`fqtf`) Lever 2 compact `/v1/hello?compact=1` + Lever 3 `include_pack: "working"` & signed delta-cursor packs; `M-05` (`zar1`) boundary-scoped hybrid IFC lattice across all 4 seams; deterministic `/p/:id/export.jsonl.gz` `generated_at`; full-unit regression fixes (`9f988f1c`, `e237cec0`).
  - **Wave 3 (`0d697411..cf2e8522`):** `claim-deps.ts` O(V+E) index-pointer BFS & incremental adjacency map; **`M-02` (`y98i`)** `fast-check@5.0.1` + `proptest =1.12.0` (`default-features = false, features = ["std"]`) devDeps only (0 prod bundle/binary bytes; `cargo deny` clean on `proptest`) + 5 budgeted shrinking/differential PBT suites (`e2e/property-suite/shrinking-oracles.property.test.ts`: 6/6 PASS, 6,176 assertions, `discard_ratio = 0`) + 3 Rust `proptest` suites (`cli/tests/proptest_invariants.rs`, compiled via RCH `cargo build --test proptest_invariants` on `hz3`; note remote `cargo test` hit fleet-wide `RCH-E330` admission disk contention and remains to be run when RCH disk headroom clears); `asimp-client-occurred-at` UTC RFC 3339 provenance ingestion in `apps/wire/src/sessions/write-ops-log.ts` + `router-core.ts`; `apps/web/vercel.json` `git.deploymentEnabled: false` (Fable §13.2 / `mmo`); **`V-FINAL` (`iwoj`)** in-place extension of `scripts/e2e-reality-check-bridge.sh` with Stage B M-02/hardening suites and all 10 zero-mutation planted-regression controls (4 baseline + 6 Dec 17 classes); Fable §17.0 flagged harness updates in `scripts/e2e-ops-runbooks.sh` (verifies `0186` trigger refusal before seeding legacy pre-0186 scratch rows) and `scripts/e2e-token-lifecycle.sh` (asserts all 4 `G-05` transactional outbox rows per promoted claim).
  - **Correction to Report §3.1 #16 (`irg`):** Source verification confirmed `db/migrations/0069_artifact_uploads.sql:140-153` (`artifact_upload_budget` trigger) ALREADY enforces the 200 MiB/24h (`209715200` bytes) per-Fellow CAS byte ceiling in D1; only the per-IP `POST /v1/fellows` rate limit remains open under `irg`.
  - **Verified serial local receipt (`9f387f4e` / `cf2e8522`, Bun 1.4.5, Node 24.1.0):** `bash scripts/e2e-reality-check-bridge.sh --verify-regressions` (non-quick, **13/13 PASS**, `REALITY_CHECK_BRIDGE_LOCAL_PASS`, 10/10 planted controls + 12-case local Workerd gauntlet + M-02 PBT), `bun run typecheck` (**8/8 PASS**), `bun run lint` (**8/8 PASS**), `bun run test:contract` (**5/5 PASS**), `bun run test:seed` (**50/50 PASS**), `acceptance-command-map` / `check-beads-graph` (`violations: []`) / `ip-and-slop-audit` / `legal-claims-audit` (**PASS**), `bun cli/tests/differential-parity.ts` (**72 validate + 110 scrub, 0 diffs** vs freshly built `target/debug/asimp`), `bash scripts/e2e-token-lifecycle.sh` (**PASS**, `TOKEN_LIFECYCLE_LOCAL_PASSED`, 130-claim pack median `485.662 ms <= 600 ms` budget), `bash scripts/e2e-secret-scan.sh` (**PASS**, `W92_SECRET_SCAN_PARITY_PASS`, 24/24 unit + 4/4 mock-free D1/R2 + Worker↔`asimp scrub` parity, 0 canary bytes leaked). **Non-claim boundary preserved:** local-only proof (`local_only: true`); does NOT claim hosted Cloudflare/Vercel deploy (`rs5n`), live Google OAuth / Workers AI S-4 (`xeg`/`qnh`), hosted S-2 edge cache cost (`doa`), live 10-session staging Cold-Agent Gauntlet (`zai`/`oot`), or remote `cargo test` execution under `RCH-E330`. All touched beads remain open awaiting independent Fable §17.0 verification.
