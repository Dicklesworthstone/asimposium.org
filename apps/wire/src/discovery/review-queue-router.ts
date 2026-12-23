import {
  isStatementReviewQueueQuery,
  REVIEW_QUEUE_SCHEMA_ID,
  ReviewQueueQuerySchema,
  StatementReviewQueueQuerySchema,
} from "@asimposium/contracts/review-queue";
import {
  renderReviewQueueHtml,
  renderReviewQueueMarkdown,
  renderStatementReviewQueueHtml,
  renderStatementReviewQueueMarkdown,
} from "@asimposium/render";
import { Hono } from "hono";
import type { Env } from "../env";
import { validatedProblem } from "../http/envelope";
import { readFailure } from "../http/storage-failure";
import { reviewQueueResponse } from "./review-queue-http";
import { loadReviewQueue } from "./review-queue-service";
import { loadStatementReviewQueue } from "./statement-review-queue.ts";

function refusal(kind: "query" | "unavailable", method: string, error?: unknown): Response {
  const response =
    kind === "query"
      ? validatedProblem({
          status: 400,
          code: "CURSOR_INVALID",
          title: "Choose a valid review queue page",
          detail:
            "Omit kind for claim reviews or use kind=statements for statements awaiting independent review. Use at most one problem identifier, one canonical area slug and one unchanged after cursor from the selected lane. Problem and area filters select their intersection. No other query parameters are accepted.",
          fixHint:
            "Read /reviews.json or /reviews.json?kind=statements. Preserve kind, problem and area and URL-encode next_after from the preceding page; claim and statement cursors are different.",
          rule: "A5",
          extensions: {
            schema: REVIEW_QUEUE_SCHEMA_ID,
            example: { method: "GET", path: "/reviews.json?problem=P-DEMO" },
          },
          headers: { "cache-control": "private, no-store" },
        })
      : validatedProblem({
          code: "INTERNAL_ERROR",
          title: "Review discovery is unavailable",
          detail:
            "A complete review queue page could not be established. This is not an empty queue.",
          ...readFailure(
            error,
            "Retry the unchanged request; retain your existing continuation cursor.",
          ),
        });
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

export function createReviewQueueRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  // Explicit suffixes keep representation selection deterministic, even with a conflicting Accept header.
  for (const format of ["json", "md", "html"] as const) {
    app.on(["GET", "HEAD"], `/reviews.${format}`, async (c) => {
      const params = new URL(c.req.url).searchParams;
      const input = Object.fromEntries(params);
      const parsed =
        input.kind === undefined
          ? ReviewQueueQuerySchema.safeParse(input)
          : StatementReviewQueueQuerySchema.safeParse(input);
      if (!parsed.success || [...params.keys()].some((key) => params.getAll(key).length > 1))
        return refusal("query", c.req.method);
      try {
        if (isStatementReviewQueueQuery(parsed.data)) {
          const data = await loadStatementReviewQueue(c.env.DB, parsed.data);
          const body =
            format === "json"
              ? JSON.stringify(data)
              : format === "md"
                ? renderStatementReviewQueueMarkdown(data, parsed.data)
                : renderStatementReviewQueueHtml(data, parsed.data);
          return await reviewQueueResponse(c.req.raw, body, format);
        }
        const data = await loadReviewQueue(c.env.DB, parsed.data);
        const body =
          format === "json"
            ? JSON.stringify(data)
            : format === "md"
              ? renderReviewQueueMarkdown(data, parsed.data)
              : renderReviewQueueHtml(data, parsed.data);
        return await reviewQueueResponse(c.req.raw, body, format);
      } catch (error) {
        // Never reflect/log SQL, private identifiers, scientific bodies or driver errors.
        return refusal("unavailable", c.req.method, error);
      }
    });
  }
  app.on(["GET", "HEAD"], "/reviews", (c) => {
    // Markdown is the canonical agent entry. Preserve the query; its schema is checked at the destination.
    const query = new URL(c.req.url).search;
    return c.redirect(`/reviews.md${query}`, 308);
  });
  return app;
}
