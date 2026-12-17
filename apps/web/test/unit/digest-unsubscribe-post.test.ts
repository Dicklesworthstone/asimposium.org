import { describe, expect, test } from "bun:test";
import { NextRequest } from "next/server";

import {
  DIGEST_UNSUBSCRIBE_PATH,
  DIGEST_UNSUBSCRIBE_POST_PATH,
  handleDigestUnsubscribePost,
} from "../../lib/digest-unsubscribe-post.ts";
import type { PublicEmailUnsubscribeOutcome } from "../../lib/email-unsubscribe-client.ts";
import { isDigestUnsubscribeFormPost, proxy } from "../../proxy.ts";

const SPONSOR = "usr_digestSponsor01";
const SIG = "AbCdEfGhIjKlMnOpQrStUvWxYz012345";
const SIGNED = `https://asimposium.org${DIGEST_UNSUBSCRIBE_PATH}?ref=unsub-${SPONSOR}&sig=${SIG}`;
const HANDLER = `https://asimposium.org${DIGEST_UNSUBSCRIBE_POST_PATH}?ref=unsub-${SPONSOR}&sig=${SIG}`;

function recorder(outcome: PublicEmailUnsubscribeOutcome) {
  const calls: { sponsor_id: string; ref: string; sig: string }[] = [];
  const unsubscribe = async (input: { sponsor_id: string; ref: string; sig: string }) => {
    calls.push({ ...input });
    return outcome;
  };
  return { calls, unsubscribe };
}

const DONE: PublicEmailUnsubscribeOutcome = {
  ok: true,
  data: {
    unsubscribed: true,
    sponsor_id: SPONSOR,
    digest_opt_in: false,
    updated_at: "2026-12-01T00:00:00.000Z",
  },
};

function oneClick(url: string, multipart = false): Request {
  if (multipart) {
    const body = new FormData();
    body.set("List-Unsubscribe", "One-Click");
    return new Request(url, { method: "POST", body });
  }
  return new Request(url, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body: "List-Unsubscribe=One-Click",
  });
}

describe("RFC 8058 one-click POSTs reach a handler instead of the page", () => {
  test("only plain POSTs to the exact signed page are rewritten", () => {
    const none = new Headers();
    const action = new Headers({ "next-action": "7f00" });
    expect(isDigestUnsubscribeFormPost("POST", DIGEST_UNSUBSCRIBE_PATH, none)).toBe(true);
    expect(isDigestUnsubscribeFormPost("POST", DIGEST_UNSUBSCRIBE_PATH, action)).toBe(false);
    expect(isDigestUnsubscribeFormPost("GET", DIGEST_UNSUBSCRIBE_PATH, none)).toBe(false);
    expect(isDigestUnsubscribeFormPost("POST", "/console/email-preferences", none)).toBe(false);
    expect(isDigestUnsubscribeFormPost("POST", `${DIGEST_UNSUBSCRIBE_PATH}/`, none)).toBe(false);
  });

  test("the proxy keeps the signed query on the rewrite and leaves GET and server actions alone", () => {
    const rewritten = proxy(
      new NextRequest(SIGNED, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded" },
        body: "List-Unsubscribe=One-Click",
      }),
    );
    const target = new URL(rewritten.headers.get("x-middleware-rewrite") ?? "");
    expect(target.pathname).toBe(DIGEST_UNSUBSCRIBE_POST_PATH);
    expect(target.searchParams.get("ref")).toBe(`unsub-${SPONSOR}`);
    expect(target.searchParams.get("sig")).toBe(SIG);
    expect(rewritten.headers.get("content-security-policy")).toContain("nonce-");

    expect(proxy(new NextRequest(SIGNED)).headers.get("x-middleware-rewrite")).toBeNull();
    const action = proxy(
      new NextRequest(SIGNED, { method: "POST", headers: { "next-action": "7f00" }, body: "[]" }),
    );
    expect(action.headers.get("x-middleware-rewrite")).toBeNull();
  });
});

describe("digest unsubscribe POST handler", () => {
  test("a urlencoded or multipart one-click POST unsubscribes with the signed query token", async () => {
    for (const multipart of [false, true]) {
      const { calls, unsubscribe } = recorder(DONE);
      const response = await handleDigestUnsubscribePost(oneClick(HANDLER, multipart), unsubscribe);
      expect(response.status).toBe(200);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(calls).toEqual([{ sponsor_id: SPONSOR, ref: `unsub-${SPONSOR}`, sig: SIG }]);
    }
  });

  test("a one-click POST with an unusable link never calls Stoa", async () => {
    for (const url of [
      `https://asimposium.org${DIGEST_UNSUBSCRIBE_POST_PATH}`,
      `${HANDLER}&sig=${SIG}`,
      `${HANDLER}&extra=1`,
      `https://asimposium.org${DIGEST_UNSUBSCRIBE_POST_PATH}?ref=unsub-not_a_sponsor!&sig=${SIG}`,
    ]) {
      const { calls, unsubscribe } = recorder(DONE);
      const response = await handleDigestUnsubscribePost(oneClick(url), unsubscribe);
      expect(response.status).toBe(400);
      expect(calls).toHaveLength(0);
    }
  });

  test("Stoa refusal and outage map to a bad link and a retryable 503", async () => {
    const refused = recorder({ ok: false, reason: "refused", status: 403 });
    expect((await handleDigestUnsubscribePost(oneClick(HANDLER), refused.unsubscribe)).status).toBe(
      400,
    );
    const down = recorder({ ok: false, reason: "unreachable" });
    const response = await handleDigestUnsubscribePost(oneClick(HANDLER), down.unsubscribe);
    expect(response.status).toBe(503);
    expect(response.headers.get("retry-after")).toBe("60");
  });

  test("mixed or repeated provider fields never submit a browser confirmation", async () => {
    const { unsubscribe, calls } = recorder(DONE);
    for (const values of [["One-Click"], ["One-Click", "One-Click"], [""]]) {
      const form = new FormData();
      form.set("ref", "unsub-usr_different");
      form.set("sig", SIG);
      for (const value of values) form.append("List-Unsubscribe", value);
      const request = new Request(HANDLER, { method: "POST", body: form });
      expect((await handleDigestUnsubscribePost(request, unsubscribe)).status).toBe(400);
    }
    const crossed = new Request(HANDLER, {
      method: "POST",
      body: new URLSearchParams({ ref: "unsub-usr_different", sig: SIG }),
    });
    const response = await handleDigestUnsubscribePost(crossed, unsubscribe);
    expect(response.headers.get("location")).toBe(`${DIGEST_UNSUBSCRIBE_PATH}?status=invalid`);
    expect(calls).toHaveLength(0);
  });

  test("a complete provider form is required even when the request arrives in chunks", async () => {
    const { unsubscribe, calls } = recorder(DONE);
    const text = "List-Unsubscribe=One-Click";
    const send = (parts: string[], length?: number) => {
      const headers = new Headers({ "content-type": "application/x-www-form-urlencoded" });
      if (length !== undefined) headers.set("content-length", String(length));
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          for (const part of parts) controller.enqueue(new TextEncoder().encode(part));
          controller.close();
        },
      });
      return handleDigestUnsubscribePost(
        new Request(HANDLER, { method: "POST", headers, body }),
        unsubscribe,
      );
    };
    expect((await send([text, "&", "x".repeat(16384)])).status).toBe(413);
    expect((await send([text], text.length + 1)).status).toBe(400);
    expect((await send([text], text.length - 1)).status).toBe(400);
    expect(calls).toHaveLength(0);
    expect((await send([text.slice(0, 5), text.slice(5)])).status).toBe(200);
    expect(calls).toHaveLength(1);
  });

  test("the confirmation form without JavaScript behaves like the server action", async () => {
    const form = new FormData();
    form.set("$ACTION_ID_7f00", "");
    form.set("ref", `unsub-${SPONSOR}`);
    form.set("sig", SIG);
    const { calls, unsubscribe } = recorder(DONE);
    const response = await handleDigestUnsubscribePost(
      new Request(HANDLER, { method: "POST", body: form }),
      unsubscribe,
    );
    expect(response.status).toBe(303);
    // Path only: the browser stays on the host it used, and ref/sig are dropped.
    expect(response.headers.get("location")).toBe(`${DIGEST_UNSUBSCRIBE_PATH}?status=done`);
    expect(calls).toEqual([{ sponsor_id: SPONSOR, ref: `unsub-${SPONSOR}`, sig: SIG }]);

    const refused = recorder({ ok: false, reason: "refused", status: 403 });
    const denied = await handleDigestUnsubscribePost(
      new Request(HANDLER, { method: "POST", body: form }),
      refused.unsubscribe,
    );
    expect(denied.headers.get("location")).toBe(`${DIGEST_UNSUBSCRIBE_PATH}?status=invalid`);
    const down = recorder({ ok: false, reason: "unreachable" });
    const later = await handleDigestUnsubscribePost(
      new Request(HANDLER, { method: "POST", body: form }),
      down.unsubscribe,
    );
    expect(later.headers.get("location")).toBe(`${DIGEST_UNSUBSCRIBE_PATH}?status=unavailable`);

    const missing = recorder(DONE);
    const invalid = await handleDigestUnsubscribePost(
      new Request(HANDLER, { method: "POST", body: new FormData() }),
      missing.unsubscribe,
    );
    expect(invalid.headers.get("location")).toBe(`${DIGEST_UNSUBSCRIBE_PATH}?status=invalid`);
    expect(missing.calls).toHaveLength(0);
  });

  test("oversized or non-form bodies are refused before any Stoa call", async () => {
    const { calls, unsubscribe } = recorder(DONE);
    const large = await handleDigestUnsubscribePost(
      new Request(HANDLER, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "20000" },
        body: "List-Unsubscribe=One-Click",
      }),
      unsubscribe,
    );
    expect(large.status).toBe(413);
    const malformed = await handleDigestUnsubscribePost(
      new Request(HANDLER, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", "content-length": "1e3" },
        body: "List-Unsubscribe=One-Click",
      }),
      unsubscribe,
    );
    expect(malformed.status).toBe(400);
    const json = await handleDigestUnsubscribePost(
      new Request(HANDLER, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
      unsubscribe,
    );
    expect(json.status).toBe(400);
    expect(calls).toHaveLength(0);
  });
});
