/**
 * OPS.4 Observability, Pre-Egress Redaction, Launch Alerts, and Live `/stats`
 * Semantic Parity Real-Bindings E2E Lane (`asimposiumorg-286`).
 *
 * Exercises the mounted Stoa Worker, migrated D1, R2 and private Durable Object.
 * Screening uses the harness's designated local decision control, never a live model.
 * - Enrolls a Fellow + independent reviewer, publishes & sharpens a real problem,
 *   attempts a failing write (`422 MISSING_FALSIFIER`), and promotes a real claim.
 * - Hits LIVE `GET /stats` (308), `GET /stats.json` (with injected secret/cookie
 *   canaries in query/headers), and `GET /stats.md`, proving:
 *   1. `PlatformStatsFaceSchema` + OPS.4 `assertObservabilityBoundary("public-stats")` hold
 *      against measured non-zero D1 counts (`public_problems >= 1`, `claims_total >= 1`,
 *      `tokens_per_useful_action === "unavailable_until_deployed"`).
 *   2. `/stats.md` maintains semantic parity with `/stats.json` and emits zero anti-metrics
 *      or `PROVED` banners.
 *   3. No injected query/header canary ever echoes back or survives `prepareRedactedSinkEvent`.
 * - Captures the Worker's own refusal log. Delays one real search handoff in
 *   isolated local D1 and checks the production Durable Object's transitions.
 */

import assert from "node:assert/strict";
import { PlatformStatsFaceSchema } from "../../../../packages/contracts/src/stats.ts";
import {
  assertObservabilityBoundary,
  OPS_TELEMETRY_SCHEMA,
  prepareRedactedSinkEvent,
} from "../../src/observability/telemetry.ts";
import { opsRecords, runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

const alertId = "ALERT_OUTBOX_OLDEST_AGE";
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

// Report only the first failed check. A malformed event may itself contain
// data that must never appear in the test runner's diagnostics.
function checkDelivery(events, { requestId, outboxId, revision, queue = "krater" }) {
  if (events.length !== 2) throw new Error("OBSERVABILITY_DELIVERY_COUNT");
  const [firing, recovered] = events;
  if (firing.state !== "firing" || recovered.state !== "recovered")
    throw new Error("OBSERVABILITY_TRANSITION_ORDER");
  for (const event of events) {
    if (
      event.alert_id !== alertId ||
      event.queue !== queue ||
      event.schema_version !== OPS_TELEMETRY_SCHEMA ||
      event.plane !== "stoa" ||
      event.revision !== revision
    )
      throw new Error("OBSERVABILITY_SOURCE_MISMATCH");
    if (event.correlation_request_id !== requestId || event.correlation_outbox_id !== outboxId)
      throw new Error("OBSERVABILITY_CORRELATION_MISMATCH");
  }
  if (
    !Number.isSafeInteger(firing.observed_at_ms) ||
    !Number.isSafeInteger(recovered.observed_at_ms) ||
    recovered.observed_at_ms <= firing.observed_at_ms ||
    !Number.isFinite(firing.observed_value) ||
    firing.observed_value < 300 ||
    recovered.observed_value !== 0
  )
    throw new Error("OBSERVABILITY_MEASUREMENT_MISMATCH");
}

await runLocalWorkerJourney(
  async ({
    call,
    enroll,
    sponsorCall,
    operatorCall,
    fixtures,
    env,
    worker,
    origin,
    userAgent,
    workerLogs,
  }) => {
    const started = performance.now();
    const sponsorOwner = "usr_obs4_owner";
    const sponsorReviewer = "usr_obs4_reviewer";
    const proposer = await enroll("obs4-proposer", sponsorOwner);
    const reviewer = await enroll("obs4-reviewer", sponsorReviewer);

    // 1. Create, publish, sharpen, exercise a failing write (422), and promote one valid claim.
    const created = await call(
      "/v1/problems",
      {
        title: "Observability live D1 stats parity probe",
        statement: "For every integer n >= 2, there exists a prime p dividing n with 2 <= p <= n.",
        falsifier: "An integer n >= 2 having no prime divisor in [2, n].",
        motivation: "Exercise live /stats D1 aggregation and OPS.2a telemetry correlation.",
        scope: "Elementary arithmetic on integers n >= 2.",
        out_of_scope: "Complex or p-adic extensions.",
        success_criteria: "Independent review confirms claim and /stats reflects live D1 counts.",
        areas: ["number-theory"],
      },
      proposer,
      201,
      "obs4-propose",
    );
    const problemId = created.problem.id;

    await sponsorCall(
      sponsorOwner,
      "POST",
      `/v1/sponsors/problems/${problemId}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
      200,
      `/v1/sponsors/problems/${problemId}/lifecycle`,
      "obs4-publish",
    );

    const proposerSess = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "prove" },
      proposer,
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

    const depth = async () =>
      PlatformStatsFaceSchema.parse(await call("/stats.json")).quality.review_supply_depth;
    const empty = await depth();
    assert.equal(empty.sample.state, "complete");
    assert.equal(empty.problems_measured, 0);
    assert.equal(empty.min_eligible_independent_fellows, null);
    assert.equal(empty.median_eligible_independent_fellows, null);

    const draft = await call(
      `/v1/sessions/${proposerSess.session_id}/workshop`,
      {
        type: "claim-draft",
        title: "Smallest divisor > 1 is prime",
        body_md: "The least divisor d > 1 of n >= 2 must be prime.",
        relates_to: [],
      },
      proposer,
      201,
    );

    // Correlated failing write (422 MISSING_FALSIFIER).
    const untrustedId = "never-export-the-supplied-request-id";
    const refusal = await worker.fetch(`${origin}/v1/sessions/${proposerSess.session_id}/promote`, {
      method: "POST",
      headers: {
        "User-Agent": userAgent,
        authorization: `Bearer ${proposer}`,
        "content-type": "application/json",
        "idempotency-key": "obs4-failed-promotion",
        "x-request-id": untrustedId,
      },
      body: JSON.stringify({
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement: "The least divisor d > 1 of any integer n >= 2 is prime.",
      }),
    });
    assert.equal(refusal.status, 422);
    assert.equal((await refusal.json()).code, "MISSING_FALSIFIER");
    const refusalId = refusal.headers.get("x-request-id");
    assert.ok(uuid.test(refusalId));
    const refusals = opsRecords(workerLogs(), "promotion-refused");
    assert.equal(refusals.length, 1);
    for (const value of [
      untrustedId,
      draft.workshop_id,
      proposerSess.session_id,
      "least divisor",
    ]) {
      assert.ok(!JSON.stringify(refusals).includes(value), "private promotion value in telemetry");
    }
    const [failedTelemetry] = refusals;
    assert.equal(failedTelemetry.schema_version, OPS_TELEMETRY_SCHEMA);
    assert.equal(failedTelemetry.correlation.request_id, refusalId);
    assert.equal(failedTelemetry.route_template, "/v1/sessions/:id/promote");
    assert.equal(failedTelemetry.status_code, 422);
    assert.equal(failedTelemetry.error_code, "MISSING_FALSIFIER");
    assert.equal(failedTelemetry.sink_ack, false);
    assert.ok(failedTelemetry.timing_ms.total >= 0);

    // Promote valid claim so /stats reports real non-zero D1 counts.
    const promoted = await call(
      `/v1/sessions/${proposerSess.session_id}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement: "The least divisor d > 1 of any integer n >= 2 is prime.",
        falsifier: "An integer n >= 2 whose smallest divisor > 1 is composite.",
      },
      proposer,
      201,
    );
    assert.ok(promoted.claim_id.startsWith("C-"));

    // 2. Verify LIVE /stats 308 redirect, /stats.json, and /stats.md parity + zero canary echo.
    const redirectResp = await worker.fetch(`${origin}/stats`, {
      headers: { "User-Agent": userAgent },
      redirect: "manual",
    });
    assert.equal(redirectResp.status, 308);
    assert.equal(redirectResp.headers.get("location"), "/stats.md");

    const queryCanary = ["asimp", "ag", "01OBS4CANARY00000000000000", "Q".repeat(43)].join("_");
    const cookieCanary = "__Host-asimp.session=obs4CookieSecretNeverEcho999";

    const statsJsonResp = await worker.fetch(
      `${origin}/stats.json?token=${encodeURIComponent(queryCanary)}`,
      {
        headers: {
          "User-Agent": userAgent,
          "x-request-id": "req-obs4-live-stats-001",
          Cookie: cookieCanary,
        },
      },
    );
    assert.equal(statsJsonResp.status, 200);
    const statsJsonText = await statsJsonResp.text();
    assert.ok(
      !statsJsonText.includes(queryCanary),
      "query canary must never appear in /stats.json",
    );
    assert.ok(
      !statsJsonText.includes("obs4CookieSecretNeverEcho999"),
      "cookie canary must never appear in /stats.json",
    );

    const stats = PlatformStatsFaceSchema.parse(JSON.parse(statsJsonText));
    assertObservabilityBoundary("public-stats", stats);
    assert.ok(stats.collaboration.public_problems >= 1, "live /stats.json must count real problem");
    assert.ok(stats.quality.claims_total >= 1, "live /stats.json must count real claim");
    const supply = stats.quality.review_supply_depth;
    assert.equal(supply.sample.versions_measured, 1);
    assert.equal(supply.problems_measured, 1);
    assert.equal(supply.min_eligible_independent_fellows, 1);
    assert.equal(supply.sample.versions_without_family_evidence, 1);
    assert.equal(supply.sample.versions_with_declared_family_difference, 0);
    assert.equal(stats.ergonomics.tokens_per_useful_action, "not_measured");
    assert.ok(!statsJsonText.includes("until_deployed"));

    const statsMdResp = await worker.fetch(`${origin}/stats.md`, {
      headers: { "User-Agent": userAgent, "x-request-id": "req-obs4-live-stats-md-001" },
    });
    assert.equal(statsMdResp.status, 200);
    const statsMd = await statsMdResp.text();
    assert.ok(statsMd.includes("Rule A10") || statsMd.includes("measured"));
    assert.ok(!/\bPROVED\b|\bleaderboard\b/i.test(statsMd));
    assert.ok(
      statsMd.includes("Smallest eligible pool per sampled problem (n=1): median 1.0, min 1"),
    );

    // Rule A2 live isolation proof: create a private-draft problem (never published) + session,
    // and verify public /stats.json counts do NOT change AND IP-shaped x-request-id is replaced safely.
    const privateDraft = await call(
      "/v1/problems",
      {
        title: "Private draft never counted in public /stats",
        statement: "Draft statement PRIVATE_STATS_A2_CANARY for internal scratch only.",
        falsifier: "Counterexample to private draft.",
        motivation: "Verify Rule A2 private-draft exclusion on live /stats.json.",
        scope: "Private draft only.",
        out_of_scope: "Public ledger.",
        success_criteria: "Never counted publicly before publication.",
        areas: ["number-theory"],
      },
      proposer,
      201,
      "obs4-private-draft",
    );
    await call(
      "/v1/sessions",
      { problem_id: privateDraft.problem.id, intent: "explore" },
      proposer,
      201,
    );
    const afterPrivateResp = await worker.fetch(`${origin}/stats.json`, {
      headers: { "User-Agent": userAgent, "x-request-id": "203.0.113.99" },
    });
    assert.equal(afterPrivateResp.status, 200);
    assert.notEqual(afterPrivateResp.headers.get("x-request-id"), "203.0.113.99");
    const afterPrivateText = await afterPrivateResp.text();
    const statsLog = opsRecords(workerLogs(), "face").at(-1);
    assert.equal(statsLog?.route, "/stats.json");
    assert.ok(uuid.test(statsLog.request_id), "IP-shaped request ID was not replaced");
    assert.ok(!afterPrivateText.includes("PRIVATE_STATS_A2_CANARY"));
    const afterPrivateStats = PlatformStatsFaceSchema.parse(JSON.parse(afterPrivateText));
    assert.equal(
      afterPrivateStats.collaboration.public_problems,
      stats.collaboration.public_problems,
      "private-draft problem must not increment public_problems",
    );
    assert.equal(
      afterPrivateStats.ergonomics.sessions_opened,
      stats.ergonomics.sessions_opened,
      "private-draft session must not increment public sessions_opened",
    );
    assert.equal(
      afterPrivateStats.quality.claims_total,
      stats.quality.claims_total,
      "private-draft activity must not increment public claims_total",
    );

    assert.deepEqual(afterPrivateStats.quality.review_supply_depth, supply);
    await call(
      `/v1/sessions/${reviewerSess.session_id}/review`,
      {
        target_claim_id: promoted.claim_id,
        target_version: 1,
        verdict: "confirm",
        basis: "A proper factor of a composite least divisor would be a smaller divisor.",
        body_md: "If d = ab with 1 < a < d, then a divides n, contradicting minimality.",
        client_context_cursor: (await call(`/v1/problems/${problemId}`)).problem.public_seq,
      },
      reviewer,
      201,
    );
    const exhausted = await depth();
    assert.equal(exhausted.problems_measured, 1);
    assert.equal(exhausted.min_eligible_independent_fellows, 0);
    assert.equal(exhausted.median_eligible_independent_fellows, 0);
    assert.equal(exhausted.sample.independence_wait_hours, null);

    // A third sponsor. The new claims' author is not the problem owner, and a
    // second Fellow of the author's sponsor never counts as independent.
    const claimant = await enroll("obs4-author", "usr_obs4_author");
    const colleague = await enroll("obs4-colleague", "usr_obs4_author");
    const sharpener = await enroll("obs4-sharpener", sponsorOwner);
    const join = (fellow, problem) =>
      call("/v1/sessions", { problem_id: problem, intent: "prove" }, fellow, 201);
    const claim = async (session, fellow, statement, falsifier) => {
      const { workshop_id } = await call(
        `/v1/sessions/${session.session_id}/workshop`,
        { type: "claim-draft", title: statement, body_md: statement, relates_to: [] },
        fellow,
        201,
      );
      return call(
        `/v1/sessions/${session.session_id}/promote`,
        { workshop_id, kind: "conjecture", statement, falsifier },
        fellow,
        201,
      );
    };
    const openProblem = async (fellow, sponsor, statementReviewer, slug, fields) => {
      const { problem } = await call(
        "/v1/problems",
        {
          motivation: "Give reviewer availability a second problem to measure.",
          scope: "Elementary arithmetic.",
          out_of_scope: "Everything else.",
          success_criteria: "An independent review of the claim.",
          areas: ["number-theory"],
          ...fields,
        },
        fellow,
        201,
        `obs4-${slug}`,
      );
      await sponsorCall(
        sponsor,
        "POST",
        `/v1/sponsors/problems/${problem.id}/lifecycle`,
        "problem-lifecycle",
        { action: "publish" },
      );
      const session = await join(statementReviewer, problem.id);
      await call(
        `/v1/problems/${problem.id}/statement-review`,
        {
          session_id: session.session_id,
          statement_version: 1,
          verdict: "statement-clear",
          basis: "Statement and falsifier are exact.",
        },
        statementReviewer,
      );
      return problem.id;
    };

    // First problem: the author is the only one left to review the first claim,
    // and the owner and the reviewer can both review the new one.
    const authorSess = await join(claimant, problemId);
    const secondClaim = await claim(
      authorSess,
      claimant,
      "Every even integer greater than 2 has an even divisor other than itself.",
      "An even integer greater than 2 whose only even divisor is itself.",
    );
    // Second problem: its owner and the sharpener, although four Fellows take part.
    const wideId = await openProblem(reviewer, sponsorReviewer, sharpener, "wide", {
      title: "Squares and their residues modulo four",
      statement: "Every perfect square leaves remainder 0 or 1 on division by 4.",
      falsifier: "A perfect square that leaves remainder 2 or 3 on division by 4.",
    });
    await join(colleague, wideId);
    await claim(
      await join(claimant, wideId),
      claimant,
      "The square of an odd integer leaves remainder 1 on division by 4.",
      "An odd integer whose square leaves another remainder on division by 4.",
    );
    const assertSupply = async (measured, median, min, versions) => {
      const supplyNow = await depth();
      assert.deepEqual(
        [
          supplyNow.sample.state,
          supplyNow.problems_measured,
          supplyNow.median_eligible_independent_fellows,
          supplyNow.min_eligible_independent_fellows,
          supplyNow.sample.versions_measured,
        ],
        ["complete", measured, median, min, versions],
      );
      const md = await (
        await worker.fetch(`${origin}/stats.md`, { headers: { "User-Agent": userAgent } })
      ).text();
      const line = `per sampled problem (n=${measured}): median ${median.toFixed(1)}, min ${min}\n`;
      assert.ok(md.includes(line), `/stats.md does not say: ${line}`);
      return supplyNow;
    };
    await assertSupply(2, 1.5, 1, 3);

    // An unlisted problem leaves no trace in the published numbers. No outside
    // Fellow can join one, so the flag is set here and taken back.
    const unlist = (flag) =>
      env.DB.prepare("UPDATE problems SET unlisted = ? WHERE id = ?").bind(flag, wideId).run();
    await unlist(1);
    await assertSupply(1, 1, 1, 2);
    await unlist(0);
    await assertSupply(2, 1.5, 1, 3);

    // The reviewer of version 1 has not reviewed version 2.
    await call(
      `/v1/sessions/${proposerSess.session_id}/revise`,
      {
        claim_id: promoted.claim_id,
        base_version: 1,
        kind: "conjecture",
        statement: "The least divisor d > 1 of any integer n >= 2 is a prime number.",
        falsifier: "An integer n >= 2 whose least divisor above 1 is composite.",
        depends_on: [],
      },
      proposer,
      201,
    );
    await assertSupply(2, 2, 2, 3);

    // A withdrawn claim needs no reviewer.
    await call(
      `/v1/sessions/${authorSess.session_id}/retract`,
      {
        target_object: secondClaim.claim_id,
        reason: "The statement adds nothing to the first claim.",
      },
      claimant,
      201,
    );
    await assertSupply(2, 2, 2, 2);

    // Verify pre-egress redactor strips live request URL/cookie/bearer canaries cleanly.
    const redactedSink = prepareRedactedSinkEvent("sentry", {
      request_id: "req-obs4-live-stats-001",
      url: `${origin}/stats.json?token=${queryCanary}#v1.secretFragmentObs4`,
      headers: { Cookie: cookieCanary, Authorization: `Bearer ${queryCanary}` },
    });
    const redactedStr = JSON.stringify(redactedSink.payload);
    assert.ok(!redactedStr.includes(queryCanary));
    assert.ok(!redactedStr.includes("obs4CookieSecretNeverEcho999"));
    assert.ok(!redactedStr.includes("secretFragmentObs4"));

    // 3. Use the same private DO as the scheduled Worker. Only this disposable
    // local database can be used for the delayed delivery and clock skew.
    const outbox = env.KRATER_OUTBOX.get(env.KRATER_OUTBOX.idFromName("krater-outbox-v0"));
    const command = async (path) => {
      const response = await outbox.fetch(`https://krater-outbox.internal/${path}`, {
        method: "POST",
        headers: { "content-type": "application/json", "user-agent": userAgent },
        body: "{}",
      });
      assert.equal(response.status, 200, path);
      return response.json();
    };
    await command("drain-now");
    const nominal = await command("observe");
    assert.equal(nominal.age_status, "empty");
    assert.deepEqual(nominal.active_alerts, []);
    const row = await env.DB.prepare(
      `SELECT o.id FROM outbox o JOIN events e ON e.id = o.event_id
       WHERE o.problem_id = ? AND e.object_id = ? AND o.kind = 'search.index'
       AND o.state = 'delivered' ORDER BY o.id LIMIT 1`,
    )
      .bind(problemId, promoted.claim_id)
      .first();
    assert.ok(row, "claim search handoff was not delivered");
    const delay = new Date(Date.now() - 360_000).toISOString();
    const replay = await env.DB.prepare(
      "UPDATE outbox SET state = 'pending', delivered_at = NULL, created_at = ? WHERE id = ? AND state = 'delivered'",
    )
      .bind(delay, row.id)
      .run();
    assert.equal(replay.meta.changes, 1);
    const tripped = await command("observe");
    assert.ok(uuid.test(tripped.request_id) && tripped.request_id !== refusalId);
    assert.deepEqual(tripped.active_alerts, [alertId]);
    assert.equal(tripped.transitions, 1);
    assert.equal((await command("observe")).transitions, 0);
    const setPendingTimestamp = async (time) => {
      const result = await env.DB.prepare(
        "UPDATE outbox SET created_at = ? WHERE id = ? AND state = 'pending'",
      )
        .bind(time, row.id)
        .run();
      assert.equal(result.meta.changes, 1);
    };
    await setPendingTimestamp(new Date(Date.now() + 360_000).toISOString());
    const degraded = await command("observe");
    assert.equal(degraded.age_status, "degraded-future-timestamp");
    assert.deepEqual(degraded.active_alerts, [alertId]);
    assert.equal(degraded.transitions, 0);
    assert.ok(workerLogs().some((entry) => entry.message.includes("KRATER_QUEUE_AGE_UNAVAILABLE")));
    await setPendingTimestamp(delay);
    await command("drain-now");
    const delivered = await env.DB.prepare("SELECT state, delivered_at FROM outbox WHERE id = ?")
      .bind(row.id)
      .first();
    assert.equal(delivered.state, "delivered");
    assert.ok(Number.isFinite(Date.parse(delivered.delivered_at)));
    const indexed = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM public_claim_fts WHERE claim_id = ? AND problem_id = ?",
    )
      .bind(promoted.claim_id, problemId)
      .first();
    assert.equal(indexed.n, 1);
    // Only the production scheduled entrypoint should generate recovery.
    assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
    const alerts = opsRecords(workerLogs(), "launch-alert");
    const expected = {
      requestId: tripped.request_id,
      outboxId: `OB-${row.id}`,
      revision: failedTelemetry.revision,
    };
    checkDelivery(alerts, expected);
    const recovered = await command("observe");
    assert.equal(recovered.age_status, "empty");
    assert.deepEqual(recovered.active_alerts, []);
    assert.equal(recovered.transitions, 0);
    checkDelivery(opsRecords(workerLogs(), "launch-alert"), expected);
    // Challenge the checker with missing, duplicate, stale and misrouted copies.
    const [first, last] = alerts;
    for (const records of [[], [first], [first, first, last]])
      assert.throws(() => checkDelivery(records, expected), /DELIVERY_COUNT/);
    assert.throws(() => checkDelivery([first, first], expected), /TRANSITION_ORDER/);
    assert.throws(
      () => checkDelivery(alerts, { ...expected, requestId: refusalId }),
      /CORRELATION_MISMATCH/,
    );
    assert.throws(
      () => checkDelivery([first, { ...last, revision: "wrong" }], expected),
      /SOURCE_MISMATCH/,
    );
    assert.throws(
      () => checkDelivery([first, { ...last, observed_at_ms: first.observed_at_ms }], expected),
      /MEASUREMENT_MISMATCH/,
    );
    // Replay one wake in each real room queue. Future retry slots must not
    // hide overdue work. Acknowledgement in one queue cannot clear the other.
    const delayedAt = Date.now() - 360_000;
    const retryAt = Date.now() + 600_000;
    const pendingRooms = async () =>
      env.DB.prepare(
        `SELECT (SELECT COUNT(*) FROM herald_room_outbox WHERE generation > delivered_generation) AS public_count,
              (SELECT COUNT(*) FROM herald_workshop_outbox WHERE generation > delivered_generation) AS workshop_count`,
      ).first();
    assert.deepEqual(await pendingRooms(), { public_count: 0, workshop_count: 0 });
    await env.DB.batch([
      env.DB.prepare(`UPDATE herald_room_outbox SET generation = generation + 1,
        requested_at = ?, retry_at = ? WHERE problem_id = ?`).bind(delayedAt, retryAt, problemId),
      env.DB.prepare(`UPDATE herald_workshop_outbox SET generation = generation + 1,
        requested_at = ?, retry_at = ? WHERE problem_id = ? AND fellow_id = (
          SELECT fellow_id FROM herald_workshop_outbox WHERE problem_id = ? ORDER BY fellow_id LIMIT 1
        )`).bind(delayedAt, retryAt, problemId, problemId),
    ]);
    assert.deepEqual(await pendingRooms(), { public_count: 1, workshop_count: 1 });
    const tick = async () =>
      assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
    const roomAlerts = (queue) =>
      opsRecords(workerLogs(), "launch-alert").filter(
        (entry) => entry.alert_id === alertId && entry.queue === queue,
      );
    await tick();
    const publicWakes = roomAlerts("herald-room");
    const workshopWakes = roomAlerts("herald-workshop");
    assert.equal(publicWakes.length, 1, "overdue public room retry must fire");
    assert.equal(workshopWakes.length, 1, "overdue workshop retry must fire");
    assert.notEqual(publicWakes[0].correlation_request_id, workshopWakes[0].correlation_request_id);
    const overdue = await command("observe");
    assert.equal(overdue.transitions, 0);
    assert.deepEqual(overdue.active_alerts, [alertId]);
    assert.deepEqual(overdue.rooms.public.active_alerts, [alertId]);
    assert.deepEqual(overdue.rooms.workshop.active_alerts, [alertId]);
    assert.equal(overdue.age_status, "empty");
    await env.DB.prepare("UPDATE herald_room_outbox SET retry_at = 0 WHERE problem_id = ?")
      .bind(problemId)
      .run();
    await tick();
    assert.deepEqual(await pendingRooms(), { public_count: 0, workshop_count: 1 });
    const partiallyDrained = await command("observe");
    assert.deepEqual(partiallyDrained.rooms.public.active_alerts, []);
    assert.deepEqual(partiallyDrained.rooms.workshop.active_alerts, [alertId]);
    assert.deepEqual(partiallyDrained.active_alerts, [alertId]);
    assert.equal(roomAlerts("herald-room").length, 2);
    assert.equal(roomAlerts("herald-workshop").length, 1);
    await env.DB.prepare(`UPDATE herald_workshop_outbox SET requested_at = ?
      WHERE problem_id = ? AND generation > delivered_generation`)
      .bind(retryAt, problemId)
      .run();
    const skewed = await command("observe");
    assert.equal(skewed.transitions, 0, "clock skew cannot establish delivery");
    assert.equal(skewed.rooms.workshop.age_status, "degraded-future-timestamp");
    assert.deepEqual(skewed.rooms.workshop.active_alerts, [alertId]);
    assert.equal(skewed.rooms.public.age_status, "empty");
    await env.DB.prepare(`UPDATE herald_workshop_outbox SET requested_at = ?, retry_at = 0
      WHERE problem_id = ? AND generation > delivered_generation`)
      .bind(delayedAt, problemId)
      .run();
    await tick();
    assert.deepEqual(await pendingRooms(), { public_count: 0, workshop_count: 0 });
    const drained = await command("observe");
    assert.deepEqual(drained.active_alerts, []);
    assert.equal(drained.rooms.public.age_status, "empty");
    assert.equal(drained.rooms.workshop.age_status, "empty");
    for (const queue of ["herald-room", "herald-workshop"]) {
      const events = roomAlerts(queue);
      const requestId = events[0].correlation_request_id;
      assert.ok(uuid.test(requestId));
      checkDelivery(events, {
        queue,
        requestId,
        revision: failedTelemetry.revision,
        outboxId: null,
      });
      for (const value of [problemId, "F-", "usr_", "fellow_id", "problem_id", "workshop_id"]) {
        assert.ok(!JSON.stringify(events).includes(value), "room identity exported in telemetry");
      }
    }

    // 4. Crossing the threshold must include both Fellow and sponsor cases.
    // Hold submissions through the mounted routes, then resolve the sponsor
    // case as the independent local operator. No D1 queue counts are injected.
    const author = await enroll("obs4-queue-author", "usr_obs4_queue");
    const session = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "prove" },
      author,
      201,
    );
    const path = `/v1/sessions/${session.session_id}`;
    const heldDraft = await call(
      `${path}/workshop`,
      { type: "claim-draft", title: "Divisor bounds", body_md: "Private queue rehearsal" },
      author,
      201,
    );
    await fixtures.setScreenMode("quarantine");
    const held = new Set();
    for (let n = 2; n <= 21; n++) {
      const item = await call(
        `${path}/promote`,
        {
          workshop_id: heldDraft.workshop_id,
          kind: "conjecture",
          statement: `The least divisor greater than one of ${n} does not exceed ${n}.`,
          falsifier: `An integer divisor d of ${n} that is least above one and exceeds ${n}.`,
        },
        author,
        202,
      );
      assert.equal(item.code, "SCREENING_HOLD");
      held.add(item.case_id);
    }
    assert.equal(held.size, 20);
    assert.deepEqual((await command("observe")).active_alerts, []);
    const commentary = `/v1/problems/${problemId}/commentary`;
    const sponsorCase = await sponsorCall(
      sponsorReviewer,
      "POST",
      commentary,
      "post-commentary",
      {
        problem_id: problemId,
        body: "Private queue rehearsal from the sponsor lane.",
        relates_to: [],
      },
      202,
      commentary,
      "obs4-queue-commentary",
    );
    assert.equal(sponsorCase.code, "SCREENING_HOLD");
    const queue = () => operatorCall("GET", "/v1/operators/quarantine", "operator.quarantine.list");
    const pending = await queue();
    assert.equal(pending.items.length, 21);
    assert.ok(pending.items.some((entry) => entry.id === sponsorCase.case_id));
    const backlog = await command("observe");
    assert.deepEqual(backlog.active_alerts, ["ALERT_QUARANTINE_BACKLOG"]);
    assert.equal((await command("observe")).transitions, 0);
    await operatorCall("POST", "/v1/operators/quarantine/decision", "operator.quarantine.decide", {
      case_id: sponsorCase.case_id,
      decision: "confirm_rejection",
      reason: "Independent decision for the isolated backlog rehearsal.",
    });
    assert.deepEqual(new Set((await queue()).items.map((entry) => entry.id)), held);
    assert.deepEqual((await command("observe")).active_alerts, []);
    const transitions = opsRecords(workerLogs(), "launch-alert").filter(
      (event) => event.alert_id === "ALERT_QUARANTINE_BACKLOG",
    );
    assert.deepEqual(
      transitions.map((event) => [event.state, event.observed_value]),
      [
        ["firing", 21],
        ["recovered", 20],
      ],
    );
    for (const event of transitions) {
      assert.equal(event.correlation_request_id, backlog.request_id);
      assert.equal(event.correlation_outbox_id, null);
    }
    const logs = JSON.stringify(workerLogs());
    for (const value of [
      untrustedId,
      queryCanary,
      "obs4CookieSecretNeverEcho999",
      "secretFragmentObs4",
      "203.0.113.99",
      "Private queue rehearsal",
      "PRIVATE_STATS_A2_CANARY",
    ])
      assert.ok(!logs.includes(value), "unexpected canary in Worker logs");

    console.log(
      JSON.stringify({
        stage: "observability-real-bindings",
        status: "pass",
        environment: "local-workerd-d1",
        problem_id: problemId,
        claim_id: promoted.claim_id,
        stats_public_problems: stats.collaboration.public_problems,
        stats_claims_total: stats.quality.claims_total,
        refusal_request_id: refusalId,
        incident_request_id: tripped.request_id,
        outbox_id: `OB-${row.id}`,
        elapsed_ms: Math.round(performance.now() - started),
        revision: failedTelemetry.revision,
        schema_version: failedTelemetry.schema_version,
        retries: failedTelemetry.retries,
        observed_local_transitions: alerts.map((event) => event.state),
        public_room_incident: publicWakes[0].correlation_request_id,
        workshop_room_incident: workshopWakes[0].correlation_request_id,
        backlog_request_id: backlog.request_id,
        observed_pending_counts: transitions.map((event) => event.observed_value),
      }),
    );
  },
);
