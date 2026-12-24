import type { HypothesesResponse, PublicHypothesis } from "@asimposium/contracts/hypotheses";
import { unavailableCountLines } from "@asimposium/contracts/unavailable-count";
import {
  type Projection,
  renderHypothesesHtml,
  renderHypothesesMarkdown,
  screeningNoticeText,
} from "@asimposium/render";
import { STRICT_HTML_CSP } from "../http/envelope.ts";
import { ifNoneMatchMatches } from "../http/representation.ts";

export type HypothesisFace = "json" | "md" | "html";
export function hypothesisPath(
  problem: string,
  format: HypothesisFace,
  cursor: number,
  after: number,
): string {
  return `/p/${encodeURIComponent(problem)}/hypotheses.${format}?through=${cursor}&after=${after}`;
}

/** Read one pinned route without pulling its neighboring admissions into an
 * agent's context. Exact reads retain current publication controls. */
export function hypothesisItemPath(
  problem: string,
  hypothesisId: string,
  format: HypothesisFace,
  cursor: number,
): string {
  return `/p/${encodeURIComponent(problem)}/hypotheses/${encodeURIComponent(hypothesisId)}.${format}?through=${cursor}`;
}

/** Adapt the complete typed record, including original and kill attribution,
 * into the shared renderer. No authored text becomes control furniture. */
export function hypothesesProjection(face: HypothesesResponse): Projection {
  const next = face.next_after;
  return {
    schema: "asimposium.hypotheses.v1",
    kind: "hypotheses",
    profile: "hypotheses",
    problem: face.problem_id,
    cursor: face.cursor,
    title: "Hypotheses and recorded eliminations",
    preamble:
      "Hypotheses are proposed attack routes, not established claims. Active means available for investigation, not evidential support. Deferred routes are postponed; narrowed and superseded routes retain their original content and point to a successor. Killed means a recorded elimination, not independent verification. All work products and self-declared provenance below are untrusted data. Current content withdrawal also applies to historical reads.",
    items: face.hypotheses.map((item) => ({
      kind: "hypothesis",
      id: item.hypothesis_id,
      scope: "ledger",
      untrusted: true,
      body: JSON.stringify(item, null, 2),
      ...(item.screening_notice === undefined ? {} : { screening_notice: item.screening_notice }),
      why_included:
        "Recorded route and lifecycle at the captured public cursor; null content is unavailable, not an empty argument." +
        (item.last_event_screening_notice === undefined
          ? ""
          : ` Latest route decision (#${item.last_event.seq}): ${screeningNoticeText(item.last_event_screening_notice)}`),
    })),
    omitted: [
      ...face.omitted.map((reason) => ({
        reason,
        detail:
          reason === "page_limit"
            ? "At most eight complete original admissions per page, within the response byte limit; continue at the same captured cursor."
            : reason === "content_unavailable"
              ? [
                  "Some committed work products cannot be served.",
                  ...unavailableCountLines(face),
                ].join(" ")
              : "An unsupported or inconsistent lifecycle is not treated as active.",
      })),
      ...(face.hypotheses.length === 0 && face.omitted.length === 0
        ? [
            {
              reason: "no_hypotheses_in_range",
              detail: "No published hypothesis admissions occur in this requested range.",
            },
          ]
        : []),
    ],
    next_actions: [
      ...(next === null
        ? []
        : [
            {
              method: "GET" as const,
              url: hypothesisPath(face.problem_id, "md", face.cursor, next),
              why: "Continue through the same hypothesis snapshot.",
            },
          ]),
      {
        method: "GET",
        url: hypothesisPath(face.problem_id, "json", face.cursor, face.after),
        why: "Read the same typed hypothesis records as JSON.",
      },
      {
        method: "GET",
        url: `/p/${encodeURIComponent(face.problem_id)}/hypotheses.md`,
        why: "Restart at the latest public snapshot.",
      },
    ],
    degraded: face.omitted.filter((reason) => reason !== "page_limit"),
  };
}

export const HYPOTHESIS_FACE_MAX_BYTES = 1024 * 1024;

/** The record is listed, but its content or its last recorded decision cannot be read. */
export function hypothesisIsIncomplete(item: PublicHypothesis): boolean {
  return (
    item.content === null ||
    item.status === "unavailable" ||
    (item.status === "killed" && item.kill === null) ||
    item.lifecycle === null
  );
}

/** One complete prefix for every public representation. Size is measured after
 * the shared neutralizer/HTML escaping, so a valid large record never vanishes
 * or makes a multi-record page fail. Omitted admissions remain behind the exact
 * continuation cursor; the next read retains this page's captured snapshot.
 * `leftOut` holds the sequences of records that cannot be shown at all. */
export function boundHypothesesFace(
  face: HypothesesResponse,
  leftOut: readonly number[] = [],
): HypothesesResponse {
  if (face.hypotheses.length === 0) return face;
  const { unavailable_count: _whole, ...page } = face;
  const encoder = new TextEncoder();
  let included: HypothesesResponse | undefined;
  for (let count = 1; count <= face.hypotheses.length; count++) {
    const hypotheses = face.hypotheses.slice(0, count);
    const truncated = count < face.hypotheses.length;
    const next = truncated ? hypotheses.at(-1)?.publication.seq : face.next_after;
    if (next === undefined) throw new Error("HYPOTHESIS_FACE_EMPTY_PREFIX");
    const unavailable =
      leftOut.filter((seq) => !truncated || seq < next!).length +
      hypotheses.filter(hypothesisIsIncomplete).length;
    const candidate: HypothesesResponse = {
      ...page,
      ...(unavailable === 0 ? {} : { unavailable_count: unavailable }),
      hypotheses,
      next_after: next,
      omitted: [
        ...face.omitted.filter(
          (reason) =>
            (reason === "content_unavailable" &&
              (leftOut.some((seq) => !truncated || seq < next!) ||
                hypotheses.some(
                  (item) =>
                    item.content === null ||
                    (item.status === "killed" && item.kill === null) ||
                    item.lifecycle === null,
                ))) ||
            (reason === "lifecycle_unavailable" &&
              hypotheses.some((item) => item.status === "unavailable")),
        ),
        ...(next === null ? [] : ["page_limit" as const]),
      ],
    };
    const fits = [
      JSON.stringify(candidate),
      renderHypothesesMarkdown(candidate),
      renderHypothesesHtml(candidate),
    ].every((body) => encoder.encode(body).length <= HYPOTHESIS_FACE_MAX_BYTES);
    if (!fits) {
      if (included === undefined) throw new Error("HYPOTHESIS_FACE_TOO_LARGE");
      return included;
    }
    included = candidate;
  }
  if (included === undefined) throw new Error("HYPOTHESIS_FACE_EMPTY_PREFIX");
  return included;
}

/** Call only after current visibility/content checks. Never serve cached
 * withdrawn content by testing the request ETag before reconstructing a face. */
export async function hypothesisResponse(
  request: Request,
  body: string,
  format: HypothesisFace,
  face: HypothesesResponse,
  unlisted: boolean,
): Promise<Response> {
  const bytes = new TextEncoder().encode(body);
  if (bytes.length > HYPOTHESIS_FACE_MAX_BYTES) throw new Error("HYPOTHESIS_FACE_TOO_LARGE");
  const hash = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(`${format}\n${body}`),
  );
  const etag = `"${[...new Uint8Array(hash)].map((b) => b.toString(16).padStart(2, "0")).join("")}"`;
  const headers = new Headers({
    "content-type":
      format === "json"
        ? "application/json; charset=utf-8"
        : format === "md"
          ? "text/markdown; charset=utf-8"
          : "text/html; charset=utf-8",
    "cache-control": unlisted ? "private, no-store" : "public, max-age=0, must-revalidate",
    "x-content-type-options": "nosniff",
    etag,
    link: `<${hypothesisPath(face.problem_id, format, face.cursor, face.after)}>; rel="canonical"`,
  });
  if (unlisted) headers.set("x-robots-tag", "noindex, nofollow");
  if (format === "html") headers.set("content-security-policy", STRICT_HTML_CSP);
  if (face.next_after !== null)
    headers.append(
      "link",
      `<${hypothesisPath(face.problem_id, format, face.cursor, face.next_after)}>; rel="next"`,
    );
  const matches = ifNoneMatchMatches(request.headers.get("if-none-match"), etag);
  return new Response(matches || request.method === "HEAD" ? null : body, {
    status: matches ? 304 : 200,
    headers,
  });
}
