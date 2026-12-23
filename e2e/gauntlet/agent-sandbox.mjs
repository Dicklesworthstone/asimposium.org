/**
 * What a coding agent sees of this machine during a rehearsal: the programs of the system, its
 * own program, and an empty scratch space in memory. The home folder, other processes and the
 * browser files of a sponsor are not there. The network stays open, because the agent needs its
 * provider and the site.
 */
import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  openSync,
  readFileSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { delimiter, dirname, isAbsolute, join } from "node:path";

export const BWRAP = "/usr/bin/bwrap";
export const SCRATCH = "/scratch";
export const SANDBOX_ENTERED = "ASIMPOSIUM_AGENT_SANDBOX_ENTERED";

export const NAMESPACE = [
  "--unshare-all",
  "--share-net",
  "--new-session",
  "--die-with-parent",
  "--cap-drop",
  "ALL",
];
export const SYSTEM_FILES = [
  ["--ro-bind", "/usr", "/usr"],
  ["--symlink", "usr/bin", "/bin"],
  ["--symlink", "usr/lib", "/lib"],
  ["--symlink", "usr/lib64", "/lib64"],
  ["--proc", "/proc"],
  ["--remount-ro", "/proc"],
  ["--dev", "/dev"],
  ["--ro-bind", "/etc/ssl/certs", "/etc/ssl/certs"],
  ["--ro-bind", "/etc/resolv.conf", "/etc/resolv.conf"],
  ["--ro-bind", "/etc/hosts", "/etc/hosts"],
].flat();

/** An empty private space in memory with these folders. Everything else is read-only after it. */
export const scratchSpace = (folders) => [
  ...["--perms", "0700", "--size", String(256 * 1024 * 1024), "--tmpfs", SCRATCH],
  ...folders.flatMap((name) => ["--perms", "0700", "--dir", `${SCRATCH}/${name}`]),
  ...["--symlink", `${SCRATCH}/tmp`, "/tmp"],
];

/** Say on stderr that the boundary stands, then become the program. */
export const START = `
  umask 077
  ulimit -c 0
  printf '%s\\n' '${SANDBOX_ENTERED}' >&2
  exec "$@"
`;

/** A run ends within its deadline. The programs renew a login shortly before it expires. */
const RENEWAL_MARGIN_MS = 10 * 60_000;
const LOGIN_FD = 3;

const jwtExpiry = (token) =>
  JSON.parse(Buffer.from(token.split(".")[1], "base64url").toString("utf8")).exp * 1000;

const PROGRAMS = {
  "claude-code": {
    binary: "claude",
    configured: "ASIMPOSIUM_GAUNTLET_CLAUDE_PROGRAM",
    // A run uses the version that is installed and does not replace it.
    environment: { DISABLE_AUTOUPDATER: "1" },
    // The token that `claude setup-token` prints for scripts. It outlives a whole cohort.
    token: "CLAUDE_CODE_OAUTH_TOKEN",
    folder: ".claude",
    file: ".credentials.json",
    folderFrom: "CLAUDE_CONFIG_DIR",
    login({ claudeAiOauth: { refreshToken: _renewal, refreshTokenExpiresAt: _until, ...login } }) {
      if (!login.accessToken) return null;
      return { expiresAt: login.expiresAt, copy: { claudeAiOauth: login } };
    },
  },
  codex: {
    binary: "codex",
    configured: "ASIMPOSIUM_GAUNTLET_CODEX_PROGRAM",
    environment: {},
    folder: ".codex",
    file: "auth.json",
    folderFrom: "CODEX_HOME",
    login({ tokens, ...login }) {
      if (!tokens) return login.OPENAI_API_KEY ? { expiresAt: Infinity, copy: login } : null;
      return {
        expiresAt: jwtExpiry(tokens.access_token),
        copy: { ...login, tokens: { ...tokens, refresh_token: "" } },
      };
    },
  },
};

export const isolates = (harness) => Object.hasOwn(PROGRAMS, harness);

function isNative(path) {
  const start = Buffer.alloc(4);
  const file = openSync(path, "r");
  try {
    readSync(file, start, 0, 4, 0);
  } finally {
    closeSync(file);
  }
  return start.equals(Buffer.from("\x7fELF", "latin1"));
}

/** The npm package of Codex starts a native program of a second package beside it. */
function codexPackage(script) {
  if (!script.endsWith("/@openai/codex/bin/codex.js")) return null;
  const [name, triple] =
    process.arch === "arm64"
      ? ["codex-linux-arm64", "aarch64-unknown-linux-musl"]
      : ["codex-linux-x64", "x86_64-unknown-linux-musl"];
  const root = join(dirname(script), "../..", name, "vendor", triple);
  return isNative(join(root, "bin/codex")) ? realpathSync(root) : null;
}

/** Where the program lies here, and where it is inside. A wrapper script on the PATH is passed
 * over: what it starts lies in the home folder. */
function findProgram({ binary, configured }, source) {
  const inside = `/opt/agent/bin/${binary}`;
  const candidates = source[configured]
    ? [source[configured]]
    : (source.PATH ?? "").split(delimiter).map((directory) => join(directory, binary));
  for (const candidate of candidates) {
    if (!isAbsolute(candidate)) continue;
    try {
      accessSync(candidate, constants.X_OK);
      const path = realpathSync(candidate);
      if (!statSync(path).isFile()) continue;
      if (source[configured] || isNative(path)) return { mount: [path, inside], inside };
      const root = binary === "codex" ? codexPackage(path) : null;
      if (root) return { mount: [root, "/opt/agent"], inside };
    } catch {
      // Another entry of the PATH may hold the program.
    }
  }
  return null;
}

/** The stored login without the token that renews it: a run can neither renew nor end the login
 * of the person who started it. Null when it is missing or would expire during the run. */
function loginCopy({ folder, file, folderFrom, login }, source, needsMs) {
  const home = source[folderFrom] ?? (source.HOME && join(source.HOME, folder));
  if (!home) return null;
  try {
    const found = login(JSON.parse(readFileSync(join(home, file), "utf8")));
    if (!found || !(found.expiresAt > Date.now() + needsMs + RENEWAL_MARGIN_MS)) return null;
    return JSON.stringify(found.copy);
  } catch {
    return null;
  }
}

function launchInside(harness, command, source, needsMs) {
  const program = PROGRAMS[harness];
  const found = findProgram(program, source);
  if (!found) return { unavailable: "binary-unavailable" };
  const token = program.token && source[program.token]?.trim();
  const login = token ? null : loginCopy(program, source, needsMs);
  if (!token && !login) return { unavailable: "auth" };
  if (process.platform !== "linux") return { unavailable: "privacy-prerequisite" };
  try {
    accessSync(BWRAP, constants.X_OK);
  } catch {
    return { unavailable: "privacy-prerequisite" };
  }
  const home = `${SCRATCH}/home`;
  return {
    binary: BWRAP,
    argv: [
      ...NAMESPACE,
      ...SYSTEM_FILES,
      ...["--ro-bind", ...found.mount],
      ...scratchSpace(["home", `home/${program.folder}`, "tmp", "work"]),
      ...(login
        ? [
            "--perms",
            "0600",
            "--file",
            String(LOGIN_FD),
            `${home}/${program.folder}/${program.file}`,
          ]
        : []),
      ...["--remount-ro", "/", "--chdir", `${SCRATCH}/work`, "--"],
      ...["/bin/sh", "-eu", "-c", START, "asimposium-agent"],
      ...command(found.inside),
    ],
    env: {
      PATH: "/usr/bin:/bin",
      HOME: home,
      TMPDIR: `${SCRATCH}/tmp`,
      SHELL: "/bin/bash",
      LANG: "C.UTF-8",
      ...program.environment,
      ...(token ? { [program.token]: token } : {}),
    },
    entered: SANDBOX_ENTERED,
    /** Written to descriptor 3, never to a file of this machine, an argument or a log. */
    login,
  };
}

export function agentSandboxLaunch(harness, argv, source = process.env, needsMs = 0) {
  return launchInside(harness, (inside) => [inside, ...argv], source, needsMs);
}

/** The real boundary with a harmless program, before any model or sponsor traffic. */
export function agentSandboxStartupProblem(harness, source = process.env, needsMs = 0) {
  const launch = launchInside(harness, () => ["/usr/bin/true"], source, needsMs);
  if (launch.unavailable) return launch.unavailable;
  // An empty login: the check needs the place, not the value.
  const nothing = openSync("/dev/null", "r");
  const result = spawnSync(launch.binary, launch.argv, {
    cwd: "/",
    env: launch.env,
    stdio: ["ignore", "ignore", "pipe", nothing],
    encoding: "utf8",
    timeout: 5_000,
    killSignal: "SIGKILL",
    maxBuffer: 16 * 1024,
  });
  closeSync(nothing);
  return result.status === 0 && result.stderr?.split("\n").includes(SANDBOX_ENTERED)
    ? null
    : "privacy-prerequisite";
}
