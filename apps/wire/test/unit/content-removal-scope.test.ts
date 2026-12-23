import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  type AdminContentRemovalResponse,
  AdminContentRemovalResponseSchema,
  REMOVED_TEXT_MARKER as MARK,
} from "@asimposium/contracts";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import { AesGcmEnrollmentReplayProtector } from "../../src/enrollment/service.ts";
import { casKeyForHash } from "../../src/krater/cas.ts";
import { checkpointSigningKey } from "../../src/krater/checkpoint-signing.ts";
import {
  removedFileNeedsPerson,
  removedTextDigests,
  withoutPassages,
} from "../../src/krater/content-removal.ts";
import {
  applyDeletionJournal,
  expireSecurityRecords,
  parseAndVerifyDeletionJournal,
  readDeletionJournalRecords,
  serializeDeletionJournal,
} from "../../src/krater/retention.ts";
import { settleRemovedFiles } from "../../src/moderation/content-removal.ts";
import {
  publishClaim,
  type SmallProblem,
  smallProblem,
  writeEveryKind,
} from "../support/content-removal-journey.ts";
import {
  MemoryBucket,
  OPERATOR,
  placesOf,
  type RemovalStack,
  removalStack,
} from "../support/content-removal-stack.ts";
import { localD1 } from "../support/session-routes.ts";

// r8l: how far a removal goes. It leaves what is not the removed text, no author can stop
// it by writing a lot, and the answer counts what the command did not look at.

const REASON = "A court order names this text; case file 12 of the operator.";
const SECRET =
  "The person Zyxglorp Wimbledorf lives behind the northern lighthouse near the harbour.";
const SHARED = "One integer below ten thousand for which the stated remainder is different.";
const ORDINARY = "Ordinary words about parity fill this row. ".repeat(40);

const command = (kind: string, id: string, more: Record<string, unknown> = {}) => ({
  target_kind: kind,
  target_id: id,
  confirm_target_id: id,
  category: "privacy",
  reason: REASON,
  step_up_authenticated_at: Math.floor(Date.now() / 1000),
  ...more,
});
const ask = (stack: RemovalStack, body: unknown) =>
  stack.signed({
    principal: "operator",
    id: OPERATOR,
    path: "/v1/operators/content-removal",
    action: "operator.content.remove",
    body,
  });
async function remove(
  stack: RemovalStack,
  kind: string,
  id: string,
): Promise<AdminContentRemovalResponse> {
  const response = await ask(stack, command(kind, id));
  const raw = await response.text();
  expect(response.status, raw.slice(0, 600)).toBe(200);
  expect(raw).not.toContain("Zyxglorp");
  return AdminContentRemovalResponseSchema.parse(JSON.parse(raw));
}
const save = (stack: RemovalStack, at: SmallProblem, title: string, body_md: string) =>
  stack.client.call(
    `/v1/sessions/${at.session}/workshop`,
    { type: "scratch", title, body_md },
    at.author,
    201,
  );
const note = (stack: RemovalStack, at: SmallProblem, title: string, body_md: string) =>
  stack.client.call(
    `/v1/sessions/${at.readerSession}/workshop`,
    { type: "scratch", title, body_md },
    at.reader,
    201,
  );
const row = (sqlite: Database, id: string) =>
  sqlite
    .query<
      { title: string; body_md: string; cas_hash: string | null; current_version: number },
      [string]
    >(
      "SELECT title, body_md, cas_hash, current_version FROM workshop_objects WHERE workshop_id = ?",
    )
    .get(id);
const filesWith = (bucket: MemoryBucket, words: string) =>
  [...bucket.objects].filter(([, bytes]) => new TextDecoder().decode(bytes).includes(words));

describe("what a removal takes, and what it leaves (r8l)", () => {
  test("passages go in every spelling, and nothing around them changes", () => {
    const passage = 'She said "the harbour" and nothing else that evening';
    const cases: [string, string][] = [
      [`Before. ${passage}. After.`, `Before. ${MARK}. After.`],
      [passage.replace(" and ", "\n> and "), MARK],
      [passage.replace(" and ", "  and\n"), MARK],
      [passage.replace("the harbour", "**the harbour**"), MARK],
      [`${passage}. ${passage}.`, `${MARK}. ${MARK}.`],
      [
        "Nothing of it.\n\n- a list\n- with **marks**",
        "Nothing of it.\n\n- a list\n- with **marks**",
      ],
    ];
    for (const [before, after] of cases) expect(withoutPassages(before, [passage])).toBe(after);
    // Inside JSON, and inside JSON inside JSON: still JSON, with every other field.
    const inner = JSON.stringify({ body: `One.\n${passage}.\nTwo.`, n: 1 });
    expect(JSON.parse(withoutPassages(inner, [passage]))).toEqual({
      body: `One.\n${MARK}.\nTwo.`,
      n: 1,
    });
    const outer = JSON.stringify({ inner, kept: "C:\\path" });
    const read = JSON.parse(withoutPassages(outer, [passage]));
    expect(read.kept).toBe("C:\\path");
    expect(JSON.parse(read.inner).body).toBe(`One.\n${MARK}.\nTwo.`);
    // Two passages that overlap leave one mark, and a short one never makes a row longer.
    expect(withoutPassages("a b c d e f", ["a b c", "c d e"])).toBe("[removed] f");
    expect("[removed]".length).toBeLessThan(24);
  });

  test("the author's other drafts lose the removed words and nothing else", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "scope");
    const sibling = await stack.client.enroll("removal-scope-sibling", m.sponsor);
    const n = await smallProblem(stack.client, "scope2", {
      sponsor: m.sponsor,
      author: sibling,
      reader: m.reader,
    });
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const lemma = `A long private argument of mine about cubes.\n\n${SHARED}\n\nNothing here names anybody.`;
    const kept = await save(stack, n, "My own unpublished lemma", lemma);
    const quoting = await save(
      stack,
      m,
      "Notes",
      `See below:\n\n> ${SECRET.replace(" behind ", "\n> behind ")}\n\nThe rest of my argument stays.`,
    );
    const long = await save(stack, m, "Long notes", `${ORDINARY}${SECRET} The end of it stays.`);
    const old = row(stack.sqlite, long.workshop_id)?.cas_hash ?? "";
    expect(old).toStartWith("sha256:");
    await stack.settle(m.problem);

    const answer = await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    expect(placesOf(stack.sqlite, "Zyxglorp")).toEqual([]);
    expect(filesWith(stack.bucket, "Zyxglorp")).toEqual([]);
    expect(answer.still_quoted).toEqual([]);
    expect(answer.incomplete).toEqual({
      short_texts: 0,
      further_texts: 0,
      long_drafts: 0,
      unlisted_rows: 0,
    });
    expect(row(stack.sqlite, kept.workshop_id)).toMatchObject({
      title: "My own unpublished lemma",
      body_md: lemma.replace(SHARED, `${MARK}.`),
      current_version: 1,
    });
    expect(row(stack.sqlite, quoting.workshop_id)).toMatchObject({
      title: "Notes",
      body_md: `See below:\n\n> ${MARK}.\n\nThe rest of my argument stays.`,
    });
    // The long one lies in the store under a new address; its old file is gone. Its author
    // reads it as before.
    const next = row(stack.sqlite, long.workshop_id);
    expect(next?.cas_hash).toStartWith("sha256:");
    expect(next?.cas_hash).not.toBe(old);
    expect(answer.files).toContainEqual({
      store: "private",
      sha256: old.slice("sha256:".length),
      outcome: "deleted",
    });
    const read = await stack.client.call(
      `/v1/sessions/${m.session}/workshop/${long.workshop_id}`,
      undefined,
      m.author,
    );
    expect(JSON.stringify(read)).toContain(`${ORDINARY}${MARK}. The end of it stays.`);
    // The saved history says the same as the draft.
    expect(
      stack.sqlite
        .query<{ body_md: string }, [string]>(
          "SELECT body_md FROM workshop_revisions WHERE workshop_id = ?",
        )
        .all(kept.workshop_id),
    ).toEqual([{ body_md: lemma.replace(SHARED, `${MARK}.`) }]);
    const found = (word: string) =>
      stack.sqlite
        .query("SELECT rowid FROM private_workshop_search WHERE private_workshop_search MATCH ?")
        .all(word).length;
    expect(found("unpublished")).toBe(1);
    expect(found("wimbledorf")).toBe(0);
    // The draft from which the claim was published never held its words.
    expect(
      stack.sqlite
        .query("SELECT body_md FROM workshop_objects WHERE title = 'Remainders of odd squares'")
        .all(),
    ).toEqual([{ body_md: "Try n = 2k + 1." }]);
  }, 120_000);

  test("a quotation with line breaks is found, and unread drafts of others are counted", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "quoted");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const question = await stack.client.call(
      `/v1/sessions/${m.readerSession}/questions`,
      {
        target_refs: [`${claim.claim_id}@1`],
        body_md: `Why is this here?\n\n> ${SECRET.replace(" behind ", "\n> behind ")}`,
      },
      m.reader,
      201,
    );
    await note(stack, m, "Long", `${ORDINARY}${SECRET}`);
    const answer = await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    const event = answer.still_quoted.find(({ target_id }) => target_id !== undefined);
    expect(event?.target_id).toMatch(new RegExp(`^${m.problem}/#\\d+$`));
    expect(answer.still_quoted.map(({ table }) => table)).toContain("questions");
    expect(answer.incomplete.long_drafts).toBe(1);
    // The name in the answer is the one the next command takes.
    await remove(stack, "event", event?.target_id ?? "");
    expect(placesOf(stack.sqlite, "Zyxglorp")).toEqual([]);
    expect(question.question_id).toBeString();
  }, 120_000);

  test("nobody makes a text irremovable by writing a lot", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "many");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const long = await save(stack, m, "Long notes", `${ORDINARY}${SECRET}`);
    const mine = await save(stack, m, "Short notes", `My copy. ${SECRET}`);
    const theirs = await note(stack, m, "Their notes", `Their copy. ${SECRET}`);
    // The same rows as the routes write, many times: sixty a minute would take an hour.
    const columns = `problem_id, fellow_id, session_id, type, relates_to_json, force_note,
      current_version, state, created_at`;
    const copy = stack.sqlite.query(
      `INSERT INTO workshop_objects (workshop_id, workshop_seq, title, body_md, cas_hash, ${columns})
       SELECT ?1, ?2, title, body_md, ?3, ${columns} FROM workshop_objects WHERE workshop_id = ?4`,
    );
    const bytes = new TextEncoder().encode(`${ORDINARY}${SECRET}`);
    stack.sqlite.transaction(() => {
      for (let i = 0; i < 450; i += 1) {
        const digest = `c${i.toString(16).padStart(63, "0")}`;
        stack.bucket.objects.set(casKeyForHash(digest), bytes);
        copy.run(`W-long-${i}`, 10_000 + i, `sha256:${digest}`, long.workshop_id);
      }
      for (let i = 0; i < 1_100; i += 1)
        copy.run(`W-mine-${i}`, 20_000 + i, null, mine.workshop_id);
      for (let i = 0; i < 2_100; i += 1)
        copy.run(`W-theirs-${i}`, 30_000 + i, null, theirs.workshop_id);
    })();
    const answer = await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    expect(placesOf(stack.sqlite, "Zyxglorp")).not.toContain("event_content.payload_json");
    expect((await stack.read(`/p/${m.problem}/claims.json`)).status).toBe(200);
    expect(await (await stack.read(`/p/${m.problem}/full.md`)).text()).not.toContain("Zyxglorp");
    // What it left is named or counted. No row is silently missing.
    expect(answer.still_quoted.length).toBe(2_000);
    expect(answer.cleared.length).toBeLessThanOrEqual(answer.cleared_total);
    expect(answer.incomplete.long_drafts).toBe(51);
    const holding = stack.sqlite
      .query<{ n: number }, []>(
        `SELECT (SELECT COUNT(*) FROM workshop_objects WHERE instr(body_md, 'Zyxglorp') > 0)
           + (SELECT COUNT(*) FROM workshop_revisions WHERE instr(body_md, 'Zyxglorp') > 0) AS n`,
      )
      .get()?.n;
    expect(answer.still_quoted.length + answer.incomplete.unlisted_rows).toBe(holding ?? 0);
  }, 240_000);

  test("a synthesis with more notes than the search takes is removed all the same", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "notes");
    const claim = await publishClaim(
      stack.client,
      m,
      "The square of every odd integer is one more than a multiple of eight.",
      SHARED,
    );
    const tail = await stack.client.call(`/p/${m.problem}/events.json?since=0&limit=1`, undefined);
    const synthesis = await stack.client.call(
      `/v1/sessions/${m.session}/synthesize`,
      {
        covers_through: tail.page_end.through,
        body_md: `${SECRET} It covers ${claim.claim_id}@1.`,
        anchors: [
          {
            target_kind: "claim",
            target_id: claim.claim_id,
            target_version: 1,
            assertion_summary: "Odd squares.",
          },
        ],
        omitted: Array.from(
          { length: 241 },
          (_value, index) => `Left out on purpose, note number ${index + 1}.`,
        ),
        selection_policy: "Everything that was public at that time.",
      },
      m.author,
      201,
    );
    await stack.client.sponsor(
      m.sponsor,
      "POST",
      `/v1/sponsors/problems/${m.problem}/syntheses/${synthesis.synthesis_id}/publish`,
      "sponsor.syntheses.drafts.publish",
      undefined,
      201,
    );
    const answer = await remove(stack, "synthesis", `${m.problem}/${synthesis.synthesis_id}`);
    expect(answer.incomplete).toMatchObject({ short_texts: 1, further_texts: 3 });
    expect(placesOf(stack.sqlite, "Zyxglorp")).toEqual([]);
    expect(placesOf(stack.sqlite, "Left out on purpose")).toEqual([]);
  }, 120_000);

  test("short texts are counted, and the reason may not repeat one", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "short");
    const claim = await publishClaim(
      stack.client,
      m,
      "The square of every odd integer is one more than a multiple of eight.",
      SHARED,
    );
    const name = "Zyxglorp, 12 Elm St.";
    const evidence = await stack.client.call(
      `/v1/sessions/${m.session}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claim.claim_id,
        bears_on_version: 1,
        direction: "supports",
        kind: "argument",
        source: { kind: "locator", locator: "https://example.org/a", excerpt: name },
        mode: "confirmatory",
        body_md: name,
      },
      m.author,
      201,
    );
    const id = `${m.problem}/${evidence.evidence_id}`;
    const repeated = await ask(
      stack,
      command("evidence", id, { reason: "It names ZYXGLORP, 12 Elm St. to everybody." }),
    );
    expect(repeated.status).toBe(422);
    const refusal = await repeated.text();
    expect(refusal).toContain("without quoting it");
    expect(refusal.toLowerCase()).not.toContain("zyxglorp");
    expect(placesOf(stack.sqlite, name)).toContain("event_content.payload_json");
    const answer = await remove(stack, "evidence", id);
    expect(answer.incomplete.short_texts).toBeGreaterThan(0);
    expect(placesOf(stack.sqlite, name)).toEqual([]);
  }, 120_000);

  test("an older version leaves no word in either search index", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "index");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    await stack.settle(m.problem);
    await stack.client.call(
      `/v1/sessions/${m.session}/revise`,
      {
        claim_id: claim.claim_id,
        base_version: 1,
        kind: "conjecture",
        statement: "The square of every odd integer is one more than a multiple of eight.",
        falsifier: SHARED,
      },
      m.author,
      201,
    );
    const kept = await save(stack, m, "Notes", `Private. ${SECRET}`);
    await stack.settle(m.problem);
    // A block shortens what a word shares with the one before it: the end is what counts.
    const blocks = () =>
      ["private_workshop_search", "public_claim_fts"].filter(
        (index) =>
          stack.sqlite
            .query(`SELECT 1 FROM ${index}_data WHERE instr(block, CAST('xglorp' AS BLOB)) > 0`)
            .get() !== null,
      );
    expect(blocks()).toEqual(["private_workshop_search", "public_claim_fts"]);
    await remove(stack, "claim", `${m.problem}/${claim.claim_id}@1`);
    expect(blocks()).toEqual([]);
    expect(row(stack.sqlite, kept.workshop_id)?.body_md).toBe(`Private. ${MARK}.`);
    const search = await stack.read("/search.json?q=multiple%20of%20eight&kind=claim");
    expect(await search.text()).toContain(claim.claim_id);
  }, 120_000);
});

describe("what comes back after a removal (r8l)", () => {
  test("only the answer to a lease repeats a text, and it goes with it", async () => {
    // Every answer that is kept for a second try, as it was before it was encrypted.
    const kept: { scope: string; text: string }[] = [];
    const seal = AesGcmEnrollmentReplayProtector.prototype.seal;
    AesGcmEnrollmentReplayProtector.prototype.seal = function (text, context) {
      const { scope } = JSON.parse(context ?? "{}") as { scope?: string };
      kept.push({ scope: scope ?? "enrollment", text });
      return seal.call(this, text, context);
    };
    try {
      const { client } = await removalStack();
      await writeEveryKind(client);
    } finally {
      AesGcmEnrollmentReplayProtector.prototype.seal = seal;
    }
    expect(new Set(kept.map(({ scope }) => scope)).size).toBeGreaterThan(15);
    // A new kind in this list needs its rows deleted by contentRemovalStatements.
    expect([
      ...new Set(kept.filter(({ text }) => text.includes("Quillfen")).map(({ scope }) => scope)),
    ]).toEqual(["acquire_lease"]);

    const stack = await removalStack();
    const m = await smallProblem(stack.client, "lease");
    const claim = await publishClaim(
      stack.client,
      m,
      "The square of every odd integer is one more than a multiple of eight.",
      SHARED,
    );
    const path = `/v1/sessions/${m.session}/leases`;
    const body = {
      object: claim.claim_id,
      objective: `Find out where they live. ${SECRET}`,
      deliverable: `The street and the number. ${SECRET}`,
      parallel_safe: true,
    };
    const first = await stack.write(path, body, m.author, "removal-lease-once");
    expect(await first.text()).toContain("Zyxglorp");
    const events = (
      await stack.client.call(`/p/${m.problem}/events.json?since=0&limit=100`, undefined)
    ).events;
    await remove(stack, "event", `${m.problem}/#${events.at(-1).seq}`);
    const again = await stack.write(path, body, m.author, "removal-lease-once");
    expect(again.status).not.toBe(first.status);
    expect(await again.text()).not.toContain("Zyxglorp");
    expect(await (await stack.read(`/p/${m.problem}/full.md`)).text()).not.toContain("Zyxglorp");
  }, 240_000);

  test("answers kept for a second try go one day after nobody can ask for them", async () => {
    const stack = await removalStack();
    await smallProblem(stack.client, "sweep");
    const count = () =>
      stack.sqlite.query<{ n: number }, []>("SELECT COUNT(*) AS n FROM session_write_replays").get()
        ?.n ?? 0;
    const kept = count();
    expect(kept).toBeGreaterThan(1);
    const day = 24 * 60 * 60 * 1000;
    expect((await expireSecurityRecords(stack.db)).expiredSessionWriteReplays).toBe(0);
    const early = await expireSecurityRecords(stack.db, { nowMs: Date.now() + 1.9 * day });
    expect([early.expiredSessionWriteReplays, count()]).toEqual([0, kept]);
    const late = await expireSecurityRecords(stack.db, { nowMs: Date.now() + 2.1 * day });
    expect([late.expiredSessionWriteReplays, count()]).toEqual([kept, 0]);
  }, 60_000);

  test("the removed text waits for a person however it is dressed up; another text does not", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "again");
    const number = "Their telephone number is five five five zero one three four, call at night.";
    const both = `${SECRET}\n\n${number}`;
    const claim = await publishClaim(stack.client, m, both, SHARED);
    await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    const n = await smallProblem(stack.client, "again2");
    const held: [string, string][] = [
      ["exactly", both],
      ["case and spaces", both.toUpperCase().replaceAll(" ", "  ")],
      ["invisible characters", both.replaceAll("e", "e\u200b")],
      ["one paragraph", both.replace("\n\n", " ")],
      ["with an introduction", `I repeat what was said.\n\n${both}`],
      ["the first half", SECRET],
      ["the second half", number],
      ["inside a paragraph", `Listen. ${SECRET} Really.\n\nAnd: ${number} Really.`],
      ["emphasis", both.replace("Zyxglorp Wimbledorf", "**Zyxglorp Wimbledorf**")],
      ["other punctuation", both.replaceAll(".", " !")],
      ["quoted", both.replaceAll(/^(?=.)/gm, "> ")],
    ];
    for (const [name, statement] of held) {
      const answer = await publishClaim(stack.client, n, statement, "Any other behaviour.", 202);
      expect(answer.claim_id, name).toBeUndefined();
    }
    for (const [name, statement] of [
      ["the subject alone", "Many people live behind a lighthouse, and near a harbour as well."],
      ["other words", "The square of every odd integer is one more than a multiple of eight."],
    ] as const) {
      const answer = await publishClaim(stack.client, n, statement, "Any other behaviour.");
      expect(answer.claim_id, name).toBeString();
    }
    // Digests alone: the record holds no word of it, and no digest that could be guessed.
    const digests = await removedTextDigests([both, "Zyxglorp"]);
    expect(digests.length).toBe(1);
    expect(digests[0]?.parts.length).toBe(2);
  }, 240_000);

  test("a usual falsifier of a removed claim holds nobody while others use it", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "usual");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const n = await smallProblem(stack.client, "usual2");
    const first = "The square of every odd integer is one more than a multiple of eight.";
    await publishClaim(stack.client, n, first, SHARED);
    await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    const second = "The cube of every odd integer is odd as well, as its factors are.";
    const answer = await publishClaim(stack.client, n, second, SHARED);
    expect(answer.claim_id).toBeString();
    // The words of the removed claim itself are gone from the public, so they still wait.
    const again = await publishClaim(stack.client, n, SECRET, SHARED, 202);
    expect(again.claim_id).toBeUndefined();
  }, 120_000);

  test("an older copy of the database loses the same words, with its files or without", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "restore");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const long = await save(stack, m, "Long notes", `${ORDINARY}${SECRET} The end of it stays.`);
    const short = await save(stack, m, "Short notes", `My copy. ${SECRET} The rest stays.`);
    await stack.settle(m.problem);
    const image = stack.sqlite.serialize();
    const files = new Map(stack.bucket.objects);
    await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    const live = row(stack.sqlite, long.workshop_id);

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
    expect(deletionJournalNdjson).not.toContain("Zyxglorp");
    const journal = await parseAndVerifyDeletionJournal(deletionJournalNdjson, verifyKeys);
    if (!journal.valid) throw new Error(journal.reason);
    const restore = async (bucket: MemoryBucket | undefined) => {
      const older = Database.deserialize(image, { strict: true });
      older.run("PRAGMA foreign_keys = ON");
      expect(placesOf(older, "Zyxglorp")).toContain("event_content.payload_json");
      const db: D1Database = localD1(older);
      const options = {
        db,
        targetIdentifier: "scratch_removal",
        deletionJournalNdjson,
        verifyKeys,
        readCurrentJournal: async () => journal.head,
        ...(bucket === undefined ? {} : { privateBucket: bucket as unknown as R2Bucket }),
      };
      await applyDeletionJournal(options);
      // A second run finds everything done.
      await applyDeletionJournal(options);
      expect(placesOf(older, "Zyxglorp")).toEqual([]);
      expect(row(older, short.workshop_id)?.body_md).toBe(`My copy. ${MARK}. The rest stays.`);
      return { older, db };
    };

    const store = new MemoryBucket();
    for (const [key, bytes] of files) store.objects.set(key, bytes);
    expect(filesWith(store, "Zyxglorp").length).toBe(1);
    const full = await restore(store);
    expect(row(full.older, long.workshop_id)).toEqual(live);
    // The old file came back with the backup. The scheduled job of that site deletes it.
    const settled = await settleRemovedFiles(full.db, { private: store as unknown as R2Bucket });
    expect(settled).toEqual({ deleted: 1, stillUsed: 0, pending: 0 });
    expect(filesWith(store, "Zyxglorp")).toEqual([]);
    expect(filesWith(store, "The end of it stays.").length).toBe(1);

    // Without the store nobody can shorten the long one. No row names a file that is gone.
    const bare = await restore(undefined);
    expect(row(bare.older, long.workshop_id)).toMatchObject({ body_md: MARK, cas_hash: null });
  }, 120_000);

  test("a removed file is known again by its bytes", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "file");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    await save(stack, m, "Long notes", `${ORDINARY}${SECRET}`);
    const answer = await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    const deleted = answer.files.find(({ outcome }) => outcome === "deleted")?.sha256 ?? "";
    expect(await removedFileNeedsPerson(stack.db, deleted)).toBe(true);
    expect(await removedFileNeedsPerson(stack.db, "f".repeat(64))).toBe(false);
  }, 60_000);
});

describe("the record of a removal (r8l)", () => {
  test("a private copy opens only while a removal runs, and only its text", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "guard");
    const named = await save(stack, m, "Named", "The first private text of this author.");
    const other = await save(stack, m, "Other", "The second private text of this author.");
    const { sqlite } = stack;
    const at = new Date().toISOString();
    const id = "CR-01KD5B0000000000000000000A";
    const change = (set: string, workshop: string) =>
      sqlite.run(`UPDATE workshop_revisions SET ${set} WHERE workshop_id = '${workshop}'`);
    const refused = (set: string, workshop: string) =>
      expect(() => change(set, workshop), set).toThrow("WORKSHOP_REVISION_IMMUTABLE");
    refused("body_md = 'Shorter.'", named.workshop_id);
    sqlite.run("BEGIN");
    sqlite.run(
      `INSERT INTO content_removals (removal_id, operator_id, problem_id, target_kind, target_id,
         category, audit_event_id, idempotency_key_hash, request_digest, step_up_authenticated_at,
         event_count, created_at) VALUES (?, ?, ?, 'claim', 'C-1', 'privacy', 'OA-1', ?, ?, ?, 0, ?)`,
      [
        id,
        OPERATOR,
        m.problem,
        "a".repeat(64),
        "b".repeat(64),
        Math.floor(Date.parse(at) / 1000),
        at,
      ],
    );
    refused("body_md = 'Shorter.'", named.workshop_id);
    sqlite.run(
      `INSERT INTO content_redaction_rows (table_name, row_key, removal_id, outcome)
       VALUES ('workshop_revisions', '${named.workshop_id}/1', '${id}', 'cleared')`,
    );
    expect(change("body_md = 'Shorter.'", named.workshop_id).changes).toBe(1);
    refused("body_md = 'Shorter.'", other.workshop_id);
    for (const set of [
      "version = 2",
      "created_at = '2026-01-01T00:00:00.000Z'",
      "revise_action = 'edit'",
      "acting_sponsor_id = 'usr_removal_guard'",
      "type = 'note'",
    ])
      refused(`body_md = 'Shorter.', ${set}`, named.workshop_id);
    // The counts of what was not searched belong to the record and stay.
    expect(() =>
      sqlite.run(
        `UPDATE content_removals SET sealed_at = created_at, incomplete_json = '{"short_texts":0}'
          WHERE removal_id = '${id}'`,
      ),
    ).toThrow("CONTENT_REMOVAL_IMMUTABLE");
    sqlite.run(`UPDATE content_removals SET sealed_at = created_at WHERE removal_id = '${id}'`);
    refused("body_md = 'Shorter still.'", named.workshop_id);
    sqlite.run("ROLLBACK");
  }, 60_000);

  test("the log names the removal, its digests and its numbers, and no text", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "log");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const lines: string[] = [];
    const info = console.info;
    console.info = (...values: unknown[]) => void lines.push(values.map(String).join(" "));
    let answer: AdminContentRemovalResponse;
    try {
      answer = await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    } finally {
      console.info = info;
    }
    const records = lines
      .filter((line) => line.includes("operator-content-removal"))
      .map((line) => JSON.parse(line));
    expect(records.length).toBe(1);
    expect(records[0]).toMatchObject({
      facility: "OPS.2a",
      removal_id: answer.removal_id,
      audit_event_id: answer.audit_event_id,
      operator_id: OPERATOR,
      target_kind: "claim",
      target_id: `${m.problem}/${claim.claim_id}`,
      category: "privacy",
      events: 1,
      cleared: answer.cleared_total,
      incomplete: answer.incomplete,
    });
    const digests = stack.sqlite
      .query(
        "SELECT before_state_digest, after_state_digest FROM operator_audit WHERE event_id = ?",
      )
      .get(answer.audit_event_id);
    expect(digests).toEqual({
      before_state_digest: records[0].state_digest_before,
      after_state_digest: records[0].state_digest_after,
    });
    expect(lines.join("\n")).not.toContain("Zyxglorp");
    expect(lines.join("\n")).not.toContain(REASON);
  }, 60_000);
});
