import { describe, expect, test } from "bun:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  agentSandboxLaunch,
  agentSandboxStartupProblem,
  BWRAP,
  SANDBOX_ENTERED,
} from "./agent-sandbox.mjs";
import { runHarnessAgent } from "./harness-agent.mjs";

const HOUR = 3_600_000;
const RUN = 15 * 60_000;
const jwt = (expiresAt: number) =>
  `h.${Buffer.from(JSON.stringify({ exp: Math.floor(expiresAt / 1000) })).toString("base64url")}.s`;

/** A home folder with both logins. Every value is made up. */
function home(expiresAt = Date.now() + 8 * HOUR) {
  const root = mkdtempSync(join(tmpdir(), "asimp-agent-boundary-"));
  const write = (path: string, value: unknown) => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), JSON.stringify(value), { mode: 0o600 });
  };
  write(".claude/.credentials.json", {
    claudeAiOauth: {
      accessToken: "synthetic-claude-access",
      refreshToken: "synthetic-claude-renewal",
      refreshTokenExpiresAt: expiresAt + HOUR,
      expiresAt,
      scopes: ["user:inference"],
    },
    mcpOAuth: { other: { accessToken: "synthetic-other-service" } },
  });
  write(".codex/auth.json", {
    OPENAI_API_KEY: null,
    tokens: {
      access_token: jwt(expiresAt),
      refresh_token: "synthetic-codex-renewal",
      account_id: "synthetic-account",
    },
  });
  return root;
}
/** The running Bun is a native program that takes a script as an argument. */
const programs = {
  ASIMPOSIUM_GAUNTLET_CLAUDE_PROGRAM: process.execPath,
  ASIMPOSIUM_GAUNTLET_CODEX_PROGRAM: process.execPath,
};

describe("what a launch needs before anything starts (unit only)", () => {
  test.each([["claude-code"], ["codex"]] as const)(
    "%s: no program, no login, or one that ends during the run",
    (harness) => {
      const HOME = home();
      expect(agentSandboxLaunch(harness, [], { HOME, PATH: "/nonexistent" })).toEqual({
        unavailable: "binary-unavailable",
      });
      expect(agentSandboxLaunch(harness, [], { ...programs, HOME: "/nonexistent" })).toEqual({
        unavailable: "auth",
      });
      const short = { ...programs, HOME: home(Date.now() + RUN + 5 * 60_000) };
      expect(agentSandboxLaunch(harness, [], short, RUN)).toEqual({ unavailable: "auth" });
      expect(agentSandboxStartupProblem(harness, short, RUN)).toBe("auth");
    },
  );

  test("a wrapper script on the PATH is passed over for the native program behind it", () => {
    const root = home();
    const wrappers = join(root, "wrappers");
    const native = join(root, "native");
    for (const folder of [wrappers, native]) mkdirSync(folder);
    writeFileSync(join(wrappers, "claude"), "#!/bin/sh\nexit 0\n", { mode: 0o700 });
    symlinkSync(process.execPath, join(native, "claude"));
    const only = { HOME: root, PATH: wrappers };
    expect(agentSandboxLaunch("claude-code", [], only)).toEqual({
      unavailable: "binary-unavailable",
    });
    const launch = agentSandboxLaunch("claude-code", [], {
      HOME: root,
      PATH: `${wrappers}:${native}`,
    });
    // Without Bubblewrap the answer names that, and not a missing program.
    if (launch.unavailable) expect(launch.unavailable).toBe("privacy-prerequisite");
    else expect(launch.argv.join(" ")).toContain(`--ro-bind ${process.execPath} `);
  });
});

/** What the program finds inside. It prints facts, and no value of a credential. */
const LOOK = `
const fs = require("node:fs");
const [login, url, outside, ...planted] = process.argv.slice(process.argv.indexOf("facts") + 1);
const stored = JSON.parse(fs.readFileSync(process.env.HOME + "/" + login, "utf8"));
const text = JSON.stringify(stored);
const refused = (path) => {
  try { fs.writeFileSync(path, "x", { flag: "wx" }); return false; } catch { return true; }
};
const scratch = [process.cwd(), process.env.HOME, process.env.TMPDIR, "/tmp"];
const marks = scratch.map((path) => path + "/mark");
const fresh = marks.every((path) => !fs.existsSync(path));
for (const path of marks.slice(0, 3)) fs.writeFileSync(path, "x");
const running = fs.readdirSync("/proc").filter((name) => /^[0-9]+$/.test(name));
const response = await fetch(url);
console.log(JSON.stringify({
  root: fs.readdirSync("/").sort(),
  plantedVisible: planted.filter((path) => fs.existsSync(path)).length,
  outsideRefused: refused(outside) && refused("/opt/agent/bin/x") && refused("/usr/x") && refused("/x"),
  fresh,
  processes: running.length,
  hostVariables: Object.keys(process.env).filter((name) => /CANARY|BUS|SSH|GAUNTLET/.test(name)),
  hasAccess: /-claude-access"|"access_token":"h\\./.test(text),
  hasRenewal: /renewal/.test(text),
  hasOther: /other-service/.test(text),
  loginMode: (fs.statSync(process.env.HOME + "/" + login).mode & 0o777).toString(8),
  loopback: response.ok,
}));
`;

function runInside(
  launch: Exclude<ReturnType<typeof agentSandboxLaunch>, { unavailable: string }>,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    const child = spawn(launch.binary, launch.argv, {
      cwd: "/",
      env: launch.env,
      stdio: ["ignore", "pipe", "pipe", ...(launch.login ? (["pipe"] as const) : [])],
      timeout: 20_000,
      killSignal: "SIGKILL",
    });
    let stdout = "";
    let stderr = "";
    child.stdout?.on("data", (chunk) => {
      stdout += chunk;
    });
    child.stderr?.on("data", (chunk) => {
      stderr += chunk;
    });
    const channel = child.stdio[3];
    if (channel && "end" in channel) {
      channel.on("error", () => {});
      channel.end(launch.login);
    }
    child.on("close", (code) => resolve({ code, stdout, stderr }));
  });
}

// The real kernel boundary with a harmless program. It needs Bubblewrap and no model or account.
describe.skipIf(!existsSync(BWRAP))("what a started agent can reach on this machine", () => {
  test.each([
    ["claude-code", ".claude/.credentials.json"],
    ["codex", ".codex/auth.json"],
  ] as const)(
    "%s sees its login, its scratch space and the network, and nothing of ours",
    async (harness, login) => {
      const HOME = home();
      const sponsorState = join(HOME, "sponsor-state.json");
      writeFileSync(sponsorState, '{"synthetic":true}', { mode: 0o600 });
      const socket = join(HOME, "browser.sock");
      const listener = createServer().listen(socket);
      await new Promise((resolve) => listener.once("listening", resolve));
      const held = openSync(sponsorState, "r");
      const outside = join(HOME, "written-from-inside");
      const http = Bun.serve({ hostname: "127.0.0.1", port: 0, fetch: () => new Response("ok") });
      const source = {
        ...process.env,
        ...programs,
        HOME,
        CLAUDE_CONFIG_DIR: undefined,
        CODEX_HOME: undefined,
        CLAUDE_CODE_OAUTH_TOKEN: undefined,
        HOST_ONLY_CANARY: "synthetic-parent-environment",
      };
      try {
        expect(agentSandboxStartupProblem(harness, source, RUN)).toBeNull();
        const planted = [
          sponsorState,
          socket,
          HOME,
          join(HOME, login),
          `/proc/${process.pid}/fd/${held}`,
          import.meta.dir,
          "/home",
          "/data",
          "/run",
          "/var",
          "/etc/passwd",
        ];
        expect(planted.slice(0, 5).every((path) => existsSync(path))).toBe(true);
        const argv = ["-e", LOOK, "facts", login, http.url.href, outside, ...planted];
        // The second run finds nothing of the first.
        for (const _run of [1, 2]) {
          const launch = agentSandboxLaunch(harness, argv, source, RUN);
          assert(!launch.unavailable, "a real boundary is required");
          const passed = JSON.stringify([launch.argv, launch.env]);
          expect(passed).not.toContain("synthetic-");
          expect(launch.login).not.toContain("renewal");
          const { code, stdout, stderr } = await runInside(launch);
          expect([code, stderr.trim()]).toEqual([0, SANDBOX_ENTERED]);
          const { processes, ...facts } = JSON.parse(stdout);
          // Bubblewrap itself and the program.
          expect(processes).toBeLessThanOrEqual(2);
          expect(facts).toEqual({
            root: ["bin", "dev", "etc", "lib", "lib64", "opt", "proc", "scratch", "tmp", "usr"],
            plantedVisible: 0,
            outsideRefused: true,
            fresh: true,
            hostVariables: [],
            hasAccess: true,
            hasRenewal: false,
            hasOther: false,
            loginMode: "600",
            loopback: true,
          });
        }
        expect(existsSync(outside)).toBe(false);
        expect(readFileSync(join(HOME, login), "utf8")).toContain("renewal");
      } finally {
        closeSync(held);
        listener.close();
        await http.stop(true);
      }
    },
    60_000,
  );

  // Both programs may run every shell command, so nothing may start them without the boundary.
  test.each([
    ["claude-code", ["--allowedTools", "Bash"]],
    ["codex", ["-s", "danger-full-access"]],
  ] as const)("%s has its whole shell, and only behind the boundary", async (harness, open) => {
    const joinUrl = `http://127.0.0.1:12345/join/ASIMP-EN-ABCDEFGHJK#v1.${"A".repeat(43)}`;
    const started: [string, readonly string[]][] = [];
    const run = runHarnessAgent(harness, joinUrl, {
      source: { ...programs, HOME: home() },
      spawnProcess: (binary, argv) => {
        started.push([binary, argv]);
        throw new Error("seen");
      },
    });
    await expect(run).rejects.toThrow("seen");
    const [binary, argv] = started[0] ?? [];
    assert(argv !== undefined);
    expect(binary).toBe(BWRAP);
    const inside = argv.indexOf("asimposium-agent");
    expect(argv.slice(0, inside)).toEqual(
      expect.arrayContaining(["--unshare-all", "--cap-drop", "--remount-ro"]),
    );
    expect(argv.slice(inside).join(" ")).toContain(open.join(" "));
    expect(argv.join(" ")).not.toContain("Bash(");
  });

  test("the token for scripts goes into the environment of Claude Code, and no file is read", () => {
    const launch = agentSandboxLaunch("claude-code", ["--version"], {
      ...programs,
      HOME: "/nonexistent",
      CLAUDE_CODE_OAUTH_TOKEN: "synthetic-script-token",
    });
    assert(!launch.unavailable);
    expect(launch.login).toBeNull();
    expect(launch.env).toMatchObject({ CLAUDE_CODE_OAUTH_TOKEN: "synthetic-script-token" });
    expect(launch.argv.join(" ")).not.toContain("synthetic-script-token");
  });

  test("a boundary that cannot stand is a missing prerequisite", () => {
    const HOME = home();
    const program = join(HOME, "claude");
    writeFileSync(program, "x", { mode: 0o700 });
    const source = { HOME, ASIMPOSIUM_GAUNTLET_CLAUDE_PROGRAM: program };
    expect(agentSandboxStartupProblem("claude-code", source)).toBeNull();
    // Bubblewrap opens the program to bind it, so it refuses one below a closed folder.
    const closed = join(HOME, "closed");
    mkdirSync(closed);
    symlinkSync(program, join(closed, "claude"));
    chmodSync(closed, 0o000);
    expect(
      agentSandboxStartupProblem("claude-code", {
        HOME,
        ASIMPOSIUM_GAUNTLET_CLAUDE_PROGRAM: join(closed, "claude"),
      }),
    ).toBe("binary-unavailable");
    chmodSync(closed, 0o700);
  });
});
