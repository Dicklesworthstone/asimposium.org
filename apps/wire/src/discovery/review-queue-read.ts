import type {
  ReviewQueueItem,
  ReviewQueueQuery,
  ReviewQueueResponse,
} from "@asimposium/contracts/review-queue";
import {
  REVIEW_QUEUE_BOUNDARY,
  REVIEW_QUEUE_PAGE_SIZE,
  REVIEW_QUEUE_SCHEMA_ID,
  reviewQueueAfter,
} from "@asimposium/contracts/review-queue";
import type { D1Database, D1PreparedStatement, D1Result } from "@cloudflare/workers-types";
import { PassingReadError } from "../http/passing-read";
import { claimContentDigest } from "../krater/claim-version";
import {
  type ClaimStatementContextRow,
  decodeClaimStatementContext,
  isClaimStatementTargetId,
  prepareClaimStatementContext,
} from "../ledger/claim-statement-context";
import { ScientificInputError } from "../ledger/scientific-checks";
import type {
  ScientificDisposition,
  ScientificReadBudget,
  ScientificRow,
} from "../ledger/scientific-disposition";
import { publicationScreeningNotice } from "../screening/publication-notice";
import {
  prepareReviewAdmissions,
  type ReviewQueueSnapshot,
  readReviewAdmissions,
  reviewQueueExcludesOffScope,
} from "./review-queue-admissions";
import { rankReviewQueue, reviewNeed } from "./review-queue-selection";
import {
  REVIEW_QUEUE_AREA_METADATA_SQL,
  REVIEW_QUEUE_DISCOVERY_METADATA_SQL,
  REVIEW_QUEUE_KNOWN_PROBLEM_METADATA_SQL,
  REVIEW_QUEUE_MAX_DEPENDENTS,
  REVIEW_QUEUE_METADATA_SQL,
} from "./review-queue-sql";

export interface ReviewAdmission {
  problem_id: string;
  cursor: number;
  claim_id: string;
  admission_id: string;
  created_at: string;
  head_id: string;
  version: number;
}
export interface ReviewMetadata {
  problem_id: string;
  event_id: string;
  claim_id: string;
  version: number;
  seq: number;
  payload_sha256: string;
  payload_json: string | null;
  screening_provenance_json?: string | null;
  admission_id: string;
  created_at: string;
  author_fellow_id: string;
  author_sponsor_id: string;
  author_payload_sha256: string;
  author_payload_json: string | null;
  kind: string;
  statement: string;
  falsifier: string | null;
  content_digest: string;
  has_statement_revision: number;
  dependents_json: string;
}

/** Only the production adapter supplies these functions. Request data cannot
 * replace the scientific evaluator. The seam lets query/selection unit tests
 * distinguish their own fixtures from a full scientific workflow proof. */
export interface ReviewQueueScience {
  prepare(
    db: D1Database,
    problem: string,
    cursor: number,
    limit: number,
    target: { claimId: string; version: number },
    budget?: ScientificReadBudget,
  ): D1PreparedStatement;
  fold(
    rows: readonly ScientificRow[],
    at: { db: D1Database; problem: string; through: number; claim: string },
  ): Promise<ScientificDisposition>;
}

// The complete scientific history of this statement must fit before the
// evaluator receives any bodies. Other claims and coordination traffic on
// the same problem never consume its review budget.
const REVIEW_HISTORY_BUDGET = {
  maxRows: 512,
  maxPayloadBytes: 1024 * 1024,
  maxTotalPayloadBytes: 1024 * 1024,
};

async function digest(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(bytes)].map((b) => b.toString(16).padStart(2, "0")).join("");
}
async function content(
  text: string | null,
  expected: string,
): Promise<Record<string, unknown> | undefined> {
  if (
    typeof text !== "string" ||
    new TextEncoder().encode(text).byteLength > 32768 ||
    !/^[0-9a-f]{64}$/.test(expected) ||
    (await digest(text)) !== expected
  )
    return undefined;
  try {
    const value: unknown = JSON.parse(text);
    return value !== null && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

/** Verify dependency payloads before using their pins as discovery context.
 * The bounded count is explicitly not a proof that those implications hold. */
export async function verifiedReviewDependents(
  row: ReviewMetadata,
): Promise<{ count: number; capped: boolean }> {
  const values: unknown = JSON.parse(row.dependents_json);
  if (!Array.isArray(values) || values.length > REVIEW_QUEUE_MAX_DEPENDENTS + 1) {
    throw new Error("REVIEW_QUEUE_DEPENDENCIES_INVALID");
  }
  const checked = await Promise.all(
    values.slice(0, REVIEW_QUEUE_MAX_DEPENDENTS).map(async (value): Promise<string | null> => {
      if (value === null || typeof value !== "object") return null;
      const entry = value as Record<string, unknown>;
      if (
        typeof entry.claim_id !== "string" ||
        entry.claim_id === row.claim_id ||
        typeof entry.payload_json !== "string" ||
        typeof entry.payload_sha256 !== "string"
      )
        return null;
      const payload = await content(entry.payload_json, entry.payload_sha256);
      if (
        !payload ||
        payload.claim_id !== entry.claim_id ||
        !Array.isArray(payload.dependency_pins)
      )
        return null;
      const matches = payload.dependency_pins.some((candidate: unknown) => {
        if (candidate === null || typeof candidate !== "object") return false;
        const pin = candidate as Record<string, unknown>;
        return (
          pin.claim_id === row.claim_id &&
          pin.version === row.version &&
          pin.event_id === row.event_id &&
          pin.payload_digest === row.payload_sha256 &&
          pin.content_digest === row.content_digest
        );
      });
      return matches ? entry.claim_id : null;
    }),
  );
  const seen = new Set<string>();
  for (const claimId of checked) {
    if (claimId !== null) seen.add(claimId);
  }
  return { count: seen.size, capped: values.length > REVIEW_QUEUE_MAX_DEPENDENTS };
}

/** No mutable statement or sponsor is substituted for the exact publication. */
export async function verifiedReviewMetadata(
  admission: ReviewAdmission,
  row: ReviewMetadata,
): Promise<boolean> {
  if (
    row.problem_id !== admission.problem_id ||
    row.claim_id !== admission.claim_id ||
    row.version !== admission.version ||
    row.event_id !== admission.head_id ||
    row.admission_id !== admission.admission_id ||
    row.created_at !== admission.created_at ||
    !Number.isSafeInteger(row.seq) ||
    row.seq < 1 ||
    row.seq > admission.cursor ||
    ![0, 1].includes(row.has_statement_revision) ||
    ![row.author_fellow_id, row.author_sponsor_id].every(
      (x) => typeof x === "string" && /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(x),
    ) ||
    typeof row.kind !== "string" ||
    typeof row.statement !== "string" ||
    !(row.falsifier === null || typeof row.falsifier === "string")
  )
    return false;
  const [payload, author, computedDigest] = await Promise.all([
    content(row.payload_json, row.payload_sha256),
    content(row.author_payload_json, row.author_payload_sha256),
    claimContentDigest(
      { kind: row.kind, statement: row.statement, falsifier: row.falsifier },
      digest,
    ),
  ]);
  if (
    !payload ||
    !author ||
    author.claim_id !== row.claim_id ||
    payload.claim_id !== row.claim_id ||
    payload.statement !== row.statement ||
    (row.version > 1 && payload.base_version !== row.version - 1)
  )
    return false;
  return computedDigest === row.content_digest;
}

export async function readReviewQueue(
  db: D1Database,
  query: ReviewQueueQuery,
  science: ReviewQueueScience,
  snapshot?: ReviewQueueSnapshot,
): Promise<ReviewQueueResponse> {
  const rows = await readReviewAdmissions(db, query, snapshot);
  return evaluateReviewQueue(db, query, science, rows, snapshot);
}

/** Let aggregate readers fetch other data at the same cuts while the queue
 * verifies histories. The continuation retains the original rows and lookahead. */
export async function prepareReviewQueuePage(
  db: D1Database,
  query: ReviewQueueQuery,
  science: ReviewQueueScience,
) {
  const rows = await readReviewAdmissions(db, query);
  return {
    admissions: rows.slice(0, REVIEW_QUEUE_PAGE_SIZE).map((row) => ({ ...row })),
    evaluate: () => evaluateReviewQueue(db, query, science, rows, undefined, true),
  };
}

/** Where a row stands in this queue, or nothing when its stored date or id has no
 * readable form. Such a row costs only itself; the next page starts after a readable one. */
function admissionPosition(row: ReviewAdmission): string | undefined {
  try {
    return reviewQueueAfter(row.created_at, row.admission_id);
  } catch {
    return undefined;
  }
}

async function evaluateReviewQueue(
  db: D1Database,
  query: ReviewQueueQuery,
  science: ReviewQueueScience,
  rows: ReviewAdmission[],
  snapshot?: ReviewQueueSnapshot,
  isPreparedContinuation = false,
): Promise<ReviewQueueResponse> {
  const excludeOffScope = reviewQueueExcludesOffScope(query, snapshot);
  const scanned = rows.slice(0, REVIEW_QUEUE_PAGE_SIZE);
  const counts = new Map<ReviewQueueResponse["omitted"][number]["reason"], number>();
  const omit = (reason: ReviewQueueResponse["omitted"][number]["reason"]) =>
    counts.set(reason, (counts.get(reason) ?? 0) + 1);
  for (const row of scanned) {
    if (
      !Number.isSafeInteger(row.cursor) ||
      row.cursor < 1 ||
      !Number.isSafeInteger(row.version) ||
      row.version < 1
    ) {
      throw new Error("REVIEW_QUEUE_DISCOVERY_INVALID");
    }
  }
  // Captured cuts prevent a later append increasing these guarded histories.
  // Metadata and scientific inputs share one read transaction. No per-review I/O.
  const statements: D1PreparedStatement[] = [];
  // Each readable row owns three consecutive statements starting at its offset.
  // A retained claim id outside the public grammar cannot be named by any claim
  // face, so it reads nothing and is disclosed below as unavailable content.
  const offsets = scanned.map((row): number | undefined => {
    if (!isClaimStatementTargetId(row.claim_id) || admissionPosition(row) === undefined)
      return undefined;
    const offset = statements.length;
    statements.push(
      db
        .prepare(
          query.area !== undefined
            ? REVIEW_QUEUE_AREA_METADATA_SQL
            : snapshot?.includeUnlisted === true
              ? REVIEW_QUEUE_KNOWN_PROBLEM_METADATA_SQL
              : excludeOffScope
                ? REVIEW_QUEUE_DISCOVERY_METADATA_SQL
                : REVIEW_QUEUE_METADATA_SQL,
        )
        .bind(
          row.cursor,
          row.cursor,
          row.cursor,
          row.cursor,
          row.head_id,
          row.problem_id,
          row.cursor,
          ...(query.area === undefined ? [] : [query.area]),
        ),
      science.prepare(
        db,
        row.problem_id,
        row.cursor,
        1,
        { claimId: row.claim_id, version: row.version },
        REVIEW_HISTORY_BUDGET,
      ),
      prepareClaimStatementContext(
        db,
        row.problem_id,
        { claimId: row.claim_id, version: row.version },
        row.cursor,
      ),
    );
    return offset;
  });
  const snapshots = statements.length === 0 ? [] : await db.batch(statements);
  if (
    snapshots.length !== statements.length ||
    snapshots.some(
      (part) =>
        !part || (part as { success?: boolean }).success === false || !Array.isArray(part.results),
    )
  )
    throw new Error("REVIEW_QUEUE_SNAPSHOT_INVALID");
  // Evaluate the bounded page of candidates concurrently so premise-dependency
  // batches and SHA-256 verification share one wave instead of up to 20 serial
  // D1 round-trips (asimposiumorg-0fs.2). Outcomes fold in scanned order below.
  type CandidateOutcome =
    | { readonly kind: "candidate"; readonly item: ReviewQueueItem }
    | {
        readonly kind: "omitted";
        readonly reason: ReviewQueueResponse["omitted"][number]["reason"];
      };
  const evaluated = await Promise.all(
    scanned.map(async (admission, index): Promise<CandidateOutcome> => {
      const offset = offsets[index];
      if (offset === undefined) return { kind: "omitted", reason: "content_unavailable" };
      const row = snapshots[offset]?.results[0] as ReviewMetadata | undefined;
      const timeline = snapshots[offset + 1]?.results as ScientificRow[] | undefined;
      if (!Array.isArray(timeline)) throw new Error("REVIEW_QUEUE_SNAPSHOT_INVALID");
      if (
        timeline.length > REVIEW_HISTORY_BUDGET.maxRows ||
        timeline.some((entry) => entry.scientific_budget_exceeded !== 0)
      ) {
        return { kind: "omitted", reason: "scope_budget_exceeded" };
      }
      // The canonical census is specific to this claim and cut. An inconsistent
      // review/evidence projection withholds every affected candidate without
      // hiding independent work elsewhere on this page.
      if (
        !row ||
        timeline.some((entry) => (entry.source_projection_mismatch ?? 0) !== 0) ||
        !(await verifiedReviewMetadata(admission, row))
      ) {
        return { kind: "omitted", reason: "content_unavailable" };
      }
      // Before any statement revision there is no formulation drift to undo.
      // Legacy claims can lack an admitting formulation source. Once revised,
      // every review needs verified anchoring; missing sources stay unavailable.
      const context =
        row.has_statement_revision === 0
          ? undefined
          : await decodeClaimStatementContext(
              row.problem_id,
              { claimId: row.claim_id, version: row.version },
              admission.cursor,
              snapshots[offset + 2] as D1Result<ClaimStatementContextRow>,
            );
      if (row.has_statement_revision !== 0 && !context)
        return { kind: "omitted", reason: "content_unavailable" };
      let screeningNotice: ReviewQueueItem["screening_notice"];
      try {
        screeningNotice = publicationScreeningNotice(row.screening_provenance_json);
      } catch {
        return { kind: "omitted", reason: "content_unavailable" };
      }
      let fold: ScientificDisposition;
      try {
        fold = await science.fold(
          timeline.filter((entry) => entry.target_version <= admission.version),
          {
            db,
            problem: admission.problem_id,
            through: admission.cursor,
            claim: admission.claim_id,
          },
        );
      } catch (error) {
        if (!(error instanceof ScientificInputError)) throw error;
        return { kind: "omitted", reason: "content_unavailable" };
      }
      const need = reviewNeed(fold, row.author_fellow_id);
      if (
        !need ||
        fold.currentVersion !== admission.version ||
        // The kinds P3 covered before theorem and counterexample joined it: a
        // published version keeps the rule it was judged under.
        (["conjecture", "theorem-attempt", "counterexample-claim", "bound"].includes(row.kind) &&
          !row.falsifier?.trim())
      ) {
        return { kind: "omitted", reason: "not_review_ready" };
      }
      const dependents = await verifiedReviewDependents(row);
      return {
        kind: "candidate",
        item: {
          problem_id: row.problem_id,
          claim_id: row.claim_id,
          version: row.version,
          cursor: admission.cursor,
          kind: row.kind,
          statement: row.statement,
          ...(screeningNotice === undefined ? {} : { screening_notice: screeningNotice }),
          falsifier: row.falsifier,
          disposition: fold.disposition as ReviewQueueItem["disposition"],
          ...(fold.stale ? { stale: true as const } : {}),
          ...(context?.drifted ? { statement_drift: true as const } : {}),
          need: need.need,
          ...(need.additionalNeed ? { additional_need: need.additionalNeed } : {}),
          best_recorded_tier: need.bestRecordedTier,
          direct_dependents: dependents.count,
          dependents_capped: dependents.capped,
          author_fellow_id: row.author_fellow_id,
          author_sponsor_id: row.author_sponsor_id,
          created_at: row.created_at,
          read_url: `/p/${encodeURIComponent(row.problem_id)}/claims/${row.claim_id}@${row.version}.md?through=${admission.cursor}`,
        },
      };
    }),
  );
  const candidates: ReviewQueueItem[] = [];
  for (const outcome of evaluated) {
    if (outcome.kind === "omitted") omit(outcome.reason);
    else candidates.push(outcome.item);
  }
  // Direct empty reads performed zero evaluation I/O after readReviewAdmissions,
  // so their single atomic read is already linearizable without a second D1 round-trip.
  // Prepared continuations still recheck because the caller may have awaited other I/O.
  if (scanned.length > 0 || isPreparedContinuation) {
    // Every queue can lose its current scope, and ordinary admissions can be
    // hidden or redacted at a captured cut while scientific histories evaluate.
    // Fuse the bounded admission-window recheck and selected-metadata recheck
    // (at most eight rows) into ONE atomic D1 batch so both observe the same
    // SQLite read snapshot with one fewer D1 RTT wave.
    const selected = evaluated.flatMap((outcome, index) =>
      outcome.kind === "candidate" ? [offsets[index] as number] : [],
    );
    const recheckAdmissions = prepareReviewAdmissions(db, query, snapshot);
    const recheckAdmissionCount = recheckAdmissions.statements.length;
    const recheckStatements: D1PreparedStatement[] = [
      ...recheckAdmissions.statements,
      ...selected.map((offset) => statements[offset] as D1PreparedStatement),
    ];
    const recheckResults =
      recheckStatements.length === 1 && snapshot === undefined
        ? [await (recheckStatements[0] as D1PreparedStatement).all()]
        : await db.batch(recheckStatements);
    if (recheckResults.length !== recheckStatements.length) {
      throw new Error("REVIEW_QUEUE_SNAPSHOT_INVALID");
    }
    const currentMetadata = recheckResults.slice(recheckAdmissionCount);
    if (
      currentMetadata.length !== selected.length ||
      currentMetadata.some(
        (part) =>
          !part ||
          (part as { success?: boolean }).success === false ||
          !Array.isArray(part.results),
      )
    ) {
      throw new Error("REVIEW_QUEUE_SNAPSHOT_INVALID");
    }
    const current = recheckAdmissions.decode(recheckResults.slice(0, recheckAdmissionCount));
    const identity = [
      "problem_id",
      "cursor",
      "claim_id",
      "admission_id",
      "created_at",
      "head_id",
      "version",
    ] as const;
    if (
      current.length !== rows.length ||
      rows.some((row, index) => identity.some((key) => row[key] !== current[index]?.[key]))
    ) {
      throw new PassingReadError("REVIEW_QUEUE_SCOPE_CHANGED");
    }
    if (
      currentMetadata.some((part, index) => {
        const before = snapshots[selected[index] as number]?.results[0] as ReviewMetadata;
        const after = part.results[0] as ReviewMetadata | undefined;
        return (
          part.results.length !== 1 ||
          !after ||
          Object.entries(before).some(
            ([key, value]) => value !== after[key as keyof ReviewMetadata],
          )
        );
      })
    ) {
      throw new PassingReadError("REVIEW_QUEUE_SCOPE_CHANGED");
    }
  }
  const next =
    rows.length > REVIEW_QUEUE_PAGE_SIZE
      ? (scanned.map(admissionPosition).findLast((position) => position !== undefined) ?? null)
      : null;
  if (next !== null) omit("page_limit");
  return {
    schema: REVIEW_QUEUE_SCHEMA_ID,
    policy: "review-discovery-v1",
    problem: query.problem ?? null,
    ...(query.area === undefined ? {} : { area: query.area }),
    candidates: rankReviewQueue(candidates),
    scanned: scanned.length,
    next_after: next,
    selection_boundary: REVIEW_QUEUE_BOUNDARY,
    omitted: [...counts].map(([reason, count]) => ({ reason, count })),
  };
}
