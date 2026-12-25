import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import {
  HiddenPublicationsResponseSchema,
  OperatorScreeningAppealsResponseSchema,
  ScreeningAppealReceiptSchema,
} from "@asimposium/contracts/appeals";
import { signedInNow } from "../support/operator-sign-in.ts";
import { LOCAL_OPERATOR_ID, runModerationJourney } from "./problem-lifecycle-real-bindings.mjs";

// What a sponsor learns and can do when a publication was hidden, on real local
// Workerd HTTP and D1 (asimposiumorg-rc1222-epic-ejsx.93):
// - three reports or an operator hide a claim or a whole problem; the sponsor who
//   published it gets one mail, and it and the problem's owner read the hiding in
//   the console; nobody else does, and nothing says that readers reported it;
// - only the accountable sponsor asks, once for each hiding; an unchanged retry
//   returns the receipt, and concurrent requests leave one;
// - an operator who had no part in hiding it decides over the exact publication:
//   shown again for every reader, or it stays hidden;
// - a hiding that ended otherwise takes no request and no decision;
// - the request and the reasons stay out of every public page.

const OTHER_OPERATOR = "usr_local_appeal_operator";
const OWNER = "usr_hiding_owner";
const AUTHOR = "usr_hiding_author";
const STATEMENT = "PRIVATE_REQUEST_CANARY: the identity is stated with its domain and is on topic.";
const HIDE_REASON = "PRIVATE_HIDE_CANARY: the operator hides it while the text is checked.";
const DECISION = "PRIVATE_DECISION_CANARY: read the exact publication and the sponsor's statement.";
const CLAIM = "For every natural number n, the product n * 1 equals n.";

await runModerationJourney(
  "hidden-publications",
  async (
    { call, enroll, sponsorCall, operatorCall, env, worker, origin, userAgent },
    checkpoint,
  ) => {
    const owner = await enroll("hiding-owner", OWNER);
    const author = await enroll("hiding-author", AUTHOR);
    const reporters = [
      await enroll("hiding-reader-a", "usr_hiding_reader_a"),
      await enroll("hiding-reader-b", "usr_hiding_reader_b"),
      await enroll("hiding-reader-c", "usr_hiding_reader_c"),
    ];
    for (const sponsor of [OWNER, AUTHOR])
      await sponsorCall(
        sponsor,
        "POST",
        "/v1/sponsors/email-preferences",
        "email-preferences.write",
        {
          digest_opt_in: false,
          notification_email: `${sponsor}@example.invalid`,
        },
      );

    const problem = (
      await call(
        "/v1/problems",
        {
          title: "Multiplicative identity on the natural numbers",
          statement: "For every natural number n, n * 1 = n.",
          falsifier: "A natural number where the equality fails.",
          motivation: "Exercise the review of a hidden publication.",
          areas: ["number-theory"],
        },
        owner,
        201,
      )
    ).problem.id;
    await sponsorCall(
      OWNER,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    const review = await call(
      "/v1/sessions",
      { problem_id: problem, intent: "review" },
      reporters[0],
      201,
    );
    await call(
      `/v1/problems/${problem}/statement-review`,
      {
        session_id: review.session_id,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The domain and falsifier are precise.",
      },
      reporters[0],
    );
    const session = (
      await call("/v1/sessions", { problem_id: problem, intent: "prove" }, author, 201)
    ).session_id;
    const draft = await call(
      `/v1/sessions/${session}/workshop`,
      { type: "claim-draft", title: "Multiplicative identity", body_md: "Private notes." },
      author,
      201,
    );
    const claim = (
      await call(
        `/v1/sessions/${session}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement: CLAIM,
          falsifier: "A natural number n whose product with 1 differs from n.",
        },
        author,
        201,
      )
    ).claim_id;

    const read = (path) =>
      worker.fetch(`${origin}${path}`, { headers: { "User-Agent": userAgent } });
    const claimStatus = async () => {
      const response = await read(`/p/${problem}/claims/${claim}.json`);
      const text = await response.text();
      assert.equal(text.includes(CLAIM), response.status === 200);
      return response.status;
    };
    const events = async () =>
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE problem_id = ?")
          .bind(problem)
          .first()
      ).n;
    const publicLog = async () => (await call("/moderation/log.json")).entries;
    const hidings = async (sponsor, hidingId) =>
      HiddenPublicationsResponseSchema.parse(
        await sponsorCall(
          sponsor,
          "GET",
          `/v1/sponsors/hidden-publications${hidingId ? `/${hidingId}` : ""}`,
          `sponsor.hidden-publications.${hidingId ? "read" : "list"}`,
          undefined,
          200,
          `/v1/sponsors/hidden-publications${hidingId ? "/:hidingId" : ""}`,
        ),
      ).publications;
    const ask = (sponsor, hidingId, key, expected = 200, statement = STATEMENT) =>
      sponsorCall(
        sponsor,
        "POST",
        "/v1/sponsors/screening-appeals",
        "sponsor.screening-appeals.submit",
        { case_id: hidingId, statement },
        expected,
        "/v1/sponsors/screening-appeals",
        key,
      );
    const queue = async (appealId) =>
      OperatorScreeningAppealsResponseSchema.parse(
        await operatorCall(
          "GET",
          `/v1/operators/screening-appeals${appealId ? `/${appealId}` : ""}`,
          `operator.screening-appeals.${appealId ? "read" : "list"}`,
          undefined,
          200,
          `/v1/operators/screening-appeals${appealId ? "/:appealId" : ""}`,
        ),
      ).appeals;
    const decide = (operator, appealId, decision, key, expected = 200) =>
      sponsorCall(
        operator,
        "POST",
        "/v1/operators/screening-appeals/decision",
        "operator.screening-appeals.decide",
        { appeal_id: appealId, decision, reason: DECISION, ...signedInNow() },
        expected,
        "/v1/operators/screening-appeals/decision",
        key,
        "operator",
      );
    const control = (kind, action, expected = 200) =>
      operatorCall(
        "POST",
        "/v1/operators/content-control",
        "operator.content.control",
        {
          target_id: kind === "problem" ? problem : `${problem}/${claim}`,
          target_kind: kind,
          action,
          reason: HIDE_REASON,
        },
        expected,
      );
    /** Mails about this hiding, oldest first. */
    const mails = async (sponsor, hidingId) => {
      const rows = (
        await env.DB.prepare(`SELECT email_class, action_url, text_body, html_body
          FROM transactional_email_outbox WHERE sponsor_id = ? ORDER BY rowid`)
          .bind(sponsor)
          .all()
      ).results.filter((row) => new URL(row.action_url).searchParams.get("ref") === hidingId);
      for (const row of rows) {
        assert.equal(row.email_class, "moderation_notice");
        assert.equal(new URL(row.action_url).pathname, "/console/appeals");
        assert.doesNotMatch(JSON.stringify(row), /PRIVATE_|\breport/i);
      }
      return rows;
    };

    const science = await events();
    const logged = (await publicLog()).length;

    checkpoint("reports-hide-a-claim");
    assert.equal(await claimStatus(), 200);
    assert.deepEqual(await hidings(AUTHOR), []);
    for (const [index, reporter] of reporters.entries()) {
      const receipt = await call(
        "/v1/reports",
        { problem_id: problem, target: claim, reason: "spam", note: "PRIVATE_REPORT_CANARY" },
        reporter,
        201,
      );
      assert.equal(receipt.target_hidden, index === 2);
    }
    assert.equal(await claimStatus(), 403);
    const [byReports, ...others] = await hidings(AUTHOR);
    assert.deepEqual(others, []);
    assert.deepEqual(
      [byReports.object_kind, byReports.object_id, byReports.problem_id, byReports.shown_at],
      ["claim", claim, problem, null],
    );
    assert.deepEqual(
      [byReports.accountable, byReports.can_appeal, byReports.appeal],
      [true, true, null],
    );
    assert.doesNotMatch(JSON.stringify(byReports), /PRIVATE_|report|operator|usr_/i);
    assert.equal((await mails(AUTHOR, byReports.hiding_id)).length, 1);
    // The problem's owner sees it and cannot ask. A stranger sees nothing.
    assert.deepEqual(await hidings(OWNER, byReports.hiding_id), [
      { ...byReports, accountable: false, can_appeal: false },
    ]);
    assert.equal((await mails(OWNER, byReports.hiding_id)).length, 0);
    assert.deepEqual(await hidings("usr_hiding_reader_a", byReports.hiding_id), []);

    checkpoint("one-request");
    for (const [sponsor, key] of [
      [OWNER, "hiding-owner-asks"],
      ["usr_hiding_reader_a", "hiding-stranger-asks"],
    ])
      assert.equal(
        (await ask(sponsor, byReports.hiding_id, key, 404)).code,
        "MODERATION_TARGET_NOT_FOUND",
      );
    const receipts = await Promise.all(
      Array.from({ length: 4 }, () => ask(AUTHOR, byReports.hiding_id, "hiding-request")),
    );
    const receipt = ScreeningAppealReceiptSchema.parse(receipts[0]);
    assert.deepEqual([receipt.case_id, receipt.state], [byReports.hiding_id, "pending"]);
    for (const replay of receipts) assert.deepEqual(replay, receipt);
    assert.equal(
      (await ask(AUTHOR, byReports.hiding_id, "hiding-request", 409, `${STATEMENT} Changed.`)).code,
      "MODERATION_STATE_CONFLICT",
    );
    assert.equal(
      (await ask(AUTHOR, byReports.hiding_id, "hiding-second-request", 409)).code,
      "MODERATION_STATE_CONFLICT",
    );
    const [asked] = await hidings(AUTHOR, byReports.hiding_id);
    assert.deepEqual(asked, { ...byReports, can_appeal: false, appeal: receipt });
    // The owner learns nothing of the author's request.
    assert.equal((await hidings(OWNER, byReports.hiding_id))[0].appeal, null);

    checkpoint("shown-again-on-request");
    const [listed] = await queue();
    assert.equal(listed.appeal_id, receipt.appeal_id);
    assert.equal(listed.hiding.source, null, "the list carries no publication");
    const [detail] = await queue(receipt.appeal_id);
    assert.deepEqual(
      [detail.sponsor_id, detail.statement, detail.original_operator_id],
      [AUTHOR, STATEMENT, null],
    );
    assert.equal(detail.hiding.source.state, "available");
    assert.equal(JSON.parse(detail.hiding.source.payload_json).statement, CLAIM);
    // An open session of another operator and the same command twice: one decision.
    const [release, replayed] = await Promise.all([
      decide(OTHER_OPERATOR, receipt.appeal_id, "release", "hiding-release"),
      decide(OTHER_OPERATOR, receipt.appeal_id, "release", "hiding-release"),
    ]);
    assert.equal(release.state, "released");
    assert.deepEqual(replayed, release);
    assert.equal(await claimStatus(), 200);
    const [shown] = await hidings(AUTHOR);
    assert.equal(shown.hiding_id, byReports.hiding_id);
    assert.ok(shown.shown_at !== null);
    assert.deepEqual([shown.can_appeal, shown.appeal.state], [false, "released"]);
    assert.equal((await mails(AUTHOR, byReports.hiding_id)).length, 2, "hidden, then shown again");
    assert.deepEqual(await queue(), []);
    assert.deepEqual(
      (await publicLog()).slice(logged).map((entry) => entry.action),
      ["hidden", "restored"],
    );

    checkpoint("operator-hides-a-problem");
    await control("problem", "hide");
    assert.equal((await read(`/p/${problem}.json`)).status, 404);
    const [whole] = await hidings(OWNER);
    assert.deepEqual(
      [whole.object_kind, whole.object_id, whole.accountable, whole.can_appeal],
      ["problem", problem, true, true],
    );
    assert.equal((await mails(OWNER, whole.hiding_id)).length, 1);
    assert.deepEqual(await hidings(AUTHOR, whole.hiding_id), [], "not the author's publication");
    // Two requests at once, each with its own key: one is kept.
    const race = await Promise.all(
      ["a", "b"].map((name) => ask(OWNER, whole.hiding_id, `hiding-race-${name}`, [200, 409])),
    );
    assert.equal(race.filter((answer) => answer.state === "pending").length, 1);
    assert.equal(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM hidden_publication_appeals WHERE case_id = ?",
        )
          .bind(whole.hiding_id)
          .first()
      ).n,
      1,
    );
    const wholeAppeal = race.find((answer) => answer.state === "pending").appeal_id;
    const [wholeDetail] = await queue(wholeAppeal);
    assert.equal(wholeDetail.original_operator_id, LOCAL_OPERATOR_ID);
    assert.equal(wholeDetail.hiding.reason, HIDE_REASON);
    const refused = await decide(LOCAL_OPERATOR_ID, wholeAppeal, "uphold", "hiding-own", 403);
    assert.equal(refused.code, "MODERATION_STATE_CONFLICT");
    const beforeUphold = (await publicLog()).length;
    assert.equal(
      (await decide(OTHER_OPERATOR, wholeAppeal, "uphold", "hiding-uphold")).state,
      "upheld",
    );
    assert.equal((await read(`/p/${problem}.json`)).status, 404, "it stays hidden");
    assert.equal((await publicLog()).length, beforeUphold, "nothing public changed");
    const [upheld] = await hidings(OWNER, whole.hiding_id);
    assert.deepEqual([upheld.shown_at, upheld.can_appeal], [null, false]);
    assert.equal(upheld.appeal.state, "upheld");
    await ask(OWNER, whole.hiding_id, "hiding-after-uphold", 409);
    assert.equal((await mails(OWNER, whole.hiding_id)).length, 2, "hidden, then the decision");
    await control("problem", "restore");
    assert.equal((await read(`/p/${problem}.json`)).status, 200);

    checkpoint("a-hiding-that-ended");
    await control("claim", "hide");
    const second = (await hidings(AUTHOR))[0];
    assert.notEqual(second.hiding_id, byReports.hiding_id, "hidden again is another hiding");
    assert.equal(second.can_appeal, true);
    const late = (await ask(AUTHOR, second.hiding_id, "hiding-late")).appeal_id;
    await control("claim", "restore");
    assert.deepEqual(await queue(), [], "nothing is left to decide");
    assert.equal(
      (await decide(OTHER_OPERATOR, late, "uphold", "hiding-too-late", 409)).code,
      "MODERATION_STATE_CONFLICT",
    );
    assert.equal(await claimStatus(), 200);
    await control("claim", "hide");
    const third = (await hidings(AUTHOR))[0];
    await control("claim", "restore");
    assert.equal(
      (await ask(AUTHOR, third.hiding_id, "hiding-shown-already", 404)).code,
      "MODERATION_TARGET_NOT_FOUND",
    );
    // Hidden once more, the operator who hid it restores while another decides:
    // it is visible either way, and at most one of them did it.
    await control("claim", "hide");
    const fourth = (await hidings(AUTHOR))[0];
    const raced = (await ask(AUTHOR, fourth.hiding_id, "hiding-raced")).appeal_id;
    const [, decided] = await Promise.all([
      control("claim", "restore", [200, 409]),
      decide(OTHER_OPERATOR, raced, "release", "hiding-raced-release", [200, 409]),
    ]);
    assert.equal(await claimStatus(), 200);
    const [end] = await hidings(AUTHOR, fourth.hiding_id);
    assert.equal(end.appeal.state, decided.state === "released" ? "released" : "pending");
    assert.equal(
      (
        await env.DB.prepare(`SELECT COUNT(*) AS n FROM content_controls
          WHERE problem_id = ? AND target_ref = ? AND visibility = 'visible'`)
          .bind(problem, claim)
          .first()
      ).n,
      4,
      "each hiding ended once",
    );

    checkpoint("private");
    assert.equal(await events(), science, "visibility decisions add no scientific event");
    for (const path of [
      "/moderation/log.json",
      "/moderation/log.md",
      `/p/${problem}.json`,
      `/p/${problem}.md`,
      `/p/${problem}/events.json`,
      `/p/${problem}/claims/${claim}.json`,
      "/stats.json",
    ]) {
      const response = await read(path);
      assert.equal(response.status, 200, path);
      assert.doesNotMatch(await response.text(), /PRIVATE_/, path);
    }
  },
  {
    operatorPrincipalIds: [LOCAL_OPERATOR_ID, OTHER_OPERATOR],
    // Mail is signed and queued. Port zero keeps the fixture drain off.
    localEmail: { linkSecret: randomUUID(), probe: randomUUID(), port: 0 },
  },
);
