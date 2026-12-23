/** Real Workerd rehearsal of the staging observer; no model/OAuth/hosted G-C claim. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  HypothesisResponseSchema,
  PromoteResponseSchema,
} from "../../packages/contracts/src/sessions.ts";
import { supportsFirstPromotionAccounting } from "./harness-agent.mjs";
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

// Another sponsor's Fellow publishes a claim and leaves it open.
async function publishSetupClaim(target, problemId, label) {
  const { token } = await enrollSetupFellow(target, `${SPONSOR}_${label}`, `gauntlet-${label}`, [
    "promote",
  ]);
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
  return { ...PromoteResponseSchema.parse(promoted.body), path, token };
}

async function seedWithdrawnClaim(target, problemId, index) {
  const { claim_id, path, token } = await publishSetupClaim(target, problemId, `withdrawn${index}`);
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

// Ten invitations through every check of a live cohort. Only the agent and its
// token counter are replaced, so nothing here is evidence about a model.
async function rehearseCohort() {
  const target = await startLocalTarget({ injectPromoteRefusal: false });
  try {
    const REPLACED = 1; // Its board has one withdrawn claim.
    const LOST = 5; // Its opportunity is taken after the preflight.
    const DECLINED = 8; // It ignores the offered move.
    const problems = [];
    for (let index = 0; index < 10; index++) problems.push(await setUpProblem(target, index));
    await seedWithdrawnClaim(target, problems[REPLACED], REPLACED);
    const lines = [];
    for (const [index, problemId] of problems.entries()) {
      const sponsorId = `${SPONSOR}_cohort${index}`;
      const minted = await mintEnrollment(target, ["promote", "review"], problemId, sponsorId);
      lines.push(
        JSON.stringify({
          join_url: minted.join_url,
          problem_id: problemId,
          sponsor_id: sponsorId,
          statement_version: 1,
          harness: index < 4 ? "claude-code" : index < 8 ? "codex" : "gemini",
        }),
      );
    }
    const entries = parseJoinUrlsFile(lines.join("\n"));
    assert.equal(new Set(entries.map((entry) => entry.enrollmentId)).size, 10);

    const approvals = [];
    const calls = [];
    const ended = new Set();
    const run = async (cohort) => {
      const records = [];
      const outcome = await runStagingCohort({
        targetOrigin: target.origin,
        allowLoopback: true,
        entries: cohort,
        startupProblem: () => null,
        approveEnrollment: ({ enrollmentId, sponsorId, attemptIndex }) => {
          approvals.push(attemptIndex);
          return approvePending(target, enrollmentId, 30_000, sponsorId, () =>
            ended.has(attemptIndex),
          );
        },
        harnessAgent: async (harness, joinUrl, { firstPromotionAt }) => {
          const enrollmentId = new URL(joinUrl).pathname.split("/").pop();
          const index = entries.findIndex((entry) => entry.enrollmentId === enrollmentId);
          calls.push(index);
          try {
            if (index === LOST) await publishSetupClaim(target, problems[index], "faster");
            await runReferenceAgent(joinUrl, {
              mode: index === DECLINED ? "complete" : "complete-typed",
              name: `staging-cohort-${index}`,
            });
            const measured = supportsFirstPromotionAccounting(harness) && firstPromotionAt();
            return { tokens: null, firstPromotionTokenUsage: measured ? { totalTokens: 1 } : null };
          } finally {
            ended.add(index);
          }
        },
        emit: (record) => records.push(record),
      });
      return { outcome, records, preflight: records[0] };
    };

    // Neither a shared board nor one stale statement may use up an invitation.
    // The second has eight usable metered attempts and is still not startable.
    for (const [mode, cohort, possible, reasons] of [
      [
        "cohort-shared-board",
        entries.map((entry) => ({ ...entry, problemId: problems[0] })),
        1,
        { first: 1, shared_opportunity: 9 },
      ],
      [
        "cohort-stale-statement",
        entries.map((entry, index) => (index === 9 ? { ...entry, statementVersion: 2 } : entry)),
        8,
        { first: 8, replacement: 1, stale_statement: 1 },
      ],
    ]) {
      const { outcome, records, preflight } = await run(cohort);
      assert.equal(records.length, 1, mode);
      assert.equal(preflight.status, "blocked", mode);
      assert.equal(preflight.potentially_scorable, possible, mode);
      assert.deepEqual(preflight.reasons, reasons, mode);
      assert.equal(outcome.code, "GAUNTLET_STAGING_CLAIM_OPPORTUNITIES", mode);
      assert.equal(outcome.exitCode, 78, mode);
      assert.deepEqual([outcome.attempts, approvals, calls], [[], [], []], mode);
      console.log(JSON.stringify({ mode, ...preflight, exit: outcome.exitCode, checks: "pass" }));
    }

    // The same ten invitations, each on its own board.
    const { outcome, records, preflight } = await run(entries);
    assert.equal(preflight.status, "conditional");
    assert.equal(preflight.potentially_scorable, 8);
    assert.deepEqual(preflight.reasons, { first: 9, replacement: 1 });
    const reader = await enrollSetupFellow(target, `${SPONSOR}_reader`, "gauntlet-reader", [
      "review",
    ]);
    const hello = await fetch(`${target.origin}/v1/hello`, {
      headers: { "user-agent": USER_AGENT, authorization: `Bearer ${reader.token}` },
    });
    assert.equal(preflight.protocol_digest, (await hello.json()).protocol_digest);

    // Every invitation is used once, in order. A failed attempt stays failed.
    const order = entries.map((entry) => entry.attemptIndex);
    assert.deepEqual([calls, approvals], [order, order]);
    assert.deepEqual(
      outcome.attempts.map((attempt) => attempt.attempt_index),
      order,
    );
    for (const [index, attempt] of outcome.attempts.entries()) {
      const label = `cohort attempt ${index}: ${JSON.stringify(attempt)}`;
      assert.equal(attempt.opportunity, index === REPLACED ? "replacement" : "first", label);
      assert.ok(attempt.duration_ms > 0, label);
      assert.equal(attempt.reached.includes("promoted_public"), index !== LOST, label);
      assert.equal(
        attempt.offered_move_followed,
        index === LOST ? null : index !== DECLINED,
        label,
      );
      assert.equal(attempt.completed, index < 8 && index !== LOST, label);
    }
    // Eight were possible, seven happened, and the two unmetered attempts do
    // not make up for the lost one.
    const scorecard = records.at(-1);
    assert.equal(scorecard.completed, 7);
    assert.equal(scorecard.code, "GAUNTLET_STAGING_FAILED");
    assert.equal(scorecard.protocol_digest, preflight.protocol_digest);
    assert.ok(scorecard.duration_ms > 0);
    assert.equal(outcome.exitCode, 1);
    const written = JSON.stringify(records);
    for (const { secret, sponsorId, enrollmentId } of entries) {
      for (const hidden of [secret, sponsorId, enrollmentId]) assert.ok(!written.includes(hidden));
    }
    console.log(
      JSON.stringify({
        mode: "cohort-ten-invitations",
        ...preflight,
        completed: scorecard.completed,
        exit: outcome.exitCode,
        duration_ms: scorecard.duration_ms,
        checks: "pass",
        model_tokens: "test-counter",
      }),
    );
  } finally {
    await target.close();
  }
}

// An export of a revision has no Git data; then the record says that it does not know.
const revision = spawnSync("git", ["rev-parse", "HEAD"], {
  cwd: import.meta.dirname,
  encoding: "utf8",
}).stdout?.trim();
console.log(
  JSON.stringify({
    mode: "rehearsal",
    evaluator_revision: /^[0-9a-f]{40}$/.test(revision ?? "") ? revision : null,
    environment: "local",
  }),
);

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

await rehearseCohort();
