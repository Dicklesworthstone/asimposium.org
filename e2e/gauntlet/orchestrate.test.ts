import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, resolve } from "node:path";

import { HARNESS_ADAPTERS } from "./adapters.ts";
import { assignHarnesses, runGauntlet } from "./orchestrate.ts";

const KEYWORD_SOUP = "pair session pack workshop promote close\nsession_id: S-1";

// Only shell dispatch is doubled here. Actual Workerd journeys run separately;
// these probes cannot claim model execution or server-derived completion.
function localShellProbe(args: string[], childExit = 0) {
  const directory = mkdtempSync(resolve(tmpdir(), "gauntlet-shell-dispatch-"));
  const argumentFile = resolve(directory, "arguments");
  writeFileSync(
    resolve(directory, "node"),
    '#!/bin/bash\nif [[ "$1" == "-e" ]]; then exit 0; fi\nprintf "%s\\n" "$@" > "$GAUNTLET_TEST_ARGUMENTS"\nexit "$GAUNTLET_TEST_EXIT"\n',
    { mode: 0o700 },
  );
  const result = spawnSync("/bin/bash", [resolve(import.meta.dir, "run.sh"), ...args], {
    cwd: resolve(import.meta.dir, "../.."),
    encoding: "utf8",
    env: {
      PATH: `${directory}:/usr/bin:/bin`,
      ASIMPOSIUM_E2E_RUN_ID: "gauntlet-shell-dispatch-unit",
      GAUNTLET_TEST_ARGUMENTS: argumentFile,
      GAUNTLET_TEST_EXIT: String(childExit),
    },
    timeout: 5000,
  });
  return {
    result,
    args: existsSync(argumentFile) ? readFileSync(argumentFile, "utf8").trimEnd().split("\n") : [],
  };
}

describe("canonical local gauntlet command dispatch (unit only)", () => {
  test("the default forwards no selection and retains the reference result", () => {
    const { result, args } = localShellProbe(["--target", "local"]);
    expect(result.status).toBe(0);
    expect(args).toEqual([resolve(import.meta.dir, "local-product-flow.mjs")]);
    expect(JSON.parse(result.stdout)).toMatchObject({
      status: "pass",
      code: "GAUNTLET_LOCAL_REFERENCE_FLOW_PASS",
      reproduce: "bash e2e/gauntlet/run.sh --target local",
    });
  });

  test("selectors are forwarded exactly, including fresh repeated harness attempts", () => {
    for (const selection of ["complete,complete-typed", "harness:codex,harness:codex"]) {
      const { result, args } = localShellProbe(["--agents", selection, "--target", "local"]);
      expect(result.status).toBe(0);
      expect(args).toEqual([
        resolve(import.meta.dir, "local-product-flow.mjs"),
        "--agents",
        selection,
      ]);
      expect(JSON.parse(result.stdout)).toMatchObject({
        code: selection.startsWith("harness:")
          ? "GAUNTLET_LOCAL_MEASUREMENT_COMPLETE"
          : "GAUNTLET_LOCAL_REFERENCE_FLOW_PASS",
        reproduce: `bash e2e/gauntlet/run.sh --target local --agents ${selection}`,
      });
    }
  });

  test("real-harness prerequisites remain blocked78 and real failures keep their exit", () => {
    for (const [childExit, status, code] of [
      [78, "blocked", "GAUNTLET_LOCAL_HARNESS_UNAVAILABLE"],
      [1, "fail", "GAUNTLET_LOCAL_MEASUREMENT_FAILED"],
      [69, "fail", "GAUNTLET_LOCAL_MEASUREMENT_FAILED"],
    ] as const) {
      const { result } = localShellProbe(
        ["--target", "local", "--agents", "harness:codex"],
        childExit,
      );
      expect(result.status).toBe(childExit);
      expect(JSON.parse(status === "fail" ? result.stderr : result.stdout)).toMatchObject({
        status,
        code,
      });
      expect(status === "fail" ? result.stdout : result.stderr).toBe("");
      expect(`${result.stdout}${result.stderr}`).not.toContain(
        "GAUNTLET_LOCAL_REFERENCE_FLOW_PASS",
      );
    }
  });

  test("invalid or staging selections never invoke a runner or echo caller secrets", () => {
    for (const args of [
      ["--target", "local", "--agents"],
      ["--target", "local", "--agents", ""],
      ["--target", "local", "--agents", "CANARY#secret"],
      ["--target", "local", "--agents", "complete", "--agents", "complete"],
      ["--agents", "harness:codex"],
      ["--agents", "harness:codex", "--target", "staging"],
    ]) {
      const probe = localShellProbe(args);
      expect(probe.result.status).toBe(64);
      expect(probe.args).toEqual([]);
      expect(probe.result.stdout).toBe("");
      expect(probe.result.stderr).not.toContain("CANARY");
      expect(JSON.parse(probe.result.stderr)).toMatchObject({
        status: "fail",
        code: args.includes("local")
          ? "AGENT_SELECTION_INVALID"
          : "AGENT_SELECTION_REQUIRES_LOCAL_TARGET",
      });
    }
    const invalid = localShellProbe(["--target", "local", "--agents", "unknown-canary"], 64);
    expect(invalid.result.status).toBe(64);
    expect(invalid.result.stdout).toBe("");
    expect(invalid.result.stderr).not.toContain("unknown-canary");
    expect(JSON.parse(invalid.result.stderr)).toMatchObject({ code: "AGENT_SELECTION_INVALID" });
  });

  test("direct Node-runner input errors cannot silently run the default or echo input", () => {
    for (const args of [
      ["--agents"],
      ["--agents", ""],
      ["--agents", "harness:toString"],
      ["--agents", "CANARY#secret"],
    ]) {
      const result = spawnSync(
        process.execPath,
        [resolve(import.meta.dir, "local-product-flow.mjs"), ...args],
        {
          cwd: resolve(import.meta.dir, "../.."),
          encoding: "utf8",
          timeout: 5000,
        },
      );
      expect(result.status).toBe(64);
      expect(result.stdout).toBe(
        `${JSON.stringify({ status: "fail", code: "GAUNTLET_AGENT_SELECTION_INVALID" })}\n`,
      );
      expect(result.stderr).toBe("");
    }
  });
});

describe("the gauntlet orchestrator", () => {
  test("the evaluator exports only approval targets and refuses local sponsor state", () => {
    const directory = mkdtempSync(resolve(tmpdir(), "gauntlet-sponsor-preflight-"));
    const origin = "https://a-staging.asimposium.org";
    const urlsFile = resolve(directory, "join-urls");
    const marker = resolve(directory, "started");
    const enrollmentId = (index: number) => `ASIMP-EN-${String(index).padStart(10, "0")}`;
    writeFileSync(
      urlsFile,
      Array.from({ length: 10 }, (_, index) =>
        JSON.stringify({
          join_url: `${origin}/join/${enrollmentId(index)}#v1.fixture-secret-${index}`,
          problem_id: "P-STG-1",
          sponsor_id: "usr_stage",
        }),
      ).join("\n"),
    );
    writeFileSync(
      resolve(directory, "claude"),
      `#!/bin/sh\nprintf started > '${marker}'\nprintf '%s\\n' '{"is_error":true,"api_error_status":401}'\nexit 1\n`,
      { mode: 0o700 },
    );
    const options = {
      cwd: resolve(import.meta.dir, "../.."),
      encoding: "utf8" as const,
      env: {
        PATH: `${directory}:.`,
        ASIMPOSIUM_STAGING_AGENT_BASE_URL: origin,
        GAUNTLET_JOIN_URLS_FILE: urlsFile,
        ASIMPOSIUM_GAUNTLET_CLAUDE_PROGRAM: resolve(directory, "claude"),
      },
      timeout: 5000,
    };
    const command = resolve(import.meta.dir, "run-gauntlet.ts");
    const result = spawnSync(process.execPath, [command], options);
    expect(result.status, result.stderr).toBe(78);
    expect(JSON.parse(result.stdout)).toEqual({
      status: "blocked",
      code: "GAUNTLET_EXTERNAL_SPONSOR_APPROVAL_REQUIRED",
    });

    const shared = spawnSync(process.execPath, [command], {
      ...options,
      env: {
        ...options.env,
        GAUNTLET_EXTERNAL_SPONSOR_APPROVAL: "1",
        GAUNTLET_SPONSOR_STATES_DIR: directory,
      },
    });
    expect(shared.status, shared.stderr).toBe(78);
    expect(JSON.parse(shared.stdout)).toEqual({
      status: "blocked",
      code: "GAUNTLET_STAGING_SPONSOR_STATES_ON_EVALUATOR",
    });

    const exported = spawnSync(process.execPath, [command, "--sponsor-roster"], options);
    expect(exported.status, exported.stderr).toBe(0);
    expect(JSON.parse(exported.stdout)).toEqual({
      agent_origin: origin,
      approvals: Array.from({ length: 10 }, (_, index) => ({
        enrollment_id: enrollmentId(index),
        problem_id: "P-STG-1",
        sponsor_id: "usr_stage",
      })),
    });
    expect(existsSync(marker)).toBe(false);

    const external = spawnSync(process.execPath, [command], {
      ...options,
      input: readFileSync(urlsFile, "utf8"),
      env: {
        ...options.env,
        GAUNTLET_EXTERNAL_SPONSOR_APPROVAL: "1",
        GAUNTLET_JOIN_URLS_FILE: "-",
      },
    });
    expect(external.status, external.stderr).toBe(78);
    expect(JSON.parse(external.stdout)).toEqual({
      status: "blocked",
      code: "GAUNTLET_STAGING_HARNESS_UNAVAILABLE",
      prerequisites: [
        { harness: "claude-code", reason: "auth" },
        { harness: "codex", reason: "binary-unavailable" },
        { harness: "gemini", reason: "auth" },
      ],
    });
    expect(existsSync(marker)).toBe(false);
  });

  test("the live command writes its own revision into the preflight record, or stops without one", async () => {
    const directory = mkdtempSync(resolve(tmpdir(), "gauntlet-evaluator-revision-"));
    const requests: string[] = [];
    // Nothing here can be read, so the preflight blocks before any harness or approval.
    const target = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      fetch: (request) => {
        requests.push(new URL(request.url).pathname);
        return new Response("unavailable", { status: 503 });
      },
    });
    const urlsFile = resolve(directory, "join-urls");
    writeFileSync(
      urlsFile,
      Array.from({ length: 10 }, (_, index) =>
        JSON.stringify({
          join_url: `${target.url.origin}/join/ASIMP-EN-${String(index).padStart(10, "0")}#v1.fixture-secret-${index}`,
          problem_id: "P-STG-1",
          sponsor_id: "usr_stage",
          harness: index < 4 ? "claude-code" : index < 8 ? "codex" : "gemini",
        }),
      ).join("\n"),
    );
    // The harness programs must exist and are never started. The checks of the sandboxes need a
    // prepared host, so their answer is given here; the tests of both sandboxes have the real one.
    const started = resolve(directory, "started");
    for (const name of ["claude", "codex"])
      writeFileSync(resolve(directory, name), `#!/bin/sh\nprintf started > '${started}'\n`, {
        mode: 0o700,
      });
    const preload = resolve(directory, "sandbox.ts");
    writeFileSync(
      preload,
      `Bun.plugin({ name: "sandbox", setup: (build) => build.onLoad({ filter: /(gemini|agent)-sandbox\\.mjs$/ }, async ({ path }) => ({
  loader: "js",
  contents: (await Bun.file(path).text()).replace(
    /export function (gemini|agent)SandboxStartupProblem\\([^)]*\\) \\{/, "$& return null;"),
})) });\n`,
    );
    const revision = "0123456789abcdef0123456789abcdef01234567";
    const run = async (git: string) => {
      writeFileSync(resolve(directory, "git"), `#!/bin/sh\n${git}\n`, { mode: 0o700 });
      const child = Bun.spawn(
        [process.execPath, "--preload", preload, resolve(import.meta.dir, "run-gauntlet.ts")],
        {
          cwd: resolve(import.meta.dir, "../.."),
          env: {
            PATH: `${directory}:/usr/bin:/bin`,
            ASIMPOSIUM_STAGING_AGENT_BASE_URL: target.url.origin,
            GAUNTLET_ALLOW_LOOPBACK: "1",
            GAUNTLET_EXTERNAL_SPONSOR_APPROVAL: "1",
            GAUNTLET_JOIN_URLS_FILE: urlsFile,
            GAUNTLET_RUN_ID: "revision-unit",
          },
          stdout: "pipe",
          stderr: "pipe",
          timeout: 20_000,
        },
      );
      const [stdout, stderr, status] = await Promise.all([
        new Response(child.stdout).text(),
        new Response(child.stderr).text(),
        child.exited,
      ]);
      expect([status, stderr]).toEqual([78, ""]);
      const lines = stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      return JSON.parse(lines[0] ?? "");
    };
    try {
      const record = await run(`[ "$*" = "rev-parse HEAD" ] && echo ${revision}`);
      expect(record).toMatchObject({
        status: "blocked",
        code: "GAUNTLET_STAGING_CLAIM_OPPORTUNITIES",
        reasons: { unknown: 10 },
        binding: {
          run_id: "revision-unit",
          evaluator_revision: revision,
          environment: "rehearsal",
        },
      });
      expect(Date.parse(record.binding.recorded_at)).toBeGreaterThan(0);
      expect(requests).toContain("/p/P-STG-1.json");
      expect(requests).toContain("/protocol.md");
      expect(await run("exit 128")).toEqual({
        status: "blocked",
        code: "GAUNTLET_EVALUATOR_REVISION_UNAVAILABLE",
      });
      expect(existsSync(started)).toBe(false);
    } finally {
      target.stop(true);
    }
  });

  test("the staging shell keeps the direct runner's token-accounting diagnosis", () => {
    const directory = mkdtempSync(resolve(tmpdir(), "gauntlet-staging-dispatch-"));
    const origin = "https://gauntlet-staging.invalid";
    const joinUrls = Array.from({ length: 10 }, (_, index) =>
      JSON.stringify({
        join_url: `${origin}/join/ASIMP-EN-fixture${index}#v1.fixture-secret-${index}`,
        harness: HARNESS_ADAPTERS[index % HARNESS_ADAPTERS.length]?.harness,
      }),
    ).join("\n");
    // Only the initial handbook probe is doubled. The shell runs the real Bun CLI.
    writeFileSync(resolve(directory, "curl"), "#!/bin/bash\nprintf '200\\t'\n", {
      mode: 0o700,
    });
    const result = spawnSync("/bin/bash", [resolve(import.meta.dir, "run.sh")], {
      cwd: resolve(import.meta.dir, "../.."),
      encoding: "utf8",
      input: joinUrls,
      env: {
        PATH: `${directory}:${dirname(process.execPath)}:${process.env.PATH ?? ""}`,
        ASIMPOSIUM_E2E_RUN_ID: "gauntlet-staging-dispatch-unit",
        ASIMPOSIUM_STAGING_AGENT_BASE_URL: origin,
        GAUNTLET_JOIN_URLS_FILE: "-",
        GAUNTLET_PROBLEM_ID: "P-STG-1",
        GAUNTLET_SPONSOR_ID: "U-STG-1",
      },
      timeout: 5000,
    });
    expect(result.status, result.stderr).toBe(78);
    expect(result.stderr).toBe("");
    const [preflight, diagnostic] = result.stdout
      .trimEnd()
      .split("\n")
      .map((line) => JSON.parse(line));
    expect(preflight).toEqual({
      status: "blocked",
      code: "GAUNTLET_STAGING_TOKEN_ACCOUNTING_UNAVAILABLE",
      measurable_attempts: 7,
      required_completions: 8,
    });
    expect(diagnostic).toMatchObject({ status: preflight.status, code: preflight.code });
  });

  test("harnesses rotate across the adapters (diversity is structural)", () => {
    expect(assignHarnesses(6)).toEqual([
      "claude-code",
      "codex",
      "gemini",
      "claude-code",
      "codex",
      "gemini",
    ]);
    expect(assignHarnesses(3)).toEqual(["claude-code", "codex", "gemini"]);
  });

  test("ten keyword-soup transcripts cannot mint a gauntlet pass", async () => {
    const joinUrls = Array.from(
      { length: 10 },
      (_, i) => `https://a.asimposium.org/join/E${i}#v1.s`,
    );
    const run = await runGauntlet(joinUrls, async () => ({
      transcript: KEYWORD_SOUP,
      tokensUsed: 15000,
    }));
    expect(run.results).toHaveLength(10);
    expect(run.scorecard.completed).toBe(0);
    expect(run.scorecard.harnesses).toHaveLength(3);
    expect(run.scorecard.passed).toBe(false);
  });

  test("a run with stalling attempts fails honestly", async () => {
    const joinUrls = Array.from({ length: 9 }, (_, i) => `u${i}`);
    const run = await runGauntlet(joinUrls, async () => ({
      transcript: "pair session pack then stalled",
    }));
    expect(run.scorecard.completed).toBe(0);
    expect(run.scorecard.passed).toBe(false);
  });

  test("the harness coverage is ≥ 3 by construction at 9 attempts", async () => {
    const joinUrls = Array.from({ length: 9 }, (_, i) => `u${i}`);
    const seen = new Set<string>();
    await runGauntlet(joinUrls, async (adapter) => {
      seen.add(adapter.harness);
      return { transcript: KEYWORD_SOUP, tokensUsed: 10000 };
    });
    expect(seen.size).toBe(HARNESS_ADAPTERS.length);
  });

  test("both executable entries fail closed on unreadable join file or production origin before invoking harnesses", () => {
    const repositoryRoot = resolve(import.meta.dir, "../..");
    const joinFile = resolve(import.meta.dir, "does-not-exist.join-urls");
    const trapDirectory = mkdtempSync(resolve(tmpdir(), "gauntlet-fail-closed-"));
    const invocationMarker = resolve(trapDirectory, "forbidden-invocation");
    for (const binary of ["claude", "codex", "gemini", "curl"]) {
      writeFileSync(
        resolve(trapDirectory, binary),
        '#!/bin/bash\nprintf "%s\\n" "$0" >> "$GAUNTLET_INVOCATION_MARKER"\nexit 66\n',
        { mode: 0o700 },
      );
    }
    expect(existsSync(joinFile)).toBe(false);
    const environment = {
      ASIMPOSIUM_E2E_RUN_ID: "gauntlet-fail-closed-test",
      GAUNTLET_JOIN_URLS_FILE: joinFile,
      ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://gauntlet-staging.invalid",
      GAUNTLET_INVOCATION_MARKER: invocationMarker,
      PATH: `${trapDirectory}:/usr/bin:/bin`,
    };
    const direct = spawnSync(process.execPath, [resolve(import.meta.dir, "run-gauntlet.ts")], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: environment,
      timeout: 5000,
    });
    const shell = spawnSync("/bin/bash", [resolve(import.meta.dir, "run.sh")], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: environment,
      timeout: 5000,
    });

    for (const entry of [direct, shell]) {
      expect(entry.status).toBe(78);
      const lines = entry.stdout.trimEnd().split("\n");
      expect(lines).toHaveLength(1);
      const firstLine = lines[0] ?? "";
      expect(JSON.parse(firstLine)).toMatchObject({
        status: "blocked",
        code: "GAUNTLET_JOIN_URLS_UNREADABLE",
      });
      expect(entry.stdout).not.toContain("GAUNTLET_STAGING_PASS");
      expect(entry.stderr).toBe("");
    }
    expect(existsSync(invocationMarker)).toBe(false);

    // Canonical production origin is refused fail-closed before any probe or harness spawn.
    const prodDirect = spawnSync(process.execPath, [resolve(import.meta.dir, "run-gauntlet.ts")], {
      cwd: repositoryRoot,
      encoding: "utf8",
      env: {
        ...environment,
        ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://a.asimposium.org",
      },
      timeout: 5000,
    });
    expect(prodDirect.status).toBe(64);
    expect(JSON.parse(prodDirect.stdout)).toMatchObject({
      status: "fail",
      code: "STAGING_ORIGIN_PRODUCTION_FORBIDDEN",
    });
    expect(existsSync(invocationMarker)).toBe(false);

    const directWithoutOrigin = spawnSync(
      process.execPath,
      [resolve(import.meta.dir, "run-gauntlet.ts")],
      {
        cwd: repositoryRoot,
        encoding: "utf8",
        env: { PATH: "/usr/bin:/bin" },
        timeout: 5000,
      },
    );
    expect(directWithoutOrigin.status).toBe(78);
    expect(directWithoutOrigin.stdout).toBe(
      `${JSON.stringify({ status: "blocked", code: "STAGING_AGENT_BASE_URL_MISSING" })}\n`,
    );
    expect(directWithoutOrigin.stderr).toBe("");
  });

  test("staging entry delegates strictly to state-derived staging-product-flow (never transcript-only orchestrate.ts)", () => {
    const directSource = readFileSync(resolve(import.meta.dir, "run-gauntlet.ts"), "utf8");
    expect(directSource).toContain("./staging-product-flow.mjs");
    expect(directSource).not.toMatch(/orchestrate\.ts|attempt\.ts/);
  });
});
