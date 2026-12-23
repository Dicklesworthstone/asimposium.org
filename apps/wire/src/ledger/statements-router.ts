import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import {
  STATEMENTS_SCHEMA_ID,
  StatementComparisonQuerySchema,
  type StatementComparisonResponse,
  StatementHistoryQuerySchema,
  type StatementHistoryResponse,
  type StatementResponse,
  StatementVersionQuerySchema,
  StatementVersionSelectorSchema,
  statementComparisonPath,
  statementHistoryPath,
  statementVersionPath,
} from "@asimposium/contracts/statements";
import { renderProjection } from "@asimposium/render";
import { Hono } from "hono";
import type { Env } from "../env.ts";
import { HINT_RETRY_UNCHANGED_CURSOR, validatedProblem } from "../http/envelope.ts";
import { selectMediaFace } from "../http/representation.ts";
import { readFailure } from "../http/storage-failure.ts";
import { citationForStatement } from "../krater/citation.ts";
import {
  STATEMENT_FACE_MEDIA,
  type StatementFaceFormat,
  statementComparisonProjection,
  statementFaceResponse,
  statementsProjection,
} from "./statements-face.ts";
import {
  loadStatementComparison,
  loadStatementHistory,
  loadStatementVersion,
  StatementReadError,
} from "./statements-read.ts";

function refusal(kind: StatementReadError["code"], method: string, error?: unknown): Response {
  const response = validatedProblem(
    kind === "query"
      ? {
          status: 400,
          code: "CURSOR_INVALID",
          title: "Choose an exact published statement or history cursor",
          detail:
            "Versions must be canonical positive safe integers. Comparisons require from < to. through and after must be canonical nonnegative safe integers at or before the current public cursor. Unknown and repeated parameters are refused.",
          fixHint:
            "Follow the history continuation unchanged, or choose one exact statement version.",
          rule: "A5",
          extensions: {
            schema: STATEMENTS_SCHEMA_ID,
            example: { method: "GET", path: "/p/P-DEMO/statements/2.json?through=10" },
          },
          headers: { "cache-control": "private, no-store" },
        }
      : kind === "not-found"
        ? {
            status: 404,
            code: "PROBLEM_NOT_FOUND",
            title: "Published statement unavailable",
            detail:
              "No readable published statement or public problem matches this request. Private drafts and withdrawn publications are unavailable.",
            fixHint:
              "Choose a readable problem and a version listed in its public statement history.",
            rule: "A5",
            extensions: {
              schema: STATEMENTS_SCHEMA_ID,
              example: { method: "GET", path: "/p/P-DEMO/statements.json" },
            },
            headers: { "cache-control": "private, no-store" },
          }
        : {
            code: "INTERNAL_ERROR",
            title: "Statement history is unavailable",
            detail:
              "The bounded immutable publication history could not be established. This is not an empty statement history.",
            ...readFailure(error, HINT_RETRY_UNCHANGED_CURSOR),
          },
  );
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}
function repeated(params: URLSearchParams): boolean {
  return [...params.keys()].some((key) => params.getAll(key).length !== 1);
}

/** The previously advertised alias must never return today's digest. Keep the
 * exact version and optional cut while redirecting to its truthful resource. */
export function legacyStatementRedirect(
  request: Request,
  problem: string,
  format: "json" | "md",
): Response | undefined {
  const params = new URL(request.url).searchParams;
  if (!params.has("statement")) return undefined;
  const version = StatementVersionSelectorSchema.safeParse(params.get("statement"));
  const ambiguous = repeated(params);
  params.delete("statement");
  const query = StatementVersionQuerySchema.safeParse(Object.fromEntries(params));
  if (
    !PublicLedgerProblemIdSchema.safeParse(problem).success ||
    !version.success ||
    !query.success ||
    ambiguous
  )
    return refusal("query", request.method);
  return new Response(null, {
    status: 308,
    headers: {
      location: statementVersionPath(problem, version.data, format, query.data),
      "cache-control": "private, no-store",
    },
  });
}

type ReadingFormat = "json" | "md" | "html";
const comparisonMedia = {
  md: STATEMENT_FACE_MEDIA.md,
  json: STATEMENT_FACE_MEDIA.json,
  html: STATEMENT_FACE_MEDIA.html,
};

function readingResponse(
  request: Request,
  format: ReadingFormat,
  result: {
    face: StatementHistoryResponse | StatementResponse | StatementComparisonResponse;
    unlisted: boolean;
  },
) {
  const { face, unlisted } = result;
  const body =
    format === "json"
      ? JSON.stringify(face)
      : renderProjection(
          "before" in face ? statementComparisonProjection(face) : statementsProjection(face),
          format === "md" ? "md" : "html-fragment",
        ).body;
  return statementFaceResponse(request, body, format, face, unlisted);
}

export function createStatementRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  for (const format of ["json", "md", "html"] as const) {
    app.on(["GET", "HEAD"], `/p/:id/statements.${format}`, async (c) => {
      const problem = c.req.param("id");
      const params = new URL(c.req.url).searchParams;
      const query = StatementHistoryQuerySchema.safeParse(Object.fromEntries(params));
      if (
        !PublicLedgerProblemIdSchema.safeParse(problem).success ||
        !query.success ||
        repeated(params)
      )
        return refusal("query", c.req.method);
      try {
        const result = await loadStatementHistory(c.env.DB, problem, query.data);
        return await readingResponse(c.req.raw, format, result);
      } catch (error) {
        return refusal(
          error instanceof StatementReadError ? error.code : "unavailable",
          c.req.method,
          error,
        );
      }
    });
  }
  for (const [path, format] of [
    ["/p/:id/statements/compare", undefined],
    ["/p/:id/statements/compare.json", "json"],
    ["/p/:id/statements/compare.md", "md"],
    ["/p/:id/statements/compare.html", "html"],
  ] as const) {
    app.on(["GET", "HEAD"], path, async (c) => {
      const problem = c.req.param("id");
      const params = new URL(c.req.url).searchParams;
      const query = StatementComparisonQuerySchema.safeParse(Object.fromEntries(params));
      if (
        !PublicLedgerProblemIdSchema.safeParse(problem).success ||
        !query.success ||
        repeated(params)
      )
        return refusal("query", c.req.method);
      if (!format) {
        const selected = selectMediaFace(c.req.header("accept") ?? "", comparisonMedia, "md");
        return new Response(null, {
          status: 308,
          headers: {
            location: statementComparisonPath(problem, selected, query.data),
            vary: "Accept",
            "cache-control": "private, no-store",
          },
        });
      }
      try {
        const result = await loadStatementComparison(c.env.DB, problem, query.data);
        return await readingResponse(c.req.raw, format, result);
      } catch (error) {
        return refusal(
          error instanceof StatementReadError ? error.code : "unavailable",
          c.req.method,
          error,
        );
      }
    });
  }
  app.on(["GET", "HEAD"], "/p/:id/statements/:reference", async (c) => {
    const problem = c.req.param("id");
    const reference = c.req.param("reference");
    const match = /^([^.]+)\.(csl\.json|json|md|html|bib)$(?![\s\S])/.exec(reference);
    const version = StatementVersionSelectorSchema.safeParse(match?.[1] ?? reference);
    const params = new URL(c.req.url).searchParams;
    const query = StatementVersionQuerySchema.safeParse(Object.fromEntries(params));
    if (
      !PublicLedgerProblemIdSchema.safeParse(problem).success ||
      !version.success ||
      !query.success ||
      repeated(params)
    )
      return refusal("query", c.req.method);
    if (!match) {
      const selected = selectMediaFace(c.req.header("accept") ?? "", STATEMENT_FACE_MEDIA, "md");
      return new Response(null, {
        status: 308,
        headers: {
          location: statementVersionPath(problem, version.data, selected, query.data),
          vary: "Accept",
          "cache-control": "private, no-store",
        },
      });
    }
    const format = match[2] as StatementFaceFormat;
    try {
      const result = await loadStatementVersion(c.env.DB, problem, version.data, query.data);
      if (format === "bib" || format === "csl.json") {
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
      }
      return await readingResponse(c.req.raw, format, result);
    } catch (error) {
      return refusal(
        error instanceof StatementReadError ? error.code : "unavailable",
        c.req.method,
        error,
      );
    }
  });
  app.on(["GET", "HEAD"], "/p/:id/statements", (c) => {
    const params = new URL(c.req.url).searchParams;
    const query = StatementHistoryQuerySchema.safeParse(Object.fromEntries(params));
    if (
      !PublicLedgerProblemIdSchema.safeParse(c.req.param("id")).success ||
      !query.success ||
      repeated(params)
    )
      return refusal("query", c.req.method);
    return c.redirect(statementHistoryPath(c.req.param("id"), "md", query.data), 308);
  });
  return app;
}
