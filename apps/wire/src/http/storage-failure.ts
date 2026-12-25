import {
  CredentialLookupError,
  StoredCredentialDamagedError,
} from "../enrollment/credential-lookup.ts";
import { IfcViolationError, ifcViolationResponse } from "../ifc/lattice.ts";
import { DEFAULT_RETRY_SECONDS, type ValidatedProblemInput, validatedProblem } from "./envelope.ts";
import { PassingReadError } from "./passing-read.ts";
import { redactPathname } from "./redact.ts";

/** How long a caller waits after an ordinary interruption, and after an overload. */
export const STORAGE_RETRY_SECONDS = DEFAULT_RETRY_SECONDS;
export const STORAGE_OVERLOAD_RETRY_SECONDS = 30;

/**
 * The D1 errors that Cloudflare marks "Retry the operation" (read 2026-12-23:
 * developers.cloudflare.com/d1/observability/debug-d1/). Everything else there comes from the
 * statement or from a limit, and the same request would fail again.
 */
const D1_INTERRUPTED = [
  "D1 DB reset because its code was updated",
  "Internal error while starting up D1 DB storage caused object to be reset",
  "Internal error in D1 DB storage caused object to be reset",
  "Network connection lost",
  "Replica disconnected from primary",
  "Cannot resolve D1 DB due to transient issue on remote node",
] as const;
const D1_OVERLOADED = "D1 DB is overloaded";

/** R2 ends its message with a number (developers.cloudflare.com/r2/api/error-codes/):
 * InternalError, ServiceUnavailable, and too many writes to one key. */
const R2_INTERRUPTED = /^[A-Za-z]+: .* \((?:10001|10043|10058)\)$/s;

/**
 * How many seconds to wait when this error came from D1, R2 or a Durable Object and can pass.
 * Undefined for every other error: a constraint, a damaged row, a fault of the program, or one
 * that nobody has documented. Then waiting would not help, or nobody knows that it would.
 *
 * The bindings wrap the first error, so the causes are asked too. A message counts only when it
 * starts with the documented words: elsewhere it could quote a text that somebody sent.
 */
export function storageRetryAfter(error: unknown): number | undefined {
  let at = error;
  /** The lookup of a token failed, whatever the reason. The token itself was not judged. */
  let lookup: number | undefined;
  for (let depth = 0; at instanceof Error && depth < 5; depth += 1) {
    if (at instanceof StoredCredentialDamagedError) return undefined;
    if (at instanceof PassingReadError) return STORAGE_RETRY_SECONDS;
    const { overloaded, retryable } = at as { overloaded?: unknown; retryable?: unknown };
    const message = at.message.replace(/^D1_[A-Z]+: /, "");
    if (overloaded === true || message.startsWith(D1_OVERLOADED))
      return STORAGE_OVERLOAD_RETRY_SECONDS;
    if (
      retryable === true ||
      D1_INTERRUPTED.some((text) => message.startsWith(text)) ||
      R2_INTERRUPTED.test(message)
    )
      return STORAGE_RETRY_SECONDS;
    if (at instanceof CredentialLookupError) lookup = STORAGE_RETRY_SECONDS;
    at = at.cause;
  }
  return lookup;
}

/**
 * What a route answers when its own read has failed; the route adds its title and its detail.
 * A cause that can pass gives 503, the route's advice and the waiting time. Every other cause
 * gives 500 without one. So does a call without an error: the route itself found that it cannot
 * show the result, and the next request would find the same.
 */
export function readFailure(
  error: unknown,
  advice: string,
): Pick<ValidatedProblemInput, "status" | "fixHint" | "headers"> {
  const seconds = storageRetryAfter(error);
  return seconds === undefined
    ? {
        status: 500,
        fixHint:
          "Repeating this request will probably fail in the same way. Keep any saved cursor and report the route and time.",
        headers: { "cache-control": "private, no-store" },
      }
    : {
        status: 503,
        fixHint: advice,
        headers: { "cache-control": "private, no-store", "retry-after": String(seconds) },
      };
}

/**
 * The same decision for a write. Its advice stays in both cases: whether something was stored is
 * open, and the same key answers that without storing it twice.
 */
export function writeFailure(
  error: unknown,
  advice: string,
): Pick<ValidatedProblemInput, "status" | "fixHint" | "headers"> {
  return { ...readFailure(error, advice), fixHint: advice };
}

/**
 * The answer to an error that no route has handled. An interruption of the storage says "wait,
 * then repeat". Anything else stays a 500 without a waiting time. The log line names the kind of
 * error and the redacted path, never the text of the error. A router whose writes take no key
 * says in `repeat` how the same write is recognized.
 */
export function unhandledErrorProblem(
  error: unknown,
  request: Request,
  repeat = "with the same Idempotency-Key",
): Response {
  if (error instanceof IfcViolationError) return ifcViolationResponse(error);
  const seconds = storageRetryAfter(error);
  const reads = request.method === "GET" || request.method === "HEAD";
  console.error(
    JSON.stringify({
      stage: "unhandled-error",
      cause: seconds === undefined ? "program" : "storage",
      method: request.method,
      path: redactPathname(new URL(request.url).pathname),
      status: seconds === undefined ? 500 : 503,
    }),
  );
  if (seconds === undefined)
    return validatedProblem({
      status: 500,
      code: "INTERNAL_ERROR",
      title: "The Worker failed to handle this request",
      detail: "An unexpected error occurred. Its details are not disclosed on this face.",
      fixHint: `Retry the request${reads ? "" : ` ${repeat}`}. If it persists, report the route and the time of the attempt.`,
      headers: { "cache-control": "private, no-store" },
    });
  return validatedProblem({
    status: 503,
    code: "INTERNAL_ERROR",
    title: "The storage was interrupted",
    detail: reads
      ? "The storage did not answer, so there is no result to show. Nothing was changed."
      : `The request may or may not have been recorded. Repeating it ${repeat} cannot record it twice.`,
    fixHint: `Wait ${seconds} seconds, then send the same request again${reads ? "" : ` ${repeat}`}.`,
    headers: { "cache-control": "private, no-store", "retry-after": String(seconds) },
  });
}
