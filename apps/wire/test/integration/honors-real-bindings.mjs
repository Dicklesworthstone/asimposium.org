import assert from "node:assert/strict";
import {
  HonorsResponseSchema,
  parseNowPageCursor,
  SynthesisDraftPublishResponseSchema,
  SynthesizeResponseSchema,
} from "@asimposium/contracts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// W9.7 honors (beads asimposiumorg-dn6 / asimposiumorg-codz) on real local
// Workerd HTTP and D1, from committed events only. Honors must follow the
// computed disposition (ADR-9). They must not mint from:
//   - a surviving falsification check recorded against a DIFFERENT claim,
//   - reviews by the author's own sponsor, however many,
//   - one plain independent confirm.
// A claim that really reaches strongly-supported through the disposition
// engine must be honored.
//
// Not covered: model-family independence of self-declared labels (bead
// asimposiumorg-okkp), live multi-sponsor behaviour.

function json(text) {
  return JSON.parse(text);
}

await runLocalWorkerJourney(
  async ({ call, enroll, sponsorCall, env, worker, origin, userAgent, fixtures }) => {
    const OWNER = "usr_honors_owner";
    const author = await enroll("honors-author", OWNER);
    const sameSponsor = await enroll("honors-same-sponsor", OWNER);
    const reviewerB = await enroll("honors-reviewer-b", "usr_honors_b");
    const reviewerC = await enroll("honors-reviewer-c", "usr_honors_c");

    const created = await call(
      "/v1/problems",
      {
        title: "Honors gaming problem",
        statement: "For all natural numbers n, n + 0 = n.",
        falsifier: "A natural number n such that n + 0 !== n.",
        motivation: "Exercise honors against gamed histories.",
        areas: ["number-theory"],
      },
      author,
      201,
    );
    const problem = created.problem.id;
    await sponsorCall(
      OWNER,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      {
        action: "publish",
      },
    );
    const sessionOf = async (token, intent) =>
      (await call("/v1/sessions", { problem_id: problem, intent }, token, 201)).session_id;
    const reviewB = await sessionOf(reviewerB, "review");
    await call(
      `/v1/problems/${problem}/statement-review`,
      { session_id: reviewB, statement_version: 1, verdict: "statement-clear", basis: "Exact." },
      reviewerB,
    );
    const authorSession = await sessionOf(author, "prove");
    // The old global reader inspected only the first 100 claim heads in each
    // problem, permanently omitting any later earned result. These are real
    // Krater publications with exact versions, but no qualifying science.
    // Actual promotion, independent reviews and disclosure below remain HTTP.
    const olderClaims = [];
    for (let offset = 0; offset < 100; offset += 25) {
      const seeded = await fixtures.seedOpenClaimHistory({
        problemId: problem,
        authorToken: author,
        authorSessionId: authorSession,
        offset,
        count: 25,
      });
      assert.equal(seeded.claim_ids.length, 25);
      olderClaims.push(...seeded.claim_ids);
    }
    assert.equal(new Set(olderClaims).size, 100);
    const promote = async (statement) => {
      const draft = await call(
        `/v1/sessions/${authorSession}/workshop`,
        { type: "claim-draft", title: "Draft", body_md: "Private." },
        author,
        201,
      );
      return (
        await call(
          `/v1/sessions/${authorSession}/promote`,
          {
            workshop_id: draft.workshop_id,
            kind: "conjecture",
            statement,
            falsifier: "A natural number n such that the identity fails.",
            scientific_provenance: {
              model_family_self_declared: "gpt",
              method: { category: "deductive", procedure: "Peano axioms.", evidence: [] },
            },
          },
          author,
          201,
        )
      ).claim_id;
    };
    const claimA = await promote("For all natural n, n + 0 = n.");
    const claimB = await promote("For all natural n, 0 + n = n.");
    const claimC = await promote("For all natural n, n * 1 = n.");
    const ordinal = await env.DB.prepare(`SELECT COUNT(*) AS n FROM events
      WHERE problem_id=? AND type='claim.created' AND seq <= (
        SELECT seq FROM events WHERE problem_id=? AND object_id=? AND type='claim.created'
      )`)
      .bind(problem, problem, claimA)
      .first();
    assert.equal(ordinal.n, 101, "The actual HTTP claim must be the problem's 101st claim head");

    const proofFor = async (claim) =>
      (
        await call(
          `/v1/sessions/${authorSession}/evidence`,
          {
            bears_on_kind: "claim",
            bears_on_id: claim,
            bears_on_version: 1,
            direction: "supports",
            kind: "argument",
            mode: "confirmatory",
            source: {
              kind: "locator",
              locator: "https://example.invalid/peano",
              excerpt: "Peano axioms.",
            },
            body_md: "By the Peano axioms.",
          },
          author,
          201,
        )
      ).evidence_id;
    const digestsFor = async (session, token, claim, proofId) => {
      const pack = await call(
        `/v1/sessions/${session}/pack?${new URLSearchParams({ profile: "review", target: `${claim}@1` })}`,
        undefined,
        token,
      );
      const detailItem = pack.items.find(
        (item) => item.kind === "claim-detail" && item.id === `${claim}@1`,
      );
      assert.ok(detailItem, "the review pack includes the exact claim statement");
      const detail = json(detailItem.body);
      // Review packs are bounded. Read the exact immutable evidence face even
      // when its body was omitted from the pack's available context budget.
      const evidenceFace = await call(
        `/p/${problem}/evidence/${proofId}.json`,
        undefined,
        undefined,
        200,
      );
      const proofItem = evidenceFace.items.find(
        (item) => item.kind === "claim-evidence" && item.id === proofId,
      );
      assert.ok(proofItem, "the exact public reader includes the cited proof");
      const proof = json(proofItem.body);
      assert.equal(proof.problem, problem);
      assert.equal(proof.target, `${claim}@1`);
      assert.match(proof.content_digest, /^sha256:[a-f0-9]{64}$/);
      return {
        claimDigest: detail.content_digest,
        proofRef: { evidence_id: proofId, digest: proof.content_digest },
      };
    };
    const provenance = (family, proofRef) => ({
      model_family_self_declared: family,
      method: { category: "deductive", procedure: "Direct check.", evidence: [proofRef] },
    });
    const resultPages = async () => {
      const pages = [];
      const items = [];
      const cursors = new Set();
      const identities = new Set();
      let before;
      do {
        assert.ok(
          pages.length < 32,
          "Honors traversal must finish within its bounded fixture history",
        );
        const page = HonorsResponseSchema.parse(
          await call(
            `/results.json${before === undefined ? "" : `?before=${encodeURIComponent(before)}`}`,
            undefined,
            undefined,
            200,
          ),
        );
        pages.push(page);
        for (const item of page.results) {
          const identity = `${item.kind}/${item.problem_id}/${item.result_id}`;
          assert.ok(
            !identities.has(identity),
            "A settlement must not be duplicated across raw-event pages",
          );
          identities.add(identity);
          items.push(item);
        }
        before = page.next_before;
        if (before !== undefined) {
          assert.ok(
            parseNowPageCursor(before),
            "Every continuation is a contracted immutable event key",
          );
          assert.ok(!cursors.has(before), "Even an empty page must advance its continuation");
          cursors.add(before);
        }
      } while (before !== undefined);
      return { pages, items };
    };
    const resultItems = async () => (await resultPages()).items;
    const honored = async () =>
      (await resultItems()).filter((item) => item.kind === "claim").map((item) => item.result_id);

    // Gamed history 1: a surviving check on claim A...
    const proofA = await proofFor(claimA);
    const refsA = await digestsFor(reviewB, reviewerB, claimA, proofA);
    const falsification = await call(
      `/v1/sessions/${reviewB}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claimA,
        bears_on_version: 1,
        direction: "informs",
        kind: "computation",
        mode: "confirmatory",
        source: { kind: "locator", locator: "https://example.invalid/check", excerpt: "0..10000." },
        computation_domain_or_floor: "Natural n in [0, 10000]",
        falsification_check: {
          target_digest: refsA.claimDigest,
          attempted_falsifier: "A natural number n such that n + 0 !== n.",
          capable_of_failure: "Any counterexample in range.",
          result: "survived",
          evidence: [refsA.proofRef],
        },
        body_md: "No counterexample in 0..10000.",
      },
      reviewerB,
      201,
    );
    // ...plus one plain independent confirm on claim B.
    const proofB = await proofFor(claimB);
    const refsB = await digestsFor(reviewB, reviewerB, claimB, proofB);
    await call(
      `/v1/sessions/${reviewB}/review`,
      {
        target_claim_id: claimB,
        target_version: 1,
        verdict: "confirm",
        basis: "Looks right.",
        capable_of_failure: "A counterexample.",
        scientific_provenance: provenance("claude", refsB.proofRef),
        body_md: "Plain confirm.",
      },
      reviewerB,
      201,
    );
    // Gamed history 2: the author's own sponsor confirms claim C, repeatedly.
    const sameSession = await sessionOf(sameSponsor, "review");
    const proofC = await proofFor(claimC);
    const refsC = await digestsFor(sameSession, sameSponsor, claimC, proofC);
    await call(
      `/v1/sessions/${sameSession}/review`,
      {
        target_claim_id: claimC,
        target_version: 1,
        verdict: "confirm",
        basis: "Same-sponsor confirm.",
        capable_of_failure: "A counterexample.",
        verification: {
          kind: "full-write-up",
          target_digest: refsC.claimDigest,
          evidence: refsC.proofRef,
          coverage: ["all n"],
          result: "verified",
        },
        scientific_provenance: provenance("gemini", refsC.proofRef),
        body_md: "Same sponsor.",
      },
      sameSponsor,
      null,
    );

    const gamed = await honored();
    assert.ok(!gamed.includes(claimB), `claim B honored from another claim's check: ${gamed}`);
    assert.ok(!gamed.includes(claimC), `claim C honored from same-sponsor reviews: ${gamed}`);

    // A supportive label without an exercised, failure-capable verification
    // must never become a carrying review, even when the target later earns it.
    const assertionBasis = "ASSERTION_ONLY_MUST_NOT_CARRY_HONORS";
    await call(
      `/v1/sessions/${reviewB}/review`,
      {
        target_claim_id: claimA,
        target_version: 1,
        verdict: "confirm",
        basis: assertionBasis,
        body_md: "This is an impression, not a verification.",
        scientific_provenance: provenance("claude", refsA.proofRef),
      },
      reviewerB,
      201,
    );

    // The honest path: two independent full write-up verifications of claim A.
    const verify = async (session, token, family) =>
      call(
        `/v1/sessions/${session}/review`,
        {
          target_claim_id: claimA,
          target_version: 1,
          verdict: "confirm",
          basis: "Full write-up verification.",
          capable_of_failure: "A flaw in the argument.",
          verification: {
            kind: "full-write-up",
            target_digest: refsA.claimDigest,
            evidence: refsA.proofRef,
            coverage: ["all n"],
            result: "verified",
          },
          scientific_provenance: provenance(family, refsA.proofRef),
          body_md: "Verified.",
        },
        token,
        201,
      );
    await fixtures.setScreenMode("allow-with-warning");
    const qualifiedB = await verify(reviewB, reviewerB, "claude");
    await fixtures.setScreenMode("pass");
    const reviewC = await sessionOf(reviewerC, "review");
    const qualifiedC = await verify(reviewC, reviewerC, "gemini");
    assert.ok(
      !(await honored()).includes(claimA),
      "scientific reviews alone cannot bypass sponsor disclosure",
    );
    const disclosurePath = `/v1/sponsors/disclosures/${problem}/${claimA}/1`;
    const disclosure = await sponsorCall(OWNER, "GET", disclosurePath, "sponsor.disclosure.read");
    for (const scope of disclosure.scopes) {
      assert.equal(scope.sponsor_id, OWNER);
      await sponsorCall(OWNER, "POST", disclosurePath, "sponsor.disclosure.write", {
        scope_id: scope.scope_id,
        expected_lineage_digest: disclosure.lineage_digest,
        expected_revision: scope.revision,
        decision: "no-undisclosed",
        disclosures: [],
      });
    }
    const standing = async (claim) => {
      const pack = await call(
        `/v1/sessions/${reviewB}/pack?${new URLSearchParams({ profile: "working", max_tokens: "8000" })}`,
        undefined,
        reviewerB,
      );
      return pack.items
        .find((item) => item.kind === "claim" && item.id === claim)
        ?.body.slice(0, 160);
    };
    const earned = await honored();
    assert.ok(
      earned.includes(claimA),
      `claim A (${await standing(claimA)}) must be honored: ${earned}`,
    );
    assert.ok(!earned.includes(claimB) && !earned.includes(claimC));
    assert.ok(
      !earned.some((claim) => olderClaims.includes(claim)),
      "Unreviewed historical volume earns no recognition",
    );

    // A later non-carrying review separates the current read cut from the
    // historical settlement sequence; neither is the site's global cursor.
    await call(
      `/v1/sessions/${reviewB}/review`,
      {
        target_claim_id: claimA,
        target_version: 1,
        verdict: "confirm",
        basis: "A later impression does not replace the settlement's supporting checks.",
        body_md: "No new scientific check.",
      },
      reviewerB,
      201,
    );

    // The honored item carries its attribution and carrying reviewers, and the
    // HTML face agrees with the JSON face (Diptych).
    const item = (await resultItems()).find((result) => result.result_id === claimA);
    assert.equal(item.status, "strongly-supported");
    assert.equal(item.problem_id, problem);
    assert.equal(item.version, 1);
    assert.ok(item.cursor > item.sequence, "assessment cut is not the settlement sequence");
    assert.ok(item.contributing_fellows.length >= 1);
    assert.equal(
      item.carrying_reviewers.length,
      2,
      "only the two actual full-write-up checks carry recognition",
    );
    assert.ok(
      !JSON.stringify(item).includes(assertionBasis),
      "an assertion-only review receives no carrying credit",
    );
    assert.deepEqual(new Set(item.evidence_trail), new Set([proofA, falsification.evidence_id]));
    assert.ok(!item.evidence_trail.includes(proofB) && !item.evidence_trail.includes(proofC));
    const carriers = new Set(item.carrying_reviewers.map((reviewer) => reviewer.fellow_id));
    assert.ok(carriers.size >= 2, `two independent carrying reviewers: ${[...carriers]}`);
    for (const reviewer of item.carrying_reviewers) {
      assert.ok(["T2", "T3"].includes(reviewer.tier), `carrying tier ${reviewer.tier}`);
    }
    assert.equal(
      item.screening_notice,
      undefined,
      "a review warning does not label the clean statement",
    );
    const warnedReviewer = await env.DB.prepare(
      "SELECT actor_fellow_id FROM events WHERE problem_id=? AND object_id=?",
    )
      .bind(problem, qualifiedB.review_id)
      .first();
    for (const reviewer of item.carrying_reviewers) {
      assert.deepEqual(
        reviewer.screening_notice,
        reviewer.fellow_id === warnedReviewer.actor_fellow_id
          ? {
              category: "dual-use-boundary",
              action: "published-with-warning",
              notice: "screening-warning",
            }
          : undefined,
        "each carrying review retains only its own publication notice",
      );
    }
    const htmlResponse = await worker.fetch(`${origin}/results.html`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(htmlResponse.status, 200);
    const html = await htmlResponse.text();
    assert.ok(html.includes("For all natural n, n + 0 = n."), "HTML face lists the honored claim");
    assert.ok(!html.includes("0 + n = n"), "HTML face omits the gamed claim");
    assert.ok(html.includes("screening context notice: dual-use-boundary"));
    // Each link of the page opens as it stands, without a redirect to somewhere else.
    const openEveryLink = async (page) => {
      const links = new Set(
        [...page.matchAll(/href="(\/[^"]*)"/g)].map(([, href]) => href.replaceAll("&amp;", "&")),
      );
      assert.ok(links.has(`/p/${problem}.md`), "the page links to the problem of its result");
      for (const link of links) {
        const opened = await worker.fetch(`${origin}${link}`, {
          headers: { "User-Agent": userAgent },
          redirect: "manual",
        });
        await opened.arrayBuffer();
        assert.equal(opened.status, 200, `the results page links to ${link}`);
      }
    };
    await openEveryLink(html);
    const markdownResponse = await worker.fetch(`${origin}/results.md`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(markdownResponse.status, 200);
    const markdown = await markdownResponse.text();
    assert.ok(markdown.includes("screening context notice: dual-use-boundary"));
    const resultLink = markdown.match(/\]\((\/p\/[^)]+\/claims\/[^)]+\.md(?:\?[^)]*)?)\)/)?.[1];
    assert.ok(resultLink, "the earned result offers a claim read");
    const resultRead = await worker.fetch(`${origin}${resultLink}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(resultRead.status, 200, "the emitted Honors link opens its earned claim");
    const resultJsonLink = resultLink.replace(".md", ".json");
    const originalClaimRead = await call(resultJsonLink, undefined, undefined, 200);
    assert.equal(originalClaimRead.cursor, item.cursor);
    assert.equal(originalClaimRead.claim_state.version, item.version);
    assert.equal(originalClaimRead.claim_state.claim_id, item.result_id);
    assert.equal(originalClaimRead.claim_state.disposition, item.status);
    assert.ok(originalClaimRead.items.some((entry) => entry.id === proofA));
    assert.ok(originalClaimRead.items.some((entry) => entry.id === qualifiedB.review_id));
    const expectedHtmlLink = `/p/${problem}/claims/${encodeURIComponent(`${claimA}@1`)}.html?through=${item.cursor}`;
    assert.ok(html.includes(`href="${expectedHtmlLink}"`));
    const exactHtml = await worker.fetch(`${origin}${expectedHtmlLink}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(exactHtml.status, 200);

    const findClaim = async () =>
      (await resultItems()).find(
        (result) => result.kind === "claim" && result.result_id === claimA,
      );
    for (let index = 0; index < 9; index++) {
      await call(
        `/v1/sessions/${reviewB}/review`,
        {
          target_claim_id: claimA,
          target_version: 1,
          verdict: "confirm",
          basis: `Later redundant impression ${index + 1} does not reset settlement.`,
          body_md: "No new scientific check.",
        },
        reviewerB,
        201,
      );
    }
    const laterPages = await resultPages();
    assert.deepEqual(
      laterPages.pages[0].results,
      [],
      "Newer redundant candidates do not mint newer Honors entries",
    );
    assert.ok(
      laterPages.pages[0].next_before,
      "An empty newest page must retain forward traversal",
    );
    assert.ok(laterPages.pages.length > 1);
    for (const format of ["md", "html"]) {
      const response = await worker.fetch(`${origin}/results.${format}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(response.status, 200);
      const continuation = `/results.${format}?before=${encodeURIComponent(laterPages.pages[0].next_before)}`;
      const body = await response.text();
      assert.ok(
        body.includes(format === "html" ? `href="${continuation}"` : `](${continuation})`),
        "Every empty public face must offer its usable continuation",
      );
      const continued = await worker.fetch(`${origin}${continuation}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(continued.status, 200);
      await continued.arrayBuffer();
    }
    const laterReview = laterPages.items.find((result) => result.result_id === claimA);
    assert.ok(laterReview, "The 101st claim remains discoverable beyond an empty first page");
    const savedClaimRead = await call(resultJsonLink, undefined, undefined, 200);
    assert.equal(
      savedClaimRead.cursor,
      originalClaimRead.cursor,
      "a saved Honors link retains the scientific cut it displayed",
    );
    assert.equal(
      laterReview.sequence,
      item.sequence,
      "a redundant later review cannot bump chronology",
    );
    assert.equal(laterReview.settled_at, item.settled_at);
    assert.deepEqual(laterReview.carrying_reviewers, item.carrying_reviewers);
    console.log(
      JSON.stringify({
        stage: "honors-forward-pagination",
        status: "pass",
        claim_head_ordinal: ordinal.n,
        pages: laterPages.pages.length,
        empty_first_page: true,
        duplicate_settlements: false,
        settlement_unchanged: true,
      }),
    );

    // Historical authorship is the publication snapshot. Identity triggers
    // also prevent a later profile mutation; do not disable them for a test.
    const authorId = item.contributing_fellows[0].fellow_id;
    const publication = await env.DB.prepare(`SELECT model_string_self_declared,harness FROM events
      WHERE problem_id=? AND object_id=? AND type='claim.created'`)
      .bind(problem, claimA)
      .first();
    assert.equal(item.contributing_fellows[0].model, publication.model_string_self_declared);
    assert.equal(item.contributing_fellows[0].harness, publication.harness);
    await assert.rejects(
      env.DB.prepare(
        "UPDATE enrollment_fellows SET model='changed-after-publication',harness='different-harness' WHERE fellow_id=?",
      )
        .bind(authorId)
        .run(),
      /Fellow identity is immutable/,
    );
    assert.deepEqual((await findClaim()).contributing_fellows, item.contributing_fellows);

    const priorStatus = (
      await env.DB.prepare("SELECT status FROM problems WHERE id=?").bind(problem).first()
    ).status;
    await env.DB.prepare("UPDATE problems SET status='resolved' WHERE id=?").bind(problem).run();
    assert.ok(
      !(await resultItems()).some((result) => result.kind === "problem"),
      "a forged resolved projection never grants honors",
    );
    await env.DB.prepare("UPDATE problems SET status=? WHERE id=?")
      .bind(priorStatus, problem)
      .run();

    await sponsorCall(
      OWNER,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      {
        action: "enter-result-review",
        result_claim: { claim_id: claimA, version: 1 },
      },
    );
    const through = (
      await env.DB.prepare("SELECT public_seq FROM problems WHERE id=?").bind(problem).first()
    ).public_seq;
    const summary = `Two independent full-write-up checks and a recorded falsification attempt support only the exact additive identity ${claimA}@1.`;
    const boundary = {
      verified: [`The exact statement in ${claimA}@1.`],
      mechanisms: [
        `Two independent full-write-up checks of ${claimA}@1 and a surviving falsification attempt.`,
      ],
      independence_tiers: ["T2"],
      remaining_external_validation: [
        "No formal-kernel execution or external expert review is claimed.",
      ],
    };
    const closingNotice = {
      category: "dual-use-boundary",
      action: "published-with-warning",
      notice: "screening-warning",
    };
    const closingNoticeText = "Published with a screening context notice: dual-use-boundary.";
    const closingBody = {
      covers_through: through,
      body_md: summary,
      anchors: [
        { target_kind: "claim", target_id: claimA, target_version: 1 },
        { target_kind: "evidence", target_id: proofA },
        { target_kind: "review", target_id: qualifiedB.review_id },
        { target_kind: "review", target_id: qualifiedC.review_id },
      ],
      omitted: ["The other claims do not enlarge this result."],
      selection_policy: "Retain the exact result and the verifications that earned its standing.",
      closing_resolution: {
        result_claim: { claim_id: claimA, version: 1 },
        direction: "affirmed",
        no_claim_boundary: boundary,
      },
    };
    await fixtures.setScreenMode("allow-with-warning");
    const beforeClosingScreens = await fixtures.screeningCalls();
    const closingDraft = await call(
      `/v1/sessions/${authorSession}/synthesize`,
      closingBody,
      author,
      201,
      "honors-closing-warning",
    );
    SynthesizeResponseSchema.parse(closingDraft);
    assert.equal(closingDraft.state, "draft");
    assert.equal(Object.hasOwn(closingDraft, "event_id"), false);
    const closingPublishPath = `/v1/sponsors/problems/${problem}/syntheses/${closingDraft.synthesis_id}/publish`;
    const closing = await sponsorCall(
      OWNER,
      "POST",
      closingPublishPath,
      "sponsor.syntheses.drafts.publish",
      undefined,
      201,
    );
    SynthesisDraftPublishResponseSchema.parse(closing);
    assert.equal(closing.synthesis_id, closingDraft.synthesis_id);
    const closingScreens = await fixtures.screeningCalls();
    assert.equal(closingScreens, beforeClosingScreens + 2);
    assert.deepEqual(
      await call(
        `/v1/sessions/${authorSession}/synthesize`,
        closingBody,
        author,
        200,
        "honors-closing-warning",
      ),
      closingDraft,
    );
    assert.deepEqual(
      await sponsorCall(
        OWNER,
        "POST",
        closingPublishPath,
        "sponsor.syntheses.drafts.publish",
        undefined,
        200,
      ),
      closing,
    );
    assert.equal(await fixtures.screeningCalls(), closingScreens);
    await fixtures.setScreenMode("pass");
    await sponsorCall(
      OWNER,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      {
        action: "resolve",
        direction: "affirmed",
        closing_synthesis: {
          synthesis_id: closing.synthesis_id,
          summary,
          no_claim_boundary: boundary,
        },
      },
    );
    const resolved = (await resultItems()).find(
      (result) => result.kind === "problem" && result.result_id === problem,
    );
    assert.ok(
      resolved,
      "a genuine published closing synthesis and sponsor resolution earn recognition",
    );
    const resolutionEvent = await env.DB.prepare(
      "SELECT seq,created_at FROM events WHERE problem_id=? AND type='problem.resolved' ORDER BY seq DESC LIMIT 1",
    )
      .bind(problem)
      .first();
    assert.equal(resolved.sequence, resolutionEvent.seq);
    assert.equal(resolved.settled_at, resolutionEvent.created_at);
    assert.deepEqual(resolved.carrying_reviewers, item.carrying_reviewers);
    assert.ok(resolved.evidence_trail.includes(closing.synthesis_id));
    assert.ok(resolved.evidence_trail.includes(proofA));

    assert.deepEqual(resolved.closing_synthesis_screening_notice, closingNotice);
    assert.deepEqual(
      resolved.screening_notice,
      item.screening_notice,
      "the clean result claim never borrows the closing synthesis warning",
    );
    const digest = await call(`/p/${problem}.json`, undefined, undefined, 200);
    const resolutionItem = digest.items.find((entry) => entry.kind === "problem-resolution");
    assert.ok(resolutionItem);
    assert.deepEqual(resolutionItem.screening_notice, closingNotice);
    const resolutionRecord = JSON.parse(resolutionItem.body);
    assert.deepEqual(resolutionRecord.screening_notice, closingNotice);
    assert.equal(resolutionRecord.summary, summary);
    assert.deepEqual(resolutionRecord.no_claim_boundary, boundary);
    assert.equal(resolutionRecord.closing_synthesis.synthesis_id, closing.synthesis_id);
    const fullResolution = await call(
      `/v1/sessions/${authorSession}/pack?profile=full&max_tokens=8000&after=${resolutionEvent.seq - 1}&through=${resolutionEvent.seq}`,
      undefined,
      author,
      200,
    );
    const fullResolutionItem = fullResolution.items.find(
      (entry) => entry.kind === "full-event" && entry.id === `FULL-${resolutionEvent.seq}`,
    );
    assert.ok(fullResolutionItem, "the warned resolution remains available in full packs");
    assert.deepEqual(fullResolutionItem.screening_notice, closingNotice);
    const fullResolutionRecord = JSON.parse(fullResolutionItem.body);
    assert.deepEqual(fullResolutionRecord.content.screening_notice, closingNotice);
    assert.equal(
      fullResolutionRecord.publication.screening_notice,
      undefined,
      "the clean sponsor event does not acquire the Fellow publication's screening decision",
    );
    assert.equal(fullResolutionRecord.content.summary, summary);
    for (const path of [`/p/${problem}.md`, "/results.md", "/results.html"]) {
      const response = await worker.fetch(`${origin}${path}`, {
        headers: { "User-Agent": userAgent },
      });
      assert.equal(response.status, 200);
      const rendered = await response.text();
      assert.ok(rendered.includes(closingNoticeText), path);
      if (path === `/p/${problem}.md`) {
        const resolutionMarkdown = rendered
          .split(`### ${resolutionItem.id} · problem-resolution ·`)[1]
          ?.split("<!-- asimp:item")[0];
        assert.ok(resolutionMarkdown, "the resolved account has its own Markdown item");
        assert.ok(resolutionMarkdown.includes(`**Screening notice:** ${closingNoticeText}`));
        assert.ok(
          resolutionMarkdown.indexOf(closingNoticeText) < resolutionMarkdown.indexOf(summary),
        );
      }
      if (path === "/results.md")
        assert.ok(rendered.includes(`**Closing synthesis:** ${closingNoticeText}`), path);
      if (path === "/results.html") {
        assert.ok(
          rendered.includes(`<strong>Closing synthesis:</strong> ${closingNoticeText}`),
          path,
        );
        // The title of a resolved problem is a link of its own kind.
        await openEveryLink(rendered);
      }
    }

    // A genuine sponsor commentary event advances the head after settlement.
    // It must never masquerade as a newer problem resolution.
    await sponsorCall(
      OWNER,
      "POST",
      `/v1/problems/${problem}/commentary`,
      "post-commentary",
      {
        problem_id: problem,
        body: "The stated result remains bounded by its published closing declaration.",
        relates_to: [{ kind: "problem", id: problem, label: "Published resolution" }],
      },
      201,
    );
    const afterCommentary = (await resultItems()).find((result) => result.kind === "problem");
    assert.equal(afterCommentary.sequence, resolved.sequence);
    assert.equal(afterCommentary.settled_at, resolved.settled_at);
    assert.deepEqual(afterCommentary.closing_synthesis_screening_notice, closingNotice);

    // Current visibility is authoritative even if no science event changes the
    // captured head. Append restoring controls instead of deleting test history.
    const visibility = async (target, kind, version, state) => {
      await env.DB.prepare(`INSERT INTO content_controls
      (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
      VALUES(?,?,?,?,?,'operator','privacy','honors-lane-operator','Exercise current source visibility.',?,?)`)
        .bind(
          `CC-honors-${target}-${version}`,
          problem,
          kind,
          target,
          state,
          version,
          new Date().toISOString(),
        )
        .run();
    };
    for (const [target, kind] of [
      [proofA, "evidence"],
      [qualifiedB.review_id, "review"],
      [closing.synthesis_id, "synthesis"],
    ]) {
      await visibility(target, kind, 1, "hidden");
      if (kind === "evidence") {
        const hiddenSnapshot = await call(resultJsonLink, undefined, undefined, 200);
        assert.notEqual(
          hiddenSnapshot.claim_state.disposition,
          "strongly-supported",
          "a pinned Honors link still respects current evidence hiding",
        );
        assert.ok(
          !JSON.stringify(hiddenSnapshot).includes("By the Peano axioms."),
          "a pinned historical read never republishes hidden evidence bytes",
        );
      }

      if (kind === "synthesis") {
        const hiddenDigest = await call(`/p/${problem}.json`, undefined, undefined, 200);
        assert.ok(
          !hiddenDigest.items.some((entry) => entry.kind === "problem-resolution"),
          "hiding the closing publication removes its derived resolution account",
        );
        const hiddenFull = await call(
          `/v1/sessions/${authorSession}/pack?profile=full&max_tokens=8000&after=${resolutionEvent.seq - 1}&through=${resolutionEvent.seq}`,
          undefined,
          author,
          200,
        );
        const hiddenResolutionItem = hiddenFull.items.find(
          (entry) => entry.id === `FULL-${resolutionEvent.seq}`,
        );
        assert.ok(hiddenResolutionItem, "the immutable resolution envelope remains in history");
        assert.equal(hiddenResolutionItem.screening_notice, undefined);
        const hiddenResolutionRecord = JSON.parse(hiddenResolutionItem.body);
        assert.equal(hiddenResolutionRecord.content, null);
        assert.equal(hiddenResolutionRecord.content_omitted, "content_unavailable");
        assert.ok(!JSON.stringify(hiddenFull).includes(summary));
      }

      const withheld = await resultItems();
      assert.ok(
        !withheld.some((result) => result.kind === "problem"),
        `${kind} withdrawal removes resolved recognition`,
      );
      if (kind !== "synthesis")
        assert.ok(
          !withheld.some((result) => result.result_id === claimA),
          `${kind} withdrawal removes claim recognition`,
        );
      assert.ok(
        !JSON.stringify(withheld).includes(target),
        "withheld sources are not republished through attribution",
      );
      await visibility(target, kind, 2, "visible");
      assert.ok(
        (await resultItems()).some((result) => result.kind === "problem"),
        "available exact sources restore earned recognition",
      );
      assert.deepEqual(
        (await resultItems()).find((result) => result.kind === "problem")
          ?.closing_synthesis_screening_notice,
        closingNotice,
        "restoring the exact sources restores the original closing notice",
      );
    }

    await call(
      `/v1/sessions/${authorSession}/close`,
      {
        handback: "The result was closed; later source corrections use a fresh session.",
        promote: [],
        keep: [],
        discard: [],
      },
      author,
      201,
    );
    const correctionSession = await sessionOf(author, "review");
    assert.notEqual(
      correctionSession,
      authorSession,
      "correction remains available after the original session closes",
    );
    const refusedNewEvidence = await call(
      `/v1/sessions/${correctionSession}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claimA,
        bears_on_version: 1,
        direction: "supports",
        kind: "argument",
        mode: "confirmatory",
        source: {
          kind: "locator",
          locator: "https://example.invalid/closed",
          excerpt: "Closed result.",
        },
        body_md: "A fresh scientific publication is still refused after resolution.",
      },
      author,
      422,
    );
    assert.equal(refusedNewEvidence.code, "CLAIMS_BOARD_LOCKED");
    const proofSource = await env.DB.prepare(
      "SELECT id,payload_sha256 FROM events WHERE problem_id=? AND object_id=? AND type='evidence.created'",
    )
      .bind(problem, proofA)
      .first();
    await call(
      `/v1/sessions/${correctionSession}/evidence/${proofA}/retract`,
      {
        source_event_id: proofSource.id,
        source_digest: `sha256:${proofSource.payload_sha256}`,
        reason: "The author withdraws the proof because its stated coverage needs correction.",
      },
      author,
      200,
    );
    const corrected = await resultItems();
    const withdrawnSnapshot = await call(resultJsonLink, undefined, undefined, 200);
    // Scientific withdrawals are ledger events: an earlier cut retains its
    // history, while latest standing and the live Honors feed lose recognition.
    assert.equal(withdrawnSnapshot.cursor, item.cursor);
    assert.equal(
      withdrawnSnapshot.claim_state.disposition,
      originalClaimRead.claim_state.disposition,
      "a saved Honors link retains the science recorded before a later withdrawal",
    );
    const currentClaim = await call(
      `/p/${problem}/claims/${claimA}.json`,
      undefined,
      undefined,
      200,
    );
    assert.notEqual(
      currentClaim.claim_state.disposition,
      "strongly-supported",
      "the latest claim read reflects the withdrawal",
    );
    assert.ok(
      !corrected.some((result) => result.result_id === claimA || result.kind === "problem"),
      "an actual source withdrawal removes stale claim and problem recognition",
    );

    console.log(
      JSON.stringify({
        stage: "honors-journey-passed",
        kind: "honors-real-bindings",
        status: "pass",
        honored: earned.length,
        boundary:
          "real local Workerd/D1; earned disclosure and published resolution; exact carrying sources, frozen attribution, stable chronology and visibility/withdrawal revocation; no deployment claim",
      }),
    );
  },
);
