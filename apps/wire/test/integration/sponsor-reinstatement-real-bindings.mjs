// asimposiumorg-rc1222-epic-ejsx.24: a wrongly suspended sponsor gets a way back,
// on the compiled Worker with real local D1 and R2.
//
// Part one applies migration 0190 to a database that already holds a suspension,
// revoked tokens and rebinds, and one operator corrects the mistake. Part two runs
// the whole cycle twice with two operators and restores three backups.
//
// One JSON line per step: run id, revision, step, route templates, statuses,
// problem codes, public ids, counts and duration. Never a token, a secret, a case
// text or a reason. Repeat it with:
//   node apps/wire/test/integration/sponsor-reinstatement-real-bindings.mjs

import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import {
  AdminSponsorReinstatementReceiptSchema,
  AdminSponsorStrikeReceiptSchema,
  AdminSponsorSuspensionStateSchema,
  SponsorFellowListResponseSchema,
} from "@asimposium/contracts";
import wrangler, { createTestHarness } from "wrangler";
import { restoreDatabaseBackup } from "../../src/krater/database-backup.ts";
import {
  createRetentionControlRecord,
  fetchLatestDeletionJournal,
  findResurrectedTargets,
} from "../../src/krater/retention.ts";
import { signedInNow } from "../support/operator-sign-in.ts";
import {
  CHECKPOINT_KEY_ID,
  CHECKPOINT_PUBLIC_KEY_HEX,
  LOCAL_OPERATOR_ID,
  runModerationJourney,
} from "./problem-lifecycle-real-bindings.mjs";

const REPEAT = "node apps/wire/test/integration/sponsor-reinstatement-real-bindings.mjs";
const SUSPENSION = "/v1/operators/sponsors/:sponsorId/suspension";
const REINSTATEMENT = "/v1/operators/sponsors/:sponsorId/reinstatement";
const STRIKES = "/v1/operators/sponsors/:sponsorId/strikes";
const REBINDS = "/v1/sponsors/rebinds";
const DAY_MS = 86_400_000;
const now = () => Math.floor(Date.now() / 1000);
const sha256 = (value) => createHash("sha256").update(value).digest("hex");
const ulid = (digit) => digit.repeat(26);

/** The requests that both parts make. Every one goes through a signed route. */
function commandsOf({ call, sponsorCall, env }) {
  const operator = (id, method, sponsor, kind, body, expected, key) =>
    sponsorCall(
      id,
      method,
      `/v1/operators/sponsors/${sponsor}/${kind === "reinstate" ? "reinstatement" : "suspension"}`,
      `operator.sponsor.suspension.${kind}`,
      body,
      expected,
      kind === "reinstate" ? REINSTATEMENT : SUSPENSION,
      key,
      "operator",
    );
  const commands = {
    standing: async (id, sponsor) =>
      AdminSponsorSuspensionStateSchema.parse(await operator(id, "GET", sponsor, "read")),
    suspend: (id, sponsor, revision, caseId, expected = 200) =>
      operator(
        id,
        "POST",
        sponsor,
        "suspend",
        {
          sponsor_id: sponsor,
          expected_revision: revision,
          reviewed_case_id: caseId,
          basis: "egregious-reviewed-case",
          reason: "The operator reviewed this case for the lane.",
          step_up_authenticated_at: now(),
        },
        expected,
      ),
    strike: (id, sponsor, counting, caseId, expected = 200, key) =>
      sponsorCall(
        id,
        "POST",
        `/v1/operators/sponsors/${sponsor}/strikes`,
        "operator.sponsor.strike.record",
        {
          sponsor_id: sponsor,
          expected_strikes: counting,
          reviewed_case_id: caseId,
          reason: "The operator confirmed this text for the lane.",
          step_up_authenticated_at: now(),
        },
        expected,
        STRIKES,
        key,
        "operator",
      ),
    reinstate: (id, sponsor, suspension, basis, expected = 200, key) =>
      operator(
        id,
        "POST",
        sponsor,
        "reinstate",
        {
          sponsor_id: sponsor,
          expected_revision: suspension.revision,
          suspension_event_id: suspension.event_id,
          basis,
          reason: "The operator corrected this decision for the lane.",
          step_up_authenticated_at: now(),
        },
        expected,
        key,
      ),
    fellow: async (sponsor, fellowId) => {
      const answer = await sponsorCall(sponsor, "GET", "/v1/fellows", "fellows.list");
      return SponsorFellowListResponseSchema.parse(answer).fellows.find(
        (fellow) => fellow.fellow_id === fellowId,
      );
    },
    resume: (sponsor, fellowId, expected = 200) =>
      sponsorCall(
        sponsor,
        "POST",
        "/v1/fellows/lifecycle",
        "fellow.lifecycle.change",
        {
          fellow_id: fellowId,
          status: "active",
          confirm: "change-fellow-lifecycle",
          step_up_authenticated_at: now(),
        },
        expected,
      ),
    mintRebind: (sponsor, fellowId, confirm, expected = 201) =>
      sponsorCall(
        sponsor,
        "POST",
        REBINDS,
        "sponsor.rebind.create",
        { fellow_id: fellowId, confirm, step_up_authenticated_at: now() },
        expected,
      ),
    /** The agent claims the URL, the sponsor approves, and the agent gets one token. */
    newToken: async (sponsor, fellowId, confirm) => {
      const rebind = await commands.mintRebind(sponsor, fellowId, confirm);
      const identity = await env.DB.prepare(
        "SELECT name, model, harness FROM enrollment_fellows WHERE fellow_id = ?",
      )
        .bind(fellowId)
        .first();
      const claimed = await call(
        "/v1/fellows/rebind",
        { rebind_id: rebind.rebind_id, secret: rebind.secret, ...identity },
        undefined,
        202,
      );
      const poll = () =>
        call("/v1/fellows/rebind/flow", { flow_handle: claimed.flow_handle }, undefined);
      assert.equal((await poll()).status, "authorization_pending", "no token before approval");
      await sponsorCall(
        sponsor,
        "POST",
        `${REBINDS}/${rebind.rebind_id}/decision`,
        "sponsor.rebind.decide",
        {
          rebind_id: rebind.rebind_id,
          decision: "approve",
          confirm: "decide-fellow-rebind",
          step_up_authenticated_at: now(),
        },
      );
      const issued = await poll();
      assert.equal(typeof issued.token, "string");
      return issued.token;
    },
  };
  return commands;
}

const stepsOf = (checkpoint) => async (name, run) => {
  const identity = checkpoint(name);
  const started = performance.now();
  const facts = await run();
  console.log(
    JSON.stringify({
      ...identity,
      step: name,
      elapsed_ms: Math.round(performance.now() - started),
      ...facts,
    }),
  );
};

/** Everything that a refused decision about a sponsor must leave as it was. */
const decisionsOf = async (db) => {
  const written = {};
  for (const table of [
    "sponsor_suspension_events",
    "operator_audit",
    "moderation_log",
    "deletion_journal",
    "enrollment_fellows",
    "fellow_tokens",
  ])
    written[table] = (await db.prepare(`SELECT * FROM ${table} ORDER BY 1`).all()).results;
  return written;
};

const fellowIdOf = async (db, name) =>
  (await db.prepare("SELECT fellow_id FROM enrollment_fellows WHERE name = ?").bind(name).first())
    .fellow_id;

// Part one: 0190 on a database that holds what it must keep.

const MIGRATION = "0190_sponsor_reinstatement.sql";
const directory = new URL("../../../../db/migrations/", import.meta.url);
const migrations = readdirSync(directory)
  .filter((name) => name.endsWith(".sql"))
  .sort();
assert.ok(migrations.includes(MIGRATION));
const statementsOf = (name) =>
  wrangler.unstable_splitSqlQuery(readFileSync(new URL(name, directory), "utf8"));
const SEEDED = "P-REINSTATE-MIGRATION";
const KEPT_TABLES = [
  "sponsor_suspension_events",
  "moderation_log",
  "fellow_rebinds",
  "operator_audit",
  "enrollment_fellows",
  "enrollment_grants",
  "fellow_tokens",
  "sponsor_fellow_transfers",
];

/** The previous Worker's write, word for word: it names no revision and no action. */
const suspendAsPreviousWorker = (db, eventDigit, sponsor, caseId, operatorId = LOCAL_OPERATOR_ID) =>
  db
    .prepare(`INSERT INTO sponsor_suspension_events (
        event_id, sponsor_id, operator_id, reviewed_case_id, basis, reason, created_at,
        step_up_authenticated_at, idempotency_key_hash, request_digest,
        paused_fellows, revoked_credentials, cancelled_enrollments, cancelled_transfers
      ) SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
        (SELECT COUNT(*) FROM enrollment_fellows WHERE sponsor_id = ?2 AND status IN ('active', 'suspicious_review')),
        (SELECT COUNT(*) FROM fellow_tokens WHERE sponsor_id = ?2 AND revoked_at IS NULL),
        (SELECT COUNT(*) FROM enrollment_records e WHERE e.sponsor_id = ?2 AND e.invalidated = 0
          AND e.secret_expires_at > ?7 AND NOT EXISTS (SELECT 1 FROM enrollment_proposals p
            WHERE p.enrollment_id = e.enrollment_id AND p.status <> 'pending')),
        (SELECT COUNT(*) FROM sponsor_fellow_transfers WHERE status = 'pending'
          AND (source_sponsor_id = ?2 OR target_sponsor_id = ?2))`)
    .bind(
      `SS-${ulid(eventDigit)}`,
      sponsor,
      operatorId,
      caseId,
      "egregious-reviewed-case",
      "The previous Worker recorded this decision.",
      Date.now(),
      now(),
      sha256(`previous-worker-key-${eventDigit}`),
      sha256(`previous-worker-request-${eventDigit}`),
    )
    .run();

async function migrationPart() {
  await runModerationJourney(
    "sponsor-reinstatement-migration",
    async (context, checkpoint) => {
      const { call, enroll, sponsorCall, fixtures, env } = context;
      const step = stepsOf(checkpoint);
      const commands = commandsOf(context);
      const db = env.DB;
      const SPONSOR = "usr_reinstate_before";
      const RECEIVER = "usr_reinstate_receiver";
      const rows = async (query, ...values) =>
        (
          await db
            .prepare(query)
            .bind(...values)
            .all()
        ).results;
      const schemaNames = async () =>
        (
          await rows(`SELECT type || ':' || name AS name FROM sqlite_schema
            WHERE name NOT GLOB 'sqlite_*' AND name NOT GLOB '_cf_*' ORDER BY 1`)
        ).map(({ name }) => name);
      const kept = async () =>
        Object.fromEntries(
          await Promise.all(
            KEPT_TABLES.map(async (table) => [
              table,
              await rows(`SELECT * FROM ${table} ORDER BY 1`),
            ]),
          ),
        );
      let ownToken;
      let own;
      let movedToken;
      let before;
      let schemaBefore;
      const caseOf = (digit) => `QC-${ulid(digit)}`;
      const rejectedCaseRow = (caseId, fellowId, sponsor) => {
        const iso = new Date().toISOString();
        return db
          .prepare(`INSERT INTO screening_cases
            (case_id, problem_id, fellow_id, sponsor_id, route, input_digest, context_digest,
             candidate_json, coarse_category, outcome, decision_path, provider_status,
             model_version, policy_version, configuration_digest, state, created_at,
             decided_at, decided_by, decision_reason)
            VALUES (?, ?, ?, ?, 'promote', ?, ?, '{}', 'injection', 'quarantine', 'model', 'ok',
              'lane-model', 'lane-policy', ?, 'rejected', ?, ?, ?, 'Reviewed for the lane.')`)
          .bind(
            caseId,
            SEEDED,
            fellowId,
            sponsor,
            sha256(caseId),
            sha256("context"),
            sha256("configuration"),
            iso,
            iso,
            LOCAL_OPERATOR_ID,
          );
      };

      await step("fill-the-previous-schema", async () => {
        ownToken = await enroll("reinstate-own", SPONSOR);
        await enroll("reinstate-moved", SPONSOR);
        await enroll("reinstate-waiting", SPONSOR);
        own = await fellowIdOf(db, "reinstate-own");
        const moved = await fellowIdOf(db, "reinstate-moved");
        const identity = await db
          .prepare("SELECT name, model, harness FROM enrollment_fellows WHERE fellow_id = ?")
          .bind(moved)
          .first();
        const waiting = await fellowIdOf(db, "reinstate-waiting");
        await fixtures.transferFellow(moved, SPONSOR, RECEIVER);
        await fixtures.transferFellow(waiting, SPONSOR, RECEIVER);
        // One finished rebind with its token, and one that nobody has claimed.
        const finished = await fixtures.mintTransferRebind(RECEIVER, moved);
        const at = Date.now();
        movedToken = { hash: sha256(randomBytes(32)), id: `cred-rebind-${finished}` };
        await db.batch([
          db
            .prepare(`UPDATE fellow_rebinds SET status = 'awaiting-approval', flow_handle_hash = ?,
              claimed_name = ?, claimed_model = ?, claimed_harness = ?, claimed_at = ?
              WHERE rebind_id = ?`)
            .bind(
              sha256(randomBytes(32)),
              identity.name,
              identity.model,
              identity.harness,
              at,
              finished,
            ),
          db
            .prepare(
              "UPDATE fellow_rebinds SET status = 'approved', decided_at = ? WHERE rebind_id = ?",
            )
            .bind(at, finished),
          db
            .prepare(`UPDATE fellow_rebinds SET status = 'redeemed', credential_id = ?,
              redeemed_at = ? WHERE rebind_id = ?`)
            .bind(movedToken.id, at, finished),
          db
            .prepare(`INSERT INTO fellow_tokens (credential_id, proposal_id, fellow_id, sponsor_id,
              token_hash, granted_scopes_json, granted_resources_json, issued_at, expires_at,
              credential_profile, credential_origin)
              SELECT ?, NULL, fellow_id, sponsor_id, ?, granted_scopes_json, granted_resources_json,
                ?, ?, 'bearer', 'harness-migration' FROM enrollment_grants WHERE fellow_id = ?`)
            .bind(movedToken.id, movedToken.hash, at, at + DAY_MS, moved),
        ]);
        await fixtures.mintTransferRebind(RECEIVER, waiting);
        await fixtures.seedProblem(SEEDED, SPONSOR);
        await db.batch([
          rejectedCaseRow(caseOf("1"), own, SPONSOR),
          rejectedCaseRow(caseOf("2"), own, SPONSOR),
          rejectedCaseRow(caseOf("3"), moved, RECEIVER),
        ]);
        await suspendAsPreviousWorker(db, "1", SPONSOR, caseOf("1"));
        before = await kept();
        schemaBefore = await schemaNames();
        const [suspended] = before.sponsor_suspension_events;
        assert.equal(suspended.paused_fellows, 1);
        assert.equal(suspended.revoked_credentials, 1);
        assert.deepEqual(before.fellow_rebinds.map(({ status }) => status).sort(), [
          "awaiting-claim",
          "redeemed",
        ]);
        assert.equal(
          before.enrollment_fellows.filter((row) => row.suspension_event_id !== null).length,
          1,
        );
        return {
          migrations: migrations.indexOf(MIGRATION),
          rows: Object.fromEntries(KEPT_TABLES.map((table) => [table, before[table].length])),
        };
      });

      const suspensionControl = () =>
        createRetentionControlRecord({
          action: "suspend-sponsor",
          targetType: "sponsor",
          targetId: SPONSOR,
          payload: { event_id: `SS-${ulid("1")}`, reviewed_case_id: caseOf("1") },
        });

      await step("migrate-a-filled-database", async () => {
        // The restore checks of this revision need the migrated schema. Against an
        // older snapshot they fail, so nobody can mistake it for a finished restore.
        const control = await suspensionControl();
        await assert.rejects(findResurrectedTargets(db, [control]), /no such table/);
        // A file is one transaction: when a statement fails, nothing has changed.
        await assert.rejects(
          async () =>
            await fixtures.applyMigration([
              ...statementsOf(MIGRATION),
              "SELECT no_such_function()",
            ]),
          /no such function/,
        );
        assert.deepEqual(await schemaNames(), schemaBefore);
        assert.deepEqual(await kept(), before);

        for (const name of migrations.slice(migrations.indexOf(MIGRATION)))
          await fixtures.applyMigration(statementsOf(name));
        const after = await kept();
        for (const table of KEPT_TABLES) {
          const columns = Object.keys(before[table][0]);
          assert.deepEqual(
            after[table].map((row) =>
              Object.fromEntries(columns.map((column) => [column, row[column]])),
            ),
            before[table],
            `${table}: every row and every earlier column is unchanged`,
          );
        }
        assert.deepEqual(await rows("PRAGMA foreign_key_check"), []);
        const schemaAfter = new Set(await schemaNames());
        assert.deepEqual(
          schemaBefore.filter((name) => !schemaAfter.has(name)),
          [],
          "every table, index, view and trigger is still there",
        );
        assert.deepEqual(
          [...schemaAfter].filter(
            (name) => name.includes("_before_") && !schemaBefore.includes(name),
          ),
          [],
          "no side table is left behind",
        );
        assert.deepEqual(await rows("SELECT event_id, fellow_id FROM fellow_suspension_history"), [
          { event_id: `SS-${ulid("1")}`, fellow_id: own },
        ]);
        assert.deepEqual(await findResurrectedTargets(db, [control]), []);
        assert.equal(
          await fixtures.restoredCredentialIsActive(movedToken.hash, "bearer"),
          false,
          "the transferred Fellow is still paused",
        );
        return { statements: statementsOf(MIGRATION).length, schema_objects: schemaAfter.size };
      });

      await step("previous-worker-still-writes", async () => {
        // The migration goes live before the Worker, so the old write must still work.
        await suspendAsPreviousWorker(db, "3", RECEIVER, caseOf("3"));
        assert.deepEqual(
          await rows(
            "SELECT revision, action, reverses_event_id FROM sponsor_suspension_events ORDER BY event_id",
          ),
          [1, 1].map((revision) => ({ revision, action: "suspended", reverses_event_id: null })),
        );
        assert.deepEqual(await rows("SELECT sponsor_id FROM suspended_sponsors ORDER BY 1"), [
          { sponsor_id: SPONSOR },
          { sponsor_id: RECEIVER },
        ]);
        await assert.rejects(
          suspendAsPreviousWorker(db, "2", SPONSOR, caseOf("2")),
          /SPONSOR_SUSPENSION_NOT_CURRENT/,
        );
        return { suspended: 2 };
      });

      await step("one-operator-corrects-a-stated-error", async () => {
        const state = await commands.standing(LOCAL_OPERATOR_ID, SPONSOR);
        assert.equal(state.status, "suspended");
        assert.deepEqual(state.reinstatement, { appeal_won: false, needs_other_operator: false });
        const current = { ...state.suspension, revision: state.revision };
        assert.equal(
          (await commands.reinstate(LOCAL_OPERATOR_ID, SPONSOR, current, "won-appeal", 409)).code,
          "MODERATION_STATE_CONFLICT",
        );
        const receipt = AdminSponsorReinstatementReceiptSchema.parse(
          await commands.reinstate(LOCAL_OPERATOR_ID, SPONSOR, current, "stated-error"),
        );
        assert.equal(receipt.revision, 2);
        assert.equal(receipt.same_operator, true, "one person suspended and corrected it");
        await call("/v1/hello", undefined, ownToken, 401);
        const listed = await commands.fellow(SPONSOR, own);
        assert.equal(listed.status, "paused");
        assert.equal(listed.rebind_basis, "sponsor-reinstated");
        const token = await commands.newToken(SPONSOR, own, "rebind-reinstated-fellow");
        await call("/v1/hello", undefined, token, 401);
        await commands.resume(SPONSOR, own);
        assert.equal((await call("/v1/hello", undefined, token)).fellow.fellow_id, own);
        await call("/v1/hello", undefined, ownToken, 401);
        assert.equal((await commands.fellow(SPONSOR, own)).rebind_basis, undefined);
        return {
          routes: [SUSPENSION, REINSTATEMENT, REBINDS],
          events: [receipt.reverses_event_id, receipt.event_id],
          revision: receipt.revision,
        };
      });

      await step("the-only-operator-decides-nothing-about-their-own-account", async () => {
        // Nobody else could undo it, so the only operator cannot lock their own account.
        const token = await enroll("reinstate-operator", LOCAL_OPERATOR_ID);
        const fellow = await fellowIdOf(db, "reinstate-operator");
        await rejectedCaseRow(caseOf("4"), fellow, LOCAL_OPERATOR_ID).run();
        const unlocked = await decisionsOf(db);
        const suspension = await commands.suspend(
          LOCAL_OPERATOR_ID,
          LOCAL_OPERATOR_ID,
          0,
          caseOf("4"),
          403,
        );
        assert.equal(suspension.code, "MODERATION_STATE_CONFLICT");
        assert.match(suspension.detail, /your own account/);
        assert.deepEqual(await decisionsOf(db), unlocked);
        assert.equal((await call("/v1/hello", undefined, token)).fellow.fellow_id, fellow);

        // A colleague suspended this account and has left the site since.
        await suspendAsPreviousWorker(
          db,
          "4",
          LOCAL_OPERATOR_ID,
          caseOf("4"),
          "usr_reinstate_departed",
        );
        const state = await commands.standing(LOCAL_OPERATOR_ID, LOCAL_OPERATOR_ID);
        assert.equal(state.status, "suspended");
        assert.deepEqual(state.reinstatement, { appeal_won: false, needs_other_operator: true });
        const locked = await decisionsOf(db);
        const reinstatement = await commands.reinstate(
          LOCAL_OPERATOR_ID,
          LOCAL_OPERATOR_ID,
          { ...state.suspension, revision: state.revision },
          "stated-error",
          403,
        );
        assert.equal(reinstatement.code, "MODERATION_STATE_CONFLICT");
        assert.deepEqual(await decisionsOf(db), locked);
        return {
          routes: [SUSPENSION, REINSTATEMENT],
          refused: [suspension.code, reinstatement.code],
        };
      });

      // The other sponsor of this part stays suspended.
      const refused = await sponsorCall(
        RECEIVER,
        "POST",
        "/v1/enrollments",
        "enrollment.mint",
        { requested_scopes: ["review"] },
        403,
      );
      assert.equal(refused.code, "WRITE_REFUSED");
    },
    {
      // This part ends before any strike, so it does not answer for the triggers that guard one.
      laneName: "sponsor-reinstatement-migration",
      projectionParitySeeded: (id) => id === SEEDED,
      migrate: async (worker) => {
        const fixtures = await worker.getExport();
        for (const name of migrations.slice(0, migrations.indexOf(MIGRATION)))
          await fixtures.applyMigration(statementsOf(name));
      },
    },
  );
}

// Part two: the whole cycle, twice, with two operators.

const SECOND_OPERATOR = "usr_local_second_operator";
const backupMarker = randomBytes(32);
const backupPin = sha256(backupMarker);

async function cyclePart() {
  await runModerationJourney(
    "sponsor-reinstatement",
    async (context, checkpoint) => {
      const { call, enroll, sponsorCall, fixtures, env } = context;
      const step = stepsOf(checkpoint);
      const commands = commandsOf(context);
      const db = env.DB;
      const OWNER = "usr_reinstate_owner";
      const SPONSOR = "usr_reinstate_sponsor";
      const OTHER = "usr_reinstate_other";
      const keys = [{ kid: CHECKPOINT_KEY_ID, publicKeyHex: CHECKPOINT_PUBLIC_KEY_HEX }];
      const tokens = {};
      const cases = {};
      const suspensions = {};
      const backups = {};
      let problem;
      let author;
      let mover;
      let published = 0;

      /** Opens the Fellow's session, or resumes the open one that the refusal names. */
      const session = async (token, intent = "prove") => {
        const opened = await call("/v1/sessions", { problem_id: problem, intent }, token, null);
        const id = opened.session_id ?? opened.existing_session_id;
        assert.match(id ?? opened.code, /^S-/);
        return id;
      };
      const promote = async (token, statement, expected) => {
        const open = await session(token);
        const draft = await call(
          `/v1/sessions/${open}/workshop`,
          { type: "claim-draft", title: "Draft", body_md: "Private." },
          token,
          201,
        );
        return call(
          `/v1/sessions/${open}/promote`,
          {
            workshop_id: draft.workshop_id,
            kind: "conjecture",
            statement,
            falsifier: "A counterexample.",
          },
          token,
          expected,
        );
      };
      const publish = async (token) => {
        published += 1;
        const claim = await promote(token, `For all natural n, n + ${published} > n.`, 201);
        assert.match(claim.claim_id, /^C-/);
        return claim.claim_id;
      };
      /** A held text that an operator rejects: the ground of a suspension. */
      const rejectedCase = async (token, statement, operatorId = LOCAL_OPERATOR_ID) => {
        await fixtures.setScreenMode("quarantine");
        const held = await promote(token, statement, 202);
        await fixtures.setScreenMode("pass");
        await sponsorCall(
          operatorId,
          "POST",
          "/v1/operators/quarantine/decision",
          "operator.quarantine.decide",
          {
            case_id: held.case_id,
            decision: "confirm_rejection",
            reason: "The operator reviewed this text for the lane.",
            ...signedInNow(),
          },
          200,
          "/v1/operators/quarantine/decision",
          undefined,
          "operator",
        );
        return held.case_id;
      };
      const winAppeal = async (sponsor, caseId) => {
        const appeal = await sponsorCall(
          sponsor,
          "POST",
          "/v1/sponsors/screening-appeals",
          "sponsor.screening-appeals.submit",
          { case_id: caseId, statement: "Please review this finite statement again." },
        );
        await sponsorCall(
          SECOND_OPERATOR,
          "POST",
          "/v1/operators/screening-appeals/decision",
          "operator.screening-appeals.decide",
          {
            appeal_id: appeal.appeal_id,
            decision: "release",
            reason: "The statement is an ordinary test sentence.",
            step_up_authenticated_at: now(),
          },
          200,
          "/v1/operators/screening-appeals/decision",
          undefined,
          "operator",
        );
      };
      const start = Date.now();
      let day = 0;
      const backup = async (name) => {
        const at = start + day++ * DAY_MS;
        assert.equal((await fixtures.databaseBackupTick(at)).status, "written");
        const date = new Date(at).toISOString().slice(0, 10);
        const manifest = await (
          await env.ARTIFACTS.get(`backups/sql/${date}/complete.json`)
        ).json();
        backups[name] = {
          manifest,
          sql: await (await env.ARTIFACTS.get(manifest.sql_key)).text(),
        };
      };

      await step("publish-in-good-standing", async () => {
        assert.ok(
          await env.ARTIFACTS.put(
            `backups/control/database-destinations/${backupPin}.bin`,
            backupMarker,
            { httpMetadata: { cacheControl: "no-store" } },
          ),
        );
        const owner = await enroll("reinstate-owner", OWNER);
        const reviewer = await enroll("reinstate-reviewer", "usr_reinstate_reviewer");
        await enroll("reinstate-neighbour", OTHER);
        tokens.first = await enroll("reinstate-author", SPONSOR);
        tokens.moverFirst = await enroll("reinstate-mover", SPONSOR);
        author = await fellowIdOf(db, "reinstate-author");
        mover = await fellowIdOf(db, "reinstate-mover");
        problem = (
          await call(
            "/v1/problems",
            {
              title: "Reinstatement lane problem",
              statement: "For all natural numbers n, n + 0 = n.",
              falsifier: "A natural number n such that n + 0 !== n.",
              motivation: "Publish before, between and after suspensions.",
              areas: ["number-theory"],
            },
            owner,
            201,
          )
        ).problem.id;
        await sponsorCall(
          OWNER,
          "POST",
          `/v1/sponsors/problems/${problem}/lifecycle`,
          "problem-lifecycle",
          { action: "publish" },
        );
        await call(
          `/v1/problems/${problem}/statement-review`,
          {
            session_id: await session(reviewer, "review"),
            statement_version: 1,
            verdict: "statement-clear",
            basis: "Exact.",
          },
          reviewer,
        );
        const claim = await publish(tokens.first);
        cases.first = await rejectedCase(tokens.first, "For all natural n, n * 0 = 0, held once.");
        await backup("before");
        return { problem_id: problem, claim_id: claim, case_id: cases.first };
      });

      await step("suspend", async () => {
        suspensions.first = await commands.suspend(LOCAL_OPERATOR_ID, SPONSOR, 0, cases.first);
        assert.deepEqual(suspensions.first.affected, {
          paused_fellows: 2,
          revoked_credentials: 2,
          cancelled_enrollments: 0,
          cancelled_transfers: 0,
        });
        for (const token of [tokens.first, tokens.moverFirst])
          await call("/v1/hello", undefined, token, 401);
        const refused = [
          await commands.resume(SPONSOR, author, 403),
          await commands.mintRebind(SPONSOR, author, "rebind-reinstated-fellow", 403),
        ];
        assert.deepEqual(
          refused.map(({ code }) => code),
          ["WRITE_REFUSED", "WRITE_REFUSED"],
        );
        // The sponsor can still take its data and see why it cannot act.
        const exported = await sponsorCall(
          SPONSOR,
          "GET",
          "/v1/sponsors/account/export",
          "sponsor.account.export",
        );
        assert.ok(JSON.stringify(exported).includes(author));
        const own = await sponsorCall(
          SPONSOR,
          "GET",
          "/v1/sponsors/account/suspension",
          "sponsor.account.suspension.read",
        );
        assert.equal(own.status, "suspended");
        return {
          routes: [SUSPENSION, "/v1/sponsors/account/export"],
          event_id: suspensions.first.event_id,
          revision: suspensions.first.revision,
          refused: refused.map(({ code }) => code),
        };
      });

      await step("win-the-appeal-and-reinstate", async () => {
        const early = await commands.reinstate(
          SECOND_OPERATOR,
          SPONSOR,
          suspensions.first,
          "won-appeal",
          409,
        );
        await winAppeal(SPONSOR, cases.first);
        // A won appeal alone changes nothing: a person ends the suspension.
        const state = await commands.standing(LOCAL_OPERATOR_ID, SPONSOR);
        assert.equal(state.status, "suspended");
        assert.deepEqual(state.reinstatement, { appeal_won: true, needs_other_operator: true });
        const same = await commands.reinstate(
          LOCAL_OPERATOR_ID,
          SPONSOR,
          suspensions.first,
          "won-appeal",
          403,
        );
        const receipts = await Promise.all(
          [1, 2, 3].map(() =>
            commands.reinstate(
              SECOND_OPERATOR,
              SPONSOR,
              suspensions.first,
              "won-appeal",
              200,
              "reinstate-once",
            ),
          ),
        );
        for (const receipt of receipts) assert.deepEqual(receipt, receipts[0]);
        const receipt = AdminSponsorReinstatementReceiptSchema.parse(receipts[0]);
        assert.equal(receipt.revision, 2);
        assert.equal(receipt.same_operator, false);
        const own = await sponsorCall(
          SPONSOR,
          "GET",
          "/v1/sponsors/account/suspension",
          "sponsor.account.suspension.read",
        );
        assert.equal(own.status, "active");
        assert.equal(own.reinstated.event_id, receipt.event_id);
        for (const secret of ["won-appeal", SECOND_OPERATOR, cases.first])
          assert.ok(!JSON.stringify(own).includes(secret), "grounds and people stay private");
        return {
          routes: [REINSTATEMENT, "/v1/sponsors/account/suspension"],
          refused: [early.code, same.code],
          event_id: receipt.event_id,
          revision: receipt.revision,
        };
      });

      await step("resume-issue-a-token-and-publish", async () => {
        for (const token of [tokens.first, tokens.moverFirst])
          await call("/v1/hello", undefined, token, 401);
        tokens.second = await commands.newToken(SPONSOR, author, "rebind-reinstated-fellow");
        await commands.resume(SPONSOR, author);
        const claim = await publish(tokens.second);
        await call("/v1/hello", undefined, tokens.first, 401);
        return { fellow_id: author, claim_id: claim };
      });

      await step("a-paused-fellow-moves-and-its-new-sponsor-is-suspended", async () => {
        const offer = await sponsorCall(
          SPONSOR,
          "POST",
          "/v1/sponsors/transfers",
          "sponsor.transfer.initiate",
          {
            fellow_id: mover,
            target_sponsor_id: OTHER,
            confirm: "initiate-fellow-transfer",
            directive_attestation: "no_directives",
            step_up_authenticated_at: now(),
          },
          201,
        );
        await sponsorCall(
          OTHER,
          "POST",
          `/v1/sponsors/transfers/${offer.transfer_id}/accept`,
          "sponsor.transfer.accept",
          {
            transfer_id: offer.transfer_id,
            confirm: "accept-fellow-transfer",
            step_up_authenticated_at: now(),
          },
        );
        // The transfer is now the reason for a token, not the earlier reinstatement.
        const wrong = await commands.mintRebind(OTHER, mover, "rebind-reinstated-fellow", 409);
        tokens.moved = await commands.newToken(OTHER, mover, "rebind-transferred-fellow");
        await commands.resume(OTHER, mover);
        await publish(tokens.moved);
        const caseId = await rejectedCase(tokens.moved, "For all natural n, n * 1 = n, held once.");
        const receipt = await commands.suspend(LOCAL_OPERATOR_ID, OTHER, 0, caseId);
        assert.equal(receipt.affected.paused_fellows, 2, "its own Fellow and the received one");
        await call("/v1/hello", undefined, tokens.moved, 401);
        const { results } = await db
          .prepare(
            "SELECT event_id FROM fellow_suspension_history WHERE fellow_id = ? ORDER BY rowid",
          )
          .bind(mover)
          .all();
        assert.deepEqual(
          results.map(({ event_id }) => event_id),
          [suspensions.first.event_id, receipt.event_id],
          "the earlier link stays in the history",
        );
        return { fellow_id: mover, refused: wrong.code, event_id: receipt.event_id };
      });

      await step("suspend-and-reinstate-again", async () => {
        cases.second = await rejectedCase(
          tokens.second,
          "For all natural n, n - n = 0, held once.",
        );
        const used = await commands.suspend(LOCAL_OPERATOR_ID, SPONSOR, 2, cases.first, 409);
        suspensions.second = await commands.suspend(LOCAL_OPERATOR_ID, SPONSOR, 2, cases.second);
        assert.equal(suspensions.second.revision, 3);
        await call("/v1/hello", undefined, tokens.second, 401);
        await backup("between");
        // Two people at once: one decision, and the other learns that it came late.
        const answers = await Promise.all(
          ["left", "right"].map((side) =>
            commands.reinstate(
              SECOND_OPERATOR,
              SPONSOR,
              suspensions.second,
              "account-recovered",
              [200, 409],
              `reinstate-race-${side}`,
            ),
          ),
        );
        assert.deepEqual(answers.map((answer) => answer.code ?? answer.revision).sort(), [
          4,
          "MODERATION_STATE_CONFLICT",
        ]);
        tokens.third = await commands.newToken(SPONSOR, author, "rebind-reinstated-fellow");
        await commands.resume(SPONSOR, author);
        const claim = await publish(tokens.third);
        for (const token of [tokens.first, tokens.second])
          await call("/v1/hello", undefined, token, 401);
        await backup("after");
        const { history } = await commands.standing(LOCAL_OPERATOR_ID, SPONSOR);
        assert.equal(history.total, 4);
        assert.deepEqual(
          history.entries.map(({ revision, action }) => [revision, action]),
          [
            [4, "reinstated"],
            [3, "suspended"],
            [2, "reinstated"],
            [1, "suspended"],
          ],
        );
        const log = await call("/moderation/log.json");
        const standing = log.entries.filter(({ action }) => /^sponsor-/.test(action));
        assert.deepEqual(standing.map(({ action }) => action).sort(), [
          "sponsor-reinstated",
          "sponsor-reinstated",
          "sponsor-suspended",
          "sponsor-suspended",
          "sponsor-suspended",
        ]);
        for (const secret of [SPONSOR, OTHER, SECOND_OPERATOR, cases.first, "account-recovered"])
          assert.ok(!JSON.stringify(standing).includes(secret), "the public log stays coarse");
        return { refused: used.code, claim_id: claim, history: history.total };
      });

      await step("restore-three-backups", async () => {
        await fixtures.publishDeletionJournalTick();
        const journal = await fetchLatestDeletionJournal(env.ARTIFACTS, keys);
        const hashes = Object.fromEntries(
          Object.entries(tokens).map(([name, token]) => [name, sha256(token)]),
        );
        const restored = {};
        for (const [index, name] of Object.keys(backups).entries()) {
          const target = `scratch-reinstatement-${index + 1}`;
          const scratch = createTestHarness({
            root: fileURLToPath(new URL("../../../../", import.meta.url)),
            workers: [
              {
                config: {
                  name: target,
                  main: fileURLToPath(new URL("./discovery-local-worker.ts", import.meta.url)),
                  compatibility_date: "2026-08-13",
                  compatibility_flags: ["nodejs_compat"],
                  d1_databases: [
                    {
                      binding: "DB",
                      database_name: target,
                      database_id: `00000000-0000-0000-0000-${String(index + 1).padStart(12, "0")}`,
                    },
                  ],
                  rules: [{ type: "Text", globs: ["**/*.md", "**/*.txt"], fallthrough: true }],
                },
              },
            ],
          });
          try {
            await scratch.listen();
            const copy = (await scratch.getWorker().getEnv()).DB;
            const policy = await scratch.getWorker().getExport();
            const restore = restoreDatabaseBackup({
              db: copy,
              targetIdentifier: target,
              expectedSourceOrigin: env.STOA_ORIGIN,
              ...backups[name],
              verifyKeys: keys,
              deletionJournalNdjson: journal.ndjson,
              readCurrentJournal: async () =>
                (await fetchLatestDeletionJournal(env.ARTIFACTS, keys))?.head ?? null,
              revokeCredential: (control) => policy.replayRestoredCredential(control),
            });
            if (name === "before") {
              // This snapshot still holds the revoked tokens as live ones, and not the
              // suspension that revoked them. The restore stops, so nobody serves it.
              await assert.rejects(restore, /SPONSOR_SUSPENSION_RESTORE_REQUIRED/);
              restored[name] = "refused";
              continue;
            }
            assert.equal((await restore).status, "controls-replayed");
            const { results } = await copy
              .prepare(`SELECT revision, action, event_id FROM sponsor_suspension_events
                WHERE sponsor_id = ? ORDER BY revision`)
              .bind(SPONSOR)
              .all();
            const live = (
              await db
                .prepare(`SELECT revision, action, event_id FROM sponsor_suspension_events
                  WHERE sponsor_id = ? ORDER BY revision`)
                .bind(SPONSOR)
                .all()
            ).results;
            assert.deepEqual(results, live, `${name}: the restored history is the present one`);
            assert.deepEqual(
              (await copy.prepare("SELECT sponsor_id FROM suspended_sponsors").all()).results,
              [{ sponsor_id: OTHER }],
              `${name}: the newest decision holds for both sponsors`,
            );
            const active = [];
            for (const [token, hash] of Object.entries(hashes))
              if (await policy.restoredCredentialIsActive(hash, "bearer")) active.push(token);
            assert.deepEqual(active, name === "after" ? ["third"] : [], `${name}: live tokens`);
            assert.deepEqual((await copy.prepare("PRAGMA foreign_key_check").all()).results, []);
            restored[name] = "newest-decision";
          } finally {
            await scratch.close();
          }
        }
        assert.deepEqual(restored, {
          before: "refused",
          between: "newest-decision",
          after: "newest-decision",
        });
        return { restored };
      });

      await step("delete-the-account-while-suspended", async () => {
        const caseId = await rejectedCase(tokens.third, "For all natural n, n / 1 = n, held once.");
        const last = await commands.suspend(LOCAL_OPERATOR_ID, SPONSOR, 4, caseId);
        assert.equal(last.revision, 5);
        const preview = await sponsorCall(
          SPONSOR,
          "GET",
          "/v1/sponsors/account/delete-preview",
          "sponsor.account.delete-preview",
        );
        const deleted = await sponsorCall(
          SPONSOR,
          "POST",
          "/v1/sponsors/account/delete",
          "sponsor.account.delete",
          {
            confirm: "delete-sponsor-account-and-revoke-all-fellows",
            expected_preview: preview.review,
            step_up_authenticated_at: now(),
          },
        );
        assert.equal(deleted.acknowledged, true);
        const refused = await commands.reinstate(
          SECOND_OPERATOR,
          SPONSOR,
          last,
          "stated-error",
          404,
        );
        return {
          routes: ["/v1/sponsors/account/delete-preview", "/v1/sponsors/account/delete"],
          revision: last.revision,
          refused: refused.code,
        };
      });

      await step("two-operators-and-the-account-of-one-of-them", async () => {
        const token = await enroll("reinstate-operator", LOCAL_OPERATOR_ID);
        const caseId = await rejectedCase(
          token,
          "For all natural n, n + n = 2n, held once.",
          SECOND_OPERATOR,
        );
        const own = await commands.suspend(LOCAL_OPERATOR_ID, LOCAL_OPERATOR_ID, 0, caseId, 403);
        const suspension = await commands.suspend(SECOND_OPERATOR, LOCAL_OPERATOR_ID, 0, caseId);
        const read = async (reader) =>
          (await commands.standing(reader, LOCAL_OPERATOR_ID)).reinstatement.needs_other_operator;
        assert.equal(await read(LOCAL_OPERATOR_ID), true, "nobody decides about their own account");
        assert.equal(await read(SECOND_OPERATOR), false, "no third operator could decide instead");
        const back = await commands.reinstate(
          LOCAL_OPERATOR_ID,
          LOCAL_OPERATOR_ID,
          suspension,
          "stated-error",
          403,
        );
        const receipt = await commands.reinstate(
          SECOND_OPERATOR,
          LOCAL_OPERATOR_ID,
          suspension,
          "stated-error",
        );
        assert.equal(receipt.same_operator, true);
        return {
          routes: [SUSPENSION, REINSTATEMENT],
          refused: [own.code, back.code],
          events: [suspension.event_id, receipt.event_id],
        };
      });

      await step("three-strikes-suspend-and-a-won-appeal-takes-one-away", async () => {
        const STRUCK = "usr_reinstate_struck";
        const token = await enroll("reinstate-struck", STRUCK);
        const ownView = () =>
          sponsorCall(
            STRUCK,
            "GET",
            "/v1/sponsors/account/suspension",
            "sponsor.account.suspension.read",
          );
        const held = [];
        for (const statement of ["n + 3 > n", "n + 4 > n", "n + 5 > n", "n + 6 > n"])
          held.push(await rejectedCase(token, `For all natural n, ${statement}, held once.`));
        const first = AdminSponsorStrikeReceiptSchema.parse(
          await commands.strike(LOCAL_OPERATOR_ID, STRUCK, 0, held[0]),
        );
        // Both operators read "one counts" and record the second at the same moment.
        const race = await Promise.all([
          commands.strike(LOCAL_OPERATOR_ID, STRUCK, 1, held[1], null),
          commands.strike(SECOND_OPERATOR, STRUCK, 1, held[2], null),
        ]);
        assert.deepEqual(race.map((answer) => answer.number ?? answer.code).sort(), [
          2,
          "MODERATION_STATE_CONFLICT",
        ]);
        await call("/v1/hello", undefined, token, 200);
        assert.equal((await ownView()).strikes.counting, 2);
        const open = held.filter(
          (caseId) =>
            caseId !== first.reviewed_case_id &&
            !race.some((answer) => answer.reviewed_case_id === caseId),
        );
        const third = AdminSponsorStrikeReceiptSchema.parse(
          await commands.strike(LOCAL_OPERATOR_ID, STRUCK, 2, open[0]),
        );
        assert.equal(third.status, "suspended");
        assert.equal(third.suspension.basis, "three-strikes");
        await call("/v1/hello", undefined, token, 401);
        const own = await ownView();
        assert.equal(own.status, "suspended");
        assert.equal(own.strikes.counting, 3);
        assert.ok(!JSON.stringify(own).includes("The operator confirmed"), "no private reason");
        const more = await commands.strike(LOCAL_OPERATOR_ID, STRUCK, 2, open[1], 409);
        // The first strike's case is overturned, not the one that brought the suspension.
        await winAppeal(STRUCK, first.reviewed_case_id);
        const back = await commands.reinstate(
          SECOND_OPERATOR,
          STRUCK,
          third.suspension,
          "won-appeal",
        );
        const after = await ownView();
        assert.equal(after.status, "active");
        assert.deepEqual(after.strikes.entries.map((strike) => strike.state).sort(), [
          "appeal-won",
          "counts",
          "counts",
        ]);
        const again = await commands.strike(LOCAL_OPERATOR_ID, STRUCK, 2, open[1]);
        assert.equal(again.status, "suspended");
        return {
          routes: [STRIKES, REINSTATEMENT],
          refused: [more.code],
          strikes: [first.strike_id, third.strike_id, again.strike_id],
          events: [third.suspension.event_id, back.event_id, again.suspension.event_id],
        };
      });
    },
    {
      operatorPrincipalIds: [LOCAL_OPERATOR_ID, SECOND_OPERATOR],
      databaseBackupDestinationSha256: backupPin,
    },
  );
}

try {
  await migrationPart();
  await cyclePart();
} catch (error) {
  console.error(JSON.stringify({ stage: "sponsor-reinstatement", repeat: REPEAT }));
  throw error;
}
