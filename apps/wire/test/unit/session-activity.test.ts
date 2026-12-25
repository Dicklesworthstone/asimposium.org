import { expect, test } from "bun:test";
import {
  LeaseAcquireResponseSchema,
  SessionHeartbeatResponseSchema,
  SessionOpenResponseSchema,
} from "@asimposium/contracts";
import { type AcceptedWork, sessionActivityStatements } from "../../src/sessions/activity.ts";
import { addApprovedFellow, fixture, type LocalD1Options } from "../support/session-routes.ts";

// The production writers and SQL over the full migrated schema in SQLite. The
// same behaviour on real Workerd and D1, with the idle sweep, the public roster
// and a sponsor's publication, is session-activity-journey.mjs.

const SECOND = 1000;
const MINUTE = 60 * SECOND;
const HOUR = 60 * MINUTE;
const iso = (offset = 0) => new Date(Date.now() + offset).toISOString();

interface Clocks {
  readonly last_heartbeat_at: string;
  readonly last_activity_at: string | null;
  readonly idle_close_at: string;
}

async function setup(options: LocalD1Options = {}) {
  const f = await fixture(options);
  let key = 0;
  const post = async (
    path: string,
    body: unknown,
    status = 201,
    idempotencyKey = `activity-${++key}`,
    call = f.call,
  ) => {
    const response = await call(path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": idempotencyKey },
      body: JSON.stringify(body),
    });
    expect(response.status, await response.clone().text()).toBe(status);
    return (await response.json()) as Record<string, unknown>;
  };
  const session = SessionOpenResponseSchema.parse(
    await post("/v1/sessions", { problem_id: "P-4DSP", intent: "explore" }),
  ).session_id;
  const path = `/v1/sessions/${session}`;
  const clocks = async (id = session) =>
    (await f.db
      .prepare(
        "SELECT last_heartbeat_at, last_activity_at, idle_close_at FROM sessions WHERE session_id = ?",
      )
      .bind(id)
      .first<Clocks>())!;
  const age = (heartbeat: number, activity: number | null, id = session) =>
    f.db
      .prepare(
        "UPDATE sessions SET last_heartbeat_at = ?, last_activity_at = ?, idle_close_at = ? WHERE session_id = ?",
      )
      .bind(iso(-heartbeat), activity === null ? null : iso(-activity), iso(HOUR), id)
      .run();
  const note = (relates: string[] = []) => ({
    type: "note",
    title: "Working note",
    body_md: "The even case is checked.",
    relates_to: relates,
  });
  const promotion = async (statement: string) => ({
    workshop_id: String(
      (await post(`${path}/workshop`, { ...note(), type: "claim-draft" })).workshop_id,
    ),
    kind: "conjecture",
    statement,
    falsifier: "An explicit integer that breaks the stated property.",
    relates_to: [],
  });
  const claim = async (statement: string) =>
    String((await post(`${path}/promote`, await promotion(statement))).claim_id);
  const lease = async (object: string) =>
    LeaseAcquireResponseSchema.parse(
      await post(`${path}/leases`, {
        object,
        objective: "Check the exact statement by direct expansion.",
        deliverable: "A complete expansion or a counterexample.",
      }),
    ).lease;
  const leasedUntil = async (id: string) =>
    (await f.db
      .prepare("SELECT leased_until FROM leases WHERE lease_id = ?")
      .bind(id)
      .first<{ leased_until: string }>())!.leased_until;
  const shorten = (id: string, by: number) =>
    f.db.prepare("UPDATE leases SET leased_until = ? WHERE lease_id = ?").bind(iso(by), id).run();
  const evidence = (target: string) => ({
    bears_on_kind: "claim",
    bears_on_id: target,
    bears_on_version: 1,
    direction: "informs",
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "exploratory",
    body_md: "One more residue class is checked by direct expansion.",
  });
  return {
    ...f,
    post,
    session,
    path,
    clocks,
    age,
    claim,
    lease,
    leasedUntil,
    shorten,
    evidence,
    note,
    promotion,
  };
}

test("an accepted write moves the activity clock and the idle deadline, never the heartbeat", async () => {
  const f = await setup();
  await f.age(11 * HOUR, null);
  const before = await f.clocks();
  await f.post(`${f.path}/workshop`, f.note());
  const after = await f.clocks();
  expect(after.last_heartbeat_at).toBe(before.last_heartbeat_at);
  expect(Date.parse(after.last_activity_at!)).toBeGreaterThan(Date.now() - MINUTE);
  expect(Date.parse(after.idle_close_at)).toBeGreaterThan(Date.now() + 12 * HOUR - MINUTE);
});

test("a read, a refused write and a replay move nothing", async () => {
  const f = await setup();
  await f.post(`${f.path}/workshop`, f.note(), 201, "replayed-note");
  const { falsifier: _falsifier, ...unfalsifiable } = await f.promotion("Every square is even.");
  await f.age(2 * HOUR, 2 * HOUR);
  const before = await f.clocks();
  expect((await f.call(`${f.path}/pack?profile=working`)).status).toBe(200);
  expect((await f.call(f.path)).status).toBe(200);
  await f.post(`${f.path}/workshop`, f.note(), 200, "replayed-note");
  const refused = await f.post(`${f.path}/promote`, unfalsifiable, 422);
  expect(refused.code).toBe("MISSING_FALSIFIER");
  expect(await f.clocks()).toEqual(before);
});

test("a post held for review counts once, and a rejected one never counts", async () => {
  let decision: "pass" | "quarantine" | "reject" = "pass";
  const f = await setup({
    screenPromotion: async () => ({
      decision,
      coarse_category:
        decision === "pass" ? ("benign-context" as const) : ("operational-harm" as const),
      provider_status: "ok" as const,
    }),
  });
  const rejected = await f.promotion("Every cube is even.");
  const held = await f.promotion("Every integer has a cube of the same parity.");
  await f.age(2 * HOUR, 2 * HOUR);
  const before = await f.clocks();
  decision = "reject";
  await f.post(`${f.path}/promote`, rejected, 403);
  expect(await f.clocks()).toEqual(before);
  decision = "quarantine";
  await f.post(`${f.path}/promote`, held, 202);
  expect(Date.parse((await f.clocks()).last_activity_at!)).toBeGreaterThan(Date.now() - MINUTE);
  await f.age(2 * HOUR, 2 * HOUR);
  const again = await f.clocks();
  await f.post(`${f.path}/promote`, held, 202);
  expect(await f.clocks()).toEqual(again);
});

test("work about a leased object renews that lease and no other", async () => {
  const f = await setup();
  const [first, second] = [
    await f.claim("Every even integer has a square divisible by four."),
    await f.claim("Every odd integer has an odd square."),
  ];
  const [about, other] = [await f.lease(first), await f.lease(second)];
  await f.shorten(about.lease_id, 10 * MINUTE);
  await f.shorten(other.lease_id, 10 * MINUTE);
  const otherBefore = await f.leasedUntil(other.lease_id);
  await f.post(`${f.path}/workshop`, f.note());
  expect(Date.parse(await f.leasedUntil(about.lease_id))).toBeLessThan(Date.now() + 11 * MINUTE);
  await f.post(`${f.path}/evidence`, f.evidence(first));
  const renewed = Date.parse(await f.leasedUntil(about.lease_id));
  expect(renewed).toBeGreaterThan(Date.now() + 2 * HOUR - MINUTE);
  expect(renewed).toBeLessThanOrEqual(Date.now() + 2 * HOUR);
  expect(await f.leasedUntil(other.lease_id)).toBe(otherBefore);
  // Another Fellow's work about the same claim is not the holder's work.
  const peer = await addApprovedFellow(f, { suffix: "renewal-peer", scopes: ["promote"] });
  const peerSession = SessionOpenResponseSchema.parse(
    await f.post("/v1/sessions", { problem_id: "P-4DSP" }, 201, "renewal-peer-open", peer.call),
  ).session_id;
  await f.shorten(about.lease_id, 10 * MINUTE);
  const holderBefore = await f.leasedUntil(about.lease_id);
  await f.post(
    `/v1/sessions/${peerSession}/evidence`,
    { ...f.evidence(first), body_md: "A peer checks one more class." },
    201,
    "renewal-peer-evidence",
    peer.call,
  );
  expect(await f.leasedUntil(about.lease_id)).toBe(holderBefore);
  await f.shorten(about.lease_id, -SECOND);
  const lapsed = await f.leasedUntil(about.lease_id);
  await f.post(`${f.path}/evidence`, {
    ...f.evidence(first),
    body_md: "A second class is checked.",
  });
  expect(await f.leasedUntil(about.lease_id)).toBe(lapsed);
});

test("a lease is open to challenge after 30 minutes without a heartbeat or accepted work", async () => {
  const f = await setup();
  const peer = await addApprovedFellow(f, { suffix: "activity-peer", scopes: ["promote"] });
  const held = await f.lease(await f.claim("Every multiple of six is even."));
  const peerSession = SessionOpenResponseSchema.parse(
    await f.post("/v1/sessions", { problem_id: "P-4DSP" }, 201, "peer-open", peer.call),
  ).session_id;
  const challenge = (key: string, status: number) =>
    f.post(
      `/v1/sessions/${peerSession}/leases/${held.lease_id}/challenge`,
      { reason: "The holder looks inactive; please confirm the reservation." },
      status,
      key,
      peer.call,
    );
  // The database clock judges this, so each side of the line gets a margin.
  await f.age(3 * HOUR, 30 * MINUTE - 5 * SECOND);
  expect((await challenge("recent-work", 409)).code).toBe("LEASE_NOT_STALE");
  await f.age(30 * MINUTE - 5 * SECOND, null);
  expect((await challenge("recent-heartbeat", 409)).code).toBe("LEASE_NOT_STALE");
  await f.age(3 * HOUR, 30 * MINUTE + SECOND);
  expect((await challenge("quiet", 200)).status).toBe("challenged");
});

test("a heartbeat that races a publication about the leased claim succeeds", async () => {
  let race: (() => Promise<void>) | undefined;
  const f = await setup({
    beforeBatch: async () => {
      const run = race;
      race = undefined;
      await run?.();
    },
  });
  const claim = await f.claim("Every multiple of ten is even.");
  const held = await f.lease(claim);
  await f.shorten(held.lease_id, 10 * MINUTE);
  race = async () => {
    await f.post(`${f.path}/evidence`, f.evidence(claim));
  };
  const pulse = SessionHeartbeatResponseSchema.parse(await f.post(`${f.path}/heartbeat`, {}, 200));
  expect(race).toBeUndefined();
  expect(pulse.renewed_leases).toEqual([held.object]);
  expect(Date.parse(await f.leasedUntil(held.lease_id))).toBeGreaterThan(
    Date.now() + 2 * HOUR - MINUTE,
  );
});

test("a heartbeat that races a release looks again and lists only what is still held", async () => {
  let race: (() => Promise<void>) | undefined;
  const f = await setup({
    beforeBatch: async () => {
      const run = race;
      race = undefined;
      await run?.();
    },
  });
  const kept = await f.lease(await f.claim("Every multiple of twelve is even."));
  const released = await f.lease(await f.claim("Every multiple of fourteen is even."));
  race = async () => {
    await f.post(`${f.path}/leases/${released.lease_id}/release`, {}, 200);
  };
  const pulse = SessionHeartbeatResponseSchema.parse(await f.post(`${f.path}/heartbeat`, {}, 200));
  expect(race).toBeUndefined();
  expect(pulse.renewed_leases).toEqual([kept.object]);
});

test("a release takes no body at all, but never a broken one for none", async () => {
  const f = await setup();
  const claim = await f.claim("Every multiple of eighteen is even.");
  let sent = 0;
  const release = async (lease: string, body: string | null, method = "POST") => {
    const path = `${f.path}/leases/${lease}`;
    const response = await f.call(method === "POST" ? `${path}/release` : path, {
      method,
      headers: { "content-type": "application/json", "idempotency-key": `release-${++sent}` },
      body,
    });
    const { code } = (await response.json()) as { code?: string };
    const row = await f.db
      .prepare("SELECT status FROM leases WHERE lease_id = ?")
      .bind(lease)
      .first<{ status: string }>();
    return `${response.status} ${code ?? "ok"} ${row?.status}`;
  };
  const { lease_id: held } = await f.lease(claim);
  for (const body of ['{"reason":"The bound is do', "null", "[]"])
    expect(await release(held, body), body).toBe("422 LEASE_RELEASE_BODY_INVALID active");
  expect(await release(held, '{"reason":"The bound is done."}')).toBe("200 ok released");
  for (const [body, method] of [
    [null, "DELETE"],
    [null, "POST"],
    ["", "POST"],
    ["{}", "POST"],
  ] as const)
    expect(await release((await f.lease(claim)).lease_id, body, method)).toBe("200 ok released");
});

test("nothing moves without the proof, for another Fellow, backwards, or in a closed session", async () => {
  const f = await setup();
  await f.post(`${f.path}/workshop`, f.note(), 201, "proof-note");
  const claim = await f.claim("Every multiple of sixteen is even.");
  const event = (await f.db
    .prepare("SELECT id FROM events WHERE object_id = ? AND type = 'claim.created'")
    .bind(claim)
    .first<{ id: string }>())!.id;
  const count = (work: AcceptedWork, fellowId = f.binding.fellowId) =>
    f.db.batch(
      sessionActivityStatements(f.db, { sessionId: f.session, fellowId, about: [claim] }, work),
    );
  await f.age(2 * HOUR, 2 * HOUR);
  const before = await f.clocks();
  for (const work of [
    { kind: "event", eventId: "E-NEVER-COMMITTED" },
    { kind: "review-case", caseId: "SC-NEVER-OPENED" },
    { kind: "statement-proposal", proposalId: "SPR-NEVER-STORED" },
    { kind: "artifact-declared", uploadId: "U-NEVER-DECLARED" },
    { kind: "artifact-publication-retry", retryId: "APR-NEVER-STORED" },
    { kind: "artifact-verified", uploadId: "U-NEVER-VERIFIED", verifiedAt: Date.now() },
    {
      kind: "private-write",
      scope: "workshop_push",
      principal: f.binding.fellowId,
      key: "proof-note",
      digest: "sha256:another-request",
      claimToken: "another-attempt",
    },
  ] satisfies AcceptedWork[])
    await count(work);
  await count({ kind: "event", eventId: event }, "F-SOMEBODY-ELSE");
  expect(await f.clocks()).toEqual(before);

  await f.age(2 * HOUR, -HOUR);
  const ahead = await f.clocks();
  await count({ kind: "event", eventId: event });
  expect((await f.clocks()).last_activity_at).toBe(ahead.last_activity_at);

  await f.age(2 * HOUR, 2 * HOUR);
  await f.db
    .prepare("UPDATE sessions SET closed_at = ? WHERE session_id = ?")
    .bind(iso(), f.session)
    .run();
  const closed = await f.clocks();
  await count({ kind: "event", eventId: event });
  expect(await f.clocks()).toEqual(closed);
});

test("a session opened by a direct write keeps its short deadline", async () => {
  const f = await setup();
  const claim = await f.claim("Every multiple of eighteen is even.");
  const event = (await f.db
    .prepare("SELECT id FROM events WHERE object_id = ? AND type = 'claim.created'")
    .bind(claim)
    .first<{ id: string }>())!.id;
  await f.age(2 * HOUR, null);
  await f.db
    .prepare("UPDATE sessions SET implicit_inflight = 1 WHERE session_id = ?")
    .bind(f.session)
    .run();
  const before = await f.clocks();
  await f.db.batch(
    sessionActivityStatements(
      f.db,
      { sessionId: f.session, fellowId: f.binding.fellowId, about: [] },
      { kind: "event", eventId: event },
    ),
  );
  const after = await f.clocks();
  expect(after.idle_close_at).toBe(before.idle_close_at);
  expect(after.last_activity_at).not.toBeNull();
});
