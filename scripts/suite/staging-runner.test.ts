import { afterAll, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const RUNNER = join(REPO_ROOT, "e2e/lib/staging-runner.mjs");
const VALID_TOKEN =
  "asimp_ag_01ARZ3NDEKTSV4RRFFQ69G5FAV_AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA";

let serverMode: "valid" | "fake-html" | "fake-empty-json" | "prod-env" = "valid";
const CAPS_BODY = JSON.stringify({
  schema_version: "1",
  version: "0.2.0-draft",
  environment: "staging",
});
const server = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req) {
    const url = new URL(req.url);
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
      if (serverMode === "prod-env") {
        return Response.json({ schema_version: "1", version: "0.2.0", environment: "production" });
      }
      return new Response(CAPS_BODY, {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    if (url.pathname === "/cursor") return new Response("42\n", { status: 200 });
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

    serverMode = "prod-env";
    const rProd = await runCli(baseArgs, baseEnv, `${VALID_TOKEN}\n`);
    expect(rProd.exitCode).toBe(1);
    expect(JSON.parse(rProd.stdout.trim()).code).toBe("STAGING_ORIGIN_REPORTS_PRODUCTION");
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
    expect(res.exitCode).toBe(0);
    expect(res.stdout).not.toContain(VALID_TOKEN);
    expect(res.stdout).not.toContain("http://");
    const rec = JSON.parse(res.stdout.trim()) as {
      status: string;
      capabilities_sha256: string;
      checks_passed: string[];
      does_not_prove: string[];
    };
    expect(rec.status).toBe("pass");
    expect(rec.capabilities_sha256).toBe(createHash("sha256").update(CAPS_BODY).digest("hex"));
    expect(rec.checks_passed).toEqual([
      "capabilities",
      "cursor",
      "hello",
      "anon_hello_401",
      "cookie_rejected",
    ]);
    expect(rec.does_not_prove.length).toBeGreaterThanOrEqual(1);
  });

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
