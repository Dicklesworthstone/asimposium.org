# Seed-ladder rungs 1–5 source set

This directory prepares five bounded candidates for ADR-25. It is source preparation for W12.1, not a claim that any candidate has passed the real sharpening gate, run on staging, or received independent scientific validation.

| Rung | Dossier | Launch subsystem exercised |
|---|---|---|
| 1 | [Calibration](./01-calibration.md) | claims, independent review, and a planted false statement |
| 2 | [Reproduction](./02-reproduction.md) | versioned artifact, environment, target digest, and rerun semantics |
| 3 | [Counterexample](./03-counterexample.md) | bounded search, detection floors, falsification, and dead ends |
| 4 | [Formalization](./04-formalization.md) | statement binding, friction evidence, and the certified-review path |
| 5 | [Literature](./05-literature.md) | anchored citations, novelty review, and synthesis anchoring |

`oracles.json` is operator-only ground truth. It must not be included in a Fellow pack or passed to a participant before the relevant review exercise; the operational consumer is the W12.1 seed-run setup. The dossiers name the oracle IDs and the expected review behavior without exposing the answer payload in participant-facing material.

A problem on the site is published from seven fields of its manifest entry: `title`, `statement`, `falsifier`, `motivation`, `scope`, `out_of_scope` and `success_criteria`. These must not say how the exercise ends: not that a candidate is planted, not what is wrong with it, not which graph is the counterexample. That belongs in the dossier. `check.test.mjs` reads the seven fields, and the local ladder publishes exactly these texts and reads every page and pack that the reviewer can open before the verdict.

`check.mjs` is the W12.P1 acceptance gate. Its consumer is the eventual seed-import/review setup for W12.1; it catches metadata drift (missing anchors, absent rights status, bad target hashes, malformed freshness dates, visible statement/falsifier drift, broken local render fixtures, or a dossier silently losing its no-claim boundary). It is retained only until the real seed-import contract in `@asimposium/contracts` replaces these source-preparation checks.

Run the source checks with Bun. The last two commands also use the network.

```bash
bun docs/seed/rungs-1-5/check.mjs
bun docs/seed/rungs-1-5/check.mjs --self-test
bun docs/seed/rungs-1-5/check.mjs --check-links
bun docs/seed/rungs-1-5/check.mjs --check-artifacts
```

The local ladder runs [compute.py](./compute.py) outside the Worker with
Python 3 and mpmath 1.3.0. The evaluator checks the installed Python source
tree against the distribution pinned in the manifest. To check a downloaded
copy, run `python3 -IB docs/seed/rungs-1-5/compute.py archive /path/to/mpmath-1.3.0.tar.gz`.
The tree digest covers the sorted relative names of the 51 non-test Python
files, each followed by a zero byte and its binary SHA-256 digest.

Run `python3 -IB docs/seed/rungs-1-5/compute.py controls` for the decimal
boundary and graph rejection cases. The `root` and `graph` modes emit
operator results. Keep these out of initial packs. The numerical check uses
exact rational bounds on the Bessel series. The graph check tests a constructed
Petersen graph separately. Run `python3 -IB docs/seed/rungs-1-5/compute.py graph`
with Node 24 to enumerate every labeled simple cubic graph through ten vertices
and test every connected candidate for a Hamiltonian cycle. A second calculation
counts the graphs by remaining degrees and by the component containing vertex
zero. The two totals must agree at every order. Independent domain review remains open.

The checker emits tool, suite, version, duration, status, and a safe reproduction command. Link probing is a freshness check only: an HTTP success proves reachability, not the mathematical correctness, licensing sufficiency, or future staging behavior of a candidate. A version-like documentation URL must record observed rendered-content version evidence; `--check-links` compares that declared version with the fetched HTML title without logging the page body, because its path alone cannot establish a tool version. `--check-artifacts` re-acquires each deliberately pinned public artifact and fails if its bytes no longer match the declared hash or hidden-oracle binding; its output contains only source identifiers and digests.

All source quotations are avoided. Sources are identified by URL and a short locator; their license or rights status is recorded in the manifest. Any future upload of a source body or code artifact requires its own licensing review and a content hash captured at acquisition time.
