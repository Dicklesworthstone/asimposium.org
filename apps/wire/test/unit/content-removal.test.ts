import type { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  AdminContentRemovalResponseSchema,
  type ProblemEventTailResponse,
  REMOVED_TEXT_MARKER,
} from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { removedTextNotice } from "../../../../packages/contracts/src/event-tail-model.ts";
import { type BackupBucket, backupProblem } from "../../src/krater/backup.ts";
import { checkpointSigningKey } from "../../src/krater/checkpoint-signing.ts";
import { removedTextNeedsPerson } from "../../src/krater/content-removal.ts";
import { projectionDoctorReport } from "../../src/krater/projection-replay.ts";
import { restoreProblemExport } from "../../src/krater/restore.ts";
import {
  applyDeletionJournal,
  deletionSafeRestore,
  parseAndVerifyDeletionJournal,
  readDeletionJournalRecords,
  serializeDeletionJournal,
} from "../../src/krater/retention.ts";
import { settleRemovedFiles } from "../../src/moderation/content-removal.ts";
import { authoredText } from "../../src/split/policy.ts";
import {
  AUTHOR_SPONSOR,
  canary,
  OTHER_SPONSOR,
  PROTECTED_REFUSAL,
  PROTECTED_TEXTS,
  type RemovalJourney,
  type Written,
  writeEveryKind,
} from "../support/content-removal-journey.ts";
import {
  type MemoryBucket,
  OPERATOR,
  placesOf,
  type RemovalStack,
  removalStack,
} from "../support/content-removal-stack.ts";
import { migratedSqlite } from "../support/migrated-sqlite.ts";
import { localD1 } from "../support/session-routes.ts";

// r8l: the operator removes the text of one public object for good. The lane
// content-removal repeats the journey on real Workerd, D1 and R2.

const ROUTE = "/v1/operators/content-removal";
/** Erasing a private draft deletes rows of these two, so they have no guard against that. */
const PRIVATE_COPIES = new Set(["workshop_revisions", "problem_statement_proposals"]);
const REASON = "A court order names this text; case file 12 of the operator.";
const command = (target: Pick<Written, "kind" | "id">, more: Record<string, unknown> = {}) => ({
  target_kind: target.kind,
  target_id: target.id,
  confirm_target_id: target.id,
  category: "privacy",
  reason: REASON,
  step_up_authenticated_at: Math.floor(Date.now() / 1000),
  ...more,
});
const remove = (stack: RemovalStack, body: unknown, key?: string, id = OPERATOR) =>
  stack.signed({
    principal: "operator",
    id,
    path: ROUTE,
    action: "operator.content.remove",
    body,
    ...(key === undefined ? {} : { key }),
  });
async function removed(stack: RemovalStack, target: Pick<Written, "kind" | "id">, key?: string) {
  const response = await remove(stack, command(target), key);
  const raw = await response.text();
  expect(response.status, `${target.kind} ${target.id}: ${raw.slice(0, 600)}`).toBe(200);
  return AdminContentRemovalResponseSchema.parse(JSON.parse(raw));
}
async function writtenStack(): Promise<{ stack: RemovalStack; journey: RemovalJourney }> {
  const stack = await removalStack();
  const journey = await writeEveryKind(stack.client);
  await stack.settle(journey.problem);
  return { stack, journey };
}
const one = (journey: RemovalJourney, kind: string): Written => {
  const found = journey.written.find((written) => written.kind === kind);
  if (found === undefined) throw new Error(`The journey wrote no ${kind}`);
  return found;
};

/** Every row of every table. Only a used-up signature may differ after a refusal. */
function everyRow(sqlite: Database): Record<string, unknown[]> {
  const tables = sqlite
    .query<{ name: string; type: string }, []>("SELECT name, type FROM pragma_table_list")
    .all()
    .filter(({ name, type }) => type === "table" && !/^sqlite_|nonce/.test(name));
  return Object.fromEntries(
    tables.map(({ name }) => [name, sqlite.query(`SELECT * FROM "${name}"`).all()]),
  );
}

/** The search indexes whose stored blocks still know the invented word. A deleted row
 * leaves its words there until the blocks are merged; a block shortens what a word
 * shares with the one before it, so the end of the word is what counts. */
const indexesWithTheWord = (sqlite: Database): string[] =>
  ["private_workshop_search", "public_claim_fts"].filter(
    (index) =>
      sqlite
        .query(`SELECT 1 FROM ${index}_data WHERE instr(block, CAST('llfen' AS BLOB)) > 0`)
        .get() !== null,
  );

describe("removing the text of a public object (r8l)", () => {
  test("every kind: the sentence stands in the database before, and nowhere after", async () => {
    const { stack, journey } = await writtenStack();
    expect(indexesWithTheWord(stack.sqlite)).toEqual([
      "private_workshop_search",
      "public_claim_fts",
    ]);
    const ledger = () => stack.sqlite.query("SELECT * FROM events ORDER BY problem_id, seq").all();
    const events = ledger();
    expect(placesOf(stack.sqlite, canary("title"))).toContain("problems.title");
    for (const target of journey.written) {
      const before = placesOf(stack.sqlite, target.sentence);
      expect(before, `${target.kind} ${target.id}`).toContain("event_content.payload_json");
      const response = await remove(stack, command(target));
      const raw = await response.text();
      expect(response.status, `${target.kind} ${target.id}: ${raw.slice(0, 600)}`).toBe(200);
      const answer = AdminContentRemovalResponseSchema.parse(JSON.parse(raw));
      expect(raw).not.toContain("Quillfen");
      for (const quote of target.quotedBy ?? []) {
        expect(answer.still_quoted.length, target.id).toBeGreaterThan(0);
        expect((await remove(stack, command(quote))).status).toBe(200);
      }
      expect(placesOf(stack.sqlite, target.sentence), `${target.kind} ${target.id}`).toEqual([]);
    }
    expect(placesOf(stack.sqlite, "Quillfen")).toEqual([]);
    expect(indexesWithTheWord(stack.sqlite)).toEqual([]);
    // Who wrote what, when, under which number and digest: all of it stays.
    expect(ledger()).toEqual(events);
    expect((await projectionDoctorReport(stack.db, journey.problem)).status).toBe("consistent");
  }, 120_000);

  test("a removed objection makes no claim stronger", async () => {
    const { stack, journey } = await writtenStack();
    const standing = async () =>
      Promise.all(
        Object.values(journey.claims).map(async (claim) => {
          const face = (await (
            await stack.read(`/p/${journey.problem}/claims/${claim}.json`)
          ).json()) as { claim_state: Record<string, unknown> };
          const { disposition, unchallenged, recorded_refutation_attempts, review_state } =
            face.claim_state;
          return { claim, disposition, unchallenged, recorded_refutation_attempts, review_state };
        }),
      );
    const before = await standing();
    expect(before).toContainEqual({
      claim: journey.claims.refuted,
      disposition: "disputed",
      unchallenged: false,
      recorded_refutation_attempts: 1,
      review_state: "contested",
    });
    for (const target of journey.written) {
      if (["claim", "problem"].includes(target.kind)) continue;
      await removed(stack, target);
      expect(await standing(), `${target.kind} ${target.id}`).toEqual(before);
    }
  }, 120_000);

  test("whoever may not remove, or names nothing, changes nothing", async () => {
    const { stack, journey } = await writtenStack();
    const claim = one(journey, "claim");
    const before = everyRow(stack.sqlite);
    const minutes = (n: number) => Math.floor(Date.now() / 1000) - n * 60;
    const refused = async (
      what: string,
      response: Promise<Response>,
      status: number,
      code: string,
    ) => {
      const answer = await response;
      const raw = await answer.text();
      expect(`${what}: ${answer.status} ${JSON.parse(raw).code}`).toBe(
        `${what}: ${status} ${code}`,
      );
      expect(raw, what).not.toContain("Quillfen");
      expect(everyRow(stack.sqlite), what).toEqual(before);
    };
    const bySponsor = stack.signed({
      principal: "sponsor",
      id: AUTHOR_SPONSOR,
      path: ROUTE,
      action: "operator.content.remove",
      body: command(claim),
    });
    // One answer for both: it does not tell who is an operator.
    await refused("a sponsor", bySponsor, 401, "UNAUTHORIZED");
    const stranger = remove(stack, command(claim), undefined, "usr_removal_stranger");
    await refused("no operator", stranger, 401, "UNAUTHORIZED");
    const send = (more: Record<string, unknown>) => remove(stack, command(claim, more));
    const old = send({ step_up_authenticated_at: minutes(16) });
    await refused("an old sign-in", old, 403, "STEP_UP_REQUIRED");
    await refused("a blank reason", send({ reason: " ".repeat(40) }), 422, "SCHEMA_INVALID");
    const mistyped = send({ confirm_target_id: `${journey.problem}/C-1` });
    await refused("another object typed", mistyped, 422, "SCHEMA_INVALID");
    const misnamed = remove(stack, command({ kind: "review", id: claim.id }));
    await refused("a claim called a review", misnamed, 422, "SCHEMA_INVALID");
    const quoting = send({ reason: `It says: ${claim.sentence}.` });
    await refused("a reason with the text", quoting, 422, "SCHEMA_INVALID");
    for (const [kind, id] of [
      ["claim", `${journey.problem}/C-999`],
      ["claim", `${journey.problem}/${journey.claims.refuted}@7`],
      ["review", `${journey.problem}/R-999`],
      ["event", `${journey.problem}/#9999`],
      ["problem", "P-ABSENT"],
    ] as const) {
      const absent = remove(stack, command({ kind, id }));
      await refused(`${kind} ${id}`, absent, 404, "MODERATION_TARGET_NOT_FOUND");
    }
  }, 120_000);

  test("a second try gets the first answer, and nothing is recorded twice", async () => {
    const { stack, journey } = await writtenStack();
    const [claim, review] = [one(journey, "claim"), one(journey, "review")];
    const first = await removed(stack, claim, "removal-once");
    const after = everyRow(stack.sqlite);
    const count = (sql: string) => stack.sqlite.query<{ n: number }, []>(sql).get()?.n;
    expect(count("SELECT COUNT(*) AS n FROM content_removals")).toBe(1);
    expect(
      stack.sqlite
        .query("SELECT operator_id, target_id, reason FROM operator_audit WHERE event_id = ?")
        .all(first.audit_event_id),
    ).toEqual([{ operator_id: OPERATOR, target_id: claim.id, reason: REASON }]);
    expect(count("SELECT COUNT(*) AS n FROM moderation_log WHERE action = 'text-removed'")).toBe(1);
    // Before the removal the journey hid a dead end once and showed it again.
    expect((await readDeletionJournalRecords(stack.db)).map(({ action }) => action)).toEqual([
      "content-control",
      "content-control",
      "remove-content",
    ]);

    expect(await removed(stack, claim, "removal-once")).toEqual(first);
    const other = await remove(stack, command(review), "removal-once");
    expect([other.status, ((await other.json()) as { code: string }).code]).toEqual([
      409,
      "IDEMPOTENCY_CONFLICT",
    ]);
    const again = await remove(stack, command(claim), "removal-twice");
    expect([again.status, ((await again.json()) as { code: string }).code]).toEqual([
      409,
      "MODERATION_STATE_CONFLICT",
    ]);
    expect(everyRow(stack.sqlite)).toEqual(after);
  }, 120_000);

  test("a storage failure at any write leaves everything as it was", async () => {
    const { stack, journey } = await writtenStack();
    const sql = new WeakMap<object, string>();
    let opened = false;
    let failAt: number | undefined;
    let transaction: string[] = [];
    // The statement at `failAt` of the removal's transaction meets a broken table.
    const failing = {
      prepare(query: string) {
        if (query.includes("INSERT INTO content_removals ")) opened = true;
        const statement = stack.db.prepare(query);
        sql.set(statement, query);
        return {
          ...statement,
          bind: (...values: unknown[]) => {
            const bound = statement.bind(...values);
            sql.set(bound, query);
            return bound;
          },
        };
      },
      batch(statements: D1PreparedStatement[]) {
        if (!opened) return stack.db.batch(statements);
        opened = false;
        transaction = statements.map((statement) => sql.get(statement) ?? "INSERT (unnamed)");
        return stack.db.batch(
          statements.map((statement, index) =>
            index === failAt ? stack.db.prepare("SELECT * FROM storage_that_failed") : statement,
          ),
        );
      },
    } as unknown as D1Database;
    (stack.env as { DB: D1Database }).DB = failing;
    const target = one(journey, "claim");
    const before = everyRow(stack.sqlite);
    // A missing table stays missing: the answer does not say that waiting helps.
    failAt = 0;
    expect((await remove(stack, command(target))).status).toBe(500);
    const writes = transaction.flatMap((query, index) =>
      /^\s*(?:INSERT|UPDATE|DELETE)/.test(query) ? [index] : [],
    );
    expect(writes.length).toBeGreaterThan(12);
    // The first and the last search count too: what they stand for is the same rollback.
    const searches = transaction.flatMap((_query, index) =>
      writes.includes(index) ? [] : [index],
    );
    for (const position of [...writes, searches[0], searches.at(-1)]) {
      failAt = position;
      const response = await remove(stack, command(target));
      expect(response.status, transaction[position ?? 0]).toBe(500);
      expect(await response.text()).not.toContain("Quillfen");
      expect(everyRow(stack.sqlite), transaction[position ?? 0]).toEqual(before);
    }
    failAt = undefined;
    await removed(stack, target);
    expect(placesOf(stack.sqlite, target.sentence)).toEqual([]);
  }, 120_000);

  test("what somebody writes while the command searches is found as well", async () => {
    const { stack, journey } = await writtenStack();
    const { sqlite } = stack;
    const target = one(journey, "claim");
    let opened = false;
    let tries = 0;
    let between: () => unknown = () => undefined;
    (stack.env as { DB: D1Database }).DB = {
      prepare(query: string) {
        if (query.includes("INSERT INTO content_removals ")) opened = true;
        return stack.db.prepare(query);
      },
      async batch(statements: D1PreparedStatement[]) {
        if (opened) {
          opened = false;
          tries += 1;
          if (tries === 1) await between();
        }
        return stack.db.batch(statements);
      },
    } as unknown as D1Database;

    // Two copies in private places: one of the author, one of somebody else.
    const { authorSession, otherSession } = journey;
    between = () => {
      for (const session of [authorSession, otherSession])
        sqlite
          .query("UPDATE sessions SET handback = ? WHERE session_id = ?")
          .run(`It ended with this: ${target.sentence}.`, session);
    };
    const answer = await removed(stack, target);
    expect(tries).toBe(2);
    expect(answer.cleared).toContainEqual({ table: "sessions", key: authorSession });
    expect(answer.still_quoted).toContainEqual({ table: "sessions", key: otherSession });
    expect(placesOf(sqlite, target.sentence)).toEqual(["sessions.handback"]);

    // A new public event of the problem: it could be a further version of the object.
    tries = 0;
    between = () =>
      stack.client.sponsor(
        AUTHOR_SPONSOR,
        "POST",
        `/v1/problems/${journey.problem}/commentary`,
        "post-commentary",
        { problem_id: journey.problem, body: "A remark that arrives at the wrong moment." },
        201,
      );
    await removed(stack, one(journey, "review"));
    expect(tries).toBe(2);
    expect(
      sqlite.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM content_removals").get()?.n,
    ).toBe(2);
  }, 120_000);

  test("the ledger's own tables give way to a removal alone, and only as far as it goes", async () => {
    const { stack, journey } = await writtenStack();
    const { sqlite } = stack;
    const refused = (statement: string) =>
      expect(() => sqlite.run(statement), statement).toThrow(PROTECTED_REFUSAL);
    // An UPDATE without a row would pass, so each of these meets at least one.
    for (const { marker } of PROTECTED_TEXTS) refused(marker);
    // One claim is removed: the row of another claim is as closed as before.
    const { refuted, other } = journey.claims;
    await removed(stack, { kind: "claim", id: `${journey.problem}/${refuted}` });
    const [claims] = PROTECTED_TEXTS;
    refused(`${claims?.marker} WHERE claim_id = '${other}'`);
    for (const target of journey.written)
      if (target.id !== `${journey.problem}/${refuted}`) {
        await removed(stack, target);
        for (const quote of target.quotedBy ?? []) await removed(stack, quote);
      }
    for (const { table, markerWhereNamed, otherWords, otherRecord } of PROTECTED_TEXTS) {
      refused(otherWords);
      refused(otherRecord);
      // A private copy may lose single words, so its guard cannot name the only text that
      // is allowed. It opens for the time of the removal instead, and is closed again.
      if (PRIVATE_COPIES.has(table)) {
        refused(markerWhereNamed);
        continue;
      }
      expect(sqlite.run(markerWhereNamed).changes, table).toBeGreaterThan(0);
      expect(() => sqlite.run(`DELETE FROM ${table}`), table).toThrow();
    }
    expect(() => sqlite.run("UPDATE event_content SET payload_json = 'Other words.'")).toThrow();
    for (const table of ["content_removals", "content_redactions", "content_removed_texts"])
      expect(() => sqlite.run(`DELETE FROM ${table}`), table).toThrow();
  }, 120_000);

  test("a backup from before does not bring the text back", async () => {
    const { stack, journey } = await writtenStack();
    const backups = stack.bucket as unknown as BackupBucket;
    const backup = await backupProblem(stack.db, backups, journey.problem, "Parity", "2026-12-23");
    const stored = await stack.env.ARTIFACTS?.get(backup?.key ?? "");
    const snapshotNdjson = (await stored?.text()) ?? "";
    expect(snapshotNdjson).toContain(canary("review"));
    for (const target of journey.written) {
      await removed(stack, target);
      for (const quote of target.quotedBy ?? []) await removed(stack, quote);
    }
    const signing = await checkpointSigningKey(
      JSON.stringify({ kid: "removal-journal", seedHex: "11".repeat(32) }),
    );
    if (signing === null) throw new Error("test signing key did not parse");
    const verifyKeys = [{ kid: "removal-journal", publicKeyHex: signing.publicKeyHex }];
    const deletionJournalNdjson = await serializeDeletionJournal(
      await readDeletionJournalRecords(stack.db),
      "2026-12-23T00:00:00Z",
      signing,
    );
    expect(deletionJournalNdjson).not.toContain("Quillfen");
    const journal = await parseAndVerifyDeletionJournal(deletionJournalNdjson, verifyKeys);
    if (!journal.valid) throw new Error(journal.reason);
    const options = {
      targetIdentifier: "scratch_removal",
      deletionJournalNdjson,
      verifyKeys,
      readCurrentJournal: async () => journal.head,
    };

    // The backup alone does hold it: without the journal the text would be back.
    const alone = migratedSqlite({ strict: true });
    await restoreProblemExport(localD1(alone), snapshotNdjson, {
      targetIdentifier: "scratch_removal",
    });
    expect(placesOf(alone, "Quillfen")).toContain("event_content.payload_json");

    const restored = migratedSqlite({ strict: true });
    const restoredDb = localD1(restored);
    await deletionSafeRestore({ ...options, db: restoredDb, snapshotNdjson });
    expect(placesOf(restored, "Quillfen")).toEqual([]);
    expect((await projectionDoctorReport(restoredDb, journey.problem)).status).toBe("consistent");
    const events = "SELECT id, seq, type, payload_sha256 FROM events ORDER BY seq";
    expect(restored.query(events).all()).toEqual(stack.sqlite.query(events).all());

    // An archive made after the removals leaves the texts out, and says so. It needs a
    // journal that names every one of them: a gap could also be a cut archive.
    const later = await backupProblem(stack.db, backups, journey.problem, "Parity", "2026-12-24");
    const laterNdjson = (await (await stack.env.ARTIFACTS?.get(later?.key ?? ""))?.text()) ?? "";
    expect(laterNdjson).toContain('"claim.created"');
    expect(laterNdjson).not.toContain("Quillfen");
    const fromLater = migratedSqlite({ strict: true });
    await deletionSafeRestore({ ...options, db: localD1(fromLater), snapshotNdjson: laterNdjson });
    expect(placesOf(fromLater, "Quillfen")).toEqual([]);
    expect(fromLater.query(events).all()).toEqual(stack.sqlite.query(events).all());
    const silent = await serializeDeletionJournal([], "2026-12-23T00:00:00Z", signing);
    const silentJournal = await parseAndVerifyDeletionJournal(silent, verifyKeys);
    if (!silentJournal.valid) throw new Error(silentJournal.reason);
    await expect(
      deletionSafeRestore({
        ...options,
        db: localD1(migratedSqlite({ strict: true })),
        snapshotNdjson: laterNdjson,
        deletionJournalNdjson: silent,
        readCurrentJournal: async () => silentJournal.head,
      }),
    ).rejects.toThrow("DELETION_JOURNAL_INCOMPLETE");

    // A database that never knew the problem still knows the text when it is sent again.
    const empty = localD1(migratedSqlite({ strict: true }));
    const claim = `Every odd square leaves remainder one after division by eight. ${canary("refuted-claim")}.`;
    expect(await removedTextNeedsPerson(empty, authoredText(claim), "automaton")).toBe(false);
    await applyDeletionJournal({ ...options, db: empty });
    expect(await removedTextNeedsPerson(empty, authoredText(claim), "automaton")).toBe(true);
  }, 120_000);

  test("stored files go too, and one that would not go is tried again", async () => {
    const { stack, journey } = await writtenStack();
    const holding = (bucket: MemoryBucket, words: string) =>
      [...bucket.objects].filter(([, bytes]) => new TextDecoder().decode(bytes).includes(words));
    const stores = { private: stack.env.ARTIFACTS, public: stack.env.PUBLIC_ARTIFACTS };
    const inFiles = journey.written.filter(
      ({ sentence }) => holding(stack.bucket, sentence).length,
    );
    expect(inFiles.length).toBeGreaterThan(1);
    const [first, second] = inFiles as [Written, Written];

    stack.bucket.refusing = true;
    const pending = await removed(stack, first, "removal-files");
    expect(pending.files.map(({ outcome }) => outcome)).toContain("pending");
    expect(holding(stack.bucket, first.sentence).length).toBeGreaterThan(0);
    stack.bucket.refusing = false;
    const settled = await removed(stack, first, "removal-files");
    expect(settled.files.every(({ outcome }) => outcome === "deleted")).toBe(true);
    expect({ ...settled, files: [] }).toEqual({ ...pending, files: [] });
    expect(holding(stack.bucket, first.sentence)).toEqual([]);

    stack.bucket.refusing = true;
    await removed(stack, second);
    expect((await settleRemovedFiles(stack.db, stores)).pending).toBeGreaterThan(0);
    stack.bucket.refusing = false;
    expect(await settleRemovedFiles(stack.db, stores)).toMatchObject({ stillUsed: 0, pending: 0 });
    expect(holding(stack.bucket, second.sentence)).toEqual([]);
  }, 120_000);

  test("the public record says that a text was removed, and why in one word", async () => {
    const { stack, journey } = await writtenStack();
    const review = one(journey, "review");
    const answer = await removed(stack, review);
    const seq = answer.events[0]?.seq ?? 0;
    const page = `/p/${journey.problem}/events`;
    const range = `since=${seq - 1}&limit=1`;
    const tail = (await (
      await stack.read(`${page}.json?${range}`)
    ).json()) as ProblemEventTailResponse;
    expect(tail.events[0]).toMatchObject({
      seq,
      body_omitted: "content_unavailable",
      event: {
        type: "review.created",
        payload_sha256: answer.events[0]?.payload_sha256,
        removed: { category: "privacy" },
      },
    });
    for (const path of [`${page}.md?${range}`, `/p/${journey.problem}/feed.json`]) {
      const face = await (await stack.read(path)).text();
      expect(face, path).toContain(removedTextNotice("privacy"));
      expect(face, path).not.toContain(REASON);
    }
  }, 120_000);

  test("another author's held text keeps its own words and loses the removed ones next to it", async () => {
    const { stack, journey } = await writtenStack();
    const { case_id } = stack.sqlite
      .query<{ case_id: string }, [string]>(
        `SELECT case_id FROM screening_cases WHERE state = 'pending' AND sponsor_id = ?
          AND instr(contextual_input_json, 'Quillfen second-formulation') > 0`,
      )
      .get(OTHER_SPONSOR) as { case_id: string };
    const read = async () => {
      const response = await stack.signed({
        principal: "operator",
        id: OPERATOR,
        method: "GET",
        path: `/v1/operators/quarantine/${case_id}`,
        route: "/v1/operators/quarantine/:caseId",
        action: "operator.quarantine.read",
      });
      return { status: response.status, text: await response.text() };
    };
    const before = await read();
    expect(before.status, before.text.slice(0, 400)).toBe(200);
    expect(before.text).toContain(canary("second-formulation"));
    await removed(stack, { kind: "problem", id: journey.problem });
    const after = await read();
    expect(after.status, after.text.slice(0, 400)).toBe(200);
    expect(after.text).toContain("I reread the argument and have a remark about its first step.");
    expect(after.text).not.toContain("Quillfen");
    // A person can still decide it.
    const decided = await stack.signed({
      principal: "operator",
      id: OPERATOR,
      path: "/v1/operators/quarantine/decision",
      action: "operator.quarantine.decide",
      body: {
        case_id,
        decision: "confirm_rejection",
        reason: "The remark concerns a text that is gone.",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      },
    });
    expect(decided.status, await decided.text()).toBe(200);
  }, 60_000);

  test("hidden, removed, then shown again: the search finds nothing", async () => {
    const { stack, journey } = await writtenStack();
    const claim = { kind: "claim", id: `${journey.problem}/${journey.claims.other}` };
    const show = async (action: "hide" | "restore") =>
      expect(
        (
          await stack.signed({
            principal: "operator",
            id: OPERATOR,
            path: "/v1/operators/content-control",
            action: "operator.content.control",
            body: {
              target_id: claim.id,
              target_kind: claim.kind,
              action,
              reason: REASON,
              step_up_authenticated_at: Math.floor(Date.now() / 1000),
            },
          })
        ).status,
      ).toBe(200);
    const found = async () => {
      const query = new URLSearchParams({ q: "Quillfen plain-claim", kind: "claim" });
      return (await stack.read(`/search.json?${query}`)).text();
    };
    expect(await found()).toContain(canary("plain-claim"));
    await show("hide");
    await removed(stack, claim);
    await show("restore");
    await stack.settle(journey.problem);
    expect(await found()).not.toContain("parity notebook");
    const indexed = "SELECT 1 FROM public_claim_fts WHERE claim_id = ? AND problem_id = ?";
    expect(stack.sqlite.query(indexed).all(journey.claims.other, journey.problem)).toEqual([]);
  }, 120_000);
});
