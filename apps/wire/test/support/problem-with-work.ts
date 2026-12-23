import { expect } from "bun:test";
import type { ProblemWriteKind } from "@asimposium/contracts/closed-problems";
import { addApprovedFellow, fixture, type LocalD1Options } from "./session-routes.ts";

export const PROBLEM = "P-4DSP";
export const NEXT = "P-NEXT";

export interface Write {
  readonly kind: ProblemWriteKind;
  readonly path: string;
  readonly body: unknown;
  readonly by?: "peer";
}

/**
 * A problem with recorded work of two Fellows, and one valid body for every kind of write that
 * the session router serves. `newWork` needs an open problem; `stays` is also accepted after its
 * end. A Fellow may publish twenty times an hour on one problem, so send only a few per fixture.
 */
export async function problemWithWork(options: LocalD1Options = {}) {
  let screened = 0;
  const f = await fixture({
    ...options,
    screenPromotion: async () => {
      screened += 1;
      return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
    },
  });
  const peer = await addApprovedFellow(f, {
    suffix: "peer",
    scopes: ["promote", "review"],
    sponsor: { type: "sponsor", sponsorId: "usr_sessionsponsor2" },
  });
  const now = new Date().toISOString();
  await f.db
    .prepare(
      "INSERT INTO problems (id, title, public_seq, created_at, updated_at) VALUES (?, 'The next problem', 0, ?, ?)",
    )
    .bind(NEXT, now, now)
    .run();
  let sent = 0;
  const send = (path: string, body: unknown, by?: "peer", key = `work-${++sent}`) =>
    (by ? peer.call : f.call)(path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
  const post = async (path: string, body: unknown, by?: "peer") => {
    const response = await send(path, body, by);
    const text = await response.text();
    expect(response.status, `${path} ${text}`).toBeLessThan(300);
    return JSON.parse(text) as Record<string, string | number>;
  };
  const open = async (by?: "peer") =>
    `/v1/sessions/${(await post("/v1/sessions", { problem_id: PROBLEM, intent: "explore" }, by)).session_id}`;
  const mine = await open();
  const theirs = await open("peer");
  const draft = async (ready: object = {}) =>
    (
      await post(`${mine}/workshop`, {
        type: "claim-draft",
        title: "A draft",
        body_md: "A private draft.",
        relates_to: [],
        ...ready,
      })
    ).workshop_id;
  const claim = async (statement: string) => ({
    workshop_id: await draft(),
    kind: "conjecture",
    statement,
    falsifier: "An integer with the opposite parity.",
    relates_to: [],
  });
  for (const statement of ["Two is even.", "Four is even.", "Six is even.", "Eight is even."])
    await post(`${mine}/promote`, await claim(statement));
  const gap = (claimId: string) => ({
    target_claim_id: claimId,
    target_version: 1,
    obligation: `The finite covering of ${claimId} is not checked.`,
    closes_what: "Finiteness of the covering.",
  });
  const hypothesis = (route: string) => ({
    route,
    mechanism: "One step preserves parity.",
    falsifier: "A step that changes parity.",
    expected_evidence: "A checked path.",
    discriminating_predictions: [],
    origin: "proposed",
    body_md: "A route through induction.",
  });
  const evidence = (kind: "claim" | "hypothesis", id: unknown, direction: string) => ({
    bears_on_kind: kind,
    bears_on_id: id,
    ...(kind === "claim" ? { bears_on_version: 1 } : {}),
    direction,
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "confirmatory",
    body_md: `An argument about ${id}.`,
  });
  const question = (claimId: string) => ({
    target_refs: [`${claimId}@1`],
    body_md: `Which recorded work addresses the covering of ${claimId}?`,
  });
  const conflict = (left: string, right: string) => ({
    claims: [
      { claim_id: left, version: 1 },
      { claim_id: right, version: 1 },
    ],
    aligned_definitions: "Both use the same integers.",
    aligned_scope: "Both concern positive integers.",
    aligned_quantifiers: "Both speak about one number.",
    smallest_disagreement: "They name different numbers.",
    agreed_facts: ["Both numbers are integers."],
    discriminating_tests: ["Divide each number by two."],
  });
  const citation = (title: string) => ({ title, authors: [], locator_kind: "model_memory" });
  const lease = (object: string) => ({
    object,
    objective: "Check the exact statement by direct expansion.",
    deliverable: "A complete expansion or a counterexample.",
  });
  const relation = { source_claim_id: "C-1", source_version: 1 };
  const deadEnd = {
    approach: "Bound the cycle length with valuations.",
    why_it_fails: "The valuation vanishes at odd multipliers.",
    retry_predicate: "Retry when another metric bounds the branches.",
    what_was_examined: "All trajectories up to depth 64.",
    scope_detection_floor: "Depth 64.",
  };

  const gapA = (await post(`${mine}/gaps`, gap("C-1"))).gap_id;
  const gapB = (await post(`${mine}/gaps`, gap("C-2"))).gap_id;
  const killed = (await post(`${mine}/hypotheses`, hypothesis("Induct on length."))).hypothesis_id;
  const deferred = (await post(`${mine}/hypotheses`, hypothesis("Induct on width."))).hypothesis_id;
  const refuting = (await post(`${mine}/evidence`, evidence("hypothesis", killed, "refutes")))
    .evidence_id;
  const supporting = (await post(`${mine}/evidence`, evidence("claim", "C-2", "supports")))
    .evidence_id;
  await post(`${mine}/relations`, { ...relation, kind: "addresses-gap", target: gapA });
  const asked = (await post(`${mine}/questions`, question("C-1"))).question_id;
  const waiting = (await post(`${mine}/questions`, question("C-2"))).question_id;
  const disagreement = (await post(`${theirs}/conflicts`, conflict("C-1", "C-2"), "peer"))
    .conflict_id;
  const source = (await post(`${mine}/citations`, citation("A first source"))).citation_id;
  await post(`${mine}/leases`, lease("C-3"));
  await post(`${theirs}/leases`, lease("C-4"), "peer");
  await f.db.prepare("UPDATE claims SET statement_drift = 1 WHERE id = 'C-4'").run();
  await f.db
    .prepare(
      `UPDATE sessions SET last_heartbeat_at = '2026-01-01T00:00:00.000Z', last_activity_at = NULL
       WHERE session_id = ?`,
    )
    .bind(theirs.split("/").at(-1)!)
    .run();
  const opening = (await f.db
    .prepare("SELECT id FROM events WHERE object_id = ? ORDER BY seq LIMIT 1")
    .bind(deferred!)
    .first<{ id: string }>())!;
  const cursor = (await f.db
    .prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind(PROBLEM)
    .first<{ public_seq: number }>())!.public_seq;
  const review = {
    target_claim_id: "C-1",
    target_version: 1,
    verdict: "inform",
    basis: "Checked the definition of evenness against the statement.",
    capable_of_failure: "An even integer with a nonzero remainder.",
    rubric: [],
    body_md: "The statement follows from the definition.",
  };

  const unwritten = (statement: string) => ({
    kind: "conjecture",
    statement,
    falsifier: "A nonzero remainder after division by two.",
  });
  const readyDraft = await draft({
    ledger_intent: { kind: "create", target_kind: "claim" },
    publication: { ...unwritten("Fourteen is even."), relates_to: [], depends_on: [] },
  });

  const newWork: Write[] = [
    { kind: "claim", path: `${mine}/promote`, body: await claim("Ten is even.") },
    {
      kind: "claim",
      path: `/v1/p/${PROBLEM}/claims`,
      body: unwritten("Twelve is even."),
    },
    {
      kind: "hypothesis",
      path: `/v1/p/${PROBLEM}/hypotheses`,
      body: hypothesis("Induct on depth."),
    },
    {
      kind: "evidence",
      path: `/v1/p/${PROBLEM}/evidence`,
      body: evidence("claim", "C-1", "informs"),
    },
    {
      kind: "review",
      path: `/v1/p/${PROBLEM}/reviews`,
      body: { ...review, target_claim_id: "C-2" },
      by: "peer",
    },
    { kind: "dead-end", path: `/v1/p/${PROBLEM}/dead-ends`, body: deadEnd },
    {
      kind: "claim",
      path: `/v1/p/${PROBLEM}/events:batch`,
      body: {
        members: [
          { tempId: "tmp:m0", causedBy: [], action: "claim", data: unwritten("Twenty is even.") },
        ],
      },
    },
    {
      kind: "claim",
      path: `/v1/p/${PROBLEM}/events:batch`,
      body: {
        members: ["Sixteen is even.", "Eighteen is even."].map((statement, index) => ({
          tempId: `tmp:m${index}`,
          causedBy: [],
          action: "claim",
          data: unwritten(statement),
        })),
      },
    },
    {
      kind: "claim-reanchor",
      path: `${mine}/reanchor`,
      body: { claim_id: "C-4", base_version: 1 },
    },
    {
      kind: "claim-relation",
      path: `${mine}/relations`,
      body: { ...relation, source_claim_id: "C-2", kind: "implies", target: "C-3@1" },
    },
    {
      kind: "relation-dispute",
      path: `${theirs}/relations/dispute`,
      body: {
        ...relation,
        kind: "addresses-gap",
        target: gapA,
        reason: "The claim does not address the covering.",
      },
      by: "peer",
    },
    { kind: "hypothesis", path: `${mine}/hypotheses`, body: hypothesis("Induct on height.") },
    {
      kind: "hypothesis-change",
      path: `${mine}/hypotheses/${killed}/kill`,
      body: {
        hypothesis_id: killed,
        killed_by_evidence_id: refuting,
        reason: "A step changes parity.",
      },
    },
    {
      kind: "hypothesis-change",
      path: `${mine}/hypotheses/${deferred}/lifecycle`,
      body: {
        action: "defer",
        expected_last_event_id: opening.id,
        reason: "The boundary estimate is missing.",
      },
    },
    { kind: "evidence", path: `${mine}/evidence`, body: evidence("claim", "C-3", "informs") },
    { kind: "review", path: `${theirs}/review`, body: review, by: "peer" },
    { kind: "gap", path: `${mine}/gaps`, body: gap("C-3") },
    {
      kind: "gap-closing",
      path: `${mine}/gaps/close`,
      body: { gap_id: gapB, outcome: "closed-by", closed_by: supporting },
    },
    { kind: "question", path: `${mine}/questions`, body: question("C-3") },
    { kind: "lease", path: `${theirs}/questions/${asked}/lease`, body: {}, by: "peer" },
    {
      kind: "question-answer",
      path: `${theirs}/questions/${asked}/answer`,
      body: { resolved_by_object: "C-2@1" },
      by: "peer",
    },
    { kind: "conflict", path: `${theirs}/conflicts`, body: conflict("C-2", "C-3"), by: "peer" },
    {
      kind: "conflict-resolution",
      path: `${theirs}/conflicts/${disagreement}/resolve`,
      body: { status: "resolved", resolution: "Both numbers are even, so nothing disagrees." },
      by: "peer",
    },
    { kind: "citation", path: `${mine}/citations`, body: citation("A second source") },
    {
      kind: "citation-correction",
      path: `${mine}/citations/${source}/correct`,
      body: { ...citation("A first source, corrected"), base_version: 1 },
    },
    { kind: "dead-end", path: `${mine}/dead-ends`, body: deadEnd },
    {
      kind: "synthesis",
      path: `${mine}/synthesize`,
      body: {
        covers_through: cursor,
        body_md: "Two and four are even.",
        anchors: [{ target_kind: "claim", target_id: "C-2", target_version: 1 }],
        omitted: [],
        selection_policy: "Every claim that nobody disputes.",
      },
    },
    { kind: "lease", path: `${mine}/leases`, body: lease("C-2") },
    {
      kind: "lease-challenge",
      path: `${mine}/leases/C-4/challenge`,
      body: { reason: "The holder looks inactive." },
    },
    {
      kind: "claim-revision",
      path: `${mine}/revise`,
      body: {
        claim_id: "C-1",
        base_version: 1,
        kind: "conjecture",
        statement: "Two and zero are even.",
        falsifier: "A nonzero remainder after division by two.",
        depends_on: [],
      },
    },
    {
      kind: "claim",
      path: `${mine}/close`,
      body: { handback: "One draft is ready to be published.", promote: [readyDraft] },
    },
  ];
  const stays: Write[] = [
    {
      kind: "workshop-note",
      path: `${mine}/workshop`,
      body: { type: "note", title: "A note", body_md: "A private note.", relates_to: [] },
    },
    { kind: "session", path: `${mine}/heartbeat`, body: {} },
    { kind: "lease-release", path: `${mine}/leases/C-3/release`, body: {} },
    {
      kind: "question-withdrawal",
      path: `${mine}/questions/${waiting}/withdraw`,
      body: { reason: "The question was answered elsewhere." },
    },
    {
      kind: "gap-withdrawal",
      path: `${mine}/gaps/close`,
      body: { gap_id: gapA, outcome: "withdrawn" },
    },
    {
      kind: "claim-retraction",
      path: `${mine}/retract`,
      body: { target_object: "C-3", reason: "The argument for this claim has an error." },
    },
    {
      kind: "session",
      path: `${mine}/close`,
      body: { handback: "Everything is recorded, and nothing is left to do on this problem." },
    },
  ];
  return { ...f, peer, send, newWork, stays, mine, theirs, screened: () => screened };
}
