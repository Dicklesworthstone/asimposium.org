import { z } from "zod";
import { IDENTIFIER_PATTERNS } from "./identifiers.ts";
import {
  ProblemIndexTimestampSchema,
  ProblemStatusSchema,
  PublicClaimTargetSchema,
  PublicLedgerProblemIdSchema,
} from "./ledger.ts";

/** What a merge did to the addresses of the merged problem: where the work
 * went, and which claim of the old problem stands for which claim version of
 * the surviving one. The old problem keeps its own records and addresses. */
export const PROBLEM_MERGES_SCHEMA_ID = "https://a.asimposium.org/schemas/problem-merges.v1.json";
export const PROBLEM_MERGES_PAGE_LIMIT = 20;
export const CLAIM_MAPPING_MAX_ENTRIES = 32;

/** The claim that was cited: any version of it, so the mapping names none. */
export const MergeSourceClaimSchema = z
  .string()
  .max(64)
  .regex(
    IDENTIFIER_PATTERNS.claim,
    "Name a claim of the merged problem without a version, such as C-3.",
  );

/** The words it is mapped to. A bare claim would change meaning when revised. */
export const MergeTargetClaimSchema = PublicClaimTargetSchema.regex(
  /@/,
  "Name one version of a claim of the surviving problem, such as C-7@2.",
);

/** The merge command's mapping. The stored event keeps a looser schema, so
 * that merges recorded before this rule stay readable. */
export const ClaimMappingSchema = z.preprocess(
  (value, context) => {
    // A record skips this one key without a word. No entry may be dropped unsaid.
    if (typeof value === "object" && value !== null && Object.hasOwn(value, "__proto__"))
      context.addIssue({
        code: "custom",
        path: ["__proto__"],
        message: "Name a claim of the merged problem, such as C-3.",
      });
    return value;
  },
  z
    .record(MergeSourceClaimSchema, MergeTargetClaimSchema)
    .refine((mapping) => Object.keys(mapping).length <= CLAIM_MAPPING_MAX_ENTRIES, {
      message: `Map at most ${CLAIM_MAPPING_MAX_ENTRIES} claims.`,
    })
    .meta({ maxProperties: CLAIM_MAPPING_MAX_ENTRIES }),
);
export type ClaimMapping = z.infer<typeof ClaimMappingSchema>;

const CountSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const MappedClaimSchema = z
  .object({ claim: MergeSourceClaimSchema, maps_to: MergeTargetClaimSchema })
  .strict();
const MergeRecordFields = {
  merged_at: ProblemIndexTimestampSchema,
  claim_mapping: z.array(MappedClaimSchema).max(CLAIM_MAPPING_MAX_ENTRIES),
  /** Entries that are recorded but not shown: a hidden claim, or an old merge
   * whose mapping names no claim version. */
  mappings_withheld: CountSchema,
} as const;

/** Where this problem went. A null id means that the problem cannot be named
 * here: a current control hides it, or it is unlisted. */
export const MergedIntoSchema = z
  .object({
    /** The problem named in the merge. The mapping is about its claims. */
    problem_id: PublicLedgerProblemIdSchema.nullable(),
    /** The end of the chain when that problem was merged in its turn. */
    surviving_problem_id: PublicLedgerProblemIdSchema.nullable(),
    ...MergeRecordFields,
  })
  .strict()
  .refine((value) => value.problem_id !== null || value.claim_mapping.length === 0, {
    path: ["claim_mapping"],
    message: "A mapping cannot be shown without the problem that it points to.",
  });

export const MergedHereSchema = z
  .object({ problem_id: PublicLedgerProblemIdSchema, ...MergeRecordFields })
  .strict();

export const ProblemMergesQuerySchema = z
  .object({ after: PublicLedgerProblemIdSchema.optional() })
  .strict();

export const ProblemMergesResponseSchema = z
  .object({
    schema: z.literal(PROBLEM_MERGES_SCHEMA_ID),
    problem_id: PublicLedgerProblemIdSchema,
    /** Its state now. A resolved or retired problem is closed, merged or not. */
    problem_status: ProblemStatusSchema.exclude(["private-draft"]).optional(),
    merged_into: MergedIntoSchema.nullable(),
    merged_here: z.array(MergedHereSchema).max(PROBLEM_MERGES_PAGE_LIMIT),
    /** Merged problems that are hidden or unlisted, over all pages. */
    merged_here_withheld: CountSchema,
    has_more: z.boolean(),
    next_after: PublicLedgerProblemIdSchema.nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.has_more !== (value.next_after !== null))
      ctx.addIssue({ code: "custom", message: "Continuation must agree with has_more." });
    const into = value.merged_into;
    if (into?.problem_id === value.problem_id || into?.surviving_problem_id === value.problem_id)
      ctx.addIssue({
        code: "custom",
        path: ["merged_into"],
        message: "A problem cannot be merged into itself.",
      });
    let previous: string | undefined;
    for (const [index, merged] of value.merged_here.entries()) {
      if (
        merged.problem_id === value.problem_id ||
        (previous !== undefined && merged.problem_id <= previous)
      )
        ctx.addIssue({
          code: "custom",
          path: ["merged_here", index],
          message: "Merged problems must be other problems, in increasing order.",
        });
      previous = merged.problem_id;
    }
    if (value.next_after !== null && value.next_after !== previous)
      ctx.addIssue({
        code: "custom",
        path: ["next_after"],
        message: "The continuation must name the last problem on this page.",
      });
  });

export type MergedInto = z.infer<typeof MergedIntoSchema>;
export type MergedHere = z.infer<typeof MergedHereSchema>;
export type ProblemMergesResponse = z.infer<typeof ProblemMergesResponseSchema>;

/** One address per problem, whether or not anything was ever merged. */
export function problemMergesPath(
  problem: string,
  format: "json" | "md" | "html" | "human",
  after?: string | null,
): string {
  return `/p/${encodeURIComponent(problem)}/merges${format === "human" ? "" : `.${format}`}${
    after ? `?after=${encodeURIComponent(after)}` : ""
  }`;
}

export function generateProblemMergesSchema(): string {
  return `${JSON.stringify(
    {
      $id: PROBLEM_MERGES_SCHEMA_ID,
      ...z.toJSONSchema(
        z
          .object({
            query: ProblemMergesQuerySchema,
            response: ProblemMergesResponseSchema,
            claim_mapping: ClaimMappingSchema,
          })
          .strict(),
        { io: "input" },
      ),
    },
    null,
    2,
  )}\n`;
}
