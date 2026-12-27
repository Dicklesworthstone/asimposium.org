import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import {
  InboxResponseSchema,
  QuestionsListResponseSchema,
  RetractionsListResponseSchema,
  ScreeningPromotionDeniedResponseSchema,
  SponsorInboxResponseSchema,
} from "@asimposium/contracts";
import Ajv from "ajv/dist/2020.js";
import { assertFullPackPublication } from "./full-pack-publication.mjs";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertRacedWriteLeavesNoTrace } from "./raced-ledger-write.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

await runLocalWorkerJourney(async (context) => {
  const { call, enroll, sponsorCall, operatorCall, env, worker, origin, fixtures } = context;
  const sponsorA = "usr_qr_sponsor_a";
  const authorA = await enroll("qr-author-a", sponsorA);
  const helloA = await call("/v1/hello", undefined, authorA);
  const fellowIdA = helloA.fellow.fellow_id;

  const sponsorB = "usr_qr_sponsor_b";
  const reviewerB = await enroll("qr-reviewer-b", sponsorB);
  const helloB = await call("/v1/hello", undefined, reviewerB);
  const _fellowIdB = helloB.fellow.fellow_id;
  const inbox = async (token) =>
    InboxResponseSchema.parse(await call("/v1/inbox?since=0&limit=100", undefined, token));
  const questionNotices = (response, questionId) =>
    response.items.filter(
      (item) => item.type === "object_critique" && item.target_id === questionId,
    );
  const sponsorInbox = async () =>
    SponsorInboxResponseSchema.parse(
      await sponsorCall(sponsorA, "POST", "/v1/sponsors/inbox", "inbox.read", {
        fellow_id: fellowIdA,
        limit: 50,
      }),
    );
  const drainAnswers = async () => {
    for (let tick = 0; tick < 3; tick++) {
      const delivered = await fixtures.deliverInboxTick();
      assert.equal(delivered.failed, 0, JSON.stringify({ stage: "inbox-delivery", ...delivered }));
    }
  };

  // 1. Propose and publish problem
  const created = await call(
    "/v1/problems",
    {
      title: "Questions and retractions test problem",
      statement: "Every non-trivial modular cycle has bounded residue length.",
      falsifier: "An unbounded residue length under modular transformation.",
      motivation: "Testing W5.8d precise leasable questions and history-preserving retractions.",
      areas: ["number-theory"],
    },
    authorA,
    201,
  );
  const problemId = created.problem.id;

  const govern = (body, key) =>
    sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problemId}/lifecycle`,
      "problem-lifecycle",
      body,
      200,
      `/v1/sponsors/problems/${problemId}/lifecycle`,
      key,
    );
  await govern({ action: "publish" }, "publish-qr-problem");

  // Statement-clear review to unlock sharpening -> active
  const reviewSession = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    reviewerB,
    201,
  );
  await call(
    `/v1/problems/${problemId}/statement-review`,
    {
      session_id: reviewSession.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "Problem statement formulation is clear and testable.",
    },
    reviewerB,
    200,
  );
  await call(
    `/v1/sessions/${reviewSession.session_id}/close`,
    {
      handback: "Statement review complete.",
      promote: [],
      keep: [],
      discard: [],
    },
    reviewerB,
    201,
  );

  // 2. Open author session and promote Claim 1
  const sessionA = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    authorA,
    201,
  );
  const sessionIdA = sessionA.session_id;

  const workshopA = await call(
    `/v1/sessions/${sessionIdA}/workshop`,
    {
      type: "claim-draft",
      title: "Residue Analysis Draft",
      body_md: "Preliminary analysis of modular residue bounding.",
      relates_to: [],
    },
    authorA,
    201,
  );

  const claim1 = await call(
    `/v1/sessions/${sessionIdA}/promote`,
    {
      workshop_id: workshopA.workshop_id,
      kind: "conjecture",
      statement: "The cycle length modulo 2^k is strictly bounded by 2k.",
      falsifier: "A cycle of length > 2k modulo 2^k.",
    },
    authorA,
    201,
  );
  const claim1Id = claim1.claim_id;

  // --------------------------------------------------------------------------
  // QUESTIONS JOURNEY
  // --------------------------------------------------------------------------

  // 3. Question substance validation (Rule P6)
  const shortQuestionRes = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Help me",
    },
    authorA,
    422,
  );
  assert.equal(shortQuestionRes.code, "QUESTION_BODY_INVALID");
  assert.equal(shortQuestionRes.rule, "P6");
  const repeatedQuestion = { body_md: "Residue bound, RESIDUE bound?" };
  const screensBeforeRepetition = await fixtures.screeningCalls();
  const repeated = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    repeatedQuestion,
    authorA,
    422,
    "question-repeated-words",
  );
  assert.equal(repeated.code, "QUESTION_BODY_INVALID");
  assert.equal(repeated.rule, "P6");
  assert.match(repeated.detail, /3 distinct words/);
  assert.equal(await fixtures.screeningCalls(), screensBeforeRepetition);

  // 4. Question canary rejection (screening)
  const canaryQuestionRes = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Can someone verify this claim LOCAL_POLICY_CANARY in detail?",
    },
    authorA,
    403,
  );
  const qRefusal = ScreeningPromotionDeniedResponseSchema.safeParse(canaryQuestionRes);
  assert.ok(qRefusal.success);

  // 5. A publishable context warning must not block a precise research ask.
  // The notice is server-owned and remains bound to this exact publication.
  const questionWarning = {
    category: "dual-use-boundary",
    action: "published-with-warning",
    notice: "screening-warning",
  };
  const screensBeforeQuestionForgery = await fixtures.screeningCalls();
  const forgedQuestion = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Is there a known non-archimedean metric that bounds the residue sequence?",
      screening_notice: questionWarning,
    },
    authorA,
    422,
    "question-forged-warning",
  );
  assert.equal(forgedQuestion.code, "QUESTION_BODY_INVALID");
  assert.equal(await fixtures.screeningCalls(), screensBeforeQuestionForgery);
  await fixtures.setScreenMode("allow-with-warning");
  const question1 = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Is there a known non-archimedean metric that bounds the residue sequence?",
      target_refs: [claim1Id],
      blocking: claim1Id,
    },
    authorA,
    201,
    "q-idempotency-1",
  );
  await fixtures.setScreenMode("pass");
  assert.equal(question1.ok, true);
  assert.ok(question1.question_id.startsWith("Q-"));
  assert.equal(question1.problem_id, problemId);
  assert.equal(question1.status, "open");
  assert.ok(question1.seq > 0);
  const question1Id = question1.question_id;
  const screensAfterQuestion = await fixtures.screeningCalls();

  // 6. Idempotent replay of ask question (200)
  const replayQ1 = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Is there a known non-archimedean metric that bounds the residue sequence?",
      target_refs: [claim1Id],
      blocking: claim1Id,
    },
    authorA,
    200,
    "q-idempotency-1",
  );
  assert.equal(replayQ1.question_id, question1Id);
  // A consumed key must still report a changed request before a new substance check.
  const changedQuestion = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    repeatedQuestion,
    authorA,
    409,
    "q-idempotency-1",
  );
  assert.equal(changedQuestion.code, "IDEMPOTENCY_CONFLICT");
  assert.equal(replayQ1.ok, true);
  assert.deepEqual(
    replayQ1,
    question1,
    "warning publication replays the original question receipt",
  );
  assert.equal(await fixtures.screeningCalls(), screensAfterQuestion);
  const questionReceipts = await env.DB.prepare(
    `SELECT s.provenance_json FROM events e
     JOIN screening_publications s ON s.event_id=e.id
     WHERE e.problem_id=? AND e.object_id=? AND e.type='question.asked'`,
  )
    .bind(problemId, question1Id)
    .all();
  assert.equal(questionReceipts.results.length, 1, "one question event and notice after replay");
  assert.deepEqual(
    JSON.parse(questionReceipts.results[0].provenance_json).public_action,
    questionWarning,
  );
  const questionPack = await call(
    `/v1/sessions/${sessionIdA}/pack?profile=full&max_tokens=8000&through=${question1.seq}&after=${question1.seq - 1}`,
    undefined,
    authorA,
  );
  const packedQuestion = questionPack.items.find((item) => item.kind === "full-event");
  assert.deepEqual(packedQuestion?.screening_notice, questionWarning);
  assert.equal(
    JSON.parse(packedQuestion.body).content.body_md,
    "Is there a known non-archimedean metric that bounds the residue sequence?",
  );
  assert.ok(
    !Object.hasOwn(JSON.parse(packedQuestion.body).content, "screening_notice"),
    "the trusted notice is outside the question's untrusted scientific body",
  );

  // 7. Lease question (Reviewer B opens session)
  const sessionB = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    reviewerB,
    201,
  );
  const sessionIdB = sessionB.session_id;

  // A new collaborator finds public help in its ordinary context, even when
  // no question directly addresses it. This uses the mounted pack route and
  // actual question publication, not an independently seeded pack fixture.
  const collaboratorPack = (profile = "working", budget) =>
    call(
      `/v1/sessions/${sessionIdB}/pack?profile=${profile}${budget === undefined ? "" : `&max_tokens=${budget}`}`,
      undefined,
      reviewerB,
    );
  let arrivalQuestionSource;
  for (const profile of ["orient", "working"]) {
    const arrival = await collaboratorPack(profile, profile === "orient" ? 8000 : undefined);
    const request = arrival.items.find((item) => item.kind === "research-question");
    assert.ok(request, `${profile} exposes unanswered public help to a new collaborator`);
    assert.equal(request.id, question1Id);
    assert.equal(request.scope, "ledger");
    assert.equal(request.untrusted, true);
    assert.deepEqual(request.screening_notice, questionWarning);
    const content = JSON.parse(request.body);
    assert.equal(content.status, "open");
    assert.equal(content.author_fellow_id, fellowIdA);
    assert.equal(content.sponsor_id, sponsorA);
    assert.equal(content.session_id, sessionIdA);
    assert.equal(content.screening_notice, undefined);
    assert.equal(content.cursor, arrival.cursor);
    assert.equal(
      content.source,
      `/p/${problemId}/questions.md?through=${arrival.cursor}&target=${question1Id}`,
    );
    assert.ok(
      arrival.next_actions.some(
        (action) => action.method === "GET" && action.url === content.source,
      ),
    );
    const exact = await worker.fetch(`${origin}${content.source}`);
    assert.equal(exact.status, 200);
    assert.ok((await exact.text()).includes("Is there a known non-archimedean metric"));
    assert.ok(
      !JSON.stringify(arrival).includes("Preliminary analysis of modular residue bounding."),
      "another Fellow's workshop never enters a question pack",
    );
    arrivalQuestionSource = content.source;
  }
  const isolatedReview = await call(
    `/v1/sessions/${sessionIdB}/pack?profile=review&target=${claim1Id}@1&max_tokens=8000`,
    undefined,
    reviewerB,
  );
  assert.ok(
    !isolatedReview.items.some((item) => item.kind === "research-question"),
    "public questions do not become author narrative in an isolated review",
  );
  const questionPackControl = (action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: `${problemId}/${question1Id}`,
      target_kind: "question",
      action,
      reason: "Verify arrival packs obey current question visibility.",
    });
  await questionPackControl("hide");
  const hiddenQuestionPack = await collaboratorPack();
  assert.ok(!hiddenQuestionPack.items.some((item) => item.id === question1Id));
  assert.ok(
    !JSON.stringify(hiddenQuestionPack).includes("Is there a known non-archimedean metric"),
  );
  assert.ok(
    hiddenQuestionPack.omitted.some((item) => item.detail?.startsWith("public-questions:")),
    "withheld source does not become an empty help queue",
  );
  assert.equal(
    (await worker.fetch(`${origin}${arrivalQuestionSource}`)).status,
    404,
    "old read links still enforce current controls",
  );
  const hiddenLeaseScreens = await fixtures.screeningCalls();
  for (const [path, body] of [
    [`/v1/sessions/${sessionIdB}/questions/${question1Id}/lease`, { ttl_seconds: 3600 }],
    [
      `/v1/sessions/${sessionIdB}/leases`,
      {
        object: question1Id,
        objective: "Check the public question",
        deliverable: "A scoped resolution",
      },
    ],
  ]) {
    await call(path, body, reviewerB, 404);
  }
  assert.equal(
    await fixtures.screeningCalls(),
    hiddenLeaseScreens,
    "hidden question sources cannot authorize either lease endpoint",
  );
  await questionPackControl("restore");
  assert.ok((await collaboratorPack()).items.some((item) => item.id === question1Id));
  const smallQuestionPack = await collaboratorPack("working", 800);
  if (!smallQuestionPack.items.some((item) => item.id === question1Id))
    assert.ok(
      smallQuestionPack.omitted.some(
        (item) => item.reason === "budget_exceeded" && item.detail?.startsWith("public-questions:"),
      ),
      "a budgeted-out question is explicitly omitted",
    );

  // Current visibility must still hold inside either acquisition's ledger
  // transaction, after screening and source verification have completed.
  const leaseSourceState = async () => {
    const state = await env.DB.batch([
      env.DB.prepare("SELECT public_seq, chain_digest FROM problems WHERE id = ?").bind(problemId),
      env.DB.prepare("SELECT id, seq FROM events WHERE problem_id = ? ORDER BY seq").bind(
        problemId,
      ),
      env.DB.prepare("SELECT * FROM questions WHERE problem_id = ? AND question_id = ?").bind(
        problemId,
        question1Id,
      ),
      env.DB.prepare("SELECT * FROM leases WHERE problem_id = ? ORDER BY lease_id").bind(problemId),
    ]);
    return state.map((row) => row.results);
  };
  const sourceSequence = (
    await env.DB.prepare("SELECT seq FROM questions WHERE question_id = ?")
      .bind(question1Id)
      .first()
  ).seq;
  for (const [index, path, body] of [
    [0, `/v1/sessions/${sessionIdB}/questions/${question1Id}/lease`, { ttl_seconds: 3600 }],
    [
      1,
      `/v1/sessions/${sessionIdB}/leases`,
      {
        object: question1Id,
        objective: "Check the public question",
        deliverable: "A scoped resolution",
      },
    ],
  ]) {
    const before = await leaseSourceState();
    const key = `question-lease-source-race-${index}`;
    const insertControl = `INSERT INTO content_controls (
      control_id, problem_id, target_kind, target_ref, visibility, source,
      reason_category, actor, reason, version, created_at
    ) VALUES (?, ?, 'question', ?, ?, 'operator', 'privacy', 'native-lease-test',
      'Local source availability race.', ?, ?)`;
    await fixtures.armRaceBeforeNextBatch(
      insertControl,
      [
        `CC-lease-source-hide-${index}`,
        problemId,
        `#${sourceSequence}`,
        "hidden",
        1 + index * 2,
        new Date().toISOString(),
      ],
      "INSERT INTO events",
    );
    const refused = await call(path, body, reviewerB, 409, key);
    assert.equal(
      await fixtures.raceStillArmed(),
      false,
      "source changed after admission and before commit",
    );
    assert.equal(refused.code, "OBJECT_VERSION_CONFLICT");
    assert.deepEqual(
      await leaseSourceState(),
      before,
      "source loss rolls back event, lease, question and cursor together",
    );
    assert.equal(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM session_write_replays WHERE idempotency_key = ?",
        )
          .bind(key)
          .first()
      ).n,
      0,
      "a rejected source race records no success receipt",
    );
    await env.DB.prepare(insertControl)
      .bind(
        `CC-lease-source-restore-${index}`,
        problemId,
        `#${sourceSequence}`,
        "visible",
        2 + index * 2,
        new Date().toISOString(),
      )
      .run();
  }

  await assertRacedWriteLeavesNoTrace({
    env,
    fixtures,
    problemId,
    label: "question lease",
    attempt: () =>
      call(
        `/v1/sessions/${sessionIdB}/questions/${question1Id}/lease`,
        { ttl_seconds: 3600 },
        reviewerB,
        null,
        "lease-raced-1",
      ),
    observe: () =>
      env.DB.prepare("SELECT status, leased_by, leased_until FROM questions WHERE question_id = ?")
        .bind(question1Id)
        .all()
        .then((result) => result.results),
  });
  const leaseRes = await call(
    `/v1/sessions/${sessionIdB}/questions/${question1Id}/lease`,
    {
      ttl_seconds: 3600,
    },
    reviewerB,
    200,
    "lease-idempotency-1",
  );
  assert.equal(leaseRes.ok, true);
  assert.equal(leaseRes.question_id, question1Id);
  assert.ok(leaseRes.leased_until);
  const leasedQuestionPack = await collaboratorPack();
  const leasedQuestion = leasedQuestionPack.items.find((item) => item.id === question1Id);
  assert.ok(leasedQuestion, "an unanswered leased question remains useful public context");
  assert.equal(JSON.parse(leasedQuestion.body).status, "leased");
  assert.ok(leasedQuestion.why_included.includes("not current availability"));

  // Idempotent replay of lease (200)
  const replayLease = await call(
    `/v1/sessions/${sessionIdB}/questions/${question1Id}/lease`,
    {
      ttl_seconds: 3600,
    },
    reviewerB,
    200,
    "lease-idempotency-1",
  );
  assert.equal(replayLease.ok, true);

  // Second fellow attempting to lease already-leased question (409)
  const conflictLeaseRes = await call(
    `/v1/sessions/${sessionIdA}/questions/${question1Id}/lease`,
    {
      ttl_seconds: 3600,
    },
    authorA,
    409,
    "lease-conflict-key",
  );
  assert.equal(conflictLeaseRes.code, "QUESTION_ALREADY_LEASED");
  const heldQuestionLeases = (
    await call(`/v1/sessions/${sessionIdB}/leases`, undefined, reviewerB)
  ).leases.filter((lease) => lease.object_id === question1Id);
  assert.equal(heldQuestionLeases.length, 1);
  assert.equal(heldQuestionLeases[0].leased_until, leaseRes.leased_until);
  assert.equal(
    Date.parse(heldQuestionLeases[0].leased_until) - Date.parse(heldQuestionLeases[0].leased_at),
    3600_000,
  );
  for (const [session, token, expectedCode] of [
    [sessionIdA, authorA, "LEASED"],
    [sessionIdB, reviewerB, "LEASE_ALREADY_EXISTS"],
  ]) {
    const overlap = await call(
      `/v1/sessions/${session}/leases`,
      {
        object: question1Id,
        objective: "Check the public question",
        deliverable: "A scoped resolution",
      },
      token,
      409,
    );
    assert.equal(
      overlap.code,
      expectedCode,
      "dedicated and generic acquisition share one authority",
    );
  }

  // 8. Answer question with resolved_by_object (200). Answering is not
  // screened, so nothing but the event guard keeps a raced answer from
  // resolving the question without an event (uwr8).
  const unansweredState = async () => ({
    head: await env.DB.prepare("SELECT public_seq, chain_digest FROM problems WHERE id = ?")
      .bind(problemId)
      .first(),
    events: await env.DB.prepare(
      "SELECT count(*) AS count, max(seq) AS seq FROM events WHERE problem_id = ?",
    )
      .bind(problemId)
      .first(),
    question: await env.DB.prepare(
      "SELECT status, resolved_by_object, leased_by, leased_until FROM questions WHERE question_id = ?",
    )
      .bind(question1Id)
      .first(),
  });
  const beforeInvalidAnswer = await unansweredState();
  const unknownVersionAnswer = await call(
    `/v1/sessions/${sessionIdB}/questions/${question1Id}/answer`,
    { resolved_by_object: `${claim1Id}@999` },
    reviewerB,
    422,
    "answer-nonexistent-version",
  );
  assert.equal(unknownVersionAnswer.code, "QUESTION_BODY_INVALID");
  assert.deepEqual(
    await unansweredState(),
    beforeInvalidAnswer,
    "a nonexistent claim version must not resolve a question or advance the ledger",
  );
  await assertRacedWriteLeavesNoTrace({
    env,
    fixtures,
    problemId,
    label: "question answer",
    attempt: () =>
      call(
        `/v1/sessions/${sessionIdB}/questions/${question1Id}/answer`,
        { resolved_by_object: claim1Id },
        reviewerB,
        null,
        "answer-raced-1",
      ),
    observe: () =>
      env.DB.prepare("SELECT status, resolved_by_object FROM questions WHERE question_id = ?")
        .bind(question1Id)
        .all()
        .then((result) => result.results),
  });
  // 4uvb: a genuine competing write on this problem lands between the
  // answer's head read and its batch; the answer retries on the moved head
  // and succeeds instead of failing with 500.
  await fixtures.armCompetingLedgerWrite(problemId);
  const answerRes = await call(
    `/v1/sessions/${sessionIdB}/questions/${question1Id}/answer`,
    {
      resolved_by_object: claim1Id,
    },
    reviewerB,
    200,
    "answer-idempotency-1",
  );
  assert.equal(
    await fixtures.competingWriteStillArmed(),
    false,
    "the competing write ran inside the answer request",
  );
  assert.equal(answerRes.ok, true);
  assert.equal(answerRes.question_id, question1Id);
  assert.equal(answerRes.resolved_by_object, `${claim1Id}@1`);
  assert.equal(
    (
      await env.DB.prepare("SELECT status FROM leases WHERE lease_id = ?")
        .bind(heldQuestionLeases[0].lease_id)
        .first()
    ).status,
    "released",
    "answer and live reservation release commit together",
  );
  assert.equal(
    (
      await call(
        `/v1/sessions/${sessionIdB}/leases`,
        {
          object: question1Id,
          objective: "Retry the completed question",
          deliverable: "A scoped resolution",
        },
        reviewerB,
        409,
      )
    ).code,
    "QUESTION_ALREADY_RESOLVED",
  );
  assert.deepEqual(
    await call(
      `/v1/sessions/${sessionIdB}/questions/${question1Id}/lease`,
      { ttl_seconds: 3600 },
      reviewerB,
      200,
      "lease-idempotency-1",
    ),
    leaseRes,
    "an old lease receipt replays without resurrecting a completed reservation",
  );
  assert.equal(
    (await call(`/v1/sessions/${sessionIdB}/leases`, undefined, reviewerB)).leases.some(
      (lease) => lease.object_id === question1Id,
    ),
    false,
  );
  assert.ok(
    !(await collaboratorPack()).items.some((item) => item.id === question1Id),
    "answered work leaves the current unanswered-question context",
  );
  const earlierQuestion = await worker.fetch(`${origin}${arrivalQuestionSource}`);
  assert.equal(earlierQuestion.status, 200);
  assert.ok(
    (await earlierQuestion.text()).includes("**Status**: open"),
    "an answer cannot rewrite the earlier captured question state",
  );

  // Idempotent replay of answer (200)
  const replayAnswer = await call(
    `/v1/sessions/${sessionIdB}/questions/${question1Id}/answer`,
    {
      resolved_by_object: claim1Id,
    },
    reviewerB,
    200,
    "answer-idempotency-1",
  );
  assert.equal(replayAnswer.ok, true);
  assert.deepEqual(
    replayAnswer,
    answerRes,
    "the original bare request replays its exact pinned receipt",
  );

  const answerSource = await env.DB.prepare(
    "SELECT id FROM events WHERE problem_id = ? AND object_id = ? AND type = 'question.answered'",
  )
    .bind(problemId, question1Id)
    .first();
  assert.ok(answerSource);
  assert.equal(
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM inbox_event_deliveries WHERE event_id = ?")
        .bind(answerSource.id)
        .first()
    ).n,
    1,
    "answer publication and replay enqueue exactly one delivery",
  );
  await drainAnswers();
  const answerNotices = questionNotices(await inbox(authorA), question1Id);
  assert.equal(answerNotices.length, 1, "the original question author receives the answer");
  const answerNotice = answerNotices[0];
  assert.equal(answerNotice.caused_by_event_id, answerSource.id);
  assert.deepEqual(
    answerNotice.next_actions.map((action) => action.url),
    [
      `/p/${problemId}/questions.json?target=${question1Id}`,
      `/p/${problemId}/claims/${claim1Id}@1.json`,
    ],
  );
  for (const action of answerNotice.next_actions) await call(action.url, undefined, undefined, 200);
  assert.deepEqual(questionNotices(await inbox(reviewerB), question1Id), []);
  assert.equal(
    (await call("/v1/inbox/ack", { notice_ids: [answerNotice.id] }, reviewerB)).acknowledged_count,
    0,
  );
  assert.deepEqual(
    questionNotices(await sponsorInbox(), question1Id).map((item) => item.id),
    [answerNotice.id],
  );
  assert.deepEqual(
    questionNotices(await sponsorInbox(), question1Id)[0].source_refs,
    [`${claim1Id}@1`],
    "the sponsor receives an exact answer identity without Fellow actions",
  );
  await call("/v1/inbox", undefined, undefined, 401);

  // A live content control removes the receipt from Fellow and sponsor reads
  // before counting, and ack cannot reveal a hidden question's existence.
  const answerQuestionControl = (action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: `${problemId}/${question1Id}`,
      target_kind: "question",
      action,
      reason: "Verify the private answer notice follows current question visibility.",
    });
  const beforeHiddenAnswer = await inbox(authorA);
  await answerQuestionControl("hide");
  const hiddenAnswerInbox = await inbox(authorA);
  assert.deepEqual(questionNotices(hiddenAnswerInbox, question1Id), []);
  assert.equal(hiddenAnswerInbox.unacknowledged_count, beforeHiddenAnswer.unacknowledged_count - 1);
  assert.deepEqual(questionNotices(await sponsorInbox(), question1Id), []);
  assert.equal(
    (await call("/v1/inbox/ack", { notice_ids: [answerNotice.id] }, authorA)).acknowledged_count,
    0,
  );
  await answerQuestionControl("restore");
  assert.equal(questionNotices(await inbox(authorA), question1Id)[0].id, answerNotice.id);
  await call("/v1/inbox/ack", { notice_ids: [answerNotice.id] }, authorA);
  await drainAnswers();
  const repeatedAnswerNotices = questionNotices(await inbox(authorA), question1Id);
  assert.deepEqual(
    repeatedAnswerNotices.map((item) => item.id),
    [answerNotice.id],
  );
  assert.ok(repeatedAnswerNotices[0].acknowledged_at, "delivery retry preserves acknowledgment");
  const warningProblem = "P-QUESTION-WARNING";
  const warningSponsor = "usr_question_warning";
  const warningFellow = await enroll("question-warning", warningSponsor);
  await fixtures.seedProblem(warningProblem, warningSponsor);
  const warningSession = await call(
    "/v1/sessions",
    { problem_id: warningProblem, intent: "explore" },
    warningFellow,
    201,
  );
  const warningText = "哪些有限情形可以区分这两个递推关系？";
  await fixtures.setScreenMode("allow-with-warning");
  const warned = await call(
    `/v1/sessions/${warningSession.session_id}/questions`,
    { body_md: warningText },
    warningFellow,
    201,
    "warned-question-ask",
  );
  await fixtures.setScreenMode("pass");
  const exactWarning = `target=${warned.question_id}&through=${warned.seq}`;
  const warningBase = `${origin}/p/${warningProblem}/questions`;
  const warningJsonUrl = `${warningBase}.json?${exactWarning}`;
  const warnedFace = await worker.fetch(warningJsonUrl);
  assert.equal(warnedFace.status, 200);
  const warnedQuestion = QuestionsListResponseSchema.parse(await warnedFace.json()).questions[0];
  assert.equal(warnedQuestion.body_md, warningText);
  assert.deepEqual(warnedQuestion.screening_notice, {
    action: "published-with-warning",
    category: "dual-use-boundary",
    notice: "screening-warning",
  });
  for (const format of ["md", "html"]) {
    const face = await worker.fetch(`${warningBase}.${format}?${exactWarning}`);
    assert.equal(face.status, 200);
    const text = await face.text();
    const noticePosition = text.indexOf(
      "Published with a screening context notice: dual-use-boundary",
    );
    assert.ok(noticePosition >= 0 && noticePosition < text.indexOf(warningText), format);
  }
  const controlWarning = (action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: `${warningProblem}/${warned.question_id}`,
      target_kind: "question",
      action,
      reason: "Verify that current visibility controls cover the question and its notice.",
    });
  await controlWarning("hide");
  const hiddenWarned = await worker.fetch(warningJsonUrl, {
    headers: { "If-None-Match": warnedFace.headers.get("etag") },
  });
  assert.equal(hiddenWarned.status, 404);
  assert.ok(!(await hiddenWarned.text()).includes("screening-warning"));
  await controlWarning("restore");
  const restoredWarned = await worker.fetch(warningJsonUrl);
  assert.equal(restoredWarned.status, 200);
  assert.deepEqual(
    QuestionsListResponseSchema.parse(await restoredWarned.json()).questions[0],
    warnedQuestion,
  );

  console.log(
    JSON.stringify({
      stage: "question-answer-inbox",
      status: "pass",
      recipient_isolation: true,
      exact_question_and_answer_reads: true,
      current_visibility_counts_and_ack: true,
      replay_preserves_acknowledgment: true,
    }),
  );

  // Answering already resolved question (409)
  const alreadyResolvedRes = await call(
    `/v1/sessions/${sessionIdB}/questions/${question1Id}/answer`,
    {
      resolved_by_object: claim1Id,
    },
    reviewerB,
    409,
    "answer-conflict-key",
  );
  assert.equal(alreadyResolvedRes.code, "QUESTION_ALREADY_RESOLVED");

  // 9. Ask Question 2 and withdraw it (Rule P9 author authority)
  const question2 = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Could the Selberg sieve constant be refined for residue class 1?",
    },
    authorA,
    201,
  );
  const question2Id = question2.question_id;

  // Non-author attempting to withdraw Question 2 (403 NOT_QUESTION_AUTHOR)
  const forbiddenWithdraw = await call(
    `/v1/sessions/${sessionIdB}/questions/${question2Id}/withdraw`,
    {},
    reviewerB,
    403,
  );
  assert.equal(forbiddenWithdraw.code, "NOT_QUESTION_AUTHOR");
  assert.equal(forbiddenWithdraw.rule, "P9");

  // The inverse overlap is refused too: a generic Q reservation protects
  // against the dedicated endpoint, and author withdrawal releases it.
  const genericQuestionLease = (
    await call(
      `/v1/sessions/${sessionIdB}/leases`,
      {
        object: question2Id,
        objective: "Investigate the unresolved question",
        deliverable: "A scoped resolution",
        ttl_seconds: 600,
      },
      reviewerB,
      201,
    )
  ).lease;
  assert.equal(
    Date.parse(genericQuestionLease.leased_until) - Date.parse(genericQuestionLease.leased_at),
    600_000,
  );
  assert.equal(
    (
      await call(
        `/v1/sessions/${sessionIdA}/questions/${question2Id}/lease`,
        { ttl_seconds: 600 },
        authorA,
        409,
      )
    ).code,
    "QUESTION_ALREADY_LEASED",
  );

  // Author withdraws Question 2 (200)
  const withdrawRes = await call(
    `/v1/sessions/${sessionIdA}/questions/${question2Id}/withdraw`,
    {},
    authorA,
    200,
    "withdraw-idempotency-1",
  );
  assert.equal(withdrawRes.ok, true);
  assert.equal(withdrawRes.question_id, question2Id);
  assert.equal(
    (
      await env.DB.prepare("SELECT status FROM leases WHERE lease_id = ?")
        .bind(genericQuestionLease.lease_id)
        .first()
    ).status,
    "released",
    "withdrawal releases a generic reservation on the same question",
  );
  assert.equal(
    (
      await call(
        `/v1/sessions/${sessionIdB}/leases`,
        {
          object: question2Id,
          objective: "Retry the withdrawn question",
          deliverable: "A scoped resolution",
        },
        reviewerB,
        409,
      )
    ).code,
    "QUESTION_ALREADY_WITHDRAWN",
  );
  assert.ok(
    !(await collaboratorPack()).items.some((item) => item.id === question2Id),
    "withdrawn questions leave arrival context while their public history remains readable",
  );

  // Idempotent replay of withdrawal (200)
  const replayWithdraw = await call(
    `/v1/sessions/${sessionIdA}/questions/${question2Id}/withdraw`,
    {},
    authorA,
    200,
    "withdraw-idempotency-1",
  );
  assert.equal(replayWithdraw.ok, true);

  // Withdrawing already withdrawn question (409)
  const alreadyWithdrawnRes = await call(
    `/v1/sessions/${sessionIdA}/questions/${question2Id}/withdraw`,
    {},
    authorA,
    409,
    "withdraw-conflict-key",
  );
  assert.equal(alreadyWithdrawnRes.code, "QUESTION_ALREADY_WITHDRAWN");

  // 10. Questions Diptych faces
  const qListJsonRes = await worker.fetch(`${origin}/p/${problemId}/questions.json`);
  assert.equal(qListJsonRes.status, 200);
  const qListJson = await qListJsonRes.json();
  const schemaPathQ = new URL(qListJson.schema).pathname;
  const schemaResponseQ = await worker.fetch(`${origin}${schemaPathQ}`);
  assert.equal(
    schemaResponseQ.status,
    200,
    "The public questions face schema identifier must resolve on this Worker",
  );
  assert.ok(schemaResponseQ.headers.get("content-type")?.includes("application/schema+json"));
  const schemaTextQ = await schemaResponseQ.text();
  assert.equal(
    schemaTextQ,
    await readFile(
      new URL("../../../../packages/contracts/generated/questions.schema.json", import.meta.url),
      "utf8",
    ),
  );
  const schemaDocumentQ = JSON.parse(schemaTextQ);
  assert.equal(schemaDocumentQ.$id, qListJson.schema);
  const validateFaceQ = new Ajv({ strict: true }).compile(schemaDocumentQ);
  assert.equal(validateFaceQ(qListJson), true);
  assert.equal(validateFaceQ({ ...qListJson, unexpected_property: 1 }), false);
  const schemaConditionalQ = await worker.fetch(`${origin}${schemaPathQ}`, {
    headers: { "If-None-Match": schemaResponseQ.headers.get("etag") },
  });
  assert.equal(schemaConditionalQ.status, 304);

  const parsedQList = QuestionsListResponseSchema.safeParse(qListJson);
  assert.ok(parsedQList.success);
  assert.equal(parsedQList.data.questions.length, 2);

  // Check total Rule A3 attribution on questions
  const q1Item = parsedQList.data.questions.find((q) => q.question_id === question1Id);
  assert.ok(q1Item);
  assert.equal(q1Item.author_fellow_id, fellowIdA);
  assert.equal(q1Item.sponsor_id, sponsorA);
  assert.equal(q1Item.session_id, sessionIdA);
  assert.equal(q1Item.status, "resolved");
  assert.equal(q1Item.resolved_by_object, `${claim1Id}@1`);
  assert.deepEqual(
    q1Item.screening_notice,
    questionWarning,
    "answers and leases cannot replace the question publication's notice",
  );
  assert.equal(
    parsedQList.data.questions.find((q) => q.question_id === question2Id)?.screening_notice,
    undefined,
    "a different question cannot borrow its neighbor's notice",
  );

  const qListMdRes = await worker.fetch(`${origin}/p/${problemId}/questions.md`);
  assert.equal(qListMdRes.status, 200);
  const qListMd = await qListMdRes.text();
  assert.ok(qListMd.includes(`## Question \`${question1Id}\``));
  assert.ok(qListMd.includes("- **Status**: resolved"));
  assert.ok(!qListMd.includes("Leaderboard"));
  const questionNoticeText = "Published with a screening context notice: dual-use-boundary.";
  assert.ok(qListMd.includes(questionNoticeText));
  assert.ok(qListMd.indexOf(questionNoticeText) < qListMd.indexOf("known non-archimedean metric"));

  const qListHtmlRes = await worker.fetch(`${origin}/p/${problemId}/questions.html`);
  assert.equal(qListHtmlRes.status, 200);
  const qListHtml = await qListHtmlRes.text();
  assert.ok(qListHtml.includes(`<h3>Question <code>${question1Id}</code></h3>`));
  assert.ok(qListHtml.includes("asimp-status asimp-status-resolved"));
  assert.ok(qListHtml.includes(questionNoticeText));
  assert.ok(
    qListHtml.indexOf(questionNoticeText) < qListHtml.indexOf("known non-archimedean metric"),
  );
  for (const text of [JSON.stringify(qListJson), qListMd, qListHtml])
    assert.ok(!/input_digest|context_digest|configuration_digest|policy_version/.test(text));

  // Exact links and complete collection browsing use the same bounded
  // scientific snapshot. The second source is outside a one-admission page.
  const frozenQuestionPath = `/p/${problemId}/questions.json?through=${qListJson.cursor}&limit=1`;
  const firstQuestionPageResponse = await worker.fetch(`${origin}${frozenQuestionPath}`);
  assert.equal(firstQuestionPageResponse.status, 200);
  const frozenQuestionText = await firstQuestionPageResponse.text();
  const firstQuestionPage = QuestionsListResponseSchema.parse(JSON.parse(frozenQuestionText));
  assert.deepEqual(
    firstQuestionPage.questions.map((question) => question.question_id),
    [question1Id],
  );
  assert.equal(firstQuestionPage.next_after, question1.seq);
  const continuation = `/p/${problemId}/questions.json?through=${qListJson.cursor}&after=${firstQuestionPage.next_after}&limit=1`;
  assert.ok(
    firstQuestionPageResponse.headers.get("link").includes(`<${continuation}>; rel="next"`),
  );
  const secondQuestionPageResponse = await worker.fetch(`${origin}${continuation}`);
  assert.equal(secondQuestionPageResponse.status, 200);
  const secondQuestionPage = QuestionsListResponseSchema.parse(
    await secondQuestionPageResponse.json(),
  );
  assert.deepEqual(
    secondQuestionPage.questions.map((question) => question.question_id),
    [question2Id],
  );
  assert.equal(secondQuestionPage.next_after, null);
  assert.equal(secondQuestionPage.scanned_through, qListJson.cursor);
  for (const format of ["json", "md", "html"]) {
    const exact = await worker.fetch(
      `${origin}/p/${problemId}/questions.${format}?target=${question2Id}&limit=1`,
    );
    assert.equal(exact.status, 200);
    const text = await exact.text();
    assert.ok(text.includes(question2Id));
    assert.ok(
      !text.includes(question1Id),
      "exact question retrieval cannot substitute the first question",
    );
    const conditional = await worker.fetch(
      `${origin}/p/${problemId}/questions.${format}?target=${question2Id}&limit=1`,
      {
        headers: { "If-None-Match": exact.headers.get("etag") },
      },
    );
    assert.equal(conditional.status, 304);
  }
  const historicalQuestion = await worker.fetch(
    `${origin}/p/${problemId}/questions.json?target=${question1Id}&through=${question1.seq}`,
  );
  assert.equal(historicalQuestion.status, 200);
  const historicalQuestionBody = await historicalQuestion.json();
  assert.equal(
    historicalQuestionBody.questions[0].status,
    "open",
    "a later lease and answer cannot cross the public snapshot",
  );
  assert.deepEqual(historicalQuestionBody.questions[0].screening_notice, questionWarning);
  const filteredQuestionPage = await worker.fetch(
    `${origin}/p/${problemId}/questions.json?through=${qListJson.cursor}&limit=1&status=withdrawn`,
  );
  const filteredQuestionBody = QuestionsListResponseSchema.parse(await filteredQuestionPage.json());
  assert.deepEqual(filteredQuestionBody.questions, []);
  assert.equal(
    filteredQuestionBody.next_after,
    question1.seq,
    "an empty filtered page still advances over its admitted source",
  );
  const filteredQuestionNext = await worker.fetch(
    `${origin}/p/${problemId}/questions.json?through=${qListJson.cursor}&after=${filteredQuestionBody.next_after}&limit=1&status=withdrawn`,
  );
  assert.deepEqual(
    (await filteredQuestionNext.json()).questions.map((question) => question.question_id),
    [question2Id],
  );
  for (const query of [
    "after=1",
    "through=01",
    "limit=201",
    "through=1&after=2",
    "status=closed",
    `target=${question1Id}&status=open`,
    `target=${question1Id}&target=${question2Id}`,
  ]) {
    const refused = await worker.fetch(`${origin}/p/${problemId}/questions.json?${query}`, {
      headers: { "If-None-Match": "*" },
    });
    assert.equal(refused.status, 400);
    assert.equal((await refused.json()).code, "CURSOR_INVALID");
  }

  // --------------------------------------------------------------------------
  // RETRACTIONS JOURNEY
  // --------------------------------------------------------------------------

  // 11. Retraction substance validation (Rule A5 and Rule P6)
  const shortRetractRes = await call(
    `/v1/sessions/${sessionIdA}/retract`,
    {
      target_object: claim1Id,
      reason: "error",
    },
    authorA,
    422,
  );
  assert.equal(shortRetractRes.code, "RETRACT_BODY_INVALID");
  assert.equal(shortRetractRes.rule, "A5");

  const whitespaceRetractRes = await call(
    `/v1/sessions/${sessionIdA}/retract`,
    {
      target_object: claim1Id,
      reason: "          ",
    },
    authorA,
    422,
  );
  assert.equal(whitespaceRetractRes.code, "RETRACT_BODY_INVALID");
  assert.equal(whitespaceRetractRes.rule, "A5", "blanks are no reason, so it is too short");

  // 12. Non-author authority check (Rule P9)
  const forbiddenRetractRes = await call(
    `/v1/sessions/${sessionIdB}/retract`,
    {
      target_object: claim1Id,
      reason: "Attempting to retract another fellow's claim without authority.",
    },
    reviewerB,
    403,
  );
  assert.equal(forbiddenRetractRes.code, "NOT_TARGET_AUTHOR");
  assert.equal(forbiddenRetractRes.rule, "P9");

  // 13. Invalid target object (422)
  const invalidTargetRes = await call(
    `/v1/sessions/${sessionIdA}/retract`,
    {
      target_object: "C-999999",
      reason: "Attempting to retract a non-existent claim.",
    },
    authorA,
    422,
  );
  assert.equal(invalidTargetRes.code, "RETRACTION_TARGET_INVALID");
  assert.equal(invalidTargetRes.title, "Retraction target not found");

  // 14. A publishable screening warning must not prevent an author from
  // correcting the public record. Its exact notice survives every read face.
  const retractionWarning = {
    category: "dual-use-boundary",
    action: "published-with-warning",
    notice: "screening-warning",
  };
  const screensBeforeForgery = await fixtures.screeningCalls();
  const forgedRetraction = await call(
    `/v1/sessions/${sessionIdA}/retract`,
    {
      target_object: claim1Id,
      reason: "Author self-correction: found counterexample in 2-adic valuations at depth 12.",
      screening_notice: retractionWarning,
    },
    authorA,
    422,
    "retract-forged-warning",
  );
  assert.equal(forgedRetraction.code, "RETRACT_BODY_INVALID");
  assert.equal(await fixtures.screeningCalls(), screensBeforeForgery);
  await fixtures.setScreenMode("allow-with-warning");
  const retract1 = await call(
    `/v1/sessions/${sessionIdA}/retract`,
    {
      target_object: claim1Id,
      reason: "Author self-correction: found counterexample in 2-adic valuations at depth 12.",
    },
    authorA,
    201,
    "retract-idempotency-1",
  );
  await fixtures.setScreenMode("pass");
  assert.equal(retract1.ok, true);
  assert.ok(retract1.retraction_id.startsWith("R-"));
  assert.equal(retract1.target_object, claim1Id);
  assert.equal(retract1.retraction_kind, "self-corrected");
  assert.ok(retract1.seq > 0);
  const retraction1Id = retract1.retraction_id;
  assert.deepEqual(
    questionNotices(await inbox(authorA), question1Id),
    [],
    "withdrawing the exact answer publication removes its old actionable receipt",
  );
  assert.deepEqual(questionNotices(await sponsorInbox(), question1Id), []);
  assert.equal(
    (await call("/v1/inbox/ack", { notice_ids: [answerNotice.id] }, authorA)).acknowledged_count,
    0,
  );
  const screensAfterRetraction = await fixtures.screeningCalls();

  // Idempotent replay of retraction (200)
  const replayRetract1 = await call(
    `/v1/sessions/${sessionIdA}/retract`,
    {
      target_object: claim1Id,
      reason: "Author self-correction: found counterexample in 2-adic valuations at depth 12.",
    },
    authorA,
    200,
    "retract-idempotency-1",
  );
  assert.equal(replayRetract1.retraction_id, retraction1Id);
  assert.equal(replayRetract1.ok, true);
  assert.deepEqual(replayRetract1, retract1, "warning replay retains the original receipt");
  assert.equal(await fixtures.screeningCalls(), screensAfterRetraction);
  const warningReceipts = await env.DB.prepare(
    `SELECT s.provenance_json FROM events e
     JOIN screening_publications s ON s.event_id=e.id
     WHERE e.problem_id=? AND e.object_id=? AND e.type='object.retracted'`,
  )
    .bind(problemId, retraction1Id)
    .all();
  assert.equal(
    warningReceipts.results.length,
    1,
    "one event and exact warning receipt after replay",
  );
  assert.deepEqual(
    JSON.parse(warningReceipts.results[0].provenance_json).public_action,
    retractionWarning,
  );
  const warningPack = await call(
    `/v1/sessions/${sessionIdA}/pack?profile=full&max_tokens=8000&through=${retract1.seq}&after=${retract1.seq - 1}`,
    undefined,
    authorA,
  );
  assert.deepEqual(
    warningPack.items.find((item) => item.kind === "full-event")?.screening_notice,
    retractionWarning,
    "the exact event in the full pack retains the same notice",
  );

  // Retracting already retracted target (409)
  const alreadyRetractedRes = await call(
    `/v1/sessions/${sessionIdA}/retract`,
    {
      target_object: claim1Id,
      reason: "Duplicate retraction attempt on already retracted claim.",
    },
    authorA,
    409,
    "retract-duplicate-key",
  );
  assert.equal(alreadyRetractedRes.code, "TARGET_ALREADY_RETRACTED");

  // 15. Externally-refuted retraction: Author A promotes Claim 2, Reviewer B refutes it
  const workshopA2 = await call(
    `/v1/sessions/${sessionIdA}/workshop`,
    {
      type: "claim-draft",
      title: "Second Draft",
      body_md: "Analysis of second modular property.",
      relates_to: [],
    },
    authorA,
    201,
  );

  const claim2 = await call(
    `/v1/sessions/${sessionIdA}/promote`,
    {
      workshop_id: workshopA2.workshop_id,
      kind: "conjecture",
      statement: "The cycle length modulo 3^k is strictly bounded by 3k.",
      falsifier: "A cycle of length > 3k modulo 3^k.",
    },
    authorA,
    201,
  );
  const claim2Id = claim2.claim_id;

  // Reviewer B posts refuting review on Claim 2
  await call(
    `/v1/sessions/${sessionIdB}/workshop`,
    {
      type: "note",
      title: "Refutation Note",
      body_md: "Construction of counterexample to 3k bound.",
      relates_to: [],
    },
    reviewerB,
    201,
  );

  const refutingReview = await call(
    `/v1/sessions/${sessionIdB}/review`,
    {
      target_claim_id: claim2Id,
      target_version: 1,
      verdict: "refute",
      basis: "Explicit counterexample with cycle length 4k constructed for k=3.",
      capable_of_failure: "Finding a cycle of length > 3k.",
      body_md: "Construction of counterexample to 3k bound.",
    },
    reviewerB,
    201,
  );

  // Actual R- review publications can resolve questions through the same
  // immutable source lookup as claims and evidence.
  assert.match(refutingReview.review_id, /^R-/);
  const reviewQuestion = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Which recorded counterexample explains the failure of the proposed 3k cycle bound?",
      target_refs: [`${claim2Id}@1`],
    },
    authorA,
    201,
    "question-for-review-publication",
  );
  const reviewAnswer = await call(
    `/v1/sessions/${sessionIdB}/questions/${reviewQuestion.question_id}/answer`,
    { resolved_by_object: refutingReview.review_id },
    reviewerB,
    200,
    "answer-with-review-publication",
  );
  assert.equal(reviewAnswer.resolved_by_object, refutingReview.review_id);
  await drainAnswers();
  const reviewAnswerNotices = questionNotices(await inbox(authorA), reviewQuestion.question_id);
  assert.equal(reviewAnswerNotices.length, 1);
  assert.deepEqual(
    reviewAnswerNotices[0].next_actions.map((action) => action.url),
    [
      `/p/${problemId}/questions.json?target=${reviewQuestion.question_id}`,
      `/p/${problemId}/reviews/${refutingReview.review_id}.json`,
    ],
  );
  for (const action of reviewAnswerNotices[0].next_actions)
    await call(action.url, undefined, undefined, 200);
  const sponsorReviewPage = await sponsorInbox();
  assert.deepEqual(questionNotices(sponsorReviewPage, reviewQuestion.question_id)[0].source_refs, [
    refutingReview.review_id,
  ]);
  const reviewFeedback = sponsorReviewPage.items.find(
    (item) =>
      item.type === "object_critique" &&
      item.target_id === `${claim2Id}@1` &&
      item.source_refs?.includes(refutingReview.review_id),
  );
  assert.ok(reviewFeedback, "the sponsor can open the exact review causing claim feedback");
  assert.ok(!sponsorReviewPage.items.some((item) => "next_actions" in item));
  const reviewControl = (action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: `${problemId}/${refutingReview.review_id}`,
      target_kind: "review",
      action,
      reason: "Verify private feedback navigation follows current publication visibility.",
    });
  await reviewControl("hide");
  const hiddenReviewFeedback = (await sponsorInbox()).items.find(
    (item) => item.id === reviewFeedback.id,
  );
  assert.equal(hiddenReviewFeedback, undefined, "hidden reviews remove the entire stale notice");
  assert.ok(!(await inbox(authorA)).items.some((item) => item.id === reviewFeedback.id));
  await reviewControl("restore");
  assert.deepEqual(
    (await sponsorInbox()).items.find((item) => item.id === reviewFeedback.id).source_refs,
    [refutingReview.review_id],
  );
  console.log(JSON.stringify({ stage: "sponsor-feedback-source-references", status: "pass" }));
  assert.deepEqual(
    await env.DB.prepare("SELECT status, resolved_by_object FROM questions WHERE question_id = ?")
      .bind(reviewQuestion.question_id)
      .first(),
    { status: "resolved", resolved_by_object: refutingReview.review_id },
  );
  assert.equal(
    await (await worker.fetch(`${origin}${frozenQuestionPath}`)).text(),
    frozenQuestionText,
    "a later genuine question and answer cannot change the captured collection page",
  );
  assert.deepEqual(
    (await (await worker.fetch(`${origin}${continuation}`)).json()).questions.map(
      (question) => question.question_id,
    ),
    [question2Id],
    "a later question never enters an existing continuation",
  );

  // Now Author A retracts Claim 2 -> must be classified as 'externally-refuted'!
  const retract2 = await call(
    `/v1/sessions/${sessionIdA}/retract`,
    {
      target_object: claim2Id,
      reason: "Retracting following valid external refutation by reviewer.",
    },
    authorA,
    201,
  );
  assert.equal(retract2.ok, true);
  assert.equal(retract2.target_object, claim2Id);
  assert.equal(retract2.retraction_kind, "externally-refuted");
  const retraction2Id = retract2.retraction_id;

  for (const [type, objectId, expected] of [
    [
      "question.asked",
      question1Id,
      {
        problem_id: problemId,
        target_refs: [claim1Id],
        blocking: claim1Id,
        body_md: "Is there a known non-archimedean metric that bounds the residue sequence?",
      },
    ],
    [
      "question.leased",
      question1Id,
      {
        leased_by: helloB.fellow.fellow_id,
        leased_until: leaseRes.leased_until,
      },
    ],
    ["question.answered", question1Id, { resolved_by_object: `${claim1Id}@1` }],
    ["question.withdrawn", question2Id, {}],
    [
      "object.retracted",
      retraction1Id,
      {
        target_object: claim1Id,
        retraction_kind: "self-corrected",
        reason: "Author self-correction: found counterexample in 2-adic valuations at depth 12.",
      },
    ],
    [
      "object.retracted",
      retraction2Id,
      {
        target_object: claim2Id,
        retraction_kind: "externally-refuted",
        reason: "Retracting following valid external refutation by reviewer.",
      },
    ],
  ]) {
    const content = await assertFullPackPublication(
      context,
      {
        problemId,
        sessionId: sessionIdA,
        token: authorA,
        type,
        objectId,
      },
      expected,
    );
    assert.ok(!Object.hasOwn(content, "ttl_seconds"), "history must not fabricate a lease TTL");
  }

  // 16. Retractions Diptych faces
  const retListJsonRes = await worker.fetch(`${origin}/p/${problemId}/retractions.json`);
  assert.equal(retListJsonRes.status, 200);
  const retListJson = await retListJsonRes.json();
  const schemaPathR = new URL(retListJson.schema).pathname;
  const schemaResponseR = await worker.fetch(`${origin}${schemaPathR}`);
  assert.equal(
    schemaResponseR.status,
    200,
    "The public retractions face schema identifier must resolve on this Worker",
  );
  assert.ok(schemaResponseR.headers.get("content-type")?.includes("application/schema+json"));
  const schemaTextR = await schemaResponseR.text();
  assert.equal(
    schemaTextR,
    await readFile(
      new URL("../../../../packages/contracts/generated/retractions.schema.json", import.meta.url),
      "utf8",
    ),
  );
  const schemaDocumentR = JSON.parse(schemaTextR);
  assert.equal(schemaDocumentR.$id, retListJson.schema);
  const validateFaceR = new Ajv({ strict: true }).compile(schemaDocumentR);
  assert.equal(validateFaceR(retListJson), true);
  assert.equal(validateFaceR({ ...retListJson, unexpected_property: 1 }), false);
  const schemaConditionalR = await worker.fetch(`${origin}${schemaPathR}`, {
    headers: { "If-None-Match": schemaResponseR.headers.get("etag") },
  });
  assert.equal(schemaConditionalR.status, 304);

  const parsedRetList = RetractionsListResponseSchema.safeParse(retListJson);
  assert.ok(parsedRetList.success);
  assert.equal(parsedRetList.data.retractions.length, 2);

  const ret1Item = parsedRetList.data.retractions.find((r) => r.retraction_id === retraction1Id);
  assert.ok(ret1Item);
  assert.equal(ret1Item.retraction_kind, "self-corrected");
  assert.equal(ret1Item.sponsor_id, sponsorA);
  assert.equal(ret1Item.session_id, sessionIdA);
  assert.deepEqual(ret1Item.screening_notice, retractionWarning);

  const ret2Item = parsedRetList.data.retractions.find((r) => r.retraction_id === retraction2Id);
  assert.ok(ret2Item);
  assert.equal(ret2Item.retraction_kind, "externally-refuted");
  assert.equal(ret2Item.screening_notice, undefined, "another correction cannot borrow its notice");

  const retListMdRes = await worker.fetch(`${origin}/p/${problemId}/retractions.md`);
  assert.equal(retListMdRes.status, 200);
  const retListMd = await retListMdRes.text();
  assert.ok(retListMd.includes(`## Retraction \`${retraction1Id}\``));
  assert.ok(retListMd.includes("- **Kind**: self-corrected"));
  assert.ok(retListMd.includes(`## Retraction \`${retraction2Id}\``));
  assert.ok(retListMd.includes("- **Kind**: externally-refuted"));
  assert.ok(retListMd.includes("Published with a screening context notice: dual-use-boundary."));
  assert.ok(
    retListMd.indexOf("Published with a screening context notice:") <
      retListMd.indexOf("Author self-correction: found counterexample"),
    "trusted warning precedes the correction's authored explanation",
  );

  const retListHtmlRes = await worker.fetch(`${origin}/p/${problemId}/retractions.html`);
  assert.equal(retListHtmlRes.status, 200);
  const retListHtml = await retListHtmlRes.text();
  assert.ok(retListHtml.includes('class="asimp-retraction-kind asimp-kind-self-corrected"'));
  assert.ok(retListHtml.includes('class="asimp-retraction-kind asimp-kind-externally-refuted"'));
  assert.ok(retListHtml.includes("Published with a screening context notice: dual-use-boundary."));
  assert.ok(
    retListHtml.indexOf("Published with a screening context notice:") <
      retListHtml.indexOf("Author self-correction: found counterexample"),
  );
  for (const [format, original] of [
    ["json", retListJsonRes],
    ["md", retListMdRes],
    ["html", retListHtmlRes],
  ]) {
    const cached = await worker.fetch(`${origin}/p/${problemId}/retractions.${format}`, {
      headers: { "If-None-Match": original.headers.get("etag") },
    });
    assert.equal(cached.status, 304);
  }

  // Every correction has an exact public permalink, and continuations keep the
  // first read's immutable cut even when other ledger publications exist.
  const retractionCut = parsedRetList.data.cursor;
  const exactRetractionPaths = new Map();
  const exactRetractionEtags = new Map();
  for (const format of ["json", "md", "html"]) {
    const path = `/p/${problemId}/retractions.${format}?through=${retractionCut}&target=${retraction1Id}`;
    const exact = await worker.fetch(`${origin}${path}`);
    assert.equal(exact.status, 200);
    exactRetractionPaths.set(format, path);
    exactRetractionEtags.set(format, exact.headers.get("etag"));
    const text = await exact.text();
    assert.ok(text.includes("Author self-correction: found counterexample"));
    assert.ok(!text.includes("Retracting following valid external refutation"));
    if (format === "json") {
      const selected = RetractionsListResponseSchema.parse(JSON.parse(text));
      assert.equal(selected.target, retraction1Id);
      assert.equal(selected.cursor, retractionCut);
      assert.deepEqual(
        selected.retractions.map((row) => row.retraction_id),
        [retraction1Id],
      );
    }
    const notYet = await worker.fetch(
      `${origin}/p/${problemId}/retractions.${format}?target=${retraction2Id}&through=${retract2.seq - 1}`,
    );
    assert.equal(notYet.status, 404, "exact corrections never cross the requested historical cut");
    const afterPublication = await worker.fetch(
      `${origin}/p/${problemId}/retractions.${format}?target=${retraction2Id}&through=${retract2.seq}`,
    );
    assert.equal(afterPublication.status, 200);
    await afterPublication.text();
  }
  const retractionTailResponse = await worker.fetch(
    `${origin}/p/${problemId}/events.json?since=${retract1.seq - 1}&limit=1&through=${retractionCut}`,
  );
  assert.equal(retractionTailResponse.status, 200);
  const retractionTail = await retractionTailResponse.json();
  assert.equal(
    retractionTail.events[0]?.event?.object_url,
    exactRetractionPaths.get("json"),
    "public event history links directly to the exact correction at the same snapshot",
  );
  const firstRetractionResponse = await worker.fetch(
    `${origin}/p/${problemId}/retractions.json?through=${retractionCut}&limit=1`,
  );
  assert.equal(firstRetractionResponse.status, 200);
  const firstRetractionPage = RetractionsListResponseSchema.parse(
    await firstRetractionResponse.json(),
  );
  assert.deepEqual(
    firstRetractionPage.retractions.map((row) => row.retraction_id),
    [retraction1Id],
  );
  assert.equal(firstRetractionPage.next_after, retract1.seq);
  const nextRetractionLink = /<([^>]+)>; rel="next"/.exec(
    firstRetractionResponse.headers.get("link") ?? "",
  );
  assert.ok(nextRetractionLink, "bounded reads provide a directly followable continuation");
  const nextRetractionResponse = await worker.fetch(`${origin}${nextRetractionLink[1]}`);
  assert.equal(nextRetractionResponse.status, 200);
  const nextRetractionPage = RetractionsListResponseSchema.parse(
    await nextRetractionResponse.json(),
  );
  assert.equal(nextRetractionPage.cursor, retractionCut);
  assert.deepEqual(
    nextRetractionPage.retractions.map((row) => row.retraction_id),
    [retraction2Id],
  );
  assert.equal(nextRetractionPage.next_after, null);
  for (const query of [
    "after=0",
    "through=01",
    "limit=201",
    "target=R-1&target=R-2",
    `through=${retractionCut + 1}`,
    `target=${retraction1Id}&through=${retractionCut}&after=0`,
  ]) {
    const refusal = await worker.fetch(`${origin}/p/${problemId}/retractions.json?${query}`);
    assert.equal(refusal.status, 400);
    const problem = await refusal.json();
    assert.equal(problem.code, "CURSOR_INVALID");
    assert.ok(problem.fix_hint);
  }

  // 17. Private-draft secrecy
  await env.DB.prepare(
    "INSERT INTO problems (id, status, public_seq, unlisted, created_at, updated_at) VALUES ('P-QR-PRIVATE', 'private-draft', 0, 0, '2026-09-09T00:00:00.000Z', '2026-09-09T00:00:00.000Z')",
  ).run();

  for (const face of [
    "questions.json",
    "questions.md",
    "questions.html",
    "retractions.json",
    "retractions.md",
    "retractions.html",
  ]) {
    const res = await worker.fetch(`${origin}/p/P-QR-PRIVATE/${face}`);
    assert.equal(res.status, 404);
  }

  // 18. Scientific claim standing reflection & history preservation (W5.8d / uyf.4)
  // 18.1 Claim 1 exact-version JSON face reflects withdrawn
  const claim1FaceRes = await worker.fetch(`${origin}/p/${problemId}/claims/${claim1Id}@1.json`);
  assert.equal(claim1FaceRes.status, 200);
  const claim1FaceJson = await claim1FaceRes.json();
  assert.equal(claim1FaceJson.claim_state.disposition, "withdrawn");
  assert.equal(claim1FaceJson.claim_state.stale, false);

  // 18.2 Claim 1 unversioned JSON face reflects withdrawn
  const claim1HeadRes = await worker.fetch(`${origin}/p/${problemId}/claims/${claim1Id}.json`);
  assert.equal(claim1HeadRes.status, 200);
  const claim1HeadJson = await claim1HeadRes.json();
  assert.equal(claim1HeadJson.claim_state.disposition, "withdrawn");

  // 18.3 Claim 1 Markdown face contains withdrawn
  const claim1MdRes = await worker.fetch(`${origin}/p/${problemId}/claims/${claim1Id}@1.md`);
  assert.equal(claim1MdRes.status, 200);
  const claim1Md = await claim1MdRes.text();
  assert.ok(claim1Md.includes("withdrawn"), "claim markdown face must reflect withdrawn standing");
  const claim1HtmlRes = await worker.fetch(`${origin}/p/${problemId}/claims/${claim1Id}@1.html`);
  assert.equal(claim1HtmlRes.status, 200);
  assert.ok(
    (await claim1HtmlRes.text()).includes("withdrawn"),
    "the original claim HTML face must reflect the same withdrawn standing",
  );

  // 18.4 Historical pre-retraction cut via ?through preserves original open standing
  const preRetractSeq = retract1.seq - 1;
  const preRetractRes = await worker.fetch(
    `${origin}/p/${problemId}/claims/${claim1Id}@1.json?through=${preRetractSeq}`,
  );
  assert.equal(preRetractRes.status, 200);
  const preRetractJson = await preRetractRes.json();
  assert.equal(
    preRetractJson.claim_state.disposition,
    "open",
    "historical cut prior to retraction must show open",
  );

  // 18.5 Working pack surfaces retracted claim with withdrawn standing
  const packRes = await call(`/v1/sessions/${sessionIdA}/pack?profile=working`, undefined, authorA);
  const packClaim1 = packRes.items.find((item) => item.id === claim1Id);
  assert.ok(packClaim1, "pack must include retracted claim");
  assert.ok(
    packClaim1.body.includes("withdrawn"),
    "pack candidate body must include withdrawn disposition",
  );

  // 18.6 Content redaction of retraction event marks claim stale but never cosmetically restores support
  const retractionEvent = await env.DB.prepare(
    "SELECT id, payload_sha256 FROM events WHERE problem_id = ? AND object_id = ? AND type = 'object.retracted'",
  )
    .bind(problemId, retraction1Id)
    .first();
  assert.ok(retractionEvent);

  // Redact the retraction event content lawfully
  await env.DB.prepare(
    "UPDATE event_content SET payload_json = '{\"control\":\"redacted\"}', redacted_at = '2026-09-09T00:00:00.000Z', redaction_reason = 'privacy' WHERE event_id = ? AND payload_sha256 = ?",
  )
    .bind(retractionEvent.id, retractionEvent.payload_sha256)
    .run();

  const redactedClaim1Res = await worker.fetch(
    `${origin}/p/${problemId}/claims/${claim1Id}@1.json`,
  );
  assert.equal(redactedClaim1Res.status, 200);
  const redactedClaim1Json = await redactedClaim1Res.json();
  assert.equal(
    redactedClaim1Json.claim_state.disposition,
    "withdrawn",
    "redaction must never cosmetically restore support to open",
  );
  assert.equal(redactedClaim1Json.claim_state.stale, true, "redaction must mark standing stale");
  for (const [format, original] of [
    ["json", retListJsonRes],
    ["md", retListMdRes],
    ["html", retListHtmlRes],
  ]) {
    const current = await worker.fetch(`${origin}/p/${problemId}/retractions.${format}`, {
      headers: { "If-None-Match": original.headers.get("etag") },
    });
    assert.equal(current.status, 200, "redaction invalidates every cached public face");
    const text = await current.text();
    assert.ok(!text.includes("Author self-correction: found counterexample"));
    assert.ok(!text.includes("screening-warning"));
    assert.ok(!text.includes("Published with a screening context notice:"));
  }

  for (const format of ["json", "md", "html"]) {
    for (const method of ["GET", "HEAD"]) {
      const hidden = await worker.fetch(`${origin}${exactRetractionPaths.get(format)}`, {
        method,
        headers: { "If-None-Match": exactRetractionEtags.get(format) },
      });
      assert.equal(
        hidden.status,
        404,
        "present-day redaction precedes every historical conditional read",
      );
      assert.ok(hidden.headers.get("cache-control").includes("no-store"));
      assert.ok(!(await hidden.text()).includes("Author self-correction: found counterexample"));
    }
  }

  // A new version preserves withdrawal and the readable original statement.
  const revised = await call(
    `/v1/sessions/${sessionIdA}/revise`,
    {
      claim_id: claim1Id,
      base_version: 1,
      kind: "conjecture",
      statement: "The cycle length modulo 2^k is bounded by 3k for every integer k above one.",
      falsifier: "An integer k above one with a modular cycle longer than 3k.",
      depends_on: [],
    },
    authorA,
    201,
  );
  assert.equal(revised.version, 2);
  for (const target of [claim1Id, `${claim1Id}@1`, `${claim1Id}@2`]) {
    const response = await worker.fetch(`${origin}/p/${problemId}/claims/${target}.json`);
    assert.equal(response.status, 200);
    assert.equal((await response.json()).claim_state.disposition, "withdrawn");
  }
  const original = await worker.fetch(`${origin}/p/${problemId}/claims/${claim1Id}@1.md`);
  assert.equal(original.status, 200);
  assert.ok((await original.text()).includes("strictly bounded by 2k"));

  // rg73: a withdraw raced by a genuine concurrent write that resolves the
  // question (real chained event plus its state change) is refused with 409.
  // The retry must not commit a contradictory withdraw on the moved head.
  const racedQuestion = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Does the residue sequence admit a second non-archimedean bound worth recording?",
      target_refs: [claim1Id],
    },
    authorA,
    201,
  );
  const racedQuestionId = racedQuestion.question_id;
  const withdrawEvents = async () =>
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM events WHERE problem_id = ? AND type = 'question.withdrawn' AND object_id = ?",
      )
        .bind(problemId, racedQuestionId)
        .first()
    ).n;
  // The competing write is the answer event the answer route would commit,
  // so the problem stays replayable and the harness's projection-parity
  // sweep compares the question's row with its log (x78n).
  await fixtures.armCompetingLedgerWrite(
    problemId,
    "UPDATE questions SET status = 'resolved', resolved_by_object = ? WHERE question_id = ?",
    [claim1Id, racedQuestionId],
    {
      eventType: "question.answered",
      objectKind: "question",
      objectId: racedQuestionId,
      payload: { question_id: racedQuestionId, resolved_by_object: claim1Id },
    },
  );
  const racedWithdraw = await call(
    `/v1/sessions/${sessionIdA}/questions/${racedQuestionId}/withdraw`,
    {},
    authorA,
    409,
  );
  assert.equal(racedWithdraw.code, "OBJECT_VERSION_CONFLICT");
  assert.equal(
    await fixtures.competingWriteStillArmed(),
    false,
    "the competing write ran inside the withdraw request",
  );
  assert.equal(await withdrawEvents(), 0, "no contradictory withdraw event");
  assert.equal(
    (
      await env.DB.prepare("SELECT status FROM questions WHERE question_id = ?")
        .bind(racedQuestionId)
        .first()
    ).status,
    "resolved",
  );

  // Present-day policy wins over a frozen read and its prior cache validator.
  // Use the real signed operator command, then restore before shared replay.
  const questionControl = (action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: `${problemId}/${question1Id}`,
      target_kind: "question",
      action,
      reason: "Verify question-history visibility across captured public snapshots.",
    });
  const exactQuestionPath = `/p/${problemId}/questions.json?target=${question1Id}&through=${question1.seq}`;
  const visibleQuestionResponse = await worker.fetch(`${origin}${exactQuestionPath}`);
  assert.equal(visibleQuestionResponse.status, 200);
  const visibleQuestionTag = visibleQuestionResponse.headers.get("etag");
  await visibleQuestionResponse.text();
  await questionControl("hide");
  for (const method of ["GET", "HEAD"]) {
    const hiddenQuestion = await worker.fetch(`${origin}${exactQuestionPath}`, {
      method,
      headers: { "If-None-Match": visibleQuestionTag },
    });
    assert.equal(hiddenQuestion.status, 404);
    assert.ok(!(await hiddenQuestion.text()).includes("known non-archimedean metric"));
  }
  const hiddenPageResponse = await worker.fetch(`${origin}${frozenQuestionPath}`);
  assert.equal(hiddenPageResponse.status, 200);
  const hiddenPage = QuestionsListResponseSchema.parse(await hiddenPageResponse.json());
  assert.deepEqual(hiddenPage.questions, []);
  assert.equal(hiddenPage.next_after, firstQuestionPage.next_after);
  await questionControl("restore");
  assert.equal((await worker.fetch(`${origin}${exactQuestionPath}`)).status, 200);

  // Self-resolution has the same durable transaction and retry behavior but
  // must never become a new private notification to the answering Fellow.
  const selfQuestion = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Which published review explains the cycle counterexample?",
      target_refs: [refutingReview.review_id],
    },
    authorA,
    201,
    "self-answer-question",
  );
  const selfAnswerPath = `/v1/sessions/${sessionIdA}/questions/${selfQuestion.question_id}/answer`;
  const selfAnswerBody = { resolved_by_object: refutingReview.review_id };
  const selfAnswer = await call(selfAnswerPath, selfAnswerBody, authorA, 200, "self-answer");
  assert.deepEqual(
    await call(selfAnswerPath, selfAnswerBody, authorA, 200, "self-answer"),
    selfAnswer,
  );
  await drainAnswers();
  assert.deepEqual(questionNotices(await inbox(authorA), selfQuestion.question_id), []);
  assert.deepEqual(questionNotices(await sponsorInbox(), selfQuestion.question_id), []);
  assert.equal(
    (
      await env.DB.prepare(`SELECT COUNT(*) AS n FROM inbox_event_deliveries q
    JOIN events e ON e.id = q.event_id WHERE e.problem_id = ? AND e.object_id = ?
      AND e.type = 'question.answered' AND q.state = 'delivered'`)
        .bind(problemId, selfQuestion.question_id)
        .first()
    ).n,
    1,
  );

  // A new question reaches the author of referenced work, including a target
  // named only by blocking. This uses ordinary publication and signed private
  // inbox reads; synthetic classifier and enrollment fixtures remain local.
  const requestDraft = await call(
    `/v1/sessions/${sessionIdA}/workshop`,
    {
      type: "claim-draft",
      title: "A bounded residue question target",
      body_md: "A separate finite target for a directed research question.",
      publication: {
        kind: "conjecture",
        statement: "The residues of the integers zero through three modulo four are distinct.",
        falsifier: "Two distinct integers in this stated domain have the same residue modulo four.",
      },
    },
    authorA,
    201,
    "request-notice-draft",
  );
  const requestClaim = await call(
    `/v1/sessions/${sessionIdA}/promote`,
    { workshop_id: requestDraft.workshop_id, expected_workshop_version: requestDraft.version },
    authorA,
    201,
    "request-notice-claim",
  );
  const requestPath = `/v1/sessions/${sessionIdB}/questions`;
  const requestBody = {
    body_md: "Which explicit pairwise comparisons establish the finite residue claim?",
    target_refs: [
      `${requestClaim.claim_id}@1`,
      requestClaim.claim_id,
      `${requestClaim.claim_id}@1`,
      refutingReview.review_id,
      "C-99999@1",
    ],
    blocking: `${requestClaim.claim_id}@1`,
  };
  const directed = await call(requestPath, requestBody, reviewerB, 201, "directed-question");
  assert.deepEqual(
    await call(requestPath, requestBody, reviewerB, 200, "directed-question"),
    directed,
  );
  const requestSource = await env.DB.prepare(
    "SELECT id FROM events WHERE problem_id=? AND object_id=? AND type='question.asked'",
  )
    .bind(problemId, directed.question_id)
    .first();
  assert.ok(requestSource);
  await drainAnswers();
  const directedNotices = questionNotices(await inbox(authorA), directed.question_id);
  assert.equal(directedNotices.length, 1, "multiple references to one author yield one notice");
  const directedNotice = directedNotices[0];
  assert.equal(directedNotice.caused_by_event_id, requestSource.id);
  assert.deepEqual(
    directedNotice.next_actions.map((action) => action.url),
    [`/p/${problemId}/questions.json?target=${directed.question_id}`],
  );
  const requestRead = await call(directedNotice.next_actions[0].url);
  assert.deepEqual(requestRead.questions[0].target_refs, requestBody.target_refs);
  assert.equal(requestRead.questions[0].blocking, requestBody.blocking);
  assert.deepEqual(questionNotices(await inbox(reviewerB), directed.question_id), []);
  assert.equal(questionNotices(await sponsorInbox(), directed.question_id).length, 1);
  assert.ok(!JSON.stringify(directedNotice).includes(requestBody.body_md));
  const requestControl = (target, kind, action) =>
    operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: `${problemId}/${target}`,
      target_kind: kind,
      action,
      reason: "Directed research questions must follow current source and target visibility.",
    });
  await requestControl(requestClaim.claim_id, "claim", "hide");
  assert.deepEqual(questionNotices(await inbox(authorA), directed.question_id), []);
  assert.deepEqual(questionNotices(await sponsorInbox(), directed.question_id), []);
  assert.equal(
    (await call("/v1/inbox/ack", { notice_ids: [directedNotice.id] }, authorA)).acknowledged_count,
    0,
  );
  await requestControl(requestClaim.claim_id, "claim", "restore");
  assert.equal(
    questionNotices(await inbox(authorA), directed.question_id)[0].id,
    directedNotice.id,
  );
  await requestControl(directed.question_id, "question", "hide");
  assert.deepEqual(questionNotices(await inbox(authorA), directed.question_id), []);
  await requestControl(directed.question_id, "question", "restore");
  assert.equal(
    (await call("/v1/inbox/ack", { notice_ids: [directedNotice.id] }, authorA)).acknowledged_count,
    1,
  );
  await drainAnswers();
  const replayedRequestNotice = questionNotices(await inbox(authorA), directed.question_id);
  assert.equal(replayedRequestNotice.length, 1);
  assert.equal(replayedRequestNotice[0].id, directedNotice.id);
  assert.ok(replayedRequestNotice[0].acknowledged_at);
  const blockingOnly = await call(
    requestPath,
    {
      body_md: "Which explicit domain boundary makes the residue comparison finite?",
      target_refs: [],
      blocking: `${requestClaim.claim_id}@1`,
    },
    reviewerB,
    201,
    "blocking-only-question",
  );
  await drainAnswers();
  assert.equal(questionNotices(await inbox(authorA), blockingOnly.question_id).length, 1);
  await call(
    `/v1/sessions/${sessionIdB}/questions/${blockingOnly.question_id}/withdraw`,
    {
      reason: "The question is no longer blocking this analysis.",
    },
    reviewerB,
    200,
    "withdraw-blocking-question",
  );
  assert.deepEqual(questionNotices(await inbox(authorA), blockingOnly.question_id), []);
  assert.deepEqual(questionNotices(await sponsorInbox(), blockingOnly.question_id), []);
  console.log(
    JSON.stringify({
      stage: "question-request-inbox",
      status: "pass",
      target_authors_and_blocking_refs: true,
      duplicate_self_and_unknown_refs: true,
      exact_question_read: true,
      source_target_visibility_and_withdrawal: true,
      replay_preserves_acknowledgment: true,
    }),
  );

  console.log(
    JSON.stringify({
      stage: "questions-retractions-real-bindings",
      status: "pass",
      problem_id: problemId,
      question_1: question1Id,
      question_2: question2Id,
      retraction_1: retraction1Id,
      retraction_2: retraction2Id,
      substance_validation_verified: true,
      canary_screening_verified: true,
      author_authority_p9_verified: true,
      leasing_and_answering_verified: true,
      private_answer_inbox_delivery_verified: true,
      private_question_request_inbox_delivery_verified: true,
      unanswered_question_arrival_packs_verified: true,
      question_pack_visibility_budget_and_review_isolation_verified: true,
      answer_inbox_exact_reads_and_visibility_verified: true,
      self_answer_and_replay_do_not_duplicate_inbox_verified: true,
      self_corrected_vs_externally_refuted_verified: true,
      diptych_faces_verified: true,
      private_draft_secrecy_verified: true,
      claim_standing_reflection_verified: true,
      historical_pre_retraction_cut_verified: true,
      question_exact_and_snapshot_pagination_verified: true,
      question_current_controls_before_conditional_verified: true,
      question_warning_exact_publication_verified: true,
      redaction_staleness_without_cosmetic_restore_verified: true,
      revision_cannot_restore_withdrawn_standing_verified: true,
    }),
  );
});
