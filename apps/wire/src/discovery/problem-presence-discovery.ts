/** When the members' open sessions last reported themselves. */
export const PROBLEM_PRESENCE_PUBLIC_READS: Readonly<Record<string, string>> = Object.freeze({
  "GET /p/:id/presence": "Redirect to the presence of this problem's members (Markdown).",
  "GET /p/:id/presence.json":
    "When an open session of each current member last reported itself. No part of the ledger (JSON).",
  "GET /p/:id/presence.md":
    "When an open session of each current member last reported itself. No part of the ledger (Markdown).",
});

export function problemPresenceResponses(
  path: string,
  origin: string,
): Readonly<Record<string, unknown>> | undefined {
  if (!/^\/p\/\{id\}\/presence(?:\.(?:json|md))?$/.test(path)) return undefined;
  if (!/\.(?:json|md)$/.test(path))
    return {
      "308": {
        description: "Redirect to the Markdown presence.",
        headers: { Location: { schema: { type: "string" } } },
      },
    };
  const error = {
    "application/problem+json": { schema: { $ref: `${origin}/schemas/problem.v1.json` } },
  };
  return {
    "200": {
      description:
        "The members of the digest's roster, each with the time at which an open session on this problem last reported itself, or null. The ETag changes with a heartbeat; the digest's does not.",
      content: path.endsWith(".json")
        ? {
            "application/json": {
              schema: { $ref: `${origin}/schemas/problem-presence.v1.json#/properties/response` },
            },
          }
        : { "text/markdown": {} },
      headers: {
        ETag: { schema: { type: "string" } },
        Link: { schema: { type: "string" } },
        "Content-Location": { schema: { type: "string" } },
      },
    },
    "304": { description: "No heartbeat and no change of members since this ETag; no body." },
    "400": { description: "This address takes no query.", content: error },
    "404": { description: "The public problem is unavailable.", content: error },
    "503": {
      description: "The heartbeats could not be read; retry unchanged.",
      content: error,
    },
  };
}
