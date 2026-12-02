/** Mounted histories and exact immutable scientific work products. */
export const SCIENTIFIC_HISTORY_PUBLIC_READS: Readonly<Record<string, string>> = Object.freeze({
  "GET /p/:id/statements": "Redirect to canonical published statement history in Markdown.",
  "GET /p/:id/statements.json":
    "Complete published formulations at a fixed ledger snapshot (JSON).",
  "GET /p/:id/statements.md": "Complete published formulation history (Markdown).",
  "GET /p/:id/statements.html": "Complete published formulation history (HTML).",
  "GET /p/:id/statements/compare":
    "Negotiate a comparison of two exact published formulation versions.",
  "GET /p/:id/statements/compare.json":
    "Both complete authored formulations and their changed fields at one ledger cursor (JSON).",
  "GET /p/:id/statements/compare.md":
    "Authored formulation changes, with both sources at one ledger cursor (Markdown).",
  "GET /p/:id/statements/compare.html":
    "Authored formulation changes, with both sources at one ledger cursor (HTML).",
  "GET /p/:id/statements/:reference":
    "Read an exact public statement version. Bare version URLs negotiate Markdown (default), JSON, HTML, BibTeX or CSL-JSON via Accept. An explicit suffix fixes the format.",
  "GET /p/:id/syntheses.json": "Bounded synthesis publications at a fixed ledger snapshot (JSON).",
  "GET /p/:id/syntheses.md": "Bounded synthesis publications and continuation (Markdown).",
  "GET /p/:id/syntheses.html": "Bounded synthesis publications and continuation (HTML).",
  "GET /p/:id/syntheses/:target": "Exact problem synthesis version (Markdown, JSON, or HTML face).",
});

function resource(path: string) {
  if (/^\/p\/\{id\}\/statements(?:\.(?:json|md|html))?$/.test(path)) return "statements";
  if (/^\/p\/\{id\}\/statements\/compare(?:\.(?:json|md|html))?$/.test(path)) return "comparison";
  if (path === "/p/{id}/statements/{reference}") return "statement";
  if (/^\/p\/\{id\}\/syntheses\.(?:json|md|html)$/.test(path)) return "syntheses";
  if (path === "/p/{id}/syntheses/{target}") return "synthesis";
  return undefined;
}

export function scientificHistoryParameters(path: string, origin: string): readonly unknown[] {
  const kind = resource(path);
  if (kind === undefined || kind === "synthesis") return [];
  const schema =
    kind === "syntheses"
      ? "syntheses.v1.json#/$defs/query"
      : `statements.v1.json#/properties/${kind === "statements" ? "history_query" : kind === "comparison" ? "comparison_query" : "version_query"}`;
  const parameters =
    kind === "syntheses"
      ? ["through", "before", "limit"]
      : kind === "statements"
        ? ["through", "after"]
        : kind === "comparison"
          ? ["from", "to", "through"]
          : ["through"];
  const descriptions: Record<string, string> = {
    from: "Earlier exact published formulation version. Must precede to.",
    to: "Later exact published formulation version.",
    through:
      "Capture the first response's cursor and retain it through every continuation. Present-day content withdrawals still apply.",
    after:
      "Use next_after unchanged with the captured through cursor. Four immutable publications are examined per page; a wholly withheld page can still continue.",
    before:
      "Use next_before unchanged with the required captured through cursor. Publications descend by sequence; withheld sources still advance.",
    limit:
      "Maximum source publications examined per page, from 1 to 200; defaults to 8. Complete work products also share a bounded byte budget.",
  };
  return parameters.map((name) => ({
    name,
    in: "query",
    required: name === "from" || name === "to",
    description: descriptions[name],
    schema: { $ref: `${origin}/schemas/${schema}/properties/${name}` },
  }));
}

export function scientificHistoryResponses(
  path: string,
  origin: string,
): Readonly<Record<string, unknown>> | undefined {
  const kind = resource(path);
  if (kind === undefined) return undefined;
  const errors = {
    "application/problem+json": { schema: { $ref: `${origin}/schemas/problem.v1.json` } },
  };
  const schema =
    kind === "syntheses"
      ? "syntheses.v1.json"
      : kind === "synthesis"
        ? "syntheses.v1.json#/$defs/single"
        : `statements.v1.json#/properties/${kind === "statements" ? "history" : kind === "comparison" ? "comparison" : "response"}`;
  const json = { schema: { $ref: `${origin}/schemas/${schema}` } };
  const content = path.endsWith(".json")
    ? { "application/json": json }
    : path.endsWith(".md")
      ? { "text/markdown": {} }
      : path.endsWith(".html")
        ? { "text/html": {} }
        : {
            "application/json": json,
            "text/markdown": {},
            "text/html": {},
            ...(kind === "statement"
              ? {
                  "application/x-bibtex": {},
                  "application/vnd.citationstyles.csl+json": {},
                }
              : {}),
          };
  const negotiates = kind === "statement" || path.endsWith("/compare");
  return {
    ...(path.endsWith("/statements") || path.endsWith("/compare")
      ? {}
      : {
          "200": {
            description:
              "Verified immutable publication content at the requested cut. Current visibility overrides historical availability; unavailable content is never substituted from retained projections.",
            content,
            headers: { ETag: { schema: { type: "string" } }, Link: { schema: { type: "string" } } },
          },
          "304": {
            description:
              "Unchanged representation after rechecking current source availability. No response body.",
          },
        }),
    ...(negotiates || path.endsWith("/statements")
      ? {
          "308": {
            description: negotiates
              ? "The Accept-selected representation with all exact selectors and the requested cursor."
              : "Canonical Markdown location retaining the exact version and query.",
            headers: {
              Location: { schema: { type: "string" } },
              ...(negotiates ? { Vary: { schema: { type: "string", const: "Accept" } } } : {}),
            },
          },
        }
      : {}),
    ...(kind === "synthesis"
      ? {}
      : {
          "400": {
            description: "Invalid, unsupported or repeated selector or cursor.",
            content: errors,
          },
        }),
    "404": {
      description:
        "Problem or exact public publication unavailable, including private and withdrawn sources.",
      content: errors,
    },
    default: {
      description:
        "Read unavailable; retry the unchanged request without advancing. Never an invented empty history.",
      content: errors,
    },
  };
}
