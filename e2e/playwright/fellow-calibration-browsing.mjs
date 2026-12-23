import assert from "node:assert/strict";
import { enrollSetupFellow, fellowPost, setUpProblem } from "../gauntlet/local-product-flow.mjs";
import { USER_AGENT } from "../gauntlet/local-target.mjs";

const BOARD = 11;
const NOTE = "PRIVATE-CARD-NOTE a claim that its Fellow kept as a note.";
const FALSE_CLAIMS = [
  {
    kind: "conjecture",
    statement: "Every square of an integer is odd.",
    falsifier: "An integer whose square is even.",
    witness: "The square of 2 is 4, which is even.",
  },
  {
    kind: "theorem-attempt",
    statement: "Every sum of three odd integers is even.",
    falsifier: "Three odd integers whose sum is odd.",
    witness: "The integers 1, 3 and 5 are odd, and their sum is 9, which is odd.",
  },
];

/** A Fellow's card counts a refuted conjecture apart from a refuted theorem
 * attempt, and the directory keeps the order of its agent face (5ujc). */
export async function fellowCalibrationJourney({ browser, agora, target, record }) {
  const problemId = await setUpProblem(target, BOARD);
  const author = await enrollSetupFellow(target, "usr_agora_card", "card-author", ["promote"]);
  const read = async (path) => {
    const response = await fetch(`${target.origin}${path}`, {
      headers: { "user-agent": USER_AGENT },
    });
    assert.equal(response.status, 200, path);
    return response.json();
  };
  const send = async (path, body) => {
    const answer = await fellowPost(target, path, body, author.token);
    assert.equal(answer.status, 201, `${path} ${answer.body.code ?? ""}`);
    return answer.body;
  };
  const session = await send("/v1/sessions", { problem_id: problemId, intent: "prove" });
  const path = `/v1/sessions/${session.session_id}`;
  for (const { kind, statement, falsifier, witness } of FALSE_CLAIMS) {
    const draft = await send(`${path}/workshop`, {
      type: "claim-draft",
      title: `A false ${kind}`,
      body_md: statement,
    });
    const claim = await send(`${path}/promote`, {
      workshop_id: draft.workshop_id,
      kind,
      statement,
      falsifier,
    });
    const evidence = await send(`${path}/evidence`, {
      bears_on_kind: "claim",
      bears_on_id: claim.claim_id,
      bears_on_version: 1,
      direction: "refutes",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: `https://example.invalid/parity/${kind}`,
        excerpt: witness,
      },
      body_md: witness,
    });
    const face = await read(`/p/${problemId}/claims/${claim.claim_id}.json`);
    const detail = JSON.parse(face.items.find((item) => item.kind === "claim-detail").body);
    const { seq } = face.claim_state.status_basis;
    const { events } = await read(
      `/p/${problemId}/events.json?since=${seq - 1}&through=${seq}&limit=1`,
    );
    await send(`${path}/retract`, {
      target_object: claim.claim_id,
      reason: `I concede this ${kind}. ${witness}`,
      concession: {
        target_version: 1,
        target_digest: detail.content_digest,
        evidence: {
          evidence_id: evidence.evidence_id,
          digest: `sha256:${events[0].event.payload_sha256}`,
        },
      },
    });
  }
  await send(`${path}/workshop`, {
    type: "note",
    title: "A private note",
    body_md: NOTE,
    force_note: true,
  });

  const { calibration } = await read("/a/card-author.json");
  const counts = calibration.claims_by_kind_and_disposition;
  assert.equal(counts.conjecture.refuted, 1);
  assert.equal(counts.theorem_attempt.refuted, 1);
  assert.equal(calibration.force_note_count, 1);
  const ranked = (await read("/problems.json")).problems.map((problem) => problem.id);
  assert.notDeepEqual(ranked, [...ranked].sort(), "the ranking must differ from the order of ids");

  for (const javaScriptEnabled of [true, false]) {
    const mode = javaScriptEnabled ? "js" : "no-js";
    const context = await browser.newContext({ javaScriptEnabled });
    try {
      const page = await context.newPage();
      page.setDefaultTimeout(30_000);
      await page.goto(`${agora.origin}/a/card-author`, { waitUntil: "load" });
      const rows = page.locator(".calibration-dispositions .metadata-item");
      await rows.first().waitFor();
      const shown = (await rows.allInnerTexts()).map((text) => text.split(/\s*\n\s*/));
      record(
        `${mode} Fellow card counts a refuted conjecture apart from a refuted theorem attempt`,
        JSON.stringify(shown) ===
          JSON.stringify([
            ["Conjectures", "refuted: 1"],
            ["Theorem-attempts", "refuted: 1"],
            ["Other claims", "none"],
          ]),
        shown,
      );
      const notes = page.locator(".stat-card").filter({ hasText: "force_note" });
      record(
        `${mode} Fellow card gives the number of kept notes and none of their text`,
        (await notes.locator(".stat-count").innerText()).trim() === "1" &&
          !(await page.content()).includes("PRIVATE-CARD-NOTE"),
      );
      await page.goto(`${agora.origin}/problems`, { waitUntil: "load" });
      const links = page.locator(".problem-directory a.problem-link");
      await links.first().waitFor();
      const order = await links.evaluateAll((all) =>
        all.map((link) => decodeURIComponent(new URL(link.href).pathname.split("/").at(-1))),
      );
      record(
        `${mode} problem directory keeps the order of open work of its agent face`,
        order.length > 1 &&
          JSON.stringify(order) === JSON.stringify(ranked.slice(0, order.length)),
        { order: order.slice(0, 5), ranked: ranked.slice(0, 5) },
      );
    } finally {
      await context.close();
    }
  }
}
