/**
 * S-7's deliberately narrow cost-model verifier.
 *
 * It reproduces Fable §15's worked arithmetic and decodes one future, retained
 * S-2 measurement receipt. It intentionally cannot turn a local S-2 result
 * into a deployed-cost or performance claim: all unavailable dimensions remain
 * named unknowns and the verifier's terminal status stays blocked.
 */

import { createHash } from "node:crypto";
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { basename, dirname, resolve } from "node:path";

import {
  MAX_S2_COST_EVIDENCE_MANIFEST_BYTES,
  MAX_S2_COST_RECEIPT_BYTES,
  parseS2CostEvidenceManifestBytes,
  parseS2CostMeasurementReceiptBytes,
  parseS2CostReceiptPublicationBytes,
  parseS2CostReceiptPublicationCommitBytes,
  type REQUIRED_ROW_TOTAL_EXCLUSIONS,
  S2_COST_EVIDENCE_MANIFEST_VERSION,
  S2_COST_MANIFEST_RELATIVE_PATH,
  type S2_COST_METRIC_SCOPE,
  S2_COST_PUBLICATION_COMMIT_RELATIVE_PATH,
  S2_COST_PUBLICATION_RELATIVE_PATH,
  S2_COST_RECEIPT_RELATIVE_PATH,
  type S2_FAILED_RETRY_SCOPE,
  type S2_LOCAL_SCOPE,
  type S2_SUCCESSFUL_BATCH_SCOPE,
  type S2_WRITE_CLAIM_SCOPE,
  type S2CostMeasurementReceipt,
  S2CostReceiptContractError,
} from "@asimposium/contracts";
import {
  HARNESS_SCHEMA_VERSION,
  type HarnessEvent,
  validateHarnessEvent,
} from "./harness/runner.ts";

export {
  MAX_S2_COST_RECEIPT_BYTES,
  REQUIRED_ROW_TOTAL_EXCLUSIONS,
  S2_COST_DURABLE_PUBLICATION_RESERVED_BYTES,
  S2_COST_DURABLE_PUBLICATION_RESERVED_NAMES,
  S2_COST_EVIDENCE_MANIFEST_VERSION,
  S2_COST_MANIFEST_RELATIVE_PATH,
  S2_COST_METRIC_SCOPE,
  S2_COST_PUBLICATION_COMMIT_RECORD,
  S2_COST_PUBLICATION_COMMIT_RELATIVE_PATH,
  S2_COST_PUBLICATION_COMMIT_SCHEMA_VERSION,
  S2_COST_PUBLICATION_RECORD,
  S2_COST_PUBLICATION_RELATIVE_PATH,
  S2_COST_PUBLICATION_SCHEMA_VERSION,
  S2_COST_RECEIPT_RECORD,
  S2_COST_RECEIPT_RELATIVE_PATH,
  S2_COST_RECEIPT_SCHEMA_VERSION,
  S2_FAILED_RETRY_SCOPE,
  S2_LOCAL_SCOPE,
  S2_SUCCESSFUL_BATCH_SCOPE,
  S2_WRITE_CLAIM_SCOPE,
  type S2CostEvidenceManifest,
  type S2CostMeasurementReceipt,
  type S2CostReceiptPublication,
  type S2CostReceiptPublicationCommit,
} from "@asimposium/contracts";

const SAFE_COMPONENT = /^[A-Za-z0-9][A-Za-z0-9._-]{0,79}$/;

/**
 * The official billing statements this model depends on, transcribed once with
 * their retrieval date. They are pinned rather than fetched: this verifier makes
 * no provider call, and a quote that can silently change is not a citation.
 * Only `--check-sources` reads the pages, to compare each quote with its page.
 *
 * The distinction they establish is the one Fable §15 collapses — a cache HIT
 * still costs a request, and only CPU is avoided.
 */
export interface PinnedSourceRecord {
  readonly url: string;
  /** ISO date the page state below was established. */
  readonly retrieved: string;
  readonly verification: "current-primary-text" | "unverified-not-primary-text";
  /**
   * Verbatim and short, present ONLY for `current-primary-text`. Paraphrase is
   * where this model's original error entered, and an unverifiable quote is
   * worse than none: it reads as a citation while resting on nothing.
   */
  readonly quote?: string;
  /** Present only when unverified. No quote is fabricated to fill the gap. */
  readonly unverified_reason?: string;
}

export const COST_MODEL_PINNED_SOURCES: readonly PinnedSourceRecord[] = [
  {
    url: "https://developers.cloudflare.com/workers/platform/pricing/",
    retrieved: "2026-12-23",
    verification: "current-primary-text",
    quote:
      "When Workers Caching is enabled, requests served from the Worker's cache are billed at the same per-request rate as requests that invoke the Worker.",
  },
  {
    url: "https://developers.cloudflare.com/cache/interaction-cloudflare-products/workers/",
    retrieved: "2026-12-23",
    verification: "current-primary-text",
    quote: "When a request arrives, it hits the Worker before the cache is checked.",
  },
  {
    url: "https://developers.cloudflare.com/workers/reference/how-the-cache-works/",
    retrieved: "2026-12-23",
    verification: "current-primary-text",
    quote: "Cloudflare Workers run before the cache",
  },
  {
    // The CPU half of the distinction. Until 2026-12 this address had no text of its own.
    url: "https://developers.cloudflare.com/workers/cache/",
    retrieved: "2026-12-23",
    verification: "current-primary-text",
    quote: "CPU time is only billed when your Worker runs — cache hits do not consume CPU time.",
  },
  {
    url: "https://developers.cloudflare.com/workers/runtime-apis/cache/",
    retrieved: "2026-12-23",
    verification: "current-primary-text",
    quote: "allows fine grained control of reading and writing from the Cloudflare global network",
  },
];

/** True only when every mandated source carries confirmed primary-page text. */
export function pinnedSourcesFullyVerified(
  sources: readonly PinnedSourceRecord[] = COST_MODEL_PINNED_SOURCES,
): boolean {
  return sources.every(
    (source) => source.verification === "current-primary-text" && source.quote !== undefined,
  );
}

/** The text a reader sees, so that markup, entities and line breaks do not hide a quote. */
export function pageCarriesQuote(page: string, quote: string): boolean {
  const entities: Record<string, string> = {
    amp: "&",
    lt: "<",
    gt: ">",
    quot: '"',
    apos: "'",
    nbsp: " ",
    mdash: "—",
    rsquo: "'",
  };
  const plain = page
    .replace(/<(script|style)\b[\s\S]*?<\/\1>/gi, " ")
    .replace(/<[^>]*>/g, "")
    .replace(/&(?:#(\d+)|#x([0-9a-f]+)|([a-z]+));/gi, (whole, decimal, hex, name) =>
      name === undefined
        ? String.fromCodePoint(decimal === undefined ? Number.parseInt(hex, 16) : Number(decimal))
        : (entities[name.toLowerCase()] ?? whole),
    )
    .replaceAll("’", "'")
    .replace(/\s+/g, " ");
  return plain.includes(quote);
}

/**
 * Compare every pinned quote with its page. Exit 1 when a page does not carry
 * its quote, 78 when a page could not be read: that says nothing about the quote.
 */
export async function checkPinnedSources(
  read: (url: string) => Promise<string> = async (url) => {
    const response = await fetch(url, {
      headers: {
        "user-agent": "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
      },
      signal: AbortSignal.timeout(20_000),
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    return response.text();
  },
  sources: readonly PinnedSourceRecord[] = COST_MODEL_PINNED_SOURCES,
) {
  const results = await Promise.all(
    sources.map(async ({ url, quote }) => {
      try {
        const found = quote !== undefined && pageCarriesQuote(await read(url), quote);
        return { url, outcome: found ? "quoted" : "quote-not-on-page" };
      } catch {
        return { url, outcome: "page-not-read" };
      }
    }),
  );
  const has = (outcome: string) => results.some((result) => result.outcome === outcome);
  return {
    record: "cost-model-source-check",
    results,
    exit_code: has("quote-not-on-page") ? 1 : has("page-not-read") ? 78 : 0,
  };
}

/**
 * Explicit reconciliation ledger for the four Fable §15 arithmetic ambiguities.
 * Editing Fable §15 prose itself requires explicit operator sign-off; until
 * then, this table records exact reconciling values alongside the unedited text.
 */
export const FABLE_SECTION_15_RECONCILIATION_NOTES = {
  requires_operator_signoff_to_edit_fable_section_15: true,
  entries: [
    {
      code: "FABLE_TABLE_SCENARIO_MISMATCH",
      fable_text:
        "Worked example uses 80 Fellows while §15 summary table shows ~45M req/mo at 1,000 Fellows (§10.1 sizing line).",
      reconciled_authority:
        "Evaluate steady-state table against 1,000 Fellows (pack reads) and worked example against 80 Fellows separately.",
    },
    {
      code: "FABLE_DUTY_CYCLE_MISMATCH",
      fable_text:
        "80-Fellow worked example assumes 4h/day duty cycle vs 1,000-Fellow §10.1 sizing line at ~25h-equivalent/month pack reads.",
      reconciled_authority:
        "Keep exact seconds-per-day inputs explicit per workload; never blend duty cycles across scenarios.",
    },
    {
      code: "FABLE_STORM_ROOM_UNRESOLVED",
      fable_text:
        "1,000-Fellow sizing row enumerates pack reads only, leaving non-pack classes unenumerated.",
      reconciled_authority:
        "Bound viral storm affordability against the accepted $1,000/mo sustained-peak operator ceiling ($830.84/mo at 1,000 req/s) rather than subtracting from ~45M/mo.",
    },
    {
      code: "FABLE_ROUNDED_DISPLAY_BASE_LOAD_MISMATCH",
      fable_text:
        "Displayed rounded figures (19K + 10K + 800 = 29,800/day) vs exact arithmetic sum (19,200 + 9,600 + 800 = 29,600/day).",
      reconciled_authority:
        "Exact arithmetic components (29,600/day) are authoritative; rounded prose figures are display-only.",
    },
  ],
} as const;

/** Fable §15 performance and monthly affordability budgets for staging S-2 evaluation. */
export const FABLE_SECTION_15_BUDGETS = {
  cursor_p95_ms_max: 50,
  cached_face_ttfb_p95_ms_max: 300,
  uncached_digest_p95_ms_max: 800,
  pack_composition_p95_ms_max: 600,
  delta_200_p95_ms_max: 500,
  write_commit_p95_ms_max: 900,
  monthly_cost_usd_max: 1_000,
  edge_cache_hit_ratio_min: 0.8,
} as const;

export interface StagingS2CostReceipt {
  readonly schema_version: "s2-staging-cost-receipt-v1";
  readonly run_id: string;
  readonly environment: "staging";
  readonly measured_at: string;
  readonly measured_p95_ms: {
    readonly cursor: number;
    readonly cached_face_ttfb: number;
    readonly uncached_digest: number;
    readonly pack_composition: number;
    readonly delta_200: number;
    readonly write_commit: number;
  };
  readonly edge_cache_hit_ratio: number;
  readonly projected_monthly_cost_usd: number;
  readonly d1_rows_read_per_write: number;
  readonly d1_rows_written_per_write: number;
  /** Optional SHA-256 hex digest over canonical payload fields excluding checksum_sha256. */
  readonly checksum_sha256?: string;
}

export interface StagingS2EvaluationResult {
  readonly status: "pass" | "fail" | "blocked";
  readonly code:
    | "COST_MODEL_PASS"
    | "COST_MODEL_EXCEEDED"
    | "RECEIPT_INVALID"
    | "S2_COST_MEASUREMENT_UNAVAILABLE";
  readonly exit_code: 0 | 1 | 78;
  readonly budget_breaches: readonly string[];
  readonly pinned_sources: readonly PinnedSourceRecord[];
  readonly pinned_sources_fully_verified: boolean;
  readonly reconciliation: typeof FABLE_SECTION_15_RECONCILIATION_NOTES;
  readonly measured?: {
    readonly run_id: string;
    readonly environment: "staging";
    readonly measured_at: string;
    readonly measured_p95_ms: StagingS2CostReceipt["measured_p95_ms"];
    readonly edge_cache_hit_ratio: number;
    readonly projected_monthly_cost_usd: number;
    readonly receipt_digest: string;
  };
}

export function computeStagingS2ReceiptChecksum(
  receipt: Omit<StagingS2CostReceipt, "checksum_sha256">,
): string {
  const canonical = JSON.stringify({
    schema_version: receipt.schema_version,
    run_id: receipt.run_id,
    environment: receipt.environment,
    measured_at: receipt.measured_at,
    measured_p95_ms: {
      cursor: receipt.measured_p95_ms.cursor,
      cached_face_ttfb: receipt.measured_p95_ms.cached_face_ttfb,
      uncached_digest: receipt.measured_p95_ms.uncached_digest,
      pack_composition: receipt.measured_p95_ms.pack_composition,
      delta_200: receipt.measured_p95_ms.delta_200,
      write_commit: receipt.measured_p95_ms.write_commit,
    },
    edge_cache_hit_ratio: receipt.edge_cache_hit_ratio,
    projected_monthly_cost_usd: receipt.projected_monthly_cost_usd,
    d1_rows_read_per_write: receipt.d1_rows_read_per_write,
    d1_rows_written_per_write: receipt.d1_rows_written_per_write,
  });
  return createHash("sha256").update(canonical).digest("hex");
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0;
}

/**
 * Evaluates a staging-measured S-2 cost/latency receipt against Fable §15 budgets:
 * - Absent receipt -> blocked (exit 78, `S2_COST_MEASUREMENT_UNAVAILABLE`)
 * - Malformed JSON, wrong schema, or mismatched checksum -> fail (exit 1, `RECEIPT_INVALID`)
 * - Within all Fable §15 p95 + monthly-cost bounds -> pass (exit 0, `COST_MODEL_PASS`)
 * - Any p95, hit-ratio, or monthly-cost breach -> fail (exit 1, `COST_MODEL_EXCEEDED`)
 */
export function evaluateStagingS2CostReceipt(receiptBytes?: Uint8Array): StagingS2EvaluationResult {
  const base = {
    pinned_sources: COST_MODEL_PINNED_SOURCES,
    pinned_sources_fully_verified: pinnedSourcesFullyVerified(),
    reconciliation: FABLE_SECTION_15_RECONCILIATION_NOTES,
  };
  if (receiptBytes === undefined) {
    return {
      status: "blocked",
      code: "S2_COST_MEASUREMENT_UNAVAILABLE",
      exit_code: 78,
      budget_breaches: [],
      ...base,
    };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(new TextDecoder().decode(receiptBytes));
  } catch {
    return {
      status: "fail",
      code: "RECEIPT_INVALID",
      exit_code: 1,
      budget_breaches: ["INVALID_JSON"],
      ...base,
    };
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    return {
      status: "fail",
      code: "RECEIPT_INVALID",
      exit_code: 1,
      budget_breaches: ["NOT_OBJECT"],
      ...base,
    };
  }
  const r = parsed as Record<string, unknown>;
  const p95 = r.measured_p95_ms as Record<string, unknown> | undefined;
  if (
    r.schema_version !== "s2-staging-cost-receipt-v1" ||
    typeof r.run_id !== "string" ||
    !SAFE_COMPONENT.test(r.run_id) ||
    r.environment !== "staging" ||
    typeof r.measured_at !== "string" ||
    !Number.isFinite(Date.parse(r.measured_at)) ||
    typeof p95 !== "object" ||
    p95 === null ||
    !isNonNegativeFinite(p95.cursor) ||
    !isNonNegativeFinite(p95.cached_face_ttfb) ||
    !isNonNegativeFinite(p95.uncached_digest) ||
    !isNonNegativeFinite(p95.pack_composition) ||
    !isNonNegativeFinite(p95.delta_200) ||
    !isNonNegativeFinite(p95.write_commit) ||
    !isNonNegativeFinite(r.edge_cache_hit_ratio) ||
    (r.edge_cache_hit_ratio as number) > 1 ||
    !isNonNegativeFinite(r.projected_monthly_cost_usd) ||
    !isNonNegativeFinite(r.d1_rows_read_per_write) ||
    !isNonNegativeFinite(r.d1_rows_written_per_write)
  ) {
    return {
      status: "fail",
      code: "RECEIPT_INVALID",
      exit_code: 1,
      budget_breaches: ["SCHEMA_INVALID"],
      ...base,
    };
  }
  const receipt: StagingS2CostReceipt = {
    schema_version: "s2-staging-cost-receipt-v1",
    run_id: r.run_id,
    environment: "staging",
    measured_at: r.measured_at,
    measured_p95_ms: {
      cursor: p95.cursor as number,
      cached_face_ttfb: p95.cached_face_ttfb as number,
      uncached_digest: p95.uncached_digest as number,
      pack_composition: p95.pack_composition as number,
      delta_200: p95.delta_200 as number,
      write_commit: p95.write_commit as number,
    },
    edge_cache_hit_ratio: r.edge_cache_hit_ratio as number,
    projected_monthly_cost_usd: r.projected_monthly_cost_usd as number,
    d1_rows_read_per_write: r.d1_rows_read_per_write as number,
    d1_rows_written_per_write: r.d1_rows_written_per_write as number,
    ...(typeof r.checksum_sha256 === "string" ? { checksum_sha256: r.checksum_sha256 } : {}),
  };
  if (receipt.checksum_sha256 !== undefined) {
    const expected = computeStagingS2ReceiptChecksum(receipt);
    if (receipt.checksum_sha256 !== expected) {
      return {
        status: "fail",
        code: "RECEIPT_INVALID",
        exit_code: 1,
        budget_breaches: ["CHECKSUM_MISMATCH"],
        ...base,
      };
    }
  }

  const breaches: string[] = [];
  if (receipt.measured_p95_ms.cursor >= FABLE_SECTION_15_BUDGETS.cursor_p95_ms_max) {
    breaches.push("CURSOR_P95_EXCEEDED");
  }
  if (
    receipt.measured_p95_ms.cached_face_ttfb >= FABLE_SECTION_15_BUDGETS.cached_face_ttfb_p95_ms_max
  ) {
    breaches.push("CACHED_FACE_TTFB_P95_EXCEEDED");
  }
  if (
    receipt.measured_p95_ms.uncached_digest >= FABLE_SECTION_15_BUDGETS.uncached_digest_p95_ms_max
  ) {
    breaches.push("UNCACHED_DIGEST_P95_EXCEEDED");
  }
  if (
    receipt.measured_p95_ms.pack_composition >= FABLE_SECTION_15_BUDGETS.pack_composition_p95_ms_max
  ) {
    breaches.push("PACK_COMPOSITION_P95_EXCEEDED");
  }
  if (receipt.measured_p95_ms.delta_200 >= FABLE_SECTION_15_BUDGETS.delta_200_p95_ms_max) {
    breaches.push("DELTA_200_P95_EXCEEDED");
  }
  if (receipt.measured_p95_ms.write_commit >= FABLE_SECTION_15_BUDGETS.write_commit_p95_ms_max) {
    breaches.push("WRITE_COMMIT_P95_EXCEEDED");
  }
  if (receipt.projected_monthly_cost_usd > FABLE_SECTION_15_BUDGETS.monthly_cost_usd_max) {
    breaches.push("MONTHLY_COST_CEILING_EXCEEDED");
  }
  if (receipt.edge_cache_hit_ratio < FABLE_SECTION_15_BUDGETS.edge_cache_hit_ratio_min) {
    breaches.push("EDGE_CACHE_HIT_RATIO_BELOW_MIN");
  }

  const measured = {
    run_id: receipt.run_id,
    environment: receipt.environment,
    measured_at: receipt.measured_at,
    measured_p95_ms: receipt.measured_p95_ms,
    edge_cache_hit_ratio: receipt.edge_cache_hit_ratio,
    projected_monthly_cost_usd: receipt.projected_monthly_cost_usd,
    receipt_digest: receiptDigest(receiptBytes),
  };

  if (breaches.length > 0) {
    return {
      status: "fail",
      code: "COST_MODEL_EXCEEDED",
      exit_code: 1,
      budget_breaches: breaches,
      measured,
      ...base,
    };
  }
  return {
    status: "pass",
    code: "COST_MODEL_PASS",
    exit_code: 0,
    budget_breaches: [],
    measured,
    ...base,
  };
}

/**
 * Peak rate is derived from the lurker count and cadence, so it is not an
 * operator input. Duration and frequency are NOT derivable from anything in the
 * plan, and this verifier refuses to invent them: without them a "peak rate" is
 * an unlabelled number that reconciles with any monthly total you like.
 *
 * Absent burst input is therefore reported, not defaulted. See
 * `FABLE_BURST_SHAPE_UNDECLARED`.
 */
export interface FableBurstInput {
  readonly seconds_per_occurrence: number;
  readonly occurrences_per_day: number;
}

/**
 * The pinned Workers Standard pricing used to cost a fully sustained peak
 * month. Every figure is an input, never a constant: a caller checking
 * against a different retrieval date or a contracted rate states those
 * figures rather than inheriting these.
 */
export interface FableOperatorCeilingPricing {
  /** Retrieval date of the pinned pricing page. */
  readonly retrieved_on: string;
  readonly monthly_base_usd: number;
  readonly included_requests_per_month: number;
  readonly request_usd_per_million: number;
  readonly included_cpu_ms_per_month: number;
  readonly cpu_usd_per_million_ms: number;
  /**
   * Conservative bound for a one-integer edge read; declared so a measured
   * value can replace it rather than be silently assumed.
   */
  readonly assumed_cursor_cpu_ms_per_request: number;
}

/**
 * The operator's affordability decision. A ceiling that covers a fully
 * sustained peak month makes storm duration and frequency non-load-bearing
 * for affordability — they remain efficiency telemetry. Absent is a reported
 * state, never a default: with no ceiling and no burst shape, no monthly
 * reconciliation exists.
 */
export interface FableOperatorCeilingInput {
  readonly usd_per_month: number;
  readonly accepted_on: string;
  readonly pricing: FableOperatorCeilingPricing;
}

/**
 * What §10.1's 1,000-Fellow sizing line does and does not account for.
 *
 * The line is a pack-read figure. Every other request class the same population
 * would generate is absent from it, so the ~45M/mo row cannot be decomposed into
 * "scenario + leftover". Naming the omissions is what keeps that from looking
 * like an oversight instead of the reason a headroom number is withheld.
 */
export const SIZING_LINE_ENUMERATED_REQUEST_CLASSES: readonly string[] = ["pack_reads"];

export const SIZING_LINE_UNENUMERATED_REQUEST_CLASSES: readonly string[] = [
  "workshop_pushes",
  "promotions",
  "cursor_polls",
  "session_opens_and_closes",
  "promotion_validation_reads",
  "public_face_reads",
];

export interface FableWorkedExampleInput {
  readonly problems: number;
  readonly working_fellows: number;
  readonly active_seconds_per_fellow_day: number;
  readonly pack_cadence_seconds: number;
  readonly workshop_push_cadence_seconds: number;
  readonly promotions_per_fellow_day: number;
  readonly lurkers: number;
  readonly cursor_poll_seconds: number;
  /**
   * The rate §15 prints beside its own cadence. An input, not a constant: a
   * caller checking a different scenario must be able to state that scenario's
   * printed rate, and a hard-coded 100 would silently compare every workload
   * against the default's prose.
   */
  readonly fable_stated_cursor_requests_per_second: number;
  /**
   * The ROUNDED figures §15 displays, kept separately from the exact arithmetic
   * they approximate. The bead adds these three to reach 29,800 and calls that
   * the base load; the exact components sum to 29,600. Declaring the displayed
   * values as inputs is what lets the verifier state that difference instead of
   * silently preferring one of the two numbers.
   */
  readonly fable_displayed_pack_reads_per_day: number;
  readonly fable_displayed_workshop_pushes_per_day: number;
  readonly fable_displayed_promotions_per_day: number;
  /**
   * Omitted until an operator accepts a burst shape. Absent is a reported state,
   * never a default: a peak with no duration reconciles with any monthly total.
   */
  readonly burst?: FableBurstInput;
  /**
   * The operator's affordability ceiling decision (asimposiumorg-way,
   * accepted 2026-08-17). When present, the verifier costs a fully sustained
   * peak month at the declared pinned pricing and reconciles against the
   * ceiling; the burst shape then remains undeclared without blocking the
   * affordability conclusion.
   */
  readonly operator_ceiling?: FableOperatorCeilingInput;
  /**
   * The §10.1 sizing line the §15 table figure actually comes from. Kept as an
   * input so the table-scenario and duty-cycle discrepancies are computed from
   * declared numbers rather than asserted in prose.
   */
  readonly sizing_line_fellows: number;
  readonly sizing_line_active_seconds_per_fellow_day: number;
  readonly fable_table_requests_per_month: number;
  /**
   * Which request classes the sizing line accounts for, and which it omits.
   *
   * Inputs rather than constants so an operator who later supplies a complete
   * scenario can clear the storm-room gap by declaring the enumeration, instead
   * of the verifier deciding on their behalf that it has been closed.
   */
  readonly sizing_line_enumerated_request_classes: readonly string[];
  readonly sizing_line_unenumerated_request_classes: readonly string[];
}

/** The implicit four active hours are explicit so Fable's approximations reproduce exactly. */
export const FABLE_WORKED_EXAMPLE: FableWorkedExampleInput = {
  problems: 20,
  working_fellows: 80,
  active_seconds_per_fellow_day: 14_400,
  pack_cadence_seconds: 60,
  workshop_push_cadence_seconds: 120,
  promotions_per_fellow_day: 10,
  lurkers: 10_000,
  cursor_poll_seconds: 10,
  // §15 was corrected on 2026-08-17 to state the rate its own cadence
  // arithmetic produces (10,000 lurkers / 10 s = 1,000); it previously
  // printed 100. The check remains so a future edit cannot silently
  // reintroduce the slip.
  fable_stated_cursor_requests_per_second: 1_000,
  // §15 prints these to one significant figure; 19,200 and 9,600 are what its
  // own cadences produce. Both are recorded so neither can be quietly adopted
  // as the other.
  fable_displayed_pack_reads_per_day: 19_000,
  fable_displayed_workshop_pushes_per_day: 10_000,
  fable_displayed_promotions_per_day: 800,
  // No `burst`: the operator resolved affordability with a ceiling instead
  // (below), so storm duration and frequency stay undeclared without blocking
  // the reconciliation. The pricing figures are pinned in the W12.4b report
  // with the same retrieval date.
  operator_ceiling: {
    usd_per_month: 1_000,
    accepted_on: "2026-08-17",
    pricing: {
      retrieved_on: "2026-08-17",
      monthly_base_usd: 5,
      included_requests_per_month: 10_000_000,
      request_usd_per_million: 0.3,
      included_cpu_ms_per_month: 30_000_000,
      cpu_usd_per_million_ms: 0.02,
      assumed_cursor_cpu_ms_per_request: 1,
    },
  },
  sizing_line_fellows: 1_000,
  // Fable §10.1 states no active-day duration for its 1,000-Fellow line either.
  // A full day is what its ~45M/mo figure actually requires, and recording that
  // is what makes the mismatch with §15's four-hour example computable.
  sizing_line_active_seconds_per_fellow_day: 86_400,
  fable_table_requests_per_month: 45_000_000,
  sizing_line_enumerated_request_classes: SIZING_LINE_ENUMERATED_REQUEST_CLASSES,
  sizing_line_unenumerated_request_classes: SIZING_LINE_UNENUMERATED_REQUEST_CLASSES,
};

export interface CostModelAssumption {
  readonly code: "FABLE_ACTIVE_TIME_INFERRED";
  readonly status: "inferred";
  readonly active_seconds_per_fellow_day: 14_400;
  readonly active_hours_per_fellow_day: 4;
  readonly basis: string;
}

/**
 * §15 gives the daily read total and cadences but does not state an active-day
 * duration. Four hours is inferred from 19,200 reads / (80 fellows × 60 s).
 */
export const FABLE_WORKED_EXAMPLE_ASSUMPTIONS: readonly CostModelAssumption[] = [
  {
    code: "FABLE_ACTIVE_TIME_INFERRED",
    status: "inferred",
    active_seconds_per_fellow_day: 14_400,
    active_hours_per_fellow_day: 4,
    basis:
      "Derived from Fable §15's 19,200 pack reads/day, 80 working Fellows, and 60-second pack cadence; not stated as a plan input.",
  },
];

export interface FableWorkloadArithmetic {
  readonly problems: number;
  readonly pack_reads_per_day: number;
  readonly workshop_pushes_per_day: number;
  readonly promotions_per_day: number;
  readonly cursor_requests_per_second: number;
  /** Fable §15's stated approximation; retained beside the calculation, not copied into it. */
  readonly fable_stated_cursor_requests_per_second: number;
  /** Sustained-at-peak totals, stated so the 45M row can be compared against them. */
  readonly cursor_requests_per_30_days_at_computed_peak: number;
  readonly cursor_requests_per_30_days_at_stated_rate: number;
  /**
   * The §15 worked example's own base load: 19,200 + 9,600 + 800 = 29,600,
   * computed from the declared cadences. This is the exact figure.
   */
  readonly base_load_per_day: number;
  /**
   * The sum of the ROUNDED values §15 displays: 19,000 + 10,000 + 800 = 29,800.
   * Reported so the bead's 29,800 is visible as what it is — a sum of rounded
   * display figures — and never mistaken for the exact base load above.
   */
  readonly fable_displayed_base_load_per_day: number;
  /** The individual rounded values §15 prints, kept beside their exact counterparts. */
  readonly fable_displayed_pack_reads_per_day: number;
  readonly fable_displayed_workshop_pushes_per_day: number;
  readonly fable_displayed_promotions_per_day: number;
  /** What the §15 table figure implies per day. */
  readonly fable_table_requests_per_day: number;
  /**
   * The §10.1 line the table figure comes from, at its own implied duty cycle,
   * and the same population at §15's four-hour one. These differ by ~6x, which
   * is the whole of the duty-cycle discrepancy.
   *
   * Both count PACK READS ONLY. The sizing line names no other request class,
   * which is precisely why nothing here is subtracted from the table row.
   */
  readonly sizing_line_requests_per_day: number;
  readonly sizing_line_requests_per_day_at_worked_example_duty_cycle: number;
  /**
   * The request classes the §10.1 sizing line actually enumerates, and those it
   * does not. Recorded because the missing classes are the reason no storm room,
   * burst duration, or headroom figure is published: a remainder computed from
   * an incomplete enumeration is not a measurement of what is left over.
   */
  readonly sizing_line_enumerated_request_classes: readonly string[];
  readonly sizing_line_unenumerated_request_classes: readonly string[];
  /**
   * The duty cycles the two scenarios imply, carried here so discrepancy
   * detection reads this workload rather than the module's default constant.
   */
  readonly worked_example_active_seconds_per_fellow_day: number;
  readonly sizing_line_active_seconds_per_fellow_day: number;
  /**
   * Present only when an operator has accepted a burst shape. `undefined` means
   * the reconciliation is still open — it never means zero.
   *
   * Even when present this is only the burst's own volume; it is NOT compared
   * against any headroom, because no accepted headroom figure exists.
   */
  readonly declared_burst_requests_per_day?: number;
  /**
   * Present only when an operator ceiling is declared: the Workers cost of
   * the computed peak sustained for a full 30 days at the declared pinned
   * pricing, in USD rounded to cents. A bound estimate for the reconciliation
   * — never published as a forecast.
   */
  readonly sustained_peak_monthly_cost_usd?: number;
  /** Echoed from the input when declared, so discrepancy checks read the workload. */
  readonly operator_ceiling_usd_per_month?: number;
  /** Echoed decision metadata for the resolution record. */
  readonly operator_ceiling_accepted_on?: string;
  readonly operator_ceiling_pricing_retrieved_on?: string;
}

export interface ExpectedReceiptProvenance {
  readonly run_id?: string;
  readonly revision?: string;
  readonly dirty_state?: "clean" | "dirty";
  readonly source_digest?: string;
}

export interface ExactObservedRatio {
  readonly numerator: number;
  readonly denominator: number;
  readonly unit: "observed rows / selected settled write receipt";
}

export interface AcceptedLocalMeasurement {
  readonly state: "accepted-local";
  readonly artifact_digest: string;
  /** Provenance asserted by the receipt, not the verifier process's current Git state. */
  readonly receipt_provenance: {
    readonly run_id: string;
    readonly revision: string;
    readonly source_digest: string;
    readonly dirty_state: "clean" | "dirty";
  };
  readonly scope: typeof S2_LOCAL_SCOPE;
  readonly bindings: {
    readonly d1: "DB";
    readonly durable_object: "KRATER_OUTBOX";
    readonly r2: null;
  };
  readonly metric_scope: typeof S2_COST_METRIC_SCOPE;
  readonly successful_batch_metric_scope: typeof S2_SUCCESSFUL_BATCH_SCOPE;
  readonly failed_retry_batch_metrics: typeof S2_FAILED_RETRY_SCOPE;
  readonly write_claim_wall_scope: typeof S2_WRITE_CLAIM_SCOPE;
  readonly write_receipt_count: number;
  /** Counters observed in the receipt; none is promoted to a complete D1-row total. */
  readonly measured_counters: {
    readonly write_receipt_count: number;
    readonly sum_successful_batch_rows_read: number;
    readonly sum_successful_batch_rows_written: number;
    readonly sum_preflight_rows_read: number;
    readonly sum_preflight_rows_written: number;
    readonly sum_preflight_statements: number;
    readonly sum_retry_count: number;
  };
  readonly known_settled_batch_rows_read: number;
  readonly known_settled_batch_rows_written: number;
  readonly known_preflight_rows_read: number;
  readonly known_preflight_rows_written: number;
  readonly observed_rows_per_selected_settled_write_receipt: {
    readonly settled_batch_read: ExactObservedRatio;
    readonly settled_batch_written: ExactObservedRatio;
    readonly preflight_read: ExactObservedRatio;
    readonly preflight_written: ExactObservedRatio;
  };
  readonly local_p95_ms: {
    readonly write_phase: number;
    readonly preflight_wall: number;
    readonly write_claim_wall: number;
  };
  readonly known_row_total_exclusions: readonly (typeof REQUIRED_ROW_TOTAL_EXCLUSIONS)[number][];
}

export interface UnavailableMeasurement {
  readonly state: "unavailable" | "invalid";
  readonly artifact_digest: null;
}

export type CostVerificationCode =
  | "S2_COST_MEASUREMENT_UNAVAILABLE"
  | "S2_COST_RECEIPT_UNREADABLE"
  | "S2_COST_RECEIPT_INVALID"
  | "S2_COST_RECEIPT_TOO_LARGE"
  | "COST_MODEL_ARGUMENT_INVALID"
  | "COST_MODEL_EXTERNAL_MEASUREMENTS_UNAVAILABLE";

export interface CostVerificationResult {
  readonly status: "blocked";
  readonly code: CostVerificationCode;
  readonly workload: FableWorkloadArithmetic;
  readonly s2: AcceptedLocalMeasurement | UnavailableMeasurement;
  readonly source_discrepancies: readonly SourceDiscrepancy[];
  readonly source_resolutions: readonly SourceResolution[];
  readonly assumptions: readonly CostModelAssumption[];
  readonly unknowns: readonly string[];
  /** Pinned billing citations, including any that could not be verified. */
  readonly pinned_sources: readonly PinnedSourceRecord[];
  /** False while any mandated source lacks confirmed primary-page text. */
  readonly pinned_sources_fully_verified: boolean;
}

/**
 * What a discrepancy stops the receipt from asserting.
 *
 * G0 closes from the structured receipt, not from this file's comments. A
 * discrepancy that emits only its numbers leaves the reader to infer the
 * boundary, and an inferred boundary is exactly the kind of quiet claim this
 * verifier exists to refuse. Every variant therefore carries one of these, so
 * the withheld quantity and the input that would release it travel in the
 * evidence itself.
 */
export interface DiscrepancyNoClaim {
  /** The quantity or verdict this discrepancy prevents the receipt from publishing. */
  readonly withheld: string;
  /** Plain statement of what is not claimed, and why the numbers alone do not settle it. */
  readonly statement: string;
  /** What must be supplied to lift the boundary. Never inferred by this verifier. */
  readonly required_operator_inputs: readonly string[];
}

/**
 * Six independent findings, deliberately not merged.
 *
 * Correcting the 10x cursor slip does not reconcile the table; correcting the
 * table does not settle which duty cycle the plan means; settling the duty
 * cycle does not supply a burst shape; and none of those makes the ~45M row
 * decomposable into storm room. The rounded-display mismatch is separate again:
 * it is a labelling defect, not an arithmetic one. A single code would let one
 * fix look like six, and each of these is cleared by a different input — which
 * the independence test asserts one at a time.
 */
export type SourceDiscrepancy =
  | {
      /**
       * §15's printed cursor rate differs from its own cadence arithmetic.
       * §15 printed "≈100 req/s" until the 2026-08-17 correction; the check
       * remains so the slip cannot be silently reintroduced.
       */
      readonly code: "FABLE_CURSOR_RATE_MISMATCH";
      readonly stated: number;
      readonly computed: number;
      readonly unit: "requests / second";
      readonly no_claim: DiscrepancyNoClaim;
    }
  | {
      /**
       * The ~45M/mo table row is §10.1's 1,000-Fellow sizing line, not the
       * §15 worked example (20 problems / 80 Fellows). The storm never enters
       * the table arithmetic at all, so "room inside 45M" cannot be obtained by
       * subtracting the worked example's base load from it.
       */
      readonly code: "FABLE_TABLE_SCENARIO_MISMATCH";
      readonly table_requests_per_day: number;
      readonly sizing_line_requests_per_day: number;
      readonly worked_example_base_load_per_day: number;
      readonly unit: "requests / day";
      readonly no_claim: DiscrepancyNoClaim;
    }
  | {
      /**
       * §15's example implies four active hours; §10.1's sizing line implies a
       * full day. The plan never states either, and the storm room swings by
       * more than an order of magnitude depending on which is meant.
       */
      readonly code: "FABLE_DUTY_CYCLE_MISMATCH";
      readonly worked_example_active_seconds: number;
      readonly sizing_line_active_seconds: number;
      readonly sizing_line_requests_per_day: number;
      readonly sizing_line_requests_per_day_at_worked_example_duty_cycle: number;
      readonly unit: "requests / day";
      readonly no_claim: DiscrepancyNoClaim;
    }
  | {
      /**
       * Not an arithmetic error: a missing operator decision. Peak is derived,
       * duration and frequency are not, and this verifier refuses to supply
       * them. Emitted only when no affordability alternative stands: an
       * operator ceiling that covers a fully sustained peak month makes the
       * burst shape non-load-bearing (recorded as a resolution, not here).
       */
      readonly code: "FABLE_BURST_SHAPE_UNDECLARED";
      readonly computed_peak_requests_per_second: number;
      readonly required_operator_inputs: readonly ["seconds_per_occurrence", "occurrences_per_day"];
      readonly no_claim: DiscrepancyNoClaim;
    }
  | {
      /**
       * The operator accepted a ceiling that a fully sustained peak month
       * exceeds at the declared pinned pricing. Affordability is then NOT
       * established: a burst shape, a higher ceiling, or cheaper serving must
       * be decided.
       */
      readonly code: "FABLE_OPERATOR_CEILING_EXCEEDED";
      readonly ceiling_usd_per_month: number;
      readonly sustained_peak_monthly_cost_usd: number;
      readonly unit: "usd / month";
      readonly no_claim: DiscrepancyNoClaim;
    }
  | {
      /**
       * Why no storm room, burst duration, or headroom number is published.
       *
       * The ~45M/mo row is §10.1's 1,000-Fellow sizing line, and that line
       * enumerates PACK READS ONLY — it states nothing about workshop pushes,
       * promotions, cursor polls, session opens, or promotion validation for
       * that population. Subtracting it from the row therefore does not yield
       * "room for the storm"; it yields the row minus one unnamed fraction of
       * its own scenario.
       *
       * Both candidate figures are refused for that reason: 60,000/day (row
       * minus the pack-read line) and 1,470,200/day (row minus the §15 worked
       * example, a different and smaller scenario). Each is arithmetically
       * derivable and neither is a headroom, so the verifier reports the
       * decision as outstanding instead of picking one.
       */
      readonly code: "FABLE_STORM_ROOM_UNRESOLVED";
      readonly table_requests_per_day: number;
      readonly sizing_line_requests_per_day: number;
      readonly enumerated_request_classes: readonly string[];
      readonly unenumerated_request_classes: readonly string[];
      readonly reason: string;
      readonly required_operator_inputs: readonly [
        "accepted_scenario_with_complete_request_class_enumeration",
      ];
      readonly no_claim: DiscrepancyNoClaim;
    }
  | {
      /**
       * §15 displays rounded figures; the bead sums those and reports 29,800.
       * The exact cadences give 29,600. Neither number is wrong for what it is,
       * and the 200/day gap is small — but it is the difference between a sum of
       * display values and a computed base load, and the acceptance criterion
       * currently encodes the former as if it were the latter.
       */
      readonly code: "FABLE_ROUNDED_DISPLAY_BASE_LOAD_MISMATCH";
      readonly exact_base_load_per_day: number;
      readonly rounded_display_sum_per_day: number;
      readonly difference_per_day: number;
      readonly exact_components: {
        readonly pack_reads_per_day: number;
        readonly workshop_pushes_per_day: number;
        readonly promotions_per_day: number;
      };
      readonly rounded_display_components: {
        readonly pack_reads_per_day: number;
        readonly workshop_pushes_per_day: number;
        readonly promotions_per_day: number;
      };
      readonly authority: "exact_components";
      readonly unit: "requests / day";
      readonly no_claim: DiscrepancyNoClaim;
    };

/** The closed set of discrepancy codes, derived so the roster cannot drift. */
export type SourceDiscrepancyCode = SourceDiscrepancy["code"];

/**
 * One no-claim boundary per code, in one place.
 *
 * Keyed by the union's own code type, so adding a variant without a boundary is
 * a compile error rather than a receipt that silently omits one.
 */
export const DISCREPANCY_NO_CLAIM: Readonly<Record<SourceDiscrepancyCode, DiscrepancyNoClaim>> = {
  FABLE_CURSOR_RATE_MISMATCH: {
    withheld: "stated_cursor_request_rate",
    statement:
      "Not claimed: that the plan's printed cursor rate is the correct one. Both the printed value and the value the plan's own cadence arithmetic yields are reported, and neither is asserted as a deployed rate.",
    required_operator_inputs: ["corrected_plan_text_or_accepted_stated_rate"],
  },
  FABLE_TABLE_SCENARIO_MISMATCH: {
    withheld: "storm_room_per_day",
    statement:
      "Not claimed: that the table row and the worked example describe the same scenario. Because they do not, no difference taken between them is reported as headroom.",
    required_operator_inputs: ["accepted_scenario_with_complete_request_class_enumeration"],
  },
  FABLE_DUTY_CYCLE_MISMATCH: {
    withheld: "requests_per_day_at_a_decided_duty_cycle",
    statement:
      "Not claimed: a duty cycle for the sizing line. Both the four-hour and the full-day readings are reported; neither is chosen, and no figure that depends on choosing one is published.",
    required_operator_inputs: ["accepted_active_seconds_per_fellow_day"],
  },
  FABLE_BURST_SHAPE_UNDECLARED: {
    withheld: "burst_duration_and_frequency",
    statement:
      "Not claimed: a burst duration or frequency. The peak is derived from cadence arithmetic; the shape is an operator decision this verifier refuses to supply.",
    required_operator_inputs: ["seconds_per_occurrence", "occurrences_per_day"],
  },
  FABLE_OPERATOR_CEILING_EXCEEDED: {
    withheld: "affordability_verdict",
    statement:
      "Not claimed: that the workload is affordable. A fully sustained peak month exceeds the accepted ceiling at the pinned pricing, so affordability is open rather than refuted.",
    required_operator_inputs: [
      "higher_accepted_ceiling_or_declared_burst_shape_or_cheaper_serving",
    ],
  },
  FABLE_STORM_ROOM_UNRESOLVED: {
    withheld: "storm_room_per_day",
    statement:
      "Not claimed: any storm-room, burst-duration, or headroom figure. Two candidates are arithmetically derivable from the row and neither is a headroom, so the decision is reported as outstanding instead of one being picked.",
    required_operator_inputs: ["accepted_scenario_with_complete_request_class_enumeration"],
  },
  FABLE_ROUNDED_DISPLAY_BASE_LOAD_MISMATCH: {
    withheld: "base_load_per_day_as_a_plan_figure",
    statement:
      "Not claimed: that the plan's displayed sum is the computed base load. The exact component cadences are authoritative here; the gap is a display-rounding artifact and this verifier does not reconcile it.",
    required_operator_inputs: ["corrected_plan_display_or_accepted_rounded_figure"],
  },
};

/**
 * Decisions that CLOSE a formerly open finding, recorded beside the
 * discrepancies so the receipt shows both what is still open and what was
 * resolved — and by whose decision, on which date, against which pinned
 * figures.
 */
export type SourceResolution = {
  /**
   * The operator's accepted ceiling covers even a fully sustained peak month
   * at the declared pinned pricing, so storm duration and frequency are
   * non-load-bearing for affordability. The burst shape remains undeclared as
   * a decision, not an oversight; it stays on the measurement obligations for
   * efficiency telemetry.
   */
  readonly code: "OPERATOR_CEILING_COVERS_SUSTAINED_PEAK";
  readonly ceiling_usd_per_month: number;
  readonly sustained_peak_monthly_cost_usd: number;
  readonly accepted_on: string;
  readonly pricing_retrieved_on: string;
  readonly unit: "usd / month";
};

export class CostVerifierError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "CostVerifierError";
  }
}

function isSafeInteger(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function requireNonNegativeInteger(value: unknown, field: string): number {
  if (!isSafeInteger(value)) {
    throw new CostVerifierError(
      "WORKLOAD_INPUT_INVALID",
      `${field} must be a non-negative integer.`,
    );
  }
  return value;
}

function requirePositiveInteger(value: unknown, field: string): number {
  const parsed = requireNonNegativeInteger(value, field);
  if (parsed === 0) {
    throw new CostVerifierError("WORKLOAD_INPUT_INVALID", `${field} must be positive.`);
  }
  return parsed;
}

function checkedProduct(left: number, right: number, field: string): number {
  const product = left * right;
  if (!Number.isSafeInteger(product)) {
    throw new CostVerifierError(
      "WORKLOAD_INPUT_INVALID",
      `${field} exceeds the safe integer range.`,
    );
  }
  return product;
}

/**
 * Request-class names are compared and reported, so a malformed list must fail
 * loudly rather than reach a discrepancy record as `undefined` entries that
 * would silently shorten the "what is missing" census.
 */
function requireRequestClasses(value: unknown, field: string): readonly string[] {
  if (!Array.isArray(value) || value.some((entry) => typeof entry !== "string" || entry === "")) {
    throw new CostVerifierError(
      "WORKLOAD_INPUT_INVALID",
      `${field} must be an array of non-empty strings.`,
    );
  }
  return [...(value as readonly string[])];
}

function exactQuotient(numerator: number, denominator: number, field: string): number {
  if (numerator % denominator !== 0) {
    throw new CostVerifierError(
      "WORKLOAD_CADENCE_NOT_INTEGRAL",
      `${field} would require rounding, which this verifier forbids.`,
    );
  }
  return numerator / denominator;
}

const SECONDS_PER_DAY = 86_400;
const DAYS_PER_MONTH = 30;

/**
 * A burst is either fully declared or absent. A half-declared one — a duration
 * with no frequency, or the reverse — is refused rather than completed with a
 * default, because the default would become the reconciliation.
 */
function requireBurstOrUndeclared(burst: FableBurstInput | undefined): FableBurstInput | undefined {
  if (burst === undefined) return undefined;
  return {
    seconds_per_occurrence: requirePositiveInteger(
      burst.seconds_per_occurrence,
      "burst.seconds_per_occurrence",
    ),
    occurrences_per_day: requirePositiveInteger(
      burst.occurrences_per_day,
      "burst.occurrences_per_day",
    ),
  };
}

export function calculateFableWorkload(input: FableWorkedExampleInput): FableWorkloadArithmetic {
  const problems = requirePositiveInteger(input.problems, "problems");
  const fellows = requireNonNegativeInteger(input.working_fellows, "working_fellows");
  const activeSeconds = requirePositiveInteger(
    input.active_seconds_per_fellow_day,
    "active_seconds_per_fellow_day",
  );
  if (activeSeconds > 86_400) {
    throw new CostVerifierError(
      "WORKLOAD_INPUT_INVALID",
      "active_seconds_per_fellow_day must not exceed one day.",
    );
  }
  const packCadence = requirePositiveInteger(input.pack_cadence_seconds, "pack_cadence_seconds");
  const workshopCadence = requirePositiveInteger(
    input.workshop_push_cadence_seconds,
    "workshop_push_cadence_seconds",
  );
  const promotionsPerFellow = requireNonNegativeInteger(
    input.promotions_per_fellow_day,
    "promotions_per_fellow_day",
  );
  const lurkers = requireNonNegativeInteger(input.lurkers, "lurkers");
  const cursorPoll = requirePositiveInteger(input.cursor_poll_seconds, "cursor_poll_seconds");
  const statedCursorRate = requireNonNegativeInteger(
    input.fable_stated_cursor_requests_per_second,
    "fable_stated_cursor_requests_per_second",
  );
  const displayedPackReads = requireNonNegativeInteger(
    input.fable_displayed_pack_reads_per_day,
    "fable_displayed_pack_reads_per_day",
  );
  const displayedWorkshopPushes = requireNonNegativeInteger(
    input.fable_displayed_workshop_pushes_per_day,
    "fable_displayed_workshop_pushes_per_day",
  );
  const displayedPromotions = requireNonNegativeInteger(
    input.fable_displayed_promotions_per_day,
    "fable_displayed_promotions_per_day",
  );

  const sizingFellows = requirePositiveInteger(input.sizing_line_fellows, "sizing_line_fellows");
  const sizingActiveSeconds = requirePositiveInteger(
    input.sizing_line_active_seconds_per_fellow_day,
    "sizing_line_active_seconds_per_fellow_day",
  );
  const tablePerMonth = requirePositiveInteger(
    input.fable_table_requests_per_month,
    "fable_table_requests_per_month",
  );
  const burst = requireBurstOrUndeclared(input.burst);

  const activeFellowSeconds = checkedProduct(
    fellows,
    activeSeconds,
    "working_fellows × active_seconds_per_fellow_day",
  );
  const cursorPerSecond = exactQuotient(lurkers, cursorPoll, "cursor_requests_per_second");
  const packReadsPerDay = exactQuotient(activeFellowSeconds, packCadence, "pack_reads_per_day");
  const workshopPushesPerDay = exactQuotient(
    activeFellowSeconds,
    workshopCadence,
    "workshop_pushes_per_day",
  );
  const promotionsPerDay = checkedProduct(
    fellows,
    promotionsPerFellow,
    "working_fellows × promotions_per_fellow_day",
  );
  const baseLoadPerDay = packReadsPerDay + workshopPushesPerDay + promotionsPerDay;
  const tablePerDay = exactQuotient(tablePerMonth, DAYS_PER_MONTH, "fable_table_requests_per_day");
  const sizingPerDay = exactQuotient(
    checkedProduct(sizingFellows, sizingActiveSeconds, "sizing fellows × sizing seconds"),
    packCadence,
    "sizing_line_requests_per_day",
  );
  const sustainedRequestsAtPeak = checkedProduct(
    checkedProduct(cursorPerSecond, SECONDS_PER_DAY, "peak × seconds/day"),
    DAYS_PER_MONTH,
    "peak × seconds/day × days",
  );
  const ceiling = input.operator_ceiling;
  let sustainedPeakMonthlyCostUsd: number | undefined;
  if (ceiling !== undefined) {
    const pricing = ceiling.pricing;
    const excessRequests = Math.max(
      0,
      sustainedRequestsAtPeak - pricing.included_requests_per_month,
    );
    const excessCpuMs = Math.max(
      0,
      checkedProduct(
        sustainedRequestsAtPeak,
        pricing.assumed_cursor_cpu_ms_per_request,
        "sustained requests × assumed cursor cpu ms",
      ) - pricing.included_cpu_ms_per_month,
    );
    // Money is a bound estimate, not a ledger: cents rounding is declared and
    // the figure is only ever compared against the ceiling, never published.
    sustainedPeakMonthlyCostUsd =
      Math.round(
        (pricing.monthly_base_usd +
          (excessRequests / 1_000_000) * pricing.request_usd_per_million +
          (excessCpuMs / 1_000_000) * pricing.cpu_usd_per_million_ms) *
          100,
      ) / 100;
  }
  // No storm-room subtraction is performed. `tablePerDay - sizingPerDay` is
  // arithmetically available and deliberately not taken: the sizing line
  // enumerates one request class, so the remainder is not headroom. See
  // FABLE_STORM_ROOM_UNRESOLVED.
  return {
    problems,
    pack_reads_per_day: exactQuotient(activeFellowSeconds, packCadence, "pack_reads_per_day"),
    workshop_pushes_per_day: exactQuotient(
      activeFellowSeconds,
      workshopCadence,
      "workshop_pushes_per_day",
    ),
    promotions_per_day: checkedProduct(
      fellows,
      promotionsPerFellow,
      "working_fellows × promotions_per_fellow_day",
    ),
    cursor_requests_per_second: cursorPerSecond,
    fable_stated_cursor_requests_per_second: statedCursorRate,
    cursor_requests_per_30_days_at_computed_peak: sustainedRequestsAtPeak,
    cursor_requests_per_30_days_at_stated_rate: checkedProduct(
      checkedProduct(statedCursorRate, SECONDS_PER_DAY, "stated × seconds/day"),
      DAYS_PER_MONTH,
      "stated × seconds/day × days",
    ),
    base_load_per_day: baseLoadPerDay,
    fable_displayed_base_load_per_day:
      displayedPackReads + displayedWorkshopPushes + displayedPromotions,
    fable_displayed_pack_reads_per_day: displayedPackReads,
    fable_displayed_workshop_pushes_per_day: displayedWorkshopPushes,
    fable_displayed_promotions_per_day: displayedPromotions,
    fable_table_requests_per_day: tablePerDay,
    sizing_line_requests_per_day: sizingPerDay,
    sizing_line_requests_per_day_at_worked_example_duty_cycle: exactQuotient(
      checkedProduct(sizingFellows, activeSeconds, "sizing fellows × worked-example seconds"),
      packCadence,
      "sizing_line_requests_per_day_at_worked_example_duty_cycle",
    ),
    sizing_line_enumerated_request_classes: requireRequestClasses(
      input.sizing_line_enumerated_request_classes,
      "sizing_line_enumerated_request_classes",
    ),
    sizing_line_unenumerated_request_classes: requireRequestClasses(
      input.sizing_line_unenumerated_request_classes,
      "sizing_line_unenumerated_request_classes",
    ),
    worked_example_active_seconds_per_fellow_day: activeSeconds,
    sizing_line_active_seconds_per_fellow_day: sizingActiveSeconds,
    ...(burst === undefined
      ? {}
      : {
          declared_burst_requests_per_day: checkedProduct(
            checkedProduct(cursorPerSecond, burst.seconds_per_occurrence, "peak × burst seconds"),
            burst.occurrences_per_day,
            "peak × burst seconds × occurrences",
          ),
        }),
    ...(ceiling === undefined
      ? {}
      : {
          sustained_peak_monthly_cost_usd: sustainedPeakMonthlyCostUsd,
          operator_ceiling_usd_per_month: ceiling.usd_per_month,
          operator_ceiling_accepted_on: ceiling.accepted_on,
          operator_ceiling_pricing_retrieved_on: ceiling.pricing.retrieved_on,
        }),
  };
}

function sourceDiscrepancies(workload: FableWorkloadArithmetic): readonly SourceDiscrepancy[] {
  const found: SourceDiscrepancy[] = [];
  if (workload.cursor_requests_per_second !== workload.fable_stated_cursor_requests_per_second) {
    found.push({
      code: "FABLE_CURSOR_RATE_MISMATCH",
      no_claim: DISCREPANCY_NO_CLAIM.FABLE_CURSOR_RATE_MISMATCH,
      stated: workload.fable_stated_cursor_requests_per_second,
      computed: workload.cursor_requests_per_second,
      unit: "requests / second",
    });
  }
  // The table row is the sizing line, not the worked example. Detected by the
  // row matching the former and not the latter, rather than asserted.
  if (workload.fable_table_requests_per_day !== workload.base_load_per_day) {
    found.push({
      code: "FABLE_TABLE_SCENARIO_MISMATCH",
      no_claim: DISCREPANCY_NO_CLAIM.FABLE_TABLE_SCENARIO_MISMATCH,
      table_requests_per_day: workload.fable_table_requests_per_day,
      sizing_line_requests_per_day: workload.sizing_line_requests_per_day,
      worked_example_base_load_per_day: workload.base_load_per_day,
      unit: "requests / day",
    });
  }
  // Read from the workload, never from the module default: a caller checking a
  // non-default scenario must be told about THAT scenario's duty cycles.
  if (
    workload.sizing_line_requests_per_day !==
    workload.sizing_line_requests_per_day_at_worked_example_duty_cycle
  ) {
    found.push({
      code: "FABLE_DUTY_CYCLE_MISMATCH",
      no_claim: DISCREPANCY_NO_CLAIM.FABLE_DUTY_CYCLE_MISMATCH,
      worked_example_active_seconds: workload.worked_example_active_seconds_per_fellow_day,
      sizing_line_active_seconds: workload.sizing_line_active_seconds_per_fellow_day,
      sizing_line_requests_per_day: workload.sizing_line_requests_per_day,
      sizing_line_requests_per_day_at_worked_example_duty_cycle:
        workload.sizing_line_requests_per_day_at_worked_example_duty_cycle,
      unit: "requests / day",
    });
  }
  const ceilingUsdPerMonth = workload.operator_ceiling_usd_per_month;
  const sustainedCostUsd = workload.sustained_peak_monthly_cost_usd;
  const ceilingCovers =
    ceilingUsdPerMonth !== undefined &&
    sustainedCostUsd !== undefined &&
    sustainedCostUsd <= ceilingUsdPerMonth;
  if (workload.declared_burst_requests_per_day === undefined && !ceilingCovers) {
    found.push({
      code: "FABLE_BURST_SHAPE_UNDECLARED",
      no_claim: DISCREPANCY_NO_CLAIM.FABLE_BURST_SHAPE_UNDECLARED,
      computed_peak_requests_per_second: workload.cursor_requests_per_second,
      required_operator_inputs: ["seconds_per_occurrence", "occurrences_per_day"],
    });
  }
  if (
    ceilingUsdPerMonth !== undefined &&
    sustainedCostUsd !== undefined &&
    sustainedCostUsd > ceilingUsdPerMonth
  ) {
    found.push({
      code: "FABLE_OPERATOR_CEILING_EXCEEDED",
      no_claim: DISCREPANCY_NO_CLAIM.FABLE_OPERATOR_CEILING_EXCEEDED,
      ceiling_usd_per_month: ceilingUsdPerMonth,
      sustained_peak_monthly_cost_usd: sustainedCostUsd,
      unit: "usd / month",
    });
  }
  // Raised whenever the sizing line leaves request classes unaccounted for. It
  // does not depend on the burst shape: even a fully declared burst would not
  // make the row decomposable, so declaring one must not clear this.
  if (workload.sizing_line_unenumerated_request_classes.length > 0) {
    found.push({
      code: "FABLE_STORM_ROOM_UNRESOLVED",
      no_claim: DISCREPANCY_NO_CLAIM.FABLE_STORM_ROOM_UNRESOLVED,
      table_requests_per_day: workload.fable_table_requests_per_day,
      sizing_line_requests_per_day: workload.sizing_line_requests_per_day,
      enumerated_request_classes: workload.sizing_line_enumerated_request_classes,
      unenumerated_request_classes: workload.sizing_line_unenumerated_request_classes,
      reason:
        "The ~45M/mo row is a 1,000-Fellow sizing line that enumerates pack reads only, so subtracting it from the row does not yield storm room. No storm-room, burst-duration, or headroom figure is established until an operator supplies an internally complete scenario.",
      required_operator_inputs: ["accepted_scenario_with_complete_request_class_enumeration"],
    });
  }
  if (workload.fable_displayed_base_load_per_day !== workload.base_load_per_day) {
    found.push({
      code: "FABLE_ROUNDED_DISPLAY_BASE_LOAD_MISMATCH",
      no_claim: DISCREPANCY_NO_CLAIM.FABLE_ROUNDED_DISPLAY_BASE_LOAD_MISMATCH,
      exact_base_load_per_day: workload.base_load_per_day,
      rounded_display_sum_per_day: workload.fable_displayed_base_load_per_day,
      difference_per_day: workload.fable_displayed_base_load_per_day - workload.base_load_per_day,
      exact_components: {
        pack_reads_per_day: workload.pack_reads_per_day,
        workshop_pushes_per_day: workload.workshop_pushes_per_day,
        promotions_per_day: workload.promotions_per_day,
      },
      rounded_display_components: {
        pack_reads_per_day: workload.fable_displayed_pack_reads_per_day,
        workshop_pushes_per_day: workload.fable_displayed_workshop_pushes_per_day,
        promotions_per_day: workload.fable_displayed_promotions_per_day,
      },
      authority: "exact_components",
      unit: "requests / day",
    });
  }
  return found;
}

function sourceResolutions(workload: FableWorkloadArithmetic): readonly SourceResolution[] {
  const ceilingUsdPerMonth = workload.operator_ceiling_usd_per_month;
  const sustainedCostUsd = workload.sustained_peak_monthly_cost_usd;
  if (
    ceilingUsdPerMonth === undefined ||
    sustainedCostUsd === undefined ||
    sustainedCostUsd > ceilingUsdPerMonth ||
    workload.operator_ceiling_accepted_on === undefined ||
    workload.operator_ceiling_pricing_retrieved_on === undefined
  ) {
    return [];
  }
  return [
    {
      code: "OPERATOR_CEILING_COVERS_SUSTAINED_PEAK",
      ceiling_usd_per_month: ceilingUsdPerMonth,
      sustained_peak_monthly_cost_usd: sustainedCostUsd,
      accepted_on: workload.operator_ceiling_accepted_on,
      pricing_retrieved_on: workload.operator_ceiling_pricing_retrieved_on,
      unit: "usd / month",
    },
  ];
}

/** Exposed so each finding's independence can be cleared and asserted separately. */
export function costModelSourceDiscrepancies(
  workload: FableWorkloadArithmetic,
): readonly SourceDiscrepancy[] {
  return sourceDiscrepancies(workload);
}

/** Exposed so the resolution record can be asserted independently of the receipt. */
export function costModelSourceResolutions(
  workload: FableWorkloadArithmetic,
): readonly SourceResolution[] {
  return sourceResolutions(workload);
}

/**
 * The billing identity, at the pure-arithmetic seam.
 *
 * A billed request is an INBOUND request to the Worker route. Cache hits and
 * misses are billed alike; only CPU is avoided on a hit, and D1 is not read at
 * all. So this deliberately ignores `handlerExecutions` and `d1RowsRead` — they
 * are accepted only to make the independence explicit and checkable, and a
 * caller that expected billing to fall with execution gets the same number.
 *
 * This is arithmetic over supplied counts, NOT a measurement: nothing here
 * observes a real edge. `billed_worker_requests` and
 * `worker_cache_hit_billing_rate` remain unknowns for exactly that reason.
 */
export function billedRequestsForInbound(
  inboundRequests: number,
  handlerExecutions: number,
  d1RowsRead: number,
): number {
  const inbound = requireNonNegativeInteger(inboundRequests, "inboundRequests");
  const executions = requireNonNegativeInteger(handlerExecutions, "handlerExecutions");
  requireNonNegativeInteger(d1RowsRead, "d1RowsRead");
  if (executions > inbound) {
    throw new CostVerifierError(
      "WORKLOAD_INPUT_INVALID",
      "A Worker cannot execute more times than it was entered.",
    );
  }
  return inbound;
}

export function receiptDigest(receiptBytes: Uint8Array): string {
  return createHash("sha256").update(receiptBytes).digest("hex");
}

function assertExpectedProvenance(
  receipt: S2CostMeasurementReceipt,
  expected: ExpectedReceiptProvenance | undefined,
): void {
  if (expected !== undefined) {
    if (
      (expected.run_id !== undefined && receipt.run_id !== expected.run_id) ||
      (expected.revision !== undefined && receipt.revision !== expected.revision) ||
      (expected.dirty_state !== undefined && receipt.dirty_state !== expected.dirty_state) ||
      (expected.source_digest !== undefined && receipt.source_digest !== expected.source_digest)
    ) {
      throw new CostVerifierError("S2_COST_RECEIPT_INVALID", "receipt provenance does not match.");
    }
  }
}

function ratio(numerator: number, denominator: number): ExactObservedRatio {
  return {
    numerator,
    denominator,
    unit: "observed rows / selected settled write receipt",
  };
}

const COST_MODEL_UNKNOWNS = [
  // The quantity the whole reconciliation turns on. A cache HIT is still a
  // billed request, so "it lands on the cheapest path" is true of CPU and D1
  // and false of the request line. Listing it is the minimum honesty: the
  // previous census had ten entries and omitted the one that is unbounded.
  "billed_worker_requests",
  "worker_cache_hit_billing_rate",
  // Withheld, not zero. The ~45M/mo row enumerates one request class, so no
  // remainder computed from it is a headroom; and with no accepted burst
  // duration or frequency, no sustainable-duration figure exists either.
  "storm_room_per_day",
  "burst_duration_and_frequency",
  "monthly_request_headroom",
  "complete_write_row_totals",
  "pack_delta_and_cursor_rows",
  "worker_cpu_ms",
  "r2_operations_and_storage",
  "durable_object_alarm_cost",
  "edge_cache_hit_rate",
  "deployed_traffic",
  "provider_price",
  "route_to_receipt_mapping",
  "deployed_performance_budget_verdict",
] as const;

function unavailableResult(
  workload: FableWorkloadArithmetic,
  state: UnavailableMeasurement["state"],
  code: CostVerificationCode,
): CostVerificationResult {
  return {
    status: "blocked",
    code,
    workload,
    s2: { state, artifact_digest: null },
    source_discrepancies: sourceDiscrepancies(workload),
    source_resolutions: sourceResolutions(workload),
    assumptions: FABLE_WORKED_EXAMPLE_ASSUMPTIONS,
    unknowns: COST_MODEL_UNKNOWNS,
    pinned_sources: COST_MODEL_PINNED_SOURCES,
    pinned_sources_fully_verified: pinnedSourcesFullyVerified(),
  };
}

export function verifyCostModel(
  workloadInput: FableWorkedExampleInput = FABLE_WORKED_EXAMPLE,
  receiptBytes?: Uint8Array,
  expectedProvenance?: ExpectedReceiptProvenance,
): CostVerificationResult {
  const workload = calculateFableWorkload(workloadInput);
  if (receiptBytes === undefined) {
    return unavailableResult(workload, "unavailable", "S2_COST_MEASUREMENT_UNAVAILABLE");
  }

  let receipt: S2CostMeasurementReceipt;
  try {
    receipt = parseS2CostMeasurementReceiptBytes(receiptBytes);
    assertExpectedProvenance(receipt, expectedProvenance);
  } catch (error) {
    if (error instanceof S2CostReceiptContractError || error instanceof CostVerifierError) {
      const code =
        error.code === "S2_COST_RECEIPT_TOO_LARGE"
          ? "S2_COST_RECEIPT_TOO_LARGE"
          : "S2_COST_RECEIPT_INVALID";
      return unavailableResult(workload, "invalid", code);
    }
    throw error;
  }

  const count = receipt.write_receipt_count;
  return {
    // A local Workerd receipt is calculation evidence only. It cannot validate §15's deployed
    // p95, edge-cache, CPU, R2, DO, or price claims, so even an accepted receipt remains blocked.
    status: "blocked",
    code: "COST_MODEL_EXTERNAL_MEASUREMENTS_UNAVAILABLE",
    workload,
    s2: {
      state: "accepted-local",
      artifact_digest: receiptDigest(receiptBytes),
      receipt_provenance: {
        run_id: receipt.run_id,
        revision: receipt.revision,
        source_digest: receipt.source_digest,
        dirty_state: receipt.dirty_state,
      },
      scope: receipt.scope,
      bindings: receipt.bindings,
      metric_scope: receipt.metric_scope,
      successful_batch_metric_scope: receipt.successful_batch_metric_scope,
      failed_retry_batch_metrics: receipt.failed_retry_batch_metrics,
      write_claim_wall_scope: receipt.write_claim_wall_scope,
      write_receipt_count: count,
      measured_counters: {
        write_receipt_count: count,
        sum_successful_batch_rows_read: receipt.sum_successful_batch_rows_read,
        sum_successful_batch_rows_written: receipt.sum_successful_batch_rows_written,
        sum_preflight_rows_read: receipt.sum_preflight_rows_read,
        sum_preflight_rows_written: receipt.sum_preflight_rows_written,
        sum_preflight_statements: receipt.sum_preflight_statements,
        sum_retry_count: receipt.sum_retry_count,
      },
      known_settled_batch_rows_read: receipt.sum_successful_batch_rows_read,
      known_settled_batch_rows_written: receipt.sum_successful_batch_rows_written,
      known_preflight_rows_read: receipt.sum_preflight_rows_read,
      known_preflight_rows_written: receipt.sum_preflight_rows_written,
      observed_rows_per_selected_settled_write_receipt: {
        settled_batch_read: ratio(receipt.sum_successful_batch_rows_read, count),
        settled_batch_written: ratio(receipt.sum_successful_batch_rows_written, count),
        preflight_read: ratio(receipt.sum_preflight_rows_read, count),
        preflight_written: ratio(receipt.sum_preflight_rows_written, count),
      },
      local_p95_ms: {
        write_phase: receipt.p95_write_phase_ms,
        preflight_wall: receipt.p95_preflight_wall_ms,
        write_claim_wall: receipt.p95_write_claim_wall_ms,
      },
      known_row_total_exclusions: receipt.known_row_total_exclusions,
    },
    source_discrepancies: sourceDiscrepancies(workload),
    source_resolutions: sourceResolutions(workload),
    assumptions: FABLE_WORKED_EXAMPLE_ASSUMPTIONS,
    unknowns: COST_MODEL_UNKNOWNS,
    pinned_sources: COST_MODEL_PINNED_SOURCES,
    pinned_sources_fully_verified: pinnedSourcesFullyVerified(),
  };
}

export interface CostVerifierDiagnostic extends HarnessEvent {
  readonly cost_model: CostVerificationResult;
}

export function buildCostVerifierDiagnostic(
  result: CostVerificationResult,
  runId = "cost-model",
): CostVerifierDiagnostic {
  if (!SAFE_COMPONENT.test(runId)) {
    throw new CostVerifierError("COST_MODEL_ARGUMENT_INVALID", "run_id must be safe.");
  }
  const now = new Date().toISOString();
  const accepted = result.s2.state === "accepted-local" ? result.s2 : undefined;
  const runIdentity = receiptDigest(
    new TextEncoder().encode(
      JSON.stringify({
        runId,
        workload: result.workload,
        receipt: accepted?.artifact_digest ?? "unavailable",
      }),
    ),
  );
  const event: CostVerifierDiagnostic = {
    schema_version: HARNESS_SCHEMA_VERSION,
    record: "summary",
    run_id: runId,
    run_identity_digest: runIdentity,
    suite: "s7-cost-verifier",
    scenario: "fable-worked-example",
    step: "cost-model",
    seed: 0,
    started_at: now,
    finished_at: now,
    duration_ms: 0,
    attempt: 1,
    retry: 0,
    replay_safe: true,
    // This direct checker does not create a retained OPS.2a artifact; a later wrapper may do so.
    storage_authority: "simulation",
    adapter: "process",
    status: "blocked",
    code: result.code,
    reproduce: "unavailable: no registered CLI scenario",
    git_revision: "unavailable",
    environment: {
      runtime: "bun",
      runtime_version: Bun.version,
      platform: process.platform,
      binding_versions:
        accepted === undefined
          ? {}
          : {
              d1: accepted.bindings.d1,
              durable_object: accepted.bindings.durable_object,
              r2: "unavailable",
            },
    },
    http_method: null,
    route_template: null,
    cursor: null,
    seq: null,
    ...(accepted === undefined ? {} : { artifact_digest: accepted.artifact_digest }),
    detail:
      "Arithmetic and local S2 subtotals are reported without a cost or deployed-performance claim.",
    cost_model: result,
  };
  validateHarnessEvent(event);
  return event;
}

export type ReceiptReader = (receiptPath: string) => Uint8Array;

/**
 * The reader owns its bounded descriptor lifecycle; this small structural
 * boundary lets its error paths be tested without a scheduler-dependent
 * regular-file race. The CLI never selects an alternate filesystem.
 */
export interface ReceiptFileSystem {
  readonly open: (receiptPath: string) => number;
  readonly fstat: (descriptor: number) => { readonly size: number; isFile(): boolean };
  readonly read: (
    descriptor: number,
    buffer: Uint8Array,
    offset: number,
    length: number,
    position: number,
  ) => number;
  readonly close: (descriptor: number) => void;
}

function readReceiptBytes(
  receiptPath: string,
  fileSystem: ReceiptFileSystem,
  maximumBytes = MAX_S2_COST_RECEIPT_BYTES,
): Uint8Array {
  let descriptor: number | undefined;
  let bytes: Uint8Array | undefined;
  let failure: unknown;
  try {
    // A blocking read-only open on a FIFO waits forever before fstat can reject
    // it as non-regular. O_NONBLOCK makes every operator-supplied path reach
    // the descriptor-type check under the same bounded CLI contract.
    descriptor = fileSystem.open(receiptPath);
    const before = fileSystem.fstat(descriptor);
    if (!before.isFile() || !Number.isSafeInteger(before.size) || before.size < 0) {
      throw new CostVerifierError("S2_COST_RECEIPT_UNREADABLE", "receipt cannot be read.");
    }
    if (before.size > maximumBytes) {
      throw new CostVerifierError("S2_COST_RECEIPT_TOO_LARGE", "receipt exceeds the byte limit.");
    }

    bytes = new Uint8Array(before.size);
    let offset = 0;
    while (offset < bytes.byteLength) {
      const read = fileSystem.read(descriptor, bytes, offset, bytes.byteLength - offset, offset);
      if (read === 0) {
        throw new CostVerifierError("S2_COST_RECEIPT_UNREADABLE", "receipt changed while reading.");
      }
      offset += read;
    }

    const after = fileSystem.fstat(descriptor);
    if (!after.isFile() || after.size !== before.size) {
      throw new CostVerifierError("S2_COST_RECEIPT_UNREADABLE", "receipt changed while reading.");
    }
  } catch (error) {
    failure = error;
  } finally {
    if (descriptor !== undefined) {
      try {
        fileSystem.close(descriptor);
      } catch (error) {
        if (failure === undefined) failure = error;
      }
    }
  }

  if (failure !== undefined) {
    if (failure instanceof CostVerifierError) throw failure;
    throw new CostVerifierError("S2_COST_RECEIPT_UNREADABLE", "receipt cannot be read.");
  }
  if (bytes === undefined) {
    throw new CostVerifierError("S2_COST_RECEIPT_UNREADABLE", "receipt cannot be read.");
  }
  return bytes;
}

const NODE_RECEIPT_FILE_SYSTEM: ReceiptFileSystem = {
  open: (receiptPath) => {
    // lstat gives a deterministic failure for an already-present link, while
    // O_NOFOLLOW closes the final-component replacement race before fstat.
    const pathStat = lstatSync(receiptPath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink()) {
      throw new CostVerifierError("S2_COST_RECEIPT_UNREADABLE", "receipt cannot be read.");
    }
    return openSync(receiptPath, constants.O_RDONLY | constants.O_NONBLOCK | constants.O_NOFOLLOW);
  },
  fstat: (descriptor) => fstatSync(descriptor),
  read: (descriptor, buffer, offset, length, position) =>
    readSync(descriptor, buffer, offset, length, position),
  close: (descriptor) => closeSync(descriptor),
};

export function createReceiptReader(fileSystem: ReceiptFileSystem): ReceiptReader {
  return (receiptPath) => readReceiptBytes(receiptPath, fileSystem);
}

const defaultReceiptReader = createReceiptReader(NODE_RECEIPT_FILE_SYSTEM);
const defaultEvidenceReader: ReceiptReader = (receiptPath) =>
  readReceiptBytes(receiptPath, NODE_RECEIPT_FILE_SYSTEM, MAX_S2_COST_EVIDENCE_MANIFEST_BYTES);

interface CliEvidencePaths {
  readonly receipt: string;
  readonly manifest: string;
  readonly publication: string;
  readonly commit: string;
}

function parseCliArguments(argv: readonly string[]): CliEvidencePaths | undefined {
  if (argv.length === 0) return undefined;
  if (
    argv.length === 8 &&
    argv[0] === "--receipt" &&
    argv[2] === "--manifest" &&
    argv[4] === "--publication" &&
    argv[6] === "--commit" &&
    argv[1] !== undefined &&
    argv[3] !== undefined &&
    argv[5] !== undefined &&
    argv[7] !== undefined &&
    argv[1] !== "" &&
    argv[3] !== "" &&
    argv[5] !== "" &&
    argv[7] !== ""
  ) {
    return { receipt: argv[1], manifest: argv[3], publication: argv[5], commit: argv[7] };
  }
  throw new CostVerifierError("COST_MODEL_ARGUMENT_INVALID", "invalid cost-verifier arguments.");
}

function verifyEvidencePaths(paths: CliEvidencePaths): void {
  const receipt = resolve(paths.receipt);
  const root = dirname(receipt);
  if (
    basename(receipt) !== S2_COST_RECEIPT_RELATIVE_PATH ||
    resolve(paths.manifest) !== resolve(root, S2_COST_MANIFEST_RELATIVE_PATH) ||
    resolve(paths.publication) !== resolve(root, S2_COST_PUBLICATION_RELATIVE_PATH) ||
    resolve(paths.commit) !== resolve(root, S2_COST_PUBLICATION_COMMIT_RELATIVE_PATH)
  ) {
    throw new CostVerifierError("S2_COST_RECEIPT_INVALID", "receipt evidence paths are invalid.");
  }
  try {
    const stat = lstatSync(root);
    if (!stat.isDirectory() || stat.isSymbolicLink()) {
      throw new CostVerifierError("S2_COST_RECEIPT_INVALID", "receipt evidence root is invalid.");
    }
  } catch (error) {
    if (error instanceof CostVerifierError) throw error;
    throw new CostVerifierError("S2_COST_RECEIPT_UNREADABLE", "receipt evidence cannot be read.");
  }
}

function safeEvidenceTotal(values: readonly number[]): number {
  let total = 0;
  for (const value of values) {
    if (!Number.isSafeInteger(value) || value < 0 || value > Number.MAX_SAFE_INTEGER - total) {
      throw new CostVerifierError(
        "S2_COST_RECEIPT_INVALID",
        "receipt evidence inventory is invalid.",
      );
    }
    total += value;
  }
  return total;
}

function attestedReceiptBytes(
  paths: CliEvidencePaths,
  readReceipt: ReceiptReader,
  readEvidence: ReceiptReader,
): { readonly receipt: Uint8Array; readonly provenance: ExpectedReceiptProvenance } {
  verifyEvidencePaths(paths);
  const receipt = readReceipt(paths.receipt);
  const manifestBytes = readEvidence(paths.manifest);
  const publicationBytes = readReceipt(paths.publication);
  const commitBytes = readReceipt(paths.commit);
  const manifest = parseS2CostEvidenceManifestBytes(manifestBytes);
  const publication = parseS2CostReceiptPublicationBytes(publicationBytes);
  const commit = parseS2CostReceiptPublicationCommitBytes(commitBytes);
  const digest = receiptDigest(receipt);
  const retainedBytes = safeEvidenceTotal(manifest.files.map((file) => file.bytes));
  const retainedFilesWithReservation = safeEvidenceTotal([
    manifest.files.length,
    manifest.retention.durable_publication_reservation.retained_names.length,
  ]);
  const retainedBytesWithReservation = safeEvidenceTotal([
    retainedBytes,
    manifest.retention.durable_publication_reservation.reserved_bytes_upper_bound,
  ]);
  if (
    manifest.manifest_version !== S2_COST_EVIDENCE_MANIFEST_VERSION ||
    manifest.exit_code !== 78 ||
    manifest.retention.retained_files_before_manifest !== manifest.files.length ||
    manifest.retention.retained_bytes_before_manifest !== retainedBytes ||
    manifest.files.some((file) =>
      manifest.retention.durable_publication_reservation.retained_names.includes(
        file.path as (typeof manifest.retention.durable_publication_reservation.retained_names)[number],
      ),
    ) ||
    retainedFilesWithReservation > manifest.retention.max_files_per_run ||
    retainedBytesWithReservation > manifest.retention.max_bytes_per_run ||
    manifest.s2_cost_receipt === null ||
    manifest.s2_cost_receipt.path !== S2_COST_RECEIPT_RELATIVE_PATH ||
    manifest.s2_cost_receipt.digest !== digest ||
    manifest.s2_cost_receipt.bytes !== receipt.byteLength ||
    publication.manifest.digest !== receiptDigest(manifestBytes) ||
    publication.receipt.digest !== digest ||
    publication.receipt.bytes !== receipt.byteLength ||
    commit.manifest.digest !== receiptDigest(manifestBytes) ||
    commit.receipt.digest !== digest ||
    commit.receipt.bytes !== receipt.byteLength ||
    commit.publication.digest !== receiptDigest(publicationBytes) ||
    publication.provenance.run_id !== manifest.run_id ||
    publication.provenance.revision !== manifest.revision ||
    publication.provenance.dirty_state !== manifest.dirty_state ||
    publication.provenance.source_digest !== manifest.source_digest ||
    publication.local_phase_status.exercise !== manifest.local_phase_status.exercise ||
    publication.local_phase_status.restart_verify !== manifest.local_phase_status.restart_verify ||
    publication.local_phase_status.upgrade_existing !==
      manifest.local_phase_status.upgrade_existing ||
    publication.local_phase_status.upgrade_empty !== manifest.local_phase_status.upgrade_empty ||
    publication.local_phase_status.upgrade_journal_existing !==
      manifest.local_phase_status.upgrade_journal_existing ||
    publication.local_phase_status.upgrade_journal_empty !==
      manifest.local_phase_status.upgrade_journal_empty ||
    Object.values(manifest.local_phase_status).some((status) => status !== "pass")
  ) {
    throw new CostVerifierError(
      "S2_COST_RECEIPT_INVALID",
      "receipt evidence does not attest local phases.",
    );
  }
  return {
    receipt,
    provenance: {
      run_id: manifest.run_id,
      revision: manifest.revision,
      dirty_state: manifest.dirty_state,
      source_digest: manifest.source_digest,
    },
  };
}

function cliFailureResult(error: unknown): CostVerificationResult {
  const workload = calculateFableWorkload(FABLE_WORKED_EXAMPLE);
  if (!(error instanceof CostVerifierError)) {
    return unavailableResult(workload, "invalid", "S2_COST_RECEIPT_INVALID");
  }
  if (error.code === "COST_MODEL_ARGUMENT_INVALID") {
    return unavailableResult(workload, "invalid", "COST_MODEL_ARGUMENT_INVALID");
  }
  if (error.code === "S2_COST_MEASUREMENT_UNAVAILABLE") {
    return unavailableResult(workload, "unavailable", "S2_COST_MEASUREMENT_UNAVAILABLE");
  }
  if (error.code === "S2_COST_RECEIPT_UNREADABLE") {
    return unavailableResult(workload, "unavailable", "S2_COST_RECEIPT_UNREADABLE");
  }
  if (error.code === "S2_COST_RECEIPT_TOO_LARGE") {
    return unavailableResult(workload, "invalid", "S2_COST_RECEIPT_TOO_LARGE");
  }
  return unavailableResult(workload, "invalid", "S2_COST_RECEIPT_INVALID");
}

export function runCostVerifierCli(
  argv: readonly string[] = process.argv.slice(2),
  readReceipt: ReceiptReader = defaultReceiptReader,
  readEvidence: ReceiptReader = defaultEvidenceReader,
): CostVerifierDiagnostic {
  let result: CostVerificationResult;
  try {
    const paths = parseCliArguments(argv);
    if (paths === undefined) {
      result = verifyCostModel();
    } else {
      const attested = attestedReceiptBytes(paths, readReceipt, readEvidence);
      result = verifyCostModel(FABLE_WORKED_EXAMPLE, attested.receipt, attested.provenance);
    }
  } catch (error) {
    result = cliFailureResult(error);
  }
  return buildCostVerifierDiagnostic(result);
}

/**
 * The transport boundary between this process and whoever captures it.
 *
 * `process.stdout.write` on a pipe is buffered and may be flushed after the
 * runtime decides the event loop is empty, so a process that sets an exit code
 * and returns can die with a partial line still queued. A reader then sees
 * exit 78 next to unparseable bytes and reports a verifier defect that is
 * really a lost write.
 *
 * This awaits the stdout completion callback before returning, so the process
 * cannot exit while bytes are still queued. The callback is itself bounded: a
 * reader that never drains stdout must produce a typed write failure rather
 * than park or spin this CLI forever.
 */
export type DiagnosticLineWriter = (line: string, callback: (error?: Error | null) => void) => void;

const stdoutDiagnosticLineWriter: DiagnosticLineWriter = (line, callback) => {
  process.stdout.write(line, callback);
};

export async function writeDiagnosticLine(
  line: string,
  timeoutMs = 2_000,
  write: DiagnosticLineWriter = stdoutDiagnosticLineWriter,
): Promise<number> {
  const bytes = Buffer.byteLength(line, "utf8");
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      new Promise<void>((resolve, reject) => {
        write(line, (error) => {
          if (error === null || error === undefined) resolve();
          else reject(error);
        });
      }),
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () =>
            reject(
              new CostVerifierError(
                "COST_MODEL_DIAGNOSTIC_WRITE_FAILED",
                "diagnostic line did not drain within its fixed deadline.",
              ),
            ),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
  return bytes;
}

export function runStagingS2ReceiptCli(
  argv: readonly string[] = process.argv.slice(2),
  readReceipt: ReceiptReader = defaultReceiptReader,
): StagingS2EvaluationResult | null {
  if (argv.length === 2 && argv[0] === "--s2-receipt" && argv[1] && argv[1].length > 0) {
    try {
      const bytes = readReceipt(argv[1]);
      return evaluateStagingS2CostReceipt(bytes);
    } catch {
      return evaluateStagingS2CostReceipt(undefined);
    }
  }
  return null;
}

if (import.meta.main) {
  const stagingResult = runStagingS2ReceiptCli();
  if (process.argv.length === 3 && process.argv[2] === "--check-sources") {
    const checked = await checkPinnedSources();
    await writeDiagnosticLine(`${JSON.stringify(checked)}\n`);
    process.exitCode = checked.exit_code;
  } else if (stagingResult !== null) {
    await writeDiagnosticLine(`${JSON.stringify(stagingResult)}\n`);
    process.exitCode = stagingResult.exit_code;
  } else {
    const diagnostic = runCostVerifierCli();
    await writeDiagnosticLine(`${JSON.stringify(diagnostic)}\n`);
    process.exitCode = 78;
  }
}
