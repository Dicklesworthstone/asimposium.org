import { expect, test } from "bun:test";
import {
  PackResponseSchema,
  SessionOpenResponseSchema,
  SessionStatusResponseSchema,
} from "@asimposium/contracts";
import { fixture } from "../support/session-routes.ts";

// Mounted HTTP and actual SQL through the existing SQLite unit adapter. Native
// Workerd journeys remain separate; these tests do not claim hosted acceptance.
for (const [intent, profile] of [
  ["prove", "formal"],
  ["refute", "graveyard"],
  ["review", "review-queue"],
  ["sharpen-statement", "orient"],
] as const) {
  test(`session intent ${intent} supplies followable preparation through open, resume and working pack`, async () => {
    const f = await fixture();
    const response = await f.call("/v1/sessions", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "intent-open" },
      body: JSON.stringify({ problem_id: "P-4DSP", intent }),
    });
    expect(response.status).toBe(201);
    const opened = SessionOpenResponseSchema.parse(await response.json());
    const path = `/v1/sessions/${opened.session_id}`;
    const preparation = `${path}/pack?profile=${profile}`;
    expect(opened.next_actions[0]?.url).toBe(`${path}/pack?profile=working`);
    expect(
      opened.next_actions.some(({ method, url }) => method === "GET" && url === preparation),
    ).toBe(true);

    const status = await f.call(path);
    expect(status.status).toBe(200);
    expect(
      SessionStatusResponseSchema.parse(await status.json()).next_actions.some(
        ({ url }) => url === preparation,
      ),
    ).toBe(true);

    // Request text cannot replace the owned session hint. The implicit working
    // profile and legacy since semantics remain available for every intent.
    const responsePack = await f.call(`${path}/pack?since=0&max_tokens=8000&intent=explore`);
    expect(responsePack.status, await responsePack.clone().text()).toBe(200);
    const working = PackResponseSchema.parse(await responsePack.json());
    expect(working.profile).toBe("working");
    expect(working.next_actions.some(({ url }) => url === preparation)).toBe(true);
    const focused = await f.call(preparation);
    expect(focused.status, await focused.clone().text()).toBe(200);
    expect(PackResponseSchema.parse(await focused.json()).profile).toBe(profile);

    const full = await f.call(`${path}/pack?profile=full`);
    expect(full.status).toBe(200);
    const fullPack = PackResponseSchema.parse(await full.json());
    expect(fullPack.profile).toBe("full");
    expect(fullPack.next_actions.some(({ url }) => url === preparation)).toBe(false);
  });
}

test("session intent review preparation preserves its explicit private-context boundary", async () => {
  const f = await fixture();
  const open = await f.call("/v1/sessions", {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "review-intent-open" },
    body: JSON.stringify({ problem_id: "P-4DSP", intent: "review" }),
  });
  expect(open.status).toBe(201);
  const session = SessionOpenResponseSchema.parse(await open.json());
  const path = `/v1/sessions/${session.session_id}`;
  const canary = "PRIVATE-INTENT-REVIEW-DRAFT-CANARY";
  const pushed = await f.call(`${path}/workshop`, {
    method: "POST",
    headers: { "content-type": "application/json", "idempotency-key": "review-intent-note" },
    body: JSON.stringify({ type: "note", title: canary, body_md: canary }),
  });
  expect(pushed.status).toBe(201);
  const reviewAction = session.next_actions.find(({ url }) => url.endsWith("profile=review-queue"));
  expect(reviewAction).toBeDefined();
  const review = await f.call(reviewAction!.url);
  expect(review.status).toBe(200);
  const text = await review.text();
  expect(text).not.toContain(canary);
  const queue = PackResponseSchema.parse(JSON.parse(text));
  expect(queue.items.some(({ scope }) => scope === "workshop")).toBe(false);

  const working = await f.call(`${path}/pack?profile=working&max_tokens=8000`);
  expect(working.status).toBe(200);
  expect(await working.text()).toContain(canary);
});
