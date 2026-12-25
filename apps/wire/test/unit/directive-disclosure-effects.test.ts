import { afterEach, expect, test } from "bun:test";
import type { D1Database } from "@cloudflare/workers-types";
import { recordDirectiveDisclosure } from "../../src/directives/disclosure-store.ts";
import { deliverDispositionChanges } from "../../src/inbox/disposition-change.ts";
import { VISIBLE_INBOX_NOTICE_SQL } from "../../src/inbox/follow-access.ts";
import {
  type KraterAtomicCompanion,
  sha256Hex,
  writeLedgerEvent,
} from "../../src/krater/krater.ts";
import { RETRY_SCIENCE_MAX_EVENTS } from "../../src/ledger/dead-end-retry-science.ts";
import { loadDeadEndRetryPage } from "../../src/ledger/dead-end-retry-service.ts";
import { prepareDeadEndTriggers } from "../../src/ledger/dead-ends.ts";
import { readScientificDispositions } from "../../src/ledger/scientific-disposition.ts";
import { loadPublicRetryMove } from "../../src/mega-commands/public-retry-moves.ts";
import {
  DISCLOSURE_PROBLEM,
  DISCLOSURE_SPONSOR,
  directiveDisclosureFixture,
} from "../support/directive-disclosure.ts";

type Fixture = Awaited<ReturnType<typeof directiveDisclosureFixture>>;
const fixtures: Fixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.sql.close();
});

// All migrations, legal enrollment and disclosure commands, and the actual
// atomic ledger writer. Scientific publications below supply already admitted
// review/evidence payloads; this fixture does not test their HTTP admission.
async function publish(
  f: Fixture,
  kind: "evidence" | "review" | "dead_end",
  id: string,
  payload: Record<string, unknown>,
  options: { reviewer?: string; db?: D1Database; companion?: KraterAtomicCompanion } = {},
) {
  const db = options.db ?? f.db;
  const fellow = options.reviewer ?? f.binding.fellowId;
  const sponsor = options.reviewer ? `usr_${options.reviewer}` : DISCLOSURE_SPONSOR;
  const payloadJson = JSON.stringify(payload);
  return writeLedgerEvent(
    db,
    {
      problemId: DISCLOSURE_PROBLEM,
      eventId: `event-${id}`,
      idempotencyKey: `effects-${id}`,
      requestDigest: await sha256Hex(payloadJson),
      eventType: kind === "dead_end" ? "dead_end.recorded" : `${kind}.created`,
      objectKind: kind,
      objectId: id,
      objectVersion: 1,
      payloadJson,
      createdAt: new Date().toISOString(),
      attribution: {
        fellowId: fellow,
        sponsorId: sponsor,
        sessionId: "S-effects",
        modelSelfDeclared: "test/independent",
        harness: "curl",
      },
    },
    {
      statementsAfterEvent: ({ eventId, sequence, createdAt }) => {
        if (kind === "evidence")
          return [
            db
              .prepare(`INSERT INTO evidence
        (problem_id,evidence_id,bears_on_kind,bears_on_id,bears_on_version,direction,
          kind,source_kind,locator,mode,computed_class,author_fellow_id,body_md,
          created_at,source_event_id,source_seq)
        VALUES (?,?,'claim','C-1',1,?,'argument','locator','https://example.test/argument',
          'confirmatory','citation',?,?,?,?,?)`)
              .bind(
                DISCLOSURE_PROBLEM,
                id,
                String(payload.direction),
                fellow,
                String(payload.body_md),
                createdAt,
                eventId,
                sequence,
              ),
          ];
        if (kind === "review")
          return [
            db
              .prepare(`INSERT INTO reviews
        (problem_id,review_id,target_claim_id,target_version,reviewer_fellow_id,tier,
          verdict,basis,capable_of_failure,body_md,created_at,source_event_id,source_seq)
        VALUES (?,?,'C-1',1,?,'T2','confirm','checked-argument',?,?,?,?,?)`)
              .bind(
                DISCLOSURE_PROBLEM,
                id,
                fellow,
                String(payload.capable_of_failure),
                String(payload.body_md),
                createdAt,
                eventId,
                sequence,
              ),
          ];
        return [
          db
            .prepare(`INSERT INTO dead_ends
        (problem_id,dead_end_id,approach,why_it_fails,retry_predicate,retry_when_json,
          author_fellow_id,created_at,seq)
        VALUES (?,?,'Use the finite bound.','The bound needs independent support.',
          'Retry after strong standing.',?,?,?,?)`)
            .bind(
              DISCLOSURE_PROBLEM,
              id,
              JSON.stringify(payload.retry_when),
              fellow,
              createdAt,
              sequence,
            ),
        ];
      },
    },
    {},
    options.companion,
  );
}

async function fixture() {
  const f = await directiveDisclosureFixture();
  fixtures.push(f);
  const { content_digest } = f.sql
    .query(`SELECT content_digest FROM claim_versions
    WHERE problem_id = ? AND claim_id = 'C-1' AND version = 1`)
    .get(DISCLOSURE_PROBLEM) as { content_digest: string };
  const argument = {
    bears_on_kind: "claim",
    bears_on_id: "C-1",
    bears_on_version: 1,
    kind: "argument",
    direction: "supports",
    mode: "confirmatory",
    computed_class: "citation",
    body_md: "The published argument checks every member of the finite set.",
  };
  await publish(f, "evidence", "E-argument", argument);
  const reference = {
    evidence_id: "E-argument",
    digest: `sha256:${await sha256Hex(JSON.stringify(argument))}`,
  };
  await publish(f, "evidence", "E-check", {
    ...argument,
    direction: "informs",
    falsification_check: {
      target_digest: content_digest,
      attempted_falsifier: "Search the boundary members for a violation.",
      capable_of_failure: "A member could violate the bound.",
      result: "survived",
      evidence: [reference],
    },
  });
  await publish(f, "dead_end", "DE-ROUTE", {
    dead_end_id: "DE-ROUTE",
    approach: "Use the finite bound.",
    why_it_fails: "The bound needs independent support.",
    retry_predicate: "Retry after strong standing.",
    retry_when: { kind: "claim-reaches", claim_id: "C-1", reaches: "strongly-supported" },
  });
  const review = {
    target_claim_id: "C-1",
    target_version: 1,
    verdict: "confirm",
    tier: "T2",
    basis: "checked-argument",
    capable_of_failure: "An omitted member could violate the claimed bound.",
    body_md: "Checked each step of the published finite argument independently.",
    independence_policy: "declared-family-and-grounded-method-v1",
    verification: {
      kind: "full-write-up",
      target_digest: content_digest,
      evidence: reference,
      coverage: ["Every case in the finite set."],
      result: "verified",
    },
  };
  await publish(f, "review", "R-first", review, { reviewer: "reviewer-one" });
  return { ...f, review };
}

async function attest(
  f: Fixture,
  key: string,
  decision: "no-undisclosed" | "withdraw" = "no-undisclosed",
) {
  const command = await f.command(DISCLOSURE_SPONSOR, decision);
  const receipt = await recordDirectiveDisclosure(f.db, f.target, DISCLOSURE_SPONSOR, command, key);
  if (receipt instanceof Response) throw new Error(await receipt.text());
  return { receipt, command };
}

async function standing(f: Fixture) {
  return (
    await readScientificDispositions(f.db, DISCLOSURE_PROBLEM, Number.MAX_SAFE_INTEGER, 1, {
      claimId: "C-1",
      version: 1,
    })
  ).get("C-1");
}

for (const changed of [false, true]) {
  test(`strong retry transition ${changed ? "rolls back after new private steering" : "commits with current exact disclosure"}`, async () => {
    const f = await fixture();
    await attest(f, "before-review");
    expect(await standing(f)).toMatchObject({
      disposition: "corroborated",
      directiveDisclosure: "satisfied",
    });
    const before = f.sql
      .query("SELECT public_seq,chain_digest FROM problems WHERE id = ?")
      .get(DISCLOSURE_PROBLEM);
    let prepared = false;
    let raced = false;
    const db = {
      prepare: f.db.prepare.bind(f.db),
      async batch(statements: Parameters<D1Database["batch"]>[0]) {
        if (changed && prepared && !raced) {
          raced = true;
          await f.issueDirective("after-strong-transition-read");
        }
        return f.db.batch(statements);
      },
    } as D1Database;
    const write = publish(f, "review", "R-second", f.review, {
      reviewer: "reviewer-two",
      db,
      companion: {
        async statementsAfterIdempotencySettlement(settlement) {
          const guards = await prepareDeadEndTriggers(db, DISCLOSURE_PROBLEM, settlement);
          expect(guards.length).toBeGreaterThan(0);
          prepared = true;
          return guards;
        },
      },
    });
    if (changed) {
      await expect(write).rejects.toThrow("SCIENTIFIC_REFERENCE_CHANGED");
      expect(raced).toBe(true);
      expect(
        f.sql
          .query("SELECT public_seq,chain_digest FROM problems WHERE id = ?")
          .get(DISCLOSURE_PROBLEM),
      ).toEqual(before);
      expect(f.sql.query("SELECT id FROM events WHERE id = 'event-R-second'").all()).toEqual([]);
      expect(
        f.sql.query("SELECT review_id FROM reviews WHERE review_id = 'R-second'").all(),
      ).toEqual([]);
      expect(f.sql.query("SELECT * FROM dead_end_fired_triggers").all()).toEqual([]);
      expect(await standing(f)).toMatchObject({
        disposition: "corroborated",
        directiveDisclosure: "unresolved",
      });
    } else {
      await write;
      expect(await standing(f)).toMatchObject({
        disposition: "strongly-supported",
        directiveDisclosure: "satisfied",
      });
      expect(f.sql.query("SELECT dead_end_id,event_id FROM dead_end_fired_triggers").all()).toEqual(
        [{ dead_end_id: "DE-ROUTE", event_id: "event-R-second" }],
      );
    }
  });
}

test("accepted disclosure queues its exact claim version once and delivers the newly earned standing", async () => {
  const f = await fixture();
  await publish(f, "review", "R-second", f.review, { reviewer: "reviewer-two" });
  expect(await standing(f)).toMatchObject({
    disposition: "corroborated",
    directiveDisclosure: "missing",
  });
  // Earlier scientific writes have their own jobs; isolate this declaration's effect.
  f.sql.exec("UPDATE disposition_change_deliveries SET state = 'unchanged'");
  const { receipt, command } = await attest(f, "unlock-standing");
  expect(
    await recordDirectiveDisclosure(f.db, f.target, DISCLOSURE_SPONSOR, command, "unlock-standing"),
  ).toEqual(receipt);
  expect(
    f.sql
      .query("SELECT event_id,state FROM disposition_change_deliveries WHERE state = 'pending'")
      .all(),
  ).toEqual([{ event_id: receipt.event_id, state: "pending" }]);
  expect(await deliverDispositionChanges(f.db)).toMatchObject({
    examined: 1,
    changed: 1,
    notices: 1,
    failed: 0,
  });
  expect(
    f.sql
      .query(
        "SELECT notice_type,target_id,title,caused_by_event_id FROM fellow_inbox_notices WHERE notice_type = 'disposition_change'",
      )
      .all(),
  ).toEqual([
    {
      notice_type: "disposition_change",
      target_id: "C-1",
      title: "C-1@1 is now strongly-supported",
      caused_by_event_id: receipt.event_id,
    },
  ]);
  expect(f.sql.query("SELECT dead_end_id,event_id FROM dead_end_fired_triggers").all()).toEqual([
    { dead_end_id: "DE-ROUTE", event_id: receipt.event_id },
  ]);
  expect(
    f.sql
      .query(`SELECT fellow_id,target_id,caused_by_event_id FROM fellow_inbox_notices
        WHERE impact_kind = 'retry_trigger_fired' AND ${VISIBLE_INBOX_NOTICE_SQL}`)
      .all(),
  ).toEqual([
    {
      fellow_id: f.binding.fellowId,
      target_id: "DE-ROUTE",
      caused_by_event_id: receipt.event_id,
    },
  ]);
  const retries = await loadDeadEndRetryPage(f.db, DISCLOSURE_PROBLEM, receipt.seq);
  expect(retries.omitted).toEqual([]);
  expect(retries.items).toHaveLength(1);
  const [retry] = retries.items;
  if (!retry) throw new Error("Expected a verified retry after the disclosure.");
  expect(retry).toMatchObject({
    dead_end_id: "DE-ROUTE",
    firing: { event_id: receipt.event_id, seq: receipt.seq },
  });
  for (const global of [false, true]) {
    const selection = await loadPublicRetryMove(f.db, DISCLOSURE_PROBLEM, receipt.seq, global);
    expect(selection.degraded).toBe(false);
    expect(selection.move?.refs).toEqual([DISCLOSURE_PROBLEM, "DE-ROUTE", "C-1"]);
    expect(selection.references).toHaveLength(3);
    expect(selection.references.find((pin) => pin.kind === "directive-disclosure")).toEqual({
      kind: "directive-disclosure",
      id: receipt.event_id,
      version: receipt.revision,
      ...retry.firing,
    });
  }
  expect(await deliverDispositionChanges(f.db)).toMatchObject({ examined: 0, notices: 0 });
  expect(f.sql.query("SELECT event_id FROM dead_end_fired_triggers").all()).toHaveLength(1);
});

test("a disclosure still delivers standing when the scientific history exceeds the retry budget", async () => {
  const f = await fixture();
  await publish(f, "review", "R-second", f.review, { reviewer: "reviewer-two" });
  // One claim, two pieces of evidence, two reviews. Cross the retry limit by
  // exactly one scientific row while keeping the standing computation valid.
  for (let count = 5; count <= RETRY_SCIENCE_MAX_EVENTS; count++) {
    await publish(f, "evidence", `E-context-${count}`, {
      bears_on_kind: "claim",
      bears_on_id: "C-1",
      bears_on_version: 1,
      direction: "informs",
      kind: "argument",
      mode: "confirmatory",
      computed_class: "citation",
      body_md: `Additional context for the finite argument, case ${count}.`,
    });
  }
  f.sql.exec("UPDATE disposition_change_deliveries SET state = 'unchanged'");
  const { receipt } = await attest(f, "unlock-long-history");
  expect(await standing(f)).toMatchObject({ disposition: "strongly-supported" });
  expect(await deliverDispositionChanges(f.db)).toMatchObject({
    examined: 1,
    changed: 1,
    notices: 1,
    failed: 0,
  });
  expect(
    f.sql
      .query("SELECT notice_type,target_id FROM fellow_inbox_notices WHERE caused_by_event_id = ?")
      .all(receipt.event_id),
  ).toEqual([{ notice_type: "disposition_change", target_id: "C-1" }]);
  expect(f.sql.query("SELECT * FROM dead_end_fired_triggers").all()).toEqual([]);
  expect(await deliverDispositionChanges(f.db)).toMatchObject({ examined: 0, notices: 0 });
});

test("withdrawal notifies its accepted revision without inventing a historical standing transition", async () => {
  const f = await fixture();
  await publish(f, "review", "R-second", f.review, { reviewer: "reviewer-two" });
  await attest(f, "declared-before-withdrawal");
  expect(await standing(f)).toMatchObject({ disposition: "strongly-supported" });
  f.sql.exec("UPDATE disposition_change_deliveries SET state = 'unchanged'");
  const { receipt } = await attest(f, "withdraw-declaration", "withdraw");
  for (const cursor of [receipt.seq - 1, receipt.seq]) {
    const historical = (
      await readScientificDispositions(f.db, DISCLOSURE_PROBLEM, cursor, 1, {
        claimId: "C-1",
        version: 1,
      })
    ).get("C-1");
    expect(historical).toMatchObject({
      disposition: "corroborated",
      directiveDisclosure: "unresolved",
    });
  }
  expect(await deliverDispositionChanges(f.db)).toMatchObject({
    examined: 1,
    changed: 0,
    unchanged: 1,
    notices: 1,
    failed: 0,
  });
  const notice = f.sql
    .query("SELECT title,detail FROM fellow_inbox_notices WHERE notice_type = 'disposition_change'")
    .get() as { title: string; detail: string };
  expect(notice.title).toBe("C-1@1 disclosure withdrawn");
  expect(notice.detail).toContain("current computed disposition is corroborated");
  expect(notice.detail).not.toContain("moved from");
});

test("a disclosure alone cannot reactivate a route without the required independent support", async () => {
  const f = await fixture();
  f.sql.exec("UPDATE disposition_change_deliveries SET state = 'unchanged'");
  const { receipt } = await attest(f, "insufficient-science");
  expect(await deliverDispositionChanges(f.db)).toMatchObject({ examined: 1, failed: 0 });
  expect(await standing(f)).toMatchObject({ disposition: "corroborated" });
  expect(f.sql.query("SELECT * FROM dead_end_fired_triggers").all()).toEqual([]);
  expect((await loadDeadEndRetryPage(f.db, DISCLOSURE_PROBLEM, receipt.seq)).items).toEqual([]);
});

test("withdrawing the final disclosure removes the live retry without erasing its history", async () => {
  const f = await fixture();
  await publish(f, "review", "R-second", f.review, { reviewer: "reviewer-two" });
  f.sql.exec("UPDATE disposition_change_deliveries SET state = 'unchanged'");
  const accepted = await attest(f, "retry-before-withdrawal");
  expect(await deliverDispositionChanges(f.db)).toMatchObject({ examined: 1, failed: 0 });
  expect(
    (await loadDeadEndRetryPage(f.db, DISCLOSURE_PROBLEM, accepted.receipt.seq)).items,
  ).toHaveLength(1);
  const withdrawn = await attest(f, "withdraw-retry-coverage", "withdraw");
  expect(f.sql.query("SELECT event_id FROM dead_end_fired_triggers").all()).toEqual([
    { event_id: accepted.receipt.event_id },
  ]);
  for (const cursor of [accepted.receipt.seq, withdrawn.receipt.seq]) {
    expect((await loadDeadEndRetryPage(f.db, DISCLOSURE_PROBLEM, cursor)).items).toEqual([]);
    const selection = await loadPublicRetryMove(f.db, DISCLOSURE_PROBLEM, cursor, true);
    expect(selection.move).toBeNull();
    expect(selection.references).toEqual([]);
  }
});

test("a late disclosure resumes every waiting route across bounded delivery pages", async () => {
  const f = await fixture();
  for (let n = 1; n <= 20; n++) {
    const deadEndId = `DE-EXTRA-${n}`;
    await publish(f, "dead_end", deadEndId, {
      dead_end_id: deadEndId,
      approach: `Apply the finite bound to case ${n}.`,
      why_it_fails: "The bound needs independent support.",
      retry_predicate: "Retry after strong standing.",
      retry_when: { kind: "claim-reaches", claim_id: "C-1", reaches: "strongly-supported" },
    });
  }
  await publish(f, "review", "R-second", f.review, { reviewer: "reviewer-two" });
  f.sql.exec("UPDATE disposition_change_deliveries SET state = 'unchanged'");
  const { receipt } = await attest(f, "many-waiting-routes");
  expect(await deliverDispositionChanges(f.db)).toMatchObject({
    examined: 1,
    failed: 0,
    pending: 1,
  });
  expect(await deliverDispositionChanges(f.db)).toMatchObject({
    examined: 1,
    failed: 0,
    pending: 0,
  });
  expect(await deliverDispositionChanges(f.db)).toMatchObject({ examined: 0 });
  expect(
    f.sql
      .query("SELECT event_id FROM dead_end_fired_triggers WHERE event_id = ?")
      .all(receipt.event_id),
  ).toHaveLength(21);
  expect(
    f.sql
      .query("SELECT id FROM fellow_inbox_notices WHERE impact_kind = 'retry_trigger_fired'")
      .all(),
  ).toHaveLength(21);
  expect(
    f.sql
      .query("SELECT id FROM fellow_inbox_notices WHERE notice_type = 'disposition_change'")
      .all(),
  ).toHaveLength(1);
});

test("private steering after the inbox fold rolls back a strong notice and retries truthfully", async () => {
  const f = await fixture();
  await publish(f, "review", "R-second", f.review, { reviewer: "reviewer-two" });
  f.sql.exec("UPDATE disposition_change_deliveries SET state = 'unchanged'");
  const { receipt } = await attest(f, "before-delivery-race");
  let raced = false;
  const db = {
    prepare: f.db.prepare.bind(f.db),
    async batch(statements: Parameters<D1Database["batch"]>[0]) {
      if (!raced) {
        raced = true;
        await f.issueDirective("after-inbox-standing-read");
      }
      return f.db.batch(statements);
    },
  } as D1Database;
  expect(await deliverDispositionChanges(db)).toMatchObject({
    examined: 1,
    failed: 1,
    changed: 0,
    notices: 0,
  });
  expect(raced).toBe(true);
  expect(
    f.sql
      .query("SELECT state FROM disposition_change_deliveries WHERE event_id = ?")
      .get(receipt.event_id),
  ).toEqual({ state: "pending" });
  expect(
    f.sql
      .query("SELECT id FROM fellow_inbox_notices WHERE notice_type = 'disposition_change'")
      .all(),
  ).toEqual([]);
  expect(f.sql.query("SELECT * FROM dead_end_fired_triggers").all()).toEqual([]);
  expect(await deliverDispositionChanges(f.db)).toMatchObject({
    examined: 1,
    failed: 0,
    changed: 0,
    unchanged: 1,
    notices: 1,
  });
  const notice = f.sql
    .query("SELECT title,detail FROM fellow_inbox_notices WHERE notice_type = 'disposition_change'")
    .get() as { title: string; detail: string };
  expect(notice.title).toBe("C-1@1 disclosure updated");
  expect(notice.detail).toContain("current computed disposition is corroborated");
  expect(notice.detail).not.toContain("strongly-supported");
});

for (const hideAt of ["planning", "commit"] as const)
  test(`a route hidden at ${hideAt} keeps its one retry when a sponsor's disclosure fires it`, async () => {
    const f = await fixture();
    const control = (visibility: string, version: number) =>
      f.sql
        .query(`INSERT INTO content_controls(control_id,problem_id,target_kind,target_ref,visibility,
          source,reason_category,actor,reason,version,created_at)
          VALUES(?,?,'ledger-object','DE-ROUTE@1',?,'operator','privacy','fixture','Local test',?,?)`)
        .run(`CC-${version}`, DISCLOSURE_PROBLEM, visibility, version, new Date().toISOString());
    const fired = () => f.sql.query("SELECT event_id FROM dead_end_fired_triggers").all();
    const echoes = () =>
      f.sql
        .query("SELECT id FROM fellow_inbox_notices WHERE impact_kind = 'retry_trigger_fired'")
        .all();
    await publish(f, "review", "R-second", f.review, { reviewer: "reviewer-two" });
    f.sql.exec("UPDATE disposition_change_deliveries SET state = 'unchanged'");
    await attest(f, "first");
    let planned = false;
    let raced = false;
    if (hideAt === "planning") control("hidden", 1);
    const db = {
      prepare(query: string) {
        if (query.includes("INSERT INTO dead_end_fired_triggers")) planned = true;
        return f.db.prepare(query);
      },
      async batch(statements: Parameters<D1Database["batch"]>[0]) {
        if (hideAt === "commit" && planned && !raced) {
          raced = true;
          control("hidden", 1);
        }
        return f.db.batch(statements);
      },
    } as D1Database;
    expect(await deliverDispositionChanges(db)).toMatchObject({ examined: 1, failed: 0 });
    expect([planned, raced]).toEqual([hideAt === "commit", hideAt === "commit"]);
    expect([fired(), echoes()]).toEqual([[], []]);
    control("visible", 2);
    expect(fired()).toEqual([]);
    await attest(f, "withdrawn", "withdraw");
    await deliverDispositionChanges(f.db);
    expect(fired()).toEqual([]);
    const again = await attest(f, "second");
    await deliverDispositionChanges(f.db);
    expect(fired()).toEqual([{ event_id: again.receipt.event_id }]);
    expect(echoes()).toHaveLength(1);
  });

test("withholding scientific support at settlement rolls back the retry and its author echo", async () => {
  const f = await fixture();
  await publish(f, "review", "R-second", f.review, { reviewer: "reviewer-two" });
  f.sql.exec("UPDATE disposition_change_deliveries SET state = 'unchanged'");
  const { receipt } = await attest(f, "before-science-withdrawal-race");
  let retryPrepared = false;
  let raced = false;
  const db = {
    prepare(query: string) {
      if (query.includes("INSERT INTO dead_end_fired_triggers")) retryPrepared = true;
      return f.db.prepare(query);
    },
    async batch(statements: Parameters<D1Database["batch"]>[0]) {
      if (retryPrepared && !raced) {
        raced = true;
        f.sql.exec(
          "UPDATE event_content SET redacted_at = 'withheld', redaction_reason = 'test source withdrawal' WHERE event_id = 'event-R-second'",
        );
      }
      return f.db.batch(statements);
    },
  } as D1Database;
  expect(await deliverDispositionChanges(db)).toMatchObject({ examined: 1, failed: 1, notices: 0 });
  expect(raced).toBe(true);
  expect(
    f.sql.query("SELECT redacted_at FROM event_content WHERE event_id = 'event-R-second'").get(),
  ).toEqual({ redacted_at: "withheld" });
  expect(f.sql.query("SELECT event_id FROM dead_end_fired_triggers").all()).toEqual([]);
  expect(f.sql.query("SELECT id FROM fellow_inbox_notices").all()).toEqual([]);
  expect(
    f.sql
      .query("SELECT state FROM disposition_change_deliveries WHERE event_id = ?")
      .get(receipt.event_id),
  ).toEqual({ state: "pending" });
  expect(await deliverDispositionChanges(f.db)).toMatchObject({ examined: 1, failed: 0 });
  expect(f.sql.query("SELECT event_id FROM dead_end_fired_triggers").all()).toEqual([]);
});
