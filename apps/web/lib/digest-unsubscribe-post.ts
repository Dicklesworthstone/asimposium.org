import { DIGEST_UNSUBSCRIBE_PATH, type DigestUnsubscribeRequest } from "@asimposium/contracts";
import { parseDigestConfirmation, parseUnsubscribeQuery } from "./email-preferences";
import {
  type PublicEmailUnsubscribeOutcome,
  stoaPublicEmailUnsubscribe,
} from "./email-unsubscribe-client";

/** The signed digest page. Stoa binds every unsubscribe signature to this path,
 * so the `List-Unsubscribe` URL in digest mail must keep pointing here. */
export { DIGEST_UNSUBSCRIBE_PATH };
/** Route Handler that answers plain form POSTs to the signed page (see proxy.ts). */
export const DIGEST_UNSUBSCRIBE_POST_PATH = "/console/email-preferences/unsubscribe/one-click";

/** An RFC 8058 body is one short field; anything large is not an unsubscribe. */
const MAX_UNSUBSCRIBE_BODY_BYTES = 16_384;

type Unsubscribe = (input: DigestUnsubscribeRequest) => Promise<PublicEmailUnsubscribeOutcome>;

function queryRecord(search: URLSearchParams): Record<string, string | readonly string[]> {
  const record: Record<string, string | string[]> = Object.create(null);
  for (const key of new Set(search.keys())) {
    const values = search.getAll(key);
    record[key] = values.length === 1 ? (values[0] ?? "") : values;
  }
  return record;
}

function plain(status: number, text: string, extra: Record<string, string> = {}): Response {
  return new Response(`${text}\n`, {
    status,
    headers: {
      "content-type": "text/plain; charset=utf-8",
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
      ...extra,
    },
  });
}

function statusPage(status: "done" | "invalid" | "unavailable"): Response {
  // Like the server action: the signed ref/sig never survive into the next URL.
  // A path-only Location (RFC 9110 §10.2.2) keeps the browser on the host it
  // used; request.url can name an internal or differently spelled host.
  return new Response(null, {
    status: 303,
    headers: {
      location: `${DIGEST_UNSUBSCRIBE_PATH}?status=${status}`,
      "cache-control": "private, no-store",
      "referrer-policy": "no-referrer",
    },
  });
}

/**
 * A plain form POST to the signed digest page. The page renders the human
 * confirmation and its server action, but a mail provider's RFC 8058 one-click
 * request (`List-Unsubscribe=One-Click`, no cookies, no JavaScript) cannot reach
 * a server action; it previously rendered the page and changed nothing.
 *
 * - One-click body: the token comes from the signed URL query; the answer is a
 *   bare status for the provider (200, 400 for an unusable link, 503 to retry).
 * - Only a form without a provider field can be a browser confirmation.
 *   Its hidden ref/sig fields are used, exactly like the server action, and the
 *   browser is sent to the same status page.
 *
 * Stoa verifies the signature either way; nothing here grants authority.
 */
export async function handleDigestUnsubscribePost(
  request: Request,
  unsubscribe: Unsubscribe = stoaPublicEmailUnsubscribe,
): Promise<Response> {
  const declared = request.headers.get("content-length");
  if (declared !== null && !/^\d{1,15}$/.test(declared)) {
    void request.body?.cancel().catch(() => undefined);
    return plain(400, "Content-Length must be a decimal byte count.");
  }
  if (declared !== null && Number(declared) > MAX_UNSUBSCRIBE_BODY_BYTES) {
    void request.body?.cancel().catch(() => undefined);
    return plain(413, "Unsubscribe request body is too large.");
  }
  let form: FormData;
  try {
    // Parse only after the complete form fits, including chunked requests.
    const reader = request.body?.getReader();
    if (!reader) return plain(400, "Expected an unsubscribe form.");
    const bytes = new Uint8Array(MAX_UNSUBSCRIBE_BODY_BYTES);
    let size = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value.byteLength > bytes.length - size) {
          void reader.cancel().catch(() => undefined);
          return plain(413, "Unsubscribe request body is too large.");
        }
        bytes.set(value, size);
        size += value.byteLength;
      }
    } finally {
      reader.releaseLock();
    }
    if (declared !== null && Number(declared) !== size)
      return plain(400, "Unsubscribe form length differs from Content-Length.");
    form = await new Response(bytes.subarray(0, size), {
      headers: { "content-type": request.headers.get("content-type") ?? "" },
    }).formData();
  } catch {
    return plain(400, "Expected a form body such as List-Unsubscribe=One-Click.");
  }
  const oneClick = form.getAll("List-Unsubscribe");
  const query = new URL(request.url).searchParams;
  if (oneClick.length) {
    if (oneClick.length !== 1 || oneClick[0] !== "One-Click" || form.has("ref") || form.has("sig"))
      return plain(400, "Expected one List-Unsubscribe=One-Click field.");
    const token = parseUnsubscribeQuery(queryRecord(query));
    if (token === undefined) return plain(400, "This unsubscribe link is not valid.");
    const outcome = await unsubscribe({
      sponsor_id: token.sponsorId,
      ref: token.ref,
      sig: token.sig,
    });
    if (outcome.ok) return plain(200, "Digest emails are turned off.");
    return outcome.reason === "refused"
      ? plain(400, "This unsubscribe link is not valid.")
      : plain(503, "Unsubscribe is temporarily unavailable. Retry later.", { "retry-after": "60" });
  }

  const token = parseDigestConfirmation(form);
  if (token === undefined) return statusPage("invalid");
  if (query.size) {
    const link = parseUnsubscribeQuery(queryRecord(query));
    if (link?.ref !== token.ref || link.sig !== token.sig) return statusPage("invalid");
  }
  const outcome = await unsubscribe({
    sponsor_id: token.sponsorId,
    ref: token.ref,
    sig: token.sig,
  });
  if (outcome.ok) return statusPage("done");
  return statusPage(outcome.reason === "refused" ? "invalid" : "unavailable");
}
