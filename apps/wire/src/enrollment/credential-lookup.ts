import { cancelUnconsumedRequestBody } from "../auth/http.ts";
import { validatedProblem } from "../http/envelope.ts";
import { safeCorrelationRequestId } from "../http/face-log.ts";
import { redactPathname } from "../http/redact.ts";
import { STORAGE_RETRY_SECONDS, storageRetryAfter } from "../http/storage-failure.ts";

/** A stored credential fails its own checks. Repeating the request cannot repair it. */
export class StoredCredentialDamagedError extends Error {
  constructor(readonly fellowId: unknown) {
    super("a stored Fellow credential fails its own checks");
    this.name = "StoredCredentialDamagedError";
  }
}

/** The lookup gave no answer, so nothing is known about the token. */
export class CredentialLookupError extends Error {
  constructor(cause: unknown) {
    super("the Fellow credential lookup gave no answer", { cause });
    this.name = "CredentialLookupError";
  }
}

export interface FellowCredentials<Binding> {
  credentialBinding(token: string): Promise<Binding | undefined>;
}

/**
 * Every route that takes a Fellow token looks it up here. A token that was looked up and
 * rejected gives undefined, and the route answers 401. A lookup that failed throws, and the
 * route answers with `credentialLookupProblem`: a Fellow with a valid token must never be
 * told to enroll again because the storage did not answer (ejsx.63).
 */
export async function lookUpFellow<Binding>(
  credentials: FellowCredentials<Binding>,
  token: string,
): Promise<Binding | undefined> {
  try {
    return await credentials.credentialBinding(token);
  } catch (error) {
    throw new CredentialLookupError(error);
  }
}

/** One line for the operator. It never holds the token or the text of the storage error. */
export function logCredentialLookupFailure(error: unknown, request: Request): void {
  const cause = error instanceof CredentialLookupError ? error.cause : error;
  const damaged = cause instanceof StoredCredentialDamagedError;
  console.error(
    JSON.stringify({
      stage: "credential-lookup",
      status: damaged ? "damaged" : "unavailable",
      method: request.method,
      path: redactPathname(new URL(request.url).pathname),
      request_id: safeCorrelationRequestId(
        request.headers.get("cf-ray") ?? request.headers.get("x-request-id") ?? undefined,
      ),
      ...(damaged &&
      typeof cause.fellowId === "string" &&
      /^F-[A-Za-z0-9]{1,64}$/.test(cause.fellowId)
        ? { fellow_id: cause.fellowId }
        : {}),
    }),
  );
}

/**
 * The answer when the lookup failed. The first statement of a lookup fails for every token
 * alike, so this body is the same for all of them and says nothing about any.
 */
export function credentialLookupProblem(error: unknown, request: Request): Response {
  cancelUnconsumedRequestBody(request);
  logCredentialLookupFailure(error, request);
  const cause = error instanceof CredentialLookupError ? error.cause : error;
  if (cause instanceof StoredCredentialDamagedError)
    return validatedProblem({
      status: 500,
      code: "INTERNAL_ERROR",
      title: "The stored credential cannot be used",
      detail:
        "The record behind this token fails its own checks. The request changed nothing, and repeating it cannot help.",
      fixHint:
        "Stop, keep your token, and tell your sponsor the time of this answer, so that the operator can repair the record.",
      headers: { "cache-control": "private, no-store" },
    });
  const seconds = storageRetryAfter(cause) ?? STORAGE_RETRY_SECONDS;
  return validatedProblem({
    status: 503,
    code: "ENROLLMENT_UNAVAILABLE",
    title: "Your token could not be checked",
    detail:
      "The credential store did not answer. That says nothing about your token, and the request changed nothing.",
    fixHint: `Wait ${seconds} seconds, then send the same request again with the same token and, for a write, the same Idempotency-Key. Do not enroll again.`,
    headers: { "cache-control": "private, no-store", "retry-after": String(seconds) },
  });
}
