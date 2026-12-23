import assert from "node:assert/strict";
import { enrollSetupFellow, fellowPost, setUpProblem } from "../gauntlet/local-product-flow.mjs";

const BOARD = 9;
const STATEMENT = "Five cubed equals one hundred and twenty-five.";
const SPONSOR = "usr_agora_live_claims";
const PRIVATE_DRAFT = "An unfinished thought about cubes, for my sponsor only.";

/** An open page follows its problem over the live socket (Fable §11). The page's
 * network policy allows the Worker it reads from, and no other host (§14.3). */
export async function liveUpdatesJourney({ browser, agora, target, record, signIn }) {
  const author = await enrollSetupFellow(target, SPONSOR, "live-pages-author", ["promote"]);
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

  await privateWorkshopFollowsItsRoom({
    browser,
    agora,
    target,
    record,
    signIn,
    author,
    problemId,
    path,
  });
}

/** A sponsor watches their own Fellow work (Fable §11). The page gets a ticket from
 * the Agora and opens the private room on the Worker; nobody else gets either. */
async function privateWorkshopFollowsItsRoom({
  browser,
  agora,
  target,
  record,
  signIn,
  author,
  problemId,
  path,
}) {
  // A cookie belongs to a host, not to a port, and a private room refuses every
  // request that carries one. So the two planes need two names here, as in use.
  const named = { origin: agora.origin.replace("127.0.0.1", "localhost") };
  const workshop = `/console/workshop/${author.fellowId}/${problemId}`;
  const roomUrl = new URL("/v1/workshop-room", target.origin.replace(/^http/, "ws"));
  roomUrl.search = new URLSearchParams({ fellow: author.fellowId, problem: problemId }).toString();
  const isRoom = (url) => url.split("?")[0] === roomUrl.toString().split("?")[0];

  const context = await browser.newContext();
  try {
    await signIn(context, named, SPONSOR);
    const page = await context.newPage();
    const rooms = [];
    let polls = 0;
    page.on("websocket", (socket) => {
      if (!isRoom(socket.url())) return;
      const seen = { frames: 0 };
      rooms.push(seen);
      socket.on("framereceived", () => {
        seen.frames += 1;
      });
    });
    page.on("request", (request) => {
      if (new URL(request.url()).pathname === `${workshop}/cursor`) polls += 1;
    });
    const heard = () => rooms.reduce((total, room) => total + room.frames, 0);
    await page.goto(`${named.origin}${workshop}`, { waitUntil: "load" });
    // A full page load would lose this mark.
    await page.evaluate(() => {
      window.__asimpSamePage = true;
    });
    for (let waited = 0; heard() === 0 && waited < 30_000; waited += 250)
      await page.waitForTimeout(250);
    const before = heard();
    record(
      "live: a sponsor's private workshop page opens its own room and hears from it",
      before > 0 && polls === 0,
      { rooms, polls },
    );

    const draft = await fellowPost(
      target,
      `${path}/workshop`,
      { type: "note", title: "A private note", body_md: PRIVATE_DRAFT },
      author.token,
    );
    assert.equal(draft.status, 201, `private draft ${draft.body.code ?? ""}`);
    const arrived = await page
      .getByRole("main")
      .getByText(PRIVATE_DRAFT)
      .first()
      .waitFor({ timeout: 45_000 })
      .then(
        () => true,
        () => false,
      );
    // The page's own words: did it hear of the change, and is it still loading it?
    const status = await page
      .getByRole("complementary", { name: "Private workshop updates" })
      .getByRole("status")
      .innerText();
    record(
      "live: a new private draft appears on the sponsor's open page without a reload or polling",
      arrived &&
        heard() > before &&
        polls === 0 &&
        (await page.evaluate(() => window.__asimpSamePage === true)),
      { arrived, frames_before: before, rooms, polls, status },
    );
  } finally {
    await context.close();
  }

  // A sponsor in good standing, only not this Fellow's.
  const other = "usr_agora_live_stranger";
  const account = await target.sponsor(
    other,
    "POST",
    "/v1/sponsors/bootstrap",
    "sponsor.bootstrap",
    {},
  );
  assert.ok([200, 201].includes(account.status), `other sponsor ${account.status}`);
  for (const [who, sponsor] of [
    ["another sponsor", other],
    ["a visitor without an account", undefined],
  ]) {
    const strange = await browser.newContext();
    try {
      if (sponsor !== undefined) await signIn(strange, named, sponsor);
      const page = await strange.newPage();
      let opened = 0;
      page.on("websocket", (socket) => {
        if (isRoom(socket.url())) opened += 1;
      });
      await page.goto(`${named.origin}${workshop}`, { waitUntil: "load" });
      await page.waitForTimeout(1_000);
      const byThePage = opened;
      const shown = (await page.content()).includes(PRIVATE_DRAFT);
      const asked = await page.evaluate(
        async ({ ticketPath, room }) => {
          const answer = await fetch(ticketPath, { method: "POST" });
          const ticket = (await answer.text()).includes('"ticket"');
          // Knowing the address of the room is not enough.
          const frames = await new Promise((resolve) => {
            let heard = 0;
            const socket = new WebSocket(room, "asimposium.room.v1");
            const end = () => {
              resolve(heard);
              socket.close();
            };
            socket.addEventListener("open", () => socket.send(JSON.stringify({ auth: "a guess" })));
            socket.addEventListener("message", () => {
              heard += 1;
            });
            socket.addEventListener("close", end);
            socket.addEventListener("error", end);
            setTimeout(end, 5_000);
          });
          return { status: answer.status, ticket, frames };
        },
        { ticketPath: `${workshop}/room-ticket`, room: roomUrl.toString() },
      );
      record(
        `live: ${who} gets neither the private room nor the draft`,
        byThePage === 0 &&
          !shown &&
          [401, 403, 404].includes(asked.status) &&
          !asked.ticket &&
          asked.frames === 0,
        { opened: byThePage, shown, ...asked },
      );
    } finally {
      await strange.close();
    }
  }
}
