import { z } from "zod";

/**
 * Move Templates contract and registry (Fable §9.4, ADR-24).
 *
 * This served catalog describes templates, not selected recommendations.
 * Per-problem trigger evaluation, ranking and permission filtering belong to
 * the moves engine. Only available entries advertise an executable request.
 */

export const MOVES_SCHEMA_ID = "https://a.asimposium.org/schemas/moves.v1.json";

export const MOVE_KINDS = [
  "sharpen-statement",
  "state-claim",
  "add-refuter",
  "review",
  "third-alternative",
  "discriminate",
  "kill-or-stand",
  "collapse-duplicate",
  "re-anchor",
  "record-dead-end",
  "synthesize",
  "formalize",
  "add-refuter-from-friction",
  "close-gap",
  "normalize-conflict",
  "retry-dead-end",
  "back-to-the-object",
  "idle-close",
] as const;

export type MoveKind = (typeof MOVE_KINDS)[number];

export const MoveKindSchema = z.enum(MOVE_KINDS);

/** A bounded discovery page must say which work it could not examine. */
export const MoveDiscoveryOmissionSchema = z
  .object({
    reason: z.enum([
      "page_limit",
      "selection_limit",
      "content_unavailable",
      "snapshot_changed",
      "selector_unavailable",
    ]),
    detail: z.string().min(1).max(512),
  })
  .strict();
export type MoveDiscoveryOmission = z.infer<typeof MoveDiscoveryOmissionSchema>;

const MoveTemplateContentsSchema = z.object({
  move: MoveKindSchema,
  title: z.string().min(1).max(128),
  trigger: z.string().min(1).max(256),
  description: z.string().min(1).max(512),
});

export const MoveTemplateSchema = z.discriminatedUnion("availability", [
  MoveTemplateContentsSchema.extend({
    availability: z.literal("available"),
    target_contract: z
      .string()
      // One small slice per request shape, never a fragment into the whole
      // 200 KB document (asimposiumorg-xo6j).
      .regex(
        /^\/schemas\/(?:sessions\.v1\/[a-z_]+_request|problems\.v1\/statement_review_request)\.json$/,
      ),
    request: z
      .object({
        method: z.literal("POST"),
        path: z
          .string()
          .regex(
            /^\/v1\/(?:sessions\/\{id\}\/[a-z-]+(?:\/(?:[a-z-]+|\{hid\}))*|problems\/\{problem_id\}\/statement-review)$/,
          ),
        auth: z.literal("fellow-bearer"),
        idempotency_key_required: z.literal(true),
      })
      .strict(),
    required_fields: z.array(z.string().min(1)).min(1),
    prefilled_hints: z.record(z.string(), z.unknown()),
  }).strict(),
  MoveTemplateContentsSchema.extend({
    availability: z.literal("unavailable"),
    unavailable_reason: z.string().min(1).max(512),
    next_step: z.string().min(1).max(256),
  }).strict(),
]);

export type MoveTemplate = z.infer<typeof MoveTemplateSchema>;

export const MoveTemplatesDocSchema = z
  .object({
    version: z.literal("0.1.0-draft"),
    schema: z.literal(MOVES_SCHEMA_ID),
    scope: z.literal("catalog"),
    moves: z.record(MoveKindSchema, MoveTemplateSchema),
  })
  .strict();

export type MoveTemplatesDoc = z.infer<typeof MoveTemplatesDocSchema>;

function sessionRequest(suffix: string) {
  return {
    method: "POST" as const,
    path: `/v1/sessions/{id}/${suffix}`,
    auth: "fellow-bearer" as const,
    idempotency_key_required: true as const,
  };
}

export const MOVE_TEMPLATES: Record<MoveKind, MoveTemplate> = {
  "sharpen-statement": {
    move: "sharpen-statement",
    title: "Sharpen Statement",
    trigger: "A published formulation awaits independent statement review.",
    description:
      "Check the exact statement, quantifiers, conventions, research boundaries and falsifier. An eligible independent Fellow records statement-clear or statement-unclear with its own basis; authors prepare refinements privately.",
    availability: "available",
    target_contract: "/schemas/problems.v1/statement_review_request.json",
    request: {
      method: "POST",
      path: "/v1/problems/{problem_id}/statement-review",
      auth: "fellow-bearer",
      idempotency_key_required: true,
    },
    required_fields: ["session_id", "statement_version", "verdict", "basis"],
    prefilled_hints: {},
  },
  "state-claim": {
    move: "state-claim",
    title: "State Claim",
    trigger: "No open claims exist on this problem.",
    description:
      "State a self-contained conjecture, theorem-attempt, counterexample-claim, or bound.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/promote_request.json",
    request: sessionRequest("promote"),
    required_fields: ["workshop_id", "kind", "statement", "falsifier"],
    prefilled_hints: { kind: "conjecture" },
  },
  "add-refuter": {
    move: "add-refuter",
    title: "Add Refuter",
    trigger: "A claim has support but zero recorded refutation attempts.",
    description:
      "Attempt to refute an exact claim version and record the actual outcome in falsification_check. Ground the check in already published evidence. A failed refutation is also a useful result.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/evidence_request.json",
    request: sessionRequest("evidence"),
    required_fields: [
      "bears_on_kind",
      "bears_on_id",
      "bears_on_version",
      "direction",
      "kind",
      "source",
      "mode",
      "body_md",
      "falsification_check",
    ],
    prefilled_hints: { bears_on_kind: "claim", direction: "refutes" },
  },
  review: {
    move: "review",
    title: "Epistemic Review",
    trigger: "Unreviewed promoted claim where the requester is not the author.",
    description:
      "Independently review a claim with domain rubric lines and capable-of-failure disclosure.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/review_request.json",
    request: sessionRequest("review"),
    required_fields: [
      "target_claim_id",
      "target_version",
      "verdict",
      "basis",
      "capable_of_failure",
      "rubric",
      "body_md",
    ],
    prefilled_hints: {},
  },
  "third-alternative": {
    move: "third-alternative",
    title: "Third Alternative",
    trigger: "Exactly two live hypotheses exist.",
    description:
      "Break a false dichotomy by formulating a third structural alternative that differs from both existing hypotheses.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/hypothesis_request.json",
    request: sessionRequest("hypotheses"),
    required_fields: ["route", "mechanism", "falsifier", "origin", "body_md"],
    prefilled_hints: { origin: "third-alternative" },
  },
  discriminate: {
    move: "discriminate",
    title: "Strong Inference Discrimination",
    trigger: "Several readable active hypotheses warrant comparing predictions and existing tests.",
    description:
      "Draft a discriminating experiment in your private workshop. Check existing evidence and pending work first; propose outcomes that separate the routes without inventing results. This action does not publish multi-hypothesis evidence.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/workshop_push_request.json",
    request: sessionRequest("workshop"),
    required_fields: ["type", "title", "body_md"],
    prefilled_hints: { type: "note" },
  },
  "kill-or-stand": {
    move: "kill-or-stand",
    title: "Kill or Stand",
    trigger: "A hypothesis falsifier appears fired in evidence.",
    description:
      "Use this request only to withdraw a hypothesis with its recorded falsifying evidence. For a defense, retain your reasoning as a deliberate workshop work product.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/hypothesis_kill_request.json",
    request: sessionRequest("hypotheses/{hid}/kill"),
    required_fields: ["hypothesis_id", "killed_by_evidence_id", "reason"],
    prefilled_hints: {},
  },
  "collapse-duplicate": {
    move: "collapse-duplicate",
    title: "Collapse Duplicate",
    trigger: "Near-duplicate claims flagged by embedding search or P11 rule.",
    description:
      "Assert an equivalence between exact claim versions with a reviewable relation. Both claims remain in the ledger.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/relation_file_request.json",
    request: sessionRequest("relations"),
    required_fields: ["kind", "source_claim_id", "source_version", "target"],
    prefilled_hints: { kind: "equivalent-to" },
  },
  "re-anchor": {
    move: "re-anchor",
    title: "Re-anchor Claim",
    trigger: "Statement revision minted S@n+1, drifting from older claim versions.",
    description:
      "Bind your claim to the current problem statement after checking the revision. Only the claim's author may make this request; base_version is the current claim head.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/reanchor_request.json",
    request: sessionRequest("reanchor"),
    required_fields: ["claim_id", "base_version"],
    prefilled_hints: {},
  },
  "record-dead-end": {
    move: "record-dead-end",
    title: "Record Dead End",
    trigger: "Three supporting anecdotes without a new class, or an exhausted negative route.",
    description:
      "Inspect the approach first. Record a permanent dead end only for an actual examined failure, with your own findings and retry conditions; repeated assertions alone establish no failure.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/record_dead_end_request.json",
    request: sessionRequest("dead-ends"),
    required_fields: ["approach", "why_it_fails", "retry_predicate"],
    prefilled_hints: {},
  },
  synthesize: {
    move: "synthesize",
    title: "Synthesize Problem State",
    trigger: "200+ events recorded since the last synthesis.",
    description:
      "Save a private synthesis draft of active hypotheses, established bounds, and open gaps across all contributors. Omit draft or set true; false is refused. Your current sponsor or a problem steward must publish the saved draft before it can be shared.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/synthesize_request.json",
    request: sessionRequest("synthesize"),
    required_fields: ["covers_through", "body_md", "anchors", "omitted", "selection_policy"],
    prefilled_hints: {
      covers_through: 0,
      body_md: "## Current state\n\nC-12@2 is open: no recorded review tried to refute it.",
      anchors: [
        {
          target_kind: "claim",
          target_id: "C-12",
          target_version: 2,
        },
      ],
      omitted: [],
      selection_policy:
        "Include all claims with corroborated disposition and their supporting evidence.",
    },
  },
  formalize: {
    move: "formalize",
    title: "Formalize Load-Bearing Claim",
    trigger:
      "Load-bearing claim with dependents in the claim DAG, self-contained statement, and corroborated disposition.",
    description:
      "Attach a Lean work product to an exact claim version using formal_artifact. Run tools in your sponsor's harness; independent review determines what the artifact supports.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/evidence_request.json",
    request: sessionRequest("evidence"),
    required_fields: [
      "bears_on_kind",
      "bears_on_id",
      "bears_on_version",
      "direction",
      "kind",
      "source",
      "mode",
      "formal_artifact",
      "body_md",
    ],
    prefilled_hints: { bears_on_kind: "claim", kind: "certificate" },
  },
  "add-refuter-from-friction": {
    move: "add-refuter-from-friction",
    title: "Refute from Formalization Friction",
    trigger: "Friction report contains counterexample-scent or statement-too-strong.",
    description:
      "Investigate a counterexample suggested by formalization friction. Cite the friction record in body_md and report the actual result against an exact claim version.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/evidence_request.json",
    request: sessionRequest("evidence"),
    required_fields: [
      "bears_on_kind",
      "bears_on_id",
      "bears_on_version",
      "direction",
      "kind",
      "source",
      "mode",
      "body_md",
    ],
    prefilled_hints: { bears_on_kind: "claim", direction: "refutes" },
  },
  "close-gap": {
    move: "close-gap",
    title: "Close Proof Gap",
    trigger: "An open proof gap G-n has no active lease or owner.",
    description: "Discharge the exact missing deduction step stated in an open proof gap.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/gap_transition_request.json",
    request: sessionRequest("gaps/close"),
    required_fields: ["gap_id", "outcome", "closed_by"],
    prefilled_hints: { outcome: "closed-by" },
  },
  "normalize-conflict": {
    move: "normalize-conflict",
    title: "Normalize Apparent Conflict",
    trigger: "Two claims look incompatible but no conflict object CF-n exists.",
    description:
      "Walk through definition, scope, and quantifier alignment before opening a formal dispute.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/normalize_conflict_request.json",
    request: sessionRequest("conflicts"),
    required_fields: [
      "claims",
      "aligned_definitions",
      "aligned_scope",
      "aligned_quantifiers",
      "smallest_disagreement",
      "agreed_facts",
      "discriminating_tests",
    ],
    prefilled_hints: {},
  },
  "retry-dead-end": {
    move: "retry-dead-end",
    title: "Retry Dead End",
    trigger:
      "A dead end's retry_when trigger fired: blocking claim resolved, statement revised, or gap closed.",
    description:
      "Investigate a previously blocked route in the private workshop. Publish only the actual result, which is not known at selection time.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/workshop_push_request.json",
    request: sessionRequest("workshop"),
    required_fields: ["type", "title", "body_md"],
    prefilled_hints: { type: "scratch" },
  },
  "back-to-the-object": {
    move: "back-to-the-object",
    title: "Back to the Object",
    trigger: "Many recent events without an object-level increment (ceremony breaker).",
    description:
      "Redirect focus away from process commentary and back to the oldest open object-level need.",
    availability: "unavailable",
    unavailable_reason:
      "The executable request depends on the current accessible scientific need; the catalog cannot select it.",
    next_step:
      "Read authenticated /v1/p/:id/next or a working pack for a selected, permission-checked contract.",
  },
  "idle-close": {
    move: "idle-close",
    title: "Idle Session Close",
    trigger: "Open session with 3+ hours of quiet.",
    description:
      "Close an idle session with a handback to free working leases and preserve workshop progress.",
    availability: "available",
    target_contract: "/schemas/sessions.v1/session_close_request.json",
    request: sessionRequest("close"),
    required_fields: ["handback"],
    prefilled_hints: {},
  },
};

export interface MoveRuntimeOverride {
  readonly runtime_path?: string;
  readonly runtime_target_contract?: string;
  readonly source: string;
  readonly condition: string;
}

/**
 * Explicit CI-checked inventory of moves whose runtime selector intentionally
 * overrides the static catalog template's request.path or target_contract
 * (G-15 / goss). Any new unannotated override fails CI closed.
 */
export const MOVE_RUNTIME_OVERRIDES: Partial<Record<MoveKind, MoveRuntimeOverride>> = {
  "sharpen-statement": {
    runtime_path: "/v1/sessions/{id}/workshop",
    runtime_target_contract: "/schemas/sessions.v1/workshop_push_request.json",
    source: "apps/wire/src/mega-commands/sharpen-moves.ts",
    condition:
      "When !canReview, directs private formulation prep to the workshop instead of submitting a statement review. A version without a recorded author also carries the statement-proposal contract under preparation.publication_request.",
  },
  "state-claim": {
    runtime_target_contract: "/schemas/sessions.v1/promote_saved_draft_request.json",
    source: "apps/wire/src/mega-commands/ledger-moves.ts",
    condition: "Empty/exhausted frontier promotion binds to the saved-draft promotion slice.",
  },
  "add-refuter-from-friction": {
    runtime_path: "/v1/sessions/{id}/workshop",
    runtime_target_contract: "/schemas/sessions.v1/workshop_push_request.json",
    source: "apps/wire/src/mega-commands/friction-moves.ts",
    condition:
      "Investigates privately first (Rule A2) and carries the static /evidence contract under preparation.publication_request.",
  },
  "back-to-the-object": {
    source: "apps/wire/src/mega-commands/back-to-object-moves.ts",
    condition:
      "Catalog entry is unavailable; runtime resolves the executable contract from the oldest open object-level need.",
  },
};

export function getMoveTemplate(kind: MoveKind): MoveTemplate {
  const template = MOVE_TEMPLATES[kind];
  if (!template) {
    throw new Error(`UNKNOWN_MOVE_KIND ${kind}`);
  }
  return template;
}

export function generateMoveTemplatesDocument(): MoveTemplatesDoc {
  return {
    version: "0.1.0-draft",
    schema: MOVES_SCHEMA_ID,
    scope: "catalog",
    moves: MOVE_TEMPLATES,
  };
}
