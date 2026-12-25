import { describe, expect, test } from "bun:test";
import {
  ContractProblemSchema,
  PromoteResponseSchema,
  RetractResponseSchema,
  ReviseResponseSchema,
  SessionOpenResponseSchema,
  WorkshopPushResponseSchema,
} from "@asimposium/contracts";
import { redactEventContent } from "../../src/krater/krater.ts";
import { readScientificDispositions } from "../../src/ledger/scientific-disposition.ts";
import { addApprovedFellow, fixture } from "../support/session-routes.ts";

// Mounted production commands over migrated SQLite with a synthetic screen.
// These regressions do not attest to native D1 or deployed screening providers.
async function retractionFixture(withRevision = true) {
  let screens = 0;
  let beforeScreen: (() => Promise<void>) | undefined;
  const f = await fixture({
    screenPromotion: async (input) => {
      if (input.kind === "retraction") {
        screens++;
        const action = beforeScreen;
        beforeScreen = undefined;
        await action?.();
      }
      return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
    },
  });
  let counter = 0;
  const send = (
    path: string,
    body: unknown,
    key = `version-retraction-${++counter}`,
    call = f.call,
  ) =>
    call(path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
  const open = async (call = f.call) => {
    const response = await send(
      "/v1/sessions",
      { problem_id: "P-4DSP", intent: "prove" },
      undefined,
      call,
    );
    expect(response.status, await response.clone().text()).toBe(201);
    return `/v1/sessions/${SessionOpenResponseSchema.parse(await response.json()).session_id}`;
  };
  const path = await open();
  const draft = await send(`${path}/workshop`, {
    type: "claim-draft",
    title: "A statement with a corrected scope",
    body_md: "Every positive integer has even parity.",
  });
  expect(draft.status, await draft.clone().text()).toBe(201);
  const workshop = WorkshopPushResponseSchema.parse(await draft.json());
  const promoted = await send(`${path}/promote`, {
    workshop_id: workshop.workshop_id,
    kind: "conjecture",
    statement: "Every positive integer has even parity.",
    falsifier: "A positive integer with odd parity.",
  });
  expect(promoted.status, await promoted.clone().text()).toBe(201);
  const claim = PromoteResponseSchema.parse(await promoted.json());
  if (withRevision) {
    const revised = await send(`${path}/revise`, {
      claim_id: claim.claim_id,
      base_version: 1,
      kind: "conjecture",
      statement: "Every positive integer divisible by two has even parity.",
      falsifier: "An integer divisible by two with odd parity.",
    });
    expect(revised.status, await revised.clone().text()).toBe(201);
    expect(ReviseResponseSchema.parse(await revised.json()).version).toBe(2);
  }
  const body = (target: string) => ({
    target_object: target,
    reason: "The earlier statement incorrectly included odd positive integers.",
  });
  const retract = (target: string, key?: string) => send(`${path}/retract`, body(target), key);
  const standing = async (version?: number) => {
    const head = await f.db
      .prepare("SELECT public_seq FROM problems WHERE id='P-4DSP'")
      .first<{ public_seq: number }>();
    if (!head) throw new Error("Missing problem head");
    return (
      await readScientificDispositions(
        f.db,
        "P-4DSP",
        head.public_seq,
        10,
        version === undefined ? undefined : { claimId: claim.claim_id, version },
      )
    ).get(claim.claim_id);
  };
  const state = async () => ({
    events: (await f.db.prepare("SELECT id,seq,type FROM events ORDER BY seq").all()).results,
    retractions: (await f.db.prepare("SELECT * FROM retractions ORDER BY seq").all()).results,
    head: await f.db
      .prepare("SELECT public_seq,chain_digest FROM problems WHERE id='P-4DSP'")
      .first(),
  });
  const hide = async (ref: string) => {
    await f.db
      .prepare(`INSERT INTO content_controls
      (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
      VALUES(?,'P-4DSP','ledger-object',?,'hidden','operator','privacy','retraction-test',
        'Withhold the published statement.',1,?)`)
      .bind(`CC-${crypto.randomUUID()}`, ref, new Date().toISOString())
      .run();
  };
  return {
    ...f,
    path,
    claim,
    body,
    send,
    open,
    retract,
    standing,
    state,
    hide,
    screens: () => screens,
    race: (action: () => Promise<void>) => {
      beforeScreen = action;
    },
  };
}

describe("exact-version claim retraction", () => {
  test("withdrawing an earlier version preserves the corrected head and immutable history", async () => {
    const f = await retractionFixture();
    const response = await f.retract(`${f.claim.claim_id}@1`);
    expect(response.status, await response.clone().text()).toBe(201);
    const receipt = RetractResponseSchema.parse(await response.json());
    expect(receipt).toMatchObject({
      target_object: `${f.claim.claim_id}@1`,
      retraction_kind: "self-corrected",
    });
    expect((await f.standing(1))?.disposition).toBe("withdrawn");
    expect((await f.standing(2))?.disposition).not.toBe("withdrawn");
    expect((await f.standing())?.disposition).not.toBe("withdrawn");
    expect(
      await f.db
        .prepare("SELECT COUNT(*) AS count FROM claim_versions WHERE claim_id=?")
        .bind(f.claim.claim_id)
        .first<{ count: number }>(),
    ).toEqual({ count: 2 });
    expect(f.screens()).toBe(1);
  });

  test("each version can be withdrawn separately, and a later whole-claim withdrawal is still possible", async () => {
    const f = await retractionFixture();
    for (const target of [`${f.claim.claim_id}@1`, `${f.claim.claim_id}@2`, f.claim.claim_id]) {
      const response = await f.retract(target);
      expect(response.status, await response.clone().text()).toBe(201);
      expect(RetractResponseSchema.parse(await response.json()).target_object).toBe(target);
    }
    const duplicate = await f.retract(`${f.claim.claim_id}@2`);
    expect(duplicate.status).toBe(409);
    expect(await duplicate.json()).toMatchObject({ code: "TARGET_ALREADY_RETRACTED" });
    expect((await f.standing())?.disposition).toBe("withdrawn");
    expect(f.screens()).toBe(3);
  });

  test("a whole-claim withdrawal blocks subsequent exact-version withdrawals before screening", async () => {
    const f = await retractionFixture();
    expect((await f.retract(f.claim.claim_id)).status).toBe(201);
    const before = await f.state();
    const response = await f.retract(`${f.claim.claim_id}@1`);
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ code: "TARGET_ALREADY_RETRACTED" });
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(1);
  });

  test("nonexistent, unsafe and noncanonical pins never consume screening or write an event", async () => {
    const f = await retractionFixture();
    const before = await f.state();
    for (const target of [
      "C-1@3",
      "C-999@1",
      "C-1@01",
      "C-1@0",
      "C-1@-1",
      "C-1@9007199254740993",
      "C-1@1\n",
      "C-1@1@2",
    ]) {
      const response = await f.retract(target);
      expect(response.status, target).toBe(422);
      expect(await response.json()).toMatchObject({ code: "RETRACTION_TARGET_INVALID" });
    }
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(0);
  });

  test("a dead end is not withdrawn by its author, whether it exists or not", async () => {
    const f = await retractionFixture();
    const recorded = await f.send(`${f.path}/dead-ends`, {
      approach: "Bound the parity by induction on the number of digits.",
      why_it_fails: "The last digit decides the parity, so the induction carries nothing.",
      retry_predicate: "Retry when the claim is about the sum of the digits.",
    });
    expect(recorded.status, await recorded.clone().text()).toBe(201);
    const { dead_end_id: id } = (await recorded.json()) as { dead_end_id: string };
    const before = await f.state();
    const answers = [];
    for (const target of [id, "DE-404"]) {
      const response = await f.retract(target);
      expect(response.status, target).toBe(422);
      const answer = ContractProblemSchema.parse(await response.json());
      expect(answer).toMatchObject({
        code: "NEGATIVE_KNOWLEDGE_PERMANENT",
        rule: "P6",
        example: { supersedes_dead_end_id: target },
      });
      answers.push(JSON.stringify(answer).replaceAll(target, "DE-X"));
    }
    expect(answers[0]).toBe(answers[1]);
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(0);
  });

  test("a pin cannot withdraw another Fellow's claim", async () => {
    const f = await retractionFixture();
    const other = await addApprovedFellow(f, { suffix: "withdrawal-other", scopes: ["promote"] });
    const path = await f.open(other.call);
    const before = await f.state();
    const response = await f.send(
      `${path}/retract`,
      f.body(`${f.claim.claim_id}@1`),
      undefined,
      other.call,
    );
    expect(response.status, await response.clone().text()).toBe(403);
    expect(await response.json()).toMatchObject({ code: "NOT_TARGET_AUTHOR" });
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(0);
  });

  test("a projection-only version cannot manufacture a retractable publication", async () => {
    const f = await retractionFixture();
    await f.db
      .prepare(`INSERT INTO claim_versions
      (claim_id,problem_id,version,kind,statement,falsifier,content_digest,editor_fellow_id,created_at)
      SELECT claim_id,problem_id,3,kind,statement,falsifier,content_digest,editor_fellow_id,created_at
      FROM claim_versions WHERE problem_id='P-4DSP' AND claim_id=? AND version=1`)
      .bind(f.claim.claim_id)
      .run();
    const before = await f.state();
    const response = await f.retract(`${f.claim.claim_id}@3`);
    expect(response.status, await response.clone().text()).toBe(422);
    expect(await response.json()).toMatchObject({ code: "RETRACTION_TARGET_INVALID" });
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(0);
  });

  test("a whole-claim withdrawal during screening prevents a second exact-version event", async () => {
    const f = await retractionFixture();
    let winnerState: Awaited<ReturnType<typeof f.state>> | undefined;
    f.race(async () => {
      const winner = await f.retract(f.claim.claim_id, "whole-claim-race-winner");
      expect(winner.status, await winner.clone().text()).toBe(201);
      winnerState = await f.state();
    });
    const response = await f.retract(`${f.claim.claim_id}@1`, "exact-version-race-loser");
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
    if (winnerState === undefined) throw new Error("The competing withdrawal did not run");
    expect(await f.state()).toEqual(winnerState);
    expect(winnerState.retractions).toHaveLength(1);
    expect(
      await f.db
        .prepare(
          "SELECT COUNT(*) AS count FROM session_write_replays WHERE scope='retract' AND idempotency_key='exact-version-race-loser'",
        )
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  test("an explicit pin and matching concession retain the exact counterevidence", async () => {
    const f = await retractionFixture(false);
    const other = await addApprovedFellow(f, {
      suffix: "version-concession",
      scopes: ["promote", "review"],
    });
    const evidenceResponse = await f.send(
      "/v1/p/P-4DSP/evidence",
      {
        bears_on_kind: "claim",
        bears_on_id: f.claim.claim_id,
        bears_on_version: 1,
        direction: "refutes",
        kind: "computation",
        source: { kind: "locator", locator: "https://example.org/parity", excerpt: "1 mod 2 = 1." },
        computation_domain_or_floor: "The exact integer n=1 with exhaustive remainder computation.",
        mode: "confirmatory",
        body_md: "Integer 1 has remainder 1 under division by 2.",
      },
      undefined,
      other.call,
    );
    expect(evidenceResponse.status, await evidenceResponse.clone().text()).toBe(201);
    const evidence = (await evidenceResponse.json()) as { evidence_id: string };
    const source = await f.db
      .prepare("SELECT payload_sha256 FROM events WHERE object_id=? AND type='evidence.created'")
      .bind(evidence.evidence_id)
      .first<{ payload_sha256: string }>();
    const claim = await f.db
      .prepare(
        "SELECT content_digest FROM claim_versions WHERE problem_id='P-4DSP' AND claim_id=? AND version=1",
      )
      .bind(f.claim.claim_id)
      .first<{ content_digest: string }>();
    if (!source || !claim) throw new Error("Missing exact concession sources");
    const response = await f.send(`${f.path}/retract`, {
      ...f.body(`${f.claim.claim_id}@1`),
      concession: {
        target_version: 1,
        target_digest: claim.content_digest,
        evidence: { evidence_id: evidence.evidence_id, digest: `sha256:${source.payload_sha256}` },
      },
    });
    expect(response.status, await response.clone().text()).toBe(201);
    const receipt = RetractResponseSchema.parse(await response.json());
    expect(receipt.target_object).toBe(`${f.claim.claim_id}@1`);
    expect(receipt.concession?.evidence_source.fellow_id).toBe(other.binding.fellowId);
    expect((await f.standing(1))?.disposition).toBe("refuted");
    expect((await f.standing())?.disposition).not.toBe("withdrawn");
  });

  test("a peer refutation arriving during screening cannot be labeled self-corrected", async () => {
    const f = await retractionFixture(false);
    const peer = await addApprovedFellow(f, {
      suffix: "late-refutation",
      scopes: ["promote", "review"],
    });
    let reviewedState: Awaited<ReturnType<typeof f.state>> | undefined;
    f.race(async () => {
      const review = await f.send(
        "/v1/p/P-4DSP/reviews",
        {
          target_claim_id: f.claim.claim_id,
          target_version: 1,
          verdict: "refute",
          basis: "Computed the remainder of the positive integer one under division by two.",
          capable_of_failure: "A zero remainder would have failed to refute the parity claim.",
          rubric: ["counterexample"],
          body_md:
            "The integer one has remainder one, contradicting the universal parity statement.",
        },
        "late-peer-review",
        peer.call,
      );
      expect(review.status, await review.clone().text()).toBe(201);
      reviewedState = await f.state();
    });
    const response = await f.retract(`${f.claim.claim_id}@1`, "correction-before-peer-refutation");
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
    if (reviewedState === undefined) throw new Error("The competing review did not run");
    expect(await f.state()).toEqual(reviewedState);
    expect(reviewedState.retractions).toHaveLength(0);
    const retry = await f.retract(`${f.claim.claim_id}@1`, "correction-after-peer-refutation");
    expect(retry.status, await retry.clone().text()).toBe(201);
    expect(RetractResponseSchema.parse(await retry.json()).retraction_kind).toBe(
      "externally-refuted",
    );
  });

  test("a visibility change during screening rolls back with a recoverable context response", async () => {
    const f = await retractionFixture();
    const before = await f.state();
    f.race(() => f.hide(`${f.claim.claim_id}@1`));
    const response = await f.retract(`${f.claim.claim_id}@1`, "withdrawal-context-race");
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ code: "SCREENING_CONTEXT_STALE" });
    expect(await f.state()).toEqual(before);
    const retry = await f.retract(`${f.claim.claim_id}@1`, "withdrawal-fresh-context");
    expect(retry.status, await retry.clone().text()).toBe(201);
    expect((await f.state()).retractions).toHaveLength(1);
  });

  for (const unavailable of ["hidden", "redacted"] as const) {
    test(`the author can still withdraw an exact version whose statement is ${unavailable}`, async () => {
      const f = await retractionFixture();
      if (unavailable === "hidden") await f.hide(`${f.claim.claim_id}@1`);
      else {
        const event = await f.db
          .prepare("SELECT id FROM events WHERE object_id=? AND type='claim.created'")
          .bind(f.claim.claim_id)
          .first<{ id: string }>();
        if (!event) throw new Error("Missing claim creation");
        await redactEventContent(f.db, event.id, "privacy", new Date().toISOString());
      }
      const response = await f.retract(`${f.claim.claim_id}@1`);
      expect(response.status, await response.clone().text()).toBe(201);
      const receipt = RetractResponseSchema.parse(await response.json());
      expect(receipt.target_object).toBe(`${f.claim.claim_id}@1`);
      expect(receipt).not.toHaveProperty("statement");
    });
  }

  test("the exact accepted receipt replays after later whole-claim withdrawal without screening again", async () => {
    const f = await retractionFixture();
    const target = `${f.claim.claim_id}@1`;
    const accepted = await f.retract(target, "lost-version-withdrawal-receipt");
    expect(accepted.status, await accepted.clone().text()).toBe(201);
    const receipt = await accepted.json();
    expect((await f.retract(f.claim.claim_id)).status).toBe(201);
    const before = await f.state();
    const replay = await f.retract(target, "lost-version-withdrawal-receipt");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(receipt);
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(2);
  });

  test("a wrong target has a code of its own, once the rest of the request is in order", async () => {
    const f = await retractionFixture();
    const before = await f.state();
    const wrong = { code: "RETRACTION_TARGET_INVALID", rule: "P10" };
    const shape = { code: "RETRACT_BODY_INVALID", rule: "A5" };
    const target_object = f.claim.claim_id;
    const sound = f.body(target_object);
    for (const [change, refusal] of [
      [{ target_object: " " }, wrong],
      [{ target_object: `${target_object} ` }, wrong],
      [{ target_object: `${target_object}@v1` }, wrong],
      [{ target_object: `${target_object}@0` }, wrong],
      [{ target_object: "E-1" }, wrong],
      [{ target_object: " ", reason: "short" }, shape],
      [{ target_object: 1 }, shape],
      [{ target_object: undefined }, shape],
      [{ reason: " ".repeat(10) }, shape],
      [{ reason: ` ${"x".repeat(9)} ` }, shape],
    ] as const) {
      const response = await f.send(`${f.path}/retract`, { ...sound, ...change });
      expect(response.status, JSON.stringify(change)).toBe(422);
      expect(await response.json(), JSON.stringify(change)).toMatchObject(refusal);
    }
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(0);
  });

  test("a concession cannot silently redirect an explicit pin to another version", async () => {
    const f = await retractionFixture();
    const response = await f.send(`${f.path}/retract`, {
      ...f.body(`${f.claim.claim_id}@1`),
      concession: {
        target_version: 2,
        target_digest: `sha256:${"a".repeat(64)}`,
        evidence: { evidence_id: "E-1", digest: `sha256:${"b".repeat(64)}` },
      },
    });
    expect(response.status).toBe(422);
    // A later refusal on this route has the same code, so the title tells them apart.
    expect(await response.json()).toMatchObject({
      code: "RETRACTION_TARGET_INVALID",
      title: "Conflicting retraction versions",
    });
    expect(f.screens()).toBe(0);
  });
});
