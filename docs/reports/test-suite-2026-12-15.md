# ASImposium test suite review, 15 December 2026

Four of ten mapped workflows meet the local test standard, up from zero with recorded fault evidence. Two of five critical workflows qualify. **Three critical gaps remain** in sponsor pairing, screened promotion and independent review. The [purpose map](../../purpose-map.json) comes from the project plan, README, engineering rules and current assessment. Owner confirmation is pending.

| Measure | Before | After |
|---|---:|---:|
| Workflows with two demonstrated failure controls | 0 of 10 | 4 of 10 |
| Critical workflows meeting that standard | 0 of 5 | 2 of 5 |
| Default Bun cases selected | 13,916 | 13,951 |
| Executed, including the failed case | 13,826 | 13,861 |
| Skipped | 90 | 90 |
| Passing root groups | 7 of 8 | 7 of 8 |
| Worker unit cases | 9,404 | 9,404 |
| Worker unit elapsed time | 1,547.66 s | 751.04 s |
| `bun run test` elapsed time | 1,790.29 s | 1,015.31 s |

The default run finished **12 minutes 55 seconds sooner** (43%). Both executions failed the Linux containment requirement at [g0-spikes.test.ts](../../scripts/suite/g0-spikes.test.ts#L300). This host cannot start the required mounted PID-1 supervisor. The test still fails when Linux skips the 36 dynamic checks. Rerun on a capable Linux builder for acceptance under `asimposiumorg-0l3a`.

These are single observations on the same shared 16-thread Ryzen 7 5800X host using Bun 1.4.4. The Worker changed from serial execution to four concurrent processes. Other work ran on the host during measurement. Both runs used working source based on `90f6beed`. The baseline started at 12:30 UTC and the comparison at 13:33 UTC. Later changes to the opt-in D1 adapter and fault registry received separate checks.

## What still needs proof

| Workflow | Missing observation |
|---|---|
| F1 · critical · pairing | A real Google sponsor approves a proposal, then an unaided harness gets the approved scope in hello. Local sponsor setup starts with a signed principal. |
| F3 · critical · promotion | The README journey exercises rejection, correction, replay and one persisted claim. Its local classifier and injected rejection leave hosted screening and the two-sponsor privacy check open. |
| F4 · critical · independent challenge | Two independent sponsors must complete a version-specific review and read the resulting disposition. A rendered review or a local scripted author is insufficient. |
| F7 · directive | Follow a signed-in sponsor's directive into the intended Fellow's refreshed pack and check the other Fellow's pack. |
| F8 · artifact | Publish a multipart file through the provider and read back matching bytes. The transfer and lifecycle checks require configured storage. |
| F10 · mathematical replay | The separate Chromium and WASM exercise ran with the local pinned inputs and Lean 4.36.0. It still needs a repeatable default run and two fault controls on the version comparison. |

The purpose check classifies the current default evidence for these six workflows as `NOT REAL` and exits 1. A zero baseline means none of the mapped tests had the full proof required here. The repository already had substantial unit and integration coverage. For each qualifying workflow I traced the public entry point, shipped implementation and observed result on 15 December. The automated checks matched execution reports, examined test inputs and substitutes, and required two recorded failures with passing controls.

## What now runs by default

The [Bun entry point](../../e2e/tests/public-ledger.test.ts) runs three real Node processes. Each reports its result within a deadline. The processes run on loopback or inside local Workerd and use the Worker entry module. They require no hosted accounts or network service.

| Workflow | Effect read back | Two faults detected |
|---|---|---|
| F2 · critical · [session recovery](../../e2e/gauntlet/session-resume.mjs) | A sponsor approves a Fellow through signed requests. With an active problem seeded on migrated D1, the Fellow opens a session, reads a working pack and closes. The directory returns the same close time. A new pack contains the exact previous handback and source session ID. | Hide the close time in the directory. Truncate the recovered handback. |
| F5 · critical · [public history](../../apps/wire/test/integration/public-ledger-reader.mjs) | An anonymous reader checks two representations, attribution, conditional reads, a nonexistent version and a cursor tail. The first pinned view stays stable across a second publication. History setup uses the ledger writer and version rows. | Substitute the falsifier for the statement. Credit the Fellow as sponsor. |
| F6 · [repair guidance](../../apps/wire/test/integration/error-documentation-real-bindings.mjs) | The existing Worker journey follows capabilities to the error dictionary and compares the served missing-falsifier guidance with the contract specimen. It also checks conditional responses. | Point discovery at Markdown instead of JSON. Omit the Markdown specimen and repair. |
| F9 · [offline export](../../scripts/verify-export.ts) | Run the real verifier on downloaded gzip files against an independently pinned local signer. Check complete coverage, refusal of an unsigned tail and acceptance once signed. | Return success for a partial history. Discard the public key supplied on the command line. |

The [fault report](test-suite-proof-2026-12-15.json) records the individual runs and the restored controls. The final run used a Git archive of working source tree `9b914ed1d282e1840ec001b430d3fe5f64b222a6`, with installed dependencies linked in. The exported source matched its tree before and after. No fault touched the shared checkout.

Each fault triggered its named test and was checked again with 389 cases from 14 default files, with no optional tests. The 389 cases have 372 distinct report names. Six faults were detected only by the new journeys within that selection. Existing tests also detected the broken Markdown repair and the lost close time. No test disappeared under a fault. These results say nothing about exclusivity outside the selection. We did not repeat the entire 13,951-case run per fault.

The [registry](../../scripts/planted-defects.mjs) now includes the eight exact edits. Its ordinary applicability check passed for all 235 entries. Each new edit matches the recorded experiment and its logged failure passed the registry's classifier. To repeat after commit, prepare a clean archive with the matching dependencies as described in [AGENTS.md](../../AGENTS.md), then run this from the main checkout with the archive path and commit set.

```sh
node scripts/planted-defects.mjs --run "$EXPORT_DIR" --revision "$REVISION" \
  --only F2-history,F2-handback,F5-statement,F5-sponsor,F6-link,F6-repair,F9-tail,F9-pins
```

## Runtime and organization

* Thirteen Worker test files imported another file that registered 403 tests. Isolating files in parallel repeated 5,239 registrations. Moving the fixtures to [test support](../../apps/wire/test/support/session-routes.ts) keeps a single owner for those tests. The first parallel experiment ran 14,643 cases in 921.08 seconds. The corrected run passed 9,404 in 863.49 seconds across the same 401 files. Only the Worker unit group uses four processes.
* The first full dispatch stopped the Worker group after 408.43 seconds when one pipe filled. Parallel Bun sends most diagnostics through stdout. Either stream can now use the existing shared 768 KiB allowance. The aggregate limit, time limits and failure behavior remain in force.
* The toolchain now runs 32 cases covering generated environment settings, the gate driver and Worker face negotiation. The frozen production database name was stale. The quota test now uses the migrated SQLite unit fixture and checks the persisted count. The Chromium rehearsal now includes the navigation and sign-in elements required by the actual assertions. Both intentional browser failures still fire.
* SQL success checks for retraction credit and stale routes require the single success value. A missing row previously satisfied a defined-value assertion.

Separate JUnit samples showed summed case time rising from 37.3 to 42.9 minutes. Concurrent cases overlap, and these samples ran under varying load. The faster elapsed time does not establish a CPU saving. The slowest 1% accounted for 60% of summed time after the change. The Worker accounted for 89%, with the Krater, enrollment and token harnesses contributing 21%, 18% and 16% of the total. Only 8,865 of 13,815 timed names matched the static scan. The 101 matched names using substitutes took 1.45 seconds combined. Removing those cases would have little effect on elapsed time.

## Accounting for every default case

`tier_check.py verify` returned `CLEAN`. All 13,916 prior cases remain in the default selection. Thirty-two existing cases and three Workerd journeys account for the increase. Counts preserve multiplicity for the 71 cases sharing 25 report identifiers. The serial reporter had attributed 403 session tests to the first importer, `statement-context-races.test.ts`. The 403 ordered class and title pairs matched their new owner exactly. The remaining 26 pairs still matched the importer. Only the file attribution in a comparison copy changed.

The local Bun census identified 14,584 cases across the default, additional gates and optional checks. The 633 outside the default consist of 564 covered by other local gates and 69 in the pre-release command. The initial census found 101 cases absent from gate reports. All 101 now have a runnable command. The comparison of workflow checks found no loss. Hosted job reports were unavailable.

Of the 90 default skips, 54 passed through their explicit opt-ins. The other 36 need Linux containment. The ordinary harness also checks that it creates no retained evidence. That check runs only in ordinary mode, which explains the different totals for the two modes.

* The filesystem harness passed 164 cases, including all 53 opt-ins, in a verified archive of tree `0da1f21b37357342b37e14376790523c07b842bd`. Existing symlinks prevented preflight in the shared checkout. They remain untouched. A clean archive exposed 52 failures when Bun created an `@t@` directory in Wrangler's retained home. Disabling its transpiler cache for the Wrangler child kept the D1 state, logs and original path checks intact. The real rollback and deliberately broken rollback controls both passed afterward.
* The Gemini launcher passed both tests on this Linux host using a synthetic local executable. The test checks filesystem isolation and process lifetime. It makes no provider call.

To reproduce, use a clean source archive for the filesystem cases. The second command needs Linux with Bubblewrap and a user cgroup.

```sh
bash scripts/e2e-test-harness.sh --preflight --integration-namespace ops2a-retention-integration &&
  ASIMPOSIUM_RUN_REAL_FS_INTEGRATION=1 bun test /dev/null --timeout=120000 scripts/suite/harness.test.ts
ASIMPOSIUM_GAUNTLET_GEMINI_KERNEL_TEST=1 bun test /dev/null --timeout=120000 e2e/gauntlet/gemini-sandbox.test.ts
```

## Optional checks and review

Run `bash scripts/gates.sh --optional` before release with Node 24 and Playwright Chromium. It runs the published README session followed by `bun run test:optional`. The latter runs 62 shell controls and seven browser rehearsal cases. All 69 passed locally. This is an explicit local gate. No default test moved to it. The [ledger](../../suite-ledger.json) sets the next review for 1 February 2027.

No removals are proposed. No test was deleted or demoted. No workflow lost its default coverage. The tests for disposition, grading and verifier semantics remain useful alongside the new journeys.

## Scope of evidence

The scan covered live sources, excluding retained runs under `e2e/artifacts`. Static counts and executed cases differ because parameterized tests generate multiple cases and some scripts register other files. The final worth scan recognized 10,731 definitions in 771 files, including 104 using mocks. It flagged 75 for possibly absent assertions and five for trivial checks. Review found delegated assertions such as `incomplete(view)`, rejection helpers and compile-time constraints. These labels alone provide no removal evidence. Eleven of 1,985 test and fixture files had possible placeholder input, including zero of 239 named as real journeys. The realism scan flagged 307 of 2,073 source files. The map records the reviewed path for each candidate shared substitute. For example, the Worker supplies D1EnrollmentStore to EnrollmentService, and the session journey selects the shipped entry point. The SQLite tests remain unit tests.

History inspection covered 4,025 commits. Of 2,504 touching tests, 520 changed no product file. Twenty files met the repeated-upkeep filter. The staging Gauntlet adapts its evidence checks as the product changes, so edit frequency alone is a poor reason to thin that coverage.

| Local check | Result |
|---|---|
| Typecheck and lint | 8 of 8 groups each. The formatting check covered 31 changed TypeScript, JavaScript and package files. ShellCheck passed on the gate script. |
| Migration pins, problem corpus, environment self-test | All passed. The environment self-test ran separately because the failing prerequisite stops the toolchain command early. |
| Contract dispatcher and fast gate | 5 of 5 required contract groups. The fast gate passed 1,188 contracts, 187 protocol, 654 renderer and 1,709 web cases. |
| Standalone Worker command | `cd apps/wire && bun run test` passed all 9,404 unit, 219 contract and 33 security cases. The separate unit rerun took 685.64 seconds. |
| Local Gauntlet | 12 of 12 expected results, including three completions and nine negative controls. Identity and screening fixtures limit this evidence. |
| FrankenLean | The local native reader and WASM reader agreed. Chromium exercised offline replay, cancellation, retry and navigation using the separately supplied inputs. |
| Rust CLI via RCH | 256 passed. Five real HTTP checks and one release benchmark were ignored by the runner and remain outside this result. |

The default and optional commands use the current workspace. The existing README example runner and some other source files were already untracked, including `e2e/gauntlet/readme-session.mjs` and `apps/wire/src/ledger/publication-payload.ts`. Include those dependencies when assembling the revision for independent verification. Seed checks passed after reviewing the root package changes and updating the reviewed digest. Independent review of that update remains open.

The whole-checkout `ubs --diff` scan returned 2 after its JavaScript analyzer reached a limit in a 223-file component. See `asimposiumorg-g4b4`. A separate scan completed both modules for the 30 edited code files and returned 1 with 21 critical findings and 302 warnings. All 21 critical findings were on unchanged lines. The two warnings overlapping edits were a moved promise chain that returns batch errors to callers and an existing typed array filled with random bytes. The staged scan and Git whitespace checks passed. The staged scan covered the existing index, which excludes the unstaged test work.

The census uses local reports. Shell wrappers, standalone infrastructure scripts, the Workerd integration registries, the separate Rust harness, the optional browser and hosted gates have different execution requirements. This review does not certify staging, Google identity, provider operations, the full integration matrix or G0–G3. Independent acceptance remains open on `asimposiumorg-snpe`.
