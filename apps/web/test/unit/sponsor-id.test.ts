import { afterEach, describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

import {
  isCanonicalSponsorId,
  keyedSponsorIdFromGoogleSubject,
  legacySponsorIdFromGoogleSubject,
  resolveSponsorIdFromGoogleSubject,
  SPONSOR_ID_HMAC_DOMAIN,
  sponsorIdFromGoogleSubject,
  sponsorIdHmacConfigurationIsValid,
} from "../../lib/sponsor-id";

const KEY_A = "a1".repeat(32);
const KEY_B = "b2".repeat(32);
const ENVELOPE_SEED = "11".repeat(32);
const RECOVERY_KEY = "22".repeat(32);
const SUBJECT_1 = "105234567890123456789";
const SUBJECT_2 = "205234567890123456789";

async function unkeyedSha256SponsorId(input: string): Promise<string> {
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(input)),
  );
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  const suffix = btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
  return `usr_${suffix}`;
}

const originalEnv = {
  SPONSOR_ID_HMAC_KEY_HEX: process.env.SPONSOR_ID_HMAC_KEY_HEX,
  SPONSOR_ID_LEGACY_CONTINUITY_COMPLETE: process.env.SPONSOR_ID_LEGACY_CONTINUITY_COMPLETE,
  STOA_ORIGIN: process.env.STOA_ORIGIN,
  SERVICE_ENVELOPE_PRIVATE_KEY_HEX: process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX,
  SERVICE_ENVELOPE_KID: process.env.SERVICE_ENVELOPE_KID,
  ENROLLMENT_RECOVERY_HMAC_KEY_HEX: process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX,
  AUTH_SECRET: process.env.AUTH_SECRET,
};
const originalFetch = globalThis.fetch;

function restoreEnv(): void {
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  globalThis.fetch = originalFetch;
}

afterEach(restoreEnv);

describe("keyed HMAC sponsor identifier derivation (asimposiumorg-t4br)", () => {
  test("PLANTED: keyed public sponsor id cannot be computed from Google sub without the server-held key", async () => {
    const keyedA = await keyedSponsorIdFromGoogleSubject(SUBJECT_1, KEY_A);
    const keyedARepeat = await keyedSponsorIdFromGoogleSubject(SUBJECT_1, KEY_A);
    const keyedB = await keyedSponsorIdFromGoogleSubject(SUBJECT_1, KEY_B);
    const keyedOtherSub = await keyedSponsorIdFromGoogleSubject(SUBJECT_2, KEY_A);
    const unsalted = await unkeyedSha256SponsorId(SUBJECT_1);
    const domainUnkeyed = await unkeyedSha256SponsorId(`${SPONSOR_ID_HMAC_DOMAIN}\u0000${SUBJECT_1}`);

    expect(isCanonicalSponsorId(keyedA)).toBe(true);
    expect(keyedA).toBe(keyedARepeat);
    // Knowing Google `sub` (and even the domain separator) never reproduces the keyed id.
    expect(keyedA).not.toBe(unsalted);
    expect(keyedA).not.toBe(domainUnkeyed);
    // Different server keys and different subjects yield distinct ids.
    expect(keyedA).not.toBe(keyedB);
    expect(keyedA).not.toBe(keyedOtherSub);

    // Invalid keys fail closed rather than falling back to unsalted SHA-256.
    expect(await keyedSponsorIdFromGoogleSubject(SUBJECT_1, "")).toBeUndefined();
    expect(await keyedSponsorIdFromGoogleSubject(SUBJECT_1, "not-hex")).toBeUndefined();
    expect(await keyedSponsorIdFromGoogleSubject(SUBJECT_1, "A1".repeat(32))).toBeUndefined();
    expect(await keyedSponsorIdFromGoogleSubject(SUBJECT_1, "a1".repeat(31))).toBeUndefined();
  });

  test("PLANTED: malformed or reused SPONSOR_ID_HMAC_KEY_HEX fails closed instead of downgrading", async () => {
    expect(sponsorIdHmacConfigurationIsValid(KEY_A, [ENVELOPE_SEED, RECOVERY_KEY])).toBe(true);
    expect(sponsorIdHmacConfigurationIsValid(ENVELOPE_SEED, [ENVELOPE_SEED])).toBe(false);
    expect(sponsorIdHmacConfigurationIsValid(RECOVERY_KEY, [ENVELOPE_SEED, RECOVERY_KEY])).toBe(
      false,
    );
    expect(sponsorIdHmacConfigurationIsValid("short", [])).toBe(false);

    // Reusing the service envelope key or setting a malformed HMAC key refuses identity derivation.
    expect(
      await resolveSponsorIdFromGoogleSubject(SUBJECT_1, {
        hmacKeyHex: ENVELOPE_SEED,
        forbiddenKeys: [ENVELOPE_SEED],
      }),
    ).toBeUndefined();
    expect(
      await resolveSponsorIdFromGoogleSubject(SUBJECT_1, {
        hmacKeyHex: "bad-key",
      }),
    ).toBeUndefined();
  });

  test("existing sponsors keep continuity via legacy check; new sponsors receive keyed HMAC; outages fail closed", async () => {
    const legacyId = await legacySponsorIdFromGoogleSubject(SUBJECT_1);
    const keyedId = await keyedSponsorIdFromGoogleSubject(SUBJECT_1, KEY_A);
    if (legacyId === undefined || keyedId === undefined) {
      throw new Error("expected canonical sponsor ids for valid Google subject");
    }
    expect(keyedId).not.toBe(legacyId);

    // Existing sponsor keeps exact legacy id for continuity.
    const existing = await resolveSponsorIdFromGoogleSubject(SUBJECT_1, {
      hmacKeyHex: KEY_A,
      legacyContinuityCheck: async (candidate) => {
        expect(candidate).toBe(legacyId);
        return true;
      },
    });
    expect(existing).toBe(legacyId);

    // Brand-new sponsor receives keyed HMAC id.
    const brandNew = await resolveSponsorIdFromGoogleSubject(SUBJECT_1, {
      hmacKeyHex: KEY_A,
      legacyContinuityCheck: async (candidate) => {
        expect(candidate).toBe(legacyId);
        return false;
      },
    });
    expect(brandNew).toBe(keyedId);

    // Unreachable continuity authority fails closed rather than splitting an existing account.
    const unreachable = await resolveSponsorIdFromGoogleSubject(SUBJECT_1, {
      hmacKeyHex: KEY_A,
      legacyContinuityCheck: async () => undefined,
    });
    expect(unreachable).toBeUndefined();
  });

  test("sponsorIdFromGoogleSubject signs continuity probes to Stoa without leaking sub or HMAC key", async () => {
    const legacyId = await legacySponsorIdFromGoogleSubject(SUBJECT_1);
    const keyedId = await keyedSponsorIdFromGoogleSubject(SUBJECT_1, KEY_A);
    expect(legacyId).toBeDefined();
    expect(keyedId).toBeDefined();

    process.env.SPONSOR_ID_HMAC_KEY_HEX = KEY_A;
    process.env.STOA_ORIGIN = "https://a-staging.asimposium.org";
    process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX = ENVELOPE_SEED;
    process.env.SERVICE_ENVELOPE_KID = "agora-t4br-test";
    delete process.env.SPONSOR_ID_LEGACY_CONTINUITY_COMPLETE;

    let observedCount = 0;
    let mode: "exists" | "new" | "mismatch" | "outage" | "oversize" = "exists";
    globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
      observedCount += 1;
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      expect(url).toBe("https://a-staging.asimposium.org/v1/sponsors/identity-continuity");
      expect(init?.method).toBe("GET");
      expect(init?.redirect).toBe("error");
      const headers = new Headers(init?.headers);
      const envelopeHeader = headers.get("asimp-service-envelope") ?? "";
      expect(envelopeHeader.length).toBeGreaterThan(20);
      // Neither the raw Google sub nor the HMAC key ever crosses to Stoa.
      expect(envelopeHeader).not.toContain(SUBJECT_1);
      expect(envelopeHeader).not.toContain(KEY_A);

      if (mode === "outage") {
        return new Response(JSON.stringify({ code: "INTERNAL_ERROR" }), {
          status: 503,
          headers: { "content-type": "application/problem+json" },
        });
      }
      if (mode === "oversize") {
        return new Response("x".repeat(8_192), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (mode === "mismatch") {
        return new Response(
          JSON.stringify({ sponsor_id: "usr_mismatched_other_sponsor", exists: false }),
          { status: 200, headers: { "content-type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({ sponsor_id: legacyId, exists: mode === "exists" }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    }) as typeof fetch;

    mode = "exists";
    expect(await sponsorIdFromGoogleSubject(SUBJECT_1)).toBe(legacyId);

    mode = "new";
    expect(await sponsorIdFromGoogleSubject(SUBJECT_1)).toBe(keyedId);

    mode = "mismatch";
    expect(await sponsorIdFromGoogleSubject(SUBJECT_1)).toBeUndefined();

    mode = "outage";
    expect(await sponsorIdFromGoogleSubject(SUBJECT_1)).toBeUndefined();

    mode = "oversize";
    expect(await sponsorIdFromGoogleSubject(SUBJECT_1)).toBeUndefined();
    expect(observedCount).toBe(5);

    // Untrusted, whitespace-only, empty, or unset STOA_ORIGIN all fail closed
    // with zero outbound fetch while legacy continuity is active.
    for (const badOrigin of ["https://untrusted.example.com", "   ", "", undefined]) {
      if (badOrigin === undefined) delete process.env.STOA_ORIGIN;
      else process.env.STOA_ORIGIN = badOrigin;
      expect(await sponsorIdFromGoogleSubject(SUBJECT_1)).toBeUndefined();
    }
    expect(observedCount).toBe(5);

    // Once legacy migration is explicitly marked complete, Stoa is not probed.
    process.env.STOA_ORIGIN = "https://a-staging.asimposium.org";
    process.env.SPONSOR_ID_LEGACY_CONTINUITY_COMPLETE = "1";
    expect(await sponsorIdFromGoogleSubject(SUBJECT_1)).toBe(keyedId);
    expect(observedCount).toBe(5);
  });

  test("privacy.md accurately discloses keyed HMAC sponsor ids, legacy continuity, and unprovisioned fallback", () => {
    const privacyMd = readFileSync(
      resolve(import.meta.dir, "../../../../packages/protocol/assets/privacy.md"),
      "utf8",
    );
    expect(privacyMd).toContain("SPONSOR_ID_HMAC_KEY_HEX");
    expect(privacyMd).toContain("HMAC-SHA256");
    expect(privacyMd).toContain("retain their existing identifier");
    expect(privacyMd).not.toContain("The hash is\ncurrently unsalted");
  });
});
