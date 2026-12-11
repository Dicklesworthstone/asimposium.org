import { expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { checkPlants, classifyPlantRun, PLANTS } from "../planted-defects.mjs";

// The planted-defect registry must stay applicable: every snippet matches its
// file exactly once, every plant changes something, and every command target
// exists. A refactor that silently breaks a plant fails here, in toolchain:test.
const ROOT = resolve(import.meta.dir, "../..");

test("every planted defect still applies to the current source", () => {
  expect(checkPlants(ROOT)).toEqual([]);
});

test("an explicit selection checks its named current source site", () => {
  expect(checkPlants(ROOT, ["artifact-binds-unverified-bytes"])).toEqual([]);
  expect(
    checkPlants(resolve(import.meta.dir, "planted-defects.test.ts"), [
      "artifact-binds-unverified-bytes",
    ]),
  ).toEqual(["artifact-binds-unverified-bytes: apps/wire/src/krater/artifact-store.ts is missing"]);
});

test("empty, unknown and duplicate selections cannot report a zero-run success", () => {
  expect(checkPlants(ROOT, [])).toEqual(["no plants selected"]);
  expect(checkPlants(ROOT, ["PLANTED-not-a-real-id"])).toEqual([
    "unknown plant selector at position 1",
  ]);
  expect(checkPlants(ROOT, ["artifact-binds-unverified-bytes", "PLANTED-not-a-real-id"])).toEqual([
    "unknown plant selector at position 2",
  ]);
  expect(
    checkPlants(ROOT, ["artifact-binds-unverified-bytes", "artifact-binds-unverified-bytes"]),
  ).toEqual(["duplicate plant selector at position 2"]);
});

test("runner refuses its primary checkout through the existing Linux cwd alias", () => {
  // procfs gives Linux a real filesystem alias without creating/deleting a
  // fixture. Other platforms still exercise direct primary-root refusal.
  const target = process.platform === "linux" ? "/proc/self/cwd" : ROOT;
  const result = spawnSync(
    process.execPath,
    [
      resolve(ROOT, "scripts/planted-defects.mjs"),
      "--run",
      target,
      // Keep this probe incapable of running a mutation if the root guard breaks.
      "--only",
      "PLANTED-not-a-real-id",
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 5_000 },
  );
  expect(result.signal).toBeNull();
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("never the primary checkout");
});

test("every plant changes code and names an existing proof", () => {
  const ids = new Set<string>();
  for (const plant of PLANTS) {
    expect(ids.has(plant.id)).toBe(false);
    ids.add(plant.id);
    expect(plant.replace).not.toBe(plant.find);
    const target = plant.command.find((part: string) => /\.(mjs|ts|sh)$/.test(part));
    expect(target, plant.id).toBeDefined();
    expect(existsSync(resolve(ROOT, target as string)), `${plant.id} -> ${target}`).toBe(true);
  }
});

test.each(["clean", "unavailable", "dirty"] as const)(
  "runner requires a successful final Git check: %s",
  (mode) => {
    // This tiny process fixture tests orchestration only. Its actual Bun
    // assertion detects the mutation; it is not a scientific/native proof.
    const plant = PLANTS.find((item) => item.id === "honors-prefilter-admits-weaker-dispositions");
    const realGit = Bun.which("git");
    if (!plant || !realGit) throw new Error("Missing restoration fixture prerequisite");
    const scratch = mkdtempSync(join(tmpdir(), "asimp-plant-restoration-"));
    const worktree = join(scratch, "subject");
    const bin = join(scratch, "bin");
    const target = join(worktree, plant.file);
    const proof = plant.command.at(-1);
    if (!proof) throw new Error("Missing restoration fixture proof");
    mkdirSync(dirname(target), { recursive: true });
    mkdirSync(dirname(join(worktree, proof)), { recursive: true });
    mkdirSync(bin);
    const original = `${plant.find}\n`;
    writeFileSync(target, original);
    writeFileSync(join(worktree, "state.txt"), "original\n");
    writeFileSync(
      join(worktree, proof),
      `import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
test("the orchestration fixture detects its changed source", () => {
  const text = readFileSync(${JSON.stringify(target)}, "utf8");
  if (text !== ${JSON.stringify(original)} && process.env.ASIMP_RESTORE_MODE === "dirty") {
    writeFileSync(${JSON.stringify(join(worktree, "state.txt"))}, "changed\\n");
  }
  expect(text).toBe(${JSON.stringify(original)});
});\n`,
    );
    const git = (args: readonly string[]) => {
      const result = spawnSync(realGit, ["-C", worktree, ...args], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout;
    };
    git(["init", "--initial-branch=main"]);
    git(["add", plant.file, proof, "state.txt"]);
    git([
      "-c",
      "user.name=ASImposium fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Seed isolated mutation fixture",
    ]);
    writeFileSync(
      join(bin, "git"),
      `#!/usr/bin/env bash
set -eu
if [[ "\${3:-}" == status ]]; then
  if [[ -e "$ASIMP_STATUS_MARKER" && "$ASIMP_RESTORE_MODE" == unavailable ]]; then
    printf 'fatal: injected final Git status failure\\n' >&2
    exit 128
  fi
  : > "$ASIMP_STATUS_MARKER"
fi
exec "$ASIMP_REAL_GIT" "$@"
`,
      { mode: 0o700 },
    );
    const result = spawnSync(
      process.execPath,
      [join(ROOT, "scripts/planted-defects.mjs"), "--run", worktree, "--only", plant.id],
      {
        env: {
          ...process.env,
          PATH: `${bin}${delimiter}${dirname(process.execPath)}${delimiter}${process.env.PATH ?? ""}`,
          ASIMP_REAL_GIT: realGit,
          ASIMP_STATUS_MARKER: join(scratch, "status-called"),
          ASIMP_RESTORE_MODE: mode,
        },
        encoding: "utf8",
        timeout: 30_000,
      },
    );
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    expect(result.stdout).toContain('"pass":true');
    expect(result.stdout).toContain('"verdict":"caught"');
    expect(result.status, result.stderr).toBe(mode === "clean" ? 0 : 1);
    if (mode === "unavailable") {
      expect(result.stderr).toContain("restore verification unavailable");
    } else if (mode === "dirty") {
      expect(result.stderr).toContain("restore failed");
    }
    expect(readFileSync(target, "utf8")).toBe(original);
    expect(git(["status", "--porcelain", "--untracked-files=no"])).toBe(
      mode === "dirty" ? " M state.txt\n" : "",
    );
  },
  40_000,
);

test.each(["clean", "drifted", "dirty"] as const)(
  "runner verifies an exported tree against its revision without a worktree: %s",
  (mode) => {
    // Orchestration fixture: a tiny repository, exported with git archive the
    // way AGENTS.md prescribes. Its Bun assertion detects the planted source.
    const plant = PLANTS.find((item) => item.id === "honors-prefilter-admits-weaker-dispositions");
    const realGit = Bun.which("git");
    if (!plant || !realGit) throw new Error("Missing export fixture prerequisite");
    const proof = plant.command.at(-1);
    if (!proof) throw new Error("Missing export fixture proof");
    const scratch = mkdtempSync(join(tmpdir(), "asimp-plant-export-"));
    const repository = join(scratch, "repository");
    const exported = join(scratch, "export");
    const original = `${plant.find}\n`;
    for (const [file, text] of [
      [plant.file, original],
      ["state.txt", "original\n"],
      [
        proof,
        `import { expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
test("the export fixture detects its changed source", () => {
  const text = readFileSync(resolve(process.cwd(), ${JSON.stringify(plant.file)}), "utf8");
  if (text !== ${JSON.stringify(original)} && process.env.ASIMP_EXPORT_MODE === "dirty") {
    writeFileSync(resolve(process.cwd(), "state.txt"), "changed\\n");
  }
  expect(text).toBe(${JSON.stringify(original)});
});\n`,
      ],
    ] as const) {
      mkdirSync(dirname(join(repository, file)), { recursive: true });
      writeFileSync(join(repository, file), text);
    }
    const git = (args: readonly string[]) => {
      const result = spawnSync(realGit, ["-C", repository, ...args], { encoding: "utf8" });
      expect(result.status, result.stderr).toBe(0);
      return result.stdout.trim();
    };
    git(["init", "--initial-branch=main"]);
    git(["add", "."]);
    git([
      "-c",
      "user.name=ASImposium fixture",
      "-c",
      "user.email=fixture@example.invalid",
      "-c",
      "commit.gpgsign=false",
      "commit",
      "-m",
      "Seed export fixture",
    ]);
    const revision = git(["rev-parse", "HEAD"]);
    mkdirSync(exported);
    const archive = spawnSync(
      "bash",
      ["-c", `"$0" -C "$1" archive "$2" | tar -x -C "$3"`, realGit, repository, revision, exported],
      { encoding: "utf8" },
    );
    expect(archive.status, archive.stderr).toBe(0);
    expect(existsSync(join(exported, ".git"))).toBe(false);
    if (mode === "drifted") writeFileSync(join(exported, "state.txt"), "edited by hand\n");

    const result = spawnSync(
      process.execPath,
      [
        join(ROOT, "scripts/planted-defects.mjs"),
        "--run",
        exported,
        "--revision",
        revision,
        "--repository",
        repository,
        "--only",
        plant.id,
      ],
      { env: { ...process.env, ASIMP_EXPORT_MODE: mode }, encoding: "utf8", timeout: 30_000 },
    );
    expect(result.error).toBeUndefined();
    expect(result.signal).toBeNull();
    if (mode === "drifted") {
      expect(result.status).toBe(2);
      expect(result.stderr).toContain(`the export does not match ${revision}`);
      expect(result.stderr).toContain("state.txt");
      expect(result.stdout).not.toContain('"verdict"');
      return;
    }
    expect(result.stdout).toContain('"pass":true');
    expect(result.stdout).toContain('"verdict":"caught"');
    expect(result.status, result.stderr).toBe(mode === "clean" ? 0 : 1);
    if (mode === "dirty") expect(result.stderr).toContain("restore failed: the export differs");
    expect(readFileSync(join(exported, plant.file), "utf8")).toBe(original);
    expect(readFileSync(join(exported, "state.txt"), "utf8")).toBe(
      mode === "dirty" ? "changed\n" : "original\n",
    );
  },
  40_000,
);

test("an export run without a revision is refused before any mutation", () => {
  const scratch = mkdtempSync(join(tmpdir(), "asimp-plant-export-"));
  const result = spawnSync(
    process.execPath,
    [
      join(ROOT, "scripts/planted-defects.mjs"),
      "--run",
      scratch,
      "--only",
      "PLANTED-not-a-real-id",
    ],
    { cwd: ROOT, encoding: "utf8", timeout: 5_000 },
  );
  expect(result.status).toBe(2);
  expect(result.stderr).toContain("an export needs --revision");
});

test("only an assertion or test failure counts as caught", () => {
  const run = (status: number | null, output: string, signal: string | null = null) =>
    classifyPlantRun({ status, signal, output });
  expect(run(1, "AssertionError [ERR_ASSERTION]: expected 503")).toBe("caught");
  expect(run(1, "(fail) retention > replays credentials\n 1 fail")).toBe("caught");
  expect(run(0, "")).toBe("survived");
  expect(run(null, "", "SIGTERM")).toBe("inconclusive");
  expect(run(1, "Error: Cannot find module 'hono'\nAssertionError")).toBe("inconclusive");
  expect(run(1, "SyntaxError: Unexpected token")).toBe("inconclusive");
  expect(run(1, "D1_ERROR: database is locked")).toBe("inconclusive");
  expect(run(1, '{"suite":"e2e-herald-wrangler-dev","status":"fail","code":"X"}')).toBe("caught");
  expect(run(78, '{"suite":"e2e-herald-wrangler-dev","status":"blocked","code":"X"}')).toBe(
    "inconclusive",
  );
  expect(
    run(1, '{"kind":"agora-local-lane-summary","status":"fail","checks":109,"failed":["x"]}'),
  ).toBe("caught");
  expect(
    run(1, '{"kind":"agora-local-lane-summary","status":"fail","code":"AGORA_BUILD_FAILED"}'),
  ).toBe("inconclusive");
  expect(
    run(1, '{"kind":"agora-local-lane-summary","status":"fail","checks":109,"failed":[]}'),
  ).toBe("inconclusive");
});
