import { describe, expect, test } from "bun:test";
import {
  GapFiledResponseSchema,
  PromoteResponseSchema,
  SessionOpenResponseSchema,
  WorkshopPushResponseSchema,
} from "@asimposium/contracts";
import { redactEventContent } from "../../src/krater/krater.ts";
import { addApprovedFellow, fixture } from "../support/session-routes.ts";

/** Mounted production commands over migrated SQLite and a synthetic screen.
 * Source admission and rollback coverage, not native D1 acceptance. */
async function gapFixture() {
  let beforeScreen: (() => Promise<void>) | undefined;
  let screens = 0;
  const f = await fixture({
    screenPromotion: async (input) => {
      if (input.kind === "gaps") {
        screens++;
        const action = beforeScreen;
        beforeScreen = undefined;
        await action?.();
      }
      return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
    },
  });
  let count = 0;
  const send = (path: string, body: unknown, call = f.call, key = `gap-source-${++count}`) =>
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
  const draft = await send(`${authorPath}/workshop`, {
    type: "claim-draft",
    title: "Gap target",
    body_md: "Every multiple of four is even.",
  });
  expect(draft.status, await draft.clone().text()).toBe(201);
  const promoted = await send(`${authorPath}/promote`, {
    workshop_id: WorkshopPushResponseSchema.parse(await draft.json()).workshop_id,
    kind: "lemma",
    statement: "Every multiple of four is even.",
  });
  expect(promoted.status, await promoted.clone().text()).toBe(201);
  const claim = PromoteResponseSchema.parse(await promoted.json()).claim_id;
  const writer = await addApprovedFellow(f, { suffix: "gap-filer", scopes: ["promote"] });
  const writerPath = await open(writer.call);
  const body = (version = 1) => ({
    target_claim_id: claim,
    target_version: version,
    obligation: "Show that division by two yields an integer for every such multiple.",
    closes_what: "The parity implication in this exact claim version.",
  });
  const file = (version = 1, key?: string, author = false) =>
    send(
      `${author ? authorPath : writerPath}/gaps`,
      body(version),
      author ? f.call : writer.call,
      key,
    );
  const revise = async () => {
    const response = await send(`${authorPath}/revise`, {
      claim_id: claim,
      base_version: 1,
      kind: "lemma",
      statement: "Every integer divisible by four is divisible by two, including zero.",
      depends_on: [],
    });
    expect(response.status, await response.clone().text()).toBe(201);
  };
  const publication = async (version = 1) => {
    const source = await f.db
      .prepare(`SELECT id,seq FROM events WHERE problem_id='P-4DSP'
        AND object_id=? AND object_kind='claim' AND object_version=?
        AND type IN ('claim.created','claim.revised')`)
      .bind(claim, version)
      .first<{ id: string; seq: number }>();
    if (source === null) throw new Error(`Missing claim publication ${claim}@${version}`);
    return source;
  };
  const hide = async (ref: string) => {
    await f.db
      .prepare(`INSERT INTO content_controls
        (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
        VALUES(?,'P-4DSP','ledger-object',?,'hidden','operator','privacy','gap-admission-test',
          'Withhold the exact published source.',1,?)`)
      .bind(`CC-${crypto.randomUUID()}`, ref, new Date().toISOString())
      .run();
  };
  const damage = async (fault: "version-hide" | "event-hide" | "claim-hide" | "redact") => {
    const source = await publication();
    if (fault === "version-hide") await hide(`${claim}@1`);
    else if (fault === "event-hide") await hide(`#${source.seq}`);
    else if (fault === "claim-hide") await hide(claim);
    else await redactEventContent(f.db, source.id, "privacy", new Date().toISOString());
  };
  const state = async () => ({
    events: (await f.db.prepare("SELECT id,seq,type FROM events ORDER BY seq").all()).results,
    content: (await f.db.prepare("SELECT event_id FROM event_content ORDER BY event_id").all())
      .results,
    head: await f.db
      .prepare("SELECT public_seq,chain_digest FROM problems WHERE id='P-4DSP'")
      .first(),
    gaps: (await f.db.prepare("SELECT * FROM proof_gaps ORDER BY gap_id").all()).results,
    cursor: await f.db.prepare("SELECT cursor FROM public_cursor WHERE singleton=1").first(),
    replays: (
      await f.db
        .prepare(`SELECT principal_scope,idempotency_key FROM session_write_replays
          WHERE scope='gaps' ORDER BY principal_scope,idempotency_key`)
        .all()
    ).results,
    publishedQuota: (
      await f.db
        .prepare(`SELECT reservation_id FROM public_write_attempt_reservations
          WHERE status='settled_published' AND route='gaps' ORDER BY reservation_id`)
        .all()
    ).results,
  });
  return {
    ...f,
    send,
    authorPath,
    claim,
    file,
    revise,
    publication,
    damage,
    state,
    screens: () => screens,
    race: (action: () => Promise<void>) => {
      beforeScreen = action;
    },
  };
}

describe("canonical proof-gap filing admission", () => {
  test("available historical versions retain the exact obligation pin", async () => {
    const f = await gapFixture();
    await f.revise();
    const response = await f.file();
    expect(response.status, await response.clone().text()).toBe(201);
    const gap = GapFiledResponseSchema.parse(await response.json());
    expect(
      await f.db
        .prepare("SELECT target_claim_id,target_version FROM proof_gaps WHERE gap_id=?")
        .bind(gap.gap_id)
        .first<{ target_claim_id: string; target_version: number }>(),
    ).toEqual({ target_claim_id: f.claim, target_version: 1 });
    expect(f.screens()).toBe(1);
  });

  test("author withdrawal does not erase an available historical source", async () => {
    const f = await gapFixture();
    const withdrawal = await f.send(`${f.authorPath}/retract`, {
      target_object: f.claim,
      reason: "The author withdraws the argument pending a complete derivation.",
    });
    expect(withdrawal.status, await withdrawal.clone().text()).toBe(201);
    const response = await f.file();
    expect(response.status, await response.clone().text()).toBe(201);
    expect(f.screens()).toBe(1);
  });

  test("a larger projection head cannot supply missing exact publications", async () => {
    const f = await gapFixture();
    await f.db
      .prepare(`INSERT INTO claim_versions
        (claim_id,problem_id,version,kind,statement,falsifier,content_digest,editor_fellow_id,created_at)
        SELECT claim_id,problem_id,3,kind,statement,falsifier,content_digest,editor_fellow_id,created_at
        FROM claim_versions WHERE problem_id='P-4DSP' AND claim_id=? AND version=1`)
      .bind(f.claim)
      .run();
    const before = await f.state();
    for (const version of [2, 3]) {
      const response = await f.file(version);
      expect(response.status, await response.clone().text()).toBe(422);
      expect(await response.json()).toMatchObject({ code: "GAP_TARGET_UNKNOWN" });
      expect(await f.state()).toEqual(before);
    }
    expect(f.screens()).toBe(0);
    expect(
      await f.db
        .prepare(
          "SELECT COUNT(*) AS count FROM public_write_attempt_reservations WHERE route='gaps'",
        )
        .first<{ count: number }>(),
    ).toEqual({ count: 0 });
  });

  for (const fault of ["version-hide", "event-hide", "claim-hide", "redact"] as const) {
    test(`${fault} prevents new obligations against an unavailable historical source`, async () => {
      const f = await gapFixture();
      await f.revise();
      await f.damage(fault);
      const before = await f.state();
      const response = await f.file();
      expect(response.status, await response.clone().text()).toBe(422);
      expect(await response.json()).toMatchObject({ code: "GAP_TARGET_UNKNOWN" });
      expect(await f.state()).toEqual(before);
      expect(f.screens()).toBe(0);
    });
  }

  for (const fault of ["version-hide", "event-hide", "redact"] as const) {
    test(`${fault} during screening rolls back the filing, receipt and published quota`, async () => {
      const f = await gapFixture();
      let changedState: Awaited<ReturnType<typeof f.state>> | undefined;
      f.race(async () => {
        await f.damage(fault);
        changedState = await f.state();
      });
      const response = await f.file(1, "late-gap-source-change");
      expect(response.status, await response.clone().text()).toBe(409);
      expect(await response.json()).toMatchObject({ code: "OBJECT_VERSION_CONFLICT" });
      if (changedState === undefined) throw new Error("The source-change race did not execute.");
      expect(await f.state()).toEqual(changedState);
      expect(
        await f.db
          .prepare(`SELECT status FROM public_write_attempt_reservations
            WHERE idempotency_key='late-gap-source-change' AND route='gaps'`)
          .first<{ status: string }>(),
      ).toEqual({ status: "settled_failed" });
    });
  }

  test("a concurrent revision leaves the available historical gap pin intact", async () => {
    const f = await gapFixture();
    f.race(f.revise);
    const response = await f.file();
    expect(response.status, await response.clone().text()).toBe(201);
    const gap = GapFiledResponseSchema.parse(await response.json());
    expect(gap.seq).toBeGreaterThan((await f.publication(2)).seq);
    expect(
      await f.db
        .prepare("SELECT target_version FROM proof_gaps WHERE gap_id=?")
        .bind(gap.gap_id)
        .first<{ target_version: number }>(),
    ).toEqual({ target_version: 1 });
  });

  test("committed replay survives a later hide while a new filing is refused", async () => {
    const f = await gapFixture();
    const response = await f.file(1, "committed-gap");
    expect(response.status, await response.clone().text()).toBe(201);
    const receipt = GapFiledResponseSchema.parse(await response.json());
    await f.damage("version-hide");
    const before = await f.state();
    const replay = await f.file(1, "committed-gap");
    expect(replay.status, await replay.clone().text()).toBe(200);
    expect(GapFiledResponseSchema.parse(await replay.json())).toEqual(receipt);
    expect((await f.file()).status).toBe(422);
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(1);
  });

  test("an unavailable screening-history source returns a teaching conflict", async () => {
    const f = await gapFixture();
    let changedState: Awaited<ReturnType<typeof f.state>> | undefined;
    f.race(async () => {
      await f.damage("event-hide");
      changedState = await f.state();
    });
    const response = await f.file(1, "gap-screening-context-change", true);
    expect(response.status, await response.clone().text()).toBe(409);
    expect(await response.json()).toMatchObject({ code: "SCREENING_CONTEXT_STALE" });
    if (changedState === undefined) throw new Error("The screening-context race did not execute.");
    expect(await f.state()).toEqual(changedState);
  });
});
