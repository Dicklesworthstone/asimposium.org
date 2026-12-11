import { describe, expect, mock, test } from "bun:test";
import {
  canonicalReadinessReceipt,
  PRODUCTION_STOA_ORIGIN,
  READINESS_SCHEMA_ID,
  ReadinessStatusSchema,
  STAGING_STOA_ORIGIN,
} from "@asimposium/contracts";
import { readinessFixture } from "../../../../packages/contracts/test/fixtures/readiness.ts";

import type { PlaneStatusFetch } from "../../lib/plane-status.ts";
import { sha256Hex } from "../../lib/service-envelope.ts";

mock.module("server-only", () => ({}));

const {
  ARTIFACT_CANARY_BODY,
  ARTIFACT_CANARY_MAX_BYTES,
  ARTIFACT_CANARY_SHA256,
  PLANE_STATUS_CACHE_TTL_MS,
  PLANE_STATUS_PUBLIC_MAX_AGE_SECONDS,
  artifactOriginForStoaOrigin,
  consolePlaneStatusRows,
  createPlaneStatusCache,
  planeStatusFreshnessCopy,
  planeStatusAtTime,
  planeStatusCacheControl,
  probeArtifactCanary,
  resolvePlaneStatus,
} = await import("../../lib/plane-status.ts");

const PRODUCTION_ARTIFACTS = "https://artifacts.asimposium.org";
const STAGING_ARTIFACTS = "https://artifacts-staging.asimposium.org";

function healthyStoaFetch(calls: string[]): PlaneStatusFetch {
  return async (input, init) => {
    const url = String(input);
    calls.push(url);
    expect(init).toMatchObject({
      cache: "no-store",
      credentials: "omit",
      redirect: "error",
    });
    if (url.endsWith("/internal/health") || url.endsWith("/capabilities")) {
      return new Response("{}", { status: 200 });
    }
    if (url.endsWith("/problems.json")) {
      return Response.json({ problems: [], omitted: [] });
    }
    throw new Error(`unexpected status probe ${url}`);
  };
}

function chunkedBody(...chunks: readonly Uint8Array[]): ReadableStream<Uint8Array> {
  return new ReadableStream({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(chunk);
      controller.close();
    },
  });
}

const readinessNow = Date.parse("2026-11-07T00:00:00.000Z");

async function readyCapabilities(receipt: unknown = readinessFixture(readinessNow)) {
  return {
    origin: STAGING_STOA_ORIGIN,
    readiness: {
      schema: "https://a.asimposium.org/schemas/readiness.v1.json",
      status: "ready",
      receipt_sha256: await sha256Hex(new TextEncoder().encode(`${JSON.stringify(receipt)}\n`)),
      receipt,
    },
  };
}

function readinessFetch(capabilities: unknown): PlaneStatusFetch {
  const healthy = healthyStoaFetch([]);
  return (input, init) =>
    input.endsWith("/capabilities")
      ? Promise.resolve(Response.json(capabilities))
      : healthy(input, init);
}

const readinessEnvironment = {
  STOA_ORIGIN: STAGING_STOA_ORIGIN,
  ASIMPOSIUM_SOURCE_REVISION: "a".repeat(40),
};

describe("evidence-bound research readiness", () => {
  test("accepts only the complete same-revision proof set and preserves canonical receipt bytes", async () => {
    const receipt = readinessFixture(readinessNow);
    const capabilities = await readyCapabilities(receipt);
    const status = await resolvePlaneStatus({
      environment: { ...readinessEnvironment, VERCEL_GIT_COMMIT_SHA: receipt.revision },
      fetchImpl: readinessFetch(capabilities),
      now: () => readinessNow,
    });
    expect(status.ledger).toMatchObject({ research_writes: "ready", product_readiness: "ready" });
    expect(status.ledger.readiness).toEqual(ReadinessStatusSchema.parse(capabilities.readiness));
    if (status.ledger.readiness.status !== "ready") throw new Error("expected fixture evidence");
    expect(canonicalReadinessReceipt(status.ledger.readiness.receipt)).toBe(
      canonicalReadinessReceipt(receipt),
    );
  });

  test("missing or mismatched application/build revision stays unavailable despite complete evidence", async () => {
    const capabilities = await readyCapabilities();
    for (const [environment, reason] of [
      [{ STOA_ORIGIN: STAGING_STOA_ORIGIN }, "revision_unavailable"],
      [
        { ...readinessEnvironment, ASIMPOSIUM_SOURCE_REVISION: "b".repeat(40) },
        "revision_mismatch",
      ],
      [
        { ...readinessEnvironment, ASIMPOSIUM_SOURCE_REVISION: `${"a".repeat(40)}\n` },
        "revision_unavailable",
      ],
      [
        { ...readinessEnvironment, VERCEL_GIT_COMMIT_SHA: "b".repeat(40) },
        "build_revision_mismatch",
      ],
    ] as const) {
      const status = await resolvePlaneStatus({
        environment,
        fetchImpl: readinessFetch(capabilities),
        now: () => readinessNow,
      });
      expect(status.ledger).toMatchObject({
        research_writes: "not_ready",
        product_readiness: "not_ready",
      });
      expect(status.ledger.readiness).toMatchObject({ status: "unavailable", reason });
    }
  });

  test("an empty build revision from a git-less CLI deployment is not a mismatch", async () => {
    // Production 2026-12-11: `vercel deploy` from a git archive export defines
    // VERCEL_GIT_COMMIT_SHA as "", and Agora reported build_revision_mismatch
    // although Agora and Stoa ran the same revision.
    const receipt = readinessFixture(readinessNow);
    const status = await resolvePlaneStatus({
      environment: {
        ...readinessEnvironment,
        ASIMPOSIUM_SOURCE_REVISION: receipt.revision,
        VERCEL_GIT_COMMIT_SHA: "",
      },
      fetchImpl: readinessFetch(await readyCapabilities(receipt)),
      now: () => readinessNow,
    });
    expect(status.ledger).toMatchObject({ research_writes: "ready", product_readiness: "ready" });
  });

  test("PLANTED: stale, future, mixed, partial, duplicate, canary-only, and endpoint-only evidence fails closed", async () => {
    const receipt = readinessFixture(readinessNow);
    const mixed = structuredClone(receipt);
    mixed.proofs[4].revision = "b".repeat(40);
    const cases = [
      [readinessFixture(readinessNow - 60_000), "expired_evidence"],
      [readinessFixture(readinessNow + 2_000), "future_evidence"],
      [mixed, "mixed_evidence"],
      [{ ...receipt, environment: "production" }, "environment_mismatch"],
      [{ ...receipt, origin: PRODUCTION_STOA_ORIGIN }, "origin_mismatch"],
      [{ ...receipt, proofs: [] }, "invalid_evidence"],
      [{ ...receipt, proofs: [receipt.proofs[0]] }, "invalid_evidence"],
      [
        { ...receipt, proofs: [...receipt.proofs.slice(0, 7), receipt.proofs[0]] },
        "invalid_evidence",
      ],
      [
        { ...receipt, proofs: [{ capability: "canary", proof_id: "verified" }] },
        "invalid_evidence",
      ],
      [
        { ...receipt, proofs: [{ capability: "endpoint", proof_id: "reachable" }] },
        "invalid_evidence",
      ],
      [{ ...receipt, private_body: "must-not-be-disclosed" }, "invalid_evidence"],
    ] as const;
    for (const [evidence, reason] of cases) {
      const status = await resolvePlaneStatus({
        environment: readinessEnvironment,
        fetchImpl: readinessFetch(await readyCapabilities(evidence)),
        now: () => readinessNow,
      });
      expect(status.stoa.capabilities_reachability).toBe("reachable");
      expect(status.ledger).toMatchObject({
        research_writes: "not_ready",
        product_readiness: "not_ready",
      });
      expect(status.ledger.readiness).toMatchObject({ status: "unavailable", reason });
      expect(JSON.stringify(status)).not.toContain("must-not-be-disclosed");
    }
    const corrupt = await readyCapabilities();
    corrupt.readiness.receipt_sha256 = "f".repeat(64);
    const status = await resolvePlaneStatus({
      environment: readinessEnvironment,
      fetchImpl: readinessFetch(corrupt),
      now: () => readinessNow,
    });
    expect(status.ledger.readiness).toMatchObject({
      status: "unavailable",
      reason: "receipt_digest_mismatch",
    });
  });

  test("malformed and oversized capabilities remain reachable but cannot supply readiness", async () => {
    for (const body of ["{}", "not JSON", "x".repeat(128 * 1024 + 1)]) {
      const healthy = healthyStoaFetch([]);
      const status = await resolvePlaneStatus({
        environment: readinessEnvironment,
        fetchImpl: (input, init) =>
          input.endsWith("/capabilities")
            ? Promise.resolve(new Response(body))
            : healthy(input, init),
        now: () => readinessNow,
      });
      expect(status.stoa.capabilities_reachability).toBe("reachable");
      expect(status.ledger.research_writes).toBe("not_ready");
    }
  });

  test("snapshot, console, and public caches cannot extend readiness beyond evidence expiry", async () => {
    const receipt = readinessFixture(readinessNow);
    receipt.expires_at = new Date(readinessNow + 5_000).toISOString();
    for (const proof of receipt.proofs) proof.expires_at = receipt.expires_at;
    const capabilities = await readyCapabilities(receipt);
    let wallNow = readinessNow;
    let monotonicNow = 0;
    let refreshes = 0;
    const cache = createPlaneStatusCache({
      now: () => monotonicNow,
      wallNow: () => wallNow,
      refresh: () => {
        refreshes += 1;
        return resolvePlaneStatus({
          environment: readinessEnvironment,
          fetchImpl: readinessFetch(capabilities),
          now: () => wallNow,
        });
      },
    });
    const first = await cache.get();
    expect(first.ledger.product_readiness).toBe("ready");
    expect(planeStatusCacheControl(first, wallNow)).toBe(
      "public, max-age=0, s-maxage=5, must-revalidate",
    );
    wallNow += 4_500;
    monotonicNow += 4_500;
    expect((await cache.get()).ledger.product_readiness).toBe("ready");
    expect(refreshes).toBe(1);
    expect(planeStatusCacheControl(first, wallNow)).toBe(
      "public, max-age=0, s-maxage=0, must-revalidate",
    );
    wallNow += 500;
    monotonicNow += 500;
    expect((await cache.get()).ledger.readiness).toMatchObject({
      status: "unavailable",
      reason: "expired_evidence",
    });
    expect(refreshes).toBe(2);
    expect(planeStatusAtTime(first, wallNow).ledger.product_readiness).toBe("not_ready");
    expect(
      consolePlaneStatusRows(planeStatusAtTime(first, wallNow)).find(
        (row) => row.key === "ledger-product-readiness",
      ),
    ).toMatchObject({
      healthy: false,
      value: "Unavailable: the qualification evidence has expired.",
    });
  });
});

describe("environment-bound plane status", () => {
  test("selects only the artifact origin paired with production, staging, or local Stoa", () => {
    expect(artifactOriginForStoaOrigin(PRODUCTION_STOA_ORIGIN)).toBe(PRODUCTION_ARTIFACTS);
    expect(artifactOriginForStoaOrigin(STAGING_STOA_ORIGIN)).toBe(STAGING_ARTIFACTS);
    // Local public delivery intentionally has no custom domain.
    expect(artifactOriginForStoaOrigin("http://127.0.0.1:8787")).toBeUndefined();
    expect(artifactOriginForStoaOrigin("https://artifacts.attacker.invalid")).toBeUndefined();
  });

  test("PLANTED: prototype-key Stoa origins select no artifact target and fetch nothing", async () => {
    for (const stoaOrigin of ["__proto__", "constructor", "toString"]) {
      const calls: string[] = [];
      const artifactOrigin = artifactOriginForStoaOrigin(stoaOrigin);
      expect(artifactOrigin).toBeUndefined();
      await expect(
        probeArtifactCanary({
          artifactOrigin,
          provisioning: "configured",
          fetchImpl: async (input) => {
            calls.push(String(input));
            return new Response(null, { status: 200 });
          },
        }),
      ).resolves.toBe("not_configured");
      expect(calls).toEqual([]);
    }
  });

  test("PLANTED: a foreign STOA_ORIGIN sends no Stoa, ledger, or artifact request", async () => {
    const calls: string[] = [];
    const status = await resolvePlaneStatus({
      environment: {
        STOA_ORIGIN: "https://a.asimposium.org.attacker.invalid",
        ARTIFACT_CANARY_VERSION: "v1",
      },
      fetchImpl: async (input) => {
        calls.push(String(input));
        return new Response(null, { status: 500 });
      },
    });

    expect(calls).toEqual([]);
    expect(status.stoa.origin_configuration).toBe("invalid");
    expect(status.stoa.internal_health_reachability).toBe("not_probed");
    expect(status.ledger.public_index).toBe("not_probed");
    expect(status.artifacts.origin_mapping).toBe("not_configured");
    expect(status.artifacts.canary).toBe("not_configured");
  });

  test("verifies only the fixed public canary bytes and bounds every body", async () => {
    expect(await sha256Hex(new TextEncoder().encode(ARTIFACT_CANARY_BODY))).toBe(
      ARTIFACT_CANARY_SHA256,
    );

    let calls = 0;
    const notProvisioned = await probeArtifactCanary({
      artifactOrigin: PRODUCTION_ARTIFACTS,
      provisioning: "missing",
      fetchImpl: async () => {
        calls += 1;
        return new Response(null, { status: 200 });
      },
    });
    expect(notProvisioned).toBe("not_provisioned");
    expect(calls).toBe(0);

    const wrongOrigin = await probeArtifactCanary({
      artifactOrigin: "https://artifacts.attacker.invalid",
      provisioning: "configured",
      fetchImpl: async () => {
        calls += 1;
        return new Response(null, { status: 200 });
      },
    });
    expect(wrongOrigin).toBe("not_configured");
    expect(calls).toBe(0);

    const exactCanary = async (response: Response) => {
      const destinations: string[] = [];
      const status = await probeArtifactCanary({
        artifactOrigin: PRODUCTION_ARTIFACTS,
        provisioning: "configured",
        fetchImpl: async (input, init) => {
          destinations.push(String(input));
          expect(init).toMatchObject({
            cache: "no-store",
            credentials: "omit",
            redirect: "error",
          });
          return response;
        },
      });
      expect(destinations).toEqual([`${PRODUCTION_ARTIFACTS}/sha256/${ARTIFACT_CANARY_SHA256}`]);
      return status;
    };

    expect(await exactCanary(new Response(ARTIFACT_CANARY_BODY, { status: 200 }))).toBe("verified");
    expect(await exactCanary(new Response("not the canary", { status: 200 }))).toBe("wrong_bytes");
    expect(await exactCanary(new Response("missing", { status: 404 }))).toBe("wrong_status");
    expect(
      await exactCanary(
        new Response(null, {
          headers: { "content-length": String(ARTIFACT_CANARY_MAX_BYTES + 1) },
        }),
      ),
    ).toBe("oversize");
    expect(
      await exactCanary(
        new Response(chunkedBody(new Uint8Array(ARTIFACT_CANARY_MAX_BYTES), new Uint8Array([1]))),
      ),
    ).toBe("oversize");
  });

  test("PLANTED: invalid and declared or chunked oversize public ledger indexes are refused", async () => {
    const malformedUtf8 = new Uint8Array([
      ...new TextEncoder().encode('{"problems":[{"id":"P-'),
      0xc3,
      0x28,
      ...new TextEncoder().encode(
        '","public_seq":1,"created_at":"now","updated_at":"now"}],"omitted":[]}',
      ),
    ]);
    expect(JSON.parse(new TextDecoder().decode(malformedUtf8))).toMatchObject({
      problems: [{ id: "P-�(" }],
    });
    const cases: readonly [string, Response, string][] = [
      ["invalid", Response.json({ problems: "not-an-array", omitted: [] }), "invalid_response"],
      ["malformed UTF-8", new Response(malformedUtf8), "invalid_response"],
      [
        "declared oversize",
        new Response(null, {
          headers: { "content-length": String(128 * 1024 + 1) },
        }),
        "oversize",
      ],
      [
        "chunked oversize",
        new Response(chunkedBody(new Uint8Array(128 * 1024), new Uint8Array([1]))),
        "oversize",
      ],
    ];

    for (const [, ledgerResponse, expected] of cases) {
      const status = await resolvePlaneStatus({
        environment: { STOA_ORIGIN: PRODUCTION_STOA_ORIGIN },
        fetchImpl: async (input) => {
          if (String(input).endsWith("/problems.json")) return ledgerResponse;
          return new Response(null, { status: 200 });
        },
      });
      expect(status.ledger).toMatchObject({ public_index: expected, public_index_entries: null });
    }
  });

  test(
    "PLANTED: each bounded status probe receives an abort signal and settles as unreachable",
    async () => {
      let aborted = 0;
      const status = await resolvePlaneStatus({
        environment: { STOA_ORIGIN: PRODUCTION_STOA_ORIGIN, ARTIFACT_CANARY_VERSION: "v1" },
        fetchImpl: async (_input, init) =>
          new Promise<Response>((_resolve, reject) => {
            const signal = init.signal;
            if (signal === null || signal === undefined)
              throw new Error("missing status abort signal");
            signal.addEventListener(
              "abort",
              () => {
                aborted += 1;
                reject(signal.reason);
              },
              { once: true },
            );
          }),
      });

      expect(aborted).toBe(4);
      expect(status.stoa).toMatchObject({
        internal_health_reachability: "unreachable",
        capabilities_reachability: "unreachable",
      });
      expect(status.ledger.public_index).toBe("unreachable");
      expect(status.artifacts.canary).toBe("unreachable");
    },
    PLANE_STATUS_CACHE_TTL_MS,
  );

  test("PLANTED: cache construction refuses every non-finite or non-positive TTL", () => {
    for (const ttlMs of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) {
      expect(() =>
        createPlaneStatusCache({
          ttlMs,
          refresh: async () => resolvePlaneStatus({ environment: {} }),
        }),
      ).toThrow(RangeError);
    }
  });

  test("shares one short-lived refresh, expires it once, and never permanently poisons retry", async () => {
    let now = 100;
    let refreshes = 0;
    const calls: string[] = [];
    const cache = createPlaneStatusCache({
      now: () => now,
      refresh: async () => {
        refreshes += 1;
        return resolvePlaneStatus({
          environment: { STOA_ORIGIN: PRODUCTION_STOA_ORIGIN },
          fetchImpl: healthyStoaFetch(calls),
        });
      },
    });

    await Promise.all([cache.get(), cache.get(), cache.get()]);
    expect(refreshes).toBe(1);
    expect(calls).toHaveLength(3);

    await cache.get();
    expect(refreshes).toBe(1);
    expect(calls).toHaveLength(3);

    // The injected clock moves backward like a wall clock adjustment. The
    // cache's monotonic wrapper must not turn it into a false expiry.
    now = 50;
    await cache.get();
    expect(refreshes).toBe(1);
    expect(calls).toHaveLength(3);

    now = 100 + PLANE_STATUS_CACHE_TTL_MS;
    await Promise.all([cache.get(), cache.get()]);
    expect(refreshes).toBe(2);
    expect(calls).toHaveLength(6);

    let failedRefreshes = 0;
    const retryingCache = createPlaneStatusCache({
      refresh: async () => {
        failedRefreshes += 1;
        if (failedRefreshes === 1) throw new Error("bounded refresh failure");
        return resolvePlaneStatus({ environment: {} });
      },
    });
    await expect(retryingCache.get()).rejects.toThrow("bounded refresh failure");
    await expect(retryingCache.get()).resolves.toMatchObject({ plane: "agora" });
    expect(failedRefreshes).toBe(2);

    let failingNow = 0;
    let transportAvailable = false;
    let transportCalls = 0;
    const recoveringCache = createPlaneStatusCache({
      now: () => failingNow,
      refresh: () =>
        resolvePlaneStatus({
          environment: { STOA_ORIGIN: PRODUCTION_STOA_ORIGIN },
          fetchImpl: async () => {
            transportCalls += 1;
            if (!transportAvailable) throw new Error("bounded transport failure");
            return new Response(null, { status: 200 });
          },
        }),
    });
    expect((await recoveringCache.get()).stoa.internal_health_reachability).toBe("unreachable");
    expect(transportCalls).toBe(3);
    await recoveringCache.get();
    expect(transportCalls).toBe(3);
    failingNow += PLANE_STATUS_CACHE_TTL_MS;
    transportAvailable = true;
    expect((await recoveringCache.get()).stoa.internal_health_reachability).toBe("reachable");
    expect(transportCalls).toBe(6);
  });

  test("PLANTED: configured status inputs never enter the public machine status or copy", async () => {
    const environment = {
      STOA_ORIGIN: STAGING_STOA_ORIGIN,
      SERVICE_ENVELOPE_PRIVATE_KEY_HEX: "a".repeat(64),
      SERVICE_ENVELOPE_KID: "status-disclosure-kid",
      ENROLLMENT_RECOVERY_HMAC_KEY_HEX: "b".repeat(64),
      SPONSOR_ID_HMAC_KEY_HEX: "c".repeat(64),
      ARTIFACT_CANARY_VERSION: "v1",
    } as const;
    const status = await resolvePlaneStatus({
      environment,
      fetchImpl: async () => new Response(null, { status: 503 }),
    });
    expect(status.ledger.readiness.schema).toBe(READINESS_SCHEMA_ID);
    // The allowlisted public schema identifier contains "v1", also the canary
    // marker. Exclude that exact constant; every other public byte is inspected.
    const publicText = JSON.stringify({ status, rows: consolePlaneStatusRows(status) }).replaceAll(
      READINESS_SCHEMA_ID,
      "[public readiness schema]",
    );

    for (const value of Object.values(environment)) {
      expect(publicText).not.toContain(value);
    }
    expect(status.freshness).toEqual({
      console_snapshot_max_age_seconds: 15,
      public_response_max_age_seconds: PLANE_STATUS_PUBLIC_MAX_AGE_SECONDS,
    });
    expect(planeStatusFreshnessCopy()).toBe(
      "Checked recently: this snapshot is cached for up to 15 seconds.",
    );
  });

  test("a reachable Stoa is not conflated with missing Agora wiring or a live ledger", async () => {
    const calls: string[] = [];
    const status = await resolvePlaneStatus({
      environment: { STOA_ORIGIN: PRODUCTION_STOA_ORIGIN },
      fetchImpl: healthyStoaFetch(calls),
    });

    expect(calls).toEqual([
      `${PRODUCTION_STOA_ORIGIN}/internal/health`,
      `${PRODUCTION_STOA_ORIGIN}/capabilities`,
      `${PRODUCTION_STOA_ORIGIN}/problems.json`,
    ]);
    expect(status.stoa).toMatchObject({
      origin_configuration: "configured",
      internal_health_reachability: "reachable",
      capabilities_reachability: "reachable",
      sponsor_dispatch_configuration: "missing",
      enrollment_recovery_hmac_configuration: "missing",
      sponsor_id_hmac_configuration: "missing",
      sponsor_enrollment_write_configuration: "not_configured",
    });
    expect(status.ledger).toMatchObject({
      public_index: "reachable_empty",
      public_index_entries: 0,
      research_writes: "not_ready",
      product_readiness: "not_ready",
    });

    const rows = consolePlaneStatusRows(status);
    expect(rows.find((row) => row.key === "stoa-reachability")?.value).toBe(
      "Internal-health endpoint reachability is reachable; capabilities endpoint reachability is reachable.",
    );
    expect(rows.find((row) => row.key === "agora-stoa-wiring")?.value).toBe(
      "ENROLLMENT_RECOVERY_HMAC_KEY_HEX is missing; recoverable sponsor writes are unavailable.",
    );
    expect(rows.find((row) => row.key === "public-ledger-index")?.value).toBe(
      "Reachable but empty: this proves only the public index contract.",
    );
    expect(rows.find((row) => row.key === "ledger-product-readiness")?.healthy).toBe(false);
  });

  test("PLANTED: configured enrollment plumbing cannot promote an empty public index into research-write readiness", async () => {
    const calls: string[] = [];
    const status = await resolvePlaneStatus({
      environment: {
        STOA_ORIGIN: STAGING_STOA_ORIGIN,
        SERVICE_ENVELOPE_PRIVATE_KEY_HEX: "1".repeat(64),
        SERVICE_ENVELOPE_KID: "status-test",
        ENROLLMENT_RECOVERY_HMAC_KEY_HEX: "2".repeat(64),
      },
      fetchImpl: healthyStoaFetch(calls),
    });

    expect(status.stoa.sponsor_enrollment_write_configuration).toBe("configured");
    expect(status.ledger.public_index).toBe("reachable_empty");
    expect(status.ledger.research_writes).toBe("not_ready");
    expect(status.ledger.product_readiness).toBe("not_ready");
  });

  test("PLANTED: configured sponsor-write plumbing remains configuration-only when Stoa is unreachable", async () => {
    const status = await resolvePlaneStatus({
      environment: {
        STOA_ORIGIN: STAGING_STOA_ORIGIN,
        SERVICE_ENVELOPE_PRIVATE_KEY_HEX: "1".repeat(64),
        SERVICE_ENVELOPE_KID: "status-test",
        ENROLLMENT_RECOVERY_HMAC_KEY_HEX: "2".repeat(64),
      },
      fetchImpl: async () => {
        throw new Error("transport unavailable");
      },
    });

    expect(status.stoa).toMatchObject({
      internal_health_reachability: "unreachable",
      capabilities_reachability: "unreachable",
      sponsor_enrollment_write_configuration: "configured",
    });
    const rows = consolePlaneStatusRows(status);
    expect(rows.find((row) => row.key === "agora-stoa-wiring")).toMatchObject({
      healthy: false,
      value:
        "Sponsor dispatch is configured and ENROLLMENT_RECOVERY_HMAC_KEY_HEX is configured; sponsor enrollment write configuration is configured.",
    });
  });

  test("copy names a missing configured origin as an Agora wiring gap", async () => {
    const status = await resolvePlaneStatus({ environment: {} });
    const rows = consolePlaneStatusRows(status);

    expect(rows.find((row) => row.key === "stoa-reachability")?.value).toBe(
      "Not probed: this Agora deployment lacks STOA_ORIGIN. This does not say Stoa is down.",
    );
    expect(rows.find((row) => row.key === "agora-stoa-wiring")?.value).toBe(
      "ENROLLMENT_RECOVERY_HMAC_KEY_HEX is missing; recoverable sponsor writes are unavailable.",
    );
    expect(rows.find((row) => row.key === "artifact-canary")?.value).toBe(
      "Not provisioned: no immutable public canary is configured for this environment.",
    );
    expect(rows.find((row) => row.key === "sponsor-id-hmac")).toMatchObject({
      healthy: false,
      value:
        "Missing: SPONSOR_ID_HMAC_KEY_HEX is unset; sponsor identifiers fall back to unsalted SHA-256.",
    });

    const configured = await resolvePlaneStatus({
      environment: { SPONSOR_ID_HMAC_KEY_HEX: "c".repeat(64) },
    });
    expect(
      consolePlaneStatusRows(configured).find((row) => row.key === "sponsor-id-hmac"),
    ).toMatchObject({
      healthy: true,
      value:
        "Configured: new sponsor identifiers use keyed HMAC-SHA256 with Stoa legacy-continuity checks.",
    });

    const reused = await resolvePlaneStatus({
      environment: {
        SPONSOR_ID_HMAC_KEY_HEX: "d".repeat(64),
        AUTH_SECRET: "d".repeat(64),
      },
    });
    expect(reused.stoa.sponsor_id_hmac_configuration).toBe("invalid");
    expect(
      consolePlaneStatusRows(reused).find((row) => row.key === "sponsor-id-hmac"),
    ).toMatchObject({
      healthy: false,
      value:
        "Invalid: SPONSOR_ID_HMAC_KEY_HEX is malformed or reuses another secret; Google sign-in fails closed.",
    });
  });
});
