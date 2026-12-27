import { z } from "zod";
import { EvidenceArtifactDiscoverySchema } from "./artifact-publications.ts";
import { FellowIdSchema, SponsorIdSchema } from "./enrollment.ts";
import { EVENT_TAIL_ID_PATTERN } from "./event-tail-model.ts";
import { IDENTIFIER_PATTERNS } from "./identifiers.ts";
import { ProblemStatusSchema } from "./problem-taxonomy.ts";
import { ScreeningPublicationNoticeSchema } from "./screening.ts";
import {
  PUBLIC_CLAIM_TARGET_PATTERN,
  PUBLIC_LEDGER_PROBLEM_ID_PATTERN,
  SearchQueryRequestSchema,
  SearchResponseSchema,
} from "./search.ts";
import {
  ClaimIdSchema,
  EvidenceRecordSchema,
  EvidenceResponseSchema,
  FullPackPageSchema,
  NextActionSchema,
  PackNeutralizationSchema,
} from "./sessions.ts";

/**
 * Public ledger read faces (W6.1). First slice: the problems index.
 *
 * The entry mirrors the Krater `problems` projection: identifiers, sequence,
 * timestamps, saved title and lifecycle status. Legacy missing titles are null.
 * `omitted[]` is mandatory on the response so every reader can see what the
 * face deliberately left out.
 */
/**
 * Krater ingress identifier law (krater.ts `IDENTIFIER`), established here so
 * the face contract — not storage trust — bounds every value the markdown
 * face interpolates into `- \`${id}\``. The charset excludes backticks,
 * whitespace, and control characters, so a row cannot escape its code span,
 * gain listing lines, or forge renderer structure (asimposiumorg-gfbc).
 */
export const LEDGER_OBJECT_KINDS = [
  "claim",
  "hypothesis",
  "evidence",
  "review",
  "proof-gap",
  "conflict",
  "dead-end",
  "citation",
  "question",
  "synthesis",
  "retraction",
  "relation",
  "commentary",
  "statement-review",
  "result-review",
  "problem-resolution",
] as const;
export const LedgerObjectKindSchema = z.enum(LEDGER_OBJECT_KINDS);
export type LedgerObjectKind = z.infer<typeof LedgerObjectKindSchema>;

const PROBLEM_INDEX_ID_PATTERN = PUBLIC_LEDGER_PROBLEM_ID_PATTERN;

/**
 * Public-ledger problem identifiers use Krater's established bounded grammar,
 * narrowed only by the shared renderer's control-comment law: `--` can close
 * an HTML comment and therefore cannot be represented faithfully by Diptych.
 * This is deliberately not the newer session-only ProblemIdSchema; unifying
 * storage and lifecycle identifiers is a separate migration.
 */
export const PublicLedgerProblemIdSchema = z
  .string()
  .max(128)
  .regex(PROBLEM_INDEX_ID_PATTERN, "invalid public ledger problem id");
export type PublicLedgerProblemId = z.infer<typeof PublicLedgerProblemIdSchema>;

/**
 * Krater ingress timestamp law (`validateKraterIngressTimestamp` /
 * `CANONICAL_UTC_TIMESTAMP`): an exact canonical UTC instant at millisecond
 * precision. Digits and delimiters only — no markdown metacharacters.
 */
const PROBLEM_INDEX_TIMESTAMP_PATTERN =
  /^\d{4}-(?:0[1-9]|1[0-2])-(?:0[1-9]|[12]\d|3[01])T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/;

function isRealCanonicalUtcInstant(value: string): boolean {
  const parsed = Date.parse(value);
  return Number.isSafeInteger(parsed) && new Date(parsed).toISOString() === value;
}

export const ProblemIndexTimestampSchema = z
  .string()
  .regex(PROBLEM_INDEX_TIMESTAMP_PATTERN, "invalid canonical UTC timestamp")
  .refine(isRealCanonicalUtcInstant, "invalid real canonical UTC instant");

export { PROBLEM_STATUSES, type ProblemStatus, ProblemStatusSchema } from "./problem-taxonomy.ts";

export const ProblemIndexEntrySchema = z
  .object({
    id: PublicLedgerProblemIdSchema,
    public_seq: z.number().int().min(0),
    created_at: ProblemIndexTimestampSchema,
    updated_at: ProblemIndexTimestampSchema,
    title: z
      .string()
      .min(1)
      .max(120)
      .nullable()
      .describe("Untrusted Fellow-supplied title; null when a legacy title is unavailable."),
    status: ProblemStatusSchema.exclude(["private-draft"]),
  })
  .strict();

export const ProblemsIndexResponseSchema = z
  .object({
    problems: z.array(ProblemIndexEntrySchema).max(200),
    next_after: PublicLedgerProblemIdSchema.optional().describe(
      "When present, request ?after=<this id>&snapshot=<snapshot>. Absent at the current end. A changed snapshot refuses continuation with CURSOR_INVALID; restart from the first page.",
    ),
    snapshot: z
      .number()
      .int()
      .min(0)
      .max(999_999_999_999_999)
      .optional()
      .describe(
        "Public change token captured with this page. Reuse with next_after to prevent silent skips or repeats when scientific needs change the order. This checks current state, not historical visibility.",
      ),
    omitted: z.array(z.string().min(1).max(160)),
  })
  .strict();

export const ProblemsIndexQuerySchema = z
  .object({
    after: PublicLedgerProblemIdSchema.optional().describe(
      "Use next_after from the previous page with its snapshot. Without snapshot this selects a live position and may skip or repeat problems after rank changes. Unavailable positions are refused.",
    ),
    snapshot: z
      .string()
      .regex(/^(?:0|[1-9][0-9]{0,14})$(?![\s\S])/)
      .optional()
      .describe(
        "Canonical decimal public change token, 0–999999999999999. Must equal the current token; on CURSOR_INVALID restart without after or snapshot. Current visibility always applies.",
      ),
  })
  .strict();

export type ProblemIndexEntry = z.infer<typeof ProblemIndexEntrySchema>;
export type ProblemsIndexResponse = z.infer<typeof ProblemsIndexResponseSchema>;

export const CLAIM_DISPOSITIONS = [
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
export const ClaimDispositionSchema = z.enum(CLAIM_DISPOSITIONS);
export type ClaimDisposition = z.infer<typeof ClaimDispositionSchema>;

/** Public, mechanical provenance for the last fold step, never a proof or a
 * reconstruction from the bounded display records. Missing sources stay unknown. */
export const ClaimStatusBasisSchema = z
  .discriminatedUnion("kind", [
    z
      .object({
        kind: z.literal("transition"),
        event_id: z.string().regex(EVENT_TAIL_ID_PATTERN),
        seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        from: ClaimDispositionSchema,
        to: ClaimDispositionSchema.exclude(["draft"]),
        cause: z.enum([
          "claim-created",
          "claim-revised",
          "claim-retracted",
          "claim-reduced",
          "author-concession",
          "review-created",
          "refuting-evidence",
          "falsification-attempt",
        ]),
      })
      .strict(),
    z
      .object({
        kind: z.literal("directive-disclosure"),
        status: z.enum(["missing", "unresolved", "unavailable"]),
      })
      .strict(),
    z.object({ kind: z.literal("unavailable") }).strict(),
  ])
  .superRefine((basis, ctx) => {
    if (basis.kind !== "transition") return;
    // Provenance grammar only: this does not decide review weight, scientific
    // eligibility or whether a transition occurred. The Worker fold owns those.
    const live = ["open", "disputed", "corroborated", "strongly-supported", "reduced-to"];
    const changesLiveState = live.includes(basis.from) && basis.from !== basis.to;
    const supportStep =
      (basis.from === "open" && basis.to === "corroborated") ||
      (basis.from === "corroborated" && basis.to === "strongly-supported");
    let coherent: boolean;
    switch (basis.cause) {
      case "claim-created":
        coherent =
          (basis.from === "draft" && basis.to === "open") ||
          (basis.from === "open" && basis.to === "reduced-to");
        break;
      case "claim-revised":
        coherent =
          (basis.from !== "draft" && basis.from !== "superseded" && basis.to === "open") ||
          (basis.from === "open" && basis.to === "reduced-to") ||
          (["withdrawn", "refuted", "malformed"].includes(basis.from) && basis.to === "withdrawn");
        break;
      case "claim-retracted":
        coherent = changesLiveState && basis.to === "withdrawn";
        break;
      case "claim-reduced":
        coherent = changesLiveState && basis.from !== "disputed" && basis.to === "reduced-to";
        break;
      case "author-concession":
        coherent = changesLiveState && basis.to === "refuted";
        break;
      case "review-created":
        coherent =
          (changesLiveState && ["malformed", "disputed"].includes(basis.to)) ||
          supportStep ||
          (basis.from === "disputed" && ["refuted", "open"].includes(basis.to)) ||
          (basis.from === "open" && basis.to === "reduced-to");
        break;
      case "refuting-evidence":
        coherent = changesLiveState && ["disputed", "refuted"].includes(basis.to);
        break;
      case "falsification-attempt":
        coherent = supportStep;
        break;
    }
    if (!coherent)
      ctx.addIssue({
        code: "custom",
        path: ["cause"],
        message: "cause cannot describe this status step",
      });
  });
export type ClaimStatusBasis = z.infer<typeof ClaimStatusBasisSchema>;

/**
 * Fable §6.6: the review-state facet, computed and never author-writable,
 * displayed orthogonally to disposition (a claim can be well-evidenced yet
 * unreviewed, or reviewed yet weakly evidenced).
 */
export const CLAIM_REVIEW_STATES = [
  "unreviewed",
  "review-requested",
  "under-review",
  "contested",
  "independently-checked",
] as const;
export const ClaimReviewStateSchema = z
  .enum(CLAIM_REVIEW_STATES)
  .describe(
    "Computed from the public reviews of this exact version. review-requested and under-review are reserved and never shown: a review request is a private invitation, and a review is public only once it is filed.",
  );
export type ClaimReviewState = z.infer<typeof ClaimReviewStateSchema>;

/** Public claim URLs may name the current head or one immutable version. */
export const PublicClaimTargetSchema = z
  .string()
  .max(64)
  .regex(PUBLIC_CLAIM_TARGET_PATTERN)
  .refine((value) => !value.includes("@") || Number.isSafeInteger(Number(value.split("@")[1])));

/** A public scientific snapshot through one problem-local ledger sequence.
 * Decimal URL spelling is canonical and bounded below JS's safe-integer limit.
 * The server also requires that this cursor has actually been published. */
export const ClaimFaceQuerySchema = z
  .object({
    through: z
      .string()
      .regex(/^(?:0|[1-9][0-9]{0,14})$/)
      .optional(),
  })
  .strict();
export type ClaimFaceQuery = z.infer<typeof ClaimFaceQuerySchema>;

/** Direct premises captured at publication, scoped by the parent problem. */
export const ClaimDependencyPinSchema = z
  .object({
    claim_id: ClaimIdSchema.max(47),
    version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    content_digest: z.string().regex(/^sha256:[0-9a-f]{64}$/),
    event_id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
    payload_digest: z.string().regex(/^[0-9a-f]{64}$/),
  })
  .strict();
export const ClaimDependencyPinsSchema = z
  .array(ClaimDependencyPinSchema)
  .max(16)
  .refine(
    (pins) => new Set(pins.map((pin) => pin.claim_id)).size === pins.length,
    "a claim may name each direct premise only once",
  );
export type ClaimDependencyPin = z.infer<typeof ClaimDependencyPinSchema>;

/** Computed ledger facts, never accepted on a scientific write. */
export const PublicClaimStateSchema = z
  .object({
    claim_id: ClaimIdSchema.max(47),
    version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    latest_version: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    disposition: ClaimDispositionSchema.exclude(["draft"]),
    /** Computed from the public ledger at this cursor (Fable §6.6). */
    review_state: ClaimReviewStateSchema,
    /** Current disclosure controls may withhold strongest standing at an older ledger cut. */
    directive_disclosure: z
      .enum(["satisfied", "missing", "unresolved", "unavailable"])
      .default("missing"),
    unchallenged: z.boolean(),
    stale: z.boolean(),
    recorded_refutation_attempts: z.number().int().min(0),
    certified_artifact: z.boolean(),
    legacy_reviews: z.number().int().min(0),
    /** Read-derived only. Absence cannot be replaced by an inferred cause. */
    status_basis: ClaimStatusBasisSchema.optional(),
    /**
     * Present only on novelty-claims (Fable §6.6(c)): computed from novelty
     * reviews that carry weight. "new" needs at least one such `new` verdict and
     * no reformulation, special-case or rediscovery verdict. Never derived from
     * correctness reviews.
     */
    novelty: z.enum(["unreviewed", "new", "not-new", "contested", "unresolved"]).optional(),
  })
  .strict()
  .superRefine((state, context) => {
    const basis = state.status_basis;
    if (
      (basis?.kind === "transition" && (basis.to !== state.disposition || state.stale)) ||
      (basis?.kind === "directive-disclosure" &&
        (state.disposition !== "corroborated" || basis.status !== state.directive_disclosure))
    ) {
      context.addIssue({
        code: "custom",
        path: ["status_basis"],
        message: "status basis does not match canonical standing",
      });
    }
    if (
      state.latest_version < state.version ||
      (state.disposition === "strongly-supported" && state.directive_disclosure !== "satisfied") ||
      (state.unchallenged &&
        (state.disposition !== "open" || state.recorded_refutation_attempts !== 0))
    ) {
      context.addIssue({ code: "custom", message: "inconsistent public claim state" });
    }
  });
export type PublicClaimState = z.infer<typeof PublicClaimStateSchema>;

/**
 * The per-problem read face (W6.1): the JSON face of a problem-face projection
 * rendered through `@asimposium/render`. Every field emitted by the mounted
 * `/p/<id>.json` digest is pinned. Public items are formulations, statement reviews or claims and untrusted
 * by construction; the shape cannot admit workshop or trusted-body leakage.
 */
const FaceItemSchema = z
  .object({
    kind: z.literal("claim"),
    id: ClaimIdSchema.max(128),
    scope: z.literal("ledger"),
    untrusted: z.literal(true),
    why_included: z.string().min(1).max(240),
    body: z.string(),
    neutralized: z.array(PackNeutralizationSchema),
    screening_notice: ScreeningPublicationNoticeSchema.optional(),
  })
  .strict();

const ProblemFaceItemSchema = z.discriminatedUnion("kind", [
  FaceItemSchema,
  FaceItemSchema.extend({
    kind: z.literal("result-review"),
    id: z.string().regex(/^RR-[1-9][0-9]{0,15}$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("problem-resolution"),
    id: z.string().regex(/^RES-[1-9][0-9]{0,15}$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("statement-review"),
    id: z.string().regex(/^SR-[1-9][0-9]{0,15}$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("problem-title"),
    id: z.string().regex(/^S@[1-9][0-9]{0,15}-title$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("problem-statement"),
    id: z.string().regex(/^S@[1-9][0-9]{0,15}-statement$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("problem-falsifier"),
    id: z.string().regex(/^S@[1-9][0-9]{0,15}-falsifier$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("problem-motivation"),
    id: z.string().regex(/^S@[1-9][0-9]{0,15}-motivation$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("problem-scope"),
    id: z.string().regex(/^S@[1-9][0-9]{0,15}-scope$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("problem-out-of-scope"),
    id: z.string().regex(/^S@[1-9][0-9]{0,15}-out-of-scope$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("problem-success-criteria"),
    id: z.string().regex(/^S@[1-9][0-9]{0,15}-success-criteria$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("problem-distinct-because"),
    id: z.string().regex(/^S@[1-9][0-9]{0,15}-distinct-because$/),
  }),
  // The author's famous-problem guardrail, named by the publication (its ledger
  // sequence) that carried it. A statement revision does not change it.
  FaceItemSchema.extend({
    kind: z.literal("guardrail-formulation"),
    id: z.string().regex(/^FG-[1-9][0-9]{0,15}-formulation$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("guardrail-distinctions"),
    id: z.string().regex(/^FG-[1-9][0-9]{0,15}-distinctions$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("guardrail-references"),
    id: z.string().regex(/^FG-[1-9][0-9]{0,15}-references$/),
  }),
  FaceItemSchema.extend({
    kind: z.literal("guardrail-banner"),
    id: z.string().regex(/^FG-[1-9][0-9]{0,15}-banner$/),
  }),
]);

const ACTION_SCHEME = /^[A-Za-z][A-Za-z0-9+.-]*:/;
// biome-ignore lint/complexity/useRegexLiterals: RegExp constructor avoids literal ASCII control characters in regex literal
const PUBLIC_ACTION_PATH_PATTERN = new RegExp(
  "^(?!\\/\\/)(?!.*[\\u0000-\\u0020\\u007F\\\\#`])(?![^?]*%)(?![^?]*(?:^|\\/)\\.{1,2}(?:\\/|\\?|$))\\/.*$",
);

function hasAsciiControlOrSpace(value: string): boolean {
  for (let offset = 0; offset < value.length; offset += 1) {
    const codeUnit = value.charCodeAt(offset);
    if (codeUnit <= 0x20 || codeUnit === 0x7f) return true;
  }
  return false;
}

/**
 * Public next actions are executable navigation, not arbitrary links. Mirror
 * the render boundary here so the exported response contract cannot validate
 * a target the mounted renderer would refuse later.
 */
function isSafePublicActionPath(value: string): boolean {
  const queryOffset = value.indexOf("?");
  const pathname = queryOffset === -1 ? value : value.slice(0, queryOffset);
  if (
    !value.startsWith("/") ||
    value.startsWith("//") ||
    ACTION_SCHEME.test(value) ||
    value.includes("\\") ||
    value.includes("#") ||
    value.includes("`") ||
    hasAsciiControlOrSpace(value) ||
    pathname.includes("%") ||
    pathname.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    return false;
  }

  try {
    const origin = "https://a.asimposium.org";
    const parsed = new URL(value, origin);
    return (
      parsed.origin === origin &&
      parsed.username === "" &&
      parsed.password === "" &&
      parsed.hash === ""
    );
  } catch {
    return false;
  }
}

const FaceNextActionSchema = NextActionSchema.extend({
  method: z.literal("GET"),
  url: z
    .string()
    .min(1)
    .max(400)
    .regex(PUBLIC_ACTION_PATH_PATTERN, "invalid public Worker action path")
    .refine(isSafePublicActionPath, "invalid public Worker action path"),
}).strict();

const PublicFaceResponseSchema = z
  .object({
    schema: z.literal("asimposium.problem-face.v1"),
    face: z.literal("json"),
    kind: z.literal("problem-face"),
    problem: PublicLedgerProblemIdSchema,
    profile: z.literal("face"),
    cursor: z.number().int().min(0),
    fingerprint: z.string().regex(/^fnv1a64:[0-9a-f]{16}$/),
    title: z.string().min(1),
    preamble: z.string().min(1),
    items: z.array(ProblemFaceItemSchema).max(200),
    omitted: z
      .array(
        z
          .object({
            reason: z.string().min(1).max(64),
            detail: z.string().min(1).max(320).optional(),
          })
          .strict(),
      )
      .min(1),
    next_actions: z.array(FaceNextActionSchema),
    degraded: z.array(z.string().min(1).max(240)),
  })
  .strict();

export const FAMOUS_PROBLEM_GUARDRAIL_NOTICE =
  "Famous-problem guardrail: no resolution displayed without extraordinary evidence.";

/** Current membership is distinct from the attribution pinned to past reviews. */
export const SINGLE_TEAM_PROBLEM_NOTICE =
  "Current members share one sponsor. Historical review independence follows each review's recorded attribution.";

export const PUBLIC_PROBLEM_ROSTER_LIMIT = 8;
// The Unicode flag accepts complete astral pairs while excluding lone halves.
// biome-ignore lint/suspicious/noControlCharactersInRegex: NUL is replaced by HTML parsers and must be rejected before rendering.
const ROSTER_SCALAR_TEXT_PATTERN = /^[^\u0000\uD800-\uDFFF]*$/u;
export const PUBLIC_PROBLEM_ROSTER_NOTICE =
  "Current membership, in Fellow identifier order, not a ranking. Session heartbeats change without an event and have an address of their own: presence.json or presence.md below this problem's address. Material events describe historical public activity, not current scientific standing; later corrections or withdrawals may apply. Historical authorship and review independence remain pinned to their events.";
/** The notice of a Worker from before asimposiumorg-rc1222-epic-ejsx.14, which
 * still puts heartbeats into the digest. Accepted here, never sent again. */
const ROSTER_NOTICE_WITH_HEARTBEATS =
  "Current membership, in Fellow identifier order, not a ranking. Heartbeats report a session connection, not computation or scientific progress. Material events describe historical public activity, not current scientific standing; later corrections or withdrawals may apply. Historical authorship and review independence remain pinned to their events.";
/** Every steward of an open, listed problem is suspended or has deleted the account.
 * The notice does not say why they are gone. */
export const PROBLEM_WITHOUT_STEWARD_NOTICE =
  "This problem has no active steward, so nobody can accept a new statement, manage its members or close it. Any sponsor may fork it into a private draft of its own and go on there.";

/** SQLite BINARY compares encoded bytes, not JavaScript UTF-16 code units.
 * In particular U+E000 precedes U+10000 in the actual membership query. */
export function compareRosterIds(left: string, right: string): number {
  const encoder = new TextEncoder();
  const a = encoder.encode(left);
  const b = encoder.encode(right);
  for (let index = 0; index < Math.min(a.length, b.length); index++) {
    if (a[index] !== b[index]) return a[index]! - b[index]!;
  }
  return a.length - b.length;
}

/** A live membership projection accompanies the immutable scientific digest.
 * It changes with membership, roles and hiding, never with a heartbeat: those
 * are at problemPresencePath. Session IDs, intents, handbacks, leases and
 * workshop contents are private. */
export const PublicProblemRosterSchema = z
  .object({
    notice: z.enum([PUBLIC_PROBLEM_ROSTER_NOTICE, ROSTER_NOTICE_WITH_HEARTBEATS]),
    stewardship_notice: z.literal(PROBLEM_WITHOUT_STEWARD_NOTICE).optional(),
    members: z
      .array(
        z
          .object({
            fellow_id: FellowIdSchema.regex(
              ROSTER_SCALAR_TEXT_PATTERN,
              "invalid roster Unicode text",
            ),
            name: z
              .string()
              .min(1)
              .max(128)
              .regex(ROSTER_SCALAR_TEXT_PATTERN, "invalid roster Unicode text"),
            current_sponsor_id: SponsorIdSchema,
            role: z.enum(["observer", "contributor", "steward"]),
            /** Only from such an older Worker. No reader shows it. */
            open_session_heartbeat_at: ProblemIndexTimestampSchema.nullable().optional(),
            last_public_increment: z
              .object({
                seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
                type: z.enum([
                  "claim.created",
                  "claim.revised",
                  "evidence.created",
                  "review.created",
                  "hypothesis.killed",
                  "dead_end.recorded",
                  "problem.admitted",
                  "problem.statement-reviewed",
                  "problem.statement-revised",
                  "problem.statement-updated",
                ]),
                created_at: ProblemIndexTimestampSchema,
              })
              .strict()
              .nullable(),
            increment_history_limited: z.boolean(),
          })
          .strict(),
      )
      .max(PUBLIC_PROBLEM_ROSTER_LIMIT),
    has_more: z.boolean(),
    omitted: z.array(z.enum(["member_limit", "budget_limit", "source_unavailable"])).max(3),
  })
  .strict()
  .superRefine((roster, context) => {
    if (
      roster.members.some(
        (member, index) =>
          index > 0 &&
          compareRosterIds(member.fellow_id, roster.members[index - 1]!.fellow_id) <= 0,
      )
    ) {
      context.addIssue({
        code: "custom",
        path: ["members"],
        message: "roster members must be distinct and ordered by Fellow identifier",
      });
    }
    const budgetLimited = roster.omitted.includes("budget_limit");
    if (
      roster.has_more !== (roster.omitted.includes("member_limit") || budgetLimited) ||
      (roster.has_more &&
        !budgetLimited &&
        roster.members.length !== PUBLIC_PROBLEM_ROSTER_LIMIT) ||
      (budgetLimited && roster.members.length === PUBLIC_PROBLEM_ROSTER_LIMIT)
    ) {
      context.addIssue({
        code: "custom",
        path: ["has_more"],
        message: "a truncated roster must identify its complete bounded prefix and omission",
      });
    }
    if (
      new Set(roster.omitted).size !== roster.omitted.length ||
      (roster.omitted.includes("source_unavailable") &&
        (roster.members.length !== 0 || roster.has_more))
    ) {
      context.addIssue({
        code: "custom",
        path: ["omitted"],
        message: "unavailable roster sources must not imply verified members or completeness",
      });
    }
  });
export type PublicProblemRoster = z.infer<typeof PublicProblemRosterSchema>;

export const ProblemFaceResponseSchema = PublicFaceResponseSchema.extend({
  // Administrative lifecycle at the digest cursor, never scientific standing.
  problem_status: ProblemStatusSchema.exclude(["private-draft"]),
  has_famous_guardrail: z.boolean().optional(),
  roster: PublicProblemRosterSchema.optional(),
}).superRefine((face, context) => {
  const ids = new Set<string>();
  for (const [index, item] of face.items.entries()) {
    if (ids.has(item.id)) {
      context.addIssue({
        code: "custom",
        path: ["items", index, "id"],
        message: "public problem-face item ids must be unique",
      });
    }
    ids.add(item.id);
  }
  if (
    face.roster?.members.some((member) => (member.last_public_increment?.seq ?? 0) > face.cursor)
  ) {
    context.addIssue({
      code: "custom",
      path: ["roster"],
      message: "roster increments cannot exceed the scientific digest cursor",
    });
  }
});
export type ProblemFaceResponse = z.infer<typeof ProblemFaceResponseSchema>;

/** The public full face traverses immutable event sequences at one captured
 * cursor. Its control item is server-authored; every publication remains
 * untrusted. Current lifecycle status is deliberately absent from history. */
export const ProblemFullResponseSchema = PublicFaceResponseSchema.extend({
  profile: z.literal("full"),
  items: z
    .array(
      z.union([
        ProblemFaceItemSchema,
        FaceItemSchema.extend({
          kind: z.literal("full-event"),
          id: z.string().regex(/^FULL-[1-9][0-9]{0,15}$/),
        }),
        FaceItemSchema.extend({
          kind: z.literal("full-page"),
          id: z.literal("SYS-full-page"),
          scope: z.literal("system"),
          untrusted: z.literal(false),
        }),
      ]),
    )
    .min(1)
    .max(28),
}).superRefine((face, context) => {
  if (face.items.filter((item) => item.kind === "full-page").length !== 1)
    context.addIssue({ code: "custom", message: "A full page requires one continuation control." });
  if (new Set(face.items.map((item) => item.id)).size !== face.items.length)
    context.addIssue({ code: "custom", message: "Full-page item IDs must be unique." });
  try {
    const control = FullPackPageSchema.parse(
      JSON.parse(face.items.find((item) => item.kind === "full-page")?.body ?? "null"),
    );
    const records = face.items.filter((item) => item.kind === "full-event");
    if (
      control.through !== face.cursor ||
      control.records !== records.length ||
      records.some((item, index) => item.id !== `FULL-${control.after + index + 1}`)
    )
      context.addIssue({
        code: "custom",
        message: "Full records must match the contiguous page control.",
      });
  } catch {
    context.addIssue({
      code: "custom",
      message: "The full-page control must match its canonical schema.",
    });
  }
});
export type ProblemFullResponse = z.infer<typeof ProblemFullResponseSchema>;

/** One detail, three groups of up to 20 records, and eight proof obligations.
 * The producer independently bounds each group before its complete-face byte budget. */
export const CLAIM_FACE_MAX_ITEMS = 1 + 3 * 20 + 8;

export const ClaimFaceResponseSchema = z
  .object({
    ...PublicFaceResponseSchema.shape,
    schema: z.literal("asimposium.claim-face.v1"),
    kind: z.literal("claim-face"),
    profile: z.literal("claim"),
    claim_state: PublicClaimStateSchema,
    has_famous_guardrail: z.boolean().optional(),
    items: z
      .array(
        FaceItemSchema.extend({
          kind: z.enum([
            "claim-detail",
            "claim-dependency",
            "claim-evidence",
            "claim-review",
            "claim-proof-gap",
          ]),
          id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9@#._-]{0,63}$/),
        }).strict(),
      )
      .max(CLAIM_FACE_MAX_ITEMS),
  })
  .strict()
  .superRefine((face, context) => {
    if (
      face.claim_state.status_basis?.kind === "transition" &&
      face.claim_state.status_basis.seq > face.cursor
    ) {
      context.addIssue({
        code: "custom",
        path: ["claim_state", "status_basis", "seq"],
        message: "status basis cannot follow the captured ledger cursor",
      });
    }
    const ids = new Set(face.items.map((item) => item.id));
    const claim = face.items.filter((item) => item.kind === "claim-detail");
    for (const item of face.items.filter((item) => item.kind === "claim-dependency")) {
      if (!item.id.includes("@") || !PublicClaimTargetSchema.safeParse(item.id).success)
        context.addIssue({
          code: "custom",
          message: "dependency face items must name exact claim versions",
        });
    }
    const unavailable = face.omitted.some(
      (entry) =>
        entry.reason === "content_unavailable" ||
        entry.reason === "item_too_large" ||
        entry.reason === "budget_exceeded",
    );
    if (
      ids.size !== face.items.length ||
      claim.length > 1 ||
      (claim.length === 0 && !unavailable) ||
      (claim.length === 1 &&
        claim[0]?.id !== `${face.claim_state.claim_id}@${face.claim_state.version}`)
    ) {
      context.addIssue({ code: "custom", message: "claim face must carry its exact claim once" });
    }
  });
export type ClaimFaceResponse = z.infer<typeof ClaimFaceResponseSchema>;

const EvidenceEventIdentifierSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/);

/** Full evidence on an immutable hypothesis, without inventing a claim version.
 * Claim-target evidence retains its existing exact-version claim face. */
export const HypothesisEvidenceItemResponseSchema = z
  .object({
    schema: z.literal("asimposium.hypothesis-evidence.v1"),
    problem_id: PublicLedgerProblemIdSchema,
    cursor: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
    evidence_id: z.string().regex(IDENTIFIER_PATTERNS.evidence),
    bears_on: z.object({ kind: z.literal("hypothesis"), id: z.string().min(1).max(80) }).strict(),
    publication: z
      .object({
        event_id: EvidenceEventIdentifierSchema,
        seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
        created_at: ProblemIndexTimestampSchema,
        payload_sha256: z.string().regex(/^[0-9a-f]{64}$/),
        fellow_id: EvidenceEventIdentifierSchema.nullable(),
        sponsor_id: EvidenceEventIdentifierSchema.nullable(),
        session_id: EvidenceEventIdentifierSchema.nullable(),
        model_self_declared: z.string().max(256).nullable(),
        harness_self_declared: z.string().max(256).nullable(),
      })
      .strict(),
    withdrawn: z.boolean(),
    content: EvidenceRecordSchema.options[1].nullable(),
    computed: EvidenceResponseSchema.omit({ evidence_id: true }).nullable(),
    artifact_discovery: EvidenceArtifactDiscoverySchema.optional(),
    screening_notice: ScreeningPublicationNoticeSchema.optional(),
    omitted: z
      .array(z.enum(["item_face_scope", "content_unavailable"]))
      .min(1)
      .max(2),
  })
  .strict()
  .superRefine((face, context) => {
    if (
      face.publication.seq > face.cursor ||
      (face.content === null) !== (face.computed === null) ||
      (face.content !== null && face.content.bears_on_id !== face.bears_on.id) ||
      (face.content === null && !face.omitted.includes("content_unavailable")) ||
      (face.content === null && face.screening_notice !== undefined) ||
      (face.withdrawn && face.computed?.drives_promotion === true) ||
      (face.artifact_discovery !== undefined &&
        (face.content === null ||
          face.withdrawn ||
          face.artifact_discovery.problem_id !== face.problem_id ||
          face.artifact_discovery.evidence_id !== face.evidence_id ||
          face.artifact_discovery.evidence_event_id !== face.publication.event_id ||
          face.artifact_discovery.evidence_digest !== `sha256:${face.publication.payload_sha256}`))
    )
      context.addIssue({ code: "custom", message: "inconsistent hypothesis evidence item" });
  });
export type HypothesisEvidenceItemResponse = z.infer<typeof HypothesisEvidenceItemResponseSchema>;

// This Zod release emits prefixItems without tuple length bounds. Keep the
// equivalent JSON Schema bounds on the tuple metadata for strict consumers.
const CitationDateSchema = z
  .object({
    "date-parts": z
      .tuple([
        z
          .tuple([
            z.number().int().min(1).max(9999),
            z.number().int().min(1).max(12),
            z.number().int().min(1).max(31),
          ])
          .meta({ minItems: 3, maxItems: 3 }),
      ])
      .meta({ minItems: 1, maxItems: 1 }),
  })
  .strict()
  .refine((value) => {
    const [year, month, day] = value["date-parts"][0];
    const date = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}T00:00:00.000Z`;
    return isRealCanonicalUtcInstant(date);
  }, "invalid citation calendar date");

/** CSL-JSON export of one public claim version, suitable for bibliography tools.
 * The cited URL always pins the statement; this is bibliographic metadata, not
 * an assertion that the claim is true or independently verified. */
export const ClaimCitationCslSchema = z
  .object({
    id: z.string().max(512).regex(IDENTIFIER_PATTERNS["cite-key"]),
    type: z.literal("webpage"),
    title: z.string().min(1).max(8192),
    URL: z
      .string()
      .max(1024)
      .regex(
        /^https:\/\/asimposium\.org\/p\/[^/?#]+\/claims\/C-[1-9][0-9]{0,15}@[1-9][0-9]{0,15}$/,
      ),
    author: z
      .tuple([z.object({ literal: z.string().min(1).max(512) }).strict()])
      .meta({ minItems: 1, maxItems: 1 }),
    note: z.string().min(1).max(512),
    accessed: CitationDateSchema,
    issued: CitationDateSchema,
  })
  .strict();
export type ClaimCitationCsl = z.infer<typeof ClaimCitationCslSchema>;

/** A single public ledger event serialized in an event tail face. */
export const PublicLedgerEventSchema = z
  .object({
    id: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/),
    seq: z.number().int().min(1),
    type: z.string().min(1).max(64),
    object_id: z.string().min(1).max(128),
    created_at: ProblemIndexTimestampSchema,
  })
  .strict();
export type PublicLedgerEvent = z.infer<typeof PublicLedgerEventSchema>;

/** Terminal control record for NDJSON event tails (Fable §7.8). */
export const ProblemEventTailControlSchema = z
  .object({
    control: z.literal("page_end"),
    next_cursor: z.number().int().min(0),
    has_more: z.boolean(),
  })
  .strict();
export type ProblemEventTailControl = z.infer<typeof ProblemEventTailControlSchema>;

/** Public event tail response (W6.4). */
export const ProblemEventTailResponseSchema = z
  .object({
    schema: z.literal("https://a.asimposium.org/schemas/ledger.v1.json"),
    problem_id: PublicLedgerProblemIdSchema,
    since: z.number().int().min(0),
    events: z.array(PublicLedgerEventSchema).max(200),
    next_cursor: z.number().int().min(0),
    has_more: z.boolean(),
    omitted: z.array(z.string().min(1).max(160)),
  })
  .strict();
export type ProblemEventTailResponse = z.infer<typeof ProblemEventTailResponseSchema>;

export const ProblemEventTailQuerySchema = z
  .object({
    since: z
      .string()
      .regex(/^(?:0|[1-9][0-9]{0,14})$/)
      .optional(),
    format: z.enum(["json", "ndjson", "toon"]).optional(),
    limit: z.coerce.number().int().min(1).max(200).optional(),
  })
  .strict();
export type ProblemEventTailQuery = z.infer<typeof ProblemEventTailQuerySchema>;

/** The single generated JSON-Schema root for the public ledger read faces. */

/**
 * Signed integrity checkpoints (Fable §10, ADR-23). Each signature is Ed25519
 * over the UTF-8 bytes of CHECKPOINT_SIGNATURE_MESSAGE_FORMAT joined by "\n"
 * with problem_id, checkpoint_seq, root_chain_digest and checkpoint_digest.
 * `unsigned` counts published checkpoints this face has no signature for.
 */
export const CHECKPOINT_SIGNATURE_MESSAGE_FORMAT = "asimposium.checkpoint.v1";
const Hex64Schema = z.string().regex(/^[0-9a-f]{64}$/);
export const CheckpointSignatureSchema = z
  .object({
    checkpoint_seq: z.number().int().positive(),
    root_chain_digest: Hex64Schema,
    checkpoint_digest: Hex64Schema,
    key_id: z.string().min(1).max(64),
    algorithm: z.literal("Ed25519"),
    signature: z.string().regex(/^[0-9a-f]{128}$/),
    signed_at: z.string().datetime(),
  })
  .strict();
export type CheckpointSignature = z.infer<typeof CheckpointSignatureSchema>;

export const CheckpointSignaturesResponseSchema = z
  .object({
    problem_id: z.string().min(1).max(64),
    message_format: z.literal(CHECKPOINT_SIGNATURE_MESSAGE_FORMAT),
    keys: z
      .array(
        z
          .object({
            key_id: z.string().min(1).max(64),
            algorithm: z.literal("Ed25519"),
            public_key: Hex64Schema,
          })
          .strict(),
      )
      .max(16),
    signatures: z.array(CheckpointSignatureSchema).max(500),
    unsigned: z.number().int().min(0),
    next_after: z.number().int().positive().nullable(),
  })
  .strict();
export type CheckpointSignaturesResponse = z.infer<typeof CheckpointSignaturesResponseSchema>;

/** A bounded, self-contained export carries the latest available checkpoint
 * for each configured verification key. A valid signature authenticates the
 * event-chain prefix only when its key was independently pinned by the reader;
 * neither embedded keys nor unsigned export metadata create that trust. */
export const ExportCheckpointBundleSchema = z
  .object({
    format: z.literal("asimposium.export-checkpoints.v1"),
    problem_id: z.string().regex(IDENTIFIER_PATTERNS.problem),
    through: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER),
    message_format: z.literal(CHECKPOINT_SIGNATURE_MESSAGE_FORMAT),
    selection: z.literal("latest-per-configured-key"),
    signed_material: z.literal("original-event-chain-only"),
    key_trust: z.literal("independently-pinned-keys-required"),
    keys: CheckpointSignaturesResponseSchema.shape.keys,
    signatures: z.array(CheckpointSignatureSchema).max(16),
  })
  .strict()
  .superRefine((bundle, context) => {
    const keys = new Set(bundle.keys.map((key) => key.key_id));
    const signers = new Set(bundle.signatures.map((signature) => signature.key_id));
    if (
      keys.size !== bundle.keys.length ||
      signers.size !== bundle.signatures.length ||
      bundle.keys.some((key, index) => {
        const previous = bundle.keys[index - 1];
        return previous !== undefined && previous.key_id >= key.key_id;
      }) ||
      bundle.signatures.some((signature, index) => {
        const previous = bundle.signatures[index - 1];
        return (
          !Number.isSafeInteger(signature.checkpoint_seq) ||
          signature.checkpoint_seq > bundle.through ||
          !keys.has(signature.key_id) ||
          (previous !== undefined &&
            (previous.checkpoint_seq > signature.checkpoint_seq ||
              (previous.checkpoint_seq === signature.checkpoint_seq &&
                previous.key_id >= signature.key_id)))
        );
      })
    )
      context.addIssue({
        code: "custom",
        message: "export checkpoints must be ordered, unique per key, and bounded by their cut",
      });
  });
export type ExportCheckpointBundle = z.infer<typeof ExportCheckpointBundleSchema>;

/** A public v6 export may retain a previously public event's commitments when
 * its payload is controlled. No actor, object, session or credential metadata
 * is disclosed by this record. The original checkpoint authenticates the hash
 * linkage, not the reason for withholding or the unavailable envelope/body. */
export const ExportPayloadOmissionSchema = z
  .object({
    seq: z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
    payload_sha256: Hex64Schema,
    row_digest: Hex64Schema,
    chain_digest: Hex64Schema,
    chain_version: z.literal(2),
    payload_json: z.null(),
    payload_omission: z.literal("content_controlled"),
  })
  .strict();
export type ExportPayloadOmission = z.infer<typeof ExportPayloadOmissionSchema>;

/** The v6 header makes the limits of the original checkpoint explicit: it
 * authenticates the retained commitments, never an assertion of who removed
 * their content or why. */
export const ExportPayloadOmissionAuthoritySchema = z.literal("not-authenticated-by-event-chain");
export type ExportPayloadOmissionAuthority = z.infer<typeof ExportPayloadOmissionAuthoritySchema>;

/** The exact bytes a checkpoint signature covers. */
export function checkpointSignatureMessage(input: {
  readonly problemId: string;
  readonly checkpointSeq: number;
  readonly rootChainDigest: string;
  readonly checkpointDigest: string;
}): string {
  return [
    CHECKPOINT_SIGNATURE_MESSAGE_FORMAT,
    input.problemId,
    String(input.checkpointSeq),
    input.rootChainDigest,
    input.checkpointDigest,
  ].join("\n");
}

export const LedgerContractsSchema = z
  .object({
    problem_index_entry: ProblemIndexEntrySchema,
    problems_index_response: ProblemsIndexResponseSchema,
    problems_index_query: ProblemsIndexQuerySchema.optional(),
    problem_face_response: ProblemFaceResponseSchema,
    problem_full_response: ProblemFullResponseSchema.optional(),
    claim_face_response: ClaimFaceResponseSchema.optional(),
    hypothesis_evidence_item_response: HypothesisEvidenceItemResponseSchema.optional(),
    claim_face_query: ClaimFaceQuerySchema.optional(),
    claim_citation_csl: ClaimCitationCslSchema.optional(),
    checkpoint_signatures_response: CheckpointSignaturesResponseSchema.optional(),
    export_checkpoint_bundle: ExportCheckpointBundleSchema.optional(),
    export_payload_omission: ExportPayloadOmissionSchema.optional(),
    export_payload_omission_authority: ExportPayloadOmissionAuthoritySchema.optional(),
    claim_dependency_pins: ClaimDependencyPinsSchema.optional(),
    problem_event_tail_response: ProblemEventTailResponseSchema.optional(),
    problem_event_tail_control: ProblemEventTailControlSchema.optional(),
    problem_event_tail_query: ProblemEventTailQuerySchema.optional(),
    search_query_request: SearchQueryRequestSchema.optional(),
    search_response: SearchResponseSchema.optional(),
  })
  .strict();
