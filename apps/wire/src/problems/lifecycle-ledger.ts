import type { ProblemPublicationPreview, ProblemStatementProposal } from "@asimposium/contracts";
import {
  type ClaimDependencyPin,
  canonicalJson,
  OPAQUE_PROBLEM_CODES,
  type ProblemCode,
  ProblemGovernanceEventSchema,
  ProblemGovernanceKeySchema,
  type ProblemLifecycleActionRequest,
} from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import {
  directiveDisclosureCompleteSql,
  directiveDisclosureLineageSql,
  directiveDisclosureStatusSql,
} from "../directives/disclosure-store.ts";
import { validatedProblem } from "../http/envelope";
import { notifyProblemFollowersOfStatementRevision } from "../inbox/store";
import {
  genesisChainDigest,
  KraterIdempotencyConflictError,
  KraterLedgerPreconditionError,
  sha256Hex,
  writeLedgerEvent,
} from "../krater/krater";
import {
  checkedD1Rows,
  eventContentHiddenSql,
  PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL,
} from "../krater/public-content";
import { prepareDeadEndTriggers } from "../ledger/dead-ends";
import {
  type PublishedProblemFormulation,
  type PublishedProblemGovernance,
  readPublishedProblemFormulation,
  readPublishedProblemGovernance,
} from "../ledger/problem-formulation-read.ts";
import {
  findScientificClaim,
  type ScientificClaim,
  ScientificInputError,
} from "../ledger/scientific-checks";
import { sponsorCaseActorId } from "../moderation/store.ts";
import {
  type ScreenedPublication,
  screeningCommitRefusal,
  sponsorScreeningPublicationStatements,
} from "../screening/ingress";
import {
  checkAndReserveQuota,
  inFlightHint,
  promotionRateLimitedProblem,
  settleQuotaReservation,
  settleQuotaReservationStatement,
} from "../sessions/quota";
import { normHash } from "../split/policy";
import {
  admitsWriter,
  isProblemAccessAction,
  type ProblemAccessAction,
  problemAccessActionReceipt,
  writerSlotRefusal,
} from "./access-actions.ts";
import {
  formulationHasBlankPart,
  hasBlankPart,
  problemBoundariesRequired,
  problemBoundaryFields,
  sameFormulation,
} from "./boundaries.ts";
import { refuseWhileHidden } from "./closed-problem.ts";
import {
  getProblemCreationBudget,
  isProblemCreationRateLimitError,
  problemCreationAccountingStatements,
  problemCreationQuotaUnavailableProblem,
  problemCreationRateLimitedProblem,
} from "./creation-quota.ts";
import { readResultReviewSelection } from "./governance-read.ts";
import { unknownMappedClaim } from "./merges-read.ts";
import {
  forkOriginHidden,
  loadProblemPublicationSnapshot,
  type ProblemPublicationSnapshot,
  problemPublicationGuard,
} from "./publication-preview.ts";
import {
  type ProblemResolutionSnapshot,
  prepareProblemResolution,
} from "./resolution-admission.ts";
import { WRITER_SLOT_FREE_SQL } from "./roster.ts";
import {
  loadStatementRevisionSnapshot,
  type StatementRevisionSnapshot,
  statementProposalAcceptanceStatement,
  statementRevisionGuard,
  statementRevisionReceipt,
  statementRevisionRefusal,
} from "./statement-revision-proposals.ts";

interface ProblemSnapshot {
  id: string;
  public_seq: number;
  sponsor_id: string | null;
  created_by_fellow_id: string | null;
  title: string;
  status: string;
  current_statement_version: number;
  unlisted?: number;
  created_at?: string;
  areas?: string;
  famous_guardrail?: string | null;
  admission_mode?: string;
  writer_cap?: number | null;
  canonical_problem_id?: string | null;
  forked_from_problem_id?: string | null;
}

const governanceEventTypes = {
  publish: "problem.admitted",
  "revise-statement": "problem.statement-revised",
  "enter-result-review": "problem.result-review-started",
  "result-review-failed": "problem.result-review-failed",
  resolve: "problem.resolved",
  retire: "problem.retired",
  list: "problem.listed",
  unlist: "problem.unlisted",
  "set-admission-mode": "problem.admission-mode-changed",
  "manage-steward": "problem.steward-updated",
  "manage-member": "problem.member-updated",
  "set-writer-cap": "problem.writer-cap-changed",
  merge: "problem.merged",
  fork: "problem.forked",
} as const;

/** The lifecycle commands that append a public event. `set-areas` is absent: it
 * only edits a private draft. */
export type PublicProblemGovernanceAction = Extract<
  ProblemLifecycleActionRequest,
  { action: keyof typeof governanceEventTypes }
>;

const MERGE_TARGET_STATUSES_SQL =
  "('sharpening', 'active', 'dormant', 'under-result-review', 'resolved')";

/** Bind a checked public formulation to the governance transaction. Visibility
 * controls can change without advancing a problem's scientific cursor, so a
 * captured sequence alone cannot authorize publishing a fork or redirect. */
function lineageFormulationGuard(
  source: PublishedProblemFormulation,
  merge: boolean,
  guardedMerge = false,
): { readonly sql: string; readonly bindings: readonly (string | number)[] } {
  return {
    sql: `AND EXISTS (
      SELECT 1 FROM problems lineage_problem
      JOIN events lineage_event ON lineage_event.problem_id = lineage_problem.id
        AND lineage_event.object_id = lineage_problem.id AND lineage_event.object_kind = 'problem'
        AND lineage_event.type IN ('problem.admitted', 'problem.statement-revised')
      JOIN event_content lineage_content ON lineage_content.event_id = lineage_event.id
        AND lineage_content.payload_sha256 = lineage_event.payload_sha256
        AND lineage_content.redacted_at IS NULL AND lineage_content.payload_json IS NOT NULL
      WHERE lineage_problem.id = ? AND lineage_problem.status <> 'private-draft'
        AND lineage_problem.current_statement_version = ?
        AND lineage_event.id = ? AND lineage_event.payload_sha256 = ?
        AND lineage_event.object_version = lineage_problem.current_statement_version
        AND lineage_event.seq <= lineage_problem.public_seq
        ${
          merge
            ? `AND lineage_problem.status IN ${MERGE_TARGET_STATUSES_SQL}
        AND lineage_problem.canonical_problem_id IS NULL
        ${guardedMerge ? "AND lineage_problem.famous_guardrail IS NOT NULL" : ""}`
            : ""
        }
        AND NOT ${eventContentHiddenSql("lineage_event")}
    )`,
    bindings: [
      source.problem.id,
      source.problem.current_statement_version,
      source.publication.event_id,
      source.publication.payload_sha256,
    ],
  };
}

/** A fork copies the guardrail and areas out of the publish event, which a
 * revised statement no longer names. Hold that event too: it can be hidden
 * between the read and the write. */
function inheritedGovernanceGuard(source: PublishedProblemGovernance): {
  readonly sql: string;
  readonly bindings: readonly (string | number)[];
} {
  return {
    sql: `AND EXISTS (
      SELECT 1 FROM events inherited_event
      JOIN event_content inherited_content ON inherited_content.event_id = inherited_event.id
        AND inherited_content.payload_sha256 = inherited_event.payload_sha256
        AND inherited_content.redacted_at IS NULL AND inherited_content.payload_json IS NOT NULL
      WHERE inherited_event.id = ? AND inherited_event.payload_sha256 = ?
        AND NOT ${eventContentHiddenSql("inherited_event")}
    )`,
    bindings: [source.publication.event_id, source.publication.payload_sha256],
  };
}

function refusal(
  code: ProblemCode,
  status: number,
  detail: string,
  fixHint: string,
  example?: Readonly<Record<string, unknown>>,
): Response {
  const isOpaque = (OPAQUE_PROBLEM_CODES as readonly string[]).includes(code);
  return validatedProblem({
    code,
    status,
    title: "Problem governance write could not be applied",
    detail,
    fixHint,
    ...(isOpaque
      ? {}
      : {
          rule: code === "PREMATURE_RESOLUTION" ? "P3" : "A5",
          extensions: {
            schema: "https://a.asimposium.org/schemas/problems.v1.json",
            example:
              example ??
              (code === "PREMATURE_RESOLUTION"
                ? {
                    action: "resolve",
                    direction: "affirmed",
                    closing_synthesis: {
                      synthesis_id: "SYNTH-1",
                      summary: "The unchanged body of the published Fellow closing synthesis.",
                      no_claim_boundary: {
                        verified: ["The exact selected result and its declared scope."],
                        mechanisms: ["The mechanisms documented in the closing synthesis."],
                        independence_tiers: ["The recorded review tiers."],
                        remaining_external_validation: [
                          "The remaining validation stated by the Fellow.",
                        ],
                      },
                    },
                    headers: { "Idempotency-Key": "resolution-1" },
                  }
                : {
                    action: "publish",
                    reviewed_statement_version: 1,
                    reviewed_digest: "0".repeat(64),
                    headers: { "Idempotency-Key": "publication-1" },
                  }),
          },
        }),
  });
}

/** A public problem is not its creator's property (plan 6.8): any sponsor may go on from a listed
 * one in a private draft of its own (ejsx.97). Every other command needs a steward. */
export const forkIsOpenToAnySponsor = (problem: {
  readonly status: string;
  readonly unlisted?: number;
}): boolean => problem.unlisted === 0 && problem.status !== "private-draft";

export const problemGovernanceRefused = (): Response =>
  validatedProblem({
    status: 403,
    code: "WRITE_REFUSED",
    title: "The write is not authorized for this credential",
    detail: "This credential may not perform this write now.",
    fixHint: "Check the console for the credential state or contact your sponsor.",
  });

/**
 * A steward added or transferred to must be a sponsor this site knows (a
 * transfer to an unknown id would leave no one able to govern), and a member
 * must be an enrolled Fellow; otherwise an arbitrary id would enter the
 * problem's governance rows and, once public, its governance event (ux6q).
 * Shared by the private-draft and public lifecycle paths.
 */
export async function governanceTargetRefusal(
  db: D1Database,
  problemId: string,
  action: ProblemLifecycleActionRequest,
  actingSponsorId: string,
): Promise<Response | null> {
  // A transfer to oneself would insert nothing and then delete the actor's
  // own steward row, leaving a sole steward's problem with none.
  if (
    action.action === "manage-steward" &&
    action.operation === "transfer" &&
    action.target_sponsor_id === actingSponsorId
  ) {
    return refusal(
      "WRITE_REFUSED",
      422,
      "Stewardship cannot be transferred to the steward who holds it.",
      "Name a different sponsor as the transfer target.",
    );
  }
  if (action.action === "manage-steward") {
    const target = await db
      .prepare(`SELECT 1 FROM sponsors WHERE sponsor_id = ? AND (? = 'remove' OR (
        tombstoned_at IS NULL AND NOT EXISTS (SELECT 1 FROM suspended_sponsors
          WHERE sponsor_id = sponsors.sponsor_id)))`)
      .bind(action.target_sponsor_id, action.operation)
      .first();
    if (!target) {
      return refusal(
        "WRITE_REFUSED",
        422,
        "The target sponsor is not available for this stewardship action.",
        "Name an active sponsor who has signed in to ASImposium; an existing inactive steward may still be removed.",
      );
    }
  }
  if (action.action === "manage-member") {
    const target = await db
      .prepare("SELECT 1 FROM enrollment_fellows WHERE fellow_id = ?")
      .bind(action.target_fellow_id)
      .first();
    if (!target) {
      return refusal(
        "WRITE_REFUSED",
        422,
        "The target Fellow is not enrolled.",
        "Name an enrolled Fellow's fellow_id.",
      );
    }
  }
  return writerSlotRefusal(db, problemId, action);
}

/** Sponsor governance has its own attribution; it never borrows a Fellow session. */
export async function applyPublicProblemGovernance(
  db: D1Database,
  problem: ProblemSnapshot,
  sponsorId: string,
  action: PublicProblemGovernanceAction,
  request: Request,
  screening?: {
    readonly sponsorLimit: number | null;
    readonly screen: (
      revision?: ProblemStatementProposal,
      publication?: ProblemPublicationPreview,
      submittedBySponsor?: boolean,
      listed?: PublishedProblemFormulation,
    ) => Promise<Response | ScreenedPublication>;
  },
): Promise<Response> {
  const key = ProblemGovernanceKeySchema.safeParse(request.headers.get("idempotency-key"));
  if (!key.success)
    return refusal(
      "IDEMPOTENCY_KEY_INVALID",
      400,
      "A stable Idempotency-Key is required for exact retries.",
      "Send 1–160 letters, digits, dots, underscores or hyphens; retain the key on retries.",
    );
  const now = new Date().toISOString();
  const cutoff = new Date(Date.parse(now) - 86_400_000).toISOString();
  const scopedKey = `problem-governance:${await sha256Hex(JSON.stringify([sponsorId, key.data]))}`;
  const digest = await sha256Hex(JSON.stringify([problem.id, sponsorId, action]));
  const conflict = () =>
    refusal(
      "IDEMPOTENCY_CONFLICT",
      409,
      "This key already identifies another request.",
      "Retry the original body or use a new key.",
    );

  // Replay the immutable outcome, even if later actions changed the current projection.
  async function replay(): Promise<Response | undefined> {
    const receipt = await db
      .prepare(`
      SELECT i.request_digest, e.id AS event_id, e.type, e.object_id, e.object_kind, e.actor_sponsor_id,
             e.created_at, e.payload_sha256, c.payload_json
      FROM idempotency i LEFT JOIN events e ON e.id = i.event_id
      LEFT JOIN event_content c ON c.event_id = e.id
      WHERE i.problem_id = ? AND i.idempotency_key = ? AND i.created_at > ?
      ${
        action.action === "manage-steward" || action.action === "revise-statement"
          ? `AND EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = ? AND tombstoned_at IS NULL)
        AND NOT EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = ?)`
          : ""
      }
    `)
      .bind(
        problem.id,
        scopedKey,
        cutoff,
        ...(action.action === "manage-steward" || action.action === "revise-statement"
          ? [sponsorId, sponsorId]
          : []),
      )
      .first<{
        request_digest: string;
        event_id: string;
        type: string;
        object_id: string;
        object_kind: string;
        actor_sponsor_id: string;
        created_at: string;
        payload_sha256: string;
        payload_json: string | null;
      }>();
    if (!receipt) return undefined;
    if (receipt.request_digest !== digest) return conflict();
    if (
      receipt.payload_json === null ||
      (await sha256Hex(receipt.payload_json)) !== receipt.payload_sha256
    )
      throw new Error("Problem governance receipt content is unavailable or corrupt.");
    const event = ProblemGovernanceEventSchema.parse(JSON.parse(receipt.payload_json));
    if (
      receipt.object_kind !== "problem" ||
      receipt.object_id !== problem.id ||
      receipt.actor_sponsor_id !== sponsorId ||
      event.acting_principal.id !== sponsorId ||
      event.problem.id !== problem.id ||
      event.action !== action.action ||
      event.problem.updated_at !== receipt.created_at ||
      receipt.type !== governanceEventTypes[event.action]
    )
      throw new Error("Problem governance receipt does not match its event envelope.");
    // The event records unlisted for replay (48js); of the responses, only
    // the one to a listing change carries it.
    const { unlisted: _unlisted, ...responseProblem } = event.problem as typeof event.problem & {
      unlisted?: boolean;
    };
    const accessAction: ProblemAccessAction | undefined =
      event.action === "set-admission-mode"
        ? { action: event.action, mode: event.problem.admission_mode }
        : event.action === "manage-member"
          ? event
          : event.action === "manage-steward" && action.action === "manage-steward"
            ? action
            : undefined;
    return Response.json(
      {
        // A transfer may revoke the acting sponsor's authority. Its own
        // historical command remains recoverable without returning any
        // formulation or newly governed workspace content.
        problem:
          event.action === "manage-steward"
            ? { id: problem.id, updated_at: event.problem.updated_at }
            : event.action === "revise-statement"
              ? {
                  id: problem.id,
                  status: event.problem.status,
                  current_statement_version: event.problem.current_statement_version,
                  updated_at: event.problem.updated_at,
                }
              : event.action === "list" || event.action === "unlist"
                ? event.problem
                : responseProblem,
        ...(event.action === "result-review-failed" ? { reason: event.reason } : {}),
        ...(accessAction
          ? {
              governance_action: problemAccessActionReceipt(
                problem.id,
                sponsorId,
                accessAction,
                event.problem.updated_at,
                receipt.event_id,
              ),
            }
          : {}),
        ...(event.action === "fork" ? { forked_problem_id: event.forked_problem_id } : {}),
        ...(event.action === "revise-statement" &&
        action.action === "revise-statement" &&
        event.source_fellow_id !== undefined
          ? {
              statement_revision: statementRevisionReceipt(
                action,
                event.source_fellow_id,
                receipt.event_id,
              ),
            }
          : {}),
      },
      { headers: { "cache-control": "private, no-store" } },
    );
  }

  const previous = await replay();
  if (previous) return previous;
  const listing = action.action === "list" || action.action === "unlist";
  // A concurrent identical command may change authority or the selected result
  // after the first lookup. Its receipt wins over later mutable refusals.
  const currentStateRefusal = async (response: Response): Promise<Response> =>
    action.action === "manage-steward" ||
    action.action === "revise-statement" ||
    action.action === "enter-result-review" ||
    action.action === "result-review-failed" ||
    listing
      ? ((await replay()) ?? response)
      : response;
  const steward = await db
    .prepare("SELECT 1 FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ?")
    .bind(problem.id, sponsorId)
    .first();
  const governs = Boolean(steward) || problem.sponsor_id === sponsorId;
  const mayAct = governs || (action.action === "fork" && forkIsOpenToAnySponsor(problem));
  // Every command below publishes something about the problem, so a hidden one takes none of them
  // (ejsx.98). Asked before an attempt is counted. Whoever may not act on it learns that instead.
  const hidden = mayAct ? await refuseWhileHidden(db, problem.id) : undefined;
  if (hidden) return currentStateRefusal(hidden);
  const publishing = action.action === "publish";
  const revising = action.action === "revise-statement";
  let reviewedPublication: ProblemPublicationSnapshot | undefined;
  let reviewedRevision: StatementRevisionSnapshot | undefined;
  if (action.action === "revise-statement") {
    reviewedRevision = await loadStatementRevisionSnapshot(
      db,
      problem.id,
      action.proposal_id,
      sponsorId,
    );
    if (
      !reviewedRevision?.preview.can_accept ||
      reviewedRevision.preview.review_digest !== action.reviewed_digest ||
      reviewedRevision.row.base_statement_version !== action.reviewed_statement_version ||
      reviewedRevision.row.current_statement_version !== problem.current_statement_version ||
      reviewedRevision.row.problem_status !== problem.status ||
      reviewedRevision.row.title !== problem.title
    )
      return currentStateRefusal(statementRevisionRefusal(reviewedRevision));
  }
  const revisionGuard = reviewedRevision ? statementRevisionGuard(reviewedRevision) : undefined;
  if (action.action === "publish") {
    reviewedPublication = await loadProblemPublicationSnapshot(db, problem.id, sponsorId);
    const unchangedFields = [
      "id",
      "title",
      "status",
      "current_statement_version",
      "sponsor_id",
      "created_by_fellow_id",
      "unlisted",
      "created_at",
      "areas",
      "famous_guardrail",
      "admission_mode",
      "writer_cap",
    ] as const;
    if (
      !reviewedPublication ||
      reviewedPublication.preview.review_digest !== action.reviewed_digest ||
      reviewedPublication.preview.problem.current_statement_version !==
        action.reviewed_statement_version ||
      unchangedFields.some((field) => problem[field] !== reviewedPublication?.row[field])
    ) {
      return refusal(
        "OBJECT_VERSION_CONFLICT",
        409,
        "The exact draft reviewed for publication is no longer available or has changed.",
        "Read the signed publication preview, review its complete formulation and visibility, and submit its statement version and review digest with a new key.",
      );
    }
    if (hasBlankPart(reviewedPublication.row)) return formulationHasBlankPart();
    if (await forkOriginHidden(db, problem.id))
      return refusal(
        "OBJECT_VERSION_CONFLICT",
        409,
        "This draft cannot be published now.",
        "Propose a new problem in your own words, or try this draft again later with a new key.",
      );
  }
  const publicationGuard = reviewedPublication
    ? problemPublicationGuard(reviewedPublication)
    : undefined;

  // Check lifecycle status transitions
  if (publishing) {
    if (problem.status !== "private-draft") {
      return refusal(
        "OBJECT_VERSION_CONFLICT",
        409,
        "The current problem state does not permit this transition.",
        "Read the current problem before choosing a new lifecycle action.",
      );
    }
  } else if (action.action === "enter-result-review") {
    if (!["active", "dormant", "under-result-review"].includes(problem.status)) {
      return currentStateRefusal(
        refusal(
          "OBJECT_VERSION_CONFLICT",
          409,
          "The current problem state does not permit this transition.",
          "Read the current problem before choosing a new lifecycle action.",
        ),
      );
    }
  } else if (action.action === "result-review-failed") {
    if (problem.status !== "under-result-review") {
      return currentStateRefusal(
        refusal(
          "OBJECT_VERSION_CONFLICT",
          409,
          "Only a problem under result review has a review to end.",
          "Read the current problem before choosing a new lifecycle action.",
        ),
      );
    }
  } else if (listing) {
    if (problem.status === "private-draft") {
      return refusal(
        "OBJECT_VERSION_CONFLICT",
        409,
        "A private draft is in no public list yet.",
        "Publish the draft through its reviewed publication flow first, then change its listing.",
      );
    }
    if ((problem.unlisted === 1) === (action.action === "unlist")) {
      return currentStateRefusal(
        refusal(
          "OBJECT_VERSION_CONFLICT",
          409,
          action.action === "unlist"
            ? "This problem is already out of the public lists. Nothing was recorded."
            : "This problem is already in the public lists. Nothing was recorded.",
          "Read the current problem. To change it back, send the opposite action with a new key.",
        ),
      );
    }
  } else if (action.action === "retire" || revising || action.action === "merge") {
    if (!["sharpening", "active", "dormant", "under-result-review"].includes(problem.status)) {
      return refusal(
        "OBJECT_VERSION_CONFLICT",
        409,
        "The current problem state does not permit this transition.",
        "Read the current problem before choosing a new lifecycle action.",
      );
    }
  } else if (
    ["set-admission-mode", "manage-steward", "manage-member", "set-writer-cap"].includes(
      action.action,
    )
  ) {
    if (problem.status === "retired" || problem.status === "resolved") {
      return currentStateRefusal(
        refusal(
          "WRITE_REFUSED",
          422,
          "Cannot modify a closed problem.",
          "Fork the problem if you want to explore an alternate formulation.",
        ),
      );
    }
  }

  // Steward authority check: creator sponsor or active steward in problem_stewards
  if (!mayAct) return currentStateRefusal(problemGovernanceRefused());

  if (publishing) {
    if (!reviewedPublication) return problemGovernanceRefused();
    if (!reviewedPublication.submittedBySponsor) {
      const fellow = await db
        .prepare("SELECT status FROM enrollment_fellows WHERE fellow_id = ?")
        .bind(reviewedPublication.preview.author?.fellow_id ?? null)
        .first<{ status: string }>();
      if (fellow?.status !== "active") return problemGovernanceRefused();
    }
    // Refused here and not in the event contract: publications recorded before
    // this rule may have no area, and they must still replay.
    if (reviewedPublication.preview.problem.areas.length === 0) {
      return refusal(
        "STATEMENT_INCOMPLETE",
        422,
        "This draft names no research area, so no reader could find it by subject.",
        "Set at least one area on the private draft with the set-areas action, read the publication preview again, then publish with its new digest.",
        {
          action: "set-areas",
          areas: ["number-theory"],
          headers: { "Idempotency-Key": "areas-1" },
        },
      );
    }
  }

  let lineageGuard: ReturnType<typeof lineageFormulationGuard> | undefined;
  let inheritedGuard: ReturnType<typeof inheritedGovernanceGuard> | undefined;
  if (action.action === "merge") {
    if (action.canonical_problem_id === problem.id) {
      return refusal(
        "WRITE_REFUSED",
        422,
        "Cannot merge a problem into itself.",
        "Provide a different canonical problem ID.",
      );
    }
    const canonical = await db
      .prepare(`SELECT id, public_seq, current_statement_version,
          (famous_guardrail IS NOT NULL) AS guarded FROM problems
        WHERE id = ? AND status IN ${MERGE_TARGET_STATUSES_SQL}
          AND public_seq > 0 AND canonical_problem_id IS NULL`)
      .bind(action.canonical_problem_id)
      .first<{
        id: string;
        public_seq: number;
        current_statement_version: number;
        guarded: number;
      }>();
    const publishedCanonical = canonical
      ? await readPublishedProblemFormulation(db, canonical.id, canonical.public_seq)
      : undefined;
    if (
      !canonical ||
      !publishedCanonical ||
      publishedCanonical.problem.current_statement_version !== canonical.current_statement_version
    ) {
      return refusal(
        "OBJECT_VERSION_CONFLICT",
        409,
        "The canonical problem is not an available published merge target.",
        "Choose a visible, unmerged problem that is sharpening, active, dormant, under result review, or resolved.",
      );
    }
    const guarded = problem.famous_guardrail != null;
    if (guarded && canonical.guarded !== 1) {
      return refusal(
        "STATEMENT_INCOMPLETE",
        422,
        "This problem carries a famous-problem guardrail and the chosen canonical problem does not. Merging them would drop the rule that a resolution needs recorded external expert review.",
        "Merge into a problem that carries a guardrail. To keep an unguarded problem instead, merge it into this one.",
        {
          action: "merge",
          canonical_problem_id: "P-GUARDED",
          headers: { "Idempotency-Key": "merge-1" },
        },
      );
    }
    // Recheck target eligibility when the source retires. In particular,
    // simultaneous A -> B and B -> A merges must not create a redirect cycle.
    lineageGuard = lineageFormulationGuard(publishedCanonical, true, guarded);
    if (action.claim_mapping !== undefined) {
      const unknown = await unknownMappedClaim(
        db,
        problem.id,
        action.canonical_problem_id,
        action.claim_mapping,
      );
      if (unknown !== undefined)
        return refusal(
          "CLAIM_NOT_FOUND",
          422,
          `The claim mapping names ${unknown.claim} of ${unknown.problem_id}, which does not exist.`,
          "Map a claim of this problem, without a version, to one exact claim version of the canonical problem. Omit claim_mapping when no claim corresponds.",
          {
            action: "merge",
            canonical_problem_id: "P-EXAMPLE",
            claim_mapping: { "C-3": "C-7@2" },
            headers: { "Idempotency-Key": "merge-1" },
          },
        );
    }
  }

  const targetRefused = await governanceTargetRefusal(db, problem.id, action, sponsorId);
  if (targetRefused) return currentStateRefusal(targetRefused);

  // 0a5p: the count below can be stale under concurrent removes, so the
  // ledger precondition also requires another steward to remain.
  const removingSteward = action.action === "manage-steward" && action.operation === "remove";
  const removedSteward = removingSteward ? action.target_sponsor_id : null;
  if (action.action === "manage-steward" && action.operation === "remove") {
    const stewardCount = await db
      .prepare("SELECT COUNT(*) as count FROM problem_stewards WHERE problem_id = ?")
      .bind(problem.id)
      .first<{ count: number }>();
    if (
      (stewardCount?.count ?? 1) <= 1 &&
      (action.target_sponsor_id === sponsorId || action.target_sponsor_id === problem.sponsor_id)
    ) {
      return currentStateRefusal(
        refusal(
          "WRITE_REFUSED",
          422,
          "Cannot remove the sole steward of a problem.",
          "Add another steward before removing this one.",
        ),
      );
    }
  }

  let parentCursor = 0;
  let forkedProblemId = "";
  let forkSource: PublishedProblemFormulation | undefined;
  let inherited: PublishedProblemGovernance | undefined;
  if (action.action === "fork") {
    forkSource = await readPublishedProblemFormulation(db, problem.id, problem.public_seq);
    if (
      !forkSource ||
      forkSource.problem.current_statement_version !== problem.current_statement_version
    ) {
      return (
        (await refuseWhileHidden(db, problem.id)) ??
        refusal(
          "OBJECT_VERSION_CONFLICT",
          409,
          "A fork requires an available published parent formulation.",
          "Publish the parent through its reviewed publication flow, or select an available public problem.",
        )
      );
    }
    // A lineage cursor belongs to the parent event log, never to the site's
    // global public-change counter. The transaction below freezes this head.
    parentCursor = problem.public_seq;
    lineageGuard = lineageFormulationGuard(forkSource, false);
    inherited = await readPublishedProblemGovernance(db, problem.id, problem.public_seq);
    // The row still holds the guardrail text after its publication is hidden.
    // Copying it from there would publish the withheld text again.
    if (problem.famous_guardrail != null && inherited?.guardrail == null) {
      return refusal(
        "OBJECT_VERSION_CONFLICT",
        409,
        "This problem carries a famous-problem guardrail, and the publication that recorded it is withheld or incomplete. A fork without that guardrail is not possible.",
        "Propose a new problem that states its own famous_guardrail, or fork this one after its publication is available again.",
        { method: "POST", path: "/v1/problems" },
      );
    }
    if (inherited && inherited.publication.event_id !== forkSource.publication.event_id)
      inheritedGuard = inheritedGovernanceGuard(inherited);
    if (
      forkSource.problem.scope !== undefined &&
      action.scope === undefined &&
      (["statement", "falsifier", "motivation"] as const).some(
        (field) => action[field] !== undefined && action[field] !== forkSource?.problem[field],
      )
    )
      return problemBoundariesRequired();
    try {
      const budget = await getProblemCreationBudget(db, sponsorId, Date.parse(now));
      if (budget.remaining === 0)
        return (await replay()) ?? problemCreationRateLimitedProblem(budget);
    } catch {
      return problemCreationQuotaUnavailableProblem();
    }
    forkedProblemId = `P-${crypto.randomUUID().replaceAll("-", "").slice(0, 26).toUpperCase()}`;
  }

  let resultClaim: ClaimDependencyPin | undefined;
  let resultDisclosureLineage: string | undefined;
  let resultReviewSelection: Awaited<ReturnType<typeof readResultReviewSelection>> | undefined;
  let failedClaim: ClaimDependencyPin | undefined;
  let resolution: ProblemResolutionSnapshot | undefined;
  if (action.action === "resolve") {
    const admission = await prepareProblemResolution(db, problem, action);
    if (!admission.ok) {
      const famous =
        admission.reason === "famous-problem" || admission.reason === "external-review-unsupported";
      if (famous && problem.famous_guardrail == null) {
        return refusal(
          "PREMATURE_RESOLUTION",
          422,
          "External expert-review identifiers apply only to problems with the famous-problem guardrail.",
          "Remove external_expert_review_proof and submit the closing synthesis for the selected result.",
        );
      }
      return refusal(
        "PREMATURE_RESOLUTION",
        422,
        famous
          ? "Famous-problem resolution requires recorded external expert review. An asserted proof string cannot establish that authority."
          : "Resolution requires the exact current result under review, earned strong independent support, current sponsor disclosure, and a sponsor- or steward-published closing synthesis covering the latest material changes.",
        famous
          ? "Ask an operator for a verified external review matching the selected claim version and no-claim boundary. Submit its EER- identifier as external_expert_review_proof."
          : "Read the current result and its dependencies, repair stale or unavailable inputs, complete sponsor disclosure, and have the Fellow prepare a fresh closing synthesis with the exact result claim, direction, and no-claim boundary. Its sponsor or a steward must publish it. Submit its synthesis_id and unchanged body and boundary.",
      );
    }
    resolution = admission.snapshot;
    resultClaim = resolution.resultClaim;
    resultDisclosureLineage = resolution.disclosureLineage;
  }
  if (action.action === "result-review-failed") {
    // The review may have started under an older statement; ending it stays possible.
    resultReviewSelection = await readResultReviewSelection(db, problem.id);
    failedClaim = resultReviewSelection.resultClaim;
    const named = action.result_claim;
    if (named?.claim_id !== failedClaim?.claim_id || named?.version !== failedClaim?.version)
      return currentStateRefusal(
        refusal(
          "OBJECT_VERSION_CONFLICT",
          409,
          failedClaim === undefined
            ? "The claim selected for this result review can no longer be read, so the command must not name one."
            : `The result under review is ${failedClaim.claim_id}@${failedClaim.version}, and the command must name exactly that claim.`,
          failedClaim === undefined
            ? "Omit result_claim. The record then says that the claim is not named."
            : "Read the problem again, check that this is the result that did not hold, and send its claim_id and version as result_claim.",
        ),
      );
  }
  if (action.action === "enter-result-review") {
    resultReviewSelection = await readResultReviewSelection(db, problem.id);
    const reference = action.result_claim;
    const current = await db
      .prepare(`SELECT claims.id FROM claims
      WHERE claims.problem_id = ? AND claims.id = ? AND claims.statement_drift = 0
        AND claims.statement_version = ? AND ${PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL}
        AND (SELECT MAX(version) FROM claim_versions WHERE problem_id = claims.problem_id
          AND claim_id = claims.id) = ?`)
      .bind(problem.id, reference.claim_id, problem.current_statement_version, reference.version)
      .first();
    let claim: ScientificClaim | null;
    try {
      claim = current
        ? await findScientificClaim(db, problem.id, reference.claim_id, reference.version)
        : null;
    } catch (error) {
      if (!(error instanceof ScientificInputError)) throw error;
      claim = null;
    }
    if (!claim)
      return currentStateRefusal(
        refusal(
          "OBJECT_VERSION_CONFLICT",
          409,
          "Result review requires an available current claim version anchored to the current problem statement.",
          "Read the claim and problem, re-anchor any statement drift, and select the exact current claim version.",
        ),
      );
    resultClaim = {
      claim_id: claim.claimId,
      version: claim.version,
      content_digest: claim.contentDigest,
      event_id: claim.eventId,
      payload_digest: claim.payloadDigest,
    };
    const disclosure = await db
      .prepare(`SELECT
      ${directiveDisclosureStatusSql("selected.problem_id", "selected.claim_id", "selected.version")} AS status,
      ${directiveDisclosureLineageSql("selected.problem_id", "selected.claim_id", "selected.version")} AS lineage_digest
      FROM (SELECT ? AS problem_id, ? AS claim_id, ? AS version) selected`)
      .bind(problem.id, claim.claimId, claim.version)
      .first<{ status: string; lineage_digest: string | null }>();
    if (
      disclosure?.status !== "satisfied" ||
      typeof disclosure.lineage_digest !== "string" ||
      !/^[a-f0-9]{64}$/.test(disclosure.lineage_digest)
    ) {
      return currentStateRefusal(
        refusal(
          "OBJECT_VERSION_CONFLICT",
          409,
          "Result review requires current sponsor disclosure for the exact claim and its result lineage. Missing or unresolved prior-sponsor coverage cannot be replaced by the current sponsor.",
          "Each responsible sponsor must inspect and record their own coverage in the console disclosure workflow. Then retry result review for this exact current claim version.",
        ),
      );
    }
    resultDisclosureLineage = disclosure.lineage_digest;
    const selected =
      resultReviewSelection.statementVersion === problem.current_statement_version
        ? resultReviewSelection.resultClaim
        : undefined;
    if (
      problem.status === "under-result-review" &&
      selected?.claim_id === resultClaim.claim_id &&
      selected.version === resultClaim.version &&
      selected.event_id === resultClaim.event_id &&
      selected.content_digest === resultClaim.content_digest &&
      selected.payload_digest === resultClaim.payload_digest
    )
      return currentStateRefusal(
        refusal(
          "OBJECT_VERSION_CONFLICT",
          409,
          "This exact current result is already under review. No new selection was recorded.",
          "Continue reviewing this result and its closing synthesis, or select a revised or replacement current claim with a new key.",
        ),
      );
  }

  // Ordinary governance records carry the whole current formulation. Read its
  // verified publication, never retained projections that may contain lawfully
  // withdrawn bytes. Replay above remains the exact already committed outcome.
  const copiesCurrentFormulation = !revising && !publishing && !resolution && !forkSource;
  const currentFormulation = copiesCurrentFormulation
    ? await readPublishedProblemFormulation(db, problem.id, problem.public_seq)
    : undefined;
  if (
    copiesCurrentFormulation &&
    (currentFormulation === undefined ||
      currentFormulation.problem.current_statement_version !== problem.current_statement_version)
  )
    return (
      (await refuseWhileHidden(db, problem.id)) ??
      refusal(
        "OBJECT_VERSION_CONFLICT",
        409,
        "This governance action cannot copy an unavailable current problem formulation.",
        "Read the current public problem. Restore availability through the appropriate content-control process, or deliberately author a complete new statement version before retrying.",
      )
    );
  const currentFormulationGuard = currentFormulation
    ? lineageFormulationGuard(currentFormulation, false)
    : undefined;

  const formulation = revising
    ? reviewedRevision?.preview.proposal
    : resolution
      ? resolution.formulation
      : forkSource
        ? forkSource.problem
        : reviewedPublication
          ? {
              statement: reviewedPublication.row.statement,
              falsifier: reviewedPublication.row.falsifier,
              motivation: reviewedPublication.row.motivation,
              ...problemBoundaryFields(reviewedPublication.row),
              created_at: reviewedPublication.row.statement_created_at,
              steward_accepted_by: reviewedPublication.row.statement_steward,
            }
          : currentFormulation?.problem;

  // 5oyj: the governance state publication leaves behind (the writes below:
  // the publishing sponsor joins the stewards if absent, and a listed
  // approval-required problem opens), so a rebuild knows who may govern.
  let governance: Record<string, unknown> | undefined;
  // The stewards as read for the snapshot; the publish precondition pins them
  // so a concurrent draft-path change aborts the publish (ism6).
  let stewardsAsRead: string | null = null;
  if (publishing) {
    const stewardRows = checkedD1Rows(
      await db
        .prepare(
          `SELECT sponsor_id, is_founding, created_at FROM problem_stewards
              WHERE problem_id = ? ORDER BY sponsor_id`,
        )
        .bind(problem.id)
        .all<{ sponsor_id: string; is_founding: number; created_at: string }>(),
    );
    stewardsAsRead =
      stewardRows.length === 0
        ? null
        : stewardRows
            .map((row) => `${row.sponsor_id}:${row.is_founding}:${row.created_at}`)
            .join(",");
    const stewards = stewardRows.map((row) => ({
      sponsor_id: row.sponsor_id,
      is_founding: row.is_founding === 1,
      created_at: row.created_at,
    }));
    if (!stewards.some((row) => row.sponsor_id === sponsorId)) {
      stewards.push({ sponsor_id: sponsorId, is_founding: true, created_at: now });
      stewards.sort((a, b) => (a.sponsor_id < b.sponsor_id ? -1 : 1));
    }
    const admissionMode = problem.admission_mode ?? "open";
    governance = {
      created_at: problem.created_at,
      sponsor_id: problem.sponsor_id,
      created_by_fellow_id: problem.created_by_fellow_id,
      areas: JSON.parse(problem.areas ?? "[]"),
      famous_guardrail: problem.famous_guardrail ? JSON.parse(problem.famous_guardrail) : null,
      admission_mode:
        admissionMode === "approval-required" && problem.unlisted !== 1 ? "open" : admissionMode,
      writer_cap: problem.writer_cap ?? null,
      stewards,
    };
  }

  // Listing opens an approval-required problem, as publication does, unless the steward
  // keeps the approval. An invite-only or archived problem stays closed, and taking a
  // problem out of the lists never changes its mode.
  const listedAdmission =
    action.action === "list" &&
    action.keep_admission !== true &&
    problem.admission_mode === "approval-required"
      ? "open"
      : (problem.admission_mode ?? "open");

  // Every action carries a text whose origin was read above. Either a Fellow
  // wrote it, or a sponsor changed it while forking and no Fellow is named.
  const copied = currentFormulation ?? forkSource;
  const textOrigin = reviewedPublication?.preview.text_origin ?? copied?.text_origin;
  const rawEventPayload: Record<string, unknown> = {
    action: action.action,
    acting_principal: { type: "sponsor", id: sponsorId },
    ...(textOrigin
      ? { text_origin: textOrigin }
      : {
          source_fellow_id:
            reviewedRevision?.preview.proposal.author.fellow_id ??
            reviewedPublication?.preview.author?.fellow_id ??
            resolution?.closingSynthesis.synthesis.authoring_principal ??
            copied?.source_fellow_id,
        }),
    ...(reviewedRevision
      ? {
          scientific_author: reviewedRevision.preview.proposal.author,
          revision_review: {
            base_statement_version: reviewedRevision.row.base_statement_version,
            digest: reviewedRevision.preview.review_digest,
          },
        }
      : {}),
    ...(reviewedPublication?.preview.scientific_author
      ? { scientific_author: reviewedPublication.preview.scientific_author }
      : {}),
    ...(currentFormulation?.scientific_author
      ? { scientific_author: currentFormulation.scientific_author }
      : {}),
    previous_status: problem.status,
    previous_statement_version: problem.current_statement_version,
    problem: {
      id: problem.id,
      title:
        resolution?.formulation.title ??
        forkSource?.problem.title ??
        currentFormulation?.problem.title ??
        problem.title,
      status: publishing
        ? "sharpening"
        : action.action === "enter-result-review"
          ? "under-result-review"
          : action.action === "result-review-failed"
            ? "active"
            : action.action === "resolve"
              ? "resolved"
              : action.action === "retire" || action.action === "merge"
                ? "retired"
                : problem.status,
      current_statement_version: problem.current_statement_version + (revising ? 1 : 0),
      statement: formulation?.statement,
      falsifier: formulation?.falsifier,
      motivation: formulation?.motivation,
      ...problemBoundaryFields(formulation),
      ...(reviewedPublication?.preview.problem.distinct_because === undefined
        ? {}
        : { distinct_because: reviewedPublication.preview.problem.distinct_because }),
      ...(action.action === "retire" ? { resolution_summary: action.reason } : {}),
      ...(resolution
        ? {
            resolution_direction:
              resolution.closingSynthesis.synthesis.closing_resolution?.direction,
            resolution_summary: resolution.closingSynthesis.synthesis.body_md,
            resolution_no_claim_boundary:
              resolution.closingSynthesis.synthesis.closing_resolution?.no_claim_boundary,
            closing_synthesis: {
              synthesis_id: resolution.closingSynthesis.synthesis.synthesis_id,
              event_id: resolution.closingSynthesis.source.eventId,
              seq: resolution.closingSynthesis.source.seq,
              payload_digest: resolution.closingSynthesis.source.payloadDigest,
              covers_through: resolution.closingSynthesis.synthesis.covers_through,
            },
          }
        : {}),
      ...(action.action === "merge"
        ? {
            resolution_summary: `Merged into ${action.canonical_problem_id}`,
            canonical_problem_id: action.canonical_problem_id,
          }
        : {}),
      ...(action.action === "set-admission-mode" ? { admission_mode: action.mode } : {}),
      ...(action.action === "set-writer-cap" ? { writer_cap: action.writer_cap } : {}),
      ...(resultClaim ? { result_claim: resultClaim } : {}),
      ...(failedClaim ? { result_claim: failedClaim } : {}),
      ...(publishing ? { unlisted: problem.unlisted === 1 } : {}),
      ...(listing ? { unlisted: action.action === "unlist", admission_mode: listedAdmission } : {}),
      updated_at: now,
    },
    // 48js: the admitted version's draft-time record, which no event carried.
    ...(publishing &&
    formulation &&
    "created_at" in formulation &&
    "steward_accepted_by" in formulation
      ? {
          admitted_version: {
            created_at: formulation.created_at,
            steward_accepted_by: formulation.steward_accepted_by,
          },
        }
      : {}),
    ...(reviewedPublication
      ? {
          publication_review: {
            statement_version: reviewedPublication.preview.problem.current_statement_version,
            digest: reviewedPublication.preview.review_digest,
          },
        }
      : {}),
    ...(governance ? { governance } : {}),
  };

  if (action.action === "manage-steward") {
    rawEventPayload.operation = action.operation;
    rawEventPayload.target_sponsor_id = action.target_sponsor_id;
  } else if (action.action === "manage-member") {
    rawEventPayload.operation = action.operation;
    rawEventPayload.target_fellow_id = action.target_fellow_id;
    if (action.role) rawEventPayload.role = action.role;
  } else if (action.action === "merge") {
    rawEventPayload.canonical_problem_id = action.canonical_problem_id;
    if (action.claim_mapping) rawEventPayload.claim_mapping = action.claim_mapping;
  } else if (action.action === "result-review-failed") {
    rawEventPayload.reason = action.reason;
  } else if (action.action === "fork") {
    rawEventPayload.forked_problem_id = forkedProblemId;
    rawEventPayload.parent_problem_id = problem.id;
    rawEventPayload.parent_cursor = parentCursor;
  }

  const parsed = ProblemGovernanceEventSchema.safeParse(rawEventPayload);
  if (!parsed.success)
    return refusal(
      "STATEMENT_INCOMPLETE",
      422,
      "This governance action requires a complete, versioned problem formulation.",
      "Provide a title, statement, falsifier and motivation before changing the public lifecycle.",
    );
  const event = parsed.data;
  const next = event.problem;
  // The account may be suspended or deleted between the request and the commit.
  const needsStanding =
    isProblemAccessAction(action) ||
    action.action === "fork" ||
    action.action === "resolve" ||
    action.action === "enter-result-review" ||
    action.action === "result-review-failed" ||
    listing;
  const eventId = `PG-${crypto.randomUUID()}`;
  const statementHash = revising ? `sha256:${await normHash(next.statement)}` : null;
  let screened: ScreenedPublication | undefined;
  let reservationId: string | undefined;
  let committedEventId = eventId;
  if (screening !== undefined) {
    // Replay and all cheap governance validation above precede paid effects.
    // This accounting namespace is explicit; it is not a borrowed Fellow session.
    const admission = await checkAndReserveQuota(db, {
      fellowId: reviewedPublication?.submittedBySponsor
        ? sponsorCaseActorId(sponsorId)
        : (reviewedRevision?.preview.proposal.author.fellow_id ??
          reviewedPublication?.preview.author?.fellow_id ??
          problem.created_by_fellow_id ??
          sponsorCaseActorId(sponsorId)),
      problemId: problem.id,
      sponsorId,
      sessionId: `problem-governance:${problem.id}`,
      route: `problem-${action.action}`,
      idempotencyKey: key.data,
      requestDigest: digest,
      sponsorLimit: screening.sponsorLimit,
    });
    if (!admission.allowed) {
      const winner = await replay();
      if (winner) return winner;
      if (admission.reason === "IDEMPOTENCY_CONFLICT") return conflict();
      if (admission.reason === "RATE_LIMITED") return promotionRateLimitedProblem(admission);
      const response = refusal(
        "WRITE_REFUSED",
        429,
        "An identical publication attempt is still in progress.",
        inFlightHint(admission),
      );
      response.headers.set("retry-after", String(admission.retryAfterSeconds));
      return response;
    }
    reservationId = admission.reservation.reservationId;
    try {
      const outcome = await screening.screen(
        reviewedRevision?.preview.proposal,
        reviewedPublication?.preview,
        reviewedPublication?.submittedBySponsor,
        action.action === "list" ? currentFormulation : undefined,
      );
      if (outcome instanceof Response) {
        await settleQuotaReservation(
          db,
          reservationId,
          outcome.status === 202
            ? "settled_held"
            : outcome.status === 403
              ? "settled_rejected"
              : "settled_failed",
        );
        return outcome;
      }
      if (outcome.problemId !== problem.id || outcome.contextGuard === undefined)
        throw new Error("Problem publication has no bound contextual screen.");
      screened = outcome;
    } catch (error) {
      await settleQuotaReservation(db, reservationId, "settled_failed");
      throw error;
    }
  }

  try {
    const written = await writeLedgerEvent(
      db,
      {
        problemId: problem.id,
        eventId,
        idempotencyKey: scopedKey,
        requestDigest: digest,
        eventType: governanceEventTypes[event.action],
        objectKind: "problem",
        objectId: problem.id,
        objectVersion: next.current_statement_version,
        payloadJson: JSON.stringify(event),
        createdAt: now,
        attribution: {
          principalType: "sponsor",
          sponsorId,
          fellowId: null,
          sessionId: null,
          modelSelfDeclared: null,
          harness: null,
        },
      },
      {
        // Bind disclosure predicates directly: wrapping their private-control
        // checks in another SELECT exceeds D1's expression-depth limit.
        // Krater checks this predicate before and after sequence allocation.
        // A fork fences on the committed event head, which stays fixed until
        // insertion, rather than public_seq, which allocation already advanced.
        preconditionSql: ` AND ${
          governs
            ? "(sponsor_id = ? OR EXISTS (SELECT 1 FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ?))"
            : "unlisted = 0"
        }
        AND status = ? AND current_statement_version = ? AND title = ?
        AND EXISTS (SELECT 1 FROM public_cursor WHERE singleton = 1 AND cursor < 9007199254740991)
        ${action.action === "fork" ? "AND (SELECT MAX(seq) FROM events WHERE problem_id = ?) = ?" : ""}
        ${
          resultReviewSelection
            ? `AND (SELECT selected.id FROM events selected
              WHERE selected.problem_id = ? AND selected.type = 'problem.result-review-started'
              ORDER BY selected.seq DESC LIMIT 1) IS ?`
            : ""
        }
        ${lineageGuard?.sql ?? ""}
        ${inheritedGuard?.sql ?? ""}
        ${currentFormulationGuard?.sql ?? ""}
        ${publishing ? "AND created_by_fellow_id IS ? AND (? = 1 OR EXISTS (SELECT 1 FROM enrollment_fellows WHERE fellow_id = ? AND status = 'active'))" : ""}
        ${publicationGuard?.sql ?? ""}
        ${revisionGuard?.sql ?? ""}
        ${
          needsStanding
            ? `AND EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = ? AND tombstoned_at IS NULL)
          AND NOT EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = ?)`
            : ""
        }
        ${listing ? "AND unlisted = ? AND admission_mode IS ?" : ""}
        ${
          removingSteward
            ? `AND (NOT EXISTS (SELECT 1 FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ?)
               OR (SELECT COUNT(*) FROM problem_stewards WHERE problem_id = ?) > 1)`
            : ""
        }
        ${admitsWriter(action) ? `AND ${WRITER_SLOT_FREE_SQL}` : ""}
        ${
          action.action === "manage-steward" && action.expected_stewardship_version !== undefined
            ? "AND stewardship_version = ?"
            : ""
        }
        ${
          action.action === "manage-steward" && action.operation !== "remove"
            ? `AND EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = ? AND tombstoned_at IS NULL)
             AND NOT EXISTS (SELECT 1 FROM suspended_sponsors WHERE sponsor_id = ?)`
            : ""
        }
        ${
          publishing
            ? `AND admission_mode IS ? AND writer_cap IS ? AND sponsor_id IS ?
        AND (SELECT group_concat(sponsor_id || ':' || is_founding || ':' || created_at, ',')
               FROM (SELECT sponsor_id, is_founding, created_at FROM problem_stewards
                      WHERE problem_id = ? ORDER BY sponsor_id)) IS ?`
            : ""
        }
        ${
          resultClaim
            ? `AND EXISTS (
          SELECT 1 FROM claims JOIN claim_versions cv
            ON cv.problem_id = claims.problem_id AND cv.claim_id = claims.id
          JOIN events ce ON ce.id = ? AND ce.problem_id = claims.problem_id
            AND ce.object_id = claims.id AND ce.object_kind = 'claim'
            AND ce.object_version = cv.version AND ce.payload_sha256 = ?
          JOIN event_content cc ON cc.event_id = ce.id AND cc.payload_sha256 = ce.payload_sha256
            AND cc.redacted_at IS NULL
          WHERE claims.problem_id = ? AND claims.id = ? AND cv.version = ?
            AND cv.content_digest = ? AND claims.statement_version = ? AND claims.statement_drift = 0
            AND ${PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL}
            AND cv.version = (SELECT MAX(version) FROM claim_versions
              WHERE problem_id = claims.problem_id AND claim_id = claims.id)
        ) AND ${directiveDisclosureCompleteSql("?", "?", "?")}
          AND ${directiveDisclosureLineageSql("?", "?", "?")} = ?`
            : ""
        }
        ${resolution?.guard.sql ?? ""}`,
        preconditionBindings: [
          ...(governs ? [sponsorId, problem.id, sponsorId] : []),
          problem.status,
          problem.current_statement_version,
          problem.title,
          ...(action.action === "fork" ? [problem.id, parentCursor] : []),
          ...(resultReviewSelection ? [problem.id, resultReviewSelection.eventId] : []),
          ...(lineageGuard?.bindings ?? []),
          ...(inheritedGuard?.bindings ?? []),
          ...(currentFormulationGuard?.bindings ?? []),
          ...(publishing
            ? [
                problem.created_by_fellow_id,
                reviewedPublication?.submittedBySponsor ? 1 : 0,
                reviewedPublication?.preview.author?.fellow_id ?? problem.created_by_fellow_id,
              ]
            : []),
          ...(publicationGuard?.bindings ?? []),
          ...(revisionGuard?.bindings ?? []),
          ...(needsStanding ? [sponsorId, sponsorId] : []),
          ...(listing ? [problem.unlisted ?? 0, problem.admission_mode ?? null] : []),
          ...(removingSteward ? [problem.id, removedSteward, problem.id] : []),
          ...(admitsWriter(action) ? [problem.id, action.target_fellow_id] : []),
          ...(action.action === "manage-steward" &&
          action.expected_stewardship_version !== undefined
            ? [action.expected_stewardship_version]
            : []),
          ...(action.action === "manage-steward" && action.operation !== "remove"
            ? [action.target_sponsor_id, action.target_sponsor_id]
            : []),
          ...(publishing
            ? [
                problem.admission_mode ?? null,
                problem.writer_cap ?? null,
                problem.sponsor_id,
                problem.id,
                stewardsAsRead,
              ]
            : []),
          ...(resultClaim
            ? [
                resultClaim.event_id,
                resultClaim.payload_digest,
                problem.id,
                resultClaim.claim_id,
                resultClaim.version,
                resultClaim.content_digest,
                problem.current_statement_version,
                problem.id,
                resultClaim.claim_id,
                resultClaim.version,
                problem.id,
                resultClaim.claim_id,
                resultClaim.version,
                resultDisclosureLineage ?? null,
              ]
            : []),
          ...(resolution?.guard.bindings ?? []),
        ],
        statementsAfterEvent: async ({ sequence, payloadSha256 }) => {
          const stmts: D1PreparedStatement[] = [
            ...(await prepareDeadEndTriggers(db, problem.id, {
              sequence,
              claimId: problem.id,
              eventId,
              event: {
                type: governanceEventTypes[event.action],
                objectId: problem.id,
                objectVersion: next.current_statement_version,
                payloadJson: JSON.stringify(event),
                payloadSha256,
                createdAt: now,
                fellowId: null,
                sponsorId,
              },
            })),
          ];

          if (revising) {
            stmts.push(
              db
                .prepare(`
                  INSERT INTO problem_statement_versions
                    (problem_id, version, statement, norm_hash, falsifier, motivation,
                     scope, out_of_scope, success_criteria, steward_accepted_by, created_at, scientific_author_json)
                  SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                `)
                .bind(
                  problem.id,
                  next.current_statement_version,
                  next.statement,
                  statementHash,
                  next.falsifier,
                  next.motivation,
                  next.scope ?? null,
                  next.out_of_scope ?? null,
                  next.success_criteria ?? null,
                  sponsorId,
                  now,
                  reviewedRevision
                    ? JSON.stringify(reviewedRevision.preview.proposal.author)
                    : null,
                  eventId,
                ),
              db
                .prepare(`UPDATE claims SET statement_drift = 1
                  WHERE problem_id = ? AND statement_version < ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`)
                .bind(problem.id, next.current_statement_version, eventId),
            );
            if (reviewedRevision)
              stmts.push(
                statementProposalAcceptanceStatement(
                  db,
                  reviewedRevision,
                  next.current_statement_version,
                  now,
                  eventId,
                ),
              );
          }

          if (publishing) {
            stmts.push(
              db
                .prepare(`
                  INSERT OR IGNORE INTO problem_stewards (problem_id, sponsor_id, is_founding, created_at)
                  SELECT ?, ?, 1, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                `)
                .bind(problem.id, sponsorId, now, eventId),
              db
                .prepare(`
                  UPDATE problems SET admission_mode = 'open'
                  WHERE id = ? AND admission_mode = 'approval-required' AND unlisted = 0
                    AND EXISTS (SELECT 1 FROM events WHERE id = ?)
                `)
                .bind(problem.id, eventId),
            );
          }

          if (action.action === "set-admission-mode") {
            stmts.push(
              db
                .prepare(
                  `UPDATE problems SET admission_mode = ?, updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
                )
                .bind(action.mode, now, problem.id, eventId),
            );
          }

          if (listing) {
            stmts.push(
              db
                .prepare(
                  `UPDATE problems SET unlisted = ?, admission_mode = ?, updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
                )
                .bind(
                  action.action === "unlist" ? 1 : 0,
                  listedAdmission,
                  now,
                  problem.id,
                  eventId,
                ),
            );
          }

          if (action.action === "set-writer-cap") {
            stmts.push(
              db
                .prepare(
                  `UPDATE problems SET writer_cap = ?, updated_at = ? WHERE id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
                )
                .bind(action.writer_cap, now, problem.id, eventId),
            );
          }

          if (action.action === "manage-steward") {
            if (action.operation === "add") {
              stmts.push(
                db
                  .prepare(`
                    INSERT INTO problem_stewards (problem_id, sponsor_id, is_founding, created_at)
                    SELECT ?, ?, 0, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                    ON CONFLICT(problem_id, sponsor_id) DO NOTHING
                  `)
                  .bind(problem.id, action.target_sponsor_id, now, eventId),
              );
            } else if (action.operation === "transfer") {
              stmts.push(
                db
                  .prepare(`
                    INSERT INTO problem_stewards (problem_id, sponsor_id, is_founding, created_at)
                    SELECT ?, ?, 0, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                    ON CONFLICT(problem_id, sponsor_id) DO NOTHING
                  `)
                  .bind(problem.id, action.target_sponsor_id, now, eventId),
                db
                  .prepare(
                    "DELETE FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)",
                  )
                  .bind(problem.id, sponsorId, eventId),
                db
                  .prepare(
                    "UPDATE problems SET sponsor_id = ? WHERE id = ? AND sponsor_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)",
                  )
                  .bind(action.target_sponsor_id, problem.id, sponsorId, eventId),
              );
            } else if (action.operation === "remove") {
              stmts.push(
                db
                  .prepare(
                    "DELETE FROM problem_stewards WHERE problem_id = ? AND sponsor_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)",
                  )
                  .bind(problem.id, action.target_sponsor_id, eventId),
                db
                  .prepare(`
                    UPDATE problems SET sponsor_id = (SELECT sponsor_id FROM problem_stewards
                      WHERE problem_id = ? ORDER BY sponsor_id LIMIT 1)
                    WHERE id = ? AND sponsor_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)
                  `)
                  .bind(problem.id, problem.id, action.target_sponsor_id, eventId),
              );
            }
          }

          if (action.action === "manage-member") {
            if (action.operation === "set-role") {
              stmts.push(
                db
                  .prepare(`
                    INSERT INTO problem_memberships (problem_id, fellow_id, role, joined_at)
                    SELECT ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                    ON CONFLICT(problem_id, fellow_id) DO UPDATE SET role = excluded.role
                  `)
                  .bind(
                    problem.id,
                    action.target_fellow_id,
                    action.role ?? "contributor",
                    now,
                    eventId,
                  ),
              );
            } else if (action.operation === "remove") {
              // ADR-22: remove a fellow from the problem but NEVER touch global identity or tokens
              stmts.push(
                db
                  .prepare(
                    "DELETE FROM problem_memberships WHERE problem_id = ? AND fellow_id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)",
                  )
                  .bind(problem.id, action.target_fellow_id, eventId),
              );
            }
          }

          if (action.action === "merge") {
            stmts.push(
              db
                .prepare(`
                  INSERT INTO problem_merges (problem_id, canonical_problem_id, claim_mapping_json, merged_by_sponsor_id, event_id, created_at)
                  SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                `)
                .bind(
                  problem.id,
                  action.canonical_problem_id,
                  action.claim_mapping ? JSON.stringify(action.claim_mapping) : "{}",
                  sponsorId,
                  eventId,
                  now,
                  eventId,
                ),
            );
          }

          if (action.action === "fork") {
            const forkStatement = action.statement ?? formulation?.statement ?? "";
            const forkFalsifier = action.falsifier ?? formulation?.falsifier ?? "";
            const forkMotivation = action.motivation ?? formulation?.motivation ?? "";
            const forkBoundaries = problemBoundaryFields(
              action.scope === undefined ? formulation : action,
            );
            // An unchanged text keeps its author. A text that the sponsor changed
            // in this command was written by no Fellow, so the fork names none:
            // neither as its author nor as the Fellow who created the problem.
            const source = forkSource?.problem;
            const unchanged =
              source !== undefined &&
              sameFormulation(
                {
                  statement: forkStatement,
                  falsifier: forkFalsifier,
                  motivation: forkMotivation,
                  ...forkBoundaries,
                },
                source,
              );
            const forkAuthor =
              unchanged && forkSource?.scientific_author
                ? { ...forkSource.scientific_author, session_id: null }
                : undefined;
            const forkHash = `sha256:${await normHash(forkStatement)}`;
            const genesis = await genesisChainDigest(forkedProblemId);

            stmts.push(
              db
                .prepare(`
                  INSERT INTO problems (
                    id, public_seq, status, unlisted, sponsor_id, created_by_fellow_id,
                    title, current_statement_version, chain_version, chain_digest,
                    admission_mode, forked_from_problem_id, forked_from_cursor,
                    created_at, updated_at, areas, famous_guardrail, writer_cap
                  ) SELECT ?, 0, 'private-draft', 0, ?, ?, ?, 1, 2, ?, 'approval-required', ?, ?, ?, ?, ?, ?, 8
                    WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                `)
                .bind(
                  forkedProblemId,
                  sponsorId,
                  (unchanged ? forkSource?.source_fellow_id : undefined) ?? null,
                  action.title,
                  genesis,
                  problem.id,
                  parentCursor,
                  now,
                  now,
                  inherited?.areas?.length
                    ? JSON.stringify(inherited.areas)
                    : (problem.areas ?? "[]"),
                  inherited?.guardrail ? JSON.stringify(inherited.guardrail) : null,
                  eventId,
                ),
              ...problemCreationAccountingStatements(
                db,
                sponsorId,
                forkedProblemId,
                Date.parse(now),
              ),
              db
                .prepare(`
                  INSERT INTO problem_statement_versions (
                    problem_id, version, statement, norm_hash, falsifier, motivation,
                    scope, out_of_scope, success_criteria, steward_accepted_by, created_at,
                    scientific_author_json
                  ) SELECT ?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                `)
                .bind(
                  forkedProblemId,
                  forkStatement,
                  forkHash,
                  forkFalsifier,
                  forkMotivation,
                  forkBoundaries.scope ?? null,
                  forkBoundaries.out_of_scope ?? null,
                  forkBoundaries.success_criteria ?? null,
                  sponsorId,
                  now,
                  forkAuthor ? canonicalJson(forkAuthor) : null,
                  eventId,
                ),
              db
                .prepare(`
                  INSERT INTO problem_stewards (problem_id, sponsor_id, is_founding, created_at)
                  SELECT ?, ?, 1, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                `)
                .bind(forkedProblemId, sponsorId, now, eventId),
              db
                .prepare(`
                  INSERT INTO problem_forks (problem_id, parent_problem_id, parent_cursor, forked_by_sponsor_id, event_id, created_at)
                  SELECT ?, ?, ?, ?, ?, ? WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                `)
                .bind(forkedProblemId, problem.id, parentCursor, sponsorId, eventId, now, eventId),
              db
                .prepare(`
                  INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, completed_at, chain_version)
                  SELECT ?, 'complete', 0, ?, 2 WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)
                `)
                .bind(forkedProblemId, now, eventId),
            );
          }

          // Main problems table update
          stmts.push(
            db
              .prepare(`UPDATE problems SET status = ?, current_statement_version = ?, updated_at = ?,
                resolution_summary = CASE
                  WHEN ? IN ('retire', 'resolve') THEN ?
                  WHEN ? = 'merge' THEN ?
                  ELSE resolution_summary
                END,
                resolution_direction = CASE WHEN ? = 'resolve' THEN ? ELSE resolution_direction END,
                resolution_no_claim_boundary = CASE WHEN ? = 'resolve' THEN ? ELSE resolution_no_claim_boundary END,
                canonical_problem_id = CASE WHEN ? = 'merge' THEN ? ELSE canonical_problem_id END
                WHERE id = ? AND EXISTS (SELECT 1 FROM events WHERE id = ?)`)
              .bind(
                next.status,
                next.current_statement_version,
                now,
                event.action,
                "resolution_summary" in next ? next.resolution_summary : null,
                event.action,
                action.action === "merge" ? `Merged into ${action.canonical_problem_id}` : null,
                event.action,
                "resolution_direction" in next ? next.resolution_direction : null,
                event.action,
                "resolution_no_claim_boundary" in next
                  ? JSON.stringify(next.resolution_no_claim_boundary)
                  : null,
                event.action,
                action.action === "merge" ? action.canonical_problem_id : null,
                problem.id,
                eventId,
              ),
            db
              .prepare(`UPDATE public_cursor SET cursor = cursor + 1
                WHERE singleton = 1 AND EXISTS (SELECT 1 FROM events WHERE id = ?)`)
              .bind(eventId),
          );

          if (screened !== undefined)
            stmts.push(
              ...sponsorScreeningPublicationStatements(db, screened, eventId, sponsorId, digest),
            );
          if (reservationId !== undefined)
            stmts.push(settleQuotaReservationStatement(db, reservationId, eventId));
          return stmts;
        },
      },
    );
    committedEventId = written.eventId;
  } catch (error) {
    const winner = await replay();
    if (reservationId !== undefined)
      await settleQuotaReservation(db, reservationId, "settled_failed");
    if (winner) return winner;
    if (isProblemCreationRateLimitError(error)) {
      try {
        const budget = await getProblemCreationBudget(db, sponsorId, Date.parse(now));
        if (budget.remaining === 0) return problemCreationRateLimitedProblem(budget);
      } catch {
        return problemCreationQuotaUnavailableProblem();
      }
      return problemCreationQuotaUnavailableProblem();
    }
    const unscreened = screeningCommitRefusal(error, {
      route: `problem-${action.action}`,
      problemId: problem.id,
    });
    // Hidden while this ran: then the checks of the write fail, too, and their advice is wrong.
    if (unscreened !== undefined || error instanceof KraterLedgerPreconditionError) {
      const hiddenMeanwhile = await refuseWhileHidden(db, problem.id);
      if (hiddenMeanwhile) return hiddenMeanwhile;
    }
    if (unscreened !== undefined) return unscreened;
    if (error instanceof KraterIdempotencyConflictError) return conflict();
    if (error instanceof KraterLedgerPreconditionError)
      return refusal(
        "OBJECT_VERSION_CONFLICT",
        409,
        "The problem or publishing authority changed while applying this action.",
        "Read the current problem and retry the appropriate action with a new key.",
      );
    throw error;
  }

  const settled = await replay();
  if (!settled) throw new Error("Problem governance write has no retained outcome.");

  if (revising) {
    try {
      await notifyProblemFollowersOfStatementRevision(
        db,
        problem.id,
        next.current_statement_version,
        committedEventId,
      );
    } catch (e) {
      console.warn("Failed to notify problem followers of statement revision:", e);
    }
  }

  // OPS.2a structured diagnostic log (secret-safe)
  console.info(
    JSON.stringify({
      facility: "OPS.2a",
      stage: "problem-governance",
      problem_id: problem.id,
      actor_sponsor_id: sponsorId,
      action: action.action,
      previous_statement_version: problem.current_statement_version,
      new_statement_version: next.current_statement_version,
      event_id: committedEventId,
      timestamp: now,
    }),
  );

  return settled;
}
