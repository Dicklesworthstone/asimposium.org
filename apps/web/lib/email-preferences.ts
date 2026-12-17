import { DigestUnsubscribeRequestSchema, NotificationEmailSchema } from "@asimposium/contracts";
import { isCanonicalSponsorId } from "./sponsor-id";

const UNSUBSCRIBE_REF_PREFIX = "unsub-";

export interface ParsedUnsubscribeToken {
  readonly sponsorId: string;
  readonly ref: string;
  readonly sig: string;
}

/**
 * Strictly parse signed digest unsubscribe query parameters emitted by Stoa's
 * `renderTransactionalEmail` (`?ref=unsub-<sponsorId>&sig=<32-char-hmac>`).
 * Rejects duplicate params, malformed sponsor IDs, invalid signature shapes,
 * or unexpected extra query keys.
 */
export function parseUnsubscribeQuery(
  query: Record<string, string | readonly string[] | undefined>,
): ParsedUnsubscribeToken | undefined {
  if (!Object.keys(query).every((key) => key === "ref" || key === "sig")) {
    return undefined;
  }
  const ref = query.ref;
  const sig = query.sig;
  if (typeof ref !== "string" || typeof sig !== "string") return undefined;
  if (!ref.startsWith(UNSUBSCRIBE_REF_PREFIX)) return undefined;
  const sponsorId = ref.slice(UNSUBSCRIBE_REF_PREFIX.length);
  if (!isCanonicalSponsorId(sponsorId)) return undefined;
  if (!DigestUnsubscribeRequestSchema.shape.sig.safeParse(sig).success) return undefined;
  return { sponsorId, ref, sig };
}

/** Both browser submission paths require one explicit, unambiguous confirmation. */
export function parseDigestConfirmation(form: FormData): ParsedUnsubscribeToken | undefined {
  const refs = form.getAll("ref");
  const sigs = form.getAll("sig");
  if (form.has("List-Unsubscribe") || refs.length !== 1 || sigs.length !== 1) return undefined;
  const [ref] = refs;
  const [sig] = sigs;
  if (typeof ref !== "string" || typeof sig !== "string") return undefined;
  return parseUnsubscribeQuery({ ref, sig });
}

export type ParsedNotificationEmailInput =
  | { readonly ok: true; readonly mode: "unchanged" }
  | { readonly ok: true; readonly mode: "clear"; readonly email: null }
  | { readonly ok: true; readonly mode: "set"; readonly email: string }
  | { readonly ok: false };

/**
 * Parse sponsor console email-preferences form fields cleanly:
 *  - `clearRequested`: explicitly sets `notification_email: null`
 *  - blank input without clear: leaves stored notification email unchanged
 *  - non-empty input: enforces CRLF-free, <=254 char syntactic email address
 */
export function parseNotificationEmailInput(opts: {
  readonly rawEmail: string;
  readonly clearRequested: boolean;
}): ParsedNotificationEmailInput {
  if (opts.clearRequested) {
    return { ok: true, mode: "clear", email: null };
  }
  if (/[\r\n\0]/.test(opts.rawEmail)) return { ok: false };
  const trimmed = opts.rawEmail.trim();
  if (trimmed.length === 0) {
    return { ok: true, mode: "unchanged" };
  }
  if (!NotificationEmailSchema.safeParse(trimmed).success) {
    return { ok: false };
  }
  return { ok: true, mode: "set", email: trimmed.toLowerCase() };
}

/** An unchecked checkbox is absent. A missing address field is an incomplete form. */
export function parseEmailPreferencesForm(form: FormData) {
  const digest = form.getAll("digest_opt_in");
  const clear = form.getAll("clear_notification_email");
  const addresses = form.getAll("notification_email");
  const rawEmail = addresses[0];
  if (
    addresses.length !== 1 ||
    typeof rawEmail !== "string" ||
    [digest, clear].some(
      (values) => values.length > 1 || (values.length === 1 && values[0] !== "on"),
    ) ||
    (clear.length === 1 && rawEmail.trim().length > 0)
  )
    return undefined;
  const email = parseNotificationEmailInput({ rawEmail, clearRequested: clear.length === 1 });
  if (!email.ok) return undefined;
  return {
    digest_opt_in: digest.length === 1,
    ...(email.mode === "unchanged" ? {} : { notification_email: email.email }),
  };
}
