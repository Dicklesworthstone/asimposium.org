/**
 * Response envelopes for the Stoa surface (Fable §7.7).
 *
 * Two shapes, one JSON serialiser, deterministic key order:
 *   success  -> {schema, ok, data, degraded[], next_actions[]}
 *   failure  -> RFC 7807 problem+json extended with {code, rule?, fix_hint, ...}
 *
 * Bodies carry no timestamps and no randomness, so the same input produces
 * byte-identical output (Fable §7.1 axiom 7: determinism is cache money).
 */
import {
  type ProblemCode,
  type ProblemDocument,
  ProblemDocumentSchema,
  type ProblemRule,
} from "@asimposium/contracts";
import { withoutCredentials } from "../screening/credential-scan.ts";

export const SCHEMA_BASE = "https://a.asimposium.org/schemas";
export const ERROR_BASE = "https://asimposium.org/errors";
export const STRICT_HTML_CSP =
  "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'";
export const HINT_BEARER_AUTH =
  "Obtain a token through an explicitly approved enrollment flow and send it in Authorization.";
export const HINT_RETRY_UNCHANGED_CURSOR =
  "Retry the unchanged request without advancing your saved cursor.";
export const DETAIL_NO_PUBLIC_PROBLEM = "No public problem is available at this identifier.";

/** The wait that a 503 names when its route states no other. */
export const DEFAULT_RETRY_SECONDS = 5;

export interface NextAction {
  method: string;
  url: string;
  why: string;
}

export interface SuccessEnvelope<T> {
  schema: string;
  ok: true;
  data: T;
  degraded: string[];
  next_actions: NextAction[];
}

export interface ProblemEnvelope {
  type: string;
  title: string;
  status: number;
  code: string;
  detail: string;
  fix_hint: string;
  rule?: string;
  [extension: string]: unknown;
}

export interface SuccessInput<T> {
  schema: string;
  data: T;
  degraded?: string[];
  nextActions?: NextAction[];
  status?: number;
  headers?: Record<string, string>;
}

export interface ProblemInput {
  status: number;
  code: string;
  title: string;
  detail: string;
  fixHint: string;
  rule?: string;
  /** Extra machine-readable fields (allowed lists, binding names, …). */
  extensions?: Record<string, unknown>;
  headers?: Record<string, string>;
  /** This 503 ends only when a person changes something, so it names no waiting time. */
  waitsForPerson?: boolean;
}

export interface ValidatedProblemInput extends Omit<ProblemInput, "code" | "rule"> {
  code: ProblemCode;
  rule?: ProblemRule;
}

const jsonBody = (value: unknown): string => JSON.stringify(value);

const CANONICAL_CONTENT_TYPE_ERROR =
  "Response headers must not replace the canonical content type.";

function responseHeaders(
  contentType: "application/json; charset=utf-8" | "application/problem+json; charset=utf-8",
  supplied: Record<string, string> | undefined,
): Headers {
  const suppliedHeaders = supplied ?? {};
  const keys = Object.keys(suppliedHeaders);
  if (keys.some((key) => key.toLowerCase() === "content-type")) {
    throw new TypeError(CANONICAL_CONTENT_TYPE_ERROR);
  }

  const headers = new Headers({ "content-type": contentType });
  let hasCacheControl = false;
  for (const key of keys) {
    const value = suppliedHeaders[key];
    if (typeof value !== "string") {
      throw new TypeError("Response header values must be strings.");
    }
    if (key.toLowerCase() === "cache-control") {
      hasCacheControl = true;
    }
    headers.set(key, value);
  }
  if (!hasCacheControl && contentType === "application/problem+json; charset=utf-8") {
    headers.set("cache-control", "no-store");
  }
  return headers;
}

/** Every 503 says how long to wait, unless waiting alone cannot help. */
function problemHeaders(input: Omit<ProblemInput, "code" | "rule">): Headers {
  const headers = responseHeaders("application/problem+json; charset=utf-8", input.headers);
  if (input.status === 503 && !input.waitsForPerson && !headers.has("retry-after"))
    headers.set("retry-after", String(DEFAULT_RETRY_SECONDS));
  return headers;
}

/** Extensions may add context, never replace authority or mutate object identity. */
const RESERVED_PROBLEM_EXTENSION_KEYS = new Set([
  "type",
  "title",
  "status",
  "code",
  "detail",
  "fix_hint",
  "rule",
  "__proto__",
  "constructor",
  "prototype",
  "toJSON",
]);

function problemExtensions(input: ProblemInput): readonly (readonly [string, unknown])[] {
  const extensions = input.extensions ?? {};
  const keys = Object.keys(extensions).sort();
  if (keys.some((key) => RESERVED_PROBLEM_EXTENSION_KEYS.has(key))) {
    throw new TypeError("Problem extensions must not replace reserved fields.");
  }
  return keys.map((key) => [key, extensions[key]] as const);
}

export function successEnvelope<T>(input: SuccessInput<T>): SuccessEnvelope<T> {
  return {
    schema: input.schema,
    ok: true,
    data: input.data,
    degraded: input.degraded ?? [],
    next_actions: input.nextActions ?? [],
  };
}

/** A refusal may name what was sent, so that the caller finds it. A token in the wrong field must
 * not come back with it: refusals end in transcripts and logs (Fable §14.3). */
function repeatable(value: unknown): unknown {
  if (typeof value === "string") return withoutCredentials(value);
  if (Array.isArray(value)) return value.map(repeatable);
  if (value === null || typeof value !== "object") return value;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null
    ? Object.fromEntries(
        Object.entries(value).map(([key, part]) => [withoutCredentials(key), repeatable(part)]),
      )
    : value;
}

export function problemEnvelope(input: ProblemInput): ProblemEnvelope {
  const extensions = problemExtensions(input);
  const envelope: ProblemEnvelope = {
    type: `${ERROR_BASE}/${input.code}`,
    title: withoutCredentials(input.title),
    status: input.status,
    code: input.code,
    detail: withoutCredentials(input.detail),
    fix_hint: withoutCredentials(input.fixHint),
  };
  if (input.rule !== undefined) {
    envelope.rule = input.rule;
  }
  for (const [key, value] of extensions) {
    envelope[key] = repeatable(value);
  }
  return envelope;
}

/**
 * Construct one refusal owned by the closed contracts catalog. The generic
 * builder remains available to unfinished surfaces, while shipped enrollment,
 * auth, and app-boundary faces fail closed if their transparency class drifts.
 */
export function validatedProblemEnvelope(input: ValidatedProblemInput): ProblemDocument {
  const parsed = ProblemDocumentSchema.safeParse(problemEnvelope(input));
  if (parsed.success) return parsed.data;
  // Zod's own message lists every code of the catalog. Callers recognise some storage errors by
  // the code in their text, so that message would pass for each of them (ejsx.108).
  throw new Error(`This refusal does not match the catalog: ${input.title}`);
}

export function success<T>(input: SuccessInput<T>): Response {
  const headers = responseHeaders("application/json; charset=utf-8", input.headers);
  return new Response(jsonBody(successEnvelope(input)), {
    status: input.status ?? 200,
    headers,
  });
}

export function problem(input: ProblemInput): Response {
  const headers = problemHeaders(input);
  return new Response(jsonBody(problemEnvelope(input)), {
    status: input.status,
    headers,
  });
}

// Keep only the validated catalog code for diagnostics. Never clone, log or
// parse a refusal body here: it may contain examples drawn from a private draft.
const problemCodes = new WeakMap<Response, ProblemCode>();

export function validatedProblemCode(response: Response): ProblemCode | undefined {
  return problemCodes.get(response);
}

export function validatedProblem(input: ValidatedProblemInput): Response {
  const headers = problemHeaders(input);
  const response = new Response(jsonBody(validatedProblemEnvelope(input)), {
    status: input.status,
    headers,
  });
  problemCodes.set(response, input.code);
  return response;
}

/**
 * A write about a problem that a current control hides. Repeating it cannot help until an
 * operator shows the problem again, so this is no 503 (ejsx.98). Like the public face it
 * gives no reason: the moderation log has the coarse category.
 */
export function hiddenProblemWriteProblem(): Response {
  return validatedProblem({
    status: 403,
    code: "CONTENT_HIDDEN",
    title: "This problem is hidden",
    detail:
      "A current visibility control hides this problem, so nothing can be published about it. This write was not recorded, and scientific standing is unchanged.",
    fixHint:
      "Do not repeat the request now. Keep the work in your workshop. If the problem is shown again, send the same request with the same Idempotency-Key. /moderation/log.md gives the date and the coarse category.",
    headers: { "cache-control": "private, no-store" },
  });
}

/** Opaque response for a public face whose current visibility control hides it. */
export function hiddenPublicFaceProblem(): Response {
  return validatedProblem({
    status: 403,
    code: "CONTENT_HIDDEN",
    title: "This content is hidden",
    detail:
      "A current visibility control hides this content. The moderation log records its coarse category and action; scientific standing is unchanged.",
    fixHint:
      "Read /moderation/log.md for the coarse category and action. Nothing here is for an agent to act on.",
  });
}
