import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { mkdtempSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SERVICE_ENVELOPE_HEADER } from "../../src/auth/http.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import {
  AesGcmEnrollmentReplayProtector,
  EnrollmentService,
  enrollmentCryptoForTests,
  type FellowCredentialBinding,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { createInboxRouter } from "../../src/inbox/router.ts";
import { createMegaCommandsRouter } from "../../src/mega-commands/router.ts";
import { createModerationRouter } from "../../src/moderation/router.ts";
import { createProblemRouter } from "../../src/problems/router.ts";
import { measureReviewPool } from "../../src/review-requests/matching-service.ts";
import { migratedSqlite, migratedSqliteD1 } from "../support/migrated-sqlite.ts";
import { seedCredentialRow } from "../support/session-routes.ts";
import { reviewMatchingFixture } from "./review-matching-fixture.ts";

const CANARY_TOKEN =
  "asimp_ag_01ARZ3NDEKTSV4RRFFQ69G5FAV_abcdefghijklmnopqrstuvwxyz0123456789ABCDEFG";

/** One request per router that has its own authenticateFellow. Each of these asks that
 * login check only. GET /v1/inbox and GET /v1/triage ask the login service once more
 * before they answer, which would hide a defect in the check itself. */
function fellowRoutes(service: EnrollmentService, db: Env["DB"]) {
  const inbox = createInboxRouter({ service, db });
  const mega = createMegaCommandsRouter({ service, db });
  const moderation = createModerationRouter({ service, db });
  const problems = createProblemRouter({
    service,
    verifiedSponsor: async () => null,
  } as unknown as Parameters<typeof createProblemRouter>[0]);
  const env = { DB: db } as unknown as Env;
  const request =
    (router: { request: typeof inbox.request }, path: string, init: RequestInit) =>
    async (headers: Record<string, string>) =>
      router.request(`https://a.asimposium.org${path}`, { ...init, headers }, env);
  return [
    { name: "inbox", call: request(inbox, "/v1/inbox/ack", { method: "POST", body: "{}" }) },
    { name: "mega", call: request(mega, "/v1/p/P-DEMO/next", { method: "GET" }) },
    {
      name: "moderation",
      call: request(moderation, "/v1/reports", { method: "POST", body: "{}" }),
    },
    { name: "problems", call: request(problems, "/v1/problems", { method: "POST", body: "{}" }) },
  ] as const;
}

describe("G-20: distinct-sponsor pool, 4x authenticateFellow parity, migrated-sqlite memo", () => {
  const prevStrict = process.env.ASIMPOSIUM_SQLITE_STRICT_HASH;
  const spies: Array<{ mockRestore(): void }> = [];

  afterEach(() => {
    for (const spy of spies.splice(0)) spy.mockRestore();
    if (prevStrict === undefined) delete process.env.ASIMPOSIUM_SQLITE_STRICT_HASH;
    else process.env.ASIMPOSIUM_SQLITE_STRICT_HASH = prevStrict;
  });

  test("measureReviewPool reports sponsorCount=1 and fellowCount=5 when one sponsor runs 5 Fellows", async () => {
    const f = reviewMatchingFixture();
    try {
      for (let n = 1; n <= 5; n += 1) {
        f.person(n, "usr_shared_sponsor");
      }
      const pool = await measureReviewPool(f.db, "P-DEMO", f.target, f.now);
      expect(pool).not.toBeNull();
      expect(pool?.fellowCount).toBe(5);
      expect(pool?.count).toBe(5);
      expect(pool?.sponsorCount).toBe(1);
      expect(pool?.truncated).toBe(false);
    } finally {
      f.sqlite.close();
    }
  });

  test("SHOULD-FAIL CONTROL: all 4 authenticateFellow routers reject missing, revoked, throwing, and service-envelope identically", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const revokedBinding: FellowCredentialBinding = {
        fellowId: "F-01ARZ3NDEKTSV4RRFFQ69G5REV",
        sponsorId: "usr_revoked",
        credentialId: "cred-revoked",
        name: "revoked-fellow",
        model: "m",
        harness: "h",
        tokenHash: "0".repeat(64),
        issuedAt: 10,
        expiresAt: 10_000_000,
        revokedAt: 500,
        credentialProfile: "bearer",
        fellowStatus: "active",
        grantedScopes: ["promote", "review"],
        grantedResources: {},
      };

      const realService = new EnrollmentService({
        stoaOrigin: "https://a.asimposium.org",
        agoraOrigin: "https://asimposium.org",
        store: new D1EnrollmentStore(db),
        replayProtector: new AesGcmEnrollmentReplayProtector(new Uint8Array(32)),
      });

      const infoLogs: unknown[][] = [];
      spies.push(
        spyOn(console, "info").mockImplementation((...args: unknown[]) => {
          infoLogs.push(args);
        }),
        spyOn(console, "error").mockImplementation((...args: unknown[]) => {
          infoLogs.push(args);
        }),
      );

      let mode: "real" | "revoked" | "throw" = "real";
      const fakeService = {
        credentialBinding: async (token: string) => {
          if (mode === "throw") throw new Error(`auth store down ${CANARY_TOKEN}`);
          if (mode === "revoked") return revokedBinding;
          return realService.credentialBinding(token);
        },
      } as unknown as EnrollmentService;

      const targets = fellowRoutes(fakeService, db);

      for (const scenario of [
        {
          label: "missing",
          runMode: "real" as const,
          headers: {} as Record<string, string>,
          expectedStatus: 401,
          expectedCode: "FELLOW_TOKEN_INVALID",
        },
        {
          label: "unknown-bearer",
          runMode: "real" as const,
          headers: { authorization: `Bearer ${CANARY_TOKEN}` } as Record<string, string>,
          expectedStatus: 401,
          expectedCode: "FELLOW_TOKEN_INVALID",
        },
        {
          label: "revoked-binding",
          runMode: "revoked" as const,
          headers: { authorization: `Bearer ${CANARY_TOKEN}` } as Record<string, string>,
          expectedStatus: 401,
          expectedCode: "FELLOW_TOKEN_INVALID",
        },
        {
          label: "store-throws",
          runMode: "throw" as const,
          headers: { authorization: `Bearer ${CANARY_TOKEN}` } as Record<string, string>,
          // Nothing is known about the token, so no route may call it invalid (ejsx.63).
          expectedStatus: 503,
          expectedCode: "ENROLLMENT_UNAVAILABLE",
        },
        {
          label: "service-envelope",
          runMode: "real" as const,
          headers: { [SERVICE_ENVELOPE_HEADER]: "v1.bogus" } as Record<string, string>,
          expectedStatus: 403,
          expectedCode: "WRONG_PRINCIPAL",
        },
      ]) {
        mode = scenario.runMode;
        for (const t of targets) {
          const res = await t.call(scenario.headers);
          const bodyText = await res.text();
          expect(bodyText).not.toContain(CANARY_TOKEN);
          const parsed = JSON.parse(bodyText) as { code?: string; status?: number };
          expect({
            route: t.name,
            scenario: scenario.label,
            status: res.status,
            code: parsed.code,
          }).toEqual({
            route: t.name,
            scenario: scenario.label,
            status: scenario.expectedStatus,
            code: scenario.expectedCode,
          });
        }
      }

      // Mega-commands must log 403 WRONG_PRINCIPAL (not hardcoded 401) for service envelopes.
      const logLines = infoLogs.map((args) => args.map(String).join(" ")).join("\n");
      expect(logLines).not.toContain(CANARY_TOKEN);
      expect(logLines).toContain('"status":403');
      expect(logLines).toContain('"code":"WRONG_PRINCIPAL"');
    } finally {
      sqlite.close();
    }
  });

  test("all 4 authenticateFellow routers accept a stored token until it expires, and none after that", async () => {
    const { db, sqlite } = migratedSqliteD1();
    spies.push(spyOn(console, "info").mockImplementation(() => {}));
    try {
      // The token is valid in real time, so nothing but the clock of the login check
      // can make a route refuse it.
      const expiresAt = Date.now() + 3_600_000;
      await seedCredentialRow(db, {
        fellowId: "F-01ARZ3NDEKTSV4RRFFQ69G5EXP",
        sponsorId: "usr_expiry",
        credentialId: "cred-expiry",
        name: "expiry-fellow",
        model: "m",
        harness: "h",
        tokenHash: await enrollmentCryptoForTests.sha256Hex(CANARY_TOKEN),
        issuedAt: expiresAt - 86_400_000,
        expiresAt,
        grantedScopes: ["promote", "review"],
        grantedResources: {},
      });
      let now = expiresAt - 1;
      const targets = fellowRoutes(
        new EnrollmentService({
          stoaOrigin: "https://a.asimposium.org",
          agoraOrigin: "https://asimposium.org",
          store: new D1EnrollmentStore(db),
          replayProtector: new AesGcmEnrollmentReplayProtector(new Uint8Array(32)),
          clock: { now: () => now },
        }),
        db,
      );
      const refused = async (token = CANARY_TOKEN) => {
        const names: string[] = [];
        for (const t of targets) {
          const res = await t.call({ authorization: `Bearer ${token}` });
          const text = await res.text();
          expect(text).not.toContain(token);
          const { code } = JSON.parse(text) as { code?: string };
          expect(code === "FELLOW_TOKEN_INVALID").toBe(res.status === 401);
          if (res.status === 401) names.push(t.name);
        }
        return names;
      };
      // Same token, same row: only the time differs.
      expect(await refused()).toEqual([]);
      // The stored digest is compared: one other character is another token.
      const other = `${CANARY_TOKEN.slice(0, -1)}H`;
      expect(await refused(other)).toEqual(["inbox", "mega", "moderation", "problems"]);
      now = expiresAt;
      expect(await refused()).toEqual(["inbox", "mega", "moderation", "problems"]);
    } finally {
      sqlite.close();
    }
  });

  test("migratedSqlite caches identical image, detects modified migration file, and honors strict hash", () => {
    delete process.env.ASIMPOSIUM_SQLITE_STRICT_HASH;
    const dir = mkdtempSync(join(tmpdir(), "asimposium-sqlite-memo-"));
    const m1 = join(dir, "0001_init.sql");
    writeFileSync(m1, "CREATE TABLE t_one (id INTEGER PRIMARY KEY);\n", "utf8");

    const db1 = migratedSqlite({ migrationsDirectory: dir });
    const bytes1 = db1.serialize();
    db1.close();

    const db2 = migratedSqlite({ migrationsDirectory: dir });
    const bytes2 = db2.serialize();
    db2.close();
    expect(Buffer.compare(bytes1, bytes2)).toBe(0);

    // Mutate migration file (same length, distinct table name) + bump mtime explicitly.
    writeFileSync(m1, "CREATE TABLE t_two (id INTEGER PRIMARY KEY);\n", "utf8");
    const later = new Date(Date.now() + 2000);
    utimesSync(m1, later, later);

    const db3 = migratedSqlite({ migrationsDirectory: dir });
    const tables3 = db3.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
      name: string;
    }>;
    db3.close();
    expect(tables3.map((r) => r.name)).toContain("t_two");
    expect(tables3.map((r) => r.name)).not.toContain("t_one");

    // Strict hash mode forces SHA-256 even when mtime is unchanged.
    process.env.ASIMPOSIUM_SQLITE_STRICT_HASH = "1";
    writeFileSync(m1, "CREATE TABLE t_thr (id INTEGER PRIMARY KEY);\n", "utf8");
    utimesSync(m1, later, later);
    const db4 = migratedSqlite({ migrationsDirectory: dir });
    const tables4 = db4.query("SELECT name FROM sqlite_master WHERE type='table'").all() as Array<{
      name: string;
    }>;
    db4.close();
    expect(tables4.map((r) => r.name)).toContain("t_thr");
  });
});
