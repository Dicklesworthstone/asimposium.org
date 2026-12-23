import {
  SEED_AREA_SLUGS,
  SearchQueryRequestSchema,
  type SearchResponse,
} from "@asimposium/contracts";
import { type Context, Hono } from "hono";
import type { Env } from "../env";
import { validatedProblem as problemDocument } from "../http/envelope";
import { ifNoneMatchMatches, selectMediaFace } from "../http/representation";
import { readFailure } from "../http/storage-failure";
import { SearchContinuationError, searchDigest } from "./continuation";
import { renderSearchMarkdown } from "./markdown";
import { executeSearch, LEXICAL_SEARCH_UNAVAILABLE } from "./service";

// Search excerpts share the claim faces' withdrawal boundary. A cached body
// must revalidate before reuse rather than serve withdrawn scientific text.
const PUBLIC_SEARCH_CACHE_CONTROL = "public, max-age=0, must-revalidate";
const searchMedia = { markdown: "text/markdown", json: "application/json" } as const;

// A cursor refusal never echoes the cursor or query and never confirms that
// any result exists: it names only how to continue or restart.
function searchCursorRefusal(method: string, reason: "invalid" | "changed"): Response {
  const response =
    reason === "invalid"
      ? problemDocument({
          status: 400,
          code: "SEARCH_CURSOR_INVALID",
          title: "Search cursor is invalid",
          detail: "The cursor is not one issued for this exact q, kind, area, status and limit.",
          fixHint:
            "Follow the next page link from the previous response exactly, or remove cursor to start again.",
          rule: "A5",
          headers: { "cache-control": "no-store" },
          extensions: {
            schema: "https://a.asimposium.org/schemas/ledger.v1.json",
            example: { path: "/search.json?q=prime&kind=claim&limit=20" },
          },
        })
      : problemDocument({
          status: 409,
          code: "SEARCH_RESULTS_CHANGED",
          title: "Search results changed",
          detail:
            "The public results for this query changed since the cursor was issued, so continuing could skip or repeat matches.",
          fixHint: "Remove cursor and start the search again from the first page.",
          rule: "A5",
          headers: { "cache-control": "no-store" },
          extensions: {
            schema: "https://a.asimposium.org/schemas/ledger.v1.json",
            example: { path: "/search.json?q=prime&kind=claim&limit=20" },
          },
        });
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

async function searchStrongEtag(face: "json" | "markdown", body: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${face}\n${body}`),
  );
  const hex = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  return `"${hex}"`;
}

/** What one search request did, for its OPS.2a record. Public values only:
 * the query is kept as a digest, never as text, and a cursor only as present. */
interface SearchObservation {
  kind?: string;
  area?: string;
  problemStatus?: string;
  limit?: number;
  code?: string;
  sourceCursor?: number;
  resultIds?: string[];
  nextPage?: boolean;
}

async function logSearch(
  request: Request,
  response: Response,
  observed: SearchObservation,
  started: number,
): Promise<void> {
  const url = new URL(request.url);
  const q = url.searchParams.get("q");
  console.info(
    JSON.stringify({
      facility: "OPS.2a",
      stage: "public-search",
      route: url.pathname,
      method: request.method,
      query_digest: q === null ? null : await searchDigest(["search-log-v1", q]),
      kind: observed.kind ?? null,
      area: observed.area ?? null,
      problem_status: observed.problemStatus ?? null,
      limit: observed.limit ?? null,
      continuation: url.searchParams.has("cursor"),
      status: response.status,
      code: observed.code ?? null,
      source_cursor: observed.sourceCursor ?? null,
      result_ids: observed.resultIds ?? [],
      next_page: observed.nextPage ?? false,
      etag: response.headers.get("etag"),
      duration_ms: Date.now() - started,
    }),
  );
}

export function createSearchRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  async function handleSearch(
    c: Context<{ Bindings: Env }>,
    observed: SearchObservation,
    forcedFace?: "json" | "markdown",
  ): Promise<Response> {
    const url = new URL(c.req.url);
    const rawQ = url.searchParams.get("q");
    const rawKind = url.searchParams.get("kind");
    const rawLimit = url.searchParams.get("limit");
    const rawCursor = url.searchParams.get("cursor");
    const scalar = (name: string, value: string | null) =>
      url.searchParams.getAll(name).length > 1
        ? url.searchParams.getAll(name)
        : (value ?? undefined);

    const parseResult = SearchQueryRequestSchema.safeParse({
      q: scalar("q", rawQ) ?? "",
      kind: scalar("kind", rawKind),
      area: scalar("area", url.searchParams.get("area")),
      status: scalar("status", url.searchParams.get("status")),
      limit: scalar("limit", rawLimit),
      cursor: scalar("cursor", rawCursor),
    });

    if (!parseResult.success) {
      const issue = parseResult.error.issues[0];
      if (parseResult.error.issues.some((candidate) => candidate.path[0] === "cursor")) {
        observed.code = "SEARCH_CURSOR_INVALID";
        return searchCursorRefusal(c.req.method, "invalid");
      }
      observed.code = "SCHEMA_INVALID";
      const detail = issue ? `${issue.path.join(".")}: ${issue.message}` : "Invalid search query";
      const response = problemDocument({
        status: 400,
        code: "SCHEMA_INVALID",
        title: "Search query is invalid",
        detail,
        fixHint:
          "Provide a non-empty query. Include the problem for a local reference, e.g. P-EXAMPLE#C-1, P-EXAMPLE#H-1, P-EXAMPLE#L-1, P-EXAMPLE#S@2 or P-EXAMPLE#41 (encode # as %23 in a URL).",
        rule: "A5",
        headers: { "cache-control": "no-store" },
        extensions: {
          schema: "https://a.asimposium.org/schemas/ledger.v1.json",
          example: { path: "/search?q=P-EXAMPLE%23C-1" },
        },
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    }

    const format = url.searchParams.get("format");
    const requestedFace = format ? (format === "json" ? "json" : "markdown") : undefined;
    const targetFace =
      forcedFace ??
      requestedFace ??
      selectMediaFace(c.req.header("accept") ?? "", searchMedia, "markdown");

    const query = parseResult.data;
    observed.kind = query.kind;
    observed.limit = query.limit;
    if (query.status !== undefined) observed.problemStatus = query.status;
    // A named other-* area is text that the reader typed, so only its form is kept.
    if (query.area !== undefined)
      observed.area = SEED_AREA_SLUGS.some((slug) => slug === query.area) ? query.area : "other-*";
    let searchResponse: SearchResponse;
    try {
      searchResponse = await executeSearch(
        c.env.DB,
        query,
        targetFace === "json" ? "/search.json" : "/search.md",
      );
    } catch (error) {
      if (error instanceof SearchContinuationError) {
        observed.code =
          error.reason === "invalid" ? "SEARCH_CURSOR_INVALID" : "SEARCH_RESULTS_CHANGED";
        return searchCursorRefusal(c.req.method, error.reason);
      }
      observed.code = "INTERNAL_ERROR";
      // Required-source failures are neither no-match results nor cache validators.
      // Keep SQL details and the user's query out of this fixed recovery face.
      const response = problemDocument({
        code: "INTERNAL_ERROR",
        title: "Search is unavailable",
        detail:
          "The public search sources could not be read reliably. Public ledger links may still be available.",
        ...readFailure(error, "Retry this search later."),
      });
      return c.req.method === "HEAD"
        ? new Response(null, { status: response.status, headers: response.headers })
        : response;
    }
    observed.sourceCursor = searchResponse.source_cursor;
    observed.resultIds = searchResponse.items.map((item) =>
      item.problem_id ? `${item.kind}:${item.problem_id}#${item.id}` : `${item.kind}:${item.id}`,
    );
    observed.nextPage = searchResponse.cursor !== undefined && searchResponse.cursor !== null;
    const degraded = searchResponse.omitted.some(
      (item) => item.reason === LEXICAL_SEARCH_UNAVAILABLE,
    );
    const cacheControl = degraded ? "no-store" : PUBLIC_SEARCH_CACHE_CONTROL;

    const ifNoneMatch = c.req.header("if-none-match");

    if (targetFace === "json") {
      const jsonBody = JSON.stringify(searchResponse);
      const etag = await searchStrongEtag("json", jsonBody);
      if (!degraded && ifNoneMatchMatches(ifNoneMatch, etag)) {
        return new Response(null, {
          status: 304,
          headers: {
            etag,
            "cache-control": cacheControl,
            vary: "Accept, Accept-Encoding",
          },
        });
      }
      return new Response(c.req.method === "HEAD" ? null : jsonBody, {
        status: 200,
        headers: {
          "content-type": "application/json; charset=utf-8",
          etag,
          "cache-control": cacheControl,
          vary: "Accept, Accept-Encoding",
        },
      });
    }

    // Markdown face (canonical Diptych)
    const markdownBody = renderSearchMarkdown(searchResponse);
    const etag = await searchStrongEtag("markdown", markdownBody);
    if (!degraded && ifNoneMatchMatches(ifNoneMatch, etag)) {
      return new Response(null, {
        status: 304,
        headers: {
          etag,
          "cache-control": cacheControl,
          vary: "Accept, Accept-Encoding",
        },
      });
    }
    return new Response(c.req.method === "HEAD" ? null : markdownBody, {
      status: 200,
      headers: {
        "content-type": "text/markdown; charset=utf-8",
        etag,
        "cache-control": cacheControl,
        vary: "Accept, Accept-Encoding",
      },
    });
  }

  // One OPS.2a record per search request, refusals and outages included.
  async function loggedSearch(
    c: Context<{ Bindings: Env }>,
    forcedFace?: "json" | "markdown",
  ): Promise<Response> {
    const started = Date.now();
    const observed: SearchObservation = {};
    const response = await handleSearch(c, observed, forcedFace);
    await logSearch(c.req.raw, response, observed, started);
    return response;
  }

  app.on(["GET", "HEAD"], "/search", async (c) => loggedSearch(c));
  app.on(["GET", "HEAD"], "/search.json", async (c) => loggedSearch(c, "json"));
  app.on(["GET", "HEAD"], "/search.md", async (c) => loggedSearch(c, "markdown"));

  return app;
}
