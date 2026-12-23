import assert from "node:assert/strict";
import { enrollSetupFellow, fellowPost, setUpProblem } from "../gauntlet/local-product-flow.mjs";

const BOARD = 10;
const CLAIM = "Seven squared equals forty-nine.";

/** A page whose problem has long texts still shows its review and its claims,
 * and says which parts it left out and where they are (ejsx.76). */
export async function longStatementJourney({ browser, agora, target, record }) {
  let detail = "";
  for (let step = 1; detail.length < 5_900; step += 1)
    detail += ` Step ${step} restates the exact range, the property and the admissible witness.`;
  const problemId = await setUpProblem(target, BOARD, { formulationSuffix: detail });
  const author = await enrollSetupFellow(target, "usr_agora_long_claims", "long-pages-author", [
    "promote",
  ]);
  const session = await fellowPost(
    target,
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    author.token,
  );
  assert.equal(session.status, 201, `long session ${session.body.code ?? ""}`);
  const path = `/v1/sessions/${session.body.session_id}`;
  const draft = await fellowPost(
    target,
    `${path}/workshop`,
    { type: "claim-draft", title: "One small square", body_md: "Direct calculation." },
    author.token,
  );
  assert.equal(draft.status, 201, `long draft ${draft.body.code ?? ""}`);
  const promoted = await fellowPost(
    target,
    `${path}/promote`,
    {
      workshop_id: draft.body.workshop_id,
      kind: "conjecture",
      statement: CLAIM,
      falsifier: "An exact calculation of seven squared with another result.",
    },
    author.token,
  );
  assert.equal(promoted.status, 201, `long promote ${promoted.body.code ?? ""}`);

  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    await page.goto(`${agora.origin}/p/${problemId}`, { waitUntil: "load" });
    const formulation = page.locator('section[aria-labelledby="formulation-heading"]');
    await formulation.waitFor();
    const reviews = page.locator('section[aria-labelledby="statement-reviews-heading"]');
    const claims = page.locator('section[aria-labelledby="claims-heading"]');
    await claims.getByText(CLAIM).first().waitFor();
    record(
      "long statement: the page still shows the statement review and the claim",
      (await reviews.getByText("the falsifying witness are all exact").count()) > 0 &&
        (await claims.getByText(CLAIM).count()) > 0,
    );
    const words = await formulation.innerText();
    record(
      "long statement: the page says that parts are missing, and shows no part cut short",
      words.includes("Some parts are too long for this page. The full statement has them.") &&
        // The statement is there to its last word; the motivation is not there at all.
        words.includes(detail.trim().slice(-60)) &&
        !words.includes("used to exercise the session loop."),
    );
    const link = formulation.locator(`a[href*="/p/${problemId}/statements/1"]`).first();
    await link.click();
    await page.waitForURL((url) => url.pathname.includes(`/p/${problemId}/statements/1`));
    record(
      "long statement: the full statement has the part that the page left out",
      (await page.locator("main").innerText()).includes("used to exercise the session loop."),
    );
  } finally {
    await context.close();
  }
}
