import { parseUnsubscribeQuery } from "./email-preferences";
import {
  type PublicEmailUnsubscribeOutcome,
  stoaPublicEmailUnsubscribe,
} from "./email-unsubscribe-client";

/** The signed digest page. Stoa binds every unsubscribe signature to this path,
 * so the `List-Unsubscribe` URL in digest mail must keep pointing here. */
export const DIGEST_UNSUBSCRIBE_PATH = "/console/email-preferences/unsubscribe";
/** Route Handler that answers plain form POSTs to the signed page (see proxy.ts). */
export const DIGEST_UNSUBSCRIBE_POST_PATH = "/console/email-preferences/unsubscribe/one-click";

/** An RFC 8058 body is one short field; anything large is not an unsubscribe. */
const MAX_UNSUBSCRIBE_BODY_BYTES = 16_384;

type Unsubscribe = (input: {
  readonly sponsor_id: string;
  readonly ref: string;
  readonly sig: string;
}) => Promise<PublicEmailUnsubscribeOutcome>;

function queryRecord(search: URLSearchParams): Record<string, string | readonly string[]> {
  const record: Record<string, string | string[]> = {};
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
 * - Any other form body is the confirmation form submitted without JavaScript:
 *   its hidden ref/sig fields are used, exactly like the server action, and the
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
    return plain(400, "Content-Length must be a decimal byte count.");
  }
  if (declared !== null && Number(declared) > MAX_UNSUBSCRIBE_BODY_BYTES) {
    return plain(413, "Unsubscribe request body is too large.");
  }
  let form: FormData;
  try {
    form = await request.formData();
  } catch {
    return plain(400, "Expected a form body such as List-Unsubscribe=One-Click.");
  }
  const oneClick = form.getAll("List-Unsubscribe");
  if (oneClick.length === 1 && oneClick[0] === "One-Click") {
    const token = parseUnsubscribeQuery(queryRecord(new URL(request.url).searchParams));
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

  const ref = form.getAll("ref");
  const sig = form.getAll("sig");
  const token =
    ref.length === 1 && sig.length === 1 && typeof ref[0] === "string" && typeof sig[0] === "string"
      ? parseUnsubscribeQuery({ ref: ref[0], sig: sig[0] })
      : undefined;
  if (token === undefined) return statusPage("invalid");
  const outcome = await unsubscribe({
    sponsor_id: token.sponsorId,
    ref: token.ref,
    sig: token.sig,
  });
  if (outcome.ok) return statusPage("done");
  return statusPage(outcome.reason === "refused" ? "invalid" : "unavailable");
}
