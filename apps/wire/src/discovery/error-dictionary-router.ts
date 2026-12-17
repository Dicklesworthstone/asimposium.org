import {
  ErrorDocumentationQuerySchema,
  ErrorDocumentationTargetSchema,
  errorDictionary,
  errorDocumentation,
} from "@asimposium/contracts";
import { sha256Hex } from "@asimposium/protocol";
import {
  renderErrorDictionaryHtml,
  renderErrorDictionaryMarkdown,
  renderErrorDocumentationHtml,
  renderErrorDocumentationMarkdown,
  renderErrorReferenceDocument,
} from "@asimposium/render";
import { type Context, Hono } from "hono";
import type { Env } from "../env";
import { validatedProblem as problem } from "../http/envelope";
import { ifNoneMatchMatches, selectMediaFace } from "../http/representation";

const media = {
  json: "application/json",
  md: "text/markdown",
  html: "text/html",
} as const;
type Format = keyof typeof media;

function bodylessHead(c: Context, response: Response): Response {
  return c.req.method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

export function createErrorDictionaryRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  function serve(c: Context, rawCode?: string) {
    const suffix = /\.(json|md|html)$/.exec(rawCode ?? c.req.path);
    const fixed = suffix?.[1] as Format | undefined;
    const code = rawCode === undefined ? undefined : rawCode.slice(0, suffix?.index);
    const data =
      code === undefined || !ErrorDocumentationTargetSchema.safeParse(rawCode).success
        ? undefined
        : errorDocumentation(code);
    if (code !== undefined && data === undefined) {
      return bodylessHead(
        c,
        problem({
          status: 404,
          code: "ROUTE_NOT_FOUND",
          title: "Error documentation not found",
          detail: "No documentation is published for this error code.",
          fixHint: "Read the declared error dictionary at GET /errors.json.",
        }),
      );
    }
    const params = new URL(c.req.url).searchParams;
    const query = ErrorDocumentationQuerySchema.safeParse(Object.fromEntries(params));
    if (
      !query.success ||
      params.getAll("format").length > 1 ||
      (fixed !== undefined && query.data.format !== undefined && query.data.format !== fixed)
    ) {
      return bodylessHead(
        c,
        problem({
          status: 400,
          code: "UNKNOWN_FORMAT",
          title: "Unsupported error-documentation query",
          detail: "Use a supported suffix or one matching format parameter.",
          fixHint: "Use .json, .md or .html, or remove the query and follow an edition link.",
          rule: "A1",
          extensions: {
            allowed: ["json", "md", "html"],
            schema: "https://a.asimposium.org/schemas/error-dictionary.v1.json#/properties/query",
            example: { method: "GET", path: "/errors/MISSING_FALSIFIER.json" },
          },
        }),
      );
    }
    const format =
      fixed ?? query.data.format ?? selectMediaFace(c.req.header("accept") ?? "", media, "md");
    const dictionary = data === undefined ? errorDictionary() : undefined;
    const body =
      format === "json"
        ? JSON.stringify(data ?? dictionary) + "\n"
        : format === "md"
          ? data
            ? renderErrorDocumentationMarkdown(data)
            : renderErrorDictionaryMarkdown(dictionary!)
          : renderErrorReferenceDocument(
              data?.code ?? "Error dictionary",
              data ? renderErrorDocumentationHtml(data) : renderErrorDictionaryHtml(dictionary!),
            );
    const etag = '"' + sha256Hex(media[format] + "\n" + body) + '"';
    const headers = {
      "content-type": media[format] + "; charset=utf-8",
      "cache-control": "public, max-age=60, stale-while-revalidate=300",
      "x-content-type-options": "nosniff",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; frame-ancestors 'none'",
      etag,
      vary: "Accept, Accept-Encoding",
    };
    if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
      return new Response(null, { status: 304, headers });
    return new Response(c.req.method === "HEAD" ? null : body, { status: 200, headers });
  }
  for (const path of ["/errors", "/errors.json", "/errors.md", "/errors.html"])
    app.on(["GET", "HEAD"], path, (c) => serve(c));
  // Hono passes the complete final segment, including an optional face suffix.
  app.on(["GET", "HEAD"], "/errors/:code", (c) => serve(c, c.req.param("code")));
  return app;
}
