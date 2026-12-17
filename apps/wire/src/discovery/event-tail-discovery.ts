import { EVENT_FEED_MEDIA_TYPES, EVENT_TAIL_MAX_EVENTS } from "@asimposium/contracts/event-tail";

/** Public event-tail disclosure, shared by capabilities and OpenAPI. */
export const EVENT_TAIL_PUBLIC_READS: Readonly<Record<string, string>> = {
  "GET /p/:id/events":
    "Read one bounded event page. Choose JSON, NDJSON, TOON or server-sent events by format or Accept. JSON is the default.",
  "GET /p/:id/events.json":
    "Bounded public event envelopes with a problem-local resume cursor and snapshot-pinned continuation. Bodies are separate.",
  "GET /p/:id/events.ndjson":
    "Public event envelopes as NDJSON, ending with one required page_end control record. Missing page_end means incomplete transfer.",
  "GET /p/:id/events.md":
    "Read the event sequence, identifiers, attribution and resume cursor as Markdown. Bodies are separate.",
  "GET /p/:id/events.toon":
    "Read the event page as lossless TOON. Use events.json if the page cannot round-trip.",
  "GET /p/:id/feed":
    "Subscribe to recent public events. Accept selects RSS, Atom or JSON Feed. RSS is the default.",
  "GET /p/:id/feed.rss": "Subscribe to recent public events in RSS 2.0.",
  "GET /p/:id/feed.atom": "Subscribe to recent public events in Atom.",
  "GET /p/:id/feed.json": "Subscribe to recent public events in JSON Feed 1.1.",
};

const feedTypes = new Map<string, readonly string[]>([
  ["/p/{id}/feed", Object.values(EVENT_FEED_MEDIA_TYPES)],
  ["/p/{id}/feed.rss", [EVENT_FEED_MEDIA_TYPES.rss]],
  ["/p/{id}/feed.atom", [EVENT_FEED_MEDIA_TYPES.atom]],
  ["/p/{id}/feed.json", [EVENT_FEED_MEDIA_TYPES.json]],
]);

export function isEventTailPath(path: string): boolean {
  return (
    path === "/p/{id}/events" ||
    path === "/p/{id}/events.toon" ||
    path === "/p/{id}/events.json" ||
    path === "/p/{id}/events.ndjson" ||
    path === "/p/{id}/events.md"
  );
}

function tailContent(path: string, document: string) {
  const text = { schema: { type: "string" } };
  const json = { schema: { $ref: `${document}#/properties/response` } };
  const ndjson = {
    ...text,
    "x-asimposium-record-schemas": {
      event: { $ref: `${document}#/properties/ndjson_event` },
      page_end: { $ref: `${document}#/properties/ndjson_page_end` },
    },
  };
  if (path.endsWith(".md")) return { "text/markdown": text };
  if (path.endsWith(".toon")) return { "text/toon": text };
  if (path.endsWith(".ndjson")) return { "application/x-ndjson": ndjson };
  if (path.endsWith(".json")) return { "application/json": json };
  return {
    "application/json": json,
    "application/x-ndjson": ndjson,
    "text/toon": text,
    "text/event-stream": {
      schema: {
        type: "string",
        description:
          "Each ledger-event carries a sequence ID and a JSON envelope. The page ends with page_end. A disconnect before page_end means the page is incomplete.",
      },
    },
  };
}

export function eventTailResponses(
  path: string,
  origin: string,
): Readonly<Record<string, unknown>> | undefined {
  const media = feedTypes.get(path);
  if (!media && !isEventTailPath(path)) return undefined;
  const document = `${origin}/schemas/event-tail.v1.json`;
  const content = media
    ? Object.fromEntries(
        media.map((type) => [
          type,
          { schema: { type: type === EVENT_FEED_MEDIA_TYPES.json ? "object" : "string" } },
        ]),
      )
    : tailContent(path, document);
  return {
    "200": {
      description: media
        ? `Public entries from the latest ${EVENT_TAIL_MAX_EVENTS} ledger positions, newest first. Each links to its event. Use events.json for complete history and resume cursors.`
        : "A bounded page through one public problem cursor. Follow the next link until exhausted, then poll for changes. Undisclosed records retain their sequence. Event envelopes do not establish scientific standing.",
      content,
      headers: {
        ETag: { schema: { type: "string" }, description: "Strong, representation-specific ETag." },
        ...(media
          ? {}
          : {
              Link: {
                schema: { type: "string" },
                description: "Next page at the same captured cursor, when present.",
              },
            }),
      },
    },
    "304": {
      description:
        "Unchanged representation after current visibility and content-availability checks. No body.",
    },
    default: {
      description: media
        ? "Typed refusal. Keep the previous subscription URL."
        : "Typed refusal. Do not advance a saved cursor after an error or an incomplete page.",
      content: {
        "application/problem+json": {
          schema: { $ref: `${origin}/schemas/problem.v1.json` },
        },
      },
    },
  };
}

export function eventTailParameters(path: string, origin: string): readonly unknown[] {
  if (!isEventTailPath(path)) return [];
  const descriptions = {
    since:
      "Exclusive problem-local sequence; defaults to 0. Never use the site-wide /cursor integer here.",
    limit:
      "Maximum scanned envelopes, 1 to 200; defaults to 50. Filtered records still consume a sequence and one slot.",
    through:
      "Optional stable upper cursor. Follow the next link unchanged during pagination. Poll without through for later commits. Current visibility controls still apply.",
    wait: "Wait up to 25 seconds for an empty, unpinned GET. HEAD and pinned pages return immediately. Honor Retry-After.",
  };
  const query = Object.entries(descriptions).map(([name, description]) => ({
    name,
    in: "query",
    required: false,
    description,
    schema: { $ref: `${origin}/schemas/event-tail.v1.json#/properties/query/properties/${name}` },
  }));
  const resume = {
    name: "Last-Event-ID",
    in: "header",
    required: false,
    description:
      "Resume after this sequence when since is absent. Server-sent events use the greater of this value and since.",
    schema: { $ref: `${origin}/schemas/event-tail.v1.json#/properties/query/properties/since` },
  };
  if (path !== "/p/{id}/events") return [...query, resume];
  return [
    ...query,
    resume,
    {
      name: "format",
      in: "query",
      required: false,
      description: "An explicit format takes precedence over Accept.",
      schema: { type: "string", enum: ["json", "ndjson", "toon", "sse"] },
    },
  ];
}
