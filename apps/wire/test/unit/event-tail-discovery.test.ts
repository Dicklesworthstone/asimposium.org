import { describe, expect, test } from "bun:test";
import {
  EVENT_TAIL_PUBLIC_READS,
  eventTailParameters,
  eventTailResponses,
} from "../../src/discovery/event-tail-discovery.ts";

describe("W6.4 public disclosure", () => {
  const feeds = ["application/rss+xml", "application/atom+xml", "application/feed+json"];
  const formats = {
    events: ["application/json", "application/x-ndjson", "text/event-stream", "text/toon"],
    "events.json": ["application/json"],
    "events.ndjson": ["application/x-ndjson"],
    "events.md": ["text/markdown"],
    "events.toon": ["text/toon"],
    feed: feeds,
    "feed.rss": ["application/rss+xml"],
    "feed.atom": ["application/atom+xml"],
    "feed.json": ["application/feed+json"],
  };
  test("the public list covers the mounted tails and subscriptions exactly", () => {
    expect(Object.keys(EVENT_TAIL_PUBLIC_READS).sort()).toEqual(
      Object.keys(formats)
        .map((suffix) => `GET /p/:id/${suffix}`)
        .sort(),
    );
  });
  for (const [suffix, media] of Object.entries(formats)) {
    test(`${suffix} discloses its own response types and resume options`, () => {
      const path = `/p/{id}/${suffix}`;
      const origin = "https://a-staging.asimposium.org";
      const responses = eventTailResponses(path, origin);
      const success = responses?.["200"] as { content: Record<string, unknown> };
      expect(Object.keys(success.content).sort()).toEqual([...media].sort());
      expect(responses?.["304"]).toBeDefined();
      expect(JSON.stringify(responses?.default)).toContain(`${origin}/schemas/problem.v1.json`);
      const parameters = eventTailParameters(path, origin);
      if (suffix.startsWith("feed")) {
        expect(parameters).toEqual([]);
        expect(JSON.stringify(responses)).not.toContain("event-tail.v1.json");
      } else {
        expect(parameters).toContainEqual(
          expect.objectContaining({ name: "Last-Event-ID", in: "header" }),
        );
        const format = expect.objectContaining({ name: "format", in: "query" });
        if (suffix === "events") expect(parameters).toContainEqual(format);
        else expect(parameters).not.toContainEqual(format);
      }
    });
  }
  for (const origin of ["https://a.asimposium.org", "https://a-staging.asimposium.org"]) {
    test(`${origin} JSON names its response contract`, () => {
      const responses = eventTailResponses("/p/{id}/events.json", origin);
      const encoded = JSON.stringify(responses);
      expect(encoded).toContain(`${origin}/schemas/event-tail.v1.json#/properties/response`);
      expect(encoded).not.toContain("application/x-ndjson");
      expect(responses?.["304"]).toEqual({
        description:
          "Unchanged representation after current visibility and content-availability checks. No body.",
      });
    });
    test(`${origin} NDJSON is not mislabeled as a JSON array`, () => {
      const encoded = JSON.stringify(eventTailResponses("/p/{id}/events.ndjson", origin));
      expect(encoded).toContain("application/x-ndjson");
      expect(encoded).toContain(`${origin}/schemas/event-tail.v1.json#/properties/ndjson_event`);
      expect(encoded).toContain(`${origin}/schemas/event-tail.v1.json#/properties/ndjson_page_end`);
      expect(encoded).not.toContain('"type":"array"');
    });
    test(`${origin} parameters use canonical shared schema references`, () => {
      const parameters = eventTailParameters("/p/{id}/events.json", origin);
      expect(parameters.length).toBe(5);
      for (const name of ["since", "limit", "through", "wait"]) {
        expect(JSON.stringify(parameters)).toContain(
          `${origin}/schemas/event-tail.v1.json#/properties/query/properties/${name}`,
        );
      }
      expect(JSON.stringify(parameters)).toContain("Never use the site-wide /cursor");
    });
  }
  for (const path of [
    "/p/{id}/feed.xml",
    "/p/{id}/feed.md",
    "/p/{id}/events.sse",
    "/p/{id}.events.json",
    "/v1/sessions/{id}/events.json",
  ]) {
    test(`does not disclose unimplemented or private route ${path}`, () => {
      expect(eventTailResponses(path, "https://a.asimposium.org")).toBeUndefined();
      expect(eventTailParameters(path, "https://a.asimposium.org")).toEqual([]);
    });
  }
});
