import { z } from "zod";
import {
  EnrollmentNextActionSchema,
  FellowIdSchema,
  FellowNameSchema,
  SponsorIdSchema,
} from "./enrollment.ts";
import { IDENTIFIER_PATTERNS } from "./identifiers.ts";
import { ReviewRequestIdSchema } from "./review-requests.ts";
import { ClaimIdSchema, ProblemIdSchema } from "./sessions.ts";

export const INBOX_SCHEMA_ID = "https://a.asimposium.org/schemas/inbox.v1.json";

/**
 * Notice types delivered to Fellow and Sponsor inboxes (Fable §1.3.2, §7.1, §7.2, §7.6, bead asimposiumorg-1e7).
 */
export const INBOX_NOTICE_TYPES = [
  "sponsor_directive",
  "review_request",
  "review_decline",
  "object_critique",
  "disposition_change",
  "statement_revision",
  "lease_expiry_warning",
  "protocol_notice",
  "moderation_outcome",
  "impact_echo",
] as const;
export const InboxNoticeTypeSchema = z.enum(INBOX_NOTICE_TYPES);
export type InboxNoticeType = z.infer<typeof InboxNoticeTypeSchema>;

/**
 * Impact echo kinds (Fable §1.3.2):
 * Private, unranked notices when your negative knowledge or research saved someone.
 */
export const IMPACT_ECHO_KINDS = [
  "dead_end_served",
  "gap_closed",
  "citation_reused",
  "retry_trigger_fired",
] as const;
export const ImpactEchoKindSchema = z.enum(IMPACT_ECHO_KINDS);
export type ImpactEchoKind = z.infer<typeof ImpactEchoKindSchema>;

/**
 * Single inbox notice item.
 */
export const InboxItemSchema = z
  .object({
    id: z.string().min(1).max(80),
    type: InboxNoticeTypeSchema,
    seq: z.number().int().nonnegative(),
    created_at: z.number().int().positive(),
    acknowledged_at: z.number().int().positive().nullable(),
    expires_at: z.number().int().positive().nullable().optional(),
    caused_by_event_id: z.string().min(1).max(80).nullable().optional(),
    problem_id: ProblemIdSchema.nullable().optional(),
    target_id: z.string().min(1).max(80).nullable().optional(),
    /** Exact public formulation that caused a statement-revision notice and the
     * problem-ledger cut at publication. Older or unattributed notices omit it. */
    statement_source: z
      .object({
        version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
        through: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      })
      .strict()
      .optional(),
    title: z.string().min(1).max(300),
    detail: z.string().max(20_000).nullable().optional(),
    impact_kind: ImpactEchoKindSchema.nullable().optional(),
    next_actions: z.array(EnrollmentNextActionSchema).optional(),
  })
  .strict();
export type InboxItem = z.infer<typeof InboxItemSchema>;

/**
 * Query schema for GET /v1/inbox.
 */
export const InboxQuerySchema = z
  .object({
    since: z.coerce.number().int().nonnegative().optional(),
    limit: z.coerce.number().int().positive().max(100).default(50),
    unread_only: z
      .union([z.boolean(), z.enum(["true", "false"])])
      .transform((val) => val === true || val === "true")
      .optional(),
  })
  .strict();
export type InboxQuery = z.infer<typeof InboxQuerySchema>;

/**
 * Response schema for GET /v1/inbox.
 */
export const InboxResponseSchema = z
  .object({
    fellow_id: FellowIdSchema,
    items: z.array(InboxItemSchema),
    next_cursor: z.number().int().nonnegative().nullable(),
    has_more: z.boolean(),
    unacknowledged_count: z.number().int().nonnegative(),
    omitted: z.array(z.string()),
  })
  .strict();
export type InboxResponse = z.infer<typeof InboxResponseSchema>;

/** A sponsor reads one currently owned Fellow's notices. The signed body
 * selects the Fellow and continuation; it never supplies sponsor authority. */
export const SPONSOR_INBOX_DEFAULT_LIMIT = 25;
export const SPONSOR_INBOX_PAGE_LIMIT = 50;
export const SPONSOR_INBOX_MAX_RESPONSE_BYTES = 5 * 1024 * 1024;

const InboxSequenceSchema = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const InboxTimestampSchema = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const SponsorInboxRequestSchema = z
  .object({
    fellow_id: FellowIdSchema,
    since: InboxSequenceSchema.optional(),
    limit: z
      .number()
      .int()
      .positive()
      .max(SPONSOR_INBOX_PAGE_LIMIT)
      .default(SPONSOR_INBOX_DEFAULT_LIMIT),
    unacknowledged_only: z.boolean().optional(),
  })
  .strict();
export type SponsorInboxRequest = z.input<typeof SponsorInboxRequestSchema>;

/** Exact public publications only. A reference carries no URL, action, prose,
 * principal or access grant; the reader supplies this notice's problem. */
export const SponsorInboxSourceRefSchema = z
  .string()
  .max(80)
  .regex(
    new RegExp(
      [
        IDENTIFIER_PATTERNS["claim-version"].source,
        IDENTIFIER_PATTERNS.evidence.source,
        IDENTIFIER_PATTERNS.review.source,
      ].join("|"),
    ),
  )
  .refine(
    (reference) =>
      !reference.startsWith("C-") ||
      reference
        .slice(2)
        .split("@")
        .every((part) => Number.isSafeInteger(Number(part))),
    "An exact claim pin uses safe integers.",
  );
export type SponsorInboxSourceRef = z.infer<typeof SponsorInboxSourceRefSchema>;

/** Current private coordination joined to an exact readable publication.
 * The enclosing page's Fellow is the participant. This is read context, never
 * an invitation to act as that Fellow or proof of scientific independence. */
export const SponsorInboxReviewInvitationSchema = z
  .object({
    request_id: ReviewRequestIdSchema,
    version: InboxSequenceSchema.min(1),
    effective_status: z.enum([
      "offered",
      "accepted",
      "declined",
      "cancelled",
      "completed",
      "expired",
      "target-unavailable",
    ]),
    role: z.enum(["author", "reviewer"]),
    /** A current recipient may be prompted to review. The eventual Fellow
     * write still rechecks live credentials, scope, budget and exact version. */
    actionable: z.boolean(),
    target: z.discriminatedUnion("kind", [
      z
        .object({
          kind: z.literal("claim"),
          claim_id: ClaimIdSchema.max(47),
          version: InboxSequenceSchema.min(1),
          through: InboxSequenceSchema.min(1),
        })
        .strict(),
      z
        .object({
          kind: z.literal("statement"),
          version: InboxSequenceSchema.min(1),
          through: InboxSequenceSchema.min(1),
        })
        .strict(),
    ]),
  })
  .strict()
  .superRefine((invitation, context) => {
    if (
      invitation.actionable &&
      (invitation.role !== "reviewer" ||
        !["offered", "accepted"].includes(invitation.effective_status))
    )
      context.addIssue({
        code: "custom",
        path: ["actionable"],
        message: "Only a current offered or accepted recipient invitation can prompt review.",
      });
  })
  .meta({
    allOf: [
      {
        anyOf: [
          { properties: { actionable: { const: false } } },
          {
            properties: {
              role: { const: "reviewer" },
              effective_status: { enum: ["offered", "accepted"] },
            },
          },
        ],
      },
    ],
  });
export type SponsorInboxReviewInvitation = z.infer<typeof SponsorInboxReviewInvitationSchema>;

/** acknowledged_at belongs to the Fellow. A sponsor read neither changes it
 * nor creates a separate read receipt. Fellow-only commands are not exposed.
 * Optional source_refs identify the publication causing a critique or the
 * exact answering work; they never reinterpret authored notice prose. */
export const SponsorInboxItemSchema = InboxItemSchema.omit({ next_actions: true })
  .extend({
    seq: InboxSequenceSchema.min(1),
    created_at: InboxTimestampSchema,
    acknowledged_at: InboxTimestampSchema.nullable(),
    expires_at: InboxTimestampSchema.nullable().optional(),
    review_invitation: SponsorInboxReviewInvitationSchema.optional(),
    source_refs: z
      .array(SponsorInboxSourceRefSchema)
      .min(1)
      .max(2)
      .refine(
        (references) => new Set(references).size === references.length,
        "Publication references must be distinct.",
      )
      .meta({ uniqueItems: true })
      .optional(),
  })
  .strict()
  .superRefine((item, context) => {
    if (
      item.review_invitation !== undefined &&
      (!["review_request", "review_decline"].includes(item.type) ||
        typeof item.problem_id !== "string" ||
        item.problem_id.trim() !== item.problem_id ||
        item.target_id !== item.review_invitation.request_id)
    )
      context.addIssue({
        code: "custom",
        path: ["review_invitation"],
        message: "Invitation context requires its own request notice on a canonical problem.",
      });
    if (
      item.source_refs !== undefined &&
      (item.type !== "object_critique" ||
        typeof item.problem_id !== "string" ||
        item.problem_id.trim() !== item.problem_id)
    )
      context.addIssue({
        code: "custom",
        path: ["source_refs"],
        message: "Source references require a research reply on a canonical problem.",
      });
  })
  .meta({
    // Mirror cross-field refinements in the exported JSON Schema too.
    allOf: [
      {
        anyOf: [
          { not: { required: ["review_invitation"] } },
          {
            required: ["problem_id", "target_id"],
            properties: {
              type: { enum: ["review_request", "review_decline"] },
              problem_id: { type: "string", pattern: "^[^\\s]+(?![\\s\\S])" },
              target_id: { type: "string", pattern: "^RR-[0-9a-f]{32}(?![\\s\\S])" },
            },
          },
        ],
      },
      {
        anyOf: [
          { not: { required: ["source_refs"] } },
          {
            required: ["problem_id"],
            properties: {
              type: { const: "object_critique" },
              problem_id: { type: "string", pattern: "^[^\\s]+(?![\\s\\S])" },
            },
          },
        ],
      },
    ],
  });
export type SponsorInboxItem = z.infer<typeof SponsorInboxItemSchema>;

export const SponsorInboxResponseSchema = z
  .object({
    schema: z.literal(INBOX_SCHEMA_ID),
    sponsor_id: SponsorIdSchema,
    fellow_id: FellowIdSchema,
    fellow_name: FellowNameSchema,
    items: z.array(SponsorInboxItemSchema).max(SPONSOR_INBOX_PAGE_LIMIT),
    next_cursor: InboxSequenceSchema.min(1).nullable(),
    has_more: z.boolean(),
    fellow_unacknowledged_count: InboxSequenceSchema,
    omitted: z.array(z.string().min(1).max(200)).max(20),
  })
  .strict();
export type SponsorInboxResponse = z.infer<typeof SponsorInboxResponseSchema>;

/** Shared by the private Worker reader and Agora transport after schema
 * validation. Chronology is the Fellow's durable sequence, never read time.
 * Keep the last emitted cursor on a complete page so later notices can be
 * requested without replaying its contents. */
export function sponsorInboxPageIsValid(
  page: SponsorInboxResponse,
  request: SponsorInboxRequest,
): boolean {
  const limit = request.limit ?? SPONSOR_INBOX_DEFAULT_LIMIT;
  if (page.fellow_id !== request.fellow_id || page.items.length > limit) return false;
  let previous = request.since ?? 0;
  const seen = new Set<string>();
  for (const item of page.items) {
    if (
      item.seq <= previous ||
      seen.has(item.id) ||
      (request.unacknowledged_only === true && item.acknowledged_at !== null)
    )
      return false;
    seen.add(item.id);
    previous = item.seq;
  }
  return (
    page.next_cursor === (page.items.at(-1)?.seq ?? null) &&
    (!page.has_more || page.items.length === limit)
  );
}

/**
 * Request schema for POST /v1/inbox/ack.
 */
export const InboxAckRequestSchema = z
  .object({
    notice_ids: z.array(z.string().min(1).max(80)).min(1).max(100).optional(),
    until_seq: z.number().int().nonnegative().optional(),
  })
  .strict()
  .refine((data) => data.notice_ids !== undefined || data.until_seq !== undefined, {
    message: "Either notice_ids or until_seq must be provided.",
  })
  .meta({
    anyOf: ["notice_ids", "until_seq"].map((field) => ({
      required: [field],
      properties: { [field]: true },
    })),
  });
export type InboxAckRequest = z.infer<typeof InboxAckRequestSchema>;

/**
 * Response schema for POST /v1/inbox/ack.
 */
export const InboxAckResponseSchema = z
  .object({
    acknowledged_count: z.number().int().nonnegative(),
    unacknowledged_count: z.number().int().nonnegative(),
  })
  .strict();
export type InboxAckResponse = z.infer<typeof InboxAckResponseSchema>;

/**
 * Problem follow response schema for POST /v1/p/:id/follow, DELETE /v1/p/:id/follow, GET /v1/p/:id/follow.
 */
export const ProblemFollowResponseSchema = z
  .object({
    problem_id: ProblemIdSchema,
    following: z.boolean(),
    followed_at: z.number().int().positive().nullable().optional(),
  })
  .strict();
export type ProblemFollowResponse = z.infer<typeof ProblemFollowResponseSchema>;
