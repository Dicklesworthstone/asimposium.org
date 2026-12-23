import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  FullPackPageSchema,
  HypothesisLifecycleResponseSchema,
  HypothesisResponseSchema,
  LeaseAcquireResponseSchema,
  LeaseChallengeResponseSchema,
  LeaseReleaseResponseSchema,
  PackResponseSchema,
  QuestionsListResponseSchema,
} from "@asimposium/contracts";
import { EventTailResponseSchema } from "@asimposium/contracts/event-tail";
import { HypothesesResponseSchema } from "@asimposium/contracts/hypotheses";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

// Genuine local Workerd/D1/R2. All scientific states below are produced by
// mounted write routes. Screening uses the shared synthetic provider seam;
// this is not a staging or live Workers AI proof.
assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

await runLocalWorkerJourney(
  async ({
    call,
    enroll,
    sponsorCall,
    fixtures,
    env,
    worker,
    origin,
    userAgent,
    clearScreeningPosture,
  }) => {
    const sponsor = "usr_hypothesis_lifecycle_author";
    const author = await enroll("hypothesis-lifecycle-author", sponsor);
    const peer = await enroll("hypothesis-lifecycle-peer", "usr_hypothesis_lifecycle_peer");
    const problem = (
      await call(
        "/v1/problems",
        {
          title: "Hypothesis route coordination",
          statement: "Every integer from zero through ninety has a square of the same parity.",
          falsifier: "An integer in this range whose square has the opposite parity.",
          motivation:
            "Coordinate distinct falsifiable routes while preserving their original scientific statements.",
          areas: ["number-theory"],
        },
        author,
        201,
      )
    ).problem.id;
    await sponsorCall(
      sponsor,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    const peerSession = (
      await call("/v1/sessions", { problem_id: problem, intent: "review" }, peer, 201)
    ).session_id;
    await call(
      `/v1/problems/${problem}/statement-review`,
      {
        session_id: peerSession,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The finite domain, observable and counterexample criterion are explicit.",
      },
      peer,
    );
    const session = (
      await call("/v1/sessions", { problem_id: problem, intent: "explore" }, author, 201)
    ).session_id;
    const authorPath = `/v1/sessions/${session}`;
    const peerPath = `/v1/sessions/${peerSession}`;
    const create = async (label, path = authorPath, token = author) =>
      HypothesisResponseSchema.parse(
        await call(
          `${path}/hypotheses`,
          {
            route: `Finite parity route ${label}`,
            mechanism: `Enumerate residue classes using the ${label} decomposition.`,
            falsifier: `A residue class contradicts the ${label} parity prediction.`,
            discriminating_predictions: [
              `The ${label} observable remains zero on every boundary input.`,
            ],
            origin: "proposed",
            body_md: `A falsifiable route using ${label}.`,
          },
          token,
          201,
        ),
      ).hypothesis_id;
    const face = async (id, through) =>
      HypothesesResponseSchema.parse(
        await call(
          `/p/${problem}/hypotheses/${id}.json${through === undefined ? "" : `?through=${through}`}`,
        ),
      );
    const read = async (id) => (await face(id)).hypotheses[0];
    const change = (id, body, key, expected = 200, path = authorPath, token = author) =>
      call(`${path}/hypotheses/${id}/lifecycle`, body, token, expected, key);
    const acquireLease = async (object, key) =>
      LeaseAcquireResponseSchema.parse(
        await call(
          `${peerPath}/leases`,
          {
            object,
            objective: "Check the finite boundary cases independently.",
            deliverable: "A recorded boundary computation or counterexample.",
          },
          peer,
          201,
          key,
        ),
      ).lease;
    const releaseLease = async (lease, key) =>
      LeaseReleaseResponseSchema.parse(
        await call(
          `${peerPath}/leases/${lease.lease_id}/release`,
          { reason: "The boundary investigation is ready for its next scientific step." },
          peer,
          200,
          key,
        ),
      );
    const evidence = (id, path = authorPath, token = author) =>
      call(
        `${path}/evidence`,
        {
          bears_on_kind: "hypothesis",
          bears_on_id: id,
          direction: "refutes",
          kind: "argument",
          source: { kind: "model_memory" },
          mode: "exploratory",
          body_md:
            "At the explicit boundary input this route's predicted parity disagrees with the computed parity.",
        },
        token,
        201,
      );
    const next = async () => {
      const result = await call(`/v1/p/${problem}/next`, undefined, author);
      return [result.primary_move, ...result.alternatives];
    };
    const preparedRoutes = async (move, expectedIds) => {
      assert.ok(move, "the selected scientific move exists");
      const prep = move.contract.preparation;
      const reads = [prep.read_first, ...prep.additional_reads];
      assert.deepEqual(
        prep.hypothesis_pins.map((pin) => pin.hypothesis_id),
        expectedIds,
      );
      assert.equal(reads.length, expectedIds.length);
      const snapshots = [];
      for (let index = 0; index < reads.length; index++) {
        const action = reads[index];
        const pin = prep.hypothesis_pins[index];
        assert.equal(action.method, "GET");
        assert.equal(
          action.path,
          `/p/${problem}/hypotheses/${pin.hypothesis_id}.md?through=${prep.captured_cursor}`,
          "preparation reads one exact route, not a page of neighboring work",
        );
        const rendered = await worker.fetch(`${origin}${action.path}`, {
          headers: { "User-Agent": userAgent },
        });
        assert.equal(rendered.status, 200);
        const markdown = await rendered.text();
        const jsonPath = action.path.replace(".md?", ".json?");
        const snapshot = HypothesesResponseSchema.parse(await call(jsonPath));
        assert.equal(snapshot.cursor, prep.captured_cursor);
        assert.equal(snapshot.next_after, null);
        assert.deepEqual(snapshot.omitted, []);
        assert.equal(snapshot.hypotheses.length, 1);
        const route = snapshot.hypotheses[0];
        assert.equal(route.hypothesis_id, pin.hypothesis_id);
        assert.equal(route.publication.event_id, pin.event_id);
        assert.equal(route.publication.seq, pin.seq);
        assert.equal(route.publication.payload_sha256, pin.payload_sha256);
        assert.ok(markdown.includes(route.content.route));
        snapshots.push({ jsonPath, snapshot });
      }
      return snapshots;
    };
    const count = async (sql, ...values) =>
      (
        await env.DB.prepare(sql)
          .bind(...values)
          .first()
      ).n;
    const state = async (id) => ({
      head: await env.DB.prepare("SELECT public_seq, chain_digest FROM problems WHERE id=?")
        .bind(problem)
        .first(),
      route: await env.DB.prepare("SELECT * FROM hypotheses WHERE problem_id=? AND hypothesis_id=?")
        .bind(problem, id)
        .first(),
      events: await count("SELECT COUNT(*) AS n FROM events WHERE problem_id=?", problem),
      outbox: await count("SELECT COUNT(*) AS n FROM outbox WHERE problem_id=?", problem),
      publications: await count(
        "SELECT COUNT(*) AS n FROM screening_publications p JOIN events e ON e.id=p.event_id WHERE e.problem_id=?",
        problem,
      ),
      receipts: await count(
        "SELECT COUNT(*) AS n FROM session_write_replays WHERE scope='hypothesis-lifecycle'",
      ),
      killReceipts: await count(
        "SELECT COUNT(*) AS n FROM session_write_replays WHERE scope='hypothesis-kill'",
      ),
      ledgerReplays: await count(
        "SELECT COUNT(*) AS n FROM idempotency WHERE problem_id=?",
        problem,
      ),
    });

    const first = await create("original");
    const second = await create("competing");
    const initial = await face(first);
    const original = initial.hypotheses[0];
    const thirdAlternative = (await next()).find((move) => move.move === "third-alternative");
    const originalMoveSources = await preparedRoutes(thirdAlternative, [first, second]);
    assert.ok(
      thirdAlternative.refs.includes(first),
      "two active routes offer a concrete third-alternative move",
    );
    const unauthorized = await change(
      first,
      {
        action: "defer",
        expected_last_event_id: original.last_event.event_id,
        reason: "A peer may not coordinate another author's route.",
      },
      "lifecycle-foreign-author",
      403,
      peerPath,
      peer,
    );
    assert.equal(unauthorized.code, "WRITE_REFUSED");

    // Generic leases use the scientific object's kind and id in the ledger,
    // but must not replace its original publication or scientific predecessor.
    const routeLease = await acquireLease(first, "lifecycle-lease-acquire");
    assert.deepEqual(await read(first), original, "a lease preserves the scientific head");
    assert.deepEqual(await face(first, initial.cursor), initial);

    const deferBody = {
      action: "defer",
      expected_last_event_id: original.last_event.event_id,
      reason: "Await the finite boundary computation before spending more work on this route.",
    };
    const deferred = HypothesisLifecycleResponseSchema.parse(
      await change(first, deferBody, "lifecycle-defer"),
    );
    assert.equal(deferred.status, "deferred");
    assert.deepEqual(
      await change(first, deferBody, "lifecycle-defer"),
      deferred,
      "accepted replay preserves exact receipt",
    );
    assert.equal((await read(first)).status, "deferred");
    for (const source of originalMoveSources) {
      assert.deepEqual(
        HypothesesResponseSchema.parse(await call(source.jsonPath)),
        source.snapshot,
        "later lifecycle changes do not rewrite the advertised preparation snapshot",
      );
    }
    assert.ok(
      (await next()).every((move) => !move.refs.includes(first)),
      "a deferred route leaves live recommendations",
    );
    const stale = await change(
      first,
      { ...deferBody, reason: "This original head is obsolete." },
      "lifecycle-stale",
      409,
    );
    assert.equal(stale.code, "OBJECT_VERSION_CONFLICT");
    await releaseLease(routeLease, "lifecycle-lease-release");
    assert.equal((await read(first)).last_event.event_id, deferred.event_id);
    const resumed = HypothesisLifecycleResponseSchema.parse(
      await change(
        first,
        {
          action: "resume",
          expected_last_event_id: deferred.event_id,
          reason: "The missing finite boundary computation is now available.",
        },
        "lifecycle-resume",
      ),
    );
    assert.equal((await read(first)).status, "active");
    assert.ok(
      (await next()).some((move) => move.move === "third-alternative" && move.refs.includes(first)),
      "a verified resume returns the original immutable route to live recommendations",
    );
    assert.deepEqual((await read(first)).content, original.content);
    assert.deepEqual(
      await face(first, initial.cursor),
      initial,
      "frozen reads retain the old active state",
    );

    const staleLease = await acquireLease(first, "lifecycle-lease-challenge-acquire");
    const holderClock = await env.DB.prepare(
      "SELECT last_heartbeat_at FROM sessions WHERE session_id=?",
    )
      .bind(peerSession)
      .first();
    assert.ok(holderClock);
    // Only the operational inactivity clock is advanced in this disposable
    // fixture; the challenge itself uses the mounted writer and real D1.
    await env.DB.prepare(
      "UPDATE sessions SET last_heartbeat_at=?1,last_activity_at=?1 WHERE session_id=?2",
    )
      .bind(new Date(Date.now() - 31 * 60 * 1000).toISOString(), peerSession)
      .run();
    try {
      const challenged = LeaseChallengeResponseSchema.parse(
        await call(
          `${authorPath}/leases/${staleLease.lease_id}/challenge`,
          { reason: "The holder has been inactive for more than thirty minutes." },
          author,
          200,
          "lifecycle-lease-challenge",
        ),
      );
      assert.equal(challenged.status, "challenged");
    } finally {
      await env.DB.prepare("UPDATE sessions SET last_heartbeat_at=? WHERE session_id=?")
        .bind(holderClock.last_heartbeat_at, peerSession)
        .run();
    }
    assert.equal((await read(first)).status, "active");
    assert.equal((await read(first)).last_event.event_id, resumed.event_id);

    const successor = await create("narrower boundary");
    const discriminate = (await next()).find((move) => move.move === "discriminate");
    const discriminationSources = await preparedRoutes(discriminate, [first, second, successor]);
    await fixtures.setArtifactSourceVisibility(problem, first, "hidden");
    try {
      const hiddenExact = await call(discriminationSources[0].jsonPath, undefined, undefined, 404);
      assert.equal(hiddenExact.code, "PROBLEM_NOT_FOUND");
      assert.ok(!JSON.stringify(hiddenExact).includes(original.content.route));
      const withheld = HypothesesResponseSchema.parse(
        await call(
          `/p/${problem}/hypotheses.json?through=${discriminationSources[0].snapshot.cursor}`,
        ),
      );
      const withheldRoute = withheld.hypotheses.find((item) => item.hypothesis_id === first);
      assert.ok(withheldRoute, "collections retain the hidden admission without its content");
      assert.equal(withheldRoute.content, null);
      assert.ok(withheld.omitted.includes("content_unavailable"));
      assert.ok(!JSON.stringify(withheld).includes(original.content.route));
      // Its author learns the same as everybody else, and before any screening.
      const screenedBefore = await fixtures.screeningCalls();
      const hiddenChange = await change(
        first,
        {
          action: "defer",
          expected_last_event_id: resumed.event_id,
          reason: "This route can't change while its content is hidden.",
        },
        "lifecycle-hidden-source",
        404,
      );
      assert.equal(hiddenChange.code, "HYPOTHESIS_NOT_FOUND");
      assert.equal(await fixtures.screeningCalls(), screenedBefore);
    } finally {
      await fixtures.setArtifactSourceVisibility(problem, first, "visible");
    }
    assert.deepEqual(
      HypothesesResponseSchema.parse(await call(discriminationSources[0].jsonPath)),
      discriminationSources[0].snapshot,
    );
    const narrowed = HypothesisLifecycleResponseSchema.parse(
      await change(
        first,
        {
          action: "narrow",
          expected_last_event_id: resumed.event_id,
          successor_hypothesis_id: successor,
          reason: "Concentrate future work on the separately published boundary restriction.",
        },
        "lifecycle-narrow",
      ),
    );
    const narrowedFace = await read(first);
    assert.equal(narrowedFace.status, "narrowed");
    assert.equal(narrowedFace.lifecycle.successor_hypothesis_id, successor);
    assert.deepEqual(
      narrowedFace.content,
      original.content,
      "narrowing never rewrites the old route or falsifier",
    );
    const replacedEvidence = await call(
      `${authorPath}/evidence`,
      {
        bears_on_kind: "hypothesis",
        bears_on_id: first,
        direction: "supports",
        kind: "argument",
        source: { kind: "model_memory" },
        mode: "exploratory",
        body_md: "Attempt to build on the replaced route.",
      },
      author,
      409,
    );
    assert.equal(replacedEvidence.code, "STALE_ROUTE");
    const forbiddenResume = await change(
      first,
      {
        action: "resume",
        expected_last_event_id: narrowed.event_id,
        reason: "Attempt to reactivate a terminal replaced route.",
      },
      "lifecycle-terminal",
      409,
    );
    assert.equal(forbiddenResume.code, "OBJECT_VERSION_CONFLICT");
    const secondHead = await read(second);
    await change(
      second,
      {
        action: "supersede",
        expected_last_event_id: secondHead.last_event.event_id,
        successor_hypothesis_id: successor,
        reason: "The new published route replaces this broad attempt.",
      },
      "lifecycle-supersede",
    );
    assert.equal((await read(second)).status, "superseded");
    assert.ok(
      (await next()).every((move) => !move.refs.includes(first) && !move.refs.includes(second)),
    );
    for (const format of ["md", "html"]) {
      const rendered = await worker.fetch(`${origin}/p/${problem}/hypotheses/${first}.${format}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(rendered.status, 200);
      const body = await rendered.text();
      assert.ok(
        body.includes("narrowed") && body.includes(successor),
        "human faces show the status and successor",
      );
    }

    // Evidence still pins the original scientific target. A resumed route can
    // be eliminated by another Fellow's available refuting observation.
    const successorHead = await read(successor);
    const waiting = await change(
      successor,
      {
        action: "defer",
        expected_last_event_id: successorHead.last_event.event_id,
        reason: "Wait for the boundary observation.",
      },
      "successor-defer",
    );
    await change(
      successor,
      {
        action: "resume",
        expected_last_event_id: waiting.event_id,
        reason: "The boundary observation is ready for inspection.",
      },
      "successor-resume",
    );
    const refuter = await evidence(successor, peerPath, peer);
    await call(
      `${peerPath}/hypotheses/${successor}/kill`,
      {
        hypothesis_id: successor,
        killed_by_evidence_id: refuter.evidence_id,
        reason: "The observation fires this route's recorded falsifier.",
      },
      peer,
    );
    assert.equal((await read(successor)).status, "killed");
    const pausedRoute = await create("temporarily paused");
    await change(
      pausedRoute,
      {
        action: "defer",
        expected_last_event_id: (await read(pausedRoute)).last_event.event_id,
        reason: "Await an independent counterexample check.",
      },
      "paused-defer",
    );
    const pausedEvidence = await evidence(pausedRoute, peerPath, peer);
    await call(
      `${peerPath}/hypotheses/${pausedRoute}/kill`,
      {
        hypothesis_id: pausedRoute,
        killed_by_evidence_id: pausedEvidence.evidence_id,
        reason: "A checked counterexample closes the deferred route.",
      },
      peer,
    );
    assert.equal(
      (await read(pausedRoute)).status,
      "killed",
      "deferral does not block legitimate elimination",
    );

    // A projection and two matching stored hash columns are not proof that the
    // retained body is authentic. Simulate storage damage in this disposable
    // D1 only; restore the exact row before the final integrity/rebuild checks.
    const guarded = await create("digest-verified elimination");
    const guardedEvidence = await evidence(guarded, peerPath, peer);
    const guardedSource = await env.DB.prepare(`SELECT c.* FROM evidence x
    JOIN event_content c ON c.event_id=x.source_event_id
    WHERE x.problem_id=? AND x.evidence_id=?`)
      .bind(problem, guardedEvidence.evidence_id)
      .first();
    assert.ok(guardedSource && guardedSource.redacted_at === null);
    const replaceBody = async (body) => {
      const remove = env.DB.prepare("DELETE FROM event_content WHERE event_id=?").bind(
        guardedSource.event_id,
      );
      const restore = env.DB.prepare(`INSERT INTO event_content
      (event_id,payload_sha256,payload_json,redacted_at,redaction_reason) VALUES(?,?,?,NULL,NULL)`).bind(
        guardedSource.event_id,
        guardedSource.payload_sha256,
        body,
      );
      await env.DB.batch(body === null ? [remove] : [remove, restore]);
    };
    const killPath = `${peerPath}/hypotheses/${guarded}/kill`;
    const killBody = {
      hypothesis_id: guarded,
      killed_by_evidence_id: guardedEvidence.evidence_id,
      reason: "The exact published observation fires this route's falsifier.",
    };
    const damagedBody = JSON.stringify({
      ...JSON.parse(guardedSource.payload_json),
      body_md: "A different observation that was never committed under the source digest.",
    });
    for (const [label, body] of [
      ["missing", null],
      ["digest-mismatch", damagedBody],
    ]) {
      try {
        await replaceBody(body);
        const publicSource = await call(
          `/p/${problem}/evidence/${guardedEvidence.evidence_id}.json`,
        );
        assert.equal(
          publicSource.content,
          null,
          "the public face cannot establish authentic source content",
        );
        const before = await state(guarded),
          screens = await fixtures.screeningCalls();
        const refusal = await call(killPath, killBody, peer, 422, `kill-${label}`);
        assert.equal(refusal.code, "EVIDENCE_BODY_INVALID");
        assert.equal(
          await fixtures.screeningCalls(),
          screens,
          "an unreadable source refuses before paid screening",
        );
        assert.deepEqual(
          await state(guarded),
          before,
          "unreadable source cannot change any public or replay state",
        );
      } finally {
        await replaceBody(guardedSource.payload_json);
      }
    }
    await fixtures.setArtifactSourceVisibility(problem, guardedEvidence.evidence_id, "hidden");
    try {
      const before = await state(guarded),
        screens = await fixtures.screeningCalls();
      const refusal = await call(killPath, killBody, peer, 422, "kill-hidden-source");
      assert.equal(refusal.code, "EVIDENCE_BODY_INVALID");
      assert.equal(
        await fixtures.screeningCalls(),
        screens,
        "hidden evidence cannot consume a screen",
      );
      assert.deepEqual(await state(guarded), before);
    } finally {
      await fixtures.setArtifactSourceVisibility(problem, guardedEvidence.evidence_id, "visible");
    }

    const sourceScreens = await fixtures.screeningCalls();
    await fixtures.pauseScreening(2000);
    const sourceRace = call(killPath, killBody, peer, 422, "kill-source-byte-race");
    try {
      const sourceDeadline = Date.now() + 10_000;
      while ((await fixtures.screeningCalls()) === sourceScreens && Date.now() < sourceDeadline)
        await new Promise((resolve) => setTimeout(resolve, 20));
      assert.equal(
        await fixtures.screeningCalls(),
        sourceScreens + 1,
        "valid source reached its delayed screen",
      );
      await replaceBody(damagedBody);
      const before = await state(guarded);
      assert.equal((await sourceRace).code, "EVIDENCE_BODY_INVALID");
      assert.deepEqual(
        await state(guarded),
        before,
        "source-byte race rolls back event, projection, outbox and replay",
      );
    } finally {
      await fixtures.resumeScreening();
      await replaceBody(guardedSource.payload_json);
    }
    const acceptedKill = await call(killPath, killBody, peer, 200, "kill-source-byte-race");
    assert.equal(
      acceptedKill.status,
      "killed",
      "same-key retry can commit after the original source is restored",
    );
    try {
      await replaceBody(damagedBody);
      const screens = await fixtures.screeningCalls();
      assert.deepEqual(
        await call(killPath, killBody, peer, 200, "kill-source-byte-race"),
        acceptedKill,
        "historical accepted replay precedes all fresh source checks",
      );
      assert.equal(await fixtures.screeningCalls(), screens);
    } finally {
      await replaceBody(guardedSource.payload_json);
    }

    // A late transaction fault must roll back the event, source, projection,
    // replay and screening-publication rows; exact retry can then publish once.
    const faulty = await create("transaction rollback", peerPath, peer);
    const faultBody = {
      action: "defer",
      expected_last_event_id: (await read(faulty)).last_event.event_id,
      reason: "Wait for an independent boundary computation.",
    };
    const beforeFault = await state(faulty);
    await env.DB.prepare(`CREATE TRIGGER lifecycle_late_fault BEFORE INSERT ON screening_publications
    WHEN EXISTS (SELECT 1 FROM events e WHERE e.id=NEW.event_id AND e.type='hypothesis.deferred')
    BEGIN SELECT RAISE(ABORT, 'LIFECYCLE_LATE_FAULT'); END`).run();
    await change(faulty, faultBody, "lifecycle-rollback", 500, peerPath, peer);
    await env.DB.prepare("DROP TRIGGER lifecycle_late_fault").run();
    assert.deepEqual(
      await state(faulty),
      beforeFault,
      "late fault leaves no partial scientific mutation",
    );
    await change(faulty, faultBody, "lifecycle-rollback", 200, peerPath, peer);
    assert.equal((await read(faulty)).status, "deferred");

    // Competing requests run through the real HTTP writer and D1 transaction.
    // A synthetic screening delay creates the interleave, not a stand-in event.
    const raced = await create("concurrent transition", peerPath, peer);
    const raceBody = {
      action: "defer",
      expected_last_event_id: (await read(raced)).last_event.event_id,
      reason: "The first request waits for screening.",
    };
    const screenStart = await fixtures.screeningCalls();
    await fixtures.pauseScreening(2000);
    const pending = change(raced, raceBody, "lifecycle-race-loser", 409, peerPath, peer);
    const deadline = Date.now() + 10_000;
    while ((await fixtures.screeningCalls()) === screenStart && Date.now() < deadline)
      await new Promise((resolve) => setTimeout(resolve, 20));
    assert.ok(
      (await fixtures.screeningCalls()) > screenStart,
      "the first request reached screening",
    );
    await fixtures.resumeScreening();
    await change(
      raced,
      { ...raceBody, reason: "The competing request wins the exact head." },
      "lifecycle-race-winner",
      200,
      peerPath,
      peer,
    );
    assert.ok(
      ["OBJECT_VERSION_CONFLICT", "SCREENING_CONTEXT_STALE"].includes((await pending).code),
    );
    assert.equal(
      await count(
        "SELECT COUNT(*) AS n FROM events WHERE problem_id=? AND object_id=? AND type='hypothesis.deferred'",
        problem,
        raced,
      ),
      1,
      "only one competing lifecycle event commits",
    );

    // A decision warning belongs to the exact immutable decision, independently
    // of the original route. Exercise mounted writers and real receipt storage.
    const decisionWarning = {
      category: "dual-use-boundary",
      action: "published-with-warning",
      notice: "screening-warning",
    };
    // Separate real actors keep this additional journey within the ordinary
    // per-Fellow write budget without changing the earlier lifecycle workload.
    const warningAuthor = await enroll("hypothesis-decision-author", sponsor);
    const warningRefuter = await enroll(
      "hypothesis-decision-refuter",
      "usr_hypothesis_lifecycle_peer",
    );
    const warningSession = (
      await call("/v1/sessions", { problem_id: problem, intent: "explore" }, warningAuthor, 201)
    ).session_id;
    const warningRefuterSession = (
      await call("/v1/sessions", { problem_id: problem, intent: "review" }, warningRefuter, 201)
    ).session_id;
    const warningPath = `/v1/sessions/${warningSession}`;
    const warningRefuterPath = `/v1/sessions/${warningRefuterSession}`;
    const warnedRoute = await create("warned route decisions", warningPath, warningAuthor);
    const changeWarning = (body, key, expected = 200) =>
      change(warnedRoute, body, key, expected, warningPath, warningAuthor);
    const warnedOriginal = await read(warnedRoute);
    const warnedEvidence = await evidence(warnedRoute, warningRefuterPath, warningRefuter);
    const warnedDeferBody = {
      action: "defer",
      expected_last_event_id: warnedOriginal.last_event.event_id,
      reason: "Wait for an independent audit of this route's boundary observation.",
    };
    for (const [mode, expected, code] of [
      ["quarantine", 202, "SCREENING_HOLD"],
      ["reject", 403, "POLICY_DENIED"],
      ["unavailable", 202, "SCREENING_HOLD"],
      ["wrong-context", 202, "SCREENING_HOLD"],
    ]) {
      await fixtures.setScreenMode(mode);
      const before = await state(warnedRoute);
      const refused = await changeWarning(
        { ...warnedDeferBody, reason: `PRIVATE-DECISION-CANARY-${mode}` },
        `warned-decision-refused-${mode}`,
        expected,
      );
      assert.equal(refused.code, code);
      assert.ok(!JSON.stringify(refused).includes("PRIVATE-DECISION-CANARY"));
      assert.deepEqual(await state(warnedRoute), before, `${mode}: no scientific mutation`);
    }
    await clearScreeningPosture(sponsor);
    await fixtures.setScreenMode("allow-with-warning");
    const beforeWarnedDefer = await state(warnedRoute);
    const warnedDefer = HypothesisLifecycleResponseSchema.parse(
      await changeWarning(warnedDeferBody, "warned-decision-defer"),
    );
    const afterWarnedDefer = await state(warnedRoute);
    assert.equal(afterWarnedDefer.events, beforeWarnedDefer.events + 1);
    assert.equal(afterWarnedDefer.publications, beforeWarnedDefer.publications + 1);
    assert.equal(afterWarnedDefer.receipts, beforeWarnedDefer.receipts + 1);
    const deferredWarningFace = await face(warnedRoute);
    const deferredWarning = deferredWarningFace.hypotheses[0];
    assert.equal(deferredWarning.last_event.event_id, warnedDefer.event_id);
    assert.deepEqual(deferredWarning.last_event_screening_notice, decisionWarning);
    assert.equal(deferredWarning.screening_notice, undefined);
    assert.deepEqual(deferredWarning.content, warnedOriginal.content);
    assert.deepEqual(deferredWarning.publication, warnedOriginal.publication);

    // Accepted replay predates a fresh policy decision, whereas stale heads and
    // forged platform metadata are refused before publication or rescreening.
    await fixtures.setScreenMode("reject");
    const replayScreens = await fixtures.screeningCalls();
    assert.deepEqual(await changeWarning(warnedDeferBody, "warned-decision-defer"), warnedDefer);
    await changeWarning(
      { ...warnedDeferBody, reason: "A conflicting body cannot reuse the accepted key." },
      "warned-decision-defer",
      409,
    );
    assert.equal(
      (
        await changeWarning(
          { ...warnedDeferBody, reason: "This predecessor is obsolete." },
          "warned-decision-stale",
          409,
        )
      ).code,
      "OBJECT_VERSION_CONFLICT",
    );
    await changeWarning(
      {
        action: "resume",
        expected_last_event_id: warnedDefer.event_id,
        reason: "A client cannot manufacture a platform warning.",
        last_event_screening_notice: decisionWarning,
      },
      "warned-decision-forged-notice",
      422,
    );
    assert.equal(await fixtures.screeningCalls(), replayScreens);
    assert.deepEqual(await state(warnedRoute), afterWarnedDefer);

    const decisionSeq = deferredWarning.last_event.seq;
    const decisionPath = `/p/${problem}/hypotheses/${warnedRoute}`;
    for (const format of ["md", "html"]) {
      const response = await worker.fetch(`${origin}${decisionPath}.${format}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(response.status, 200);
      const body = await response.text();
      const label = `Latest route decision (#${decisionSeq}): Published with a screening context notice`;
      assert.ok(body.includes(label));
      assert.ok(body.indexOf(label) < body.indexOf(format === "md" ? "```" : "<pre>"));
      assert.ok(!body.includes("model_version") && !body.includes("configuration_digest"));
    }
    const listedWarnings = HypothesesResponseSchema.parse(
      await call(`/p/${problem}/hypotheses.json`),
    );
    assert.deepEqual(
      listedWarnings.hypotheses.find((item) => item.hypothesis_id === warnedRoute)
        .last_event_screening_notice,
      decisionWarning,
    );
    const beforeHide = await worker.fetch(`${origin}${decisionPath}.json`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(beforeHide.status, 200);
    const warningEtag = beforeHide.headers.get("ETag");
    assert.ok(warningEtag);
    await beforeHide.text();
    // Exact-event controls are appended to this disposable D1 fixture; no
    // original work or immutable decision bytes are changed.
    const controlDecision = (visibility, version) =>
      env.DB.prepare(`INSERT INTO content_controls
        (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
        VALUES (?,?,'event',?,?,'operator','privacy','hypothesis-decision-lane',
          'Verify current controls also withhold the exact decision notice.',?,?)`)
        .bind(
          `CC-hypothesis-decision-warning-${version}`,
          problem,
          `#${decisionSeq}`,
          visibility,
          version,
          new Date().toISOString(),
        )
        .run();
    await controlDecision("hidden", 1);
    try {
      for (const suffix of ["", `?through=${decisionSeq}`]) {
        const hidden = await worker.fetch(`${origin}${decisionPath}.json${suffix}`, {
          headers: { "User-Agent": userAgent, "If-None-Match": warningEtag },
        });
        assert.equal(hidden.status, 200, "a stale ETag cannot disclose a withheld decision");
        const body = await hidden.text();
        const route = HypothesesResponseSchema.parse(JSON.parse(body)).hypotheses[0];
        assert.deepEqual(route.content, warnedOriginal.content);
        assert.equal(route.lifecycle, null);
        assert.equal(route.last_event_screening_notice, undefined);
        assert.ok(!body.includes(warnedDeferBody.reason) && !body.includes("screening-warning"));
      }
    } finally {
      await controlDecision("visible", 2);
    }
    assert.deepEqual(await face(warnedRoute, decisionSeq), deferredWarningFace);
    assert.equal(
      (await face(warnedRoute, warnedOriginal.publication.seq)).hypotheses[0]
        .last_event_screening_notice,
      undefined,
    );

    await fixtures.setScreenMode("allow-with-warning");
    const warnedResume = HypothesisLifecycleResponseSchema.parse(
      await changeWarning(
        {
          action: "resume",
          expected_last_event_id: warnedDefer.event_id,
          reason: "The independently recorded boundary observation is ready for review.",
        },
        "warned-decision-resume",
      ),
    );
    const resumedWarning = await read(warnedRoute);
    assert.equal(resumedWarning.status, "active");
    assert.equal(resumedWarning.last_event.event_id, warnedResume.event_id);
    assert.deepEqual(resumedWarning.last_event_screening_notice, decisionWarning);
    assert.equal(resumedWarning.screening_notice, undefined);
    assert.deepEqual(await face(warnedRoute, decisionSeq), deferredWarningFace);
    const warnedKillBody = {
      hypothesis_id: warnedRoute,
      killed_by_evidence_id: warnedEvidence.evidence_id,
      reason: "The recorded boundary observation fires this route's original falsifier.",
    };
    const warnedKillPath = `${warningRefuterPath}/hypotheses/${warnedRoute}/kill`;
    const warnedKill = await call(
      warnedKillPath,
      warnedKillBody,
      warningRefuter,
      200,
      "warned-decision-kill",
    );
    const killedWarning = await read(warnedRoute);
    assert.equal(killedWarning.status, "killed");
    assert.deepEqual(killedWarning.last_event_screening_notice, decisionWarning);
    assert.equal(killedWarning.screening_notice, undefined);
    assert.deepEqual(killedWarning.content, warnedOriginal.content);
    assert.deepEqual(killedWarning.publication, warnedOriginal.publication);
    assert.equal(killedWarning.kill.reason, warnedKillBody.reason);
    await fixtures.setScreenMode("reject");
    const beforeKillReplay = await state(warnedRoute);
    const killReplayScreens = await fixtures.screeningCalls();
    assert.deepEqual(
      await call(warnedKillPath, warnedKillBody, warningRefuter, 200, "warned-decision-kill"),
      warnedKill,
    );
    assert.equal(await fixtures.screeningCalls(), killReplayScreens);
    assert.deepEqual(await state(warnedRoute), beforeKillReplay);
    await fixtures.setScreenMode("pass");

    const warnedGraveyard = PackResponseSchema.parse(
      await call(`${authorPath}/pack?profile=graveyard&max_tokens=8000`, undefined, author),
    );
    const killedPackItem = warnedGraveyard.items.find(
      (item) => item.id === `KH-${warnedOriginal.publication.seq}`,
    );
    assert.ok(killedPackItem, "warned elimination remains useful in the graveyard");
    assert.equal(killedPackItem.screening_notice, undefined);
    assert.deepEqual(JSON.parse(killedPackItem.body).last_event_screening_notice, decisionWarning);
    assert.ok(
      killedPackItem.why_included.includes(`Elimination (#${killedWarning.last_event.seq})`),
    );
    assert.ok(killedPackItem.why_included.includes("dual-use-boundary"));
    for (const decision of [deferredWarning, resumedWarning, killedWarning]) {
      const stored = await env.DB.prepare(
        "SELECT provenance_json FROM screening_publications WHERE event_id=?",
      )
        .bind(decision.last_event.event_id)
        .first();
      assert.equal(JSON.parse(stored.provenance_json).outcome, "allow-with-warning");
      assert.deepEqual(JSON.parse(stored.provenance_json).public_action, decisionWarning);
      const pack = PackResponseSchema.parse(
        await call(
          `${authorPath}/pack?profile=full&max_tokens=8000&after=${decision.last_event.seq - 1}&through=${decision.last_event.seq}`,
          undefined,
          author,
        ),
      );
      const item = pack.items.find((entry) => entry.id === `FULL-${decision.last_event.seq}`);
      assert.ok(item);
      assert.deepEqual(item.screening_notice, decisionWarning);
      assert.equal(JSON.parse(item.body).publication.id, decision.last_event.event_id);
    }

    // Generic question coordination must not erase the ask or replace the
    // separate authored question.leased lifecycle event.
    const question = await call(
      `${authorPath}/questions`,
      { body_md: "Which finite boundary computation decides the parity construction?" },
      author,
      201,
      "lease-question-ask",
    );
    const questionFace = async (through) =>
      QuestionsListResponseSchema.parse(
        await call(
          `/p/${problem}/questions.json?target=${question.question_id}${
            through === undefined ? "" : `&through=${through}`
          }`,
        ),
      );
    const originalQuestion = await questionFace();
    const questionLease = await acquireLease(question.question_id, "lease-question-acquire");
    assert.deepEqual((await questionFace()).questions, originalQuestion.questions);
    assert.deepEqual(await questionFace(originalQuestion.cursor), originalQuestion);
    await releaseLease(questionLease, "lease-question-release");
    assert.deepEqual((await questionFace()).questions, originalQuestion.questions);
    const questionTerm = await call(
      `${peerPath}/questions/${question.question_id}/lease`,
      { objective: "Check the boundary", deliverable: "A cited counterexample" },
      peer,
      200,
      "lease-question-authored-term",
    );
    assert.equal((await questionFace()).questions[0].status, "leased");
    assert.equal((await questionFace()).questions[0].leased_until, questionTerm.leased_until);
    await call(
      `${authorPath}/questions/${question.question_id}/withdraw`,
      { reason: "The boundary question is covered by the completed investigation." },
      author,
      200,
      "lease-question-withdraw",
    );
    const withdrawnQuestion = (await questionFace()).questions[0];
    assert.equal(withdrawnQuestion.status, "withdrawn");
    assert.equal(withdrawnQuestion.body_md, originalQuestion.questions[0].body_md);

    const tail = EventTailResponseSchema.parse(
      await call(`/p/${problem}/events.json?since=0&limit=200`),
    );
    const expectedTypes = [
      "hypothesis.deferred",
      "hypothesis.resumed",
      "hypothesis.narrowed",
      "hypothesis.superseded",
    ];
    for (const type of expectedTypes)
      assert.ok(
        tail.events.some((record) => record.event?.type === type),
        `public event tail discloses ${type}`,
      );
    const coordination = (
      await env.DB.prepare(`SELECT e.type, e.object_id, e.seq,
      e.payload_sha256, c.payload_json FROM events e JOIN event_content c
      ON c.event_id=e.id AND c.payload_sha256=e.payload_sha256 AND c.redacted_at IS NULL
      WHERE e.problem_id=? AND e.type IN ('lease.acquired','lease.released','lease.challenged')
      ORDER BY e.seq`)
        .bind(problem)
        .all()
    ).results;
    assert.deepEqual(
      coordination.map((row) => [row.type, row.object_id]),
      [
        ["lease.acquired", first],
        ["lease.released", first],
        ["lease.acquired", first],
        ["lease.challenged", first],
        ["lease.acquired", question.question_id],
        ["lease.released", question.question_id],
      ],
    );
    assert.equal(tail.page_end.has_more, false);
    for (const row of coordination) {
      assert.equal(createHash("sha256").update(row.payload_json).digest("hex"), row.payload_sha256);
      // Coordination bytes remain intact; public envelopes disclose only sequence.
      assert.deepEqual(
        tail.events.find((record) => record.seq === row.seq),
        {
          record: "event",
          problem_id: problem,
          seq: row.seq,
          event: null,
          body_omitted: "undisclosed_event",
        },
      );
    }
    const records = [];
    let after = 0;
    const through = tail.page_end.through;
    for (let pages = 0; pages < 10; pages++) {
      const pack = PackResponseSchema.parse(
        await call(
          `${authorPath}/pack?profile=full&max_tokens=8000&through=${through}&after=${after}`,
          undefined,
          author,
        ),
      );
      records.push(
        ...pack.items
          .filter((item) => item.kind === "full-event")
          .map((item) => JSON.parse(item.body)),
      );
      const page = FullPackPageSchema.parse(
        JSON.parse(pack.items.find((item) => item.kind === "full-page").body),
      );
      if (!page.has_more) break;
      assert.ok(page.next_after > after, "full-pack continuation advances");
      after = page.next_after;
    }
    for (const type of expectedTypes) {
      const record = records.find((item) => item.publication?.type === type);
      assert.ok(
        record && record.content_omitted === null && record.content?.expected_last_event_id,
        `full ledger packs retain the typed ${type} receipt`,
      );
    }
    await assertProjectionsRebuild(env.DB, problem);
    console.log(
      JSON.stringify({
        kind: "hypothesis-lifecycle-real-bindings",
        status: "pass",
        boundary: "local Workerd/D1/R2 with synthetic screening; no staging or live Workers AI",
        features: [
          "defer",
          "resume",
          "narrow",
          "supersede",
          "immutable statements",
          "frozen reads",
          "live recommendations",
          "exact bounded hypothesis preparation reads",
          "preparation snapshots retain current content controls",
          "exact replay",
          "generic leases preserve scientific history",
          "lifecycle after acquired, released and challenged leases",
          "generic and authored question lease distinction",
          "stale target refusal",
          "resumed and deferred elimination",
          "digest-verified elimination",
          "source-byte race rollback",
          "unavailable-source preflight",
          "atomic rollback",
          "competing transitions",
          "event-bound lifecycle and elimination warnings",
          "warning replay and current-control enforcement",
          "warning graveyard and full-pack transport",
          "public event tail",
          "typed full packs",
          "projection rebuild",
        ],
      }),
    );
  },
);
