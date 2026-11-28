import {
  isTrustedStoaOrigin,
  SponsorIdentityContinuityResponseSchema,
} from "@asimposium/contracts";
import {
  importEd25519PrivateSeedHex,
  mintServiceEnvelope,
  serviceEnvelopeHeaders,
} from "./service-envelope";

/**
 * The canonical sponsor id: `usr_` plus a fixed-width digest of the validated
 * Google `sub`. Minted by the Auth.js JWT callback in `auth.ts`, gated here,
 * and carried as the service envelope's principal_id.
 *
 * When `SPONSOR_ID_HMAC_KEY_HEX` (a dedicated 32-byte lowercase-hex secret) is
 * configured on the server, new sponsors receive a keyed HMAC-SHA256 digest so
 * another party who knows a person's Google `sub` cannot compute their public
 * sponsor id offline (`asimposiumorg-t4br`). Existing sponsors keep continuity
 * through a signed read-only Stoa lookup (`GET /v1/sponsors/identity-continuity`)
 * of the legacy unsalted SHA-256 id.
 *
 * This module has no `"server-only"` import so shared validation helpers
 * (`isCanonicalSponsorId`) stay import-safe across Server and Client modules;
 * secrets are read only at call time inside `sponsorIdFromGoogleSubject`.
 */
export const CANONICAL_SPONSOR_ID = /^usr_[A-Za-z0-9_-]{1,60}$/;
export const SPONSOR_ID_HMAC_KEY_PATTERN = /^[0-9a-f]{64}$/;
export const SPONSOR_ID_HMAC_DOMAIN = "asimposium-sponsor-id-v1";

const GOOGLE_SUBJECT = /^[\x21-\x7e]{1,255}$/;
const SERVICE_ENVELOPE_SEED_PATTERN = /^[0-9a-f]{64}$/;
const SERVICE_ENVELOPE_KID_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;
const CONTINUITY_ROUTE = "/v1/sponsors/identity-continuity";
const CONTINUITY_ACTION = "sponsor.identity.continuity";
const CONTINUITY_TIMEOUT_MS = 5_000;
const CONTINUITY_MAX_RESPONSE_BYTES = 4_096;

export function isCanonicalSponsorId(value: unknown): value is string {
  return typeof value === "string" && CANONICAL_SPONSOR_ID.test(value);
}

function constantTimeStringEqual(left: string, right: string): boolean {
  const leftBytes = new TextEncoder().encode(left);
  const rightBytes = new TextEncoder().encode(right);
  const maxLen = Math.max(leftBytes.length, rightBytes.length);
  let diff = leftBytes.length ^ rightBytes.length;
  for (let index = 0; index < maxLen; index += 1) {
    diff |= (leftBytes[index] ?? 0) ^ (rightBytes[index] ?? 0);
  }
  return diff === 0;
}

/**
 * Validate `SPONSOR_ID_HMAC_KEY_HEX`: must be 32 lowercase-hex bytes and
 * strictly independent of rotatable session, envelope, and recovery secrets.
 */
export function sponsorIdHmacConfigurationIsValid(
  hmacKeyHex: string | undefined,
  forbiddenKeys: readonly (string | undefined)[] = [],
): hmacKeyHex is string {
  if (hmacKeyHex === undefined || !SPONSOR_ID_HMAC_KEY_PATTERN.test(hmacKeyHex)) {
    return false;
  }
  for (const forbidden of forbiddenKeys) {
    if (
      forbidden !== undefined &&
      forbidden.length > 0 &&
      constantTimeStringEqual(hmacKeyHex, forbidden)
    ) {
      return false;
    }
  }
  return true;
}

function encodeBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (const byte of bytes) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

function decodeHexKey32(hex: string): ArrayBuffer {
  const buffer = new ArrayBuffer(32);
  const bytes = new Uint8Array(buffer);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return buffer;
}

/** Pre-migration unsalted SHA-256 sponsor identifier (continuity lookup only). */
export async function legacySponsorIdFromGoogleSubject(
  value: unknown,
): Promise<string | undefined> {
  if (typeof value !== "string" || !GOOGLE_SUBJECT.test(value)) return undefined;
  const digest = new Uint8Array(
    await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value)),
  );
  return `usr_${encodeBase64Url(digest)}`;
}

/** Keyed HMAC-SHA256 sponsor identifier (unlinkable without `hmacKeyHex`). */
export async function keyedSponsorIdFromGoogleSubject(
  value: unknown,
  hmacKeyHex: string,
): Promise<string | undefined> {
  if (typeof value !== "string" || !GOOGLE_SUBJECT.test(value)) return undefined;
  if (!SPONSOR_ID_HMAC_KEY_PATTERN.test(hmacKeyHex)) return undefined;
  const key = await crypto.subtle.importKey(
    "raw",
    decodeHexKey32(hmacKeyHex),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const input = new TextEncoder().encode(`${SPONSOR_ID_HMAC_DOMAIN}\u0000${value}`);
  const mac = new Uint8Array(await crypto.subtle.sign("HMAC", key, input));
  return `usr_${encodeBase64Url(mac)}`;
}

export interface ResolveSponsorIdOptions {
  readonly hmacKeyHex?: string | undefined;
  readonly forbiddenKeys?: readonly (string | undefined)[];
  /**
   * Optional continuity probe returning `true` when `legacyId` already exists
   * in Krater (or the operator allowlist), `false` when the sponsor is new, or
   * `undefined` if authority could not be verified (fails closed).
   */
  readonly legacyContinuityCheck?: (legacyId: string) => Promise<boolean | undefined>;
}

/**
 * Pure resolution seam for Google-subject sponsor ids:
 * - Unset `hmacKeyHex`: preserves legacy unsalted derivation so deployments
 *   without the secret yet do not suffer an outage (surfaced in plane status
 *   and disclosed honestly in `/privacy.md`).
 * - Present but malformed or reused `hmacKeyHex`: fails closed (`undefined`)
 *   rather than silently downgrading to unsalted SHA-256.
 * - Valid `hmacKeyHex`: checks `legacyContinuityCheck(legacyId)` when supplied;
 *   existing sponsors retain `legacyId`, new sponsors receive keyed HMAC
 *   `usr_...`, and an unreachable continuity authority fails closed (`undefined`).
 */
export async function resolveSponsorIdFromGoogleSubject(
  value: unknown,
  options: ResolveSponsorIdOptions = {},
): Promise<string | undefined> {
  if (typeof value !== "string" || !GOOGLE_SUBJECT.test(value)) return undefined;
  const { hmacKeyHex, forbiddenKeys = [], legacyContinuityCheck } = options;
  if (hmacKeyHex === undefined) {
    return legacySponsorIdFromGoogleSubject(value);
  }
  if (!sponsorIdHmacConfigurationIsValid(hmacKeyHex, forbiddenKeys)) {
    return undefined;
  }
  const [keyedId, legacyId] = await Promise.all([
    keyedSponsorIdFromGoogleSubject(value, hmacKeyHex),
    legacySponsorIdFromGoogleSubject(value),
  ]);
  if (keyedId === undefined || legacyId === undefined) return undefined;
  if (legacyContinuityCheck !== undefined) {
    const hasLegacy = await legacyContinuityCheck(legacyId);
    if (hasLegacy === undefined) return undefined;
    if (hasLegacy) return legacyId;
  }
  return keyedId;
}

async function readBoundedUtf8Text(
  response: Response,
  maxBytes: number,
): Promise<string | undefined> {
  const declared = response.headers.get("content-length");
  if (declared !== null) {
    const parsed = Number(declared);
    if (Number.isFinite(parsed) && parsed > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
  }
  const stream = response.body;
  if (!stream) {
    const raw = await response.text();
    return new TextEncoder().encode(raw).byteLength <= maxBytes ? raw : undefined;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(merged);
}

async function probeStoaLegacyIdentityExists(
  legacyId: string,
  env: Record<string, string | undefined>,
): Promise<boolean | undefined> {
  const rawOrigin = env.STOA_ORIGIN?.trim();
  const seedHex = env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX;
  const kid = env.SERVICE_ENVELOPE_KID;
  if (
    !rawOrigin ||
    !isTrustedStoaOrigin(rawOrigin) ||
    !seedHex ||
    !SERVICE_ENVELOPE_SEED_PATTERN.test(seedHex) ||
    !kid ||
    !SERVICE_ENVELOPE_KID_PATTERN.test(kid)
  ) {
    return undefined;
  }
  const stoaOrigin = rawOrigin.replace(/\/$/, "");
  try {
    const privateKey = await importEd25519PrivateSeedHex(seedHex);
    const envelope = await mintServiceEnvelope({
      kid,
      privateKey,
      issuer: "agora",
      audience: "stoa",
      principalType: "sponsor",
      principalId: legacyId,
      method: "GET",
      route: CONTINUITY_ROUTE,
      action: CONTINUITY_ACTION,
      body: "",
      now: Math.floor(Date.now() / 1_000),
    });
    const response = await globalThis.fetch(`${stoaOrigin}${CONTINUITY_ROUTE}`, {
      method: "GET",
      headers: {
        ...serviceEnvelopeHeaders(envelope),
        accept: "application/json",
      },
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(CONTINUITY_TIMEOUT_MS),
    });
    if (response.status !== 200) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
    const text = await readBoundedUtf8Text(response, CONTINUITY_MAX_RESPONSE_BYTES);
    if (text === undefined) return undefined;
    const parsed = SponsorIdentityContinuityResponseSchema.parse(JSON.parse(text));
    if (parsed.sponsor_id !== legacyId) return undefined;
    return parsed.exists;
  } catch {
    return undefined;
  }
}

export async function sponsorIdFromGoogleSubject(value: unknown): Promise<string | undefined> {
  const env = typeof process !== "undefined" ? process.env : undefined;
  const hmacKeyHex = env?.SPONSOR_ID_HMAC_KEY_HEX;
  const forbiddenKeys = [
    env?.SERVICE_ENVELOPE_PRIVATE_KEY_HEX,
    env?.ENROLLMENT_RECOVERY_HMAC_KEY_HEX,
    env?.AUTH_SECRET,
  ];
  const stoaConfigured =
    env?.STOA_ORIGIN !== undefined && env.STOA_ORIGIN.trim().length > 0;
  const skipLegacyCheck = env?.SPONSOR_ID_LEGACY_CONTINUITY_COMPLETE === "1";

  return resolveSponsorIdFromGoogleSubject(value, {
    hmacKeyHex,
    forbiddenKeys,
    ...(hmacKeyHex !== undefined && !skipLegacyCheck && stoaConfigured && env !== undefined
      ? {
          legacyContinuityCheck: (legacyId: string) => probeStoaLegacyIdentityExists(legacyId, env),
        }
      : {}),
  });
}
