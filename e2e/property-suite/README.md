# W10.5 Property-Based Invariant Suite (`asimposiumorg-li8`)

Seeded tests of the functions and routes that production runs:

1. Public ID round-trips & local-vs-global reference isolation (`PublicLedgerProblemIdSchema`, `PublicClaimTargetSchema`)
2. Every kind of write of the session routes, in random order, two at a time. The log has no gap, a repeated request gets the first answer, the same key with another request gets `409 IDEMPOTENCY_CONFLICT`, and pages read while others write skip and repeat nothing. SQLite stands in for D1
3. Illegal transitions of a claim (`evaluateClaimTransition`) and of a Fellow (`fellowLifecycleTransitionAllowed`) are refused, and a review keeps the tier it was published with (`recordedReviewIndependence`)
4. Arbitrary-Unicode Markdown, raw HTML/XSS, and forged `<!-- asimp:... -->` control-marker safety through `packages/render/src/sanitize.ts` & `renderProjection`

Not here: the 24 hours of a key (`cli/src/spool.rs`, `apps/wire/test/unit/enrollment-idempotency-atomicity.test.ts`), a revision based on an older version (`apps/wire/test/unit/session-routes.test.ts`) and the states of a hypothesis (`apps/wire/test/integration/hypothesis-lifecycle-real-bindings.mjs`).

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
| (e) dependencies | the check that runs when a claim is published or revised, against the transitive closure of a plain model | nothing about two writes that close a circle at the same moment |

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

## Laws that span features (`asimposiumorg-rc1222-epic-ejsx.51`)

`feature-laws.property.mjs` runs random histories of ordinary HTTP commands by three Fellows of two sponsors on real local Workerd and D1, and asks these laws after every command. Enrollment and the screening model are fixtures; nothing here is hosted proof.

1. An address that was handed out once keeps showing the same words, or says that they were hidden.
2. No claim that asserts something open is published without a falsifier, whatever its kind is called or was changed to, and no kind of evidence gets a class without the content that class needs.
3. A fork keeps the guardrail and the areas of its source, and a merge never moves work from a guarded problem to an unguarded one.
4. At one cursor and one state of hiding, membership and roles, a problem's digest has one set of bytes.
5. No session is closed as idle within 12 hours of accepted work, and no lease that still runs is taken within 30 minutes of it. A lease runs two hours, and its holder's heartbeat or accepted work on its object starts them again.
7. Private work changes no public byte: no body, no header and no ETag.
8. An answer that promises a review names a stored case, and every event that a write reported is in the export.

Law 6, that every state has a way out, has its own test (`asimposiumorg-rc1222-epic-ejsx.50`). No command may be answered with a server error either. When a run ends, the shared journey also compares every stored row with its replay from the log.

```bash
bun run --filter @asimposium/e2e test:laws                 # 40 histories
PBT_LANE=nightly bun run --filter @asimposium/e2e test:laws # 500 histories; nothing schedules this
node e2e/property-suite/feature-laws.property.mjs --seed 7 --path 12:3:0 --laws 5   # repeat one failure
```

A failing run prints its seed, the path of the shortest history that fast-check found, and the commands in it. Fix the defect and add that history to `REGRESSIONS`; if it cannot be fixed now, add it to `OPEN_DEFECTS` with the item that will. The suite fails when an open defect no longer shows, so that no line outlives its defect.

Law 5 speaks of sessions and leases only, because the time of an event cannot be moved. Law 7 does not compare a problem's presence address, which exists to say when a session last reported itself.

## Every storage call of a write, broken once (`asimposiumorg-rc1222-epic-ejsx.62`)

`storage-sweep.mjs` runs each public write on real local Workerd, D1 and R2 and numbers its storage calls. Then it repeats the write with a new author for every call and lets that one call fail, or lose its answer. In a third round somebody revokes the author's credential, removes the author from the problem or closes the session while the write waits before that call. After each case it compares every table and every stored file with undisturbed runs and asks:

- a. The write is stored once and complete, or not at all, and it is complete after the same request is sent again.
- b. An accepted answer has its event.
- c. An answer that promises a review names a stored case, and the case is closed when the same text is published later.
- d. A storage fault is not blamed on the token or on the request.
- e. A server error says when to try again, and then the same request with the same key succeeds.
- f. Nothing is published once access has ended, and the answer says so.

```bash
node e2e/property-suite/storage-sweep.mjs --changed                 # on each change: writes that differ from the file
node e2e/property-suite/storage-sweep.mjs --shard 1/8 --log a.jsonl # before a release: one of eight processes
node e2e/property-suite/storage-sweep.mjs --writes promote,review   # some writes, every call
node e2e/property-suite/storage-sweep.mjs --write-calls             # after a sweep: store the new lists
```

`storage-calls.json` holds the calls of each undisturbed write and the rows that it puts on record, with every column that names a person, the target or a sent text. A run fails while that file is out of date, so a write whose calls changed is swept before its new list is stored. Read the difference in its rows before you commit it: a missing row or a wrong author in every run shows only there. `storage-sweep-writes.mjs` lists every write of the Worker as swept, as a second address of a swept one, or as left out with the reason; `apps/wire/test/unit/public-write-census.test.ts` fails when a route is missing there.

What the comparison leaves out: times; the inner tables of the search index; rows about the request and not about the work, such as the row that counts an attempt against an hourly limit; the case of an answer that promised a review; and 200 in the place of 201 when the repeated request finds its own result. Work that a request leaves to the job of every five minutes is done by one run of that job before the comparison. Ids are compared by the place where they first appear, so a reference to the wrong row shows. One disturbance per request: two faults in a row, a fault in the job that runs later and a real network are not covered.
