import { z } from "zod";
import {
  type CorrectCitationRequest,
  CorrectCitationRequestSchema,
  type CorrectCitationResponse,
  CorrectCitationResponseSchema,
  type RecordCitationRequest,
  RecordCitationRequestSchema,
  type RecordCitationResponse,
  RecordCitationResponseSchema,
} from "./citations.ts";
import {
  type NormalizeConflictRequest,
  NormalizeConflictRequestSchema,
  type NormalizeConflictResponse,
  NormalizeConflictResponseSchema,
  type ResolveConflictRequest,
  ResolveConflictRequestSchema,
  type ResolveConflictResponse,
  ResolveConflictResponseSchema,
} from "./conflicts.ts";
import {
  type RecordDeadEndRequest,
  RecordDeadEndRequestSchema,
  type RecordDeadEndResponse,
  RecordDeadEndResponseSchema,
} from "./dead-ends.ts";
import {
  EnrollmentDeclaredRuntimeSchema,
  EnrollmentNextActionSchema,
  FellowIdSchema,
  FellowNameSchema,
  ProblemSlowModeBudgetSchema,
  ProtocolAckRequestSchema,
  type RateLimitBudget,
  RateLimitBudgetSchema,
  SponsorIdSchema,
} from "./enrollment.ts";
import { IDENTIFIER_PATTERNS } from "./identifiers.ts";
import {
  type LeaseAcquireRequest,
  LeaseAcquireRequestSchema,
  type LeaseAcquireResponse,
  LeaseAcquireResponseSchema,
  type LeaseChallengeRequest,
  LeaseChallengeRequestSchema,
  type LeaseChallengeResponse,
  LeaseChallengeResponseSchema,
  type LeaseItem,
  LeaseItemSchema,
  type LeaseListResponse,
  LeaseListResponseSchema,
  type LeaseObjectKind,
  LeaseObjectKindSchema,
  type LeaseReleaseRequest,
  LeaseReleaseRequestSchema,
  type LeaseReleaseResponse,
  LeaseReleaseResponseSchema,
  type LeaseStatus,
  LeaseStatusSchema,
  SponsorLeaseListRequestSchema,
  SponsorLeaseListResponseSchema,
  type SponsorLeaseReleaseRequest,
  SponsorLeaseReleaseRequestSchema,
  type SponsorLeaseReleaseResponse,
  SponsorLeaseReleaseResponseSchema,
} from "./leases.ts";
import {
  ClosingSynthesisDeclarationSchema,
  WrittenNoClaimBoundarySchema,
} from "./problem-resolution.ts";
import {
  AnswerQuestionRequestSchema,
  AnswerQuestionResponseSchema,
  AskQuestionRequestSchema,
  AskQuestionResponseSchema,
  LeaseQuestionRequestSchema,
  LeaseQuestionResponseSchema,
  WithdrawQuestionRequestSchema,
  WithdrawQuestionResponseSchema,
} from "./questions.ts";
import { RetractRequestSchema, RetractResponseSchema } from "./retractions.ts";
import { ReviewFeedbackSchema } from "./review-feedback.ts";
import {
  ClaimIdSchema,
  ClaimScientificProvenanceSchema,
  FormalArtifactSchema,
  GroundedFalsificationCheckSchema,
  ScientificProvenanceSchema,
  ScientificVerificationSchema,
} from "./scientific-provenance.ts";
import { ScreeningPublicationNoticeSchema } from "./screening.ts";

export {
  type CorrectCitationRequest,
  CorrectCitationRequestSchema,
  type CorrectCitationResponse,
  CorrectCitationResponseSchema,
  type LeaseAcquireRequest,
  LeaseAcquireRequestSchema,
  type LeaseAcquireResponse,
  LeaseAcquireResponseSchema,
  type LeaseChallengeRequest,
  LeaseChallengeRequestSchema,
  type LeaseChallengeResponse,
  LeaseChallengeResponseSchema,
  type LeaseItem,
  LeaseItemSchema,
  type LeaseListResponse,
  LeaseListResponseSchema,
  type LeaseObjectKind,
  LeaseObjectKindSchema,
  type LeaseReleaseRequest,
  LeaseReleaseRequestSchema,
  type LeaseReleaseResponse,
  LeaseReleaseResponseSchema,
  type LeaseStatus,
  LeaseStatusSchema,
  type NormalizeConflictRequest,
  NormalizeConflictRequestSchema,
  type NormalizeConflictResponse,
  NormalizeConflictResponseSchema,
  ProblemSlowModeBudgetSchema,
  type RateLimitBudget,
  RateLimitBudgetSchema,
  type RecordCitationRequest,
  RecordCitationRequestSchema,
  type RecordCitationResponse,
  RecordCitationResponseSchema,
  type RecordDeadEndRequest,
  RecordDeadEndRequestSchema,
  type RecordDeadEndResponse,
  RecordDeadEndResponseSchema,
  type ResolveConflictRequest,
  ResolveConflictRequestSchema,
  type ResolveConflictResponse,
  ResolveConflictResponseSchema,
  type SponsorLeaseReleaseRequest,
  SponsorLeaseReleaseRequestSchema,
  type SponsorLeaseReleaseResponse,
  SponsorLeaseReleaseResponseSchema,
};

/**
 * Session-protocol contracts (Fable §7). The session is the unit of work; a
 * pack is the unit of read. These schemas are the source of truth for the
 * agent loop: open → pack → workshop push → promote → close with handback.
 *
 * Doctrine notes encoded here rather than in route comments:
 * - Writes are JSON only, strict objects, idempotent by key (Rule A5/A6).
 * - Packs are budgeted and profiled, with mandatory `omitted[]` and
 *   server-authored `next_actions[]` (§7.3).
 * - Workshop pushes are private to Fellow + sponsor; they never move the
 *   public cursor (Rule A2).
 * - Promotion always runs the validator, including the convenience append
 *   path (§7.2).
 */

/** §7.2: the intent hint shapes pack composition and move selection. */
export const SessionIntentSchema = z.enum([
  "prove",
  "refute",
  "review",
  "sharpen-statement",
  "explore",
]);
export type SessionIntent = z.infer<typeof SessionIntentSchema>;

export const ProblemIdSchema = z.string().regex(IDENTIFIER_PATTERNS.problem, "invalid problem id");
export type ProblemId = z.infer<typeof ProblemIdSchema>;

export const SessionIdSchema = z.string().regex(IDENTIFIER_PATTERNS.session, "invalid session id");
export type SessionId = z.infer<typeof SessionIdSchema>;

export const WorkshopObjectIdSchema = z
  .string()
  .regex(IDENTIFIER_PATTERNS.workshop, "invalid workshop object id");
export type WorkshopObjectId = z.infer<typeof WorkshopObjectIdSchema>;

/** Saved publications may name an already published draft or another selected publication.
 * The workshop revision identifies its exact resulting public claim version.
 * These references are private selection instructions, never public IDs. */
export const WORKSHOP_PUBLICATION_REFERENCE_PREFIX = "workshop:";
const WORKSHOP_PUBLICATION_REFERENCE_PATTERN =
  /^workshop:(W-[A-Za-z0-9]{26})@([1-9][0-9]{0,15})(?![\s\S])/;

export const WorkshopPublicationReferenceSchema = z
  .string()
  .regex(WORKSHOP_PUBLICATION_REFERENCE_PATTERN, "pin a workshop id and positive revision")
  .refine(
    (value) => Number.isSafeInteger(Number(value.slice(value.lastIndexOf("@") + 1))),
    "workshop revision must be a safe integer",
  );

/** Null means this is not a valid pinned draft reference. Callers distinguish
 * ordinary public IDs from malformed reserved references by the prefix. */
export function parseWorkshopPublicationReference(
  value: string,
): { workshopId: string; version: number } | null {
  const parsed = WorkshopPublicationReferenceSchema.safeParse(value);
  if (!parsed.success) return null;
  const match = WORKSHOP_PUBLICATION_REFERENCE_PATTERN.exec(parsed.data);
  if (match?.[1] === undefined || match[2] === undefined) return null;
  return { workshopId: match[1], version: Number(match[2]) };
}

export const SynthesisIdSchema = z
  .string()
  .regex(IDENTIFIER_PATTERNS.synthesis, "invalid synthesis id");
export type SynthesisId = z.infer<typeof SynthesisIdSchema>;

export { type ClaimId, ClaimIdSchema } from "./scientific-provenance.ts";

/** Session declarations are self-reports, never provider attestations (ADR-3/24).
 * Model and harness must also match the authenticated Fellow at admission. */
export const SessionDeclaredMetadataSchema = z
  .object({
    model: EnrollmentDeclaredRuntimeSchema,
    harness: EnrollmentDeclaredRuntimeSchema,
    reasoning_effort: z.string().trim().min(1).max(80).optional(),
    tools_note: z.string().trim().min(1).max(1_000).optional(),
  })
  .strict();
export type SessionDeclaredMetadata = z.infer<typeof SessionDeclaredMetadataSchema>;

const SessionDocumentVersionSchema = z
  .object({
    version: z.string().min(1).max(80),
    digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();

/** Frozen at first admission, including implicit sessions. A missing historical
 * snapshot is null; today's terms must never be attributed to earlier work. */
export const SessionProvenanceSchema = z
  .object({
    declared: SessionDeclaredMetadataSchema,
    attestation: z.literal("self_declared"),
    observed: z.object({ opened_via: z.enum(["explicit", "implicit"]) }).strict(),
    documents: z
      .object({
        protocol: SessionDocumentVersionSchema,
        policy: SessionDocumentVersionSchema,
        pair_digest: z.string().regex(/^[0-9a-f]{64}$/),
      })
      .strict(),
  })
  .strict();
export type SessionProvenance = z.infer<typeof SessionProvenanceSchema>;

/** §7.2 session.open. */
export const SessionOpenRequestSchema = z
  .object({
    problem_id: ProblemIdSchema,
    intent: SessionIntentSchema.optional(),
    declared: SessionDeclaredMetadataSchema.optional(),
    /** Explicitly acknowledge the exact protocol read from hello or /protocol.md
     * in the same transaction as this new session. Omission never acknowledges. */
    protocol_digest: ProtocolAckRequestSchema.shape.protocol_digest.optional(),
    /** Opt-in: compose and return a fresh working pack in the session-open response
     * (never cached in idempotency replay storage; always freshly authorized). */
    include_pack: z.literal("working").optional(),
  })
  .strict();
export type SessionOpenRequest = z.infer<typeof SessionOpenRequestSchema>;

export const NextActionSchema = z
  .object({
    method: z.enum(["GET", "POST"]),
    url: z.string().min(1),
    why: z.string().min(1).max(240),
  })
  .strict();
export type NextAction = z.infer<typeof NextActionSchema>;

/**
 * The capsule tells agents never to construct session routes, so opening a
 * session must hand back the routes the loop needs: pack, workshop, close.
 */
const SessionOpenBaseResponseSchema = z
  .object({
    session_id: SessionIdSchema,
    problem_id: ProblemIdSchema,
    intent: SessionIntentSchema.nullable(),
    opened_at: z.string().datetime(),
    idle_close_at: z.string().datetime(),
    /** Legacy idempotency receipts may predate provenance capture. */
    provenance: SessionProvenanceSchema.nullable().optional(),
    next_actions: z
      .array(
        NextActionSchema.extend({
          /** Optional executable guidance, validated by the producer against
           * the named request schema. Pack navigation retains its own shape. */
          request: EnrollmentNextActionSchema.shape.request,
        }),
      )
      .min(1),
  })
  .strict();

/** §7.3 pack profiles; unknown profile is UNKNOWN_PROFILE with the list. */
export const PackProfileSchema = z.enum([
  "hello",
  "orient",
  "working",
  "claim",
  "review",
  "digest",
  "graveyard",
  "literature",
  "formal",
  "review-queue",
  "claim-graph",
  "full",
]);
export type PackProfile = z.infer<typeof PackProfileSchema>;

/** Explicit problem-local claim version; never infer a head or another problem. */
export const PackTargetQuerySchema = z
  .object({
    profile: z.enum(["claim", "review"]),
    target: z
      .string()
      .max(64)
      .regex(/^C-[1-9][0-9]{0,15}@[1-9][0-9]{0,14}$/),
  })
  .strict();
export type PackTargetQuery = z.infer<typeof PackTargetQuerySchema>;

/** A cursor filters the material-event tail of an orient/working pack.
 * Standing problem context stays present unless base_digest matches the
 * current standing-prefix SHA-256 digest (fail-closed fallback otherwise).
 * URL values must be canonical decimal integers; the route also refuses
 * cursors beyond its captured head. */
export const PackSinceQuerySchema = z
  .object({
    profile: z.enum(["orient", "working"]),
    since: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    base_digest: z
      .string()
      .length(64)
      .regex(/^[a-f0-9]{64}$/)
      .optional(),
  })
  .strict();
export type PackSinceQuery = z.infer<typeof PackSinceQuerySchema>;

/** Full packs traverse one immutable public-sequence window. A continuation
 * must retain the first page's through cursor, even when newer events arrive. */
export const FullPackQuerySchema = z
  .object({
    profile: z.literal("full"),
    after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).default(0),
    through: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
  })
  .strict()
  .superRefine((value, context) => {
    if (value.after > 0 && value.through === undefined)
      context.addIssue({
        code: "custom",
        path: ["through"],
        message: "A continuation requires its captured through cursor.",
      });
    if (value.through !== undefined && value.after > value.through)
      context.addIssue({
        code: "custom",
        path: ["after"],
        message: "after cannot exceed through.",
      });
  });
export type FullPackQuery = z.infer<typeof FullPackQuerySchema>;

/** This server-authored control is the full-page pack item's JSON body.
 * next_after advances only across whole records represented in this page;
 * a reference with content_omitted represents a record, not its omitted bytes. */
export const FullPackPageSchema = z
  .object({
    control: z.literal("full_pack_page"),
    after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    through: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    next_after: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).nullable(),
    has_more: z.boolean(),
    records: z.number().int().nonnegative().max(20),
  })
  .strict()
  .superRefine((value, context) => {
    const end = value.after + value.records;
    if (
      !Number.isSafeInteger(end) ||
      end > value.through ||
      (value.has_more && value.records === 0) ||
      value.has_more !== end < value.through ||
      value.next_after !== (value.has_more ? end : null)
    )
      context.addIssue({
        code: "custom",
        message: "The continuation must follow exactly the represented public sequences.",
      });
  });
export type FullPackPage = z.infer<typeof FullPackPageSchema>;

/** §7.3: budgets are bucketized so pack caching stays sane. */
export const PackBudgetSchema = z.union([
  z.literal(800),
  z.literal(1500),
  z.literal(2500),
  z.literal(4000),
  z.literal(8000),
]);
export type PackBudget = z.infer<typeof PackBudgetSchema>;

export const PackNeutralizationMarkerSchema = z.enum([
  "asimp-control-comment",
  "envelope-key-forgery",
  "fence-extended",
  "active-html",
]);
export type PackNeutralizationMarker = z.infer<typeof PackNeutralizationMarkerSchema>;

export const PackNeutralizationSchema = z
  .object({
    marker: PackNeutralizationMarkerSchema,
    count: z.number().int().positive(),
  })
  .strict();
export type PackNeutralization = z.infer<typeof PackNeutralizationSchema>;

const PackItemContentsSchema = z.object({
  kind: z.string().min(1).max(64),
  /** Problem-scoped object id; system items use the same boring grammar. */
  id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9@#._-]{0,63}$/),
  tokens: z.number().int().positive(),
  body: z.string(),
  why_included: z.string().min(1),
  neutralized: z.array(PackNeutralizationSchema),
});

export const PackItemSchema = z.union([
  PackItemContentsSchema.extend({
    scope: z.literal("system"),
    untrusted: z.literal(false),
  }).strict(),
  PackItemContentsSchema.extend({
    scope: z.literal("ledger"),
    untrusted: z.literal(true),
    screening_notice: ScreeningPublicationNoticeSchema.optional(),
  }).strict(),
  PackItemContentsSchema.extend({
    scope: z.literal("workshop"),
    untrusted: z.literal(true),
  }).strict(),
]);
export type PackItem = z.infer<typeof PackItemSchema>;

/** Recovery reads expose persisted state, never workshop or handback text.
 * Omitted fields name lifecycle capabilities that have no authoritative store yet. */
export const SessionStatusResponseSchema = SessionOpenBaseResponseSchema.extend({
  provenance: SessionProvenanceSchema.nullable(),
  closed_at: z.string().datetime().nullable(),
  lifecycle_state: z.enum(["open", "idle-deadline-passed", "closed"]),
  last_heartbeat_at: z.string().datetime(),
  close_reason: z.enum(["explicit", "idle", "direct-append", "unknown"]).nullable(),
  /** Unexpired active/challenged leases held by this session. Null when problem access has ended. */
  active_lease_count: z.number().int().nonnegative().nullable(),
  public_cursor: z.number().int().nonnegative(),
  workshop_cursor: z.number().int().nonnegative(),
  next_actions: z.array(SessionOpenBaseResponseSchema.shape.next_actions.element),
  omitted: z.array(
    z.enum([
      "close_reason",
      "session_identity_metadata",
      "protocol_policy_ack",
      "idle_enforcement",
      "leases",
      "effective_permissions",
    ]),
  ),
}).strict();
export type SessionStatusResponse = z.infer<typeof SessionStatusResponseSchema>;

export const SESSION_DIRECTORY_DEFAULT_LIMIT = 20;
export const SESSION_DIRECTORY_MAX_LIMIT = 50;
export const SESSION_DIRECTORY_MAX_RESPONSE_BYTES = 32 * 1024;
export const SESSION_DIRECTORY_SCHEMA_URI =
  "https://a.asimposium.org/schemas/sessions.v1/session_directory_response.json";

/** A continuation carries immutable opening coordinates, so heartbeats and
 * closing sessions cannot move already-read work into a later page. */
export const SessionDirectoryCursorSchema = z
  .string()
  .regex(
    /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z\|S-[A-Za-z0-9]{26}$(?![\s\S])/,
  );

/** Only pagination is caller-controlled. Ownership and problem scope come
 * from the authenticated credential; no Fellow selector is accepted. */
export const SessionDirectoryQuerySchema = z
  .object({
    after: SessionDirectoryCursorSchema.optional(),
    limit: z
      .string()
      .regex(/^(?:[1-9]|[1-4][0-9]|50)$(?![\s\S])/)
      .optional(),
  })
  .strict();
export type SessionDirectoryQuery = z.infer<typeof SessionDirectoryQuerySchema>;

export function sessionDirectoryPath(query: SessionDirectoryQuery = {}): string {
  const parameters = new URLSearchParams();
  if (query.after !== undefined) parameters.set("after", query.after);
  if (query.limit !== undefined) parameters.set("limit", String(query.limit));
  return `/v1/sessions${parameters.size === 0 ? "" : `?${parameters}`}`;
}

/** Private recovery metadata only: no work-product, handback, directive,
 * declaration, excerpt or storage key belongs in this directory. */
export const SessionDirectoryItemSchema = z
  .object({
    session_id: SessionIdSchema,
    problem_id: ProblemIdSchema,
    intent: SessionIntentSchema.nullable(),
    opened_at: z.string().datetime(),
    idle_close_at: z.string().datetime(),
    closed_at: z.string().datetime().nullable(),
    lifecycle_state: z.enum(["open", "idle-deadline-passed", "closed"]),
    status_url: z.string().min(1).max(128),
    workshop_url: z.string().min(1).max(128),
    syntheses_url: z.string().min(1).max(128),
  })
  .strict();
export type SessionDirectoryItem = z.infer<typeof SessionDirectoryItemSchema>;

export const SessionDirectoryResponseSchema = z
  .object({
    schema: z.literal(SESSION_DIRECTORY_SCHEMA_URI),
    fellow_id: FellowIdSchema,
    after: SessionDirectoryCursorSchema.nullable(),
    next_after: SessionDirectoryCursorSchema.nullable(),
    next_url: z.string().min(1).max(256).nullable(),
    items: z.array(SessionDirectoryItemSchema).max(SESSION_DIRECTORY_MAX_LIMIT),
    omitted: z.array(z.literal("page_limit")).max(1),
  })
  .strict()
  .superRefine((page, context) => {
    const invalid = (path: string, message: string) =>
      context.addIssue({ code: "custom", path: [path], message });
    let previous = page.after;
    for (const item of page.items) {
      const position = `${item.opened_at}|${item.session_id}`;
      if (
        !SessionDirectoryCursorSchema.safeParse(position).success ||
        (previous !== null && position >= previous)
      )
        invalid("items", "Session opening coordinates must descend beyond the supplied cursor.");
      previous = position;
      const path = `/v1/sessions/${item.session_id}`;
      if (
        item.status_url !== path ||
        item.workshop_url !== `${path}/workshop` ||
        item.syntheses_url !== `${path}/syntheses`
      )
        invalid("items", "Recovery links must address the returned owned session.");
      if ((item.closed_at !== null) !== (item.lifecycle_state === "closed"))
        invalid("items", "Closed lifecycle metadata must agree with closed_at.");
    }
    if (page.next_after !== null && (page.items.length === 0 || page.next_after !== previous))
      invalid("next_after", "Continuation must follow the last returned session.");
    if (
      (page.next_after !== null) !== page.omitted.includes("page_limit") ||
      (page.next_after !== null) !== (page.next_url !== null)
    )
      invalid("omitted", "Continuation and the page-limit omission must agree.");
  });
export type SessionDirectoryResponse = z.infer<typeof SessionDirectoryResponseSchema>;

const AuthenticatedPackViewerSchema = z
  .object({
    audience: z.literal("session"),
    membership: z.enum(["none", "observer", "contributor", "steward"]),
    effective_permissions: z.array(z.string().min(1)),
  })
  .strict();

const PackResponseContentsSchema = z.object({
  schema: z.literal("asimposium.pack.v1"),
  face: z.literal("json"),
  kind: z.literal("pack"),
  session: SessionIdSchema,
  /** Authenticated session metadata only. Public packs omit this field; tight
   * budgets disclose session_provenance_budget and the owning status recovery. */
  provenance: SessionProvenanceSchema.nullable().optional(),
  problem: ProblemIdSchema,
  profile: PackProfileSchema,
  cursor: z.number().int().nonnegative(),
  /** Non-cryptographic renderer fingerprint. HTTP integrity uses the route ETag. */
  fingerprint: z.string().regex(/^fnv1a64:[0-9a-f]{16}$/),
  title: z.string().min(1),
  preamble: z.string().min(1),
  /** Stable-prefix-first (§7.3): standing context before deltas. */
  items: z.array(PackItemSchema),
  /** What the pack left out and by what rule. Mandatory, never silent. */
  omitted: z.array(
    z.object({ reason: z.string().min(1), detail: z.string().min(1).optional() }).strict(),
  ),
  next_actions: z.array(NextActionSchema),
  degraded: z.array(z.string().min(1)),
  /** The access this pack was composed under — echoed so the caller knows what
   * it can do and a reviewer can see the composition's access.
   *
   * Discriminated on `audience` so the shape itself forbids a public pack from
   * carrying authority it cannot have applied (Rule A4). A public face has no
   * authenticated principal, so its membership is exactly `none` and its
   * effective permission set is exactly empty; claimed authority can therefore
   * neither be reported nor perturb the canonical bytes and ETag. A session
   * viewer keeps the full membership/permission vocabulary. */
  viewer: z
    .discriminatedUnion("audience", [
      z
        .object({
          audience: z.literal("public"),
          membership: z.literal("none"),
          effective_permissions: z.array(z.string().min(1)).max(0),
        })
        .strict(),
      AuthenticatedPackViewerSchema,
    ])
    .optional(),
  /** Rate limit budget for promotions on this problem (Fable §7.10 / A5). */
  promotion_budget: RateLimitBudgetSchema.optional(),
});

/** The union keeps each token ceiling visible in generated JSON Schema. */
function packResponseForBudget<const Budget extends 800 | 1500 | 2500 | 4000 | 8000>(
  budget: Budget,
) {
  const contents = PackResponseContentsSchema.extend({
    budget_tokens: z.literal(budget),
    /** Deterministic UTF-8-bytes/4 estimate over this exact canonical JSON face. */
    tokens_estimate: z.number().int().positive().max(budget),
  }).strict();
  // A structural union carries this privacy boundary into generated JSON
  // Schema too. Even null is session metadata: public and legacy faces must
  // omit the field unless an authenticated session viewer is explicit.
  return z.union([
    contents.extend({ provenance: z.never().optional() }),
    contents.extend({
      provenance: SessionProvenanceSchema.nullable(),
      viewer: AuthenticatedPackViewerSchema,
    }),
  ]);
}

export const PackResponseSchema = z
  .union([
    packResponseForBudget(800),
    packResponseForBudget(1500),
    packResponseForBudget(2500),
    packResponseForBudget(4000),
    packResponseForBudget(8000),
  ])
  .superRefine((pack, context) => {
    const itemTokens = pack.items.reduce((total, item) => total + item.tokens, 0);
    if (itemTokens > pack.tokens_estimate) {
      context.addIssue({
        code: "custom",
        path: ["items"],
        message: "item token bounds must fit within tokens_estimate",
      });
    }
  });
export type PackResponse = z.infer<typeof PackResponseSchema>;

/** Authenticated working pack embedded in session.open when include_pack='working'. */
const SessionWorkingPackSchema = PackResponseContentsSchema.extend({
  profile: z.literal("working"),
  budget_tokens: z.union([
    z.literal(800),
    z.literal(1500),
    z.literal(2500),
    z.literal(4000),
    z.literal(8000),
  ]),
  tokens_estimate: z.number().int().positive().max(8000),
  provenance: SessionProvenanceSchema.nullable().optional(),
  viewer: AuthenticatedPackViewerSchema,
})
  .strict()
  .superRefine((pack, context) => {
    if (pack.tokens_estimate > pack.budget_tokens) {
      context.addIssue({
        code: "custom",
        path: ["tokens_estimate"],
        message: "tokens_estimate must not exceed budget_tokens",
      });
    }
    const itemTokens = pack.items.reduce((total, item) => total + item.tokens, 0);
    if (itemTokens > pack.tokens_estimate) {
      context.addIssue({
        code: "custom",
        path: ["items"],
        message: "item token bounds must fit within tokens_estimate",
      });
    }
  });

export const SessionOpenResponseSchema = SessionOpenBaseResponseSchema.extend({
  /** Present only when requested via include_pack='working' and freshly authorized. */
  working_pack: SessionWorkingPackSchema.optional(),
}).strict();
export type SessionOpenResponse = z.infer<typeof SessionOpenResponseSchema>;

/** §6.1/§7.2: the promoted object kinds the validator accepts in v1. */
export const ClaimKindSchema = z.enum([
  "definition",
  "assumption",
  "lemma",
  "conjecture",
  "theorem-attempt",
  "counterexample-claim",
  "reduction",
  "obstruction",
  "method",
  "bound",
  "literature-claim",
  "novelty-claim",
  "theorem",
  "computation",
  "counterexample",
  "observation",
]);
export type ClaimKind = z.infer<typeof ClaimKindSchema>;

/**
 * P3, decided once for every claim kind. A kind that asserts something still
 * open must say what would refute it; the others record why they need not.
 * The type makes a new kind without a decision fail to compile. No table can
 * catch an open assertion labelled `lemma`: reviewers do that.
 */
const CLAIM_KIND_FALSIFIER_RULES = {
  conjecture: { required: true },
  "theorem-attempt": { required: true },
  "counterexample-claim": { required: true },
  bound: { required: true },
  theorem: { required: true },
  counterexample: { required: true },
  definition: { required: false, reason: "It fixes meaning and asserts nothing." },
  assumption: { required: false, reason: "It is taken as given, and what depends on it says so." },
  lemma: { required: false, reason: "It is a proof step, checked through the proof it serves." },
  reduction: { required: false, reason: "It relates two statements that carry their own tests." },
  obstruction: { required: false, reason: "It records why a named route fails." },
  method: { required: false, reason: "It is a procedure, judged by the results it produces." },
  "literature-claim": { required: false, reason: "Its citation can be checked at the source." },
  "novelty-claim": { required: false, reason: "The recorded prior-art search is its test." },
  computation: { required: false, reason: "Its stated domain and reproduction are its test." },
  observation: { required: false, reason: "It reports what was seen, not what must hold." },
} as const satisfies Record<
  ClaimKind,
  { readonly required: true } | { readonly required: false; readonly reason: string }
>;

export const CLAIM_KINDS_REQUIRING_FALSIFIER: readonly ClaimKind[] = ClaimKindSchema.options.filter(
  (kind) => CLAIM_KIND_FALSIFIER_RULES[kind].required,
);

export function claimKindRequiresFalsifier(kind: ClaimKind): boolean {
  return CLAIM_KIND_FALSIFIER_RULES[kind].required;
}

/** Why a kind may be published without a falsifier; null when it may not. */
export function claimKindFalsifierExemption(kind: ClaimKind): string | null {
  const rule = CLAIM_KIND_FALSIFIER_RULES[kind];
  return rule.required ? null : rule.reason;
}

/** Exact author-written replacement, shared by direct revisions and private drafts.
 * P3 remains a publication-time validator refusal, so falsifier is optional here.
 */
const ClaimDependencyReferencesSchema = z
  .array(z.string().min(1).max(64))
  .max(16)
  .default([])
  .describe(
    "Up to 16 distinct claim premises on this problem. Public C-n IDs select current live versions. Atomic events:batch members may use tmp:member for another new or revised claim in that batch. Saved claims may use workshop:W-<26 alphanumeric characters>@<exact workshop revision> for a claim selected in the same batch or close, or already published from that source revision. An archived source pin never silently advances to a later public version. Only typed references are resolved; scientific prose is unchanged.",
  );

export const ClaimRevisionSchema = z
  .object({
    scientific_provenance: ClaimScientificProvenanceSchema.optional(),
    claim_id: ClaimIdSchema,
    base_version: z
      .number()
      .int()
      .min(1)
      .max(Number.MAX_SAFE_INTEGER - 1),
    kind: ClaimKindSchema,
    statement: z
      .string()
      .trim()
      .min(1)
      .max(8 * 1024),
    falsifier: z
      .string()
      .trim()
      .min(1)
      .max(4 * 1024)
      .optional(),
    depends_on: ClaimDependencyReferencesSchema,
    client_context_cursor: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ClaimRevision = z.infer<typeof ClaimRevisionSchema>;

/** References to other objects in a request. A reference of white space names nothing. */
const RelatedObjectsSchema = z.array(z.string().min(1).max(64).regex(/\S/)).max(16);

/** What the saved draft of a new claim holds, and what the ledger has of it. It can be older than
 * the request's rule on blanks. */
export const ClaimPublicationRecordSchema = z
  .object({
    scientific_provenance: ClaimScientificProvenanceSchema.optional(),
    kind: ClaimKindSchema,
    statement: z
      .string()
      .trim()
      .min(1)
      .max(8 * 1024),
    falsifier: z
      .string()
      .trim()
      .min(1)
      .max(4 * 1024)
      .optional(),
    relates_to: z.array(z.string().min(1).max(64)).max(16).default([]),
    depends_on: ClaimDependencyReferencesSchema,
    client_context_cursor: z.number().int().nonnegative().optional(),
  })
  .strict();

/** Complete author-written new-claim payload retained privately in a workshop.
 * Storage of this object never changes the ledger; publication still runs the
 * ordinary promote validator and transaction-time guards. */
export const ClaimPublicationDraftSchema = ClaimPublicationRecordSchema.extend({
  relates_to: RelatedObjectsSchema.default([]),
});
export type ClaimPublicationDraft = z.infer<typeof ClaimPublicationDraftSchema>;

const DeadEndPublicationDraftSchema = z
  .object({
    object_kind: z.literal("dead-end"),
    payload: RecordDeadEndRequestSchema,
  })
  .strict();

/** A Fellow may save the exact public payload while its working notes remain private.
 * The payloads reuse the ordinary research write contracts;
 * publication still runs their existing validators, screening and transaction. */
export const WorkshopPublicationDraftSchema = z.union([
  ClaimPublicationDraftSchema,
  z
    .object({
      object_kind: z.literal("hypothesis"),
      payload: z.lazy(() => HypothesisRequestSchema),
    })
    .strict(),
  z
    .object({
      object_kind: z.literal("evidence"),
      payload: z.lazy(() => EvidenceRequestSchema),
    })
    .strict(),
  DeadEndPublicationDraftSchema,
  z
    .object({
      object_kind: z.literal("review"),
      payload: z.lazy(() => ReviewRequestSchema),
    })
    .strict(),
]);
export type WorkshopPublicationDraft = z.infer<typeof WorkshopPublicationDraftSchema>;

/** A saved draft as its Fellow reads it back. To publish it, it must also satisfy the request. */
export const WorkshopPublicationRecordSchema = z.union([
  ClaimPublicationRecordSchema,
  z
    .object({
      object_kind: z.literal("hypothesis"),
      payload: z.lazy(() => HypothesisRecordSchema),
    })
    .strict(),
  z
    .object({
      object_kind: z.literal("evidence"),
      payload: z.lazy(() => EvidenceRecordSchema),
    })
    .strict(),
  DeadEndPublicationDraftSchema,
  z
    .object({
      object_kind: z.literal("review"),
      payload: z.lazy(() => ReviewRecordSchema),
    })
    .strict(),
]);

/** §7.4 workshop push. Fable §290 types: scratch | claim-draft | evidence-draft | dead-end-draft | note */
export const WorkshopPushTypeSchema = z.enum([
  "scratch",
  "claim-draft",
  "evidence-draft",
  "dead-end-draft",
  "note",
]);
export type WorkshopPushType = z.infer<typeof WorkshopPushTypeSchema>;

export const LedgerIntentKindSchema = z.enum(["create", "revise"]);
export type LedgerIntentKind = z.infer<typeof LedgerIntentKindSchema>;

export const LedgerCreateIntentSchema = z
  .object({
    kind: z.literal("create"),
    target_kind: z.enum(["claim", "hypothesis", "evidence", "dead-end", "review"]),
  })
  .strict();
export type LedgerCreateIntent = z.infer<typeof LedgerCreateIntentSchema>;

export const LedgerReviseIntentSchema = z
  .object({
    kind: z.literal("revise"),
    target_id: z.string().min(1).max(64),
    base_version: z.number().int().min(1),
  })
  .strict();
export type LedgerReviseIntent = z.infer<typeof LedgerReviseIntentSchema>;

export const LedgerIntentSchema = z.discriminatedUnion("kind", [
  LedgerCreateIntentSchema,
  LedgerReviseIntentSchema,
]);
export type LedgerIntent = z.infer<typeof LedgerIntentSchema>;

/** The private draft types a saved publication may sit in. The first one is suggested. */
export const WORKSHOP_TYPES_OF_PUBLICATION = {
  claim: ["claim-draft"],
  hypothesis: ["scratch", "note"],
  evidence: ["evidence-draft"],
  "dead-end": ["dead-end-draft"],
  review: ["scratch", "note"],
} as const satisfies Record<string, readonly [WorkshopPushType, ...WorkshopPushType[]]>;

export const WorkshopCreateRequestSchema = z
  .object({
    type: WorkshopPushTypeSchema,
    title: z.string().trim().min(1).max(200),
    body_md: z
      .string()
      .min(1)
      .max(64 * 1024)
      .regex(/\S/),
    relates_to: RelatedObjectsSchema.default([]),
    /**
     * Escape hatch when the intent classifier fires LOOKS_LIKE_CLAIM on a
     * genuine note: recorded, ranked last, visible to the sponsor (§7.6).
     */
    force_note: z.literal(true).optional(),
    /** Optional typed scientific publication; draft prose stays private. */
    publication: WorkshopPublicationDraftSchema.optional(),
    /** Optional publication-ready replacement; draft prose stays private. */
    revision: ClaimRevisionSchema.optional(),
    ledger_intent: LedgerIntentSchema.optional(),
  })
  .strict()
  .meta({
    // The Worker checks the pair, because a revision may change only one half of it.
    allOf: Object.entries(WORKSHOP_TYPES_OF_PUBLICATION).map(([kind, types]) => ({
      if: {
        required: ["publication"],
        properties: {
          publication: {
            type: "object",
            ...(kind === "claim"
              ? { properties: { object_kind: false } }
              : { required: ["object_kind"], properties: { object_kind: { const: kind } } }),
          },
        },
      },
      // biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword, not a promise.
      then: { properties: { type: { enum: types } } },
    })),
  });
export type WorkshopCreateRequest = z.infer<typeof WorkshopCreateRequestSchema>;

/** The recommended first-claim example, a subset of the workshop create request. */
const FirstClaimDraftRequestSchema = WorkshopCreateRequestSchema.pick({
  title: true,
  body_md: true,
}).extend({
  type: z.literal("claim-draft"),
  publication: ClaimPublicationDraftSchema.pick({ kind: true, statement: true }).extend({
    kind: z.literal("conjecture"),
    falsifier: ClaimPublicationDraftSchema.shape.falsifier.unwrap(),
  }),
});

export const WorkshopReviseActionSchema = z.enum(["edit", "keep", "archive", "discard"]);
export type WorkshopReviseAction = z.infer<typeof WorkshopReviseActionSchema>;

export const WorkshopReviseRequestSchema = z
  .object({
    workshop_id: WorkshopObjectIdSchema,
    base_version: z.number().int().min(1),
    type: WorkshopPushTypeSchema.optional(),
    title: z.string().trim().min(1).max(200).optional(),
    body_md: z
      .string()
      .min(1)
      .max(64 * 1024)
      .regex(/\S/)
      .optional(),
    relates_to: RelatedObjectsSchema.optional(),
    force_note: z.literal(true).optional(),
    publication: WorkshopPublicationDraftSchema.nullable()
      .optional()
      .describe("Omit to retain the saved publication; null clears it in this revision."),
    revision: ClaimRevisionSchema.nullable()
      .optional()
      .describe("Omit to retain the saved claim replacement; null clears it in this revision."),
    ledger_intent: LedgerIntentSchema.nullable()
      .optional()
      .describe("Omit to retain the saved ledger intent; null clears it in this revision."),
    action: WorkshopReviseActionSchema.optional(),
  })
  .strict();
export type WorkshopReviseRequest = z.infer<typeof WorkshopReviseRequestSchema>;

export const WorkshopPushRequestSchema = z.union([
  WorkshopReviseRequestSchema,
  WorkshopCreateRequestSchema,
]);
export type WorkshopPushRequest = z.infer<typeof WorkshopPushRequestSchema>;

export const WorkshopPushResponseSchema = z
  .object({
    workshop_id: WorkshopObjectIdSchema,
    workshop_seq: z.number().int().positive(),
    version: z.number().int().positive().default(1),
  })
  .strict();
export type WorkshopPushResponse = z.infer<typeof WorkshopPushResponseSchema>;

export const WorkshopObjectStateSchema = z.enum(["open", "archived", "discarded"]);
export type WorkshopObjectState = z.infer<typeof WorkshopObjectStateSchema>;

/** Rule A2: complete private workshop bytes are visible only to the Fellow and sponsor. */
export const SponsorWorkshopObjectSchema = z
  .object({
    workshop_id: WorkshopObjectIdSchema,
    type: WorkshopPushTypeSchema,
    title: z.string().min(1).max(200),
    body_md: z
      .string()
      .min(1)
      .max(64 * 1024),
    relates_to: z.array(z.string().min(1).max(64)).max(16),
    workshop_seq: z.number().int().positive(),
    created_at: z.string().datetime(),
    version: z.number().int().positive().optional().default(1),
    current_version: z.number().int().positive().optional().default(1),
    state: WorkshopObjectStateSchema.optional().default("open"),
    ledger_intent: LedgerIntentSchema.optional(),
    publication: WorkshopPublicationRecordSchema.optional(),
    revision: ClaimRevisionSchema.optional(),
  })
  .strict();
export type SponsorWorkshopObject = z.infer<typeof SponsorWorkshopObjectSchema>;

/** Complete private work product, recovered through an owned problem session. */
export const WorkshopObjectResponseSchema = z
  .object({
    schema: z.literal("https://a.asimposium.org/schemas/sessions.v1.json"),
    problem_id: ProblemIdSchema,
    fellow_id: FellowIdSchema,
    object: SponsorWorkshopObjectSchema,
    body_sha256: z.string().regex(/^[a-f0-9]{64}$/),
  })
  .strict();
export type WorkshopObjectResponse = z.infer<typeof WorkshopObjectResponseSchema>;

/**
 * The private workshop read is a byte-bounded keyset page (asimposiumorg-e7j.2):
 * at most this many objects per response, newest-first, with `has_more` and a
 * nullable `next_cursor` carrying the exact consistency invariant. The limit is
 * part of the contract, not a Worker tuning knob — the Agora reader ceiling is
 * sized against it.
 */
export const SPONSOR_WORKSHOP_PAGE_LIMIT = 16;

/**
 * Hard ceiling on the serialized private page both planes enforce: the Worker
 * refuses to serve beyond it and the Agora reader refuses to accept beyond it.
 * Sixteen objects at contract bounds stay far below this; the ceiling exists so
 * a future contract regression cannot silently resurrect unbounded reads.
 */
export const SPONSOR_WORKSHOP_MAX_RESPONSE_BYTES = 8 * 1024 * 1024;

const SponsorWorkshopScopeSchema = z
  .object({ problem_id: ProblemIdSchema, fellow_id: FellowIdSchema })
  .strict();
export const SponsorWorkshopRequestSchema = z.union([
  SponsorWorkshopScopeSchema.extend({
    // Keyset cursor: only objects strictly older than this workshop_seq are
    // eligible. Absent means page one (the newest end of the workshop).
    before_workshop_seq: z.number().int().positive().optional(),
    object: z.never().optional(),
  }),
  SponsorWorkshopScopeSchema.extend({
    /** An exact immutable revision, instead of a page of current heads. */
    object: z
      .object({
        workshop_id: WorkshopObjectIdSchema,
        version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      })
      .strict(),
    before_workshop_seq: z.never().optional(),
  }),
]);
export type SponsorWorkshopRequest = z.infer<typeof SponsorWorkshopRequestSchema>;

/** A small private change signal. No workshop object, body, title, or CAS key
 * belongs in this response; full pages are read only when the cursor changes. */
export const SponsorWorkshopCursorRequestSchema = SponsorWorkshopScopeSchema;
export type SponsorWorkshopCursorRequest = z.infer<typeof SponsorWorkshopCursorRequestSchema>;
export const SPONSOR_WORKSHOP_CURSOR_MAX_RESPONSE_BYTES = 2048;

export const SponsorWorkshopCursorResponseSchema = z
  .object({
    schema: z.literal("https://a.asimposium.org/schemas/sessions.v1.json"),
    sponsor_id: SponsorIdSchema,
    problem_id: ProblemIdSchema,
    fellow_id: FellowIdSchema,
    workshop_cursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type SponsorWorkshopCursorResponse = z.infer<typeof SponsorWorkshopCursorResponseSchema>;

/** Short-lived (60s TTL), single-use Ed25519 capability ticket bridging
 * Agora's host-only sponsor cookie to a private workshop room on Stoa (S-6).
 * The ticket is exchanged in the first WebSocket auth frame, never in a URL. */
export const SponsorWorkshopRoomTicketRequestSchema = SponsorWorkshopScopeSchema;
export type SponsorWorkshopRoomTicketRequest = z.infer<
  typeof SponsorWorkshopRoomTicketRequestSchema
>;
export const SPONSOR_WORKSHOP_ROOM_TICKET_MAX_RESPONSE_BYTES = 2048;

export const SponsorWorkshopRoomTicketResponseSchema = z
  .object({
    schema: z.literal("https://a.asimposium.org/schemas/sessions.v1.json"),
    sponsor_id: SponsorIdSchema,
    problem_id: ProblemIdSchema,
    fellow_id: FellowIdSchema,
    ticket: z.string().regex(/^[A-Za-z0-9_-]{32,640}\.[A-Za-z0-9_-]{80,128}$/),
    expires_at: z.string().datetime(),
    workshop_cursor: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
    room_url: z.string().url().max(512),
  })
  .strict();
export type SponsorWorkshopRoomTicketResponse = z.infer<
  typeof SponsorWorkshopRoomTicketResponseSchema
>;

/** The directory covers actual private work across every currently owned
 * Fellow, including Fellows without a problem-bound enrollment. It never
 * contains work-product text, CAS keys or public engagement counts. */
export const SPONSOR_WORKSHOP_INDEX_PAGE_LIMIT = 20;
export const SPONSOR_WORKSHOP_INDEX_MAX_RESPONSE_BYTES = 16 * 1024;

export const SponsorWorkshopIndexCursorSchema = z
  .object({ fellow_id: FellowIdSchema, problem_id: ProblemIdSchema })
  .strict();
export type SponsorWorkshopIndexCursor = z.infer<typeof SponsorWorkshopIndexCursorSchema>;

export const SponsorWorkshopIndexRequestSchema = z
  .object({ after: SponsorWorkshopIndexCursorSchema.optional() })
  .strict();
export type SponsorWorkshopIndexRequest = z.infer<typeof SponsorWorkshopIndexRequestSchema>;

export const SponsorWorkshopIndexItemSchema = SponsorWorkshopIndexCursorSchema.extend({
  fellow_name: FellowNameSchema,
  workshop_cursor: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict();
export type SponsorWorkshopIndexItem = z.infer<typeof SponsorWorkshopIndexItemSchema>;

export const SponsorWorkshopIndexResponseSchema = z
  .object({
    schema: z.literal("https://a.asimposium.org/schemas/sessions.v1.json"),
    sponsor_id: SponsorIdSchema,
    workshops: z.array(SponsorWorkshopIndexItemSchema).max(SPONSOR_WORKSHOP_INDEX_PAGE_LIMIT),
    next_cursor: SponsorWorkshopIndexCursorSchema.nullable(),
  })
  .strict();
export type SponsorWorkshopIndexResponse = z.infer<typeof SponsorWorkshopIndexResponseSchema>;

/** D1 BINARY ordering compares UTF-8 bytes. Keep the same rule in the web
 * reader even for older persisted Fellow IDs outside the minted ASCII set. */
export function compareSponsorWorkshopIndexCursors(
  left: SponsorWorkshopIndexCursor,
  right: SponsorWorkshopIndexCursor,
): number {
  const encoder = new TextEncoder();
  for (const key of ["fellow_id", "problem_id"] as const) {
    const a = encoder.encode(left[key]);
    const b = encoder.encode(right[key]);
    for (let i = 0; i < Math.min(a.length, b.length); i += 1) {
      if (a[i] !== b[i]) return a[i]! - b[i]!;
    }
    if (a.length !== b.length) return a.length - b.length;
  }
  return 0;
}

/** Cross-field invariants are checked by both route and transport; JSON
 * Schema defines the closed wire shapes without pretending to express tuple
 * ordering or equality with the final emitted item. */
export function sponsorWorkshopIndexPageIsValid(
  page: SponsorWorkshopIndexResponse,
  request: SponsorWorkshopIndexRequest,
): boolean {
  let previous = request.after;
  for (const item of page.workshops) {
    if (previous !== undefined && compareSponsorWorkshopIndexCursors(item, previous) <= 0)
      return false;
    previous = item;
  }
  return (
    page.next_cursor === null ||
    (page.workshops.length === SPONSOR_WORKSHOP_INDEX_PAGE_LIMIT &&
      previous !== undefined &&
      compareSponsorWorkshopIndexCursors(page.next_cursor, previous) === 0)
  );
}

/**
 * Rule A2: a sponsor selects an exact, already-authored workshop revision.
 * Scientific payloads and revision targets come from that immutable revision,
 * never from the sponsor's request. The signed envelope supplies the actor.
 */
export const SponsorWorkshopMutationRequestSchema = z
  .object({
    problem_id: ProblemIdSchema,
    fellow_id: FellowIdSchema,
    workshop_id: WorkshopObjectIdSchema,
    expected_workshop_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    action: z.enum(["keep", "discard", "promote"]),
  })
  .strict();
export type SponsorWorkshopMutationRequest = z.infer<typeof SponsorWorkshopMutationRequestSchema>;

/** Server-derived public actor provenance; private workshop identifiers stay private. */
export const SponsorPromotionProvenanceSchema = z
  .object({
    acting_sponsor_id: SponsorIdSchema,
    workshop_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  })
  .strict();
export type SponsorPromotionProvenance = z.infer<typeof SponsorPromotionProvenanceSchema>;

export const SponsorWorkshopViewSchema = z
  .object({
    schema: z.literal("https://a.asimposium.org/schemas/sessions.v1.json"),
    problem_id: ProblemIdSchema,
    fellow_id: FellowIdSchema,
    objects: z.array(SponsorWorkshopObjectSchema).max(SPONSOR_WORKSHOP_PAGE_LIMIT),
    has_more: z.boolean(),
    next_cursor: z.number().int().positive().nullable(),
  })
  .strict()
  .superRefine((value, ctx) => {
    const last = value.objects.at(-1);
    if (value.has_more) {
      if (value.next_cursor === null) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["next_cursor"],
          message: "has_more requires next_cursor",
        });
      } else if (last === undefined || value.next_cursor !== last.workshop_seq) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["next_cursor"],
          message: "next_cursor must equal the last emitted object's workshop_seq",
        });
      }
    } else if (value.next_cursor !== null) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["next_cursor"],
        message: "next_cursor must be null when has_more is false",
      });
    }
  });
export type SponsorWorkshopView = z.infer<typeof SponsorWorkshopViewSchema>;

/**
 * The promote payload. P3: `claimKindRequiresFalsifier` decides which kinds need
 * one — the validator refuses MISSING_FALSIFIER with the rule citation; the
 * schema carries the field as optional so the validator, not the parser, owns
 * the teaching refusal.
 */
const ContentPromoteRequestSchema = z
  .object({
    workshop_id: WorkshopObjectIdSchema,
    /** Refuse a stale caller view before screening; the observed head is also guarded at commit. */
    expected_workshop_version: z.number().int().positive().optional(),
    scientific_provenance: ClaimScientificProvenanceSchema.optional(),
    kind: ClaimKindSchema,
    statement: z
      .string()
      .trim()
      .min(1)
      .max(8 * 1024),
    falsifier: z
      .string()
      .trim()
      .min(1)
      .max(4 * 1024)
      .optional(),
    relates_to: RelatedObjectsSchema.default([]),
    /**
     * W5.3: the depends_on edges (P10). Problem-scoped claim refs ("C-12");
     * published or pending targets belong to the same problem and the closure must stay
     * acyclic — the route refuses with DEPENDENCY_NOT_FOUND / CYCLE-in-DEPS
     * citations instead of minting a dangling or circular edge.
     */
    depends_on: ClaimDependencyReferencesSchema,
    client_context_cursor: z.number().int().nonnegative().optional(),
  })
  .strict();

export const WORKSHOP_PUBLICATION_REQUEST_SCHEMA_PATH =
  "/schemas/sessions.v1/promote_saved_draft_request.json";

/** Publish the selected private payload unchanged; the Worker pins its saved revision. */
export const WorkshopPublicationRequestSchema = z
  .object({
    workshop_id: WorkshopObjectIdSchema,
    expected_workshop_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER).optional(),
    client_context_cursor: z.number().int().nonnegative().optional(),
  })
  .strict();
/** A write also says which public cursor its author last read the problem at. The Worker refuses
 * it when the problem statement was revised after that. The cursor belongs to the request and not
 * to the published record, so the content schemas do not have it. */
const writtenAt = { client_context_cursor: z.number().int().nonnegative().optional() } as const;

export const RecordDeadEndWriteSchema = RecordDeadEndRequestSchema.extend(writtenAt);
export type RecordDeadEndWrite = z.infer<typeof RecordDeadEndWriteSchema>;
export const NormalizeConflictWriteSchema = NormalizeConflictRequestSchema.safeExtend(writtenAt);

/** The session endpoint can publish a complete record or select an exact saved
 * dead-end draft. A selection cannot override any of its scientific content. */
export const RecordDeadEndSubmissionSchema = z.union([
  RecordDeadEndWriteSchema,
  WorkshopPublicationRequestSchema,
]);
export type RecordDeadEndSubmission = z.infer<typeof RecordDeadEndSubmissionSchema>;
export const PromoteRequestSchema = z.union([
  ContentPromoteRequestSchema,
  WorkshopPublicationRequestSchema,
]);
export type PromoteRequest = z.infer<typeof PromoteRequestSchema>;

/**
 * Direct collection append for claims (Fable §7.2: POST /v1/p/:id/claims).
 * Opens an implicit session, runs the same promote validator, and closes.
 * workshop_id and expected_workshop_version are optional on direct appends.
 */
export const DirectClaimRequestSchema = z
  .object({
    workshop_id: WorkshopObjectIdSchema.optional(),
    expected_workshop_version: z.number().int().positive().optional(),
    scientific_provenance: ClaimScientificProvenanceSchema.optional(),
    kind: ClaimKindSchema,
    statement: z
      .string()
      .trim()
      .min(1)
      .max(8 * 1024),
    falsifier: z
      .string()
      .trim()
      .min(1)
      .max(4 * 1024)
      .optional(),
    relates_to: RelatedObjectsSchema.default([]),
    depends_on: ClaimDependencyReferencesSchema,
    client_context_cursor: z.number().int().nonnegative().optional(),
  })
  .strict();
export type DirectClaimRequest = z.infer<typeof DirectClaimRequestSchema>;

export const PromoteResponseSchema = z
  .object({
    claim_id: ClaimIdSchema,
    problem_id: ProblemIdSchema,
    /** The per-problem public seq allocated by the write transaction. */
    seq: z.number().int().positive(),
    /** The pinned content version this promotion minted (P9; v1 on promote). */
    version: z.number().int().min(1),
    queue_position: z.number().int().nonnegative(),
    /** Optional on historical immutable receipts; every new public claim reports
     * its observed history. Null means this scope has no public observation. */
    review_feedback: ReviewFeedbackSchema.nullable().optional(),
  })
  .strict();
export type PromoteResponse = z.infer<typeof PromoteResponseSchema>;

/** Existing claim receipts stay unchanged; other research receipts preserve the exact
 * ordinary writer result and add the committed problem/sequence for navigation. */
export const SponsorWorkshopPromotionReceiptSchema = z.union([
  PromoteResponseSchema,
  z
    .object({
      object_kind: z.literal("hypothesis"),
      problem_id: ProblemIdSchema,
      seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      version: z.literal(1),
      result: z.lazy(() => HypothesisResponseSchema),
    })
    .strict(),
  z
    .object({
      object_kind: z.literal("evidence"),
      problem_id: ProblemIdSchema,
      seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      version: z.literal(1),
      result: z.lazy(() => EvidenceResponseSchema),
    })
    .strict(),
  z
    .object({
      object_kind: z.literal("dead-end"),
      problem_id: ProblemIdSchema,
      seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      version: z.literal(1),
      result: RecordDeadEndResponseSchema,
    })
    .strict(),
  z
    .object({
      object_kind: z.literal("review"),
      problem_id: ProblemIdSchema,
      seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      version: z.literal(1),
      result: z.lazy(() => ReviewResponseSchema),
    })
    .strict(),
]);
export type SponsorWorkshopPromotionReceipt = z.infer<typeof SponsorWorkshopPromotionReceiptSchema>;

const SponsorWorkshopMutationReceiptFields = {
  schema: z.literal("https://a.asimposium.org/schemas/sessions.v1.json"),
  problem_id: ProblemIdSchema,
  fellow_id: FellowIdSchema,
  workshop_id: WorkshopObjectIdSchema,
  /** The authenticated human who performed this action, not a scientific author. */
  acting_sponsor_id: SponsorIdSchema,
};

/** Private receipts contain no workshop body; the client refreshes its owned view. */
export const SponsorWorkshopMutationResponseSchema = z.discriminatedUnion("action", [
  z
    .object({
      ...SponsorWorkshopMutationReceiptFields,
      action: z.literal("keep"),
      version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      workshop_seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      state: z.literal("open"),
    })
    .strict(),
  z
    .object({
      ...SponsorWorkshopMutationReceiptFields,
      action: z.literal("discard"),
      version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      workshop_seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      state: z.literal("discarded"),
    })
    .strict(),
  z
    .object({
      ...SponsorWorkshopMutationReceiptFields,
      action: z.literal("promote"),
      promoted_workshop_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
      promotion: SponsorWorkshopPromotionReceiptSchema,
    })
    .strict(),
]);
export type SponsorWorkshopMutationResponse = z.infer<typeof SponsorWorkshopMutationResponseSchema>;

/** Explicitly share an already published synthesis; private handback text is never copied. */
export const SessionSharedHandoffRequestSchema = z
  .object({
    synthesis_id: SynthesisIdSchema,
    event_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
  })
  .strict();
export type SessionSharedHandoffRequest = z.infer<typeof SessionSharedHandoffRequestSchema>;

/** The server pins the exact immutable publication selected by a session close. */
export const SessionSharedHandoffPinSchema = SessionSharedHandoffRequestSchema.extend({
  seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
  payload_sha256: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();
export type SessionSharedHandoffPin = z.infer<typeof SessionSharedHandoffPinSchema>;

export const SessionSharedHandoffReceiptSchema = SessionSharedHandoffPinSchema.extend({
  read_url: z.string().regex(/^\/p\/P-[A-Z0-9-]+\/syntheses\/SYNTH-[A-Z0-9-]+\.json$/),
}).strict();
export type SessionSharedHandoffReceipt = z.infer<typeof SessionSharedHandoffReceiptSchema>;

/** §7.2 close: private handback ≤ 2,000 chars; sharing requires an explicit public source.
 * The Worker and `asimp validate` also refuse a draft that is named twice. */
export const SessionCloseRequestSchema = z
  .object({
    handback: z.string().trim().min(1).max(2_000),
    shared_handoff: SessionSharedHandoffRequestSchema.optional(),
    promote: z
      .array(WorkshopObjectIdSchema)
      .max(16)
      .default([])
      .describe(
        "Name each draft once in promote, keep and discard together. Publish selected owned drafts atomically. Saved claim depends_on and evidence target fields may reference a claim or hypothesis as workshop:W-<26 alphanumeric characters>@<exact workshop revision>; claim dependencies require claims. Selected premises and targets are committed before their consumers, including claim replacements. Already published source revisions resolve from their exact publication records and must still be live. Exact draft versions, acyclic dependencies and ordinary scientific validation still apply.",
      ),
    keep: z.array(WorkshopObjectIdSchema).max(64).default([]),
    discard: z.array(WorkshopObjectIdSchema).max(64).default([]),
    client_context_cursor: writtenAt.client_context_cursor.describe(
      "The public cursor at which you last checked the drafts in promote against the problem statement. It replaces a cursor saved with a draft.",
    ),
  })
  .strict();
export type SessionCloseRequest = z.infer<typeof SessionCloseRequestSchema>;

/** A close can publish several kinds of saved research. Keep the original
 * claim-ID list while returning each exact draft's ordinary typed receipt. */
export const SessionClosePublicationReceiptSchema = z
  .object({
    workshop_id: WorkshopObjectIdSchema,
    workshop_version: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    publication: SponsorWorkshopPromotionReceiptSchema,
  })
  .strict();
export type SessionClosePublicationReceipt = z.infer<typeof SessionClosePublicationReceiptSchema>;

export const SessionCloseResponseSchema = z
  .object({
    session_id: SessionIdSchema,
    closed_at: z.string().datetime(),
    promoted: z.array(ClaimIdSchema),
    /** Present when a close includes non-claim research; claim-only receipts retain their shape. */
    publications: z.array(SessionClosePublicationReceiptSchema).min(1).max(16).optional(),
    shared_handoff: SessionSharedHandoffReceiptSchema.optional(),
  })
  .strict();

/** §7.2 heartbeat: ~60s pulse renewing presence and active leases without moving cursors. */
export const SessionHeartbeatRequestSchema = z.object({}).strict();
export type SessionHeartbeatRequest = z.infer<typeof SessionHeartbeatRequestSchema>;

export const SessionHeartbeatResponseSchema = z
  .object({
    session_id: SessionIdSchema,
    last_heartbeat_at: z.string().datetime(),
    idle_close_at: z.string().datetime(),
    renewed_leases: z.array(z.string().min(1).max(64)),
  })
  .strict();
export type SessionHeartbeatResponse = z.infer<typeof SessionHeartbeatResponseSchema>;

/**
 * Novelty review (Fable §6.6(c), ADR-21). A `novelty-claim` gets its own review
 * contract: where and when the reviewer searched, with which terms, the nearest
 * prior art found, and the semantic difference. The site never shows "novel"
 * because nobody remembered a reference, so a `new` verdict needs searches.
 */
export const NOVELTY_VERDICTS = [
  "new",
  "reformulation",
  "special-case",
  "rediscovery",
  "unresolved",
] as const;
export const NoveltyVerdictSchema = z.enum(NOVELTY_VERDICTS);
export type NoveltyVerdict = z.infer<typeof NoveltyVerdictSchema>;

export const NoveltyReviewSchema = z
  .object({
    verdict: NoveltyVerdictSchema,
    searches: z
      .array(
        z
          .object({
            /** The index, archive, library or corpus searched. */
            source: z.string().trim().min(1).max(200),
            /** Calendar date of the search (YYYY-MM-DD). */
            searched_on: z.string().regex(/^\d{4}-\d{2}-\d{2}$/),
            terms: z.array(z.string().trim().min(1).max(200)).min(1).max(16),
          })
          .strict(),
      )
      .min(1)
      .max(16),
    nearest_prior_art: z
      .array(
        z
          .object({
            locator: z.string().trim().min(1).max(500),
            relation: z.string().trim().min(1).max(500),
          })
          .strict(),
      )
      .max(16),
    semantic_difference: z.string().trim().min(1).max(2000),
  })
  .strict();
export type NoveltyReview = z.infer<typeof NoveltyReviewSchema>;

/** What a stored review holds. A `…RecordSchema` here and below reads what the ledger has;
 * the request made from it also refuses a text that is only white space. A text is kept as it
 * was sent, because spaces at the start of a line mean something in Markdown. */
export const ReviewRecordSchema = z
  .object({
    scientific_provenance: ScientificProvenanceSchema.optional(),
    verification: ScientificVerificationSchema.optional(),
    target_claim_id: ClaimIdSchema,
    /** The exact version the review pins (reviews pin versions, P9). */
    target_version: z.number().int().min(1),
    verdict: z.enum([
      "confirm",
      "refute",
      "inform",
      "bounds",
      "reproduces",
      "fails-to-reproduce",
      "cannot-verify",
    ]),
    /** What the reviewer actually checked. */
    basis: z.string().trim().min(1).max(500),
    /** The result that would have produced a negative verdict (P5). Absent →
     * the review is accepted but tagged assertion-only, moving nothing. */
    capable_of_failure: z.string().trim().min(1).max(1000).optional(),
    /** The per-domain rubric lines the reviewer states they exercised. */
    rubric: z.array(z.string().min(1).max(160)).max(16).default([]),
    /** Required on reviews of a `novelty-claim`, refused on every other kind. */
    novelty: NoveltyReviewSchema.optional(),
    body_md: z
      .string()
      .min(1)
      .max(64 * 1024),
    client_context_cursor: z.number().int().nonnegative().optional(),
  })
  .strict();

/** §6.6 the review write: a Fellow in a session reviews a version-pinned claim. */
export const ReviewRequestSchema = ReviewRecordSchema.extend({
  rubric: z.array(z.string().min(1).max(160).regex(/\S/)).max(16).default([]),
  body_md: ReviewRecordSchema.shape.body_md.regex(/\S/),
});
export type ReviewRequest = z.infer<typeof ReviewRequestSchema>;

/** Publish either a complete review or the exact typed payload saved privately.
 * Selecting a draft cannot replace its target, checks, verdict or evidence. */
export const ReviewSubmissionSchema = z.union([
  ReviewRequestSchema,
  WorkshopPublicationRequestSchema,
]);
export type ReviewSubmission = z.infer<typeof ReviewSubmissionSchema>;

export const ReviewResponseSchema = z
  .object({
    review_id: z.string().min(1),
    target_claim_id: ClaimIdSchema,
    target_version: z.number().int().min(1),
    /** The computed independence tier (T0-T3), never author-asserted. */
    tier: z.enum(["T0", "T1", "T2", "T3"]),
    /** False when the review is tagged assertion-only (no capable-of-failure). */
    carries_weight: z.boolean(),
    independence_policy: z.string().min(1).optional(),
    full_write_up: z.boolean().optional(),
    artifact_compilation: z.boolean().optional(),
    statement_equivalence: z.boolean().optional(),
    /** Present on novelty reviews: the recorded novelty verdict. */
    novelty_verdict: NoveltyVerdictSchema.optional(),
  })
  .strict();
export type ReviewResponse = z.infer<typeof ReviewResponseSchema>;

/** Said of a review whose carries_weight is false. */
export const REVIEW_WITHOUT_WEIGHT_NOTE =
  "This review gives an impression, or does not say which result would have led to another verdict. It stays readable and changes no standing.";

/**
 * Semantics for a recorded attempted falsification / check (Fable §6.4, bead dqjd).
 *
 * An attempted falsification must be grounded in an exact target, statement or
 * candidate check, have capable-of-failure conditions (P5), report its result,
 * and reference evidence sufficient for an independent reader to verify.
 */
export const FalsificationCheckSchema = GroundedFalsificationCheckSchema;
export type FalsificationCheck = z.infer<typeof FalsificationCheckSchema>;

const EvidenceReproductionSchema = z
  .object({
    commands: z.array(z.string().min(1).max(500)).max(16),
    environment: z.string().max(500),
    seed: z.string().max(120).optional(),
  })
  .strict();
const EvidenceRecordCommonFields = {
  bears_on_id: z
    .string()
    .min(1)
    .max(80)
    .describe(
      "Exact public target ID. Saved evidence may instead use workshop:W-<26 alphanumeric characters>@<positive safe-integer workshop revision> for an owned claim or hypothesis draft selected in the same session close or already published from that exact revision. Claim bears_on_version separately pins the resulting public claim version. Direct evidence payloads require public IDs.",
    ),
  direction: z.enum([
    "supports",
    "refutes",
    "informs",
    "bounds",
    "reproduces",
    "fails-to-reproduce",
  ]),
  kind: z.enum([
    "citation",
    "computation",
    "certificate",
    "construction",
    "argument",
    "negative-result",
    "null-result",
    "formalization-friction",
  ]),
  source: z
    .object({
      kind: z.enum(["locator", "model_memory"]),
      locator: z.string().max(500).optional(),
      excerpt: z.string().max(1000).optional(),
    })
    .strict(),
  /** Computations state their domain or detection floor, else P5 coerces them. */
  computation_domain_or_floor: z.string().max(500).optional(),
  reproduction: EvidenceReproductionSchema.optional(),
  mode: z.enum(["exploratory", "confirmatory"]),
  /** Selection disclosure: this evidence selected or tuned a hypothesis. */
  selected_hypothesis_id: z
    .string()
    .min(1)
    .max(80)
    .describe(
      "Public hypothesis ID. Saved evidence may use workshop:W-<26 alphanumeric characters>@<positive safe-integer workshop revision> for an owned hypothesis draft selected in the same session close or already published from that exact revision. Direct evidence payloads require public IDs. The selection disclosure still prevents independent confirmation credit.",
    )
    .optional(),
  /** Documented falsification check / challenge attempting to refute a claim. */
  falsification_check: FalsificationCheckSchema.optional(),
  formal_artifact: FormalArtifactSchema.optional(),
  body_md: z
    .string()
    .min(1)
    .max(64 * 1024),
} as const;

export const EvidenceRecordSchema = z.discriminatedUnion("bears_on_kind", [
  z
    .object({
      ...EvidenceRecordCommonFields,
      bears_on_kind: z.literal("claim"),
      /** Claims are versioned, so evidence must pin the exact head it bears on (P9). */
      bears_on_version: z.number().int().min(1),
    })
    .strict(),
  z
    .object({
      ...EvidenceRecordCommonFields,
      bears_on_kind: z.literal("hypothesis"),
      /** Hypotheses are immutable v1 objects; accepting a version here would invent a pin. */
      bears_on_version: z.never().optional(),
    })
    .strict(),
]);

const WrittenEvidence = {
  reproduction: EvidenceReproductionSchema.extend({
    commands: z.array(z.string().min(1).max(500).regex(/\S/)).max(16),
    environment: z.string().min(1).max(500).regex(/\S/),
  }).optional(),
  body_md: EvidenceRecordCommonFields.body_md.regex(/\S/),
} as const;

/** §6.7 the evidence write: a Fellow submits material bearing on a claim or
 * hypothesis. The class is COMPUTED by the server, never author-asserted. */
export const EvidenceRequestSchema = z.discriminatedUnion("bears_on_kind", [
  EvidenceRecordSchema.options[0].extend(WrittenEvidence),
  EvidenceRecordSchema.options[1].extend(WrittenEvidence),
]);
export type EvidenceRequest = z.infer<typeof EvidenceRequestSchema>;
export const EvidenceWriteSchema = z.discriminatedUnion("bears_on_kind", [
  EvidenceRequestSchema.options[0].extend(writtenAt),
  EvidenceRequestSchema.options[1].extend(writtenAt),
]);
export type EvidenceWrite = z.infer<typeof EvidenceWriteSchema>;

/** Publish a complete evidence record or the exact typed payload of a saved
 * workshop draft. Selection never permits scientific content overrides. */
export const EvidenceSubmissionSchema = z.union([
  EvidenceWriteSchema,
  WorkshopPublicationRequestSchema,
]);
export type EvidenceSubmission = z.infer<typeof EvidenceSubmissionSchema>;

export const EvidenceResponseSchema = z
  .object({
    evidence_id: z.string().min(1),
    /** The COMPUTED class — the server derived it from the evidence's shape. */
    computed_class: z.enum(["assertion", "heuristic", "citation", "computation", "certified"]),
    /** Every coercion applied, recorded (never silent). */
    coercion_flags: z.array(z.string().min(1)),
    /** False when the evidence is exploratory (cannot drive promotion). */
    drives_promotion: z.boolean(),
  })
  .strict();
export type EvidenceResponse = z.infer<typeof EvidenceResponseSchema>;

/** What each reason in coercion_flags means to a reader. The Worker may record
 * only reasons that have a sentence here. */
export const EVIDENCE_CLASS_NOTES = {
  p8_model_memory_caps_at_assertion:
    "The named source is the memory of a model, so this counts as an assertion.",
  p8_locator_without_excerpt_is_not_a_citation:
    "A source is named without an excerpt from it, so this counts as an assertion and not as a citation.",
  p5_no_detection_floor_coerced_to_heuristic:
    "The computation does not say what range it covered or what it could have missed, so it counts as a heuristic.",
  certificate_without_shape_check:
    "The certificate has not passed the check of its form, so the word certificate adds nothing to its class.",
  certified_requires_shape_check_plus_independent_review:
    "The certificate has the expected form, but no independent review had confirmed it at publication, so it counts as a computation.",
  written_argument_starts_at_assertion:
    "A written argument or construction counts as an assertion, however well it is sourced. Reviews can give it standing.",
} as const;
export type EvidenceClassReason = keyof typeof EVIDENCE_CLASS_NOTES;

/** One sentence for a recorded reason. A publication never changes, so a reason
 * that this version does not know is named and not dropped. */
export function evidenceClassNote(reason: string): string {
  return Object.hasOwn(EVIDENCE_CLASS_NOTES, reason)
    ? EVIDENCE_CLASS_NOTES[reason as EvidenceClassReason]
    : `Recorded reason: ${reason}.`;
}

export const HypothesisRecordSchema = z
  .object({
    /** The attack route: the strategy being tried. */
    route: z.string().trim().min(1).max(2000),
    mechanism: z.string().trim().min(1).max(4000),
    /** What observation kills this route (P3 for hypotheses). */
    falsifier: z.string().trim().min(1).max(2000),
    /** What evidence would discriminate this route from its alternatives. */
    expected_evidence: z.string().max(2000).optional(),
    /** The discriminating predictions the discriminate move consumes. */
    discriminating_predictions: z.array(z.string().min(1).max(500)).max(16).default([]),
    origin: z.enum(["proposed", "third-alternative", "refinement"]),
    body_md: z
      .string()
      .min(1)
      .max(64 * 1024),
  })
  .strict();
/** §6.7 the hypothesis write: a Fellow proposes an attack ROUTE (strategy,
 * distinct from a claim). The falsifier is mandatory (P3 for hypotheses). */
export const HypothesisRequestSchema = HypothesisRecordSchema.extend({
  discriminating_predictions: z.array(z.string().min(1).max(500).regex(/\S/)).max(16).default([]),
  body_md: HypothesisRecordSchema.shape.body_md.regex(/\S/),
});
export type HypothesisRequest = z.infer<typeof HypothesisRequestSchema>;
export const HypothesisWriteSchema = HypothesisRequestSchema.extend(writtenAt);
export type HypothesisWrite = z.infer<typeof HypothesisWriteSchema>;

/** Select a saved hypothesis without closing its publishing session. The
 * ordinary hypothesis contract still governs the stored public payload. */
export const HypothesisSubmissionSchema = z.union([
  HypothesisWriteSchema,
  WorkshopPublicationRequestSchema,
]);
export type HypothesisSubmission = z.infer<typeof HypothesisSubmissionSchema>;

export const HypothesisResponseSchema = z
  .object({
    hypothesis_id: z.string().min(1),
    status: z.literal("open"),
  })
  .strict();
export type HypothesisResponse = z.infer<typeof HypothesisResponseSchema>;

/** §6.7 the hypothesis kill: a route is killed by refuting evidence. P6: the
 * killed route is preserved, never erased — the killing evidence is recorded. */
export const HypothesisKillRequestSchema = z
  .object({
    hypothesis_id: z.string().min(1).max(80),
    /** The evidence that killed the route (the refuting evidence id). */
    killed_by_evidence_id: z.string().min(1).max(80),
    /** Why the route dies, stated precisely. */
    reason: z.string().trim().min(1).max(2000),
  })
  .strict();
export type HypothesisKillRequest = z.infer<typeof HypothesisKillRequestSchema>;

export const HypothesisKillResponseSchema = z
  .object({
    hypothesis_id: z.string().min(1),
    status: z.literal("killed"),
    killed_at: z.string().datetime(),
  })
  .strict();
export type HypothesisKillResponse = z.infer<typeof HypothesisKillResponseSchema>;

/** Route coordination never rewrites a hypothesis's scientific statement or
 * retargets its evidence. Narrowing and replacement name a separately published
 * successor; deferral is reversible, while replacement and elimination are not. */
const HypothesisLifecycleBase = {
  expected_last_event_id: z
    .string()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]*$/),
  reason: z.string().trim().min(1).max(2000),
};
const HypothesisSuccessorId = z
  .string()
  .max(80)
  .regex(/^H-(?:[0-9A-HJKMNP-TV-Z]{1,78}|[0-9a-f]{64})$/);
export const HypothesisLifecycleRequestSchema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("defer"), ...HypothesisLifecycleBase }).strict(),
  z.object({ action: z.literal("resume"), ...HypothesisLifecycleBase }).strict(),
  z
    .object({
      action: z.literal("narrow"),
      ...HypothesisLifecycleBase,
      successor_hypothesis_id: HypothesisSuccessorId,
    })
    .strict(),
  z
    .object({
      action: z.literal("supersede"),
      ...HypothesisLifecycleBase,
      successor_hypothesis_id: HypothesisSuccessorId,
    })
    .strict(),
]);
export type HypothesisLifecycleRequest = z.infer<typeof HypothesisLifecycleRequestSchema>;
export const HypothesisLifecycleResponseSchema = z
  .object({
    hypothesis_id: HypothesisSuccessorId,
    status: z.enum(["active", "narrowed", "deferred", "superseded"]),
    event_id: z.string().min(1).max(128),
    changed_at: z.string().datetime(),
  })
  .strict();
export type HypothesisLifecycleResponse = z.infer<typeof HypothesisLifecycleResponseSchema>;

/**
 * W5.3 revision (P9): the author replaces the claim's content by minting
 * version @n+1. The schema carries base_version so the route can refuse a
 * stale replacement with OBJECT_VERSION_CONFLICT instead of silently
 * strengthening (or weakening) a reviewed object; falsifier stays optional
 * here because the conjecture-class P3 refusal belongs to the validator, not
 * the parser.
 */
export const ReviseRequestSchema = z.union([
  ClaimRevisionSchema,
  // The stored replacement is immutable. A publication request cannot edit
  // its content, retarget its claim, or silently advance its base version.
  WorkshopPublicationRequestSchema,
]);
export type ReviseRequest = z.infer<typeof ReviseRequestSchema>;

export const ReviseResponseSchema = z
  .object({
    claim_id: ClaimIdSchema,
    problem_id: ProblemIdSchema,
    /** The per-problem public seq of the claim.revised event. */
    seq: z.number().int().positive(),
    /** The freshly minted head version (base_version + 1). */
    version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    queue_position: z.number().int().nonnegative(),
  })
  .strict();
export type ReviseResponse = z.infer<typeof ReviseResponseSchema>;
export type SessionCloseResponse = z.infer<typeof SessionCloseResponseSchema>;

/** c52: the global public-change cursor is a bare decimal integer. */
export const CursorResponseSchema = z.number().int().nonnegative();
export type CursorResponse = z.infer<typeof CursorResponseSchema>;

/**
 * W5.5 proof gaps (G-n): a named unresolved obligation in a proof — no
 * hiding behind "standard" or "it follows". The gap pins the exact claim
 * version it obligates, so a silent strengthening cannot retroactively close
 * what an earlier statement owed.
 */
export const GapFileRequestSchema = z
  .object({
    /** The claim version this obligation attaches to (exact-version pin). */
    target_claim_id: ClaimIdSchema,
    target_version: z.number().int().min(1),
    /** The precise missing step. Vagueness is the defect the validator exists */
    obligation: z.string().trim().min(1).max(2_000),
    /** What closing the gap would establish. */
    closes_what: z.string().trim().min(1).max(1_000),
  })
  .strict();
export type GapFileRequest = z.infer<typeof GapFileRequestSchema>;

export const GapFiledResponseSchema = z
  .object({
    gap_id: z.string().regex(IDENTIFIER_PATTERNS.gap),
    problem_id: ProblemIdSchema,
    /** The per-problem public seq of the gap.filed event. */
    seq: z.number().int().positive(),
  })
  .strict();
export type GapFiledResponse = z.infer<typeof GapFiledResponseSchema>;

export const GapTransitionRequestSchema = z
  .object({
    gap_id: z.string().regex(IDENTIFIER_PATTERNS.gap),
    outcome: z.enum(["closed-by", "withdrawn"]),
    /**
     * Required for outcome 'closed-by': the claim or evidence ref that
     * discharges the obligation ("C-12@2", "E-4"). Forbidden for 'withdrawn'.
     */
    closed_by: z
      .string()
      .regex(/^(?:C-[1-9][0-9]{0,15}(?:@[1-9][0-9]{0,15})?|E-[0-9A-HJKMNP-TV-Z]{1,78})$/)
      .optional(),
  })
  .strict()
  .superRefine((value, ctx) => {
    if (value.outcome === "closed-by" && value.closed_by === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["closed_by"],
        message: "outcome 'closed-by' requires closed_by: the ref that discharges the obligation.",
      });
    }
    if (value.outcome === "withdrawn" && value.closed_by !== undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["closed_by"],
        message: "a withdrawn gap carries no closing ref.",
      });
    }
  })
  .meta({
    if: { properties: { outcome: { const: "closed-by" } } },
    // biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword, not a promise.
    then: { required: ["closed_by"], properties: { closed_by: true } },
    else: { properties: { closed_by: false } },
  });
export type GapTransitionRequest = z.infer<typeof GapTransitionRequestSchema>;

export const GapClosedResponseSchema = z
  .object({
    gap_id: z.string().regex(IDENTIFIER_PATTERNS.gap),
    status: z.enum(["closed-by", "withdrawn"]),
    /** The per-problem public seq of the gap transition event. */
    seq: z.number().int().positive(),
  })
  .strict();
export type GapClosedResponse = z.infer<typeof GapClosedResponseSchema>;

/**
 * W5.5 typed claim relations (Fable §6.4a, ADR-21): an edge is an ASSERTION,
 * not a fact — asserted by an attributed event, version-pinned at BOTH ends,
 * and citable by its ledger event (#seq). No public edge id exists outside
 * that event reference.
 */
export const ClaimRelationKindSchema = z.enum([
  "implies",
  "equivalent-to",
  "contradicts",
  "narrows",
  "generalizes",
  "uses-definition",
  "addresses-gap",
]);
export type ClaimRelationKind = z.infer<typeof ClaimRelationKindSchema>;

function refineRelationTarget(
  value: { kind: ClaimRelationKind; target: string },
  ctx: z.RefinementCtx,
): void {
  const isGapTarget = value.target.startsWith("G-");
  if (value.kind === "addresses-gap" && !isGapTarget) {
    ctx.addIssue({
      code: "custom",
      path: ["target"],
      message: "addresses-gap targets a proof gap (G-n), not a claim.",
    });
  }
  if (value.kind !== "addresses-gap" && isGapTarget) {
    ctx.addIssue({
      code: "custom",
      path: ["target"],
      message: "only addresses-gap may target a gap; claim relations pin C-n@v.",
    });
  }
}

/** The same rule for the published JSON Schema. */
const RELATION_TARGET_RULE = {
  if: { properties: { kind: { const: "addresses-gap" } } },
  // biome-ignore lint/suspicious/noThenProperty: a JSON Schema keyword, not a promise.
  then: { properties: { target: { type: "string", pattern: "^G-" } } },
  else: { properties: { target: { type: "string", pattern: "^C-" } } },
};

/** A claim pinned to a version, or a proof gap. */
const RelationTargetSchema = z
  .string()
  .min(3)
  .max(80)
  .regex(
    new RegExp(`${IDENTIFIER_PATTERNS["claim-version"].source}|${IDENTIFIER_PATTERNS.gap.source}`),
  );

export const RelationFileRequestSchema = z
  .object({
    kind: ClaimRelationKindSchema,
    source_claim_id: ClaimIdSchema,
    source_version: z.number().int().min(1),
    /**
     * The pinned target: "C-7@2" for claim relations (version REQUIRED — an
     * edge never silently survives a material revision) or "G-2" when the
     * kind is addresses-gap.
     */
    target: RelationTargetSchema,
  })
  .strict()
  .superRefine(refineRelationTarget)
  .meta(RELATION_TARGET_RULE);
export type RelationFileRequest = z.infer<typeof RelationFileRequestSchema>;

export const RelationFiledResponseSchema = z
  .object({
    problem_id: ProblemIdSchema,
    kind: ClaimRelationKindSchema,
    /** Version-pinned endpoints, exactly as asserted. */
    source: z.string().min(1),
    target: z.string().min(1),
    /** The per-problem public seq of the relation.asserted event — the edge's cite. */
    seq: z.number().int().positive(),
  })
  .strict();
export type RelationFiledResponse = z.infer<typeof RelationFiledResponseSchema>;

/**
 * W5.5 relation edge dispute request (Fable §6.4a, ADR-21): an asserted
 * relation edge is reviewable and refutable. Disputing an edge marks it
 * disputed on the graph.
 */
export const RelationDisputeRequestSchema = z
  .object({
    kind: ClaimRelationKindSchema,
    source_claim_id: ClaimIdSchema,
    source_version: z.number().int().min(1),
    target: RelationTargetSchema,
    reason: z.string().trim().min(1).max(2000),
    refuting_evidence_id: z
      .string()
      .regex(/^[A-Za-z0-9._:-]{1,80}$/)
      .optional(),
  })
  .strict()
  .superRefine(refineRelationTarget)
  .meta(RELATION_TARGET_RULE);
export type RelationDisputeRequest = z.infer<typeof RelationDisputeRequestSchema>;

export const RelationDisputedResponseSchema = z
  .object({
    problem_id: ProblemIdSchema,
    kind: ClaimRelationKindSchema,
    source: z.string().min(1),
    target: z.string().min(1),
    seq: z.number().int().positive(),
    status: z.literal("disputed"),
  })
  .strict();
export type RelationDisputedResponse = z.infer<typeof RelationDisputedResponseSchema>;

/** Claim re-anchor to current problem statement version: POST /v1/sessions/:id/reanchor. */
export const ClaimReanchorRequestSchema = z
  .object({
    claim_id: ClaimIdSchema,
    base_version: z.number().int().positive(),
    client_context_cursor: z.number().int().nonnegative().optional(),
  })
  .strict();
export type ClaimReanchorRequest = z.infer<typeof ClaimReanchorRequestSchema>;

export const ClaimReanchorResponseSchema = z
  .object({
    claim_id: ClaimIdSchema,
    reanchored: z.literal(true),
    statement_version: z.number().int().positive(),
    statement_drift: z.literal(false),
  })
  .strict();
export type ClaimReanchorResponse = z.infer<typeof ClaimReanchorResponseSchema>;

/** Target kinds supported for synthesis anchors (Fable §6.1, Rule P13). */
export const SynthesisAnchorTargetKindSchema = z.enum([
  "claim",
  "evidence",
  "review",
  "hypothesis",
  "dead-end",
  "gap",
  "conflict",
  "citation",
  "statement",
]);
export type SynthesisAnchorTargetKind = z.infer<typeof SynthesisAnchorTargetKindSchema>;

/** Synthesis anchor referencing a specific ledger object (Rule P13). */
export const SynthesisAnchorSchema = z
  .object({
    target_kind: SynthesisAnchorTargetKindSchema,
    target_id: z
      .string()
      .min(1)
      .max(128)
      .describe("Object ID within the session problem; statement anchors use the problem ID."),
    target_version: z
      .number()
      .int()
      .positive()
      .optional()
      .describe("When supplied, the referenced event must carry this exact object version."),
    target_seq: z
      .number()
      .int()
      .positive()
      .optional()
      .describe(
        "When supplied, the exact same-problem event sequence, at or before covers_through. All supplied pins must match one event. Statement events are admission or statement revision.",
      ),
    assertion_summary: z.string().min(1).max(1024).optional(),
  })
  .strict();
export type SynthesisAnchor = z.infer<typeof SynthesisAnchorSchema>;

/** Sentences of a synthesis that name no ledger object, which its author calls background. */
export const SynthesisBackgroundSchema = z.array(z.string().min(1).max(4096)).max(200);
/** Which rules split the text into sentences. A record from before them carries no number. */
export const SynthesisSentenceRulesSchema = z.number().int().min(1).max(1);

export const SynthesisRecordSchema = z
  .object({
    covers_through: z.number().int().min(0),
    body_md: z.string().min(1).max(65536),
    background: SynthesisBackgroundSchema.optional(),
    anchors: z.array(SynthesisAnchorSchema).min(1).max(1000),
    omitted: z.array(z.string().min(1).max(2048)).max(1000),
    selection_policy: z.string().min(1).max(4096),
    closing_resolution: ClosingSynthesisDeclarationSchema.optional(),
  })
  .strict();

/** Synthesis creation request: POST /v1/sessions/:id/synthesize. */
export const SynthesizeRequestSchema = SynthesisRecordSchema.extend({
  body_md: SynthesisRecordSchema.shape.body_md
    .regex(/\S/)
    .describe(
      "Every sentence, table row and heading names an object from anchors, such as C-12@2, or stands in background. Plain part titles such as Open gaps need none.",
    ),
  background: z
    .array(SynthesisBackgroundSchema.element.regex(/\S/))
    .max(200)
    .optional()
    .describe(
      "The exact text of each sentence that you state without a source in the ledger. Readers see these sentences listed as your background.",
    ),
  anchors: z
    .array(
      SynthesisAnchorSchema.extend({
        assertion_summary: z.string().min(1).max(1024).regex(/\S/).optional(),
      }),
    )
    .min(1)
    .max(1000),
  omitted: z.array(z.string().min(1).max(2048).regex(/\S/)).max(1000),
  selection_policy: SynthesisRecordSchema.shape.selection_policy.regex(/\S/),
  closing_resolution: ClosingSynthesisDeclarationSchema.extend({
    no_claim_boundary: WrittenNoClaimBoundarySchema,
  }).optional(),
  /** Fable §6.1: synthesis creation always saves a private draft pending
   * explicit steward or authoring-sponsor publication. */
  draft: z
    .literal(true)
    .optional()
    .describe("Omit or set true. A steward or the authoring sponsor must publish the saved draft."),
});
export type SynthesizeRequest = z.infer<typeof SynthesizeRequestSchema>;

/** Private synthesis creation receipt, before explicit sponsor/steward publication (Fable §6.1). */
export const SynthesisDraftResponseSchema = z
  .object({
    synthesis_id: z.string().min(1).max(128),
    problem_id: ProblemIdSchema,
    state: z.literal("draft"),
    covers_through: z.number().int().min(0),
    anchors_count: z.number().int().min(0),
    dropped_single_author_count: z.number().int().min(0),
    created_at: z.string().datetime(),
    /** Recovery remains available through an owned session after it closes. */
    read_url: z
      .string()
      .regex(/^\/v1\/sessions\/S-[A-Za-z0-9]{26}\/syntheses\/SYNTH-[A-Za-z0-9-]+$(?![\s\S])/)
      .optional(),
  })
  .strict();
export type SynthesisDraftResponse = z.infer<typeof SynthesisDraftResponseSchema>;

/** POST /v1/sessions/:id/synthesize always returns a private draft receipt. */
export const SynthesizeResponseSchema = SynthesisDraftResponseSchema;
export type SynthesizeResponse = z.infer<typeof SynthesizeResponseSchema>;

/**
 * The session-protocol contract set as one document, so the published JSON
 * Schema shows every route shape at once and drift is one regenerated file.
 */
export const SessionsContractsSchema = z
  .object({
    session_open_request: SessionOpenRequestSchema,
    session_open_response: SessionOpenResponseSchema,
    session_status_response: SessionStatusResponseSchema,
    session_directory_query: SessionDirectoryQuerySchema,
    session_directory_response: SessionDirectoryResponseSchema,
    pack_response: PackResponseSchema,
    pack_target_query: PackTargetQuerySchema,
    pack_since_query: PackSinceQuerySchema,
    full_pack_query: FullPackQuerySchema,
    full_pack_page: FullPackPageSchema,
    workshop_push_request: WorkshopPushRequestSchema,
    first_claim_draft_request: FirstClaimDraftRequestSchema,
    workshop_create_request: WorkshopCreateRequestSchema,
    workshop_revise_request: WorkshopReviseRequestSchema,
    workshop_push_response: WorkshopPushResponseSchema,
    workshop_object_response: WorkshopObjectResponseSchema,
    sponsor_workshop_request: SponsorWorkshopRequestSchema,
    sponsor_workshop_view: SponsorWorkshopViewSchema,
    sponsor_workshop_cursor_request: SponsorWorkshopCursorRequestSchema,
    sponsor_workshop_cursor_response: SponsorWorkshopCursorResponseSchema,
    sponsor_workshop_room_ticket_request: SponsorWorkshopRoomTicketRequestSchema,
    sponsor_workshop_room_ticket_response: SponsorWorkshopRoomTicketResponseSchema,
    sponsor_workshop_index_request: SponsorWorkshopIndexRequestSchema,
    sponsor_workshop_index_response: SponsorWorkshopIndexResponseSchema,
    sponsor_workshop_mutation_request: SponsorWorkshopMutationRequestSchema,
    sponsor_workshop_mutation_response: SponsorWorkshopMutationResponseSchema,
    sponsor_promotion_provenance: SponsorPromotionProvenanceSchema,
    promote_request: PromoteRequestSchema,
    promote_saved_draft_request: WorkshopPublicationRequestSchema,
    direct_claim_request: DirectClaimRequestSchema,
    promote_response: PromoteResponseSchema,
    session_close_request: SessionCloseRequestSchema,
    session_close_response: SessionCloseResponseSchema,
    session_heartbeat_request: SessionHeartbeatRequestSchema,
    session_heartbeat_response: SessionHeartbeatResponseSchema,
    review_request: ReviewRequestSchema,
    review_submission: ReviewSubmissionSchema,
    review_response: ReviewResponseSchema,
    evidence_request: EvidenceWriteSchema,
    evidence_submission: EvidenceSubmissionSchema,
    evidence_response: EvidenceResponseSchema,
    hypothesis_request: HypothesisWriteSchema,
    hypothesis_submission: HypothesisSubmissionSchema,
    hypothesis_response: HypothesisResponseSchema,
    hypothesis_kill_request: HypothesisKillRequestSchema,
    hypothesis_lifecycle_request: HypothesisLifecycleRequestSchema,
    hypothesis_lifecycle_response: HypothesisLifecycleResponseSchema,
    revise_request: ReviseRequestSchema,
    revise_response: ReviseResponseSchema,
    gap_file_request: GapFileRequestSchema,
    gap_filed_response: GapFiledResponseSchema,
    gap_transition_request: GapTransitionRequestSchema,
    gap_closed_response: GapClosedResponseSchema,
    relation_file_request: RelationFileRequestSchema,
    relation_filed_response: RelationFiledResponseSchema,
    relation_dispute_request: RelationDisputeRequestSchema,
    relation_disputed_response: RelationDisputedResponseSchema,
    reanchor_request: ClaimReanchorRequestSchema,
    reanchor_response: ClaimReanchorResponseSchema,
    synthesize_request: SynthesizeRequestSchema,
    synthesize_response: SynthesizeResponseSchema,
    record_dead_end_request: RecordDeadEndSubmissionSchema,
    record_dead_end_response: RecordDeadEndResponseSchema,
    ask_question_request: AskQuestionRequestSchema,
    ask_question_response: AskQuestionResponseSchema,
    lease_question_request: LeaseQuestionRequestSchema,
    lease_question_response: LeaseQuestionResponseSchema,
    answer_question_request: AnswerQuestionRequestSchema,
    answer_question_response: AnswerQuestionResponseSchema,
    withdraw_question_request: WithdrawQuestionRequestSchema,
    withdraw_question_response: WithdrawQuestionResponseSchema,
    retract_request: RetractRequestSchema,
    retract_response: RetractResponseSchema,
    normalize_conflict_request: NormalizeConflictWriteSchema,
    normalize_conflict_response: NormalizeConflictResponseSchema,
    resolve_conflict_request: ResolveConflictRequestSchema,
    resolve_conflict_response: ResolveConflictResponseSchema,
    lease_acquire_request: LeaseAcquireRequestSchema,
    lease_acquire_response: LeaseAcquireResponseSchema,
    lease_release_request: LeaseReleaseRequestSchema,
    lease_release_response: LeaseReleaseResponseSchema,
    lease_challenge_request: LeaseChallengeRequestSchema,
    lease_challenge_response: LeaseChallengeResponseSchema,
    lease_list_response: LeaseListResponseSchema,
    sponsor_lease_release_request: SponsorLeaseReleaseRequestSchema,
    sponsor_lease_release_response: SponsorLeaseReleaseResponseSchema,
    sponsor_lease_list_request: SponsorLeaseListRequestSchema,
    sponsor_lease_list_response: SponsorLeaseListResponseSchema,
    record_citation_request: RecordCitationRequestSchema,
    record_citation_response: RecordCitationResponseSchema,
    correct_citation_request: CorrectCitationRequestSchema,
    correct_citation_response: CorrectCitationResponseSchema,
  })
  .strict();
export type SessionsContracts = z.infer<typeof SessionsContractsSchema>;
