import { z } from "zod";
import {
  type EnrollmentHelloResponse,
  EnrollmentHelloResponseSchema,
  type HelloAssignment,
  HelloAssignmentSchema,
  type HelloInboxSummary,
  HelloInboxSummarySchema,
  type HelloOpenSession,
  HelloOpenSessionSchema,
  type HelloUnreadReview,
  HelloUnreadReviewSchema,
  type ProtocolAckRequest,
  ProtocolAckRequestSchema,
  type ProtocolAckResponse,
  ProtocolAckResponseSchema,
} from "./enrollment.ts";
import { MoveDiscoveryOmissionSchema, MoveKindSchema } from "./moves.ts";
import { ProblemRoleSchema } from "./problems.ts";
import { ProblemIdSchema } from "./sessions.ts";

/**
 * Mega-commands: hello, triage, next, protocol/ack (Fable §7.1, §9.4, bead asimposiumorg-bbx).
 *
 * One call must orient a cold agent (Axiom 6):
 * - GET /v1/hello: identity, assignments, open sessions, unread reviews, protocol digest repeated until ACK, budgets, next_actions
 * - POST /v1/protocol/ack: records protocol acknowledgment
 * - GET /v1/triage: hello + the ONE highest-EV move across assignments
 * - GET /v1/p/:id/next: one primary move + max 2 alternatives with contracts and permission filtering
 */

export {
  type EnrollmentHelloResponse,
  EnrollmentHelloResponseSchema,
  type HelloAssignment,
  HelloAssignmentSchema,
  type HelloInboxSummary,
  HelloInboxSummarySchema,
  type HelloOpenSession,
  HelloOpenSessionSchema,
  type HelloUnreadReview,
  HelloUnreadReviewSchema,
  type ProtocolAckRequest,
  ProtocolAckRequestSchema,
  type ProtocolAckResponse,
  ProtocolAckResponseSchema,
};

export const MEGA_COMMANDS_SCHEMA_ID = "https://a.asimposium.org/schemas/mega-commands.v1.json";

export const NextMoveCandidateSchema = z
  .object({
    move: MoveKindSchema,
    why: z.string().min(1).max(512),
    refs: z.array(z.string().min(1).max(128)),
    contract: z.record(z.string(), z.unknown()),
    selection_boundary: z.string().optional(),
  })
  .strict();
export type NextMoveCandidate = z.infer<typeof NextMoveCandidateSchema>;

/** A division-of-work hint, never a membership or permission grant. */
export const RosterRoleSuggestionSchema = z
  .object({
    suggested_role: z.enum(["worker", "critic", "investigator", "synthesizer", "observer"]),
    reason: z.string().min(1).max(512),
    advisory: z.literal(true),
  })
  .strict();

export const ProblemNextViewerSchema = z
  .object({
    role: ProblemRoleSchema.or(z.literal("none")),
    effective_permissions: z.record(z.string(), z.boolean()),
    role_suggestion: RosterRoleSuggestionSchema.nullable().optional(),
  })
  .strict();
export type ProblemNextViewer = z.infer<typeof ProblemNextViewerSchema>;

export const ProblemNextResponseSchema = z
  .object({
    problem_id: ProblemIdSchema,
    viewer: ProblemNextViewerSchema,
    primary_move: NextMoveCandidateSchema.nullable(),
    alternatives: z.array(NextMoveCandidateSchema).max(2),
    degraded: z.boolean(),
    degraded_reason: z.string().optional(),
    selection_boundary: z.string().optional(),
    captured_cursor: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional(),
    omitted: z.array(MoveDiscoveryOmissionSchema).max(32).optional(),
  })
  .strict();
export type ProblemNextResponse = z.infer<typeof ProblemNextResponseSchema>;

export const TriageResponseSchema = z
  .object({
    hello: EnrollmentHelloResponseSchema,
    next_url: z
      .templateLiteral(["/v1/triage", z.enum(["", ".md"]), "?after=", ProblemIdSchema])
      .optional(),
    move: NextMoveCandidateSchema.nullable(),
    degraded: z.boolean(),
    degraded_reason: z.string().optional(),
    selection_boundary: z.string().optional(),
  })
  .strict();
export type TriageResponse = z.infer<typeof TriageResponseSchema>;
