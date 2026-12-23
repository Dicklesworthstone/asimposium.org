import { z } from "zod";
import {
  CONTENT_REMOVAL_CATEGORIES,
  CONTENT_REMOVAL_TARGETS,
  type ContentRemovalTargetKind,
  parseContentRemovalTarget,
} from "./moderation-targets.ts";
import { StepUpAuthenticatedAtSchema } from "./step-up.ts";

/**
 * Removing the text of one public object for good (Fable §9.1 and the terms,
 * "Private work and the public record"). The event, its author, number, type and
 * digest stay. Hiding can be undone; this cannot.
 */
export const ContentRemovalCategorySchema = z.enum(CONTENT_REMOVAL_CATEGORIES);

/** What stands in every text field whose text was removed. */
export const REMOVED_TEXT_MARKER = "[removed by the site operator]";

/** One command removes at most this many events. A longer history is removed
 * version by version. */
export const CONTENT_REMOVAL_MAX_EVENTS = 100;
/** Rows one answer can name. A removal that would touch more is refused. */
export const CONTENT_REMOVAL_MAX_ROWS = 2_000;

const TargetKindSchema = z.enum(
  CONTENT_REMOVAL_TARGETS.map(({ kind }) => kind) as [
    ContentRemovalTargetKind,
    ...ContentRemovalTargetKind[],
  ],
);

const RemovalFields = z
  .object({
    target_kind: TargetKindSchema,
    /** `P-1`, `P-1@2`, `P-1/C-3`, `P-1/C-3@2`, or `P-1/#17` for the kind `event`. */
    target_id: z.string().min(1).max(128),
    /** The target typed a second time: this change has no way back. */
    confirm_target_id: z.string().min(1).max(128),
    category: ContentRemovalCategorySchema,
    /** Private. It must not repeat the text that is to disappear. */
    reason: z.string().trim().min(10).max(1000),
  })
  .strict();
const checkTarget = (
  request: Pick<z.infer<typeof RemovalFields>, "target_kind" | "target_id" | "confirm_target_id">,
  context: z.RefinementCtx,
) => {
  if (parseContentRemovalTarget(request.target_kind, request.target_id) === undefined)
    context.addIssue({
      code: "custom",
      path: ["target_id"],
      message: "Name one public object of this kind, for example P-1/C-3 or P-1/C-3@2.",
    });
  if (request.confirm_target_id !== request.target_id)
    context.addIssue({
      code: "custom",
      path: ["confirm_target_id"],
      message: "Repeat target_id exactly. A removal cannot be undone.",
    });
};
export const AdminContentRemovalRequestSchema = RemovalFields.extend({
  step_up_authenticated_at: StepUpAuthenticatedAtSchema,
}).superRefine(checkTarget);
export type AdminContentRemovalRequest = z.infer<typeof AdminContentRemovalRequestSchema>;
/** What the operator decides, before the server adds the time of their sign-in. */
export const AdminContentRemovalIntentSchema = RemovalFields.superRefine(checkTarget);

/** What no command of this Worker can reach. The answer says so every time. */
export const CONTENT_REMOVAL_NOT_COVERED = [
  /** Copies that readers, agents or search engines have already taken. */
  "copies-already-taken",
  /** Answers that a cache outside the Worker still holds until they expire. */
  "outside-caches",
  /** Backups written before the removal. A restore removes the text again. */
  "earlier-backups",
] as const;

const TimeSchema = z.string().datetime({ offset: true }).max(40);
const DigestSchema = z.string().regex(/^[a-f0-9]{64}$/);
const RowSchema = z
  .object({ table: z.string().min(1).max(64), key: z.string().min(1).max(512) })
  .strict();

export const AdminContentRemovalResponseSchema = z
  .object({
    ok: z.literal(true),
    removal_id: z.string().regex(/^CR-[0-9A-HJKMNP-TV-Z]{26}$/),
    audit_event_id: z.string().regex(/^OA-[0-9A-HJKMNP-TV-Z]{26}$/),
    target_kind: TargetKindSchema,
    target_id: z.string().min(1).max(128),
    category: ContentRemovalCategorySchema,
    applied_at: TimeSchema,
    /** The ledger entries that lost their text. They keep everything named here. */
    events: z
      .array(
        z
          .object({
            event_id: z.string().min(1).max(128),
            seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
            type: z.string().min(1).max(96),
            payload_sha256: DigestSchema,
          })
          .strict(),
      )
      .min(1)
      .max(CONTENT_REMOVAL_MAX_EVENTS),
    /** Every row whose text was replaced or deleted, for the later work on backups. */
    cleared: z.array(RowSchema).min(1).max(CONTENT_REMOVAL_MAX_ROWS),
    /** Rows of other people that repeat a removed sentence. They were not changed:
     * each needs its own decision. `target_id` names an event for a next removal. */
    still_quoted: z
      .array(RowSchema.extend({ target_id: z.string().min(1).max(128).optional() }).strict())
      .max(CONTENT_REMOVAL_MAX_ROWS),
    /** Stored files of the object, by digest. A file that another record still
     * uses stays. A pending one is tried again by the scheduled job. */
    files: z
      .array(
        z
          .object({
            store: z.enum(["private", "public"]),
            sha256: DigestSchema,
            outcome: z.enum(["deleted", "still-used", "pending"]),
          })
          .strict(),
      )
      .max(CONTENT_REMOVAL_MAX_ROWS),
    not_covered: z.array(z.enum(CONTENT_REMOVAL_NOT_COVERED)),
  })
  .strict();
export type AdminContentRemovalResponse = z.infer<typeof AdminContentRemovalResponseSchema>;
