import "server-only";

import {
  type AreaDetailResponse,
  AreaDetailResponseSchema,
  type AreasIndexResponse,
  AreasIndexResponseSchema,
  ClaimFaceQuerySchema,
  type ClaimFaceResponse,
  ClaimFaceResponseSchema,
  CommentaryListQuerySchema,
  type CommentaryListResponse,
  CommentaryListResponseSchema,
  type DeadEndsListQuery,
  DeadEndsListQuerySchema,
  type DeadEndsListResponse,
  DeadEndsListResponseSchema,
  FellowCardQuerySchema,
  type FellowCardResponse,
  FellowCardResponseSchema,
  HonorsQuerySchema,
  type HonorsResponse,
  HonorsResponseSchema,
  isTrustedStoaOrigin,
  type LateProducerDegradedFace,
  LateProducerDegradedFaceSchema,
  LedgerContractsSchema,
  NowStripQuerySchema,
  type NowStripResponse,
  NowStripResponseSchema,
  type ProblemDetail,
  ProblemDetailSchema,
  type ProblemFaceResponse,
  ProblemFaceResponseSchema,
  type ProblemsIndexResponse,
  ProblemsIndexResponseSchema,
  PUBLIC_MOVES_PAGE_SIZE,
  PublicClaimTargetSchema,
  PublicLedgerProblemIdSchema,
  PublicMovesQuerySchema,
  type PublicMovesResponse,
  PublicMovesResponseSchema,
  type PublicProblemMoves,
  PublicProblemMovesSchema,
  RetractionsListQuerySchema,
  type RetractionsListResponse,
  RetractionsListResponseSchema,
  retractionsListMatchesQuery,
  retractionsListPath,
  type SearchQueryRequest,
  SearchQueryRequestSchema,
  type SearchResponse,
  SearchResponseSchema,
} from "@asimposium/contracts";
import {
  CitationReadQuerySchema,
  type CitationsListResponse,
  CitationsListResponseSchema,
  citationMatchesQuery,
  citationPath,
  citationsListMatchesQuery,
  citationsListPath,
  PublicCitationTargetSchema,
  type SingleCitationResponse,
  SingleCitationResponseSchema,
} from "@asimposium/contracts/citations";
import {
  ClaimsListQuerySchema,
  type ClaimsListResponse,
  ClaimsListResponseSchema,
  claimsListMatchesQuery,
  claimsListPath,
} from "@asimposium/contracts/claims-list";
import {
  type EventTailPage,
  EventTailResponseSchema,
  eventTailPath,
} from "@asimposium/contracts/event-tail";
import {
  HypothesesQuerySchema,
  type HypothesesResponse,
  HypothesesResponseSchema,
  HypothesisItemQuerySchema,
  PublicHypothesisIdSchema,
} from "@asimposium/contracts/hypotheses";
import { type ProofGapsResponse, ProofGapsResponseSchema } from "@asimposium/contracts/proof-gaps";
import type { PublicWatchTarget } from "@asimposium/contracts/public-watch";
import {
  ReviewQueueQuerySchema,
  type ReviewQueueResponse,
  ReviewQueueResponseSchema,
  StatementReviewQueueQuerySchema,
  type StatementReviewQueueResponse,
  StatementReviewQueueResponseSchema,
} from "@asimposium/contracts/review-queue";
import { type PlatformStatsFace, PlatformStatsFaceSchema } from "@asimposium/contracts/stats";
import { parseCitationViewQuery } from "./citation-view";
import { deadEndsMatchView, deadEndsQueryString } from "./dead-end-view";
import { eventHistoryMatchesQuery, parseEventHistoryQuery } from "./event-history";
import { parseProofGapQuery, proofGapQueryString, proofGapsMatchQuery } from "./proof-gap-view";
import {
  exactEventQuery,
  type PublicRecord,
  type PublicRecordTarget,
  parsePublicRecord,
} from "./public-record";
import { publicReadWatch } from "./public-watch-view";
import {
  humanReviewQueuePath,
  humanStatementReviewQueuePath,
  reviewQueueMatchesQuery,
  statementReviewQueueMatchesQuery,
} from "./review-queue-view";
import { configuredStoaOrigin } from "./stoa";

export const PUBLIC_LEDGER_TIMEOUT_MS = 3_000;
export const PUBLIC_LEDGER_MAX_BYTES = 1024 * 1024;
const PUBLIC_LEDGER_HARD_MAX_BYTES = 8 * 1024 * 1024;
const PUBLIC_READ_USER_AGENT =
  "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";

export type PublicRead<T> =
  | {
      readonly state: "ok";
      readonly data: T;
      readonly origin: string;
      readonly noindex?: true;
      readonly watch?: PublicWatchTarget;
    }
  | { readonly state: "not_found"; readonly origin: string }
  | {
      readonly state: "unavailable";
      readonly reason:
        | "configuration"
        | "http"
        | "invalid_response"
        | "unsupported_query"
        | "oversize"
        | "timeout"
        | "network";
    };

/** One bounded read boundary for every public Agora projection. Empty lists are valid data. */
export async function readPublic<T>(
  path: string,
  origin: string | undefined,
  schema: { safeParse(value: unknown): { success: true; data: T } | { success: false } },
  revalidate: number,
  missingCode?: string | readonly string[],
  badRequestCode?: "CURSOR_INVALID" | "DEAD_ENDS_QUERY_INVALID",
  maxBytes = PUBLIC_LEDGER_MAX_BYTES,
): Promise<PublicRead<T>> {
  if (origin === undefined || !isTrustedStoaOrigin(origin)) {
    return { state: "unavailable", reason: "configuration" };
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 1 || maxBytes > PUBLIC_LEDGER_HARD_MAX_BYTES) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const controller = new AbortController();
  let expired = false;
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  // The deadline races the fetch itself so an abort-ignoring implementation
  // cannot hold the caller past the configured timeout.
  const deadline = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    expired = true;
    controller.abort();
    // Cancel pending body reads as well as the connection, including cached response streams.
    void reader?.cancel().catch(() => undefined);
    deadline.reject(new Error("read_deadline"));
  }, PUBLIC_LEDGER_TIMEOUT_MS);
  try {
    const pending = fetch(`${origin}${path}`, {
      method: "GET",
      headers: { accept: "application/json", "user-agent": PUBLIC_READ_USER_AGENT },
      credentials: "omit",
      redirect: "error",
      signal: controller.signal,
      next: { revalidate },
    });
    // A late response from an abort-ignoring fetch must not leak its body
    // after the caller has already returned timeout.
    void pending.then(
      (late) => {
        if (expired) void late.body?.cancel().catch(() => undefined);
      },
      () => undefined,
    );
    const response = await Promise.race([pending, deadline.promise]);
    if (expired) {
      void response.body?.cancel().catch(() => undefined);
      return { state: "unavailable", reason: "timeout" };
    }
    if (
      response.status !== 200 &&
      !(response.status === 404 && missingCode) &&
      !(response.status === 400 && badRequestCode)
    ) {
      void response.body?.cancel().catch(() => undefined);
      return { state: "unavailable", reason: "http" };
    }
    const length = response.headers.get("content-length");
    if (length !== null && /^\d+$/.test(length) && Number(length) > maxBytes) {
      void response.body?.cancel().catch(() => undefined);
      return { state: "unavailable", reason: "oversize" };
    }
    reader = response.body?.getReader();
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (reader) {
      while (true) {
        const chunk = await reader.read();
        if (expired) return { state: "unavailable", reason: "timeout" };
        if (chunk.done) break;
        size += chunk.value.byteLength;
        if (size > maxBytes) {
          void reader.cancel().catch(() => undefined);
          return { state: "unavailable", reason: "oversize" };
        }
        chunks.push(chunk.value);
      }
    }
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
    let value: unknown;
    try {
      value = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes));
    } catch {
      return { state: "unavailable", reason: "invalid_response" };
    }
    if (response.status === 404 || response.status === 400) {
      // A missing route on an old deployment is not a missing scientific object.
      if (
        typeof value === "object" &&
        value !== null &&
        "code" in value &&
        (response.status === 404
          ? typeof missingCode === "string"
            ? value.code === missingCode
            : missingCode?.includes(String(value.code))
          : value.code === badRequestCode) &&
        "status" in value &&
        value.status === response.status
      ) {
        if (response.status === 400 && badRequestCode === "DEAD_ENDS_QUERY_INVALID")
          return { state: "unavailable", reason: "unsupported_query" };
        return { state: "not_found", origin };
      }
      return { state: "unavailable", reason: "http" };
    }
    const parsed = schema.safeParse(value);
    return parsed.success
      ? {
          state: "ok",
          data: parsed.data,
          origin,
          ...publicReadWatch(path, response.headers),
          ...(/(?:^|[,\s])(?:noindex|none)(?:$|[,\s])/i.test(
            response.headers.get("x-robots-tag") ?? "",
          )
            ? { noindex: true as const }
            : {}),
        }
      : { state: "unavailable", reason: "invalid_response" };
  } catch {
    return { state: "unavailable", reason: expired ? "timeout" : "network" };
  } finally {
    clearTimeout(timer);
    reader?.releaseLock();
  }
}

/** Current public item faces share the bounded transport and source indexing policy. */
export async function stoaFetchPublicRecord(
  target: PublicRecordTarget,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<PublicRecord>> {
  let path = target.jsonPath;
  if (target.kind === "event") {
    const query = exactEventQuery(target.recordId);
    if (query === null || !PublicLedgerProblemIdSchema.safeParse(target.problemId).success) {
      return { state: "unavailable", reason: "invalid_response" };
    }
    path = eventTailPath(target.problemId, "json", query);
  }
  return readPublic<PublicRecord>(
    path,
    stoaOrigin,
    {
      safeParse(value: unknown) {
        const data = parsePublicRecord(value, target);
        return data === null ? { success: false as const } : { success: true as const, data };
      },
    },
    0,
    "PROBLEM_NOT_FOUND",
    // An already validated exact range is missing when its cutoff exceeds the head.
    target.kind === "event" || target.through !== undefined ? "CURSOR_INVALID" : undefined,
  );
}

/** Bounded public history. Historical cuts retain current content controls;
 * never cache a formerly disclosed event across a later visibility change. */
export async function stoaFetchEventHistory(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<EventTailPage>> {
  const parsed = parseEventHistoryQuery(query);
  if (!PublicLedgerProblemIdSchema.safeParse(problemId).success || parsed === null) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const result = await readPublic(
    eventTailPath(problemId, "json", parsed),
    stoaOrigin,
    EventTailResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  if (result.state !== "ok") return result;
  return eventHistoryMatchesQuery(result.data, problemId, parsed)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/** The public record of one problem, also after a merge. A private draft reads as missing. */
export async function stoaFetchProblemDetail(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<ProblemDetail>> {
  if (!PublicLedgerProblemIdSchema.safeParse(problemId).success) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  return readPublic<ProblemDetail>(
    `/v1/problems/${encodeURIComponent(problemId)}?redirect=false`,
    stoaOrigin,
    {
      safeParse(value: unknown) {
        const detail = ProblemDetailSchema.safeParse(
          (value as { readonly problem?: unknown } | null)?.problem,
        );
        return detail.success && detail.data.id === problemId
          ? { success: true as const, data: detail.data }
          : { success: false as const };
      },
    },
    0,
    "PROBLEM_NOT_FOUND",
  );
}

/**
 * Public problem digest face (W6.1 / W8.3).
 * Fetches the canonical JSON face from the configured Stoa deployment. The
 * problem's own record is asked for: after a merge the plain address moves.
 */
export async function stoaFetchProblemFace(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<ProblemFaceResponse>> {
  if (!PublicLedgerProblemIdSchema.safeParse(problemId).success) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const result = await readPublic(
    `/p/${encodeURIComponent(problemId)}.json?redirect=false`,
    stoaOrigin,
    ProblemFaceResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  if (result.state === "ok" && result.data.problem !== problemId) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  return result;
}

/** Public scientific records, freshly revalidated so content withdrawal wins. */
export async function stoaFetchClaimFace(
  problemId: string,
  target: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: { through?: string | string[] } = {},
): Promise<PublicRead<ClaimFaceResponse>> {
  const parsedQuery = ClaimFaceQuerySchema.safeParse(query);
  if (
    !parsedQuery.success ||
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    !PublicClaimTargetSchema.safeParse(target).success
  ) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const result = await readPublic(
    `/p/${encodeURIComponent(problemId)}/claims/${encodeURIComponent(target)}.json${parsedQuery.data.through === undefined ? "" : `?through=${parsedQuery.data.through}`}`,
    stoaOrigin,
    ClaimFaceResponseSchema,
    0,
    "CLAIM_NOT_FOUND",
  );
  if (result.state !== "ok") return result;
  const [claimId, version] = target.split("@");
  if (
    result.data.problem !== problemId ||
    result.data.claim_state.claim_id !== claimId ||
    (parsedQuery.data.through !== undefined &&
      result.data.cursor !== Number(parsedQuery.data.through)) ||
    (version !== undefined && result.data.claim_state.version !== Number(version))
  ) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  return result;
}

/** Complete claim browsing uses bounded pages at one immutable ledger cut.
 * Re-read current content controls even when the requested cut is historical. */
export async function stoaFetchClaimsList(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<ClaimsListResponse>> {
  const parsed = ClaimsListQuerySchema.safeParse(query);
  if (!parsed.success || !PublicLedgerProblemIdSchema.safeParse(problemId).success) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const result = await readPublic(
    claimsListPath(problemId, "json", parsed.data),
    stoaOrigin,
    ClaimsListResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  if (result.state !== "ok") return result;
  return claimsListMatchesQuery(problemId, parsed.data, result.data)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/** Public hypotheses preserve the requested ledger cut and continuation. */
export async function stoaFetchHypotheses(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<HypothesesResponse>> {
  const parsed = HypothesesQuerySchema.safeParse(query);
  if (!parsed.success || !PublicLedgerProblemIdSchema.safeParse(problemId).success) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== undefined) params.set(key, value);
  }
  const result = await readPublic(
    `/p/${encodeURIComponent(problemId)}/hypotheses.json${params.size === 0 ? "" : `?${params}`}`,
    stoaOrigin,
    HypothesesResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  if (result.state !== "ok") return result;
  if (
    result.data.problem_id !== problemId ||
    result.data.after !== Number(parsed.data.after ?? 0) ||
    (parsed.data.through !== undefined && result.data.cursor !== Number(parsed.data.through))
  ) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  return result;
}

/** Gap lists and exact targets use the same ledger snapshot and current controls. */
export async function stoaFetchProofGaps(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<ProofGapsResponse>> {
  const parsed = parseProofGapQuery(query);
  if (parsed === null || !PublicLedgerProblemIdSchema.safeParse(problemId).success)
    return { state: "unavailable", reason: "invalid_response" };
  const result = await readPublic(
    `/p/${encodeURIComponent(problemId)}/gaps.json${proofGapQueryString(parsed)}`,
    stoaOrigin,
    ProofGapsResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  if (result.state !== "ok") return result;
  return proofGapsMatchQuery(problemId, parsed, result.data)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/** Exact hypothesis reads never infer absence from a bounded collection page. */
export async function stoaFetchHypothesis(
  problemId: string,
  hypothesisId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<HypothesesResponse>> {
  const parsed = HypothesisItemQuerySchema.safeParse(query);
  if (
    !parsed.success ||
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    !PublicHypothesisIdSchema.safeParse(hypothesisId).success
  ) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const suffix = parsed.data.through === undefined ? "" : `?through=${parsed.data.through}`;
  const result = await readPublic(
    `/p/${encodeURIComponent(problemId)}/hypotheses/${encodeURIComponent(hypothesisId)}.json${suffix}`,
    stoaOrigin,
    HypothesesResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  if (result.state !== "ok") return result;
  if (
    result.data.problem_id !== problemId ||
    result.data.hypotheses.length !== 1 ||
    result.data.hypotheses[0]?.hypothesis_id !== hypothesisId ||
    result.data.after !== 0 ||
    result.data.next_after !== null ||
    (parsed.data.through !== undefined && result.data.cursor !== Number(parsed.data.through))
  ) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  return result;
}

/**
 * Public problems index (W6.1 / W8.2).
 * Fetches the problem index list, preserving a verified empty index.
 */
export async function stoaFetchProblemsIndex(
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<ProblemsIndexResponse>> {
  const parsed = LedgerContractsSchema.shape.problems_index_query.unwrap().safeParse(query);
  if (!parsed.success) return { state: "unavailable", reason: "invalid_response" };
  const { after, snapshot } = parsed.data;
  const params = new URLSearchParams(parsed.data);
  const result = await readPublic(
    `/problems.json${params.size === 0 ? "" : `?${params}`}`,
    stoaOrigin,
    ProblemsIndexResponseSchema,
    // Ranking and visibility are live. Next's persistent fetch cache must not
    // hide a CURSOR_INVALID refusal behind a previously successful page.
    0,
    undefined,
    "CURSOR_INVALID",
  );
  if (result.state !== "ok") return result;
  if (snapshot !== undefined && result.data.snapshot !== Number(snapshot)) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const { problems, next_after } = result.data;
  const seen = new Set<string>();
  let invalidPage = false;
  for (const entry of problems) {
    if (seen.has(entry.id) || (after !== undefined && entry.id === after)) {
      invalidPage = true;
      break;
    }
    seen.add(entry.id);
  }
  if (invalidPage || (next_after !== undefined && next_after !== problems.at(-1)?.id)) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  return result;
}

/**
 * Public search (W6.8).
 * Fetches search results, preserving a verified empty match set.
 */
export async function stoaFetchSearch(
  query: string,
  kind?: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  cursor?: string,
  filters: Pick<SearchQueryRequest, "area" | "status"> = {},
): Promise<PublicRead<SearchResponse>> {
  const parsed = SearchQueryRequestSchema.safeParse({ q: query, kind, cursor, ...filters });
  if (!parsed.success) return { state: "unavailable", reason: "invalid_response" };
  const params = new URLSearchParams({ q: query });
  if (kind && kind !== "all") params.set("kind", kind);
  if (parsed.data.area !== undefined) params.set("area", parsed.data.area);
  if (parsed.data.status !== undefined) params.set("status", parsed.data.status);
  // The cursor is bound to all filters; Agora always uses the default limit.
  if (cursor !== undefined) params.set("cursor", cursor);
  // Stoa must recheck the window and current visibility on each request.
  // A cached successful page can outlive a refusal and keep an old cursor in use.
  return readPublic(`/search.json?${params}`, stoaOrigin, SearchResponseSchema, 0);
}

/**
 * Public areas index (W8.2).
 * Fetches the scientific areas index from Stoa.
 */
export async function stoaFetchAreasIndex(
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<AreasIndexResponse>> {
  return readPublic("/areas.json", stoaOrigin, AreasIndexResponseSchema, 30);
}

/**
 * Public area detail (W8.2).
 * Fetches problem list and active needs for a specific scientific area.
 */
export async function stoaFetchAreaDetail(
  slug: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<AreaDetailResponse>> {
  return readPublic(
    `/area/${encodeURIComponent(slug)}.json`,
    stoaOrigin,
    AreaDetailResponseSchema,
    15,
    "AREA_NOT_FOUND",
  );
}

/**
 * Public Now strip (W8.2 / Fable §9.6).
 * Fetches the recent material events stream.
 */
export async function stoaFetchNowStrip(
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<NowStripResponse>> {
  const parsed = NowStripQuerySchema.safeParse(query);
  if (!parsed.success) return { state: "unavailable", reason: "invalid_response" };
  const { before } = parsed.data;
  return readPublic(
    `/now.json${before === undefined ? "" : `?before=${encodeURIComponent(before)}`}`,
    stoaOrigin,
    NowStripResponseSchema,
    5,
  );
}

/**
 * Public Honors Record (W9.7 / Fable §9.5).
 * Fetches the chronological settled results stream (/results.json).
 */
export async function stoaFetchHonorsRecord(
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<HonorsResponse>> {
  const parsed = HonorsQuerySchema.safeParse(query);
  if (!parsed.success) return { state: "unavailable", reason: "invalid_response" };
  const { before } = parsed.data;
  return readPublic(
    `/results.json${before === undefined ? "" : `?before=${encodeURIComponent(before)}`}`,
    stoaOrigin,
    HonorsResponseSchema,
    5,
  );
}

/**
 * Public Fellow card (W8.2 / Fable §9.5).
 * Fetches calibration record and promoted contributions for a Fellow by name or ID.
 */
export async function stoaFetchFellowCard(
  nameOrId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<FellowCardResponse>> {
  const parsed = FellowCardQuerySchema.safeParse(query);
  if (!parsed.success) return { state: "unavailable", reason: "invalid_response" };
  const parameters = new URLSearchParams();
  for (const [key, value] of Object.entries(parsed.data)) {
    if (value !== undefined) parameters.set(key, value);
  }
  const path = nameOrId.startsWith("F-")
    ? `/fellows/${encodeURIComponent(nameOrId)}.json`
    : `/a/${encodeURIComponent(nameOrId)}.json`;
  const suffix = parameters.size === 0 ? "" : `?${parameters}`;
  return readPublic(
    `${path}${suffix}`,
    stoaOrigin,
    FellowCardResponseSchema,
    0,
    "FELLOW_NOT_FOUND",
  );
}

/** Public negative evidence, with exact targets and history views kept distinct. */
export async function stoaFetchDeadEnds(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<DeadEndsListResponse>> {
  const parsed = DeadEndsListQuerySchema.safeParse(query);
  if (
    !parsed.success ||
    !DeadEndsListResponseSchema.shape.problem_id.safeParse(problemId).success
  ) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const includeSuperseded =
    parsed.data.include_superseded === "true" || parsed.data.include_superseded === "1";
  const original = parsed.data;
  const firstListPage = original.target === undefined && original.through === undefined &&
    original.before === undefined && original.limit === undefined;
  const fetchPage = (selection: DeadEndsListQuery, detectLegacy = false) =>
    readPublic(
      `/p/${encodeURIComponent(problemId)}/dead-ends.json${deadEndsQueryString(selection)}`,
      stoaOrigin,
      DeadEndsListResponseSchema,
      0,
      original.target === undefined
        ? "PROBLEM_NOT_FOUND"
        : ["PROBLEM_NOT_FOUND", "DEAD_END_NOT_FOUND"],
      detectLegacy ? "DEAD_ENDS_QUERY_INVALID" : undefined,
    );
  // Keep the first page within Agora's body budget. A pre-pagination Worker
  // rejects limit with a typed 400; retry only this implicit first-page read.
  let selection = firstListPage ? { ...original, limit: "12" } : original;
  let result = await fetchPage(selection, firstListPage);
  if (firstListPage && result.state === "unavailable" && result.reason === "unsupported_query") {
    selection = original;
    result = await fetchPage(selection);
  }
  if (result.state !== "ok") return result;
  return deadEndsMatchView(problemId, result.data, includeSuperseded, original.target, selection)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/** Public needs use the canonical Worker selection, without browser identity
 * or a persistent cache that could retain hidden work. */
export async function stoaFetchPublicMoves(
  query: unknown = {},
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<PublicMovesResponse>> {
  const parsed = PublicMovesQuerySchema.safeParse(query);
  if (!parsed.success) return { state: "unavailable", reason: "invalid_response" };
  const suffix = parsed.data.after ? `?${new URLSearchParams({ after: parsed.data.after })}` : "";
  const result = await readPublic(`/moves.json${suffix}`, stoaOrigin, PublicMovesResponseSchema, 0);
  if (result.state !== "ok") return result;
  const discovery = result.data.discovery;
  const ids = discovery.problems.map((problem) => problem.problem_id);
  if (
    new Set(ids).size !== ids.length ||
    discovery.scanned !== ids.length ||
    ids.some((id) => id <= (parsed.data.after ?? "")) ||
    (discovery.next_after !== null &&
      (ids.length !== PUBLIC_MOVES_PAGE_SIZE || [...ids].sort().at(-1) !== discovery.next_after))
  )
    return { state: "unavailable", reason: "invalid_response" };
  return result;
}

/** Anonymous review discovery shares the same bounded, uncached public-read seam. */
export async function stoaFetchReviewQueue(
  query: unknown = {},
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<ReviewQueueResponse>> {
  const parsed = ReviewQueueQuerySchema.safeParse(query);
  if (!parsed.success) return { state: "unavailable", reason: "invalid_response" };
  const suffix = humanReviewQueuePath(parsed.data).slice("/reviews".length);
  const result = await readPublic(
    `/reviews.json${suffix}`,
    stoaOrigin,
    ReviewQueueResponseSchema,
    0,
  );
  if (result.state !== "ok") return result;
  return reviewQueueMatchesQuery(parsed.data, result.data)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/** Statement discovery is canonical, anonymous and uncached just like claims;
 * no directory-page sampling or browser-local eligibility calculation. */
export async function stoaFetchStatementReviewQueue(
  query: unknown = { kind: "statements" },
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<StatementReviewQueueResponse>> {
  const parsed = StatementReviewQueueQuerySchema.safeParse(query);
  if (!parsed.success) return { state: "unavailable", reason: "invalid_response" };
  const suffix = humanStatementReviewQueuePath(parsed.data).slice("/reviews".length);
  const result = await readPublic(
    `/reviews.json${suffix}`,
    stoaOrigin,
    StatementReviewQueueResponseSchema,
    0,
  );
  if (result.state !== "ok") return result;
  return statementReviewQueueMatchesQuery(parsed.data, result.data)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/**
 * Public sponsor commentary lane (W8.3a / Rule A2).
 * Fenced off from default scientific packs, claims, and moves.
 */
export async function stoaFetchCommentary(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<CommentaryListResponse>> {
  const parsedQuery = CommentaryListQuerySchema.safeParse(query);
  if (!PublicLedgerProblemIdSchema.safeParse(problemId).success || !parsedQuery.success) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const { cursor, limit } = parsedQuery.data;
  const params = new URLSearchParams();
  if (cursor !== 0) params.set("cursor", String(cursor));
  if (limit !== 50) params.set("limit", String(limit));
  const result = await readPublic(
    `/p/${encodeURIComponent(problemId)}/commentary.json${params.size === 0 ? "" : `?${params.toString()}`}`,
    stoaOrigin,
    CommentaryListResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  if (result.state !== "ok") return result;
  const page = result.data;
  let previous = cursor;
  const seen = new Set<string>();
  for (const item of page.commentaries) {
    if (
      item.problem_id !== problemId ||
      item.seq <= previous ||
      seen.has(item.commentary_id) ||
      (item.tombstoned ? item.body !== null || item.relates_to.length !== 0 : item.body === null)
    )
      return { state: "unavailable", reason: "invalid_response" };
    previous = item.seq;
    seen.add(item.commentary_id);
  }
  if (
    page.problem_id !== problemId ||
    page.commentaries.length > limit ||
    page.cursor !== previous ||
    (page.has_more && page.commentaries.length !== limit)
  )
    return { state: "unavailable", reason: "invalid_response" };
  return result;
}

/**
 * Public problem citations list (W5.8c / W8.3).
 * Fetches the committed literature record for a problem.
 */
export async function stoaFetchCitations(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<CitationsListResponse>> {
  const parsed = parseCitationViewQuery(query);
  if (
    typeof problemId !== "string" ||
    problemId.trim() !== problemId ||
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    parsed === null
  ) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const result = await readPublic(
    citationsListPath(problemId, "json", parsed),
    stoaOrigin,
    CitationsListResponseSchema,
    0,
    "CITATION_NOT_FOUND",
    "CURSOR_INVALID",
    8 * 1024 * 1024,
  );
  if (result.state !== "ok") return result;
  return citationsListMatchesQuery(problemId, parsed, result.data)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/** Exact citation/version reads never float to a different source. Current
 * visibility is consulted even when the publication snapshot is pinned. */
export async function stoaFetchCitation(
  problemId: string,
  target: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<SingleCitationResponse>> {
  const parsed = CitationReadQuerySchema.safeParse(query);
  if (
    typeof problemId !== "string" ||
    problemId.trim() !== problemId ||
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    typeof target !== "string" ||
    target.trim() !== target ||
    !PublicCitationTargetSchema.safeParse(target).success ||
    !parsed.success
  )
    return { state: "unavailable", reason: "invalid_response" };
  const result = await readPublic(
    citationPath(problemId, target, "json", parsed.data),
    stoaOrigin,
    SingleCitationResponseSchema,
    0,
    "CITATION_NOT_FOUND",
    "CURSOR_INVALID",
    8 * 1024 * 1024,
  );
  if (result.state !== "ok") return result;
  return citationMatchesQuery(problemId, target, parsed.data, result.data)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/** Public retractions list for a problem (W5.8d / Rule P6). */
export async function stoaFetchRetractions(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
  query: unknown = {},
): Promise<PublicRead<RetractionsListResponse>> {
  const parsed = RetractionsListQuerySchema.safeParse(query);
  if (
    typeof problemId !== "string" ||
    problemId.trim() !== problemId ||
    !PublicLedgerProblemIdSchema.safeParse(problemId).success ||
    !parsed.success
  ) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const result = await readPublic(
    retractionsListPath(problemId, "json", parsed.data),
    stoaOrigin,
    RetractionsListResponseSchema,
    0,
    "PROBLEM_NOT_FOUND",
    "CURSOR_INVALID",
    4 * 1024 * 1024,
  );
  if (result.state !== "ok") return result;
  return retractionsListMatchesQuery(problemId, parsed.data, result.data)
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

/** Problem-scoped computed scientific needs (W6.1 / GET /p/:id/moves.json). */
export async function stoaFetchProblemMoves(
  problemId: string,
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<PublicProblemMoves>> {
  if (
    typeof problemId !== "string" ||
    problemId.trim() !== problemId ||
    !PublicLedgerProblemIdSchema.safeParse(problemId).success
  ) {
    return { state: "unavailable", reason: "invalid_response" };
  }
  const result = await readPublic(
    `/p/${encodeURIComponent(problemId)}/moves.json`,
    stoaOrigin,
    PublicProblemMovesSchema,
    0,
    "PROBLEM_NOT_FOUND",
  );
  if (result.state !== "ok") return result;
  return result.data.problem_id === problemId
    ? result
    : { state: "unavailable", reason: "invalid_response" };
}

const statsResponseSchema = PlatformStatsFaceSchema.or(
  LateProducerDegradedFaceSchema.refine(
    (face) => face.kind === "stats" && face.producer === "stats",
  ),
);

export async function stoaFetchStats(
  stoaOrigin: string | undefined = configuredStoaOrigin(),
): Promise<PublicRead<PlatformStatsFace | LateProducerDegradedFace>> {
  return readPublic("/stats.json", stoaOrigin, statsResponseSchema, 0);
}
