import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseUnambiguousJson } from "@asimposium/contracts";
import { failedAt } from "./enrollment-capsule-e2e.ts";

// Observed defect (2026-09-24, asimposiumorg-1c09): five e2e gates wrapped their
// real-bindings run in `if [[ -f <test> ]]`, so deleting or renaming the real
// test turned the gate silently green. A gate must fail when its test is missing.
const scripts = resolve(import.meta.dir, "..");
const SKIP_IF_MISSING =
  /if\s+\[\[\s+-[fe]\s+[^\]]*test\/integration\/[^\]]*\]\]\s*;\s*then\s*\n\s*if\s+!/;
const REAL_LANE_INVOCATION =
  /^[ \t]*(?:if[ \t]+![ \t]+)?(?:node|"\$node_binary")[ \t]+(["']?)((?:apps\/wire\/test\/integration|e2e\/playwright)\/[a-z0-9-]+\.mjs)\1(?=[ \t;]|$)/gm;

function invokesRealLane(script: string, lane: string): boolean {
  return Array.from(script.matchAll(REAL_LANE_INVOCATION)).some((match) => match[2] === lane);
}

for (const [suite, prefix, blocked] of [
  ["e2e-seed-frontier", "FRONTIER", "STAGING_FRONTIER_CREDENTIALS_UNPROVISIONED"],
  ["e2e-dual-use-review", "DUAL_USE", "STAGING_DUAL_USE_REVIEW_REQUIRES_OPS3_DEPLOY"],
  ["e2e-integrity-cases", "INTEGRITY_CASES", "STAGING_INTEGRITY_CASES_REQUIRES_OPS3_DEPLOY"],
  ["e2e-observability", "OBSERVABILITY", "STAGING_OBSERVABILITY_REQUIRES_OPS3_DEPLOY"],
  ["e2e-reports-appeals", "REPORTS_APPEALS", "STAGING_REPORTS_APPEALS_REQUIRES_OPS3_DEPLOY"],
] as const) {
  describe(`${suite} target selection`, () => {
    function check(
      args: string[],
      exit: number,
      status: string,
      code: string,
      origin = "",
      agora = "",
    ) {
      const result = spawnSync("bash", [join(scripts, `${suite}.sh`), ...args], {
        env: {
          PATH: process.env.PATH,
          HOME: process.env.HOME,
          ASIMPOSIUM_STAGING_AGENT_BASE_URL: origin,
          ASIMPOSIUM_STAGING_AGORA_BASE_URL: agora,
        },
        timeout: 5000,
        encoding: "utf8",
      });
      expect(result.status).toBe(exit);
      const output = result.stdout + result.stderr;
      expect(output).not.toContain("hidden-value");
      expect(output).not.toContain("workerd-started");
      const diagnostic = parseUnambiguousJson(output);
      expect(diagnostic).toMatchObject({ suite, status, code });
      if (exit === 78) {
        expect(diagnostic).toMatchObject({
          reproduce: `bash scripts/${suite}.sh ${args.join(" ")}`,
        });
      }
    }

    test("invalid and repeated selectors fail before a local run can replace staging", () => {
      for (const args of [
        ["--target"],
        ["--target", "hidden-value"],
        ["--target", "staging", "--target", "local"],
        ["--target", "local", "--target", "staging"],
      ])
        check(args, 2, "fail", `${prefix}_TARGET_INVALID`);
      check(["--hidden-value"], 2, "fail", `${prefix}_ARGUMENT_INVALID`);
      if (suite !== "e2e-seed-frontier") {
        for (const args of [
          ["--target", "staging", "--self-test"],
          ["--self-test", "--target", "local"],
          ["--run-id", ""],
          ["--run-id", "../hidden-value"],
          ["--run-id", "first", "--run-id", "second"],
        ])
          check(args, 2, "fail", `${prefix}_ARGUMENT_INVALID`);
      }
      if (suite === "e2e-reports-appeals" || suite === "e2e-integrity-cases") {
        check(["--with-browser", "--self-test"], 2, "fail", `${prefix}_ARGUMENT_INVALID`);
        check(["--with-browser", "--with-browser"], 2, "fail", `${prefix}_ARGUMENT_INVALID`);
      }
    });

    test("missing prerequisites and rejected bindings have distinct diagnostics", () => {
      const staging = ["--target", "staging"];
      check(staging, 78, "blocked", "STAGING_AGENT_BASE_URL_MISSING");
      for (const origin of [
        "https://a.asimposium.org",
        "https://hidden-value@a-staging.asimposium.org",
      ]) {
        check(staging, 1, "fail", "STAGING_AGENT_BASE_URL_INVALID", origin);
      }
      check(
        staging,
        1,
        "fail",
        `${prefix}_STAGING_ORIGIN_UNRECOGNIZED`,
        "https://hidden-value.example",
      );
      check(staging, 78, "blocked", blocked, "https://a-staging.asimposium.org");
      if (suite === "e2e-integrity-cases") {
        const browser = [...staging, "--with-browser"];
        const stoa = "https://a-staging.asimposium.org";
        check(browser, 78, "blocked", "STAGING_AGORA_BASE_URL_MISSING", stoa);
        check(browser, 1, "fail", "STAGING_AGORA_BASE_URL_INVALID", stoa, "https://asimposium.org");
        check(
          browser,
          1,
          "fail",
          "INTEGRITY_CASES_STAGING_AGORA_UNRECOGNIZED",
          stoa,
          "https://hidden-value.example",
        );
        check(browser, 78, "blocked", blocked, stoa, "https://staging.asimposium.org");
      }
    });
  });
}

describe("e2e gates fail closed when their real-bindings test is missing", () => {
  const gates = readdirSync(scripts).filter((name) => /^e2e-.*\.sh$/.test(name));

  test("there are gates to check", () => {
    expect(gates.length).toBeGreaterThan(10);
  });

  test("the screening gate runs the independent appeal and public readback journey", () => {
    const script = readFileSync(join(scripts, "e2e-dual-use-review.sh"), "utf8");
    expect(
      invokesRealLane(script, "apps/wire/test/integration/screening-appeals-real-bindings.mjs"),
    ).toBe(true);
  });

  test("observability requires both the live queue and backup receipt checks", () => {
    const script = readFileSync(join(scripts, "e2e-observability.sh"), "utf8");
    for (const name of ["observability", "backup-scheduler"]) {
      expect(invokesRealLane(script, `apps/wire/test/integration/${name}-real-bindings.mjs`)).toBe(
        true,
      );
    }
  });

  test("no gate skips its real-bindings run when the test file is absent", () => {
    const offenders = gates.filter((name) =>
      SKIP_IF_MISSING.test(readFileSync(join(scripts, name), "utf8")),
    );
    expect(offenders).toEqual([]);
  });

  test("the detector recognises the pattern it guards against", () => {
    const planted = [
      "if [[ -f apps/wire/test/integration/x-real-bindings.mjs ]]; then",
      '  if ! "$node_binary" apps/wire/test/integration/x-real-bindings.mjs; then',
      "    exit 1",
      "  fi",
      "fi",
    ].join("\n");
    expect(SKIP_IF_MISSING.test(planted)).toBe(true);
    const failClosed = [
      "if [[ ! -f apps/wire/test/integration/x-real-bindings.mjs ]]; then",
      "  exit 1",
      "fi",
    ].join("\n");
    expect(SKIP_IF_MISSING.test(failClosed)).toBe(false);
  });

  test("a comment or existence check cannot substitute for the named lane", () => {
    const lane = "apps/wire/test/integration/inbox-real-bindings.mjs";
    const unrelatedInvocation = [
      `# if ! node ${lane}; then`,
      `if [[ ! -f ${lane} ]]; then`,
      "if ! node apps/wire/test/integration/another-real-bindings.mjs; then",
    ].join("\n");
    expect(invokesRealLane(unrelatedInvocation, lane)).toBe(false);
    expect(invokesRealLane(`  if ! "$node_binary" "${lane}"; then`, lane)).toBe(true);
  });
});

// Shim census (asimposiumorg-1c09). 22 feature beads were closed on suites that
// ran bun:sqlite, module mocks, stubbed fetch or pure functions while their
// acceptance required real bindings. Every *-e2e.ts suite must declare its proof
// level in proof-levels.json, and the declaration must match what it uses.
describe("e2e suites declare an honest proof level", () => {
  const suiteDir = resolve(import.meta.dir);
  const levels = JSON.parse(readFileSync(join(suiteDir, "proof-levels.json"), "utf8")) as Record<
    string,
    string
  >;
  const suites = readdirSync(suiteDir).filter((name) => name.endsWith("-e2e.ts"));
  const SHIM =
    /from "bun:sqlite"|mock\.module\(|globalThis\.fetch\s*=|spyOn\(globalThis, "fetch"\)/;
  const REAL = /real-bindings|createTestHarness|wrangler/;

  test("every suite is declared", () => {
    expect(suites.filter((name) => !(name in levels))).toEqual([]);
    expect(
      Object.keys(levels).filter((name) => name !== "$comment" && !suites.includes(name)),
    ).toEqual([]);
  });

  test("a suite using shims is never declared real", () => {
    const wrong = suites.filter(
      (name) =>
        SHIM.test(readFileSync(join(suiteDir, name), "utf8")) && levels[name] !== "in-process",
    );
    expect(wrong).toEqual([]);
  });

  test("a suite declared real actually drives a real lane", () => {
    const wrong = suites.filter(
      (name) => levels[name] === "real" && !REAL.test(readFileSync(join(suiteDir, name), "utf8")),
    );
    expect(wrong).toEqual([]);
  });

  test("the census detects a shim suite mislabelled real", () => {
    const planted = 'import { Database } from "bun:sqlite";';
    expect(SHIM.test(planted)).toBe(true);
  });

  // On 2026-12-23 two of these were red on main and nobody knew, one for three weeks: they
  // ran only when somebody started their entry script (ejsx.106). A suite declared real
  // starts Workerd and stays with its lane.
  const runSuite = (path: string, timeout: number): string => {
    const { status, signal, stdout, stderr } = spawnSync(process.execPath, [path], {
      cwd: resolve(suiteDir, "../.."),
      encoding: "utf8",
      maxBuffer: 16 * 1024 * 1024,
      timeout,
      killSignal: "SIGKILL",
    });
    if (status === 0 && stdout.trim() !== "") return "pass";
    return `exit ${status ?? signal}: ${(stderr.trim() || stdout.trim()).slice(-1500)}`;
  };

  for (const name of suites.filter((name) => levels[name] !== "real")) {
    test(`${name} passes`, () => {
      expect(runSuite(join(suiteDir, name), 60_000)).toBe("pass");
    }, 70_000);
  }

  test("the enrollment suite says where it failed and never what it was told", () => {
    const secret = `v1.${"s".repeat(43)}`;
    const told = `Stage 4: https://a.asimposium.org/join/ASIMP-EN-1#${secret}\n    at x (${import.meta.path}-${secret}.ts:1:1)`;
    const failed = failedAt(new Error(told));
    expect(failed.stage).toBe("Stage 4");
    expect(failed.at[0]).toMatch(/^scripts\/suite\/e2e-gate-fail-closed\.test\.ts:\d+$/);
    expect(JSON.stringify(failed)).not.toContain(secret);
    expect(failedAt("no error object").stage).toBe("after the last stage printed above");
  });

  test("a suite that fails, cannot load, stops midway or prints nothing does not pass", () => {
    const scratch = mkdtempSync(join(tmpdir(), "asimposium-suite-controls-"));
    for (const [name, source, result] of [
      ["works", 'console.log("done");', "pass"],
      ["fails", 'console.log("start"); throw new Error("planted failure");', "planted failure"],
      ["cannot-load", 'import "./absent.ts"; console.log("done");', "absent.ts"],
      ["stops", 'console.log("start"); await new Promise(() => {});', "exit SIGKILL: start"],
      ["silent", "", "exit 0: "],
    ] as const) {
      const path = join(scratch, `${name}.ts`);
      writeFileSync(path, source);
      expect(runSuite(path, 3_000), name).toContain(result);
    }
  });

  test("all 24 in-process or pure suites are mapped, and each entry script runs and obeys its real lane (luqx)", () => {
    const repoRoot = resolve(import.meta.dir, "../..");
    // Stand-ins that come first on the PATH. A real lane is written down and ends as told; any
    // other Node program is run. What the script does with bun counts as passed.
    const scratch = mkdtempSync(join(tmpdir(), "asimposium-entry-scripts-"));
    const bin = join(scratch, "bin");
    mkdirSync(bin);
    writeFileSync(
      join(bin, "node"),
      [
        "#!/usr/bin/env bash",
        'case "$1" in',
        "  apps/wire/test/integration/* | e2e/playwright/*)",
        '    printf "%s\\n" "$1" >>"$STAND_IN_CALLS"',
        '    exit "$STAND_IN_EXIT"',
        "    ;;",
        "esac",
        'PATH="$STAND_IN_PATH" exec node "$@"',
        "",
      ].join("\n"),
      { mode: 0o755 },
    );
    writeFileSync(join(bin, "bun"), "#!/usr/bin/env bash\nexit 0\n", { mode: 0o755 });
    const runWithLane = (entrypoint: string, laneExit: 0 | 1) => {
      const calls = join(scratch, `${entrypoint.replaceAll("/", "-")}-${laneExit}.txt`);
      writeFileSync(calls, "");
      const { status, signal } = spawnSync("bash", [join(repoRoot, entrypoint)], {
        cwd: repoRoot,
        env: {
          PATH: `${bin}:${process.env.PATH}`,
          HOME: process.env.HOME,
          STAND_IN_CALLS: calls,
          STAND_IN_EXIT: String(laneExit),
          STAND_IN_PATH: process.env.PATH,
        },
        timeout: 30_000,
      });
      return { status, signal, lanes: readFileSync(calls, "utf8").split("\n") };
    };
    const mappingDoc = JSON.parse(
      readFileSync(join(suiteDir, "e2e-gate-mapping.json"), "utf8"),
    ) as {
      suites: Record<
        string,
        {
          suite_proof_level: string;
          entrypoint: string;
          authoritative_real_lane: string;
          wired_in_entrypoint: boolean;
          honest_classification: string;
        }
      >;
    };

    const nonRealSuites = suites.filter((name) => levels[name] !== "real").sort();
    expect(Object.keys(mappingDoc.suites).sort()).toEqual(nonRealSuites);

    for (const [suiteName, entry] of Object.entries(mappingDoc.suites)) {
      const expectedLevel = levels[suiteName];
      if (expectedLevel === undefined) {
        throw new Error(`Missing declared suite proof level for ${suiteName}`);
      }
      expect(entry.suite_proof_level).toBe(expectedLevel);
      const entrypointPath = join(repoRoot, entry.entrypoint);
      const lanePath = join(repoRoot, entry.authoritative_real_lane);
      expect(existsSync(entrypointPath), `missing entrypoint ${entry.entrypoint}`).toBe(true);
      expect(existsSync(lanePath), `missing real lane ${entry.authoritative_real_lane}`).toBe(true);

      if (entry.wired_in_entrypoint) {
        expect(SKIP_IF_MISSING.test(readFileSync(entrypointPath, "utf8"))).toBe(false);
        // The local part of the capsule gate can pass, and the hosted part stays blocked.
        const passed = entry.entrypoint === "scripts/e2e-enrollment-capsule.sh" ? 78 : 0;
        for (const laneExit of [0, 1] as const) {
          const run = runWithLane(entry.entrypoint, laneExit);
          const label = `${entry.entrypoint} when its lane ends with ${laneExit}`;
          expect(run.lanes, label).toContain(entry.authoritative_real_lane);
          expect(run.signal, label).toBeNull();
          if (laneExit === 0) expect(run.status, label).toBe(passed);
          else expect([0, 78], label).not.toContain(run.status);
        }
      } else {
        expect(entry.honest_classification).toBe("unit-only-browser-proof-in-agora-local-lane");
      }
    }
  }, 180_000);
});
