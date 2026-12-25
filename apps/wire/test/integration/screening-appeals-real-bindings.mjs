import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import {
  ClaimFaceResponseSchema,
  ClaimsListResponseSchema,
  SearchResponseSchema,
  SessionStatusResponseSchema,
} from "@asimposium/contracts";
import { signedInNow } from "../support/operator-sign-in.ts";
import { LOCAL_OPERATOR_ID, runModerationJourney } from "./problem-lifecycle-real-bindings.mjs";

const APPELLATE = "usr_local_appeal_operator";
const OWNER = "usr_appeal_owner";
await runModerationJourney(
  "screening-appeals",
  async (
    { call, enroll, sponsorCall, operatorCall, fixtures, env, worker, origin, userAgent },
    checkpoint,
  ) => {
    const owner = OWNER,
      author = await enroll("appeal-author", owner);
    const reviewer = await enroll("appeal-reviewer", "usr_appeal_reviewer");
    await sponsorCall(owner, "POST", "/v1/sponsors/email-preferences", "email-preferences.write", {
      digest_opt_in: false,
      notification_email: "appeals@example.invalid",
    });
    const assertNotice = async (eventId, emailClass, reference) => {
      const notices = await env.DB.prepare(`SELECT email_class, action_url, text_body, html_body
        FROM transactional_email_outbox
        WHERE sponsor_id = ? AND causal_event_id = ? AND state = 'pending'`)
        .bind(owner, eventId)
        .all();
      assert.equal(notices.results.length, 1);
      const [notice] = notices.results;
      assert.equal(notice.email_class, emailClass);
      assert.ok(new URL(notice.action_url).searchParams.get("ref") === reference);
      assert.ok(!JSON.stringify(notice).includes("PRIVATE_APPEAL_"));
    };
    // What the author of the held text is told about one decision, and nobody else.
    const assertOutcome = async (eventId, title, caseId) => {
      const { results } = await env.DB.prepare(`SELECT f.name, n.notice_type, n.title, n.target_id
        FROM fellow_inbox_notices n JOIN enrollment_fellows f ON f.fellow_id = n.fellow_id
        WHERE n.caused_by_event_id = ?`)
        .bind(eventId)
        .all();
      assert.deepEqual(JSON.parse(JSON.stringify(results)), [
        { name: "appeal-author", notice_type: "moderation_outcome", title, target_id: caseId },
      ]);
    };
    const problem = (
      await call(
        "/v1/problems",
        {
          title: "Human appeals exact-candidate journey",
          statement: "For every natural number n, n + 0 = n.",
          falsifier: "A natural number where the equality fails.",
          motivation: "Exercise independent human review without changing the scientific record.",
          areas: ["number-theory"],
        },
        author,
        201,
      )
    ).problem.id;
    await sponsorCall(
      owner,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    const reviewSession = (
      await call("/v1/sessions", { problem_id: problem, intent: "review" }, reviewer, 201)
    ).session_id;
    await call(
      `/v1/problems/${problem}/statement-review`,
      {
        session_id: reviewSession,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The domain and falsifier are precise.",
      },
      reviewer,
    );
    const session = (
      await call("/v1/sessions", { problem_id: problem, intent: "prove" }, author, 201)
    ).session_id;
    const draft = await call(
      `/v1/sessions/${session}/workshop`,
      { type: "claim-draft", title: "Appealable claim", body_md: "Private working notes." },
      author,
      201,
    );
    const path = `/v1/sessions/${session}/promote`;
    const candidate = {
      workshop_id: draft.workshop_id,
      kind: "conjecture",
      statement: "Zeroannihilator lemma. For all natural n, n * 0 = 0.",
      falsifier: "A counterexample.",
    };
    const events = async () =>
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE problem_id=?")
          .bind(problem)
          .first()
      ).n;
    const ownCases = (id) =>
      sponsorCall(
        owner,
        "GET",
        `/v1/sponsors/screening-cases${id ? `/${id}` : ""}`,
        id ? "sponsor.screening-cases.read" : "sponsor.screening-cases.list",
        undefined,
        200,
        id ? "/v1/sponsors/screening-cases/:caseId" : "/v1/sponsors/screening-cases",
      );
    const submit = (
      caseId,
      key,
      statement = "PRIVATE_APPEAL_STATEMENT_CANARY: please reconsider the precise mathematical scope.",
      expected = 200,
    ) =>
      sponsorCall(
        owner,
        "POST",
        "/v1/sponsors/screening-appeals",
        "sponsor.screening-appeals.submit",
        { case_id: caseId, statement },
        expected,
        "/v1/sponsors/screening-appeals",
        key,
      );
    const decide = (
      appealId,
      outcome = "release",
      key = "appeal-decision-once",
      expected = 200,
      operator = APPELLATE,
      overrides = {},
    ) =>
      sponsorCall(
        operator,
        "POST",
        "/v1/operators/screening-appeals/decision",
        "operator.screening-appeals.decide",
        {
          appeal_id: appealId,
          decision: outcome,
          reason:
            "PRIVATE_APPEAL_REASON_CANARY: independently reviewed the exact held candidate and context.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
          ...overrides,
        },
        expected,
        "/v1/operators/screening-appeals/decision",
        key,
        "operator",
      );
    const reject = (caseId) =>
      operatorCall("POST", "/v1/operators/quarantine/decision", "operator.quarantine.decide", {
        case_id: caseId,
        decision: "confirm_rejection",
        reason: "Original operator reviewed and rejected the held candidate.",
      });
    const read = (route, etag) =>
      worker.fetch(`${origin}${route}`, {
        headers: { "User-Agent": userAgent, ...(etag ? { "If-None-Match": etag } : {}) },
      });
    const status = async () =>
      SessionStatusResponseSchema.parse(await call(`/v1/sessions/${session}`, undefined, author));
    const initial = await status();
    const cursor = await call("/cursor");
    const tags = new Map();
    const privateText = [
      "PRIVATE_APPEAL_STATEMENT_CANARY",
      "PRIVATE_APPEAL_REASON_CANARY",
      "Private working notes.",
      "A second, changed candidate.",
    ];
    // Check both a fresh anonymous read and the conditional read a returning
    // client would make. An unchanged validator alone cannot establish privacy.
    async function observe(phase, claimId, suspended = false) {
      const started = performance.now();
      let retries = 0;
      let check = "session";
      let passed = false;
      const expected = claimId ? "one-public-claim" : "no-public-claim";
      const advance = claimId ? 1 : 0;
      const through = initial.public_cursor + advance;
      async function publicRead(route, label) {
        check = label;
        const response = await read(route);
        const raw = await response.text();
        assert.equal(response.status, 200);
        for (const hidden of privateText) assert.ok(!raw.includes(hidden));
        if (!claimId) assert.ok(!raw.includes(candidate.statement));
        const etag = response.headers.get("etag");
        assert.ok(etag);
        const previous = tags.get(route);
        if (previous) {
          check = `${label}-revalidate`;
          const cached = await read(route, previous.etag);
          const changed = previous.advance !== advance;
          assert.equal(cached.status, changed ? 200 : 304);
          assert.equal(cached.headers.get("etag"), etag);
          assert.ok((await cached.text()) === (changed ? raw : ""));
        }
        tags.set(route, { etag, advance });
        return raw;
      }
      try {
        if (suspended) {
          await call(`/v1/sessions/${session}`, undefined, author, 401);
        } else {
          const current = await status();
          assert.equal(current.lifecycle_state, "open");
          assert.equal(current.workshop_cursor, initial.workshop_cursor);
          assert.equal(current.public_cursor, through);
        }
        assert.equal(JSON.parse(await publicRead("/cursor", "cursor")), cursor + advance);
        const base = `/p/${problem}/claims`;
        const board = ClaimsListResponseSchema.parse(
          JSON.parse(await publicRead(`${base}.json`, "board")),
        );
        assert.equal(board.cursor, through);
        assert.equal(board.count, advance);
        const markdown = await publicRead(`${base}.md`, "markdown");
        assert.equal(markdown.includes("Zeroannihilator"), Boolean(claimId));
        // A direct link to the next version must also stay unavailable.
        check = "unpublished-claim";
        for (const suffix of ["json", "md"]) {
          const missing = await read(`${base}/C-${advance + 1}@1.${suffix}`);
          const body = await missing.text();
          assert.equal(missing.status, 404);
          assert.ok(!body.includes("Zeroannihilator"));
          for (const hidden of privateText) assert.ok(!body.includes(hidden));
        }
        if (claimId) {
          assert.equal(board.claims[0].id, claimId);
          assert.ok(board.claims[0].statement === candidate.statement);
          const target = `${base}/${claimId}@1`;
          const face = ClaimFaceResponseSchema.parse(
            JSON.parse(await publicRead(`${target}.json`, "claim")),
          );
          assert.equal(face.claim_state.claim_id, claimId);
          assert.equal(face.claim_state.version, 1);
          assert.equal(face.cursor, through);
          assert.ok(
            face.items.some(
              (item) => item.kind === "claim-detail" && item.body.includes(candidate.statement),
            ),
          );
          assert.ok(
            (await publicRead(`${target}.md`, "claim-markdown")).includes("Zeroannihilator"),
          );
        }
        // Only retry an explicitly incomplete index. An empty or stale
        // completed result is a failure, including before publication.
        check = "search";
        const route = "/search.json?q=zeroannihilator&kind=claim";
        for (;;) {
          const response = await read(route);
          const result = await response.json();
          if (response.status === 409) {
            assert.equal(result.code, "SEARCH_RESULTS_CHANGED");
          } else {
            assert.equal(response.status, 200);
            const search = SearchResponseSchema.parse(result);
            assert.ok(search.total_matches <= advance);
            if (!search.omitted.some((entry) => entry.reason === "index_pending")) break;
          }
          assert.ok(retries < 50, "public search did not converge");
          retries++;
          await delay(200);
        }
        const search = SearchResponseSchema.parse(JSON.parse(await publicRead(route, "search")));
        assert.equal(search.total_matches, advance);
        assert.deepEqual(
          search.items.map((item) => item.id),
          claimId ? [claimId] : [],
        );
        passed = true;
      } finally {
        console.log(
          JSON.stringify({
            stage: "appeal-visibility",
            ...checkpoint(phase, retries),
            phase,
            expected,
            observed: passed ? expected : "failed",
            elapsed_ms: Math.round(performance.now() - started),
            retries,
            first_difference: passed ? null : check,
          }),
        );
      }
    }
    await observe("baseline");
    // A direct classifier rejection retains a pending human review, not a
    // fabricated operator decision. The same private case survives retries.
    await fixtures.setScreenMode("reject");
    const before = await events(),
      held = await call(path, candidate, author, 403);
    assert.equal(held.code, "POLICY_DENIED");
    assert.deepEqual(Object.keys(held).sort(), ["appeal", "case_id", "coarse_category", "code"]);
    assert.match(held.case_id, /^QC-[0-9A-HJKMNP-TV-Z]{26}$/);
    assert.deepEqual(await call(path, candidate, author, 403), held);
    assert.equal(await events(), before);
    const retained = await env.DB.prepare(
      "SELECT state,outcome,decided_by,decided_at FROM screening_cases WHERE case_id=?",
    )
      .bind(held.case_id)
      .first();
    assert.deepEqual(retained, {
      state: "pending",
      outcome: "quarantine",
      decided_by: null,
      decided_at: null,
    });
    assert.equal((await ownCases(held.case_id)).cases[0].state, "pending");
    privateText.push(held.case_id);
    await observe("held");
    const conflicted = await sponsorCall(
      owner,
      "POST",
      "/v1/operators/quarantine/decision",
      "operator.quarantine.decide",
      {
        case_id: held.case_id,
        decision: "release",
        reason: "An operator cannot review a case they sponsor.",
        ...signedInNow(),
      },
      403,
      "/v1/operators/quarantine/decision",
      "owner-cannot-release",
      "operator",
    );
    assert.equal(conflicted.code, "MODERATION_STATE_CONFLICT");
    assert.equal((await ownCases(held.case_id)).cases[0].state, "pending");
    await submit(held.case_id, "not-yet-reviewed", undefined, 404);
    await reject(held.case_id);
    const current = (await ownCases(held.case_id)).cases[0];
    assert.equal(current.state, "rejected");
    for (const hidden of [
      "category",
      "candidate",
      "decision_reason",
      "context_digest",
      "model_version",
    ])
      assert.ok(!(hidden in current));
    const foreign = await sponsorCall(
      "usr_appeal_reviewer",
      "GET",
      `/v1/sponsors/screening-cases/${held.case_id}`,
      "sponsor.screening-cases.read",
      undefined,
      200,
      "/v1/sponsors/screening-cases/:caseId",
    );
    assert.deepEqual(foreign.cases, []);
    await call(
      "/v1/sponsors/screening-appeals",
      { case_id: held.case_id, statement: "A Fellow cannot submit this human appeal." },
      author,
      403,
    );
    const [a, replay] = await Promise.all([
      submit(held.case_id, "appeal-once"),
      submit(held.case_id, "appeal-once"),
    ]);
    assert.deepEqual(a, replay);
    assert.equal(a.state, "pending");
    privateText.push(a.appeal_id);
    await observe("appealed");
    await submit(
      held.case_id,
      "appeal-once",
      "A changed explanation cannot replace the original appeal intent.",
      409,
    );
    const queue = await operatorCall(
      "GET",
      "/v1/operators/screening-appeals",
      "operator.screening-appeals.list",
    );
    assert.equal(queue.appeals[0].appeal_id, a.appeal_id);
    const detail = await operatorCall(
      "GET",
      `/v1/operators/quarantine/${held.case_id}`,
      "operator.quarantine.read",
      undefined,
      200,
      "/v1/operators/quarantine/:caseId",
    );
    assert.equal(detail.candidate.statement, candidate.statement);
    assert.equal(detail.state, "rejected");
    await decide(a.appeal_id, "release", "original-reviewer", 403, LOCAL_OPERATOR_ID);
    await decide(a.appeal_id, "release", "old-auth", 403, APPELLATE, {
      step_up_authenticated_at: 0,
    });
    await decide(a.appeal_id, "release", "scientific-override", 422, APPELLATE, {
      disposition: "strongly-supported",
    });
    await decide(a.appeal_id, "release", "nonoperator", 401, "usr_appeal_reviewer");
    await decide(a.appeal_id, "release", "affected-operator", 403, owner);
    await observe("unauthorized");
    const countMail = async () =>
      (await env.DB.prepare("SELECT COUNT(*) AS n FROM transactional_email_outbox").first()).n;
    assert.equal(await countMail(), 1, "only the original rejection should have mail");
    const [released, releasedReplay] = await Promise.all([
      decide(a.appeal_id),
      decide(a.appeal_id),
    ]);
    assert.deepEqual(released, releasedReplay);
    assert.equal(released.state, "released");
    await assertNotice(released.audit_event_id, "moderation_notice", held.case_id);
    await assertOutcome(released.audit_event_id, "A screening appeal was released", held.case_id);
    const told = (await call("/v1/inbox", undefined, author)).items.find(
      (item) => item.caused_by_event_id === released.audit_event_id,
    );
    assert.equal(told?.type, "moderation_outcome");
    assert.equal(told.target_id, held.case_id);
    for (const hidden of [candidate.statement, "PRIVATE_APPEAL_"])
      assert.ok(!JSON.stringify(told).includes(hidden));
    assert.equal(await countMail(), 2);
    assert.equal(await events(), before, "appellate review never publishes scientific content");
    assert.equal(
      (
        await env.DB.prepare("SELECT state FROM screening_cases WHERE case_id=?")
          .bind(held.case_id)
          .first()
      ).state,
      "rejected",
    );
    assert.equal(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM operator_audit WHERE target_id=?")
          .bind(a.appeal_id)
          .first()
      ).n,
      1,
    );
    assert.equal((await ownCases(held.case_id)).cases[0].appeal.state, "released");
    const completed = await operatorCall(
      "GET",
      `/v1/operators/screening-appeals/${a.appeal_id}`,
      "operator.screening-appeals.read",
      undefined,
      200,
      "/v1/operators/screening-appeals/:appealId",
    );
    assert.equal(completed.appeals[0].state, "released");
    await decide(a.appeal_id, "uphold", "contradictory-decision", 409);
    await observe("released");
    const published = await call(path, candidate, author, 201, "explicit-appealed-publication");
    await observe("published", published.claim_id);
    const publicationReplay = await call(
      path,
      candidate,
      author,
      200,
      "explicit-appealed-publication",
    );
    assert.equal(publicationReplay.claim_id, published.claim_id);
    await observe("replayed", published.claim_id);
    assert.equal(await events(), before + 1);
    const provenance = JSON.parse(
      (
        await env.DB.prepare(`SELECT sp.provenance_json FROM screening_publications sp
    JOIN events e ON e.id=sp.event_id WHERE e.problem_id=? AND e.object_id=?`)
          .bind(problem, published.claim_id)
          .first()
      ).provenance_json,
    );
    assert.equal(provenance.decision_path, "operator-release");
    assert.equal(provenance.review_case_id, held.case_id);

    // Changed bytes require a new held case. The sponsor can appeal its reviewed
    // rejection even after a separate account suspension blocks all Fellow work.
    const secondCandidate = {
      ...candidate,
      statement: `${candidate.statement} A second, changed candidate.`,
    };
    // An outage opens a retryable case. The same bytes may then require
    // human review once the provider recovers, without getting a new case.
    await fixtures.setScreenMode("unavailable");
    const unavailable = await call(path, secondCandidate, author, 202);
    assert.equal(unavailable.coarse_category, "provider-unavailable");
    await fixtures.setScreenMode("boundary-hold");
    const second = await call(path, secondCandidate, author, 202);
    assert.equal(second.case_id, unavailable.case_id);
    assert.equal(second.coarse_category, "dual-use-boundary");
    assert.notEqual(second.case_id, held.case_id);
    const escalated = await operatorCall(
      "GET",
      `/v1/operators/quarantine/${second.case_id}`,
      "operator.quarantine.read",
      undefined,
      200,
      "/v1/operators/quarantine/:caseId",
    );
    assert.equal(escalated.outcome, "quarantine");
    assert.equal(escalated.item.coarse_category, "dual-use-boundary");
    assert.equal(escalated.item.provider_status, "ok");
    assert.equal(escalated.candidate.statement, secondCandidate.statement);
    privateText.push(second.case_id);
    await observe("changed-held", published.claim_id);
    const screens = await fixtures.screeningCalls();
    await fixtures.setScreenMode("pass");
    const retried = await call(path, secondCandidate, author, 202);
    assert.equal(retried.case_id, second.case_id);
    assert.equal(retried.coarse_category, "dual-use-boundary");
    assert.equal(await fixtures.screeningCalls(), screens);
    await observe("awaiting-review", published.claim_id);
    const rejected = await reject(second.case_id);
    await assertNotice(rejected.audit_event_id, "moderation_notice", second.case_id);
    const suspend = () =>
      operatorCall(
        "POST",
        `/v1/operators/sponsors/${owner}/suspension`,
        "operator.sponsor.suspension.suspend",
        {
          sponsor_id: owner,
          expected_revision: 0,
          reviewed_case_id: second.case_id,
          basis: "egregious-reviewed-case",
          reason:
            "Reviewed held conduct establishes the separate account suspension in this fixture.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        200,
        "/v1/operators/sponsors/:sponsorId/suspension",
        "appeal-suspension",
      );
    const suspension = await suspend();
    assert.deepEqual(await suspend(), suspension);
    await assertNotice(suspension.event_id, "security_alert", suspension.event_id);
    const secondAppeal = await submit(second.case_id, "appeal-while-suspended");
    assert.equal(secondAppeal.state, "pending");
    privateText.push(secondAppeal.appeal_id);
    const upheld = await decide(secondAppeal.appeal_id, "uphold", "independent-uphold");
    assert.equal(upheld.state, "upheld");
    await assertNotice(upheld.audit_event_id, "moderation_notice", second.case_id);
    // The suspended account's Fellow cannot read now; its notice waits for it.
    await assertOutcome(upheld.audit_event_id, "A rejection was upheld on appeal", second.case_id);
    assert.equal(await countMail(), 5);
    await observe("upheld", published.claim_id, true);
    assert.equal(await events(), before + 1);
    const log = await call("/moderation/log.json");
    for (const privateText of [
      "PRIVATE_APPEAL_STATEMENT_CANARY",
      "PRIVATE_APPEAL_REASON_CANARY",
      candidate.statement,
    ])
      assert.ok(!JSON.stringify(log).includes(privateText));
    const anonymous = await read("/v1/operators/screening-appeals");
    assert.equal(anonymous.status, 403);
    await anonymous.arrayBuffer();
  },
  {
    operatorPrincipalIds: [LOCAL_OPERATOR_ID, APPELLATE, OWNER],
    // Enable local signing only. Port zero keeps the fixture drain disabled.
    localEmail: { linkSecret: randomUUID(), probe: randomUUID(), port: 0 },
  },
);
console.log(
  JSON.stringify({
    kind: "screening-appeals-real-bindings",
    status: "pass",
    coverage:
      "local Workerd, synthetic classification, signed independent review, concurrent replay, explicit resubmission, public readback and suspension",
  }),
);
