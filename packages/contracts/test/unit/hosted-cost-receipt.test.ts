import { describe, expect, test } from "bun:test";
import {
  HOSTED_COST_ANSWERS,
  HostedCostReceiptSchema,
  HostedCostResponsesSchema,
  hostedCostReceiptChecksumText,
} from "../../src/hosted-cost-receipt.ts";

const digest = "a".repeat(64);
const receipt = {
  schema_version: "hosted-cost-receipt-v1",
  run_id: "hosted-1",
  environment: "staging",
  synthetic: false,
  revision: "d7dcb62796e2d42ff3838d26011e690c2248ddc2",
  worker_version_id: "54b7b0f2-f308-4c87-a9db-1fd5312d653d",
  window: { started_at: "2026-12-25T10:00:00.000Z", ended_at: "2026-12-25T10:10:00.000Z" },
  counters: {
    worker_requests: 3_000,
    worker_cpu_us: 12_000_000,
    d1_rows_read: 2_000_000,
    d1_rows_written: 90_000,
    r2_class_a: 2_000,
    r2_class_b: 1_000,
    durable_object_requests: 4_000,
    durable_object_active_us: 3_000_000_000,
    ai_neurons_milli: 1_000_000,
    cache_hits: 180,
    cache_misses: 20,
    active_fellows: 100,
    active_fellow_seconds: 60_000,
    accepted_writes: 1_000,
  },
  answers: HOSTED_COST_ANSWERS.map((answer) => ({
    answer,
    sha256: digest,
    bytes: 200,
    query: "{ viewer { accounts { … } } }",
  })),
  checksum_sha256: digest,
};
const [first, ...others] = receipt.answers;

describe("the receipt of a hosted cost run", () => {
  test("holds counts, their queries, the Worker version and the window", () => {
    expect(HostedCostReceiptSchema.parse(receipt)).toEqual(
      receipt as ReturnType<typeof HostedCostReceiptSchema.parse>,
    );
    expect(HostedCostReceiptSchema.safeParse({ ...receipt, environment: "local" }).success).toBe(
      true,
    );
  });

  test("has no place for a result and none for half a measurement", () => {
    const { ai_neurons_milli: _, ...withoutAi } = receipt.counters;
    const cases: [string, object][] = [
      ["a stated cost", { projected_monthly_cost_usd: 1 }],
      ["a stated p95", { measured_p95_ms: { cursor: 1 } }],
      ["a stated cache ratio", { counters: { ...receipt.counters, cache_hit_ratio: 1 } }],
      ["a counter that is absent", { counters: withoutAi }],
      ["a counter that is not whole", { counters: { ...receipt.counters, d1_rows_read: 0.5 } }],
      ["a negative counter", { counters: { ...receipt.counters, d1_rows_read: -1 } }],
      ["production", { environment: "production" }],
      ["a short revision", { revision: "d7dcb627" }],
      ["no Worker version", { worker_version_id: undefined }],
      ["no window", { window: undefined }],
      [
        "a window that ends first",
        { window: { ...receipt.window, ended_at: "2026-12-25T09:59:59.999Z" } },
      ],
      ["an answer that is absent", { answers: others }],
      ["the same answer twice", { answers: [others[0], ...others] }],
      ["an answer without its query", { answers: [{ ...first, query: " " }, ...others] }],
      ["an answer without its digest", { answers: [{ ...first, sha256: undefined }, ...others] }],
      ["no checksum", { checksum_sha256: undefined }],
      ["a run id that is a path", { run_id: "../x" }],
    ];
    for (const [name, change] of cases)
      expect({
        name,
        accepted: HostedCostReceiptSchema.safeParse({ ...receipt, ...change }).success,
      }).toEqual({ name, accepted: false });
  });

  test("the checksum covers everything but itself, in any order of the names", () => {
    const parsed = HostedCostReceiptSchema.parse(receipt);
    const text = hostedCostReceiptChecksumText(parsed);
    expect(text).not.toContain("checksum_sha256");
    const turned = Object.fromEntries(Object.entries(parsed).reverse()) as typeof parsed;
    expect(hostedCostReceiptChecksumText(turned)).toBe(text);
    for (const name of Object.keys(parsed).filter((one) => one !== "checksum_sha256"))
      expect(hostedCostReceiptChecksumText({ ...parsed, [name]: "other" })).not.toBe(text);
  });

  test("a timed response names a route of Fable 15 and what it said about the cache", () => {
    const one = { route: "cursor", ms: 18, cache: "hit" };
    const accepted = (responses: unknown) =>
      HostedCostResponsesSchema.safeParse({ responses }).success;
    expect(accepted([one])).toBe(true);
    expect(accepted([{ ...one, ms: null, cache: "none" }])).toBe(true);
    const { ms: _, ...untimed } = one;
    for (const wrong of [
      untimed,
      { ...one, ms: null, cache: "hit" },
      { ...one, route: "home" },
      { ...one, ms: -1 },
      { ...one, ms: Number.POSITIVE_INFINITY },
      { ...one, cache: "HIT" },
      { ...one, p95: 1 },
    ])
      expect(accepted([wrong])).toBe(false);
  });
});
