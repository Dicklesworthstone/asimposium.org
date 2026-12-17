import { describe, expect, mock, spyOn, test } from "bun:test";
import { once } from "node:events";
import { createServer } from "node:http";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { UnsubscribeDigestView } from "../../components/unsubscribe-digest-view";
import {
  parseEmailPreferencesForm,
  parseNotificationEmailInput,
  parseUnsubscribeQuery,
} from "../../lib/email-preferences";
import { stoaPublicEmailUnsubscribe } from "../../lib/email-unsubscribe-client";
import nextConfig from "../../next.config";

mock.module("server-only", () => ({}));
const { stoaGetSponsorEmailPreferences, stoaUpdateSponsorEmailPreferences } = await import(
  "../../lib/stoa"
);

describe("OPS.7 Agora email preferences & signed unsubscribe helpers", () => {
  test("a successful response must confirm this save and advance its version", async () => {
    const sponsor = "usr_preference_receipt";
    const initial = {
      sponsor_id: sponsor,
      updated_at: null,
      digest_opt_in: false,
      digest_unsubscribed_at: null,
      has_notification_email: false,
    };
    const prior = "2026-12-15T03:01:02.003Z";
    const command = {
      expected_updated_at: prior,
      digest_opt_in: true,
      notification_email: "notices@example.org",
    };
    const saved = {
      ...initial,
      updated_at: "2026-12-15T03:01:02.004Z",
      has_notification_email: true,
      digest_opt_in: true,
    };
    let receipt: unknown = initial;
    const settings = {
      STOA_ORIGIN: "http://127.0.0.1:8787",
      SERVICE_ENVELOPE_KID: "email-preferences-test",
      SERVICE_ENVELOPE_PRIVATE_KEY_HEX: Buffer.from(
        crypto.getRandomValues(new Uint8Array(32)),
      ).toString("hex"),
    };
    const env = Object.keys(settings).map((key) => [key, process.env[key]] as const);
    const transport = spyOn(globalThis, "fetch").mockImplementation(
      Object.assign(async () => Response.json(receipt), {
        preconnect: globalThis.fetch.preconnect,
      }),
    );
    try {
      Object.assign(process.env, settings);
      expect(await stoaGetSponsorEmailPreferences(sponsor)).toEqual({ ok: true, data: initial });
      type Update = Parameters<typeof stoaUpdateSponsorEmailPreferences>[1];
      const update = (fields: Partial<Update> = {}) =>
        stoaUpdateSponsorEmailPreferences(sponsor, { ...command, ...fields });
      const unknown = { ok: false, reason: "unreachable" } as const;
      expect(
        await update({ digest_opt_in: false, notification_email: null, expected_updated_at: null }),
      ).toEqual(unknown);
      for (const fields of [
        { digest_opt_in: true },
        { has_notification_email: true },
        { digest_unsubscribed_at: prior },
      ]) {
        receipt = { ...initial, ...fields };
        expect(await stoaGetSponsorEmailPreferences(sponsor)).toEqual(unknown);
      }
      for (const fields of [
        { updated_at: null },
        { updated_at: prior },
        { updated_at: "2026-12-15T03:01:02.002Z" },
        { digest_opt_in: false },
        { digest_unsubscribed_at: prior },
        { has_notification_email: false },
        { sponsor_id: "usr_other" },
      ]) {
        receipt = { ...saved, ...fields };
        expect(await update()).toEqual(unknown);
      }
      receipt = saved;
      expect(await update({ notification_email: null })).toEqual(unknown);
      expect(await update()).toEqual({ ok: true, data: saved });
      expect(await update({ expected_updated_at: null })).toEqual({ ok: true, data: saved });
      const cleared = { ...saved, has_notification_email: false };
      receipt = cleared;
      expect(await update({ notification_email: null })).toEqual({ ok: true, data: cleared });
      expect(
        await stoaUpdateSponsorEmailPreferences(sponsor, {
          digest_opt_in: true,
          expected_updated_at: prior,
        }),
      ).toEqual({ ok: true, data: cleared });
    } finally {
      transport.mockRestore();
      for (const [key, value] of env) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
    }
  });

  test("a save needs an unambiguous address field and one decision per checkbox", () => {
    const form = new FormData();
    expect(parseEmailPreferencesForm(form)).toBeUndefined();
    form.set("notification_email", "");
    expect(parseEmailPreferencesForm(form)).toEqual({ digest_opt_in: false });
    form.set("digest_opt_in", "on");
    form.set("notification_email", " New@Example.org ");
    expect(parseEmailPreferencesForm(form)).toEqual({
      digest_opt_in: true,
      notification_email: "new@example.org",
    });
    form.set("clear_notification_email", "on");
    expect(parseEmailPreferencesForm(form)).toBeUndefined();
    form.set("notification_email", "");
    expect(parseEmailPreferencesForm(form)).toEqual({
      digest_opt_in: true,
      notification_email: null,
    });
    for (const name of ["notification_email", "digest_opt_in", "clear_notification_email"]) {
      const original = form.get(name) as string;
      form.append(name, original);
      expect(parseEmailPreferencesForm(form)).toBeUndefined();
      form.set(name, new Blob(["on"]));
      expect(parseEmailPreferencesForm(form)).toBeUndefined();
      form.set(name, original);
    }
    form.set("digest_opt_in", "off");
    expect(parseEmailPreferencesForm(form)).toBeUndefined();
    expect(
      parseNotificationEmailInput({ rawEmail: "valid@example.org\n", clearRequested: false }),
    ).toEqual({ ok: false });
  });

  test("parseUnsubscribeQuery accepts canonical signed parameters and rejects malformed or tampered inputs", () => {
    const validSig = "0123456789abcdef0123456789abcdef";
    const parsed = parseUnsubscribeQuery({
      ref: "unsub-usr_sponsor_ops7_1",
      sig: validSig,
    });
    expect(parsed).toEqual({
      sponsorId: "usr_sponsor_ops7_1",
      ref: "unsub-usr_sponsor_ops7_1",
      sig: validSig,
    });

    // Missing / wrong prefix / non-canonical sponsor / bad sig / duplicate query arrays all fail closed.
    expect(parseUnsubscribeQuery({ ref: "usr_sponsor_ops7_1", sig: validSig })).toBeUndefined();
    expect(parseUnsubscribeQuery({ ref: "unsub-not-a-sponsor", sig: validSig })).toBeUndefined();
    expect(
      parseUnsubscribeQuery({ ref: "unsub-usr_sponsor_ops7_1", sig: "short" }),
    ).toBeUndefined();
    expect(
      parseUnsubscribeQuery({
        ref: ["unsub-usr_sponsor_ops7_1", "unsub-usr_sponsor_ops7_2"],
        sig: validSig,
      }),
    ).toBeUndefined();
    expect(
      parseUnsubscribeQuery({
        ref: "unsub-usr_sponsor_ops7_1",
        sig: validSig,
        extra: "1",
      }),
    ).toBeUndefined();
    expect(
      parseUnsubscribeQuery({
        ref: "unsub-usr_sponsor_ops7_1",
        sig: validSig,
        status: "",
      }),
    ).toBeUndefined();
    expect(parseUnsubscribeQuery({})).toBeUndefined();
  });

  test("parseNotificationEmailInput handles unchanged, clear, normalized valid email, and rejects CRLF/invalid input", () => {
    expect(parseNotificationEmailInput({ rawEmail: "   ", clearRequested: false })).toEqual({
      ok: true,
      mode: "unchanged",
    });
    expect(
      parseNotificationEmailInput({ rawEmail: "ignored@example.org", clearRequested: true }),
    ).toEqual({
      ok: true,
      mode: "clear",
      email: null,
    });
    expect(
      parseNotificationEmailInput({
        rawEmail: "  Sponsor+Ops7@Example.ORG ",
        clearRequested: false,
      }),
    ).toEqual({
      ok: true,
      mode: "set",
      email: "sponsor+ops7@example.org",
    });
    expect(
      parseNotificationEmailInput({
        rawEmail: "bad@example.org\r\nBcc: evil@example.org",
        clearRequested: false,
      }),
    ).toEqual({ ok: false });
    expect(
      parseNotificationEmailInput({ rawEmail: "not-an-email", clearRequested: false }),
    ).toEqual({ ok: false });
  });

  test("UnsubscribeDigestView renders read-only confirmation on GET and stoaPublicEmailUnsubscribe POSTs cleanly to trusted loopback Stoa", async () => {
    const received: Array<{ method?: string; url?: string; body: string }> = [];
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk) => chunks.push(chunk as Buffer));
      req.on("end", () => {
        const body = Buffer.concat(chunks).toString("utf8");
        received.push({ method: req.method, url: req.url, body });
        const parsed = JSON.parse(body) as { sponsor_id: string; sig: string };
        if (parsed.sig === "c".repeat(32)) {
          res.writeHead(429);
          res.end();
          return;
        }
        if (parsed.sig === "d".repeat(32)) {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              sponsor_id: parsed.sponsor_id,
              digest_opt_in: false,
              unsubscribed: true,
              updated_at: "unknown",
            }),
          );
          return;
        }
        if (parsed.sig === "0123456789abcdef0123456789abcdef") {
          res.writeHead(200, { "content-type": "application/json" });
          res.end(
            JSON.stringify({
              unsubscribed: true,
              sponsor_id: parsed.sponsor_id,
              digest_opt_in: false,
              updated_at: "2026-11-23T06:00:00.000Z",
            }),
          );
          return;
        }
        if (parsed.sig === "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb") {
          // Oversized chunked response (>16 KiB, no content-length) exercises the streaming cap.
          res.writeHead(200, { "content-type": "application/json" });
          res.write(`{"pad":"${"x".repeat(12_000)}`);
          res.end(`${"y".repeat(8_000)}"}`);
          return;
        }
        res.writeHead(403, { "content-type": "application/problem+json" });
        res.end(JSON.stringify({ code: "UNAUTHORIZED" }));
      });
    });
    const listening = once(server, "listening");
    server.listen(0, "127.0.0.1");
    await listening;
    const port = (server.address() as { port: number }).port;
    const origin = `http://127.0.0.1:${port}`;

    try {
      const validSig = "0123456789abcdef0123456789abcdef";
      const token = parseUnsubscribeQuery({
        ref: "unsub-usr_sponsor_ops7_1",
        sig: validSig,
      });
      const noopAction = async () => {};

      // 1. Rendering the GET view performs ZERO outbound HTTP mutations!
      const html = renderToStaticMarkup(
        createElement(UnsubscribeDigestView, {
          status: undefined,
          token,
          confirmAction: noopAction,
        }),
      );
      expect(received).toHaveLength(0);
      expect(html).toContain("Confirm digest unsubscribe");
      expect(html).toContain("Turn off digest emails");
      expect(html).toContain(`value="unsub-usr_sponsor_ops7_1"`);
      expect(html).toContain(`value="${validSig}"`);

      expect(
        renderToStaticMarkup(
          createElement(UnsubscribeDigestView, {
            status: "done",
            token: undefined,
            confirmAction: noopAction,
          }),
        ),
      ).toContain("Digest turned off");

      expect(
        renderToStaticMarkup(
          createElement(UnsubscribeDigestView, {
            status: undefined,
            token: undefined,
            confirmAction: noopAction,
          }),
        ),
      ).toContain("Incomplete unsubscribe link");

      // 2. Explicit POST client rejects untrusted Stoa origins before sending a byte.
      const untrusted = await stoaPublicEmailUnsubscribe(
        {
          sponsor_id: "usr_sponsor_ops7_1",
          ref: "unsub-usr_sponsor_ops7_1",
          sig: validSig,
        },
        "https://evil.example.invalid",
      );
      expect(untrusted).toEqual({ ok: false, reason: "unconfigured" });
      expect(received).toHaveLength(0);

      // 3. Valid POST succeeds cleanly; tampered signature fails closed with refused 403.
      const ok = await stoaPublicEmailUnsubscribe(
        {
          sponsor_id: "usr_sponsor_ops7_1",
          ref: "unsub-usr_sponsor_ops7_1",
          sig: validSig,
        },
        origin,
      );
      expect(ok.ok).toBe(true);
      expect(received).toHaveLength(1);
      expect(received[0]?.method).toBe("POST");
      expect(received[0]?.url).toBe("/v1/email/unsubscribe");

      const bad = await stoaPublicEmailUnsubscribe(
        {
          sponsor_id: "usr_sponsor_ops7_1",
          ref: "unsub-usr_sponsor_ops7_1",
          sig: "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
        origin,
      );
      expect(bad).toEqual({ ok: false, reason: "refused", status: 403 });

      const oversized = await stoaPublicEmailUnsubscribe(
        {
          sponsor_id: "usr_sponsor_ops7_1",
          ref: "unsub-usr_sponsor_ops7_1",
          sig: "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb",
        },
        origin,
      );
      expect(oversized).toEqual({ ok: false, reason: "unreachable" });
      for (const letter of ["c", "d"]) {
        const result = await stoaPublicEmailUnsubscribe(
          {
            sponsor_id: "usr_sponsor_ops7_1",
            ref: "unsub-usr_sponsor_ops7_1",
            sig: letter.repeat(32),
          },
          origin,
        );
        expect(result).toMatchObject({ ok: false, reason: "unreachable" });
      }
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });

  test("next.config places /console/email-preferences/unsubscribe no-referrer + private no-store override AFTER /(.*)", async () => {
    const headerRules = (await nextConfig.headers?.()) ?? [];
    const globalIdx = headerRules.findIndex((r) => r.source === "/(.*)");
    const unsubIdx = headerRules.findIndex(
      (r) => r.source === "/console/email-preferences/unsubscribe",
    );
    expect(globalIdx).toBeGreaterThanOrEqual(0);
    expect(unsubIdx).toBeGreaterThan(globalIdx);
    const unsubHeaders = headerRules[unsubIdx]?.headers ?? [];
    expect(unsubHeaders).toContainEqual({ key: "Referrer-Policy", value: "no-referrer" });
    expect(unsubHeaders).toContainEqual({ key: "Cache-Control", value: "private, no-store" });
  });
});
