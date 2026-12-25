import assert from "node:assert/strict";
import {
  buildJoinPasteBlock,
  JOIN_HARNESS_LABELS,
  JOIN_HARNESS_PROFILES,
} from "../../packages/protocol/src/join-paste.ts";
import { fellowPost } from "../gauntlet/local-product-flow.mjs";

const SPONSOR = "usr_agora_join_links";
const OUTAGE_SPONSOR = "usr_agora_join_links_outage";
const PASTE_SPONSOR = "usr_agora_join_links_paste";
const NEXT_ACCOUNT = "usr_agora_join_links_next_account";
const LIST = "/v1/enrollments/links";
const CANCEL = "/v1/enrollments/:enrollmentId/cancel";
const DEAD_TEXT =
  "This link is expired, used, replaced or mistyped. Ask your sponsor for a new one.";

/** One sponsor's console on a phone, and the ways to read its links. */
async function linkConsole({ browser, agora, authSecret, sessionCookie, encode }, sponsor) {
  const context = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const signInAs = async (sub) =>
    context.addCookies([
      {
        name: sessionCookie,
        value: await encode({
          token: {
            sub,
            name: "Local join link sponsor",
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
  await signInAs(sponsor);
  const page = await context.newPage();
  const cancelButtons = page.getByRole("button", { name: /^Cancel link / });
  const block = page.locator("pre.join-url");
  /** Everything the page says, also to a screen reader. */
  const words = () => page.locator("main").textContent();
  return {
    context,
    page,
    block,
    words,
    signInAs,
    alert: page.locator("main").getByRole("alert"),
    status: page.locator("main").getByRole("status"),
    button: (name) => page.getByRole("button", { name, exact: true }),
    says: (locator, text) => locator.filter({ hasText: text }).waitFor({ timeout: 20_000 }),
    saysReady: async () => (await words()).includes("Your one-time join URL is ready below."),
    saysUnchecked: async () => (await words()).includes("This link could not be checked."),
    async open() {
      await page.goto(`${agora.origin}/console`, { waitUntil: "load" });
      // The console streams in after its reads have answered.
      await page.locator("main[data-sponsor-id] #proposals-title").waitFor();
    },
    /** The link on the page. Its secret is used here and never recorded. */
    async shown() {
      await block.waitFor({ timeout: 20_000 });
      const [, id, secret] =
        /\/join\/(ASIMP-EN-[0-9A-Z]+)#(v1\.[\w-]+)/.exec(await block.innerText()) ?? [];
      assert.ok(id && secret, "the block holds one join link");
      return { id, secret };
    },
    listed: async () =>
      (await cancelButtons.evaluateAll((all) => all.map((one) => one.getAttribute("aria-label"))))
        .map((label) => label.replace("Cancel link ", ""))
        .sort(),
    lists: (...ids) =>
      page.waitForFunction(
        (expected) =>
          [...document.querySelectorAll('button[aria-label^="Cancel link "]')]
            .map((one) => one.getAttribute("aria-label").replace("Cancel link ", ""))
            .sort()
            .join() === expected,
        [...ids].sort().join(),
        { timeout: 20_000 },
      ),
  };
}

/** A link was ready, and then it dies while the list cannot be read. */
async function linkOutageJourney(lane) {
  const { target, record } = lane;
  const { context, page, block, button, status, says, saysReady, open, shown, lists } =
    await linkConsole(lane, OUTAGE_SPONSOR);
  const gone = (id) =>
    page.getByText(`Your join link ${id} no longer works.`).waitFor({ timeout: 20_000 });
  try {
    // This browser's clock is two hours fast, and a link lives for thirty minutes.
    await page.clock.install({ time: Date.now() + 2 * 60 * 60_000 });
    await open();
    await button("Mint a join URL").click();
    const kept = await shown();
    await lists(kept.id);
    await page.getByText(/about (29|30) minutes left/).waitFor({ timeout: 20_000 });
    const fresh = await saysReady();
    target.failRequestsTo(LIST);
    await page.clock.fastForward(31 * 60_000);
    await gone(kept.id);
    record(
      "join links: a link leaves the page when its time is over, whatever this browser's clock says",
      fresh && (await block.count()) === 0 && !(await page.content()).includes(kept.secret),
    );
    target.failRequestsTo(undefined);
    await button("Done").click();

    // Cancelled in another tab: this page cannot know it, so it must not promise anything.
    await button("Mint a join URL").click();
    const elsewhere = await shown();
    await lists(kept.id, elsewhere.id);
    const wasReady = await saysReady();
    const cancelled = await target.sponsor(
      OUTAGE_SPONSOR,
      "POST",
      CANCEL.replace(":enrollmentId", elsewhere.id),
      "enrollment.cancel",
      { enrollment_id: elsewhere.id },
      CANCEL,
    );
    target.failRequestsTo(LIST);
    await button(`Cancel link ${kept.id}`).click();
    await says(status, `${kept.id}: Cancelled. The link no longer works.`);
    await page.getByText("This link could not be checked.").waitFor({ timeout: 20_000 });
    record(
      "join links: a link that was ready is not called ready once the list has failed",
      wasReady && cancelled.status === 200 && (await block.count()) === 1 && !(await saysReady()),
      { cancel: cancelled.status },
    );
    target.failRequestsTo(undefined);
    await button("Check again").click();
    await gone(elsewhere.id);
    // The list has said it. A later read that fails knows less, so both the link on
    // the screen and a cancel that the list settled keep their last word.
    const mintElsewhere = async () => {
      const { status: minted, body } = await target.sponsor(
        OUTAGE_SPONSOR,
        "POST",
        "/v1/enrollments",
        "enrollment.mint",
        { requested_scopes: ["review"] },
      );
      assert.equal(minted, 201);
      return body.enrollment_id;
    };
    const unanswered = await mintElsewhere();
    const last = await mintElsewhere();
    await page.clock.fastForward(30_000);
    await lists(unanswered, last);
    target.failRequestsTo(`/v1/enrollments/${unanswered}/cancel`);
    await button(`Cancel link ${unanswered}`).click();
    await says(status, "This link may still work.");
    target.failRequestsTo(undefined);
    const closedElsewhere = await target.sponsor(
      OUTAGE_SPONSOR,
      "POST",
      CANCEL.replace(":enrollmentId", unanswered),
      "enrollment.cancel",
      { enrollment_id: unanswered },
      CANCEL,
    );
    assert.equal(closedElsewhere.status, 200);
    await page.clock.fastForward(30_000);
    await says(status, `${unanswered}: This link no longer works.`);
    target.failRequestsTo(LIST);
    await page.clock.fastForward(30_000);
    await says(status, "Your unused links could not be read.");
    const lastWords = await page.locator("main").textContent();
    record(
      "join links: what a list has settled stays settled when the next read fails",
      lastWords.includes(`Your join link ${elsewhere.id} no longer works.`) &&
        lastWords.includes(`${unanswered}: This link no longer works.`) &&
        !lastWords.includes("could not be checked") &&
        !lastWords.includes("may still work") &&
        (await block.count()) === 0,
    );
    target.failRequestsTo(undefined);
    await button("Done").click();

    await button("Mint a join URL").click();
    const own = await shown();
    await lists(last, own.id);
    target.failRequestsTo(LIST);
    await button(`Cancel link ${own.id}`).click();
    await gone(own.id);
    await says(status, `${own.id}: Cancelled. The link no longer works.`);
    record(
      "join links: cancelling the link on the screen takes it off, also when the list fails",
      (await block.count()) === 0 && !(await page.content()).includes(own.secret),
    );
  } finally {
    target.failRequestsTo(undefined);
    await context.close();
  }
}

/** The text for each agent program, picked and copied with the keyboard alone. */
async function pasteBlockJourney(lane) {
  const { record } = lane;
  const { context, page, block, button, open, shown, signInAs } = await linkConsole(
    lane,
    PASTE_SPONSOR,
  );
  try {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await open();
    await button("Mint a join URL").click();
    const { secret } = await shown();
    const [, url] = /Your join URL is\s+(\S+)/.exec(await block.textContent()) ?? [];
    const choices = page.getByRole("group", { name: "Choose your agent harness" });
    const pressed = async () =>
      (await choices.getByRole("button", { pressed: true }).allTextContents()).join();
    const before = await pressed();
    const texts = new Set();
    const wrong = [];
    for (const profile of JOIN_HARNESS_PROFILES) {
      const label = JOIN_HARNESS_LABELS[profile];
      await choices.getByRole("button", { name: label, exact: true }).focus();
      await page.keyboard.press("Enter");
      await choices.getByRole("button", { name: label, exact: true, pressed: true }).waitFor();
      const text = await block.textContent();
      texts.add(text);
      await button("Copy the block").focus();
      await page.keyboard.press("Enter");
      const copied = await page
        .waitForFunction(
          async (expected) => (await navigator.clipboard.readText()) === expected,
          text,
          { timeout: 10_000 },
        )
        .then(
          () => true,
          () => false,
        );
      // The same function writes the text that the Gauntlet gives to its agents.
      if (text !== buildJoinPasteBlock(url, profile)) wrong.push(`${profile}: text`);
      if (!copied) wrong.push(`${profile}: copy`);
      if ((await pressed()) !== label) wrong.push(`${profile}: choice`);
      if (!(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth)))
        wrong.push(`${profile}: width`);
    }
    record(
      "join links: each agent program has its own text, and the keyboard is enough to pick and copy it",
      before === JOIN_HARNESS_LABELS.generic &&
        wrong.length === 0 &&
        texts.size === JOIN_HARNESS_PROFILES.length,
      { wrong, texts: texts.size },
    );
    const elsewhere = await page.evaluate(() => {
      const copy = document.documentElement.cloneNode(true);
      copy.querySelector("pre.join-url")?.remove();
      return JSON.stringify([
        copy.outerHTML,
        { ...sessionStorage },
        { ...localStorage },
        document.cookie,
        location.href,
        history.state,
      ]);
    });
    record(
      "join links: after every choice the secret is in the block and nowhere else in the browser",
      (await block.textContent()).includes(secret) && !elsewhere.includes(secret),
    );

    await signInAs(NEXT_ACCOUNT);
    await page.evaluate(() => window.dispatchEvent(new Event("focus")));
    await block.waitFor({ state: "detached", timeout: 20_000 });
    await page.locator(`main[data-sponsor-id="${NEXT_ACCOUNT}"]`).waitFor({ timeout: 20_000 });
    record(
      "join links: the next account in the same browser does not see the block",
      (await block.count()) === 0 && !(await page.content()).includes(secret),
    );
  } finally {
    await context.close();
  }
}

/** A sponsor makes, loses, replaces and cancels join links in a real browser.
 * No check prints a link: its last part is the secret. */
export async function joinLinksJourney(lane) {
  const { agora, target, record } = lane;
  await linkOutageJourney(lane);
  await pasteBlockJourney(lane);
  const {
    context,
    page,
    block,
    words,
    alert,
    status,
    button,
    says,
    saysReady,
    saysUnchecked,
    open,
    shown,
    listed,
    lists,
  } = await linkConsole(lane, SPONSOR);
  try {
    const claim = ({ id, secret }, name) =>
      fellowPost(target, "/v1/fellows", {
        enrollment_id: id,
        secret,
        name,
        model: "browser-fixture",
        harness: "browser-fixture",
      });
    const links = async () =>
      (
        await target.env.DB.prepare(
          "SELECT COUNT(*) AS n FROM enrollment_records WHERE sponsor_id = ?",
        )
          .bind(SPONSOR)
          .first()
      ).n;

    await open();
    await button("Mint a join URL").click();
    const first = await shown();
    await lists(first.id);
    record("join links: a new link is shown and listed", (await links()) === 1);

    await open();
    const stored = await page.evaluate(() => JSON.stringify([{ ...sessionStorage }, { ...localStorage }]));
    record(
      "join links: after a reload the link is still listed, and its secret is nowhere in the page",
      (await listed()).join() === first.id &&
        (await block.count()) === 0 &&
        !(await page.content()).includes(first.secret) &&
        !stored.includes(first.secret),
    );
    record(
      "join links: the list fits a phone screen",
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    );
    record(
      "join links: an unfinished link comes before a replacement, and never before a cancel",
      (await button(`Replace link ${first.id}`).isDisabled()) &&
        (await button(`Cancel link ${first.id}`).isEnabled()) &&
        (await page.getByText("Finish with the link above before you replace one.").isVisible()),
    );
    await button("Recover the exact mint").click();
    record("join links: the same link can be recovered while it works", (await shown()).id === first.id);
    await button("Done").click();

    // A double click must not make two links.
    await button(`Replace link ${first.id}`).dblclick();
    const second = await shown();
    await lists(second.id);
    const oldClaim = await claim(first, "browser-old-link");
    record(
      "join links: a double click on Replace makes one new link and ends the old one",
      second.id !== first.id && (await links()) === 2 && oldClaim.status === 400,
      { links: await links(), claim: oldClaim.status, code: oldClaim.body.code },
    );
    await button("Done").click();

    // A stranger is faster than the sponsor, whose page still shows the link. The console reads
    // its list again every 20 seconds while it is visible. A read in between would take the link
    // off the page, so this page is new and counts as hidden until the button is pressed.
    await open();
    await page.evaluate(() =>
      Object.defineProperty(document, "visibilityState", { configurable: true, get: () => "hidden" }),
    );
    await button(`Replace link ${second.id}`).waitFor();
    const stranger = await claim(second, "browser-stranger");
    await button(`Replace link ${second.id}`).click();
    await page.evaluate(() => {
      delete document.visibilityState;
    });
    await says(alert, "Someone has already used this link");
    const card = page.locator(`li.proposal[data-enrollment-id="${second.id}"]`);
    await card.waitFor({ timeout: 20_000 });
    record(
      "join links: when a stranger used the link first, the sponsor is told and sees the request",
      stranger.status === 202 && (await links()) === 2 && (await listed()).length === 0,
    );
    await card.getByRole("button", { name: "Deny", exact: true }).click();
    await card.getByRole("button", { name: "Yes, deny", exact: true }).click();
    await card.waitFor({ state: "detached", timeout: 20_000 });
    await button("Mint a join URL").click();
    const third = await shown();
    await lists(third.id);
    record(
      "join links: after the denial a separate new link works",
      third.id !== second.id && (await links()) === 3,
    );

    // The answer is lost with the page; then the link is cancelled, then recovered.
    await open();
    await button(`Cancel link ${third.id}`).click();
    await says(status, "Cancelled. The link no longer works.");
    await lists();
    await button("Recover the exact mint").click();
    await says(alert, "no longer works");
    const cancelledClaim = await claim(third, "browser-cancelled-link");
    record(
      "join links: a cancelled link is dead, and recovery never shows it as ready",
      cancelledClaim.status === 400 &&
        (await block.count()) === 0 &&
        !(await page.content()).includes(third.secret),
      { claim: cancelledClaim.status, code: cancelledClaim.body.code },
    );

    // A link that is on the screen when it is cancelled is taken off the screen.
    await button("Mint a join URL").click();
    const fourth = await shown();
    await lists(fourth.id);
    await button(`Cancel link ${fourth.id}`).click();
    await page.getByText(`Your join link ${fourth.id} no longer works.`).waitFor({ timeout: 20_000 });
    // The page knows it from the answer. The list follows with its next read.
    await lists();
    record(
      "join links: cancelling the link on the screen takes it off the screen",
      (await block.count()) === 0 && (await listed()).length === 0,
    );
    await button("Done").click();
    await button("Mint a join URL").waitFor();

    // The list cannot be read, so nobody knows whether the link below still works.
    await button("Mint a join URL").click();
    const fifth = await shown();
    await lists(fifth.id);
    const checkedIsReady = (await saysReady()) && !(await saysUnchecked());
    await open();
    await button(`Cancel link ${fifth.id}`).click();
    await says(status, "Cancelled. The link no longer works.");
    target.failRequestsTo(LIST);
    await button("Recover the exact mint").click();
    const recovered = await shown();
    record(
      "join links: a recovered link that could not be checked is never called ready",
      checkedIsReady && recovered.id === fifth.id && !(await saysReady()) && (await saysUnchecked()),
    );
    await button("Check again").click();
    await says(status, "The list still could not be read.");
    const stillWithinReach = (await block.count()) === 1 && !(await saysReady());
    target.failRequestsTo(undefined);
    await button("Check again").click();
    await page.getByText(`Your join link ${fifth.id} no longer works.`).waitFor({ timeout: 20_000 });
    record(
      "join links: Check again takes a dead link off the page as soon as the list can be read",
      stillWithinReach && (await block.count()) === 0 && !(await page.content()).includes(fifth.secret),
    );
    await button("Done").click();

    target.failRequestsTo(LIST);
    await button("Mint a join URL").click();
    const sixth = await shown();
    const uncheckedAtFirst = !(await saysReady()) && (await saysUnchecked());
    target.failRequestsTo(undefined);
    await button("Check again").click();
    await lists(sixth.id);
    record(
      "join links: Check again calls a working link ready",
      uncheckedAtFirst && (await saysReady()) && !(await saysUnchecked()) &&
        (await shown()).id === sixth.id,
    );
    await button("Done").click();

    target.failRequestsTo(`/v1/enrollments/${sixth.id}/cancel`);
    await button(`Cancel link ${sixth.id}`).click();
    await says(status, "This link may still work.");
    const kept = (await listed()).join() === sixth.id;
    target.failRequestsTo(undefined);
    await button(`Try again to cancel link ${sixth.id}`).click();
    await says(status, "Cancelled. The link no longer works.");
    await lists();
    record("join links: a cancel that failed says so and can be repeated", kept);

    // A first task without spaces, and a replacement whose answer is lost.
    const long = await target.sponsor(SPONSOR, "POST", "/v1/enrollments", "enrollment.mint", {
      requested_scopes: ["review"],
      first_directive: "https://example.org/".padEnd(600, "x"),
    });
    assert.equal(long.status, 201);
    const longId = long.body.enrollment_id;
    await open();
    await lists(longId);
    record(
      "join links: a long first task without spaces does not widen the page on a phone",
      await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth),
    );
    const sent = Promise.withResolvers();
    const lost = Promise.withResolvers();
    const actionUrl = `${agora.origin}/console`;
    // The first action prepares the request; the one that mints carries it encrypted.
    const loseReplacement = async (route) => {
      const request = route.request();
      if (
        request.method() !== "POST" ||
        !(await request.headerValue("next-action")) ||
        request.postData()?.includes("replaces_enrollment_id")
      ) {
        await route.continue();
        return;
      }
      sent.resolve();
      await lost.promise;
      await route.abort("failed");
    };
    await page.route(actionUrl, loseReplacement);
    await button(`Replace link ${longId}`).click();
    await sent.promise;
    await says(status, `Replacing ${longId}.`);
    const whileRunning =
      !(await words()).includes("is not confirmed") &&
      (await button("Waiting for the answer…").isDisabled());
    lost.resolve();
    await says(status, `The replacement of ${longId} is not confirmed.`);
    await page.unroute(actionUrl, loseReplacement);
    await button("Retry this replacement").click();
    const seventh = await shown();
    await lists(seventh.id);
    record(
      "join links: a running replacement is called running, and unconfirmed only without an answer",
      whileRunning && seventh.id !== longId && (await links()) === 8,
      { links: await links() },
    );
    await button("Done").click();

    const reader = await context.newPage();
    const pages = [];
    for (const id of [first.id, second.id, third.id, "ASIMP-EN-0000000000"]) {
      const response = await reader.goto(`${target.origin}/join/${id}`, { waitUntil: "load" });
      pages.push(`${response.status()} ${await reader.content()}`);
    }
    record(
      "join links: replaced, used, cancelled and invented links open one identical page",
      new Set(pages).size === 1 && pages[0].startsWith("404 ") && pages[0].includes(DEAD_TEXT),
    );
  } finally {
    await context.close();
  }
}
