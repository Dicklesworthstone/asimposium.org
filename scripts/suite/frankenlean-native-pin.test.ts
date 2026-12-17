import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const SCRIPT = join(REPO_ROOT, "e2e/frankenlean.mjs");

function makeFixture() {
  const dir = mkdtempSync(join(tmpdir(), "asimp-fln-pin-"));
  const html = join(dir, "reader.html");
  const wasm = join(dir, "reader.wasm");
  const capsule = join(dir, "init-core.flnpack.gz");
  const native = join(dir, "reader");
  const marker = join(dir, "EXECUTED");
  writeFileSync(html, "<!doctype html><title>stub</title>\n");
  writeFileSync(wasm, "stub-wasm");
  writeFileSync(capsule, "stub-capsule");
  writeFileSync(native, `#!/bin/sh\necho pwned > "${marker}"\necho '{}'\n`);
  chmodSync(native, 0o755);
  return { dir, html, wasm, capsule, native, marker };
}

function runPinCheck(args: string[], extraEnv: Record<string, string | undefined> = {}) {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined && k !== "ASIMPOSIUM_FRANKENLEAN_NATIVE_SHA256") env[k] = v;
  }
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v !== undefined) env[k] = v;
  }
  const proc = Bun.spawnSync(["node", SCRIPT, ...args], {
    cwd: REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  return {
    exitCode: proc.exitCode,
    stderr: new TextDecoder().decode(proc.stderr),
  };
}

describe("e2e/frankenlean.mjs native binary SHA-256 pinning (G-16 / fh9x)", () => {
  test("refuses execution when ASIMPOSIUM_FRANKENLEAN_NATIVE_SHA256 and --native-sha256 are absent", () => {
    const f = makeFixture();
    const res = runPinCheck([f.html, f.wasm, f.capsule, f.native]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("Missing or invalid pinned digest");
    expect(existsSync(f.marker)).toBe(false);
  });

  test("refuses execution when pinned SHA-256 does not match native binary bytes", () => {
    const f = makeFixture();
    const wrong = "0".repeat(64);
    const res = runPinCheck([f.html, f.wasm, f.capsule, f.native], {
      ASIMPOSIUM_FRANKENLEAN_NATIVE_SHA256: wrong,
    });
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("Native reader SHA-256 mismatch");
    expect(existsSync(f.marker)).toBe(false);
  });

  test("refuses execution when native-reader is a symlink", () => {
    const f = makeFixture();
    const link = join(f.dir, "reader-link");
    symlinkSync(f.native, link);
    const res = runPinCheck(["--native-sha256", "a".repeat(64), f.html, f.wasm, f.capsule, link]);
    expect(res.exitCode).not.toBe(0);
    expect(res.stderr).toContain("symlinks are refused");
    expect(existsSync(f.marker)).toBe(false);
  });
});
