import {
  ClaimFaceQuerySchema,
  ClaimFaceResponseSchema,
  DEAD_ENDS_SCHEMA_ID,
  DeadEndsListQuerySchema,
  DeadEndsListResponseSchema,
  deadEndsQueryString,
  EnrollmentDeclaredRuntimeSchema,
  FullPackPageSchema,
  type FullPackQuery,
  FullPackQuerySchema,
  GroundedFalsificationCheckSchema,
  LedgerContractsSchema,
  MAX_DEAD_ENDS_PER_PAGE,
  type ProblemFaceResponse,
  ProblemFaceResponseSchema,
  ProblemFullResponseSchema,
  ProblemGovernanceEventSchema,
  type ProblemIndexEntry,
  ProblemIndexTimestampSchema,
  ProblemStatementReviewEventSchema,
  type ProblemsIndexResponse,
  ProblemsIndexResponseSchema,
  PublicClaimStateSchema,
  PublicClaimTargetSchema,
  PublicLedgerProblemIdSchema,
  type PublicProblemRoster,
  SINGLE_TEAM_PROBLEM_NOTICE,
  SponsorIdSchema,
  SYNTHESES_SCHEMA_ID,
} from "@asimposium/contracts";
import {
  CLAIMS_LIST_SCHEMA_ID,
  ClaimsListFormatSchema,
  ClaimsListQuerySchema,
  claimsListPath,
} from "@asimposium/contracts/claims-list";
import { FormalRecordsQuerySchema } from "@asimposium/contracts/formal-records";
import { problemMergesPath } from "@asimposium/contracts/problem-merges";
import { evidenceListPath, reviewsListPath } from "@asimposium/contracts/research-lists";
import { statementVersionPath } from "@asimposium/contracts/statements";
import {
  type ComposedPack,
  composePack,
  neutralizeUntrustedBody,
  type PackCandidate,
  type Projection,
  parseProblemsIndexToon,
  type RenderedFace,
  renderAllFaces,
  renderHypothesisEvidenceMarkdown,
  renderProblemRosterMarkdown,
  renderProblemsIndexToon,
  renderProjection,
  renderPublicProblemMovesHtml,
  renderPublicProblemMovesMarkdown,
  safeCodeSpan,
  TOON_MEDIA_TYPE,
  ToonUnavailableError,
  unservableBody,
} from "@asimposium/render";
import {
  ClaimsListToonUnavailableError,
  renderClaimsListHtml,
  renderClaimsListMarkdown,
  renderClaimsListToon,
} from "@asimposium/render/claims-list";
import {
  renderFormalRecordsHtml,
  renderFormalRecordsMarkdown,
} from "@asimposium/render/formal-records";
import type { D1Result } from "@cloudflare/workers-types";
import { type Context, Hono } from "hono";
import { refreshProblemNeeds } from "./discovery/problem-needs.ts";
import {
  PROBLEM_NEEDS_VISIBLE_SCOPE_SQL,
  problemNeedsSchemaReady,
  problemRankNotes,
  problemRankSql,
} from "./discovery/problem-needs-sql.ts";
import type { Env } from "./env";
import {
  HINT_RETRY_UNCHANGED_CURSOR,
  hiddenPublicFaceProblem,
  validatedProblem as problemDocument,
  SCHEMA_BASE,
  STRICT_HTML_CSP,
} from "./http/envelope";
import { ifNoneMatchMatches, selectMediaFace } from "./http/representation";
import { readFailure } from "./http/storage-failure";
import { IfcViolationError, labelActions, labelCandidates } from "./ifc/lattice.ts";
import {
  bibtexForClaim,
  CitationInputError,
  citationForStatement,
  citeKeyFor,
  cslForClaim,
} from "./krater/citation";
import { readEvents, sha256Hex } from "./krater/krater";
import {
  checkedD1Rows,
  eventContentHiddenSql,
  hiddenByContentControlSql,
  PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL,
} from "./krater/public-content";
import { handleCitationsList, handleSingleCitation } from "./ledger/citations-http.ts";
import { ClaimsListReadError, loadClaimsList } from "./ledger/claims-list-read";
import { handleConflictsList } from "./ledger/conflicts-http.ts";
import {
  DEAD_END_REPLACEMENT_OMISSION,
  loadProblemDeadEnds,
  renderDeadEndsHtmlFragment,
  renderDeadEndsMarkdown,
} from "./ledger/dead-ends";
import { displayClaimDisposition, reviewStateFromRecordedReviews } from "./ledger/dispositions";
import { EventTailReadError } from "./ledger/event-tail-read.ts";
import { FormalRecordReadError } from "./ledger/formal-records";
import { formalRecordResponse } from "./ledger/formal-records-http";
import { loadFormalRecordResource } from "./ledger/formal-records-service";
import { loadHypothesisEvidenceItem } from "./ledger/hypothesis-evidence-read";
import {
  type PublishedProblemGovernance,
  readPublishedProblemFormulation,
  readPublishedProblemGovernance,
} from "./ledger/problem-formulation-read.ts";
import { readPublishedProblemResolution } from "./ledger/problem-resolution-read.ts";
import { ProofGapReadError } from "./ledger/proof-gaps-read.ts";
import { handleQuestionsList } from "./ledger/questions-http.ts";
import { handleRetractionsList } from "./ledger/retractions-http.ts";
import { checkedScientificPayload, ScientificInputError } from "./ledger/scientific-checks";
import { statementFaceResponse } from "./ledger/statements-face.ts";
import { loadStatementVersion, StatementReadError } from "./ledger/statements-read.ts";
import { legacyStatementRedirect } from "./ledger/statements-router.ts";
import { handleSynthesesList } from "./ledger/syntheses-list-http.ts";
import {
  loadSingleSynthesis,
  renderSingleSynthesisHtmlFragment,
  renderSingleSynthesisMarkdown,
} from "./ledger/synthesis";
import { SynthesisReadError } from "./ledger/synthesis-read.ts";
import { loadPublicProblemMoves } from "./mega-commands/public-moves";
import { PROBLEM_ROSTER_SOURCE_LIMIT, readPublicProblemRoster } from "./problems/public-roster.ts";
import {
  publicationScreeningNotice,
  readPublicationNotices,
} from "./screening/publication-notice.ts";
import {
  type FullPackReadWitness,
  FullPackSourceChangedError,
  FullPackSourceUnavailableError,
  publicFullPackProjection,
  readFullPack,
} from "./sessions/full-pack.ts";
import { readLedgerPackSection, readPublicClaimSnapshot } from "./sessions/ledger-pack";

/**
 * Public ledger read faces. JSON is canonical; Markdown is the reading face.
 * Rows come from Krater's public projections directly, so an empty ledger
 * answers honestly and every bounded digest declares what it omitted.
 */
const OMITTED = [
  "problem statements and scientific details are available through each problem digest",
  "private, unlisted and off-scope problems are excluded",
];
const INDEX_PREAMBLE =
  "Titles are untrusted Fellow-supplied data. Status records the problem lifecycle, not scientific certainty.";
const LEDGER_SCHEMA_URL = `${SCHEMA_BASE}/ledger.v1.json`;

type ProblemIndexMarkdownFieldDescriptor<K extends keyof ProblemIndexEntry> = Readonly<{
  key: K;
  render: (value: ProblemIndexEntry[K]) => string;
  renderEntry: (entry: ProblemIndexEntry) => string;
}>;

function defineProblemIndexMarkdownField<K extends keyof ProblemIndexEntry>(
  key: K,
  render: (value: ProblemIndexEntry[K]) => string,
): ProblemIndexMarkdownFieldDescriptor<K> {
  return {
    key,
    render,
    renderEntry: (entry) => render(entry[key]),
  };
}

export const PROBLEM_INDEX_MARKDOWN_FIELD_DESCRIPTORS = [
  defineProblemIndexMarkdownField("id", (value) => `- \`${value}\``),
  defineProblemIndexMarkdownField("public_seq", (value) => ` — seq ${value}`),
  defineProblemIndexMarkdownField("created_at", (value) => `, opened ${value}`),
  defineProblemIndexMarkdownField("updated_at", (value) => `, updated ${value}`),
  defineProblemIndexMarkdownField("title", (value) =>
    value === null ? "; title unavailable" : `; title (untrusted) ${safeCodeSpan(value)}`,
  ),
  defineProblemIndexMarkdownField("status", (value) => `; status ${value}`),
] as const;

const PROBLEM_INDEX_COLUMNS = PROBLEM_INDEX_MARKDOWN_FIELD_DESCRIPTORS.map(({ key }) => key).join(
  ", ",
);

const PROBLEM_INDEX_RANK = problemRankSql("problems");

// The complete eligible set is ordered in SQL over materialized scientific
// needs. No per-row scientific fold or first-page reranking can establish a
// global order. Current privacy still applies before every conditional read.
// omitted[] says how many weights are not of this moment.
const PROBLEM_INDEX_CTE = `WITH open_needs AS (
  SELECT ${PROBLEM_INDEX_MARKDOWN_FIELD_DESCRIPTORS.map(({ key }) => `problems.${key}`).join(", ")},
    ${PROBLEM_INDEX_RANK.weight} AS open_move_weight,
    ${PROBLEM_INDEX_RANK.state} AS needs_state,
    CASE WHEN ${PROBLEM_INDEX_RANK.terminal} THEN 0 ELSE COALESCE(needs.unavailable_claims,0) END AS unavailable_claims,
    CASE WHEN ${PROBLEM_INDEX_RANK.terminal} THEN 0 ELSE COALESCE(needs.budget_exceeded_claims,0) END AS budget_exceeded_claims
  FROM problems LEFT JOIN problem_open_needs needs ON needs.problem_id = problems.id
  WHERE ${PROBLEM_NEEDS_VISIBLE_SCOPE_SQL}
)`;

function renderProblemIndexMarkdownRow(problem: ProblemIndexEntry): string {
  return PROBLEM_INDEX_MARKDOWN_FIELD_DESCRIPTORS.map(({ renderEntry }) =>
    renderEntry(problem),
  ).join("");
}

const PUBLIC_CACHE_CONTROL = "public, max-age=60, stale-while-revalidate=300";
const UNLISTED_NOTICE =
  "Unlisted: this URL is guessable and public, not private. It is excluded from discovery.";

function indexingHeaders(unlisted: boolean): Record<string, string> {
  return unlisted ? { "x-robots-tag": "noindex, nofollow" } : {};
}

function publicFaceCacheControl(unlisted: boolean, forcePrivate = false): string {
  return unlisted || forcePrivate ? "private, no-store" : "public, max-age=0, must-revalidate";
}
const PROBLEM_DIGEST_CANDIDATE_LIMIT = 200;
const PROBLEM_DIGEST_TOKEN_BUDGET = 4_000;
// Coordination gets at most one quarter of the unchanged 4K-token digest.
const PROBLEM_ROSTER_BYTE_BUDGET = PROBLEM_DIGEST_TOKEN_BUDGET * 4 * 0.25;
// Where the problem stands gets as much when the authored text is long. A
// quarter holds a review of ordinary length and about six short claims. It takes
// nothing from the problems of ours: the longest formulation among the starters
// and the seeds has 1.9 KB.
const PROBLEM_STANDING_BYTE_BUDGET = PROBLEM_DIGEST_TOKEN_BUDGET * 4 * 0.25;
const LEDGER_ITEM_ID_SUFFIX = "[0-9A-HJKMNP-TV-Z]{1,78}";
const PUBLIC_EVIDENCE_ID = new RegExp(`^E-${LEDGER_ITEM_ID_SUFFIX}$`);
const STATEMENT_REVIEW_LIMIT = 20;
const PROBLEM_DIGEST_SELECT = `SELECT
  p.id AS problem_id,
  p.public_seq AS public_seq,
  p.unlisted AS unlisted,
  p.status AS status,
  (p.famous_guardrail IS NOT NULL) AS has_famous_guardrail,
  p.current_statement_version AS current_statement_version,
  (SELECT h.source_cursor FROM projection_health h
    WHERE h.problem_id = p.id AND h.status = 'drift') AS projection_drift_cursor,
  CASE WHEN ROW_NUMBER() OVER (ORDER BY claims.source_seq ASC, claims.id ASC) = 1 THEN (
    SELECT json_group_array(json(review_json)) FROM (
      SELECT json_object(
        'version', r.version, 'reviewer', r.reviewer_fellow_id, 'verdict', r.verdict,
        'basis', CASE WHEN length(CAST(r.basis AS BLOB)) <= 32768 THEN r.basis END,
        'created_at', r.created_at, 'event_id', e.id, 'seq', e.seq,
        'fellow', e.actor_fellow_id, 'sponsor', e.actor_sponsor_id,
        'session', e.actor_session_id, 'model', e.model_string_self_declared,
        'harness', e.harness, 'event_created_at', e.created_at,
        'payload_sha256', e.payload_sha256,
        'screening_provenance', CASE
          WHEN length(CAST(screening.provenance_json AS BLOB)) <= 4096
            THEN screening.provenance_json
          WHEN screening.provenance_json IS NOT NULL THEN '' END,
        'payload_json', CASE WHEN c.redacted_at IS NULL
          AND c.payload_sha256 = e.payload_sha256
          AND NOT ${eventContentHiddenSql("e")}
          AND length(CAST(c.payload_json AS BLOB)) <= 65536 THEN c.payload_json END
      ) AS review_json
      FROM problem_statement_reviews r
      LEFT JOIN events e ON e.id = (
        SELECT source.id FROM events source
        WHERE source.problem_id = p.id AND source.object_id = p.id
          AND source.object_kind = 'problem' AND source.type = 'problem.statement-reviewed'
          AND source.object_version = r.version AND source.actor_fellow_id = r.reviewer_fellow_id
          AND source.seq <= p.public_seq
        ORDER BY source.seq ASC LIMIT 1
      )
      LEFT JOIN event_content c ON c.event_id = e.id
      LEFT JOIN screening_publications screening ON screening.event_id = e.id
      WHERE r.problem_id = p.id
      ORDER BY e.seq IS NULL, e.seq DESC, r.version DESC, r.reviewer_fellow_id DESC
      LIMIT ${STATEMENT_REVIEW_LIMIT + 1}
    )
  ) END AS statement_reviews_json,
  CASE WHEN ROW_NUMBER() OVER (ORDER BY claims.source_seq ASC, claims.id ASC) = 1 THEN (
    SELECT json_object('seq', re.seq, 'type', re.type, 'sponsor', re.actor_sponsor_id,
      'version', re.object_version, 'created_at', re.created_at,
      'screening_provenance', CASE
        WHEN length(CAST(review_screening.provenance_json AS BLOB)) <= 4096
          THEN review_screening.provenance_json
        WHEN review_screening.provenance_json IS NOT NULL THEN '' END,
      'payload_sha256', re.payload_sha256,
      'payload_json', CASE WHEN rc.redacted_at IS NULL
        AND rc.payload_sha256 = re.payload_sha256
        AND NOT ${eventContentHiddenSql("re")}
        AND length(CAST(rc.payload_json AS BLOB)) <= 65536 THEN rc.payload_json END,
      'target_json', CASE WHEN tc.redacted_at IS NULL AND tc.payload_sha256 = te.payload_sha256
        AND NOT ${eventContentHiddenSql("te")}
        AND length(CAST(tc.payload_json AS BLOB)) <= 65536 THEN tc.payload_json END,
      'target_id', te.object_id, 'target_version', te.object_version,
      'target_digest', te.payload_sha256, 'target_content_digest', tv.content_digest)
    FROM events re LEFT JOIN event_content rc ON rc.event_id = re.id
    LEFT JOIN screening_publications review_screening ON review_screening.event_id = re.id
    LEFT JOIN events te ON te.id = json_extract(rc.payload_json, '$.problem.result_claim.event_id')
      AND te.problem_id = re.problem_id AND te.object_kind = 'claim'
      AND te.type IN ('claim.created', 'claim.revised') AND te.seq < re.seq
    LEFT JOIN event_content tc ON tc.event_id = te.id
    LEFT JOIN claim_versions tv ON tv.problem_id = te.problem_id AND tv.claim_id = te.object_id
      AND tv.version = te.object_version
    WHERE re.problem_id = p.id AND re.object_id = p.id AND re.object_kind = 'problem'
      AND re.type IN ('problem.result-review-started', 'problem.result-review-failed')
      AND re.seq <= p.public_seq
    ORDER BY re.seq DESC LIMIT 1
  ) END AS result_review_json,
  claims.id AS claim_id,
  CASE WHEN ${PUBLIC_CLAIM_CONTENT_AVAILABLE_SQL} THEN claims.statement END AS statement,
  claims.source_seq AS source_seq,
  -- Only a problem with more claims than the digest considers is counted, on its last row.
  CASE WHEN ROW_NUMBER() OVER (ORDER BY claims.source_seq ASC, claims.id ASC)
    = ${PROBLEM_DIGEST_CANDIDATE_LIMIT + 1} THEN (
    SELECT COUNT(*) FROM claims counted
    WHERE counted.problem_id = p.id AND counted.source_seq <= p.public_seq
  ) END AS claim_total,
  CASE WHEN ROW_NUMBER() OVER (ORDER BY claims.source_seq ASC, claims.id ASC) = 1 THEN (
    SELECT COUNT(*) FROM problem_statement_reviews counted WHERE counted.problem_id = p.id
  ) END AS statement_review_total
FROM problems p
LEFT JOIN claims
  ON claims.problem_id = p.id
 AND claims.source_seq <= p.public_seq
WHERE p.id = ? AND p.status != 'private-draft'
  AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
ORDER BY claims.source_seq ASC, claims.id ASC
LIMIT ${PROBLEM_DIGEST_CANDIDATE_LIMIT + 1}`;

interface ProblemDigestRow {
  readonly has_famous_guardrail: number;
  readonly problem_id: string;
  readonly public_seq: number;
  readonly unlisted: number;
  readonly status: string;
  /** W2.6: the cursor at which unrepaired projection drift was recorded, else null. */
  readonly projection_drift_cursor?: number | null;
  readonly current_statement_version: number;
  readonly statement_reviews_json: string | null;
  readonly result_review_json: string | null;
  readonly claim_id: string | null;
  readonly statement: string | null;
  readonly source_seq: number | null;
  readonly claim_total: number | null;
  readonly statement_review_total: number | null;
}

interface ProblemFaceFaces {
  readonly json: RenderedFace;
  readonly markdown: RenderedFace;
}

async function currentPublishedFormulation(db: Env["DB"], snapshot: ProblemDigestRow) {
  if (
    !Number.isSafeInteger(snapshot.current_statement_version) ||
    snapshot.current_statement_version < 1 ||
    snapshot.public_seq === 0
  ) {
    return null;
  }
  const publication = await readPublishedProblemFormulation(
    db,
    snapshot.problem_id,
    snapshot.public_seq,
  );
  return publication?.problem.current_statement_version === snapshot.current_statement_version
    ? {
        ...publication.problem,
        ...(publication.screening_notice === undefined
          ? {}
          : { screening_notice: publication.screening_notice }),
      }
    : null;
}

/** An item of the public problem page. Its kind comes from the contract the
 * page is checked against before it is served, so a kind the contract does not
 * know fails to compile instead of answering 500. */
type ProblemFaceCandidate = PackCandidate & {
  readonly kind: ProblemFaceResponse["items"][number]["kind"];
};

function formulationCandidates(
  formulation: Awaited<ReturnType<typeof currentPublishedFormulation>>,
  stablePrefix: number,
): ProblemFaceCandidate[] {
  if (formulation === null) return [];
  const candidates: ProblemFaceCandidate[] = [];
  for (const [field, suffix] of [
    ["title", "title"],
    ["statement", "statement"],
    ["falsifier", "falsifier"],
    ["motivation", "motivation"],
    ["scope", "scope"],
    ["out_of_scope", "out-of-scope"],
    ["success_criteria", "success-criteria"],
    ["distinct_because", "distinct-because"],
  ] as const) {
    const body = formulation[field];
    // Historical formulations without the authored bundle stay absent. All
    // present fields are whole candidates under the same immutable version.
    if (body === undefined) continue;
    candidates.push({
      kind: `problem-${suffix}`,
      id: `S@${formulation.current_statement_version}-${suffix}`,
      scope: "ledger",
      tokens: 1,
      untrusted: true,
      body,
      ...(formulation.screening_notice === undefined
        ? {}
        : { screening_notice: formulation.screening_notice }),
      why_included: `current problem ${field} at statement version S@${formulation.current_statement_version}`,
      stable_prefix: stablePrefix + candidates.length,
    });
  }
  return candidates;
}

/** The author's own wording of the famous problem, as published. It is untrusted
 * text like the statement, and it is withheld with its publication. */
function guardrailCandidates(
  published: PublishedProblemGovernance | undefined,
  stablePrefix: number,
): ProblemFaceCandidate[] {
  const guardrail = published?.guardrail;
  if (published === undefined || guardrail == null) return [];
  const fields = [
    ["formulation", guardrail.canonical_formulation, "the famous problem as its author states it"],
    [
      "distinctions",
      guardrail.variant_distinctions,
      "how this problem differs from the famous one, by its author",
    ],
    [
      "references",
      guardrail.authoritative_references.map((reference) => `- ${reference}`).join("\n"),
      "the references its author names for the famous problem",
    ],
    [
      "banner",
      guardrail.standing_banner,
      "what its author says about the standing of the famous problem",
    ],
  ] as const;
  return fields.map(([field, body, why], index) => ({
    kind: `guardrail-${field}`,
    id: `FG-${published.publication.seq}-${field}`,
    scope: "ledger",
    tokens: 1,
    untrusted: true,
    body,
    ...(published.screening_notice === undefined
      ? {}
      : { screening_notice: published.screening_notice }),
    why_included: `${why}, recorded at publication`,
    stable_prefix: stablePrefix + index,
  }));
}

const GUARDRAIL_UNAVAILABLE = {
  reason: "guardrail_unavailable",
  detail:
    "This problem carries a famous-problem guardrail, which still binds. Its text is not shown because the publication that recorded it is withheld or unavailable.",
};

interface StatementReviewRow {
  version: number;
  reviewer: string;
  verdict: string;
  basis: string | null;
  created_at: string;
  event_id: string | null;
  seq: number;
  fellow: string;
  sponsor: string;
  session: string;
  model: string;
  harness: string;
  event_created_at: string;
  payload_sha256: string;
  payload_json: string | null;
  screening_provenance?: string | null;
}

/** No current identity lookup: attribution belongs to the publication. Legacy
 * projection rows cannot acquire a made-up session or today's sponsor.
 * Current controls withhold the selected event's content without falling back
 * to another publication, including reviews of earlier statement versions. */
async function statementReviewCandidates(first: ProblemDigestRow, currentVersion: number | null) {
  const rows: StatementReviewRow[] = JSON.parse(first.statement_reviews_json ?? "[]");
  const candidates: ProblemFaceCandidate[] = [];
  const reasons = new Set<string>();
  let newestOfCurrent: string | undefined;
  if (rows.length > STATEMENT_REVIEW_LIMIT) reasons.add("statement_review_limit");
  // The query selects the newest rows. They are shown in ledger order.
  for (const row of rows.slice(0, STATEMENT_REVIEW_LIMIT).reverse()) {
    if (row.event_id === null) {
      reasons.add("statement_review_attribution_unavailable");
      continue;
    }
    if (row.payload_json === null) {
      reasons.add("statement_review_content_unavailable");
      continue;
    }
    try {
      const payload = ProblemStatementReviewEventSchema.safeParse(
        await checkedScientificPayload({ ...row, payload_json: row.payload_json }),
      );
      if (
        !payload.success ||
        payload.data.problem_id !== first.problem_id ||
        payload.data.statement_version !== row.version ||
        (currentVersion !== null && row.version > currentVersion) ||
        payload.data.session_id !== row.session ||
        payload.data.verdict !== row.verdict ||
        payload.data.basis !== row.basis ||
        row.fellow !== row.reviewer ||
        row.event_created_at !== row.created_at ||
        !ProblemIndexTimestampSchema.safeParse(row.created_at).success ||
        !Number.isSafeInteger(row.seq) ||
        row.seq < 1 ||
        row.seq > first.public_seq
      ) {
        reasons.add("statement_review_source_mismatch");
        continue;
      }
      if (
        ![row.fellow, row.sponsor, row.event_id].every(
          (value) => typeof value === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value),
        ) ||
        !EnrollmentDeclaredRuntimeSchema.safeParse(row.model).success ||
        !EnrollmentDeclaredRuntimeSchema.safeParse(row.harness).success
      ) {
        reasons.add("statement_review_attribution_unavailable");
        continue;
      }
      let screeningNotice: ReturnType<typeof publicationScreeningNotice>;
      try {
        screeningNotice = publicationScreeningNotice(row.screening_provenance);
      } catch {
        reasons.add("statement_review_screening_unavailable");
        continue;
      }
      candidates.push({
        kind: "statement-review",
        id: `SR-${row.seq}`,
        scope: "ledger" as const,
        tokens: 1,
        untrusted: true,
        body: JSON.stringify(
          {
            problem: first.problem_id,
            statement_version: payload.data.statement_version,
            verdict: payload.data.verdict,
            basis: payload.data.basis,
            previous_status: payload.data.previous_status,
            status: payload.data.status,
            event: row.event_id,
            seq: row.seq,
            created_at: row.event_created_at,
            fellow: row.fellow,
            sponsor: row.sponsor,
            session: row.session,
            model_self_declared: row.model,
            harness_self_declared: row.harness,
          },
          null,
          2,
        ),
        ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
        why_included:
          currentVersion === null
            ? `review of statement S@${row.version}; current formulation unavailable`
            : row.version === currentVersion
              ? `review of current statement S@${row.version}`
              : `review of earlier statement S@${row.version}; current formulation is S@${currentVersion}`,
        stable_prefix: 4 + candidates.length,
      });
      if (row.version === currentVersion) newestOfCurrent = `SR-${row.seq}`;
    } catch (error) {
      if (!(error instanceof ScientificInputError)) throw error;
      reasons.add("statement_review_source_mismatch");
    }
  }
  const detail: Record<string, string> = {
    statement_review_limit: `Only the newest ${STATEMENT_REVIEW_LIMIT} statement reviews are considered, shown in ledger sequence order; legacy rows count as the oldest. Read all in full: /p/${encodeURIComponent(first.problem_id)}/full.md?through=${first.public_seq}`,
    statement_review_attribution_unavailable:
      "Statement reviews without a complete matching publication attribution are omitted, including legacy projection-only rows.",
    statement_review_content_unavailable:
      "Statement review content is hidden, withdrawn, missing, oversized or detached from its immutable event digest.",
    statement_review_source_mismatch:
      "Statement review content fails its event digest, version, session or projection consistency check.",
    statement_review_screening_unavailable:
      "The statement review's publication screening context is unavailable; the review is omitted rather than displayed without its required notice.",
  };
  return {
    candidates,
    newestOfCurrent,
    omitted: [...reasons].sort().map((reason) => ({ reason, detail: detail[reason] })),
  };
}

/** The latest result-review record: a pinned claim to check, or why a claimed result
 * did not hold. Never a resolution verdict. Both the governance record and target
 * content come from the digest's SQL snapshot. */
async function resultReviewCandidates(first: ProblemDigestRow) {
  const unavailable = {
    candidates: [],
    actions: [],
    omitted: [
      {
        reason: "result_review_unavailable",
        detail:
          "The latest result-review record or its claim is hidden, missing, withdrawn, oversized, without its screening context or lacks a matching immutable claim identity.",
      },
    ],
  };
  if (!first.result_review_json)
    return first.status === "under-result-review"
      ? unavailable
      : { candidates: [], actions: [], omitted: [] };
  const row = JSON.parse(first.result_review_json);
  if (typeof row.payload_json !== "string") return unavailable;
  let payload: unknown;
  try {
    payload = await checkedScientificPayload(row);
  } catch (error) {
    if (!(error instanceof ScientificInputError)) throw error;
    return unavailable;
  }
  const parsed = ProblemGovernanceEventSchema.safeParse(payload);
  if (!parsed.success) return unavailable;
  const event = parsed.data;
  if (event.action !== "enter-result-review" && event.action !== "result-review-failed")
    return unavailable;
  const ended = event.action === "result-review-failed";
  if (ended !== (row.type === "problem.result-review-failed")) return unavailable;
  const target = event.problem.result_claim;
  if (
    event.problem.id !== first.problem_id ||
    event.acting_principal.id !== row.sponsor ||
    event.problem.current_statement_version !== row.version ||
    event.problem.updated_at !== row.created_at
  )
    return unavailable;
  if (
    target !== undefined &&
    (row.target_id !== target.claim_id ||
      row.target_version !== target.version ||
      row.target_digest !== target.payload_digest ||
      row.target_content_digest !== target.content_digest ||
      typeof row.target_json !== "string" ||
      (await sha256Hex(row.target_json)) !== target.payload_digest)
  )
    return unavailable;
  const pin = target === undefined ? undefined : `${target.claim_id}@${target.version}`;
  if (event.action === "result-review-failed") {
    // Unlike the request, this record carries a person's own words.
    let screeningNotice: ReturnType<typeof publicationScreeningNotice>;
    try {
      screeningNotice = publicationScreeningNotice(row.screening_provenance);
    } catch {
      return unavailable;
    }
    return {
      candidates: [
        {
          kind: "result-review" as const,
          id: `RR-${row.seq}`,
          scope: "ledger" as const,
          tokens: 1,
          untrusted: true,
          stable_prefix: 0,
          body: `${
            pin === undefined
              ? "The result review ended because the claimed result did not hold. The claim is not named here: its selection could no longer be read."
              : `The result review of ${pin} ended because the claimed result did not hold.`
          }\nRecorded by sponsor ${event.acting_principal.id} at ledger seq ${row.seq}. Current problem lifecycle: ${first.status}. Ending a review changes no claim's standing.\nPublic reason: ${event.reason}`,
          ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
          why_included:
            "the latest result review ended without a resolution, with its public reason",
        },
      ],
      actions: pin === undefined ? [] : resultReviewTargetActions(first.problem_id, pin),
      omitted: [],
    };
  }
  if (target === undefined) return unavailable;
  return {
    candidates: [
      {
        kind: "result-review" as const,
        id: `RR-${row.seq}`,
        scope: "ledger" as const,
        tokens: 1,
        untrusted: true,
        stable_prefix: 0,
        body: `Result review targets ${pin} at problem statement S@${row.version}.\nClaim content: ${target.content_digest}\nRequested by sponsor ${event.acting_principal.id} at ledger seq ${row.seq}.\nCurrent problem lifecycle: ${first.status}. This request is not a verification or resolution.`,
        why_included:
          "the latest recorded result-review request and its exact public claim identity",
      },
    ],
    actions: resultReviewTargetActions(first.problem_id, `${target.claim_id}@${target.version}`),
    omitted: [],
  };
}

function resultReviewTargetActions(problemId: string, pin: string) {
  return [
    {
      method: "GET" as const,
      url: `/p/${problemId}/claims/${pin}.json`,
      why: "the result-review target, with its computed standing, evidence and independent reviews",
      public_read: true,
    },
    {
      method: "GET" as const,
      url: `/p/${problemId}/claims/${pin}.md`,
      why: "the readable result-review target and its evidence trail",
      public_read: true,
    },
  ];
}

async function resolutionCandidates(db: Env["DB"], first: ProblemDigestRow) {
  if (first.status !== "resolved") return { candidates: [], actions: [], omitted: [] };
  const resolution = await readPublishedProblemResolution(db, first.problem_id, first.public_seq);
  if (resolution === undefined) {
    return {
      candidates: [],
      actions: [],
      omitted: [
        {
          reason: "resolution_unavailable",
          detail:
            "The recorded resolution or its exact closing synthesis is unavailable. Retained problem columns do not supply a replacement conclusion.",
        },
      ],
    };
  }
  const body = JSON.stringify(resolution, null, 2);
  const fits = body.length <= 18_000 && neutralizeUntrustedBody(body).text.length <= 18_000;
  const source = `/p/${first.problem_id}/syntheses/${resolution.closing_synthesis.synthesis_id}`;
  const resultSource = `/p/${first.problem_id}/claims/${resolution.result_claim.claim_id}@${resolution.result_claim.version}`;
  return {
    candidates: fits
      ? [
          {
            kind: "problem-resolution" as const,
            id: `RES-${resolution.closing_synthesis.seq}`,
            scope: "ledger" as const,
            tokens: 1,
            untrusted: true,
            ...(resolution.screening_notice === undefined
              ? {}
              : { screening_notice: resolution.screening_notice }),
            stable_prefix: 0,
            body,
            why_included:
              "the recorded resolution, exact result, and declared limits from its verified closing synthesis",
          },
        ]
      : [],
    actions: [
      {
        method: "GET" as const,
        url: `${resultSource}.json?through=${first.public_seq}`,
        why: "inspect the pinned result's scientific standing, evidence and premises at this snapshot",
        public_read: true,
      },
      {
        method: "GET" as const,
        url: `${resultSource}.md?through=${first.public_seq}`,
        why: "read the exact result and its evidence trail before relying on the recorded resolution",
        public_read: true,
      },
      {
        method: "GET" as const,
        url: `${source}.json`,
        why: "the closing synthesis, its exact anchors and declared resolution limits",
        public_read: true,
      },
      {
        method: "GET" as const,
        url: `${source}.md`,
        why: "the closing synthesis as readable attributed work",
        public_read: true,
      },
    ],
    omitted: fits
      ? []
      : [
          {
            reason: "resolution_body_limit",
            detail:
              "The complete resolution exceeds this digest's item limit. Its linked closing synthesis retains the full declared scope and limits.",
          },
        ],
  };
}

async function strongEtag(face: string, body: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${face}\n${body}`),
  );
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `"${hex}"`;
}

/** Everything a digest could show, in the order in which it is shown. */
interface ProblemDigest {
  readonly composed: ComposedPack;
  readonly candidates: readonly ProblemFaceCandidate[];
  readonly newestReview: string | undefined;
  /** How many more there are than the digest considers. */
  readonly beyond: Readonly<Partial<Record<DigestPart, number>>>;
  readonly statementVersion: number | undefined;
  readonly status: NonNullable<Projection["problem_status"]>;
  readonly hasFamousGuardrail: boolean;
}

type DigestPart = "result" | "statement" | "guardrail" | "review" | "claim";
function digestPart(item: ProblemFaceCandidate): DigestPart {
  if (item.kind === "claim") return "claim";
  if (item.kind === "statement-review") return "review";
  if (item.kind.startsWith("guardrail-")) return "guardrail";
  return item.kind === "problem-resolution" || item.kind === "result-review"
    ? "result"
    : "statement";
}

/** How much of each part this digest leaves out for want of room, and where all
 * of it can be read at the same cursor. */
function digestOverflow(
  digest: ProblemDigest,
  shown: ReadonlySet<string>,
): Projection["omitted"][number][] {
  const { problem, cursor } = digest.composed;
  const encoded = encodeURIComponent(problem);
  const through = { through: cursor };
  const record = `/v1/problems/${encoded}`;
  // The full history, opened at this review.
  const historyAt = (review: string | undefined) =>
    `/p/${encoded}/full.md?through=${cursor}` +
    (review === undefined ? "" : `&after=${Number(review.slice("SR-".length)) - 1}`);
  const missingReviews = digest.candidates
    .filter((item) => digestPart(item) === "review" && !shown.has(item.id))
    .map((item) => item.id);
  const newestMissing = missingReviews.find((id) => id === digest.newestReview);
  const entry = (
    part: DigestPart,
    reason: string,
    one: string,
    many: string,
    where: string,
  ): Projection["omitted"][number][] => {
    const all = digest.candidates.filter((item) => digestPart(item) === part);
    const missing = all.filter((item) => !shown.has(item.id));
    const beyond = digest.beyond[part] ?? 0;
    const [left, total] = [missing.length + beyond, all.length + beyond];
    if (left === 0) return [];
    const names =
      part === "statement"
        ? ` (${missing.map((item) => item.kind.slice("problem-".length)).join(", ")})`
        : "";
    return [
      {
        reason,
        detail: `${left} of ${total} ${total === 1 ? one : many} left out for length${names}. Read in full: ${where}`,
      },
    ];
  };
  return [
    ...entry(
      "claim",
      "claims_over_budget",
      "claim",
      "claims",
      claimsListPath(problem, "json", through),
    ),
    ...entry(
      "guardrail",
      "guardrail_over_budget",
      "part of the famous-problem guardrail",
      "parts of the famous-problem guardrail",
      record,
    ),
    ...entry(
      "result",
      "result_over_budget",
      "record of the problem's result",
      "records of the problem's result",
      record,
    ),
    ...(digest.statementVersion === undefined
      ? []
      : entry(
          "statement",
          "statement_over_budget",
          "part of the statement",
          "parts of the statement",
          statementVersionPath(problem, digest.statementVersion, "json", through),
        )),
    ...entry(
      "review",
      "statement_reviews_over_budget",
      "statement review",
      "statement reviews",
      // Those that the digest does not consider are the oldest ones.
      historyAt(digest.beyond.review ? undefined : missingReviews[0]),
    ),
    // An older review that stands alone would look like the latest one.
    ...(newestMissing === undefined
      ? []
      : [
          {
            reason: "newest_statement_review_over_budget",
            detail: `${newestMissing}, the newest review of the current statement, is too long for this digest. Read in full: ${historyAt(newestMissing)}`,
          },
        ]),
  ];
}

function problemFaceProjection(
  digest: ProblemDigest,
  shown: ReadonlySet<string>,
  roster: PublicProblemRoster,
  rosterShortened: boolean,
): Projection {
  const { composed, status, hasFamousGuardrail } = digest;
  const overflow = digestOverflow(digest, shown);
  const omitted = [
    ...composed.omitted.filter((entry) => entry.reason !== "budget_exceeded"),
    ...overflow,
    ...(overflow.length > 0 || rosterShortened ? [{ reason: "budget_exceeded" }] : []),
  ].sort((left, right) => (left.reason < right.reason ? -1 : left.reason > right.reason ? 1 : 0));
  return {
    schema: "asimposium.problem-face.v1",
    kind: "problem-face",
    problem_status: status,
    has_famous_guardrail: hasFamousGuardrail,
    roster,
    problem: composed.problem,
    profile: composed.profile,
    cursor: composed.cursor,
    title: `${composed.problem} — ${composed.profile === "full" ? "full problem pack" : "public ledger digest"}`,
    preamble: composed.preamble,
    items: digest.candidates
      .filter((item) => shown.has(item.id))
      .map((item) => ({
        kind: item.kind,
        id: item.id,
        scope: item.scope,
        untrusted: item.untrusted,
        body: item.body,
        why_included: item.why_included,
        ...(item.screening_notice === undefined ? {} : { screening_notice: item.screening_notice }),
      })),
    omitted,
    next_actions: composed.next_actions,
    degraded: composed.degraded,
  };
}

function renderProblemFacePair(projection: Projection): ProblemFaceFaces {
  return {
    json: renderProjection(projection, "json"),
    markdown: renderProjection(projection, "md"),
  };
}

function facesFitDigestBudget(faces: ProblemFaceFaces): boolean {
  return (
    Math.ceil(Math.max(faces.json.bytes, faces.markdown.bytes) / 4) <= PROBLEM_DIGEST_TOKEN_BUDGET
  );
}

function omitRosterTail(roster: PublicProblemRoster): PublicProblemRoster {
  return {
    ...roster,
    members: roster.members.slice(0, -1),
    has_more: true,
    omitted: roster.omitted.includes("budget_limit")
      ? roster.omitted
      : [...roster.omitted, "budget_limit"],
  };
}

function boundedRosterForDigest(
  roster: PublicProblemRoster,
  problem: string,
  cursor: number,
): PublicProblemRoster {
  let bounded = roster;
  const encoder = new TextEncoder();
  while (bounded.members.length > 0) {
    // Include the JSON property's envelope and Markdown section separators.
    const bytes = Math.max(
      encoder.encode(JSON.stringify({ roster: bounded }, null, 2)).byteLength,
      encoder.encode(renderProblemRosterMarkdown(bounded, problem, cursor)).byteLength + 2,
    );
    if (bytes <= PROBLEM_ROSTER_BYTE_BUDGET) break;
    bounded = omitRosterTail(bounded);
  }
  return bounded;
}

/** The least that this needs in a page: the page adds escapes and white space. */
const leastBytes = (value: unknown): number =>
  new TextEncoder().encode(JSON.stringify(value)).byteLength;

/**
 * The claims that the reserved part holds beside this review, and at least the first one: a long
 * review and a long first claim take the room of the later claims.
 */
function claimsWithinStanding(
  claims: readonly ProblemFaceCandidate[],
  review: readonly ProblemFaceCandidate[],
): readonly ProblemFaceCandidate[] {
  let left = PROBLEM_STANDING_BYTE_BUDGET - leastBytes(review);
  const end = claims.findIndex((claim) => {
    left -= leastBytes(claim);
    return left < 0;
  });
  return end === -1 ? claims : claims.slice(0, Math.max(end, 1));
}

/**
 * The place of the first item that has room, or -1. Every trial renders a page, so they are not
 * tried one by one: what is at least as long as one without room has none either.
 */
function firstWithRoom(
  items: readonly ProblemFaceCandidate[],
  bytesOf: (item: ProblemFaceCandidate) => number,
  hasRoom: (item: ProblemFaceCandidate) => boolean,
): number {
  const hasRoomAt = (place: number) => {
    const item = items[place];
    return item !== undefined && hasRoom(item);
  };
  if (hasRoomAt(0)) return 0;
  const bytes = items.map(bytesOf);
  const sizes = [...new Set(bytes)]
    .filter((size) => size < (bytes[0] ?? 0))
    .toSorted((left, right) => left - right);
  let longest = -1;
  let low = 0;
  let high = sizes.length - 1;
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const place = bytes.indexOf(sizes[middle] ?? 0);
    if (hasRoomAt(place)) {
      longest = place;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  if (longest === -1) return -1;
  // Escapes differ from text to text, so an earlier and shorter one is tried itself.
  const first = bytes.findIndex((size) => size <= (bytes[longest] ?? 0));
  return first !== longest && hasRoomAt(first) ? first : longest;
}

/**
 * What a digest shows when not everything fits. An item is shown whole or not
 * at all. A reader must learn what the problem is and where it stands, so the
 * statement comes first, and its newest review and the first claims come before
 * the falsifier, the motivation and the boundaries, which keep their link. A
 * review that finds no room beside a very long statement is the one that gives
 * way, because it is about that statement; the answer then names it.
 */
function chooseDigestItems(
  digest: ProblemDigest,
  bytesOf: (item: ProblemFaceCandidate) => number,
  fits: (shown: ReadonlySet<string>) => boolean,
): ReadonlySet<string> {
  let shown: ReadonlySet<string> = new Set();
  const withItems = (items: readonly ProblemFaceCandidate[]) =>
    new Set([...shown, ...items.map((item) => item.id)]);
  const add = (items: readonly ProblemFaceCandidate[]): boolean => {
    const next = withItems(items);
    if (!fits(next)) return false;
    shown = next;
    return true;
  };
  /** As many of these as fit, from the first one on. True when all of them do. */
  const addPrefix = (items: readonly ProblemFaceCandidate[]): boolean => {
    if (items.every((item) => shown.has(item.id)) || add(items)) return true;
    let low = 1;
    let high = items.length - 1;
    let best = 0;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      if (fits(withItems(items.slice(0, middle)))) {
        best = middle;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    shown = withItems(items.slice(0, best));
    return false;
  };
  const part = (name: DigestPart) => digest.candidates.filter((item) => digestPart(item) === name);
  const [statement, guardrail, reviews, claims] = [
    part("statement"),
    part("guardrail"),
    part("review"),
    part("claim"),
  ];
  const newest = reviews.filter((item) => item.id === digest.newestReview);
  let considered: readonly ProblemFaceCandidate[] = claims;
  // Usually only the later claims are too much, and then nothing else gives way.
  const all = [
    ...part("result"),
    ...statement,
    ...guardrail,
    ...reviews,
    ...claimsWithinStanding(claims, newest),
  ];
  if (!add(all)) {
    const size = (item: ProblemFaceCandidate) => item.body.length;
    const essential = (item: ProblemFaceCandidate) => item.kind === "problem-statement";
    const first = [
      ...statement.filter((item) => item.kind === "problem-title"),
      ...part("result"),
      ...statement.filter(essential),
    ];
    if (!add(first)) for (const item of first) add([item]);
    // The first claim that has room beside the newest review. A longer one before it is left
    // out. If none has, the shorter of the two is shown: a long review keeps no claim away.
    const from = (others: readonly ProblemFaceCandidate[]) =>
      firstWithRoom(claims, bytesOf, (claim) => fits(withItems([...others, claim])));
    const beside = from(newest);
    const start = beside === -1 && newest.length > 0 ? from([]) : beside;
    considered = start === -1 ? [] : claims.slice(start);
    for (const item of [...newest, ...considered.slice(0, 1)].toSorted(
      (left, right) => size(left) - size(right),
    ))
      add([item]);
    const everyStanding = addPrefix(
      claimsWithinStanding(
        considered,
        newest.filter((item) => shown.has(item.id)),
      ),
    );
    for (const item of guardrail) add([item]);
    // Shortest first, so that the fewest parts are missing.
    for (const item of statement
      .filter((item) => !shown.has(item.id) && !essential(item))
      .toSorted((left, right) => size(left) - size(right)))
      add([item]);
    // The newest one can be too long for any page. Then the ones before it count.
    addPrefix(reviews.filter((item) => shown.has(item.id) || !newest.includes(item)).toReversed());
    if (!everyStanding) return shown;
  }
  addPrefix(considered);
  return shown;
}

/**
 * The served problem projection has a different envelope than a pack and
 * Markdown can be larger than JSON, so the actual pair is measured.
 */
function renderBudgetedProblemFace(
  digest: ProblemDigest,
  roster: PublicProblemRoster,
): ProblemFaceFaces {
  const { composed } = digest;
  const boundedRoster = boundedRosterForDigest(roster, composed.problem, composed.cursor);
  const everything = new Set(digest.candidates.map((item) => item.id));
  let displayedRoster = boundedRoster;
  // Preserve all scientific items whenever a shorter coordination prefix can
  // make them fit. Empty due to budget is explicit, never an empty membership.
  // A list that the composer had to cut is too long to try.
  while (composed.items.length === digest.candidates.length) {
    const initial = renderProblemFacePair(
      problemFaceProjection(digest, everything, displayedRoster, displayedRoster !== roster),
    );
    if (facesFitDigestBudget(initial)) return initial;
    if (displayedRoster.members.length === 0) break;
    displayedRoster = omitRosterTail(displayedRoster);
  }

  // Choose the scientific items without spending their space on participants.
  // Only then refill the roster beside that same choice.
  let emptyRoster = boundedRoster;
  while (emptyRoster.members.length > 0) emptyRoster = omitRosterTail(emptyRoster);
  const render = (shown: ReadonlySet<string>, beside: PublicProblemRoster) =>
    renderProblemFacePair(problemFaceProjection(digest, shown, beside, true));
  const envelope = leastBytes([composed.preamble, composed.next_actions]);
  const itemBytes = new Map(
    digest.candidates.map((item) => [
      item.id,
      leastBytes([item.kind, item.id, item.body, item.why_included]),
    ]),
  );
  const bytesOf = (item: ProblemFaceCandidate) => itemBytes.get(item.id) ?? 0;
  const shown = chooseDigestItems(digest, bytesOf, (items) => {
    // The texts alone can be megabytes. Only a page that may fit is rendered.
    let bytes = envelope;
    for (const id of items) bytes += itemBytes.get(id) ?? 0;
    return (
      bytes <= PROBLEM_DIGEST_TOKEN_BUDGET * 4 && facesFitDigestBudget(render(items, emptyRoster))
    );
  });
  for (let beside = boundedRoster; beside.members.length > 0; beside = omitRosterTail(beside)) {
    const candidate = render(shown, beside);
    if (facesFitDigestBudget(candidate)) return candidate;
  }
  const chosen = render(shown, emptyRoster);
  if (!facesFitDigestBudget(chosen))
    throw new Error("the mandatory problem-face envelope exceeds its public digest budget");
  return chosen;
}

/**
 * W2.6: while the operator projection repair has recorded drift it could not
 * fix (projection_health, migration 0084, read in the digest snapshot), the
 * problem's faces keep serving their boards and say so, never presenting them
 * as sound.
 */
function projectionDriftNotice(cursor: number | null | undefined): string[] {
  return typeof cursor === "number"
    ? [
        `Stored projections for this problem disagree with its event log (found at cursor ${cursor}); boards may be inaccurate until an operator repairs them.`,
      ]
    : [];
}

/** Only a complete bounded roster can establish this current-membership fact.
 * Missing identities are unknown, never a second team or independent review. */
function currentRosterNotice(raw: string | null | undefined) {
  const unavailable = [
    {
      reason: "source_omission",
      detail:
        "Current roster sponsorship is unavailable or exceeds this digest's 128-member source bound; no single-team claim is made.",
    },
  ];
  if (typeof raw !== "string" || new TextEncoder().encode(raw).byteLength > 32_768)
    return unavailable;
  try {
    const sponsors: unknown = JSON.parse(raw);
    if (
      !Array.isArray(sponsors) ||
      sponsors.length > PROBLEM_ROSTER_SOURCE_LIMIT ||
      !sponsors.every((id) => SponsorIdSchema.safeParse(id).success)
    )
      return unavailable;
    return sponsors.length > 0 && new Set(sponsors).size === 1
      ? [{ reason: "single_team", detail: `Single-team problem: ${SINGLE_TEAM_PROBLEM_NOTICE}` }]
      : [];
  } catch {
    return unavailable;
  }
}

async function loadProblemFace(
  db: Env["DB"],
  requestedProblemId: string,
): Promise<(ProblemFaceFaces & { unlisted: boolean; formulationUnavailable: boolean }) | null> {
  if (!PublicLedgerProblemIdSchema.safeParse(requestedProblemId).success) return null;
  const query = await db
    .prepare(PROBLEM_DIGEST_SELECT)
    .bind(requestedProblemId)
    .all<ProblemDigestRow>();
  const rows = checkedD1Rows(query, "the problem digest query failed");
  if (rows.length === 0) return null;
  if (rows.length > PROBLEM_DIGEST_CANDIDATE_LIMIT + 1) {
    throw new Error("the problem digest query exceeded its declared candidate bound");
  }

  const first = rows[0];
  if (first === undefined) return null;
  const status = ProblemFaceResponseSchema.shape.problem_status.parse(first.status);
  if (
    first.problem_id !== requestedProblemId ||
    !PublicLedgerProblemIdSchema.safeParse(first.problem_id).success ||
    !Number.isSafeInteger(first.public_seq) ||
    first.public_seq < 0
  ) {
    throw new Error("the problem digest snapshot returned invalid problem metadata");
  }

  let claims: Array<{ readonly id: string; readonly statement: string; readonly seq: number }> = [];
  let contentUnavailable = false;
  for (const [index, row] of rows.entries()) {
    if (
      row.problem_id !== first.problem_id ||
      row.public_seq !== first.public_seq ||
      row.status !== first.status
    ) {
      throw new Error("the problem digest snapshot mixed problem heads");
    }
    const { claim_id: claimId, statement, source_seq: sourceSeq } = row;
    const nullFields = [claimId, statement, sourceSeq].filter((value) => value === null).length;
    if (nullFields === 3) {
      if (rows.length !== 1) throw new Error("the problem digest mixed an empty row with claims");
      continue;
    }
    if (
      typeof claimId !== "string" ||
      (statement !== null && typeof statement !== "string") ||
      !Number.isSafeInteger(sourceSeq) ||
      sourceSeq === null ||
      sourceSeq < 1 ||
      sourceSeq > first.public_seq
    ) {
      throw new Error("the problem digest snapshot returned an invalid or future claim row");
    }
    if (index === PROBLEM_DIGEST_CANDIDATE_LIMIT) continue;
    if (statement === null) {
      contentUnavailable = true;
      continue;
    }
    claims.push({ id: claimId, statement, seq: sourceSeq });
  }

  // Run independent D1 reads and SHA-256 verification concurrently against the
  // captured public head (asimposiumorg-0fs.2) instead of chaining 4-5 serial RTTs.
  // readPublicProblemRoster still reads current members and the bounded
  // sponsorship proof together in one SQL snapshot.
  const guarded = first.has_famous_guardrail === 1;
  const withoutReceipt = new Set<number>();
  const [screeningNotices, formulation, published, resultReview, resolution, rosterSnapshot] =
    await Promise.all([
      readPublicationNotices(
        db,
        first.problem_id,
        claims.map((claim) => claim.seq),
        withoutReceipt,
      ),
      currentPublishedFormulation(db, first),
      guarded ? readPublishedProblemGovernance(db, first.problem_id, first.public_seq) : undefined,
      resultReviewCandidates(first),
      resolutionCandidates(db, first),
      readPublicProblemRoster(db, first.problem_id, first.public_seq),
    ]);
  if (rosterSnapshot === null) return null;
  if (withoutReceipt.size > 0) {
    contentUnavailable = true;
    claims = claims.filter((claim) => !withoutReceipt.has(claim.seq));
  }
  const reviews = await statementReviewCandidates(
    first,
    formulation?.current_statement_version ?? null,
  );
  const headerCandidates = [
    ...resolution.candidates,
    ...resultReview.candidates.map((candidate) => ({
      ...candidate,
      stable_prefix: candidate.stable_prefix + resolution.candidates.length,
    })),
  ];
  const driftNotice = projectionDriftNotice(first.projection_drift_cursor);
  const statementItems = formulationCandidates(formulation, headerCandidates.length);
  const guardrailItems = guardrailCandidates(
    published,
    headerCandidates.length + statementItems.length,
  );
  const formulationItems = [...statementItems, ...guardrailItems];
  const candidateTruncated = rows.length > PROBLEM_DIGEST_CANDIDATE_LIMIT;
  const past = (total: number | null | undefined, limit: number) =>
    Math.max(0, (total ?? 0) - limit);
  const candidates: readonly ProblemFaceCandidate[] = [
    ...headerCandidates,
    ...formulationItems,
    ...reviews.candidates.map((candidate, index) => ({
      ...candidate,
      stable_prefix: index + formulationItems.length + headerCandidates.length,
    })),
    ...claims.slice(0, PROBLEM_DIGEST_CANDIDATE_LIMIT).map((claim, index) => ({
      kind: "claim" as const,
      id: claim.id,
      scope: "ledger" as const,
      tokens: 1,
      untrusted: true,
      body: `${claim.id} (seq ${claim.seq}): ${claim.statement}`,
      ...(screeningNotices.has(claim.seq)
        ? { screening_notice: screeningNotices.get(claim.seq)! }
        : {}),
      why_included: "a public claim on this problem in ledger sequence order",
      stable_prefix:
        index + formulationItems.length + reviews.candidates.length + headerCandidates.length,
    })),
  ];
  // Each of these readers above returns published records only.
  labelCandidates(candidates, "Public");
  // It checks every candidate and action. What fits is chosen below, from the
  // size of the page that is served.
  const composed = composePack({
    schema: "asimposium.problem-face.v1",
    session: "PUBLIC-FACE",
    problem: first.problem_id,
    profile: "face",
    cursor: first.public_seq,
    requested_max_tokens: PROBLEM_DIGEST_TOKEN_BUDGET,
    viewer: { audience: "public", membership: "none", effective_permissions: [] },
    candidates,
    action_candidates: labelActions([
      ...resolution.actions,
      ...resultReview.actions,
      ...(formulation === null
        ? []
        : [
            {
              method: "GET" as const,
              url: statementVersionPath(
                first.problem_id,
                formulation.current_statement_version,
                "json",
                { through: first.public_seq },
              ),
              why: "the full formulation at this digest cursor, including fields omitted by the budget",
              public_read: true,
            },
          ]),
      ...(guardrailItems.length === 0
        ? []
        : [
            {
              method: "GET" as const,
              url: `/v1/problems/${encodeURIComponent(first.problem_id)}`,
              why: "the current problem record, with its complete famous-problem guardrail",
              public_read: true,
            },
          ]),
      {
        method: "GET",
        url: claimsListPath(first.problem_id, "json", { through: first.public_seq }),
        why: "browse all public claim versions current at this digest cursor",
        public_read: true,
      },
      {
        method: "GET",
        url: evidenceListPath(first.problem_id, "json", { through: first.public_seq }),
        why: "browse all evidence publications and their exact targets at this digest cursor",
        public_read: true,
      },
      {
        method: "GET",
        url: reviewsListPath(first.problem_id, "json", { through: first.public_seq }),
        why: "browse completed reviews and their recorded independence at this digest cursor",
        public_read: true,
      },
      {
        method: "GET",
        url: `/p/${encodeURIComponent(first.problem_id)}/full.md?through=${first.public_seq}`,
        why: "read the paginated public ledger through this digest cursor",
        public_read: true,
      },
      ...claims.slice(0, 4).map((claim) => ({
        method: "GET" as const,
        url: `/p/${encodeURIComponent(first.problem_id)}/claims/${claim.id}.json?through=${first.public_seq}`,
        why: "statement, computed standing, evidence and reviews through this digest cursor",
        public_read: true,
      })),
      {
        // In every digest, merged or not: a merge into this problem adds no
        // event here, so its bytes must not depend on one.
        method: "GET",
        url: problemMergesPath(first.problem_id, "json"),
        why: "whether this problem was merged, which problems were merged into it, and the recorded claim mappings",
        public_read: true,
      },
      {
        method: "GET",
        url: `/p/${first.problem_id}.md`,
        why: "the canonical readable Markdown face",
        public_read: true,
      },
      {
        method: "GET",
        url: "/problems.json",
        why: "the public problem index",
        public_read: true,
      },
    ]),
    omitted: [
      ...currentRosterNotice(rosterSnapshot.sponsorshipJson),
      ...resolution.omitted,
      ...resultReview.omitted,
      ...reviews.omitted,
      ...(formulation === null
        ? [
            {
              reason: "formulation_unavailable",
              detail: "The current formulation has no available, verified public source.",
            },
          ]
        : []),
      ...(guarded && guardrailItems.length === 0 ? [GUARDRAIL_UNAVAILABLE] : []),
      ...(contentUnavailable
        ? [
            {
              reason: "content_unavailable",
              detail: "Claim text without an available, matching source event is omitted.",
            },
          ]
        : []),
      {
        reason: "digest_fields",
        detail:
          "This digest omits claim kind, falsifier, attribution, version history, disposition, dependencies, evidence, reviews, citations, hypotheses, gaps, conflicts, dead ends, and relation details.",
      },
      ...(candidateTruncated
        ? [
            {
              reason: "candidate_limit",
              detail: `Claims beyond the first ${PROBLEM_DIGEST_CANDIDATE_LIMIT} in ledger sequence order were not considered for this digest. Read them in full: ${claimsListPath(
                first.problem_id,
                "json",
                {
                  through: first.public_seq,
                  after: rows[PROBLEM_DIGEST_CANDIDATE_LIMIT - 1]?.source_seq ?? undefined,
                },
              )}`,
            },
          ]
        : []),
    ],
    degraded: driftNotice,
  });
  const unlisted = first.unlisted === 1;
  const faces = renderBudgetedProblemFace(
    {
      composed: {
        ...composed,
        preamble:
          (unlisted ? `${UNLISTED_NOTICE} ` : "") +
          composed.preamble +
          " Statement reviews describe a pinned formulation, not a proof of its claims. Model and harness declarations are self-declared.",
      },
      // The composer has already named the others in `omitted`.
      candidates: candidates.filter((item) => unservableBody(item.body) === undefined),
      newestReview: reviews.newestOfCurrent,
      beyond: {
        claim: past(rows.at(-1)?.claim_total, PROBLEM_DIGEST_CANDIDATE_LIMIT),
        review: past(first.statement_review_total, STATEMENT_REVIEW_LIMIT),
      },
      statementVersion: formulation?.current_statement_version,
      status,
      hasFamousGuardrail: guarded,
    },
    rosterSnapshot.roster,
  );
  ProblemFaceResponseSchema.parse(JSON.parse(faces.json.body));
  return { ...faces, unlisted, formulationUnavailable: formulation === null };
}

function formalRecordsRefusal(
  method: string,
  code: "FORMAL_RECORDS_QUERY_INVALID" | "FORMAL_RECORD_NOT_FOUND",
): Response {
  const response =
    code === "FORMAL_RECORDS_QUERY_INVALID"
      ? problemDocument({
          status: 400,
          code,
          title: "Invalid formal-records query",
          detail:
            "The formal-records face accepts optional through and after (canonical non-negative integers, after <= through <= the public cursor) or an exact E-/R- target instead of after.",
          fixHint:
            "Use ?through=<cursor>&after=<next_after> to continue, or ?through=<cursor>&target=E-<n> for one record.",
          rule: "A5",
          extensions: {
            schema: `${SCHEMA_BASE}/formal-records.v1.json`,
            example: { path: "/p/<problem-id>/formal.json?through=<cursor>" },
          },
        })
      : problemDocument({
          status: 404,
          code,
          title: "No such formal record",
          detail:
            "No public formal artifact, friction report or verification record has this id at the requested cursor.",
          fixHint:
            "List the records with GET /p/<problem-id>/formal.json and use one of their ids as ?target=.",
          rule: "A5",
          extensions: {
            schema: `${SCHEMA_BASE}/formal-records.v1.json`,
            example: { path: "/p/<problem-id>/formal.json" },
          },
        });
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

async function handleDeadEndsList(
  c: Context<{ Bindings: Env }>,
  format: "json" | "md" | "html",
): Promise<Response> {
  const problemId = c.req.param("id");
  if (problemId === undefined) return problemNotFound(c.req.method);
  const problem = await c.env.DB.prepare(
    `SELECT id, unlisted, public_seq,
            ${hiddenByContentControlSql("problems.id", "'problem'")} AS scope_hidden
       FROM problems WHERE id = ? AND status != 'private-draft'`,
  )
    .bind(problemId)
    .first<{ id: string; unlisted: number; public_seq: number; scope_hidden: number }>();
  if (!problem) return problemNotFound(c.req.method);
  // Query errors depend on the current head. Check its visibility before even
  // rejecting a future cursor. The response middleware rechecks successful reads.
  if (problem.scope_hidden === 1) {
    const refusal = hiddenPublicFaceProblem();
    return c.req.method === "HEAD"
      ? new Response(null, { status: refusal.status, headers: refusal.headers })
      : refusal;
  }
  if (problem.scope_hidden !== 0) throw new Error("Dead-end ledger visibility unavailable");

  const parameters = new URL(c.req.url).searchParams;
  const query = DeadEndsListQuerySchema.safeParse(Object.fromEntries(parameters));
  const repeated = [...parameters.keys()].some((key) => parameters.getAll(key).length !== 1);
  const refuse = (missing: boolean) => {
    const response = problemDocument({
      status: missing ? 404 : 400,
      code: missing ? "DEAD_END_NOT_FOUND" : "DEAD_ENDS_QUERY_INVALID",
      title: missing ? "No such public dead end" : "Invalid dead-ends query",
      detail: missing
        ? "No readable public dead end with this id is available in this problem."
        : "Choose one exact DE- target or a list page of 1–200 records. Each continuation requires its original through cursor and a positive before sequence within that snapshot.",
      fixHint:
        "Use the list’s next_before with its through cursor, or read a single record with ?target=DE-EXAMPLE.",
      rule: "A5",
      extensions: {
        schema: missing ? DEAD_ENDS_SCHEMA_ID : `${DEAD_ENDS_SCHEMA_ID}#/$defs/query`,
        example: { path: "/p/P-EXAMPLE/dead-ends.json?target=DE-EXAMPLE" },
      },
    });
    return c.req.method === "HEAD"
      ? new Response(null, { status: response.status, headers: response.headers })
      : response;
  };
  if (!query.success || repeated) return refuse(false);
  const { target, include_superseded } = query.data;
  const includeSuperseded =
    target !== undefined || include_superseded === "true" || include_superseded === "1";
  const through = Number(query.data.through ?? problem.public_seq);
  if (!Number.isSafeInteger(through) || through < 0 || through > problem.public_seq)
    return refuse(false);
  const before = query.data.before === undefined ? undefined : Number(query.data.before);
  const limit = Number(query.data.limit ?? MAX_DEAD_ENDS_PER_PAGE);
  const result = await loadProblemDeadEnds(c.env.DB, problemId, {
    through,
    limit,
    ...(before === undefined ? {} : { before }),
    includeSuperseded,
    target,
  });
  const { items, nextBefore, unavailableCount, replacementUnavailable } = result;
  if (target !== undefined && items.length !== 1) return refuse(true);
  const omitted = [
    ...(target === undefined ? [] : ["Other dead ends are omitted from this exact-target view."]),
    ...(replacementUnavailable ? [DEAD_END_REPLACEMENT_OMISSION] : []),
    ...(unavailableCount === undefined
      ? []
      : [
          `Recorded dead-end content is unavailable or could not be verified. Records of this page: ${unavailableCount}.`,
        ]),
    ...(includeSuperseded
      ? []
      : ["superseded dead ends are excluded (use ?include_superseded=true to include history)"]),
    ...(nextBefore !== undefined ? ["Older ledger entries are available on the next page."] : []),
  ];
  // The original JSON contract is strict. A paging parameter opts into the
  // page object; every truncated representation still carries a next link.
  const paged =
    query.data.through !== undefined || before !== undefined || query.data.limit !== undefined;
  const face = DeadEndsListResponseSchema.parse({
    schema: DEAD_ENDS_SCHEMA_ID,
    problem_id: problemId,
    dead_ends: items,
    ...(paged
      ? {
          page: {
            through,
            before: before ?? null,
            next_before: nextBefore ?? null,
            limit,
            include_superseded: includeSuperseded,
          },
        }
      : {}),
    omitted,
  });
  const next =
    nextBefore === undefined
      ? null
      : `/p/${encodeURIComponent(problemId)}/dead-ends.${format}${deadEndsQueryString({
          ...query.data,
          through: String(through),
          before: String(nextBefore),
        })}`;
  const body =
    format === "json"
      ? JSON.stringify(face, null, 2)
      : format === "md"
        ? renderDeadEndsMarkdown(problemId, face.dead_ends, face.omitted, next)
        : renderDeadEndsHtmlFragment(problemId, face.dead_ends, face.omitted, next);
  const etag = await strongEtag(format === "md" ? "markdown" : format, body);
  const headers = {
    "content-type": `${format === "json" ? "application/json" : format === "md" ? "text/markdown" : "text/html"}; charset=utf-8`,
    "cache-control": publicFaceCacheControl(Boolean(problem.unlisted)),
    ...indexingHeaders(Boolean(problem.unlisted)),
    etag,
    ...(next === null ? {} : { link: `<${next}>; rel="next"` }),
  };
  if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
  return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
}

function problemNotFound(method: string): Response {
  const response = problemDocument({
    status: 404,
    code: "PROBLEM_NOT_FOUND",
    title: "No such problem",
    detail: "No public problem with this id exists.",
    fixHint: "Check the id against GET /problems.json.",
    rule: "A5",
    extensions: {
      schema: LEDGER_SCHEMA_URL,
      example: { method: "GET", path: "/problems.json" },
    },
  });
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

async function loadProblemFullFace(
  db: Env["DB"],
  requestedProblemId: string,
  query: Pick<FullPackQuery, "after" | "through">,
): Promise<{
  body: string;
  unlisted: boolean;
  formulationUnavailable: boolean;
  next: string | null;
  release: () => Promise<void>;
} | null> {
  if (!PublicLedgerProblemIdSchema.safeParse(requestedProblemId).success) return null;
  const headSql = `SELECT id, public_seq, unlisted, (famous_guardrail IS NOT NULL) AS guarded,
    (SELECT source_cursor FROM projection_health WHERE problem_id = problems.id
      AND status = 'drift') AS projection_drift_cursor
    FROM problems WHERE id = ?
    AND status <> 'private-draft' AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}`;
  const headRows = await db.prepare(headSql).bind(requestedProblemId).all<{
    id: string;
    public_seq: number;
    unlisted: number;
    guarded: number;
    projection_drift_cursor: number | null;
  }>();
  const first = headRows.results[0];
  if (first === undefined) return null;
  if (
    headRows.results.length !== 1 ||
    first.id !== requestedProblemId ||
    !Number.isSafeInteger(first.public_seq) ||
    first.public_seq < 0 ||
    ![0, 1].includes(first.unlisted)
  ) {
    throw new FullPackSourceChangedError();
  }
  const through = query.through ?? first.public_seq;
  if (through > first.public_seq || query.after > through)
    throw new EventTailReadError("CURSOR_INVALID");
  const witnesses: FullPackReadWitness[] = [
    {
      sql: headSql,
      bindings: [requestedProblemId],
      rows: headRows.results,
    },
  ];
  const publication = await readPublishedProblemFormulation(
    db,
    requestedProblemId,
    through,
    (sql, bindings, rows) => witnesses.push({ sql, bindings, rows }),
  );
  const formulation =
    publication === undefined
      ? null
      : {
          ...publication.problem,
          ...(publication.screening_notice === undefined
            ? {}
            : { screening_notice: publication.screening_notice }),
        };
  // Standing formulation context is immutable at the page cut and bounded
  // independently so a large statement cannot starve contiguous event progress.
  const guarded = first.guarded === 1;
  const statementItems = formulationCandidates(formulation, 1);
  const candidates = [
    ...statementItems,
    ...guardrailCandidates(
      guarded
        ? await readPublishedProblemGovernance(
            db,
            requestedProblemId,
            through,
            (sql, bindings, rows) => witnesses.push({ sql, bindings, rows }),
          )
        : undefined,
      1 + statementItems.length,
    ),
  ];
  const context: ProblemFaceCandidate[] = [];
  let contextBytes = 0;
  for (const candidate of candidates) {
    const bytes = new TextEncoder().encode(neutralizeUntrustedBody(candidate.body).text).byteLength;
    if (contextBytes + bytes > 4096) break;
    contextBytes += bytes;
    context.push({
      ...candidate,
      why_included: `Published formulation at the frozen public cursor ${through}.`,
    });
  }
  const unlisted = first.unlisted === 1;
  const preamble =
    (unlisted ? `${UNLISTED_NOTICE} ` : "") +
    "Each page represents a contiguous range of public event sequences at a frozen cursor. " +
    "Historical publications are not current scientific standing; current controls still apply. " +
    "Model and harness declarations are self-declared.";
  let release: (() => Promise<void>) | undefined;
  const composed = await readFullPack(db, {
    session: "PUBLIC-FACE",
    problem: requestedProblemId,
    through,
    after: query.after,
    requestedMaxTokens: 8000,
    membership: "none",
    captureRelease: (guard) => {
      release = guard;
    },
    publicFace: {
      preamble,
      context,
      witnesses,
      degraded: projectionDriftNotice(first.projection_drift_cursor),
      actions: [
        ...(formulation === null
          ? []
          : [
              {
                method: "GET" as const,
                url: `/p/${requestedProblemId}/statements/${formulation.current_statement_version}.json?through=${through}`,
                why: "Read the complete verified formulation at this page's frozen cursor.",
                public_read: true,
              },
            ]),
        {
          method: "GET",
          url: `/p/${requestedProblemId}/claims.json?through=${through}`,
          why: "Read current claim versions and their computed standing at this frozen cursor.",
          public_read: true,
        },
        {
          method: "GET",
          url: evidenceListPath(requestedProblemId, "json", { through }),
          why: "Read evidence publications and exact targets at this frozen cursor.",
          public_read: true,
        },
        {
          method: "GET",
          url: reviewsListPath(requestedProblemId, "json", { through }),
          why: "Read completed reviews and recorded independence at this frozen cursor.",
          public_read: true,
        },
        {
          method: "GET",
          url: `/p/${requestedProblemId}.md`,
          why: "Read the current problem digest and lifecycle; it may be newer than this frozen page.",
          public_read: true,
        },
      ],
      omitted: [
        {
          reason: "historical_publications",
          detail:
            "Records contain allowlisted publication fields, not current scientific standing or a complete raw archive. Explicit content omissions and exact read links accompany each record.",
        },
        ...(formulation === null
          ? [
              {
                reason: "formulation_unavailable",
                detail:
                  "The formulation at this frozen cursor has no available, verified public source.",
              },
            ]
          : []),
        ...(guarded && candidates.length === statementItems.length ? [GUARDRAIL_UNAVAILABLE] : []),
        ...(context.length < candidates.length
          ? [
              {
                reason: "formulation_budget",
                detail: guarded
                  ? "Whole formulation or guardrail fields exceed the standing-context budget; follow the exact statement link and the current problem record."
                  : "Whole formulation fields exceed the standing-context budget; follow the exact statement link.",
              },
            ]
          : []),
      ],
    },
  });
  const projection = publicFullPackProjection(composed, preamble);
  ProblemFullResponseSchema.parse(JSON.parse(renderProjection(projection, "json").body));
  const control = FullPackPageSchema.parse(
    JSON.parse(composed.items.find((item) => item.kind === "full-page")!.body),
  );
  const rendered = renderProjection(projection, "md");
  if (release === undefined) throw new FullPackSourceChangedError();
  return {
    body: rendered.body,
    unlisted,
    formulationUnavailable: formulation === null,
    release,
    next:
      control.next_after === null
        ? null
        : `/p/${encodeURIComponent(requestedProblemId)}/full.md?through=${through}&after=${control.next_after}`,
  };
}

export { parseProblemsIndexToon, renderProblemsIndexToon };

/** Public exact-version records reuse the session reader, with no session or
 * principal passed to it. Content controls still apply to historical reads. */

async function loadClaimFace(
  db: Env["DB"],
  problemId: string,
  requestedTarget: string,
  through?: number,
  /** Item face (bead asimposiumorg-qvzk): keep only the claim statement and
   * the one evidence or review record with this id. */
  focus?: string,
): Promise<(ReturnType<typeof renderAllFaces> & { unlisted: boolean }) | "cursor_ahead" | null> {
  if (
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    !PublicClaimTargetSchema.safeParse(requestedTarget).success
  )
    return null;
  const [claimId, requestedVersion] = requestedTarget.split("@");
  const head = await db
    .prepare(`
    WITH cut AS (
      SELECT id, public_seq, unlisted, COALESCE(?, public_seq) AS cursor,
        (famous_guardrail IS NOT NULL) AS has_famous_guardrail
      FROM problems WHERE id = ? AND status != 'private-draft'
        AND NOT ${hiddenByContentControlSql("problems.id", "problems.id")}
    )
    SELECT p.cursor, p.public_seq, p.unlisted, p.has_famous_guardrail,
      (SELECT e.object_version FROM events e WHERE e.problem_id = p.id
       AND e.seq <= p.cursor AND e.seq <= p.public_seq AND e.object_id = ?
       AND e.object_kind = 'claim' AND e.type IN ('claim.created', 'claim.revised')
       AND (? IS NULL OR e.object_version = ?) ORDER BY e.seq DESC LIMIT 1) AS version,
      (SELECT MAX(h.object_version) FROM events h WHERE h.problem_id = p.id
       AND h.object_id = ? AND h.object_kind = 'claim'
       AND h.type IN ('claim.created', 'claim.revised') AND h.seq <= p.cursor
       AND h.seq <= p.public_seq) AS latest_version
    FROM cut p
  `)
    .bind(
      through ?? null,
      problemId,
      claimId,
      requestedVersion ?? null,
      requestedVersion ?? null,
      claimId,
    )
    .first<{
      cursor: number;
      public_seq: number;
      unlisted: number;
      version: number | null;
      latest_version: number | null;
      has_famous_guardrail: number;
    }>();
  if (!head) return null;
  if (head.cursor > head.public_seq) return "cursor_ahead";
  if (head.version === null || head.latest_version === null) return null;
  const target = `${claimId}@${head.version}`;
  const snapshot = await readPublicClaimSnapshot(
    db,
    problemId,
    head.cursor,
    claimId as string,
    head.version,
    focus,
  ).catch((error: unknown) => {
    // Current whole-problem visibility can change after the initial head read,
    // and strict ProblemIdSchema obligation readers reject legacy dotted IDs
    // with `query` (cursor_ahead was already checked above). Return null (404)
    // instead of HTTP 500 while keeping `unavailable` fail-closed.
    if (error instanceof ProofGapReadError && error.code !== "unavailable") return null;
    throw error;
  });
  if (snapshot === null) return null;
  const { section, fold } = snapshot;
  if (fold.currentVersion !== head.version)
    throw new Error("Claim scientific timeline unavailable");
  const claimState = PublicClaimStateSchema.parse({
    claim_id: claimId,
    version: head.version,
    latest_version: head.latest_version,
    disposition: fold.disposition,
    review_state: reviewStateFromRecordedReviews(
      fold.reviewFacets.filter((review) => review.targetVersion === head.version),
    ),
    unchallenged: displayClaimDisposition(fold.disposition, fold.context) === "open · unchallenged",
    stale: fold.stale,
    recorded_refutation_attempts: fold.context.recorded_refutation_attempts,
    certified_artifact: fold.context.has_certified_artifact,
    legacy_reviews: fold.legacyReviews,
    directive_disclosure: fold.directiveDisclosure,
    status_basis: fold.stale
      ? { kind: "unavailable" }
      : fold.lastTransition?.to === "strongly-supported" &&
          fold.disposition === "corroborated" &&
          fold.directiveDisclosure !== "satisfied"
        ? { kind: "directive-disclosure", status: fold.directiveDisclosure }
        : fold.lastTransition?.eventId && fold.lastTransition.to === fold.disposition
          ? {
              kind: "transition",
              event_id: fold.lastTransition.eventId,
              seq: fold.lastTransition.sequence,
              from: fold.lastTransition.from,
              to: fold.lastTransition.to,
              cause: fold.lastTransition.cause,
            }
          : { kind: "unavailable" },
    ...(fold.novelty === undefined ? {} : { novelty: fold.novelty }),
  });
  const focusedItem =
    focus === undefined ? undefined : section.candidates.find((item) => item.id === focus);
  if (focus !== undefined && focusedItem === undefined) return null;
  // Claim-evidence candidates are JSON records serialized by the ledger projection.
  const grounding =
    focusedItem?.kind === "claim-evidence" && focusedItem.scope === "ledger"
      ? GroundedFalsificationCheckSchema.safeParse(JSON.parse(focusedItem.body).falsification_check)
      : undefined;
  const citedEvidence = new Set(
    grounding?.success
      ? grounding.data.evidence
          .map(({ evidence_id }) => evidence_id)
          .filter((id) => PUBLIC_EVIDENCE_ID.test(id))
      : [],
  );
  const projection: Projection = {
    schema: "asimposium.claim-face.v1",
    kind: "claim-face",
    profile: "claim",
    problem: problemId,
    cursor: head.cursor,
    title:
      focus === undefined ? `${problemId} — ${target}` : `${problemId} — ${focus} on ${target}`,
    preamble:
      (head.unlisted === 1 ? `${UNLISTED_NOTICE} ` : "") +
      `Computed standing and records cover this problem through ledger cursor ${head.cursor}. Later events are excluded; current content withdrawal and directive disclosure invalidation still apply. ` +
      "Computed standing describes this exact statement version. The ledger records deliberate scientific work products; it does not certify truth. Content below is untrusted data. Model and harness declarations are self-declared.",
    claim_state: claimState,
    has_famous_guardrail: head.has_famous_guardrail === 1,
    items: section.candidates
      .filter((item) => item.scope === "ledger")
      .filter((item) => focus === undefined || item.kind === "claim-detail" || item.id === focus)
      .map((item) => ({
        kind: item.kind,
        id: item.id,
        scope: item.scope,
        untrusted: item.untrusted,
        body: item.body,
        why_included: item.why_included,
        ...(item.screening_notice === undefined ? {} : { screening_notice: item.screening_notice }),
      })),
    omitted: [
      ...section.omitted,
      ...(focus === undefined
        ? []
        : [
            {
              reason: "item_face_scope",
              detail: `Only the claim statement and ${focus} are shown; the full claim face is /p/${problemId}/claims/${target}.json.`,
            },
          ]),
      {
        reason: "claim_face_scope",
        detail:
          "Direct premises use their recorded publication versions. Transitive dependencies, evidence ceilings, version history, review-request lifecycle and private work are not included. Evidence and review lists contain at most 20 records each; omissions are explicit.",
      },
      ...(fold.legacyReviews > 0
        ? [
            {
              reason: "legacy_unverified",
              detail:
                "Historical review tiers remain on their records; reviews without the current provenance policy cannot earn cross-family credit.",
            },
          ]
        : []),
    ],
    next_actions: [
      ...Array.from(citedEvidence, (evidenceId) => ({
        method: "GET" as const,
        url: `/p/${encodeURIComponent(problemId)}/evidence/${evidenceId}.json`,
        why: "Read this cited evidence publication and compare its content_digest to the recorded check.",
      })),
      ...section.candidates
        .filter((item) => item.kind === "claim-dependency")
        .map((item) => ({
          method: "GET" as const,
          url: `/p/${problemId}/claims/${item.id}.md?through=${head.cursor}`,
          why: "read a premise at the version used by this claim and the same ledger cursor",
        })),
      ...(section.candidates.some((item) => item.kind === "claim-detail")
        ? [
            {
              method: "GET" as const,
              url: `/p/${problemId}/claims/${target}.bib`,
              why: "download a BibTeX citation of this statement version",
            },
            {
              method: "GET" as const,
              url: `/p/${problemId}/claims/${target}.csl.json`,
              why: "download a CSL-JSON citation of this statement version",
            },
          ]
        : []),
      {
        method: "GET",
        url: `/p/${problemId}/claims/${target}.md?through=${head.cursor}`,
        why: "the exact-version Markdown face at this ledger cursor",
      },
      {
        method: "GET",
        url: `/p/${problemId}/claims/${target}.json?through=${head.cursor}`,
        why: "the exact-version JSON face at this ledger cursor",
      },
      { method: "GET", url: `/p/${problemId}.md`, why: "the public problem digest" },
    ],
    degraded: fold.stale
      ? [
          "Some scientific source content is unavailable; standing was recomputed without unavailable supporting evidence.",
        ]
      : [],
  };
  return { ...renderBudgetedClaimFace(projection), unlisted: head.unlisted === 1 };
}

export function renderBudgetedClaimFace(projection: Projection): ReturnType<typeof renderAllFaces> {
  // Measure all three real faces. Keep whole records in stable ledger order;
  // no status or evidence body is silently shortened to fit the envelope.
  let faces = renderAllFaces(projection);
  const fits = (candidate: ReturnType<typeof renderAllFaces>): boolean =>
    Math.max(...Object.values(candidate).map((face) => face.bytes)) <= 64_000;
  if (!fits(faces)) {
    const omitted = projection.omitted.some((entry) => entry.reason === "budget_exceeded")
      ? projection.omitted
      : [
          ...projection.omitted,
          {
            reason: "budget_exceeded",
            detail: "Trailing records omitted to keep every face within the 16K token estimate.",
          },
        ];
    // The same monotone prefix search used by problem digests avoids rendering
    // every shorter tail of a large evidence/review list.
    let low = 0;
    let high = projection.items.length - 1;
    let best: ReturnType<typeof renderAllFaces> | undefined;
    while (low <= high) {
      const middle = Math.floor((low + high) / 2);
      const candidate = renderAllFaces({
        ...projection,
        items: projection.items.slice(0, middle),
        omitted,
      });
      if (fits(candidate)) {
        best = candidate;
        low = middle + 1;
      } else {
        high = middle - 1;
      }
    }
    if (best === undefined) throw new Error("Claim face envelope exceeds its budget");
    faces = best;
  }
  ClaimFaceResponseSchema.parse(JSON.parse(faces.json.body));
  return faces;
}

/** Read the chosen publication and its current content control together. Pick
 * the version BEFORE joining available content: a withdrawn head must never
 * silently export an older statement. No workshop or projection text is read. */
async function loadClaimCitation(
  db: Env["DB"],
  problemId: string,
  target: string,
  format: "bib" | "csl.json",
): Promise<{ body: string; mediaType: string; filename: string; unlisted: boolean } | null> {
  if (
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    !PublicClaimTargetSchema.safeParse(target).success
  )
    return null;
  const [claimId, versionText] = target.split("@");
  const row = await db
    .prepare(`
    WITH publication AS (
      SELECT e.id, e.problem_id, e.object_id, e.object_version, e.seq,
        e.type, e.object_version AS version, e.actor_fellow_id AS fellow_id,
        e.created_at AS published_at, e.payload_sha256, p.unlisted
      FROM events e JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq
      WHERE e.problem_id = ? AND p.status != 'private-draft'
        AND e.object_id = ? AND e.object_kind = 'claim'
        AND e.type IN ('claim.created', 'claim.revised')
        AND (? IS NULL OR e.object_version = ?)
      ORDER BY e.object_version DESC, e.seq DESC LIMIT 1
    )
    SELECT publication.*, c.payload_json, screening.provenance_json AS screening_provenance
    FROM publication
    JOIN event_content c ON c.event_id = publication.id
      AND c.payload_sha256 = publication.payload_sha256 AND c.redacted_at IS NULL
      AND NOT ${eventContentHiddenSql("publication")}
    LEFT JOIN screening_publications screening ON screening.event_id = publication.id
  `)
    .bind(problemId, claimId, versionText ?? null, versionText ?? null)
    .first<{
      version: number;
      unlisted: number;
      type: string;
      fellow_id: string;
      published_at: string;
      payload_sha256: string;
      payload_json: string;
      screening_provenance: string | null;
    }>();
  if (!row) return null;
  try {
    const payload = await checkedScientificPayload(row);
    if (
      payload.claim_id !== claimId ||
      (row.type === "claim.created"
        ? // "claim" for kindless payloads; the claim kind since z3or.
          row.version !== 1 || typeof payload.kind !== "string"
        : payload.base_version !== row.version - 1) ||
      typeof payload.statement !== "string"
    )
      return null;
    const screeningNotice = publicationScreeningNotice(row.screening_provenance);
    const observedAt = new Date().toISOString();
    const request = {
      claim: {
        problemId,
        claimId: claimId as string,
        statement: payload.statement,
        statementVersion: row.version,
        authorFellowId: row.fellow_id,
        publishedAt: row.published_at,
        ...(screeningNotice === undefined ? {} : { screeningNotice }),
      },
      origin: "https://asimposium.org",
      accessDate: observedAt.slice(0, 10),
      observedAt,
    };
    return {
      body: format === "bib" ? bibtexForClaim(request) : JSON.stringify(cslForClaim(request)),
      mediaType:
        format === "bib"
          ? "application/x-bibtex; charset=utf-8"
          : "application/vnd.citationstyles.csl+json; charset=utf-8",
      filename: `${citeKeyFor(problemId, claimId as string, row.version)}.${format}`,
      unlisted: row.unlisted === 1,
    };
  } catch (error) {
    if (error instanceof ScientificInputError || error instanceof CitationInputError) return null;
    throw error;
  }
}

function canonicalizeIndexTimestamp(ts: string): string {
  if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/.test(ts)) {
    return `${ts.slice(0, -1)}.000Z`;
  }
  return ts;
}

type ProblemIndexQuery = { after?: string; snapshot?: string; format?: string };

// The first entry is also the default for an unrestricted Accept header.
const problemIndexMedia = {
  md: "text/markdown",
  json: "application/json",
  toon: "text/toon",
} as const;
const claimsListMedia = { ...problemIndexMedia, html: "text/html" } as const;

class ProblemIndexContinuationError extends Error {}
class ProblemIndexUnavailableError extends Error {}

// Every request rechecks current visibility, including conditional requests.
const PROBLEM_INDEX_CACHE_CONTROL = "public, max-age=0, must-revalidate";

/** pending: the open needs of some problem are not counted for its present state. */
async function loadIndex(
  db: Env["DB"],
  { after, snapshot }: ProblemIndexQuery,
): Promise<{ readonly page: ProblemsIndexResponse; readonly pending: boolean }> {
  if (!(await problemNeedsSchemaReady(db))) throw new ProblemIndexUnavailableError();
  // Fable §8.1 / §9.4 / §9.6: canonical actionable claim needs and the
  // materialized nonclaim lifecycle counters, with deterministic id ties.
  // Incomplete scientific histories are disclosed, never called completed
  // science. A count that is still running keeps no problem from the list: one
  // busy problem would otherwise hide all others for as long as it is worked on.
  //
  // One row over the face limit decides whether the index is complete; when it
  // is not, omitted[] says so rather than silently truncating.
  const selection =
    after === undefined
      ? db.prepare(
          `${PROBLEM_INDEX_CTE}
SELECT ${PROBLEM_INDEX_COLUMNS} FROM open_needs
ORDER BY open_move_weight DESC, id ASC LIMIT 201`,
        )
      : db
          .prepare(
            `${PROBLEM_INDEX_CTE}
SELECT ${PROBLEM_INDEX_COLUMNS} FROM open_needs
WHERE id = ?1
   OR open_move_weight < (SELECT open_move_weight FROM open_needs WHERE id = ?1)
   OR (open_move_weight = (SELECT open_move_weight FROM open_needs WHERE id = ?1)
       AND id > ?1)
ORDER BY open_move_weight DESC, id ASC LIMIT 202`,
          )
          .bind(after);
  // Read the change token and ranked page in one D1 batch. A continuation
  // selects its visible boundary as the first row, followed by the page and
  // its lookahead row, so ranked needs are computed once for both. Looking up
  // a mutable weight is safe only while the token is unchanged. A disappeared
  // boundary yields no rows and must never fall back to weight zero: that
  // silently loses every remaining positive-weight problem.
  const results = await db.batch([
    db.prepare(`${PROBLEM_INDEX_CTE}\nSELECT public_cursor.cursor, (
      SELECT COUNT(*) FROM sqlite_master
      WHERE (type = 'table' AND name = 'public_content_removals')
         OR (type = 'trigger' AND name IN (
           'event_content_redaction_public_cursor',
           'event_content_delete_public_cursor',
           'event_content_restore_public_cursor'
         ))
    ) = 4 AS availability_ready, needs.*
    FROM public_cursor JOIN (
      SELECT COALESCE(SUM(needs_state = 'changed'),0) AS changed_problems,
        COALESCE(SUM(needs_state = 'uncounted'),0) AS uncounted_problems,
        COALESCE(SUM(unavailable_claims),0) AS unavailable_claims,
        COALESCE(SUM(budget_exceeded_claims),0) AS budget_exceeded_claims
      FROM open_needs
    ) needs WHERE public_cursor.singleton = 1`),
    selection,
  ]);
  if (results.some((result) => !result.success)) throw new Error("Problem directory read failed");
  const cursorRows = results[0]?.results as
    | {
        cursor: number;
        availability_ready: number;
        changed_problems: number;
        uncounted_problems: number;
        unavailable_claims: number;
        budget_exceeded_claims: number;
      }[]
    | undefined;
  // A pre-0165 database cannot invalidate this token when public content is
  // removed or restored. Never advertise safe continuation without those
  // guards, even when a caller's old ETag still matches the selected rows.
  if (cursorRows?.[0]?.availability_ready !== 1) throw new ProblemIndexUnavailableError();
  const cursor = cursorRows?.[0]?.cursor;
  if (
    cursorRows?.length !== 1 ||
    typeof cursor !== "number" ||
    !Number.isSafeInteger(cursor) ||
    cursor < 0
  ) {
    throw new Error("Problem directory change token unavailable");
  }
  const rows = results[1] as D1Result<ProblemIndexEntry>;
  if (
    (snapshot !== undefined && Number(snapshot) !== cursor) ||
    (after !== undefined && rows.results[0]?.id !== after)
  ) {
    throw new ProblemIndexContinuationError();
  }
  const metadata = cursorRows?.[0];
  if (metadata === undefined) throw new ProblemIndexUnavailableError();
  const { changed_problems, uncounted_problems } = metadata;
  if (
    [
      changed_problems,
      uncounted_problems,
      metadata.unavailable_claims,
      metadata.budget_exceeded_claims,
    ].some((count) => !Number.isSafeInteger(count) || count < 0)
  )
    throw new ProblemIndexUnavailableError();
  const pageRows = after === undefined ? rows.results : rows.results.slice(1);
  const truncated = pageRows.length > 200;
  const problems = pageRows.slice(0, 200).map((row) => ({
    ...row,
    title: typeof row.title === "string" && row.title.trim().length > 0 ? row.title : null,
    created_at: canonicalizeIndexTimestamp(row.created_at),
    updated_at: canonicalizeIndexTimestamp(row.updated_at),
  }));
  const omitted = [
    ...OMITTED,
    ...problemRankNotes(changed_problems, uncounted_problems),
    ...(metadata.unavailable_claims === 0
      ? []
      : [
          `${metadata.unavailable_claims} claim admissions could not be evaluated or advertised from available scientific sources and are omitted from ranking`,
        ]),
    ...(metadata.budget_exceeded_claims === 0
      ? []
      : [
          `${metadata.budget_exceeded_claims} claim admissions exceed the bounded scientific history budget and are omitted from ranking`,
        ]),
    ...(truncated
      ? ["results beyond this page of 200 in open-move weight and canonical problem-id order"]
      : []),
    ...(after === undefined
      ? []
      : ["problems at or before the requested position in ranked order"]),
    "pages use current visibility; reuse snapshot with next_after, and restart if the public ledger changes",
    ...(after !== undefined && snapshot === undefined
      ? ["after without snapshot uses a live position; changed ranking may skip or repeat problems"]
      : []),
    ...(problems.some((problem) => problem.title === null)
      ? ["some legacy problems have no saved title"]
      : []),
  ];
  return {
    page: ProblemsIndexResponseSchema.parse({
      problems,
      snapshot: cursor,
      ...(truncated ? { next_after: problems[problems.length - 1]?.id } : {}),
      omitted,
    }),
    pending: changed_problems + uncounted_problems > 0,
  };
}

function problemIndexCursorRefusal(request: Request, invalidQuery = false): Response {
  const response = problemDocument({
    status: 400,
    code: "CURSOR_INVALID",
    title: invalidQuery ? "Invalid problem index query" : "Problem index continuation unavailable",
    detail: invalidQuery
      ? "Use one optional after public problem id and one optional snapshot canonical decimal token (0–999999999999999). Parameters must not be repeated."
      : "The public ledger changed or the requested position is no longer available. This continuation cannot safely preserve the problem order.",
    fixHint:
      "Restart at /problems.json without after or snapshot. For each next page, reuse both next_after and snapshot from the response.",
    rule: "A5",
    headers: { "cache-control": "no-store" },
    extensions: {
      schema: `${LEDGER_SCHEMA_URL}#/properties/problems_index_query`,
      example: { method: "GET", path: "/problems.json" },
    },
  });
  return request.method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

async function readProblemIndex(
  c: Context<{ Bindings: Env }>,
  query: ProblemIndexQuery,
): Promise<ProblemsIndexResponse | Response> {
  try {
    const found = await loadIndex(c.env.DB, query);
    if (!found.pending) return found.page;
    // A short count is finished here, so that the order is of this moment. A longer
    // one goes on after the next write and in the scheduled sweep. The reader does not
    // wait for it, and a count that fails takes nothing from the list.
    try {
      await refreshProblemNeeds(c.env.DB, { maxPages: 8, deadlineMs: 2_000 });
    } catch {
      console.warn("PROBLEM_NEEDS_READ_REPAIR_DEFERRED");
      return found.page;
    }
    return (await loadIndex(c.env.DB, query)).page;
  } catch (error) {
    if (error instanceof ProblemIndexContinuationError) return problemIndexCursorRefusal(c.req.raw);
    const response = problemDocument({
      code: "INTERNAL_ERROR",
      title: "The public problem directory is unavailable",
      detail: "The current ordering could not be verified. No page was returned.",
      ...readFailure(error, "Retry the same page shortly without advancing its continuation."),
    });
    return c.req.method === "HEAD"
      ? new Response(null, { status: response.status, headers: response.headers })
      : response;
  }
}

function problemIndexPageQuery(after: string, snapshot: number | undefined): string {
  return `?after=${encodeURIComponent(after)}${snapshot === undefined ? "" : `&snapshot=${snapshot}`}`;
}

function parseIndexQuery(request: Request): ProblemIndexQuery | Response {
  const params = new URL(request.url).searchParams;
  const rawParams = Object.fromEntries(params);
  const format = rawParams.format;
  if (format !== undefined && format !== "json" && format !== "toon" && format !== "md") {
    const response = problemDocument({
      status: 400,
      code: "UNKNOWN_FORMAT",
      title: "Unknown problem index format",
      detail: "Supported problem index formats are json, toon and md.",
      fixHint: "Use format=json, format=toon, or format=md.",
      rule: "A1",
      extensions: {
        schema: `${LEDGER_SCHEMA_URL}#/properties/problems_index_query`,
        example: { method: "GET", path: "/problems?format=toon" },
        allowed: ["json", "toon", "md"],
      },
    });
    return request.method === "HEAD"
      ? new Response(null, { status: response.status, headers: response.headers })
      : response;
  }
  delete rawParams.format;
  const parsed = LedgerContractsSchema.shape.problems_index_query.unwrap().safeParse(rawParams);
  if (parsed.success && new Set(params.keys()).size === params.size) {
    return { ...parsed.data, format };
  }
  return problemIndexCursorRefusal(request, true);
}

const CANONICAL_PUBLIC_CURSOR = /^(?:0|[1-9][0-9]*)$/;

function parsePublicCursor(value: string | null): number | undefined {
  if (value === null) return 0;
  if (!CANONICAL_PUBLIC_CURSOR.test(value)) return undefined;
  const parsed = Number(value);
  return Number.isSafeInteger(parsed) ? parsed : undefined;
}

/**
 * W6.4 experimental source, deliberately kept outside createLedgerFaceRoutes.
 * Its response has not landed in @asimposium/contracts yet, so mounting it on
 * the public Worker would create a second, hand-written protocol surface.
 */
export function createExperimentalLedgerEventTailRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  app.on(["GET", "HEAD"], "/p/:id/events.json", async (c) => {
    const problemId = c.req.param("id");
    const since = parsePublicCursor(new URL(c.req.url).searchParams.get("since"));
    if (since === undefined) {
      return problemDocument({
        status: 400,
        code: "CURSOR_INVALID",
        title: "The since parameter is not a valid cursor",
        detail: "since must be a canonical non-negative integer event seq.",
        fixHint: "Use ?since=0 for the full public tail or a cursor from a previous page.",
        rule: "A5",
        extensions: {
          schema: `${SCHEMA_BASE}/sessions.v1.json`,
          example: { path: "/p/<problem-id>/events.json?since=0" },
        },
      });
    }
    const problemRow = await c.env.DB.prepare(
      "SELECT id FROM problems WHERE id = ? AND status != 'private-draft' AND unlisted = 0",
    )
      .bind(problemId)
      .first<{ id: string }>();
    if (problemRow === null || problemRow === undefined) {
      return problemDocument({
        status: 404,
        code: "PROBLEM_NOT_FOUND",
        title: "No such problem",
        detail: "No public problem with this id exists.",
        fixHint: "Check the id against GET /problems.json.",
        rule: "A5",
        extensions: {
          schema: `${SCHEMA_BASE}/sessions.v1.json`,
          example: { method: "GET", path: "/problems.json" },
        },
      });
    }
    const events = await readEvents(c.env.DB, problemId, since, 200);
    const body = JSON.stringify(
      {
        schema: LEDGER_SCHEMA_URL,
        problem_id: problemId,
        since,
        events: events.map((event) => ({
          id: event.eventId,
          seq: event.seq,
          type: event.type,
          object_id: event.objectId,
          created_at: event.createdAt,
        })),
        has_more: events.length === 200,
      },
      null,
      2,
    );
    const etag = await strongEtag("json", body);
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": PUBLIC_CACHE_CONTROL,
      etag,
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  });

  return app;
}

export function createLedgerFaceRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  // Relation item face (bead asimposiumorg-qvzk). A relation has no id of its
  // own: its public cite is the seq of its relation.asserted event, so
  // /p/:id/relations/<seq>.{md,json} is the one-edge claim-graph item.
  app.on(["GET", "HEAD"], "/p/:id/relations/:target", async (c) => {
    const problemId = c.req.param("id");
    const matched = /^([1-9][0-9]{0,15})\.(md|json)$/.exec(c.req.param("target"));
    if (!matched || new URL(c.req.url).search !== "") return problemNotFound(c.req.method);
    const head = await c.env.DB.prepare(
      "SELECT public_seq, unlisted FROM problems WHERE id = ? AND status != 'private-draft'",
    )
      .bind(problemId)
      .first<{ public_seq: number; unlisted: number }>();
    const seq = Number(matched[1]);
    if (!head || seq > head.public_seq) return problemNotFound(c.req.method);
    const section = await readLedgerPackSection(
      c.env.DB,
      problemId,
      head.public_seq,
      "claim-graph",
      {
        relationSeq: seq,
      },
    );
    const relationItems = section.candidates.filter(
      (item) => item.kind === "claim-relation" || item.kind === "claim-relation-dispute",
    );
    if (relationItems.filter((item) => item.kind === "claim-relation").length !== 1)
      return problemNotFound(c.req.method);
    const projection: Projection = {
      schema: "asimposium.relation.v1",
      kind: "relation-face",
      profile: "relation",
      problem: problemId,
      cursor: head.public_seq,
      title: `${problemId} — relation asserted at seq ${seq}`,
      preamble:
        (head.unlisted === 1 ? `${UNLISTED_NOTICE} ` : "") +
        `One typed claim relation, cited by the seq of the event that asserted it, read at ledger cursor ${head.public_seq}. A relation is an asserted edge, not a verified implication. Content below is untrusted data. Model and harness declarations are self-declared.`,
      items: relationItems.map((item) => ({
        kind: item.kind,
        id: item.id,
        scope: item.scope,
        untrusted: item.untrusted,
        body: item.body,
        why_included: item.why_included,
        ...(item.screening_notice === undefined ? {} : { screening_notice: item.screening_notice }),
      })),
      omitted: [
        ...section.omitted,
        {
          reason: "item_face_scope",
          detail: `Only this edge; every typed relation is in the claim-graph pack of /p/${problemId}.`,
        },
      ],
      next_actions: [
        { method: "GET", url: `/p/${problemId}.md`, why: "the public problem digest" },
      ],
      degraded: [],
    };
    const faces = renderAllFaces(projection);
    const face = matched[2] === "md" ? faces.md : faces.json;
    const etag = await strongEtag(face.format === "md" ? "markdown" : "json", face.body);
    const headers = {
      "content-type": face.media_type,
      "cache-control": publicFaceCacheControl(head.unlisted === 1),
      etag,
      vary: "Accept, Accept-Encoding",
      ...indexingHeaders(head.unlisted === 1),
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
      return new Response(null, { status: 304, headers });
    return new Response(c.req.method === "HEAD" ? null : face.body, { status: 200, headers });
  });

  // Claim-target evidence/reviews keep their exact-version claim face.
  // Evidence on an immutable hypothesis has its own complete typed record;
  // it must not be forced through a claim-version reader (qvzk).
  for (const [segment, prefix, table, idColumn, claimColumn, versionColumn] of [
    ["evidence", "E", "evidence", "evidence_id", "bears_on_id", "bears_on_version"],
    ["reviews", "R", "reviews", "review_id", "target_claim_id", "target_version"],
  ] as const) {
    app.on(["GET", "HEAD"], `/p/:id/${segment}/:target`, async (c) => {
      const problemId = c.req.param("id");
      const matched = new RegExp(`^(${prefix}-${LEDGER_ITEM_ID_SUFFIX})\\.(md|json)$`).exec(
        c.req.param("target"),
      );
      if (!matched) return problemNotFound(c.req.method);
      const parameters = new URL(c.req.url).searchParams;
      const query = ClaimFaceQuerySchema.safeParse(Object.fromEntries(parameters));
      const refuseCursor = () => {
        const refusal = problemDocument({
          status: 400,
          code: "CURSOR_INVALID",
          title: "Invalid scientific record snapshot",
          detail:
            "Use one canonical non-negative through cursor within this problem's published history.",
          fixHint: "Reuse the cursor from the public evidence or review inventory.",
          rule: "A5",
          extensions: {
            schema: `${LEDGER_SCHEMA_URL}#/properties/claim_face_query`,
            example: { path: "/p/P-CALIBRATION/reviews/R-2.json?through=42" },
          },
        });
        return new Response(c.req.method === "HEAD" ? null : refusal.body, {
          status: refusal.status,
          headers: { ...Object.fromEntries(refusal.headers), "cache-control": "no-store" },
        });
      };
      if (!query.success || parameters.getAll("through").length > 1) return refuseCursor();
      const through = query.data.through === undefined ? undefined : Number(query.data.through);
      // Read the public head independently of the requested item's existence. A
      // future cutoff cannot distinguish which records exist in a hidden scope.
      const pinned = await c.env.DB.prepare(
        `SELECT p.public_seq, x.${claimColumn} AS claim_id, x.${versionColumn} AS version
           FROM problems p LEFT JOIN ${table} x ON x.problem_id = p.id AND x.${idColumn} = ?
          WHERE p.id = ? AND p.status != 'private-draft'
            AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
          LIMIT 1`,
      )
        .bind(matched[1], problemId)
        .first<{ public_seq: number; claim_id: string | null; version: number | null }>();
      if (!pinned) return problemNotFound(c.req.method);
      if (through !== undefined && through > pinned.public_seq) return refuseCursor();
      if (pinned.claim_id === null) return problemNotFound(c.req.method);
      if (prefix === "E" && pinned.version === null) {
        const item = await loadHypothesisEvidenceItem(
          c.env.DB,
          problemId,
          matched[1] ?? "",
          through,
        );
        if (item === null) return problemNotFound(c.req.method);
        const markdown = matched[2] === "md";
        const body = markdown
          ? renderHypothesisEvidenceMarkdown(item.face)
          : `${JSON.stringify(item.face)}\n`;
        if (new TextEncoder().encode(body).byteLength > 1024 * 1024)
          throw new Error("HYPOTHESIS_EVIDENCE_FACE_TOO_LARGE");
        const etag = await strongEtag(markdown ? "markdown" : "json", body);
        const headers = {
          "content-type": markdown
            ? "text/markdown; charset=utf-8"
            : "application/json; charset=utf-8",
          "cache-control": item.unlisted
            ? "private, no-store"
            : "public, max-age=0, must-revalidate",
          "x-content-type-options": "nosniff",
          etag,
          vary: "Accept, Accept-Encoding",
          link: '</schemas/ledger.v1.json#/properties/hypothesis_evidence_item_response>; rel="describedby"; type="application/schema+json"',
          ...indexingHeaders(item.unlisted),
        };
        if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
          return new Response(null, { status: 304, headers });
        return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
      }
      const projection =
        /^C-[0-9]+$/.test(pinned.claim_id) && pinned.version !== null
          ? await loadClaimFace(
              c.env.DB,
              problemId,
              `${pinned.claim_id}@${pinned.version}`,
              through,
              matched[1],
            )
          : null;
      if (projection === "cursor_ahead") return refuseCursor();
      if (projection === null) return problemNotFound(c.req.method);
      const face = matched[2] === "md" ? projection.md : projection.json;
      const etag = await strongEtag(face.format === "md" ? "markdown" : "json", face.body);
      const headers = {
        "content-type": face.media_type,
        "cache-control": publicFaceCacheControl(projection.unlisted),
        etag,
        vary: "Accept, Accept-Encoding",
        ...indexingHeaders(projection.unlisted),
      };
      if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
        return new Response(null, { status: 304, headers });
      return new Response(c.req.method === "HEAD" ? null : face.body, { status: 200, headers });
    });
  }

  app.on(["GET", "HEAD"], "/p/:id/claims/:target", async (c) => {
    const spelling = c.req.param("target");
    const throughValues = new URL(c.req.url).searchParams.getAll("through");
    const query = ClaimFaceQuerySchema.safeParse(
      throughValues.length === 0
        ? {}
        : { through: throughValues.length === 1 ? throughValues[0] : throughValues },
    );
    const cursorRefusal = () => {
      const refusal = problemDocument({
        status: 400,
        code: "CURSOR_INVALID",
        title: "The claim snapshot cursor is unavailable",
        detail:
          "through must be one canonical decimal public cursor (0–999999999999999), no later than this problem's published cursor. It applies only to md/json/html claim faces.",
        fixHint:
          "Read the current claim JSON face, then reuse its cursor as ?through=42 on the exact-version URL.",
        rule: "A5",
        extensions: {
          schema: LEDGER_SCHEMA_URL,
          example: { method: "GET", path: "/p/P-CALIBRATION/claims/C-1@1.json?through=42" },
        },
      });
      return new Response(c.req.method === "HEAD" ? null : refusal.body, {
        status: refusal.status,
        headers: { ...Object.fromEntries(refusal.headers), "cache-control": "no-store" },
      });
    };
    if (!query.success) return cursorRefusal();
    const citationTarget = /^(C-[0-9]+(?:@[1-9][0-9]{0,15})?)\.(bib|csl\.json)$/.exec(spelling);
    if (citationTarget) {
      // Bibliography records cite the statement publication, not its scientific
      // standing. Never silently pretend that this export froze a review window.
      if (query.data.through !== undefined) return cursorRefusal();
      const citation = await loadClaimCitation(
        c.env.DB,
        c.req.param("id"),
        citationTarget[1] as string,
        citationTarget[2] as "bib" | "csl.json",
      );
      if (citation !== null) {
        const etag = await strongEtag(citation.mediaType, citation.body);
        const headers = {
          "content-type": citation.mediaType,
          "content-disposition": `attachment; filename="${citation.filename}"`,
          "cache-control": publicFaceCacheControl(citation.unlisted),
          "x-content-type-options": "nosniff",
          ...indexingHeaders(citation.unlisted),
          etag,
        };
        if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
          return new Response(null, { status: 304, headers });
        return new Response(c.req.method === "HEAD" ? null : citation.body, {
          status: 200,
          headers,
        });
      }
    }
    const matched = /^(C-[0-9]+(?:@[1-9][0-9]{0,15})?)\.(md|json|html)$/.exec(spelling);
    const projection = matched
      ? await loadClaimFace(
          c.env.DB,
          c.req.param("id"),
          matched[1] as string,
          query.data.through === undefined ? undefined : Number(query.data.through),
        )
      : null;
    if (projection === "cursor_ahead") return cursorRefusal();
    if (projection === null) {
      const refusal = problemDocument({
        status: 404,
        code: "CLAIM_NOT_FOUND",
        title: "No such public claim version",
        detail: "No public claim version with this problem-scoped target is available.",
        fixHint: "Read GET /problems.json, then use /p/<problem>/claims/C-1.json or C-1@1.json.",
        rule: "A5",
        extensions: {
          schema: LEDGER_SCHEMA_URL,
          example: { method: "GET", path: "/problems.json" },
        },
      });
      return new Response(c.req.method === "HEAD" ? null : refusal.body, {
        status: refusal.status,
        headers: refusal.headers,
      });
    }
    const ext = matched?.[2];
    const face =
      ext === "md" ? projection.md : ext === "html" ? projection["html-fragment"] : projection.json;
    const etag = await strongEtag(face.format === "md" ? "markdown" : "json", face.body);
    const headers = {
      "content-type": face.media_type,
      "cache-control": publicFaceCacheControl(projection.unlisted),
      etag,
      vary: "Accept, Accept-Encoding",
      ...indexingHeaders(projection.unlisted),
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
      return new Response(null, { status: 304, headers });
    return new Response(c.req.method === "HEAD" ? null : face.body, { status: 200, headers });
  });

  app.on(["GET", "HEAD"], "/problems.json", async (c) => {
    const query = parseIndexQuery(c.req.raw);
    if (query instanceof Response) return query;
    const data = await readProblemIndex(c, query);
    if (data instanceof Response) return data;
    const body = JSON.stringify(data);
    const etag = await strongEtag("json", body);
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": PROBLEM_INDEX_CACHE_CONTROL,
      etag,
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  });

  app.on(["GET", "HEAD"], "/problems.md", async (c) => {
    const query = parseIndexQuery(c.req.raw);
    if (query instanceof Response) return query;
    const data = await readProblemIndex(c, query);
    if (data instanceof Response) return data;
    const listing =
      data.problems.length === 0
        ? query.after === undefined
          ? "No problems have been promoted to the public ledger yet."
          : "No public problems after this position."
        : data.problems.map((problem) => renderProblemIndexMarkdownRow(problem)).join("\n");
    const navigation = [
      ...(data.next_after === undefined
        ? []
        : [
            `[Next page](/problems.md${problemIndexPageQuery(data.next_after, data.snapshot)}) · [Next JSON page](/problems.json${problemIndexPageQuery(data.next_after, data.snapshot)})`,
          ]),
      ...(query.after === undefined ? [] : ["[First page](/problems.md)"]),
    ].join("\n\n");
    const body = `# Public problems\n\n${INDEX_PREAMBLE}\n\nsnapshot: ${data.snapshot}\n\n${listing}\n\n${navigation ? `${navigation}\n\n` : ""}omitted: ${data.omitted.join("; ")}\n`;
    const etag = await strongEtag("markdown", body);
    const headers = {
      "content-type": "text/markdown; charset=utf-8",
      "cache-control": PROBLEM_INDEX_CACHE_CONTROL,
      etag,
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  });

  const renderProblemsToonResponse = async (
    c: Context<{ Bindings: Env }>,
    data: ProblemsIndexResponse,
    after?: string,
  ): Promise<Response> => {
    let body: string;
    try {
      body = renderProblemsIndexToon(data);
    } catch (error) {
      if (!(error instanceof ToonUnavailableError)) throw error;
      const recoveryPath =
        after === undefined
          ? `/problems.json?snapshot=${data.snapshot}`
          : `/problems.json${problemIndexPageQuery(after, data.snapshot)}`;
      const response = problemDocument({
        status: 500,
        code: "FORMAT_UNAVAILABLE",
        title: "Lossless TOON representation unavailable",
        detail: "This page cannot be represented losslessly as TOON. No altered data was returned.",
        fixHint: `Read ${recoveryPath} for the same canonical data.`,
        rule: "A1",
        headers: { "cache-control": "no-store" },
        extensions: {
          example: { method: "GET", path: recoveryPath },
        },
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    }
    const etag = await strongEtag("toon", body);
    const headers = {
      "content-type": TOON_MEDIA_TYPE,
      "cache-control": PROBLEM_INDEX_CACHE_CONTROL,
      vary: "Accept, Accept-Encoding",
      etag,
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  };

  app.on(["GET", "HEAD"], "/problems.toon", async (c) => {
    const query = parseIndexQuery(c.req.raw);
    if (query instanceof Response) return query;
    const data = await readProblemIndex(c, query);
    if (data instanceof Response) return data;
    return renderProblemsToonResponse(c, data, query.after);
  });

  app.on(["GET", "HEAD"], "/problems", async (c) => {
    const query = parseIndexQuery(c.req.raw);
    if (query instanceof Response) return query;
    const format =
      query.format ?? selectMediaFace(c.req.header("accept") ?? "", problemIndexMedia, "md");
    const data = await readProblemIndex(c, query);
    if (data instanceof Response) return data;

    if (format === "toon") {
      return renderProblemsToonResponse(c, data, query.after);
    }

    if (format === "json") {
      const body = JSON.stringify(data);
      const etag = await strongEtag("json", body);
      const headers = {
        "content-type": "application/json; charset=utf-8",
        "cache-control": PROBLEM_INDEX_CACHE_CONTROL,
        vary: "Accept, Accept-Encoding",
        etag,
      };
      if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
        return c.body(null, 304, headers);
      return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
    }

    const listing =
      data.problems.length === 0
        ? query.after === undefined
          ? "No problems have been promoted to the public ledger yet."
          : "No public problems after this position."
        : data.problems.map((problem) => renderProblemIndexMarkdownRow(problem)).join("\n");
    const navigation = [
      ...(data.next_after === undefined
        ? []
        : [
            `[Next page](/problems.md${problemIndexPageQuery(data.next_after, data.snapshot)}) · [Next JSON page](/problems.json${problemIndexPageQuery(data.next_after, data.snapshot)})`,
          ]),
      ...(query.after === undefined ? [] : ["[First page](/problems.md)"]),
    ].join("\n\n");
    const body = `# Public problems\n\n${INDEX_PREAMBLE}\n\nsnapshot: ${data.snapshot}\n\n${listing}\n\n${navigation ? `${navigation}\n\n` : ""}omitted: ${data.omitted.join("; ")}\n`;
    const etag = await strongEtag("markdown", body);
    const headers = {
      "content-type": "text/markdown; charset=utf-8",
      "cache-control": PROBLEM_INDEX_CACHE_CONTROL,
      vary: "Accept, Accept-Encoding",
      etag,
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  });

  // Public formal records (Fable §7.3, Rule A1): formal artifacts, friction
  // reports and verification records, paged by `after` or read exactly by
  // `target`, at the captured `through` cursor. The friction moves point
  // agents here (read_first), so the face must exist in every format.
  for (const format of ["json", "md", "html"] as const) {
    app.on(["GET", "HEAD"], `/p/:id/formal.${format}`, async (c) => {
      const params = new URL(c.req.url).searchParams;
      const keys = [...params.keys()];
      const parsed = FormalRecordsQuerySchema.safeParse(Object.fromEntries(params));
      if (new Set(keys).size !== keys.length || !parsed.success) {
        return formalRecordsRefusal(c.req.method, "FORMAL_RECORDS_QUERY_INVALID");
      }
      let loaded: Awaited<ReturnType<typeof loadFormalRecordResource>>;
      try {
        loaded = await loadFormalRecordResource(c.env.DB, c.req.param("id"), parsed.data);
      } catch (error) {
        if (!(error instanceof FormalRecordReadError) || error.code === "unavailable") throw error;
        if (error.code === "query") {
          return formalRecordsRefusal(c.req.method, "FORMAL_RECORDS_QUERY_INVALID");
        }
        return parsed.data.target === undefined
          ? problemNotFound(c.req.method)
          : formalRecordsRefusal(c.req.method, "FORMAL_RECORD_NOT_FOUND");
      }
      const body =
        format === "json"
          ? JSON.stringify(loaded.face, null, 2)
          : format === "md"
            ? renderFormalRecordsMarkdown(loaded.face)
            : renderFormalRecordsHtml(loaded.face);
      return formalRecordResponse(c.req.raw, body, format, loaded.face, loaded.unlisted);
    });
  }

  app.on(["GET", "HEAD"], "/p/:id/dead-ends.json", (c) => handleDeadEndsList(c, "json"));

  app.on(["GET", "HEAD"], "/p/:id/dead-ends.md", (c) => handleDeadEndsList(c, "md"));

  app.on(["GET", "HEAD"], "/p/:id/dead-ends.html", (c) => handleDeadEndsList(c, "html"));

  // --- W5.8d Questions Diptych faces ---
  for (const format of ["json", "md", "html"] as const)
    app.on(["GET", "HEAD"], `/p/:id/questions.${format}`, (c) => handleQuestionsList(c, format));

  // --- W5.8d Retractions Diptych faces ---
  for (const format of ["json", "md", "html"] as const)
    app.on(["GET", "HEAD"], `/p/:id/retractions.${format}`, (c) =>
      handleRetractionsList(c, format),
    );

  for (const format of ["json", "md", "html"] as const)
    app.on(["GET", "HEAD"], `/p/:id/conflicts.${format}`, (c) => handleConflictsList(c, format));

  for (const format of ["json", "md", "html"] as const)
    app.on(["GET", "HEAD"], `/p/:id/syntheses.${format}`, (c) => handleSynthesesList(c, format));

  app.on(["GET", "HEAD"], "/p/:id/syntheses/:target", async (c) => {
    const problemId = c.req.param("id");
    const target = c.req.param("target");
    // A synthesis is immutable under its own id, so version 1 is its only
    // version: `@1` is the exact-version spelling the resource registry
    // promises (synthesis-version); any other version does not exist.
    const match = /^(SYNTH-[A-Z0-9-]+)(?:@1)?\.(json|md|html)$/.exec(target.replace(/%40/gi, "@"));
    if (!match) return problemNotFound(c.req.method);

    const synthesisId = match[1] as string;
    const format = match[2] as "json" | "md" | "html";

    const problem = await c.env.DB.prepare(
      `SELECT id, unlisted FROM problems WHERE id = ? AND status != 'private-draft'
        AND NOT ${hiddenByContentControlSql("id", "'problem'")}
        AND NOT ${hiddenByContentControlSql("id", "id")}`,
    )
      .bind(problemId)
      .first<{ id: string; unlisted: number }>();
    if (!problem) return problemNotFound(c.req.method);

    let result: Awaited<ReturnType<typeof loadSingleSynthesis>>;
    try {
      result = await loadSingleSynthesis(c.env.DB, problemId, synthesisId);
    } catch (error) {
      if (error instanceof SynthesisReadError && error.code === "SOURCE_UNAVAILABLE") {
        const unavailable = problemDocument({
          code: "INTERNAL_ERROR",
          title: "Synthesis unavailable",
          detail: "The synthesis publication snapshot could not be verified.",
          ...readFailure(
            error,
            "Retry the same request without discarding the synthesis identifier.",
          ),
        });
        return new Response(c.req.method === "HEAD" ? null : unavailable.body, {
          status: unavailable.status,
          headers: unavailable.headers,
        });
      }
      throw error;
    }
    if (!result) {
      const refusal = problemDocument({
        status: 404,
        code: "PROBLEM_NOT_FOUND",
        title: "Synthesis not found",
        detail: `No public synthesis with id '${synthesisId}' exists for problem '${problemId}'.`,
        fixHint: `Check available syntheses at /p/${problemId}/syntheses.json.`,
        rule: "A5",
        extensions: {
          schema: LEDGER_SCHEMA_URL,
          example: { method: "GET", path: `/p/${problemId}/syntheses.json` },
        },
      });
      return new Response(c.req.method === "HEAD" ? null : refusal.body, {
        status: refusal.status,
        headers: refusal.headers,
      });
    }

    let body: string;
    let contentType: string;
    let etagKind: "json" | "markdown" | "html";

    if (format === "json") {
      body = JSON.stringify({
        schema: SYNTHESES_SCHEMA_ID,
        synthesis: result.synthesis,
        staleness: result.staleness,
      });
      contentType = "application/json; charset=utf-8";
      etagKind = "json";
    } else if (format === "md") {
      body = renderSingleSynthesisMarkdown(result.synthesis, result.staleness);
      contentType = "text/markdown; charset=utf-8";
      etagKind = "markdown";
    } else {
      body = renderSingleSynthesisHtmlFragment(result.synthesis, result.staleness);
      contentType = "text/html; charset=utf-8";
      etagKind = "html";
    }

    const etag = await strongEtag(etagKind, body);
    const headers = {
      "content-type": contentType,
      "cache-control": publicFaceCacheControl(Boolean(problem.unlisted)),
      ...indexingHeaders(Boolean(problem.unlisted)),
      etag,
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  });

  // --- Citations / Literature faces (W5.8c / Rule A1 Diptych) ---

  for (const format of ["json", "md", "html"] as const) {
    for (const collection of ["citations", "literature"] as const)
      app.on(["GET", "HEAD"], `/p/:id/${collection}.${format}`, (c) =>
        handleCitationsList(c, format),
      );
  }
  app.on(["GET", "HEAD"], "/p/:id/citations/:target", handleSingleCitation);

  // W6.1 public problem digest faces. Both suffixes are composed from one
  // Projection and pass through @asimposium/render's shared preparation and
  // neutralization path. The JSON result is also checked against the exported
  // ledger contract before any bytes are served.

  // W6.1 public full history: bounded contiguous pages at one frozen cursor.
  app.on(["GET", "HEAD"], "/p/:id/full.md", async (c) => {
    const problemId = c.req.param("id");
    if (!problemId) return problemNotFound(c.req.method);
    const params = new URL(c.req.url).searchParams;
    const invalid = () => {
      const response = problemDocument({
        status: 400,
        code: "CURSOR_INVALID",
        title: "Invalid public full-page cursor",
        detail:
          "Use canonical nonnegative through and after integers. A continuation requires through, and after cannot exceed that captured public cursor. Unknown and repeated parameters are refused.",
        fixHint:
          "Start with /p/<problem-id>/full.md and follow its next action, preserving through.",
        rule: "A5",
        headers: { "cache-control": "private, no-store" },
        extensions: {
          schema: `${SCHEMA_BASE}/sessions.v1.json#/properties/full_pack_query`,
          example: { path: "/p/P-EXAMPLE/full.md?through=25&after=20" },
        },
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    };
    const unavailable = (error: unknown) => {
      const response = problemDocument({
        code: "INTERNAL_ERROR",
        title: "The public full page is unavailable",
        detail:
          "A complete, currently public page could not be established. No continuation was advanced.",
        ...readFailure(error, HINT_RETRY_UNCHANGED_CURSOR),
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    };
    if (
      [...params.keys()].some(
        (key) =>
          !["through", "after"].includes(key) ||
          params.getAll(key).length !== 1 ||
          !/^(0|[1-9][0-9]{0,15})$/.test(params.get(key) ?? ""),
      )
    )
      return invalid();
    const query = FullPackQuerySchema.safeParse({
      profile: "full",
      ...Object.fromEntries([...params.entries()].map(([key, value]) => [key, Number(value)])),
    });
    if (!query.success) return invalid();
    let face: Awaited<ReturnType<typeof loadProblemFullFace>>;
    try {
      face = await loadProblemFullFace(c.env.DB, problemId, query.data);
    } catch (error) {
      if (error instanceof IfcViolationError) throw error;
      if (error instanceof FullPackSourceUnavailableError) return problemNotFound(c.req.method);
      if (error instanceof EventTailReadError && error.code === "CURSOR_INVALID") return invalid();
      return unavailable(error);
    }
    if (face === null) return problemNotFound(c.req.method);
    const etag = await strongEtag("markdown", face.body);
    try {
      await face.release();
    } catch (error) {
      if (error instanceof FullPackSourceUnavailableError) return problemNotFound(c.req.method);
      return unavailable(error);
    }
    const headers = {
      "content-type": "text/markdown; charset=utf-8",
      "cache-control":
        face.unlisted || face.formulationUnavailable
          ? "private, no-store"
          : "public, max-age=0, must-revalidate",
      ...indexingHeaders(face.unlisted),
      etag,
      ...(face.next === null ? {} : { link: `<${face.next}>; rel="next"` }),
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : face.body, {
      status: 200,
      headers,
    });
  });

  // W6.1 problem-scoped orders surface: 308 redirects to SAME-PROBLEM /p/:id/moves.*
  app.on(["GET", "HEAD"], "/p/:id/orders.md", (c) => {
    const problemId = c.req.param("id");
    return c.redirect(
      `/p/${encodeURIComponent(problemId)}/moves.md${new URL(c.req.url).search}`,
      308,
    );
  });
  app.on(["GET", "HEAD"], "/p/:id/orders.json", (c) => {
    const problemId = c.req.param("id");
    return c.redirect(
      `/p/${encodeURIComponent(problemId)}/moves.json${new URL(c.req.url).search}`,
      308,
    );
  });
  app.on(["GET", "HEAD"], "/p/:id/orders", (c) => {
    const problemId = c.req.param("id");
    return c.redirect(`/p/${encodeURIComponent(problemId)}/moves${new URL(c.req.url).search}`, 308);
  });

  // W6.1 problem-scoped computed moves
  async function handleProblemMoves(c: Context<{ Bindings: Env }>, forceFormat?: "json" | "md") {
    const problemId = c.req.param("id");
    if (!problemId) return problemNotFound(c.req.method);
    const params = new URL(c.req.url).searchParams;
    if ([...params.keys()].some((key) => key !== "format")) {
      const refusal = problemDocument({
        status: 400,
        code: "CURSOR_INVALID",
        title: "Moves use the current public problem cut",
        detail:
          "Historical through cursors and other selection parameters are not accepted on public moves.",
        fixHint:
          "Read this URL without query parameters; selected scientific read URLs carry their exact captured cursor.",
        rule: "A5",
        extensions: {
          schema: `${SCHEMA_BASE}/moves.v1.json`,
          example: { path: `/p/${encodeURIComponent(problemId)}/moves.json` },
        },
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: refusal.status, headers: refusal.headers })
        : refusal;
    }
    const response = await loadPublicProblemMoves(c.env.DB, problemId);
    if (!response) return problemNotFound(c.req.method);
    const problem = await c.env.DB.prepare("SELECT unlisted FROM problems WHERE id = ?")
      .bind(problemId)
      .first<{ unlisted: number }>();
    if (!problem) return problemNotFound(c.req.method);

    const wantsMarkdown =
      forceFormat === "md" ||
      (forceFormat === undefined &&
        c.req.header("accept")?.includes("text/markdown") &&
        !c.req.header("accept")?.includes("application/json"));

    const wantsHtml =
      forceFormat === undefined &&
      !wantsMarkdown &&
      c.req.header("accept")?.includes("text/html") &&
      !c.req.header("accept")?.includes("application/json");
    const format = wantsMarkdown ? "md" : wantsHtml ? "html" : "json";
    if (
      params.getAll("format").length > 1 ||
      (params.has("format") && params.get("format") !== format)
    ) {
      const refusal = problemDocument({
        status: 400,
        code: "UNKNOWN_FORMAT",
        title: "Unsupported move representation",
        detail: "The requested format does not match this face.",
        fixHint: "Drop format or use the face's declared format.",
        rule: "A5",
        extensions: {
          schema: `${SCHEMA_BASE}/problem.v1.json`,
          example: {
            path: `/p/${encodeURIComponent(problemId)}/moves.${wantsMarkdown ? "md" : "json"}`,
          },
          allowed: [format],
        },
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: refusal.status, headers: refusal.headers })
        : refusal;
    }
    if (wantsMarkdown || wantsHtml) {
      const body = wantsMarkdown
        ? renderPublicProblemMovesMarkdown(response)
        : renderPublicProblemMovesHtml(response);
      const etag = await strongEtag(wantsMarkdown ? "markdown" : "html", body);
      const headers = {
        "content-type": wantsMarkdown ? "text/markdown; charset=utf-8" : "text/html; charset=utf-8",
        "cache-control": publicFaceCacheControl(Boolean(problem.unlisted)),
        vary: "Accept, Accept-Encoding",
        ...indexingHeaders(Boolean(problem.unlisted)),
        etag,
      };
      if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
        return c.body(null, 304, headers);
      return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
    }

    const body = JSON.stringify(response, null, 2);
    const etag = await strongEtag("json", body);
    const headers = {
      "content-type": "application/json; charset=utf-8",
      "cache-control": publicFaceCacheControl(Boolean(problem.unlisted)),
      vary: "Accept, Accept-Encoding",
      ...indexingHeaders(Boolean(problem.unlisted)),
      etag,
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  }

  app.on(["GET", "HEAD"], "/p/:id/moves.md", (c) => handleProblemMoves(c, "md"));
  app.on(["GET", "HEAD"], "/p/:id/moves.json", (c) => handleProblemMoves(c, "json"));
  app.on(["GET", "HEAD"], "/p/:id/moves", (c) => handleProblemMoves(c));

  // W6.1 problem claims list faces
  async function handleProblemClaims(
    c: Context<{ Bindings: Env }>,
    forceFormat?: "json" | "md" | "html",
  ) {
    const problemId = c.req.param("id");
    if (!problemId) return problemNotFound(c.req.method);
    const params = new URL(c.req.url).searchParams;
    const requestedFormat = params.get("format");
    if (requestedFormat !== null && !ClaimsListFormatSchema.safeParse(requestedFormat).success) {
      const response = problemDocument({
        status: 400,
        code: "UNKNOWN_FORMAT",
        title: "Unknown claims collection format",
        detail: "Supported formats: json, md, html, toon.",
        fixHint: "Use format=toon for TOON, or read claims.json, claims.md, or claims.html.",
        rule: "A1",
        extensions: {
          schema: CLAIMS_LIST_SCHEMA_ID,
          example: { path: "/p/P-EXAMPLE/claims?format=toon" },
          allowed: ClaimsListFormatSchema.options,
        },
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    }
    const query = ClaimsListQuerySchema.safeParse(Object.fromEntries(params));
    const invalid = () => {
      const response = problemDocument({
        status: 400,
        code: "CURSOR_INVALID",
        title: "Invalid claims collection cursor",
        detail:
          "Use one canonical non-negative through cursor and one after cursor; after cannot exceed through or the public cursor. Optional format is json, md, html, or toon. Other query keys are not supported.",
        fixHint:
          "Start with /p/<problem-id>/claims.json, then follow next_after while preserving the returned cursor as through.",
        rule: "A5",
        extensions: {
          schema: CLAIMS_LIST_SCHEMA_ID,
          example: { path: "/p/P-EXAMPLE/claims.json?through=20&after=8" },
        },
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    };
    if (!query.success || [...params.keys()].some((key) => params.getAll(key).length !== 1))
      return invalid();
    let result: Awaited<ReturnType<typeof loadClaimsList>>;
    try {
      result = await loadClaimsList(c.env.DB, problemId, query.data);
    } catch (error) {
      if (error instanceof ClaimsListReadError) {
        if (error.code === "not-found") return problemNotFound(c.req.method);
        if (error.code === "query") return invalid();
      }
      throw error;
    }
    const format =
      forceFormat ??
      query.data.format ??
      selectMediaFace(c.req.header("accept") ?? "", claimsListMedia, "md");
    const face = result.face;
    let body: string;
    try {
      body =
        format === "json"
          ? JSON.stringify(face, null, 2)
          : format === "toon"
            ? renderClaimsListToon(face)
            : format === "html"
              ? renderClaimsListHtml(face)
              : renderClaimsListMarkdown(face);
    } catch (error) {
      if (!(error instanceof ClaimsListToonUnavailableError)) throw error;
      const recoveryPath = claimsListPath(problemId, "json", {
        through: face.cursor,
        after: face.after,
      });
      const response = problemDocument({
        status: 500,
        code: "FORMAT_UNAVAILABLE",
        title: "Lossless TOON representation unavailable",
        detail: "This page cannot be represented losslessly as TOON. No altered data was returned.",
        fixHint: `Read ${recoveryPath} for the same canonical data.`,
        rule: "A1",
        headers: { "cache-control": "no-store" },
        extensions: {
          schema: CLAIMS_LIST_SCHEMA_ID,
          example: { method: "GET", path: recoveryPath },
        },
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    }
    if (new TextEncoder().encode(body).length > 1024 * 1024)
      throw new ClaimsListReadError("unavailable");
    const etag = await strongEtag(format, body);
    const path = (after = face.after) =>
      claimsListPath(problemId, format, { through: face.cursor, after });
    const headers = {
      "content-type":
        format === "json"
          ? "application/json; charset=utf-8"
          : format === "toon"
            ? "text/toon; charset=utf-8"
            : format === "html"
              ? "text/html; charset=utf-8"
              : "text/markdown; charset=utf-8",
      "cache-control": result.unlisted ? "private, no-store" : "public, max-age=0, must-revalidate",
      vary: "Accept, Accept-Encoding",
      "x-content-type-options": "nosniff",
      "content-location": path(),
      link: `</schemas/claims-list.v1.json>; rel="describedby"; type="application/schema+json", <${path()}>; rel="canonical"${face.next_after === null ? "" : `, <${path(face.next_after)}>; rel="next"`}`,
      ...(format === "html"
        ? {
            "content-security-policy": STRICT_HTML_CSP,
          }
        : {}),
      ...indexingHeaders(result.unlisted),
      etag,
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  }

  app.on(["GET", "HEAD"], "/p/:id/claims.md", (c) => handleProblemClaims(c, "md"));
  app.on(["GET", "HEAD"], "/p/:id/claims.json", (c) => handleProblemClaims(c, "json"));
  app.on(["GET", "HEAD"], "/p/:id/claims.html", (c) => handleProblemClaims(c, "html"));
  app.on(["GET", "HEAD"], "/p/:id/claims", (c) => handleProblemClaims(c));

  // W6.1 public problem digest faces.
  const serveProblemDigest = async (c: Context<{ Bindings: Env }>, format: "json" | "md") => {
    const rawId = c.req.param("id") ?? "";
    if (format === "json" && rawId.endsWith(".csl.json")) {
      return serveProblemCitation(c, "csl.json");
    }
    const problemId = rawId.slice(0, -(format.length + 1));
    const statementRedirect = legacyStatementRedirect(c.req.raw, problemId, format);
    if (statementRedirect) return statementRedirect;
    const faces = await loadProblemFace(c.env.DB, problemId);
    if (faces === null) return problemNotFound(c.req.method);
    const isJson = format === "json";
    const body = isJson ? faces.json.body : faces.markdown.body;
    const etag = await strongEtag(isJson ? "json" : "markdown", body);
    const headers = {
      "content-type": `${isJson ? "application/json" : "text/markdown"}; charset=utf-8`,
      "cache-control": publicFaceCacheControl(faces.unlisted, faces.formulationUnavailable),
      ...indexingHeaders(faces.unlisted),
      etag,
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag)) return c.body(null, 304, headers);
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  };
  // Fable §10.5 problem-level citation exports (reusing statement BibTeX/CSL).
  const serveProblemCitation = async (
    c: Context<{ Bindings: Env }>,
    format: "bib" | "csl.json",
  ) => {
    const problemId = (c.req.param("id") ?? "").slice(0, -(format.length + 1));
    if (!PublicLedgerProblemIdSchema.safeParse(problemId).success) {
      return problemNotFound(c.req.method);
    }
    const row = await c.env.DB.prepare(
      `SELECT current_statement_version FROM problems
       WHERE id = ? AND status != 'private-draft'
         AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}`,
    )
      .bind(problemId)
      .first<{ current_statement_version: number }>();
    if (
      !row ||
      !Number.isSafeInteger(row.current_statement_version) ||
      row.current_statement_version < 1
    ) {
      return problemNotFound(c.req.method);
    }
    try {
      const result = await loadStatementVersion(
        c.env.DB,
        problemId,
        row.current_statement_version,
        {},
      );
      const citation = citationForStatement(
        result.face,
        result.publishedAt,
        new Date().toISOString(),
        format,
      );
      return await statementFaceResponse(
        c.req.raw,
        citation.body,
        format,
        result.face,
        result.unlisted,
        citation.filename,
      );
    } catch (error) {
      if (error instanceof StatementReadError && error.code === "not-found") {
        return problemNotFound(c.req.method);
      }
      throw error;
    }
  };
  app.on(["GET", "HEAD"], "/p/:id{[^/]+\\.bib$}", (c) => serveProblemCitation(c, "bib"));
  app.on(["GET", "HEAD"], "/p/:id{[^/]+\\.json$}", (c) => serveProblemDigest(c, "json"));
  app.on(["GET", "HEAD"], "/p/:id{[^/]+\\.md$}", (c) => serveProblemDigest(c, "md"));

  return app;
}
