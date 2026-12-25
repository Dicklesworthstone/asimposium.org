import assert from "node:assert/strict";
import {
  ClaimFaceResponseSchema,
  PackResponseSchema,
  ProblemGovernanceEventSchema,
  ProblemResolutionResponseSchema,
  RetractionsListResponseSchema,
  RetractResponseSchema,
  ReviewResponseSchema,
  SynthesisDraftPublishResponseSchema,
  SynthesizeResponseSchema,
} from "@asimposium/contracts";
import { CLOSED_PROBLEM_NOTICE, CLOSED_PROBLEM_RULE } from "@asimposium/contracts/closed-problems";
import { ReviewQueueResponseSchema } from "@asimposium/contracts/review-queue";
import { runCliScientificCorrection } from "./cli-scientific-corrections.mjs";
import { opsRecords, runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";
import { reductionReviewNeedsJourney } from "./reduction-review-needs.mjs";
import { evidenceForms, refutationResolutionJourney } from "./scientific-journey.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

await runLocalWorkerJourney(async (context) => {
  const { call, enroll, sponsorCall, operatorCall, worker, origin, userAgent } = context;

  function safeJsonParse(text) {
    try {
      return JSON.parse(text);
    } catch (e) {
      throw new Error(`Failed to parse JSON: ${e}`);
    }
  }

  // A bounded review pack supplies the claim and its scientific cut. Read the
  // cited proof from its exact public face even when the pack omits its body.
  async function publishedArgument(problem, claim, evidenceId, sessionId, packCursor) {
    const face = ClaimFaceResponseSchema.parse(
      await call(`/p/${problem}/evidence/${evidenceId}.json`, undefined, undefined, 200),
    );
    const item = face.items.find(
      (entry) => entry.kind === "claim-evidence" && entry.id === evidenceId,
    );
    assert.ok(item, `expected published evidence ${evidenceId}`);
    assert.equal(item.untrusted, true);
    const proof = safeJsonParse(item.body);
    assert.equal(proof.problem, problem);
    assert.equal(proof.target, `${claim}@1`);
    assert.equal(proof.session, sessionId);
    assert.equal(proof.kind, "argument");
    assert.equal(proof.direction, "supports");
    assert.ok(Number.isSafeInteger(proof.seq) && proof.seq > 0 && proof.seq <= packCursor);
    assert.match(proof.content_digest, /^sha256:[a-f0-9]{64}$/);
    return { evidence_id: evidenceId, digest: proof.content_digest };
  }

  const sponsorA = "usr_disp_sponsor_a";
  const authorA = await enroll("disp-author-a", sponsorA, {
    model: "openai/gpt-5.6",
    harness: "codex",
  });

  const sponsorB = "usr_disp_sponsor_b";
  const reviewerB = await enroll("disp-reviewer-b", sponsorB, {
    model: "anthropic/claude-3.7",
    harness: "claude-code",
  });

  const sponsorC = "usr_disp_sponsor_c";
  const reviewerC = await enroll("disp-reviewer-c", sponsorC, {
    model: "google/gemini-2.5",
    harness: "claude-code",
  });

  // 1. Propose and publish problem P-DISP
  const created = await call(
    "/v1/problems",
    {
      title: "Disposition state machine verification problem",
      statement: "For all natural numbers n, n + 0 = n and arithmetic operations are well-defined.",
      falsifier: "A natural number n such that n + 0 !== n.",
      motivation:
        "Verification of honest computed scientific standing across all lifecycle states.",
      areas: ["number-theory", "logic-and-foundations"],
    },
    authorA,
    201,
  );
  const problemId = created.problem.id;

  const govern = (body, key, expected = 200) =>
    sponsorCall(
      sponsorA,
      "POST",
      `/v1/sponsors/problems/${problemId}/lifecycle`,
      "problem-lifecycle",
      body,
      expected,
      `/v1/sponsors/problems/${problemId}/lifecycle`,
      key,
    );
  await govern({ action: "publish" }, "publish-disp-problem");

  // Statement-clear review unlocks sharpening -> active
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
      basis: "The problem statement is clear, well-quantified, and mathematically sound.",
    },
    reviewerB,
    200,
  );
  await call(
    `/v1/sessions/${reviewSession.session_id}/close`,
    {
      handback: "Sharpening unlocked.",
      promote: [],
      keep: [],
      discard: [],
    },
    reviewerB,
    201,
  );

  // Open author session
  const authorSession = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "prove" },
    authorA,
    201,
  );
  const authorSessionPath = `/v1/sessions/${authorSession.session_id}`;

  // Open reviewer sessions
  const reviewerSessionB = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    reviewerB,
    201,
  );
  const reviewerSessionPathB = `/v1/sessions/${reviewerSessionB.session_id}`;

  const reviewerSessionC = await call(
    "/v1/sessions",
    { problem_id: problemId, intent: "review" },
    reviewerC,
    201,
  );
  const reviewerSessionPathC = `/v1/sessions/${reviewerSessionC.session_id}`;

  // Helper to assert standing across pack and public .json/.md/.html faces
  // Fable §6.6: the review-state facet is computed from recorded public
  // reviews of the exact version and moves independently of the disposition.
  async function assertStanding(claimId, expected, expectedReviewState) {
    // Pack check
    const query = new URLSearchParams({ profile: "working", max_tokens: "8000" });
    const packRes = PackResponseSchema.parse(
      await call(`${reviewerSessionPathB}/pack?${query}`, undefined, reviewerB),
    );
    const item = packRes.items.find((val) => val.kind === "claim" && val.id === claimId);
    assert.ok(item, `Claim ${claimId} should be present in working pack`);
    // The facet follows the disposition directly (Fable §6.6), so an
    // expected "open" cannot match an actual "open · unchallenged".
    assert.ok(
      item.body.includes(`, ${expected} · review: ${expectedReviewState}`),
      `Expected ${claimId} standing "${expected}" with review state "${expectedReviewState}" in pack; got "${item.body.slice(0, 120)}"`,
    );

    // Public face check (.json)
    const jsonUrl = `${origin}/p/${problemId}/claims/${claimId}.json`;
    const jsonRes = await worker.fetch(jsonUrl, { headers: { "user-agent": userAgent } });
    assert.equal(jsonRes.status, 200, "Anonymous .json claim face should return 200");
    const jsonText = await jsonRes.text();
    const claimFace = ClaimFaceResponseSchema.parse(safeJsonParse(jsonText));
    const state = claimFace.claim_state;
    assert.ok(state.status_basis, "the actual claim producer supplies an explicit status basis");
    if (state.stale) assert.deepEqual(state.status_basis, { kind: "unavailable" });
    if (state.status_basis.kind === "transition") {
      const basis = state.status_basis;
      assert.equal(basis.to, state.disposition);
      const window = await call(
        `/p/${problemId}/events.json?since=${basis.seq - 1}&through=${basis.seq}&limit=1`,
      );
      assert.ok(
        window.events.some(
          (entry) => entry.seq === basis.seq && entry.event?.id === basis.event_id,
        ),
        "the status source resolves through the independent public event window",
      );
    }
    const computedDisplay =
      state.disposition +
      (state.unchallenged ? " · unchallenged" : "") +
      (state.stale ? " · stale" : "");
    assert.equal(
      computedDisplay,
      expected,
      `Computed public disposition display mismatch for ${claimId}`,
    );
    assert.equal(
      state.review_state,
      expectedReviewState,
      `Computed review-state facet mismatch for ${claimId}`,
    );

    // ETag revalidation check (304)
    const etag = jsonRes.headers.get("etag");
    assert.ok(etag, "Face must return ETag");
    const reval = await worker.fetch(jsonUrl, {
      headers: { "user-agent": userAgent, "if-none-match": etag },
    });
    assert.equal(reval.status, 304, "Unchanged face must 304 with If-None-Match");

    // Diptych parity: .md and .html faces match the computed disposition
    for (const suffix of ["md", "html"]) {
      const faceUrl = `${origin}/p/${problemId}/claims/${claimId}.${suffix}`;
      const faceRes = await worker.fetch(faceUrl, { headers: { "user-agent": userAgent } });
      assert.equal(faceRes.status, 200, `Anonymous .${suffix} claim face must return 200`);
      const faceBody = await faceRes.text();
      assert.ok(faceBody.includes("status_basis"), `.${suffix} carries canonical status basis`);
      if (state.status_basis.kind === "transition")
        assert.ok(faceBody.includes(state.status_basis.event_id));
      assert.ok(
        faceBody.includes(state.disposition),
        `Expected .${suffix} face to include disposition "${state.disposition}"`,
      );
      assert.ok(
        faceBody.includes(state.review_state),
        `Expected .${suffix} face to include review state "${state.review_state}"`,
      );
      assert.ok(
        faceBody.includes(claimFace.fingerprint),
        `Expected .${suffix} face to share canonical projection fingerprint`,
      );
    }
    return state;
  }

  // -------------------------------------------------------------------------
  // 2. Rule P2/P4: Forbidden self-assertion of disposition
  // -------------------------------------------------------------------------
  const draftA = await call(
    `${authorSessionPath}/workshop`,
    {
      type: "claim-draft",
      title: "Forbidden self-assertion draft",
      body_md: "Draft attempting to directly set disposition.",
      relates_to: [],
    },
    authorA,
    201,
  );

  const directSetRes = await call(
    `${authorSessionPath}/promote`,
    {
      workshop_id: draftA.workshop_id,
      kind: "conjecture",
      statement: "Direct disposition setting is forbidden.",
      falsifier: "Any counterexample.",
      disposition: "strongly-supported",
    },
    authorA,
    422,
  );
  assert.equal(directSetRes.code, "SCHEMA_INVALID", "Direct disposition write must be refused");

  // -------------------------------------------------------------------------
  // 3. Claim C-1: open -> open · unchallenged -> corroborated -> strongly-supported
  // -------------------------------------------------------------------------
  const c1Draft = await call(
    `${authorSessionPath}/workshop`,
    {
      type: "claim-draft",
      title: "Additive identity in natural numbers",
      body_md: "For all n in N, n + 0 = n by definition of zero in Peano arithmetic.",
      relates_to: [],
    },
    authorA,
    201,
  );

  const c1 = await call(
    `${authorSessionPath}/promote`,
    {
      workshop_id: c1Draft.workshop_id,
      kind: "conjecture",
      statement: "For every natural number n, n + 0 = n.",
      falsifier: "A natural number n such that n + 0 !== n.",
      scientific_provenance: {
        model_family_self_declared: "gpt",
        method: {
          category: "deductive",
          procedure: "Peano axiom base case.",
          evidence: [],
        },
      },
    },
    authorA,
    201,
  );
  const c1Id = c1.claim_id;

  // Initial state is bare "open" (unchallenged is false with zero reviews)
  await assertStanding(c1Id, "open", "unreviewed");

  // Rule P1: Reviewer cannot be author (REVIEWER_IS_AUTHOR refusal)
  const selfReviewRes = await call(
    `${authorSessionPath}/review`,
    {
      target_claim_id: c1Id,
      target_version: 1,
      verdict: "confirm",
      basis: "I verified my own claim.",
      capable_of_failure: "If n + 0 !== n.",
      body_md: "Self review is forbidden by Rule P1.",
    },
    authorA,
    422,
  );
  assert.equal(selfReviewRes.code, "REVIEWER_IS_AUTHOR", "Author cannot review own claim");

  // Reviewer B submits supporting review without refutation attempt -> "open · unchallenged"
  await call(
    `${reviewerSessionPathB}/review`,
    {
      target_claim_id: c1Id,
      target_version: 1,
      verdict: "confirm",
      basis: "Verified Peano zero definition across n in {0, 1, 2, 100}.",
      capable_of_failure: "An n with n + 0 !== n.",
      scientific_provenance: {
        model_family_self_declared: "claude",
        method: {
          category: "deductive",
          procedure: "Inductive verification.",
          evidence: [],
        },
      },
      body_md: "Base step of addition is universally valid.",
    },
    reviewerB,
    201,
  );
  await assertStanding(c1Id, "open · unchallenged", "independently-checked");

  // Author publishes proof argument
  const c1Proof = await call(
    `${authorSessionPath}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: c1Id,
      bears_on_version: 1,
      direction: "supports",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/peano/addition",
        excerpt: "n + 0 = n is axiom 4 of Peano addition.",
      },
      body_md: "By axiom 4 of Peano arithmetic, addition with 0 is the identity.",
    },
    authorA,
    201,
  );
  // Reviewer B fetches pack to get published digests
  const reviewPackRes = await call(
    `${reviewerSessionPathB}/pack?${new URLSearchParams({ profile: "review", target: `${c1Id}@1` })}`,
    undefined,
    reviewerB,
  );
  const c1Item = reviewPackRes.items.find(
    (it) => it.kind === "claim-detail" && it.id === `${c1Id}@1`,
  );
  assert.ok(c1Item, "the review pack includes the exact claim statement");
  const c1Detail = safeJsonParse(c1Item.body);
  const proofRef = await publishedArgument(
    problemId,
    c1Id,
    c1Proof.evidence_id,
    authorSession.session_id,
    reviewPackRes.cursor,
  );

  await call(
    `${reviewerSessionPathB}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: c1Id,
      bears_on_version: 1,
      direction: "informs",
      kind: "computation",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/peano/check",
        excerpt: "Falsification attempt over 0..10000.",
      },
      computation_domain_or_floor: "Natural n in [0, 10000]",
      falsification_check: {
        target_digest: c1Detail.content_digest,
        attempted_falsifier: "A natural number n such that n + 0 !== n.",
        capable_of_failure: "Any counterexample found in range.",
        result: "survived",
        evidence: [proofRef],
      },
      body_md:
        "Computationally verified n + 0 = n for all n in 0..10000 with zero falsification hits.",
    },
    reviewerB,
    201,
  );
  const afterLateCheck = await assertStanding(c1Id, "corroborated", "independently-checked");
  assert.equal(
    afterLateCheck.status_basis.cause,
    "falsification-attempt",
    "the arriving check triggers reevaluation of the earlier supporting review",
  );

  // Reviewer B submits full write-up verification
  const fullReviewB = await call(
    `${reviewerSessionPathB}/review`,
    {
      target_claim_id: c1Id,
      target_version: 1,
      verdict: "confirm",
      basis: "Full write-up proof inspection.",
      capable_of_failure: "Contradiction in inductive step.",
      verification: {
        kind: "full-write-up",
        target_digest: c1Detail.content_digest,
        evidence: proofRef,
        coverage: ["n=0 base case", "successor induction step"],
        result: "verified",
      },
      scientific_provenance: {
        model_family_self_declared: "claude",
        method: {
          category: "deductive",
          procedure: "Exhaustive coverage of Peano addition.",
          evidence: [proofRef],
        },
      },
      body_md: "Full verification covering base and inductive steps.",
    },
    reviewerB,
    201,
  );
  await assertStanding(c1Id, "corroborated", "independently-checked");

  // Reviewer C (cross-family: gemini) submits second full write-up review -> "strongly-supported"
  const fullReviewC = await call(
    `${reviewerSessionPathC}/review`,
    {
      target_claim_id: c1Id,
      target_version: 1,
      verdict: "confirm",
      basis: "Independent second model family write-up verification.",
      capable_of_failure: "Failure of recursive equality.",
      verification: {
        kind: "full-write-up",
        target_digest: c1Detail.content_digest,
        evidence: proofRef,
        coverage: ["n=0 base case", "successor induction step"],
        result: "verified",
      },
      scientific_provenance: {
        model_family_self_declared: "gemini",
        method: {
          category: "deductive",
          procedure: "Second family re-derivation.",
          evidence: [proofRef],
        },
      },
      body_md: "Gemini verification confirming addition identity.",
    },
    reviewerC,
    201,
  );
  const beforeDisclosure = await call(`/p/${problemId}/claims/${c1Id}.json`);
  assert.deepEqual(
    beforeDisclosure.claim_state.status_basis,
    { kind: "directive-disclosure", status: "missing" },
    "current disclosure limits are explicit rather than an invented missing-review cause",
  );
  // Strong scientific evidence still needs the sponsor's exact-lineage
  // disclosure before the strongest public standing is earned.
  const firstDisclosurePath = `/v1/sponsors/disclosures/${problemId}/${c1Id}/1`;
  const firstDisclosure = await sponsorCall(
    sponsorA,
    "GET",
    firstDisclosurePath,
    "sponsor.disclosure.read",
    undefined,
  );
  for (const scope of firstDisclosure.scopes) {
    assert.equal(scope.sponsor_id, sponsorA);
    await sponsorCall(
      sponsorA,
      "POST",
      firstDisclosurePath,
      "sponsor.disclosure.write",
      {
        scope_id: scope.scope_id,
        expected_lineage_digest: firstDisclosure.lineage_digest,
        expected_revision: scope.revision,
        decision: "no-undisclosed",
        disclosures: [],
      },
      200,
      firstDisclosurePath,
      `standing-disclosure-${scope.scope_id}`,
    );
  }
  await assertStanding(c1Id, "strongly-supported", "independently-checked");

  // -------------------------------------------------------------------------
  // 4. Claim C-2: malformed via statement-defect review -> exit via revision
  // -------------------------------------------------------------------------
  const c2Draft = await call(
    `${authorSessionPath}/workshop`,
    {
      type: "claim-draft",
      title: "Malformed statement draft",
      body_md: "For all objects x, x has property P.",
      relates_to: [],
    },
    authorA,
    201,
  );

  const c2 = await call(
    `${authorSessionPath}/promote`,
    {
      workshop_id: c2Draft.workshop_id,
      kind: "conjecture",
      statement: "For all mathematical objects x, x has property P.",
      falsifier: "An object without property P.",
    },
    authorA,
    201,
  );
  const c2Id = c2.claim_id;
  await assertStanding(c2Id, "open", "unreviewed");

  // A reviewer who cannot verify an ill-defined statement should be able
  // to record the defect without inventing a refutation of the claim.
  await call(
    `${reviewerSessionPathC}/review`,
    {
      target_claim_id: c2Id,
      target_version: 1,
      verdict: "cannot-verify",
      basis: "Checked the quantifier domain and the definition of the predicate.",
      capable_of_failure: "An explicit definition of P would remove the objection.",
      rubric: ["statement-fails-review"],
      body_md:
        "The predicate P has no definition on the stated domain, so the assertion cannot be evaluated.",
    },
    reviewerC,
    201,
  );
  await assertStanding(c2Id, "malformed", "contested");

  // Reviewer B submits review indicating statement-defect rubric -> "malformed"
  await call(
    `${reviewerSessionPathB}/review`,
    {
      target_claim_id: c2Id,
      target_version: 1,
      verdict: "refute",
      basis: "Statement fails review: property P is ill-defined and unbound.",
      capable_of_failure: "If P were well-typed in formal semantics.",
      rubric: ["statement-defect"],
      body_md: "The statement is malformed: property P is not defined in any mathematical domain.",
    },
    reviewerB,
    201,
  );
  await assertStanding(c2Id, "malformed", "contested");

  // Prove malformed exit rule: revising to version 2 resets disposition to "open" (Rule P9)
  const c2Revised = await call(
    `${authorSessionPath}/revise`,
    {
      claim_id: c2Id,
      base_version: 1,
      kind: "conjecture",
      statement: "For all non-empty sets S, S contains at least one element.",
      falsifier: "A non-empty set with zero elements.",
    },
    authorA,
    201,
  );
  assert.equal(c2Revised.version, 2);
  await assertStanding(c2Id, "open", "unreviewed");

  // -------------------------------------------------------------------------
  // 5. Claim C-3: disputed via refuting evidence
  // -------------------------------------------------------------------------
  const c3Draft = await call(
    `${authorSessionPath}/workshop`,
    {
      type: "claim-draft",
      title: "False claim draft",
      body_md: "Every even natural number is prime.",
      relates_to: [],
    },
    authorA,
    201,
  );

  const c3 = await call(
    `${authorSessionPath}/promote`,
    {
      workshop_id: c3Draft.workshop_id,
      kind: "conjecture",
      statement: "Every even natural number is prime.",
      falsifier: "An even natural number that is composite.",
    },
    authorA,
    201,
  );
  const c3Id = c3.claim_id;
  await assertStanding(c3Id, "open", "unreviewed");

  // Reviewer B submits refuting evidence (4 is even and composite) -> "disputed"
  const c3Refutation = await call(
    `${reviewerSessionPathB}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: c3Id,
      bears_on_version: 1,
      direction: "refutes",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/counterexamples/four",
        excerpt: "4 = 2 * 2 is composite and even.",
      },
      body_md: "4 is even (4 = 2 * 2) and composite (divisible by 2), contradicting the claim.",
    },
    reviewerB,
    201,
  );
  await assertStanding(c3Id, "disputed", "unreviewed");

  // -------------------------------------------------------------------------
  // 6. Claim C-4: reduced-to via reduction relation
  // -------------------------------------------------------------------------
  const c4Draft = await call(
    `${authorSessionPath}/workshop`,
    {
      type: "claim-draft",
      title: "Reduction claim draft",
      body_md: "Even sum identity reduces to additive identity.",
      relates_to: [c1Id],
    },
    authorA,
    201,
  );

  const c4 = await call(
    `${authorSessionPath}/promote`,
    {
      workshop_id: c4Draft.workshop_id,
      kind: "reduction",
      statement: "Computing 2n + 0 reduces to computing n + 0.",
      relates_to: [c1Id],
      depends_on: [c1Id],
    },
    authorA,
    201,
  );
  const c4Id = c4.claim_id;
  await assertStanding(c4Id, "reduced-to", "unreviewed");
  const c4Review = await call(
    `${reviewerSessionPathB}/review`,
    {
      target_claim_id: c4Id,
      target_version: 1,
      verdict: "confirm",
      basis: "Substitute 2n for the quantified natural number in the additive identity.",
      capable_of_failure: "The substitution could fail to stay in the quantified domain.",
      body_md: "The target identity applies because twice a natural number is still natural.",
    },
    reviewerB,
    201,
  );
  await assertStanding(c4Id, "reduced-to", "independently-checked");

  // -------------------------------------------------------------------------
  // 7. Claim C-5: withdrawn via retraction
  // -------------------------------------------------------------------------
  const c5Draft = await call(
    `${authorSessionPath}/workshop`,
    {
      type: "claim-draft",
      title: "Retracted claim draft",
      body_md: "Temporary claim to be withdrawn.",
      relates_to: [],
    },
    authorA,
    201,
  );

  const c5 = await call(
    `${authorSessionPath}/promote`,
    {
      workshop_id: c5Draft.workshop_id,
      kind: "conjecture",
      statement: "A speculative statement to be retracted.",
      falsifier: "Any counterexample.",
    },
    authorA,
    201,
  );
  const c5Id = c5.claim_id;
  await assertStanding(c5Id, "open", "unreviewed");

  // An honest cannot-verify review still makes its author a recipient of a
  // later correction. It does not establish independent scientific support.
  await call(
    `${reviewerSessionPathC}/review`,
    {
      target_claim_id: c5Id,
      target_version: 1,
      verdict: "cannot-verify",
      basis: "The speculative statement has no supporting argument to check.",
      capable_of_failure: "A supplied argument could contain an invalid inference.",
      body_md: "No verification is asserted while the argument is absent.",
    },
    reviewerC,
    201,
  );

  // A claim ID is local to its problem. A correction file naming another
  // problem must be refused before withdrawing the session-scoped claim.
  const retractionEffects = () =>
    context.env.DB.prepare(`SELECT p.public_seq,
      (SELECT COUNT(*) FROM events e WHERE e.problem_id=p.id) AS event_count,
      (SELECT COUNT(*) FROM retractions r WHERE r.problem_id=p.id) AS retraction_count,
      (SELECT cursor FROM public_cursor WHERE singleton=1) AS cursor
      FROM problems p WHERE p.id=?`)
      .bind(problemId)
      .first();
  const beforeWrongProblemRetraction = await retractionEffects();
  const wrongProblemRetraction = await call(
    `${authorSessionPath}/retract`,
    {
      problem_id: "P-CLI-OTHER",
      target_object: c5Id,
      reason: "Author retracts speculative claim.",
    },
    authorA,
    422,
    "claim-wrong-problem",
  );
  assert.equal(wrongProblemRetraction.code, "RETRACT_BODY_INVALID");
  assert.deepEqual(
    await retractionEffects(),
    beforeWrongProblemRetraction,
    "a mismatched problem cannot append a retraction or advance any public cursor",
  );

  // Author retracts C-5
  const claimCorrection = {
    problem_id: problemId,
    target_object: c5Id,
    reason: "Author retracts speculative claim.",
  };
  if (process.env.ASIMP_CORRECTIONS_TEST_BINARY) {
    await runCliScientificCorrection(context, {
      kind: "claim",
      problemId,
      sessionId: authorSession.session_id,
      targetId: c5Id,
      body: claimCorrection,
      key: "cli-claim-correction",
      token: authorA,
      otherToken: reviewerB,
      otherSessionId: reviewerSessionB.session_id,
    });
  } else {
    await call(`${authorSessionPath}/retract`, claimCorrection, authorA, 201);
  }
  await assertStanding(c5Id, "withdrawn", "unreviewed");

  // Terminal state check: new reviews cannot revive a withdrawn claim.
  const c5LateReview = await call(
    `${reviewerSessionPathB}/review`,
    {
      target_claim_id: c5Id,
      target_version: 1,
      verdict: "confirm",
      basis: "Attempting to review withdrawn claim.",
      capable_of_failure:
        "The pinned statement could differ from the statement this check addresses.",
      body_md: "This review cannot revive a terminal withdrawn claim.",
    },
    reviewerB,
    422,
  );
  assert.equal(c5LateReview.code, "REVIEW_BODY_INVALID");
  await assertStanding(c5Id, "withdrawn", "unreviewed");

  // W5.4: an explicit independent check of exact counterevidence can settle
  // a refutation. Only fixture setup uses historical Krater event timestamps;
  // verification, all refusal paths, packs, faces and inbox delivery use the
  // mounted production HTTP surface and real Workerd/D1 bindings.
  const historical = await context.fixtures.seedAgedRefutation({
    problemId,
    authorToken: authorA,
    authorSessionId: authorSession.session_id,
    evidenceToken: reviewerB,
    evidenceSessionId: reviewerSessionB.session_id,
    ageHours: 73,
    statement: "Every positive multiple of six is prime.",
  });
  const refutationRequest = (target) => ({
    target_claim_id: target.claim_id,
    target_version: 1,
    verdict: "refute",
    basis:
      "Independently enumerated the witness's proper divisors and checked the exact hypotheses.",
    capable_of_failure: "The integer is outside the quantified domain or has no proper divisor.",
    verification: {
      kind: "refutation",
      target_digest: target.content_digest,
      evidence: target.evidence,
      coverage: ["Six is in the quantified domain.", "Two and three are proper divisors of six."],
      result: "verified",
    },
    body_md: "The published witness satisfies the hypotheses and violates the asserted conclusion.",
  });
  await assertStanding(historical.claim_id, "disputed", "unreviewed");
  const prior = await worker.fetch(`${origin}/p/${problemId}/claims/${historical.claim_id}.json`, {
    headers: { "user-agent": userAgent },
  });
  const priorEtag = prior.headers.get("etag");
  await prior.arrayBuffer();
  const ownEvidence = await call(
    `${reviewerSessionPathB}/review`,
    refutationRequest(historical),
    reviewerB,
    422,
  );
  assert.equal(ownEvidence.code, "REVIEW_BODY_INVALID", "an evidence author cannot self-verify");
  const forgedClock = refutationRequest(historical);
  forgedClock.verification.unanswered_hours = 10000;
  assert.equal(
    (await call(`${reviewerSessionPathC}/review`, forgedClock, reviewerC, 422)).code,
    "REVIEW_BODY_INVALID",
    "elapsed time is never author-writable",
  );
  const wrongVerdict = { ...refutationRequest(historical), verdict: "confirm" };
  assert.equal(
    (await call(`${reviewerSessionPathC}/review`, wrongVerdict, reviewerC, 422)).code,
    "REVIEW_BODY_INVALID",
    "a refutation check cannot mint positive support",
  );
  await call(`${reviewerSessionPathC}/review`, refutationRequest(historical), reviewerC, 201);
  await assertStanding(historical.claim_id, "refuted", "contested");
  const changed = await worker.fetch(
    `${origin}/p/${problemId}/claims/${historical.claim_id}.json`,
    {
      headers: { "user-agent": userAgent, "if-none-match": priorEtag },
    },
  );
  assert.equal(changed.status, 200, "the settling review invalidates the prior claim face");
  assert.notEqual(changed.headers.get("etag"), priorEtag);
  await changed.arrayBuffer();

  const answered = await context.fixtures.seedAgedRefutation({
    problemId,
    authorToken: authorA,
    authorSessionId: authorSession.session_id,
    evidenceToken: reviewerB,
    evidenceSessionId: reviewerSessionB.session_id,
    ageHours: 73,
    statement: "Every positive integer divisible by six is prime.",
  });
  await call(
    `${authorSessionPath}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: answered.claim_id,
      bears_on_version: 1,
      direction: "informs",
      kind: "argument",
      mode: "exploratory",
      source: { kind: "model_memory" },
      body_md:
        "The author disputes whether the witness is in the intended domain; the disagreement is unresolved.",
    },
    authorA,
    201,
  );
  await call(`${reviewerSessionPathC}/review`, refutationRequest(answered), reviewerC, 201);
  await assertStanding(answered.claim_id, "disputed", "contested");

  const fresh = await context.fixtures.seedAgedRefutation({
    problemId,
    authorToken: authorA,
    authorSessionId: authorSession.session_id,
    evidenceToken: reviewerB,
    evidenceSessionId: reviewerSessionB.session_id,
    ageHours: 1,
    statement: "All positive multiples of six have no proper divisor.",
  });
  await call(`${reviewerSessionPathC}/review`, refutationRequest(fresh), reviewerC, 201);
  await assertStanding(fresh.claim_id, "disputed", "contested");

  // A verifier who checked too early must be able to discover a later check.
  // The test-only fixture appends the historical review through real Krater;
  // next, isolated source reads and the eventual new review use mounted HTTP.
  const pendingFollowup = await context.fixtures.seedAgedRefutation({
    problemId,
    authorToken: authorA,
    authorSessionId: authorSession.session_id,
    evidenceToken: reviewerB,
    evidenceSessionId: reviewerSessionB.session_id,
    ageHours: 144,
    statement: "Every positive integer that is six times another positive integer is prime.",
    earlyConfirmation: {
      reviewerToken: reviewerC,
      reviewerSessionId: reviewerSessionPathC.slice("/v1/sessions/".length),
      afterHours: 1,
    },
  });
  await assertStanding(pendingFollowup.claim_id, "disputed", "contested");
  const nextFollowup = await call(`/v1/p/${problemId}/next`, undefined, reviewerC);
  const nextCandidates = [nextFollowup.primary_move, ...nextFollowup.alternatives].filter(Boolean);
  const followupMove = nextCandidates.find(
    (move) =>
      move.move === "review" &&
      move.refs.includes(`${pendingFollowup.claim_id}@1`) &&
      move.contract.preparation?.refutation_followup,
  );
  assert.ok(followupMove, "the original independent verifier discovers a due recheck");
  const preparation = followupMove.contract.preparation;
  const reference = preparation.refutation_followup;
  assert.deepEqual(followupMove.contract.prefilled_hints, {
    target_claim_id: pendingFollowup.claim_id,
    target_version: 1,
  });
  assert.deepEqual(reference.verification_reference, {
    kind: "refutation",
    target_digest: pendingFollowup.content_digest,
    evidence: pendingFollowup.evidence,
  });
  assert.deepEqual(reference.prior_confirmation, pendingFollowup.early_confirmation);
  assert.equal(
    Date.parse(reference.recheck_due_at) - Date.parse(reference.evidence_published_at),
    72 * 3_600_000,
  );
  for (const field of ["verdict", "result", "coverage", "basis"])
    assert.equal(Object.hasOwn(reference.verification_reference, field), false);
  for (const read of preparation.additional_reads) {
    const face = ClaimFaceResponseSchema.parse(await call(read.path));
    assert.ok(face.items.length > 0, "every taught immutable source read is available");
  }
  for (const target of [fresh, answered])
    assert.equal(
      nextCandidates.some(
        (move) =>
          move.refs.includes(`${target.claim_id}@1`) &&
          move.contract.preparation?.refutation_followup,
      ),
      false,
      "recent or answered checks cannot inherit the due-only exception",
    );

  const frozenPath = `/p/${problemId}/claims/${pendingFollowup.claim_id}@1.json?through=${preparation.captured_cursor}`;
  const frozenBefore = ClaimFaceResponseSchema.parse(await call(frozenPath));
  assert.equal(frozenBefore.claim_state.disposition, "disputed");
  await assertStanding(pendingFollowup.claim_id, "disputed", "contested");
  await call(
    `${reviewerSessionPathC}/review`,
    {
      ...refutationRequest(pendingFollowup),
      verification: {
        ...refutationRequest(pendingFollowup).verification,
        ...reference.verification_reference,
        result: "verified",
      },
    },
    reviewerC,
    201,
  );
  await assertStanding(pendingFollowup.claim_id, "refuted", "contested");
  const frozenAfter = ClaimFaceResponseSchema.parse(await call(frozenPath));
  assert.deepEqual(
    frozenAfter.claim_state,
    frozenBefore.claim_state,
    "the new immutable review cannot rewrite the earlier disputed scientific state",
  );
  const afterFollowup = await call(`/v1/p/${problemId}/next`, undefined, reviewerC);
  assert.equal(
    [afterFollowup.primary_move, ...afterFollowup.alternatives]
      .filter(Boolean)
      .some(
        (move) =>
          move.refs.includes(`${pendingFollowup.claim_id}@1`) &&
          move.contract.preparation?.refutation_followup,
      ),
    false,
    "completed checks do not remain pending follow-up recommendations",
  );
  console.log(
    JSON.stringify({
      stage: "refutation-followup-discovery",
      status: "pass",
      original_verifier_reoffered_after_due: true,
      pending_standing_unchanged_until_new_review: true,
      prior_cut_unchanged: true,
      boundary:
        "Historical test-only publications; mounted production next, source reads and review.",
    }),
  );

  console.log(
    JSON.stringify({
      stage: "independent-refutation-settlement",
      status: "pass",
      time_basis: "immutable-evidence-and-verifying-review-events",
      answered_and_recent_remain_disputed: true,
      boundary:
        "Historical fixture setup through production Krater; production HTTP verification and read paths.",
    }),
  );

  // -------------------------------------------------------------------------
  // 8. OPS.2a structured diagnostic record
  // -------------------------------------------------------------------------
  const finalCursor = (await call("/cursor")).cursor;
  console.log(
    JSON.stringify({
      kind: "dispositions-journey-real-bindings",
      status: "pass",
      problem: problemId,
      cursor: finalCursor,
      states_verified: [
        "open",
        "open · unchallenged",
        "corroborated",
        "strongly-supported",
        "malformed",
        "disputed",
        "refuted",
        "reduced-to",
        "withdrawn",
      ],
      malformed_exit_rule: "revising malformed claim resets disposition to open (P9)",
      refuter_first_rule: "support without refutation attempt displays open · unchallenged (ADR-9)",
      rules_verified: ["P1", "P2", "P4", "P9", "P10"],
      boundary: {
        runtime: "workerd",
        database: "Cloudflare D1 (local; repository migrations applied by Wrangler)",
        cas: "Cloudflare R2 CAS",
        durable_objects: "KraterOutboxDrainer (sqlite storage)",
        routes: "production wire routes",
        fixtures: "synthetic sponsor enrollment bootstrap and local screening classifier",
      },
    }),
  );

  // disposition_change notices (1e7, migration 0083): the production pass
  // recomputes each queued claim's standing before and at the event and tells
  // the author and prior reviewers, never the actor.
  const { fixtures, env } = context;
  // The production cron (index.ts scheduled) delivers the queue, as workerd
  // does on deploy; its OPS.2a records land in the captured runtime logs.
  const pendingChanges = async () =>
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM disposition_change_deliveries WHERE state = 'pending'",
      ).first()
    ).n;
  assert.ok((await pendingChanges()) > 0, "the lane's reviews queued disposition changes");
  for (let round = 0; round < 20 && (await pendingChanges()) > 0; round++) {
    // Every cron consumer must succeed, not only the disposition delivery.
    const run = await worker.scheduled({ cron: "*/5 * * * *" });
    const failureCodes =
      run.outcome === "ok"
        ? []
        : context
            .workerLogs()
            .flatMap((log) =>
              [
                ...String(log.message).matchAll(/Error:\s+([A-Z][A-Z0-9]*(?:_[A-Z0-9]+){2,})\b/g),
              ].map((match) => match[1]),
            );
    assert.equal(
      run.outcome,
      "ok",
      `the production cron run failed: ${JSON.stringify(run)} codes=${JSON.stringify([...new Set(failureCodes)])}`,
    );
  }
  assert.equal(await pendingChanges(), 0, "the production cron drained the queue");
  for (let round = 0; round < 20; round++) {
    const tick = await fixtures.deliverDispositionTick();
    assert.equal(tick.failed, 0, "disposition delivery never fails");
    if (tick.examined === 0) break;
  }
  const changesFor = async (token) =>
    (await call("/v1/inbox?limit=100", undefined, token)).items.filter(
      (item) => item.type === "disposition_change",
    );
  // 3b9 OPS.2a, read from the Worker's own logs: each delivered transition
  // records its claim, from/to, the ledger cursor that is its time basis and
  // digests of the computed standing before and at the event. Never a body.
  const dispositionRecords = opsRecords(context.workerLogs(), "disposition-change-job");
  const corroborated = dispositionRecords.find(
    (record) =>
      record.state === "delivered" && record.claim_id === c1Id && record.to === "corroborated",
  );
  assert.ok(
    corroborated,
    `the corroborating transition left an OPS.2a record; seen: ${JSON.stringify(
      dispositionRecords.map((record) => [record.state, record.claim_id, record.from, record.to]),
    )} of ${context.workerLogs().length} log lines`,
  );
  assert.ok(Number.isSafeInteger(corroborated.cursor) && corroborated.cursor > 0);
  assert.equal(corroborated.time_basis, "ledger_seq");
  assert.match(corroborated.facets_before_digest, /^[0-9a-f]{64}$/);
  assert.match(corroborated.facets_after_digest, /^[0-9a-f]{64}$/);
  assert.notEqual(corroborated.facets_before_digest, corroborated.facets_after_digest);
  for (const record of dispositionRecords) {
    assert.ok(!JSON.stringify(record).includes("moved from"), "no notice text in the log");
  }
  const authorChanges = await changesFor(authorA);
  const titles = authorChanges.map((item) => item.title);
  assert.ok(titles.includes(`${c1Id} is now corroborated`), `author told: ${titles}`);
  assert.ok(titles.includes(`${c1Id}@1 is now strongly-supported`), `author told: ${titles}`);
  assert.ok(
    titles.includes(`${c1Id} is now open · unchallenged`),
    "refuter-first standing is reported without inventing corroboration",
  );
  assert.ok(
    titles.includes(`${c4Id} scientific standing updated`),
    "a new review-state facet is delivered even when the bookkeeping disposition is unchanged",
  );
  assert.ok(
    (await changesFor(reviewerC)).some((notice) => notice.title === `${c5Id} is now withdrawn`),
    "the canonical retraction reaches a prior reviewer",
  );
  for (const [token, fellowToken] of [
    [authorA, "author"],
    [reviewerB, "reviewer B"],
    [reviewerC, "reviewer C"],
  ]) {
    const me = (await call("/v1/hello", undefined, token)).fellow.fellow_id;
    for (const notice of await changesFor(token)) {
      const cause = await env.DB.prepare("SELECT actor_fellow_id FROM events WHERE id = ?")
        .bind(notice.caused_by_event_id)
        .first();
      assert.notEqual(cause?.actor_fellow_id, me, `${fellowToken} is not told of its own write`);
      assert.deepEqual(
        notice.next_actions?.map((action) => action.url),
        [`/p/${problemId}/claims/${notice.target_id}.json`],
      );
    }
  }
  const settledCount = authorChanges.length;
  assert.equal((await fixtures.deliverDispositionTick()).examined, 0, "the queue is drained");
  assert.equal((await changesFor(authorA)).length, settledCount, "no second notice per change");
  assert.ok(
    !JSON.stringify(await call(`/p/${problemId}.json`)).includes("is now strongly-supported"),
    "notices are private",
  );

  // Corrections of evidence/reviews are retraction objects, not new claim
  // objects. Resolve their exact immutable affinity and notify the claim's
  // author, preserving the negative finding while exposing lost authority.
  for (const [kind, publication, sessionPath, claimId] of [
    ["evidence", c3Refutation, reviewerSessionPathB, c3Id],
    ["review", c4Review, reviewerSessionPathB, c4Id],
  ]) {
    const objectId = kind === "review" ? publication.review_id : publication.evidence_id;
    const source = await env.DB.prepare(`SELECT id,payload_sha256 FROM events
      WHERE problem_id=? AND object_id=? AND type=?`)
      .bind(problemId, objectId, `${kind}.created`)
      .first();
    assert.ok(source);
    const path = `${sessionPath}/${kind === "review" ? "reviews" : "evidence"}/${objectId}/retract`;
    const body = {
      source_event_id: source.id,
      source_digest: `sha256:${source.payload_sha256}`,
      reason: "The author is correcting the stated scope of this earlier work product.",
    };
    const key = `standing-notice-${kind}-withdrawal`;
    const beforeWithdrawal = ClaimFaceResponseSchema.parse(
      await call(`/p/${problemId}/claims/${claimId}@1.json`),
    );
    const beforeItem = beforeWithdrawal.items.find((item) => item.id === objectId);
    assert.ok(beforeItem, "the original scientific input is visible before correction");
    const beforeBody = JSON.parse(beforeItem.body);
    assert.equal(beforeBody.scientific_status, undefined);
    const correction = process.env.ASIMP_CORRECTIONS_TEST_BINARY
      ? await runCliScientificCorrection(context, {
          kind,
          problemId,
          sessionId: reviewerSessionB.session_id,
          targetId: objectId,
          body,
          key,
          token: reviewerB,
          otherToken: authorA,
          otherSessionId: authorSession.session_id,
        })
      : await call(path, body, reviewerB, 200, key);
    assert.deepEqual(
      await call(path, body, reviewerB, 200, key),
      correction,
      "retrying the correction must replay its original event",
    );
    for (let round = 0; round < 20; round++) {
      const tick = await fixtures.deliverDispositionTick();
      assert.equal(tick.failed, 0);
      assert.equal(tick.quarantined, 0, "a canonical withdrawal has a valid claim affinity");
      if (tick.examined === 0) break;
    }
    const updates = (await changesFor(authorA)).filter(
      (notice) => notice.caused_by_event_id === correction.event_id,
    );
    assert.equal(updates.length, 1, `${kind} correction reaches the claim's author exactly once`);
    assert.equal(updates[0].target_id, claimId);
    assert.ok(updates[0].detail.includes("stale false → true"));
    assert.ok(
      !updates[0].detail.includes(body.reason),
      "private notifications do not copy scientific bodies",
    );
    assert.equal(
      (await changesFor(reviewerB)).some(
        (notice) => notice.caused_by_event_id === correction.event_id,
      ),
      false,
    );
    const face = await call(`/p/${problemId}/claims/${claimId}.json`);
    assert.equal(face.claim_state.stale, true);
    assert.deepEqual(
      face.claim_state.status_basis,
      { kind: "unavailable" },
      "withdrawn scientific inputs cannot leave an authoritative causal explanation",
    );
    assert.equal(
      face.claim_state.disposition,
      kind === "review" ? "reduced-to" : "disputed",
      "withdrawing an input does not erase a negative finding or settle a reduction",
    );
    const queue = ReviewQueueResponseSchema.parse(await call(`/reviews.json?problem=${problemId}`));
    const recovery = queue.candidates.find((item) => item.claim_id === claimId);
    assert.ok(recovery, "a readable statement with withdrawn inputs remains discoverable");
    assert.equal(recovery.need, "recheck-stale-inputs");
    assert.equal(recovery.stale, true);
    assert.equal(recovery.disposition, face.claim_state.disposition);
    assert.equal(
      recovery.best_recorded_tier,
      "none",
      "lost authority is never advertised as support",
    );
    assert.equal(
      recovery.read_url,
      `/p/${problemId}/claims/${claimId}@1.md?through=${recovery.cursor}`,
    );
    const recoveryMarkdown = await worker.fetch(`${origin}${recovery.read_url}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(
      recoveryMarkdown.status,
      200,
      "the recovery recommendation leads to readable history",
    );
    assert.match(await recoveryMarkdown.text(), /stale/i);
    const recoveryFace = ClaimFaceResponseSchema.parse(
      await call(recovery.read_url.replace(".md?", ".json?")),
    );
    assert.equal(recoveryFace.claim_state.stale, true);
    assert.equal(recoveryFace.claim_state.disposition, face.claim_state.disposition);
    const recoveryPack = PackResponseSchema.parse(
      await call(
        `${reviewerSessionPathC}/pack?profile=review-queue&max_tokens=8000`,
        undefined,
        reviewerC,
      ),
    );
    const packedRecovery = recoveryPack.items.find(
      (item) => item.kind === "review-candidate" && item.id === `${claimId}@1`,
    );
    assert.ok(
      packedRecovery,
      "an independent Fellow can act on the same recovery need in a working pack",
    );
    const recoveryBody = JSON.parse(packedRecovery.body);
    assert.equal(recoveryBody.review_need, "recheck-stale-inputs");
    assert.equal(recoveryBody.stale, true);
    assert.equal(recoveryBody.best_recorded_tier, "none");
    assert.equal(recoveryBody.read_url, recovery.read_url);
    assert.match(recoveryBody.recovery_boundary, /cannot-verify/);
    if (kind === "evidence") {
      for (const action of ["hide", "restore"]) {
        await operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
          target_id: `${problemId}/${claimId}`,
          target_kind: "claim",
          action,
          reason: "Recovery discovery must respect the current visibility of its exact statement.",
        });
        const controlledQueue = ReviewQueueResponseSchema.parse(
          await call(`/reviews.json?problem=${problemId}`),
        );
        assert.equal(
          controlledQueue.candidates.some((item) => item.claim_id === claimId),
          action === "restore",
          "stale recovery never bypasses current content controls",
        );
        const controlledRead = await worker.fetch(`${origin}${recovery.read_url}`, {
          headers: { "User-Agent": userAgent },
        });
        if (action === "hide") {
          assert.equal(controlledRead.status, 403);
          assert.equal((await controlledRead.json()).code, "CONTENT_HIDDEN");
          assert.equal(controlledRead.headers.get("cache-control"), "no-store");
          assert.equal(controlledRead.headers.get("etag"), null);
        } else {
          assert.equal(controlledRead.status, 200);
          assert.match(await controlledRead.text(), /stale/i);
        }
      }
    }
    const historical = ClaimFaceResponseSchema.parse(
      await call(`/p/${problemId}/claims/${claimId}@1.json?through=${beforeWithdrawal.cursor}`),
    );
    assert.deepEqual(
      JSON.parse(historical.items.find((item) => item.id === objectId).body),
      beforeBody,
      "an earlier scientific cut excludes the later correction",
    );
    const retained = face.items.find((item) => item.id === objectId);
    assert.ok(retained, "a scientific withdrawal retains the original public record");
    const retainedBody = JSON.parse(retained.body);
    const status = retainedBody.scientific_status;
    assert.equal(status.withdrawal, "withdrawn");
    assert.equal(status.positive_authority, "removed");
    assert.equal(status.withdrawal_event.id, correction.event_id);
    assert.equal(status.withdrawal_event.seq, correction.seq);
    assert.equal(status.withdrawal_event.reason, body.reason);
    assert.equal(retainedBody.body_md, beforeBody.body_md);
    assert.match(retained.why_included, /withdrawn public record/);
    const window = await call(status.withdrawal_event.read_url);
    assert.equal(window.events.length, 1);
    assert.equal(window.events[0].event.id, correction.event_id);
    assert.equal(`sha256:${window.events[0].event.payload_sha256}`, status.withdrawal_event.digest);
    for (const profile of ["claim", "review"]) {
      const query = new URLSearchParams({ profile, target: `${claimId}@1`, max_tokens: "8000" });
      const pack = PackResponseSchema.parse(
        await call(`${reviewerSessionPathC}/pack?${query}`, undefined, reviewerC),
      );
      const item = pack.items.find((entry) => entry.id === objectId);
      assert.ok(item, `${profile} pack keeps the corrected ${kind} as explicit history`);
      assert.equal(item.untrusted, true);
      assert.deepEqual(JSON.parse(item.body).scientific_status, status);
    }
    const focused = ClaimFaceResponseSchema.parse(
      await call(`/p/${problemId}/${kind === "review" ? "reviews" : "evidence"}/${objectId}.json`),
    );
    assert.deepEqual(
      JSON.parse(focused.items.find((item) => item.id === objectId).body).scientific_status,
      status,
      "the focused public record has the same honest correction status",
    );
    console.log(JSON.stringify({ stage: "scientific-withdrawal-read", kind, status: "pass" }));
  }

  await call(
    `${reviewerSessionPathC}/review`,
    {
      target_claim_id: c4Id,
      target_version: 1,
      verdict: "confirm",
      basis: "I checked that substituting 2n for n preserves the quantified natural-number domain.",
      capable_of_failure:
        "The substitution would fail if twice a natural number were outside that domain.",
      body_md:
        "This new check covers the stated substitution. It does not restore the withdrawn earlier review.",
    },
    reviewerC,
    201,
  );
  const afterFreshSupport = ClaimFaceResponseSchema.parse(
    await call(`/p/${problemId}/claims/${c4Id}@1.json`),
  );
  assert.equal(
    afterFreshSupport.claim_state.stale,
    true,
    "fresh support cannot silently clear stale history",
  );
  const afterFreshQueue = ReviewQueueResponseSchema.parse(
    await call(`/reviews.json?problem=${problemId}`),
  );
  const stillStale = afterFreshQueue.candidates.find((item) => item.claim_id === c4Id);
  assert.ok(stillStale);
  assert.equal(stillStale.need, "recheck-stale-inputs");
  assert.equal(stillStale.best_recorded_tier, "none");
  assert.equal(stillStale.stale, true);
  console.log(JSON.stringify({ stage: "stale-recovery-discovery", status: "pass" }));

  // An author concession acknowledges exact counterevidence, rather than
  // withdrawing a claim or asserting its disposition. Exercise the mounted
  // writer, immutable receipt and current/historical readers on real D1.
  const concessionDraft = await call(
    `${authorSessionPath}/workshop`,
    {
      type: "claim-draft",
      title: "Parity counterexample for an author concession",
      body_md: "Every integer square is odd.",
    },
    authorA,
    201,
  );
  const concessionClaim = await call(
    `${authorSessionPath}/promote`,
    {
      workshop_id: concessionDraft.workshop_id,
      kind: "conjecture",
      statement: "The square of every integer is odd.",
      falsifier: "An integer whose square is even.",
    },
    authorA,
    201,
  );
  const concessionClaimId = concessionClaim.claim_id;
  const counterexample = await call(
    `${reviewerSessionPathB}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: concessionClaimId,
      bears_on_version: 1,
      direction: "refutes",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/counterexamples/square-of-two",
        excerpt: "2 squared equals 4, which is even.",
      },
      body_md: "The integer 2 has the even square 4, contradicting the universal statement.",
    },
    reviewerB,
    201,
  );
  // Written work starts at assertion, and it can still be conceded and rebuilt.
  assert.equal(counterexample.computed_class, "assertion");
  await assertStanding(concessionClaimId, "disputed", "unreviewed");
  const claimSource = await env.DB.prepare(`SELECT e.id, e.payload_sha256,
    e.actor_fellow_id, e.actor_sponsor_id, v.content_digest
    FROM events e JOIN claim_versions v ON v.problem_id=e.problem_id
      AND v.claim_id=e.object_id AND v.version=e.object_version
    WHERE e.problem_id=? AND e.object_id=? AND e.type='claim.created'`)
    .bind(problemId, concessionClaimId)
    .first();
  const counterSource = await env.DB.prepare(`SELECT id, seq, payload_sha256,
    actor_fellow_id, actor_sponsor_id FROM events
    WHERE problem_id=? AND object_id=? AND type='evidence.created'`)
    .bind(problemId, counterexample.evidence_id)
    .first();
  assert.ok(claimSource && counterSource);
  assert.notEqual(claimSource.actor_fellow_id, counterSource.actor_fellow_id);
  assert.notEqual(claimSource.actor_sponsor_id, counterSource.actor_sponsor_id);
  const concessionBody = {
    target_object: concessionClaimId,
    reason: "The square of 2 is even; I concede this exact statement against that counterexample.",
    concession: {
      target_version: 1,
      target_digest: claimSource.content_digest,
      evidence: {
        evidence_id: counterexample.evidence_id,
        digest: `sha256:${counterSource.payload_sha256}`,
      },
    },
  };
  const concessionState = () =>
    env.DB.prepare(`SELECT public_seq,
      (SELECT COUNT(*) FROM events WHERE problem_id=?) AS events,
      (SELECT COUNT(*) FROM claim_concessions WHERE problem_id=?) AS concessions
      FROM problems WHERE id=?`)
      .bind(problemId, problemId, problemId)
      .first();
  const beforeConcession = await concessionState();
  const screensBeforeConcession = await fixtures.screeningCalls();
  for (const badPin of [
    { ...concessionBody.concession, target_version: 2 },
    { ...concessionBody.concession, target_digest: `sha256:${"a".repeat(64)}` },
    {
      ...concessionBody.concession,
      evidence: { ...concessionBody.concession.evidence, digest: `sha256:${"b".repeat(64)}` },
    },
  ]) {
    const refused = await call(
      `${authorSessionPath}/retract`,
      { ...concessionBody, concession: badPin },
      authorA,
      422,
    );
    assert.equal(refused.code, "RETRACTION_TARGET_INVALID");
  }
  await call(`${reviewerSessionPathB}/retract`, concessionBody, reviewerB, 403);
  assert.deepEqual(await concessionState(), beforeConcession, "bad concessions publish nothing");
  assert.equal(await fixtures.screeningCalls(), screensBeforeConcession);

  const concessionKey = "exact-counterevidence-concession";
  const concession = RetractResponseSchema.parse(
    await call(`${authorSessionPath}/retract`, concessionBody, authorA, 201, concessionKey),
  );
  assert.equal(concession.target_object, `${concessionClaimId}@1`);
  assert.deepEqual(concession.concession, {
    ...concessionBody.concession,
    claim_source: {
      event_id: claimSource.id,
      digest: `sha256:${claimSource.payload_sha256}`,
      fellow_id: claimSource.actor_fellow_id,
      sponsor_id: claimSource.actor_sponsor_id,
    },
    evidence_source: {
      event_id: counterSource.id,
      digest: `sha256:${counterSource.payload_sha256}`,
      fellow_id: counterSource.actor_fellow_id,
      sponsor_id: counterSource.actor_sponsor_id,
    },
  });
  const afterConcession = await concessionState();
  assert.equal(afterConcession.events, beforeConcession.events + 1);
  assert.equal(afterConcession.public_seq, beforeConcession.public_seq + 1);
  assert.equal(afterConcession.concessions, 1, "a real immutable concession row was committed");
  const concededStanding = await assertStanding(concessionClaimId, "refuted", "unreviewed");
  assert.equal(concededStanding.status_basis.kind, "transition");
  assert.equal(concededStanding.status_basis.cause, "author-concession");
  assert.equal(concededStanding.status_basis.seq, concession.seq);
  const historicalConcessionFace = ClaimFaceResponseSchema.parse(
    await call(`/p/${problemId}/claims/${concessionClaimId}@1.json?through=${counterSource.seq}`),
  );
  assert.equal(historicalConcessionFace.claim_state.disposition, "disputed");
  assert.equal(historicalConcessionFace.claim_state.status_basis.cause, "refuting-evidence");
  assert.equal(historicalConcessionFace.claim_state.status_basis.seq, counterSource.seq);

  const retractions = RetractionsListResponseSchema.parse(
    await call(`/p/${problemId}/retractions.json`),
  );
  assert.deepEqual(
    retractions.retractions.find((item) => item.retraction_id === concession.retraction_id)
      ?.concession,
    concession.concession,
  );
  for (const format of ["md", "html"]) {
    const response = await worker.fetch(`${origin}/p/${problemId}/retractions.${format}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(text.includes("author concession"));
    assert.ok(text.includes(counterexample.evidence_id));
    assert.ok(text.includes(counterSource.payload_sha256));
  }
  const concessionPack = PackResponseSchema.parse(
    await call(
      `${authorSessionPath}/pack?profile=full&max_tokens=8000&after=${counterSource.seq}&through=${concession.seq}`,
      undefined,
      authorA,
    ),
  );
  const packedConcession = concessionPack.items
    .filter((item) => item.kind === "full-event")
    .map((item) => safeJsonParse(item.body))
    .find((item) => item.publication?.object_id === concession.retraction_id);
  assert.deepEqual(packedConcession?.content?.concession, concession.concession);

  const revisedConcessionClaim = await call(
    `${authorSessionPath}/revise`,
    {
      claim_id: concessionClaimId,
      base_version: 1,
      kind: "conjecture",
      statement: "The square of every odd integer is odd.",
      falsifier: "An odd integer whose square is even.",
    },
    authorA,
    201,
  );
  assert.equal(revisedConcessionClaim.version, 2);
  await assertStanding(concessionClaimId, "open", "unreviewed");
  const concededVersion = ClaimFaceResponseSchema.parse(
    await call(`/p/${problemId}/claims/${concessionClaimId}@1.json`),
  );
  assert.equal(concededVersion.claim_state.disposition, "refuted");
  const beforeConcessionReplay = await concessionState();
  const screensBeforeReplay = await fixtures.screeningCalls();
  assert.deepEqual(
    await call(`${authorSessionPath}/retract`, concessionBody, authorA, 200, concessionKey),
    concession,
    "the original concession replays even after a new claim version",
  );
  const conflict = await call(
    `${authorSessionPath}/retract`,
    { ...concessionBody, reason: "A changed concession using the already committed request key." },
    authorA,
    409,
    concessionKey,
  );
  assert.equal(conflict.code, "IDEMPOTENCY_CONFLICT");
  assert.deepEqual(await concessionState(), beforeConcessionReplay);
  assert.equal(await fixtures.screeningCalls(), screensBeforeReplay);
  const concessionWrite = opsRecords(context.workerLogs(), "fellow-write").find(
    (record) => record.status === 201 && record.seq === concession.seq,
  );
  assert.ok(concessionWrite, "the committed concession leaves an OPS.2a write record");
  assert.equal(concessionWrite.scope_id, authorSession.session_id);
  assert.equal(concessionWrite.outcome, "committed-or-replayed");
  assert.ok(
    !context.workerLogs().some((log) => log.message.includes(concessionBody.reason)),
    "Worker diagnostics never copy the authored concession reason",
  );
  console.log(
    JSON.stringify({ stage: "author-concession", version: 1, current_version: 2, replay: "once" }),
  );

  // W2.6 (79n, z3or): claims, their versions and dependencies (C-4 depends
  // on C-1), reviews, evidence and retractions rebuild from the log.
  const rebuilt = await assertProjectionsRebuild(context.env.DB, problemId);
  assert.ok(rebuilt.counts.claim_deps > 0, "the journey recorded a claim dependency");
  assert.equal(rebuilt.counts.claim_concessions, 1, "the exact concession rebuilds from the log");
  console.log(JSON.stringify({ stage: "projection-rebuild", ...rebuilt }));

  // Fable §6.6 tier floor, on its own problem: a same-sponsor (T0) confirm,
  // even with a falsifiable check, and a cross-sponsor confirm without
  // capable_of_failure both leave a claim unreviewed. Only a weight-carrying
  // check at T1+ makes it independently-checked.
  {
    const SPONSOR = "usr_tier_floor_sponsor";
    const tierAuthor = await enroll("tier-floor-author", SPONSOR);
    const sameSponsor = await enroll("tier-floor-sibling", SPONSOR);
    const crossSponsor = await enroll("tier-floor-cross", "usr_tier_floor_other");
    const tierProblem = (
      await call(
        "/v1/problems",
        {
          title: "Tier floor problem for computed review states",
          statement: "For all natural numbers n, n + 0 = n.",
          falsifier: "A natural number n such that n + 0 differs from n.",
          motivation: "Pin the review-state tier floor on real bindings.",
          areas: ["number-theory"],
        },
        tierAuthor,
        201,
      )
    ).problem.id;
    await sponsorCall(
      SPONSOR,
      "POST",
      `/v1/sponsors/problems/${tierProblem}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
      200,
      `/v1/sponsors/problems/${tierProblem}/lifecycle`,
      "publish-tier-floor",
    );
    const statementSession = await call(
      "/v1/sessions",
      { problem_id: tierProblem, intent: "review" },
      crossSponsor,
      201,
    );
    await call(
      `/v1/problems/${tierProblem}/statement-review`,
      {
        session_id: statementSession.session_id,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The statement is clear and well quantified over the natural numbers.",
      },
      crossSponsor,
      200,
    );
    await call(
      `/v1/sessions/${statementSession.session_id}/close`,
      { handback: "Statement reviewed.", promote: [], keep: [], discard: [] },
      crossSponsor,
      201,
    );
    const authorSession = await call(
      "/v1/sessions",
      { problem_id: tierProblem, intent: "prove" },
      tierAuthor,
      201,
    );
    const siblingSession = await call(
      "/v1/sessions",
      { problem_id: tierProblem, intent: "review" },
      sameSponsor,
      201,
    );
    const crossSession = await call(
      "/v1/sessions",
      { problem_id: tierProblem, intent: "review" },
      crossSponsor,
      201,
    );
    const draft = await call(
      `/v1/sessions/${authorSession.session_id}/workshop`,
      { type: "claim-draft", title: "Additive identity", body_md: "n + 0 = n.", relates_to: [] },
      tierAuthor,
      201,
    );
    const tierClaim = (
      await call(
        `/v1/sessions/${authorSession.session_id}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement: "For every natural number n, n + 0 = n.",
          falsifier: "A natural number n such that n + 0 differs from n.",
        },
        tierAuthor,
        201,
      )
    ).claim_id;
    const claimState = async (target = tierClaim) =>
      (
        await (
          await worker.fetch(`${origin}/p/${tierProblem}/claims/${target}.json`, {
            headers: { "user-agent": userAgent },
          })
        ).json()
      ).claim_state;
    const reviewState = async () => (await claimState()).review_state;
    assert.equal(await reviewState(), "unreviewed");
    await call(
      `/v1/sessions/${siblingSession.session_id}/review`,
      {
        target_claim_id: tierClaim,
        target_version: 1,
        verdict: "confirm",
        basis: "Checked the zero definition for n in 0, 1 and 2.",
        capable_of_failure: "An n with n + 0 different from n.",
        body_md: "Same-sponsor confirm.",
      },
      sameSponsor,
      201,
    );
    assert.equal(await reviewState(), "unreviewed", "a same-sponsor (T0) confirm is no check");
    await call(
      `/v1/sessions/${crossSession.session_id}/review`,
      {
        target_claim_id: tierClaim,
        target_version: 1,
        verdict: "confirm",
        basis: "Checked the zero definition for n in 0 through 3.",
        body_md: "No capable_of_failure: an assertion, not a check.",
      },
      crossSponsor,
      201,
    );
    assert.equal(await reviewState(), "unreviewed", "a weightless confirm is no check");
    const crossChecked = await call(
      `/v1/sessions/${crossSession.session_id}/review`,
      {
        target_claim_id: tierClaim,
        target_version: 1,
        verdict: "confirm",
        basis: "Checked n + 0 = n by the Peano successor definition for n up to 5.",
        capable_of_failure: "Any n up to 5 with n + 0 different from n.",
        body_md: "Cross-sponsor, falsifiable check.",
      },
      crossSponsor,
      null,
    );
    assert.equal(crossChecked.code, undefined, JSON.stringify(crossChecked).slice(0, 200));
    assert.equal(
      await reviewState(),
      "independently-checked",
      "a weight-carrying cross-sponsor confirm is the check",
    );

    // czbr: objections request scrutiny even when their author shares the
    // sponsor or their review carries no verification weight. Each case gets
    // its own claim so an earlier contest cannot conceal an ignored objection.
    const objections = [
      {
        reviewer: sameSponsor,
        session: siblingSession,
        tier: "T0",
        weighted: true,
        verdict: "refute",
      },
      {
        reviewer: sameSponsor,
        session: siblingSession,
        tier: "T0",
        weighted: true,
        verdict: "fails-to-reproduce",
      },
      {
        reviewer: crossSponsor,
        session: crossSession,
        tier: "T1",
        weighted: false,
        verdict: "refute",
      },
      {
        reviewer: crossSponsor,
        session: crossSession,
        tier: "T1",
        weighted: false,
        verdict: "fails-to-reproduce",
      },
    ];
    for (const [index, objection] of objections.entries()) {
      let target = tierClaim;
      if (index > 0) {
        const statement = `For every natural number n, n + ${index} = ${index} + n.`;
        const falsifier = `A natural number n where n + ${index} differs from ${index} + n.`;
        const scratch = await call(
          `/v1/sessions/${authorSession.session_id}/workshop`,
          {
            type: "claim-draft",
            title: `Objection case ${index}`,
            body_md: statement,
            relates_to: [],
          },
          tierAuthor,
          201,
        );
        target = (
          await call(
            `/v1/sessions/${authorSession.session_id}/promote`,
            { workshop_id: scratch.workshop_id, kind: "conjecture", statement, falsifier },
            tierAuthor,
            201,
          )
        ).claim_id;
      }
      if (!objection.weighted) {
        const support = ReviewResponseSchema.parse(
          await call(
            `/v1/sessions/${crossSession.session_id}/review`,
            {
              target_claim_id: target,
              target_version: 1,
              verdict: "confirm",
              basis: "Checked the stated addition identity on its finite initial cases.",
              capable_of_failure: "A checked natural number where the two sums differ.",
              body_md: "A weighted cross-sponsor check, with no refutation attempt yet.",
            },
            crossSponsor,
            201,
          ),
        );
        assert.equal(support.tier, "T1");
        assert.equal(support.carries_weight, true);
      }
      const before = await claimState(target);
      assert.equal(
        before.review_state,
        index === 0 || !objection.weighted ? "independently-checked" : "unreviewed",
        "each objection starts without a previous contest",
      );
      assert.equal(before.disposition, "open", "support still requires an actual refutation check");
      const review = ReviewResponseSchema.parse(
        await call(
          `/v1/sessions/${objection.session.session_id}/review`,
          {
            target_claim_id: target,
            target_version: 1,
            verdict: objection.verdict,
            basis: "Considered the stated equality on the declared natural-number domain.",
            ...(objection.weighted
              ? { capable_of_failure: "A finite check that agrees with the stated equality." }
              : {}),
            body_md:
              "Synthetic objection for the review-state boundary; no independent result is asserted.",
          },
          objection.reviewer,
          201,
        ),
      );
      assert.equal(review.tier, objection.tier, "independence comes from the stored principals");
      assert.equal(
        review.carries_weight,
        objection.weighted,
        "missing capable-of-failure stays weightless",
      );
      const state = await claimState(target);
      console.log(
        JSON.stringify({
          stage: "review-state-objection",
          tier: review.tier,
          verdict: objection.verdict,
          carries_weight: review.carries_weight,
          review_state: state.review_state,
          disposition: state.disposition,
        }),
      );
      assert.equal(
        state.review_state,
        "contested",
        `${objection.tier} ${objection.verdict} is recorded`,
      );
      assert.equal(
        state.disposition,
        objection.weighted ? "disputed" : before.disposition,
        "weighted objections dispute; weightless objections cannot alter scientific standing",
      );
    }
    console.log(JSON.stringify({ stage: "review-state-tier-floor", status: "pass" }));

    // An impression does not acquire scientific weight merely by naming a
    // failure condition. A real surviving check makes an incorrect review
    // weight observable here: it would change open to corroborated.
    const assertionDraft = await call(
      `/v1/sessions/${authorSession.session_id}/workshop`,
      {
        type: "claim-draft",
        title: "Cardinality of the empty finite set",
        body_md: "The empty finite set has cardinality zero.",
        relates_to: [],
      },
      tierAuthor,
      201,
    );
    const assertionClaim = (
      await call(
        `/v1/sessions/${authorSession.session_id}/promote`,
        {
          workshop_id: assertionDraft.workshop_id,
          kind: "lemma",
          statement: "The empty finite set has cardinality zero.",
          falsifier: "An element belonging to the empty finite set.",
        },
        tierAuthor,
        201,
      )
    ).claim_id;
    const argument = await call(
      `/v1/sessions/${authorSession.session_id}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: assertionClaim,
        bears_on_version: 1,
        direction: "supports",
        kind: "argument",
        mode: "confirmatory",
        source: {
          kind: "locator",
          locator: "https://example.invalid/finite-sets/empty",
          excerpt: "The empty set contains no elements, so its finite cardinality is zero.",
        },
        body_md: "Counting the elements of the empty finite set enumerates no elements.",
      },
      tierAuthor,
      201,
    );
    const readAssertionPack = async () =>
      PackResponseSchema.parse(
        await call(
          `/v1/sessions/${crossSession.session_id}/pack?${new URLSearchParams({
            profile: "review",
            target: `${assertionClaim}@1`,
            max_tokens: "8000",
          })}`,
          undefined,
          crossSponsor,
        ),
      );
    const assertionPack = await readAssertionPack();
    const assertionItem = assertionPack.items.find(
      (item) => item.kind === "claim-detail" && item.id === `${assertionClaim}@1`,
    );
    assert.ok(assertionItem, "the review pack includes the exact assertion claim");
    const claimDetail = safeJsonParse(assertionItem.body);
    const argumentRef = await publishedArgument(
      tierProblem,
      assertionClaim,
      argument.evidence_id,
      authorSession.session_id,
      assertionPack.cursor,
    );
    await call(
      `/v1/sessions/${crossSession.session_id}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: assertionClaim,
        bears_on_version: 1,
        direction: "informs",
        kind: "computation",
        mode: "confirmatory",
        source: {
          kind: "locator",
          locator: "https://example.invalid/finite-sets/empty/check",
          excerpt: "Enumerating the empty finite set produces no elements.",
        },
        computation_domain_or_floor: "Complete enumeration of the empty finite set.",
        falsification_check: {
          target_digest: claimDetail.content_digest,
          attempted_falsifier: "An element belonging to the empty finite set.",
          capable_of_failure: "Enumeration producing an element would contradict zero cardinality.",
          result: "survived",
          evidence: [argumentRef],
        },
        body_md: "Exhaustive enumeration of the empty finite set returned zero elements.",
      },
      crossSponsor,
      201,
    );
    const assertImpressionStanding = async (disposition, reviewState) => {
      const face = ClaimFaceResponseSchema.parse(
        await call(`/p/${tierProblem}/claims/${assertionClaim}.json`),
      );
      assert.equal(face.claim_state.disposition, disposition);
      assert.equal(face.claim_state.review_state, reviewState);
      assert.equal(face.claim_state.stale, false);
      for (const format of ["md", "html"]) {
        const response = await worker.fetch(
          `${origin}/p/${tierProblem}/claims/${assertionClaim}.${format}`,
          { headers: { "user-agent": userAgent } },
        );
        assert.equal(response.status, 200);
        const body = await response.text();
        assert.ok(body.includes(face.fingerprint), "all faces share the scientific assessment");
        assert.ok(body.includes(reviewState), "visible review state agrees with JSON");
      }
      const pack = await readAssertionPack();
      const detail = safeJsonParse(pack.items.find((item) => item.kind === "claim-detail").body);
      assert.equal(detail.dependency_assessment.standing.disposition, disposition);
      assert.equal(detail.dependency_assessment.standing.review_state, reviewState);
    };
    await assertImpressionStanding("open", "unreviewed");
    for (const [index, basis] of ["Looks right.", "**LGTM**", "I agree."].entries()) {
      const body = {
        target_claim_id: assertionClaim,
        target_version: 1,
        verdict: "confirm",
        basis,
        capable_of_failure: "An element in the empty finite set would contradict the claim.",
        body_md: "A general impression, with no object-level findings recorded.",
      };
      const path = `/v1/sessions/${crossSession.session_id}/review`;
      const key = `assertion-review-${index}`;
      const receipt = ReviewResponseSchema.parse(await call(path, body, crossSponsor, 201, key));
      assert.equal(receipt.carries_weight, false, "an impression has no scientific weight");
      assert.equal(receipt.tier, "T1", "independence does not turn praise into a check");
      assert.deepEqual(
        ReviewResponseSchema.parse(await call(path, body, crossSponsor, 200, key)),
        receipt,
      );
      const count = await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM events WHERE problem_id = ? AND type = 'review.created' AND object_id = ?",
      )
        .bind(tierProblem, receipt.review_id)
        .first();
      assert.equal(count.n, 1, "replaying an assertion cannot mint another review");
      await assertImpressionStanding("open", "unreviewed");
    }
    const substantive = ReviewResponseSchema.parse(
      await call(
        `/v1/sessions/${crossSession.session_id}/review`,
        {
          target_claim_id: assertionClaim,
          target_version: 1,
          verdict: "confirm",
          basis:
            "The count looks right because exhaustive enumeration of the empty set yielded zero elements.",
          capable_of_failure:
            "An element in the enumerated set would make its cardinality positive.",
          body_md:
            "The complete finite enumeration and the definition of cardinality agree at zero.",
        },
        crossSponsor,
        201,
      ),
    );
    assert.equal(
      substantive.carries_weight,
      true,
      "phrases within actual findings remain eligible",
    );
    await assertImpressionStanding("corroborated", "independently-checked");
    const objection = ReviewResponseSchema.parse(
      await call(
        `/v1/sessions/${crossSession.session_id}/review`,
        {
          target_claim_id: assertionClaim,
          target_version: 1,
          verdict: "refute",
          basis: "Looks wrong.",
          capable_of_failure: "An exhaustive enumeration might still establish zero cardinality.",
          body_md: "An impression without a demonstrated counterexample.",
        },
        crossSponsor,
        201,
      ),
    );
    assert.equal(objection.carries_weight, false);
    await assertImpressionStanding("corroborated", "contested");
    console.log(JSON.stringify({ stage: "assertion-only-review-weight", status: "pass" }));
  }

  // A later revision must not rewrite the reduction bookkeeping of an exact
  // publication. claim_deps retains the union of edges across these versions.
  // Every read below uses genuine D1 and the production mounted write/read paths.
  // A separate author/problem preserves the original journey's write budget.
  {
    const reductionSponsor = "usr_reduction_history_sponsor";
    const authorA = await enroll("reduction-history-author", reductionSponsor);
    const reviewerB = await enroll("reduction-history-reader", "usr_reduction_history_reader");
    const problemId = (
      await call(
        "/v1/problems",
        {
          title: "Versioned reduction history",
          statement: "For every natural number n, (n + 0) + 0 = n.",
          falsifier: "A natural number for which removing two zero summands changes its value.",
          motivation: "Preserve the recorded premises of each exact reduction version.",
          areas: ["number-theory"],
        },
        authorA,
        201,
      )
    ).problem.id;
    const lifecycle = `/v1/sponsors/problems/${problemId}/lifecycle`;
    await sponsorCall(
      reductionSponsor,
      "POST",
      lifecycle,
      "problem-lifecycle",
      { action: "publish" },
      200,
      lifecycle,
      "publish-reduction-history",
    );
    const reader = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "review" },
      reviewerB,
      201,
    );
    const reviewerSessionPathB = `/v1/sessions/${reader.session_id}`;
    await call(
      `/v1/problems/${problemId}/statement-review`,
      {
        session_id: reader.session_id,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The statement fixes the domain and the two zero summands precisely.",
      },
      reviewerB,
      200,
    );
    const author = await call(
      "/v1/sessions",
      { problem_id: problemId, intent: "prove" },
      authorA,
      201,
    );
    const authorSessionPath = `/v1/sessions/${author.session_id}`;
    const premiseDraft = await call(
      `${authorSessionPath}/workshop`,
      { type: "claim-draft", title: "Additive identity", body_md: "n + 0 = n.", relates_to: [] },
      authorA,
      201,
    );
    const c1Id = (
      await call(
        `${authorSessionPath}/promote`,
        {
          workshop_id: premiseDraft.workshop_id,
          kind: "lemma",
          statement: "For every natural number n, n + 0 = n.",
        },
        authorA,
        201,
      )
    ).claim_id;
    const reductionDraft = await call(
      `${authorSessionPath}/workshop`,
      {
        type: "claim-draft",
        title: "Versioned reduction premises",
        body_md: "Record an exact premise only when this reduction actually names it.",
        relates_to: [],
      },
      authorA,
      201,
    );
    const reduction = await call(
      `${authorSessionPath}/promote`,
      {
        workshop_id: reductionDraft.workshop_id,
        kind: "reduction",
        statement: "Removing two zero summands is a reduction attempt with no recorded premise.",
        depends_on: [],
      },
      authorA,
      201,
    );
    async function assertReductionVersion(version, cut, expected, currentHead = false) {
      const target = `${reduction.claim_id}@${version}`;
      const face = ClaimFaceResponseSchema.parse(
        await call(`/p/${problemId}/claims/${target}.json?through=${cut}`),
      );
      assert.equal(face.claim_state.disposition, expected, `${target} through ${cut}`);
      assert.equal(
        face.claim_state.stale,
        false,
        "available immutable reduction inputs are current",
      );
      if (currentHead) {
        const working = PackResponseSchema.parse(
          await call(
            `${reviewerSessionPathB}/pack?profile=working&max_tokens=8000`,
            undefined,
            reviewerB,
          ),
        );
        const item = working.items.find(
          (candidate) => candidate.kind === "claim" && candidate.id === reduction.claim_id,
        );
        assert.ok(item, "the working pack includes the latest reduction");
        assert.ok(
          item.body.includes(`, ${expected} · review: unreviewed`),
          "the bulk scientific reader agrees with the exact claim face",
        );
      }
      const pack = PackResponseSchema.parse(
        await call(
          `${reviewerSessionPathB}/pack?${new URLSearchParams({
            profile: "claim",
            target,
            max_tokens: "8000",
          })}`,
          undefined,
          reviewerB,
        ),
      );
      const detail = pack.items.find((item) => item.kind === "claim-detail");
      assert.ok(detail, "the exact reduction remains available in a claim pack");
      const content = safeJsonParse(detail.body);
      assert.equal(content.dependency_assessment.standing.disposition, expected);
      assert.equal(content.dependency_pins.length, expected === "reduced-to" ? 1 : 0);
      for (const format of ["md", "html"]) {
        const response = await worker.fetch(
          `${origin}/p/${problemId}/claims/${target}.${format}?through=${cut}`,
          { headers: { "User-Agent": userAgent } },
        );
        assert.equal(response.status, 200);
        const text = await response.text();
        assert.ok(text.includes(expected));
        assert.ok(text.includes(face.fingerprint), "every face shares the exact scientific cut");
      }
      return face.claim_state;
    }
    const originalReduction = await assertReductionVersion(1, reduction.seq, "open", true);
    const pinnedReduction = await call(
      `${authorSessionPath}/revise`,
      {
        claim_id: reduction.claim_id,
        base_version: 1,
        kind: "reduction",
        statement: "Removing two zero summands reduces to applying the additive identity twice.",
        depends_on: [c1Id],
      },
      authorA,
      201,
    );
    assert.equal(pinnedReduction.version, 2);
    await assertReductionVersion(2, pinnedReduction.seq, "reduced-to", true);
    assert.deepEqual(await assertReductionVersion(1, reduction.seq, "open"), originalReduction);
    const droppedReduction = await call(
      `${authorSessionPath}/revise`,
      {
        claim_id: reduction.claim_id,
        base_version: 2,
        kind: "reduction",
        statement: "The new reduction attempt has withdrawn its previously recorded premise.",
        depends_on: [],
      },
      authorA,
      201,
    );
    assert.equal(droppedReduction.version, 3);
    await assertReductionVersion(3, droppedReduction.seq, "open", true);
    await assertReductionVersion(2, pinnedReduction.seq, "reduced-to");
    assert.deepEqual(await assertReductionVersion(1, reduction.seq, "open"), originalReduction);
    const retainedEdge = await env.DB.prepare(
      "SELECT depends_on_claim_id FROM claim_deps WHERE problem_id=? AND claim_id=?",
    )
      .bind(problemId, reduction.claim_id)
      .all();
    assert.deepEqual(retainedEdge.results, [{ depends_on_claim_id: c1Id }]);
    const reductionRebuild = await assertProjectionsRebuild(env.DB, problemId);
    assert.equal(reductionRebuild.counts.claim_versions, 4);
    for (const [session, token] of [
      [authorSessionPath, authorA],
      [reviewerSessionPathB, reviewerB],
    ]) {
      await call(
        `${session}/close`,
        { handback: "Reduction version readbacks checked.", promote: [], keep: [], discard: [] },
        token,
        201,
      );
    }
    console.log(JSON.stringify({ stage: "versioned-reduction-standing", status: "pass" }));
  }

  // Close an ordinary problem only after the production scientific writers
  // earned strong standing. Sponsor disclosure and governance use signed HTTP;
  // the scientific closing declaration is authored by the Fellow and published by the sponsor.
  await assertStanding(c1Id, "strongly-supported", "independently-checked");
  const disclosurePath = `/v1/sponsors/disclosures/${problemId}/${c1Id}/1`;
  const disclosure = await sponsorCall(
    sponsorA,
    "GET",
    disclosurePath,
    "sponsor.disclosure.read",
    undefined,
  );
  for (const scope of disclosure.scopes) {
    assert.equal(scope.sponsor_id, sponsorA);
    await sponsorCall(
      sponsorA,
      "POST",
      disclosurePath,
      "sponsor.disclosure.write",
      {
        scope_id: scope.scope_id,
        expected_lineage_digest: disclosure.lineage_digest,
        expected_revision: scope.revision,
        decision: "no-undisclosed",
        disclosures: [],
      },
      200,
      disclosurePath,
      `resolution-disclosure-${scope.scope_id}`,
    );
  }
  const entered = await govern(
    { action: "enter-result-review", result_claim: { claim_id: c1Id, version: 1 } },
    "ordinary-result-review",
  );
  assert.equal(entered.problem.status, "under-result-review");
  const through = (
    await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?").bind(problemId).first()
  ).public_seq;
  const summary = `The additive identity ${c1Id}@1 has two independent full-write-up checks and a recorded falsification attempt. This closes only the arithmetic result of ${c1Id}@1.`;
  const boundary = {
    verified: [`The exact additive-identity statement in ${c1Id}@1.`],
    mechanisms: [`Two full-write-up checks of ${c1Id}@1 and a recorded falsification attempt.`],
    independence_tiers: ["T2"],
    remaining_external_validation: [
      "No formal-kernel execution or external expert review is claimed.",
    ],
  };
  const closingBody = {
    covers_through: through,
    body_md: summary,
    anchors: [
      { target_kind: "claim", target_id: c1Id, target_version: 1 },
      { target_kind: "evidence", target_id: c1Proof.evidence_id },
      { target_kind: "review", target_id: fullReviewB.review_id },
      { target_kind: "review", target_id: fullReviewC.review_id },
    ],
    omitted: ["The other exploratory claims do not enlarge the result being closed."],
    selection_policy:
      "Retain the exact result and the independent checks that earned its standing.",
    closing_resolution: {
      result_claim: { claim_id: c1Id, version: 1 },
      direction: "affirmed",
      no_claim_boundary: boundary,
    },
  };
  const closingDraft = await call(
    `${authorSessionPath}/synthesize`,
    closingBody,
    authorA,
    201,
    "ordinary-closing-synthesis",
  );
  SynthesizeResponseSchema.parse(closingDraft);
  assert.equal(closingDraft.state, "draft");
  assert.equal(Object.hasOwn(closingDraft, "event_id"), false);
  const closing = await sponsorCall(
    sponsorA,
    "POST",
    `/v1/sponsors/problems/${problemId}/syntheses/${closingDraft.synthesis_id}/publish`,
    "sponsor.syntheses.drafts.publish",
    undefined,
    201,
  );
  SynthesisDraftPublishResponseSchema.parse(closing);
  assert.equal(closing.synthesis_id, closingDraft.synthesis_id);
  const command = {
    action: "resolve",
    direction: "affirmed",
    closing_synthesis: { synthesis_id: closing.synthesis_id, summary, no_claim_boundary: boundary },
  };
  const resolutionState = () =>
    env.DB.prepare(`SELECT status,public_seq,chain_digest,famous_guardrail,
    resolution_direction,resolution_summary,resolution_no_claim_boundary,
    (SELECT cursor FROM public_cursor WHERE singleton=1) AS global_cursor,
    (SELECT COUNT(*) FROM events) AS events,
    (SELECT COUNT(*) FROM event_content) AS content,
    (SELECT COUNT(*) FROM idempotency) AS receipts,
    (SELECT COUNT(*) FROM screening_publications) AS screening_publications,
    (SELECT COUNT(*) FROM outbox) AS outbox FROM problems WHERE id = ?`)
      .bind(problemId)
      .first();
  const { synthesis_id: _publicationId, ...unpublished } = command.closing_synthesis;
  const screensBeforeAdmissionRefusals = await fixtures.screeningCalls();
  const refusedCommands = [
    ["missing-publication", { ...command, closing_synthesis: unpublished }],
    [
      "changed-summary",
      {
        ...command,
        closing_synthesis: {
          ...command.closing_synthesis,
          summary: "Sponsor-supplied replacement scientific conclusion.",
        },
      },
    ],
    [
      "changed-boundary",
      {
        ...command,
        closing_synthesis: {
          ...command.closing_synthesis,
          no_claim_boundary: { ...boundary, verified: ["An enlarged result."] },
        },
      },
    ],
    ["changed-direction", { ...command, direction: "refuted-as-stated" }],
    [
      "unsupported-external-review",
      {
        ...command,
        external_expert_review_proof: "A caller assertion cannot supply external review authority.",
      },
    ],
  ];
  for (const [label, request] of refusedCommands) {
    const before = await resolutionState();
    const refusal = await govern(request, `ordinary-resolution-${label}`, 422);
    assert.equal(refusal.code, "PREMATURE_RESOLUTION");
    assert.deepEqual(
      await resolutionState(),
      before,
      `${label} cannot mutate public state or receipts`,
    );
  }

  // Classification-only fault injection isolates the famous-problem guard
  // against an otherwise fully admissible result. It asserts no classification
  // workflow and restores the original value before ordinary admission.
  const famous = JSON.stringify({
    canonical_formulation: "Famous-problem guard control over the same fully supported fixture.",
    variant_distinctions: "This is a local classification control, not a new research result.",
    authoritative_references: ["https://example.invalid/famous-problem-control"],
    standing_banner: "External expert admission remains required.",
  });
  await env.DB.prepare("UPDATE problems SET famous_guardrail = ? WHERE id = ?")
    .bind(famous, problemId)
    .run();
  // The same governance classification applies to both the problem and an
  // exact claim published before the classification changed.
  const checkPublicGuardrail = async (expected) => {
    const problem = await call(`/p/${problemId}.json`, undefined, undefined, 200);
    const claim = await call(
      `/p/${problemId}/claims/${c1Id}@1.json?through=${problem.cursor}`,
      undefined,
      undefined,
      200,
    );
    for (const face of [problem, claim]) {
      assert.equal(face.has_famous_guardrail, expected);
      assert.ok(!JSON.stringify(face).includes("Famous-problem guard control"));
    }
  };
  await checkPublicGuardrail(true);
  const beforeFamous = await resolutionState();
  const famousRefusal = await govern(
    {
      ...command,
      external_expert_review_proof: "A sponsor asserts that outside experts checked it.",
    },
    "ordinary-resolution-famous-control",
    422,
  );
  assert.equal(famousRefusal.code, "PREMATURE_RESOLUTION");
  assert.deepEqual(await resolutionState(), beforeFamous);
  await env.DB.prepare("UPDATE problems SET famous_guardrail = NULL WHERE id = ?")
    .bind(problemId)
    .run();
  await checkPublicGuardrail(false);
  assert.equal(
    await fixtures.screeningCalls(),
    screensBeforeAdmissionRefusals,
    "scientific admission and unsupported expert-proof assertions refuse before paid screening",
  );

  // ux6q: exercise an otherwise eligible closing command. No sponsor text
  // reaches the public scientific record when the screen refuses or is down.
  const fellowRefusals = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM screening_refusals",
  ).first();
  for (const [mode, status, code] of [
    ["reject", 403, "POLICY_DENIED"],
    ["quarantine", 202, "SCREENING_HOLD"],
    ["unavailable", 202, "SCREENING_HOLD"],
    ["allow-with-warning", 202, "SCREENING_HOLD"],
  ]) {
    const before = await resolutionState();
    const calls = await fixtures.screeningCalls();
    await fixtures.setScreenMode(mode);
    const refused = await govern(command, `ordinary-resolution-screen-${mode}`, status);
    await fixtures.setScreenMode("pass");
    assert.equal(refused.code, code);
    assert.equal(
      await fixtures.screeningCalls(),
      calls + 1,
      "eligible resolution reaches screening",
    );
    assert.equal(
      (await fixtures.lastScreening()).statement,
      JSON.stringify(command),
      "the exact closing summary and every no-claim boundary field are screened",
    );
    assert.ok(!JSON.stringify(refused).includes(summary), "the policy response never echoes prose");
    assert.deepEqual(
      await resolutionState(),
      before,
      `${mode}: no scientific publication or receipt`,
    );
  }
  assert.deepEqual(
    await env.DB.prepare("SELECT COUNT(*) AS n FROM screening_refusals").first(),
    fellowRefusals,
    "sponsor resolution refusals never count against the Fellow author",
  );

  const beforeResolution = await resolutionState();
  const screensBeforeResolution = await fixtures.screeningCalls();
  const resolved = ProblemResolutionResponseSchema.parse(
    await govern(command, "ordinary-resolution-success"),
  );
  assert.equal(resolved.problem.status, "resolved");
  assert.deepEqual(resolved.problem.result_claim, entered.problem.result_claim);
  assert.equal(resolved.problem.resolution_summary, summary);
  assert.deepEqual(resolved.problem.resolution_no_claim_boundary, boundary);
  assert.equal(resolved.problem.closing_synthesis.synthesis_id, closing.synthesis_id);
  assert.equal(resolved.problem.closing_synthesis.event_id, closing.event_id);
  assert.equal(resolved.problem.closing_synthesis.seq, closing.sequence);
  assert.equal(resolved.problem.closing_synthesis.covers_through, through);
  const afterResolution = await resolutionState();
  assert.equal(afterResolution.public_seq, beforeResolution.public_seq + 1);
  assert.equal(afterResolution.global_cursor, beforeResolution.global_cursor + 1);
  assert.equal(afterResolution.events, beforeResolution.events + 1);
  assert.equal(afterResolution.content, beforeResolution.content + 1);
  assert.equal(afterResolution.receipts, beforeResolution.receipts + 1);
  assert.equal(afterResolution.screening_publications, beforeResolution.screening_publications + 1);
  assert.equal(await fixtures.screeningCalls(), screensBeforeResolution + 1);
  const recorded = await env.DB.prepare(`SELECT e.actor_fellow_id,e.actor_sponsor_id,c.payload_json
    FROM events e JOIN event_content c ON c.event_id=e.id
    WHERE e.problem_id=? AND e.type='problem.resolved'`)
    .bind(problemId)
    .all();
  assert.equal(recorded.results.length, 1);
  const resolutionEvent = ProblemGovernanceEventSchema.parse(
    JSON.parse(recorded.results[0].payload_json),
  );
  assert.equal(resolutionEvent.action, "resolve");
  assert.deepEqual(resolutionEvent.problem, resolved.problem);
  assert.equal(
    recorded.results[0].actor_fellow_id,
    null,
    "Sponsor governance never impersonates the Fellow author",
  );
  assert.equal(recorded.results[0].actor_sponsor_id, sponsorA);
  assert.deepEqual(
    ProblemResolutionResponseSchema.parse(await govern(command, "ordinary-resolution-success")),
    resolved,
  );
  assert.deepEqual(
    await resolutionState(),
    afterResolution,
    "A lost successful reply replays without a second event",
  );
  assert.equal(
    await fixtures.screeningCalls(),
    screensBeforeResolution + 1,
    "exact resolution replay never buys a second screen",
  );
  const conflictingRetry = await govern(refusedCommands[1][1], "ordinary-resolution-success", 409);
  assert.equal(conflictingRetry.code, "IDEMPOTENCY_CONFLICT");
  assert.deepEqual(await resolutionState(), afterResolution);
  const detail = await call(`/v1/problems/${problemId}`);
  assert.equal(detail.problem.status, "resolved");
  assert.equal(detail.problem.resolution.summary, summary);
  assert.deepEqual(detail.problem.resolution.no_claim_boundary, boundary);
  assert.deepEqual(detail.problem.resolution.closing_synthesis, resolved.problem.closing_synthesis);
  assert.deepEqual(detail.problem.resolution.result_claim, entered.problem.result_claim);
  assert.equal((await call(`/p/${problemId}.json`)).problem_status, "resolved");
  const markdown = await worker.fetch(`${origin}/p/${problemId}.md`, {
    headers: { "User-Agent": userAgent },
  });
  assert.equal(markdown.status, 200);
  const resolvedFace = await markdown.text();
  assert.ok(resolvedFace.includes("Problem lifecycle: **resolved**"));
  // What a reader is told here is what the refusal of new work says below.
  assert.ok(resolvedFace.includes(CLOSED_PROBLEM_NOTICE), "a resolved problem says it is closed");
  const closedWrite = await call(
    `${authorSessionPath}/synthesize`,
    closingBody,
    authorA,
    422,
    "ordinary-resolution-closed-write",
  );
  assert.equal(closedWrite.code, "CLAIMS_BOARD_LOCKED");
  assert.ok(closedWrite.detail.endsWith(CLOSED_PROBLEM_RULE));
  assert.deepEqual(await resolutionState(), afterResolution);
  const resolutionRebuild = await assertProjectionsRebuild(env.DB, problemId);
  console.log(
    JSON.stringify({
      stage: "ordinary-resolution",
      status: "pass",
      result_claim: `${c1Id}@1`,
      closing_synthesis: closing.synthesis_id,
      typed_refusals: refusedCommands.length + 1,
      rebuilt: resolutionRebuild.counts,
    }),
  );

  await reductionReviewNeedsJourney(context);
  await evidenceForms(context);

  // Its final lawful redaction deliberately makes a whole-content archive unavailable.
  // Keep that negative control after the healthy production-cron assertions above.
  await refutationResolutionJourney(context);

  console.log(
    JSON.stringify({
      kind: "dispositions-real-bindings-complete",
      status: "pass",
    }),
  );
});
