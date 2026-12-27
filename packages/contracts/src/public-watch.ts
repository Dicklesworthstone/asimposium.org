import { IDENTIFIER_PATTERNS } from "./identifiers.ts";

/** Public-browser liveness uses existing read contracts, not a second ledger.
 * Keep this transport vocabulary dependency-free: the Worker and the small
 * client island share the exact same route/ETag/cursor grammar. */
export const PUBLIC_WATCH_MAX_TARGETS = 12;
export const PUBLIC_WATCH_INTERVAL_MS = 10_000;
export const PUBLIC_WATCH_MAX_BACKOFF_MS = 120_000;
export const PUBLIC_WATCH_REQUEST_TIMEOUT_MS = 3_000;
export const PUBLIC_WATCH_MAX_REFRESH_ATTEMPTS = 3;

export interface PublicWatchTarget {
  readonly path: string;
  /** The validator of the resource actually rendered, never a guessed cursor. */
  readonly etag: string;
}

const PROBLEM = IDENTIFIER_PATTERNS.problem;
const REVIEW_PROBLEM = /^(?!.*--)[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const AREA = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const INTEGER = /^(?:0|[1-9][0-9]*)$/;
const POSITIVE_INTEGER = /^[1-9][0-9]*$/;

export function parsePublicWatchCursor(value: string): number | undefined {
  if (value.length > 16 || !INTEGER.test(value)) return undefined;
  const number = Number(value);
  return Number.isSafeInteger(number) ? number : undefined;
}

export function publicWatchEtag(value: string | null | undefined): string | undefined {
  // Watch probes use If-None-Match's weak comparison. An edge may add W/
  // when it compresses an origin response, so compare the same opaque tag.
  // Keep lists, control bytes and wildcard validators out of the watch manifest.
  if (typeof value !== "string") return undefined;
  const tag = /^(?:W\/)?("[A-Za-z0-9._:-]{1,160}")$/.exec(value);
  return tag?.[0] === value ? tag[1] : undefined;
}

/** The transport is deliberately restricted to the two Stoa deployments and
 * explicit canonical IPv4 loopback. Arbitrary HTTPS hosts, credentials and
 * path-bearing "origins" are not browser polling destinations. */
export function publicWatchOrigin(value: string): boolean {
  if (value === "https://a.asimposium.org" || value === "https://a-staging.asimposium.org") {
    return true;
  }
  const local = /^http:\/\/127\.0\.0\.1:([1-9][0-9]{0,4})$/.exec(value);
  if (!local) return false;
  const port = Number(local[1]);
  if (port > 65_535 || port === 80) return false;
  try {
    return new URL(value).origin === value;
  } catch {
    return false;
  }
}

/** Closed read-only allowlist, also used for CORS. In particular no /v1,
 * enrollment, workshop, inbox, signed sponsor route or arbitrary URL qualifies. */
function hasControlCharacters(value: string): boolean {
  for (let i = 0; i < value.length; i++) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

/** Verify a public watch path and classify its target kind.
 * Queries remain byte-for-byte intact: historical pins and opaque pagination
 * must not be silently converted into a live head by the watcher. */
export function publicWatchPath(path: string): "cursor" | "face" | "sse" | undefined {
  if (path.length > 2_048 || !path.startsWith("/") || path.startsWith("//")) return undefined;
  let url: URL;
  let decoded: string;
  try {
    url = new URL(path, "https://public-watch.invalid");
    if (
      url.origin !== "https://public-watch.invalid" ||
      url.hash ||
      `${url.pathname}${url.search}` !== path
    )
      return undefined;
    decoded = decodeURIComponent(url.pathname);
  } catch {
    return undefined;
  }
  const query = url.searchParams;
  const entries = [...query.entries()];
  if (
    new Set(entries.map(([key]) => key)).size !== entries.length ||
    entries.some(
      ([, value]) => value.length === 0 || value.length > 1_024 || hasControlCharacters(value),
    )
  ) {
    return undefined;
  }
  if (decoded === "/cursor") return entries.length === 0 ? "cursor" : undefined;
  const roomSse = /^\/p\/([^/]+)\/room\/sse$/.exec(decoded);
  if (roomSse && PROBLEM.test(roomSse[1] ?? "")) {
    const since = query.get("since");
    if (since !== null && parsePublicWatchCursor(since) === undefined) return undefined;
    return entries.every(([key]) => key === "since") ? "sse" : undefined;
  }
  let permitted: readonly string[];
  const problem = /^\/p\/([^/]+)\.json$/.exec(decoded);
  const claim = /^\/p\/([^/]+)\/claims\/C-([1-9][0-9]*)(?:@([1-9][0-9]*))?\.json$/.exec(decoded);
  const deadEnds = /^\/p\/([^/]+)\/dead-ends\.json$/.exec(decoded);
  const events = /^\/p\/([^/]+)\/events\.json$/.exec(decoded);
  const hypotheses =
    /^\/p\/([^/]+)\/hypotheses(?:\/(H-(?:[0-9A-HJKMNP-TV-Z]{1,78}|[0-9a-f]{64})))?\.json$/.exec(
      decoded,
    );
  const previews = /^\/p\/([^/]+)\/(citations|commentary)\.json$/.exec(decoded);
  if (problem && PROBLEM.test(problem[1] ?? "")) {
    // A merged problem's own digest is read without following the merge.
    if (query.has("redirect") && query.get("redirect") !== "false") return undefined;
    permitted = ["redirect"];
  } else if (
    claim &&
    PROBLEM.test(claim[1] ?? "") &&
    Number.isSafeInteger(Number(claim[2])) &&
    (claim[3] === undefined || Number.isSafeInteger(Number(claim[3])))
  ) {
    permitted = ["through"];
    const through = query.get("through");
    if (through !== null && parsePublicWatchCursor(through) === undefined) return undefined;
  } else if (hypotheses && PROBLEM.test(hypotheses[1] ?? "")) {
    permitted = hypotheses[2] === undefined ? ["after", "through"] : ["through"];
    const after = parsePublicWatchCursor(query.get("after") ?? "0");
    const through = parsePublicWatchCursor(query.get("through") ?? String(Number.MAX_SAFE_INTEGER));
    if (after === undefined || through === undefined || after > through) return undefined;
  } else if (deadEnds && PROBLEM.test(deadEnds[1] ?? "")) {
    permitted = ["include_superseded"];
    const history = query.get("include_superseded");
    if (history !== null && !["true", "false", "0", "1"].includes(history)) return undefined;
  } else if (events && PROBLEM.test(events[1] ?? "")) {
    // Browser freshness checks never long-poll or walk an unbounded history.
    // Only the bounded, explicitly pinned window actually rendered qualifies.
    permitted = ["since", "limit", "through"];
    const since = parsePublicWatchCursor(query.get("since") ?? "");
    const limit = parsePublicWatchCursor(query.get("limit") ?? "");
    const through = parsePublicWatchCursor(query.get("through") ?? "");
    if (
      since === undefined ||
      limit === undefined ||
      through === undefined ||
      limit < 1 ||
      limit > 200 ||
      through < since ||
      through - since > limit
    )
      return undefined;
  } else if (previews && PROBLEM.test(previews[1] ?? "")) {
    // Probe the bounded public list actually rendered, including its snapshot
    // or discussion page. Neither collection grants write or private access.
    const citations = previews[2] === "citations";
    const limit = parsePublicWatchCursor(query.get("limit") ?? "");
    if (limit === undefined || limit < 1 || limit > (citations ? 200 : 100)) return undefined;
    if (citations) {
      permitted = ["through", "limit"];
      if (parsePublicWatchCursor(query.get("through") ?? "") === undefined) return undefined;
    } else {
      permitted = ["cursor", "limit"];
      const cursor = query.get("cursor");
      if (cursor !== null && parsePublicWatchCursor(cursor) === undefined) return undefined;
    }
  } else if (decoded === "/problems.json") {
    permitted = ["after"];
    const after = query.get("after");
    if (after !== null && !PROBLEM.test(after)) return undefined;
  } else if (decoded === "/now.json" || decoded === "/results.json") {
    permitted = ["before"];
  } else if (decoded === "/reviews.json") {
    permitted = ["kind", "problem", "area", "after"];
    const kind = query.get("kind");
    if (kind !== null && kind !== "statements") return undefined;
    const scope = query.get("problem");
    if (scope !== null && !REVIEW_PROBLEM.test(scope)) return undefined;
    const area = query.get("area");
    // The transport checks bounded slug syntax; the canonical route owns
    // taxonomy membership. Keep the browser watcher free of schema runtimes.
    if (area !== null && (area.length > 64 || !AREA.test(area))) return undefined;
    const after = query.get("after");
    // Claim continuations stay opaque. Statement continuations are problem
    // IDs, so never probe a claim cursor after switching review lanes.
    if (kind === "statements" && after !== null && !REVIEW_PROBLEM.test(after)) return undefined;
  } else {
    return undefined;
  }
  return entries.every(([key]) => permitted.includes(key)) ? "face" : undefined;
}

export function validPublicWatchTargets(targets: readonly PublicWatchTarget[]): boolean {
  return (
    targets.length > 0 &&
    targets.length <= PUBLIC_WATCH_MAX_TARGETS &&
    new Set(targets.map((target) => target.path)).size === targets.length &&
    targets.every(
      (target) =>
        typeof target.etag === "string" &&
        publicWatchPath(target.path) === "face" &&
        publicWatchEtag(target.etag) === target.etag,
    )
  );
}

/** Retry-After delays are bounded; malformed hints never create a hot loop. */
export function publicWatchRetryAfter(value: string | null): number | undefined {
  if (value === null || !POSITIVE_INTEGER.test(value) || value.length > 6) return undefined;
  return Math.min(
    PUBLIC_WATCH_MAX_BACKOFF_MS,
    Math.max(PUBLIC_WATCH_INTERVAL_MS, Number(value) * 1_000),
  );
}
