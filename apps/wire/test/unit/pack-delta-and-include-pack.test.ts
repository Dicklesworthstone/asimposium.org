import { describe, expect, test } from "bun:test";
import { PackResponseSchema, SessionOpenResponseSchema } from "@asimposium/contracts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import { EnrollmentService } from "../../src/enrollment/service.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";
import { fixture } from "../support/session-routes.ts";

async function setupSessionHarness() {
  const f = await fixture();
  const authority = new EnrollmentService({
    stoaOrigin: "https://a-staging.asimposium.org",
    agoraOrigin: "https://staging.asimposium.org",
    store: new D1EnrollmentStore(f.db),
    replayProtector: f.replayProtector,
  });
  const router = createSessionRouter({
    service: authority,
    replayProtector: f.replayProtector,
  });
  const call = (path: string, init: RequestInit = {}) =>
    router.fetch(
      new Request(`https://a-staging.asimposium.org${path}`, {
        ...init,
        headers: { authorization: `Bearer ${f.token}`, ...init.headers },
      }),
      f.env,
    );
  const post = (path: string, body: unknown, idempotencyKey: string) =>
    call(path, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
  return { f, call, post };
}

describe("M-04 Lever 3: session include_pack='working' and signed delta-cursor packs", () => {
  test("POST /v1/sessions with include_pack='working' embeds fresh working pack and replays live state", async () => {
    const { call, post } = await setupSessionHarness();

    const opened = await post(
      "/v1/sessions",
      { problem_id: "P-4DSP", intent: "explore", include_pack: "working" },
      "m04-open-with-pack-1",
    );
    expect(opened.status, await opened.clone().text()).toBe(201);
    expect(opened.headers.get("x-asimp-internal-include-pack")).toBeNull();
    const baseDigest = opened.headers.get("x-asimp-base-digest");
    expect(baseDigest).toMatch(/^[a-f0-9]{64}$/);
    const body = SessionOpenResponseSchema.parse(await opened.json());
    expect(body.working_pack).toBeDefined();
    expect(body.working_pack?.profile).toBe("working");
    expect(body.working_pack?.session).toBe(body.session_id);

    // Mutate standing private workshop state, then replay the SAME open key:
    // replay must compose a FRESH working pack reflecting the new draft rather than stale bytes.
    const canary = "FRESH-REPLAY-WORKSHOP-DRAFT-M04";
    const pushed = await post(
      `/v1/sessions/${body.session_id}/workshop`,
      {
        type: "note",
        title: canary,
        body_md: `${canary}: ensures idempotency replay never serves stale pack content.`,
        relates_to: [],
      },
      "m04-workshop-push-1",
    );
    expect(pushed.status, await pushed.clone().text()).toBe(201);

    const replayed = await post(
      "/v1/sessions",
      { problem_id: "P-4DSP", intent: "explore", include_pack: "working" },
      "m04-open-with-pack-1",
    );
    expect(replayed.status, await replayed.clone().text()).toBe(200);
    expect(replayed.headers.get("x-asimp-internal-include-pack")).toBeNull();
    const replayedDigest = replayed.headers.get("x-asimp-base-digest");
    expect(replayedDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(replayedDigest).not.toBe(baseDigest);
    const replayedText = await replayed.text();
    const replayedBody = SessionOpenResponseSchema.parse(JSON.parse(replayedText));
    expect(replayedBody.working_pack).toBeDefined();
    expect(replayedText).toContain(canary);

    // Also verify default POST /v1/sessions without include_pack omits working_pack cleanly.
    const closed = await post(
      `/v1/sessions/${body.session_id}/close`,
      { handback: "Closing before plain open test." },
      "m04-close-1",
    );
    expect(closed.status, await closed.clone().text()).toBe(201);
    const plainOpen = await post(
      "/v1/sessions",
      { problem_id: "P-4DSP", intent: "explore" },
      "m04-open-plain-2",
    );
    expect(plainOpen.status, await plainOpen.clone().text()).toBe(201);
    const plainBody = SessionOpenResponseSchema.parse(await plainOpen.json());
    expect(plainBody.working_pack).toBeUndefined();
    expect(plainOpen.headers.get("x-asimp-internal-include-pack")).toBeNull();
    void call;
  });

  test("GET /v1/sessions/:id/pack?since=&base_digest= strips matched standing items and fails closed on mismatch or mutation", async () => {
    const { call, post } = await setupSessionHarness();
    const opened = await post(
      "/v1/sessions",
      { problem_id: "P-4DSP", intent: "explore" },
      "m04-delta-open-1",
    );
    expect(opened.status).toBe(201);
    const { session_id: sessionId } = SessionOpenResponseSchema.parse(await opened.json());

    // Populate standing workshop context so the working pack reflects realistic session state.
    for (let i = 1; i <= 3; i += 1) {
      const draft = await post(
        `/v1/sessions/${sessionId}/workshop`,
        {
          type: "note",
          title: `Standing draft ${i} for delta compression benchmark`,
          body_md: `Detailed working derivation ${i}: ${"bounded spectral inequality and verification trace ".repeat(8)}`,
          relates_to: [],
        },
        `m04-delta-seed-draft-${i}`,
      );
      expect(draft.status, await draft.clone().text()).toBe(201);
    }

    // 1. Full working pack exposes x-asimp-base-digest
    const fullRes = await call(`/v1/sessions/${sessionId}/pack?profile=working`);
    expect(fullRes.status, await fullRes.clone().text()).toBe(200);
    const fullText = await fullRes.text();
    const fullPack = PackResponseSchema.parse(JSON.parse(fullText));
    const baseDigest = fullRes.headers.get("x-asimp-base-digest");
    expect(baseDigest).toMatch(/^[a-f0-9]{64}$/);
    expect(fullPack.items.length).toBeGreaterThan(1);

    // 2. Matching base_digest + since returns compact delta pack with explicit omission disclosure
    const deltaRes = await call(
      `/v1/sessions/${sessionId}/pack?profile=working&since=${fullPack.cursor}&base_digest=${baseDigest}`,
    );
    expect(deltaRes.status, await deltaRes.clone().text()).toBe(200);
    expect(deltaRes.headers.get("x-asimp-delta-mode")).toBe("delta");
    expect(deltaRes.headers.get("x-asimp-delta-since")).toBe(String(fullPack.cursor));
    expect(deltaRes.headers.get("x-asimp-base-digest")).toBe(baseDigest);
    const deltaText = await deltaRes.text();
    const deltaPack = PackResponseSchema.parse(JSON.parse(deltaText));
    expect(deltaPack.omitted.some((entry) => entry.reason === "delta_base_matched")).toBe(true);
    expect(deltaPack.items.length).toBeLessThan(fullPack.items.length);
    expect(deltaText.length).toBeLessThan(Math.floor(fullText.length * 0.6));

    // 3. PLANTED NEGATIVE: forged/mismatched base_digest fails closed to full-fallback
    const forgedDigest = "0".repeat(64);
    const fallbackRes = await call(
      `/v1/sessions/${sessionId}/pack?profile=working&since=${fullPack.cursor}&base_digest=${forgedDigest}`,
    );
    expect(fallbackRes.status).toBe(200);
    expect(fallbackRes.headers.get("x-asimp-delta-mode")).toBe("full-fallback");
    expect(fallbackRes.headers.get("x-asimp-delta-fallback-reason")).toBe("base_digest_mismatch");
    expect(fallbackRes.headers.get("x-asimp-base-digest")).toBe(baseDigest);
    const fallbackPack = PackResponseSchema.parse(await fallbackRes.json());
    expect(fallbackPack.items.length).toBe(fullPack.items.length);

    // 4. PLANTED NEGATIVE: standing mutation (new private draft) invalidates prior base_digest -> full-fallback
    const mutationCanary = "STANDING-MUTATION-INVALIDATES-DELTA-M04";
    const pushed = await post(
      `/v1/sessions/${sessionId}/workshop`,
      {
        type: "note",
        title: mutationCanary,
        body_md: `${mutationCanary}: standing context changed, delta must fail closed.`,
        relates_to: [],
      },
      "m04-delta-mutation-1",
    );
    expect(pushed.status).toBe(201);
    const postMutRes = await call(
      `/v1/sessions/${sessionId}/pack?profile=working&since=${fullPack.cursor}&base_digest=${baseDigest}`,
    );
    expect(postMutRes.status).toBe(200);
    expect(postMutRes.headers.get("x-asimp-delta-mode")).toBe("full-fallback");
    expect(postMutRes.headers.get("x-asimp-delta-fallback-reason")).toBe("base_digest_mismatch");
    const postMutText = await postMutRes.text();
    expect(postMutText).toContain(mutationCanary);

    // 5. PLANTED NEGATIVE: malformed or unpaired base_digest fails with 400 CURSOR_INVALID
    for (const badQuery of [
      `profile=working&base_digest=${baseDigest}`,
      `profile=working&since=${fullPack.cursor}&base_digest=not-a-hex-digest`,
      `profile=working&since=${fullPack.cursor}&base_digest=${baseDigest}&base_digest=${baseDigest}`,
    ]) {
      const badRes = await call(`/v1/sessions/${sessionId}/pack?${badQuery}`);
      expect(badRes.status, badQuery).toBe(400);
      expect((await badRes.json()) as { code: string }).toMatchObject({ code: "CURSOR_INVALID" });
    }
  });
});
