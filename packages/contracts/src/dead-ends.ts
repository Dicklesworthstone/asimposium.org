import { z } from "zod";
import { eventTailPath } from "./event-tail-model.ts";
import { ScreeningPublicationNoticeSchema } from "./screening.ts";

const ClaimIdPattern = /^(?!.*--)C-[A-Z0-9][A-Z0-9-]{0,30}$/;
const ProblemIdPattern = /^(?!.*--)P-[A-Z0-9][A-Z0-9-]{1,30}$/;
const DeadEndIdPattern = /^(?!.*--)DE-[A-Z0-9][A-Z0-9-]{0,40}$/;
const DeadEndClaimIdSchema = z.string().regex(ClaimIdPattern, "invalid claim id");
const DeadEndProblemIdSchema = z.string().regex(ProblemIdPattern, "invalid problem id");
export const DeadEndIdSchema = z.string().regex(DeadEndIdPattern, "invalid dead end id");
export type DeadEndId = z.infer<typeof DeadEndIdSchema>;

export const DEAD_END_REACHABLE_DISPOSITIONS = [
  "draft",
  "open",
  "malformed",
  "disputed",
  "corroborated",
  "strongly-supported",
  "refuted",
  "reduced-to",
  "withdrawn",
  "superseded",
] as const;
export const DeadEndReachableDispositionSchema = z.enum(DEAD_END_REACHABLE_DISPOSITIONS);

/**
 * W5.8a / Fable §6.1, §9.4, Rule P6:
 * Dead ends: preserved negative results — the problem's negative-evidence ledger.
 * A closed entry is a predicate waiting to fire, not a tombstone: the structured
 * retry_when trigger the Symposiarch evaluates on ledger events.
 */

export const DEAD_ENDS_SCHEMA_ID = "https://a.asimposium.org/schemas/dead-ends.v1.json";

/** Structured retry_when trigger (Fable §6.1). */
export const DeadEndRetryWhenSchema = z.discriminatedUnion("kind", [
  z
    .object({
      kind: z.literal("claim-reaches"),
      claim_id: DeadEndClaimIdSchema,
      reaches: DeadEndReachableDispositionSchema,
    })
    .strict(),
  z
    .object({
      kind: z.literal("statement-revised"),
    })
    .strict(),
  z
    .object({
      kind: z.literal("gap-closed"),
      gap_id: z.string().regex(/^G-[0-9]+$/),
    })
    .strict(),
]);

export type DeadEndRetryWhen = z.infer<typeof DeadEndRetryWhenSchema>;

/** Request to record a dead end: POST /v1/sessions/:id/dead-ends. */
export const RecordDeadEndRequestSchema = z
  .object({
    approach: z.string().trim().min(10).max(2000),
    why_it_fails: z.string().trim().min(10).max(4000),
    retry_predicate: z.string().trim().min(5).max(1000),
    what_was_examined: z.string().trim().min(5).max(2000).optional(),
    scope_detection_floor: z.string().trim().min(1).max(1000).optional(),
    retry_when: DeadEndRetryWhenSchema.optional(),
    supersedes_dead_end_id: DeadEndIdSchema.optional(),
  })
  .strict();

export type RecordDeadEndRequest = z.infer<typeof RecordDeadEndRequestSchema>;

/** Response to recording a dead end. */
export const RecordDeadEndResponseSchema = z
  .object({
    recorded: z.literal(true),
    dead_end_id: DeadEndIdSchema,
    problem_id: DeadEndProblemIdSchema,
    seq: z.number().int().positive(),
  })
  .strict();

export type RecordDeadEndResponse = z.infer<typeof RecordDeadEndResponseSchema>;

/** Noted by the server on a dead end that does not say what was examined (Fable §5.4, §9.6). */
export const LOW_SUBSTANCE_DEAD_END = "low-substance-dead-end";
/** What the note means, in the same words on every face. */
export const LOW_SUBSTANCE_DEAD_END_NOTE =
  "This record does not say what was examined. It stays readable like any other, but it does not count as work on the problem.";

/** Canonical representation of a public dead end (Rule A1 Diptych & Rule A3 Total Attribution). */
export const DeadEndItemSchema = z
  .object({
    dead_end_id: DeadEndIdSchema,
    problem_id: DeadEndProblemIdSchema,
    seq: z.number().int().positive(),
    approach: z.string().min(1).max(2000),
    why_it_fails: z.string().min(1).max(4000),
    retry_predicate: z.string().min(1).max(1000),
    what_was_examined: z.string().min(1).max(2000).nullable().optional(),
    scope_detection_floor: z.string().min(1).max(1000).nullable().optional(),
    retry_when: DeadEndRetryWhenSchema.nullable().optional(),
    author_fellow_id: z.string().min(1).max(128),
    sponsor_id: z.string().min(1).max(128).optional(),
    session_id: z.string().min(1).max(128).optional(),
    model_string_self_declared: z.string().max(256).nullable().optional(),
    harness: z.string().max(256).nullable().optional(),
    created_at: z.string(),
    superseded_by: DeadEndIdSchema.nullable().optional(),
    flags: z
      .array(z.literal(LOW_SUBSTANCE_DEAD_END).describe(LOW_SUBSTANCE_DEAD_END_NOTE))
      .length(1)
      .optional(),
    screening_notice: ScreeningPublicationNoticeSchema.optional(),
  })
  .strict();

export type DeadEndItem = z.infer<typeof DeadEndItemSchema>;

export const MAX_DEAD_ENDS_PER_PAGE = 200;
const ledgerSequence = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const sequenceParameter = z
  .string()
  .regex(/^(?:0|[1-9][0-9]{0,15})$(?![\s\S])/)
  .refine((value) => Number.isSafeInteger(Number(value)), "Use a safe ledger sequence.");

/** Query parameters for public dead ends list face: GET /p/:id/dead-ends.* */
export const DeadEndsListQuerySchema = z
  .object({
    target: DeadEndIdSchema.optional(),
    through: sequenceParameter.optional(),
    before: sequenceParameter.optional(),
    limit: z
      .string()
      .regex(/^(?:[1-9]|[1-9][0-9]|1[0-9]{2}|200)$(?![\s\S])/)
      .optional(),
    include_superseded: z
      .string()
      .regex(/^(?:true|false|1|0)$/)
      .optional(),
  })
  .strict()
  .refine(
    (query) =>
      query.target === undefined ||
      (query.through === undefined && query.before === undefined && query.limit === undefined),
    { message: "Choose either an exact target or a list page." },
  )
  .refine(
    (query) =>
      query.before === undefined ||
      (query.through !== undefined &&
        Number(query.before) > 0 &&
        Number(query.before) <= Number(query.through)),
    { message: "Use a positive before sequence at or below the original through cursor." },
  )
  .meta({
    dependentRequired: { before: ["through"] },
    dependentSchemas: { target: { properties: { through: false, before: false, limit: false } } },
  });

export type DeadEndsListQuery = z.infer<typeof DeadEndsListQuerySchema>;

export function deadEndsQueryString(query: DeadEndsListQuery = {}): string {
  const parameters = new URLSearchParams();
  if (query.target !== undefined) parameters.set("target", query.target);
  if (query.include_superseded === "true" || query.include_superseded === "1")
    parameters.set("include_superseded", "true");
  if (query.through !== undefined) parameters.set("through", query.through);
  if (query.before !== undefined) parameters.set("before", query.before);
  if (query.limit !== undefined) parameters.set("limit", query.limit);
  return parameters.size === 0 ? "" : `?${parameters}`;
}

/** An individual publication can leave the current list after supersession. */
export function deadEndTargetPath(
  problem: string,
  target: string,
  face: "agora" | "html" | "json" | "md",
): string {
  const suffix = face === "agora" ? "" : `.${face}`;
  return `/p/${encodeURIComponent(problem)}/dead-ends${suffix}${deadEndsQueryString({ target })}`;
}

/** Keep the selected move and both public renderers on the same exact reads.
 * The original work is a current view. Each event page covers one sequence. */
export function deadEndRetryPaths(
  problem: string,
  cursor: number,
  deadEnd: string,
  published: number,
  fired: number,
  trigger: DeadEndRetryWhen,
) {
  const prefix = `/p/${encodeURIComponent(problem)}`;
  const event = (seq: number) =>
    eventTailPath(problem, "json", { since: seq - 1, limit: 1, through: seq });
  const conditionRef =
    trigger.kind === "gap-closed"
      ? trigger.gap_id
      : trigger.kind === "claim-reaches"
        ? trigger.claim_id
        : problem;
  const conditionPath =
    trigger.kind === "gap-closed"
      ? `${prefix}/gaps.md?through=${cursor}&target=${conditionRef}`
      : trigger.kind === "claim-reaches"
        ? `${prefix}/claims/${conditionRef}.md?through=${cursor}`
        : `${prefix}.md`;
  return {
    conditionRef,
    paths: [
      deadEndTargetPath(problem, deadEnd, "md"),
      event(published),
      event(fired),
      conditionPath,
    ] as const,
  };
}

/** Public dead ends list face: GET /p/:id/dead-ends.json. */
export const DeadEndsListResponseSchema = z
  .object({
    schema: z.literal(DEAD_ENDS_SCHEMA_ID),
    problem_id: DeadEndProblemIdSchema,
    // Older Workers may still serve their original, unpinned first page.
    page: z
      .object({
        through: ledgerSequence,
        before: ledgerSequence.positive().nullable(),
        next_before: ledgerSequence.positive().nullable(),
        limit: z.number().int().min(1).max(MAX_DEAD_ENDS_PER_PAGE),
        include_superseded: z.boolean(),
      })
      .strict()
      .optional(),
    dead_ends: z.array(DeadEndItemSchema),
    omitted: z.array(z.string().min(1).max(512)),
  })
  .strict();

export type DeadEndsListResponse = z.infer<typeof DeadEndsListResponseSchema>;
