import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { removedTextNotice } from "../../../../packages/contracts/src/event-tail-model.ts";
import {
  AdminContentRemovalResponseSchema,
  REMOVED_TEXT_MARKER,
} from "../../../../packages/contracts/src/index.ts";
import { captureDatabaseSql } from "../../src/krater/database-backup.ts";
import {
  canary,
  PROTECTED_REFUSAL,
  PROTECTED_TEXTS,
  writeEveryKind,
} from "../support/content-removal-journey.ts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// r8l: the operator removes the text of every kind of public object for good, on real
// Workerd, D1 and R2. The unit suite content-removal runs the same journey and holds
// the storage failures. Here the point is the platform: D1's own schema pragmas, its
// statement limits, FTS5 merging, R2 deletion, and a restore from an older backup.

const ROUTE = "/v1/operators/content-removal";
const ACTION = "operator.content.remove";
const REASON = "A court order names this text; case file 12 of the operator.";
const TARGET = "scratch-restore-proof";

/** Every place where a text stands, as "table.column": every table and every column, the
 * inner tables of both search indexes too. */
async function placesOf(db, needle) {
  const { results: roster } = await db.prepare("PRAGMA table_list").all();
  const tables = roster.filter(
    ({ schema, name, type }) =>
      schema === "main" && type !== "view" && !/^(?:sqlite_|_cf_)/.test(name),
  );
  const described = await db.batch(
    tables.map(({ name }) => db.prepare(`PRAGMA table_xinfo("${name}")`)),
  );
  const once = JSON.stringify(needle).slice(1, -1);
  const spellings = [...new Set([needle, once, JSON.stringify(once).slice(1, -1)])];
  const searches = tables.map(({ name }, index) => {
    const columns = described[index].results.filter(({ hidden }) => hidden !== 1);
    assert.ok(columns.length > 0, `${name} has columns`);
    const counts = columns.map(({ name: column }) => {
      const quoted = `CAST("${column.replaceAll('"', '""')}" AS TEXT)`;
      const holds = spellings.map((_text, at) => `instr(${quoted}, ?${at + 1}) > 0`).join(" OR ");
      return `coalesce(sum(${holds}), 0) AS "${name}.${column}"`;
    });
    return db.prepare(`SELECT ${counts.join(", ")} FROM "${name}"`).bind(...spellings);
  });
  const found = [];
  for (let start = 0; start < searches.length; start += 40)
    for (const { results } of await db.batch(searches.slice(start, start + 40)))
      found.push(...Object.entries(results[0]).flatMap(([place, n]) => (n > 0 ? [place] : [])));
  return found.sort();
}

async function filesWith(bucket, needle) {
  const found = [];
  let cursor;
  do {
    const page = await bucket.list({ cursor });
    for (const { key } of page.objects)
      if ((await (await bucket.get(key)).text()).includes(needle)) found.push(key);
    cursor = page.truncated ? page.cursor : undefined;
  } while (cursor !== undefined);
  return found;
}

await runLocalWorkerJourney(
  async ({ call, enroll, sponsorCall, operatorCall, fixtures, env, worker, origin, userAgent }) => {
    const journey = await writeEveryKind({
      call,
      enroll,
      sponsor: sponsorCall,
      operator: (path, action, body) => operatorCall("POST", path, action, body, 200),
      hold: (on) => fixtures.setScreenMode(on ? "quarantine" : "pass"),
    });
    const { problem } = journey;
    await fixtures.deliverInboxTick();
    const face = async (path) =>
      (await worker.fetch(`${origin}${path}`, { headers: { "User-Agent": userAgent } })).text();
    const command = ({ kind, id }, more = {}) => ({
      target_kind: kind,
      target_id: id,
      confirm_target_id: id,
      category: "privacy",
      reason: REASON,
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
      ...more,
    });
    const remove = async (target, key) => {
      const answer = await operatorCall("POST", ROUTE, ACTION, command(target), 200, ROUTE, key);
      assert.ok(!JSON.stringify(answer).includes("Quillfen"), "the answer never shows the text");
      return AdminContentRemovalResponseSchema.parse(answer);
    };

    // A backup from before the removal: what a restore would bring back.
    assert.equal((await fixtures.signCheckpointsTick()).enabled, true);
    const backup = await fixtures.backupToR2(problem, "Parity notebook", "2026-12-23");
    assert.ok((await fixtures.readBackup(backup.key)).includes(canary("review")));

    // Who may not, or names nothing, changes nothing.
    const claim = journey.written.find(({ kind }) => kind === "claim");
    const first = journey.written[0];
    await sponsorCall("usr_removal_author", "POST", ROUTE, ACTION, command(claim), 401);
    const old = { step_up_authenticated_at: Math.floor(Date.now() / 1000) - 16 * 60 };
    const refused = await operatorCall("POST", ROUTE, ACTION, command(claim, old), 403);
    assert.equal(refused.code, "STEP_UP_REQUIRED");
    await operatorCall("POST", ROUTE, ACTION, command(claim, { reason: " ".repeat(30) }), 422);
    await operatorCall(
      "POST",
      ROUTE,
      ACTION,
      command({ kind: "claim", id: `${problem}/C-99` }),
      404,
    );
    const counted = async (table) =>
      (await env.DB.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n;
    assert.equal(await counted("content_removals"), 0);

    const refusedByGuard = (statement) =>
      assert.rejects(
        env.DB.prepare(statement).run(),
        (error) => PROTECTED_REFUSAL.test(String(error?.message)),
        statement,
      );
    for (const { marker } of PROTECTED_TEXTS) await refusedByGuard(marker);

    const inFiles = [];
    let rows = 0;
    for (const target of journey.written) {
      const name = `${target.kind} ${target.id.replace(problem, "P")}`;
      const before = await placesOf(env.DB, target.sentence);
      assert.ok(before.includes("event_content.payload_json"), `${name} stands in the ledger`);
      if ((await filesWith(env.ARTIFACTS, target.sentence)).length > 0) inFiles.push(name);
      const key = target === first ? "content-removal-once" : undefined;
      const answer = await remove(target, key);
      rows += answer.cleared.length;
      for (const quote of target.quotedBy ?? []) {
        assert.ok(answer.still_quoted.length > 0, `${name} is quoted by somebody else`);
        await remove(quote);
      }
      assert.deepEqual(await placesOf(env.DB, target.sentence), [], `${name} is gone`);
      assert.deepEqual(await filesWith(env.ARTIFACTS, target.sentence), [], `${name}: files`);
      assert.ok(
        answer.files.every(({ outcome }) => outcome === "deleted"),
        `${name}: files`,
      );
      if (target === first) {
        assert.deepEqual(await remove(target, key), answer, "a retry gets the first answer");
        await operatorCall("POST", ROUTE, ACTION, command(claim), 409, ROUTE, key);
        const again = await operatorCall("POST", ROUTE, ACTION, command(target), 409);
        assert.equal(again.code, "MODERATION_STATE_CONFLICT");
        assert.equal(await counted("content_removals"), 1);
        const audit = await env.DB.prepare(
          "SELECT operator_id, target_id, reason FROM operator_audit WHERE event_id = ?",
        )
          .bind(answer.audit_event_id)
          .first();
        assert.ok(audit.operator_id);
        assert.equal(audit.target_id, target.id);
        assert.equal(audit.reason, command(target).reason);
      }
    }
    assert.ok(inFiles.length > 0, "at least one body lay in R2");
    assert.deepEqual(await placesOf(env.DB, "Quillfen"), [], "no word of it in any column");
    assert.deepEqual(await filesWith(env.ARTIFACTS, "Quillfen"), []);

    // The tables gave way to the removal alone, and only to its marker.
    for (const { otherWords, otherRecord } of PROTECTED_TEXTS) {
      await refusedByGuard(otherWords);
      await refusedByGuard(otherRecord);
    }

    // The record says that a text was here, and why it is gone.
    const tail = await call(`/p/${problem}/events.json?since=0&limit=100`);
    const withoutText = tail.events.filter(({ event }) => event?.removed !== undefined);
    assert.ok(withoutText.length > 15);
    for (const { event, body_omitted } of withoutText) {
      assert.deepEqual(event.removed, { category: "privacy" });
      assert.equal(body_omitted, "content_unavailable");
      assert.match(event.payload_sha256, /^[a-f0-9]{64}$/);
    }
    for (const path of [
      `/p/${problem}.md`,
      `/p/${problem}.json`,
      `/p/${problem}/claims.json`,
      `/p/${problem}/events.md?since=0&limit=100`,
      `/p/${problem}/feed.json`,
      `/p/${problem}/full.md`,
      "/search.json?q=parity%20notebook&kind=claim",
    ])
      assert.ok(!(await face(path)).includes("Quillfen"), `${path} shows no removed text`);
    assert.ok((await face(`/p/${problem}/feed.json`)).includes(removedTextNotice("privacy")));

    // The old backup holds the text. A restore applies the journal and takes it away.
    assert.equal((await fixtures.publishDeletionJournalTick()).published, true);
    const journal = await fixtures.fetchDeletionJournal();
    assert.ok(!journal.includes("Quillfen"));
    const restored = await fixtures.restoreIntoScratch({
      key: backup.key,
      targetIdentifier: TARGET,
      journal,
    });
    assert.equal(restored.ok, true, restored.message);
    assert.deepEqual(await placesOf(env.SCRATCH_DB, "Quillfen"), [], "nothing came back");
    const kept = await fixtures.compareRows(
      `SELECT e.seq, e.type, e.payload_sha256, c.redaction_reason FROM events e
         JOIN event_content c ON c.event_id = e.id WHERE e.problem_id = ? AND e.seq <= ${backup.eventCount}
         ORDER BY e.seq`,
      [problem],
    );
    assert.deepEqual(kept.scratch, kept.primary, "numbers, types, digests and reasons are equal");

    // Another account sends a removed text on another problem: a person decides again.
    const sponsor = "usr_removal_newcomer";
    const newcomer = await enroll("removal-newcomer", sponsor, {
      requested_scopes: ["promote", "review", "propose-problems", "upload-artifacts"],
    });
    const { problem: second } = await call(
      "/v1/problems",
      {
        title: "Squares and their parity",
        statement: "Decide whether an integer and its square always have the same parity.",
        falsifier: "An integer whose square has the opposite parity.",
        motivation: "It is the smallest case of a wider question about powers.",
        areas: ["number-theory"],
      },
      newcomer,
      201,
    );
    const preview = await sponsorCall(
      sponsor,
      "GET",
      `/v1/sponsors/problems/${second.id}/publication-preview`,
      "problem-publication-preview",
    );
    await sponsorCall(
      sponsor,
      "POST",
      `/v1/sponsors/problems/${second.id}/lifecycle`,
      "problem-lifecycle",
      {
        action: "publish",
        reviewed_statement_version: preview.problem.current_statement_version,
        reviewed_digest: preview.review_digest,
      },
    );
    // Claims open once somebody else has read the statement.
    const reading = await call(
      "/v1/sessions",
      { problem_id: second.id, intent: "review" },
      journey.other,
      201,
    );
    await call(
      `/v1/problems/${second.id}/statement-review`,
      {
        session_id: reading.session_id,
        statement_version: preview.problem.current_statement_version,
        verdict: "statement-clear",
        basis: "The question is finite to state and has a clear falsifier.",
      },
      journey.other,
    );
    const opened = await call(
      "/v1/sessions",
      { problem_id: second.id, intent: "prove" },
      newcomer,
      201,
    );
    const promote = async (statement, expected) => {
      const session = `/v1/sessions/${opened.session_id}`;
      const draft = await call(
        `${session}/workshop`,
        { type: "claim-draft", title: "Remainders of odd squares", body_md: "Try n = 2k + 1." },
        newcomer,
        201,
      );
      return call(
        `${session}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement,
          falsifier: "An odd integer whose square leaves another remainder.",
        },
        newcomer,
        expected,
      );
    };
    const removed = `Every odd square leaves remainder one after division by eight. ${canary("refuted-claim")}.`;
    await promote(removed, 202);
    assert.ok(!(await face(`/p/${second.id}/full.md`)).includes("Quillfen"));
    assert.equal((await call(`/p/${second.id}/claims.json`)).claims.length, 0);
    // Other words about the same thing are welcome.
    const { claim_id: claimId } = await promote(
      "The square of every odd integer is one more than a multiple of eight.",
      201,
    );

    // A published file goes with the record it belongs to, from both buckets.
    const support = (body_md) =>
      call(
        `/v1/sessions/${opened.session_id}/evidence`,
        {
          bears_on_kind: "claim",
          bears_on_id: claimId,
          bears_on_version: 1,
          direction: "supports",
          kind: "argument",
          source: { kind: "model_memory" },
          mode: "confirmatory",
          body_md,
        },
        newcomer,
        201,
      );
    const evidence = await support(
      "The attached table lists the remainders of the first odd squares.",
    );
    const bytes = new TextEncoder().encode(`1, 9, 25. ${canary("file")}.\n`);
    const sha256 = createHash("sha256").update(bytes).digest("hex");
    const publishFile = async (evidenceId) => {
      const upload = await call(
        "/v1/artifacts",
        { session_id: opened.session_id, sha256, size_bytes: bytes.byteLength, encoding: "text" },
        newcomer,
        201,
      );
      // The staging bucket stands in for the presigned upload; checking and publishing are real.
      await fixtures.stageArtifact(upload.upload_id, bytes);
      assert.equal((await call(upload.complete_path, {}, newcomer)).state, "verified");
      return call(
        `/v1/artifacts/${upload.upload_id}/publish`,
        {
          session_id: opened.session_id,
          evidence_id: evidenceId,
          evidence_digest: await fixtures.getEvidenceDigest(evidenceId),
          publish: true,
          license: "CC-BY-4.0",
        },
        newcomer,
        202,
      );
    };
    const publication = await publishFile(evidence.evidence_id);
    assert.equal(await fixtures.deliverPublication(publication.publication_id), "published");
    await call(publication.manifest_path);
    const bothBuckets = async () => [
      ...(await filesWith(env.ARTIFACTS, canary("file"))),
      ...(await filesWith(env.PUBLIC_ARTIFACTS, canary("file"))),
    ];
    const listedForBackup = async () =>
      (await captureDatabaseSql(env.DB)).casInventory.hashes.includes(sha256);
    assert.equal((await bothBuckets()).length, 2);
    assert.equal(await listedForBackup(), true);
    const withFile = await remove({ kind: "evidence", id: `${second.id}/${evidence.evidence_id}` });
    assert.deepEqual(withFile.files, [
      { store: "private", sha256, outcome: "deleted" },
      { store: "public", sha256, outcome: "deleted" },
    ]);
    assert.deepEqual(await bothBuckets(), []);
    await call(publication.manifest_path, undefined, undefined, 404);
    // The job that restores lost public files leaves this one alone, the record of the
    // upload stays, and the database backup does not look for a file that is gone.
    await env.DB.prepare("UPDATE artifact_publication_availability SET next_check_at = 1").run();
    await fixtures.artifactAvailabilityTick(Date.now());
    assert.deepEqual(await bothBuckets(), []);
    const uploadRow = env.DB.prepare(
      "SELECT state FROM artifact_uploads WHERE sha256 = ? AND fellow_id IS NOT NULL",
    ).bind(sha256);
    assert.deepEqual((await uploadRow.all()).results, [{ state: "verified" }]);
    assert.equal(await listedForBackup(), false);

    // The same bytes under new evidence wait for a person, whatever the screen would say.
    const anew = await support("A second table, with the remainders of the next odd squares.");
    const waiting = await publishFile(anew.evidence_id);
    assert.equal(await fixtures.deliverPublication(waiting.publication_id), "held");
    await call(waiting.manifest_path, undefined, undefined, 404);
    assert.deepEqual(await filesWith(env.PUBLIC_ARTIFACTS, canary("file")), []);
    const review = await env.DB.prepare(
      "SELECT state, model_version FROM screening_cases WHERE model_version LIKE 'none:%' AND problem_id = ?",
    )
      .bind(second.id)
      .all();
    assert.deepEqual(review.results, [
      { state: "pending", model_version: "none:operator-content-removal" },
    ]);

    // The rest of a private draft stays, in its row and in its file.
    const session = `/v1/sessions/${opened.session_id}`;
    const passage = canary("passage");
    const filler = "This paragraph only fills the row with ordinary words about parity. ".repeat(
      24,
    );
    const { evidence_id: remark } = await support(`A remark of the author. ${passage}.`);
    const saveDraft = async (title, body_md) =>
      (await call(`${session}/workshop`, { type: "scratch", title, body_md }, newcomer, 201))
        .workshop_id;
    const mine = (words) => `Mine.\n\n> ${words}.\n\nThe rest stays.`;
    const short = await saveDraft("My own lemma", mine(passage));
    const long = await saveDraft("My long notes", `${filler}${passage}. The end of it stays.`);
    const part = await remove({ kind: "evidence", id: `${second.id}/${remark}` });
    assert.deepEqual(await placesOf(env.DB, passage), []);
    assert.deepEqual(await filesWith(env.ARTIFACTS, passage), []);
    assert.ok(part.files.some(({ outcome }) => outcome === "deleted"));
    const draftText = async (id) =>
      JSON.stringify(await call(`${session}/workshop/${id}`, undefined, newcomer));
    const inJson = (text) => JSON.stringify(text).slice(1, -1);
    assert.ok((await draftText(short)).includes(inJson(mine(REMOVED_TEXT_MARKER))));
    assert.ok(
      (await draftText(long)).includes(`${filler}${REMOVED_TEXT_MARKER}. The end of it stays.`),
    );

    // The stored answer to a lease repeats it. After the removal a second try with the
    // same key gets another answer.
    const askForLease = () =>
      worker.fetch(`${origin}${session}/leases`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${newcomer}`,
          "content-type": "application/json",
          "idempotency-key": "content-removal-lease-once",
          "User-Agent": userAgent,
        },
        body: JSON.stringify({
          object: claimId,
          objective: `Read this again. ${canary("second-lease")}`,
          deliverable: "One paragraph about the first step.",
          parallel_safe: true,
        }),
      });
    assert.ok((await (await askForLease()).text()).includes(canary("second-lease")));
    assert.ok((await (await askForLease()).text()).includes(canary("second-lease")));
    const acquired = await env.DB.prepare(
      "SELECT MAX(seq) AS seq FROM events WHERE problem_id = ? AND type = 'lease.acquired'",
    )
      .bind(second.id)
      .first();
    await remove({ kind: "event", id: `${second.id}/#${acquired.seq}` });
    assert.ok(!(await (await askForLease()).text()).includes("Quillfen"));

    console.log(
      JSON.stringify({
        stage: "content-removal-journey-passed",
        kind: "content-removal-real-bindings",
        status: "pass",
        targets: journey.written.length,
        rows_cleared: rows,
        targets_with_files: inFiles.length,
        records_without_text: withoutText.length,
      }),
    );
    // A removal keeps what a projection is rebuilt from, so both rebuild without a gap.
    return { projectionParityExpect: { [problem]: "consistent", [second.id]: "consistent" } };
  },
  {
    scratch: true,
    stoaOrigin: "https://a-staging.asimposium.org",
    artifactUploadSigning: {
      accountId: "0123456789abcdef0123456789abcdef",
      bucket: "asimposium-artifacts-staging",
      accessKeyId: "0123456789ABCDEF0123456789ABCDEF",
      secretAccessKey: "c".repeat(64),
      sponsorDailyBytes: 1073741824,
      fellowDailyManifests: 100,
    },
  },
);
