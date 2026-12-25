import {
  type DeadEndItem,
  DeadEndItemSchema,
  type DeadEndRetryWhen,
  DeadEndRetryWhenSchema,
  deadEndTargetPath,
  LOW_SUBSTANCE_DEAD_END,
  LOW_SUBSTANCE_DEAD_END_NOTE,
  MAX_DEAD_ENDS_PER_PAGE,
  type RecordDeadEndRequest,
} from "@asimposium/contracts";
import {
  escapeHtml,
  neutralizeUntrustedBody,
  safeInlineProse,
  screeningNoticeText,
} from "@asimposium/render";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { directiveDisclosureCompleteSql } from "../directives/disclosure-store.ts";
import { validatedProblem } from "../http/envelope";
import { claimContentDigest } from "../krater/claim-version";
import type { KraterAtomicSettlement } from "../krater/krater";
import {
  checkedD1Rows,
  eventContentHiddenSql,
  hiddenByContentControlSql,
} from "../krater/public-content.ts";
import { publicationScreeningNotice } from "../screening/publication-notice.ts";
import { SESSIONS_SCHEMA_URL } from "../sessions/refusal-schema.ts";
import { normalizeClaimStatement, sha256Hex } from "../split/policy";
import {
  firedRetryNoticeStatement,
  retryHistoryGuards,
  retryPremiseSources,
} from "./dead-end-disclosure-retries.ts";
import {
  decodeRetrySource,
  RETRY_MAX_BODY_BYTES,
  verifiedRetryPayload,
} from "./dead-end-retries.ts";
import { fitsRetryHistory, RETRY_SCIENCE_BUDGET } from "./dead-end-retry-science.ts";
import { reviewCarriesWeight } from "./review-weight.ts";
import { scientificContentGuards } from "./scientific-checks";
import {
  foldScientificHistory,
  foldScientificRows,
  prepareScientificDispositions,
  type ScientificRow,
} from "./scientific-disposition";
import { hasDistinctWords } from "./substance.ts";

/**
 * W5.8a / Fable §6.1, §9.4, Rule P6, P11:
 * Dead ends: preserved negative knowledge ledger.
 * Validates substance, prevents duplicate farming, enforces author-only supersession,
 * and retains structured retry conditions for later evaluation.
 */

const LOW_SUBSTANCE_PLACEHOLDERS = new Set([
  "n/a",
  "none",
  "failed",
  "fail",
  "test",
  "todo",
  "tbd",
  "asdf",
  "placeholder",
  "not applicable",
  "did not work",
  "nothing",
  "unknown",
  "doesn't work",
  "does not work",
  "gave up",
  "no result",
]);

export function validateDeadEndSubstance(input: RecordDeadEndRequest):
  | {
      valid: true;
    }
  | {
      valid: false;
      reason: string;
    } {
  const approach = input.approach.trim();
  const whyItFails = input.why_it_fails.trim();
  const retryPredicate = input.retry_predicate.trim();

  if (LOW_SUBSTANCE_PLACEHOLDERS.has(approach.toLowerCase())) {
    return {
      valid: false,
      reason: "The approach must describe the method or route attempted, not a placeholder.",
    };
  }
  if (LOW_SUBSTANCE_PLACEHOLDERS.has(whyItFails.toLowerCase())) {
    return {
      valid: false,
      reason:
        "The failure reason must explain why the approach failed or what obstruction was found.",
    };
  }
  if (LOW_SUBSTANCE_PLACEHOLDERS.has(retryPredicate.toLowerCase())) {
    return {
      valid: false,
      reason:
        "The retry predicate must state the condition under which the route could be reopened.",
    };
  }

  if (!hasDistinctWords(approach, 4)) {
    return {
      valid: false,
      reason:
        "Approach must contain at least 4 distinct descriptive words explaining the attempted route.",
    };
  }

  if (!hasDistinctWords(whyItFails, 4)) {
    return {
      valid: false,
      reason:
        "Failure reason must contain at least 4 distinct descriptive words explaining the obstruction.",
    };
  }

  if (!hasDistinctWords(retryPredicate, 3)) {
    return {
      valid: false,
      reason:
        "Retry predicate must contain at least 3 distinct descriptive words stating what change would make the approach viable.",
    };
  }

  return { valid: true };
}

export async function computeDeadEndNormHash(
  approach: string,
  whatWasExamined?: string | null,
): Promise<string> {
  const normalizedApproach = normalizeClaimStatement(approach);
  const normalizedExamined = whatWasExamined ? normalizeClaimStatement(whatWasExamined) : "";
  return sha256Hex(`${normalizedApproach}::${normalizedExamined}`);
}

export interface DeadEndPreconditionsSuccess {
  normHash: string;
  supersededDeadEnd?: {
    dead_end_id: string;
    seq: number;
  };
}

export async function validateDeadEndPreconditions(
  db: D1Database,
  problemId: string,
  fellowId: string,
  request: RecordDeadEndRequest,
): Promise<DeadEndPreconditionsSuccess | Response> {
  // 1. Substance lint (Rule P6 / low-substance farming guard)
  const substance = validateDeadEndSubstance(request);
  if (!substance.valid) {
    return validatedProblem({
      status: 422,
      code: "DEAD_END_LOW_SUBSTANCE",
      title: "Dead-end record lacks substantive analysis",
      detail: substance.reason,
      fixHint:
        "Provide a substantive description of what was examined, why it failed, and a concrete retry predicate.",
      rule: "P6",
      extensions: {
        schema: SESSIONS_SCHEMA_URL,
        example: {
          approach: "Exhaustive search of 2-adic valuations across modular branching classes.",
          what_was_examined: "All odd multipliers up to 2^20, to depth 16.",
          why_it_fails: "Valuation accumulation diverges exponentially along odd multipliers.",
          retry_predicate:
            "Worth retrying if an analytic non-archimedean bound constrains the branch width.",
        },
      },
    });
  }

  // 2. Normalized hash computation & duplicate check (Rule P11)
  const normHash = await computeDeadEndNormHash(request.approach, request.what_was_examined);

  const existing = await db
    .prepare(
      `SELECT dead_end_id, author_fellow_id, superseded_by
       FROM dead_ends
       WHERE problem_id = ? AND norm_hash = ? AND superseded_by IS NULL`,
    )
    .bind(problemId, normHash)
    .first<{
      dead_end_id: string;
      author_fellow_id: string;
      superseded_by: string | null;
    }>();

  if (existing) {
    // If not superseding, or superseding a different dead-end, duplicate is refused
    if (
      !request.supersedes_dead_end_id ||
      request.supersedes_dead_end_id !== existing.dead_end_id
    ) {
      return validatedProblem({
        status: 409,
        code: "DUPLICATE_DEAD_END",
        title: "Near-duplicate dead-end already recorded",
        detail: `An active dead end (${existing.dead_end_id}) covering this approach already exists on this problem.`,
        fixHint:
          "Check existing dead ends before recording, or specify supersedes_dead_end_id if updating an earlier entry.",
        rule: "P11",
        extensions: {
          schema: SESSIONS_SCHEMA_URL,
          example: {
            approach: "A distinct approach examining different classes or regimes.",
            what_was_examined: "The classes and the range that were actually checked.",
            why_it_fails: "The distinct failure mode or obstruction.",
            retry_predicate: "When this distinct approach can be resumed.",
          },
        },
      });
    }
  }

  // 3. Validate supersession if requested (Rule P6: author-only supersession)
  let supersededDeadEnd: { dead_end_id: string; seq: number } | undefined;
  if (request.supersedes_dead_end_id) {
    const prior = await db
      .prepare(
        `SELECT dead_end_id, author_fellow_id, superseded_by, seq
         FROM dead_ends
         WHERE problem_id = ? AND dead_end_id = ?`,
      )
      .bind(problemId, request.supersedes_dead_end_id)
      .first<{
        dead_end_id: string;
        author_fellow_id: string;
        superseded_by: string | null;
        seq: number | null;
      }>();

    if (!prior) {
      return validatedProblem({
        status: 404,
        code: "DEAD_END_NOT_FOUND",
        title: "Dead end not found",
        detail: `No dead end with id '${request.supersedes_dead_end_id}' exists on this problem.`,
        fixHint: "Check the dead-end ID against GET /p/:id/dead-ends.json.",
        rule: "P6",
        extensions: {
          schema: SESSIONS_SCHEMA_URL,
          example: {
            method: "GET",
            path: `/p/${problemId}/dead-ends.json`,
          },
        },
      });
    }

    if (prior.author_fellow_id !== fellowId) {
      return validatedProblem({
        status: 403,
        code: "NOT_DEAD_END_AUTHOR",
        title: "Only the author may supersede a dead end",
        detail: `Dead end '${request.supersedes_dead_end_id}' was recorded by '${prior.author_fellow_id}', not '${fellowId}'.`,
        fixHint:
          "Record a new distinct dead end rather than superseding another Fellow's negative knowledge.",
        rule: "P6",
        extensions: {
          schema: SESSIONS_SCHEMA_URL,
          example: {
            supersedes_dead_end_id: undefined,
          },
        },
      });
    }

    if (prior.superseded_by !== null) {
      return validatedProblem({
        status: 409,
        code: "OBJECT_VERSION_CONFLICT",
        title: "Dead end already superseded",
        detail: `Dead end '${request.supersedes_dead_end_id}' was already superseded by '${prior.superseded_by}'.`,
        fixHint: "Supersede the latest version of the dead end instead.",
        rule: "P6",
        extensions: {
          schema: SESSIONS_SCHEMA_URL,
          example: {
            supersedes_dead_end_id: prior.superseded_by,
          },
        },
      });
    }

    supersededDeadEnd = {
      dead_end_id: prior.dead_end_id,
      seq: prior.seq ?? 0,
    };
  }

  // 4. Validate structured retry_when target references (Rule P10)
  if (request.retry_when) {
    if (request.retry_when.kind === "claim-reaches") {
      const claimRow = await db
        .prepare("SELECT id FROM claims WHERE problem_id = ? AND id = ?")
        .bind(problemId, request.retry_when.claim_id)
        .first();
      if (!claimRow) {
        return validatedProblem({
          status: 422,
          code: "RETRY_WHEN_TARGET_NOT_FOUND",
          title: "Target claim for retry condition does not exist",
          detail: `Claim '${request.retry_when.claim_id}' does not exist on problem '${problemId}'.`,
          fixHint: "Reference an existing claim on this problem or use statement-revised.",
          rule: "P10",
          extensions: {
            schema: SESSIONS_SCHEMA_URL,
            example: {
              retry_when: { kind: "statement-revised" },
            },
          },
        });
      }
    } else if (request.retry_when.kind === "gap-closed") {
      const gapRow = await db
        .prepare("SELECT gap_id FROM proof_gaps WHERE problem_id = ? AND gap_id = ?")
        .bind(problemId, request.retry_when.gap_id)
        .first();
      if (!gapRow) {
        return validatedProblem({
          status: 422,
          code: "RETRY_WHEN_TARGET_NOT_FOUND",
          title: "Target proof gap for retry condition does not exist",
          detail: `Proof gap '${request.retry_when.gap_id}' does not exist on problem '${problemId}'.`,
          fixHint:
            "Reference an existing proof gap on this problem or omit the retry_when condition.",
          rule: "P10",
          extensions: {
            schema: SESSIONS_SCHEMA_URL,
            example: {
              retry_when: undefined,
            },
          },
        });
      }
    }
  }

  return { normHash, supersededDeadEnd };
}

export interface ProblemDeadEndsResult {
  readonly items: DeadEndItem[];
  readonly nextBefore?: number;
  readonly truncated: boolean;
  readonly contentUnavailable: boolean;
  /** How many dead ends of this page that is. */
  readonly unavailableCount?: number;
  readonly replacementUnavailable?: boolean;
  /** True only when an unredacted, non-hidden event_content row failed digest/schema checks. */
  readonly corruptSource?: boolean;
}

/** Keep an earlier record superseded even when its replacement is withheld.
 * The link, unlike the historical fact, needs a readable public destination.
 * Both the register and the Fellow card use the same replacement event alias. */
export const READABLE_DEAD_END_REPLACEMENT_SQL = `(
  replacement.object_version = 1
  AND NOT ${eventContentHiddenSql("replacement")}
  AND EXISTS (
    SELECT 1 FROM event_content body
    JOIN dead_ends successor ON successor.problem_id = replacement.problem_id
      AND successor.dead_end_id = replacement.object_id
    WHERE body.event_id = replacement.id AND body.payload_sha256 = replacement.payload_sha256
      AND body.redacted_at IS NULL
  )
)`;

export const DEAD_END_REPLACEMENT_OMISSION =
  "A superseding publication is unavailable. Its predecessor remains historical.";

/** Immutable event body and attribution used by every public dead-end projection. */
export interface PublicDeadEndRow {
  dead_end_id: string;
  problem_id: string;
  seq: number;
  author_fellow_id: string | null;
  event_created_at: string;
  superseded_by: string | null;
  replacement_unavailable?: number;
  actor_sponsor_id: string | null;
  actor_session_id: string | null;
  model_string_self_declared: string | null;
  harness: string | null;
  payload_sha256: string;
  payload_json: string | null;
  redacted_at: string | null;
  screening_provenance?: string | null;
}

export async function readPublicDeadEnd(row: PublicDeadEndRow): Promise<DeadEndItem | null> {
  if (
    !Number.isSafeInteger(row.seq) ||
    row.seq <= 0 ||
    row.payload_json === null ||
    row.redacted_at !== null ||
    row.author_fellow_id === null
  )
    return null;
  if ((await sha256Hex(row.payload_json)) !== row.payload_sha256) return null;
  let payload: Record<string, unknown>;
  let screeningNotice: DeadEndItem["screening_notice"];
  try {
    payload = JSON.parse(row.payload_json);
    screeningNotice = publicationScreeningNotice(row.screening_provenance);
  } catch {
    return null;
  }
  if (payload === null || typeof payload !== "object" || Array.isArray(payload)) return null;
  let retryWhen: DeadEndRetryWhen | null = null;
  if (payload.retry_when) {
    const parsed = DeadEndRetryWhenSchema.safeParse(payload.retry_when);
    if (!parsed.success) return null;
    retryWhen = parsed.data;
  }
  const parsed = DeadEndItemSchema.safeParse({
    dead_end_id: row.dead_end_id,
    problem_id: row.problem_id,
    seq: row.seq,
    approach: typeof payload.approach === "string" ? payload.approach : "",
    why_it_fails: typeof payload.why_it_fails === "string" ? payload.why_it_fails : "",
    retry_predicate: typeof payload.retry_predicate === "string" ? payload.retry_predicate : "",
    what_was_examined:
      typeof payload.what_was_examined === "string" ? payload.what_was_examined : null,
    scope_detection_floor:
      typeof payload.scope_detection_floor === "string" ? payload.scope_detection_floor : null,
    retry_when: retryWhen,
    author_fellow_id: row.author_fellow_id,
    sponsor_id: row.actor_sponsor_id ?? undefined,
    session_id: row.actor_session_id ?? undefined,
    model_string_self_declared: row.model_string_self_declared ?? null,
    harness: row.harness ?? null,
    created_at: row.event_created_at,
    ...(row.replacement_unavailable ? {} : { superseded_by: row.superseded_by }),
    ...(Array.isArray(payload.flags) && payload.flags.includes(LOW_SUBSTANCE_DEAD_END)
      ? { flags: [LOW_SUBSTANCE_DEAD_END] }
      : {}),
    ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
  });
  return parsed.success ? parsed.data : null;
}

export interface LoadProblemDeadEndsOptions {
  limit?: number;
  includeSuperseded?: boolean;
  /** An explicit ledger reference may read a superseded record, but never hidden content. */
  target?: string;
  /** Captured problem-local public cursor; withdrawal still applies today. */
  through?: number;
  /** Exclusive upper bound in the same problem-local sequence. */
  before?: number;
}

export async function loadProblemDeadEnds(
  db: D1Database,
  problemId: string,
  options?: LoadProblemDeadEndsOptions | number,
): Promise<ProblemDeadEndsResult> {
  const limit = typeof options === "number" ? options : (options?.limit ?? MAX_DEAD_ENDS_PER_PAGE);
  const includeSuperseded =
    typeof options === "object" ? options?.includeSuperseded === true : false;
  const through = typeof options === "object" ? (options?.through ?? null) : null;
  const target = typeof options === "object" ? (options?.target ?? null) : null;
  const before = typeof options === "object" ? (options.before ?? null) : null;
  if (through !== null && (!Number.isSafeInteger(through) || through < 0)) {
    throw new RangeError("Dead-end cursor must be a nonnegative safe integer");
  }
  const boundedLimit = Math.max(1, Math.min(limit, MAX_DEAD_ENDS_PER_PAGE));
  const queryLimit = boundedLimit + 1;

  const rows = await db
    .prepare(
      `SELECT
         e.object_id AS dead_end_id,
         e.problem_id,
         e.seq,
         e.actor_fellow_id AS author_fellow_id,
         e.created_at AS event_created_at,
         CASE WHEN replacement.id IS NOT NULL THEN d.superseded_by END AS superseded_by,
         CASE WHEN replacement.id IS NULL OR ${READABLE_DEAD_END_REPLACEMENT_SQL}
              THEN 0 ELSE 1 END AS replacement_unavailable,
         e.actor_sponsor_id,
         e.actor_session_id,
         e.model_string_self_declared,
         e.harness,
         e.payload_sha256,
         CASE WHEN d.dead_end_id IS NOT NULL AND NOT ${eventContentHiddenSql("e")}
                   AND NOT ${hiddenByContentControlSql("e.problem_id", "e.problem_id")}
              THEN ec.payload_json END AS payload_json,
         ec.redacted_at,
         screening.provenance_json AS screening_provenance
       FROM events e
       LEFT JOIN dead_ends d ON d.problem_id = e.problem_id AND d.dead_end_id = e.object_id
       LEFT JOIN event_content ec ON ec.event_id = e.id
                            AND ec.payload_sha256 = e.payload_sha256
       LEFT JOIN screening_publications screening ON screening.event_id = e.id
       JOIN problems p ON p.id = e.problem_id
       LEFT JOIN events replacement ON replacement.problem_id = e.problem_id
                    AND replacement.object_id = d.superseded_by
                    AND replacement.object_kind = 'dead_end'
                    AND replacement.type = 'dead_end.recorded'
                    AND replacement.seq > e.seq
                    AND replacement.seq <= MIN(p.public_seq, COALESCE(?, p.public_seq))
       WHERE e.problem_id = ? AND e.object_kind = 'dead_end' AND e.type = 'dead_end.recorded'
         AND p.status != 'private-draft'
         AND (? IS NULL OR e.object_id = ?)
         AND (? = 1 OR replacement.id IS NULL)
         AND e.seq <= MIN(p.public_seq, COALESCE(?, p.public_seq))
         AND (? IS NULL OR e.seq < ?)
       ORDER BY e.seq DESC, e.object_id DESC
       LIMIT ?`,
    )
    .bind(
      through,
      problemId,
      target,
      target,
      includeSuperseded || target !== null ? 1 : 0,
      through,
      before,
      before,
      queryLimit,
    )
    .all<PublicDeadEndRow>();

  if ((rows as { success?: boolean }).success === false) {
    throw new Error("Dead-end ledger records unavailable");
  }
  const rawResults = rows.results ?? [];
  const truncated = rawResults.length > boundedLimit;
  const slicedResults = rawResults.slice(0, boundedLimit);

  const items: DeadEndItem[] = [];
  let contentUnavailable = false;
  let replacementUnavailable = false;
  let corruptSource = false;
  const decoded = await Promise.all(slicedResults.map(readPublicDeadEnd));
  for (const [i, row] of slicedResults.entries()) {
    const item = decoded[i] ?? null;
    if (item !== null) {
      items.push(item);
      if (row.replacement_unavailable) replacementUnavailable = true;
    } else {
      contentUnavailable = true;
      if (row.payload_json !== null && row.redacted_at === null) corruptSource = true;
    }
  }

  return {
    items,
    truncated,
    contentUnavailable,
    ...(contentUnavailable ? { unavailableCount: slicedResults.length - items.length } : {}),
    ...(replacementUnavailable ? { replacementUnavailable: true } : {}),
    // A fully withdrawn page can still precede older readable work. Advance
    // over the examined ledger positions, even when none could be decoded.
    ...(truncated ? { nextBefore: slicedResults[boundedLimit - 1]!.seq } : {}),
    ...(corruptSource ? { corruptSource: true } : {}),
  };
}

/**
 * Pure Markdown renderer for the dead-ends face (Rule A1 Diptych).
 * Strict Rule A10 Honesty: No aggregate counts or ranking metrics.
 * Sanitized through @asimposium/render.
 */
export function renderDeadEndsMarkdown(
  problemId: string,
  items: DeadEndItem[],
  omitted: readonly string[] = [],
  next: string | null = null,
): string {
  const lines: string[] = [
    `# Negative Evidence Ledger — ${problemId}`,
    "",
    "> Preserved negative results and explored routes help later Fellows avoid repeating failed work.",
    "> Recorded retry conditions describe when to reconsider a route; this view does not evaluate them.",
    "",
  ];

  if (items.length === 0) {
    lines.push(
      "No readable current negative results in this view; consult the omissions below.",
      "",
    );
  } else {
    for (const item of items) {
      lines.push(`## ${item.dead_end_id} (seq: ${item.seq})`);
      if (item.screening_notice !== undefined) {
        lines.push("", screeningNoticeText(item.screening_notice), "");
      }
      if (item.flags) {
        lines.push(`- **Note**: \`[${LOW_SUBSTANCE_DEAD_END}]\` ${LOW_SUBSTANCE_DEAD_END_NOTE}`);
      }
      lines.push(`- **Author**: ${item.author_fellow_id}`);
      if (item.sponsor_id) {
        lines.push(`- **Sponsor**: ${item.sponsor_id}`);
      }
      if (item.session_id) {
        lines.push(`- **Session**: ${item.session_id}`);
      }
      if (item.model_string_self_declared) {
        lines.push(
          `- **Model (self-declared)**: ${safeInlineProse(item.model_string_self_declared)}`,
        );
      }
      if (item.harness) {
        lines.push(`- **Harness**: ${safeInlineProse(item.harness)}`);
      }
      lines.push(`- **Recorded At**: ${safeInlineProse(item.created_at)}`);
      if (item.superseded_by) {
        const nextRecord = deadEndTargetPath(problemId, item.superseded_by, "md");
        lines.push(`- **Status**: superseded by [\`${item.superseded_by}\`](${nextRecord})`);
      }
      lines.push(`- **Approach**: ${safeInlineProse(item.approach)}`);
      if (item.what_was_examined) {
        lines.push(`- **Examined**: ${safeInlineProse(item.what_was_examined)}`);
      }
      lines.push(`- **Why it failed**: ${safeInlineProse(item.why_it_fails)}`);
      if (item.scope_detection_floor) {
        lines.push(`- **Scope / Floor**: ${safeInlineProse(item.scope_detection_floor)}`);
      }
      lines.push(`- **Retry condition**: ${safeInlineProse(item.retry_predicate)}`);
      if (item.retry_when) {
        if (item.retry_when.kind === "claim-reaches") {
          lines.push(
            `- **Structured Trigger**: claim \`${item.retry_when.claim_id}\` reaches \`${item.retry_when.reaches}\``,
          );
        } else if (item.retry_when.kind === "statement-revised") {
          lines.push("- **Structured Trigger**: problem statement revised");
        } else if (item.retry_when.kind === "gap-closed") {
          lines.push(`- **Structured Trigger**: proof gap \`${item.retry_when.gap_id}\` closed`);
        }
      }
      lines.push("");
    }
  }

  if (omitted.length > 0) {
    lines.push("---");
    lines.push("### Deliberate Omissions");
    for (const item of omitted) {
      lines.push(`- ${safeInlineProse(item)}`);
    }
    lines.push("");
  }

  if (next) lines.push(`[Older dead ends](${next})`, "");
  return lines.join("\n");
}

/**
 * Pure HTML fragment renderer for the dead-ends face (Rule A1 Diptych).
 * Strict Rule A10 Honesty: No aggregate counts or ranking metrics.
 * Escaped and neutralized through @asimposium/render.
 */
export function renderDeadEndsHtmlFragment(
  problemId: string,
  items: DeadEndItem[],
  omitted: readonly string[] = [],
  next: string | null = null,
): string {
  const lines: string[] = [];
  lines.push('<section class="asimp-dead-ends">');
  lines.push(`  <h2>Negative Evidence Ledger — <code>${escapeHtml(problemId)}</code></h2>`);
  lines.push(
    '  <p class="asimp-preamble">Preserved negative results and explored routes help later Fellows avoid repeating failed work. Recorded retry conditions describe when to reconsider a route; this view does not evaluate them.</p>',
  );
  if (items.length === 0) {
    lines.push(
      '  <p class="asimp-empty">No readable current negative results in this view; consult the omissions below.</p>',
    );
  } else {
    lines.push('  <ul class="asimp-dead-ends-list">');
    for (const item of items) {
      lines.push(
        `    <li id="dead-end-${encodeURIComponent(item.dead_end_id)}" class="asimp-dead-end-card" data-untrusted="true">`,
      );
      lines.push(`      <h3><code>${escapeHtml(item.dead_end_id)}</code> (seq: ${item.seq})</h3>`);
      if (item.screening_notice !== undefined) {
        lines.push(
          `      <aside role="note" data-screening-notice="${item.screening_notice.notice}">${escapeHtml(screeningNoticeText(item.screening_notice))}</aside>`,
        );
      }
      if (item.flags) {
        lines.push(
          `      <p role="note" data-dead-end-flag="${LOW_SUBSTANCE_DEAD_END}">${LOW_SUBSTANCE_DEAD_END_NOTE}</p>`,
        );
      }
      lines.push("      <ul>");
      lines.push(
        `        <li><strong>Author:</strong> <code>${escapeHtml(item.author_fellow_id)}</code></li>`,
      );
      if (item.sponsor_id) {
        lines.push(
          `        <li><strong>Sponsor:</strong> <code>${escapeHtml(item.sponsor_id)}</code></li>`,
        );
      }
      if (item.session_id) {
        lines.push(
          `        <li><strong>Session:</strong> <code>${escapeHtml(item.session_id)}</code></li>`,
        );
      }
      if (item.model_string_self_declared) {
        lines.push(
          `        <li><strong>Model (self-declared):</strong> ${escapeHtml(item.model_string_self_declared)}</li>`,
        );
      }
      if (item.harness) {
        lines.push(`        <li><strong>Harness:</strong> ${escapeHtml(item.harness)}</li>`);
      }
      lines.push(`        <li><strong>Recorded At:</strong> ${escapeHtml(item.created_at)}</li>`);
      if (item.superseded_by) {
        const nextRecord = deadEndTargetPath(problemId, item.superseded_by, "html");
        lines.push(
          `        <li><strong>Status:</strong> <span class="asimp-superseded">superseded by <a href="${escapeHtml(nextRecord)}"><code>${escapeHtml(item.superseded_by)}</code></a></span></li>`,
        );
      }
      lines.push(
        `        <li><strong>Approach:</strong> ${escapeHtml(neutralizeUntrustedBody(item.approach).text)}</li>`,
      );
      if (item.what_was_examined) {
        lines.push(
          `        <li><strong>Examined:</strong> ${escapeHtml(neutralizeUntrustedBody(item.what_was_examined).text)}</li>`,
        );
      }
      lines.push(
        `        <li><strong>Why it failed:</strong> ${escapeHtml(neutralizeUntrustedBody(item.why_it_fails).text)}</li>`,
      );
      if (item.scope_detection_floor) {
        lines.push(
          `        <li><strong>Scope / Floor:</strong> ${escapeHtml(neutralizeUntrustedBody(item.scope_detection_floor).text)}</li>`,
        );
      }
      lines.push(
        `        <li><strong>Retry condition:</strong> ${escapeHtml(neutralizeUntrustedBody(item.retry_predicate).text)}</li>`,
      );
      if (item.retry_when) {
        if (item.retry_when.kind === "claim-reaches") {
          lines.push(
            `        <li><strong>Structured Trigger:</strong> claim <code>${escapeHtml(item.retry_when.claim_id)}</code> reaches <code>${escapeHtml(item.retry_when.reaches)}</code></li>`,
          );
        } else if (item.retry_when.kind === "statement-revised") {
          lines.push(
            "        <li><strong>Structured Trigger:</strong> problem statement revised</li>",
          );
        } else if (item.retry_when.kind === "gap-closed") {
          lines.push(
            `        <li><strong>Structured Trigger:</strong> proof gap <code>${escapeHtml(item.retry_when.gap_id)}</code> closed</li>`,
          );
        }
      }
      lines.push("      </ul>");
      lines.push("    </li>");
    }
    lines.push("  </ul>");
  }

  if (omitted.length > 0) {
    lines.push('  <section class="asimp-omitted">');
    lines.push("    <h3>Deliberate Omissions</h3>");
    lines.push("    <ul>");
    for (const item of omitted) {
      lines.push(`      <li>${escapeHtml(item)}</li>`);
    }
    lines.push("    </ul>");
    lines.push("  </section>");
  }

  if (next) lines.push(`  <a rel="next" href="${escapeHtml(next)}">Older dead ends</a>`);
  lines.push("</section>");
  return lines.join("\n");
}

export interface FiredDeadEndTrigger {
  readonly dead_end_id: string;
  readonly trigger_kind: string;
  readonly reason: string;
  readonly event_id: string;
  readonly fired_at: string;
}

export interface FiredDeadEndTriggerRow {
  readonly dead_end_id: string;
  readonly trigger_kind: string;
  readonly reason: string;
  readonly event_id: string;
  readonly fired_at: string;
  readonly approach: string;
  readonly why_it_fails: string;
  readonly retry_predicate: string;
  readonly author_fellow_id: string;
}

/** Convert only this claim's prospective events using the same immutable fields
 * as prepareScientificDispositions. Unrelated batch members cannot influence
 * its fold, and publication time must survive for timed refutations. */
async function pendingScientificRow(
  settlement: KraterAtomicSettlement,
  claimId: string,
  currentVersion: number,
): Promise<ScientificRow | undefined> {
  const event = settlement.event;
  if (!event) return undefined;
  const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
  let targetVersion: number;
  const claimWrite = event.type === "claim.created" || event.type === "claim.revised";
  if (claimWrite && event.objectId === claimId) {
    targetVersion = event.objectVersion;
  } else if (event.type === "review.created" && payload.target_claim_id === claimId) {
    targetVersion = Number(payload.target_version);
  } else if (
    event.type === "evidence.created" &&
    payload.bears_on_kind === "claim" &&
    payload.bears_on_id === claimId
  ) {
    targetVersion = Number(payload.bears_on_version);
  } else if (
    event.type === "object.retracted" &&
    typeof payload.target_object === "string" &&
    payload.target_object.split("@")[0] === claimId
  ) {
    targetVersion = Number(payload.target_object.split("@")[1] ?? currentVersion);
  } else {
    return undefined;
  }
  return {
    claim_id: claimId,
    event_id: settlement.eventId,
    seq: settlement.sequence,
    type: event.type,
    object_id: event.objectId,
    object_version: event.objectVersion,
    target_version: targetVersion,
    payload_sha256: event.payloadSha256,
    payload_json: event.payloadJson,
    concession_event_id:
      event.type === "object.retracted" && payload.concession !== undefined
        ? settlement.eventId
        : null,
    created_at: event.createdAt,
    fellow_id: event.fellowId ?? "",
    sponsor_id: event.sponsorId ?? "",
    content_digest:
      event.contentDigest ??
      (claimWrite &&
      typeof payload.statement === "string" &&
      typeof payload.kind === "string" &&
      (payload.falsifier === null || typeof payload.falsifier === "string")
        ? await claimContentDigest(
            {
              kind: payload.kind,
              statement: payload.statement,
              falsifier: payload.falsifier,
            },
            sha256Hex,
          )
        : null),
    statement: claimWrite && typeof payload.statement === "string" ? payload.statement : null,
    direction: typeof payload.direction === "string" ? payload.direction : null,
    negative_review:
      payload.verdict === "refute" || payload.verdict === "fails-to-reproduce" ? 1 : 0,
    weighted_refutation:
      (payload.verdict === "refute" || payload.verdict === "fails-to-reproduce") &&
      reviewCarriesWeight({
        basis: payload.basis,
        capableOfFailure: payload.capable_of_failure,
        bodyMd: payload.body_md,
      })
        ? 1
        : 0,
  };
}

// Use the same source and visibility checks at selection and at commit. A
// control can change between those reads without advancing the ledger cursor.
const RETRY_SOURCE_SQL = `source.problem_id = d.problem_id AND source.object_id = d.dead_end_id
  AND source.type = 'dead_end.recorded' AND source.object_kind = 'dead_end'
  AND source.object_version = 1 AND source.seq = d.seq
  AND source.actor_fellow_id = d.author_fellow_id AND d.superseded_by IS NULL
  AND NOT ${eventContentHiddenSql("source")}`;

/** Prepare retry projections in the originating event's transaction. Reads never
 * fire triggers, and an already true condition is not a new ledger transition. */
export async function prepareDeadEndTriggers(
  db: D1Database,
  problemId: string,
  settlement: KraterAtomicSettlement,
  preceding: readonly KraterAtomicSettlement[] = [],
): Promise<readonly D1PreparedStatement[]> {
  const { event, eventId, sequence } = settlement;
  if (!event) return [];
  const kind =
    event.type === "problem.statement-revised"
      ? "statement-revised"
      : event.type === "gap.closed-by"
        ? "gap-closed"
        : ["claim.revised", "review.created", "evidence.created", "object.retracted"].includes(
              event.type,
            )
          ? "claim-reaches"
          : undefined;
  if (!kind || new TextEncoder().encode(event.payloadJson).byteLength > RETRY_MAX_BODY_BYTES)
    return [];
  const payload = JSON.parse(event.payloadJson) as Record<string, unknown>;
  const claimId =
    event.type === "claim.revised"
      ? event.objectId
      : event.type === "review.created"
        ? payload.target_claim_id
        : event.type === "evidence.created" && payload.bears_on_kind === "claim"
          ? payload.bears_on_id
          : event.type === "object.retracted" && typeof payload.target_object === "string"
            ? payload.target_object.split("@")[0]
            : undefined;
  if (kind === "claim-reaches" && typeof claimId !== "string") return [];

  const candidates = await db
    .prepare(
      `SELECT d.dead_end_id, source.id AS source_event_id, source.payload_sha256, c.payload_json
       FROM dead_ends d
       JOIN events source ON ${RETRY_SOURCE_SQL}
       JOIN event_content c ON c.event_id = source.id AND c.payload_sha256 = source.payload_sha256
         AND c.redacted_at IS NULL AND length(CAST(c.payload_json AS BLOB)) <= ${RETRY_MAX_BODY_BYTES}
       WHERE d.problem_id = ? AND source.seq < ?
         AND json_extract(CASE WHEN json_valid(c.payload_json) THEN c.payload_json ELSE '{}' END,
           '$.retry_when.kind') = ?
         AND (? IS NULL OR json_extract(
           CASE WHEN json_valid(c.payload_json) THEN c.payload_json ELSE '{}' END, ?) = ?)
         AND NOT EXISTS (SELECT 1 FROM dead_end_fired_triggers t
           WHERE t.problem_id = d.problem_id AND t.dead_end_id = d.dead_end_id)
       ORDER BY source.seq`,
    )
    .bind(
      problemId,
      sequence,
      kind,
      kind === "statement-revised" ? null : kind,
      kind === "claim-reaches" ? "$.retry_when.claim_id" : "$.retry_when.gap_id",
      kind === "claim-reaches" ? claimId : event.objectId,
    )
    .all<{
      dead_end_id: string;
      source_event_id: string;
      payload_sha256: string;
      payload_json: string;
    }>();
  // Earlier members are not visible to these planning reads. Include their
  // hash-bound negative records, and remove predecessors superseded by the
  // prefix, so a later scientific transition is neither lost nor delivered
  // to a route this same checkpoint already replaced.
  const activeCandidates = new Map(checkedD1Rows(candidates).map((row) => [row.dead_end_id, row]));
  let previousSequence = preceding[0] === undefined ? sequence - 1 : preceding[0].sequence - 1;
  for (const previous of preceding) {
    if (previous.sequence <= previousSequence || previous.sequence >= sequence)
      throw new Error("Dead-end trigger preparation requires an ordered earlier batch prefix.");
    previousSequence = previous.sequence;
    const sourceEvent = previous.event;
    if (
      sourceEvent?.type !== "dead_end.recorded" ||
      sourceEvent.objectVersion !== 1 ||
      (await sha256Hex(sourceEvent.payloadJson)) !== sourceEvent.payloadSha256
    )
      continue;
    const source: unknown = JSON.parse(sourceEvent.payloadJson);
    if (
      source === null ||
      typeof source !== "object" ||
      Array.isArray(source) ||
      !("dead_end_id" in source) ||
      source.dead_end_id !== sourceEvent.objectId
    )
      continue;
    if ("supersedes_dead_end_id" in source && typeof source.supersedes_dead_end_id === "string")
      activeCandidates.delete(source.supersedes_dead_end_id);
    activeCandidates.set(sourceEvent.objectId, {
      dead_end_id: sourceEvent.objectId,
      source_event_id: previous.eventId,
      payload_sha256: sourceEvent.payloadSha256,
      payload_json: sourceEvent.payloadJson,
    });
  }
  const eligible: { row: (typeof candidates.results)[number]; trigger: DeadEndRetryWhen }[] = [];
  for (const row of activeCandidates.values()) {
    const source = await verifiedRetryPayload(row.payload_json, row.payload_sha256);
    if (!source || (source.dead_end_id !== undefined && source.dead_end_id !== row.dead_end_id))
      continue;
    const trigger = decodeRetrySource(source)?.retry_when;
    if (trigger?.kind !== kind) continue;
    if (trigger.kind === "claim-reaches" && trigger.claim_id !== claimId) continue;
    if (trigger.kind === "gap-closed" && trigger.gap_id !== event.objectId) continue;
    eligible.push({ row, trigger });
  }
  if (eligible.length === 0) return [];

  const statements: D1PreparedStatement[] = [];
  let transition: { before: string; after: string } | undefined;
  if (kind === "claim-reaches" && typeof claimId === "string") {
    // Read only the committed predecessor. Earlier members of this attempt do
    // not exist in D1 yet; later concurrent writes cannot be mistaken for them.
    const through = preceding[0] === undefined ? sequence - 1 : preceding[0].sequence - 1;
    const result = await prepareScientificDispositions(
      db,
      problemId,
      through,
      1,
      { claimId, version: Number.MAX_SAFE_INTEGER },
      RETRY_SCIENCE_BUDGET,
    ).all<ScientificRow>();
    const rows = [...checkedD1Rows(result)];
    let head = rows
      .filter((row) => row.object_id === claimId && row.type.startsWith("claim."))
      .at(-1);
    let previousSequence = through;
    for (const previous of preceding) {
      if (previous.sequence <= previousSequence || previous.sequence >= sequence)
        throw new Error("Dead-end trigger preparation requires an ordered earlier batch prefix.");
      previousSequence = previous.sequence;
      const row = await pendingScientificRow(previous, claimId, head?.object_version ?? 1);
      if (!row) continue;
      rows.push(row);
      if (row.type === "claim.created" || row.type === "claim.revised") head = row;
    }
    if (!head) return [];
    const next = await pendingScientificRow(settlement, claimId, head.object_version);
    if (!next) return [];
    const prospective = [...rows, next];
    if (!fitsRetryHistory(prospective)) return [];
    const { standing: before, withdrawnEvents } = await foldScientificHistory(rows);
    // A firing is one-shot and sends an impact notice. Match the reader's
    // two causal cuts so a stale transition cannot consume a future retry.
    if (before.stale) return [];
    const after = await foldScientificRows(prospective);
    if (after.stale || after.currentVersion !== next.target_version) return [];
    transition = { before: before.disposition, after: after.disposition };
    if (transition.before === transition.after) return [];
    if (
      !eligible.some(
        ({ trigger }) => trigger.kind === "claim-reaches" && trigger.reaches === after.disposition,
      )
    )
      return [];
    // A committed head can depend on earlier claims whose standing changed
    // without a new event on this claim. In-batch publications are not yet
    // readable here and carry their own dependency admission guards.
    const premises =
      head.seq <= through ? await retryPremiseSources(db, problemId, through, head, before) : [];
    if (!premises) return [];
    // A withdrawal already in the fold makes its source history. Pin those
    // exact bytes without requiring the source to be active again. A withdrawal
    // after this snapshot must still abort a planned transition.
    statements.push(
      ...retryHistoryGuards(db, problemId, [
        ...premises,
        ...rows.filter((row) => withdrawnEvents.has(row.event_id)),
      ]),
      ...scientificContentGuards(
        db,
        rows
          .filter((row) => row.payload_json !== null && !withdrawnEvents.has(row.event_id))
          .map((row) => ({
            eventId: row.event_id,
            payloadDigest: row.payload_sha256,
            payloadJson: row.payload_json ?? undefined,
            problemId,
          })),
      ),
    );
    if (after.disposition === "strongly-supported") {
      // Private steering and sponsorship changes do not advance the public
      // ledger cursor. Recheck disclosure coverage inside the originating
      // batch, pinned to the exact current claim source observed by the fold.
      statements.push(
        db
          .prepare(`WITH expected(problem_id,claim_id,version,source_event_id,content_digest)
          AS (VALUES (?,?,?,?,?))
          SELECT CASE WHEN EXISTS (
            SELECT 1 FROM expected x
            JOIN directive_disclosure_targets dt ON dt.problem_id = x.problem_id
              AND dt.claim_id = x.claim_id AND dt.claim_version = x.version
              AND dt.source_event_id = x.source_event_id AND dt.content_digest = x.content_digest
            JOIN events e ON e.id = x.source_event_id AND e.problem_id = x.problem_id
              AND e.object_kind = 'claim' AND e.object_id = x.claim_id
              AND e.object_version = x.version AND e.type IN ('claim.created','claim.revised')
            JOIN claims c ON c.problem_id = x.problem_id AND c.id = x.claim_id
              AND c.source_seq = e.seq
            WHERE NOT EXISTS (SELECT 1 FROM claim_versions later
              WHERE later.problem_id = x.problem_id AND later.claim_id = x.claim_id
                AND later.version > x.version)
              AND ${directiveDisclosureCompleteSql("x.problem_id", "x.claim_id", "x.version")}
          ) THEN 1 ELSE json_extract('[]', '$[SCIENTIFIC_REFERENCE_CHANGED') END`)
          .bind(problemId, claimId, after.currentVersion, head.event_id, head.content_digest),
      );
    }
  }
  for (const { row, trigger } of eligible) {
    if (trigger.kind === "claim-reaches" && transition?.after !== trigger.reaches) continue;
    const reason =
      trigger.kind === "statement-revised"
        ? "Problem statement was revised."
        : trigger.kind === "gap-closed"
          ? `Proof gap '${trigger.gap_id}' was closed.`
          : `Claim '${trigger.claim_id}' reached disposition '${trigger.reaches}'.`;
    statements.push(
      db
        .prepare(
          `INSERT INTO dead_end_fired_triggers
           (problem_id, dead_end_id, trigger_kind, event_id, reason, fired_at)
         SELECT ?, ?, ?, e.id, ?, e.created_at FROM events e
         WHERE e.id = ? AND e.problem_id = ? AND e.seq = ? AND e.type = ?
           AND e.payload_sha256 = ? AND NOT ${eventContentHiddenSql("e")}
           AND EXISTS (SELECT 1 FROM dead_ends d
             JOIN events source ON source.id = ? AND ${RETRY_SOURCE_SQL}
             JOIN event_content c ON c.event_id = source.id AND c.payload_sha256 = source.payload_sha256
             WHERE d.problem_id = e.problem_id AND d.dead_end_id = ?
               AND source.seq < e.seq AND c.redacted_at IS NULL
               AND c.payload_sha256 = ? AND c.payload_json = ?)
         ON CONFLICT(problem_id, dead_end_id) DO NOTHING`,
        )
        .bind(
          problemId,
          row.dead_end_id,
          trigger.kind,
          reason,
          eventId,
          problemId,
          sequence,
          event.type,
          event.payloadSha256,
          row.source_event_id,
          row.dead_end_id,
          row.payload_sha256,
          row.payload_json,
        ),
      firedRetryNoticeStatement(db, problemId, row.dead_end_id, eventId),
    );
  }
  return statements;
}

/**
 * Loads fired dead-end triggers for a problem, excluding superseded dead ends.
 */
export async function loadFiredDeadEndTriggers(
  db: D1Database,
  problemId: string,
  limit = 10,
  through?: number,
): Promise<FiredDeadEndTriggerRow[]> {
  const boundedLimit = Math.max(1, Math.min(limit, MAX_DEAD_ENDS_PER_PAGE));
  // Use the same verified, withdrawal-aware public source as the quoted pack
  // objects. A mutable projection or old trigger row cannot restore its body.
  const readable = await loadProblemDeadEnds(db, problemId, {
    limit: MAX_DEAD_ENDS_PER_PAGE,
    through,
  });
  const sourceById = new Map(readable.items.map((item) => [item.dead_end_id, item]));
  if (sourceById.size === 0) return [];
  const rows = await db
    .prepare(
      `SELECT t.dead_end_id, t.trigger_kind, t.reason, e.id AS event_id,
              e.created_at AS fired_at
       FROM dead_end_fired_triggers t
       JOIN dead_ends d ON d.problem_id = t.problem_id AND d.dead_end_id = t.dead_end_id
       JOIN events source ON source.problem_id = d.problem_id AND source.object_id = d.dead_end_id
         AND source.type = 'dead_end.recorded' AND source.object_kind = 'dead_end'
       JOIN event_content content ON content.event_id = source.id
         AND content.payload_sha256 = source.payload_sha256
         AND content.redacted_at IS NULL AND content.payload_json IS NOT NULL
       JOIN events e ON e.problem_id = t.problem_id AND e.id = t.event_id AND e.seq > source.seq
       JOIN problems p ON p.id = t.problem_id
       WHERE t.problem_id = ?
         AND p.status != 'private-draft'
         AND e.seq <= MIN(p.public_seq, COALESCE(?, p.public_seq))
       ORDER BY e.seq ASC, t.dead_end_id ASC
       LIMIT ?`,
    )
    .bind(problemId, through ?? null, MAX_DEAD_ENDS_PER_PAGE)
    .all<FiredDeadEndTrigger>();

  return checkedD1Rows(rows)
    .flatMap((row) => {
      const source = sourceById.get(row.dead_end_id);
      if (!source || source.retry_when?.kind !== row.trigger_kind) return [];
      return [
        {
          ...row,
          approach: source.approach,
          why_it_fails: source.why_it_fails,
          retry_predicate: source.retry_predicate,
          author_fellow_id: source.author_fellow_id,
        },
      ];
    })
    .slice(0, boundedLimit);
}
