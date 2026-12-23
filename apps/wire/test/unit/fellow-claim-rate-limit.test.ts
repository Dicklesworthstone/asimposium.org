import { afterEach, describe, expect, test } from "bun:test";
import { OpaqueProblemSchema } from "@asimposium/contracts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import { createEnrollmentRouter } from "../../src/enrollment/router.ts";
import {
  AesGcmEnrollmentReplayProtector,
  DEVICE_START_RATE_LIMIT_ATTEMPTS,
  EnrollmentService,
  FELLOW_CLAIM_RATE_LIMIT_ATTEMPTS,
  FELLOW_CLAIM_RATE_LIMIT_WINDOW_MS,
  InMemoryEnrollmentStore,
} from "../../src/enrollment/service.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";

const openDatabases: ReturnType<typeof migratedSqliteD1>["sqlite"][] = [];
afterEach(() => {
  for (const sqlite of openDatabases.splice(0)) sqlite.close();
});

class FixedClock {
  value = 1_760_000_000_000;
  now(): number {
    return this.value;
  }
}

class FixedRandom {
  #state = 0x1234_5678_9abc_def1n;
  bytes(length: number): Uint8Array {
    const out = new Uint8Array(length);
    for (let i = 0; i < length; i += 1) {
      this.#state =
        (this.#state * 6_364_136_223_846_793_005n + 1_442_695_040_888_963_407n) &
        ((1n << 64n) - 1n);
      out[i] = Number((this.#state >> 56n) & 0xffn);
    }
    return out;
  }
}

let keySeq = 0;

function nextKey(prefix: string): string {
  keySeq += 1;
  return `${prefix}-${keySeq}`;
}

function fixture(persistent: boolean) {
  const clock = new FixedClock();
  const random = new FixedRandom();
  const { db, sqlite } = migratedSqliteD1();
  openDatabases.push(sqlite);
  const service = new EnrollmentService({
    stoaOrigin: "https://a.asimposium.org",
    agoraOrigin: "https://asimposium.org",
    clock,
    random,
    store: persistent ? new D1EnrollmentStore(db) : new InMemoryEnrollmentStore(),
    replayProtector: new AesGcmEnrollmentReplayProtector(
      Uint8Array.from({ length: 32 }, (_v, idx) => (idx * 7 + 3) % 256),
      random,
    ),
  });
  return {
    clock,
    db,
    sqlite,
    service,
    router: createEnrollmentRouter({ service, db }),
  };
}

async function mintMany(service: EnrollmentService, count: number) {
  const minted: Array<{ enrollmentId: string; secret: string }> = [];
  for (let i = 0; i < count; i += 1) {
    // Spread across distinct sponsors so sponsor daily enrollment limit (10/24h)
    // stays completely independent of the per-IP pairing-completion limit under test.
    const sponsorId = `usr_claim_rl_sponsor_${Math.floor(i / 5)}`;
    const result = await service.mint(
      { type: "sponsor", sponsorId },
      { requested_scopes: ["review"] },
      { idempotencyKey: nextKey("mint-claim-rl") },
    );
    minted.push({ enrollmentId: result.enrollmentId, secret: result.secret });
  }
  return minted;
}

async function postClaim(
  router: ReturnType<typeof createEnrollmentRouter>,
  input: {
    enrollmentId: string;
    secret: string;
    name: string;
    ip?: string;
    cfRay?: string;
    idempotencyKey?: string;
  },
) {
  const headers: Record<string, string> = {
    "content-type": "application/json",
    "idempotency-key": input.idempotencyKey ?? nextKey("claim-rl"),
  };
  if (input.ip !== undefined) headers["cf-connecting-ip"] = input.ip;
  if (input.cfRay !== undefined) headers["cf-ray"] = input.cfRay;
  return router.fetch(
    new Request("https://a.asimposium.org/v1/fellows", {
      method: "POST",
      headers,
      body: JSON.stringify({
        enrollment_id: input.enrollmentId,
        secret: input.secret,
        name: input.name,
        model: "example-lab/orchid-1",
        harness: "codex",
      }),
    }),
  );
}

describe("POST /v1/fellows 10/hour/IP pairing-completion rate limit (Fable §14.2 / irg)", () => {
  for (const persistent of [false, true] as const) {
    const label = persistent ? "D1EnrollmentStore (SQLite)" : "InMemoryEnrollmentStore";

    test(`${label}: allows 10 claims/hr/IP, refuses 11th opaque 429 without burning secret, preserves replay & recovers after 1h`, async () => {
      const { clock, sqlite, service, router } = fixture(persistent);
      const minted = await mintMany(service, FELLOW_CLAIM_RATE_LIMIT_ATTEMPTS + 2);
      const sourceIp = "198.51.100.77";
      const otherIp = "203.0.113.88";

      const firstKey = nextKey("claim-replay-anchor");
      const firstEnrollment = minted[0];
      if (!firstEnrollment) throw new Error("missing first enrollment");
      const firstResp = await postClaim(router, {
        enrollmentId: firstEnrollment.enrollmentId,
        secret: firstEnrollment.secret,
        name: "claim-rl-fellow-0",
        ip: sourceIp,
        idempotencyKey: firstKey,
      });
      expect(firstResp.status).toBe(202);
      const firstBody = (await firstResp.json()) as { flow_handle: string };

      for (let i = 1; i < FELLOW_CLAIM_RATE_LIMIT_ATTEMPTS; i += 1) {
        const entry = minted[i];
        if (!entry) throw new Error("missing enrollment");
        const resp = await postClaim(router, {
          enrollmentId: entry.enrollmentId,
          secret: entry.secret,
          name: `claim-rl-fellow-${i}`,
          ip: sourceIp,
        });
        expect(resp.status).toBe(202);
      }

      // 11th distinct claim from the same IP is refused with opaque 429 + Retry-After: 3601
      // and emits an OPS.2a diagnostic without raw IP or secret bytes.
      const eleventh = minted[FELLOW_CLAIM_RATE_LIMIT_ATTEMPTS];
      if (!eleventh) throw new Error("missing 11th enrollment");
      const capturedLogs: string[] = [];
      const originalLog = console.log;
      console.log = (...args: unknown[]) => {
        capturedLogs.push(args.map((a) => String(a)).join(" "));
      };
      let limited: Response;
      try {
        limited = await postClaim(router, {
          enrollmentId: eleventh.enrollmentId,
          secret: eleventh.secret,
          name: "claim-rl-fellow-refused",
          ip: sourceIp,
          cfRay: "89abcdef01234567-EWR",
        });
      } finally {
        console.log = originalLog;
      }

      expect(limited.status).toBe(429);
      expect(limited.headers.get("retry-after")).toBe("3601");
      expect(limited.headers.get("cache-control")).toBe("private, no-store");
      const refusal = await limited.json();
      expect(refusal).toMatchObject({
        type: "https://asimposium.org/errors/FELLOW_CLAIM_RATE_LIMITED",
        status: 429,
        code: "FELLOW_CLAIM_RATE_LIMITED",
      });
      expect(refusal).not.toHaveProperty("rule");
      expect(refusal).not.toHaveProperty("schema");
      expect(refusal).not.toHaveProperty("example");
      expect(OpaqueProblemSchema.safeParse(refusal).success).toBe(true);
      expect(JSON.stringify(refusal)).not.toContain(sourceIp);
      expect(JSON.stringify(refusal)).not.toContain(eleventh.secret);

      const opsLines = capturedLogs.filter((line) => line.includes('"facility":"OPS.2a"'));
      expect(opsLines.length).toBe(1);
      const opsRecord = JSON.parse(opsLines[0] ?? "{}") as Record<string, unknown>;
      expect(opsRecord).toMatchObject({
        facility: "OPS.2a",
        stage: "rate-limit",
        limiter: "fellow-claim-ip",
        window_seconds: 3600,
        limit: 10,
        decision: "refuse",
        status: 429,
        code: "FELLOW_CLAIM_RATE_LIMITED",
        request_id: "89abcdef01234567-EWR",
      });
      expect(typeof opsRecord.key_hash_prefix).toBe("string");
      expect((opsRecord.key_hash_prefix as string).length).toBe(16);
      expect(opsLines[0]).not.toContain(sourceIp);
      expect(opsLines[0]).not.toContain(eleventh.secret);

      // Exact idempotent replay of an already-committed claim still succeeds while bucket is full.
      const replayResp = await postClaim(router, {
        enrollmentId: firstEnrollment.enrollmentId,
        secret: firstEnrollment.secret,
        name: "claim-rl-fellow-0",
        ip: sourceIp,
        idempotencyKey: firstKey,
      });
      expect(replayResp.status).toBe(202);
      expect(await replayResp.json()).toEqual(firstBody);

      // Idempotency key conflict still answers 409 IDEMPOTENCY_CONFLICT while bucket is full.
      const conflictResp = await postClaim(router, {
        enrollmentId: firstEnrollment.enrollmentId,
        secret: firstEnrollment.secret,
        name: "claim-rl-fellow-conflict",
        ip: sourceIp,
        idempotencyKey: firstKey,
      });
      expect(conflictResp.status).toBe(409);
      expect(await conflictResp.json()).toMatchObject({ code: "IDEMPOTENCY_CONFLICT" });

      // A bogus secret against a full bucket still answers 400 PAIRING_INVALID, never leaking bucket state.
      const badSecretResp = await postClaim(router, {
        enrollmentId: eleventh.enrollmentId,
        secret: `v1.${"B".repeat(43)}`,
        name: "claim-rl-wrong-secret",
        ip: sourceIp,
      });
      expect(badSecretResp.status).toBe(400);
      expect(await badSecretResp.json()).toMatchObject({ code: "PAIRING_INVALID" });

      // Crucial: the 429 refusal did NOT consume the 11th enrollment secret; a different IP can claim it!
      const otherIpResp = await postClaim(router, {
        enrollmentId: eleventh.enrollmentId,
        secret: eleventh.secret,
        name: "claim-rl-fellow-other-ip",
        ip: otherIp,
      });
      expect(otherIpResp.status).toBe(202);

      // Window boundary: advance exactly 1 hour (3,600,000 ms) and mint a fresh
      // enrollment (secrets expire at 15 min) so we test the rate-limit boundary itself.
      clock.value += FELLOW_CLAIM_RATE_LIMIT_WINDOW_MS;
      const [twelfth] = await mintMany(service, 1);
      if (!twelfth) throw new Error("missing 12th enrollment");
      const boundaryRefused = await postClaim(router, {
        enrollmentId: twelfth.enrollmentId,
        secret: twelfth.secret,
        name: "claim-rl-fellow-boundary",
        ip: sourceIp,
      });
      expect(boundaryRefused.status).toBe(429);
      expect(await boundaryRefused.json()).toMatchObject({ code: "FELLOW_CLAIM_RATE_LIMITED" });

      // +1 ms past 1 hour: earlier 10 rows expire and the 12th enrollment succeeds!
      clock.value += 1;
      const recovered = await postClaim(router, {
        enrollmentId: twelfth.enrollmentId,
        secret: twelfth.secret,
        name: "claim-rl-fellow-recovered",
        ip: sourceIp,
      });
      expect(recovered.status).toBe(202);

      if (persistent) {
        const rows = sqlite
          .prepare("SELECT client_bucket FROM fellow_claim_attempts")
          .all() as Array<{ client_bucket: string }>;
        expect(rows.length).toBeGreaterThan(0);
        for (const row of rows) {
          expect(row.client_bucket).toMatch(/^[0-9a-f]{64}$/);
          expect(row.client_bucket).not.toContain(sourceIp);
          expect(row.client_bucket).not.toContain(otherIp);
        }
      }
    });
  }

  test("D1EnrollmentStore: canonical IPv6 forms share one bucket, bad secrets do not spend slots, and device-code budget is independent", async () => {
    const { sqlite, service, router } = fixture(true);
    const minted = await mintMany(service, FELLOW_CLAIM_RATE_LIMIT_ATTEMPTS + 1);
    const expanded = "2001:0db8:0000:0000:0000:0000:0000:0042";
    const compressed = "2001:db8::42";

    // Bogus secret claims must never insert into fellow_claim_attempts.
    const first = minted[0];
    if (!first) throw new Error("missing first enrollment");
    for (let i = 0; i < 3; i += 1) {
      const bogus = await postClaim(router, {
        enrollmentId: first.enrollmentId,
        secret: `v1.${"C".repeat(43)}`,
        name: `bogus-attempt-${i}`,
        ip: compressed,
      });
      expect(bogus.status).toBe(400);
    }
    const afterBogus = sqlite.prepare("SELECT COUNT(*) AS n FROM fellow_claim_attempts").get() as {
      n: number;
    };
    expect(afterBogus.n).toBe(0);

    // Exhaust /v1/device-code limit for the same IP: must NOT affect /v1/fellows capacity.
    for (let i = 0; i < DEVICE_START_RATE_LIMIT_ATTEMPTS; i += 1) {
      const devResp = await router.fetch(
        new Request("https://a.asimposium.org/v1/device-code", {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "idempotency-key": nextKey("dev-indep"),
            "cf-connecting-ip": compressed,
          },
          body: JSON.stringify({
            name: `dev-indep-${i}`,
            model: "example-lab/orchid-1",
            harness: "codex",
            requested_scopes: ["review"],
          }),
        }),
      );
      expect(devResp.status).toBe(201);
    }

    // Split 10 /v1/fellows claims across expanded and compressed IPv6 spellings.
    for (let i = 0; i < FELLOW_CLAIM_RATE_LIMIT_ATTEMPTS; i += 1) {
      const entry = minted[i];
      if (!entry) throw new Error("missing enrollment");
      const resp = await postClaim(router, {
        enrollmentId: entry.enrollmentId,
        secret: entry.secret,
        name: `ipv6-claim-${i}`,
        ip: i % 2 === 0 ? expanded : compressed,
      });
      expect(resp.status).toBe(202);
    }

    const eleventh = minted[FELLOW_CLAIM_RATE_LIMIT_ATTEMPTS];
    if (!eleventh) throw new Error("missing 11th enrollment");
    const limited = await postClaim(router, {
      enrollmentId: eleventh.enrollmentId,
      secret: eleventh.secret,
      name: "ipv6-claim-limited",
      ip: compressed,
    });
    expect(limited.status).toBe(429);
    expect(await limited.json()).toMatchObject({ code: "FELLOW_CLAIM_RATE_LIMITED" });
  });

  test("fails closed on malformed cf-connecting-ip, missing IP with cf-ray, or missing rate-limit table", async () => {
    const { sqlite, service, router } = fixture(true);
    const minted = await mintMany(service, 2);
    const first = minted[0];
    if (!first) throw new Error("missing first enrollment");

    const malformedIp = await postClaim(router, {
      enrollmentId: first.enrollmentId,
      secret: first.secret,
      name: "bad-ip-claim",
      ip: "not-a-valid-ip",
    });
    expect(malformedIp.status).toBe(503);
    expect(await malformedIp.json()).toMatchObject({ code: "ENROLLMENT_UNAVAILABLE" });

    const cfRayNoIp = await postClaim(router, {
      enrollmentId: first.enrollmentId,
      secret: first.secret,
      name: "ray-without-ip",
      cfRay: "89abcdef01234567-EWR",
    });
    expect(cfRayNoIp.status).toBe(503);
    expect(await cfRayNoIp.json()).toMatchObject({ code: "ENROLLMENT_UNAVAILABLE" });

    // Dropping the rate-limit table must fail closed without consuming the enrollment secret.
    // Waiting brings no table back, so the answer is not a 503.
    sqlite.run("DROP TABLE fellow_claim_attempts");
    const missingTable = await postClaim(router, {
      enrollmentId: first.enrollmentId,
      secret: first.secret,
      name: "missing-table-claim",
      ip: "198.51.100.99",
    });
    expect(missingTable.status).toBe(500);
    expect(await missingTable.json()).toMatchObject({ code: "INTERNAL_ERROR" });
    const row = sqlite
      .prepare("SELECT secret_consumed_at FROM enrollment_records WHERE enrollment_id = ?")
      .get(first.enrollmentId) as { secret_consumed_at: number | null };
    expect(row.secret_consumed_at).toBeNull();
  });
});
