import { expect, test } from "bun:test";
import { canonicalReadinessReceipt } from "@asimposium/contracts";
import { readinessFixture } from "../../packages/contracts/test/fixtures/readiness.ts";
import { evidenceDigest } from "../../scripts/build-readiness-receipt.ts";
import {
  galleryBrowserLifecycle,
  galleryStoppedAt,
  runGalleryJourney,
} from "../playwright/gallery-runner";
import {
  checkPlanes,
  hostedOptions,
  releaseDigest,
  validateTarget,
} from "../playwright/readiness-journey.ts";

const target = {
  agoraOrigin: "https://staging.asimposium.org",
  workerOrigin: "https://a-staging.asimposium.org",
  problemId: "P-TEST",
  runId: "gallery-test",
};
const options = {
  fixture: false,
  revision: "a".repeat(40),
  expires: "2099-01-01T00:00:00.000Z",
  sponsor: "usr_owner",
  pipelineRun: "deployment-test",
  workerDeployment: "worker-id",
  agoraDeployment: "web-id",
};

test("readiness prerequisites cannot target production, a preview, mixed planes or an unsafe run", () => {
  expect(() => hostedOptions({})).toThrow("READINESS_DEPLOYMENT_INPUTS_MISSING");
  validateTarget(target, options);
  for (const patch of [
    { agoraOrigin: "https://asimposium.org" },
    { workerOrigin: "https://a.asimposium.org" },
    { agoraOrigin: "https://preview.example" },
    { workerOrigin: "http://127.0.0.1:9999" },
    { runId: "../escape" },
    { runId: "asimp_ag_synthetic" },
    { runId: "ok\n" },
    { runId: options.pipelineRun },
    { problemId: "/p/OTHER" },
  ])
    expect(() => validateTarget({ ...target, ...patch }, options)).toThrow();
  for (const patch of [
    { fixture: true },
    { expires: "2020-01-01T00:00:00.000Z" },
    { pipelineRun: "../other" },
    { revision: "HEAD" },
    { sponsor: "test@example.com" },
  ])
    expect(() => validateTarget(target, { ...options, ...patch })).toThrow();
});

test("both independently observed deployment IDs must match the same sanctioned pipeline run", () => {
  const shared = {
    suite: "ci-pipeline",
    run_id: options.pipelineRun,
    runner: "manual",
    revision: options.revision,
    record: "deployment",
    status: "ready",
    observed_at: "2026-01-01T00:00:00Z",
  };
  const worker = { ...shared, provider: "cloudflare", deployment_id: options.workerDeployment };
  const agora = { ...shared, provider: "vercel", deployment_id: options.agoraDeployment };
  const lines = (...rows: unknown[]) =>
    Buffer.from(rows.map((row) => JSON.stringify(row)).join("\n"));
  expect(releaseDigest(lines(worker, agora), options)).toHaveLength(64);
  for (const rows of [
    [worker],
    [agora, worker],
    [worker, worker, agora],
    [worker, { ...agora, revision: "b".repeat(40) }],
    [{ ...worker, runner: "process-test" }, agora],
    [worker, { ...agora, deployment_id: "different" }],
    [worker, { ...agora, run_id: "different" }],
    [{ ...worker, status: "fail" }, agora],
  ])
    expect(() => releaseDigest(lines(...rows), options)).toThrow("READINESS_DEPLOYMENT_MISMATCH");
});

test("healthy HTTP cannot hide stale readiness, mismatched origins or an unrelated Agora build", () => {
  const readiness = {
    schema: "https://a.asimposium.org/schemas/readiness.v1.json",
    status: "unavailable",
    reason: "receipt_unconfigured",
  };
  const worker = { origin: target.workerOrigin, readiness };
  const health = {
    agora: { reachability: "serving" },
    stoa: { capabilities_reachability: "reachable" },
    ledger: { readiness, product_readiness: "not_ready", research_writes: "not_ready" },
  };
  const check = (w: unknown, h: unknown) =>
    checkPlanes(JSON.stringify(w), JSON.stringify(h), target, options);
  check(worker, health);
  expect(() => check({ ...worker, origin: "https://a.asimposium.org" }, health)).toThrow();
  for (const patch of [
    { readiness: { ...readiness, reason: "build_revision_mismatch" } },
    { research_writes: "ready" },
    { product_readiness: "ready" },
  ])
    expect(() => check(worker, { ...health, ledger: { ...health.ledger, ...patch } })).toThrow();
});

test("even matching ready flags must bind a current receipt with the exact canonical digest", () => {
  function compare(at: number, digest?: string) {
    const receipt = readinessFixture(at);
    const readiness = {
      schema: receipt.schema,
      status: "ready",
      receipt,
      receipt_sha256: digest ?? evidenceDigest(canonicalReadinessReceipt(receipt)),
    };
    checkPlanes(
      JSON.stringify({ origin: target.workerOrigin, readiness }),
      JSON.stringify({
        agora: { reachability: "serving" },
        stoa: { capabilities_reachability: "reachable" },
        ledger: { product_readiness: "ready", research_writes: "ready", readiness },
      }),
      target,
      options,
    );
  }
  const now = Date.now();
  compare(now);
  expect(() => compare(now - 120_000)).toThrow("READINESS_RELEASE_FLAGS_MISMATCH");
  expect(() => compare(now + 120_000)).toThrow("READINESS_RELEASE_FLAGS_MISMATCH");
  expect(() => compare(now, "0".repeat(64))).toThrow("READINESS_RELEASE_FLAGS_MISMATCH");
});

test("Gallery deadline owns a browser whose launch finishes after expiration", async () => {
  const lifecycle = galleryBrowserLifecycle(5);
  let finishLaunch!: (browser: { close(): Promise<void> }) => void;
  let closeCalls = 0;
  const launched = lifecycle.launch(
    () =>
      new Promise<{ close(): Promise<void> }>((resolve) => {
        finishLaunch = resolve;
      }),
  );
  await new Promise<void>((resolve) =>
    lifecycle.signal.addEventListener("abort", () => resolve(), { once: true }),
  );
  expect(lifecycle.expired).toBe(true);
  expect(() => lifecycle.launch(async () => ({ close: async () => {} }))).toThrow();
  finishLaunch({
    close: async () => {
      closeCalls += 1;
    },
  });
  await launched;
  await Promise.all([lifecycle.close(), lifecycle.close()]);
  expect(closeCalls).toBe(1);
});

test("a journey that stops says after which step and at which line, and repeats no message", async () => {
  const secret = "https://a.asimposium.org/join/ASIMP-EN-TEST#v1.synthetic-secret";
  const timeout = Object.assign(new Error(`waiting for ${secret}`), { name: "TimeoutError" });
  const page = {
    context: () => ({ cookies: async () => [] }),
    goto: async () => {
      throw timeout;
    },
  };
  type Journey = Parameters<typeof runGalleryJourney>[0];
  const stopped = await runGalleryJourney({
    ...target,
    sponsorPage: page,
    otherSponsorPage: page,
    anonymousPage: page,
  } as unknown as Journey).catch((error: unknown) => error);
  expect(stopped).toMatchObject({ code: "GALLERY_PRODUCT_STEP_FAILED", exitCode: 1 });
  const { stoppedAt } = stopped as { stoppedAt: string };
  expect(stoppedAt).toMatch(/^TimeoutError after the start(, gallery-runner\.ts:\d+)?$/);
  expect(Bun.inspect(stopped)).not.toContain("synthetic-secret");

  const framed = Object.assign(new Error("gallery-runner.ts:99:1"), {
    name: `Type ${secret}`,
    stack: "Error: gallery-runner.ts:99:1\n    at async step (file:///x/gallery-runner.ts:12:7)",
  });
  expect(galleryStoppedAt(framed, ["fellow-proposed", "sponsor-approved"])).toBe(
    "Unknown error after sponsor-approved, gallery-runner.ts:12",
  );
  expect(galleryStoppedAt("text", [])).toBe("Unknown error after the start");
});

test("Gallery normal cleanup waits for browser closure and retains close failures", async () => {
  const lifecycle = galleryBrowserLifecycle(5_000);
  let releaseClose!: () => void;
  let closeStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    closeStarted = resolve;
  });
  let terminalAllowed = false;
  await lifecycle.launch(async () => ({
    close: async () => {
      closeStarted();
      await new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
      throw new Error("synthetic lifecycle unit failure");
    },
  }));
  const closed = lifecycle.close().finally(() => {
    terminalAllowed = true;
  });
  await started;
  expect(terminalAllowed).toBe(false);
  releaseClose();
  await expect(closed).rejects.toThrow("synthetic lifecycle unit failure");
  expect(lifecycle.expired).toBe(false);
  expect(terminalAllowed).toBe(true);
});

test("Gallery deadline remains armed while normal browser closure is pending", async () => {
  const lifecycle = galleryBrowserLifecycle(5);
  let releaseClose!: () => void;
  let closeCalls = 0;
  await lifecycle.launch(async () => ({
    close: async () => {
      closeCalls += 1;
      await new Promise<void>((resolve) => {
        releaseClose = resolve;
      });
    },
  }));
  const closed = lifecycle.close();
  await new Promise<void>((resolve) =>
    lifecycle.signal.addEventListener("abort", () => resolve(), { once: true }),
  );
  expect(lifecycle.expired).toBe(true);
  releaseClose();
  await closed;
  expect(closeCalls).toBe(1);
});
