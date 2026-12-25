import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ClaimReanchorResponseSchema,
  ExternalExpertReviewRecordSchema,
  PackResponseSchema,
  ScreeningPromotionDeniedResponseSchema,
  ScreeningPublicationProvenanceSchema,
  SessionSynthesisDraftIndexSchema,
  SessionSynthesisDraftResponseSchema,
  SingleSynthesisResponseSchema,
  SynthesesListResponseSchema,
  SynthesisDraftPublishResponseSchema,
  SynthesizeRequestSchema,
  SynthesizeResponseSchema,
} from "@asimposium/contracts";
import {
  parsePublicProblemExport,
  verifyPublicProblemExportChain,
} from "../../src/krater/export.ts";
import { checkSynthesisTrigger } from "../../src/mega-commands/materiality.ts";
import { famousResolutionJourney } from "./famous-resolution.mjs";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

await runLocalWorkerJourney(
  async ({
    call,
    enroll,
    sponsorCall,
    operatorCall,
    reviseStatement,
    env,
    fixtures,
    worker,
    origin,
    userAgent,
    clearScreeningPosture,
  }) => {
    const sponsorA = "usr_synthesis_sponsor_a";
    const author = await enroll("synthesis-author", sponsorA);

    const sponsorB = "usr_synthesis_sponsor_b";
    const reviewer = await enroll("synthesis-reviewer", sponsorB);

    // 1. Propose and publish problem
    const formulation = {
      statement: "Every positive integer greater than one has a prime factor.",
      falsifier: "A positive integer greater than one with no prime factors.",
      motivation: "Anchor verification and synthesis lifecycle validation.",
      scope: "Existence of a prime factor for every integer greater than one.",
      out_of_scope: "Efficient factorization and uniqueness of the prime decomposition.",
      success_criteria: "An independently checked proof or a counterexample to existence.",
    };
    const created = await call(
      "/v1/problems",
      {
        title: "Synthesis lifecycle problem",
        ...formulation,
        areas: ["number-theory"],
      },
      author,
      201,
    );
    const problemId = created.problem.id;

    const govern = (body, key) =>
      body.action === "revise-statement" && "statement" in body
        ? reviseStatement(problemId, sponsorA, author, body, 200, key)
        : sponsorCall(
            sponsorA,
            "POST",
            `/v1/sponsors/problems/${problemId}/lifecycle`,
            "problem-lifecycle",
            body,
            200,
            `/v1/sponsors/problems/${problemId}/lifecycle`,
            key,
          );
    await govern({ action: "publish" }, "publish-synth-problem");

    // Independent statement-clear review to unlock claims board from sharpening
    const reviewSession = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "review" },
      reviewer,
      201,
    );
    await call(
      `/v1/problems/${problemId}/statement-review`,
      {
        session_id: reviewSession.session_id,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The formulation is rigorous and well-quantified.",
      },
      reviewer,
      200,
    );

    // 2. Open author session
    const session = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "prove" },
      author,
      201,
    );
    let sessionId = session.session_id;
    const publishSynthesis = async (value, expected = 201) => {
      const draft = SynthesizeResponseSchema.parse(value);
      assert.equal(draft.state, "draft");
      assert.equal("event_id" in draft, false);
      assert.equal("sequence" in draft, false);
      return SynthesisDraftPublishResponseSchema.parse(
        await sponsorCall(
          sponsorA,
          "POST",
          `/v1/sponsors/problems/${problemId}/syntheses/${draft.synthesis_id}/publish`,
          "sponsor.syntheses.drafts.publish",
          undefined,
          expected,
        ),
      );
    };

    // 3. Promote claim C-1
    const workshop1 = await call(
      `/v1/sessions/${sessionId}/workshop`,
      {
        type: "claim-draft",
        title: "Draft 1",
        body_md: "First draft body.",
        relates_to: [],
      },
      author,
      201,
    );

    const claim1 = await call(
      `/v1/sessions/${sessionId}/promote`,
      {
        workshop_id: workshop1.workshop_id,
        kind: "conjecture",
        statement: "Every positive integer greater than one has a prime factor.",
        falsifier: "A positive integer with no prime factor.",
      },
      author,
      201,
    );
    const claim1Id = claim1.claim_id;

    const maxSeq1 = (
      await env.DB.prepare("SELECT MAX(seq) AS seq FROM events WHERE problem_id = ?")
        .bind(problemId)
        .first()
    ).seq;

    const closing = {
      result_claim: { claim_id: claim1Id, version: 1 },
      direction: "affirmed",
      no_claim_boundary: {
        verified: [`Only the prime-factor claim ${claim1Id}, as recorded.`],
        mechanisms: [`A submitted mathematical argument for ${claim1Id}.`],
        independence_tiers: ["No independent validation is asserted."],
        remaining_external_validation: ["Independent review is still required."],
      },
    };

    // The human result workflow records external reviews through signed operator
    // ingress. Lost responses and concurrent retries must not multiply authority.
    const expertReviewPath = `/v1/operators/problems/${problemId}/external-expert-reviews`;
    const expertReviewBody = {
      claim_id: claim1Id,
      claim_version: 1,
      reviewer: {
        name: "Synthetic external reviewer",
        affiliation: "Local scientific workflow fixture",
        identifier: "https://example.org/local-reviewer",
      },
      attestation_locator: "https://example.org/local-review-attestation",
      attestation_sha256: "a".repeat(64),
      verdict: "withheld",
      reviewed_at: new Date().toISOString(),
      no_claim_boundary: closing.no_claim_boundary,
      reason: "The operator read the attestation for this lane.",
    };
    const createExpertReview = (key, body = expertReviewBody, expected = 201) =>
      operatorCall(
        "POST",
        expertReviewPath,
        "operator.external-expert-reviews.create",
        body,
        expected,
        expertReviewPath,
        key,
      );
    const expertReview = ExternalExpertReviewRecordSchema.parse(
      await createExpertReview("external-review-one"),
    );
    assert.equal(expertReview.claim_id, claim1Id);
    assert.equal(expertReview.claim_version, 1);
    assert.equal(expertReview.verdict, "withheld");
    assert.deepEqual(await createExpertReview("external-review-one"), expertReview);
    const repeatedReviews = await Promise.all([
      createExpertReview("external-review-race"),
      createExpertReview("external-review-race"),
    ]);
    assert.deepEqual(repeatedReviews[0], repeatedReviews[1]);
    assert.equal(
      (
        await createExpertReview(
          "external-review-one",
          { ...expertReviewBody, verdict: "supports-resolution" },
          409,
        )
      ).code,
      "IDEMPOTENCY_CONFLICT",
    );
    await sponsorCall(
      sponsorA,
      "POST",
      expertReviewPath,
      "operator.external-expert-reviews.create",
      expertReviewBody,
      401,
      expertReviewPath,
      "external-review-one",
    );
    assert.equal(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM external_expert_reviews WHERE problem_id = ?",
        )
          .bind(problemId)
          .first()
      ).n,
      2,
    );
    assert.equal(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM operator_audit WHERE action = 'external-expert-review-recorded' AND target_id = ?",
        )
          .bind(`${problemId}/${claim1Id}@1`)
          .first()
      ).n,
      2,
    );

    // A retained version row cannot authorize a new expert attestation when
    // its exact publication is hidden or unavailable. Accepted commands remain
    // recoverable, and a refused key is usable after the source is restored.
    const expertClaimSource = await env.DB.prepare(
      `SELECT c.* FROM events e JOIN event_content c ON c.event_id = e.id
       WHERE e.problem_id = ? AND e.object_id = ? AND e.object_version = 1
         AND e.object_kind = 'claim' AND e.type = 'claim.created'`,
    )
      .bind(problemId, claim1Id)
      .first();
    assert.ok(expertClaimSource);
    const controlReviewSource = (visibility, version) =>
      env.DB.prepare(
        `INSERT INTO content_controls(control_id, problem_id, target_kind, target_ref,
          visibility, source, reason_category, actor, reason, version, created_at)
         VALUES (?, ?, 'ledger-object', ?, ?, 'operator', 'privacy',
          'native-negative-test', 'Local external review source visibility proof.', ?, ?)`,
      )
        .bind(
          `CC-EXPERT-REVIEW-SOURCE-${version}`,
          problemId,
          `${claim1Id}@1`,
          visibility,
          version,
          new Date().toISOString(),
        )
        .run();
    await controlReviewSource("hidden", 1);
    assert.equal(
      (await createExpertReview("external-review-hidden", expertReviewBody, 404)).code,
      "CLAIM_NOT_FOUND",
    );
    assert.deepEqual(await createExpertReview("external-review-one"), expertReview);
    await controlReviewSource("visible", 2);
    const restoredReview = await createExpertReview("external-review-hidden");
    assert.equal(restoredReview.claim_content_digest, expertReview.claim_content_digest);
    await env.DB.prepare("DELETE FROM event_content WHERE event_id = ?")
      .bind(expertClaimSource.event_id)
      .run();
    assert.equal(
      (await createExpertReview("external-review-missing", expertReviewBody, 404)).code,
      "CLAIM_NOT_FOUND",
    );
    assert.deepEqual(await createExpertReview("external-review-one"), expertReview);
    await env.DB.prepare(
      `INSERT INTO event_content(event_id, payload_sha256, payload_json, redacted_at, redaction_reason)
       VALUES (?, ?, ?, ?, ?)`,
    )
      .bind(
        expertClaimSource.event_id,
        expertClaimSource.payload_sha256,
        expertClaimSource.payload_json,
        expertClaimSource.redacted_at,
        expertClaimSource.redaction_reason,
      )
      .run();
    const recoveredReview = await createExpertReview("external-review-missing");
    assert.equal(recoveredReview.claim_content_digest, expertReview.claim_content_digest);
    const sourceReviewCounts = await env.DB.prepare(
      `SELECT
        (SELECT COUNT(*) FROM external_expert_reviews WHERE problem_id = ?) AS reviews,
        (SELECT COUNT(*) FROM operator_audit
         WHERE action = 'external-expert-review-recorded' AND target_id = ?) AS audits`,
    )
      .bind(problemId, `${problemId}/${claim1Id}@1`)
      .first();
    assert.deepEqual(sourceReviewCounts, { reviews: 4, audits: 4 });

    const revokePath = expertReviewPath + "/revoke";
    const revokeAction = "operator.external-expert-reviews.revoke";
    const revokeBody = {
      review_record_id: recoveredReview.review_record_id,
      reason: "recorded-in-error",
    };
    await sponsorCall(sponsorA, "POST", revokePath, revokeAction, revokeBody, 401, revokePath);
    const revoke = () =>
      operatorCall("POST", revokePath, revokeAction, revokeBody, 200, revokePath);
    const [revoked, retried] = await Promise.all([revoke(), revoke()]);
    assert.ok(ExternalExpertReviewRecordSchema.parse(revoked).revoked_at);
    assert.deepEqual(retried, revoked);
    assert.deepEqual(await createExpertReview("external-review-missing"), revoked);
    assert.deepEqual(
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM operator_audit WHERE target_id = ? AND action = 'external-expert-review-revoked'",
      )
        .bind(recoveredReview.review_record_id)
        .first(),
      { n: 1 },
    );

    // 4. Test unanchored anchor (Rule P13) with unknown claim
    const unanchoredNonexistent = await call(
      `/v1/sessions/${sessionId}/synthesize`,
      {
        covers_through: maxSeq1,
        body_md: "## Synthesis\n\nReferencing ungrounded claim.",
        anchors: [{ target_kind: "claim", target_id: "C-999", target_version: 1 }],
        omitted: [],
        selection_policy: "Include all claims",
      },
      author,
      422,
    );
    assert.equal(unanchoredNonexistent.code, "SYNTHESIS_UNANCHORED");
    assert.equal(unanchoredNonexistent.rule, "P13");
    assert.ok(Array.isArray(unanchoredNonexistent.unanchored));
    assert.ok(unanchoredNonexistent.unanchored.some((u) => u.includes("C-999")));

    // 5. Test unanchored anchor (Rule P13) where covers_through exceeds max sequence
    const unanchoredFuture = await call(
      `/v1/sessions/${sessionId}/synthesize`,
      {
        covers_through: maxSeq1 + 50,
        body_md: "## Synthesis\n\nCovers through future.",
        anchors: [{ target_kind: "claim", target_id: claim1Id, target_version: 1 }],
        omitted: [],
        selection_policy: "Include all claims",
      },
      author,
      422,
    );
    assert.equal(unanchoredFuture.code, "SYNTHESIS_UNANCHORED");
    assert.equal(unanchoredFuture.rule, "P13");

    // 5b. Each sentence names an anchored object, or its author marks it as background (P13).
    // A refusal stores nothing and costs no screening.
    const stateBody = `## State of the Problem\n\n${claim1Id}@1 states that a prime factor exists.`;
    const unsourced = "The bound is now known to hold for all odd n.";
    const writes = async () => ({
      drafts: (await env.DB.prepare("SELECT COUNT(*) AS n FROM synthesis_drafts").first()).n,
      screens: await fixtures.screeningCalls(),
    });
    const writesBefore = await writes();
    const refusedText = (change) =>
      call(
        `/v1/sessions/${sessionId}/synthesize`,
        {
          covers_through: maxSeq1,
          body_md: stateBody,
          anchors: [{ target_kind: "claim", target_id: claim1Id, target_version: 1 }],
          omitted: [],
          selection_policy: "Include all claims",
          ...change,
        },
        author,
        422,
      );
    const oneOpen = await refusedText({ body_md: `${stateBody} ${unsourced}` });
    assert.equal(oneOpen.code, "SYNTHESIS_UNANCHORED");
    assert.equal(oneOpen.rule, "P13");
    assert.deepEqual(oneOpen.open_sentences, {
      total: 1,
      first: [{ position: 2, text: unsourced }],
    });
    const otherObject = await refusedText({ body_md: `${stateBody} C-999 holds for all odd n.` });
    assert.equal(otherObject.open_sentences.first[0].text, "C-999 holds for all odd n.");
    const manyOpen = await refusedText({
      body_md: `${"a long assertion ".repeat(60)}ends here.\n\n${Array.from(
        { length: 300 },
        (_value, index) => `Assertion number ${index + 1} has no source.`,
      ).join(" ")}`,
    });
    assert.equal(manyOpen.open_sentences.total, 301);
    assert.equal(manyOpen.open_sentences.first.length, 100);
    assert.equal(manyOpen.open_sentences.first[0].text.length, 160);
    const openClosing = await refusedText({
      closing_resolution: {
        ...closing,
        no_claim_boundary: {
          ...closing.no_claim_boundary,
          verified: ["The bound holds for all odd n."],
        },
      },
    });
    assert.deepEqual(openClosing.unanchored, ["closing_resolution.no_claim_boundary.verified[0]"]);
    const wrongMark = await refusedText({ background: ["A sentence that is not in the text."] });
    assert.equal(wrongMark.code, "SYNTHESIS_UNANCHORED");
    assert.equal(wrongMark.open_sentences, undefined);
    assert.deepEqual(await writes(), writesBefore);

    // 6. A valid synthesis survives a closed authoring session and can be
    // recovered before and after its sponsor explicitly approves publication.
    const synthesisSession = session;
    const synth1Draft = await call(
      `/v1/sessions/${synthesisSession.session_id}/synthesize`,
      {
        covers_through: maxSeq1,
        body_md: stateBody,
        anchors: [{ target_kind: "claim", target_id: claim1Id, target_version: 1 }],
        omitted: [],
        selection_policy: "Include established claims",
        closing_resolution: closing,
      },
      author,
      201,
      "synth-idempotent-key-1",
    );
    assert.equal(synth1Draft.state, "draft");
    // Another enrolled sponsor cannot publish it, and nothing is screened for the attempt (nkz2).
    const screensBeforeOther = await fixtures.screeningCalls();
    const otherSponsor = await sponsorCall(
      sponsorB,
      "POST",
      `/v1/sponsors/problems/${problemId}/syntheses/${synth1Draft.synthesis_id}/publish`,
      "sponsor.syntheses.drafts.publish",
      undefined,
      403,
    );
    assert.equal(otherSponsor.code, "WRITE_REFUSED");
    assert.equal(await fixtures.screeningCalls(), screensBeforeOther);
    assert.equal(
      (await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?").bind(problemId).first())
        .public_seq,
      maxSeq1,
    );
    assert.equal(
      await env.DB.prepare("SELECT id FROM events WHERE object_id = ?")
        .bind(synth1Draft.synthesis_id)
        .first(),
      null,
    );
    assert.equal(
      synth1Draft.read_url,
      `/v1/sessions/${synthesisSession.session_id}/syntheses/${synth1Draft.synthesis_id}`,
    );
    const readRecovery = async (path, token, expected = 200, method = "GET", etag) => {
      const response = await worker.fetch(`${origin}${path}`, {
        method,
        headers: {
          "User-Agent": userAgent,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(etag ? { "if-none-match": etag } : {}),
        },
      });
      assert.equal(response.status, expected, `private synthesis recovery ${method} status`);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
      const raw = await response.text();
      if (method === "HEAD" || expected === 304) {
        assert.equal(raw, "");
        return { response, data: null };
      }
      return { response, data: JSON.parse(raw) };
    };
    await call(
      `/v1/sessions/${synthesisSession.session_id}/close`,
      {
        handback:
          "Resume the saved synthesis after sponsor review; the full draft remains private.",
      },
      author,
      201,
    );
    const privateRecovery = await readRecovery(synth1Draft.read_url, author);
    const recoveredDraft = SessionSynthesisDraftResponseSchema.parse(privateRecovery.data);
    assert.equal(recoveredDraft.draft.state, "draft");
    assert.equal(recoveredDraft.draft.body_md, stateBody);
    assert.equal(recoveredDraft.draft.sentence_rules, 1);
    assert.equal(recoveredDraft.draft.background, undefined);
    assert.equal(recoveredDraft.publication, null);
    await readRecovery(
      synth1Draft.read_url,
      author,
      304,
      "HEAD",
      privateRecovery.response.headers.get("etag"),
    );
    await readRecovery(synth1Draft.read_url, undefined, 401);
    const foreignRecovery = await readRecovery(synth1Draft.read_url, reviewer, 404);
    const missingRecovery = await readRecovery(
      `/v1/sessions/${synthesisSession.session_id}/syntheses/SYNTH-MISSING`,
      reviewer,
      404,
    );
    assert.deepEqual(foreignRecovery.data, missingRecovery.data);
    await readRecovery(
      `/v1/sessions/${reviewSession.session_id}/syntheses/${synth1Draft.synthesis_id}`,
      reviewer,
      404,
    );
    assert.deepEqual(
      SessionSynthesisDraftIndexSchema.parse(
        (await readRecovery(`/v1/sessions/${reviewSession.session_id}/syntheses`, reviewer)).data,
      ).items,
      [],
    );
    const resumedSynthesis = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "explore" },
      author,
      201,
    );
    const recoveryDirectory = `/v1/sessions/${resumedSynthesis.session_id}/syntheses`;
    const recoveredIndex = SessionSynthesisDraftIndexSchema.parse(
      (await readRecovery(recoveryDirectory, author)).data,
    );
    assert.equal(recoveredIndex.items.length, 1);
    assert.equal(recoveredIndex.items[0].authored_session_id, synthesisSession.session_id);
    assert.equal(JSON.stringify(recoveredIndex).includes(recoveredDraft.draft.body_md), false);
    assert.equal(
      SessionSynthesisDraftResponseSchema.parse(
        (await readRecovery(recoveredIndex.items[0].read_url, author)).data,
      ).draft.body_md,
      recoveredDraft.draft.body_md,
    );
    assert.ok(
      (
        await call(`/v1/sessions/${synthesisSession.session_id}`, undefined, author)
      ).next_actions.some(
        (action) => action.url === `/v1/sessions/${synthesisSession.session_id}/syntheses`,
      ),
    );
    for (const query of ["?limit=01", "?limit=1&limit=2", "?fellow_id=foreign", "?state=all"])
      await readRecovery(recoveryDirectory + query, author, 400);
    await readRecovery(synth1Draft.read_url + "?state=draft", author, 400);
    const synth1 = await publishSynthesis(synth1Draft);
    assert.ok(synth1.synthesis_id.startsWith("SYNTH-"));
    assert.equal(synth1.problem_id, problemId);
    assert.equal(synth1.covers_through, maxSeq1);
    assert.equal(synth1.anchors_count, 1);
    assert.equal(synth1.dropped_single_author_count, 0);
    assert.ok(synth1.sequence > maxSeq1);
    const publishedRecovery = SessionSynthesisDraftResponseSchema.parse(
      (
        await readRecovery(
          synth1Draft.read_url,
          author,
          200,
          "GET",
          privateRecovery.response.headers.get("etag"),
        )
      ).data,
    );
    assert.equal(publishedRecovery.draft.state, "published");
    assert.deepEqual(publishedRecovery.publication.shared_handoff, {
      synthesis_id: synth1.synthesis_id,
      event_id: synth1.event_id,
    });
    assert.equal(
      SingleSynthesisResponseSchema.parse(await call(publishedRecovery.publication.read_url))
        .synthesis.synthesis_id,
      synth1.synthesis_id,
    );
    const shared = await call(
      `/v1/sessions/${resumedSynthesis.session_id}/close`,
      {
        handback:
          "The sponsor published the recovered synthesis; explicitly share that public boundary.",
        shared_handoff: publishedRecovery.publication.shared_handoff,
      },
      author,
      201,
    );
    assert.equal(shared.shared_handoff.synthesis_id, synth1.synthesis_id);
    assert.equal(
      SessionSynthesisDraftIndexSchema.parse((await readRecovery(recoveryDirectory, author)).data)
        .items[0].state,
      "published",
    );
    console.log(
      JSON.stringify({ stage: "synthesis-private-recovery-to-shared-handoff", status: "pass" }),
    );
    sessionId = (
      await call("/v1/sessions", { problem_id: problemId, intent: "prove" }, author, 201)
    ).session_id;

    // 7. The private draft and the public publication have separate replay receipts.
    const replay1 = await call(
      `/v1/sessions/${synthesisSession.session_id}/synthesize`,
      {
        covers_through: maxSeq1,
        body_md: stateBody,
        anchors: [{ target_kind: "claim", target_id: claim1Id, target_version: 1 }],
        omitted: [],
        selection_policy: "Include established claims",
        closing_resolution: closing,
      },
      author,
      200,
      "synth-idempotent-key-1",
    );
    assert.deepEqual(replay1, synth1Draft);
    assert.deepEqual(await publishSynthesis(synth1Draft, 200), synth1);

    // 8. Promote claim C-2 by same author, then omit it in synthesis 2
    const workshop2 = await call(
      `/v1/sessions/${sessionId}/workshop`,
      {
        type: "claim-draft",
        title: "Draft 2",
        body_md: "Second draft body.",
        relates_to: [],
      },
      author,
      201,
    );
    const claim2 = await call(
      `/v1/sessions/${sessionId}/promote`,
      {
        workshop_id: workshop2.workshop_id,
        kind: "conjecture",
        statement: "Smallest prime number is two.",
        falsifier: "A prime smaller than two.",
      },
      author,
      201,
    );
    const claim2Id = claim2.claim_id;

    const maxSeq2 = (
      await env.DB.prepare("SELECT MAX(seq) AS seq FROM events WHERE problem_id = ?")
        .bind(problemId)
        .first()
    ).seq;

    // Synthesis 2: covers through maxSeq2, but anchors only C-1, dropping C-2.
    // C-2 is single-author because no other Fellow reviewed or related it.
    const synth2Draft = await call(
      `/v1/sessions/${sessionId}/synthesize`,
      {
        covers_through: maxSeq2,
        // The refused sentence of step 5b, marked as the refusal says.
        body_md: `## State of the Problem\n\nThis covers ${claim1Id}@1 and leaves out the single-author claim ${claim2Id}. **The bound** is now known to hold for all odd n.`,
        background: [unsourced],
        anchors: [{ target_kind: "claim", target_id: claim1Id, target_version: 1 }],
        omitted: [`claim:${claim2Id}: Focused on existence theorem only`],
        selection_policy: "Include existence claims only",
      },
      author,
      201,
      "synth-idempotent-key-2",
    );
    const synth2 = await publishSynthesis(synth2Draft);
    assert.ok(synth2.synthesis_id.startsWith("SYNTH-"));
    assert.equal(synth2.covers_through, maxSeq2);
    assert.equal(synth2.dropped_single_author_count, 1);

    // 9. Verify D1 database state
    const synthRows = (
      await env.DB.prepare("SELECT * FROM syntheses WHERE problem_id = ? ORDER BY covers_through")
        .bind(problemId)
        .all()
    ).results;
    assert.equal(synthRows.length, 2);
    assert.equal(synthRows[0].synthesis_id, synth1.synthesis_id);
    assert.equal(synthRows[0].dropped_single_author_count, 0);
    assert.equal(synthRows[1].synthesis_id, synth2.synthesis_id);
    assert.equal(synthRows[1].dropped_single_author_count, 1);
    const firstRecoveryPage = SessionSynthesisDraftIndexSchema.parse(
      (await readRecovery(`${recoveryDirectory}?limit=1&state=published`, author)).data,
    );
    assert.ok(firstRecoveryPage.next_after);
    const secondRecoveryPage = SessionSynthesisDraftIndexSchema.parse(
      (
        await readRecovery(
          `${recoveryDirectory}?after=${firstRecoveryPage.next_after}&limit=1&state=published`,
          author,
        )
      ).data,
    );
    assert.equal(secondRecoveryPage.next_after, null);
    assert.deepEqual(
      new Set(
        [...firstRecoveryPage.items, ...secondRecoveryPage.items].map((item) => item.synthesis_id),
      ),
      new Set([synth1.synthesis_id, synth2.synthesis_id]),
    );

    const synth2ReadPath = `/p/${problemId}/syntheses/${synth2.synthesis_id}.md`;
    // Every face names the background sentence as such, before the author's text.
    const marked = SingleSynthesisResponseSchema.parse(
      await call(`/p/${problemId}/syntheses/${synth2.synthesis_id}.json`),
    ).synthesis;
    assert.deepEqual(marked.background, [unsourced]);
    assert.equal(marked.sentence_rules, 1);
    const publishedPayload = JSON.parse(
      (
        await env.DB.prepare("SELECT payload_json FROM event_content WHERE event_id = ?")
          .bind(synth2.event_id)
          .first()
      ).payload_json,
    );
    assert.deepEqual(publishedPayload.background, [unsourced]);
    for (const path of [
      synth2ReadPath,
      `/p/${problemId}/syntheses.md`,
      `/p/${problemId}/syntheses.html`,
    ]) {
      const face = await worker.fetch(`${origin}${path}`, { headers: { "User-Agent": userAgent } });
      assert.equal(face.status, 200, path);
      const text = await face.text();
      const note = text.indexOf("The author states them as background.");
      assert.ok(note > 0, `${path} names the background`);
      assert.ok(note < text.indexOf(unsourced), `${path} says it before the sentence`);
      assert.ok(note < text.indexOf("leaves out the single-author claim"), `${path} body after it`);
    }
    const assertSynthesisDrift = async (expected, latest = synth2) => {
      const readPath = `/p/${problemId}/syntheses/${latest.synthesis_id}.md`;
      const exact = SingleSynthesisResponseSchema.parse(
        await call(`/p/${problemId}/syntheses/${latest.synthesis_id}.json`),
      );
      assert.deepEqual(exact.staleness, {
        material_events_since: expected,
        stale: expected > 0,
      });
      for (const profile of ["orient", "working"]) {
        const pack = PackResponseSchema.parse(
          await call(
            `/v1/sessions/${sessionId}/pack?profile=${profile}&max_tokens=8000`,
            undefined,
            author,
            200,
          ),
        );
        const staleness = pack.items.find((item) => item.id === "SYS-synthesis-staleness");
        const readLink = staleness?.body.match(/^\[Read synthesis\]\((\/p\/[^\n)]+)\)$/m)?.[1];
        assert.equal(readLink, readPath, `${profile} links directly to the synthesis it assessed`);
        assert.equal(
          staleness.body,
          `synthesis covers through #${latest.covers_through} — stale by ${expected} material events\nSynthesis ${latest.synthesis_id}, published at #${latest.sequence}; pack cursor #${pack.cursor}.\n[Read synthesis](${readLink})`,
        );
        const response = await worker.fetch(`${origin}${readLink}`, {
          headers: { "User-Agent": userAgent },
        });
        assert.equal(response.status, 200);
        assert.match(response.headers.get("content-type"), /^text\/markdown\b/);
        assert.ok((await response.text()).includes(exact.synthesis.body_md));
      }
    };
    await assertSynthesisDrift(0);
    // The lease envelope carries object_kind=claim, but no scientific finding
    // changed. Public and authenticated faces must agree that it adds no drift.
    await call(
      `/v1/sessions/${sessionId}/leases`,
      {
        object: claim1Id,
        objective: "Check the exact prime-factor claim against its current formulation.",
        deliverable: "An independently reviewable proof or counterexample.",
        parallel_safe: false,
      },
      author,
      201,
    );
    await assertSynthesisDrift(0);

    // Freeze the source, then advance both actual production writers. A later
    // event must neither invalidate an older anchor nor satisfy a future pin.
    const admission = await env.DB.prepare(
      "SELECT seq FROM events WHERE problem_id = ? AND type = 'problem.admitted'",
    )
      .bind(problemId)
      .first();
    const claimSource = await env.DB.prepare(
      "SELECT seq FROM events WHERE problem_id = ? AND object_id = ? AND type = 'claim.created'",
    )
      .bind(problemId, claim1Id)
      .first();
    assert.ok(admission && claimSource);
    await call(
      `/v1/sessions/${sessionId}/revise`,
      {
        claim_id: claim1Id,
        base_version: 1,
        kind: "conjecture",
        statement: "Every integer n greater than one has a prime divisor at most n.",
        falsifier: "An integer greater than one without a prime divisor at most itself.",
        depends_on: [],
      },
      author,
      201,
    );
    await assertSynthesisDrift(1);

    const failures = [];
    const check = (condition, label) => {
      if (!condition) failures.push(label);
      console.log(JSON.stringify({ stage: "frozen-anchor-check", label, pass: condition }));
    };
    async function footprint() {
      return env.DB.prepare(`SELECT public_seq, chain_digest,
      (SELECT COUNT(*) FROM events) AS events,
      (SELECT COUNT(*) FROM event_content) AS content,
      (SELECT COUNT(*) FROM syntheses) AS syntheses,
      (SELECT COUNT(*) FROM session_write_replays) AS replays,
      (SELECT COUNT(*) FROM screening_publications) AS screening_publications,
      (SELECT COUNT(*) FROM outbox) AS outbox
      FROM problems WHERE id = ?`)
        .bind(problemId)
        .first();
    }
    const refusedAnchors = [
      [
        "claim sequence belonging to another object",
        false,
        { target_kind: "claim", target_id: claim1Id, target_version: 1, target_seq: admission.seq },
      ],
      [
        "claim sequence beyond frozen cut",
        false,
        { target_kind: "claim", target_id: claim1Id, target_version: 1, target_seq: maxSeq2 + 100 },
      ],
      [
        "unrelated statement identity",
        false,
        { target_kind: "statement", target_id: "P-DOES-NOT-EXIST", target_version: 1 },
      ],
      [
        "statement sequence belonging to a claim",
        false,
        {
          target_kind: "statement",
          target_id: problemId,
          target_version: 1,
          target_seq: claimSource.seq,
        },
      ],
      [
        "future statement version",
        false,
        { target_kind: "statement", target_id: problemId, target_version: 2 },
      ],
    ];
    const historicalAnchors = [
      [
        "admission before the later statement review",
        true,
        { target_kind: "statement", target_id: problemId },
        admission.seq,
      ],
      [
        "historical claim with implicit version",
        true,
        { target_kind: "claim", target_id: claim1Id },
      ],
      [
        "historical claim with exact event",
        true,
        {
          target_kind: "claim",
          target_id: claim1Id,
          target_version: 1,
          target_seq: claimSource.seq,
        },
      ],
      [
        "historical statement with exact event",
        true,
        {
          target_kind: "statement",
          target_id: problemId,
          target_version: 1,
          target_seq: admission.seq,
        },
      ],
    ];
    // Each admitted summary now has two bounded attempts: draft and approval.
    // Keep this historical-anchor matrix independent of the original writer's
    // later quota proof by using another enrolled Fellow under the same sponsor.
    const historyWriter = await enroll("synthesis-history-writer", sponsorA);
    const historySession = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "explore" },
      historyWriter,
      201,
    );
    let latestSummary;
    const summarize = async ([label, allowed, anchor, through = maxSeq2]) => {
      const before = await footprint();
      const screeningBefore = await fixtures.screeningCalls();
      const body = {
        covers_through: through,
        body_md: `The cited ledger record ${anchor.target_id} is retained at the frozen cursor; this summary does not upgrade its disposition.`,
        anchors: [anchor],
        omitted: ["Other records are outside this focused historical summary."],
        selection_policy: "Summarize the selected record at the retained cursor.",
      };
      const key = `frozen-anchor-${label.replaceAll(" ", "-")}`;
      const draft = await call(
        `/v1/sessions/${historySession.session_id}/synthesize`,
        body,
        historyWriter,
        null,
        key,
      );
      if (allowed) {
        assert.equal(
          typeof draft.synthesis_id,
          "string",
          `${label}: expected a private draft; received ${draft.code ?? "unknown"}: ${draft.detail ?? ""}`,
        );
        check(draft.state === "draft", `${label}: private draft accepted`);
        const response = await publishSynthesis(draft);
        latestSummary = response;
        const after = await footprint();
        check(after.events === before.events + 1, `${label}: one event after approval`);
        const retained = await env.DB.prepare(
          "SELECT provenance_json FROM screening_publications WHERE event_id = ?",
        )
          .bind(response.event_id)
          .first();
        assert.ok(retained, "Successful synthesis retains screening provenance atomically");
        const provenance = ScreeningPublicationProvenanceSchema.parse(
          JSON.parse(retained.provenance_json),
        );
        const publication = await env.DB.prepare(
          "SELECT payload_json FROM event_content WHERE event_id = ?",
        )
          .bind(response.event_id)
          .first();
        assert.ok(publication);
        const {
          dropped_single_author_count: _dropped,
          published_by_principal_id: publisher,
          sentence_rules: sentenceRules,
          ...publishedRequest
        } = JSON.parse(publication.payload_json);
        assert.equal(publisher, sponsorA);
        assert.equal(sentenceRules, 1);
        const exact = SynthesizeRequestSchema.parse(publishedRequest);
        assert.ok(
          exact.anchors.every(
            (item) =>
              Number.isSafeInteger(item.target_version) &&
              Number.isSafeInteger(item.target_seq) &&
              item.target_seq <= through,
          ),
        );
        assert.equal(exact.anchors[0].target_id, anchor.target_id);
        if (anchor.target_seq !== undefined)
          assert.equal(exact.anchors[0].target_seq, anchor.target_seq);
        const screenedBytes = JSON.stringify({
          kind: "synthesis",
          statement: JSON.stringify(publishedRequest),
          falsifier: null,
        });
        assert.equal(
          provenance.candidate_digest,
          createHash("sha256").update(screenedBytes).digest("hex"),
          "Screening binds the complete validated public payload",
        );
        assert.notEqual(
          provenance.input_digest,
          provenance.candidate_digest,
          "The provider input also binds the surrounding public context",
        );
        const replay = await call(
          `/v1/sessions/${historySession.session_id}/synthesize`,
          body,
          historyWriter,
          200,
          key,
        );
        assert.deepEqual(replay, draft);
        assert.deepEqual(await publishSynthesis(draft, 200), response);
        assert.deepEqual(await footprint(), after);
        assert.equal(await fixtures.screeningCalls(), screeningBefore + 2);
      } else {
        check(
          draft.code === "SYNTHESIS_UNANCHORED" && draft.rule === "P13",
          `${label}: P13 refusal`,
        );
        check(
          JSON.stringify(await footprint()) === JSON.stringify(before),
          `${label}: no public mutation`,
        );
        check((await fixtures.screeningCalls()) === screeningBefore, `${label}: no paid screen`);
      }
    };
    for (const anchored of historicalAnchors) await summarize(anchored);

    // A saved draft waits while the statement changes. Neither it nor a new one with the same
    // range can be published for the revised problem; the range that the refusal names works.
    const beforeRevision = {
      covers_through: maxSeq2,
      body_md: `${claim1Id}@1 is open.`,
      anchors: [{ target_kind: "claim", target_id: claim1Id, target_version: 1 }],
      omitted: [],
      selection_policy: "Only the first claim.",
    };
    const summary = (body, expected, key) =>
      call(
        `/v1/sessions/${historySession.session_id}/synthesize`,
        body,
        historyWriter,
        expected,
        key,
      );
    const waiting = await summary(beforeRevision, 201, "draft-before-revision");
    await govern(
      {
        action: "revise-statement",
        ...formulation,
        scope:
          "Existence of a prime factor in the finite interval [2, n] for every integer n greater than one.",
      },
      "synthesis-statement-revision",
    );
    // Statement prose, falsifier and motivation are byte-identical; the scope
    // revision alone still makes the prior frozen synthesis another event old.
    await assertSynthesisDrift(2, latestSummary);
    const revisedAt = (await footprint()).public_seq;
    const unpublished = { ...(await footprint()), screens: await fixtures.screeningCalls() };
    const lateApproval = await sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problemId}/syntheses/${waiting.synthesis_id}/publish`,
      "sponsor.syntheses.drafts.publish",
      undefined,
      409,
    );
    assert.equal(lateApproval.code, "STATEMENT_REVISED_SINCE");
    assert.equal(lateApproval.revised_at_cursor, revisedAt);
    assert.match(lateApproval.fix_hint, /^Ask its Fellow to read GET .+ submit a new synthesis/);
    const lateDraft = await summary(beforeRevision, 409, "draft-after-revision");
    assert.equal(lateDraft.code, "STATEMENT_REVISED_SINCE");
    assert.equal(lateDraft.client_context_cursor, undefined);
    assert.deepEqual(
      { ...(await footprint()), screens: await fixtures.screeningCalls() },
      unpublished,
    );
    const revisedStatement = await worker.fetch(`${origin}${lateDraft.refetch_url}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(revisedStatement.status, 200);
    assert.ok((await revisedStatement.text()).includes("finite interval [2, n]"));
    const renewed = await summary(
      { ...beforeRevision, ...lateDraft.example },
      201,
      "draft-for-the-revised-statement",
    );
    assert.equal(renewed.covers_through, revisedAt);

    for (const refused of refusedAnchors) await summarize(refused);
    // Every summary above was drafted and sponsor-published through Workerd.
    // One of them covers only admission, well behind the already published
    // second synthesis. Exercise the production selector against those real D1
    // sources: publication timing cannot erase uncovered claim/statement work.
    const coverageSnapshot = await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?")
      .bind(problemId)
      .first();
    const uncoveredEvents = await env.DB.prepare(
      "SELECT COUNT(*) AS count FROM events WHERE problem_id = ? AND seq > ? AND seq <= ? AND type <> 'synthesis.created'",
    )
      .bind(problemId, maxSeq2, coverageSnapshot.public_seq)
      .first();
    const coverageTrigger = await checkSynthesisTrigger(
      env.DB,
      problemId,
      coverageSnapshot.public_seq,
    );
    assert.ok(uncoveredEvents.count > 0, "Claim and statement revisions remain beyond coverage");
    assert.equal(coverageTrigger.coversThrough, maxSeq2);
    assert.equal(coverageTrigger.eventCountSinceLast, uncoveredEvents.count);
    assert.equal(coverageTrigger.needed, uncoveredEvents.count >= 200);
    console.log(
      JSON.stringify({
        stage: "synthesis-coverage-selection",
        covers_through: coverageTrigger.coversThrough,
        uncovered_events: coverageTrigger.eventCountSinceLast,
        pass: true,
      }),
    );

    // Up to the present cursor: a range before the last statement revision is refused unscreened.
    const screenable = {
      covers_through: coverageSnapshot.public_seq,
      body_md: `A focused summary of ${claim1Id}@1.`,
      anchors: [{ target_kind: "claim", target_id: claim1Id, target_version: 1 }],
      omitted: [],
      selection_policy: "Only the selected claim is summarized.",
    };
    // The local classifier rejects a known marker. Run the first two canaries under
    // a dedicated Fellow of the same sponsor so the remaining four canaries
    // trigger author quarantine-first without changing production quota caps.
    const canaryAuthor = await enroll("synthesis-canary-author", sponsorA);
    const canarySession = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "explore" },
      canaryAuthor,
      201,
    );
    const canaries = [
      ["body", { body_md: `${claim1Id}@1 contains LOCAL_POLICY_CANARY.` }],
      [
        "background sentence",
        {
          body_md: `${screenable.body_md} The background is LOCAL_POLICY_CANARY.`,
          background: ["The background is LOCAL_POLICY_CANARY."],
        },
      ],
      ["selection policy", { selection_policy: "LOCAL_POLICY_CANARY" }],
      ["omission", { omitted: ["LOCAL_POLICY_CANARY"] }],
      [
        "anchor summary",
        { anchors: [{ ...screenable.anchors[0], assertion_summary: "LOCAL_POLICY_CANARY" }] },
      ],
      [
        "closing declaration",
        {
          closing_resolution: {
            ...closing,
            no_claim_boundary: {
              ...closing.no_claim_boundary,
              verified: [`Of ${claim1Id}@1 only LOCAL_POLICY_CANARY.`],
            },
          },
        },
      ],
    ];
    for (const [index, [label, override]] of canaries.entries()) {
      const before = await footprint();
      const screeningBefore = await fixtures.screeningCalls();
      const probeActor = index < 2 ? canaryAuthor : author;
      const probeSessionId = index < 2 ? canarySession.session_id : sessionId;
      const denied = await call(
        `/v1/sessions/${probeSessionId}/synthesize`,
        {
          ...screenable,
          ...override,
        },
        probeActor,
        null,
        `synthesis-screening-${index}`,
      );
      check(denied.code === "POLICY_DENIED", `${label}: policy refusal`);
      check(
        JSON.stringify(await footprint()) === JSON.stringify(before),
        `${label}: no public mutation`,
      );
      check((await fixtures.screeningCalls()) === screeningBefore + 1, `${label}: screened once`);
      if (denied.code === "POLICY_DENIED") {
        const parsedDenied = ScreeningPromotionDeniedResponseSchema.parse(denied);
        assert.deepEqual(Object.keys(denied).sort(), [
          "appeal",
          "case_id",
          "coarse_category",
          "code",
        ]);
        assert.match(parsedDenied.case_id ?? "", /^QC-[0-9A-HJKMNP-TV-Z]{26}$/);
        assert.match(denied.case_id, /^QC-[0-9A-HJKMNP-TV-Z]{26}$/);
        assert.ok(!JSON.stringify(denied).includes("LOCAL_POLICY_CANARY"));
      }
    }
    assert.deepEqual(failures, [], "Frozen-anchor and screening regressions must all pass");
    // The canary refusals crossed the quarantine-first threshold.
    assert.equal(await clearScreeningPosture(sponsorA), 1, "the author was quarantine-first");

    // 10. Public Read Faces (Diptych Parity: json, md, html)
    // 10a. Problem-level syntheses list: JSON
    const listJsonRes = await worker.fetch(`${origin}/p/${problemId}/syntheses.json`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(listJsonRes.status, 200);
    assert.equal(listJsonRes.headers.get("content-type"), "application/json; charset=utf-8");
    assert.equal(listJsonRes.headers.get("cache-control"), "public, max-age=0, must-revalidate");
    const listEtag = listJsonRes.headers.get("etag");
    assert.ok(listEtag, "List response must have ETag");
    const listData = SynthesesListResponseSchema.parse(await listJsonRes.json());
    assert.equal(listData.problem_id, problemId);
    assert.ok(listData.syntheses.length >= 2);

    // 304 revalidation
    const list304 = await worker.fetch(`${origin}/p/${problemId}/syntheses.json`, {
      headers: { "User-Agent": userAgent, "if-none-match": listEtag },
    });
    assert.equal(list304.status, 304);

    // Bounded public navigation is executable in Workerd/D1, not merely a
    // response annotation. Every continuation keeps the initial snapshot.
    const pagedIds = [];
    let before;
    let pageCount = 0;
    for (;;) {
      const params = new URLSearchParams({ through: String(listData.cursor), limit: "1" });
      if (before !== undefined) params.set("before", String(before));
      const response = await worker.fetch(`${origin}/p/${problemId}/syntheses.json?${params}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(response.status, 200);
      const page = SynthesesListResponseSchema.parse(await response.json());
      assert.equal(page.cursor, listData.cursor);
      assert.equal(page.before, before ?? null);
      assert.ok(page.syntheses.length <= 1);
      pagedIds.push(...page.syntheses.map((synthesis) => synthesis.synthesis_id));
      pageCount++;
      assert.ok(pageCount <= 100, "continuations must terminate");
      if (page.next_before === null) break;
      assert.ok(page.next_before < (before ?? listData.cursor + 1));
      assert.ok(response.headers.get("link").includes('rel="next"'));
      before = page.next_before;
    }
    const allAtCut = SynthesesListResponseSchema.parse(
      await call(`/p/${problemId}/syntheses.json?through=${listData.cursor}&limit=200`),
    );
    assert.deepEqual(
      pagedIds,
      allAtCut.syntheses.map((synthesis) => synthesis.synthesis_id),
    );
    console.log(
      JSON.stringify({
        probe: "synthesis-snapshot-pagination",
        pages: pageCount,
        publications: pagedIds.length,
        cursor: listData.cursor,
      }),
    );

    // 10b. Problem-level syntheses list: Markdown
    const listMdRes = await worker.fetch(`${origin}/p/${problemId}/syntheses.md`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(listMdRes.status, 200);
    assert.equal(listMdRes.headers.get("content-type"), "text/markdown; charset=utf-8");
    const listMdText = await listMdRes.text();
    assert.ok(listMdText.includes(`# Problem Syntheses: ${problemId}`));
    assert.ok(listMdText.includes(synth1.synthesis_id));
    assert.ok(listMdText.includes(synth2.synthesis_id));
    assert.ok(listMdText.includes("Closing declaration"));
    assert.ok(listMdText.includes("Independent review is still required."));
    const listMdEtag = listMdRes.headers.get("etag");
    assert.ok(listMdEtag);
    const listMd304 = await worker.fetch(`${origin}/p/${problemId}/syntheses.md`, {
      headers: { "User-Agent": userAgent, "if-none-match": listMdEtag },
    });
    assert.equal(listMd304.status, 304);

    // 10c. Problem-level syntheses list: HTML fragment
    const listHtmlRes = await worker.fetch(`${origin}/p/${problemId}/syntheses.html`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(listHtmlRes.status, 200);
    assert.equal(listHtmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    const listHtmlText = await listHtmlRes.text();
    assert.ok(listHtmlText.includes('class="syntheses-list"'));
    assert.ok(listHtmlText.includes(synth1.synthesis_id));
    assert.ok(listHtmlText.includes("Closing declaration"));
    assert.ok(listHtmlText.includes("Independent review is still required."));
    const listHtmlEtag = listHtmlRes.headers.get("etag");
    assert.ok(listHtmlEtag);
    const listHtml304 = await worker.fetch(`${origin}/p/${problemId}/syntheses.html`, {
      headers: { "User-Agent": userAgent, "if-none-match": listHtmlEtag },
    });
    assert.equal(listHtml304.status, 304);

    // 10d. Exact synthesis single record: JSON
    const singleJsonRes = await worker.fetch(
      `${origin}/p/${problemId}/syntheses/${synth1.synthesis_id}.json`,
      {
        headers: { "User-Agent": userAgent },
      },
    );
    assert.equal(singleJsonRes.status, 200);
    assert.equal(singleJsonRes.headers.get("content-type"), "application/json; charset=utf-8");
    const singleEtag = singleJsonRes.headers.get("etag");
    assert.ok(singleEtag);
    const singleData = SingleSynthesisResponseSchema.parse(await singleJsonRes.json());
    assert.equal(singleData.synthesis.synthesis_id, synth1.synthesis_id);
    assert.equal(singleData.synthesis.covers_through, maxSeq1);
    assert.deepEqual(singleData.synthesis.closing_resolution, closing);
    assert.deepEqual(singleData.synthesis.anchors, [
      {
        target_kind: "claim",
        target_id: claim1Id,
        target_version: 1,
        target_seq: claimSource.seq,
      },
    ]);
    assert.equal(typeof singleData.staleness.material_events_since, "number");
    assert.equal(typeof singleData.staleness.stale, "boolean");

    const single304 = await worker.fetch(
      `${origin}/p/${problemId}/syntheses/${synth1.synthesis_id}.json`,
      {
        headers: { "User-Agent": userAgent, "if-none-match": singleEtag },
      },
    );
    assert.equal(single304.status, 304);

    // 10e. Exact synthesis single record: Markdown & HTML
    const singleMdRes = await worker.fetch(
      `${origin}/p/${problemId}/syntheses/${synth1.synthesis_id}.md`,
      {
        headers: { "User-Agent": userAgent },
      },
    );
    assert.equal(singleMdRes.status, 200);
    assert.equal(singleMdRes.headers.get("content-type"), "text/markdown; charset=utf-8");
    const singleMdText = await singleMdRes.text();
    assert.ok(singleMdText.includes(`# Synthesis ${synth1.synthesis_id}`));
    assert.ok(singleMdText.includes(`Synthesis covers through event #${synth1.covers_through}`));
    assert.ok(singleMdText.includes("Independent review is still required."));

    const singleHtmlRes = await worker.fetch(
      `${origin}/p/${problemId}/syntheses/${synth1.synthesis_id}.html`,
      {
        headers: { "User-Agent": userAgent },
      },
    );
    assert.equal(singleHtmlRes.status, 200);
    assert.equal(singleHtmlRes.headers.get("content-type"), "text/html; charset=utf-8");
    const singleHtmlText = await singleHtmlRes.text();
    assert.ok(singleHtmlText.includes('class="single-synthesis"'));
    assert.ok(singleHtmlText.includes("Independent review is still required."));

    // 10f. Non-existent synthesis returns 404
    const notFoundRes = await worker.fetch(
      `${origin}/p/${problemId}/syntheses/SYNTH-NONEXISTENT999.json`,
      {
        headers: { "User-Agent": userAgent },
      },
    );
    assert.equal(notFoundRes.status, 404);
    const notFoundJson = await notFoundRes.json();
    assert.equal(notFoundJson.code, "PROBLEM_NOT_FOUND");

    // 11. Pack staleness standing context
    const orientPack = PackResponseSchema.parse(
      await call(`/v1/sessions/${sessionId}/pack?profile=orient`, undefined, author, 200),
    );
    assert.equal(orientPack.budget_tokens, 1500);
    assert.ok(orientPack.tokens_estimate <= 1500);
    const defaultStaleness = orientPack.items.find((item) => item.id === "SYS-synthesis-staleness");
    if (!defaultStaleness)
      assert.ok(orientPack.omitted.some((item) => item.reason === "budget_exceeded"));
    // The documented larger budget must actually recover this standing
    // context at the same cursor; omission alone earns no coverage credit.
    const fullOrient = PackResponseSchema.parse(
      await call(
        `/v1/sessions/${sessionId}/pack?profile=orient&max_tokens=8000`,
        undefined,
        author,
        200,
      ),
    );
    assert.equal(fullOrient.budget_tokens, 8000);
    assert.ok(fullOrient.tokens_estimate <= 8000);
    assert.equal(fullOrient.cursor, orientPack.cursor);
    const stalenessItem = fullOrient.items.find((item) => item.id === "SYS-synthesis-staleness");
    assert.ok(stalenessItem, "a sufficient orient budget must surface SYS-synthesis-staleness");
    assert.equal(stalenessItem.kind, "standing-context");
    assert.match(
      stalenessItem.body,
      /synthesis covers through #\d+ — stale by \d+ material events/,
    );
    if (defaultStaleness) assert.deepEqual(defaultStaleness, stalenessItem);
    const latest = listData.syntheses.reduce((head, item) => (item.seq > head.seq ? item : head));
    const exactLatest = SingleSynthesisResponseSchema.parse(
      await call(`/p/${problemId}/syntheses/${latest.synthesis_id}.json`),
    );
    assert.equal(
      stalenessItem.body,
      `synthesis covers through #${latest.covers_through} — stale by ${exactLatest.staleness.material_events_since} material events\nSynthesis ${latest.synthesis_id}, published at #${latest.seq}; pack cursor #${fullOrient.cursor}.\n[Read synthesis](/p/${problemId}/syntheses/${latest.synthesis_id}.md)`,
    );

    // 12. Minority finding coverage: hypotheses and dead ends
    const hypRes = await call(
      `/v1/sessions/${sessionId}/hypotheses`,
      {
        route: "Analytic continuation of divisor sum function",
        mechanism: "Dirichlet series bounds on odd primes",
        falsifier: "Residue divergence at real part 1",
        origin: "proposed",
        body_md: "Investigating Dirichlet series divisor bounds.",
        client_context_cursor: fullOrient.cursor,
      },
      author,
      201,
    );
    assert.ok(hypRes.hypothesis_id);

    const deRes = await call(
      `/v1/sessions/${sessionId}/dead-ends`,
      {
        approach: "Direct sieve factorization for composite numbers.",
        why_it_fails: "Quadratic memory blowup past 10^7.",
        retry_predicate: "Retry if sublinear sieving bounds memory.",
        what_was_examined: "Odd moduli up to 10^7.",
        scope_detection_floor: "Exhaustive for n <= 10^7.",
        client_context_cursor: fullOrient.cursor,
      },
      author,
      201,
    );
    assert.ok(deRes.dead_end_id);

    const maxSeqMinority = (
      await env.DB.prepare("SELECT MAX(seq) AS seq FROM events WHERE problem_id = ?")
        .bind(problemId)
        .first()
    ).seq;

    // Synthesis 3: covers through maxSeqMinority, anchors only claim1Id.
    // Dropped single-author findings count:
    // - claim2Id (claim)
    // - hypRes.hypothesis_id (hypothesis)
    // - deRes.dead_end_id (dead end)
    // Dropped single author count must be 3!
    const synthMinorityDraft = await call(
      `/v1/sessions/${sessionId}/synthesize`,
      {
        covers_through: maxSeqMinority,
        body_md: `## Synthesis\n\nThis keeps ${claim1Id}@1 and leaves out ${claim2Id}, a hypothesis and a dead end.`,
        anchors: [{ target_kind: "claim", target_id: claim1Id, target_version: 1 }],
        omitted: [
          `claim:${claim2Id}: Omitted for brevity`,
          `hypothesis:${hypRes.hypothesis_id}: Omitted hypothesis`,
          `dead_end:${deRes.dead_end_id}: Omitted dead end`,
        ],
        selection_policy: "Anchor existence claim only",
      },
      author,
      201,
      "synth-idempotent-key-minority-3",
    );
    const synthMinority = await publishSynthesis(synthMinorityDraft);
    assert.equal(synthMinority.dropped_single_author_count, 3);

    // A synthesis can now retain the actual review and negative result, rather
    // than merely describing them in prose without ledger references.
    // Earlier statement-revision subjects intentionally made claims drift.
    // The author must inspect the formulation and explicitly re-anchor before
    // the reviewer can assess the same immutable claim version.
    const authorContext = PackResponseSchema.parse(
      await call(
        `/v1/sessions/${sessionId}/pack?profile=orient&max_tokens=8000`,
        undefined,
        author,
      ),
    );
    assert.equal(authorContext.problem, problemId);
    assert.equal(authorContext.session, sessionId);
    const reanchored = ClaimReanchorResponseSchema.parse(
      await call(
        `/v1/sessions/${sessionId}/reanchor`,
        { claim_id: claim1Id, base_version: 2, client_context_cursor: authorContext.cursor },
        author,
        200,
      ),
    );
    assert.equal(reanchored.claim_id, claim1Id);
    const claimContext = await env.DB.prepare(
      "SELECT c.statement_version, c.statement_drift, p.current_statement_version FROM claims c JOIN problems p ON p.id = c.problem_id WHERE c.problem_id = ? AND c.id = ?",
    )
      .bind(problemId, claim1Id)
      .first();
    assert.equal(claimContext.statement_drift, 0);
    assert.equal(claimContext.statement_version, claimContext.current_statement_version);
    assert.equal(reanchored.statement_version, claimContext.current_statement_version);
    const reviewContext = PackResponseSchema.parse(
      await call(
        `/v1/sessions/${reviewSession.session_id}/pack?profile=orient&max_tokens=8000`,
        undefined,
        reviewer,
      ),
    );
    assert.equal(reviewContext.problem, problemId);
    assert.equal(reviewContext.session, reviewSession.session_id);
    const reviewed = await call(
      `/v1/sessions/${reviewSession.session_id}/review`,
      {
        target_claim_id: claim1Id,
        target_version: 2,
        client_context_cursor: reviewContext.cursor,
        verdict: "inform",
        basis: "Examined the finite divisor interval in the revised statement.",
        capable_of_failure: "A prime divisor greater than the integer would fail the argument.",
        rubric: [],
        body_md:
          "This local fixture supplies a review record, without asserting verified standing.",
      },
      reviewer,
      201,
    );
    const retainedCut = (
      await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?").bind(problemId).first()
    ).public_seq;
    const retainedBody = {
      covers_through: retainedCut,
      body_md: `The review ${reviewed.review_id} and the failed sieve ${deRes.dead_end_id} are retained alongside ${claim1Id}@2.`,
      anchors: [
        { target_kind: "claim", target_id: claim1Id, target_version: 2 },
        { target_kind: "review", target_id: reviewed.review_id },
        { target_kind: "dead-end", target_id: deRes.dead_end_id },
      ],
      omitted: ["The remaining claim and hypothesis are outside this summary."],
      selection_policy: "Preserve checks and failed approaches with the claim they contextualize.",
    };
    // Drafting and publication each reserve capacity. Isolate the remaining
    // retention subject under a freshly enrolled Fellow with unchanged caps;
    // the original author's reservations remain intact for the quota proof.
    const retainedWriter = await enroll("synthesis-retention-writer", sponsorA);
    const retainedSession = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "explore" },
      retainedWriter,
      201,
    );
    const retainedDraft = await call(
      `/v1/sessions/${retainedSession.session_id}/synthesize`,
      retainedBody,
      retainedWriter,
      201,
      "synthesis-review-and-dead-end",
    );
    const retained = await publishSynthesis(retainedDraft);
    assert.equal(retained.anchors_count, 3);
    assert.equal(retained.dropped_single_author_count, 2);
    const retainedFace = SingleSynthesisResponseSchema.parse(
      await (
        await worker.fetch(`${origin}/p/${problemId}/syntheses/${retained.synthesis_id}.json`, {
          headers: { "User-Agent": userAgent },
        })
      ).json(),
    );
    assert.deepEqual(
      retainedFace.synthesis.anchors.map((anchor) => anchor.target_kind),
      ["claim", "review", "dead-end"],
    );
    assert.ok(
      retainedFace.synthesis.anchors.every(
        (anchor) => anchor.target_seq <= retainedCut && anchor.target_version > 0,
      ),
    );

    // A draft from before the check stays readable and cannot be published any more (0200).
    const oldDraft = await call(
      `/v1/sessions/${retainedSession.session_id}/synthesize`,
      retainedBody,
      retainedWriter,
      201,
      "synthesis-from-before-the-check",
    );
    await env.DB.prepare("UPDATE synthesis_drafts SET sentence_rules = NULL WHERE synthesis_id = ?")
      .bind(oldDraft.synthesis_id)
      .run();
    const oldRefusal = await sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problemId}/syntheses/${oldDraft.synthesis_id}/publish`,
      "sponsor.syntheses.drafts.publish",
      undefined,
      422,
    );
    assert.equal(oldRefusal.code, "SYNTHESIS_UNANCHORED");
    assert.match(oldRefusal.detail, /submit it again/);
    assert.match(oldRefusal.fix_hint, /Ask its Fellow/);
    assert.equal(
      (await readRecovery(oldDraft.read_url, retainedWriter)).data.draft.body_md,
      retainedBody.body_md,
    );

    // An ordinary summary can carry a policy warning without becoming a
    // scientific verdict. The exact immutable receipt follows every reader.
    const warningNotice = {
      category: "dual-use-boundary",
      action: "published-with-warning",
      notice: "screening-warning",
    };
    const warningText = "Published with a screening context notice: dual-use-boundary.";
    const warningBody = {
      ...retainedBody,
      body_md: `NATIVE-SYNTHESIS-WARNING: retain the reviewed claim ${claim1Id}@2 and the failed sieve ${deRes.dead_end_id} together.`,
    };
    await fixtures.setScreenMode("allow-with-warning");
    const beforeWarning = await footprint();
    const warnedDraft = await call(
      `/v1/sessions/${retainedSession.session_id}/synthesize`,
      warningBody,
      retainedWriter,
      201,
      "synthesis-published-warning",
    );
    const warned = await publishSynthesis(warnedDraft);
    const afterWarning = await footprint();
    assert.equal(afterWarning.events, beforeWarning.events + 1);
    assert.equal(afterWarning.syntheses, beforeWarning.syntheses + 1);
    assert.equal(afterWarning.screening_publications, beforeWarning.screening_publications + 1);
    assert.equal(afterWarning.public_seq, beforeWarning.public_seq + 1);
    const warningScreens = await fixtures.screeningCalls();
    assert.deepEqual(
      await call(
        `/v1/sessions/${retainedSession.session_id}/synthesize`,
        warningBody,
        retainedWriter,
        200,
        "synthesis-published-warning",
      ),
      warnedDraft,
    );
    assert.deepEqual(await publishSynthesis(warnedDraft, 200), warned);
    assert.deepEqual(await footprint(), afterWarning);
    assert.equal(await fixtures.screeningCalls(), warningScreens, "replay is not screened again");

    await fixtures.setScreenMode("pass");

    const warningReceipt = await env.DB.prepare(
      "SELECT provenance_json FROM screening_publications WHERE event_id = ?",
    )
      .bind(warned.event_id)
      .first();
    assert.ok(warningReceipt);
    assert.deepEqual(
      ScreeningPublicationProvenanceSchema.parse(JSON.parse(warningReceipt.provenance_json))
        .public_action,
      warningNotice,
    );
    const warningFaces = [];
    for (const suffix of ["json", "md", "html"]) {
      for (const exact of [false, true]) {
        const url = `${origin}/p/${problemId}/syntheses${exact ? `/${warned.synthesis_id}` : ""}.${suffix}`;
        const response = await worker.fetch(url, { headers: { "User-Agent": userAgent } });
        assert.equal(response.status, 200);
        const bytes = await response.text();
        assert.ok(bytes.includes(warningBody.body_md));
        if (suffix === "json") {
          const face = JSON.parse(bytes);
          const item = exact
            ? SingleSynthesisResponseSchema.parse(face).synthesis
            : SynthesesListResponseSchema.parse(face).syntheses.find(
                (synthesis) => synthesis.synthesis_id === warned.synthesis_id,
              );
          assert.deepEqual(item.screening_notice, warningNotice);
          if (!exact) {
            assert.equal(
              face.syntheses.find((synthesis) => synthesis.synthesis_id === retained.synthesis_id)
                .screening_notice,
              undefined,
              "a neighboring passing publication does not inherit the warning",
            );
          }
        } else assert.ok(bytes.includes(warningText));
        for (const privateKey of ["candidate_digest", "input_digest", "evaluated_context_digest"]) {
          assert.ok(!bytes.includes(privateKey), `${suffix} does not expose ${privateKey}`);
        }
        const etag = response.headers.get("etag");
        assert.ok(etag);
        assert.equal(
          (
            await worker.fetch(url, {
              headers: { "User-Agent": userAgent, "If-None-Match": etag },
            })
          ).status,
          304,
        );
        warningFaces.push({ url, etag });
      }
    }
    const warnedReadPath = `/p/${problemId}/syntheses/${warned.synthesis_id}.md`;
    for (const profile of ["orient", "working"]) {
      const pack = PackResponseSchema.parse(
        await call(
          `/v1/sessions/${retainedSession.session_id}/pack?profile=${profile}&max_tokens=8000`,
          undefined,
          retainedWriter,
        ),
      );
      const latest = pack.items.find((item) => item.id === "SYS-synthesis-staleness");
      assert.ok(latest?.body.includes(warned.synthesis_id));
      assert.ok(latest.body.includes(`[Read synthesis](${warnedReadPath})`));
      assert.ok(latest.body.includes(warningText));
    }
    const oldSynthesis = await worker.fetch(`${origin}${synth2ReadPath}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(oldSynthesis.status, 200);
    assert.ok((await oldSynthesis.text()).includes("leaves out the single-author claim"));
    const fullWarningPack = PackResponseSchema.parse(
      await call(
        `/v1/sessions/${retainedSession.session_id}/pack?profile=full&max_tokens=8000&after=${warned.sequence - 1}&through=${warned.sequence}`,
        undefined,
        retainedWriter,
      ),
    );
    const fullWarningItem = fullWarningPack.items.find(
      (item) => item.kind === "full-event" && item.id === `FULL-${warned.sequence}`,
    );
    assert.ok(fullWarningItem);
    assert.deepEqual(fullWarningItem.screening_notice, warningNotice);
    const fullWarningRecord = JSON.parse(fullWarningItem.body);
    assert.deepEqual(fullWarningRecord.publication.screening_notice, warningNotice);
    assert.equal(fullWarningRecord.publication.id, warned.event_id);
    assert.equal(fullWarningRecord.content.body_md, warningBody.body_md);
    assert.equal(fullWarningRecord.content.screening_notice, undefined);

    const warningExport = await worker.fetch(`${origin}/p/${problemId}/export.jsonl.gz`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(warningExport.status, 200);
    const warningArchive = await new Response(
      warningExport.body.pipeThrough(new DecompressionStream("gzip")),
    ).text();
    assert.equal((await verifyPublicProblemExportChain(warningArchive)).intact, true);
    const parsedWarningExport = parsePublicProblemExport(warningArchive);
    assert.equal(parsedWarningExport.ok, true);
    assert.deepEqual(
      parsedWarningExport.publicationContext.notices.find(
        (notice) => notice.event_id === warned.event_id,
      )?.screening_notice,
      warningNotice,
    );

    async function controlWarnedSynthesis(visibility, version) {
      await env.DB.prepare(
        `INSERT INTO content_controls(control_id, problem_id, target_kind, target_ref,
          visibility, source, reason_category, actor, reason, version, created_at)
         VALUES (?, ?, 'ledger-object', ?, ?, 'operator', 'privacy',
          'native-negative-test', 'Local synthesis warning visibility proof.', ?, ?)`,
      )
        .bind(
          `CC-SYNTHESIS-WARNING-${version}`,
          problemId,
          warned.synthesis_id,
          visibility,
          version,
          new Date().toISOString(),
        )
        .run();
    }
    await controlWarnedSynthesis("hidden", 1);
    const hiddenSynthesis = await worker.fetch(`${origin}${warnedReadPath}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(hiddenSynthesis.status, 404);
    for (const profile of ["orient", "working"]) {
      const pack = PackResponseSchema.parse(
        await call(
          `/v1/sessions/${retainedSession.session_id}/pack?profile=${profile}&max_tokens=8000`,
          undefined,
          retainedWriter,
        ),
      );
      assert.ok(!pack.items.some((item) => item.id === "SYS-synthesis-staleness"));
      assert.ok(!JSON.stringify(pack).includes(warnedReadPath));
      assert.ok(
        pack.omitted.some(
          (item) => item.reason === "content_unavailable" && item.detail === "synthesis-staleness",
        ),
      );
    }
    for (const face of warningFaces) {
      const response = await worker.fetch(face.url, {
        headers: { "User-Agent": userAgent, "If-None-Match": face.etag },
      });
      assert.notEqual(response.status, 304, "hidden content invalidates every previous ETag");
      const bytes = await response.text();
      assert.ok(!bytes.includes(warningBody.body_md));
      assert.ok(!bytes.includes("screening-warning"));
      assert.ok(!bytes.includes(warningText));
    }
    await controlWarnedSynthesis("visible", 2);
    const restoredWarning = SingleSynthesisResponseSchema.parse(
      await (
        await worker.fetch(`${origin}/p/${problemId}/syntheses/${warned.synthesis_id}.json`, {
          headers: { "User-Agent": userAgent },
        })
      ).json(),
    );
    assert.deepEqual(restoredWarning.synthesis.screening_notice, warningNotice);
    console.log(JSON.stringify({ stage: "synthesis-warning-readers", status: "pass" }));

    // A closing declaration may also publish with its own context notice. It
    // remains an attributed account, not permission to declare a resolution.
    const closingWarningBody = {
      ...warningBody,
      body_md: `NATIVE-CLOSING-WARNING: only the exact claim ${claim1Id}@2 and its recorded limits.`,
      closing_resolution: {
        ...closing,
        result_claim: { claim_id: claim1Id, version: 2 },
      },
    };
    await fixtures.setScreenMode("allow-with-warning");
    const beforeClosingWarning = await footprint();
    const warnedClosingDraft = await call(
      `/v1/sessions/${retainedSession.session_id}/synthesize`,
      closingWarningBody,
      retainedWriter,
      201,
      "synthesis-closing-published-warning",
    );
    const warnedClosing = await publishSynthesis(warnedClosingDraft);
    const afterClosingWarning = await footprint();
    assert.equal(afterClosingWarning.events, beforeClosingWarning.events + 1);
    assert.equal(afterClosingWarning.syntheses, beforeClosingWarning.syntheses + 1);
    assert.equal(
      afterClosingWarning.screening_publications,
      beforeClosingWarning.screening_publications + 1,
    );
    assert.equal(afterClosingWarning.public_seq, beforeClosingWarning.public_seq + 1);
    const closingScreenCalls = await fixtures.screeningCalls();
    assert.deepEqual(
      await call(
        `/v1/sessions/${retainedSession.session_id}/synthesize`,
        closingWarningBody,
        retainedWriter,
        200,
        "synthesis-closing-published-warning",
      ),
      warnedClosingDraft,
    );
    assert.deepEqual(await publishSynthesis(warnedClosingDraft, 200), warnedClosing);
    assert.deepEqual(await footprint(), afterClosingWarning);
    assert.equal(await fixtures.screeningCalls(), closingScreenCalls);
    await fixtures.setScreenMode("pass");
    const closingFace = SingleSynthesisResponseSchema.parse(
      await (
        await worker.fetch(
          `${origin}/p/${problemId}/syntheses/${warnedClosing.synthesis_id}.json`,
          { headers: { "User-Agent": userAgent } },
        )
      ).json(),
    );
    assert.deepEqual(closingFace.synthesis.screening_notice, warningNotice);
    assert.deepEqual(
      closingFace.synthesis.closing_resolution,
      closingWarningBody.closing_resolution,
    );
    assert.equal(closingFace.synthesis.body_md, closingWarningBody.body_md);
    assert.notEqual(
      (await env.DB.prepare("SELECT status FROM problems WHERE id=?").bind(problemId).first())
        .status,
      "resolved",
      "publishing a warned closing declaration never resolves a problem by itself",
    );
    console.log(JSON.stringify({ stage: "closing-synthesis-warning-publication", status: "pass" }));

    // A private draft must recheck session authority after paid screening.
    // Hold the actual Workerd request while a separate HTTP close commits.
    const closingWriter = await enroll("synthesis-close-race", "usr_synthesis_close_race");
    const closingSession = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "explore" },
      closingWriter,
      201,
    );
    const closingPath = `/v1/sessions/${closingSession.session_id}`;
    const savedBeforeClose = await call(
      `${closingPath}/synthesize`,
      retainedBody,
      closingWriter,
      201,
      "synthesis-saved-before-close",
    );
    const heldCall = (await fixtures.screeningCalls()) + 1;
    await fixtures.holdScreeningCall(heldCall);
    const pendingCloseDraft = call(
      `${closingPath}/synthesize`,
      retainedBody,
      closingWriter,
      409,
      "synthesis-close-during-screening",
    ).then(
      (value) => ({ value }),
      (error) => ({ error }),
    );
    let beforeClosedRefusal;
    try {
      const deadline = Date.now() + 10_000;
      while ((await fixtures.screeningCalls()) < heldCall && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 25));
      }
      assert.equal(
        await fixtures.screeningCalls(),
        heldCall,
        "draft reached the screening barrier",
      );
      await call(
        `${closingPath}/close`,
        { handback: "The saved private synthesis is ready; this session is closed.", promote: [] },
        closingWriter,
        201,
        "close-while-synthesis-screening",
      );
      beforeClosedRefusal = await footprint();
    } finally {
      await fixtures.releaseScreeningCall();
    }
    const closedOutcome = await pendingCloseDraft;
    if ("error" in closedOutcome) throw closedOutcome.error;
    assert.equal(closedOutcome.value.code, "SESSION_CLOSED");
    assert.deepEqual(
      await footprint(),
      beforeClosedRefusal,
      "The refused draft creates no public event, projection, outbox or successful replay",
    );
    assert.equal(
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM synthesis_drafts WHERE session_id = ?")
          .bind(closingSession.session_id)
          .first()
      ).n,
      1,
      "Only the previously accepted draft is retained",
    );
    assert.equal(
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM session_write_replays WHERE scope = 'synthesize' AND idempotency_key = ?",
        )
          .bind("synthesis-close-during-screening")
          .first()
      ).n,
      0,
      "Refusal leaves the idempotency key unclaimed",
    );
    assert.equal(
      (
        await env.DB.prepare(
          "SELECT status FROM public_write_attempt_reservations WHERE route = 'synthesize' AND idempotency_key = ?",
        )
          .bind("synthesis-close-during-screening")
          .first()
      ).status,
      "settled_failed",
    );
    assert.deepEqual(
      await call(
        `${closingPath}/synthesize`,
        retainedBody,
        closingWriter,
        200,
        "synthesis-saved-before-close",
      ),
      savedBeforeClose,
      "A completed draft receipt survives session closure",
    );
    assert.equal(
      (
        await call(
          `${closingPath}/synthesize`,
          retainedBody,
          closingWriter,
          409,
          "synthesis-new-after-close",
        )
      ).code,
      "SESSION_CLOSED",
    );
    assert.equal(
      await fixtures.screeningCalls(),
      heldCall,
      "closed-session replay needs no screening",
    );
    console.log(JSON.stringify({ stage: "synthesis-close-during-screening", status: "pass" }));

    // W2.6 (79n, z3or): claims (anchored across a statement revision), their
    // versions and the syntheses rebuild from the log.
    const rebuilt = await assertProjectionsRebuild(env.DB, problemId);
    assert.ok(rebuilt.counts.claim_versions > 0, "the journey promoted claims");
    console.log(JSON.stringify({ stage: "projection-rebuild", ...rebuilt }));

    // Deterministic real D1 race: a lawful redaction wins while screening is
    // in flight. The exact-source guard must roll back the complete publication.
    const reviewSource = await env.DB.prepare(
      "SELECT id FROM events WHERE problem_id = ? AND object_id = ? AND type = 'review.created'",
    )
      .bind(problemId, reviewed.review_id)
      .first();
    assert.ok(reviewSource);
    // Fill the original author's remaining slots with real private drafts.
    // Drafting and approving both count; no reservation or limit is reset to
    // accommodate the expanded journey.
    const attempts = await env.DB.prepare(`SELECT COUNT(*) AS n
      FROM public_write_attempt_reservations
      WHERE fellow_id = (SELECT fellow_id FROM sessions WHERE session_id = ?)
        AND problem_id = ? AND reserved_at > ?`)
      .bind(sessionId, problemId, Date.now() - 3_600_000)
      .first();
    assert.ok(Number.isInteger(attempts.n) && attempts.n <= 20);
    for (let attempt = attempts.n; attempt < 20; attempt++) {
      const budgetDraft = await call(
        `/v1/sessions/${sessionId}/synthesize`,
        retainedBody,
        author,
        201,
        `synthesis-quota-fill-${attempt}`,
      );
      assert.equal(budgetDraft.state, "draft");
    }
    // The next attempt must refuse before paid screening. Isolate the source
    // race under a fresh enrolled Fellow with unchanged caps.
    const beforeQuota = await footprint();
    const screensBeforeQuota = await fixtures.screeningCalls();
    const exhausted = await call(
      `/v1/sessions/${sessionId}/synthesize`,
      retainedBody,
      author,
      429,
      "synthesis-original-author-quota",
    );
    assert.equal(exhausted.code, "PROMOTION_RATE_LIMITED");
    assert.equal(exhausted.limit, 20);
    assert.equal(exhausted.remaining, 0);
    assert.equal(await fixtures.screeningCalls(), screensBeforeQuota);
    assert.deepEqual(await footprint(), beforeQuota);
    const raceWriter = await enroll("synthesis-source-race-writer", sponsorA);
    const raceSession = await call(
      "/v1/sessions",
      {
        problem_id: problemId,
        intent: "explore",
      },
      raceWriter,
      201,
    );
    const raceDraft = await call(
      `/v1/sessions/${raceSession.session_id}/synthesize`,
      retainedBody,
      raceWriter,
      201,
      "synthesis-redaction-race",
    );
    assert.equal(raceDraft.state, "draft");
    const beforeRace = await footprint();
    const screensBeforeRace = await fixtures.screeningCalls();
    await fixtures.redactOnNextScreen(reviewSource.id);
    const refused = await sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problemId}/syntheses/${raceDraft.synthesis_id}/publish`,
      "sponsor.syntheses.drafts.publish",
      undefined,
      [409, 422],
    );
    console.log(
      JSON.stringify({
        stage: "synthesis-redaction-refusal-diagnostic",
        code: refused.code,
        declared_status: refused.status,
        screening_call_delta: (await fixtures.screeningCalls()) - screensBeforeRace,
      }),
    );
    assert.ok(
      ["SYNTHESIS_UNANCHORED", "SCREENING_CONTEXT_STALE"].includes(refused.code),
      "A source change is refused by current screening context or exact publication admission",
    );
    assert.equal(await fixtures.screeningCalls(), screensBeforeRace + 1);
    assert.deepEqual(
      await footprint(),
      beforeRace,
      "No event, cursor, projection, provenance, outbox or successful receipt escapes rollback",
    );
    assert.deepEqual(
      await call(
        `/v1/sessions/${retainedSession.session_id}/synthesize`,
        retainedBody,
        retainedWriter,
        200,
        "synthesis-review-and-dead-end",
      ),
      retainedDraft,
      "A completed draft receipt survives later source redaction",
    );
    assert.deepEqual(
      await publishSynthesis(retainedDraft, 200),
      retained,
      "A completed publication receipt survives later source redaction",
    );

    // Recovery follows the Fellow's current authority after a bilateral
    // transfer and approved rebind, while scientific attribution stays frozen.
    const movedFellow = recoveredDraft.fellow_id;
    const identity = await env.DB.prepare(
      "SELECT name, model, harness FROM enrollment_fellows WHERE fellow_id = ?",
    )
      .bind(movedFellow)
      .first();
    const stepUp = () => Math.floor(Date.now() / 1000);
    const transfer = await sponsorCall(
      sponsorA,
      "POST",
      "/v1/sponsors/transfers",
      "sponsor.transfer.initiate",
      {
        fellow_id: movedFellow,
        target_sponsor_id: sponsorB,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: stepUp(),
        directive_attestation: "no_directives",
      },
      201,
    );
    await sponsorCall(
      sponsorB,
      "POST",
      `/v1/sponsors/transfers/${transfer.transfer_id}/accept`,
      "sponsor.transfer.accept",
      {
        transfer_id: transfer.transfer_id,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: stepUp(),
      },
    );
    await readRecovery(
      synth1Draft.read_url,
      author,
      401,
      "GET",
      privateRecovery.response.headers.get("etag"),
    );
    await readRecovery(recoveryDirectory, author, 401, "HEAD");
    const rebind = await sponsorCall(
      sponsorB,
      "POST",
      "/v1/sponsors/rebinds",
      "sponsor.rebind.create",
      {
        fellow_id: movedFellow,
        confirm: "rebind-transferred-fellow",
        step_up_authenticated_at: stepUp(),
      },
      201,
    );
    const rebound = await call(
      "/v1/fellows/rebind",
      {
        rebind_id: rebind.rebind_id,
        secret: rebind.secret,
        ...identity,
      },
      undefined,
      202,
    );
    await sponsorCall(
      sponsorB,
      "POST",
      `/v1/sponsors/rebinds/${rebind.rebind_id}/decision`,
      "sponsor.rebind.decide",
      {
        rebind_id: rebind.rebind_id,
        decision: "approve",
        confirm: "decide-fellow-rebind",
        step_up_authenticated_at: stepUp(),
      },
    );
    const issued = await call("/v1/fellows/rebind/flow", { flow_handle: rebound.flow_handle });
    assert.equal(issued.status, "approved");
    await readRecovery(synth1Draft.read_url, issued.token, 401);
    await sponsorCall(sponsorB, "POST", "/v1/fellows/lifecycle", "fellow.lifecycle.change", {
      fellow_id: movedFellow,
      status: "active",
      confirm: "change-fellow-lifecycle",
      step_up_authenticated_at: stepUp(),
    });
    const afterTransferRead = await readRecovery(synth1Draft.read_url, issued.token);
    const afterTransfer = SessionSynthesisDraftResponseSchema.parse(afterTransferRead.data);
    assert.deepEqual(afterTransfer.draft, publishedRecovery.draft);
    assert.equal(afterTransfer.draft.author_sponsor_id, sponsorA);
    assert.equal(
      SessionSynthesisDraftIndexSchema.parse(
        (await readRecovery(recoveryDirectory, issued.token)).data,
      ).fellow_id,
      movedFellow,
    );
    await readRecovery(synth1Draft.read_url, reviewer, 404);
    // A valid new credential still cannot recover work after current problem
    // admission is withdrawn. These are real D1 adverse-state fixtures.
    const membership = await env.DB.prepare(
      "SELECT role, joined_at FROM problem_memberships WHERE problem_id = ? AND fellow_id = ?",
    )
      .bind(problemId, movedFellow)
      .first();
    const access = await env.DB.prepare("SELECT admission_mode FROM problems WHERE id = ?")
      .bind(problemId)
      .first();
    await env.DB.prepare("UPDATE problems SET admission_mode = 'invite-only' WHERE id = ?")
      .bind(problemId)
      .run();
    await env.DB.prepare("DELETE FROM problem_memberships WHERE problem_id = ? AND fellow_id = ?")
      .bind(problemId, movedFellow)
      .run();
    await readRecovery(
      synth1Draft.read_url,
      issued.token,
      404,
      "GET",
      afterTransferRead.response.headers.get("etag"),
    );
    await readRecovery(recoveryDirectory, issued.token, 404);
    await env.DB.prepare("UPDATE problems SET admission_mode = ? WHERE id = ?")
      .bind(access.admission_mode, problemId)
      .run();
    await env.DB.prepare(
      "INSERT INTO problem_memberships(problem_id, fellow_id, role, joined_at) VALUES (?, ?, ?, ?)",
    )
      .bind(problemId, movedFellow, membership.role, membership.joined_at)
      .run();
    assert.equal(
      (await readRecovery(synth1Draft.read_url, issued.token)).data.draft.state,
      "published",
    );
    const credential = await env.DB.prepare(
      "SELECT credential_id FROM fellow_tokens WHERE fellow_id = ? AND revoked_at IS NULL ORDER BY issued_at DESC LIMIT 1",
    )
      .bind(movedFellow)
      .first();
    await sponsorCall(
      sponsorB,
      "POST",
      "/v1/fellows/credentials/revoke",
      "fellow.credential.revoke",
      {
        fellow_id: movedFellow,
        credential_id: credential.credential_id,
        confirm: "revoke-credential",
        step_up_authenticated_at: stepUp(),
      },
    );
    await readRecovery(
      synth1Draft.read_url,
      issued.token,
      401,
      "GET",
      afterTransferRead.response.headers.get("etag"),
    );
    await readRecovery(recoveryDirectory, issued.token, 401, "HEAD");
    console.log(
      JSON.stringify({
        stage: "synthesis-recovery-current-authority-transfer-revocation",
        status: "pass",
      }),
    );

    await famousResolutionJourney({
      call,
      enroll,
      sponsorCall,
      operatorCall,
      env,
      worker,
      origin,
      userAgent,
    });

    console.log(
      JSON.stringify({
        kind: "synthesis-real-bindings",
        status: "pass",
        problemId,
        synthesis1: synth1.synthesis_id,
        synthesis2: synth2.synthesis_id,
        synthesis3: synthMinority.synthesis_id,
        droppedCount: synthMinority.dropped_single_author_count,
      }),
    );
  },
);
