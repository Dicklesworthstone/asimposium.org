import { describe, expect, test } from "bun:test";
import { spawn, spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  linkSync,
  lstatSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { S2_COST_RECEIPT_BINDINGS_KEYS, S2_COST_RECEIPT_ROOT_KEYS } from "@asimposium/contracts";
import {
  assertS2TerminalDigestParity,
  buildS2CostMeasurementReceipt,
  outboxAgeEvidence,
  parseS2AbortAcceptance,
  parseS2EventPageResult,
  parseS2OutboxStatus,
  parseS2ReplayResult,
  parseS2StateResult,
  parseS2WriteResult,
  S2_COST_RECEIPT_RELATIVE_PATH,
  S2_OUTBOX_DEADLINE_MS,
  S2_OUTBOX_TERMINAL_OBSERVATION_MS,
  type S2CostReceiptProvenance,
  type S2OutboxStatus,
  type S2SettledWriteResult,
  s2RemainingBudgetMs,
  s2TerminalObservation,
  s2WaitForOutbox,
  writeS2CostMeasurementReceipt,
} from "../../src/krater/s2-client.ts";
import { stripAmbientLsofWarnings } from "../support/lsof-ambient";

const REPOSITORY_ROOT = resolve(import.meta.dir, "../../../..");
const SCRIPT = "scripts/e2e-s2-krater.sh";

describe("S2 accepted pretransaction disconnect witness", () => {
  const requestId = "AB-s2-before-commit-001";
  const witness = {
    request_id: requestId,
    accepted_before_commit: true,
    transaction_entered: false,
  };

  test("accepts the exact pre-transaction request witness", () => {
    expect(parseS2AbortAcceptance(JSON.stringify(witness), requestId)).toEqual(witness);
  });

  test.each([
    "",
    "not JSON",
    "null",
    "[]",
    "{}",
    JSON.stringify({ ...witness, request_id: "another-request" }),
    JSON.stringify({ ...witness, accepted_before_commit: false }),
    JSON.stringify({ ...witness, transaction_entered: true }),
    JSON.stringify({ ...witness, accepted_before_commit: "true" }),
  ])("rejects missing, unrelated or invalid acceptance: %s", (text) => {
    expect(() => parseS2AbortAcceptance(text, requestId)).toThrow("S2_ABORT_ACCEPTANCE_INVALID");
  });
});

/**
 * The declared source list, read out of the harness itself.
 *
 * Tests that assert on closure must read the same array the script hashes, not
 * a copy: a second list here would drift from the first and quietly stop
 * proving anything.
 */
function declaredSourcePaths(): string[] {
  const script = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
  const block = /^readonly -a S2_SOURCE_PATHS=\(\n([\s\S]*?)^\)$/m.exec(script);
  const body = block?.[1];
  if (body === undefined) throw new Error("S2_SOURCE_PATHS array not found in the harness");
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}

/** The expected migration journal, likewise read from the harness. */
function declaredMigrationJournal(): string[] {
  const script = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
  const block = /^readonly -a S2_EXPECTED_MIGRATION_JOURNAL=\(\n([\s\S]*?)^\)$/m.exec(script);
  const body = block?.[1];
  if (body === undefined) throw new Error("S2_EXPECTED_MIGRATION_JOURNAL array not found");
  return body
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith("#"));
}
const REAL_BINDING_INTEGRATION = resolve(
  REPOSITORY_ROOT,
  "apps/wire/test/integration/s2-krater-real-bindings.test.ts",
);
const S2_SHELL_REGRESSION_WATCHDOG_MS = 90_000;
const S2_SHELL_REGRESSION_TEST_TIMEOUT_MS = 120_000;
const CONCURRENT_CONTROLLER_SETUP_MS = 5_000;
const CONCURRENT_PROCESS_GROUP_GRACE_MS = 2_000;
const CONCURRENT_CAPTURE_TEST_TIMEOUT_MS = 25_000;
// A full process-table snapshot can cross five seconds while the lifecycle
// matrix is rapidly forking and reaping. The observer must still fail closed,
// but its finite ceiling needs to sit outside that demonstrated contention.
const S2_LIFECYCLE_PROCESS_SCAN_DEADLINE_MS = 15_000;
// Startup alone exceeded ten seconds on one CPU (txlx). Publishing release
// before any request prevents all four controllers from announcing readiness.
// Once one arrives, keep the overlap window below its 15s release timeout.
const EXIT_RACE_CONTROLLER_STARTUP_MS = 20_000;
const EXIT_RACE_LOAD_BARRIER_WAIT_MS = 10_000;
const LEGACY_POSTCONDITION_LOAD_BARRIER_WAIT_MS = 20_000;
const CONCURRENT_LEGACY_TEST_TIMEOUT_MS =
  CONCURRENT_CONTROLLER_SETUP_MS +
  S2_SHELL_REGRESSION_WATCHDOG_MS +
  CONCURRENT_PROCESS_GROUP_GRACE_MS +
  1_000 + // controller's bounded post-KILL group-settle check
  S2_LIFECYCLE_PROCESS_SCAN_DEADLINE_MS + // one shared retained process-table capture
  10_000; // assertion and scheduler margin
const CONCURRENT_PROCESS_GROUP_RUNNER = String.raw`
  use strict;
  use warnings;
  use Fcntl qw(F_GETFL F_SETFL O_CREAT O_EXCL O_NONBLOCK O_WRONLY);
  use POSIX qw(setsid WNOHANG);
  my $grace_ms = shift @ARGV;
  my $pre_setsid_delay_ms = shift @ARGV;
  my $controller_ready_path = shift @ARGV;
  my $stdout_path = shift @ARGV;
  my $stderr_path = shift @ARGV;
  open STDOUT, ">>", $stdout_path or exit 125;
  open STDERR, ">>", $stderr_path or exit 125;
  select STDERR; $| = 1;
  select STDOUT; $| = 1;
  pipe(my $ready_reader, my $ready_writer) or exit 125;
  pipe(my $go_reader, my $go_writer) or exit 125;
  my $ready_flags = fcntl($ready_reader, F_GETFL, 0);
  defined $ready_flags or exit 125;
  fcntl($ready_reader, F_SETFL, $ready_flags | O_NONBLOCK) or exit 125;
  my $deadline = 0;
  $SIG{TERM} = sub { $deadline = 1; };
  sysopen(my $controller_ready, $controller_ready_path, O_WRONLY | O_CREAT | O_EXCL, 0600)
    or exit 125;
  syswrite($controller_ready, "R", 1) == 1 or exit 125;
  close $controller_ready or exit 125;
  my $child = fork();
  defined $child or exit 125;
  if ($child == 0) {
    close $ready_reader;
    close $go_writer;
    $SIG{TERM} = "DEFAULT";
    $SIG{HUP} = "DEFAULT";
    $SIG{INT} = "DEFAULT";
    select undef, undef, undef, $pre_setsid_delay_ms / 1000 if $pre_setsid_delay_ms > 0;
    setsid() or exit 125;
    getpgrp(0) == $$ or exit 125;
    syswrite($ready_writer, "R", 1) == 1 or exit 125;
    close $ready_writer or exit 125;
    my $go = "";
    sysread($go_reader, $go, 1) == 1 && $go eq "G" or exit 125;
    close $go_reader or exit 125;
    exec @ARGV;
    exit 125;
  }
  close $ready_writer;
  close $go_reader;
  my $group_ready = 0;
  my $go_sent = 0;
  while (1) {
    if (!$group_ready) {
      my $ready = "";
      my $ready_bytes = sysread($ready_reader, $ready, 1);
      if (defined $ready_bytes && $ready_bytes == 1) {
        $ready eq "R" or exit 125;
        $group_ready = 1;
        close $ready_reader or exit 125;
      }
    }
    if ($group_ready && !$go_sent && !$deadline) {
      syswrite($go_writer, "G", 1) == 1 or exit 125;
      close $go_writer or exit 125;
      $go_sent = 1;
    }
    if ($deadline) {
      close $go_writer unless $go_sent;
      my $action;
      if ($group_ready) {
        kill "TERM", -$child;
        $action = "term-then-kill-exact-child-group";
      } else {
        kill "TERM", $child;
        $action = "term-then-kill-exact-child-before-group";
      }
      my $step = ($grace_ms / 1000) / 20;
      for (1 .. 20) { select undef, undef, undef, $step; }
      if ($group_ready) {
        kill "KILL", -$child if kill 0, -$child;
      } else {
        kill "KILL", $child if kill 0, $child;
      }
      waitpid($child, 0);
      if ($group_ready) {
        for (1 .. 20) {
          last unless kill 0, -$child;
          select undef, undef, undef, 0.05;
        }
        if (kill 0, -$child) {
          print STDERR qq({"suite":"s2-concurrent-supervisor","status":"fail","code":"S2_CAPTURE_CLEANUP_INCOMPLETE"}\n);
          exit 125;
        }
      }
      print STDERR qq({"suite":"s2-concurrent-supervisor","status":"fail","code":"S2_CAPTURE_DEADLINE_EXCEEDED","action":"$action"}\n);
      exit 124;
    }
    my $reaped = waitpid($child, WNOHANG);
    if ($reaped == $child) {
      my $status = $?;
      exit(128 + ($status & 127)) if ($status & 127);
      exit($status >> 8);
    }
    select undef, undef, undef, 0.01;
  }
`;

const COST_PROVENANCE: S2CostReceiptProvenance = {
  run_id: "s2-cost-producer",
  revision: "a".repeat(40),
  dirty_state: "clean",
  source_digest: "b".repeat(64),
};

const COST_WRITES: readonly S2SettledWriteResult[] = [
  {
    event_id: "E-s2-001",
    seq: 1,
    idempotent: false,
    pre_cursor: 0,
    post_cursor: 1,
    payload_sha256: "1".repeat(64),
    row_digest: "2".repeat(64),
    build_digest: "3".repeat(64),
    chain_digest: "4".repeat(64),
    chain_version: 2,
    checkpoint_digest: "5".repeat(64),
    write_phase_ms: 1,
    successful_batch_rows_read: 3,
    successful_batch_rows_written: 2,
    successful_batch_sql_ms: 1,
    successful_batch_metric_scope: "settled-db.batch-only",
    failed_retry_batch_metrics: "excluded-d1-error-has-no-meta",
    preflight_rows_read: 4,
    preflight_rows_written: 0,
    preflight_sql_ms: 1,
    preflight_wall_ms: 10,
    preflight_statements: 3,
    preflight_fast_path: true,
    write_claim_wall_ms: 100,
    write_claim_wall_scope: "writeClaim-entry-to-return",
    lock_wait_ms: null,
    retry_count: 0,
    outbox_handoff: "armed",
  },
  {
    event_id: "E-s2-002",
    seq: 2,
    idempotent: false,
    pre_cursor: 1,
    post_cursor: 2,
    payload_sha256: "6".repeat(64),
    row_digest: "7".repeat(64),
    build_digest: "8".repeat(64),
    chain_digest: "9".repeat(64),
    chain_version: 2,
    checkpoint_digest: "a".repeat(64),
    write_phase_ms: 20,
    successful_batch_rows_read: 5,
    successful_batch_rows_written: 4,
    successful_batch_sql_ms: 2,
    successful_batch_metric_scope: "settled-db.batch-only",
    failed_retry_batch_metrics: "excluded-d1-error-has-no-meta",
    preflight_rows_read: 6,
    preflight_rows_written: 1,
    preflight_sql_ms: 2,
    preflight_wall_ms: 5,
    preflight_statements: 4,
    preflight_fast_path: true,
    write_claim_wall_ms: 110,
    write_claim_wall_scope: "writeClaim-entry-to-return",
    lock_wait_ms: null,
    retry_count: 1,
    outbox_handoff: "armed",
  },
  {
    event_id: "E-s2-003",
    seq: 3,
    idempotent: false,
    pre_cursor: 2,
    post_cursor: 3,
    payload_sha256: "b".repeat(64),
    row_digest: "c".repeat(64),
    build_digest: "d".repeat(64),
    chain_digest: "e".repeat(64),
    chain_version: 2,
    checkpoint_digest: "f".repeat(64),
    write_phase_ms: 9,
    successful_batch_rows_read: 7,
    successful_batch_rows_written: 6,
    successful_batch_sql_ms: 3,
    successful_batch_metric_scope: "settled-db.batch-only",
    failed_retry_batch_metrics: "excluded-d1-error-has-no-meta",
    preflight_rows_read: 8,
    preflight_rows_written: 0,
    preflight_sql_ms: 3,
    preflight_wall_ms: 7,
    preflight_statements: 5,
    preflight_fast_path: true,
    write_claim_wall_ms: 90,
    write_claim_wall_scope: "writeClaim-entry-to-return",
    lock_wait_ms: null,
    retry_count: 2,
    outbox_handoff: "armed",
  },
];

const FIRST_COST_WRITE = COST_WRITES[0];
if (FIRST_COST_WRITE === undefined) {
  throw new Error("S2 cost fixture must contain at least one settled write");
}
const VALID_EVENT_DIGESTS = {
  rowDigest: FIRST_COST_WRITE.row_digest,
  chainDigest: FIRST_COST_WRITE.chain_digest,
};
const VALID_REPLAY = {
  matches: true,
  cursor: 1,
  event_count: 1,
  chain_digest: FIRST_COST_WRITE.chain_digest,
  chain_version: 2,
  checkpoint_digest: FIRST_COST_WRITE.checkpoint_digest,
};

interface Run {
  exitCode: number;
  stdout: string;
  stderr: string;
  retainedLogs: string;
}

function ndjsonRecords(run: Run): Array<Record<string, unknown>> {
  return run.stdout
    .split("\n")
    .filter((line) => line.startsWith("{"))
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function typedDiagnosticCodes(run: Run): string[] {
  return Array.from(
    `${run.stdout}\n${run.stderr}`.matchAll(/"code":"([A-Z][A-Z0-9_]{2,95})"/g),
    (match) => match[1] ?? "",
  )
    .filter((code, index, values) => code !== "" && values.indexOf(code) === index)
    .slice(0, 4);
}

function runCaptured(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  deadlineMs: number,
  reusableLogRoot?: string,
  cwdOverride?: string,
): Run {
  const logRoot = reusableLogRoot ?? mkdtempSync(join(tmpdir(), "asimposium-s2-shell-"));
  const stdoutPath = join(logRoot, "stdout.log");
  const stderrPath = join(logRoot, "stderr.log");
  closeSync(openSync(stdoutPath, reusableLogRoot === undefined ? "wx" : "w", 0o600));
  closeSync(openSync(stderrPath, reusableLogRoot === undefined ? "wx" : "w", 0o600));
  const child = spawnSync(
    "perl",
    [
      "-MPOSIX=setsid",
      "-e",
      "setsid() or exit 125; exec @ARGV",
      "--",
      "bash",
      "-c",
      'stdout_path="$1"; stderr_path="$2"; shift 2; exec "$@" >>"$stdout_path" 2>>"$stderr_path"',
      "s2-retained-log-runner",
      stdoutPath,
      stderrPath,
      command,
      ...args,
    ],
    {
      cwd: cwdOverride ?? REPOSITORY_ROOT,
      env: { ...process.env, ...env },
      timeout: deadlineMs,
      // The planted lifecycle modes deliberately signal owned process groups.
      // The Perl wrapper performs the observable setsid(2) before Bash runs,
      // so a regression cannot signal Bun's test runner (or the invoking
      // shell) before it can report the exact terminal record.
    },
  );
  const errorCode =
    child.error === undefined || !("code" in child.error) ? undefined : child.error.code;
  const errorDetail = child.error === undefined ? "" : ` spawn_error=${child.error.message}`;
  const signalDetail = child.signal === null ? "" : ` terminated_by=${child.signal}`;
  return {
    exitCode: child.status ?? (errorCode === "ETIMEDOUT" ? 124 : 125),
    stdout: readFileSync(stdoutPath, "utf8"),
    stderr: `${readFileSync(stderrPath, "utf8")}${signalDetail}${errorDetail} retained_logs=${logRoot}`,
    retainedLogs: logRoot,
  };
}

function runCapturedConcurrently(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  deadlineMs: number,
  preSetsidDelayMs = 0,
): Promise<Run> {
  if (!Number.isInteger(preSetsidDelayMs) || preSetsidDelayMs < 0) {
    throw new Error("concurrent capture pre-setsid delay must be a non-negative integer");
  }
  const logRoot = mkdtempSync(join(tmpdir(), "asimposium-s2-shell-concurrent-"));
  const stdoutPath = join(logRoot, "stdout.log");
  const stderrPath = join(logRoot, "stderr.log");
  const controllerReadyPath = join(logRoot, "controller.ready");
  let stdoutFd: number | undefined;
  let stderrFd: number | undefined;
  let child: ReturnType<typeof spawn>;
  try {
    stdoutFd = openSync(stdoutPath, "wx", 0o600);
    stderrFd = openSync(stderrPath, "wx", 0o600);
    closeSync(stdoutFd);
    stdoutFd = undefined;
    closeSync(stderrFd);
    stderrFd = undefined;
    child = spawn(
      "perl",
      [
        "-e",
        CONCURRENT_PROCESS_GROUP_RUNNER,
        "--",
        String(CONCURRENT_PROCESS_GROUP_GRACE_MS),
        String(preSetsidDelayMs),
        controllerReadyPath,
        stdoutPath,
        stderrPath,
        command,
        ...args,
      ],
      {
        cwd: REPOSITORY_ROOT,
        env: { ...process.env, ...env },
        stdio: "ignore",
      },
    );
  } catch (error) {
    if (stdoutFd !== undefined) closeSync(stdoutFd);
    if (stderrFd !== undefined) closeSync(stderrFd);
    const detail = error instanceof Error ? error.message : String(error);
    return Promise.resolve({
      exitCode: 125,
      stdout: existsSync(stdoutPath) ? readFileSync(stdoutPath, "utf8") : "",
      stderr: `${existsSync(stderrPath) ? readFileSync(stderrPath, "utf8") : ""} spawn_error=${detail} retained_logs=${logRoot}`,
      retainedLogs: logRoot,
    });
  }
  return new Promise((resolveRun) => {
    let childError: Error | undefined;
    let deadlineTriggered = false;
    let deadline: ReturnType<typeof setTimeout> | undefined;
    let readinessPoll: ReturnType<typeof setInterval> | undefined;
    let setupDeadline: ReturnType<typeof setTimeout> | undefined;
    const controllerIsReady = () => {
      try {
        return readFileSync(controllerReadyPath, "utf8") === "R";
      } catch {
        return false;
      }
    };
    const armDeadline = () => {
      if (deadline !== undefined) return;
      if (readinessPoll !== undefined) clearInterval(readinessPoll);
      if (setupDeadline !== undefined) clearTimeout(setupDeadline);
      deadline = setTimeout(() => {
        if (child.exitCode !== null || child.signalCode !== null) return;
        deadlineTriggered = true;
        child.kill("SIGTERM");
      }, deadlineMs);
    };
    readinessPoll = setInterval(() => {
      if (controllerIsReady()) armDeadline();
    }, 10);
    setupDeadline = setTimeout(() => {
      if (controllerIsReady()) {
        armDeadline();
        return;
      }
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
    }, CONCURRENT_CONTROLLER_SETUP_MS);
    child.once("error", (error) => {
      childError = error;
    });
    child.once("close", (status, signal) => {
      if (deadline !== undefined) clearTimeout(deadline);
      if (readinessPoll !== undefined) clearInterval(readinessPoll);
      if (setupDeadline !== undefined) clearTimeout(setupDeadline);
      const errorCode =
        childError === undefined || !("code" in childError) ? undefined : childError.code;
      const errorDetail = childError === undefined ? "" : ` spawn_error=${childError.message}`;
      const signalDetail = signal === null ? "" : ` terminated_by=${signal}`;
      resolveRun({
        exitCode:
          deadlineTriggered && status === 124
            ? 124
            : (status ?? (errorCode === "ETIMEDOUT" ? 124 : 125)),
        stdout: readFileSync(stdoutPath, "utf8"),
        stderr: `${readFileSync(stderrPath, "utf8")}${signalDetail}${errorDetail} retained_logs=${logRoot}`,
        retainedLogs: logRoot,
      });
    });
  });
}

async function runHarness(env: Record<string, string>, deadlineMs: number): Promise<Run> {
  return runCaptured("bash", [SCRIPT], env, deadlineMs);
}

function runHarnessConcurrently(env: Record<string, string>, deadlineMs: number): Promise<Run> {
  return runCapturedConcurrently("bash", [SCRIPT], env, deadlineMs);
}

interface ExitRaceLoadReadyRecord {
  readonly controllerPid: number;
  readonly parentPid: number;
  readonly token: string;
  readonly size: number;
}

function readExitRaceLoadReadyRecord(
  barrierRoot: string,
  token: string,
  size: number,
): ExitRaceLoadReadyRecord | undefined {
  const readyPath = join(barrierRoot, `${token}.ready`);
  if (!existsSync(readyPath)) return undefined;
  const readyStat = lstatSync(readyPath);
  if (!readyStat.isFile() || readyStat.isSymbolicLink()) {
    throw new Error(`exit-race load ready path is not a regular file: ${token}`);
  }
  const match =
    /^exit-race-load-request-observed ([1-9][0-9]*) ([1-9][0-9]*) ([A-Za-z0-9][A-Za-z0-9._-]{0,79}) ([1-9][0-9]?)\n$/u.exec(
      readFileSync(readyPath, "utf8"),
    );
  const controllerPid = Number(match?.[1]);
  const parentPid = Number(match?.[2]);
  const observedToken = match?.[3];
  const observedSize = Number(match?.[4]);
  if (
    match === null ||
    !Number.isSafeInteger(controllerPid) ||
    controllerPid <= 0 ||
    !Number.isSafeInteger(parentPid) ||
    parentPid <= 0 ||
    observedToken !== token ||
    observedSize !== size
  ) {
    throw new Error(`exit-race load ready record is malformed: ${token}`);
  }
  return { controllerPid, parentPid, token: observedToken, size: observedSize };
}

async function waitForExitRaceLoadReadyRecords(
  barrierRoot: string,
  tokens: readonly string[],
): Promise<ExitRaceLoadReadyRecord[]> {
  const startupDeadline = performance.now() + EXIT_RACE_CONTROLLER_STARTUP_MS;
  let overlapDeadline: number | undefined;
  while (performance.now() < (overlapDeadline ?? startupDeadline)) {
    const records = tokens.map((token) =>
      readExitRaceLoadReadyRecord(barrierRoot, token, tokens.length),
    );
    if (records.every((record): record is ExitRaceLoadReadyRecord => record !== undefined)) {
      return records;
    }
    if (overlapDeadline === undefined && records.some((record) => record !== undefined))
      overlapDeadline = performance.now() + EXIT_RACE_LOAD_BARRIER_WAIT_MS;
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
  }
  const visibleTokens = tokens.filter(
    (token) => readExitRaceLoadReadyRecord(barrierRoot, token, tokens.length) !== undefined,
  );
  throw new Error(
    `exit-race load barrier timed out: ready=${visibleTokens.length}/${tokens.length}; ` +
      `phase=${overlapDeadline === undefined ? "startup" : "overlap"}; ` +
      `tokens=${visibleTokens.join(",") || "none"}`,
  );
}

interface LegacyPostconditionLoadReadyRecord {
  readonly controllerPid: number;
  readonly parentPid: number;
  readonly residualPgid: number;
  readonly token: string;
  readonly size: number;
}

function readLegacyPostconditionLoadReadyRecord(
  barrierRoot: string,
  token: string,
  size: number,
): LegacyPostconditionLoadReadyRecord | undefined {
  const readyPath = join(barrierRoot, `${token}.ready`);
  if (!existsSync(readyPath)) return undefined;
  const readyStat = lstatSync(readyPath);
  if (!readyStat.isFile() || readyStat.isSymbolicLink()) {
    throw new Error(`legacy postcondition ready path is not a regular file: ${token}`);
  }
  const match =
    /^legacy-postcondition-ready ([1-9][0-9]*) ([1-9][0-9]*) ([1-9][0-9]*) ([A-Za-z0-9][A-Za-z0-9._-]{0,79}) ([1-9][0-9]?)\n$/u.exec(
      readFileSync(readyPath, "utf8"),
    );
  const controllerPid = Number(match?.[1]);
  const parentPid = Number(match?.[2]);
  const residualPgid = Number(match?.[3]);
  const observedToken = match?.[4];
  const observedSize = Number(match?.[5]);
  if (
    match === null ||
    !Number.isSafeInteger(controllerPid) ||
    controllerPid <= 0 ||
    !Number.isSafeInteger(parentPid) ||
    parentPid <= 0 ||
    !Number.isSafeInteger(residualPgid) ||
    residualPgid <= 0 ||
    observedToken !== token ||
    observedSize !== size
  ) {
    throw new Error(`legacy postcondition ready record is malformed: ${token}`);
  }
  return {
    controllerPid,
    parentPid,
    residualPgid,
    token: observedToken,
    size: observedSize,
  };
}

async function waitForLegacyPostconditionLoadReadyRecords(
  barrierRoot: string,
  tokens: readonly string[],
  deadlineMs: number,
): Promise<LegacyPostconditionLoadReadyRecord[]> {
  const deadline = Date.now() + deadlineMs;
  while (Date.now() < deadline) {
    const records = tokens.map((token) =>
      readLegacyPostconditionLoadReadyRecord(barrierRoot, token, tokens.length),
    );
    if (
      records.every((record): record is LegacyPostconditionLoadReadyRecord => record !== undefined)
    ) {
      return records;
    }
    await new Promise<void>((resolveWait) => setTimeout(resolveWait, 10));
  }
  const visibleTokens = tokens.filter(
    (token) =>
      readLegacyPostconditionLoadReadyRecord(barrierRoot, token, tokens.length) !== undefined,
  );
  throw new Error(
    `legacy postcondition load barrier timed out: ready=${visibleTokens.length}/${tokens.length}; ` +
      `tokens=${visibleTokens.join(",") || "none"}`,
  );
}

/**
 * The fast shell matrix needs byte-complete terminal records from each short
 * child. Bun's asynchronous pipe wrapper has intermittently returned two empty
 * strings for a zero-exit child under `bun test`; the synchronous subprocess
 * API waits for the process as one bounded operation while the shell writes to
 * private retained logs. This keeps a byte-complete detailed failure record
 * even when the test runner discards the child's in-memory pipes.
 */
function runHarnessSync(env: Record<string, string>, deadlineMs: number): Run {
  return runCaptured("bash", [SCRIPT], env, deadlineMs);
}

interface ProcessTableCapture {
  readonly status: number | null;
  readonly signal: NodeJS.Signals | null;
  readonly error?: Error;
  readonly stdout: string;
}

let reusableProcessTableLogRoot: string | undefined;

function processTableLogRoot(): string {
  reusableProcessTableLogRoot ??= mkdtempSync(join(tmpdir(), "asimposium-s2-process-table-"));
  return reusableProcessTableLogRoot;
}

interface S2LifecycleProcessRow {
  readonly pid: number;
  readonly pgid: number;
  readonly parentPid: number;
  readonly status: string;
  readonly command: string;
  readonly identity: string;
}

function parseS2LifecycleProcessRows(snapshot: ProcessTableCapture): S2LifecycleProcessRow[] {
  const errorCode =
    snapshot.error !== undefined &&
    "code" in snapshot.error &&
    typeof snapshot.error.code === "string"
      ? snapshot.error.code
      : "none";
  if (snapshot.error !== undefined || snapshot.signal !== null || snapshot.status !== 0) {
    throw new Error(
      `S2 lifecycle process scan failed: status=${snapshot.status ?? "null"} signal=${snapshot.signal ?? "none"} code=${errorCode}`,
    );
  }
  const lines = snapshot.stdout.split("\n").filter((line) => line.trim() !== "");
  if (lines.length === 0) {
    throw new Error("S2 lifecycle process scan failed: process-table output empty");
  }
  return lines.map((line) => {
    const [pidText, pgidText, parentPidText, status, ...commandParts] = line.trim().split(/\s+/u);
    const pid = Number(pidText);
    const pgid = Number(pgidText);
    const parentPid = Number(parentPidText);
    if (
      !Number.isSafeInteger(pid) ||
      pid <= 0 ||
      !Number.isSafeInteger(pgid) ||
      pgid < 0 ||
      !Number.isSafeInteger(parentPid) ||
      parentPid < 0 ||
      status === undefined ||
      status === "" ||
      commandParts.length === 0
    ) {
      throw new Error("S2 lifecycle process scan failed: malformed process-table row");
    }
    return {
      pid,
      pgid,
      parentPid,
      status,
      command: commandParts.join(" "),
      identity: `${pid} ${pgid} ${parentPid} ${status}`,
    };
  });
}

function parseS2LifecycleProcessTable(runId: string, snapshot: ProcessTableCapture): string[] {
  // Command text proves ownership but can also contain caller-supplied arguments.
  // Return only the non-sensitive process identity fields used in diagnostics.
  return parseS2LifecycleProcessRows(snapshot)
    .filter((row) => row.command.includes(`e2e/artifacts/s2-krater/${runId}/`))
    .map((row) => row.identity);
}

function validatedProcessTableCapture(scan: Run): ProcessTableCapture {
  const freezeReusableSlot = () => {
    if (scan.retainedLogs === reusableProcessTableLogRoot) {
      reusableProcessTableLogRoot = undefined;
    }
  };
  if (readFileSync(join(scan.retainedLogs, "stderr.log"), "utf8") !== "") {
    freezeReusableSlot();
    throw new Error("S2 lifecycle process scan failed: scanner stderr was non-empty");
  }
  const snapshot = {
    status: scan.exitCode,
    signal: null,
    stdout: scan.stdout,
  } satisfies ProcessTableCapture;
  try {
    parseS2LifecycleProcessRows(snapshot);
  } catch (error) {
    // Freeze the exact failed bytes in their private directory. A later scan
    // gets a new slot instead of overwriting the only useful failure evidence.
    freezeReusableSlot();
    throw error;
  }
  return snapshot;
}

function captureS2LifecycleProcessTable(): ProcessTableCapture {
  // Bun can report a zero-exit synchronous child with empty in-memory pipes.
  // One private reusable slot makes the scan byte-complete without retaining a
  // new directory for every successful probe. Invalid bytes freeze the slot.
  return validatedProcessTableCapture(
    runCaptured(
      "/bin/ps",
      ["-axo", "pid=,pgid=,ppid=,stat=,command="],
      {},
      S2_LIFECYCLE_PROCESS_SCAN_DEADLINE_MS,
      processTableLogRoot(),
    ),
  );
}

function liveS2LifecycleProcesses(runId: string): string[] {
  return parseS2LifecycleProcessTable(runId, captureS2LifecycleProcessTable());
}

interface RetainedPostReleaseControllerOwner {
  readonly controllerPid: number;
  readonly parentPid: number;
  readonly childRunId: string;
  readonly marker: string;
}

interface RetainedPostReleaseControllerOwners {
  readonly owners: RetainedPostReleaseControllerOwner[];
  readonly failures: Error[];
}

function collectRetainedPostReleaseControllerOwners(
  runId: string,
): RetainedPostReleaseControllerOwners {
  const main = resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "main");
  const owners: RetainedPostReleaseControllerOwner[] = [];
  const failures: Error[] = [];
  let ownerNames: string[] = [];
  try {
    const mainStat = lstatSync(main);
    if (!mainStat.isDirectory() || mainStat.isSymbolicLink()) {
      throw new Error(`retained controller state is not a regular directory: ${runId}`);
    }
    ownerNames = readdirSync(main)
      .filter((name) => name.endsWith(".status.controller-owner"))
      .sort();
  } catch (error) {
    failures.push(error instanceof Error ? error : new Error(String(error)));
  }
  for (const name of ownerNames) {
    try {
      const ownerPath = resolve(main, name);
      const ownerStat = lstatSync(ownerPath);
      if (!ownerStat.isFile() || ownerStat.isSymbolicLink()) {
        throw new Error(`retained controller owner is not a regular file: ${runId}/${name}`);
      }
      const match =
        /^controller-owner ([1-9][0-9]*) ([1-9][0-9]*) (s2-post-release-controller-(s2u-[a-f0-9]{48}))\n$/u.exec(
          readFileSync(ownerPath, "utf8"),
        );
      const controllerPid = Number(match?.[1]);
      const parentPid = Number(match?.[2]);
      const marker = match?.[3];
      const childRunId = match?.[4];
      if (
        match === null ||
        !Number.isSafeInteger(controllerPid) ||
        controllerPid <= 0 ||
        !Number.isSafeInteger(parentPid) ||
        parentPid <= 0 ||
        marker === undefined ||
        childRunId === undefined
      ) {
        throw new Error(`malformed retained controller owner record: ${runId}/${name}`);
      }
      owners.push({ controllerPid, parentPid, childRunId, marker });
    } catch (error) {
      failures.push(error instanceof Error ? error : new Error(String(error)));
    }
  }
  return { owners, failures };
}

function retainedPostReleaseControllerRunIds(runId: string): string[] {
  const retained = collectRetainedPostReleaseControllerOwners(runId);
  if (retained.failures.length !== 0) {
    throw new AggregateError(
      retained.failures,
      `retained controller owner parsing failed: ${runId}`,
    );
  }
  return retained.owners.map((owner) => owner.childRunId);
}

interface S2LifecycleProcessSelector {
  readonly label: string;
  readonly matches: (row: S2LifecycleProcessRow) => boolean;
}

function s2FixtureSurvivorSelectors(
  runId: string,
  owners: readonly RetainedPostReleaseControllerOwner[],
  ready: ExitRaceLoadReadyRecord | undefined,
): S2LifecycleProcessSelector[] {
  const selectors: S2LifecycleProcessSelector[] = [
    {
      label: `parent-run:${runId}`,
      matches: (row) => row.command.includes(`e2e/artifacts/s2-krater/${runId}/`),
    },
  ];
  for (const owner of owners) {
    selectors.push(
      {
        label: `child-run:${owner.childRunId}`,
        matches: (row) => row.command.includes(`e2e/artifacts/s2-krater/${owner.childRunId}/`),
      },
      {
        label: `controller-marker:${owner.marker}`,
        matches: (row) => row.command.includes(owner.marker),
      },
      {
        label: `controller-pid:${owner.controllerPid}`,
        matches: (row) => row.pid === owner.controllerPid,
      },
    );
  }
  if (ready !== undefined) {
    selectors.push(
      {
        label: `ready-controller-pid:${ready.controllerPid}`,
        matches: (row) => row.pid === ready.controllerPid,
      },
      {
        label: `ready-parent-pid:${ready.parentPid}`,
        matches: (row) => row.pid === ready.parentPid,
      },
    );
  }
  return selectors;
}

function matchS2FixtureSurvivors(
  rows: readonly S2LifecycleProcessRow[],
  selectors: readonly S2LifecycleProcessSelector[],
): string[] {
  return Array.from(
    new Set(
      selectors.flatMap((selector) =>
        rows
          .filter((row) => selector.matches(row))
          .map((row) => `${selector.label}=${row.identity}`),
      ),
    ),
  );
}

function scanS2FixtureAndRetainedControllersForSurvivors(
  runId: string,
  sharedRows: readonly S2LifecycleProcessRow[],
  ready: ExitRaceLoadReadyRecord | undefined,
  sharedSnapshotFailure?: Error,
): string[] {
  const retained = collectRetainedPostReleaseControllerOwners(runId);
  const failures = [...retained.failures];
  if (retained.owners.length !== 1) {
    failures.push(
      new Error(
        `expected one retained controller owner record: run_id=${runId} observed=${retained.owners.length}`,
      ),
    );
  }

  const survivors =
    sharedSnapshotFailure === undefined
      ? matchS2FixtureSurvivors(
          sharedRows,
          s2FixtureSurvivorSelectors(runId, retained.owners, ready),
        )
      : [];
  if (sharedSnapshotFailure !== undefined) failures.push(sharedSnapshotFailure);
  if (failures.length !== 0) {
    if (survivors.length !== 0) {
      failures.push(new Error(`S2 shell regression left survivors: ${survivors.join(" | ")}`));
    }
    throw new AggregateError(
      failures,
      `retained controller survivor proof failed: run_id=${runId}; ` +
        `survivors=${survivors.join(" | ") || "none"}`,
    );
  }
  return survivors;
}

function assertRetainedControllerOwnerMatchesReadyRecord(
  runId: string,
  ready: ExitRaceLoadReadyRecord | undefined,
): void {
  const retained = collectRetainedPostReleaseControllerOwners(runId);
  const failures = [...retained.failures];
  if (ready === undefined) {
    failures.push(new Error(`exit-race ready record missing: run_id=${runId}`));
  }
  if (retained.owners.length !== 1) {
    failures.push(
      new Error(
        `expected one retained controller owner record: run_id=${runId} observed=${retained.owners.length}`,
      ),
    );
  }
  const owner = retained.owners[0];
  if (owner !== undefined && ready !== undefined) {
    if (owner.controllerPid !== ready.controllerPid) {
      failures.push(
        new Error(
          `retained controller PID differs from ready record: run_id=${runId} ` +
            `owner=${owner.controllerPid} ready=${ready.controllerPid}`,
        ),
      );
    }
    if (owner.parentPid !== ready.parentPid) {
      failures.push(
        new Error(
          `retained parent PID differs from ready record: run_id=${runId} ` +
            `owner=${owner.parentPid} ready=${ready.parentPid}`,
        ),
      );
    }
  }
  if (failures.length !== 0) {
    throw new AggregateError(failures, `retained controller owner binding failed: ${runId}`);
  }
}

function liveProcessesContainingMarker(marker: string): string[] {
  const scan = captureS2LifecycleProcessTable();
  const rows = parseS2LifecycleProcessTable("marker-scan-never-matches-a-path", scan);
  if (rows.length !== 0) throw new Error("generic marker scan sentinel unexpectedly matched");
  return scan.stdout
    .split("\n")
    .filter((line) => line.includes(marker))
    .map((line) => line.trim().split(/\s+/u).slice(0, 4).join(" "));
}

async function probeRealBindingCapability(): Promise<Run> {
  const { S2_RUN_REAL_BINDING_INTEGRATION: _authority, ...environment } = process.env;
  return runCaptured(
    "bun",
    ["apps/wire/test/integration/s2-krater-real-bindings.test.ts", "--capability-probe"],
    environment,
    30_000,
  );
}

describe("S2 to S7 normalized cost receipt", () => {
  test("S2 response parsers retain only exact sequence and cursor values", () => {
    const maximum = Number.MAX_SAFE_INTEGER;
    const validWrite = {
      ...FIRST_COST_WRITE,
      seq: maximum,
      pre_cursor: maximum - 1,
      post_cursor: maximum,
    };
    expect(parseS2WriteResult(validWrite)).toMatchObject({
      seq: maximum,
      pre_cursor: maximum - 1,
      post_cursor: maximum,
    });
    expect(
      parseS2StateResult({
        cursor: maximum,
        counts: {
          events: 0,
          event_chain_v2: 0,
          integrity_checkpoints: 0,
          checkpoint_chain_v2: 0,
        },
        chain_digest: "a".repeat(64),
        chain_version: 2,
        checkpoint_digest: null,
        checkpoint_mode: "unsigned-v0",
      }),
    ).toMatchObject({ cursor: maximum });
    expect(
      parseS2EventPageResult({
        events: [{ seq: maximum, chainVersion: 2, ...VALID_EVENT_DIGESTS }],
        next_cursor: maximum,
        has_more: false,
      }),
    ).toMatchObject({ sequences: [maximum], nextCursor: maximum, hasMore: false });

    for (const invalid of [maximum + 1, 1.5]) {
      expect(() => parseS2WriteResult({ ...validWrite, seq: invalid })).toThrow(
        "S2_RESPONSE_INVALID",
      );
      expect(() =>
        parseS2StateResult({
          cursor: invalid,
          counts: {
            events: 0,
            event_chain_v2: 0,
            integrity_checkpoints: 0,
            checkpoint_chain_v2: 0,
          },
          chain_digest: "a".repeat(64),
          chain_version: 2,
          checkpoint_digest: null,
          checkpoint_mode: "unsigned-v0",
        }),
      ).toThrow("S2_RESPONSE_INVALID");
      expect(() =>
        parseS2EventPageResult({
          events: [{ seq: invalid, chainVersion: 2, ...VALID_EVENT_DIGESTS }],
          next_cursor: invalid,
          has_more: false,
        }),
      ).toThrow("S2_RESPONSE_INVALID");
    }
  });

  // 9yv2: each union guard returns its CONSTANT rather than the value it just
  // validated, so deleting a guard does not fail to typecheck — it silently
  // rewrites a wrong wire value into the expected one. Nothing below asserts a
  // shape the parsers already reject for another reason: every input is the
  // valid fixture with exactly one field changed, and each positive control is
  // asserted first so a refusal is caused by that one axis.
  test("PLANTED: S2 parsers refuse laundered unions, non-string digests, and omitted nullables", () => {
    const validState = {
      cursor: 1,
      counts: {
        events: 1,
        event_chain_v2: 1,
        integrity_checkpoints: 1,
        checkpoint_chain_v2: 1,
      },
      chain_digest: "4".repeat(64),
      chain_version: 2,
      checkpoint_digest: null,
      checkpoint_mode: "unsigned-v0",
    };

    // Positive controls: the measured values, and the lawful `null` observation
    // that must stay distinguishable from an absent field.
    expect(parseS2WriteResult({ ...FIRST_COST_WRITE })).toMatchObject({
      chain_digest: "4".repeat(64),
      successful_batch_metric_scope: "settled-db.batch-only",
      failed_retry_batch_metrics: "excluded-d1-error-has-no-meta",
      successful_batch_sql_ms: 1,
      preflight_sql_ms: 1,
    });
    expect(
      parseS2WriteResult({ ...FIRST_COST_WRITE, successful_batch_sql_ms: null }),
    ).toMatchObject({ successful_batch_sql_ms: null });
    // `preflight_sql_ms` carries the same `number | null` contract on its own
    // branch. Varied alone, with successful_batch_sql_ms left measured, so
    // neither field's proof can stand in for the other's.
    expect(parseS2WriteResult({ ...FIRST_COST_WRITE, preflight_sql_ms: null })).toMatchObject({
      successful_batch_sql_ms: 1,
      preflight_sql_ms: null,
    });
    expect(parseS2StateResult({ ...validState })).toMatchObject({
      chain_digest: "4".repeat(64),
      checkpoint_digest: null,
      checkpoint_mode: "unsigned-v0",
    });

    // A wrong union value must refuse, never be rewritten to the constant.
    expect(() =>
      parseS2WriteResult({
        ...FIRST_COST_WRITE,
        successful_batch_metric_scope: "settled-db.batch-and-preflight",
      }),
    ).toThrow("S2_RESPONSE_INVALID");
    expect(() =>
      parseS2WriteResult({
        ...FIRST_COST_WRITE,
        failed_retry_batch_metrics: "included-d1-error-meta",
      }),
    ).toThrow("S2_RESPONSE_INVALID");
    expect(() => parseS2StateResult({ ...validState, checkpoint_mode: "signed-v1" })).toThrow(
      "S2_CHECKPOINT_MODE_INVALID",
    );

    // `chain_digest` is a string in both parsers that carry it. A null, a
    // number and an object each have to refuse, so a loosened check cannot
    // pass one shape by accident.
    for (const invalid of [null, 4, {}]) {
      expect(() => parseS2WriteResult({ ...FIRST_COST_WRITE, chain_digest: invalid })).toThrow(
        "S2_RESPONSE_INVALID",
      );
      expect(() => parseS2StateResult({ ...validState, chain_digest: invalid })).toThrow(
        "S2_RESPONSE_INVALID",
      );
    }

    // An explicit `null` is a measurement; an OMITTED key is a different fact
    // and must refuse. This is exactly what `=== null` enforces and what a
    // loosened `== null` would silently accept.
    const { successful_batch_sql_ms: _measured, ...writeWithoutSqlMs } = FIRST_COST_WRITE;
    expect(() => parseS2WriteResult(writeWithoutSqlMs)).toThrow("S2_RESPONSE_INVALID");
    // Omitting only `preflight_sql_ms` leaves `successful_batch_sql_ms`
    // measured, so this refusal is attributable to the preflight branch alone
    // and cannot be satisfied by the sibling guard.
    const { preflight_sql_ms: _preflight, ...writeWithoutPreflightSqlMs } = FIRST_COST_WRITE;
    expect(() => parseS2WriteResult(writeWithoutPreflightSqlMs)).toThrow("S2_RESPONSE_INVALID");
    const { checkpoint_digest: _checkpoint, ...stateWithoutCheckpoint } = validState;
    expect(() => parseS2StateResult(stateWithoutCheckpoint)).toThrow("S2_RESPONSE_INVALID");
  });

  test("PLANTED: S2 v2 responses refuse missing, downgraded, and malformed integrity fields", () => {
    const validState = {
      cursor: 1,
      counts: {
        events: 1,
        event_chain_v2: 1,
        integrity_checkpoints: 1,
        checkpoint_chain_v2: 1,
      },
      chain_digest: "4".repeat(64),
      chain_version: 2,
      checkpoint_digest: "5".repeat(64),
      checkpoint_mode: "unsigned-v0",
    };
    expect(parseS2WriteResult({ ...FIRST_COST_WRITE }).chain_version).toBe(2);
    expect(parseS2StateResult(validState).chain_version).toBe(2);
    expect(
      parseS2EventPageResult({
        events: [{ seq: 1, chainVersion: 2, ...VALID_EVENT_DIGESTS }],
        next_cursor: 1,
        has_more: false,
      }),
    ).toMatchObject({ sequences: [1], nextCursor: 1, hasMore: false });

    for (const invalid of [undefined, null, 1, 3]) {
      expect(() => parseS2WriteResult({ ...FIRST_COST_WRITE, chain_version: invalid })).toThrow(
        "S2_CHAIN_VERSION_INVALID",
      );
      expect(() => parseS2StateResult({ ...validState, chain_version: invalid })).toThrow(
        "S2_CHAIN_VERSION_INVALID",
      );
      expect(() =>
        parseS2EventPageResult({
          events: [{ seq: 1, chainVersion: invalid, ...VALID_EVENT_DIGESTS }],
          next_cursor: 1,
          has_more: false,
        }),
      ).toThrow("S2_CHAIN_VERSION_INVALID");
      expect(() => parseS2ReplayResult({ ...VALID_REPLAY, chain_version: invalid })).toThrow(
        "S2_CHAIN_VERSION_INVALID",
      );
    }

    for (const invalid of ["A".repeat(64), "0".repeat(63), "0".repeat(65), "g".repeat(64)]) {
      for (const field of [
        "payload_sha256",
        "row_digest",
        "build_digest",
        "chain_digest",
        "checkpoint_digest",
      ] as const) {
        expect(() => parseS2WriteResult({ ...FIRST_COST_WRITE, [field]: invalid })).toThrow(
          "S2_RESPONSE_INVALID",
        );
      }
      expect(() => parseS2StateResult({ ...validState, chain_digest: invalid })).toThrow(
        "S2_RESPONSE_INVALID",
      );
      expect(() => parseS2StateResult({ ...validState, checkpoint_digest: invalid })).toThrow(
        "S2_RESPONSE_INVALID",
      );
      expect(() =>
        parseS2EventPageResult({
          events: [{ seq: 1, chainVersion: 2, ...VALID_EVENT_DIGESTS, rowDigest: invalid }],
          next_cursor: 1,
          has_more: false,
        }),
      ).toThrow("S2_RESPONSE_INVALID");
      expect(() =>
        parseS2EventPageResult({
          events: [{ seq: 1, chainVersion: 2, ...VALID_EVENT_DIGESTS, chainDigest: invalid }],
          next_cursor: 1,
          has_more: false,
        }),
      ).toThrow("S2_RESPONSE_INVALID");
      expect(() => parseS2ReplayResult({ ...VALID_REPLAY, chain_digest: invalid })).toThrow(
        "S2_RESPONSE_INVALID",
      );
      expect(() => parseS2ReplayResult({ ...VALID_REPLAY, checkpoint_digest: invalid })).toThrow(
        "S2_RESPONSE_INVALID",
      );
    }

    for (const table of [
      "events",
      "event_chain_v2",
      "integrity_checkpoints",
      "checkpoint_chain_v2",
    ] as const) {
      const { [table]: _missing, ...withoutTable } = validState.counts;
      expect(() => parseS2StateResult({ ...validState, counts: withoutTable })).toThrow(
        "S2_RESPONSE_INVALID",
      );
      for (const invalid of [-1, 0.5, "1"]) {
        expect(() =>
          parseS2StateResult({
            ...validState,
            counts: { ...validState.counts, [table]: invalid },
          }),
        ).toThrow("S2_RESPONSE_INVALID");
      }
    }
  });

  test("PLANTED: S2 terminal digest parity refuses one valid-shaped disagreement per layer", () => {
    const write = parseS2WriteResult({ ...FIRST_COST_WRITE });
    const page = parseS2EventPageResult({
      events: [{ seq: 1, chainVersion: 2, ...VALID_EVENT_DIGESTS }],
      next_cursor: 1,
      has_more: false,
    });
    const event = page.events[0];
    if (event === undefined) throw new Error("positive-control event missing");
    const state = parseS2StateResult({
      cursor: 1,
      counts: {
        events: 1,
        event_chain_v2: 1,
        integrity_checkpoints: 1,
        checkpoint_chain_v2: 1,
      },
      chain_digest: FIRST_COST_WRITE.chain_digest,
      chain_version: 2,
      checkpoint_digest: FIRST_COST_WRITE.checkpoint_digest,
      checkpoint_mode: "unsigned-v0",
    });
    const replay = parseS2ReplayResult({ ...VALID_REPLAY });
    expect(() => assertS2TerminalDigestParity(write, event, state, replay)).not.toThrow();

    const changed = "6".repeat(64);
    expect(() => assertS2TerminalDigestParity(write, { ...event, seq: 2 }, state, replay)).toThrow(
      "S2_TERMINAL_SEQUENCE_MISMATCH",
    );
    expect(() =>
      assertS2TerminalDigestParity(write, { ...event, row_digest: changed }, state, replay),
    ).toThrow("S2_V2_ROW_DIGEST_MISMATCH");
    expect(() =>
      assertS2TerminalDigestParity(write, { ...event, chain_digest: changed }, state, replay),
    ).toThrow("S2_V2_CHAIN_DIGEST_MISMATCH");
    expect(() =>
      assertS2TerminalDigestParity(write, event, { ...state, chain_digest: changed }, replay),
    ).toThrow("S2_V2_CHAIN_DIGEST_MISMATCH");
    expect(() =>
      assertS2TerminalDigestParity(write, event, state, { ...replay, chain_digest: changed }),
    ).toThrow("S2_V2_CHAIN_DIGEST_MISMATCH");
    expect(() =>
      assertS2TerminalDigestParity(write, event, { ...state, checkpoint_digest: changed }, replay),
    ).toThrow("S2_V2_CHECKPOINT_DIGEST_MISMATCH");
    expect(() =>
      assertS2TerminalDigestParity(write, event, state, {
        ...replay,
        checkpoint_digest: changed,
      }),
    ).toThrow("S2_V2_CHECKPOINT_DIGEST_MISMATCH");
  });

  // 9yv2: `outbox_handoff` is the fourth union guard. Unlike its siblings it
  // returns the value it validated rather than a constant, so a deleted guard
  // passes a wire string through instead of laundering it into an expected
  // one — a milder failure, and until now an unproven one. Both halves are
  // load-bearing: each lawful state is asserted to survive AS ITSELF, so
  // dropping any single clause from the guard (which would make that one state
  // refuse) is red, and the invalid string covers deleting or widening the
  // guard outright.
  test("PLANTED: S2 write parsing admits exactly the three outbox handoff states", () => {
    for (const handoff of ["armed", "deferred", "unavailable"] as const) {
      expect(parseS2WriteResult({ ...FIRST_COST_WRITE, outbox_handoff: handoff })).toMatchObject({
        outbox_handoff: handoff,
      });
    }
    expect(() => parseS2WriteResult({ ...FIRST_COST_WRITE, outbox_handoff: "queued" })).toThrow(
      "S2_RESPONSE_INVALID",
    );
  });

  test("PLANTED: S2 retains honest outbox-age evidence and rejects incoherent polarity", () => {
    const threshold = 300_000;
    const base = {
      active: 0,
      pending: 1,
      alarm_at: null,
      owner_acquisitions: 1,
      max_active: 1,
      recovered_ownerships: 0,
      delivery_attempts: 1,
      delivered: 0,
      quarantined: 0,
      failures: 0,
      last_backoff_ms: null,
      last_quarantine_code: null,
      last_phase: "idle",
      oldest_pending_age_alert_threshold_ms: threshold,
    };

    const belowThreshold = parseS2OutboxStatus({
      ...base,
      oldest_pending_age_ms: threshold - 1,
      oldest_pending_age_status: "measured",
      oldest_pending_age_alert: "below-threshold",
    });
    expect(belowThreshold).toMatchObject({ oldest_pending_age_alert: "below-threshold" });
    expect(outboxAgeEvidence(belowThreshold)).toEqual({
      oldest_pending_age_ms: threshold - 1,
      oldest_pending_age_status: "measured",
      oldest_pending_age_alert: "below-threshold",
      oldest_pending_age_alert_threshold_ms: threshold,
    });
    expect(
      parseS2OutboxStatus({
        ...base,
        oldest_pending_age_ms: threshold,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: "at-or-above-threshold",
      }),
    ).toMatchObject({ oldest_pending_age_alert: "at-or-above-threshold" });
    expect(
      parseS2OutboxStatus({
        ...base,
        oldest_pending_age_ms: threshold + 1,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: "at-or-above-threshold",
      }),
    ).toMatchObject({ oldest_pending_age_alert: "at-or-above-threshold" });
    expect(
      parseS2OutboxStatus({
        ...base,
        oldest_pending_age_ms: null,
        oldest_pending_age_status: "degraded-future-timestamp",
        oldest_pending_age_alert: "degraded",
      }),
    ).toMatchObject({
      oldest_pending_age_ms: null,
      oldest_pending_age_status: "degraded-future-timestamp",
      oldest_pending_age_alert: "degraded",
    });

    expect(
      parseS2OutboxStatus({
        ...base,
        pending: 0,
        oldest_pending_age_ms: 0,
        oldest_pending_age_status: "empty",
        oldest_pending_age_alert: "not-pending",
      }),
    ).toMatchObject({
      oldest_pending_age_ms: 0,
      oldest_pending_age_status: "empty",
      oldest_pending_age_alert: "not-pending",
    });

    for (const invalid of [
      {
        ...base,
        oldest_pending_age_ms: threshold,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: "below-threshold",
      },
      {
        ...base,
        oldest_pending_age_ms: 0,
        oldest_pending_age_status: "degraded-invalid-timestamp",
        oldest_pending_age_alert: "degraded",
      },
      {
        ...base,
        oldest_pending_age_ms: 1.5,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: "below-threshold",
      },
      {
        ...base,
        oldest_pending_age_status: "degraded-invalid-timestamp",
        oldest_pending_age_alert: "degraded",
      },
      {
        ...base,
        oldest_pending_age_ms: threshold,
        oldest_pending_age_status: 1,
        oldest_pending_age_alert: "at-or-above-threshold",
      },
      {
        ...base,
        oldest_pending_age_ms: threshold,
        oldest_pending_age_status: "unknown",
        oldest_pending_age_alert: "at-or-above-threshold",
      },
      {
        ...base,
        oldest_pending_age_ms: threshold,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: null,
      },
      {
        ...base,
        oldest_pending_age_ms: threshold,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: "unknown",
      },
      {
        ...base,
        oldest_pending_age_ms: threshold,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: "at-or-above-threshold",
        oldest_pending_age_alert_threshold_ms: 0,
      },
      {
        ...base,
        oldest_pending_age_ms: threshold,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: "at-or-above-threshold",
        oldest_pending_age_alert_threshold_ms: 1.5,
      },
      {
        ...base,
        oldest_pending_age_ms: threshold,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: "at-or-above-threshold",
        oldest_pending_age_alert_threshold_ms: "300000",
      },
    ]) {
      expect(() => parseS2OutboxStatus(invalid)).toThrow("S2_RESPONSE_INVALID");
    }

    const client = readFileSync(
      resolve(REPOSITORY_ROOT, "apps/wire/src/krater/s2-client.ts"),
      "utf8",
    );
    const waitForOutboxStart = client.indexOf("export async function s2WaitForOutbox");
    const waitForOutboxEnd = client.indexOf(
      "async function expectTransportAbort",
      waitForOutboxStart,
    );
    const restartVerifyStart = client.indexOf("async function restartVerify");
    const restartVerifyEnd = client.indexOf("async function main", restartVerifyStart);
    expect(waitForOutboxStart).toBeGreaterThanOrEqual(0);
    expect(waitForOutboxEnd).toBeGreaterThan(waitForOutboxStart);
    expect(restartVerifyStart).toBeGreaterThanOrEqual(0);
    expect(restartVerifyEnd).toBeGreaterThan(restartVerifyStart);
    const waitForOutboxSource = client.slice(waitForOutboxStart, waitForOutboxEnd);
    // The age evidence is a CONDITIONAL spread: an absent terminal observation
    // reports nulls rather than borrowing a status-vocabulary member for a
    // reading never taken. Pin both arms, so collapsing it back to an
    // unconditional spread — or dropping the null branch — reds here.
    expect(waitForOutboxSource).toContain("...(observed === undefined");
    expect(waitForOutboxSource).toContain(": outboxAgeEvidence(observed)),");
    // asimposiumorg-ciku: BOTH status reads are handed a positive remaining
    // slice of the ONE absolute deadline, and each budget is derived, never a
    // literal. Deleting either timeout argument stops matching here — and,
    // because the production observer requires it, also stops compiling.
    expect(waitForOutboxSource).toContain(
      "const pollBudgetMs = s2RemainingBudgetMs(hooks.now(), pollUntil);",
    );
    expect(waitForOutboxSource).toContain("hooks.observe(scenario, pollBudgetMs)");
    expect(waitForOutboxSource).toContain(
      "const terminalBudgetMs = s2RemainingBudgetMs(hooks.now(), deadline);",
    );
    // noTemplateCurlyInString fires on a dollar-brace sequence inside a plain
    // string, and this pin has to spell one because it quotes SOURCE TEXT, not
    // an interpolation. Assembling it from inert pieces keeps the asserted
    // bytes byte-for-byte identical while no single literal spells the
    // placeholder. Splitting anywhere else would still trip the rule.
    const terminalCallPin = [
      "hooks.observe(`",
      "$",
      "{scenario}-deadline-observation`, terminalBudgetMs)",
    ].join("");
    expect(waitForOutboxSource).toContain(terminalCallPin);
    expect(client.slice(restartVerifyStart, restartVerifyEnd)).toContain(
      "...outboxAgeEvidence(recoveredOutbox),",
    );
  });

  test("builds the verifier's exact receipt schema from successful settled write metrics", () => {
    const privateBodySentinel = "s2-private-body-must-not-appear";
    const metricsWithPrivateBody: readonly (
      | S2SettledWriteResult
      | (S2SettledWriteResult & { readonly privateBody: string })
    )[] = [{ ...FIRST_COST_WRITE, privateBody: privateBodySentinel }, ...COST_WRITES.slice(1)];
    const receipt = buildS2CostMeasurementReceipt(metricsWithPrivateBody, COST_PROVENANCE);

    expect(Object.keys(receipt)).toEqual([...S2_COST_RECEIPT_ROOT_KEYS]);
    expect(Object.keys(receipt.bindings)).toEqual([...S2_COST_RECEIPT_BINDINGS_KEYS]);
    expect(receipt).toMatchObject({
      run_id: COST_PROVENANCE.run_id,
      revision: COST_PROVENANCE.revision,
      dirty_state: "clean",
      source_digest: COST_PROVENANCE.source_digest,
      phase: "exercise",
      status: "pass",
      metric_scope: "selected-settled-write-receipts",
      write_receipt_count: 3,
      p95_write_phase_ms: 20,
      p95_preflight_wall_ms: 10,
      p95_write_claim_wall_ms: 110,
      sum_successful_batch_rows_read: 15,
      sum_successful_batch_rows_written: 12,
      sum_preflight_rows_read: 18,
      sum_preflight_rows_written: 1,
      sum_preflight_statements: 12,
      sum_retry_count: 3,
      known_row_total_exclusions: [
        "head-and-post-write-verification-reads-no-meta",
        "failed-retry-batches-no-meta",
      ],
    });
    // Integrity backfills have their own measured response fields. They are not
    // selected successful claim WriteResults and therefore cannot be smuggled
    // into this per-selected-write denominator or represented as a total D1 cost.
    expect(JSON.stringify(receipt)).not.toContain("backfill");
    expect(JSON.stringify(receipt)).not.toContain(privateBodySentinel);
  });

  test("refuses empty or malformed selected metrics before creating an artifact", () => {
    const root = mkdtempSync(join(tmpdir(), "asimposium-s2-cost-refusal-"));
    const receiptPath = join(root, S2_COST_RECEIPT_RELATIVE_PATH);

    expect(() => writeS2CostMeasurementReceipt([], COST_PROVENANCE, { root, receiptPath })).toThrow(
      "S2_COST_RECEIPT_EMPTY",
    );
    expect(existsSync(receiptPath)).toBe(false);

    const malformed = structuredClone(COST_WRITES) as S2SettledWriteResult[];
    const firstMalformed = malformed[0];
    if (firstMalformed === undefined)
      throw new Error("cloned S2 cost fixture lost its first write");
    malformed[0] = { ...firstMalformed, write_phase_ms: Number.NaN };
    expect(() =>
      writeS2CostMeasurementReceipt(malformed, COST_PROVENANCE, { root, receiptPath }),
    ).toThrow("S2_COST_RECEIPT_METRICS_INVALID");
    expect(existsSync(receiptPath)).toBe(false);

    // This is deliberately outside the production type: the refusal test proves
    // runtime validation rejects an idempotent result before writing evidence.
    const idempotent = {
      ...FIRST_COST_WRITE,
      idempotent: true,
    } as unknown as S2SettledWriteResult;
    expect(() =>
      writeS2CostMeasurementReceipt([idempotent], COST_PROVENANCE, { root, receiptPath }),
    ).toThrow("S2_COST_RECEIPT_METRICS_INVALID");
    expect(existsSync(receiptPath)).toBe(false);
  });

  test("writes one mode-0600 regular receipt, refusing overwrite, symlink, and escaped paths", () => {
    const root = mkdtempSync(join(tmpdir(), "asimposium-s2-cost-receipt-"));
    const receiptPath = join(root, S2_COST_RECEIPT_RELATIVE_PATH);
    const written = writeS2CostMeasurementReceipt(COST_WRITES, COST_PROVENANCE, {
      root,
      receiptPath,
    });
    const artifact = written.artifact;

    const stat = lstatSync(receiptPath);
    expect(stat.isFile()).toBe(true);
    expect(stat.isSymbolicLink()).toBe(false);
    expect(stat.mode & 0o777).toBe(0o600);
    expect(artifact).toMatchObject({
      relativePath: S2_COST_RECEIPT_RELATIVE_PATH,
      bytes: readFileSync(receiptPath).byteLength,
    });
    expect(JSON.parse(readFileSync(receiptPath, "utf8"))).toEqual(written.receipt);

    const original = readFileSync(receiptPath, "utf8");
    expect(() =>
      writeS2CostMeasurementReceipt(COST_WRITES, COST_PROVENANCE, { root, receiptPath }),
    ).toThrow("S2_COST_RECEIPT_EXISTS");
    expect(readFileSync(receiptPath, "utf8")).toBe(original);

    const symlinkRoot = mkdtempSync(join(tmpdir(), "asimposium-s2-cost-symlink-"));
    const symlinkPath = join(symlinkRoot, S2_COST_RECEIPT_RELATIVE_PATH);
    symlinkSync("untrusted-target", symlinkPath);
    expect(() =>
      writeS2CostMeasurementReceipt(COST_WRITES, COST_PROVENANCE, {
        root: symlinkRoot,
        receiptPath: symlinkPath,
      }),
    ).toThrow("S2_COST_RECEIPT_SYMLINK_REFUSED");
    expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);

    const escapedPath = join(root, "nested", S2_COST_RECEIPT_RELATIVE_PATH);
    expect(() =>
      writeS2CostMeasurementReceipt(COST_WRITES, COST_PROVENANCE, {
        root,
        receiptPath: escapedPath,
      }),
    ).toThrow("S2_COST_RECEIPT_PATH_INVALID");
    expect(existsSync(escapedPath)).toBe(false);
  });

  test("keeps receipt creation exercise-only but only publishes it after every local phase", () => {
    const client = readFileSync(
      resolve(REPOSITORY_ROOT, "apps/wire/src/krater/s2-client.ts"),
      "utf8",
    );
    const exercise = client.slice(
      client.indexOf("async function exercise():"),
      client.indexOf("async function restartVerify"),
    );
    const restartAndUpgrade = client.slice(client.indexOf("async function restartVerify"));
    expect(exercise).toContain("writeS2CostMeasurementReceipt");
    expect(exercise.indexOf("writeS2CostMeasurementReceipt")).toBeLessThan(
      exercise.lastIndexOf('status: "pass"'),
    );
    expect(exercise).toContain("selectedSettledWrite");
    expect(client).toContain("if (write.idempotent)");
    expect(restartAndUpgrade).not.toContain("writeS2CostMeasurementReceipt(");
    expect(client).toContain("if (import.meta.main)");

    const shell = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
    expect(shell).toContain("scripts/verify-cost-model.ts");
    expect(shell).toContain("bun.lock");
    expect(shell).toContain("apps/wire/package.json");
    expect(shell).toContain("packages/contracts/package.json");
    expect(shell).toContain("packages/contracts/src/index.ts");
    expect(shell).toContain("e2e/lib/run-diagnostics.sh");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(shell).toContain('S2_SCRIPT_PATH="${S2_SCRIPT_DIRECTORY}/e2e-s2-krater.sh"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(shell).not.toContain('bash "${BASH_SOURCE[0]}"');
    expect(shell).toContain('S2_COST_RECEIPT_RELATIVE_PATH="s2-cost-input.json"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    const runIdValidation = shell.indexOf('if [[ ! "${S2_RUN_ID}" =~');
    const runIdUnexport = shell.indexOf("export -n S2_RUN_ID");
    const runIdReadonly = shell.indexOf("readonly S2_RUN_ID");
    expect(runIdValidation).toBeGreaterThan(-1);
    expect(runIdValidation).toBeLessThan(runIdUnexport);
    expect(runIdUnexport).toBeLessThan(runIdReadonly);
    const nestedClaim = shell.indexOf("e2e_claim_artifact_namespaced_run_at_root");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    const mainDirectoryClaim = shell.indexOf('mkdir "${S2_RUN_DIR}/main"');
    const provenanceCapture = shell.indexOf("S2_PRE_CLOSURE_SOURCE_PROVENANCE=");
    expect(nestedClaim).toBeGreaterThan(runIdReadonly);
    expect(nestedClaim).toBeLessThan(mainDirectoryClaim);
    expect(mainDirectoryClaim).toBeLessThan(provenanceCapture);
    expect(shell).toContain("s2_artifact_writer_boundary_is_open");
    expect(shell).toContain("s2_cost_receipt: costReceiptSummary");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(shell).toContain('if [[ "${phase}" == "exercise" ]]');
    expect(shell).toContain("S2_COST_LOCAL_PHASES_COMPLETE=1");
    expect(shell).toContain("write_s2_cost_publication");
    expect(shell).toContain("write_s2_cost_publication_commit");
    const onExit = shell.slice(shell.indexOf("\non_exit() {"), shell.indexOf("trap on_exit EXIT"));
    expect(onExit).toContain("write_evidence_receipt");
    expect(onExit).toContain("write_s2_cost_publication");
    expect(onExit).toContain("write_s2_cost_publication_commit");
    expect(onExit).toContain("! s2_source_provenance_matches_start");
    expect(onExit).toContain("cleanup_workers");
    expect(onExit).toContain("S2_EVIDENCE_PUBLICATION_SKIPPED_UNPROVEN_CLEANUP");
    expect(onExit).toContain(
      "! s2_source_provenance_matches_start || \\\n" +
        "      ! s2_artifact_writer_boundary_is_open || \\\n" +
        "      ! write_s2_cost_publication",
    );
    expect(onExit).toContain(
      "! s2_source_provenance_matches_start || \\\n" +
        "      ! s2_artifact_writer_boundary_is_open || \\\n" +
        "      ! write_s2_source_snapshot",
    );
    expect(onExit.lastIndexOf("s2_artifact_writer_boundary_is_open")).toBeLessThan(
      onExit.lastIndexOf("e2e_close_artifact_writer_lease"),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: literal bash string check
    expect(onExit).toContain('"${cleanup_proven}" == true && "${S2_WRITER_LEASE_OWNED}" == 1');
    const snapshotRegression = shell.slice(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal bash string check
      shell.indexOf('if [[ "${mode}" == "source-snapshot-freeze" ]]'),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: literal bash string check
      shell.indexOf('if [[ "${mode}" == "foreign-listener-attribution" ]]'),
    );
    expect(snapshotRegression).toContain(
      "s2_artifact_writer_boundary_is_open || return 1\n" +
        "    write_s2_source_snapshot || return 1\n" +
        "    s2_artifact_writer_boundary_is_open || return 1",
    );
    expect(snapshotRegression).toContain(
      "s2_artifact_writer_boundary_is_open || return 1\n" +
        "    if write_s2_source_snapshot >/dev/null 2>&1; then return 1; fi\n" +
        "    s2_artifact_writer_boundary_is_open || return 1",
    );
    const recursiveLaunches = Array.from(shell.matchAll(/bash "\$\{S2_SCRIPT_PATH\}"/g));
    expect(recursiveLaunches.length).toBeGreaterThanOrEqual(2);
    for (const launch of recursiveLaunches) {
      const index = launch.index ?? 0;
      const inheritedCapability = shell.slice(Math.max(0, index - 4000), index);
      expect(inheritedCapability).toContain("S2_INHERIT_WRITER_LEASE=1");
      expect(inheritedCapability).toContain("S2_INHERITED_RUN_DIR_IDENTITY=");
      expect(inheritedCapability).toContain("s2_prepare_inherited_child_run");
    }
    const rawInheritedLaunches = Array.from(
      shell.matchAll(/bash -c "\$\{S2_RAW_INHERITED_CHILD_WRAPPER\}"/g),
    );
    expect(rawInheritedLaunches).toHaveLength(5);
    const rawWrapper = shell.slice(
      shell.indexOf("readonly S2_RAW_INHERITED_CHILD_WRAPPER="),
      shell.indexOf("s2_begin_raw_inherited_child_owner()"),
    );
    expect(rawWrapper).toContain('trap "" TERM HUP INT');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(rawWrapper).toContain('exec -a "${marker}-payload"');
    expect(rawWrapper).toContain("perl -MPOSIX=setsid");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(rawWrapper).toContain('[[ ${group_busy} -eq 1 ]] || exit "${payload_status}"');
    for (const launch of rawInheritedLaunches) {
      const index = launch.index ?? 0;
      const inheritedCapability = shell.slice(Math.max(0, index - 1_200), index);
      const adjacentRegistration = shell.slice(index, index + 500);
      expect(inheritedCapability).toContain("S2_INHERIT_WRITER_LEASE=1");
      expect(inheritedCapability).toContain("S2_INHERITED_RUN_DIR_IDENTITY=");
      expect(inheritedCapability).toContain("s2_prepare_inherited_child_run");
      expect(inheritedCapability).toContain("s2_begin_raw_inherited_child_owner");
      expect(inheritedCapability).toContain("perl -MPOSIX=setsid");
      expect(adjacentRegistration).toMatch(
        /&\n {4}(?:parent_loss_child|interrupt_child|raw_child_pid)=\$!\n {4}s2_register_raw_inherited_child "\$\{(?:parent_loss_child|interrupt_child|raw_child_pid)\}"/u,
      );
    }
    const cleanupWorkers = shell.slice(
      shell.indexOf("cleanup_workers() {"),
      shell.indexOf("write_evidence_receipt()", shell.indexOf("cleanup_workers() {")),
    );
    expect(cleanupWorkers).toContain("cleanup_raw_inherited_child || result=1");
    expect(onExit.indexOf("cleanup_workers")).toBeLessThan(
      onExit.indexOf("e2e_close_artifact_writer_lease"),
    );
    const rawInterrupt = shell.slice(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      shell.indexOf('if [[ "${mode}" == "raw-inherited-child-interrupt" ]]'),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      shell.indexOf('if [[ "${mode}" == "pre-arm-owner-loss" ]]'),
    );
    expect(rawInterrupt).toContain("s2_raw_inherited_descendant_is_exact");
    expect(rawInterrupt).toContain("S2_RAW_INHERITED_CHILD_DESCENDANT_PROVEN=1");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(rawInterrupt).toContain('s2_raw_inherited_child_command_is_exact "${raw_child_pid}"');
    expect(rawInterrupt).toContain('kill -TERM "$$"');
    const rawCleanup = shell.slice(
      shell.indexOf("cleanup_raw_inherited_child() {"),
      shell.indexOf("cleanup_workers() {"),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(rawCleanup).toContain('kill -TERM -- "-${pgid}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(rawCleanup).toContain('kill -KILL -- "-${pgid}"');
    expect(rawCleanup).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      's2_raw_inherited_child_command_is_exact "${pid}" || return 1\n' +
        // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
        '      kill -TERM -- "-${pgid}"',
    );
    expect(rawCleanup).toContain(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      's2_raw_inherited_child_command_is_exact "${pid}" || return 1\n' +
        // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
        '      kill -KILL -- "-${pgid}"',
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(rawCleanup).not.toContain('kill -TERM "${pid}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(rawCleanup.indexOf('kill -KILL -- "-${pgid}"')).toBeLessThan(
      rawCleanup.indexOf("S2_RAW_INHERITED_CHILD_SETTLEMENT_PROVEN=1"),
    );
    const preArmOwnerLoss = shell.slice(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      shell.indexOf('if [[ "${mode}" == "pre-arm-owner-loss" ]]'),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      shell.indexOf('if [[ "${mode}" == "parent-loss-child" ]]'),
    );
    expect(preArmOwnerLoss).toContain(
      `s2_raw_inherited_child_command_is_exact "\${parent_loss_child}" || return 1\n` +
        `    kill "-\${owner_signal}" -- "-\${parent_loss_child}"`,
    );
    expect(preArmOwnerLoss).toContain(`owner_signal="\${S2_PLANT_PRE_ARM_OWNER_SIGNAL:-KILL}"`);
    expect(preArmOwnerLoss).toContain("KILL) expected_owner_status=137");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(preArmOwnerLoss).not.toContain('kill -KILL "${parent_loss_child}"');
    expect(onExit.indexOf("e2e_close_artifact_writer_lease")).toBeLessThan(
      onExit.indexOf(
        '"scenario":"outer-interrupt-settles-raw-inherited-child-before-closing-parent-writer-lease"',
      ),
    );
    expect(shell.indexOf("write_s2_cost_publication()")).toBeLessThan(
      shell.indexOf("write_s2_cost_publication_commit()"),
    );
  });

  test("resolves recursive script authority from a non-root caller cwd", () => {
    const run = runCaptured(
      "bash",
      ["../../scripts/e2e-s2-krater.sh"],
      { S2_RUN_ID: "../invalid" },
      30_000,
      undefined,
      resolve(REPOSITORY_ROOT, "apps/wire"),
    );
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('"code":"S2_EVIDENCE_RUN_ID_INVALID"');
  });

  test("publishes exact supervisor cleanup scope before every normal release write", () => {
    const shell = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
    const start = shell.slice(
      shell.indexOf("start_pinned_supervisor() {"),
      shell.indexOf("read_child_status()"),
    );
    expect(start).toContain('persist="$3" port="$4" proof_scope="$5"');
    const pending = start.indexOf('S2_MOST_RECENT_SUPERVISOR="$! $!');
    const complete = start.indexOf(`\${proof_scope} post-release"`);
    expect(pending).toBeGreaterThanOrEqual(0);
    expect(pending).toBeLessThan(start.indexOf('S2_START_FAILURE_STAGE="pre-arm-release-fifo"'));
    expect(complete).toBeGreaterThan(start.indexOf("watchdog_proved=1"));
    expect(complete).toBeLessThan(start.indexOf(`printf '%s\\n' "\${release_token}" >&7`));
    const enrolling = start.indexOf("S2_SUPERVISOR_ENROLLING=1");
    expect(enrolling).toBeGreaterThanOrEqual(0);
    expect(enrolling).toBeLessThan(start.indexOf("perl -MPOSIX=setsid,dup2,close"));
    expect(start.indexOf("S2_SUPERVISOR_ENROLLING=0")).toBeGreaterThan(pending);
    expect(start.indexOf("S2_MOST_RECENT_SUPERVISOR=")).toBeLessThan(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      start.indexOf("printf '%s\\n' \"${release_token}\" >&7"),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(start).toContain("${persist} ${port} ${proof_scope}");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(shell).toContain('"${persist}" "${port}" "${proof_scope}"; then');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(shell).toContain('clear_most_recent_supervisor_if_marker "${S2_SERVER_MARKER}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(shell).toContain('most_recent_supervisor_is_tracked "${marker}"');
    expect(shell).toContain("reap_parent_terminated_supervisor_residual");
    expect(shell).toContain("S2_PARENT_TERM_OLD_HOOK_RESIDUAL_REAPED");
    expect(shell).toContain("S2_PARENT_TERM_RESIDUAL_UNPROVEN");
    expect(start).toContain("pre_release_group_is_stably_pinned");
    expect(start).not.toContain("blocked_snapshot");
    expect(start).toContain("Publish its exact");
    expect(start).toContain("observer");
    expect(start).toContain("IFS= read -r -t 0.2 fragment <&8");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(start).toContain('value="${value}${fragment}"');
    expect(start).toContain("S2_PLANT_FRAGMENTED_ARM_TOKEN");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(start).toContain('kill -0 "${owner_pid}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(start).toContain('kill -KILL -- "-${supervisor_pid}"');
    expect(shell).toContain("pre_release_snapshot_line_kind");
    expect(shell).toContain("detached_process_table_read()");
    expect(shell).toContain("capture_detached_process_table()");
    expect(shell).toContain("setsid() or exit 125; exec @ARGV");
    expect(shell).toContain("read_detached_process_snapshot");
    expect(shell).toContain("S2_SHELL_REGRESSION_FAILED");
    const groupMembers = shell.slice(
      shell.indexOf("group_members() {"),
      shell.indexOf("group_contains_pid()"),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(groupMembers).toContain('-g "${pgid}"');
    expect(groupMembers).not.toContain("ps -axo");
    const preRelease = shell.slice(
      shell.indexOf("pre_release_snapshot_line_kind()"),
      shell.indexOf("signal_owned_group()"),
    );
    expect(preRelease).not.toContain("$(LC_ALL=C ps");
    expect(preRelease).toContain("capture_detached_process_table");
    expect(preRelease).toContain("-o pid=,pgid=,ppid=,stat=,command= -g");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(preRelease).toContain('"${helper}" == "${expected_helper}"');
    expect(preRelease).toContain("S2_PRE_RELEASE_EXPECTED_HELPER_REJECTED_SAMPLES");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(shell).toContain("${S2_GROUP_MEMBER_COUNT} -ge 1 && ${S2_GROUP_MEMBER_COUNT} -le 2");
    expect(shell).toContain("S2_PLANT_PERSISTENT_PRE_RELEASE_HELPER");
    expect(shell).toContain("S2_PERSISTENT_PRE_RELEASE_HELPER_ACCEPTED");
    expect(shell).toContain("emit_release_race_failure()");
    expect(shell).toContain('\\"terminal\\":true,\\"scenario\\":\\"release-race\\"');
    expect(shell).toContain("S2_RELEASE_RACE_UNEXPECTEDLY_RELEASED");
    expect(shell).toContain("S2_RELEASE_RACE_PLANTED_IDENTITY_INVALID");
    expect(shell).toContain("S2_RELEASE_RACE_EXACT_GROUP_SURVIVOR");
    expect(shell).toContain("emit_persistent_pre_release_helper_failure()");
    expect(shell).toContain(
      '\\"terminal\\":true,\\"scenario\\":\\"persistent-pre-release-helper\\"',
    );
    expect(shell).toContain("S2_PERSISTENT_PRE_RELEASE_HELPER_PAYLOAD_PATH_UNSAFE");
    expect(shell).toContain("S2_PERSISTENT_PRE_RELEASE_HELPER_RESAMPLE_OR_RELEASE_PROOF_FAILED");
    expect(shell).toContain("S2_PERSISTENT_PRE_RELEASE_HELPER_PGID_INVALID");
    expect(shell).toContain("S2_PERSISTENT_PRE_RELEASE_HELPER_SURVIVOR");
    expect(shell).toContain("S2_PERSISTENT_PRE_RELEASE_HELPER_PLANTED_IDENTITY_INVALID");
    expect(shell).toContain("S2_PERSISTENT_PRE_RELEASE_HELPER_PLANTED_HELPER_SURVIVOR");
    // biome-ignore lint/style/useTemplate: preserves literal shell ${mode} without interpolation.
    const modeBranch = (mode: string): string => 'if [[ "$' + '{mode}" == "' + mode + '" ]]';
    const releaseRace = shell.slice(
      shell.indexOf(modeBranch("release-race")),
      shell.indexOf(modeBranch("persistent-pre-release-helper")),
    );
    for (const code of [
      "S2_RELEASE_RACE_UNEXPECTEDLY_RELEASED",
      "S2_RELEASE_RACE_PLANTED_IDENTITY_INVALID",
      "S2_RELEASE_RACE_EXACT_GROUP_SURVIVOR",
    ]) {
      expect(releaseRace).toContain(`emit_release_race_failure "${code}"`);
    }
    const persistentHelper = shell.slice(
      shell.indexOf(modeBranch("persistent-pre-release-helper")),
      shell.indexOf(modeBranch("release-interleaving")),
    );
    for (const code of [
      "S2_PERSISTENT_PRE_RELEASE_HELPER_PAYLOAD_PATH_UNSAFE",
      "S2_PERSISTENT_PRE_RELEASE_HELPER_ACCEPTED",
      "S2_PERSISTENT_PRE_RELEASE_HELPER_PLANTED_IDENTITY_INVALID",
      "S2_PERSISTENT_PRE_RELEASE_HELPER_RESAMPLE_OR_RELEASE_PROOF_FAILED",
      "S2_PERSISTENT_PRE_RELEASE_HELPER_PGID_INVALID",
      "S2_PERSISTENT_PRE_RELEASE_HELPER_SURVIVOR",
      "S2_PERSISTENT_PRE_RELEASE_HELPER_PLANTED_HELPER_SURVIVOR",
    ]) {
      expect(persistentHelper).toContain(`emit_persistent_pre_release_helper_failure "${code}"`);
    }
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(shell).toContain('[[ -n "${marker}" ]] || return 1');
    expect(shell).toContain("trap '' INT TERM HUP");
    expect(shell).toContain("S2_LIFECYCLE_DEADLINE_TYPED_EXIT_FAILED");
    expect(shell).toContain("return 124");
    const publicationWriters = shell.slice(
      shell.indexOf("write_evidence_receipt() {"),
      shell.indexOf("create_evidence_subdir() {"),
    );
    expect(publicationWriters).toContain("linkSync(privateSibling, destination)");
    expect(publicationWriters).toContain("fsyncSync(directoryDescriptor)");
    expect(publicationWriters).not.toContain("renameSync(");
    expect(publicationWriters).not.toContain("unlinkSync(");
    expect(publicationWriters).not.toContain("rmSync(");
    expect(publicationWriters).toContain("parseS2CostMeasurementReceiptBytes");
    expect(publicationWriters).toContain("receipt.source_digest !== manifest.source_digest");
    expect(publicationWriters).toContain("observedSourceDigest !== manifest.source_digest");
    expect(shell).toContain("s2_run_owned_deadline()");
    expect(shell).toContain("S2_MAIN_DEADLINE_AT");
    expect(shell).not.toContain("S2_PLANT_SOURCE_PROVENANCE_DRIFT");
    expect(shell).toContain("S2_TERM_RESISTANT_START_FAILED");
    const preReleaseSecondKill = shell.slice(
      shell.indexOf("kill_pre_release_owned_group_to_zero() {"),
      shell.indexOf("abort_pre_release_supervisor_to_zero() {"),
    );
    const freshSecondKillProof =
      'if ! pre_release_supervisor_is_owned "$' + '{pid}" "$' + '{pgid}" "$' + '{marker}"; then';
    const secondKillDispatch = 'kill -KILL -- "-$' + '{pgid}"';
    expect(preReleaseSecondKill).toContain("S2_PLANT_PRE_RELEASE_SECOND_KILL_AUTHORITY");
    expect(preReleaseSecondKill).toContain(freshSecondKillProof);
    expect(preReleaseSecondKill).toContain(secondKillDispatch);
    expect(preReleaseSecondKill.indexOf(freshSecondKillProof)).toBeLessThan(
      preReleaseSecondKill.indexOf(secondKillDispatch),
    );
    expect(shell).toContain("pre-release-second-kill-authority");
    expect(shell).toContain("recycled_authority_refused");
    const postReleaseController = shell.slice(
      shell.indexOf("post_release_controller_identity_matches() {"),
      shell.indexOf("most_recent_supervisor_is_tracked()"),
    );
    expect(postReleaseController).toContain("S2_POST_RELEASE_CONTROLLER_PID=$!");
    expect(postReleaseController).toContain("post_release_controller_identity_matches()");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(postReleaseController).toContain('kill -TERM "${pid}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(postReleaseController).toContain('kill -KILL "${pid}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(postReleaseController).toContain('wait "${pid}"');
    expect(postReleaseController).toContain("assert_no_run_survivors");
    expect(postReleaseController).toContain("S2_POST_RELEASE_CONTROLLER_CHILD_STATE_DIR");
    expect(postReleaseController).toContain("child-state-proof");
    expect(postReleaseController).toContain("S2_POST_RELEASE_CONTROLLER_CLEANUP_UNPROVEN");
    expect(postReleaseController).toContain("post-kill-live");
    expect(postReleaseController.indexOf("post-kill-live")).toBeLessThan(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts refusal precedes bare wait.
      postReleaseController.indexOf('wait "${pid}"'),
    );
    const postReleaseCleanup = shell.slice(
      shell.indexOf("cleanup_post_release_controller() {"),
      shell.indexOf("post_release_controller_refuse() {"),
    );
    expect(postReleaseCleanup).toContain(
      "S2_POST_RELEASE_PARTIAL_OBSERVATION_PROPAGATED_DURING_EXIT_CLEANUP",
    );
    const exitRaceInitialLive = postReleaseCleanup.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      'if post_release_controller_is_live_non_zombie "${pid}"; then',
    );
    const exitRaceRequest = postReleaseCleanup.indexOf("printf 'exit-before-term-identity %s\\n'");
    const exitRaceTermIdentity = postReleaseCleanup.indexOf(
      "S2_POST_RELEASE_CONTROLLER_CLEANUP_STAGE=term-identity\n",
    );
    expect(exitRaceInitialLive).toBeGreaterThanOrEqual(0);
    expect(exitRaceRequest).toBeGreaterThan(exitRaceInitialLive);
    expect(exitRaceTermIdentity).toBeGreaterThan(exitRaceRequest);
    expect(
      postReleaseCleanup.indexOf("S2_EVIDENCE_SEALING_REFUSED_FOR_PARTIAL_OBSERVATION=1"),
    ).toBeLessThan(postReleaseCleanup.lastIndexOf("clear_post_release_controller"));
    expect(shell).toContain("cleanup_post_release_controller || result=1");
    expect(shell).toContain("S2_EVIDENCE_PUBLICATION_SKIPPED_PARTIAL_OBSERVATION");
    const postReleasePredicate = shell.slice(
      shell.indexOf("post_release_ready_predicate_samples() {"),
      shell.indexOf("single_decimal_file()"),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(postReleasePredicate).toContain('file="${prefix}.${expected_sequence}"');
    const postReleaseStart = shell.slice(
      shell.indexOf("start_pinned_supervisor() {"),
      shell.indexOf("read_child_status()"),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(postReleaseStart).toContain('>"${post_release_ready_predicate_pending}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts atomic final-name publication.
    expect(postReleaseStart).toContain('ln "${post_release_ready_predicate_pending}"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts atomic final-name publication.
    expect(postReleaseStart).toContain('"${post_release_ready_predicate_final}"');
    expect(
      postReleaseStart.indexOf("S2_EVIDENCE_SEALING_REFUSED_FOR_PARTIAL_OBSERVATION=1"),
    ).toBeLessThan(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts refusal is armed pre-write.
      postReleaseStart.indexOf('>"${post_release_ready_predicate_pending}"'),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: rejects append-visible predicate ledgers.
    expect(postReleaseStart).not.toContain('>>"${post_release_ready_predicate}');
    expect(postReleaseStart).toContain("S2_PLANT_POST_RELEASE_READY_PREDICATE");
    expect(postReleaseStart).toContain("S2_PLANT_STARTUP_JOURNAL_EXACT_FD6");
    expect(postReleaseStart).toContain("POSIX::close($_) for 3 .. 6");
    expect(postReleaseStart).toContain("fileno($journal) == 6");
    expect(postReleaseStart).toContain("F_SETFD, $flags & ~FD_CLOEXEC");
    expect(postReleaseStart).toContain("journal-fd6-open");
    const watchdogLaunch = postReleaseStart.slice(
      postReleaseStart.indexOf("record_startup_phase launch-checkpoint-attempt"),
      postReleaseStart.indexOf("post_watchdog_signal() {"),
    );
    const watchdogPidPublication =
      'printf "%s\\n" "$' + '{watchdog_pid}" >"$' + '{watchdog_pid_file}"';
    const watchdogSpawnObservation = 'printf "spawn-attempted %s\\n" "$' + '{supervisor_pid}"';
    expect(watchdogLaunch.indexOf(watchdogPidPublication)).toBeLessThan(
      watchdogLaunch.indexOf(watchdogSpawnObservation),
    );
    expect(watchdogLaunch.indexOf(watchdogSpawnObservation)).toBeLessThan(
      watchdogLaunch.indexOf("record_startup_phase launch-checkpoint-published"),
    );
    const postReleaseCheckpoint = shell.slice(
      shell.indexOf(modeBranch("post-release-safe-checkpoint")),
      shell.indexOf(modeBranch("watchdog-startup-diagnostics")),
    );
    expect(postReleaseCheckpoint).toContain("S2_PLANT_POST_RELEASE_PARTIAL_REFUSAL");
    expect(postReleaseCheckpoint).toContain("S2_POST_RELEASE_PARTIAL_OBSERVATION_REFUSED");
    expect(postReleaseCheckpoint).toContain("S2_POST_RELEASE_PARTIAL_REFUSAL_UNEXPECTED_STATUS");
    expect(postReleaseCheckpoint).toContain("S2_PLANT_POST_RELEASE_PARTIAL_REFUSAL_FAILURE");
    expect(postReleaseCheckpoint).toContain("if post_release_controller_refuse; then");
    expect(postReleaseCheckpoint).toContain('return "$' + '{cleanup_status}"');
    // A bare OR-list call recreates the original false green: the outer dispatcher invokes this
    // function in an `if`, so Bash suppresses errexit throughout the function body.
    expect(postReleaseCheckpoint).not.toMatch(/\|\|\s*post_release_controller_refuse(?:\s|$)/u);
    const exitRaceChildStart = shell.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      'if [[ "${S2_PLANT_POST_RELEASE_READY_PREDICATE:-none}" == exit-race ]]',
    );
    const exitRaceChild = shell.slice(
      exitRaceChildStart,
      shell.indexOf("S2_PLANT_POST_RELEASE_SAFE_BARRIER=1", exitRaceChildStart),
    );
    const exitRaceChildRequest = exitRaceChild.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      'if [[ "${exit_race_line}" == "exit-before-term-identity $$" ]]',
    );
    const exitRaceSharedReady = exitRaceChild.indexOf("exit-race-load-request-observed");
    expect(exitRaceChildRequest).toBeGreaterThanOrEqual(0);
    expect(exitRaceSharedReady).toBeGreaterThan(exitRaceChildRequest);
    const termInterrupt = shell.slice(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      shell.indexOf('if [[ "${mode}" == "term-interrupt-cleanup" ]]'),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      shell.indexOf('if [[ "${mode}" == "term-resistant-release" ]]'),
    );
    expect(termInterrupt).toContain("reap_parent_terminated_supervisor_residual");
    expect(termInterrupt).toContain("S2_PARENT_TERM_OLD_HOOK_RESIDUAL_REAPED");
    expect(termInterrupt).toContain("assert_no_run_survivors");

    const regressionGuard = 'if [[ "$' + '{S2_SHELL_REGRESSION_TEST:-none}" != "none" ]]; then';
    const regressionDispatchStart = shell.lastIndexOf(regressionGuard);
    const regressionDispatch = shell.slice(
      regressionDispatchStart,
      shell.indexOf("launch_lifecycle_child() {", regressionDispatchStart),
    );
    expect(regressionDispatchStart).toBeGreaterThanOrEqual(0);
    expect(regressionDispatch).toContain(regressionGuard);
    // Capture through files. Bun's in-process spawnSync pipe can return a
    // misleading empty/failed observation under the parallel suite; this
    // assertion proves the real `none` fallthrough with the same bounded,
    // retained diagnostics used by the lifecycle plants.
    const noneFallthrough = runCaptured(
      "bash",
      ["-c", `${regressionDispatch}\nprintf 'real-product-fallthrough\\n'`],
      { S2_SHELL_REGRESSION_TEST: "none", S2_WORKER_GRAPH_VERIFIED: "1" },
      S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
    );
    expect(noneFallthrough.exitCode).toBe(0);
    expect(noneFallthrough.stderr).toContain(`retained_logs=${noneFallthrough.retainedLogs}`);
    expect(noneFallthrough.stdout).toBe("real-product-fallthrough\n");
    const unverifiedFallthrough = runCaptured(
      "bash",
      [
        "-c",
        `emit() { printf '%s\\n' "$1"; }\n${regressionDispatch}\nprintf 'real-product-fallthrough\\n'`,
      ],
      { S2_SHELL_REGRESSION_TEST: "none", S2_WORKER_GRAPH_VERIFIED: "0" },
      S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
    );
    expect(unverifiedFallthrough.exitCode).toBe(1);
    expect(ndjsonRecords(unverifiedFallthrough)).toContainEqual(
      expect.objectContaining({
        suite: "s2-krater-source-closure",
        status: "refused",
        code: "S2_SOURCE_CLOSURE_REQUIRED",
      }),
    );
    expect(unverifiedFallthrough.stdout).not.toContain("real-product-fallthrough");
  });
});

test(
  "self-retirement ignores a live watchdog marker belonging to another run",
  () => {
    const fixture = mkdtempSync(join(tmpdir(), "asimposium-s2-foreign-watchdog-"));
    const run = runCaptured(
      "bash",
      [
        "-c",
        `
set -u
mkfifo "$2/release" || exit 125
exec 9<>"$2/release" || exit 125
foreign=""
finish() {
  result=$?
  trap - EXIT
  if [[ -n "$foreign" ]]; then
    printf 'release\\n' >&9
    wait "$foreign" || exit 125
  fi
  exit "$result"
}
trap finish EXIT
peer_marker="$3$4"
bash -c 'read -r -t 85 ignored <&9' "$peer_marker" &
foreign=$!
bash "$1" 9>&-
result=$?
kill -0 "$foreign" 2>/dev/null || exit 125
printf '%s\\n' '{"suite":"s2-foreign-watchdog-control","status":"pass","foreign_process_still_live":true}'
exit "$result"
`,
        "s2-self-retire-collision",
        SCRIPT,
        fixture,
        "s2-parent-watchdog-",
        "watchdog-self-retire-unrelated",
      ],
      {
        S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        S2_SHELL_REGRESSION_TEST: "watchdog-self-retire",
      },
      S2_SHELL_REGRESSION_WATCHDOG_MS,
    );
    expect(run.exitCode, `${run.retainedLogs}\n${run.stdout}\n${run.stderr}`).toBe(0);
    expect(ndjsonRecords(run)).toContainEqual({
      suite: "s2-foreign-watchdog-control",
      status: "pass",
      foreign_process_still_live: true,
    });
    expect(ndjsonRecords(run)).toContainEqual(
      expect.objectContaining({
        suite: "s2-krater-shell",
        status: "pass",
        scenario: "supervisor-exit125-leaves-no-bounded-uncertainty-watchdog-survivor",
      }),
    );
  },
  S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
);

const S2_SHELL_REGRESSION_MODES = [
  "pre-release-helper-classification",
  "pre-release-second-kill-authority",
  "detached-ps-failure",
  "pre-arm-owner-loss",
  "release-race",
  "persistent-pre-release-helper",
  "release-interleaving",
  "term-interrupt-cleanup",
  "term-resistant-release",
  "watchdog-uncertainty",
  "watchdog-self-retire",
  "watchdog-publication-delay",
  "post-release-controller-term-identity-exit-race",
  "post-release-controller-kill-refusal",
  "post-release-safe-checkpoint",
  "watchdog-startup-diagnostics",
  "watchdog-post-arm-abort",
  "watchdog-pre-publication-exit",
  "watchdog-checkpoint-corruption",
  "parent-loss",
  "owner-loss-uncertain",
  "unowned-refusal",
  "pinned-supervisor",
  "journal-timestamps",
  "lsof-scan-failure",
  "legacy-cleanup-failure",
  "legacy-leader-loss",
  "legacy-leader-loss-transient-ps",
  "legacy-leader-loss-transient-post-arm-ps",
  "redaction",
  "provenance",
  "indexed-phase-status",
] as const;

function selectedS2ShellRegressionModes(): readonly (typeof S2_SHELL_REGRESSION_MODES)[number][] {
  const requested = process.env.S2_SHELL_REGRESSION_UNIT_MODE?.split(",");
  if (requested === undefined) return S2_SHELL_REGRESSION_MODES;
  const selected = S2_SHELL_REGRESSION_MODES.filter((mode) => requested.includes(mode));
  if (selected.length === 0 || selected.length !== new Set(requested).size) {
    throw new Error(`Unknown S2_SHELL_REGRESSION_UNIT_MODE: ${requested.join(",")}`);
  }
  return selected;
}

function assertS2RunThenScanForSurvivors(
  label: string,
  assertRun: () => void,
  scanForSurvivors: () => string[],
): void {
  let assertionFailure: Error | undefined;
  try {
    assertRun();
  } catch (error) {
    assertionFailure = error instanceof Error ? error : new Error(String(error));
  }

  let survivorScanFailure: Error | undefined;
  let survivors: string[] = [];
  try {
    survivors = scanForSurvivors();
  } catch (error) {
    survivorScanFailure = error instanceof Error ? error : new Error(String(error));
  }
  if (survivorScanFailure !== undefined || survivors.length !== 0) {
    const survivorFailure =
      survivors.length === 0
        ? undefined
        : new Error(`S2 shell regression left survivors: ${survivors.join(" | ")}`);
    throw new AggregateError(
      [assertionFailure, survivorScanFailure, survivorFailure].filter(
        (error): error is Error => error !== undefined,
      ),
      `S2 shell regression cleanup verification failed after ${label}; ` +
        `run_failure=${assertionFailure?.message ?? "none"}; ` +
        `scan_failure=${survivorScanFailure?.message ?? "none"}; ` +
        `survivors=${survivors.join(" | ") || "none"}`,
    );
  }
  if (assertionFailure !== undefined) throw assertionFailure;
}

function collectAllFixtureVerificationFailures<T>(
  fixtures: readonly T[],
  verify: (fixture: T, index: number) => void,
): Array<{ readonly index: number; readonly error: Error }> {
  const failures: Array<{ readonly index: number; readonly error: Error }> = [];
  fixtures.forEach((fixture, index) => {
    try {
      verify(fixture, index);
    } catch (error) {
      failures.push({ index, error: error instanceof Error ? error : new Error(String(error)) });
    }
  });
  return failures;
}

describe("registered S2 shell and lifecycle regressions", () => {
  test("PLANTED: a run assertion failure cannot bypass the survivor scan", () => {
    let scans = 0;
    expect(() =>
      assertS2RunThenScanForSurvivors(
        "planted-run-failure",
        () => {
          throw new Error("PLANTED_RUN_FAILURE");
        },
        () => {
          scans += 1;
          return [];
        },
      ),
    ).toThrow("PLANTED_RUN_FAILURE");
    expect(scans).toBe(1);
  });

  test("PLANTED: simultaneous run and cleanup failures retain both diagnostics", () => {
    const combinedFailure = () =>
      assertS2RunThenScanForSurvivors(
        "planted-combined-failure",
        () => {
          throw new Error("PLANTED_RUN_FAILURE");
        },
        () => ["123 123 planted-run-survivor"],
      );
    let failure: unknown;
    try {
      combinedFailure();
    } catch (error) {
      failure = error;
    }
    expect(failure).toBeInstanceOf(AggregateError);
    expect((failure as AggregateError).message).toContain("run_failure=PLANTED_RUN_FAILURE");
    expect((failure as AggregateError).message).toContain("survivors=123 123 planted-run-survivor");
    expect(
      (failure as AggregateError).errors.map((error) =>
        error instanceof Error ? error.message : String(error),
      ),
    ).toEqual([
      "PLANTED_RUN_FAILURE",
      "S2 shell regression left survivors: 123 123 planted-run-survivor",
    ]);
  });

  test("PLANTED: one concurrent fixture failure cannot skip later survivor scans", () => {
    const visited: number[] = [];
    const failures = collectAllFixtureVerificationFailures([0, 1, 2, 3], (_fixture, index) => {
      visited.push(index);
      if (index === 0 || index === 2) throw new Error(`PLANTED_FIXTURE_${index}`);
    });
    expect(visited).toEqual([0, 1, 2, 3]);
    expect(failures.map((failure) => failure.index)).toEqual([0, 2]);
    expect(failures.map((failure) => failure.error.message)).toEqual([
      "PLANTED_FIXTURE_0",
      "PLANTED_FIXTURE_2",
    ]);
  });

  test("binds recursive lsof candidates to PID rechecks and splits KILL from postcondition", () => {
    const shell = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
    const lsofRetry = shell.slice(
      shell.indexOf("lsof_scan_reaches_no_matches() {"),
      shell.indexOf("s2_pgid_is_owned() {"),
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(lsofRetry).toContain('candidate_output="$(lsof -a -p "${line}" "$@" 2>&1)"');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(lsofRetry).toContain('[[ ${candidate_status} -eq 1 && -z "${candidate_output}" ]]');
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    expect(lsofRetry).toContain("[[ ( ${candidate_status} -eq 0 || ${candidate_status} -eq 1 ) &&");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts exact-PID output matching.
    expect(lsofRetry).toContain('[[ "${candidate_output}" == "${line}" ]] || return 1');

    const legacyReap = shell.slice(
      shell.indexOf("legacy_reap_leader_lost_group() {"),
      shell.indexOf("reap_parent_terminated_supervisor_residual() {"),
    );
    const killSent = legacyReap.indexOf("S2_LEGACY_STOP_EXACT_RESIDUAL_KILL_SENT=1");
    const groupDisappeared = legacyReap.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      'if ! kill -0 -- "-${pgid}" 2>/dev/null; then',
      killSent,
    );
    // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
    const barrier = legacyReap.indexOf('legacy_postcondition_load_barrier "${pgid}"');
    const postcondition = legacyReap.indexOf(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      'assert_no_run_survivors "${persist}" "${port}" "${marker}"',
      barrier,
    );
    const postconditionProved = legacyReap.indexOf(
      "S2_LEGACY_STOP_EXACT_RESIDUAL_POSTCONDITION_PROVED=1",
    );
    expect(killSent).toBeGreaterThanOrEqual(0);
    expect(groupDisappeared).toBeGreaterThan(killSent);
    expect(barrier).toBeGreaterThan(groupDisappeared);
    expect(postcondition).toBeGreaterThan(barrier);
    expect(postconditionProved).toBeGreaterThan(postcondition);

    const legacyMode = shell.slice(
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      shell.indexOf('if [[ "${mode}" == "legacy-leader-loss" ||'),
      // biome-ignore lint/suspicious/noTemplateCurlyInString: asserts literal shell source text.
      shell.indexOf('if [[ "${mode}" == "watchdog-uncertainty" ]]'),
    );
    expect(legacyMode).toContain("S2_LEGACY_STOP_EXACT_RESIDUAL_KILL_SENT");
    expect(legacyMode).toContain("S2_LEGACY_STOP_EXACT_RESIDUAL_POSTCONDITION_PROVED");
  });

  test("PLANTED: external controller scans cover retained and partial-ready identities", () => {
    const runId = "s2u-parent-survivor-fixture";
    const childRunId = `s2u-${"a".repeat(48)}`;
    const marker = `s2-post-release-controller-${childRunId}`;
    const owner: RetainedPostReleaseControllerOwner = {
      controllerPid: 4201,
      parentPid: 4101,
      childRunId,
      marker,
    };
    const ready: ExitRaceLoadReadyRecord = {
      controllerPid: owner.controllerPid,
      parentPid: owner.parentPid,
      token: ["fixture", "ready", "fallback"].join("-"),
      size: 4,
    };
    const rows: S2LifecycleProcessRow[] = [
      {
        pid: owner.parentPid,
        pgid: owner.parentPid,
        parentPid: 1,
        status: "S",
        command: `bash e2e/artifacts/s2-krater/${runId}/main/outer`,
        identity: `${owner.parentPid} ${owner.parentPid} 1 S`,
      },
      {
        pid: owner.controllerPid,
        pgid: owner.controllerPid,
        parentPid: owner.parentPid,
        status: "S",
        command: "bash scripts/e2e-s2-krater.sh",
        identity: `${owner.controllerPid} ${owner.controllerPid} ${owner.parentPid} S`,
      },
      {
        pid: 4301,
        pgid: 4301,
        parentPid: owner.controllerPid,
        status: "S",
        command: `bash e2e/artifacts/s2-krater/${childRunId}/main/child`,
        identity: `4301 4301 ${owner.controllerPid} S`,
      },
      {
        pid: 4302,
        pgid: 4302,
        parentPid: owner.controllerPid,
        status: "S",
        command: `bash ${marker}`,
        identity: `4302 4302 ${owner.controllerPid} S`,
      },
    ];

    expect(
      matchS2FixtureSurvivors(rows, s2FixtureSurvivorSelectors(runId, [owner], ready)),
    ).toEqual([
      `parent-run:${runId}=${owner.parentPid} ${owner.parentPid} 1 S`,
      `child-run:${childRunId}=4301 4301 ${owner.controllerPid} S`,
      `controller-marker:${marker}=4302 4302 ${owner.controllerPid} S`,
      `controller-pid:${owner.controllerPid}=${owner.controllerPid} ${owner.controllerPid} ${owner.parentPid} S`,
      `ready-controller-pid:${owner.controllerPid}=${owner.controllerPid} ${owner.controllerPid} ${owner.parentPid} S`,
      `ready-parent-pid:${owner.parentPid}=${owner.parentPid} ${owner.parentPid} 1 S`,
    ]);
    expect(matchS2FixtureSurvivors(rows, s2FixtureSurvivorSelectors(runId, [], ready))).toEqual([
      `parent-run:${runId}=${owner.parentPid} ${owner.parentPid} 1 S`,
      `ready-controller-pid:${owner.controllerPid}=${owner.controllerPid} ${owner.controllerPid} ${owner.parentPid} S`,
      `ready-parent-pid:${owner.parentPid}=${owner.parentPid} ${owner.parentPid} 1 S`,
    ]);
  });

  test("PLANTED: process scans are bounded, non-empty, and never expose scanner error text", () => {
    const runId = "s2u-process-scan-fixture";
    const scanner = " 4242 4242 1 R /bin/ps -axo pid=,pgid=,ppid=,stat=,command=";
    const survivor = ` 4343 4343 1 S bash e2e/artifacts/s2-krater/${runId}/main/supervisor.status`;
    expect(
      parseS2LifecycleProcessTable(runId, {
        status: 0,
        signal: null,
        stdout: `${scanner}\n${survivor}\n`,
      }),
    ).toEqual(["4343 4343 1 S"]);

    const scannerError = Object.assign(new Error("mutable scanner diagnostic"), {
      code: "ETIMEDOUT",
    });
    const failedScan = () =>
      parseS2LifecycleProcessTable(runId, {
        status: null,
        signal: "SIGTERM",
        error: scannerError,
        stdout: "",
      });
    expect(failedScan).toThrow("status=null signal=SIGTERM code=ETIMEDOUT");
    expect(failedScan).not.toThrow("mutable scanner diagnostic");
    expect(() =>
      parseS2LifecycleProcessTable(runId, {
        status: 0,
        signal: null,
        stdout: "",
      }),
    ).toThrow("process-table output empty");
    expect(
      parseS2LifecycleProcessTable(runId, {
        status: 0,
        signal: null,
        stdout: " 9999 9999 1 S unrelated\n",
      }),
    ).toEqual([]);
  });

  test("PLANTED: successful process scans reuse one slot and an invalid scan freezes its bytes", () => {
    const firstRoot = processTableLogRoot();
    const first = runCaptured(
      "bash",
      ["-c", "printf ' 9999 9999 1 S unrelated\\nstale-tail\\n'; printf 'stale-error' >&2"],
      {},
      5_000,
      firstRoot,
    );
    expect(first.retainedLogs).toBe(firstRoot);

    const shorter = runCaptured(
      "bash",
      ["-c", "printf ' 9999 9999 1 S unrelated\\n'"],
      {},
      5_000,
      processTableLogRoot(),
    );
    expect(shorter.retainedLogs).toBe(firstRoot);
    expect(shorter.stdout).toBe(" 9999 9999 1 S unrelated\n");
    expect(readdirSync(firstRoot).sort()).toEqual(["stderr.log", "stdout.log"]);
    expect(validatedProcessTableCapture(shorter).stdout).toBe(shorter.stdout);

    const malformed = runCaptured(
      "bash",
      ["-c", "printf 'not-a-process-table-row\\n'"],
      {},
      5_000,
      processTableLogRoot(),
    );
    expect(() => validatedProcessTableCapture(malformed)).toThrow("malformed process-table row");
    const frozenBytes = readFileSync(join(firstRoot, "stdout.log"), "utf8");
    const replacementRoot = processTableLogRoot();
    expect(replacementRoot).not.toBe(firstRoot);

    const replacement = runCaptured(
      "bash",
      ["-c", "printf ' 9998 9998 1 S replacement\\n'"],
      {},
      5_000,
      replacementRoot,
    );
    expect(validatedProcessTableCapture(replacement).stdout).toBe(replacement.stdout);
    expect(readFileSync(join(firstRoot, "stdout.log"), "utf8")).toBe(frozenBytes);
  });

  test("PLANTED: a pure shell regression never spends or depends on a Wrangler version process", () => {
    const pureRunId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const pure = runHarnessSync(
      {
        S2_RUN_ID: pureRunId,
        S2_SHELL_REGRESSION_TEST: "pre-release-helper-classification",
        S2_PLANT_WRANGLER_VERSION_UNAVAILABLE: "1",
      },
      S2_SHELL_REGRESSION_WATCHDOG_MS,
    );
    expect(pure.exitCode).toBe(0);
    expect(pure.stdout).toContain(
      '"scenario":"pre-release-helper-classifier-accepts-only-the-supervisors-exact-live-ps-child"',
    );
    expect(typedDiagnosticCodes(pure)).not.toContain("WRANGLER_VERSION_UNAVAILABLE");

    const product = runHarnessSync(
      {
        S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        S2_PLANT_WRANGLER_VERSION_UNAVAILABLE: "1",
      },
      30_000,
    );
    expect(product.exitCode).toBe(1);
    expect(typedDiagnosticCodes(product)).toContain("WRANGLER_VERSION_UNAVAILABLE");

    const explicitProduct = runHarnessSync(
      {
        S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        S2_SHELL_REGRESSION_TEST: "none",
        S2_PLANT_WRANGLER_VERSION_UNAVAILABLE: "1",
      },
      30_000,
    );
    expect(explicitProduct.exitCode).toBe(1);
    expect(typedDiagnosticCodes(explicitProduct)).toContain("WRANGLER_VERSION_UNAVAILABLE");
  }, 60_000);

  test.each(["nonzero", "deadline", "broken-output"] as const)(
    "PLANTED: a failed source-walker process has a stage-specific refusal (%s)",
    (mode) => {
      const runtimeRoot = mkdtempSync(join(tmpdir(), "asimposium-s2-walker-runtime-"));
      const runtime = join(runtimeRoot, "bun");
      const actualBun = `'${process.execPath.replaceAll("'", "'\\''")}'`;
      writeFileSync(
        runtime,
        `#!/usr/bin/env bash
if [[ "\${1:-}" == --eval && "\${2:-}" == *"const KNOWN_REASONS = new Set("* ]]; then
  printf '%s\\n' 'source-walker-private-stderr-canary' >&2
  ${mode === "deadline" ? 'trap "" TERM HUP; while :; do sleep 1; done' : "exit 17"}
fi
exec ${actualBun} "$@"
`,
        { mode: 0o700, flag: "wx" },
      );
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const environment = {
        S2_RUN_ID: runId,
        PATH: `${runtimeRoot}:${process.env.PATH ?? ""}`,
        S2_PLANT_WRANGLER_VERSION_UNAVAILABLE: "1",
      };
      const run =
        mode === "broken-output"
          ? runCaptured(
              "perl",
              [
                "-e",
                'pipe(my $read, my $write) or die; close $read; open STDOUT, ">&", $write or die; close $write; exec @ARGV;',
                "--",
                "bash",
                SCRIPT,
              ],
              environment,
              S2_SHELL_REGRESSION_WATCHDOG_MS,
            )
          : runHarnessSync(environment, S2_SHELL_REGRESSION_WATCHDOG_MS);
      expect(run.stderr).toContain("source-walker-private-stderr-canary");
      expect(run.exitCode, run.retainedLogs).toBe(1);
      expect(run.stdout).not.toContain("source-walker-private-stderr-canary");
      if (mode !== "broken-output") {
        expect(ndjsonRecords(run), run.retainedLogs).toContainEqual(
          expect.objectContaining({
            suite: "s2-krater-source-closure",
            status: "fail",
            code: "S2_SOURCE_CLOSURE_WALK_FAILED",
            reason: "walker-command-failed",
          }),
        );
      } else {
        expect(run.stdout).toBe("");
      }
      expect(typedDiagnosticCodes(run)).not.toContain("WRANGLER_VERSION_UNAVAILABLE");
      expect(run.stdout).not.toContain('"suite":"s2-krater-source-closure","status":"pass"');
      expect(
        existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "manifest.json")),
      ).toBe(false);
      if (mode === "deadline") {
        expect(run.stderr).toContain('"outcome":"deadline","cleanup_proven":true');
        expect(run.stderr).toContain('"owned_program_status":124,"chosen_timeout_seconds":10');
      }
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test.each([
    "parent-before-gate",
    "parent-after-gate",
    "gate-marker",
    "group-census",
    "group-census-row",
    "payload",
    "broken-diagnostic-pipe",
    "success",
  ] as const)("raw inherited child retains its actual refusal stage (%s)", (mode) => {
    const source = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
    const assignment = source.slice(
      source.indexOf("readonly S2_RAW_INHERITED_CHILD_WRAPPER="),
      source.indexOf("s2_begin_raw_inherited_child_owner()"),
    );
    const fixture = mkdtempSync(join(tmpdir(), "asimposium-s2-raw-stage-"));
    const gate = join(fixture, "gate");
    const payload = join(fixture, "payload.sh");
    const started = join(fixture, "payload-started");
    const marker = `s2-raw-private-marker-${randomUUID()}`;
    if (mode !== "parent-before-gate") {
      writeFileSync(
        gate,
        mode === "gate-marker" || mode === "broken-diagnostic-pipe" ? "wrong-marker" : marker,
        { flag: "wx" },
      );
    }
    writeFileSync(
      payload,
      `#!/usr/bin/env bash
printf '%s\\n' started >"$S2_TEST_STARTED_FILE"
exit ${mode === "payload" ? 125 : 0}
`,
      { flag: "wx" },
    );
    if (mode === "group-census" || mode === "group-census-row") {
      writeFileSync(
        join(fixture, "ps"),
        mode === "group-census"
          ? "#!/usr/bin/env bash\nexit 17\n"
          : "#!/usr/bin/env bash\nprintf '%s\\n' 'not-a-pid not-a-group S'\n",
        { mode: 0o700, flag: "wx" },
      );
    }
    const run = runCaptured(
      "bash",
      [
        "-c",
        `${assignment}
expected_parent="$BASHPID"
if [[ "$S2_TEST_INVALID_PARENT" == 1 ]]; then expected_parent=1; fi
if perl -MPOSIX=setsid -e '
  setsid() or exit 125;
  if ($ENV{S2_TEST_BROKEN_DIAGNOSTIC_PIPE}) {
    pipe(my $read, my $write) or exit 125;
    close $read;
    open STDERR, ">&", $write or exit 125;
    close $write;
  }
  exec @ARGV;
' -- \\
  bash -c "$S2_RAW_INHERITED_CHILD_WRAPPER" s2-raw-stage \\
  "$expected_parent" "$S2_TEST_GATE" "$S2_TEST_MARKER" "$S2_TEST_PAYLOAD"; then
  exit 0
else
  exit "$?"
fi
`,
      ],
      {
        PATH: `${fixture}:${process.env.PATH ?? ""}`,
        S2_TEST_GATE: gate,
        S2_TEST_MARKER: marker,
        S2_TEST_PAYLOAD: payload,
        S2_TEST_STARTED_FILE: started,
        S2_TEST_INVALID_PARENT: mode.startsWith("parent-") ? "1" : "0",
        S2_TEST_BROKEN_DIAGNOSTIC_PIPE: mode === "broken-diagnostic-pipe" ? "1" : "",
      },
      10_000,
    );
    expect(run.exitCode, run.retainedLogs).toBe(mode === "success" ? 0 : 125);
    const observations = run.stderr
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(observations, run.retainedLogs).toEqual(
      mode === "success" || mode === "broken-diagnostic-pipe"
        ? []
        : [
            {
              suite: "s2-raw-inherited-child",
              record_type: "diagnostic",
              stage: mode,
              exit_code: 125,
            },
          ],
    );
    expect(existsSync(started)).toBe(
      mode === "success" || mode === "payload" || mode.startsWith("group-"),
    );
    expect(`${run.stdout}\n${run.stderr}`).not.toContain(marker);
    expect(`${run.stdout}\n${run.stderr}`).not.toContain(payload);
  });

  test("a normal watchdog's active inspection survives owned group TERM", () => {
    const source = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
    const assignment = source.slice(
      source.indexOf("readonly S2_WATCHDOG_PROGRAM="),
      source.indexOf("# shellcheck disable=SC2090\nexport S2_WATCHDOG_PROGRAM"),
    );
    const fixture = mkdtempSync(join(tmpdir(), "asimposium-s2-watchdog-term-"));
    writeFileSync(
      join(fixture, "ps"),
      `#!/usr/bin/env bash
if [[ ! -e "$S2_TEST_SCAN_ARMED" ]]; then
  printf '%s\\n' armed >"$S2_TEST_SCAN_ARMED"
  while [[ ! -f "$S2_TEST_SCAN_CONTINUE" ]]; do
    sleep 0.005
  done
fi
exec /usr/bin/ps "$@"
`,
      { mode: 0o700, flag: "wx" },
    );
    const run = runCaptured(
      "bash",
      [
        "-c",
        `${assignment}
export S2_WATCHDOG_PROGRAM
supervisor_program='
  trap : TERM HUP INT
  supervisor_pid=$$
  owner_pid=$PPID
  bash -c "$S2_WATCHDOG_PROGRAM" "s2-parent-watchdog-$S2_TEST_MARKER" \\
    "$supervisor_pid" "$owner_pid" "$S2_TEST_MARKER" "$S2_TEST_HEALTH" \\
    0 10 0 0 "$S2_TEST_SCAN_ARMED" &
  watchdog_pid=$!
  printf "%s %s\\n" "$supervisor_pid" "$watchdog_pid" >"$S2_TEST_READY"
  for ((tick=0; tick<500; tick++)); do
    [[ -f "$S2_TEST_RELEASE" ]] && break
    sleep 0.01
  done
  kill -USR1 "$watchdog_pid" 2>/dev/null || :
  if wait "$watchdog_pid"; then watchdog_status=0; else watchdog_status=$?; fi
  printf "%s\\n" "$watchdog_status" >"$S2_TEST_WATCHDOG_EXIT"
  exit 0
'
perl -MPOSIX=setsid -e 'setsid() or exit 125; exec @ARGV;' -- \\
  bash -c "$supervisor_program" "s2-pinned-supervisor-$S2_TEST_MARKER" &
child=$!
finished=0
finish() {
  [[ "$finished" == 0 ]] || return 0
  finished=1
  [[ -f "$S2_TEST_SCAN_CONTINUE" ]] || : >"$S2_TEST_SCAN_CONTINUE"
  [[ -f "$S2_TEST_RELEASE" ]] || : >"$S2_TEST_RELEASE"
  if wait "$child"; then result=0; else result=$?; fi
  printf 'supervisor-exit %s\\n' "$result"
}
trap finish EXIT
for ((tick=0; tick<200; tick++)); do
  if [[ -f "$S2_TEST_READY" && -f "$S2_TEST_SCAN_ARMED" ]] && \\
    read -r leader watchdog <"$S2_TEST_READY" && [[ "$leader" == "$child" ]]; then break; fi
  sleep 0.005
done
[[ -f "$S2_TEST_SCAN_ARMED" && "$leader" == "$child" ]] || exit 125
group="$(/usr/bin/ps -o pgid= -p "$child")" || exit 125
read -r group <<<"$group"
[[ "$group" == "$child" ]] || exit 125
kill -TERM -- "-$child" || exit 125
: >"$S2_TEST_SCAN_CONTINUE"
for ((tick=0; tick<200; tick++)); do
  [[ -s "$S2_TEST_HEALTH" ]] && break
  sleep 0.005
done
finish
cat "$S2_TEST_HEALTH"
printf 'watchdog-exit %s\\n' "$(<"$S2_TEST_WATCHDOG_EXIT")"
`,
      ],
      {
        PATH: `${fixture}:${process.env.PATH ?? ""}`,
        S2_TEST_MARKER: randomUUID(),
        S2_TEST_SCAN_ARMED: join(fixture, "scan-armed"),
        S2_TEST_SCAN_CONTINUE: join(fixture, "scan-continue"),
        S2_TEST_RELEASE: join(fixture, "release"),
        S2_TEST_READY: join(fixture, "ready"),
        S2_TEST_HEALTH: join(fixture, "health"),
        S2_TEST_WATCHDOG_EXIT: join(fixture, "watchdog-exit"),
      },
      10_000,
    );
    expect(run.exitCode, run.retainedLogs).toBe(0);
    expect(run.stdout, run.retainedLogs).toMatch(/^healthy [0-9]+$/m);
    expect(run.stdout).not.toContain("inspection-uncertain");
    expect(run.stdout).toContain("watchdog-exit 0");
    expect(run.stdout).toContain("supervisor-exit 0");
  });

  test("the supervisor's actual post-release wait settles payload cleanup before publishing", () => {
    const source = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
    const start = source.indexOf(
      `    if [[ "\${plant_supervisor_exit_on_term}" == 1 ]]; then\n      # Regression-only: make the post-release leader`,
    );
    const end = source.indexOf(`    control_fifo="\${status_file}.control"`, start);
    if (start < 0 || end <= start) throw new Error("post-release supervisor block not found");
    const fixture = mkdtempSync(join(tmpdir(), "asimposium-s2-wait-settlement-"));
    const payload = join(fixture, "payload.sh");
    writeFileSync(
      payload,
      `#!/usr/bin/env bash
cleanup() {
  trap "" TERM HUP INT
  printf '%s\\n' entered >"$S2_TEST_CLEANUP_ENTERED"
  for ((tick=0; tick<200; tick++)); do
    [[ -f "$S2_TEST_CLEANUP_RELEASE" ]] && break
    sleep 0.005
  done
  printf '%s\\n' done >"$S2_TEST_CLEANUP_DONE"
  exit 143
}
trap cleanup TERM
printf '%s\\n' ready >"$S2_TEST_PAYLOAD_READY"
for ((tick=0; tick<500; tick++)); do sleep 0.005; done
exit 0
`,
      { mode: 0o700, flag: "wx" },
    );
    // Unit scope: execute the unchanged post-release block. Startup and watchdog
    // dismissal are separate subjects; the real binding gate exercises the join.
    const program = `
plant_supervisor_exit_on_term=0
plant_post_release_checkpoint_delay=0
checkpoint_io_status=74
watchdog_pid=""
status_file="$S2_TEST_STATUS"
record_startup_phase() { printf '%s\\n' "$1" >&6; }
exec 6>"$S2_TEST_JOURNAL"
${source.slice(start, end)}
for ((tick=0; tick<400; tick++)); do
  [[ -f "$S2_TEST_SUPERVISOR_RELEASE" ]] && break
  sleep 0.005
done
exit 0
`;
    const run = runCaptured(
      "bash",
      [
        "-c",
        `
perl -MPOSIX=setsid -e 'setsid() or exit 125; exec @ARGV;' -- \\
  bash -c "$S2_TEST_PROGRAM" "s2-pinned-supervisor-$S2_TEST_MARKER" "$S2_TEST_PAYLOAD" &
child=$!
finish() {
  [[ -f "$S2_TEST_CLEANUP_RELEASE" ]] || : >"$S2_TEST_CLEANUP_RELEASE"
  [[ -f "$S2_TEST_SUPERVISOR_RELEASE" ]] || : >"$S2_TEST_SUPERVISOR_RELEASE"
  wait "$child" 2>/dev/null || :
}
trap finish EXIT
for ((tick=0; tick<200; tick++)); do
  [[ -f "$S2_TEST_PAYLOAD_READY" ]] && break
  sleep 0.005
done
[[ -f "$S2_TEST_PAYLOAD_READY" ]] || exit 125
group="$(/usr/bin/ps -o pgid= -p "$child")" || exit 125
read -r group <<<"$group"
[[ "$group" == "$child" ]] || exit 125
kill -TERM -- "-$child" || exit 125
for ((tick=0; tick<200; tick++)); do
  [[ -f "$S2_TEST_CLEANUP_ENTERED" ]] && break
  sleep 0.005
done
[[ -f "$S2_TEST_CLEANUP_ENTERED" ]] || exit 125
[[ ! -e "$S2_TEST_CLEANUP_DONE" ]] || exit 125
kill -TERM -- "-$child" || exit 125
premature=0
for ((tick=0; tick<20; tick++)); do
  [[ -e "$S2_TEST_STATUS" ]] && premature=1
  sleep 0.005
done
[[ ! -e "$S2_TEST_CLEANUP_DONE" ]] || exit 125
printf '%s\\n' 'cleanup-held-before-release true'
printf 'status-before-cleanup %s\\n' "$premature"
finish
`,
      ],
      {
        S2_TEST_PROGRAM: program,
        S2_TEST_MARKER: randomUUID(),
        S2_TEST_PAYLOAD: payload,
        S2_TEST_PAYLOAD_READY: join(fixture, "payload-ready"),
        S2_TEST_CLEANUP_ENTERED: join(fixture, "cleanup-entered"),
        S2_TEST_CLEANUP_RELEASE: join(fixture, "cleanup-release"),
        S2_TEST_CLEANUP_DONE: join(fixture, "cleanup-done"),
        S2_TEST_SUPERVISOR_RELEASE: join(fixture, "supervisor-release"),
        S2_TEST_STATUS: join(fixture, "status"),
        S2_TEST_JOURNAL: join(fixture, "journal"),
      },
      10_000,
    );
    expect(run.exitCode, run.retainedLogs).toBe(0);
    expect(run.stdout).toContain("cleanup-held-before-release true");
    expect(run.stdout, run.retainedLogs).toContain("status-before-cleanup 0");
    expect(readFileSync(join(fixture, "cleanup-done"), "utf8")).toBe("done\n");
    expect(readFileSync(join(fixture, "status"), "utf8")).toBe("143\n");
  });

  test.each(["during-enrollment", "after-enrollment"])(
    "a signal between fork and enrollment preserves its first status through %s",
    (signalStage) => {
      const source = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
      const handler = source.slice(
        source.indexOf("S2_SUPERVISOR_ENROLLING=0\n"),
        source.indexOf("is_decimal() {"),
      );
      const enrollmentStart = source.indexOf('  S2_MOST_RECENT_SUPERVISOR="$! $!');
      const enrollment = source.slice(
        enrollmentStart,
        source.indexOf("  S2_LAST_SUPERVISOR_PGID=", enrollmentStart),
      );
      const delivery = enrollment.indexOf('  [[ -z "');
      expect(enrollmentStart).toBeGreaterThan(0);
      expect(delivery).toBeGreaterThan(0);
      const run = runCaptured(
        "bash",
        [
          "-c",
          `
${handler}
S2_MOST_RECENT_SUPERVISOR=""
S2_PARENT_PID=$$
marker=unit
watchdog_health=unit-health
persist=unit-persist
port=12345
proof_scope=client
trap 's2_exit_on_signal 143' TERM
trap 's2_exit_on_signal 129' HUP
finish() {
  result=$?
  trap - EXIT
  [[ -n "$S2_MOST_RECENT_SUPERVISOR" ]] && enrolled=1 || enrolled=0
  printf 'exit-status %s enrolled %s\\n' "$result" "$enrolled"
  wait "$child" 2>/dev/null || :
  exit "$result"
}
trap finish EXIT
S2_SUPERVISOR_ENROLLING=1
sleep 0.1 &
child=$!
kill -TERM "$$"
${signalStage === "during-enrollment" ? 'kill -HUP "$$"' : ""}
printf 'deferred-status %s\\n' "$S2_DEFERRED_SIGNAL_STATUS"
${enrollment.slice(0, delivery)}
${signalStage === "after-enrollment" ? 'kill -HUP "$$"' : ""}
${enrollment.slice(delivery)}
exit 125
`,
        ],
        {},
        5_000,
      );
      expect(run.exitCode, run.retainedLogs).toBe(143);
      expect(run.stdout).toContain("deferred-status 143");
      expect(run.stdout).toContain("exit-status 143 enrolled 1");
    },
  );

  test("pending cleanup refuses a live child that has not created its detached group", () => {
    const source = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
    const start = source.indexOf("stop_most_recent_untracked_supervisor() {");
    const stop = source.slice(start, source.indexOf("# Hold a raw recursive child", start));
    const run = runCaptured(
      "bash",
      [
        "-c",
        `
${stop}
is_decimal() { [[ "$1" =~ ^[0-9]+$ ]]; }
most_recent_supervisor_is_tracked() { return 1; }
clear_most_recent_supervisor_if_marker() { S2_MOST_RECENT_SUPERVISOR=""; }
S2_PARENT_PID=$$
sleep 0.4 &
child=$!
trap 'wait "$child" 2>/dev/null || :' EXIT
S2_MOST_RECENT_SUPERVISOR="$child $child $$ unit pending health . 12345 client pre-release"
stop_most_recent_untracked_supervisor && result=0 || result=$?
kill -0 "$child" 2>/dev/null && live=1 || live=0
[[ -n "$S2_MOST_RECENT_SUPERVISOR" ]] && retained=1 || retained=0
printf 'cleanup-status %s child-live %s record-retained %s\\n' "$result" "$live" "$retained"
`,
      ],
      {},
      5_000,
    );
    expect(run.exitCode, run.retainedLogs).toBe(0);
    expect(run.stdout, run.retainedLogs).toContain(
      "cleanup-status 1 child-live 1 record-retained 1",
    );
  });

  test.each(["owned-release", "unrelated-caller"])(
    "pending cleanup closes only its own live controller gate: %s",
    (gateKind) => {
      const source = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
      const start = source.indexOf("stop_most_recent_untracked_supervisor() {");
      const stop = source.slice(start, source.indexOf("# Hold a raw recursive child", start));
      const fixture = mkdtempSync(join(tmpdir(), "asimposium-s2-pending-descriptor-"));
      const run = runCaptured(
        "bash",
        [
          "-c",
          `
${stop}
is_decimal() { [[ "$1" =~ ^[0-9]+$ ]]; }
most_recent_supervisor_is_tracked() { return 1; }
clear_most_recent_supervisor_if_marker() { S2_MOST_RECENT_SUPERVISOR=""; }
S2_PARENT_PID=$$
persist="$S2_TEST_FIXTURE/state"
mkdir "$persist" || exit 125
release_fifo="$persist/client.release"
mkfifo "$release_fifo" "$S2_TEST_FIXTURE/unrelated" || exit 125
if [[ "$S2_TEST_GATE_KIND" == owned-release ]]; then gate="$release_fifo"; else gate="$S2_TEST_FIXTURE/unrelated"; fi
exec 7<>"$gate" || exit 125
sleep 0.01 &
child=$!
wait "$child" || exit 125
S2_MOST_RECENT_SUPERVISOR="$child $child $$ unit pending $persist/client.watchdog.health $persist 12345 client pre-release"
stop_most_recent_untracked_supervisor || exit 125
[[ /dev/fd/7 -ef "$gate" ]] && open=1 || open=0
printf 'controller-alive %s gate-open %s\\n' "$$" "$open"
holder_status=0
holders="$(lsof -a -p "$$" -nP -t +w +D "$persist")" || holder_status=$?
if [[ -n "$holders" ]]; then holder=1; else holder=0; fi
printf 'state-holder %s scan-status %s\\n' "$holder" "$holder_status"
`,
        ],
        { S2_TEST_FIXTURE: fixture, S2_TEST_GATE_KIND: gateKind },
        10_000,
      );
      expect(run.exitCode, run.retainedLogs).toBe(0);
      expect(run.stdout, run.retainedLogs).toMatch(
        gateKind === "owned-release"
          ? /controller-alive [0-9]+ gate-open 0/
          : /controller-alive [0-9]+ gate-open 1/,
      );
      expect(run.stdout, run.retainedLogs).toContain("state-holder 0 scan-status 1");
    },
  );

  test("TERM before the first gate retires pending startup before sealing evidence", () => {
    const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
    const run = runHarnessSync(
      {
        S2_RUN_ID: runId,
        S2_SHELL_REGRESSION_TEST: "pre-arm-owner-loss",
        S2_PLANT_PRE_ARM_OWNER_SIGNAL: "TERM",
        S2_PLANT_ON_EXIT_SECOND_SIGNAL: "1",
      },
      S2_SHELL_REGRESSION_WATCHDOG_MS,
    );
    const record = ndjsonRecords(run).find(
      (row) =>
        row.scenario === "controller-term-before-first-gate-reaps-supervisor-and-planted-helper",
    );
    const childRunId = typeof record?.child_run_id === "string" ? record.child_run_id : undefined;
    assertS2RunThenScanForSurvivors(
      "pre-arm-term-sealed-evidence",
      () => {
        expect(run.exitCode, run.retainedLogs).toBe(0);
        expect(record).toMatchObject({
          controller_exit_status: 143,
          no_exact_group_survivor: true,
        });
        expect(childRunId).toMatch(/^s2c-[a-f0-9]{48}$/);
        if (childRunId === undefined) throw new Error("missing child run id");
        const root = resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", childRunId);
        const manifest = JSON.parse(readFileSync(join(root, "manifest.json"), "utf8")) as {
          exit_code: number;
          files: { path: string; bytes: number; kind: string }[];
        };
        expect(manifest.exit_code).toBe(143);
        const files = manifest.files.filter((file) => file.kind === "file");
        expect(files.length).toBeGreaterThan(0);
        expect(files.some((file) => file.path.endsWith(".watchdog.startup"))).toBe(true);
        for (const file of files) {
          const path = resolve(root, file.path);
          expect(path.startsWith(`${root}/`)).toBe(true);
          expect(lstatSync(path).isFile()).toBe(true);
          expect(lstatSync(path).size).toBe(file.bytes);
        }
      },
      () => [
        ...liveS2LifecycleProcesses(runId),
        ...(childRunId === undefined ? [] : liveS2LifecycleProcesses(childRunId)),
      ],
    );
  });

  test(
    "PLANTED: the owner-loss parent retains a raw child's actual refusal diagnosis",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "owner-loss-uncertain",
          S2_PLANT_RAW_CHILD_MARKER_MISMATCH: "1",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "owner-loss-child-refusal-observation",
        () => {
          expect(run.exitCode, run.retainedLogs).toBe(1);
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-shell",
              scenario: "owner-loss-uncertain",
              code: "S2_OWNER_LOSS_UNCERTAIN_CHILD_EXIT_INVALID",
              child_exit_code: 125,
              record_available: false,
              exact_group_survives: null,
              watchdog_survives: null,
            }),
          );
          const diagnostics = run.stderr
            .split("\n")
            .filter((line) => line.startsWith("{"))
            .map((line) => JSON.parse(line) as Record<string, unknown>);
          expect(diagnostics, run.retainedLogs).toContainEqual({
            suite: "s2-raw-inherited-child",
            record_type: "diagnostic",
            stage: "gate-marker",
            exit_code: 125,
          });
          expect(run.stdout).not.toContain('"suite":"s2-raw-inherited-child"');
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a deadline before setsid kills only the exact gated fork child",
    async () => {
      const marker = `s2-pre-setsid-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      console.log(
        JSON.stringify({
          suite: "s2-concurrent-supervisor",
          fixture: "pre-setsid-timeout",
          phase: "start",
        }),
      );
      const run = await runCapturedConcurrently(
        "bash",
        ["-c", "exit 0", `${marker}-payload`],
        {},
        200,
        3_000,
      );
      assertS2RunThenScanForSurvivors(
        "concurrent-pre-setsid-timeout",
        () => {
          const missing = [
            run.exitCode === 124 ? undefined : "exit-124",
            run.stderr.includes('"code":"S2_CAPTURE_DEADLINE_EXCEEDED"')
              ? undefined
              : "typed-deadline",
            run.stderr.includes('"action":"term-then-kill-exact-child-before-group"')
              ? undefined
              : "exact-pre-group-action",
            run.stdout === "" ? undefined : "payload-executed-before-gate",
          ].filter((entry): entry is string => entry !== undefined);
          if (missing.length !== 0) {
            throw new Error(
              `pre-setsid timeout proof incomplete: missing=${missing.join(",")}; ` +
                `codes=${typedDiagnosticCodes(run).join(",") || "NO_TYPED_CODE"}; ` +
                `stdout_bytes=${Buffer.byteLength(run.stdout)}; ` +
                `stderr_bytes=${Buffer.byteLength(run.stderr)}; ` +
                `retained_logs=${run.retainedLogs}`,
            );
          }
        },
        () => liveProcessesContainingMarker(marker),
      );
      console.log(
        JSON.stringify({
          suite: "s2-concurrent-supervisor",
          fixture: "pre-setsid-timeout",
          phase: "pass",
        }),
      );
    },
    CONCURRENT_CAPTURE_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: the concurrent capture deadline kills one exact TERM-resistant process group",
    async () => {
      const marker = `s2-timeout-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const stateRoot = mkdtempSync(join(tmpdir(), "asimposium-s2-timeout-state-"));
      const heldFile = join(stateRoot, "held-open");
      console.log(
        JSON.stringify({ suite: "s2-concurrent-supervisor", fixture: "timeout", phase: "start" }),
      );
      const run = await runCapturedConcurrently(
        "bash",
        [
          "-c",
          String.raw`
            trap "" TERM HUP INT
            held_file="$1"
            marker="$2"
            exec 9>"$held_file" || exit 125
            printf '%s\n' '{"suite":"s2-concurrent-supervisor","status":"pass","assertion":"timeout-payload-ready-with-held-fd"}'
            bash -c 'trap "" TERM HUP INT; while :; do read -r -t 1 ignored || :; done' "$marker-descendant" &
            while :; do read -r -t 1 ignored || :; done
          `,
          `${marker}-parent`,
          heldFile,
          marker,
        ],
        {},
        2_000,
      );

      assertS2RunThenScanForSurvivors(
        "concurrent-timeout-exact-group",
        () => {
          const stateFileRegular =
            existsSync(heldFile) &&
            lstatSync(heldFile).isFile() &&
            !lstatSync(heldFile).isSymbolicLink();
          const missing = [
            run.exitCode === 124 ? undefined : "exit-124",
            run.stdout.includes('"assertion":"timeout-payload-ready-with-held-fd"')
              ? undefined
              : "payload-ready",
            run.stderr.includes('"code":"S2_CAPTURE_DEADLINE_EXCEEDED"')
              ? undefined
              : "typed-deadline",
            run.stderr.includes('"action":"term-then-kill-exact-child-group"')
              ? undefined
              : "exact-group-action",
            stateFileRegular ? undefined : "retained-state-file",
          ].filter((entry): entry is string => entry !== undefined);
          if (missing.length !== 0) {
            throw new Error(
              `concurrent timeout proof incomplete: missing=${missing.join(",")}; ` +
                `codes=${typedDiagnosticCodes(run).join(",") || "NO_TYPED_CODE"}; ` +
                `stdout_bytes=${Buffer.byteLength(run.stdout)}; stderr_bytes=${Buffer.byteLength(run.stderr)}; ` +
                `retained_logs=${run.retainedLogs}`,
            );
          }
        },
        () => {
          const survivors = liveProcessesContainingMarker(marker);
          const holders = runCaptured("lsof", ["-nP", "-t", "+w", "--", heldFile], {}, 5_000);
          const rawScannerStderr = holders.stderr.split(" retained_logs=", 1)[0] ?? "";
          // Only exact paired warnings for unrelated real mounts (wocj).
          const knownTracefsWarning =
            rawScannerStderr !== "" &&
            stripAmbientLsofWarnings(rawScannerStderr, heldFile).trim() === "";
          // Keep the unmodified scanner record and surface the recognized warning.
          if (knownTracefsWarning) process.stderr.write(rawScannerStderr);
          if (
            holders.exitCode !== 1 ||
            holders.stdout !== "" ||
            (rawScannerStderr !== "" && !knownTracefsWarning)
          ) {
            throw new Error(
              `concurrent timeout retained-state scan failed: status=${holders.exitCode}; ` +
                `stdout_bytes=${Buffer.byteLength(holders.stdout)}; ` +
                `stderr_bytes=${Buffer.byteLength(rawScannerStderr)}`,
            );
          }
          return survivors;
        },
      );
      console.log(
        JSON.stringify({ suite: "s2-concurrent-supervisor", fixture: "timeout", phase: "pass" }),
      );
    },
    CONCURRENT_CAPTURE_TEST_TIMEOUT_MS,
  );

  test(
    "outer TERM settles its registered raw inherited child before closing the writer lease",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "raw-inherited-child-interrupt",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "raw-inherited-child-interrupt",
        () => {
          const records = ndjsonRecords(run);
          expect(run.exitCode).toBe(143);
          expect(run.stdout).toContain(`"run_id":"${runId}"`);
          expect(records).toContainEqual({
            tool: "bash+ps+lsof",
            package: "apps/wire",
            suite: "s2-krater-shell",
            status: "pass",
            scenario:
              "outer-interrupt-settles-raw-inherited-child-before-closing-parent-writer-lease",
            term_resistant_descendant_proven: true,
            no_exact_group_survivor: true,
            reproduce:
              "S2_SHELL_REGRESSION_TEST=raw-inherited-child-interrupt scripts/e2e-s2-krater.sh",
          });
          expect(run.stdout).not.toContain('"code":"S2_CLEANUP_OWNERSHIP_UNPROVEN"');
          expect(run.stdout).not.toContain(
            '"code":"S2_EVIDENCE_PUBLICATION_SKIPPED_UNPROVEN_CLEANUP"',
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test.each([...selectedS2ShellRegressionModes()])(
    "shell regression %s is bounded and leaves no owned group behind",
    (mode) => {
      console.log(JSON.stringify({ suite: "s2-shell-regression-matrix", mode, phase: "start" }));
      // The run ID appears in artifact paths and therefore in process command
      // lines. Keep it opaque: a mode name embedded here could impersonate the
      // exact lifecycle markers that the shell is trying to classify.
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      expect(runId).not.toContain(mode);
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: mode,
          ...(mode === "post-release-controller-kill-refusal"
            ? {
                S2_PLANT_POST_RELEASE_CONTROLLER_IGNORE_FIRST_TERM: "1",
                S2_PLANT_POST_RELEASE_CONTROLLER_KILL_ACK_LIVE: "1",
              }
            : mode === "post-release-controller-term-identity-exit-race"
              ? { S2_PLANT_POST_RELEASE_CONTROLLER_EXIT_BEFORE_TERM_IDENTITY: "1" }
              : {}),
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        mode,
        () => {
          if (run.exitCode !== 0) {
            const codes = Array.from(
              `${run.stdout}\n${run.stderr}`.matchAll(/"code":"([A-Z][A-Z0-9_]{2,95})"/g),
              (match) => match[1],
            )
              .filter((code, index, values) => values.indexOf(code) === index)
              .slice(0, 4);
            throw new Error(
              `S2 shell regression failed: ${mode}; codes=${codes.join(",") || "NO_TYPED_CODE"}; stdout=${run.stdout || "<empty>"}; stderr=${run.stderr || "<empty>"}`,
            );
          }
          expect(run.exitCode).toBe(0);
          expect(run.stdout).toContain(`"run_id":"${runId}"`);
          if (!run.stdout.includes('"suite":"s2-krater-shell","status":"pass"')) {
            throw new Error(
              `S2 shell regression emitted no terminal pass: ${mode}; stdout=${run.stdout || "<empty>"}; stderr=${run.stderr || "<empty>"}`,
            );
          }
          expect(run.stdout).toContain('"suite":"s2-krater-shell","status":"pass"');
          const sourceScopes = ndjsonRecords(run).filter(
            (entry) => entry.suite === "s2-shell-source-scope",
          );
          const workerClosurePasses = ndjsonRecords(run).filter(
            (entry) => entry.suite === "s2-krater-source-closure" && entry.status === "pass",
          );
          if (mode === "provenance") {
            expect(sourceScopes).toHaveLength(0);
            expect(workerClosurePasses.length).toBeGreaterThan(0);
          } else {
            expect(sourceScopes.length).toBeGreaterThan(0);
            expect(workerClosurePasses).toHaveLength(0);
            for (const scope of sourceScopes) {
              expect(scope).toMatchObject({
                scope: "shell-lifecycle-only",
                worker_graph_verified: false,
                cost_publication_allowed: false,
              });
            }
          }
          const evidenceRecord = ndjsonRecords(run).find(
            (entry) => entry.suite === "s2-krater-evidence",
          );
          expect(evidenceRecord).toMatchObject({
            status: "pass",
            evidence_retention_status: "pass",
            captured_exit_code: 0,
            captured_run_status: "pass",
          });
          if (mode === "legacy-leader-loss") {
            expect(run.stdout).toContain('"code":"S2_LEGACY_SUPERVISOR_INSPECTION_UNCERTAIN"');
            expect(run.stdout).toContain('"action":"kill-exact-residual-group"');
            expect(run.stdout).not.toContain('"code":"S2_LEGACY_REAPED_HANDOFF_STALE"');
            expect(run.stdout).not.toContain('"code":"S2_CLEANUP_OWNERSHIP_UNPROVEN"');
          } else if (mode === "pre-release-second-kill-authority") {
            expect(ndjsonRecords(run)).toContainEqual(
              expect.objectContaining({
                suite: "s2-krater-shell",
                status: "pass",
                scenario: "second-pre-release-group-kill-requires-fresh-live-authority",
                departed_before_second_kill: true,
                recycled_authority_refused: true,
                second_kill_sent_to_recycled_authority: false,
                no_exact_group_survivor: true,
              }),
            );
          } else if (mode === "watchdog-startup-diagnostics") {
            expect(ndjsonRecords(run)).toContainEqual(
              expect.objectContaining({
                suite: "s2-krater-shell",
                status: "pass",
                exact_fd6_cloexec_causally_observed: true,
              }),
            );
          } else if (mode === "watchdog-pre-publication-exit") {
            expect(ndjsonRecords(run)).toContainEqual(
              expect.objectContaining({
                suite: "s2-krater-shell",
                status: "pass",
                start_failure_stage: "watchdog-publication",
                spawn_attempted: false,
                watchdog_pid_published: false,
              }),
            );
          } else if (mode === "lsof-scan-failure") {
            expect(ndjsonRecords(run)).toContainEqual(
              expect.objectContaining({
                suite: "s2-krater-shell",
                status: "pass",
                scenario:
                  "lsof-empty-warning-pid-rechecked-observers-paired-real-holder-captured-scan-and-health-failure-remain-distinct",
                observer_only_broad_scans: 2,
                observer_only_pid_rechecks: 4,
                paired_broad_scans: 1,
                paired_observer_pid_rechecks: 1,
                paired_real_holder_pid_rechecks: 20,
              }),
            );
          } else if (mode === "post-release-controller-term-identity-exit-race") {
            expect(ndjsonRecords(run)).toContainEqual({
              tool: "bash+ps+lsof",
              package: "apps/wire",
              suite: "s2-krater-shell",
              status: "pass",
              terminal: true,
              scenario: "controller-exit-between-liveness-and-term-identity-is-boundedly-reaped",
              initial_live_non_zombie: true,
              term_identity_failed_after_exit: true,
              signal_sent_to_unproved_identity: false,
              controller_reaped: true,
              no_controller_survivor: true,
              reproduce:
                "S2_SHELL_REGRESSION_TEST=post-release-controller-term-identity-exit-race S2_PLANT_POST_RELEASE_CONTROLLER_EXIT_BEFORE_TERM_IDENTITY=1 scripts/e2e-s2-krater.sh",
            });
            expect(run.stdout).not.toContain(
              '"code":"S2_POST_RELEASE_CONTROLLER_CLEANUP_UNPROVEN"',
            );
          } else if (mode === "post-release-controller-kill-refusal") {
            expect(ndjsonRecords(run)).toContainEqual(
              expect.objectContaining({
                suite: "s2-krater-shell",
                status: "refused",
                code: "S2_POST_RELEASE_CONTROLLER_CLEANUP_UNPROVEN",
                reason: "post-kill-live",
                detail: "exact-live-non-zombie",
              }),
            );
            expect(ndjsonRecords(run)).toContainEqual({
              tool: "bash+ps+lsof",
              package: "apps/wire",
              suite: "s2-krater-shell",
              status: "pass",
              terminal: true,
              scenario:
                "live-controller-after-acknowledged-kill-refuses-before-wait-and-next-cleanup-reaps",
              first_cleanup_status: 1,
              post_kill_live_non_zombie: true,
              cleanup_refused_before_wait: true,
              second_cleanup_reaped: true,
              no_controller_survivor: true,
              reproduce:
                "S2_SHELL_REGRESSION_TEST=post-release-controller-kill-refusal S2_PLANT_POST_RELEASE_CONTROLLER_IGNORE_FIRST_TERM=1 S2_PLANT_POST_RELEASE_CONTROLLER_KILL_ACK_LIVE=1 scripts/e2e-s2-krater.sh",
            });
            expect(run.stdout).not.toContain('"code":"S2_CLEANUP_OWNERSHIP_UNPROVEN"');
            expect(run.stdout).not.toContain(
              '"code":"S2_EVIDENCE_PUBLICATION_SKIPPED_UNPROVEN_CLEANUP"',
            );
          } else if (mode === "post-release-safe-checkpoint") {
            const records = ndjsonRecords(run);
            expect(records).toContainEqual({
              tool: "bash+ps",
              package: "apps/wire",
              suite: "s2-krater-shell",
              status: "refused",
              code: "S2_POST_RELEASE_SAFE_CHECKPOINT_TERMINATED",
              start_failure_stage: "post-release-safe-checkpoint",
              no_exact_group_survivor: true,
              reproduce:
                "S2_SHELL_REGRESSION_TEST=post-release-safe-checkpoint scripts/e2e-s2-krater.sh",
            });
            const terminalProofs = records.filter(
              (record) =>
                record.suite === "s2-krater-shell" &&
                record.status === "pass" &&
                record.terminal === true,
            );
            expect(terminalProofs).toEqual([
              {
                tool: "bash+ps+lsof",
                package: "apps/wire",
                suite: "s2-krater-shell",
                status: "pass",
                terminal: true,
                scenario:
                  "release-consumption-is-not-ready-until-final-traps-and-canonical-post-release-checkpoint",
                post_release_safe_barrier_observed: true,
                controller_identity_attested: true,
                controller_visible_ready_predicate_samples: 2,
                start_returned_before_controller_release: false,
                parser_early_return_controller_reaped: true,
                partial_predicate_final_visible: false,
                partial_predicate_observer_samples: 0,
                partial_observation_controller_reaped: true,
                partial_controller_evidence_sealed: false,
                no_exact_group_survivor: true,
                reproduce:
                  "S2_SHELL_REGRESSION_TEST=post-release-safe-checkpoint scripts/e2e-s2-krater.sh",
              },
            ]);
            expect(run.stdout).not.toContain('"code":"S2_CLEANUP_OWNERSHIP_UNPROVEN"');
            expect(run.stdout).not.toContain(
              '"code":"S2_POST_RELEASE_CONTROLLER_CLEANUP_UNPROVEN"',
            );
            expect(run.stdout).not.toContain(
              '"code":"S2_EVIDENCE_PUBLICATION_SKIPPED_UNPROVEN_CLEANUP"',
            );
          } else if (mode === "legacy-leader-loss-transient-ps") {
            const transientProof = ndjsonRecords(run).find(
              (entry) => entry.assertion === "payload-ready-in-exact-group-with-retained-state-fd",
            );
            expect(transientProof).toMatchObject({
              detached_ps_one_shot_consumed: true,
              detached_ps_one_shot_stage: "pre-arm",
              payload_in_exact_group: true,
              state_fd_held: true,
            });
            expect(transientProof?.pre_release_capture_uncertain_samples).toBeGreaterThanOrEqual(1);
            const terminalProof = ndjsonRecords(run).find(
              (entry) =>
                entry.scenario ===
                "legacy-term-leader-loss-bounds-inspection-publishes-uncertainty-and-kills-only-exact-residual-group",
            );
            expect(terminalProof).toMatchObject({
              detached_ps_one_shot_consumed: true,
              detached_ps_one_shot_stage: "pre-arm",
              cleanup_action: "kill-exact-residual-group",
              reproduce:
                "S2_SHELL_REGRESSION_TEST=legacy-leader-loss-transient-ps scripts/e2e-s2-krater.sh",
            });
            expect(run.stdout).toContain('"code":"S2_LEGACY_SUPERVISOR_INSPECTION_UNCERTAIN"');
            expect(run.stdout).toContain('"action":"kill-exact-residual-group"');
          } else if (mode === "legacy-leader-loss-transient-post-arm-ps") {
            const transientProof = ndjsonRecords(run).find(
              (entry) => entry.assertion === "payload-ready-in-exact-group-with-retained-state-fd",
            );
            expect(transientProof).toMatchObject({
              detached_ps_one_shot_consumed: true,
              detached_ps_one_shot_stage: "post-arm",
              payload_in_exact_group: true,
              state_fd_held: true,
            });
            expect(transientProof?.post_arm_inspection_uncertain_samples).toBeGreaterThanOrEqual(1);
            const terminalProof = ndjsonRecords(run).find(
              (entry) =>
                entry.scenario ===
                "legacy-term-leader-loss-bounds-inspection-publishes-uncertainty-and-kills-only-exact-residual-group",
            );
            expect(terminalProof).toMatchObject({
              detached_ps_one_shot_consumed: true,
              detached_ps_one_shot_stage: "post-arm",
              cleanup_action: "kill-exact-residual-group",
              reproduce:
                "S2_SHELL_REGRESSION_TEST=legacy-leader-loss-transient-post-arm-ps scripts/e2e-s2-krater.sh",
            });
            expect(run.stdout).toContain('"code":"S2_LEGACY_SUPERVISOR_INSPECTION_UNCERTAIN"');
            expect(run.stdout).toContain('"action":"kill-exact-residual-group"');
          } else if (mode === "persistent-pre-release-helper") {
            expect(run.stdout).toContain('"pre_release_resample_attempts":40');
            expect(run.stdout).toContain('"pre_release_accepted_samples":0');
            expect(run.stdout).toContain('"pre_release_rejected_samples":40');
            expect(run.stdout).toContain('"pre_release_max_group_members":2');
            expect(run.stdout).toContain('"planted_persistent_helper_pid":');
            expect(run.stdout).toContain('"planted_persistent_helper_rejected_samples":40');
            expect(run.stdout).toContain('"payload_release_refused":true');
            expect(run.stdout).toContain('"exact_pinned_group_reaped":true');
            expect(run.stdout).toContain('"no_exact_group_survivor":true');
            expect(run.stdout).toContain('"no_planted_persistent_helper_survivor":true');
          } else if (mode === "term-interrupt-cleanup") {
            expect(run.stdout).toContain(
              "term-interrupted-parent-after-term-resistant-payload-control-status-cleans-most-recent-untracked-exact-supervisor",
            );
            expect(`${run.stdout}\n${run.stderr}`).not.toContain('"status":"fail"');
            expect(`${run.stdout}\n${run.stderr}`).not.toContain(
              "s2-parent-term-secret-must-not-appear",
            );
          } else {
            expect(`${run.stdout}\n${run.stderr}`).not.toContain('"status":"fail"');
          }
        },
        () => liveS2LifecycleProcesses(runId),
      );
      console.log(JSON.stringify({ suite: "s2-shell-regression-matrix", mode, phase: "pass" }));
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a partial post-release predicate refuses the run after reaping its controller",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "post-release-safe-checkpoint",
          S2_PLANT_POST_RELEASE_PARTIAL_REFUSAL: "1",
          S2_PLANT_POST_RELEASE_PARTIAL_PENDING_BARRIER: "1",
          S2_PLANT_POST_RELEASE_CONTROLLER_TERM_CLEANUP_DELAY_SECONDS: "2",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "post-release-partial-observation-refusal",
        () => {
          const records = ndjsonRecords(run);
          expect(run.exitCode).toBe(1);
          expect(records).toContainEqual({
            tool: "bash+ps+lsof",
            package: "apps/wire",
            suite: "s2-krater-shell",
            status: "refused",
            terminal: true,
            scenario: "partial-post-release-predicate-is-never-a-ready-observation",
            code: "S2_POST_RELEASE_PARTIAL_OBSERVATION_REFUSED",
            partial_predicate_final_visible: false,
            partial_predicate_observer_samples: 0,
            partial_pending_term_barrier_observed: true,
            partial_observation_controller_reaped: true,
            partial_controller_evidence_sealed: false,
            evidence_sealing_refused: true,
            reproduce:
              "S2_SHELL_REGRESSION_TEST=post-release-safe-checkpoint S2_PLANT_POST_RELEASE_PARTIAL_REFUSAL=1 S2_PLANT_POST_RELEASE_PARTIAL_PENDING_BARRIER=1 scripts/e2e-s2-krater.sh",
          });
          expect(records).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-shell",
              status: "fail",
              code: "S2_SHELL_REGRESSION_FAILED",
              scenario: "post-release-safe-checkpoint",
              exit_code: 1,
            }),
          );
          expect(records).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-evidence",
              status: "refused",
              code: "S2_EVIDENCE_PUBLICATION_SKIPPED_PARTIAL_OBSERVATION",
            }),
          );
          expect(
            records.some(
              (record) =>
                record.suite === "s2-krater-shell" &&
                record.status === "pass" &&
                record.terminal === true,
            ),
          ).toBe(false);
          expect(
            records.some(
              (record) =>
                record.suite === "s2-krater-evidence" &&
                record.evidence_retention_status === "pass",
            ),
          ).toBe(false);
          expect(
            existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "manifest.json")),
          ).toBe(false);
          expect(run.stdout).not.toContain('"code":"S2_CLEANUP_OWNERSHIP_UNPROVEN"');
          expect(run.stdout).not.toContain('"code":"S2_POST_RELEASE_CONTROLLER_CLEANUP_UNPROVEN"');
          const main = resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "main");
          const childStdoutPath = readdirSync(main).find((name) => name.endsWith(".child.stdout"));
          if (childStdoutPath === undefined) {
            throw new Error("post-release controller child stdout was not retained");
          }
          expect(readFileSync(resolve(main, childStdoutPath), "utf8")).toContain(
            '"code":"S2_POST_RELEASE_TERM_CLEANUP_DELAY_PLANT_CONSUMED"',
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a post-cleanup partial-refusal failure exits red instead of falling through",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "post-release-safe-checkpoint",
          S2_PLANT_POST_RELEASE_PARTIAL_REFUSAL: "1",
          S2_PLANT_POST_RELEASE_PARTIAL_PENDING_BARRIER: "1",
          S2_PLANT_POST_RELEASE_PARTIAL_REFUSAL_FAILURE: "1",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "post-release-partial-refusal-propagates-unexpected-status",
        () => {
          const records = ndjsonRecords(run);
          expect(run.exitCode).toBe(91);
          expect(records).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-shell",
              status: "fail",
              code: "S2_POST_RELEASE_PARTIAL_REFUSAL_UNEXPECTED_STATUS",
              refusal_status: 91,
            }),
          );
          expect(records).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-shell",
              status: "fail",
              code: "S2_SHELL_REGRESSION_FAILED",
              scenario: "post-release-safe-checkpoint",
              exit_code: 91,
            }),
          );
          expect(
            records.some(
              (record) =>
                record.suite === "s2-krater-shell" &&
                record.status === "pass" &&
                record.terminal === true,
            ),
          ).toBe(false);
          expect(
            existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "manifest.json")),
          ).toBe(false);
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: outer TERM before pending visibility carries the later child observation across cleanup",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "post-release-safe-checkpoint",
          S2_PLANT_POST_RELEASE_OUTER_TERM_BEFORE_PENDING: "1",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "outer-term-before-partial-pending",
        () => {
          const records = ndjsonRecords(run);
          expect(run.exitCode).toBe(143);
          expect(records).toContainEqual({
            tool: "bash+ps+lsof",
            package: "apps/wire",
            suite: "s2-krater-shell",
            status: "refused",
            code: "S2_POST_RELEASE_PARTIAL_OBSERVATION_PROPAGATED_DURING_EXIT_CLEANUP",
            pending_visible: true,
            final_visible: false,
            child_manifest_sealed: false,
            reproduce:
              "S2_SHELL_REGRESSION_TEST=post-release-safe-checkpoint S2_PLANT_POST_RELEASE_OUTER_TERM_BEFORE_PENDING=1 scripts/e2e-s2-krater.sh",
          });
          expect(records).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-evidence",
              status: "refused",
              code: "S2_EVIDENCE_PUBLICATION_SKIPPED_PARTIAL_OBSERVATION",
            }),
          );
          expect(
            records.some(
              (record) =>
                record.suite === "s2-krater-shell" &&
                record.status === "pass" &&
                record.terminal === true,
            ),
          ).toBe(false);
          expect(
            existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "manifest.json")),
          ).toBe(false);
          const childRunIds = retainedPostReleaseControllerRunIds(runId);
          expect(childRunIds).toHaveLength(1);
          for (const childRunId of childRunIds) {
            expect(
              existsSync(
                resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", childRunId, "manifest.json"),
              ),
            ).toBe(false);
          }
          expect(run.stdout).not.toContain('"code":"S2_CLEANUP_OWNERSHIP_UNPROVEN"');
          expect(run.stdout).not.toContain('"code":"S2_POST_RELEASE_CONTROLLER_CLEANUP_UNPROVEN"');
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: four term-identity exit races overlap at a shared controller barrier",
    async () => {
      const barrierRoot = mkdtempSync(join(tmpdir(), "asimposium-s2-exit-race-load-"));
      const releasePendingPath = join(barrierRoot, "release.pending");
      const releasePath = join(barrierRoot, "release");
      const fixtures = Array.from({ length: 4 }, (_, index) => ({
        index,
        runId: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        barrierToken: `fixture-${index}-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      }));
      let settledBeforeRelease = 0;
      const runPromises = fixtures.map((fixture) =>
        runHarnessConcurrently(
          {
            S2_RUN_ID: fixture.runId,
            S2_SHELL_REGRESSION_TEST: "post-release-controller-term-identity-exit-race",
            S2_PLANT_POST_RELEASE_CONTROLLER_EXIT_BEFORE_TERM_IDENTITY: "1",
            S2_PLANT_POST_RELEASE_CONTROLLER_LOAD_BARRIER: "1",
            S2_PLANT_POST_RELEASE_CONTROLLER_LOAD_BARRIER_ROOT: barrierRoot,
            S2_PLANT_POST_RELEASE_CONTROLLER_LOAD_BARRIER_TOKEN: fixture.barrierToken,
            S2_PLANT_POST_RELEASE_CONTROLLER_LOAD_BARRIER_SIZE: String(fixtures.length),
          },
          S2_SHELL_REGRESSION_WATCHDOG_MS,
        ).finally(() => {
          settledBeforeRelease += 1;
        }),
      );
      let barrierFailure: Error | undefined;
      const readyRecordsByToken = new Map<string, ExitRaceLoadReadyRecord>();
      let releasePublished = false;
      try {
        const readyRecords = await waitForExitRaceLoadReadyRecords(
          barrierRoot,
          fixtures.map((fixture) => fixture.barrierToken),
        );
        for (const readyRecord of readyRecords) {
          readyRecordsByToken.set(readyRecord.token, readyRecord);
        }
        expect(readyRecords).toHaveLength(fixtures.length);
        expect(new Set(readyRecords.map((record) => record.controllerPid)).size).toBe(
          fixtures.length,
        );
        expect(new Set(readyRecords.map((record) => record.parentPid)).size).toBe(fixtures.length);
        expect(readyRecords.map((record) => record.token).sort()).toEqual(
          fixtures.map((fixture) => fixture.barrierToken).sort(),
        );
        expect(new Set(readyRecords.map((record) => record.size))).toEqual(
          new Set([fixtures.length]),
        );
        expect(settledBeforeRelease).toBe(0);
        expect(existsSync(releasePath)).toBe(false);
        expect(existsSync(releasePendingPath)).toBe(false);

        const barrierProcessSnapshot = captureS2LifecycleProcessTable();
        expect(barrierProcessSnapshot.status).toBe(0);
        expect(barrierProcessSnapshot.signal).toBeNull();
        const liveNonZombieRows = new Map(
          barrierProcessSnapshot.stdout
            .split("\n")
            .map((line) => line.trim().split(/\s+/u))
            .filter((fields) => fields.length >= 4 && fields[3]?.startsWith("Z") === false)
            .map((fields) => [Number(fields[0]), Number(fields[2])] as const)
            .filter(
              ([pid, parentPid]) =>
                Number.isSafeInteger(pid) &&
                pid > 0 &&
                Number.isSafeInteger(parentPid) &&
                parentPid > 0,
            ),
        );
        expect(
          readyRecords.every(
            (record) =>
              liveNonZombieRows.get(record.controllerPid) === record.parentPid &&
              liveNonZombieRows.has(record.parentPid),
          ),
        ).toBe(true);
        expect(
          readyRecords.every(
            (record) =>
              !readyRecords.some((otherRecord) => record.controllerPid === otherRecord.parentPid),
          ),
        ).toBe(true);
      } catch (error) {
        barrierFailure = error instanceof Error ? error : new Error(String(error));
      }

      try {
        writeFileSync(releasePendingPath, `exit-race-load-release ${fixtures.length}\n`, {
          encoding: "utf8",
          flag: "wx",
          mode: 0o600,
        });
        linkSync(releasePendingPath, releasePath);
        releasePublished = true;
      } catch (error) {
        const publicationFailure =
          error instanceof Error
            ? error
            : new Error(`release publication failed: ${String(error)}`);
        barrierFailure =
          barrierFailure === undefined
            ? publicationFailure
            : new AggregateError(
                [barrierFailure, publicationFailure],
                "exit-race load barrier observation and release publication both failed",
              );
      }

      const runs = await Promise.all(runPromises);
      const partialReadyFailures = collectAllFixtureVerificationFailures(fixtures, (fixture) => {
        const readyRecord = readExitRaceLoadReadyRecord(
          barrierRoot,
          fixture.barrierToken,
          fixtures.length,
        );
        if (readyRecord !== undefined) {
          readyRecordsByToken.set(fixture.barrierToken, readyRecord);
        }
      });
      if (partialReadyFailures.length !== 0) {
        const partialReadyFailure = new AggregateError(
          partialReadyFailures.map((failure) => failure.error),
          `partial exit-race ready-record parsing failed: fixtures=${partialReadyFailures
            .map((failure) => failure.index)
            .join(",")}`,
        );
        barrierFailure =
          barrierFailure === undefined
            ? partialReadyFailure
            : new AggregateError(
                [barrierFailure, partialReadyFailure],
                "exit-race barrier and partial ready-record parsing both failed",
              );
      }
      const survivorSnapshot = captureS2LifecycleProcessTable();
      let survivorRows: S2LifecycleProcessRow[] = [];
      let survivorSnapshotFailure: Error | undefined;
      try {
        survivorRows = parseS2LifecycleProcessRows(survivorSnapshot);
      } catch (error) {
        survivorSnapshotFailure = error instanceof Error ? error : new Error(String(error));
      }
      const failures = collectAllFixtureVerificationFailures(fixtures, (fixture, index) => {
        const run = runs[index];
        assertS2RunThenScanForSurvivors(
          `term-identity-exit-race-${fixture.index}`,
          () => {
            if (run === undefined) throw new Error(`missing concurrent exit-race run ${index}`);
            assertRetainedControllerOwnerMatchesReadyRecord(
              fixture.runId,
              readyRecordsByToken.get(fixture.barrierToken),
            );
            expect(releasePublished).toBe(true);
            expect(run.exitCode).toBe(0);
            expect(ndjsonRecords(run)).toContainEqual(
              expect.objectContaining({
                suite: "s2-shell-source-scope",
                scope: "shell-lifecycle-only",
                worker_graph_verified: false,
                cost_publication_allowed: false,
              }),
            );
            expect(run.stdout).not.toContain('"suite":"s2-krater-source-closure"');
            expect(ndjsonRecords(run)).toContainEqual(
              expect.objectContaining({
                suite: "s2-krater-shell",
                status: "pass",
                terminal: true,
                scenario: "controller-exit-between-liveness-and-term-identity-is-boundedly-reaped",
                initial_live_non_zombie: true,
                term_identity_failed_after_exit: true,
                signal_sent_to_unproved_identity: false,
                controller_reaped: true,
                no_controller_survivor: true,
              }),
            );
            expect(run.stdout).not.toContain(
              '"code":"S2_POST_RELEASE_CONTROLLER_CLEANUP_UNPROVEN"',
            );
          },
          () =>
            scanS2FixtureAndRetainedControllersForSurvivors(
              fixture.runId,
              survivorRows,
              readyRecordsByToken.get(fixture.barrierToken),
              survivorSnapshotFailure,
            ),
        );
      });
      const allFailures = [
        ...(barrierFailure === undefined ? [] : [{ index: -1, error: barrierFailure }]),
        ...failures,
      ];
      if (allFailures.length !== 0) {
        throw new AggregateError(
          allFailures.map((failure) => failure.error),
          `deterministic concurrent term-identity exit-race failures: ${allFailures
            .map((failure) => (failure.index === -1 ? "barrier" : failure.index))
            .join(",")}`,
        );
      }
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: retaining the exact-reap handoff record is refused before EXIT can re-inspect it",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
          S2_PLANT_LEGACY_RETAIN_STALE_HANDOFF: "1",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "legacy-leader-loss-stale-exact-reap-handoff",
        () => {
          // The exact residual kill still occurred. The sole plant leaves the
          // packed newest-supervisor record behind, and the handoff invariant
          // catches that stale state before ordinary EXIT cleanup can mistake it
          // for a new live ownership obligation.
          expect(run.exitCode).toBe(125);
          expect(run.stdout).toContain('"code":"S2_LEGACY_SUPERVISOR_INSPECTION_UNCERTAIN"');
          expect(run.stdout).toContain('"action":"kill-exact-residual-group"');
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-local-d1-upgrade",
              status: "fail",
              code: "S2_LEGACY_REAPED_HANDOFF_STALE",
            }),
          );
          // This one defect leaves the dead server record unhanded-off. It must remain a typed
          // cleanup refusal, not become a sealed evidence manifest that a still-live owner could
          // mutate after publication.
          expect(run.stdout).toContain('"code":"S2_CLEANUP_OWNERSHIP_UNPROVEN"');
          expect(run.stdout).toContain('"code":"S2_EVIDENCE_PUBLICATION_SKIPPED_UNPROVEN_CLEANUP"');
          expect(
            existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "manifest.json")),
          ).toBe(false);
          expect(run.stdout).not.toContain(
            "legacy-term-leader-loss-bounds-inspection-publishes-uncertainty-and-kills-only-exact-residual-group",
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: the ordinary clean-stop bypass cannot satisfy legacy leader-loss coverage",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
          S2_PLANT_LEGACY_CLEAN_STOP_BYPASS: "1",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "legacy-leader-loss-clean-stop-bypass",
        () => {
          expect(run.exitCode).toBe(1);
          expect(run.stdout).toContain(
            '"assertion":"payload-ready-in-exact-group-with-retained-state-fd"',
          );
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-shell",
              status: "fail",
              code: "S2_LEGACY_LEADER_LOSS_BRANCH_NOT_REACHED",
              observed: "ordinary-clean-stop",
              expected: "inspection-uncertain-exact-residual-group",
            }),
          );
          expect(run.stdout).toContain('"code":"S2_SHELL_REGRESSION_FAILED"');
          expect(run.stdout).not.toContain('"code":"S2_CLEANUP_OWNERSHIP_UNPROVEN"');
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-evidence",
              status: "fail",
              evidence_retention_status: "pass",
              captured_exit_code: 1,
              captured_run_status: "fail",
            }),
          );
          expect(run.stdout).not.toContain('"code":"S2_LEGACY_SUPERVISOR_INSPECTION_UNCERTAIN"');
          expect(run.stdout).not.toContain('"action":"kill-exact-residual-group"');
          expect(run.stdout).not.toContain(
            "legacy-term-leader-loss-bounds-inspection-publishes-uncertainty-and-kills-only-exact-residual-group",
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a post-KILL proof refusal never masquerades as an unreached KILL branch",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
          // Enabling the test-only barrier without its required identity tuple fails only after
          // the exact residual KILL has been sent and the group has disappeared.
          S2_PLANT_LEGACY_POSTCONDITION_LOAD_BARRIER: "1",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "legacy-leader-loss-post-kill-proof-refusal",
        () => {
          expect(run.exitCode).toBe(1);
          expect(run.stdout).toContain('"action":"kill-exact-residual-group"');
          expect(run.stdout).toContain('"code":"S2_LEGACY_POSTCONDITION_BARRIER_FAILED"');
          expect(run.stdout).not.toContain('"code":"S2_LEGACY_LEADER_LOSS_BRANCH_NOT_REACHED"');
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-evidence",
              status: "fail",
              evidence_retention_status: "pass",
              captured_exit_code: 1,
              captured_run_status: "fail",
            }),
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: malformed post-KILL lsof holders leave every measured-state field unknown",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
          S2_PLANT_LEGACY_POSTCONDITION_STATE_HOLDER: "malformed-lsof",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "legacy-leader-loss-malformed-postcondition-lsof",
        () => {
          expect(run.exitCode).toBe(1);
          expect(run.stdout).toContain('"action":"kill-exact-residual-group"');
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              tool: "bash+lsof+ps",
              suite: "s2-krater-local-d1-upgrade",
              status: "fail",
              code: "S2_LEGACY_EXACT_RESIDUAL_POSTCONDITION_UNPROVEN",
              check: "state-fd-scan",
              state_holder_count: null,
              controller_holds_state: null,
              exact_group_holds_state: null,
            }),
          );
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-evidence",
              status: "fail",
              evidence_retention_status: "pass",
              captured_exit_code: 1,
              captured_run_status: "fail",
            }),
          );
          expect(run.stdout).toContain('"code":"S2_SHELL_REGRESSION_FAILED"');
          expect(run.stdout).not.toContain(
            "legacy-term-leader-loss-bounds-inspection-publishes-uncertainty-and-kills-only-exact-residual-group",
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: failed post-KILL holder PGID lookup leaves exact-group state unknown",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
          S2_PLANT_LEGACY_POSTCONDITION_STATE_HOLDER: "ps-failure",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "legacy-leader-loss-postcondition-holder-ps-failure",
        () => {
          expect(run.exitCode).toBe(1);
          expect(run.stdout).toContain('"action":"kill-exact-residual-group"');
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              tool: "bash+lsof+ps",
              suite: "s2-krater-local-d1-upgrade",
              status: "fail",
              code: "S2_LEGACY_EXACT_RESIDUAL_POSTCONDITION_UNPROVEN",
              check: "state-fd-scan",
              state_holder_count: 1,
              controller_holds_state: true,
              exact_group_holds_state: null,
            }),
          );
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-evidence",
              status: "fail",
              evidence_retention_status: "pass",
              captured_exit_code: 1,
              captured_run_status: "fail",
            }),
          );
          expect(run.stdout).toContain('"code":"S2_SHELL_REGRESSION_FAILED"');
          expect(run.stdout).not.toContain(
            "legacy-term-leader-loss-bounds-inspection-publishes-uncertainty-and-kills-only-exact-residual-group",
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a legacy supervisor exit before watchdog spawn reports no launch observation",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
          S2_PLANT_SUPERVISOR_EXIT_BEFORE_WATCHDOG_PUBLICATION: "1",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "legacy-start-pre-publication-exit",
        () => {
          expect(run.exitCode).toBe(1);
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-shell",
              status: "fail",
              code: "S2_LEGACY_LEADER_LOSS_START_FAILED",
              start_failure_stage: "watchdog-publication",
              arm_consumed: true,
              spawn_attempted: false,
              watchdog_pid_published: false,
              supervisor_exit_status: 125,
            }),
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a pre-publication TERM is distinct from gate and checkpoint failure",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
          S2_PLANT_SUPERVISOR_SIGNAL_AFTER_ARM: "TERM",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "legacy-start-pre-publication-term",
        () => {
          expect(run.exitCode).toBe(1);
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-shell",
              status: "fail",
              code: "S2_LEGACY_LEADER_LOSS_START_FAILED",
              start_failure_stage: "watchdog-arm-ack",
              startup_phase: "signal-term",
              arm_consumed: false,
              spawn_attempted: false,
              watchdog_pid_published: false,
              supervisor_exit_status: 143,
            }),
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a wrong-PID launch sidecar is never reported as a completed checkpoint",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
          S2_PLANT_WATCHDOG_CHECKPOINT_CORRUPTION: "wrong-pid",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "legacy-start-wrong-pid-checkpoint",
        () => {
          expect(run.exitCode).toBe(1);
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-shell",
              status: "fail",
              code: "S2_LEGACY_LEADER_LOSS_START_FAILED",
              start_failure_stage: "watchdog-publication",
              arm_consumed: true,
              spawn_attempted: false,
              watchdog_pid_published: false,
              supervisor_exit_status: 125,
            }),
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "legacy leader-loss deterministically reaches exact residual cleanup under concurrent load",
    async () => {
      const barrierRoot = mkdtempSync(join(tmpdir(), "asimposium-s2-legacy-postcondition-load-"));
      const releasePendingPath = join(barrierRoot, "release.pending");
      const releasePath = join(barrierRoot, "release");
      const fixtures = Array.from({ length: 6 }, (_, index) => ({
        index,
        runId: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        barrierToken: `fixture-${index}-${randomUUID().replaceAll("-", "").slice(0, 16)}`,
      }));
      for (const fixture of fixtures) {
        console.log(
          JSON.stringify({
            suite: "s2-legacy-leader-loss-concurrent",
            fixture: fixture.index,
            phase: "start",
          }),
        );
      }
      let settledBeforeRelease = 0;
      const runPromises = fixtures.map((fixture) =>
        runCapturedConcurrently(
          "bash",
          [SCRIPT],
          {
            S2_RUN_ID: fixture.runId,
            S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
            S2_PLANT_LEGACY_POSTCONDITION_LOAD_BARRIER: "1",
            S2_PLANT_LEGACY_POSTCONDITION_LOAD_BARRIER_ROOT: barrierRoot,
            S2_PLANT_LEGACY_POSTCONDITION_LOAD_BARRIER_TOKEN: fixture.barrierToken,
            S2_PLANT_LEGACY_POSTCONDITION_LOAD_BARRIER_SIZE: String(fixtures.length),
          },
          S2_SHELL_REGRESSION_WATCHDOG_MS,
        ).finally(() => {
          settledBeforeRelease += 1;
        }),
      );
      let barrierFailure: Error | undefined;
      let releasePublished = false;
      try {
        const readyRecords = await waitForLegacyPostconditionLoadReadyRecords(
          barrierRoot,
          fixtures.map((fixture) => fixture.barrierToken),
          LEGACY_POSTCONDITION_LOAD_BARRIER_WAIT_MS,
        );
        expect(readyRecords).toHaveLength(fixtures.length);
        expect(new Set(readyRecords.map((record) => record.controllerPid)).size).toBe(
          fixtures.length,
        );
        expect(new Set(readyRecords.map((record) => record.parentPid)).size).toBe(fixtures.length);
        expect(
          new Set(readyRecords.flatMap((record) => [record.controllerPid, record.parentPid])).size,
        ).toBe(fixtures.length * 2);
        expect(new Set(readyRecords.map((record) => record.residualPgid)).size).toBe(
          fixtures.length,
        );
        expect(readyRecords.map((record) => record.token).sort()).toEqual(
          fixtures.map((fixture) => fixture.barrierToken).sort(),
        );
        expect(new Set(readyRecords.map((record) => record.size))).toEqual(
          new Set([fixtures.length]),
        );
        expect(settledBeforeRelease).toBe(0);
        expect(existsSync(releasePath)).toBe(false);
        expect(existsSync(releasePendingPath)).toBe(false);

        const barrierRows = parseS2LifecycleProcessRows(captureS2LifecycleProcessTable());
        const liveRows = barrierRows.filter((row) => !row.status.startsWith("Z"));
        const liveRowsByPid = new Map(liveRows.map((row) => [row.pid, row] as const));
        expect(
          readyRecords.every((record) => {
            const controller = liveRowsByPid.get(record.controllerPid);
            return (
              controller?.parentPid === record.parentPid &&
              liveRowsByPid.has(record.parentPid) &&
              record.controllerPid !== record.parentPid &&
              record.residualPgid !== record.controllerPid &&
              record.residualPgid !== record.parentPid
            );
          }),
        ).toBe(true);
        expect(
          readyRecords.every((record) => liveRows.every((row) => row.pgid !== record.residualPgid)),
        ).toBe(true);
      } catch (error) {
        barrierFailure = error instanceof Error ? error : new Error(String(error));
      }

      try {
        writeFileSync(releasePendingPath, `legacy-postcondition-release ${fixtures.length}\n`, {
          encoding: "utf8",
          flag: "wx",
          mode: 0o600,
        });
        linkSync(releasePendingPath, releasePath);
        releasePublished = true;
      } catch (error) {
        const publicationFailure =
          error instanceof Error
            ? error
            : new Error(`legacy postcondition release publication failed: ${String(error)}`);
        barrierFailure =
          barrierFailure === undefined
            ? publicationFailure
            : new AggregateError(
                [barrierFailure, publicationFailure],
                "legacy postcondition barrier observation and release publication both failed",
              );
      }

      const runs = await Promise.all(runPromises);
      const survivorSnapshot = captureS2LifecycleProcessTable();

      const fixtureFailures = collectAllFixtureVerificationFailures(fixtures, (fixture, index) => {
        const run = runs[index];
        assertS2RunThenScanForSurvivors(
          `legacy-leader-loss-concurrent-${fixture.index}`,
          () => {
            if (run === undefined) {
              throw new Error(`concurrent fixture result missing: fixture=${fixture.index}`);
            }
            expect(ndjsonRecords(run)).toContainEqual(
              expect.objectContaining({
                suite: "s2-shell-source-scope",
                scope: "shell-lifecycle-only",
                worker_graph_verified: false,
                cost_publication_allowed: false,
              }),
            );
            expect(run.stdout).not.toContain('"suite":"s2-krater-source-closure"');
            const evidencePass = run.stdout
              .split("\n")
              .some(
                (line) =>
                  line.includes('"suite":"s2-krater-evidence"') &&
                  line.includes('"status":"pass"') &&
                  line.includes('"evidence_retention_status":"pass"') &&
                  line.includes('"captured_exit_code":0') &&
                  line.includes('"captured_run_status":"pass"'),
              );
            const missing = [
              run.exitCode === 0 ? undefined : "exit-zero",
              run.stdout.includes(
                '"assertion":"payload-ready-in-exact-group-with-retained-state-fd"',
              )
                ? undefined
                : "causal-ready",
              run.stdout.includes('"code":"S2_LEGACY_SUPERVISOR_INSPECTION_UNCERTAIN"')
                ? undefined
                : "uncertainty-code",
              run.stdout.includes('"action":"kill-exact-residual-group"')
                ? undefined
                : "exact-kill-action",
              !run.stdout.includes('"code":"S2_LEGACY_EXACT_RESIDUAL_POSTCONDITION_UNPROVEN"')
                ? undefined
                : "postcondition-refusal",
              !run.stdout.includes('"code":"S2_LEGACY_POSTCONDITION_BARRIER_FAILED"')
                ? undefined
                : "barrier-refusal",
              !run.stdout.includes('"code":"S2_LEGACY_LEADER_LOSS_BRANCH_NOT_REACHED"')
                ? undefined
                : "ordinary-clean-stop-refusal",
              run.stdout.includes(
                "legacy-term-leader-loss-bounds-inspection-publishes-uncertainty-and-kills-only-exact-residual-group",
              )
                ? undefined
                : "terminal-scenario",
              releasePublished ? undefined : "shared-release",
              evidencePass ? undefined : "evidence-pass",
            ].filter((entry): entry is string => entry !== undefined);
            if (missing.length !== 0) {
              throw new Error(
                `concurrent fixture proof incomplete: fixture=${fixture.index}; ` +
                  `missing=${missing.join(",")}; ` +
                  `codes=${typedDiagnosticCodes(run).join(",") || "NO_TYPED_CODE"}; ` +
                  `stdout_bytes=${Buffer.byteLength(run.stdout)}; ` +
                  `stderr_bytes=${Buffer.byteLength(run.stderr)}; ` +
                  `retained_logs=${run.retainedLogs}`,
              );
            }
          },
          () => parseS2LifecycleProcessTable(fixture.runId, survivorSnapshot),
        );
        console.log(
          JSON.stringify({
            suite: "s2-legacy-leader-loss-concurrent",
            fixture: fixture.index,
            phase: "pass",
          }),
        );
      });
      const failures = fixtureFailures.map(({ index, error }) => {
        const fixture = fixtures[index];
        const run = runs[index];
        console.log(
          JSON.stringify({
            suite: "s2-legacy-leader-loss-concurrent",
            fixture: fixture?.index ?? index,
            phase: "fail",
            code: "S2_CONCURRENT_FIXTURE_FAILED",
            exit_code: run?.exitCode ?? 125,
            typed_codes: run === undefined ? [] : typedDiagnosticCodes(run),
            stdout_bytes: run === undefined ? 0 : Buffer.byteLength(run.stdout),
            stderr_bytes: run === undefined ? 0 : Buffer.byteLength(run.stderr),
            retained_logs: run?.retainedLogs ?? "unavailable",
          }),
        );
        return new Error(
          `concurrent fixture failed: fixture=${fixture?.index ?? index}; ` +
            `retained_logs=${run?.retainedLogs ?? "unavailable"}`,
          { cause: error },
        );
      });
      const allFailures = [...(barrierFailure === undefined ? [] : [barrierFailure]), ...failures];
      if (allFailures.length !== 0) {
        throw new AggregateError(
          allFailures,
          `concurrent S2 legacy leader-loss verification failed: ` +
            `barrier=${barrierFailure === undefined ? "pass" : "fail"}; ` +
            `fixtures=${fixtureFailures.map(({ index }) => fixtures[index]?.index ?? index).join(",") || "none"}`,
        );
      }
    },
    CONCURRENT_LEGACY_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a retained evidence receipt labels the failed run it captured",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        { S2_RUN_ID: runId, S2_SHELL_REGRESSION_TEST: "not-a-registered-mode" },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      expect(run.exitCode).toBe(2);
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-shell",
          status: "fail",
          code: "S2_SHELL_REGRESSION_FAILED",
          exit_code: 2,
        }),
      );
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-evidence",
          status: "fail",
          evidence_retention_status: "pass",
          captured_exit_code: 2,
          captured_run_status: "fail",
        }),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  /**
   * The owned-command wrappers.
   *
   * `s2_run_owned_deadline` and `s2_bounded_capture` are the only bound on every
   * external command the harness runs, so a wrapper that can hang is a harness
   * that can hang. These plants run against the real helpers rather than a copy
   * and cover pre-handshake cleanup, the direct-child reap certificate, and a
   * TERM-resistant descendant holding capture pipes open.
   */
  test("bounded capture distinguishes native failures without exposing captured bytes", () => {
    const shell = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
    const start = shell.indexOf("s2_remaining_main_deadline() {");
    const end = shell.indexOf("s2_current_source_digest() {", start);
    expect(start).toBeGreaterThanOrEqual(0);
    expect(end).toBeGreaterThan(start);
    const setup = `set -euo pipefail
S2_MAIN_DEADLINE_AT=$((SECONDS + 30))
S2_PROVENANCE_COMMAND_DEADLINE_SECONDS=10
S2_PLANT_WRAPPER_DEADLINE_SECONDS=0009
${shell.slice(start, end)}
s2_bounded_capture perl -e "$1"`;
    for (const [program, expectedStatus, outcome] of [
      ['print "capture-private-marker";', 0, undefined],
      ['print "capture-private-marker"; exit 124;', 124, "child-exit"],
      ['print "capture-private-marker"; kill 15, $$;', 143, "child-signal"],
    ] as const) {
      const run = runCaptured("bash", ["-c", setup, "s2-capture-diagnostic", program], {}, 30_000);
      const diagnostics = ndjsonRecords({ ...run, stdout: run.stderr });
      expect(run.exitCode).toBe(expectedStatus === 0 ? 0 : 1);
      expect(run.stdout).toBe(expectedStatus === 0 ? "capture-private-marker" : "");
      expect(run.stderr).not.toContain("capture-private-marker");
      if (outcome === undefined) {
        expect(diagnostics).toEqual([]);
      } else {
        expect(diagnostics).toEqual([
          {
            suite: "s2-owned-command",
            record_type: "diagnostic",
            outcome,
            ...(outcome === "child-exit" ? { exit_code: 124 } : { signal: 15 }),
          },
          {
            suite: "s2-bounded-capture",
            record_type: "diagnostic",
            owned_program_status: expectedStatus,
            chosen_timeout_seconds: 9,
          },
        ]);
      }
    }
  });

  test(
    "PLANTED: a deadline expiring before setsid still terminates and reaps",
    () => {
      const run = runHarnessSync(
        {
          S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
          S2_SHELL_REGRESSION_TEST: "owned-wrapper-pre-setsid",
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(run.exitCode).toBe(0);
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-shell",
          status: "pass",
          scenario: "owned-wrapper-deadline-before-setsid-terminates-without-hanging",
          // 124 is the honest timeout. 123 would mean the group outlived the
          // kill, which is a different fact and must not read as a clean one.
          wrapper_status: 124,
          survivors: 0,
        }),
      );
      expect(ndjsonRecords({ ...run, stdout: run.stderr })).toContainEqual({
        suite: "s2-owned-command",
        record_type: "diagnostic",
        outcome: "deadline",
        cleanup_proven: true,
      });
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: clean timeout is refused when the direct-child reap certificate is withheld",
    () => {
      const run = runHarnessSync(
        {
          S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
          S2_SHELL_REGRESSION_TEST: "owned-wrapper-reap-certificate",
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(run.exitCode).toBe(0);
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-shell",
          status: "pass",
          scenario:
            "owned-wrapper-refuses-clean-timeout-without-positive-direct-child-reap-certificate",
          // 123 is cleanup-unproven. Returning 124 here would falsely certify
          // that the owned command was fully reaped.
          wrapper_status: 123,
          survivors: 0,
        }),
      );
      expect(ndjsonRecords({ ...run, stdout: run.stderr })).toContainEqual({
        suite: "s2-owned-command",
        record_type: "diagnostic",
        outcome: "deadline",
        cleanup_proven: false,
      });
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a TERM-resistant descendant is escalated to KILL and proven gone",
    () => {
      const run = runHarnessSync(
        {
          S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
          S2_SHELL_REGRESSION_TEST: "owned-wrapper-term-resistant",
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(run.exitCode).toBe(0);
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-shell",
          status: "pass",
          scenario: "owned-wrapper-term-resistant-descendant-is-killed-and-proven-gone",
          survivors: 0,
        }),
      );
      const diagnostics = ndjsonRecords({ ...run, stdout: run.stderr });
      expect(diagnostics).toContainEqual({
        suite: "s2-owned-command",
        record_type: "diagnostic",
        outcome: "deadline",
        cleanup_proven: true,
      });
      expect(diagnostics).toContainEqual({
        suite: "s2-bounded-capture",
        record_type: "diagnostic",
        owned_program_status: 124,
        chosen_timeout_seconds: 1,
      });
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  /**
   * Listener attribution.
   *
   * Six S-2 fixtures run concurrently and can collide on a port, so a
   * machine-global listener scan reported a healthy sibling as this run's
   * survivor. Ownership is now decided by exact pgid, marker, or persist path.
   * The plant runs all three cases against a real concurrent listener, because
   * assigning distinct ports would hide the defect rather than prove it fixed.
   */
  test(
    "PLANTED: a concurrent foreign listener is not this run's survivor, but owned ones are",
    () => {
      const run = runHarnessSync(
        {
          S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
          S2_SHELL_REGRESSION_TEST: "foreign-listener-attribution",
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(run.exitCode).toBe(0);
      const records = ndjsonRecords(run);
      // The foreign listener gets its own typed diagnostic and does not fail
      // this run: an honest observation about someone else.
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-foreign-listener",
          status: "info",
          code: "S2_FOREIGN_LISTENER_OBSERVED",
          owned_listener_pids: "",
        }),
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-shell",
          status: "pass",
          scenario:
            "concurrent-foreign-listener-is-not-this-runs-survivor-while-marker-and-pgid-owned-listeners-still-are",
          // Not blanket permissiveness: a marker-named listener is still caught
          // by the process sweep, and a pgid-owned one by the listener scan.
          marker_check: "process-match",
          pgid_check: "listener-scan",
        }),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  /**
   * The frozen source snapshot.
   *
   * The commit used to be linked to a live working tree that was checked and
   * then left unlocked. It is now linked to bytes already written to retained
   * evidence, which later drift cannot move.
   */
  test(
    "the source snapshot is frozen, exact, and cannot be rewritten",
    () => {
      const run = runHarnessSync(
        {
          S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
          S2_SHELL_REGRESSION_TEST: "source-snapshot-freeze",
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(run.exitCode).toBe(0);
      const records = ndjsonRecords(run);
      const snapshot = records.find((record) => record.suite === "s2-source-snapshot");
      expect(snapshot).toEqual(
        expect.objectContaining({ status: "pass", aggregate_digest: expect.any(String) }),
      );
      // Every provenance path is covered, not a convenient subset.
      expect(snapshot?.entries).toBe(declaredSourcePaths().length);
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-shell",
          status: "pass",
          scenario: "source-snapshot-is-frozen-exact-and-not-rewritable",
        }),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  /**
   * Execution-source closure.
   *
   * The retained receipt is S-2 Krater evidence, not a cost-model artifact: its
   * manifest version is `s2-krater-evidence-v2`, its scope is
   * `local-workerd-d1-do`, its bindings name DB and KRATER_OUTBOX, and its p95
   * fields measure the Worker write path. So `source_digest` has to close over
   * the executed Worker bytes, not only over the cost verifier.
   *
   * A hand-maintained list cannot support that: it was silently missing
   * `scripts/harness/runner.ts` and `packages/contracts/src/diagnostic-safety.ts`.
   * The harness now derives closure from the import graph over all five entry
   * points, and this walk is independent of the harness so a deleted or
   * bypassed checker still fails here.
   */
  const CLOSURE_ENTRY_POINTS = [
    "scripts/verify-cost-model.ts",
    "apps/wire/src/krater/worker.ts",
    "apps/wire/src/krater/krater.ts",
    "apps/wire/src/krater/outbox-do.ts",
    "apps/wire/src/krater/s2-client.ts",
  ];

  test("the declared source list is closed over every executed import graph", () => {
    const listed = new Set(declaredSourcePaths());
    const walk = runCaptured(
      "bun",
      [
        "--eval",
        `
        import {
          closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
        } from "node:fs";
        import { dirname, isAbsolute, relative, resolve } from "node:path";
        import ts from "typescript";
        const repoRoot = realpathSync(process.cwd());
        const MAX_SOURCE_BYTES = 4 * 1024 * 1024;
        const withinRepo = (candidate) => {
          const rel = relative(repoRoot, candidate);
          return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
        };
        const sourceError = (reason) => { throw new Error(reason); };
        const inspectSafeSource = (candidate) => {
          if (!withinRepo(candidate)) sourceError("source-escapes-repository");
          let info;
          try {
            info = lstatSync(candidate);
          } catch (error) {
            if (error && typeof error === "object" && error.code === "ENOENT") return undefined;
            sourceError("source-lstat-failed");
          }
          if (info.isSymbolicLink()) sourceError("symlinked-source");
          if (!info.isFile()) return undefined;
          if (info.size > MAX_SOURCE_BYTES) sourceError("source-too-large");
          let real;
          try { real = realpathSync(candidate); } catch { sourceError("source-realpath-failed"); }
          if (real !== candidate || !withinRepo(real)) sourceError("symlinked-source");
          return info;
        };
        const isSafeSourceFile = (candidate) => inspectSafeSource(candidate) !== undefined;
        const readTrustedSource = (candidate) => {
          const checked = inspectSafeSource(candidate);
          if (checked === undefined) sourceError("unreadable-source");
          let descriptor;
          try {
            descriptor = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW);
          } catch {
            sourceError("source-open-failed");
          }
          try {
            let info;
            try { info = fstatSync(descriptor); } catch { sourceError("source-fstat-failed"); }
            if (!info.isFile()) sourceError("non-regular-source");
            if (info.size > MAX_SOURCE_BYTES) sourceError("source-too-large");
            if (info.dev !== checked.dev || info.ino !== checked.ino) {
              sourceError("source-raced-before-read");
            }
            const buffer = Buffer.alloc(info.size);
            let offset = 0;
            while (offset < info.size) {
              let bytesRead;
              try {
                bytesRead = readSync(descriptor, buffer, offset, info.size - offset, offset);
              } catch {
                sourceError("source-read-failed");
              }
              if (bytesRead <= 0) break;
              offset += bytesRead;
            }
            if (offset !== info.size) sourceError("short-source-read");
            return buffer.toString("utf8");
          } finally {
            try { closeSync(descriptor); } catch { /* no trusted bytes after close failure */ }
          }
        };
        const listed = new Set(
          ${JSON.stringify(declaredSourcePaths())}.map((path) => resolve(repoRoot, path)),
        );
        const exportsMapFor = (packageRoot) => {
          const packageManifestPath = resolve(packageRoot, "package.json");
          if (!listed.has(packageManifestPath)) sourceError("package-manifest-unlisted");
          if (!isSafeSourceFile(packageManifestPath)) sourceError("package-manifest-unreadable");
          let manifest;
          try { manifest = JSON.parse(readTrustedSource(packageManifestPath)); } catch (error) {
            if (error instanceof Error && error.message.startsWith("source-")) throw error;
            sourceError("package-manifest-json-invalid");
          }
          if (manifest === null || typeof manifest !== "object") {
            sourceError("package-manifest-json-invalid");
          }
          const exportsMap = manifest.exports ?? {};
          if (exportsMap === null || typeof exportsMap !== "object") {
            sourceError("package-manifest-json-invalid");
          }
          return exportsMap;
        };
        // The Worker sources import extensionless, so a resolver without this
        // cannot walk them at all — it throws ENOENT on "./krater".
        const resolveLocalFile = (base) => {
          if (!withinRepo(base)) sourceError("import-escapes-repository");
          for (const candidate of [base, base + ".ts", base + "/index.ts"]) {
            if (isSafeSourceFile(candidate)) return candidate;
          }
          sourceError("unresolved-relative-import");
        };
        const resolveSpecifier = (specifier, importer) => {
          if (specifier.startsWith("node:") || specifier.startsWith("bun:")) return undefined;
          if (isAbsolute(specifier) || /^[A-Za-z][A-Za-z0-9+.-]*:/.test(specifier)) {
            sourceError("import-escapes-repository");
          }
          if (specifier.startsWith(".")) {
            return resolveLocalFile(resolve(dirname(importer), specifier));
          }
          if (specifier.startsWith("@asimposium/")) {
            const [name, ...parts] = specifier.slice("@asimposium/".length).split("/");
            const packageRoot = resolve(repoRoot, "packages", name);
            if (!withinRepo(packageRoot)) sourceError("import-escapes-repository");
            const subpath = parts.length === 0 ? "." : "./" + parts.join("/");
            const target = exportsMapFor(packageRoot)[subpath];
            if (typeof target !== "string") sourceError("unmapped-export");
            const resolved = resolve(packageRoot, target);
            if (!withinRepo(resolved)) sourceError("import-escapes-repository");
            return resolved;
          }
          return undefined;
        };
        const seen = new Set();
        const walk = (pathname) => {
          const absolute = resolve(repoRoot, pathname);
          if (seen.has(absolute)) return;
          seen.add(absolute);
          if (!withinRepo(absolute)) sourceError("entry-escapes-repository");
          if (!listed.has(absolute)) sourceError("unlisted-source");
          if (!isSafeSourceFile(absolute)) sourceError("unreadable-source");
          const source = readTrustedSource(absolute);
          if (/\\.(?:md|txt|json)$/.test(absolute)) return;
          if (!/\\.(?:ts|tsx|mts|cts|js|jsx|mjs|cjs)$/.test(absolute)) sourceError("unsupported-source-kind");
          const parsed = ts.createSourceFile(absolute, source, ts.ScriptTarget.Latest);
          if (parsed.parseDiagnostics.length !== 0) sourceError("source-parse-failed");
          // Independent traversal of real syntax: comments/string bodies are
          // data, fixed lazy imports are reachable source, computed imports
          // cannot supply a closed graph. Type dependencies are retained too.
          const visit = (node) => {
            let specifier;
            if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) {
              specifier = node.moduleSpecifier;
            } else if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
              specifier = node.arguments[0];
              if (!specifier) sourceError("dynamic-import");
            } else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
              specifier = node.moduleReference.expression;
              if (!specifier) sourceError("dynamic-import");
            } else if (ts.isCallExpression(node) && (
              (ts.isIdentifier(node.expression) && node.expression.text === "require") ||
              (ts.isPropertyAccessExpression(node.expression) &&
                ts.isIdentifier(node.expression.expression) &&
                ((node.expression.expression.text === "require" && node.expression.name.text === "resolve") ||
                  (node.expression.expression.text === "module" && node.expression.name.text === "require")))
            )) {
              specifier = node.arguments[0];
              if (!specifier) sourceError("dynamic-import");
            } else if (ts.isImportTypeNode(node)) {
              specifier = ts.isLiteralTypeNode(node.argument) ? node.argument.literal : node.argument;
            }
            if (specifier !== undefined) {
              if (!ts.isStringLiteralLike(specifier)) sourceError("dynamic-import");
              const next = resolveSpecifier(specifier.text, absolute);
              if (next !== undefined) walk(next);
            }
            ts.forEachChild(node, visit);
          };
          visit(parsed);
        };
        const KNOWN_REASONS = new Set([
          "dynamic-import", "entry-escapes-repository", "import-escapes-repository",
          "non-regular-source", "package-manifest-json-invalid", "package-manifest-unlisted",
          "package-manifest-unreadable", "short-source-read", "source-escapes-repository",
          "source-fstat-failed", "source-lstat-failed", "source-open-failed", "source-raced-before-read",
          "source-read-failed", "source-realpath-failed", "source-too-large", "symlinked-source",
          "source-parse-failed", "unlisted-source", "unmapped-export", "unreadable-source", "unresolved-relative-import",
          "unsupported-source-kind",
        ]);
        try {
          for (const entry of ${JSON.stringify(CLOSURE_ENTRY_POINTS)}) walk(entry);
        } catch (error) {
          const reason = error instanceof Error ? error.message : "";
          process.stdout.write("walk-error\\t" + (KNOWN_REASONS.has(reason) ? reason : "walker-native-failure"));
          process.exit(0);
        }
        process.stdout.write([...seen].map((p) => relative(repoRoot, p)).sort().join("\\n"));
        `,
      ],
      {},
      S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
    );
    expect(walk.exitCode).toBe(0);
    expect(walk.stderr).toContain(`retained_logs=${walk.retainedLogs}`);
    expect(walk.stdout).not.toBe("");
    const reached = walk.stdout.split("\n").filter(Boolean);
    // A vacuous walk would make the closure assertion trivially true, so the
    // cost-model and Worker halves are both required to be present.
    expect(reached).toContain("scripts/harness/runner.ts");
    expect(reached).toContain("packages/contracts/src/diagnostic-safety.ts");
    expect(reached).toContain("apps/wire/src/krater/worker.ts");
    expect(reached).toContain("apps/wire/src/krater/krater.ts");
    expect(reached).toContain("apps/wire/src/krater/outbox-do.ts");
    expect(reached).toContain("apps/wire/src/krater/s2-client.ts");
    expect(reached).toContain("packages/contracts/src/screening.ts");
    expect(reached).toContain("packages/contracts/src/sessions.ts");
    expect(reached).toContain("packages/protocol/src/index.ts");
    expect(reached).toContain("packages/render/src/index.ts");
    expect(reached).toContain("apps/wire/src/ledger/claim-dependency-snapshot.ts");
    expect(reached.length).toBeGreaterThan(10);
    expect(reached.filter((path) => !listed.has(path))).toEqual([]);
  });

  /**
   * Containment.
   *
   * The walker resolves relative specifiers, which makes every import string an
   * input it must not trust. Without a repository-root rule, an import shaped
   * like `../../../../tmp/x` would be read and its absolute path serialized into
   * the published closure record. The plant appends an escaping entry point so
   * the real gate is exercised, rather than putting an escaping import into the
   * repository to be scanned.
   */
  test("PLANTED: a relative traversal closure entry point is refused", () => {
    const escapingEntry = "../../../../outside-repository/closure-plant.ts";
    const run = runHarnessSync(
      {
        S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
        S2_PLANT_SOURCE_CLOSURE_ESCAPE_ENTRY: escapingEntry,
      },
      S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
    );
    const records = ndjsonRecords(run);
    expect(records).toContainEqual(
      expect.objectContaining({
        suite: "s2-krater-source-closure",
        status: "fail",
        // A containment breach is a walk error, not an "unlisted" finding: the
        // latter would publish the out-of-tree path it just refused to trust.
        code: "S2_SOURCE_CLOSURE_WALK_FAILED",
        reason: "entry-escapes-repository",
      }),
    );
    expect(run.stdout).not.toContain("S2_SOURCE_CLOSURE_INCOMPLETE");
    expect(run.stdout).not.toContain("outside-repository");
    expect(run.stdout).not.toContain(REPOSITORY_ROOT);
    expect(
      records.some(
        (record) => record.suite === "s2-krater-source-closure" && record.status === "pass",
      ),
    ).toBe(false);
  });

  test("the harness publishes exactly the entry points it verified", () => {
    // An advertised scope narrower than the walked scope is the same class of
    // overstatement the closure gate exists to prevent.
    const script = readFileSync(resolve(REPOSITORY_ROOT, SCRIPT), "utf8");
    const block = /^readonly -a S2_CLOSURE_ENTRY_POINT_LIST=\(\n([\s\S]*?)^\)$/m.exec(script);
    const body = block?.[1];
    if (body === undefined) throw new Error("S2_CLOSURE_ENTRY_POINT_LIST not found");
    const declared = body
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("#"));
    expect(declared).toEqual(CLOSURE_ENTRY_POINTS);
    const listed = new Set(declaredSourcePaths());
    for (const entry of declared) expect(listed.has(entry)).toBe(true);
  });

  test(
    "the provenance lane publishes the full source-closure verdict, so a removed checker is visible",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        { S2_RUN_ID: runId, S2_SHELL_REGRESSION_TEST: "source-provenance-drift" },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-closure",
          status: "pass",
          entry_point_count: 5,
          // Exact, not a substring match: a partial assertion would still pass if
          // the harness silently narrowed the published scope back to the cost
          // verifier, which is precisely the overstatement this record guards.
          entry_points: CLOSURE_ENTRY_POINTS.join(","),
        }),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "shell-only lifecycle proof cannot publish a Worker cost receipt",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "legacy-leader-loss",
          S2_PLANT_SHELL_COST_PUBLICATION: "1",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "shell-only-cost-publication-refused",
        () => {
          expect(run.exitCode).toBe(125);
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-shell-source-scope",
              scope: "shell-lifecycle-only",
              worker_graph_verified: false,
              cost_publication_allowed: false,
            }),
          );
          expect(run.stdout).not.toContain('"suite":"s2-krater-source-closure"');
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-cost-publication",
              status: "refused",
              code: "S2_SOURCE_CLOSURE_REQUIRED",
            }),
          );
          for (const name of [
            "s2-cost-input.json",
            "manifest.json",
            "s2-cost-publication.json",
            "s2-cost-publication-commit.json",
          ]) {
            expect(
              existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, name)),
            ).toBe(false);
          }
        },
        () => parseS2LifecycleProcessTable(runId, captureS2LifecycleProcessTable()),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "product and shell closure plants still reject an incomplete Worker graph before execution",
    () => {
      for (const regression of [undefined, "legacy-leader-loss", "indexed-phase-status"]) {
        const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
        const run = runHarnessSync(
          {
            S2_RUN_ID: runId,
            S2_PLANT_SOURCE_CLOSURE_OMIT: "packages/contracts/package.json",
            ...(regression === undefined ? {} : { S2_SHELL_REGRESSION_TEST: regression }),
          },
          S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
        );
        expect(run.exitCode).toBe(1);
        expect(ndjsonRecords(run)).toContainEqual(
          expect.objectContaining({
            suite: "s2-krater-source-closure",
            status: "fail",
            code: "S2_SOURCE_CLOSURE_WALK_FAILED",
            reason: "package-manifest-unlisted",
          }),
        );
        expect(run.stdout).not.toContain('"suite":"s2-shell-source-scope"');
        expect(
          existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "manifest.json")),
        ).toBe(false);
      }
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: omitting the contracts manifest fails before it can direct bare-import resolution",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "provenance",
          S2_PLANT_SOURCE_CLOSURE_OMIT: "packages/contracts/package.json",
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      const records = ndjsonRecords(run);
      expect(run.exitCode).toBe(1);
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-closure",
          status: "fail",
          code: "S2_SOURCE_CLOSURE_WALK_FAILED",
          reason: "package-manifest-unlisted",
        }),
      );
      expect(run.stdout).not.toContain("packages/contracts/package.json");
      expect(run.stdout).not.toContain(REPOSITORY_ROOT);
      expect(run.stdout).not.toContain('"suite":"s2-cost-publication"');
      expect(
        records.some(
          (record) => record.suite === "s2-krater-source-closure" && record.status === "pass",
        ),
      ).toBe(false);
      expect(
        existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "manifest.json")),
      ).toBe(false);
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  // The worker now imports createApp, so @asimposium/protocol and
  // @asimposium/render are walked as local workspace source through the resolver
  // extension. These two plants prove that resolution is causal: omit a reached
  // protocol asset or a reached render source and the real walker must name it
  // as unlisted rather than silently treating the workspace package as a listed
  // bun.lock dependency.
  test(
    "PLANTED: omitting a reached protocol text asset fails the closure as unlisted",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const omitted = "packages/protocol/assets/protocol.md";
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "provenance",
          S2_PLANT_SOURCE_CLOSURE_OMIT: omitted,
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      const records = ndjsonRecords(run);
      expect(run.exitCode).toBe(1);
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-closure",
          status: "fail",
          code: "S2_SOURCE_CLOSURE_INCOMPLETE",
          unlisted: omitted,
        }),
      );
      expect(run.stdout).not.toContain(REPOSITORY_ROOT);
      expect(
        records.some(
          (record) => record.suite === "s2-krater-source-closure" && record.status === "pass",
        ),
      ).toBe(false);
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: omitting a reached render source fails the closure as unlisted",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const omitted = "packages/render/src/pack-composer.ts";
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "provenance",
          S2_PLANT_SOURCE_CLOSURE_OMIT: omitted,
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      const records = ndjsonRecords(run);
      expect(run.exitCode).toBe(1);
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-closure",
          status: "fail",
          code: "S2_SOURCE_CLOSURE_INCOMPLETE",
          unlisted: omitted,
        }),
      );
      expect(run.stdout).not.toContain(REPOSITORY_ROOT);
      expect(
        records.some(
          (record) => record.suite === "s2-krater-source-closure" && record.status === "pass",
        ),
      ).toBe(false);
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a run-owned computed import is rejected by both closure walkers before publication",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "provenance",
          S2_PLANT_SOURCE_CLOSURE_DYNAMIC_IMPORT: "1",
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      const records = ndjsonRecords(run);
      expect(run.exitCode).toBe(1);
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-closure",
          status: "fail",
          code: "S2_SOURCE_CLOSURE_WALK_FAILED",
          reason: "dynamic-import",
        }),
      );
      expect(run.stdout).not.toContain("closure-dynamic-import.ts");
      expect(run.stdout).not.toContain(REPOSITORY_ROOT);
      expect(run.stdout).not.toContain('"suite":"s2-cost-publication"');
      expect(
        records.some(
          (record) => record.suite === "s2-krater-source-closure" && record.status === "pass",
        ),
      ).toBe(false);

      // Keep this independent walker file-backed too. Under Bun's test
      // runner, raw spawnSync pipes can report an empty stdout despite the
      // child exiting zero, which would make this causal plant nondeterministic.
      const independent = runCaptured(
        "bun",
        [
          "--eval",
          `
          import {
            closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync,
          } from "node:fs";
          import { isAbsolute, relative, resolve } from "node:path";
          const root = realpathSync(process.cwd());
          const candidate = resolve(root, Bun.argv[1]);
          const within = (path) => {
            const rel = relative(root, path);
            return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
          };
          const fail = (reason) => { throw new Error(reason); };
          if (!within(candidate)) fail("source-escapes-repository");
          let checked;
          try { checked = lstatSync(candidate); } catch { fail("source-lstat-failed"); }
          if (checked.isSymbolicLink()) fail("symlinked-source");
          if (!checked.isFile()) fail("non-regular-source");
          if (checked.size > 4 * 1024 * 1024) fail("source-too-large");
          let real;
          try {
            real = realpathSync(candidate);
          } catch {
            fail("source-realpath-failed");
          }
          if (real !== candidate) fail("symlinked-source");
          let descriptor;
          try { descriptor = openSync(candidate, constants.O_RDONLY | constants.O_NOFOLLOW); } catch {
            fail("source-open-failed");
          }
          let source;
          try {
            let opened;
            try { opened = fstatSync(descriptor); } catch { fail("source-fstat-failed"); }
            if (!opened.isFile()) fail("non-regular-source");
            if (opened.size > 4 * 1024 * 1024) fail("source-too-large");
            if (opened.dev !== checked.dev || opened.ino !== checked.ino) fail("source-raced-before-read");
            const bytes = Buffer.alloc(opened.size);
            let read;
            try { read = readSync(descriptor, bytes, 0, opened.size, 0); } catch {
              fail("source-read-failed");
            }
            if (read !== opened.size) fail("short-source-read");
            source = bytes.toString("utf8");
          } finally {
            try { closeSync(descriptor); } catch { /* fixed failure is enough for this plant */ }
          }
          if (/\\bimport\\s*\\(/.test(source)) {
            process.stdout.write("dynamic-import");
            process.exit(0);
          }
          process.stdout.write("dynamic-import-missed");
          `,
          "--",
          `e2e/artifacts/s2-krater/${runId}/main/closure-dynamic-import.ts`,
        ],
        {},
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(independent.exitCode).toBe(0);
      expect(independent.stderr).toContain(`retained_logs=${independent.retainedLogs}`);
      expect(independent.stdout).toBe("dynamic-import");
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test.each(["fixed", "commonjs"])(
    "fixed module syntax %s is closed while import-shaped prose stays data",
    (mode) => {
      const run = runHarnessSync(
        {
          S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
          S2_SHELL_REGRESSION_TEST: "provenance",
          S2_PLANT_SOURCE_CLOSURE_DYNAMIC_IMPORT: mode,
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(run.exitCode).toBe(0);
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-closure",
          status: "pass",
          entry_point_count: 5,
        }),
      );
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-shell",
          status: "pass",
          scenario: "legacy-config-fixture-and-exact-0001-are-in-provenance-and-dirty-inputs",
        }),
      );
      expect(run.stderr).not.toContain('"suite":"s2-owned-command"');
      expect(run.stderr).not.toContain('"suite":"s2-bounded-capture"');
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test.each([
    ["missing-fixed", "unresolved-relative-import"],
    ["missing-require", "unresolved-relative-import"],
    ["missing-import-equals", "unresolved-relative-import"],
    ["computed-require", "dynamic-import"],
    ["absolute", "import-escapes-repository"],
    ["file-url", "import-escapes-repository"],
  ])(
    "PLANTED: module syntax %s refuses closure with %s",
    (mode, reason) => {
      const run = runHarnessSync(
        {
          S2_RUN_ID: `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`,
          S2_SHELL_REGRESSION_TEST: "provenance",
          S2_PLANT_SOURCE_CLOSURE_DYNAMIC_IMPORT: mode,
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(run.exitCode).toBe(1);
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-closure",
          status: "fail",
          code: "S2_SOURCE_CLOSURE_WALK_FAILED",
          reason,
        }),
      );
      expect(run.stdout).not.toContain("closure-dynamic-import.ts");
      expect(run.stdout).not.toContain(REPOSITORY_ROOT);
      expect(
        ndjsonRecords(run).some(
          (record) => record.suite === "s2-krater-source-closure" && record.status === "pass",
        ),
      ).toBe(false);
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test.each([
    // Cost-model side.
    ["scripts/harness/runner.ts"],
    ["packages/contracts/src/diagnostic-safety.ts"],
    // Worker side. These two are the reason the gate had to learn extensionless
    // resolution: the Worker sources import `./krater` and `./outbox-do`, so
    // before that the walk threw ENOENT and produced a walk-error instead of a
    // closure verdict. An omission here could not have been detected at all.
    ["apps/wire/src/krater/krater.ts"],
    ["apps/wire/src/krater/export-signatures.ts"],
    ["apps/wire/src/sessions/statement-context.ts"],
    ["apps/wire/src/inbox/sponsor-inbox.ts"],
    ["apps/wire/src/krater/cas.ts"],
    ["apps/wire/src/krater/public-content.ts"],
    ["apps/wire/src/krater/outbox-do.ts"],
    // The S-4 contract barrel now makes this a real Worker dependency. Keep
    // the source-closure plant causal: deleting it from the attested set must
    // refuse before a local D1 or Workerd phase can start.
    ["packages/contracts/src/screening.ts"],
  ])(
    "PLANTED: omitting the live dependency %s from the list is refused before any run",
    (omitted) => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        { S2_RUN_ID: runId, S2_PLANT_SOURCE_CLOSURE_OMIT: omitted },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      const records = ndjsonRecords(run);
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-closure",
          status: "fail",
          code: "S2_SOURCE_CLOSURE_INCOMPLETE",
          // The exact omitted dependency, not a generic count.
          unlisted: omitted,
        }),
      );
      // Refused before the run does anything: no phase, no receipt, no
      // publication, and no source-provenance digest over the wrong list.
      expect(run.stdout).not.toContain('"suite":"s2-cost-publication"');
      expect(run.stdout).not.toContain('"suite":"s2-krater-source-provenance"');
      expect(
        records.some(
          (record) => record.suite === "s2-krater-source-closure" && record.status === "pass",
        ),
      ).toBe(false);
      expect(
        existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "manifest.json")),
      ).toBe(false);
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test("the expected migration journal tracks db/migrations exactly and in order", () => {
    // This asserts that the S2 harness cannot silently fall behind a new
    // migration and keep passing its upgrade lanes against a stale journal.
    const onDisk = readdirSync(resolve(REPOSITORY_ROOT, "db/migrations"))
      .filter((name) => name.endsWith(".sql"))
      .sort();
    expect(declaredMigrationJournal()).toEqual(onDisk);
    expect(onDisk).toContain("0016_operator_fellow_cap_override.sql");
    expect(onDisk).toContain("0020_session_replay_atomic_claim.sql");
    expect(onDisk).toContain("0022_workshop_cas_spill.sql");
    expect(onDisk).toContain("0023_claim_versions_deps.sql");
    expect(onDisk).toContain("0024_reviews.sql");
    expect(onDisk).toContain("0025_hypotheses.sql");
    expect(onDisk).toContain("0026_evidence.sql");
    expect(onDisk).toContain("0027_w58_remaining_objects.sql");
    expect(onDisk).toContain("0028_event_attribution.sql");
    const listed = new Set(declaredSourcePaths());
    for (const name of onDisk) expect(listed.has(`db/migrations/${name}`)).toBe(true);
  });

  test(
    "PLANTED: an in-list byte change is caught by the end-of-run digest re-read",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        { S2_RUN_ID: runId, S2_SHELL_REGRESSION_TEST: "source-provenance-drift" },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(run.exitCode).toBe(125);
      // SCOPE OF THIS PROOF, stated exactly: the drifted file is a retained copy
      // of a real dependency, and the copy is what the digest lists — it is not
      // the module Bun executes. So this proves the end-of-run digest re-reads
      // its inputs and refuses publication when listed bytes change mid-run. It
      // does NOT prove the list covers the execution graph; that is the separate
      // closure gate above, whose plant omits a genuinely live dependency.
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-shell",
          scenario: "planted-source-provenance-drift-requires-receipt-publication-refusal",
          mutated_hashed_source: "main/drifted-runner.ts",
          drift_origin: "scripts/harness/runner.ts",
        }),
      );

      // Real bytes rather than filler: the copy must carry the original
      // module's bytes verbatim as its prefix.
      const driftOrigin = resolve(REPOSITORY_ROOT, "scripts/harness/runner.ts");
      const originalBytes = readFileSync(driftOrigin, "utf8");
      const driftedBytes = readFileSync(
        resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "main/drifted-runner.ts"),
        "utf8",
      );
      expect(driftedBytes.startsWith(originalBytes)).toBe(true);
      expect(driftedBytes).toContain('s2PlantedRunnerDrift = "after"');
      expect(driftedBytes).not.toBe(originalBytes);

      // The working tree is never written. A regression that edited shared
      // source would corrupt every concurrent run on this checkout.
      expect(originalBytes).not.toContain("s2PlantedRunnerDrift");

      // And the dependency it drifted is genuinely a declared source path, so
      // the plant cannot degrade into the synthetic-bytes version it replaced.
      expect(declaredSourcePaths()).toContain("scripts/harness/runner.ts");
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-provenance",
          status: "fail",
          code: "S2_SOURCE_PROVENANCE_DRIFT",
          action: "retain-failed-evidence-without-cost-publication",
        }),
      );
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-evidence",
          status: "fail",
          evidence_retention_status: "pass",
          captured_exit_code: 125,
          captured_run_status: "fail",
        }),
      );
      expect(run.stdout).not.toContain('"suite":"s2-cost-publication","status":"pass"');
      expect(run.stdout).not.toContain('"suite":"s2-cost-publication-commit","status":"pass"');
      expect(run.stdout).not.toContain(REPOSITORY_ROOT);
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: a retained run-owned edit after the closure walk aborts the provenance sandwich",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "source-provenance-drift",
          S2_PLANT_CLOSURE_CAPTURE_RACE: "1",
        },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      const records = ndjsonRecords(run);
      expect(run.exitCode).toBe(1);
      // The matching no-race control above reaches the regular end-of-run drift
      // guard. This single-cause edit lands before that mode executes, exactly
      // between the first bounded capture and the second one.
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-closure",
          status: "pass",
          entry_point_count: 5,
          entry_points: CLOSURE_ENTRY_POINTS.join(","),
        }),
      );
      expect(records).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-source-provenance",
          status: "fail",
          code: "S2_SOURCE_CLOSURE_CAPTURE_RACE",
        }),
      );
      expect(run.stdout).not.toContain('"suite":"s2-cost-publication"');
      expect(run.stdout).not.toContain('"suite":"s2-cost-publication-commit"');
      expect(run.stdout).not.toContain(REPOSITORY_ROOT);
      expect(
        existsSync(resolve(REPOSITORY_ROOT, "e2e/artifacts/s2-krater", runId, "manifest.json")),
      ).toBe(false);
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: schema-valid receipt bytes with mismatched provenance cannot enter a manifest",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        { S2_RUN_ID: runId, S2_SHELL_REGRESSION_TEST: "receipt-provenance-mismatch" },
        S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
      );
      expect(run.exitCode).toBe(125);
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-shell",
          status: "pass",
          scenario: "planted-schema-valid-receipt-provenance-mismatch-requires-manifest-refusal",
        }),
      );
      expect(ndjsonRecords(run)).toContainEqual(
        expect.objectContaining({
          suite: "s2-krater-evidence",
          status: "fail",
          code: "S2_EVIDENCE_RECEIPT_FAILED",
        }),
      );
      expect(run.stdout).not.toContain('"suite":"s2-cost-publication","status":"pass"');
      expect(run.stdout).not.toContain('"suite":"s2-cost-publication-commit","status":"pass"');
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test(
    "PLANTED: owner-loss post-proof failure retains a typed checkpoint and zero survivors",
    () => {
      const runId = `s2u-${randomUUID().replaceAll("-", "").slice(0, 24)}`;
      const run = runHarnessSync(
        {
          S2_RUN_ID: runId,
          S2_SHELL_REGRESSION_TEST: "owner-loss-uncertain",
          S2_PLANT_OWNER_LOSS_POST_PROOF_FAILURE: "1",
        },
        S2_SHELL_REGRESSION_WATCHDOG_MS,
      );
      assertS2RunThenScanForSurvivors(
        "owner-loss-uncertain-planted-checkpoint",
        () => {
          expect(run.exitCode).toBe(91);
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-shell",
              status: "fail",
              terminal: true,
              scenario: "owner-loss-uncertain",
              code: "S2_OWNER_LOSS_UNCERTAIN_PLANTED_CHECKPOINT",
              child_exit_code: 137,
              record_available: true,
              health_file_available: true,
              exact_group_survives: false,
              watchdog_survives: false,
            }),
          );
          expect(ndjsonRecords(run)).toContainEqual(
            expect.objectContaining({
              suite: "s2-krater-evidence",
              status: "fail",
              evidence_retention_status: "pass",
              captured_exit_code: 91,
              captured_run_status: "fail",
            }),
          );
          expect(run.stdout).not.toContain(
            '"scenario":"controller-loss-plus-leader-loss-plus-term-resistant-member-bounds-owner-loss-inspection-and-watchdog-self-retires"',
          );
        },
        () => liveS2LifecycleProcesses(runId),
      );
    },
    S2_SHELL_REGRESSION_TEST_TIMEOUT_MS,
  );

  test("an explicit evidence run id is constrained to one safe path component", async () => {
    const run = await runHarness({ S2_RUN_ID: "../not-a-run" }, 30_000);
    expect(run.exitCode).toBe(1);
    expect(run.stdout).toContain('"code":"S2_EVIDENCE_RUN_ID_INVALID"');
  });

  test("real-Wrangler lifecycle proof is integration-only and cannot go vacuously green", () => {
    expect(existsSync(REAL_BINDING_INTEGRATION)).toBe(true);
    const source = readFileSync(REAL_BINDING_INTEGRATION, "utf8");
    expect(source).toContain("S2_REAL_BINDING_PROOF_BLOCKED");
    expect(source).toContain("S2_WRANGLER_REQUIRED_FOR_LIFECYCLE_PROOF");
    expect(source).toContain("S2_LIFECYCLE_TEST");
    expect(source).not.toContain('throw new Error("S2_REAL_BINDING');
  });

  test("the direct real-binding capability probe emits a typed blocker before Wrangler lifecycle work", async () => {
    const run = await probeRealBindingCapability();
    expect(run.exitCode).toBe(78);
    const recordLine = run.stdout.split("\n").findLast((line) => line.startsWith("{"));
    expect(recordLine).toBeDefined();
    const record = JSON.parse(recordLine ?? "{}") as Record<string, unknown>;
    expect(record).toMatchObject({
      tool: "bun",
      package: "apps/wire",
      suite: "s2-krater-real-bindings",
      status: "blocked",
      exit_code: 78,
      code: "S2_REAL_BINDING_PROOF_BLOCKED",
    });
    expect(`${run.stdout}\n${run.stderr}`).not.toContain(
      "runs only with explicit integration authority",
    );
  });
});

/**
 * asimposiumorg-ciku: the outbox wait must occupy ONE absolute wall.
 *
 * The clock is injected as plain numbers rather than advanced by sleeping, so
 * these assert the budget arithmetic itself instead of racing a timer — a
 * sleep-based test would be both slow and a poor oracle for "this request was
 * handed exactly N milliseconds".
 *
 * `s2WaitForOutbox` exports only the hook-driven deadline composition seam;
 * production still reaches it through the module-private `waitForOutbox`
 * wrapper. This lets the causal plants inspect a real typed receipt without
 * a clock or transport race.
 */
describe("S2 outbox deadline composition", () => {
  const POLL_UNTIL_OFFSET_MS = S2_OUTBOX_DEADLINE_MS - S2_OUTBOX_TERMINAL_OBSERVATION_MS;

  test("a poll entered near expiry receives only the remaining budget", () => {
    const startedAt = 1_000;
    const pollUntil = startedAt + POLL_UNTIL_OFFSET_MS;
    // 3ms before the poll wall: the old code handed this poll a fresh 5_000.
    const budget = s2RemainingBudgetMs(pollUntil - 3, pollUntil);

    expect(budget).toBe(3);
    expect(budget).toBeLessThan(5_000);
  });

  test("PLANTED: an exhausted budget instructs the caller not to start a request", () => {
    const pollUntil = 1_000 + POLL_UNTIL_OFFSET_MS;
    // Exactly at the wall, and past it: both must be the same refusal to start.
    // `waitForOutbox` breaks on 0, so a nonzero here would issue a request with
    // no budget, which is how a request inherits the 5s default and outlives
    // the deadline it was just checked against.
    for (const now of [pollUntil, pollUntil + 1, pollUntil + 10_000]) {
      expect(s2RemainingBudgetMs(now, pollUntil), `now=${now}`).toBe(0);
    }
  });

  test("PLANTED: the terminal observation cannot extend the same absolute deadline", () => {
    const startedAt = 1_000;
    const deadline = startedAt + S2_OUTBOX_DEADLINE_MS;
    const pollUntil = deadline - S2_OUTBOX_TERMINAL_OBSERVATION_MS;

    // The slice is carved OUT of the deadline, never added after it.
    expect(pollUntil).toBeLessThan(deadline);
    expect(S2_OUTBOX_TERMINAL_OBSERVATION_MS).toBeGreaterThan(0);

    // Worst case: polling consumed every millisecond up to the poll wall. The
    // observation still cannot exceed the reserved slice, and poll + terminal
    // can never exceed the one wall.
    const terminal = s2RemainingBudgetMs(pollUntil, deadline);
    expect(terminal).toBe(S2_OUTBOX_TERMINAL_OBSERVATION_MS);
    expect(POLL_UNTIL_OFFSET_MS + terminal).toBe(S2_OUTBOX_DEADLINE_MS);

    // And an overrunning poll leaves the observation no budget at all rather
    // than borrowing from beyond the deadline.
    expect(s2RemainingBudgetMs(deadline + 250, deadline)).toBe(0);
  });

  test("a wait that finishes early still reports a positive remaining budget", () => {
    const startedAt = 1_000;
    const pollUntil = startedAt + POLL_UNTIL_OFFSET_MS;

    expect(s2RemainingBudgetMs(startedAt, pollUntil)).toBe(POLL_UNTIL_OFFSET_MS);
    expect(s2RemainingBudgetMs(startedAt + 25, pollUntil)).toBe(POLL_UNTIL_OFFSET_MS - 25);
  });

  test("the reserved slice is a real fraction of the wall, not a rounding artifact", () => {
    // Guards the constants themselves: a terminal slice of 0 would silently
    // restore the unbounded-observation behaviour, and a slice >= the deadline
    // would leave no budget to poll with at all.
    expect(S2_OUTBOX_TERMINAL_OBSERVATION_MS).toBeLessThan(S2_OUTBOX_DEADLINE_MS);
    expect(POLL_UNTIL_OFFSET_MS).toBeGreaterThan(0);
  });

  /**
   * asimposiumorg-ciku: the terminal observation must be CONTAINED.
   *
   * The observer is injected as a thunk, so these drive the real containment
   * without giving `waitForOutbox` a transport seam it would not otherwise
   * have — the same trade already made for the budget arithmetic above.
   */
  const observedStatus: S2OutboxStatus = {
    active: 0,
    pending: 1,
    alarm_at: null,
    owner_acquisitions: 1,
    max_active: 1,
    recovered_ownerships: 0,
    delivery_attempts: 1,
    delivered: 0,
    quarantined: 0,
    failures: 0,
    last_backoff_ms: null,
    last_quarantine_code: null,
    last_phase: "idle",
    oldest_pending_age_ms: 1_000,
    oldest_pending_age_status: "measured",
    oldest_pending_age_alert: "below-threshold",
    oldest_pending_age_alert_threshold_ms: 300_000,
  };

  test("PLANTED: a rejected terminal observer is contained as an absent reading", async () => {
    const planted = new Error("PLANTED_TERMINAL_OBSERVATION_TRANSPORT_FAILURE");
    let calls = 0;

    const observed = await s2TerminalObservation(async () => {
      calls += 1;
      throw planted;
    }, S2_OUTBOX_TERMINAL_OBSERVATION_MS);

    // Absent, not thrown. A transport error escaping here would replace the
    // typed S2_OUTBOX_DEADLINE_EXCEEDED receipt with an unrelated failure.
    expect(observed).toBeUndefined();
    // And the observer really ran, so the absence is containment rather than a
    // budget refusal that never attempted the request.
    expect(calls).toBe(1);
  });

  test("PLANTED: a nonpositive terminal budget starts no observation at all", async () => {
    let calls = 0;
    const observe = async (): Promise<S2OutboxStatus> => {
      calls += 1;
      return observedStatus;
    };

    // Zero and negative both mean the poll loop already spent the wall. A
    // request started here would inherit request()'s 5s default and outlive
    // the absolute deadline it was just checked against.
    for (const budgetMs of [0, -1, -S2_OUTBOX_DEADLINE_MS]) {
      const observed = await s2TerminalObservation(observe, budgetMs);
      expect(observed, `budgetMs=${budgetMs}`).toBeUndefined();
    }
    expect(calls).toBe(0);
  });

  test("PLANTED: a resolved terminal observation is returned verbatim", async () => {
    // NON-VACUITY CONTROL for both refusals above: without this, each would
    // pass against an implementation that always returned undefined.
    const observed = await s2TerminalObservation(
      async () => observedStatus,
      S2_OUTBOX_TERMINAL_OBSERVATION_MS,
    );

    expect(observed).toBe(observedStatus);
  });

  test("PLANTED: a final poll abort still emits the typed deadline receipt", async () => {
    const startedAt = 1_000;
    const deadline = startedAt + S2_OUTBOX_DEADLINE_MS;
    const pollUntil = deadline - S2_OUTBOX_TERMINAL_OBSERVATION_MS;
    const times = [startedAt, pollUntil - 1, pollUntil, deadline];
    const calls: { scenario: string; timeoutMs: number }[] = [];
    const emitted: Record<string, unknown>[] = [];
    const now = (): number => {
      const value = times.shift();
      if (value === undefined) throw new Error("PLANTED_CLOCK_EXHAUSTED");
      return value;
    };

    await expect(
      s2WaitForOutbox("planted-final-poll-abort", () => false, {
        now,
        observe: async (scenario, timeoutMs) => {
          calls.push({ scenario, timeoutMs });
          throw new Error("PLANTED_FINAL_POLL_TRANSPORT_ABORT");
        },
        sleep: async () => {
          throw new Error("PLANTED_ABORTED_POLL_MUST_NOT_SLEEP");
        },
        emit: (receipt) => emitted.push(receipt),
      }),
    ).rejects.toThrow("S2_OUTBOX_DEADLINE_EXCEEDED");

    expect(calls).toEqual([
      { scenario: "planted-final-poll-abort", timeoutMs: 1 },
      {
        scenario: "planted-final-poll-abort-deadline-observation",
        timeoutMs: S2_OUTBOX_TERMINAL_OBSERVATION_MS,
      },
    ]);
    expect(emitted).toHaveLength(1);
    const receipt = emitted[0];
    if (receipt === undefined) throw new Error("PLANTED_DEADLINE_RECEIPT_MISSING");
    expect(receipt).toMatchObject({
      status: "fail",
      assertion_diff:
        "poll-read-failed;deadline-observation unavailable within the reserved terminal budget",
      duration_ms: S2_OUTBOX_DEADLINE_MS,
    });
  });

  test("PLANTED: a completed non-satisfying poll has distinct deadline evidence", async () => {
    const startedAt = 1_000;
    const deadline = startedAt + S2_OUTBOX_DEADLINE_MS;
    const pollUntil = deadline - S2_OUTBOX_TERMINAL_OBSERVATION_MS;
    const times = [startedAt, pollUntil - 1, pollUntil, pollUntil, deadline];
    const calls: { scenario: string; timeoutMs: number }[] = [];
    const emitted: Record<string, unknown>[] = [];
    const now = (): number => {
      const value = times.shift();
      if (value === undefined) throw new Error("PLANTED_CLOCK_EXHAUSTED");
      return value;
    };

    await expect(
      s2WaitForOutbox("planted-nonsatisfying-poll", () => false, {
        now,
        observe: async (scenario, timeoutMs) => {
          calls.push({ scenario, timeoutMs });
          return observedStatus;
        },
        sleep: async () => {
          throw new Error("PLANTED_FINAL_POLL_MUST_NOT_SLEEP");
        },
        emit: (receipt) => emitted.push(receipt),
      }),
    ).rejects.toThrow("S2_OUTBOX_DEADLINE_EXCEEDED");

    expect(calls).toEqual([
      { scenario: "planted-nonsatisfying-poll", timeoutMs: 1 },
      {
        scenario: "planted-nonsatisfying-poll-deadline-observation",
        timeoutMs: S2_OUTBOX_TERMINAL_OBSERVATION_MS,
      },
    ]);
    expect(emitted).toHaveLength(1);
    const receipt = emitted[0];
    if (receipt === undefined) throw new Error("PLANTED_DEADLINE_RECEIPT_MISSING");
    expect(receipt).toMatchObject({
      status: "fail",
      assertion_diff: "poll-predicate-unsatisfied;pending=1;delivered=0;quarantined=0;phase=idle",
      duration_ms: S2_OUTBOX_DEADLINE_MS,
    });
  });
});
