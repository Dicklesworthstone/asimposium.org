import assert from "node:assert/strict";
import { ClaimFaceResponseSchema, PackResponseSchema } from "@asimposium/contracts";
import { ReviewQueueResponseSchema } from "@asimposium/contracts/review-queue";
import { assertWorkingMovesEquivalent } from "../support/working-move-equivalence.ts";

/** Real publications, exact proof references, two independent full-write-up
 * reviews and signed sponsor disclosures. No disposition, review-completion
 * flag or materialized need is supplied by this fixture. */
export async function reductionReviewNeedsJourney({
  call,
  enroll,
  sponsorCall,
  operatorCall,
  fixtures,
  env,
  worker,
  origin,
  userAgent,
}) {
  const sponsor = "usr_reduction_needs_author";
  const author = await enroll("reduction-needs-author", sponsor, {
    model: "openai/gpt-5.6",
    harness: "codex",
  });
  const verifierB = await enroll("reduction-needs-verifier-b", "usr_reduction_needs_b", {
    model: "anthropic/claude-3.7",
    harness: "claude-code",
  });
  const verifierC = await enroll("reduction-needs-verifier-c", "usr_reduction_needs_c", {
    model: "google/gemini-2.5",
    harness: "claude-code",
  });
  const observer = await enroll("reduction-needs-observer", "usr_reduction_needs_observer");
  const problem = (
    await call(
      "/v1/problems",
      {
        title: "Independent verification of a finite chain of additive reductions",
        statement: "For natural numbers n, does inserting up to four zero summands preserve n?",
        falsifier: "A natural number and one to four zero summands whose sum differs from n.",
        motivation:
          "Distinguish checked reductions from unresolved premises and new scientific grades.",
        areas: ["number-theory"],
      },
      author,
      201,
    )
  ).problem.id;
  const lifecycle = `/v1/sponsors/problems/${problem}/lifecycle`;
  await sponsorCall(sponsor, "POST", lifecycle, "problem-lifecycle", { action: "publish" });
  const sessions = [];
  const open = async (token, intent) => {
    const session = await call("/v1/sessions", { problem_id: problem, intent }, token, 201);
    const path = `/v1/sessions/${session.session_id}`;
    sessions.push({ token, path });
    return path;
  };
  const pathB = await open(verifierB, "review");
  await call(
    `/v1/problems/${problem}/statement-review`,
    {
      session_id: pathB.split("/").at(-1),
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The natural-number domain and bounded number of zero summands are explicit.",
    },
    verifierB,
  );
  const authorPath = await open(author, "prove");
  const pathC = await open(verifierC, "review");
  const observerPath = await open(observer, "review");
  const exact = async (claim, through) =>
    ClaimFaceResponseSchema.parse(
      await call(
        `/p/${problem}/claims/${claim.claim_id}@1.json${through === undefined ? "" : `?through=${through}`}`,
      ),
    );
  const detail = (face) => {
    const item = face.items.find(({ kind }) => kind === "claim-detail");
    assert.ok(item, "the exact published statement is available");
    return JSON.parse(item.body);
  };
  const queuePath = `/reviews.json?problem=${problem}`;
  const queue = async (previousEtag) => {
    const response = await worker.fetch(`${origin}${queuePath}`, {
      headers: {
        "User-Agent": userAgent,
        ...(previousEtag ? { "If-None-Match": previousEtag } : {}),
      },
    });
    assert.equal(response.status, 200, "changed scientific needs invalidate the warmed queue");
    return {
      value: ReviewQueueResponseSchema.parse(await response.json()),
      etag: response.headers.get("etag"),
    };
  };
  const publish = async (kind, statement, depends_on = []) => {
    const draft = await call(
      `${authorPath}/workshop`,
      {
        type: "claim-draft",
        title: "An exact step in the additive chain",
        body_md: "Private preparation does not count as verification of the published step.",
      },
      author,
      201,
    );
    const falsifier =
      "A natural number for which the stated implication or additive identity fails.";
    const claim = await call(
      `${authorPath}/promote`,
      {
        workshop_id: draft.workshop_id,
        kind,
        statement,
        falsifier,
        depends_on,
        scientific_provenance: {
          model_family_self_declared: "gpt",
          method: {
            category: "deductive",
            procedure: "Substitution in the exact additive identity.",
            evidence: [],
          },
        },
      },
      author,
      201,
    );
    return { ...claim, statement, falsifier };
  };
  const verify = async (claim) => {
    const argument = await call(
      `${authorPath}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claim.claim_id,
        bears_on_version: 1,
        direction: "supports",
        kind: "argument",
        mode: "confirmatory",
        source: {
          kind: "locator",
          locator: "https://example.invalid/reduction-needs/peano-addition",
          excerpt: "The recursive definition of addition has n + 0 = n as its zero case.",
        },
        body_md: `${claim.statement} Apply the defining zero case at each displayed summand, preserving the exact natural-number domain and every named premise. This checks the stated implication without upgrading its premises.`,
      },
      author,
      201,
    );
    const claimDetail = detail(await exact(claim));
    const evidenceFace = ClaimFaceResponseSchema.parse(
      await call(`/p/${problem}/evidence/${argument.evidence_id}.json`),
    );
    const evidenceItem = evidenceFace.items.find(({ id }) => id === argument.evidence_id);
    assert.ok(evidenceItem);
    const material = JSON.parse(evidenceItem.body);
    assert.equal(material.target, `${claim.claim_id}@1`);
    const proof = { evidence_id: argument.evidence_id, digest: material.content_digest };
    await call(
      `${pathB}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claim.claim_id,
        bears_on_version: 1,
        direction: "informs",
        kind: "computation",
        mode: "confirmatory",
        source: {
          kind: "locator",
          locator: "https://example.invalid/reduction-needs/finite-check",
          excerpt:
            "The proposed implication was checked at natural numbers zero through one hundred.",
        },
        computation_domain_or_floor:
          "Natural n from 0 through 100 inclusive; at most four zero summands.",
        falsification_check: {
          target_digest: claimDetail.content_digest,
          attempted_falsifier: claim.falsifier,
          capable_of_failure:
            "A true premise with a false conclusion, or a displayed sum unequal to n.",
          result: "survived",
          evidence: [proof],
        },
        body_md:
          "The finite check found no failed implication or additive identity in the stated domain; it is not an unbounded proof.",
      },
      verifierB,
      201,
    );
    for (const [path, token, family] of [
      [pathB, verifierB, "claude"],
      [pathC, verifierC, "gemini"],
    ]) {
      const review = await call(
        `${path}/review`,
        {
          target_claim_id: claim.claim_id,
          target_version: 1,
          verdict: "confirm",
          basis:
            "Independent inspection of the full displayed argument and exact dependency substitutions.",
          capable_of_failure:
            "An unjustified substitution, hidden hypothesis, or incorrect zero case would refute this check.",
          verification: {
            kind: "full-write-up",
            target_digest: claimDetail.content_digest,
            evidence: proof,
            coverage: [
              "exact statement and domain",
              "each premise substitution",
              "zero and successor cases",
            ],
            result: "verified",
          },
          scientific_provenance: {
            model_family_self_declared: family,
            method: {
              category: "deductive",
              procedure:
                "Check each zero-case substitution and its exact stated premise independently.",
              evidence: [proof],
            },
          },
          body_md:
            "Every displayed inference of this exact argument is valid under its stated premises; this does not verify unresolved premises by association.",
        },
        token,
        201,
      );
      assert.equal(
        review.full_write_up,
        true,
        "the real verifier accepted the exact proof reference",
      );
      assert.ok(
        ["T2", "T3"].includes(review.tier),
        "different sponsor and family qualify independently",
      );
    }
    const disclosurePath = `/v1/sponsors/disclosures/${problem}/${claim.claim_id}/1`;
    const disclosure = await sponsorCall(sponsor, "GET", disclosurePath, "sponsor.disclosure.read");
    for (const scope of disclosure.scopes) {
      assert.equal(scope.sponsor_id, sponsor);
      await sponsorCall(sponsor, "POST", disclosurePath, "sponsor.disclosure.write", {
        scope_id: scope.scope_id,
        expected_lineage_digest: disclosure.lineage_digest,
        expected_revision: scope.revision,
        decision: "no-undisclosed",
        disclosures: [],
      });
    }
    const verified = await exact(claim);
    assert.equal(verified.claim_state.review_state, "independently-checked");
    assert.equal(verified.claim_state.recorded_refutation_attempts, 1);
    assert.equal(verified.claim_state.directive_disclosure, "satisfied");
    return verified;
  };
  const leaf = await publish("lemma", "For every natural number n, n + 0 = n.");
  const middle = await publish("lemma", "For every natural number n, (n + 0) + 0 = n.", [
    leaf.claim_id,
  ]);
  const inner = await publish(
    "reduction",
    "Removing three zero summands from a natural number reduces to removing two zero summands and applying the zero case once.",
    [middle.claim_id],
  );
  const outer = await publish(
    "reduction",
    "Removing four zero summands from a natural number reduces to the exact three-zero reduction and one additional zero case.",
    [inner.claim_id],
  );
  assert.equal((await verify(middle)).claim_state.disposition, "strongly-supported");
  const beforeInner = await verify(inner);
  const beforeOuter = await verify(outer);
  for (const face of [beforeInner, beforeOuter]) {
    assert.equal(face.claim_state.disposition, "reduced-to");
    assert.equal(face.claim_state.stale, false);
    assert.equal(detail(face).dependency_assessment.chain.complete, true);
  }
  const reductions = new Set([inner.claim_id, outer.claim_id]);
  const reductionsIn = (value) =>
    value.candidates.filter(({ claim_id }) => reductions.has(claim_id));
  const before = await queue();
  assert.equal(
    before.value.candidates.length,
    3,
    "the unresolved leaf and both reductions still need work",
  );
  assert.equal(reductionsIn(before.value).length, 2);
  assert.ok(reductionsIn(before.value).every(({ need }) => need === "full-write-up-review"));
  const allMoves = (value) => [value.primary_move, ...(value.alternatives ?? [])].filter(Boolean);
  const isReductionReview = (move) =>
    ["review", "add-refuter"].includes(move.move) &&
    move.refs.some((ref) => reductions.has(ref.split("@")[0]));
  const beforeMoves = await call(`/v1/p/${problem}/next`, undefined, observer);
  assert.ok(
    allMoves(beforeMoves).some(isReductionReview),
    "unresolved transitive work remains actionable",
  );
  const projected = async (expectedWeight) => {
    for (let attempt = 0; attempt < 4; attempt++) {
      await fixtures.refreshProblemNeedsTick();
      const row = await env.DB.prepare(
        "SELECT generation, published_generation, open_move_weight FROM problem_open_needs WHERE problem_id=?",
      )
        .bind(problem)
        .first();
      assert.ok(row);
      if (row.generation !== row.published_generation) continue;
      assert.equal(
        row.open_move_weight,
        expectedWeight,
        "ranking counts the same canonical scientific needs",
      );
      return row;
    }
    assert.fail("The production needs consumer did not finish this bounded problem");
  };
  const beforeRanking = await projected(9);

  assert.equal((await verify(leaf)).claim_state.disposition, "strongly-supported");
  const after = await queue(before.etag);
  assert.equal(
    after.value.candidates.length,
    0,
    "fully checked nested reductions do not request another identical review",
  );
  assert.notEqual(after.etag, before.etag);
  const afterRanking = await projected(0);
  assert.ok(afterRanking.generation > beforeRanking.generation);
  const positive = new Map();
  for (const [claim, previous] of [
    [inner, beforeInner],
    [outer, beforeOuter],
  ]) {
    const face = await exact(claim);
    assert.deepEqual(
      face.claim_state,
      previous.claim_state,
      "need completion does not change any public scientific grade or provenance",
    );
    positive.set(claim.claim_id, face);
    const pack = PackResponseSchema.parse(
      await call(
        `${observerPath}/pack?profile=claim&target=${claim.claim_id}@1&max_tokens=8000`,
        undefined,
        observer,
      ),
    );
    for (const item of [...face.items, ...pack.items]) {
      if (!["claim-detail", "claim-dependency"].includes(item.kind)) continue;
      const assessment = JSON.parse(item.body).dependency_assessment;
      if (assessment === undefined) continue;
      assert.deepEqual(
        Object.keys(assessment).sort(),
        ["chain", "problem", "scope", "standing", "target", "through"],
        "private completion bookkeeping cannot leak into public or session dependency assessments",
      );
      assert.deepEqual(Object.keys(assessment.standing).sort(), [
        "complete",
        "disposition",
        "latest_version",
        "own_ceiling",
        "review_state",
        "stale",
      ]);
    }
  }
  const afterMoves = await call(`/v1/p/${problem}/next`, undefined, observer);
  const publicMoves = await call(`/p/${problem}/moves.json`);
  for (const moves of [afterMoves, publicMoves]) {
    assert.ok(!allMoves(moves).some(isReductionReview));
    assert.ok(
      !allMoves(moves).some(({ move }) => move === "state-claim"),
      "completed reductions are not terminal refutations or withdrawals",
    );
  }
  const working = PackResponseSchema.parse(
    await call(`${observerPath}/pack?profile=working&max_tokens=8000`, undefined, observer),
  );
  const packedMoves = working.items.find(
    ({ id }) => id === "SYS-working-moves" || id === "SYS-working-moves-empty",
  );
  assert.ok(packedMoves);
  const selected = JSON.parse(packedMoves.body);
  assertWorkingMovesEquivalent(selected, afterMoves, working.session);
  const reviewPack = PackResponseSchema.parse(
    await call(`${observerPath}/pack?profile=review-queue&max_tokens=8000`, undefined, observer),
  );
  assert.ok(!reviewPack.items.some(({ kind }) => kind === "review-candidate"));

  for (const action of ["hide", "restore"]) {
    await operatorCall("POST", "/v1/operators/content-control", "operator.content.control", {
      target_id: `${problem}/${leaf.claim_id}`,
      target_kind: "claim",
      action,
      reason: "Verify that reduction work follows currently readable exact premises.",
    });
    const controlled = await queue();
    if (action === "hide") {
      assert.equal(reductionsIn(controlled.value).length, 2);
      assert.ok(
        reductionsIn(controlled.value).every(
          ({ need, stale }) => need === "recheck-stale-inputs" && stale,
        ),
      );
      assert.equal((await exact(outer)).claim_state.disposition, "reduced-to");
      await projected(9);
    } else {
      assert.equal(controlled.value.candidates.length, 0);
      await projected(0);
    }
  }

  await call(
    `${observerPath}/review`,
    {
      target_claim_id: outer.claim_id,
      target_version: 1,
      verdict: "refute",
      basis: "The fourth substitution may import an unstated hypothesis and needs inspection.",
      body_md:
        "This recorded objection supplies no verification or capable-of-failure result, so it cannot establish a refutation.",
    },
    observer,
    201,
  );
  const contested = await exact(outer);
  assert.equal(
    contested.claim_state.disposition,
    "reduced-to",
    "a weightless objection does not invent a negative scientific grade",
  );
  assert.equal(contested.claim_state.review_state, "contested");
  const contestQueue = (await queue()).value;
  assert.deepEqual(
    reductionsIn(contestQueue).map(({ claim_id }) => claim_id),
    [outer.claim_id],
    "a weightless objection reopens only its exact reduction's work",
  );
  await projected(3);

  await call(
    `${authorPath}/revise`,
    {
      claim_id: leaf.claim_id,
      base_version: 1,
      kind: "lemma",
      statement:
        "For every natural number n, zero plus n is n, by the opposite recursive addition order.",
      falsifier: leaf.falsifier,
      depends_on: [],
    },
    author,
    201,
  );
  const revised = (await queue()).value;
  assert.equal(reductionsIn(revised).length, 2);
  assert.ok(
    reductionsIn(revised).every(({ need, stale }) => need === "recheck-stale-inputs" && stale),
  );
  for (const claim of [inner, outer]) {
    const current = await exact(claim);
    assert.equal(current.claim_state.disposition, "reduced-to");
    assert.equal(current.claim_state.stale, true);
    const saved = positive.get(claim.claim_id);
    assert.deepEqual(
      (await exact(claim, saved.cursor)).claim_state,
      saved.claim_state,
      "later revisions and objections do not rewrite an earlier scientific cut",
    );
  }
  for (const { token, path } of sessions) {
    await call(
      `${path}/close`,
      {
        handback:
          "Verified bounded reduction work completion and its exact-premise recovery controls.",
        promote: [],
        keep: [],
        discard: [],
      },
      token,
      201,
    );
  }
  console.log(
    JSON.stringify({
      stage: "reduction-review-needs",
      status: "pass",
      nested_reductions: 2,
      unresolved_transitive_premise_preserved: true,
      public_scientific_state_unchanged: true,
      queue_moves_packs_and_ranking_consistent: true,
      hidden_revised_and_weightless_objection_controls: true,
    }),
  );
}
