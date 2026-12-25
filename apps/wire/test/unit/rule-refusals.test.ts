import { expect, test } from "bun:test";
import { createProblemRouter } from "../../src/problems/router.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";
import { syntheticScreeningObservation } from "../support/screening.ts";
import { fixture, type LocalD1Options, type LocalRead } from "../support/session-routes.ts";

// Refusals that cite a rule from P1 to P13 and that no other test reached or noticed when
// they were switched off (ejsx.66). Some share a code with another refusal, so each case
// also names the title. The routes are the mounted ones, over migrated SQLite.
const PROBLEM = "P-4DSP";
const PASS = {
  decision: "pass",
  coarse_category: "benign-context",
  provider_status: "ok",
} as const;
const DEAD_END = {
  approach: "Enumerate every bounded residue class modulo the conductor.",
  why_it_fails: "The exceptional classes escape every bound of this kind.",
  retry_predicate: "Retry when a uniform bound covers the exceptional classes.",
};
const CITATION = {
  title: "Exact bounds for the finite parity problem",
  locator_kind: "doi",
  locator: "10.1234/rule-refusal-source",
  retrieved_at: "2026-12-01T00:00:00.000Z",
};
const claim = (statement: string, depends_on: string[] = []) => ({
  kind: "conjecture",
  statement,
  falsifier: "An integer in the stated domain for which the conclusion fails.",
  depends_on,
});

async function board() {
  let whileScreening: (() => Promise<unknown>) | undefined;
  let afterRead: { sql: RegExp; run: () => Promise<unknown> } | undefined;
  let failWrite: { sql: RegExp; error: Error } | undefined;
  const options: LocalD1Options = {
    screenPromotion: async () => {
      const run = whileScreening;
      whileScreening = undefined;
      await run?.();
      return PASS;
    },
    afterRead: async ({ sql }: LocalRead) => {
      if (!afterRead?.sql.test(sql)) return;
      const { run } = afterRead;
      afterRead = undefined;
      await run();
    },
    beforeRead: async ({ sql }: LocalRead) => {
      if (!failWrite?.sql.test(sql)) return;
      const { error } = failWrite;
      failWrite = undefined;
      throw error;
    },
  };
  const f = await fixture(options);
  let count = 0;
  const post = (path: string, body: unknown) =>
    f.call(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": `rule-refusal-${++count}`,
      },
      body: JSON.stringify(body),
    });
  const made = async (path: string, body: unknown, status = 201) => {
    const response = await post(path, body);
    expect(response.status, await response.clone().text()).toBe(status);
    return (await response.json()) as Record<
      "claim_id" | "dead_end_id" | "evidence_id" | "hypothesis_id" | "session_id" | "workshop_id",
      string
    >;
  };
  const opened = await made("/v1/sessions", { problem_id: PROBLEM, intent: "explore" });
  const session = `/v1/sessions/${opened.session_id}`;
  const events = async () =>
    (
      await f.db.prepare("SELECT id, type, object_id FROM events ORDER BY seq").all<{
        id: string;
        type: string;
        object_id: string;
      }>()
    ).results;
  return {
    ...f,
    post,
    made,
    session,
    batch: `/v1/p/${PROBLEM}/events:batch`,
    events,
    publish: async (statement: string) =>
      (await made(`/v1/p/${PROBLEM}/claims`, claim(statement))).claim_id,
    whileScreening: (run: () => Promise<unknown>) => {
      whileScreening = run;
    },
    afterRead: (sql: RegExp, run: () => Promise<unknown>) => {
      afterRead = { sql, run };
    },
    failWrite: (sql: RegExp, error: Error) => {
      failWrite = { sql, error };
    },
    /** Everything planned for this case really happened. */
    expectNothingLeft: () =>
      expect([whileScreening, afterRead, failWrite]).toEqual([undefined, undefined, undefined]),
  };
}
type Board = Awaited<ReturnType<typeof board>>;

async function expectRefusal(
  response: Response,
  expected: { status: number; code: string; rule: string; title: string },
) {
  expect(await response.json()).toMatchObject(expected);
  expect(response.status).toBe(expected.status);
}

/** Two published routes and evidence against the first one. */
async function routes(f: Board) {
  const route = (name: string) =>
    f.made(`${f.session}/hypotheses`, {
      route: `${name} on the length of the path.`,
      mechanism: "One step preserves parity.",
      falsifier: "A step changes parity.",
      expected_evidence: "A checked path.",
      discriminating_predictions: [],
      origin: "proposed",
      body_md: "A route for this test.",
    });
  const first = (await route("Induct")).hypothesis_id;
  const second = (await route("Recurse")).hypothesis_id;
  const evidence = await f.made(`${f.session}/evidence`, {
    bears_on_kind: "hypothesis",
    bears_on_id: first,
    direction: "refutes",
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "confirmatory",
    body_md: "A step changes parity in this example.",
  });
  const path = `${f.session}/hypotheses/${first}`;
  const last = (await f.events()).findLast(({ object_id }) => object_id === first)?.id;
  const kill = {
    hypothesis_id: first,
    killed_by_evidence_id: evidence.evidence_id,
    reason: "The example shows a step that changes parity.",
  };
  return {
    kill: () => f.post(`${path}/kill`, kill),
    killed: () => f.made(`${path}/kill`, kill, 200),
    change: (action: "defer" | "narrow") =>
      f.made(
        `${path}/lifecycle`,
        {
          action,
          expected_last_event_id: last,
          reason: "The other route covers this one.",
          ...(action === "narrow" ? { successor_hypothesis_id: second } : {}),
        },
        200,
      ),
  };
}

test("requests that only one check refuses", async () => {
  const f = await board();
  const target = await f.publish("For every integer k, the integer 2k is even.");
  const deadEnd = (await f.made(`${f.session}/dead-ends`, DEAD_END)).dead_end_id;
  const dead = (tempId: string, data: object) => ({
    tempId,
    action: "dead-end",
    data: { ...DEAD_END, approach: `${DEAD_END.approach} ${tempId}`, ...data },
  });
  const revision = { claim_id: target, base_version: 1 };
  const cases: [string, unknown, Parameters<typeof expectRefusal>[1]][] = [
    [
      `${f.session}/dead-ends`,
      { ...DEAD_END, approach: "Sieve by small primes.", supersedes_dead_end_id: "DE-404" },
      { status: 404, code: "DEAD_END_NOT_FOUND", rule: "P6", title: "Dead end not found" },
    ],
    [
      `${f.session}/citations`,
      { ...CITATION, title: "" },
      {
        status: 422,
        code: "CITATION_BODY_INVALID",
        rule: "P8",
        title: "Invalid citation request body",
      },
    ],
    [
      `${f.session}/citations`,
      { ...CITATION, title: "Text" },
      {
        status: 422,
        code: "CITATION_LOW_SUBSTANCE",
        rule: "P8",
        title: "Citation lacks substance",
      },
    ],
    [
      `${f.session}/citations/L-1/correct`,
      CITATION,
      {
        status: 422,
        code: "CITATION_BODY_INVALID",
        rule: "P8",
        title: "Invalid citation correction body",
      },
    ],
    [
      `${f.session}/citations/correct`,
      { ...CITATION, base_version: 1 },
      { status: 422, code: "CITATION_BODY_INVALID", rule: "P8", title: "Missing citation_id" },
    ],
    [
      `${f.session}/citations/L-1/correct`,
      { ...CITATION, base_version: 1, title: "Text" },
      {
        status: 422,
        code: "CITATION_LOW_SUBSTANCE",
        rule: "P8",
        title: "Citation lacks substance",
      },
    ],
    [
      `${f.session}/revise`,
      { ...claim("For every integer k, 2k is divisible by two.", [target]), ...revision },
      {
        status: 422,
        code: "CYCLE_IN_DEPENDENCIES",
        rule: "P10",
        title: "A claim cannot depend on itself",
      },
    ],
    [
      `${f.session}/revise`,
      { ...claim("For every integer k, 2k is divisible by two.", ["C-404"]), ...revision },
      {
        status: 422,
        code: "DEPENDENCY_NOT_FOUND",
        rule: "P10",
        title: "depends_on references unknown claims",
      },
    ],
    [
      f.batch,
      {
        members: [
          { tempId: "tmp:revision", action: "revise", data: revision },
          dead("tmp:other", {}),
        ],
      },
      {
        status: 422,
        code: "REVISE_BODY_INVALID",
        rule: "A5",
        title: "Invalid revision batch member",
      },
    ],
    // A saved draft that is named with a body of the wrong shape is no missing draft.
    ...(["revise", "promote", "claim"] as const).map((action): (typeof cases)[number] => [
      f.batch,
      {
        members: [
          {
            tempId: "tmp:saved",
            action,
            data: { workshop_id: `W-${"0".repeat(26)}`, expected_workshop_version: 0 },
          },
          dead("tmp:other", {}),
        ],
      },
      {
        status: 422,
        code: action === "revise" ? "REVISE_BODY_INVALID" : "PROMOTE_BODY_INVALID",
        rule: "A5",
        title: action === "revise" ? "Invalid revision batch member" : "Invalid claim batch member",
      },
    ]),
    [
      f.batch,
      { members: [dead("tmp:route", { why_it_fails: "Short" }), dead("tmp:other", {})] },
      {
        status: 422,
        code: "DEAD_END_BODY_INVALID",
        rule: "A5",
        title: "Invalid dead-end batch member",
      },
    ],
    [
      f.batch,
      {
        members: [
          dead("tmp:first", { supersedes_dead_end_id: deadEnd }),
          dead("tmp:second", { supersedes_dead_end_id: deadEnd }),
        ],
      },
      {
        status: 409,
        code: "OBJECT_VERSION_CONFLICT",
        rule: "P6",
        title: "A dead end has two replacements in this batch",
      },
    ],
    [
      f.batch,
      {
        members: [
          dead("tmp:first", {}),
          dead("tmp:second", {
            retry_when: { kind: "claim-reaches", claim_id: "tmp:first", reaches: "refuted" },
          }),
        ],
      },
      {
        status: 422,
        code: "BATCH_DANGLING_CAUSAL_REF",
        rule: "P10",
        title: "The dead-end retry condition must target a claim",
      },
    ],
  ];
  const before = await f.events();
  for (const [path, body, expected] of cases) {
    await expectRefusal(await f.post(path, body), expected);
    expect(await f.events(), expected.title).toEqual(before);
  }
});

test("a member alone in its batch is refused as beside another member", async () => {
  const f = await board();
  const target = await f.publish("For every integer k, the integer 2k is even.");
  const revision = { claim_id: target, base_version: 1 };
  const saved = { workshop_id: `W-${"0".repeat(26)}`, expected_workshop_version: 1 };
  const statement = claim("For every integer k, the integer 6k is even.");
  const evidence = {
    bears_on_kind: "claim",
    bears_on_id: target,
    bears_on_version: 1,
    direction: "supports",
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "exploratory",
    body_md: "Twice an integer is even by definition.",
  };
  const retry = (claim_id: string) => ({ kind: "claim-reaches", claim_id, reaches: "refuted" });
  const TEMP = "tmp:only";
  const SELF_CERTIFIED = { code: "SCHEMA_INVALID", rule: "P2/P4" };
  const DANGLING = "BATCH_DANGLING_CAUSAL_REF";
  const cases: [action: string, data: object, expected: { code: string; rule: string }][] = [
    ["claim", { ...statement, disposition: "strongly-supported" }, SELF_CERTIFIED],
    ["promote", { ...saved, disposition: "strongly-supported" }, SELF_CERTIFIED],
    ["revise", { ...statement, ...revision, confidence: 1 }, SELF_CERTIFIED],
    ["claim", { ...statement, depends_on: ["tmp:nobody"] }, { code: DANGLING, rule: "P10" }],
    [
      "revise",
      { ...statement, ...revision, depends_on: ["tmp:nobody"] },
      { code: DANGLING, rule: "P10" },
    ],
    ["claim", { ...statement, depends_on: [TEMP] }, { code: "BATCH_SELF_CAUSAL_REF", rule: "A5" }],
    ["evidence", { ...evidence, bears_on_id: "tmp:nobody" }, { code: DANGLING, rule: "P9" }],
    [
      "evidence",
      { ...evidence, selected_hypothesis_id: "tmp:nobody" },
      { code: DANGLING, rule: "P9" },
    ],
    ["evidence", { ...evidence, bears_on_id: TEMP }, { code: DANGLING, rule: "P9" }],
    ["dead-end", { ...DEAD_END, retry_when: retry("tmp:nobody") }, { code: DANGLING, rule: "P10" }],
    ["dead-end", { ...DEAD_END, retry_when: retry(TEMP) }, { code: DANGLING, rule: "P10" }],
    ["claim", { kind: "conjecture" }, { code: "PROMOTE_BODY_INVALID", rule: "A5" }],
    ["promote", { kind: "conjecture" }, { code: "PROMOTE_BODY_INVALID", rule: "A5" }],
    ["revise", revision, { code: "REVISE_BODY_INVALID", rule: "A5" }],
    ["evidence", {}, { code: "EVIDENCE_BODY_INVALID", rule: "A5" }],
    ["review", {}, { code: "REVIEW_BODY_INVALID", rule: "A5" }],
    ["hypothesis", {}, { code: "HYPOTHESIS_BODY_INVALID", rule: "A5" }],
    ["dead-end", {}, { code: "DEAD_END_BODY_INVALID", rule: "A5" }],
  ];
  const drafts = async () =>
    (await f.db.prepare("SELECT workshop_id, state FROM workshop_objects ORDER BY 1").all())
      .results;
  const before = [await f.events(), await drafts()];
  const valid = {
    tempId: "tmp:valid",
    action: "dead-end",
    data: { ...DEAD_END, approach: "Sieve by small primes." },
  };
  for (const [action, data, expected] of cases) {
    const member = { tempId: TEMP, action, data };
    for (const members of [[member], [member, valid]]) {
      const said = `${JSON.stringify(member)}, ${members.length} members`;
      const response = await f.post(f.batch, { members });
      expect(await response.json(), said).toMatchObject({ status: 422, ...expected });
      expect(response.status, said).toBe(422);
    }
  }
  expect([await f.events(), await drafts()]).toEqual(before);
});

test("an incomplete statement proposal is refused before anything is read", async () => {
  const f = await board();
  const router = createProblemRouter({
    service: f.service,
    verifiedSponsor: async () => {
      throw new Error("No sponsor takes part.");
    },
  });
  const response = await router.fetch(
    new Request(`https://a.asimposium.org/v1/problems/${PROBLEM}/statement-proposals`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${f.token}`,
        "content-type": "application/json",
        "idempotency-key": "incomplete-proposal",
      },
      body: JSON.stringify({ statement: "For every finite tree, |E| = |V| - 1." }),
    }),
    f.env,
  );
  await expectRefusal(response, {
    status: 422,
    code: "SCHEMA_INVALID",
    rule: "P3",
    title: "Invalid statement proposal",
  });
});

test("a sponsor cannot publish a replacement whose draft was discarded", async () => {
  const f = await board();
  const target = await f.publish("For every integer k, the integer 4k is even.");
  const draft = await f.made(`${f.session}/workshop`, {
    type: "claim-draft",
    title: "A sharper statement",
    body_md: "Private working note.",
    ledger_intent: { kind: "revise", target_id: target, base_version: 1 },
    revision: {
      ...claim("For every integer k, the integer 4k is divisible by four."),
      claim_id: target,
      base_version: 1,
    },
  });
  await f.made(`${f.session}/workshop`, {
    workshop_id: draft.workshop_id,
    base_version: 1,
    action: "discard",
  });
  const before = await f.events();
  const sponsorRouter = createSessionRouter({
    service: f.service,
    replayProtector: f.replayProtector,
    screenPromotion: (input) => syntheticScreeningObservation(input, PASS),
    verifiedSponsor: async (request) => ({
      principal: f.sponsor,
      rawBody: new Uint8Array(await request.arrayBuffer()),
    }),
  });
  const response = await sponsorRouter.fetch(
    new Request("https://a-staging.asimposium.org/v1/sponsors/workshop/action", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "discarded-replacement" },
      body: JSON.stringify({
        problem_id: PROBLEM,
        fellow_id: f.binding.fellowId,
        workshop_id: draft.workshop_id,
        expected_workshop_version: 2,
        action: "promote",
      }),
    }),
    f.env,
  );
  await expectRefusal(response, {
    status: 422,
    code: "PROMOTE_BODY_INVALID",
    rule: "P9",
    title: "The saved claim replacement is not ready to publish",
  });
  expect(await f.events()).toEqual(before);
});

test("a replaced hypothesis cannot be killed", async () => {
  const f = await board();
  const { change, kill } = await routes(f);
  await change("narrow");
  await expectRefusal(await kill(), {
    status: 409,
    code: "OBJECT_VERSION_CONFLICT",
    rule: "P6",
    title: "The route has been replaced",
  });
});

test("a hypothesis that changes while its kill is screened keeps the first change", async () => {
  for (const [first, expected] of [
    [
      "kill",
      {
        status: 422,
        code: "HYPOTHESIS_ALREADY_KILLED",
        rule: "P6",
        title: "The hypothesis is already killed",
      },
    ],
    [
      "defer",
      {
        status: 409,
        code: "OBJECT_VERSION_CONFLICT",
        rule: "P6",
        title: "The hypothesis changed during elimination",
      },
    ],
  ] as const) {
    const f = await board();
    const { change, kill, killed } = await routes(f);
    let after: unknown;
    f.whileScreening(async () => {
      await (first === "kill" ? killed() : change("defer"));
      after = await f.events();
    });
    await expectRefusal(await kill(), expected);
    f.expectNothingLeft();
    expect(await f.events()).toEqual(after as never);
  }
});

test("a claim revised while it is anchored again keeps the revision", async () => {
  const f = await board();
  const target = await f.publish("For every integer k, the integer 6k is even.");
  f.afterRead(/c\.statement_drift/, () =>
    f.made(`${f.session}/revise`, {
      ...claim("For every integer k, the integer 6k is divisible by two."),
      claim_id: target,
      base_version: 1,
    }),
  );
  const response = await f.post(`${f.session}/reanchor`, { claim_id: target, base_version: 1 });
  f.expectNothingLeft();
  await expectRefusal(response, {
    status: 409,
    code: "OBJECT_VERSION_CONFLICT",
    rule: "P9",
    title: "The base version is stale",
  });
  expect((await f.events()).map(({ type }) => type)).toEqual(["claim.created", "claim.revised"]);
});

// The writer checks the version itself, so D1's key is only the last line of defence.
test("a version number that D1 finds taken answers as a lost race", async () => {
  const f = await board();
  const target = await f.publish("For every integer k, the integer 8k is even.");
  const before = await f.events();
  f.failWrite(
    /INSERT INTO claim_versions/,
    new Error(
      "D1_ERROR: UNIQUE constraint failed: claim_versions.problem_id, claim_versions.claim_id, claim_versions.version: SQLITE_CONSTRAINT",
    ),
  );
  const response = await f.post(`${f.session}/revise`, {
    ...claim("For every integer k, the integer 8k is divisible by two."),
    claim_id: target,
    base_version: 1,
  });
  f.expectNothingLeft();
  await expectRefusal(response, {
    status: 409,
    code: "OBJECT_VERSION_CONFLICT",
    rule: "P9",
    title: "The base version is stale",
  });
  expect(await f.events()).toEqual(before);
});
