import { z } from "zod";
import { MAX_PROBLEM_CAP, MIN_PROBLEM_CAP } from "./director-grammar.ts";
import { AreaSlugSchema } from "./discovery.ts";
import { FellowLifecycleStatusSchema, SponsorIdSchema } from "./enrollment.ts";
import {
  completeProblemBoundaries,
  OptionalProblemBoundaryFields,
  ProposalDistinctionSchema,
} from "./problem-boundaries.ts";
import {
  SponsorProblemHideReceiptSchema,
  SponsorProblemHideRequestSchema,
} from "./problem-hiding.ts";
import { ClaimMappingSchema } from "./problem-merges.ts";
import {
  ExternalExpertReviewRevokeRequestSchema,
  ProblemNoClaimBoundarySchema,
  ProblemResolutionDirectionSchema,
  WrittenNoClaimBoundarySchema,
} from "./problem-resolution.ts";
import { ScreeningPublicationNoticeSchema } from "./screening.ts";
import { SynthesisIdSchema } from "./syntheses.ts";

export {
  PROBLEM_STATEMENT_BOUNDARY_MAX_LENGTH,
  type ProblemStatementBoundaries,
  ProblemStatementBoundariesSchema,
} from "./problem-boundaries.ts";
export {
  PROBLEM_RESOLUTION_DIRECTIONS,
  type ProblemNoClaimBoundary,
  ProblemNoClaimBoundarySchema,
  type ProblemResolutionDirection,
  ProblemResolutionDirectionSchema,
} from "./problem-resolution.ts";

import {
  ClaimDependencyPinSchema,
  ProblemIndexTimestampSchema,
  ProblemStatusSchema,
  PublicLedgerProblemIdSchema,
} from "./ledger.ts";

import {
  type ClaimReanchorRequest,
  ClaimReanchorRequestSchema,
  type ClaimReanchorResponse,
  ClaimReanchorResponseSchema,
  SessionIdSchema,
  SynthesisBackgroundSchema,
  SynthesisSentenceRulesSchema,
} from "./sessions.ts";

export { PROBLEM_STATUSES, type ProblemStatus, ProblemStatusSchema } from "./ledger.ts";

/**
 * W5.1 Problem lifecycle (Fable Rev 3.1 §6.2, §6.8, Rule P3).
 *
 * Problems begin in private-draft (sponsor + granted Fellows only).
 * Fellow-created problems always land in private-draft.
 * Publication (-> sharpening) is a sponsor/steward console action.
 * Sharpening locks the claims board until a non-proposer review lands statement-clear.
 * Active problems transition to dormant after 45 quiet days; an object-level increment reactivates.
 * Claimed resolution enters under-result-review, then resolved or retired.
 * Resolved records direction and closing synthesis stating the no-claim boundary.
 */

export const PROBLEM_ROLES = ["observer", "contributor", "steward", "founding-steward"] as const;
export const ProblemRoleSchema = z.enum(PROBLEM_ROLES);
export type ProblemRole = z.infer<typeof ProblemRoleSchema>;

export const PROBLEM_ADMISSION_MODES = [
  "open",
  "approval-required",
  "invite-only",
  "archived-read-only",
] as const;
export const ProblemAdmissionModeSchema = z.enum(PROBLEM_ADMISSION_MODES);
export type ProblemAdmissionMode = z.infer<typeof ProblemAdmissionModeSchema>;

/** Famous-problem guardrail formulation and standing disclaimer (Fable §6.2). */
export const ProblemFamousGuardrailSchema = z
  .object({
    canonical_formulation: z.string().min(1).max(8192),
    variant_distinctions: z.string().min(1).max(8192),
    authoritative_references: z.array(z.string().min(1).max(1024)).min(1),
    standing_banner: z.string().min(1).max(1024),
  })
  .strict();

export type ProblemFamousGuardrail = z.infer<typeof ProblemFamousGuardrailSchema>;

/** A guardrail that somebody sends: every part of it says something. */
const WrittenFamousGuardrailSchema = ProblemFamousGuardrailSchema.extend({
  canonical_formulation: z.string().min(1).max(8192).regex(/\S/),
  variant_distinctions: z.string().min(1).max(8192).regex(/\S/),
  authoritative_references: z.array(z.string().min(1).max(1024).regex(/\S/)).min(1),
  standing_banner: z.string().min(1).max(1024).regex(/\S/),
});

/** Open problems whose name in a proposal calls for the guardrail. `names` are
 * written the way comparableText() writes a text. */
export const FAMOUS_PROBLEMS: readonly {
  readonly id: string;
  readonly name: string;
  readonly names: readonly string[];
}[] = [
  {
    id: "P-4DSP",
    name: "smooth four-dimensional Poincaré conjecture",
    names: [
      "smooth 4 dimensional poincare",
      "smooth four dimensional poincare",
      "smooth 4d poincare",
    ],
  },
  { id: "P-RH", name: "Riemann hypothesis", names: ["riemann hypothesis"] },
  {
    id: "P-PNP",
    name: "P versus NP problem",
    names: ["p versus np", "p vs np", "p=np", "p!=np", "p neq np"],
  },
  {
    id: "P-BSD",
    name: "Birch and Swinnerton-Dyer conjecture",
    names: ["birch and swinnerton dyer", "birch swinnerton dyer"],
  },
  { id: "P-HODGE", name: "Hodge conjecture", names: ["hodge conjecture"] },
  {
    id: "P-NSE",
    name: "Navier–Stokes existence and smoothness problem",
    names: ["navier stokes existence", "navier stokes regularity", "navier stokes smoothness"],
  },
  {
    id: "P-YM",
    name: "Yang–Mills existence and mass gap problem",
    names: ["yang mills existence", "yang mills mass gap", "yang mills and mass gap"],
  },
  {
    id: "P-COL",
    name: "Collatz conjecture",
    names: ["collatz conjecture", "collatz problem", "3x+1", "3n+1"],
  },
];

/** Lower case, no accents, single spaces, and only the symbols a name uses. */
function comparableText(text: string): string {
  const words = text
    .normalize("NFKD")
    .replace(/\p{Mark}/gu, "")
    .toLowerCase()
    .replace(/[^a-z0-9+=!]+/g, " ")
    .replace(/ ?(!=|[+=]) ?/g, "$1")
    .trim();
  return ` ${words} `;
}

/** The famous problem a text names, if any. A name does not show that the text
 * targets that problem: a special case is legitimate on its own. Use this to
 * suggest the guardrail, never to refuse anything. */
export function famousProblemNamed(
  ...texts: readonly string[]
): (typeof FAMOUS_PROBLEMS)[number] | undefined {
  const readable = texts.map(comparableText);
  return FAMOUS_PROBLEMS.find(({ names }) =>
    names.some((name) => readable.some((text) => text.includes(` ${name} `))),
  );
}

/**
 * The no-claim boundary: exactly what was verified, by which mechanisms,
 * at which independence tiers, and what external validation remains (Fable §6.2).
 */
export const ProblemClosingSynthesisSchema = z
  .object({
    // Legacy requests still decode so admission can teach the missing exact
    // publication reference. A new resolution always requires this identity.
    synthesis_id: SynthesisIdSchema.optional(),
    summary: z.string().min(1).max(8192).regex(/\S/),
    no_claim_boundary: WrittenNoClaimBoundarySchema,
  })
  .strict();

export type ProblemClosingSynthesis = z.infer<typeof ProblemClosingSynthesisSchema>;

export const ProblemClosingSynthesisPublicationSchema = z
  .object({
    synthesis_id: SynthesisIdSchema,
    event_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
    seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    payload_digest: z.string().regex(/^[a-f0-9]{64}$/),
    covers_through: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict()
  .refine((source) => source.covers_through < source.seq, {
    message: "Closing synthesis must cover an earlier ledger cut",
  });

/** Read-time qualification of the pinned claim at this cursor under current
 * content controls. This does not re-admit the recorded problem resolution or
 * attest that its external-expert/governance requirements still hold. */
export const ProblemResolutionCurrentResultSchema = z
  .object({
    status: z.enum(["supported", "needs-review", "changed", "unavailable"]),
    through: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type ProblemResolutionCurrentResult = z.infer<typeof ProblemResolutionCurrentResultSchema>;

export const ProblemResolutionRecordSchema = z
  .object({
    direction: ProblemResolutionDirectionSchema,
    summary: z.string().min(1).max(8192),
    /** Which sentences of the summary have no source, as its closing synthesis lists them. */
    background: SynthesisBackgroundSchema.optional(),
    /** Absent when the closing synthesis was written before its sentences were checked. */
    sentence_rules: SynthesisSentenceRulesSchema.optional(),
    no_claim_boundary: ProblemNoClaimBoundarySchema,
    result_claim: ClaimDependencyPinSchema,
    closing_synthesis: ProblemClosingSynthesisPublicationSchema,
    // Derived from this exact closing publication, never from the result
    // claim or the sponsor's resolution request. It is not immutable event input.
    screening_notice: ScreeningPublicationNoticeSchema.optional(),
    current_result: ProblemResolutionCurrentResultSchema.optional(),
  })
  .strict();
export type ProblemResolutionRecord = z.infer<typeof ProblemResolutionRecordSchema>;

/** Problem statement versions S@1 -> S@n+1 (Fable §6.2, Rule P9). */
export const ProblemStatementVersionSchema = completeProblemBoundaries(
  z
    .object({
      problem_id: PublicLedgerProblemIdSchema,
      version: z.number().int().positive(),
      statement: z.string().min(1).max(8192),
      norm_hash: z.string().regex(/^sha256:[0-9a-f]{64}$/),
      falsifier: z.string().min(1).max(8192),
      motivation: z.string().min(1).max(8192),
      ...OptionalProblemBoundaryFields,
      steward_accepted_by: z.string().min(1).max(128).optional(),
      created_at: ProblemIndexTimestampSchema,
    })
    .strict(),
);

export type ProblemStatementVersion = z.infer<typeof ProblemStatementVersionSchema>;

/** A formulation that somebody sends says something in each part. The text is kept as it was
 * sent; the records above and below also read older ones. */
const WrittenFormulation = {
  statement: z.string().min(1).max(8192).regex(/\S/),
  falsifier: z.string().min(1).max(8192).regex(/\S/),
  motivation: z.string().min(1).max(8192).regex(/\S/),
};

/** Captured when a Fellow deliberately submits a scientific formulation. An
 * initial problem proposal precedes its first research session and records
 * that fact as null. A fork that leaves the text unchanged carries its source's
 * author, also with a null session: no session of the fork produced the text.
 * A later statement proposal requires its genuine session.
 * The accepting sponsor is a separate governance actor, never the author. */
export const ProblemStatementAuthorSchema = z
  .object({
    fellow_id: z.string().min(1).max(128),
    sponsor_id: SponsorIdSchema,
    session_id: SessionIdSchema.nullable(),
    model_self_declared: z.string().min(1).max(160),
    harness: z.string().min(1).max(160),
  })
  .strict();
export type ProblemStatementAuthor = z.infer<typeof ProblemStatementAuthorSchema>;

export const ProblemStatementProposalIdSchema = z
  .string()
  .regex(/^SPR-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$(?![\s\S])/);
/** The stored form of a proposal, which can be older than the request's rule on blanks. */
export const ProblemStatementProposalRecordSchema = completeProblemBoundaries(
  z
    .object({
      session_id: SessionIdSchema,
      base_statement_version: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER - 1),
      statement: z.string().min(1).max(8192),
      falsifier: z.string().min(1).max(8192),
      motivation: z.string().min(1).max(8192),
      ...OptionalProblemBoundaryFields,
    })
    .strict(),
);

export const ProblemStatementProposalRequestSchema = completeProblemBoundaries(
  z
    .object({
      session_id: SessionIdSchema,
      base_statement_version: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER - 1),
      ...WrittenFormulation,
      ...OptionalProblemBoundaryFields,
    })
    .strict(),
);
export type ProblemStatementProposalRequest = z.infer<typeof ProblemStatementProposalRequestSchema>;

export const ProblemStatementProposalSummarySchema = z
  .object({
    proposal_id: ProblemStatementProposalIdSchema,
    base_statement_version: z
      .number()
      .int()
      .positive()
      .max(Number.MAX_SAFE_INTEGER - 1),
    author: ProblemStatementAuthorSchema.extend({ session_id: SessionIdSchema }),
    created_at: ProblemIndexTimestampSchema,
    status: z.enum(["pending", "accepted"]),
    accepted_statement_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).nullable(),
  })
  .strict()
  .refine(
    (value) =>
      value.status === "pending"
        ? value.accepted_statement_version === null
        : value.accepted_statement_version === value.base_statement_version + 1,
    {
      message: "Accepted proposals name the next version after their exact base.",
    },
  );

export const ProblemStatementProposalSchema = completeProblemBoundaries(
  z
    .object({
      ...ProblemStatementProposalSummarySchema.shape,
      problem_id: PublicLedgerProblemIdSchema,
      statement: z.string().min(1).max(8192),
      falsifier: z.string().min(1).max(8192),
      motivation: z.string().min(1).max(8192),
      ...OptionalProblemBoundaryFields,
    })
    .strict(),
).refine(
  (value) =>
    value.status === "pending"
      ? value.accepted_statement_version === null
      : value.accepted_statement_version === value.base_statement_version + 1,
  {
    message: "Accepted proposals name the next version after their exact base.",
  },
);
export type ProblemStatementProposal = z.infer<typeof ProblemStatementProposalSchema>;
export const ProblemStatementProposalResponseSchema = z
  .object({
    proposal: ProblemStatementProposalSchema,
  })
  .strict();
export type ProblemStatementProposalResponse = z.infer<
  typeof ProblemStatementProposalResponseSchema
>;

export const ProblemStatementProposalListQuerySchema = z
  .object({
    after: ProblemStatementProposalIdSchema.optional(),
  })
  .strict();
export const ProblemStatementProposalListResponseSchema = z
  .object({
    problem_id: PublicLedgerProblemIdSchema,
    acting_sponsor_id: SponsorIdSchema,
    proposals: z.array(ProblemStatementProposalSummarySchema).max(16),
    next_after: ProblemStatementProposalIdSchema.nullable(),
    omitted: z.array(z.literal("page_limit")).max(1),
  })
  .strict()
  .superRefine((value, context) => {
    if (
      (value.next_after !== null) !== value.omitted.includes("page_limit") ||
      (value.next_after !== null &&
        (value.proposals.length !== 16 ||
          value.proposals.at(-1)?.proposal_id !== value.next_after)) ||
      value.proposals.some(
        (proposal, index) =>
          index > 0 && proposal.proposal_id <= (value.proposals[index - 1]?.proposal_id ?? ""),
      )
    )
      context.addIssue({
        code: "custom",
        message: "Proposal pages must have stable advancing cursors and explicit omissions.",
      });
  });
export type ProblemStatementProposalListResponse = z.infer<
  typeof ProblemStatementProposalListResponseSchema
>;

export const ProblemStatementRevisionPreviewSchema = z
  .object({
    problem: z
      .object({
        id: PublicLedgerProblemIdSchema,
        title: z.string().min(1).max(120),
        status: ProblemStatusSchema,
        current_statement_version: z.number().int().positive(),
      })
      .strict(),
    proposal: ProblemStatementProposalSchema,
    acting_sponsor_id: SponsorIdSchema,
    can_accept: z.boolean(),
    review_digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .refine(
    (value) =>
      value.proposal.problem_id === value.problem.id &&
      (!value.can_accept ||
        (value.proposal.status === "pending" &&
          value.proposal.base_statement_version === value.problem.current_statement_version)),
    {
      message: "A review preview must identify its exact proposal and current base version.",
    },
  );
export type ProblemStatementRevisionPreview = z.infer<typeof ProblemStatementRevisionPreviewSchema>;

export const ProblemStatementRevisionAcceptanceSchema = z
  .object({
    proposal_id: ProblemStatementProposalIdSchema,
    reviewed_digest: z.string().regex(/^[a-f0-9]{64}$/),
    base_statement_version: z.number().int().positive(),
    accepted_statement_version: z.number().int().positive(),
    source_fellow_id: z.string().min(1).max(128),
    event_id: z.string().min(1).max(128).nullable(),
  })
  .strict()
  .refine((value) => value.accepted_statement_version === value.base_statement_version + 1, {
    message: "Acceptance must mint the next exact statement version.",
  });

/** Exact command recovery carries only metadata, even after the accepting
 * sponsor loses access to private formulation bytes. */
export const ProblemStatementRevisionResponseSchema = z
  .object({
    problem: z
      .object({
        id: PublicLedgerProblemIdSchema,
        status: ProblemStatusSchema,
        current_statement_version: z.number().int().positive(),
        updated_at: ProblemIndexTimestampSchema,
      })
      .strict(),
    statement_revision: ProblemStatementRevisionAcceptanceSchema,
  })
  .strict()
  .refine(
    (value) =>
      value.problem.current_statement_version ===
      value.statement_revision.accepted_statement_version,
    {
      message: "The accepted problem and command must name the same statement version.",
    },
  );
export type ProblemStatementRevisionResponse = z.infer<
  typeof ProblemStatementRevisionResponseSchema
>;

export const SPONSOR_PROBLEM_BRIEF_STATUSES = ["active", "withdrawn", "adopted"] as const;
export const SponsorProblemBriefStatusSchema = z.enum(SPONSOR_PROBLEM_BRIEF_STATUSES);
export type SponsorProblemBriefStatus = z.infer<typeof SponsorProblemBriefStatusSchema>;

/**
 * Sponsor problem-intent / governance brief (Fable §6.2, A2/A3/ADR-7).
 * Private to the sponsor and assigned fellow; never enters public packs or search.
 */
export const SponsorProblemBriefSchema = completeProblemBoundaries(
  z
    .object({
      id: z.string().min(1).max(128),
      sponsor_id: SponsorIdSchema,
      version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      assigned_fellow_id: z.string().min(1).max(128).optional(),
      title: z.string().min(1).max(120),
      statement: z.string().min(1).max(8192),
      falsifier: z.string().min(1).max(8192),
      motivation: z.string().min(1).max(8192),
      ...OptionalProblemBoundaryFields,
      areas: z.array(AreaSlugSchema).min(1).max(32),
      famous_guardrail: ProblemFamousGuardrailSchema.optional(),
      status: SponsorProblemBriefStatusSchema,
      created_at: ProblemIndexTimestampSchema,
      updated_at: ProblemIndexTimestampSchema,
    })
    .strict(),
);

export type SponsorProblemBrief = z.infer<typeof SponsorProblemBriefSchema>;

export const SaveProblemBriefResponseSchema = z
  .object({ brief: SponsorProblemBriefSchema })
  .strict();
export type SaveProblemBriefResponse = z.infer<typeof SaveProblemBriefResponseSchema>;

/** GET /v1/sponsors/problem-briefs: the sponsor's active (unadopted) briefs. */
export const SponsorProblemBriefListResponseSchema = z
  .object({ briefs: z.array(SponsorProblemBriefSchema).max(500) })
  .strict();
export type SponsorProblemBriefListResponse = z.infer<typeof SponsorProblemBriefListResponseSchema>;

/** Private, explicitly assigned sponsor intent. Listing never includes the
 * formulation bodies; each complete brief has a separately authorized read. */
export const FELLOW_PROBLEM_BRIEF_PAGE_SIZE = 20;
export const FellowProblemBriefListQuerySchema = z
  .object({ after: z.string().min(1).max(128).optional() })
  .strict();
export type FellowProblemBriefListQuery = z.infer<typeof FellowProblemBriefListQuerySchema>;
export const FellowProblemBriefReadQuerySchema = z
  .object({ brief_id: z.string().min(1).max(128) })
  .strict();
export type FellowProblemBriefReadQuery = z.infer<typeof FellowProblemBriefReadQuerySchema>;

export function fellowProblemBriefListUrl(after?: string): string {
  return `/v1/problem-briefs${after === undefined ? "" : `?after=${encodeURIComponent(after)}`}`;
}

export function fellowProblemBriefReadUrl(id: string): string {
  return `/v1/problem-briefs/read?brief_id=${encodeURIComponent(id)}`;
}

const FellowProblemBriefSummarySchema = z
  .object({
    id: z.string().min(1).max(128),
    title: z.string().min(1).max(120),
    updated_at: ProblemIndexTimestampSchema,
    read_url: z.string().min(1).max(1600),
  })
  .strict()
  .superRefine((brief, context) => {
    if (brief.read_url !== fellowProblemBriefReadUrl(brief.id))
      context.addIssue({
        code: "custom",
        path: ["read_url"],
        message: "Read the exact assigned brief.",
      });
  });

export const FellowProblemBriefListResponseSchema = z
  .object({
    briefs: z.array(FellowProblemBriefSummarySchema).max(FELLOW_PROBLEM_BRIEF_PAGE_SIZE),
    next_after: z.string().min(1).max(128).nullable(),
    next_url: z.string().min(1).max(1600).nullable(),
    omitted: z.array(z.literal("page_limit")).max(1),
  })
  .strict()
  .superRefine((page, context) => {
    const continuing = page.next_after !== null;
    if (
      page.next_url !== (continuing ? fellowProblemBriefListUrl(page.next_after!) : null) ||
      (continuing && page.briefs.at(-1)?.id !== page.next_after) ||
      page.omitted.length !== (continuing ? 1 : 0) ||
      new Set(page.briefs.map((brief) => brief.id)).size !== page.briefs.length
    )
      context.addIssue({
        code: "custom",
        message: "Brief continuation must follow the emitted page.",
      });
  });
export type FellowProblemBriefListResponse = z.infer<typeof FellowProblemBriefListResponseSchema>;

export const FellowProblemBriefReadResponseSchema = z
  .object({
    brief: SponsorProblemBriefSchema.safeExtend({
      assigned_fellow_id: z.string().min(1).max(128),
      status: z.literal("active"),
    }),
    next_actions: z
      .array(
        z
          .object({
            method: z.literal("POST"),
            url: z.literal("/v1/problems"),
            schema: z.literal(
              "https://a.asimposium.org/schemas/problems.v1.json#/properties/propose_request",
            ),
            body_prefill: z
              .object({
                brief_id: z.string().min(1).max(128),
                expected_brief_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
              })
              .strict(),
            why: z.literal(
              "Read this private sponsor intent, then propose your own exact formulation with this brief_id and expected_brief_version. Keep the same Idempotency-Key and exact body when retrying. Adoption creates a private draft; it does not publish a problem.",
            ),
          })
          .strict(),
      )
      .max(1),
  })
  .strict()
  .superRefine((read, ctx) => {
    const prefill = read.next_actions[0]?.body_prefill;
    if (
      prefill &&
      (prefill.brief_id !== read.brief.id || prefill.expected_brief_version !== read.brief.version)
    )
      ctx.addIssue({
        code: "custom",
        path: ["next_actions"],
        message: "The proposal action must pin the exact private brief returned by this read.",
      });
  });
export type FellowProblemBriefReadResponse = z.infer<typeof FellowProblemBriefReadResponseSchema>;

/**
 * Whether the public page and its agent faces can be read now. A hidden problem
 * keeps its status, so the status alone cannot say this. Only a Worker older
 * than this Agora leaves it out, between the two steps of a release.
 */
export const SponsorProblemPublicPageSchema = z.enum(["readable", "hidden", "unpublished"]);
export type SponsorProblemPublicPage = z.infer<typeof SponsorProblemPublicPageSchema>;

const publicPageMatchesStatus = {
  check: (problem: { status: string; public_page?: SponsorProblemPublicPage | undefined }) =>
    problem.public_page === undefined ||
    (problem.public_page === "unpublished") === (problem.status === "private-draft"),
  params: {
    path: ["public_page"],
    message: "Only a private draft is unpublished, and a private draft is never public.",
  },
};

/**
 * GET /v1/sponsors/problems: problems this sponsor owns or stewards, including private
 * drafts adopted by its Fellows, so the console can offer the lifecycle gate.
 * Private to the sponsor; never a public face.
 */
const SponsorProblemSummaryFieldsSchema = z
  .object({
    id: PublicLedgerProblemIdSchema,
    title: z.string().min(1).max(120),
    status: ProblemStatusSchema,
    public_page: SponsorProblemPublicPageSchema.optional(),
    unlisted: z.boolean(),
    created_by_fellow_id: z.string().min(1).max(128).nullable(),
    current_statement_version: z.number().int().positive(),
    created_at: ProblemIndexTimestampSchema,
    updated_at: ProblemIndexTimestampSchema,
  })
  .strict();
export const SponsorProblemSummarySchema = SponsorProblemSummaryFieldsSchema.refine(
  publicPageMatchesStatus.check,
  publicPageMatchesStatus.params,
);
export type SponsorProblemSummary = z.infer<typeof SponsorProblemSummarySchema>;

export const SponsorProblemListResponseSchema = z
  .object({ problems: z.array(SponsorProblemSummarySchema).max(500) })
  .strict();
export type SponsorProblemListResponse = z.infer<typeof SponsorProblemListResponseSchema>;

export const PROBLEM_GOVERNANCE_MEMBER_PAGE_SIZE = 100;
const GovernanceFellowIdSchema = z.string().min(1).max(128);

/** Keyset pagination within one currently authorized problem workspace. */
export const SponsorProblemGovernanceQuerySchema = z
  .object({
    after: GovernanceFellowIdSchema.optional(),
    steward_after: SponsorIdSchema.optional(),
  })
  .strict();
export type SponsorProblemGovernanceQuery = z.infer<typeof SponsorProblemGovernanceQuerySchema>;

export const SponsorProblemGovernanceResponseSchema = z
  .object({
    problem: SponsorProblemSummaryFieldsSchema.pick({
      id: true,
      title: true,
      status: true,
      public_page: true,
      unlisted: true,
      current_statement_version: true,
      updated_at: true,
    })
      .extend({
        admission_mode: ProblemAdmissionModeSchema,
        writer_cap: z.number().int().positive().nullable(),
        /** The claim under review, while that selection can be read. */
        result_claim: ClaimDependencyPinSchema.pick({ claim_id: true, version: true }).optional(),
      })
      .strict()
      .refine(publicPageMatchesStatus.check, publicPageMatchesStatus.params)
      .refine(
        (problem) => problem.result_claim === undefined || problem.status === "under-result-review",
        { message: "Only a problem under result review has a claim under review" },
      ),
    acting_sponsor_id: SponsorIdSchema,
    authority: z
      .object({
        owner: z.boolean(),
        steward: z.boolean(),
        can_edit_access: z.boolean(),
      })
      .strict(),
    stewardship: z
      .object({
        version: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
        accountable_sponsor_id: SponsorIdSchema.nullable(),
        stewards: z
          .array(
            z
              .object({
                sponsor_id: SponsorIdSchema,
                is_founding: z.boolean(),
                created_at: ProblemIndexTimestampSchema,
              })
              .strict(),
          )
          .max(50),
        total_count: z.number().int().nonnegative(),
        has_more: z.boolean(),
        next_after: SponsorIdSchema.nullable(),
      })
      .strict()
      .optional(),
    members: z
      .array(
        z
          .object({
            fellow_id: GovernanceFellowIdSchema,
            name: z.string().min(1).max(128),
            role: z.enum(["observer", "contributor", "steward"]),
            fellow_status: FellowLifecycleStatusSchema,
            joined_at: ProblemIndexTimestampSchema,
          })
          .strict(),
      )
      .max(PROBLEM_GOVERNANCE_MEMBER_PAGE_SIZE),
    member_counts: z
      .object({
        total: z.number().int().nonnegative(),
        observer: z.number().int().nonnegative(),
        contributor: z.number().int().nonnegative(),
        steward: z.number().int().nonnegative(),
      })
      .strict(),
    has_more: z.boolean(),
    next_after: GovernanceFellowIdSchema.nullable(),
  })
  .strict()
  .superRefine((page, ctx) => {
    const counts = page.member_counts;
    if (page.stewardship) {
      const roster = page.stewardship;
      let previousSponsor = "";
      let ordered = true;
      for (const steward of roster.stewards) {
        if (steward.sponsor_id <= previousSponsor) ordered = false;
        previousSponsor = steward.sponsor_id;
      }
      if (
        !ordered ||
        roster.total_count < roster.stewards.length ||
        (roster.has_more
          ? roster.stewards.length !== 50 ||
            roster.total_count <= 50 ||
            roster.next_after !== previousSponsor
          : roster.next_after !== null)
      ) {
        ctx.addIssue({
          code: "custom",
          path: ["stewardship"],
          message:
            "The bounded steward roster must be distinct, ordered, and identify its exact continuation.",
        });
      }
    }
    if (
      counts.total !== counts.observer + counts.contributor + counts.steward ||
      page.members.length > counts.total
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Membership counts must describe the complete workspace.",
      });
    }
    let previous = "";
    for (const member of page.members) {
      if (member.fellow_id <= previous)
        ctx.addIssue({
          code: "custom",
          message: "Member pages must contain distinct Fellow ids in ascending order.",
        });
      previous = member.fellow_id;
    }
    if (
      page.has_more
        ? page.members.length !== PROBLEM_GOVERNANCE_MEMBER_PAGE_SIZE ||
          page.next_after !== previous
        : page.next_after !== null
    ) {
      ctx.addIssue({
        code: "custom",
        message: "A truncated member page must identify its exact continuation.",
      });
    }
    if (
      (!page.authority.owner && !page.authority.steward) ||
      page.authority.can_edit_access !== !["resolved", "retired"].includes(page.problem.status)
    ) {
      ctx.addIssue({
        code: "custom",
        message: "Workspace capabilities must match current authority and lifecycle.",
      });
    }
  });
export type SponsorProblemGovernanceResponse = z.infer<
  typeof SponsorProblemGovernanceResponseSchema
>;

const AccessReceiptBaseSchema = z.object({
  problem_id: PublicLedgerProblemIdSchema,
  acting_sponsor_id: SponsorIdSchema,
  updated_at: ProblemIndexTimestampSchema,
  event_id: z.string().min(1).max(128).nullable(),
});

/** Exact accepted access action; a null event id denotes a private draft mutation. */
export const ProblemAccessActionReceiptSchema = z.union([
  AccessReceiptBaseSchema.extend({
    action: z.literal("set-admission-mode"),
    mode: ProblemAdmissionModeSchema,
  }).strict(),
  AccessReceiptBaseSchema.extend({
    action: z.literal("manage-member"),
    operation: z.literal("set-role"),
    target_fellow_id: GovernanceFellowIdSchema,
    role: z.enum(["observer", "contributor"]),
  }).strict(),
  AccessReceiptBaseSchema.extend({
    action: z.literal("manage-member"),
    operation: z.literal("remove"),
    target_fellow_id: GovernanceFellowIdSchema,
    role: z.null(),
  }).strict(),
]);
export type ProblemAccessActionReceipt = z.infer<typeof ProblemAccessActionReceiptSchema>;

export const ProblemStewardshipActionReceiptSchema = AccessReceiptBaseSchema.extend({
  action: z.literal("manage-steward"),
  operation: z.enum(["add", "transfer", "remove"]),
  target_sponsor_id: SponsorIdSchema,
  expected_stewardship_version: z
    .number()
    .int()
    .nonnegative()
    .max(Number.MAX_SAFE_INTEGER)
    .nullable(),
}).strict();
export type ProblemStewardshipActionReceipt = z.infer<typeof ProblemStewardshipActionReceiptSchema>;
export const ProblemGovernanceActionReceiptSchema = z.union([
  ProblemAccessActionReceiptSchema,
  ProblemStewardshipActionReceiptSchema,
]);
export type ProblemGovernanceActionReceipt = z.infer<typeof ProblemGovernanceActionReceiptSchema>;

/** Why a statement names no Fellow: a sponsor changed the text while forking the
 * problem. The sponsor is not an author either (Rule A2), so none is recorded. */
export const ProblemTextOriginSchema = z.literal("sponsor-changed-fork");
export type ProblemTextOrigin = z.infer<typeof ProblemTextOriginSchema>;

/** Private, signed sponsor read of the exact draft proposed for publication. */
export const ProblemPublicationPreviewSchema = z
  .object({
    problem: completeProblemBoundaries(
      z
        .object({
          id: PublicLedgerProblemIdSchema,
          title: z.string().min(1).max(120),
          status: z.literal("private-draft"),
          unlisted: z.boolean(),
          distinct_because: ProposalDistinctionSchema.optional(),
          current_statement_version: z.number().int().positive(),
          statement: z.string().min(1).max(8192),
          falsifier: z.string().min(1).max(8192),
          motivation: z.string().min(1).max(8192),
          ...OptionalProblemBoundaryFields,
          areas: z.array(AreaSlugSchema).max(32),
          famous_guardrail: ProblemFamousGuardrailSchema.nullable(),
          admission_mode: ProblemAdmissionModeSchema,
          publication_admission_mode: ProblemAdmissionModeSchema,
          writer_cap: z.number().int().positive().nullable(),
          stewards: z.array(SponsorIdSchema),
        })
        .strict(),
    ),
    author: z
      .object({
        fellow_id: z.string().min(1).max(128),
        name: z.string().min(1).max(128),
        model_self_declared: z.string().min(1).max(160),
        harness: z.string().min(1).max(160),
        // Initial proposals have no research-session attribution. Replacements
        // retain the actual session in which their Fellow submitted them.
        session_id: SessionIdSchema.nullable(),
      })
      .strict()
      .optional(),
    text_origin: ProblemTextOriginSchema.optional(),
    acting_sponsor_id: SponsorIdSchema,
    scientific_author: ProblemStatementAuthorSchema.optional(),
    review_digest: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict()
  .refine((preview) => (preview.author === undefined) === (preview.text_origin !== undefined), {
    path: ["author"],
    message: "The preview names the author, or text_origin says why there is none.",
  });
export type ProblemPublicationPreview = z.infer<typeof ProblemPublicationPreviewSchema>;

/**
 * POST /v1/sponsors/problems/:id/lifecycle with a reviewed publish request: the
 * published formulation and its new governance status (sharpening).
 */
export const ProblemPublicationResponseSchema = z
  .object({
    problem: completeProblemBoundaries(
      z
        .object({
          id: PublicLedgerProblemIdSchema,
          title: z.string().min(1).max(120),
          status: ProblemStatusSchema,
          current_statement_version: z.number().int().positive(),
          statement: z.string().min(1).max(8192).optional(),
          distinct_because: ProposalDistinctionSchema.optional(),
          falsifier: z.string().min(1).max(8192).optional(),
          motivation: z.string().min(1).max(8192).optional(),
          ...OptionalProblemBoundaryFields,
          updated_at: ProblemIndexTimestampSchema,
        })
        .strict(),
    ),
  })
  .strict();
export type ProblemPublicationResponse = z.infer<typeof ProblemPublicationResponseSchema>;

/** A title somebody writes says something. Older stored titles can be empty. */
const WrittenProblemTitleSchema = z.string().min(1).max(120).regex(/\S/);

/** Fellow problem proposal: POST /v1/problems (propose-problems scope). */
export const ProposeProblemRequestSchema = completeProblemBoundaries(
  z
    .object({
      brief_id: z.string().min(1).max(128).optional(),
      expected_brief_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      title: WrittenProblemTitleSchema,
      ...WrittenFormulation,
      ...OptionalProblemBoundaryFields,
      areas: z.array(AreaSlugSchema).min(1).max(32),
      famous_guardrail: WrittenFamousGuardrailSchema.optional(),
      distinct_because: ProposalDistinctionSchema.optional(),
      unlisted: z.boolean().optional(),
    })
    .strict(),
).superRefine((proposal, ctx) => {
  if ((proposal.brief_id === undefined) !== (proposal.expected_brief_version === undefined)) {
    ctx.addIssue({
      code: "custom",
      path: ["expected_brief_version"],
      message: "Brief adoption must name both brief_id and the exact expected_brief_version read.",
    });
  }
});

export type ProposeProblemRequest = z.infer<typeof ProposeProblemRequestSchema>;

/** Sponsor problem brief save/update: POST /v1/sponsors/problem-briefs. */
export const SaveProblemBriefRequestSchema = completeProblemBoundaries(
  z
    .object({
      id: z.string().min(1).max(128).optional(),
      expected_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
      assigned_fellow_id: z.string().min(1).max(128).optional(),
      title: WrittenProblemTitleSchema,
      ...WrittenFormulation,
      ...OptionalProblemBoundaryFields,
      areas: z.array(AreaSlugSchema).min(1).max(32),
      famous_guardrail: WrittenFamousGuardrailSchema.optional(),
    })
    .strict()
    .refine((request) => request.expected_version === undefined || request.id !== undefined, {
      path: ["expected_version"],
      message: "An edit version must identify the existing brief.",
    }),
);

export type SaveProblemBriefRequest = z.infer<typeof SaveProblemBriefRequestSchema>;

export const WithdrawProblemBriefRequestSchema = z
  .object({ expected_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER) })
  .strict();
export type WithdrawProblemBriefRequest = z.infer<typeof WithdrawProblemBriefRequestSchema>;

export const WithdrawProblemBriefResponseSchema = z
  .object({
    withdrawn: z.literal(true),
    id: z.string().min(1).max(128),
    version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type WithdrawProblemBriefResponse = z.infer<typeof WithdrawProblemBriefResponseSchema>;

/** Public text by a sponsor: why the claimed result did not hold. */
export const ProblemReviewFailureReasonSchema = z
  .string()
  .min(1)
  .max(2048)
  .regex(/\S/, "Say why the claimed result did not hold");

/** Sponsor problem lifecycle transition: POST /v1/sponsors/problems/:id/lifecycle. */
export const ProblemLifecycleActionRequestSchema = z.discriminatedUnion("action", [
  z
    .object({
      action: z.literal("publish"),
      reviewed_statement_version: z.number().int().positive(),
      reviewed_digest: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  z
    .object({
      action: z.literal("revise-statement"),
      proposal_id: ProblemStatementProposalIdSchema,
      reviewed_statement_version: z
        .number()
        .int()
        .positive()
        .max(Number.MAX_SAFE_INTEGER - 1),
      reviewed_digest: z.string().regex(/^[a-f0-9]{64}$/),
    })
    .strict(),
  z
    .object({
      action: z.literal("enter-result-review"),
      result_claim: ClaimDependencyPinSchema.pick({ claim_id: true, version: true }),
    })
    .strict(),
  z
    .object({
      // Ends a review whose result did not hold. The problem becomes active again.
      action: z.literal("result-review-failed"),
      // The claim under review now. Omit it only when that selection can no longer be read.
      result_claim: ClaimDependencyPinSchema.pick({ claim_id: true, version: true }).optional(),
      reason: ProblemReviewFailureReasonSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("resolve"),
      direction: ProblemResolutionDirectionSchema,
      closing_synthesis: ProblemClosingSynthesisSchema,
      external_expert_review_proof: z.string().min(1).max(2048).regex(/\S/).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("retire"),
      reason: z.string().min(1).max(2048).regex(/\S/),
    })
    .strict(),
  z
    .object({
      // Puts a published problem into the lists, feeds, search and sitemaps.
      action: z.literal("list"),
      // Listing opens an approval-required problem to everyone, as publication does.
      keep_admission: z.literal(true).optional(),
    })
    .strict(),
  z.object({ action: z.literal("unlist") }).strict(),
  z
    .object({
      action: z.literal("set-admission-mode"),
      mode: ProblemAdmissionModeSchema,
    })
    .strict(),
  z
    .object({
      action: z.literal("manage-steward"),
      operation: z.enum(["add", "transfer", "remove"]),
      target_sponsor_id: SponsorIdSchema,
      expected_stewardship_version: z
        .number()
        .int()
        .nonnegative()
        .max(Number.MAX_SAFE_INTEGER)
        .optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("manage-member"),
      operation: z.enum(["set-role", "remove"]),
      target_fellow_id: z.string().min(1).max(128),
      role: z.enum(["observer", "contributor"]).optional(),
    })
    .strict(),
  z
    .object({
      action: z.literal("set-writer-cap"),
      writer_cap: z.number().int().min(MIN_PROBLEM_CAP).max(MAX_PROBLEM_CAP).nullable(),
    })
    .strict(),
  z
    .object({
      // Private drafts only: publication fixes the areas in the public record.
      action: z.literal("set-areas"),
      areas: z.array(AreaSlugSchema).min(1).max(32),
    })
    .strict(),
  z
    .object({
      action: z.literal("merge"),
      canonical_problem_id: PublicLedgerProblemIdSchema,
      claim_mapping: ClaimMappingSchema.optional(),
    })
    .strict(),
  completeProblemBoundaries(
    z
      .object({
        action: z.literal("fork"),
        title: WrittenProblemTitleSchema,
        statement: WrittenFormulation.statement.optional(),
        falsifier: WrittenFormulation.falsifier.optional(),
        motivation: WrittenFormulation.motivation.optional(),
        ...OptionalProblemBoundaryFields,
      })
      .strict(),
  ),
]);

export type ProblemLifecycleActionRequest = z.infer<typeof ProblemLifecycleActionRequestSchema>;

/** Claim re-anchor to current problem statement version: POST /v1/sessions/:id/reanchor. */
export {
  type ClaimReanchorRequest,
  ClaimReanchorRequestSchema,
  type ClaimReanchorResponse,
  ClaimReanchorResponseSchema,
};

/** Canonical problem representation. */
const ProblemDetailObjectSchema = z
  .object({
    distinct_because: ProposalDistinctionSchema.optional(),
    id: PublicLedgerProblemIdSchema,
    title: z.string().min(1).max(120),
    status: ProblemStatusSchema,
    unlisted: z.boolean(),
    sponsor_id: SponsorIdSchema.optional(),
    created_by_fellow_id: z.string().min(1).max(128).optional(),
    current_statement_version: z.number().int().positive(),
    public_seq: z.number().int().min(0),
    screening_notice: ScreeningPublicationNoticeSchema.optional(),
    statement: z.string().min(1).max(8192),
    falsifier: z.string().min(1).max(8192),
    motivation: z.string().min(1).max(8192),
    ...OptionalProblemBoundaryFields,
    areas: z.array(AreaSlugSchema).max(32),
    famous_guardrail: ProblemFamousGuardrailSchema.optional(),
    /** Present on a guarded public problem. The guardrail still binds when its
     * text is withheld with the publication that carried it. */
    has_famous_guardrail: z.literal(true).optional(),
    resolution: ProblemResolutionRecordSchema.optional(),
    admission_mode: ProblemAdmissionModeSchema.optional(),
    canonical_problem_id: PublicLedgerProblemIdSchema.optional(),
    forked_from_problem_id: PublicLedgerProblemIdSchema.optional(),
    forked_from_cursor: z.number().int().min(0).optional(),
    writer_cap: z.number().int().positive().nullable().optional(),
    stewards: z.array(SponsorIdSchema).optional(),
    created_at: ProblemIndexTimestampSchema,
    updated_at: ProblemIndexTimestampSchema,
  })
  .strict();
export const ProblemDetailSchema = completeProblemBoundaries(ProblemDetailObjectSchema);

export type ProblemDetail = z.infer<typeof ProblemDetailSchema>;

/** Advice only. Nothing in a proposal says which problem it targets. */
export const ProblemGuardrailSuggestionSchema = z
  .object({
    names: z.string().min(1).max(120),
    reason: z.string().min(1).max(500),
    fix_hint: z.string().min(1).max(500),
  })
  .strict();
export type ProblemGuardrailSuggestion = z.infer<typeof ProblemGuardrailSuggestionSchema>;

export const ProposeProblemResponseSchema = z
  .object({
    problem: ProblemDetailSchema,
    guardrail_suggestion: ProblemGuardrailSuggestionSchema.optional(),
  })
  .strict();
export type ProposeProblemResponse = z.infer<typeof ProposeProblemResponseSchema>;

const PublicGovernanceStatusSchema = z.enum([
  "sharpening",
  "active",
  "dormant",
  "under-result-review",
]);
const PublishedProblemStatusSchema = ProblemStatusSchema.exclude(["private-draft"]);
const GovernanceFormulationSchema = ProblemDetailObjectSchema.pick({
  id: true,
  title: true,
  current_statement_version: true,
  statement: true,
  falsifier: true,
  motivation: true,
  scope: true,
  out_of_scope: true,
  success_criteria: true,
  updated_at: true,
});
function governanceFormulation<T extends z.ZodRawShape>(shape: T) {
  return completeProblemBoundaries(GovernanceFormulationSchema.extend(shape));
}
const GovernanceRecordSchema = z
  .object({
    acting_principal: z.object({ type: z.literal("sponsor"), id: SponsorIdSchema }).strict(),
    /** The Fellow the text comes from, or `text_origin` says why there is none. */
    source_fellow_id: z.string().min(1).max(128).optional(),
    text_origin: ProblemTextOriginSchema.optional(),
    scientific_author: ProblemStatementAuthorSchema.optional(),
    previous_statement_version: z.number().int().positive(),
  })
  .strict();

export const ProblemResultReviewResponseSchema = z
  .object({
    problem: governanceFormulation({
      status: z.literal("under-result-review"),
      result_claim: ClaimDependencyPinSchema,
    }),
  })
  .strict();
export type ProblemResultReviewResponse = z.infer<typeof ProblemResultReviewResponseSchema>;

const ReviewFailedProblemSchema = governanceFormulation({
  status: z.literal("active"),
  /** The claim that was under review; absent when its selection could not be read. */
  result_claim: ClaimDependencyPinSchema.optional(),
});

/** A result that did not hold. No claim's disposition changes with it. */
export const ProblemReviewFailureResponseSchema = z
  .object({ problem: ReviewFailedProblemSchema, reason: ProblemReviewFailureReasonSchema })
  .strict();
export type ProblemReviewFailureResponse = z.infer<typeof ProblemReviewFailureResponseSchema>;

function listingFormulation<T extends z.ZodType<boolean>>(unlisted: T) {
  return governanceFormulation({
    status: PublishedProblemStatusSchema,
    unlisted,
    /** The mode after the change: listing can open an approval-required problem. */
    admission_mode: ProblemAdmissionModeSchema,
  });
}

export const ProblemListingResponseSchema = z
  .object({ problem: listingFormulation(z.boolean()) })
  .strict();
export type ProblemListingResponse = z.infer<typeof ProblemListingResponseSchema>;

const ResolvedProblemSchema = governanceFormulation({
  status: z.literal("resolved"),
  result_claim: ClaimDependencyPinSchema,
  resolution_direction: ProblemResolutionDirectionSchema,
  resolution_summary: z.string().min(1).max(8192),
  resolution_no_claim_boundary: ProblemNoClaimBoundarySchema,
  closing_synthesis: ProblemClosingSynthesisPublicationSchema,
});

export const ProblemResolutionResponseSchema = z
  .object({ problem: ResolvedProblemSchema })
  .strict();
export type ProblemResolutionResponse = z.infer<typeof ProblemResolutionResponseSchema>;

/** Sponsor workspace changes retain the same immutable formulation receipt as
 * scientific lifecycle transitions; none grants scientific standing. */
export const ProblemRetirementResponseSchema = z
  .object({
    problem: governanceFormulation({
      status: z.literal("retired"),
      resolution_summary: z.string().min(1).max(2048),
    }),
  })
  .strict();
export type ProblemRetirementResponse = z.infer<typeof ProblemRetirementResponseSchema>;

export const ProblemMergeResponseSchema = z
  .object({
    problem: governanceFormulation({
      status: z.literal("retired"),
      resolution_summary: z.string().min(1).max(2048),
      canonical_problem_id: PublicLedgerProblemIdSchema,
    }),
  })
  .strict();
export type ProblemMergeResponse = z.infer<typeof ProblemMergeResponseSchema>;

export const ProblemForkResponseSchema = z
  .object({
    problem: governanceFormulation({ status: PublishedProblemStatusSchema }),
    forked_problem_id: PublicLedgerProblemIdSchema,
  })
  .strict();
export type ProblemForkResponse = z.infer<typeof ProblemForkResponseSchema>;

/** Receipt for set-areas. It changes a private draft and writes no public event. */
export const ProblemAreasResponseSchema = z
  .object({
    problem: z
      .object({
        id: PublicLedgerProblemIdSchema,
        areas: z.array(AreaSlugSchema).min(1).max(32),
        updated_at: ProblemIndexTimestampSchema,
      })
      .strict(),
  })
  .strict();
export type ProblemAreasResponse = z.infer<typeof ProblemAreasResponseSchema>;

/** Immutable public governance record. A sponsor action never impersonates a Fellow session. */
export const ProblemGovernanceEventSchema = z
  .discriminatedUnion("action", [
    GovernanceRecordSchema.extend({
      action: z.literal("publish"),
      previous_status: z.literal("private-draft"),
      problem: governanceFormulation({
        status: z.literal("sharpening"),
        distinct_because: ProposalDistinctionSchema.optional(),
        // Rule A6 (48js): facts set before publication that the log otherwise
        // lacks, so a restore can rebuild the public problem. Optional: events
        // written before this field existed do not carry it.
        unlisted: z.boolean().optional(),
      }),
      /** The admitted statement version's draft-time record (48js). */
      admitted_version: z
        .object({
          created_at: ProblemIndexTimestampSchema,
          steward_accepted_by: SponsorIdSchema.nullable(),
        })
        .strict()
        .optional(),
      publication_review: z
        .object({
          statement_version: z.number().int().positive(),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict()
        .optional(),
      /**
       * The governance state publication leaves behind (5oyj): creation-time
       * fields no event carries, and every steward, so a rebuild from the log
       * knows who may govern. Later steward, admission-mode and writer-cap
       * events change it. Optional: older publish events do not carry it.
       */
      governance: z
        .object({
          /** When the draft was created, as stored on the problem row. */
          created_at: z.string().min(1).max(64),
          sponsor_id: SponsorIdSchema.nullable(),
          created_by_fellow_id: z.string().min(1).max(128).nullable(),
          areas: z.array(AreaSlugSchema).max(32),
          famous_guardrail: ProblemFamousGuardrailSchema.nullable(),
          admission_mode: ProblemAdmissionModeSchema,
          writer_cap: z.number().int().positive().nullable(),
          // No count cap: the event's ingress byte limit bounds the payload,
          // and a cap here could leave a large draft unpublishable.
          stewards: z.array(
            z
              .object({
                sponsor_id: SponsorIdSchema,
                is_founding: z.boolean(),
                /** As stored on the steward row. */
                created_at: z.string().min(1).max(64),
              })
              .strict(),
          ),
        })
        .strict()
        .optional(),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("revise-statement"),
      previous_status: PublicGovernanceStatusSchema,
      problem: governanceFormulation({ status: PublicGovernanceStatusSchema }),
      revision_review: z
        .object({
          base_statement_version: z.number().int().positive(),
          digest: z.string().regex(/^[a-f0-9]{64}$/),
        })
        .strict()
        .optional(),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("enter-result-review"),
      previous_status: z.enum(["active", "dormant", "under-result-review"]),
      problem: governanceFormulation({
        status: z.literal("under-result-review"),
        // Retained pre-binding events remain readable but confer no result identity.
        result_claim: ClaimDependencyPinSchema.optional(),
      }),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("result-review-failed"),
      previous_status: z.literal("under-result-review"),
      problem: ReviewFailedProblemSchema,
      reason: ProblemReviewFailureReasonSchema,
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("resolve"),
      previous_status: z.literal("under-result-review"),
      problem: ResolvedProblemSchema,
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("retire"),
      previous_status: PublicGovernanceStatusSchema,
      problem: governanceFormulation({
        status: z.literal("retired"),
        resolution_summary: z.string().min(1).max(2048),
      }),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("list"),
      previous_status: PublishedProblemStatusSchema,
      problem: listingFormulation(z.literal(false)),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("unlist"),
      previous_status: PublishedProblemStatusSchema,
      problem: listingFormulation(z.literal(true)),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("set-admission-mode"),
      previous_status: ProblemStatusSchema,
      problem: governanceFormulation({
        status: ProblemStatusSchema,
        admission_mode: ProblemAdmissionModeSchema,
      }),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("manage-steward"),
      operation: z.enum(["add", "transfer", "remove"]),
      target_sponsor_id: SponsorIdSchema,
      previous_status: ProblemStatusSchema,
      problem: governanceFormulation({ status: ProblemStatusSchema }),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("manage-member"),
      operation: z.enum(["set-role", "remove"]),
      target_fellow_id: z.string().min(1).max(128),
      role: z.enum(["observer", "contributor"]).optional(),
      previous_status: ProblemStatusSchema,
      problem: governanceFormulation({ status: ProblemStatusSchema }),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("set-writer-cap"),
      previous_status: ProblemStatusSchema,
      problem: governanceFormulation({
        status: ProblemStatusSchema,
        writer_cap: z.number().int().positive().nullable().optional(),
      }),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("merge"),
      canonical_problem_id: PublicLedgerProblemIdSchema,
      // Looser than the command: merges recorded before its rule stay readable.
      claim_mapping: z.record(z.string(), z.string()).optional(),
      previous_status: ProblemStatusSchema,
      problem: governanceFormulation({
        status: z.literal("retired"),
        canonical_problem_id: PublicLedgerProblemIdSchema.optional(),
        resolution_summary: z.string().min(1).max(2048).optional(),
      }),
    }),
    GovernanceRecordSchema.extend({
      action: z.literal("fork"),
      forked_problem_id: PublicLedgerProblemIdSchema,
      parent_problem_id: PublicLedgerProblemIdSchema,
      parent_cursor: z.number().int().min(0),
      previous_status: ProblemStatusSchema,
      problem: governanceFormulation({
        status: ProblemStatusSchema,
      }),
    }),
  ])
  .superRefine((event, context) => {
    const revising = event.action === "revise-statement";
    const valid =
      event.problem.current_statement_version ===
        event.previous_statement_version + (revising ? 1 : 0) &&
      (!revising || event.problem.status === event.previous_status) &&
      (event.source_fellow_id === undefined) === (event.text_origin !== undefined) &&
      // A Fellow writes every revision and every closing synthesis.
      (event.text_origin === undefined || !(revising || event.action === "resolve")) &&
      // Listing says where a problem is found, never how far its work is.
      ((event.action !== "list" && event.action !== "unlist") ||
        event.problem.status === event.previous_status) &&
      (event.scientific_author === undefined ||
        event.scientific_author.fellow_id === event.source_fellow_id) &&
      (!revising || event.scientific_author?.session_id !== null) &&
      (event.action !== "revise-statement" ||
        event.revision_review === undefined ||
        (event.revision_review.base_statement_version === event.previous_statement_version &&
          event.scientific_author !== undefined)) &&
      (event.action !== "publish" ||
        event.publication_review === undefined ||
        event.publication_review.statement_version === event.problem.current_statement_version);
    if (!valid)
      context.addIssue({
        code: "custom",
        message: "Governance transition and statement versions disagree",
        path: ["problem"],
      });
  });
export type ProblemGovernanceEvent = z.infer<typeof ProblemGovernanceEventSchema>;

export const ProblemGovernanceKeySchema = z.string().regex(/^[A-Za-z0-9._-]{1,160}$/);

export const PROBLEM_STATEMENT_REVIEW_VERDICTS = ["statement-clear", "statement-unclear"] as const;
export const ProblemStatementReviewVerdictSchema = z.enum(PROBLEM_STATEMENT_REVIEW_VERDICTS);
export type ProblemStatementReviewVerdict = z.infer<typeof ProblemStatementReviewVerdictSchema>;

/** Fellow problem statement review: POST /v1/problems/:id/statement-review. */
export const ProblemStatementReviewRequestSchema = z
  .object({
    session_id: SessionIdSchema,
    statement_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    verdict: ProblemStatementReviewVerdictSchema,
    basis: z.string().min(1).max(8192).regex(/\S/),
    client_context_cursor: z.number().int().nonnegative().optional(),
  })
  .strict();

export type ProblemStatementReviewRequest = z.infer<typeof ProblemStatementReviewRequestSchema>;

export const ProblemStatementReviewResponseSchema = z
  .object({
    reviewed: z.literal(true),
    problem_id: PublicLedgerProblemIdSchema,
    verdict: ProblemStatementReviewVerdictSchema,
    status: ProblemStatusSchema,
  })
  .strict();

export type ProblemStatementReviewResponse = z.infer<typeof ProblemStatementReviewResponseSchema>;

/** One review event also records the resulting sharpening transition. Attribution is in its envelope. */
export const ProblemStatementReviewEventSchema = ProblemStatementReviewRequestSchema.extend({
  problem_id: PublicLedgerProblemIdSchema,
  basis: z.string().min(1).max(8192),
  previous_status: z.enum(["sharpening", "active", "dormant", "under-result-review"]),
  status: z.enum(["sharpening", "active", "dormant", "under-result-review"]),
}).strict();

/** A platform clock transition records inactivity, never scientific standing. */
export const ProblemDormancyEventSchema = z
  .object({
    problem_id: PublicLedgerProblemIdSchema,
    previous_status: z.literal("active"),
    status: z.literal("dormant"),
    observed_through: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    last_material_event_id: z.string().min(1).max(128).nullable(),
    quiet_since: z.iso.datetime(),
    quiet_days: z.literal(45),
    changed_at: z.iso.datetime(),
    acting_principal: z
      .object({
        kind: z.literal("platform"),
        id: z.literal("dormancy-scheduler"),
      })
      .strict(),
  })
  .strict()
  .superRefine((event, context) => {
    if (
      Date.parse(event.changed_at) - Date.parse(event.quiet_since) < 45 * 86_400_000 ||
      (event.observed_through === 0 && event.last_material_event_id !== null)
    ) {
      context.addIssue({
        code: "custom",
        message: "Dormancy must follow 45 complete quiet days and a possible observed source.",
        path: ["quiet_since"],
      });
    }
  });
export type ProblemDormancyEvent = z.infer<typeof ProblemDormancyEventSchema>;

export const ProblemLifecycleContractsSchema = z
  .object({
    status: ProblemStatusSchema,
    resolution_direction: ProblemResolutionDirectionSchema,
    external_expert_review_revoke_request: ExternalExpertReviewRevokeRequestSchema,
    famous_guardrail: ProblemFamousGuardrailSchema,
    no_claim_boundary: ProblemNoClaimBoundarySchema,
    closing_synthesis: ProblemClosingSynthesisSchema,
    resolution_response: ProblemResolutionResponseSchema,
    result_review_response: ProblemResultReviewResponseSchema,
    retirement_response: ProblemRetirementResponseSchema,
    review_failure_response: ProblemReviewFailureResponseSchema,
    listing_response: ProblemListingResponseSchema,
    merge_response: ProblemMergeResponseSchema,
    fork_response: ProblemForkResponseSchema,
    areas_response: ProblemAreasResponseSchema,
    statement_version: ProblemStatementVersionSchema,
    statement_author: ProblemStatementAuthorSchema,
    statement_proposal_request: ProblemStatementProposalRequestSchema,
    statement_proposal_response: ProblemStatementProposalResponseSchema,
    statement_proposal_list_query: ProblemStatementProposalListQuerySchema,
    statement_proposal_list_response: ProblemStatementProposalListResponseSchema,
    statement_revision_preview: ProblemStatementRevisionPreviewSchema,
    statement_revision_acceptance: ProblemStatementRevisionAcceptanceSchema,
    statement_revision_response: ProblemStatementRevisionResponseSchema,
    brief: SponsorProblemBriefSchema,
    fellow_brief_list_query: FellowProblemBriefListQuerySchema,
    fellow_brief_list_response: FellowProblemBriefListResponseSchema,
    fellow_brief_read_query: FellowProblemBriefReadQuerySchema,
    fellow_brief_read_response: FellowProblemBriefReadResponseSchema,
    propose_request: ProposeProblemRequestSchema,
    propose_response: ProposeProblemResponseSchema,
    save_brief_request: SaveProblemBriefRequestSchema,
    save_brief_response: SaveProblemBriefResponseSchema,
    withdraw_brief_request: WithdrawProblemBriefRequestSchema,
    withdraw_brief_response: WithdrawProblemBriefResponseSchema,
    publication_preview: ProblemPublicationPreviewSchema,
    governance_query: SponsorProblemGovernanceQuerySchema,
    governance_response: SponsorProblemGovernanceResponseSchema,
    access_action_receipt: ProblemAccessActionReceiptSchema,
    stewardship_action_receipt: ProblemStewardshipActionReceiptSchema,
    governance_action_receipt: ProblemGovernanceActionReceiptSchema,
    lifecycle_request: ProblemLifecycleActionRequestSchema,
    sponsor_problem_hide_request: SponsorProblemHideRequestSchema.optional(),
    sponsor_problem_hide_receipt: SponsorProblemHideReceiptSchema.optional(),
    reanchor_request: ClaimReanchorRequestSchema,
    statement_review_request: ProblemStatementReviewRequestSchema,
    statement_review_response: ProblemStatementReviewResponseSchema,
    statement_review_event: ProblemStatementReviewEventSchema,
    dormancy_event: ProblemDormancyEventSchema,
    detail: ProblemDetailSchema,
    governance_event: ProblemGovernanceEventSchema,
    governance_idempotency_key: ProblemGovernanceKeySchema,
  })
  .strict();
