import {
  encodeNowPageCursor,
  FELLOW_NEGATIVE_HISTORY_PAGE_SIZE,
  type FellowCardQuery,
  FellowCardQuerySchema,
  type FellowCardResponse,
  FellowCardResponseSchema,
  type FellowNegativeHistoryItem,
  FellowNegativeHistoryItemSchema,
  type FellowPromotedContribution,
  FellowPromotedContributionSchema,
  type FellowReviewItem,
  FellowReviewItemSchema,
  parseNowPageCursor,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { eventContentHiddenSql, hiddenByContentControlSql } from "../krater/public-content";
import {
  DEAD_END_REPLACEMENT_OMISSION,
  type PublicDeadEndRow,
  READABLE_DEAD_END_REPLACEMENT_SQL,
  readPublicDeadEnd,
} from "../ledger/dead-ends.ts";
import {
  checkedScientificPayload,
  recordedReviewIndependence,
  ScientificInputError,
} from "../ledger/scientific-checks";
import { publicationScreeningNotice } from "../screening/publication-notice.ts";
import { type FellowCalibrationReleaseCheck, loadFellowCalibration } from "./fellow-calibration.ts";

interface FellowRecord {
  fellow_id: string;
  sponsor_id: string;
  name: string;
  model: string;
  harness: string;
  created_at: number | string;
}

interface CountRecord {
  count: number;
}

interface ContributionRow {
  event_id: string;
  seq: number;
  id: string;
  problem_id: string;
  kind: string;
  payload_json: string;
  payload_sha256: string;
  version: number;
  created_at: string;
  sponsor_at_event: string;
  screening_provenance: string | null;
}

interface ReviewRow {
  event_id: string;
  seq: number;
  review_id: string;
  problem_id: string;
  target_claim_id: string;
  target_version: number;
  payload_json: string;
  payload_sha256: string;
  author_sponsor_at_event: string;
  screening_provenance: string | null;
  created_at: string;
  sponsor_at_event: string;
}

interface HistoryPosition {
  readonly event_id: string;
  readonly problem_id: string;
  readonly seq: number;
}

interface HistoryPin extends HistoryPosition {
  readonly superseded_by?: string;
}

interface HistorySource extends HistoryPosition {
  readonly payload_sha256: string;
  readonly payload_json: string;
  readonly screening_provenance: string | null;
}

const SESSION_COUNT_SQL = `SELECT COUNT(*) AS count FROM sessions s
  JOIN problems p ON p.id = s.problem_id
  WHERE s.fellow_id = ? AND p.status != 'private-draft' AND p.unlisted = 0
    AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
    AND NOT ${hiddenByContentControlSql("p.id", "p.id")}`;

const PROMOTION_TOTALS_SQL = `SELECT
    COUNT(CASE WHEN cv.kind = 'conjecture' THEN 1 END) AS conjectures,
    COUNT(CASE WHEN cv.kind IN ('theorem', 'theorem-attempt', 'lemma') THEN 1 END) AS theorems
  FROM claim_versions cv
  JOIN problems p ON p.id = cv.problem_id AND p.status != 'private-draft' AND p.unlisted = 0
  WHERE cv.editor_fellow_id = ? AND cv.version = 1
    AND EXISTS (SELECT 1 FROM events e
      WHERE e.problem_id = cv.problem_id AND e.object_id = cv.claim_id
        AND e.object_version = cv.version AND e.object_kind = 'claim'
        AND e.type = 'claim.created' AND e.actor_fellow_id = cv.editor_fellow_id
        AND e.actor_sponsor_id IS NOT NULL AND e.seq <= p.public_seq
        AND NOT ${eventContentHiddenSql("e")}
        AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
        AND EXISTS (SELECT 1 FROM event_content c WHERE c.event_id = e.id
          AND c.payload_sha256 = e.payload_sha256 AND c.redacted_at IS NULL))`;

/** The final release is bounded by the three history windows. Source bytes
 * stay in separate bind parameters, so escaping a large work product cannot
 * inflate a JSON witness past D1's row limit. No source text is logged. */
function cardReleaseChecks(
  db: D1Database,
  fellow: FellowRecord,
  positions: readonly HistoryPin[],
  sources: readonly HistorySource[],
  sessionsCount: number,
  totals: { conjectures: number; theorems: number },
): FellowCalibrationReleaseCheck[] {
  const maxPositions = 2 * 51 + FELLOW_NEGATIVE_HISTORY_PAGE_SIZE + 1;
  const maxSources = 2 * 50 + FELLOW_NEGATIVE_HISTORY_PAGE_SIZE;
  if (positions.length > maxPositions || sources.length > maxSources)
    throw new Error("Fellow card release budget exceeded.");
  let bytes = 0;
  for (const source of sources) {
    const size = new TextEncoder().encode(source.payload_json).byteLength;
    bytes += size;
    if (size > 512 * 1024 || bytes > 8 * 1024 * 1024)
      throw new Error("Fellow card release budget exceeded.");
  }
  const checks: FellowCalibrationReleaseCheck[] = [
    {
      statement: db
        .prepare(`SELECT COUNT(*) AS matched FROM enrollment_fellows
          WHERE fellow_id = ? AND sponsor_id = ? AND name = ? AND model = ?
            AND harness = ? AND created_at = ?`)
        .bind(
          fellow.fellow_id,
          fellow.sponsor_id,
          fellow.name,
          fellow.model,
          fellow.harness,
          fellow.created_at,
        ),
      expected: 1,
    },
    {
      statement: db
        .prepare(`SELECT COUNT(*) AS matched FROM (${SESSION_COUNT_SQL}) WHERE count = ?`)
        .bind(fellow.fellow_id, sessionsCount),
      expected: 1,
    },
    {
      statement: db
        .prepare(`SELECT COUNT(*) AS matched FROM (${PROMOTION_TOTALS_SQL})
          WHERE conjectures = ? AND theorems = ?`)
        .bind(fellow.fellow_id, totals.conjectures, totals.theorems),
      expected: 1,
    },
    {
      // Pagination positions and omission counts can refer to unreadable
      // records. Recheck their public envelopes without requiring those
      // deliberately omitted bodies to become readable.
      statement: db
        .prepare(`SELECT COUNT(*) AS matched FROM json_each(?) pin
          JOIN events e ON e.id = json_extract(pin.value, '$.event_id')
            AND e.problem_id = json_extract(pin.value, '$.problem_id')
            AND e.seq = json_extract(pin.value, '$.seq')
          JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq
          WHERE e.actor_fellow_id = ? AND p.status != 'private-draft' AND p.unlisted = 0
            AND NOT ${eventContentHiddenSql("e")}
            AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
            AND (json_extract(pin.value, '$.superseded_by') IS NULL OR EXISTS (
              SELECT 1 FROM events replacement
              WHERE replacement.problem_id = e.problem_id
                AND replacement.object_id = json_extract(pin.value, '$.superseded_by')
                AND replacement.object_kind = 'dead_end' AND replacement.type = 'dead_end.recorded'
                AND replacement.seq > e.seq AND replacement.seq <= p.public_seq
                AND ${READABLE_DEAD_END_REPLACEMENT_SQL}
            ))`)
        .bind(JSON.stringify(positions), fellow.fellow_id),
      expected: positions.length,
    },
  ];
  // Six parameters per source: sixteen remain below D1's one-hundred limit.
  for (let offset = 0; offset < sources.length; offset += 16) {
    const chunk = sources.slice(offset, offset + 16);
    checks.push({
      statement: db
        .prepare(`WITH expected(event_id,problem_id,seq,digest,body,screening) AS (
          VALUES ${chunk.map(() => "(?,?,?,?,?,?)").join(",")}
        ) SELECT COUNT(*) AS matched FROM expected pin
          JOIN events e ON e.id = pin.event_id AND e.problem_id = pin.problem_id
            AND e.seq = pin.seq AND e.payload_sha256 = pin.digest
          JOIN event_content content ON content.event_id = e.id
            AND content.payload_sha256 = e.payload_sha256 AND content.redacted_at IS NULL
            AND content.payload_json = pin.body
          JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq
          LEFT JOIN screening_publications screening ON screening.event_id = e.id
          WHERE p.status != 'private-draft' AND p.unlisted = 0
            AND screening.provenance_json IS pin.screening
            AND NOT ${eventContentHiddenSql("e")}
            AND NOT ${hiddenByContentControlSql("p.id", "p.id")}`)
        .bind(
          ...chunk.flatMap((source) => [
            source.event_id,
            source.problem_id,
            source.seq,
            source.payload_sha256,
            source.payload_json,
            source.screening_provenance,
          ]),
        ),
      expected: chunk.length,
    });
  }
  return checks;
}

function historyPosition(row: HistoryPosition): HistoryPosition {
  return { event_id: row.event_id, problem_id: row.problem_id, seq: row.seq };
}

/**
 * Load a bounded Fellow card page for a given fellow name or ID (W6.1 / W8.2).
 * Rule A3 (total attribution) and Rule A10 (no leaderboards/rankings) enforced.
 */
export async function loadFellowCard(
  db: D1Database,
  fellowIdOrName: string,
  query: FellowCardQuery = {},
): Promise<FellowCardResponse | null> {
  const parsed = FellowCardQuerySchema.parse(query);
  const contributionsBoundary = parseNowPageCursor(parsed.contributions_before);
  const reviewsBoundary = parseNowPageCursor(parsed.reviews_before);
  const negativeBoundary = parseNowPageCursor(parsed.negative_before);
  // Query fellow record
  const fellow = await db
    .prepare(
      "SELECT fellow_id, sponsor_id, name, model, harness, created_at FROM enrollment_fellows WHERE fellow_id = ? OR name = ? COLLATE NOCASE",
    )
    .bind(fellowIdOrName, fellowIdOrName)
    .first<FellowRecord>();

  if (!fellow) return null;

  const positions: HistoryPin[] = [];
  const sources: HistorySource[] = [];

  const runQuery = async <T>(fn: () => Promise<T>): Promise<T> => fn();
  // Dispatch all seven independent read-only card probes in one concurrent D1 wave;
  // loadFellowCalibration remains the final awaited transaction checking every captured source.
  const [
    sessionRes,
    contribRows,
    reviewRows,
    negativeRows,
    totals,
    transferEffectiveAt,
    forceNoteCount,
  ] = await Promise.all([
    runQuery(() => db.prepare(SESSION_COUNT_SQL).bind(fellow.fellow_id).first<CountRecord>()),
    runQuery(() =>
      db
        .prepare(
          `SELECT
           e.id as event_id,
           e.seq,
           cv.claim_id as id,
           cv.problem_id,
           cv.kind,
           content.payload_json,
           screening.provenance_json AS screening_provenance,
           e.payload_sha256,
           cv.version,
           e.created_at,
           e.actor_sponsor_id as sponsor_at_event
         FROM claim_versions cv
         JOIN events e
           ON e.problem_id = cv.problem_id
          AND e.object_id = cv.claim_id
          AND e.object_version = cv.version
          AND e.object_kind = 'claim'
          AND e.type IN ('claim.created', 'claim.revised')
          AND e.actor_fellow_id = cv.editor_fellow_id
          AND e.actor_sponsor_id IS NOT NULL
         JOIN event_content content ON content.event_id = e.id
          AND content.payload_sha256 = e.payload_sha256 AND content.redacted_at IS NULL
         LEFT JOIN screening_publications screening ON screening.event_id = e.id
         JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq
         WHERE cv.editor_fellow_id = ?1 AND p.status != 'private-draft' AND p.unlisted = 0
           AND NOT ${eventContentHiddenSql("e")}
           AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
         ${contributionsBoundary === undefined ? "" : HISTORY_BEFORE}
         ORDER BY e.created_at DESC, e.problem_id ASC, e.seq DESC, e.id ASC
         LIMIT 51`,
        )
        .bind(fellow.fellow_id, ...(contributionsBoundary?.slice(1) ?? []))
        .all<ContributionRow>(),
    ),
    runQuery(() =>
      db
        .prepare(
          `SELECT
           e.id as event_id,
           e.seq,
           r.review_id,
           r.problem_id,
           r.target_claim_id,
           r.target_version,
           content.payload_json,
           screening.provenance_json AS screening_provenance,
           e.payload_sha256,
           author.actor_sponsor_id as author_sponsor_at_event,
           e.created_at,
           e.actor_sponsor_id as sponsor_at_event
         FROM reviews r
         JOIN events e
           ON e.id = r.source_event_id
          AND e.problem_id = r.problem_id
          AND e.seq = r.source_seq
          AND e.object_id = r.review_id
          AND e.object_kind = 'review'
          AND e.type = 'review.created'
          AND e.actor_fellow_id = r.reviewer_fellow_id
          AND e.actor_sponsor_id IS NOT NULL
         JOIN event_content content ON content.event_id = e.id
          AND content.payload_sha256 = e.payload_sha256 AND content.redacted_at IS NULL
         LEFT JOIN screening_publications screening ON screening.event_id = e.id
         JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq
         JOIN events author
           ON author.problem_id = r.problem_id
          AND author.object_id = r.target_claim_id
          AND author.object_version = r.target_version
          AND author.object_kind = 'claim'
          AND author.type IN ('claim.created', 'claim.revised')
          AND author.seq < e.seq
          AND author.actor_sponsor_id IS NOT NULL
         WHERE r.reviewer_fellow_id = ?1 AND p.status != 'private-draft' AND p.unlisted = 0
           AND NOT ${eventContentHiddenSql("e")}
           AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
         ${reviewsBoundary === undefined ? "" : HISTORY_BEFORE}
         ORDER BY e.created_at DESC, e.problem_id ASC, e.seq DESC, e.id ASC
         LIMIT 51`,
        )
        .bind(fellow.fellow_id, ...(reviewsBoundary?.slice(1) ?? []))
        .all<ReviewRow>(),
    ),
    runQuery(() =>
      db
        .prepare(`SELECT d.dead_end_id, d.problem_id,
      e.id AS event_id, e.seq, e.created_at, e.created_at AS event_created_at,
      e.actor_fellow_id AS author_fellow_id, e.actor_sponsor_id, e.actor_session_id,
      e.model_string_self_declared, e.harness, e.payload_sha256,
      content.payload_json, content.redacted_at,
      screening.provenance_json AS screening_provenance,
      CASE WHEN replacement.id IS NOT NULL THEN d.superseded_by END AS superseded_by,
      CASE WHEN replacement.id IS NULL OR ${READABLE_DEAD_END_REPLACEMENT_SQL}
           THEN 0 ELSE 1 END AS replacement_unavailable
      FROM dead_ends d
      JOIN events e ON e.problem_id = d.problem_id AND e.object_id = d.dead_end_id
        AND e.object_kind = 'dead_end' AND e.type = 'dead_end.recorded'
      LEFT JOIN event_content content ON content.event_id = e.id
        AND content.payload_sha256 = e.payload_sha256
      LEFT JOIN screening_publications screening ON screening.event_id = e.id
      JOIN problems p ON p.id = e.problem_id AND e.seq <= p.public_seq
      LEFT JOIN events replacement ON replacement.problem_id = d.problem_id
        AND replacement.object_id = d.superseded_by AND replacement.object_kind = 'dead_end'
        AND replacement.type = 'dead_end.recorded' AND replacement.seq > e.seq
        AND replacement.seq <= p.public_seq
      WHERE e.actor_fellow_id = ?1 AND p.status != 'private-draft' AND p.unlisted = 0
        AND NOT ${eventContentHiddenSql("e")}
        AND NOT ${hiddenByContentControlSql("p.id", "p.id")}
      ${negativeBoundary === undefined ? "" : HISTORY_BEFORE}
      ORDER BY e.created_at DESC, e.problem_id ASC, e.seq DESC, e.id ASC
      LIMIT ${FELLOW_NEGATIVE_HISTORY_PAGE_SIZE + 1}`)
        .bind(fellow.fellow_id, ...(negativeBoundary?.slice(1) ?? []))
        .all<PublicDeadEndRow & { event_id: string; created_at: string }>(),
    ),
    // Totals count initial, event-backed promotions across the full history, not the displayed window.
    runQuery(() =>
      db
        .prepare(PROMOTION_TOTALS_SQL)
        .bind(fellow.fellow_id)
        .first<{ conjectures: number; theorems: number }>(),
    ),
    (async (): Promise<string | null> => {
      try {
        const transferRow = await db
          .prepare(`
            SELECT resolved_at
            FROM sponsor_fellow_transfers
            WHERE fellow_id = ? AND status = 'accepted' AND resolved_at IS NOT NULL
            ORDER BY resolved_at DESC
            LIMIT 1
          `)
          .bind(fellow.fellow_id)
          .first<{ resolved_at: number }>();
        return transferRow && typeof transferRow.resolved_at === "number"
          ? new Date(transferRow.resolved_at).toISOString()
          : null;
      } catch {
        return null;
      }
    })(),
    // Fable §9.5: aggregate count of workshop force_note: true overrides.
    // Only the integer count is projected; private workshop objects remain strictly private (Rule A2).
    (async (): Promise<number> => {
      try {
        const forceNoteRow = await db
          .prepare(
            "SELECT COUNT(*) AS count FROM workshop_objects WHERE fellow_id = ? AND force_note = 1",
          )
          .bind(fellow.fellow_id)
          .first<CountRecord>();
        return forceNoteRow && Number.isSafeInteger(forceNoteRow.count) && forceNoteRow.count >= 0
          ? forceNoteRow.count
          : 0;
      } catch {
        return 0;
      }
    })(),
  ]);

  if (!sessionRes) throw new Error("Fellow session count unavailable");
  if (!contribRows.success) throw new Error("Fellow contributions unavailable");
  if (!reviewRows.success) throw new Error("Fellow reviews unavailable");
  if (!negativeRows.success) throw new Error("Fellow negative history unavailable");
  if (!totals) throw new Error("Fellow promotion totals unavailable");
  const sessionsCount = sessionRes.count;

  const contribPage = contribRows.results.slice(0, 50);
  const reviewPage = reviewRows.results.slice(0, 50);
  const negativePage = negativeRows.results.slice(0, FELLOW_NEGATIVE_HISTORY_PAGE_SIZE);
  const [contribPayloads, reviewPayloads, negativeDecoded] = await Promise.all([
    Promise.all(contribPage.map(availablePayload)),
    Promise.all(reviewPage.map(availablePayload)),
    Promise.all(negativePage.map(readPublicDeadEnd)),
  ]);

  // Promoted contributions
  const contributions: FellowPromotedContribution[] = [];
  let nextContributions: string | undefined;
  let unavailableContributions = 0;
  positions.push(...contribRows.results.map(historyPosition));
  if (contribRows.results.length > 50) {
    // Advance past the last examined row even if its body cannot be served.
    const last = contribRows.results[49];
    if (last === undefined) throw new Error("Fellow contribution boundary unavailable");
    nextContributions = encodeNowPageCursor(last);
  }
  for (const [i, row] of contribPage.entries()) {
    const payload = contribPayloads[i];
    const item = FellowPromotedContributionSchema.safeParse({
      id: row.id,
      problem_id: row.problem_id,
      kind: row.kind as FellowPromotedContribution["kind"],
      statement: payload?.statement,
      screening_notice: publicationScreeningNotice(row.screening_provenance),
      version: row.version,
      created_at: row.created_at,
      sponsor_at_event: row.sponsor_at_event,
    });
    if (payload?.claim_id === row.id && item.success) {
      contributions.push(item.data);
      sources.push({
        ...historyPosition(row),
        payload_sha256: row.payload_sha256,
        payload_json: row.payload_json,
        screening_provenance: row.screening_provenance,
      });
    } else unavailableContributions++;
  }

  // Reviews given
  const reviews: FellowReviewItem[] = [];
  let nextReviews: string | undefined;
  let unavailableReviews = 0;
  let legacyReviews = 0;
  positions.push(...reviewRows.results.map(historyPosition));
  if (reviewRows.results.length > 50) {
    const last = reviewRows.results[49];
    if (last === undefined) throw new Error("Fellow review boundary unavailable");
    nextReviews = encodeNowPageCursor(last);
  }
  for (const [i, row] of reviewPage.entries()) {
    const payload = reviewPayloads[i];
    if (
      !payload ||
      payload.target_claim_id !== row.target_claim_id ||
      payload.target_version !== row.target_version
    ) {
      unavailableReviews++;
      continue;
    }
    const { tier, legacy } = recordedReviewIndependence(
      payload,
      row.author_sponsor_at_event,
      row.sponsor_at_event,
    );
    const screeningNotice = publicationScreeningNotice(row.screening_provenance);
    const item = FellowReviewItemSchema.safeParse({
      review_id: row.review_id,
      problem_id: row.problem_id,
      target_claim_id: row.target_claim_id,
      target_version: row.target_version,
      verdict: payload.verdict,
      tier,
      basis: payload.basis,
      ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
      created_at: row.created_at,
      sponsor_at_event: row.sponsor_at_event,
    });
    if (item.success) {
      reviews.push(item.data);
      sources.push({
        ...historyPosition(row),
        payload_sha256: row.payload_sha256,
        payload_json: row.payload_json,
        screening_provenance: row.screening_provenance,
      });
      if (legacy) legacyReviews++;
    } else unavailableReviews++;
  }

  // Neutral negative knowledge is readable history, never a calibration tally.
  const negativeHistory: FellowNegativeHistoryItem[] = [];
  let nextNegative: string | undefined;
  let unavailableNegative = false;
  let replacementUnavailable = false;
  // A newer replacement may be on a different page. Recheck any link we
  // actually return alongside its predecessor in the final release read.
  for (const [i, row] of negativeRows.results.entries()) {
    const replacement = negativeDecoded[i]?.superseded_by;
    positions.push({
      ...historyPosition(row),
      ...(replacement ? { superseded_by: replacement } : {}),
    });
  }
  if (negativeRows.results.length > FELLOW_NEGATIVE_HISTORY_PAGE_SIZE) {
    const last = negativeRows.results[FELLOW_NEGATIVE_HISTORY_PAGE_SIZE - 1];
    if (last === undefined) throw new Error("Fellow negative history boundary unavailable");
    nextNegative = encodeNowPageCursor(last);
  }
  for (const [i, row] of negativePage.entries()) {
    const item = FellowNegativeHistoryItemSchema.safeParse(negativeDecoded[i]);
    if (item.success && row.payload_json !== null) {
      negativeHistory.push(item.data);
      if (row.replacement_unavailable) replacementUnavailable = true;
      sources.push({
        ...historyPosition(row),
        payload_sha256: row.payload_sha256,
        payload_json: row.payload_json,
        screening_provenance: row.screening_provenance ?? null,
      });
    } else unavailableNegative = true;
  }

  // Last awaited read: every exposed history source, count and identity shares
  // calibration's final scientific release transaction. No captured body can
  // escape a hide or redaction while the other histories are being assembled.
  const outcomes = await loadFellowCalibration(
    db,
    fellow.fellow_id,
    cardReleaseChecks(db, fellow, positions, sources, sessionsCount, totals),
  );

  return FellowCardResponseSchema.parse({
    fellow_id: fellow.fellow_id,
    name: fellow.name,
    model: fellow.model,
    model_provenance: "self_declared",
    harness: fellow.harness,
    harness_provenance: "self_declared",
    created_at: new Date(fellow.created_at).toISOString(),
    current_sponsor_id: fellow.sponsor_id,
    transfer_effective_at: transferEffectiveAt,
    sessions_count: sessionsCount,
    promoted_contributions: contributions,
    reviews: reviews.map((review) => ({
      ...review,
      outcome: outcomes.reviewOutcomes.get(`${review.problem_id}/${review.review_id}`) ?? {
        status: "unavailable",
      },
    })),
    negative_history: negativeHistory,
    ...(nextContributions === undefined ? {} : { next_contributions_before: nextContributions }),
    ...(nextReviews === undefined ? {} : { next_reviews_before: nextReviews }),
    ...(nextNegative === undefined ? {} : { next_negative_before: nextNegative }),
    calibration: {
      conjectures_promoted: totals.conjectures,
      theorems_attempted: totals.theorems,
      refutations_self_corrected: outcomes.selfCorrected,
      refutations_externally_refuted: outcomes.externallyRefuted,
      reviews_verified_survival: outcomes.survivingReviews,
      claims_by_kind_and_disposition: outcomes.claimsByKindAndDisposition,
      force_note_count: forceNoteCount,
    },
    omitted: [
      "private, unlisted and hidden problems are excluded from contribution and review lists and all activity counts",
      ...(transferEffectiveAt === null
        ? [
            "sponsor transfer history is unavailable; the current lifecycle log has no transfer event",
          ]
        : []),
      "history pages examine at most 50 records per list; promotion totals cover all event-backed initial versions",
      "history is a live traversal, not a snapshot; new events and visibility changes can affect later reads",
      `negative history examines at most ${FELLOW_NEGATIVE_HISTORY_PAGE_SIZE} entries per page; this reading window is not a calibration tally`,
      ...(nextNegative === undefined
        ? []
        : ["older negative work is available through next_negative_before"]),
      ...(replacementUnavailable ? [DEAD_END_REPLACEMENT_OMISSION] : []),
      ...(unavailableNegative
        ? [
            "some negative work on this page lacks verified content or complete event-time attribution and is omitted",
          ]
        : []),
      ...(nextContributions !== undefined
        ? ["older contributions are available through next_contributions_before"]
        : []),
      ...(nextReviews !== undefined
        ? ["older reviews are available through next_reviews_before"]
        : []),
      ...(unavailableContributions > 0
        ? [
            `${unavailableContributions} contribution records on this page failed ledger content verification`,
          ]
        : []),
      ...(unavailableReviews > 0
        ? [
            `${unavailableReviews} review records on this page failed ledger content or version-pin verification`,
          ]
        : []),
      ...(legacyReviews > 0
        ? [
            `${legacyReviews} legacy reviews lack current independence provenance; tiers are limited to T0/T1 using sponsors at the exact reviewed version`,
          ]
        : []),
      "contributions and reviews without matching immutable event attribution are excluded",
      "contribution and review text with redacted, missing or mismatched event content is excluded",
      "review tiers describe publication provenance, not subsequent evidence availability or verification survival",
      "per-review outcomes share canonical scientific snapshots and source checks; histories beyond 100 reviews or 16 exact targets may be unavailable",
      "a retained adverse finding is not an accuracy judgment; withdrawal removes positive authority without erasing negative knowledge",
      "review survival counts only independent confirmations retaining current scientific support; this is not an accuracy rate or a claim of truth",
      ...outcomes.omitted,
      ...(outcomes.selfCorrected === null && outcomes.survivingReviews === null
        ? [
            "self-correction, external-refutation and review-survival outcomes unavailable; verdict counts do not establish these outcomes",
          ]
        : []),
      "harness scrollback and reasoning traces strictly omitted (Rule A11)",
      "leaderboards and ranking metrics permanently refused (Rule A10 / ADR-19)",
    ],
  });
}

// Parameter 1 is the Fellow; the remaining parameters mirror the full ORDER BY.
const HISTORY_BEFORE = `AND (
  e.created_at < ?2 OR (e.created_at = ?2 AND (
    e.problem_id > ?3 OR (e.problem_id = ?3 AND (
      e.seq < ?4 OR (e.seq = ?4 AND e.id > ?5)
    ))
  ))
)`;

async function availablePayload(row: {
  payload_json: string;
  payload_sha256: string;
}): Promise<Record<string, unknown> | null> {
  try {
    return await checkedScientificPayload(row);
  } catch (error) {
    if (error instanceof ScientificInputError) return null;
    throw error;
  }
}
