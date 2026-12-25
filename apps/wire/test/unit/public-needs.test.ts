import { expect, test } from "bun:test";
import { getMoveTemplate, type NextMoveCandidate } from "@asimposium/contracts";
import { type ReviewQueueItem, ReviewQueueItemSchema } from "@asimposium/contracts/review-queue";
import { loadPublicNeeds } from "../../src/mega-commands/public-needs.ts";
import { PROBLEM, problemWithWork, withoutWorkerLogs } from "../support/problem-with-work.ts";

const item = (claim: string, changed: Partial<ReviewQueueItem> = {}) =>
  ReviewQueueItemSchema.parse({
    problem_id: PROBLEM,
    claim_id: claim,
    version: 1,
    cursor: 4,
    kind: "conjecture",
    statement: "Two is even.",
    falsifier: "A nonzero remainder.",
    disposition: "open",
    need: "independent-review",
    best_recorded_tier: "none",
    direct_dependents: 0,
    dependents_capped: false,
    author_fellow_id: "F-author",
    author_sponsor_id: "usr_author",
    created_at: "2026-12-20T09:30:00.000Z",
    read_url: `/p/${PROBLEM}/claims/${claim}@1.md?through=4`,
    ...changed,
  });

test("a claim about the literature wants sources while none of the records it cites can be checked", async () => {
  await withoutWorkerLogs(async () => {
    const work = await problemWithWork();
    const cursor = async () => {
      const problem = await work.db
        .prepare("SELECT public_seq FROM problems WHERE id = ?")
        .bind(PROBLEM)
        .first<{ public_seq: number }>();
      return problem?.public_seq ?? 0;
    };
    const needs = async (...items: ReviewQueueItem[]) =>
      (await loadPublicNeeds(work.db, PROBLEM, await cursor(), items, [])).filter(
        ({ kind }) => kind === "literature-wanted",
      );
    const { results } = await work.db
      .prepare(
        "SELECT object_id AS id FROM events WHERE problem_id = ? AND object_kind = 'citation'",
      )
      .bind(PROBLEM)
      .all<{ id: string }>();
    const first = String(results[0]?.id);
    const claim = (id: string, statement: string, kind = "literature-claim") =>
      item(id, { kind, statement });
    const citing = claim("C-1", `The bound is stated in ${first}.`);
    const wanted = [{ kind: "literature-wanted", claim: "C-1@1" }];

    expect(await needs(citing)).toEqual(wanted as never);
    expect(await needs(claim("C-1", `New beside ${first}@1.`, "novelty-claim"))).toEqual(
      wanted as never,
    );
    for (const [other, why] of [
      [claim("C-1", `Compare ${first}.`, "conjecture"), "another kind of claim"],
      [claim("C-1", "The bound is well known."), "no record is cited"],
      [claim("C-1", `See ${first} and L-999.`), "one cited record cannot be read"],
    ] as const)
      expect(await needs(other), why).toEqual([]);

    const sourced = await work.send(`${work.mine}/citations`, {
      title: "A paper with an address",
      authors: ["A. Author"],
      locator_kind: "url",
      locator: "https://example.org/paper",
      excerpt: "The bound holds for every even number.",
      retrieved_at: "2026-12-20T09:30:00.000Z",
      source_provenance: "retrieved",
    });
    const text = await sourced.text();
    expect(sourced.status, text).toBeLessThan(300);
    const second = (JSON.parse(text) as { citation_id: string }).citation_id;
    expect(
      await needs(claim("C-1", `See ${first} and ${second}.`)),
      "one source is enough",
    ).toEqual([]);
    expect(
      await needs(claim("C-2", `See ${second}.`), citing),
      "the next claim is asked as well",
    ).toEqual(wanted as never);

    await work.db
      .prepare(
        `INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref,
           visibility, source, reason_category, actor, reason, version, created_at)
         VALUES ('CC-NEEDS', ?, 'object', ?, 'hidden', 'operator', 'other', 'usr_op', 'A test.', 1, ?)`,
      )
      .bind(PROBLEM, first, new Date().toISOString())
      .run();
    expect(await needs(citing), "a hidden record is not talked about").toEqual([]);
  });
});

test("each kind of need stands once, with the first claim of the queue that has it", async () => {
  const db = {
    prepare() {
      throw new Error("No citation is named, so none is read.");
    },
  } as never;
  const formalize: NextMoveCandidate = {
    move: "formalize",
    why: "The claim carries others.",
    refs: [PROBLEM, "C-3@2"],
    contract: { ...getMoveTemplate("formalize") },
  };
  const items = [
    item("C-1"),
    item("C-2", { disposition: "disputed" }),
    item("C-4", { need: "falsification-attempt", best_recorded_tier: "T1" }),
  ];
  const needs = await loadPublicNeeds(db, PROBLEM, 4, items, [formalize]);
  expect(needs.map(({ kind }) => kind)).toEqual([
    ...new Set(needs.map(({ kind }) => kind)),
  ] as never);
  expect(needs).toContainEqual({ kind: "review-ready", claim: "C-1@1" });
  expect(needs).toContainEqual({ kind: "formalization-wanted", claim: "C-3@2" });
  expect(needs.some(({ kind }) => kind === "literature-wanted")).toBe(false);
  expect(await loadPublicNeeds(db, PROBLEM, 4, [], [])).toEqual([]);
});
