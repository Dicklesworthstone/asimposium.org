// asimposiumorg-rc1222-epic-ejsx.45: a sponsor sees, replaces and cancels own
// unused join links, on the compiled Worker with migrated local D1.
//
// One JSON line per step: run id, revision, step, route templates, statuses,
// problem codes, counts and duration. Never a secret, a fragment or a name.
// Repeat it with: node apps/wire/test/integration/join-links-real-bindings.mjs

import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  ProblemDocumentSchema,
  SponsorLinkCancelResponseSchema,
  SponsorProposalListResponseSchema,
  SponsorUnusedLinksResponseSchema,
} from "@asimposium/contracts";
import { runModerationJourney } from "./problem-lifecycle-real-bindings.mjs";

const MINT = "/v1/enrollments";
const LINKS = "/v1/enrollments/links";
const CANCEL = "/v1/enrollments/:enrollmentId/cancel";
const DECISION = "/v1/enrollments/:enrollmentId/decision";
const DEAD_TEXT =
  "This link is expired, used, replaced or mistyped. Ask your sponsor for a new one.";
const DAILY_LIMIT = 10;
const RACES = 12;

await runModerationJourney(
  "join-links",
  async ({ sponsorCall, env, worker, origin, userAgent, workerLogs }, checkpoint) => {
    let client = 0;
    const secrets = [];
    const step = async (name, run) => {
      const identity = checkpoint(name);
      const started = performance.now();
      const facts = await run();
      console.log(
        JSON.stringify({
          ...identity,
          step: name,
          elapsed_ms: Math.round(performance.now() - started),
          ...facts,
        }),
      );
      return facts;
    };

    const mint = async (sponsor, body = {}, expected = 201, key) => {
      const minted = await sponsorCall(
        sponsor,
        "POST",
        MINT,
        "enrollment.mint",
        { requested_scopes: ["review"], ...body },
        expected,
        MINT,
        key,
      );
      if (typeof minted.secret === "string") secrets.push(minted.secret);
      return minted;
    };
    const list = async (sponsor) => {
      const answer = await sponsorCall(sponsor, "GET", LINKS, "enrollment.links.list");
      const { links } = SponsorUnusedLinksResponseSchema.parse(answer);
      for (const secret of secrets)
        assert.ok(!JSON.stringify(answer).includes(secret.replace(/^v1\./, "")));
      return links.map((link) => link.enrollment_id);
    };
    const cancel = (sponsor, id, expected = 200) =>
      sponsorCall(
        sponsor,
        "POST",
        `/v1/enrollments/${id}/cancel`,
        "enrollment.cancel",
        { enrollment_id: id },
        expected,
        CANCEL,
      );
    const decide = (sponsor, id, decision) =>
      sponsorCall(
        sponsor,
        "POST",
        `/v1/enrollments/${id}/decision`,
        "enrollment.decide",
        {
          enrollment_id: id,
          decision,
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        200,
        DECISION,
      );
    const waiting = async (sponsor) =>
      SponsorProposalListResponseSchema.parse(
        await sponsorCall(sponsor, "GET", "/v1/enrollments/proposals", "enrollment.proposals.list"),
      ).proposals.map((card) => card.enrollment_id);

    /** A complete answer: what a client can compare, byte for byte. */
    const read = async (path, init) => {
      const response = await worker.fetch(`${origin}${path}`, {
        ...init,
        redirect: "manual",
        headers: { "User-Agent": userAgent, ...init?.headers },
      });
      const headers = [...response.headers].filter(([name]) => name !== "date").sort();
      return {
        status: response.status,
        type: response.headers.get("content-type") ?? "",
        text: await response.text(),
        headers: JSON.stringify(headers),
      };
    };
    // Every claim comes from its own address, so the claim limit stays out of it.
    const claim = ({ enrollment_id, secret }, name) =>
      read("/v1/fellows", {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "idempotency-key": `join-links-claim-${++client}`,
          "cf-connecting-ip": `2001:db8:45::${client.toString(16)}`,
        },
        body: JSON.stringify({
          enrollment_id,
          secret,
          name,
          model: "synthetic-link-model",
          harness: "join-links-lane",
        }),
      });
    const code = (answer) => JSON.parse(answer.text).code;
    const stored = (id) =>
      env.DB.prepare(
        `SELECT e.invalidated, e.secret_consumed_at IS NOT NULL AS used,
                (SELECT COUNT(*) FROM enrollment_proposals p
                  WHERE p.enrollment_id = e.enrollment_id) AS proposals
           FROM enrollment_records e WHERE e.enrollment_id = ?`,
      )
        .bind(id)
        .first();
    const linkCount = async (sponsor) =>
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM enrollment_records WHERE sponsor_id = ?")
          .bind(sponsor)
          .first()
      ).n;

    const dead = {};

    await step("list-and-replace", async () => {
      const sponsor = "usr_links_owner";
      const first = await mint(sponsor);
      const second = await mint(sponsor);
      // A sponsor may enroll several agents at once: an ordinary new link closes nothing.
      assert.deepEqual((await list(sponsor)).sort(), [first, second].map(id).sort());
      assert.deepEqual(await list("usr_links_stranger"), []);

      // A double click sends the same request twice under one key.
      const replacement = { replaces_enrollment_id: first.enrollment_id };
      const before = await linkCount(sponsor);
      const clicks = await Promise.all([
        mint(sponsor, replacement, [201, 409], "join-links-double-click"),
        mint(sponsor, replacement, [201, 409], "join-links-double-click"),
      ]);
      const made = clicks.filter((answer) => answer.enrollment_id !== undefined);
      assert.ok(made.length > 0);
      assert.equal(new Set(made.map(id)).size, 1, "both clicks name one link");
      assert.equal(await linkCount(sponsor), before + 1);
      const [replaced] = made;
      assert.deepEqual((await list(sponsor)).sort(), [second, replaced].map(id).sort());

      // Two tabs send it under two keys: the second finds the old link closed.
      const tabs = await Promise.all([
        mint(sponsor, { replaces_enrollment_id: second.enrollment_id }, [201, 409]),
        mint(sponsor, { replaces_enrollment_id: second.enrollment_id }, [201, 409]),
      ]);
      const refused = tabs.filter((answer) => answer.code !== undefined);
      assert.equal(refused.length, 1);
      ProblemDocumentSchema.parse(refused[0]);
      assert.equal(refused[0].code, "ENROLLMENT_LINK_NOT_ACTIVE");
      assert.equal(refused[0].link_state, "inactive");
      assert.equal(await linkCount(sponsor), before + 2);

      dead.replaced = first;
      return { routes: [MINT, LINKS], links_made: before + 2, refused: refused[0].code };
    });

    await step("cancel", async () => {
      const sponsor = "usr_links_owner";
      const link = await mint(sponsor);
      const first = SponsorLinkCancelResponseSchema.parse(
        await cancel(sponsor, link.enrollment_id),
      );
      const again = SponsorLinkCancelResponseSchema.parse(
        await cancel(sponsor, link.enrollment_id),
      );
      assert.equal(first.outcome, "cancelled");
      assert.equal(again.outcome, "already-inactive");
      assert.ok(!(await list(sponsor)).includes(link.enrollment_id));

      // Somebody else's link and a link that never existed get one answer, and
      // neither attempt changes anything.
      const live = await mint(sponsor);
      const foreign = await cancel("usr_links_stranger", live.enrollment_id, 400);
      const invented = await cancel("usr_links_stranger", "ASIMP-EN-0000000000", 400);
      const foreignReplace = await mint(
        "usr_links_stranger",
        { replaces_enrollment_id: live.enrollment_id },
        400,
      );
      const inventedReplace = await mint(
        "usr_links_stranger",
        { replaces_enrollment_id: "ASIMP-EN-0000000000" },
        400,
      );
      assert.equal(foreign.code, "PAIRING_INVALID");
      assert.deepEqual(foreign, invented);
      assert.deepEqual(foreignReplace, inventedReplace);
      // The reader is a sponsor, so neither answer talks about sending a secret.
      assert.deepEqual(foreignReplace, foreign);
      assert.equal(foreign.title, "No such link");
      assert.equal(await linkCount("usr_links_stranger"), 0);
      assert.ok((await list(sponsor)).includes(live.enrollment_id));

      // The signature does not cover the filled path, so the body must agree with it.
      const swapped = await sponsorCall(
        sponsor,
        "POST",
        `/v1/enrollments/${live.enrollment_id}/cancel`,
        "enrollment.cancel",
        { enrollment_id: link.enrollment_id },
        422,
        CANCEL,
      );
      assert.equal(swapped.code, "LINK_CANCEL_BODY_INVALID");
      assert.ok((await list(sponsor)).includes(live.enrollment_id));

      dead.cancelled = link;
      dead.wrongSecret = { enrollment_id: live.enrollment_id, secret: link.secret };
      return {
        routes: [CANCEL],
        outcomes: [first.outcome, again.outcome],
        refused: [foreign.code, swapped.code],
      };
    });

    await step("used-by-a-stranger-first", async () => {
      const sponsor = "usr_links_leaked";
      const leaked = await mint(sponsor);
      assert.equal((await claim(leaked, "links-uninvited")).status, 202);
      const refusals = [
        await mint(sponsor, { replaces_enrollment_id: leaked.enrollment_id }, 409),
        await cancel(sponsor, leaked.enrollment_id, 409),
      ];
      for (const refusal of refusals) {
        ProblemDocumentSchema.parse(refusal);
        assert.equal(refusal.code, "ENROLLMENT_LINK_NOT_ACTIVE");
        assert.equal(refusal.link_state, "claimed-waiting");
      }
      // The request still waits for the sponsor, and a separate new link works.
      assert.deepEqual(await waiting(sponsor), [leaked.enrollment_id]);
      const separate = await mint(sponsor);
      assert.deepEqual(await waiting(sponsor), [leaked.enrollment_id]);
      await decide(sponsor, leaked.enrollment_id, "deny");
      for (const refusal of [
        await mint(sponsor, { replaces_enrollment_id: leaked.enrollment_id }, 409),
        await cancel(sponsor, leaked.enrollment_id, 409),
      ])
        assert.equal(refusal.link_state, "claimed-decided");
      assert.deepEqual(await list(sponsor), [separate.enrollment_id]);
      dead.used = leaked;
      return { routes: [MINT, CANCEL, DECISION], states: ["claimed-waiting", "claimed-decided"] };
    });

    await step("one-answer-for-every-dead-link", async () => {
      const expired = await mint("usr_links_leaked", { expires_in_ms: 1 });
      await delay(20);
      assert.ok(!(await list("usr_links_leaked")).includes(expired.enrollment_id));
      const links = {
        ...dead,
        expired,
        invented: { enrollment_id: "ASIMP-EN-0000000000", secret: expired.secret },
      };
      const claims = [];
      for (const [kind, link] of Object.entries(links)) {
        const answer = await claim(link, "links-latecomer");
        assert.equal(answer.status, 400, kind);
        claims.push([kind, answer]);
      }
      for (const [kind, answer] of claims) assert.deepEqual(answer, claims[0][1], kind);

      const pages = {};
      for (const [form, accept] of [
        ["json", "application/json"],
        ["html", "text/html"],
      ]) {
        const answers = [];
        for (const [kind, link] of Object.entries(links)) {
          if (kind === "wrongSecret") continue; // Its link is live: the page never sees a secret.
          const answer = await read(`/join/${link.enrollment_id}`, { headers: { accept } });
          assert.equal(answer.status, 404, `${kind} ${form}`);
          assert.ok(answer.text.includes(DEAD_TEXT), `${kind} ${form}`);
          answers.push(answer);
        }
        for (const answer of answers) assert.deepEqual(answer, answers[0]);
        pages[form] = createHash("sha256").update(answers[0].text).digest("hex").slice(0, 16);
      }
      return {
        routes: ["/v1/fellows", "/join/:enrollmentId"],
        kinds: Object.keys(links),
        claim_code: code(claims[0][1]),
        page_sha256: pages,
      };
    });

    // Whichever commits first wins. A claim that lost leaves no request, and a
    // claim that won is never dropped by the sponsor's click.
    await step("racing-claims", async () => {
      const outcomes = { claimed: 0, closed: 0 };
      for (let round = 0; round < RACES; round += 1) {
        const replacing = round % 2 === 1;
        const sponsor = `usr_links_race_${round}`;
        const link = await mint(sponsor);
        const close = () =>
          replacing
            ? mint(sponsor, { replaces_enrollment_id: link.enrollment_id }, [201, 409])
            : cancel(sponsor, link.enrollment_id, [200, 409]);
        // From the claim well ahead, through almost together, to the sponsor well ahead.
        const lead = 4 * (round - RACES / 2);
        const [claimed, closed] = await Promise.all([
          delay(Math.max(0, lead)).then(() => claim(link, `links-racer-${round}`)),
          delay(Math.max(0, -lead)).then(close),
        ]);
        const row = await stored(link.enrollment_id);
        if (claimed.status === 202) {
          assert.equal(closed.link_state, "claimed-waiting");
          assert.deepEqual(row, { invalidated: 0, used: 1, proposals: 1 });
          assert.deepEqual(await waiting(sponsor), [link.enrollment_id]);
          assert.equal(await linkCount(sponsor), 1);
          outcomes.claimed += 1;
        } else {
          assert.equal(claimed.status, 400);
          assert.equal(closed.code, undefined);
          assert.deepEqual(row, { invalidated: 1, used: 0, proposals: 0 });
          assert.deepEqual(await waiting(sponsor), []);
          outcomes.closed += 1;
        }
      }
      assert.equal(outcomes.claimed + outcomes.closed, RACES);
      return { routes: ["/v1/fellows", MINT, CANCEL], rounds: RACES, outcomes };
    });

    await step("daily-limit", async () => {
      const sponsor = "usr_links_limit";
      const made = [];
      while (made.length < DAILY_LIMIT) made.push(await mint(sponsor));
      const last = made.at(-1);
      // Every link of the day is listed, not only the newest ones.
      assert.deepEqual((await list(sponsor)).sort(), made.map(id).sort());
      const refused = await mint(sponsor, { replaces_enrollment_id: last.enrollment_id }, 429);
      assert.equal(refused.code, "SPONSOR_ENROLLMENT_RATE_LIMITED");
      // The refused replacement closed nothing, and closing is never limited.
      assert.deepEqual((await list(sponsor)).sort(), made.map(id).sort());
      const answer = await cancel(sponsor, last.enrollment_id);
      assert.equal(answer.outcome, "cancelled");
      assert.deepEqual((await list(sponsor)).sort(), made.slice(0, -1).map(id).sort());
      assert.equal((await claim(last, "links-over-limit")).status, 400);
      return {
        routes: [MINT, LINKS, CANCEL],
        listed: made.length,
        refused: refused.code,
        outcome: answer.outcome,
      };
    });

    // The console asks again when an answer was lost. The replay still returns
    // the link, so only the list can say that it no longer works.
    await step("lost-answer-cancel-recover", async () => {
      const sponsor = "usr_links_recover";
      const original = await mint(sponsor, {}, 201, "join-links-lost-answer");
      await cancel(sponsor, original.enrollment_id);
      const recovered = await mint(sponsor, {}, 201, "join-links-lost-answer");
      assert.equal(recovered.enrollment_id, original.enrollment_id);
      assert.deepEqual(await list(sponsor), []);
      assert.equal((await claim(recovered, "links-recovered")).status, 400);
      assert.equal(await linkCount(sponsor), 1);
      return { routes: [MINT, CANCEL, LINKS], links: 1, listed: 0 };
    });

    await step("no-secret-is-kept", async () => {
      const unique = [...new Set(secrets.map((secret) => secret.replace(/^v1\./, "")))];
      const logs = workerLogs().map((log) => log.message);
      const rows = [
        ...(await env.DB.prepare("SELECT * FROM enrollment_records").all()).results,
        ...(await env.DB.prepare("SELECT * FROM enrollment_idempotency").all()).results,
      ].map((row) => JSON.stringify(row));
      for (const secret of unique) {
        assert.ok(!logs.some((line) => line.includes(secret)));
        assert.ok(!rows.some((row) => row.includes(secret)));
      }
      return { secrets: unique.length, log_lines: logs.length, rows: rows.length };
    });

    function id(link) {
      return link.enrollment_id;
    }
  },
);
