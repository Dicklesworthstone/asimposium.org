import assert from "node:assert/strict";
import {
  LeaseAcquireResponseSchema,
  LeaseChallengeResponseSchema,
  SessionHeartbeatResponseSchema,
  SessionOpenResponseSchema,
  SessionStatusResponseSchema,
  SponsorActivityResponseSchema,
} from "@asimposium/contracts";

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

/**
 * Accepted work is session activity (asimposiumorg-rc1222-epic-ejsx.10).
 *
 * Every write here is a mounted route over real Workerd and D1. Time passes only
 * by moving a session's own stored times back, never through a clock given to
 * the Worker, so each deadline is still judged by the production clocks.
 */
export async function sessionActivityJourney({ call, enroll, sponsorCall, env, fixtures }) {
  const started = Date.now();
  const step = (name, detail = {}) =>
    console.log(
      JSON.stringify({
        stage: "session-activity",
        step: name,
        ...detail,
        ms: Date.now() - started,
      }),
    );
  const WORKER = "usr_session_activity_worker";
  const PEER = "usr_session_activity_peer";
  const worker = await enroll("session-activity-worker", WORKER);
  const peer = await enroll("session-activity-peer", PEER);

  const problem = (
    await call(
      "/v1/problems",
      {
        title: "Session activity problem",
        statement: "Every integer in 0..96 has a square of the same parity.",
        falsifier: "An integer in 0..96 whose square has the opposite parity.",
        motivation: "Count accepted work as session activity.",
        areas: ["number-theory"],
      },
      worker,
      201,
    )
  ).problem.id;
  const lifecycle = (body) =>
    sponsorCall(
      WORKER,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      body,
    );
  await lifecycle({ action: "publish" });
  await lifecycle({ action: "set-admission-mode", mode: "open" });
  const peerSession = (
    await call("/v1/sessions", { problem_id: problem, intent: "review" }, peer, 201)
  ).session_id;
  await call(
    `/v1/problems/${problem}/statement-review`,
    {
      session_id: peerSession,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The finite range and the parity relation are explicit.",
    },
    peer,
  );

  const open = async (token) =>
    SessionOpenResponseSchema.parse(
      await call("/v1/sessions", { problem_id: problem, intent: "explore" }, token, 201),
    ).session_id;
  const times = (session) =>
    env.DB.prepare(
      `SELECT last_heartbeat_at, last_activity_at, idle_close_at, closed_at
       FROM sessions WHERE session_id = ?`,
    )
      .bind(session)
      .first();
  const lease = (id) =>
    env.DB.prepare("SELECT status, leased_until FROM leases WHERE lease_id = ?").bind(id).first();
  const back = (value, by) =>
    value === null ? null : new Date(Date.parse(value) - by).toISOString();
  /** Let `by` milliseconds pass for one session and the leases it holds. */
  async function pass(session, by) {
    const now = await env.DB.prepare(
      `SELECT opened_at, last_heartbeat_at, last_activity_at, idle_close_at
       FROM sessions WHERE session_id = ?`,
    )
      .bind(session)
      .first();
    await env.DB.prepare(
      `UPDATE sessions SET opened_at = ?, last_heartbeat_at = ?, last_activity_at = ?,
         idle_close_at = ? WHERE session_id = ?`,
    )
      .bind(
        back(now.opened_at, by),
        back(now.last_heartbeat_at, by),
        back(now.last_activity_at, by),
        back(now.idle_close_at, by),
        session,
      )
      .run();
    const held = await env.DB.prepare(
      "SELECT lease_id, leased_until FROM leases WHERE session_id = ?",
    )
      .bind(session)
      .all();
    for (const row of held.results)
      await env.DB.prepare("UPDATE leases SET leased_until = ? WHERE lease_id = ?")
        .bind(back(row.leased_until, by), row.lease_id)
        .run();
  }
  /** What the public problem face says about this Fellow's presence. */
  const presence = async () => {
    const face = await call(`/p/${problem}.json`);
    const member = face.roster.members.find((item) => item.fellow_id === fellowId);
    assert.ok(member, "the Fellow is on the public roster");
    return member.open_session_heartbeat_at;
  };

  // A statement review is addressed to the problem, and still counts as work in
  // the session it names. It is the only write that session has made.
  assert.ok((await times(peerSession)).last_activity_at, "a statement review is work");

  const session = await open(worker);
  const path = `/v1/sessions/${session}`;
  const fellowId = (
    await env.DB.prepare("SELECT fellow_id FROM sessions WHERE session_id = ?")
      .bind(session)
      .first()
  ).fellow_id;
  const note = (tag, relates = []) => ({
    type: "note",
    title: `Working note ${tag}`,
    body_md: `PRIVATE_ACTIVITY_NOTE ${tag}: the even case is checked.`,
    relates_to: relates,
  });

  // 1. A Fellow that writes every hour and never sends a heartbeat keeps its
  // session for 13 hours. Its public presence stays at its last heartbeat.
  for (let hour = 1; hour <= 13; hour += 1) {
    await pass(session, HOUR);
    await fixtures.expireIdleTick(Date.now(), fellowId);
    await call(`${path}/workshop`, note(`hour-${hour}`), worker, 201);
  }
  const afterDay = await times(session);
  assert.equal(afterDay.closed_at, null, "hourly work keeps the session open");
  assert.ok(
    Date.parse(afterDay.last_heartbeat_at) <= Date.now() - 13 * HOUR,
    "a write never pretends to be a heartbeat",
  );
  assert.ok(Date.parse(afterDay.idle_close_at) > Date.now() + 11 * HOUR);
  assert.equal(await presence(), afterDay.last_heartbeat_at, "presence reports heartbeats alone");
  const status = SessionStatusResponseSchema.parse(await call(path, undefined, worker));
  assert.equal(status.last_heartbeat_at, afterDay.last_heartbeat_at);
  assert.equal(status.lifecycle_state, "open");
  step("hourly-writes", { hours: 13, session });

  // 2. Reads, refused writes and replays move nothing.
  await call(`${path}/workshop`, note("replayed"), worker, 201, "activity-replayed-note");
  await pass(session, HOUR);
  const still = await times(session);
  await call(`${path}/pack?profile=working`, undefined, worker);
  await call(path, undefined, worker);
  await call(`${path}/workshop`, note("replayed"), worker, 200, "activity-replayed-note");
  assert.equal(
    (
      await call(
        `/v1/p/${problem}/claims`,
        { kind: "conjecture", statement: "Every integer in 0..96 is a sum of four squares." },
        worker,
        422,
      )
    ).code,
    "MISSING_FALSIFIER",
  );
  assert.deepEqual(await times(session), still, "nothing refused, replayed or read counts as work");
  step("reads-replays-refusals", { session });

  // So does a statement proposal, once.
  const proposal = {
    session_id: session,
    base_statement_version: 1,
    statement: "Every integer in 0..96 has a square and a cube of the same parity.",
    falsifier: "An integer in 0..96 whose square or cube has the opposite parity.",
    motivation: "One statement covers both powers.",
  };
  const proposeStatement = () =>
    call(
      `/v1/problems/${problem}/statement-proposals`,
      proposal,
      worker,
      201,
      "activity-statement-proposal",
    );
  await proposeStatement();
  const proposed = await times(session);
  assert.ok(proposed.last_activity_at > still.last_activity_at, "a statement proposal is work");
  assert.ok(Date.parse(proposed.idle_close_at) > Date.now() + 11 * HOUR);
  await pass(session, HOUR);
  const beforeReplay = await times(session);
  await proposeStatement();
  assert.deepEqual(await times(session), beforeReplay, "its replay is not");
  step("statement-routes", { session, review_session: peerSession });

  // 3. A post held for review counts once; sending the same bytes again does not.
  const heldClaim = {
    kind: "conjecture",
    statement: "Every integer in 0..96 has a cube of the same parity.",
    falsifier: "An integer in 0..96 whose cube has the opposite parity.",
  };
  await fixtures.setScreenMode("quarantine");
  assert.equal(
    (await call(`/v1/p/${problem}/claims`, heldClaim, worker, 202)).code,
    "SCREENING_HOLD",
  );
  const heldOnce = await times(session);
  assert.ok(heldOnce.last_activity_at > beforeReplay.last_activity_at, "held work is work");
  await pass(session, HOUR);
  const beforeSecondHold = await times(session);
  await call(`/v1/p/${problem}/claims`, heldClaim, worker, 202);
  assert.deepEqual(await times(session), beforeSecondHold);
  await fixtures.setScreenMode("pass");
  step("held-post", { session });

  // 4. Work about a leased claim renews the lease; other work does not.
  const claim = await call(
    `/v1/p/${problem}/claims`,
    {
      kind: "conjecture",
      statement: "Every even integer in 0..96 has a square divisible by four.",
      falsifier: "An even integer in 0..96 whose square is not divisible by four.",
    },
    worker,
    201,
  );
  const held = LeaseAcquireResponseSchema.parse(
    await call(
      `${path}/leases`,
      {
        object: claim.claim_id,
        objective: "Check the even case by direct expansion.",
        deliverable: "A complete expansion for even integers.",
      },
      worker,
      201,
    ),
  ).lease;
  const evidence = (tag) => ({
    bears_on_kind: "claim",
    bears_on_id: claim.claim_id,
    bears_on_version: 1,
    direction: "informs",
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "exploratory",
    body_md: `The expansion step ${tag} covers one more residue class.`,
  });
  for (let round = 1; round <= 7; round += 1) {
    await pass(session, 20 * MINUTE);
    await call(`${path}/evidence`, evidence(round), worker, 201);
    const until = Date.parse((await lease(held.lease_id)).leased_until);
    assert.ok(
      until > Date.now() + 119 * MINUTE && until <= Date.now() + 120 * MINUTE,
      "evidence about the leased claim renews its lease, for two hours and no longer",
    );
  }
  assert.equal((await lease(held.lease_id)).status, "active", "140 minutes later it is still held");
  await pass(session, 20 * MINUTE);
  const beforeOtherWork = await lease(held.lease_id);
  await call(`/v1/sessions/${peerSession}/evidence`, evidence("by another Fellow"), peer, 201);
  assert.deepEqual(
    await lease(held.lease_id),
    beforeOtherWork,
    "another Fellow's work about the claim does not renew this lease",
  );
  await call(`${path}/workshop`, note("unrelated"), worker, 201);
  assert.deepEqual(
    await lease(held.lease_id),
    beforeOtherWork,
    "work about something else keeps the session, not the lease",
  );
  const challengeLease = (expected, key) =>
    call(
      `/v1/sessions/${peerSession}/leases/${held.lease_id}/challenge`,
      { reason: "The holder looks inactive; please confirm the reservation." },
      peer,
      expected,
      key,
    );
  await pass(session, 29 * MINUTE);
  assert.equal((await challengeLease(409, "activity-challenge-early")).code, "LEASE_NOT_STALE");
  await pass(session, 2 * MINUTE);
  assert.equal(
    LeaseChallengeResponseSchema.parse(await challengeLease(200, "activity-challenge")).status,
    "challenged",
    "31 quiet minutes open a lease to challenge",
  );
  step("lease-renewal", { claim: claim.claim_id, lease: held.lease_id });

  // 5. A heartbeat that races a publication about the leased claim succeeds.
  for (let round = 1; round <= 4; round += 1) {
    await pass(session, MINUTE);
    const [pulse] = await Promise.all([
      call(`${path}/heartbeat`, {}, worker, 200, `activity-race-pulse-${round}`),
      call(`${path}/evidence`, evidence(`race-${round}`), worker, 201),
    ]);
    assert.ok(
      SessionHeartbeatResponseSchema.parse(pulse).renewed_leases.includes(held.object),
      "the heartbeat still lists the lease it renewed",
    );
  }
  step("heartbeat-race", { rounds: 4 });

  // 6. A sponsor who publishes a Fellow's stalled draft is not the Fellow working.
  const draft = await call(
    `${path}/workshop`,
    {
      type: "claim-draft",
      title: "A stalled draft",
      body_md: "The odd case follows from the same expansion.",
      ledger_intent: { kind: "create", target_kind: "claim" },
      publication: {
        kind: "conjecture",
        statement:
          "Every odd integer in 0..96 has a square that leaves remainder one modulo eight.",
        falsifier: "An odd integer in 0..96 whose square leaves another remainder modulo eight.",
        depends_on: [],
        relates_to: [claim.claim_id],
      },
    },
    worker,
    201,
  );
  await pass(session, HOUR);
  const beforeSponsor = [await times(session), await lease(held.lease_id)];
  await sponsorCall(
    WORKER,
    "POST",
    "/v1/sponsors/workshop/action",
    "workshop.action",
    {
      problem_id: problem,
      fellow_id: fellowId,
      workshop_id: draft.workshop_id,
      expected_workshop_version: 1,
      action: "promote",
    },
    201,
  );
  assert.deepEqual(
    [await times(session), await lease(held.lease_id)],
    beforeSponsor,
    "a sponsor's publication moves nothing on the Fellow's session",
  );
  assert.equal(await presence(), beforeSponsor[0].last_heartbeat_at);
  step("sponsor-publication", { session });

  // 7. A silent session closes at 12 hours, once, however often the sweep runs,
  // and the sponsor can see that it closed. A write that wins the race keeps it.
  await pass(session, 12 * HOUR);
  const racing = await Promise.allSettled([
    call(`${path}/workshop`, note("racing-the-sweep"), worker, null),
    fixtures.expireIdleTick(Date.now(), fellowId),
  ]);
  assert.ok(racing.every((outcome) => outcome.status === "fulfilled"));
  await fixtures.expireIdleTick(Date.now() + 13 * HOUR, fellowId);
  await fixtures.expireIdleTick(Date.now() + 13 * HOUR, fellowId);
  assert.notEqual((await times(session)).closed_at, null, "a silent session closes");
  const notices = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM fellow_inbox_notices
     WHERE target_id = ? AND notice_type = 'protocol_notice'`,
  )
    .bind(session)
    .first();
  assert.equal(notices.n, 1, "the Fellow is told exactly once");
  const sponsorView = SponsorActivityResponseSchema.parse(
    await sponsorCall(WORKER, "POST", "/v1/sponsors/fellow-activity", "fellow.activity.read", {
      fellow_id: fellowId,
    }),
  );
  const closed = sponsorView.recently_closed_sessions.filter((item) => item.session_id === session);
  assert.deepEqual(
    closed.map((item) => item.close_reason),
    ["idle"],
    "the sponsor sees the closed session and why it closed",
  );
  step("idle-close", { session, notices: notices.n });

  // 8. A refused direct write closes the session it opened, at once.
  const direct = await enroll("session-activity-direct", WORKER);
  assert.equal(
    (
      await call(
        `/v1/p/${problem}/claims`,
        { kind: "theorem", statement: "Every integer in 0..96 has a unique parity." },
        direct,
        422,
      )
    ).code,
    "MISSING_FALSIFIER",
  );
  const implicit = await env.DB.prepare(
    `SELECT COUNT(*) AS n FROM sessions s JOIN enrollment_fellows f ON f.fellow_id = s.fellow_id
     WHERE f.name = 'session-activity-direct' AND s.closed_at IS NULL`,
  ).first();
  assert.equal(implicit.n, 0, "a refused direct write leaves no open session behind");
  step("refused-direct-write", { open_sessions: implicit.n });

  return { problem, session, claim: claim.claim_id, lease: held.lease_id };
}
