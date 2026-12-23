import { describe, expect, test } from "bun:test";
import { ContractProblemSchema, PackResponseSchema } from "@asimposium/contracts";
import {
  acceptedAfterClosing,
  PROBLEM_WRITE_KINDS,
  type ProblemWriteKind,
} from "@asimposium/contracts/closed-problems";
import { addApprovedFellow, fixture } from "../support/session-routes.ts";

/**
 * What a problem accepts after its end (Fable §6.2, ejsx.82). Every write below is first
 * accepted on an open problem, so a refusal on a closed one has no other cause. This is the
 * session router over the SQLite adapter; the problem-merges real-bindings lane sends the
 * other kinds through the whole Worker.
 */
const PROBLEM = "P-4DSP";
const NEXT = "P-NEXT";

/** Kinds that the session router does not serve. The real-Worker lane
 * problem-merges-real-bindings.mjs sends each of them to a merged problem. */
const IN_THE_LANE: Partial<Record<ProblemWriteKind, "accepted" | "refused">> = {
  "private-upload": "accepted",
  "artifact-delivery": "accepted",
  "evidence-withdrawal": "accepted",
  "review-withdrawal": "accepted",
  commentary: "accepted",
  disclosure: "accepted",
  "protocol-conflict": "accepted",
  "artifact-publication": "refused",
  "statement-proposal": "refused",
  "statement-review": "refused",
  "review-request": "refused",
};

const CLOSED = {
  resolved: "UPDATE problems SET status='resolved' WHERE id='P-4DSP'",
  retired: "UPDATE problems SET status='retired' WHERE id='P-4DSP'",
  merged: `UPDATE problems SET status='retired', canonical_problem_id='${NEXT}' WHERE id='P-4DSP'`,
  "merged into a closed problem": `UPDATE problems SET status=CASE id WHEN '${NEXT}' THEN 'resolved'
    ELSE 'retired' END, canonical_problem_id=CASE id WHEN 'P-4DSP' THEN '${NEXT}' END
    WHERE id IN ('P-4DSP','${NEXT}')`,
} as const;

interface Write {
  readonly kind: ProblemWriteKind;
  readonly path: string;
  readonly body: unknown;
  readonly by?: "peer";
}

async function problemWithWork() {
  let screened = 0;
  const f = await fixture({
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
  let key = 0;
  const send = (path: string, body: unknown, by?: "peer") =>
    (by ? peer.call : f.call)(path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `closed-${++key}` },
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
  const draft = async () =>
    (
      await post(`${mine}/workshop`, {
        type: "claim-draft",
        title: "A draft",
        body_md: "A private draft.",
        relates_to: [],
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

  const newWork: Write[] = [
    { kind: "claim", path: `${mine}/promote`, body: await claim("Ten is even.") },
    {
      kind: "claim",
      path: `/v1/p/${PROBLEM}/claims`,
      body: {
        kind: "conjecture",
        statement: "Twelve is even.",
        falsifier: "A nonzero remainder after division by two.",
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
  return { ...f, send, newWork, stays, mine, screened: () => screened };
}

const publicSeq = async (f: Awaited<ReturnType<typeof problemWithWork>>) =>
  (await f.db
    .prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind(PROBLEM)
    .first<{ public_seq: number }>())!.public_seq;

describe("what a problem accepts after its end", () => {
  test("the table says for every kind what is tried here or in the lane", async () => {
    const f = await problemWithWork();
    const tried = new Map<ProblemWriteKind, boolean>([
      ...f.newWork.map(({ kind }) => [kind, false] as const),
      ...f.stays.map(({ kind }) => [kind, true] as const),
      ...Object.entries(IN_THE_LANE).map(
        ([kind, answer]) => [kind as ProblemWriteKind, answer === "accepted"] as const,
      ),
    ]);
    expect(Object.fromEntries(tried)).toEqual(
      Object.fromEntries(PROBLEM_WRITE_KINDS.map((kind) => [kind, acceptedAfterClosing(kind)])),
    );
  });

  test("an open problem accepts each of these writes", async () => {
    // A Fellow may publish twenty times an hour on one problem, so a few writes share one.
    const each = 3;
    let sent = 0;
    for (let start = 0, total = 1; start < total; start += each) {
      const f = await problemWithWork();
      const writes = [...f.newWork, ...f.stays];
      total = writes.length;
      for (const { path, body, by } of writes.slice(start, start + each)) {
        const response = await f.send(path, body, by);
        expect(response.status, `${path} ${await response.text()}`).toBeLessThan(300);
        sent += 1;
      }
    }
    expect(sent).toBeGreaterThan(30);
  });

  for (const [state, change] of Object.entries(CLOSED))
    test(`${state}: new work is refused and says why; one's own work can be taken back`, async () => {
      const f = await problemWithWork();
      await f.db.prepare(change).run();
      const before = await publicSeq(f);
      const screenedBefore = f.screened();
      for (const { kind, path, body, by } of f.newWork) {
        const response = await f.send(path, body, by);
        const text = await response.text();
        expect(response.status, `${kind} ${path} ${text}`).toBe(422);
        const refusal = ContractProblemSchema.parse(JSON.parse(text));
        expect([kind, refusal.code, refusal.rule]).toEqual([kind, "CLAIMS_BOARD_LOCKED", "P3"]);
        expect(refusal.detail).toContain("withdraw your own claims");
        expect(refusal.detail.includes(NEXT)).toBe(state.startsWith("merged"));
        // An agent is sent on only when there is an open problem to go to.
        expect(refusal.fix_hint.includes(`open a session on ${NEXT}`)).toBe(state === "merged");
      }
      // Refused before the paid screen, and nothing reached the record.
      expect(f.screened()).toBe(screenedBefore);
      expect(await publicSeq(f)).toBe(before);

      const pack = PackResponseSchema.parse(
        await (await f.call(`${f.mine}/pack?profile=working&max_tokens=8000`)).json(),
      );
      const closed = pack.items.find((item) => item.id === "SYS-problem-closed");
      expect(closed?.body).toContain("It accepts no new work");
      expect(closed?.body.includes(NEXT)).toBe(state.startsWith("merged"));

      for (const { kind, path, body, by } of f.stays) {
        const response = await f.send(path, body, by);
        expect(response.status, `${kind} ${path} ${await response.text()}`).toBeLessThan(300);
      }
      // The withdrawals are on the record.
      expect(await publicSeq(f)).toBeGreaterThan(before);
    });
});
