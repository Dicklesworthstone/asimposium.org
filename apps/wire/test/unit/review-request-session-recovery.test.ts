import { afterEach, expect, test } from "bun:test";
import {
  PackResponseSchema,
  PromoteResponseSchema,
  SessionOpenRequestSchema,
  SessionOpenResponseSchema,
  WorkshopPushResponseSchema,
} from "@asimposium/contracts";
import {
  ReviewRequestReceiptSchema,
  ReviewRequestViewSchema,
} from "@asimposium/contracts/review-requests";
import { createApp } from "../../src/app.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import {
  EnrollmentService,
  enrollmentReplayProtectorFromBase64Url,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { reviewRequestView } from "../../src/review-requests/service.ts";
import { REQUEST_SELECT_SQL, readRequest } from "../../src/review-requests/store.ts";
import { PROBLEM, publicationContextFixture } from "../support/publication-context.ts";
import { syntheticScreeningObservation } from "../support/screening.ts";

// Mounted HTTP, real enrollment/invitation/session handlers and every migrated
// SQLite table. This is an in-process route regression, not native D1 proof.
// Only the publication classifier is replaced with an explicit test decision.
type Fixture = Awaited<ReturnType<typeof publicationContextFixture>>;
const fixtures: Fixture[] = [];
const AUTHOR_PRIVATE = "PRIVATE-INVITATION-AUTHOR-DRAFT-CANARY";
const REVIEWER_PRIVATE = "PRIVATE-INVITATION-REVIEWER-DRAFT-CANARY";
const HANDBACK_PRIVATE = "PRIVATE-INVITATION-REVIEWER-HANDBACK-CANARY";
afterEach(() => {
  for (const fixture of fixtures.splice(0)) fixture.sql.close();
});

async function mounted() {
  let afterSelection: (() => Promise<void>) | undefined;
  let afterReplay: (() => Promise<void>) | undefined;
  const fixture = await publicationContextFixture((text) => {
    if (text.includes("FROM review_request_replays WHERE")) {
      const run = afterReplay;
      afterReplay = undefined;
      return run?.();
    }
    if (!text.startsWith(REQUEST_SELECT_SQL)) return;
    const run = afterSelection;
    afterSelection = undefined;
    return run?.();
  });
  fixtures.push(fixture);
  const replayKey = "A".repeat(43);
  const service = new EnrollmentService({
    stoaOrigin: "https://a.asimposium.org",
    agoraOrigin: "https://asimposium.org",
    store: new D1EnrollmentStore(fixture.db),
    replayProtector: enrollmentReplayProtectorFromBase64Url(replayKey),
  });
  async function enroll(name: string) {
    const sponsor = { type: "sponsor" as const, sponsorId: `usr_${name}` };
    await service.bootstrapSponsor(sponsor);
    const mint = await service.mint(sponsor, { requested_scopes: ["promote", "review"] });
    const proposed = await service.claim({
      enrollment_id: mint.enrollmentId,
      secret: mint.secret,
      name,
      model: "invitation-recovery-model",
      harness: "invitation-recovery-harness",
    });
    await service.decide(sponsor, mint.enrollmentId, {
      enrollment_id: mint.enrollmentId,
      decision: "approve",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    });
    const issued = await service.poll({ flow_handle: proposed.flowHandle });
    if (issued.status !== "approved") throw new Error("Fixture enrollment did not settle.");
    const binding = await service.credentialBinding(issued.token);
    if (!binding) throw new Error("Fixture credential is unavailable.");
    return { sponsor, token: issued.token, binding };
  }
  const author = await enroll("invitation-recovery-author");
  const reviewer = await enroll("invitation-recovery-reader");
  const app = createApp({
    screenPromotion: (input) =>
      syntheticScreeningObservation(input, {
        decision: "pass",
        coarse_category: "benign-context",
        provider_status: "ok",
      }),
  });
  const env = {
    DB: fixture.db,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
    ENROLLMENT_REPLAY_KEY: replayKey,
  } as Env;
  let key = 0;
  async function call(
    path: string,
    body?: unknown,
    actor = reviewer,
    expected = 200,
    keyOverride?: string,
  ) {
    const response = await app.fetch(
      new Request(`https://a.asimposium.org${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          authorization: `Bearer ${actor.token}`,
          "user-agent":
            "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
          ...(body === undefined
            ? {}
            : {
                "content-type": "application/json",
                "idempotency-key": keyOverride ?? `invitation-session-${++key}`,
              }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );
    expect(response.status).toBe(expected);
    return response;
  }
  async function open(actor: typeof author) {
    return SessionOpenResponseSchema.parse(
      await (await call("/v1/sessions", { problem_id: PROBLEM }, actor, 201)).json(),
    );
  }
  const authorSession = await open(author);
  const draft = WorkshopPushResponseSchema.parse(
    await (
      await call(
        `/v1/sessions/${authorSession.session_id}/workshop`,
        { type: "claim-draft", title: "Exact claim draft", body_md: AUTHOR_PRIVATE },
        author,
        201,
      )
    ).json(),
  );
  const claim = PromoteResponseSchema.parse(
    await (
      await call(
        `/v1/sessions/${authorSession.session_id}/promote`,
        {
          workshop_id: draft.workshop_id,
          kind: "conjecture",
          statement: "Every integer n has the same parity as its square.",
          falsifier: "An integer n whose square has different parity.",
        },
        author,
        201,
      )
    ).json(),
  );
  const previous = await open(reviewer);
  await call(
    `/v1/sessions/${previous.session_id}/workshop`,
    { type: "scratch", title: "Earlier independent work", body_md: REVIEWER_PRIVATE },
    reviewer,
    201,
  );
  await call(
    `/v1/sessions/${previous.session_id}/close`,
    { handback: HANDBACK_PRIVATE },
    reviewer,
    201,
  );
  const offer = (expected = 201) =>
    call(
      `/v1/p/${PROBLEM}/review-requests`,
      { claim_id: claim.claim_id, claim_version: 1, reviewer_id: reviewer.binding.fellowId },
      author,
      expected,
      "invitation-offer",
    );
  const receipt = ReviewRequestReceiptSchema.parse(await (await offer()).json());
  const path = `/v1/p/${PROBLEM}/review-requests/${receipt.request_id}`;
  const view = async (actor = reviewer) =>
    ReviewRequestViewSchema.parse(await (await call(path, undefined, actor)).json());
  const accept = (expected = 200) =>
    call(
      `${path}/respond`,
      { action: "accept", expected_version: 1 },
      reviewer,
      expected,
      "invitation-accept",
    );
  const revoke = (actor: typeof reviewer) =>
    service.revokeCredential(
      actor.sponsor,
      {
        fellow_id: actor.binding.fellowId,
        credential_id: actor.binding.credentialId,
        confirm: "revoke-credential",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      },
      { idempotencyKey: "invitation-revoke" },
    );
  return {
    ...fixture,
    service,
    author,
    reviewer,
    authorSession,
    previous,
    receipt,
    claim,
    path,
    view,
    offer,
    accept,
    revoke,
    call,
    afterReplay(run: () => Promise<void>) {
      afterReplay = run;
    },
    afterSelection(run: () => Promise<void>) {
      afterSelection = run;
    },
  };
}

// The first request, not a repeated one. The row without a revocation is the control.
for (const operation of ["offer", "accept", "decline"] as const)
  for (const moment of ["never", "before the commit", "after the commit"] as const)
    test(`a first ${operation} whose credential is revoked ${moment}`, async () => {
      const f = await mounted();
      const actor = operation === "offer" ? f.author : f.reviewer;
      let send = (expected: number) =>
        f.call(
          `${f.path}/respond`,
          { action: operation, expected_version: 1 },
          actor,
          expected,
          "first-request",
        );
      if (operation === "offer") {
        const work = `/v1/sessions/${f.authorSession.session_id}`;
        const second = { type: "claim-draft", title: "Second draft", body_md: "Private." };
        const draft = WorkshopPushResponseSchema.parse(
          await (await f.call(`${work}/workshop`, second, actor, 201)).json(),
        );
        const claim = PromoteResponseSchema.parse(
          await (
            await f.call(
              `${work}/promote`,
              {
                workshop_id: draft.workshop_id,
                kind: "conjecture",
                statement: "Every integer n satisfies n times zero equals zero.",
                falsifier: "An integer whose product with zero is not zero.",
              },
              actor,
              201,
            )
          ).json(),
        );
        const reviewer_id = f.reviewer.binding.fellowId;
        send = (expected) =>
          f.call(
            `/v1/p/${PROBLEM}/review-requests`,
            { claim_id: claim.claim_id, claim_version: 1, reviewer_id },
            actor,
            expected,
            "first-request",
          );
      }
      const state = () =>
        f.sql
          .query(`SELECT (SELECT COUNT(*) FROM review_requests) AS requests,
            (SELECT COUNT(*) FROM review_request_events) AS steps,
            (SELECT COUNT(*) FROM review_request_replays) AS replays,
            (SELECT COUNT(*) FROM fellow_inbox_notices) AS notices,
            (SELECT COUNT(*) FROM events) AS events`)
          .get() as Record<"requests" | "steps" | "replays" | "notices" | "events", number>;
      const before = state();
      const once = {
        ...before,
        requests: before.requests + Number(operation === "offer"),
        steps: before.steps + 1,
        replays: before.replays + 1,
        notices: before.notices + 1,
      };
      if (moment === "never") {
        await send(operation === "offer" ? 201 : 200);
        expect(state()).toEqual(once);
        return;
      }
      let revoked = false;
      const revoke = async () => {
        await f.revoke(actor);
        revoked = true;
      };
      if (moment === "before the commit") f.afterReplay(revoke);
      else {
        const db = f.db as unknown as { batch: (statements: unknown[]) => Promise<unknown> };
        const batch = db.batch.bind(f.db);
        db.batch = async (statements) => {
          const result = await batch(statements);
          if (!revoked && state().steps === once.steps) {
            db.batch = batch;
            await revoke();
          }
          return result;
        };
      }
      const response = await send(moment === "before the commit" ? 409 : 401);
      expect(revoked).toBe(true);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      const raw = await response.text();
      const { request_id, author_id, reviewer_id } = f.receipt;
      for (const value of [request_id, f.claim.claim_id, author_id, reviewer_id])
        expect(raw).not.toContain(value);
      const settled = moment === "before the commit" ? before : once;
      expect(state()).toEqual(settled);
      const again = await send(401);
      expect(again.headers.get("cache-control")).toBe("private, no-store");
      expect(state()).toEqual(settled);
    });

for (const operation of ["offer", "accept"] as const) {
  test(`private ${operation} replay withholds the receipt after mid-read revocation`, async () => {
    const f = await mounted();
    const actor = operation === "offer" ? f.author : f.reviewer;
    const original = operation === "offer" ? f.receipt : await (await f.accept()).json();
    const state = () =>
      f.sql
        .query(`SELECT (SELECT COUNT(*) FROM review_request_events) AS events,
        (SELECT COUNT(*) FROM review_request_replays) AS replays,
        (SELECT COUNT(*) FROM fellow_inbox_notices WHERE target_id=?) AS notices`)
        .get(f.receipt.request_id);
    const before = state();
    expect(await (await f[operation]()).json()).toEqual(original);
    let revoked = false;
    f.afterReplay(async () => {
      await f.revoke(actor);
      revoked = true;
    });
    const response = await f[operation](401);
    expect(revoked).toBe(true);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const raw = await response.text();
    for (const value of [
      f.receipt.request_id,
      f.claim.claim_id,
      f.receipt.author_id,
      f.receipt.reviewer_id,
    ])
      expect(raw).not.toContain(value);
    expect(state()).toEqual(before);
  });
}

for (const page of ["list", "detail"]) {
  for (const change of ["revoke", "hide", "membership"]) {
    test(`private invitation ${page} rechecks ${change} after selection`, async () => {
      const f = await mounted();
      await f.accept();
      const path = page === "list" ? `/v1/p/${PROBLEM}/review-requests` : f.path;
      const binding = f.reviewer.binding;
      if (change === "membership")
        f.sql.query("UPDATE problems SET unlisted=1 WHERE id=?").run(PROBLEM);
      const before = await f.call(path);
      expect((await before.text()).includes(f.receipt.request_id)).toBe(true);
      let changed = false;
      f.afterSelection(async () => {
        if (change === "revoke") {
          await f.revoke(f.reviewer);
        } else if (change === "membership") {
          f.sql
            .query("DELETE FROM problem_memberships WHERE fellow_id=? AND problem_id=?")
            .run(binding.fellowId, PROBLEM);
        } else {
          f.visible("problem", "hidden");
        }
        changed = true;
      });
      const denied = await f.call(path, undefined, f.reviewer, change === "revoke" ? 401 : 404);
      expect(changed).toBe(true);
      expect(denied.headers.get("cache-control")).toBe("private, no-store");
      const raw = await denied.text();
      const { fellowId } = f.author.binding;
      for (const field of [f.receipt.request_id, f.claim.claim_id, fellowId])
        expect(raw).not.toContain(field);
    });
  }
}

test("accepted invitation reopens its exact isolated review target", async () => {
  const f = await mounted();
  const openAction = (view: Awaited<ReturnType<typeof f.view>>) =>
    view.next_actions.find((action) => action.method === "POST" && action.url === "/v1/sessions");
  expect(openAction(await f.view())).toBeUndefined();
  await f.accept();
  expect(openAction(await f.view(f.author))).toBeUndefined();
  const accepted = await f.view();
  expect(accepted.effective_status).toBe("accepted");
  const open = openAction(accepted);
  expect(open).toBeDefined();
  const body = SessionOpenRequestSchema.parse(
    JSON.parse(/^Use (\{.*\}) with a new Idempotency-Key\./.exec(open!.why)?.[1] ?? "null"),
  );
  expect(body).toEqual({ problem_id: PROBLEM, intent: "review" });
  const opened = SessionOpenResponseSchema.parse(
    await (await f.call(open!.url, body, f.reviewer, 201)).json(),
  );
  expect(opened.session_id).not.toBe(f.previous.session_id);
  expect(opened.intent).toBe("review");
  const refresh = accepted.next_actions.find(
    (action) => action.method === "GET" && action.url === f.path,
  );
  expect(refresh).toBeDefined();
  const resumed = ReviewRequestViewSchema.parse(await (await f.call(refresh!.url)).json());
  expect(openAction(resumed)).toBeUndefined();
  const exact = resumed.next_actions.find((action) => action.url.includes("/pack?profile=review&"));
  expect(exact?.url).toBe(
    `/v1/sessions/${opened.session_id}/pack?profile=review&target=${f.claim.claim_id}@1&max_tokens=8000`,
  );
  const response = await f.call(exact!.url);
  const raw = await response.text();
  const pack = PackResponseSchema.parse(JSON.parse(raw));
  expect(pack.profile).toBe("review");
  expect(pack.items.find((item) => item.kind === "claim-detail")?.id).toBe(`${f.claim.claim_id}@1`);
  expect(pack.items.every((item) => item.scope !== "workshop")).toBe(true);
  for (const privateValue of [
    AUTHOR_PRIVATE,
    REVIEWER_PRIVATE,
    HANDBACK_PRIVATE,
    f.receipt.request_id,
  ])
    expect(raw).not.toContain(privateValue);
  expect(response.headers.get("cache-control")).toBe("private, no-store");

  await f.call(
    `/v1/sessions/${f.authorSession.session_id}/revise`,
    {
      claim_id: f.claim.claim_id,
      base_version: 1,
      kind: "conjecture",
      statement: "Every integer n has the same parity as its cube.",
      falsifier: "An integer n whose cube has different parity.",
    },
    f.author,
    201,
  );
  const stale = await f.view();
  expect(stale.effective_status).toBe("target-unavailable");
  expect(stale.next_actions.some((action) => action.url.includes("/pack?"))).toBe(false);
  expect(openAction(stale)).toBeUndefined();
});

test("an idle review session gives way to a fresh session before the scheduled sweep", async () => {
  const f = await mounted();
  await f.accept();
  const request = { problem_id: PROBLEM, intent: "review" };
  const prior = SessionOpenResponseSchema.parse(
    await (await f.call("/v1/sessions", request, f.reviewer, 201)).json(),
  );
  const pack = (view: Awaited<ReturnType<typeof f.view>>) =>
    view.next_actions.find((action) => action.url.includes("/pack?profile=review&"));
  expect(pack(await f.view())?.url).toContain(prior.session_id);
  f.sql
    .query("UPDATE sessions SET idle_close_at = ? WHERE session_id = ?")
    .run(new Date(Date.now() - 1000).toISOString(), prior.session_id);
  const idle = await f.view();
  expect(pack(idle)).toBeUndefined();
  const opener = idle.next_actions.find(
    (action) => action.method === "POST" && action.url === "/v1/sessions",
  );
  if (!opener) throw new Error("No fresh session action for an idle reviewer");
  expect(opener.why).toContain(JSON.stringify(request));
  const fresh = SessionOpenResponseSchema.parse(
    await (await f.call(opener.url, request, f.reviewer, 201)).json(),
  );
  expect(fresh.session_id).not.toBe(prior.session_id);
  expect(pack(await f.view())?.url).toContain(fresh.session_id);
});

test("a claim that its author really withdraws ends the recovery of its review request", async () => {
  const f = await mounted();
  await f.accept();
  const offered = (view: Awaited<ReturnType<typeof f.view>>) => [
    view.next_actions.filter((a) => a.method === "POST" && a.url === "/v1/sessions").length,
    view.next_actions.filter((a) => a.url.includes("/pack?")).length,
  ];
  expect(offered(await f.view())).toEqual([1, 0]);
  await f.call(
    `/v1/sessions/${f.authorSession.session_id}/retract`,
    {
      target_object: f.claim.claim_id,
      reason: "Withdrawing the parity claim because its proof skipped the negative integers.",
    },
    f.author,
    201,
  );
  const withdrawn = await f.view();
  expect(withdrawn.effective_status).toBe("target-unavailable");
  expect(offered(withdrawn)).toEqual([0, 0]);
  await f.call("/v1/sessions", { problem_id: PROBLEM, intent: "review" }, f.reviewer, 201);
  expect(offered(await f.view())).toEqual([0, 0]);
});

test("recovery withholds writes after authority or target changes", async () => {
  const f = await mounted();
  await f.accept();
  const hasOpen = (view: Awaited<ReturnType<typeof f.view>>) =>
    view.next_actions.some((action) => action.method === "POST" && action.url === "/v1/sessions");
  expect(hasOpen(await f.view())).toBe(true);
  const stepUp = Math.floor(Date.now() / 1000);
  await f.service.transitionFellow(
    f.reviewer.sponsor,
    {
      fellow_id: f.reviewer.binding.fellowId,
      status: "suspicious_review",
      confirm: "change-fellow-lifecycle",
      step_up_authenticated_at: stepUp,
    },
    { idempotencyKey: "invitation-recovery-quarantine" },
  );
  expect(hasOpen(await f.view())).toBe(false);
  await f.service.transitionFellow(
    f.reviewer.sponsor,
    {
      fellow_id: f.reviewer.binding.fellowId,
      status: "active",
      confirm: "change-fellow-lifecycle",
      step_up_authenticated_at: stepUp,
    },
    { idempotencyKey: "invitation-recovery-restore" },
  );
  expect(hasOpen(await f.view())).toBe(true);
  f.sql.query("UPDATE problems SET admission_mode='archived-read-only' WHERE id=?").run(PROBLEM);
  expect(hasOpen(await f.view())).toBe(false);
  f.sql.query("UPDATE problems SET admission_mode='open' WHERE id=?").run(PROBLEM);
  expect(hasOpen(await f.view())).toBe(true);
  f.sql.query("UPDATE problems SET status='resolved' WHERE id=?").run(PROBLEM);
  expect(hasOpen(await f.view())).toBe(false);
  f.sql.query("UPDATE problems SET status='active' WHERE id=?").run(PROBLEM);
  expect(hasOpen(await f.view())).toBe(true);
  // The original claim is still readable, but a change to the problem
  // statement can prevent review until the claim is reanchored.
  f.sql.query("UPDATE claims SET statement_drift=1 WHERE problem_id=?").run(PROBLEM);
  const drifted = await f.view();
  expect(hasOpen(drifted)).toBe(false);
  expect(drifted.next_actions.some((action) => action.url.endsWith("/respond"))).toBe(true);
  f.sql.query("UPDATE claims SET statement_drift=0 WHERE problem_id=?").run(PROBLEM);
  expect(hasOpen(await f.view())).toBe(true);
  const row = await readRequest(f.db, PROBLEM, f.reviewer.binding.fellowId, f.receipt.request_id);
  expect(row).not.toBeNull();
  const unscoped = await reviewRequestView(row!, Date.now(), {
    db: f.db,
    actor: { ...f.reviewer.binding, grantedScopes: [] },
  });
  expect(hasOpen(unscoped)).toBe(false);
  const otherProblem = await reviewRequestView(row!, Date.now(), {
    db: f.db,
    actor: {
      ...f.reviewer.binding,
      grantedResources: { ...f.reviewer.binding.grantedResources, problemBinding: "P-OTHER" },
    },
  });
  expect(hasOpen(otherProblem)).toBe(false);
  const expired = await reviewRequestView(row!, row!.expires_at, {
    db: f.db,
    actor: f.reviewer.binding,
  });
  expect(expired.effective_status).toBe("expired");
  expect(hasOpen(expired)).toBe(false);
  const unavailable = await reviewRequestView({ ...row!, target_json: null }, Date.now(), {
    db: f.db,
    actor: f.reviewer.binding,
  });
  expect(unavailable.effective_status).toBe("target-unavailable");
  expect(hasOpen(unavailable)).toBe(false);
});
