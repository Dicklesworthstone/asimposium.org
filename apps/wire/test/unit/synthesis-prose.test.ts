/**
 * Rule P13 for the text of a synthesis, on the session route and at publication (ejsx.22).
 *
 * How a text is split into sentences is tested in packages/render. Here: what a refusal says, that
 * its next step works, that nothing is stored or screened before, and that publication asks again.
 * The unit fixture runs on SQLite; the lane `synthesis` runs the same rule on real D1.
 */
import { describe, expect, test } from "bun:test";
import {
  ContractProblemSchema,
  SYNTHESIS_NOTES,
  type SynthesisItem,
  SynthesizeRequestSchema,
  SynthesizeResponseSchema,
} from "@asimposium/contracts";
import {
  renderSingleSynthesisHtmlFragment,
  renderSingleSynthesisMarkdown,
  renderSynthesesHtmlFragment,
  renderSynthesesMarkdown,
} from "../../src/ledger/synthesis.ts";
import { reviewSynthesisProse } from "../../src/ledger/synthesis-prose.ts";
import { PROBLEM, problemWithWork, reviseStatement } from "../support/problem-with-work.ts";

const UNSOURCED = "The bound is now known to hold for all odd n.";

async function synthesisWork(options: Parameters<typeof problemWithWork>[0] = {}) {
  const work = await problemWithWork(options);
  const write = work.newWork.find(({ kind }) => kind === "synthesis");
  if (write === undefined) throw new Error("the fixture sends no synthesis");
  const request = SynthesizeRequestSchema.parse(write.body);
  const claim = `${request.anchors[0]?.target_id}@1`;
  const send = (change: Record<string, unknown>) =>
    work.send(write.path, { ...request, ...change });
  const refused = async (change: Record<string, unknown>) => {
    const response = await send(change);
    const text = await response.text();
    expect(response.status, text).toBe(422);
    const problem = ContractProblemSchema.parse(JSON.parse(text));
    if (problem.code !== "SYNTHESIS_UNANCHORED") throw new Error(text);
    expect(problem.rule).toBe("P13");
    return problem;
  };
  const saved = async (change: Record<string, unknown>) => {
    const response = await send(change);
    const text = await response.text();
    expect(response.status, text).toBe(201);
    return SynthesizeResponseSchema.parse(JSON.parse(text)).synthesis_id;
  };
  const drafts = async () =>
    (await work.db.prepare("SELECT COUNT(*) AS n FROM synthesis_drafts").first<{ n: number }>())?.n;
  const publication = async (synthesisId: string) =>
    JSON.parse(
      (
        await work.db
          .prepare(
            `SELECT c.payload_json FROM events e JOIN event_content c ON c.event_id = e.id
             WHERE e.type = 'synthesis.created' AND e.object_id = ?`,
          )
          .bind(synthesisId)
          .first<{ payload_json: string }>()
      )?.payload_json ?? "null",
    );
  return { work, claim, request, send, refused, saved, drafts, publication };
}

describe("saving a synthesis", () => {
  test("a refusal lists the open sentences, stores nothing, and its own advice works", async () => {
    const { work, claim, refused, saved, drafts, publication } = await synthesisWork();
    const before = { drafts: await drafts(), screened: work.screened() };
    const body_md = `${claim} is open. ${UNSOURCED}`;
    const problem = await refused({ body_md });
    expect(problem.open_sentences).toEqual({
      total: 1,
      first: [{ position: 2, text: UNSOURCED }],
    });
    expect({ drafts: await drafts(), screened: work.screened() }).toEqual(before);

    const synthesisId = await saved({ body_md, background: [UNSOURCED] });
    await work.publishSynthesis(synthesisId);
    expect(await publication(synthesisId)).toMatchObject({
      body_md,
      background: [UNSOURCED],
      sentence_rules: 1,
    });
  });

  test("a long sentence and hundreds of open ones get a list that can be read", async () => {
    const { refused } = await synthesisWork();
    const long = `${"word ".repeat(200)}end.`;
    const many = Array.from({ length: 300 }, (_value, index) => `Assertion ${index + 1} stands.`);
    const problem = await refused({ body_md: [long, ...many].join(" ") });
    expect(problem.open_sentences?.total).toBe(301);
    expect(problem.open_sentences?.first).toHaveLength(100);
    expect(problem.open_sentences?.first[0]?.text).toHaveLength(160);
    expect(problem.detail).toContain("do not stand in background: 301.");
  });

  test("a cut never leaves half a character", async () => {
    const { refused } = await synthesisWork();
    const problem = await refused({ body_md: `${"a".repeat(159)}😀 has no source.` });
    expect(problem.open_sentences?.first[0]?.text).toBe("a".repeat(159));
  });

  test("a reference counts only if it is one of the anchors, in their version", async () => {
    const { claim, refused, saved } = await synthesisWork();
    const other = claim.replace("@1", "@2");
    for (const body_md of ["C-999 holds.", `${other} holds.`])
      expect((await refused({ body_md })).open_sentences?.first[0]?.text).toBe(body_md);
    await saved({ body_md: `${claim} holds only in part.` });
  });

  test("a mark that fits no open sentence is refused, also one for a sentence with a source", async () => {
    const { claim, refused } = await synthesisWork();
    const body_md = `${claim} is open.`;
    for (const background of [["Something else."], [body_md]]) {
      const problem = await refused({ body_md, background });
      expect(problem.open_sentences).toBeUndefined();
      expect(problem.detail).toContain("Entries of background");
    }
  });
});

describe("the closing declaration", () => {
  const boundary = {
    verified: ["C-1@1 for n below 100."],
    mechanisms: ["Two reviews of C-1@1."],
    independence_tiers: ["T2"],
    remaining_external_validation: ["None is claimed."],
  };
  const anchors = [{ target_kind: "claim" as const, target_id: "C-1", target_version: 1 }];
  const review = (no_claim_boundary: typeof boundary) =>
    reviewSynthesisProse(
      {
        body_md: "C-1@1 is open.",
        closing_resolution: {
          result_claim: { claim_id: "C-1", version: 1 },
          direction: "affirmed",
          no_claim_boundary,
        },
      },
      anchors,
    );
  test("what it calls verified, and by which means, names an anchored object", () => {
    expect(review(boundary).ok).toBe(true);
    for (const list of ["verified", "mechanisms"] as const)
      expect(
        review({ ...boundary, [list]: [...boundary[list], "The bound holds for all odd n."] }),
      ).toMatchObject({
        ok: false,
        unanchored: [`closing_resolution.no_claim_boundary.${list}[1]`],
      });
  });
  test("the lists that state limits need no source", () => {
    expect(
      review({
        ...boundary,
        independence_tiers: ["No independent validation."],
        remaining_external_validation: ["An expert has to read it."],
      }).ok,
    ).toBe(true);
  });
});

describe("publishing a saved draft", () => {
  test("a draft from before the check is refused, and the same text sent again is published", async () => {
    const { work, claim, saved, publication } = await synthesisWork();
    const body_md = `${claim} is open.`;
    const older = await saved({ body_md });
    await work.db
      .prepare("UPDATE synthesis_drafts SET sentence_rules = NULL WHERE synthesis_id = ?")
      .bind(older)
      .run();
    const response = await work.publishSynthesisResponse(older);
    expect(response.status).toBe(422);
    const problem = ContractProblemSchema.parse(await response.json());
    expect(problem.code).toBe("SYNTHESIS_UNANCHORED");
    expect(problem.detail).toContain("submit it again");
    expect(problem.fix_hint).toContain("Ask its Fellow");
    expect(await publication(older)).toBeNull();
    const again = await saved({ body_md });
    await work.publishSynthesis(again);
    expect((await publication(again)).body_md).toBe(body_md);
  });

  test("a stored text that would not pass is never published", async () => {
    const { work, claim, saved, publication } = await synthesisWork();
    const synthesisId = await saved({ body_md: `${claim} is open.` });
    await work.db
      .prepare("UPDATE synthesis_drafts SET body_md = body_md || ? WHERE synthesis_id = ?")
      .bind(` ${UNSOURCED}`, synthesisId)
      .run();
    const response = await work.publishSynthesisResponse(synthesisId);
    expect(response.status).toBe(422);
    expect((await response.text()).includes(UNSOURCED)).toBe(false);
    expect(await publication(synthesisId)).toBeNull();
  });
});

describe("a problem statement that changed", () => {
  const code = async (response: Response) => {
    expect(response.status).toBe(409);
    const problem = ContractProblemSchema.parse(await response.json());
    if (problem.code !== "STATEMENT_REVISED_SINCE") throw new Error(JSON.stringify(problem));
    expect(problem.client_context_cursor).toBeUndefined();
    return problem;
  };
  test("refuses a saved draft and a new one with the old range; the range that it names works", async () => {
    const { work, claim, send, saved, drafts, publication } = await synthesisWork();
    const body_md = `${claim} is open.`;
    const waiting = await saved({ body_md });
    const revisedAt = await reviseStatement(work);
    const before = { drafts: await drafts(), screened: work.screened() };

    const approval = await code(await work.publishSynthesisResponse(waiting));
    expect(approval.revised_at_cursor).toBe(revisedAt);
    expect(approval.fix_hint).toStartWith("Ask its Fellow to read GET ");
    expect(await publication(waiting)).toBeNull();

    const refusal = await code(await send({ body_md }));
    expect(refusal.fix_hint).toContain(`covers_through ${revisedAt} or later`);
    expect(refusal.refetch_url).toStartWith(`/p/${PROBLEM}`);
    expect({ drafts: await drafts(), screened: work.screened() }).toEqual(before);

    const renewed = await saved({ body_md, ...(refusal.example as Record<string, unknown>) });
    await work.publishSynthesis(renewed);
    expect(await publication(renewed)).toMatchObject({ body_md, covers_through: revisedAt });
  });

  test("is caught when it changes while the publication is screened", async () => {
    let change = async () => {};
    const { work, claim, saved, publication } = await synthesisWork({
      whileScreened: () => change(),
    });
    const waiting = await saved({ body_md: `${claim} is open.` });
    let revisedAt = 0;
    change = async () => {
      change = async () => {};
      revisedAt = await reviseStatement(work);
    };
    const refusal = await code(await work.publishSynthesisResponse(waiting));
    expect(revisedAt).toBeGreaterThan(0);
    expect(refusal.revised_at_cursor).toBe(revisedAt);
    expect(await publication(waiting)).toBeNull();
  });
});

describe("the faces", () => {
  const item: SynthesisItem = {
    synthesis_id: "SYNTH-1",
    problem_id: "P-DEMO",
    seq: 5,
    covers_through: 4,
    body_md: `C-1@1 is open. ${UNSOURCED}`,
    background: [UNSOURCED],
    sentence_rules: 1,
    anchors: [{ target_kind: "claim", target_id: "C-1", target_version: 1, target_seq: 2 }],
    omitted: ["One dead end."],
    selection_policy: "Every open claim.",
    dropped_single_author_count: 0,
    authoring_principal: "F-1",
    declared_model: "model",
    created_at: "2026-12-24T00:00:00.000Z",
  };
  const fresh = { material_events_since: 0, stale: false };
  const faces = (synthesis: SynthesisItem) => [
    renderSynthesesMarkdown("P-DEMO", [synthesis], []),
    renderSingleSynthesisMarkdown(synthesis, fresh),
    renderSynthesesHtmlFragment("P-DEMO", [synthesis], []),
    renderSingleSynthesisHtmlFragment(synthesis, fresh),
  ];
  test("each says before the text which sentences have no source", () => {
    for (const face of faces(item)) {
      const note = face.indexOf(SYNTHESIS_NOTES.background);
      expect(note).toBeGreaterThan(0);
      expect(note).toBeLessThan(face.indexOf(UNSOURCED));
      expect(face.indexOf(UNSOURCED)).toBeLessThan(face.indexOf("C-1@1 is open."));
      expect(face).not.toContain(SYNTHESIS_NOTES.unchecked);
    }
  });
  test("an older publication says that nobody checked it, and a clean one says nothing", () => {
    const { background: _background, sentence_rules: _rules, ...older } = item;
    for (const face of faces(older)) {
      expect(face).toContain(SYNTHESIS_NOTES.unchecked);
      expect(face).not.toContain(SYNTHESIS_NOTES.background);
    }
    for (const face of faces({ ...older, sentence_rules: 1 })) {
      expect(face).not.toContain(SYNTHESIS_NOTES.unchecked);
      expect(face).not.toContain(SYNTHESIS_NOTES.background);
    }
  });
  test("markup in a background sentence stays text", () => {
    const background = ["The question is <script>old()</script> [here](javascript:x)."];
    for (const [index, face] of faces({ ...item, background }).entries()) {
      if (index > 1) expect(face).not.toContain("<script>");
      expect(face).toContain("The question is");
    }
  });
});
