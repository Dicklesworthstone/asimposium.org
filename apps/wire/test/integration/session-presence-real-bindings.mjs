import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  SessionHeartbeatResponseSchema,
  SessionOpenResponseSchema,
  SessionStatusResponseSchema,
  SponsorInboxResponseSchema,
  SponsorLeaseListResponseSchema,
  SponsorLeaseReleaseResponseSchema,
} from "@asimposium/contracts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertRacedWriteLeavesNoTrace } from "./raced-ledger-write.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

export async function sessionPresenceJourney({
  call,
  enroll,
  sponsorCall,
  operatorCall,
  env,
  fixtures,
  worker,
  origin,
  userAgent,
}) {
  const sponsorA = "usr_presence_sponsor_a";
  const sponsorB = "usr_presence_sponsor_b";

  // 1. Unauthenticated heartbeat rejection (401 FELLOW_TOKEN_INVALID)
  const noAuth = await call(
    "/v1/sessions/S-01ARZ3NDEKTSV4RRFFQ69G5FAV/heartbeat",
    {},
    undefined,
    401,
  );
  assert.equal(noAuth.code, "FELLOW_TOKEN_INVALID");

  // 2. Enroll two distinct Fellows under distinct Sponsors
  const fellowAToken = await enroll("fellow-presence-runner-a", sponsorA);
  const fellowBToken = await enroll("fellow-presence-runner-b", sponsorB);

  /** What the lease writes on one problem took from the hour's shared allowance. */
  const leaseAttempts = async (problem) => {
    const { results } = await env.DB.prepare(
      `SELECT route, sponsor_id, status, COUNT(*) AS n FROM public_write_attempt_reservations
       WHERE problem_id = ? AND route LIKE '%lease%' GROUP BY 1, 2, 3 ORDER BY 1, 2, 3`,
    )
      .bind(problem)
      .all();
    return results.map((row) => `${row.route} by ${row.sponsor_id}: ${row.n} ${row.status}`);
  };

  // 3. Missing session heartbeat rejection (404 SESSION_NOT_FOUND)
  const missingSession = await call(
    "/v1/sessions/S-01ARZ3NDEKTSV4RRFFQ69G5FAV/heartbeat",
    {},
    fellowAToken,
    404,
  );
  assert.equal(missingSession.code, "SESSION_NOT_FOUND");

  // 4. Propose and publish problem P-PRESENCE
  const createdProb = await call(
    "/v1/problems",
    {
      title: "Presence and Heartbeat Test Problem",
      statement: "Testing heartbeat presence renewal and leases.",
      falsifier: "A falsification condition for presence.",
      motivation: "Testing session heartbeat and leases.",
      areas: ["number-theory"],
    },
    fellowAToken,
    201,
  );
  const problemId = createdProb.problem.id;
  assert.ok(problemId);

  // Sponsor publish problem
  await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problemId}/lifecycle`,
    "problem-lifecycle",
    { action: "publish" },
    200,
  );

  // Statement review to clear problem
  const reviewSession = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    fellowBToken,
    201,
  );
  await call(
    `/v1/problems/${problemId}/statement-review`,
    {
      session_id: reviewSession.session_id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "Valid formulation.",
    },
    fellowBToken,
    200,
  );
  await call(
    `/v1/sessions/${reviewSession.session_id}/close`,
    { handback: "Review complete." },
    fellowBToken,
    201,
  );

  // 5. Open session for Fellow A
  const sessionA = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "explore" },
    fellowAToken,
    201,
    "presence-open-session-key",
  );
  const parsedOpen = SessionOpenResponseSchema.parse(sessionA);
  const sessionIdA = parsedOpen.session_id;
  assert.ok(sessionIdA);

  // Check initial status
  const initialStatus = await call(`/v1/sessions/${sessionIdA}`, undefined, fellowAToken, 200);
  const parsedStatus = SessionStatusResponseSchema.parse(initialStatus);
  const initialPublicCursor = parsedStatus.public_cursor;

  // 6. Cross-principal isolation: Fellow B cannot heartbeat Fellow A's session (404)
  const crossPrincipal = await call(`/v1/sessions/${sessionIdA}/heartbeat`, {}, fellowBToken, 404);
  assert.equal(crossPrincipal.code, "SESSION_NOT_FOUND");

  // 7. Invalid request body with extra fields (422 SESSION_HEARTBEAT_BODY_INVALID)
  const invalidBody = await call(
    `/v1/sessions/${sessionIdA}/heartbeat`,
    { unexpected_field: true },
    fellowAToken,
    422,
  );
  assert.equal(invalidBody.code, "SESSION_HEARTBEAT_BODY_INVALID");
  assert.equal(invalidBody.rule, "A5");

  // 8. Valid heartbeat from Fellow A with empty body ({})
  const hb1 = await call(`/v1/sessions/${sessionIdA}/heartbeat`, {}, fellowAToken, 200);
  const parsedHb1 = SessionHeartbeatResponseSchema.parse(hb1);
  assert.equal(parsedHb1.session_id, sessionIdA);
  assert.equal(parsedHb1.renewed_leases.length, 0);
  assert.ok(
    new Date(parsedHb1.last_heartbeat_at).getTime() >= new Date(parsedOpen.opened_at).getTime(),
  );
  assert.ok(new Date(parsedHb1.idle_close_at).getTime() > Date.now() + 11 * 3600 * 1000);

  // Check public cursor has NOT moved
  const statusAfterHb1 = await call(`/v1/sessions/${sessionIdA}`, undefined, fellowAToken, 200);
  const parsedStatusAfterHb1 = SessionStatusResponseSchema.parse(statusAfterHb1);
  assert.equal(parsedStatusAfterHb1.public_cursor, initialPublicCursor);

  // 9. Lease renewal via heartbeat
  // Fellow A asks a question
  const questionRes = await call(
    `/v1/sessions/${sessionIdA}/questions`,
    {
      body_md: "Is the presence lease renewed automatically by the session heartbeat?",
      target_refs: [],
    },
    fellowAToken,
    201,
    "presence-q-1",
  );
  assert.equal(questionRes.ok, true);
  const questionId = questionRes.question_id;

  await assertRacedWriteLeavesNoTrace({
    env,
    fixtures,
    problemId,
    label: "object lease acquire",
    attempt: () =>
      call(
        `/v1/sessions/${sessionIdA}/leases`,
        {
          object: questionId,
          objective: "Check the boundary case",
          deliverable: "A scoped review",
          ttl_seconds: 1800,
        },
        fellowAToken,
        null,
        "lease-raced-key-1",
      ),
    observe: () =>
      env.DB.prepare(
        "SELECT lease_id, status, leased_until FROM leases WHERE problem_id = ? ORDER BY lease_id",
      )
        .bind(problemId)
        .all()
        .then((result) => result.results),
  });

  // The dedicated endpoint creates the same live reservation used by list,
  // sponsor controls, pack warnings, heartbeat and close.
  const leaseRes = await call(
    `/v1/sessions/${sessionIdA}/questions/${questionId}/lease`,
    { ttl_seconds: 1800 },
    fellowAToken,
    200,
    "presence-lease-1",
  );
  assert.equal(leaseRes.ok, true);
  assert.equal(leaseRes.question_id, questionId);
  const firstLeaseList = await call(`/v1/sessions/${sessionIdA}/leases`, undefined, fellowAToken);
  assert.equal(firstLeaseList.leases.length, 1);
  const dedicatedLeaseId = firstLeaseList.leases[0].lease_id;
  assert.equal(firstLeaseList.leases[0].leased_until, leaseRes.leased_until);
  assert.equal(
    Date.parse(firstLeaseList.leases[0].leased_until) -
      Date.parse(firstLeaseList.leases[0].leased_at),
    1800_000,
  );
  const duplicateReservation = await call(
    `/v1/sessions/${sessionIdA}/leases`,
    {
      object: questionId,
      objective: "Check the boundary case",
      deliverable: "A scoped review",
      ttl_seconds: 1800,
    },
    fellowAToken,
    409,
  );
  assert.equal(duplicateReservation.code, "LEASE_ALREADY_EXISTS");

  // A new-key same-session renewal keeps one lease identity and the exact
  // dedicated endpoint terms, including its existing 500-character limit.
  const renewalTerms = {
    objective: "Check the boundary case. ".repeat(20),
    deliverable: "An explicit resolution. ".repeat(20),
    ttl_seconds: 1800,
  };
  const renewedQuestion = await call(
    `/v1/sessions/${sessionIdA}/questions/${questionId}/lease`,
    renewalTerms,
    fellowAToken,
    200,
    "presence-lease-renewal",
  );
  const renewedList = await call(`/v1/sessions/${sessionIdA}/leases`, undefined, fellowAToken);
  assert.equal(renewedList.leases.length, 1);
  const objectLease = { lease: renewedList.leases[0] };
  assert.equal(objectLease.lease.lease_id, dedicatedLeaseId);
  assert.equal(objectLease.lease.objective, renewalTerms.objective);
  assert.equal(objectLease.lease.deliverable, renewalTerms.deliverable);
  assert.equal(objectLease.lease.leased_until, renewedQuestion.leased_until);
  // uwr8: a sponsor release without a reason is not screened, so only the
  // event guard keeps a raced release from releasing the lease with no event.
  await assertRacedWriteLeavesNoTrace({
    env,
    fixtures,
    problemId,
    label: "sponsor lease release",
    attempt: () =>
      sponsorCall(
        sponsorA,
        "POST",
        "/v1/sponsors/leases/release",
        "lease.release",
        { problem_id: problemId, object: questionId },
        [409, 500],
      ),
    observe: () =>
      env.DB.prepare(
        "SELECT lease_id, status, released_by FROM leases WHERE problem_id = ? ORDER BY lease_id",
      )
        .bind(problemId)
        .all()
        .then((result) => result.results),
  });

  const snapshot = async (sessionId, problem) => {
    const [session, questions, leases, cursor] = await env.DB.batch([
      env.DB.prepare(
        "SELECT last_heartbeat_at, idle_close_at FROM sessions WHERE session_id = ?",
      ).bind(sessionId),
      env.DB.prepare(
        "SELECT question_id, leased_until FROM questions WHERE problem_id = ? ORDER BY question_id",
      ).bind(problem),
      env.DB.prepare(
        "SELECT lease_id, leased_until FROM leases WHERE session_id = ? ORDER BY lease_id",
      ).bind(sessionId),
      env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?").bind(problem),
    ]);
    return [session.results, questions.results, leases.results, cursor.results];
  };

  // Fellow A pulses heartbeat -> active lease should be renewed
  const hb2 = await call(
    `/v1/sessions/${sessionIdA}/heartbeat`,
    {},
    fellowAToken,
    200,
    "presence-pulse-2",
  );
  const parsedHb2 = SessionHeartbeatResponseSchema.parse(hb2);
  assert.equal(parsedHb2.session_id, sessionIdA);
  assert.deepEqual(parsedHb2.renewed_leases, [objectLease.lease.object]);
  assert.equal(
    (
      await env.DB.prepare("SELECT leased_until FROM questions WHERE question_id = ?")
        .bind(questionId)
        .first()
    ).leased_until,
    renewedQuestion.leased_until,
    "heartbeat updates live coordination without rewriting the recorded question lease term",
  );

  // Lease-expiry warning (1e7): the production sweep warns the holder once per
  // lease term, inside the window only, privately, and a repeat adds nothing.
  const warnings = async (token, leaseId) =>
    (await call("/v1/inbox", undefined, token)).items.filter(
      (item) => item.type === "lease_expiry_warning" && item.target_id === leaseId,
    );
  const ownerInbox = async () =>
    SponsorInboxResponseSchema.parse(
      await sponsorCall(sponsorA, "POST", "/v1/sponsors/inbox", "inbox.read", {
        fellow_id: objectLease.lease.fellow_id,
      }),
    );
  const leaseDeadline = async () => {
    const row = await env.DB.prepare("SELECT leased_until FROM leases WHERE lease_id = ?")
      .bind(objectLease.lease.lease_id)
      .first();
    return Date.parse(row.leased_until);
  };
  const warnInitialTerm = async () => {
    assert.equal(typeof fixtures.warnLeasesTick, "function", "the production sweep is wired");
    const deadline = await leaseDeadline();
    assert.equal((await fixtures.warnLeasesTick(deadline - 30 * 60_000)).warned, 0, "not yet");
    assert.deepEqual(await warnings(fellowAToken, objectLease.lease.lease_id), []);
    const inside = deadline - 10 * 60_000;
    const [first, raced] = await Promise.all([
      fixtures.warnLeasesTick(inside),
      fixtures.warnLeasesTick(inside),
    ]);
    assert.equal(first.warned + raced.warned >= 1, true);
    assert.equal((await fixtures.warnLeasesTick(inside + 60_000)).warned, 0, "one per term");
    const warned = await warnings(fellowAToken, objectLease.lease.lease_id);
    assert.equal(warned.length, 1, "exactly one warning for the lease term");
    assert.equal(warned[0].expires_at, deadline, "the warning expires with the lease");
    assert.ok(warned[0].next_actions?.every((action) => !action.url.includes("/release")));
    return warned[0];
  };
  const initialWarning = await warnInitialTerm();
  const beforeRenewal = await ownerInbox();
  assert.ok(beforeRenewal.items.some((item) => item.id === initialWarning.id));
  assert.ok(
    new Date(parsedHb2.last_heartbeat_at).getTime() >=
      new Date(parsedHb1.last_heartbeat_at).getTime(),
  );
  const afterPulse = await snapshot(sessionIdA, problemId);
  const duplicates = await Promise.all(
    Array.from({ length: 3 }, () =>
      call(`/v1/sessions/${sessionIdA}/heartbeat`, {}, fellowAToken, 200, "presence-pulse-2"),
    ),
  );
  for (const duplicate of duplicates) assert.deepEqual(duplicate, hb2);
  assert.deepEqual(await snapshot(sessionIdA, problemId), afterPulse);
  const concurrent = await Promise.all(
    Array.from({ length: 3 }, () =>
      call(
        `/v1/sessions/${sessionIdA}/heartbeat`,
        {},
        fellowAToken,
        200,
        "presence-concurrent-pulse",
      ),
    ),
  );
  for (const response of concurrent) assert.deepEqual(response, concurrent[0]);
  const afterConcurrent = await snapshot(sessionIdA, problemId);
  assert.deepEqual(afterConcurrent[0], [
    {
      last_heartbeat_at: concurrent[0].last_heartbeat_at,
      idle_close_at: concurrent[0].idle_close_at,
    },
  ]);
  assert.deepEqual(afterConcurrent[3], afterPulse[3]);
  const renewedDeadline = await leaseDeadline();
  assert.ok(renewedDeadline > initialWarning.expires_at);
  assert.deepEqual(
    await warnings(fellowAToken, objectLease.lease.lease_id),
    [],
    "a heartbeat retires the old term's expiry warning",
  );
  const afterRenewal = await ownerInbox();
  assert.ok(!afterRenewal.items.some((item) => item.id === initialWarning.id));
  assert.equal(
    afterRenewal.fellow_unacknowledged_count,
    beforeRenewal.fellow_unacknowledged_count - 1,
  );
  assert.equal(
    (await call("/v1/hello", undefined, fellowAToken)).inbox.unacknowledged_count,
    afterRenewal.fellow_unacknowledged_count,
  );
  assert.equal(
    (await call("/v1/inbox/ack", { notice_ids: [initialWarning.id] }, fellowAToken))
      .acknowledged_count,
    0,
  );
  await fixtures.warnLeasesTick(renewedDeadline - 10 * 60_000);
  const renewedWarnings = await warnings(fellowAToken, objectLease.lease.lease_id);
  assert.equal(renewedWarnings.length, 1);
  assert.equal(renewedWarnings[0].expires_at, renewedDeadline);
  assert.ok(renewedWarnings[0].seq > initialWarning.seq);
  const nextWarning = await call(
    `/v1/inbox?since=${initialWarning.seq - 1}&limit=1`,
    undefined,
    fellowAToken,
  );
  assert.equal(nextWarning.items[0].id, renewedWarnings[0].id);
  await call("/v1/inbox/ack", { until_seq: initialWarning.seq }, fellowAToken);
  assert.deepEqual(
    await env.DB.prepare("SELECT acknowledged_at FROM fellow_inbox_notices WHERE id = ?")
      .bind(initialWarning.id)
      .first(),
    { acknowledged_at: null },
    "the previous notice remains in the sequence without a fabricated acknowledgment",
  );

  // An expired lease remains unchanged while screening holds the challenge.
  const challenger = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "explore" },
    fellowBToken,
    201,
  );
  await env.DB.prepare("UPDATE leases SET leased_until = ? WHERE lease_id = ?")
    .bind("2000-01-01T00:00:00.000Z", objectLease.lease.lease_id)
    .run();
  const challengePath = `/v1/sessions/${challenger.session_id}/leases/${questionId}/challenge`;
  const challengeBody = { reason: "The lease expired without a completed boundary check." };
  const challengeSnapshot = async () => {
    const results = await env.DB.batch([
      env.DB.prepare("SELECT status, challenge_reason FROM leases WHERE lease_id = ?").bind(
        objectLease.lease.lease_id,
      ),
      env.DB.prepare("SELECT id, type FROM events WHERE problem_id = ? ORDER BY seq").bind(
        problemId,
      ),
      env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?").bind(problemId),
      env.DB.prepare(
        "SELECT s.event_id FROM screening_publications s JOIN events e ON e.id = s.event_id WHERE e.problem_id = ? ORDER BY e.seq",
      ).bind(problemId),
    ]);
    return results.map((result) => result.results);
  };
  const beforeChallenge = await challengeSnapshot();
  const beforeChallengeScreens = await fixtures.screeningCalls();
  await fixtures.setScreenMode("quarantine");
  const held = await call(
    challengePath,
    challengeBody,
    fellowBToken,
    202,
    "presence-challenge-held",
  );
  assert.equal(held.code, "SCREENING_HOLD");
  // The screen reads the words that would be published, not a stand-in (0qrf).
  const screenedText = async () => JSON.parse((await fixtures.lastScreening()).statement);
  assert.equal((await screenedText()).reason, challengeBody.reason);
  assert.deepEqual(await challengeSnapshot(), beforeChallenge);
  assert.equal(await fixtures.screeningCalls(), beforeChallengeScreens + 1);

  await fixtures.setScreenMode("pass");
  const challenged = await call(
    challengePath,
    challengeBody,
    fellowBToken,
    200,
    "presence-challenge-pass",
  );
  assert.equal(challenged.status, "challenged");
  assert.equal(challenged.lease_id, objectLease.lease.lease_id);
  assert.equal(challenged.ok, true);
  const afterChallenge = await challengeSnapshot();
  assert.deepEqual(afterChallenge[0], [
    { status: "challenged", challenge_reason: challengeBody.reason },
  ]);
  assert.deepEqual(afterChallenge[1].slice(0, -1), beforeChallenge[1]);
  const challengeEvent = afterChallenge[1].at(-1);
  assert.equal(challengeEvent.type, "lease.challenged");
  assert.deepEqual(afterChallenge[2], [{ public_seq: beforeChallenge[2][0].public_seq + 1 }]);
  assert.deepEqual(afterChallenge[3], [...beforeChallenge[3], { event_id: challengeEvent.id }]);
  assert.equal(await fixtures.screeningCalls(), beforeChallengeScreens + 2);
  assert.deepEqual(
    await call(challengePath, challengeBody, fellowBToken, 200, "presence-challenge-pass"),
    challenged,
  );
  assert.deepEqual(await challengeSnapshot(), afterChallenge);
  assert.equal(await fixtures.screeningCalls(), beforeChallengeScreens + 2);

  // A challenge is a recorded concern, never an early transfer of an
  // unexpired reservation. Exercise the idle-holder path through real HTTP.
  const protectedRequest = {
    object: questionId,
    objective: "Independently check the boundary while retaining coordination.",
    deliverable: "A scoped boundary calculation.",
  };
  const protectedLease = (
    await call(`/v1/sessions/${challenger.session_id}/leases`, protectedRequest, fellowBToken, 201)
  ).lease;
  await env.DB.prepare(
    "UPDATE sessions SET last_heartbeat_at = ?1, last_activity_at = ?1 WHERE session_id = ?2",
  )
    .bind(new Date(Date.now() - 31 * 60_000).toISOString(), challenger.session_id)
    .run();
  const challengedUnexpired = await call(
    `/v1/sessions/${sessionIdA}/leases/${protectedLease.lease_id}/challenge`,
    { reason: "The holder is idle; request coordination without taking the reservation." },
    fellowAToken,
    200,
    "presence-unexpired-challenge",
  );
  const conflict = await call(
    `/v1/sessions/${sessionIdA}/leases`,
    protectedRequest,
    fellowAToken,
    409,
  );
  assert.equal(conflict.code, "LEASED", "a challenge never transfers an unexpired lease");
  const challengedList = await call(
    `/v1/sessions/${challenger.session_id}/leases`,
    undefined,
    fellowBToken,
  );
  assert.equal(challengedList.leases.length, 1);
  assert.equal(challengedList.leases[0].lease_id, protectedLease.lease_id);
  assert.equal(challengedList.leases[0].status, "challenged");
  assert.equal(challengedList.leases[0].challenge_reason, challengedUnexpired.reason);
  const challengedPack = await call(
    `/v1/sessions/${challenger.session_id}/pack?profile=working&max_tokens=8000`,
    undefined,
    fellowBToken,
  );
  assert.equal(
    JSON.parse(challengedPack.items.find((item) => item.id === protectedLease.lease_id).body)
      .status,
    "challenged",
  );
  const renewedChallenge = SessionHeartbeatResponseSchema.parse(
    await call(`/v1/sessions/${challenger.session_id}/heartbeat`, {}, fellowBToken),
  );
  assert.ok(renewedChallenge.renewed_leases.includes(protectedLease.object));
  const retainedChallenge = await env.DB.prepare(
    "SELECT status, leased_until, challenge_reason FROM leases WHERE lease_id = ?",
  )
    .bind(protectedLease.lease_id)
    .first();
  assert.equal(retainedChallenge.status, "challenged");
  assert.equal(retainedChallenge.challenge_reason, challengedUnexpired.reason);
  assert.ok(Date.parse(retainedChallenge.leased_until) >= Date.parse(protectedLease.leased_until));
  const challengedOwnerPage = SponsorLeaseListResponseSchema.parse(
    await sponsorCall(sponsorB, "POST", "/v1/sponsors/leases", "lease.list", {}),
  );
  assert.deepEqual(
    challengedOwnerPage.leases.map((lease) => [lease.lease_id, lease.status]),
    [[protectedLease.lease_id, "challenged"]],
  );
  await fixtures.warnLeasesTick(Date.parse(retainedChallenge.leased_until) - 10 * 60_000);
  assert.equal((await warnings(fellowBToken, protectedLease.lease_id)).length, 1);
  const sponsorReleasedChallenge = await sponsorCall(
    sponsorB,
    "POST",
    "/v1/sponsors/leases/release",
    "lease.release",
    {
      problem_id: problemId,
      object: protectedLease.lease_id,
      reason: "The holder has stopped, so another Fellow may take the boundary check.",
    },
    200,
  );
  assert.equal(sponsorReleasedChallenge.status, "released");
  assert.equal(
    (await screenedText()).reason,
    "The holder has stopped, so another Fellow may take the boundary check.",
  );
  assert.deepEqual(
    await warnings(fellowBToken, protectedLease.lease_id),
    [],
    "sponsor release immediately retires the challenged lease warning",
  );
  await call(
    `/v1/sessions/${sessionIdA}/questions/${questionId}/lease`,
    { ttl_seconds: 1800 },
    fellowAToken,
    200,
  );
  const closingLease = (await call(`/v1/sessions/${sessionIdA}/leases`, undefined, fellowAToken))
    .leases[0];
  await env.DB.prepare(
    "UPDATE sessions SET last_heartbeat_at = ?1, last_activity_at = ?1 WHERE session_id = ?2",
  )
    .bind(new Date(Date.now() - 31 * 60_000).toISOString(), sessionIdA)
    .run();
  await call(
    `/v1/sessions/${challenger.session_id}/leases/${closingLease.lease_id}/challenge`,
    { reason: "The replacement holder is idle; its session close must release this reservation." },
    fellowBToken,
    200,
  );

  // 10. Close session and verify subsequent heartbeat rejection (409 SESSION_CLOSED)
  const closeRes = await call(
    `/v1/sessions/${sessionIdA}/close`,
    {
      handback: "Completed presence and lease testing.",
      promote: [],
      keep: [],
      discard: [],
    },
    fellowAToken,
    201,
    "presence-close-key",
  );
  assert.equal(closeRes.session_id, sessionIdA);
  assert.deepEqual(
    await env.DB.prepare("SELECT status FROM leases WHERE lease_id = ?")
      .bind(closingLease.lease_id)
      .first(),
    { status: "released" },
    "closing the holder's session releases challenged reservations",
  );

  const closedHeartbeat = await call(`/v1/sessions/${sessionIdA}/heartbeat`, {}, fellowAToken, 409);
  assert.equal(closedHeartbeat.code, "SESSION_CLOSED");
  const afterClose = await snapshot(sessionIdA, problemId);
  assert.deepEqual(
    await call(`/v1/sessions/${sessionIdA}/heartbeat`, {}, fellowAToken, 200, "presence-pulse-2"),
    hb2,
  );
  assert.deepEqual(await snapshot(sessionIdA, problemId), afterClose);

  // Only one session per Fellow/problem may be open. After a real close and
  // reopen, the old question projection's future term must not resurrect the
  // reservation that belonged to the previous session.
  const reopened = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "explore" },
    fellowAToken,
    201,
  );
  assert.notEqual(reopened.session_id, sessionIdA);
  const reopenedHeartbeat = await call(
    `/v1/sessions/${reopened.session_id}/heartbeat`,
    {},
    fellowAToken,
    200,
  );
  assert.deepEqual(reopenedHeartbeat.renewed_leases, []);
  assert.equal(
    (
      await env.DB.prepare("SELECT status FROM leases WHERE lease_id = ?")
        .bind(closingLease.lease_id)
        .first()
    ).status,
    "released",
  );
  await call(
    `/v1/sessions/${reopened.session_id}/close`,
    {
      handback: "Historical question terms do not reopen a released reservation.",
      promote: [],
      keep: [],
      discard: [],
    },
    fellowAToken,
    201,
  );

  // Helper: create a genuinely published, active problem through the real
  // product path (propose -> sponsor publish -> independent statement-clear)
  // so governance writes verify a real problem.admitted formulation event.
  const publishActiveProblem = async (ownerSponsor, ownerToken, label) => {
    const proposed = await call(
      "/v1/problems",
      {
        title: `Heartbeat Governance Test Problem (${label})`,
        statement: `Verify heartbeat recovery and lease boundaries under ${label} governance transitions.`,
        falsifier: `A recorded counterexample violating ${label} heartbeat admission invariants.`,
        motivation: `Exercise real published governance for ${label}.`,
        areas: ["number-theory"],
      },
      ownerToken,
      201,
    );
    const createdId = proposed.problem.id;
    await sponsorCall(
      ownerSponsor,
      "POST",
      `/v1/sponsors/problems/${createdId}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
      200,
    );
    const revSession = await call(
      "/v1/sessions",
      { problem_id: createdId, intent: "review" },
      fellowBToken,
      201,
    );
    await call(
      `/v1/problems/${createdId}/statement-review`,
      {
        session_id: revSession.session_id,
        statement_version: 1,
        verdict: "statement-clear",
        basis: `Verified formulation for ${label} governance test.`,
      },
      fellowBToken,
      200,
    );
    await call(
      `/v1/sessions/${revSession.session_id}/close`,
      { handback: `Statement review complete for ${label}.` },
      fellowBToken,
      201,
    );
    return createdId;
  };

  // A completed private pulse remains recoverable after governance changes.
  // Fresh pulses must honor those changes and leave no retained success behind.
  const fellowA = (await call("/v1/hello", undefined, fellowAToken)).fellow.fellow_id;
  for (const mode of ["archived-read-only", "open", "approval-required", "invite-only"]) {
    const modeSponsor = `usr_hb_gov_${mode.replaceAll("-", "_")}`;
    const modeOwnerToken = await enroll(`hb-gov-owner-${mode}`, modeSponsor);
    const problem = await publishActiveProblem(modeSponsor, modeOwnerToken, `mode-${mode}`);
    const session = await call(
      "/v1/sessions",
      { problem_id: problem, intent: "explore" },
      fellowAToken,
      201,
    );
    const id = session.session_id;
    const question = await call(
      `/v1/sessions/${id}/questions`,
      { body_md: "Which finite boundary remains to be checked?", target_refs: [] },
      fellowAToken,
      201,
    );
    await call(
      `/v1/sessions/${id}/questions/${question.question_id}/lease`,
      { ttl_seconds: 1800 },
      fellowAToken,
      200,
    );
    const lease = (await call(`/v1/sessions/${id}/leases`, undefined, fellowAToken)).leases[0];
    const heartbeatPath = `/v1/sessions/${id}/heartbeat`;
    const key = `presence-before-${mode}`;
    const accepted = await call(heartbeatPath, {}, fellowAToken, 200, key);
    assert.deepEqual(accepted.renewed_leases, [lease.object]);
    const governancePath = `/v1/sponsors/problems/${problem}/lifecycle`;
    const govern = (body) =>
      sponsorCall(modeSponsor, "POST", governancePath, "problem-lifecycle", body, 200);
    await govern({ action: "set-admission-mode", mode });
    if (mode !== "archived-read-only")
      await govern({ action: "manage-member", operation: "remove", target_fellow_id: fellowA });
    const afterGovernance = await snapshot(id, problem);
    assert.deepEqual(await call(heartbeatPath, {}, fellowAToken, 200, key), accepted);
    const refusedKey = `presence-after-${mode}`;
    const refused = await call(heartbeatPath, {}, fellowAToken, 403, refusedKey);
    assert.equal(refused.code, "WRITE_REFUSED");
    assert.ok(refused.fix_hint.includes("same Idempotency-Key"));
    assert.deepEqual(await snapshot(id, problem), afterGovernance);
    assert.equal(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM session_write_replays WHERE scope = 'session_heartbeat' AND idempotency_key = ?",
        )
          .bind(refusedKey)
          .first()
      ).n,
      0,
    );
    await govern({ action: "set-admission-mode", mode: "open" });
    if (mode !== "archived-read-only")
      await govern({
        action: "manage-member",
        operation: "set-role",
        target_fellow_id: fellowA,
        role: "contributor",
      });
    await call(heartbeatPath, {}, fellowAToken, 200, refusedKey);
    await call(
      `/v1/sessions/${id}/close`,
      {
        handback: "Recovered the committed heartbeat receipt after workspace governance changed.",
        promote: [],
        keep: [],
        discard: [],
      },
      fellowAToken,
      201,
    );
  }

  for (const mutation of ["close", "revoke", "pause", "release", "archive", "remove-member"]) {
    const sponsor = `usr_heartbeat_race_${mutation}`;
    const token = await enroll(`heartbeat-race-${mutation}`, sponsor);
    const problem = await publishActiveProblem(sponsor, token, `race-${mutation}`);
    const session = await call(
      "/v1/sessions",
      { problem_id: problem, intent: "explore" },
      token,
      201,
    );
    const id = session.session_id;
    const question = await call(
      `/v1/sessions/${id}/questions`,
      {
        body_md: "Does this boundary case need an independent check?",
        target_refs: [],
      },
      token,
      201,
    );
    await call(
      `/v1/sessions/${id}/questions/${question.question_id}/lease`,
      { ttl_seconds: 1800 },
      token,
      200,
    );
    const before = await snapshot(id, problem);
    const key = `presence-race-${mutation}`;
    const result = await fixtures.heartbeatAfterPrecheck(token, id, key, mutation);
    assert.equal(result.changed, true, "race must occur after route reads and before its batch");
    assert.equal(
      result.status,
      { close: 409, release: 200 }[mutation] ?? 403,
      JSON.stringify({ mutation, diagnosis: result.body }),
    );
    const after = await snapshot(id, problem);
    if (mutation === "release") {
      // The Fellow is still allowed to work, so the pulse looks again: it counts,
      // and the lease that went away is neither listed nor renewed.
      const pulse = SessionHeartbeatResponseSchema.parse(result.body);
      assert.deepEqual(pulse.renewed_leases, []);
      assert.deepEqual(after.slice(1), before.slice(1), "a released lease is not renewed");
      assert.equal(after[0][0].last_heartbeat_at, pulse.last_heartbeat_at);
      assert.ok(after[0][0].last_heartbeat_at > before[0][0].last_heartbeat_at);
      assert.deepEqual(
        await call(`/v1/sessions/${id}/heartbeat`, {}, token, 200, key),
        result.body,
        "the retained receipt is the second look's answer",
      );
      continue;
    }
    if (mutation === "archive" || mutation === "remove-member") {
      assert.deepEqual(after.slice(0, 3), before.slice(0, 3), "losing pulse must renew nothing");
      assert.deepEqual(after[3], [{ public_seq: before[3][0].public_seq + 1 }]);
      assert.ok(result.body.fix_hint.includes("same Idempotency-Key"));
    } else assert.deepEqual(after, before, "losing pulse must renew nothing");
    const replay = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM session_write_replays WHERE scope = 'session_heartbeat' AND idempotency_key = ?",
    )
      .bind(key)
      .first();
    assert.equal(replay.n, 0, "refused pulse must not retain a successful replay");
  }

  // Sponsor recovery is a real signed administrative path, including a paused
  // Fellow. Retrying the old exact lease must never release a new reservation
  // acquired on the same object after that first command committed.
  const recoverySponsor = "usr_sponsor_lease_recovery";
  const recoveryToken = await enroll("sponsor-lease-recovery-fellow", recoverySponsor);
  const recoveryProblem = "P-SPONSOR-LEASE-RECOVERY";
  await fixtures.seedProblem(recoveryProblem, recoverySponsor);
  const recoverySession = await call(
    "/v1/sessions",
    { problem_id: recoveryProblem, intent: "explore" },
    recoveryToken,
    201,
  );
  const recoveryQuestion = await call(
    `/v1/sessions/${recoverySession.session_id}/questions`,
    { body_md: "Which boundary cases need an independent check?", target_refs: [] },
    recoveryToken,
    201,
  );
  const acquireRecoveryLease = () =>
    call(
      `/v1/sessions/${recoverySession.session_id}/leases`,
      {
        object: recoveryQuestion.question_id,
        objective: "Check the boundary cases",
        deliverable: "A scoped review with a counterexample attempt",
      },
      recoveryToken,
      201,
    );
  const recoveryLease = (await acquireRecoveryLease()).lease;
  const listPath = "/v1/sponsors/leases";
  const releasePath = "/v1/sponsors/leases/release";
  const list = async (sponsor = recoverySponsor) =>
    SponsorLeaseListResponseSchema.parse(
      await sponsorCall(sponsor, "POST", listPath, "lease.list", {}),
    );
  const releaseExact = (lease, sponsor = recoverySponsor, expected = 200, reason = undefined) =>
    sponsorCall(
      sponsor,
      "POST",
      releasePath,
      "lease.release",
      { problem_id: recoveryProblem, object: lease.lease_id, reason },
      expected,
      releasePath,
      `console-lease-release-${lease.lease_id}`,
    );
  const publicState = () =>
    env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?").bind(recoveryProblem).first();
  const beforeReads = await publicState();
  const ownerPage = await list();
  assert.equal(ownerPage.sponsor_id, recoverySponsor);
  assert.equal(ownerPage.leases.length, 1);
  assert.equal(ownerPage.leases[0].lease_id, recoveryLease.lease_id);
  assert.equal(ownerPage.leases[0].object, recoveryLease.object);
  assert.equal(ownerPage.next_cursor, null);
  assert.ok(!JSON.stringify(ownerPage).includes(recoveryLease.objective));
  assert.deepEqual((await list(sponsorB)).leases, []);
  assert.deepEqual(await publicState(), beforeReads, "private discovery appends no public event");
  const denied = await releaseExact(recoveryLease, sponsorB, 403);
  assert.equal(denied.code, "NOT_LESSEE_SPONSOR");
  const firstRelease = SponsorLeaseReleaseResponseSchema.parse(await releaseExact(recoveryLease));
  assert.equal(firstRelease.lease_id, recoveryLease.lease_id);
  assert.equal(firstRelease.released_by, recoverySponsor);
  assert.deepEqual((await list()).leases, []);

  const replacementLease = (await acquireRecoveryLease()).lease;
  assert.notEqual(replacementLease.lease_id, recoveryLease.lease_id);
  assert.equal(replacementLease.object, recoveryLease.object);
  const beforeRetry = await publicState();
  assert.deepEqual(await releaseExact(recoveryLease), firstRelease);
  assert.deepEqual(
    await publicState(),
    beforeRetry,
    "an old retry appends no second release event",
  );
  const replacementPage = await list();
  assert.deepEqual(
    replacementPage.leases.map((lease) => lease.lease_id),
    [replacementLease.lease_id],
  );
  const releaseEvents = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE problem_id = ? AND type = 'lease.released'",
  )
    .bind(recoveryProblem)
    .first();
  assert.equal(releaseEvents.n, 1);

  await sponsorCall(recoverySponsor, "POST", "/v1/fellows/lifecycle", "fellow.lifecycle.change", {
    fellow_id: recoveryLease.fellow_id,
    status: "paused",
    confirm: "change-fellow-lifecycle",
    step_up_authenticated_at: Math.floor(Date.now() / 1000),
  });
  assert.deepEqual(
    (await list()).leases.map((lease) => lease.lease_id),
    [replacementLease.lease_id],
  );
  const reason = "The boundary cases are checked elsewhere, so this question is free again.";
  const withReason = () => releaseExact(replacementLease, recoverySponsor, 200, reason);
  // Refusals of the Fellow's own texts do not make its sponsor's reason wait (ejsx.81).
  await env.DB.batch(
    ["1", "2", "3"].map((digit) =>
      env.DB.prepare(
        `INSERT INTO screening_refusals (refusal_id, fellow_id, sponsor_id, problem_id, outcome,
           coarse_category, input_digest, created_at)
         VALUES (?, ?, ?, ?, 'reject', 'harassment', ?, ?)`,
      ).bind(
        `SR-lease-${digit}`,
        recoveryLease.fellow_id,
        recoverySponsor,
        recoveryProblem,
        digit.repeat(64),
        new Date().toISOString(),
      ),
    ),
  );
  const pausedRelease = SponsorLeaseReleaseResponseSchema.parse(await withReason());
  assert.equal(pausedRelease.lease_id, replacementLease.lease_id);
  assert.deepEqual(await withReason(), pausedRelease);
  const recorded = await env.DB.prepare(
    `SELECT e.actor_fellow_id, json_extract(c.payload_json, '$.reason') AS reason
       FROM events e JOIN event_content c ON c.event_id = e.id
       JOIN screening_publications s ON s.event_id = e.id
      WHERE e.problem_id = ? AND e.type = 'lease.released'`,
  )
    .bind(recoveryProblem)
    .all();
  assert.deepEqual(recorded.results, [{ actor_fellow_id: recoveryLease.fellow_id, reason }]);
  assert.deepEqual((await list()).leases, []);
  const replacementSession = await call(
    "/v1/sessions",
    { problem_id: recoveryProblem, intent: "explore" },
    fellowBToken,
    201,
  );
  const resumedWork = await call(
    `/v1/sessions/${replacementSession.session_id}/leases`,
    {
      object: recoveryQuestion.question_id,
      objective: "Independently check the boundary cases",
      deliverable: "A scoped independent review",
    },
    fellowBToken,
    201,
  );
  assert.equal(resumedWork.lease.sponsor_id, sponsorB);
  assert.equal(resumedWork.lease.object, recoveryLease.object);
  assert.equal(resumedWork.lease.status, "active");
  for (const finished of [challenger, replacementSession]) {
    await call(
      `/v1/sessions/${finished.session_id}/close`,
      {
        handback:
          "The completed lease recovery check is handed back before beginning another task.",
        promote: [],
        keep: [],
        discard: [],
      },
      fellowBToken,
      201,
    );
  }
  console.log(
    JSON.stringify({
      stage: "canonical-question-lease-lifecycle",
      status: "pass",
      same_session_renewal: true,
      exact_dedicated_terms: true,
      heartbeat_preserves_history: true,
      sponsor_release: true,
      close_reopen_does_not_revive: true,
    }),
  );

  // Two real concurrent HTTP requests through different lease endpoints
  // must elect one reservation and one event, with an exact winner replay.
  const raceProblem = "P-QUESTION-LEASE-RACE";
  await fixtures.seedProblem(raceProblem, sponsorA);
  const raceSessions = await Promise.all(
    [fellowAToken, fellowBToken].map((token) =>
      call("/v1/sessions", { problem_id: raceProblem, intent: "explore" }, token, 201),
    ),
  );
  const raceQuestion = await call(
    `/v1/sessions/${raceSessions[0].session_id}/questions`,
    {
      body_md: "Which finite boundary case determines the proposed invariant?",
    },
    fellowAToken,
    201,
  );
  const raceRequests = [
    {
      path: `/v1/sessions/${raceSessions[0].session_id}/questions/${raceQuestion.question_id}/lease`,
      body: { ttl_seconds: 600 },
      token: fellowAToken,
      key: "question-race-dedicated",
    },
    {
      path: `/v1/sessions/${raceSessions[1].session_id}/leases`,
      body: {
        object: raceQuestion.question_id,
        objective: "Check the finite boundary",
        deliverable: "A scoped resolution",
        ttl_seconds: 600,
      },
      token: fellowBToken,
      key: "question-race-generic",
    },
  ];
  const raced = await Promise.all(
    raceRequests.map((request) =>
      call(request.path, request.body, request.token, null, request.key),
    ),
  );
  assert.equal(raced.filter((result) => result.ok === true).length, 1, JSON.stringify(raced));
  const winnerIndex = raced.findIndex((result) => result.ok === true);
  const winner = raceRequests[winnerIndex];
  const loser = raced[1 - winnerIndex];
  assert.ok(
    [
      "LEASED",
      "QUESTION_ALREADY_LEASED",
      "OBJECT_VERSION_CONFLICT",
      "SCREENING_CONTEXT_STALE",
    ].includes(loser.code),
  );
  const liveRaced = await env.DB.prepare(
    "SELECT * FROM leases WHERE problem_id = ? AND status IN ('active', 'challenged')",
  )
    .bind(raceProblem)
    .all();
  assert.equal(liveRaced.results.length, 1);
  const raceEvents = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE problem_id = ? AND type IN ('question.leased', 'lease.acquired')",
  )
    .bind(raceProblem)
    .first();
  assert.equal(raceEvents.n, 1);
  assert.deepEqual(
    await call(winner.path, winner.body, winner.token, 200, winner.key),
    raced[winnerIndex],
  );
  assert.equal(
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM session_write_replays WHERE idempotency_key = ?",
      )
        .bind(raceRequests[1 - winnerIndex].key)
        .first()
    ).n,
    0,
  );
  for (const [index, token] of [fellowAToken, fellowBToken].entries()) {
    await call(
      `/v1/sessions/${raceSessions[index].session_id}/close`,
      {
        handback: "Concurrent question lease coordination verified.",
        promote: [],
        keep: [],
        discard: [],
      },
      token,
      201,
    );
  }
  assert.equal(
    (
      await env.DB.prepare("SELECT status FROM leases WHERE lease_id = ?")
        .bind(liveRaced.results[0].lease_id)
        .first()
    ).status,
    "released",
  );

  // A review belongs to the lease intent. An identical retry may reach a
  // later clock tick and acquisition may mint a fresh publication ID.
  const reviewProblem = "P-LEASE-REVIEW-INTENT";
  const reviewSponsor = "usr_lease_review_intent";
  const reviewToken = await enroll("lease-review-intent", reviewSponsor);
  await fixtures.seedProblem(reviewProblem, reviewSponsor);
  const leaseReviewSession = await call(
    "/v1/sessions",
    { problem_id: reviewProblem, intent: "explore" },
    reviewToken,
    201,
  );
  const reviewBase = `/v1/sessions/${leaseReviewSession.session_id}`;
  const reviewQuestion = await call(
    `${reviewBase}/questions`,
    { body_md: "Which finite cases should the reviewer calculate?", target_refs: [] },
    reviewToken,
    201,
  );
  // Unified question reservations (403db9c4) share one lease table across
  // /questions/:qid/lease and /leases; use a second question for the generic
  // lease-acquisition review path so each route is independently exercised.
  const reviewQuestion2 = await call(
    `${reviewBase}/questions`,
    {
      body_md: "Which independent finite cases should the second calculation verify?",
      target_refs: [],
    },
    reviewToken,
    201,
  );
  const reviewedEffects = () =>
    env.DB.prepare(
      `SELECT
         (SELECT public_seq FROM problems WHERE id = ?1) AS seq,
         (SELECT COUNT(*) FROM screening_cases WHERE problem_id = ?1) AS cases`,
    )
      .bind(reviewProblem)
      .first();
  const deleteLease = async (path, body, token, expected, key) => {
    const response = await worker.fetch(`${origin}${path}`, {
      method: "DELETE",
      headers: {
        "User-Agent": userAgent,
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, path);
    return response.json();
  };
  for (const [name, path, body, success, send = call] of [
    [
      "question-lease",
      `${reviewBase}/questions/${reviewQuestion.question_id}/lease`,
      { objective: "Check two finite cases", deliverable: "A calculation", ttl_seconds: 900 },
      200,
    ],
    [
      "object-lease",
      `${reviewBase}/leases`,
      {
        object: reviewQuestion2.question_id,
        objective: "Check an independent case",
        deliverable: "Another calculation",
        ttl_seconds: 1800,
      },
      201,
    ],
    [
      "fellow-release",
      `${reviewBase}/leases/${reviewQuestion2.question_id}/release`,
      { reason: "Both finite calculations are ready for review." },
      200,
    ],
    [
      "fellow-release-by-delete",
      `${reviewBase}/leases/${reviewQuestion.question_id}`,
      { reason: "The first finite calculation goes to another Fellow." },
      200,
      deleteLease,
    ],
  ]) {
    const key = `lease-review-${name}`;
    const before = await reviewedEffects();
    await fixtures.setScreenMode("quarantine");
    const first = await send(path, body, reviewToken, 202, key);
    const screened = await screenedText();
    const retried = await send(path, body, reviewToken, 202, key);
    assert.match(first.case_id, /^QC-/);
    assert.equal(retried.case_id, first.case_id, `${name} must reopen the exact case`);
    assert.deepEqual(await reviewedEffects(), { seq: before.seq, cases: before.cases + 1 });
    const beforeApprovalScreens = await fixtures.screeningCalls();
    await operatorCall("POST", "/v1/operators/quarantine/decision", "operator.quarantine.decide", {
      case_id: first.case_id,
      decision: "release",
      reason: "Reviewed the scoped arithmetic coordination request.",
    });
    const published = await send(path, body, reviewToken, success, key);
    const committed = await env.DB.prepare(
      `SELECT e.created_at, c.payload_json, s.provenance_json FROM events e
       JOIN event_content c ON c.event_id = e.id
       JOIN screening_publications s ON s.event_id = e.id
       WHERE e.problem_id = ? AND e.seq = ?`,
    )
      .bind(reviewProblem, before.seq + 1)
      .first();
    assert.equal(JSON.parse(committed.provenance_json).review_case_id, first.case_id);
    const payload = JSON.parse(committed.payload_json);
    for (const field of ["objective", "deliverable", "reason"]) {
      assert.equal(screened[field], body[field], `${name}: the screen reads the ${field}`);
      assert.equal(payload[field], body[field], `${name}: the event keeps the ${field}`);
    }
    if (body.ttl_seconds !== undefined) {
      assert.equal(
        Date.parse(payload.leased_until) - Date.parse(committed.created_at),
        body.ttl_seconds * 1000,
        name,
      );
    }
    assert.deepEqual(await send(path, body, reviewToken, 200, key), published);
    assert.deepEqual(await reviewedEffects(), { seq: before.seq + 1, cases: before.cases + 1 });
    assert.equal(await fixtures.screeningCalls(), beforeApprovalScreens);
  }
  await fixtures.setScreenMode("pass");

  // Every lease write takes one attempt of the hour that its Fellow and sponsor share with all
  // other publications, also when a person has to look at it first. A sponsor's release without
  // a reason publishes no text and takes none, and neither does a request that has a receipt (0qrf).
  assert.deepEqual(await leaseAttempts(problemId), [
    `leases/acquire by ${sponsorA}: 1 settled_failed`, // The raced one left no lease.
    `leases/acquire by ${sponsorB}: 1 settled_published`,
    `leases/challenge by ${sponsorA}: 1 settled_published`,
    `leases/challenge by ${sponsorB}: 1 settled_held`,
    `leases/challenge by ${sponsorB}: 2 settled_published`,
    `questions/lease by ${sponsorA}: 3 settled_published`,
    `sponsor-lease-release by ${sponsorB}: 1 settled_published`,
  ]);
  assert.deepEqual(await leaseAttempts(recoveryProblem), [
    `leases/acquire by ${sponsorB}: 1 settled_published`,
    `leases/acquire by ${recoverySponsor}: 2 settled_published`,
    `sponsor-lease-release by ${recoverySponsor}: 1 settled_published`,
  ]);
  assert.deepEqual(await leaseAttempts(reviewProblem), [
    `leases/acquire by ${reviewSponsor}: 2 settled_held`,
    `leases/acquire by ${reviewSponsor}: 1 settled_published`,
    `leases/release by ${reviewSponsor}: 4 settled_held`,
    `leases/release by ${reviewSponsor}: 2 settled_published`,
    `questions/lease by ${reviewSponsor}: 2 settled_held`,
    `questions/lease by ${reviewSponsor}: 1 settled_published`,
  ]);

  return {
    kind: "session-presence-journey",
    status: "pass",
    exact_replays: 4,
    concurrent_same_key_requests: 3,
    atomic_races: ["close", "revoke", "pause", "release"],
    unified_question_leases: [
      "cross-endpoint-exclusion",
      "same-session-renewal",
      "one-concurrent-winner",
      "exact-replay",
      "heartbeat",
      "sponsor-release",
      "close",
    ],
    lease_challenge_screening: ["held-without-publication", "pass-with-provenance", "exact-replay"],
    challenged_lease_coordination: [
      "no-force-steal",
      "holder-and-sponsor-visibility",
      "pack-status",
      "heartbeat-preserves-challenge",
      "sponsor-release",
      "session-close-release",
    ],
    sponsor_lease_recovery: [
      "private-owner-list",
      "other-sponsor-refused",
      "exact-id-replay",
      "replacement-preserved",
      "paused-fellow-release",
      "work-reserved-by-another-fellow",
    ],
    lease_review_intent: ["question-lease", "object-lease", "fellow-release"],
    session_id: sessionIdA,
    problem_id: problemId,
    question_id: questionId,
    last_heartbeat_at: parsedHb2.last_heartbeat_at,
  };
}

await runLocalWorkerJourney(sessionPresenceJourney)
  .then((receipt) => {
    console.log(
      JSON.stringify({
        kind: "session-presence-real-bindings-complete",
        status: "pass",
        receipt,
      }),
    );
    process.exit(0);
  })
  .catch((err) => {
    console.error(
      JSON.stringify({
        kind: "session-presence-real-bindings-complete",
        status: "fail",
        // The error class tells an assertion failure from a broken harness.
        error_code: typeof err?.code === "string" ? err.code : (err?.name ?? null),
        error: err instanceof Error ? err.message : String(err),
        error_sha256: createHash("sha256")
          .update(err instanceof Error ? err.message : typeof err)
          .digest("hex"),
      }),
    );
    process.exit(1);
  });
