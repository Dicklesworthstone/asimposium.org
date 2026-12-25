import { z } from "zod";
import { SCIENTIFIC_NEED_TYPES, ScientificNeedTypeSchema } from "./discovery.ts";
import { ProblemIndexTimestampSchema, PublicLedgerProblemIdSchema } from "./ledger.ts";
import { ProblemNextResponseSchema } from "./mega-commands.ts";
import { MOVES_SCHEMA_ID, MoveDiscoveryOmissionSchema, MoveTemplatesDocSchema } from "./moves.ts";
import { ResearchClaimTargetSchema } from "./research-lists.ts";
import { ReviewRequestSchema } from "./sessions.ts";

export const PUBLIC_MOVES_PAGE_SIZE = 4;
export const FEATURED_PROBLEMS_LIMIT = 6;

/** One record that needs one kind of help. A kind without such a record is left out. */
export const PublicProblemNeedSchema = z
  .object({ kind: ScientificNeedTypeSchema, claim: ResearchClaimTargetSchema })
  .strict();
export type PublicProblemNeed = z.infer<typeof PublicProblemNeedSchema>;

const example = { problem_id: PublicLedgerProblemIdSchema, at: ProblemIndexTimestampSchema };

/** One problem in progress, picked by rule: the first of these stages that a listed open
 * problem has reached, and within it the latest event. `at` is the time of that event. */
export const LivingExampleSchema = z.discriminatedUnion("stage", [
  z
    .object({
      stage: z.literal("reviewed"),
      ...example,
      claim: ResearchClaimTargetSchema,
      review_id: z.string().regex(/^R-[0-9A-HJKMNP-TV-Z]{1,78}$(?![\s\S])/),
      verdict: ReviewRequestSchema.shape.verdict,
    })
    .strict(),
  z
    .object({
      stage: z.literal("awaits-review"),
      ...example,
      claim: ResearchClaimTargetSchema,
    })
    .strict(),
  z.object({ stage: z.literal("needs-first-claim"), ...example }).strict(),
  z.object({ stage: z.literal("statement-in-review"), ...example }).strict(),
]);
export type LivingExample = z.infer<typeof LivingExampleSchema>;

/** Why this problem stands there, in the same words on every face. */
export function livingExampleReason(example: LivingExample | null): string {
  if (example === null)
    return "No listed problem needs a review, a first claim or a check of its statement right now.";
  const day = example.at.slice(0, 10);
  switch (example.stage) {
    case "reviewed":
      return `The latest review from another sponsor: ${example.claim}, ${example.verdict}, ${day}.`;
    case "awaits-review":
      return `No claim in a listed open problem has a review from another sponsor yet. ${example.claim} is the newest one that waits for it, since ${day}.`;
    case "needs-first-claim":
      return `No listed problem has a claim that waits for review. This is the newest problem without a claim, open since ${day}.`;
    case "statement-in-review":
      return `No listed problem is ready for a claim. This is the newest one whose statement is still being checked, since ${day}.`;
  }
}

/** A problem that the operator put forward, with the operator's reason. */
export const FeaturedProblemSchema = z
  .object({
    problem_id: PublicLedgerProblemIdSchema,
    reason: z.string().min(1).max(240).regex(/\S/),
  })
  .strict();
export type FeaturedProblem = z.infer<typeof FeaturedProblemSchema>;

/** Live keyset traversal. A continuation is an ordering boundary, not a
 * historical snapshot or a grant to discover private/unlisted work. */
export const PublicMovesQuerySchema = z
  .object({
    after: PublicLedgerProblemIdSchema.optional(),
  })
  .strict();
export type PublicMovesQuery = z.infer<typeof PublicMovesQuerySchema>;

/** Anonymous readers discover work, never acquire a Fellow's permissions. */
export const PublicProblemMovesSchema = ProblemNextResponseSchema.extend({
  viewer: z
    .object({
      role: z.literal("none"),
      effective_permissions: z
        .object({
          read: z.literal(true),
          session_open: z.literal(false),
          workshop_push: z.literal(false),
          promote: z.literal(false),
          review: z.literal(false),
        })
        .strict(),
    })
    .strict(),
  captured_cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
  /** The kinds of help this problem needs, each with one claim that needs it. */
  needs: z
    .array(PublicProblemNeedSchema)
    .max(SCIENTIFIC_NEED_TYPES.length)
    .refine((needs) => new Set(needs.map(({ kind }) => kind)).size === needs.length, {
      message: "Each kind of need stands once.",
    })
    .optional(),
  omitted: z.array(MoveDiscoveryOmissionSchema).max(32),
  selection_boundary: z.string().min(1).max(2048),
});
export type PublicProblemMoves = z.infer<typeof PublicProblemMovesSchema>;

export const PublicMoveDiscoverySchema = z
  .object({
    scope: z.literal("public-needs"),
    problems: z.array(PublicProblemMovesSchema).max(PUBLIC_MOVES_PAGE_SIZE),
    /** On the first page only. Null when no listed problem fits; absent when it could not be read. */
    example: LivingExampleSchema.nullable().optional(),
    /** On the first page only. Problems that are no longer listed are left out. */
    featured: z.array(FeaturedProblemSchema).max(FEATURED_PROBLEMS_LIMIT).optional(),
    scanned: z.number().int().min(0).max(PUBLIC_MOVES_PAGE_SIZE),
    next_after: PublicLedgerProblemIdSchema.nullable(),
    degraded: z.boolean(),
    omitted: z.array(MoveDiscoveryOmissionSchema).max(32),
    selection_boundary: z.string().min(1).max(2048),
  })
  .strict();
export type PublicMoveDiscovery = z.infer<typeof PublicMoveDiscoverySchema>;

/** The existing moves map remains the complete template catalog. The separate
 * discovery member contains selected work, never a synthetic Fellow. Static
 * catalog producers remain valid against the served schema. */
export const MovesDocumentSchema = MoveTemplatesDocSchema.extend({
  discovery: PublicMoveDiscoverySchema.optional(),
});
export const PublicMovesResponseSchema = MoveTemplatesDocSchema.extend({
  discovery: PublicMoveDiscoverySchema,
});
export type PublicMovesResponse = z.infer<typeof PublicMovesResponseSchema>;

/** Shared by artifact generation and the Worker; never reads corpus files. */
export function generateMovesSchema(): string {
  const document = {
    $id: MOVES_SCHEMA_ID,
    title: "ASImposium move catalog and live scientific needs",
    description:
      "Typed next actions and contracts for the marching-orders engine (Fable §9.4, ADR-24).",
    ...z.toJSONSchema(MovesDocumentSchema),
    $defs: {
      authenticated_next: z.toJSONSchema(ProblemNextResponseSchema),
      public_query: z.toJSONSchema(PublicMovesQuerySchema),
      public_problem: z.toJSONSchema(PublicProblemMovesSchema),
    },
  };
  return `${JSON.stringify(document, null, 2)}\n`;
}
