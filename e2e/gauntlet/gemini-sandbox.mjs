import { spawnSync } from "node:child_process";
import { accessSync, constants, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import {
  BWRAP,
  NAMESPACE,
  SANDBOX_ENTERED,
  SCRATCH,
  START,
  SYSTEM_FILES,
  scratchSpace,
} from "./agent-sandbox.mjs";

const ENTRY = "bundle/gemini.js";
const SCOPE = "/usr/bin/systemd-run";
const NODE = "/usr/bin/node";
const SYSTEM_SETTINGS = "/etc/gemini-cli/settings.json";

// Check the current process's effective cgroup before allowing even the CLI
// initialization to run. A tmpfs on a host with swap can otherwise hit disk.
// Gemini's usage statistics are separate from its OpenTelemetry switch.
const CHECK_SCOPE = `
  IFS=: read -r hierarchy controllers scope </proc/self/cgroup
  [ "$hierarchy" = 0 ]
  [ -n "$scope" ]
  IFS= read -r swap <"/sys/fs/cgroup$scope/memory.swap.max"
  [ "$swap" = 0 ]
  exec 9<<'ASIMPOSIUM_GEMINI_SETTINGS'
{"privacy":{"usageStatisticsEnabled":false}}
ASIMPOSIUM_GEMINI_SETTINGS
  exec "$@"
`;

function resolveBundle(configured) {
  const candidates = configured
    ? [configured]
    : [
        join(homedir(), ".bun/install/global/node_modules/@google/gemini-cli"),
        "/usr/local/lib/node_modules/@google/gemini-cli",
        "/usr/lib/node_modules/@google/gemini-cli",
      ];
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    try {
      const root = realpathSync(candidate);
      const manifest = join(root, "package.json");
      const bundle = join(root, "bundle");
      const entry = join(root, ENTRY);
      if (
        realpathSync(manifest) !== manifest ||
        realpathSync(bundle) !== bundle ||
        realpathSync(entry) !== entry ||
        !statSync(manifest).isFile() ||
        !statSync(entry).isFile()
      ) {
        continue;
      }
      const pkg = JSON.parse(readFileSync(manifest, "utf8"));
      if (pkg.name === "@google/gemini-cli" && pkg.bin?.gemini === ENTRY) {
        return { bundle, manifest };
      }
    } catch {
      // An absent or corrupt install is a prerequisite, never a host launch.
    }
  }
  return null;
}

function sandboxLaunch(command, source, credentialEnv = {}) {
  if (!source.GEMINI_API_KEY?.trim()) return { unavailable: "auth" };
  const uid = process.getuid?.();
  if (process.platform !== "linux" || uid === undefined || uid === 0) {
    return { unavailable: "privacy-prerequisite" };
  }
  try {
    accessSync(SCOPE, constants.X_OK);
    accessSync(BWRAP, constants.X_OK);
  } catch {
    return { unavailable: "privacy-prerequisite" };
  }
  const installation = resolveBundle(source.ASIMPOSIUM_GAUNTLET_GEMINI_PACKAGE);
  try {
    accessSync(NODE, constants.X_OK);
  } catch {
    return { unavailable: "binary-unavailable" };
  }
  if (!installation) return { unavailable: "binary-unavailable" };

  const environment = {
    PATH: "/usr/bin:/bin",
    HOME: `${SCRATCH}/home`,
    GEMINI_CLI_HOME: `${SCRATCH}/home`,
    XDG_CONFIG_HOME: `${SCRATCH}/config`,
    XDG_STATE_HOME: `${SCRATCH}/state`,
    XDG_CACHE_HOME: `${SCRATCH}/cache`,
    XDG_DATA_HOME: `${SCRATCH}/data`,
    XDG_RUNTIME_DIR: `${SCRATCH}/run`,
    TMPDIR: `${SCRATCH}/tmp`,
    GEMINI_TELEMETRY_ENABLED: "false",
    GEMINI_CLI_SYSTEM_SETTINGS_PATH: SYSTEM_SETTINGS,
    LANG: "C.UTF-8",
  };
  const mounts = [
    ...SYSTEM_FILES,
    ...["--ro-bind-data", "9", SYSTEM_SETTINGS],
    ...["--ro-bind", installation.bundle, "/opt/gemini/bundle"],
    ...["--ro-bind", installation.manifest, "/opt/gemini/package.json"],
    ...scratchSpace(["home", "config", "state", "cache", "data", "run", "tmp", "work"]),
    ...["--remount-ro", "/"],
  ];

  return {
    binary: SCOPE,
    argv: [
      "--user",
      "--scope",
      "--quiet",
      "--property=MemorySwapMax=0",
      "--",
      "/bin/sh",
      "-eu",
      "-c",
      CHECK_SCOPE,
      "asimposium-gemini-scope",
      BWRAP,
      ...NAMESPACE,
      ...mounts,
      "--chdir",
      `${SCRATCH}/work`,
      "--unsetenv",
      "DBUS_SESSION_BUS_ADDRESS",
      ...Object.entries(environment).flatMap(([name, value]) => ["--setenv", name, value]),
      "--",
      "/bin/sh",
      "-eu",
      "-c",
      START,
      "asimposium-gemini",
      ...command,
    ],
    // systemd-run needs only its user bus before entering Bubblewrap. The
    // provider key is inherited through the environment, never argv or files.
    env: {
      PATH: environment.PATH,
      XDG_RUNTIME_DIR: `/run/user/${uid}`,
      DBUS_SESSION_BUS_ADDRESS: `unix:path=/run/user/${uid}/bus`,
      ...credentialEnv,
    },
    entered: SANDBOX_ENTERED,
  };
}

export function geminiSandboxLaunch(argv, source = process.env) {
  return sandboxLaunch([NODE, `/opt/gemini/${ENTRY}`, ...argv], source, {
    GEMINI_API_KEY: source.GEMINI_API_KEY,
  });
}

export function geminiSandboxStartupProblem(source = process.env) {
  // Use the real scope, cgroup check, and mounts. Never start Gemini or pass
  // credentials to the probe process.
  const launch = sandboxLaunch(["/usr/bin/true"], source);
  if (launch.unavailable) return launch.unavailable;
  const result = spawnSync(launch.binary, launch.argv, {
    cwd: "/",
    env: launch.env,
    stdio: ["ignore", "ignore", "pipe"],
    encoding: "utf8",
    timeout: 5_000,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024,
  });
  return result.status === 0 && result.stderr?.split("\n").includes(SANDBOX_ENTERED)
    ? null
    : "privacy-prerequisite";
}
