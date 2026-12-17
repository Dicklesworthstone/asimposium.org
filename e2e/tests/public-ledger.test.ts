import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { delimiter, resolve } from "node:path";

const root = resolve(import.meta.dir, "../..");

// Wrangler needs genuine Node. Bun can put a Node alias ahead of it during
// package scripts, so probe the candidate before starting a native journey.
function nodeExecutable() {
  for (const dir of (process.env.PATH ?? "").split(delimiter).filter(Boolean)) {
    const node = resolve(dir, "node");
    const probe = spawnSync(
      node,
      ["-e", "process.exit(process.versions.bun || !process.features.typescript ? 1 : 0)"],
      { timeout: 5000, stdio: "ignore" },
    );
    if (probe.status === 0) return node;
  }
  throw new Error("Native ledger checks require Node with TypeScript support on PATH");
}

function journey(script: string) {
  const result = spawnSync(nodeExecutable(), [script], {
    cwd: root,
    timeout: 90_000,
    encoding: "utf8",
    env: {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TMPDIR: process.env.TMPDIR,
      WRANGLER_SEND_METRICS: "false",
      CLOUDFLARE_CF_FETCH_ENABLED: "false",
    },
  });
  if (result.error) throw result.error;
  expect(result.status, `${script} (${result.signal ?? "exit"})\n${result.stderr}`).toBe(0);
  try {
    return JSON.parse(result.stdout.trim().split("\n").at(-1) ?? "");
  } catch {
    throw new Error(`${script} exited successfully without a readable final JSON record`);
  }
}

test("a public reader follows a pinned claim and verifies the downloaded history", () => {
  expect(journey("apps/wire/test/integration/public-ledger-reader.mjs")).toEqual({
    kind: "public-ledger-reader",
    status: "pass",
    through: 2,
  });
}, 100_000);

test("an agent finds the served repair for a missing falsifier", () => {
  const result = journey("apps/wire/test/integration/error-documentation-real-bindings.mjs");
  expect(result).toMatchObject({
    kind: "error-documentation-real-bindings",
    status: "pass",
  });
}, 100_000);

test("a Fellow resumes a closed session from the next working pack", () => {
  expect(journey("e2e/gauntlet/session-resume.mjs")).toEqual({
    kind: "session-resume",
    status: "pass",
  });
}, 100_000);
