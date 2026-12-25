import { expect, test } from "bun:test";
import { createProblemRouter } from "../../src/problems/router.ts";
import { PendingClaimDependencyError } from "../../src/sessions/pending-claim-dependencies.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";
import { syntheticScreeningObservation } from "../support/screening.ts";
import {
  addApprovedFellow,
  fixture,
  type LocalD1Options,
  type LocalRead,
} from "../support/session-routes.ts";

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
  let beforeRead: { sql: RegExp; run: () => Promise<unknown> } | undefined;
  let failWrite: { sql: RegExp; error: Error } | undefined;
  let screenings = 0;
  const screen = async () => {
    screenings += 1;
    const run = whileScreening;
    whileScreening = undefined;
    await run?.();
    return PASS;
  };
  const options: LocalD1Options = {
    screenPromotion: screen,
    afterRead: async ({ sql }: LocalRead) => {
      if (!afterRead?.sql.test(sql)) return;
      const { run } = afterRead;
      afterRead = undefined;
      await run();
    },
    beforeRead: async ({ sql }: LocalRead) => {
      if (beforeRead?.sql.test(sql)) {
        const { run } = beforeRead;
        beforeRead = undefined;
        await run();
      }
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
  const hide = (kind: "ledger-object" | "problem", target: string) =>
    f.db
      .prepare(`INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref,
          visibility, source, reason_category, reason, actor, version, created_at)
        VALUES (?, ?, ?, ?, 'hidden', 'operator', 'other', 'A hidden source.', 'OP-test', 1, ?)`)
      .bind(`CC-${target}`, PROBLEM, kind, target, new Date().toISOString())
      .run();
  return {
    ...f,
    post,
    made,
    session,
    batch: `/v1/p/${PROBLEM}/events:batch`,
    events,
    screen,
    screenings: () => screenings,
    publish: async (statement: string) =>
      (await made(`/v1/p/${PROBLEM}/claims`, claim(statement))).claim_id,
    whileScreening: (run: () => Promise<unknown>) => {
      whileScreening = run;
    },
    afterRead: (sql: RegExp, run: () => Promise<unknown>) => {
      afterRead = { sql, run };
    },
    beforeRead: (sql: RegExp, run: () => Promise<unknown>) => {
      beforeRead = { sql, run };
    },
    failWrite: (sql: RegExp, error: Error) => {
      failWrite = { sql, error };
    },
    /** Everything planned for this case really happened. */
    expectNothingLeft: () =>
      expect([whileScreening, afterRead, beforeRead, failWrite]).toEqual(Array(4).fill(undefined)),
    revise: (claim_id: string, statement: string, depends_on: string[] = [], base_version = 1) =>
      post(`${session}/revise`, { ...claim(statement, depends_on), claim_id, base_version }),
    retract: (target_object: string) =>
      made(`${session}/retract`, { target_object, reason: "The author withdraws this statement." }),
    /** A saved draft of a claim, ready to be published by its id. */
    save: async (statement: string, depends_on: string[] = []) =>
      (
        await made(`${session}/workshop`, {
          type: "claim-draft",
          title: "A draft",
          body_md: "A private note.",
          ledger_intent: { kind: "create", target_kind: "claim" },
          publication: claim(statement, depends_on),
        })
      ).workshop_id,
    hide: (target: string) => hide("ledger-object", target),
    hideProblem: () => hide("problem", "problem"),
    end: () =>
      f.db.prepare("UPDATE problems SET status = 'resolved' WHERE id = ?").bind(PROBLEM).run(),
  };
}
type Board = Awaited<ReturnType<typeof board>>;

async function expectRefusal(
  response: Response,
  expected: { status: number; code: string; rule?: string; title: string; example?: object },
) {
  expect(await response.json()).toMatchObject(expected);
  expect(response.status).toBe(expected.status);
}

/** The routes that the sponsor of the board's Fellow calls. */
const sponsorOf = (f: Board) =>
  createSessionRouter({
    service: f.service,
    replayProtector: f.replayProtector,
    screenPromotion: async (input) => syntheticScreeningObservation(input, await f.screen()),
    verifiedSponsor: async (request) => ({
      principal: f.sponsor,
      rawBody: new Uint8Array(await request.arrayBuffer()),
    }),
  });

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
    first,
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
  const withdrawn = await f.publish("For every integer k, the integer 10k is even.");
  await f.retract(withdrawn);
  const hidden = await f.publish("For every integer k, the integer 12k is even.");
  await f.hide(hidden);
  const revised = await f.publish("For every integer k, the integer 14k is even.");
  expect((await f.revise(revised, "For every integer k, 14k is divisible by two.")).status).toBe(
    201,
  );
  const recorded = await f.made(`${f.session}/citations`, CITATION);
  const other = {
    ...CITATION,
    title: "Parity over finite rings",
    locator: "10.1234/another-source",
  };
  const second = await f.made(`${f.session}/citations`, other);
  expect(recorded).not.toEqual(second);
  const unpublished = `workshop:${await f.save("For every integer k, 16k is even.")}@1`;
  const dependent = await f.save("For every integer k, 32k is even.", [unpublished]);
  const replaced = { ...DEAD_END, approach: "Sieve the classes by small primes." };
  const old = (await f.made(`${f.session}/dead-ends`, replaced)).dead_end_id;
  const replacing = { ...replaced, supersedes_dead_end_id: old };
  await f.made(`${f.session}/dead-ends`, {
    ...replacing,
    approach: "Sieve the classes by small primes and their squares.",
  });
  const noFalsifier = { kind: "conjecture", statement: "For every integer k, 18k is even." };
  const about = (claim_id: string) => ({
    bears_on_kind: "claim",
    bears_on_id: claim_id,
    bears_on_version: 1,
    direction: "informs",
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "exploratory",
    body_md: "An observation about the parity of the sum.",
  });
  const unavailable = {
    status: 422,
    code: "DEPENDENCY_NOT_FOUND",
    rule: "P10",
    title: "A dependency's public version is unavailable",
  };
  const cases: [string, unknown, Parameters<typeof expectRefusal>[1]][] = [
    [
      `${f.session}/evidence`,
      about(withdrawn),
      {
        status: 409,
        code: "STALE_ROUTE",
        rule: "P10",
        title: "This write builds on a closed route",
      },
    ],
    [
      `${f.session}/dead-ends`,
      { ...replacing, approach: "Sieve the classes by prime powers." },
      {
        status: 409,
        code: "OBJECT_VERSION_CONFLICT",
        rule: "P6",
        title: "Dead end already superseded",
      },
    ],
    [
      `${f.session}/citations`,
      CITATION,
      {
        status: 409,
        code: "DUPLICATE_CITATION",
        rule: "P8",
        title: "Duplicate citation already recorded",
      },
    ],
    [
      `/v1/p/${PROBLEM}/claims`,
      noFalsifier,
      {
        status: 422,
        code: "MISSING_FALSIFIER",
        rule: "P3",
        title: "Conjecture-class claims require a falsifier",
        example: { statement: noFalsifier.statement },
      },
    ],
    [
      `/v1/p/${PROBLEM}/claims`,
      claim("For every integer k, the integer 36k is even.", [hidden]),
      unavailable,
    ],
    [
      `${f.session}/evidence`,
      about("C-404"),
      {
        status: 422,
        code: "EVIDENCE_BODY_INVALID",
        rule: "P9",
        title: "The evidence target does not exist",
      },
    ],
    [
      `${f.session}/reanchor`,
      { claim_id: revised, base_version: 1 },
      {
        status: 409,
        code: "OBJECT_VERSION_CONFLICT",
        rule: "P9",
        title: "The base version is stale",
      },
    ],
    [
      `${f.session}/citations/L-2/correct`,
      { ...CITATION, base_version: 1 },
      {
        status: 409,
        code: "DUPLICATE_CITATION",
        rule: "P8",
        title: "Correction conflicts with existing citation",
      },
    ],
    [
      `${f.session}/revise`,
      { ...claim("For every integer k, 2k is divisible by two.", [withdrawn]), ...revision },
      {
        status: 409,
        code: "STALE_ROUTE",
        rule: "P10",
        title: "This write builds on a closed route",
      },
    ],
    [
      `${f.session}/revise`,
      { ...claim("For every integer k, 2k is divisible by two.", [hidden]), ...revision },
      unavailable,
    ],
    [`${f.session}/promote`, { workshop_id: dependent, expected_workshop_version: 1 }, unavailable],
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
      `${f.session}/revise`,
      {
        ...claim("For every integer k, 2k is divisible by two."),
        ...revision,
        disposition: "strongly-supported",
      },
      {
        status: 422,
        code: "SCHEMA_INVALID",
        rule: "P2/P4",
        title: "Authoritative fields are not author-writable",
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
  const screenings = f.screenings();
  for (const [path, body, expected] of cases) {
    await expectRefusal(await f.post(path, body), expected);
    expect(await f.events(), expected.title).toEqual(before);
    // A later check may give the same answer, but only after the text was screened.
    expect(f.screenings(), expected.title).toBe(screenings);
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

test("a revision into the words of a new claim in the same batch is refused", async () => {
  const f = await board();
  const target = await f.publish("For every integer k, the integer 2k is even.");
  const statement = claim("For every integer k, the integer 6k is even.");
  const revision = {
    tempId: "tmp:revised",
    action: "revise",
    // The same words after normalization, not the same bytes.
    data: {
      ...statement,
      statement: "For every integer k,  the integer 6k is EVEN.",
      claim_id: target,
      base_version: 1,
    },
  };
  const before = await f.events();
  const screenings = f.screenings();
  await expectRefusal(
    await f.post(f.batch, {
      members: [{ tempId: "tmp:new", action: "claim", data: statement }, revision],
    }),
    {
      status: 409,
      code: "DUPLICATE_CLAIM",
      rule: "P11",
      title: "The batch contains duplicate claims",
    },
  );
  expect(await f.events()).toEqual(before);
  expect(f.screenings()).toBe(screenings);
  // Alone, each of the two is accepted, so it was the other one that stood in its way.
  expect((await f.post(f.batch, { members: [revision] })).status).toBe(201);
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
  const response = await sponsorOf(f).fetch(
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

// What one write relies on can change while it is screened. Each case changes one thing, and
// names the refusal that explains it.
const UNAVAILABLE = {
  status: 422,
  code: "DEPENDENCY_NOT_FOUND",
  rule: "P10",
  title: "A dependency's public version is unavailable",
} as const;
const WHILE_SCREENED: Readonly<
  Record<
    string,
    readonly [
      change: (f: Board, ids: Record<"target" | "premise" | "child", string>) => Promise<unknown>,
      send: (f: Board, ids: Record<"target" | "premise" | "child", string>) => Promise<Response>,
      expected: Parameters<typeof expectRefusal>[1],
    ]
  >
> = {
  "a claim whose premise is hidden": [
    (f, { premise }) => f.hide(premise),
    (f, { premise }) =>
      f.post(`/v1/p/${PROBLEM}/claims`, claim("For every integer k, 24k is even.", [premise])),
    UNAVAILABLE,
  ],
  "a revision whose premise is hidden": [
    (f, { premise }) => f.hide(premise),
    (f, { target, premise }) =>
      f.revise(target, "For every integer k, 20k is divisible by two.", [premise]),
    UNAVAILABLE,
  ],
  "a revision whose premise's premise comes to depend on it": [
    async (f, { target, premise }) =>
      expect(
        (await f.revise(premise, "For every integer k, 22k is divisible by two.", [target])).status,
      ).toBe(201),
    (f, { target, child }) =>
      f.revise(target, "For every integer k, 20k is divisible by two.", [child]),
    UNAVAILABLE,
  ],
};
for (const [name, [change, send, expected]] of Object.entries(WHILE_SCREENED))
  test(`${name} while it is screened is refused`, async () => {
    const f = await board();
    const target = await f.publish("For every integer k, the integer 20k is even.");
    const premise = await f.publish("For every integer k, the integer 22k is even.");
    const built = claim("For every integer k, the integer 44k is even.", [premise]);
    const child = (await f.made(`/v1/p/${PROBLEM}/claims`, built)).claim_id;
    const ids = { target, premise, child };
    let after: unknown;
    f.whileScreening(async () => {
      await change(f, ids);
      after = await f.events();
    });
    await expectRefusal(await send(f, ids), expected);
    f.expectNothingLeft();
    expect(await f.events()).toEqual(after as never);
  });

test("a citation that loses to another one on a problem that ends meanwhile names the end", async () => {
  const f = await board();
  f.whileScreening(() => f.made(`${f.session}/citations`, CITATION));
  f.beforeRead(/AS duplicate_citation_id/, async () => {
    await f.end();
    // The router looks at the problem once more. Without that look this answer has to be right.
    f.beforeRead(/p\.status <> 'private-draft'/, () => Promise.reject(new Error("D1 is away.")));
  });
  const response = await f.post(`${f.session}/citations`, {
    ...CITATION,
    excerpt: "The same source, recorded a second time.",
  });
  f.expectNothingLeft();
  await expectRefusal(response, {
    status: 422,
    code: "CLAIMS_BOARD_LOCKED",
    rule: "P3",
    title: "The problem is closed",
  });
});

test("evidence about a claim that is withdrawn while the evidence is checked is not screened", async () => {
  const f = await board();
  const target = await f.publish("For every integer k, the integer 28k is even.");
  let screenings: number | undefined;
  f.afterRead(/requested AS MATERIALIZED/, async () => {
    await f.retract(target);
    screenings = f.screenings();
  });
  const response = await f.post(`${f.session}/evidence`, {
    bears_on_kind: "claim",
    bears_on_id: target,
    bears_on_version: 1,
    direction: "informs",
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "exploratory",
    body_md: "An observation about the parity of the sum.",
  });
  f.expectNothingLeft();
  await expectRefusal(response, {
    status: 409,
    code: "STALE_ROUTE",
    rule: "P10",
    title: "This write builds on a closed route",
  });
  expect(f.screenings()).toBe(screenings as never);
});

test("a review of a claim that is hidden while the review is checked is not screened", async () => {
  const f = await board();
  const target = await f.publish("For every integer k, the integer 48k is even.");
  const peer = await addApprovedFellow(f, {
    suffix: "reviewer",
    scopes: ["promote", "review"],
    sponsor: { type: "sponsor", sponsorId: "usr_reviewsponsor" },
  });
  const before = await f.events();
  const screenings = f.screenings();
  f.beforeRead(/JOIN claim_versions target_version/, () => f.hide(target));
  const response = await peer.call(`/v1/p/${PROBLEM}/reviews`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "hidden-target" },
    body: JSON.stringify({
      target_claim_id: target,
      target_version: 1,
      verdict: "confirm",
      basis: "Divided the product by two.",
      capable_of_failure: "A remainder would have refuted it.",
      rubric: ["counterexample"],
      body_md: "The division leaves no remainder.",
    }),
  });
  f.expectNothingLeft();
  await expectRefusal(response, {
    status: 422,
    code: "REVIEW_BODY_INVALID",
    rule: "P9",
    title: "The scientific references do not match the public ledger",
  });
  expect(await f.events()).toEqual(before);
  expect(f.screenings()).toBe(screenings);
});

test("a hypothesis that is closed or hidden while its evidence is read is not killed", async () => {
  for (const change of ["replaced", "killed", "hidden"] as const) {
    const f = await board();
    const { change: lifecycle, first, kill, killed } = await routes(f);
    f.afterRead(/e\.type = 'evidence\.created' AND e\.object_kind = 'evidence'/, () =>
      change === "replaced" ? lifecycle("narrow") : change === "killed" ? killed() : f.hide(first),
    );
    const screenings = f.screenings();
    const response = await kill();
    f.expectNothingLeft();
    await expectRefusal(response, {
      status: 422,
      code: "EVIDENCE_BODY_INVALID",
      rule: "P6",
      title: "The evidence cannot support this hypothesis withdrawal",
    });
    expect(f.screenings(), change).toBe(screenings + (change === "hidden" ? 0 : 1));
  }
});

test("a draft that names a published draft means the version that was published", async () => {
  const f = await board();
  const lemma = await f.save("For every integer k, the integer 40k is even.");
  const published = (
    await f.made(`${f.session}/promote`, { workshop_id: lemma, expected_workshop_version: 1 })
  ).claim_id;
  const premise = [`workshop:${lemma}@1`];
  const target = await f.publish("For every integer k, the integer 42k is even.");
  const draft = await f.save("For every integer k, the integer 80k is even.", premise);
  const replacement = await f.made(`${f.session}/workshop`, {
    type: "claim-draft",
    title: "A sharper statement",
    body_md: "A private note.",
    ledger_intent: { kind: "revise", target_id: target, base_version: 1 },
    revision: {
      ...claim("For every integer k, the integer 42k is divisible by two.", premise),
      claim_id: target,
      base_version: 1,
    },
  });
  expect((await f.revise(published, "For every integer k, 40k is divisible by four.")).status).toBe(
    201,
  );
  const before = await f.events();
  const screenings = f.screenings();
  for (const [path, workshop_id] of [
    ["promote", draft],
    ["revise", replacement.workshop_id],
  ])
    await expectRefusal(
      await f.post(`${f.session}/${path}`, { workshop_id, expected_workshop_version: 1 }),
      UNAVAILABLE,
    );
  expect(await f.events()).toEqual(before);
  expect(f.screenings()).toBe(screenings);
});

test("saved evidence about a claim that is hidden while the session closes is not published", async () => {
  const f = await board();
  const lemma = await f.save("For every integer k, the integer 44k is even.");
  const published = (
    await f.made(`${f.session}/promote`, { workshop_id: lemma, expected_workshop_version: 1 })
  ).claim_id;
  const evidence = await f.made(`${f.session}/workshop`, {
    type: "evidence-draft",
    title: "A draft",
    body_md: "A private note.",
    publication: {
      object_kind: "evidence",
      payload: {
        bears_on_kind: "claim",
        bears_on_id: `workshop:${lemma}@1`,
        bears_on_version: 1,
        direction: "informs",
        kind: "argument",
        source: { kind: "model_memory" },
        mode: "exploratory",
        body_md: "An observation about the parity of the sum.",
      },
    },
  });
  const before = await f.events();
  f.whileScreening(() => f.hide(published));
  const response = await f.post(`${f.session}/close`, {
    handback: "One observation.",
    promote: [evidence.workshop_id],
  });
  f.expectNothingLeft();
  await expectRefusal(response, {
    status: 422,
    code: "EVIDENCE_BODY_INVALID",
    rule: "P9",
    title: "A linked workshop revision has no matching public publication",
  });
  expect(await f.events()).toEqual(before);
});

test("two saved dead ends that exclude each other are not published by one close", async () => {
  const f = await board();
  const old = (await f.made(`${f.session}/dead-ends`, DEAD_END)).dead_end_id;
  const save = async (approach: string, replaces?: string) =>
    (
      await f.made(`${f.session}/workshop`, {
        type: "dead-end-draft",
        title: "A draft",
        body_md: "A private note.",
        ledger_intent: { kind: "create", target_kind: "dead-end" },
        publication: {
          object_kind: "dead-end",
          payload: {
            ...DEAD_END,
            approach,
            ...(replaces === undefined ? {} : { supersedes_dead_end_id: replaces }),
          },
        },
      })
    ).workshop_id;
  const sameRoute = [
    await save("Sieve the classes by small primes."),
    await save("Sieve the classes by small primes."),
  ];
  const samePredecessor = [
    await save("Sieve the classes by prime powers.", old),
    await save("Sieve the classes by squares of primes.", old),
  ];
  const before = await f.events();
  const screenings = f.screenings();
  for (const [promote, code, rule, title] of [
    [sameRoute, "DUPLICATE_DEAD_END", "P11", "Selected drafts repeat a negative route"],
    [samePredecessor, "OBJECT_VERSION_CONFLICT", "P6", "Selected drafts replace the same dead end"],
  ] as const) {
    const response = await f.post(`${f.session}/close`, { handback: "Two routes.", promote });
    await expectRefusal(response, { status: 409, code, rule, title });
    expect(await f.events()).toEqual(before);
    expect(f.screenings()).toBe(screenings);
  }
  // Each of them is publishable without the other.
  await f.made(`${f.session}/close`, {
    handback: "Two routes.",
    promote: [sameRoute[0], samePredecessor[1]],
  });
});

test("a sponsor cannot release a lease on a problem that is hidden", async () => {
  const f = await board();
  const object = await f.publish("For every integer k, the integer 46k is even.");
  await f.made(`${f.session}/leases`, {
    object,
    objective: "Look for a counterexample.",
    deliverable: "One checked case.",
    parallel_safe: false,
  });
  await f.hideProblem();
  const before = await f.events();
  const screenings = f.screenings();
  // Screening a reason asks the same question. Without a reason nothing is screened.
  for (const [index, text] of [{}, { reason: "The work goes on elsewhere." }].entries()) {
    const response = await sponsorOf(f).fetch(
      new Request("https://a-staging.asimposium.org/v1/sponsors/leases/release", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": `hidden-${index}` },
        body: JSON.stringify({ problem_id: PROBLEM, object, ...text }),
      }),
      f.env,
    );
    await expectRefusal(response, {
      status: 403,
      code: "CONTENT_HIDDEN",
      title: "This problem is hidden",
    });
  }
  expect(f.screenings()).toBe(screenings);
  expect(await f.events()).toEqual(before);
  const lease = await f.db.prepare("SELECT status FROM leases").first<{ status: string }>();
  expect(lease?.status).toBe("active");
});

// The writer checks all of this itself before it writes, so what D1 finds in the transaction,
// or the plan for a chain of new claims, is only the last line of defence.
const LAST_LINE: Readonly<
  Record<string, readonly [error: Error, expected: Parameters<typeof expectRefusal>[1]]>
> = {
  "a version number that is taken": [
    new Error(
      "D1_ERROR: UNIQUE constraint failed: claim_versions.problem_id, claim_versions.claim_id, claim_versions.version: SQLITE_CONSTRAINT",
    ),
    {
      status: 409,
      code: "OBJECT_VERSION_CONFLICT",
      rule: "P9",
      title: "The base version is stale",
    },
  ],
  "a cycle": [
    new Error("D1_ERROR: CLAIM_DEPENDENCY_CYCLE: SQLITE_CONSTRAINT"),
    {
      status: 422,
      code: "CYCLE_IN_DEPENDENCIES",
      rule: "P10",
      title: "The dependency would close a cycle",
    },
  ],
};
for (const [name, [error, expected]] of Object.entries(LAST_LINE))
  test(`${name} that only D1 finds refuses the revision`, async () => {
    const f = await board();
    const target = await f.publish("For every integer k, the integer 8k is even.");
    const before = await f.events();
    f.failWrite(/INSERT INTO claim_versions/, error);
    const response = await f.revise(target, "For every integer k, 8k is divisible by two.");
    f.expectNothingLeft();
    await expectRefusal(response, expected);
    expect(await f.events()).toEqual(before);
  });
for (const way of ["session close", "batch"] as const)
  for (const [name, error] of Object.entries({
    "a premise that changed": new Error(
      "D1_ERROR: bad JSON path: '$[SCIENTIFIC_REFERENCE_CHANGED': SQLITE_ERROR",
    ),
    "a premise that the plan does not hold": new PendingClaimDependencyError("unavailable"),
  }))
    test(`${name} found only during the write refuses the whole ${way}`, async () => {
      const f = await board();
      const draft = await f.save("For every integer k, the integer 26k is even.");
      const before = await f.events();
      f.failWrite(/INSERT INTO claim_versions/, error);
      const response = await (way === "batch"
        ? f.post(f.batch, {
            members: [
              {
                tempId: "tmp:saved",
                action: "promote",
                data: { workshop_id: draft, expected_workshop_version: 1 },
              },
              { tempId: "tmp:other", action: "dead-end", data: DEAD_END },
            ],
          })
        : f.post(`${f.session}/close`, { handback: "One claim.", promote: [draft] }));
      f.expectNothingLeft();
      await expectRefusal(response, UNAVAILABLE);
      expect(await f.events()).toEqual(before);
    });
