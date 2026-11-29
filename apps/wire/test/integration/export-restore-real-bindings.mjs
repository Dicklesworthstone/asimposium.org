import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { SINGLE_TEAM_PROBLEM_NOTICE } from "@asimposium/contracts";
import { renderProblemRosterMarkdown } from "@asimposium/render";
import {
  verifyDeletionJournalOffline,
  verifyExportOffline,
} from "../../../../scripts/verify-export.ts";
import {
  CHECKPOINT_KEY_ID,
  CHECKPOINT_PUBLIC_KEY_HEX,
  runLocalWorkerJourney,
} from "./problem-lifecycle-real-bindings.mjs";

// Backup, export and deletion-safe restore (bead asimposiumorg-p4b) on real
// local Workerd, D1 and R2. The production backup writer puts one problem's
// export into a BACKUPS bucket. Restore reads it back and lands only in a
// separately migrated SCRATCH_DB, after verifying the chain and the signed
// deletion journal. Refused restores write nothing, and the restored log
// matches the source byte for byte. Private workshop and draft bytes never
// enter the export.
//
// Not covered: the production backups bucket or its lifecycle configuration,
// D1 Time Travel, cron scheduling (OPS.6), multi-problem runs.

const WORKSHOP_MARKER = "PRIVATE-WORKSHOP-MARKER-5c1e";
const DRAFT_MARKER = "PRIVATE-DRAFT-MARKER-9b2d";
const TARGET = "scratch-restore-proof";

await runLocalWorkerJourney(
  async ({ call, enroll, sponsorCall, operatorCall, reviseStatement, fixtures }) => {
    const SPONSOR = "usr_restore_author";
    const author = await enroll("restore-author", SPONSOR);
    const reviewer = await enroll("restore-reviewer", "usr_restore_reviewer");
    const title = "Restorable parity problem";
    const created = await call(
      "/v1/problems",
      {
        title,
        statement: "Every integer in 0..60 has a square of the same parity.",
        falsifier: "An integer in 0..60 whose square has the opposite parity.",
        motivation: "Exercise export and deletion-safe restore.",
        areas: ["number-theory"],
      },
      author,
      201,
    );
    const problem = created.problem.id;
    await sponsorCall(
      SPONSOR,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    const reviewSession = (
      await call("/v1/sessions", { problem_id: problem, intent: "review" }, reviewer, 201)
    ).session_id;
    await call(
      `/v1/problems/${problem}/statement-review`,
      {
        session_id: reviewSession,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "Exact range.",
      },
      reviewer,
    );
    const session = (
      await call("/v1/sessions", { problem_id: problem, intent: "prove" }, author, 201)
    ).session_id;
    const claimIds = [];
    for (const statement of ["Zero squared is even.", "One squared is odd."]) {
      const draft = await call(
        `/v1/sessions/${session}/workshop`,
        { type: "claim-draft", title: "Draft", body_md: "Private." },
        author,
        201,
      );
      const promoted = await call(
        `/v1/sessions/${session}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement,
          falsifier: "A counterexample in range.",
        },
        author,
        201,
      );
      claimIds.push(promoted.claim_id);
    }
    // Projected ledger objects the restore must rebuild from the log (W2.6):
    // a review, a hypothesis and evidence.
    await call(
      `/v1/sessions/${reviewSession}/review`,
      {
        target_claim_id: claimIds[0],
        target_version: 1,
        verdict: "confirm",
        basis: "Checked zero squared directly.",
        capable_of_failure: "Zero squared being odd.",
        body_md: "Direct check.",
      },
      reviewer,
      201,
    );
    await call(
      `/v1/sessions/${session}/hypotheses`,
      {
        route: "parity is preserved by squaring",
        mechanism: "n and n squared share their lowest bit",
        falsifier: "an n whose square has the other parity",
        discriminating_predictions: ["squares of evens are even"],
        origin: "proposed",
        body_md: "Parity route.",
      },
      author,
      201,
    );
    await call(
      `/v1/sessions/${session}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claimIds[0],
        bears_on_version: 1,
        direction: "supports",
        kind: "argument",
        source: { kind: "model_memory" },
        mode: "confirmatory",
        body_md: "Zero times zero is zero, which is even.",
      },
      author,
      201,
    );
    // 48js: a public statement revision, so the restored problem is published
    // AND revised (version 2 by the acting sponsor; both claims drift).
    const revised = await reviseStatement(problem, SPONSOR, author, {
      action: "revise-statement",
      statement: "Every integer in 0..64 has a square of the same parity.",
      falsifier: "An integer in 0..64 whose square has the opposite parity.",
      motivation: "Widen the range before export and deletion-safe restore.",
    });
    assert.equal(revised.problem.current_statement_version, 2);
    // 5oyj: governance after publication: a second steward (an existing
    // sponsor), a non-default admission mode and a writer cap.
    for (const body of [
      { action: "manage-steward", operation: "add", target_sponsor_id: "usr_restore_reviewer" },
      { action: "set-admission-mode", mode: "approval-required" },
      { action: "set-writer-cap", writer_cap: 5 },
    ]) {
      await sponsorCall(
        SPONSOR,
        "POST",
        `/v1/sponsors/problems/${problem}/lifecycle`,
        "problem-lifecycle",
        body,
      );
    }
    // Private state that must never reach an export: an unpromoted workshop
    // draft, and a never-published draft problem that is then deleted.
    await call(
      `/v1/sessions/${session}/workshop`,
      { type: "claim-draft", title: "Scratch", body_md: `${WORKSHOP_MARKER} unfinished idea.` },
      author,
      201,
    );
    await fixtures.publishDeletionJournalTick();
    const historicalJournal = await fixtures.fetchDeletionJournal();
    assert.ok(historicalJournal, "retain an authentic journal from before the deletion");
    const privateDraft = (
      await call(
        "/v1/problems",
        {
          title: "Private draft problem",
          statement: `${DRAFT_MARKER}: every integer in 0..9 is small.`,
          falsifier: "An integer in 0..9 that is not small.",
          motivation: "Never published.",
          areas: ["number-theory"],
        },
        author,
        201,
      )
    ).problem.id;
    await sponsorCall(
      SPONSOR,
      "DELETE",
      `/v1/sponsors/problems/${privateDraft}`,
      "delete-problem-draft",
    );

    // 1. The production backup writer puts a verified export into R2, with
    //    the signed checkpoint face beside it (signed first, as the cron does).
    assert.equal((await fixtures.signCheckpointsTick()).enabled, true);
    const backup = await fixtures.backupToR2(problem, title, "2026-09-26");
    assert.ok(backup, "a problem with events is backed up");
    assert.match(backup.key, new RegExp(`^backups/2026-09-26/${problem}/[0-9a-f]{32}\\.jsonl$`));
    assert.ok(backup.eventCount >= 3, "publish plus two promotions");
    const exported = await fixtures.readBackup(backup.key);
    assert.ok(exported?.includes(problem));
    assert.ok(!exported.includes(WORKSHOP_MARKER), "workshop bytes never enter an export");
    assert.ok(!exported.includes(DRAFT_MARKER), "private draft bytes never enter an export");
    assert.ok(!exported.includes("Private."), "no workshop body reaches the export");
    // z3or (Rule A6): each promoted claim's kind and falsifier are in the log,
    // so the export (events + payloads) carries them.
    const claimPayloads = exported
      .split("\n")
      .filter((line) => line.includes('"claim.created"'))
      .map((line) => JSON.stringify(JSON.parse(line)));
    assert.equal(claimPayloads.length, 2, "two claim.created events exported");
    for (const line of claimPayloads) {
      assert.ok(line.includes("conjecture"), "the export carries the claim kind");
      assert.ok(line.includes("A counterexample in range."), "the export carries the falsifier");
    }
    assert.equal(backup.signaturesKey, backup.key.replace(/\.jsonl$/, ".checkpoints.json"));
    const signatures = JSON.parse(await fixtures.readBackup(backup.signaturesKey));
    const pinned = [{ key_id: CHECKPOINT_KEY_ID, public_key: CHECKPOINT_PUBLIC_KEY_HEX }];
    const offline = await verifyExportOffline({
      ndjson: exported,
      signatures,
      trustedKeys: pinned,
    });
    assert.equal(offline.ok, true, `backup verifies offline: ${JSON.stringify(offline)}`);
    const foreign = [{ key_id: CHECKPOINT_KEY_ID, public_key: "ab".repeat(32) }];
    assert.equal(
      (await verifyExportOffline({ ndjson: exported, signatures, trustedKeys: foreign })).ok,
      false,
      "an unpinned key never verifies the backup",
    );

    // 1b. The paged backup primitive (what a scheduled job calls) survives an
    //     interruption: a one-problem page stops the run, resuming from its
    //     cursor finishes it, and re-running from the start rewrites the same
    //     content-addressed objects. A separate sponsor owns this unrelated
    //     problem; the author's erased draft still consumes its creation slot.
    const second = (
      await call(
        "/v1/problems",
        {
          title: "Second restorable problem",
          statement: "Every integer in 0..80 has a square of the same parity.",
          falsifier: "An integer in 0..80 whose square has the opposite parity.",
          motivation: "Exercise a resumed backup run.",
          areas: ["number-theory"],
        },
        reviewer,
        201,
      )
    ).problem.id;
    await sponsorCall(
      "usr_restore_reviewer",
      "POST",
      `/v1/sponsors/problems/${second}/lifecycle`,
      "problem-lifecycle",
      {
        action: "publish",
      },
    );
    const firstPage = await fixtures.backupPageToR2("2026-09-26", null, 1);
    assert.equal(firstPage.ok, true);
    assert.equal(firstPage.written.length, 1, "one problem per page");
    assert.ok(firstPage.next, "an unfinished run names where to resume");
    const resumed = await fixtures.backupPageToR2("2026-09-26", firstPage.next, 10);
    assert.equal(resumed.ok, true);
    assert.equal(resumed.next, null, "the resumed run completes");
    const runKeys = [...firstPage.written, ...resumed.written].map((w) => w.problemId).sort();
    assert.deepEqual(runKeys, [problem, second].sort(), "every public problem once, none twice");
    const rerun = await fixtures.backupPageToR2("2026-09-26", null, 10);
    assert.deepEqual(
      rerun.written.map((w) => w.key).sort(),
      [...firstPage.written, ...resumed.written].map((w) => w.key).sort(),
      "a re-run rewrites the same content-addressed objects",
    );
    const resumedExport = await fixtures.readBackup(
      [...firstPage.written, ...resumed.written].find((w) => w.problemId === problem).key,
    );
    assert.equal(
      resumedExport,
      exported,
      "the paged run wrote the same bytes as the single backup",
    );

    const scratchEvents = async () =>
      (
        await fixtures.compareRows("SELECT COUNT(*) AS n FROM events WHERE problem_id = ?", [
          problem,
        ])
      ).scratch[0].n;
    assert.equal(await scratchEvents(), 0);

    // 2. Every refusal happens before any write.
    const missingJournal = await fixtures.restoreIntoScratch({
      key: backup.key,
      targetIdentifier: TARGET,
      journal: null,
    });
    assert.equal(missingJournal.ok, false);
    assert.match(missingJournal.message, /DELETION_JOURNAL_MISSING/);
    assert.equal((await fixtures.publishDeletionJournalTick()).published, true);
    const journal = await fixtures.fetchDeletionJournal();
    assert.ok(journal?.includes(privateDraft), "the deleted draft is journaled");
    // A mirror verifies the journal offline under its own pinned key; a
    // tampered copy or a foreign key fails.
    const offlineJournal = await verifyDeletionJournalOffline({
      ndjson: journal,
      trustedKeys: pinned,
    });
    assert.equal(offlineJournal.ok, true, offlineJournal.failure ?? "");
    assert.ok(offlineJournal.records >= 1);
    for (const [label, ndjson, keys] of [
      ["tampered", journal.replace(privateDraft, `${privateDraft}X`), pinned],
      ["foreign key", journal, [{ key_id: CHECKPOINT_KEY_ID, public_key: "ab".repeat(32) }]],
    ]) {
      const refused = await verifyDeletionJournalOffline({ ndjson, trustedKeys: keys });
      assert.equal(refused.ok, false, `${label} journal fails offline`);
    }
    const wrongTarget = await fixtures.restoreIntoScratch({
      key: backup.key,
      targetIdentifier: "production-d1",
      journal,
    });
    assert.equal(wrongTarget.ok, false);
    assert.match(wrongTarget.message, /RESTORE_NON_SCRATCH_TARGET_REFUSED/);
    const tampered = await fixtures.restoreIntoScratch({
      key: backup.key,
      targetIdentifier: TARGET,
      journal,
      tamper: { from: "Zero squared is even.", to: "Zero squared is odd." },
    });
    assert.equal(tampered.ok, false, "a tampered snapshot is refused");
    const badJournal = await fixtures.restoreIntoScratch({
      key: backup.key,
      targetIdentifier: TARGET,
      journal: journal.replace(privateDraft, `${privateDraft}X`),
    });
    assert.equal(badJournal.ok, false);
    assert.match(badJournal.message, /DELETION_JOURNAL_VERIFICATION_FAILED/);
    const historicalVerification = await verifyDeletionJournalOffline({
      ndjson: historicalJournal,
      trustedKeys: pinned,
    });
    assert.equal(historicalVerification.ok, true, "the older journal is authentically signed");
    const staleJournal = await fixtures.restoreIntoScratch({
      key: backup.key,
      targetIdentifier: TARGET,
      journal: historicalJournal,
    });
    assert.equal(staleJournal.ok, false);
    assert.match(staleJournal.message, /DELETION_JOURNAL_STALE/);
    assert.equal(await scratchEvents(), 0, "refused restores wrote nothing");
    assert.deepEqual(
      (await fixtures.compareRows("SELECT id FROM problems ORDER BY id", [])).scratch,
      [],
      "an authentic stale journal cannot write even the scratch problem head",
    );

    // 3. The verified restore lands only in the scratch database.
    const restored = await fixtures.restoreIntoScratch({
      key: backup.key,
      targetIdentifier: TARGET,
      journal,
    });
    assert.equal(restored.ok, true, restored.message);
    assert.equal(restored.restored, problem);
    assert.equal(restored.eventCount, backup.eventCount);
    // W2.6: the restore rebuilt the replayed projections from the log.
    assert.deepEqual(
      restored.projections,
      { inserted: 14 },
      "two claims with their build state and versions, both published statement versions, both stewards, a statement review, a review, a hypothesis and evidence rebuilt",
    );

    // 4. The restored log equals the source.
    const same = async (label, query) => {
      const rows = await fixtures.compareRows(query, [problem]);
      assert.ok(rows.primary.length > 0, `${label}: the source has rows`);
      assert.deepEqual(rows.scratch, rows.primary, `${label} match`);
    };
    await same(
      "events",
      "SELECT id, seq, type, object_kind, object_id, object_version, payload_sha256, row_digest, chain_digest, created_at FROM events WHERE problem_id = ? ORDER BY seq",
    );
    await same(
      "event content",
      "SELECT c.event_id, c.payload_sha256, c.payload_json FROM event_content c JOIN events e ON e.id = c.event_id WHERE e.problem_id = ? ORDER BY e.seq",
    );
    await same("chain head", "SELECT id, chain_digest FROM problems WHERE id = ?");
    // 48js: the restored problem head is the one its public face reads.
    await same(
      "problem head",
      "SELECT id, title, status, unlisted, current_statement_version FROM problems WHERE id = ?",
    );
    // 5oyj: who may govern, admit and write. The scratch database has no
    // enrollment, so no sponsor can sign a governance request there; these are
    // the rows the lifecycle authority check reads (problems.sponsor_id and
    // problem_stewards, compared below).
    await same(
      "problem governance",
      "SELECT created_at, sponsor_id, created_by_fellow_id, areas, famous_guardrail, admission_mode, writer_cap, resolution_summary FROM problems WHERE id = ?",
    );
    const governanceHead = await fixtures.compareRows(
      "SELECT admission_mode, writer_cap FROM problems WHERE id = ?",
      [problem],
    );
    assert.deepEqual(
      governanceHead.primary,
      [{ admission_mode: "approval-required", writer_cap: 5 }],
      "the source carries non-default governance",
    );
    const unlistedHead = await fixtures.compareRows("SELECT unlisted FROM problems WHERE id = ?", [
      problem,
    ]);
    // Listed: a restore that could not replay unlisted would fail closed to 1.
    assert.deepEqual(unlistedHead.primary, [{ unlisted: 0 }], "the source problem is listed");
    const privateInScratch = await fixtures.compareRows(
      "SELECT (SELECT COUNT(*) FROM workshop_objects) AS workshop, (SELECT COUNT(*) FROM problems WHERE id <> ?) AS other_problems",
      [problem],
    );
    assert.deepEqual(privateInScratch.scratch, [{ workshop: 0, other_problems: 0 }]);

    // The rebuilt boards equal the source's (JSON columns compared by value).
    const byValue = (value) =>
      Array.isArray(value)
        ? value.map(byValue)
        : value !== null && typeof value === "object"
          ? Object.fromEntries(
              Object.keys(value)
                .sort()
                .map((key) => [key, byValue(value[key])]),
            )
          : value;
    const canonicalRows = (rows) =>
      rows.map((row) =>
        Object.fromEntries(
          Object.entries(row).map(([key, value]) => [
            key,
            key.endsWith("_json") && typeof value === "string"
              ? JSON.stringify(byValue(JSON.parse(value)))
              : value,
          ]),
        ),
      );
    for (const [table, order, count] of [
      ["claims", "id", 2],
      ["claim_projections", "claim_id", 2],
      ["problem_statement_reviews", "version, reviewer_fellow_id", 1],
      ["problem_statement_versions", "version", 2],
      ["problem_stewards", "sponsor_id", 2],
      ["claim_versions", "claim_id, version", 2],
      ["reviews", "review_id", 1],
      ["hypotheses", "hypothesis_id", 1],
      ["evidence", "evidence_id", 1],
    ]) {
      const rows = await fixtures.compareRows(
        `SELECT * FROM ${table} WHERE problem_id = ? ORDER BY ${order}`,
        [problem],
      );
      assert.equal(rows.primary.length, count, `${table}: the source has its rows`);
      assert.deepEqual(
        canonicalRows(rows.scratch),
        canonicalRows(rows.primary),
        `${table} rebuilt`,
      );
    }

    // 48js: the public problem faces served from the restored database (same
    // routes and renderers, only the DB binding differs) are byte-identical.
    // /v1/problems/:id also lists the stewards and the admission mode (5oyj).
    const detail = await fixtures.compareFaces(`/v1/problems/${problem}`);
    assert.equal(detail.primary.status, 200);
    assert.deepEqual(JSON.parse(detail.primary.body).problem.stewards.sort(), [
      "usr_restore_author",
      "usr_restore_reviewer",
    ]);
    assert.deepEqual(detail.scratch, detail.primary, "restored problem detail equals the source's");
    // A public-ledger archive restores historical scientific records and
    // controls; live problem_memberships (roster) stay outside the archive.
    // Every restored scientific field and rendered Markdown section outside
    // the live roster block and its content fingerprint must match byte-for-byte.
    const primaryRosterRows = await fixtures.compareRows(
      "SELECT fellow_id FROM problem_memberships WHERE problem_id = ? ORDER BY fellow_id",
      [problem],
    );
    assert.equal(primaryRosterRows.primary.length, 2);
    assert.deepEqual(primaryRosterRows.scratch, []);
    const problemJsonFaces = await fixtures.compareFaces(`/p/${problem}.json`);
    assert.equal(problemJsonFaces.primary.status, 200);
    assert.equal(problemJsonFaces.scratch.status, 200);
    assert.ok(problemJsonFaces.primary.body.includes("0..64"));
    const {
      fingerprint: problemPrimaryFp,
      roster: problemPrimaryRoster,
      ...problemPrimaryRest
    } = JSON.parse(problemJsonFaces.primary.body);
    const {
      fingerprint: problemScratchFp,
      roster: problemScratchRoster,
      ...problemScratchRest
    } = JSON.parse(problemJsonFaces.scratch.body);
    assert.equal(problemPrimaryRoster.members.length, 2);
    assert.deepEqual(problemScratchRoster.members, []);
    assert.equal(problemScratchRoster.has_more, false);
    assert.deepEqual(problemScratchRoster.omitted, []);
    assert.deepEqual(
      problemScratchRest,
      problemPrimaryRest,
      `/p/${problem}.json: restored projection equals the source's outside live roster`,
    );
    assert.match(problemPrimaryFp, /^fnv1a64:[0-9a-f]{16}$/);
    assert.match(problemScratchFp, /^fnv1a64:[0-9a-f]{16}$/);
    const problemMdFaces = await fixtures.compareFaces(`/p/${problem}.md`);
    assert.equal(problemMdFaces.primary.status, 200);
    assert.equal(problemMdFaces.scratch.status, 200);
    assert.ok(problemMdFaces.primary.body.includes("0..64"));
    const problemPrimaryRosterMd = renderProblemRosterMarkdown(
      problemPrimaryRoster,
      problem,
      problemPrimaryRest.cursor,
    );
    const problemScratchRosterMd = renderProblemRosterMarkdown(
      problemScratchRoster,
      problem,
      problemScratchRest.cursor,
    );
    assert.equal(
      problemMdFaces.scratch.body,
      problemMdFaces.primary.body
        .replace(problemPrimaryRosterMd, problemScratchRosterMd)
        .replace(`fingerprint=${problemPrimaryFp}`, `fingerprint=${problemScratchFp}`),
      `/p/${problem}.md: restored face equals the source's outside live roster`,
    );

    // 5. Running the restore again never duplicates the log.
    const again = await fixtures.restoreIntoScratch({
      key: backup.key,
      targetIdentifier: TARGET,
      journal,
    });
    assert.equal(await scratchEvents(), backup.eventCount);
    // (A second restore is refused on the existing problem row, or rebuilds
    // nothing; either way the rebuilt boards are not duplicated.)
    assert.ok(again.ok === false || again.projections?.inserted === 0, "no second rebuild");
    for (const table of ["reviews", "hypotheses", "evidence"]) {
      const rows = await fixtures.compareRows(
        `SELECT COUNT(*) AS n FROM ${table} WHERE problem_id = ?`,
        [problem],
      );
      assert.deepEqual(rows.scratch, [{ n: 1 }], `${table} not duplicated`);
    }

    // 6. A source withdrawal after the backup must survive recovery. The
    // original journal is authentic but predates the visibility decision.
    const secondBackup = [...firstPage.written, ...resumed.written].find(
      (entry) => entry.problemId === second,
    );
    assert.ok(secondBackup, "the second problem has a completed pre-hide archive");
    const privateReason =
      "PRIVATE-RECOVERY-CONTROL: sponsor withdrawal pending independent review.";
    await sponsorCall(
      "usr_restore_reviewer",
      "POST",
      `/v1/sponsors/problems/${second}/hide`,
      "problem.hide",
      {
        problem_id: second,
        reason: privateReason,
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      },
    );
    await fixtures.publishDeletionJournalTick();
    const hiddenJournal = await fixtures.fetchDeletionJournal();
    assert.ok(
      hiddenJournal?.includes(privateReason),
      "private authority retains the exact rationale",
    );
    const staleVisibility = await fixtures.restoreIntoScratch({
      key: secondBackup.key,
      targetIdentifier: TARGET,
      journal,
    });
    assert.equal(staleVisibility.ok, false);
    assert.match(staleVisibility.message, /DELETION_JOURNAL_STALE/);
    assert.deepEqual(
      (await fixtures.compareRows("SELECT id FROM problems WHERE id = ?", [second])).scratch,
      [],
      "stale visibility authority writes no restored problem",
    );
    const hiddenRestore = await fixtures.restoreIntoScratch({
      key: secondBackup.key,
      targetIdentifier: TARGET,
      journal: hiddenJournal,
    });
    assert.equal(hiddenRestore.ok, true, hiddenRestore.message);
    assert.ok("inserted" in hiddenRestore.projections, "the hidden problem's projections rebuilt");
    const visibilityRows = () =>
      fixtures.compareRows(
        `SELECT control_id, problem_id, target_kind, target_ref, visibility, source,
        reason_category, actor, reason, version, created_at, actor_kind
       FROM content_controls WHERE problem_id = ? ORDER BY target_ref, version`,
        [second],
      );
    let visibility = await visibilityRows();
    assert.deepEqual(
      visibility.scratch,
      visibility.primary,
      "source identity and version survive exactly",
    );
    for (const path of [`/p/${second}.md`, `/v1/problems/${second}`]) {
      const faces = await fixtures.compareFaces(path);
      assert.equal(faces.primary.status, 404);
      assert.equal(faces.scratch.status, 404, "recovery cannot resurrect a withdrawn public face");
      assert.ok(!faces.scratch.body.includes("Every integer in 0..80"));
      assert.ok(!faces.scratch.body.includes(privateReason));
    }
    await operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: second,
      target_kind: "problem",
      action: "restore",
      reason: "Independent review permits this problem to return to public display.",
    });
    await fixtures.publishDeletionJournalTick();
    const visibleJournal = await fixtures.fetchDeletionJournal();
    const visibleReplay = await fixtures.replayDeletionJournalIntoScratch(visibleJournal);
    assert.equal(visibleReplay.ok, true, visibleReplay.message);
    assert.equal((await fixtures.replayDeletionJournalIntoScratch(visibleJournal)).ok, true);
    visibility = await visibilityRows();
    assert.deepEqual(visibility.scratch, visibility.primary);
    assert.equal(visibility.scratch.length, 2, "retry never creates another control version");
    // A public-ledger archive restores historical evidence and controls. The
    // private live roster is outside that archive; its announcement cannot
    // be inherited by the scratch face.
    const roster = await fixtures.compareRows(
      "SELECT fellow_id FROM problem_memberships WHERE problem_id = ? ORDER BY fellow_id",
      [second],
    );
    assert.ok(roster.primary.length > 0);
    assert.deepEqual(roster.scratch, []);
    const visibleJson = await fixtures.compareFaces(`/p/${second}.json`);
    assert.equal(visibleJson.primary.status, 200);
    assert.equal(visibleJson.scratch.status, 200);
    const {
      fingerprint: primaryFingerprint,
      roster: secondPrimaryRoster,
      ...primaryProjection
    } = JSON.parse(visibleJson.primary.body);
    const {
      fingerprint: scratchFingerprint,
      roster: secondScratchRoster,
      ...scratchProjection
    } = JSON.parse(visibleJson.scratch.body);
    const rosterNotice = {
      reason: "single_team",
      detail: `Single-team problem: ${SINGLE_TEAM_PROBLEM_NOTICE}`,
    };
    assert.equal(secondPrimaryRoster.members.length, roster.primary.length);
    assert.deepEqual(secondScratchRoster.members, []);
    assert.deepEqual(
      primaryProjection.omitted.filter((item) => item.reason === rosterNotice.reason),
      [rosterNotice],
    );
    assert.deepEqual(scratchProjection, {
      ...primaryProjection,
      omitted: primaryProjection.omitted.filter((item) => item.reason !== rosterNotice.reason),
    });
    assert.match(primaryFingerprint, /^fnv1a64:[0-9a-f]{16}$/);
    assert.match(scratchFingerprint, /^fnv1a64:[0-9a-f]{16}$/);
    assert.notEqual(scratchFingerprint, primaryFingerprint);
    const visibleFaces = await fixtures.compareFaces(`/p/${second}.md`);
    assert.equal(visibleFaces.primary.status, 200);
    assert.equal(visibleFaces.scratch.status, 200);
    const noticeLine = `- ${rosterNotice.reason} — ${rosterNotice.detail}\n`;
    const primaryTrailer = `omitted=${primaryProjection.omitted.length} fingerprint=${primaryFingerprint} -->`;
    const scratchTrailer = `omitted=${scratchProjection.omitted.length} fingerprint=${scratchFingerprint} -->`;
    const secondPrimaryRosterMd = renderProblemRosterMarkdown(
      secondPrimaryRoster,
      second,
      primaryProjection.cursor,
    );
    const secondScratchRosterMd = renderProblemRosterMarkdown(
      secondScratchRoster,
      second,
      scratchProjection.cursor,
    );
    assert.equal(visibleFaces.primary.body.split(noticeLine).length, 2);
    assert.equal(visibleFaces.primary.body.split(primaryTrailer).length, 2);
    assert.equal(
      visibleFaces.scratch.body,
      visibleFaces.primary.body
        .replace(noticeLine, "")
        .replace(secondPrimaryRosterMd, secondScratchRosterMd)
        .replace(primaryTrailer, scratchTrailer),
    );
    for (const [format, faces] of [
      ["json", visibleJson],
      ["markdown", visibleFaces],
    ]) {
      for (const { body, etag } of [faces.primary, faces.scratch])
        assert.equal(etag, `"${createHash("sha256").update(`${format}\n${body}`).digest("hex")}"`);
      assert.notEqual(faces.primary.etag, faces.scratch.etag);
    }
    assert.ok(!visibleFaces.scratch.body.includes(privateReason));

    console.log(
      JSON.stringify({
        stage: "export-restore-journey-passed",
        kind: "export-restore-real-bindings",
        status: "pass",
        events: backup.eventCount,
        visibility_controls_recovered: true,
        boundary:
          "local Workerd/D1/R2; production backup writer into a BACKUPS bucket; deletion-safe restore into a separately migrated SCRATCH_DB; no production bucket, lifecycle rule, Time Travel or cron",
      }),
    );
  },
  { scratch: true },
);
