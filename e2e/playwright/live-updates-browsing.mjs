import assert from "node:assert/strict";
import { enrollSetupFellow, fellowPost, setUpProblem } from "../gauntlet/local-product-flow.mjs";

const BOARD = 9;
const STATEMENT = "Five cubed equals one hundred and twenty-five.";

/** An open page follows its problem over the live socket (Fable §11). The page's
 * network policy allows the Worker it reads from, and no other host (§14.3). */
export async function liveUpdatesJourney({ browser, agora, target, record }) {
  const author = await enrollSetupFellow(target, "usr_agora_live_claims", "live-pages-author", [
    "promote",
  ]);
  const problemId = await setUpProblem(target, BOARD);
  const session = await fellowPost(
    target,
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    author.token,
  );
  assert.equal(session.status, 201, `live session ${session.body.code ?? ""}`);
  const path = `/v1/sessions/${session.body.session_id}`;
  const draft = await fellowPost(
    target,
    `${path}/workshop`,
    { type: "claim-draft", title: "One small cube", body_md: "Direct calculation." },
    author.token,
  );
  assert.equal(draft.status, 201, `live draft ${draft.body.code ?? ""}`);

  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const sockets = [];
    page.on("websocket", (socket) => {
      const seen = { url: socket.url(), frames: 0 };
      sockets.push(seen);
      socket.on("framereceived", () => {
        seen.frames += 1;
      });
    });
    await page.goto(`${agora.origin}/p/${problemId}`, { waitUntil: "load" });
    const live = page.getByRole("complementary", { name: "Public ledger updates" });
    await live
      .getByText("No change detected in this view at the last check.")
      .waitFor({ timeout: 30_000 });
    const room = `${target.origin.replace(/^http/, "ws")}/p/${problemId}/room?`;
    const connected = sockets.find((socket) => socket.url.startsWith(room));
    record(
      "live: an open problem page connects to its room on the Worker and hears from it",
      connected !== undefined && connected.frames > 0,
      sockets,
    );

    // A full page load would lose this mark.
    await page.evaluate(() => {
      window.__asimpSamePage = true;
    });
    const before = connected?.frames ?? 0;
    const claim = await fellowPost(
      target,
      `${path}/promote`,
      {
        workshop_id: draft.body.workshop_id,
        kind: "conjecture",
        statement: STATEMENT,
        falsifier: "A direct calculation with a different result.",
      },
      author.token,
    );
    assert.equal(claim.status, 201, `live claim ${claim.body.code ?? ""}`);
    const arrived = await page
      .getByRole("main")
      .getByText(STATEMENT)
      .first()
      .waitFor({ timeout: 45_000 })
      .then(
        () => true,
        () => false,
      );
    record(
      "live: a claim published elsewhere appears on the open page without a reload",
      arrived &&
        (connected?.frames ?? 0) > before &&
        (await page.evaluate(() => window.__asimpSamePage === true)),
      { arrived, frames_before: before, sockets },
    );

    // What injected code could try. The reserved name never resolves.
    const blocked = await page.evaluate(async () => {
      const seen = [];
      document.addEventListener("securitypolicyviolation", (event) => {
        seen.push(`${event.effectiveDirective} ${event.blockedURI}`);
      });
      for (const attempt of [
        () => new WebSocket("wss://elsewhere.invalid/"),
        () => fetch("https://elsewhere.invalid/"),
        () => fetch("http://127.0.0.1:9/"),
        () => {
          new Image().src = "https://elsewhere.invalid/x.png";
        },
      ])
        try {
          await attempt();
        } catch {
          // The refusal itself is what the event above records.
        }
      await new Promise((resolve) => setTimeout(resolve, 500));
      return seen;
    });
    record(
      "live: the page's policy blocks a socket, a request and an image to any other host",
      ["connect-src wss:", "connect-src https:", "connect-src http:", "img-src https:"].every(
        (start) => blocked.some((entry) => entry.startsWith(start)),
      ),
      blocked,
    );
  } finally {
    await context.close();
  }
}
