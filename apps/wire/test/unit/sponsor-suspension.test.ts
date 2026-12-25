import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import type { D1Database } from "@cloudflare/workers-types";
import { mintServiceEnvelope, serviceEnvelopeHeaders } from "../../../web/lib/service-envelope.ts";
import { createApp } from "../../src/app.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import {
  EnrollmentService,
  enrollmentReplayProtectorFromBase64Url,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { checkpointSigningKey } from "../../src/krater/checkpoint-signing.ts";
import {
  applyDeletionJournal,
  parseAndVerifyDeletionJournal,
  readDeletionJournalRecords,
  serializeDeletionJournal,
} from "../../src/krater/retention.ts";
import {
  decideScreeningAppeal,
  submitScreeningAppeal,
} from "../../src/moderation/appeals-store.ts";
import {
  readSponsorSuspension,
  readSponsorSuspensionStatus,
  reinstateSponsor,
  sponsorMutationRefusal,
  strikeSponsor,
  suspendSponsor,
} from "../../src/moderation/sponsor-suspension.ts";
import { sponsorSuspensionHttp } from "../../src/moderation/sponsor-suspension-http.ts";
import { decideScreeningCase } from "../../src/moderation/store.ts";

const SPONSOR = "usr_suspension_test";
const OTHER = "usr_suspension_other";
const OPERATOR = "usr_operator_test";
const SECOND = "usr_operator_second";
const ONE_OPERATOR = new Set([OPERATOR]);
const TWO_OPERATORS = new Set([OPERATOR, SECOND]);
const CASE = `QC-${"1".repeat(26)}`;
const LATER_CASE = `QC-${"2".repeat(26)}`;
type Value = string | number | null;

function d1(sql: Database): D1Database {
  function prepare(query: string) {
    let args: Value[] = [];
    const statement = {
      bind(...values: Value[]) {
        args = values;
        return statement;
      },
      async first() {
        return sql.query(query).get(...args);
      },
      async all() {
        return statement.execute();
      },
      async run() {
        return statement.execute();
      },
      execute() {
        // D1 includes AFTER-trigger writes in meta.changes, unlike SQLite's
        // changes(). Keep the fixture honest about cascade/revision effects.
        const before = (sql.query("SELECT total_changes() AS n").get() as { n: number }).n;
        const results = sql.query(query).all(...args);
        const after = (sql.query("SELECT total_changes() AS n").get() as { n: number }).n;
        return {
          success: true,
          results,
          meta: { changes: after - before },
        };
      },
    };
    return statement;
  }
  return {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      return sql.transaction(() => statements.map((s) => s.execute()))();
    },
  } as unknown as D1Database;
}

/** One case about a Fellow's text that an operator has rejected. */
async function rejectedCase(
  sql: Database,
  input: { caseId: string; fellowId: string; sponsorId: string; digest: string },
) {
  sql
    .query(`INSERT INTO screening_cases
    (case_id, problem_id, fellow_id, sponsor_id, route, input_digest, context_digest,
     candidate_json, coarse_category, outcome, decision_path, provider_status,
     model_version, policy_version, configuration_digest, state, created_at)
    VALUES (?, 'P-SUSPEND', ?, ?, 'promote', ?, ?, ?, 'injection', 'quarantine', 'model', 'ok',
      'fixture-model', 'fixture-policy', ?, 'pending', ?)`)
    .run(
      input.caseId,
      input.fellowId,
      input.sponsorId,
      input.digest.repeat(64),
      "b".repeat(64),
      JSON.stringify({ statement: "Private held fixture candidate" }),
      "c".repeat(64),
      new Date().toISOString(),
    );
  await decideScreeningCase(d1(sql), OPERATOR, {
    caseId: input.caseId,
    decision: "confirm_rejection",
    reason: "The operator reviewed the held fixture candidate.",
  });
}

// A SQL unit fixture, not an integration claim: all shipped migrations and
// legal enrollment commands execute on Bun SQLite. Workerd proof is separate.
async function fixture() {
  const sql = new Database(":memory:", { strict: true });
  const directory = new URL("../../../../db/migrations/", import.meta.url);
  for (const file of readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort())
    sql.exec(readFileSync(new URL(file, directory), "utf8"));
  const db = d1(sql);
  const service = new EnrollmentService({
    stoaOrigin: "https://a.asimposium.org",
    agoraOrigin: "https://asimposium.org",
    store: new D1EnrollmentStore(db),
    replayProtector: enrollmentReplayProtectorFromBase64Url(
      "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
    ),
  });
  const principal = { type: "sponsor" as const, sponsorId: SPONSOR };
  await service.bootstrapSponsor(principal);
  await service.bootstrapSponsor({ type: "sponsor", sponsorId: OTHER });
  const grant = await service.mint(principal, { requested_scopes: ["review", "promote"] });
  const claim = await service.claim({
    enrollment_id: grant.enrollmentId,
    secret: grant.secret,
    name: "suspension-fellow",
    model: "test/model",
    harness: "curl",
  });
  await service.decide(principal, grant.enrollmentId, {
    enrollment_id: grant.enrollmentId,
    decision: "approve",
    step_up_authenticated_at: Math.floor(Date.now() / 1000),
  });
  const tokenReply = await service.poll({ flow_handle: claim.flowHandle });
  if (!("token" in tokenReply)) throw new Error("fixture token was not issued");
  const token = tokenReply.token;
  const binding = await service.credentialBinding(token);
  if (binding === undefined) throw new Error("fixture credential was not live");
  const transfer = await service.initiateSponsorFellowTransfer(principal, {
    fellow_id: binding.fellowId,
    target_sponsor_id: OTHER,
    confirm: "initiate-fellow-transfer",
    step_up_authenticated_at: Math.floor(Date.now() / 1000),
  });
  const pending = await service.mint(principal, { requested_scopes: ["review"] });
  await service.claim({
    enrollment_id: pending.enrollmentId,
    secret: pending.secret,
    name: "pending-suspension",
    model: "test/model",
    harness: "curl",
  });
  const iso = new Date().toISOString();
  sql
    .query("INSERT INTO problems(id, created_at, updated_at) VALUES ('P-SUSPEND', ?, ?)")
    .run(iso, iso);
  await rejectedCase(sql, {
    caseId: CASE,
    fellowId: binding.fellowId,
    sponsorId: SPONSOR,
    digest: "a",
  });
  const command = {
    sponsor_id: SPONSOR,
    expected_revision: 0,
    reviewed_case_id: CASE,
    basis: "egregious-reviewed-case" as const,
    reason: "Explicit trained review of an egregious case.",
    step_up_authenticated_at: Math.floor(Date.now() / 1000),
  };
  return { sql, db, service, token, binding, command, transfer, pending, principal };
}

/** The sign-in is as old as the suspension. A second look at the clock could be
 * later than the time a test gives the command, and that is a sign-in from the future. */
function reinstatementOf(
  suspension: { event_id: string; revision: number; applied_at: string },
  basis: "won-appeal" | "stated-error" | "account-recovered" = "stated-error",
) {
  return {
    sponsor_id: SPONSOR,
    expected_revision: suspension.revision,
    suspension_event_id: suspension.event_id,
    basis,
    reason: "The suspension named the wrong sponsor.",
    step_up_authenticated_at: Math.floor(Date.parse(suspension.applied_at) / 1000),
  };
}

/** Another Fellow of the sponsor, enrolled the ordinary way with a live token. */
async function enrolled(f: Awaited<ReturnType<typeof fixture>>, name: string): Promise<string> {
  const link = await f.service.mint(f.principal, { requested_scopes: ["review"] });
  const claimed = await f.service.claim({
    enrollment_id: link.enrollmentId,
    secret: link.secret,
    name,
    model: "test/model",
    harness: "curl",
  });
  await f.service.decide(f.principal, link.enrollmentId, {
    enrollment_id: link.enrollmentId,
    decision: "approve",
    step_up_authenticated_at: Math.floor(Date.now() / 1000),
  });
  const issued = await f.service.poll({ flow_handle: claimed.flowHandle });
  if (!("token" in issued)) throw new Error("the second Fellow got no token");
  const live = await f.service.credentialBinding(issued.token);
  if (live === undefined) throw new Error("the second Fellow's token is not live");
  return live.fellowId;
}

/** The n-th rejected case of the sponsor's Fellow. The fixture has the first. */
async function strikeCase(f: Awaited<ReturnType<typeof fixture>>, n: number): Promise<string> {
  const caseId = `QC-${String(n).repeat(26)}`;
  if (n > 1)
    await rejectedCase(f.sql, {
      caseId,
      fellowId: f.binding.fellowId,
      sponsorId: SPONSOR,
      digest: String(n),
    });
  return caseId;
}

/** The time moves on by a second per decision, as a real operator's does. */
function strikesOf(f: Awaited<ReturnType<typeof fixture>>) {
  let clock = Date.now() + 1000;
  const command = (caseId: string, counting: number) => ({
    sponsor_id: SPONSOR,
    expected_strikes: counting,
    reviewed_case_id: caseId,
    reason: "The operator confirmed that this text broke the rules.",
    step_up_authenticated_at: Math.floor(clock / 1000),
  });
  return {
    command,
    tick: () => {
      clock += 1000;
      return clock;
    },
    strike: async (n: number, counting: number, operator = OPERATOR, key = `strike-${n}`) => {
      const caseId = await strikeCase(f, n);
      clock += 1000;
      return strikeSponsor(f.db, SPONSOR, operator, command(caseId, counting), key, clock);
    },
    list: async () =>
      (await readSponsorSuspension(f.db, SPONSOR, OPERATOR, ONE_OPERATOR, clock)).strikes,
  };
}

async function winAppeal(f: Awaited<ReturnType<typeof fixture>>, caseId: string) {
  const appeal = await submitScreeningAppeal(
    f.db,
    SPONSOR,
    { case_id: caseId, statement: "The held text states its scope and hides nothing." },
    `appeal-${caseId}`,
  );
  await decideScreeningAppeal(
    f.db,
    SECOND,
    {
      appeal_id: appeal.appeal_id,
      decision: "release",
      reason: "The text is ordinary mathematics and was misread.",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    },
    `decision-${caseId}`,
  );
}

describe("sponsor strikes", () => {
  test("two strikes leave the account alone, and the third suspends it with every consequence", async () => {
    const f = await fixture();
    try {
      const strikes = strikesOf(f);
      expect(await strikes.list()).toEqual({ limit: 3, counting: 0, total: 0, entries: [] });
      for (const n of [1, 2]) {
        expect(await strikes.strike(n, n - 1)).toMatchObject({
          number: n,
          status: "active",
          suspension: null,
        });
        expect(await f.service.credentialBinding(f.token)).toBeDefined();
      }
      const third = await strikes.strike(3, 2);
      expect(third).toMatchObject({
        number: 3,
        status: "suspended",
        suspension: {
          basis: "three-strikes",
          revision: 1,
          affected: {
            paused_fellows: 1,
            revoked_credentials: 1,
            cancelled_enrollments: 1,
            cancelled_transfers: 1,
          },
        },
      });
      expect(await f.service.credentialBinding(f.token)).toBeUndefined();
      expect(await readSponsorSuspensionStatus(f.db, SPONSOR)).toMatchObject({
        status: "suspended",
        strikes: { counting: 3, total: 3 },
      });
      // One decision, one audit entry: two strikes and one suspension.
      expect(
        f.sql
          .query(
            "SELECT action, COUNT(*) AS n FROM operator_audit WHERE target_id = ? GROUP BY action ORDER BY action",
          )
          .all(SPONSOR),
      ).toEqual([
        { action: "sponsor.strike", n: 2 },
        { action: "sponsor.suspended", n: 1 },
      ]);
      const journal = (await readDeletionJournalRecords(f.db)).filter(
        (record) => record.action === "suspend-sponsor",
      );
      expect(journal.map((record) => record.payload.event_id)).toEqual([
        third.suspension?.event_id,
      ]);
      // A suspended sponsor gets no further strike.
      await expect(strikes.strike(4, 2)).rejects.toThrow("CONFLICT");
    } finally {
      f.sql.close();
    }
  });

  test("two operators who both record the second strike end with one second strike", async () => {
    const f = await fixture();
    try {
      const strikes = strikesOf(f);
      await strikes.strike(1, 0);
      const [second, third] = [await strikeCase(f, 2), await strikeCase(f, 3)];
      const now = strikes.tick();
      const both = await Promise.allSettled([
        strikeSponsor(f.db, SPONSOR, OPERATOR, strikes.command(second, 1), "one", now),
        strikeSponsor(f.db, SPONSOR, SECOND, strikes.command(third, 1), "two", now),
      ]);
      expect(both.map((result) => result.status).sort()).toEqual(["fulfilled", "rejected"]);
      expect(await strikes.list()).toMatchObject({ counting: 2, total: 2 });
      expect((await readSponsorSuspensionStatus(f.db, SPONSOR)).status).toBe("active");
    } finally {
      f.sql.close();
    }
  });

  test("the same command and key give the same receipt, and one case is one strike", async () => {
    const f = await fixture();
    try {
      const strikes = strikesOf(f);
      const command = strikes.command(CASE, 0);
      const send = (input = command, key = "same") =>
        strikeSponsor(f.db, SPONSOR, OPERATOR, input, key, strikes.tick());
      const first = await send();
      expect(await send()).toEqual(first);
      await expect(send({ ...command, reason: "Another reason for it." })).rejects.toThrow(
        "REPLAY_CONFLICT",
      );
      await expect(send({ ...command, expected_strikes: 1 }, "again")).rejects.toThrow("CASE");
      expect(await strikes.list()).toMatchObject({ counting: 1, total: 1 });
      expect(() => f.sql.exec("DELETE FROM sponsor_strikes")).toThrow("SPONSOR_STRIKE_IMMUTABLE");
      expect(() => f.sql.exec("UPDATE sponsor_strikes SET number = 2")).toThrow(
        "SPONSOR_STRIKE_IMMUTABLE",
      );
    } finally {
      f.sql.close();
    }
  });

  test("a won appeal takes its own strike away and leaves the others", async () => {
    const f = await fixture();
    try {
      const strikes = strikesOf(f);
      for (const n of [1, 2]) await strikes.strike(n, n - 1);
      const third = await strikes.strike(3, 2);
      if (third.suspension === null) throw new Error("the third strike suspends");
      const end = (basis: "won-appeal" | "stated-error", key: string) =>
        reinstateSponsor(
          f.db,
          SPONSOR,
          SECOND,
          TWO_OPERATORS,
          reinstatementOf(third.suspension as NonNullable<typeof third.suspension>, basis),
          key,
          strikes.tick(),
        );
      await expect(end("won-appeal", "too-early")).rejects.toThrow("APPEAL");
      // Not the case that brought the third strike: any of the three decides.
      await winAppeal(f, `QC-${"2".repeat(26)}`);
      await end("won-appeal", "won");
      expect((await strikes.list())?.entries.map((entry) => entry.state)).toEqual([
        "counts",
        "appeal-won",
        "counts",
      ]);
      // Two still count, so the next one suspends again.
      expect(await strikes.strike(4, 2)).toMatchObject({ number: 3, status: "suspended" });
    } finally {
      f.sql.close();
    }
  });

  test("a suspension that was an operator's error starts the count again", async () => {
    const f = await fixture();
    try {
      const strikes = strikesOf(f);
      for (const n of [1, 2]) await strikes.strike(n, n - 1);
      const third = await strikes.strike(3, 2);
      if (third.suspension === null) throw new Error("the third strike suspends");
      await reinstateSponsor(
        f.db,
        SPONSOR,
        SECOND,
        TWO_OPERATORS,
        reinstatementOf(third.suspension),
        "error",
        strikes.tick(),
      );
      expect(await strikes.list()).toMatchObject({ counting: 0, total: 3 });
      expect(await strikes.strike(4, 0)).toMatchObject({ number: 1, status: "active" });
      // A case that has stopped counting supports no suspension either.
      await expect(
        suspendSponsor(
          f.db,
          SPONSOR,
          OPERATOR,
          { ...f.command, expected_revision: 2 },
          "old-case",
          strikes.tick(),
        ),
      ).rejects.toThrow("CASE");
    } finally {
      f.sql.close();
    }
  });

  test("nobody records a strike without a rejected case, a recent sign-in and another person's account", async () => {
    const f = await fixture();
    try {
      const strikes = strikesOf(f);
      const send = (change: object, sponsor = SPONSOR, operator = OPERATOR) =>
        strikeSponsor(
          f.db,
          sponsor,
          operator,
          { ...strikes.command(CASE, 0), ...change },
          crypto.randomUUID(),
          strikes.tick(),
        );
      await expect(send({}, OTHER)).rejects.toThrow("TARGET");
      await expect(send({ step_up_authenticated_at: 0 })).rejects.toThrow("STEP_UP");
      await expect(send({}, SPONSOR, SPONSOR)).rejects.toThrow("REVIEWER");
      await expect(send({ reviewed_case_id: LATER_CASE })).rejects.toThrow("CASE");
      await expect(send({ sponsor_id: OTHER }, OTHER)).rejects.toThrow("CASE");
      await expect(send({ expected_strikes: 1 })).rejects.toThrow("CONFLICT");
      await winAppeal(f, CASE);
      await expect(send({})).rejects.toThrow("CASE");
      expect(await strikes.list()).toMatchObject({ counting: 0, total: 0 });
    } finally {
      f.sql.close();
    }
  });

  test("the table itself refuses what the service would never send", async () => {
    const f = await fixture();
    try {
      const strikes = strikesOf(f);
      await strikes.strike(1, 0);
      const second = await strikeCase(f, 2);
      const row = (number: number, operator: string, id: string) =>
        f.sql
          .query(`INSERT INTO sponsor_strikes (strike_id, sponsor_id, operator_id, reviewed_case_id,
            number, reason, created_at, step_up_authenticated_at, idempotency_key_hash, request_digest)
            VALUES (?, ?, ?, ?, ?, 'A direct row for the guard.', ?, ?, ?, ?)`)
          .run(
            `SX-${id.repeat(26)}`,
            SPONSOR,
            operator,
            second,
            number,
            strikes.tick(),
            Math.floor(strikes.tick() / 1000) - 5,
            id.repeat(64),
            "d".repeat(64),
          );
      expect(() => row(3, OPERATOR, "a")).toThrow();
      expect(() => row(1, OPERATOR, "1")).toThrow("SPONSOR_STRIKE_NOT_CURRENT");
      expect(() => row(3, OPERATOR, "3")).toThrow("SPONSOR_STRIKE_NOT_CURRENT");
      expect(() => row(2, SPONSOR, "2")).toThrow("SPONSOR_STRIKE_NOT_CURRENT");
      row(2, OPERATOR, "2");
      expect(await strikes.list()).toMatchObject({ counting: 2 });
    } finally {
      f.sql.close();
    }
  });
});

describe("reviewed sponsor suspension", () => {
  for (const [method, resource, action] of [
    ["GET", "suspension", "operator.sponsor.suspension.read"],
    ["POST", "suspension", "operator.sponsor.suspension.suspend"],
    ["POST", "strikes", "operator.sponsor.strike.record"],
    ["POST", "reinstatement", "operator.sponsor.suspension.reinstate"],
  ] as const) {
    for (const principal of [
      "missing",
      "bearer",
      "sponsor",
      "operator",
      "foreign-operator",
    ] as const) {
      test(`mounted ${method} ${resource} admits only the allowlisted operator (${principal})`, async () => {
        const f = await fixture();
        try {
          const { expected_revision: _, basis: __, ...reviewed } = f.command;
          const command =
            resource === "suspension"
              ? f.command
              : resource === "strikes"
                ? { ...reviewed, expected_strikes: 0 }
                : reinstatementOf(
                    await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "matrix"),
                  );
          const key = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
          if (!("privateKey" in key)) throw new Error("Expected signing key pair");
          const env = {
            DB: f.db,
            STOA_ORIGIN: "https://a.asimposium.org",
            AGORA_ORIGIN: "https://asimposium.org",
            ENROLLMENT_REPLAY_KEY: "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
            SERVICE_ENVELOPE_KEYS: JSON.stringify([
              {
                kid: "suspension-matrix",
                notBefore: 0,
                publicKeyHex: Buffer.from(
                  await crypto.subtle.exportKey("raw", key.publicKey),
                ).toString("hex"),
              },
            ]),
            OPERATOR_PRINCIPAL_IDS: OPERATOR,
          } as Env;
          const path = `/v1/operators/sponsors/${SPONSOR}/${resource}`;
          const raw = method === "POST" ? JSON.stringify(command) : "";
          const headers = new Headers({
            "content-type": "application/json",
            "idempotency-key": `matrix-${method}-${principal}`,
          });
          if (principal === "bearer") headers.set("authorization", `Bearer ${f.token}`);
          else if (principal !== "missing") {
            const envelope = await mintServiceEnvelope({
              privateKey: key.privateKey,
              kid: "suspension-matrix",
              now: Math.floor(Date.now() / 1000),
              method,
              route: `/v1/operators/sponsors/:sponsorId/${resource}`,
              action,
              principalType: principal === "sponsor" ? "sponsor" : "operator",
              principalId:
                principal === "sponsor"
                  ? SPONSOR
                  : principal === "operator"
                    ? OPERATOR
                    : "usr_foreign_operator",
              body: raw,
            });
            for (const [name, value] of Object.entries(serviceEnvelopeHeaders(envelope))) {
              headers.set(name, value);
            }
          }
          // Every business table is compared by digest. Auth nonce consumption
          // is expected replay protection, not an account/publication effect.
          const tables = f.sql
            .query<{ name: string }, []>(
              "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%' AND name <> 'auth_envelope_nonces' ORDER BY name",
            )
            .all();
          const state = () =>
            createHash("sha256")
              .update(
                JSON.stringify(
                  tables.map(({ name }) => [
                    name,
                    f.sql
                      .query(`SELECT * FROM "${name}"`)
                      .all()
                      .map((row) => JSON.stringify(row))
                      .sort(),
                  ]),
                ),
              )
              .digest("hex");
          const before = state();
          const response = await createApp().request(
            path,
            { method, headers, ...(raw ? { body: raw } : {}) },
            env,
          );
          const wrongPrincipal = principal === "missing" || principal === "bearer";
          expect(response.status).toBe(principal === "operator" ? 200 : wrongPrincipal ? 403 : 401);
          expect(response.headers.get("cache-control")).toBe("private, no-store");
          const body = (await response.json()) as { code?: string };
          if (principal !== "operator") {
            expect(body.code).toBe(wrongPrincipal ? "WRONG_PRINCIPAL" : "UNAUTHORIZED");
          }
          if (principal !== "operator" || method === "GET") expect(state()).toBe(before);
          else {
            expect(state()).not.toBe(before);
            expect((await readSponsorSuspensionStatus(f.db, SPONSOR)).status).toBe(
              resource === "suspension" ? "suspended" : "active",
            );
          }
        } finally {
          f.sql.close();
        }
      });
    }
  }
  test("one durable decision pauses Fellows, revokes tokens and cancels pending authority", async () => {
    const f = await fixture();
    try {
      expect((await readSponsorSuspension(f.db, SPONSOR, OPERATOR, ONE_OPERATOR)).impact).toEqual({
        active_fellows: 1,
        unrevoked_credentials: 1,
        pending_enrollments: 1,
        pending_transfers: 1,
      });
      const result = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "reviewed-case-1");
      expect(result.affected).toEqual({
        paused_fellows: 1,
        revoked_credentials: 1,
        cancelled_enrollments: 1,
        cancelled_transfers: 1,
      });
      expect(await f.service.credentialBinding(f.token)).toBeUndefined();
      expect(f.sql.query("SELECT status FROM enrollment_fellows").get()).toEqual({
        status: "paused",
      });
      expect(f.sql.query("SELECT status FROM sponsor_fellow_transfers").get()).toEqual({
        status: "cancelled",
      });
      expect((await readSponsorSuspension(f.db, SPONSOR, OPERATOR, ONE_OPERATOR)).impact).toEqual({
        active_fellows: 0,
        unrevoked_credentials: 0,
        pending_enrollments: 0,
        pending_transfers: 0,
      });
      const own = await readSponsorSuspensionStatus(f.db, SPONSOR);
      expect(own.status).toBe("suspended");
      expect(JSON.stringify(own)).not.toContain(f.command.reason);
      expect(JSON.stringify(own)).not.toContain(CASE);
      const publicLog = f.sql
        .query("SELECT * FROM moderation_log WHERE action = 'sponsor-suspended'")
        .get();
      expect(publicLog).toMatchObject({
        subject: "sponsor",
        problem_id: null,
        category: "reviewed-account-action",
      });
      expect(JSON.stringify(publicLog)).not.toContain(SPONSOR);
      expect(JSON.stringify(publicLog)).not.toContain(f.command.reason);
      expect(await readSponsorSuspensionStatus(f.db, OTHER)).toMatchObject({ status: "active" });
      expect(
        (await readDeletionJournalRecords(f.db)).filter((r) => r.action === "suspend-sponsor"),
      ).toHaveLength(1);
    } finally {
      f.sql.close();
    }
  });

  test("journal failure rolls the suspension, cascade, audit and public notation back", async () => {
    const f = await fixture();
    try {
      f.sql.exec(`CREATE TRIGGER planted_journal_failure BEFORE INSERT ON deletion_journal
        WHEN NEW.action = 'suspend-sponsor' BEGIN SELECT RAISE(ABORT, 'planted journal failure'); END;`);
      await expect(suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "rollback")).rejects.toThrow(
        "planted journal failure",
      );
      expect((await readSponsorSuspension(f.db, SPONSOR, OPERATOR, ONE_OPERATOR)).status).toBe(
        "active",
      );
      expect(await f.service.credentialBinding(f.token)).toBeDefined();
      expect(
        f.sql
          .query("SELECT COUNT(*) AS n FROM operator_audit WHERE action = 'sponsor.suspended'")
          .get(),
      ).toEqual({ n: 0 });
      expect(
        f.sql
          .query("SELECT COUNT(*) AS n FROM moderation_log WHERE action = 'sponsor-suspended'")
          .get(),
      ).toEqual({ n: 0 });
      f.sql.exec("DROP TRIGGER planted_journal_failure");
      expect((await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "rollback")).status).toBe(
        "suspended",
      );
    } finally {
      f.sql.close();
    }
  });

  test("same-key races deliver one immutable receipt; stale and changed commands cannot duplicate it", async () => {
    const f = await fixture();
    try {
      const results = await Promise.all(
        Array.from({ length: 8 }, () =>
          suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "same-intent"),
        ),
      );
      if (results[0] === undefined) throw new Error("Suspension race returned no receipts");
      for (const result of results) expect(result).toEqual(results[0]);
      expect(f.sql.query("SELECT COUNT(*) AS n FROM sponsor_suspension_events").get()).toEqual({
        n: 1,
      });
      expect(
        await suspendSponsor(
          f.db,
          SPONSOR,
          OPERATOR,
          { ...f.command, step_up_authenticated_at: 0 },
          "same-intent",
        ),
      ).toEqual(results[0]);
      await expect(
        suspendSponsor(
          f.db,
          SPONSOR,
          OPERATOR,
          { ...f.command, reason: "A different decision rationale." },
          "same-intent",
        ),
      ).rejects.toThrow("REPLAY_CONFLICT");
      await expect(suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "new-key")).rejects.toThrow(
        "CONFLICT",
      );
      expect(() =>
        f.sql.exec("UPDATE sponsor_suspension_events SET reason = 'different reason here'"),
      ).toThrow("SPONSOR_SUSPENSION_IMMUTABLE");
      expect(() => f.sql.exec("DELETE FROM sponsor_suspension_events")).toThrow(
        "SPONSOR_SUSPENSION_IMMUTABLE",
      );
    } finally {
      f.sql.close();
    }
  });

  test("concrete target, reviewed case and recent-auth boundaries refuse without effects", async () => {
    const f = await fixture();
    try {
      await expect(suspendSponsor(f.db, OTHER, OPERATOR, f.command, "bad-target")).rejects.toThrow(
        "TARGET",
      );
      await expect(
        suspendSponsor(
          f.db,
          SPONSOR,
          OPERATOR,
          { ...f.command, reviewed_case_id: `QC-${"2".repeat(26)}` },
          "bad-case",
        ),
      ).rejects.toThrow("CASE");
      for (const stamp of [Math.floor(Date.now() / 1000) - 901, Math.floor(Date.now() / 1000) + 60])
        await expect(
          suspendSponsor(
            f.db,
            SPONSOR,
            OPERATOR,
            { ...f.command, step_up_authenticated_at: stamp },
            `age-${stamp}`,
          ),
        ).rejects.toThrow("STEP_UP");
      const response = await sponsorSuspensionHttp({
        db: f.db,
        sponsorId: SPONSOR,
        operatorId: OPERATOR,
        method: "POST",
        body: { ...f.command, expected_revision: 1 },
        idempotencyKey: "schema",
      });
      expect(response.status).toBe(422);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect((await readSponsorSuspension(f.db, SPONSOR, OPERATOR, ONE_OPERATOR)).status).toBe(
        "active",
      );
    } finally {
      f.sql.close();
    }
  });

  test("an operator cannot suspend their own account, and the refusal says who can", async () => {
    const f = await fixture();
    const everything = () =>
      JSON.stringify(
        [
          "sponsor_suspension_events",
          "operator_audit",
          "moderation_log",
          "deletion_journal",
          "enrollment_fellows",
          "fellow_tokens",
          "sponsor_fellow_transfers",
        ].map((table) => f.sql.query(`SELECT * FROM ${table} ORDER BY 1`).all()),
      );
    try {
      const before = everything();
      const response = await sponsorSuspensionHttp({
        db: f.db,
        sponsorId: SPONSOR,
        operatorId: SPONSOR,
        method: "POST",
        body: f.command,
        idempotencyKey: "own-account",
      });
      expect(response.status).toBe(403);
      expect(await response.json()).toMatchObject({
        code: "MODERATION_STATE_CONFLICT",
        detail: expect.stringContaining("your own account"),
        fix_hint: expect.stringContaining("another operator"),
      });
      expect(everything()).toBe(before);
      expect(await f.service.credentialBinding(f.token)).toBeDefined();
      // The case itself is good: a colleague may use it.
      expect((await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "colleague")).status).toBe(
        "suspended",
      );
    } finally {
      f.sql.close();
    }
  });

  test("suspension denies new authority in HTTP policy and D1 while retaining diagnostic reads", async () => {
    const f = await fixture();
    try {
      await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "guard");
      expect((await sponsorMutationRefusal(f.db, SPONSOR, "POST", "enrollment.mint"))?.status).toBe(
        403,
      );
      for (const [method, action] of [
        ["GET", "fellows.list"],
        ["POST", "sponsor.account.export-page"],
        ["POST", "sponsor.account.delete"],
        ["POST", "sponsor.bootstrap"],
        ["POST", "workshop.read"],
        ["POST", "workshop.list"],
        ["POST", "workshop.search"],
        ["POST", "lease.list"],
        ["POST", "sponsor.screening-appeals.submit"],
        ["POST", "sponsor.integrity.cases.query"],
        ["POST", "sponsor.integrity.cases.read"],
        ["POST", "sponsor.integrity.cases.respond"],
      ])
        expect(
          await sponsorMutationRefusal(f.db, SPONSOR, method as string, action as string),
        ).toBeUndefined();
      expect(
        (await sponsorMutationRefusal(f.db, SPONSOR, "POST", "sponsor.integrity.cases.resolve"))
          ?.status,
      ).toBe(403);
      expect(await sponsorMutationRefusal(f.db, OTHER, "POST", "enrollment.mint")).toBeUndefined();
      await expect(f.service.mint(f.principal, { requested_scopes: ["review"] })).rejects.toThrow();
      for (const table of [
        "enrollment_records",
        "enrollment_grants",
        "enrollment_fellows",
        "fellow_tokens",
        "sponsor_fellow_transfers",
      ])
        expect(() => f.sql.exec(`INSERT INTO ${table} SELECT * FROM ${table} LIMIT 1`)).toThrow(
          "SPONSOR_SUSPENDED",
        );
      expect(() =>
        f.sql
          .query("UPDATE enrollment_fellows SET status = 'active' WHERE fellow_id = ?")
          .run(f.binding.fellowId),
      ).toThrow("SPONSOR_SUSPENDED");
      expect(() =>
        f.sql
          .query(`INSERT INTO screening_posture_clearances
        (clearance_id, fellow_id, cleared_by, cleared_by_class, reason, created_at)
        VALUES ('PC-inflight', ?, ?, 'sponsor', 'In-flight clearance after the suspension.', ?)`)
          .run(f.binding.fellowId, SPONSOR, new Date().toISOString()),
      ).toThrow("SPONSOR_SUSPENDED");
      expect(() =>
        f.sql
          .query(`INSERT INTO sessions(session_id, fellow_id, problem_id, opened_at, last_heartbeat_at, idle_close_at)
        VALUES ('blocked-session', ?, 'P-SUSPEND', ?, ?, ?)`)
          .run(
            f.binding.fellowId,
            new Date().toISOString(),
            new Date().toISOString(),
            new Date(Date.now() + 3600000).toISOString(),
          ),
      ).toThrow("SPONSOR_SUSPENDED");
    } finally {
      f.sql.close();
    }
  });

  test("a write already under way cannot join a suspended Fellow's session, explicit or implicit", async () => {
    const f = await fixture();
    try {
      const now = new Date().toISOString();
      f.sql
        .query("INSERT INTO problems(id, created_at, updated_at) VALUES ('P-DIRECT', ?, ?)")
        .run(now, now);
      for (const [session, problem, inflight] of [
        ["explicit", "P-SUSPEND", null],
        ["implicit", "P-DIRECT", 2],
      ] as const)
        f.sql
          .query(`INSERT INTO sessions(session_id, fellow_id, problem_id, opened_at,
              last_heartbeat_at, idle_close_at, implicit_inflight) VALUES (?, ?, ?, ?, ?, ?, ?)`)
          .run(
            session,
            f.binding.fellowId,
            problem,
            now,
            now,
            new Date(Date.now() + 3600000).toISOString(),
            inflight,
          );
      const rows = () => f.sql.query("SELECT * FROM sessions ORDER BY session_id").all();
      // The columns a direct write sets when it joins an open session.
      const join = (session: string) =>
        f.sql
          .query(`UPDATE sessions SET idle_close_at = '2099-01-01T00:00:00.000Z',
              implicit_inflight = implicit_inflight + 1 WHERE session_id = ?`)
          .run(session);
      join("implicit");
      await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "join");
      const before = rows();
      for (const session of ["explicit", "implicit"])
        expect(() => join(session)).toThrow("SPONSOR_SUSPENDED");
      expect(() =>
        f.sql.exec("UPDATE sessions SET implicit_inflight = NULL WHERE session_id = 'implicit'"),
      ).toThrow("SPONSOR_SUSPENDED");
      expect(rows()).toEqual(before);
      // A request that is finishing can still give its count back.
      f.sql.exec(
        "UPDATE sessions SET implicit_inflight = implicit_inflight - 1 WHERE session_id = 'implicit'",
      );
      expect(
        f.sql.query("SELECT implicit_inflight FROM sessions WHERE session_id = 'implicit'").get(),
      ).toEqual({ implicit_inflight: 2 });
    } finally {
      f.sql.close();
    }
  });

  test("suspension leaves the existing account deletion path usable without losing its audit", async () => {
    const f = await fixture();
    try {
      const suspension = await suspendSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        f.command,
        "erase-after-suspension",
      );
      const deleted = await f.service.deleteSponsorAccount(f.principal, {
        confirm: "delete-sponsor-account-and-revoke-all-fellows",
        expected_preview: (await f.service.previewDeleteSponsorAccount(f.principal)).review,
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      });
      expect(deleted.acknowledged).toBe(true);
      expect(
        f.sql.query("SELECT tombstoned_at FROM sponsors WHERE sponsor_id = ?").get(SPONSOR),
      ).toMatchObject({ tombstoned_at: expect.any(Number) });
      expect(
        f.sql.query("SELECT status, suspension_event_id FROM enrollment_fellows").get(),
      ).toEqual({ status: "revoked", suspension_event_id: suspension.event_id });
      expect(f.sql.query("SELECT event_id FROM sponsor_suspension_events").get()).toEqual({
        event_id: suspension.event_id,
      });
      expect(
        await suspendSponsor(
          f.db,
          SPONSOR,
          OPERATOR,
          { ...f.command, step_up_authenticated_at: 0 },
          "erase-after-suspension",
        ),
      ).toEqual(suspension);
      expect(await f.service.credentialBinding(f.token)).toBeUndefined();
    } finally {
      f.sql.close();
    }
  });

  test("a signed journal refuses a pre-suspension snapshot instead of reviving authority", async () => {
    const f = await fixture();
    const old = await fixture();
    try {
      await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "restore");
      const controls = (await readDeletionJournalRecords(f.db)).filter(
        (r) => r.action === "suspend-sponsor",
      );
      const signing = await checkpointSigningKey(
        JSON.stringify({ kid: "suspension-journal", seedHex: "12".repeat(32) }),
      );
      if (!signing) throw new Error("fixture signing unavailable");
      const journal = await serializeDeletionJournal(controls, new Date().toISOString(), signing);
      const verifyKeys = [{ kid: signing.kid, publicKeyHex: signing.publicKeyHex }];
      const verified = await parseAndVerifyDeletionJournal(journal, verifyKeys);
      if (!verified.valid) throw new Error(verified.reason);
      const options = {
        targetIdentifier: "scratch_suspension_restore",
        deletionJournalNdjson: journal,
        verifyKeys,
        readCurrentJournal: async () => verified.head,
      };
      await expect(applyDeletionJournal({ ...options, db: old.db })).rejects.toThrow(
        "SPONSOR_SUSPENSION_RESTORE_REQUIRED",
      );
      expect((await applyDeletionJournal({ ...options, db: f.db })).appliedControlsCount).toBe(1);
    } finally {
      f.sql.close();
      old.sql.close();
    }
  });
});

describe("ending a suspension", () => {
  const count = (sql: Database, query: string) => (sql.query(query).get() as { n: number }).n;
  const resumeFellow = (f: Awaited<ReturnType<typeof fixture>>, sponsorId: string) =>
    f.service.transitionFellow(
      { type: "sponsor", sponsorId },
      {
        fellow_id: f.binding.fellowId,
        status: "active",
        confirm: "change-fellow-lifecycle",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      },
      { idempotencyKey: `resume-${sponsorId}` },
    );
  /** A decision written past the Worker, by default a valid reinstatement. */
  const insertDecision = (
    sql: Database,
    suspension: { event_id: string },
    at: number,
    columns: Record<string, Value>,
  ) => {
    const row = {
      event_id: `SS-${"9".repeat(26)}`,
      sponsor_id: SPONSOR,
      revision: 2,
      action: "reinstated",
      operator_id: OPERATOR,
      reviewed_case_id: CASE,
      reverses_event_id: suspension.event_id,
      basis: "stated-error",
      reason: "A direct write that skips the command.",
      created_at: at + 1,
      step_up_authenticated_at: Math.floor(at / 1000),
      idempotency_key_hash: "e".repeat(64),
      request_digest: "f".repeat(64),
      paused_fellows: 0,
      revoked_credentials: 0,
      cancelled_enrollments: 0,
      cancelled_transfers: 0,
      ...columns,
    };
    const names = Object.keys(row);
    return sql
      .query(`INSERT INTO sponsor_suspension_events (${names.join(", ")})
        VALUES (${names.map(() => "?").join(", ")})`)
      .run(...(Object.values(row) as Value[]));
  };
  type Rebind = { rebind_id: string; secret: string };
  const stepUp = () => Math.floor(Date.now() / 1000);
  /** The steps by which a sponsor gives the fixture's Fellow a new token. */
  const rebinding = (
    f: Awaited<ReturnType<typeof fixture>>,
    sponsorId: string,
    confirm:
      | "rebind-reinstated-fellow"
      | "rebind-transferred-fellow"
      | "rebind-fellow-without-token",
  ) => ({
    mint: () =>
      f.service.createSponsorFellowRebind(
        { type: "sponsor", sponsorId },
        { fellow_id: f.binding.fellowId, confirm, step_up_authenticated_at: stepUp() },
      ),
    claim: async (rebind: Rebind) =>
      (
        await f.service.claimRebind({
          rebind_id: rebind.rebind_id,
          secret: rebind.secret,
          name: "suspension-fellow",
          model: "test/model",
          harness: "curl",
        })
      ).flowHandle,
    approve: ({ rebind_id }: Rebind) =>
      f.service.decideSponsorFellowRebind(
        { type: "sponsor", sponsorId },
        {
          rebind_id,
          decision: "approve",
          confirm: "decide-fellow-rebind",
          step_up_authenticated_at: stepUp(),
        },
      ),
  });
  /** A rebind written past the Worker, so that only the database can refuse it. */
  const insertRebind = (
    f: Awaited<ReturnType<typeof fixture>>,
    sponsorId: string,
    reason: "transfer_id" | "reinstatement_event_id",
    value: string,
  ) =>
    f.sql
      .query(`INSERT INTO fellow_rebinds
        (rebind_id, fellow_id, sponsor_id, ${reason}, secret_hash, status, created_at, expires_at)
        VALUES (?, ?, ?, ?, ?, 'awaiting-claim', 1, 2)`)
      .run(`ASIMP-RB-${"0".repeat(26)}`, f.binding.fellowId, sponsorId, value, "e".repeat(64));
  const liveTokens = (f: Awaited<ReturnType<typeof fixture>>) =>
    count(f.sql, "SELECT COUNT(*) AS n FROM fellow_tokens WHERE revoked_at IS NULL");
  /** The Fellow moves to the other sponsor, whom an operator can then suspend. */
  const moved = async () => {
    const f = await fixture();
    await f.service.acceptSponsorFellowTransfer(
      { type: "sponsor", sponsorId: OTHER },
      {
        transfer_id: f.transfer.transfer_id,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: stepUp(),
      },
    );
    await rejectedCase(f.sql, {
      caseId: LATER_CASE,
      fellowId: f.binding.fellowId,
      sponsorId: OTHER,
      digest: "d",
    });
    const command = { ...f.command, sponsor_id: OTHER, reviewed_case_id: LATER_CASE };
    return {
      f,
      suspend: () => suspendSponsor(f.db, OTHER, OPERATOR, command, "other", Date.now() + 1),
      reinstate: (suspension: Awaited<ReturnType<typeof suspendSponsor>>) =>
        reinstateSponsor(
          f.db,
          OTHER,
          OPERATOR,
          ONE_OPERATOR,
          { ...reinstatementOf(suspension), sponsor_id: OTHER },
          "other-ended",
          Date.now() + 2,
        ),
    };
  };
  /** Everything a refused command must leave as it was. */
  const standing = (sql: Database) =>
    JSON.stringify([
      sql.query("SELECT * FROM sponsor_suspension_events ORDER BY revision").all(),
      sql.query("SELECT * FROM operator_audit ORDER BY seq").all(),
      sql.query("SELECT * FROM moderation_log ORDER BY seq").all(),
      sql.query("SELECT * FROM deletion_journal ORDER BY seq").all(),
    ]);

  test("gives back standing only, stays on the record, and a new case can suspend again", async () => {
    const f = await fixture();
    const at = Date.now();
    try {
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "first", at);
      expect(suspension.revision).toBe(1);
      expect(await readSponsorSuspension(f.db, SPONSOR, OPERATOR, ONE_OPERATOR)).toMatchObject({
        status: "suspended",
        reinstatement: { appeal_won: false, needs_other_operator: false },
      });
      const command = reinstatementOf(suspension);
      const receipt = await reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        ONE_OPERATOR,
        command,
        "ended",
        at + 1,
      );
      expect(receipt).toMatchObject({
        revision: 2,
        status: "active",
        reverses_event_id: suspension.event_id,
        reviewed_case_id: CASE,
        basis: "stated-error",
        same_operator: true,
      });

      // Nothing that the suspension ended comes back by itself.
      expect(await f.service.credentialBinding(f.token)).toBeUndefined();
      expect(f.sql.query("SELECT status FROM enrollment_fellows").get()).toEqual({
        status: "paused",
      });
      expect(f.sql.query("SELECT status FROM sponsor_fellow_transfers").get()).toEqual({
        status: "cancelled",
      });
      expect(
        count(f.sql, "SELECT COUNT(*) AS n FROM enrollment_records WHERE invalidated = 0"),
      ).toBe(0);

      // The sponsor may act again, step by step.
      expect(
        await sponsorMutationRefusal(f.db, SPONSOR, "POST", "enrollment.mint"),
      ).toBeUndefined();
      await resumeFellow(f, SPONSOR);
      await f.service.mint(f.principal, { requested_scopes: ["review"] });

      // The sponsor learns that it ended. Grounds and people stay private.
      const own = await readSponsorSuspensionStatus(f.db, SPONSOR);
      expect(own).toEqual({
        sponsor_id: SPONSOR,
        status: "active",
        suspension: null,
        reinstated: {
          event_id: receipt.event_id,
          audit_event_id: receipt.audit_event_id,
          applied_at: receipt.applied_at,
        },
        strikes: { limit: 3, counting: 0, total: 0, entries: [] },
      });
      const publicLog = JSON.stringify(
        f.sql.query("SELECT * FROM moderation_log WHERE action = 'sponsor-reinstated'").all(),
      );
      expect(JSON.parse(publicLog)).toMatchObject([
        { subject: "sponsor", problem_id: null, category: "reviewed-account-action" },
      ]);
      for (const secret of [SPONSOR, OPERATOR, CASE, command.reason, "stated-error"])
        expect(publicLog).not.toContain(secret);
      expect(
        f.sql.query("SELECT * FROM operator_audit WHERE action = 'sponsor.reinstated'").get(),
      ).toMatchObject({
        event_id: receipt.audit_event_id,
        operator_id: OPERATOR,
        target_id: SPONSOR,
        reason: command.reason,
      });

      // The same case cannot suspend twice. Another one can.
      const again = { ...f.command, expected_revision: 2 };
      await expect(
        suspendSponsor(f.db, SPONSOR, OPERATOR, again, "same-case", at + 2),
      ).rejects.toThrow("CASE");
      await rejectedCase(f.sql, {
        caseId: LATER_CASE,
        fellowId: f.binding.fellowId,
        sponsorId: SPONSOR,
        digest: "d",
      });
      await expect(
        suspendSponsor(
          f.db,
          SPONSOR,
          OPERATOR,
          { ...again, reviewed_case_id: LATER_CASE, expected_revision: 0 },
          "old-revision",
          Date.now() + 1,
        ),
      ).rejects.toThrow("CONFLICT");
      const second = await suspendSponsor(
        f.db,
        SPONSOR,
        SECOND,
        { ...again, reviewed_case_id: LATER_CASE },
        "second",
        Date.now() + 2,
      );
      expect(second).toMatchObject({ revision: 3, affected: { paused_fellows: 1 } });
      expect((await readSponsorSuspensionStatus(f.db, SPONSOR)).status).toBe("suspended");
      expect(
        f.sql.query("SELECT status, suspension_event_id FROM enrollment_fellows").get(),
      ).toEqual({ status: "paused", suspension_event_id: second.event_id });
      expect(
        f.sql.query("SELECT event_id FROM fellow_suspension_history ORDER BY rowid").all(),
      ).toEqual([{ event_id: suspension.event_id }, { event_id: second.event_id }]);
      await reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        TWO_OPERATORS,
        reinstatementOf(second, "account-recovered"),
        "ended-again",
        Date.now() + 3,
      );
      const state = await readSponsorSuspension(f.db, SPONSOR, OPERATOR, TWO_OPERATORS);
      expect(state).toMatchObject({ status: "active", revision: 4, history: { total: 4 } });
      expect(state.history?.entries.map((entry) => [entry.revision, entry.action])).toEqual([
        [4, "reinstated"],
        [3, "suspended"],
        [2, "reinstated"],
        [1, "suspended"],
      ]);
      expect(state.history?.entries[0]).toMatchObject({
        operator_id: OPERATOR,
        basis: "account-recovered",
        reverses_event_id: second.event_id,
        same_operator: false,
      });
      expect(state.history?.entries[2]).toMatchObject({ same_operator: true });
    } finally {
      f.sql.close();
    }
  });

  test("lets the sponsor give its own Fellow a new token, and only through its approval", async () => {
    const f = await fixture();
    const at = Date.now();
    const { claim, approve } = rebinding(f, SPONSOR, "rebind-reinstated-fellow");
    const mint = (
      sponsorId = SPONSOR,
      confirm:
        | "rebind-reinstated-fellow"
        | "rebind-transferred-fellow" = "rebind-reinstated-fellow",
    ) =>
      f.service.createSponsorFellowRebind(
        { type: "sponsor", sponsorId },
        { fellow_id: f.binding.fellowId, confirm, step_up_authenticated_at: stepUp() },
      );
    const own = async () =>
      (await f.service.fellows(f.principal)).find(
        (fellow) => fellow.fellowId === f.binding.fellowId,
      );
    const basis = async () => (await own())?.rebindBasis;
    try {
      // A Fellow in good standing keeps the one token it enrolled with.
      expect(await basis()).toBeUndefined();
      await expect(mint()).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "first", at);
      expect(await basis()).toBeUndefined();
      await expect(mint()).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");
      const ended = await reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        ONE_OPERATOR,
        reinstatementOf(suspension),
        "ended",
        at + 1,
      );
      expect(await basis()).toBe("sponsor-reinstated");
      // The confirmation must name the true reason, and the sponsor must be the owner.
      await expect(mint(SPONSOR, "rebind-transferred-fellow")).rejects.toThrow(
        "REBIND_FELLOW_NOT_ELIGIBLE",
      );
      await expect(mint(OTHER)).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");

      const rebind = await mint();
      const handle = await claim(rebind);
      expect((await f.service.pollRebind({ flow_handle: handle })).status).toBe(
        "authorization_pending",
      );
      await approve(rebind);
      const issued = await f.service.pollRebind({ flow_handle: handle });
      if (!("token" in issued)) throw new Error("the approved rebind issued no token");
      // The Fellow is still paused; the sponsor resumes it as a separate decision.
      expect(await f.service.credentialBinding(issued.token)).toBeUndefined();
      await resumeFellow(f, SPONSOR);
      expect((await f.service.credentialBinding(issued.token))?.fellowId).toBe(f.binding.fellowId);
      expect(await f.service.credentialBinding(f.token)).toBeUndefined();
      expect(await basis()).toBeUndefined();

      // The database holds the rule by itself: one true, current reason per rebind.
      const insert = (columns: string, values: Value[], fellowId = f.binding.fellowId) =>
        f.sql
          .query(`INSERT INTO fellow_rebinds
            (rebind_id, fellow_id, sponsor_id, secret_hash, status, created_at, expires_at${columns})
            VALUES (?, ?, ?, ?, 'awaiting-claim', 1, 2${", ?".repeat(values.length)})`)
          .run(`ASIMP-RB-${"0".repeat(26)}`, fellowId, SPONSOR, "e".repeat(64), ...values);
      expect(() => insert("", [])).toThrow("transferred-grant authority");
      const joined = await enrolled(f, "joined-after-reinstatement");
      expect(() => insert(", reinstatement_event_id", [ended.event_id], joined)).toThrow(
        "transferred-grant authority",
      );
      expect(
        (await f.service.fellows(f.principal)).find((fellow) => fellow.fellowId === joined)
          ?.rebindBasis,
      ).toBeUndefined();
      expect(() => insert(", reinstatement_event_id", [suspension.event_id])).toThrow(
        "transferred-grant authority",
      );
      expect(() =>
        insert(", reinstatement_event_id, transfer_id", [ended.event_id, f.transfer.transfer_id]),
      ).toThrow("CHECK constraint failed");
      expect(() =>
        f.sql
          .query("UPDATE fellow_rebinds SET reinstatement_event_id = ?")
          .run(suspension.event_id),
      ).toThrow("rebind core is immutable");

      // A later suspension ends an approved rebind, and the ended one is no reason.
      // While the new token lives there is no second one.
      await expect(mint()).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");
      const [held] = (await own())?.credentials ?? [];
      await f.service.revokeCredential(
        f.principal,
        {
          fellow_id: f.binding.fellowId,
          credential_id: held?.credentialId ?? "",
          confirm: "revoke-credential",
          step_up_authenticated_at: stepUp(),
        },
        { idempotencyKey: "lost-after-reinstatement" },
      );
      expect(await basis()).toBe("sponsor-reinstated");
      const live = await mint();
      const liveHandle = await claim(live);
      await approve(live);
      await rejectedCase(f.sql, {
        caseId: LATER_CASE,
        fellowId: f.binding.fellowId,
        sponsorId: SPONSOR,
        digest: "d",
      });
      const second = await suspendSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        { ...f.command, expected_revision: 2, reviewed_case_id: LATER_CASE },
        "second",
        Date.now() + 1,
      );
      expect((await f.service.pollRebind({ flow_handle: liveHandle })).status).toBe(
        "expired_token",
      );
      expect(await f.service.credentialBinding(issued.token)).toBeUndefined();
      await reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        ONE_OPERATOR,
        reinstatementOf(second),
        "ended-again",
        Date.now() + 2,
      );
      expect(() => insert(", reinstatement_event_id", [ended.event_id])).toThrow(
        "transferred-grant authority",
      );
      expect(await basis()).toBe("sponsor-reinstated");

      // A panic withdraws every grant made before it, this way back included.
      await f.service.panicSponsor(
        f.principal,
        { confirm: "revoke-all-fellow-credentials", step_up_authenticated_at: stepUp() },
        { idempotencyKey: "panic-after-reinstatement" },
      );
      expect(await basis()).toBeUndefined();
      await expect(mint()).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");
    } finally {
      f.sql.close();
    }
  });

  // The transfer is still true after a reinstatement, so only the suspension itself
  // can close a rebind that names it.
  for (const reached of ["unclaimed", "claimed", "approved"] as const)
    test(`a transferred Fellow's ${reached} rebind stays closed after a suspension has ended`, async () => {
      const { f, suspend, reinstate } = await moved();
      const { mint, claim, approve } = rebinding(f, OTHER, "rebind-transferred-fellow");
      try {
        const rebind = await mint();
        const handle = reached === "unclaimed" ? undefined : await claim(rebind);
        if (reached === "approved") await approve(rebind);
        await reinstate(await suspend());
        if (handle === undefined)
          await expect(claim(rebind)).rejects.toThrow("REBIND_CLAIM_INVALID");
        else {
          await expect(approve(rebind)).rejects.toThrow("REBIND_NOT_DECIDABLE");
          expect(await f.service.pollRebind({ flow_handle: handle })).toMatchObject({
            status: "expired_token",
          });
        }
        expect(liveTokens(f)).toBe(0);
        // The sponsor can start again, and that way does give a token.
        const again = await mint();
        const next = await claim(again);
        await approve(again);
        expect("token" in (await f.service.pollRebind({ flow_handle: next }))).toBe(true);
        expect(liveTokens(f)).toBe(1);
      } finally {
        f.sql.close();
      }
    });

  test("the database refuses a rebind for a suspended sponsor by itself", async () => {
    const { f, suspend, reinstate } = await moved();
    try {
      const insert = () => insertRebind(f, OTHER, "transfer_id", f.transfer.transfer_id);
      const suspension = await suspend();
      expect(insert).toThrow("SPONSOR_SUSPENDED");
      await reinstate(suspension);
      expect(insert).not.toThrow();
    } finally {
      f.sql.close();
    }
  });

  // The suspension closes every open rebind. Here it leaves them open, so that only the
  // sponsor's standing is left to stop the next step.
  for (const reached of ["unclaimed", "claimed", "approved"] as const)
    test(`the database by itself stops a suspended sponsor's ${reached} rebind`, async () => {
      const { f, suspend, reinstate } = await moved();
      const { mint, claim, approve } = rebinding(f, OTHER, "rebind-transferred-fellow");
      const trigger = f.sql
        .query("SELECT sql FROM sqlite_master WHERE name = 'sponsor_suspension_apply'")
        .get() as { sql: string };
      const leavesOpen = trigger.sql.replace(/UPDATE fellow_rebinds[^;]*;/, "");
      expect(leavesOpen).not.toBe(trigger.sql);
      f.sql.exec("DROP TRIGGER sponsor_suspension_apply");
      f.sql.exec(leavesOpen);
      try {
        const rebind = await mint();
        const handle = reached === "unclaimed" ? "" : await claim(rebind);
        if (reached === "approved") await approve(rebind);
        const status = () =>
          (
            f.sql
              .query("SELECT status FROM fellow_rebinds WHERE rebind_id = ?")
              .get(rebind.rebind_id) as { status: string }
          ).status;
        const open = status();
        // The Worker refuses an approval as well, so that step goes to the database directly.
        const step = async () => {
          if (reached === "unclaimed") await claim(rebind);
          else if (reached === "approved") await f.service.pollRebind({ flow_handle: handle });
          else
            f.sql
              .query(
                "UPDATE fellow_rebinds SET status = 'approved', decided_at = 1 WHERE rebind_id = ?",
              )
              .run(rebind.rebind_id);
        };
        const suspension = await suspend();
        expect(status()).toBe(open);
        await expect(step()).rejects.toThrow(
          reached === "claimed" ? "SPONSOR_SUSPENDED" : "persistence is unavailable",
        );
        // Another rule refuses the token as well, so the collection is also tried directly.
        if (reached === "approved")
          expect(() =>
            f.sql
              .query(`UPDATE fellow_rebinds SET status = 'redeemed', redeemed_at = 1,
                credential_id = 'cred-direct' WHERE rebind_id = ?`)
              .run(rebind.rebind_id),
          ).toThrow("SPONSOR_SUSPENDED");
        expect(status()).toBe(open);
        expect(liveTokens(f)).toBe(0);
        // Nothing else stood in the way.
        await reinstate(suspension);
        await step();
        expect(status()).not.toBe(open);
        expect(liveTokens(f)).toBe(reached === "approved" ? 1 : 0);
      } finally {
        f.sql.close();
      }
    });

  test("the database refuses a rebind after a panic by itself", async () => {
    const f = await fixture();
    const at = Date.now();
    try {
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "s", at);
      const ended = await reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        ONE_OPERATOR,
        reinstatementOf(suspension),
        "e",
        at + 1,
      );
      const insert = () => insertRebind(f, SPONSOR, "reinstatement_event_id", ended.event_id);
      // Before the panic the same row is accepted.
      f.sql.exec("BEGIN");
      expect(insert).not.toThrow();
      f.sql.exec("ROLLBACK");
      await f.service.panicSponsor(
        f.principal,
        { confirm: "revoke-all-fellow-credentials", step_up_authenticated_at: stepUp() },
        { idempotencyKey: "panic-before-a-direct-write" },
      );
      expect(insert).toThrow("transferred-grant authority");
    } finally {
      f.sql.close();
    }
  });

  test("names the suspension only for a Fellow whose token it revoked", async () => {
    const f = await fixture();
    const revoke = async (fellowId: string) => {
      const fellows = await f.service.fellows(f.principal);
      const credential = fellows.find((fellow) => fellow.fellowId === fellowId)?.credentials[0];
      if (credential === undefined) throw new Error("the Fellow has no live token to revoke");
      await f.service.revokeCredential(
        f.principal,
        {
          fellow_id: fellowId,
          credential_id: credential.credentialId,
          confirm: "revoke-credential",
          step_up_authenticated_at: stepUp(),
        },
        { idempotencyKey: `revoke-${fellowId}` },
      );
    };
    try {
      // The sponsor itself ended these two tokens, before the suspension and after it.
      const before = await enrolled(f, "revoked-before-suspension");
      await revoke(before);
      const suspension = await suspendSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        f.command,
        "s",
        Date.now() + 1,
      );
      await reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        ONE_OPERATOR,
        reinstatementOf(suspension),
        "e",
        Date.now() + 2,
      );
      const after = await enrolled(f, "revoked-after-suspension");
      await revoke(after);
      expect(liveTokens(f)).toBe(0);
      const fellows = await f.service.fellows(f.principal);
      expect(new Set(fellows.map((fellow) => fellow.fellowId))).toEqual(
        new Set([f.binding.fellowId, before, after]),
      );
      expect(
        Object.fromEntries(fellows.map((fellow) => [fellow.fellowId, fellow.rebindBasis])),
      ).toEqual({
        [f.binding.fellowId]: "sponsor-reinstated",
        [before]: "no-live-token",
        [after]: "no-live-token",
      });
      // Nor may the sponsor name the suspension for one that it did not touch.
      for (const fellow_id of [before, after])
        await expect(
          f.service.createSponsorFellowRebind(f.principal, {
            fellow_id,
            confirm: "rebind-reinstated-fellow",
            step_up_authenticated_at: stepUp(),
          }),
        ).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");
    } finally {
      f.sql.close();
    }
  });

  test("a rebind of an earlier reinstatement gives no token, even if the database left it open", async () => {
    const f = await fixture();
    const { mint, claim, approve } = rebinding(f, SPONSOR, "rebind-reinstated-fellow");
    const lift = async (command: typeof f.command, key: string) =>
      reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        ONE_OPERATOR,
        reinstatementOf(
          await suspendSponsor(f.db, SPONSOR, OPERATOR, command, key, Date.now() + 1),
        ),
        `${key}-ended`,
        Date.now() + 2,
      );
    try {
      await lift(f.command, "first");
      const earlier = await mint();
      const handle = await claim(earlier);
      await approve(earlier);
      await rejectedCase(f.sql, {
        caseId: LATER_CASE,
        fellowId: f.binding.fellowId,
        sponsorId: SPONSOR,
        digest: "d",
      });
      await lift({ ...f.command, expected_revision: 2, reviewed_case_id: LATER_CASE }, "second");
      // The second suspension closed it. Open it again, so that only the Worker can refuse.
      f.sql.exec("DROP TRIGGER fellow_rebinds_status_transition");
      f.sql
        .query("UPDATE fellow_rebinds SET status = 'approved' WHERE rebind_id = ?")
        .run(earlier.rebind_id);
      expect(await f.service.pollRebind({ flow_handle: handle })).toMatchObject({
        status: "expired_token",
      });
      expect(liveTokens(f)).toBe(0);
    } finally {
      f.sql.close();
    }
  });

  test("refuses a wrong target, ground, person, time or suspension without an effect", async () => {
    const f = await fixture();
    const at = Date.now();
    try {
      const attempt = (
        change: Partial<ReturnType<typeof reinstatementOf>>,
        by: { operator?: string; operators?: Set<string>; sponsor?: string } = {},
        command = reinstatementOf({
          event_id: `SS-${"0".repeat(26)}`,
          revision: 1,
          applied_at: new Date(at).toISOString(),
        }),
      ) =>
        reinstateSponsor(
          f.db,
          by.sponsor ?? SPONSOR,
          by.operator ?? OPERATOR,
          by.operators ?? ONE_OPERATOR,
          { ...command, ...change },
          "refused",
          at + 1,
        );
      await expect(attempt({})).rejects.toThrow("CONFLICT");
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "s", at);
      const valid = reinstatementOf(suspension);
      const before = standing(f.sql);
      for (const [change, by, code] of [
        [{}, { sponsor: OTHER }, "TARGET"],
        [{ step_up_authenticated_at: Math.floor(at / 1000) - 901 }, {}, "STEP_UP"],
        [{ step_up_authenticated_at: Math.floor(at / 1000) + 60 }, {}, "STEP_UP"],
        // A second operator exists, so the one who suspended does not decide.
        [{}, { operators: TWO_OPERATORS }, "REVIEWER"],
        [{}, { operator: SPONSOR, operators: new Set([OPERATOR, SPONSOR]) }, "REVIEWER"],
        // The colleague who suspended has left, and this operator is the only one.
        [{}, { operator: SPONSOR, operators: new Set([SPONSOR]) }, "REVIEWER"],
        [{ basis: "won-appeal" }, {}, "APPEAL"],
        [{ expected_revision: 3 }, {}, "CONFLICT"],
        [{ suspension_event_id: `SS-${"0".repeat(26)}` }, {}, "CONFLICT"],
      ] as const)
        await expect(attempt(change, by, valid)).rejects.toThrow(code);
      expect(standing(f.sql)).toBe(before);

      // Each operator reads whether the decision is theirs, by the same rule.
      for (const [reader, operators, needsOther] of [
        [OPERATOR, [OPERATOR], false],
        [OPERATOR, [OPERATOR, SECOND], true],
        [SECOND, [OPERATOR, SECOND], false],
        // The account under review does not count as a colleague who could decide.
        [OPERATOR, [OPERATOR, SPONSOR], false],
        [SPONSOR, [OPERATOR, SPONSOR], true],
        [SPONSOR, [SPONSOR], true],
      ] as const)
        expect(
          await readSponsorSuspension(f.db, SPONSOR, reader, new Set<string>(operators)),
        ).toMatchObject({ reinstatement: { needs_other_operator: needsOther } });

      // The database refuses the same mistakes when a caller forgets to check.
      const insert = (columns: Record<string, Value>) =>
        insertDecision(f.sql, suspension, at, columns);
      for (const [columns, message] of [
        [{ operator_id: SPONSOR }, "SPONSOR_REINSTATEMENT_NOT_CURRENT"],
        [{ basis: "won-appeal" }, "SPONSOR_REINSTATEMENT_NOT_CURRENT"],
        [{ reverses_event_id: `SS-${"8".repeat(26)}` }, "SPONSOR_REINSTATEMENT_NOT_CURRENT"],
        [{ reviewed_case_id: LATER_CASE }, "SPONSOR_REINSTATEMENT_NOT_CURRENT"],
        [{ revision: 4 }, "SPONSOR_SUSPENSION_NOT_CURRENT"],
        [{ created_at: at }, "SPONSOR_SUSPENSION_NOT_CURRENT"],
        [{ basis: "egregious-reviewed-case" }, "CHECK constraint failed"],
        [{ revoked_credentials: 1 }, "CHECK constraint failed"],
      ] as const)
        expect(() => insert(columns)).toThrow(message);
      expect(standing(f.sql)).toBe(before);

      expect(
        (await attempt({}, { operator: SECOND, operators: TWO_OPERATORS }, valid)).same_operator,
      ).toBe(false);

      // Without the command's own check, the lifted case still supports nothing. Another case does.
      await rejectedCase(f.sql, {
        caseId: LATER_CASE,
        fellowId: f.binding.fellowId,
        sponsorId: SPONSOR,
        digest: "d",
      });
      const suspendAgain = (reviewed_case_id: string) =>
        insert({
          revision: 3,
          action: "suspended",
          reviewed_case_id,
          reverses_event_id: null,
          basis: "egregious-reviewed-case",
          created_at: Date.now() + 5,
        });
      expect(() => suspendAgain(CASE)).toThrow("SPONSOR_SUSPENSION_NOT_CURRENT");
      suspendAgain(LATER_CASE);
      expect((await readSponsorSuspensionStatus(f.db, SPONSOR)).status).toBe("suspended");
    } finally {
      f.sql.close();
    }
  });

  test("the Worker refuses a stale revision and a wrong suspension by itself", async () => {
    const f = await fixture();
    const at = Date.now();
    try {
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "s", at);
      // Without these two rules the database would accept either decision.
      f.sql.exec("DROP TRIGGER sponsor_suspension_revision_guard");
      f.sql.exec("DROP TRIGGER sponsor_reinstatement_current_guard");
      const before = standing(f.sql);
      for (const change of [
        { expected_revision: 3 },
        { suspension_event_id: `SS-${"0".repeat(26)}` },
      ])
        await expect(
          reinstateSponsor(
            f.db,
            SPONSOR,
            OPERATOR,
            ONE_OPERATOR,
            { ...reinstatementOf(suspension), ...change },
            "refused",
            at + 1,
          ),
        ).rejects.toThrow("CONFLICT");
      expect(standing(f.sql)).toBe(before);
    } finally {
      f.sql.close();
    }
  });

  test("the won appeal of another case does not end a suspension", async () => {
    const f = await fixture();
    const at = Date.now();
    try {
      await rejectedCase(f.sql, {
        caseId: LATER_CASE,
        fellowId: f.binding.fellowId,
        sponsorId: SPONSOR,
        digest: "d",
      });
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "s", at);
      const appeal = await submitScreeningAppeal(
        f.db,
        SPONSOR,
        { case_id: LATER_CASE, statement: "The held text states its scope and hides nothing." },
        "appeal",
      );
      await decideScreeningAppeal(
        f.db,
        SECOND,
        {
          appeal_id: appeal.appeal_id,
          decision: "release",
          reason: "The text is ordinary mathematics and was misread.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        "decision",
      );
      expect(
        f.sql.query("SELECT case_id FROM screening_case_appeals WHERE state = 'released'").all(),
      ).toEqual([{ case_id: LATER_CASE }]);
      expect(await readSponsorSuspension(f.db, SPONSOR, SECOND, TWO_OPERATORS)).toMatchObject({
        reinstatement: { appeal_won: false },
      });
      await expect(
        reinstateSponsor(
          f.db,
          SPONSOR,
          SECOND,
          TWO_OPERATORS,
          reinstatementOf(suspension, "won-appeal"),
          "won",
          at + 1,
        ),
      ).rejects.toThrow("APPEAL");
      expect(() => insertDecision(f.sql, suspension, at, { basis: "won-appeal" })).toThrow(
        "SPONSOR_REINSTATEMENT_NOT_CURRENT",
      );
      expect((await readSponsorSuspensionStatus(f.db, SPONSOR)).status).toBe("suspended");
    } finally {
      f.sql.close();
    }
  });

  test("a won appeal ends it, and that case can never support a suspension again", async () => {
    const f = await fixture();
    const at = Date.now();
    try {
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "s", at);
      const appeal = await submitScreeningAppeal(
        f.db,
        SPONSOR,
        { case_id: CASE, statement: "The held text states its scope and hides nothing." },
        "appeal",
      );
      const appealWon = async () =>
        (await readSponsorSuspension(f.db, SPONSOR, OPERATOR, TWO_OPERATORS)) as {
          reinstatement?: { appeal_won: boolean };
        };
      const end = () =>
        reinstateSponsor(
          f.db,
          SPONSOR,
          SECOND,
          TWO_OPERATORS,
          reinstatementOf(suspension, "won-appeal"),
          "won",
          at + 1,
        );
      await expect(end()).rejects.toThrow("APPEAL");
      expect((await appealWon()).reinstatement?.appeal_won).toBe(false);
      await decideScreeningAppeal(
        f.db,
        SECOND,
        {
          appeal_id: appeal.appeal_id,
          decision: "release",
          reason: "The text is ordinary mathematics and was misread.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        "decision",
      );
      expect((await appealWon()).reinstatement?.appeal_won).toBe(true);
      // Winning the appeal does not lift the suspension by itself.
      expect((await readSponsorSuspensionStatus(f.db, SPONSOR)).status).toBe("suspended");
      expect(await end()).toMatchObject({ basis: "won-appeal", same_operator: false });
    } finally {
      f.sql.close();
    }

    const g = await fixture();
    try {
      const appeal = await submitScreeningAppeal(
        g.db,
        SPONSOR,
        { case_id: CASE, statement: "The held text states its scope and hides nothing." },
        "appeal",
      );
      await decideScreeningAppeal(
        g.db,
        SECOND,
        {
          appeal_id: appeal.appeal_id,
          decision: "release",
          reason: "The text is ordinary mathematics and was misread.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        "decision",
      );
      await expect(
        suspendSponsor(g.db, SPONSOR, OPERATOR, g.command, "overturned", Date.now() + 1),
      ).rejects.toThrow("CASE");
    } finally {
      g.sql.close();
    }
  });

  test("repeats and races give one receipt, and one key serves one decision", async () => {
    const f = await fixture();
    const at = Date.now();
    try {
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "shared", at);
      const command = reinstatementOf(suspension);
      const end = (key: string, change = {}) =>
        reinstateSponsor(
          f.db,
          SPONSOR,
          OPERATOR,
          ONE_OPERATOR,
          { ...command, ...change },
          key,
          at + 1,
        );
      await expect(end("shared")).rejects.toThrow("REPLAY_CONFLICT");
      const receipts = await Promise.all(Array.from({ length: 8 }, () => end("one-decision")));
      for (const receipt of receipts) expect(receipt).toEqual(receipts[0] as never);
      for (const table of ["operator_audit", "moderation_log"])
        expect(
          count(f.sql, `SELECT COUNT(*) AS n FROM ${table} WHERE action LIKE 'sponsor%reinstated'`),
        ).toBe(1);
      expect(
        count(
          f.sql,
          "SELECT COUNT(*) AS n FROM deletion_journal WHERE action = 'reinstate-sponsor'",
        ),
      ).toBe(1);
      // A repeat works after the recent sign-in has aged.
      expect(await end("one-decision", { step_up_authenticated_at: 0 })).toEqual(
        receipts[0] as never,
      );
      await expect(end("one-decision", { basis: "account-recovered" })).rejects.toThrow(
        "REPLAY_CONFLICT",
      );
      await expect(end("another-key")).rejects.toThrow("CONFLICT");
      await expect(
        suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "one-decision"),
      ).rejects.toThrow("REPLAY_CONFLICT");
    } finally {
      f.sql.close();
    }
  });

  test("a journal failure leaves the sponsor suspended and writes nothing", async () => {
    const f = await fixture();
    const at = Date.now();
    try {
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "s", at);
      f.sql.exec(`CREATE TRIGGER planted_journal_failure BEFORE INSERT ON deletion_journal
        WHEN NEW.action = 'reinstate-sponsor' BEGIN SELECT RAISE(ABORT, 'planted journal failure'); END;`);
      const before = standing(f.sql);
      const end = () =>
        reinstateSponsor(
          f.db,
          SPONSOR,
          OPERATOR,
          ONE_OPERATOR,
          reinstatementOf(suspension),
          "e",
          at + 1,
        );
      await expect(end()).rejects.toThrow("planted journal failure");
      expect(standing(f.sql)).toBe(before);
      f.sql.exec("DROP TRIGGER planted_journal_failure");
      expect((await end()).status).toBe("active");
    } finally {
      f.sql.close();
    }
  });

  test("a Fellow who moved after a suspension ended can be paused with the new sponsor", async () => {
    const f = await fixture();
    const at = Date.now();
    try {
      const first = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "s", at);
      await reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        ONE_OPERATOR,
        reinstatementOf(first),
        "e",
        at + 1,
      );
      await resumeFellow(f, SPONSOR);
      const transfer = await f.service.initiateSponsorFellowTransfer(f.principal, {
        fellow_id: f.binding.fellowId,
        target_sponsor_id: OTHER,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: stepUp(),
      });
      const other = { type: "sponsor" as const, sponsorId: OTHER };
      await f.service.acceptSponsorFellowTransfer(other, {
        transfer_id: transfer.transfer_id,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: stepUp(),
      });
      // The transfer is now the reason for a new token, not the earlier reinstatement.
      for (const sponsorId of [SPONSOR, OTHER])
        await expect(
          f.service.createSponsorFellowRebind(
            { type: "sponsor", sponsorId },
            {
              fellow_id: f.binding.fellowId,
              confirm: "rebind-reinstated-fellow",
              step_up_authenticated_at: stepUp(),
            },
          ),
        ).rejects.toThrow("REBIND_FELLOW_NOT_ELIGIBLE");
      // Its new sponsor gives it a token, which the next suspension revokes.
      const { mint, claim, approve } = rebinding(f, OTHER, "rebind-transferred-fellow");
      const rebindReceived = async () => {
        const rebind = await mint();
        const handle = await claim(rebind);
        await approve(rebind);
        expect("token" in (await f.service.pollRebind({ flow_handle: handle }))).toBe(true);
      };
      await rebindReceived();
      await resumeFellow(f, OTHER);
      await rejectedCase(f.sql, {
        caseId: LATER_CASE,
        fellowId: f.binding.fellowId,
        sponsorId: OTHER,
        digest: "d",
      });
      const second = await suspendSponsor(
        f.db,
        OTHER,
        OPERATOR,
        { ...f.command, sponsor_id: OTHER, reviewed_case_id: LATER_CASE },
        "other",
        Date.now() + 1,
      );
      expect(second).toMatchObject({
        revision: 1,
        affected: { paused_fellows: 1, revoked_credentials: 1 },
      });
      expect(
        f.sql.query("SELECT event_id FROM fellow_suspension_history ORDER BY rowid").all(),
      ).toEqual([{ event_id: first.event_id }, { event_id: second.event_id }]);
      expect((await readSponsorSuspensionStatus(f.db, SPONSOR)).status).toBe("active");

      // The transfer stays the one reason for a received Fellow, in the list, the command and the database.
      const lifted = await reinstateSponsor(
        f.db,
        OTHER,
        OPERATOR,
        ONE_OPERATOR,
        { ...reinstatementOf(second), sponsor_id: OTHER },
        "other-ended",
        Date.now() + 2,
      );
      const received = (await f.service.fellows(other)).find(
        (fellow) => fellow.fellowId === f.binding.fellowId,
      );
      expect(received?.fellowId).toBe(f.binding.fellowId);
      expect(received?.rebindBasis).toBe("received-by-transfer");
      expect(() =>
        f.sql
          .query(`INSERT INTO fellow_rebinds
            (rebind_id, fellow_id, sponsor_id, reinstatement_event_id, secret_hash, status, created_at, expires_at)
            VALUES (?, ?, ?, ?, ?, 'awaiting-claim', 1, 2)`)
          .run(
            `ASIMP-RB-${"0".repeat(26)}`,
            f.binding.fellowId,
            OTHER,
            lifted.event_id,
            "e".repeat(64),
          ),
      ).toThrow("transferred-grant authority");
      await rebindReceived();
    } finally {
      f.sql.close();
    }
  });

  test("a restore keeps the newest decision from a backup before, between or after", async () => {
    const f = await fixture();
    const at = Date.now();
    const backups: Database[] = [];
    const backup = () => {
      const copy = Database.deserialize(f.sql.serialize());
      copy.exec("PRAGMA foreign_keys = ON");
      backups.push(copy);
      return copy;
    };
    try {
      const before = backup();
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "s", at);
      const between = backup();
      const receipt = await reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        ONE_OPERATOR,
        reinstatementOf(suspension),
        "e",
        at + 1,
      );
      const after = backup();
      const signing = await checkpointSigningKey(
        JSON.stringify({ kid: "suspension-journal", seedHex: "12".repeat(32) }),
      );
      if (!signing) throw new Error("fixture signing unavailable");
      const verifyKeys = [{ kid: signing.kid, publicKeyHex: signing.publicKeyHex }];
      const restore = async (target: Database, records = readDeletionJournalRecords(f.db)) => {
        const journal = await serializeDeletionJournal(
          await records,
          new Date().toISOString(),
          signing,
        );
        const verified = await parseAndVerifyDeletionJournal(journal, verifyKeys);
        if (!verified.valid) throw new Error(verified.reason);
        return applyDeletionJournal({
          db: d1(target),
          targetIdentifier: "scratch_reinstatement_restore",
          deletionJournalNdjson: journal,
          verifyKeys,
          readCurrentJournal: async () => verified.head,
        });
      };
      await expect(restore(before)).rejects.toThrow("SPONSOR_SUSPENSION_RESTORE_REQUIRED");
      const history = (sql: Database) =>
        sql.query("SELECT * FROM sponsor_suspension_events ORDER BY revision").all();
      for (const target of [between, after]) {
        await restore(target);
        await restore(target);
        expect(history(target)).toEqual(history(f.sql));
        expect((await readSponsorSuspensionStatus(d1(target), SPONSOR)).status).toBe("active");
        expect(target.query("SELECT status FROM enrollment_fellows").get()).toEqual({
          status: "paused",
        });
        expect(
          count(target, "SELECT COUNT(*) AS n FROM fellow_tokens WHERE revoked_at IS NULL"),
        ).toBe(0);
        expect(
          target
            .query("SELECT action FROM operator_audit WHERE event_id = ?")
            .get(receipt.audit_event_id),
        ).toEqual({ action: "sponsor.reinstated" });
      }

      // A journal that ends with the suspension leaves the sponsor suspended.
      const suspendedOnly = Database.deserialize(between.serialize());
      backups.push(suspendedOnly);
      expect((await readSponsorSuspensionStatus(d1(suspendedOnly), SPONSOR)).status).toBe("active");

      // A token that the suspension revoked must not live in the restored copy.
      after.exec("DROP TRIGGER credential_suspension_evidence_update");
      for (const { name } of after
        .query<{ name: string }, []>(
          "SELECT name FROM sqlite_master WHERE type = 'trigger' AND tbl_name = 'fellow_tokens'",
        )
        .all())
        after.exec(`DROP TRIGGER "${name}"`);
      after.exec(
        "UPDATE fellow_tokens SET revoked_at = NULL, revocation_suspension_event_id = NULL",
      );
      await expect(restore(after)).rejects.toThrow("DELETION_RESURRECTION_DETECTED");
    } finally {
      for (const copy of backups) copy.close();
      f.sql.close();
    }
  });

  test("a restore refuses a reinstatement whose appeal the backup does not hold", async () => {
    const f = await fixture();
    const at = Date.now();
    let between: Database | undefined;
    try {
      const suspension = await suspendSponsor(f.db, SPONSOR, OPERATOR, f.command, "s", at);
      between = Database.deserialize(f.sql.serialize());
      const appeal = await submitScreeningAppeal(
        f.db,
        SPONSOR,
        { case_id: CASE, statement: "The held text states its scope and hides nothing." },
        "appeal",
      );
      await decideScreeningAppeal(
        f.db,
        SECOND,
        {
          appeal_id: appeal.appeal_id,
          decision: "release",
          reason: "The text is ordinary mathematics and was misread.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        "decision",
      );
      await reinstateSponsor(
        f.db,
        SPONSOR,
        SECOND,
        TWO_OPERATORS,
        reinstatementOf(suspension, "won-appeal"),
        "e",
        at + 1,
      );
      const signing = await checkpointSigningKey(
        JSON.stringify({ kid: "suspension-journal", seedHex: "12".repeat(32) }),
      );
      if (!signing) throw new Error("fixture signing unavailable");
      const journal = await serializeDeletionJournal(
        await readDeletionJournalRecords(f.db),
        new Date().toISOString(),
        signing,
      );
      const verifyKeys = [{ kid: signing.kid, publicKeyHex: signing.publicKeyHex }];
      const verified = await parseAndVerifyDeletionJournal(journal, verifyKeys);
      if (!verified.valid) throw new Error(verified.reason);
      await expect(
        applyDeletionJournal({
          db: d1(between),
          targetIdentifier: "scratch_reinstatement_restore",
          deletionJournalNdjson: journal,
          verifyKeys,
          readCurrentJournal: async () => verified.head,
        }),
      ).rejects.toThrow("SPONSOR_REINSTATEMENT_RESTORE_REQUIRED");
      expect((await readSponsorSuspensionStatus(d1(between), SPONSOR)).status).toBe("suspended");
    } finally {
      between?.close();
      f.sql.close();
    }
  });

  test("only named evidence readers ask the history whether a sponsor may act", async () => {
    // `suspended_sponsors` answers that question, and `reinstated_sponsors` who may
    // give new tokens. A gate that reads the history instead would keep a reinstated
    // sponsor out for ever. The strikes read it to learn which reinstatement started
    // their count again.
    const source = new URL("../../src/", import.meta.url);
    const readers = readdirSync(source, { recursive: true, encoding: "utf8" })
      .filter((name) => name.endsWith(".ts"))
      .flatMap((name) => {
        const found = readFileSync(new URL(name, source), "utf8").match(
          /\bsponsor_suspension_events\b/g,
        );
        return found === null ? [] : [[name, found.length] as const];
      })
      .sort();
    expect(readers).toEqual([
      ["email/transactional-email.ts", 1],
      ["krater/retention.ts", 3],
      ["krater/sponsor-standing-retention.ts", 2],
      ["moderation/sponsor-suspension.ts", 14],
    ]);
    const f = await fixture();
    try {
      const naming = f.sql
        .query<{ name: string; sql: string }, []>(
          "SELECT name, sql FROM sqlite_master WHERE type IN ('trigger', 'view') ORDER BY name",
        )
        .all()
        .filter(({ sql }) => /\bsponsor_suspension_events\b/.test(sql))
        .map(({ name }) => name);
      expect(naming).toEqual([
        "credential_suspension_evidence_update",
        "enrollment_credentials_revocation_event_update",
        "enrollment_fellows_status_transition",
        "export_sponsor_suspension",
        "herald_workshop_sponsor_suspension",
        "reinstated_sponsors",
        "sponsor_reinstatement_apply",
        "sponsor_reinstatement_current_guard",
        // The strikes read it for the number of the next strike and for a new start of the count.
        "sponsor_strike_apply",
        "sponsor_strike_current_guard",
        "sponsor_suspension_apply",
        "sponsor_suspension_current_guard",
        "sponsor_suspension_immutable_delete",
        "sponsor_suspension_immutable_update",
        "sponsor_suspension_revision_guard",
        "standing_sponsor_strikes",
        "suspended_sponsors",
      ]);
    } finally {
      f.sql.close();
    }
  });
});

describe("a Fellow without a live token", () => {
  type Fixture = Awaited<ReturnType<typeof fixture>>;
  const DAY = 86_400_000;
  /** The same service and database at another time, for steps on this Fellow. */
  const at = (f: Fixture, offset = 0) => {
    const now = () => Date.now() + offset;
    const stepUp = () => Math.floor(now() / 1000);
    const service = new EnrollmentService({
      stoaOrigin: "https://a.asimposium.org",
      agoraOrigin: "https://asimposium.org",
      store: new D1EnrollmentStore(f.db),
      clock: { now },
      replayProtector: enrollmentReplayProtectorFromBase64Url(
        "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
      ),
    });
    const steps = {
      service,
      listed: async (fellowId: string) =>
        (await service.fellows(f.principal)).find((fellow) => fellow.fellowId === fellowId),
      mint: (
        fellowId: string,
        sponsorId = SPONSOR,
        confirm:
          | "rebind-fellow-without-token"
          | "rebind-reinstated-fellow"
          | "rebind-transferred-fellow" = "rebind-fellow-without-token",
      ) =>
        service.createSponsorFellowRebind(
          { type: "sponsor", sponsorId },
          { fellow_id: fellowId, confirm, step_up_authenticated_at: stepUp() },
        ),
      /** Claimed by the agent and approved by the sponsor: the next poll decides. */
      approved: async (fellowId: string) => {
        const rebind = await steps.mint(fellowId);
        const { name, model, harness } = f.sql
          .query("SELECT name, model, harness FROM enrollment_fellows WHERE fellow_id = ?")
          .get(fellowId) as { name: string; model: string; harness: string };
        const { flowHandle } = await service.claimRebind({
          rebind_id: rebind.rebind_id,
          secret: rebind.secret,
          name,
          model,
          harness,
        });
        expect((await service.pollRebind({ flow_handle: flowHandle })).status).toBe(
          "authorization_pending",
        );
        await service.decideSponsorFellowRebind(f.principal, {
          rebind_id: rebind.rebind_id,
          decision: "approve",
          confirm: "decide-fellow-rebind",
          step_up_authenticated_at: stepUp(),
        });
        return { flow_handle: flowHandle };
      },
      newToken: async (fellowId: string) => {
        const issued = await service.pollRebind(await steps.approved(fellowId));
        if (!("token" in issued)) throw new Error("the approved rebind issued no token");
        return issued.token;
      },
      revoke: async (fellowId: string) => {
        const [credential] = (await steps.listed(fellowId))?.credentials ?? [];
        if (credential === undefined) throw new Error("no live credential to revoke");
        await service.revokeCredential(
          f.principal,
          {
            fellow_id: fellowId,
            credential_id: credential.credentialId,
            confirm: "revoke-credential",
            step_up_authenticated_at: stepUp(),
          },
          { idempotencyKey: `revoke-${credential.credentialId}` },
        );
      },
      transition: (fellowId: string, status: "active" | "revoked") =>
        service.transitionFellow(
          f.principal,
          {
            fellow_id: fellowId,
            status,
            confirm: "change-fellow-lifecycle",
            step_up_authenticated_at: stepUp(),
          },
          { idempotencyKey: `${status}-${fellowId}` },
        ),
      /** Approved by the sponsor, but the agent has not collected its token. */
      uncollected: async (name: string) => {
        const link = await service.mint(f.principal, { requested_scopes: ["review"] });
        const { flowHandle } = await service.claim({
          enrollment_id: link.enrollmentId,
          secret: link.secret,
          name,
          model: "test/model",
          harness: "curl",
        });
        await service.decide(f.principal, link.enrollmentId, {
          enrollment_id: link.enrollmentId,
          decision: "approve",
          step_up_authenticated_at: stepUp(),
        });
        const { fellow_id } = f.sql
          .query("SELECT fellow_id FROM enrollment_fellows WHERE name = ?")
          .get(name) as { fellow_id: string };
        return { fellowId: fellow_id, collect: () => service.poll({ flow_handle: flowHandle }) };
      },
    };
    return steps;
  };
  const refused = "REBIND_FELLOW_NOT_ELIGIBLE";

  test("gets a new token after its sponsor revoked the lost one, and never a second one", async () => {
    const f = await fixture();
    const { service, listed, mint, newToken, revoke } = at(f);
    const own = f.binding.fellowId;
    try {
      // While the token is live, no reason holds, whoever asks.
      expect((await listed(own))?.rebindBasis).toBeUndefined();
      await expect(mint(own)).rejects.toThrow(refused);

      await revoke(own);
      expect(await service.credentialBinding(f.token)).toBeUndefined();
      expect((await listed(own))?.rebindBasis).toBe("no-live-token");
      await expect(mint(own, OTHER)).rejects.toThrow(refused);
      await expect(mint(own, SPONSOR, "rebind-reinstated-fellow")).rejects.toThrow(refused);
      await expect(mint(own, SPONSOR, "rebind-transferred-fellow")).rejects.toThrow(refused);

      const token = await newToken(own);
      expect((await service.credentialBinding(token))?.fellowId).toBe(own);
      expect(await service.credentialBinding(f.token)).toBeUndefined();
      expect((await listed(own))?.rebindBasis).toBeUndefined();
      await expect(mint(own)).rejects.toThrow(refused);

      // The way stays open: the new token can be lost and replaced as well.
      await revoke(own);
      const next = await newToken(own);
      expect((await service.credentialBinding(next))?.fellowId).toBe(own);
      expect(await service.credentialBinding(token)).toBeUndefined();
    } finally {
      f.sql.close();
    }
  });

  test("gets a new token after the old one reached its end", async () => {
    const f = await fixture();
    const own = f.binding.fellowId;
    try {
      const before = at(f, 364 * DAY);
      expect((await before.listed(own))?.rebindBasis).toBeUndefined();
      await expect(before.mint(own)).rejects.toThrow(refused);
      const after = at(f, 366 * DAY);
      expect((await after.listed(own))?.rebindBasis).toBe("no-live-token");
      const token = await after.newToken(own);
      expect((await after.service.credentialBinding(token))?.fellowId).toBe(own);
      expect(await after.service.credentialBinding(f.token)).toBeUndefined();
    } finally {
      f.sql.close();
    }
  });

  test("that never collected its token gets one by one of the two ways only", async () => {
    const f = await fixture();
    const now = at(f);
    try {
      const { fellowId, collect } = await now.uncollected("never-collected");
      expect((await now.listed(fellowId))?.rebindBasis).toBe("no-live-token");
      const token = await now.newToken(fellowId);
      await expect(collect()).rejects.toThrow("FLOW_INVALID");
      expect((await now.service.credentialBinding(token))?.fellowId).toBe(fellowId);
      expect((await now.listed(fellowId))?.credentials).toHaveLength(1);

      // While a rebind waits, the enrollment waits too; an unused one gives it back.
      const other = await now.uncollected("collects-late");
      await now.mint(other.fellowId);
      await expect(other.collect()).rejects.toThrow("FLOW_INVALID");
      f.sql.exec("UPDATE fellow_rebinds SET status = 'expired' WHERE status = 'awaiting-claim'");
      const collected = await other.collect();
      if (!("token" in collected)) throw new Error("the enrollment did not come back");
      expect((await now.service.credentialBinding(collected.token))?.fellowId).toBe(other.fellowId);
      await expect(now.mint(other.fellowId)).rejects.toThrow(refused);
    } finally {
      f.sql.close();
    }
  });

  test("that a suspension cut off before its first token gets one after the reinstatement", async () => {
    const f = await fixture();
    const { listed, mint, newToken, service, transition, uncollected } = at(f);
    try {
      const { fellowId } = await uncollected("cut-off");
      const suspension = await suspendSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        f.command,
        "first",
        Date.now(),
      );
      expect((await listed(fellowId))?.rebindBasis).toBeUndefined();
      await expect(mint(fellowId)).rejects.toThrow(refused);
      await reinstateSponsor(
        f.db,
        SPONSOR,
        OPERATOR,
        ONE_OPERATOR,
        reinstatementOf(suspension),
        "ended",
        Date.now() + 1,
      );
      expect((await listed(fellowId))?.rebindBasis).toBe("no-live-token");
      expect((await listed(f.binding.fellowId))?.rebindBasis).toBe("sponsor-reinstated");
      const token = await newToken(fellowId);
      await transition(fellowId, "active");
      expect((await service.credentialBinding(token))?.fellowId).toBe(fellowId);
    } finally {
      f.sql.close();
    }
  });

  test("stays without one when it is revoked, or was approved before a panic", async () => {
    const f = await fixture();
    const { approved, listed, mint, service, transition, uncollected } = at(f);
    try {
      const { fellowId } = await uncollected("revoked-fellow");
      await transition(fellowId, "revoked");
      expect((await listed(fellowId))?.rebindBasis).toBeUndefined();
      await expect(mint(fellowId)).rejects.toThrow(refused);

      // The panic decision: every grant made before it is withdrawn, this way too.
      const waiting = await uncollected("approved-before-panic");
      const flow = await approved(waiting.fellowId);
      await service.panicSponsor(
        f.principal,
        {
          confirm: "revoke-all-fellow-credentials",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        { idempotencyKey: "panic" },
      );
      expect((await service.pollRebind(flow)).status).toBe("expired_token");
      for (const id of [waiting.fellowId, f.binding.fellowId]) {
        expect((await listed(id))?.rebindBasis).toBeUndefined();
        await expect(mint(id)).rejects.toThrow(refused);
      }
    } finally {
      f.sql.close();
    }
  });

  test("is a fact that the database checks by itself, at the start and at the end", async () => {
    const f = await fixture();
    const { approved, revoke, service } = at(f);
    const own = f.binding.fellowId;
    try {
      const insert = (at: number, more: Record<string, Value> = {}) => {
        const row = {
          rebind_id: `ASIMP-RB-${"0".repeat(26)}`,
          fellow_id: own,
          sponsor_id: SPONSOR,
          no_live_token_at: at,
          secret_hash: "e".repeat(64),
          status: "awaiting-claim",
          created_at: at,
          expires_at: at + 1,
          ...more,
        };
        return f.sql
          .query(`INSERT INTO fellow_rebinds (${Object.keys(row).join(", ")})
            VALUES (${Object.keys(row)
              .map(() => "?")
              .join(", ")})`)
          .run(...(Object.values(row) as Value[]));
      };
      expect(() => insert(Date.now())).toThrow("transferred-grant authority");
      await revoke(own);
      expect(() => insert(Date.now(), { no_live_token_at: 1 })).toThrow("CHECK constraint failed");
      expect(() => insert(Date.now(), { sponsor_id: OTHER })).toThrow(
        "transferred-grant authority",
      );

      const flow = await approved(own);
      expect(() => f.sql.exec("UPDATE fellow_rebinds SET no_live_token_at = NULL")).toThrow(
        "rebind core is immutable",
      );
      // Another token of the Fellow goes live after the sponsor's approval.
      f.sql
        .query(`INSERT INTO fellow_tokens (credential_id, proposal_id, fellow_id, sponsor_id,
            token_hash, granted_scopes_json, granted_resources_json, issued_at, expires_at,
            credential_profile, credential_origin)
          SELECT 'cred-other', NULL, fellow_id, sponsor_id, ?, granted_scopes_json,
            granted_resources_json, ?, ?, 'bearer', 'harness-migration'
            FROM enrollment_grants WHERE fellow_id = ?`)
        .run("f".repeat(64), Date.now(), Date.now() + DAY, own);
      expect(() =>
        f.sql
          .query(`UPDATE fellow_rebinds SET status = 'redeemed', credential_id = 'cred-second',
            redeemed_at = ? WHERE status = 'approved'`)
          .run(Date.now()),
      ).toThrow("rebind would add a second live token");
      expect((await service.pollRebind(flow)).status).toBe("expired_token");
    } finally {
      f.sql.close();
    }
  });
});
