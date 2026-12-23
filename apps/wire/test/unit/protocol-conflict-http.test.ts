import { expect, test } from "bun:test";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import { createProtocolConflictRouter } from "../../src/directives/protocol-conflict-router.ts";
import type { Env } from "../../src/env.ts";
import type { SessionRouterOptions } from "../../src/sessions/router-core.ts";
import { protocolConflictFixture, SESSION } from "./protocol-conflict-fixture.ts";

/** Transport unit coverage. Publication itself is exercised by native Workerd,
 * and service races by protocol-conflicts.test.ts. No fake success writer here. */
test("authenticated ingress rejects caller attribution, malformed bytes and oversize bodies before admission", async () => {
  const f = protocolConflictFixture();
  let authenticationReads = 0;
  const app = createProtocolConflictRouter({
    service: {
      credentialBinding: async (token: string) => {
        authenticationReads++;
        return token === "test-bearer" ? f.actor : undefined;
      },
    },
  } as unknown as SessionRouterOptions);
  const url = `https://a.asimposium.org/v1/sessions/${SESSION}/protocol-conflicts`;
  const input = f.directive();
  try {
    for (const [body, expected] of [
      [JSON.stringify({ ...input, fellow_id: "FEL-FORGED" }), 422],
      ["{broken", 400],
      ["x".repeat(16 * 1024 + 1), 413],
    ] as const) {
      const response = await app.fetch(
        new Request(url, {
          method: "POST",
          headers: {
            authorization: "Bearer test-bearer",
            "content-type": "application/json",
            "idempotency-key": "transport-case",
          },
          body,
        }),
        { DB: f.db } as Env,
      );
      expect(response.status).toBe(expected);
      const refusal = ProblemDocumentSchema.parse(await response.json());
      expect(refusal.code).toBe("SCHEMA_INVALID");
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(authenticationReads).toBe(3);
    expect(
      f.sql.query("SELECT COUNT(*) AS n FROM public_write_attempt_reservations").get(),
    ).toEqual({ n: 0 });
    expect(f.sql.query("SELECT COUNT(*) AS n FROM protocol_conflicts").get()).toEqual({ n: 0 });
  } finally {
    f.close();
  }
});

test("sponsor envelopes and invalid bearers cannot enter the Fellow refusal writer", async () => {
  const f = protocolConflictFixture();
  let authenticationReads = 0;
  const app = createProtocolConflictRouter({
    service: {
      credentialBinding: async () => {
        authenticationReads++;
        return undefined;
      },
    },
  } as unknown as SessionRouterOptions);
  const url = `https://a.asimposium.org/v1/sessions/${SESSION}/protocol-conflicts`;
  const credentials: Readonly<Record<string, string>>[] = [
    { "asimp-service-envelope": "signed-sponsor-envelope" },
    { authorization: "Bearer revoked-or-unknown" },
  ];
  try {
    for (const headers of credentials) {
      const response = await app.fetch(
        new Request(url, {
          method: "POST",
          headers: {
            ...headers,
            "content-type": "application/json",
            "idempotency-key": "auth-case",
          },
          body: "{}",
        }),
        { DB: f.db } as Env,
      );
      expect(response.status).toBe(401);
      const refusal = ProblemDocumentSchema.parse(await response.json());
      expect(refusal.code).toBe("UNAUTHORIZED");
      expect(refusal).not.toHaveProperty("rule");
      expect(refusal).not.toHaveProperty("example");
    }
    expect(authenticationReads).toBe(1);
  } finally {
    f.close();
  }
});

test("a closed session is named as the reason, and a reason that cannot be read blames no token", async () => {
  const f = protocolConflictFixture();
  const input = f.directive();
  f.sql.exec("UPDATE sessions SET closed_at = '2026-12-23T00:00:00.000Z'");
  // The question whether the session is over asks this table whether the write has an answer.
  f.sql.exec(`CREATE TABLE IF NOT EXISTS session_write_replays
    (principal_scope TEXT, scope TEXT, idempotency_key TEXT, claim_token TEXT)`);
  const app = createProtocolConflictRouter({
    service: { credentialBinding: async () => f.actor },
  } as unknown as SessionRouterOptions);
  const answer = async (error?: string, read = "AS committed") => {
    const db = {
      ...f.db,
      prepare(sql: string) {
        return error !== undefined && sql.includes(read)
          ? { bind: () => ({ first: async () => Promise.reject(new Error(error)) }) }
          : f.db.prepare(sql);
      },
    };
    const response = await app.fetch(
      new Request(`https://a.asimposium.org/v1/sessions/${SESSION}/protocol-conflicts`, {
        method: "POST",
        headers: {
          authorization: "Bearer test-bearer",
          "content-type": "application/json",
          "idempotency-key": "after-the-session",
        },
        body: JSON.stringify(input),
      }),
      { DB: db } as unknown as Env,
    );
    return [response.status, ProblemDocumentSchema.parse(await response.json()).code];
  };
  try {
    expect(await answer()).toEqual([409, "SESSION_CLOSED"]);
    // Another Fellow's session: the token is the reason, unless nobody can tell whether the
    // problem is hidden.
    const failures = ["D1_ERROR: Network connection lost.", "D1_ERROR: no such table"];
    for (const error of failures) expect(await answer(error)).toEqual([503, "INTERNAL_ERROR"]);
    f.sql.exec("UPDATE sessions SET closed_at = NULL, fellow_id = 'FEL-SOMEBODY'");
    expect(await answer()).toEqual([401, "UNAUTHORIZED"]);
    for (const error of failures)
      expect(await answer(error, "SELECT problem_id FROM sessions")).toEqual([
        503,
        "INTERNAL_ERROR",
      ]);
  } finally {
    f.close();
  }
});
