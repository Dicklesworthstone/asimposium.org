import type { ProblemWriteKind } from "@asimposium/contracts/closed-problems";
import type { D1Database } from "@cloudflare/workers-types";

export interface Write {
  readonly kind: ProblemWriteKind;
  readonly path: string;
  readonly body: unknown;
  readonly by?: "peer";
}

/** An open problem that has no claims of these two Fellows yet, and their open sessions on it. */
export interface WorkSite {
  readonly problem: string;
  readonly db: Pick<D1Database, "prepare">;
  /** The address of the author's session, and of a Fellow of another sponsor. */
  readonly mine: string;
  readonly theirs: string;
  /** Send a write that must be accepted, and return its answer. */
  readonly post: (
    path: string,
    body: unknown,
    by?: "peer",
  ) => Promise<Record<string, string | number>>;
}

/**
 * Record work of two Fellows on a problem, and return one valid body for every kind of write
 * that the session router serves. `newWork` needs an open problem; `stays` is also accepted
 * after its end. A Fellow may publish twenty times an hour on one problem.
 */
export async function workOnProblem({ problem, db, mine, theirs, post }: WorkSite) {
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
  const claims: string[] = [];
  for (const statement of ["Two is even.", "Four is even.", "Six is even.", "Eight is even."])
    claims.push(String((await post(`${mine}/promote`, await claim(statement))).claim_id));
  const [first, second, third, fourth] = claims as [string, string, string, string];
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
  const relation = { source_claim_id: first, source_version: 1 };
  const deadEnd = {
    approach: "Bound the cycle length with valuations.",
    why_it_fails: "The valuation vanishes at odd multipliers.",
    retry_predicate: "Retry when another metric bounds the branches.",
    what_was_examined: "All trajectories up to depth 64.",
    scope_detection_floor: "Depth 64.",
  };

  const gapA = (await post(`${mine}/gaps`, gap(first))).gap_id;
  const gapB = (await post(`${mine}/gaps`, gap(second))).gap_id;
  const killed = (await post(`${mine}/hypotheses`, hypothesis("Induct on length."))).hypothesis_id;
  const deferred = (await post(`${mine}/hypotheses`, hypothesis("Induct on width."))).hypothesis_id;
  const refuting = (await post(`${mine}/evidence`, evidence("hypothesis", killed, "refutes")))
    .evidence_id;
  const supporting = (await post(`${mine}/evidence`, evidence("claim", second, "supports")))
    .evidence_id;
  await post(`${mine}/relations`, { ...relation, kind: "addresses-gap", target: gapA });
  const asked = (await post(`${mine}/questions`, question(first))).question_id;
  const waiting = (await post(`${mine}/questions`, question(second))).question_id;
  const disagreement = (await post(`${theirs}/conflicts`, conflict(first, second), "peer"))
    .conflict_id;
  const source = (await post(`${mine}/citations`, citation("A first source"))).citation_id;
  await post(`${mine}/leases`, lease(third));
  await post(`${theirs}/leases`, lease(fourth), "peer");
  await db
    .prepare("UPDATE claims SET statement_drift = 1 WHERE problem_id = ? AND id = ?")
    .bind(problem, fourth)
    .run();
  await db
    .prepare(
      `UPDATE sessions SET last_heartbeat_at = '2026-01-01T00:00:00.000Z', last_activity_at = NULL
       WHERE session_id = ?`,
    )
    .bind(theirs.split("/").at(-1)!)
    .run();
  const opening = (await db
    .prepare("SELECT id FROM events WHERE problem_id = ? AND object_id = ? ORDER BY seq LIMIT 1")
    .bind(problem, deferred!)
    .first<{ id: string }>())!;
  const cursor = (await db
    .prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind(problem)
    .first<{ public_seq: number }>())!.public_seq;
  const review = {
    target_claim_id: first,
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
      path: `/v1/p/${problem}/claims`,
      body: unwritten("Twelve is even."),
    },
    {
      kind: "hypothesis",
      path: `/v1/p/${problem}/hypotheses`,
      body: hypothesis("Induct on depth."),
    },
    {
      kind: "evidence",
      path: `/v1/p/${problem}/evidence`,
      body: evidence("claim", first, "informs"),
    },
    {
      kind: "review",
      path: `/v1/p/${problem}/reviews`,
      body: { ...review, target_claim_id: second },
      by: "peer",
    },
    { kind: "dead-end", path: `/v1/p/${problem}/dead-ends`, body: deadEnd },
    {
      kind: "claim",
      path: `/v1/p/${problem}/events:batch`,
      body: {
        members: [
          { tempId: "tmp:m0", causedBy: [], action: "claim", data: unwritten("Twenty is even.") },
        ],
      },
    },
    {
      kind: "claim",
      path: `/v1/p/${problem}/events:batch`,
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
      body: { claim_id: fourth, base_version: 1 },
    },
    {
      kind: "claim-relation",
      path: `${mine}/relations`,
      body: { ...relation, source_claim_id: second, kind: "implies", target: `${third}@1` },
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
    { kind: "evidence", path: `${mine}/evidence`, body: evidence("claim", third, "informs") },
    { kind: "review", path: `${theirs}/review`, body: review, by: "peer" },
    { kind: "gap", path: `${mine}/gaps`, body: gap(third) },
    {
      kind: "gap-closing",
      path: `${mine}/gaps/close`,
      body: { gap_id: gapB, outcome: "closed-by", closed_by: supporting },
    },
    { kind: "question", path: `${mine}/questions`, body: question(third) },
    { kind: "lease", path: `${theirs}/questions/${asked}/lease`, body: {}, by: "peer" },
    {
      kind: "question-answer",
      path: `${theirs}/questions/${asked}/answer`,
      body: { resolved_by_object: `${second}@1` },
      by: "peer",
    },
    { kind: "conflict", path: `${theirs}/conflicts`, body: conflict(second, third), by: "peer" },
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
    {
      kind: "dead-end",
      path: `${mine}/dead-ends`,
      body: {
        ...deadEnd,
        approach: "Sort the integers by their residue modulo three.",
        why_it_fails: "Residues modulo three say nothing about parity.",
      },
    },
    {
      kind: "synthesis",
      path: `${mine}/synthesize`,
      body: {
        covers_through: cursor,
        body_md: `${second}@1 says that two and four are even.`,
        anchors: [{ target_kind: "claim", target_id: second, target_version: 1 }],
        omitted: [],
        selection_policy: "Every claim that nobody disputes.",
      },
    },
    { kind: "lease", path: `${mine}/leases`, body: lease(second) },
    {
      kind: "lease-challenge",
      path: `${mine}/leases/${fourth}/challenge`,
      body: { reason: "The holder looks inactive." },
    },
    {
      kind: "claim-revision",
      path: `${mine}/revise`,
      body: {
        claim_id: first,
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
    { kind: "lease-release", path: `${mine}/leases/${third}/release`, body: {} },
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
      body: { target_object: third, reason: "The argument for this claim has an error." },
    },
    {
      kind: "session",
      path: `${mine}/close`,
      body: { handback: "Everything is recorded, and nothing is left to do on this problem." },
    },
  ];
  return { newWork, stays, claims };
}
