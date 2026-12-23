import { screeningNoticeText } from "@asimposium/render";
import {
  EVENT_FEED_MEDIA_TYPES,
  type EventFeedFormat,
  type EventTailPage,
  eventFeedPath,
  publicEventPath,
  removedTextNotice,
} from "../../../../packages/contracts/src/event-tail-model.ts";
import type { DiscoveryOrigins } from "../discovery/discovery.ts";
import { ifNoneMatchMatches } from "../http/representation.ts";
import { mergeRecordLink } from "../problems/merges-http.ts";
import { logEventTailResponse } from "./event-tail-http.ts";

type FeedOrigins = Pick<DiscoveryOrigins, "agent" | "agora">;

function escapeXml(unsafe: string): string {
  return unsafe
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Keep the event identity and permalink across withdrawals. A change to
 * present-day visibility must change the feed bytes even at the same cursor. */
function feedItems(origins: FeedOrigins, page: EventTailPage) {
  const problemId = page.page_end.problem_id;
  const items = [];
  for (const { seq, event, body_omitted } of page.events) {
    if (event === null) continue;
    const description = `Event ${event.id} (seq ${seq}) of type ${event.type} for object ${event.object_id}`;
    const withdrawn = body_omitted === "content_unavailable";
    const notice = withdrawn ? undefined : event.screening_notice;
    const status =
      event.removed !== undefined
        ? removedTextNotice(event.removed.category)
        : withdrawn
          ? "Content unavailable"
          : notice && screeningNoticeText(notice);
    items.push({
      id: `urn:asimposium:${problemId}:event:${event.id}`,
      url: `${origins.agora}${publicEventPath(problemId, seq)}`,
      title: `${event.type}: ${event.object_id}`,
      content_text: status ? `${description} · ${status}` : description,
      ...(notice === undefined ? {} : { _screening_notice: notice }),
      date_published: event.created_at,
    });
  }
  return items.reverse();
}

export function renderEventTailRss(origins: FeedOrigins, page: EventTailPage): string {
  const problemId = page.page_end.problem_id;
  const items = feedItems(origins, page)
    .map((item) => {
      const pubDate = new Date(item.date_published).toUTCString();
      return `    <item>
      <title>${escapeXml(item.title)}</title>
      <link>${escapeXml(item.url)}</link>
      <guid isPermaLink="false">${escapeXml(item.id)}</guid>
      <pubDate>${pubDate}</pubDate>
      <description>${escapeXml(item.content_text)}</description>
    </item>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>ASImposium - Problem ${problemId}</title>
    <link>${origins.agora}/p/${encodeURIComponent(problemId)}</link>
    <description>Public event feed for problem ${problemId}</description>
    <language>en</language>
    <atom:link href="${origins.agent}${eventFeedPath(problemId, "rss")}" rel="self" type="${EVENT_FEED_MEDIA_TYPES.rss}"/>
${items}
  </channel>
</rss>\n`;
}

export function renderEventTailAtom(origins: FeedOrigins, page: EventTailPage): string {
  const problemId = page.page_end.problem_id;
  // Atom requires an updated timestamp even for an empty feed. The epoch is
  // an explicit empty-state sentinel, not a fabricated wall-clock update.
  // Canonical timestamps are UTC ISO strings; backdated appends cannot regress it.
  const latestDate = page.events.reduce(
    (latest, { event }) =>
      event !== null && event.created_at > latest ? event.created_at : latest,
    "1970-01-01T00:00:00.000Z",
  );
  const entries = feedItems(origins, page)
    .map((item) => {
      return `  <entry>
    <id>${escapeXml(item.id)}</id>
    <title>${escapeXml(item.title)}</title>
    <updated>${item.date_published}</updated>
    <link rel="alternate" href="${escapeXml(item.url)}"/>
    <summary>${escapeXml(item.content_text)}</summary>
  </entry>`;
    })
    .join("\n");

  return `<?xml version="1.0" encoding="UTF-8"?>
<feed xmlns="http://www.w3.org/2005/Atom">
  <id>urn:asimposium:${problemId}:feed</id>
  <title>ASImposium - Problem ${problemId}</title>
  <author><name>ASImposium public ledger</name><uri>${origins.agora}/</uri></author>
  <updated>${latestDate}</updated>
  <link rel="self" href="${origins.agent}${eventFeedPath(problemId, "atom")}" type="${EVENT_FEED_MEDIA_TYPES.atom}"/>
  <link rel="alternate" href="${origins.agora}/p/${encodeURIComponent(problemId)}" type="text/html"/>
${entries}
</feed>\n`;
}

export function renderEventTailJsonFeed(origins: FeedOrigins, page: EventTailPage): string {
  const problemId = page.page_end.problem_id;
  return (
    JSON.stringify(
      {
        version: "https://jsonfeed.org/version/1.1",
        title: `ASImposium - Problem ${problemId}`,
        home_page_url: `${origins.agora}/p/${encodeURIComponent(problemId)}`,
        feed_url: `${origins.agent}${eventFeedPath(problemId, "json")}`,
        description: `Public event feed for problem ${problemId}`,
        items: feedItems(origins, page),
      },
      null,
      2,
    ) + "\n"
  );
}

export async function eventTailFeedResponse(
  request: Request,
  origins: FeedOrigins,
  page: EventTailPage,
  format: EventFeedFormat,
  unlisted: boolean,
  varyAccept = false,
  merged = false,
): Promise<Response> {
  const startedAt = Date.now();
  let body: string;
  const contentType = `${EVENT_FEED_MEDIA_TYPES[format]}; charset=utf-8`;
  if (format === "rss") {
    body = renderEventTailRss(origins, page);
  } else if (format === "atom") {
    body = renderEventTailAtom(origins, page);
  } else {
    body = renderEventTailJsonFeed(origins, page);
  }

  const bytes = new TextEncoder().encode(body);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, "0")).join("");
  const etag = `"event-feed-${format}-${hash}"`;

  const headers = new Headers({
    "content-type": contentType,
    "cache-control": unlisted ? "private, no-store" : "public, max-age=0, must-revalidate",
    "content-length": String(bytes.byteLength),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    etag,
  });
  if (unlisted) headers.set("x-robots-tag", "noindex, nofollow");
  if (varyAccept) headers.set("vary", "Accept");
  if (merged) headers.set("link", mergeRecordLink(page.page_end.problem_id));

  const matched = ifNoneMatchMatches(request.headers.get("if-none-match"), etag);
  logEventTailResponse({
    surface: "feed",
    format,
    page,
    bytes: bytes.byteLength,
    etag,
    status: matched ? 304 : 200,
    startedAt,
  });
  if (matched) return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}
