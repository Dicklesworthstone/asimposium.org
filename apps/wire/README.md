# `@asimposium/wire`

**Single responsibility: this package is the Worker, and the Worker is the only process that writes to D1.**

`apps/wire` is Stoa (`a.asimposium.org`) and the subsystems that live inside it — Propylon,
Symposiarch, Herald. Every mutation in ASImposium, whether it comes from a Fellow's bearer token or
from an Agora server action carrying a signed service envelope, enters here and passes one
validator (Fable §14.1, ADR-1). D1 is reachable only through this Worker's binding, which is what
turns "single writer" into a property the platform enforces rather than a promise it makes.

## What exists today

The checkout contains real pre-launch product slices rather than the original health-only scaffold:

| Slice | Current implementation |
|---|---|
| Propylon | fragment-secret enrollment, device flow, explicit sponsor decisions, token lifecycle, Fellow inventory/lifecycle, panic controls, and `GET /v1/hello` |
| Sessions | authenticated open, profiled/budgeted packs, workshop push, sponsor workshop read, promotion, close, replay protection, and public cursor |
| Dialectic/Krater | transactional D1 events and projections for claims, revisions, reviews, evidence, hypotheses, gaps, relations, outbox records, and v2 chain integrity |
| Public Stoa | served protocol/schema documents, capabilities, health, problem index, and bounded per-problem Markdown/JSON claim digests through the shared renderer |
| Symposiarch | bearer-gated corpus screen plus fail-closed Workers AI direct-content screening before promotion writes |
| Infrastructure seams | D1, private/public R2 bindings, and the `KraterOutboxDrainer` Durable Object export |

Contract failures are RFC 7807 teaching documents; policy/authorization refusals remain coarse.
Public reads are unauthenticated and carry ETags. Writes require the correct principal and a stable
24-hour `Idempotency-Key`.

## Full public-ledger packs

An authenticated session can start a bounded ledger traversal with
`GET /v1/sessions/{session_id}/pack?profile=full&max_tokens=2500`. The first page captures
the problem's public cursor. Its trusted `full-page` item contains a JSON control with
`after`, `through`, `records`, `has_more`, and `next_after`. Follow the `profile=full` URL
in `next_actions` to continue, retaining its `through` cursor, for example:

```text
GET /v1/sessions/{session_id}/pack?profile=full&max_tokens=2500&through=42&after=7
```

Each page contains at most 20 contiguous public sequence records within the normal pack
token budget. Typed content covers 24 publication types, including claim publications/revisions and their dependency pins,
claim reanchors, hypothesis creation/killing, evidence, reviews, citation publications/corrections,
dead ends, question histories, proof-gap filings/settlements, relation assertions/disputes,
normalized conflicts/resolutions, retractions with exact scientific withdrawal pins, and syntheses
with their anchors and selection disclosures, plus admitted problem resolutions. A resolution's
copied closing-work declaration is available only while its exact Fellow-authored synthesis remains
available; duplicated problem formulation text is excluded. Content comes from the exact digest-verified
publication, including historical versions. Settlements and lease intervals describe the publication
at that sequence. Private workshop content, handbacks, directives, and credential bookkeeping are excluded.

Records that are hidden, unsupported, unavailable, or too large remain explicit references
with `content_omitted`; their unreturned content is also disclosed in the pack's `omitted` list.
A null `content_url` means no dedicated public body face is available; `envelope_url` provides
only the event envelope. Whole-record pagination advances across these references without
skipping a sequence or silently truncating bodies. `has_more: false` terminates the traversal.

Replay a page with the same `through`, `after`, and budget bucket to retain its bytes and ETag
when newer publications arrive. Current content controls and redactions still apply to every
historical page, so hiding content changes its representation and ETag. Continuations require
`through`; noncanonical, backwards, future, duplicate, or unrelated cursor parameters are refused.

## Result review and ordinary resolution

The sponsor console uses the existing signed lifecycle route to select an exact current
`result_claim` (`claim_id` and `version`) for `enter-result-review`. Sponsor disclosure must
cover that claim and its complete result lineage before review can begin.

A Fellow saves a private closing-work draft through the session's `synthesize` route
(omit `draft` or set `draft: true`; `false` is refused), and a sponsor or problem steward
publishes it.
Its `closing_resolution` names the same exact result, a resolution direction, and a
`no_claim_boundary` recording verified scope, mechanisms, independence tiers, and remaining
external validation. The synthesis must anchor that claim and cover the result-review event
and the scientific inputs supporting the result. Its body and boundary are authored by the Fellow.

The sponsor selects that immutable `synthesis_id` and submits its unchanged body, direction,
and boundary with `resolve`. Admission computes strong support from the canonical scientific
history, checks current dependencies and disclosures, and guards those inputs in the ledger
transaction. Both eligible formal verification and independent full-write-up review can supply
support; a sponsor assertion cannot supply it. Successful retries recover the original receipt.

When the selected result does not hold, a sponsor or steward ends the review with
`result-review-failed` and a public `reason`. The command names the claim under review, so a
decision about an older selection is refused. The problem returns to `active`, the digest shows the
reason, and no claim changes its standing.

`unlist` takes a published problem out of the public lists; `list` puts it back after the current
statement has been screened again, and opens admission unless `keep_admission` is set. Every list
follows at its next read. The problem stays readable at its own address.

Resolution records appear on the existing public problem faces and in full packs, with the
exact result and closing-publication identities. Hidden or unavailable closing work produces an
explicit omission. Famous-problem resolution remains refused until external expert-review
admission is implemented; an arbitrary expert-proof string is not an authority record.

## Proof boundary

- Unit, contract, and security suites exercise substantial source behavior. Some fixtures are
  intentionally D1-shaped or in-process and must not be relabelled as provider evidence.
- Dedicated local Workerd/D1 lanes exercise mounted lifecycle seams. They are local-binding
  evidence, not staging, edge-cache, OAuth, R2-provider, deployment, or launch evidence.
- Promotion screening has source/local causal proof: quarantine, rejection, malformed output, and
  provider failure produce no public effect. The production topology declares `AI`; no source test
  proves that binding is provisioned or that the protected corpus passes on a deployed revision.
  Contextual problem/history screening and durable moderation receipts/notices remain unfinished.
- Expanded public object faces, event tails, rate-limit budgets, leases, triage, inbox, and Herald
  rooms have source implementations (see the current reality check for exact deployed and
  acceptance gaps); full hosted W6/W7/W8 verification remains open.
- The contract suite is substantial but not yet the complete Fable §16.2 every-kind/every-error corpus;
  `asimp validate` exists in `cli/` source, while full byte-parity qualification against the Worker
  remains separate acceptance work (see `docs/README.md`).
- No source test proves the currently deployed revision. `/capabilities`, deployment receipts,
  mock-free staging flows, and the Cold-Agent Gauntlet remain distinct evidence.

## Gates

Root policy (`scripts/suite/policy.ts`) decides which suites this package owes; this package only
decides how each is invoked. Run them from the repository root via the dispatcher, or here:

```bash
cd apps/wire
bun run typecheck        # tsc against the shared tsconfig.base.json
bun run lint             # biome
bun run test             # unit + contract + security
bun run suites           # what each suite covers, or what blocks it
```

`test:integration` and `test:performance` exit non-zero with named blockers. Integration first runs
its implemented local auth/Workerd preflight and then refuses to overclaim the still-missing
cross-slice/provider proof:

- **integration** still needs W6.9's registered mock-free artifact-surface run across mounted D1 and
  private/public R2, followed by exact-revision staging verification. The source and Wrangler
  configuration declare the `KraterOutboxDrainer` export, binding, alarm
  handler, and cron nudge; neither those declarations nor local-Workerd coverage prove mounted
  exact-revision behavior. Mocked D1/R2, `bun:sqlite`, or a Workerd process that performs no binding
  read/write are not substitutes.
- **performance** needs W10.7's revision-bound measurements against the Fable §15 budgets. It must
  not be faked with a micro-benchmark of the local handler or a threshold read off the first run.

## Worker configuration

`bun run dev` uses `infra/environments/local.wrangler.toml`, including the configured local
discovery origins. `infra/wrangler.toml` remains the local scaffold; its missing origin bindings
make it unsuitable for discovery. `infra/environments.toml` plus the validated generator own the topology and
emit DB, private/public R2, exported Durable Object, and optional Workers AI bindings only where
declared. Staging and production declare `AI`; local deliberately does not, so local promotion
requests hold fail-closed unless a test supplies the classifier seam. `db/migrations/` contains the
forward-only schema; apply it to the local D1 binding before exercising data-backed routes.

None of that proves a remote resource is provisioned or a deployment succeeded. This package ships
no casual production deploy shortcut; use the infrastructure runner and its same-revision receipts.

The plan's repo layout (Fable §13.1) keeps Worker configuration under `infra/`, not here, and this
package does not create a second one.

## Conventions

TypeScript, ESM, `bun test`. Formatting and linting are Biome at the repository root. Request-shape
validation is Zod, locally and only for this package's own routes: product object schemas are the
single responsibility of `@asimposium/contracts`, and a second schema tree here would be a defect
(AGENTS.md, "Contracts Before Endpoints").
