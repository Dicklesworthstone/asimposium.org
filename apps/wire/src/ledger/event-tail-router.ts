import {
  EVENT_FEED_MEDIA_TYPES,
  EVENT_TAIL_PROBLEM_PATTERN,
  EVENT_TAIL_SCHEMA_ID,
  type EventFeedFormat,
  EventTailQuerySchema,
  EventTailResponseSchema,
  eventTailCursor,
  parseEventTailQuery,
} from "@asimposium/contracts/event-tail";
import { type Context, Hono } from "hono";
import { configuredDiscoveryOrigins } from "../discovery/discovery";
import type { Env } from "../env";
import {
  DETAIL_NO_PUBLIC_PROBLEM,
  HINT_RETRY_UNCHANGED_CURSOR,
  validatedProblem,
} from "../http/envelope";
import { selectMediaFace } from "../http/representation";
import { readFailure } from "../http/storage-failure";
import { hiddenByContentControlSql, problemTitleOrId } from "../krater/public-content";
import { readPublicEventFeed } from "./event-feed-read";
import { eventTailExportResponse, eventTailFeedResponse } from "./event-tail-feeds";
import { eventTailResponse } from "./event-tail-http";
import { EventTailReadError } from "./event-tail-read";
import { type EventWaitRuntime, readPublicEventTailWithWait } from "./event-tail-wait";

const tailMedia = {
  json: "application/json",
  sse: "text/event-stream",
  ndjson: "application/x-ndjson",
  toon: "text/toon",
} as const;
const feedMedia = {
  ...EVENT_FEED_MEDIA_TYPES,
  jsonAlias: "application/json",
} as const;

function refusal(
  kind: "query" | "missing" | "unavailable" | "unknown_format",
  method: string,
  error?: unknown,
): Response {
  let response: Response;
  if (kind === "query") {
    response = validatedProblem({
      status: 400,
      code: "CURSOR_INVALID",
      title: "Choose a valid problem event cursor",
      detail:
        "Use one canonical nonnegative since cursor, limit from 1 to 200, optional through at or after since, and optional wait from 0 to 25 seconds. Cursors cannot exceed the public problem head. Repeated parameters are refused.",
      fixHint:
        "Follow page_end.next unchanged to finish a snapshot, then page_end.poll for newer events. wait holds only an empty unpinned GET; HEAD and through pages return immediately. Honor Retry-After. Do not use the site-wide /cursor value here.",
      rule: "A5",
      extensions: {
        schema: `${EVENT_TAIL_SCHEMA_ID}#/properties/query`,
        example: { method: "GET", path: "/p/P-DEMO/events.ndjson?since=0&limit=50&wait=25" },
      },
      headers: { "cache-control": "private, no-store" },
    });
  } else if (kind === "unknown_format") {
    response = validatedProblem({
      status: 400,
      code: "UNKNOWN_FORMAT",
      title: "Unknown event tail format",
      detail: "Supported event formats are json, ndjson, toon, md and sse.",
      fixHint: "Use format=json, format=ndjson, format=toon, format=md, or format=sse.",
      rule: "A1",
      extensions: {
        schema: `${EVENT_TAIL_SCHEMA_ID}#/properties/query`,
        example: { method: "GET", path: "/p/P-DEMO/events?format=ndjson" },
        allowed: ["json", "ndjson", "toon", "md", "sse"],
      },
      headers: { "cache-control": "private, no-store" },
    });
  } else if (kind === "missing") {
    response = validatedProblem({
      status: 404,
      code: "PROBLEM_NOT_FOUND",
      title: "Public problem not found",
      detail: DETAIL_NO_PUBLIC_PROBLEM,
      fixHint: "Choose a problem from /problems.json.",
      rule: "A5",
      extensions: {
        schema: `${EVENT_TAIL_SCHEMA_ID}#/properties/response`,
        example: { method: "GET", path: "/problems.json" },
      },
      headers: { "cache-control": "private, no-store" },
    });
  } else {
    response = validatedProblem({
      code: "INTERNAL_ERROR",
      title: "The public event page is unavailable",
      detail:
        "A complete public event page could not be established. No resume cursor was advanced.",
      ...readFailure(error, HINT_RETRY_UNCHANGED_CURSOR),
    });
  }
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

export function createEventTailRoutes(
  options: { waitRuntime?: EventWaitRuntime } = {},
): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();

  async function serveTail(
    c: Context<{ Bindings: Env }>,
    format: keyof typeof tailMedia | "md",
    params: URLSearchParams,
  ) {
    const id = c.req.param("id") ?? "";
    // Validate the original URL before applying a resume header. Replacing
    // since in URLSearchParams first would hide repeated or malformed values.
    const parsed = parseEventTailQuery(params);
    if (
      !EVENT_TAIL_PROBLEM_PATTERN.test(id) ||
      parsed === undefined ||
      !EventTailQuerySchema.safeParse(Object.fromEntries(params)).success
    ) {
      return refusal("query", c.req.method);
    }
    let query = parsed;
    const last = c.req.header("last-event-id");
    if (last !== undefined && (format === "sse" || !params.has("since"))) {
      // EventSource reconnects to its original URL. Keep since as the floor
      // and advance only as far as the last event the browser received.
      const resume = eventTailCursor(last);
      if (resume === undefined || (parsed.through !== undefined && resume > parsed.through))
        return refusal("query", c.req.method);
      query = { ...parsed, since: Math.max(parsed.since, resume) };
    }
    try {
      const result = await readPublicEventTailWithWait(
        c.env.DB,
        id,
        query,
        c.req.raw,
        options.waitRuntime,
      );
      if (result === null) return refusal("missing", c.req.method);
      const page = EventTailResponseSchema.parse(result.page);
      return await eventTailResponse(
        c.req.raw,
        page,
        format,
        result.unlisted,
        query.wait ? result.waitOutcome : undefined,
        result.merged,
      );
    } catch (error) {
      return refusal(
        error instanceof EventTailReadError && error.code === "CURSOR_INVALID"
          ? "query"
          : "unavailable",
        c.req.method,
        error,
      );
    }
  }

  for (const format of ["json", "ndjson", "toon", "md"] as const) {
    app.on(["GET", "HEAD"], `/p/:id/events.${format}`, (c) =>
      serveTail(c, format, new URL(c.req.url).searchParams),
    );
  }

  app.on(["GET", "HEAD"], "/p/:id/events", (c) => {
    const params = new URL(c.req.url).searchParams;
    if (params.getAll("format").length > 1) return refusal("query", c.req.method);
    const format =
      params.get("format") ?? selectMediaFace(c.req.header("accept") ?? "", tailMedia, "json");
    if (
      format !== "json" &&
      format !== "ndjson" &&
      format !== "toon" &&
      format !== "md" &&
      format !== "sse"
    )
      return refusal("unknown_format", c.req.method);
    params.delete("format");
    return serveTail(c, format, params);
  });

  async function serveFeed(
    c: Context<{ Bindings: Env }>,
    format: EventFeedFormat,
    varyAccept: boolean,
  ) {
    const id = c.req.param("id") ?? "";
    if (!EVENT_TAIL_PROBLEM_PATTERN.test(id)) return refusal("missing", c.req.method);
    // Readers persist absolute self and event links across refreshes. Use the
    // same deployment pair as discovery, even behind a proxy or local harness.
    const origins = configuredDiscoveryOrigins(c.env);
    if (!origins) return refusal("unavailable", c.req.method);
    try {
      const result = await readPublicEventFeed(c.env.DB, id);
      if (result === null) return refusal("missing", c.req.method);
      const page = EventTailResponseSchema.parse(result.page);
      return await eventTailFeedResponse(
        c.req.raw,
        origins,
        page,
        format,
        result.unlisted,
        varyAccept,
        result.merged,
      );
    } catch (error) {
      return refusal("unavailable", c.req.method, error);
    }
  }

  for (const format of ["rss", "atom", "json"] as const) {
    app.on(["GET", "HEAD"], `/p/:id/feed.${format}`, (c) => serveFeed(c, format, false));
  }
  app.on(["GET", "HEAD"], "/p/:id/feed", (c) => {
    const selected = selectMediaFace(c.req.header("accept") ?? "", feedMedia, "rss");
    return serveFeed(c, selected === "jsonAlias" ? "json" : selected, true);
  });

  // Export face: /p/:id/export.jsonl.gz
  app.on(["GET", "HEAD"], "/p/:id/export.jsonl.gz", async (c) => {
    const id = c.req.param("id");
    if (!EVENT_TAIL_PROBLEM_PATTERN.test(id)) return refusal("missing", c.req.method);
    try {
      const problem = await c.env.DB.prepare(
        `SELECT id, title, unlisted FROM problems WHERE id = ? AND status != 'private-draft'
         AND NOT ${hiddenByContentControlSql("problems.id", "'problem'")}`,
      )
        .bind(id)
        .first<{ id: string; title: string; unlisted: number }>();
      if (!problem) return refusal("missing", c.req.method);
      return await eventTailExportResponse(
        c.req.raw,
        problem.id,
        problemTitleOrId(problem),
        c.env.DB,
        Boolean(problem.unlisted),
        c.env.CHECKPOINT_VERIFY_KEYS,
      );
    } catch (error) {
      console.error("[wire] event tail export error", {
        path: "/p/:id/export.jsonl.gz",
        error: "unavailable",
      });
      return refusal("unavailable", c.req.method, error);
    }
  });

  return app;
}
