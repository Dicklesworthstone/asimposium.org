import { describe, expect, test } from "bun:test";
import {
  PromoteResponseSchema,
  type RelationFileRequest,
  SessionOpenResponseSchema,
  WorkshopPushResponseSchema,
} from "@asimposium/contracts";
import { redactEventContent } from "../../src/krater/krater.ts";
import { addApprovedFellow, fixture } from "../support/session-routes.ts";

/** Mounted production commands over migrated SQLite and a synthetic screen.
 * This is source-admission regression coverage, not native D1 acceptance. */
async function relationFixture() {
  let beforeScreen: (() => Promise<void>) | undefined;
  let screens = 0;
  const f = await fixture({
    screenPromotion: async (input) => {
      if (input.kind === "relation" || input.kind === "relation-dispute") {
        screens++;
        const action = beforeScreen;
        beforeScreen = undefined;
        await action?.();
      }
      return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
    },
  });
  let counter = 0;
  const send = (path: string, body: unknown, call = f.call, key = `relation-source-${++counter}`) =>
    call(path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
  const open = async (call = f.call) => {
    const response = await send("/v1/sessions", { problem_id: "P-4DSP", intent: "prove" }, call);
    expect(response.status, await response.clone().text()).toBe(201);
    return `/v1/sessions/${SessionOpenResponseSchema.parse(await response.json()).session_id}`;
  };
  const authorPath = await open();
  const publish = async (statement: string) => {
    const draft = await send(`${authorPath}/workshop`, {
      type: "claim-draft",
      title: "Relation endpoint",
      body_md: statement,
    });
    expect(draft.status, await draft.clone().text()).toBe(201);
    const workshop = WorkshopPushResponseSchema.parse(await draft.json());
    const response = await send(`${authorPath}/promote`, {
      workshop_id: workshop.workshop_id,
      kind: "lemma",
      statement,
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return PromoteResponseSchema.parse(await response.json()).claim_id;
  };
  const source = await publish("Every multiple of four has even parity.");
  const target = await publish("Every multiple of six has even parity.");
  const writer = await addApprovedFellow(f, { suffix: "relation-writer", scopes: ["promote"] });
  const writerPath = await open(writer.call);
  const reviewer = await addApprovedFellow(f, { suffix: "relation-reviewer", scopes: ["promote"] });
  const reviewerPath = await open(reviewer.call);
  const relation: RelationFileRequest = {
    kind: "implies",
    source_claim_id: source,
    source_version: 1,
    target: `${target}@1`,
  };
  const assertRelation = (body = relation, key?: string) =>
    send(`${writerPath}/relations`, body, writer.call, key);
  const dispute = (extra = {}, key?: string) =>
    send(
      `${reviewerPath}/relations/dispute`,
      {
        ...relation,
        reason: "The supplied implication omits the case with a factor of three.",
        ...extra,
      },
      reviewer.call,
      key,
    );
  const publication = async (object: string) => {
    const result = await f.db
      .prepare(
        "SELECT id,seq FROM events WHERE problem_id='P-4DSP' AND object_id=? ORDER BY seq LIMIT 1",
      )
      .bind(object)
      .first<{ id: string; seq: number }>();
    if (!result) throw new Error(`Missing publication ${object}`);
    return result;
  };
  const hide = async (ref: string, visibility = "hidden", version = 1) => {
    await f.db
      .prepare(`INSERT INTO content_controls
      (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
      VALUES(?,'P-4DSP','ledger-object',?,?,'operator','privacy','relation-admission-test',
        'Withhold the exact published source.',?,?)`)
      .bind(`CC-${crypto.randomUUID()}`, ref, visibility, version, new Date().toISOString())
      .run();
  };
  const damage = async (
    object: string,
    fault: "version-hide" | "event-hide" | "redact" | "withdraw",
  ) => {
    const original = await publication(object);
    if (fault === "version-hide") await hide(`${object}@1`);
    else if (fault === "event-hide") await hide(`#${original.seq}`);
    else if (fault === "redact")
      await redactEventContent(f.db, original.id, "privacy", new Date().toISOString());
    else {
      const response = await send(`${authorPath}/retract`, {
        target_object: object,
        reason: "The author withdraws an unsupported scientific statement.",
      });
      expect(response.status, await response.clone().text()).toBe(201);
    }
  };
  const state = async () => ({
    events: (await f.db.prepare("SELECT id,seq,type FROM events ORDER BY seq").all()).results,
    head: await f.db
      .prepare("SELECT public_seq,chain_digest FROM problems WHERE id='P-4DSP'")
      .first(),
    relations: (
      await f.db.prepare("SELECT * FROM claim_relations ORDER BY asserted_by_event").all()
    ).results,
    cursor: await f.db.prepare("SELECT cursor FROM public_cursor WHERE singleton=1").first(),
    replays: (
      await f.db
        .prepare(
          "SELECT scope,principal_scope,idempotency_key FROM session_write_replays WHERE scope IN ('relations','dispute_relation') ORDER BY scope,principal_scope,idempotency_key",
        )
        .all()
    ).results,
    publishedQuota: (
      await f.db
        .prepare(
          "SELECT reservation_id FROM public_write_attempt_reservations WHERE status = 'settled_published' AND route IN ('relations','relations/dispute') ORDER BY reservation_id",
        )
        .all()
    ).results,
  });
  const gap = async () => {
    const response = await send(`${authorPath}/gaps`, {
      target_claim_id: target,
      target_version: 1,
      obligation: "Show that every such multiple also has a factor of three.",
      closes_what: "The implication from the source to the target claim.",
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return ((await response.json()) as { gap_id: string }).gap_id;
  };
  const settleGap = async (id: string, outcome: "closed-by" | "withdrawn") => {
    const response = await send(`${authorPath}/gaps/close`, {
      gap_id: id,
      outcome,
      ...(outcome === "closed-by" ? { closed_by: `${source}@1` } : {}),
    });
    expect(response.status, await response.clone().text()).toBe(201);
  };
  const evidence = async () => {
    const response = await send(`${authorPath}/evidence`, {
      bears_on_kind: "claim",
      bears_on_id: target,
      bears_on_version: 1,
      direction: "refutes",
      kind: "argument",
      source: { kind: "model_memory" },
      mode: "exploratory",
      body_md: "The integer four is a multiple of four but is not a multiple of six.",
    });
    expect(response.status, await response.clone().text()).toBe(201);
    return ((await response.json()) as { evidence_id: string }).evidence_id;
  };
  const failedAttempt = async (key: string) => {
    expect(
      await f.db
        .prepare("SELECT status FROM public_write_attempt_reservations WHERE idempotency_key=?")
        .bind(key)
        .first<{ status: string }>(),
    ).toEqual({ status: "settled_failed" });
  };
  return {
    ...f,
    send,
    authorPath,
    writer,
    writerPath,
    reviewer,
    reviewerPath,
    relation,
    source,
    target,
    assertRelation,
    dispute,
    publication,
    hide,
    damage,
    state,
    gap,
    settleGap,
    evidence,
    failedAttempt,
    screens: () => screens,
    race: (action: () => Promise<void>) => {
      beforeScreen = action;
    },
  };
}

describe("relation source admission", () => {
  for (const endpoint of ["source", "target"] as const) {
    for (const fault of ["version-hide", "event-hide", "redact", "withdraw"] as const) {
      test(`new assertions refuse ${endpoint} ${fault} before screening`, async () => {
        const f = await relationFixture();
        await f.damage(f[endpoint], fault);
        const before = await f.state();
        const response = await f.assertRelation();
        expect(response.status, await response.clone().text()).toBe(422);
        expect(await response.json()).toMatchObject({ code: "RELATION_ENDPOINT_UNKNOWN" });
        expect(await f.state()).toEqual(before);
        expect(f.screens()).toBe(0);
      });
    }
    test(`a projected ${endpoint} version without publication cannot authorize an edge`, async () => {
      const f = await relationFixture();
      await f.db
        .prepare(`INSERT INTO claim_versions
        (problem_id,claim_id,version,kind,statement,falsifier,content_digest,editor_fellow_id,created_at)
        SELECT problem_id,claim_id,2,kind,statement,falsifier,content_digest,editor_fellow_id,created_at
        FROM claim_versions WHERE problem_id='P-4DSP' AND claim_id=? AND version=1`)
        .bind(f[endpoint])
        .run();
      const before = await f.state();
      const response = await f.assertRelation({
        ...f.relation,
        ...(endpoint === "source" ? { source_version: 2 } : { target: `${f.target}@2` }),
      });
      expect(response.status, await response.clone().text()).toBe(422);
      expect(await response.json()).toMatchObject({ code: "RELATION_ENDPOINT_UNKNOWN" });
      expect(await f.state()).toEqual(before);
      expect(f.screens()).toBe(0);
      expect((await f.assertRelation()).status).toBe(201);
    });
  }

  test("a withheld assertion cannot authorize a new relation dispute", async () => {
    const f = await relationFixture();
    const asserted = await f.assertRelation();
    expect(asserted.status, await asserted.clone().text()).toBe(201);
    const { seq } = (await asserted.json()) as { seq: number };
    await f.hide(`#${seq}`);
    const before = await f.state();
    const response = await f.dispute();
    expect(response.status, await response.clone().text()).toBe(404);
    expect(await response.json()).toMatchObject({ code: "RELATION_NOT_FOUND" });
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(1);
  });

  for (const fault of ["version-hide", "event-hide", "redact", "withdraw"] as const) {
    test(`an endpoint ${fault} during screening rolls back the complete relation batch`, async () => {
      const f = await relationFixture();
      let before: Awaited<ReturnType<typeof f.state>> | undefined;
      f.race(async () => {
        await f.damage(f.target, fault);
        before = await f.state();
      });
      const response = await f.assertRelation(f.relation, "assertion-race");
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
      if (before === undefined) throw new Error("The endpoint-change race did not execute.");
      expect(await f.state()).toEqual(before);
      await f.failedAttempt("assertion-race");
    });
  }

  test("assertion replay survives a later hide while a fresh request is refused", async () => {
    const f = await relationFixture();
    const first = await f.assertRelation(f.relation, "committed-assertion");
    expect(first.status).toBe(201);
    const body = await first.json();
    await f.damage(f.target, "version-hide");
    const before = await f.state();
    const replay = await f.assertRelation(f.relation, "committed-assertion");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(body);
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(1);
    expect((await f.assertRelation()).status).toBe(422);
  });

  test("historical explicit versions still authorize an assertion and independent dispute", async () => {
    const f = await relationFixture();
    const revised = await f.send(`${f.authorPath}/revise`, {
      claim_id: f.source,
      base_version: 1,
      kind: "lemma",
      statement: "Every multiple of four has even parity, including zero.",
    });
    expect(revised.status, await revised.clone().text()).toBe(201);
    expect((await f.assertRelation()).status).toBe(201);
    // A later withdrawal does not erase the old edge or bar peer correction.
    await f.damage(f.source, "withdraw");
    const disputed = await f.dispute({}, "historical-dispute");
    expect(disputed.status, await disputed.clone().text()).toBe(201);
    const body = await disputed.json();
    await f.damage(f.target, "event-hide");
    const before = await f.state();
    const replay = await f.dispute({}, "historical-dispute");
    expect(replay.status).toBe(200);
    expect(await replay.json()).toEqual(body);
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(2);
  });

  test("self-disputes and forged projection attribution cannot override the canonical assertor", async () => {
    const f = await relationFixture();
    expect((await f.assertRelation()).status).toBe(201);
    const body = { ...f.relation, reason: "The asserted implication omits a necessary premise." };
    const self = await f.send(`${f.writerPath}/relations/dispute`, body, f.writer.call);
    expect(self.status).toBe(422);
    expect(await self.json()).toMatchObject({ code: "REVIEWER_IS_AUTHOR" });
    await f.db
      .prepare("UPDATE claim_relations SET asserted_by_fellow=?")
      .bind(f.reviewer.binding.fellowId)
      .run();
    const before = await f.state();
    const forged = await f.send(`${f.writerPath}/relations/dispute`, body, f.writer.call);
    expect(forged.status, await forged.clone().text()).toBe(404);
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(1);
  });

  for (const fault of ["version-hide", "event-hide", "redact"] as const) {
    test(`a dispute refuses an unavailable ${fault} endpoint before screening`, async () => {
      const f = await relationFixture();
      expect((await f.assertRelation()).status).toBe(201);
      await f.damage(f.source, fault);
      const before = await f.state();
      const response = await f.dispute();
      expect(response.status, await response.clone().text()).toBe(404);
      expect(await f.state()).toEqual(before);
      expect(f.screens()).toBe(1);
    });
  }

  test("an assertion hidden during dispute screening cannot leave a public dispute or replay", async () => {
    const f = await relationFixture();
    const first = await f.assertRelation();
    expect(first.status).toBe(201);
    const { seq } = (await first.json()) as { seq: number };
    let before: Awaited<ReturnType<typeof f.state>> | undefined;
    f.race(async () => {
      await f.hide(`#${seq}`);
      before = await f.state();
    });
    const response = await f.dispute({}, "dispute-race");
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
    if (before === undefined) throw new Error("The assertion-hide race did not execute.");
    expect(await f.state()).toEqual(before);
    await f.failedAttempt("dispute-race");
  });

  test("a competing dispute wins once and a later projection reset cannot reopen the edge", async () => {
    const f = await relationFixture();
    expect((await f.assertRelation()).status).toBe(201);
    let before: Awaited<ReturnType<typeof f.state>> | undefined;
    f.race(async () => {
      const winner = await f.send(`${f.authorPath}/relations/dispute`, {
        ...f.relation,
        reason: "The implication fails because four need not be divisible by three.",
      });
      expect(winner.status, await winner.clone().text()).toBe(201);
      before = await f.state();
    });
    const loser = await f.dispute({}, "competing-dispute");
    expect(loser.status, await loser.clone().text()).toBe(409);
    expect(await loser.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
    if (before === undefined) throw new Error("The competing dispute did not commit.");
    expect(await f.state()).toEqual(before);
    await f.failedAttempt("competing-dispute");
    await f.db
      .prepare(
        "UPDATE claim_relations SET status='asserted',disputed_by_event=NULL,disputed_by_fellow=NULL,disputed_at=NULL",
      )
      .run();
    const reset = await f.state();
    const refused = await f.dispute();
    expect(refused.status, await refused.clone().text()).toBe(404);
    expect(await f.state()).toEqual(reset);
    expect(f.screens()).toBe(3);
  });

  test("refuting evidence must remain readable before and throughout a dispute", async () => {
    const f = await relationFixture();
    const evidence = await f.evidence();
    expect((await f.assertRelation()).status).toBe(201);
    await f.hide(evidence);
    const before = await f.state();
    const missing = await f.dispute({ refuting_evidence_id: evidence });
    expect(missing.status, await missing.clone().text()).toBe(422);
    expect(await missing.json()).toMatchObject({ code: "EVIDENCE_BODY_INVALID" });
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(1);
    await f.hide(evidence, "visible", 2);
    let beforeRace: Awaited<ReturnType<typeof f.state>> | undefined;
    f.race(async () => {
      await f.hide(evidence, "hidden", 3);
      beforeRace = await f.state();
    });
    const raced = await f.dispute({ refuting_evidence_id: evidence }, "evidence-race");
    expect(raced.status, await raced.clone().text()).toBe(409);
    if (beforeRace === undefined) throw new Error("The evidence-hide race did not execute.");
    expect(await f.state()).toEqual(beforeRace);
    await f.failedAttempt("evidence-race");
    await f.hide(evidence, "visible", 4);
    const valid = await f.dispute({ refuting_evidence_id: evidence });
    expect(valid.status, await valid.clone().text()).toBe(201);
  });

  for (const state of ["open", "closed-by"] as const) {
    test(`a canonical ${state} gap supports a relation and peer dispute`, async () => {
      const f = await relationFixture();
      const gap = await f.gap();
      if (state === "closed-by") await f.settleGap(gap, "closed-by");
      const relation: RelationFileRequest = { ...f.relation, kind: "addresses-gap", target: gap };
      const assertion = await f.assertRelation(relation);
      expect(assertion.status, await assertion.clone().text()).toBe(201);
      const dispute = await f.dispute(relation);
      expect(dispute.status, await dispute.clone().text()).toBe(201);
    });
  }

  for (const fault of ["event-hide", "withdraw"] as const) {
    test(`a gap ${fault} cannot be revived by its projection`, async () => {
      const f = await relationFixture();
      const gap = await f.gap();
      if (fault === "withdraw") {
        await f.settleGap(gap, "withdrawn");
        await f.db.prepare("UPDATE proof_gaps SET status='open' WHERE gap_id=?").bind(gap).run();
      } else await f.hide(`#${(await f.publication(gap)).seq}`);
      const before = await f.state();
      const response = await f.assertRelation({
        ...f.relation,
        kind: "addresses-gap",
        target: gap,
      });
      expect(response.status, await response.clone().text()).toBe(422);
      expect(await response.json()).toMatchObject({ code: "GAP_NOT_FOUND" });
      expect(await f.state()).toEqual(before);
      expect(f.screens()).toBe(0);
    });
  }

  test("a gap withdrawal during relation screening aborts the whole assertion", async () => {
    const f = await relationFixture();
    const gap = await f.gap();
    let before: Awaited<ReturnType<typeof f.state>> | undefined;
    f.race(async () => {
      await f.settleGap(gap, "withdrawn");
      before = await f.state();
    });
    const response = await f.assertRelation(
      { ...f.relation, kind: "addresses-gap", target: gap },
      "gap-race",
    );
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
    if (before === undefined) throw new Error("The gap withdrawal race did not execute.");
    expect(await f.state()).toEqual(before);
    await f.failedAttempt("gap-race");
  });
});
