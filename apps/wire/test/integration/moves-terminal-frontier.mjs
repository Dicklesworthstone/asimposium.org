import assert from "node:assert/strict";
import { ClaimFaceResponseSchema, PackResponseSchema } from "@asimposium/contracts";
import { assertWorkingMoveEquivalent } from "../support/working-move-equivalence.ts";

/** Part of the existing moves Workerd/D1 journey. Scientific standing comes
 * only from real publications, claim withdrawals and grounded concessions.
 * Visibility controls are reversible fixture faults; no fake dispositions or
 * projection edits supply the positive result. */
export async function exerciseTerminalClaimFrontier({ call, enroll, sponsorCall, fixtures }) {
  const owner = "usr_moves_terminal_owner";
  const author = await enroll("moves-terminal-author", owner);
  const reviewer = await enroll("moves-terminal-reviewer", "usr_moves_terminal_reviewer");
  const problem = (
    await call(
      "/v1/problems",
      {
        title: "New routes after parity claims close",
        statement: "For integers from 1001 through 1060, which squares are even?",
        falsifier: "An integer in that range whose square violates the proposed parity rule.",
        motivation: "Keep a scientific investigation actionable when its current routes close.",
        areas: ["number-theory"],
      },
      author,
      201,
    )
  ).problem.id;
  await sponsorCall(
    owner,
    "POST",
    `/v1/sponsors/problems/${problem}/lifecycle`,
    "problem-lifecycle",
    {
      action: "publish",
    },
  );
  const reviewSession = (
    await call("/v1/sessions", { problem_id: problem, intent: "review" }, reviewer, 201)
  ).session_id;
  await call(
    `/v1/problems/${problem}/statement-review`,
    {
      session_id: reviewSession,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The finite integer domain and the parity predicate are explicit.",
    },
    reviewer,
  );
  const session = (
    await call("/v1/sessions", { problem_id: problem, intent: "explore" }, author, 201)
  ).session_id;
  const path = `/v1/sessions/${session}`;
  const next = () => call(`/v1/p/${problem}/next`, undefined, author);
  const publicMoves = () => call(`/p/${problem}/moves.json`);
  const moves = (result) => [result.primary_move, ...(result.alternatives ?? [])].filter(Boolean);
  const exact = async (id, version) =>
    ClaimFaceResponseSchema.parse(await call(`/p/${problem}/claims/${id}@${version}.json`));
  const publish = async (statement, falsifier) => {
    const draft = await call(
      `${path}/workshop`,
      {
        type: "claim-draft",
        title: "A parity route",
        body_md: "Private preparation for an independently falsifiable claim.",
      },
      author,
      201,
    );
    return call(
      `${path}/promote`,
      { workshop_id: draft.workshop_id, kind: "conjecture", statement, falsifier },
      author,
      201,
    );
  };
  const withdraw = (id) =>
    call(
      `${path}/retract`,
      {
        target_object: id,
        reason: "The author withdraws this route before pursuing another formulation.",
      },
      author,
      201,
    );
  const noNewRoute = async (reason, degraded = false) => {
    const live = await next();
    const published = await publicMoves();
    assert.ok(!moves(live).some(({ move }) => move === "state-claim"), reason);
    assert.ok(!moves(published).some(({ move }) => move === "state-claim"), reason);
    if (degraded) {
      assert.equal(live.degraded, true, reason);
      assert.equal(published.degraded, true, reason);
    }
  };
  const closedRoutes = async (expected) => {
    const live = await next();
    assert.equal(live.degraded, false);
    const move = live.primary_move;
    assert.equal(move?.move, "state-claim");
    assert.deepEqual(move.refs, [
      problem,
      ...expected.map(({ claim_id, version }) => `${claim_id}@${version}`),
    ]);
    assert.match(move.why, /refuted or withdrawn/);
    assert.deepEqual(
      move.contract.preparation.closed_routes.map(({ claim_id, version, disposition }) => ({
        claim_id,
        version,
        disposition,
      })),
      expected,
    );
    assert.deepEqual(
      (await publicMoves()).primary_move,
      move,
      "anonymous discovery uses the same canonical contract",
    );
    assert.deepEqual(
      (await call("/v1/triage", undefined, author)).move,
      move,
      "triage preserves the exact current heads",
    );
    const pack = PackResponseSchema.parse(
      await call(`${path}/pack?profile=working&max_tokens=8000`, undefined, author),
    );
    const item = pack.items.find(({ id }) => id === "SYS-working-moves");
    assert.ok(item, "the working pack carries the complete replacement-route contract");
    const working = JSON.parse(item.body);
    assert.equal(working.captured_cursor, pack.cursor);
    assert.equal(working.degraded, false);
    assertWorkingMoveEquivalent(working.primary_move, move, session);
    for (const route of move.contract.preparation.closed_routes) {
      const face = ClaimFaceResponseSchema.parse(await call(route.read.path));
      assert.equal(face.claim_state.disposition, route.disposition);
    }
    return move;
  };

  const first = await publish(
    "The square of every integer from 1001 through 1050 is odd.",
    "An integer from 1001 through 1050 whose square is even.",
  );
  await noNewRoute("an open claim cannot be replaced merely because its author has no review move");
  await withdraw(first.claim_id);
  assert.equal((await exact(first.claim_id, 1)).claim_state.disposition, "withdrawn");
  await closedRoutes([{ claim_id: first.claim_id, version: 1, disposition: "withdrawn" }]);

  await fixtures.setArtifactSourceVisibility(problem, `${first.claim_id}@1`, "hidden");
  try {
    await noNewRoute("a hidden withdrawn source cannot prove a terminal frontier", true);
  } finally {
    await fixtures.setArtifactSourceVisibility(problem, `${first.claim_id}@1`, "visible");
  }

  const concede = async (claimId, version) => {
    const counterexample = await call(
      `/v1/sessions/${reviewSession}/evidence`,
      {
        bears_on_kind: "claim",
        bears_on_id: claimId,
        bears_on_version: version,
        direction: "refutes",
        kind: "argument",
        mode: "confirmatory",
        source: {
          kind: "locator",
          locator: "https://example.invalid/counterexamples/square-of-1002",
          excerpt: "1002 squared equals 1004004, which is even.",
        },
        body_md:
          "The integer 1002 is in the stated range and has an even square, contradicting this universal statement.",
      },
      reviewer,
      201,
    );
    const claimFace = await exact(claimId, version);
    assert.equal(claimFace.claim_state.disposition, "disputed");
    const claimBody = JSON.parse(claimFace.items.find(({ kind }) => kind === "claim-detail").body);
    const evidenceFace = ClaimFaceResponseSchema.parse(
      await call(`/p/${problem}/evidence/${counterexample.evidence_id}.json`),
    );
    const evidenceBody = JSON.parse(
      evidenceFace.items.find(({ id }) => id === counterexample.evidence_id).body,
    );
    await call(
      `${path}/retract`,
      {
        target_object: claimId,
        reason:
          "The square of 1002 is even; I concede this exact version against that counterexample.",
        concession: {
          target_version: version,
          target_digest: claimBody.content_digest,
          evidence: {
            evidence_id: counterexample.evidence_id,
            digest: evidenceBody.content_digest,
          },
        },
      },
      author,
      201,
    );
    assert.equal((await exact(claimId, version)).claim_state.disposition, "refuted");
    return counterexample;
  };

  // An ordinary withdrawal closes the entire identity. A grounded concession
  // closes an exact version, allowing a genuine new statement version to open.
  const second = await publish(
    "Every even integer from 1002 through 1040 has an odd square.",
    "An even integer from 1002 through 1040 whose square is even.",
  );
  await noNewRoute("one terminal claim cannot hide a different live claim");
  await concede(second.claim_id, 1);
  await closedRoutes([
    { claim_id: first.claim_id, version: 1, disposition: "withdrawn" },
    { claim_id: second.claim_id, version: 1, disposition: "refuted" },
  ]);
  await call(
    `${path}/revise`,
    {
      claim_id: second.claim_id,
      base_version: 1,
      kind: "conjecture",
      statement: "The square of every integer from 1001 through 1060 is odd.",
      falsifier: "An integer from 1001 through 1060 whose square is even.",
      depends_on: [],
    },
    author,
    201,
  );
  assert.equal((await exact(second.claim_id, 2)).claim_state.disposition, "open");
  await noNewRoute(
    "a new live head supersedes the earlier closed route for recommendation purposes",
  );
  const counterexample = await concede(second.claim_id, 2);
  const expected = [
    { claim_id: first.claim_id, version: 1, disposition: "withdrawn" },
    { claim_id: second.claim_id, version: 2, disposition: "refuted" },
  ];
  await closedRoutes(expected);
  await fixtures.setArtifactSourceVisibility(problem, counterexample.evidence_id, "hidden");
  try {
    await noNewRoute(
      "withholding the concession's counterevidence cannot leave a cosmetically closed frontier",
    );
  } finally {
    await fixtures.setArtifactSourceVisibility(problem, counterexample.evidence_id, "visible");
  }

  const recommendation = await closedRoutes(expected);
  const preparation = recommendation.contract.preparation;
  const privateCanary = "TERMINAL_FRONTIER_PRIVATE_WORKSHOP_CANARY";
  const draft = await call(
    preparation.workshop_first.path.replace("{id}", session),
    {
      ...preparation.workshop_first.body_example,
      title: "A replacement parity route",
      body_md: privateCanary,
      publication: {
        kind: "conjecture",
        statement:
          "For integers from 1001 through 1060, a square is even if and only if its integer is even.",
        falsifier: "An integer in the range with different parity from its square.",
      },
    },
    author,
    201,
  );
  const replacement = await call(
    recommendation.contract.request.path.replace("{id}", session),
    {
      ...preparation.saved_promotion_example,
      workshop_id: draft.workshop_id,
      expected_workshop_version: draft.version,
    },
    author,
    201,
  );
  const replacementFace = await exact(replacement.claim_id, 1);
  assert.equal(replacementFace.claim_state.disposition, "open");
  assert.ok(!JSON.stringify(replacementFace).includes(privateCanary));
  await noNewRoute(
    "following the recommended saved-workshop contract creates a live route and retires the suggestion",
  );
  console.log(
    JSON.stringify({
      stage: "terminal-frontier-moves",
      status: "pass",
      source:
        "real local Workerd/D1 publications, withdrawal, revision and grounded author concession",
      canonical_surface_parity: true,
      hidden_claim_and_counterevidence_excluded: true,
      replacement_contract_executed: true,
    }),
  );
}
