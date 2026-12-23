import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import {
  CredentialLookupError,
  StoredCredentialDamagedError,
} from "../../src/enrollment/credential-lookup.ts";
import { EnrollmentPersistenceError } from "../../src/enrollment/service.ts";
import { PassingReadError } from "../../src/http/passing-read.ts";
import {
  readFailure,
  storageRetryAfter,
  unhandledErrorProblem,
  writeFailure,
} from "../../src/http/storage-failure.ts";

/** An error as the D1 binding throws it: a prefix, and the first error as its cause. */
const d1 = (message: string, properties: object = {}) =>
  new Error(`D1_ERROR: ${message}`, { cause: Object.assign(new Error(message), properties) });

const INTERRUPTED: readonly Error[] = [
  d1("D1 DB reset because its code was updated."),
  d1("Internal error while starting up D1 DB storage caused object to be reset."),
  d1("Internal error in D1 DB storage caused object to be reset; reference = 0abc"),
  d1("Network connection lost."),
  d1("Replica disconnected from primary."),
  d1("Cannot resolve D1 DB due to transient issue on remote node."),
  new Error("put: We encountered an internal error. Please try again. (10001)"),
  new Error("get: Service is temporarily unavailable. (10043)"),
  new Error("put: Reduce your concurrent request rate for the same object. (10058)"),
  Object.assign(new Error("The Durable Object's code has been updated."), { retryable: true }),
  new CredentialLookupError(new Error("D1_ERROR: storage canary")),
  new PassingReadError("SOURCE_CHANGED"),
  // A reader names its own step and keeps the first error as the cause.
  new Error("READER_STEP_FAILED", { cause: d1("Network connection lost.") }),
];
const OVERLOADED: readonly Error[] = [
  d1("D1 DB is overloaded. Requests queued for too long."),
  d1("D1 DB is overloaded. Too many requests queued."),
  // Cloudflare asks not to repeat at once, also when it marks the error as passing.
  Object.assign(new Error("Durable Object is overloaded."), { retryable: true, overloaded: true }),
  new CredentialLookupError(d1("D1 DB is overloaded. Too many requests queued.")),
];
const LASTING: readonly unknown[] = [
  d1("UNIQUE constraint failed: events.id: SQLITE_CONSTRAINT"),
  d1("KRATER_EVENT_ENVELOPE_IMMUTABLE: SQLITE_CONSTRAINT"),
  d1("D1 DB storage operation exceeded timeout which caused object to be reset."),
  d1("Exceeded maximum DB size."),
  d1("something that nobody has documented"),
  new Error("get: The specified object name is not valid. (10020)"),
  new Error("put: At least one of the pre-conditions you specified did not hold. (10031)"),
  new EnrollmentPersistenceError(),
  new CredentialLookupError(new StoredCredentialDamagedError("F-1")),
  new TypeError("undefined is not a function"),
  // Text that somebody sent does not decide.
  new Error('invalid title "Network connection lost."'),
  new Error("rejected: D1 DB is overloaded"),
  { message: "Network connection lost.", retryable: true },
  "Network connection lost.",
  undefined,
];

let lines: string[] = [];
let spy: { mockRestore(): void };
beforeEach(() => {
  lines = [];
  spy = spyOn(console, "error").mockImplementation((...line: unknown[]) => {
    lines.push(line.map(String).join(" "));
  });
});
afterEach(() => spy.mockRestore());

describe("an error that no route has handled", () => {
  test("only documented passing errors give a waiting time", () => {
    expect(INTERRUPTED.map(storageRetryAfter)).toEqual(INTERRUPTED.map(() => 5));
    expect(OVERLOADED.map(storageRetryAfter)).toEqual(OVERLOADED.map(() => 30));
    expect(LASTING.map(storageRetryAfter)).toEqual(LASTING.map(() => undefined));
  });

  test("an error that points at itself ends the search", () => {
    const loop = new Error("loop");
    loop.cause = loop;
    expect(storageRetryAfter(loop)).toBeUndefined();
  });

  test("a route's own answer to a failed read or write follows the same rule", () => {
    const advice = "Repeat it with the same Idempotency-Key.";
    for (const error of [...INTERRUPTED, ...OVERLOADED]) {
      const wait = String(storageRetryAfter(error));
      const headers = { "cache-control": "private, no-store", "retry-after": wait };
      expect(readFailure(error, advice)).toEqual({ status: 503, fixHint: advice, headers });
      expect(writeFailure(error, advice)).toEqual({ status: 503, fixHint: advice, headers });
    }
    for (const error of LASTING) {
      const headers = { "cache-control": "private, no-store" };
      const read = readFailure(error, advice);
      expect(read).toEqual({ status: 500, fixHint: read.fixHint, headers });
      // The advice for a passing error would be wrong here.
      expect(read.fixHint).toContain("will probably fail in the same way");
      // A write may be stored, whatever failed after it. Its advice stays.
      expect(writeFailure(error, advice)).toEqual({ status: 500, fixHint: advice, headers });
    }
  });

  test.each(["GET", "HEAD", "POST", "DELETE"])(
    "the answer and the log line for %s name the kind and never the text of the error",
    async (method) => {
      const reads = method === "GET" || method === "HEAD";
      const request = new Request("https://a.asimposium.org/v1/sessions/asimp_ag_secret/pack", {
        method,
      });
      for (const [error, status, wait, cause] of [
        [INTERRUPTED[3], 503, "5", "storage"],
        [OVERLOADED[0], 503, "30", "storage"],
        [new TypeError("PRIVATE canary"), 500, null, "program"],
        [LASTING[0], 500, null, "program"],
      ] as const) {
        lines = [];
        const response = unhandledErrorProblem(error, request);
        expect([response.status, response.headers.get("retry-after")]).toEqual([status, wait]);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
        const text = await response.text();
        const body = ProblemDocumentSchema.parse(JSON.parse(text));
        // A read has no key, and a write must not be repeated without its key.
        expect(body.fix_hint.includes("the same Idempotency-Key")).toBe(!reads);
        if (wait !== null) {
          expect(body.fix_hint).toContain(`Wait ${wait} seconds`);
          expect(body.detail).toContain(reads ? "Nothing was changed" : "may or may not have been");
        }
        expect(lines.map((line) => JSON.parse(line))).toEqual([
          {
            stage: "unhandled-error",
            cause,
            method,
            path: "/v1/sessions/<redacted>/pack",
            status,
          },
        ]);
        for (const said of [text, ...lines]) {
          expect(said).not.toContain("canary");
          expect(said).not.toContain("SQLITE");
          expect(said).not.toContain("connection lost");
          expect(said).not.toContain("asimp_ag_");
        }
      }
    },
  );
});
