import {
  type DigestUnsubscribeReceipt,
  DigestUnsubscribeReceiptSchema,
  type DigestUnsubscribeRequest,
  DigestUnsubscribeRequestSchema,
  isTrustedStoaOrigin,
} from "@asimposium/contracts";

const ROUTE_PUBLIC_EMAIL_UNSUBSCRIBE = "/v1/email/unsubscribe";
const UNSUBSCRIBE_TIMEOUT_MS = 8_000;
const MAX_UNSUBSCRIBE_RESPONSE_BYTES = 16_384;

export type PublicEmailUnsubscribeOutcome =
  | { readonly ok: true; readonly data: DigestUnsubscribeReceipt }
  | {
      readonly ok: false;
      readonly reason: "unconfigured" | "unreachable" | "refused";
      readonly status?: number;
    };

function resolvedTrustedStoaOrigin(raw: string | undefined): string | undefined {
  if (typeof raw !== "string") return undefined;
  const trimmed = raw.trim();
  if (!trimmed || !isTrustedStoaOrigin(trimmed)) return undefined;
  return trimmed.replace(/\/$/, "");
}

async function readBoundedUtf8Text(
  response: Response,
  maxBytes: number,
): Promise<string | undefined> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader !== null) {
    const declared = Number(contentLengthHeader);
    if (Number.isFinite(declared) && declared > maxBytes) {
      await response.body?.cancel().catch(() => undefined);
      return undefined;
    }
  }
  const stream = response.body;
  if (!stream) {
    const raw = await response.text();
    const encoded = new TextEncoder().encode(raw);
    return encoded.byteLength <= maxBytes ? raw : undefined;
  }
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => undefined);
        return undefined;
      }
      chunks.push(value);
    }
  } finally {
    reader.releaseLock();
  }
  const merged = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    merged.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: true }).decode(merged);
}

/**
 * OPS.7: Submit a signed public one-click digest unsubscribe to Stoa
 * (`POST /v1/email/unsubscribe`). Kept outside `lib/stoa.ts` so `lib/stoa.ts`
 * remains exclusively bound to signed Ed25519 sponsor/operator envelopes.
 * Used by the confirmation action and one-click POST relay. GET is read-only.
 */
export async function stoaPublicEmailUnsubscribe(
  input: DigestUnsubscribeRequest,
  stoaOriginOverride?: string,
): Promise<PublicEmailUnsubscribeOutcome> {
  const stoaOrigin = resolvedTrustedStoaOrigin(stoaOriginOverride ?? process.env.STOA_ORIGIN);
  if (stoaOrigin === undefined) {
    return { ok: false, reason: "unconfigured" };
  }
  const request = DigestUnsubscribeRequestSchema.safeParse(input);
  if (!request.success || request.data.ref !== `unsub-${request.data.sponsor_id}`) {
    return { ok: false, reason: "refused", status: 422 };
  }
  try {
    const response = await fetch(new URL(ROUTE_PUBLIC_EMAIL_UNSUBSCRIBE, stoaOrigin), {
      method: "POST",
      headers: {
        "user-agent": "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        "content-type": "application/json",
        accept: "application/json",
      },
      body: JSON.stringify(request.data),
      cache: "no-store",
      redirect: "error",
      signal: AbortSignal.timeout(UNSUBSCRIBE_TIMEOUT_MS),
    });
    if (!response.ok) {
      void response.body?.cancel().catch(() => undefined);
      return {
        ok: false,
        // Only definitive input refusals mean the recipient needs a new link.
        reason: [400, 403, 422].includes(response.status) ? "refused" : "unreachable",
        status: response.status,
      };
    }
    const text = await readBoundedUtf8Text(response, MAX_UNSUBSCRIBE_RESPONSE_BYTES);
    if (text === undefined) {
      return { ok: false, reason: "unreachable" };
    }
    const parsed = DigestUnsubscribeReceiptSchema.safeParse(JSON.parse(text));
    if (!parsed.success || parsed.data.sponsor_id !== request.data.sponsor_id) {
      return { ok: false, reason: "unreachable" };
    }
    return { ok: true, data: parsed.data };
  } catch {
    return { ok: false, reason: "unreachable" };
  }
}
