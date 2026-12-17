import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = fileURLToPath(new URL("../..", import.meta.url));
const PIPELINE = join(REPO_ROOT, "scripts", "e2e-ci-pipeline.sh");
const DIAGNOSTICS = join(REPO_ROOT, "e2e", "lib", "run-diagnostics.sh");
const PIPELINE_SOURCE = readFileSync(PIPELINE, "utf8");
const DUMMY_TOKEN = "cf_test_canary_token_1234567890_ABCDEF";
const DUMMY_ACCOUNT = "acct_test_000000000000000000000000000000";

function extractFunction(name: string, nextName: string): string {
  const start = PIPELINE_SOURCE.indexOf(`${name}() {`);
  const end = PIPELINE_SOURCE.indexOf(`${nextName}() {`, start + 1);
  if (start < 0 || end <= start) {
    throw new Error(`Could not locate ${name}() before ${nextName}()`);
  }
  return PIPELINE_SOURCE.slice(start, end);
}

const HELPERS_BLOCK = [
  extractFunction("require_live_variable", "require_bearer_token"),
  extractFunction("require_bearer_token", "fetch_same_origin_readiness"),
  extractFunction("fetch_same_origin_readiness", "curl_with_bearer"),
  extractFunction("worker_readiness", "web_deploy"),
].join("\n");

const SCRATCH = mkdtempSync(join(tmpdir(), "asimposium-worker-readiness-test-"));
const SPY_BIN = join(SCRATCH, "spy-bin");
mkdirSync(SPY_BIN, { recursive: true });

function installSpy(name: string, realBin: string): void {
  const target = join(SPY_BIN, name);
  writeFileSync(
    target,
    `#!/usr/bin/env bash
set -u
if [[ -n "\${SPY_LOG:-}" ]]; then
  if [[ "\${CLOUDFLARE_API_TOKEN+set}" == "set" ]]; then
    printf 'LEAK:%s\\n' ${JSON.stringify(name)} >> "$SPY_LOG"
  else
    printf 'CLEAN:%s\\n' ${JSON.stringify(name)} >> "$SPY_LOG"
  fi
  if [[ ${JSON.stringify(name)} == "curl" && -n "\${SPY_CURL_ARGV:-}" ]]; then
    printf '%s\\n' "$*" >> "$SPY_CURL_ARGV"
  fi
fi
if [[ ${JSON.stringify(name)} == "curl" && "\${SPY_CURL_DRY:-0}" == "1" ]]; then
  out=""
  prev=""
  for arg in "$@"; do
    if [[ "$prev" == "--output" ]]; then out="$arg"; fi
    prev="$arg"
  done
  if [[ -n "$out" ]]; then
    if [[ "$*" == *"/schemas/"* ]]; then
      printf '{"$id":"https://a.asimposium.org/schemas/problem.v1.json"}' > "$out"
    else
      printf '{}' > "$out"
    fi
  fi
  printf '200\\t'
  exit 0
fi
exec ${JSON.stringify(realBin)} "$@"
`,
    "utf8",
  );
  chmodSync(target, 0o755);
}

installSpy("curl", "/usr/bin/curl");
installSpy("python3", "/usr/bin/python3");
installSpy("bun", process.execPath);

let mode:
  | "ok"
  | "same-origin-308"
  | "cross-origin-302"
  | "prefix-spoof"
  | "userinfo-spoof"
  | "loop" = "ok";
let primaryHits = 0;
let evilHits = 0;

const evilServer = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch() {
    evilHits += 1;
    return new Response("evil", { status: 200 });
  },
});

const primaryServer: ReturnType<typeof Bun.serve> = Bun.serve({
  hostname: "127.0.0.1",
  port: 0,
  fetch(req): Response {
    primaryHits += 1;
    const url = new URL(req.url);
    if (url.pathname === "/capabilities") {
      if (mode === "same-origin-308") {
        return new Response(null, { status: 308, headers: { location: "/capabilities.json" } });
      }
      if (mode === "cross-origin-302") {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${evilServer.port}/steal` },
        });
      }
      if (mode === "prefix-spoof") {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${primaryServer.port}.evil.invalid/cap` },
        });
      }
      if (mode === "userinfo-spoof") {
        return new Response(null, {
          status: 302,
          headers: { location: `http://127.0.0.1:${primaryServer.port}@evil.invalid/cap` },
        });
      }
      if (mode === "loop") {
        return new Response(null, { status: 302, headers: { location: "/capabilities" } });
      }
      return Response.json({ operations: [] });
    }
    if (url.pathname === "/capabilities.json") {
      return Response.json({ operations: [] });
    }
    if (url.pathname === "/schemas/problem.v1.json") {
      return Response.json({ $id: "https://a.asimposium.org/schemas/problem.v1.json" });
    }
    return new Response("not found", { status: 404 });
  },
});

afterAll(() => {
  primaryServer.stop(true);
  evilServer.stop(true);
});

let caseIdx = 0;
async function runReadiness(opts: {
  origin?: string;
  token?: string | null;
  account?: string | null;
  dryCurl?: boolean;
}) {
  caseIdx += 1;
  const dir = join(SCRATCH, `case-${caseIdx}`);
  const fakeRepo = join(dir, "repo");
  const artifacts = join(dir, "artifacts");
  mkdirSync(join(fakeRepo, "scripts"), { recursive: true });
  mkdirSync(artifacts, { recursive: true });
  const envStub = join(fakeRepo, "scripts", "e2e-environments.sh");
  writeFileSync(
    envStub,
    `#!/usr/bin/env bash
set -u
if [[ "\${CLOUDFLARE_API_TOKEN+set}" == "set" ]]; then
  printf 'ENV_STUB:scoped\\n' >> "$SPY_LOG"
else
  printf 'ENV_STUB:absent\\n' >> "$SPY_LOG"
fi
exit 0
`,
    "utf8",
  );
  chmodSync(envStub, 0o755);
  writeFileSync(
    join(artifacts, "worker-deployment.json"),
    JSON.stringify({ deployment_id: "dep-1", version_id: "ver-1" }),
    "utf8",
  );
  const spyLog = join(dir, "spy.log");
  const spyCurlArgv = join(dir, "curl-argv.log");
  const origin = opts.origin ?? `http://127.0.0.1:${primaryServer.port}`;
  const script = `
set -u -o pipefail
source ${JSON.stringify(DIAGNOSTICS)}
repository_root=${JSON.stringify(fakeRepo)}
ARTIFACT_DIRECTORY=${JSON.stringify(artifacts)}
STAGING_WORKER_ORIGIN=${JSON.stringify(origin)}
USER_AGENT="asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)"
ci_artifact_capability_is_current() { return 0; }
safe_receipt_field() {
  if [[ "$2" == "deployment_id" ]]; then printf 'dep-1'; else printf 'ver-1'; fi
}
observe_active_worker_deployment() {
  if [[ -z "\${CLOUDFLARE_API_TOKEN:-}" ]]; then return 91; fi
  printf 'OBSERVED:%s:%s\\n' "$1" "$2" >> "$SPY_LOG"
  return 0
}
# Replace bun -e capabilities parser invocation with a real subprocess bun check
# that emits /schemas/problem.v1.json while checking env isolation.
${HELPERS_BLOCK.replace(
  'import { workerReadinessSchemaPaths } from "./apps/wire/src/discovery/discovery.ts";',
  'const workerReadinessSchemaPaths = () => ["/schemas/problem.v1.json"];',
)}
worker_readiness
`;
  const env: NodeJS.ProcessEnv = {
    PATH: `${SPY_BIN}:${process.env.PATH ?? "/usr/bin:/bin"}`,
    TMPDIR: dir,
    LC_ALL: "C",
    SPY_LOG: spyLog,
    SPY_CURL_ARGV: spyCurlArgv,
    SPY_CURL_DRY: opts.dryCurl ? "1" : "0",
  };
  if (opts.token !== null) env.CLOUDFLARE_API_TOKEN = opts.token ?? DUMMY_TOKEN;
  if (opts.account !== null) env.CLOUDFLARE_ACCOUNT_ID = opts.account ?? DUMMY_ACCOUNT;

  const proc = Bun.spawn(["bash", "-c", script], {
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  const [status, stdout, stderr] = await Promise.all([
    proc.exited,
    new Response(proc.stdout).text(),
    new Response(proc.stderr).text(),
  ]);
  const res = { status, stdout, stderr };
  const log = (() => {
    try {
      return readFileSync(spyLog, "utf8");
    } catch {
      return "";
    }
  })();
  const curlArgv = (() => {
    try {
      return readFileSync(spyCurlArgv, "utf8");
    } catch {
      return "";
    }
  })();
  const artifactDump = readdirSync(artifacts)
    .map((f) => readFileSync(join(artifacts, f), "utf8"))
    .join("\n");
  return { ...res, log, curlArgv, artifactDump };
}

describe("worker_readiness() hardening (G-03 / gc8k)", () => {
  test("missing token, unsafe token, or missing account exits 78 before any network call", async () => {
    primaryHits = 0;
    const noToken = await runReadiness({ token: null });
    expect(noToken.status).toBe(78);
    expect(primaryHits).toBe(0);
    expect(noToken.log).toBe("");

    const badToken = await runReadiness({ token: "too short with spaces" });
    expect(badToken.status).toBe(78);
    expect(primaryHits).toBe(0);

    const noAccount = await runReadiness({ account: null });
    expect(noAccount.status).toBe(78);
    expect(primaryHits).toBe(0);
    expect(noAccount.stderr).not.toContain(DUMMY_TOKEN);
  });

  test("unexports CLOUDFLARE_API_TOKEN before spawning curl, bun, and python3 and never logs token bytes", async () => {
    mode = "same-origin-308";
    primaryHits = 0;
    const res = await runReadiness({});
    expect(res.status).toBe(0);
    expect(primaryHits).toBe(3); // /capabilities (308) -> /capabilities.json -> /schemas/problem.v1.json
    expect(res.log).toContain("CLEAN:curl");
    expect(res.log).toContain("CLEAN:bun");
    expect(res.log).toContain("CLEAN:python3");
    expect(res.log).not.toContain("LEAK:");
    expect(res.log).toContain("ENV_STUB:scoped");
    expect(res.log).toContain("OBSERVED:ver-1:dep-1");
    expect(res.stdout).not.toContain(DUMMY_TOKEN);
    expect(res.stderr).not.toContain(DUMMY_TOKEN);
    expect(res.curlArgv).not.toContain(DUMMY_TOKEN);
    expect(res.artifactDump).not.toContain(DUMMY_TOKEN);
    expect(res.curlArgv).toContain("--disable");
    expect(res.curlArgv).toContain("--no-location");
    expect(res.curlArgv).toContain("--max-redirs 0");
  });

  test("SHOULD-FAIL CONTROLS: cross-origin, prefix-spoof, userinfo-spoof, and loop redirects fail closed", async () => {
    evilHits = 0;
    for (const [m, expectedCode] of [
      ["cross-origin-302", "WORKER_READINESS_CROSS_ORIGIN_REDIRECT"],
      ["prefix-spoof", "WORKER_READINESS_CROSS_ORIGIN_REDIRECT"],
      ["userinfo-spoof", "WORKER_READINESS_CROSS_ORIGIN_REDIRECT"],
      ["loop", "WORKER_READINESS_REDIRECT_LIMIT"],
    ] as const) {
      mode = m;
      const res = await runReadiness({});
      expect(res.status).toBe(1);
      expect(res.stderr).toContain(expectedCode);
      expect(res.stderr).not.toContain("evil");
      expect(res.stderr).not.toContain(DUMMY_TOKEN);
      expect(res.log).not.toContain("LEAK:");
    }
    expect(evilHits).toBe(0);
  });

  test("passes --proto =https for https:// staging origins", async () => {
    const res = await runReadiness({
      origin: "https://a-staging.asimposium.org",
      dryCurl: true,
    });
    expect(res.status).toBe(0);
    expect(res.curlArgv).toContain("--proto =https");
    expect(res.log).not.toContain("LEAK:");
  });
});
