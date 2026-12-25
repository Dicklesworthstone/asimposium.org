/**
 * Symposiarch moderation plane (Fable §9.1 L1/L2, §7.7, §10.2): the durable
 * stores behind screening holds, community reports, content controls, the
 * operator audit trail, and the public moderation log.
 *
 * Invariants:
 * - A held candidate waits; it never vanishes. Each hold is one private case
 *   bound to the exact screened bytes (input digest), its author and problem.
 *   A release authorizes only those bytes, by that author, on that problem.
 * - No role can move a scientific disposition. Controls change visibility on
 *   public faces only; no event envelope or ledger row is edited here.
 * - Reports count accountable sponsors, never Fellows: several Fellows of one
 *   sponsor are one voice, and the sponsor is frozen at report time.
 * - The public log uses quarantine notation: category and action, never
 *   content, matched patterns, reporter identity, or an accusation.
 */

import {
  AdminQuarantineItemSchema,
  MODERATION_CONTROL_KINDS,
  type ScreeningCategoryScoreBands,
  type ScreeningCoarseCategory,
  ScreeningCoarseCategorySchema,
  type ScreeningOutcome,
  type ScreeningPublicationContextInput,
} from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement, D1Result } from "@cloudflare/workers-types";
import {
  type NotificationConfig,
  sponsorNotificationStatements,
} from "../email/transactional-email.ts";
import { inboxNoticeStatement, logWrittenNotices } from "../inbox/notice-write.ts";
import { removedTextNeedsPerson } from "../krater/content-removal.ts";
import { checkedD1Batch, checkedD1Rows, eventContentHiddenSql } from "../krater/public-content.ts";
import { contentControlJournalStatements } from "../krater/retention.ts";
import { reindexRestoredClaimsStatement } from "../search/index-health.ts";
import { type SessionWork, sessionActivityStatements } from "../sessions/activity.ts";
import { type AuthoredText, authoredText, isSaidIn } from "../split/policy.ts";
import { type OperatorCommand, operatorReceiptStatements } from "./operator-command.ts";
import {
  INTEGRITY_REPORT_ACCESS_SQL,
  REPORT_SOURCE_PIN_AVAILABLE_SQL,
  type ReportSourcePin,
  ReportSourceUnavailableError,
  reportSourcePinBindings,
} from "./report-detail.ts";
import { screeningCaseReleasedSql, sponsorScreeningCaseReleasedSql } from "./screening-release.ts";
import { type ModerationTargetGuard, moderationTargetGuard } from "./target.ts";

/** Independent sponsors whose reports hide a target pending review (§9.1 L2). */
export const COMMUNITY_HIDE_THRESHOLD = 3;

/** Conduct reports share one accountable sponsor's rolling-day budget.
 * Reader feedback has an independent allowance of the same size. */
export const REPORTS_PER_SPONSOR_PER_DAY = 30;
const REPORT_WINDOW_MS = 24 * 60 * 60 * 1000;

export async function runModerationBatch<T = unknown>(
  db: D1Database,
  statements: D1PreparedStatement[],
  message?: string,
): Promise<readonly D1Result<T>[]> {
  const results = checkedD1Batch(await db.batch<T>(statements), statements.length, message);
  logWrittenNotices(results);
  return results;
}

export class ReportRateLimitedError extends Error {
  constructor() {
    super("The accountable sponsor's rolling-day report budget is spent.");
    this.name = "ReportRateLimitedError";
  }
}

const ID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";

export function mintModerationId(
  prefix: "QC" | "RP" | "CC" | "CR" | "ML" | "OA" | "SR" | "PC" | "SM" | "SS" | "SX" | "AP",
): string {
  const bytes = new Uint8Array(26);
  crypto.getRandomValues(bytes);
  let out = "";
  for (const byte of bytes) out += ID_ALPHABET[byte & 31];
  return `${prefix}-${out}`;
}

/** Code-owned SQL with its bindings. Never built from request text. */
export interface BoundSql {
  readonly sql: string;
  readonly bindings: readonly unknown[];
}

export type ModerationAction =
  | "published-with-warning"
  | "quarantined"
  | "released"
  | "rejected"
  | "hidden"
  | "restored"
  | "text-removed"
  | "report-dismissed"
  | "report-upheld"
  | "sponsor-suspended"
  | "sponsor-reinstated";

export type ModerationSubject = "candidate" | "ledger-object" | "problem" | "report" | "sponsor";

/** A problem id is public in the log only when the problem itself is public and listed. */
function publicProblemIdSql(): string {
  return `(SELECT p.id FROM problems p WHERE p.id = ? AND p.status <> 'private-draft' AND p.unlisted = 0 AND p.public_seq > 0)`;
}

export function moderationLogStatement(
  db: D1Database,
  input: {
    readonly action: ModerationAction;
    readonly category: string | BoundSql;
    readonly subject: ModerationSubject;
    readonly problemId: string | null;
    readonly createdAt: string;
  },
  guardSql?: BoundSql,
): D1PreparedStatement {
  const guard = guardSql === undefined ? "" : ` WHERE ${guardSql.sql}`;
  const category =
    typeof input.category === "string" ? { sql: "?", bindings: [input.category] } : input.category;
  return db
    .prepare(
      `INSERT INTO moderation_log (entry_id, seq, action, category, subject, problem_id, created_at)
       SELECT ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM moderation_log), ?, ${category.sql}, ?, ${publicProblemIdSql()}, ?${guard}`,
    )
    .bind(
      mintModerationId("ML"),
      input.action,
      ...category.bindings,
      input.subject,
      input.problemId,
      input.createdAt,
      ...(guardSql?.bindings ?? []),
    );
}

export function operatorAuditStatement(
  db: D1Database,
  input: {
    readonly eventId: string;
    readonly operatorId: string;
    readonly action: string;
    readonly targetId: string;
    readonly reason: string;
    readonly before: string | null;
    readonly after: string | null;
    readonly createdAt: string;
  },
  guardSql?: { readonly sql: string; readonly bindings: readonly unknown[] },
): D1PreparedStatement {
  const guard = guardSql === undefined ? "" : ` WHERE ${guardSql.sql}`;
  return db
    .prepare(
      `INSERT INTO operator_audit
         (event_id, seq, operator_id, action, target_id, reason, before_state_digest, after_state_digest, created_at)
       SELECT ?, (SELECT COALESCE(MAX(seq), 0) + 1 FROM operator_audit), ?, ?, ?, ?, ?, ?, ?${guard}`,
    )
    .bind(
      input.eventId,
      input.operatorId,
      input.action,
      input.targetId,
      input.reason,
      input.before,
      input.after,
      input.createdAt,
      ...(guardSql?.bindings ?? []),
    );
}

async function stateDigest(value: unknown): Promise<string> {
  const bytes = new TextEncoder().encode(JSON.stringify(value));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

// ---------------------------------------------------------------------------
// Screening cases (L1 holds)
// ---------------------------------------------------------------------------

export interface ScreeningCaseInput {
  /** The public log's category when it must differ from the private one. */
  readonly logCategory?: string;
  readonly problemId: string;
  readonly fellowId: string;
  readonly sponsorId: string;
  readonly route: string;
  readonly inputDigest: string;
  readonly contextDigest: string;
  readonly candidate: {
    readonly kind: string;
    readonly statement: string;
    readonly falsifier: string | null;
  };
  readonly contextualInput?: {
    readonly current_candidate: {
      readonly kind: string;
      readonly statement: string;
      readonly falsifier: string | null;
    };
    readonly context: ScreeningPublicationContextInput;
  };
  readonly coarseCategory: string;
  /** The reason for private custody pending human review. A machine-rejected
   * submission uses quarantine without claiming a human rejection; its
   * classifier path and model/policy provenance remain recorded separately. */
  readonly outcome: "quarantine" | "allow-with-warning" | "provider-unavailable";
  /** The screen's own verdict when `outcome` does not say it: a refusal, or a
   * pass that the author's posture holds. */
  readonly verdict?: ScreeningOutcome;
  /** Operators only. */
  readonly scoreBands?: ScreeningCategoryScoreBands;
  readonly decisionPath: string;
  readonly providerStatus: string;
  readonly modelVersion: string;
  readonly policyVersion: string;
  readonly configurationDigest: string;
  /** Set when a Fellow's own write in this session is held: that is work. */
  readonly session?: Pick<SessionWork, "sessionId" | "about">;
}

export interface ScreeningCaseRow {
  readonly case_id: string;
  readonly problem_id: string;
  readonly fellow_id: string;
  readonly sponsor_id: string;
  readonly route: string;
  readonly input_digest: string;
  readonly context_digest: string;
  readonly candidate_json: string;
  readonly contextual_input_json?: string | null;
  readonly boundary_review_json?: string | null;
  readonly category_score_bands?: string | null;
  readonly later_screening_json?: string | null;
  readonly coarse_category: string;
  readonly outcome: string;
  readonly decision_path: string;
  readonly provider_status: string;
  readonly model_version: string;
  readonly policy_version: string;
  readonly configuration_digest: string;
  readonly state: "pending" | "released" | "rejected" | "superseded";
  readonly created_at: string;
  readonly decided_at: string | null;
  readonly decided_by: string | null;
  readonly decision_reason: string | null;
  /** True when a human operator confirmed rejection (original review or upheld appeal). */
  readonly humanConfirmedRejection?: boolean;
}

export const SPONSOR_CASE_ACTOR_PREFIX = "sponsor:" as const;

const BoundaryObservation = AdminQuarantineItemSchema.options[0]
  .pick({
    decision_path: true,
    provider_status: true,
    model_version: true,
    policy_version: true,
    configuration_digest: true,
  })
  .strip();

// Keep the original observation intact. If a retry first establishes the
// boundary, show the reviewer that observation and use it for any release.
// Never import identity, state or candidate fields from observation JSON.
function effectiveCase(row: ScreeningCaseRow): ScreeningCaseRow {
  if (row.boundary_review_json == null) return row;
  try {
    const observation = BoundaryObservation.parse(JSON.parse(row.boundary_review_json));
    return {
      ...row,
      outcome: "quarantine",
      coarse_category: "dual-use-boundary",
      ...observation,
    };
  } catch {
    // Do not fall back to the retryable observation or log private case data.
    throw new Error("Invalid retained screening observation");
  }
}

export function sponsorCaseActorId(sponsorId: string): string {
  return `${SPONSOR_CASE_ACTOR_PREFIX}${sponsorId}`;
}

export function sponsorIdFromCaseActor(fellowId: string): string | null {
  if (!fellowId.startsWith(SPONSOR_CASE_ACTOR_PREFIX)) return null;
  const sponsorId = fellowId.slice(SPONSOR_CASE_ACTOR_PREFIX.length);
  return sponsorId.length > 0 ? sponsorId : null;
}

function isMissingSponsorScreeningTable(error: unknown): boolean {
  return (
    error instanceof Error &&
    (error.message.includes("no such table: sponsor_screening_cases") ||
      error.message.includes("no such table: sponsor_screening_case_appeals"))
  );
}

/** The case for exactly these bytes by this author on this problem, if any. */
export async function screeningCaseFor(
  db: D1Database,
  fellowId: string,
  problemId: string,
  inputDigest: string,
): Promise<ScreeningCaseRow | undefined> {
  const sponsorActorId = sponsorIdFromCaseActor(fellowId);
  if (sponsorActorId !== null) {
    const raw = await db
      .prepare(
        "SELECT * FROM sponsor_screening_cases WHERE sponsor_id = ? AND problem_id = ? AND input_digest = ?",
      )
      .bind(sponsorActorId, problemId, inputDigest)
      .first<Omit<ScreeningCaseRow, "fellow_id">>();
    if (!raw) return undefined;
    const row = effectiveCase({ ...raw, fellow_id: sponsorCaseActorId(raw.sponsor_id) });
    if (row.state === "rejected") {
      const released = await db
        .prepare(`SELECT c.case_id FROM sponsor_screening_cases c
        WHERE c.case_id = ? AND ${sponsorScreeningCaseReleasedSql("c")}`)
        .bind(row.case_id)
        .first();
      if (released) return { ...row, state: "released" };
      if (row.decided_by === AUTOMATED_REJECTION_DECIDED_BY) {
        const upheld = await db
          .prepare(
            "SELECT appeal_id FROM sponsor_screening_case_appeals WHERE case_id = ? AND state = 'upheld'",
          )
          .bind(row.case_id)
          .first();
        return { ...row, humanConfirmedRejection: upheld !== null };
      }
      return { ...row, humanConfirmedRejection: true };
    }
    return row;
  }
  const raw = await db
    .prepare(
      "SELECT * FROM screening_cases WHERE fellow_id = ? AND problem_id = ? AND input_digest = ?",
    )
    .bind(fellowId, problemId, inputDigest)
    .first<ScreeningCaseRow>();
  if (!raw) return undefined;
  const row = effectiveCase(raw);
  if (row.state === "rejected") {
    const released = await db
      .prepare(`SELECT c.case_id FROM screening_cases c
      WHERE c.case_id = ? AND ${screeningCaseReleasedSql("c")}`)
      .bind(row.case_id)
      .first();
    if (released) return { ...row, state: "released" };
    if (row.decided_by === AUTOMATED_REJECTION_DECIDED_BY) {
      const upheld = await db
        .prepare(
          "SELECT appeal_id FROM screening_case_appeals WHERE case_id = ? AND state = 'upheld'",
        )
        .bind(row.case_id)
        .first();
      return { ...row, humanConfirmedRejection: upheld !== null };
    }
    return { ...row, humanConfirmedRejection: true };
  }
  return row;
}

/** Only a person decides a borderline case (Fable §9.1). */
export const PENDING_BOUNDARY_REVIEW = `(c.state = 'pending' AND (c.boundary_review_json IS NOT NULL
  OR (c.outcome = 'quarantine' AND c.coarse_category = 'dual-use-boundary')))`;

/** The cases that bind one author on one problem: a person decided them, or only a
 * person can. The arguments are SQL parameters. */
function bindingCasesSql(sponsorOwned: boolean, actor: string, problem: string, automaton: string) {
  const [cases, appeals, author] = sponsorOwned
    ? ["sponsor_screening_cases", "sponsor_screening_case_appeals", "sponsor_id"]
    : ["screening_cases", "screening_case_appeals", "fellow_id"];
  return `${cases} c LEFT JOIN ${appeals} d ON d.case_id = c.case_id AND d.state <> 'pending'
    WHERE c.${author} = ${actor} AND c.problem_id = ${problem} AND (${PENDING_BOUNDARY_REVIEW}
      OR (c.state IN ('released', 'rejected')
        AND (c.decided_by <> ${automaton} OR d.case_id IS NOT NULL)))`;
}

/**
 * How many cases bind this author on this problem, and how many texts were removed for
 * good. Every decision that could hold a text raises one of the two numbers. So when
 * both are still the same in the transaction of the publication, the rule was read with
 * every decision there is. A time cannot show that: a decision is dated before it is
 * stored, and other members of a batch can be screened for a long time.
 */
export const bindingDecisionsSql = (
  sponsorOwned: boolean,
  actor: string,
  problem: string,
  automaton: string,
): string =>
  `((SELECT count(*) FROM ${bindingCasesSql(sponsorOwned, actor, problem, automaton)})
    || '/' || (SELECT count(*) FROM content_removals))`;

/** Read this before the rule itself, so that a decision in between is noticed. */
export async function bindingDecisions(
  db: D1Database,
  fellowId: string,
  problemId: string,
): Promise<string> {
  const sponsorActorId = sponsorIdFromCaseActor(fellowId);
  const row = await db
    .prepare(
      `SELECT ${bindingDecisionsSql(sponsorActorId !== null, "?1", "?2", "?3")} AS decisions`,
    )
    .bind(sponsorActorId ?? fellowId, problemId, AUTOMATED_REJECTION_DECIDED_BY)
    .first<{ decisions: string }>();
  if (!row) throw new Error("The binding decisions could not be read.");
  return row.decisions;
}

/** The category of the newest case that leaves this text, by this author on this
 * problem, to a person: one that a person rejected, or whose boundary review is
 * still open, when everything that its author wrote is in this text again.
 * Surroundings, ids and added parts may differ. A newer release of all that,
 * and of nothing that is missing here, ends it: the screen decides again.
 * It counts under any sponsor, unlike the authority to publish that exact case.
 * With `exceptCaseId`, only what the other cases say counts.
 *
 * A text that an operator removed for good comes first, whoever sends it: its own
 * case has no words left to compare. Only a person decides a boundary case. */
export async function categoryLeftToReviewer(
  db: D1Database,
  fellowId: string,
  problemId: string,
  text: AuthoredText,
  exceptCaseId?: string,
): Promise<ScreeningCoarseCategory | undefined> {
  if (await removedTextNeedsPerson(db, text, AUTOMATED_REJECTION_DECIDED_BY))
    return "dual-use-boundary";
  const sponsorActorId = sponsorIdFromCaseActor(fellowId);
  const candidate = (field: "statement" | "falsifier") =>
    `COALESCE(json_extract(c.contextual_input_json, '$.current_candidate.${field}'),
      json_extract(c.candidate_json, '$.${field}')) AS ${field}`;
  const { results } = await db
    .prepare(`SELECT c.case_id, ${candidate("statement")}, ${candidate("falsifier")},
        CASE WHEN c.boundary_review_json IS NULL THEN c.coarse_category
          ELSE 'dual-use-boundary' END AS category,
        (c.state = 'released' OR d.state IS 'released') AS released
      FROM ${bindingCasesSql(sponsorActorId !== null, "?1", "?2", "?3")}
      ORDER BY COALESCE(d.decided_at, c.decided_at, c.created_at) DESC, c.case_id DESC`)
    .bind(sponsorActorId ?? fellowId, problemId, AUTOMATED_REJECTION_DECIDED_BY)
    .all<{
      case_id: string;
      statement: string | null;
      falsifier: string | null;
      category: string;
      released: number;
    }>();
  const newerReleases: AuthoredText[] = [];
  for (const row of results) {
    if (row.statement === null || row.case_id === exceptCaseId) continue;
    const decided = authoredText(row.statement, row.falsifier);
    if (!isSaidIn(decided, text)) continue;
    if (row.released === 1) newerReleases.push(decided);
    else if (!newerReleases.some((release) => isSaidIn(decided, release)))
      return ScreeningCoarseCategorySchema.parse(row.category);
  }
  return undefined;
}

const SPONSOR_CASE_COLS =
  "case_id, problem_id, sponsor_id, route, input_digest, context_digest, candidate_json, coarse_category, outcome, decision_path, provider_status, model_version, policy_version, configuration_digest, state, created_at";
const FELLOW_CASE_COLS =
  "case_id, problem_id, fellow_id, sponsor_id, route, input_digest, context_digest, candidate_json, coarse_category, outcome, decision_path, provider_status, model_version, policy_version, configuration_digest, state, created_at";

// The bytes already have a case. Two later observations may still be added to a
// pending one, in the INSERT transaction, including when concurrent calls saw
// no case at preflight: a mandatory boundary review, so an earlier outage cannot
// consume the unique case slot and drop it; and, for operators, the first real
// verdict on a case that an outage opened. The one binding is that verdict.
const NEEDS_BOUNDARY_REVIEW = `(boundary_review_json IS NULL
    AND context_digest = excluded.context_digest
    AND excluded.outcome = 'quarantine' AND excluded.coarse_category = 'dual-use-boundary'
    AND NOT (outcome = 'quarantine' AND coarse_category = 'dual-use-boundary'))`;
const FIRST_REAL_VERDICT = `(later_screening_json IS NULL
    AND outcome = 'provider-unavailable' AND excluded.outcome <> 'provider-unavailable')`;
const RETAIN_LATER_SCREENING = `DO UPDATE SET
    boundary_review_json = CASE WHEN ${NEEDS_BOUNDARY_REVIEW} THEN json_object(
      'observed_at', excluded.created_at, 'decision_path', excluded.decision_path,
      'provider_status', excluded.provider_status, 'model_version', excluded.model_version,
      'policy_version', excluded.policy_version, 'configuration_digest', excluded.configuration_digest
    ) ELSE boundary_review_json END,
    later_screening_json = CASE WHEN ${FIRST_REAL_VERDICT} THEN ? ELSE later_screening_json END
  WHERE state = 'pending' AND (${NEEDS_BOUNDARY_REVIEW} OR ${FIRST_REAL_VERDICT})`;

function candidateCaseLog(
  db: D1Database,
  table: "sponsor_screening_cases" | "screening_cases",
  caseId: string,
  action: "quarantined" | "rejected",
  input: Pick<ScreeningCaseInput, "logCategory" | "coarseCategory" | "problemId">,
  createdAt: string,
  postureSince?: BoundSql,
): D1PreparedStatement {
  const category = input.logCategory ?? input.coarseCategory;
  return moderationLogStatement(
    db,
    {
      action,
      // The public log must not reveal the screen's verdict for a posture hold.
      category:
        postureSince === undefined
          ? category
          : {
              sql: `CASE WHEN (${postureSince.sql}) IS NULL THEN ? ELSE 'author-posture' END`,
              bindings: [...postureSince.bindings, category],
            },
      subject: "candidate",
      problemId: input.problemId,
      createdAt,
    },
    { sql: `EXISTS (SELECT 1 FROM ${table} WHERE case_id = ?)`, bindings: [caseId] },
  );
}

/** The category under which the public log named the hold of this case. A decision
 * repeats it and says no more: the author of a write that the posture or an earlier
 * decision held was told no category. Of two holds in one millisecond, the one without
 * a category counts. */
export const heldCategory = (
  sponsorOwned: boolean,
  caseId: string,
  category: string,
): BoundSql => ({
  sql: `COALESCE((SELECT l.category FROM moderation_log l
      JOIN ${sponsorOwned ? "sponsor_screening_cases" : "screening_cases"} c ON c.created_at = l.created_at
      WHERE c.case_id = ? AND l.action = 'quarantined' AND l.subject = 'candidate'
      ORDER BY l.category IN ('author-posture', 'left-to-reviewer') DESC LIMIT 1), ?)`,
  bindings: [caseId, category],
});

/** What commits together with a case, or not at all. */
export interface ScreeningCaseCompanions {
  /** Run before the case is stored. */
  readonly before?: readonly D1PreparedStatement[];
  /** SQL that is not null while the author's posture holds every write. It is
   * read after `before`, so a refusal counted there takes part in the answer. */
  readonly postureSince?: BoundSql;
}

/**
 * Open (or find) the private case for a held candidate. Idempotent on the
 * exact bytes: a retry of the same held write is the same case, never a
 * second queue entry. The stored case is read back in the same batch, so a
 * caller never names a case that is not there.
 */
export async function openScreeningCase(
  db: D1Database,
  input: ScreeningCaseInput,
  companions: ScreeningCaseCompanions = {},
): Promise<{
  readonly caseId: string;
  readonly state: ScreeningCaseRow["state"];
  readonly postureHolds: boolean;
}> {
  const caseId = mintModerationId("QC");
  const createdAt = new Date().toISOString();
  // The legacy column is retained byte-for-byte for old cases. New cases keep
  // one complete envelope in the bounded immutable contextual column, rather
  // than doubling the current candidate or silently dropping its history.
  const candidateJson = JSON.stringify(
    input.contextualInput === undefined
      ? input.candidate
      : { kind: input.candidate.kind, statement: "", falsifier: null },
  );
  const contextualJson =
    input.contextualInput === undefined ? null : JSON.stringify(input.contextualInput);
  const sponsorActorId = sponsorIdFromCaseActor(input.fellowId);
  if (sponsorActorId !== null && sponsorActorId !== input.sponsorId)
    throw new Error("sponsor screening case actor does not match sponsorId");
  const verdict =
    input.verdict ?? (input.outcome === "provider-unavailable" ? undefined : input.outcome);
  const observed = [
    input.route,
    input.inputDigest,
    input.contextDigest,
    candidateJson,
    input.coarseCategory,
    input.outcome,
    input.decisionPath,
    input.providerStatus,
    input.modelVersion,
    input.policyVersion,
    input.configurationDigest,
    createdAt,
    contextualJson,
    input.scoreBands === undefined ? null : JSON.stringify(input.scoreBands),
    verdict === undefined
      ? null
      : JSON.stringify({
          observed_at: createdAt,
          verdict,
          coarse_category: input.coarseCategory,
          context_digest: input.contextDigest,
          category_score_bands: input.scoreBands,
          decision_path: input.decisionPath,
          provider_status: input.providerStatus,
          model_version: input.modelVersion,
          policy_version: input.policyVersion,
          configuration_digest: input.configurationDigest,
        }),
  ];
  const table = sponsorActorId === null ? "screening_cases" : "sponsor_screening_cases";
  const author =
    sponsorActorId === null
      ? { column: "fellow_id", id: input.fellowId }
      : { column: "sponsor_id", id: sponsorActorId };
  const insert =
    sponsorActorId === null
      ? db
          .prepare(
            `INSERT INTO screening_cases
               (${FELLOW_CASE_COLS}, contextual_input_json, category_score_bands)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
             ON CONFLICT (fellow_id, problem_id, input_digest) ${RETAIN_LATER_SCREENING}`,
          )
          .bind(caseId, input.problemId, input.fellowId, input.sponsorId, ...observed)
      : db
          .prepare(
            `INSERT INTO sponsor_screening_cases
               (${SPONSOR_CASE_COLS}, contextual_input_json, category_score_bands)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)
             ON CONFLICT (sponsor_id, problem_id, input_digest) ${RETAIN_LATER_SCREENING}`,
          )
          .bind(caseId, input.problemId, input.sponsorId, ...observed);
  const results = await runModerationBatch<{
    case_id: string;
    state: ScreeningCaseRow["state"];
    posture_since: string | null;
  }>(db, [
    ...(companions.before ?? []),
    insert,
    candidateCaseLog(db, table, caseId, "quarantined", input, createdAt, companions.postureSince),
    // Only a new case carries this id, so holding the same bytes again adds nothing.
    ...(sponsorActorId !== null || input.session === undefined
      ? []
      : sessionActivityStatements(
          db,
          { ...input.session, fellowId: input.fellowId },
          { kind: "review-case", caseId },
        )),
    db
      .prepare(
        `SELECT case_id, state, (${companions.postureSince?.sql ?? "NULL"}) AS posture_since
           FROM ${table} WHERE ${author.column} = ? AND problem_id = ? AND input_digest = ?`,
      )
      .bind(
        ...(companions.postureSince?.bindings ?? []),
        author.id,
        input.problemId,
        input.inputDigest,
      ),
  ]);
  const stored = results.at(-1)?.results[0];
  if (stored === undefined) throw new Error("screening case was not stored");
  return {
    caseId: stored.case_id,
    state: stored.state,
    postureHolds: stored.posture_since !== null,
  };
}

export const AUTOMATED_REJECTION_DECIDED_BY = "platform:symposiarch" as const;
export const AUTOMATED_REJECTION_REASON =
  "Automated hard-policy rejection by screening model (no prior operator decision)." as const;

export function logScreeningCaseOutcome(
  caseId: string,
  coarseCategory: string,
  originalDecider: string,
  status: "rejected" | "pending" | "released" | "upheld",
  appealId: string | null,
): void {
  const category = ScreeningCoarseCategorySchema.safeParse(coarseCategory);
  if (!category.success) return;
  console.info(
    JSON.stringify({
      facility: "OPS.2a",
      stage: "screening-case-outcome",
      case_id: caseId,
      coarse_category: category.data,
      decision_source:
        originalDecider === AUTOMATED_REJECTION_DECIDED_BY
          ? "automated-model-reject"
          : "operator-reject",
      appeal_id: appealId,
      status,
    }),
  );
}

/**
 * Persist a durable rejected screening case for a direct automated model
 * 403 POLICY_DENIED refusal (ADR-18 / bead asimposiumorg-rc-direct-reject-appeals-case-qot3)
 * atomically alongside its public moderation log entry and any optional
 * posture-refusal statements. Idempotent on `(fellow_id, problem_id, input_digest)`.
 */
export async function recordRejectedScreeningCase(
  db: D1Database,
  input: ScreeningCaseInput,
  extraBatchStatements: readonly D1PreparedStatement[] = [],
): Promise<{
  readonly caseId: string;
  readonly state: ScreeningCaseRow["state"];
  readonly sponsorId: string;
  readonly coarseCategory: string;
}> {
  const caseId = mintModerationId("QC");
  const createdAt = new Date().toISOString();
  const candidateJson = JSON.stringify(
    input.contextualInput === undefined
      ? input.candidate
      : { kind: input.candidate.kind, statement: "", falsifier: null },
  );
  const contextualJson =
    input.contextualInput === undefined ? null : JSON.stringify(input.contextualInput);
  const sponsorActorId = sponsorIdFromCaseActor(input.fellowId);
  if (sponsorActorId !== null) {
    if (sponsorActorId !== input.sponsorId)
      throw new Error("sponsor screening case actor does not match sponsorId");
    const [inserted] = await runModerationBatch<{ case_id: string }>(db, [
      db
        .prepare(
          `INSERT INTO sponsor_screening_cases
             (${SPONSOR_CASE_COLS},
              decided_at, decided_by, decision_reason, contextual_input_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, ?, ?, ?)
           ON CONFLICT (sponsor_id, problem_id, input_digest) DO NOTHING
           RETURNING case_id`,
        )
        .bind(
          caseId,
          input.problemId,
          input.sponsorId,
          input.route,
          input.inputDigest,
          input.contextDigest,
          candidateJson,
          input.coarseCategory,
          input.outcome,
          input.decisionPath,
          input.providerStatus,
          input.modelVersion,
          input.policyVersion,
          input.configurationDigest,
          createdAt,
          createdAt,
          AUTOMATED_REJECTION_DECIDED_BY,
          AUTOMATED_REJECTION_REASON,
          contextualJson,
        ),
      candidateCaseLog(db, "sponsor_screening_cases", caseId, "rejected", input, createdAt),
      ...extraBatchStatements,
    ]);
    if ((inserted?.results.length ?? 0) > 0) {
      logScreeningCaseOutcome(
        caseId,
        input.coarseCategory,
        AUTOMATED_REJECTION_DECIDED_BY,
        "rejected",
        null,
      );
      return {
        caseId,
        state: "rejected",
        sponsorId: input.sponsorId,
        coarseCategory: input.coarseCategory,
      };
    }
    const existing = await screeningCaseFor(db, input.fellowId, input.problemId, input.inputDigest);
    if (existing === undefined)
      throw new Error("rejected sponsor screening case vanished after a conflict");
    return {
      caseId: existing.case_id,
      state: existing.state,
      sponsorId: existing.sponsor_id,
      coarseCategory: existing.coarse_category,
    };
  }
  const [inserted] = await runModerationBatch<{ case_id: string }>(db, [
    db
      .prepare(
        `INSERT INTO screening_cases
           (${FELLOW_CASE_COLS},
            decided_at, decided_by, decision_reason, contextual_input_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'rejected', ?, ?, ?, ?, ?)
         ON CONFLICT (fellow_id, problem_id, input_digest) DO NOTHING
         RETURNING case_id`,
      )
      .bind(
        caseId,
        input.problemId,
        input.fellowId,
        input.sponsorId,
        input.route,
        input.inputDigest,
        input.contextDigest,
        candidateJson,
        input.coarseCategory,
        input.outcome,
        input.decisionPath,
        input.providerStatus,
        input.modelVersion,
        input.policyVersion,
        input.configurationDigest,
        createdAt,
        createdAt,
        AUTOMATED_REJECTION_DECIDED_BY,
        AUTOMATED_REJECTION_REASON,
        contextualJson,
      ),
    candidateCaseLog(db, "screening_cases", caseId, "rejected", input, createdAt),
    ...extraBatchStatements,
  ]);
  if ((inserted?.results.length ?? 0) > 0) {
    logScreeningCaseOutcome(
      caseId,
      input.coarseCategory,
      AUTOMATED_REJECTION_DECIDED_BY,
      "rejected",
      null,
    );
    return {
      caseId,
      state: "rejected",
      sponsorId: input.sponsorId,
      coarseCategory: input.coarseCategory,
    };
  }
  const existing = await screeningCaseFor(db, input.fellowId, input.problemId, input.inputDigest);
  if (existing === undefined) throw new Error("rejected screening case vanished after a conflict");
  return {
    caseId: existing.case_id,
    state: existing.state,
    sponsorId: existing.sponsor_id,
    coarseCategory: existing.coarse_category,
  };
}

function pendingQueuePage<T>(
  batch: readonly { readonly success?: boolean; readonly results?: unknown[] }[],
): { readonly rows: T[]; readonly totalPending: number } {
  const [rows, total] = checkedD1Batch(batch, 2);
  return {
    rows: checkedD1Rows<T>(rows as { success?: boolean; results?: T[] }),
    totalPending: Number(
      checkedD1Rows<{ n?: number }>(total as { success?: boolean; results?: { n?: number }[] })[0]
        ?.n ?? 0,
    ),
  };
}

export async function listPendingCases(
  db: D1Database,
  limit = 100,
): Promise<{ readonly rows: ScreeningCaseRow[]; readonly totalPending: number }> {
  const boundedLimit = Math.max(1, Math.min(limit, 100));
  const tailCols =
    "sponsor_id, route, input_digest, context_digest, candidate_json, contextual_input_json, coarse_category, outcome, decision_path, provider_status, model_version, policy_version, configuration_digest, state, created_at, decided_at, decided_by, decision_reason, boundary_review_json, category_score_bands, later_screening_json";
  try {
    const page = pendingQueuePage<ScreeningCaseRow>(
      await db.batch([
        db
          .prepare(
            `SELECT * FROM (
               SELECT case_id, problem_id, fellow_id, ${tailCols}
                 FROM screening_cases WHERE state = 'pending'
               UNION ALL
               SELECT case_id, problem_id, 'sponsor:' || sponsor_id AS fellow_id, ${tailCols}
                 FROM sponsor_screening_cases WHERE state = 'pending'
             )
             ORDER BY created_at ASC, case_id ASC LIMIT ?`,
          )
          .bind(boundedLimit),
        db.prepare(
          `SELECT (SELECT COUNT(*) FROM screening_cases WHERE state = 'pending')
                + (SELECT COUNT(*) FROM sponsor_screening_cases WHERE state = 'pending') AS n`,
        ),
      ]),
    );
    return { ...page, rows: page.rows.map(effectiveCase) };
  } catch (error) {
    if (!isMissingSponsorScreeningTable(error)) throw error;
    return pendingQueuePage<ScreeningCaseRow>(
      await db.batch([
        db
          .prepare(
            "SELECT * FROM screening_cases WHERE state = 'pending' ORDER BY created_at ASC, case_id ASC LIMIT ?",
          )
          .bind(boundedLimit),
        db.prepare("SELECT COUNT(*) AS n FROM screening_cases WHERE state = 'pending'"),
      ]),
    );
  }
}

export async function getScreeningCase(
  db: D1Database,
  caseId: string,
): Promise<ScreeningCaseRow | undefined> {
  const row = await db
    .prepare("SELECT * FROM screening_cases WHERE case_id = ?")
    .bind(caseId)
    .first<ScreeningCaseRow>();
  if (row) return effectiveCase(row);
  try {
    const sponsorRow = await db
      .prepare("SELECT * FROM sponsor_screening_cases WHERE case_id = ?")
      .bind(caseId)
      .first<Omit<ScreeningCaseRow, "fellow_id">>();
    return sponsorRow
      ? effectiveCase({ ...sponsorRow, fellow_id: sponsorCaseActorId(sponsorRow.sponsor_id) })
      : undefined;
  } catch (error) {
    if (isMissingSponsorScreeningTable(error)) return undefined;
    throw error;
  }
}

export type CaseDecision = "release" | "confirm_rejection";

export async function decideScreeningCase(
  db: D1Database,
  operatorId: string,
  input: { readonly caseId: string; readonly decision: CaseDecision; readonly reason: string },
  command?: OperatorCommand,
  notifications?: NotificationConfig,
): Promise<
  | { readonly ok: true; readonly auditEventId: string; readonly decidedAt: string }
  | { readonly ok: false; readonly reason: "not-found" | "not-pending" | "reviewer" | "changed" }
> {
  const before = await getScreeningCase(db, input.caseId);
  if (before === undefined) return { ok: false, reason: "not-found" };
  if (before.state !== "pending") return { ok: false, reason: "not-pending" };
  if (before.sponsor_id === operatorId) return { ok: false, reason: "reviewer" };
  const isSponsorOwned = sponsorIdFromCaseActor(before.fellow_id) !== null;
  const caseTable = isSponsorOwned ? "sponsor_screening_cases" : "screening_cases";
  // A Fellow can transfer after the hold opens, even between our read and
  // this update. Check current ownership in the same transaction as the audit.
  const independent = isSponsorOwned
    ? ""
    : `AND EXISTS (SELECT 1 FROM enrollment_fellows f
         WHERE f.fellow_id = screening_cases.fellow_id AND f.sponsor_id <> ?3)`;
  const state = input.decision === "release" ? "released" : "rejected";
  const decidedAt = new Date().toISOString();
  const auditEventId = mintModerationId("OA");
  const decided = {
    // This immediately follows the guarded UPDATE in the same D1 batch.
    // State/time/operator equality alone can match another attempt that won
    // in the same millisecond, even though this attempt updated no row.
    sql: `changes() = 1 AND EXISTS (SELECT 1 FROM ${caseTable} WHERE case_id = ? AND state = ? AND decided_at = ? AND decided_by = ?)`,
    bindings: [input.caseId, state, decidedAt, operatorId],
  };
  const audited = {
    sql: "EXISTS (SELECT 1 FROM operator_audit WHERE event_id = ? AND action = ? AND target_id = ?)",
    bindings: [auditEventId, `quarantine.${input.decision}`, input.caseId],
  };
  const statements = [
    db
      .prepare(
        `UPDATE ${caseTable} SET state = ?1, decided_at = ?2, decided_by = ?3, decision_reason = ?4
          WHERE case_id = ?5 AND state = 'pending' AND sponsor_id <> ?3 ${independent}
            AND boundary_review_json IS ?6`,
      )
      .bind(
        state,
        decidedAt,
        operatorId,
        input.reason,
        input.caseId,
        before.boundary_review_json ?? null,
      ),
    operatorAuditStatement(
      db,
      {
        eventId: auditEventId,
        operatorId,
        action: `quarantine.${input.decision}`,
        targetId: input.caseId,
        reason: input.reason,
        before: await stateDigest({ case: input.caseId, state: before.state }),
        after: await stateDigest({ case: input.caseId, state }),
        createdAt: decidedAt,
      },
      decided,
    ),
    moderationLogStatement(
      db,
      {
        action: state,
        category: heldCategory(isSponsorOwned, input.caseId, before.coarse_category),
        subject: "candidate",
        problemId: before.problem_id,
        createdAt: decidedAt,
      },
      audited,
    ),
    // Delivery is part of the decision, so a failure leaves the case pending
    // and safely retryable. Only this attempt's audit receipt can notify its
    // author; losing concurrent decisions cannot append a second outcome.
    // Sponsor-owned cases have no Fellow inbox; sponsors see outcomes on
    // /console/appeals and receive transactional moderation email notices.
    ...(isSponsorOwned
      ? []
      : [
          await inboxNoticeStatement(
            db,
            {
              fellowId: before.fellow_id,
              problemId: before.problem_id,
              noticeType: "moderation_outcome",
              title:
                state === "released"
                  ? "A held write was released after review"
                  : "A held write was not released after review",
              detail:
                state === "released"
                  ? before.route === "artifact-publications"
                    ? `Case ${input.caseId}: a reviewer approved your held artifact. Read its publication status and use the recovery action with a current owned session and a new Idempotency-Key. Your fresh consent and unchanged sources are required before any bytes are released.`
                    : `Case ${input.caseId}: a reviewer released your held ${before.route} write. Resubmit the identical request (any new Idempotency-Key) to publish exactly those bytes; changed bytes are screened afresh.`
                  : `Case ${input.caseId}: a reviewer confirmed the hold on your ${before.route} write. The identical request will be refused, and the same text in another request waits for a reviewer again. Your sponsor may appeal (SPONSOR_APPEAL_AVAILABLE).`,
              causedByEventId: auditEventId,
              targetId: input.caseId,
              createdAt: Date.parse(decidedAt),
            },
            audited,
          ),
        ]),
    ...operatorReceiptStatements(db, command, auditEventId, decidedAt),
    ...(await sponsorNotificationStatements(db, notifications, {
      emailClass: "moderation_notice",
      idempotencyKey: `ops7:moderation_notice:quarantine:${input.caseId}:${input.decision}`,
      causalEventId: auditEventId,
      sponsorId: before.sponsor_id,
      guard: "operator-audit",
      actionPath: "/console/appeals",
      summaryLabel: `Held submission ${input.decision === "release" ? "released" : "not released"} (${input.caseId})`,
      referenceId: input.caseId,
      occurredAt: decidedAt,
    })),
  ];
  const [update] = await runModerationBatch(db, statements);
  if ((update?.meta.changes ?? 0) !== 1) {
    const current = await getScreeningCase(db, input.caseId);
    if (current?.state !== "pending") return { ok: false, reason: "not-pending" };
    return {
      ok: false,
      reason: current.boundary_review_json !== before.boundary_review_json ? "changed" : "reviewer",
    };
  }
  return { ok: true, auditEventId, decidedAt };
}

// ---------------------------------------------------------------------------
// Content controls
// ---------------------------------------------------------------------------

export interface ContentControlRow {
  readonly control_id: string;
  readonly problem_id: string;
  readonly target_kind: string;
  readonly target_ref: string;
  readonly visibility: "hidden" | "visible";
  readonly source: "community-reports" | "operator";
  readonly reason_category: string;
  readonly version: number;
  readonly created_at: string;
}

/** The current control of one target (its latest version), if any. */
export async function currentContentControl(
  db: D1Database,
  problemId: string,
  targetRef: string,
): Promise<ContentControlRow | undefined> {
  const row = await db
    .prepare(
      `SELECT control_id, problem_id, target_kind, target_ref, visibility, source, reason_category, version, created_at
         FROM content_controls WHERE problem_id = ? AND target_ref = ?
        ORDER BY version DESC LIMIT 1`,
    )
    .bind(problemId, targetRef)
    .first<ContentControlRow>();
  return row ?? undefined;
}

/**
 * Every target on a problem whose current control hides it. Faces consult
 * this once per render; a missing table (an unmigrated database) reads as
 * nothing hidden only when the caller explicitly accepts that degradation.
 */
export async function hiddenTargets(db: D1Database, problemId: string): Promise<Set<string>> {
  const rows = await db
    .prepare(
      `SELECT c.target_ref AS target_ref FROM content_controls c
        WHERE c.problem_id = ? AND c.visibility = 'hidden'
          AND c.version = (SELECT MAX(v.version) FROM content_controls v
                            WHERE v.problem_id = c.problem_id AND v.target_ref = c.target_ref)`,
    )
    .bind(problemId)
    .all<{ target_ref: string }>();
  return new Set(checkedD1Rows(rows, "Content control read failed").map((row) => row.target_ref));
}

/** The moderation mail to the sponsor of a publication that this batch hides or
 * shows again. Not for what the sponsor did itself, and not when a later
 * decision only keeps it hidden. */
async function hidingNotificationStatements(
  db: D1Database,
  notifications: NotificationConfig | undefined,
  control: {
    readonly controlId: string;
    readonly problemId: string;
    readonly targetKind: string;
    readonly targetRef: string;
    readonly visibility: "hidden" | "visible";
    readonly actor: string;
    readonly createdAt: string;
    readonly previous: ContentControlRow | undefined;
  },
): Promise<D1PreparedStatement[]> {
  const hidden = control.visibility === "hidden";
  if (notifications === undefined || hidden === (control.previous?.visibility === "hidden"))
    return [];
  const { problemId, targetKind, targetRef } = control;
  const owner = await (targetKind === "problem"
    ? db.prepare("SELECT sponsor_id FROM problems WHERE id = ?").bind(problemId)
    : db
        .prepare(`SELECT actor_sponsor_id AS sponsor_id FROM events
          WHERE problem_id = ? AND object_id = ? AND object_kind = ? ORDER BY seq LIMIT 1`)
        .bind(problemId, targetRef, targetKind)
  ).first<{ sponsor_id: string | null }>();
  const sponsorId = owner?.sponsor_id;
  if (!sponsorId || sponsorId === control.actor) return [];
  // The link names the hiding, which began with its first control.
  const hiding = hidden
    ? control.controlId
    : (
        await db
          .prepare(`SELECT hiding_id FROM publication_hidings
            WHERE problem_id = ? AND target_ref = ? AND shown_at IS NULL`)
          .bind(problemId, targetRef)
          .first<{ hiding_id: string }>()
      )?.hiding_id;
  if (hiding === undefined) return [];
  return sponsorNotificationStatements(db, notifications, {
    emailClass: "moderation_notice",
    idempotencyKey: `ops7:moderation_notice:control:${control.controlId}`,
    causalEventId: control.controlId,
    sponsorId,
    guard: "content-control",
    actionPath: "/console/appeals",
    summaryLabel: `Publication ${hidden ? "hidden" : "shown again"} (${targetKind === "problem" ? problemId : targetRef})`,
    referenceId: hiding,
    occurredAt: control.createdAt,
  });
}

export async function contentControlStatements(
  db: D1Database,
  input: {
    readonly controlId: string;
    readonly problemId: string;
    readonly targetKind: string;
    readonly targetRef: string;
    readonly visibility: "hidden" | "visible";
    readonly source: "community-reports" | "operator";
    readonly reasonCategory: string;
    readonly actor: string;
    readonly reason: string;
    readonly createdAt: string;
    readonly previous: ContentControlRow | undefined;
  },
  guardSql?: { readonly sql: string; readonly bindings: readonly unknown[] },
): Promise<D1PreparedStatement[]> {
  const guard = guardSql === undefined ? "" : ` WHERE ${guardSql.sql}`;
  const version = (input.previous?.version ?? 0) + 1;
  const control = db
    .prepare(
      `INSERT INTO content_controls
         (control_id, problem_id, target_kind, target_ref, visibility, source, reason_category, actor, reason, version, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?,
              CASE WHEN COALESCE((SELECT control_id FROM content_controls
                WHERE problem_id = ? AND target_ref = ? ORDER BY version DESC LIMIT 1), '') = ?
                THEN ? ELSE abs(-9223372036854775808) END, ?${guard}`,
    )
    .bind(
      input.controlId,
      input.problemId,
      input.targetKind,
      input.targetRef,
      input.visibility,
      input.source,
      input.reasonCategory,
      input.actor,
      input.reason,
      input.problemId,
      input.targetRef,
      input.previous?.control_id ?? "",
      version,
      input.createdAt,
      ...(guardSql?.bindings ?? []),
    );
  return [
    control,
    ...(await contentControlJournalStatements(db, {
      control_id: input.controlId,
      problem_id: input.problemId,
      target_kind: input.targetKind,
      target_ref: input.targetRef,
      visibility: input.visibility,
      source: input.source,
      reason_category: input.reasonCategory,
      actor: input.actor,
      reason: input.reason,
      version,
      created_at: input.createdAt,
      actor_kind: null,
    })),
    ...(input.visibility === "visible"
      ? [reindexRestoredClaimsStatement(db, input.problemId, input.controlId)]
      : []),
  ];
}

/** Operator hide/restore. A no-op transition (already in that state) is refused. */
export async function applyOperatorControl(
  db: D1Database,
  operatorId: string,
  input: {
    readonly problemId: string;
    readonly targetKind: string;
    readonly targetRef: string;
    readonly visibility: "hidden" | "visible";
    readonly reason: string;
    /** Mounted fresh commands revalidate publication authority in this batch. */
    readonly targetGuard?: ModerationTargetGuard;
  },
  command?: OperatorCommand,
  notifications?: NotificationConfig,
): Promise<
  | { readonly ok: true; readonly auditEventId: string; readonly appliedAt: string }
  | { readonly ok: false; readonly reason: "unchanged" }
> {
  const targetGuard = input.targetGuard ?? { sql: "1", bindings: [] };
  const current = await currentContentControl(db, input.problemId, input.targetRef);
  const currentVisibility = current?.visibility ?? "visible";
  if (currentVisibility === input.visibility) return { ok: false, reason: "unchanged" };
  const appliedAt = new Date().toISOString();
  const auditEventId = mintModerationId("OA");
  const controlId = mintModerationId("CC");
  const controlled = {
    sql: "EXISTS (SELECT 1 FROM content_controls WHERE control_id = ?)",
    bindings: [controlId],
  };
  const statements = [
    ...(await contentControlStatements(
      db,
      {
        controlId,
        problemId: input.problemId,
        targetKind: input.targetKind,
        targetRef: input.targetRef,
        visibility: input.visibility,
        source: "operator",
        reasonCategory: "operator-review",
        actor: operatorId,
        reason: input.reason,
        createdAt: appliedAt,
        previous: current,
      },
      {
        // A stale pre-read must not overwrite another operator's newer decision.
        sql: `COALESCE((SELECT control_id FROM content_controls
        WHERE problem_id = ? AND target_ref = ? ORDER BY version DESC LIMIT 1), '') = ?
        AND (${targetGuard.sql})`,
        bindings: [
          input.problemId,
          input.targetRef,
          current?.control_id ?? "",
          ...targetGuard.bindings,
        ],
      },
    )),
    operatorAuditStatement(
      db,
      {
        eventId: auditEventId,
        operatorId,
        action: input.visibility === "hidden" ? "content.hide" : "content.restore",
        targetId: `${input.problemId}/${input.targetRef}`.slice(0, 128),
        reason: input.reason,
        before: await stateDigest({ target: input.targetRef, visibility: currentVisibility }),
        after: await stateDigest({ target: input.targetRef, visibility: input.visibility }),
        createdAt: appliedAt,
      },
      controlled,
    ),
    moderationLogStatement(
      db,
      {
        action: input.visibility === "hidden" ? "hidden" : "restored",
        category: "operator-review",
        subject: input.targetKind === "problem" ? "problem" : "ledger-object",
        problemId: input.problemId,
        createdAt: appliedAt,
      },
      controlled,
    ),
    ...operatorReceiptStatements(db, command, auditEventId, appliedAt),
    ...(await hidingNotificationStatements(db, notifications, {
      ...input,
      controlId,
      actor: operatorId,
      createdAt: appliedAt,
      previous: current,
    })),
  ];
  const [control] = await runModerationBatch(db, statements);
  if ((control?.meta.changes ?? 0) !== 1) return { ok: false, reason: "unchanged" };
  return { ok: true, auditEventId, appliedAt };
}

// ---------------------------------------------------------------------------
// Reports (L2)
// ---------------------------------------------------------------------------

export interface ReportInput {
  readonly problemId: string;
  readonly targetKind: string;
  readonly targetRef: string;
  readonly reason: string;
  readonly note: string | null;
  readonly reporterClass: "fellow" | "sponsor";
  readonly reporterFellowId: string | null;
  readonly reporterSponsorId: string;
  readonly source?: ReportSourcePin;
  /** HTTP intake requires a source; legacy/internal fixtures may have no pin. */
  readonly requireSource?: boolean;
}

export interface FiledReport {
  readonly reportId: string;
  readonly reportedTarget: string;
  readonly deduplicated: boolean;
  readonly status: "pending" | "dismissed" | "upheld";
  readonly targetHidden: boolean;
}

/** Append a private observation, with no moderation case, control or public
 * event. Both the admission and the receipt recheck visibility in one batch.
 * The uniqueness constraint makes a retry work even at the daily cap. */
export async function recordStatusFeedback(
  db: D1Database,
  problemId: string,
  sponsorId: string,
  source: ReportSourcePin,
): Promise<boolean> {
  const now = new Date();
  const visible = `FROM events e JOIN problems p ON p.id = e.problem_id
    WHERE e.id = ? AND p.id = ? AND p.unlisted = 0
      AND NOT ${eventContentHiddenSql("e")}
      AND ${REPORT_SOURCE_PIN_AVAILABLE_SQL}`;
  const pins = [
    source.eventId,
    problemId,
    ...reportSourcePinBindings({ problemId, targetKind: "problem", targetRef: "problem", source }),
  ];
  const [insert, receipt] = await runModerationBatch<{ seq: number | null }>(db, [
    db
      .prepare(`INSERT INTO reader_status_feedback (problem_id, sponsor_id, source_event_id, created_at)
        SELECT p.id, ?, e.id, ? ${visible}
        AND (SELECT COUNT(*) FROM reader_status_feedback WHERE sponsor_id = ? AND created_at >= ?) < ?
        ON CONFLICT (problem_id, sponsor_id) DO NOTHING RETURNING seq`)
      .bind(
        sponsorId,
        now.toISOString(),
        ...pins,
        sponsorId,
        new Date(now.getTime() - REPORT_WINDOW_MS).toISOString(),
        REPORTS_PER_SPONSOR_PER_DAY,
      ),
    db
      .prepare(`SELECT (SELECT seq FROM reader_status_feedback
        WHERE problem_id = p.id AND sponsor_id = ?) AS seq ${visible}`)
      .bind(sponsorId, ...pins),
  ]);
  if (!insert || !receipt) throw new Error("Missing feedback batch result");
  const row = receipt.results[0];
  if (!row) throw new ReportSourceUnavailableError();
  if (row.seq === null) throw new ReportRateLimitedError();
  return insert.results.length === 0;
}

/**
 * File one report. Repeat reports from the same accountable sponsor on the
 * same target collapse into the first. When the pending reports on a target
 * reach COMMUNITY_HIDE_THRESHOLD independent sponsors, the target is hidden
 * pending trained review (never convicted) in the same transaction.
 */
/** The same publication kinds are controllable through reports and operators. */
export const HIDEABLE_TARGET_KINDS = MODERATION_CONTROL_KINDS;

export async function fileReport(
  db: D1Database,
  input: ReportInput,
  notifications?: NotificationConfig,
): Promise<FiledReport> {
  const reportId = mintModerationId("RP");
  const createdAt = new Date().toISOString();
  const windowStart = new Date(Date.parse(createdAt) - REPORT_WINDOW_MS).toISOString();
  const controlId = mintModerationId("CC");
  const current = await currentContentControl(db, input.problemId, input.targetRef);
  const sourceGuard =
    input.source === undefined
      ? input.requireSource
        ? "0"
        : "1"
      : REPORT_SOURCE_PIN_AVAILABLE_SQL;
  const sourceBindings =
    input.source === undefined ? [] : reportSourcePinBindings({ ...input, source: input.source });
  // The auto-hide fires only on the insert that crosses the threshold, only
  // while the target is not already hidden, and never over an operator's
  // explicit restore (an operator decision outranks report volume).
  const crossesThreshold = `
    ${HIDEABLE_TARGET_KINDS.has(input.targetKind) && input.reason !== "integrity" ? "1" : "0"} = 1 AND
    (SELECT COUNT(DISTINCT r.reporter_sponsor_id) FROM reports r
      WHERE r.problem_id = ? AND r.target_ref = ? AND r.status = 'pending'
        AND r.reason <> 'integrity') >= ${COMMUNITY_HIDE_THRESHOLD}
    AND EXISTS (SELECT 1 FROM reports WHERE report_id = ?)
    AND COALESCE((SELECT c.visibility FROM content_controls c
                   WHERE c.problem_id = ? AND c.target_ref = ? ORDER BY c.version DESC LIMIT 1), 'visible') = 'visible'
    AND COALESCE((SELECT c.source FROM content_controls c
                   WHERE c.problem_id = ? AND c.target_ref = ? ORDER BY c.version DESC LIMIT 1), '') <> 'operator'`;
  const thresholdBindings = [
    input.problemId,
    input.targetRef,
    reportId,
    input.problemId,
    input.targetRef,
    input.problemId,
    input.targetRef,
  ];
  const [inserted] = await runModerationBatch<{ report_id: string }>(db, [
    db
      .prepare(
        `INSERT INTO reports
           (report_id, problem_id, target_kind, target_ref, reason, note, reporter_class,
            reporter_fellow_id, reporter_sponsor_id, status, created_at,
            source_event_id, source_digest, source_ref)
         SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?
         WHERE (SELECT COUNT(*) FROM reports
                  WHERE reporter_sponsor_id = ? AND created_at > ?) < ?
           AND ${sourceGuard}
         ON CONFLICT (problem_id, target_ref, reporter_sponsor_id) DO NOTHING
         RETURNING report_id`,
      )
      .bind(
        reportId,
        input.problemId,
        input.targetKind,
        input.targetRef,
        input.reason,
        input.note,
        input.reporterClass,
        input.reporterFellowId,
        input.reporterSponsorId,
        createdAt,
        input.source?.eventId ?? null,
        input.source?.digest ?? null,
        input.source?.requestedRef ?? null,
        input.reporterSponsorId,
        windowStart,
        REPORTS_PER_SPONSOR_PER_DAY,
        ...sourceBindings,
      ),
    ...(await contentControlStatements(
      db,
      {
        controlId,
        problemId: input.problemId,
        targetKind: input.targetKind,
        targetRef: input.targetRef,
        visibility: "hidden",
        source: "community-reports",
        reasonCategory: input.reason,
        actor: "platform:symposiarch",
        reason: `Hidden pending review: reports from ${COMMUNITY_HIDE_THRESHOLD} independent sponsors.`,
        createdAt,
        previous: current,
      },
      { sql: crossesThreshold, bindings: thresholdBindings },
    )),
    moderationLogStatement(
      db,
      {
        action: "hidden",
        category: input.reason,
        subject: input.targetKind === "problem" ? "problem" : "ledger-object",
        problemId: input.problemId,
        createdAt,
      },
      {
        sql: "EXISTS (SELECT 1 FROM content_controls WHERE control_id = ?)",
        bindings: [controlId],
      },
    ),
    ...(await hidingNotificationStatements(db, notifications, {
      ...input,
      controlId,
      visibility: "hidden",
      actor: "platform:symposiarch",
      createdAt,
      previous: current,
    })),
  ]);
  const hidden = (await currentContentControl(db, input.problemId, input.targetRef))?.visibility;
  if ((inserted?.results.length ?? 0) > 0) {
    return {
      reportId,
      reportedTarget: input.source?.requestedRef ?? input.targetRef,
      deduplicated: false,
      status: "pending",
      targetHidden: hidden === "hidden",
    };
  }
  const existing = await db
    .prepare(
      "SELECT report_id, status, COALESCE(source_ref, target_ref) AS reported_target FROM reports WHERE problem_id = ? AND target_ref = ? AND reporter_sponsor_id = ?",
    )
    .bind(input.problemId, input.targetRef, input.reporterSponsorId)
    .first<{ report_id: string; status: FiledReport["status"]; reported_target: string }>();
  // The budget check lives in the inserting statement, so concurrent Fellow
  // and sponsor requests cannot each spend the same remaining slot. A lost
  // insert is either a previously accepted sponsor/target (which must still
  // replay at the cap) or an admission refused without any visibility/log side
  // effects. The latter cannot be mistaken for an accepted report.
  if (existing === null) {
    if (input.requireSource || input.source !== undefined) {
      const sourceStillAvailable = await db
        .prepare(`SELECT 1 AS available WHERE ${sourceGuard}`)
        .bind(...sourceBindings)
        .first<{ available: number }>();
      if (sourceStillAvailable?.available !== 1) throw new ReportSourceUnavailableError();
    }
    throw new ReportRateLimitedError();
  }
  return {
    reportId: existing.report_id,
    reportedTarget: existing.reported_target,
    deduplicated: true,
    status: existing.status,
    targetHidden: hidden === "hidden",
  };
}

export interface ReportRow {
  readonly report_id: string;
  readonly problem_id: string;
  readonly target_kind: string;
  readonly target_ref: string;
  readonly reason: string;
  readonly reporter_class: "fellow" | "sponsor";
  readonly status: "pending" | "dismissed" | "upheld";
  readonly created_at: string;
}

export async function listPendingReports(
  db: D1Database,
  operatorId: string,
  limit = 100,
): Promise<{ readonly rows: ReportRow[]; readonly totalPending: number }> {
  const pending = `FROM reports WHERE status = 'pending'
    AND NOT EXISTS (SELECT 1 FROM integrity_cases i WHERE i.report_id = reports.report_id)
    AND ${INTEGRITY_REPORT_ACCESS_SQL}`;
  return pendingQueuePage<ReportRow>(
    await db.batch([
      db
        .prepare(
          `SELECT report_id, problem_id, target_kind, target_ref, reason, reporter_class, status, created_at
             ${pending}
             ORDER BY created_at ASC, report_id ASC LIMIT ?`,
        )
        .bind(operatorId, Math.max(1, Math.min(limit, 100))),
      db.prepare(`SELECT COUNT(*) AS n ${pending}`).bind(operatorId),
    ]),
  );
}

/**
 * Resolve the selected report and same-category reports observed against
 * that exact publication. The community tally spans the object's history,
 * but reviewing an earlier revision cannot settle a later allegation.
 * Legacy unpinned reports retain their separate, unpinned cohort.
 * A dismissal restores community-hidden content only after every report is
 * dismissed in the conduct lane. Integrity reviews never authorize a hold
 * or its release, including when the restricted outcome is confirmed.
 */
export async function resolveReport(
  db: D1Database,
  operatorId: string,
  input: {
    readonly reportId: string;
    readonly resolution: "dismiss" | "uphold";
    readonly reason: string;
  },
  command?: OperatorCommand,
  notifications?: NotificationConfig,
): Promise<
  | { readonly ok: true; readonly auditEventId: string; readonly resolvedAt: string }
  | {
      readonly ok: false;
      readonly reason:
        | "not-found"
        | "not-pending"
        | "integrity-case-required"
        | "integrity-case-owned";
    }
> {
  const report = await db
    .prepare(
      `SELECT r.report_id, r.problem_id, r.target_kind, r.target_ref, r.reason, r.status,
        EXISTS (SELECT 1 FROM integrity_cases i WHERE i.report_id = r.report_id) AS integrity_case_linked,
        (SELECT json_group_array(peer.report_id) FROM reports peer
          WHERE peer.problem_id = r.problem_id AND peer.target_ref = r.target_ref
            AND peer.target_kind = r.target_kind AND peer.reason = r.reason
            AND peer.source_event_id IS r.source_event_id AND peer.source_digest IS r.source_digest
            AND peer.status = 'pending'
            AND NOT EXISTS (SELECT 1 FROM integrity_cases i WHERE i.report_id = peer.report_id)) AS cohort_json
       FROM reports r WHERE r.report_id = ?`,
    )
    .bind(input.reportId)
    .first<{
      report_id: string;
      problem_id: string;
      target_kind: string;
      target_ref: string;
      reason: string;
      status: string;
      cohort_json: string;
      integrity_case_linked: number;
    }>();
  if (report === null) return { ok: false, reason: "not-found" };
  if (report.integrity_case_linked === 1) return { ok: false, reason: "integrity-case-owned" };
  if (report.reason === "integrity" && input.resolution === "uphold")
    return { ok: false, reason: "integrity-case-required" };
  if (report.status !== "pending") return { ok: false, reason: "not-pending" };
  const access =
    report.reason === "integrity"
      ? { sql: INTEGRITY_REPORT_ACCESS_SQL, bindings: [operatorId] }
      : { sql: "1", bindings: [] };
  const status = input.resolution === "uphold" ? "upheld" : "dismissed";
  const resolvedAt = new Date().toISOString();
  const auditEventId = mintModerationId("OA");
  const decided = {
    // This audit immediately follows the selected report's compare-and-swap.
    // Equal timestamps/operators never let a losing decision claim the winner.
    sql: "changes() = 1 AND EXISTS (SELECT 1 FROM reports WHERE report_id = ? AND status = ? AND resolved_at = ? AND resolved_by = ?)",
    bindings: [input.reportId, status, resolvedAt, operatorId],
  };
  const audited = {
    sql: "EXISTS (SELECT 1 FROM operator_audit WHERE event_id = ? AND action = ? AND target_id = ?)",
    bindings: [auditEventId, `report.${input.resolution}`, input.reportId],
  };
  const statements: D1PreparedStatement[] = [
    db
      .prepare(
        `UPDATE reports SET status = ?, resolved_at = ?, resolved_by = ?, resolution_reason = ?
          WHERE report_id = ? AND problem_id = ? AND target_ref = ? AND target_kind = ?
            AND reason = ? AND status = 'pending'
            AND NOT EXISTS (SELECT 1 FROM integrity_cases i WHERE i.report_id = reports.report_id)
            AND (reason <> 'integrity' OR ? = 'dismiss') AND ${access.sql}`,
      )
      .bind(
        status,
        resolvedAt,
        operatorId,
        input.reason,
        input.reportId,
        report.problem_id,
        report.target_ref,
        report.target_kind,
        report.reason,
        input.resolution,
        ...access.bindings,
      ),
    operatorAuditStatement(
      db,
      {
        eventId: auditEventId,
        operatorId,
        action: `report.${input.resolution}`,
        targetId: input.reportId,
        reason: input.reason,
        before: await stateDigest({
          report: input.reportId,
          category: report.reason,
          status: "pending",
        }),
        after: await stateDigest({ report: input.reportId, category: report.reason, status }),
        createdAt: resolvedAt,
      },
      decided,
    ),
    db
      .prepare(
        `UPDATE reports SET status = ?, resolved_at = ?, resolved_by = ?, resolution_reason = ?
          WHERE problem_id = ? AND target_ref = ? AND reason = ? AND status = 'pending'
            AND report_id IN (SELECT value FROM json_each(?))
            AND NOT EXISTS (SELECT 1 FROM integrity_cases i WHERE i.report_id = reports.report_id)
            AND ${access.sql}
            AND ${audited.sql}`,
      )
      .bind(
        status,
        resolvedAt,
        operatorId,
        input.reason,
        report.problem_id,
        report.target_ref,
        report.reason,
        report.cohort_json,
        ...access.bindings,
        ...audited.bindings,
      ),
    moderationLogStatement(
      db,
      {
        action: status === "upheld" ? "report-upheld" : "report-dismissed",
        category: report.reason,
        subject: "report",
        problemId: report.problem_id,
        createdAt: resolvedAt,
      },
      audited,
    ),
  ];
  // Only kinds whose public faces enforce controls may produce a hide/restore.
  // Evaluate the latest control and remaining reports INSIDE this transaction:
  // a later operator hold or new report must not be undone by a stale pre-read.
  if (report.reason !== "integrity" && HIDEABLE_TARGET_KINDS.has(report.target_kind)) {
    // Resolving an allegation is distinct from changing visibility. Even a
    // legacy unpinned report cannot hide/restore another kind sharing its id.
    const targetGuard = moderationTargetGuard(
      {
        problemId: report.problem_id,
        targetKind: report.target_kind,
        targetRef: report.target_ref,
      },
      { requirePublication: false },
    );
    const controlId = mintModerationId("CC");
    const previous = await currentContentControl(db, report.problem_id, report.target_ref);
    const visibility = status === "upheld" ? "hidden" : "visible";
    const latestControl = `c.problem_id = ? AND c.target_ref = ?
      AND c.version = (SELECT MAX(latest.version) FROM content_controls latest
        WHERE latest.problem_id = c.problem_id AND latest.target_ref = c.target_ref)`;
    const mayChange =
      status === "upheld"
        ? // Upgrade a community hold to an operator hold even if already hidden.
          `NOT EXISTS (SELECT 1 FROM content_controls c WHERE ${latestControl}
          AND c.visibility = 'hidden' AND c.source = 'operator')`
        : `EXISTS (SELECT 1 FROM content_controls c WHERE ${latestControl}
          AND c.visibility = 'hidden' AND c.source = 'community-reports')
        AND NOT EXISTS (SELECT 1 FROM reports remaining
          WHERE remaining.problem_id = ? AND remaining.target_ref = ?
            AND remaining.reason <> 'integrity'
            AND remaining.status IN ('pending', 'upheld'))`;
    statements.push(
      ...(await contentControlStatements(
        db,
        {
          controlId,
          problemId: report.problem_id,
          targetKind: report.target_kind,
          targetRef: report.target_ref,
          visibility,
          source: "operator",
          reasonCategory: report.reason,
          actor: operatorId,
          reason: input.reason,
          createdAt: resolvedAt,
          previous,
        },
        {
          sql: `${audited.sql} AND ${mayChange} AND (${targetGuard.sql})`,
          bindings: [
            ...audited.bindings,
            report.problem_id,
            report.target_ref,
            ...(status === "dismissed" ? [report.problem_id, report.target_ref] : []),
            ...targetGuard.bindings,
          ],
        },
      )),
      moderationLogStatement(
        db,
        {
          action: visibility === "hidden" ? "hidden" : "restored",
          category: report.reason,
          subject: report.target_kind === "problem" ? "problem" : "ledger-object",
          problemId: report.problem_id,
          createdAt: resolvedAt,
        },
        {
          // No public visibility claim unless this attempt inserted the control.
          sql: "EXISTS (SELECT 1 FROM content_controls WHERE control_id = ?)",
          bindings: [controlId],
        },
      ),
      ...(await hidingNotificationStatements(db, notifications, {
        controlId,
        problemId: report.problem_id,
        targetKind: report.target_kind,
        targetRef: report.target_ref,
        visibility,
        actor: operatorId,
        createdAt: resolvedAt,
        previous,
      })),
    );
  }
  statements.push(...operatorReceiptStatements(db, command, auditEventId, resolvedAt));
  const [update] = await runModerationBatch(db, statements);
  if ((update?.meta.changes ?? 0) !== 1) return { ok: false, reason: "not-pending" };
  return { ok: true, auditEventId, resolvedAt };
}

// ---------------------------------------------------------------------------
// Audit history and the public log
// ---------------------------------------------------------------------------

export interface OperatorAuditRow {
  readonly event_id: string;
  readonly operator_id: string;
  readonly action: string;
  readonly target_id: string;
  readonly reason: string;
  readonly before_state_digest: string | null;
  readonly after_state_digest: string | null;
  readonly created_at: string;
}

export async function listOperatorAudit(
  db: D1Database,
  operatorId: string,
  limit = 100,
): Promise<OperatorAuditRow[]> {
  if (!operatorId) throw new Error("Operator audit read failed");
  // A hidden target's reason is just as restricted as the detail page.
  // Filter before LIMIT so those rows cannot displace eligible history.
  const rows = await db
    .prepare(
      `SELECT event_id, operator_id, action, target_id, reason, before_state_digest, after_state_digest, created_at
         FROM operator_audit audit
        WHERE CASE
          WHEN audit.action GLOB 'integrity.*' THEN EXISTS (
            SELECT 1 FROM integrity_cases ic JOIN reports ON reports.report_id = ic.report_id
            WHERE ic.case_id = audit.target_id AND ${INTEGRITY_REPORT_ACCESS_SQL}
          )
          WHEN audit.action IN ('report.dismiss', 'report.uphold') THEN EXISTS (
            SELECT 1 FROM reports WHERE reports.report_id = audit.target_id
              AND ${INTEGRITY_REPORT_ACCESS_SQL}
          )
          ELSE 1 END
        ORDER BY seq DESC LIMIT ?`,
    )
    .bind(operatorId, operatorId, Math.max(1, Math.min(limit, 100)))
    .all<OperatorAuditRow>();
  return checkedD1Rows(rows, "Operator audit read failed");
}

export interface ModerationLogRow {
  readonly seq: number;
  readonly action: ModerationAction;
  readonly category: string;
  readonly subject: ModerationSubject;
  readonly problem_id: string | null;
  readonly created_at: string;
}

export async function listModerationLog(
  db: D1Database,
  after: number,
  limit: number,
): Promise<ModerationLogRow[]> {
  const rows = await db
    .prepare(
      `SELECT seq, action, category, subject, problem_id, created_at
         FROM moderation_log WHERE seq > ? ORDER BY seq ASC LIMIT ?`,
    )
    .bind(after, Math.max(1, Math.min(limit, 200)))
    .all<ModerationLogRow>();
  return checkedD1Rows(rows, "Moderation log read failed");
}
