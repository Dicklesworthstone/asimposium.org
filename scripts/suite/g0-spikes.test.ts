/**
 * G0 spike aggregation tests.
 *
 * Every spike here is a fixture written into a scratch directory. None of the
 * repository's real `scripts/e2e-s*.sh` gates run: they are costly integration
 * probes that touch staging, and a unit suite that invokes them is neither fast
 * nor honest about what it proved. The real manifest is checked for *shape*
 * only, which is the part this module actually owns.
 */
import { describe, expect, test } from "bun:test";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { PassThrough } from "node:stream";
import {
  ALL_G0_SPIKE_IDS,
  assertCompleteG0Manifest,
  captureStream,
  drainCapturedStreams,
  formatG0Summary,
  G0_SPIKES,
  G0ManifestError,
  type G0RunSummary,
  type G0Spike,
  type G0SpikeResult,
  outputDrainFailureCode,
  outputTruncationReasons,
  pinnedScriptPathIsExpected,
  probeContainment,
  REQUIRED_G0_SPIKE_IDS,
  runG0Cli,
  runG0Spikes,
  signalExitCode,
  summarize,
  validateSpikeManifest,
} from "./g0-spikes.ts";
import { BLOCKED_EXIT_CODE } from "./policy.ts";

function fixtureRoot(): string {
  return mkdtempSync(join(tmpdir(), "asimposium-g0-spikes-"));
}

/** A spike fixture with real execute bits, which is now the entry requirement. */
function executable(root: string, id: G0Spike["id"], body: string): G0Spike {
  const script = `fixtures/${id}.sh`;
  const path = join(root, script);
  mkdirSync(join(root, "fixtures"), { recursive: true });
  writeFileSync(path, `#!/usr/bin/env bash\nset -u -o pipefail\n${body}\n`);
  chmodSync(path, 0o755);
  return { id, script };
}

/** Readable but not executable: the exact shape the old check waved through. */
function readableOnly(root: string, id: G0Spike["id"], body: string, mode = 0o644): G0Spike {
  const script = `fixtures/${id}-readable.sh`;
  const path = join(root, script);
  mkdirSync(join(root, "fixtures"), { recursive: true });
  writeFileSync(path, `#!/usr/bin/env bash\n${body}\n`);
  chmodSync(path, mode);
  return { id, script };
}

function codes(summary: G0RunSummary): string[] {
  return summary.results.map((result) => result.code);
}

/** Keep other tests' asynchronous socket retirement outside these ownership probes. */
function probeNativeControlOwners(
  root: string,
  spike: G0Spike,
  scenario: "missing-launcher" | "abort",
) {
  const runner = join(root, "native-control-owners.ts");
  writeFileSync(
    runner,
    `import { closeSync, existsSync, fstatSync, openSync, readSync, readdirSync, readlinkSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { createConnection, createServer, Server, Socket } from "node:net";
import { formatG0Summary, probeContainment, runG0Cli, runG0Spikes } from ${JSON.stringify(join(import.meta.dir, "g0-spikes.ts"))};
if (probeContainment().kind !== "pid-namespace") throw new Error("Native containment unavailable");
const targets = () => readdirSync("/proc/self/fd").flatMap((fd) => {
  try { return [readlinkSync("/proc/self/fd/" + fd)]; }
  catch (error) { if (error.code !== "ENOENT") throw error; return []; }
});
const socketTargets = () => targets().filter((target) => target.startsWith("socket:["));
const socketPair = async () => {
  const listener = createServer({ allowHalfOpen: true, pauseOnConnect: true });
  const accepted = new Promise((resolve, reject) => {
    listener.once("connection", resolve);
    listener.once("error", reject);
  });
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen({ host: "127.0.0.1", port: 0 }, resolve);
  });
  const address = listener.address();
  if (!address || typeof address === "string") throw new Error("No native guard address");
  const client = createConnection({ host: "127.0.0.1", port: address.port, allowHalfOpen: true });
  client.on("error", () => {});
  const peer = await accepted;
  peer.on("error", () => {});
  listener.close();
  return { client, peer };
};
const held = await socketPair();
const beforeRetiring = new Set(socketTargets());
const retiring = await socketPair();
const retiredTargets = socketTargets().filter((target) => !beforeRetiring.has(target));
const guards = [];
const appendGuards = () => {
  for (let index = 0; index < 8; index += 1) {
    const expected = "owned parent data " + guards.length;
    const guardFile = ${JSON.stringify(join(root, "native-parent-guard-"))} + guards.length + ".txt";
    writeFileSync(guardFile, expected, { flag: "wx" });
    const fd = openSync(guardFile, "r+");
    const stat = fstatSync(fd);
    guards.push({ fd, dev: stat.dev, ino: stat.ino, expected });
  }
};
appendGuards();
const before = new Set(socketTargets());
const controlTargets = new Set();
const controlOwners = [];
const controlListeners = [];
const listen = Server.prototype.listen;
Server.prototype.listen = function (...args) {
  controlListeners.push(this);
  return listen.apply(this, args);
};
const setNoDelay = Socket.prototype.setNoDelay;
Socket.prototype.setNoDelay = function (...args) {
  const result = setNoDelay.apply(this, args);
  controlOwners.push(this); // Keep GC from concealing omitted explicit owner cleanup.
  for (const target of socketTargets()) if (!before.has(target)) controlTargets.add(target);
  return result;
};
// Deliberate independent retirement makes a process-global count an invalid oracle.
const retirement = Promise.resolve().then(() => {
  retiring.client.destroy();
  retiring.peer.destroy();
});
const scenario = ${JSON.stringify(scenario)};
const originalPath = process.env.PATH;
if (scenario === "missing-launcher") process.env.PATH = ${JSON.stringify(join(root, "empty-bin"))};
const controller = new AbortController();
const lines = [];
let exit;
try {
  if (scenario === "abort") {
    const pending = runG0Spikes({ root: ${JSON.stringify(root)}, spikes: [${JSON.stringify(spike)}],
      timeoutMs: 2000, signal: controller.signal });
    controller.abort();
    const summary = await pending;
    exit = summary.exitCode;
    lines.push(formatG0Summary(summary, ${JSON.stringify(root)}));
  } else {
    exit = await runG0Cli({ root: ${JSON.stringify(root)}, spikes: [${JSON.stringify(spike)}],
      timeoutMs: 2000, log: (line) => lines.push(line), onSignal: () => {} });
  }
} finally {
  if (originalPath === undefined) delete process.env.PATH;
  else process.env.PATH = originalPath;
  Server.prototype.listen = listen;
  Socket.prototype.setNoDelay = setNoDelay;
}
await retirement;
appendGuards(); // Reuse released slots before subprocess finalization can run.
for (let pass = 0; pass < 3; pass += 1) { Bun.gc(true); await Bun.sleep(5); }
const guardStates = guards.map(({ fd, dev, ino, expected: text }) => {
  try {
    const stat = fstatSync(fd);
    if (stat.dev !== dev || stat.ino !== ino) return "replaced";
    const expected = Buffer.from(text);
    writeSync(fd, expected, 0, expected.length, 0);
    const data = Buffer.alloc(expected.length);
    return readSync(fd, data, 0, data.length, 0) === data.length && data.equals(expected) ? "owned" : "bad-data";
  } catch { return "closed"; }
});
const exchange = (writer, reader, expected) => new Promise((resolve) => {
  let received = "";
  const done = (ok) => {
    clearTimeout(timer);
    reader.removeListener("data", onData);
    reader.removeListener("close", fail);
    reader.removeListener("error", fail);
    reader.pause();
    resolve(ok);
  };
  const fail = () => done(false);
  const onData = (chunk) => {
    received += chunk.toString("utf8");
    if (received.length >= expected.length) done(received === expected);
  };
  const timer = setTimeout(fail, 300);
  reader.on("data", onData);
  reader.once("close", fail);
  reader.once("error", fail);
  if (reader.destroyed || writer.destroyed) { done(false); return; }
  reader.resume();
  writer.write(expected, (error) => { if (error) done(false); });
});
const exchangeStates = [
  await exchange(held.client, held.peer, "guard-forward"),
  await exchange(held.peer, held.client, "guard-reverse"),
];
const remaining = targets();
writeSync(1, JSON.stringify({ exit, lines, guard_states: guardStates, guard_exchange: exchangeStates,
  control_count: controlTargets.size, control_destroyed: controlOwners.map((socket) => socket.destroyed),
  control_listening: controlListeners.map((listener) => listener.listening), retired_count: retiredTargets.length,
  extra_sockets: remaining.filter((target) => target.startsWith("socket:[") && !before.has(target)),
  remaining_control: remaining.filter((target) => controlTargets.has(target)),
  remaining_retired: remaining.filter((target) => retiredTargets.includes(target)),
  started: existsSync(${JSON.stringify(join(root, "must-not-start"))}),
  script_open: remaining.includes(realpathSync(${JSON.stringify(join(root, spike.script))})) }) + "\\n");
held.client.destroy();
held.peer.destroy();
for (const { fd, dev, ino } of guards) {
  try { const stat = fstatSync(fd); if (stat.dev === dev && stat.ino === ino) closeSync(fd); } catch {}
}
// The parent checks the observation, including deliberate leaks; an open event loop is not its oracle.
process.exit(0);
`,
  );
  const observed = spawnSync(
    "unshare",
    ["--pid", "--fork", "--mount-proc", "--kill-child=SIGKILL", process.execPath, runner],
    { encoding: "utf8", timeout: 4_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
  );
  expect(observed.error).toBeUndefined();
  expect(observed.status).toBe(0);
  const observation = JSON.parse(observed.stdout.trim());
  expect(observation.guard_states).toEqual(Array(16).fill("owned"));
  expect(observation.guard_exchange).toEqual([true, true]);
  expect(observation.extra_sockets).toEqual([]);
  expect(observation.remaining_control).toEqual([]);
  expect(observation.control_listening).toEqual([false]);
  expect(observation.control_destroyed.every((destroyed: boolean) => destroyed)).toBe(true);
  expect(observation.retired_count).toBeGreaterThanOrEqual(2);
  expect(observation.remaining_retired).toEqual([]);
  expect(observation.script_open).toBe(false);
  expect(observation.started).toBe(false);
  return observation;
}

/**
 * Put one executable, bare-name `ps` replacement first on PATH for one callback.
 *
 * `runG0Spikes` deliberately permits only bare commands, so the real test has to
 * exercise PATH resolution rather than pretending an arbitrary pathname is a
 * process-table command. The original PATH is restored even when the assertion
 * fails, keeping this fake local to its planted case.
 */
async function withFakePs<T>(root: string, body: string, run: () => Promise<T>): Promise<T> {
  const bin = join(root, "fake-ps-bin");
  const fakePs = join(bin, "fakeps");
  mkdirSync(bin, { recursive: true });
  writeFileSync(fakePs, `#!/usr/bin/env bash\nset -u -o pipefail\n${body}\n`);
  chmodSync(fakePs, 0o755);

  const originalPath = process.env.PATH ?? "";
  process.env.PATH = `${bin}${delimiter}${originalPath}`;
  try {
    return await run();
  } finally {
    process.env.PATH = originalPath;
  }
}

/**
 * What a spike that genuinely did nothing wrong is allowed to report *here*.
 *
 * Only a platform that can enforce containment may call such a run green. Where
 * it cannot, the honest outcome is blocked — so these constants track the
 * probe rather than hard-coding a verdict, and the suite asserts `pass`/0 on a
 * PID-namespace host and `blocked`/78 everywhere else. Hard-coding `pass` would
 * bake in exactly the false green this module was rewritten to remove.
 */
const CONTAINED = probeContainment().kind === "pid-namespace";
const REQUIRE_REAL_CONTAINMENT =
  process.platform === "linux" || process.env.ASIMP_G0_REQUIRE_LINUX_CONTAINMENT === "1";
const CLEAN_CODE = CONTAINED ? "G0_SPIKE_PASSED" : "G0_SPIKE_CONTAINMENT_UNAVAILABLE";
const CLEAN_STATUS = CONTAINED ? "pass" : "blocked";
const CLEAN_EXIT = CONTAINED ? 0 : BLOCKED_EXIT_CODE;
const CLEAN_SUMMARY_CODE = CONTAINED ? "G0_SPIKES_PASSED" : "G0_SPIKES_BLOCKED";
const containmentTest = CONTAINED ? test : test.skip;
const noContainmentTest = CONTAINED ? test.skip : test;

test("PLANTED: Linux or explicitly required containment cannot pass by skipping dynamic fixtures", () => {
  if (!REQUIRE_REAL_CONTAINMENT) return;
  expect(probeContainment(true).kind).toBe("pid-namespace");
});

/** Whether a bare command resolves on PATH, for fixture prerequisites. */
function which(command: string): boolean {
  try {
    execFileSync("command", ["-v", command], { shell: "/bin/bash", stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

async function waitFor(path: string, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!existsSync(path) && Date.now() < deadline) await Bun.sleep(10);
  expect(existsSync(path)).toBe(true);
}

function waitForExit(child: ReturnType<typeof spawn>): Promise<number | null> {
  return new Promise((resolveExit, rejectExit) => {
    child.once("error", rejectExit);
    child.once("exit", (code) => resolveExit(code));
  });
}

function result(overrides: Partial<G0SpikeResult> & Pick<G0SpikeResult, "status">): G0SpikeResult {
  return {
    id: "s1",
    code: overrides.status === "pass" ? "G0_SPIKE_PASSED" : "G0_SPIKE_FAILED",
    durationMs: 0,
    ...overrides,
  } as G0SpikeResult;
}

describe("D2 — the entry check requires execute bits, not readability", () => {
  test("an executable fixture is contained-or-blocked and a readable-only sibling is refused", async () => {
    const root = fixtureRoot();
    const ranSentinel = join(root, "readable-only-executed");
    const summary = await runG0Spikes({
      root,
      spikes: [
        executable(root, "s1", "exit 0"),
        readableOnly(root, "s2", `printf ran > ${JSON.stringify(ranSentinel)}`),
      ],
      timeoutMs: 2_000,
    });

    expect(summary.results[0]?.code).toBe(CLEAN_CODE);
    expect(summary.results[1]?.code).toBe("G0_SPIKE_SCRIPT_NOT_EXECUTABLE");
    expect(summary.exitCode).toBe(1);
  });

  test("PLANTED: a readable-only script is never handed to the interpreter", async () => {
    const root = fixtureRoot();
    const sentinel = join(root, "planted-readable-executed");
    const summary = await runG0Spikes({
      root,
      spikes: [readableOnly(root, "s1", `printf executed > ${JSON.stringify(sentinel)}`)],
      timeoutMs: 2_000,
    });

    // The whole defect: the previous check tested `mode & 0o444`, so this file
    // was readable, therefore "runnable", therefore executed through bash.
    expect(summary.results[0]?.code).toBe("G0_SPIKE_SCRIPT_NOT_EXECUTABLE");
    await Bun.sleep(150);
    expect(existsSync(sentinel)).toBe(false);
  });

  test("PLANTED: a symlinked executable outside the checkout is refused before containment", async () => {
    const root = fixtureRoot();
    const outside = fixtureRoot();
    const marker = join(root, "symlink-target-executed");
    const target = join(outside, "outside.sh");
    mkdirSync(join(root, "fixtures"), { recursive: true });
    writeFileSync(target, `#!/usr/bin/env bash\nprintf ran > ${JSON.stringify(marker)}\n`);
    chmodSync(target, 0o755);
    symlinkSync(target, join(root, "fixtures", "s1.sh"));

    const summary = await runG0Spikes({
      root,
      spikes: [{ id: "s1", script: "fixtures/s1.sh" }],
      containment: { kind: "none", reason: "portable symlink preflight" },
      diagnosticSink: () => {},
    });

    expect(codes(summary)).toEqual(["G0_SPIKE_PATH_INVALID"]);
    expect(summary.exitCode).toBe(1);
    await Bun.sleep(50);
    expect(existsSync(marker)).toBe(false);
  });

  test("PLANTED: a parent-directory symlink escape is path-invalid before containment", async () => {
    const root = fixtureRoot();
    const outside = fixtureRoot();
    const marker = join(root, "parent-symlink-target-executed");
    const target = join(outside, "s1.sh");
    mkdirSync(join(root, "fixtures"), { recursive: true });
    writeFileSync(target, `#!/usr/bin/env bash\nprintf ran > ${JSON.stringify(marker)}\n`);
    chmodSync(target, 0o755);
    symlinkSync(outside, join(root, "fixtures", "escaped"));

    const summary = await runG0Spikes({
      root,
      spikes: [{ id: "s1", script: "fixtures/escaped/s1.sh" }],
      containment: { kind: "none", reason: "portable parent-symlink preflight" },
      diagnosticSink: () => {},
    });

    expect(codes(summary)).toEqual(["G0_SPIKE_PATH_INVALID"]);
    expect(summary.exitCode).toBe(1);
    await Bun.sleep(50);
    expect(existsSync(marker)).toBe(false);
  });

  test("PLANTED: an in-repository alternate is refused by the exact pinned-path check", () => {
    const root = fixtureRoot();
    const expected = executable(root, "s1", "exit 0");
    const alternate = executable(root, "s2", "exit 0");
    const canonicalRoot = realpathSync(root);
    const expectedPath = realpathSync(join(root, expected.script));
    const alternatePath = realpathSync(join(root, alternate.script));

    expect(pinnedScriptPathIsExpected(canonicalRoot, expectedPath, expectedPath)).toBe(true);
    // This is the deterministic preflight/open race seam: both paths are valid
    // executables under the same checkout, but the second is not the manifest's
    // approved file and therefore must lead openPinnedScript to refuse it.
    expect(pinnedScriptPathIsExpected(canonicalRoot, expectedPath, alternatePath)).toBe(false);
  });

  for (const replace of [false, true]) {
    containmentTest(
      `the interpreter opens the validated descriptor after pathname replacement=${replace}`,
      async () => {
        const root = fixtureRoot();
        const spike = executable(root, "s1", "printf validated > validated-body-ran");
        const script = join(root, spike.script);
        const originalBytes = readFileSync(script);
        const originalInode = statSync(script).ino;
        const backup = join(root, "fixtures/s1.retained-original.sh");
        const replacement = join(root, "fixtures/s1.retained-replacement.sh");
        const replacementBytes = "#!/usr/bin/env bash\nprintf replacement > replacement-body-ran\n";
        writeFileSync(replacement, replacementBytes, { flag: "wx", mode: 0o755 });
        const bin = join(root, "interpreter-bin");
        mkdirSync(bin);
        const wrapper = join(bin, "g0sourcefixture");
        writeFileSync(
          wrapper,
          `#!/usr/bin/env bash\nset -euo pipefail\n` +
            (replace
              ? `[[ ! -e fixtures/s1.retained-original.sh && ! -L fixtures/s1.retained-original.sh ]]\n` +
                `mv -n -- fixtures/s1.sh fixtures/s1.retained-original.sh\n` +
                `[[ ! -e fixtures/s1.sh && ! -L fixtures/s1.sh ]]\n` +
                `ln -- fixtures/s1.retained-replacement.sh fixtures/s1.sh\n`
              : "") +
            `if [[ "$1" == /proc/self/fd/4 ]]; then printf descriptor > interpreter-argument; else printf pathname > interpreter-argument; fi\n` +
            `exec /usr/bin/bash "$@"\n`,
          { flag: "wx", mode: 0o755 },
        );
        chmodSync(wrapper, 0o755);
        const savedPath = process.env.PATH ?? "";
        let summary: G0RunSummary;
        try {
          process.env.PATH = `${bin}${delimiter}${savedPath}`;
          summary = await runG0Spikes({
            root,
            spikes: [spike],
            interpreter: "g0sourcefixture",
            timeoutMs: 5_000,
            aggregateTimeoutMs: 10_000,
            diagnosticSink: () => {},
          });
        } finally {
          process.env.PATH = savedPath;
        }
        expect(summary.exitCode).toBe(0);
        expect(codes(summary)).toEqual(["G0_SPIKE_PASSED"]);
        expect(existsSync(join(root, "replacement-body-ran"))).toBe(false);
        expect(existsSync(join(root, "validated-body-ran"))).toBe(true);
        expect(readFileSync(join(root, "validated-body-ran"), "utf8")).toBe("validated");
        expect(readFileSync(replacement, "utf8")).toBe(replacementBytes);
        expect(readFileSync(replace ? backup : script)).toEqual(originalBytes);
        expect(statSync(replace ? backup : script).ino).toBe(originalInode);
        expect(readFileSync(join(root, "interpreter-argument"), "utf8")).toBe("descriptor");
      },
    );
  }

  test("a mode-000 file, a directory, a missing path and an escaping path each refuse distinctly", async () => {
    const root = fixtureRoot();
    mkdirSync(join(root, "fixtures", "a-directory.sh"), { recursive: true });
    const summary = await runG0Spikes({
      root,
      spikes: [
        readableOnly(root, "s1", "exit 0", 0o000),
        { id: "s2", script: "fixtures/a-directory.sh" },
        { id: "s3", script: "fixtures/definitely-missing.sh" },
        { id: "s5", script: "../outside-the-repository.sh" },
      ],
      timeoutMs: 2_000,
    });

    expect(codes(summary)).toEqual([
      "G0_SPIKE_SCRIPT_NOT_EXECUTABLE",
      "G0_SPIKE_SCRIPT_NOT_REGULAR_FILE",
      "G0_SPIKE_SCRIPT_MISSING",
      "G0_SPIKE_PATH_INVALID",
    ]);
    expect(summary.exitCode).toBe(1);
  });

  noContainmentTest(
    "PLANTED: unavailable containment refuses before the spike body runs",
    async () => {
      const root = fixtureRoot();
      const marker = join(root, "containment-unavailable-body-ran");
      const summary = await runG0Spikes({
        root,
        spikes: [executable(root, "s1", `printf ran > ${JSON.stringify(marker)}`)],
        diagnosticSink: () => {},
      });

      expect(codes(summary)).toEqual(["G0_SPIKE_CONTAINMENT_UNAVAILABLE"]);
      expect(summary.exitCode).toBe(BLOCKED_EXIT_CODE);
      await Bun.sleep(150);
      expect(existsSync(marker)).toBe(false);
    },
  );

  test("PLANTED: an explicit containment downgrade preserves static refusals without spawning", async () => {
    const root = fixtureRoot();
    const runnableMarker = join(root, "downgraded-runnable-body-ran");
    const unreadableMarker = join(root, "downgraded-unreadable-body-ran");
    const summary = await runG0Spikes({
      root,
      spikes: [
        executable(root, "s1", `printf ran > ${JSON.stringify(runnableMarker)}`),
        readableOnly(root, "s2", `printf ran > ${JSON.stringify(unreadableMarker)}`),
      ],
      containment: { kind: "none", reason: "planted static-preflight path" },
      diagnosticSink: () => {},
    });

    expect(codes(summary)).toEqual([
      "G0_SPIKE_CONTAINMENT_UNAVAILABLE",
      "G0_SPIKE_SCRIPT_NOT_EXECUTABLE",
    ]);
    expect(summary.exitCode).toBe(1);
    await Bun.sleep(150);
    expect(existsSync(runnableMarker)).toBe(false);
    expect(existsSync(unreadableMarker)).toBe(false);
  });

  test("PLANTED: an already-aborted no-containment run reports abort without spawning", async () => {
    const root = fixtureRoot();
    const marker = join(root, "aborted-preflight-body-ran");
    const controller = new AbortController();
    controller.abort();
    const summary = await runG0Spikes({
      root,
      spikes: [executable(root, "s1", `printf ran > ${JSON.stringify(marker)}`)],
      containment: { kind: "none", reason: "planted aborted-preflight path" },
      signal: controller.signal,
      diagnosticSink: () => {},
    });

    expect(codes(summary)).toEqual(["G0_SPIKE_ABORTED"]);
    expect(summary.exitCode).toBe(1);
    await Bun.sleep(150);
    expect(existsSync(marker)).toBe(false);
  });
});

describe("D3 — the aggregate has its own finite ceiling", () => {
  test("PLANTED: the aggregate deadline also bounds ps, termination grace, and output drain", () => {
    const source = readFileSync(join(import.meta.dir, "g0-spikes.ts"), "utf8");
    expect(source).toContain("readonly absoluteDeadline: number");
    expect(source).toContain("timeout: Math.min(5_000, remaining)");
    expect(source).toContain('killSignal: "SIGKILL"');
    expect(source).toContain("Math.min(absoluteDeadline, performance.now() + graceMs)");
    expect(source).toContain("remainingBefore(context.absoluteDeadline)");
    expect(source).toContain("const drainBudget = Math.min(context.postExitDrainMs");
  });

  containmentTest(
    "PLANTED: per-spike timeouts alone do not bound the run; the aggregate deadline does",
    async () => {
      const root = fixtureRoot();
      const startedAt = performance.now();
      const summary = await runG0Spikes({
        root,
        spikes: [
          executable(root, "s1", "while :; do sleep 0.01; done"),
          executable(root, "s2", "while :; do sleep 0.01; done"),
          executable(root, "s3", "while :; do sleep 0.01; done"),
        ],
        // Each spike could burn 5s on its own: three of them is 15s with no
        // aggregate bound. The 600ms ceiling is what actually stops the run.
        timeoutMs: 5_000,
        aggregateTimeoutMs: 600,
        terminationGraceMs: 100,
      });
      const elapsed = performance.now() - startedAt;

      expect(summary.results[0]?.code).toBe("G0_SPIKE_AGGREGATE_TIMEOUT");
      expect(summary.results.slice(1).map((entry) => entry.code)).toEqual([
        "G0_SPIKE_NOT_RUN",
        "G0_SPIKE_NOT_RUN",
      ]);
      expect(summary.exitCode).toBe(1);
      // Comfortably under the 15s an unbounded aggregate would have allowed.
      expect(elapsed).toBeLessThan(5_000);
    },
    20_000,
  );

  containmentTest(
    "a spike stopped by its own limit is labelled a spike timeout, not an aggregate one",
    async () => {
      const root = fixtureRoot();
      const summary = await runG0Spikes({
        root,
        spikes: [executable(root, "s1", "while :; do sleep 0.01; done")],
        timeoutMs: 200,
        aggregateTimeoutMs: 30_000,
        terminationGraceMs: 100,
      });

      expect(summary.results[0]?.code).toBe("G0_SPIKE_TIMEOUT");
      expect(summary.exitCode).toBe(1);
    },
    20_000,
  );

  test("every duration option refuses a non-finite or out-of-range value", async () => {
    const root = fixtureRoot();
    const spikes = [executable(root, "s1", "exit 0")];
    for (const field of ["timeoutMs", "aggregateTimeoutMs", "terminationGraceMs"] as const) {
      await expect(runG0Spikes({ root, spikes, [field]: 0 })).rejects.toThrow(TypeError);
      await expect(runG0Spikes({ root, spikes, [field]: 3_600_001 })).rejects.toThrow(TypeError);
      await expect(runG0Spikes({ root, spikes, [field]: 1.5 })).rejects.toThrow(TypeError);
    }
  });
});

describe("D4 — the entry point bridges SIGINT and SIGTERM", () => {
  containmentTest(
    "SIGINT terminates the running group, still prints a summary, and exits 130",
    async () => {
      const root = fixtureRoot();
      const started = join(root, "cli-started");
      const leak = join(root, "cli-grandchild-leaked");
      const handlers = new Map<string, () => void>();
      const lines: string[] = [];
      const errors: string[] = [];

      const codePromise = runG0Cli({
        root,
        spikes: [
          executable(
            root,
            "s1",
            `(trap '' TERM; sleep 0.5; printf leaked > ${JSON.stringify(leak)}) &\n` +
              `printf started > ${JSON.stringify(started)}\n` +
              "while :; do sleep 0.01; done",
          ),
          executable(root, "s2", "exit 0"),
        ],
        timeoutMs: 10_000,
        terminationGraceMs: 100,
        log: (line) => lines.push(line),
        errorLog: (line) => errors.push(line),
        onSignal: (signal, handler) => handlers.set(signal, handler),
        hardExit: () => {
          throw new Error("hardExit must not fire on a single signal");
        },
      });

      await waitFor(started);
      handlers.get("SIGINT")?.();
      const exitCode = await codePromise;
      await Bun.sleep(600);

      expect(exitCode).toBe(signalExitCode("SIGINT"));
      expect(exitCode).toBe(130);
      // The summary is still emitted: an interrupted run that prints nothing is
      // indistinguishable from a crash.
      expect(lines).toHaveLength(1);
      expect(JSON.parse(lines[0] as string).suite).toBe("g0-spikes-integration");
      expect(errors.join("\n")).toContain("G0_SPIKES_INTERRUPTED");
      // The group really was terminated rather than orphaned.
      expect(existsSync(leak)).toBe(false);
    },
    25_000,
  );

  containmentTest(
    "SIGTERM exits 143 and a repeat signal schedules a hard exit after cleanup",
    async () => {
      const root = fixtureRoot();
      const started = join(root, "cli-term-started");
      const handlers = new Map<string, () => void>();
      const hardExits: number[] = [];
      const lines: string[] = [];

      const codePromise = runG0Cli({
        root,
        spikes: [
          executable(
            root,
            "s1",
            `printf started > ${JSON.stringify(started)}\nwhile :; do sleep 0.01; done`,
          ),
        ],
        timeoutMs: 10_000,
        terminationGraceMs: 100,
        log: (line) => lines.push(line),
        errorLog: () => {},
        onSignal: (signal, handler) => handlers.set(signal, handler),
        hardExit: (code) => hardExits.push(code),
      });

      await waitFor(started);
      handlers.get("SIGTERM")?.();
      handlers.get("SIGTERM")?.();
      const exitCode = await codePromise;

      expect(exitCode).toBe(signalExitCode("SIGTERM"));
      expect(exitCode).toBe(143);
      expect(hardExits).toEqual([143]);
    },
    25_000,
  );

  containmentTest(
    "PLANTED: a real second SIGTERM waits for namespace cleanup before hard exit",
    async () => {
      const root = fixtureRoot();
      const started = join(root, "double-signal-started");
      const interrupted = join(root, "double-signal-interrupted");
      const leak = join(root, "double-signal-leak");
      const spike = executable(
        root,
        "s1",
        `(trap '' TERM; sleep 0.7; printf leaked > ${JSON.stringify(leak)}) &\n` +
          `printf started > ${JSON.stringify(started)}\n` +
          "while :; do sleep 0.01; done",
      );
      const runner = join(root, "double-signal-runner.ts");
      writeFileSync(
        runner,
        `import { writeFileSync } from "node:fs";
import { runG0Cli } from ${JSON.stringify(join(import.meta.dir, "g0-spikes.ts"))};
const code = await runG0Cli({
  root: ${JSON.stringify(root)},
  spikes: [${JSON.stringify(spike)}],
  timeoutMs: 10000,
  aggregateTimeoutMs: 10000,
  terminationGraceMs: 250,
  diagnosticSink: () => {},
  log: () => {},
  errorLog: (line) => writeFileSync(${JSON.stringify(interrupted)}, line),
});
process.exitCode = code;
`,
      );
      const child = spawn(process.execPath, [runner], { stdio: "ignore" });
      const exited = waitForExit(child);

      await waitFor(started);
      expect(child.kill("SIGTERM")).toBe(true);
      await waitFor(interrupted);
      expect(child.kill("SIGTERM")).toBe(true);
      expect(await exited).toBe(143);
      // The old immediate hard exit let the TERM-ignoring background process
      // write this after the runner was gone. It exits on its own shortly after,
      // so the test demonstrates the defect without leaving an artifact process.
      await Bun.sleep(850);
      expect(existsSync(leak)).toBe(false);
    },
    25_000,
  );

  test("an uninterrupted CLI run returns the summary's own exit code", async () => {
    const root = fixtureRoot();
    const lines: string[] = [];
    const exitCode = await runG0Cli({
      root,
      spikes: [executable(root, "s1", "exit 78")],
      timeoutMs: 2_000,
      log: (line) => lines.push(line),
      errorLog: () => {},
      onSignal: () => {},
    });

    expect(exitCode).toBe(BLOCKED_EXIT_CODE);
    expect(JSON.parse(lines[0] as string).code).toBe("G0_SPIKES_BLOCKED");
  });

  test("the CLI turns a bad manifest into a fail-closed record instead of a stack trace", async () => {
    const root = fixtureRoot();
    const lines: string[] = [];
    const exitCode = await runG0Cli({
      root,
      spikes: [executable(root, "s1", "exit 0"), executable(root, "s1", "exit 0")],
      log: (line) => lines.push(line),
      errorLog: () => {},
      onSignal: () => {},
    });

    expect(exitCode).toBe(1);
    const record = JSON.parse(lines[0] as string);
    expect(record.code).toBe("G0_MANIFEST_DUPLICATE_ID");
    expect(record.status).toBe("fail");
  });
});

describe("D5 — a start failure is its own condition", () => {
  containmentTest("a missing launcher remains a genuine start failure with safe errno", () => {
    const root = fixtureRoot();
    const spike = executable(root, "s1", "printf unexpected > must-not-start");
    mkdirSync(join(root, "empty-bin"));
    const observation = probeNativeControlOwners(root, spike, "missing-launcher");
    expect(observation.control_count).toBeGreaterThanOrEqual(2);
    expect(observation.control_destroyed).toEqual([true, true]);
    expect(observation.exit).toBe(1);
    expect(observation.lines).toHaveLength(1);
    const record = JSON.parse(observation.lines[0]);
    expect(record.spikes[0].code).toBe("G0_SPIKE_SPAWN_FAILED");
    expect(record.spikes[0].status).toBe("fail");
    expect(record.status).toBe("fail");
    expect(record.exit_code).toBe(1);
    expect(record.spikes[0].process_error).toEqual({
      code: "ENOENT",
      stage: expect.stringMatching(/^(spawn|child)$/),
    });
  });

  containmentTest(
    "PLANTED: an unresolvable interpreter reports a spawn failure, not a signalling failure",
    async () => {
      const root = fixtureRoot();
      const summary = await runG0Spikes({
        root,
        spikes: [executable(root, "s1", "exit 0")],
        interpreter: "definitely-not-an-installed-interpreter",
        timeoutMs: 2_000,
      });

      expect(summary.results[0]?.code).toBe("G0_SPIKE_SPAWN_FAILED");
      // The defect being fixed: this used to surface as a process-group problem,
      // sending a reader to look for a kill that was never attempted.
      expect(summary.results[0]?.code).not.toBe("G0_SPIKE_PROCESS_GROUP_SIGNAL_FAILED");
      expect(summary.exitCode).toBe(1);
    },
  );

  test("an interpreter carrying a path separator is refused outright", async () => {
    const root = fixtureRoot();
    const spikes = [executable(root, "s1", "exit 0")];
    await expect(runG0Spikes({ root, spikes, interpreter: "/bin/bash" })).rejects.toThrow(
      TypeError,
    );
    await expect(runG0Spikes({ root, spikes, interpreter: "../bash" })).rejects.toThrow(TypeError);
  });
});

describe("D6 — an empty run fails closed", () => {
  test("PLANTED: zero results is a failure, never a green gate", () => {
    const summary = summarize([], 0);

    expect(summary.status).toBe("fail");
    expect(summary.code).toBe("G0_SPIKES_NO_RESULTS");
    expect(summary.exitCode).toBe(1);
    // The defect: zero failures reduced to pass, so doing nothing looked exactly
    // like succeeding.
    expect(summary.status).not.toBe("pass");
    expect(summary.exitCode).not.toBe(0);
  });

  test("a single passing result is still allowed to be green", () => {
    expect(summarize([result({ status: "pass" })], 0).exitCode).toBe(0);
  });
});

describe("D7 — the manifest is validated exactly", () => {
  test("the shipped manifest covers S1-S6 with S4 owned elsewhere", () => {
    expect(() => assertCompleteG0Manifest(G0_SPIKES)).not.toThrow();
    expect(G0_SPIKES.map((spike) => spike.id)).toEqual([...REQUIRED_G0_SPIKE_IDS]);
    expect(G0_SPIKES.map((spike) => spike.id)).not.toContain("s4");
    expect(ALL_G0_SPIKE_IDS).toEqual(["s1", "s2", "s3", "s4", "s5", "s6"]);
  });

  test("PLANTED: a duplicate identifier is refused", () => {
    const spikes: G0Spike[] = [
      { id: "s1", script: "a.sh" },
      { id: "s2", script: "b.sh" },
      { id: "s1", script: "c.sh" },
    ];
    expect(() => validateSpikeManifest(spikes)).toThrow(G0ManifestError);
    expect(() => validateSpikeManifest(spikes)).toThrow(/G0_MANIFEST_DUPLICATE_ID/);
  });

  test("PLANTED: a missing identifier is refused by the complete-manifest check", () => {
    const spikes = G0_SPIKES.filter((spike) => spike.id !== "s3");
    expect(() => assertCompleteG0Manifest(spikes)).toThrow(/G0_MANIFEST_MISSING_ID/);
    // Structurally fine on its own — only completeness catches it, which is why
    // the two checks are separate.
    expect(() => validateSpikeManifest(spikes)).not.toThrow();
  });

  test("PLANTED: an unknown identifier is refused rather than silently skipped", () => {
    const spikes = [{ id: "s7", script: "scripts/nope.sh" } as unknown as G0Spike];
    expect(() => validateSpikeManifest(spikes)).toThrow(/G0_MANIFEST_UNKNOWN_ID/);
  });

  test("PLANTED: re-adding S4 here is refused because e2e owns that verdict", () => {
    const spikes: G0Spike[] = [
      ...G0_SPIKES,
      { id: "s4", script: "scripts/e2e-s4-screening-oauth.sh" },
    ];
    expect(() => assertCompleteG0Manifest(spikes)).toThrow(/G0_MANIFEST_S4_NOT_OWNED_HERE/);
  });

  test("an empty manifest and an empty script path are both refused", () => {
    expect(() => validateSpikeManifest([])).toThrow(/G0_MANIFEST_EMPTY/);
    expect(() => validateSpikeManifest([{ id: "s1", script: "" }])).toThrow(
      /G0_MANIFEST_PATH_INVALID/,
    );
  });

  test("runG0Spikes refuses an incoherent explicit manifest before spawning anything", async () => {
    const root = fixtureRoot();
    const sentinel = join(root, "should-never-run");
    const spike = executable(root, "s1", `printf ran > ${JSON.stringify(sentinel)}`);
    await expect(runG0Spikes({ root, spikes: [spike, spike] })).rejects.toThrow(G0ManifestError);
    await Bun.sleep(100);
    expect(existsSync(sentinel)).toBe(false);
  });
});

describe("D8 — group cleanup is bounded and never signals a stale group", () => {
  for (const fault of ["address", "nodelay", "cleanup"] as const) {
    containmentTest(
      `real bound control setup survives ${fault} failure without leaking owners`,
      () => {
        const root = fixtureRoot();
        const marker = join(root, "setup-must-not-start");
        const spike = executable(root, "s1", "printf unexpected > setup-must-not-start");
        const runner = join(root, "control-setup-failure.ts");
        writeFileSync(
          runner,
          `import { Server, Socket } from "node:net";
import { existsSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { runG0Cli } from ${JSON.stringify(join(import.meta.dir, "g0-spikes.ts"))};
const fault = ${JSON.stringify(fault)};
const targets = () => readdirSync("/proc/self/fd").flatMap((fd) => {
  try { return [readlinkSync("/proc/self/fd/" + fd)]; } catch { return []; }
});
const before = targets().filter((value) => value.startsWith("socket:[")).length;
let port;
let paired = false;
let injected = false;
let cleanupInjected = false;
const address = Server.prototype.address;
Server.prototype.address = function (...args) {
  const result = address.apply(this, args);
  if (result && typeof result === "object" && result.address === "127.0.0.1") {
    port = result.port;
    if (fault === "address" && !injected) {
      injected = true;
      throw Object.assign(new Error("CONTROL_PRIVATE_CANARY"), { code: "EIO" });
    }
  }
  return result;
};
const noDelay = Socket.prototype.setNoDelay;
Socket.prototype.setNoDelay = function (...args) {
  const result = noDelay.apply(this, args);
  if (args[0] === true && this.localPort === port && this.remoteAddress === "127.0.0.1" && !injected) {
    paired = true;
    injected = true;
    throw Object.assign(new Error("CONTROL_PRIVATE_CANARY"), { code: "EIO" });
  }
  return result;
};
const destroy = Socket.prototype.destroy;
Socket.prototype.destroy = function (...args) {
  const result = destroy.apply(this, args);
  if (fault === "cleanup" && injected && !cleanupInjected) {
    cleanupInjected = true;
    throw Object.assign(new Error("CLEANUP_PRIVATE_CANARY"), { code: "EIO" });
  }
  return result;
};
const lines = [];
const exit = await runG0Cli({ root: ${JSON.stringify(root)}, spikes: [${JSON.stringify(spike)}],
  timeoutMs: 2000, log: (line) => lines.push(line), onSignal: () => {} });
await Bun.sleep(25);
const remaining = targets();
console.log(JSON.stringify({ exit, lines, bound: typeof port === "number", paired, injected, cleanupInjected,
  started: existsSync(${JSON.stringify(marker)}), sockets: remaining.filter((value) => value.startsWith("socket:[")).length - before,
  scriptOpen: remaining.includes(realpathSync(${JSON.stringify(join(root, spike.script))})) }));
`,
        );
        const observed = spawnSync(
          "unshare",
          ["--pid", "--fork", "--mount-proc", "--kill-child=SIGKILL", process.execPath, runner],
          { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL" },
        );
        expect(observed.error).toBeUndefined();
        expect(observed.status).toBe(0);
        const record = JSON.parse(observed.stdout.trim());
        expect(record.bound).toBe(true);
        expect(record.paired).toBe(fault !== "address");
        expect(record.injected).toBe(true);
        expect(record.cleanupInjected).toBe(fault === "cleanup");
        expect(record.started).toBe(false);
        expect(record.sockets).toBe(0);
        expect(record.scriptOpen).toBe(false);
        expect(record.exit).toBe(1);
        expect(record.lines).toHaveLength(1);
        const summary = JSON.parse(record.lines[0]);
        expect(summary.status).toBe("fail");
        expect(summary.exit_code).toBe(1);
        expect(summary.spikes[0].code).toBe("G0_SPIKE_SPAWN_FAILED");
        expect(summary.spikes[0].process_error).toEqual({
          stage: "control",
          code: fault === "cleanup" ? "UNCLASSIFIED" : "EIO",
        });
        expect(observed.stdout + observed.stderr).not.toContain("CONTROL_PRIVATE_CANARY");
        expect(observed.stdout + observed.stderr).not.toContain("CLEANUP_PRIVATE_CANARY");
      },
      25_000,
    );
  }

  containmentTest("abort during control setup releases its owners before a child starts", () => {
    const root = fixtureRoot();
    const spike = executable(root, "s1", "printf unexpected > must-not-start");
    const observation = probeNativeControlOwners(root, spike, "abort");
    expect(observation.control_destroyed).toEqual([]);
    expect(observation.exit).toBe(1);
    expect(observation.lines).toHaveLength(1);
    const record = JSON.parse(observation.lines[0]);
    expect(record.spikes[0].code).toBe("G0_SPIKE_ABORTED");
    expect(record.spikes[0].process_error).toEqual({ stage: "control", code: "ABORT_ERR" });
  });

  for (const fault of [
    { code: "EIO", expected: "EIO", afterExit: false, gcGuard: false, replayOutput: false },
    {
      code: "UNTRUSTED_PROCESS_ERROR_CODE",
      expected: "UNCLASSIFIED",
      afterExit: false,
      gcGuard: false,
      replayOutput: false,
    },
    { code: "EIO", expected: "EIO", afterExit: true, gcGuard: false, replayOutput: false },
    { code: "EIO", expected: "EIO", afterExit: true, gcGuard: true, replayOutput: false },
    { code: "EIO", expected: "EIO", afterExit: false, gcGuard: false, replayOutput: true },
  ]) {
    containmentTest(
      fault.gcGuard
        ? "subprocess finalization cannot close an unrelated parent descriptor"
        : fault.replayOutput
          ? "diagnostic replay does not distort the owned socket census"
          : fault.afterExit
            ? "an error after real exit never signals a stale group"
            : `a real started child error (${fault.expected}) cannot bypass cleanup`,
      () => {
        const root = fixtureRoot();
        const sentinel = join(root, "error-grandchild-survived");
        const started = join(root, "error-child-started");
        const unrelatedMarker = join(root, "unrelated-finished");
        const shellQuote = (value: string) => `'${value.replaceAll("'", "'\\''")}'`;
        const spike = executable(
          root,
          "s1",
          (fault.replayOutput ? "printf 'G0_CENSUS_DIAGNOSTIC\\n'\n" : "") +
            (fault.afterExit
              ? `if IFS= read -r unexpected; then exit 17; fi\nprintf started > ${shellQuote(started)}\nexit 0`
              : `(trap '' TERM; sleep 0.4; printf leaked > ${shellQuote(sentinel)}) &\n` +
                `printf started > ${shellQuote(started)}\n` +
                "while :; do sleep 0.01; done"),
        );
        const runner = join(root, "post-start-error.ts");
        writeFileSync(
          runner,
          `import { ChildProcess, spawn } from "node:child_process";
import { closeSync, existsSync, fstatSync, openSync, readdirSync, readlinkSync, realpathSync, writeFileSync } from "node:fs";
import { formatG0Summary, runG0Spikes } from ${JSON.stringify(join(import.meta.dir, "g0-spikes.ts"))};
const started = ${JSON.stringify(started)};
const afterExit = ${JSON.stringify(fault.afterExit)};
const gcGuard = ${JSON.stringify(fault.gcGuard)};
const guardFile = ${JSON.stringify(join(root, "parent-owned-guard.txt"))};
if (gcGuard) writeFileSync(guardFile, "owned parent data", { flag: "wx" });
const guards = [];
const appendGuards = () => {
  for (let index = 0; index < 8; index += 1) {
    const fd = openSync(guardFile, "r+");
    const stat = fstatSync(fd);
    guards.push({ fd, dev: stat.dev, ino: stat.ino });
  }
};
const descriptorTargets = () => readdirSync("/proc/self/fd").flatMap((entry) => {
  try { return [readlinkSync("/proc/self/fd/" + entry)]; }
  catch (error) { if (error.code !== "ENOENT") throw error; return []; }
});
let injected = false;
let exitObserved = false;
const startup = { spawned: false, polls: 0, expired: false, injectedAfterExit: false };
const signalsAfterExit = [];
const kill = process.kill;
process.kill = function(pid, signal) {
  if (exitObserved && pid < 0 && signal !== 0) signalsAfterExit.push({ pid, signal });
  return kill.call(process, pid, signal);
};
const injectedError = () => Object.assign(new Error("UNTRUSTED_PROCESS_ERROR_MESSAGE"), {
  code: ${JSON.stringify(fault.code)},
});
const emit = ChildProcess.prototype.emit;
ChildProcess.prototype.emit = function(event, ...args) {
  const result = emit.call(this, event, ...args);
  if (event === "spawn" && this.spawnargs[0] === "unshare") {
    startup.spawned = true;
    if (gcGuard) appendGuards();
  }
  if (this.spawnargs[0] === "unshare" && event === "exit") {
    exitObserved = true;
    if (afterExit && !gcGuard) {
      injected = true;
      startup.injectedAfterExit = true;
      this.emit("error", injectedError());
    }
  }
  if (!afterExit && !gcGuard && event === "spawn" && this.spawnargs[0] === "unshare") {
    const child = this;
    const deadline = Date.now() + 150;
    const inject = () => {
      startup.polls++;
      if (existsSync(started)) {
        injected = true;
        startup.injectedAfterExit = exitObserved;
        child.emit("error", injectedError());
      } else if (Date.now() < deadline) {
        setTimeout(inject, 1);
      } else {
        startup.expired = true;
      }
    };
    setTimeout(inject, 1);
  }
  return result;
};
const unrelated = spawn("bash", ["-c", 'sleep 0.5; printf kept > "$1"', "g0-unrelated", ${JSON.stringify(unrelatedMarker)}], {
  detached: true, stdio: "ignore",
});
const unrelatedExit = new Promise((resolve, reject) => {
  unrelated.once("error", reject);
  unrelated.once("exit", resolve);
});
// Bun lazily duplicates a piped stderr descriptor on its first write. Prime
// that known runtime owner before measuring the control operation's resources.
// This is outside the subject's unchanged timeout and observation budgets.
process.stderr.write("G0_SOCKET_CENSUS_READY\\n");
await Bun.sleep(0);
const socketTargetsBefore = descriptorTargets().filter((target) => target.startsWith("socket:["));
const socketsBefore = socketTargetsBefore.length;
const summary = await runG0Spikes({
  root: ${JSON.stringify(root)}, spikes: [${JSON.stringify(spike)}],
  timeoutMs: 150, terminationGraceMs: 100,
});
if (gcGuard) {
  appendGuards();
  for (let pass = 0; pass < 3; pass += 1) { Bun.gc(true); await Bun.sleep(5); }
}
await Bun.sleep(650);
const guardStates = guards.map(({ fd, dev, ino }) => {
  try {
    const stat = fstatSync(fd);
    const same = stat.dev === dev && stat.ino === ino;
    if (same) closeSync(fd);
    return same ? "owned" : "replaced";
  } catch { return "closed"; }
});
const remainingDescriptors = descriptorTargets();
console.log(JSON.stringify({
  summary, record: JSON.parse(formatG0Summary(summary, ${JSON.stringify(root)})),
  startup, exitObserved, injected, signals_after_exit: signalsAfterExit, started: existsSync(started),
  delayed_side_effect: existsSync(${JSON.stringify(sentinel)}),
  unrelated_finished: existsSync(${JSON.stringify(unrelatedMarker)}),
  unrelated_exit: await unrelatedExit,
  guard_states: guardStates,
  sockets_before: socketsBefore,
  sockets_after: remainingDescriptors.filter((target) => target.startsWith("socket:[")).length,
  socket_targets_before: socketTargetsBefore,
  socket_targets_after: remainingDescriptors.filter((target) => target.startsWith("socket:[")),
  script_descriptors_after: remainingDescriptors.filter((target) => target === realpathSync(${JSON.stringify(join(root, spike.script))})).length,
}));
// This fixture is PID 1 in an OUTER namespace. Ending it contains the old
// deliberately faulty implementation too; the delayed marker above still
// distinguishes real runner cleanup from this test's final containment.
process.exit(0);
`,
        );
        // Prototype injection stays in this isolated fixture process. Every
        // child is real; no fake ChildProcess or production fault seam is used.
        const child = spawnSync(
          "unshare",
          ["--pid", "--fork", "--mount-proc", "--kill-child=SIGKILL", process.execPath, runner],
          { encoding: "utf8", timeout: 10_000, killSignal: "SIGKILL", maxBuffer: 64 * 1024 },
        );
        expect(child.error).toBeUndefined();
        expect(child.status).toBe(0);
        expect(child.signal).toBeNull();
        const combinedOutput = child.stdout + child.stderr;
        expect(combinedOutput).not.toContain("UNTRUSTED_PROCESS_ERROR_MESSAGE");
        expect(combinedOutput).not.toContain("UNTRUSTED_PROCESS_ERROR_CODE");
        const observation = JSON.parse(child.stdout);
        if (observation.sockets_after !== observation.sockets_before) {
          console.error(
            JSON.stringify({
              stage: "g0-socket-census-mismatch",
              before: observation.socket_targets_before,
              after: observation.socket_targets_after,
              diagnostic_bytes: Buffer.byteLength(child.stderr),
            }),
          );
        }
        // A missed injection says nothing about cleanup. Preserve the marker,
        // polling and runner outcome even when the first assertion stops the test.
        const result: G0SpikeResult = observation.summary.results[0];
        const startup = JSON.stringify({
          ...observation.startup,
          exited: observation.exitObserved,
          started: observation.started,
          injected: observation.injected,
          outcome: result.code,
          durationMs: result.durationMs,
          errorStage: result.processError?.stage,
        });
        expect(observation.injected, startup).toBe(!fault.gcGuard);
        expect(observation.started, startup).toBe(true);
        if (!fault.gcGuard)
          expect(observation.startup.injectedAfterExit, startup).toBe(fault.afterExit);
        expect(observation.delayed_side_effect).toBe(false);
        expect(observation.unrelated_finished).toBe(true);
        expect(observation.unrelated_exit).toBe(0);
        expect(observation.signals_after_exit).toEqual([]);
        expect(observation.sockets_after).toBe(observation.sockets_before);
        expect([...observation.socket_targets_after].sort()).toEqual(
          [...observation.socket_targets_before].sort(),
        );
        if (fault.replayOutput) {
          expect(child.stderr.length).toBeGreaterThan(0);
          expect(child.stderr).toContain("G0_CENSUS_DIAGNOSTIC");
        }
        expect(observation.script_descriptors_after).toBe(0);
        if (fault.gcGuard) {
          expect(observation.guard_states).toHaveLength(16);
          expect(observation.guard_states).toEqual(Array(16).fill("owned"));
          expect(observation.summary.results[0].code).toBe(CLEAN_CODE);
          expect(observation.summary.status).toBe(CLEAN_STATUS);
          expect(observation.summary.exitCode).toBe(CLEAN_EXIT);
          return;
        }
        expect(observation.summary.results[0].status).toBe("fail");
        expect(observation.summary.status).toBe("fail");
        expect(observation.summary.exitCode).toBe(1);
        expect(observation.summary.results[0].code).toBe("G0_SPIKE_PROCESS_ERROR");
        expect(observation.summary.results[0].processError).toEqual({
          stage: "child",
          code: fault.expected,
        });
        expect(observation.record.spikes[0].process_error).toEqual({
          stage: "child",
          code: fault.expected,
        });
        expect(observation.record.status).toBe("fail");
        expect(observation.record.exit_code).toBe(1);
      },
      25_000,
    );
  }

  containmentTest(
    "a timed-out spike kills a TERM-ignoring grandchild before it can leak",
    async () => {
      const root = fixtureRoot();
      const sentinel = join(root, "grandchild-survived-timeout");
      const started = join(root, "grandchild-started");
      const release = join(root, "release-grandchild");
      const summary = await runG0Spikes({
        root,
        spikes: [
          executable(
            root,
            "s1",
            `(trap '' TERM\n` +
              `printf started > ${JSON.stringify(started)}\n` +
              `while [[ ! -e ${JSON.stringify(release)} ]]; do sleep 0.01; done\n` +
              `printf leaked > ${JSON.stringify(sentinel)}) &\n` +
              "wait",
          ),
        ],
        // Leave room for the real launcher and child to start. The release
        // file keeps the leak check independent of their startup duration.
        timeoutMs: 2_000,
        terminationGraceMs: 100,
      });

      expect(summary.results[0]?.code, formatG0Summary(summary, root)).toBe("G0_SPIKE_TIMEOUT");
      expect(existsSync(started), "the TERM-ignoring grandchild wrote its own marker").toBe(true);
      writeFileSync(release, "release");
      await Bun.sleep(600);
      expect(existsSync(sentinel)).toBe(false);
    },
    25_000,
  );

  containmentTest(
    "PLANTED: a group that dies immediately does not cost the full grace period",
    async () => {
      const root = fixtureRoot();
      const startedAt = performance.now();
      const summary = await runG0Spikes({
        root,
        // Exits the instant it is signalled and leaves nothing behind.
        spikes: [executable(root, "s1", "while :; do sleep 0.01; done")],
        timeoutMs: 150,
        // A three-second grace that must NOT be slept through.
        terminationGraceMs: 3_000,
      });
      const elapsed = performance.now() - startedAt;

      expect(summary.results[0]?.code).toBe("G0_SPIKE_TIMEOUT");
      // The old cleanup awaited the whole grace unconditionally, so this was
      // ~3.15s. Polling for the group to disappear returns as soon as it has.
      expect(elapsed).toBeLessThan(1_500);
    },
    25_000,
  );

  containmentTest(
    "PLANTED: exit 0 with a surviving descendant is a leak, not a pass",
    async () => {
      const root = fixtureRoot();
      const sentinel = join(root, "descendant-wrote-after-exit");
      const summary = await runG0Spikes({
        root,
        // The script exits 0 immediately while a background descendant keeps
        // running and would write a sentinel a moment later.
        spikes: [
          executable(
            root,
            "s1",
            `(sleep 2; printf leaked > ${JSON.stringify(sentinel)}) &\nexit 0`,
          ),
        ],
        timeoutMs: 5_000,
        terminationGraceMs: 300,
        diagnosticSink: () => {},
      });

      // A previous revision reported this as G0_SPIKE_PASSED with exit 0 while the
      // descendant went on running: a false green *and* a process leak.
      expect(summary.results[0]?.code).toBe("G0_SPIKE_DESCENDANT_LEAKED");
      expect(summary.results[0]?.status).toBe("fail");
      expect(summary.exitCode).toBe(1);
      expect(summary.exitCode).not.toBe(0);
      // The script's own exit code is still reported; it just no longer decides
      // the verdict on its own.
      expect(summary.results[0]?.exitCode).toBe(0);

      // The sentinel is the proof of death: had the descendant survived the
      // bounded TERM/KILL it would have written by now.
      await Bun.sleep(2_400);
      expect(existsSync(sentinel)).toBe(false);
    },
    25_000,
  );

  containmentTest(
    "a descendant that ignores TERM is still killed and the spike is non-green",
    async () => {
      const root = fixtureRoot();
      const sentinel = join(root, "term-immune-descendant-wrote");
      const summary = await runG0Spikes({
        root,
        spikes: [
          executable(
            root,
            "s1",
            `(trap '' TERM; sleep 2; printf leaked > ${JSON.stringify(sentinel)}) &\nexit 0`,
          ),
        ],
        timeoutMs: 5_000,
        terminationGraceMs: 200,
        diagnosticSink: () => {},
      });

      expect(summary.results[0]?.code).toBe("G0_SPIKE_DESCENDANT_LEAKED");
      expect(summary.exitCode).toBe(1);
      await Bun.sleep(2_400);
      // TERM was ignored, so only the bounded KILL escalation can have stopped it.
      expect(existsSync(sentinel)).toBe(false);
    },
    25_000,
  );

  containmentTest(
    "a clean spike that leaves nothing behind stays fast and passes",
    async () => {
      const root = fixtureRoot();
      const startedAt = performance.now();
      const summary = await runG0Spikes({
        root,
        spikes: [executable(root, "s1", "printf 'done\\n'; exit 0")],
        timeoutMs: 5_000,
        // A grace period that must not be paid by a spike with nothing to reap.
        terminationGraceMs: 3_000,
        diagnosticSink: () => {},
      });
      const elapsed = performance.now() - startedAt;

      expect(summary.results[0]?.code).toBe(CLEAN_CODE);
      expect(summary.results[0]?.status).toBe(CLEAN_STATUS);
      expect(summary.exitCode).toBe(CLEAN_EXIT);
      expect(elapsed).toBeLessThan(1_500);
    },
    25_000,
  );

  containmentTest(
    "PLANTED: an unreadable process table fails closed rather than reporting clean",
    async () => {
      const root = fixtureRoot();
      const summary = await runG0Spikes({
        root,
        spikes: [executable(root, "s1", "exit 0")],
        timeoutMs: 5_000,
        // Nothing resolves under this name, so the scan cannot run at all.
        psCommand: "definitely-not-an-installed-ps",
        diagnosticSink: () => {},
      });

      // "I could not look" must never render as "there is nothing there". An
      // earlier revision swallowed the failure and returned an empty survivor
      // list, turning a broken scan into a clean bill of health.
      expect(summary.results[0]?.code).toBe("G0_SPIKE_DESCENDANT_SCAN_FAILED");
      expect(summary.results[0]?.status).toBe("fail");
      expect(summary.exitCode).toBe(1);
      expect(summary.results[0]?.code).not.toBe("G0_SPIKE_PASSED");
    },
    25_000,
  );

  containmentTest(
    "PLANTED: a setsid child that closes every FD cannot yield a green run",
    async () => {
      expect(which("perl")).toBe(true);
      const root = fixtureRoot();
      const sentinel = join(root, "double-escaped-wrote");
      const summary = await runG0Spikes({
        root,
        // The worst case: leaves the process group *and* closes every inherited
        // descriptor, so it is invisible to the group scan and to the drain check
        // alike. No amount of polling can see it — only a kernel containment
        // boundary can, and where there is none the run must not claim success.
        spikes: [
          executable(
            root,
            "s1",
            "perl -e 'use POSIX qw(setsid); setsid(); close(STDIN); close(STDOUT); close(STDERR); " +
              `sleep 3; open(F, ">", ${JSON.stringify(sentinel)}); print F "escaped"; close(F);' &\n` +
              "sleep 0.4\nexit 0",
          ),
        ],
        timeoutMs: 8_000,
        terminationGraceMs: 200,
        postExitDrainMs: 150,
        diagnosticSink: () => {},
      });

      // Before the containment boundary this reported G0_SPIKE_PASSED with exit 0
      // while the escapee went on running.
      expect(summary.exitCode).not.toBe(0);
      expect(summary.results[0]?.status).not.toBe("pass");
      // This is a containment-only test. Keeping a non-containment fallback in
      // its body made that branch dead while implying it had test authority.
      expect(summary.results[0]?.code).toBe("G0_SPIKE_DESCENDANT_LEAKED");
      await Bun.sleep(3_400);
      expect(existsSync(sentinel)).toBe(false);
    },
    30_000,
  );

  test("PLANTED: a caller cannot mint containment it does not have", async () => {
    const root = fixtureRoot();
    const spikes = [executable(root, "s1", "exit 0")];
    // The type forbids this; the cast is the whole point — a JSON round-trip or
    // plain JS caller could present exactly this shape.
    const forged = { kind: "pid-namespace" } as unknown as { kind: "none"; reason: string };
    await expect(runG0Spikes({ root, spikes, containment: forged })).rejects.toThrow(TypeError);
    await expect(runG0Spikes({ root, spikes, containment: forged })).rejects.toThrow(
      /probed, never declared/,
    );

    // Downgrading is always permitted: it can only make a run less green.
    const downgraded = await runG0Spikes({
      root,
      spikes,
      containment: { kind: "none", reason: "pinned by test" },
      diagnosticSink: () => {},
    });
    expect(downgraded.results[0]?.code).toBe("G0_SPIKE_CONTAINMENT_UNAVAILABLE");
    expect(downgraded.exitCode).toBe(BLOCKED_EXIT_CODE);
  }, 25_000);

  test("PLANTED: the capability probe exercises the exact argv the launch uses", () => {
    const source = readFileSync(join(import.meta.dir, "g0-spikes.ts"), "utf8");
    // One constant, referenced by both, so a proof of `unshare --pid --fork
    // --mount-proc` can never certify a launch that omits part of it.
    expect(source).toContain("const PID_NAMESPACE_LAUNCH_ARGV");
    expect(source).toContain("function pidNamespaceShellArgv");
    // The literal appears exactly once — inside the shared constant. A second
    // spelling anywhere is how the probe and the launch drifted apart before,
    // certifying `--mount-proc` while running without it.
    expect([...source.matchAll(/"unshare"/g)]).toHaveLength(1);
    expect(source).toMatch(/const PID_NAMESPACE_LAUNCH_ARGV = \[\s*"unshare"/);
    // Killing only the outer `unshare --fork` process otherwise strands PID 1
    // in the new namespace. The exact launch must request kernel child teardown.
    expect(source).toContain('"--kill-child=SIGKILL"');
    expect(source).toContain(
      'pidNamespaceShellArgv(CONTAINMENT_PROBE_PROGRAM, "g0-containment-probe")',
    );
    expect(source).toContain('SUPERVISOR_PROGRAM,\n          "g0-supervisor"');
    // The probe is a minimal instance of the live shape, not `unshare true`:
    // inner Bash must be PID 1, see its mounted /proc, and fork a direct child.
    expect(source).toContain('[ "$$" -eq 1 ]');
    expect(source).toContain("/proc/1/cmdline");
    expect(source).toContain("probe_target=$!");
    expect(source).toContain('[ "$probe_parent" = 1 ]');
    // Retain checked descriptor identity and inheritance. The supervisor's
    // subsequent pathname reopening is separately tracked in mte8.
    expect(source).toContain("fsConstants.O_NOFOLLOW");
    expect(source).toContain(`/proc/self/fd/\${fd}`);
    expect(source).toContain('"/proc/self/fd/4"');
    expect(source).toContain('stdio: ["ignore", "pipe", "pipe", channel.inherited, scriptFd]');
    expect(source).not.toContain('stdio: ["ignore", "pipe", "pipe", "pipe", scriptFd]');
    // The probe must report the truth about this host.
    const capability = probeContainment(true);
    if (process.platform !== "linux") {
      expect(capability.kind).toBe("none");
      expect(capability).toHaveProperty("reason");
    }
  });

  containmentTest(
    "PLANTED: empty, partially malformed, and owned-group-less ps output all fail closed",
    async () => {
      const root = fixtureRoot();
      // `true` exits 0 and prints nothing: previously parsed as zero survivors.
      const empty = await runG0Spikes({
        root,
        spikes: [executable(root, "s1", "exit 0")],
        psCommand: "true",
        diagnosticSink: () => {},
      });
      expect(empty.results[0]?.code).toBe("G0_SPIKE_DESCENDANT_SCAN_FAILED");
      expect(empty.exitCode).toBe(1);

      // A real listing plus a garbage row. The owned rows are present, so only
      // the malformed-row rule can reject this. A parser that skipped
      // unparseable lines would report a confident zero, and the skipped line is
      // exactly where a survivor would hide.
      const partial = await withFakePs(
        root,
        "ps -A -o pid=,ppid=,pgid=,state=\nprintf 'not-a-row garbage here\\n'",
        () =>
          runG0Spikes({
            root,
            spikes: [executable(root, "s2", "exit 0")],
            psCommand: "fakeps",
            diagnosticSink: () => {},
          }),
      );
      expect(partial.results[0]?.code).toBe("G0_SPIKE_DESCENDANT_SCAN_FAILED");
      expect(partial.exitCode).toBe(1);

      // Perfectly well-formed rows that omit the live owned group prove nothing
      // about that group, so they cannot certify it empty either.
      const ownedGroupLess = await withFakePs(root, "printf '%s 1 1 S\\n' \"$$\"", () =>
        runG0Spikes({
          root,
          spikes: [executable(root, "s3", "exit 0")],
          psCommand: "fakeps",
          diagnosticSink: () => {},
        }),
      );
      expect(ownedGroupLess.results[0]?.code).toBe("G0_SPIKE_DESCENDANT_SCAN_FAILED");
      expect(ownedGroupLess.exitCode).toBe(1);
    },
    30_000,
  );

  test("PLANTED: cleanup signals the owned group and never an individual pid", async () => {
    // Signalling enumerated descendant pids is strictly more dangerous than a
    // group signal: between the `ps` snapshot and the `kill`, a pid can exit and
    // be reissued to an unrelated process, and there is no way to close that
    // window from user space. The live supervisor pins the group id, so
    // `kill(-pgid)` can only ever reach processes this runner started.
    const source = readFileSync(join(import.meta.dir, "g0-spikes.ts"), "utf8");
    const killCalls = [...source.matchAll(/process\.kill\(([^,)]+)/g)].map((m) =>
      (m[1] as string).trim(),
    );
    expect(killCalls.length).toBeGreaterThan(0);
    for (const target of killCalls) {
      expect(target.startsWith("-")).toBe(true);
    }
    // And no pid-list escalation helper survives.
    expect(source).not.toContain("signalPids");
  });

  containmentTest(
    "a spike whose descendants exit on their own converges without being signalled",
    async () => {
      const root = fixtureRoot();
      const marker = join(root, "short-lived-descendant-finished");
      const startedAt = performance.now();
      const summary = await runG0Spikes({
        root,
        // The descendant races the runner's scan and exits by itself. Whether the
        // scan happens to observe it or not, the run must converge and never wait
        // on, or signal, a pid that has already gone.
        spikes: [executable(root, "s1", `(printf done > ${JSON.stringify(marker)}) &\nexit 0`)],
        timeoutMs: 5_000,
        terminationGraceMs: 2_000,
        diagnosticSink: () => {},
      });
      const elapsed = performance.now() - startedAt;

      // Either outcome is legitimate — it depends on whether the scan happened to
      // catch the descendant before it exited — but both must converge, and
      // neither may report an unkillable process or a failed signal.
      const settled: readonly string[] = [CLEAN_CODE, "G0_SPIKE_DESCENDANT_LEAKED"];
      expect(settled).toContain(String(summary.results[0]?.code));
      expect(summary.results[0]?.code).not.toBe("G0_SPIKE_DESCENDANT_UNKILLABLE");
      expect(summary.results[0]?.code).not.toBe("G0_SPIKE_PROCESS_GROUP_SIGNAL_FAILED");
      expect(elapsed).toBeLessThan(3_000);
      expect(existsSync(marker)).toBe(true);
    },
    25_000,
  );

  containmentTest(
    "PLANTED: a post-exit pipe holder is refused as a leak and cannot hang the runner",
    async () => {
      const root = fixtureRoot();
      const startedAt = performance.now();
      const summary = await runG0Spikes({
        root,
        // The shell exits at once, but the background subshell inherits stdout and
        // holds the pipe open for two seconds. Two properties are under test at
        // once: waiting for `end` unconditionally would block here with no timer
        // left to stop it, *and* a process still running after its script finished
        // is a leak however convenient its exit code was.
        spikes: [executable(root, "s1", "(sleep 2; printf late) &\nexit 0")],
        timeoutMs: 5_000,
        postExitDrainMs: 150,
        terminationGraceMs: 300,
        diagnosticSink: () => {},
      });
      const elapsed = performance.now() - startedAt;

      expect(summary.results[0]?.code).toBe("G0_SPIKE_DESCENDANT_LEAKED");
      expect(summary.results[0]?.status).toBe("fail");
      expect(summary.exitCode).toBe(1);
      expect(summary.results[0]?.code).not.toBe("G0_SPIKE_PASSED");
      expect(elapsed).toBeLessThan(2_000);
    },
    25_000,
  );

  containmentTest(
    "abort terminates the running group and later spikes never start",
    async () => {
      const root = fixtureRoot();
      const started = join(root, "abort-started");
      const leak = join(root, "abort-grandchild-leaked");
      const later = join(root, "abort-later-ran");
      const controller = new AbortController();
      const summaryPromise = runG0Spikes({
        root,
        spikes: [
          executable(
            root,
            "s1",
            `(trap '' TERM; sleep 0.5; printf leaked > ${JSON.stringify(leak)}) &\n` +
              `printf started > ${JSON.stringify(started)}\n` +
              "while :; do sleep 0.01; done",
          ),
          executable(root, "s2", `printf ran > ${JSON.stringify(later)}`),
        ],
        signal: controller.signal,
        timeoutMs: 10_000,
        terminationGraceMs: 100,
      });

      await waitFor(started);
      controller.abort();
      const summary = await summaryPromise;
      await Bun.sleep(700);

      expect(codes(summary)).toEqual(["G0_SPIKE_ABORTED", "G0_SPIKE_NOT_RUN"]);
      expect(summary.exitCode).toBe(1);
      expect(existsSync(leak)).toBe(false);
      // Recorded rather than omitted: a short results array would understate what
      // the gate was meant to cover.
      expect(existsSync(later)).toBe(false);
      expect(summary.results).toHaveLength(2);
    },
    25_000,
  );

  containmentTest("a spike killed by a signal is a failure carrying the signal name", async () => {
    const root = fixtureRoot();
    const summary = await runG0Spikes({
      root,
      spikes: [executable(root, "s1", "kill -TERM $$")],
      timeoutMs: 2_000,
    });

    expect(summary.results[0]?.code).toBe("G0_SPIKE_SIGNALLED");
    expect(summary.results[0]?.signal).toBe("SIGTERM");
    expect(summary.exitCode).toBe(1);
  });
});

describe("D9 — child output stays out of the stdout contract", () => {
  containmentTest(
    "PLANTED: child stdout reaches the diagnostic sink and never the aggregate JSON",
    async () => {
      const root = fixtureRoot();
      const captured: string[] = [];
      const marker = "SPIKE-STDOUT-WOULD-HAVE-CORRUPTED-THE-RECORD";
      const summary = await runG0Spikes({
        root,
        spikes: [executable(root, "s1", `printf '%s\\n' ${JSON.stringify(marker)}; exit 0`)],
        timeoutMs: 2_000,
        diagnosticSink: (text) => captured.push(text),
      });
      const serialized = formatG0Summary(summary, root);

      // Evidence preserved, labelled by spike...
      expect(captured.join("")).toContain(marker);
      expect(captured.join("")).toContain("g0 spike s1 stdout");
      // ...and absent from the one machine-readable line. Under `stdio: inherit`
      // this text landed on the same stdout as the record below.
      expect(serialized).not.toContain(marker);
      expect(JSON.parse(serialized).code).toBe(CLEAN_SUMMARY_CODE);
    },
  );

  containmentTest("child stderr is captured, labelled and still counted as evidence", async () => {
    const root = fixtureRoot();
    const captured: string[] = [];
    await runG0Spikes({
      root,
      spikes: [executable(root, "s1", "printf 'diagnostic detail\\n' >&2; exit 1")],
      timeoutMs: 2_000,
      diagnosticSink: (text) => captured.push(text),
    });

    expect(captured.join("")).toContain("g0 spike s1 stderr");
    expect(captured.join("")).toContain("diagnostic detail");
  });

  containmentTest(
    "PLANTED: a credential printed by a spike is redacted before it is replayed",
    async () => {
      const root = fixtureRoot();
      const captured: string[] = [];
      const token = "asimp_ag_abcdefghijklmnop"; // ubs:ignore — deliberately inert redaction fixture
      await runG0Spikes({
        root,
        spikes: [executable(root, "s1", `printf '%s\\n' ${JSON.stringify(token)} >&2; exit 1`)],
        timeoutMs: 2_000,
        diagnosticSink: (text) => captured.push(text),
      });

      const text = captured.join("");
      expect(text).not.toContain(token);
      expect(text).not.toContain("asimp_ag_");
      expect(text).toContain("<redacted>");
    },
  );

  containmentTest(
    "captured output is bounded and the truncation is declared, not silent",
    async () => {
      const root = fixtureRoot();
      const captured: string[] = [];
      const summary = await runG0Spikes({
        root,
        spikes: [
          executable(
            root,
            "s1",
            "for i in $(seq 1 400); do printf 'aaaaaaaaaaaaaaaaaaaa\\n'; done",
          ),
        ],
        timeoutMs: 5_000,
        maxCapturedBytes: 512,
        diagnosticSink: (text) => captured.push(text),
      });

      const body = captured.join("");
      // Ceiling honoured, with room for the label line.
      expect(body.length).toBeLessThan(1_024);
      expect(body).toContain("truncated: capture ceiling");
      expect(summary.results[0]?.outputTruncated).toBe(true);
      expect(JSON.parse(formatG0Summary(summary, root)).spikes[0].output_truncated).toBe(true);
      // Bounding must not turn into a hang: the child still ran to completion.
      expect(summary.results[0]?.code).toBe(CLEAN_CODE);
    },
    25_000,
  );

  test("PLANTED: a genuinely open output holder expires the drain and maps to a failure", async () => {
    const holder = new PassThrough();
    const quiet = new PassThrough();
    const stdout = captureStream(holder, 512);
    const stderr = captureStream(quiet, 512);
    holder.write("asimp_ag_abc");

    try {
      // Neither stream is ended: this is a real open pipe holder, not a capture
      // ceiling that happens to set the same boolean.
      const drained = await drainCapturedStreams([stdout, stderr], 20);
      expect(drained).toBe(false);
      expect(outputDrainFailureCode(drained)).toBe("G0_SPIKE_OUTPUT_HOLDER_LEAKED");
      expect(outputTruncationReasons(stdout, !drained)).toEqual([
        "post-exit drain expired; later output was discarded",
      ]);
    } finally {
      holder.end();
      quiet.end();
      await Promise.all([stdout.done, stderr.done]);
    }
  });

  test("PLANTED: clipped credential fields are redacted without consuming a safe near-miss", () => {
    const root = fixtureRoot();
    const serialized = formatG0Summary(
      {
        status: "fail",
        code: "G0_SPIKES_FAILED",
        exitCode: 1,
        durationMs: 0,
        totals: { pass: 0, fail: 3, blocked: 0 },
        results: [
          {
            // This is the prefix a 3-byte capture ceiling can leave behind: it
            // is too short for the normal full-token matcher and still secret.
            id: `${root}/asimp_ag_abc`,
            status: "fail",
            code: "G0_SPIKE_FAILED",
            durationMs: 0,
            exitCode: 1,
          },
          {
            // A short prefix inside an ordinary path is not evidence of
            // truncation: the shared scanner intentionally requires the
            // clipped shape to end its individual field.
            id: "safe/asimp_ag_xyz/report",
            status: "fail",
            code: "G0_SPIKE_FAILED",
            durationMs: 0,
            exitCode: 1,
          },
          {
            // Both a complete credential and a separately clipped suffix in
            // one field must be removed; stopping after one hit leaks the
            // second value.
            // ubs:ignore — deliberately inert complete-plus-clipped redaction fixture
            id: "asimp_ag_abcdefghijklmnop then asimp_ag_def",
            status: "fail",
            code: "G0_SPIKE_FAILED",
            durationMs: 0,
            exitCode: 1,
          },
        ],
      },
      root,
    );

    const record = JSON.parse(serialized) as { spikes: Array<{ id: string }> };
    expect(serialized).not.toContain(root);
    expect(serialized).not.toContain("asimp_ag_abc");
    expect(serialized).not.toContain("asimp_ag_abcdefghijklmnop");
    expect(serialized).not.toContain("asimp_ag_def");
    expect(record.spikes.map(({ id }) => id)).toEqual([
      "<repo>/<redacted>",
      "safe/asimp_ag_xyz/report",
      "<redacted> then <redacted>",
    ]);
  });
});

describe("exit precedence", () => {
  test("pass alone is 0, a blocked spike is 78, and any failure outranks both", () => {
    const pass = result({ status: "pass" });
    const blocked = result({ id: "s2", status: "blocked", code: "G0_SPIKE_BLOCKED" });
    const fail = result({ id: "s3", status: "fail", code: "G0_SPIKE_FAILED" });

    expect(summarize([pass], 0).exitCode).toBe(0);
    expect(summarize([pass, blocked], 0).exitCode).toBe(BLOCKED_EXIT_CODE);
    expect(summarize([pass, blocked, fail], 0).exitCode).toBe(1);
    expect(summarize([fail], 0).exitCode).toBe(1);
    expect(summarize([], 0).exitCode).toBe(1);

    expect(summarize([pass, blocked], 0).code).toBe("G0_SPIKES_BLOCKED");
    expect(summarize([pass, blocked, fail], 0).code).toBe("G0_SPIKES_FAILED");
    // A blocked spike stays visible in the totals even when a failure outranks it.
    expect(summarize([pass, blocked, fail], 0).totals).toEqual({ pass: 1, fail: 1, blocked: 1 });
  });

  containmentTest("end to end, a pass plus a blocked spike is non-green and exits 78", async () => {
    const root = fixtureRoot();
    const summary = await runG0Spikes({
      root,
      spikes: [executable(root, "s1", "exit 0"), executable(root, "s2", "exit 78")],
      timeoutMs: 2_000,
    });

    expect(summary.status).toBe("blocked");
    expect(summary.exitCode).toBe(BLOCKED_EXIT_CODE);
    expect(codes(summary)).toEqual([CLEAN_CODE, "G0_SPIKE_BLOCKED"]);
  });

  containmentTest(
    "an unexpected exit code is distinguished from a plain test failure",
    async () => {
      const root = fixtureRoot();
      const summary = await runG0Spikes({
        root,
        spikes: [executable(root, "s1", "exit 1"), executable(root, "s2", "exit 42")],
        timeoutMs: 2_000,
      });

      expect(codes(summary)).toEqual(["G0_SPIKE_FAILED", "G0_SPIKE_UNEXPECTED_EXIT"]);
      expect(summary.results[1]?.exitCode).toBe(42);
      expect(summary.exitCode).toBe(1);
    },
  );
});
