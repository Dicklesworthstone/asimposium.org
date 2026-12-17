import { afterEach, describe, expect, spyOn, test } from "bun:test";
import { EnrollmentHelloResponseSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import { buildHelloResponse } from "../../src/enrollment/router.ts";
import {
  AesGcmEnrollmentReplayProtector,
  EnrollmentService,
  type FellowCredentialBinding,
} from "../../src/enrollment/service.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";

const databases: ReturnType<typeof migratedSqliteD1>["sqlite"][] = [];
afterEach(() => {
  for (const sqlite of databases.splice(0)) sqlite.close();
});

function makeBinding(eventBudget?: number): FellowCredentialBinding {
  return {
    credentialId: "cred-degraded-test",
    fellowId: "F-01ARZ3NDEKTSV4RRFFQ69G5REV",
    sponsorId: "usr_degraded_test",
    name: "degraded-probe",
    fellowStatus: "active",
    model: "test-model",
    harness: "test-harness",
    grantedScopes: ["promote", "review"],
    grantedResources: eventBudget === undefined ? {} : { eventBudget },
    tokenIssuedAt: Date.now(),
  } as unknown as FellowCredentialBinding;
}

describe("buildHelloResponse degraded[] disclosure (G-07 / h2q0)", () => {
  test("omits degraded when all D1 probes succeed", async () => {
    const { db, sqlite } = migratedSqliteD1();
    databases.push(sqlite);
    const service = new EnrollmentService({
      stoaOrigin: "https://a.asimposium.org",
      agoraOrigin: "https://asimposium.org",
      store: new D1EnrollmentStore(db),
      replayProtector: new AesGcmEnrollmentReplayProtector(new Uint8Array(32)),
    });
    const res = await buildHelloResponse({ binding: makeBinding(10), service, db });
    expect(res.degraded).toBeUndefined();
    expect(EnrollmentHelloResponseSchema.parse(res)).toEqual(res);
  });

  test("SHOULD-FAIL CONTROL: surfaces degraded[] slots, keeps fail-closed capacity, and never logs raw D1 errors", async () => {
    const { db, sqlite } = migratedSqliteD1();
    databases.push(sqlite);
    const service = new EnrollmentService({
      stoaOrigin: "https://a.asimposium.org",
      agoraOrigin: "https://asimposium.org",
      store: new D1EnrollmentStore(db),
      replayProtector: new AesGcmEnrollmentReplayProtector(new Uint8Array(32)),
    });
    const canary = "asimp_ag_SECRET_CANARY_DO_NOT_LOG";
    const failingDb = {
      prepare() {
        throw new Error(`D1_FAILURE ${canary}`);
      },
      batch() {
        throw new Error(`D1_FAILURE ${canary}`);
      },
    } as unknown as D1Database;
    const errSpy = spyOn(console, "error").mockImplementation(() => {});
    try {
      const res = await buildHelloResponse({
        binding: makeBinding(10),
        service,
        db: failingDb,
      });
      expect(EnrollmentHelloResponseSchema.parse(res)).toEqual(res);
      expect(res.degraded).toBeDefined();
      expect(res.degraded).toContain("promotion_budget");
      expect(res.degraded).toContain("problem_creation_budget");
      expect(res.degraded).toContain("workshop_budget");
      expect(res.degraded).toContain("assignments");
      expect(res.degraded).toContain("open_sessions");
      expect(res.degraded).toContain("closed_sessions");
      expect(res.degraded).toContain("protocol_ack");
      expect(res.degraded).toContain("grant_capacity");
      // Fail-closed: grantHasCapacity defaulted false, so session.open is NOT offered.
      expect(res.next_actions.some((a) => a.action === "session.open")).toBe(false);
      // Never-log: neither response body nor console.error contains the raw canary.
      expect(JSON.stringify(res)).not.toContain(canary);
      const logged = JSON.stringify(errSpy.mock.calls);
      expect(logged).toContain("[wire] hello probe degraded");
      expect(logged).not.toContain(canary);
    } finally {
      errSpy.mockRestore();
    }
  });
});
