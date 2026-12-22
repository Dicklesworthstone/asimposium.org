/** The merge record of a problem, in both directions. */
export const PROBLEM_MERGES_PUBLIC_READS: Readonly<Record<string, string>> = Object.freeze({
  "GET /p/:id/merges": "Redirect to the merge record of this problem (Markdown).",
  "GET /p/:id/merges.json":
    "Where a merged problem went, which problems were merged into this one, and the recorded claim mappings (JSON).",
  "GET /p/:id/merges.md":
    "Where a merged problem went, which problems were merged into this one, and the recorded claim mappings (Markdown).",
  "GET /p/:id/merges.html":
    "Where a merged problem went, which problems were merged into this one, and the recorded claim mappings (HTML).",
});

function owns(path: string): boolean {
  return /^\/p\/\{id\}\/merges(?:\.(?:json|md|html))?$/.test(path);
}

export function problemMergesParameters(path: string, origin: string): readonly unknown[] {
  return owns(path)
    ? [
        {
          name: "after",
          in: "query",
          required: false,
          description:
            "The next_after problem id of the previous page. Pages list the problems merged into this one in id order.",
          schema: {
            $ref: `${origin}/schemas/problem-merges.v1.json#/properties/query/properties/after`,
          },
        },
      ]
    : [];
}

export function problemMergesResponses(
  path: string,
  origin: string,
): Readonly<Record<string, unknown>> | undefined {
  if (!owns(path)) return undefined;
  if (!/\.(?:json|md|html)$/.test(path))
    return {
      "308": {
        description: "Redirect to the Markdown merge record, preserving its continuation.",
        headers: { Location: { schema: { type: "string" } } },
      },
    };
  const content = path.endsWith(".json")
    ? {
        "application/json": {
          schema: { $ref: `${origin}/schemas/problem-merges.v1.json#/properties/response` },
        },
      }
    : path.endsWith(".md")
      ? { "text/markdown": {} }
      : { "text/html": {} };
  const error = {
    "application/problem+json": { schema: { $ref: `${origin}/schemas/problem.v1.json` } },
  };
  return {
    "200": {
      description:
        "The problem that this one was merged into, and at most 20 problems merged into this one. Hidden and unlisted problems and hidden claims are counted, not named. A mapping never moves a claim: every address of a merged problem keeps its original record.",
      content,
      headers: {
        ETag: { schema: { type: "string" } },
        Link: { schema: { type: "string" } },
        "Content-Location": { schema: { type: "string" } },
      },
    },
    "304": { description: "Unchanged after rechecking what may be named; no body." },
    "400": { description: "Unknown, repeated or invalid continuation.", content: error },
    "404": { description: "The public problem is unavailable.", content: error },
    "503": {
      description: "The merge record could not be read; retry unchanged.",
      content: error,
    },
  };
}
