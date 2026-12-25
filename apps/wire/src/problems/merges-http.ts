import { PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import {
  PROBLEM_MERGES_SCHEMA_ID,
  ProblemMergesQuerySchema,
  problemMergesPath,
} from "@asimposium/contracts/problem-merges";
import {
  type MergeNotice,
  renderClosedNoticeHtml,
  renderClosedNoticeMarkdown,
  renderMergeNoticeHtml,
  renderMergeNoticeMarkdown,
  renderProblemMergesHtml,
  renderProblemMergesMarkdown,
} from "@asimposium/render";
import { Hono } from "hono";
import { sha256Hex } from "../auth/canonical.ts";
import type { Env } from "../env.ts";
import { STRICT_HTML_CSP, validatedProblem } from "../http/envelope.ts";
import { ifNoneMatchMatches } from "../http/representation.ts";
import { readFailure } from "../http/storage-failure.ts";
import { readProblemMerges } from "./merges-read.ts";

const MEDIA = {
  json: "application/json; charset=utf-8",
  md: "text/markdown; charset=utf-8",
  html: "text/html; charset=utf-8",
} as const;

async function etagFor(label: string, bytes: Uint8Array): Promise<string> {
  return `"${label}-${await sha256Hex(bytes)}"`;
}

function refusal(
  method: string,
  kind: "query" | "not-found" | "unavailable",
  error?: unknown,
): Response {
  const response = validatedProblem({
    ...(kind === "query"
      ? {
          status: 400,
          code: "CURSOR_INVALID" as const,
          title: "Invalid merge-record continuation",
          detail: "Use only one after parameter containing the complete next_after problem id.",
          fixHint: "Start at the merge record without a query and follow its next link unchanged.",
        }
      : kind === "not-found"
        ? {
            status: 404,
            code: "PROBLEM_NOT_FOUND" as const,
            title: "No such problem",
            detail: "No readable public problem matches this request.",
            fixHint: "Choose a readable problem from /problems.json.",
          }
        : {
            code: "INTERNAL_ERROR" as const,
            title: "The merge record is unavailable",
            detail: "The merges of this problem could not be read.",
            ...readFailure(error, "Retry this unchanged request."),
          }),
    ...(kind === "unavailable"
      ? {}
      : {
          rule: "A5" as const,
          extensions: {
            schema: PROBLEM_MERGES_SCHEMA_ID,
            example: { method: "GET", path: "/p/P-EXAMPLE/merges.json" },
          },
          headers: { "cache-control": "private, no-store" },
        }),
  });
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

/** The merge record has an address of its own: a list inside the digest would
 * change the digest at a cursor that did not move. */
export function createProblemMergesRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  for (const format of ["json", "md", "html"] as const) {
    app.on(["GET", "HEAD"], `/p/:id/merges.${format}`, async (c) => {
      const problem = c.req.param("id");
      const params = new URL(c.req.url).searchParams;
      const query = ProblemMergesQuerySchema.safeParse(Object.fromEntries(params));
      if (
        !PublicLedgerProblemIdSchema.safeParse(problem).success ||
        !query.success ||
        [...params.keys()].some((key) => params.getAll(key).length !== 1)
      )
        return refusal(c.req.method, "query");
      try {
        const result = await readProblemMerges(c.env.DB, problem, query.data.after);
        if (result === null) return refusal(c.req.method, "not-found");
        const { face, unlisted } = result;
        const bytes = new TextEncoder().encode(
          format === "json"
            ? `${JSON.stringify(face)}\n`
            : format === "md"
              ? renderProblemMergesMarkdown(face)
              : renderProblemMergesHtml(face),
        );
        const etag = await etagFor(`problem-merges-${format}`, bytes);
        const canonical = problemMergesPath(problem, format, query.data.after);
        const headers = new Headers({
          "content-type": MEDIA[format],
          "cache-control": unlisted ? "private, no-store" : "public, max-age=0, must-revalidate",
          "content-location": canonical,
          "x-content-type-options": "nosniff",
          link: `</schemas/problem-merges.v1.json>; rel="describedby"; type="application/schema+json", <${canonical}>; rel="canonical"${
            face.next_after === null
              ? ""
              : `, <${problemMergesPath(problem, format, face.next_after)}>; rel="next"`
          }`,
          etag,
        });
        if (unlisted) headers.set("x-robots-tag", "noindex, nofollow");
        if (format === "html") headers.set("content-security-policy", STRICT_HTML_CSP);
        if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
          return new Response(null, { status: 304, headers });
        headers.set("content-length", String(bytes.byteLength));
        return new Response(c.req.method === "HEAD" ? null : bytes, { status: 200, headers });
      } catch (error) {
        return refusal(c.req.method, "unavailable", error);
      }
    });
  }
  app.on(["GET", "HEAD"], "/p/:id/merges", (c) => {
    const url = new URL(c.req.url);
    return c.redirect(`${url.pathname}.md${url.search}`, 308);
  });
  return app;
}

const relatedLink = (path: string, title: string) =>
  `<${path}>; rel="related"; type="application/json"; title="${title}"`;

/** A header that every format can carry. It names no other problem, so it
 * stays true when the surviving problem is hidden later. */
export function mergeRecordLink(problemId: string): string {
  return relatedLink(problemMergesPath(problemId, "json"), "This problem was merged");
}

/** What stands in front of a text below a problem that ended, and the same as headers, for the
 * formats that cannot carry a sentence. */
export interface PageNotice {
  readonly md: string;
  readonly html: string;
  readonly links: readonly string[];
}

export const mergedPageNotice = (notice: MergeNotice): PageNotice => ({
  md: renderMergeNoticeMarkdown(notice),
  html: renderMergeNoticeHtml(notice),
  links: mergeLinks(notice),
});

/** For a resolved or retired problem that was not merged into another one. */
export const closedPageNotice = (problemId: string): PageNotice => ({
  md: renderClosedNoticeMarkdown(),
  html: renderClosedNoticeHtml(),
  links: [relatedLink(`/p/${encodeURIComponent(problemId)}.json`, "This problem is closed")],
});

function mergeLinks(notice: MergeNotice): string[] {
  const survivor = notice.surviving_problem_id;
  const mapped = notice.claim?.mapped_to;
  return [
    mergeRecordLink(notice.problem_id),
    ...(survivor === null
      ? []
      : [relatedLink(`/p/${encodeURIComponent(survivor)}.json`, "Surviving problem")]),
    ...(mapped
      ? [
          relatedLink(
            `/p/${encodeURIComponent(mapped.problem_id)}/claims/${mapped.claim}.json`,
            "Mapped claim",
          ),
        ]
      : []),
  ];
}

/** Whether this representation is text that can carry the notice. */
function noticeFormat(contentType: string | null): "md" | "html" | undefined {
  const media = contentType?.split(";", 1)[0]?.trim().toLowerCase();
  return media === "text/markdown" ? "md" : media === "text/html" ? "html" : undefined;
}

/** Site text comes before the record. Leading front matter must stay first. */
function insertNotice(body: string, format: "md" | "html", notice: PageNotice): string {
  const lead =
    format === "html"
      ? /^\s*<(?:!doctype|html)\b[\s\S]*?<body\b[^>]*>/i.exec(body)
      : /^---\n[\s\S]*?\n---\n+/.exec(body);
  const start = lead?.[0].length ?? 0;
  return `${body.slice(0, start)}${notice[format]}${body.slice(start)}`;
}

/** The original representation with its notice, for the reader's own method
 * and validator. `original` must be the full, unconditional GET response. */
async function noticedTextResponse(
  request: Request,
  original: Response,
  format: "md" | "html",
  notice: PageNotice,
): Promise<Response> {
  const bytes = new TextEncoder().encode(insertNotice(await original.text(), format, notice));
  const headers = new Headers(original.headers);
  const etag = await etagFor(`ended-${format}`, bytes);
  headers.set("etag", etag);
  headers.delete("content-length");
  if (ifNoneMatchMatches(request.headers.get("if-none-match") ?? undefined, etag))
    return new Response(null, { status: 304, headers });
  headers.set("content-length", String(bytes.byteLength));
  return new Response(request.method === "HEAD" ? null : bytes, { status: 200, headers });
}

/** One answer from below a problem that ended, with the notice in front of its
 * text. Other formats come back as they are: they carry the notice's links. */
export async function withPageNotice(
  request: Request,
  response: Response,
  notice: PageNotice,
  readOriginal: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
  let original = response;
  const type = response.headers.get("content-type");
  // A 304 may name no media type, and neither it nor a HEAD answer has the
  // text that the notice belongs in front of.
  if (
    (response.status === 304 || request.method === "HEAD") &&
    (type === null || noticeFormat(type) !== undefined)
  ) {
    const headers = new Headers(request.headers);
    headers.delete("if-none-match");
    original = await readOriginal(new Request(request.url, { headers }));
    if (original.status !== 200) throw new Error("NOTICED_ORIGINAL_UNAVAILABLE");
  }
  const format = noticeFormat(original.headers.get("content-type"));
  return format === undefined ? response : noticedTextResponse(request, original, format, notice);
}
