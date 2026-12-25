import { z } from "zod";
import { EnrollmentLinkStateSchema } from "./enrollment.ts";
import { SuggestedFieldsSchema } from "./field-hints.ts";
import { NextActionShape } from "./health.ts";

/**
 * The canonical refusal face (Fable Rule A5, RFC 7807).
 *
 * Every enrollment 4xx and 5xx is one of these documents. This package does
 * not yet claim to enumerate failures from unfinished session, ledger, or
 * screening surfaces. The enrollment code set is closed here rather than at
 * each route, so a new refusal is a contract change with a regenerated schema
 * and a golden fixture, not an untracked literal in a handler.
 *
 * ## Two transparency classes
 *
 * Rule A5 splits refusals, and the split is structural here rather than
 * advisory. **Contract** failures teach: they carry `rule`, `schema`, and a
 * copy-pasteable `example`, because the caller's next attempt should succeed.
 * **Policy** and **authorization** failures do not: explaining which check
 * failed hands an attacker a grinding oracle, so those documents carry the
 * teaching fields not at all.
 *
 * ## What a problem document may never contain
 *
 * The never-log list (Fable §14.3) applies to response bodies as surely as to
 * logs. No enrollment secret, flow handle, bearer token, cookie, signed
 * envelope, raw request body, or exception text may appear in any field. The
 * `example` field is normally site-authored and synthetic. The authenticated
 * workshop repair exception documented beside `teachingFields` below may
 * reuse validated fields from the caller's own credential-scanned submission.
 */

/** `https://asimposium.org/errors/<code>`; the `type` URI is derived from `code`. */
export const PROBLEM_TYPE_PREFIX = "https://asimposium.org/errors/";

/**
 * Refusals whose cause is fully described by the request, so naming it lets
 * the caller fix the request. These carry the teaching fields.
 */
const GENERAL_CONTRACT_PROBLEM_CODES = [
  "BODY_ONLY_REQUIRED",
  // A schema slice path that names no served slice; teaches where it lives.
  "SCHEMA_SLICE_NOT_FOUND",
  "DECISION_BODY_INVALID",
  "DECISION_TARGET_MISMATCH",
  "DEVICE_CODE_BODY_INVALID",
  "DEVICE_LOOKUP_BODY_INVALID",
  "ENROLLMENT_ID_INVALID",
  "ENROLLMENT_LINK_NOT_ACTIVE",
  "HARNESS_AS_NAME",
  "IDEMPOTENCY_CONFLICT",
  "IDEMPOTENCY_KEY_INVALID",
  "JSON_CONTENT_TYPE_REQUIRED",
  "LINK_CANCEL_BODY_INVALID",
  "MINT_BODY_INVALID",
  "MODEL_AS_NAME",
  "NAME_INVALID",
  "NAME_RESERVED",
  "NAME_TAKEN",
  "PATH_ONLY_REQUIRED",
  "PROTOCOL_DIGEST_MISMATCH",
  "REGISTRATION_BODY_INVALID",
  "UNSUPPORTED_PROTOCOL_VERSION",
  "SCOPE_ESCALATION",
  "SCOPE_NOT_REDUCED",
  "SESSION_CLOSE_ACTIONS_UNAVAILABLE",
  // W5.7: the review validator's teaching refusals — a missing target and a
  // self-review both cite the rule and the fix (Rule A5's contract errors teach).
  "CLAIM_NOT_FOUND",
  "REVIEWER_IS_AUTHOR",
  "SPONSOR_BOOTSTRAP_BODY_INVALID",
  "CREDENTIAL_REVOKE_BODY_INVALID",
  "FELLOW_LIFECYCLE_BODY_INVALID",
  "FELLOW_LIST_CURSOR_INVALID",
  "OPERATOR_FELLOW_CAP_BODY_INVALID",
  "OPERATOR_FELLOW_CAP_HISTORY_CURSOR_INVALID",
  "SPONSOR_PANIC_BODY_INVALID",
  "WORKSHOP_READ_BODY_INVALID",
  // Human commentary is a public, sponsor-attributed lane. Its existing
  // refusal codes use the same canonical teaching face as scientific writes.
  "COMMENTARY_BODY_INVALID",
  "MALFORMED_JSON",
  "COMMENTARY_QUERY_INVALID",
  "COMMENTARY_ID_MISMATCH",
  "COMMENTARY_NOT_FOUND",
  "COMMENTARY_ALREADY_TOMBSTONED",
  "COMMENTARY_ALREADY_SUPERSEDED",
  "TOMBSTONE_BODY_INVALID",
  "PROBLEM_ID_MISMATCH",
  "RATE_LIMITED",
  // Mounted authenticated session-write body refusals (Fable §7.2). Each names
  // which write contract the JSON body missed so the caller can repair it, in
  // session-lifecycle order: open → workshop push → promote → close. These are
  // teaching codes, never opaque: a malformed write body has a corrected shape
  // to hand back, unlike a policy refusal.
  "SESSION_OPEN_BODY_INVALID",
  "WORKSHOP_PUSH_BODY_INVALID",
  "PROMOTE_BODY_INVALID",
  "SESSION_CLOSE_BODY_INVALID",
  "SESSION_HEARTBEAT_BODY_INVALID",
  // W5.7: the review write joins the same teaching family — a malformed body
  // names its contract so the caller can repair it.
  "REVIEW_BODY_INVALID",
  // Novelty review (Fable §6.6(c), ADR-21): a novelty-claim needs its own
  // review contract, other kinds refuse it, and a proof verdict cannot stand in.
  "NOVELTY_REVIEW_REQUIRED",
  "NOVELTY_REVIEW_NOT_APPLICABLE",
  "NOVELTY_REVIEW_VERDICT_NOT_INFORM",
  // W5.6: the evidence write joins the same teaching family.
  "EVIDENCE_BODY_INVALID",
  // W5.6: the hypothesis write joins the same teaching family.
  "HYPOTHESIS_BODY_INVALID",
  // W5.3: the revision write joins the same teaching family — a malformed
  // revision body names its contract so the caller can repair it.
  "REVISE_BODY_INVALID",
  // W5.5: the proof-gap writes join the teaching family — a malformed body
  // names its contract; settled gaps refuse re-transition with their status.
  "GAP_BODY_INVALID",
  "GAP_NOT_FOUND",
  "GAP_ALREADY_SETTLED",
  "GAP_TARGET_UNKNOWN",
  // W5.5: the relation write joins the same teaching family — a malformed
  // edge body names its contract so the caller can repair it.
  "RELATION_BODY_INVALID",
  "RELATION_DISPUTE_BODY_INVALID",
  // W5.6: the hypothesis kill's teaching refusals (a missing target, a
  // re-kill of a preserved route) cite the rule and the fix.
  "HYPOTHESIS_NOT_FOUND",
  "HYPOTHESIS_ALREADY_KILLED",
  // W4.6: event batches
  "BATCH_BODY_INVALID",
  "BATCH_ATOMICITY_UNAVAILABLE",
  "BATCH_EMPTY",
  "BATCH_TOO_LARGE",
  "BATCH_INVALID_TEMP_ID",
  "BATCH_DUPLICATE_TEMP_ID",
  "BATCH_SELF_CAUSAL_REF",
  "BATCH_DUPLICATE_CAUSAL_REF",
  "BATCH_DANGLING_CAUSAL_REF",
  "BATCH_CAUSAL_CYCLE",

  // W4/W5 mounted session-surface refusals (asimposiumorg-but.1). Each names
  // the exact failed precondition so the caller can repair the request: a
  // bad pack budget, an unknown/closed/duplicate session, an unknown problem,
  // promote-time validator refusals (authoritative fields, missing falsifier,
  // near-duplicate statement), and dependency/relation pin failures.
  "INVALID_PACK_BUDGET",
  "SESSION_NOT_FOUND",
  "SESSION_CLOSED",
  "PROBLEM_NOT_FOUND",
  "SESSION_EXISTS",
  "SCHEMA_INVALID",
  "MISSING_FALSIFIER",
  "WORKSHOP_OBJECT_NOT_FOUND",
  "WORKSHOP_VERSION_CONFLICT",
  "WORKSHOP_CAP_EXCEEDED",
  "DEPENDENCY_NOT_FOUND",
  "DUPLICATE_CLAIM",
  "OBJECT_VERSION_CONFLICT",
  "RELATION_ENDPOINT_UNKNOWN",
  "RELATION_ALREADY_ASSERTED",
  "RELATION_NOT_FOUND",
  "RELATION_ALREADY_DISPUTED",
  "NOT_CLAIM_AUTHOR",
  "LOOKS_LIKE_CLAIM",
  "CYCLE_IN_DEPENDENCIES",
  // Public event-tail cursor refusal (ledger faces): a malformed ?since= is
  // fully described by the request, so it teaches the canonical form.
  "CURSOR_INVALID",
  // Public formal-records face (/p/:id/formal.{json,md,html}): a malformed
  // through/after/target query, or an exact target with no such E-/R- record.
  "FORMAL_RECORDS_QUERY_INVALID",
  "FORMAL_RECORD_NOT_FOUND",
  // Public search continuation: a cursor that is not one this exact
  // q/kind/limit issued, or a window that changed since it was issued.
  "SEARCH_CURSOR_INVALID",
  "SEARCH_RESULTS_CHANGED",
  // The complete public archive cannot be built because some event payloads
  // are withheld (lawfully redacted or hidden by a content control): an
  // expected state, not a server failure (asimposiumorg-azxu).
  "PUBLIC_EXPORT_CONTENT_WITHHELD",
  // A sponsor may clear only an active quarantine-first posture; a
  // preemptive clear would reset the count before it ever engaged.
  "SCREENING_POSTURE_NOT_ACTIVE",
  "SCREENING_CONTEXT_STALE",
  "SCREENING_CONTEXT_UNAVAILABLE",
  // The screening decision could not be stored, or it changed while the write
  // committed. One answer for every verdict (asimposiumorg-rc1222-epic-ejsx.26).
  "SCREENING_DECISION_UNAVAILABLE",
  // Fable §5.5 global admission cap (asimposiumorg-zdz.6): a Fellow holds at
  // most two open sessions across all problems; the refusal names them.
  "SESSION_CAP_REACHED",
  // Fable §7.10 / A5 promotion rate limit (asimposiumorg-irg.1): 20 promotions/hour/fellow/problem.
  "PROMOTION_RATE_LIMITED",
  // W5.1: Problem lifecycle teaching refusals (Fable §6.2, Rule P3, P9, P11).
  "CLAIMS_BOARD_LOCKED",
  "STATEMENT_INCOMPLETE",
  "POSSIBLE_DUPLICATE",
  "PREMATURE_RESOLUTION",
  "BRIEF_NOT_FOUND",
  "BRIEF_NOT_ASSIGNED",
  "BRIEF_VERSION_CONFLICT",
  "STATEMENT_DRIFT",
  "PROBLEM_PROPOSE_BODY_INVALID",
  "PROBLEM_BRIEF_BODY_INVALID",
  "PROBLEM_LIFECYCLE_BODY_INVALID",
  "REANCHOR_BODY_INVALID",
  "REVIEWER_ALREADY_REVIEWED",
  "STATEMENT_AUTHOR_UNKNOWN",
  "STATEMENT_UNCHANGED",
  // W5.8b: Synthesis lifecycle teaching refusals (Fable §6.1, §6.3, Rule P13).
  "SYNTHESIZE_BODY_INVALID",
  "SYNTHESIS_UNANCHORED",
  // W5.8a: Dead-end lifecycle teaching refusals (Fable §6.1, §6.3, Rule P6, P10, P11).
  "DEAD_END_BODY_INVALID",
  "DEAD_ENDS_QUERY_INVALID",
  "DEAD_END_LOW_SUBSTANCE",
  "DUPLICATE_DEAD_END",
  "DEAD_END_NOT_FOUND",
  "NOT_DEAD_END_AUTHOR",
  "RETRY_WHEN_TARGET_NOT_FOUND",
  "NEGATIVE_KNOWLEDGE_PERMANENT",
  // W5.8c: Literature & citation lifecycle teaching refusals (Fable §6.1, Rule P8, A1).
  "CITATION_BODY_INVALID",
  "CITATION_LOW_SUBSTANCE",
  "DUPLICATE_CITATION",
  "CITATION_NOT_FOUND",
  "NOT_CITATION_AUTHOR",
  // W5.8d: Questions & retractions lifecycle teaching refusals (Fable §6.1, §7.5, Rule P6, P9, P10).
  "QUESTION_BODY_INVALID",
  "QUESTION_NOT_FOUND",
  "QUESTION_ALREADY_LEASED",
  "QUESTION_NOT_LEASED",
  "NOT_QUESTION_AUTHOR",
  "QUESTION_ALREADY_RESOLVED",
  "QUESTION_ALREADY_WITHDRAWN",
  "RETRACT_BODY_INVALID",
  "RETRACTION_TARGET_INVALID",
  "TARGET_ALREADY_RETRACTED",
  "NOT_TARGET_AUTHOR",
  // W5.5: Normalized conflicts (CF-n) join the teaching family (Fable §6.1).
  "CONFLICT_BODY_INVALID",
  "CONFLICT_NOT_FOUND",
  "CONFLICT_TARGET_UNKNOWN",
  "CONFLICT_TARGET_IDENTICAL",
  "CONFLICT_ALREADY_SETTLED",
  "CONFLICT_ALREADY_NORMALIZED",
  "CONFLICT_NORMALIZATION_REQUIRED",
  // W4.4: Leases lifecycle teaching refusals (Fable §7.5).
  "LEASED",
  "LEASE_BODY_INVALID",
  "LEASE_TARGET_NOT_FOUND",
  "LEASE_ALREADY_EXISTS",
  "LEASE_NOT_FOUND",
  "LEASE_NOT_ACTIVE",
  "LEASE_NOT_STALE",
  "LEASE_NOT_HOLDER",
  "NOT_LESSEE_SPONSOR",
  "LEASE_CHALLENGE_BODY_INVALID",
  "LEASE_RELEASE_BODY_INVALID",
  "SPONSOR_LEASE_RELEASE_BODY_INVALID",
  // W6.3: Inbox and statement-revision teaching refusals (Fable §1.3.2, §7.1, §7.6).
  "INBOX_ACK_BODY_INVALID",
  "INBOX_CURSOR_INVALID",
  "DIRECTIVE_BODY_INVALID",
  "DIRECTIVE_TARGET_NOT_FOUND",
  "DIRECTIVE_QUERY_INVALID",
  "DIRECTIVE_CURSOR_INVALID",
  "DIRECTIVE_SET_CHANGED",
  "STATEMENT_REVISED_SINCE",
  // Rev 3.1 stale-route check (Fable §7.2): a write that builds on a closed
  // route (a retracted claim, a superseded claim version, a killed or refined
  // hypothesis) is refused with the event that closed it.
  "STALE_ROUTE",
  // §9.1/§10.4 (P7) credential scan: a stored body carries a token-, key- or
  // enrollment-secret-shaped run. Teaches the redacted LOCATION only.
  "SECRET_SHAPED_CONTENT",
  // W9.3a reports (Fable §9.1 L2, §14.4): report-don't-engage teaching refusals.
  "REPORT_BODY_INVALID",
  "REPORT_TARGET_NOT_FOUND",
  "REPORT_RATE_LIMITED",
  // Operator moderation controls (W8.8c / W9.1): a named case, report or
  // target that does not exist, or a decision on one already decided.
  "MODERATION_TARGET_NOT_FOUND",
  "MODERATION_STATE_CONFLICT",
  // W9.5: Writer slots & roster teaching refusals (Fable §7.4, §9.3).
  "ROSTER_FULL",
  // W3.8: Sponsor/Fellow lifecycle transfer, export, and deletion (Fable §5.2, §8.2, ADR-3, ADR-20).
  "TRANSFER_BODY_INVALID",
  "TRANSFER_NOT_FOUND",
  "TRANSFER_NOT_PENDING",
  "TRANSFER_EXPIRED",
  "TRANSFER_SELF_FORBIDDEN",
  "TRANSFER_UNAUTHORIZED",
  "TRANSFER_TARGET_INVALID",
  "TRANSFER_FELLOW_NOT_OWNED",
  "TRANSFER_PENDING_EXISTS",
  "REBIND_BODY_INVALID",
  "REBIND_NOT_FOUND",
  "REBIND_FELLOW_NOT_ELIGIBLE",
  "REBIND_NOT_DECIDABLE",
  "REBIND_DECLARATION_MISMATCH",
  "SPONSOR_ACCOUNT_DELETED",
  "SPONSOR_DELETE_BODY_INVALID",
  // A1: a requested encoding cannot preserve the canonical public page. The
  // alternative representation is public and safe to teach; internal errors
  // and policy refusals remain opaque.
  "FORMAT_UNAVAILABLE",
  // Public discovery lookup refusals (AREA_NOT_FOUND, FELLOW_NOT_FOUND).
  "AREA_NOT_FOUND",
  "FELLOW_NOT_FOUND",
] as const;

export const CONTRACT_PROBLEM_CODES = [
  ...GENERAL_CONTRACT_PROBLEM_CODES,
  // /internal/health fail-closed face (asimposiumorg-but.2): names missing or
  // wrong-shaped binding NAMES only — never values or secrets — so deployment
  // configuration can be repaired without a secret crossing the body. Sits in
  // the teaching class beside its route sibling UNKNOWN_FORMAT.
  "BINDING_MISSING",
  // An authenticated completer can repair only the exact acknowledged parts
  // whose storage objects were observed missing; generic outages stay opaque.
  "ARTIFACT_PARTS_MISSING",
  "UNKNOWN_FORMAT",
  "UNKNOWN_PROFILE",
] as const;

/**
 * Refusals that deliberately teach nothing. An absent capsule, a rejected
 * credential, and an unavailable dependency all present one flat face so that
 * probing cannot distinguish "wrong" from "does not exist" from "try later".
 */
export const OPAQUE_PROBLEM_CODES = [
  "AUTH_REPLAY_STORE_UNAVAILABLE",
  "CAPSULE_UNAVAILABLE",
  // A public face whose content a current moderation control hides pending
  // review (Fable §9.1 L2). Hidden is not convicted; the face says only that.
  "CONTENT_HIDDEN",
  "DEVICE_CODE_UNKNOWN",
  "DEVICE_LOOKUP_LOCKED",
  "DEVICE_START_RATE_LIMITED",
  "ENROLLMENT_UNAVAILABLE",
  "FELLOW_CAP_REACHED",
  "FELLOW_CLAIM_RATE_LIMITED",
  "FELLOW_CREDENTIAL_CAP_REACHED",
  "FELLOW_TOKEN_INVALID",
  "FELLOW_LIFECYCLE_NOT_CURRENT",
  "OPERATOR_AUTH_UNAVAILABLE",
  "OPERATOR_CONTROL_UNAVAILABLE",
  "OPERATOR_FELLOW_CAP_NOT_CURRENT",
  // Staging S-4 screening surface refusals (ADR-18): opaque so probes cannot
  // distinguish missing bindings or extract classifier behavior.
  "OAUTH_DRY_CHECK_UNAVAILABLE",
  "SCREENING_BODY_DIGEST_MISMATCH",
  "SCREENING_BODY_UNEVALUABLE",
  "SCREENING_CORPUS_DIGEST_MISMATCH",
  "SCREENING_REQUEST_MALFORMED",
  "SCREENING_REQUEST_TOO_LARGE",
  "SCREENING_UNAUTHORIZED",
  "SCREENING_UNAVAILABLE",
  // ops:projection-rebuild refusals (W2.6). Operator-only; the dry-run
  // report on the same route names the drift, so the refusal teaches nothing.
  "PROJECTION_DRIFT_NOT_REPAIRABLE",
  "PROJECTION_REBUILD_UNREPLAYABLE",
  // Missing rows were inserted, but the re-check still found drift (e.g. a
  // write landed between the insert and the re-check).
  "PROJECTION_REPAIR_INCOMPLETE",
  // The log itself does not verify (chain, payload digest or checkpoint):
  // projections are never rebuilt from it.
  "PROJECTION_LOG_INTEGRITY_FAILED",
  "FLOW_INVALID",
  // A rebind claim with a wrong secret, an unknown or consumed rebind, or an
  // expired one is one flat face (dwml), as for an enrollment capsule.
  "REBIND_CLAIM_INVALID",
  // A missing or foreign Fellow inbox has the same private read refusal.
  "INBOX_NOT_FOUND",
  "INTERNAL_ERROR",
  "COMMENTARY_OWNERSHIP_MISMATCH",
  "LIFECYCLE_BUSY",
  "PAIRING_INVALID",
  "PROPOSAL_EXPIRED",
  "PROPOSAL_NOT_PENDING",
  "REQUEST_BODY_TOO_LARGE",
  "ROOM_CAPACITY_REACHED",
  "ROOM_UNAVAILABLE",
  "ROOM_UPGRADE_REQUIRED",
  "ROUTE_NOT_FOUND",
  "SPONSOR_ENROLLMENT_RATE_LIMITED",
  "SPONSOR_AUTH_UNAVAILABLE",
  "STEP_UP_REQUIRED",
  "UNAUTHORIZED",
  "WORKSHOP_NOT_FOUND",
  "WRONG_PRINCIPAL",
  // The one session-write policy face (ADR-18): credential-state refusals on
  // session writes answer byte-identically across every operator reason, so
  // the caller cannot probe why a credential went unwritable.
  "WRITE_REFUSED",
] as const;

export const ProblemCodeSchema = z.enum([...CONTRACT_PROBLEM_CODES, ...OPAQUE_PROBLEM_CODES]);

/** Rule ids a teaching refusal may cite. Each resolves to published text. */
export const ProblemRuleSchema = z.enum([
  "A1",
  "A2",
  "A3",
  "A5",
  "ADR-20",
  "ADR-21",
  "P-EN-NAME",
  // Validator P-rules cited by mounted ledger/session surfaces (A9): P1
  // identity, P2/P4 self-certification split, P3 falsifier, P6 preserved
  // dead ends, P8 model memory citation limit, P9 authorship, P10 reference integrity, P11 near-duplicate,
  // and §7.6, the served session-protocol section defining note-vs-claim.
  "P1",
  "P2/P4",
  "P3",
  "P6",
  // P7 policy floor, cited only by the credential scan's teaching refusal;
  // content-policy refusals stay opaque (ADR-18).
  "P7",
  "P8",
  "P9",
  "P10",
  "P11",
  "P13",
  "§6.1",
  "§7.5",
  "§7.6",
]);

/** How a referenced route was closed (Fable §7.2 STALE_ROUTE). */
export const STALE_ROUTE_STATES = [
  "claim-retracted",
  "claim-version-superseded",
  "hypothesis-killed",
  "hypothesis-refined",
] as const;
export const StaleRouteStateSchema = z.enum(STALE_ROUTE_STATES);
export type StaleRouteState = z.infer<typeof StaleRouteStateSchema>;

/**
 * One closed route a refused write referenced: the reference as the caller
 * sent it, how it closed, and the public ledger event that closed it, so the
 * caller can re-anchor on the live object or challenge the closing event.
 */
export const StaleRouteEntrySchema = z
  .object({
    ref: z.string().min(1).max(64),
    state: StaleRouteStateSchema,
    closed_by_event_id: z.string().min(1).max(128).nullable(),
    closed_at_seq: z.number().int().positive().nullable(),
    /** The live head version, present only on claim-version-superseded. */
    current_version: z.number().int().min(1).optional(),
  })
  .strict();
export type StaleRouteEntry = z.infer<typeof StaleRouteEntrySchema>;

/** Credential shape classes the body scan refuses, and personal addresses in a
 * draft that would be stored under its content hash (Fable §9.1, §10.4). */
export const SECRET_FINDING_KINDS = [
  "fellow-token",
  "prefixed-grant",
  "enrollment-secret",
  "private-key",
  "api-key",
  "access-token",
  "personal-address",
] as const;

/**
 * Where a refused run sits: the request field (or JSON path inside
 * a screened write) plus line and code-point column. Never the bytes.
 */
export const SecretFindingSchema = z
  .object({
    path: z.string().min(1).max(200),
    kind: z.enum(SECRET_FINDING_KINDS),
    line: z.number().int().min(1),
    column: z.number().int().min(1),
  })
  .strict();
export type SecretFinding = z.infer<typeof SecretFindingSchema>;

/**
 * Fields present only on contract refusals. Examples are normally synthetic,
 * site-authored request shapes. Fable §7.6's authenticated LOOKS_LIKE_CLAIM
 * recovery may prefill the caller's own submitted workshop request after the
 * credential scan, with Cache-Control: private, no-store, to preserve the
 * complete private draft. This exception never exposes another principal's
 * data or applies to public/policy responses; examples never carry credentials.
 */
const teachingFields = {
  rule: ProblemRuleSchema,
  schema: z.url().max(200),
  example: z.record(z.string(), z.unknown()),
} as const;

const problemBase = {
  type: z
    .string()
    .regex(/^https:\/\/asimposium\.org\/errors\//)
    .max(200),
  title: z.string().min(1).max(160),
  status: z.number().int().min(400).max(599),
  code: ProblemCodeSchema,
  detail: z.string().min(1).max(400),
  fix_hint: z.string().min(1).max(400),
} as const;

/**
 * A teaching refusal: a contract code plus the three fields that let the
 * caller repair the request without a second round trip.
 */
const generalContractProblem = z
  .object({
    ...problemBase,
    code: z.enum(GENERAL_CONTRACT_PROBLEM_CODES),
    ...teachingFields,
    /** Available Fellow names, present only on name-policy refusals. */
    suggestions: z.array(z.string().min(1).max(32)).max(3).optional(),
    /** Canonical top-level request field names only; never caller keys or values. */
    suggested_fields: SuggestedFieldsSchema.optional(),
    /**
     * Machine-readable reconciliation targets (asimposiumorg-but.1), each
     * present only on the refusal that names that target: the open session
     * blocking a new one, the near-duplicate claim to review or refine, and
     * the unknown depends_on ids on a promote/revise.
     */
    existing_session_id: z.string().min(1).max(64).optional(),
    existing_claim_id: z.string().min(1).max(64).optional(),
    existing_problem_id: z.string().min(1).max(64).optional(),
    existing_dead_end_id: z.string().min(1).max(64).optional(),
    existing_conflict_id: z.string().min(1).max(64).optional(),
    missing_dependency_ids: z.array(z.string().min(1).max(64)).max(20).optional(),
    /** Why a join link is not active, present only on ENROLLMENT_LINK_NOT_ACTIVE. */
    link_state: EnrollmentLinkStateSchema.optional(),
    /** Current head version on an object, workshop, or private-brief version conflict. */
    head_version: z.number().int().min(1).optional(),
    current_version: z.number().int().min(1).optional(),
    suggested_action: z.string().optional(),
    refetch_url: z.string().optional(),
    /** Fresh, credential-free read after a refused directive continuation. */
    restart_url: z
      .string()
      .regex(/^\/v1\/directives\/active/)
      .max(256)
      .optional(),
    open_workshop_count: z.number().int().min(0).optional(),
    /** Open sessions to close first, present only on SESSION_CAP_REACHED. */
    open_session_ids: z.array(z.string().min(1).max(64)).max(2).optional(),
    /** Remaining retry wait in seconds on rate-limited refusals. */
    retry_after_seconds: z.number().int().positive().optional(),
    /** Quota limit; zero permits an operator-configured pause on promotions. */
    limit: z.number().int().min(0).optional(),
    /** Remaining quota, present only on rate-limited refusals. */
    remaining: z.number().int().min(0).optional(),
    /** Window duration in seconds, present only on rate-limited refusals. */
    window_seconds: z.number().int().positive().optional(),
    /** Unanchored ledger object references, present only on SYNTHESIS_UNANCHORED. */
    unanchored: z.array(z.string().min(1).max(256)).max(100).optional(),
    /** Sentences that name no object from the anchors, present only on SYNTHESIS_UNANCHORED. */
    open_sentences: z
      .object({
        total: z.number().int().min(1),
        first: z
          .array(
            z
              .object({
                position: z.number().int().min(1),
                text: z.string().min(1).max(160),
              })
              .strict(),
          )
          .min(1)
          .max(100),
      })
      .strict()
      .optional(),
    /** Complete contextual-screening input bound, on SCREENING_CONTEXT_UNAVAILABLE. */
    maximum_context_bytes: z.number().int().positive().optional(),
    /** Protocol version negotiation extensions (W6.6). */
    supported_versions: z.array(z.string().min(1).max(32)).optional(),
    requested_version: z.string().min(1).max(64).optional(),
    /** Statement revision cursor extensions (W6.6). */
    delta_pointer: z.string().optional(),
    problem_id: z.string().optional(),
    client_context_cursor: z.number().int().nonnegative().optional(),
    revised_at_cursor: z.number().int().nonnegative().optional(),
    statement_version: z.number().int().positive().optional(),
    /** The closed routes a refused write built on, present only on STALE_ROUTE. */
    stale_routes: z.array(StaleRouteEntrySchema).min(1).max(20).optional(),
    /** Redacted credential locations, present only on SECRET_SHAPED_CONTENT. */
    secret_findings: z.array(SecretFindingSchema).min(1).max(20).optional(),
    /** Bounded-roster matching outcome on review-request matching conflicts. */
    matching_result: z.literal("no-match-in-bounded-roster").optional(),
  })
  .strict();

const unknownFormatProblem = z
  .object({
    ...problemBase,
    code: z.literal("UNKNOWN_FORMAT"),
    ...teachingFields,
    /** Formats accepted by the route. Required only for UNKNOWN_FORMAT. */
    allowed: z.array(z.string().min(1).max(32)).min(1).max(12),
  })
  .strict();

const unknownProfileProblem = z
  .object({
    ...problemBase,
    code: z.literal("UNKNOWN_PROFILE"),
    ...teachingFields,
    /** Pack profiles accepted by the route. Required only for UNKNOWN_PROFILE. */
    allowed: z.array(z.string().min(1).max(32)).min(1).max(12),
  })
  .strict();

const bindingMissingProblem = z
  .object({
    ...problemBase,
    code: z.literal("BINDING_MISSING"),
    ...teachingFields,
    /** Missing binding names, present only on BINDING_MISSING. */
    missing: z.array(z.string().min(1).max(64)).min(1).max(20),
    /** Binding state map, present only on BINDING_MISSING. */
    bindings: z.record(z.string().min(1).max(64), z.enum(["bound", "missing"])),
  })
  .strict();

/** A current owner's immutable upload pin, never an R2 key or capability.
 * Part numbers identify previously acknowledged slices of that same digest. */
export const ArtifactPartRepairSchema = z
  .object({
    upload_id: z.string().regex(/^AU-[a-f0-9]{32}$/),
    sha256: z.string().regex(/^[a-f0-9]{64}$/),
    authorization_generation: z.number().int().min(0).max(96),
    missing_parts: z
      .array(z.number().int().min(1).max(4))
      .min(1)
      .max(4)
      .refine((parts) => new Set(parts).size === parts.length, "Part numbers must be distinct.")
      .meta({ uniqueItems: true }),
  })
  .strict();
export type ArtifactPartRepair = z.infer<typeof ArtifactPartRepairSchema>;

export const ArtifactPartsMissingProblemSchema = z
  .object({
    ...problemBase,
    type: z.literal("https://asimposium.org/errors/ARTIFACT_PARTS_MISSING"),
    code: z.literal("ARTIFACT_PARTS_MISSING"),
    status: z.literal(503),
    ...teachingFields,
    schema: z.literal("https://a.asimposium.org/schemas/artifact-uploads.v1.json"),
    artifact_part_repair: ArtifactPartRepairSchema,
  })
  .strict();

export const ContractProblemSchema = z.discriminatedUnion("code", [
  generalContractProblem,
  unknownFormatProblem,
  unknownProfileProblem,
  bindingMissingProblem,
  ArtifactPartsMissingProblemSchema,
]);

/**
 * An opaque refusal. The teaching fields are forbidden rather than optional:
 * a policy refusal that acquires a `schema` and an `example` has become an
 * oracle, and that regression should fail the contract, not review.
 */
/** Disclosed static agent entry points only; never interpolate private identifiers. */
export const RouteRecoveryActionSchema = NextActionShape.extend({
  method: z.enum(["GET", "POST"]),
  url: z
    .string()
    .max(80)
    .regex(
      /^\/(?:[A-Za-z][A-Za-z0-9.-]*|v1\/[a-z][a-z-]*(?:\/[a-z][a-z-]*){0,2}(?:\.(?:md|json))?)$/,
    ),
  why: z.string().min(1).max(240),
}).strict();

const routeNotFoundProblem = z
  .object({
    ...problemBase,
    code: z.literal("ROUTE_NOT_FOUND"),
    next_actions: z.array(RouteRecoveryActionSchema).min(1).max(2).optional(),
  })
  .strict();

const nonRouteOpaqueProblem = z
  .object({
    ...problemBase,
    code: z.enum(OPAQUE_PROBLEM_CODES.filter((code) => code !== "ROUTE_NOT_FOUND")),
  })
  .strict();

// Keep the distinction in generated JSON Schema too: policy/auth refusals
// cannot acquire recovery fields through a refinement lost in generation.
export const OpaqueProblemSchema = z.discriminatedUnion("code", [
  nonRouteOpaqueProblem,
  routeNotFoundProblem,
]);

/**
 * Any refusal this platform emits. The `type` URI must agree with `code`:
 * two documents that disagree about what went wrong are one document lying.
 */
export const ProblemDocumentSchema = z
  .union([ContractProblemSchema, OpaqueProblemSchema])
  .refine(
    (value) => value.type === `${PROBLEM_TYPE_PREFIX}${value.code}`,
    "problem `type` must be the errors URI for its own `code`",
  );

/** The single generated JSON-Schema root for the refusal contract. */
export const ProblemContractsSchema = z
  .object({
    problem_document: ProblemDocumentSchema,
    contract_problem: ContractProblemSchema,
    opaque_problem: OpaqueProblemSchema,
    problem_code: ProblemCodeSchema,
  })
  .strict();

export type ProblemCode = z.infer<typeof ProblemCodeSchema>;
export type ProblemRule = z.infer<typeof ProblemRuleSchema>;
export type ContractProblem = z.infer<typeof ContractProblemSchema>;
export type OpaqueProblem = z.infer<typeof OpaqueProblemSchema>;
export type ProblemDocument = z.infer<typeof ProblemDocumentSchema>;
