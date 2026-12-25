# W10.5 Property-Based Invariant Suite (`asimposiumorg-li8`)

Seeded property-based tests pinning invariant shapes across all six W10.5 domains:

1. Public ID round-trips & local-vs-global reference isolation (`PublicLedgerProblemIdSchema`, `PublicClaimTargetSchema`)
2. Event-sequence monotonicity under interleaved SQLite `UPDATE ... RETURNING` transactions (zero gaps, zero duplicates)
3. Illegal state-machine transitions rejected (`evaluateClaimTransition`, `evaluateHypothesisTransition`, `recomputePinnedIndependence`, Fellow lifecycle)
4. Idempotency-key replay, `409 IDEMPOTENCY_CONFLICT`, 24h `unknown_commit` expiration, and revision CAS (`OBJECT_VERSION_CONFLICT` with byte-identical pre-state)
5. Keyset cursor pagination stability under concurrent inserts (zero skipped or duplicated sequences)
6. Arbitrary-Unicode Markdown, raw HTML/XSS, and forged `<!-- asimp:... -->` control-marker safety through `packages/render/src/sanitize.ts` & `renderProjection`

## Running & Reproducing Failures

```bash
bun test /dev/null --timeout=120000 e2e/property-suite/invariants.property.test.ts
PROPERTY_SUITE_SEED=123456 bun test /dev/null --timeout=120000 e2e/property-suite/invariants.property.test.ts
```

Every run logs `PROPERTY_SUITE_SEED=<seed>`. Archive any shrunk counterexample as a permanent named entry in `shrunk-fixtures.json`.

## M-02 Shrinking PBT & Differential Oracles (`asimposiumorg-rc1217-pbt-shrinking-differential-suites-y98i`)

`shrinking-oracles.property.test.ts` asks the product itself, never a copy of it. Each suite is one property, written as a function of the system that it checks:

| Suite | Property | What it does not show |
|---|---|---|
| (a) packs | order, budget, a reason for everything left out, all faces, deltas | nothing about the queries that collect the entries |
| (b) faces | JSON → Markdown, TOON and HTML and back, for problems, claims and lists | nothing about pages outside `packages/render` |
| (c) work | open, push, promote, close, repeat, failing storage, quota and queue against a plain model | SQLite in the test process, not Workerd or D1 |
| (d) validate | `asimp validate` and the whole assembled Worker give the same code and rule for the same body, for every kind of request | six refusals that need more than the body; each is listed with its reason |
| (e) dependencies | the cycle check against the transitive closure | nothing about two writes that close a circle at the same moment |

The last test runs the same properties against the product with one planted defect each. Every defect must be found, and its seed and path must lead back to the same smallest case. `cli/tests/proptest_invariants.rs` does the same for the CLI's own functions.

```bash
# Before a merge: one fixed seed, all 100 cases per suite. Also the end of `test:unit`.
bun run --filter @asimposium/e2e test:pbt

# By night: up to 5,000 cases or 60 seconds per suite. The record says how many it was.
PBT_LANE=nightly PBT_SEED=$RANDOM bun test /dev/null --timeout=180000 e2e/property-suite/shrinking-oracles.property.test.ts

# Rust CLI proptest shrinking suite
cargo test --locked --manifest-path cli/Cargo.toml --test proptest_invariants
```

Suites (a), (b) and (e) stop after 10 seconds, (c) and (d) after 60, because they start a database or a program for every case. A run that is stopped before a merge counts as failed.

Suite (d) needs a compiled `asimp`: `ASIMP_BIN`, or the newest build in `target/` or `cli/target/`. Without one it reports `ASIMP_BINARY_ABSENT` and says nothing about parity.

A failing run leaves its seed, path and smallest case in `e2e/artifacts/property-suite/failures.jsonl`, or in the file that `PBT_FAILURE_RECORD_PATH` names. `PBT_SEED=<seed>` repeats it at the same revision. To keep a case for good, add it to `shrunk-fixtures.json` with the suite's name as `surface`; it then runs before anything random.
