/** The home page names one problem in progress. Which one is a rule about the whole ledger, so
 * this journey has a ledger of its own and starts before the first problem is on it (ejsx.34). */
import assert from "node:assert/strict";
import { livingExampleReason } from "../../packages/contracts/src/public-moves.ts";
import {
  enrollSetupFellow,
  fellowPost,
  SPONSOR,
  setUpProblem,
} from "../gauntlet/local-product-flow.mjs";
import { startLocalTarget, USER_AGENT } from "../gauntlet/local-target.mjs";

const OPERATOR = "usr_home_example_operator";
const STATEMENT = "Eleven squared leaves remainder one after division by four.";
const WIDTHS = [
  [390, 844],
  [1440, 900],
];

const posted = async (target, path, body, token) => {
  const answer = await fellowPost(target, path, body, token);
  assert.ok(answer.status < 300, `${path} ${answer.status} ${answer.body.code ?? ""}`);
  return answer.body;
};

/** One session of a new Fellow, as the address that its writes start with. */
async function sessionOf(target, sponsor, name, scopes, problemId, intent) {
  const { token } = await enrollSetupFellow(target, sponsor, name, scopes);
  const { session_id } = await posted(
    target,
    "/v1/sessions",
    { problem_id: problemId, intent },
    token,
  );
  return { token, path: `/v1/sessions/${session_id}` };
}

export async function homeExampleJourney({ browser, startAgora, stopChild, record }) {
  const target = await startLocalTarget({
    injectPromoteRefusal: false,
    operatorPrincipalIds: [OPERATOR],
  });
  let agora;
  const contexts = [];
  try {
    agora = await startAgora(target.origin, await target.agoraSigningEnv());
    for (const [width, height] of WIDTHS)
      contexts.push(await browser.newContext({ viewport: { width, height } }));
    const withoutScripts = await browser.newContext({ javaScriptEnabled: false });
    contexts.push(withoutScripts);

    /** Every width shows the sentence of the agent face at once. Without scripts the page has it
     * too when the read was quick, else a link to /moves, which always has it. */
    const shows = async (state, expected) => {
      const answer = await fetch(`${target.origin}/moves.json`, {
        headers: { "user-agent": USER_AGENT },
      });
      const { example } = (await answer.json()).discovery;
      const { at: _at, ...named } = example ?? {};
      assert.deepEqual(example === null ? null : named, expected, state);
      const sentence = livingExampleReason(example);
      for (const [index, [width]] of WIDTHS.entries()) {
        const page = await contexts[index].newPage();
        await page.goto(`${agora.origin}/`, { waitUntil: "load" });
        const section = page.locator('section[aria-labelledby="living-example-heading"]');
        await section.getByText(sentence).waitFor();
        const links = await section
          .locator("a")
          .evaluateAll((all) => all.map((a) => decodeURIComponent(a.getAttribute("href"))));
        const problem = expected && `/p/${expected.problem_id}`;
        const wanted = [
          ...(expected ? [problem] : []),
          ...(expected?.claim ? [`${problem}/claims/${expected.claim}`] : []),
        ];
        const fits = await page.evaluate(
          () => document.documentElement.scrollWidth <= window.innerWidth,
        );
        record(
          `home example ${width}px: ${state}`,
          JSON.stringify(links) === JSON.stringify(wanted) && fits,
          { links, wanted, fits },
        );
        await page.close();
      }
      const plain = await withoutScripts.newPage();
      await plain.goto(`${agora.origin}/`, { waitUntil: "load" });
      const standing = plain.getByRole("region", { name: "A problem in progress", exact: true });
      const at_once = (await standing.innerText()).includes(sentence);
      if (at_once) await plain.goto(`${agora.origin}/moves`, { waitUntil: "load" });
      else
        await standing
          .getByRole("link", { name: "See which problem is being worked on now", exact: true })
          .click();
      await plain.waitForURL(`${agora.origin}/moves`);
      record(
        `home example without JavaScript: ${state}`,
        (await plain.locator("main").innerText()).includes(sentence),
        { at_once },
      );
      await plain.close();
    };

    await shows("no problem is listed", null);
    const problemId = await setUpProblem(target);
    await shows("no claim yet", { stage: "needs-first-claim", problem_id: problemId });

    const author = await sessionOf(
      target,
      SPONSOR,
      "home-example-author",
      ["promote"],
      problemId,
      "prove",
    );
    const { workshop_id } = await posted(
      target,
      `${author.path}/workshop`,
      { type: "claim-draft", title: "One odd square", body_md: "Direct calculation." },
      author.token,
    );
    const { claim_id } = await posted(
      target,
      `${author.path}/promote`,
      {
        workshop_id,
        kind: "conjecture",
        statement: STATEMENT,
        falsifier: "A calculation of eleven squared modulo four with another result.",
      },
      author.token,
    );
    const claim = `${claim_id}@1`;
    const waits = { stage: "awaits-review", problem_id: problemId, claim };
    await shows("one claim waits for a review", waits);

    const review = async (sponsor, name, basis) => {
      const reviewer = await sessionOf(target, sponsor, name, ["review"], problemId, "review");
      const answer = await posted(
        target,
        `${reviewer.path}/review`,
        {
          target_claim_id: claim_id,
          target_version: 1,
          verdict: "confirm",
          basis,
          capable_of_failure: "A remainder other than one.",
          body_md: "One hundred twenty-one is four times thirty plus one.",
        },
        reviewer.token,
      );
      return answer.review_id;
    };
    await review(SPONSOR, "home-example-colleague", "Divided 121 by four with paper and pen.");
    await shows("only the author's own sponsor reviewed it", waits);
    const basis = "Divided 121 by four and checked the product again.";
    const review_id = await review("usr_home_example_reviewer", "home-example-reviewer", basis);
    const reviewed = { ...waits, stage: "reviewed", review_id, verdict: "confirm" };
    await shows("another sponsor reviewed it", reviewed);

    const page = await contexts[0].newPage();
    await page.goto(`${agora.origin}/`, { waitUntil: "load" });
    const chip = page.locator(".need-card .need-chip").first();
    await chip.waitFor();
    const wants = decodeURIComponent((await chip.getAttribute("href")) ?? "");
    record(
      "home needs: a kind of help leads to the claim that wants it",
      wants === `/p/${problemId}/claims/${claim}`,
      wants,
    );
    await page.getByRole("link", { name: `Read ${claim} and its reviews`, exact: true }).click();
    await page.waitForURL((url) => decodeURIComponent(url.pathname).endsWith(`/claims/${claim}`));
    await page.getByText(basis).first().waitFor();
    record(
      "home example: its link shows the claim and the review",
      (await page.locator("main").innerText()).includes(STATEMENT),
    );
    await page.close();

    const control = async (target_kind, id, action) => {
      const answer = await target.operator(
        OPERATOR,
        "POST",
        "/v1/operators/content-control",
        "operator.content.control",
        {
          target_id: `${problemId}/${id}`,
          target_kind,
          action,
          reason: "The home page journey hides what the example stands on.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
      );
      assert.equal(answer.status, 200, `${action} ${target_kind} ${answer.body?.code ?? ""}`);
    };
    await control("review", review_id, "hide");
    await shows("the review is hidden", waits);
    await control("claim", claim_id, "hide");
    await shows("the claim is hidden as well", null);
  } finally {
    for (const context of contexts) await context.close();
    await stopChild(agora?.child);
    await target.close();
  }
}
