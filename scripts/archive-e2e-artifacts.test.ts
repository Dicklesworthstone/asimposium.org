import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runArtifactArchival } from "./archive-e2e-artifacts";

function setupTempArtifactRoot() {
  const base = mkdtempSync(join(tmpdir(), "asimp-archive-test-"));
  const e2eDir = join(base, "e2e");
  const artifactsDir = join(e2eDir, "artifacts");
  const leasesRoot = join(e2eDir, ".artifact-writer-leases");
  mkdirSync(artifactsDir, { recursive: true });
  mkdirSync(leasesRoot, { recursive: true });

  const artStat = statSync(artifactsDir, { bigint: true });
  const epochName = `dev-${artStat.dev}-ino-${artStat.ino}`;
  const epochDir = join(leasesRoot, epochName);
  mkdirSync(epochDir, { recursive: true });

  return { base, e2eDir, artifactsDir, epochDir, epochName };
}

const HELPER = join(import.meta.dir, "lib", "archive-e2e-artifacts-safe.py");
const FIFTEEN_DAYS_AGO = new Date(Date.now() - 15 * 86_400_000);

/** A run of one nested file. Every part of it is fifteen days old. */
function oldRunIn(artifactsDir: string, name: string) {
  const run = join(artifactsDir, name);
  const logs = join(run, "logs");
  const file = join(logs, "diag.jsonl");
  mkdirSync(logs, { recursive: true });
  writeFileSync(file, '{"status":"pass"}\n');
  for (const path of [file, logs, run]) utimesSync(path, FIFTEEN_DAYS_AGO, FIFTEEN_DAYS_AGO);
  return { run, logs, file };
}

/** The real tool, after one change to Python that stands for a fault or a race. */
function runWith(fault: string, args: readonly string[]) {
  const driver = `import importlib.util, io, os, sys, tarfile
spec = importlib.util.spec_from_file_location("tool", sys.argv[1])
tool = importlib.util.module_from_spec(spec)
spec.loader.exec_module(tool)
${fault}
sys.argv = sys.argv[1:]
sys.exit(tool.main())
`;
  const { status, stdout, stderr } = spawnSync("python3", ["-c", driver, HELPER, ...args], {
    encoding: "utf8",
  });
  return { status, stderr, record: stdout === "" ? undefined : JSON.parse(stdout) };
}

describe("race-safe POSIX openat/O_NOFOLLOW artifact archival (asimposiumorg-rc-artifact-archival-e2e-shims-luqx)", () => {
  test("self-test compiles Python helper cleanly", () => {
    const res = runArtifactArchival({
      root: "/tmp",
      olderThanDays: 7,
      dryRun: true,
      includeProtected: false,
      selfTest: true,
    });
    expect(res.status).toBe(0);
    expect(JSON.parse(res.stdout)).toMatchObject({
      status: "pass",
      code: "ARCHIVAL_SELF_TEST_OK",
      deleted_files: 0,
    });
  });

  test("POSITIVE 1: acquires maintenance fence, verifies closed leases, creates SHA-256-verified archive, skips .sbh-protect, releases fence, and deletes ZERO files (Rule 1)", () => {
    const { base, e2eDir, artifactsDir, epochDir } = setupTempArtifactRoot();

    // Closed writer lease is valid.
    mkdirSync(join(epochDir, "lease-1-1-1-1", "closed"), { recursive: true });

    // Old closed run (15 days old).
    const { run: oldRun } = oldRunIn(artifactsDir, "old-run-20261101");

    // Protected run (.sbh-protect, e.g. retained Chromium 1254 cache) — must be skipped by default!
    const protectedRun = join(artifactsDir, "retained-chromium-1254");
    mkdirSync(protectedRun, { recursive: true });
    writeFileSync(join(protectedRun, ".sbh-protect"), "do not archive\n");
    writeFileSync(join(protectedRun, "bin"), "chrome");
    utimesSync(protectedRun, FIFTEEN_DAYS_AGO, FIFTEEN_DAYS_AGO);

    // Recent run (now) — skipped under --older-than-days 7.
    const recentRun = join(artifactsDir, "recent-run-today");
    mkdirSync(recentRun, { recursive: true });
    writeFileSync(join(recentRun, "fresh.json"), "{}");

    const archiveDest = join(base, "out", "e2e-archive.tar.gz");
    const res = runArtifactArchival({
      root: base,
      dest: archiveDest,
      olderThanDays: 7,
      dryRun: false,
      includeProtected: false,
      selfTest: false,
    });

    expect(res.status, `stderr=${res.stderr}\nstdout=${res.stdout}`).toBe(0);
    const record = JSON.parse(res.stdout);
    expect(record).toMatchObject({
      status: "pass",
      code: "ARTIFACT_ARCHIVAL_VERIFIED_NO_DELETE",
      selected_run_count: 1,
      skipped_protected_count: 1,
      skipped_recent_count: 1,
      file_count: 1,
      deleted_files: 0,
    });
    expect(record.archive_sha256).toMatch(/^[a-f0-9]{64}$/);

    // Maintenance fence released cleanly on exit.
    expect(existsSync(join(e2eDir, ".artifact-maintenance"))).toBe(false);

    // Manifest written and verified.
    const manifest = JSON.parse(readFileSync(`${archiveDest}.sha256.json`, "utf8"));
    expect(manifest.selected_runs).toEqual(["old-run-20261101"]);
    expect(manifest.deleted_files).toBe(0);
    expect(manifest.files_sha256["old-run-20261101/logs/diag.jsonl"]).toMatch(/^[a-f0-9]{64}$/);

    // Rule 1: ALL original source files remain untouched!
    expect(existsSync(join(oldRun, "logs", "diag.jsonl"))).toBe(true);
    expect(existsSync(join(protectedRun, "bin"))).toBe(true);
    expect(existsSync(join(recentRun, "fresh.json"))).toBe(true);
  });

  test("SHOULD-FAIL CONTROL 1: planted open current-epoch writer lease fails closed with exit 78 OPEN_WRITER_LEASE_PRESENT", () => {
    const { base, e2eDir, artifactsDir, epochDir } = setupTempArtifactRoot();
    // Open lease (no `closed/` child!).
    mkdirSync(join(epochDir, "lease-999-1-1-1"), { recursive: true });
    const oldRun = join(artifactsDir, "old-run");
    mkdirSync(oldRun, { recursive: true });
    writeFileSync(join(oldRun, "a.txt"), "hello");

    const archiveDest = join(base, "out", "blocked.tar.gz");
    const res = runArtifactArchival({
      root: base,
      dest: archiveDest,
      olderThanDays: 0,
      dryRun: false,
      includeProtected: false,
      selfTest: false,
    });

    expect(res.status).toBe(78);
    expect(JSON.parse(res.stdout)).toMatchObject({
      status: "blocked",
      code: "OPEN_WRITER_LEASE_PRESENT",
      deleted_files: 0,
    });
    expect(existsSync(archiveDest)).toBe(false);
    expect(existsSync(join(e2eDir, ".artifact-maintenance"))).toBe(false);
  });

  test("SHOULD-FAIL CONTROL 2: planted symlink inside artifact dir fails closed with SYMLINK_TRAVERSAL_REFUSED", () => {
    const { base, e2eDir, artifactsDir } = setupTempArtifactRoot();
    const evilRun = join(artifactsDir, "run-with-symlink");
    mkdirSync(evilRun, { recursive: true });
    symlinkSync("/etc/hostname", join(evilRun, "escape-link"));

    const res = runArtifactArchival({
      root: base,
      olderThanDays: 0,
      dryRun: true,
      includeProtected: false,
      selfTest: false,
    });

    expect(res.status).toBe(1);
    expect(JSON.parse(res.stdout)).toMatchObject({
      status: "fail",
      code: "SYMLINK_TRAVERSAL_REFUSED",
      deleted_files: 0,
    });
    expect(existsSync(join(e2eDir, ".artifact-maintenance"))).toBe(false);
  });

  test("SHOULD-FAIL CONTROL 3: refuses existing maintenance fence or destination inside e2e/artifacts", () => {
    const { base, e2eDir, artifactsDir } = setupTempArtifactRoot();

    // Destination inside e2e/artifacts refused before touching fence.
    const insideDest = runArtifactArchival({
      root: base,
      dest: join(artifactsDir, "bad.tar.gz"),
      olderThanDays: 0,
      dryRun: false,
      includeProtected: false,
      selfTest: false,
    });
    expect(insideDest.status).toBe(64);
    expect(JSON.parse(insideDest.stdout).code).toBe("ARCHIVE_DEST_INSIDE_ARTIFACTS");

    // Pre-existing maintenance fence refused without removing it!
    mkdirSync(join(e2eDir, ".artifact-maintenance"), { mode: 0o700 });
    const fenced = runArtifactArchival({
      root: base,
      olderThanDays: 0,
      dryRun: true,
      includeProtected: false,
      selfTest: false,
    });
    expect(fenced.status).toBe(78);
    expect(JSON.parse(fenced.stdout).code).toBe("MAINTENANCE_FENCE_ALREADY_PRESENT");
    expect(existsSync(join(e2eDir, ".artifact-maintenance"))).toBe(true);
  });

  test.each(["", ".sha256.json"])(
    "an existing <archive>%s is refused and keeps its bytes",
    (suffix) => {
      const { base, e2eDir, artifactsDir } = setupTempArtifactRoot();
      oldRunIn(artifactsDir, "old-run");
      const dest = join(base, "kept.tar.gz");
      writeFileSync(`${dest}${suffix}`, "from an earlier archive\n");
      const args = ["--root", base, "--dest", dest];
      const refused = runWith("", args);
      expect(refused.status, refused.stderr).toBe(64);
      expect(refused.record).toMatchObject({ code: "ARCHIVE_DEST_ALREADY_EXISTS" });
      // Refused before any work: no half of the pair is written beside the old file.
      expect([dest, `${dest}.sha256.json`].filter((path) => existsSync(path))).toEqual([
        `${dest}${suffix}`,
      ]);
      // The same file, but it appears only after the tool has looked for it.
      const raced = runWith(
        "tool.Path.exists = lambda self: False\ntool.Path.is_symlink = lambda self: False",
        args,
      );
      expect(raced.status, raced.stderr).toBe(64);
      expect(raced.record).toMatchObject({ code: "ARCHIVE_DEST_ALREADY_EXISTS" });
      expect(readFileSync(`${dest}${suffix}`, "utf8")).toBe("from an earlier archive\n");
      expect(existsSync(join(e2eDir, ".artifact-maintenance"))).toBe(false);
    },
  );

  test("a run counts as recent while anything in it still changes", () => {
    const { base, artifactsDir } = setupTempArtifactRoot();
    const quiet = oldRunIn(artifactsDir, "quiet");
    const busy = oldRunIn(artifactsDir, "busy");
    const now = new Date();
    utimesSync(busy.file, now, now);
    const { status, stdout, stderr } = runArtifactArchival({
      root: base,
      dest: join(base, "aged.tar.gz"),
      olderThanDays: 7,
      dryRun: false,
      includeProtected: false,
      selfTest: false,
    });
    expect(status, stderr).toBe(0);
    expect(JSON.parse(stdout)).toMatchObject({ selected_run_count: 1, skipped_recent_count: 1 });
    const manifest = JSON.parse(readFileSync(join(base, "aged.tar.gz.sha256.json"), "utf8"));
    expect(manifest.selected_runs).toEqual(["quiet"]);
    expect(existsSync(quiet.file)).toBe(true);
  });

  test("PLANTED: an archive that holds other bytes than its source gets no checksum file", () => {
    const { base, artifactsDir } = setupTempArtifactRoot();
    oldRunIn(artifactsDir, "old-run");
    const dest = join(base, "damaged.tar.gz");
    const { status, record, stderr } = runWith(
      `add = tarfile.TarFile.addfile
tarfile.TarFile.addfile = lambda self, info, stream=None: add(
    self, info, stream and io.BytesIO(bytes(info.size)))`,
      ["--root", base, "--dest", dest],
    );
    expect(status, stderr).toBe(1);
    expect(record).toMatchObject({ code: "ARCHIVE_VERIFICATION_FAILED", deleted_files: 0 });
    expect(existsSync(`${dest}.sha256.json`)).toBe(false);
  });

  test("PLANTED: a file or folder that becomes a symlink after the look at it is refused", () => {
    for (const [regular, outside] of [
      ["regular", "/etc/hostname"],
      ["folder", "/etc"],
    ] as const) {
      const { base, artifactsDir } = setupTempArtifactRoot();
      const run = join(artifactsDir, "run");
      mkdirSync(join(run, "folder"), { recursive: true });
      writeFileSync(join(run, "regular"), "inside");
      symlinkSync(outside, join(run, "swapped"));
      const { status, record, stderr } = runWith(
        `look = os.lstat
os.lstat = lambda path, dir_fd=None: look("${regular}" if path == "swapped" else path, dir_fd=dir_fd)`,
        ["--root", base, "--dry-run", "--older-than-days", "0"],
      );
      expect(status, stderr).toBe(1);
      expect(record, regular).toMatchObject({ code: "SYMLINK_TRAVERSAL_REFUSED" });
    }
  });
});
