/**
 * Agora's Content Security Policy (Fable §14: strict CSP on Agora).
 *
 * Scripts run only with a per-request nonce (`proxy.ts`) or, for the one
 * static HTML file, a build-time hash (`next.config.ts`). There is no
 * `'unsafe-inline'` for scripts: an HTML injection that slips past React's
 * escaping still cannot execute. Styles keep `'unsafe-inline'` because
 * components use `style` attributes, which nonces do not cover.
 *
 * Import-safe from the proxy and the build config: no Node-only APIs.
 */

/** What a page may connect to: this site, and the Worker it reads from. Live
 * pages open a socket there too (`public-watch.ts`, `workshop-watch.ts`). */
function connectSources(stoaOrigin: string | undefined): string {
  if (stoaOrigin === undefined) return "'self'";
  return `'self' ${stoaOrigin} ${stoaOrigin.replace(/^http/, "ws")}`;
}

/** `stoaOrigin` is the configured Worker, already checked against the trusted
 * list. A page that makes no request to it leaves it out. */
export function contentSecurityPolicy(
  scriptSources: readonly string[],
  stoaOrigin?: string,
): string {
  const development = process.env.NODE_ENV === "development";
  return [
    "default-src 'self'",
    // React uses eval only in development, for readable server error stacks.
    `script-src 'self' ${scriptSources.join(" ")}${development ? " 'unsafe-eval'" : ""}`,
    "style-src 'self' 'unsafe-inline'",
    // Images in submitted text become links, so no page of the site shows a remote
    // one. Auth.js's own sign-in page asks for a remote provider logo and goes
    // without it. Nothing on the site links there.
    "img-src 'self' data:",
    "font-src 'self' data:",
    `connect-src ${connectSources(stoaOrigin)}`,
    "frame-ancestors 'none'",
    "object-src 'none'",
    "base-uri 'self'",
    "form-action 'self'",
  ].join("; ");
}

/** The policy for one dynamically rendered response. */
export function noncePolicy(nonce: string, stoaOrigin?: string): string {
  return contentSecurityPolicy([`'nonce-${nonce}'`, "'strict-dynamic'"], stoaOrigin);
}
