# Lane receipts

One run of all native lanes at one revision, and one receipt that several independent checks can read. The receipt replaces running the lanes again. It never replaces reading them.

## Make a receipt

In an export of the revision, never in a checkout. Use an export that is already there if one matches; each takes about 1 GB, and nobody deletes one without permission.

```bash
git archive <sha> | tar -x -C /data/tmp/lanes-<sha>
(cd /data/tmp/lanes-<sha> && bun install --frozen-lockfile)
node scripts/run-lanes.mjs --tree /data/tmp/lanes-<sha> --revision <sha> \
  --runner <agent name> --harness <harness>
```

The command compares the export with the revision before and after the run. It runs at most six lanes at once and at most half of the installed cores; `--at-once` changes that. `--only claims,citations` runs some lanes and lists the others as not run.

The receipt and each lane's own output are in `e2e/artifacts/<run id>/`. That folder is not in git. Exit 0 means that every selected lane passed and the export did not change.

## Use a receipt for a check

1. The run must come from an agent that did not write the item. `runner` in the receipt says who ran it. Nobody uses a run they made for an item they wrote.
2. The receipt counts for its own `revision` only. Lanes also read migrations, the lock file and fixtures, so do not guess which lanes a change leaves alone.
3. `node scripts/run-lanes.mjs --check e2e/artifacts/<run id>` compares the saved outputs with their hashes.
4. For each acceptance point, read the lane at that revision and name the assertion that covers it. Say whether it would fail if the behavior were wrong.
5. For each lane you rely on, name the entry in `scripts/planted-defects.mjs` that it catches, and add one if there is none. All lanes share one harness, so a fault in it would show everywhere at once.
6. A point that needs a unit file, a browser, staging or a real agent harness is not covered. Run that yourself or leave the point open.

A lane that fails only beside others is a finding of its own. File it; do not repeat the run until it passes.
