import assert from "node:assert/strict";
import { enrollSetupFellow, fellowPost, setUpProblem } from "../gauntlet/local-product-flow.mjs";
import { USER_AGENT } from "../gauntlet/local-target.mjs";

export const ADMIN_OPERATORS = [
  "usr_agora_moderator",
  "usr_agora_other_moderator",
  "usr_agora_appeal_moderator",
];

/** A reader may arrive from a public link before ever opening the console. */
export async function readerFeedbackJourney({ browser, agora, target, problemId, record, signedInAs }) {
  const reader = "usr_status_reader";
  const privateNote = "Draft meant only for a conduct report";
  const stats = async (format) => {
    const response = await fetch(`${target.origin}/stats.${format}`, {
      headers: { "user-agent": USER_AGENT },
      signal: AbortSignal.timeout(15_000),
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes(reader) && !text.includes(privateNote));
    return text;
  };
  const count = async () => JSON.parse(await stats("json")).comprehension.false_solved_reports_recorded;
  const baseline = await count();
  assert.ok(Number.isSafeInteger(baseline));
  for (const javaScriptEnabled of [false, true]) {
    const context = await browser.newContext({ userAgent: USER_AGENT, javaScriptEnabled });
    try {
      await signedInAs(context, reader);
      const page = await context.newPage();
      await page.goto(`${agora.origin}/p/${problemId}`, { waitUntil: "networkidle" });
      await page.getByRole("link", { name: "Report this problem", exact: true }).click();
      await page.locator("#report-reason").waitFor();
      await page.waitForLoadState("networkidle");
      if (javaScriptEnabled) await page.locator("#report-note").fill(privateNote);
      await page.locator("#report-reason").selectOption("false-solved");
      const button = page.getByRole("button", {
        name: javaScriptEnabled ? "Send status feedback" : "File report", exact: true,
      });
      await button.waitFor();
      if (javaScriptEnabled) assert.equal(await page.locator("#report-note").count(), 0);
      await button.click();
      const receipt = javaScriptEnabled ? "Your feedback was already recorded." : "Feedback recorded.";
      await page.locator(".report-status").getByText(receipt, { exact: true }).waitFor();
      record(`reader feedback: ${receipt} (JavaScript ${javaScriptEnabled ? "on" : "off"})`,
        await count() === baseline + 1 && !page.url().includes(privateNote));

      // An old form can outlive its account in another tab. A native POST
      // renders under the new session, so its action state must be safe there.
      await page.goto(page.url(), { waitUntil: "networkidle" });
      await page.locator("#report-reason").selectOption("privacy");
      await page.locator("#report-note").fill(privateNote);
      await signedInAs(context, "usr_other_status_reader");
      const writes = () => target.observations.filter(
        entry => entry.method === "POST" && entry.path === "/v1/sponsors/reports",
      ).length;
      const before = writes();
      const [refusal] = await Promise.all([
        page.waitForResponse(res => res.request().method() === "POST" && new URL(res.url()).pathname === "/report"),
        page.getByRole("button", { name: "File report", exact: true }).click(),
      ]);
      await page.getByText("Your signed-in account changed", { exact: false }).waitFor();
      record(`reader feedback: a changed account cannot submit for the original sponsor (JavaScript ${javaScriptEnabled ? "on" : "off"})`,
        writes() === before);
      record(`reader feedback: the changed account receives no private note (JavaScript ${javaScriptEnabled ? "on" : "off"})`,
        !(await refusal.text()).includes(privateNote) && !(await page.content()).includes(privateNote));
      assert.equal(await page.locator("#report-note").count(), 0);
      await page.getByRole("link", { name: "Open a blank form for this account" }).click();
      await page.locator("#report-note").waitFor();
      assert.equal(await page.locator("#report-note").inputValue(), "");
    } finally {
      await context.close();
    }
  }
  const anonymous = await browser.newContext({ userAgent: USER_AGENT, javaScriptEnabled: false });
  try {
    const page = await anonymous.newPage();
    const checkPublicCount = async (expected) => {
      await page.goto(`${agora.origin}/stats`);
      const label = page.locator("dt").filter({ hasText: "Mistaken for solved" });
      const text = await page.locator("body").innerText();
      const md = await stats("md");
      record(`reader feedback: all three public faces agree on ${expected} for current visibility`,
        await count() === expected &&
        md.includes(`mistaken for solved (once per sponsor and problem): ${expected}\n`) &&
        await label.evaluate((el) => el.nextElementSibling?.textContent) === String(expected) &&
        !text.includes(reader) && !text.includes(privateNote));
    };
    const control = async (action) => {
      const result = await target.operator(ADMIN_OPERATORS[0], "POST",
        "/v1/operators/content-control", "operator.content.control", {
          target_id: problemId, target_kind: "problem", action,
          reason: "Review the public feedback total under a temporary problem hold.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        });
      assert.equal(result.status, 200);
    };
    await checkPublicCount(baseline + 1);
    await control("hide");
    try {
      await checkPublicCount(baseline);
    } finally {
      await control("restore");
    }
    await checkPublicCount(baseline + 1);
  } finally {
    await anonymous.close();
  }
}

/** An agent that sends its token to the human site is told where the token belongs. */
async function agentTokenOnAgora({ agora, record }) {
  const token = "asimp_ag_browser_lane_made_up_token";
  const read = async (path, authorization) => {
    const response = await fetch(`${agora.origin}${path}`, {
      headers: { "user-agent": USER_AGENT, ...(authorization === undefined ? {} : { authorization }) },
      redirect: "manual",
    });
    return { status: response.status, headers: Object.fromEntries(response.headers), text: await response.text() };
  };
  for (const path of ["/", "/problems", "/console", "/report"]) {
    const refused = await read(path, `Bearer ${token}`);
    const problem = refused.status === 403 ? JSON.parse(refused.text) : {};
    record(`agent token on Agora: ${path} refuses it, names the agent site and repeats nothing`,
      problem.code === "WRONG_PRINCIPAL" && problem.fix_hint.includes("https://a.asimposium.org") &&
      refused.headers["content-type"].startsWith("application/problem+json") &&
      refused.headers["cache-control"] === "private, no-store" &&
      !`${refused.text}${JSON.stringify(refused.headers)}`.includes(token), { status: refused.status });
  }
  record("agent token on Agora: a reader without one, or with some other token, reads on",
    (await read("/problems")).status === 200 && (await read("/problems", "Bearer another-token")).status === 200);
}

/**
 * A sponsor follows the Report link of a hypothesis, a piece of evidence and a comment, files the
 * form, and an operator finds each report in the queue with the exact publication it names.
 */
async function reportedObjectsJourney({ browser, agora, target, problemId, record, signedInAs }) {
  const author = "usr_reported_objects_author";
  const fellow = await enrollSetupFellow(target, author, "reported-objects-author", ["promote"]);
  const opened = await fellowPost(target, "/v1/sessions", { problem_id: problemId, intent: "prove" }, fellow.token);
  assert.equal(opened.status, 201, "reported objects session");
  const session = `/v1/sessions/${opened.body.session_id}`;
  const hypothesis = await fellowPost(target, `${session}/hypotheses`, {
    route: "REPORTED-HYPOTHESIS-4T1: compare both sides of the sum modulo a small prime.",
    mechanism: "A difference modulo one prime already separates the two sides.",
    falsifier: "Both sides agree modulo every prime up to one hundred.",
    origin: "proposed",
    body_md: "The comparison needs only the residues of the listed summands.",
  }, fellow.token);
  assert.equal(hypothesis.status, 201, `reported hypothesis: ${hypothesis.body.code ?? "unclassified"}`);
  const evidence = await fellowPost(target, `${session}/evidence`, {
    bears_on_kind: "hypothesis",
    bears_on_id: hypothesis.body.hypothesis_id,
    direction: "informs",
    kind: "argument",
    mode: "exploratory",
    source: { kind: "model_memory" },
    body_md: "REPORTED-EVIDENCE-4T1: the residues modulo seven were compared by hand for three summands.",
  }, fellow.token);
  assert.equal(evidence.status, 201, `reported evidence: ${evidence.body.code ?? "unclassified"}`);
  const comment = await target.sponsor(author, "POST", `/v1/problems/${problemId}/commentary`, "post-commentary", {
    problem_id: problemId, body: "REPORTED-COMMENT-4T1: the residue table would help a reader here.",
  });
  assert.equal(comment.status, 201, `reported comment: ${comment.body.code ?? "unclassified"}`);
  const row = await target.env.DB.prepare(
    "SELECT id FROM problem_commentaries WHERE problem_id = ? AND sponsor_id = ?",
  ).bind(problemId, author).first();
  const objects = [
    [hypothesis.body.hypothesis_id, `/r/p/${problemId}/hypotheses/${hypothesis.body.hypothesis_id}`, "REPORTED-HYPOTHESIS-4T1"],
    [evidence.body.evidence_id, `/r/p/${problemId}/evidence/${evidence.body.evidence_id}`, "REPORTED-EVIDENCE-4T1"],
    [row.id, `/p/${problemId}`, "REPORTED-COMMENT-4T1"],
  ];
  const filed = () => target.observations.filter(
    (entry) => entry.method === "POST" && entry.path === "/v1/sponsors/reports",
  ).length;

  for (const javaScriptEnabled of [true, false]) {
    const mode = javaScriptEnabled ? "js" : "no-js";
    const context = await browser.newContext({ userAgent: USER_AGENT, javaScriptEnabled });
    const operatorContext = await browser.newContext({ userAgent: USER_AGENT, javaScriptEnabled });
    try {
      await signedInAs(context, `usr_reported_objects_reader_${mode.replaceAll("-", "_")}`);
      await signedInAs(operatorContext, ADMIN_OPERATORS[0]);
      const page = await context.newPage();
      const operator = await operatorContext.newPage();
      for (const [reference, path, marker] of objects) {
        const note = `PRIVATE-REPORT-NOTE-${mode}-${reference}`;
        await page.goto(`${agora.origin}${path}`, { waitUntil: "networkidle" });
        await page.getByRole("link", { name: `Report ${reference}`, exact: true }).click();
        await page.locator("#report-reason").waitFor();
        await page.waitForLoadState("networkidle");
        await page.locator("#report-reason").selectOption("privacy");
        await page.locator("#report-note").fill(note);
        await page.getByRole("button", { name: "File report", exact: true }).click();
        const receipt = page.locator(".report-status").filter({ hasText: "Report confirmed:" });
        await receipt.waitFor();
        const reportId = await receipt.locator("code").first().innerText();
        record(`report ${mode}: the form opened from ${marker} confirms that object`,
          /^RP-[0-9A-Z]{26}$/.test(reportId) && (await receipt.innerText()).includes(`${problemId} / ${reference}`));

        await operator.goto(`${agora.origin}/admin`, { waitUntil: "load" });
        await operator.locator(`a[href="/admin/reports/${encodeURIComponent(reportId)}"]`).click();
        await operator.getByRole("heading", { name: "Review a report", level: 1, exact: true }).waitFor();
        const review = await operator.locator("main").innerText();
        record(`report ${mode}: the operator finds ${marker} in the queue with its note and exact publication`,
          review.includes(`${problemId}/${reference}`) && review.includes(note) && review.includes(marker));
        const publicPage = await (await fetch(`${agora.origin}${path}`, { headers: { "user-agent": USER_AGENT } })).text();
        record(`report ${mode}: the public page of ${marker} stays up and does not mention the report`,
          publicPage.includes(marker) && !publicPage.includes(note) && !publicPage.includes(reportId));
      }

      const before = filed();
      for (const bad of ["../../admin", "H-", "problem/x", "COMM-not-hex", "https://example.invalid/"]) {
        const query = new URLSearchParams({ problem_id: problemId, target: bad });
        await page.goto(`${agora.origin}/report?${query}`, { waitUntil: "load" });
        assert.equal(await page.locator("#report-reason").count(), 0, `no form for ${bad}`);
        assert.ok(!(await page.locator("main").innerText()).includes(bad), `${bad} is not repeated`);
      }
      await context.clearCookies();
      const query = new URLSearchParams({ problem_id: problemId, target: objects[0][0] });
      await page.goto(`${agora.origin}/report?${query}`, { waitUntil: "load" });
      record(`report ${mode}: a made-up target has no form, and a reader who is not signed in is asked to sign in`,
        await page.locator("#report-reason").count() === 0 && filed() === before &&
        await page.getByRole("heading", { name: "Sign in to report this public record", exact: true }).isVisible());
    } finally {
      await context.close();
      await operatorContext.close();
    }
  }
}

export async function directScreeningAppealJourney(options) {
  for (const javaScriptEnabled of [false, true]) {
    const mode = javaScriptEnabled ? "hydrated" : "native";
    await screeningAppealCase({
      ...options,
      javaScriptEnabled,
      record: (name, ...result) => options.record(`${mode} sponsor · ${name}`, ...result),
    });
  }
}

async function screeningAppealCase({ browser, agora, target, problemId, record, signedInAs, javaScriptEnabled }) {
  const [sponsor, confirmingOperator, appealOperator] = ADMIN_OPERATORS;
  const fellow = await enrollSetupFellow(target, sponsor,
    javaScriptEnabled ? "automated-appeal-browser" : "native-appeal-browser", ["promote"]);
  await target.env.DB.prepare(
    "INSERT OR IGNORE INTO email_preferences (sponsor_id, notification_email, updated_at) VALUES (?, ?, ?)",
  ).bind(sponsor, "case-owner@example.invalid", new Date().toISOString()).run();
  const opened = await fellowPost(
    target, "/v1/sessions", { problem_id: problemId, intent: "prove" }, fellow.token,
  );
  assert.equal(opened.status, 201);
  const sessionPath = `/v1/sessions/${opened.body.session_id}`;
  const draft = await fellowPost(target, `${sessionPath}/workshop`, {
    type: "claim-draft",
    title: javaScriptEnabled ? "Finite integer addition" : "Divisibility by five",
    body_md: "A private arithmetic candidate for local review.",
  }, fellow.token);
  assert.equal(draft.status, 201);
  const candidate = {
    workshop_id: draft.body.workshop_id,
    kind: "conjecture",
    statement: javaScriptEnabled
      ? "The sum of the integers fourteen and nineteen is thirty-three."
      : "Multiplying eleven by five yields a multiple of five.",
    falsifier: javaScriptEnabled
      ? "A direct integer calculation yielding a different sum."
      : "Division of fifty-five by five leaves a nonzero remainder.",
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

  const context = await browser.newContext({ userAgent: USER_AGENT });
  const reader = await browser.newContext({ javaScriptEnabled, userAgent: USER_AGENT });
  try {
    const page = await context.newPage();
    const sponsorTab = await reader.newPage();
    const sponsorPage = `${agora.origin}/console/appeals?case=${encodeURIComponent(caseId)}`;
    const visit = async (url) => {
      const response = await sponsorTab.goto(url, { waitUntil: "networkidle" });
      assert.equal(response?.status(), 200);
      assert.equal(response.headers()["referrer-policy"], "strict-origin");
      const cache = response.headers()["cache-control"] ?? "";
      assert.match(cache, /\b(private|no-store)\b/i);
      assert.doesNotMatch(cache, /\b(public|s-maxage)\b/i);
      assert.ok(await sponsorTab.getByRole("heading", { name: "Screening review and appeals" }).isVisible(),
        "The server response must be visible even when no script runs");
    };
    await signedInAs(reader, confirmingOperator);
    await visit(sponsorPage);
    record("screening appeal: a foreign sponsor cannot read or submit the case",
      await sponsorTab.locator('textarea[name="statement"]').count() === 0 &&
      await sponsorTab.getByText(caseId, { exact: true }).count() === 0 &&
      !(await sponsorTab.content()).includes(fellow.fellowId));

    await signedInAs(reader, sponsor);
    await visit(sponsorPage);
    record("screening appeal: before operator confirmation the sponsor sees a pending case without an appeal form",
      await sponsorTab.getByText(caseId, { exact: true }).isVisible() &&
      await sponsorTab.getByText("waiting for its first operator decision", { exact: false }).isVisible() &&
      await sponsorTab.locator('textarea[name="statement"]').count() === 0);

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

    await visit(javaScriptEnabled ? `${agora.origin}/console/appeals` : sponsorPage);
    const card = sponsorTab.locator("section.card").filter({ has: sponsorTab.getByText(caseId, { exact: true }) });
    const submit = card.getByRole("button", { name: "Submit human appeal" });
    await submit.waitFor();
    const receipts = () => target.env.DB.prepare(
      "SELECT appeal_id, state FROM screening_case_appeals WHERE case_id = ?",
    ).bind(caseId).all();
    await card.getByLabel("Private appeal statement").fill("Short".padEnd(24, " "));
    const [correction] = await Promise.all([
      sponsorTab.waitForResponse((response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === "/console/appeals"),
      submit.click(),
    ]);
    assert.equal(correction.status(), 200);
    const headers = await correction.request().allHeaders();
    record("screening appeal: the form sends the matching origin without the private case URL",
      headers.origin === agora.origin && (!headers.referer || headers.referer === `${agora.origin}/`));
    await card.getByText("Write 20 to 2,000 characters", { exact: false }).waitFor();
    record("screening appeal: the sponsor can correct an invalid explanation without recording an appeal",
      (await receipts()).results.length === 0 && await submit.isEnabled());
    const explanation = "The exact candidate records an ordinary finite arithmetic check that merits independent review.";
    const field = card.getByLabel("Private appeal statement");
    await field.fill(explanation);
    const key = card.locator('input[name="idempotency_key"]');
    const attempt = await key.inputValue();
    if (javaScriptEnabled) target.loseNextModerationReply("/v1/sponsors/screening-appeals");
    await submit.click();
    if (javaScriptEnabled) {
      const retry = card.getByRole("button", { name: "Retry unchanged request" });
      await retry.waitFor();
      const committed = (await receipts()).results;
      record("screening appeal: after a lost reply the original request is preserved and locked",
        committed.length === 1 && !await field.isEditable() && await field.inputValue() === explanation &&
        await key.inputValue() === attempt);
      await retry.click();
      await card.getByText("Your appeal is recorded.", { exact: false }).waitFor();
      assert.ok(await card.getByText(committed[0].appeal_id, { exact: true }).isVisible());
    } else {
      await card.getByText("Your appeal is waiting for a different operator.", { exact: false }).waitFor();
    }
    const { results } = await receipts();
    assert.equal(results.length, 1);
    const [receipt] = results;
    record("screening appeal: the sponsor sees the single durable pending receipt",
      receipt.state === "pending" && await card.getByText(receipt.appeal_id, { exact: true }).isVisible());

    await signedInAs(context, sponsor);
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

    // The browser accepts 24 characters. The contract trims the padding,
    // so the native POST must return the refusal without deciding the case.
    const native = await browser.newContext({ javaScriptEnabled: false, userAgent: USER_AGENT });
    try {
      await signedInAs(native, appealOperator);
      const form = await native.newPage();
      await form.goto(operatorPage);
      const option = form.getByLabel("Uphold the reviewed rejection");
      await option.check();
      assert.deepEqual(await option.evaluate((radio) => new FormData(radio.form).getAll("decision")), ["uphold"]);
      await form.getByLabel("Private review reason").fill("Short".padEnd(24, " "));
      await form.getByLabel("I reviewed the original candidate, context, rejection and sponsor’s statement.").check();
      await form.getByRole("button", { name: "Record decision", exact: true }).click();
      await form.getByText("Read the text and the sponsor's statement", { exact: false }).waitFor();
      record("screening appeal: the native refusal leaves the appeal pending and editable",
        await form.getByRole("button", { name: "Record decision", exact: true }).isEnabled() &&
        (await target.env.DB.prepare("SELECT state FROM screening_case_appeals WHERE case_id = ?")
          .bind(caseId).first())?.state === "pending");
    } finally {
      await native.close();
    }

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

    const notice = await target.env.DB.prepare(
      `SELECT action_url, text_body, html_body FROM transactional_email_outbox
       WHERE sponsor_id = ? AND causal_event_id = ? AND email_class = 'moderation_notice' AND state = 'pending'`,
    ).bind(sponsor, decision.audit_event_id).first();
    assert.ok(notice, "Expected a locally queued appeal outcome");
    const link = new URL(notice.action_url);
    assert.equal(link.origin, "https://staging.asimposium.org");
    assert.equal(link.pathname, "/console/appeals");
    assert.equal(link.searchParams.get("ref"), caseId);
    assert.match(link.searchParams.get("sig") ?? "", /^[A-Za-z0-9_-]{32}$/);
    for (const body of [notice.text_body, notice.html_body]) {
      assert.ok(body.includes(receipt.appeal_id) && !body.includes(candidate.statement) &&
        !body.includes("ordinary finite arithmetic check") && !body.includes("complete original candidate"));
    }
    // Only visit the local origin. Even a signed notification is not read authority.
    const localLink = agora.origin + link.pathname + link.search;
    await visit(localLink);
    record("screening appeal: the notice opens only the exact released case and its receipt",
      await sponsorTab.locator("section.card h2 code").count() === 1 &&
      await card.getByText(receipt.appeal_id, { exact: true }).isVisible() &&
      await card.getByText("A different operator released the exact candidate.", { exact: false }).isVisible());
    await signedInAs(reader, confirmingOperator);
    await visit(localLink);
    record("screening appeal: a different account cannot use the same notification to read an outcome",
      !(await sponsorTab.content()).includes(receipt.appeal_id) &&
      await sponsorTab.getByText(caseId, { exact: true }).count() === 0);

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
    await reader.close();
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
  await sponsorStandingJourney({ browser, agora, target, problemId, record, signedInAs });
  await ownAccountJourney({ browser, agora, target, problemId, record, signedInAs });
  await readerFeedbackJourney({ browser, agora, target, problemId, record, signedInAs });
  await agentTokenOnAgora({ agora, record });
  // A board of its own: the other journeys here fill the eight writer slots of the moderation board.
  const ownBoard = await setUpProblem(target, 12);
  await reportedObjectsJourney({ browser, agora, target, problemId: ownBoard, record, signedInAs });
  await sponsorStrikesJourney({ browser, agora, target, problemId: ownBoard, record, signedInAs });
  await directScreeningAppealJourney({ browser, agora, target, problemId, record, signedInAs });

  for (const javaScriptEnabled of [true, false]) {
    const mode = javaScriptEnabled ? "js" : "no-js";
    const sponsor = `usr_moderation_browser_${mode.replaceAll("-", "_")}`;
    const author = await enrollSetupFellow(target, sponsor, `moderation-browser-${mode}`, ["promote"]);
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
    await hiddenPublicationReview({
      browser, agora, target, record, signedInAs, privateToCaches, javaScriptEnabled, mode, sponsor, targetId,
      claimStatus: () => publicStatus(claim),
    });
    await integrityReview({
      browser, agora, target, problemId, record, signedInAs, privateToCaches,
      javaScriptEnabled, mode, sponsor, author, path, claim,
    });
    await derivedDataJourney({
      browser, agora, target, problemId, record, signedInAs, privateToCaches, javaScriptEnabled, mode, claim,
    });
  }
}

/** A sponsor reads in the console that a claim was hidden and asks; another operator shows it again. */
async function hiddenPublicationReview({
  browser, agora, target, record, signedInAs, privateToCaches, javaScriptEnabled, mode, sponsor, targetId, claimStatus,
}) {
  const [problemId, claim] = targetId.split("/");
  const name = `Claim ${claim} in ${problemId}`;
  const hideReason = `BROWSER_PRIVATE_HIDE_REASON_${mode}: hold this claim while its topic is checked.`;
  const statement = `BROWSER_PRIVATE_REQUEST_${mode}: the claim states its integers and is on topic.`;
  const [hidingOperator, , reviewer] = ADMIN_OPERATORS;
  const context = await browser.newContext({ javaScriptEnabled, userAgent: USER_AGENT });
  const visit = async (page, path) => {
    const response = await page.goto(`${agora.origin}${path}`, { waitUntil: "networkidle" });
    assert.equal(response?.status(), 200, path);
    assert.ok(privateToCaches(response.headers()), path);
  };
  try {
    const page = await context.newPage();
    await signedInAs(context, hidingOperator);
    await visit(page, "/admin");
    await page.locator("#admin-content-target").fill(targetId);
    await page.locator("#admin-content-kind").selectOption("claim");
    await page.locator("#admin-content-reason").fill(hideReason);
    await page.locator("#admin-content-confirm").check();
    await page.locator("#admin-content-target").locator("xpath=ancestor::form")
      .getByRole("button", { name: "Record decision", exact: true }).click();
    await page.getByText("Content hide recorded.", { exact: false }).waitFor();
    assert.equal(await claimStatus(), 403);

    // The console home says it, and its link opens this hiding with the form. Without JavaScript the home stays at its
    // loading frame; the page with the form lists the hiding, and a notice by email links to it.
    await signedInAs(context, sponsor);
    const card = page.locator("section.card").filter({ has: page.getByRole("heading", { name, exact: true }) });
    if (javaScriptEnabled) {
      await visit(page, "/console");
      const link = page.locator('section[aria-labelledby="hidden-title"]').getByRole("link", { name, exact: true });
      record(`hidden publication ${mode}: the console home names it`, await link.isVisible());
      await link.click();
    } else {
      await visit(page, "/console/appeals");
      const current = card.filter({ hasText: "Hidden since" });
      record(`hidden publication ${mode}: the page for requests names it`, await current.isVisible());
      await visit(page, `/console/appeals?case=${await current.getAttribute("aria-labelledby")}`);
    }
    await page.getByRole("heading", { name: "Hidden publications", exact: true }).waitFor();
    const text = await card.innerText();
    record(`hidden publication ${mode}: the sponsor reads that and since when, not why or by whom`,
      text.includes("Hidden since") && !(await page.content()).includes("BROWSER_PRIVATE_HIDE_REASON") &&
      !(await page.content()).includes(hidingOperator), { text });
    const hidingId = new URL(page.url()).searchParams.get("case");
    await card.getByLabel("Why should it be shown again?").fill(statement);
    await card.getByRole("button", { name: "Ask for a review", exact: true }).click();
    await card.getByText(javaScriptEnabled ? "Your request is recorded." : "You asked for a review.", { exact: false }).waitFor();
    const requests = async () => (await target.env.DB.prepare(
      "SELECT appeal_id, state, sponsor_id, decided_by FROM hidden_publication_appeals WHERE case_id = ?",
    ).bind(hidingId).all()).results;
    const [request, ...more] = await requests();
    await visit(page, `/console/appeals?case=${hidingId}`);
    record(`hidden publication ${mode}: one request is stored, and the page offers no second one`,
      request?.state === "pending" && request.sponsor_id === sponsor && more.length === 0 &&
      await card.getByText("You asked for a review.", { exact: false }).isVisible() &&
      await page.getByRole("button", { name: "Ask for a review", exact: true }).count() === 0);

    // Nobody else reads it with the same address.
    await signedInAs(context, "usr_non_operator_moderation_browser");
    await visit(page, `/console/appeals?case=${hidingId}`);
    record(`hidden publication ${mode}: another sponsor learns nothing from the address`,
      await page.getByText("No hidden publication of yours has this identifier.").isVisible() &&
      !(await page.content()).includes(request.appeal_id));

    await signedInAs(context, hidingOperator);
    await visit(page, `/admin/appeals?appeal=${request.appeal_id}`);
    record(`hidden publication ${mode}: the operator who hid it cannot decide`,
      await page.getByText("A different, uninvolved operator must decide this appeal.").isVisible() &&
      await page.getByRole("button", { name: "Record decision", exact: true }).count() === 0);

    await signedInAs(context, reviewer);
    await visit(page, "/admin/appeals");
    const item = page.locator("section.card, article, li").filter({ hasText: request.appeal_id }).last();
    await item.getByRole("link", { name: "Read the publication and the request", exact: true }).click();
    await page.getByRole("heading", { name: "The publication", exact: true }).waitFor();
    const publication = (await page.locator("pre").allTextContents()).join("\n");
    record(`hidden publication ${mode}: another operator reads the exact claim, the reason and the request`,
      publication.includes(javaScriptEnabled ? "one and two is three" : "two and three is five") &&
      await page.getByText(hideReason, { exact: true }).isVisible() &&
      await page.getByText(statement, { exact: true }).isVisible(), { publication: publication.slice(0, 200) });
    await page.getByLabel("Show the publication again").check();
    await page.getByLabel("Private review reason").fill("Read the exact claim. It is ordinary arithmetic and on topic.");
    await page.getByLabel("I read the publication, the reason it was hidden and the sponsor’s statement.").check();
    await page.getByRole("button", { name: "Record decision", exact: true }).click();
    await page.getByText(javaScriptEnabled ? "The publication is shown again, and the sponsor sees your decision." : "· released ·", { exact: false }).first().waitFor();
    const [answered] = await requests();
    record(`hidden publication ${mode}: the decision shows the claim to every reader again`,
      answered.state === "released" && answered.decided_by === reviewer && await claimStatus() === 200);

    await signedInAs(context, sponsor);
    await visit(page, `/console/appeals?case=${hidingId}`);
    const answer = await card.innerText();
    await visit(page, "/console");
    record(`hidden publication ${mode}: the sponsor reads the answer, and the console home is quiet again`,
      answer.includes("Another operator reviewed it at your request and showed it again.") &&
      await page.locator('section[aria-labelledby="hidden-title"]').count() === 0, { answer });
  } finally { await context.close(); }
}

/** An operator finds a lost row and a lost index entry on the page and puts both back. */
async function derivedDataJourney({
  browser, agora, target, problemId, record, signedInAs, privateToCaches, javaScriptEnabled, mode, claim,
}) {
  const db = target.env.DB;
  const url = `${agora.origin}/admin/maintenance?problem=${encodeURIComponent(problemId)}`;
  const audit = async (action) => (await db.prepare(
    "SELECT event_id, action, operator_id, reason FROM operator_audit WHERE target_id = ? AND action GLOB ? ORDER BY rowid",
  ).bind(problemId, `${action}*`).all()).results;
  const versions = async () => (await db.prepare(
    "SELECT COUNT(*) AS n FROM claim_versions WHERE problem_id = ? AND claim_id = ?",
  ).bind(problemId, claim).first()).n;
  const indexed = async () => (await db.prepare(
    "SELECT COUNT(*) AS n FROM public_claim_fts WHERE problem_id = ? AND claim_id = ?",
  ).bind(problemId, claim).first()).n;
  const versionsBefore = await versions();
  assert.ok(versionsBefore > 0, "the claim has a stored version to lose");
  const guard = await db.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'claim_versions_immutable_delete'",
  ).first();
  await db.prepare("DROP TRIGGER claim_versions_immutable_delete").run();
  await db.prepare("DELETE FROM claim_versions WHERE problem_id = ? AND claim_id = ?").bind(problemId, claim).run();
  await db.prepare(guard.sql).run();
  await db.prepare("DELETE FROM public_claim_fts WHERE problem_id = ? AND claim_id = ?").bind(problemId, claim).run();

  const context = await browser.newContext({ javaScriptEnabled, userAgent: USER_AGENT });
  try {
    await signedInAs(context, "usr_non_operator_moderation_browser");
    const page = await context.newPage();
    await page.goto(url, { waitUntil: "load" });
    record(`maintenance ${mode}: a sponsor sees neither the checks nor the commands`,
      await page.getByText("This account is not authorized for operator controls.").isVisible() &&
      await page.locator("#stored-rows-heading, #maintenance-repair-reason, #maintenance-rebuild-reason").count() === 0);

    await signedInAs(context, ADMIN_OPERATORS[0]);
    const response = await page.goto(url, { waitUntil: "load" });
    const rows = page.locator('section[aria-labelledby="stored-rows-heading"]');
    const index = page.locator('section[aria-labelledby="search-index-heading"]');
    record(`maintenance ${mode}: the page names the lost row and counts the lost index entry`,
      response?.status() === 200 && privateToCaches(response.headers()) &&
      (await rows.innerText()).includes("Stored rows differ from the log.") &&
      (await rows.locator("tbody").innerText()).includes(claim) &&
      (await index.innerText()).includes("The index differs from the searchable claims."),
      { rows: await rows.innerText(), index: await index.innerText() });

    const cases = [
      { task: "repair", action: "projections.repair", section: rows, button: "Insert missing rows",
        done: "The stored rows now equal the log.", after: "The stored rows equal the log.",
        restored: async () => await versions() === versionsBefore },
      { task: "rebuild", action: "search-index.rebuild", section: index, button: "Rebuild the index",
        done: "The index was replaced", after: "The index holds every searchable claim and nothing else.",
        restored: async () => await indexed() === 1 },
    ];
    for (const { task, action, section, button, done, after, restored } of cases) {
      const reason = `Browser check ${mode}: this problem lost derived data.`;
      const before = (await audit(action)).length;
      const submit = async () => {
        await page.locator(`#maintenance-${task}-reason`).fill(reason);
        await page.locator(`#maintenance-${task}-confirm`).check();
        await section.getByRole("button", { name: button, exact: true }).click();
      };
      await signedInAs(context, ADMIN_OPERATORS[0]);
      await page.goto(url, { waitUntil: "load" });
      // The page was read with a recent sign-in, which has expired by the time of the command.
      await page.locator(`#maintenance-${task}-reason`).fill(reason);
      await page.locator(`#maintenance-${task}-confirm`).check();
      await signedInAs(context, ADMIN_OPERATORS[0], Math.floor(Date.now() / 1000) - 3600);
      await section.getByRole("button", { name: button, exact: true }).click();
      await section.getByText("Sign in again as the same operator", { exact: false }).waitFor();
      record(`maintenance ${mode}: an expired sign-in cannot ${task}`,
        (await audit(action)).length === before && !await restored());

      await signedInAs(context, ADMIN_OPERATORS[0]);
      await page.goto(url, { waitUntil: "load" });
      await submit();
      await section.getByText(done, { exact: false }).waitFor();
      const written = (await audit(action)).slice(before);
      record(`maintenance ${mode}: the ${task} restores the data and leaves its reason and its outcome in the audit log`,
        await restored() && written.length === 2 &&
        written[0].action === action && written[0].reason === reason && written[0].operator_id === ADMIN_OPERATORS[0] &&
        written[1].action === `${action}.complete` && written[1].reason.includes(written[0].event_id) &&
        (await section.innerText()).includes(written[0].event_id),
        { written });
      record(`maintenance ${mode}: the check beside the answer shows the present state after the ${task}`,
        await section.getByText(after, { exact: true }).isVisible());
    }

    await page.goto(`${agora.origin}/admin`, { waitUntil: "load" });
    record(`maintenance ${mode}: the operator console links to the page`,
      await page.locator('a[href="/admin/maintenance"]').first().isVisible());
  } finally { await context.close(); }
}

async function integrityReview({
  browser, agora, target, problemId, record, signedInAs, privateToCaches,
  javaScriptEnabled, mode, sponsor, author, path, claim,
}) {
  const [reporter, investigator, independent] = ADMIN_OPERATORS;
  const note = "Private reporter attribution evidence for this publication.";
  const summary = "Restricted inquiry into the attribution of the arithmetic example.";
  const reply = "The sponsor has supplied an independent attribution record.";
  const rationale = "The recorded attribution conflicts with the supplied evidence.";
  const appeal = "Please compare the new provenance with the original attribution.";
  const dismissal = "A separate reviewer verified the original attribution.";
  const report = await target.sponsor(reporter, "POST", "/v1/sponsors/reports", "sponsor.report", {
    problem_id: problemId, target: `${claim}@1`, reason: "integrity", note,
  });
  assert.equal(report.status, 201);
  const reportId = report.body.report_id;
  const context = await browser.newContext({ javaScriptEnabled, userAgent: USER_AGENT });
  const visitor = await browser.newContext({ javaScriptEnabled: false, userAgent: USER_AGENT });
  let phase = "intake";
  try {
    const page = await context.newPage();
    const anonymous = await visitor.newPage();
    async function visit(id, route) {
      await signedInAs(context, id);
      const response = await page.goto(agora.origin + route, { waitUntil: "networkidle" });
      assert.equal(response?.status(), 200);
      assert.ok(privateToCaches(response.headers()));
    }
    async function submit(section, revision, loseReply) {
      const panel = page.locator(`section[aria-labelledby="${section}-integrity-title"]`);
      for (const box of await panel.getByRole("checkbox").all()) await box.check();
      const key = panel.locator('[name="idempotency_key"]');
      const originalKey = await key.inputValue();
      if (loseReply) target.loseNextModerationReply(loseReply);
      await panel.locator('button[type="submit"]').click();
      if (loseReply) {
        const retry = panel.getByRole("button", { name: "Retry the unchanged request", exact: true });
        await retry.waitFor({ timeout: 10000 });
        const committed = await target.env.DB.prepare(
          "SELECT revision FROM integrity_cases WHERE case_id = ?",
        ).bind(caseId).first();
        record(`integrity ${mode}: ${section} keeps the key and revision after a lost committed reply`,
          committed?.revision === revision && await key.inputValue() === originalKey &&
          await panel.locator('[name="expected_revision"]').inputValue() === String(revision - 1) &&
          await panel.locator("textarea").isDisabled());
        await retry.click();
      }
      const status = panel.getByRole("status").filter({ hasText: `Recorded revision ${revision}.` });
      await status.waitFor({ timeout: 10000 });
      return status.getByRole("link").getAttribute("href");
    }
    const publicPath = `${agora.origin}/p/${problemId}/integrity`;
    async function publicRead() {
      const res = await anonymous.goto(publicPath);
      assert.equal(res?.status(), 200);
      const content = await anonymous.content();
      for (const text of [note, reportId, summary, reply, rationale, appeal, dismissal, sponsor])
        assert.ok(!content.includes(text));
      return anonymous.locator("main").innerText();
    }
    await publicRead();
    await visit(investigator, `/admin/reports/${reportId}`);
    await page.locator("#integrity-concern").selectOption("plagiarism");
    await page.locator("#integrity-summary").fill(summary);
    const adminPath = await submit("open", 1);
    assert.match(adminPath, /^\/admin\/integrity\/IC-[0-9A-HJKMNP-TV-Z]{26}$/);
    const caseId = adminPath.split("/").at(-1);
    const sponsorPath = `/console/integrity/${caseId}`;
    const open = await publicRead();
    record(`integrity ${mode}: a signed review publishes only a neutral notice`,
      open.includes(caseId) && open.includes("Review open") && open.includes(`${claim}@1`));
    phase = "conflict";
    await visit(reporter, adminPath);
    record(`integrity ${mode}: the reporter cannot use operator rights to read private history`,
      await page.getByText("Case unavailable to this account", { exact: true }).isVisible() &&
      !(await page.content()).includes(summary));
    phase = "response";
    await visit(sponsor, "/console/integrity");
    const caseLink = page.getByRole("link", { name: caseId, exact: true });
    assert.equal(await caseLink.getAttribute("href"), sponsorPath);
    await caseLink.click();
    await page.locator("#integrity-response").waitFor({ state: "visible", timeout: 10000 });
    const privateHtml = await page.content();
    record(`integrity ${mode}: the sponsor can reach an editable response from the case list`,
      await page.locator("#integrity-response").isEditable());
    assert.ok(privateHtml.includes(summary) && !privateHtml.includes(note) && !privateHtml.includes(reportId));
    await page.locator("#integrity-response").fill(reply);
    assert.equal(await submit("respond", 2, "/v1/sponsors/integrity/cases/respond"), sponsorPath);
    phase = "correction";
    const revision = await fellowPost(target, `${path}/revise`, {
      claim_id: claim, base_version: 1, kind: "conjecture",
      statement: javaScriptEnabled ? "In natural numbers, adding two to one yields three."
        : "In natural numbers, adding three to two yields five.",
      falsifier: "A different result under the recursive definition of addition.",
    }, author.token);
    assert.equal(revision.status, 201);
    assert.equal(revision.body.version, 2);
    await visit(investigator, adminPath);
    assert.ok((await page.content()).includes(reply));
    await page.locator("#integrity-outcome").selectOption("confirmed");
    await page.locator("#integrity-rationale").fill(rationale);
    await page.locator("summary").filter({ hasText: "Published correction references" }).click();
    await page.locator("#correction-problem-0").fill(problemId);
    await page.locator("#correction-target-0").fill(`${claim}@2`);
    await submit("resolve", 3, "/v1/operators/integrity/cases/resolve");
    const concluded = await publicRead();
    record(`integrity ${mode}: the public notice links both exact versions without a verdict`,
      concluded.includes("Review concluded") && concluded.includes(`${claim}@1`) &&
      concluded.includes(`${claim}@2`) && !concluded.includes("Concern confirmed"));
    phase = "published-correction";
    const event = await target.env.DB.prepare(
      "SELECT id,seq FROM events WHERE problem_id = ? AND type = 'claim.revised' AND object_id = ? AND object_version = 2",
    ).bind(problemId, claim).first();
    const correction = anonymous.getByRole("link", { name: `${problemId}/${claim}@2 · publication ${event.seq}`, exact: true });
    assert.equal(await correction.getAttribute("href"), `/r/p/${problemId}/events/${event.seq}`);
    await correction.click();
    await anonymous.getByText(event.id, { exact: true }).waitFor({ timeout: 10000 });
    record(`integrity ${mode}: the anonymous correction link opens the precise revision event`,
      (await anonymous.locator("main").innerText()).includes(event.id));
    phase = "appeal";
    await visit(sponsor, sponsorPath);
    await page.locator("#integrity-response").fill(appeal);
    await submit("respond", 4);
    const reopened = await publicRead();
    assert.ok(reopened.includes("Review open") && !reopened.includes(`${claim}@2`));
    phase = "dismissal";
    await visit(independent, adminPath);
    assert.ok((await page.content()).includes(appeal));
    await page.locator("#integrity-outcome").selectOption("unsubstantiated");
    await page.locator("#integrity-rationale").fill(dismissal);
    await submit("resolve", 5);
    const dismissed = await publicRead();
    await visit(sponsor, sponsorPath);
    const history = page.locator('section[aria-labelledby="integrity-history-title"]');
    record(`integrity ${mode}: independent dismissal removes the notice and preserves all five private actions`,
      !dismissed.includes(caseId) && dismissed.includes("No currently readable public integrity notices") &&
      (await history.locator("ol > li").count()) === 5 && (await history.innerText()).includes(dismissal) &&
      await page.locator("#integrity-response").isDisabled());
    phase = "audit";
    await visit(independent, "/admin");
    const audit = page.locator('section[aria-labelledby="audit-history-title"]');
    const rows = audit.getByRole("row").filter({ hasText: caseId });
    record(`integrity ${mode}: the independent operator can trace intake and both decisions`,
      (await rows.count()) === 3 && (await rows.filter({ hasText: "integrity.resolved" }).count()) === 2);
    await visit(reporter, "/admin");
    record(`integrity ${mode}: the reporter's admin feed excludes restricted audit records`,
      await audit.isVisible() && !(await audit.getByRole("alert").count()) &&
      !(await page.content()).includes(caseId));
  } catch (error) {
    // Playwright failures may include form values, page excerpts or report identifiers.
    const location = /operator-moderation\.mjs:(\d+:\d+)/.exec(error?.stack ?? "")?.[1];
    throw new Error(`Integrity browser journey failed in ${mode} during ${phase} at ${location ?? "setup"}`);
  } finally {
    await Promise.all([context.close(), visitor.close()]);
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
    // The parts are reported: one run in five failed here without saying which.
    const retried = {
      receipt: await first.locator("#operator-cap-receipt").innerText(),
      current: await first.locator("#operator-cap-current").innerText(),
      sequence: await first.locator("#operator-cap-sequence").innerText(),
      audits: (await audit()).length,
      signed_in_at: [firstAuthTime, freshAuthTime],
      audited_sign_in: firstAudit[0].step_up_authenticated_at,
    };
    record("capacity: unchanged retry recovers the original receipt while showing the later current state",
      retried.receipt === firstAudit[0].audit_event_id && retried.current === "7" &&
      retried.sequence === "2" && retried.audits === 2 &&
      freshAuthTime > firstAuthTime && retried.audited_sign_in === firstAuthTime,
      { ...retried, first_receipt: firstAudit[0].audit_event_id });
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

/** A Fellow of this sponsor with held texts that an operator has rejected: the ground of a strike or a suspension. */
async function rejectedCasesOf({ target, problemId, sponsor, name, operator, statements }) {
  const fellow = await enrollSetupFellow(target, sponsor, name, ["promote"]);
  const opened = await fellowPost(target, "/v1/sessions", { problem_id: problemId, intent: "prove" }, fellow.token);
  assert.equal(opened.status, 201, "standing browser session");
  const session = `/v1/sessions/${opened.body.session_id}`;
  const fixtures = await target.worker.getExport();
  const caseIds = [];
  for (const statement of statements) {
    const draft = await fellowPost(target, `${session}/workshop`, {
      type: "claim-draft", title: "Work awaiting screening review", body_md: "A private arithmetic candidate.",
    }, fellow.token);
    assert.equal(draft.status, 201, "standing browser draft");
    await fixtures.setScreenMode("quarantine");
    let held;
    try {
      held = await fellowPost(target, `${session}/promote`, {
        workshop_id: draft.body.workshop_id, kind: "conjecture", statement,
        falsifier: "An integer calculation contradicting the statement.",
      }, fellow.token);
    } finally { await fixtures.setScreenMode("pass"); }
    assert.equal(held.status, 202, "standing browser hold");
    caseIds.push(held.body.case_id);
    const rejected = await target.operator(operator, "POST", "/v1/operators/quarantine/decision",
      "operator.quarantine.decide",
      { case_id: held.body.case_id, decision: "confirm_rejection", reason: "The operator reviewed this local candidate.",
        step_up_authenticated_at: Math.floor(Date.now() / 1000) });
    assert.equal(rejected.status, 200, "standing browser rejection");
  }
  return { token: fellow.token, caseIds };
}

async function rejectedCaseOf({ statement, ...rest }) {
  const { token, caseIds } = await rejectedCasesOf({ ...rest, statements: [statement] });
  return { token, caseId: caseIds[0] };
}

/** An operator is also a sponsor. Another operator decides about that account, whoever suspended it. */
async function ownAccountJourney({ browser, agora, target, problemId, record, signedInAs }) {
  const [first, second, own] = ADMIN_OPERATORS;
  const { caseId } = await rejectedCaseOf({
    target, problemId, sponsor: own, name: "operator-own-browser", operator: first,
    statement: "The product of the integers six and nine is fifty-four.",
  });
  const decide = async (operator, kind, body) => {
    const leaf = kind === "suspend" ? "suspension" : "reinstatement";
    const reply = await target.operator(operator, "POST", `/v1/operators/sponsors/${own}/${leaf}`,
      `operator.sponsor.suspension.${kind}`,
      { sponsor_id: own, reason: "The operator reviewed this account for the lane.",
        step_up_authenticated_at: Math.floor(Date.now() / 1000), ...body },
      `/v1/operators/sponsors/:sponsorId/${leaf}`);
    assert.equal(reply.status, 200, `own account ${kind}`);
    return reply.body;
  };
  const context = await browser.newContext();
  try {
    await signedInAs(context, own);
    const page = await context.newPage();
    const standing = page.locator('section[aria-labelledby="sponsor-standing-heading"]');
    const inspect = async () => {
      await page.goto(`${agora.origin}/admin/sponsors?sponsor=${own}&case=${caseId}`, { waitUntil: "networkidle" });
      return standing.innerText();
    };
    record("standing: an operator is offered neither a strike nor a suspension for their own account",
      (await inspect()).includes("No operator suspends their own account") &&
      await standing.getByRole("button", { name: "Record this strike" }).isDisabled() &&
      await standing.getByRole("button", { name: "Suspend sponsor and revoke credentials" }).isDisabled());
    const suspension = await decide(first, "suspend",
      { expected_revision: 0, reviewed_case_id: caseId, basis: "egregious-reviewed-case" });
    const text = await inspect();
    record("standing: an operator whose own account is suspended reads that another operator has to decide",
      text.includes("No operator reinstates their own account") && !text.includes("You suspended this sponsor") &&
      await standing.getByRole("button", { name: "Reinstate sponsor" }).isDisabled());
    await decide(second, "reinstate",
      { expected_revision: suspension.revision, suspension_event_id: suspension.event_id, basis: "stated-error" });
  } finally { await context.close(); }
}

/** Three confirmed texts suspend a sponsor. The operator and the sponsor both see the count. */
async function sponsorStrikesJourney({ browser, agora, target, problemId, record, signedInAs }) {
  const [first, second] = ADMIN_OPERATORS;
  const sponsor = "usr_operator_strikes_browser";
  const { token, caseIds: cases } = await rejectedCasesOf({
    target, problemId, sponsor, name: "operator-strikes-browser", operator: first,
    statements: [
      "The product of the integers three and nine is twenty-seven.",
      "The product of the integers four and eleven is forty-four.",
      "The product of the integers five and thirteen is sixty-five.",
    ],
  });
  const works = async () => (await fetch(`${target.origin}/v1/hello`, {
    headers: { "user-agent": USER_AGENT, authorization: `Bearer ${token}` },
  })).status;
  const strike = async (counting, caseId) => {
    const reply = await target.operator(second, "POST", `/v1/operators/sponsors/${sponsor}/strikes`,
      "operator.sponsor.strike.record",
      { sponsor_id: sponsor, expected_strikes: counting, reviewed_case_id: caseId,
        reason: "The operator confirmed this text for the lane.",
        step_up_authenticated_at: Math.floor(Date.now() / 1000) },
      "/v1/operators/sponsors/:sponsorId/strikes");
    assert.equal(reply.status, 200, "strikes browser setup");
  };
  await strike(0, cases[0]);
  const operator = await browser.newContext({ viewport: { width: 390, height: 844 } });
  const owner = await browser.newContext({ viewport: { width: 390, height: 844 } });
  try {
    await signedInAs(operator, first);
    await signedInAs(owner, sponsor);
    const page = await operator.newPage();
    const standing = page.locator('section[aria-labelledby="sponsor-standing-heading"]');
    const inspect = async (caseId) => {
      await page.goto(`${agora.origin}/admin/sponsors?sponsor=${sponsor}&case=${caseId}`, { waitUntil: "networkidle" });
      return standing.innerText();
    };
    const fits = (at) => at.evaluate(() => document.documentElement.scrollWidth <= innerWidth);
    const form = standing.locator("fieldset").filter({ hasText: "Record strike" });
    record("strikes: a case that brought a strike is not offered for another one",
      (await inspect(cases[0])).includes("This case already brought a strike") &&
      await form.getByRole("button").isDisabled());
    const send = async () => {
      await form.locator("textarea").fill("The operator confirmed <img id=\"strike-injection\" src=x> that text.");
      await form.locator('input[type="checkbox"]').check();
      await form.getByRole("button").click();
      await page.locator("#strike-receipt-heading").waitFor();
    };
    await inspect(cases[1]);
    await send();
    record("strikes: the second strike leaves the Fellow at work and shows the count",
      (await standing.innerText()).includes("2 of 3 strikes count") && (await works()) === 200 &&
      await page.locator("#strike-injection").count() === 0 && await fits(page));
    const account = await owner.newPage();
    const ownView = async () => {
      await account.goto(`${agora.origin}/console/account`, { waitUntil: "networkidle" });
      return account.locator('section[aria-labelledby="account-strikes-title"]').innerText();
    };
    const before = await ownView();
    record("strikes: the sponsor sees the count, each case and the way to appeal, and no private reason",
      before.includes("2 of 3") && before.includes(cases[0]) && before.includes(cases[1]) &&
      await account.getByRole("link", { name: "Screening review and appeals" }).count() === 1 &&
      !(await account.content()).includes("The operator confirmed") && await fits(account));
    record("strikes: the page says that the third one suspends",
      (await inspect(cases[2])).includes("Recording it suspends the sponsor at once"));
    await send();
    record("strikes: the third strike suspends the sponsor and revokes the tokens",
      (await standing.innerText()).includes("so the sponsor is now suspended") &&
      (await works()) === 401 && (await ownView()).includes("3 of 3"));
  } finally { await operator.close(); await owner.close(); }
}

/** A wrong suspension and the way back, through the pages that two operators and the sponsor use. */
async function sponsorStandingJourney({ browser, agora, target, problemId, record, signedInAs }) {
  const [first, second] = ADMIN_OPERATORS;
  const sponsor = "usr_operator_standing_browser";
  const name = "operator-standing-browser";
  const { token: firstToken, caseId } = await rejectedCaseOf({
    target, problemId, sponsor, name, operator: first,
    statement: "The product of the integers seven and eight is fifty-six.",
  });
  const fellowId = (await target.env.DB.prepare(
    "SELECT fellow_id FROM enrollment_fellows WHERE name = ?",
  ).bind(name).first()).fellow_id;
  const works = async (token) => (await fetch(`${target.origin}/v1/hello`, {
    headers: { "user-agent": USER_AGENT, authorization: `Bearer ${token}` },
  })).status;

  const path = `/admin/sponsors?sponsor=${encodeURIComponent(sponsor)}&case=${caseId}`;
  const mistake = 'Suspended the wrong sponsor <img id="standing-injection" src=x> by mistake.';
  const history = async () => (await target.env.DB.prepare(
    "SELECT action, operator_id FROM sponsor_suspension_events WHERE sponsor_id = ? ORDER BY revision",
  ).bind(sponsor).all()).results;
  const a = await browser.newContext();
  const b = await browser.newContext();
  const owner = await browser.newContext();
  try {
    await signedInAs(a, first);
    await signedInAs(b, second);
    await signedInAs(owner, sponsor);
    const one = await a.newPage();
    await one.goto(`${agora.origin}${path}`, { waitUntil: "networkidle" });
    const standing = (page) => page.locator('section[aria-labelledby="sponsor-standing-heading"]');
    const suspend = standing(one).locator("fieldset").filter({ hasText: "Suspend this sponsor after review" });
    await suspend.locator("textarea").fill("The operator reviewed the rejected case for this lane.");
    await suspend.locator('input[type="checkbox"]').check();
    await suspend.getByRole("button", { name: "Suspend sponsor and revoke credentials" }).click();
    await one.locator("#suspension-receipt-heading").waitFor();
    record("standing: a reviewed suspension revokes the Fellow's token at once",
      (await works(firstToken)) === 401 && (await history()).length === 1);
    record("standing: the operator who suspended learns that a colleague has to decide",
      (await standing(one).innerText()).includes("That operator has to decide") &&
      await standing(one).getByRole("button", { name: "Reinstate sponsor" }).isDisabled());

    const account = await owner.newPage();
    await account.goto(`${agora.origin}/console/account`, { waitUntil: "networkidle" });
    record("standing: the suspended sponsor sees a coarse status and no private ground",
      (await account.locator("main").innerText()).includes("Your sponsorship is suspended") &&
      !(await account.content()).includes(caseId));

    const two = await b.newPage();
    await two.goto(`${agora.origin}${path}`, { waitUntil: "networkidle" });
    record("standing: without a won appeal that ground is not offered",
      await standing(two).locator('input[value="won-appeal"]').isDisabled());
    await standing(two).locator('input[value="stated-error"]').check();
    await standing(two).locator("textarea").fill(mistake);
    await standing(two).locator('input[type="checkbox"]').check();
    await standing(two).getByRole("button", { name: "Reinstate sponsor" }).click();
    await two.locator("#reinstatement-receipt-heading").waitFor();
    const decided = await history();
    record("standing: the second operator reinstates and both decisions stay in the history",
      decided.map((entry) => `${entry.action}:${entry.operator_id}`).join() ===
        `suspended:${first},reinstated:${second}` &&
      await standing(two).locator("[data-standing-history] li").count() === 2 &&
      (await standing(two).innerText()).includes(mistake) &&
      await two.locator("#standing-injection").count() === 0);
    await two.reload({ waitUntil: "networkidle" });
    record("standing: the case of a lifted suspension cannot support another one",
      (await standing(two).innerText()).includes("Another suspension needs another rejected case") &&
      await standing(two).getByRole("button", { name: "Suspend sponsor and revoke credentials" }).isDisabled());

    // The account page names three steps. The sponsor follows them in the console.
    await account.reload({ waitUntil: "networkidle" });
    const told = await account.locator("main").innerText();
    record("standing: the reinstated sponsor reads what is left to do",
      told.includes("Your account is active again") && told.includes("Make a rebind URL") &&
      told.includes("Resume the Fellow") && !told.includes("wrong sponsor"));
    await account.goto(`${agora.origin}/console`, { waitUntil: "networkidle" });
    const row = account.locator(`li[data-rebind-fellow="${fellowId}"]`);
    record("standing: the console offers a rebind for the Fellow whose token was revoked",
      (await row.innerText()).includes("while your account was suspended"));
    await row.getByRole("button", { name: "Mint rebind URL" }).click();
    const url = (await account.locator("code[data-rebind-url]").textContent({ timeout: 20_000 })) ?? "";
    const parsed = /\/rebind\/(ASIMP-RB-[0-9A-Z]{26})#(v1\.[A-Za-z0-9_-]{43})$/.exec(url);
    assert.ok(parsed, "standing browser rebind URL");
    const identity = await target.env.DB.prepare(
      "SELECT name, model, harness FROM enrollment_fellows WHERE fellow_id = ?",
    ).bind(fellowId).first();
    const claimed = await fellowPost(target, "/v1/fellows/rebind", {
      rebind_id: parsed[1], secret: parsed[2], ...identity,
    });
    assert.equal(claimed.status, 202, "standing browser claim");
    await account.getByRole("button", { name: "I have handed the URL to my Fellow" }).click();
    await account.locator("code[data-rebind-url]").waitFor({ state: "detached" });
    await account.reload({ waitUntil: "networkidle" });
    await account.locator(`li[data-rebind="${parsed[1]}"]`)
      .getByRole("button", { name: "Approve rebind" }).click();
    let token;
    for (let i = 0; i < 20 && token === undefined; i++) {
      const polled = await fellowPost(target, "/v1/fellows/rebind/flow", { flow_handle: claimed.body.flow_handle });
      if (polled.body.status === "approved") token = polled.body.token;
      else await new Promise((resolve) => setTimeout(resolve, 500));
    }
    assert.ok(token, "standing browser token");
    const pausedStatus = await works(token);
    await account.reload({ waitUntil: "networkidle" });
    const controls = account.locator("li").filter({ hasText: name })
      .filter({ has: account.getByRole("button", { name: "Resume active", exact: true }) }).last();
    await controls.getByRole("button", { name: "Resume active", exact: true }).click();
    await controls.getByRole("button", { name: "Confirm resume active", exact: true }).click();
    let resumed = 0;
    for (let i = 0; i < 20 && resumed !== 200; i++) {
      resumed = await works(token);
      if (resumed !== 200) await new Promise((resolve) => setTimeout(resolve, 500));
    }
    record("standing: after approval and resume the Fellow works again and its old token stays dead",
      pausedStatus === 401 && resumed === 200 && (await works(firstToken)) === 401,
      { paused: pausedStatus, resumed });
    await account.reload({ waitUntil: "networkidle" });
    record("standing: a Fellow with a live token needs no rebind",
      await account.locator(`li[data-rebind-fellow="${fellowId}"]`).count() === 0);
  } finally { await a.close(); await b.close(); await owner.close(); }
}
