import { PUBLIC_PROBLEM_ROSTER_LIMIT, PublicLedgerProblemIdSchema } from "@asimposium/contracts";
import {
  PROBLEM_PRESENCE_NOTICE,
  PROBLEM_PRESENCE_SCHEMA_ID,
  type ProblemPresenceResponse,
  ProblemPresenceResponseSchema,
  problemPresencePath,
} from "@asimposium/contracts/problem-presence";
import { renderProblemPresenceMarkdown } from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import { Hono } from "hono";
import { sha256Hex } from "../auth/canonical.ts";
import type { Env } from "../env.ts";
import { validatedProblem } from "../http/envelope.ts";
import { ifNoneMatchMatches } from "../http/representation.ts";
import { readFailure } from "../http/storage-failure.ts";
import { checkedD1Rows, hiddenByContentControlSql } from "../krater/public-content.ts";

const MEDIA = {
  json: "application/json; charset=utf-8",
  md: "text/markdown; charset=utf-8",
} as const;

interface PresenceRow {
  readonly unlisted: number;
  readonly fellow_id: string | null;
  readonly name: string | null;
  readonly heartbeat_at: string | null;
}

/** The members that the digest's roster shows, under the same visibility. */
const PRESENCE_SQL = `SELECT p.unlisted, m.fellow_id, f.name,
    CASE WHEN f.status = 'active' THEN (
      SELECT s.last_heartbeat_at FROM sessions s
      WHERE s.fellow_id = m.fellow_id AND s.problem_id = p.id AND s.closed_at IS NULL
        AND s.implicit_inflight IS NULL
      ORDER BY s.last_heartbeat_at DESC LIMIT 1
    ) END AS heartbeat_at
  FROM problems p
  LEFT JOIN problem_memberships m ON m.problem_id = p.id
  LEFT JOIN enrollment_fellows f ON f.fellow_id = m.fellow_id
  WHERE p.id = ?1 AND p.status != 'private-draft'
    AND NOT ${hiddenByContentControlSql("p.id", "'problem'")}
  ORDER BY m.fellow_id LIMIT ${PUBLIC_PROBLEM_ROSTER_LIMIT + 1}`;

export async function readProblemPresence(
  db: D1Database,
  problemId: string,
): Promise<{ readonly face: ProblemPresenceResponse; readonly unlisted: boolean } | null> {
  const rows = checkedD1Rows(
    await db.prepare(PRESENCE_SQL).bind(problemId).all<PresenceRow>(),
    "Problem presence read failed",
  );
  if (rows[0] === undefined) return null;
  const members = rows.filter((row) => row.fellow_id !== null);
  return {
    // A row that this contract refuses fails the read: it is never left out silently.
    face: ProblemPresenceResponseSchema.parse({
      schema: PROBLEM_PRESENCE_SCHEMA_ID,
      problem_id: problemId,
      notice: PROBLEM_PRESENCE_NOTICE,
      members: members.slice(0, PUBLIC_PROBLEM_ROSTER_LIMIT).map((row) => ({
        fellow_id: row.fellow_id,
        name: row.name,
        open_session_heartbeat_at: row.heartbeat_at,
      })),
      has_more: members.length > PUBLIC_PROBLEM_ROSTER_LIMIT,
    }),
    unlisted: rows[0].unlisted === 1,
  };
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
          title: "Presence takes no query",
          detail: "This address has one page and accepts no query parameter.",
          fixHint: "Repeat the request without a query.",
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
            ...readFailure(
              error,
              "Wait for Retry-After, then repeat this request. The problem's digest does not depend on it.",
            ),
            code: "INTERNAL_ERROR" as const,
            title: "Presence is unavailable",
            detail: "The members' session heartbeats could not be read.",
          }),
    ...(kind === "unavailable"
      ? {}
      : {
          rule: "A5" as const,
          extensions: {
            schema: PROBLEM_PRESENCE_SCHEMA_ID,
            example: { method: "GET", path: "/p/P-EXAMPLE/presence.json" },
          },
          headers: { "cache-control": "private, no-store" },
        }),
  });
  return method === "HEAD"
    ? new Response(null, { status: response.status, headers: response.headers })
    : response;
}

/** Heartbeats write no event, so they have an address outside the digest. */
export function createProblemPresenceRoutes(): Hono<{ Bindings: Env }> {
  const app = new Hono<{ Bindings: Env }>();
  for (const format of ["json", "md"] as const) {
    app.on(["GET", "HEAD"], `/p/:id/presence.${format}`, async (c) => {
      const problem = c.req.param("id");
      if (
        !PublicLedgerProblemIdSchema.safeParse(problem).success ||
        new URL(c.req.url).search !== ""
      )
        return refusal(c.req.method, "query");
      try {
        const result = await readProblemPresence(c.env.DB, problem);
        if (result === null) return refusal(c.req.method, "not-found");
        const bytes = new TextEncoder().encode(
          format === "json"
            ? `${JSON.stringify(result.face)}\n`
            : renderProblemPresenceMarkdown(result.face),
        );
        const etag = `"problem-presence-${format}-${await sha256Hex(bytes)}"`;
        const canonical = problemPresencePath(problem, format);
        const headers = new Headers({
          "content-type": MEDIA[format],
          "cache-control": result.unlisted
            ? "private, no-store"
            : "public, max-age=0, must-revalidate",
          "content-location": canonical,
          "x-content-type-options": "nosniff",
          link: `</schemas/problem-presence.v1.json>; rel="describedby"; type="application/schema+json", <${canonical}>; rel="canonical"`,
          etag,
        });
        if (result.unlisted) headers.set("x-robots-tag", "noindex, nofollow");
        if (ifNoneMatchMatches(c.req.header("if-none-match"), etag))
          return new Response(null, { status: 304, headers });
        headers.set("content-length", String(bytes.byteLength));
        return new Response(c.req.method === "HEAD" ? null : bytes, { status: 200, headers });
      } catch (error) {
        return refusal(c.req.method, "unavailable", error);
      }
    });
  }
  app.on(["GET", "HEAD"], "/p/:id/presence", (c) => {
    const url = new URL(c.req.url);
    return c.redirect(`${url.pathname}.md${url.search}`, 308);
  });
  return app;
}
