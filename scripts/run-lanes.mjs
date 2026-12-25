#!/usr/bin/env node
/**
 * Run every native lane of one revision side by side, once, and write one receipt that several
 * independent checks can read. docs/runbooks/lane-receipts.md says what a checker still has to do.
 *
 *   git archive <sha> | tar -x -C <export>     # then `bun install` in the export
 *   node scripts/run-lanes.mjs --tree <export> --revision <sha> --runner <agent> --harness <harness>
 *        [--at-once N] [--only lane,lane] [--run-id ID] [--repository DIR]
 *   node scripts/run-lanes.mjs --check e2e/artifacts/<run id>
 *
 * Exit codes: 0 every selected lane passed; 1 a lane did not pass or the export changed;
 * 2 refused before any lane ran; 130 interrupted.
 */

import { spawn, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { cpus } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { exportDrift } from "./planted-defects.mjs";

const LANE_FOLDER = "apps/wire/test/integration";
const RUN_ID = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;
const NAME = /^[A-Za-z0-9][A-Za-z0-9 ._-]{0,63}$/;
/** Shapes of credentials, join secrets and mail addresses. A receipt carries none of them. */
const PRIVATE = /asimp_ag_|#v1\.|\bBearer\s|[A-Za-z0-9._%+-]+@[A-Za-z][A-Za-z0-9-]*\.[A-Za-z]{2,}/;

const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

class Refusal extends Error {}

/**
 * At most six lanes, and at most half of the installed cores. Installed, not permitted: a shell
 * that is pinned to one core would otherwise run one lane at a time.
 */
export function lanesAtOnce(cores, override) {
  if (override === undefined) return Math.max(1, Math.min(6, Math.floor(cores / 2)));
  if (!/^[1-9][0-9]?$/.test(override)) throw new Refusal("--at-once takes a number from 1 to 99");
  return Number(override);
}

/** One entry of the receipt. Only results, hashes and reasons, never a lane's output. */
export function laneEntry(lane, run) {
  const secret = run.record != null && PRIVATE.test(JSON.stringify(run.record));
  return {
    name: lane.name,
    file: `${LANE_FOLDER}/${lane.file}`,
    status: run.status,
    reason: run.reason ?? null,
    exit_code: run.exit ?? null,
    seconds: run.seconds ?? null,
    record: secret ? null : (run.record ?? null),
    ...(secret ? { record_withheld: "it looks like it holds a credential or an address" } : {}),
    source_sha256: run.source ?? null,
    output: run.output ?? null,
    output_sha256: run.outputSha256 ?? null,
  };
}

/** Compare the saved outputs of a run with its receipt. */
export function checkReceipt(folder) {
  const receipt = JSON.parse(readFileSync(join(folder, "receipt.json"), "utf8"));
  const changed = receipt.lanes
    .filter((lane) => lane.output !== null)
    .filter((lane) => {
      const file = join(folder, basename(lane.output));
      return !existsSync(file) || sha256(readFileSync(file)) !== lane.output_sha256;
    })
    .map((lane) => lane.name);
  return { receipt, changed };
}

const running = new Set();
let interrupted = false;

/** Ask first, so that a lane can clean up, and insist after ten seconds. */
function stopGroup(child) {
  const send = (signal) => {
    try {
      process.kill(-child.pid, signal);
    } catch {
      // The group is gone already.
    }
  };
  send("SIGTERM");
  setTimeout(() => send("SIGKILL"), 10_000).unref();
}

function runLane(tree, folder, lane, verdict) {
  const source = join(tree, LANE_FOLDER, lane.file);
  if (!existsSync(source))
    return Promise.resolve({ status: "not-run", reason: "the lane file is missing" });
  const started = Date.now();
  const output = `${lane.name}.log`;
  const log = openSync(join(folder, output), "wx");
  const hash = createHash("sha256");
  const stdout = [];
  return new Promise((done) => {
    // Its own process group: a lane starts Workerd, and a stopped lane must not leave it behind.
    const child = spawn(process.execPath, [source, ...lane.args], {
      cwd: tree,
      detached: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
    running.add(child);
    let timedOut = false;
    const limit = setTimeout(() => {
      timedOut = true;
      stopGroup(child);
    }, lane.timeoutMs);
    const keep = (chunk) => {
      hash.update(chunk);
      writeSync(log, chunk);
    };
    child.stdout.on("data", (chunk) => {
      stdout.push(chunk);
      keep(chunk);
    });
    child.stderr.on("data", keep);
    let startError = null;
    child.on("error", (error) => {
      startError = error.message;
    });
    child.on("close", (exit) => {
      clearTimeout(limit);
      running.delete(child);
      closeSync(log);
      const judged = verdict(lane, Buffer.concat(stdout).toString("utf8"), exit);
      const status = interrupted
        ? "interrupted"
        : timedOut
          ? "timed-out"
          : judged.pass
            ? "pass"
            : "fail";
      done({
        status,
        reason: timedOut
          ? `stopped after its limit of ${Math.round(lane.timeoutMs / 1000)} s`
          : (startError ?? judged.reason),
        exit,
        record: judged.record,
        seconds: Math.round((Date.now() - started) / 100) / 10,
        source: sha256(readFileSync(source)),
        output,
        outputSha256: hash.digest("hex"),
      });
    });
  });
}

function options(args) {
  const known = new Set([
    "tree",
    "revision",
    "runner",
    "harness",
    "at-once",
    "only",
    "run-id",
    "repository",
  ]);
  const found = {};
  for (let index = 0; index < args.length; index += 2) {
    const name = args[index]?.replace(/^--/, "");
    const value = args[index + 1];
    if (!args[index]?.startsWith("--") || !known.has(name) || value === undefined)
      throw new Refusal(`unknown or incomplete option ${args[index]}`);
    found[name] = value;
  }
  for (const name of ["tree", "revision", "runner", "harness"])
    if (found[name] === undefined) throw new Refusal(`--${name} is required`);
  for (const name of ["runner", "harness"])
    if (!NAME.test(found[name])) throw new Refusal(`--${name} takes a short plain name`);
  return found;
}

function git(repository, args) {
  return spawnSync("git", ["-C", repository, ...args], { encoding: "utf8" });
}

function versionOf(command) {
  const run = spawnSync(command, ["--version"], { encoding: "utf8" });
  return run.status === 0 ? run.stdout.trim() : null;
}

async function main(args) {
  const option = options(args);
  const repository = realpathSync(
    option.repository ?? resolve(fileURLToPath(new URL("..", import.meta.url))),
  );
  if (!existsSync(option.tree)) throw new Refusal("--tree is not a folder");
  const tree = realpathSync(option.tree);
  const top = git(tree, ["rev-parse", "--show-toplevel"]);
  if (top.status === 0 && realpathSync(top.stdout.trim()) === tree)
    throw new Refusal("--tree is a checkout. Pass an export made with git archive");
  const revision = git(repository, ["rev-parse", "--verify", `${option.revision}^{commit}`]);
  if (revision.status !== 0) throw new Refusal(`${option.revision} is not a commit here`);
  const sha = revision.stdout.trim();
  const atOnce = lanesAtOnce(cpus().length, option["at-once"]);
  const startedAt = new Date();
  const runId =
    option["run-id"] ??
    `lanes-${sha.slice(0, 12)}-${startedAt.toISOString().replace(/[-:]|\.\d+/g, "")}`;
  if (!RUN_ID.test(runId)) throw new Refusal("--run-id takes letters, digits, dot, dash, _");
  const drift = () => {
    const compared = exportDrift(repository, sha, tree);
    return compared.error === undefined ? compared.drift : [compared.error];
  };
  const before = drift();
  if (before.length > 0)
    throw new Refusal(`the export differs from ${sha}: ${before.slice(0, 5).join(", ")}`);
  const registry = join(tree, LANE_FOLDER, "lane-registry.mjs");
  if (!existsSync(registry)) throw new Refusal(`this revision has no ${LANE_FOLDER} registry`);
  const { JOURNEY_LANES, DISCOVERY_LANES, MANUAL_LANES, laneVerdict } = await import(
    pathToFileURL(registry).href
  );
  const lanes = [...JOURNEY_LANES, ...DISCOVERY_LANES];
  const only = option.only?.split(",");
  const strangers = (only ?? []).filter((name) => !lanes.some((lane) => lane.name === name));
  if (strangers.length > 0) throw new Refusal(`no such lane: ${strangers.join(", ")}`);
  const folder = join(repository, "e2e/artifacts", runId);
  mkdirSync(dirname(folder), { recursive: true });
  mkdirSync(folder);

  for (const signal of ["SIGINT", "SIGTERM"])
    process.on(signal, () => {
      interrupted = true;
      for (const child of running) stopGroup(child);
    });

  const results = new Map();
  const waiting = lanes.filter((lane) => only === undefined || only.includes(lane.name));
  const selected = waiting.length;
  const worker = async () => {
    for (let lane = waiting.shift(); lane !== undefined; lane = waiting.shift()) {
      const run = interrupted
        ? { status: "not-run", reason: "the run was interrupted" }
        : await runLane(tree, folder, lane, laneVerdict);
      results.set(lane.name, run);
      console.log(
        JSON.stringify({
          lane: lane.name,
          status: run.status,
          seconds: run.seconds ?? null,
          reason: run.reason ?? null,
        }),
      );
    }
  };
  await Promise.all(Array.from({ length: Math.min(atOnce, selected) }, worker));

  const changed = drift();
  const workerd = join(tree, "node_modules/workerd/package.json");
  const entries = [
    ...lanes.map((lane) =>
      laneEntry(lane, results.get(lane.name) ?? { status: "not-run", reason: "not selected" }),
    ),
    ...Object.entries(MANUAL_LANES).map(([name, reason]) =>
      laneEntry({ name, file: `${name}-real-bindings.mjs` }, { status: "not-run", reason }),
    ),
  ];
  const count = (status) => entries.filter((entry) => entry.status === status).length;
  const receipt = {
    schema: "asimposium.lane-receipt.v1",
    run_id: runId,
    revision: sha,
    runner: option.runner,
    harness: option.harness,
    command: `node scripts/run-lanes.mjs --revision ${sha} --at-once ${atOnce}${only ? ` --only ${only.join(",")}` : ""}`,
    started_at: startedAt.toISOString(),
    ended_at: new Date().toISOString(),
    versions: {
      node: process.version,
      bun: versionOf("bun"),
      workerd: existsSync(workerd) ? JSON.parse(readFileSync(workerd, "utf8")).version : null,
    },
    lanes_at_once: atOnce,
    export_changed: changed,
    counts: {
      registered: entries.length,
      passed: count("pass"),
      not_passed: count("fail") + count("timed-out") + count("interrupted"),
      not_run: count("not-run"),
    },
    lanes: entries,
  };
  writeFileSync(join(folder, "receipt.json"), `${JSON.stringify(receipt, null, 2)}\n`, {
    flag: "wx",
  });
  console.log(
    JSON.stringify({ receipt: join(folder, "receipt.json"), ...receipt.counts, changed }),
  );
  if (interrupted) return 130;
  return receipt.counts.passed === selected && changed.length === 0 ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  try {
    if (process.versions.bun) throw new Refusal("run this with Node: Bun cannot run the lanes");
    if (args[0] === "--check" && args.length === 2) {
      const { receipt, changed } = checkReceipt(resolve(args[1]));
      console.log(JSON.stringify({ revision: receipt.revision, ...receipt.counts, changed }));
      process.exitCode = changed.length === 0 ? 0 : 1;
    } else {
      process.exitCode = await main(args);
    }
  } catch (error) {
    if (!(error instanceof Refusal)) throw error;
    console.error(`refused: ${error.message}`);
    process.exitCode = 2;
  }
}
