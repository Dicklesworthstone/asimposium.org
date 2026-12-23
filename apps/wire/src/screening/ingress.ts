import {
  type ScreeningPublicationProvenance,
  ScreeningPublicationProvenanceSchema,
} from "@asimposium/contracts";
import type { Env } from "../env";
import { screeningPostureGuardStatement } from "../moderation/posture";
import {
  screeningCaseReleasedSql,
  sponsorScreeningCaseReleasedSql,
} from "../moderation/screening-release.ts";
import { AUTOMATED_REJECTION_DECIDED_BY, sponsorIdFromCaseActor } from "../moderation/store";
import {
  type PublicationContextGuard,
  screeningContextGuardStatement,
} from "./publication-context";
import {
  type PublicationScreeningObservation,
  promotionScreeningBinding,
  type WorkersAIPromotionInput,
} from "./workers-ai";

const SCREENING_DECISION_CHANGED_MARKER = "SCREENING_DECISION_CHANGED";

// A clean evaluation can race with a newly retained §9.1 human review.
// Apply the same rule as screenPublicCandidate inside both writers' batches.
const PENDING_BOUNDARY_REVIEW = `(c.state = 'pending' AND (c.boundary_review_json IS NOT NULL
  OR (c.outcome = 'quarantine' AND c.coarse_category = 'dual-use-boundary')))`;

export function isScreeningDecisionChangedError(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes(SCREENING_DECISION_CHANGED_MARKER) ||
      (error.cause instanceof Error && isScreeningDecisionChangedError(error.cause)))
  );
}

export interface ScreenedPublication {
  readonly problemId: string;
  readonly fellowId: string;
  readonly provenance: ScreeningPublicationProvenance;
  readonly contextGuard?: PublicationContextGuard;
  /** A pending hold of exactly these bytes that this publication makes moot.
   * It is superseded only in the batch that writes the event, never before:
   * a write that then fails leaves the hold pending (asimposiumorg-qi6t). */
  readonly supersedeInputDigest?: string;
}

/** Called before Krater. No body, raw model output or private pattern survives. */
export async function publicationProvenance(
  input: WorkersAIPromotionInput,
  observation: PublicationScreeningObservation,
): Promise<ScreenedPublication> {
  const binding = await promotionScreeningBinding(input);
  if (
    observation.evaluated_body_digest !== binding.bodyDigest ||
    observation.evaluated_context_digest !== binding.contextDigest ||
    observation.status_code !== "SCREENED"
  ) {
    throw new TypeError("Screening attestation does not match the publication candidate.");
  }
  const provenance = ScreeningPublicationProvenanceSchema.parse({
    ...(binding.contextReceipt === undefined
      ? { version: "ledger-publication-screening.v1", scope: "candidate-and-actor-only" }
      : {
          version: "ledger-publication-screening.v2",
          scope: "candidate-and-public-context",
          candidate_digest: binding.candidateDigest,
          context: binding.contextReceipt,
        }),
    principal: "platform:symposiarch",
    input_digest: binding.bodyDigest.slice(7),
    context_digest: binding.contextDigest.slice(7),
    model_version: observation.model_version,
    policy_version: observation.policy_version,
    configuration_digest: observation.configuration_digest.startsWith("sha256:")
      ? observation.configuration_digest.slice(7)
      : observation.configuration_digest,
    decided_at: new Date().toISOString(),
    latency_ms: observation.latency_ms,
    retry_count: observation.retry_count,
    outcome: observation.decision,
    provider_status: observation.provider_status,
    decision_path: observation.decision_path,
    public_action:
      observation.decision === "allow-with-warning"
        ? {
            category: observation.coarse_category,
            action: "published-with-warning",
            notice: observation.coarse_category === "off-topic" ? "off-scope" : "screening-warning",
          }
        : { category: observation.coarse_category, action: "published", notice: "none" },
  });
  return Object.freeze({
    problemId: input.problemId,
    fellowId: input.fellowId,
    provenance,
    ...(binding.contextGuard === undefined ? {} : { contextGuard: binding.contextGuard }),
  });
}

/**
 * A trained reviewer released a held candidate (Fable §9.1, §7.7). The
 * provenance binds the release to the exact bytes the original screen saw and
 * keeps that screen's model/policy identity; it never manufactures a model
 * pass that did not happen.
 */
export async function releasedPublicationProvenance(
  input: WorkersAIPromotionInput,
  released: {
    readonly caseId: string;
    readonly inputDigest: string;
    readonly contextDigest: string;
    readonly modelVersion: string;
    readonly policyVersion: string;
    readonly configurationDigest: string;
  },
): Promise<ScreenedPublication> {
  const binding = await promotionScreeningBinding(input);
  if (
    binding.bodyDigest.slice(7) !== released.inputDigest ||
    binding.contextDigest.slice(7) !== released.contextDigest
  ) {
    throw new TypeError("The released case does not bind this publication candidate.");
  }
  const provenance = ScreeningPublicationProvenanceSchema.parse({
    ...(binding.contextReceipt === undefined
      ? { version: "ledger-publication-screening.v1", scope: "candidate-and-actor-only" }
      : {
          version: "ledger-publication-screening.v2",
          scope: "candidate-and-public-context",
          candidate_digest: binding.candidateDigest,
          context: binding.contextReceipt,
        }),
    principal: "platform:symposiarch",
    input_digest: released.inputDigest,
    context_digest: released.contextDigest,
    model_version: released.modelVersion,
    policy_version: released.policyVersion,
    configuration_digest: released.configurationDigest,
    decided_at: new Date().toISOString(),
    latency_ms: 0,
    retry_count: 0,
    outcome: "pass",
    provider_status: "ok",
    decision_path: "operator-release",
    review_case_id: released.caseId,
    public_action: { category: "benign-context", action: "published", notice: "none" },
  });
  return Object.freeze({
    problemId: input.problemId,
    fellowId: input.fellowId,
    provenance,
    ...(binding.contextGuard === undefined ? {} : { contextGuard: binding.contextGuard }),
  });
}

/**
 * In the same D1 batch as the event and replay election. An event written
 * with a mismatched actor produces NULL and aborts the batch, rather than
 * silently omitting the evidence. When the event was not written at all (a
 * refused precondition or a lost head race), nothing was published and no row
 * is inserted, so the batch commits nothing and the writer reports the
 * refusal or retries (rg73) instead of failing on the NULL.
 */
export function screeningPublicationStatement(
  db: Env["DB"],
  screened: ScreenedPublication,
  eventId: string,
  sessionId: string,
  requestDigest: string,
) {
  return db
    .prepare(
      `INSERT INTO screening_publications (event_id, request_digest, provenance_json)
     SELECT (SELECT id FROM events WHERE id = ? AND problem_id = ?
       AND actor_fellow_id = ? AND actor_session_id = ?), ?, ?
      WHERE EXISTS (SELECT 1 FROM events WHERE id = ?)`,
    )
    .bind(
      eventId,
      screened.problemId,
      screened.fellowId,
      sessionId,
      requestDigest,
      JSON.stringify(screened.provenance),
      eventId,
    );
}

/** A person rejected some text of this author on this problem after this screen
 * ended. It may be this text in other surroundings, which SQL cannot compare, so
 * the author retries and the rule is read again (categoryLeftToReviewer). The
 * other members of a batch can be screened for a long time after this one. */
function rejectedSinceScreenSql(cases: string, author: string): string {
  return `EXISTS (
          SELECT 1 FROM ${cases} p
          LEFT JOIN ${cases.replace(/cases$/, "case_appeals")} q
            ON q.case_id = p.case_id AND q.state = 'upheld'
          WHERE p.${author} = ?2 AND p.problem_id = ?3 AND p.state = 'rejected'
            AND (p.decided_by <> ?8 OR q.case_id IS NOT NULL)
            AND COALESCE(q.decided_at, p.decided_at) >= ?9)`;
}

/** Any text was removed for good after this decision. It is rare, and SQL cannot
 * compare the words, so whoever publishes at that moment reads the rule again. */
const REMOVED_SINCE_DECISION_SQL = "EXISTS (SELECT 1 FROM content_removals WHERE created_at >= ?9)";

/**
 * A reviewer may reject a held candidate while a later model evaluation is
 * running. Its exact durable decision must still authorize publication inside
 * the event transaction. Sponsor-authored publications use this same check
 * without borrowing the subject Fellow's graduated posture.
 *
 * An operator-release receipt requires that exact released case; an ordinary
 * model pass cannot overrule a rejection or pending boundary review. Eventless losing attempts
 * are no-ops, so the check never prevents replay of a committed receipt.
 */
export function screeningDecisionGuardStatement(
  db: Env["DB"],
  screened: ScreenedPublication,
  eventId: string,
) {
  const sponsorActorId = sponsorIdFromCaseActor(screened.fellowId);
  if (sponsorActorId !== null) {
    return db
      .prepare(
        `SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM events WHERE id = ?1)
          OR (NOT ${REMOVED_SINCE_DECISION_SQL} AND CASE WHEN ?7 = 1 THEN EXISTS (
            SELECT 1 FROM sponsor_screening_cases c
            WHERE c.case_id = ?6 AND ${sponsorScreeningCaseReleasedSql("c")}
              AND c.sponsor_id = ?2 AND c.problem_id = ?3
              AND c.input_digest = ?4 AND c.context_digest = ?5)
          ELSE NOT EXISTS (
            SELECT 1 FROM sponsor_screening_cases c
            WHERE c.sponsor_id = ?2 AND c.problem_id = ?3
              AND c.input_digest = ?4 AND c.context_digest = ?5
              AND (${PENDING_BOUNDARY_REVIEW} OR (c.state = 'rejected' AND (
                c.decided_by <> ?8
                OR EXISTS (
                  SELECT 1 FROM sponsor_screening_case_appeals a
                  WHERE a.case_id = c.case_id AND a.state = 'upheld'
                )
              )))) AND NOT ${rejectedSinceScreenSql("sponsor_screening_cases", "sponsor_id")} END)
          THEN 1 ELSE json_extract('[]', '$[${SCREENING_DECISION_CHANGED_MARKER}]') END`,
      )
      .bind(
        eventId,
        sponsorActorId,
        screened.problemId,
        screened.provenance.input_digest,
        screened.provenance.context_digest,
        screened.provenance.review_case_id ?? null,
        screened.provenance.decision_path === "operator-release" ? 1 : 0,
        AUTOMATED_REJECTION_DECIDED_BY,
        screened.provenance.decided_at,
      );
  }
  return db
    .prepare(
      `SELECT CASE WHEN NOT EXISTS (SELECT 1 FROM events WHERE id = ?1)
        OR (NOT ${REMOVED_SINCE_DECISION_SQL} AND CASE WHEN ?7 = 1 THEN EXISTS (
          SELECT 1 FROM screening_cases c
          WHERE c.case_id = ?6 AND ${screeningCaseReleasedSql("c")}
            AND c.fellow_id = ?2 AND c.problem_id = ?3
            AND c.input_digest = ?4 AND c.context_digest = ?5)
        ELSE NOT EXISTS (
          SELECT 1 FROM screening_cases c
          WHERE c.fellow_id = ?2 AND c.problem_id = ?3
            AND c.input_digest = ?4 AND c.context_digest = ?5
            AND (${PENDING_BOUNDARY_REVIEW} OR (c.state = 'rejected' AND (
              c.decided_by <> ?8
              OR EXISTS (
                SELECT 1 FROM screening_case_appeals a
                WHERE a.case_id = c.case_id AND a.state = 'upheld'
              )
            )))) AND NOT ${rejectedSinceScreenSql("screening_cases", "fellow_id")} END)
        THEN 1 ELSE json_extract('[]', '$[${SCREENING_DECISION_CHANGED_MARKER}]') END`,
    )
    .bind(
      eventId,
      screened.fellowId,
      screened.problemId,
      screened.provenance.input_digest,
      screened.provenance.context_digest,
      screened.provenance.review_case_id ?? null,
      screened.provenance.decision_path === "operator-release" ? 1 : 0,
      AUTOMATED_REJECTION_DECIDED_BY,
      screened.provenance.decided_at,
    );
}

/** The provenance row plus, when this publication makes a pending hold of
 * the same bytes moot, the guarded supersede of that case. Both are no-ops
 * unless the event exists, so they commit with the publication or not at all. */
export function screeningPublicationStatements(
  db: Env["DB"],
  screened: ScreenedPublication,
  eventId: string,
  sessionId: string,
  requestDigest: string,
) {
  const statements = [
    screeningPostureGuardStatement(db, {
      eventId,
      problemId: screened.problemId,
      fellowId: screened.fellowId,
      inputDigest: screened.provenance.input_digest,
      contextDigest: screened.provenance.context_digest,
      ...(screened.provenance.decision_path === "operator-release"
        ? { reviewCaseId: screened.provenance.review_case_id }
        : {}),
    }),
    screeningDecisionGuardStatement(db, screened, eventId),
    ...(screened.contextGuard === undefined
      ? []
      : [screeningContextGuardStatement(db, screened.contextGuard, eventId)]),
    screeningPublicationStatement(db, screened, eventId, sessionId, requestDigest),
  ];
  if (screened.supersedeInputDigest !== undefined) {
    statements.push(supersedeHeldCaseStatement(db, screened, eventId));
  }
  return statements;
}

export function supersedeHeldCaseStatement(
  db: Env["DB"],
  screened: ScreenedPublication,
  eventId: string,
) {
  const sponsorActorId = sponsorIdFromCaseActor(screened.fellowId);
  if (sponsorActorId !== null) {
    return db
      .prepare(
        `UPDATE sponsor_screening_cases
            SET state = 'superseded', decided_at = ?, decided_by = 'platform:symposiarch',
                decision_reason = 'A later screen of the same bytes passed and was published.'
          WHERE sponsor_id = ? AND problem_id = ? AND input_digest = ? AND state = 'pending'
            AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
      )
      .bind(
        new Date().toISOString(),
        sponsorActorId,
        screened.problemId,
        screened.supersedeInputDigest ?? "",
        eventId,
      );
  }
  return db
    .prepare(
      `UPDATE screening_cases
          SET state = 'superseded', decided_at = ?, decided_by = 'platform:symposiarch',
              decision_reason = 'A later screen of the same bytes passed and was published.'
        WHERE fellow_id = ? AND problem_id = ? AND input_digest = ? AND state = 'pending'
          AND EXISTS (SELECT 1 FROM events WHERE id = ?)`,
    )
    .bind(
      new Date().toISOString(),
      screened.fellowId,
      screened.problemId,
      screened.supersedeInputDigest ?? "",
      eventId,
    );
}
