import {
  type ClaimDependencyPin,
  ClaimDependencyPinsSchema,
  DeadEndIdSchema,
  deadEndTargetPath,
  getMoveTemplate,
  NextMoveCandidateSchema,
  type PackProfile,
  PublicClaimTargetSchema,
  type ScientificProvenance,
} from "@asimposium/contracts";
import { tryBuildEvidenceArtifactDiscovery } from "@asimposium/contracts/artifact-publications";
import { eventTailPath } from "@asimposium/contracts/event-tail";
import { statementVersionPath } from "@asimposium/contracts/statements";
import {
  neutralizeUntrustedBody,
  type PackCandidate,
  screeningNoticeText,
} from "@asimposium/render";
import type { D1PreparedStatement, D1Result } from "@cloudflare/workers-types";
import type { Env } from "../env";
import { labelCandidates } from "../ifc/lattice.ts";
import { eventContentHiddenSql, hiddenByContentControlSql } from "../krater/public-content";
import {
  type CitationContentRow,
  PUBLIC_EVENT_CONTENT_MAX_BYTES,
  verifiedCitationContent,
} from "../ledger/citation-read-integrity";
import { loadProblemCitations } from "../ledger/citations";
import {
  composeDependencyAssessment,
  type DependencyScientificRow,
  type PremiseAssessment,
  prepareDependencyAssessment,
} from "../ledger/claim-dependency-assessment";
import {
  composeDependencyClosure,
  type DependencyClosureRow,
  prepareDependencyClosure,
} from "../ledger/claim-dependency-closure";
import { readClaimRelations } from "../ledger/claim-relations-read.ts";
import {
  type ClaimStatementContextRow,
  decodeClaimStatementContext,
  prepareClaimStatementContext,
} from "../ledger/claim-statement-context.ts";
import { loadClaimsList } from "../ledger/claims-list-read.ts";
import { loadProblemDeadEnds } from "../ledger/dead-ends";
import { loadFormalRecords } from "../ledger/formal-records-service";
import { loadKilledHypotheses } from "../ledger/hypotheses-service";
import { ProofGapReadError, prepareProofGapSnapshot } from "../ledger/proof-gaps-read";
import { decodeProofGapSnapshot, loadProofGaps } from "../ledger/proof-gaps-service";
import { reviewCarriesWeight } from "../ledger/review-weight.ts";
import {
  checkedScientificPayload,
  recordedReviewIndependence,
  ScientificInputError,
} from "../ledger/scientific-checks";
import { withPremiseStaleness } from "../ledger/scientific-dependencies.ts";
import {
  CLAIM_HEADS_AT_CURSOR_SQL,
  foldScientificRows,
  prepareScientificDispositions,
  type ScientificDisposition,
  type ScientificRow,
} from "../ledger/scientific-disposition";
import { MOVE_MEMBERSHIP_SQL } from "../mega-commands/live-provider.ts";
import { type RetryMoveSource, withRetryMove } from "../mega-commands/retry-moves.ts";
import { loadDeadEndRetryMove } from "../mega-commands/retry-moves-service.ts";
import {
  publicationScreeningNotice,
  readPublicationNotices,
} from "../screening/publication-notice.ts";
import { claimInputStatuses } from "./claim-input-status.ts";
import { composeClaimProofObligations } from "./claim-proof-obligations";
import { readFormalGapSection, readGraveyardFrictionSection } from "./formal-pack";
import { readKilledHypothesisPack } from "./killed-hypothesis-pack";
import { readLiteraturePack } from "./literature-pack.ts";
import { type ReviewQueuePackSection, readCanonicalReviewQueuePack } from "./review-queue-pack";

// One extra row proves truncation. The shared composer applies the tighter
// token budget without splitting an object or bypassing its sanitization.
export const LEDGER_PACK_CANDIDATE_LIMIT = 20;
const EXACT_ITEM_EXCERPT_CODE_POINTS = 1024;
const EXACT_ITEM_CHECK_MAX_BYTES = 2048;

export interface LedgerPackSection {
  candidates: PackCandidate[];
  omitted: { reason: string; detail: string }[];
}

export interface PackClaimHead {
  id: string;
  source_seq: number;
  version: number;
  statement: string | null;
}

interface PackClaimContentRow extends CitationContentRow {
  id: string;
  source_seq: number;
  version: number;
  type: "claim.created" | "claim.revised";
}

/** Source content and its visibility are read together. Current controls still
 * apply to historical cuts; a retained claim version is never permission to
 * republish hidden or redacted content. Missing content stays an omission,
 * not a fallback to the mutable head or to an older visible version. */
function preparePackClaimHeads(
  db: Env["DB"],
  problemId: string,
  cursor: number,
  limit: number,
): D1PreparedStatement {
  return db
    .prepare(`WITH pack_claim_heads AS (${CLAIM_HEADS_AT_CURSOR_SQL})
    SELECT head.id, head.source_seq, e.object_version AS version,
      e.problem_id, e.seq, e.type, p.public_seq, e.payload_sha256,
      c.payload_sha256 AS content_sha256, c.redacted_at,
      CASE WHEN p.status != 'private-draft' AND e.seq <= p.public_seq
        AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL
        AND length(CAST(c.payload_json AS BLOB)) <= ${PUBLIC_EVENT_CONTENT_MAX_BYTES}
        AND NOT ${eventContentHiddenSql("e")}
        THEN c.payload_json END AS payload_json
    FROM pack_claim_heads head
    JOIN events e ON e.problem_id = head.problem_id AND e.seq = head.source_seq
      AND e.object_id = head.id AND e.object_kind = 'claim'
      AND e.type IN ('claim.created', 'claim.revised')
    JOIN problems p ON p.id = head.problem_id
    LEFT JOIN event_content c ON c.event_id = e.id
    ORDER BY head.source_seq ASC, head.id ASC`)
    .bind(problemId, cursor, limit);
}

/** The exact event bytes authorize headline text, just as they authorize an
 * exact-version claim detail. Matching stored hash columns alone cannot prove
 * that the retained bytes, or a surviving version projection, are authentic. */
export async function readPackClaimHeads(
  db: Env["DB"],
  problemId: string,
  cursor: number,
  limit: number,
): Promise<PackClaimHead[]> {
  const result = await preparePackClaimHeads(
    db,
    problemId,
    cursor,
    limit,
  ).all<PackClaimContentRow>();
  // An unavailable read is not an empty ledger: the working pack must not
  // invent a first-claim opportunity or silently drop existing scientific work.
  assertBatchResults([result], 1, "Claim heads unavailable");
  return Promise.all(
    result.results.map(async (row): Promise<PackClaimHead> => {
      const payload = await verifiedCitationContent(problemId, row, PUBLIC_EVENT_CONTENT_MAX_BYTES);
      const boundToVersion =
        Number.isSafeInteger(row.version) &&
        ((row.type === "claim.created" && row.version === 1) ||
          (row.type === "claim.revised" &&
            row.version > 1 &&
            payload?.base_version === row.version - 1));
      return {
        id: row.id,
        source_seq: row.source_seq,
        version: row.version,
        statement:
          boundToVersion &&
          payload !== undefined &&
          payload.claim_id === row.id &&
          typeof payload.statement === "string"
            ? payload.statement
            : null,
      };
    }),
  );
}

/** Arrival context and the graveyard share the public reader, never another
 * Fellow's workshop. The existing composer budgets and fences whole records. */
export async function readDeadEndPack(
  db: Env["DB"],
  problemId: string,
  cursor: number,
  profile: PackProfile,
): Promise<LedgerPackSection> {
  if (profile !== "graveyard" && profile !== "orient" && profile !== "working") {
    return { candidates: [], omitted: [] };
  }
  const headlines = profile !== "graveyard";
  const result = await loadProblemDeadEnds(db, problemId, {
    through: cursor,
    limit: headlines ? 5 : LEDGER_PACK_CANDIDATE_LIMIT,
  });
  const omitted: LedgerPackSection["omitted"] = [];
  if (result.truncated) omitted.push({ reason: "candidate_limit", detail: "public-dead-ends" });
  if (result.contentUnavailable)
    omitted.push({ reason: "content_unavailable", detail: "public-dead-ends" });
  const candidates: PackCandidate[] = [];
  let oversized = false;
  for (const [index, item] of result.items.entries()) {
    const { screening_notice: screeningNotice, ...publication } = item;
    const body = headlines
      ? {
          dead_end_id: item.dead_end_id,
          problem_id: item.problem_id,
          seq: item.seq,
          approach: item.approach,
          author_fellow_id: item.author_fellow_id,
          sponsor_id: item.sponsor_id,
          session_id: item.session_id,
          model_string_self_declared: item.model_string_self_declared,
          harness: item.harness,
          ...(item.flags ? { flags: item.flags } : {}),
          source: deadEndTargetPath(problemId, item.dead_end_id, "json"),
        }
      : publication;
    const encoded = JSON.stringify(body);
    if (encoded.length > 18000 || neutralizeUntrustedBody(encoded).text.length > 18000) {
      oversized = true;
      continue;
    }
    candidates.push({
      kind: headlines ? "dead-end-headline" : "dead-end",
      id: item.dead_end_id,
      scope: "ledger",
      untrusted: true,
      tokens: 1,
      body: encoded,
      ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
      why_included: headlines
        ? "published failed approach; read the graveyard for its scope, failure and retry condition"
        : "published negative knowledge and recorded retry condition, not a claim that the condition has fired",
      stable_prefix: 40 + index,
    });
  }
  if (oversized) {
    // Per-record omission IDs can themselves overflow the smallest pack budget.
    omitted.push({
      reason: "item_too_large",
      detail: "public-dead-ends: whole records exceed pack item size; follow the full-read action",
    });
  }
  if (headlines && candidates.length > 0) {
    omitted.push({ reason: "profile_summary", detail: "public-dead-end-details" });
  }
  if (candidates.length === 0 && omitted.length === 0) {
    candidates.push({
      kind: "standing-context",
      id: "SYS-public-dead-ends-empty",
      scope: "system",
      untrusted: false,
      tokens: 1,
      body: "No current published dead ends are recorded at this problem cursor. Private notes and superseded history are separate.",
      why_included:
        "state the public negative-knowledge baseline without inferring a scientific result",
      stable_prefix: 40,
    });
  }
  return { candidates, omitted };
}

export interface ReviewQueueReviewer {
  fellowId: string;
  sponsorId: string;
  modelFamily?: string;
  methodBasis?: string;
  provenance?: ScientificProvenance | null;
}

/** The dedicated profile consumes the same scientific queue, ranking and
 * exact-version reviewer history as next/triage, with private invitations kept
 * on their independently authorized reader. */
export async function readReviewQueuePack(
  db: Env["DB"],
  problemId: string,
  cursor: number,
  reviewer: ReviewQueueReviewer,
): Promise<ReviewQueuePackSection> {
  return readCanonicalReviewQueuePack(db, problemId, cursor, reviewer);
}

/** The first live selection uses the same queue as the dedicated profile.
 * Only site text, validated IDs and the canonical contract enter this trusted
 * item. Claim/workshop prose is read separately as untrusted data. */
export function workingReviewMove(target: string | undefined): PackCandidate | undefined {
  if (target === undefined) return undefined;
  PublicClaimTargetSchema.parse(target);
  const [claimId = "", versionText] = target.split("@");
  if (versionText === undefined) throw new Error("A review move needs an exact claim version.");
  const template = getMoveTemplate("review");
  if (template.availability !== "available") return undefined;
  return {
    kind: "move",
    id: `SYS-review-${target}`,
    scope: "system",
    untrusted: false,
    tokens: 1,
    body: JSON.stringify({
      move: "review",
      why: "Next sponsor-independent, not-yet-reviewed claim from the canonical consequence, missing-check and age ordering within bounded admissions. Read its isolated review pack before deciding a verdict.",
      refs: [target],
      contract: {
        ...template,
        prefilled_hints: {
          ...template.prefilled_hints,
          target_claim_id: claimId,
          target_version: Number(versionText),
        },
      },
      selection_boundary:
        "Review-only selection shares the canonical queue and eligibility used by next/triage. Other pack move triggers remain separate; this recommendation does not reserve work or establish scientific support.",
    }),
    why_included:
      "a concrete missing review with the mounted request contract; submission rechecks authorization",
    stable_prefix: 30,
  };
}

/** Orient preserves the canonical retry contract without running every move
 * selector. Capture the same current authority/content snapshot as /next and
 * recheck it after the canonical retry reader, which may read historical cuts. */
export async function readOrientationRetryPack(
  input: {
    db: Env["DB"];
    problemId: string;
    cursor: number;
    fellowId: string;
    effectivePermissions: Record<string, boolean>;
  },
  source: RetryMoveSource = { load: loadDeadEndRetryMove },
): Promise<LedgerPackSection> {
  const empty: LedgerPackSection = { candidates: [], omitted: [] };
  if (!input.effectivePermissions.session_open || !input.effectivePermissions.workshop_push)
    return empty;
  const unavailable = (): LedgerPackSection => ({
    candidates: [],
    omitted: [
      {
        reason: "retry_moves_unavailable",
        detail:
          "Current retry conditions or authority could not be verified; refresh this pack before choosing a route.",
      },
    ],
  });
  try {
    const snapshot = () =>
      input.db
        .prepare(MOVE_MEMBERSHIP_SQL)
        .bind(input.fellowId, input.problemId)
        .first<Record<string, unknown>>();
    const before = await snapshot();
    if (
      !Number.isSafeInteger(input.cursor) ||
      input.cursor < 0 ||
      !before ||
      before.cursor !== input.cursor ||
      !["contributor", "steward", "observer"].includes(String(before.role))
    )
      return unavailable();
    if (
      before.admission_mode === "archived-read-only" ||
      !["active", "dormant", "under-result-review"].includes(String(before.status))
    )
      return empty;
    const selected = await withRetryMove(
      input.db,
      input.problemId,
      input.cursor,
      input.fellowId,
      input.effectivePermissions,
      { moves: [], degraded: false },
      source,
    );
    const after = await snapshot();
    if (!after || JSON.stringify(after) !== JSON.stringify(before)) return unavailable();
    if (selected.moves.length > 1) return unavailable();
    const move = selected.moves[0];
    if (!move) return selected.degraded ? unavailable() : empty;
    const preparation = move.contract.preparation as Record<string, unknown> | undefined;
    const target = DeadEndIdSchema.safeParse(move.refs[1]);
    if (
      !NextMoveCandidateSchema.safeParse(move).success ||
      move.move !== "retry-dead-end" ||
      move.refs[0] !== input.problemId ||
      !target.success ||
      !preparation ||
      typeof preparation !== "object" ||
      Array.isArray(preparation) ||
      preparation.problem_id !== input.problemId ||
      preparation.captured_cursor !== input.cursor
    )
      return unavailable();
    return {
      candidates: [
        {
          kind: "move",
          id: `SYS-retry-dead-end-${target.data}`,
          scope: "system",
          untrusted: false,
          tokens: 1,
          body: JSON.stringify(move),
          why_included:
            "private investigation of a currently verified retry condition, without fabricating its outcome",
          stable_prefix: 31,
          requires: ["workshop:write"],
        },
      ],
      omitted: selected.degraded
        ? [
            {
              reason: "retry_moves_unavailable",
              detail:
                "Some retry conditions could not be verified; available recommendations do not cover every recorded firing.",
            },
          ]
        : [],
    };
  } catch {
    return unavailable();
  }
}

function assertBatchResults(
  results: readonly (D1Result | undefined)[],
  expectedLength: number,
  message: string,
): void {
  if (
    results.length !== expectedLength ||
    results.some((part) => !part || part.success !== true || !Array.isArray(part.results))
  ) {
    throw new Error(message);
  }
}

/** Exact-version read, exclusively from the public ledger. No workshop,
 * handback, mutable claim head, or cross-problem lookup participates. */
export async function readTargetClaimPack(
  db: Env["DB"],
  problemId: string,
  cursor: number,
  target: string,
): Promise<LedgerPackSection> {
  const statements = targetClaimStatements(db, problemId, cursor, target);
  const results = await db.batch(statements);
  assertBatchResults(results, statements.length, "Target claim snapshot unavailable");
  const section = await composeTargetClaimPack(db, results, problemId, target, cursor);
  // The label names the version that the ledger returned, not the one that was asked for.
  const read = results[0]?.results[0] as { id: string } | undefined;
  labelCandidates(section.candidates, "ReviewBlinded", read?.id);
  return section;
}

export async function readPublicClaimSnapshot(
  db: Env["DB"],
  problemId: string,
  cursor: number,
  claimId: string,
  version: number,
  focus?: string,
): Promise<{ section: LedgerPackSection; fold: ScientificDisposition }> {
  const target = `${claimId}@${version}`;
  const targetStatements = targetClaimStatements(db, problemId, cursor, target, focus);
  const statements = [
    ...targetStatements,
    prepareScientificDispositions(db, problemId, cursor, 1, { claimId, version }),
  ];
  const results = await db.batch(statements);
  assertBatchResults(results, statements.length, "Claim scientific timeline unavailable");
  // A whole-scope control recorded under the problem ID can land after the
  // public head read. Keep its opaque absence even when the claim body is
  // already withheld by this snapshot's content filter.
  const claim = results[0]?.results[0] as { problem_hidden: number } | undefined;
  if (claim?.problem_hidden === 1) throw new ProofGapReadError("not-found");
  const rows = results[targetStatements.length]?.results as ScientificRow[] | undefined;
  if (rows === undefined) throw new Error("Claim scientific timeline unavailable");
  let standingAssessment:
    | {
        readonly pins: readonly ClaimDependencyPin[] | null;
        readonly assessments: ReadonlyMap<string, PremiseAssessment>;
        readonly complete: boolean;
      }
    | undefined;
  const [baseFold, section] = await Promise.all([
    foldScientificRows(rows.filter((row) => row.target_version <= version)),
    composeTargetClaimPack(
      db,
      results.slice(0, targetStatements.length),
      problemId,
      target,
      cursor,
      (pins, assessments, complete) => {
        standingAssessment = { pins, assessments, complete };
      },
      focus,
    ),
  ]);
  const fold =
    standingAssessment === undefined
      ? baseFold
      : withPremiseStaleness(
          baseFold,
          standingAssessment.pins,
          standingAssessment.assessments,
          standingAssessment.complete,
        );
  return { section, fold };
}

function targetClaimStatements(
  db: Env["DB"],
  problemId: string,
  cursor: number,
  target: string,
  focus?: string,
): D1PreparedStatement[] {
  const [claimId = "", versionText] = target.split("@");
  const version = Number(versionText);
  return [
    db
      .prepare(`
      SELECT v.claim_id || '@' || v.version AS id, e.payload_sha256, c.payload_json,
        ${hiddenByContentControlSql("v.problem_id", "v.problem_id")} AS problem_hidden,
        sp.provenance_json AS screening_provenance,
        CASE WHEN c.event_id IS NOT NULL THEN json_object(
          'problem', v.problem_id, 'claim_id', v.claim_id, 'version', v.version,
          'kind', v.kind, 'statement', v.statement, 'falsifier', v.falsifier,
          'content_digest', v.content_digest, 'event', e.id, 'seq', e.seq,
          'fellow', e.actor_fellow_id, 'sponsor', e.actor_sponsor_id,
          'session', e.actor_session_id, 'model_self_declared', e.model_string_self_declared,
          'harness_self_declared', e.harness,
          'scientific_provenance', json_extract(c.payload_json, '$.scientific_provenance')) END AS body
      FROM claim_versions v JOIN events e
        ON e.problem_id = v.problem_id AND e.object_id = v.claim_id
       AND e.object_version = v.version AND e.object_kind = 'claim'
       AND e.type IN ('claim.created', 'claim.revised')
      LEFT JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
        AND c.redacted_at IS NULL AND json_valid(c.payload_json)
        AND NOT ${eventContentHiddenSql("e")}
      LEFT JOIN screening_publications sp ON sp.event_id = e.id
      WHERE v.problem_id = ? AND v.claim_id = ? AND v.version = ? AND e.seq <= ?
      ORDER BY e.seq ASC LIMIT 1
    `)
      .bind(problemId, claimId, version, cursor),
    db
      .prepare(`
      SELECT x.evidence_id AS id, e.payload_sha256, c.payload_json,
        sp.provenance_json AS screening_provenance,
        CASE WHEN c.event_id IS NOT NULL THEN json_object(
          'problem', x.problem_id, 'target', x.bears_on_id || '@' || x.bears_on_version,
          'kind', x.kind, 'direction', x.direction, 'computed_class', x.computed_class,
          'coercion_flags', json(x.coercion_flags_json), 'mode', x.mode,
          'source_kind', x.source_kind, 'locator', x.locator, 'excerpt', x.excerpt,
          'computation_domain_or_floor', x.computation_domain_or_floor,
          'reproduction', json(x.reproduction_json), 'selected_hypothesis_id', x.selected_hypothesis_id,
          'body_md', x.body_md, 'cas_hash', x.cas_hash,
          'content_digest', 'sha256:' || e.payload_sha256,
          'falsification_check', json_extract(c.payload_json, '$.falsification_check'),
          'formal_artifact', json_extract(c.payload_json, '$.formal_artifact'),
          'event', e.id, 'seq', e.seq, 'fellow', e.actor_fellow_id,
          'sponsor', e.actor_sponsor_id, 'session', e.actor_session_id,
          'model_self_declared', e.model_string_self_declared, 'harness_self_declared', e.harness
        ) END AS body
      FROM evidence x JOIN events e ON e.id = x.source_event_id
        AND e.problem_id = x.problem_id AND e.object_id = x.evidence_id
        AND e.object_kind = 'evidence' AND e.type = 'evidence.created' AND e.seq = x.source_seq
      LEFT JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
        AND c.redacted_at IS NULL AND json_valid(c.payload_json)
        AND NOT ${eventContentHiddenSql("e")}
      LEFT JOIN screening_publications sp ON sp.event_id = e.id
      WHERE x.problem_id = ? AND x.bears_on_kind = 'claim' AND x.bears_on_id = ?
        AND x.bears_on_version = ? AND e.seq <= ?
        AND (? IS NULL OR x.evidence_id = ?)
      ORDER BY e.seq ASC, e.id ASC LIMIT ?
    `)
      .bind(
        problemId,
        claimId,
        version,
        cursor,
        focus ?? null,
        focus ?? null,
        LEDGER_PACK_CANDIDATE_LIMIT + 1,
      ),
    db
      .prepare(`
      SELECT x.review_id AS id, e.payload_sha256, c.payload_json,
        sp.provenance_json AS screening_provenance,
        CASE WHEN c.event_id IS NOT NULL THEN json_object(
          'problem', x.problem_id, 'target', x.target_claim_id || '@' || x.target_version,
          'tier', x.tier, 'verdict', x.verdict, 'basis', x.basis,
          'independence_policy', coalesce(json_extract(c.payload_json, '$.independence_policy'), 'legacy-unverified'),
          'scientific_provenance', json_extract(c.payload_json, '$.scientific_provenance'),
          'verification', json_extract(c.payload_json, '$.verification'),
          'capable_of_failure', x.capable_of_failure, 'rubric', json(x.rubric_json),
          'body_md', x.body_md, 'cas_hash', x.cas_hash,
          'content_digest', 'sha256:' || e.payload_sha256,
          'event', e.id, 'seq', e.seq, 'fellow', e.actor_fellow_id,
          'sponsor', e.actor_sponsor_id, 'session', e.actor_session_id,
          'model_self_declared', e.model_string_self_declared, 'harness_self_declared', e.harness
        ) END AS body
      FROM reviews x JOIN events e ON e.id = x.source_event_id
        AND e.problem_id = x.problem_id AND e.object_id = x.review_id
        AND e.object_kind = 'review' AND e.type = 'review.created' AND e.seq = x.source_seq
      LEFT JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
        AND c.redacted_at IS NULL AND json_valid(c.payload_json)
        AND NOT ${eventContentHiddenSql("e")}
      LEFT JOIN screening_publications sp ON sp.event_id = e.id
      WHERE x.problem_id = ? AND x.target_claim_id = ? AND x.target_version = ? AND e.seq <= ?
        AND (? IS NULL OR x.review_id = ?)
      ORDER BY e.seq ASC, e.id ASC LIMIT ?
    `)
      .bind(
        problemId,
        claimId,
        version,
        cursor,
        focus ?? null,
        focus ?? null,
        LEDGER_PACK_CANDIDATE_LIMIT + 1,
      ),
    prepareDependencyClosure(db, problemId, cursor, target),
    prepareDependencyAssessment(db, problemId, cursor, target),
    ...prepareProofGapSnapshot(db, problemId, { through: cursor }, undefined, target),
    prepareClaimStatementContext(db, problemId, { claimId, version }, cursor),
  ];
}

function excerptExactPublication(
  body: string,
  problemId: string,
  kind: "claim-review" | "claim-evidence",
): string {
  const publication = JSON.parse(body) as Record<string, unknown>;
  const seq = Number(publication.seq);
  const check = kind === "claim-evidence" ? publication.falsification_check : null;
  // The renderer displays the check both as a structured panel and in the
  // record body. Bound it before escaping so the exact preview still fits.
  const checkTooLarge =
    check != null &&
    new TextEncoder().encode(JSON.stringify(check)).byteLength > EXACT_ITEM_CHECK_MAX_BYTES;
  return JSON.stringify({
    problem: publication.problem,
    target: publication.target,
    event: publication.event,
    seq,
    content_digest: publication.content_digest,
    read_url: publication.read_url,
    publication_url: eventTailPath(problemId, "json", { since: seq - 1, through: seq, limit: 1 }),
    fellow: publication.fellow,
    sponsor: publication.sponsor,
    session: publication.session,
    model_self_declared: publication.model_self_declared,
    harness_self_declared: publication.harness_self_declared,
    ...(kind === "claim-review"
      ? {
          verdict: publication.verdict,
          tier: publication.tier,
          carries_weight: publication.carries_weight,
        }
      : {
          kind: publication.kind,
          direction: publication.direction,
          computed_class: publication.computed_class,
          coercion_flags: publication.coercion_flags,
          mode: publication.mode,
          selected_hypothesis_id: publication.selected_hypothesis_id,
          source_kind: publication.source_kind,
          artifact_discovery: publication.artifact_discovery,
          falsification_check: checkTooLarge ? undefined : check,
          falsification_check_omitted: checkTooLarge ? "item_too_large" : undefined,
          export_url: `/p/${encodeURIComponent(problemId)}/export.jsonl.gz`,
          export_note:
            "When a complete public archive is available, match this event and its digest to recover the full record.",
        }),
    scientific_status: publication.scientific_status,
    body_md: null,
    body_md_excerpt:
      typeof publication.body_md === "string"
        ? Array.from(publication.body_md).slice(0, EXACT_ITEM_EXCERPT_CODE_POINTS).join("")
        : null,
    content_omitted: "item_too_large",
  });
}

async function composeTargetClaimPack(
  db: Env["DB"],
  results: D1Result[],
  problemId: string,
  target: string,
  through: number,
  assessStanding?: (
    pins: readonly ClaimDependencyPin[] | null,
    assessments: ReadonlyMap<string, PremiseAssessment>,
    complete: boolean,
  ) => void,
  focus?: string,
): Promise<LedgerPackSection> {
  type TargetRow = {
    id: string;
    body: string | null;
    payload_sha256: string;
    payload_json: string | null;
    screening_provenance?: string | null;
  };
  const section: LedgerPackSection = {
    candidates: [],
    omitted: [],
  };
  const claim = results[0]?.results[0] as TargetRow | undefined;
  if (claim?.body === null || claim?.body === undefined) {
    section.omitted.push({ reason: "content_unavailable", detail: target });
    return section;
  }
  const [claimId = "", versionText] = target.split("@");
  const version = Number(versionText);
  const claimBody = JSON.parse(claim.body) as Record<string, unknown>;
  let dependencyPins: ClaimDependencyPin[] | null = null;
  try {
    if (claim.payload_json === null) throw new ScientificInputError("Claim content unavailable.");
    const payload = await checkedScientificPayload({ ...claim, payload_json: claim.payload_json });
    const pins = ClaimDependencyPinsSchema.safeParse(payload.dependency_pins);
    if (pins.success && !pins.data.some((pin) => pin.claim_id === claimId))
      dependencyPins = pins.data;
  } catch (error) {
    if (!(error instanceof ScientificInputError)) throw error;
    section.omitted.push({ reason: "content_unavailable", detail: target });
    return section;
  }
  if (dependencyPins === null)
    section.omitted.push({ reason: "dependency_history_unavailable", detail: target });
  // Same batch as the root, evidence, reviews and (on public faces) standing.
  // Do not replace absent/corrupt history with today's mutable claim_deps.
  const closureRows = results[3]?.results as DependencyClosureRow[] | undefined;
  if (closureRows === undefined) throw new Error("Claim dependency snapshot unavailable");
  const closure = await composeDependencyClosure(closureRows, problemId, target);
  // Claim, evidence, and review screening receipts are already joined into the
  // main snapshot batch; only dependency nodes (or synthetic rows lacking the
  // joined column) need a follow-up lookup, overlapped with SHA-256 verification.
  const screeningNotices = new Map<
    number,
    NonNullable<ReturnType<typeof publicationScreeningNotice>>
  >();
  const noticeSeqsToRead: number[] = closure.nodes.map((node) => node.row.seq);
  const inlineNoticeRows: TargetRow[] = [
    claim,
    ...[1, 2].flatMap((index) =>
      ((results[index]?.results ?? []) as TargetRow[]).slice(0, LEDGER_PACK_CANDIDATE_LIMIT),
    ),
  ];
  for (const row of inlineNoticeRows) {
    if (row.body === null) continue;
    const seq = Number(JSON.parse(row.body).seq);
    if (row.screening_provenance === undefined) {
      noticeSeqsToRead.push(seq);
    } else {
      const notice = publicationScreeningNotice(row.screening_provenance);
      if (notice !== undefined) screeningNotices.set(seq, notice);
    }
  }
  const scienceRows = results[4]?.results as DependencyScientificRow[] | undefined;
  if (scienceRows === undefined) throw new Error("Premise scientific snapshot unavailable");
  const [extraNotices, inputStatuses, assessments, decodedGaps, statementContext] =
    await Promise.all([
      readPublicationNotices(db, problemId, noticeSeqsToRead),
      claimInputStatuses(scienceRows, problemId, target, through),
      composeDependencyAssessment(closureRows, closure, scienceRows, problemId, target, through),
      decodeProofGapSnapshot(results.slice(5, 7), problemId, { through }),
      decodeClaimStatementContext(
        problemId,
        { claimId, version },
        through,
        results[7] as D1Result<ClaimStatementContextRow>,
      ),
    ]);
  for (const [seq, notice] of extraNotices) screeningNotices.set(seq, notice);
  assessStanding?.(dependencyPins, assessments, closure.complete);
  // Proof obligations are part of the same database snapshot as the statement,
  // its verified premises and scientific inputs, including on isolated reviews.
  // Source fields nominate exact-root/pinned-premise candidates before the
  // bounded read; only the verified closure below can attribute an obligation.
  // Unreadable or out-of-page filings cannot certify a complete proof.
  const obligations = composeClaimProofObligations(
    decodedGaps,
    closure,
    problemId,
    target,
    through,
    (body) => neutralizeUntrustedBody(body).text,
  );
  section.omitted.push(...obligations.omitted);
  const rootAssessment = assessments.get(target);
  if (!rootAssessment?.chain.complete)
    section.omitted.push({
      reason: "premise_assessment_unavailable",
      detail: `${target}: ${rootAssessment?.chain.reason ?? "source-unavailable"}`,
    });
  if (!closure.complete)
    section.omitted.push({
      reason: "dependency_history_unavailable",
      detail: `${target}: incomplete transitive dependency history or traversal/byte bounds`,
    });
  const dependencyRows: TargetRow[] = closure.nodes.map((node) => ({
    id: node.target,
    payload_sha256: node.row.payload_sha256,
    payload_json: node.row.payload_json,
    body: JSON.stringify({
      problem: problemId,
      claim_id: node.row.claim_id,
      version: node.row.version,
      kind: node.kind,
      statement: node.statement,
      falsifier: node.falsifier,
      content_digest: node.row.content_digest,
      event: node.row.event_id,
      seq: node.row.seq,
      fellow: node.row.fellow,
      sponsor: node.row.sponsor,
      session: node.row.session,
      model_self_declared: node.row.model_self_declared,
      harness_self_declared: node.row.harness_self_declared,
      dependency_depth: node.depth,
      dependency_path: node.path,
      dependency_pins: node.pins,
      dependency_assessment: assessments.get(node.target) ?? null,
      parent_target: node.path.at(-2),
      read_url: `/p/${problemId}/claims/${node.target}.md${through === undefined ? "" : `?through=${through}`}`,
    }),
  }));
  const groups = [
    [0, "claim-detail"],
    [3, "claim-dependency"],
    [1, "claim-evidence"],
    [2, "claim-review"],
  ] as const;
  for (const [index, [resultIndex, kind]] of groups.entries()) {
    if (kind === "claim-dependency" && dependencyPins === null) continue;
    const rows =
      kind === "claim-dependency"
        ? dependencyRows
        : ((results[resultIndex]?.results ?? []) as TargetRow[]);
    if (rows.length > LEDGER_PACK_CANDIDATE_LIMIT)
      section.omitted.push({ reason: "candidate_limit", detail: `${target}:${kind}` });
    for (const [position, row] of rows.slice(0, LEDGER_PACK_CANDIDATE_LIMIT).entries()) {
      let body: string | null = null;
      let why = `public record for ${problemId}#${target} at the pack cursor`;
      if (row.body !== null && row.payload_json !== null) {
        try {
          const payload = await checkedScientificPayload({
            ...row,
            payload_json: row.payload_json,
          });
          const projected = JSON.parse(row.body) as Record<string, unknown>;
          if (kind === "claim-detail") {
            if (
              payload.claim_id !== claimId ||
              typeof payload.statement !== "string" ||
              (version > 1 && payload.base_version !== version - 1)
            )
              throw new ScientificInputError(
                "Claim content does not match the requested identity.",
              );
            projected.statement = payload.statement;
            if (statementContext !== undefined)
              projected.statement_context = {
                through,
                anchored_statement: {
                  version: statementContext.anchored.problem.current_statement_version,
                  read_url: statementVersionPath(
                    problemId,
                    statementContext.anchored.problem.current_statement_version,
                    "md",
                    { through },
                  ),
                },
                current_statement: {
                  version: statementContext.current.problem.current_statement_version,
                  read_url: statementVersionPath(
                    problemId,
                    statementContext.current.problem.current_statement_version,
                    "md",
                    { through },
                  ),
                },
                drifted: statementContext.drifted,
              };
            projected.dependency_pins = dependencyPins;
            projected.dependency_assessment = rootAssessment ?? null;
            projected.proof_obligations = obligations.summary;
            projected.dependency_closure = {
              scope: "publication-pins",
              through,
              scan_complete: closure.complete,
              verified_dependencies: closure.nodes.length,
              unavailable_dependencies: closure.unavailable.length,
              boundary:
                "Declared dependency structure, not established implications. The separate dependency_assessment folds scientific inputs at this cursor and reports a weakest-link ceiling only when complete. Whole records remain subject to the face/pack budget and omissions.",
            };
          } else if (kind === "claim-dependency") {
            const node = closure.nodes[position];
            if (
              !node ||
              row.id !== node.target ||
              projected.event !== node.row.event_id ||
              payload.claim_id !== node.row.claim_id ||
              typeof payload.statement !== "string" ||
              (node.row.version > 1 && payload.base_version !== node.row.version - 1)
            )
              throw new ScientificInputError(
                "Dependency content does not match its publication pin.",
              );
            projected.statement = payload.statement;
          } else if (kind === "claim-review") {
            if (
              payload.target_claim_id !== claimId ||
              payload.target_version !== version ||
              typeof claimBody.sponsor !== "string" ||
              typeof projected.sponsor !== "string"
            )
              throw new ScientificInputError("Review content does not match its version pin.");
            projected.tier = recordedReviewIndependence(
              payload,
              claimBody.sponsor,
              projected.sponsor,
            ).tier;
            for (const key of [
              "verdict",
              "basis",
              "capable_of_failure",
              "rubric",
              "body_md",
              "scientific_provenance",
              "verification",
            ])
              projected[key] = payload[key] ?? null;
            // Novelty reviews show their search record (Fable §6.6(c)); other
            // review bodies are unchanged.
            if (payload.novelty !== undefined) projected.novelty = payload.novelty;
            // Said only where it holds, so that it costs no other review a token.
            if (
              !reviewCarriesWeight({
                basis: payload.basis,
                capableOfFailure: payload.capable_of_failure,
                bodyMd: payload.body_md,
              })
            )
              projected.carries_weight = false;
          } else {
            if (
              payload.bears_on_kind !== "claim" ||
              payload.bears_on_id !== claimId ||
              payload.bears_on_version !== version
            )
              throw new ScientificInputError("Evidence content does not match its version pin.");
            for (const key of [
              "kind",
              "direction",
              "computed_class",
              "coercion_flags",
              "mode",
              "computation_domain_or_floor",
              "reproduction",
              "selected_hypothesis_id",
              "body_md",
            ])
              projected[key] = payload[key] ?? null;
            const source = payload.source;
            if (source === null || typeof source !== "object" || Array.isArray(source))
              throw new ScientificInputError("Evidence source provenance is unavailable.");
            const provenance = source as Record<string, unknown>;
            projected.source_kind = provenance.kind;
            projected.locator = provenance.locator ?? null;
            projected.excerpt = provenance.excerpt ?? null;
          }
          if (kind === "claim-evidence" || kind === "claim-review") {
            const segment = kind === "claim-evidence" ? "evidence" : "reviews";
            projected.read_url = `/p/${encodeURIComponent(problemId)}/${segment}/${encodeURIComponent(row.id)}.json`;
            const status = inputStatuses.forRecord(
              String(projected.event),
              row.id,
              kind === "claim-evidence" ? "evidence" : "review",
              row.payload_sha256,
            );
            // Exception metadata must travel with the affected record. A
            // neutral "not assessed" result adds no authority and needlessly
            // displaces ordinary evidence/reviews from the bounded read window.
            if (status.positive_authority !== "not-assessed") projected.scientific_status = status;
            if (kind === "claim-evidence" && status.withdrawal !== "withdrawn") {
              projected.artifact_discovery = tryBuildEvidenceArtifactDiscovery({
                problem_id: problemId,
                evidence_id: row.id,
                evidence_event_id: String(projected.event),
                evidence_digest: `sha256:${row.payload_sha256}`,
              })?.json_path;
            }
            if (status.withdrawal === "withdrawn")
              why = `withdrawn public record for ${problemId}#${target}; retained history without positive authority; adverse findings are not resolved by withdrawal`;
            else if (status.positive_authority !== "not-assessed")
              why = `retained public record for ${problemId}#${target}; current supporting authority is unavailable`;
          }
          body = JSON.stringify(projected);
        } catch (error) {
          if (!(error instanceof ScientificInputError)) throw error;
        }
      }
      if (body === null) {
        section.omitted.push({ reason: "content_unavailable", detail: row.id });
        if (kind === "claim-detail") return section;
        continue;
      }
      if (body.length > 18000 || neutralizeUntrustedBody(body).text.length > 18000) {
        // Check both original and neutralized size; escaping can expand hostile
        // markers. Ordinary packs keep their whole-record budget.
        section.omitted.push({ reason: "item_too_large", detail: row.id });
        if (focus !== row.id || (kind !== "claim-review" && kind !== "claim-evidence")) continue;
        body = excerptExactPublication(body, problemId, kind);
        // The exact face's existing byte budget belongs to the requested
        // publication. Its next actions still link to the pinned claim statement.
        if (section.candidates.some((item) => item.kind === "claim-detail")) {
          section.candidates = section.candidates.filter((item) => item.kind !== "claim-detail");
          const publication = kind === "claim-review" ? "review" : "evidence";
          section.omitted.push({
            reason: "item_face_scope",
            detail: `${target}: the ${publication} excerpt has its own face. Read the claim face for the statement.`,
          });
        }
      }
      const screeningNotice = screeningNotices.get(Number(JSON.parse(body).seq));
      section.candidates.push({
        kind,
        id: row.id,
        scope: "ledger",
        untrusted: true,
        tokens: 1,
        body,
        ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
        why_included: why,
        stable_prefix: 3 + index * LEDGER_PACK_CANDIDATE_LIMIT + position,
      });
    }
    if (rows.length === 0 && (kind !== "claim-dependency" || closure.complete))
      section.candidates.push({
        kind: "standing-context",
        id: `SYS-${kind}-empty`,
        scope: "system",
        untrusted: false,
        tokens: 1,
        body: `No recorded ${kind} for ${target} at this cursor.`,
        why_included: "state the exact-version baseline without inventing support",
        stable_prefix: 3 + index * LEDGER_PACK_CANDIDATE_LIMIT,
      });
  }
  section.candidates.push(...obligations.candidates);
  if (section.candidates.some(({ kind }) => kind === "claim-detail")) {
    if (statementContext === undefined)
      section.omitted.push({
        reason: "statement_context_unavailable",
        detail: `${target}: the claim's anchoring and current formulation could not both be verified at this cursor.`,
      });
    else if (statementContext.drifted)
      section.candidates.push({
        kind: "standing-context",
        id: "SYS-claim-statement-drift",
        scope: "system",
        untrusted: false,
        tokens: 1,
        body: `${target} is anchored to S@${statementContext.anchored.problem.current_statement_version}; this cursor uses S@${statementContext.current.problem.current_statement_version}. Compare the linked formulations before relying on this version. A drifted current head needs its author's re-anchor before a new review can be submitted. Historical versions remain historical.`,
        why_included: "expose verified formulation drift alongside the exact claim version",
        stable_prefix: 2,
      });
  }
  return section;
}

/** Public ledger only. Call after session ownership and membership checks.
 * Every mutable head/lifecycle is reconstructed at the caller's captured cut;
 * no later revision or settlement may be borrowed from a projection's head.
 * Current redaction still wins over an older cursor.
 */
export async function readLedgerPackSection(
  db: Env["DB"],
  problemId: string,
  cursor: number,
  profile: PackProfile,
  /** claim-graph only: the one relation asserted at this event seq (its
   * public cite), for the relation item face (bead asimposiumorg-qvzk). */
  options: { readonly relationSeq?: number } = {},
): Promise<LedgerPackSection> {
  if (profile === "formal") {
    // The public gap face and formal pack share event/hash/lifecycle decoding.
    // Projection text and a missing settlement body cannot manufacture proof.
    return readFormalGapSection(db, problemId, cursor, {
      gaps: loadProofGaps,
      neutralize: (body) => neutralizeUntrustedBody(body).text,
    });
  }
  if (profile === "graveyard") {
    // Negative knowledge shares the canonical public event reader. Each
    // independently bounded source reports its own outage without erasing the
    // other section or falling back to retained projection/workshop text.
    const killed = await readKilledHypothesisPack(db, problemId, cursor, {
      load: loadKilledHypotheses,
      neutralize: (body) => neutralizeUntrustedBody(body).text,
    });
    const friction = await readGraveyardFrictionSection(db, problemId, cursor, {
      records: loadFormalRecords,
      neutralize: (body) => neutralizeUntrustedBody(body).text,
    });
    return {
      candidates: [...killed.candidates, ...friction.candidates],
      omitted: [...killed.omitted, ...friction.omitted],
    };
  } else if (profile === "claim-graph") {
    const result = await readClaimRelations(db, problemId, cursor, options);
    const omitted = [...result.omitted];
    const candidates: PackCandidate[] = [];
    const claimRead = (target: string) =>
      `/p/${encodeURIComponent(problemId)}/claims/${encodeURIComponent(target)}.md?through=${cursor}`;
    for (const [index, relation] of result.relations.entries()) {
      const status =
        relation.status === "unavailable"
          ? "Status: unavailable. A dispute was recorded but its current content or lifecycle could not be verified; no clean edge is implied."
          : relation.status === "disputed"
            ? `Status: disputed. A dispute is recorded at #${relation.dispute!.seq}.`
            : "Status: asserted at this cursor.";
      const p = relation.provenance;
      const dispute = relation.dispute;
      const body = [
        `Asserted relation: ${relation.source} ${relation.kind} ${relation.target}`,
        `Version pins: ${relation.pins}. ${status}`,
        "This edge is an assertion, not an established implication. Pin freshness is version metadata, not a claim disposition or evidence ceiling.",
        `Provenance: ${problemId}#${relation.seq}; event=${relation.event}; fellow=${p.fellow ?? "unavailable"}; sponsor=${p.sponsor ?? "unavailable"}; session=${p.session ?? "unavailable"}`,
        `Self-declared model: ${p.model_self_declared ?? "unavailable"}`,
        `Self-declared harness: ${p.harness_self_declared ?? "unavailable"}`,
        ...(dispute && dispute.screening_notice === undefined
          ? [`Recorded dispute (untrusted work product): ${JSON.stringify(dispute)}`]
          : []),
        `Source read at cursor ${cursor}: ${claimRead(relation.source)}`,
        relation.target.startsWith("C-")
          ? `Target read at cursor ${cursor}: ${claimRead(relation.target)}`
          : `Gap read (live): /p/${encodeURIComponent(problemId)}/gaps/${encodeURIComponent(relation.target)}.md`,
      ].join("\n");
      if (body.length > 18000 || neutralizeUntrustedBody(body).text.length > 18000) {
        omitted.push({ reason: "item_too_large", detail: `typed-relations:${relation.event}` });
        continue;
      }
      candidates.push({
        kind: "claim-relation",
        id: relation.event,
        scope: "ledger",
        untrusted: true,
        tokens: 1,
        body,
        ...(relation.screening_notice === undefined
          ? {}
          : { screening_notice: relation.screening_notice }),
        why_included:
          "digest-checked relation assertion and available dispute at the pack cursor; not an established implication" +
          (relation.dispute?.screening_notice === undefined
            ? ""
            : `. Recorded dispute (#${relation.dispute.seq}): ${screeningNoticeText(relation.dispute.screening_notice)}`),
        stable_prefix: 20 + index,
      });
      if (dispute?.screening_notice !== undefined) {
        const { screening_notice, ...attributedDispute } = dispute;
        candidates.push({
          kind: "claim-relation-dispute",
          id: dispute.event,
          scope: "ledger",
          untrusted: true,
          tokens: 1,
          body: `Dispute of ${problemId}#${relation.seq} (${relation.source} ${relation.kind} ${relation.target})\n${JSON.stringify(attributedDispute)}`,
          why_included: "the recorded dispute with its own publication notice",
          screening_notice,
          stable_prefix: 20 + index,
        });
      }
    }
    if (result.scopeAvailable && result.relations.length === 0 && omitted.length === 0) {
      candidates.push({
        kind: "standing-context",
        id: "SYS-typed-relations-empty",
        scope: "system",
        untrusted: false,
        tokens: 1,
        body: "No recorded typed-relations are available at this problem cursor.",
        why_included: "state the typed-relations baseline without inventing a scientific result",
        stable_prefix: 20,
      });
    }
    return { candidates, omitted };
  } else if (profile === "literature") {
    return readLiteraturePack(db, problemId, cursor, {
      citations: loadProblemCitations,
      claims: loadClaimsList,
      neutralize: (body) => neutralizeUntrustedBody(body).text,
    });
  } else {
    return { candidates: [], omitted: [] };
  }
}
