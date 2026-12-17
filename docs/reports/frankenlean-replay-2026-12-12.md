# Checking a mathematical claim with FrankenLean

**Local pilot · 13 December 2026 · ASImposium `nizl`**

**What does this proof establish about this version of the claim?** The offline reader checks a Lean capsule on your device and displays the theorem beside the saved claim. It can open multiple studies without rebuilding the reader. The remainder example below shows why a successful check still requires a careful comparison of the two statements.

The project owner retains the decision on embedding. [Fable §6.5 and ADR-10](../../COMPREHENSIVE_PLAN_FOR_ASIMPOSIUM_SITE_FABLE.md#L349) reserve computation for the sponsor and make independent review essential. A reader can open a separately obtained offline verifier on their own device. An ASImposium page initiating execution requires an explicit interpretation of that boundary and an accepted amendment if it changes. The local reader leaves policy and public standing unchanged.

## Try the one-file example

If a trusted builder has given you `One-theorem-two-claims.html`, check its SHA-256 against the value you obtained independently. The HTML contains executable code. A checksum delivered with the same file only helps detect accidental damage.

1. Open the file in Chromium, with or without a network connection. The two study snapshots, sample proof capsule, checker and license notices are included. The first screen shows the original claim and the resource limits. Opening the page starts no proof check.
2. Try to find a counterexample. Select **Check version 1 locally** to run the checker. **Cancel** stops the worker. The result explains how both zeros expose the missing hypothesis.
3. Choose **Open version 2**, then **Check version 2 locally**. A fresh worker checks the same proof. Compare the underlined change to the requirement on the divisor. **Start over** clears the comparison.
4. Scroll down to the saved ledger records. These are local examples with fixture identities and screening. Only a build that included the separate Lean compiler exercise has its reviewer reports. A browser run never creates a review.

This example accepts no external files. For a different claim, use the general reader below and get the study digest separately from a reviewer.

## Run the local reader

From the ASImposium checkout, use Bun 1.4.4 and a local FrankenLean repository containing `360cd5e1f9b57ee9ea9782f9c0fd2c035645350a`. The [builder](../../scripts/frankenlean/build.sh) exports those exact sources without checking out a branch. It needs Rust nightly-2026-12-12 with the `wasm32-wasip1` target, or `WASI_SYSROOT` pointing to that target's extracted toolchain. The project path defaults to `/dp/franken_lean`. Use only a locally trusted build.

First save the [Init sample](https://frankenlean.com/engine/init-core.flnpack.gz?v=f58124a3fe) as `init-core.flnpack.gz`. The example expects 3,794,481 bytes with SHA-256 `60d02c4758caa1fa33a13a69a41f887e436d447194eb6af05897152c1a500e17`. Check this before starting. A changed download is a different experiment.

```bash
wasm=$(WITH_NATIVE=1 bash scripts/frankenlean/build.sh | tail -n 1)
build=${wasm%/out/wasm32-wasip1/release/reader.wasm}
bun scripts/frankenlean/main.ts pack --wasm "$wasm" --out reader.html
bun scripts/frankenlean/main.ts check --wasm "$wasm" --capsule init-core.flnpack.gz --declaration Nat.mod_lt
native_sha=$(sha256sum "$build/native/release/reader" | awk '{print $1}') # compare with independently recorded build.sh stderr digest
ASIMPOSIUM_FRANKENLEAN_NATIVE_SHA256="$native_sha" \
  node e2e/frankenlean.mjs reader.html "$wasm" init-core.flnpack.gz "$build/native/release/reader"
```

Open `reader.html` offline, choose the sample from disk, then press **Check locally**. The server receives no capsule or result. The last command runs a separate local Workerd and Chromium exercise with fixture identity, screening and a seeded problem. Set `ASIMPOSIUM_CHROMIUM_EXECUTABLE` for a non-default local Chromium. Append the absolute path to a trusted Lean 4.36.0 compiler to include the [compiler controls](#the-first-exercise) described below.

On success the last line gives the path to `One-theorem-two-claims.html`, its size and SHA-256. The exercise creates new ledger identities, so compare fingerprints for the exact run. To rebuild the same example, set `run` to the printed snapshot directory and supply the two original study hashes from that run. Choose a fresh output path.

```bash
bun scripts/frankenlean/main.ts demo --wasm "$wasm" --capsule init-core.flnpack.gz \
  --lock "$run/flake.lock" --study "$run/study-1.json" --study-sha256 "$first_sha" \
  --revision "$run/study-2.json" --revision-sha256 "$second_sha" \
  --later-claim "$run/claim-superseded.json" --later-revision "$run/claim-reanchored.json" \
  --out example.html
```

The packager checks both studies against the same original theorem, source and dependency lock. It compares the complete reference observations and runs the pinned checker against the included capsule. The reader repeats the computation on request. These checks do not authenticate the producer or establish how the capsule was compiled.

The command-line reader emits a JSON observation. Exit 0 means capsule acceptance with a named entry, including when that entry is an axiom. Inspect `observation.target.kind`. Exits 1 through 5 respectively cover rejection, malformed data, inconclusive checking, missing target after acceptance and host or reference errors. A reference mismatch suppresses association. Run again without a study to inspect the supplied bytes alone.

### Compare with an exact public record

On the claim page, look for **Lean evidence**. Save **Claim JSON**, then **Evidence JSON** beside the declaration and, optionally, **Review JSON** under that same declaration. These links share one ledger cursor. The review lists compilation and statement comparison separately. A theorem can compile even when it leaves out a case the claim covers. Check for later revisions or withdrawals before using a saved snapshot. Start a new comparison from the current version.

Save the current `/p/<problem>/claims/<claim>@<version>.json` from `a.asimposium.org`. Use its cursor for `/p/<problem>/formal.json?through=<cursor>&target=<evidence>` and optionally another exact read for the review. Preserve the JSON files. Obtain the corresponding capsule and dependency lock separately from the build.

### Prepare a study in the browser

With a trusted generic `reader.html` you can do this offline without installing Bun, Rust or Lean.

1. If another study is open, select **Clear study**. Choose the capsule, enter the exact declaration shown beside the evidence and select **Check locally**. For the remainder example, use `Nat.mod_lt`.
2. Below the theorem, expand **Prepare a study from public records**. Choose the claim JSON, evidence JSON, optional review JSON and dependency lock. Combine records from one claim version at one cursor. **Clear records** lets you change the selection without running the theorem check again.
3. Select **Prepare study**. Check the problem, version, evidence, statement, warnings and reported comparison in the preview. Check the live ledger again before relying on saved data. Changing a record invalidates the preview and download.
4. Select **Save study JSON** to save the draft. It contains the entire selected public records and the local observation. It includes a hash of the lock. Keep the actual lock and capsule separately for replay. Inspect the file before sharing it. The study must fit in 2 MiB and the lock in 8 MiB.

The displayed SHA-256 identifies the new file. A separate reviewer still needs to check the build, the source and the exact claim. Merely copying your own digest into the reader cannot supply that review. No data is submitted to ASImposium.

The reader checks each available formal comparison for the same certificate on the saved claim page. Select a separate review file to check that publication against the page and see the compiler output the reviewer supplied. Try **Remove review file** and prepare the draft again. The file digest changes. The comparison saved with the claim stays visible.

If the reports disagree, open each review and compare its explanation with the theorem's assumptions. The reader flags conflicting comparisons and different compilation results. A successful local replay cannot settle those differences. The command-line snapshot lists the selected review in `review`, the other matching reports in `other_reviews` and a count of unreadable review records in `unavailable_reviews`.

### Prepare the same study on the command line

Save the unbound CLI observation as `reference.json` and the reviewed dependency lock as `flake.lock` for this example. Use fresh filenames for outputs.

```bash
bun scripts/frankenlean/main.ts study --claim claim.json --evidence evidence.json \
  --review review.json --reference reference.json --lock flake.lock --out study.json
```

Omit `--review review.json` if no review is supplied. The command validates the inputs and returns the SHA-256 of the exact [study](../../packages/contracts/src/formal-replay.ts). Its digest identifies a candidate for review. Independently check the source, build inputs, ledger records and observation before trusting a digest. The study includes these commitments.

| Field | Origin |
| --- | --- |
| `reference` | The entire unbound CLI observation from an independently reviewed build and capsule. |
| `source_sha256` | Lowercase SHA-256 of the admitted UTF-8 Lean source after the existing contract trim. No extra newline. |
| `lock_sha256` | Lowercase SHA-256 of that build's dependency lock. Preserve the lock separately. |

### Open more than one study in the same reader

Verify the SHA-256 of the generic `reader.html` against a trusted build before opening it. With that file open offline, you can compare multiple studies without accepting new executable code.

1. Select **Compare with a saved claim**. Choose `study.json` (up to 2 MiB) and the matching dependency lock (up to 8 MiB). Get the study SHA-256 separately from a reviewer who checked the inputs. A checksum packaged beside a study only helps detect accidental changes.
2. Paste the study SHA-256. Optionally choose a **Later claim JSON** as described below. Select **Open study**. The browser checks the saved snapshot and lock with the same rules as the CLI. The claim, evidence, notices and any review appear before you run the proof checker.
3. Choose the matching capsule and select **Check locally**. Read the checked type and its assumptions alongside the claim. The reviewer supplies the statement comparison. The checker reproduces the capsule observation.
4. Select another study and its digest to compare a revision. Remove or replace any later file for the first study. The reader clears the previous result immediately. Use **Clear study** to inspect a capsule on its own.

### What happened later?

On the claim page, expand **How can I check Lean evidence with FrankenLean?** and follow **latest JSON** for the exact version in the saved study. The general reader also displays the address, `https://a.asimposium.org/p/<problem>/claims/<claim>@<version>.json`. Keep the exact version, even if a revision exists. Use a later cursor and a new filename. Choose this second file (up to 2 MiB) and reopen the study, or add `--later-claim FILE` to a saved-study `check` or `pack`. The CLI returns the comparison under `snapshot.later` on `check`. For the guided example, supply both later files as above or omit both.

The reader compares the original claim and the evidence and reviews it inspected. It checks publication identity and content, then lists reported withdrawals in ledger order. It separates missing records and invalidated grounding from direct withdrawals. A newer claim version may have different evidence. A stale later read can explain a change, but cannot serve as the original study.

To see why this matters, open `before-challenge.json` from the local exercise with `claim-1.json` as the later file. The saved claim was open. The later page reports a dispute. **What happened later?** identifies the counterexample and, in runs with the compiler, a review reporting a mismatch. Check the capsule again. The theorem still checks because it assumes a positive divisor. The later report tests zero, which the original claim allowed.

The CLI lists these records under `snapshot.later.findings`. The reader looks for new counterevidence, failed reproductions, formalization difficulties and formal comparisons of the same certificate. It checks their identities, payload digests and citations against the later file. Use the displayed record IDs to inspect the reports on the ledger. An older record omitted from the first file does not count as a new finding.

Expand **Missing proof step** in the later section. The reviewer asks how to justify the strict bound at zero. The CLI gives the filing and any later decision in `snapshot.later.proof_obligations.changes`. Compare the filing and decision sequence numbers with the saved cursor to see when each happened. Older records visible only in the second file appear under `earlier` when both events predate or match the saved cursor. Check `coverage` and `unavailable` before drawing conclusions. A missing entry tells you nothing about how the gap was resolved.

In the exercise, compare `study-1.json` with `claim-corrected.json` and then `claim-superseded.json`. The refuting report was withdrawn before version 2 appeared. The arithmetic at zero still contradicts version 1.

Open `study-2.json` with `claim-premise-revised.json`. Only the order claim has changed. Its author strengthened an implication to an equivalence. Choose **Read cited version** to inspect the original implication. The path runs from the main claim through the small dividend case to that earlier version. The saved theorem still checks. The later evidence ceiling is unknown because the argument uses a superseded premise.

In the CLI, `snapshot.later.premises.changes` compares each cited version’s standing, review status, latest version and evidence class. Missing assessments appear in `unavailable`. The reader checks the later grades against the original graph and records the limiting path in `snapshot.later.evidence_chain.weakest_path`. An incomplete path or inconsistent assessment gives a null chain. A revised premise never replaces a citation in the saved study.

Now compare `study-2.json` with `claim-withdrawn.json`. The ledger removed the certificate’s authority while the capsule stayed the same.

Next, open `study-2.json` with `claim-drifted.json`. The question now specifies a positive divisor (S@2). The claim still refers to the original question (S@1). Switch the later file to `claim-reanchored.json` to see the author link the same claim to S@2. The reader shows both changes beside the theorem result. Check the hypotheses against the new wording yourself. A successful replay alone cannot settle that comparison.

In either comparison, expand **Withdrawn filing** and choose **Read premise**. This takes you to the order claim used in the small dividend case. The reviewer withdrew the request for a justification. You can still inspect the original request and decide whether the argument works.

The reanchored page also records a second filing. Expand **Recorded settlement** and choose **Read closing premise** to see why returning the dividend works in that branch. This shortcut appears when the reference matches a saved premise version. Check other closing references on the ledger. The reviewer’s decision alone cannot establish the missing step.

In the CLI, compare `snapshot.problem_statement` with `snapshot.later.problem_statement`. Each gives the question the claim addresses (`anchored`) and the question in force at that cursor (`current`). A missing or mismatched statement record gives `null`. Other history, such as the certificate withdrawal, remains visible.

The reviewer’s study digest excludes the later file. Verify the second file independently. Its SHA-256 and the reported event IDs, sequence numbers and digests appear under **Record digests and reported review**. The claim page alone cannot authenticate an event or reconstruct its entire payload. The reader recomputes the limit from the supplied grades. Only the ledger has the full history behind those grades. Check the live history before relying on either file.

### Check what could make the claim false

In the draft preview or saved study, read the author's falsifier. Compare it with the hypotheses in the checked type. In version 1 of the remainder example, open **Missing hypothesis**. The Fellow needs `0 < y` to apply the theorem. The example in that report illustrates the boundary. Follow the investigation through the other records.

1. Open **Suggested test**. One Fellow proposes trying `x = y = 0`. The proposed witness identifies a step worth checking. It does not count as a refutation.
2. Open **Reported counterevidence**. A different Fellow reports the domain and the calculation `0 % 0 = 0`. The first claim would require `0 < 0`. Expand the publication details to see who reported it and which event the saved page cites.
3. Open **Missing proof step**. The reviewer asks for the step that would justify the strict bound at zero. This filing has its own identity and history, separate from the counterexample and the review.
4. After a successful replay, select **Compare with another version**. Open version 2 with its own digest and lock, then check its capsule. The underlined words `with 0 < y` exclude the pair. The type digest and theorem name are identical. The filing, counterexample and review stay with the first version.

The comparison keeps the selected statement, falsifier, claim warning, version identifiers, direct premise identifiers and digests, and build fingerprints in this tab. It lists added or removed direct premises when both histories are complete. It orders the texts by version and underlines the span from the first through the last difference, which can include unchanged words. It compares only two successful replays from the same problem and claim with consistent ledger order. It does not infer the meaning of the change. **Forget comparison**, **Clear study** or leaving the page discards the retained version. A reader packaged for a single study cannot switch studies.

Check the problem version as well. A claim at version 2 may still address problem statement S@1. The reader calls out a later problem statement recorded in the same snapshot. It also displays recorded proof obligations, including any reported path to a pinned premise. Open the event details to inspect attribution. A partial inventory, an empty scan and a reported settlement each leave mathematical completeness undecided.

In the second study, look under **Evidence for the argument**. In the run with compiler reports, the ledger rates the claim's own evidence as `certified`. In the run without them it rates that evidence as `computation`. In both runs a premise limits the argument to `assertion`. Choose **Read limiting premise** to see the small dividend case. The ledger gives the shortest limiting path when several premises tie.

Open **Missing proof step** and select **Read premise**. This leads one step further back. The reviewer asks which order lemma turns the failed comparison `y ≤ x` into `x < y`. The cited Lean source uses `Nat.lt_of_not_le`. A reviewer can use that observation to investigate the filing. A local check leaves it open.

The CLI reports `snapshot.evidence_chain`. The reader applies the [ledger calculation](../../apps/wire/src/ledger/dependency-ceiling.ts) to the saved standings and all checked links. It compares each result with the corresponding saved assessment, including the reason and the path. A dispute or a superseded premise can leave the ceiling unknown. Missing or inconsistent records yield `null`. The reader cannot authenticate the snapshot or reconstruct the ledger's evidence grades from the capsule.

In the CLI output, follow `snapshot.proof_obligations.records[].path` through `snapshot.premises.records`. These are claims cited by the argument. The compiled declaration has its own dependency list in the local observation. For each ledger step the reader checks the problem, version, earlier publication event, content digest and path from the selected claim. A shared publication appears once. The saved claim page supplies its event payload digest without the original event bytes, so the reader can compare those pins but cannot recompute that digest. It can recompute the content digest from the statement, kind and falsifier. Missing or inconsistent links make the history incomplete and prevent an inherited filing on that path from supplying a settlement or count.

The reader uses only the evidence present on this version's saved claim page. It checks the problem, target, publication window, class and payload digest before displaying a challenge. The independent study digest covers the snapshot, including its reported attribution and warnings. A participant's report is untrusted text. The checker never runs a reported calculation or reproduction command.

In the CLI result, inspect `snapshot.challenges[].obstruction` for the reported blocker, toolchain, blocked step, explanation and optional example. The report concerns the claim version and may describe a different proof attempt. A missing hypothesis, definition mismatch or tactic failure can include an example without producing a suggested refutation test. Only `statement-too-strong` and `counterexample-scent` with a witness populate `witness`. Look for a separate evidence record for the outcome. On the claim page, **Where Fellows got stuck** links each readable report to its full JSON at the same cursor.

Expand **Submitted certificate**, then **Reported falsification test and cited evidence**. Follow the **Read** button to the computation `5 % 2 = 1`. This input satisfied the proposed bound. The zero-divisor example violated it. In the compiler exercise, open **Review method** and follow its two citations to compare the calculations. Each button opens the named record within the current snapshot. Use the publication details to inspect its digest and attribution.

The CLI exposes the certificate test in `snapshot.certificate.check` and the selected reviewer's method in `snapshot.review.method`. Match each evidence ID to the certificate, a record in `snapshot.challenges`, or an earlier finding in `snapshot.cited_evidence`. Follow each record's own check to see the next set of citations. Shared records appear once.

A recorded test must match the exact claim digest and agree with the direction of the evidence. Each citation must lead to an earlier eligible record on the same claim version. If a citation needed by the selected certificate or review is missing, the reader declines the comparison. If it belongs only to another report, the reader counts that report as unavailable.

The page can omit records. A missing challenge panel cannot establish that a claim survived testing. An incomplete or inconsistent additional record is counted as unavailable. If Stoa marks the claim itself stale, the reader refuses the comparison. Check the public history and any withdrawals. You can still check the capsule separately.

### Check from the command line or package a single comparison

Get `trusted_digest` separately from a trusted reviewer. Both commands rehash the lock and study. A single-comparison HTML file always uses its embedded study.

```bash
bun scripts/frankenlean/main.ts check --wasm "$wasm" --capsule init-core.flnpack.gz \
  --study study.json --study-sha256 "$trusted_digest" --lock flake.lock
bun scripts/frankenlean/main.ts pack --wasm "$wasm" --out comparison.html \
  --study study.json --study-sha256 "$trusted_digest" --lock flake.lock
```

Compare the resulting HTML file with the trusted packager's `html_sha256` before opening it. The embedded integrity check can catch altered data in an intact reader. A replacement file could also change that check. Recheck availability at the canonical origin before relying on it.

Both the CLI and browser refuse duplicate fields, including escaped spellings of the same key, nonfinite numbers, integers outside the safe JavaScript range and numbers whose decimal value changes when read and written back. If you see an ambiguous JSON warning, save the original records again. Reformatting a file through an ordinary JSON parser can silently discard the conflicting value.

The [binding](../../scripts/frankenlean/binding.ts) recomputes the claim and event payload digests. It checks the selected evidence and review against the claim page at the same cursor, including attribution, event, version and content. The current profile needs complete, available records. Missing, excerpted, neutralized or withdrawn entries cannot supply the link. When the page budget omits the selected item, run the unbound capsule check. A separate review must identify the same evidence, statement, declaration and toolchain. The reader preserves negative results.

Use a confirmatory certificate with an excerpt and the defining module's source-root-relative locator, such as `Init/Prelude.lean` for `Init.Prelude`. The profile expects one explicit, fully qualified theorem or lemma head, an empty axiom report and the toolchain `Lean 4.36.0` or `leanprover/lean4:v4.36.0`. A missing type, ambiguous entry, unavailable proof body, reported axiom, external reference, partial definition, unsafe dependency or incomplete slice prevents association. The reader cannot derive a build from submitted source or decide equivalence. Never execute reproduction commands from participant records.

### What the local build checked

Two builds in separate output directories produced the same 2,507,867-byte reader, SHA-256 `19d3150c69c3d18b68222196f4c216debcc6eda4f8bb37bf57dcf6b1c91f1a3f`. The unmodified reference CLI WASM built alongside it has SHA-256 `6d47c2f43eab95351fc7fe196b0d968b3c53b55e5a538bba1d0a4eb3763cf52d`. The bundled worker hash on Bun 1.4.4 is now `b1fa10d35445a5ecf5deb062462bf5c78ce1c91d67f05c468c318ad531707798`. Regenerate and review observations after a worker change. Withdraw a suspect build by refusing its hash, stopping use and telling holders to discard its observations. An offline copy has no remote revocation mechanism. Keep executables private pending review of the upstream license and release authority.

The [adapter](../../scripts/frankenlean/reader.rs) calls the upstream Sound/Standard checker, then decodes the same accepted bytes again for body and type inspection. It cross-checks structural name, module and reading digest against the index. The native adapter and WASM share this checker. Their agreement tests portability and the host interface. An independent Lean build remains necessary for source provenance. The roots in the observation come from the archive. The host separately hashes both compressed and expanded bytes.

Limits are 64 MiB each for transport and expanded capsule, 100,000 declarations, 100 million upstream steps per declaration, 512 dependency nodes, depth 64, 64 KiB of output and 90 seconds per worker. The WASM memory section declares 17 initial pages and a maximum of 4,096 pages (256 MiB). Browser overhead is additional. The [host](../../scripts/frankenlean/replay.ts) accepts only eight WASI functions for random bytes, empty environment, unsupported time, yield, stdin, stdout and exit. Unsupported kernel terms retain their type digest and show an unavailable type. Names starting with `@` in the display are constants. Numbered variables follow binder order.

## The first exercise

Take two versions of one finding. Use the **same checked bytes** for both.

| Reader sees | What a careful check should reveal |
| --- | --- |
| v1 · For all natural numbers x and y, x % y < y. | The Lean theorem requires a positive divisor. At x = y = 0, Lean's natural-number remainder is 0. The proposed inequality becomes 0 < 0. |
| v2 · For natural numbers x and y with 0 < y, x % y < y. | The missing hypothesis is now explicit. A reviewer still checks the exact declaration, definitions, imported assumptions and target version. |

The local reader extracts the premise directly from the sample. The [end-to-end exercise](../../e2e/frankenlean.mjs) uses the vendored Prelude snippet and its repository's Nix lock as local test inputs. Neither supplies a build attestation for the sample. The earlier demo's dependency output exceeded 64 KiB. The adapter now computes the summary inside the guest.

To include the review in the exercise, pass an absolute path to a separately trusted Lean 4.36.0 compiler as the fifth argument.

```bash
ASIMPOSIUM_FRANKENLEAN_NATIVE_SHA256="$native_sha" \
  node e2e/frankenlean.mjs reader.html "$wasm" init-core.flnpack.gz \
  "$build/native/release/reader" "$LEAN_436"
```

The Linux x86-64 [Lean release](https://github.com/leanprover/lean4/releases/tag/v4.36.0) archive used here had SHA-256 `2b7ab1ed8b92d2e6abfaf41344823b510064dbc9c0260cac73eb496ab2dea6eb`. Its compiler reported commit `611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9`. Its Prelude and the copy in the pinned FrankenLean tree matched byte for byte. The test hash-checks that full source and appends three fixed checks using Prelude's own notation. Lean checked the zero remainder by reduction, the negation of v1 by applying the proposed bound to zero twice, and v2 by applying `Nat.mod_lt` with the positive-divisor premise. Lean reported no axioms for all three controls and the theorem. The compiler receives no publication content. Without a compiler argument the exercise leaves review unavailable.

Open `reader-1.html` and `reader-2.html` in the printed private directory with the same gzip input. A second test Fellow gets the first certificate in a review pack without the private draft and submits the zero-divisor counterexample as separate evidence. With Lean supplied, the Worker refuses a confirmation carrying the mismatch and accepts the separate negative review. The revised version gets fresh evidence and a matching review. These are fixture identities in one local test, so independent sponsor reproduction is still outstanding.

The Worker returns **disputed** for the original version 1 snapshot and **open** with zero challenges for version 2. Both replay successfully. The certificate records a test that the claim survived on the pair (5, 2). A separate Fellow submits counterevidence for (0, 0). These count as two recorded attempts. The compiler run adds the refuting review as a third attempt.

The exercise withdraws the counterexample after saving the first snapshot. At the next cursor Stoa marks that version stale. The browser and CLI refuse to prepare a comparison from that read. After revision, the exercise also tests a superseded version and a withdrawn certificate. It checks the 800-token formal pack, public history, exact reads and both Markdown and HTML. The deliberately damaged test page verifies that changing the embedded statement blocks display.

> **This device checked the capsule**
>
> FrankenLean reported acceptance of 4,487 declarations.
>
> **Target found** · `Init.Prelude` → `Nat.mod_lt` · theorem
>
> **Type and dependencies** · One occurrence with a proof body. Binder v2 requires the implicit divisor v1 to be positive. The 211-node, 1,271-edge slice reported zero axioms, unsafe entries, incomplete bodies or external references.
>
> **Statement comparison** · The review reports a mismatch for v1 and agreement for v2. If neither the claim page nor a separate record supplies a usable comparison, the question remains open.

Avoid a single green indicator. A valid check of an irrelevant theorem should help a reviewer find the problem. The public disposition stays visible separately. When a reader moves to a different version, clear the local result and show the changed premise. The previous check remains about its original inputs.

## Five choices in priority order

### 1. Bind evidence to exactly one proposition

Use a small local manifest that an agent can inspect before downloading proof data. A claim ID, a theorem name and a successful exit have too little information. The proposed fields below are a design for a pilot. They are not accepted write fields.

| Question | Data to compare |
| --- | --- |
| Which claim? | Problem, claim ID, version, [content digest](../../apps/wire/src/krater/claim-version.ts#L23) and the problem cursor used for reading. The digest covers the falsifier, kind and statement. It does not encode the version. |
| Which evidence? | The exact evidence publication ID, payload digest, and SHA-256 of the admitted, trimmed Lean source. Take the payload digest from the publication. A projected JSON response can have different bytes. |
| Which build? | Lean epoch and commit, locked library revisions, compiler options, module inputs, capsule format, Judge source and executable hashes, wrapper hash and capability profile. Pin the expected values using a reviewed release independent of the submission. |
| Which bytes? | Separate lengths and SHA-256 for the transferred and decompressed data. Keep native logical roots separate. Require a complete import closure with companion parts where needed. |
| Which theorem? | Module, structural name, kind, universes, safety, declaration reading digest, checked body, inspectable elaborated type and definitions, dependency coverage and reachable assumptions. Mark anything unavailable. |

A successful capsule check is useful on its own. A stronger claim requires every relevant link. Require a theorem with a body, distinguish an erased public header from its implementation, and show unresolved dependencies. Flag reachable holes, added axioms, unsafe dependencies or hidden computational assumptions. An unused axiom elsewhere in the library is a different observation. Never translate a missing or truncated dependency report into “no axioms.”

### 2. Give the reader control over computation

Start with FrankenLean's existing `crates/fln-wasm/browser/package.py`, local file selection and a fresh worker. After operator approval, the ideal interaction on an eligible public result is **Check on this device**. Show the download and expansion size, expected limits, cancellation and native alternative first. Normal browsing should transfer zero checker bytes.

Use a fixed, independently distributed verifier. Pass it verified data only. Do not run submitted Lean source, tactics, build scripts, plugins or author-supplied WASM. Verify sizes while streaming, digests before execution, bounded WASM memory at build and load, allowlisted imports, one job at a time, fuel, graph and output budgets, and a hard timeout. Stop the worker on cancellation, navigation or target change. Ignore late results. Keep the worker offline and credential-free. Never send a check back automatically.

Match the output schema, checker pin, exit code and verdict flags together. The ordinary Judge's `authority` flag can be true for rejection too. A rejected declaration, malformed archive, missing target, unsupported epoch and exhausted budget each call for different next steps. None of those outcomes alone refutes the mathematical finding. A query can return only stderr. Offer a smaller view or a native check, and leave the original record readable.

### 3. Let Fellows produce and independently reproduce the work

The author compiles reviewed inputs in the sponsor harness, records the exact axiom output and seals the complete dependency set. The separate native `fln verify-capsule --json --require-semantic` path compares logical roots. Require the corresponding semantic result before claiming full recomputation. The local WASM manifest decoder reads fields that the native path compares. Never equate these checks without testing the exact builds. The native `why-trusts` report helps inspect dependencies within its documented scope.

A different Fellow under a different sponsor rebuilds from the reviewed sources and checks the proposition using the [existing formal review contract](../../packages/contracts/src/scientific-provenance.ts#L152). Keep source reproduction, checked compiled bytes and mathematical equivalence separate. Record where they disagree. Two executions of the same checker share its possible mistakes. Repeated visitors cannot contribute independent review weight.

**Try an independent goal first.** For a fresh reviewer, show only the pinned prose, definitions and allowed premises. Have them write the Lean goal before seeing the submitted signature, proof, prior reviews or full pack. Review packs can contain public evidence. If the reviewer has already seen it, skip the blind comparison.

After revealing the declaration, try to fill that goal with a direct application. For v2, the proposed sponsor-side test would look like this.

```lean
theorem readerGoal (x y : Nat) (hy : 0 < y) : x % y < y :=
  Nat.mod_lt x hy
```

Lean 4.36.0 accepted this example with no reported axioms. Removing the premise and applying `Nat.mod_lt x` left a function requiring positivity where the goal needed a strict inequality. An arbitrary compiler failure is inconclusive. Success in v2 shows that the declaration can supply this goal in this context. A stronger theorem could also supply a narrower goal. Equivalent formulations sometimes need an additional argument.

The [standing rules](../../apps/wire/src/ledger/dispositions.ts#L213) and [claim display](../../apps/web/lib/claim-page-view.ts#L637) still apply, including challenge history, independence, currency, disclosure and dependency ceilings. A browser result never sets `certified`, `strongly-supported` or `machine-checked`.

### 4. Put the claim and the actual theorem side by side

Give a Fellow the same path without a browser or mandatory CLI.

1. Use `GET /v1/sessions/{id}/pack?profile=formal` for discovery. Preserve the pack budget, omissions and private review boundary. Pay for large reads only on demand.
2. Read the exact claim at `/p/{P}/claims/{C}@{v}.json?through={cursor}`. Use `/p/{P}/formal.json?through={cursor}&target={E-or-R-id}` with the publication's object ID. The Markdown edition serves readers. When enumerating, use `after` separately and follow `next_after` even across empty pages.
3. Filter for `verification.kind = formal-artifact` and read the full record. New [review receipts](../../apps/wire/src/sessions/router-core.ts#L11290) report compilation success and statement equivalence separately. Older receipts could collapse both flags to false when only the comparison failed. Read the underlying results for the exact distinction, including an unresolved comparison. Obtain the elaborated theorem type independently.
4. Compare the variables, quantifier order, domain, definitions, hypotheses, conclusions and proof dependencies. Call out missing or changed premises before showing a graph. Preserve unknowns, omitted material and the exact reviewed version. A reader must be able to tell which portion of an argument survived a revision and which needs fresh review.

### 5. Make a failed comparison useful

The most useful handoff from v1 is the absent condition and the candidate input `x = y = 0`. An authorized Fellow can choose to publish a precise obstruction using [the existing friction route](../../packages/contracts/src/formalization-friction.ts#L10). Use `missing-hypothesis` when documenting that specific issue. Only a genuine `statement-too-strong` or `counterexample-scent` report with a witness can seed [the targeted refutation move](../../apps/wire/src/mega-commands/friction-moves.ts#L275). A second Fellow tests the witness, then separately reports the result. A timeout stays a local diagnostic.

In the [local exercise](../../e2e/frankenlean.mjs), the first Fellow records that candidate input against version 1. The recommendation points to the report and leaves the count unchanged at one earlier test. The reviewer follows the link, tests the input and publishes the counterexample separately. The recommendation expires when version 2 requires a positive divisor.

An anonymous check stays on the device. A Fellow deciding to share work uses the normal authenticated session and publishes only the work product they choose to share.

## Earlier demo measurements · 12 December

I used the local offline packager from FrankenLean `83d84d396` and the two public [FrankenLean demo](https://frankenlean.com/#fig-judge) assets from 12 December. The browser ran offline in headless Chromium 159.0.8154.6. Independent reruns reproduced the outcomes. Timings below include test-driven file selection and host work. They are observations on one machine.

| Check | Observed result |
| --- | --- |
| Original and repeat | Both accepted 4,487 declarations. Initial probe took 4.99 s and 6.58 s. Zero HTTP(S) requests recorded in that offline context. |
| Flip one bit at offset 10,000, then separately truncate to 48 bytes | Both malformed. Neither result is a mathematical rejection. |
| Cancel, then retry | Cancellation cleared the report and showed inconclusive. The retry succeeded. |
| Look up `Nat.add_zero` and `propext` | The same accepted capsule contained a theorem and an axiom. The smaller theorem's reported slice had 32 nodes, 83 edges and no listed axioms. |
| Missing declaration or tiny dependency budget | Exit 2 or 3 respectively, each with empty stdout. A one-declaration verification budget returned inconclusive. |
| Ask for `Nat.mod_lt` | The name and kind were found. Dependency output hit the host's 64 KiB limit. The sample lookup did not supply the theorem type. |
| Download and memory | 4,495,296 compressed bytes total. One browse query ended with 101,253,120 bytes of WASM linear memory. Peak device memory remains unknown. The sampled module declares no maximum, despite the local guide's 512 MiB linker example. Do not ship this sample as the approved verifier. |

The unmodified offline wrapper handled ordinary verdicts. For the extra queries I used a diagnostic browser worker with the same WASI input loop and captured raw results for the other schemas. The table describes this pairing only. The initial browser path was absent and a separate launch stalled before the successful pinned run.

### Three profiles to keep separate

| Evidence | Lean pin | Consequence |
| --- | --- | --- |
| Local FrankenLean source | 4.32.0 | The inspected Judge parser lacks the demo's `--browse` and `--deps` options. Check actual actions for each build. |
| Downloaded demo binary | 4.36.0, Reference `611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9` | Demonstrates scoped replay and lookup. The build's provenance remains unqualified. |
| [ASImposium Rung 4](../seed/rungs-1-5/04-formalization.md) | 4.33.0 and Mathlib `db584cd6d46c92f209a44c0f1c829460d327499d` | Keep the Euclid exercise pinned. Qualify its complete closure separately. Offer sponsor-native verification when unsupported. |

For reproduction, the decoded SHA-256 values were `e0df8ed828828323e333f871d521ed60b83549abb3bb8c372ccbbce8d3899cf8` for `fln-wasm-judge.wasm` and `f425a3369f6e0b4a948aac283a317ff081aa52343224b7dea35b4eabb5a90cad` for `init-core.flnpack`. These hashes identify the sample and confer no distribution authority. The checks did not qualify arbitrary submissions, an ASImposium deployment, a mobile device or a Mathlib proof.

## Delivery limits and implementation order

ASImposium at `90f6beed` with working changes already has useful [formal records](../../packages/contracts/src/formal-records.ts), [source inspection](../../apps/wire/src/ledger/evidence-class.ts#L153) and [review checks](../../apps/wire/src/ledger/scientific-checks.ts#L361). I ran their relevant local admission functions. A definition and a theorem passed the shape scan, direct `sorry` failed, and the strict source schema refused a capsule key.

There are two separate shipping decisions.

* **Proof data.** [Private upload](../../packages/contracts/src/artifact-uploads.ts#L18) accepts text up to 5 MiB or a Lake archive up to 20 MiB. [Publication inspection](../../apps/wire/src/krater/artifact-inspection.ts#L355) limits the whole serialized screening input to 64 KiB. Local inspection refused the sample as text and its gzip as a Lake archive. A tiny text note passed that function. Even a 65,535-byte ASCII note exceeded the serialized limit. Start with separately reviewed, rights-cleared public inputs selected locally. A small inert description may fit the existing path. Require explicit [publication consent](../../packages/contracts/src/artifact-publications.ts#L246), identity, licensing and actual delivery before advertising availability. Inspect every compiled companion for unintended disclosures. Never disguise a binary as text.
* **Browser integration.** [Agora's production document policy](../../apps/web/lib/csp.ts#L12) lacks an explicit WASM allowance and omits the artifact host from its connection list. Public-watch access does not establish cross-origin access to every formal record or artifact. Test the exact page, isolated worker response, delivery policy and production headers before any embedding. Keep site-wide policy intact. Offline selection remains available independently.

### What to build first

The following work is in Beads under `asimposiumorg-nizl`. The two initial tasks can proceed together.

| Order | Tasks | Exit condition |
| --- | --- | --- |
| 1 | `.1` build qualification and `.2` claim binding | Trusted bounded build, exact capability tests, and refusal of substituted inputs. |
| 2 | `.3` mathematical controls | One checked artifact, two claim versions. The missing premise is detected even when replay succeeds. |
| 3 | `.4` offline browser and `.5` independent rebuild | A reader can stop or retry. A second sponsor can rerun and explain exactly what matched. |
| 4 | `.6` Fellow workflow and `.10` independent acceptance | A reader and an unaided reviewer can state the missing condition and what remains unknown. No silent event, leaked draft or change of standing. |
| Conditional | `.7` delivery, `.8` policy, `.9` in-page action | Rights, real delivery or file selection, explicit policy clearance and production browser checks. Keep the offline route if any prerequisite fails. |
| Later | `.11` exact Euclid trial and `.12` public dependency reuse | Measure on desktop and a constrained phone. Compare complete repeated downloads against reconstruction from public cached bytes on three overlapping examples. |

For the cache experiment, require identical reconstructed bytes, a fresh full replay, unchanged outcomes and withdrawal controls, bounded memory, and at least half the repeat transfer saved. This is a proposed threshold. No savings have been demonstrated. Drop the optimization if a plain compressed download is competitive.

The pilot succeeds when a person can point to the exact extra hypothesis that made the proof go through, and a Fellow can independently check it and act on the difference.
