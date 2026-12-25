import assert from "node:assert/strict";

/** Actual HTTP publications and native D1 transactions. The existing local
 * operator fixture schedules a versioned visibility row after admission,
 * immediately before the publication batch; it never fabricates query results
 * or rewrites scientific sources. This does not prove operator HTTP authority. */
export async function claimDependencyVisibilityRace({ call, enroll, fixtures, env }) {
  const problem = "P-DEPENDENCY-VISIBILITY-RACE";
  await fixtures.seedProblem(problem);
  const token = await enroll("dependency-visibility-race", "usr_dependency_visibility_race");
  const session = await call("/v1/sessions", { problem_id: problem, intent: "prove" }, token, 201);
  const path = `/v1/sessions/${session.session_id}`;
  const draft = await call(
    `${path}/workshop`,
    {
      type: "claim-draft",
      title: "Exact premise visibility",
      body_md: "Private derivation for the publication race fixture.",
      relates_to: [],
    },
    token,
    201,
  );
  const falsifier = "An integer n for which the stated multiple is not divisible by eleven.";
  const publish = (statement, depends_on = []) =>
    call(
      `${path}/promote`,
      { workshop_id: draft.workshop_id, kind: "conjecture", statement, falsifier, depends_on },
      token,
      201,
    );
  const leaf = await publish("For every integer n, 11n is divisible by eleven.");
  const middle = await publish("For every integer n, 22n is divisible by eleven.", [leaf.claim_id]);
  const root = await publish("For every integer n, 33n is divisible by eleven.", [middle.claim_id]);
  const leafSource = await env.DB.prepare(
    "SELECT id, seq FROM events WHERE problem_id = ? AND object_id = ? AND type = 'claim.created'",
  )
    .bind(problem, leaf.claim_id)
    .first();
  assert.ok(leafSource);
  const originalSources = await env.DB.prepare(`SELECT e.id, e.payload_sha256, c.payload_json
    FROM events e JOIN event_content c ON c.event_id = e.id
    WHERE e.problem_id = ? AND e.object_kind = 'claim' ORDER BY e.seq`)
    .bind(problem)
    .all();
  const originalIds = originalSources.results.map((source) => source.id);
  const snapshot = () =>
    env.DB.prepare(`WITH scope(problem_id, session_id) AS (VALUES (?, ?)) SELECT
      (SELECT public_seq FROM problems WHERE id = scope.problem_id) AS public_seq,
      (SELECT COUNT(*) FROM events WHERE problem_id = scope.problem_id) AS events,
      (SELECT COUNT(*) FROM event_content c JOIN events e ON e.id = c.event_id
        WHERE e.problem_id = scope.problem_id) AS content,
      (SELECT COUNT(*) FROM claims WHERE problem_id = scope.problem_id) AS claims,
      (SELECT COUNT(*) FROM claim_versions WHERE problem_id = scope.problem_id) AS versions,
      (SELECT COUNT(*) FROM claim_deps WHERE problem_id = scope.problem_id) AS dependencies,
      (SELECT SUM(source_seq) FROM claim_projections WHERE problem_id = scope.problem_id) AS projections,
      (SELECT COUNT(*) FROM outbox WHERE problem_id = scope.problem_id) AS outbox,
      (SELECT COUNT(*) FROM idempotency WHERE problem_id = scope.problem_id) AS ledger_replays,
      (SELECT COUNT(*) FROM screening_publications s JOIN events e ON e.id = s.event_id
        WHERE e.problem_id = scope.problem_id) AS screening_publications,
      (SELECT COUNT(*) FROM public_write_attempt_reservations
        WHERE problem_id = scope.problem_id AND status = 'settled_published') AS published_quota,
      (SELECT COUNT(*) FROM session_write_replays WHERE principal_scope =
        (SELECT fellow_id FROM sessions WHERE session_id = scope.session_id)) AS session_replays
      FROM scope`)
      .bind(problem, session.session_id)
      .first();
  const controlSql = `INSERT INTO content_controls
    (control_id, problem_id, target_kind, target_ref, visibility, source,
     reason_category, actor, reason, version, created_at)
    SELECT ?, ?, ?, ?, ?, 'operator', 'privacy', 'dependency-race-fixture',
      'Exercise exact premise visibility at publication settlement.',
      COALESCE(MAX(version), 0) + 1, ? FROM content_controls
    WHERE problem_id = ? AND target_ref = ?`;
  const controlBindings = (target, visibility) => [
    `CC-${crypto.randomUUID()}`,
    problem,
    target === problem || target === "problem"
      ? "problem"
      : target.startsWith("#")
        ? "event"
        : "claim",
    target,
    visibility,
    new Date().toISOString(),
    problem,
    target,
  ];
  const control = (target, visibility) =>
    env.DB.prepare(controlSql)
      .bind(...controlBindings(target, visibility))
      .run();

  for (const [target, mode, statement] of [
    [`${leaf.claim_id}@1`, "promote", "For every integer n, 44n is divisible by eleven."],
    [`#${leafSource.seq}`, "revise", "For every integer n, 55n is divisible by eleven."],
  ]) {
    const request = {
      ...(mode === "promote"
        ? { workshop_id: draft.workshop_id }
        : { claim_id: root.claim_id, base_version: 1 }),
      kind: "conjecture",
      statement,
      falsifier,
      depends_on: [mode === "promote" ? root.claim_id : middle.claim_id],
    };
    const before = await snapshot();
    const screenCalls = await fixtures.screeningCalls();
    await fixtures.beginDependencyGuardDiagnostics();
    try {
      await fixtures.armRaceBeforeNextBatch(
        controlSql,
        controlBindings(target, "hidden"),
        "INSERT INTO events",
      );
      // An unauthenticated request never reaches screening or the write batch.
      await call(
        `${path}/${mode}`,
        request,
        undefined,
        401,
        `dependency-hide-${mode}-unauthorized`,
      );
      assert.equal(await fixtures.raceStillArmed(), true);
      assert.equal(await fixtures.screeningCalls(), screenCalls);
      assert.deepEqual(await snapshot(), before);
      const refused = await call(`${path}/${mode}`, request, token, 422, `dependency-hide-${mode}`);
      assert.equal(refused.code, "DEPENDENCY_NOT_FOUND");
      assert.equal(await fixtures.raceStillArmed(), false);
      assert.ok((await fixtures.screeningCalls()) > screenCalls);
      const diagnostics = await fixtures.endDependencyGuardDiagnostics();
      assert.ok(
        diagnostics.some((markers) => markers.includes("history-admission")),
        "The actual publication transaction must be refused by the dependency settlement guard",
      );
      // The separately committed control persists; every publication side
      // effect, including success replay and published quota, rolls back.
      assert.deepEqual(await snapshot(), before);
    } finally {
      await fixtures.endDependencyGuardDiagnostics();
      await fixtures.disarmRace();
    }
    await control(leaf.claim_id, "visible");
    const callsWhileHidden = await fixtures.screeningCalls();
    const stillHidden = await call(
      `${path}/${mode}`,
      request,
      token,
      422,
      `dependency-hide-${mode}-broader-restore`,
    );
    assert.equal(stillHidden.code, "DEPENDENCY_NOT_FOUND");
    assert.equal(await fixtures.screeningCalls(), callsWhileHidden);
    assert.deepEqual(await snapshot(), before);
    await control(target, "visible");
    const published = await call(
      `${path}/${mode}`,
      request,
      token,
      201,
      `dependency-hide-${mode}-restored`,
    );
    assert.equal(published.version, mode === "promote" ? 1 : 2);
    const after = await snapshot();
    assert.equal(after.events, before.events + 1);
    assert.equal(after.versions, before.versions + 1);
    assert.equal(after.published_quota, before.published_quota + 1);
  }
  // The whole problem hidden under its own id, the form that public readers also know.
  for (const [mode, statement] of [
    ["promote", "For every integer n, 66n is divisible by eleven."],
    ["revise", "For every integer n, 77n is divisible by eleven."],
  ]) {
    const request = {
      ...(mode === "promote"
        ? { workshop_id: draft.workshop_id }
        : { claim_id: root.claim_id, base_version: 2 }),
      kind: "conjecture",
      statement,
      falsifier,
      depends_on: [middle.claim_id],
    };
    const before = await snapshot();
    await fixtures.beginDependencyGuardDiagnostics();
    try {
      await fixtures.armRaceBeforeNextBatch(
        controlSql,
        controlBindings(problem, "hidden"),
        "INSERT INTO events",
      );
      // The guard refuses the publication; the answer then names the reason: the problem is hidden.
      const refused = await call(`${path}/${mode}`, request, token, 403, `problem-hide-${mode}`);
      assert.equal(await fixtures.raceStillArmed(), false);
      assert.equal(refused.code, "CONTENT_HIDDEN");
      const diagnostics = await fixtures.endDependencyGuardDiagnostics();
      assert.ok(
        diagnostics.some((markers) => markers.includes("history-admission")),
        `The dependency settlement guard must refuse this itself: ${JSON.stringify(diagnostics)}`,
      );
      assert.deepEqual(await snapshot(), before);
    } finally {
      await fixtures.endDependencyGuardDiagnostics();
      await fixtures.disarmRace();
    }
    await control(problem, "visible");
    const published = await call(
      `${path}/${mode}`,
      request,
      token,
      201,
      `problem-hide-${mode}-restored`,
    );
    assert.equal(published.version, mode === "promote" ? 1 : 3);
    assert.equal((await snapshot()).events, before.events + 1);
  }
  const retained = await env.DB.prepare(`SELECT e.id, e.payload_sha256, c.payload_json
    FROM events e JOIN event_content c ON c.event_id = e.id
    WHERE e.problem_id = ? AND e.id IN (SELECT value FROM json_each(?)) ORDER BY e.seq`)
    .bind(problem, JSON.stringify(originalIds))
    .all();
  assert.deepEqual(retained.results, originalSources.results);
}
