/** Only mounted public review-discovery routes belong in this manifest. */
export const REVIEW_QUEUE_PUBLIC_READS: Readonly<Record<string, string>> = Object.freeze({
  "GET /reviews": "Redirect to canonical public review discovery in Markdown.",
  "GET /reviews.json":
    "Bounded public claim or statement review candidates with exact publication snapshots and continuation (JSON).",
  "GET /reviews.md": "Bounded public claim or statement review candidates (Markdown).",
  "GET /reviews.html": "Bounded public claim or statement review candidates (HTML).",
});

export function reviewQueueParameters(path: string, origin: string): readonly unknown[] {
  if (!("GET " + path in REVIEW_QUEUE_PUBLIC_READS)) return [];
  return ["kind", "problem", "area", "after"].map((name) => ({
    name,
    in: "query",
    required: false,
    description:
      name === "kind"
        ? "Omit for claim reviews. Use statements to find current published formulations awaiting independent review before the claims board opens."
        : name === "problem"
          ? "Optional public, listed problem identifier. Omit for the global queue."
          : name === "area"
            ? "Optional canonical scientific area slug. Membership filters admissions before the page budget; combine with problem to read their intersection."
            : "URL-encode next_after unchanged and preserve kind, problem and area. Claims use their timestamp/event admission cursor; statements use a problem ID. Each lane traverses at most eight admissions per page.",
    schema:
      name === "after"
        ? {
            oneOf: ["query", "statement_query"].map((section) => ({
              $ref: `${origin}/schemas/review-queue.v1.json#/properties/${section}/properties/after`,
            })),
          }
        : {
            $ref: `${origin}/schemas/review-queue.v1.json#/properties/${name === "kind" ? "statement_query" : "query"}/properties/${name}`,
          },
  }));
}

export function reviewQueueResponses(
  path: string,
  origin: string,
): Readonly<Record<string, unknown>> | undefined {
  if (!("GET " + path in REVIEW_QUEUE_PUBLIC_READS)) return undefined;
  if (path === "/reviews")
    return {
      "308": {
        description:
          "Permanent redirect to /reviews.md, preserving kind, problem, area and after query parameters.",
        headers: { Location: { schema: { type: "string" } } },
      },
    };
  const format = path.slice("/reviews.".length);
  const media =
    format === "json" ? "application/json" : format === "md" ? "text/markdown" : "text/html";
  const problem = {
    "application/problem+json": { schema: { $ref: `${origin}/schemas/problem.v1.json` } },
  };
  return {
    "200": {
      description:
        "At most eight admissions. Claim reviews use the canonical scientific fold; kind=statements selects verified current formulations on sharpening problems. Current visibility and exact statement publications are rechecked; missing data and reading limits are explicit. Discovery grants no review authority or scientific standing.",
      headers: {
        ETag: { schema: { type: "string" } },
        "Cache-Control": {
          schema: { type: "string", const: "public, max-age=0, must-revalidate" },
        },
      },
      content: {
        [media]:
          format === "json"
            ? {
                schema: {
                  oneOf: ["response", "statement_response"].map((section) => ({
                    $ref: `${origin}/schemas/review-queue.v1.json#/properties/${section}`,
                  })),
                },
              }
            : {},
      },
    },
    "304": {
      description:
        "Unchanged representation after rechecking current public visibility. No response body.",
    },
    "400": {
      description:
        "Invalid or repeated kind/problem/area/after parameter or cursor from another lane; no database read.",
      content: problem,
    },
    "500": {
      description: "Opaque unavailable response; never an invented empty queue.",
      content: problem,
    },
  };
}
