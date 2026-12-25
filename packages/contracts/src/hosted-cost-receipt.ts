import { z } from "zod";
import { canonicalJson } from "./canonical-json.ts";

/**
 * What a hosted run measured, for scripts/verify-cost-model.ts (Fable 15).
 *
 * The receipt holds raw counts, and beside it lie the raw answers that they come
 * from. It has no field for a cost, a p95 or a cache ratio: the script computes
 * those, so nobody can type a result. The digests show a file that changed after
 * the run. They do not show that Cloudflare measured the numbers; for that, an
 * independent person runs the stated queries again.
 *
 * The receipt of a local run is another contract (s2-cost-receipt.ts).
 */
export const HOSTED_COST_RECEIPT_SCHEMA_VERSION = "hosted-cost-receipt-v1";
export const MAX_HOSTED_COST_RECEIPT_BYTES = 256 * 1024;
export const MAX_HOSTED_COST_ANSWER_BYTES = 16 * 1024 * 1024;

/** The raw answers of one run. Each is a file of its own beside the receipt. */
export const HOSTED_COST_ANSWERS = [
  "workers",
  "d1",
  "r2",
  "durable-object-requests",
  "durable-object-time",
  "ai",
  "ledger",
  "responses",
] as const;
export type HostedCostAnswer = (typeof HOSTED_COST_ANSWERS)[number];

/** The routes that have a time limit in Fable 15. */
export const HOSTED_COST_ROUTES = [
  "cursor",
  "cached_face_ttfb",
  "uncached_digest",
  "pack_composition",
  "delta_200",
  "write_commit",
] as const;
export type HostedCostRoute = (typeof HOSTED_COST_ROUTES)[number];

const Count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const Sha256 = z.string().regex(/^[0-9a-f]{64}$/);
const Instant = z.iso.datetime({ precision: 3 });

/** Whole numbers in the smallest unit, so that adding them up cannot round. */
export const HostedCostCountersSchema = z.strictObject({
  worker_requests: Count,
  worker_cpu_us: Count,
  d1_rows_read: Count,
  d1_rows_written: Count,
  r2_class_a: Count,
  r2_class_b: Count,
  durable_object_requests: Count,
  durable_object_active_us: Count,
  ai_neurons_milli: Count,
  /** Of the responses of `cached_face_ttfb`, the pages that are meant to come from the cache. */
  cache_hits: Count,
  cache_misses: Count,
  active_fellows: Count,
  active_fellow_seconds: Count,
  accepted_writes: Count,
});
export type HostedCostCounters = z.infer<typeof HostedCostCountersSchema>;

const AnswerFileSchema = z.strictObject({
  answer: z.enum(HOSTED_COST_ANSWERS),
  sha256: Sha256,
  bytes: Count.min(1).max(MAX_HOSTED_COST_ANSWER_BYTES),
  /** The exact query or command, without account ids and credentials. */
  query: z.string().trim().min(1).max(8_000),
});

export const HostedCostReceiptSchema = z
  .strictObject({
    schema_version: z.literal(HOSTED_COST_RECEIPT_SCHEMA_VERSION),
    run_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/),
    /** A local run can fill in this receipt too. It then shows the arithmetic and proves nothing. */
    environment: z.enum(["staging", "local"]),
    /** True for made-up data. The arithmetic is then shown, and nothing is proved. */
    synthetic: z.boolean(),
    revision: z.string().regex(/^[0-9a-f]{40}$/),
    worker_version_id: z.uuid(),
    window: z.strictObject({ started_at: Instant, ended_at: Instant }),
    counters: HostedCostCountersSchema,
    answers: z.array(AnswerFileSchema).length(HOSTED_COST_ANSWERS.length),
    /** SHA-256 over the canonical JSON of everything above. */
    checksum_sha256: Sha256,
  })
  .superRefine((receipt, ctx) => {
    if (Date.parse(receipt.window.ended_at) <= Date.parse(receipt.window.started_at)) {
      ctx.addIssue({
        code: "custom",
        path: ["window", "ended_at"],
        message: "The window has to end after it starts.",
      });
    }
    if (new Set(receipt.answers.map(({ answer }) => answer)).size !== receipt.answers.length) {
      ctx.addIssue({
        code: "custom",
        path: ["answers"],
        message: "Each raw answer has to be named exactly once.",
      });
    }
  });
export type HostedCostReceipt = z.infer<typeof HostedCostReceiptSchema>;

/**
 * Every request that the load client sent, also one without a good answer: `ms`
 * is null when it failed or timed out, and it then counts as slower than every
 * limit. `cache` is what the response itself said.
 */
export const HostedCostResponsesSchema = z.strictObject({
  responses: z
    .array(
      z
        .strictObject({
          route: z.enum(HOSTED_COST_ROUTES),
          ms: z.number().finite().min(0).nullable(),
          cache: z.enum(["hit", "miss", "none"]),
        })
        .refine(({ ms, cache }) => ms !== null || cache === "none", {
          path: ["cache"],
          message: "A request without an answer says nothing about the cache.",
        }),
    )
    .max(200_000),
});

/** The text whose SHA-256 is `checksum_sha256`. */
export function hostedCostReceiptChecksumText(
  receipt: Omit<HostedCostReceipt, "checksum_sha256">,
): string {
  const { checksum_sha256: _, ...rest } = receipt as HostedCostReceipt;
  return canonicalJson(rest);
}
