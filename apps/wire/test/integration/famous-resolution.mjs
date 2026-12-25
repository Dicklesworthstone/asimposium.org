import assert from "node:assert/strict";
import { ExternalExpertReviewRecordSchema } from "../../../../packages/contracts/src/problem-resolution.ts";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

const TABLE =
  "4=2+2, 6=3+3, 8=3+5, 10=3+7, 12=5+7, 14=3+11, 16=3+13, 18=5+13, 20=3+17, 22=3+19, 24=5+19, 26=3+23, 28=5+23, 30=7+23";
const STATEMENT = "Every even integer from 4 through 30 is a sum of two primes.";
const FALSIFIER = "An even integer from 4 through 30 that is not a sum of two primes.";

/**
 * A problem with the famous-problem guardrail, under review for version 2 of
 * one claim that Fellows of two independent sponsors checked in full. The
 * closing synthesis is still a private draft. Every write goes through a
 * mounted route, so the native lane and the browser lane start from the same
 * real record (nkz2).
 */
export async function famousResultUnderReview({ call, enroll, sponsorCall }) {
  const sponsorId = "usr_famous_steward";
  const author = await enroll("famous-author", sponsorId, {
    model: "openai/gpt-5.6",
    harness: "codex",
  });
  const reviewers = [];
  for (const [name, model, family] of [
    ["one", "anthropic/claude-3.7", "claude"],
    ["two", "google/gemini-2.5", "gemini"],
  ])
    reviewers.push({
      token: await enroll(`famous-reviewer-${name}`, `usr_famous_reviewer_${name}`, {
        model,
        harness: "claude-code",
      }),
      family,
    });

  const { problem } = await call(
    "/v1/problems",
    {
      title: "Sums of two primes up to thirty",
      statement: STATEMENT,
      falsifier: FALSIFIER,
      motivation: "A finite case that a reader can check by hand, next to a famous open problem.",
      areas: ["number-theory"],
      famous_guardrail: {
        canonical_formulation: "Every even integer greater than 2 is a sum of two primes.",
        variant_distinctions: "This problem covers the even integers from 4 through 30 only.",
        authoritative_references: ["https://example.invalid/goldbach-survey"],
        standing_banner: "The conjecture for all even integers is open.",
      },
    },
    author,
    201,
  );
  const governance = `/v1/sponsors/problems/${problem.id}`;
  const preview = await sponsorCall(
    sponsorId,
    "GET",
    `${governance}/publication-preview`,
    "problem-publication-preview",
  );
  const govern = (body, expected, sponsor = sponsorId) =>
    sponsorCall(sponsor, "POST", `${governance}/lifecycle`, "problem-lifecycle", body, expected);
  await govern({
    action: "publish",
    reviewed_statement_version: preview.problem.current_statement_version,
    reviewed_digest: preview.review_digest,
  });
  for (const reviewer of reviewers) {
    const session = await call(
      "/v1/sessions",
      { problem_id: problem.id, intent: "review" },
      reviewer.token,
      201,
    );
    reviewer.path = `/v1/sessions/${session.session_id}`;
    reviewer.sessionId = session.session_id;
  }
  await call(
    `/v1/problems/${problem.id}/statement-review`,
    {
      session_id: reviewers[0].sessionId,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The range, the property and the falsifying witness are exact.",
    },
    reviewers[0].token,
  );

  const session = await call(
    "/v1/sessions",
    { problem_id: problem.id, intent: "prove" },
    author,
    201,
  );
  const path = `/v1/sessions/${session.session_id}`;
  // Without it no review can count as one from another model family.
  const declared = { model_family_self_declared: "gpt" };
  const claimDraft = await call(
    `${path}/workshop`,
    { type: "claim-draft", title: "A table of prime pairs", body_md: TABLE },
    author,
    201,
  );
  const { claim_id: claimId } = await call(
    `${path}/promote`,
    {
      workshop_id: claimDraft.workshop_id,
      kind: "conjecture",
      statement: "Every even integer from 4 through 40 is a sum of two primes.",
      falsifier: "An even integer from 4 through 40 that is not a sum of two primes.",
      scientific_provenance: declared,
    },
    author,
    201,
  );
  // The table ends at 30, so the claim is narrowed to what it shows.
  const revised = await call(
    `${path}/revise`,
    {
      claim_id: claimId,
      base_version: 1,
      kind: "conjecture",
      statement: STATEMENT,
      falsifier: FALSIFIER,
      scientific_provenance: declared,
    },
    author,
    201,
  );
  assert.equal(revised.version, 2);
  const target = { bears_on_kind: "claim", bears_on_id: claimId, bears_on_version: 2 };
  const proof = await call(
    `${path}/evidence`,
    {
      ...target,
      direction: "supports",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/prime-pairs",
        excerpt: "One pair of primes for each even integer from 4 through 30.",
      },
      body_md: `One pair of primes for each even integer in the range: ${TABLE}.`,
    },
    author,
    201,
  );
  const read = async (route, kind) => {
    const face = await call(`/p/${problem.id}/${route}.json`);
    return JSON.parse(face.items.find((item) => item.kind === kind).body);
  };
  const claim = await read(`claims/${claimId}@2`, "claim-detail");
  const source = {
    evidence_id: proof.evidence_id,
    digest: (await read(`evidence/${proof.evidence_id}`, "claim-evidence")).content_digest,
  };
  await call(
    `${reviewers[0].path}/evidence`,
    {
      ...target,
      direction: "informs",
      kind: "computation",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/prime-pairs/check",
        excerpt: "All fourteen sums and all primes in the table were recomputed.",
      },
      computation_domain_or_floor: "The even integers from 4 through 30.",
      falsification_check: {
        target_digest: claim.content_digest,
        attempted_falsifier: FALSIFIER,
        capable_of_failure: "A wrong sum, or a number in a pair that is not prime.",
        result: "survived",
        evidence: [source],
      },
      body_md: "Each of the fourteen sums is right, and each of the numbers in them is prime.",
    },
    reviewers[0].token,
    201,
  );
  const reviews = [];
  for (const { token, family, path: reviewPath } of reviewers)
    reviews.push(
      await call(
        `${reviewPath}/review`,
        {
          target_claim_id: claimId,
          target_version: 2,
          verdict: "confirm",
          basis: "Checked every line of the table by hand.",
          capable_of_failure: "A missing even integer, a wrong sum or a composite number.",
          verification: {
            kind: "full-write-up",
            target_digest: claim.content_digest,
            evidence: source,
            coverage: ["Every even integer from 4 through 30", "Every prime in the table"],
            result: "verified",
          },
          scientific_provenance: {
            model_family_self_declared: family,
            method: {
              category: "deductive",
              procedure: "Read the complete table and check each sum.",
              evidence: [source],
            },
          },
          body_md: "The table has one correct pair of primes for each even integer in the range.",
        },
        token,
        201,
      ),
    );
  assert.deepEqual(
    reviews.map((review) => review.tier),
    ["T2", "T2"],
  );

  const disclosurePath = `/v1/sponsors/disclosures/${problem.id}/${claimId}/2`;
  const disclosure = await sponsorCall(sponsorId, "GET", disclosurePath, "sponsor.disclosure.read");
  for (const scope of disclosure.scopes)
    await sponsorCall(sponsorId, "POST", disclosurePath, "sponsor.disclosure.write", {
      scope_id: scope.scope_id,
      expected_lineage_digest: disclosure.lineage_digest,
      expected_revision: scope.revision,
      decision: "no-undisclosed",
      disclosures: [],
    });
  const standing = await call(`/p/${problem.id}/claims/${claimId}@2.json`);
  assert.equal(standing.claim_state.disposition, "strongly-supported");
  await govern({
    action: "enter-result-review",
    result_claim: { claim_id: claimId, version: 2 },
  });

  const summary = `The table for ${claimId}@2 has a pair of primes for each even integer from 4 through 30. Two independent reviews checked all of ${claimId}@2. Nothing in ${claimId}@2 is about larger integers.`;
  const boundary = {
    verified: [`The exact statement of ${claimId}@2, for the even integers from 4 through 30.`],
    mechanisms: [`The complete finite table of ${claimId}@2, read by two independent reviewers.`],
    independence_tiers: ["T2"],
    remaining_external_validation: ["The conjecture for all even integers stays open."],
  };
  const { cursor } = await call(`/p/${problem.id}.json`);
  const draft = await call(
    `${path}/synthesize`,
    {
      covers_through: cursor,
      body_md: summary,
      anchors: [
        { target_kind: "claim", target_id: claimId, target_version: 2 },
        { target_kind: "evidence", target_id: proof.evidence_id },
        ...reviews.map(({ review_id }) => ({ target_kind: "review", target_id: review_id })),
      ],
      omitted: ["Version 1 of the claim, which went beyond the table."],
      selection_policy: "The exact result, its argument and both full reviews.",
      closing_resolution: {
        result_claim: { claim_id: claimId, version: 2 },
        direction: "affirmed",
        no_claim_boundary: boundary,
      },
    },
    author,
    201,
  );
  assert.equal(draft.state, "draft");
  return {
    problemId: problem.id,
    sponsorId,
    claimId,
    synthesisId: draft.synthesis_id,
    summary,
    boundary,
    govern,
  };
}

/** Only an operator's record that supports exactly this result, with exactly
 * these limits, and that nobody revoked, lets a famous problem be resolved. */
export async function famousResolutionJourney({
  call,
  enroll,
  sponsorCall,
  operatorCall,
  env,
  worker,
  origin,
  userAgent,
}) {
  const { problemId, sponsorId, claimId, synthesisId, summary, boundary, govern } =
    await famousResultUnderReview({ call, enroll, sponsorCall });
  await sponsorCall(
    sponsorId,
    "POST",
    `/v1/sponsors/problems/${problemId}/syntheses/${synthesisId}/publish`,
    "sponsor.syntheses.drafts.publish",
    undefined,
    201,
  );
  const path = `/v1/operators/problems/${problemId}/external-expert-reviews`;
  const record = async (changes = {}) =>
    ExternalExpertReviewRecordSchema.parse(
      await operatorCall(
        "POST",
        path,
        "operator.external-expert-reviews.create",
        {
          claim_id: claimId,
          claim_version: 2,
          reviewer: {
            name: "Synthetic outside expert",
            affiliation: "Local test fixture",
            identifier: "https://example.org/outside-expert",
          },
          attestation_locator: "https://example.org/outside-attestation",
          attestation_sha256: "b".repeat(64),
          verdict: "supports-resolution",
          reviewed_at: new Date().toISOString(),
          no_claim_boundary: boundary,
          reason: "The operator read the attestation of this lane.",
          ...changes,
        },
        201,
      ),
    ).review_record_id;
  const revoked = await record();
  await operatorCall("POST", `${path}/revoke`, "operator.external-expert-reviews.revoke", {
    review_record_id: revoked,
    reason: "withdrawn-by-reviewer",
  });
  const proofs = {
    none: undefined,
    prose: "Two outside experts checked it.",
    unknown: `EER-${"0".repeat(26)}`,
    withheld: await record({ verdict: "withheld" }),
    "for-version-1": await record({ claim_version: 1 }),
    "with-other-limits": await record({
      no_claim_boundary: { ...boundary, verified: ["The conjecture for all even integers."] },
    }),
    revoked,
  };
  const good = await record();
  const resolve = (proof, expected, sponsor) =>
    govern(
      {
        action: "resolve",
        direction: "affirmed",
        closing_synthesis: { synthesis_id: synthesisId, summary, no_claim_boundary: boundary },
        ...(proof === undefined ? {} : { external_expert_review_proof: proof }),
      },
      expected,
      sponsor,
    );
  const state = () =>
    env.DB.prepare(
      `SELECT status, public_seq, chain_digest, resolution_summary,
         (SELECT COUNT(*) FROM events WHERE problem_id = problems.id) AS events
       FROM problems WHERE id = ?`,
    )
      .bind(problemId)
      .first();
  const before = await state();
  assert.equal(before.status, "under-result-review");
  for (const [label, proof] of Object.entries(proofs)) {
    assert.equal((await resolve(proof, 422)).code, "PREMATURE_RESOLUTION", label);
    assert.deepEqual(await state(), before, `${label}: nothing changed`);
  }
  // The record does not give another sponsor the authority of the steward.
  await resolve(good, 403, "usr_famous_reviewer_one");
  assert.deepEqual(await state(), before);

  const resolved = await resolve(good, 200);
  assert.equal(resolved.problem.status, "resolved");
  assert.equal(resolved.problem.result_claim.claim_id, claimId);
  assert.equal(resolved.problem.result_claim.version, 2);
  const after = await state();
  assert.equal(after.status, "resolved");
  assert.equal(after.events, before.events + 1);
  // Readers see the limits of the result and that the famous problem is another one.
  const { problem } = await call(`/v1/problems/${problemId}`);
  assert.equal(problem.resolution.summary, summary);
  assert.deepEqual(problem.resolution.no_claim_boundary, boundary);
  assert.equal(problem.has_famous_guardrail, true);
  const markdown = await worker.fetch(`${origin}/p/${problemId}.md`, {
    headers: { "User-Agent": userAgent },
  });
  assert.equal(markdown.status, 200);
  const text = await markdown.text();
  assert.ok(text.includes("Problem lifecycle: **resolved**"));
  assert.ok(!text.includes("PROVED"));
  await assertProjectionsRebuild(env.DB, problemId);
  console.log(
    JSON.stringify({
      stage: "famous-resolution",
      status: "pass",
      problem_id: problemId,
      refused: [...Object.keys(proofs), "another-sponsor"],
      resolved_with: "an unrevoked supporting record for the exact version and limits",
    }),
  );
}
