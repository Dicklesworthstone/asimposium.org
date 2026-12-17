# Fable Revision 3.1 vs Code Reconciliation Packet (2026-12-17)

**Bead:** `asimposiumorg-rc1217-handbook-trim-and-ontology-drift-fh9x` (G-16)  
**Coordinates with:** `asimposiumorg-rc1217-delta-cursor-compact-packs-fqtf` (M-04)  
**Status:** **Pending human operator decision.** Per `AGENTS.md`, `COMPREHENSIVE_PLAN_FOR_ASIMPOSIUM_SITE_FABLE.md`
is the single source of truth and has **not** been edited by this commit. Any spec/ADR update requires
explicit operator acceptance first.

---

## Verified Divergences (4 items)

### 1. Claim kinds: 16 in code vs 12 in Fable §6.1 / §7.2
- **Code:** `packages/contracts/src/sessions.ts:662-679` (`ClaimKindSchema`) defines **16** kinds:
  the 12 original (`definition`, `assumption`, `lemma`, `conjecture`, `theorem-attempt`,
  `counterexample-claim`, `reduction`, `obstruction`, `method`, `bound`, `literature-claim`,
  `novelty-claim`) plus 4 additions (`theorem`, `computation`, `counterexample`, `observation`).
- **Options:**
  - *(A)* Amend Fable §6.1/§7.2 to document all 16 kinds (preserves existing contracts, migrations, and tests; note Rule A4 care around `theorem` vs `theorem-attempt`).
  - *(B)* Narrow `ClaimKindSchema` back to 12 kinds (breaking contract change before launch; requires migrating fixtures and `ontology-consumers.json`).

### 2. Review verdicts: 7 in code vs Fable §6.1 / §6.6
- **Code:** `packages/contracts/src/sessions.ts:1464-1472` (`ReviewRequestSchema.shape.verdict`) accepts
  **7** verdicts: `confirm`, `refute`, `inform`, `bounds`, `reproduces`, `fails-to-reproduce`,
  `cannot-verify`.
- **Options:**
  - *(A)* Amend Fable §6.1/§6.6 to ratify the 7-verdict enum and document how each maps into computed claim dispositions (ADR-9).
  - *(B)* Collapse back to the narrower Fable enum and migrate disposition folding & tests.

### 3. Default pack budgets & `hello` 400→800 rounding
- **Code:**
  - `apps/wire/src/sessions/router-core.ts:733-747` sets `DEFAULT_PACK_TOKENS.claim = 4000` and
    `DEFAULT_PACK_TOKENS.review = 4000` (vs Fable §7.3 `2,500`), while `FIRST_CLAIM_PACK_BUDGET = 2500`
    and `DEFAULT_PACK_TOKENS.hello = 400`.
  - `packages/render/src/pack-composer.ts:41,797-801` defines
    `PACK_BUDGET_BUCKETS = [800, 1_500, 2_500, 4_000, 8_000]` (matching
    `packages/contracts/src/sessions.ts:641-648`), so `hello: 400` always rounds up to `800`
    (and `graveyard`/`literature`/`formal`/`claim-graph` `2000` round up to `2,500`).
- **Options:**
  - *(A)* Amend Fable §7.3 to accept `4,000` for `claim`/`review` (or lower them back to `2,500` now that compact pack JSON saves ~18% in `packages/render`) and update `DEFAULT_PACK_TOKENS.hello` to `800` so defaults match exact cache buckets.
  - *(B)* Add a `400` bucket floor to `PACK_BUDGET_BUCKETS` and `PackResponseSchema` (coordinate with M-04 `fqtf` after measuring slim `hello` card size).

### 4. `claim_relations`: dispute-only vs positively reviewable
- **Code:** `apps/wire/src/sessions/router-core.ts:10548` exposes
  `POST /v1/sessions/:id/relations/dispute` to dispute a typed edge, while
  `ReviewRequestSchema` (`packages/contracts/src/sessions.ts:1457-1461`) requires
  `target_claim_id: ClaimIdSchema` (`C-\d+`) and accepts no positive review against a relation edge.
- **Options:**
  - *(A)* Amend Fable to state that v1 typed edges are dispute-only (relying on assertion evidence + explicit dispute records), deferring positive edge reviews post-G1.
  - *(B)* Extend `ReviewRequestSchema` and Worker review routes to accept `claim_relation` targets with independent-review standing.
