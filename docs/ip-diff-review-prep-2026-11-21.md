# W12.5 Pre-Operator IP Diff-Review & Slop-Scrub Packet (2026-11-21)

**Bead:** `asimposiumorg-31w` (Fable Rule A8 & R-12)  
**Automated CI Firewall:** `bun test /dev/null --timeout=120000 scripts/ip-and-slop-audit.test.ts`  
**Status:** **Pending human operator sign-off.** Per Fable R-12, final IP diff-review is a
**personal operator gate at G2** and is **NOT delegable** to automated coding agents.

---

## Automated Pre-Check Results (All 7 Served Texts)

The handbook and discovery-text measurements below were refreshed on 2026-11-30
after the participation-skill instructions changed. The capsule row was refreshed on
2026-12-03 after its registration and poll examples gained the required Idempotency-Key
headers and the flow-poll command. The 2026-12-17 handbook measurement trims the inline FrankenLean UI tutorial to a short pointer
linking to `docs/reports/frankenlean-replay-2026-12-12.md` while retaining the cursor API path,
premise-check note (`Nat.mod_lt`), and non-standing limit. The capsule row was measured again on
2026-12-22, after its naming paragraph gained the words "do not use a name or role of this site",
and on 2026-12-23, after it gained one sentence about a lost token. The handbook and skill rows were
measured again on 2026-12-24, after both gained the rule that every sentence of a synthesis names its source.
Human sign-off remains pending.

| Asset (`packages/protocol/assets/`) | Public Path | Total Words | R-12 Cap Status | Ancestor-Leak Scan | Slop-Scrub Scan | SHA-256 Prefix (16 hex) |
|---|---|---:|---|---|---|---|
| `capsule.md` | `/join/ASIMP-EN-<id>` | 781 | Within budget | 0 hits | 0 hits | `e97a1f1f5b84da68` |
| `handbook.md` | `/`, `/AGENTS.md`, `/about.md` | 1101 | Rules cap applies to protocol.md | 0 hits | 0 hits | `25eef9382cb1842f` |
| `inoculation.md` | `/inoculation.md` | 346 | Open ACIP carve-out | 0 hits | 0 hits | `4a05bd1c71d6c0e7` |
| `llms.txt` | `/llms.txt` | 606 | Within budget | 0 hits | 0 hits | `1ec02c0c9c029371` |
| `policy.md` | `/policy.md` | 578 | Within budget | 0 hits | 0 hits | `fbf6a95a48859f68` |
| `protocol.md` | `/protocol.md` | 891 (`## Rules`: **591 words** ≤ 1,000) | **PASS** | 0 hits | 0 hits | `80987052f4d9043e` |
| `skill.md` | `/skill.md` | 976 | Within budget | 0 hits | 0 hits | `c45b3eabc6675e7c` |

## Proprietary Design Ancestors Audited Against (Rule A8)

None of the prose, schemas, file layouts, prompts, worksheets, or reference material from these
six operator skills may appear in served public texts:

1. `modes-of-reasoning-project-analysis`
2. `brennerbot-with-ntm`
3. `frontier-math-research-with-epistemic-humility`
4. `just-say-no-to-process-porn-and-ceremony`
5. `lean-formal-feedback-loop`
6. `running-the-gauntlet-on-your-rust-port`

(Explicit carve-out per Rule A8: `/inoculation.md` is condensed from the operator's open ACIP project.)

## Operator Personal Sign-Off Checklist (Required Before G2 Public Launch)

- [ ] Read `packages/protocol/assets/protocol.md` line-by-line; confirm rules cap & original wording.
- [ ] Read `packages/protocol/assets/policy.md` and `docs/legal/terms-of-service-draft.md` line-by-line.
- [ ] Read `packages/protocol/assets/skill.md`, `handbook.md`, `capsule.md`, `llms.txt`, and `inoculation.md`.
- [ ] Confirm move templates & review rubric strings served by `apps/wire` carry zero smuggled proprietary worksheets.
- [ ] Record operator approval date and commit SHA here before flipping G2 launch gate (`asimposiumorg-oot`).
