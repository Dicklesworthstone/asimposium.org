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
  jsonWithoutPassages,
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
/** Before the transaction of its first, its second … try, the removal meets another write. The
 * answer counts the tries. */
function betweenSearchAndTransaction(
  stack: RemovalStack,
  writes: readonly (() => Promise<unknown>)[],
): () => number {
  let opened = false;
  let tries = 0;
  (stack.env as { DB: D1Database }).DB = {
    prepare(query: string) {
      if (query.includes("INSERT INTO content_removals ")) opened = true;
      return stack.db.prepare(query);
    },
    async batch(statements: Parameters<D1Database["batch"]>[0]) {
      if (opened) {
        opened = false;
        await writes[tries]?.();
        tries += 1;
      }
      return stack.db.batch(statements);
    },
  } as unknown as D1Database;
  return () => tries;
}
const save = (
  stack: RemovalStack,
  at: SmallProblem,
  title: string,
  body_md: string,
  more: Record<string, unknown> = {},
) =>
  stack.client.call(
    `/v1/sessions/${at.session}/workshop`,
    { type: "scratch", title, body_md, ...more },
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
/** The journal of this site as a restore of another copy receives it. */
async function journalOf(stack: RemovalStack) {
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
  const journal = await parseAndVerifyDeletionJournal(deletionJournalNdjson, verifyKeys);
  if (!journal.valid) throw new Error(journal.reason);
  return {
    targetIdentifier: "scratch_removal",
    deletionJournalNdjson,
    verifyKeys,
    readCurrentJournal: async () => journal.head,
  };
}

describe("what a removal takes, and what it leaves (r8l)", () => {
  test("passages go in every spelling, and nothing around them changes", () => {
    const passage = 'She said "the harbour" and nothing else that evening';
    const wanted = [passage.toLowerCase()];
    const cases: [string, string][] = [
      [`Before. ${passage}. After.`, `Before. ${MARK}. After.`],
      [passage.replace(" and ", "\n> and "), MARK],
      [passage.replace(" and ", "  and\n"), MARK],
      [passage.replace("the harbour", "**the harbour**"), MARK],
      [passage.replace("the harbour", "__the harbour__"), MARK],
      [passage.toUpperCase(), MARK],
      [passage.replace("nothing", "nothing,"), MARK],
      [passage.replace(" and ", "\n>and "), MARK],
      [`${passage}. ${passage}.`, `${MARK}. ${MARK}.`],
      [passage.replace("the harbour", "[the harbour](https://example.org/map)"), MARK],
      [passage.replace(" and ", "&nbsp;and&#32;"), MARK],
      [passage.replace(" and ", "\u0007 and\u001b "), MARK],
      [passage.replace("harbour", "harb\u00adour"), MARK],
      // The row of a long draft holds only its beginning.
      [`Before. ${passage.slice(0, 44)}`, `Before. ${MARK}`],
      [
        "Nothing of it.\n\n- a list\n- with **marks**",
        "Nothing of it.\n\n- a list\n- with **marks**",
      ],
    ];
    for (const [before, after] of cases) expect(withoutPassages(before, wanted)).toBe(after);
    // Inside JSON, and inside JSON inside JSON: still JSON, with every other field.
    const inner = JSON.stringify({ body: `One.\n${passage}.\nTwo.`, n: 1 });
    expect(JSON.parse(jsonWithoutPassages(inner, wanted) ?? "")).toEqual({
      body: `One.\n${MARK}.\nTwo.`,
      n: 1,
    });
    const outer = JSON.stringify({ inner, kept: "C:\\path" });
    const read = JSON.parse(jsonWithoutPassages(outer, wanted) ?? "");
    expect(read.kept).toBe("C:\\path");
    expect(JSON.parse(read.inner).body).toBe(`One.\n${MARK}.\nTwo.`);
    // A character that JSON writes as an escape, also twice, hides nothing.
    const control = JSON.stringify({ body: `One. ${passage.replace(" and ", "\u000c\tand\n")}.` });
    for (const written of [control, JSON.stringify({ inner: control })])
      expect(jsonWithoutPassages(written, wanted)).toContain(`One. ${MARK}.`);
    // Other forms of a letter or of a digit are the same letter and digit.
    for (const [removed, copy] of [
      ["In ℤ, n² leaves the remainder ½ or none.", "In Z, n2 leaves the remainder 1/2 or none."],
      ["Der Verfasser wohnt in Köln.", "der verfasser wohnt in Ko\u0308ln."],
      ["ОНА ЖИВЁТ В ГАВАНИ", "она живёт в гавани"],
    ] as const)
      expect(withoutPassages(copy, [removed]), copy).not.toContain(copy.slice(0, 6));
    // Two passages that overlap leave one mark, and a short one never makes a row longer.
    expect(withoutPassages("a b c d e f", ["a b c", "c d e"])).toBe("[removed] f");
    expect("[removed]".length).toBeLessThan(24);
    // A column without the words keeps its bytes. One whose structure spells them goes.
    const spaced = '{ "body": "Nothing of it." }';
    expect(jsonWithoutPassages(spaced, wanted)).toBe(spaced);
    const pair = JSON.stringify({ body: "It ends in four.", falsifier: "Another end." });
    expect(jsonWithoutPassages(pair, ['ends in four.""falsifier'])).toBeNull();
    expect(jsonWithoutPassages(pair, ["it ends in four"])).toBe(
      JSON.stringify({ body: "[removed].", falsifier: "Another end." }),
    );
  });

  test("words that look like the structure of a private row do not stop a removal", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "structure");
    const intent = {
      kind: "conjecture",
      statement: "Every even square is a multiple of four in the end.",
      falsifier: "An even square that is no multiple of four.",
    };
    const draft = await save(stack, m, "Next claim", "My notes.", {
      type: "claim-draft",
      publication: intent,
    });
    const proposals = `/v1/problems/${m.problem}/statement-proposals`;
    await stack.client.call(
      proposals,
      {
        session_id: m.session,
        base_statement_version: 1,
        statement: "Decide whether an integer and its cube always have the same parity.",
        falsifier: "An integer whose cube has the opposite parity.",
        motivation: "It is the next case of the same wider question about powers.",
      },
      m.author,
      201,
    );
    const stored = () =>
      stack.sqlite
        .query<{ draft: string | null; proposal: string }, [string]>(
          `SELECT (SELECT publication_json FROM workshop_objects WHERE workshop_id = ?) AS draft,
             (SELECT payload_json FROM problem_statement_proposals) AS proposal`,
        )
        .get(draft.workshop_id);
    const before = stored();
    // Both fragments end inside the name of a field.
    const fragment = (json: string, words: string) =>
      json.slice(json.indexOf(words), json.indexOf('":', json.indexOf(words)));
    const looksLikeRows = [
      fragment(before?.draft ?? "", "Every even square"),
      fragment(before?.proposal ?? "", "An integer whose cube"),
    ];
    for (const words of looksLikeRows) expect(words).toContain('","');
    const claim = await publishClaim(
      stack.client,
      m,
      `${SECRET}\n\n${looksLikeRows.join("\n\n")}`,
      "Some other behaviour of an even square.",
    );
    await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    expect(placesOf(stack.sqlite, "Zyxglorp")).toEqual([]);
    const after = stored();
    // Each lost the sentence that the removed text repeats, and nothing next to it.
    const marked = (json: string | null | undefined, field: string) => ({
      ...JSON.parse(json ?? ""),
      [field]: `${MARK}.`,
    });
    expect(JSON.parse(after?.draft ?? "")).toEqual(marked(before?.draft, "statement"));
    expect(JSON.parse(after?.proposal ?? "")).toEqual(marked(before?.proposal, "falsifier"));
    // The author still reads the draft, and the page of proposals still answers.
    const read = await stack.client.call(
      `/v1/sessions/${m.session}/workshop/${draft.workshop_id}`,
      undefined,
      m.author,
    );
    expect(JSON.stringify(read)).toContain("My notes.");
    // Another proposal is as possible as before.
    const next = await stack.write(
      proposals,
      {
        session_id: m.session,
        base_statement_version: 1,
        statement: "Decide whether an integer and its fifth power always have the same parity.",
        falsifier: "An integer whose fifth power has the opposite parity.",
        motivation: "It is a later case of the same wider question about powers.",
      },
      m.author,
      "removal-structure-next",
    );
    expect(next.status).toBe(201);
  }, 120_000);

  test("capitals, commas and marks of emphasis hide no copy", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "spelling");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const spellings = [
      SECRET.toUpperCase(),
      SECRET.replace("Wimbledorf lives", "Wimbledorf, lives"),
      SECRET.replace("Zyxglorp Wimbledorf", "_Zyxglorp Wimbledorf_"),
      SECRET.replace(" behind ", "\n>behind "),
    ];
    const drafts = [];
    for (const [index, words] of spellings.entries())
      drafts.push(await save(stack, m, `Copy ${index}`, `Mine. ${words} And more.`));
    for (const words of [SECRET.toLowerCase(), `>${SECRET.replace(" behind ", "\n>behind ")}`])
      await stack.client.call(
        `/v1/sessions/${m.readerSession}/questions`,
        { target_refs: [`${claim.claim_id}@1`], body_md: `Why is this here?\n\n${words}` },
        m.reader,
        201,
      );
    const answer = await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    for (const { workshop_id } of drafts)
      expect(row(stack.sqlite, workshop_id)?.body_md).toBe(`Mine. ${MARK}. And more.`);
    expect(answer.still_quoted.filter(({ target_id }) => target_id !== undefined).length).toBe(2);
  }, 120_000);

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

  test("a long draft that changes between the search and the transaction is read again", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "between");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const draft = await save(stack, m, "Long", `${ORDINARY}\n\nThe first version. ${SECRET}`);
    // The row of a long draft shows its beginning, so only its file holds the words.
    const tries = betweenSearchAndTransaction(stack, [
      () =>
        stack.client.call(
          `/v1/sessions/${m.session}/workshop`,
          {
            workshop_id: draft.workshop_id,
            base_version: 1,
            body_md: `${ORDINARY}\n\nThe second version. ${SECRET}`,
          },
          m.author,
          201,
        ),
      () => save(stack, m, "Another long one", `${ORDINARY}\n\nA third text. ${SECRET}`),
    ]);
    await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    expect(tries()).toBe(3);
    expect(placesOf(stack.sqlite, "Zyxglorp")).toEqual([]);
    const named = stack.sqlite
      .query<{ cas_hash: string }, []>(
        `SELECT cas_hash FROM workshop_objects WHERE cas_hash IS NOT NULL
         UNION SELECT cas_hash FROM workshop_revisions WHERE cas_hash IS NOT NULL`,
      )
      .all()
      .map(({ cas_hash }) => {
        const bytes = stack.bucket.objects.get(casKeyForHash(cas_hash.replace("sha256:", "")));
        return new TextDecoder().decode(bytes).slice(ORDINARY.length).trim();
      });
    expect(named.sort()).toEqual([
      `A third text. ${MARK}.`,
      `The first version. ${MARK}.`,
      `The second version. ${MARK}.`,
    ]);
    expect(filesWith(stack.bucket, "Zyxglorp")).toEqual([]);
  }, 120_000);

  test("a brief edited and a draft of somebody else written in the meantime are read", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "edited");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const saveBrief = async (statement: string, more: Record<string, unknown> = {}) =>
      (
        await stack.client.sponsor(
          m.sponsor,
          "POST",
          "/v1/sponsors/problem-briefs",
          "save-problem-brief",
          {
            title: "A next question",
            statement,
            falsifier: "An integer that contradicts the stated parity.",
            motivation: "It continues the same question.",
            areas: ["number-theory"],
            ...more,
          },
          201,
        )
      ).brief;
    const brief = await saveBrief(`First. ${SECRET}`);
    // SQL alone does not see that these are the published words.
    const respelled = SECRET.replace("Zyxglorp Wimbledorf", "Zyxglorp\u00a0Wimbledorf");
    const tries = betweenSearchAndTransaction(stack, [
      // This adds no row.
      () => saveBrief(`Second. ${respelled}`, { id: brief.id, expected_version: brief.version }),
      () =>
        stack.client.call(
          `/v1/sessions/${m.readerSession}/workshop`,
          { type: "scratch", title: "Heard elsewhere", body_md: respelled },
          m.reader,
          201,
        ),
    ]);
    const answer = await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    expect(tries()).toBe(3);
    expect(answer.still_quoted.map(({ table }) => table)).toContain("workshop_objects");
    expect(
      stack.sqlite
        .query<{ statement: string }, [string]>(
          "SELECT statement FROM sponsor_problem_briefs WHERE id = ?",
        )
        .all(brief.id),
    ).toEqual([{ statement: `Second. ${MARK}.` }]);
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
        background: [SECRET],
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
    // The sentence without a source is a text of its own beside the body, the policy and the notes.
    expect(answer.incomplete).toMatchObject({ short_texts: 1, further_texts: 4 });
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

  test("a copy is found however it is written: here, in an older backup, and sent again", async () => {
    const stack = await removalStack();
    const n = await smallProblem(stack.client, "written");
    const bare = SECRET.slice(0, -1);
    const named = (name: string) => SECRET.replace("Zyxglorp Wimbledorf", name);
    const spellings: [string, string][] = [
      ["capitals", SECRET.toUpperCase()],
      ["line under a heading", `# Notes\n${SECRET}`],
      ["heading", `## ${bare}\n\nText.`],
      ["item of a list", `- One thing\n- ${bare}\n- Another thing`],
      ["after a label", `Statement: ${SECRET}`],
      ["one line of three", `To do\n${SECRET}\nBuy bread`],
      ["quotation over two lines", `> ${SECRET.replace(" behind ", " behind\n> ")}`],
      ["cell of a table", `| who | where |\n|---|---|\n| ${bare} | x |`],
      ["many spaces", named(`Zyxglorp${" ".repeat(10)}Wimbledorf`)],
      ["no-break space", named("Zyxglorp\u00a0Wimbledorf")],
      [
        "spaces without width",
        named("Zyx\u200bglorp Wimble\u200bdorf").replace("lighthouse", "light\u200bhouse"),
      ],
      ["code", named("`Zyxglorp Wimbledorf`")],
      ["parentheses", named("Zyxglorp (Wimbledorf)")],
      ["hyphen", named("Zyxglorp-Wimbledorf")],
      ["link", named("[Zyxglorp Wimbledorf](https://example.org/z)")],
      ["entity", named("Zyxglorp&nbsp;Wimbledorf")],
      [
        "line ends of Windows",
        `One.\r\n\r\n${SECRET.replace(" lives ", "\r\nlives ")}\r\n\r\nTwo.`,
      ],
      ["wide letters", named("\uff3ayxglorp \uff37imbledorf")],
      ["wide letters in the first word that SQL looks for", SECRET.replace("light", "\uff4cight")],
    ];
    const drafts = new Map<string, string>();
    for (const [name, words] of spellings)
      drafts.set(name, (await save(stack, n, `Copy, ${name}`, words)).workshop_id);
    // The backup knows the drafts, and neither the problem below nor its claim.
    const older = Database.deserialize(stack.sqlite.serialize(), { strict: true });
    older.run("PRAGMA foreign_keys = ON");
    const m = await smallProblem(stack.client, "written2", { sponsor: n.sponsor });
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    const answer = await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    expect(answer.incomplete).toEqual({
      short_texts: 0,
      further_texts: 0,
      long_drafts: 0,
      unlisted_rows: 0,
    });
    await applyDeletionJournal({ ...(await journalOf(stack)), db: localD1(older) });
    let at = n;
    for (const [index, [name, words]] of spellings.entries()) {
      for (const [place, sqlite] of [
        ["here", stack.sqlite],
        ["backup", older],
      ] as const) {
        const left = row(sqlite, drafts.get(name) ?? "")?.body_md;
        expect(left, `${name}, ${place}`).toContain(MARK);
        expect(left, `${name}, ${place}`).not.toMatch(/yx\u200b?glorp|ight\u200b?house/i);
      }
      // One session promotes only so often.
      if (index % 6 === 0) at = await smallProblem(stack.client, `written-again${index}`);
      const sent = await publishClaim(stack.client, at, words, `Case ${index} differs.`, 202);
      expect(sent.claim_id, `${name}, sent again`).toBeUndefined();
    }
  }, 240_000);

  test("a case that waited for the screen goes too, here and in an older backup", async () => {
    const stack = await removalStack();
    const { client } = stack;
    const n = await smallProblem(client, "waiting");
    const other = "The square of every odd integer is one more than a multiple of eight.";
    const known = await publishClaim(client, n, other, "An odd integer with another remainder.");
    await client.hold(true);
    // Evidence waits as JSON inside the statement of its case.
    const evidence: { readonly case_id: string }[] = [];
    for (const body_md of [`A remark. ${SECRET}`, SECRET.replace(/\.$/, "")])
      evidence.push(
        await client.call(
          `/v1/sessions/${n.session}/evidence`,
          {
            bears_on_kind: "claim",
            bears_on_id: known.claim_id,
            bears_on_version: 1,
            direction: "supports",
            kind: "argument",
            source: { kind: "model_memory" },
            mode: "confirmatory",
            body_md,
          },
          n.author,
          202,
        ),
      );
    const backup = () => {
      const copy = Database.deserialize(stack.sqlite.serialize(), { strict: true });
      copy.run("PRAGMA foreign_keys = ON");
      // No draft repeats the words: the waiting cases are the only place.
      expect(placesOf(copy, "Zyxglorp")).toEqual(["screening_cases.contextual_input_json"]);
      return copy;
    };
    const withEvidenceAlone = backup();
    const claim = await publishClaim(client, n, SECRET, SHARED, 202);
    const falsifierAlone = await publishClaim(
      client,
      n,
      "The cube of every odd integer is odd as well, as its factors are.",
      SHARED,
      202,
    );
    await client.hold(false);
    const older = backup();
    const m = await smallProblem(client, "waiting2", { sponsor: n.sponsor });
    const published = await publishClaim(client, m, SECRET, SHARED);
    await remove(stack, "claim", `${m.problem}/${published.claim_id}`);
    for (const copy of [older, withEvidenceAlone])
      await applyDeletionJournal({ ...(await journalOf(stack)), db: localD1(copy) });
    expect(placesOf(withEvidenceAlone, "Zyxglorp")).toEqual([]);
    for (const [place, sqlite] of [
      ["here", stack.sqlite],
      ["backup", older],
    ] as const) {
      expect(placesOf(sqlite, "Zyxglorp"), place).toEqual([]);
      const state = (id: string) =>
        sqlite
          .query<{ state: string; read: string | null }, [string]>(
            "SELECT state, contextual_input_json AS read FROM screening_cases WHERE case_id = ?",
          )
          .get(id);
      expect(state(claim.case_id), place).toEqual({ state: "superseded", read: null });
      for (const { case_id } of evidence)
        expect(state(case_id), place).toEqual({ state: "superseded", read: null });
      // Another text that shares only the falsifier still waits, with all of its words.
      const kept = state(falsifierAlone.case_id);
      expect(kept?.state, place).toBe("pending");
      expect(kept?.read, place).toContain("The cube of every odd integer");
      expect(kept?.read, place).toContain(SHARED);
    }
  }, 120_000);

  test("a usual falsifier of a removed claim holds nobody while others use it", async () => {
    const stack = await removalStack();
    for (const [index, usual] of [
      SHARED,
      "An integer $n$ with $n^2 \\not\\equiv 1 \\pmod{8}$ and $n = 2k + 1$.",
      "Ein ungerades n ∈ ℤ, für das n² − 1 kein Vielfaches von 8 ist.",
    ].entries()) {
      const m = await smallProblem(stack.client, `usual${index}`);
      const claim = await publishClaim(stack.client, m, SECRET, usual);
      const n = await smallProblem(stack.client, `usual${index}-2`);
      const first = `The square of every odd integer is one more than a multiple of eight, ${index}.`;
      await publishClaim(stack.client, n, first, usual);
      await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
      const second = `The cube of every odd integer is odd as well, as its factors are, ${index}.`;
      const answer = await publishClaim(stack.client, n, second, usual);
      expect(answer.claim_id, usual).toBeString();
      // The words of the removed claim itself are gone from the public, so they still wait.
      const again = await publishClaim(stack.client, n, SECRET, usual, 202);
      expect(again.claim_id, usual).toBeUndefined();
      const release = await stack.signed({
        principal: "operator",
        id: OPERATOR,
        path: "/v1/operators/quarantine/decision",
        action: "operator.quarantine.decide",
        body: {
          case_id: again.case_id,
          decision: "release",
          reason: "The next case of this test publishes these words once more.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
      });
      expect(release.status).toBe(200);
    }
  }, 180_000);

  test("the removed words inside a longer sentence free nobody", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "longer");
    const claim = await publishClaim(stack.client, m, SECRET, SHARED);
    await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    const b = await smallProblem(stack.client, "longer2");
    // A sentence inside another one is not known again. This is the limit of the digests.
    const longer = `We were told that ${SECRET.replace("The", "the").slice(0, -1)}, as neighbours say.`;
    const passed = await publishClaim(stack.client, b, longer, "Neighbours who say otherwise.");
    expect(passed.claim_id).toBeString();
    const c = await smallProblem(stack.client, "longer3");
    const exact = await publishClaim(
      stack.client,
      c,
      SECRET,
      "A register with another street.",
      202,
    );
    expect(exact.claim_id).toBeUndefined();
    // Whoever removes the longer one finds it by its own words, and the exact one still waits.
    await remove(stack, "claim", `${b.problem}/${passed.claim_id}`);
    expect(await (await stack.read(`/p/${b.problem}/full.md`)).text()).not.toContain("Zyxglorp");
    await publishClaim(stack.client, c, SECRET, "A register with a third street.", 202);
  }, 120_000);

  test("each sentence waits alone, and a person frees the sentences that they read", async () => {
    const stack = await removalStack();
    const m = await smallProblem(stack.client, "each");
    const parts = [
      SECRET,
      "Their telephone number is five five five zero one three four, call at night.",
      "Their children go to the small school beside the old railway bridge every day.",
      "Their doctor writes that they have been taking strong medicine since the spring.",
    ];
    const claim = await publishClaim(stack.client, m, parts.join(" "), SHARED);
    await remove(stack, "claim", `${m.problem}/${claim.claim_id}`);
    const n = await smallProblem(stack.client, "each2");
    const cases: string[] = [];
    for (const [index, part] of parts.entries()) {
      const answer = await publishClaim(stack.client, n, part, `Case ${index} behaves.`, 202);
      expect(answer.claim_id, part).toBeUndefined();
      cases.push(answer.case_id);
    }
    const decided = await stack.signed({
      principal: "operator",
      id: OPERATOR,
      path: "/v1/operators/quarantine/decision",
      action: "operator.quarantine.decide",
      body: {
        case_id: cases[2],
        decision: "release",
        reason: "A person read this sentence, and it names nobody.",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      },
    });
    expect(decided.status).toBe(200);
    const o = await smallProblem(stack.client, "each3");
    const freed = await publishClaim(stack.client, o, parts[2] ?? "", "Another school.");
    expect(freed.claim_id).toBeString();
    for (const index of [0, 1, 3])
      await publishClaim(stack.client, o, parts[index] ?? "", `Case ${index} differs.`, 202);
    // The freed sentence carries no other one along.
    await publishClaim(stack.client, o, `${parts[2]} ${parts[0]}`, "Both of them differ.", 202);
  }, 240_000);

  test("a backup from before the publication loses the author's own copies too", async () => {
    const stack = await removalStack();
    // The drafts lie on another problem, so the backup does not even know the one below.
    const n = await smallProblem(stack.client, "early");
    const intent = { kind: "conjecture", statement: SECRET, falsifier: SHARED };
    const short = await save(stack, n, "Notes", `My copy.\n\n${SECRET}\n\nThe rest stays.`);
    // One removed text stands in the long draft only, whose row shows just its beginning.
    const onlyLong = "The person Quibblefax Ondermere keeps the second key of the same lighthouse.";
    const long = await save(
      stack,
      n,
      "Long notes",
      `${ORDINARY}\n\n${SECRET} The end stays.\n\n${onlyLong}`,
    );
    const next = await save(stack, n, "Next claim", "My notes.", {
      type: "claim-draft",
      publication: intent,
    });
    await note(stack, n, "Notes of somebody else", `Read by nobody else. ${SECRET}`);
    const image = stack.sqlite.serialize();
    const files = new Map(stack.bucket.objects);
    const m = await smallProblem(stack.client, "early2", {
      sponsor: n.sponsor,
      author: await stack.client.enroll("removal-early-sibling", n.sponsor),
      reader: n.reader,
    });
    for (const [statement, falsifier] of [
      [SECRET, SHARED],
      [onlyLong, "A register that names another keeper for the second key."],
    ] as const) {
      const { claim_id } = await publishClaim(stack.client, m, statement, falsifier);
      await remove(stack, "claim", `${m.problem}/${claim_id}`);
    }
    const journal = await journalOf(stack);
    expect(journal.deletionJournalNdjson).not.toContain("Zyxglorp");

    const older = Database.deserialize(image, { strict: true });
    older.run("PRAGMA foreign_keys = ON");
    expect(older.query("SELECT id FROM problems WHERE id = ?").get(m.problem)).toBeNull();
    const store = new MemoryBucket();
    for (const [key, bytes] of files) store.objects.set(key, bytes);
    const options = {
      ...journal,
      db: localD1(older),
      privateBucket: store as unknown as R2Bucket,
    };
    await applyDeletionJournal(options);
    await applyDeletionJournal(options);
    expect(row(older, short.workshop_id)?.body_md).toBe(`My copy.\n\n${MARK}.\n\nThe rest stays.`);
    // Every removal wrote a shorter file. The scheduled job deletes the ones before the last.
    await settleRemovedFiles(options.db, { private: options.privateBucket });
    expect(filesWith(store, "The end stays.").length).toBe(1);
    const { cas_hash } = row(older, long.workshop_id) ?? {};
    const body = store.objects.get(casKeyForHash((cas_hash ?? "").replace("sha256:", "")));
    expect(new TextDecoder().decode(body)).toBe(
      `${ORDINARY}\n\n${MARK}. The end stays.\n\n${MARK}.`,
    );
    const publication = older
      .query<{ publication_json: string }, [string]>(
        "SELECT publication_json FROM workshop_objects WHERE workshop_id = ?",
      )
      .get(next.workshop_id);
    expect(JSON.parse(publication?.publication_json ?? "")).toMatchObject({
      statement: `${MARK}.`,
      falsifier: `${MARK}.`,
    });
    // Another sponsor's private draft is counted on the live site and changed on neither.
    expect(
      older.query("SELECT title FROM workshop_objects WHERE body_md LIKE '%Zyxglorp%'").all(),
    ).toEqual([{ title: "Notes of somebody else" }]);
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
    // What was there before can be checked against the log, which keeps every digest.
    expect(records[0].content).toEqual(
      stack.sqlite
        .query(
          `SELECT id AS event_id, payload_sha256 AS content_digest FROM events
            WHERE problem_id = ? AND object_id = ?`,
        )
        .all(m.problem, claim.claim_id),
    );
    const checkpoint = stack.sqlite
      .query<{ checkpoint_digest: string }, [string]>(
        `SELECT checkpoint_digest FROM integrity_checkpoints WHERE problem_id = ?
          ORDER BY checkpoint_seq DESC LIMIT 1`,
      )
      .get(m.problem);
    for (const state of [records[0].before, records[0].after]) {
      expect(state.projection_digest).toMatch(/^[a-f0-9]{64}$/);
      expect(state.checkpoint_digest).toBe(checkpoint?.checkpoint_digest ?? null);
    }
    expect(records[0].before.projection_digest).not.toBe(records[0].after.projection_digest);
    expect(lines.join("\n")).not.toContain("Zyxglorp");
    expect(lines.join("\n")).not.toContain(REASON);
  }, 60_000);
});
