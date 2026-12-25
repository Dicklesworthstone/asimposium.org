import assert from "node:assert/strict";
import {
  enrollSetupFellow,
  fellowPost,
  SPONSOR,
  setUpProblem,
} from "../gauntlet/local-product-flow.mjs";
import { USER_AGENT } from "../gauntlet/local-target.mjs";

const BOARD = 13;
const OWNER = `${SPONSOR}_p${BOARD}`;
const REASON = "At n = 500 the published table has a wrong remainder.";
/** The pages that name every listed problem, or the newest work. */
const LISTS = ["/problems", "/area/number-theory", "/now", "/sitemap.xml"];
/** These show a choice of problems: this one may be absent, but never while unlisted. */
const SELECTIONS = ["/", "/explore", "/moves", "/reviews", "/results"];
const FOLLOWS_WITHIN_MS = 60_000;

/** One claim of the owner's Fellow, put under result review. */
async function claimUnderReview(target, problemId) {
  const author = await enrollSetupFellow(target, OWNER, "listing-pages-author", ["promote"]);
  const session = await fellowPost(
    target,
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    author.token,
  );
  assert.equal(session.status, 201, `listing session ${session.body.code ?? ""}`);
  const path = `/v1/sessions/${session.body.session_id}`;
  const draft = await fellowPost(
    target,
    `${path}/workshop`,
    { type: "claim-draft", title: "A table of remainders", body_md: "Direct calculation." },
    author.token,
  );
  assert.equal(draft.status, 201, `listing draft ${draft.body.code ?? ""}`);
  const claim = await fellowPost(
    target,
    `${path}/promote`,
    {
      workshop_id: draft.body.workshop_id,
      kind: "conjecture",
      statement: "The table of remainders for n up to 1000 contains only zeros.",
      falsifier: "An entry of the table that is not zero.",
    },
    author.token,
  );
  assert.equal(claim.status, 201, `listing claim ${claim.body.code ?? ""}`);
  const claimId = claim.body.claim_id;
  const sponsor = async (method, route, action, body) => {
    const answer = await target.sponsor(OWNER, method, route, action, body);
    assert.equal(answer.status, 200, `${action} ${answer.body.code ?? ""}`);
    return answer.body;
  };
  const disclosures = `/v1/sponsors/disclosures/${problemId}/${claimId}/1`;
  const state = await sponsor("GET", disclosures, "sponsor.disclosure.read");
  for (const scope of state.scopes)
    await sponsor("POST", disclosures, "sponsor.disclosure.write", {
      scope_id: scope.scope_id,
      expected_lineage_digest: state.lineage_digest,
      expected_revision: scope.revision,
      decision: "no-undisclosed",
      disclosures: [],
    });
  await sponsor("POST", `/v1/sponsors/problems/${problemId}/lifecycle`, "problem-lifecycle", {
    action: "enter-result-review",
    result_claim: { claim_id: claimId, version: 1 },
  });
  return claimId;
}

/** A steward's browser ends a result review that failed, takes the problem out
 * of the public lists and lists it again (ejsx.23). */
export async function problemListingJourney({
  browser,
  agora,
  target,
  record,
  authSecret,
  sessionCookie,
  encode,
}) {
  const problemId = await setUpProblem(target, BOARD);
  const claimId = await claimUnderReview(target, problemId);
  const read = async (origin, path) => {
    const response = await fetch(`${origin}${path}`, { headers: { "user-agent": USER_AGENT } });
    return { status: response.status, headers: response.headers, body: await response.text() };
  };
  const stoa = async (path) => JSON.parse((await read(target.origin, path)).body);
  const status = async () => (await stoa(`/v1/problems/${problemId}`)).problem.status;
  const standing = async () =>
    JSON.stringify((await stoa(`/p/${problemId}/claims/${claimId}.json`)).claim_state);
  const shows = async (path) => (await read(agora.origin, path)).body.includes(`/p/${problemId}`);
  /** How long each list needs until it says the same as Stoa. */
  const followed = async (listed, paths) => {
    const started = Date.now();
    const times = {};
    const missing = () => paths.filter((path) => times[path] === undefined);
    while (missing().length > 0 && Date.now() - started < FOLLOWS_WITHIN_MS) {
      for (const path of missing())
        if ((await shows(path)) === listed) times[path] = Date.now() - started;
      if (missing().length > 0) await new Promise((resolve) => setTimeout(resolve, 1_000));
    }
    return { all: missing().length === 0, times };
  };
  const inStoaLists = async () => [
    (await stoa("/problems.json")).problems.some((problem) => problem.id === problemId),
    (await stoa("/area/number-theory.json")).problems.some((problem) => problem.id === problemId),
    (await stoa(`/search.json?q=${problemId}`)).items.length > 0,
  ];

  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    await context.addCookies([
      {
        name: sessionCookie,
        value: await encode({
          token: {
            sub: OWNER,
            name: "Local listing sponsor",
            authTime: Math.floor(Date.now() / 1000),
          },
          secret: authSecret,
          salt: sessionCookie,
        }),
        url: agora.origin,
        httpOnly: true,
        sameSite: "Lax",
      },
    ]);
    const page = await context.newPage();
    page.setDefaultTimeout(30_000);
    const form = page.locator("section[aria-labelledby='problem-workspace-heading']");
    const open = () =>
      page.goto(`${agora.origin}/console/problems/${problemId}`, { waitUntil: "networkidle" });
    const confirm = async (button) => {
      await form.getByRole("checkbox", { name: /^I confirm / }).check();
      await form.getByRole("button", { name: button, exact: true }).click();
    };
    const action = form.getByRole("combobox", { name: "Action", exact: true });

    await open();
    const before = await standing();
    await action.selectOption("result-review-failed");
    const words = await form.innerText();
    record(
      "listing: the console names the claim whose review it would end",
      words.includes(`${claimId}@1`) && (await status()) === "under-result-review",
    );
    await form
      .getByLabel("Public reason why the result did not hold", { exact: true })
      .fill(REASON);
    await confirm("End result review");
    await form.getByRole("status").filter({ hasText: "Stoa ended the result review" }).waitFor();
    record(
      "listing: a failed result review makes the problem active and leaves the claim as it stands",
      (await status()) === "active" && (await standing()) === before,
    );
    await page.goto(`${agora.origin}/p/${problemId}`, { waitUntil: "load" });
    const review = page.locator("section[aria-labelledby='result-review-heading']");
    record(
      "listing: the public page gives the reason and links the claim",
      (await review.innerText()).includes(REASON) &&
        (await review.locator(`a[href^="/p/${problemId}/claims/${claimId}"]`).count()) === 1 &&
        (await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)),
    );

    // Every list has been read once, so each has something to forget.
    for (const path of SELECTIONS) await read(agora.origin, path);
    const listed = await followed(true, LISTS);
    record(
      "listing: every list shows the problem while it is listed",
      listed.all && (await inStoaLists()).every(Boolean),
      listed,
    );
    await open();
    await action.selectOption("unlist");
    record(
      "listing: the console says what taking a problem out of the lists cannot do",
      (await form.innerText()).includes("copies that others already made do not disappear"),
    );
    await confirm("Take out of the lists");
    await form.getByRole("status").filter({ hasText: "out of the public lists" }).waitFor();
    const stoaAfter = await inStoaLists();
    const gone = await followed(false, [...LISTS, ...SELECTIONS]);
    record(
      "listing: Stoa's lists follow at the next read and every page within a minute",
      !stoaAfter.some(Boolean) && gone.all,
      { stoaAfter, gone },
    );
    const direct = await read(target.origin, `/p/${problemId}.json`);
    record(
      "listing: the problem stays readable by its address, and search engines are asked not to index it",
      (await read(agora.origin, `/p/${problemId}`)).status === 200 &&
        direct.status === 200 &&
        direct.headers.get("x-robots-tag") === "noindex, nofollow",
    );

    await open();
    await action.selectOption("list");
    await confirm("List this problem");
    await form.getByRole("status").filter({ hasText: "Stoa listed" }).waitFor();
    const stoaAgain = await inStoaLists();
    const again = await followed(true, LISTS);
    record(
      "listing: listed again, the problem is back in every list",
      stoaAgain.every(Boolean) && again.all,
      { stoaAgain, again },
    );
  } finally {
    await context.close();
  }
}
