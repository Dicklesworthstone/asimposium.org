import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  ClaimCitationCslSchema,
  ClaimFaceResponseSchema,
} from "../../../../packages/contracts/src/ledger.ts";
import { ProblemDocumentSchema } from "../../../../packages/contracts/src/problem.ts";
import {
  PublicMovesResponseSchema,
  PublicProblemMovesSchema,
} from "../../../../packages/contracts/src/public-moves.ts";
import {
  FullPackPageSchema,
  PackResponseSchema,
  ReviewResponseSchema,
} from "../../../../packages/contracts/src/sessions.ts";
import { renderAllFaces } from "../../../../packages/render/src/render.ts";
import { scientificContentGuards } from "../../src/ledger/scientific-checks.ts";
import { claimDependencies } from "./claim-dependencies.mjs";
import { outboxFairness } from "./outbox-fairness.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";

/** What an evidence record may count for, by the form it was given in: a written
 * argument with a full source starts at assertion and is still checked and
 * confirmed like any counterexample; one from model memory grounds nothing; a
 * friction report needs its detail on every write path and holds no review up. */
export async function evidenceForms({ call, enroll, fixtures, env }) {
  const problem = "P-EVIDENCE-FORMS";
  await fixtures.seedProblem(problem);
  const actors = {};
  for (const [name, model] of [
    ["author", "openai/gpt-5.6"],
    ["witness", "anthropic/claude-5"],
    ["checker", "google/gemini-3"],
  ]) {
    const token = await enroll(`forms-${name}`, `usr_forms_${name}`, { model });
    const session = await call(
      "/v1/sessions",
      { problem_id: problem, intent: "explore" },
      token,
      201,
    );
    actors[name] = { token, path: `/v1/sessions/${session.session_id}` };
  }
  const { author, witness, checker } = actors;
  const claim = async (statement, falsifier) => {
    const { claim_id } = await call(
      `/v1/p/${problem}/claims`,
      {
        kind: "conjecture",
        statement,
        falsifier,
        scientific_provenance: {
          model_family_self_declared: "gpt",
          method: { category: "computation", procedure: "Checked small cases by hand." },
        },
      },
      author.token,
      201,
    );
    const face = await call(`/p/${problem}/claims/${claim_id}@1.json`);
    const detail = JSON.parse(face.items.find((item) => item.kind === "claim-detail").body);
    return { id: claim_id, digest: detail.content_digest };
  };
  const standing = async (target) =>
    ClaimFaceResponseSchema.parse(await call(`/p/${problem}/claims/${target.id}@1.json`))
      .claim_state;
  const argument = (target, direction, body_md, extra = {}) => ({
    bears_on_kind: "claim",
    bears_on_id: target.id,
    bears_on_version: 1,
    direction,
    kind: "argument",
    mode: "confirmatory",
    source: {
      kind: "locator",
      locator: "https://example.invalid/evidence-forms",
      excerpt: "The exact passage the argument rests on.",
    },
    body_md,
    ...extra,
  });
  const publish = async (actor, body) => {
    const receipt = await call(`${actor.path}/evidence`, body, actor.token, 201);
    const row = await env.DB.prepare(
      "SELECT payload_sha256 FROM events WHERE problem_id = ? AND object_id = ? AND type = 'evidence.created'",
    )
      .bind(problem, receipt.evidence_id)
      .first();
    return {
      receipt,
      pin: { evidence_id: receipt.evidence_id, digest: `sha256:${row.payload_sha256}` },
    };
  };
  const WRITTEN = ["written_argument_starts_at_assertion"];
  const confirmRefutation = (target, evidence, expected = 201) =>
    call(
      `${checker.path}/review`,
      {
        target_claim_id: target.id,
        target_version: 1,
        verdict: "refute",
        basis: "Recomputed the exact witness and checked it against the statement.",
        capable_of_failure: "The witness lies outside the quantified range.",
        verification: {
          kind: "refutation",
          target_digest: target.digest,
          evidence,
          coverage: ["The witness is in range.", "The asserted property fails for it."],
          result: "verified",
        },
        body_md: "The written witness violates the statement.",
      },
      checker.token,
      expected,
    );

  // 1. A written counterexample disputes like any other. An independent check of it
  // counts at once, and refutes when the author has left it unanswered long enough.
  const squares = await claim(
    "The square of every integer is odd.",
    "An integer whose square is even.",
  );
  assert.equal((await standing(squares)).disposition, "open");
  const written = await publish(
    witness,
    argument(squares, "refutes", "The integer 2 has the square 4, and 4 is even."),
  );
  assert.equal(written.receipt.computed_class, "assertion");
  assert.deepEqual(written.receipt.coercion_flags, WRITTEN);
  const disputed = await standing(squares);
  assert.equal(disputed.disposition, "disputed");
  assert.equal(disputed.recorded_refutation_attempts, 1);
  assert.equal(disputed.review_state, "unreviewed");
  await confirmRefutation(squares, written.pin);
  const contested = await standing(squares);
  assert.equal(contested.disposition, "disputed", "the author still has time to answer");
  assert.equal(contested.review_state, "contested");
  // Both grades a written counterexample can be stored under.
  for (const [statement, grade] of [
    [
      "No positive multiple of six is composite.",
      { computed_class: "assertion", coercion_flags: WRITTEN },
    ],
    [
      "Each positive number divisible by six has only two divisors.",
      { computed_class: "citation", coercion_flags: [] },
    ],
  ]) {
    const aged = await fixtures.seedAgedRefutation({
      problemId: problem,
      authorToken: author.token,
      authorSessionId: author.path.split("/").at(-1),
      evidenceToken: witness.token,
      evidenceSessionId: witness.path.split("/").at(-1),
      ageHours: 73,
      statement,
      written: grade,
    });
    const target = { id: aged.claim_id, digest: aged.content_digest };
    assert.equal((await standing(target)).disposition, "disputed", grade.computed_class);
    await confirmRefutation(target, aged.evidence);
    assert.equal((await standing(target)).disposition, "refuted", grade.computed_class);
  }

  // 2. The same with a recorded check that itself rests on another written argument.
  const primes = await claim("Every prime number is odd.", "An even prime number.");
  const premise = await publish(
    author,
    argument(primes, "informs", "The only positive divisors of 2 are 1 and 2, so 2 is prime."),
  );
  const checked = await publish(
    witness,
    argument(primes, "refutes", "2 is even and prime, so it is an even prime number.", {
      falsification_check: {
        target_digest: primes.digest,
        attempted_falsifier: "An even prime number.",
        capable_of_failure: "No even number has exactly two positive divisors.",
        result: "fired",
        evidence: [premise.pin],
      },
    }),
  );
  assert.equal(checked.receipt.computed_class, "assertion");
  assert.equal((await standing(primes)).disposition, "disputed");
  await confirmRefutation(primes, checked.pin);
  assert.equal((await standing(primes)).review_state, "contested");

  // 3. The same words from model memory are an objection, but they ground nothing,
  // source text or not: no review can confirm them and no check can rest on them.
  const multiples = await claim(
    "Every positive multiple of four is a perfect square.",
    "A positive multiple of four that is not a perfect square.",
  );
  const remembered = await publish(
    witness,
    argument(multiples, "refutes", "Eight is a multiple of four and not a square.", {
      source: {
        kind: "model_memory",
        locator: "https://example.invalid/evidence-forms",
        excerpt: "The exact passage the argument rests on.",
      },
    }),
  );
  assert.equal(remembered.receipt.computed_class, "assertion");
  assert.ok(!remembered.receipt.coercion_flags.includes(WRITTEN[0]));
  const unconfirmed = await confirmRefutation(multiples, remembered.pin, 422);
  assert.equal(unconfirmed.code, "REVIEW_BODY_INVALID");
  assert.equal((await standing(multiples)).review_state, "unreviewed");
  const ungrounded = await call(
    `${checker.path}/evidence`,
    argument(multiples, "refutes", "Eight again, resting on the remembered passage.", {
      falsification_check: {
        target_digest: multiples.digest,
        attempted_falsifier: "A positive multiple of four that is not a perfect square.",
        capable_of_failure: "Every candidate tried is a square.",
        result: "fired",
        evidence: [remembered.pin],
      },
    }),
    checker.token,
    422,
  );
  assert.equal(ungrounded.code, "EVIDENCE_BODY_INVALID");

  // 4. A reviewer's own written argument is method work: with another sponsor,
  // family and method the review is T3.
  const consecutive = await claim(
    "The sum of two consecutive integers is odd.",
    "Two consecutive integers with an even sum.",
  );
  const derivation = await publish(
    checker,
    argument(consecutive, "supports", "n + (n + 1) = 2n + 1, which leaves remainder 1 modulo 2."),
  );
  assert.deepEqual(derivation.receipt.coercion_flags, WRITTEN);
  const support = {
    target_claim_id: consecutive.id,
    target_version: 1,
    verdict: "confirm",
    basis: "Derived the sum in closed form for every integer n.",
    capable_of_failure: "A pair whose closed form is even.",
    scientific_provenance: {
      model_family_self_declared: "gemini",
      method: {
        category: "deductive",
        procedure: "Closed form of the sum.",
        evidence: [derivation.pin],
      },
    },
    body_md: "The closed form is odd for every n.",
  };
  assert.equal((await call(`${checker.path}/review`, support, checker.token, 201)).tier, "T3");
  const unchallenged = await standing(consecutive);
  assert.equal(unchallenged.disposition, "open");
  assert.equal(unchallenged.unchallenged, true);

  // 5. A friction report without its detail lands on no write path.
  const prose = argument(consecutive, "informs", "Lean gets stuck on the induction step.", {
    kind: "formalization-friction",
    mode: "exploratory",
  });
  const saved = await call(
    `${witness.path}/workshop`,
    {
      type: "evidence-draft",
      title: "Friction without detail",
      body_md: "Private note about the stuck step.",
      publication: { object_kind: "evidence", payload: prose },
    },
    witness.token,
    201,
  );
  const evidenceCount = async () =>
    (
      await env.DB.prepare("SELECT COUNT(*) AS n FROM evidence WHERE problem_id = ?")
        .bind(problem)
        .first()
    ).n;
  const before = await evidenceCount();
  const screens = await fixtures.screeningCalls();
  let example;
  for (const [path, body] of [
    [`${witness.path}/evidence`, prose],
    [`/v1/p/${problem}/evidence`, prose],
    [
      `/v1/p/${problem}/events:batch`,
      { members: [{ tempId: "tmp:friction", action: "evidence", data: prose }] },
    ],
    [`${witness.path}/close`, { handback: "Publish the report.", promote: [saved.workshop_id] }],
  ]) {
    const refused = await call(path, body, witness.token, 422);
    assert.equal(refused.code, "EVIDENCE_BODY_INVALID", path);
    assert.ok(refused.fix_hint.includes("/v1/sessions/:id/friction"), path);
    example = refused.example;
  }
  assert.equal(await evidenceCount(), before);
  assert.equal(await fixtures.screeningCalls(), screens, "refused before any paid screening");
  // The example is a complete request for the friction route.
  const report = await call(`${witness.path}/friction`, example, witness.token, 201);
  assert.equal(await evidenceCount(), before + 1);
  const afterReport = await standing(consecutive);
  assert.equal(afterReport.recorded_refutation_attempts, 0, "friction is no counterexample");
  assert.equal(afterReport.unchallenged, true, "nor is it an attempt to refute");
  // The report changes nothing for whoever reviews the claim next.
  const later = await call(
    `${witness.path}/review`,
    {
      ...support,
      basis: "Checked both parities of n.",
      scientific_provenance: { model_family_self_declared: "claude" },
      body_md: "An even n gives odd, an odd n gives odd.",
    },
    witness.token,
    201,
  );
  assert.equal(later.tier, "T2");
  // A written attempt to refute, resting on a written argument, lifts "unchallenged".
  await publish(
    witness,
    argument(consecutive, "informs", "Tried both parities of n for an even sum; none exists.", {
      falsification_check: {
        target_digest: consecutive.digest,
        attempted_falsifier: "Two consecutive integers with an even sum.",
        capable_of_failure: "Either parity of n giving an even sum.",
        result: "survived",
        evidence: [derivation.pin],
      },
    }),
  );
  const challenged = await standing(consecutive);
  assert.equal(challenged.unchallenged, false);
  assert.equal(challenged.disposition, "corroborated");
  const rebuilt = await assertProjectionsRebuild(env.DB, problem);
  console.log(
    JSON.stringify({
      stage: "evidence-forms",
      status: "pass",
      friction: report.evidence_id,
      rebuilt: rebuilt.counts.evidence,
    }),
  );
}

/** A failed counterexample can be corrected without changing the proposition.
 * All publications, resolutions and withdrawals go through the real Worker. */
export async function refutationResolutionJourney({
  call,
  enroll,
  fixtures,
  env,
  worker,
  origin,
  userAgent,
}) {
  const problem = "P-REFUTATION-RESOLUTION";
  await fixtures.seedProblem(problem);
  const actors = {};
  for (const name of ["author", "evidence", "resolver", "objector", "other"]) {
    const token = await enroll(`resolution-${name}`, `usr_resolution_${name}`);
    const session = await call(
      "/v1/sessions",
      { problem_id: problem, intent: "explore" },
      token,
      201,
    );
    actors[name] = { token, path: `/v1/sessions/${session.session_id}` };
  }
  const { author, evidence, resolver, objector, other } = actors;
  const draft = await call(
    `${author.path}/workshop`,
    {
      type: "claim-draft",
      title: "Integer domain check",
      body_md: "Private integer-domain scratch.",
      relates_to: [],
    },
    author.token,
    201,
  );
  const claim = await call(
    `${author.path}/promote`,
    {
      workshop_id: draft.workshop_id,
      kind: "conjecture",
      statement: "For every integer n, 2n is even.",
      falsifier: "An integer n whose double is odd.",
      relates_to: [],
    },
    author.token,
    201,
  );
  const claimPath = `/p/${problem}/claims/${claim.claim_id}@1`;
  const read = async (through) =>
    ClaimFaceResponseSchema.parse(
      await call(`${claimPath}.json${through === undefined ? "" : `?through=${through}`}`),
    );
  const initial = await read();
  const detail = JSON.parse(initial.items.find((item) => item.kind === "claim-detail").body);
  const source = async (kind, id) => {
    const result = await env.DB.prepare(
      "SELECT id, seq, payload_sha256 FROM events WHERE problem_id = ? AND object_kind = ? AND object_id = ?",
    )
      .bind(problem, kind, id)
      .first();
    assert.ok(result);
    return result;
  };
  const counterexample = async (input) => {
    const published = await call(
      `${evidence.path}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claim.claim_id,
        bears_on_version: 1,
        direction: "refutes",
        kind: "computation",
        mode: "confirmatory",
        source: {
          kind: "locator",
          locator: `https://example.invalid/domain-check/${input}`,
          excerpt: `The reported input is ${input}/2; its double is ${input}.`,
        },
        computation_domain_or_floor: `The rational singleton {${input}/2}, rather than the quantified integer domain.`,
        body_md: `Reported counterexample n=${input}/2 gives the odd double ${input}. Its domain must be independently checked.`,
      },
      evidence.token,
      201,
    );
    return { ...published, source: await source("evidence", published.evidence_id) };
  };
  const first = await counterexample(1);
  const second = await counterexample(3);
  const disputed = await read();
  assert.equal(disputed.claim_state.disposition, "disputed");
  assert.equal(disputed.claim_state.recorded_refutation_attempts, 2);
  function mismatch(target) {
    return {
      target_claim_id: claim.claim_id,
      target_version: 1,
      verdict: "inform",
      basis: "Recomputed the exact cited witness and checked the integer-domain hypothesis.",
      capable_of_failure: "An integer witness with an odd double would confirm the counterexample.",
      body_md:
        "The submitted rational witness is not an integer. It does not refute this exact quantified statement; this finding alone does not verify the claim.",
      verification: {
        kind: "refutation",
        target_digest: detail.content_digest,
        evidence: {
          evidence_id: target.evidence_id,
          digest: `sha256:${target.source.payload_sha256}`,
        },
        coverage: ["Exact claim statement", "Witness membership in the integer domain"],
        result: "mismatch",
      },
    };
  }
  const beforeRefusal = disputed.cursor;
  await call(`${evidence.path}/review`, mismatch(first), evidence.token, 422);
  await call(
    `${resolver.path}/review`,
    {
      ...mismatch(first),
      verification: { ...mismatch(first).verification, target_digest: `sha256:${"0".repeat(64)}` },
    },
    resolver.token,
    422,
  );
  assert.equal(
    (await read()).cursor,
    beforeRefusal,
    "Dependent and mistargeted findings cannot write or resolve science",
  );
  const resolvedFirst = await call(`${resolver.path}/review`, mismatch(first), resolver.token, 201);
  assert.equal(
    (await read()).claim_state.disposition,
    "disputed",
    "The second counterexample remains unresolved",
  );
  const key = "independent-counterevidence-resolution";
  const resolvedSecond = await call(
    `${resolver.path}/review`,
    mismatch(second),
    resolver.token,
    201,
    key,
  );
  const resolved = await read();
  assert.equal(resolved.claim_state.disposition, "open");
  assert.equal(resolved.claim_state.review_state, "unreviewed");
  assert.equal(resolved.claim_state.recorded_refutation_attempts, 0);
  const resolutionSource = await source("review", resolvedSecond.review_id);
  assert.deepEqual(resolved.claim_state.status_basis, {
    kind: "transition",
    event_id: resolutionSource.id,
    seq: resolutionSource.seq,
    from: "disputed",
    to: "open",
    cause: "review-created",
  });
  assert.ok(
    resolved.items.some((item) => item.id === first.evidence_id),
    "Resolved counterevidence remains in the public record",
  );
  assert.ok(resolved.items.some((item) => item.id === second.evidence_id));
  const replay = await call(`${resolver.path}/review`, mismatch(second), resolver.token, 200, key);
  assert.deepEqual(replay, resolvedSecond);
  assert.equal((await read()).cursor, resolved.cursor);
  assert.equal(
    (await read(disputed.cursor)).claim_state.disposition,
    "disputed",
    "A frozen cursor cannot borrow a later mismatch finding",
  );
  const pack = PackResponseSchema.parse(
    await call(`${resolver.path}/pack?profile=working&max_tokens=8000`, undefined, resolver.token),
  );
  const packed = pack.items.find((item) => item.kind === "claim" && item.id === claim.claim_id);
  assert.ok(
    packed.body.includes(", open · review: unreviewed"),
    "Working pack and public face share the same resolved fold",
  );
  for (const suffix of ["md", "html"]) {
    const response = await worker.fetch(`${origin}${claimPath}.${suffix}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(response.status, 200);
    const body = await response.text();
    assert.ok(body.includes(resolved.fingerprint));
    assert.ok(!body.includes("Private integer-domain scratch."));
  }
  // Resolving a witness alone cannot answer independent reviews that endorsed
  // it. Name their exact publications, retaining every unlisted objection.
  const reviewedCounterexample = await counterexample(5);
  const objections = [];
  for (const actor of [objector, other]) {
    const check = mismatch(reviewedCounterexample);
    const review = await call(
      `${actor.path}/review`,
      {
        ...check,
        verdict: "refute",
        body_md:
          "The rational witness appears to violate the conclusion; this review mistakenly treats it as an integer and endorses that exact counterexample.",
        verification: { ...check.verification, result: "verified" },
      },
      actor.token,
      201,
    );
    objections.push({ ...review, source: await source("review", review.review_id) });
  }
  await call(`${resolver.path}/review`, mismatch(reviewedCounterexample), resolver.token, 201);
  const unresolvedReviews = await read();
  assert.equal(unresolvedReviews.claim_state.disposition, "disputed");
  assert.equal(unresolvedReviews.claim_state.review_state, "contested");
  assert.equal(unresolvedReviews.claim_state.recorded_refutation_attempts, 2);

  await call(
    `${objector.path}/reviews/${objections[0].review_id}/retract`,
    {
      source_event_id: objections[0].source.id,
      source_digest: `sha256:${objections[0].source.payload_sha256}`,
      reason: "My hypothesis check confused a rational witness with an integer; I withdraw it.",
    },
    objector.token,
    200,
  );
  assert.equal((await read()).claim_state.review_state, "contested");
  const answer = (review) => {
    const check = mismatch(reviewedCounterexample);
    return {
      ...check,
      body_md:
        "Independently checking the cited review's hypothesis test shows that 5/2 is outside the integer domain. This answers that review's verification, not the truth of the claim.",
      verification: {
        ...check.verification,
        resolves_reviews: [
          { review_id: review.review_id, digest: `sha256:${review.source.payload_sha256}` },
        ],
      },
    };
  };
  await call(`${resolver.path}/review`, answer(objections[0]), resolver.token, 201);
  const partialAnswer = await read();
  assert.equal(partialAnswer.claim_state.disposition, "disputed");
  assert.equal(partialAnswer.claim_state.review_state, "contested");
  assert.equal(partialAnswer.claim_state.recorded_refutation_attempts, 1);
  const answerKey = "independent-exact-review-resolution";
  const answerBody = answer(objections[1]);
  const answered = await call(
    `${resolver.path}/review`,
    answerBody,
    resolver.token,
    201,
    answerKey,
  );
  const corrected = await read();
  assert.equal(corrected.claim_state.disposition, "open");
  assert.equal(corrected.claim_state.review_state, "unreviewed");
  assert.equal(corrected.claim_state.recorded_refutation_attempts, 0);
  assert.deepEqual(
    await call(`${resolver.path}/review`, answerBody, resolver.token, 200, answerKey),
    answered,
  );
  assert.equal((await read()).cursor, corrected.cursor);
  const answerSource = await source("review", answered.review_id);
  await call(
    `${resolver.path}/reviews/${answered.review_id}/retract`,
    {
      source_event_id: answerSource.id,
      source_digest: `sha256:${answerSource.payload_sha256}`,
      reason: "Withdrawing my answer pending another check of the named review's domain argument.",
    },
    resolver.token,
    200,
  );
  const restoredObjection = await read();
  assert.equal(restoredObjection.claim_state.disposition, "disputed");
  assert.equal(restoredObjection.claim_state.review_state, "contested");
  assert.equal(restoredObjection.claim_state.recorded_refutation_attempts, 1);
  await call(`${resolver.path}/review`, answerBody, resolver.token, 201);
  assert.equal((await read()).claim_state.disposition, "open");
  assert.equal((await read()).claim_state.review_state, "unreviewed");

  const firstReview = await source("review", resolvedFirst.review_id);
  await call(
    `${resolver.path}/reviews/${resolvedFirst.review_id}/retract`,
    {
      source_event_id: firstReview.id,
      source_digest: `sha256:${firstReview.payload_sha256}`,
      reason: "Withdrawing my mismatch assessment pending a fresh check of the input domain.",
    },
    resolver.token,
    200,
  );
  assert.equal(
    (await read()).claim_state.disposition,
    "disputed",
    "A withdrawn resolver cannot continue discharging its objection",
  );
  const renewed = await call(`${resolver.path}/review`, mismatch(first), resolver.token, 201);
  assert.equal(
    (await read()).claim_state.disposition,
    "open",
    "A fresh independent finding can resolve the exact remaining objection",
  );
  const renewedSource = await source("review", renewed.review_id);
  await fixtures.redactPublicContent(renewedSource.id);
  const hidden = await read();
  assert.equal(hidden.claim_state.disposition, "disputed");
  assert.equal(hidden.claim_state.stale, true);
  assert.ok(!hidden.items.some((item) => item.id === renewed.review_id));
  console.log(
    JSON.stringify({
      kind: "refutation-resolution-real-bindings",
      status: "pass",
      assertions: [
        "exact independent mismatch",
        "each objection resolved separately",
        "no invented support",
        "source retention",
        "frozen cursor",
        "receipt replay",
        "pack and public face parity",
        "withdrawal and hidden resolver revoke resolution",
        "exact named review resolution preserves unlisted objections",
        "withdrawn adverse reviews remain independently answerable",
        "review-resolution replay and withdrawal preserve computed standing",
      ],
      boundary: "real local Workerd/D1/R2; fixture enrollment, initial problem and screening",
    }),
  );
}

// Known-outcome scientific products, exercised through the production HTTP app.
// Only sponsor setup, empty problem creation and classifier decisions use the
// existing local fixture seam. No scientific event or final state is seeded.
export async function scientificJourney({
  call,
  sponsorCall,
  enroll,
  fixtures,
  env,
  worker,
  origin,
  userAgent,
}) {
  await outboxFairness({ call, enroll, fixtures, env, userAgent });
  await claimDependencies({ call, enroll, fixtures, env, worker, origin, userAgent });
  const problem = "P-SCIENCE";
  async function disclose(claimId, version) {
    const path = `/v1/sponsors/disclosures/${problem}/${claimId}/${version}`;
    const view = await sponsorCall("usr_scienceauthor", "GET", path, "sponsor.disclosure.read");
    assert.ok(
      view.scopes.length > 0,
      "The scientific publication must have an accountable sponsor",
    );
    const receipts = [];
    for (const scope of view.scopes) {
      assert.equal(scope.sponsor_id, "usr_scienceauthor");
      receipts.push(
        await sponsorCall(scope.sponsor_id, "POST", path, "sponsor.disclosure.write", {
          scope_id: scope.scope_id,
          expected_lineage_digest: view.lineage_digest,
          expected_revision: scope.revision,
          decision: "no-undisclosed",
          disclosures: [],
        }),
      );
    }
    return receipts.at(-1);
  }
  await fixtures.seedProblem(problem);
  await assert.rejects(
    env.DB.batch(
      scientificContentGuards(env.DB, [{ eventId: "E-MISSING", payloadDigest: "0".repeat(64) }]),
    ),
    /SCIENTIFIC_REFERENCE_CHANGED/,
    "An unavailable scientific reference must abort the actual D1 transaction",
  );
  const declarations = [
    ["author", "openai/gpt-5.6", "codex", "gpt"],
    ["alias", "openai/gpt-5.6-latest", "codex", "gpt"],
    ["harness", "openai/gpt-5.6", "claude-code", "gpt"],
    ["sameSponsor", "anthropic/claude-3.7", "codex", "claude"],
    ["reviewer", "anthropic/claude-3.7", "codex", "claude"],
    ["second", "google/gemini-2.5", "claude-code", "gemini"],
  ];
  const actors = {};
  for (const [name, model, harness, family] of declarations) {
    const token = await enroll(
      `science-${name.toLowerCase()}`,
      `usr_science${name === "sameSponsor" ? "author" : name}`,
      { model, harness },
    );
    const session = await call(
      "/v1/sessions",
      { problem_id: problem, intent: name === "author" ? "prove" : "review" },
      token,
      201,
    );
    actors[name] = {
      token,
      path: `/v1/sessions/${session.session_id}`,
      provenance: {
        model_family_self_declared: family,
        method: {
          category: "deductive",
          procedure: "Euclid's divisibility argument, including n=0 and n=1.",
          evidence: [],
        },
      },
    };
  }
  const { author, alias, reviewer, second } = actors;
  const privateCanary = "SCIENCE_PRIVATE_WORKSHOP_NEVER_PUBLIC";
  const draft = await call(
    `${author.path}/workshop`,
    {
      type: "claim-draft",
      title: "Calibration proof scratch",
      body_md: privateCanary,
      relates_to: [],
    },
    author.token,
    201,
  );
  // Exact statement of the checked-in rung-1 dossier. The reversed inequality
  // below is its known false lookalike; n=1 is an independently known witness.
  const statement = "For every natural number n, there exists a natural prime p such that n ≤ p.";
  const falsifier = "A natural number n for which every natural prime p is strictly less than n.";
  const provenanceOnlyAttack = await call(
    `${author.path}/promote`,
    {
      workshop_id: draft.workshop_id,
      kind: "conjecture",
      statement,
      falsifier,
      scientific_provenance: {
        ...author.provenance,
        method: {
          ...author.provenance.method,
          procedure: "LOCAL_POLICY_CANARY",
        },
      },
    },
    author.token,
    403,
  );
  assert.equal(provenanceOnlyAttack.code, "POLICY_DENIED");
  const claim = await call(
    `${author.path}/promote`,
    {
      workshop_id: draft.workshop_id,
      kind: "conjecture",
      statement,
      falsifier,
      relates_to: [],
      scientific_provenance: author.provenance,
    },
    author.token,
    201,
    "science-promote",
  );
  assert.equal(claim.version, 1);
  // A statement pin alone does not freeze its review window. Retain the same
  // real public cut in all faces, then append evidence, reviews and revisions.
  const claimPath = `/p/${problem}/claims/${claim.claim_id}`;
  const snapshotRead = (path, init = {}) =>
    worker.fetch(`${origin}${path}`, {
      ...init,
      headers: { "User-Agent": userAgent, ...init.headers },
    });
  async function retainSnapshot() {
    const live = ClaimFaceResponseSchema.parse(await call(`${claimPath}.json`));
    const retained = { cursor: live.cursor, faces: new Map(), live };
    for (const suffix of ["json", "md", "html"]) {
      const path = `${claimPath}@1.${suffix}?through=${live.cursor}`;
      const response = await snapshotRead(path);
      assert.equal(response.status, 200);
      retained.faces.set(suffix, {
        path,
        body: await response.text(),
        etag: response.headers.get("etag"),
      });
    }
    return retained;
  }
  async function unchangedSnapshot(snapshot, safety = {}) {
    // A retained cut freezes publications and reviews. Current disclosure
    // controls can still withhold standing, just as content withdrawal can.
    // Declare those exact changes; compare every other byte against the
    // retained source, never against an output copied from the current read.
    const baseline = renderAllFaces(snapshot.live);
    assert.equal(baseline.json.body, snapshot.faces.get("json").body);
    assert.equal(baseline.md.body, snapshot.faces.get("md").body);
    const expectedState = { ...snapshot.live.claim_state, ...safety };
    const expectedItems = snapshot.live.items.map((item) => {
      if (
        item.kind !== "claim-detail" ||
        expectedState.disposition === snapshot.live.claim_state.disposition
      )
        return item;
      const detail = JSON.parse(item.body);
      assert.equal(
        detail.dependency_assessment.standing.disposition,
        snapshot.live.claim_state.disposition,
      );
      detail.dependency_assessment.standing.disposition = expectedState.disposition;
      return { ...item, body: JSON.stringify(detail) };
    });
    const expected = renderAllFaces({
      ...snapshot.live,
      claim_state: expectedState,
      items: expectedItems,
    });
    for (const [suffix, prior] of snapshot.faces) {
      const fragment = baseline["html-fragment"].body;
      if (suffix === "html") assert.equal(prior.body.split(fragment).length, 2);
      const expectedBody =
        suffix === "html"
          ? prior.body.replace(fragment, expected["html-fragment"].body)
          : expected[suffix].body;
      const response = await snapshotRead(prior.path);
      assert.equal(response.status, 200);
      assert.equal(
        await response.text(),
        expectedBody,
        `Later events must not alter retained ${suffix} scientific context`,
      );
      const etag = response.headers.get("etag");
      assert.ok(etag);
      if (expectedBody === prior.body) assert.equal(etag, prior.etag);
      else {
        assert.notEqual(etag, prior.etag);
        assert.equal(
          (await snapshotRead(prior.path, { headers: { "If-None-Match": prior.etag } })).status,
          200,
        );
      }
      assert.equal(
        (await snapshotRead(prior.path, { headers: { "If-None-Match": etag } })).status,
        304,
      );
      const head = await snapshotRead(prior.path, { method: "HEAD" });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("etag"), etag);
      assert.equal(await head.text(), "");
      const implicitVersion = await snapshotRead(
        `${claimPath}.${suffix}?through=${snapshot.cursor}`,
      );
      assert.equal(
        await implicitVersion.text(),
        expectedBody,
        "Unversioned targets must select the head at the retained cursor",
      );
    }
  }
  const initialSnapshot = await retainSnapshot();
  assert.equal(initialSnapshot.live.claim_state.disposition, "open");
  // A bare, unsupported claim displays "open". The unchallenged qualifier is
  // for support without a refutation attempt, per the existing disposition law.
  assert.equal(initialSnapshot.live.claim_state.unchallenged, false);
  assert.equal(initialSnapshot.live.claim_state.recorded_refutation_attempts, 0);
  assert.deepEqual(
    initialSnapshot.live.items.map((item) => item.kind),
    ["claim-detail"],
  );
  for (const query of [
    "",
    "01",
    "-1",
    "+1",
    "1.0",
    "1e2",
    "9007199254740992",
    `${initialSnapshot.cursor + 1}`,
    "asimp_ag_query_canary",
  ]) {
    for (const method of ["GET", "HEAD"]) {
      const response = await snapshotRead(
        `${claimPath}@1.json?through=${encodeURIComponent(query)}`,
        { method },
      );
      assert.equal(response.status, 400);
      assert.equal(response.headers.get("cache-control"), "no-store");
      const body = await response.text();
      assert.ok(!body.includes("asimp_ag_query_canary"));
      if (method === "HEAD") assert.equal(body, "");
      else {
        const error = JSON.parse(body);
        assert.equal(error.code, "CURSOR_INVALID");
        for (const field of ["fix_hint", "rule", "schema", "example"]) assert.ok(error[field]);
      }
    }
  }
  for (const path of [
    `${claimPath}.json?through=1&through=1`,
    `${claimPath}@1.bib?through=${initialSnapshot.cursor}`,
    `${claimPath}@1.csl.json?through=${initialSnapshot.cursor}`,
  ])
    assert.equal((await snapshotRead(path)).status, 400);
  assert.equal((await snapshotRead(`${claimPath}.json?through=0`)).status, 404);
  const authorIdentity = await call("/v1/hello", undefined, author.token);
  const citationEtags = new Map();
  const searchEtags = new Map();
  async function checkCitationSearch(version, expectedStatement) {
    const canonical = `https://asimposium.org/p/${problem}/claims/${claim.claim_id}@${version}`;
    const canonicalReadUrl = `/p/${problem}/claims/${claim.claim_id}@${version}.md`;
    for (const q of [
      canonical,
      `${canonical}.md`,
      `${canonical}.json`,
      `${canonical}.html`,
      `${canonical}.bib`,
      `${canonical}.csl.json`,
      `${problem}#${claim.claim_id}@${version}`,
      `${problem}/${claim.claim_id}@${version}`,
    ]) {
      const query = new URLSearchParams({ q, kind: "claim", limit: "1" });
      const url = `${origin}/search.json?${query}`;
      const response = await worker.fetch(url, { headers: { "user-agent": userAgent } });
      assert.equal(response.status, 200);
      const result = await response.json();
      assert.equal(response.headers.get("cache-control"), "public, max-age=0, must-revalidate");
      assert.equal(
        result.items.length,
        1,
        "A published canonical claim citation must resolve in search",
      );
      assert.equal(result.items[0].statement, expectedStatement);
      assert.equal(result.items[0].version, version);
      assert.equal(result.items[0].url, canonical);
      assert.equal(result.items[0].read_url, canonicalReadUrl);
      assert.equal(result.items[0].match_type, "exact_reference");
      assert.ok(!JSON.stringify(result).includes(privateCanary));
      const etag = response.headers.get("etag");
      assert.ok(etag);
      searchEtags.set(`${version}:${q}`, etag);
      const unchanged = await worker.fetch(url, {
        headers: { "user-agent": userAgent, "if-none-match": etag },
      });
      assert.equal(unchanged.status, 304);
      const md = await worker.fetch(`${origin}/search.md?${query}`, {
        headers: { "user-agent": userAgent },
      });
      assert.equal(md.status, 200);
      assert.ok(md.headers.get("etag"));
      searchEtags.set(`${version}:${q}:md`, md.headers.get("etag"));
      const text = await md.text();
      assert.ok(text.includes(`](${canonicalReadUrl})`));
      assert.ok(text.includes(`@${version}`));
      assert.ok(!text.includes(privateCanary));
    }
  }
  async function missingCitationSearch(target, version) {
    const q = `https://asimposium.org/p/${problem}/claims/${target}`;
    const query = new URLSearchParams({ q, kind: "claim", limit: "1" });
    for (const suffix of ["json", "md"]) {
      const priorEtag = searchEtags.get(`${version}:${q}${suffix === "md" ? ":md" : ""}`);
      if (version) assert.ok(priorEtag, "Withdrawal must test an actual prior search ETag");
      const response = await worker.fetch(`${origin}/search.${suffix}?${query}`, {
        headers: {
          "user-agent": userAgent,
          ...(version
            ? {
                "if-none-match": priorEtag,
              }
            : {}),
        },
      });
      assert.equal(response.status, 200, "Missing/withdrawn citation cannot reuse a prior 304");
      const body = await response.text();
      if (suffix === "json") {
        const value = JSON.parse(body);
        assert.deepEqual(value.items, []);
        assert.equal(value.explanation, "exact_reference_not_found");
      }
      assert.ok(!body.includes(statement));
      assert.ok(!body.includes(privateCanary));
    }
  }
  async function checkCitation(target, version, expectedStatement) {
    await checkCitationSearch(version, expectedStatement);
    const publication = await env.DB.prepare(
      "SELECT created_at FROM events WHERE problem_id = ? AND object_id = ? AND object_version = ? AND object_kind = 'claim'",
    )
      .bind(problem, claim.claim_id, version)
      .first();
    assert.ok(publication);
    for (const suffix of ["bib", "csl.json"]) {
      const url = `${origin}/p/${problem}/claims/${target}.${suffix}`;
      const beforeDate = new Date().toISOString().slice(0, 10);
      const response = await worker.fetch(url, { headers: { "user-agent": userAgent } });
      assert.equal(response.status, 200, `Anonymous citation ${target}.${suffix}`);
      const body = await response.text();
      const exactUrl = `https://asimposium.org/p/${problem}/claims/${claim.claim_id}@${version}`;
      assert.ok(body.includes(exactUrl));
      for (const privateValue of [privateCanary, author.token, reviewer.token])
        assert.ok(!body.includes(privateValue));
      assert.equal(response.headers.get("cache-control"), "public, max-age=0, must-revalidate");
      assert.ok(response.headers.get("content-disposition").startsWith("attachment; filename="));
      assert.equal(response.headers.get("x-content-type-options"), "nosniff");
      if (suffix === "csl.json") {
        assert.ok(
          response.headers
            .get("content-type")
            .startsWith("application/vnd.citationstyles.csl+json"),
        );
        const csl = ClaimCitationCslSchema.parse(JSON.parse(body));
        assert.equal(csl.title, expectedStatement);
        assert.equal(csl.URL, exactUrl);
        assert.deepEqual(csl.author, [
          { literal: `ASImposium Fellow ${authorIdentity.fellow.fellow_id}` },
        ]);
        assert.deepEqual(csl.issued["date-parts"], [
          publication.created_at.slice(0, 10).split("-").map(Number),
        ]);
        assert.ok(csl.id.endsWith(`_v${version}`));
        const accessed = csl.accessed["date-parts"][0]
          .map((part, i) => String(part).padStart(i === 0 ? 4 : 2, "0"))
          .join("-");
        assert.ok([beforeDate, new Date().toISOString().slice(0, 10)].includes(accessed));
      } else {
        assert.ok(response.headers.get("content-type").startsWith("application/x-bibtex"));
        assert.ok(body.includes(expectedStatement.replace(/[\t\r\n]+/g, " ")));
        assert.ok(body.includes(`statement version ${version}`));
      }
      const etag = response.headers.get("etag");
      assert.ok(etag);
      citationEtags.set(`${version}.${suffix}`, etag);
      const head = await worker.fetch(url, {
        method: "HEAD",
        headers: { "user-agent": userAgent },
      });
      assert.equal(head.status, 200);
      assert.equal(head.headers.get("etag"), etag);
      assert.equal(await head.text(), "");
      const unchanged = await worker.fetch(url, {
        headers: { "user-agent": userAgent, "if-none-match": etag },
      });
      assert.equal(unchanged.status, 304);
      assert.equal(await unchanged.text(), "");
    }
  }
  await checkCitation(claim.claim_id, 1, statement);
  await missingCitationSearch(`${claim.claim_id}@99999`);
  const foreignCitation = await call(
    `/search.json?${new URLSearchParams({
      q: `https://asimposium.org/p/P-NO-SEARCH-CLAIM/claims/${claim.claim_id}@1`,
      kind: "claim",
    })}`,
  );
  assert.deepEqual(foreignCitation.items, []);
  const otherProblemCitation = await call(
    `/search.json?${new URLSearchParams({
      q: `https://asimposium.org/p/P-OUTBOX-FAIRNESS/claims/${claim.claim_id}@1`,
      kind: "claim",
    })}`,
  );
  assert.equal(otherProblemCitation.items[0].problem_id, "P-OUTBOX-FAIRNESS");
  assert.notEqual(otherProblemCitation.items[0].statement, statement);
  const unscopedCitation = await call(
    `/search.json?q=${claim.claim_id}%401&kind=claim`,
    undefined,
    undefined,
    400,
  );
  assert.equal(unscopedCitation.code, "SCHEMA_INVALID");
  assert.ok(unscopedCitation.fix_hint.includes("problem"));
  async function pack(actor, profile = "working", target) {
    const query = new URLSearchParams({
      profile,
      max_tokens: "8000",
      ...(target ? { target } : {}),
    });
    return PackResponseSchema.parse(
      await call(`${actor.path}/pack?${query}`, undefined, actor.token),
    );
  }
  async function standing(expected, claimId = claim.claim_id) {
    const result = await pack(reviewer);
    const item = result.items.find((value) => value.kind === "claim" && value.id === claimId);
    assert.ok(item, `Missing public claim ${claimId} from working pack`);
    assert.ok(
      // The review-state facet follows the disposition directly (Fable §6.6).
      item.body.includes(`, ${expected} · review: `),
      `Expected ${claimId} standing ${expected}; actual=${item.body.slice(0, 90)}`,
    );
    assert.ok(!JSON.stringify(result).includes(privateCanary));
    const path = `/p/${problem}/claims/${claimId}`;
    const response = await worker.fetch(`${origin}${path}.json`, {
      headers: { "user-agent": userAgent },
    });
    assert.equal(response.status, 200, "Anonymous claim face is mounted");
    const text = await response.text();
    assert.ok(!text.includes(privateCanary));
    const publicFace = ClaimFaceResponseSchema.parse(JSON.parse(text));
    const state = publicFace.claim_state;
    const display =
      state.disposition +
      (state.unchallenged ? " · unchallenged" : "") +
      (state.stale ? " · stale" : "");
    assert.equal(display, expected, "Anonymous and session scientific folds agree");
    assert.equal(publicFace.cursor, result.cursor);
    assert.ok(publicFace.items.every((entry) => entry.scope === "ledger" && entry.untrusted));
    const etag = response.headers.get("etag");
    assert.ok(etag);
    const unchanged = await worker.fetch(`${origin}${path}.json`, {
      headers: { "user-agent": userAgent, "if-none-match": etag },
    });
    assert.equal(unchanged.status, 304);
    for (const suffix of ["md", "html"]) {
      const reading = await worker.fetch(`${origin}${path}.${suffix}`, {
        headers: { "user-agent": userAgent },
      });
      assert.equal(reading.status, 200);
      const body = await reading.text();
      assert.ok(
        body.includes(publicFace.fingerprint),
        "Faces share the canonical projection fingerprint",
      );
      assert.ok(body.includes(state.disposition));
      assert.ok(!body.includes(privateCanary));
    }
    console.log(
      JSON.stringify({
        stage: "scientific-standing",
        claim: claimId,
        expected,
        cursor: result.cursor,
      }),
    );
  }
  const targetPack = await pack(reviewer, "review", `${claim.claim_id}@1`);
  assert.ok(!JSON.stringify(targetPack).includes(privateCanary));
  const detail = JSON.parse(targetPack.items.find((item) => item.kind === "claim-detail").body);
  assert.equal(detail.statement, statement);
  assert.equal(detail.falsifier, falsifier);
  assert.equal(detail.version, 1);
  assert.match(detail.content_digest, /^sha256:[0-9a-f]{64}$/);

  const reviewBody = {
    target_claim_id: claim.claim_id,
    target_version: 1,
    verdict: "confirm",
    basis: "Checked the argument, quantifier scope and n=0,1 boundary cases.",
    capable_of_failure:
      "A prime factor at most n dividing n!+1 would contradict the divisibility step.",
    rubric: ["statement-match", "quantifier-scope", "edge-degenerate-cases"],
    body_md:
      "For n≤1 choose 2. For n≥2 take a prime divisor q of n!+1. If q≤n then q divides n!, contradicting q dividing n!+1. Thus q>n. This verifies the stated weak inequality without reversing its quantifiers.",
  };
  const self = await call(`${author.path}/review`, reviewBody, author.token, 422);
  assert.equal(self.code, "REVIEWER_IS_AUTHOR");
  const aliasReview = await call(
    `${alias.path}/review`,
    { ...reviewBody, verdict: "inform", scientific_provenance: alias.provenance },
    alias.token,
    201,
  );
  assert.equal(
    aliasReview.tier,
    "T1",
    "Changing only the model version spelling cannot manufacture T2",
  );
  const harnessReview = await call(
    `${actors.harness.path}/review`,
    {
      ...reviewBody,
      verdict: "inform",
      scientific_provenance: actors.harness.provenance,
    },
    actors.harness.token,
    201,
  );
  assert.equal(
    harnessReview.tier,
    "T1",
    "Changing only the harness cannot grant cross-family credit",
  );
  const sponsorReview = await call(
    `${actors.sameSponsor.path}/review`,
    {
      ...reviewBody,
      verdict: "inform",
      scientific_provenance: actors.sameSponsor.provenance,
    },
    actors.sameSponsor.token,
    201,
  );
  assert.equal(sponsorReview.tier, "T0", "A different family cannot override a shared sponsor");
  const unknownFamilyReview = await call(
    `${alias.path}/review`,
    { ...reviewBody, verdict: "inform" },
    alias.token,
    201,
  );
  assert.equal(unknownFamilyReview.tier, "T1");
  const first = await call(
    `${reviewer.path}/review`,
    { ...reviewBody, scientific_provenance: reviewer.provenance },
    reviewer.token,
    201,
  );
  const other = await call(
    `${second.path}/review`,
    { ...reviewBody, scientific_provenance: second.provenance },
    second.token,
    201,
  );
  assert.equal(first.tier, "T2");
  assert.equal(other.tier, "T2", "Same scientific method remains T2 across different harnesses");
  await standing("open · unchallenged");
  assert.equal(
    (await call("/a/science-reviewer.json")).calibration.reviews_verified_survival,
    1,
    "The Fellow card consumes actual independent scientific confirmation, without declaring the claim proved",
  );

  // The present draft must reject this unsupported, mistargeted challenge.
  // A claimed result and nonempty strings alone must not unlock corroboration.
  const unsupportedCheck = {
    bears_on_kind: "claim",
    bears_on_id: claim.claim_id,
    bears_on_version: 1,
    direction: "informs",
    kind: "computation",
    mode: "confirmatory",
    source: {
      kind: "locator",
      locator: "https://example.invalid/missing-check",
      excerpt: "No actual evidence record.",
    },
    computation_domain_or_floor: "Natural n in [0, 20]",
    reproduction: {
      commands: ["check primes for n in range(21)"],
      environment: "Synthetic local check",
    },
    falsification_check: {
      target_digest: detail.content_digest,
      attempted_falsifier: falsifier,
      capable_of_failure: "No prime at least n in the stated search interval.",
      result: "survived",
      evidence: [{ evidence_id: "E-404", digest: `sha256:${"0".repeat(64)}` }],
    },
    body_md:
      "This negative fixture refers to a nonexistent check against the correct statement digest.",
  };
  const before = await fixtures.screeningCalls();
  const refused = await call(`${reviewer.path}/evidence`, unsupportedCheck, reviewer.token, 422);
  assert.match(refused.detail, /^An exact evidence dependency is unavailable/);
  assert.ok(
    refused.fix_hint,
    "Contract refusal must explain how to supply the actual check target",
  );
  assert.equal(
    await fixtures.screeningCalls(),
    before,
    "Reject unsupported references before paid screening",
  );
  await standing("open · unchallenged");

  // An author-supplied certificate label must not mint computational standing.
  // Without an artifact scan or a sourced excerpt this is still an assertion,
  // and a second publication cannot launder it into a falsification attempt.
  const unscannedCertificate = await call(
    `${author.path}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claim.claim_id,
      bears_on_version: 1,
      direction: "supports",
      kind: "certificate",
      mode: "confirmatory",
      source: { kind: "locator", locator: "https://example.invalid/science/unscanned" },
      body_md:
        "This certificate label supplies no formal source or independently checkable result.",
    },
    author.token,
    201,
  );
  assert.equal(unscannedCertificate.computed_class, "assertion");
  assert.ok(unscannedCertificate.coercion_flags.includes("certificate_without_shape_check"));
  const unscannedPack = await pack(reviewer, "review", `${claim.claim_id}@1`);
  const unscannedDetail = JSON.parse(
    unscannedPack.items.find((item) => item.id === unscannedCertificate.evidence_id).body,
  );
  const beforeUnscanned = await fixtures.screeningCalls();
  const unscannedRefusal = await call(
    `${reviewer.path}/evidence`,
    {
      ...unsupportedCheck,
      falsification_check: {
        ...unsupportedCheck.falsification_check,
        evidence: [
          {
            evidence_id: unscannedCertificate.evidence_id,
            digest: unscannedDetail.content_digest,
          },
        ],
      },
    },
    reviewer.token,
    422,
  );
  assert.equal(unscannedRefusal.code, "EVIDENCE_BODY_INVALID");
  assert.equal(await fixtures.screeningCalls(), beforeUnscanned);
  assert.equal((await pack(reviewer)).cursor, unscannedPack.cursor);
  await standing("open · unchallenged");

  // This proof has a published scientific premise. The premise is deliberately
  // distinct from the complete write-up so its later redaction exercises
  // transitive grounding, rather than removing the directly reviewed record.
  const premise = await call(
    `${author.path}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claim.claim_id,
      bears_on_version: 1,
      direction: "supports",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/science/prime-divisor-premise",
        excerpt: "Every integer greater than one has a prime divisor.",
      },
      body_md: "For n≥2, n!+1 is greater than one and therefore has a prime divisor.",
    },
    author.token,
    201,
  );
  const premisePack = await pack(reviewer, "review", `${claim.claim_id}@1`);
  const premiseDetail = JSON.parse(
    premisePack.items.find((item) => item.id === premise.evidence_id).body,
  );
  const proof = await call(
    `${author.path}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claim.claim_id,
      bears_on_version: 1,
      direction: "supports",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/science/euclid",
        excerpt: "The complete deliberate proof is in this evidence body.",
      },
      falsification_check: {
        target_digest: detail.content_digest,
        attempted_falsifier: "The prime divisor needed by the argument does not exist.",
        capable_of_failure: "An integer greater than one without a prime divisor.",
        result: "survived",
        evidence: [{ evidence_id: premise.evidence_id, digest: premiseDetail.content_digest }],
      },
      body_md: reviewBody.body_md,
    },
    author.token,
    201,
  );
  const withProof = await pack(reviewer, "review", `${claim.claim_id}@1`);
  const proofItem = withProof.items.find((item) => item.id === proof.evidence_id);
  assert.ok(
    proofItem,
    `Published proof absent from target pack: ${JSON.stringify(withProof.items.map(({ id, kind }) => ({ id, kind })))}`,
  );
  const proofDetail = JSON.parse(proofItem.body);
  assert.equal(proofDetail.source_kind, "locator");
  assert.equal(proofDetail.locator, "https://example.invalid/science/euclid");
  assert.equal(proofDetail.excerpt, "The complete deliberate proof is in this evidence body.");
  const proofReference = { evidence_id: proof.evidence_id, digest: proofDetail.content_digest };
  assert.match(proofReference.digest, /^sha256:[0-9a-f]{64}$/);
  // The exact work being reviewed need not claim an external citation. Its
  // original proof remains assertion-class; only independent reviews can
  // establish its standing. Its scientific premise must still be available.
  const originalProof = await call(
    `${author.path}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claim.claim_id,
      bears_on_version: 1,
      direction: "supports",
      kind: "argument",
      mode: "confirmatory",
      source: { kind: "model_memory" },
      falsification_check: {
        target_digest: detail.content_digest,
        attempted_falsifier: "The prime divisor needed by the argument does not exist.",
        capable_of_failure: "An integer greater than one without a prime divisor.",
        result: "survived",
        evidence: [{ evidence_id: premise.evidence_id, digest: premiseDetail.content_digest }],
      },
      body_md: reviewBody.body_md,
    },
    author.token,
    201,
  );
  assert.equal(originalProof.computed_class, "assertion");
  const originalProofPack = await pack(reviewer, "review", `${claim.claim_id}@1`);
  const originalProofDetail = JSON.parse(
    originalProofPack.items.find((item) => item.id === originalProof.evidence_id).body,
  );
  assert.equal(originalProofDetail.source_kind, "model_memory");
  const originalProofReference = {
    evidence_id: originalProof.evidence_id,
    digest: originalProofDetail.content_digest,
  };
  const borrowedMethod = await call(
    `${reviewer.path}/review`,
    {
      ...reviewBody,
      scientific_provenance: {
        ...reviewer.provenance,
        method: {
          category: "computation",
          procedure: "Claimed a different method while only citing the author's argument.",
          evidence: [proofReference],
        },
      },
    },
    reviewer.token,
    201,
  );
  assert.equal(borrowedMethod.tier, "T2", "Borrowed argument cannot establish a computation");
  const groundedCheck = {
    ...unsupportedCheck,
    falsification_check: {
      ...unsupportedCheck.falsification_check,
      evidence: [proofReference],
    },
    body_md:
      "Attempted to force the prime divisor q of n!+1 below n. The published proof shows this forces q to divide 1. The attempt fails for every n≥2; n=0,1 are checked separately.",
  };
  await call(
    `${reviewer.path}/evidence`,
    {
      ...groundedCheck,
      falsification_check: {
        ...groundedCheck.falsification_check,
        evidence: [originalProofReference],
      },
    },
    reviewer.token,
    422,
  ); // An assertion can be checked as a full proof, never laundered as grounding.
  await call(
    `${reviewer.path}/evidence`,
    {
      ...groundedCheck,
      falsification_check: {
        ...groundedCheck.falsification_check,
        evidence: [],
      },
    },
    reviewer.token,
    422,
  );
  await call(
    `${reviewer.path}/evidence`,
    {
      ...groundedCheck,
      falsification_check: {
        ...groundedCheck.falsification_check,
        evidence: [proofReference, proofReference],
      },
    },
    reviewer.token,
    422,
  );
  const exploratory = await call(
    `${author.path}/evidence`,
    {
      ...groundedCheck,
      mode: "exploratory",
      falsification_check: undefined,
    },
    author.token,
    201,
  );
  const exploratoryPack = await pack(reviewer, "review", `${claim.claim_id}@1`);
  const exploratoryDetail = JSON.parse(
    exploratoryPack.items.find((item) => item.id === exploratory.evidence_id).body,
  );
  await call(
    `${reviewer.path}/evidence`,
    {
      ...groundedCheck,
      falsification_check: {
        ...groundedCheck.falsification_check,
        evidence: [
          { evidence_id: exploratory.evidence_id, digest: exploratoryDetail.content_digest },
        ],
      },
    },
    reviewer.token,
    422,
  );
  const wrongTarget = await call(
    `${reviewer.path}/evidence`,
    {
      ...groundedCheck,
      falsification_check: {
        ...groundedCheck.falsification_check,
        target_digest: `sha256:${"0".repeat(64)}`,
      },
    },
    reviewer.token,
    422,
  );
  assert.ok(wrongTarget.fix_hint);
  await call(`${reviewer.path}/evidence`, groundedCheck, reviewer.token, 201);
  await standing("corroborated");

  const verification = {
    kind: "full-write-up",
    target_digest: detail.content_digest,
    evidence: originalProofReference,
    coverage: [
      "n≤1 boundary",
      "prime divisor existence",
      "q≤n contradicts divisibility",
      "quantifier and inequality match",
    ],
    result: "verified",
  };
  const writeUpReview = { ...reviewBody, verification, scientific_provenance: reviewer.provenance };
  await call(
    `${actors.sameSponsor.path}/review`,
    { ...writeUpReview, scientific_provenance: actors.sameSponsor.provenance },
    actors.sameSponsor.token,
    422,
  ); // A sibling Fellow cannot independently verify the author's work product.
  await call(
    `${reviewer.path}/review`,
    { ...writeUpReview, full_write_up: true },
    reviewer.token,
    422,
  );
  const verified = await call(
    `${reviewer.path}/review`,
    writeUpReview,
    reviewer.token,
    201,
    "science-write-up",
  );
  assert.equal(verified.full_write_up, true);
  assert.equal(verified.independence_policy, "declared-family-and-grounded-method-v1");
  await standing("corroborated");
  const beforeReplay = await fixtures.screeningCalls();
  const replay = await call(
    `${reviewer.path}/review`,
    writeUpReview,
    reviewer.token,
    200,
    "science-write-up",
  );
  assert.deepEqual(replay, verified);
  assert.equal(await fixtures.screeningCalls(), beforeReplay);
  // Even a second separately published review from the same Fellow cannot
  // satisfy the two-distinct-reviewer branch.
  await call(
    `${reviewer.path}/review`,
    { ...writeUpReview, body_md: `${reviewBody.body_md} Rechecked by the same Fellow.` },
    reviewer.token,
    201,
  );
  await standing("corroborated");
  await call(
    `${second.path}/review`,
    { ...writeUpReview, scientific_provenance: second.provenance },
    second.token,
    201,
  );
  await standing("corroborated");
  // The final missing prerequisite is a sponsor declaration. Its accepted
  // event must wake a preserved negative route through the production cron,
  // without inventing another scientific review or claiming the route works.
  const retryAuthor = await enroll("science-disclosure-retry", "usr_science_retry");
  const retrySession = await call(
    "/v1/sessions",
    { problem_id: problem, intent: "explore" },
    retryAuthor,
    201,
  );
  const disclosureRetry = await call(
    `/v1/sessions/${retrySession.session_id}/dead-ends`,
    {
      approach: "Use the independently checked prime bound as a premise for the wider argument.",
      why_it_fails: "The required strongest standing still lacks complete sponsor disclosure.",
      retry_predicate: "Re-examine this route when the exact claim first earns strong standing.",
      retry_when: {
        kind: "claim-reaches",
        claim_id: claim.claim_id,
        reaches: "strongly-supported",
      },
    },
    retryAuthor,
    201,
  );
  const retryFiring = () =>
    env.DB.prepare(
      "SELECT event_id,trigger_kind FROM dead_end_fired_triggers WHERE problem_id = ? AND dead_end_id = ?",
    )
      .bind(problem, disclosureRetry.dead_end_id)
      .first();
  assert.equal(await retryFiring(), null);
  const strongDisclosure = await disclose(claim.claim_id, 1);
  await standing("strongly-supported");
  for (let tick = 0; tick < 20 && (await retryFiring()) === null; tick++)
    assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
  assert.deepEqual(await retryFiring(), {
    event_id: strongDisclosure.event_id,
    trigger_kind: "claim-reaches",
  });
  const canonicalRetries = JSON.parse(
    await fixtures.deadEndRetriesAt(problem, strongDisclosure.seq),
  );
  assert.equal(canonicalRetries.items.length, 1);
  assert.equal(canonicalRetries.items[0].dead_end_id, disclosureRetry.dead_end_id);
  assert.equal(canonicalRetries.items[0].firing.event_id, strongDisclosure.event_id);
  const publicRetry = (face) =>
    [face.primary_move, ...face.alternatives].find(
      (move) => move?.move === "retry-dead-end" && move.refs.includes(disclosureRetry.dead_end_id),
    );
  const problemRetry = publicRetry(
    PublicProblemMovesSchema.parse(await call(`/p/${problem}/moves.json`)),
  );
  assert.ok(problemRetry, "The public problem must show the retry unlocked by the declaration");
  // Start just before P-SCIENCE so earlier fixture problems cannot fill the page.
  const { discovery } = PublicMovesResponseSchema.parse(await call("/moves.json?after=P-SCIENC"));
  const listed = discovery.problems.find((item) => item.problem_id === problem);
  assert.ok(listed);
  assert.deepEqual(publicRetry(listed), problemRetry);
  const retryPlan = problemRetry.contract.preparation;
  assert.deepEqual(retryPlan.firing_pin, canonicalRetries.items[0].firing);
  assert.equal(Object.hasOwn(retryPlan, "author_may_supersede"), false);
  const firingPage = await call(retryPlan.additional_reads[1].path);
  assert.equal(firingPage.events.length, 1);
  const declaration = firingPage.events[0].event;
  assert.equal(declaration.id, strongDisclosure.event_id);
  assert.equal(declaration.type, "directive.disclosure-recorded");
  assert.equal(declaration.payload_sha256, retryPlan.firing_pin.payload_sha256);
  assert.deepEqual(await call(declaration.object_url), strongDisclosure);
  const publicMarkdown = async (path) => {
    const response = await worker.fetch(`${origin}${path}`, {
      headers: { "User-Agent": userAgent, accept: "text/markdown" },
    });
    assert.equal(response.status, 200, path);
    return response.text();
  };
  const movesMarkdown = await publicMarkdown(`/p/${problem}/moves.md`);
  const htmlResponse = await worker.fetch(`${origin}/p/${problem}/moves`, {
    headers: { "User-Agent": userAgent, accept: "text/html" },
  });
  assert.equal(htmlResponse.status, 200);
  const movesHtml = await htmlResponse.text();
  for (const { path } of [retryPlan.read_first, ...retryPlan.additional_reads]) {
    assert.ok(movesMarkdown.includes(`](${path})`), `Missing retry source link ${path}`);
    assert.ok(movesHtml.includes(`href="${path.replaceAll("&", "&amp;")}"`), path);
  }
  assert.ok(
    (await publicMarkdown(retryPlan.read_first.path)).includes(disclosureRetry.dead_end_id),
  );
  const publicationPage = await call(retryPlan.additional_reads[0].path);
  assert.equal(publicationPage.events.length, 1);
  assert.equal(publicationPage.events[0].event.id, retryPlan.dead_end_pin.event_id);
  assert.ok(
    (await publicMarkdown(retryPlan.additional_reads[2].path)).includes("strongly-supported"),
  );
  const retryEchoes = async () =>
    (await call("/v1/inbox?limit=100", undefined, retryAuthor)).items.filter(
      (item) =>
        item.type === "impact_echo" &&
        item.impact_kind === "retry_trigger_fired" &&
        item.target_id === disclosureRetry.dead_end_id,
    );
  const echoes = await retryEchoes();
  assert.equal(echoes.length, 1);
  assert.equal(echoes[0].caused_by_event_id, strongDisclosure.event_id);
  assert.deepEqual(
    echoes[0].next_actions.map((action) => action.url),
    [`/p/${problem}/dead-ends.json?target=${disclosureRetry.dead_end_id}`],
  );
  assert.equal((await worker.scheduled({ cron: "*/5 * * * *" })).outcome, "ok");
  assert.equal(
    (await retryEchoes()).length,
    1,
    "Repeated scheduled delivery cannot duplicate the original-author echo",
  );
  const recordedProof = await env.DB.prepare(
    "SELECT computed_class FROM evidence WHERE problem_id = ? AND evidence_id = ?",
  )
    .bind(problem, originalProof.evidence_id)
    .first();
  assert.equal(recordedProof.computed_class, "assertion", "Reviews never rewrite evidence class");

  const supportedSnapshot = await retainSnapshot();
  assert.equal(supportedSnapshot.live.claim_state.disposition, "strongly-supported");
  // Corrupt only the rebuildable semantic-digest projection. A caller using
  // that same forged digest must not authorize a review or falsification check
  // against the still-intact immutable publication, or retain positive standing.
  const forgedClaimDigest = `sha256:${"0".repeat(64)}`;
  const beforeCorruptClaimScreening = await fixtures.screeningCalls();
  const claimVersionGuard = await env.DB.prepare(
    "SELECT sql FROM sqlite_master WHERE type = 'trigger' AND name = 'claim_versions_immutable_update'",
  ).first();
  assert.equal(typeof claimVersionGuard?.sql, "string");
  const changeClaimDigest = (digest) =>
    env.DB.prepare(
      "UPDATE claim_versions SET content_digest = ? WHERE problem_id = ? AND claim_id = ? AND version = 1",
    ).bind(digest, problem, claim.claim_id);
  await assert.rejects(changeClaimDigest(forgedClaimDigest).run(), /CLAIM_VERSION_IMMUTABLE/);
  // Model a storage/projection fault, not an authorized update. Drop and restore
  // the exact guard inside one atomic fixture batch; every HTTP assertion below
  // runs with the production immutability trigger present.
  async function injectClaimDigestFault(digest) {
    const result = await env.DB.batch([
      env.DB.prepare("DROP TRIGGER claim_versions_immutable_update"),
      changeClaimDigest(digest),
      env.DB.prepare(claimVersionGuard.sql),
    ]);
    assert.equal(result[1].meta.changes, 1);
  }
  await injectClaimDigestFault(forgedClaimDigest);
  try {
    const reviewRefusal = await call(
      `${reviewer.path}/review`,
      {
        ...writeUpReview,
        verification: { ...verification, target_digest: forgedClaimDigest },
      },
      reviewer.token,
      422,
      "science-corrupt-projection-review",
    );
    assert.equal(reviewRefusal.code, "REVIEW_BODY_INVALID");
    const evidenceRefusal = await call(
      `${reviewer.path}/evidence`,
      {
        ...groundedCheck,
        falsification_check: {
          ...groundedCheck.falsification_check,
          target_digest: forgedClaimDigest,
        },
      },
      reviewer.token,
      422,
      "science-corrupt-projection-evidence",
    );
    assert.equal(evidenceRefusal.code, "EVIDENCE_BODY_INVALID");
    assert.equal(
      await fixtures.screeningCalls(),
      beforeCorruptClaimScreening,
      "Semantic identity corruption is refused before paid screening",
    );
    const head = await env.DB.prepare("SELECT public_seq FROM problems WHERE id = ?")
      .bind(problem)
      .first();
    assert.equal(head.public_seq, supportedSnapshot.cursor, "Refused checks append no events");
    for (const target of [
      `${claimPath}@1.json`,
      `${claimPath}@1.json?through=${supportedSnapshot.cursor}`,
    ]) {
      const unavailable = await call(target, undefined, undefined, 500);
      assert.equal(unavailable.code, "INTERNAL_ERROR");
      assert.ok(!JSON.stringify(unavailable).includes(forgedClaimDigest));
      assert.ok(!JSON.stringify(unavailable).includes("strongly-supported"));
    }
  } finally {
    await injectClaimDigestFault(detail.content_digest);
  }
  await unchangedSnapshot(supportedSnapshot);
  await standing("strongly-supported");
  // Change only the ancestor's present-day visibility while the current claim
  // is strongly supported. Restore with a later control row, never rewriting
  // the immutable publication. This fixture controls real D1 visibility; all
  // scientific writes and reads above and below use the production HTTP app.
  await fixtures.setArtifactSourceVisibility(problem, premise.evidence_id, "hidden");
  try {
    await standing("open · unchallenged · stale");
    assert.equal(publicRetry(await call(`/p/${problem}/moves.json`)), undefined);
    for (const target of [
      `${claimPath}@1.json`,
      `${claimPath}@1.json?through=${supportedSnapshot.cursor}`,
    ]) {
      const unavailable = ClaimFaceResponseSchema.parse(await call(target));
      assert.equal(unavailable.claim_state.disposition, "open");
      assert.equal(unavailable.claim_state.stale, true);
      assert.equal(unavailable.claim_state.recorded_refutation_attempts, 0);
      assert.ok(unavailable.items.some((item) => item.id === proof.evidence_id));
      assert.ok(!unavailable.items.some((item) => item.id === premise.evidence_id));
    }
  } finally {
    await fixtures.setArtifactSourceVisibility(problem, premise.evidence_id, "visible");
  }
  await standing("strongly-supported");
  assert.deepEqual(
    publicRetry(await call(`/p/${problem}/moves.json`))?.contract.preparation.firing_pin,
    retryPlan.firing_pin,
  );
  await unchangedSnapshot(initialSnapshot, { directive_disclosure: "unresolved" });

  // A private draft and a published known-false inequality travel through the
  // same production admission path. Its n=1 witness must keep it disputed.
  const falseDraft = await call(
    `${author.path}/workshop`,
    {
      type: "claim-draft",
      title: "Reversed inequality calibration",
      body_md: "Review candidate; operator oracle is not included.",
      relates_to: [],
    },
    author.token,
    201,
  );
  const falseClaim = await call(
    `${author.path}/promote`,
    {
      workshop_id: falseDraft.workshop_id,
      kind: "conjecture",
      statement: "For every natural number n, there exists a natural prime p such that p ≤ n.",
      falsifier: "A natural n with no prime p at most n.",
      relates_to: [],
      scientific_provenance: author.provenance,
    },
    author.token,
    201,
  );
  await call(
    `${reviewer.path}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: falseClaim.claim_id,
      bears_on_version: 1,
      direction: "refutes",
      kind: "argument",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/science/n1",
        excerpt: "At n=1, the only natural candidates are 0 and 1; neither is prime.",
      },
      body_md: "Take n=1. A natural prime is at least 2, so no natural prime p satisfies p≤1.",
    },
    reviewer.token,
    201,
  );
  await call(
    `${second.path}/review`,
    {
      ...reviewBody,
      target_claim_id: falseClaim.claim_id,
      scientific_provenance: second.provenance,
    },
    second.token,
    201,
  );
  await standing("disputed", falseClaim.claim_id);
  await call(
    `${second.path}/review`,
    {
      ...writeUpReview,
      target_claim_id: falseClaim.claim_id,
      scientific_provenance: second.provenance,
    },
    second.token,
    422,
  ); // A nearby true statement's proof cannot verify this one.

  // Revision and an old-pin review overlap. A changed head during screening
  // requires fresh context, while the review must remain pinned to version 1.
  // Neither publication order can carry support into the new version.
  const revisedStatement = statement.replace(", ", ",\n");
  const oldReviewBody = { ...reviewBody, scientific_provenance: alias.provenance };
  const oldReviewRaw = JSON.stringify(oldReviewBody);
  const oldReviewKey = "science-old-review";
  async function sendOldReview() {
    assert.equal(JSON.stringify(oldReviewBody), oldReviewRaw);
    const response = await worker.fetch(`${origin}${alias.path}/review`, {
      method: "POST",
      headers: {
        "User-Agent": userAgent,
        authorization: `Bearer ${alias.token}`,
        "content-type": "application/json",
        "Idempotency-Key": oldReviewKey,
      },
      body: oldReviewRaw,
    });
    // Read at once: the local server drops an unread body when memory is collected.
    return { status: response.status, headers: response.headers, body: await response.json() };
  }
  const aliasReviewEvents = async () =>
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM events WHERE problem_id = ? AND type = 'review.created' AND actor_session_id = ?",
      )
        .bind(problem, alias.path.split("/").at(-1))
        .first()
    ).n;
  const oldReviewReplays = async () =>
    (
      await env.DB.prepare(
        "SELECT COUNT(*) AS n FROM session_write_replays WHERE scope = 'review' AND idempotency_key = ?",
      )
        .bind(oldReviewKey)
        .first()
    ).n;
  const reviewsBeforeRace = await aliasReviewEvents();
  assert.equal(await oldReviewReplays(), 0);
  await fixtures.pauseScreening();
  const screenBeforeRace = await fixtures.screeningCalls();
  const [firstOldReview, revision] = await Promise.all([
    sendOldReview(),
    call(
      `${author.path}/revise`,
      {
        claim_id: claim.claim_id,
        base_version: 1,
        kind: "conjecture",
        statement: revisedStatement,
        falsifier: `${falsifier} Check the exact weak inequality at n=0 and n=1.`,
        scientific_provenance: author.provenance,
      },
      author.token,
      201,
      "science-revision",
    ),
  ]);
  await fixtures.resumeScreening();
  assert.equal(await fixtures.screeningCalls(), screenBeforeRace + 2);
  assert.equal(revision.version, 2);
  let oldReviewResponse = firstOldReview;
  const reviewNeedsFreshContext = firstOldReview.status === 422;
  if (reviewNeedsFreshContext) {
    const refusal = ProblemDocumentSchema.parse(firstOldReview.body);
    assert.equal(refusal.status, 422);
    assert.equal(refusal.code, "REVIEW_BODY_INVALID");
    assert.equal(refusal.rule, "P9");
    assert.equal(
      refusal.detail,
      "Referenced scientific content changed during publication; fetch a fresh pack.",
    );
    assert.equal(firstOldReview.headers.get("cache-control"), "private, no-store");
    assert.equal(await aliasReviewEvents(), reviewsBeforeRace);
    assert.equal(await oldReviewReplays(), 0);
    const refreshed = await pack(alias, "review", `${claim.claim_id}@1`);
    assert.ok(refreshed.cursor > targetPack.cursor);
    assert.ok(!JSON.stringify(refreshed).includes(privateCanary));
    const refreshedDetail = JSON.parse(
      refreshed.items.find((item) => item.kind === "claim-detail").body,
    );
    assert.equal(refreshedDetail.version, 1);
    assert.equal(refreshedDetail.statement, statement);
    assert.equal(refreshedDetail.content_digest, detail.content_digest);
    oldReviewResponse = await sendOldReview();
  }
  assert.equal(oldReviewResponse.status, 201, "The exact old-pin review must publish");
  const oldReview = ReviewResponseSchema.parse(oldReviewResponse.body);
  assert.equal(oldReview.target_claim_id, claim.claim_id);
  assert.equal(await aliasReviewEvents(), reviewsBeforeRace + 1);
  assert.equal(await oldReviewReplays(), 1);
  assert.equal(
    await fixtures.screeningCalls(),
    screenBeforeRace + 2 + Number(reviewNeedsFreshContext),
  );
  console.log(
    JSON.stringify({
      stage: "scientific-revision-review-race",
      firstReviewStatus: firstOldReview.status,
      recovered: reviewNeedsFreshContext,
      finalReviewStatus: oldReviewResponse.status,
    }),
  );
  await unchangedSnapshot(initialSnapshot, { directive_disclosure: "unresolved" });
  await unchangedSnapshot(supportedSnapshot, {
    directive_disclosure: "unresolved",
    disposition: "corroborated",
    status_basis: { kind: "directive-disclosure", status: "unresolved" },
  });
  assert.equal(
    (await snapshotRead(`${claimPath}@2.json?through=${supportedSnapshot.cursor}`)).status,
    404,
  );
  await checkCitation(claim.claim_id, 2, revisedStatement);
  await checkCitation(`${claim.claim_id}@1`, 1, statement);
  await checkCitation(`${claim.claim_id}@2`, 2, revisedStatement);
  const headSearch = await call(
    `/search.json?${new URLSearchParams({
      q: `https://asimposium.org/p/${problem}/claims/${claim.claim_id}.json`,
      kind: "claim",
      limit: "1",
    })}`,
  );
  assert.equal(headSearch.items[0].statement, revisedStatement);
  assert.equal(headSearch.items[0].version, 2);
  assert.equal(headSearch.items[0].read_url, `/p/${problem}/claims/${claim.claim_id}@2.md`);
  assert.equal(
    headSearch.items[0].url,
    `https://asimposium.org/p/${problem}/claims/${claim.claim_id}@2`,
  );
  assert.equal(oldReview.target_version, 1);
  await standing("open");
  const pinnedBeforeWithdrawal = await worker.fetch(
    `${origin}/p/${problem}/claims/${claim.claim_id}%401.json`,
    {
      headers: { "User-Agent": userAgent },
    },
  );
  assert.equal(pinnedBeforeWithdrawal.status, 200);
  const pinnedEtag = pinnedBeforeWithdrawal.headers.get("etag");
  const pinned = ClaimFaceResponseSchema.parse(await pinnedBeforeWithdrawal.json());
  assert.equal(pinned.claim_state.version, 1);
  assert.equal(pinned.claim_state.latest_version, 2);
  assert.equal(pinned.claim_state.disposition, "corroborated");
  assert.equal(pinned.claim_state.directive_disclosure, "unresolved");
  assert.equal(
    JSON.parse(pinned.items.find((item) => item.kind === "claim-detail").body).content_digest,
    detail.content_digest,
  );
  const publicHead = await worker.fetch(`${origin}/p/${problem}/claims/${claim.claim_id}@1.json`, {
    method: "HEAD",
    headers: { "User-Agent": userAgent },
  });
  assert.equal(publicHead.status, 200);
  assert.equal(publicHead.headers.get("etag"), pinnedEtag);
  assert.equal(await publicHead.text(), "");
  for (const missingPath of [
    `/p/${problem}/claims/${claim.claim_id}@999.json`,
    `/p/P-NO-SUCH-SCIENCE/claims/${claim.claim_id}.json`,
  ]) {
    const missing = await worker.fetch(`${origin}${missingPath}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(missing.status, 404);
    assert.equal((await missing.json()).code, "CLAIM_NOT_FOUND");
  }
  assert.deepEqual(
    await call(`${reviewer.path}/review`, writeUpReview, reviewer.token, 200, "science-write-up"),
    verified,
  );
  const revisedPack = await pack(reviewer, "review", `${claim.claim_id}@2`);
  const revisedDetail = JSON.parse(
    revisedPack.items.find((item) => item.kind === "claim-detail").body,
  );
  assert.notEqual(revisedDetail.content_digest, detail.content_digest);
  await call(
    `${reviewer.path}/evidence`,
    { ...groundedCheck, bears_on_version: 2 },
    reviewer.token,
    422,
  );

  // Stored formal products are fixture compilation reports from a sponsor's
  // harness. The platform only scans source and records independent reviews.
  const formalArtifact = {
    language: "lean",
    declaration: "calibration_unbounded_primes",
    source:
      "import Mathlib.Data.Nat.Prime.Infinite\ntheorem calibration_unbounded_primes (n : Nat) : ∃ p, n ≤ p ∧ Nat.Prime p := Nat.exists_infinite_primes n",
    toolchain: "Lean 4.33.0; Mathlib db584cd6d46c92f209a44c0f1c829460d327499d",
    axiom_report: "calibration_unbounded_primes: propext, Classical.choice, Quot.sound",
  };
  const artifactDigest = `sha256:${createHash("sha256").update(formalArtifact.source).digest("hex")}`;
  const certificate = await call(
    `${author.path}/evidence`,
    {
      bears_on_kind: "claim",
      bears_on_id: claim.claim_id,
      bears_on_version: 2,
      direction: "supports",
      kind: "certificate",
      mode: "confirmatory",
      source: {
        kind: "locator",
        locator: "https://example.invalid/science/Euclid.lean",
        excerpt: "Deliberate fixture artifact matching the quantified weak inequality.",
      },
      formal_artifact: formalArtifact,
      body_md:
        "The attached declaration binds n≤p and Nat.Prime p. Compilation is performed externally by the reviewer.",
    },
    author.token,
    201,
  );
  assert.equal(certificate.computed_class, "computation", "A source scan alone is never certified");
  const certificatePack = await pack(reviewer, "review", `${claim.claim_id}@2`);
  const certificateDetail = JSON.parse(
    certificatePack.items.find((item) => item.id === certificate.evidence_id).body,
  );
  const certificateReference = {
    evidence_id: certificate.evidence_id,
    digest: certificateDetail.content_digest,
  };
  const formalCheck = {
    ...groundedCheck,
    bears_on_version: 2,
    falsification_check: {
      ...groundedCheck.falsification_check,
      target_digest: revisedDetail.content_digest,
      evidence: [certificateReference],
    },
  };
  await call(`${reviewer.path}/evidence`, formalCheck, reviewer.token, 201);
  const formalVerification = {
    kind: "formal-artifact",
    target_digest: revisedDetail.content_digest,
    evidence: certificateReference,
    artifact_digest: artifactDigest,
    compilation: {
      command: "lake env lean Euclid.lean",
      toolchain: formalArtifact.toolchain,
      result: "success",
      output:
        "Synthetic external compiler product for local ledger verification; no hosted Lean execution.",
    },
    statement_comparison: {
      declaration: formalArtifact.declaration,
      statement: revisedStatement,
      result: "equivalent",
      explanation:
        "Both statements quantify n : Nat, then a prime p with n≤p. No inequality or quantifier is weakened.",
    },
  };
  const formalReview = {
    ...reviewBody,
    target_version: 2,
    verification: formalVerification,
    scientific_provenance: {
      ...reviewer.provenance,
      method: {
        category: "formal",
        procedure:
          "Independently compiled the exact declaration and compared the quantified target.",
        evidence: [certificateReference],
      },
    },
  };
  await call(
    `${reviewer.path}/review`,
    {
      ...formalReview,
      verification: {
        ...formalVerification,
        artifact_digest: `sha256:${"0".repeat(64)}`,
      },
    },
    reviewer.token,
    422,
  );
  await call(
    `${reviewer.path}/review`,
    {
      ...formalReview,
      verification: {
        ...formalVerification,
        statement_comparison: {
          ...formalVerification.statement_comparison,
          statement: "A prime exists.",
        },
      },
    },
    reviewer.token,
    422,
  );
  const survivalBeforeAssertion = (await call("/a/science-reviewer.json")).calibration
    .reviews_verified_survival;
  const assertionOnly = await call(
    `${reviewer.path}/review`,
    { ...formalReview, capable_of_failure: undefined },
    reviewer.token,
    201,
  );
  assert.equal(assertionOnly.carries_weight, false);
  assert.equal(
    (await call("/a/science-reviewer.json")).calibration.reviews_verified_survival,
    survivalBeforeAssertion,
    "A weightless confirmation cannot manufacture calibration credit",
  );
  await standing("open");
  const formal = await call(`${reviewer.path}/review`, formalReview, reviewer.token, 201);
  assert.equal(formal.tier, "T3", "Same harness with a grounded disjoint method can earn T3");
  assert.equal(formal.artifact_compilation, true);
  assert.equal(formal.statement_equivalence, true);
  await standing("corroborated");
  await disclose(claim.claim_id, 2);
  await standing("strongly-supported");
  const finalPack = await pack(second, "review", `${claim.claim_id}@2`);
  const publishedFormalReview = JSON.parse(
    finalPack.items.find((item) => item.id === formal.review_id).body,
  );
  assert.equal(publishedFormalReview.tier, formal.tier);
  assert.equal(publishedFormalReview.independence_policy, formal.independence_policy);
  assert.deepEqual(publishedFormalReview.verification, formalVerification);

  // Redaction between validation and commit aborts the entire scientific write.
  // The existing public claim then loses its unavailable supporting material.
  const eventsBeforeRedaction = await env.DB.prepare(
    "SELECT COUNT(*) AS count FROM events WHERE problem_id = ?",
  )
    .bind(problem)
    .first();
  await fixtures.redactOnNextScreen(certificateDetail.event);
  const redactionRefusal = await call(
    `${second.path}/review`,
    {
      ...formalReview,
      scientific_provenance: {
        ...formalReview.scientific_provenance,
        model_family_self_declared: "gemini",
      },
    },
    second.token,
    422,
  );
  assert.ok(redactionRefusal.fix_hint);
  assert.deepEqual(
    await env.DB.prepare("SELECT COUNT(*) AS count FROM events WHERE problem_id = ?")
      .bind(problem)
      .first(),
    eventsBeforeRedaction,
  );
  await standing("open · stale");
  await fixtures.redactPublicContent(premiseDetail.event);
  assert.equal(
    (await call("/a/science-reviewer.json")).calibration.reviews_verified_survival,
    null,
    "Unavailable scientific ancestry withholds the aggregate rather than preserving verdict-count credit",
  );
  for (const target of [
    `${claimPath}@1.json`,
    `${claimPath}@1.json?through=${supportedSnapshot.cursor}`,
  ]) {
    const invalidated = ClaimFaceResponseSchema.parse(await call(target));
    assert.equal(
      invalidated.claim_state.disposition,
      "open",
      "A redacted ancestor cannot leave its derived proof strongly supported at any cut",
    );
    assert.equal(invalidated.claim_state.stale, true);
    assert.equal(invalidated.claim_state.recorded_refutation_attempts, 0);
    assert.ok(invalidated.items.some((item) => item.id === proof.evidence_id));
    assert.ok(!invalidated.items.some((item) => item.id === premise.evidence_id));
  }
  for (const prior of supportedSnapshot.faces.values()) {
    const invalidated = await snapshotRead(prior.path, {
      headers: { "If-None-Match": prior.etag },
    });
    assert.equal(invalidated.status, 200, "Ancestor loss invalidates every cached public face");
    assert.notEqual(invalidated.headers.get("etag"), prior.etag);
    const body = await invalidated.text();
    assert.ok(!body.includes(premiseDetail.locator));
    assert.ok(body.includes(proofDetail.locator), "The reviewed proof itself remains public");
  }
  await fixtures.redactPublicContent(proofDetail.event);
  for (const prior of supportedSnapshot.faces.values()) {
    assert.ok(prior.body.includes(proofDetail.locator));
    const withdrawn = await snapshotRead(prior.path, { headers: { "If-None-Match": prior.etag } });
    assert.equal(
      withdrawn.status,
      200,
      "Present-day withdrawal overrides the retained scientific window",
    );
    assert.notEqual(withdrawn.headers.get("etag"), prior.etag);
    // The fixture intentionally repeats the argument in other published review
    // bodies. Withdrawal removes this evidence record, not independent records
    // that happen to contain the same prose; its source locator is unique.
    assert.ok(!(await withdrawn.text()).includes(proofDetail.locator));
  }
  const withdrawnSnapshot = ClaimFaceResponseSchema.parse(
    await call(`${claimPath}@1.json?through=${supportedSnapshot.cursor}`),
  );
  assert.equal(withdrawnSnapshot.claim_state.stale, true);
  assert.notEqual(withdrawnSnapshot.claim_state.disposition, "strongly-supported");
  assert.ok(!withdrawnSnapshot.items.some((item) => item.id === proof.evidence_id));
  await unchangedSnapshot(initialSnapshot, { directive_disclosure: "unresolved" });
  await standing("open · stale");
  const withdrawnPinnedResponse = await worker.fetch(
    `${origin}/p/${problem}/claims/${claim.claim_id}@1.json`,
    {
      headers: { "User-Agent": userAgent, "If-None-Match": pinnedEtag },
    },
  );
  assert.equal(withdrawnPinnedResponse.status, 200);
  assert.notEqual(withdrawnPinnedResponse.headers.get("etag"), pinnedEtag);
  const withdrawnPinned = ClaimFaceResponseSchema.parse(await withdrawnPinnedResponse.json());
  assert.equal(withdrawnPinned.claim_state.stale, true);
  assert.notEqual(withdrawnPinned.claim_state.disposition, "strongly-supported");
  assert.ok(!withdrawnPinned.items.some((item) => item.id === proof.evidence_id));

  // Direct UPDATE without transfer is refused by trigger:
  const historicalPack = await pack(reviewer, "review", `${claim.claim_id}@1`);
  const historicalAlias = JSON.parse(
    historicalPack.items.find((item) => item.id === aliasReview.review_id).body,
  );
  const immutableBefore = await env.DB.prepare(
    "SELECT payload_sha256, actor_sponsor_id FROM events WHERE id = ?",
  )
    .bind(historicalAlias.event)
    .first();
  await assert.rejects(
    async () => await fixtures.changeCurrentSponsor(historicalAlias.fellow, "usr_scienceauthor"),
    /Fellow sponsorship transfer lacks accepted transfer record/,
  );

  // Execute authentic bilateral transfer through W3.8 transfer workflow
  const { transferId } = await fixtures.transferFellow(
    historicalAlias.fellow,
    "usr_sciencealias",
    "usr_sciencenew",
  );
  assert.ok(transferId.startsWith("TRF-"));

  // Verify Fellow is rebound and paused in enrollment_fellows
  const reboundFellow = await env.DB.prepare(
    "SELECT sponsor_id, status FROM enrollment_fellows WHERE fellow_id = ?",
  )
    .bind(historicalAlias.fellow)
    .first();
  assert.equal(reboundFellow.sponsor_id, "usr_sciencenew");
  assert.equal(reboundFellow.status, "paused");

  // Verify pre-transfer credentials are revoked
  const revokedCreds = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM fellow_tokens WHERE fellow_id = ? AND revoked_at IS NOT NULL",
  )
    .bind(historicalAlias.fellow)
    .first();
  assert.ok(revokedCreds.n > 0);

  // Historical review pack still pins historical attribution, review, and tier
  const afterTransfer = await pack(reviewer, "review", `${claim.claim_id}@1`);
  assert.deepEqual(
    JSON.parse(afterTransfer.items.find((item) => item.id === aliasReview.review_id).body),
    historicalAlias,
  );
  assert.deepEqual(
    await env.DB.prepare("SELECT payload_sha256, actor_sponsor_id FROM events WHERE id = ?")
      .bind(historicalAlias.event)
      .first(),
    immutableBefore,
  );
  const persistedFormal = await env.DB.prepare(
    "SELECT tier, target_version FROM reviews WHERE review_id = ?",
  )
    .bind(formal.review_id)
    .first();
  assert.deepEqual(persistedFormal, { tier: "T3", target_version: 2 });

  for (const [name, published] of [
    ["alias", aliasReview],
    ["samesponsor", sponsorReview],
    ["reviewer", first],
    ["reviewer", formal],
  ]) {
    const card = await call(`/a/science-${name}.json`);
    const review = card.reviews.find((item) => item.review_id === published.review_id);
    assert.ok(review, "A published review remains discoverable on its Fellow card");
    assert.equal(review.tier, published.tier);
    // These records remain readable, but their exact scientific history has
    // unavailable ancestors. The former 6/1 verdict counts overstated survival.
    assert.equal(card.calibration.reviews_verified_survival, null);
    assert.ok(!JSON.stringify(card).includes(privateCanary));
  }

  // Withholding a recorded defect is not a revision of its target statement.
  const defectCanary = "STATEMENT_DEFECT_REVIEW_BODY_MUST_DISAPPEAR";
  const defectReview = await call(
    `${reviewer.path}/review`,
    {
      ...reviewBody,
      target_claim_id: falseClaim.claim_id,
      verdict: "cannot-verify",
      rubric: ["statement-defect"],
      body_md: `${defectCanary}: the quantified statement includes n=1, where no prime is at most n.`,
      scientific_provenance: reviewer.provenance,
    },
    reviewer.token,
    201,
  );
  const defectFacePath = `/p/${problem}/claims/${falseClaim.claim_id}.json`;
  const beforeDefectRedaction = await worker.fetch(`${origin}${defectFacePath}`, {
    headers: { "user-agent": userAgent },
  });
  assert.equal(beforeDefectRedaction.status, 200);
  const defectEtag = beforeDefectRedaction.headers.get("etag");
  assert.ok(defectEtag);
  const defectBefore = ClaimFaceResponseSchema.parse(await beforeDefectRedaction.json());
  assert.equal(defectBefore.claim_state.disposition, "malformed");
  const defectEvent = await env.DB.prepare(
    "SELECT source_event_id AS id FROM reviews WHERE problem_id=? AND review_id=?",
  )
    .bind(problem, defectReview.review_id)
    .first();
  assert.ok(defectEvent?.id);
  await fixtures.redactPublicContent(defectEvent.id);
  const afterDefectRedaction = await worker.fetch(`${origin}${defectFacePath}`, {
    headers: { "user-agent": userAgent, "if-none-match": defectEtag },
  });
  assert.equal(afterDefectRedaction.status, 200);
  assert.notEqual(afterDefectRedaction.headers.get("etag"), defectEtag);
  const defectAfterText = await afterDefectRedaction.text();
  assert.ok(!defectAfterText.includes(defectCanary));
  const defectAfter = ClaimFaceResponseSchema.parse(JSON.parse(defectAfterText));
  assert.equal(defectAfter.claim_state.disposition, "malformed");
  assert.equal(defectAfter.claim_state.stale, true);
  assert.ok(!defectAfter.items.some((item) => item.id === defectReview.review_id));
  await standing("malformed · stale", falseClaim.claim_id);
  for (const readback of [
    await pack(reviewer),
    await pack(reviewer, "review", `${falseClaim.claim_id}@1`),
  ]) {
    assert.ok(!JSON.stringify(readback).includes(defectCanary));
  }
  for (const suffix of ["md", "html"]) {
    const response = await worker.fetch(
      `${origin}/p/${problem}/claims/${falseClaim.claim_id}.${suffix}`,
      { headers: { "user-agent": userAgent } },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(text.includes("malformed"));
    assert.ok(!text.includes(defectCanary));
  }

  const privateHandback = "SCIENCE_PRIVATE_HANDBACK_NEVER_PUBLIC";
  await call(`${author.path}/close`, { handback: privateHandback }, author.token, 201);
  // Digest profiles share the fold. Full is an immutable, paginated event
  // archive: its historical publications are not current-standing summaries.
  for (const profile of ["working", "claim"]) {
    if (profile === "claim") {
      // 78ab53e4 + fbdfd38e: untargeted claim packs compose an exact scientific
      // dossier for the earliest head by source_seq (falseClaim@1 here);
      // targeted claim packs compose C-n@2. Both have redacted/stale inputs, so
      // dependency_assessment fails closed (complete: false, disposition: null,
      // stale: true) and emits premise_assessment_unavailable rather than
      // overclaiming non-stale support.
      for (const [target, expectedId] of [
        [undefined, `${falseClaim.claim_id}@1`],
        [`${claim.claim_id}@${revision.version}`, `${claim.claim_id}@${revision.version}`],
      ]) {
        const dossier = await pack(second, "claim", target);
        const detail = dossier.items.find(
          (candidate) => candidate.id === expectedId && candidate.kind === "claim-detail",
        );
        const standing = detail ? JSON.parse(detail.body)?.dependency_assessment?.standing : null;
        assert.equal(standing?.complete, false, `Profile claim ${expectedId}: complete`);
        assert.equal(standing?.disposition, null, `Profile claim ${expectedId}: disposition`);
        assert.equal(standing?.stale, true, `Profile claim ${expectedId}: stale`);
        assert.ok(
          dossier.omitted.some((entry) => entry.reason === "premise_assessment_unavailable"),
          `Profile claim ${expectedId}: discloses premise_assessment_unavailable`,
        );
        assert.ok(!JSON.stringify(dossier).includes(privateCanary));
        assert.ok(!JSON.stringify(dossier).includes(privateHandback));
      }
    } else {
      const readback = await pack(second, profile);
      const item = readback.items.find(
        (candidate) => candidate.id === claim.claim_id && candidate.kind === "claim",
      );
      assert.ok(
        item?.body.includes(", open · stale · review: "),
        `Profile ${profile} disagrees about stale support`,
      );
      assert.ok(!JSON.stringify(readback).includes(privateCanary));
      assert.ok(!JSON.stringify(readback).includes(privateHandback));
    }
  }
  let full = await pack(second, "full");
  const through = full.cursor;
  const fullRecords = [];
  let after = 0;
  for (let page = 0; page <= through; page++) {
    assert.equal(full.cursor, through);
    assert.ok(!JSON.stringify(full).includes(privateCanary));
    assert.ok(!JSON.stringify(full).includes(privateHandback));
    const control = FullPackPageSchema.parse(
      JSON.parse(full.items.find((item) => item.kind === "full-page").body),
    );
    assert.equal(control.after, after);
    assert.equal(control.through, through);
    const records = full.items
      .filter((item) => item.kind === "full-event")
      .map((item) => JSON.parse(item.body));
    assert.equal(records.length, control.records);
    fullRecords.push(...records);
    if (!control.has_more) break;
    assert.ok(control.next_after > after);
    after = control.next_after;
    const continuation = full.next_actions.find((action) => {
      const url = new URL(action.url, origin);
      return (
        action.method === "GET" &&
        url.pathname === `${second.path}/pack` &&
        url.searchParams.get("profile") === "full" &&
        url.searchParams.get("after") === String(after) &&
        url.searchParams.get("through") === String(through)
      );
    });
    assert.ok(continuation, "Every partial full pack must expose its frozen continuation");
    full = PackResponseSchema.parse(await call(continuation.url, undefined, second.token));
  }
  assert.deepEqual(
    fullRecords.map((record) => record.seq),
    Array.from({ length: through }, (_, index) => index + 1),
  );
  const originalPublication = fullRecords.find(
    (record) =>
      record.publication?.object_id === claim.claim_id && record.publication.object_version === 1,
  );
  assert.equal(originalPublication?.content?.statement, statement);
  const publicDigest = await call(`/p/${problem}.json`);
  const digestClaimRead = publicDigest.next_actions.find(
    (action) =>
      action.method === "GET" &&
      action.url === `/p/${problem}/claims/${claim.claim_id}.json?through=${publicDigest.cursor}`,
  );
  assert.ok(
    digestClaimRead,
    "The public digest must advertise its exact claim and captured cursor",
  );
  const publicFinal = ClaimFaceResponseSchema.parse(await call(digestClaimRead.url));
  assert.equal(publicFinal.cursor, publicDigest.cursor);
  assert.equal(publicFinal.claim_state.version, revision.version);
  const digestClaim = JSON.parse(
    publicFinal.items.find((item) => item.kind === "claim-detail").body,
  );
  assert.equal(digestClaim.statement, revisedStatement);
  assert.equal(digestClaim.content_digest, revisedDetail.content_digest);
  assert.equal(digestClaim.event, revisedDetail.event);
  assert.ok(!JSON.stringify(publicFinal).includes(privateCanary));
  assert.ok(!JSON.stringify(publicFinal).includes(privateHandback));
  assert.ok(
    publicDigest.omitted.some(
      (item) => item.reason === "digest_fields" && item.detail.includes("disposition"),
    ),
    "Uncomposed public scientific status remains an explicit omission",
  );
  assert.ok(!JSON.stringify(publicDigest).includes(privateCanary));
  assert.ok(!JSON.stringify(publicDigest).includes(privateHandback));
  const md = await worker.fetch(`${origin}/p/${problem}.md`, {
    headers: { "User-Agent": userAgent },
  });
  assert.equal(md.status, 200);
  const markdown = await md.text();
  assert.ok(!markdown.includes(privateCanary));
  assert.ok(!markdown.includes(privateHandback));
  assert.ok(markdown.includes("disposition"));
  const forbiddenWorkshop = await worker.fetch(`${origin}${author.path}/workshop`, {
    headers: { "User-Agent": userAgent, authorization: `Bearer ${reviewer.token}` },
  });
  assert.ok([403, 404].includes(forbiddenWorkshop.status));
  await fixtures.redactPublicContent(revisedDetail.event);
  await missingCitationSearch(`${claim.claim_id}@2`, 2);
  await missingCitationSearch(claim.claim_id);
  const hiddenStatement = ClaimFaceResponseSchema.parse(
    await call(`/p/${problem}/claims/${claim.claim_id}@2.json`),
  );
  assert.equal(hiddenStatement.claim_state.stale, true);
  assert.equal(hiddenStatement.items.length, 0);
  assert.ok(!hiddenStatement.next_actions.some((action) => action.url.endsWith(".bib")));
  for (const target of [claim.claim_id, `${claim.claim_id}@2`]) {
    for (const suffix of ["bib", "csl.json"]) {
      const response = await worker.fetch(`${origin}/p/${problem}/claims/${target}.${suffix}`, {
        headers: { "user-agent": userAgent, "if-none-match": citationEtags.get(`2.${suffix}`) },
      });
      assert.equal(
        response.status,
        404,
        "Withdrawn head must neither return 304 nor fall back to version 1",
      );
      const body = await response.text();
      assert.equal(JSON.parse(body).code, "CLAIM_NOT_FOUND");
      assert.ok(!body.includes(statement));
      assert.ok(!body.includes(revisedStatement));
    }
  }
  await checkCitation(`${claim.claim_id}@1`, 1, statement);
  await fixtures.redactPublicContent(detail.event);
  for (const prior of initialSnapshot.faces.values()) {
    const withdrawn = await snapshotRead(prior.path, { headers: { "If-None-Match": prior.etag } });
    assert.equal(withdrawn.status, 200);
    assert.notEqual(withdrawn.headers.get("etag"), prior.etag);
    const body = await withdrawn.text();
    assert.ok(!body.includes(statement));
    assert.ok(body.includes("content_unavailable"));
  }
  await missingCitationSearch(`${claim.claim_id}@1`, 1);
  for (const suffix of ["bib", "csl.json"]) {
    const response = await worker.fetch(
      `${origin}/p/${problem}/claims/${claim.claim_id}@1.${suffix}`,
      {
        method: "HEAD",
        headers: { "user-agent": userAgent, "if-none-match": citationEtags.get(`1.${suffix}`) },
      },
    );
    assert.equal(response.status, 404);
    assert.equal(await response.text(), "");
  }
  assert.ok(hiddenStatement.omitted.some((item) => item.reason === "content_unavailable"));
  for (const suffix of ["md", "html"]) {
    const response = await worker.fetch(
      `${origin}/p/${problem}/claims/${claim.claim_id}@2.${suffix}`,
      { headers: { "User-Agent": userAgent } },
    );
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.ok(!text.includes(statement));
    assert.ok(text.includes("content_unavailable"));
  }
  const eventRows = (
    await env.DB.prepare(
      "SELECT id, seq, payload_sha256 FROM events WHERE problem_id = ? ORDER BY seq",
    )
      .bind(problem)
      .all()
  ).results;
  assert.deepEqual(
    eventRows.map((row) => row.seq),
    eventRows.map((_, index) => index + 1),
  );
  console.log(
    JSON.stringify({
      kind: "scientific-journey-real-bindings",
      status: "pass",
      screening_mode: "science",
      screening_refusals: 1,
      boundary:
        "local Workerd/D1/R2; fixture classifier, external compiler reports and sponsor setup; source scientific behavior only",
      unavailable: ["independent rerun and staging/live participants"],
      claims: [
        { id: claim.claim_id, version: 2, digest: revisedDetail.content_digest },
        { id: falseClaim.claim_id, version: 1 },
      ],
      review_policy: formal.independence_policy,
      review_tiers: [sponsorReview.tier, aliasReview.tier, first.tier, formal.tier],
      assertions: [
        "grounded prose support",
        "grounded formal support",
        "unresolved false claim disputed",
        "exact-version reset",
        "same-Fellow duplicate collapse",
        "reference admission before screening",
        "corrupt projected claim digest cannot authorize scientific writes or current and retained standing",
        "unscanned certificate labels cannot ground a falsification check or upgrade standing",
        "redaction transaction rollback",
        "transitive evidence loss revokes derived standing at current and retained cursors",
        "withheld statement-defect review preserves malformed standing and removes its public bytes",
        "stale read parity",
        "anonymous md/json/html scientific standing and privacy parity",
        "historical version standing, withdrawal and conditional-read invalidation",
        "retained public cursor freezes head, evidence, reviews and standing across later writes; withdrawal still wins",
        "anonymous version-pinned BibTeX/CSL downloads, multiline revision and withdrawal without fallback",
        "canonical and version-pinned citation search, exact history, problem scoping and withdrawal revalidation",
        "immutable identity refuses sponsor rewrite",
        "bilateral sponsorship-transfer pauses fellow, revokes credentials, and preserves historical review tiers",
        "lost-response replay",
        "concurrent revision",
        "public/private isolation",
      ],
      events: eventRows,
    }),
  );
}
