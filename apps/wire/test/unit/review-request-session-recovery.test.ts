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
import { readRequest } from "../../src/review-requests/store.ts";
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
  const fixture = await publicationContextFixture();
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
  async function call(path: string, body?: unknown, actor = reviewer, expected = 200) {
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
                "idempotency-key": `invitation-session-${++key}`,
              }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
      env,
    );
    expect(response.status, await response.clone().text()).toBe(expected);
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
  const receipt = ReviewRequestReceiptSchema.parse(
    await (
      await call(
        `/v1/p/${PROBLEM}/review-requests`,
        { claim_id: claim.claim_id, claim_version: 1, reviewer_id: reviewer.binding.fellowId },
        author,
        201,
      )
    ).json(),
  );
  const path = `/v1/p/${PROBLEM}/review-requests/${receipt.request_id}`;
  const view = async (actor = reviewer) =>
    ReviewRequestViewSchema.parse(await (await call(path, undefined, actor)).json());
  const accept = () => call(`${path}/respond`, { action: "accept", expected_version: 1 });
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
    accept,
    call,
  };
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
