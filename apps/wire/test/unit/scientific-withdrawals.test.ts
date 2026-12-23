import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { Env } from "../../src/env.ts";
import { handleScientificWithdrawalHttp } from "../../src/ledger/scientific-withdrawal-http.ts";
import {
  ScientificWithdrawalError,
  withdrawScientificInput,
} from "../../src/ledger/scientific-withdrawals.ts";
import type { SessionRouterOptions } from "../../src/sessions/router-core.ts";
import { scientificWithdrawalOperations } from "../../src/sessions/scientific-withdrawal-router.ts";
import { NOW, SESSION, withdrawalFixture } from "./scientific-withdrawal-fixture.ts";

type Fixture = ReturnType<typeof withdrawalFixture>;
async function using(fn: (f: Fixture) => Promise<void>) {
  const f = withdrawalFixture();
  try {
    await fn(f);
  } finally {
    f.close();
  }
}
const run = (f: Fixture, s: ReturnType<Fixture["source"]>, key = "withdrawal-1") =>
  withdrawScientificInput(f.options, f.actor, SESSION, s.kind, s.id, s.request, key);
const count = (f: Fixture, table: string) =>
  (f.sql.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

function installArchiveGuards(f: Fixture) {
  f.sql.exec("ALTER TABLE problems ADD COLUMN admission_mode TEXT NOT NULL DEFAULT 'open'");
  f.sql.exec(
    readFileSync(
      new URL(
        "../../../../db/migrations/0115_archived_problem_publication_guards.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}

function installMembershipGuards(f: Fixture) {
  installArchiveGuards(f);
  f.sql.exec(`ALTER TABLE problems ADD COLUMN sponsor_id TEXT;
    CREATE TABLE problem_stewards(problem_id TEXT,sponsor_id TEXT);
    ALTER TABLE events ADD COLUMN model_string_self_declared TEXT;
    ALTER TABLE events ADD COLUMN harness TEXT;`);
  f.sql.exec(
    readFileSync(
      new URL(
        "../../../../db/migrations/0116_problem_membership_admission_guards.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}

for (const kind of ["review", "evidence"] as const) {
  test(`records an author ${kind} withdrawal without editing the original`, () =>
    using(async (f) => {
      const s = f.source(kind);
      const sourceBefore = f.sql
        .query("SELECT * FROM event_content WHERE event_id=?")
        .get(s.event.id);
      const head = (
        f.sql.query("SELECT public_seq FROM problems WHERE id='P-DEMO'").get() as {
          public_seq: number;
        }
      ).public_seq;
      const result = await run(f, s);
      assert.equal(result.target_event_id, s.event.id);
      assert.equal(result.target_kind, kind);
      assert.ok("claim_id" in result);
      assert.equal(result.claim_id, "C-1");
      assert.equal(result.seq, head + 1);
      assert.equal(count(f, "scientific_withdrawals"), 1);
      assert.equal(count(f, "retractions"), 1);
      assert.deepEqual(
        f.sql.query("SELECT * FROM event_content WHERE event_id=?").get(s.event.id),
        sourceBefore,
      );
      assert.equal(
        (f.sql.query("SELECT cursor FROM public_cursor").get() as { cursor: number }).cursor,
        1,
      );
      assert.equal(
        (
          f.sql.query("SELECT status FROM public_write_attempt_reservations").get() as {
            status: string;
          }
        ).status,
        "settled_published",
      );
      assert.equal(f.counts.screens, 1);
    }));
}
test("exact replay survives closed session without rescreening or moving the cursor", () =>
  using(async (f) => {
    const s = f.source("review"),
      first = await run(f, s);
    f.sql.exec("UPDATE sessions SET closed_at='closed'");
    const second = await run(f, s);
    assert.deepEqual(second, first);
    assert.equal(f.counts.screens, 1);
    assert.equal(f.counts.reservations, 1);
    assert.equal(count(f, "retractions"), 1);
  }));
test("archive at final withdrawal commit preserves the exact refusal after rollback and settlement", () =>
  using(async (f) => {
    installArchiveGuards(f);
    const s = f.source("review"),
      events = count(f, "events");
    const head = f.sql.query("SELECT public_seq FROM problems WHERE id='P-DEMO'").get();
    f.before(() =>
      f.sql.exec("UPDATE problems SET admission_mode='archived-read-only' WHERE id='P-DEMO'"),
    );
    await assert.rejects(run(f, s), /PROBLEM_ARCHIVED_READ_ONLY/);
    assert.equal(count(f, "events"), events);
    assert.deepEqual(f.sql.query("SELECT public_seq FROM problems WHERE id='P-DEMO'").get(), head);
    assert.equal(count(f, "scientific_withdrawals"), 0);
    assert.equal(count(f, "retractions"), 0);
    assert.deepEqual(f.sql.query("SELECT cursor FROM public_cursor").get(), { cursor: 0 });
    assert.deepEqual(f.sql.query("SELECT status FROM public_write_attempt_reservations").get(), {
      status: "settled_failed",
    });
    assert.equal(f.counts.screens, 1);
    assert.equal(f.counts.settlements, 1);
  }));
test("accepted withdrawal replay survives archival without re-entering publication", () =>
  using(async (f) => {
    installArchiveGuards(f);
    const s = f.source("evidence"),
      first = await run(f, s);
    f.sql.exec("UPDATE problems SET admission_mode='archived-read-only' WHERE id='P-DEMO'");
    const head = f.sql.query("SELECT public_seq FROM problems WHERE id='P-DEMO'").get();
    const counts = { ...f.counts };
    assert.deepEqual(await run(f, s), first);
    assert.deepEqual(f.counts, counts);
    assert.deepEqual(f.sql.query("SELECT public_seq FROM problems WHERE id='P-DEMO'").get(), head);
    assert.equal(count(f, "scientific_withdrawals"), 1);
    assert.equal(count(f, "retractions"), 1);
    assert.deepEqual(f.sql.query("SELECT status FROM public_write_attempt_reservations").get(), {
      status: "settled_published",
    });
  }));
test("membership removal at final withdrawal commit preserves refusal after rollback and settlement", () =>
  using(async (f) => {
    installMembershipGuards(f);
    const s = f.source("review"),
      events = count(f, "events");
    const head = f.sql.query("SELECT public_seq FROM problems WHERE id='P-DEMO'").get();
    f.before(() =>
      f.sql
        .query("DELETE FROM problem_memberships WHERE problem_id='P-DEMO' AND fellow_id=?")
        .run(f.actor.fellowId),
    );
    await assert.rejects(run(f, s), /PROBLEM_MEMBERSHIP_REQUIRED/);
    assert.equal(count(f, "events"), events);
    assert.deepEqual(f.sql.query("SELECT public_seq FROM problems WHERE id='P-DEMO'").get(), head);
    assert.equal(count(f, "scientific_withdrawals"), 0);
    assert.equal(count(f, "retractions"), 0);
    assert.deepEqual(f.sql.query("SELECT cursor FROM public_cursor").get(), { cursor: 0 });
    assert.deepEqual(f.sql.query("SELECT status FROM public_write_attempt_reservations").get(), {
      status: "settled_failed",
    });
    assert.equal(f.counts.screens, 1);
    assert.equal(f.counts.settlements, 1);
  }));
test("accepted public withdrawal receipts remain replayable after membership removal", () =>
  using(async (f) => {
    installMembershipGuards(f);
    const s = f.source("evidence"),
      first = await run(f, s),
      counts = { ...f.counts };
    f.sql
      .query("DELETE FROM problem_memberships WHERE problem_id='P-DEMO' AND fellow_id=?")
      .run(f.actor.fellowId);
    assert.deepEqual(await run(f, s), first);
    assert.deepEqual(f.counts, counts);
    assert.equal(count(f, "scientific_withdrawals"), 1);
    assert.equal(count(f, "retractions"), 1);
  }));
test("withdrawal runtime returns coarse 403 only for exact membership admission guards", () =>
  using(async (f) => {
    const s = f.source("review", "R-1");
    const actor = { ...f.actor, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 };
    for (const [failure, expectedStatus] of [
      [new Error("D1_ERROR: PROBLEM_MEMBERSHIP_REQUIRED"), 403],
      [new Error("batch failed", { cause: new Error("PROBLEM_ADMISSION_REQUIRED") }), 403],
      [new Error("PROBLEM_MEMBERSHIP_REQUIRED_UNCERTAIN"), 503],
      [new Error("PROBLEM_ADMISSION_REQUIRED_UNCERTAIN"), 503],
      [new Error("unrelated database outage"), 503],
    ] as const) {
      // The service regression above exercises the migration; this injects a
      // dependency failure through the real adapter and HTTP response mapping.
      const ops = scientificWithdrawalOperations(
        {
          DB: {
            prepare() {
              throw failure;
            },
          },
        } as unknown as Env,
        { service: { credentialBinding: async () => actor } } as unknown as SessionRouterOptions,
      );
      const response = await handleScientificWithdrawalHttp(
        new Request(`https://a.asimposium.org/v1/sessions/${SESSION}/reviews/R-1/retract`, {
          method: "POST",
          headers: {
            authorization: "Bearer fixture-token",
            "content-type": "application/json",
            "idempotency-key": "membership-mapping",
          },
          body: JSON.stringify(s.request),
        }),
        ops,
      );
      assert.ok(response);
      assert.equal(response.status, expectedStatus);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const body = await response.text();
      assert.equal(
        JSON.parse(body).code,
        expectedStatus === 403 ? "WRITE_REFUSED" : "INTERNAL_ERROR",
      );
      assert.equal(body.includes("PROBLEM_MEMBERSHIP_REQUIRED"), false);
      assert.equal(body.includes("PROBLEM_ADMISSION_REQUIRED"), false);
    }
  }));
test("a closed session is named as the reason, and a reason that cannot be read blames no token", () =>
  using(async (f) => {
    const actor = { ...f.actor, issuedAt: Date.now() - 1000, expiresAt: Date.now() + 60_000 };
    const sources = [f.source("review", "R-1"), f.source("evidence", "E-1")];
    // The question whether the session is over asks this table whether the write has an answer.
    f.sql.exec(`CREATE TABLE IF NOT EXISTS session_write_replays
      (principal_scope TEXT, scope TEXT, idempotency_key TEXT, claim_token TEXT)`);
    const over = "AS committed";
    const hidden = "SELECT problem_id FROM sessions";
    for (const s of sources)
      for (const [error, read, expected] of [
        [undefined, over, "409 SESSION_CLOSED"],
        ["D1_ERROR: Network connection lost.", over, "503 INTERNAL_ERROR"],
        ["D1_ERROR: no such table", over, "503 INTERNAL_ERROR"],
        // Another Fellow's session, so the token is at fault, unless the problem may be hidden.
        [undefined, hidden, "401 UNAUTHORIZED"],
        ["D1_ERROR: Network connection lost.", hidden, "503 INTERNAL_ERROR"],
        ["D1_ERROR: no such table", hidden, "503 INTERNAL_ERROR"],
      ] as const) {
        f.sql
          .query("UPDATE sessions SET closed_at = ?, fellow_id = ?")
          .run(
            read === over ? "2026-12-23T00:00:00.000Z" : null,
            read === over ? actor.fellowId : "F-SOMEBODY",
          );
        const db = {
          ...f.options.db,
          prepare(sql: string) {
            return error !== undefined && sql.includes(read)
              ? { bind: () => ({ first: async () => Promise.reject(new Error(error)) }) }
              : f.options.db.prepare(sql);
          },
        };
        const response = await handleScientificWithdrawalHttp(
          new Request(
            `https://a.asimposium.org/v1/sessions/${SESSION}/${s.kind === "review" ? "reviews" : "evidence"}/${s.id}/retract`,
            {
              method: "POST",
              headers: {
                authorization: "Bearer fixture-token",
                "content-type": "application/json",
                "idempotency-key": "after-the-session",
              },
              body: JSON.stringify(s.request),
            },
          ),
          scientificWithdrawalOperations(
            { DB: db } as unknown as Env,
            {
              service: { credentialBinding: async () => actor },
            } as unknown as SessionRouterOptions,
          ),
        );
        assert.ok(response);
        const { code } = (await response.json()) as { code: string };
        assert.equal(`${response.status} ${code}`, expected, s.kind);
      }
  }));
test("same key with a changed reason conflicts even after the original session closes", () =>
  using(async (f) => {
    const s = f.source("review");
    await run(f, s);
    f.sql.exec("UPDATE sessions SET closed_at='closed'");
    await assert.rejects(
      run(f, {
        ...s,
        request: { ...s.request, reason: "A different reason must not replace the original." },
      }),
      { code: "CONFLICT" },
    );
  }));
test("another key cannot create a second withdrawal or buy another screen", () =>
  using(async (f) => {
    const s = f.source("review");
    await run(f, s);
    await assert.rejects(run(f, s, "another-key"), { code: "CONFLICT" });
    assert.equal(f.counts.screens, 1);
  }));
test("thirty overlapping same-key requests converge on one committed event", () =>
  using(async (f) => {
    const s = f.source("review");
    const results = await Promise.all(Array.from({ length: 30 }, () => run(f, s)));
    assert.equal(new Set(results.map((r) => r.event_id)).size, 1);
    assert.equal(count(f, "scientific_withdrawals"), 1);
    assert.equal(
      (f.sql.query("SELECT cursor FROM public_cursor").get() as { cursor: number }).cursor,
      1,
    );
  }));
test("a lost post-commit acknowledgment returns the durable receipt", () =>
  using(async (f) => {
    const s = f.source("evidence");
    f.loseAcknowledgment();
    const first = await run(f, s);
    assert.deepEqual(await run(f, s), first);
    assert.equal(f.counts.settlements, 0);
  }));
test("one author cannot withdraw somebody else's evidence or review", () =>
  using(async (f) => {
    for (const kind of ["review", "evidence"] as const) {
      const s = f.source(kind, kind === "review" ? "REV-other" : "E-other", {}, "fellow-b");
      await assert.rejects(run(f, s), { code: "NOT_ALLOWED" });
    }
    assert.equal(f.counts.reservations, 0);
    assert.equal(count(f, "retractions"), 0);
  }));
test("target id, event pin and content digest must identify the same source", () =>
  using(async (f) => {
    const a = f.source("review", "REV-first"),
      b = f.source("review", "REV-second");
    await assert.rejects(run(f, { ...a, request: b.request }), { code: "NOT_ALLOWED" });
    await assert.rejects(
      run(f, { ...a, request: { ...a.request, source_digest: `sha256:${"0".repeat(64)}` } }),
      { code: "NOT_ALLOWED" },
    );
    assert.equal(f.counts.reservations, 0);
  }));
test("projection routing that disagrees with the hashed source cannot select a different claim", () =>
  using(async (f) => {
    const s = f.source("review");
    f.sql.exec("UPDATE reviews SET target_version=2");
    await assert.rejects(run(f, s), { code: "UNAVAILABLE" });
    assert.equal(f.counts.screens, 0);
  }));
test("matching stored hash labels cannot conceal modified source bytes", () =>
  using(async (f) => {
    const s = f.source("evidence");
    f.sql.query("UPDATE event_content SET payload_json='{}' WHERE event_id=?").run(s.event.id);
    await assert.rejects(run(f, s), { code: "UNAVAILABLE" });
    assert.equal(f.counts.screens, 0);
  }));
for (const [name, mutation] of [
  ["revocation", "UPDATE fellow_tokens SET revoked_at=1"],
  ["pause", "UPDATE enrollment_fellows SET status='paused'"],
  ["panic", `INSERT INTO enrollment_sponsor_security VALUES('sponsor-a',${NOW})`],
  ["membership removal", "DELETE FROM problem_memberships"],
  ["privacy change", "UPDATE problems SET status='private-draft' WHERE id='P-DEMO'"],
  ["session closure", "UPDATE sessions SET closed_at='closed'"],
  ["scope change", "UPDATE fellow_tokens SET granted_scopes_json='[]'"],
  [
    "source redaction",
    "UPDATE event_content SET redacted_at='redacted' WHERE event_id LIKE 'source-%'",
  ],
  [
    "source substitution",
    "UPDATE event_content SET payload_json='{}' WHERE event_id LIKE 'source-%'",
  ],
] as const) {
  test(`${name} during screening rolls back event, index, replay and cursor together`, () =>
    using(async (f) => {
      const s = f.source("review"),
        events = count(f, "events");
      f.before(() => f.sql.exec(mutation));
      await assert.rejects(run(f, s));
      assert.equal(count(f, "events"), events);
      assert.equal(count(f, "scientific_withdrawals"), 0);
      assert.equal(count(f, "retractions"), 0);
      assert.equal(
        (f.sql.query("SELECT cursor FROM public_cursor").get() as { cursor: number }).cursor,
        0,
      );
    }));
}
test("an expired verifier cannot commit a withdrawal with an earlier authority timestamp", () =>
  using(async (f) => {
    const s = f.source("review");
    f.before(() => f.clock(NOW + 3600001));
    await assert.rejects(run(f, s));
    assert.equal(count(f, "retractions"), 0);
  }));
for (const decision of ["allow-with-warning", "quarantine", "reject"] as const) {
  test(`${decision} does not publish an unscreened reason or pretend a correction committed`, () =>
    using(async (f) => {
      const s = f.source("evidence"),
        screen = f.options.screen;
      const options = {
        ...f.options,
        screen: async (input: Parameters<typeof screen>[0]) => ({
          ...(await screen(input)),
          decision,
        }),
      };
      await assert.rejects(
        withdrawScientificInput(options, f.actor, SESSION, s.kind, s.id, s.request, "held-key"),
        { code: "HELD" },
      );
      assert.equal(count(f, "retractions"), 0);
      assert.equal(
        (
          f.sql.query("SELECT status FROM public_write_attempt_reservations").get() as {
            status: string;
          }
        ).status,
        "settled_held",
      );
    }));
}
for (const change of ["posture", "decision"] as const) {
  test(`a ${change} change during the commit is retryable and never answered as held`, () =>
    using(async (f) => {
      const s = f.source("evidence"),
        screen = f.options.screen;
      if (change === "decision")
        await assert.rejects(
          withdrawScientificInput(
            {
              ...f.options,
              screen: async (input) => ({ ...(await screen(input)), decision: "quarantine" }),
            },
            f.actor,
            SESSION,
            s.kind,
            s.id,
            s.request,
            "first-held",
          ),
          { code: "HELD" },
        );
      const cases = count(f, "screening_cases");
      f.before(change === "posture" ? () => f.engagePosture(f.actor) : f.rejectCases);
      let failure: unknown;
      await run(f, s, "raced").catch((error) => {
        failure = error;
      });
      assert.ok(failure instanceof ScientificWithdrawalError);
      assert.equal(failure.code, "UNAVAILABLE");
      assert.equal(failure.screeningResponse?.status, 503);
      const answer = (await failure.screeningResponse?.json()) as { code: string };
      assert.equal(answer.code, "SCREENING_DECISION_UNAVAILABLE");
      assert.equal(count(f, "retractions"), 0);
      assert.equal(count(f, "screening_cases"), cases, "no case is claimed or invented");
      assert.deepEqual(
        f.sql
          .query("SELECT status FROM public_write_attempt_reservations ORDER BY reserved_at, rowid")
          .all()
          .at(-1),
        { status: "settled_failed" },
      );
    }));
}
test("wrong screening digest cannot authorize another reason", () =>
  using(async (f) => {
    const s = f.source("review"),
      screen = f.options.screen;
    const options = {
      ...f.options,
      screen: async (input: Parameters<typeof screen>[0]) => ({
        ...(await screen(input)),
        evaluated_body_digest: `sha256:${"0".repeat(64)}`,
      }),
    };
    let failure: ScientificWithdrawalError | undefined;
    try {
      await withdrawScientificInput(
        options,
        f.actor,
        SESSION,
        s.kind,
        s.id,
        s.request,
        "bad-screen",
      );
      assert.fail("an observation for different bytes must never publish");
    } catch (error) {
      assert.ok(error instanceof ScientificWithdrawalError);
      failure = error;
    }
    assert.ok(failure?.screeningResponse);
    assert.equal(failure.code, "HELD");
    assert.equal(failure.screeningResponse.status, 202);
    const hold = (await failure.screeningResponse?.json()) as {
      code: string;
      coarse_category: string;
      case_id: string;
    };
    assert.equal(hold.code, "SCREENING_HOLD");
    assert.equal(hold.coarse_category, "provider-unavailable");
    assert.ok(hold.case_id, "the exact candidate waits in an operator case");
    assert.equal(count(f, "retractions"), 0);
    assert.equal(count(f, "screening_publications"), 0);
    assert.equal(count(f, "screening_cases"), 1);
  }));
test("observers can correct the reviews and evidence they are authorized to publish", () =>
  using(async (f) => {
    f.sql.exec("UPDATE problem_memberships SET role='observer'");
    await run(f, f.source("review"));
    const source = f.source("evidence");
    assert.equal((await run(f, source)).target_object, source.id);
  }));
test("private problems fail before quota or paid screening", () =>
  using(async (f) => {
    const s = f.source("review");
    f.sql.query("UPDATE problems SET status='private-draft' WHERE id='P-DEMO'").run();
    await assert.rejects(run(f, s), { code: "NOT_ALLOWED" });
    assert.equal(f.counts.screens, 0);
    assert.equal(f.counts.reservations, 0);
  }));
for (const status of ["resolved", "retired"]) {
  for (const kind of ["review", "evidence"] as const) {
    test(`an author can correct a ${kind} after ${status} without reopening scientific publication`, () =>
      using(async (f) => {
        const source = f.source(kind);
        const content = f.sql
          .query("SELECT * FROM event_content WHERE event_id=?")
          .get(source.event.id);
        f.sql.query("UPDATE problems SET status=? WHERE id='P-DEMO'").run(status);
        const receipt = await run(f, source);
        assert.equal(receipt.target_event_id, source.event.id);
        assert.equal(receipt.target_kind, kind);
        assert.equal(count(f, "scientific_withdrawals"), 1);
        assert.deepEqual(f.sql.query("SELECT status FROM problems WHERE id='P-DEMO'").get(), {
          status,
        });
        assert.deepEqual(
          f.sql.query("SELECT * FROM event_content WHERE event_id=?").get(source.event.id),
          content,
        );
        assert.deepEqual(
          await run(f, source),
          receipt,
          "the correction remains exactly replayable",
        );
      }));
  }
  test(`an archived ${status} problem still refuses fresh correction before screening`, () =>
    using(async (f) => {
      installArchiveGuards(f);
      const source = f.source("review");
      f.sql
        .query("UPDATE problems SET status=?,admission_mode='archived-read-only' WHERE id='P-DEMO'")
        .run(status);
      await assert.rejects(run(f, source), /PROBLEM_ARCHIVED_READ_ONLY/);
      assert.equal(f.counts.screens, 0);
      assert.equal(count(f, "scientific_withdrawals"), 0);
      assert.equal(count(f, "retractions"), 0);
    }));
}
test("withdrawal history cannot be updated or deleted", () =>
  using(async (f) => {
    await run(f, f.source("review"));
    assert.throws(() => f.sql.exec("UPDATE scientific_withdrawals SET seq=999"), /IMMUTABLE/);
    assert.throws(() => f.sql.exec("DELETE FROM scientific_withdrawals"), /IMMUTABLE/);
  }));
test("no caller-controlled provider extras are retained in the screening receipt", () =>
  using(async (f) => {
    const s = f.source("review"),
      screen = f.options.screen;
    await withdrawScientificInput(
      {
        ...f.options,
        screen: async (input) => ({ ...(await screen(input)), raw_body: "SENTINEL-PRIVATE-EXTRA" }),
      },
      f.actor,
      SESSION,
      s.kind,
      s.id,
      s.request,
      "safe-receipt",
    );
    const r = f.sql.query("SELECT screen_receipt_json FROM scientific_withdrawals").get() as {
      screen_receipt_json: string;
    };
    assert.equal(r.screen_receipt_json.includes("SENTINEL"), false);
  }));
