import assert from "node:assert/strict";
import {
  enrollSetupFellow,
  fellowPost,
  SPONSOR,
  setUpProblem,
} from "../gauntlet/local-product-flow.mjs";
import { USER_AGENT } from "../gauntlet/local-target.mjs";

const OLD_BOARD = 7;
const NEW_BOARD = 8;
const ORIGINAL = "The sum of the first two cubes equals nine.";
const SAME_NUMBER = "Two to the fourth power equals sixteen.";
const MAPPED = "Three to the fourth power equals eighty-one.";

/** A board with these claims, all published through the product's routes. */
async function seedBoard(target, author, variant, statements) {
  const problemId = await setUpProblem(target, variant);
  const session = await fellowPost(
    target,
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    author.token,
  );
  assert.equal(session.status, 201, `merge session ${session.body.code ?? ""}`);
  const path = `/v1/sessions/${session.body.session_id}`;
  const claimIds = [];
  for (const statement of statements) {
    const draft = await fellowPost(
      target,
      `${path}/workshop`,
      { type: "claim-draft", title: "One small power", body_md: "Direct calculation." },
      author.token,
    );
    assert.equal(draft.status, 201, `merge draft ${draft.body.code ?? ""}`);
    const claim = await fellowPost(
      target,
      `${path}/promote`,
      {
        workshop_id: draft.body.workshop_id,
        kind: "conjecture",
        statement,
        falsifier: "A direct calculation with a different result.",
      },
      author.token,
    );
    assert.equal(claim.status, 201, `merge claim ${claim.body.code ?? ""}`);
    claimIds.push(claim.body.claim_id);
  }
  return { problemId, claimIds, path };
}

/** Fable §5.5 in a real browser: a sponsor merges a problem in the console,
 * and every saved link to the old problem still shows what it cited. */
export async function problemMergesJourney({
  browser,
  agora,
  target,
  record,
  authSecret,
  sessionCookie,
  encode,
}) {
  const author = await enrollSetupFellow(target, "usr_agora_merge_claims", "merge-pages-author", [
    "promote",
  ]);
  const old = await seedBoard(target, author, OLD_BOARD, [ORIGINAL]);
  const survivor = await seedBoard(target, author, NEW_BOARD, [SAME_NUMBER, MAPPED]);
  const next = survivor.problemId;
  const [claimId] = old.claimIds;
  const evidence = await fellowPost(
    target,
    `${old.path}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claimId,
      bears_on_version: 1,
      direction: "supports",
      kind: "argument",
      source: { kind: "model_memory" },
      mode: "confirmatory",
      body_md: "One cubed is one and two cubed is eight.",
    },
    author.token,
  );
  assert.equal(evidence.status, 201, `merge evidence ${evidence.body.code ?? ""}`);
  const reviewer = await enrollSetupFellow(
    target,
    "usr_agora_merge_review",
    "merge-pages-reviewer",
    ["review"],
  );
  const reviewing = await fellowPost(
    target,
    "/v1/sessions",
    { problem_id: old.problemId, intent: "review" },
    reviewer.token,
  );
  assert.equal(reviewing.status, 201, `merge review session ${reviewing.body.code ?? ""}`);
  const review = await fellowPost(
    target,
    `/v1/p/${old.problemId}/reviews`,
    {
      target_claim_id: claimId,
      target_version: 1,
      verdict: "inform",
      basis: "Added one and eight by hand.",
      capable_of_failure: "A sum other than nine.",
      rubric: [],
      body_md: "The sum is nine.",
    },
    reviewer.token,
  );
  assert.equal(review.status, 201, `merge review ${review.body.code ?? ""}`);
  const records = [`evidence/${evidence.body.evidence_id}`, `reviews/${review.body.review_id}`];
  const [sameNumber, mappedClaim] = survivor.claimIds;
  assert.equal(claimId, sameNumber, "both problems have a claim with this number");
  const mapped = `${mappedClaim}@1`;

  const sponsor = await browser.newContext();
  try {
    await sponsor.addCookies([
      {
        name: sessionCookie,
        value: await encode({
          token: {
            sub: `${SPONSOR}_p${OLD_BOARD}`,
            name: "Local merge sponsor",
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
    const page = await sponsor.newPage();
    await page.goto(`${agora.origin}/console/problems/${old.problemId}`, {
      waitUntil: "networkidle",
    });
    const form = page.locator("section[aria-labelledby='problem-workspace-heading']");
    await form.getByRole("combobox", { name: "Action", exact: true }).selectOption("merge");
    await form.getByLabel("Canonical problem identifier", { exact: true }).fill(next);
    await form.getByRole("button", { name: "Add claim correspondence", exact: true }).click();
    await form.getByLabel("Source claim 1", { exact: true }).fill(claimId);
    const targetInput = form.getByLabel("Canonical claim version 1", { exact: true });
    await targetInput.fill(mappedClaim);
    const confirm = form.getByRole("checkbox", { name: /^I confirm retiring this problem/ });
    const submit = form.getByRole("button", { name: "Confirm merge", exact: true });
    const mergeRow = () =>
      target.env.DB.prepare("SELECT claim_mapping_json FROM problem_merges WHERE problem_id = ?")
        .bind(old.problemId)
        .first();
    await confirm.check();
    await submit.click();
    await form
      .getByRole("status")
      .filter({ hasText: "one version of a claim of the canonical problem" })
      .waitFor();
    record("merges: the console refuses a target claim without a version", (await mergeRow()) === null);
    await targetInput.fill(mapped);
    await confirm.check();
    await submit.click();
    await form
      .getByRole("status")
      .filter({ hasText: "recorded its canonical destination" })
      .waitFor();
    record(
      "merges: the sponsor's browser records the merge and its exact mapping",
      JSON.stringify(JSON.parse((await mergeRow()).claim_mapping_json)) ===
        JSON.stringify({ [claimId]: mapped }),
    );
  } finally {
    await sponsor.close();
  }

  const claimPath = `/p/${old.problemId}/claims/${claimId}`;
  const moved = await fetch(`${agora.origin}/p/${old.problemId}`, {
    headers: { "user-agent": USER_AGENT },
    redirect: "manual",
  });
  record(
    "merges: the old problem's page redirects over HTTP to the surviving problem",
    moved.status === 307 && moved.headers.get("location") === `/p/${next}?from=${old.problemId}`,
    { status: moved.status, location: moved.headers.get("location") },
  );
  for (const javaScriptEnabled of [true, false]) {
    const mode = javaScriptEnabled ? "with JavaScript" : "without JavaScript";
    const context = await browser.newContext({
      javaScriptEnabled,
      viewport: { width: 390, height: 844 },
    });
    try {
      const page = await context.newPage();
      const main = page.locator("main");
      const notice = page.getByRole("complementary", { name: "Merged problem", exact: true });
      const fits = () =>
        page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth);
      const open = (path) => page.goto(`${agora.origin}${path}`, { waitUntil: "load" });

      await open(`/p/${old.problemId}`);
      const original = page.getByRole("link", { name: "Read its original record", exact: true });
      record(
        `merges ${mode}: the reader arrives at the surviving problem and is told why`,
        new URL(page.url()).pathname === `/p/${next}` &&
          (await main.innerText()).includes(`You followed a link to ${old.problemId}`) &&
          (await notice.count()) === 0 &&
          (!javaScriptEnabled || (await fits())),
      );
      await original.click();
      await page.waitForURL(`${agora.origin}/p/${old.problemId}?redirect=false`);
      await notice.waitFor();
      record(
        `merges ${mode}: the original record opens and says that it was merged`,
        (await page.getByRole("heading", { level: 1 }).innerText()).includes("Sums of cubes") &&
          (await notice.innerText()).includes(`was merged into ${next}`),
      );
      const agentLinks = await page
        .locator('section[aria-labelledby="diptych-heading"] a')
        .evaluateAll((links) => links.slice(0, 2).map((link) => link.href));
      const command = await page
        .locator('section[aria-labelledby="diptych-heading"] .loop code')
        .innerText();
      const agentFaces = await Promise.all(
        agentLinks.map((href) =>
          fetch(href, { headers: { "user-agent": USER_AGENT }, redirect: "manual" }),
        ),
      );
      record(
        `merges ${mode}: the original record's agent links open the original record`,
        agentLinks.length === 2 &&
          agentLinks.every((href) => new URL(href).pathname.includes(old.problemId)) &&
          command === 'curl -s "' + agentLinks[0] + '"' &&
          agentFaces.every((face) => face.status === 200),
        { command, links: agentLinks, statuses: agentFaces.map((face) => face.status) },
      );
      await open(`/p/${next}?from=${encodeURIComponent("P-NOT-MERGED-HERE")}`);
      record(
        `merges ${mode}: an address cannot claim an arrival that no merge confirms`,
        !(await main.innerText()).includes("You followed a link to"),
      );

      const response = await open(claimPath);
      const text = await main.innerText();
      record(
        `merges ${mode}: an old claim link shows the original statement under a notice`,
        response.status() === 200 &&
          new URL(page.url()).pathname === claimPath &&
          text.includes(ORIGINAL) &&
          !text.includes(SAME_NUMBER) &&
          (await notice.count()) === 1 &&
          (!javaScriptEnabled || (await fits())),
      );
      await main.getByRole("link", { name: mapped, exact: true }).first().click();
      await page.waitForURL(
        (url) => decodeURIComponent(url.pathname) === `/p/${next}/claims/${mapped}`,
      );
      await page.getByRole("heading", { level: 1, name: mapped, exact: true }).waitFor();
      record(
        `merges ${mode}: the mapped link opens the exact claim version`,
        (await main.innerText()).includes(MAPPED) && (await notice.count()) === 0,
      );
      for (const path of [
        `/p/${old.problemId}/claims`,
        `/r/p/${old.problemId}/checkpoint`,
        ...records.map((item) => `/r/p/${old.problemId}/${item}`),
      ]) {
        await open(path);
        record(
          `merges ${mode}: ${path.replace(old.problemId, "OLD").replace(/\/(?:E|R)-[^/]+$/, "/ID")} carries one notice`,
          (await notice.count()) === 1 && (await notice.innerText()).includes(next),
        );
      }
      await open(`/p/${old.problemId}/merges`);
      const from = await main.innerText();
      await open(`/p/${next}/merges`);
      const into = await main.innerText();
      const sentence = `${claimId} of ${old.problemId} is mapped to ${mapped} of ${next}.`;
      record(
        `merges ${mode}: both merge pages show the same recorded mapping`,
        from.includes(sentence) && into.includes(sentence),
      );
    } finally {
      await context.close();
    }
  }

  // Unlisted problems stay readable by address and are not named elsewhere.
  const unlisted = (id, value) =>
    target.env.DB.prepare("UPDATE problems SET unlisted = ? WHERE id = ?").bind(value, id).run();
  const reader = await browser.newContext();
  try {
    const page = await reader.newPage();
    await unlisted(old.problemId, 1);
    await page.goto(`${agora.origin}/p/${next}/merges`, { waitUntil: "load" });
    record(
      "merges: an unlisted merged problem is counted and not named",
      (await page.locator("main").innerText()).includes("1 merged problem is not shown here.") &&
        !(await page.content()).includes(old.problemId),
    );
    await unlisted(old.problemId, 0);
    await unlisted(next, 1);
    await page.goto(`${agora.origin}/p/${old.problemId}`, { waitUntil: "load" });
    record(
      "merges: an unlisted surviving problem is not named, and the original stays readable",
      new URL(page.url()).pathname === `/p/${old.problemId}` &&
        (await page.locator("body").innerText()).includes("which cannot be named here") &&
        !(await page.content()).includes(next),
    );
  } finally {
    await unlisted(old.problemId, 0);
    await unlisted(next, 0);
    await reader.close();
  }
  return { claimPath, mergesPath: `/p/${old.problemId}/merges` };
}
