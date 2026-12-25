import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  appendFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { checkReceipt, laneEntry, lanesAtOnce } from "../run-lanes.mjs";

// The command that runs every native lane once (ejsx.67), against a small repository with lanes
// that take no time. The real lanes are not run here.

const SCRIPT = resolve(import.meta.dir, "../run-lanes.mjs");
const LANES = "apps/wire/test/integration";
const VERDICT = readFileSync(resolve(import.meta.dir, `../../${LANES}/lane-registry.mjs`), "utf8");
const PASS = 'console.log(JSON.stringify({ status: "pass" }));\n';

function run(command: string, args: string[], cwd?: string) {
  const child = spawnSync(command, args, { cwd, encoding: "utf8", timeout: 60_000 });
  return { exit: child.status, stdout: child.stdout, stderr: child.stderr };
}

/** A repository with the given lanes, and an export of its one commit. */
function repository(lanes: Record<string, string>, timeoutMs = 20_000) {
  const root = mkdtempSync(join(tmpdir(), "asimposium-run-lanes-"));
  const repo = join(root, "repo");
  const tree = join(root, "export");
  mkdirSync(join(repo, LANES), { recursive: true });
  mkdirSync(tree);
  // The real verdict with a list of its own.
  const verdict = VERDICT.slice(VERDICT.indexOf("const POSTCONDITION_STAGES"));
  writeFileSync(
    join(repo, LANES, "lane-registry.mjs"),
    `export const JOURNEY_LANES = ${JSON.stringify(
      Object.keys(lanes).map((name) => ({
        name,
        file: `${name}-real-bindings.mjs`,
        args: [],
        timeoutMs,
      })),
    )};
export const DISCOVERY_LANES = [];
export const MANUAL_LANES = { "by-hand": "needs a binary" };
${verdict}`,
  );
  for (const [name, source] of Object.entries(lanes))
    writeFileSync(join(repo, LANES, `${name}-real-bindings.mjs`), source);
  const git = (...args: string[]) =>
    run("git", ["-C", repo, "-c", "user.name=t", "-c", "user.email=t@example.org", ...args]);
  git("init", "-q");
  git("add", ".");
  expect(git("commit", "-q", "-m", "lanes").exit).toBe(0);
  const sha = git("rev-parse", "HEAD").stdout.trim();
  expect(git("archive", "-o", join(root, "export.tar"), sha).exit).toBe(0);
  expect(run("tar", ["-xf", join(root, "export.tar"), "-C", tree]).exit).toBe(0);
  const start = (...more: string[]) =>
    run("node", [
      SCRIPT,
      ...["--repository", repo, "--tree", tree, "--revision", sha.slice(0, 12)],
      ...["--runner", "TestAgent", "--harness", "bun test", "--run-id", "run", ...more],
    ]);
  return { repo, tree, sha, start, folder: join(repo, "e2e/artifacts/run") };
}

describe("the lane receipt", () => {
  test("names every lane with its result, its hashes and the runner", () => {
    const { start, folder, sha } = repository(
      {
        good: PASS,
        broken: 'console.log(JSON.stringify({ status: "pass" })); process.exitCode = 3;\n',
        silent: "export const journey = () => {};\n",
        slow: "setInterval(() => {}, 1000);\n",
        loud: `process.stderr.write("a warning\\n");\n${PASS}`,
        later: PASS,
      },
      1500,
    );
    const outcome = start("--only", "good,broken,silent,slow,loud", "--at-once", "3");
    expect(outcome.exit).toBe(1);
    const { receipt, changed } = checkReceipt(folder);
    expect(changed).toEqual([]);
    expect(receipt).toMatchObject({
      revision: sha,
      runner: "TestAgent",
      harness: "bun test",
      lanes_at_once: 3,
      export_changed: [],
      counts: { registered: 7, passed: 2, not_passed: 3, not_run: 2 },
    });
    expect(receipt.lanes.map((lane) => [lane.name, lane.status, lane.reason])).toEqual([
      ["good", "pass", null],
      ["broken", "fail", "exit 3"],
      ["silent", "fail", "exit 0 without a result record"],
      ["slow", "timed-out", "stopped after its limit of 2 s"],
      ["loud", "pass", null],
      ["later", "not-run", "not selected"],
      ["by-hand", "not-run", "needs a binary"],
    ]);
    // A passing lane keeps its own output, errors included.
    expect(readFileSync(join(folder, "loud.log"), "utf8")).toContain("a warning");
    for (const lane of receipt.lanes.filter((item) => item.status !== "not-run"))
      expect(lane.source_sha256).toMatch(/^[0-9a-f]{64}$/);

    appendFileSync(join(folder, "good.log"), "added later\n");
    expect(checkReceipt(folder).changed).toEqual(["good"]);
    expect(run("node", [SCRIPT, "--check", folder]).exit).toBe(1);
  }, 60_000);

  test("one at a time and side by side give the same results", () => {
    const lanes = { one: PASS, two: PASS, three: "process.exit(4);\n", four: PASS };
    const results = ["1", "4"].map((atOnce) => {
      const { start, folder } = repository(lanes);
      expect(start("--at-once", atOnce).exit).toBe(1);
      return checkReceipt(folder).receipt.lanes.map(({ name, status, exit_code }) => [
        name,
        status,
        exit_code,
      ]);
    });
    expect(results[0]).toEqual(results[1] as (typeof results)[0]);
  }, 60_000);

  test("an export that changed is refused before the run and named after it", () => {
    const touched = repository({ good: PASS });
    appendFileSync(join(touched.tree, LANES, "good-real-bindings.mjs"), "// edited\n");
    const refused = touched.start();
    expect(refused.exit).toBe(2);
    expect(refused.stderr).toContain("good-real-bindings.mjs");
    expect(existsSync(touched.folder)).toBe(false);

    const during = repository({
      good: `import { appendFileSync } from "node:fs";
appendFileSync(new URL("./other-real-bindings.mjs", import.meta.url), "// edited\\n");
${PASS}`,
      other: PASS,
    });
    expect(during.start("--at-once", "1").exit).toBe(1);
    const { receipt } = checkReceipt(during.folder);
    expect(receipt.counts.passed).toBe(2);
    expect(receipt.export_changed).toEqual([`${LANES}/other-real-bindings.mjs`]);
  }, 60_000);

  test("a checkout, a second run with the same id and unclear options are refused", () => {
    const { start, repo, sha } = repository({ good: PASS });
    const checkout = run("node", [
      SCRIPT,
      ...["--repository", repo, "--tree", repo, "--revision", sha],
      ...["--runner", "TestAgent", "--harness", "bun test"],
    ]);
    expect([checkout.exit, checkout.stderr]).toEqual([2, expect.stringContaining("checkout")]);
    expect(start("--only", "nobody").exit).toBe(2);
    expect(start("--run-id", "../outside").exit).toBe(2);
    expect(start("--at-once", "0").exit).toBe(2);
    expect(start().exit).toBe(0);
    expect(start().exit).not.toBe(0);
  }, 60_000);

  test("half of the installed cores, at most six, unless told otherwise", () => {
    expect([1, 4, 16].map((cores) => lanesAtOnce(cores))).toEqual([1, 2, 6]);
    expect(lanesAtOnce(1, "8")).toBe(8);
  });

  test("a result record that looks like it holds a credential or an address stays out", () => {
    const lane = { name: "good", file: "good-real-bindings.mjs" };
    const entry = (record: Record<string, unknown>) => laneEntry(lane, { status: "pass", record });
    for (const secret of ["asimp_ag_abc", "https://a.example/join/x#v1.abc", "someone@example.org"])
      expect(entry({ status: "pass", note: secret })).toMatchObject({ record: null });
    const plain = { status: "pass", address: "/p/P-A/claims/C-1@1.json" };
    expect(entry(plain).record).toEqual(plain);
  });
});
