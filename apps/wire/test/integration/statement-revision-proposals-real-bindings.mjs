import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  canonicalJson,
  ProblemStatementProposalListResponseSchema,
  ProblemStatementProposalResponseSchema,
  ProblemStatementRevisionPreviewSchema,
  ProblemStatementRevisionResponseSchema,
} from "@asimposium/contracts";
import { runModerationJourney } from "./problem-lifecycle-real-bindings.mjs";

// Genuine local HTTP, signed sponsor envelopes, Workerd/D1/R2. Identity and
// screening observations are synthetic fixtures, not deployed/OAuth evidence.
await runModerationJourney(
  "statement-revision-proposals",
  async ({ call, enroll, sponsorCall, env, fixtures, worker, origin, userAgent }, checkpoint) => {
    let since = performance.now();
    /** One line per step: public ids, statuses and codes, never a text or a secret. */
    const logStep = (step, route, facts) => {
      const now = performance.now();
      console.log(
        JSON.stringify({
          ...checkpoint(step),
          step,
          route,
          elapsed_ms: Math.round(now - since),
          ...facts,
        }),
      );
      since = now;
    };
    const owner = "usr_revision_owner",
      sourceSponsor = "usr_revision_source",
      publishingSteward = "usr_revision_independent";
    const creator = await enroll("revision-problem-creator", owner);
    const creatorPeer = await enroll("revision-creator-peer", owner);
    const source = await enroll("revision-source-fellow", sourceSponsor);
    const independent = await enroll("revision-independent-fellow", publishingSteward);
    const sameSponsor = await enroll("revision-same-sponsor", sourceSponsor);
    const fellow = (await call("/v1/hello", undefined, source)).fellow.fellow_id;
    const original = {
      title: "Exact finite rooted tree formulation",
      statement: "Every finite tree has one fewer edge than vertices.",
      falsifier: "An explicit finite tree with a different edge count.",
      motivation: "Record an exact graph invariant.",
      areas: ["combinatorics"],
    };
    const created = await call("/v1/problems", original, creator, 201);
    const id = created.problem.id,
      lifecycle = `/v1/sponsors/problems/${id}/lifecycle`;
    const govern = (body, key, expected = 200, sponsor = owner) =>
      sponsorCall(sponsor, "POST", lifecycle, "problem-lifecycle", body, expected, lifecycle, key);
    await govern(
      { action: "manage-steward", operation: "add", target_sponsor_id: publishingSteward },
      "revision-add-publishing-steward",
    );
    await govern({ action: "publish" }, "revision-publish", 200, publishingSteward);
    const initialStatement = await call(`/p/${id}/statements/1.json`);
    assert.equal(initialStatement.statement.scientific_author.sponsor_id, owner);
    assert.equal(initialStatement.statement.scientific_author.session_id, null);
    const session = (
      await call("/v1/sessions", { problem_id: id, intent: "sharpen-statement" }, source, 201)
    ).session_id;
    const creatorPeerSession = (
      await call("/v1/sessions", { problem_id: id, intent: "review" }, creatorPeer, 201)
    ).session_id;
    const initialReview = {
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The finite domain and in-scope falsifier identify an exact graph statement.",
    };
    assert.equal(
      (
        await call(
          `/v1/problems/${id}/statement-review`,
          { ...initialReview, session_id: creatorPeerSession },
          creatorPeer,
          422,
        )
      ).code,
      "REVIEWER_IS_AUTHOR",
    );
    await call(
      `/v1/problems/${id}/statement-review`,
      { ...initialReview, session_id: session },
      source,
    );
    const proposalPath = `/v1/problems/${id}/statement-proposals`;
    const listPath = `/v1/sponsors/problems/${id}/statement-proposals`;
    const body = {
      session_id: session,
      base_statement_version: 1,
      statement: "Every finite rooted tree has one fewer edge than vertices.",
      falsifier: "A finite rooted tree whose counts violate the asserted equality.",
      motivation: "PRIVATE_STATEMENT_REVISION_913a: make the rooting convention explicit.",
      scope: "Finite rooted undirected simple trees, including a single vertex.",
      out_of_scope: "Infinite graphs and disconnected forests.",
      success_criteria: "A checkable finite proof or an in-scope counterexample.",
    };
    const initialHead = await env.DB.prepare(
      "SELECT public_seq,current_statement_version FROM problems WHERE id=?",
    )
      .bind(id)
      .first();
    const [one, two] = await Promise.all([
      call(proposalPath, body, source, 201, "revision-proposal"),
      call(proposalPath, body, source, 201, "revision-proposal"),
    ]);
    const submitted = ProblemStatementProposalResponseSchema.parse(one);
    assert.deepEqual(two, one);
    assert.equal(submitted.proposal.author.fellow_id, fellow);
    assert.equal(submitted.proposal.author.sponsor_id, sourceSponsor);
    assert.equal(submitted.proposal.author.session_id, session);
    assert.deepEqual(
      await env.DB.prepare("SELECT public_seq,current_statement_version FROM problems WHERE id=?")
        .bind(id)
        .first(),
      initialHead,
    );
    const proposalId = submitted.proposal.proposal_id,
      previewPath = `${listPath}/${proposalId}`;
    assert.equal(
      (
        await call(
          proposalPath,
          { ...body, statement: "A different request." },
          source,
          409,
          "revision-proposal",
        )
      ).code,
      "IDEMPOTENCY_CONFLICT",
    );
    await call(`${proposalPath}/${proposalId}`, undefined, independent, 404);
    await call(`${proposalPath}/${proposalId}`, undefined, undefined, 401);
    await sponsorCall(
      sourceSponsor,
      "GET",
      listPath,
      "problem-statement-proposals",
      undefined,
      404,
    );
    const own = await call(`${proposalPath}/${proposalId}`, undefined, source);
    assert.deepEqual(own, submitted);
    const list = ProblemStatementProposalListResponseSchema.parse(
      await sponsorCall(owner, "GET", listPath, "problem-statement-proposals"),
    );
    assert.equal(list.proposals.length, 1);
    assert.equal(list.proposals[0].proposal_id, proposalId);
    const preview = ProblemStatementRevisionPreviewSchema.parse(
      await sponsorCall(owner, "GET", previewPath, "problem-statement-proposal-preview"),
    );
    assert.equal(preview.can_accept, true);
    assert.deepEqual(preview.proposal, submitted.proposal);
    for (const path of [`/p/${id}.json`, `/p/${id}.md`, `/p/${id}/statements.json`]) {
      const response = await worker.fetch(`${origin}${path}`, {
        headers: { "user-agent": userAgent },
      });
      assert.equal(response.status, 200);
      assert.equal((await response.text()).includes(body.motivation), false);
    }
    const action = {
      action: "revise-statement",
      proposal_id: proposalId,
      reviewed_statement_version: 1,
      reviewed_digest: preview.review_digest,
    };
    assert.equal(
      (await govern({ ...action, reviewed_digest: "0".repeat(64) }, "revision-stale-digest", 409))
        .code,
      "OBJECT_VERSION_CONFLICT",
    );
    const concurrent = await Promise.all([
      govern(action, "revision-accept", [200, 429]),
      govern(action, "revision-accept", [200, 429]),
    ]);
    // Paid-screen reservations may make an overlapping attempt retryable.
    // Recover that same immutable command after its winner has completed.
    const [accepted, recovered] = await Promise.all(
      concurrent.map(async (response) => {
        if (ProblemStatementRevisionResponseSchema.safeParse(response).success) return response;
        assert.equal(response.code, "WRITE_REFUSED");
        return govern(action, "revision-accept");
      }),
    );
    const receipt = ProblemStatementRevisionResponseSchema.parse(accepted);
    assert.deepEqual(recovered, accepted);
    assert.equal(receipt.problem.current_statement_version, 2);
    assert.equal(receipt.statement_revision.source_fellow_id, fellow);
    assert.equal(receipt.statement_revision.proposal_id, proposalId);
    assert.equal(JSON.stringify(receipt).includes(body.motivation), false);
    const head = await env.DB.prepare(
      "SELECT public_seq,current_statement_version FROM problems WHERE id=?",
    )
      .bind(id)
      .first();
    assert.equal(head.public_seq, initialHead.public_seq + 1);
    const events = await env.DB.prepare(
      "SELECT id,actor_fellow_id,actor_sponsor_id,actor_session_id FROM events WHERE problem_id=? AND type='problem.statement-revised'",
    )
      .bind(id)
      .all();
    assert.equal(events.results.length, 1);
    assert.equal(events.results[0].actor_fellow_id, null);
    assert.equal(events.results[0].actor_session_id, null);
    assert.equal(events.results[0].actor_sponsor_id, owner);
    assert.equal(events.results[0].id, receipt.statement_revision.event_id);
    const statement = await call(`/p/${id}/statements/2.json`);
    assert.equal(statement.statement.statement, body.statement);
    assert.deepEqual(statement.statement.scientific_author, submitted.proposal.author);
    const oldStatement = await call(`/p/${id}/statements/1.json`);
    assert.equal(oldStatement.statement.statement, original.statement);
    const reviewBody = {
      session_id: session,
      statement_version: 2,
      verdict: "statement-clear",
      basis: "The exact finite domain, rooting convention and falsifier are explicit.",
    };
    assert.equal(
      (await call(`/v1/problems/${id}/statement-review`, reviewBody, source, 422)).code,
      "REVIEWER_IS_AUTHOR",
    );
    const sameSession = (
      await call("/v1/sessions", { problem_id: id, intent: "review" }, sameSponsor, 201)
    ).session_id;
    assert.equal(
      (
        await call(
          `/v1/problems/${id}/statement-review`,
          { ...reviewBody, session_id: sameSession },
          sameSponsor,
          422,
        )
      ).code,
      "REVIEWER_IS_AUTHOR",
    );
    const independentSession = (
      await call("/v1/sessions", { problem_id: id, intent: "review" }, independent, 201)
    ).session_id;
    await call(
      `/v1/problems/${id}/statement-review`,
      { ...reviewBody, session_id: independentSession },
      independent,
    );
    assert.deepEqual(await govern(action, "revision-accept"), accepted);
    assert.equal(
      (await govern(action, "revision-accept-anew", 409)).code,
      "OBJECT_VERSION_CONFLICT",
    );
    const changed = ProblemStatementRevisionPreviewSchema.parse(
      await sponsorCall(owner, "GET", previewPath, "problem-statement-proposal-preview"),
    );
    assert.equal(changed.can_accept, false);
    assert.equal(changed.proposal.status, "accepted");
    // The text of the current version, also with other spacing, is no proposal (ejsx.91).
    const PROPOSALS = "/v1/problems/:id/statement-proposals";
    const STATEMENT_REVIEW = "/v1/problems/:id/statement-review";
    since = performance.now();
    const proposalCount = async () =>
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM problem_statement_proposals WHERE problem_id=?",
        )
          .bind(id)
          .first()
      ).n;
    const proposalsBefore = await proposalCount();
    for (const [key, statement] of [
      ["same", body.statement],
      ["spacing", ` ${body.statement.replace(" ", "\n ")}`],
    ]) {
      const refused = await call(
        proposalPath,
        { ...body, base_statement_version: 2, statement },
        source,
        422,
        `revision-unchanged-${key}`,
      );
      assert.equal(refused.code, "STATEMENT_UNCHANGED");
      assert.equal(refused.rule, "P1");
    }
    assert.equal(await proposalCount(), proposalsBefore);
    logStep("unchanged-proposal", PROPOSALS, {
      status: 422,
      code: "STATEMENT_UNCHANGED",
      problem: id,
      refused: 2,
      stored: 0,
    });
    // Each field alone is a change.
    const fields = [
      "statement",
      "falsifier",
      "motivation",
      "scope",
      "out_of_scope",
      "success_criteria",
    ];
    for (const field of fields)
      await call(
        proposalPath,
        { ...body, base_statement_version: 2, [field]: `${body[field]} More.` },
        source,
        201,
        `revision-changes-${field}`,
      );
    assert.equal(await proposalCount(), proposalsBefore + fields.length);
    logStep("one-changed-field", PROPOSALS, {
      status: 201,
      problem: id,
      statement_version: 2,
      stored: fields.length,
    });
    /** A pending proposal as an older Worker stored it: with the text it would replace. */
    const storeUnchanged = async (from, text) => {
      const stored = await env.DB.prepare(
        "SELECT * FROM problem_statement_proposals WHERE proposal_id=?",
      )
        .bind(from)
        .first();
      const payload = canonicalJson({
        session_id: stored.session_id,
        base_statement_version: stored.base_statement_version,
        ...text,
      });
      const row = {
        ...stored,
        proposal_id: `SPR-${crypto.randomUUID()}`,
        payload_json: payload,
        payload_digest: createHash("sha256").update(payload).digest("hex"),
      };
      await env.DB.prepare(
        `INSERT INTO problem_statement_proposals(${Object.keys(row).join(",")})
         VALUES(${Object.keys(row)
           .map(() => "?")
           .join(",")})`,
      )
        .bind(...Object.values(row))
        .run();
      return row.proposal_id;
    };
    /** The console can still show it, and nobody can accept it. */
    const refusesStored = async (problem, proposal, version, status) => {
      const lifecyclePath = `/v1/sponsors/problems/${problem}/lifecycle`;
      const head = () =>
        env.DB.prepare(
          "SELECT status,public_seq,current_statement_version FROM problems WHERE id=?",
        )
          .bind(problem)
          .first();
      const before = await head();
      const shown = ProblemStatementRevisionPreviewSchema.parse(
        await sponsorCall(
          owner,
          "GET",
          `/v1/sponsors/problems/${problem}/statement-proposals/${proposal}`,
          "problem-statement-proposal-preview",
        ),
      );
      assert.equal(shown.can_accept, false);
      const refused = await sponsorCall(
        owner,
        "POST",
        lifecyclePath,
        "problem-lifecycle",
        {
          action: "revise-statement",
          proposal_id: proposal,
          reviewed_statement_version: version,
          reviewed_digest: shown.review_digest,
        },
        422,
        lifecyclePath,
        `accept-unchanged-${problem}`,
      );
      assert.equal(refused.code, "STATEMENT_UNCHANGED");
      assert.deepEqual(await head(), before);
      assert.equal(before.status, status);
      logStep("stored-unchanged-proposal", "/v1/sponsors/problems/:id/lifecycle", {
        status: 422,
        code: refused.code,
        problem,
        proposal,
        problem_status: status,
        statement_version: version,
      });
    };
    const { session_id: _session, base_statement_version: _base, ...currentText } = body;
    const pendingOn = async (problem) =>
      (
        await env.DB.prepare(
          `SELECT r.proposal_id AS id FROM problem_statement_proposals r JOIN problems p ON p.id=r.problem_id
           WHERE r.problem_id=? AND r.accepted_at IS NULL
             AND r.base_statement_version=p.current_statement_version LIMIT 1`,
        )
          .bind(problem)
          .first()
      ).id;
    await refusesStored(id, await storeUnchanged(await pendingOn(id), currentText), 2, "active");
    const next = ProblemStatementProposalResponseSchema.parse(
      await call(
        proposalPath,
        {
          ...body,
          base_statement_version: 2,
          statement: "Every finite nonempty rooted tree has one fewer edge than vertices.",
        },
        source,
        201,
        "revision-next-proposal",
      ),
    );
    const nextPreview = ProblemStatementRevisionPreviewSchema.parse(
      await sponsorCall(
        owner,
        "GET",
        `${listPath}/${next.proposal.proposal_id}`,
        "problem-statement-proposal-preview",
      ),
    );
    // Whoever wrote version 1 still reads its own words in version 2 (ejsx.91).
    const forest = {
      ...original,
      title: "Edges of a finite forest",
      statement: "Every finite forest with k components has n - k edges.",
    };
    const early = (await call("/v1/problems", forest, creator, 201)).problem.id;
    const earlyPath = `/v1/sponsors/problems/${early}/lifecycle`;
    const governEarly = (command, key) =>
      sponsorCall(owner, "POST", earlyPath, "problem-lifecycle", command, 200, earlyPath, key);
    // The same holds for a private draft.
    const { title: _title, areas: _areas, ...draftText } = forest;
    const draftSession = (
      await call("/v1/sessions", { problem_id: early, intent: "sharpen-statement" }, creator, 201)
    ).session_id;
    const draftProposal = (text, expected, key) =>
      call(
        `/v1/problems/${early}/statement-proposals`,
        { session_id: draftSession, base_statement_version: 1, ...draftText, ...text },
        creator,
        expected,
        key,
      );
    assert.equal((await draftProposal({}, 422, "draft-unchanged")).code, "STATEMENT_UNCHANGED");
    await draftProposal({ motivation: "Count the components as well." }, 201, "draft-changed");
    logStep("draft-proposal", PROPOSALS, {
      status: 422,
      code: "STATEMENT_UNCHANGED",
      problem: early,
      problem_status: "private-draft",
      stored: 1,
    });
    await refusesStored(
      early,
      await storeUnchanged(await pendingOn(early), draftText),
      1,
      "private-draft",
    );
    await governEarly({ action: "publish" }, "early-publish");
    const openEarly = async (token) =>
      (await call("/v1/sessions", { problem_id: early, intent: "review" }, token, 201)).session_id;
    const clarified = ProblemStatementProposalResponseSchema.parse(
      await call(
        `/v1/problems/${early}/statement-proposals`,
        {
          session_id: await openEarly(source),
          base_statement_version: 1,
          statement: "Every finite forest with n vertices and k components has n - k edges.",
          falsifier: forest.falsifier,
          motivation: forest.motivation,
        },
        source,
        201,
        "early-proposal",
      ),
    ).proposal.proposal_id;
    const earlyPreview = ProblemStatementRevisionPreviewSchema.parse(
      await sponsorCall(
        owner,
        "GET",
        `/v1/sponsors/problems/${early}/statement-proposals/${clarified}`,
        "problem-statement-proposal-preview",
      ),
    );
    await governEarly(
      {
        action: "revise-statement",
        proposal_id: clarified,
        reviewed_statement_version: 1,
        reviewed_digest: earlyPreview.review_digest,
      },
      "early-accept",
    );
    const peerSession = await openEarly(creatorPeer);
    const reviewEarly = (session, token, expected) =>
      call(
        `/v1/problems/${early}/statement-review`,
        {
          session_id: session,
          statement_version: 2,
          verdict: "statement-clear",
          basis: "Both counts are named and the domain is finite.",
        },
        token,
        expected,
      );
    const nextPath = async (token) =>
      (await call(`/v1/p/${early}/next`, undefined, token)).primary_move.contract.request.path;
    const statusOf = async () =>
      (await env.DB.prepare("SELECT status FROM problems WHERE id=?").bind(early).first()).status;
    assert.equal(
      (await reviewEarly(peerSession, creatorPeer, 422)).code,
      "REVIEWER_IS_AUTHOR",
      "the sponsor of version 1 is not independent of version 2",
    );
    assert.equal(await statusOf(), "sharpening");
    // A move never offers the review that the route refuses.
    assert.equal(await nextPath(creatorPeer), "/v1/sessions/{id}/workshop");
    const earlySession = await openEarly(independent);
    assert.match(await nextPath(independent), /\/statement-review$/);
    logStep("earlier-author-reviews", STATEMENT_REVIEW, {
      status: 422,
      code: "REVIEWER_IS_AUTHOR",
      problem: early,
      statement_version: 2,
      problem_status: "sharpening",
    });

    // A review that an older Worker accepted stays what its event says. The sweep at
    // the end of this lane replays the log and compares it with the stored rows.
    const peer = (await call("/v1/hello", undefined, creatorPeer)).fellow.fellow_id;
    const recordedAt = new Date().toISOString();
    const recordedReview = {
      session_id: peerSession,
      statement_version: 2,
      verdict: "statement-clear",
      basis: "Recorded before earlier authors were counted.",
      problem_id: early,
      previous_status: "sharpening",
      status: "active",
    };
    await fixtures.armCompetingLedgerWrite(
      early,
      `INSERT INTO problem_statement_reviews
        (problem_id,version,reviewer_fellow_id,verdict,basis,created_at)
        SELECT ?,2,?,?,?,? WHERE 1 = 1`,
      [early, peer, recordedReview.verdict, recordedReview.basis, recordedAt],
      {
        eventType: "problem.statement-reviewed",
        objectKind: "problem",
        objectId: early,
        objectVersion: 2,
        createdAt: recordedAt,
        fellowId: peer,
        sponsorId: owner,
        sessionId: peerSession,
        payload: recordedReview,
      },
    );
    await govern({ action: "set-writer-cap", writer_cap: 5 }, "revision-writer-cap");
    assert.equal(await fixtures.competingWriteStillArmed(), false);
    await env.DB.prepare("UPDATE problems SET status='active' WHERE id=?").bind(early).run();
    const shown = await call(`/p/${early}.json`);
    assert.ok(JSON.stringify(shown).includes(recordedReview.basis), "the old review stays listed");
    assert.equal(await statusOf(), "active");
    logStep("older-review-stays", "/p/:id.json", {
      status: 200,
      problem: early,
      statement_version: 2,
      problem_status: "active",
    });
    await reviewEarly(earlySession, independent, 200);
    assert.equal(await statusOf(), "active");
    logStep("independent-reviews", STATEMENT_REVIEW, {
      status: 200,
      problem: early,
      statement_version: 2,
      problem_status: "active",
    });
    const beforeRefusal = await env.DB.prepare(
      "SELECT public_seq,current_statement_version FROM problems WHERE id=?",
    )
      .bind(id)
      .first();
    await sponsorCall(
      sourceSponsor,
      "POST",
      "/v1/fellows/lifecycle",
      "fellow.lifecycle.change",
      {
        fellow_id: fellow,
        status: "paused",
        confirm: "change-fellow-lifecycle",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      },
      200,
    );
    await govern(
      {
        action: "revise-statement",
        proposal_id: next.proposal.proposal_id,
        reviewed_statement_version: 2,
        reviewed_digest: nextPreview.review_digest,
      },
      "revision-paused-source",
      409,
    );
    assert.deepEqual(
      await env.DB.prepare("SELECT public_seq,current_statement_version FROM problems WHERE id=?")
        .bind(id)
        .first(),
      beforeRefusal,
    );
    console.log(
      JSON.stringify({
        kind: "statement-revision-proposals-real-bindings",
        status: "pass",
        proof:
          "Fellow-authored private proposal, exact steward acceptance, immutable provenance, replay, independence from the authors of every version, unchanged-text and revoked-source refusal",
      }),
    );
  },
);
