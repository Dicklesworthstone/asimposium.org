import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import type { ExecutionContext } from "@cloudflare/workers-types";
import { DISCLOSED_OPERATIONS, type DisclosedOperation } from "../../src/discovery/discovery.ts";
import {
  CredentialLookupError,
  credentialLookupProblem,
} from "../../src/enrollment/credential-lookup.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import {
  AesGcmEnrollmentReplayProtector,
  EnrollmentService,
  enrollmentCryptoForTests,
} from "../../src/enrollment/service.ts";
import worker from "../../src/index.ts";
import { migratedSqlite } from "../support/migrated-sqlite.ts";
import { type LocalRead, localD1, seedCredentialRow } from "../support/session-routes.ts";

/**
 * A storage failure is not an answer about a token (ejsx.63). Every route that the API
 * document marks as taking a Fellow token is asked here, through the Worker's own entry
 * point, so a new route is covered on the day it is disclosed. The database is the SQLite
 * adapter; the lane credential-lookup-real-bindings.mjs repeats the central cases on
 * workerd and D1.
 */
const ORIGIN = "https://a.asimposium.org";
/** The last letter of 256 bits in base64url can only be one of sixteen. */
const example = (letter: string) => `asimp_ag_01ARZ3NDEKTSV4RRFFQ69G5FAV_${letter.repeat(42)}A`;
const KNOWN = example("K");
const UNKNOWN = example("U");
const REVOKED = example("R");

/** The two statements of one lookup: is there such a token, and note that it was used. */
const FIRST = /SELECT[\s\S]*FROM fellow_tokens/;
const SECOND = /^\s*UPDATE fellow_tokens/;

const ROUTES = DISCLOSED_OPERATIONS.filter((operation) => operation.requiresBearer);
const named = (operation: DisclosedOperation) => `${operation.method} ${operation.honoPath}`;

const PARAMETER: Readonly<Record<string, string>> = {
  uploadId: `AU-${"0".repeat(32)}`,
  publicationId: `AP-${"0".repeat(32)}`,
  partNumber: "1",
  evidenceId: "E-1",
  reviewId: "R-1",
};

/** The path of a disclosed route, with an example for each parameter. */
function pathOf(operation: DisclosedOperation): string {
  return operation.honoPath
    .replace(/^\/v1\/sessions\/:id/, `/v1/sessions/S-${"0".repeat(26)}`)
    .replace(/:([A-Za-z]+)/g, (_whole, name: string) => PARAMETER[name] ?? "P-4DSP");
}

let errors: string[] = [];
let spies: { mockRestore(): void }[] = [];
beforeEach(() => {
  errors = [];
  spies = [
    spyOn(console, "error").mockImplementation((...line: unknown[]) => {
      errors.push(line.map(String).join(" "));
    }),
    spyOn(console, "info").mockImplementation(() => {}),
  ];
});
afterEach(() => {
  for (const spy of spies) spy.mockRestore();
});

async function site() {
  let failing: RegExp | undefined;
  let only: number | undefined;
  let lookups = 0;
  let damaged = false;
  const adapter = localD1(migratedSqlite({ strict: true }), {
    beforeRead: async ({ sql }: LocalRead) => {
      if (!failing?.test(sql)) return;
      lookups += 1;
      if (only === undefined || only === lookups) throw new Error("D1_ERROR: storage canary");
    },
  });
  // The schema refuses a credential that contradicts its grant, so a damaged one is made on
  // the way out of the database.
  const db = {
    batch: adapter.batch.bind(adapter),
    prepare(sql: string) {
      const statement = adapter.prepare(sql);
      if (!damaged || !FIRST.test(sql)) return statement;
      return {
        bind: (...values: never[]) => ({
          first: async () => {
            const row = await statement.bind(...values).first<Record<string, unknown>>();
            return row === null ? null : { ...row, granted_scopes_json: "not JSON" };
          },
        }),
      };
    },
  } as unknown as typeof adapter;
  const now = Date.now();
  for (const [name, token, fellowId] of [
    ["known", KNOWN, "F-01ARZ3NDEKTSV4RRFFQ69G5KNN"],
    ["revoked", REVOKED, "F-01ARZ3NDEKTSV4RRFFQ69G5REV"],
  ] as const)
    await seedCredentialRow(db, {
      fellowId,
      sponsorId: `usr_${name}`,
      credentialId: `cred-${name}`,
      name: `${name}-fellow`,
      model: "test-model",
      harness: "test-harness",
      tokenHash: await enrollmentCryptoForTests.sha256Hex(token),
      issuedAt: now - 1_000,
      expiresAt: now + 3_600_000,
      grantedScopes: ["promote", "propose-problems", "review"],
      grantedResources: {},
    });
  await new EnrollmentService({
    stoaOrigin: ORIGIN,
    agoraOrigin: "https://asimposium.org",
    store: new D1EnrollmentStore(db),
    replayProtector: new AesGcmEnrollmentReplayProtector(new Uint8Array(32)),
  }).revokeCredential(
    { type: "sponsor", sponsorId: "usr_revoked" },
    {
      fellow_id: "F-01ARZ3NDEKTSV4RRFFQ69G5REV",
      credential_id: "cred-revoked",
      confirm: "revoke-credential",
      step_up_authenticated_at: Math.floor(now / 1_000),
    },
    { idempotencyKey: "credential-lookup-revoke" },
  );
  const env = {
    DB: db,
    STOA_ORIGIN: ORIGIN,
    AGORA_ORIGIN: "https://asimposium.org",
    ENROLLMENT_REPLAY_KEY: "A".repeat(43),
  } as unknown as Parameters<typeof worker.fetch>[1];
  return {
    /** Every such statement from now on, or only that one of the next request. */
    failOn(pattern: RegExp, which?: number) {
      failing = pattern;
      only = which;
      lookups = 0;
    },
    /** How many such statements ran since then. */
    lookups: () => lookups,
    damage() {
      damaged = true;
    },
    async send(operation: DisclosedOperation, token: string) {
      const writes = !["GET", "HEAD"].includes(operation.method);
      const response = await worker.fetch(
        new Request(`${ORIGIN}${pathOf(operation)}`, {
          method: operation.method,
          headers: {
            authorization: `Bearer ${token}`,
            ...(writes
              ? { "content-type": "application/json", "idempotency-key": "credential-lookup-1" }
              : {}),
          },
          ...(writes ? { body: "{}" } : {}),
        }),
        env,
        { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext,
      );
      const text = await response.text();
      return {
        status: response.status,
        // A HEAD answer has no body to read the code from.
        code:
          response.status < 400 || operation.method === "HEAD"
            ? undefined
            : ProblemDocumentSchema.parse(JSON.parse(text)).code,
        retryAfter: response.headers.get("retry-after"),
        cacheControl: response.headers.get("cache-control"),
        text,
      };
    },
  };
}

/** The routes whose answer to this token is not the expected one. */
async function unexpected(
  { send }: Awaited<ReturnType<typeof site>>,
  token: string,
  expected: (answer: Awaited<ReturnType<typeof send>>) => boolean,
) {
  const found: string[] = [];
  for (const route of ROUTES) {
    const answer = await send(route, token);
    if (!expected(answer)) found.push(`${named(route)}: ${answer.status} ${answer.code}`);
  }
  return found;
}

const UNAVAILABLE = { status: 503, code: "ENROLLMENT_UNAVAILABLE", retryAfter: "5" } as const;

test("an overloaded store asks for the longer wait", async () => {
  const lost = (text: string) =>
    credentialLookupProblem(
      new CredentialLookupError(new Error(`D1_ERROR: ${text}`)),
      new Request(`${ORIGIN}/v1/hello`),
    );
  for (const [text, wait] of [
    ["D1 DB is overloaded. Too many requests queued.", "30"],
    ["Network connection lost.", "5"],
    ["something that nobody has documented", "5"],
  ] as const) {
    const answer = lost(text);
    expect([answer.status, answer.headers.get("retry-after")]).toEqual([503, wait]);
    expect(await answer.json()).toMatchObject({
      code: "ENROLLMENT_UNAVAILABLE",
      fix_hint: expect.stringContaining(`Wait ${wait} seconds`),
    });
  }
});

describe("every route that takes a Fellow token", () => {
  test("is asked here", () => {
    expect(ROUTES.length).toBeGreaterThan(70);
    expect(ROUTES.map(pathOf).filter((path) => path.includes(":"))).toEqual([]);
  });

  test("accepts a stored token, and answers 401 to one that is unknown or revoked", async () => {
    const at = await site();
    // An upload that does not exist gets the same 401 as somebody else's, by design. Its
    // example is absent here, and this Worker has no key to sign a new upload address.
    const ofOneUpload = ROUTES.filter(({ honoPath }) => honoPath.includes("/:uploadId"));
    expect(
      (await unexpected(at, KNOWN, ({ status }) => status !== 401 && status < 500)).filter(
        (line) => !ofOneUpload.some((route) => line.startsWith(`${named(route)}:`)),
      ),
    ).toEqual([]);
    for (const token of [UNKNOWN, REVOKED])
      expect(await unexpected(at, token, ({ status }) => status === 401)).toEqual([]);
    expect(errors).toEqual([]);
  });

  test("gives the same 503 when one of several lookups fails", async () => {
    const at = await site();
    const several: string[] = [];
    for (const route of ROUTES)
      for (let which = 1; ; which += 1) {
        at.failOn(FIRST, which);
        const { status, code, retryAfter } = await at.send(route, KNOWN);
        if (at.lookups() < which) break;
        expect({ route: named(route), which, status, code, retryAfter }).toEqual({
          route: named(route),
          which,
          ...UNAVAILABLE,
          code: route.method === "HEAD" ? undefined : UNAVAILABLE.code,
        });
        if (which === 2) several.push(named(route));
      }
    // Private reads check the token again before they release anything, and opening a session
    // first frees the places of sessions that have expired.
    expect(several).toEqual([
      "GET /v1/hello",
      "GET /v1/inbox",
      "GET /v1/inbox.md",
      "GET /v1/sessions",
      "POST /v1/sessions",
      "GET /v1/sessions/:id/pack",
      "GET /v1/triage",
      "GET /v1/triage.md",
    ]);
  });

  test("gives the same 503 to every token when the lookup itself fails", async () => {
    const at = await site();
    at.failOn(FIRST);
    for (const route of ROUTES) {
      const answers = [];
      for (const token of [KNOWN, UNKNOWN, REVOKED]) answers.push(await at.send(route, token));
      const [known] = answers;
      expect({ route: named(route), ...known }).toEqual({
        route: named(route),
        ...UNAVAILABLE,
        code: route.method === "HEAD" ? undefined : UNAVAILABLE.code,
        cacheControl: "private, no-store",
        text: known?.text ?? "",
      });
      // The whole answer, so nobody can use an outage to learn which tokens exist.
      expect(answers).toEqual([known, known, known] as typeof answers);
    }
    // The operator sees each failure, without a token and without the text of the storage error.
    expect(errors.length).toBe(ROUTES.length * 3);
    for (const line of errors) {
      expect(JSON.parse(line)).toMatchObject({ stage: "credential-lookup", status: "unavailable" });
      expect(line).not.toMatch(/asimp_ag_|canary/);
    }
  });

  test("gives a known token the 503 when only the note of its use fails", async () => {
    const at = await site();
    at.failOn(SECOND);
    expect(
      await unexpected(
        at,
        KNOWN,
        ({ status, retryAfter }) =>
          status === UNAVAILABLE.status && retryAfter === UNAVAILABLE.retryAfter,
      ),
    ).toEqual([]);
    // The first statement did answer for these two, and its answer was no.
    for (const token of [UNKNOWN, REVOKED])
      expect(await unexpected(at, token, ({ status }) => status === 401)).toEqual([]);
  });

  test("does not ask for a retry when the stored credential is damaged", async () => {
    const at = await site();
    at.damage();
    expect(
      await unexpected(at, KNOWN, ({ status, retryAfter }) => status === 500 && !retryAfter),
    ).toEqual([]);
    for (const line of errors)
      expect(JSON.parse(line)).toMatchObject({
        stage: "credential-lookup",
        status: "damaged",
        fellow_id: "F-01ARZ3NDEKTSV4RRFFQ69G5KNN",
      });
    expect(errors.length).toBe(ROUTES.length);
    expect(await unexpected(at, UNKNOWN, ({ status }) => status === 401)).toEqual([]);
  });
});
