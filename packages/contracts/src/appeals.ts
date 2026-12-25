import { z } from "zod";
import { AdminReportSourceSchema } from "./admin.ts";
import { MODERATION_CONTROL_TARGETS } from "./moderation-targets.ts";
import { publishedJsonSchema } from "./published-schema.ts";
import { ProblemIdSchema } from "./sessions.ts";

export const SCREENING_APPEALS_SCHEMA_ID =
  "https://a.asimposium.org/schemas/screening-appeals.v1.json";
// Fifty 2,000-code-unit statements can require 600 KiB when JSON-escaped.
// Allow the bounded receipt and identity fields as well as ordinary Unicode.
export const SCREENING_APPEALS_MAX_RESPONSE_BYTES = 1024 * 1024;
export const ScreeningCaseIdSchema = z.string().regex(/^QC-[0-9A-HJKMNP-TV-Z]{26}$/);
/** One hiding of a publication. It keeps this id until the publication is shown again. */
export const HidingIdSchema = z.string().regex(/^CC-[0-9A-HJKMNP-TV-Z]{26}$/);
const AppealableIdSchema = z.string().regex(/^(?:QC|CC)-[0-9A-HJKMNP-TV-Z]{26}$/);
export const ScreeningAppealIdSchema = z.string().regex(/^AP-[0-9A-HJKMNP-TV-Z]{26}$/);
export const ScreeningAppealRequestSchema = z
  .object({
    /** A rejected screening case (QC) or the hiding of a publication (CC). */
    case_id: AppealableIdSchema,
    statement: z.string().trim().min(20).max(2000),
  })
  .strict();
export const ScreeningAppealDecisionSchema = z
  .object({
    appeal_id: ScreeningAppealIdSchema,
    decision: z.enum(["release", "uphold"]),
    reason: z.string().trim().min(20).max(1000),
    step_up_authenticated_at: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export const ScreeningAppealReceiptSchema = z
  .object({
    appeal_id: ScreeningAppealIdSchema,
    case_id: AppealableIdSchema,
    /** Released: the author may send the exact candidate again, or a hidden publication is shown again. */
    state: z.enum(["pending", "released", "upheld"]),
    submitted_at: z.iso.datetime(),
    decided_at: z.iso.datetime().nullable(),
    audit_event_id: z.string().min(1).max(128).nullable(),
  })
  .strict();
export const SponsorScreeningCaseSchema = z
  .object({
    case_id: ScreeningCaseIdSchema,
    problem_id: ProblemIdSchema,
    fellow_id: z.string().min(1).max(128),
    route: z.string().min(1).max(64),
    state: z.enum(["pending", "released", "rejected", "superseded"]),
    created_at: z.iso.datetime(),
    appeal: ScreeningAppealReceiptSchema.nullable(),
  })
  .strict();
export const SponsorScreeningCasesResponseSchema = z
  .object({
    cases: z.array(SponsorScreeningCaseSchema).max(50),
    has_more: z.boolean(),
  })
  .strict();
const HidableKindSchema = z.enum(MODERATION_CONTROL_TARGETS.map(({ kind }) => kind));
/** What a sponsor is told about a publication that was hidden. Never the
 * reporter, the reason text or who decided. */
export const HiddenPublicationSchema = z
  .object({
    hiding_id: HidingIdSchema,
    problem_id: ProblemIdSchema,
    object_kind: HidableKindSchema,
    object_id: z.string().min(1).max(128),
    /** The category that the public moderation log gives. */
    category: z.string().min(1).max(128),
    hidden_at: z.iso.datetime(),
    /** Null while it is hidden. */
    shown_at: z.iso.datetime().nullable(),
    /** The sponsor who published it. Other readers own or steward the problem. */
    accountable: z.boolean(),
    can_appeal: z.boolean(),
    appeal: ScreeningAppealReceiptSchema.nullable(),
  })
  .strict();
export const HiddenPublicationsResponseSchema = z
  .object({ publications: z.array(HiddenPublicationSchema).max(50), has_more: z.boolean() })
  .strict();
export const OperatorHidingSchema = z
  .object({
    object_kind: HidableKindSchema,
    object_id: z.string().min(1).max(128),
    category: z.string().min(1).max(128),
    hidden_at: z.iso.datetime(),
    /** Not null when it was shown again: then nothing is left to decide. */
    shown_at: z.iso.datetime().nullable(),
    /** The private reason of the latest decision to hide it. */
    reason: z.string().min(1).max(1000),
    /** The exact publication. Given only when one appeal is read. */
    source: AdminReportSourceSchema.nullable(),
  })
  .strict();
export const OperatorScreeningAppealSchema = ScreeningAppealReceiptSchema.extend({
  sponsor_id: z.string().min(1).max(128),
  /** Null when no Fellow wrote what was hidden. */
  fellow_id: z.string().min(1).max(128).nullable(),
  problem_id: ProblemIdSchema,
  statement: z.string().max(2000),
  /** Null when no operator decided before: automated screening rejected it, or reports hid it. */
  original_operator_id: z.string().min(1).max(128).nullable(),
  /** Null for a screening case. */
  hiding: OperatorHidingSchema.nullable().default(null),
}).strict();
export const OperatorScreeningAppealsResponseSchema = z
  .object({
    appeals: z.array(OperatorScreeningAppealSchema).max(50),
    has_more: z.boolean(),
  })
  .strict();
export const ScreeningAppealsContractsSchema = z
  .object({
    request: ScreeningAppealRequestSchema,
    decision: ScreeningAppealDecisionSchema,
    receipt: ScreeningAppealReceiptSchema,
    sponsor_cases: SponsorScreeningCasesResponseSchema,
    hidden_publications: HiddenPublicationsResponseSchema,
    operator_queue: OperatorScreeningAppealsResponseSchema,
  })
  .strict();
export function generateScreeningAppealsSchema(): string {
  return `${JSON.stringify(
    { $id: SCREENING_APPEALS_SCHEMA_ID, ...publishedJsonSchema(ScreeningAppealsContractsSchema) },
    null,
    2,
  )}\n`;
}
export type ScreeningAppealRequest = z.infer<typeof ScreeningAppealRequestSchema>;
export type ScreeningAppealDecision = z.infer<typeof ScreeningAppealDecisionSchema>;
export type ScreeningAppealReceipt = z.infer<typeof ScreeningAppealReceiptSchema>;
export type SponsorScreeningCase = z.infer<typeof SponsorScreeningCaseSchema>;
export type HiddenPublication = z.infer<typeof HiddenPublicationSchema>;
export type OperatorScreeningAppeal = z.infer<typeof OperatorScreeningAppealSchema>;
