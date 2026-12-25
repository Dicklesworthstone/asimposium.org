// asimposiumorg-rc1222-epic-ejsx.9: the Worker itself asks an operator for a recent
// sign-in and a reason, and records the change, on the compiled Worker with real
// local D1. The requests come straight from a signed service envelope, not from Agora.
//
// Part one sends every changing operator route (../support/operator-routes.ts) a
// sign-in that is too old, one from the future, and a body without a sign-in time or
// a reason. Each is refused before anything is read or written. Part two makes real
// changes: an old sign-in changes nothing, a recent one leaves its audit rows, and
// the same request sent again leaves no more. The audit rows of a repair that found
// missing rows are in projection-doctor-real-bindings.mjs.
//
// One JSON line per step: run id, revision, step, route template, statuses, problem
// codes, public ids, counts and duration. Never a token, a secret or a reason.
// Repeat it with:
//   node apps/wire/test/integration/operator-step-up-real-bindings.mjs

import assert from "node:assert/strict";
import { OperatorMaintenanceRequestSchema } from "@asimposium/contracts";
import { OPERATOR_ROUTES } from "../support/operator-routes.ts";
import { LOCAL_OPERATOR_ID, runModerationJourney } from "./problem-lifecycle-real-bindings.mjs";

const REPEAT = "node apps/wire/test/integration/operator-step-up-real-bindings.mjs";
// The written limit. It is spelled out here so that a changed constant fails.
const FIFTEEN_MINUTES = 15 * 60;
// Far enough from the limit that a slow request does not cross it.
const MARGIN = 30;
const ABSENT = "P-ABSENT";
const now = () => Math.floor(Date.now() / 1000);
// Named as undefined, the sign-in time is left out of the JSON and the lane's signer
// does not add one.
const without = (body, field) => ({ ...body, [field]: undefined });
const routeOf = (path) => {
  const route = OPERATOR_ROUTES.find((entry) => entry.path === path);
  assert.ok(route, `no such operator route: ${path}`);
  return route;
};

/** Every table that an operator change writes. */
const WRITTEN = [
  "operator_audit",
  "operator_command_receipts",
  "sponsor_fellow_cap_audit_events",
  "sponsor_suspension_events",
  "problem_slow_mode_events",
  "area_rename_events",
  "content_controls",
  "external_expert_reviews",
  "integrity_case_actions",
  "moderation_log",
];

async function journey({ call, enroll, sponsorCall, operatorCall, fixtures, env }, checkpoint) {
  const db = env.DB;
  const step = async (name, route, run) => {
    const identity = checkpoint(name);
    const started = performance.now();
    const facts = await run();
    console.log(
      JSON.stringify({
        ...identity,
        step: name,
        route,
        elapsed_ms: Math.round(performance.now() - started),
        ...facts,
      }),
    );
  };
  const counts = async () =>
    Object.fromEntries(
      await Promise.all(
        WRITTEN.map(async (table) => [
          table,
          (await db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).first()).n,
        ]),
      ),
    );
  /** One signed operator request, sent straight to the Worker. */
  const send = (route, ids, body, expected, key) => {
    const path = route.path.replace(/:(\w+)/g, (_, name) => ids[name] ?? ids.problemId);
    const signed = route.signsPath ? path : route.path;
    return operatorCall("POST", path, route.action, body, expected, signed, key);
  };
  const refused = async (route, ids, body, key) => {
    const { status, code } = await send(route, ids, body, [403, 404, 409, 422], key);
    return { status, code };
  };
  const TOO_OLD = { status: 403, code: "STEP_UP_REQUIRED" };

  const OWNER = "usr_step_up_owner";
  let problem;
  let claim;
  let heldCase;
  let report;
  await step("fill-the-ledger", null, async () => {
    const author = await enroll("step-up-author", OWNER);
    const reader = await enroll("step-up-reader", "usr_step_up_reader");
    problem = (
      await call(
        "/v1/problems",
        {
          title: "Operator step-up problem",
          statement: "For all natural numbers n, n + 0 = n.",
          falsifier: "A natural number n such that n + 0 !== n.",
          motivation: "Exercise the operator routes.",
          areas: ["number-theory"],
        },
        author,
        201,
      )
    ).problem.id;
    await sponsorCall(
      OWNER,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    const open = async (intent, token) =>
      (await call("/v1/sessions", { problem_id: problem, intent }, token, 201)).session_id;
    await call(
      `/v1/problems/${problem}/statement-review`,
      {
        session_id: await open("review", reader),
        statement_version: 1,
        verdict: "statement-clear",
        basis: "Exact.",
      },
      reader,
    );
    const session = await open("prove", author);
    const promote = async (statement, expected) => {
      const draft = await call(
        `/v1/sessions/${session}/workshop`,
        { type: "claim-draft", title: "Draft", body_md: "Private." },
        author,
        201,
      );
      return call(
        `/v1/sessions/${session}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement,
          falsifier: "A counterexample.",
        },
        author,
        expected,
      );
    };
    claim = (await promote("Every natural number n satisfies n * 1 = n.", 201)).claim_id;
    await fixtures.setScreenMode("quarantine");
    heldCase = (await promote("Every natural number n satisfies n * 0 = 0.", 202)).case_id;
    await fixtures.setScreenMode("pass");
    report = (
      await call(
        "/v1/reports",
        { problem_id: problem, target: claim, reason: "spam", note: "Checked by the lane." },
        reader,
        201,
      )
    ).report_id;
    return { problem, claim, held_case: heldCase, report };
  });

  const namesTheDisposition = [];
  for (const route of OPERATOR_ROUTES) {
    await step("every-route", route.path, async () => {
      const before = await counts();
      // Slow mode first asks whether this operator manages the problem, so its
      // problem exists. Its revision is wrong, so nothing changes there either.
      const named = route.body.problem_id !== undefined;
      const absent = { problemId: named ? problem : ABSENT, sponsorId: route.body.sponsor_id };
      const example = named ? { ...route.body, problem_id: problem } : route.body;
      const at = (seconds) => ({ ...example, [route.signIn]: now() + seconds });
      const old = await refused(route, absent, at(-FIFTEEN_MINUTES - route.clockSkew - MARGIN));
      assert.deepEqual(old, TOO_OLD, "a sign-in older than the limit");
      const future = await refused(route, absent, at(route.clockSkew + MARGIN));
      assert.deepEqual(future, TOO_OLD, "a sign-in from the future");
      // The same request with a recent sign-in passes this check. It then ends in
      // the refusal for a target that does not exist.
      const absentTarget = await send(route, absent, at(-FIFTEEN_MINUTES + MARGIN), [404, 409]);
      const recent = { status: absentTarget.status, code: absentTarget.code };
      // A refusal that shows a body to send must not show one that is refused as well.
      const showsAValidBody = ({ example }) => {
        const shown = route.schema.safeParse(example?.body ?? example);
        assert.ok(shown.success, `the example shown: ${JSON.stringify(example)}`);
      };
      if (absentTarget.example !== undefined && absentTarget.example.method !== "GET")
        showsAValidBody(absentTarget);
      const partial = {};
      for (const [name, field] of [
        ["sign-in", route.signIn],
        ["reason", route.reason],
      ]) {
        const answer = await send(route, absent, without(at(0), field), 422);
        assert.equal(answer.code, route.refusal ?? "SCHEMA_INVALID", `without its ${name}`);
        showsAValidBody(answer);
        partial[`without_${name}`] = { status: answer.status, code: answer.code };
      }
      const standing = await send(route, absent, { ...at(0), disposition: "proved" }, 422);
      assert.equal(standing.code, route.refusal ?? "SCHEMA_INVALID", "with a disposition");
      showsAValidBody(standing);
      partial.with_disposition = { status: standing.status, rule: standing.rule };
      if (standing.rule === "P2/P4") namesTheDisposition.push(route.path);
      assert.deepEqual(await counts(), before, "none of these requests writes anything");
      return { old, future, recent, ...partial };
    });
  }
  assert.deepEqual(
    namesTheDisposition,
    ["quarantine/decision", "reports/resolution", "content-control"].map(
      (name) => `/v1/operators/${name}`,
    ),
    "the routes whose refusal says that nobody sets a disposition",
  );

  const ids = () => ({ problemId: problem });
  /**
   * One real change: refused with an old sign-in, made with a recent one, and not
   * made again by the same request. `rows` are the audit actions it must add.
   */
  const change = (name, path, body, rows, target, status = 200) =>
    step(name, path, async () => {
      const route = routeOf(path);
      const at = (seconds) => ({ ...body, step_up_authenticated_at: now() + seconds });
      const key = `step-up-${name}`;
      const before = await counts();
      const last = (await db.prepare("SELECT MAX(seq) AS seq FROM operator_audit").first()).seq;
      const old = await refused(route, ids(), at(-FIFTEEN_MINUTES - MARGIN), key);
      assert.deepEqual(old, TOO_OLD);
      assert.deepEqual(await counts(), before, "an old sign-in changes nothing");
      const made = await send(route, ids(), at(0), status, key);
      const { results: audit } = await db
        .prepare(
          `SELECT operator_id, action, target_id, reason FROM operator_audit
           WHERE seq > ? ORDER BY seq`,
        )
        .bind(last ?? 0)
        .all();
      assert.deepEqual(
        audit.map(({ operator_id, action, target_id }) => [operator_id, action, target_id]),
        rows.map((action) => [LOCAL_OPERATOR_ID, action, target]),
      );
      if (rows.length > 0) assert.equal(audit[0].reason, body.reason, "the row keeps the reason");
      // Agora sends a new sign-in time with a retry. That alone is not a new request.
      // A repair or a rebuild has no receipt: sent again, it runs again.
      const receipt = route.schema !== OperatorMaintenanceRequestSchema;
      if (receipt) {
        const after = await counts();
        const readBack = await refused(route, ids(), at(-FIFTEEN_MINUTES - MARGIN), key);
        assert.deepEqual(readBack, TOO_OLD, "an old sign-in reads no receipt");
        const again = await send(route, ids(), at(-60), status, key);
        assert.deepEqual(again, made, "the retry returns the first answer");
        assert.deepEqual(await counts(), after, "the retry writes nothing");
      }
      return { old, made: status, retried: receipt, target, audit_rows: audit.length };
    });

  const REASON = "The lane makes this operator change.";
  const control = (action) => ({
    target_id: problem,
    target_kind: "problem",
    action,
    reason: REASON,
  });
  const CONTROL = "/v1/operators/content-control";
  const whole = `${problem}/problem`;
  await change("hide", CONTROL, control("hide"), ["content.hide"], whole);
  const absentPage = await call(`/p/${problem}.json`, undefined, undefined, 404);
  assert.equal(absentPage.code, "PROBLEM_NOT_FOUND", "a hidden problem reads like an absent one");
  await change("restore", CONTROL, control("restore"), ["content.restore"], whole);
  await call(`/p/${problem}.json`);

  await change(
    "release",
    "/v1/operators/quarantine/decision",
    { case_id: heldCase, decision: "release", reason: REASON },
    ["quarantine.release"],
    heldCase,
  );
  await change(
    "dismiss-report",
    "/v1/operators/reports/resolution",
    { report_id: report, resolution: "dismiss", reason: REASON },
    ["report.dismiss"],
    report,
  );

  const REVIEWS = "/v1/operators/problems/:id/external-expert-reviews";
  const review = {
    ...routeOf(REVIEWS).body,
    claim_id: claim,
    reviewed_at: new Date().toISOString(),
    reason: REASON,
  };
  const reviewed = `${problem}/${claim}@1`;
  // While storage fails, nothing is recorded and the operator gets a refusal to act on. This
  // failure would come again, so it is a 500 and names no time to wait.
  const whileFailing = (event, run) => async () => {
    const before = await counts();
    await db.exec(
      `CREATE TRIGGER step_up_lane_storage BEFORE ${event} ON external_expert_reviews BEGIN SELECT RAISE(ABORT, 'storage'); END`,
    );
    const answer = await run();
    await db.exec("DROP TRIGGER step_up_lane_storage");
    assert.equal(answer.code, "OPERATOR_CONTROL_UNAVAILABLE");
    assert.deepEqual(await counts(), before, "nothing is recorded");
    return { status: answer.status, code: answer.code };
  };
  const signedIn = (body) => ({ ...body, step_up_authenticated_at: now() });
  await step(
    "record-review-while-storage-fails",
    REVIEWS,
    whileFailing("INSERT", () =>
      send(routeOf(REVIEWS), { id: problem }, signedIn(review), 500, "record-review-failing"),
    ),
  );
  await change(
    "record-review",
    REVIEWS,
    review,
    ["external-expert-review-recorded"],
    reviewed,
    201,
  );
  const recorded = await db
    .prepare("SELECT * FROM external_expert_reviews WHERE problem_id = ?")
    .bind(problem)
    .first();
  assert.ok(!JSON.stringify(recorded).includes(REASON), "the reason stays in the operator audit");
  const revocation = {
    review_record_id: recorded.review_record_id,
    reason: "recorded-in-error",
  };
  await step(
    "revoke-review-while-storage-fails",
    `${REVIEWS}/revoke`,
    whileFailing("UPDATE", () =>
      send(
        routeOf(`${REVIEWS}/revoke`),
        { id: problem },
        signedIn(revocation),
        500,
        "revoke-review-failing",
      ),
    ),
  );
  await change(
    "revoke-review",
    `${REVIEWS}/revoke`,
    revocation,
    ["external-expert-review-revoked"],
    recorded.review_record_id,
  );

  const REBUILD = "/v1/operators/problems/:problemId/search-index/rebuild";
  const REPAIR = "/v1/operators/problems/:problemId/projections/repair";
  await change(
    "rebuild-index",
    REBUILD,
    { reason: REASON },
    ["search-index.rebuild", "search-index.rebuild.complete"],
    problem,
  );
  await change("repair-nothing", REPAIR, { reason: REASON }, [], problem);

  // Every operator can read the audit log, so a token never gets into a reason.
  const token = `asimp_ag_${"0".repeat(26)}_${"a".repeat(43)}`;
  for (const [path, body] of [
    [REPAIR, {}],
    [REBUILD, {}],
    [REVIEWS, review],
  ]) {
    await step("credential-in-a-reason", path, async () => {
      const before = await counts();
      const answer = await send(
        routeOf(path),
        ids(),
        { ...body, reason: `Reported with ${token}.`, step_up_authenticated_at: now() },
        422,
      );
      assert.equal(answer.code, "SECRET_SHAPED_CONTENT");
      assert.ok(!JSON.stringify(answer).includes(token), "the refusal does not repeat it");
      assert.deepEqual(await counts(), before);
      return { status: answer.status, code: answer.code };
    });
  }

  await step("override-the-fellow-cap", "/v1/operators/fellow-cap", async () => {
    const route = routeOf("/v1/operators/fellow-cap");
    const body = { ...route.body, sponsor_id: OWNER };
    const before = await counts();
    const old = await refused(route, ids(), {
      ...body,
      step_up_authenticated_at: now() - FIFTEEN_MINUTES - route.clockSkew - MARGIN,
    });
    assert.deepEqual(old, TOO_OLD);
    assert.deepEqual(await counts(), before);
    await send(route, ids(), { ...body, step_up_authenticated_at: now() }, 200);
    const { results } = await db
      .prepare(
        "SELECT operator_id, reason FROM sponsor_fellow_cap_audit_events WHERE sponsor_id = ?",
      )
      .bind(OWNER)
      .all();
    assert.deepEqual(results, [{ operator_id: LOCAL_OPERATOR_ID, reason: body.reason }]);
    return { old, made: 200, audit_rows: results.length };
  });

  // These two routes used to take no body at all.
  for (const path of [REPAIR, REBUILD]) {
    await step("no-body", path, async () => {
      const before = await counts();
      const answer = await send(routeOf(path), ids(), undefined, 422);
      assert.equal(answer.code, "SCHEMA_INVALID");
      assert.deepEqual(await counts(), before);
      return { status: answer.status, code: answer.code };
    });
  }
}

try {
  await runModerationJourney("operator-step-up", journey);
} catch (error) {
  console.error(JSON.stringify({ stage: "operator-step-up", repeat: REPEAT }));
  throw error;
}
console.log(JSON.stringify({ kind: "operator-step-up-real-bindings", status: "pass" }));
