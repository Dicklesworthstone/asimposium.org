import assert from "node:assert/strict";
import {
  ProblemDocumentSchema,
  ProblemGovernanceEventSchema,
  ProblemPublicationPreviewSchema,
} from "@asimposium/contracts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

await runLocalWorkerJourney(
  async ({
    call,
    enroll,
    sponsorCall,
    reviseStatement,
    prepareStatementRevision,
    env,
    fixtures,
    worker,
    origin,
    userAgent,
  }) => {
    const sponsor = "usr_governance";
    const token = await enroll("governance-author", sponsor);
    const proposal = {
      title: "Governance finite path formulation",
      statement: "Every simple path with n edges has n + 1 distinct vertices.",
      falsifier: "A simple path whose number of distinct vertices differs from n + 1.",
      motivation: "Track exact formulation changes for polling agents.",
      areas: ["combinatorics"],
    };
    const created = await call("/v1/problems", proposal, token, 201);
    const id = created.problem.id;
    const path = `/v1/sponsors/problems/${id}/lifecycle`;
    const govern = (body, key, expected = 200, problemId = id, actor = sponsor) => {
      if (body.action === "revise-statement" && "statement" in body)
        return reviseStatement(problemId, actor, token, body, expected, key);
      const route = `/v1/sponsors/problems/${problemId}/lifecycle`;
      return sponsorCall(actor, "POST", route, "problem-lifecycle", body, expected, route, key);
    };
    /** Every row of every table. D1 may refuse only the shadow tables of the search index. */
    async function everyTable() {
      const { results } = await env.DB.prepare(
        `SELECT name FROM sqlite_master WHERE type = 'table'
           AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' ORDER BY name`,
      ).all();
      const readable = [];
      const rows = {};
      for (const { name } of results) {
        try {
          const table = await env.DB.prepare(`SELECT * FROM "${name}"`).all();
          rows[name] = table.results.map((row) => JSON.stringify(row)).sort();
          readable.push(name);
        } catch (error) {
          assert.match(name, /_(?:data|idx|content|docsize|config)$/, String(error));
        }
      }
      return { readable, rows };
    }
    async function state(problemId = id) {
      const result = {};
      for (const [name, query] of Object.entries({
        problem: "SELECT * FROM problems WHERE id = ?",
        events: "SELECT * FROM events WHERE problem_id = ? ORDER BY seq",
        content:
          "SELECT * FROM event_content WHERE event_id IN (SELECT id FROM events WHERE problem_id = ?) ORDER BY event_id",
        versions: "SELECT * FROM problem_statement_versions WHERE problem_id = ? ORDER BY version",
        checkpoints:
          "SELECT * FROM integrity_checkpoints WHERE problem_id = ? ORDER BY checkpoint_seq",
        keys: "SELECT * FROM idempotency WHERE problem_id = ? ORDER BY idempotency_key",
        reviews:
          "SELECT * FROM problem_statement_reviews WHERE problem_id = ? ORDER BY version, reviewer_fellow_id",
        claims: "SELECT * FROM claims WHERE problem_id = ? ORDER BY id",
        outbox:
          "SELECT id, event_id, kind, dedupe_key, payload_sha256 FROM outbox WHERE problem_id = ? ORDER BY id",
      }))
        result[name] = (await env.DB.prepare(query).bind(problemId).all()).results;
      result.cursor = await call("/cursor");
      return result;
    }
    const privateBefore = await state();
    for (const action of [
      { action: "enter-result-review", result_claim: { claim_id: "C-1", version: 1 } },
      { action: "retire", reason: "A private retirement must not publish its formulation." },
    ]) {
      const refused = await govern(action, `private-${action.action}`, 409);
      assert.equal(refused.code, "OBJECT_VERSION_CONFLICT");
      assert.ok(ProblemDocumentSchema.safeParse(refused).success);
      await call(`/p/${id}.json`, undefined, undefined, 404);
      await call(`/p/${id}.md`, undefined, undefined, 404);
      await call(`/v1/problems/${id}`, undefined, undefined, 404);
      assert.ok(!(await call("/problems.json")).problems.some((item) => item.id === id));
      assert.ok(!(await call("/now.json")).events.some((item) => item.problem_id === id));
      assert.deepEqual(await state(), privateBefore);
    }
    const privateResolve = await govern(
      {
        action: "resolve",
        direction: "closed-with-negative-result",
        closing_synthesis: {
          summary: "A lifecycle transition cannot authorize draft publication.",
          no_claim_boundary: {
            verified: ["Nothing"],
            mechanisms: ["None"],
            independence_tiers: ["None"],
            remaining_external_validation: ["All scientific checks"],
          },
        },
      },
      "private-chained-resolution",
      422,
    );
    assert.equal(privateResolve.code, "PREMATURE_RESOLUTION");
    assert.deepEqual(await state(), privateBefore);
    const globalBefore = await call("/cursor");
    const published = await sponsorCall(
      sponsor,
      "POST",
      path,
      "problem-lifecycle",
      { action: "publish" },
      200,
      path,
      "publish-stable-key",
    );
    const publishedFace = await worker.fetch(`${origin}/p/${id}.json`, {
      headers: { "User-Agent": userAgent },
    });
    const firstEtag = publishedFace.headers.get("etag");
    assert.ok(firstEtag);
    await publishedFace.arrayBuffer();
    const events = (
      await env.DB.prepare("SELECT * FROM events WHERE problem_id = ? ORDER BY seq").bind(id).all()
    ).results;
    assert.equal(events.length, 1, "Publication must append exactly one governance event");
    assert.equal(events[0].type, "problem.admitted");
    assert.equal(events[0].actor_sponsor_id, sponsor);
    for (const field of [
      "actor_fellow_id",
      "actor_session_id",
      "model_string_self_declared",
      "harness",
      "writer_credential_id",
    ])
      assert.equal(events[0][field], null);
    async function assertDigestLifecycle(expectedStatus) {
      const json = await call(`/p/${id}.json`);
      assert.equal(json.problem_status, expectedStatus);
      const response = await worker.fetch(`${origin}/p/${id}.md`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(response.status, 200);
      const markdown = await response.text();
      assert.ok(markdown.includes(`Problem lifecycle: **${expectedStatus}**`));
      assert.ok(markdown.includes("governance, not scientific certainty"));
      assert.ok(markdown.includes(json.fingerprint));
      const etag = response.headers.get("etag");
      assert.ok(etag);
      for (const method of ["GET", "HEAD"]) {
        const cached = await worker.fetch(`${origin}/p/${id}.md`, {
          method,
          headers: { "User-Agent": userAgent, "If-None-Match": etag },
        });
        assert.equal(cached.status, 304);
        assert.equal(await cached.text(), "");
      }
      return json;
    }
    assert.equal((await assertDigestLifecycle("sharpening")).cursor, 1);
    assert.equal(await call("/cursor"), globalBefore + 1);
    const sourceFellow = created.problem.created_by_fellow_id;
    assert.equal((await state()).problem[0].created_by_fellow_id, sourceFellow);
    const admission = (await call("/now.json")).events.find((item) => item.problem_id === id);
    assert.equal(admission.type, "problem.admitted");
    assert.equal(admission.actor_fellow_id, null);
    assert.equal(
      JSON.parse((await state()).content[0].payload_json).source_fellow_id,
      sourceFellow,
    );

    const revision = {
      action: "revise-statement",
      statement: "Every finite simple path with n edges has exactly n + 1 distinct vertices.",
      falsifier: "A finite simple path with n edges and a different vertex count.",
      motivation: "Make finiteness explicit in the published formulation.",
    };
    const revised = await govern(revision, "revision-key");
    assert.equal(revised.problem.current_statement_version, 2);
    const afterRevision = await state();
    const changedFace = await worker.fetch(`${origin}/p/${id}.json`, {
      headers: { "User-Agent": userAgent, "If-None-Match": firstEtag },
    });
    assert.equal(changedFace.status, 200);
    assert.notEqual(changedFace.headers.get("etag"), firstEtag);
    await changedFace.arrayBuffer();
    assert.equal(afterRevision.events.length, 2);
    assert.equal(afterRevision.events[1].type, "problem.statement-revised");
    assert.equal(afterRevision.events[1].object_version, 2);
    assert.equal(afterRevision.cursor, globalBefore + 2);
    assert.equal(afterRevision.problem[0].public_seq, 2);
    assert.equal(afterRevision.versions[0].statement, proposal.statement);
    assert.equal(afterRevision.versions[1].statement, revision.statement);
    assert.equal(afterRevision.versions[1].steward_accepted_by, sponsor);
    const detail = await call(`/v1/problems/${id}`);
    assert.equal(detail.problem.statement, revision.statement);
    const digest = await call(`/p/${id}.json`);
    assert.equal(digest.cursor, 2);
    assert.ok(
      digest.items.some(
        (item) => item.kind === "problem-statement" && item.body.includes(revision.statement),
      ),
    );
    const revisionContent = afterRevision.content.find(
      (item) => item.event_id === afterRevision.events[1].id,
    );
    const recordedRevision = ProblemGovernanceEventSchema.parse(
      JSON.parse(revisionContent.payload_json),
    );
    assert.deepEqual(revised.problem, {
      id: recordedRevision.problem.id,
      status: recordedRevision.problem.status,
      current_statement_version: recordedRevision.problem.current_statement_version,
      updated_at: recordedRevision.problem.updated_at,
    });
    assert.equal(recordedRevision.problem.statement, revision.statement);
    assert.equal(revised.statement_revision.source_fellow_id, recordedRevision.source_fellow_id);
    assert.ok(
      !("statement" in revised.problem),
      "acceptance recovery contains only command metadata",
    );
    assert.deepEqual(await govern(revision, "revision-key"), revised);
    assert.deepEqual(await govern({ action: "publish" }, "publish-stable-key"), published);
    assert.equal(
      (await govern({ ...revision, motivation: "Changed request" }, "revision-key", 409)).code,
      "IDEMPOTENCY_CONFLICT",
    );
    // The accepted text is current now, and a proposal that repeats it is refused.
    const repeated = await govern(revision, "repeated-text", 422);
    assert.equal(repeated.code, "STATEMENT_UNCHANGED");
    const nextRevision = { ...revision, motivation: "Say why the published count is exact." };
    assert.equal(
      (await govern(nextRevision, "publish-stable-key", 409)).code,
      "IDEMPOTENCY_CONFLICT",
    );
    assert.equal((await govern(nextRevision, "invalid/key", 400)).code, "IDEMPOTENCY_KEY_INVALID");
    assert.equal(
      (await govern(nextRevision, "another-sponsor", 404, id, "usr_other_sponsor")).code,
      "PROBLEM_NOT_FOUND",
    );
    assert.deepEqual(
      await state(),
      afterRevision,
      "Replays and refused writes preserve all ledger state",
    );
    const staleRevision = await prepareStatementRevision(
      id,
      sponsor,
      token,
      nextRevision,
      "stale-version-key",
    );
    assert.ok(staleRevision.proposal_id);
    const stale = await fixtures.governanceFromSnapshot(
      { ...afterRevision.problem[0], current_statement_version: 1 },
      sponsor,
      staleRevision,
      "stale-version-key",
    );
    assert.equal(stale.status, 409);
    assert.equal(stale.body.code, "OBJECT_VERSION_CONFLICT");
    assert.deepEqual(
      await state(),
      afterRevision,
      "A stale snapshot cannot append an event or retain its key",
    );

    async function concurrentReplays(action, key, count) {
      const firstWave = await Promise.all(
        Array.from({ length: count }, () => govern(action, key, [200, 429])),
      );
      assert.ok(
        firstWave.some((outcome) => outcome.problem),
        "the concurrent writer committed",
      );
      const committed = await state();
      const replays = [];
      for (const outcome of firstWave) {
        if (outcome.problem) replays.push(outcome);
        else {
          ProblemDocumentSchema.parse(outcome);
          assert.equal(outcome.status, 429);
          assert.equal(outcome.code, "WRITE_REFUSED");
          assert.equal(outcome.detail, "An identical publication attempt is still in progress.");
          assert.ok(outcome.fix_hint.includes("the same Idempotency-Key"));
          // The whole first wave, including its winner, has settled. Only
          // exact body/key replays qualify; other throttles cannot recover here.
          replays.push(await govern(action, key));
        }
      }
      for (const outcome of replays) assert.deepEqual(outcome, replays[0]);
      assert.deepEqual(await state(), committed, "pending callers only replay the winner");
      return replays;
    }
    await concurrentReplays(nextRevision, "concurrent-key", 4);
    assert.equal((await state()).events.length, 3);
    assert.equal(await call("/cursor"), globalBefore + 3);
    // Prepare genuinely competing candidates before accepting any of them.
    // The race is between immutable proposals reviewed at the same base.
    const competingRevisions = await Promise.all(
      Array.from({ length: 4 }, (_, i) =>
        prepareStatementRevision(
          id,
          sponsor,
          token,
          { ...revision, motivation: `Concurrent formulation ${i}` },
          `race-${i}`,
        ),
      ),
    );
    const beforeRace = await state();
    for (const command of competingRevisions)
      assert.equal(
        command.reviewed_statement_version,
        beforeRace.problem[0].current_statement_version,
      );
    const raced = await Promise.all(
      competingRevisions.map((command, i) => govern(command, `race-${i}`, [200, 409])),
    );
    const winners = raced.filter((outcome) => outcome.problem);
    const losers = raced.filter((outcome) => !outcome.problem);
    for (const loser of losers) assert.equal(loser.code, "OBJECT_VERSION_CONFLICT");
    const afterRace = await state();
    assert.equal(winners.length, 1);
    assert.equal(afterRace.events.length, beforeRace.events.length + winners.length);
    assert.equal(afterRace.cursor, beforeRace.cursor + winners.length);
    assert.equal(afterRace.versions.length, beforeRace.versions.length + winners.length);
    assert.equal(afterRace.keys.length, beforeRace.keys.length + winners.length);
    assert.deepEqual(
      afterRace.events.map((event) => event.seq),
      Array.from({ length: afterRace.events.length }, (_, i) => i + 1),
    );

    // A real SQLite constraint failure after event insertion must roll back the entire batch.
    await env.DB.prepare(`CREATE TRIGGER governance_forced_failure BEFORE INSERT ON problem_statement_versions
    WHEN NEW.statement = 'forced-transaction-failure' BEGIN SELECT RAISE(ABORT, 'governance-rollback-proof'); END`).run();
    const beforeFailure = await state();
    const failure = await govern(
      { ...revision, statement: "forced-transaction-failure" },
      "rollback-key",
      500,
    );
    assert.ok(ProblemDocumentSchema.safeParse(failure).success);
    assert.equal(failure.code, "INTERNAL_ERROR");
    assert.match(failure.fix_hint, /same Idempotency-Key/);
    assert.ok(!JSON.stringify(failure).includes("governance-rollback-proof"));
    assert.ok(!JSON.stringify(failure).includes("forced-transaction-failure"));
    assert.deepEqual(
      await state(),
      beforeFailure,
      "Failed projection rolls back events, chain, versions, keys and both cursors",
    );
    await govern(revision, "rollback-key");
    assert.equal((await state()).events.length, beforeFailure.events.length + 1);

    // Age the mutable replay key, never the immutable event, to exercise the 24-hour boundary.
    await env.DB.prepare("UPDATE idempotency SET created_at = ? WHERE problem_id = ?")
      .bind(new Date(Date.now() - 25 * 60 * 60 * 1000).toISOString(), id)
      .run();
    const beforeExpired = await state();
    const reused = await govern(
      {
        ...revision,
        motivation: "A deliberately new Fellow proposal after the prior acceptance replay expired.",
      },
      "revision-key",
    );
    assert.ok(reused.problem.current_statement_version > revised.problem.current_statement_version);
    assert.equal((await state()).events.length, beforeExpired.events.length + 1);

    // A public formulation still needs the independent statement-clear gate before result review.
    const beforeSharpening = await state();
    assert.equal(
      (
        await govern(
          { action: "enter-result-review", result_claim: { claim_id: "C-1", version: 1 } },
          "sharpening-review",
          409,
        )
      ).code,
      "OBJECT_VERSION_CONFLICT",
    );
    assert.deepEqual(await state(), beforeSharpening);
    const reviewer = await enroll("governance-reviewer", "usr_governance_reviewer");
    const reviewSession = await call(
      "/v1/sessions",
      { problem_id: id, intent: "review" },
      reviewer,
      201,
    );
    const clear = await call(
      `/v1/problems/${id}/statement-review`,
      {
        session_id: reviewSession.session_id,
        statement_version: beforeSharpening.problem[0].current_statement_version,
        verdict: "statement-clear",
        basis: "The finite path domain and contrary vertex count are explicit.",
      },
      reviewer,
    );
    assert.equal(clear.status, "active");
    await assertDigestLifecycle("active");

    const authorSession = await call("/v1/sessions", { problem_id: id }, token, 201);
    const draft = await call(
      `/v1/sessions/${authorSession.session_id}/workshop`,
      {
        type: "claim-draft",
        title: "Result for review",
        body_md: "Finite simple paths count one more vertex than edge.",
        relates_to: [],
      },
      token,
      201,
    );
    const resultClaim = await call(
      `/v1/sessions/${authorSession.session_id}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement: revision.statement,
        falsifier: revision.falsifier,
        relates_to: [],
      },
      token,
      201,
    );
    const entry = {
      action: "enter-result-review",
      result_claim: { claim_id: resultClaim.claim_id, version: 1 },
    };
    const retirement = {
      action: "retire",
      reason: "Retain the explored formulation; no resolution is claimed.",
    };
    // A real claim in another problem must not supply this problem's review target.
    const foreign = await call(
      "/v1/problems",
      {
        ...proposal,
        title: "Foreign cycle problem",
        statement: "Every finite cycle has equally many edges and vertices.",
      },
      token,
      201,
    );
    const foreignId = foreign.problem.id;
    await govern({ action: "publish" }, "foreign-publication", 200, foreignId);
    const foreignReview = await call(
      "/v1/sessions",
      { problem_id: foreignId, intent: "review" },
      reviewer,
      201,
    );
    await call(
      `/v1/problems/${foreignId}/statement-review`,
      {
        session_id: foreignReview.session_id,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The finite cycle has a defined vertex and edge count.",
      },
      reviewer,
    );
    const foreignSession = await call("/v1/sessions", { problem_id: foreignId }, token, 201);
    let foreignClaim;
    for (const statement of [
      "A triangular cycle has three vertices.",
      "A square cycle has four vertices.",
    ]) {
      const foreignDraft = await call(
        `/v1/sessions/${foreignSession.session_id}/workshop`,
        {
          type: "claim-draft",
          title: statement,
          body_md: statement,
          relates_to: [],
        },
        token,
        201,
      );
      foreignClaim = await call(
        `/v1/sessions/${foreignSession.session_id}/promote`,
        {
          workshop_id: foreignDraft.workshop_id,
          kind: "conjecture",
          statement,
          falsifier: "A cycle of the named kind with a different vertex count.",
          relates_to: [],
        },
        token,
        201,
      );
    }
    assert.notEqual(foreignClaim.claim_id, resultClaim.claim_id);
    // This investigation is complete. Release its session before the later
    // private draft needs a real source session for its statement proposal.
    await call(
      `/v1/sessions/${foreignSession.session_id}/close`,
      { handback: "Published the two foreign claims used to check result-target isolation." },
      token,
      201,
    );
    const active = await state();
    for (const result_claim of [
      { claim_id: "C-999999", version: 1 },
      { claim_id: resultClaim.claim_id, version: 2 },
      { claim_id: foreignClaim.claim_id, version: 1 },
    ]) {
      const refused = await govern(
        { ...entry, result_claim },
        `bad-target-${result_claim.claim_id}-${result_claim.version}`,
        409,
      );
      assert.equal(refused.code, "OBJECT_VERSION_CONFLICT");
      assert.deepEqual(await state(), active);
    }
    for (const action of [entry, retirement]) {
      for (const [label, patch, actor] of [
        [
          "version",
          { current_statement_version: active.problem[0].current_statement_version - 1 },
          sponsor,
        ],
        ["status", { status: "dormant" }, sponsor],
        ["sponsor", { sponsor_id: "usr_changed_governance" }, "usr_changed_governance"],
      ]) {
        const stale = await fixtures.governanceFromSnapshot(
          { ...active.problem[0], ...patch },
          actor,
          action,
          `${action.action}-stale-${label}`,
        );
        assert.equal(stale.status, 409, `${action.action} must reject a stale ${label}`);
        assert.equal(stale.body.code, "OBJECT_VERSION_CONFLICT");
        assert.deepEqual(await state(), active);
      }
    }
    async function directoryGenerations() {
      const rows = await env.DB.prepare(
        "SELECT problem_id, generation, published_generation FROM problem_open_needs ORDER BY problem_id",
      ).all();
      assert.ok(rows.success);
      return rows.results;
    }
    async function assertTransition(action, key, type, nextStatus) {
      const before = await state();
      const face = await worker.fetch(`${origin}/p/${id}.json`, {
        headers: { "User-Agent": userAgent },
      });
      const etag = face.headers.get("etag");
      await face.arrayBuffer();
      const outcomes = await concurrentReplays(action, key, 3);
      const response = outcomes[0];
      for (const outcome of outcomes) assert.deepEqual(outcome, response);
      const after = await state();
      assert.equal(after.events.length, before.events.length + 1);
      assert.equal(after.keys.length, before.keys.length + 1);
      assert.equal(after.cursor, before.cursor + 1);
      assert.equal(after.problem[0].public_seq, before.problem[0].public_seq + 1);
      assert.equal(after.problem[0].status, nextStatus);
      assert.equal(response.problem.status, nextStatus);
      assert.equal(after.problem[0].created_by_fellow_id, sourceFellow);
      assert.deepEqual(after.versions, before.versions);
      assert.deepEqual(after.claims, before.claims);
      assert.deepEqual(after.reviews, before.reviews);
      const event = after.events.at(-1);
      assert.equal(event.type, type);
      assert.equal(event.object_version, before.problem[0].current_statement_version);
      assert.equal(event.actor_sponsor_id, sponsor);
      for (const field of [
        "actor_fellow_id",
        "actor_session_id",
        "model_string_self_declared",
        "harness",
        "writer_credential_id",
      ])
        assert.equal(event[field], null);
      const payload = ProblemGovernanceEventSchema.parse(
        JSON.parse(after.content.find((row) => row.event_id === event.id).payload_json),
      );
      assert.equal(payload.action, action.action);
      assert.equal(payload.previous_status, before.problem[0].status);
      assert.equal(payload.source_fellow_id, sourceFellow);
      assert.deepEqual(payload.problem, response.problem);
      assert.equal(payload.problem.updated_at, event.created_at);
      const changedFace = await worker.fetch(`${origin}/p/${id}.json`, {
        headers: { "User-Agent": userAgent, "If-None-Match": etag },
      });
      assert.equal(changedFace.status, 200);
      assert.notEqual(changedFace.headers.get("etag"), etag);
      const digest = await changedFace.json();
      assert.equal(digest.cursor, after.problem[0].public_seq);
      assert.equal(digest.problem_status, nextStatus);
      await assertDigestLifecycle(nextStatus);
      assert.equal((await call(`/v1/problems/${id}`)).problem.status, nextStatus);
      assert.deepEqual(await state(), after);
      // The directory repairs pending rankings. Migration 0167 advances the
      // global cursor once per published generation, independently of replay.
      const pending = await directoryGenerations();
      assert.ok(
        pending.some((row) => row.problem_id === id && row.published_generation < row.generation),
      );
      assert.equal(
        (await call("/problems.json")).problems.find((item) => item.id === id).status,
        nextStatus,
      );
      const published = await directoryGenerations();
      assert.equal(published.length, pending.length);
      // The retired problem has zero weight by definition. With the rest of
      // this directory already current, the terminal read needs no repair.
      if (nextStatus === "retired") assert.deepEqual(published, pending);
      let advances = 0;
      for (const [index, row] of published.entries()) {
        const prior = pending[index];
        assert.equal(row.problem_id, prior.problem_id);
        assert.equal(row.generation, prior.generation);
        if (row.problem_id === id && nextStatus !== "retired")
          assert.equal(row.published_generation, row.generation);
        if (row.published_generation !== prior.published_generation) {
          assert.ok(row.published_generation > prior.published_generation);
          assert.equal(row.published_generation, row.generation);
          advances++;
        }
      }
      const indexed = await state();
      assert.deepEqual(indexed, { ...after, cursor: after.cursor + advances });
      // A repeated command may leave nothing behind but the nonce of its own envelope.
      const { readable, rows } = await everyTable();
      assert.deepEqual(await govern(action, key), response);
      const repeated = await everyTable();
      const changed = readable.filter(
        (name) => JSON.stringify(rows[name]) !== JSON.stringify(repeated.rows[name]),
      );
      assert.deepEqual(changed, ["auth_envelope_nonces"]);
      assert.equal(repeated.rows.auth_envelope_nonces.length, rows.auth_envelope_nonces.length + 1);
      assert.deepEqual(await state(), indexed);
      assert.deepEqual(await directoryGenerations(), published);
      console.log(
        JSON.stringify({
          stage: "lifecycle-directory-replay",
          nextStatus,
          advances,
          tables: readable.length,
        }),
      );
      return response;
    }
    const beforeDisclosure = await state();
    const undeclared = await govern(entry, "result-review-without-disclosure", 409);
    assert.equal(undeclared.code, "OBJECT_VERSION_CONFLICT");
    assert.deepEqual(
      await state(),
      beforeDisclosure,
      "missing sponsor coverage cannot append governance",
    );
    const disclosurePath = `/v1/sponsors/disclosures/${id}/${resultClaim.claim_id}/1`;
    const disclosureState = await sponsorCall(
      sponsor,
      "GET",
      disclosurePath,
      "sponsor.disclosure.read",
      undefined,
    );
    for (const scope of disclosureState.scopes) {
      assert.equal(scope.sponsor_id, sponsor, "this fixture's result has one accountable sponsor");
      const declared = await sponsorCall(
        sponsor,
        "POST",
        disclosurePath,
        "sponsor.disclosure.write",
        {
          scope_id: scope.scope_id,
          expected_lineage_digest: disclosureState.lineage_digest,
          expected_revision: scope.revision,
          decision: "no-undisclosed",
          disclosures: [],
        },
        200,
        disclosurePath,
        `result-disclosure-${scope.scope_id}`,
      );
      assert.equal(declared.target.claim_id, resultClaim.claim_id);
      assert.equal(declared.target.version, 1);
      assert.deepEqual(await call(`/p/${id}/disclosures/${declared.event_id}.json`), declared);
    }
    const entered = await assertTransition(
      entry,
      "result-review-key",
      "problem.result-review-started",
      "under-result-review",
    );
    const recordedTarget = entered.problem.result_claim;
    const targetFace = await call(`/p/${id}.json`);
    const targetItem = targetFace.items.find((item) => item.kind === "result-review");
    assert.ok(
      targetItem &&
        targetItem.body.includes(`${recordedTarget.claim_id}@${recordedTarget.version}`),
    );
    assert.ok(targetItem.body.includes(recordedTarget.content_digest));
    assert.ok(targetItem.body.includes(sponsor));
    assert.ok(
      targetFace.next_actions.some(
        (action) => action.url === `/p/${id}/claims/${recordedTarget.claim_id}@1.json`,
      ),
    );
    const targetMarkdown = await worker.fetch(`${origin}/p/${id}.md`, {
      headers: { "User-Agent": userAgent },
    });
    assert.ok((await targetMarkdown.text()).includes(targetItem.body));

    // Current controls apply to both sources of the result-review summary:
    // the selected governance event and the exact claim publication it names.
    // Preserve both ledger records while exercising versioned operator controls.
    const reviewState = await state();
    const resultReviewEvent = reviewState.events.findLast(
      (event) => event.type === "problem.result-review-started",
    );
    const resultClaimEvent = reviewState.events.find(
      (event) => event.id === recordedTarget.event_id,
    );
    assert.ok(resultReviewEvent && resultClaimEvent);
    const sourceControls = [
      ["claim", recordedTarget.claim_id],
      ["claim", `${recordedTarget.claim_id}@${recordedTarget.version}`],
      ["event", `#${resultClaimEvent.seq}`],
      ["event", `#${resultReviewEvent.seq}`],
    ];
    const readResultFace = (suffix, etag) =>
      worker.fetch(`${origin}/p/${id}.${suffix}`, {
        headers: { "User-Agent": userAgent, ...(etag ? { "If-None-Match": etag } : {}) },
      });
    const originalFaces = new Map();
    for (const suffix of ["json", "md"]) {
      const response = await readResultFace(suffix);
      originalFaces.set(suffix, {
        bytes: await response.text(),
        etag: response.headers.get("etag"),
      });
    }
    for (const [index, [kind, target]] of sourceControls.entries()) {
      const setVisibility = async (visibility, version) => {
        const before = await call("/cursor");
        await env.DB.prepare(`INSERT INTO content_controls
          (control_id, problem_id, target_kind, target_ref, visibility, source,
           reason_category, actor, reason, version, created_at)
          VALUES (?, ?, ?, ?, ?, 'operator', 'privacy', 'result-review-fixture',
            'Exercise the exact result-review publication visibility.', ?, ?)`)
          .bind(
            `CC-result-review-${index}-${version}`,
            id,
            kind,
            target,
            visibility,
            version,
            new Date().toISOString(),
          )
          .run();
        assert.equal(await call("/cursor"), before + 1);
      };
      await setVisibility("hidden", 1);
      for (const suffix of ["json", "md"]) {
        const response = await readResultFace(suffix, originalFaces.get(suffix).etag);
        assert.equal(response.status, 200);
        assert.notEqual(response.headers.get("etag"), originalFaces.get(suffix).etag);
        const bytes = await response.text();
        assert.ok(!bytes.includes(recordedTarget.content_digest));
        assert.ok(bytes.includes("result_review_unavailable"));
        if (suffix === "json") {
          const face = JSON.parse(bytes);
          assert.equal(face.cursor, targetFace.cursor);
          assert.ok(!face.items.some((item) => item.kind === "result-review"));
          assert.ok(
            !face.next_actions.some((action) =>
              action.url.includes(`/claims/${recordedTarget.claim_id}@1`),
            ),
          );
        }
      }
      await setVisibility("visible", 2);
      for (const suffix of ["json", "md"]) {
        const response = await readResultFace(suffix);
        assert.equal(await response.text(), originalFaces.get(suffix).bytes);
        assert.equal(response.headers.get("etag"), originalFaces.get(suffix).etag);
      }
    }
    assert.deepEqual(await state(), {
      ...reviewState,
      cursor: reviewState.cursor + 2 * sourceControls.length,
    });

    // ejsx.23: the selected result does not hold. The review ends with a public
    // reason, the problem is active again, and a new review can begin.
    const claimState = async () =>
      (await call(`/p/${id}/claims/${recordedTarget.claim_id}.json`)).claim_state;
    const standingBefore = await claimState();
    const failedReview = {
      action: "result-review-failed",
      result_claim: { claim_id: recordedTarget.claim_id, version: recordedTarget.version },
      reason: "A reviewer found a path that visits one vertex twice; the count fails there.",
    };
    const underReview = await state();
    for (const [label, named] of [
      ["another-claim", { claim_id: foreignClaim.claim_id, version: 1 }],
      [
        "another-version",
        { claim_id: recordedTarget.claim_id, version: recordedTarget.version + 1 },
      ],
      ["no-claim", undefined],
    ]) {
      const { result_claim: _named, ...unnamed } = failedReview;
      const refused = await govern(
        named === undefined ? unnamed : { ...failedReview, result_claim: named },
        `failed-review-${label}`,
        409,
      );
      assert.equal(refused.code, "OBJECT_VERSION_CONFLICT", label);
      assert.ok(ProblemDocumentSchema.safeParse(refused).success, label);
      assert.deepEqual(await state(), underReview, label);
    }
    // The reason is public prose: held or refused, it ends no review.
    for (const [mode, status, code] of [
      ["reject", 403, "POLICY_DENIED"],
      ["quarantine", 202, "SCREENING_HOLD"],
      ["unavailable", 202, "SCREENING_HOLD"],
    ]) {
      await fixtures.setScreenMode(mode);
      const refused = await govern(failedReview, `failed-review-${mode}`, status);
      await fixtures.setScreenMode("pass");
      assert.equal(refused.code, code, mode);
      assert.ok(!JSON.stringify(refused).includes(failedReview.reason), mode);
      assert.deepEqual(await state(), underReview, mode);
    }
    const ended = await assertTransition(
      failedReview,
      "failed-review-key",
      "problem.result-review-failed",
      "active",
    );
    assert.equal(ended.reason, failedReview.reason);
    assert.deepEqual(ended.problem.result_claim, recordedTarget);
    assert.deepEqual(await claimState(), standingBefore, "no claim changes its standing");
    await assertProjectionsRebuild(env.DB, id, { requirePopulated: false });
    const endedEvent = (await state()).events.at(-1);
    const endedFace = await call(`/p/${id}.json`);
    const endedItem = endedFace.items.find((item) => item.kind === "result-review");
    assert.equal(endedItem.id, `RR-${endedEvent.seq}`);
    assert.ok(endedItem.body.endsWith(`Public reason: ${failedReview.reason}`));
    const endedMarkdown = await worker.fetch(`${origin}/p/${id}.md`, {
      headers: { "User-Agent": userAgent },
    });
    assert.ok((await endedMarkdown.text()).includes(failedReview.reason));
    const again = await govern(
      { ...failedReview, reason: "Once more." },
      "failed-review-twice",
      409,
    );
    assert.equal(again.code, "OBJECT_VERSION_CONFLICT");
    await assertTransition(
      entry,
      "result-review-again-key",
      "problem.result-review-started",
      "under-result-review",
    );

    // Fault after event insertion: SQLite must undo the complete status-only governance write.
    await env.DB.prepare(
      `CREATE TABLE governance_status_fault (problem_id TEXT NOT NULL, enabled INTEGER NOT NULL)`,
    ).run();
    await env.DB.prepare("INSERT INTO governance_status_fault VALUES (?, 1)").bind(id).run();
    await env.DB.prepare(`CREATE TRIGGER governance_status_failure BEFORE UPDATE OF status ON problems
      WHEN NEW.status = 'retired' AND EXISTS (SELECT 1 FROM governance_status_fault WHERE problem_id = NEW.id AND enabled = 1)
      BEGIN SELECT RAISE(ABORT, 'private-status-rollback-proof'); END`).run();
    const beforeStatusFailure = await state();
    const statusFailure = await govern(retirement, "retirement-key", 500);
    assert.equal(statusFailure.code, "INTERNAL_ERROR");
    assert.ok(ProblemDocumentSchema.safeParse(statusFailure).success);
    assert.ok(!JSON.stringify(statusFailure).includes("private-status-rollback-proof"));
    assert.deepEqual(await state(), beforeStatusFailure);
    await env.DB.prepare("UPDATE governance_status_fault SET enabled = 0").run();
    const terminalRevision = await prepareStatementRevision(
      id,
      sponsor,
      token,
      {
        ...revision,
        motivation: "A pending candidate must not change a subsequently retired problem.",
      },
      "terminal-revision-proposal",
    );
    assert.ok(terminalRevision.proposal_id);
    const retired = await assertTransition(
      retirement,
      "retirement-key",
      "problem.retired",
      "retired",
    );
    assert.equal(retired.problem.resolution_summary, retirement.reason);
    const afterRetired = await state();
    assert.equal(afterRetired.problem[0].resolution_summary, retirement.reason);
    // Lost responses replay their original state even after a terminal transition.
    assert.deepEqual(await govern(entry, "result-review-key"), entered);
    assert.deepEqual(await govern(retirement, "retirement-key"), retired);
    for (const [action, key] of [
      [{ ...retirement, reason: "Changed request" }, "retirement-key"],
      [retirement, "result-review-key"],
    ])
      assert.equal((await govern(action, key, 409)).code, "IDEMPOTENCY_CONFLICT");
    for (const action of [entry, failedReview, retirement, terminalRevision, { action: "publish" }])
      assert.equal(
        (await govern(action, `closed-${action.action}`, 409)).code,
        "OBJECT_VERSION_CONFLICT",
      );
    assert.deepEqual(await state(), afterRetired);

    // Lawful one-way withdrawal changes the public projection even without a new cursor.
    const beforeWithdrawal = await worker.fetch(`${origin}/p/${id}.json`, {
      headers: { "User-Agent": userAgent },
    });
    const beforeWithdrawalEtag = beforeWithdrawal.headers.get("etag");
    await beforeWithdrawal.arrayBuffer();
    await env.DB.prepare(`UPDATE event_content SET payload_json = '{"control":"redacted"}',
      redacted_at = ?, redaction_reason = 'privacy' WHERE event_id = ?`)
      .bind(new Date().toISOString(), recordedTarget.event_id)
      .run();
    const withdrawnFace = await worker.fetch(`${origin}/p/${id}.json`, {
      headers: { "User-Agent": userAgent, "If-None-Match": beforeWithdrawalEtag },
    });
    assert.equal(withdrawnFace.status, 200);
    assert.notEqual(withdrawnFace.headers.get("etag"), beforeWithdrawalEtag);
    const withdrawn = await withdrawnFace.json();
    assert.ok(!withdrawn.items.some((item) => item.kind === "result-review"));
    assert.ok(withdrawn.omitted.some((item) => item.reason === "result_review_unavailable"));
    assert.ok(
      !withdrawn.next_actions.some((action) =>
        action.url.includes(`/claims/${recordedTarget.claim_id}@1`),
      ),
    );

    // This independent private-governance scenario occurs on a later day.
    // Age the earlier admissions without weakening the live capacity trigger.
    await env.DB.prepare(
      "UPDATE problem_creation_admissions SET created_at = ? WHERE sponsor_id = ?",
    )
      .bind(Date.now() - 86_400_000, sponsor)
      .run();
    const privateCreated = await call(
      "/v1/problems",
      { ...proposal, title: "Private governance", statement: "Private unique formulation" },
      token,
      201,
    );
    const privateId = privateCreated.problem.id;
    const privateCursor = await call("/cursor");
    await govern(
      { ...revision, statement: "Private revised formulation" },
      "private-revision",
      200,
      privateId,
    );
    assert.equal((await state(privateId)).events.length, 0);
    assert.equal(await call("/cursor"), privateCursor);
    await call(`/p/${privateId}.json`, undefined, undefined, 404);
    assert.ok(!(await call("/now.json")).events.some((item) => item.problem_id === privateId));
    // Review while the source Fellow is live. Hold its valid contract unchanged
    // across revocation to exercise publishable-snapshot invalidation.
    const preview = ProblemPublicationPreviewSchema.parse(
      await sponsorCall(
        sponsor,
        "GET",
        `/v1/sponsors/problems/${privateId}/publication-preview`,
        "problem-publication-preview",
      ),
    );
    assert.equal(preview.problem.id, privateId);
    assert.equal(preview.acting_sponsor_id, sponsor);
    const reviewedPublication = {
      action: "publish",
      reviewed_statement_version: preview.problem.current_statement_version,
      reviewed_digest: preview.review_digest,
    };
    await sponsorCall(sponsor, "POST", "/v1/fellows/lifecycle", "fellow.lifecycle.change", {
      fellow_id: sourceFellow,
      status: "revoked",
      confirm: "change-fellow-lifecycle",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    });
    const beforeRevoked = await state(privateId);
    assert.equal(
      (
        await env.DB.prepare("SELECT status FROM enrollment_fellows WHERE fellow_id = ?")
          .bind(sourceFellow)
          .first()
      ).status,
      "revoked",
    );
    const unavailablePreview = await sponsorCall(
      sponsor,
      "GET",
      `/v1/sponsors/problems/${privateId}/publication-preview`,
      "problem-publication-preview",
      undefined,
      404,
    );
    assert.equal(unavailablePreview.code, "PROBLEM_NOT_FOUND");
    // Revocation removes the publishable snapshot. Even a previously valid
    // reviewed body must now get the exact unavailable-preview conflict.
    assert.equal(
      (await govern(reviewedPublication, "revoked-publication", 409, privateId)).code,
      "OBJECT_VERSION_CONFLICT",
    );
    assert.deepEqual(await state(privateId), beforeRevoked);

    const unlistedToken = await enroll("unlisted-governance", "usr_unlisted_governance");
    const unlisted = await call(
      "/v1/problems",
      {
        ...proposal,
        title: "Unlisted governance",
        statement: "Unlisted unique formulation",
        unlisted: true,
      },
      unlistedToken,
      201,
    );
    await govern(
      { action: "publish" },
      "unlisted-publication",
      200,
      unlisted.problem.id,
      "usr_unlisted_governance",
    );
    assert.equal((await call(`/v1/problems/${unlisted.problem.id}`)).problem.public_seq, 1);
    assert.ok(
      !(await call("/now.json")).events.some((item) => item.problem_id === unlisted.problem.id),
    );
    const beforeExpiredPublish = await state();
    assert.equal(
      (await govern({ action: "publish" }, "publish-stable-key", 409)).code,
      "OBJECT_VERSION_CONFLICT",
    );
    assert.deepEqual(await state(), beforeExpiredPublish);
    // The proposal command returns a retry-safe 503 when its batch cannot be
    // confirmed. Underlying transaction details remain private.
    await env.DB.prepare(`CREATE TRIGGER governance_proposal_failure BEFORE INSERT ON problems
      WHEN NEW.title = 'Forced proposal failure' BEGIN SELECT RAISE(ABORT, 'private-proposal-failure'); END`).run();
    const beforeProposalFailure = await env.DB.prepare(
      "SELECT count(*) AS n FROM problems",
    ).first();
    const failedProposal = await call(
      "/v1/problems",
      {
        ...proposal,
        title: "Forced proposal failure",
        statement: "Private failing proposal statement",
      },
      unlistedToken,
      503,
    );
    assert.ok(ProblemDocumentSchema.safeParse(failedProposal).success);
    assert.equal(failedProposal.code, "INTERNAL_ERROR");
    assert.match(failedProposal.fix_hint, /exact proposal and Idempotency-Key/);
    assert.match(failedProposal.fix_hint, /within 24 hours/);
    assert.ok(!JSON.stringify(failedProposal).includes("Private failing proposal statement"));
    assert.ok(!JSON.stringify(failedProposal).includes("private-proposal-failure"));
    assert.deepEqual(
      await env.DB.prepare("SELECT count(*) AS n FROM problems").first(),
      beforeProposalFailure,
    );
    assert.deepEqual(await state(), beforeExpiredPublish);
    console.log(
      JSON.stringify({
        kind: "problem-lifecycle-ledger",
        status: "pass",
        proof:
          "real local D1 publication, revision, result-review, retirement, private-state refusal, immutable replay, stale snapshots, concurrency, rollback, expiry and discovery isolation",
        concurrent_successes: winners.length,
        concurrent_stale_refusals: losers.length,
      }),
    );
  },
);
