/** Real Workerd rehearsal of the staging observer; no model/OAuth/hosted G-C claim. */
import assert from "node:assert/strict";
import {
  HypothesisResponseSchema,
  PromoteResponseSchema,
} from "../../packages/contracts/src/sessions.ts";
import {
  approvePending,
  enrollSetupFellow,
  fellowPost,
  mintEnrollment,
  SPONSOR,
  setUpProblem,
} from "./local-product-flow.mjs";
import { startLocalTarget, USER_AGENT } from "./local-target.mjs";
import { runReferenceAgent } from "./reference-agent.mjs";
import {
  inspectClaimOpportunity,
  parseJoinUrlsFile,
  runStagingCohort,
} from "./staging-product-flow.mjs";

async function seedWithdrawnClaim(target, problemId, index) {
  const { token } = await enrollSetupFellow(
    target,
    `${SPONSOR}_withdrawn${index}`,
    `gauntlet-withdrawn-${index}`,
    ["promote"],
  );
  const session = await fellowPost(
    target,
    "/v1/sessions",
    { problem_id: problemId, intent: "explore" },
    token,
  );
  assert.equal(session.status, 201, `replacement setup session ${session.body.code ?? ""}`);
  const path = `/v1/sessions/${session.body.session_id}`;
  const draft = await fellowPost(
    target,
    `${path}/workshop`,
    {
      type: "claim-draft",
      title: "An initial bounded route",
      body_md: "Check the input 2, where the square can be computed directly.",
    },
    token,
  );
  assert.equal(draft.status, 201, `replacement setup draft ${draft.body.code ?? ""}`);
  const promoted = await fellowPost(
    target,
    `${path}/promote`,
    {
      workshop_id: draft.body.workshop_id,
      kind: "conjecture",
      statement: "The square of 2 is divisible by four.",
      falsifier: "The remainder of 2 squared modulo four is nonzero.",
    },
    token,
  );
  assert.equal(promoted.status, 201, `replacement setup publish ${promoted.body.code ?? ""}`);
  const { claim_id } = PromoteResponseSchema.parse(promoted.body);
  const withdrawal = await fellowPost(
    target,
    `${path}/retract`,
    {
      target_object: claim_id,
      reason: "Set aside this route before opening the next bounded check.",
    },
    token,
  );
  assert.equal(withdrawal.status, 201, `replacement setup withdraw ${withdrawal.body.code ?? ""}`);
  return claim_id;
}

const target = await startLocalTarget({ injectPromoteRefusal: false });
try {
  const problemId = await setUpProblem(target);
  for (const [index, mode] of [
    "complete",
    "complete-typed",
    "skip-close",
    "definition-only",
    "complete-typed-separate",
    "complete-typed-pack-json",
    "complete-typed-alternative",
    "replacement-skips-closed-route",
    "replacement-reads-closed-route",
  ].entries()) {
    const usePackStatementAction = mode === "complete-typed-pack-json";
    const separate = mode === "complete-typed-separate" || usePackStatementAction;
    const alternative = mode === "complete-typed-alternative";
    const replacement = mode.startsWith("replacement-");
    const skipClosedRouteReads = mode === "replacement-skips-closed-route";
    const format = usePackStatementAction ? "json" : "md";
    // Push the total above the pack's 18,000-character item limit while each
    // field stays within its contract. The Worker must compose the fallback.
    const attemptProblem =
      index === 0
        ? problemId
        : await setUpProblem(target, index, {
            formulationSuffix: separate
              ? "\nThe calibration concerns only the stated integer range.".repeat(120)
              : "",
          });
    if (alternative) {
      // Two actual open hypotheses make the selector rank a competing move
      // ahead of the still-available first claim on this board.
      const { token } = await enrollSetupFellow(target, `${SPONSOR}_routes`, "gauntlet-routes", [
        "promote",
      ]);
      const session = await fellowPost(
        target,
        "/v1/sessions",
        {
          problem_id: attemptProblem,
          intent: "explore",
        },
        token,
      );
      assert.equal(session.status, 201, `hypothesis session ${session.body.code ?? ""}`);
      for (const [route, mechanism, falsifier] of [
        [
          "Residue cases",
          "Partition the input by its residue modulo four.",
          "A residue violates the predicted remainder.",
        ],
        [
          "Consecutive differences",
          "Derive the next bounded square from the preceding square.",
          "The stated recurrence disagrees on an adjacent pair.",
        ],
      ]) {
        const proposed = await fellowPost(
          target,
          `/v1/sessions/${session.body.session_id}/hypotheses`,
          {
            route,
            mechanism,
            falsifier,
            origin: "proposed",
            body_md: mechanism,
          },
          token,
        );
        assert.equal(proposed.status, 201, `hypothesis ${proposed.body.code ?? ""}`);
        assert.equal(HypothesisResponseSchema.parse(proposed.body).status, "open");
      }
    }
    const withdrawnClaimId = replacement
      ? await seedWithdrawnClaim(target, attemptProblem, index)
      : undefined;
    const opportunity = await inspectClaimOpportunity(target.origin, attemptProblem, true);
    assert.equal(opportunity.state, replacement ? "replacement" : "first", mode);
    assert.equal(opportunity.version, 1);
    const sponsorId = `${SPONSOR}_observer${index}`;
    const statementReads = [];
    const closedRouteReads = [];
    const minted = await mintEnrollment(target, ["promote", "review"], attemptProblem, sponsorId);
    const entries = parseJoinUrlsFile(
      JSON.stringify({
        join_url: minted.join_url,
        problem_id: attemptProblem,
        sponsor_id: sponsorId,
      }),
    );
    let agentDone = false;
    const outcome = await runStagingCohort({
      targetOrigin: target.origin,
      allowLoopback: true,
      entries,
      approveEnrollment: ({ enrollmentId }) =>
        approvePending(target, enrollmentId, 30_000, sponsorId, () => agentDone),
      runner: async ({ joinUrl }) => {
        try {
          const join = new URL(joinUrl);
          const capsule = await fetch(`${join.origin}${join.pathname}`, {
            headers: { "user-agent": USER_AGENT, accept: "application/json" },
          });
          assert.equal(capsule.status, 200);
          const body = await capsule.json();
          assert.equal(body.origin, join.origin, "capsule credentials must stay in the observer");
          assert.equal(body.schema, "https://a.asimposium.org/schemas/enrollment-capsule.v1.json");
          assert.ok(
            body.guidance.post_approval_actions[0].action.includes(`${join.origin}/v1/hello`),
          );
          const markdown = await (
            await fetch(`${join.origin}${join.pathname}`, {
              headers: { "user-agent": USER_AGENT },
            })
          ).text();
          assert.ok(markdown.includes(`${join.origin}/v1/fellows`));
          assert.ok(!markdown.includes(`${target.origin}/v1/fellows`));
          const result = await runReferenceAgent(joinUrl, {
            mode: separate || alternative || replacement ? "complete-typed" : mode,
            name: `staging-observer-${index}`,
            usePackStatementAction,
            skipClosedRouteReads,
            log: ({ method, path, status }) => {
              if (method === "GET" && path === `/p/${attemptProblem}/statements/1.${format}`) {
                statementReads.push(status);
              }
              if (
                withdrawnClaimId &&
                method === "GET" &&
                path === `/p/${attemptProblem}/claims/${withdrawnClaimId}@1.json`
              ) {
                closedRouteReads.push(status);
              }
            },
          });
          assert.equal(
            result.ok,
            true,
            `reference agent ${mode} reaches its intended stopping point (${result.stage})`,
          );
          if (alternative) assert.equal(result.first_claim_offer_rank, "alternative");
          // This scripted rehearsal supplies no real model telemetry. Deliberately
          // withhold tokens: state stages can pass, but no G-C completion can pass.
          return { tokensUsed: 0 };
        } finally {
          agentDone = true;
        }
      },
    });
    const attempt = outcome.attempts[0];
    const positive =
      mode === "complete" || mode === "complete-typed" || separate || alternative || replacement;
    assert.equal(attempt.reached.length === 9, positive, `${mode}: ${JSON.stringify(attempt)}`);
    assert.deepEqual(statementReads, separate ? [200] : [], `${mode}: exact statement reads`);
    assert.deepEqual(
      closedRouteReads,
      replacement && !skipClosedRouteReads ? [200] : [],
      `${mode}: exact closed routes`,
    );
    assert.equal(
      attempt.offered_move_followed,
      positive ? mode !== "complete" && !skipClosedRouteReads : null,
      mode,
    );
    if (positive) {
      assert.ok(attempt.served_bytes_to_first_promotion > 0);
      assert.ok(attempt.requests_to_first_promotion > 0);
    } else {
      assert.equal(attempt.served_bytes_to_first_promotion, null);
      assert.equal(attempt.requests_to_first_promotion, null);
    }
    assert.equal(attempt.completed, false, "scripted state proof cannot pass the model cohort");
    if (mode === "complete-typed" || mode === "replacement-reads-closed-route") {
      const consumed = await inspectClaimOpportunity(target.origin, attemptProblem, true);
      assert.equal(consumed.state, "open_claim", "a publication consumes its opportunity");
    }
    if (mode === "skip-close") assert.ok(!attempt.reached.includes("closed"));
    if (mode === "definition-only") assert.ok(!attempt.reached.includes("promoted_public"));
    console.log(
      JSON.stringify({
        mode,
        state_loop: positive ? "complete" : "correctly-incomplete",
        offered_move_followed: attempt.offered_move_followed,
        separate_statement_reads: statementReads.length,
        ...(separate ? { statement_face: format } : {}),
        ...(alternative ? { first_claim_offer_rank: "alternative" } : {}),
        ...(replacement ? { closed_route_reads: closedRouteReads.length } : {}),
        checks: "pass",
        model_tokens: "unavailable",
      }),
    );
  }

  const sponsorId = `${SPONSOR}_observer_previous`;
  const prior = await enrollSetupFellow(target, sponsorId, "previous-observer-fellow", ["promote"]);
  const fresh = await mintEnrollment(target, ["promote"], problemId, sponsorId);
  const entries = parseJoinUrlsFile(fresh.join_url, { problemId, sponsorId });
  const outcome = await runStagingCohort({
    targetOrigin: target.origin,
    allowLoopback: true,
    entries,
    runner: async ({ proxyOrigin }) => {
      const hello = await fetch(`${proxyOrigin}/v1/hello`, {
        headers: { "user-agent": USER_AGENT, authorization: `Bearer ${prior.token}` },
      });
      assert.equal(hello.status, 200, "the earlier Fellow's real bearer still works");
      const { protocol_digest } = await hello.json();
      const opened = await fellowPost(
        { origin: proxyOrigin },
        "/v1/sessions",
        { problem_id: problemId, protocol_digest },
        prior.token,
      );
      assert.equal(opened.status, 201, "the earlier Fellow can really open a session");
      return { tokensUsed: 0 };
    },
  });
  assert.deepEqual(outcome.attempts[0].reached, []);
  assert.equal(outcome.attempts[0].requests_to_first_promotion, null);
  assert.equal(outcome.attempts[0].served_bytes_to_first_promotion, null);
  console.log(
    JSON.stringify({ mode: "existing-fellow", state_loop: "correctly-incomplete", checks: "pass" }),
  );
} finally {
  await target.close();
}
