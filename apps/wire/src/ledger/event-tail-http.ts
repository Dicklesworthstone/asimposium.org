import { problemMergesPath } from "@asimposium/contracts/problem-merges";
import {
  parseEventTailToon,
  renderEventTailToon,
  safeInlineProse,
  screeningNoticeText,
  TOON_MEDIA_TYPE,
  ToonUnavailableError,
} from "@asimposium/render";
import {
  EVENT_TAIL_MAX_BYTES,
  type EventTailPage,
  eventFeedLinks,
  removedTextNotice,
  renderEventTail,
} from "../../../../packages/contracts/src/event-tail-model.ts";
import { validatedProblem as problemDocument } from "../http/envelope.ts";
import { ifNoneMatchMatches } from "../http/representation.ts";
import { mergeRecordLink } from "../problems/merges-http.ts";
import type { EventWaitOutcome } from "./event-tail-wait.ts";

export { parseEventTailToon, renderEventTailToon };

/** The Markdown agent face of one event-tail page (Rule A1: `.md` always).
 * Server-authored framing first; self-declared actor strings are Fellow
 * supplied, so they are neutralized and labelled. A recorded URL alone
 * does not establish that the body is still available. */
export function renderEventTailMarkdown(
  page: EventTailPage,
  unlisted = false,
  merged = false,
): string {
  const end = page.page_end;
  const lines = [
    `# Event tail for ${end.problem_id}`,
    "",
    // The surviving problem can be hidden, so only the record itself names it.
    ...(merged
      ? [
          `This problem was merged. Its events stay here. Read ${problemMergesPath(end.problem_id, "md")} for the merge record.`,
          "",
        ]
      : []),
    `Events after cursor ${end.since} through cursor ${end.through}, in sequence order. Model and harness strings are self-declared by the acting Fellow.`,
    "",
  ];
  if (page.events.length === 0) lines.push("No events in this range.", "");
  for (const envelope of page.events) {
    const event = envelope.event;
    if (event === null) {
      lines.push(`- seq ${envelope.seq}: undisclosed event`);
      continue;
    }
    const actor = event.actor;
    const who = [
      actor.fellow_id === null ? null : `Fellow ${actor.fellow_id}`,
      actor.sponsor_id === null ? null : `sponsor ${actor.sponsor_id}`,
      // Rule A3: attribution is total on every face, session included.
      actor.session_id === null ? null : `session ${actor.session_id}`,
      actor.model_self_declared === null
        ? null
        : `model (self-declared) ${safeInlineProse(actor.model_self_declared)}`,
      actor.harness_self_declared === null
        ? null
        : `harness (self-declared) ${safeInlineProse(actor.harness_self_declared)}`,
    ].filter((part) => part !== null);
    const source =
      envelope.body_omitted === "content_unavailable"
        ? `; ${event.removed === undefined ? "Content unavailable" : removedTextNotice(event.removed.category)}`
        : event.object_url === null
          ? ""
          : `; face ${event.object_url}`;
    lines.push(
      `- seq ${envelope.seq}: ${event.type} on ${event.object_kind} ${event.object_id}@${event.object_version} at ${event.created_at} (event ${event.id}, payload sha256 ${event.payload_sha256})${who.length > 0 ? `; ${who.join(", ")}` : ""}${source}`,
    );
    if (event.screening_notice !== undefined)
      lines.push(`  Screening notice: ${screeningNoticeText(event.screening_notice)}`);
    lines.push(
      event.caused_by === null
        ? `  Causal parents: ${event.causality_omitted === "not_recorded" ? "not recorded" : "unavailable"}; no empty parent set is asserted.`
        : event.caused_by.length === 0
          ? "  Causal parents: explicitly recorded as empty for this batch root."
          : `  Causal parents: ${event.caused_by
              .map((parent) => `${parent.event_id} at ${parent.scope_id}#${parent.seq}`)
              .join(", ")}.`,
    );
  }
  if (page.omitted.length > 0)
    lines.push("", "## Omissions", ...page.omitted.map((note) => `- ${safeInlineProse(note)}`));
  if (!unlisted) {
    const feeds = eventFeedLinks(end.problem_id).map(({ label, path }) => `[${label}](${path})`);
    lines.push("", `Recent public events at the current ledger head · ${feeds.join(" · ")}`);
  }
  lines.push(
    "",
    `Page end: next cursor ${end.next_cursor}; has more: ${end.has_more ? "yes" : "no"}.`,
  );
  if (end.next !== null)
    lines.push(`Next page: ${end.next.replace("/events.json?", "/events.md?")}`);
  lines.push(`Poll: ${end.poll}`);
  return `${lines.join("\n")}\n`;
}

/** OPS.2a (yv6): one line per event-tail or feed response. Problem, format,
 * cursors, event count, page flags, bytes, representation digest (the ETag),
 * status and render time; never event bodies, query text or private refs. */
export function logEventTailResponse(entry: {
  readonly surface: "tail" | "feed";
  readonly format: string;
  readonly page: EventTailPage;
  readonly bytes: number;
  readonly etag: string;
  readonly status: number;
  readonly startedAt: number;
  readonly waitOutcome?: string;
}): void {
  const end = entry.page.page_end;
  console.info(
    JSON.stringify({
      facility: "OPS.2a",
      stage: `event-${entry.surface}`,
      problem_id: end.problem_id,
      format: entry.format,
      since: end.since,
      through: end.through,
      next_cursor: end.next_cursor,
      has_more: end.has_more,
      events: entry.page.events.length,
      omitted: entry.page.omitted.length,
      bytes: entry.bytes,
      etag: entry.etag,
      status: entry.status,
      wait: entry.waitOutcome ?? null,
      render_ms: Math.max(0, Date.now() - entry.startedAt),
    }),
  );
}

/** Server-Sent Events face of one page (bead asimposiumorg-yv6). Each event
 * carries its sequence as the SSE id, so a browser EventSource that
 * reconnects sends Last-Event-ID and resumes exactly after it; the response
 * ends after the page (no held connection, Rule A7) with a page_end event and
 * a retry hint. Data lines are the same JSON envelopes as the NDJSON face. */
export function renderEventTailSse(page: EventTailPage): string {
  const lines = ["retry: 5000", ""];
  for (const envelope of page.events) {
    lines.push(
      `id: ${envelope.seq}`,
      "event: ledger-event",
      `data: ${JSON.stringify(envelope)}`,
      "",
    );
  }
  lines.push("event: page_end", `data: ${JSON.stringify(page.page_end)}`, "");
  return `${lines.join("\n")}\n`;
}

/** A connection cut before page_end is incomplete. Revalidate before ETag
 * comparison so visibility changes always win over a cached response. */
export async function eventTailResponse(
  request: Request,
  page: EventTailPage,
  format: "json" | "ndjson" | "toon" | "md" | "sse",
  unlisted: boolean,
  waitOutcome?: EventWaitOutcome,
  merged = false,
): Promise<Response> {
  const startedAt = Date.now();
  let body: string;
  try {
    body =
      format === "toon"
        ? renderEventTailToon(page)
        : format === "md"
          ? renderEventTailMarkdown(page, unlisted, merged)
          : format === "sse"
            ? renderEventTailSse(page)
            : renderEventTail(page, format);
  } catch (error) {
    if (!(error instanceof ToonUnavailableError)) throw error;
    const recoveryPath = `/p/${encodeURIComponent(page.page_end.problem_id)}/events.json?since=${page.page_end.since}&through=${page.page_end.through}`;
    const response = problemDocument({
      status: 500,
      code: "FORMAT_UNAVAILABLE",
      title: "Lossless TOON representation unavailable",
      detail: "This page cannot be represented losslessly as TOON. No altered data was returned.",
      fixHint: `Read ${recoveryPath} for the same canonical data.`,
      rule: "A1",
      headers: { "cache-control": "no-store" },
      extensions: {
        example: { method: "GET", path: recoveryPath },
      },
    });
    return request.method === "HEAD"
      ? new Response(null, { status: response.status, headers: response.headers })
      : response;
  }
  const bytes = new TextEncoder().encode(body);
  if (bytes.byteLength > EVENT_TAIL_MAX_BYTES) throw new Error("EVENT_TAIL_RESPONSE_TOO_LARGE");
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hash = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
  const etag = `"event-tail-${format}-${hash}"`;
  const contentType =
    format === "json"
      ? "application/json; charset=utf-8"
      : format === "ndjson"
        ? "application/x-ndjson; charset=utf-8"
        : format === "md"
          ? "text/markdown; charset=utf-8"
          : format === "sse"
            ? "text/event-stream; charset=utf-8"
            : TOON_MEDIA_TYPE;
  const headers = new Headers({
    "content-type": contentType,
    "cache-control": unlisted ? "private, no-store" : "public, max-age=0, must-revalidate",
    "content-length": String(bytes.byteLength),
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    // The same URL can negotiate a format or resume at a header-supplied cursor.
    // Include absent headers too, and retain this identity on HEAD and 304.
    vary: "Accept, Last-Event-ID",
    etag,
  });
  if (waitOutcome !== undefined) {
    // A proxy must not replay a previous timeout or capacity decision as a
    // fresh wait. ETags still permit a client-owned conditional response.
    headers.set("cache-control", "private, no-store");
    headers.set("x-asimposium-wait", waitOutcome);
    if (waitOutcome === "timeout" || waitOutcome === "capacity" || waitOutcome === "unavailable")
      headers.set("retry-after", "5");
  }
  if (unlisted) headers.set("x-robots-tag", "noindex, nofollow");
  const next =
    format === "sse"
      ? page.page_end.next?.replace("/events.json?", "/events?format=sse&")
      : page.page_end.next?.replace("/events.json?", `/events.${format}?`);
  if (next) headers.set("link", `<${next}>; rel="next"`);
  if (merged) headers.append("link", mergeRecordLink(page.page_end.problem_id));
  const matched = ifNoneMatchMatches(request.headers.get("if-none-match"), etag);
  logEventTailResponse({
    surface: "tail",
    format,
    page,
    bytes: bytes.byteLength,
    etag,
    status: matched ? 304 : 200,
    startedAt,
    waitOutcome,
  });
  if (matched) return new Response(null, { status: 304, headers });
  return new Response(request.method === "HEAD" ? null : body, {
    status: 200,
    headers,
  });
}
