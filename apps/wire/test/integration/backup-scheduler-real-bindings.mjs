import assert from "node:assert/strict";
import { verifyExportOffline } from "../../../../scripts/verify-export.ts";
import {
  BACKUP_LEASE_MS,
  BACKUP_RUN_KEY,
  BACKUP_SIGNATURE_WAIT_MS,
  BACKUP_STORAGE_WAIT_MS,
} from "../../src/krater/backup-scheduler.ts";
import { genesisChainDigest } from "../../src/krater/krater.ts";
import { STORAGE_WORDS } from "../support/backup-faults.ts";
import {
  CHECKPOINT_KEY_ID,
  CHECKPOINT_PUBLIC_KEY_HEX,
  opsRecords,
  runLocalWorkerJourney,
} from "./problem-lifecycle-real-bindings.mjs";

// Production scheduler with real Workerd, D1 and R2 conditional writes.
// The clock and abandoned lease are deliberate fault plants; cloud cron
// delivery, provider lifecycle policies and full SQL recovery are not claimed.
const OLDER_PROBLEM = "s2-older-problem";
async function nightlyArchive(journey) {
  const { call, enroll, sponsorCall, fixtures, env, worker, workerLogs } = journey;
  const owners = new Map();
  for (const [name, statement] of [
    ["first", "Every integer in 0..10 has a square of the same parity."],
    ["second", "Adding two even integers gives an even integer."],
  ]) {
    const sponsor = `usr_backup_${name}`;
    const fellow = await enroll(`backup-${name}`, sponsor);
    const { problem } = await call(
      "/v1/problems",
      {
        title: `${name} recoverable problem`,
        statement,
        falsifier: "A counterexample within the stated domain.",
        motivation: "Preserve a bounded, independently verifiable ledger archive.",
        areas: ["number-theory"],
      },
      fellow,
      201,
    );
    await sponsorCall(
      sponsor,
      "POST",
      `/v1/sponsors/problems/${problem.id}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    owners.set(problem.id, sponsor);
  }
  const privateFellow = await enroll("backup-private", "usr_backup_private");
  const marker = "PRIVATE-BACKUP-EXCLUSION-91b5";
  await call(
    "/v1/problems",
    {
      title: "Never published",
      statement: `${marker}: a private exploratory statement.`,
      falsifier: "A failed private check.",
      motivation: "Keep private drafts outside ledger archives.",
      areas: ["number-theory"],
    },
    privateFellow,
    201,
  );

  const now = Date.now() + 1000;
  const date = new Date(now).toISOString().slice(0, 10);
  const readState = async () => JSON.parse(await (await env.ARTIFACTS.get(BACKUP_RUN_KEY)).text());
  const objects = async (prefix) => (await env.ARTIFACTS.list({ prefix })).objects;
  const archiveKeys = async () =>
    (await objects(`backups/${date}/`))
      .map((object) => object.key)
      .filter((key) => key.endsWith(".jsonl"))
      .sort();

  // An unsigned root cannot be published, and the prefix is durably pinned.
  const waiting = await fixtures.backupSchedulerTick(now);
  assert.equal(waiting.status, "waiting-for-signature");
  assert.equal(waiting.written, 0);
  assert.deepEqual(await archiveKeys(), []);
  const waitingState = await readState();
  const pending = waitingState.pending;
  assert.ok(pending?.id);
  const pinnedCursor = pending.cursor;
  await sponsorCall(
    owners.get(pending.id),
    "POST",
    `/v1/sponsors/problems/${pending.id}/lifecycle`,
    "problem-lifecycle",
    { action: "set-writer-cap", writer_cap: 7 },
  );
  assert.ok(
    (
      await env.DB.prepare("SELECT public_seq AS n FROM problems WHERE id = ?")
        .bind(pending.id)
        .first()
    ).n > pinnedCursor,
  );
  await fixtures.signCheckpointsTick();

  // Simultaneous real R2 etag acquisitions have one winner. Neither call can
  // consume two problems or advance over the other worker's cursor.
  const competing = await fixtures.raceBackupSchedulerTicks(now + 1000);
  assert.equal(competing.filter((tick) => tick.status === "advanced").length, 1);
  assert.equal(competing.filter((tick) => tick.status === "busy").length, 1);
  const first = await readState();
  assert.equal(first.after, pending.id);
  assert.equal(first.written, 1);
  assert.equal(first.pending, null);
  const [key] = await archiveKeys();
  const body = await (await env.ARTIFACTS.get(key)).text();
  const signatures = JSON.parse(
    await (await env.ARTIFACTS.get(key.replace(/\.jsonl$/, ".checkpoints.json"))).text(),
  );
  const verified = await verifyExportOffline({
    ndjson: body,
    signatures,
    trustedKeys: [{ key_id: CHECKPOINT_KEY_ID, public_key: CHECKPOINT_PUBLIC_KEY_HEX }],
  });
  assert.equal(verified.ok, true, JSON.stringify(verified.failures));
  assert.equal(
    signatures.signatures[0].checkpoint_seq,
    pinnedCursor,
    "new appends cannot move the prefix while it waits for signing",
  );
  assert.ok(!body.includes(marker));
  assert.equal((await objects("backups/")).length > 0, true);
  assert.deepEqual((await env.PUBLIC_ARTIFACTS.list({ prefix: "backups/" })).objects, []);

  // Plant an abandoned but unexpired lease. Only its expiry authorizes a
  // different tick to recover, then the second problem is archived once.
  const stranded = {
    ...first,
    lease: { owner: crypto.randomUUID(), expiresAt: now + BACKUP_LEASE_MS },
  };
  await env.ARTIFACTS.put(BACKUP_RUN_KEY, JSON.stringify(stranded));
  assert.equal((await fixtures.backupSchedulerTick(now + 2000)).status, "busy");
  const recovered = await fixtures.backupSchedulerTick(now + BACKUP_LEASE_MS + 1);
  assert.equal(recovered.status, "advanced");
  assert.equal(recovered.totalWritten, 2);
  const beforeReplay = await archiveKeys();

  // Crash after archive publication but before cursor advance: retain the
  // prior cursor and expired lease while leaving the R2 objects in place.
  await env.ARTIFACTS.put(BACKUP_RUN_KEY, JSON.stringify(stranded));
  const replayed = await fixtures.backupSchedulerTick(now + BACKUP_LEASE_MS + 2);
  assert.equal(replayed.totalWritten, 2, "replayed archive is not double-counted");
  assert.deepEqual(await archiveKeys(), beforeReplay, "retries reuse content-addressed archives");
  const complete = await fixtures.backupSchedulerTick(now + BACKUP_LEASE_MS + 3);
  assert.equal(complete.status, "complete");
  assert.equal(complete.totalFailed, 0);
  const finishedState = await readState();
  assert.equal(finishedState.written, 2, "private drafts are outside the captured sweep");
  const report = JSON.parse(await (await env.ARTIFACTS.get(finishedState.reportKey)).text());
  assert.equal(report.status, "complete");
  assert.equal(report.scope, "published-problem-ledger-only");
  const finishedKeys = (await objects("backups/")).map((object) => object.key).sort();
  assert.equal((await fixtures.backupSchedulerTick(now + BACKUP_LEASE_MS + 4)).status, "complete");
  assert.deepEqual(
    (await objects("backups/")).map((object) => object.key).sort(),
    finishedKeys,
    "a completed daily run does not keep exporting on each five-minute tick",
  );

  // A terminal flag alone must not make a missing or substituted receipt
  // green. Point the local cursor at a new attempt, preserving the winner.
  const absent = `backups/runs/${date}/${crypto.randomUUID()}.json`;
  const backupAlerts = () =>
    opsRecords(workerLogs(), "launch-alert").filter(
      (entry) => entry.alert_id === "ALERT_BACKUP_FAILURE",
    );
  const failedTick = async () => {
    const tick = await worker.scheduled({ cron: "*/5 * * * *" });
    assert.equal(tick.outcome, "exception");
    assert.equal(backupAlerts().length, 1);
    assert.equal(backupAlerts()[0].state, "firing");
  };
  const substitute = { ...finishedState, reportKey: absent };
  await env.ARTIFACTS.put(BACKUP_RUN_KEY, JSON.stringify(substitute));
  await assert.rejects(
    async () => await fixtures.backupSchedulerTick(now + BACKUP_LEASE_MS + 5),
    /BACKUP_REPORT_MISSING/,
  );
  await failedTick();
  await env.ARTIFACTS.put(absent, JSON.stringify({ ...report, reportKey: absent, written: 1 }));
  await assert.rejects(
    async () => await fixtures.backupSchedulerTick(now + BACKUP_LEASE_MS + 6),
    /BACKUP_REPORT_MISMATCH/,
  );
  await failedTick();
  assert.deepEqual(await readState(), substitute);
  assert.deepEqual(await (await env.ARTIFACTS.get(finishedState.reportKey)).json(), report);
  assert.deepEqual(await archiveKeys(), beforeReplay);
  await env.ARTIFACTS.put(BACKUP_RUN_KEY, JSON.stringify(finishedState));

  // Exercise the deployed entrypoint as a scheduled event, not just the helper.
  assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
  const alerts = backupAlerts();
  assert.deepEqual(
    alerts.map((entry) => entry.state),
    ["firing", "recovered"],
  );
  assert.deepEqual(alerts[0].unresolved_backups, ["ledger"]);
  assert.deepEqual(alerts[1].unresolved_backups, []);
  assert.ok(alerts[0].correlation_request_id);
  assert.equal(alerts[1].correlation_request_id, alerts[0].correlation_request_id);
  assert.equal(alerts[1].observed_value, 0);
  assert.ok(!JSON.stringify(alerts).includes(absent));

  // ejsx.68: a storage call that fails once costs a problem five minutes, not its archive
  // of the day. The run starts again before its first problem, at noon of the same date.
  const noon = Date.parse(`${date}T12:00:00Z`);
  const minutes = (n) => n * 60 * 1000;
  const begin = async (more = {}) => {
    const state = {
      ...finishedState,
      after: null,
      pending: null,
      status: "running",
      written: 0,
      reportKey: null,
      ...more,
    };
    await env.ARTIFACTS.put(BACKUP_RUN_KEY, JSON.stringify(state));
    for (const { key } of await objects(`backups/receipts/${date}/`))
      await env.ARTIFACTS.delete(key);
  };
  const receiptsOf = async (id) =>
    Promise.all(
      (await objects(`backups/receipts/${date}/${id}/`)).map(async ({ key }) =>
        (await env.ARTIFACTS.get(key)).json(),
      ),
    );
  const finish = async (at) => {
    for (let tick = 0; tick < 6; tick++) {
      const last = await fixtures.backupSchedulerTick(at + tick);
      if (["complete", "incomplete"].includes(last.status)) return last;
      assert.equal(last.status, "advanced");
    }
    throw new Error("the run did not end");
  };
  await begin();
  const { tick: undisturbed, calls: storageCalls } = await fixtures.faultyBackupSchedulerTick(noon);
  assert.equal(undisturbed.written, 1);
  assert.ok(storageCalls.length >= 8, storageCalls.join(" | "));
  assert.equal(storageCalls.filter((call) => call.startsWith("put ")).length, 2);
  const archivedKey = (await receiptsOf(pending.id))[0].archive.key;
  for (const [index, call] of storageCalls.entries())
    for (const when of ["before", "after", ...(call.startsWith("all ") ? ["no-result"] : [])]) {
      const what = `${when} ${call}`;
      await begin();
      const fault = { call: index + 1, when };
      const { tick } = await fixtures.faultyBackupSchedulerTick(noon, fault);
      assert.equal(tick.status, "waiting-for-storage", what);
      assert.equal(tick.totalFailed, 0, what);
      const held = (await readState()).pending;
      assert.deepEqual(
        Object.keys(held).sort(),
        ["chainDigest", "cursor", "id", "segmented", "title", "waitingSince"],
        "an older Worker can still read the state",
      );
      assert.equal(held.waitingSince, noon);
      assert.deepEqual(await receiptsOf(pending.id), [], what);
      assert.equal((await fixtures.backupSchedulerTick(noon + minutes(5))).written, 1, what);
      const [receipt, ...others] = await receiptsOf(pending.id);
      assert.deepEqual(others, []);
      assert.equal(receipt.archive.key, archivedKey, what);
      assert.equal(receipt.cursor, receipt.archive.eventCount);
      const ended = await finish(noon + minutes(10));
      assert.equal(ended.status, "complete", what);
      assert.equal(ended.totalWritten, 2);
    }

  // Storage that stays down for one problem: fifteen minutes, one failure, then the others.
  await begin();
  const down = async (at) =>
    (
      await fixtures.faultyBackupSchedulerTick(noon + minutes(at), {
        call: "every",
        when: "before",
      })
    ).tick;
  for (const at of [0, 5, 10]) assert.equal((await down(at)).status, "waiting-for-storage");
  assert.equal((await readState()).pending.waitingSince, noon);
  const givenUp = await down(BACKUP_STORAGE_WAIT_MS / minutes(1));
  assert.equal(givenUp.status, "advanced");
  assert.equal(givenUp.failed, 1);
  const [storageReceipt] = await receiptsOf(pending.id);
  assert.equal(storageReceipt.status, "failed");
  assert.equal(storageReceipt.code, "BACKUP_STORAGE_UNAVAILABLE");
  const afterwards = await finish(noon + minutes(20));
  assert.equal(afterwards.status, "incomplete");
  assert.equal(afterwards.totalWritten, 1, "the next problem has its archive on the same day");
  assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "exception");
  assert.equal(backupAlerts().length, 3);
  assert.equal(backupAlerts()[2].state, "firing");

  // Late on the same day it still waits. Past midnight every problem has one try.
  await begin();
  const once = { call: 1, when: "before" };
  const late = Date.parse(`${date}T23:50:00Z`);
  assert.equal(
    (await fixtures.faultyBackupSchedulerTick(late, once)).tick.status,
    "waiting-for-storage",
  );
  const yesterday = (await fixtures.faultyBackupSchedulerTick(late + minutes(10), once)).tick;
  assert.equal(yesterday.status, "advanced");
  assert.equal(yesterday.failed, 1);

  // The two waits share one start: a long wait for a signature leaves none for storage.
  const awaiting = { ...pending, waitingSince: noon - minutes(60) };
  await begin({ pending: awaiting });
  assert.equal((await fixtures.faultyBackupSchedulerTick(noon, once)).tick.failed, 1);
  await begin({ pending: { ...awaiting, waitingSince: noon - minutes(14) } });
  assert.equal(
    (await fixtures.faultyBackupSchedulerTick(noon, once)).tick.status,
    "waiting-for-storage",
  );
  assert.equal((await readState()).pending.waitingSince, noon - minutes(14));

  // A problem without events, as an old import can leave one: there is no prefix to keep.
  const silent = "P-ZZZZ-WITHOUT-EVENTS";
  const quietSince = finishedState.startedAt;
  const imported = async (id) =>
    env.DB.batch([
      env.DB.prepare(
        `INSERT INTO problems (id, title, status, created_at, updated_at, public_seq, chain_digest,
         chain_version) VALUES (?1, 'A quiet problem', 'active', ?2, ?2, 0, ?3, 2)`,
      ).bind(id, quietSince, await genesisChainDigest(id)),
      env.DB.prepare(
        `INSERT INTO krater_integrity_backfill
         (problem_id, state, legacy_event_count, completed_at, chain_version)
         VALUES (?, 'complete', 0, ?, 2)`,
      ).bind(id, quietSince),
    ]);
  await imported(silent);
  const only = { upper: silent, after: finishedState.upper };
  await begin(only);
  assert.equal(
    (await fixtures.faultyBackupSchedulerTick(noon, once)).tick.status,
    "waiting-for-storage",
  );
  assert.equal((await fixtures.backupSchedulerTick(noon + minutes(5))).status, "advanced");
  assert.deepEqual(
    (await receiptsOf(silent)).map(({ status, cursor }) => ({ status, cursor })),
    [{ status: "empty", cursor: 0 }],
  );
  await begin(only);
  await fixtures.faultyBackupSchedulerTick(noon, once);
  await fixtures.appendBackupHistory(silent, 2);
  // Its new head has no signature yet. From here on that head is what the archive keeps.
  assert.equal(
    (await fixtures.backupSchedulerTick(noon + minutes(5))).status,
    "waiting-for-signature",
  );
  assert.equal((await readState()).pending.cursor, 2);
  assert.equal((await readState()).pending.waitingSince, noon);
  await fixtures.signCheckpointsTick();
  await fixtures.appendBackupHistory(silent, 1);
  assert.equal((await fixtures.backupSchedulerTick(noon + minutes(10))).written, 1);
  const [firstEvents] = await receiptsOf(silent);
  assert.equal(firstEvents.cursor, 2);
  assert.equal(firstEvents.archive.eventCount, 2);
  assert.equal(firstEvents.chainDigest, firstEvents.archive.chainDigest);

  // sh2i: an old problem can have an empty title, or an id that no session accepts. Neither
  // costs it the archive of the night.
  const older = OLDER_PROBLEM;
  await imported(older);
  await fixtures.appendBackupHistory(older, 1);
  // One signing run goes on after the last problem it reached, the next starts at the first.
  for (let run = 0; run < 2; run++) await fixtures.signCheckpointsTick();
  const retitle = (id, title) =>
    env.DB.prepare("UPDATE problems SET title = ? WHERE id = ?").bind(title, id).run();
  const [emptied, blank] = [pending.id, finishedState.upper];
  const written = new Map(
    (await env.DB.prepare("SELECT id, title FROM problems").all()).results.map((row) => [
      row.id,
      row.title,
    ]),
  );
  await retitle(emptied, "");
  await retitle(blank, " \t ");
  await begin({ upper: older });
  const everyone = await finish(noon + minutes(30));
  assert.deepEqual(
    [everyone.status, everyone.totalWritten, everyone.totalFailed],
    ["complete", 4, 0],
  );
  for (const [id, title] of [
    [emptied, emptied],
    [blank, blank],
    [silent, "A quiet problem"],
    [older, "A quiet problem"],
  ]) {
    const { archive } = (await receiptsOf(id))[0];
    const [header] = (await (await env.ARTIFACTS.get(archive.key)).text()).split("\n");
    assert.deepEqual([JSON.parse(header).problem, JSON.parse(header).title], [id, title]);
  }
  for (const id of [emptied, blank]) await retitle(id, written.get(id));
  for (const id of [silent, older])
    await env.DB.prepare("UPDATE problems SET status = 'private-draft' WHERE id = ?")
      .bind(id)
      .run();

  const logged = JSON.stringify(workerLogs());
  assert.ok(logged.includes("nightly-ledger-backup-wait"), "a wait is logged");
  assert.ok(!logged.includes("7f3e-canary"), "the words of the storage are not logged");
  const kept = await Promise.all(
    (await objects("backups/")).map(async ({ key }) => (await env.ARTIFACTS.get(key)).text()),
  );
  assert.ok(!kept.some((text) => text.includes(STORAGE_WORDS)));
  await env.ARTIFACTS.put(BACKUP_RUN_KEY, JSON.stringify(finishedState));
  assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(backupAlerts().at(-1).state, "recovered");

  // A real content redaction makes a whole-content archive unavailable. The
  // next daily sweep records failure and still archives the other problem;
  // it must never call that run complete or leak the old bytes into a new file.
  const redacted = await env.DB.prepare(
    "SELECT id, type, object_version FROM events WHERE problem_id = ? ORDER BY seq LIMIT 1",
  )
    .bind(pending.id)
    .first();
  assert.equal(redacted.type, "problem.admitted");
  assert.equal(redacted.object_version, 1);
  await fixtures.redactPublicContent(redacted.id);
  const tomorrow = now + 24 * 60 * 60 * 1000;
  const nextDate = new Date(tomorrow).toISOString().slice(0, 10);
  const failed = await fixtures.backupSchedulerTick(tomorrow);
  assert.equal(failed.status, "advanced");
  assert.equal(failed.failed, 1);
  assert.equal(failed.totalFailed, 1);
  const [redactedReceipt] = await objects(`backups/receipts/${nextDate}/${pending.id}/`);
  assert.equal(
    (await (await env.ARTIFACTS.get(redactedReceipt.key)).json()).code,
    "BACKUP_CONTENT_UNAVAILABLE",
    "a lasting fault is recorded at once, by its name",
  );
  const continued = await fixtures.backupSchedulerTick(tomorrow + 1000);
  assert.equal(continued.written, 1, "a failed problem does not starve other backups");
  const incomplete = await fixtures.backupSchedulerTick(tomorrow + 2000);
  assert.equal(incomplete.status, "incomplete");
  assert.equal((await fixtures.backupSchedulerTick(tomorrow + 2001)).status, "incomplete");
  assert.deepEqual(
    await objects(`backups/${nextDate}/${pending.id}/`),
    [],
    "no partial or redacted-payload archive was published",
  );

  // A corrupt progress marker is refused, never reset to a false empty run.
  const durable = await (await env.ARTIFACTS.get(BACKUP_RUN_KEY)).text();
  await env.ARTIFACTS.put(BACKUP_RUN_KEY, '{"version":99}');
  await assert.rejects(
    async () => await fixtures.backupSchedulerTick(tomorrow + 3000),
    /BACKUP_RUN_STATE_INVALID/,
  );
  await env.ARTIFACTS.put(BACKUP_RUN_KEY, durable);

  // An unsigned scope cannot hold the entire sweep forever. No signer tick
  // runs after this new publication; advance only the scheduler's real clock.
  const unsignedProblem = (
    await call(
      "/v1/problems",
      {
        title: "Unsigned residue problem",
        statement: "The residue of n modulo three equals the residue of n plus three.",
        falsifier: "An integer whose residue changes on adding three.",
        motivation: "An unavailable signature must not starve other archives.",
        areas: ["number-theory"],
      },
      privateFellow,
      201,
    )
  ).problem.id;
  await sponsorCall(
    "usr_backup_private",
    "POST",
    `/v1/sponsors/problems/${unsignedProblem}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
  );
  let waitingAt = tomorrow + 24 * 60 * 60 * 1000;
  let unsignedWait;
  for (let tick = 0; tick < 3; tick++) {
    unsignedWait = await fixtures.backupSchedulerTick(waitingAt);
    if (unsignedWait.status === "waiting-for-signature") break;
    assert.equal(unsignedWait.status, "advanced");
    waitingAt += 1000;
  }
  assert.equal(unsignedWait.status, "waiting-for-signature");
  const unsignedState = await readState();
  assert.equal(unsignedState.pending.id, unsignedProblem);
  assert.equal(unsignedState.pending.waitingSince, waitingAt);
  assert.equal(
    (await fixtures.backupSchedulerTick(waitingAt + BACKUP_SIGNATURE_WAIT_MS - 1)).status,
    "waiting-for-signature",
  );
  assert.equal(
    (await readState()).pending.waitingSince,
    waitingAt,
    "a retry cannot reset the durable signature deadline",
  );
  const expiredWait = await fixtures.backupSchedulerTick(waitingAt + BACKUP_SIGNATURE_WAIT_MS);
  assert.equal(expiredWait.status, "advanced");
  assert.equal(expiredWait.failed, 1);
  const unsignedReceipts = await objects(
    `backups/receipts/${unsignedState.date}/${unsignedProblem}/`,
  );
  assert.equal(unsignedReceipts.length, 1);
  const timeoutReceipt = JSON.parse(
    await (await env.ARTIFACTS.get(unsignedReceipts[0].key)).text(),
  );
  assert.equal(timeoutReceipt.code, "BACKUP_SIGNATURE_UNAVAILABLE");
  let drained;
  for (let tick = 0; tick < 4; tick++) {
    drained = await fixtures.backupSchedulerTick(waitingAt + BACKUP_SIGNATURE_WAIT_MS + tick + 1);
    if (drained.status === "incomplete") break;
    assert.equal(drained.status, "advanced");
  }
  assert.equal(drained.status, "incomplete");
  assert.equal(drained.totalWritten, 1);
  assert.equal(
    drained.totalFailed,
    2,
    "redacted and permanently unsigned scopes remain explicit failures",
  );
  assert.deepEqual(await objects(`backups/${unsignedState.date}/${unsignedProblem}/`), []);
  assert.deepEqual((await env.PUBLIC_ARTIFACTS.list({ prefix: "backups/" })).objects, []);
  console.log(
    JSON.stringify({
      kind: "backup-scheduler-real-bindings",
      status: "pass",
      conditional_lease: "real-R2",
      selected_report_verified: true,
      incident_request_id: alerts[0].correlation_request_id,
      observed_local_transitions: alerts.map((event) => event.state),
      signed_archive: true,
      interrupted_resume: true,
      failure_does_not_skip_other_scopes: true,
      signature_wait_is_bounded: true,
      boundary: "local Workerd/D1/R2; no cloud cron or bucket-lifecycle claim",
    }),
  );
  return {
    projectionParityExpect: {
      // The retained formulation row was written by the redacted admission.
      // The real projection report must match this single unreplayable row.
      [pending.id]: {
        status: "unreplayable",
        drift: [`problem_statement_versions:orphan_row:${redacted.object_version}`],
      },
    },
  };
}

await runLocalWorkerJourney(nightlyArchive, {
  // Written straight into the database, as an old import is.
  projectionParitySeeded: (id) => id === OLDER_PROBLEM,
});
