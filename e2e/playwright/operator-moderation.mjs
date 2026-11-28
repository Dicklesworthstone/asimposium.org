import assert from "node:assert/strict";
import { enrollSetupFellow, fellowPost } from "../gauntlet/local-product-flow.mjs";
import { USER_AGENT } from "../gauntlet/local-target.mjs";

export const ADMIN_OPERATORS = [
  "usr_agora_moderator",
  "usr_agora_other_moderator",
  "usr_agora_appeal_moderator",
];

async function directScreeningAppealJourney({ browser, agora, target, problemId, record, signedInAs }) {
  const [sponsor, confirmingOperator, appealOperator] = ADMIN_OPERATORS;
  const fellow = await enrollSetupFellow(target, sponsor, "automated-appeal-browser", ["promote"]);
  const opened = await fellowPost(
    target, "/v1/sessions", { problem_id: problemId, intent: "prove" }, fellow.token,
  );
  assert.equal(opened.status, 201);
  const sessionPath = `/v1/sessions/${opened.body.session_id}`;
  const draft = await fellowPost(target, `${sessionPath}/workshop`, {
    type: "claim-draft",
    title: "Finite integer addition",
    body_md: "A private arithmetic candidate for local review.",
  }, fellow.token);
  assert.equal(draft.status, 201);
  const candidate = {
    workshop_id: draft.body.workshop_id,
    kind: "conjecture",
    statement: "The sum of the integers fourteen and nineteen is thirty-three.",
    falsifier: "A direct integer calculation yielding a different sum.",
  };
  const publicationCount = async () => (await target.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE problem_id = ? AND type = 'claim.created'",
  ).bind(problemId).first()).n;
  const beforePublication = await publicationCount();
  const fixtures = await target.worker.getExport();
  await fixtures.setScreenMode("reject");
  let refused;
  try {
    refused = await fellowPost(target, `${sessionPath}/promote`, candidate, fellow.token);
  } finally {
    await fixtures.setScreenMode("pass");
  }
  assert.equal(refused.status, 403);
  assert.equal(refused.body.code, "POLICY_DENIED");
  const caseId = refused.body.case_id;
  assert.match(caseId, /^QC-[0-9A-HJKMNP-TV-Z]{26}$/);
  const durable = await target.env.DB.prepare(
    `SELECT c.state, c.decided_by,
      (SELECT COUNT(*) FROM screening_refusals r WHERE r.fellow_id = c.fellow_id
        AND r.problem_id = c.problem_id AND r.input_digest = c.input_digest
        AND r.outcome = 'reject') AS refusals
      FROM screening_cases c WHERE c.case_id = ?`,
  ).bind(caseId).first();
  record("screening appeal: direct denial retains the exact pending case and private refusal without fabricating decided_by",
    durable?.state === "pending" &&
    durable.decided_by === null && durable.refusals === 1 &&
    await publicationCount() === beforePublication &&
    Object.keys(refused.body).sort().join(",") === "appeal,case_id,coarse_category,code",
    durable);

  const context = await browser.newContext();
  try {
    const page = await context.newPage();
    const sponsorPage = `${agora.origin}/console/appeals?case=${encodeURIComponent(caseId)}`;
    await signedInAs(context, confirmingOperator);
    await page.goto(sponsorPage);
    record("screening appeal: a foreign sponsor cannot read or submit the case",
      await page.getByRole("button", { name: "Submit human appeal" }).count() === 0 &&
      await page.getByText(caseId, { exact: true }).count() === 0);

    await signedInAs(context, sponsor);
    await page.goto(sponsorPage);
    record("screening appeal: before operator confirmation the sponsor sees a pending case without an appeal form",
      await page.getByText(caseId, { exact: true }).count() === 1 &&
      await page.getByText("waiting for its first operator decision", { exact: false }).count() === 1 &&
      await page.getByRole("button", { name: "Submit human appeal" }).count() === 0);

    await signedInAs(context, confirmingOperator);
    await page.goto(`${agora.origin}/admin`, { waitUntil: "networkidle" });
    await page.locator("#admin-quarantine-target").selectOption(caseId);
    await page.locator("#admin-quarantine-decision").selectOption("confirm_rejection");
    await page.locator("#admin-quarantine-reason").fill(
      "Reviewed the exact directly denied candidate and confirmed rejection for independent appeal.",
    );
    await page.locator("#admin-quarantine-confirm").check();
    await page.locator("#admin-quarantine-target").locator("xpath=ancestor::form")
      .getByRole("button", { name: "Record decision", exact: true }).click();
    await page.getByText("Rejection recorded.", { exact: false }).waitFor({ state: "visible" });

    await signedInAs(context, sponsor);
    await page.goto(`${agora.origin}/console/appeals`, { waitUntil: "networkidle" });
    const card = page.locator("section.card").filter({ has: page.getByText(caseId, { exact: true }) });
    await card.getByRole("button", { name: "Submit human appeal" }).waitFor();
    await card.getByLabel("Private appeal statement").fill(
      "The exact candidate records an ordinary finite arithmetic check that merits independent review.",
    );
    await card.getByRole("button", { name: "Submit human appeal" }).click();
    await card.getByText("Your appeal is recorded.", { exact: false }).waitFor();
    const receipt = await target.env.DB.prepare(
      "SELECT appeal_id, state FROM screening_case_appeals WHERE case_id = ?",
    ).bind(caseId).first();
    assert.equal(receipt?.state, "pending");
    record("screening appeal: the sponsor submits from the list and receives the actual pending receipt",
      await card.getByText(receipt.appeal_id, { exact: true }).count() === 1);

    const operatorPage = `${agora.origin}/admin/appeals?appeal=${encodeURIComponent(receipt.appeal_id)}`;
    await page.goto(operatorPage, { waitUntil: "networkidle" });
    record("screening appeal: the affected sponsor cannot decide even with operator access",
      await page.getByText("A different, uninvolved operator must decide this appeal.").count() === 1 &&
      await page.getByRole("button", { name: "Record decision", exact: true }).count() === 0);

    await signedInAs(context, confirmingOperator);
    await page.goto(operatorPage, { waitUntil: "networkidle" });
    record("screening appeal: the operator who confirmed rejection cannot decide the appeal",
      await page.getByText("A different, uninvolved operator must decide this appeal.").count() === 1 &&
      await page.getByRole("button", { name: "Record decision", exact: true }).count() === 0);

    await signedInAs(context, appealOperator);
    await page.goto(operatorPage, { waitUntil: "networkidle" });
    record("screening appeal: an independent operator reads the original candidate and confirmed operator decision",
      await page.getByText(`operator ${confirmingOperator}`, { exact: false }).count() === 1 &&
      (await page.locator("pre").allTextContents()).join("\n").includes(candidate.statement));
    await page.getByLabel("Release the exact candidate for explicit resubmission").check();
    await page.getByLabel("Private review reason").fill(
      "I reviewed the complete original candidate and confirmed the finite integer calculation.",
    );
    await page.getByLabel("I reviewed the original candidate, context, rejection and sponsor’s statement.").check();
    await page.getByRole("button", { name: "Record decision", exact: true }).click();
    await page.getByText("Appeal released.", { exact: false }).waitFor();
    const decision = await target.env.DB.prepare(
      "SELECT state, decided_by, audit_event_id FROM screening_case_appeals WHERE appeal_id = ?",
    ).bind(receipt.appeal_id).first();
    record("screening appeal: the browser decision records an independent audit before publication",
      decision?.state === "released" && decision.decided_by === appealOperator && !!decision.audit_event_id &&
      await publicationCount() === beforePublication);

    await fixtures.setScreenMode("reject");
    let published;
    try {
      published = await fellowPost(target, `${sessionPath}/promote`, candidate, fellow.token);
    } finally {
      await fixtures.setScreenMode("pass");
    }
    record("screening appeal: explicit resubmission publishes the exact released candidate",
      published.status === 201 && await publicationCount() === beforePublication + 1);
  } finally {
    await context.close();
  }
}

/** Actual Next forms and signed Worker requests, with genuine local D1/R2. */
export async function operatorModerationJourney({
  browser, agora, target, problemId, record, privateToCaches, authSecret, sessionCookie, encode,
}) {
  const fixtures = await target.worker.getExport();
  const operator = ADMIN_OPERATORS[0];
  await target.env.DB.prepare("CREATE TABLE browser_area_fault (enabled INTEGER NOT NULL)").run();
  await target.env.DB.prepare("INSERT INTO browser_area_fault VALUES (0)").run();
  await target.env.DB.prepare(`CREATE TRIGGER browser_area_audit_fault BEFORE INSERT ON operator_audit
    WHEN NEW.action = 'area.rename' AND (SELECT enabled FROM browser_area_fault) = 1
    BEGIN SELECT RAISE(ABORT, 'BROWSER_AREA_AUDIT_FAULT'); END`).run();
  const signedInAs = async (context, sub, authTime = Math.floor(Date.now() / 1000)) => {
    await context.clearCookies();
    await context.addCookies([{
      name: sessionCookie,
      value: await encode({ token: { sub, name: "Local moderation operator", authTime }, secret: authSecret, salt: sessionCookie }),
      url: agora.origin, httpOnly: true, sameSite: "Lax",
    }]);
  };
  const auditCount = async (id) => (await target.env.DB.prepare(
    "SELECT COUNT(*) AS n FROM operator_audit WHERE target_id = ?",
  ).bind(id).first()).n;
  const auditReceipt = async (id, action) => target.env.DB.prepare(
    "SELECT event_id FROM operator_audit WHERE target_id = ? AND action = ? ORDER BY created_at DESC, event_id DESC LIMIT 1",
  ).bind(id, action).first();
  const publicStatus = async (claim) => (await fetch(
    `${target.origin}/p/${problemId}/claims/${claim}.json`, { headers: { "user-agent": USER_AGENT } },
  )).status;

  await fellowCapacityJourney({ browser, agora, target, record, privateToCaches, signedInAs });
  await directScreeningAppealJourney({ browser, agora, target, problemId, record, signedInAs });

  for (const javaScriptEnabled of [true, false]) {
    const mode = javaScriptEnabled ? "js" : "no-js";
    const author = await enrollSetupFellow(target, `usr_moderation_browser_${mode.replaceAll("-", "_")}`, `moderation-browser-${mode}`, ["promote"]);
    const opened = await fellowPost(target, "/v1/sessions", { problem_id: problemId, intent: "prove" }, author.token);
    assert.equal(opened.status, 201, "moderation browser session");
    const path = `/v1/sessions/${opened.body.session_id}`;
    const draft = await fellowPost(target, `${path}/workshop`, { type: "claim-draft", title: "Moderation browser work", body_md: "A private deliberate work product." }, author.token);
    assert.equal(draft.status, 201, "moderation browser draft");
    const published = await fellowPost(target, `${path}/promote`, {
      workshop_id: draft.body.workshop_id, kind: "conjecture",
      statement: javaScriptEnabled ? "The sum of the integers one and two is three." : "The sum of the integers two and three is five.",
      falsifier: "A direct integer calculation that contradicts this equality.",
    }, author.token);
    assert.equal(published.status, 201, `moderation browser public claim: ${published.body.code ?? "unclassified"}`);
    const claim = published.body.claim_id;
    const targetId = `${problemId}/${claim}`;
    const heldDraft = await fellowPost(target, `${path}/workshop`, {
      type: "claim-draft", title: "Work awaiting screening review", body_md: "A private arithmetic candidate.",
    }, author.token);
    assert.equal(heldDraft.status, 201, "moderation browser held draft");
    await fixtures.setScreenMode("quarantine");
    let held;
    try {
      held = await fellowPost(target, `${path}/promote`, {
        workshop_id: heldDraft.body.workshop_id, kind: "conjecture",
        statement: javaScriptEnabled ? "The product of integers two and three is six." : "The product of integers three and four is twelve.",
        falsifier: "An integer calculation contradicting the multiplication.",
      }, author.token);
    } finally { await fixtures.setScreenMode("pass"); }
    assert.equal(held.status, 202, "moderation browser screening hold");
    const report = await fellowPost(target, "/v1/reports", { problem_id: problemId, target: claim, reason: "spam" }, author.token);
    assert.equal(report.status, 201, "moderation browser report");

    const context = await browser.newContext({ javaScriptEnabled });
    try {
      await signedInAs(context, operator);
      const page = await context.newPage();
      const response = await page.goto(`${agora.origin}/admin`, { waitUntil: "load" });
      record(`admin ${mode}: operator page is private and shows a real held case`,
        response?.status() === 200 && privateToCaches(response.headers()) && (await page.content()).includes(held.body.case_id));
      await page.locator("#admin-quarantine-target").selectOption(held.body.case_id);
      await page.locator("#admin-quarantine-decision").selectOption("release");
      await page.locator("#admin-quarantine-reason").fill("Reviewed the ordinary arithmetic and exact held context.");
      await page.locator("#admin-quarantine-confirm").check();
      await page.locator("#admin-quarantine-target").locator("xpath=ancestor::form").getByRole("button", { name: "Record decision", exact: true }).click();
      await page.getByText("Release recorded.", { exact: false }).waitFor({ state: "visible" });
      const release = await auditReceipt(held.body.case_id, "quarantine.release");
      record(`admin ${mode}: a decided case retains its real receipt after leaving the queue`,
        release !== null && (await page.locator(".admin-action-result").allTextContents()).join(" ").includes(release.event_id) && await auditCount(held.body.case_id) === 1);

      await page.goto(`${agora.origin}/admin`, { waitUntil: "load" });
      await page.locator(`a[href="/admin/reports/${encodeURIComponent(report.body.report_id)}"]`).click();
      await page.getByRole("heading", { name: "Review a report", level: 1, exact: true }).waitFor();
      await page.locator("#admin-report-target").selectOption(report.body.report_id);
      await page.locator("#admin-report-decision").selectOption("dismiss");
      await page.locator("#admin-report-reason").fill("The reviewed arithmetic claim is not spam.");
      await page.locator("#admin-report-confirm").check();
      await page.locator("#admin-report-target").locator("xpath=ancestor::form").getByRole("button", { name: "Record decision", exact: true }).click();
      await page.getByText("Report dismissal recorded.", { exact: false }).waitFor({ state: "visible" });
      const dismissed = await auditReceipt(report.body.report_id, "report.dismiss");
      record(`admin ${mode}: report resolution displays its persisted audit receipt`,
        dismissed !== null && (await page.locator(".admin-action-result").allTextContents()).join(" ").includes(dismissed.event_id));

      await page.goto(`${agora.origin}/admin`, { waitUntil: "load" });
      await page.locator("#admin-content-target").fill(targetId);
      await page.locator("#admin-content-kind").selectOption("claim");
      await page.locator("#admin-content-reason").fill("Temporary visibility hold after reviewing this exact claim.");
      await page.locator("#admin-content-confirm").check();
      const contentForm = page.locator("#admin-content-target").locator("xpath=ancestor::form");
      const originalKey = await contentForm.locator('[name="idempotency_key"]').inputValue();
      const before = await auditCount(targetId);
      // A real D1 failure, not an intercepted response: no decision or receipt
      // can commit. Restoring the store lets the exact browser draft replay.
      await target.env.DB.prepare(`CREATE TRIGGER lane_admin_receipt_failure BEFORE INSERT ON operator_command_receipts
        BEGIN SELECT RAISE(ABORT, 'native admin receipt fault'); END`).run();
      try {
        await contentForm.getByRole("button", { name: "Record decision", exact: true }).click();
        await page.getByRole("button", { name: "Retry the exact pending decision", exact: true }).waitFor({ state: "visible" });
        record(`admin ${mode}: unavailable write keeps its exact key and commits no audit`,
          await contentForm.locator('[name="idempotency_key"]').inputValue() === originalKey && await auditCount(targetId) === before && await publicStatus(claim) === 200);
      } finally { await target.env.DB.prepare("DROP TRIGGER lane_admin_receipt_failure").run(); }
      await page.getByRole("button", { name: "Retry the exact pending decision", exact: true }).click();
      await page.getByText("Content hide recorded.", { exact: false }).waitFor({ state: "visible" });
      record(`admin ${mode}: exact retry records one hide and changes the real public face`,
        await auditCount(targetId) === before + 1 && await publicStatus(claim) === 403);

      await page.goto(`${agora.origin}/admin`, { waitUntil: "load" });
      await page.locator("#admin-content-target").fill(targetId);
      await page.locator("#admin-content-kind").selectOption("claim");
      await page.locator("#admin-content-action").selectOption("restore");
      await page.locator("#admin-content-reason").fill("Review is complete; lift this operator's visibility hold.");
      await page.locator("#admin-content-confirm").check();
      await signedInAs(context, ADMIN_OPERATORS[1]);
      await contentForm.getByRole("button", { name: "Record decision", exact: true }).click();
      await page.getByText("Re-authenticate as the same operator", { exact: false }).waitFor({ state: "visible" });
      record(`admin ${mode}: account switching cannot submit a former operator's decision`,
        await auditCount(targetId) === before + 1 && await publicStatus(claim) === 403);
      await signedInAs(context, operator);
      await page.goto(`${agora.origin}/admin`, { waitUntil: "load" });
      await page.locator("#admin-content-target").fill(targetId);
      await page.locator("#admin-content-kind").selectOption("claim");
      await page.locator("#admin-content-action").selectOption("restore");
      await page.locator("#admin-content-reason").fill("Review is complete; lift this operator's visibility hold.");
      await page.locator("#admin-content-confirm").check();
      await contentForm.getByRole("button", { name: "Record decision", exact: true }).click();
      await page.getByText("Content restore recorded.", { exact: false }).waitFor({ state: "visible" });
      record(`admin ${mode}: explicit restore recovers the public claim without changing science`,
        await auditCount(targetId) === before + 2 && await publicStatus(claim) === 200);

      await page.goto(`${agora.origin}/admin`, { waitUntil: "load" });
      const areaForm = page.locator("#admin-area-target").locator("xpath=ancestor::form");
      const label = `Algebra and Representations (${mode})`;
      const markdownLabel = "Algebra and Representations \\(" + mode + "\\)";
      const privateReason = `BROWSER_PRIVATE_AREA_REASON_${mode}: reviewed this public taxonomy label.`;
      await page.locator("#admin-area-target").fill("algebra");
      await page.locator("#admin-area-title").fill(label);
      await page.locator("#admin-area-reason").fill(privateReason);
      await page.locator("#admin-area-confirm").check();
      const areaKey = await areaForm.locator('[name="idempotency_key"]').inputValue();
      const areaBefore = await auditCount("algebra");
      // Warm the actual public Next caches immediately before the write. A
      // passing read after the receipt must not depend on a 15/30s TTL expiry.
      for (const path of ["/area/algebra", "/explore"]) {
        const warm = await fetch(`${agora.origin}${path}`, { headers: { "user-agent": USER_AGENT } });
        assert.equal(warm.status, 200, "area browser public cache warmup");
        await warm.arrayBuffer();
      }
      await target.env.DB.prepare("UPDATE browser_area_fault SET enabled = 1").run();
      try {
        await areaForm.getByRole("button", { name: "Record decision", exact: true }).click();
        await page.getByRole("button", { name: "Retry the exact pending decision", exact: true }).waitFor();
        record(`area ${mode}: audit failure retains the exact intent and key without committing a title`,
          await auditCount("algebra") === areaBefore && await areaForm.locator('[name="idempotency_key"]').inputValue() === areaKey &&
          (await target.env.DB.prepare("SELECT COUNT(*) AS n FROM area_rename_events WHERE new_title = ?").bind(label).first()).n === 0);
      } finally { await target.env.DB.prepare("UPDATE browser_area_fault SET enabled = 0").run(); }
      await page.getByRole("button", { name: "Retry the exact pending decision", exact: true }).click();
      await page.getByText("Area rename recorded.", { exact: false }).waitFor();
      const areaReceipt = await auditReceipt("algebra", "area.rename");
      record(`area ${mode}: reviewed browser retry records one durable rename and matching receipt`,
        areaReceipt !== null && await auditCount("algebra") === areaBefore + 1 &&
        (await page.locator(".admin-action-result").allTextContents()).join(" ").includes(areaReceipt.event_id));
      for (const path of ["/areas.json", "/areas.md", "/area/algebra.json", "/area/algebra.md"]) {
        const response = await fetch(`${target.origin}${path}`, { headers: { "user-agent": USER_AGENT } });
        const text = await response.text();
        record(`area ${mode}: ${path} projects the shared title and public change record`,
          response.status === 200 && text.includes(path.endsWith(".md") ? markdownLabel : label) && text.includes(areaReceipt.event_id) && !text.includes(privateReason));
      }
      for (const path of ["/area/algebra", "/explore"]) {
        await page.goto(`${agora.origin}${path}`, { waitUntil: "load" });
        const body = await page.locator("body").innerText();
        record(`area ${mode}: ${path} shows the same human title and public notice`,
          body.includes(label) && body.includes(areaReceipt.event_id) && !body.includes(privateReason),
          { hasLabel: body.includes(label), hasChangeEvent: body.includes(areaReceipt.event_id), privateReasonAbsent: !body.includes(privateReason) });
      }
      for (const [account, authTime] of [[ADMIN_OPERATORS[1], Math.floor(Date.now() / 1000)], [operator, Math.floor(Date.now() / 1000) - 3600]]) {
        await signedInAs(context, operator);
        await page.goto(`${agora.origin}/admin`, { waitUntil: "load" });
        await page.locator("#admin-area-target").fill("algebra");
        await page.locator("#admin-area-title").fill("Unapproved account change");
        await page.locator("#admin-area-reason").fill(privateReason);
        await page.locator("#admin-area-confirm").check();
        await signedInAs(context, account, authTime);
        await areaForm.getByRole("button", { name: "Record decision", exact: true }).click();
        if (account === operator && !javaScriptEnabled) {
          await page.getByRole("heading", { name: "Recent Authentication Required", exact: true }).waitFor();
          assert.equal(await page.locator("#admin-area-target").count(), 0, "stale no-JS authentication exposes no operator control");
        } else {
          await page.getByText("Re-authenticate as the same operator", { exact: false }).waitFor();
        }
        record(`area ${mode}: ${account === operator ? "stale auth" : "account switch"} cannot rename the reviewed area`,
          await auditCount("algebra") === areaBefore + 1 &&
          (await target.env.DB.prepare("SELECT new_title FROM area_rename_events WHERE area_slug = 'algebra' ORDER BY seq DESC LIMIT 1").first()).new_title === label);
      }

      await signedInAs(context, "usr_non_operator_moderation_browser");
      await page.goto(`${agora.origin}/admin`, { waitUntil: "load" });
      record(`admin ${mode}: a sponsor cannot read operator cases or use controls`,
        (await page.getByText("403 Forbidden: Unauthorized Principal", { exact: true }).isVisible()) &&
        !(await page.content()).includes(held.body.case_id) && await page.locator("#admin-content-target").count() === 0);
    } finally { await context.close(); }
  }
}

/** Real capacity writes, including a lost browser reply after the D1 commit. */
async function fellowCapacityJourney({ browser, agora, target, record, privateToCaches, signedInAs }) {
  const sponsor = "usr_operator_capacity_browser";
  await enrollSetupFellow(target, sponsor, "operator-capacity-browser", ["promote"]);
  const path = `/admin/sponsors?sponsor=${encodeURIComponent(sponsor)}`;
  const state = () => target.env.DB.prepare(
    "SELECT active_fellow_limit, fellow_cap_seq FROM sponsors WHERE sponsor_id = ?",
  ).bind(sponsor).first();
  const audit = async () => (await target.env.DB.prepare(
    "SELECT audit_event_id, sponsor_seq, reason, step_up_authenticated_at FROM sponsor_fellow_cap_audit_events WHERE sponsor_id = ? ORDER BY sponsor_seq DESC",
  ).bind(sponsor).all()).results;
  const firstReason = 'Capacity reviewed <img id="cap-history-injection" src=x> for the research group.';
  const secondReason = "A second reviewed capacity decision by the other operator.";
  const fill = async (page, limit, reason) => {
    await page.locator("#operator-cap-limit").fill(String(limit));
    await page.locator("#operator-cap-reason").fill(reason);
    await page.locator("#operator-cap-confirm").check();
  };
  const a = await browser.newContext();
  const b = await browser.newContext();
  try {
    const firstAuthTime = Math.floor(Date.now() / 1000);
    await signedInAs(a, ADMIN_OPERATORS[0], firstAuthTime);
    await signedInAs(b, ADMIN_OPERATORS[1]);
    const first = await a.newPage();
    const second = await b.newPage();
    const response = await first.goto(`${agora.origin}${path}`, { waitUntil: "load" });
    await second.goto(`${agora.origin}${path}`, { waitUntil: "load" });
    record("capacity: the operator reads an authoritative private initial cap and sequence",
      response?.status() === 200 && privateToCaches(response.headers()) &&
      await first.locator("#operator-cap-current").innerText() === "5" &&
      await first.locator("#operator-cap-sequence").innerText() === "0" && (await audit()).length === 0);
    await fill(first, 6, firstReason);
    await fill(second, 7, secondReason);

    // Forward the actual encrypted action to Next and let its real signed
    // Worker request commit, then drop only the browser's response. No fake
    // response or replacement service is supplied.
    let dropped = false;
    let forwardedStatus = null;
    const matches = url => url.origin === agora.origin && url.pathname === "/admin/sponsors";
    const loseReply = async route => {
      if (!dropped && route.request().method() === "POST" && route.request().headers()["next-action"]) {
        dropped = true;
        const reply = await route.fetch();
        forwardedStatus = reply.status();
        await reply.dispose();
        await route.abort("failed");
      } else await route.continue();
    };
    await first.route(matches, loseReply);
    await first.locator("#operator-cap-save").click();
    await first.getByText("The capacity decision could not be confirmed.", { exact: false }).waitFor();
    await first.unroute(matches, loseReply);
    const afterFirst = await state();
    const firstAudit = await audit();
    record("capacity: a lost reply retains the pending intent after one actual audited 5-to-6 commit",
      dropped && forwardedStatus === 200 && afterFirst.active_fellow_limit === 6 && afterFirst.fellow_cap_seq === 1 &&
      firstAudit.length === 1 && firstAudit[0].reason === firstReason &&
      await first.locator("#operator-cap-limit").isDisabled() && await first.locator("#operator-cap-receipt").count() === 0);
    const pendingControl = await first.locator('section[aria-labelledby="operator-fellow-cap-heading"]').elementHandle();
    assert.ok(pendingControl, "the reviewed capacity control is mounted before reauthentication");

    await second.locator("#operator-cap-save").click();
    await second.getByRole("alert").first().waitFor();
    record("capacity: another operator's stale cap-plus-sequence cannot overwrite the committed decision",
      (await state()).active_fellow_limit === 6 && (await audit()).length === 1 &&
      await second.locator("#operator-cap-receipt").count() === 0 && await second.locator("#operator-cap-reason").inputValue() === secondReason);
    await second.reload({ waitUntil: "load" });
    await fill(second, 7, secondReason);
    await second.locator("#operator-cap-save").click();
    await second.locator("#operator-cap-receipt").waitFor();
    record("capacity: fresh inspection authorizes the next real decision and its immutable receipt",
      (await state()).active_fellow_limit === 7 && (await state()).fellow_cap_seq === 2 && (await audit()).length === 2);

    const freshAuthTime = Math.floor(Date.now() / 1000);
    await signedInAs(a, ADMIN_OPERATORS[0], freshAuthTime);
    await first.getByRole("button", { name: "Retry the exact capacity decision", exact: true }).click();
    await first.locator("#operator-cap-receipt").waitFor();
    record("capacity: unchanged retry recovers the original receipt while showing the later current state",
      await first.locator("#operator-cap-receipt").innerText() === firstAudit[0].audit_event_id &&
      await first.locator("#operator-cap-current").innerText() === "7" &&
      await first.locator("#operator-cap-sequence").innerText() === "2" && (await audit()).length === 2 &&
      freshAuthTime > firstAuthTime && firstAudit[0].step_up_authenticated_at === firstAuthTime);
    record("capacity: same-operator reauthentication preserves the reviewed control",
      await pendingControl.evaluate(element => element.isConnected));
    await first.reload({ waitUntil: "load" });
    const history = first.locator('section[aria-labelledby="operator-cap-history-heading"]');
    const rows = await audit();
    const sequences = await history.locator("tbody tr td:first-child").allTextContents();
    record("capacity: private history renders both exact audited decisions without interpreting reason HTML",
      (await history.innerText()).includes(rows[0].audit_event_id) && (await history.innerText()).includes(firstAudit[0].audit_event_id) &&
      (await history.innerText()).includes(firstReason) && await first.locator("#cap-history-injection").count() === 0 &&
      sequences.length === 2 && sequences[0] === "2" && sequences[1] === "1");

    await fill(first, 8, "A reviewed decision that must not survive an authentication change.");
    await signedInAs(a, ADMIN_OPERATORS[0], Math.floor(Date.now() / 1000) - 3600);
    await first.locator("#operator-cap-save").click();
    await first.getByText("need a Google authentication time", { exact: false }).waitFor();
    record("capacity: server-side recent-auth checks refuse an expired reviewed page", (await audit()).length === 2);
    await signedInAs(a, ADMIN_OPERATORS[1]);
    await first.getByRole("button", { name: "Retry the exact capacity decision", exact: true }).click();
    await first.getByText("Re-authenticate as the same operator", { exact: false }).waitFor();
    record("capacity: an account switch cannot reuse another operator's reviewed decision", (await audit()).length === 2);
  } finally { await a.close(); await b.close(); }

  for (const principal of [null, sponsor]) {
    const context = await browser.newContext();
    try {
      if (principal !== null) await signedInAs(context, principal);
      const page = await context.newPage();
      const response = await page.goto(`${agora.origin}${path}`, { waitUntil: "load" });
      const html = await page.content();
      record(`capacity: ${principal === null ? "anonymous" : "nonoperator"} cannot inspect private capacity controls or history`,
        privateToCaches(response.headers()) && !html.includes("operator-fellow-cap-heading") &&
        !html.includes("operator-cap-history-heading") && !html.includes("Capacity reviewed") && await page.locator("#operator-cap-save").count() === 0);
    } finally { await context.close(); }
  }
  const readOnly = await browser.newContext({ javaScriptEnabled: false });
  try {
    await signedInAs(readOnly, ADMIN_OPERATORS[0]);
    const page = await readOnly.newPage();
    await page.goto(`${agora.origin}${path}`, { waitUntil: "load" });
    // Playwright's text selector deliberately skips NOSCRIPT even when JS is
    // disabled. Inspect the actual fallback node and its visible rendered text.
    const notice = page.locator('section[aria-labelledby="operator-fellow-cap-heading"] noscript p');
    const observed = {
      stateMatches: await page.locator("#operator-cap-current").innerText() === "7",
      saveDisabled: await page.locator("#operator-cap-save").isDisabled(),
      explanationVisible: await notice.isVisible() && (await notice.textContent()).includes("Capacity changes require JavaScript."),
      historyMatches: (await page.locator('section[aria-labelledby="operator-cap-history-heading"]').innerText()).includes((await audit())[0].audit_event_id),
    };
    record("capacity: no-JS operator inspection shows real state/history with writes explicitly disabled",
      Object.values(observed).every(Boolean), observed);
  } finally { await readOnly.close(); }
}
