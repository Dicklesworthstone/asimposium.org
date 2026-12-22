/**
 * W9.3c Scientific-Integrity Cases Real-Bindings E2E Lane (`asimposiumorg-bum`).
 *
 * Drives the REAL mounted Stoa Worker + migrated D1 + R2 (zero mocks):
 * - Enrolls author, independent reviewer, and independent reporter sponsors;
 *   publishes and sharpens a problem and promotes a public claim.
 * - Submits a live `POST /v1/reports` (`reason: "integrity"`) from an independent sponsor.
 * - Executes `D1IntegrityCaseStore` against genuine Workerd D1 (`env.DB`):
 *   1. Refuses ordinary-science intake (`honest-error`), proving zero D1 row created.
 *   2. Admits a typed misconduct allegation (`fabricated-citation`) tied to live `problem_id`,
 *      verifying neutral non-accusatory public notice (`disposition_mutated: false`) and
 *      restricted visibility (unrelated sponsor & conflicted operator refused; affected sponsor
 *      receives safe anchor only with `restricted_evidence_body: null` & `reporter_sponsor_id: null`).
 *   3. Races TWO concurrent independent operator `resolveCase` calls via `Promise.allSettled`
 *      against real D1, proving atomic CAS permits EXACTLY ONE winner and rejects the loser
 *      with `INTEGRITY_CASE_CONCURRENT_CONFLICT`.
 *   4. Exercises human-only appeal (Fellow bearer refused), conflicted appellate refusal,
 *      and independent appellate overturn -> verifies directly in D1 SQL that
 *      `restricted_evidence_body IS NULL`, `minimized = 1`, `visibility_action = 'restored'`,
 *      and `strike_handoff_json IS NULL`.
 *   5. Opens a second case, uses the real Fellow revision from the signed journey,
 *      links the real immutable `events` row via `linkScientificCorrection`, confirms with a
 *      separately reasoned strike handoff (`auto_suspended: false`), and verifies immutable
 *      `events` + `event_content` envelopes remain intact with zero OPS.2a secret/PII leakage.
 */

import assert from "node:assert/strict";
import { setTimeout as delay } from "node:timers/promises";
import { SearchResponseSchema } from "@asimposium/contracts";
import { PublicIntegrityNoticesResponseSchema } from "@asimposium/contracts/integrity-cases";
import {
  buildPublicIntegrityNotice,
  D1IntegrityCaseStore,
} from "../../src/moderation/integrity-cases.ts";
import { signedInNow } from "../support/operator-sign-in.ts";
import { LOCAL_OPERATOR_ID, runModerationJourney } from "./problem-lifecycle-real-bindings.mjs";

const ownerSponsor = "usr_int_real_owner";
const reviewerSponsor = "usr_int_real_reviewer";
const reporterSponsor = "usr_int_real_reporter";
const appellate = "usr_int_independent";

async function integrityJourney(
  { call, enroll, sponsorCall, operatorCall, env, worker, fixtures, origin, userAgent },
  phase,
) {
  phase("publication");
  const author = await enroll("icase-proposer", ownerSponsor);
  const reviewer = await enroll("icase-reviewer", reviewerSponsor);
  const reporter = await enroll("icase-reporter", reporterSponsor);

  const authorHello = await call("/v1/hello", undefined, author, 200);
  const authorFellowId = authorHello.fellow.fellow_id;

  const created = await call(
    "/v1/problems",
    {
      title: "W9.3c Integrity cases real D1 problem",
      statement: "For every prime p > 2, p is odd.",
      falsifier: "A prime p > 2 divisible by 2.",
      motivation: "Exercise W9.3c integrity cases alongside live D1 reports and events.",
      scope: "Elementary parity of odd primes.",
      out_of_scope: "Composite integers.",
      success_criteria: "Immutable event envelopes preserved across integrity review and links.",
      areas: ["number-theory"],
    },
    author,
    201,
    "int-real-propose",
  );
  const problemId = created.problem.id;

  await sponsorCall(
    ownerSponsor,
    "POST",
    `/v1/sponsors/problems/${problemId}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
    200,
    `/v1/sponsors/problems/${problemId}/lifecycle`,
    "int-real-publish",
  );

  const authorSess = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    author,
    201,
  );
  const reviewerSess = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    reviewer,
    201,
  );

  await call(
    `/v1/problems/${problemId}/statement-review`,
    {
      session_id: reviewerSess.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "Statement and falsifier are exact.",
    },
    reviewer,
    200,
  );

  const draft = await call(
    `/v1/sessions/${authorSess.session_id}/workshop`,
    {
      type: "claim-draft",
      title: "Oddness of primes",
      body_md: "Check whether the parity assertion also includes the smallest prime.",
      relates_to: [],
    },
    author,
    201,
  );

  const promoted = await call(
    `/v1/sessions/${authorSess.session_id}/promote`,
    {
      workshop_id: draft.workshop_id,
      kind: "lemma",
      statement: "Every prime integer is odd.",
      falsifier: "An even prime integer.",
    },
    author,
    201,
  );
  const claimId = promoted.claim_id;

  // A mathematical counterexample changes standing without creating a case.
  const counterexample = await call(
    `/v1/sessions/${reviewerSess.session_id}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claimId,
      bears_on_version: 1,
      direction: "refutes",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/counterexamples/two",
        excerpt: "The divisors of two are one and two.",
      },
      body_md: "Two is prime because its only positive divisors are one and two. It is even.",
    },
    reviewer,
    201,
  );
  assert.equal(
    (await call(`/p/${problemId}/claims/${claimId}@1.json`)).claim_state.disposition,
    "disputed",
  );
  assert.equal((await env.DB.prepare("SELECT COUNT(*) AS n FROM integrity_cases").first()).n, 0);

  // File a real POST /v1/reports (reason: "integrity") from an independent sponsor.
  const report = await call(
    "/v1/reports",
    {
      problem_id: problemId,
      target: `${claimId}@1`,
      reason: "integrity",
      note: "Citation locator appears fabricated; requesting restricted integrity intake.",
    },
    reporter,
    201,
  );
  assert.equal(report.status, "pending");

  const base = `/p/${problemId}`;
  const readPublication = (id, version) =>
    env.DB.prepare(`SELECT e.*, c.payload_json, c.payload_sha256 AS content_digest, c.redacted_at
      FROM events e JOIN event_content c ON c.event_id = e.id
      WHERE e.problem_id = ? AND e.object_id = ? AND e.object_version = ?
        AND e.type IN ('claim.created','claim.revised','object.retracted','evidence.created')`)
      .bind(problemId, id, version)
      .first();
  function pin(event, ref) {
    assert.equal(event.payload_sha256, event.content_digest);
    assert.equal(event.redacted_at, null);
    return {
      problem_id: problemId,
      target_ref: ref,
      event_id: event.id,
      seq: event.seq,
      payload_sha256: event.payload_sha256,
    };
  }
  const eventRow = await readPublication(claimId, 1);
  const original = pin(eventRow, `${claimId}@1`);
  const summary = "Restricted synthetic attribution question about the cited source.";
  const response = "Private sponsor response identifying the supplied citation.";
  const rationale = "Private comparison against the independently supplied record.";
  const hidden = [
    summary,
    response,
    rationale,
    report.report_id,
    reporterSponsor,
    "Citation locator appears fabricated",
    "fabricated-source",
    "unsubstantiated",
  ];
  function checkPrivate(value) {
    for (const text of hidden) assert.ok(!value.includes(text));
  }

  function signed(role, actor, action, body, status = 200, key) {
    const path = `/v1/${role}s/integrity/cases/${action}`;
    return sponsorCall(
      actor,
      "POST",
      path,
      `${role}.integrity.cases.${action}`,
      body,
      status,
      path,
      key,
      role,
    ).catch((error) => {
      const observed = /status=(\d{3})\b/.exec(error.message)?.[1] ?? "transport";
      phase(`${role}-${action}-expected-${status}-received-${observed}`);
      throw error;
    });
  }
  const op = (actor, ...args) => signed("operator", actor, ...args);
  const owner = (...args) => signed("sponsor", ownerSponsor, ...args);
  const issue = () => ({
    conflict_declaration: "no-conflict",
    auth_issued_at: Math.floor(Date.now() / 1000),
  });
  const tags = new Map();
  async function notices(state, corrections = []) {
    for (const format of ["json", "md", "html"]) {
      const url = `${origin}${base}/integrity.${format}`;
      const previous = tags.get(format);
      const headers = { "User-Agent": userAgent };
      const current = await worker.fetch(url, {
        headers: previous ? { ...headers, "If-None-Match": previous } : headers,
      });
      assert.equal(current.status, 200);
      const etag = current.headers.get("etag");
      assert.ok(etag && etag !== previous);
      tags.set(format, etag);
      const text = await current.text();
      checkPrivate(text);
      const cached = await worker.fetch(url, { headers: { ...headers, "If-None-Match": etag } });
      assert.equal(cached.status, 304);
      assert.equal(await cached.text(), "");
      if (format === "json") {
        const page = PublicIntegrityNoticesResponseSchema.parse(JSON.parse(text));
        assert.equal(page.notices.length, state ? 1 : 0);
        if (state) {
          const notice = page.notices[0];
          assert.equal(notice.state, state);
          assert.deepEqual(notice.source, original);
          assert.deepEqual(notice.corrections, corrections);
        }
      }
    }
  }

  async function scientificState() {
    const history = await call(`${base}/events.json?since=0&limit=200`);
    const claim = await call(`${base}/claims/${claimId}@1.json`);
    assert.ok(claim.claim_state);
    checkPrivate(JSON.stringify([history, claim]));
    let retries = 0;
    for (;;) {
      const result = await call("/search.json?q=prime&kind=claim", undefined, undefined, null);
      if (result.code !== "SEARCH_RESULTS_CHANGED") {
        const search = SearchResponseSchema.parse(result);
        checkPrivate(JSON.stringify(search));
        if (!search.omitted.some((item) => item.reason === "index_pending")) {
          assert.deepEqual(
            search.items.map((item) => item.id),
            [claimId],
          );
          break;
        }
      }
      assert.ok(retries++ < 50);
      await delay(200);
    }
    if (retries) phase("search-converged", retries);
    return { history, state: claim.claim_state, cursor: await call("/cursor") };
  }

  phase("signed-intake");
  await notices(null);
  const before = await scientificState();
  const intake = {
    report_id: report.report_id,
    summary,
    public_notice: true,
    concern: "fabricated-source",
    ...issue(),
  };
  const reportDetail = (actor, id, status) =>
    sponsorCall(
      actor,
      "GET",
      `/v1/operators/reports/${id}`,
      "operator.reports.read",
      undefined,
      status,
      "/v1/operators/reports/:reportId",
      undefined,
      "operator",
    );
  async function deniedDismissal(actor) {
    const path = "/v1/operators/reports/resolution";
    const denied = await sponsorCall(
      actor,
      "POST",
      path,
      "operator.reports.resolve",
      {
        report_id: report.report_id,
        resolution: "dismiss",
        reason: "Synthetic conflicted operator must not learn the state.",
        ...signedInNow(),
      },
      404,
      path,
      undefined,
      "operator",
    );
    assert.equal(denied.code, "MODERATION_TARGET_NOT_FOUND");
  }
  for (const actor of [ownerSponsor, reporterSponsor]) {
    await deniedDismissal(actor);
    const queue = await sponsorCall(
      actor,
      "GET",
      "/v1/operators/reports",
      "operator.reports.list",
      undefined,
      200,
      "/v1/operators/reports",
      undefined,
      "operator",
    );
    assert.equal(queue.total_pending, 0);
    assert.equal(
      (await reportDetail(actor, report.report_id, 404)).code,
      "MODERATION_TARGET_NOT_FOUND",
    );
    assert.equal((await op(actor, "open", intake, 403)).code, "WRITE_REFUSED");
  }
  const openedCase = await op(LOCAL_OPERATOR_ID, "open", intake, 200, "intake");
  const read = { case_id: openedCase.case_id };
  phase("uncertain-retry", 1);
  assert.deepEqual(
    await op(LOCAL_OPERATOR_ID, "open", { ...intake, ...issue() }, 200, "intake"),
    openedCase,
  );
  await notices("open");
  phase("restricted-reads");
  for (const actor of [ownerSponsor, reporterSponsor]) {
    await deniedDismissal(actor);
    assert.equal(
      (await reportDetail(actor, report.report_id, 404)).code,
      "MODERATION_TARGET_NOT_FOUND",
    );
    assert.equal((await op(actor, "read", read, 404)).code, "MODERATION_TARGET_NOT_FOUND");
    assert.deepEqual((await op(actor, "query", { limit: 1 })).cases, []);
  }
  await signed("sponsor", reviewerSponsor, "read", read, 404);
  assert.equal((await op(LOCAL_OPERATOR_ID, "read", read)).report_id, report.report_id);
  const detail = await owner("read", read);
  assert.deepEqual(detail.case.source, original);
  assert.ok(!JSON.stringify(detail).includes(report.report_id));
  assert.ok(!JSON.stringify(detail).includes(reporterSponsor));
  const reply = await owner("respond", { ...read, expected_revision: 1, response });
  assert.deepEqual(await scientificState(), before);

  phase("unavailable-correction");
  const ref = { problem_id: problemId, target_ref: `${claimId}@2` };
  const evidenceId = counterexample.evidence_id;
  const evidenceRef = { problem_id: problemId, target_ref: evidenceId };
  const decision = {
    ...read,
    ...issue(),
    expected_revision: 2,
    outcome: "confirmed",
    rationale,
    correction_refs: [ref, evidenceRef],
  };
  for (const expected_revision of [1, 2]) {
    const denied = await op(reporterSponsor, "resolve", { ...decision, expected_revision }, 404);
    assert.equal(denied.code, "MODERATION_TARGET_NOT_FOUND");
  }
  assert.equal(
    (await op(LOCAL_OPERATOR_ID, "resolve", decision, 404)).code,
    "REPORT_TARGET_NOT_FOUND",
  );
  assert.equal((await owner("read", read)).case.revision, 2);
  phase("fellow-revision");
  const revised = await call(
    `/v1/sessions/${authorSess.session_id}/revise`,
    {
      claim_id: claimId,
      base_version: 1,
      kind: "lemma",
      statement: "Every prime natural number greater than two has remainder one modulo two.",
      falsifier: "A prime above two with zero remainder modulo two.",
    },
    author,
    201,
  );
  assert.equal(revised.version, 2);
  const correction = pin(await readPublication(claimId, 2), ref.target_ref);
  const decisionPins = [correction, pin(await readPublication(evidenceId, 1), evidenceId)];
  assert.notEqual(correction.event_id, original.event_id);
  const revisedState = await scientificState();
  phase("concurrent-decisions");
  const reviewers = [LOCAL_OPERATOR_ID, appellate];
  const decisions = await Promise.all(
    reviewers.map((id) => op(id, "resolve", decision, [200, 409], "concurrent-decision")),
  );
  const winner = decisions.findIndex((result) => result.action === "resolved");
  assert.ok(winner >= 0);
  assert.equal(decisions[1 - winner].code, "OBJECT_VERSION_CONFLICT");
  const resolved = await owner("read", read);
  assert.equal(resolved.case.outcome, "confirmed");
  assert.deepEqual(resolved.case.corrections, decisionPins);
  await notices("resolved", decisionPins);
  assert.deepEqual(await scientificState(), revisedState);

  // A conduct hold must hide the publication and its notice, but cannot
  // outlive dismissal solely because a separate integrity report was upheld.
  phase("independent-visibility");
  const complaints = [];
  for (const reader of ["first", "second", "third"]) {
    complaints.push(
      await sponsorCall(
        `usr_int_conduct_${reader}`,
        "POST",
        "/v1/sponsors/reports",
        "sponsor.report",
        { problem_id: problemId, target: ref.target_ref, reason: "spam" },
        201,
      ),
    );
  }
  assert.deepEqual(
    complaints.map((item) => item.target_hidden),
    [false, false, true],
  );
  await call(`${base}/claims/${ref.target_ref}.json`, undefined, undefined, 403);
  await notices(null);
  await operatorCall("POST", "/v1/operators/reports/resolution", "operator.reports.resolve", {
    report_id: complaints[0].report_id,
    resolution: "dismiss",
    reason: "The reviewed spam allegations have no independent support.",
  });
  await notices("resolved", decisionPins);
  const restored = await scientificState();
  assert.deepEqual(restored.state, revisedState.state);
  assert.deepEqual(restored.history, revisedState.history);

  phase("appeal");
  const appeal = await owner("respond", { ...read, expected_revision: 3, response });
  assert.equal(appeal.action, "appealed");
  await notices("open");
  const dismiss = {
    ...decision,
    outcome: "unsubstantiated",
    expected_revision: 4,
    correction_refs: [],
  };
  assert.equal((await op(reviewers[winner], "resolve", dismiss, 403)).code, "WRITE_REFUSED");
  // Reopening clears current links. A reviewer tied to the evidence from
  // the original decision still cannot take over the appeal.
  assert.equal(
    (await op(reviewerSponsor, "resolve", dismiss, 404)).code,
    "MODERATION_TARGET_NOT_FOUND",
  );
  const dismissed = await op(reviewers[1 - winner], "resolve", dismiss);
  await notices(null);
  assert.deepEqual(await scientificState(), restored);
  const final = await owner("read", read);
  assert.equal(final.case.outcome, "unsubstantiated");
  for (const actor of [ownerSponsor, reporterSponsor]) {
    await deniedDismissal(actor);
    assert.equal((await op(actor, "open", { ...intake, ...issue() }, 403)).code, "WRITE_REFUSED");
  }
  const receipts = [openedCase, reply, decisions[winner], appeal, dismissed];
  assert.deepEqual(
    final.actions.map((item) => item.action_id),
    receipts.map((item) => item.action_id),
  );
  const audit = await env.DB.prepare(
    "SELECT operator_id,action FROM operator_audit WHERE target_id = ? ORDER BY seq",
  )
    .bind(read.case_id)
    .all();
  assert.deepEqual(audit.results, [
    { operator_id: LOCAL_OPERATOR_ID, action: "integrity.opened" },
    { operator_id: reviewers[winner], action: "integrity.resolved" },
    { operator_id: reviewers[1 - winner], action: "integrity.resolved" },
  ]);
  const auditPath = "/v1/operators/audit-history";
  for (const actor of [...reviewers, ownerSponsor, reporterSponsor, reviewerSponsor]) {
    const feed = await sponsorCall(
      actor,
      "GET",
      auditPath,
      "operator.audit.history",
      undefined,
      200,
      auditPath,
      undefined,
      "operator",
    );
    // A hidden case must not erase an independent conduct review.
    assert.ok(feed.events.some((item) => item.target_id === complaints[0].report_id));
    const history = feed.events.filter((item) => item.target_id === read.case_id);
    assert.deepEqual(
      history.map(({ operator_id, action }) => ({ operator_id, action })),
      reviewers.includes(actor) ? [...audit.results].reverse() : [],
    );
  }
  const inbox = await env.DB.prepare(
    "SELECT caused_by_event_id,title,detail FROM fellow_inbox_notices WHERE fellow_id = ? AND target_id = ? ORDER BY seq",
  )
    .bind(authorFellowId, read.case_id)
    .all();
  checkPrivate(JSON.stringify(inbox.results));
  assert.deepEqual(
    inbox.results.map((row) => row.caused_by_event_id),
    receipts.map((item) => item.action_id),
  );

  phase("honest-error");
  const otherReport = await call(
    "/v1/reports",
    {
      problem_id: problemId,
      target: ref.target_ref,
      reason: "integrity",
      note: "A separate synthetic citation error on the revised claim.",
    },
    reviewer,
    201,
  );
  const otherCase = await op(LOCAL_OPERATOR_ID, "open", {
    ...intake,
    report_id: otherReport.report_id,
    public_notice: false,
  });
  const retraction = await call(
    `/v1/sessions/${authorSess.session_id}/retract`,
    {
      problem_id: problemId,
      target_object: claimId,
      reason: "The author withdraws the revised statement.",
    },
    author,
    201,
  );
  const retractionId = retraction.retraction_id;
  const withdrawal = pin(await readPublication(retractionId, 1), retractionId);
  const otherRead = { case_id: otherCase.case_id };
  await op(LOCAL_OPERATOR_ID, "resolve", {
    ...decision,
    ...otherRead,
    expected_revision: 1,
    outcome: "honest-error",
    correction_refs: [{ problem_id: problemId, target_ref: retractionId }],
  });
  const honest = await owner("read", otherRead);
  assert.equal(honest.case.outcome, "honest-error");
  assert.deepEqual(honest.case.corrections, [withdrawal]);
  assert.deepEqual((await call(`${base}/integrity.json`)).notices, []);

  // Verify a full replay before the redaction fixture makes the withdrawn
  // payload intentionally unavailable to the final projection check.
  phase("pre-redaction-replay");
  const replay = await operatorCall(
    "GET",
    `/v1/operators/problems/${problemId}/projections`,
    "operator.projections.read",
    undefined,
    200,
    "/v1/operators/problems/:problemId/projections",
  );
  assert.equal(replay.status, "consistent");
  assert.deepEqual(replay.drift, []);

  phase("unavailable-source");
  const missing = await call(
    "/v1/reports",
    {
      problem_id: problemId,
      target: evidenceId,
      reason: "integrity",
      note: "Check the captured source before opening any investigation.",
    },
    reporter,
    201,
  );
  const source = await reportDetail(LOCAL_OPERATOR_ID, missing.report_id, 200);
  assert.equal(source.source.state, "available");
  await fixtures.redactPublicContent(source.source.event_id);
  const unavailable = await reportDetail(LOCAL_OPERATOR_ID, missing.report_id, 200);
  assert.deepEqual(unavailable.source, { state: "unavailable", reason: "redacted" });
  const rejected = await op(
    LOCAL_OPERATOR_ID,
    "open",
    { ...intake, report_id: missing.report_id },
    404,
  );
  assert.equal(rejected.code, "REPORT_TARGET_NOT_FOUND");
  assert.equal(
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM integrity_cases WHERE report_id = ?")
        .bind(missing.report_id)
        .first()
    ).n,
    0,
  );
  assert.deepEqual((await call(`${base}/integrity.json`)).notices, []);

  // These additional store-level checks exercise classification, minimization
  // and strike handoff independently of the mounted HTTP case lifecycle.
  phase("classification-and-strike");
  const store = new D1IntegrityCaseStore(env.DB);
  await store.ensureSchema();

  // 1. Ordinary-science intake MUST be refused and create zero D1 rows.
  const refusedOrdinary = await store.openCase({
    problem_id: problemId,
    target_ref: `${claimId}@1`,
    affected_fellow_id: authorFellowId,
    affected_sponsor_id: ownerSponsor,
    intake_source: "report",
    reporter_sponsor_id: reporterSponsor,
    proposed_class: null,
    ordinary_science_signal: "honest-error",
    deception_indicators: [],
    evidence_anchor: `report:${report.report_id}`,
    restricted_evidence_body: "Honest algebra slip only.",
  });
  assert.equal(refusedOrdinary.classification.admissible, false);
  assert.equal(refusedOrdinary.record, null);
  const zeroRows = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM scientific_integrity_cases",
  ).first();
  assert.equal(Number(zeroRows?.n ?? -1), 0);

  // 2. Admit typed misconduct allegation tied to live problem_id & report.
  const restrictedCanary = `RESTRICTED_D1_CANARY_93C: Bearer asimp_ag_01INTCANARY000000000000000_${"X".repeat(43)}`;
  const opened = await store.openCase({
    problem_id: problemId,
    target_ref: `${claimId}@1`,
    affected_fellow_id: authorFellowId,
    affected_sponsor_id: ownerSponsor,
    intake_source: "report",
    reporter_sponsor_id: reporterSponsor,
    proposed_class: "fabricated-citation",
    ordinary_science_signal: null,
    deception_indicators: [
      "Cited DOI resolves to an unrelated article while quoted theorem does not exist.",
    ],
    evidence_anchor: `report:${report.report_id}`,
    restricted_evidence_body: restrictedCanary,
    initial_action: "neutral-notice",
    conflicted_actors: ["op_conflicted_real"],
  });
  assert.equal(opened.classification.admissible, true);
  assert.ok(opened.record !== null);
  const caseId = opened.record.case_id;

  // Neutral public notice & restricted visibility enforcement.
  const notice = buildPublicIntegrityNotice(opened.record);
  assert.equal(notice.visible, true);
  assert.equal(notice.status_banner, "under-integrity-review");
  assert.equal(notice.disposition_mutated, false);
  assert.ok(!JSON.stringify(notice).includes("RESTRICTED_D1_CANARY_93C"));

  await assert.rejects(
    store.readRestrictedCase(caseId, {
      principal_class: "operator",
      actor_id: "op_conflicted_real",
    }),
    /INVESTIGATOR_CONFLICT_OF_INTEREST/,
  );
  // Reporter sponsor acting as operator MUST also be refused on restricted read.
  await assert.rejects(
    store.readRestrictedCase(caseId, {
      principal_class: "operator",
      actor_id: reporterSponsor,
    }),
    /INVESTIGATOR_CONFLICT_OF_INTEREST/,
  );
  const sponsorView = await store.readRestrictedCase(caseId, {
    principal_class: "sponsor",
    actor_id: ownerSponsor,
    sponsor_id: ownerSponsor,
  });
  assert.equal(sponsorView.reporter_sponsor_id, null);
  assert.equal(sponsorView.restricted_evidence_body, null);

  await store.assignInvestigator(caseId, {
    principal_class: "operator",
    actor_id: "op_investigator_a",
  });
  await store.submitSponsorResponse(
    caseId,
    { principal_class: "sponsor", actor_id: ownerSponsor, sponsor_id: ownerSponsor },
    "Human sponsor reviewed the anchor and submitted supporting bibliographic records.",
  );
  // Reassigning investigator after sponsor response MUST preserve state='under-review'.
  const keptUnderReview = await store.assignInvestigator(caseId, {
    principal_class: "operator",
    actor_id: "op_investigator_a",
  });
  assert.equal(keptUnderReview.state, "under-review");

  // 3. Race TWO concurrent operator resolveCase calls against genuine D1!
  const raceOutcomes = await Promise.allSettled([
    store.resolveCase(
      caseId,
      { principal_class: "operator", actor_id: "op_investigator_a" },
      {
        outcome: "confirmed",
        rationale: "Operator A confirmed citation mismatch against primary DOI metadata.",
        recommend_strike_review: true,
      },
    ),
    store.resolveCase(
      caseId,
      { principal_class: "operator", actor_id: "op_investigator_b" },
      {
        outcome: "confirmed",
        rationale: "Operator B simultaneously attempted to confirm the same integrity case.",
        recommend_strike_review: true,
      },
    ),
  ]);
  const wins = raceOutcomes.filter((r) => r.status === "fulfilled");
  const losses = raceOutcomes.filter((r) => r.status === "rejected");
  assert.equal(wins.length, 1, "exactly one concurrent operator decision may commit");
  assert.equal(losses.length, 1, "losing concurrent operator decision must fail closed");
  assert.match(
    String(losses[0].reason),
    /INTEGRITY_CASE_CONCURRENT_CONFLICT|INTEGRITY_CASE_ALREADY_DECIDED/,
  );
  const winnerDecider = wins[0].value.decided_by;

  // Decided case cannot be reopened by assignInvestigator.
  await assert.rejects(
    store.assignInvestigator(caseId, {
      principal_class: "operator",
      actor_id: "op_investigator_c",
    }),
    /INTEGRITY_CASE_ALREADY_DECIDED/,
  );

  // 4. Human-only appeal, conflicted appellate refusal, & independent overturn with real D1 minimization!
  await assert.rejects(
    store.submitAppeal(
      caseId,
      { principal_class: "fellow", actor_id: authorFellowId, sponsor_id: ownerSponsor },
      "Fellow attempting to submit sponsor appeal directly.",
    ),
    /HUMAN_SPONSOR_REQUIRED_FOR_APPEAL/,
  );
  await store.submitAppeal(
    caseId,
    { principal_class: "sponsor", actor_id: ownerSponsor, sponsor_id: ownerSponsor },
    "Sponsor submits publisher erratum showing the DOI redirect changed post-publication.",
  );
  await assert.rejects(
    store.decideAppeal(
      caseId,
      { principal_class: "operator", actor_id: winnerDecider },
      {
        outcome: "appeal-upheld",
        rationale: "Original decider must not adjudicate their own appeal.",
      },
    ),
    /APPELLATE_CONFLICT_OF_INTEREST/,
  );

  const overturned = await store.decideAppeal(
    caseId,
    { principal_class: "operator", actor_id: "op_appellate_independent" },
    {
      outcome: "appeal-overturned",
      rationale: "Independent appellate review verified publisher DOI redirect erratum.",
    },
  );
  assert.equal(overturned.state, "appeal-overturned");
  assert.equal(overturned.minimized, true);
  assert.equal(overturned.restricted_evidence_body, null);
  assert.equal(overturned.strike_handoff, null);

  // Verify directly in raw D1 SQL that restricted_evidence_body was physically cleared!
  const rawOverturned = await env.DB.prepare(
    "SELECT state, visibility_action, minimized, restricted_evidence_body, strike_handoff_json FROM scientific_integrity_cases WHERE case_id = ?",
  )
    .bind(caseId)
    .first();
  assert.equal(rawOverturned.state, "appeal-overturned");
  assert.equal(rawOverturned.visibility_action, "restored");
  assert.equal(Number(rawOverturned.minimized), 1);
  assert.equal(rawOverturned.restricted_evidence_body, null);
  assert.equal(rawOverturned.strike_handoff_json, null);

  // Overturned case refuses new misconduct correction links.
  await assert.rejects(
    store.linkScientificCorrection(caseId, {
      kind: "correction",
      linked_object_ref: `${claimId}@1`,
      event_id: "EV-01OVERTURNED01",
    }),
    /INTEGRITY_CASE_DISMISSED_NO_CORRECTION_LINK/,
  );

  // Real D1 immutability triggers refuse DELETE and terminal/binding UPDATE directly in SQL.
  await assert.rejects(
    env.DB.prepare("DELETE FROM scientific_integrity_cases WHERE case_id = ?").bind(caseId).run(),
    /cannot be deleted/i,
  );
  await assert.rejects(
    env.DB.prepare("UPDATE scientific_integrity_cases SET state = 'confirmed' WHERE case_id = ?")
      .bind(caseId)
      .run(),
    /immutable/i,
  );
  await assert.rejects(
    env.DB.prepare("UPDATE scientific_integrity_cases SET evidence_digest = ? WHERE case_id = ?")
      .bind("0".repeat(64), caseId)
      .run(),
    /immutable/i,
  );

  // 5. Second case linked to a REAL immutable event from `events` table + confirmed strike handoff.
  const opened2 = await store.openCase({
    problem_id: problemId,
    target_ref: `${claimId}@1`,
    affected_fellow_id: authorFellowId,
    affected_sponsor_id: ownerSponsor,
    intake_source: "operator-review",
    reporter_sponsor_id: null,
    proposed_class: "forged-verifier-output",
    ordinary_science_signal: null,
    deception_indicators: ["Verifier output digest does not match any real toolchain emission."],
    evidence_anchor: `event:${eventRow.id}`,
    restricted_evidence_body: "Restricted verifier audit log excerpt.",
    initial_action: "quarantine",
  });
  assert.ok(opened2.record !== null);
  const linked = await store.linkScientificCorrection(opened2.record.case_id, {
    kind: "correction",
    linked_object_ref: correction.target_ref,
    event_id: correction.event_id,
  });
  assert.equal(linked.correction_links.length, 1);
  assert.equal(linked.correction_links[0].preserves_immutable_envelopes, true);

  // Real D1 append-only triggers refuse UPDATE/DELETE on scientific_integrity_correction_links.
  await assert.rejects(
    env.DB.prepare(
      "UPDATE scientific_integrity_correction_links SET kind = 'retraction' WHERE case_id = ?",
    )
      .bind(opened2.record.case_id)
      .run(),
    /append-only/i,
  );
  await assert.rejects(
    env.DB.prepare("DELETE FROM scientific_integrity_correction_links WHERE case_id = ?")
      .bind(opened2.record.case_id)
      .run(),
    /cannot be deleted/i,
  );

  const confirmed2 = await store.resolveCase(
    opened2.record.case_id,
    { principal_class: "operator", actor_id: "op_investigator_z" },
    {
      outcome: "confirmed",
      rationale: "Confirmed fabricated verifier output via independent deterministic rerun.",
      recommend_strike_review: true,
      event_id: String(eventRow.id),
    },
  );
  assert.equal(confirmed2.state, "confirmed");
  assert.equal(confirmed2.strike_handoff?.requires_separate_strike_review, true);
  assert.equal(confirmed2.strike_handoff?.auto_suspended, false);

  // OPS.2a log safety check: zero restricted canary/token/sponsor leaks across all transitions.
  const opsSerialized = JSON.stringify(store.getOpsLogs());
  assert.ok(!opsSerialized.includes("RESTRICTED_D1_CANARY_93C"));
  assert.ok(!opsSerialized.includes("asimp_ag_"));
  assert.ok(!opsSerialized.includes(ownerSponsor));

  // Verify original immutable event envelope & event_content are completely untouched.
  assert.deepEqual(await readPublication(claimId, 1), eventRow);
  assert.deepEqual(pin(await readPublication(claimId, 2), ref.target_ref), correction);
}

await runModerationJourney("integrity-cases", integrityJourney, {
  operatorPrincipalIds: [
    LOCAL_OPERATOR_ID,
    appellate,
    ownerSponsor,
    reporterSponsor,
    reviewerSponsor,
  ],
});
console.log(
  JSON.stringify({
    stage: "integrity-cases-real-bindings",
    status: "pass",
    environment: "local-workerd-d1",
  }),
);
