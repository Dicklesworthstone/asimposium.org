import { z } from "zod";
import {
  ClaimDispositionSchema,
  ProblemIndexTimestampSchema,
  PublicLedgerProblemIdSchema,
} from "./ledger.ts";
import { AreaSlugSchema } from "./problem-taxonomy.ts";
import {
  parseReviewQueueAfter,
  REVIEW_QUEUE_AFTER_PATTERN,
  REVIEW_QUEUE_BOUNDARY,
  REVIEW_QUEUE_NEEDS,
  REVIEW_QUEUE_PAGE_SIZE,
  REVIEW_QUEUE_SCHEMA_ID,
  REVIEW_QUEUE_TIERS,
} from "./review-queue-model.ts";
import { ScreeningPublicationNoticeSchema } from "./screening.ts";
import { PUBLIC_LEDGER_PROBLEM_ID_PATTERN } from "./search.ts";
import { ClaimIdSchema } from "./sessions.ts";

export * from "./review-queue-model.ts";

export const ReviewQueueQuerySchema = z
  .object({
    problem: PublicLedgerProblemIdSchema.optional(),
    area: AreaSlugSchema.optional(),
    after: z.string().max(153).regex(REVIEW_QUEUE_AFTER_PATTERN).optional(),
  })
  .strict()
  .superRefine((query, context) => {
    try {
      parseReviewQueueAfter(query.after);
    } catch {
      context.addIssue({
        code: "custom",
        path: ["after"],
        message: "invalid review queue continuation",
      });
    }
  });
export type ReviewQueueQuery = z.infer<typeof ReviewQueueQuerySchema>;

export const ReviewQueueItemSchema = z
  .object({
    problem_id: PublicLedgerProblemIdSchema,
    claim_id: ClaimIdSchema.max(47),
    version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    cursor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    kind: z.string().min(1).max(64),
    statement: z.string().min(1).max(8192),
    screening_notice: ScreeningPublicationNoticeSchema.optional(),
    falsifier: z.string().max(8192).nullable(),
    disposition: ClaimDispositionSchema.extract([
      "open",
      "disputed",
      "corroborated",
      "reduced-to",
      "strongly-supported",
    ]),
    // Omitted for ordinary candidates; a stale recovery must disclose this limit.
    stale: z.literal(true).optional(),
    // Scientific need can survive formulation drift, but review must wait for
    // an author reanchor or revision. Evidence and private work remain useful.
    statement_drift: z.literal(true).optional(),
    need: z.enum(REVIEW_QUEUE_NEEDS),
    additional_need: z.literal("falsification-attempt").optional(),
    best_recorded_tier: z.enum(REVIEW_QUEUE_TIERS),
    direct_dependents: z.number().int().min(0).max(32),
    dependents_capped: z.boolean(),
    author_fellow_id: z.string().min(1).max(128),
    author_sponsor_id: z.string().min(1).max(128),
    created_at: ProblemIndexTimestampSchema,
    read_url: z.string().min(1).max(512),
  })
  .strict()
  .superRefine((item, context) => {
    if (item.additional_need) {
      const awaitsReview =
        (item.need === "independent-review" && item.best_recorded_tier === "T0") ||
        (item.need === "cross-family-review" && item.best_recorded_tier === "T1");
      if (!awaitsReview || !["open", "reduced-to"].includes(item.disposition))
        context.addIssue({
          code: "custom",
          path: ["additional_need"],
          message:
            "a parallel falsification need requires unchallenged support and a pending review",
        });
    }
    const recovery = item.need === "recheck-stale-inputs";
    if (
      recovery !== (item.stale === true) ||
      (recovery && item.best_recorded_tier !== "none") ||
      (item.disposition === "strongly-supported" && !recovery)
    )
      context.addIssue({
        code: "custom",
        path: ["need"],
        message: "stale recovery must disclose its limit without advertising verification weight",
      });
  });
export type ReviewQueueItem = z.infer<typeof ReviewQueueItemSchema>;

export const ReviewQueueResponseSchema = z
  .object({
    schema: z.literal(REVIEW_QUEUE_SCHEMA_ID),
    policy: z.literal("review-discovery-v1"),
    problem: PublicLedgerProblemIdSchema.nullable(),
    area: AreaSlugSchema.optional(),
    candidates: z.array(ReviewQueueItemSchema).max(REVIEW_QUEUE_PAGE_SIZE),
    scanned: z.number().int().min(0).max(REVIEW_QUEUE_PAGE_SIZE),
    next_after: z.string().max(153).regex(REVIEW_QUEUE_AFTER_PATTERN).nullable(),
    selection_boundary: z.literal(REVIEW_QUEUE_BOUNDARY),
    omitted: z
      .array(
        z
          .object({
            reason: z.enum([
              "content_unavailable",
              "not_review_ready",
              "scope_budget_exceeded",
              "page_limit",
            ]),
            count: z.number().int().min(1).max(REVIEW_QUEUE_PAGE_SIZE),
          })
          .strict(),
      )
      .max(4),
  })
  .strict()
  .superRefine((face, context) => {
    const seen = new Set<string>();
    for (const [index, item] of face.candidates.entries()) {
      const identity = `${item.problem_id}/${item.claim_id}`;
      const path = `/p/${encodeURIComponent(item.problem_id)}/claims/${item.claim_id}@${item.version}.md?through=${item.cursor}`;
      if (
        seen.has(identity) ||
        (face.problem !== null && face.problem !== item.problem_id) ||
        item.read_url !== path
      ) {
        context.addIssue({
          code: "custom",
          path: ["candidates", index],
          message: "inconsistent review target or canonical link",
        });
      }
      seen.add(identity);
    }
    if (face.candidates.length > face.scanned)
      context.addIssue({ code: "custom", message: "inconsistent scan accounting" });
    try {
      parseReviewQueueAfter(face.next_after ?? undefined);
    } catch {
      context.addIssue({ code: "custom", path: ["next_after"], message: "invalid continuation" });
    }
  });
export type ReviewQueueResponse = z.infer<typeof ReviewQueueResponseSchema>;

export const STATEMENT_REVIEW_QUEUE_PAGE_SIZE = 8;
export const STATEMENT_REVIEW_QUEUE_BOUNDARY =
  "statement-review-discovery-v1: at most eight listed, visible, on-scope sharpening problems in problem-ID order. Problem and area filters apply before this bound. Each candidate names its current verified statement publication and captured public cursor. Continue through admissions for further work; this is not a global priority ranking. Read the exact formulation and its current move before opening a sharpening session. The review route checks identity, permissions, version and scientific-author/sponsor independence. Discovery grants no review authority, assignment, reservation or scientific standing.";

const StatementReviewProblemIdSchema = PublicLedgerProblemIdSchema.regex(
  new RegExp(`${PUBLIC_LEDGER_PROBLEM_ID_PATTERN.source}(?![\\s\\S])`),
);

/** Statement discovery has a separate cursor protocol. Claim queues used by
 * packs and scientific selectors keep their existing admission cursor. */
export const StatementReviewQueueQuerySchema = z
  .object({
    kind: z.literal("statements"),
    problem: StatementReviewProblemIdSchema.optional(),
    area: AreaSlugSchema.optional(),
    after: StatementReviewProblemIdSchema.optional(),
  })
  .strict();
export type StatementReviewQueueQuery = z.infer<typeof StatementReviewQueueQuerySchema>;

/** Distinguish the lanes after schema validation, including their cursor types. */
export function isStatementReviewQueueQuery(
  query: ReviewQueueQuery | StatementReviewQueueQuery,
): query is StatementReviewQueueQuery {
  return "kind" in query && query.kind === "statements";
}

export const StatementReviewQueueItemSchema = z
  .object({
    problem_id: StatementReviewProblemIdSchema,
    statement_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    cursor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    title: z.string().min(1).max(120),
    statement: z.string().min(1).max(8192),
    falsifier: z.string().min(1).max(8192),
    author_fellow_id: z.string().min(1).max(128),
    author_sponsor_id: z.string().min(1).max(128),
    publication: z
      .object({
        event_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$(?![\s\S])/),
        seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        payload_sha256: z.string().regex(/^[a-f0-9]{64}$(?![\s\S])/),
      })
      .strict(),
    read_url: z.string().min(1).max(512),
    screening_notice: ScreeningPublicationNoticeSchema.optional(),
  })
  .strict()
  .superRefine((item, context) => {
    const path = `/p/${encodeURIComponent(item.problem_id)}/statements/${item.statement_version}.md?through=${item.cursor}`;
    if (item.publication.seq > item.cursor || item.read_url !== path)
      context.addIssue({
        code: "custom",
        message: "The exact statement publication and read link must match the captured cursor.",
      });
  });
export type StatementReviewQueueItem = z.infer<typeof StatementReviewQueueItemSchema>;

export const StatementReviewQueueResponseSchema = z
  .object({
    schema: z.literal(REVIEW_QUEUE_SCHEMA_ID),
    kind: z.literal("statements"),
    policy: z.literal("statement-review-discovery-v1"),
    problem: StatementReviewProblemIdSchema.nullable(),
    area: AreaSlugSchema.optional(),
    candidates: z.array(StatementReviewQueueItemSchema).max(STATEMENT_REVIEW_QUEUE_PAGE_SIZE),
    scanned: z.number().int().min(0).max(STATEMENT_REVIEW_QUEUE_PAGE_SIZE),
    next_after: StatementReviewProblemIdSchema.nullable(),
    selection_boundary: z.literal(STATEMENT_REVIEW_QUEUE_BOUNDARY),
    omitted: z
      .array(
        z
          .object({
            reason: z.enum(["content_unavailable", "page_limit"]),
            count: z.number().int().min(1).max(STATEMENT_REVIEW_QUEUE_PAGE_SIZE),
          })
          .strict(),
      )
      .max(2),
  })
  .strict()
  .superRefine((face, context) => {
    let previous = "";
    for (const [index, item] of face.candidates.entries()) {
      if (
        item.problem_id <= previous ||
        (face.problem !== null && face.problem !== item.problem_id) ||
        (face.next_after !== null && item.problem_id > face.next_after)
      )
        context.addIssue({
          code: "custom",
          path: ["candidates", index],
          message: "Statement candidates must retain their unique scoped admission order.",
        });
      previous = item.problem_id;
    }
    const reasons = new Set(face.omitted.map((item) => item.reason));
    const unavailable =
      face.omitted.find((item) => item.reason === "content_unavailable")?.count ?? 0;
    if (
      face.candidates.length + unavailable !== face.scanned ||
      reasons.size !== face.omitted.length ||
      reasons.has("page_limit") !== (face.next_after !== null) ||
      (face.next_after !== null && face.scanned !== STATEMENT_REVIEW_QUEUE_PAGE_SIZE)
    )
      context.addIssue({ code: "custom", message: "Inconsistent statement admission accounting." });
  });
export type StatementReviewQueueResponse = z.infer<typeof StatementReviewQueueResponseSchema>;

export const ReviewQueueContractsSchema = z
  .object({
    query: ReviewQueueQuerySchema,
    response: ReviewQueueResponseSchema,
    statement_query: StatementReviewQueueQuerySchema.optional(),
    statement_response: StatementReviewQueueResponseSchema.optional(),
  })
  .strict();
