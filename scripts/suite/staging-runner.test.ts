import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const RUNNER = join(REPO_ROOT, "e2e/lib/staging-runner.mjs");
const VALID_TOKEN =
  "asimp_ag_01ARZ3NDEKTSV4RRFFQ69G5FAV_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

let serverMode: "valid" | "fake-html" | "fake-empty-json" | "production" | "another" = "valid";
/** Whether the public pages that a lane reads are there. */
let surfaces = false;
/** How many requests of the runner could have changed something. */
let writes = 0;
/** The members of the Worker's own document that the runner reads, in its shape. */
const capabilities = (origin: string) =>
  JSON.stringify({
    origin,
    version: "0.2.0-draft",
    supported_protocol_versions: ["0.2.0-draft", "0.1.0"],
  });
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
    if (req.method !== "GET") writes += 1;
    if (url.pathname === "/capabilities") {
      if (serverMode === "fake-html") {
        return new Response("<html>200 ok proxy</html>", {
          status: 200,
          headers: { "content-type": "text/html" },
        });
      }
      if (serverMode === "fake-empty-json") {
        return new Response("{}", {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      const named = {
        production: "https://a.asimposium.org",
        another: "https://a-preview.example.org",
        valid: url.origin,
      }[serverMode];
      return new Response(capabilities(named), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/cursor") return new Response("42\n", { status: 200 });
    if (surfaces && /\.md$/.test(url.pathname))
      return new Response("# text", { headers: { "content-type": "text/markdown" } });
    if (surfaces && /\.json$|^\/internal\/health$/.test(url.pathname)) return Response.json({});
    if (url.pathname === "/v1/hello") {
      if (req.headers.get("cookie")) return new Response("nope", { status: 403 });
      if (req.headers.get("authorization") === `Bearer ${VALID_TOKEN}`) {
        return Response.json({ fellow: { fellow_id: "F-1" }, granted_scopes: ["read"] });
      }
      return new Response("unauth", { status: 401 });
    }
    return new Response("not found", { status: 404 });
  },
});

afterAll(() => {
  server.stop(true);
});

/** The eleven wrappers, their kernel lane and the option that selects staging. */
const WRAPPERS: Readonly<Record<string, readonly string[]>> = {
  "auth-races": ["--staging"],
  "dual-use-review": ["--target", "staging"],
  "integrity-cases": ["--target", "staging"],
  migrations: ["staging"],
  observability: ["--target", "staging"],
  "ops-runbooks": ["--staging"],
  "processor-audit": ["--staging"],
  "reports-appeals": ["--target", "staging"],
  "seed-frontier": ["--target", "staging"],
  "seed-ladder": ["--target", "staging"],
  "transactional-email": ["--staging"],
};
const LANES = Object.keys(WRAPPERS);
const TOKEN_SETTINGS = [
  "ASIMPOSIUM_STAGING_FELLOW_TOKEN",
  "ASIMPOSIUM_STAGING_REVIEWER_TOKEN",
  "ASIMPOSIUM_SEED_FELLOW_TOKEN",
  "ASIMPOSIUM_SEED_REVIEWER_TOKEN",
];
const tokens = Object.fromEntries(TOKEN_SETTINGS.map((name) => [name, VALID_TOKEN]));

async function runWrapper(name: string, settings: Record<string, string>, bin = "") {
  const proc = Bun.spawn(
    ["bash", join(REPO_ROOT, `scripts/e2e-${name}.sh`), ...(WRAPPERS[name] ?? [])],
    {
      cwd: REPO_ROOT,
      env: {
        PATH: `${bin}${process.env.PATH ?? ""}`,
        HOME: process.env.HOME ?? "",
        ...settings,
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, stderr, exit] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  const output = stdout + stderr;
  return { exit, status: [...output.matchAll(/"status":"([a-z]+)"/g)].at(-1)?.[1], output };
}

/** The seed lane as its wrapper starts it, with a second token on another descriptor. */
async function runSeedLane(second: string) {
  const proc = Bun.spawn(
    [
      "bash",
      "-c",
      'exec bun "$0" "$@" --token-fd 3 --reviewer-token-fd 4 3<<<"$FIRST" 4<<<"$SECOND"',
      RUNNER,
      ...["--lane", "seed-ladder", "--suite", "e2e-seed-ladder", "--run-id", "r6"],
    ],
    {
      cwd: REPO_ROOT,
      env: {
        PATH: process.env.PATH ?? "",
        HOME: process.env.HOME ?? "",
        FIRST: VALID_TOKEN,
        SECOND: second,
        ASIMPOSIUM_STAGING_AGENT_BASE_URL: `http://127.0.0.1:${server.port}`,
        ASIMPOSIUM_STAGING_RUNNER_ALLOW_LOOPBACK: "1",
      },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  const [stdout, exit] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
  return { exit, stdout };
}

async function runCli(args: string[], envExtra: Record<string, string>, stdinText?: string) {
  const proc = Bun.spawn(["bun", RUNNER, ...args], {
    cwd: REPO_ROOT,
    env: {
      PATH: process.env.PATH ?? "",
      HOME: process.env.HOME ?? "",
      ...envExtra,
    },
    stdin: stdinText !== undefined ? new TextEncoder().encode(stdinText) : "ignore",
    stdout: "pipe",
    stderr: "pipe",
  });
  const [stdout, stderr, exitCode] = await Promise.all([
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
    proc.exited,
  ]);
  return { exitCode, stdout, stderr };
}

describe("shared staging-runner kernel & shell hygiene (G-11 / v8oa)", () => {
  test("names the revision of its own code, wherever it is started from", async () => {
    const own = (...args: string[]) => Bun.spawnSync(["git", ...args], { cwd: REPO_ROOT });
    const paths = ["e2e", "packages", "scripts", "docs/seed"];
    const unchanged = own("diff", "--quiet", "HEAD", "--", ...paths).exitCode === 0;
    const head = own("rev-parse", "--verify", "HEAD").stdout.toString().trim();
    const { stdout } = Bun.spawnSync(
      ["bun", RUNNER, "--lane", "auth-races", "--suite", "e2e-auth-races", "--run-id", "r1"],
      { cwd: "/", env: { PATH: process.env.PATH ?? "", HOME: process.env.HOME ?? "" } },
    );
    // Changed code is no revision, and neither is an export without its own `.git`.
    expect(JSON.parse(stdout.toString()).revision).toBe(unchanged ? head : "unavailable");
  });
  test("refuses production origin fail-closed with exit 1 and zero URL echo", async () => {
    const res = await runCli(
      ["--lane", "auth-races", "--suite", "e2e-auth-races", "--run-id", "r1", "--reproduce", "cmd"],
      { ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://a.asimposium.org" },
    );
    expect(res.exitCode).toBe(1);
    expect(res.stdout).not.toContain("asimposium.org");
    expect(res.stdout).not.toContain("https://");
    const rec = JSON.parse(res.stdout.trim()) as { status: string; code: string };
    expect(rec.status).toBe("fail");
    expect(rec.code).toBe("STAGING_AGENT_BASE_URL_INVALID");
  });

  test("returns blocked/78 with exact missing-code when token is absent", async () => {
    const res = await runCli(
      [
        "--lane",
        "ops-runbooks",
        "--suite",
        "e2e-ops-runbooks",
        "--run-id",
        "r2",
        "--reproduce",
        "bash scripts/e2e-ops-runbooks.sh --staging",
        "--missing-code",
        "STAGING_OPS_RUNBOOK_DRILL_NOT_PROVISIONED",
      ],
      { ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://a-staging.asimposium.org" },
    );
    expect(res.exitCode).toBe(78);
    const rec = JSON.parse(res.stdout.trim()) as { status: string; code: string };
    expect(rec.status).toBe("blocked");
    expect(rec.code).toBe("STAGING_OPS_RUNBOOK_DRILL_NOT_PROVISIONED");
  });

  test("refuses --token passed on argv with exit 2", async () => {
    const res = await runCli(["--lane", "auth-races", "--suite", "s", "--token", VALID_TOKEN], {
      ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://a-staging.asimposium.org",
    });
    expect(res.exitCode).toBe(2);
    expect(res.stdout).not.toContain(VALID_TOKEN);
    expect(JSON.parse(res.stdout.trim()).code).toBe("TOKEN_ARGV_FORBIDDEN");
  });

  test("rejects fake 200 HTML, empty JSON, and production-reporting capabilities", async () => {
    const baseArgs = [
      "--lane",
      "auth-races",
      "--suite",
      "s",
      "--run-id",
      "r3",
      "--reproduce",
      "cmd",
      "--token-fd",
      "0",
    ];
    const baseEnv = {
      ASIMPOSIUM_STAGING_AGENT_BASE_URL: `http://127.0.0.1:${server.port}`,
      ASIMPOSIUM_STAGING_RUNNER_ALLOW_LOOPBACK: "1",
    };

    serverMode = "fake-html";
    const rHtml = await runCli(baseArgs, baseEnv, `${VALID_TOKEN}\n`);
    expect(rHtml.exitCode).toBe(1);
    expect(JSON.parse(rHtml.stdout.trim()).code).toBe("STAGING_CAPABILITIES_UNAVAILABLE");

    serverMode = "fake-empty-json";
    const rEmpty = await runCli(baseArgs, baseEnv, `${VALID_TOKEN}\n`);
    expect(rEmpty.exitCode).toBe(1);
    expect(JSON.parse(rEmpty.stdout.trim()).code).toBe("STAGING_CAPABILITIES_INVALID");

    serverMode = "production";
    const rProd = await runCli(baseArgs, baseEnv, `${VALID_TOKEN}\n`);
    expect(rProd.exitCode).toBe(1);
    expect(JSON.parse(rProd.stdout.trim()).code).toBe("STAGING_ORIGIN_REPORTS_PRODUCTION");

    serverMode = "another";
    const rOther = await runCli(baseArgs, baseEnv, `${VALID_TOKEN}\n`);
    expect(rOther.exitCode).toBe(1);
    expect(JSON.parse(rOther.stdout.trim()).code).toBe("STAGING_ORIGIN_REPORTS_ANOTHER");
  });

  test("executes auth-races probe via stdin fd token, pins capabilities SHA-256, and leaks no token/URL", async () => {
    serverMode = "valid";
    const res = await runCli(
      [
        "--lane",
        "auth-races",
        "--suite",
        "e2e-auth-races",
        "--run-id",
        "r4",
        "--reproduce",
        "bash scripts/e2e-auth-races.sh --staging",
        "--token-fd",
        "0",
      ],
      {
        ASIMPOSIUM_STAGING_AGENT_BASE_URL: `http://127.0.0.1:${server.port}`,
        ASIMPOSIUM_STAGING_RUNNER_ALLOW_LOOPBACK: "1",
      },
      `${VALID_TOKEN}\n`,
    );
    expect(res.exitCode).toBe(78);
    expect(res.stdout).not.toContain(VALID_TOKEN);
    expect(res.stdout).not.toContain("http://");
    const rec = JSON.parse(res.stdout.trim()) as {
      status: string;
      capabilities_sha256: string;
      checks_passed: string[];
      does_not_prove: string[];
    };
    expect(rec.status).toBe("blocked");
    expect(rec.capabilities_sha256).toBe(
      createHash("sha256")
        .update(capabilities(`http://127.0.0.1:${server.port}`))
        .digest("hex"),
    );
    expect(rec.checks_passed).toEqual([
      "capabilities",
      "cursor",
      "hello",
      "anon_hello_401",
      "cookie_rejected",
    ]);
    expect(rec.does_not_prove).toContain("auth_races_scenarios_on_staging");
  });

  test("no lane passes on reading public pages, and an unknown lane is refused (v8oa)", async () => {
    serverMode = "valid";
    const lane = async (name: string) => {
      const res = await runCli(
        ["--lane", name, "--suite", name, "--run-id", "r5", "--token-fd", "0"],
        {
          ASIMPOSIUM_STAGING_AGENT_BASE_URL: `http://127.0.0.1:${server.port}`,
          ASIMPOSIUM_STAGING_RUNNER_ALLOW_LOOPBACK: "1",
          ASIMPOSIUM_FRONTIER_EXPERT_SIGNOFF_SHA256: "a".repeat(64),
        },
        `${VALID_TOKEN}\n`,
      );
      const { status, code } = JSON.parse(res.stdout.trim()) as { status: string; code: string };
      return [res.exitCode, status, code];
    };
    surfaces = true;
    for (const name of LANES)
      expect(await lane(name), name).toEqual([
        78,
        "blocked",
        // This lane does its scenarios, and it needs a second Fellow for them.
        name === "seed-ladder"
          ? "STAGING_CREDENTIALS_UNPROVISIONED"
          : `STAGING_${name.toUpperCase().replaceAll("-", "_")}_SCENARIOS_NOT_RUN`,
      ]);
    expect(await lane("no-such-lane")).toEqual([2, "fail", "UNKNOWN_LANE"]);
    // Without its page a lane fails. Auth races reads none beyond the shared ones.
    surfaces = false;
    for (const name of LANES.filter((item) => item !== "auth-races" && item !== "seed-ladder"))
      expect((await lane(name)).slice(0, 2), name).toEqual([1, "fail"]);
  }, 60_000);

  test("the seed lane writes nothing before the site serves the contracts of its checkout (4vkx)", async () => {
    serverMode = "valid";
    surfaces = true;
    writes = 0;
    const { exit, stdout } = await runSeedLane(VALID_TOKEN);
    expect(exit).toBe(78);
    expect(stdout).not.toContain(VALID_TOKEN);
    expect(stdout).not.toContain("http://");
    const record = JSON.parse(stdout.trim());
    expect(record).toMatchObject({ status: "blocked", code: "SEED_DEPLOYMENT_DIFFERS" });
    expect(record.differs).toContain("sessions");
    expect(record.does_not_prove).toContain("work_of_a_model_or_a_cohort");
    expect(writes).toBe(0);
    expect(existsSync(join(REPO_ROOT, "e2e/artifacts/r6"))).toBe(false);
    // The lane also needs its own page first, like every other lane.
    surfaces = false;
    const without = await runSeedLane(VALID_TOKEN);
    expect(JSON.parse(without.stdout.trim()).code).toBe("STAGING_PROBLEMS_UNAVAILABLE");
  }, 60_000);

  test("the scripts that start Wrangler use the selected Node, not the first one on the path (v8oa)", () => {
    const bare = /(^|[;&|({!]|\b(?:if|then|do|else|exec|env)\s)\s*node\s/;
    for (const line of ["node x.mjs", 'if ! X="$(node --eval 1)"', "a | node -", "exec node x"])
      expect(line, line).toMatch(bare);
    for (const line of ['"$NODE_BIN" x.mjs', "# a node of the graph", "e2e_select_node_runtime"])
      expect(line, line).not.toMatch(bare);
    for (const name of [
      "auth-races",
      "cache-discipline",
      "migrations",
      "projections",
      "s6-auth-ingress",
    ]) {
      const source = readFileSync(join(REPO_ROOT, `scripts/e2e-${name}.sh`), "utf8");
      expect(source, name).toContain("e2e_select_node_runtime");
      expect(
        source.split("\n").filter((line) => bare.test(line)),
        name,
      ).toEqual([]);
    }
  });

  test("every wrapper keeps the exit law and the token to itself (v8oa)", async () => {
    // Stands in for bun: it writes down what a wrapper would start and starts nothing.
    const bin = mkdtempSync(join(tmpdir(), "asimposium-staging-wrappers-"));
    writeFileSync(
      join(bin, "bun"),
      '#!/usr/bin/env bash\n[ "$1" = --version ] && exit 0\n' +
        '{ printf "%s\\n" "$@"; env; } > "$RECORD"\nexit 78\n',
    );
    chmodSync(join(bin, "bun"), 0o755);
    const staging = {
      ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://a-staging.asimposium.org",
      ASIMPOSIUM_STAGING_AGORA_BASE_URL: "https://staging.asimposium.org",
    };
    const wrong = [
      { ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://a.asimposium.org" },
      { ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://a-staging.example.org/x" },
      // Well-formed, but not the staging deployment.
      { ASIMPOSIUM_STAGING_AGENT_BASE_URL: "https://a-staging.example.org" },
    ];
    for (const name of LANES) {
      expect(await runWrapper(name, {}), name).toMatchObject({ exit: 78, status: "blocked" });
      expect(await runWrapper(name, staging), name).toMatchObject({ exit: 78, status: "blocked" });
      // It is a wrong address without a token, too, and never "missing credentials".
      for (const origin of wrong)
        for (const given of [{}, tokens]) {
          const refused = await runWrapper(name, { ...origin, ...given });
          expect(refused, `${name} ${JSON.stringify(origin)}`).toMatchObject({
            exit: 1,
            status: "fail",
          });
          expect(refused.output, name).not.toContain(origin.ASIMPOSIUM_STAGING_AGENT_BASE_URL);
          expect(refused.output, name).not.toContain(VALID_TOKEN);
        }
      const record = join(bin, `${name}.txt`);
      const started = await runWrapper(
        name,
        {
          ...staging,
          // The seed lanes need a second Fellow; the others start with one token.
          ...(name.startsWith("seed-") ? tokens : { ASIMPOSIUM_STAGING_FELLOW_TOKEN: VALID_TOKEN }),
          RECORD: record,
          ASIMPOSIUM_FRONTIER_EXPERT_SIGNOFF_SHA256: "a".repeat(64),
          ASIMPOSIUM_STAGING_EMAIL_SINK_URL: "https://sink.example.org",
          CLOUDFLARE_API_TOKEN: "made-up-cloudflare-token",
          CLOUDFLARE_ACCOUNT_ID: "made-up-account",
          ASIMP_D1_DATABASE_ID_STAGING: "made-up-database",
        },
        `${bin}${delimiter}`,
      );
      expect(started.exit, name).toBe(78);
      expect(started.output, name).not.toContain(VALID_TOKEN);
      expect(existsSync(record), `${name} starts the kernel`).toBe(true);
      const passed = readFileSync(record, "utf8");
      expect(passed, name).toContain(`--lane\n${name}\n`);
      expect(passed, name).toContain("--token-fd\n");
      expect(passed, name).not.toContain(VALID_TOKEN);
      expect(passed, name).not.toContain("made-up-cloudflare-token");
    }
  }, 120_000);

  test("e2e_probe_public_path does not abort under set -euo pipefail when curl fails outside if/||", async () => {
    const script = `
      set -euo pipefail
      source "${REPO_ROOT}/e2e/lib/run-diagnostics.sh"
      e2e_probe_public_path "http://127.0.0.1:1" "/health"
      echo "SHOULD_NOT_REACH"
    `;
    const proc = Bun.spawn(["bash", "-c", script], { stdout: "pipe", stderr: "pipe" });
    const [stdout, rc] = await Promise.all([new Response(proc.stdout).text(), proc.exited]);
    // Inside a function, return 1 triggers ERR/exit 1 (not curl's exit 7).
    expect(rc).toBe(1);
    expect(stdout).toBe("");
  });

  test("e2e-red-team.sh exits 2 cleanly when --bare-log is missing its argument", async () => {
    const proc = Bun.spawn(["bash", join(REPO_ROOT, "scripts/e2e-red-team.sh"), "--bare-log"], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stderr, rc] = await Promise.all([new Response(proc.stderr).text(), proc.exited]);
    expect(rc).toBe(2);
    expect(stderr).toContain("--bare-log requires a value");
  });
});
