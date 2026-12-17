/** Local sponsor/reader data only. Never a ledger write or a standing signal. */
import { z } from "zod";

const digest = z.string().regex(/^[a-f0-9]{64}$/);
const size = z
  .number()
  .int()
  .positive()
  .max(64 * 1024 * 1024);
const bytes = z.strictObject({ sha256: digest, bytes: size });
const names = z.array(z.string().min(1).max(1024)).max(512);
export const ReplayName = z
  .string()
  .max(160)
  .regex(/^[A-Za-z_][A-Za-z0-9_']*(?:\.[A-Za-z_][A-Za-z0-9_']*)*$/);

// Both paths are pinned at the same revision. Advancing a profile needs
// real positive, wrong-epoch and substitution checks on the rebuilt bytes.
export const READER_SHA256 = "19d3150c69c3d18b68222196f4c216debcc6eda4f8bb37bf57dcf6b1c91f1a3f";
export const LEAN_PIN = {
  pin_tag: "v4.36.0",
  pin_commit: "611c117bfaf7b7ae1cfcf246ce6fba31e8f509e9",
  epoch: 4036000,
} as const;
const verdict = {
  schema: z.literal("fln.wasm-judge-verdict/1"),
  pin_tag: z.literal(LEAN_PIN.pin_tag),
  pin_commit: z.literal(LEAN_PIN.pin_commit),
  epoch: z.literal(LEAN_PIN.epoch),
};
const success = z.strictObject({
  ...verdict,
  status: z.literal("accepted"),
  accepted: z.literal(true),
  authority: z.literal(true),
  declarations: z.number().int().nonnegative().max(100_000),
});
const failure = z.discriminatedUnion("status", [
  z.strictObject({
    ...verdict,
    status: z.literal("rejected"),
    accepted: z.literal(false),
    authority: z.literal(true),
    first_rejection: z.string(),
    rejection_count: z.number().int().positive(),
  }),
  z.strictObject({
    ...verdict,
    status: z.literal("malformed"),
    accepted: z.literal(false),
    authority: z.literal(false),
    error_kind: z.string(),
    detail: z.string(),
    version: z.number().optional(),
    observed: z.number().optional(),
    limit: z.number().optional(),
    expected_hex: digest.optional(),
    observed_hex: digest.optional(),
  }),
  z.strictObject({
    ...verdict,
    status: z.literal("inconclusive"),
    accepted: z.literal(false),
    authority: z.literal(false),
    verified_so_far: z.number().int().nonnegative(),
    reason: z.string(),
  }),
]);

const target = z.strictObject({
  name: ReplayName,
  module: z.string().min(1).max(1024),
  kind: z.enum([
    "axiom",
    "theorem",
    "opaque",
    "definition",
    "inductive",
    "constructor",
    "recursor",
    "quotient",
  ]),
  unsafe: z.boolean(),
  levels: names,
  reading_digest: digest,
  occurrences: z.number().int().positive(),
  body_present: z.boolean(),
  type_digest: digest,
  kernel_type: z.string().min(1).max(8192).nullable(),
  dependencies: z
    .strictObject({
      nodes: z.number().int().positive().max(512),
      edges: z.number().int().nonnegative(),
      axioms: names,
      external: names,
      unsafe: names,
      incomplete: names,
    })
    .nullable(),
});
const accepted = z.strictObject({
  verdict: success,
  roots: z.strictObject({ base: digest, result: digest, receipt: digest }),
  target: target.nullable(),
});
export const JudgeOutput = z.union([accepted, z.strictObject({ verdict: failure })]);
export type JudgeResult = z.infer<typeof JudgeOutput>;
export const ReplayReference = z.strictObject({
  schema: z.literal("asimposium.local-replay/1"),
  reader_sha256: z.literal(READER_SHA256),
  worker_sha256: digest,
  transport: bytes,
  capsule: bytes,
  requested: ReplayName,
  observation: accepted.extend({ target }),
});
export type ReplayReference = z.infer<typeof ReplayReference>;

// Parsed only in the offline tool. The claim and record responses are parsed
// with the existing Stoa schemas before anything reaches the browser.
export const Study = z.strictObject({
  claim: z.unknown(),
  evidence: z.unknown(),
  review: z.unknown().optional(),
  lock_sha256: digest,
  source_sha256: digest,
  reference: ReplayReference,
});
export const ClaimDetail = z.object({
  problem: z.string(),
  claim_id: z.string(),
  version: z.number().int().positive(),
  kind: z.string().min(1),
  event: z.string().min(1),
  statement: z.string().min(1),
  falsifier: z.string().nullable(),
  content_digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
  seq: z.number().int().positive(),
  fellow: z.string().min(1),
  sponsor: z.string().min(1),
});
