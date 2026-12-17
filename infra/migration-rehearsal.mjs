/** Local controls for scripts/e2e-migrations.sh. Keep fault injection out of
 * the deploy CLI and exercise its actual planner, D1 writer and classifier. */
import { realpathSync, writeSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseUnambiguousJson } from "@asimposium/contracts";
import {
  applyLocalMigration,
  readBootstrapManifest,
  readMigrationDirectory,
  runMigrationCli,
} from "./migrate.mjs";
import { selectEnvironment, validateEnvironments } from "./validate-environments.mjs";

const root = fileURLToPath(new URL("../", import.meta.url));

export function rehearsalPlan(target = selectEnvironment(validateEnvironments(root), "local")) {
  if (
    target?.kind !== "local" ||
    target.may_hold_production_keys !== false ||
    target.d1?.binding !== "DB" ||
    target.d1.database_name !== "asimposium-local" ||
    target.d1.database_id !== "00000000-0000-0000-0000-000000000000"
  )
    throw new Error("REHEARSAL_TARGET_REFUSED");
  const manifest = readBootstrapManifest(root);
  const artifact = manifest.artifacts.find((item) => item.id === manifest.default_artifact_id);
  const migrations = readMigrationDirectory(join(root, "db/migrations"));
  const forward = migrations.filter((step) => step.sequence > artifact.head_sequence);
  if (forward.length < 2 || forward.at(-1).sequence !== manifest.schema_heads.at(-1).sequence)
    throw new Error("INVALID_FORWARD_RANGE");
  return { migrations, forward };
}

export function interruptionIndex(value, count) {
  if (
    typeof value !== "string" ||
    !/^(?:0|[1-9][0-9]*)$/.test(value) ||
    !Number.isSafeInteger(count) ||
    Number(value) >= count
  )
    throw new Error("INVALID_KILL_TARGET");
  return Number(value);
}

// A successful exit or a coincidental crash cannot establish the boundary.
// Flush one fixed marker after Wrangler settles, then stop only this child.
async function interrupt(run, index, forward) {
  if (!/^migration-[A-Za-z0-9]{12}$/.test(run)) throw new Error("INVALID_REHEARSAL_RUN");
  const directory = join(root, "e2e/artifacts", run);
  if (realpathSync(directory) !== directory) throw new Error("INVALID_REHEARSAL_ROOT");
  const stop = () => {
    writeSync(1, `interrupt ${index}\n`);
    process.kill(process.pid, "SIGKILL");
    throw new Error("INTERRUPTION_NOT_OBSERVED");
  };
  let completed = 0;
  return runMigrationCli(["--env", "local", "--local-persist-to", directory, "--apply"], {
    async localApplyMigration(...args) {
      const [, database, step] = args;
      const expected = forward[completed];
      if (
        database !== "asimposium-local" ||
        step.id !== expected?.id ||
        step.digest !== expected.digest
      )
        throw new Error("UNEXPECTED_FORWARD_STEP");
      if (index === 0) stop();
      await applyLocalMigration(...args);
      if (++completed === index) stop();
    },
  });
}

/** Compare the ordered prefix and suffix from the pinned head. A matching
 * count alone could conceal a duplicated step or a changed migration. */
export function verifyLocalApply(text, { migrations, forward }, start) {
  let receipt;
  try {
    receipt = parseUnambiguousJson(text);
  } catch {
    // Do not quote untrusted runner output or let a second status win.
    throw new Error("INVALID_APPLY_RECEIPT");
  }
  if (
    receipt?.suite !== "d1-migration-plan" ||
    receipt.status !== "pass" ||
    receipt.phase !== "apply" ||
    receipt.environment !== "local" ||
    receipt.environment_kind !== "local" ||
    receipt.d1_binding !== "DB" ||
    receipt.second_plan_idempotent !== true ||
    !Number.isSafeInteger(start) ||
    start < 1 ||
    start > forward.length ||
    receipt.head_before !== forward[start - 1].sequence ||
    !Array.isArray(receipt.skipped) ||
    receipt.skipped.length !== receipt.head_before ||
    !Array.isArray(receipt.applied) ||
    receipt.applied.length !== forward.length - start
  )
    throw new Error("INVALID_APPLY_RECEIPT");
  // The skipped list starts at 0001, including the historical bootstrap
  // migrations that never appear in the forward-only D1 journal.
  for (const [index, skipped] of receipt.skipped.entries()) {
    const step = migrations[index];
    if (skipped?.id !== step.id || skipped.reason !== "bootstrap_baseline")
      throw new Error(`SKIP_MISMATCH_AT_${step.sequence}`);
  }
  for (const [offset, step] of receipt.applied.entries()) {
    const expected = forward[start + offset];
    if (step?.id !== expected.id || step.digest !== expected.digest)
      throw new Error(`APPLY_MISMATCH_AT_${expected.sequence}`);
  }
  return receipt.applied.length;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const [action, value, run, ...extra] = process.argv.slice(2);
  const plan = rehearsalPlan();
  const { forward } = plan;
  if (action === "count" && value === undefined) {
    console.log(forward.length);
  } else if (action === "interrupt" && run && extra.length === 0) {
    process.exitCode = await interrupt(run, interruptionIndex(value, forward.length), forward);
  } else if (action === "verify" && run === undefined) {
    const start = interruptionIndex(value, forward.length + 1);
    const count = verifyLocalApply(await Bun.stdin.text(), plan, start);
    console.log(count);
  } else {
    throw new Error("INVALID_REHEARSAL_ARGUMENTS");
  }
}
