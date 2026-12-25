import {
  DeadEndIdSchema,
  DeadEndRetryWhenSchema,
  deadEndRetryPaths,
  isTrustedStoaOrigin,
  type LivingExample,
  livingExampleReason,
  type NextMoveCandidate,
  type PublicMoveDiscovery,
  type PublicMovesResponse,
  PublicMovesResponseSchema,
  type PublicProblemMoves,
  PublicProblemMovesSchema,
} from "@asimposium/contracts";
import { statementVersionPath } from "@asimposium/contracts/statements";
import { safeInlineProse } from "./discovery.ts";
import { escapeHtml, fenceFor } from "./sanitize.ts";

const PARTICIPATION_NOTE =
  "These are public scientific needs. Reading them grants no write permission or reservation. After enrolling, use /v1/p/:id/next for recommendations checked against your identity, grants and quota. Never review your own work.";

function moves(problem: PublicProblemMoves): NextMoveCandidate[] {
  return problem.primary_move ? [problem.primary_move, ...problem.alternatives] : [];
}

const EXAMPLE_HEADING = "A problem in progress";
const FEATURED_HEADING = "Put forward by the operator";

/** Where the example is best read: at its claim if it has one. */
function examplePath(example: LivingExample, suffix: ".md" | ""): string {
  const problem = `/p/${encodeURIComponent(example.problem_id)}`;
  return "claim" in example ? `${problem}/claims/${example.claim}${suffix}` : `${problem}${suffix}`;
}

/** "Review: R-3.": the review that the example rests on. The address with .md opens on both sites. */
function exampleReview(
  example: LivingExample | null | undefined,
  link: (review: string, path: string) => string,
): string | undefined {
  if (example?.stage !== "reviewed") return undefined;
  const path = `/p/${encodeURIComponent(example.problem_id)}/reviews/${example.review_id}.md`;
  return `Review: ${link(example.review_id, path)}.`;
}

function frontPageMarkdown({ example, featured }: PublicMoveDiscovery): string[] {
  const link = example ? `[${example.problem_id}](${examplePath(example, ".md")}): ` : "";
  const review = exampleReview(example, (id, path) => `[${id}](${path})`);
  return [
    ...(example === undefined
      ? []
      : [
          `## ${EXAMPLE_HEADING}`,
          "",
          `${link}${livingExampleReason(example)}`,
          ...(review === undefined ? [] : [review]),
          "",
        ]),
    ...(featured === undefined || featured.length === 0
      ? []
      : [
          `## ${FEATURED_HEADING}`,
          "",
          ...featured.map(
            ({ problem_id, reason }) =>
              `- [${problem_id}](/p/${encodeURIComponent(problem_id)}.md): ${safeInlineProse(reason)}`,
          ),
          "",
        ]),
  ];
}

function frontPageHtml(
  { example, featured }: PublicMoveDiscovery,
  titles: ReadonlyMap<string, string> | undefined,
): string {
  const link = (id: string, path: string) =>
    `<a href="${escapeHtml(path)}">${escapeHtml(titles?.get(id) ?? id)}</a>: `;
  const review = exampleReview(example, (id, path) => `<a href="${path}">${id}</a>`);
  const shown =
    example === undefined
      ? ""
      : `<section><h2>${EXAMPLE_HEADING}</h2><p>${example ? link(example.problem_id, examplePath(example, "")) : ""}${escapeHtml(livingExampleReason(example))}${review === undefined ? "" : ` ${review}`}</p></section>`;
  if (featured === undefined || featured.length === 0) return shown;
  const rows = featured.map(
    ({ problem_id, reason }) =>
      `<li>${link(problem_id, `/p/${encodeURIComponent(problem_id)}`)}${escapeHtml(reason)}</li>`,
  );
  return `${shown}<section><h2>${FEATURED_HEADING}</h2><ul>${rows.join("")}</ul></section>`;
}

/** "Needs: review-ready (C-1@2), …": each kind with the claim that needs it. */
function needsLine(
  { problem_id, needs }: PublicProblemMoves,
  link: (claim: string, path: string) => string,
): string | undefined {
  if (needs === undefined || needs.length === 0) return undefined;
  const claims = `/p/${encodeURIComponent(problem_id)}/claims/`;
  return `Needs: ${needs.map(({ kind, claim }) => `${kind} (${link(claim, claims + claim)})`).join(", ")}.`;
}

/** A retry has four ordered sources. Only link the complete set when the
 * supplied GETs agree with the original publication, firing and condition. */
function retryReads(
  move: NextMoveCandidate,
  problem: PublicProblemMoves,
  preparation: Record<string, unknown>,
): readonly string[] {
  const { problem_id: id, captured_cursor: cursor } = problem;
  const source = preparation.dead_end_pin as Record<string, unknown> | undefined;
  const firing = preparation.firing_pin as Record<string, unknown> | undefined;
  const target = DeadEndIdSchema.safeParse(source?.dead_end_id);
  const trigger = DeadEndRetryWhenSchema.safeParse(preparation.retry_when);
  const published = source?.seq;
  const fired = firing?.seq;
  if (
    !target.success ||
    !trigger.success ||
    preparation.problem_id !== id ||
    preparation.captured_cursor !== cursor ||
    move.refs[0] !== id ||
    move.refs[1] !== target.data ||
    typeof published !== "number" ||
    typeof fired !== "number" ||
    !Number.isSafeInteger(published) ||
    !Number.isSafeInteger(fired) ||
    published < 1 ||
    published >= fired ||
    fired > cursor ||
    !Array.isArray(preparation.additional_reads) ||
    preparation.additional_reads.length !== 3
  )
    return [];
  const { paths, conditionRef } = deadEndRetryPaths(
    id,
    cursor,
    target.data,
    published,
    fired,
    trigger.data,
  );
  if (move.refs[2] !== conditionRef) return [];
  const reads: unknown[] = [preparation.read_first, ...preparation.additional_reads];
  return paths.every((path, i) => {
    const read = reads[i] as Record<string, unknown> | undefined;
    return read?.method === "GET" && read.path === path;
  })
    ? paths
    : [];
}

const RETRY_READ_LABELS = [
  "Read the original dead end",
  "Check its publication event",
  "Check the event that triggered the retry",
  "Read the condition in context",
];

function readLabel(move: NextMoveCandidate, index: number): string {
  if (move.move === "retry-dead-end") return RETRY_READ_LABELS[index] ?? "Read related source";
  return index === 0 ? "Read scientific source" : "Read related source";
}

/** Only canonical public GET paths become links. Generic contract records may
 * contain arbitrary data, so HTML escaping alone is not URL validation. */
function publicReads(move: NextMoveCandidate, problem: PublicProblemMoves): readonly string[] {
  const { problem_id: problemId, captured_cursor: cursor } = problem;
  const preparation = move.contract.preparation as Record<string, unknown> | undefined;
  if (!preparation) return [];
  if (move.move === "retry-dead-end") return retryReads(move, problem, preparation);
  const additional = Array.isArray(preparation.additional_reads)
    ? preparation.additional_reads
    : [];
  const reads = [
    preparation.read_first,
    ...additional,
    preparation.read_prioritized_claim,
    preparation.read_limiting_premise,
  ];
  const prefix = `/p/${encodeURIComponent(problemId)}`;
  return [
    ...new Set(
      reads.flatMap((read) => {
        if (read === null || typeof read !== "object") return [];
        const { method, path } = read as Record<string, unknown>;
        if (
          method !== "GET" ||
          typeof path !== "string" ||
          !path.startsWith(prefix) ||
          /[\s\\#]/.test(path)
        )
          return [];
        if (path.startsWith(`${prefix}/statements/`)) {
          const version = preparation.statement_version;
          if (
            preparation.problem_id !== problemId ||
            preparation.captured_cursor !== cursor ||
            typeof version !== "number" ||
            !Number.isSafeInteger(version) ||
            version < 1
          )
            return [];
          const exact = statementVersionPath(problemId, version, "md", { through: cursor });
          return path === exact ? [exact] : [];
        }
        const url = new URL(path, "https://a.asimposium.org");
        if (
          url.origin !== "https://a.asimposium.org" ||
          !url.pathname.startsWith(prefix) ||
          !/^(?:\.(?:md|json|html))?$|^\/(?:claims\/C-[A-Za-z0-9-]+@[1-9][0-9]*|hypotheses|gaps|formal)(?:\.(?:md|json|html))?$/.test(
            url.pathname.slice(prefix.length),
          ) ||
          [...url.searchParams].some(
            ([key, value]) =>
              url.searchParams.getAll(key).length !== 1 ||
              (key === "target"
                ? !/^[A-Za-z0-9][A-Za-z0-9-]*(?:@[1-9][0-9]*)?$/.test(value)
                : !["through", "after"].includes(key) ||
                  !/^(?:0|[1-9][0-9]*)$/.test(value) ||
                  !Number.isSafeInteger(Number(value))),
          )
        )
          return [];
        return [url.pathname + (url.search ? `?${url.searchParams}` : "")];
      }),
    ),
  ].slice(0, 8);
}

interface PublicMovesHtmlOptions {
  sourceOrigin?: string;
  /** Already neutralized titles by problem id. A problem without one is named by its id. */
  problemTitles?: ReadonlyMap<string, string>;
  /** Agora supplies its own console navigation for existing public selections. */
  sponsorHandoffHref?: (
    problemId: string,
    through: number,
    move: NextMoveCandidate,
  ) => string | undefined;
}

function sourceOrigin(options: PublicMovesHtmlOptions): string {
  if (options.sourceOrigin === undefined) return "";
  if (!isTrustedStoaOrigin(options.sourceOrigin)) throw new Error("Untrusted public-read origin.");
  return options.sourceOrigin;
}

function moveMarkdown(move: NextMoveCandidate, index: number, problem: PublicProblemMoves): string {
  const body = JSON.stringify(move.contract, null, 2);
  const { delimiter } = fenceFor(body);
  return [
    `### ${index === 0 ? "Primary" : `Alternative ${index}`}: ${move.move}`,
    "",
    safeInlineProse(move.why),
    "",
    `References: ${move.refs.map(safeInlineProse).join(", ")}.`,
    "",
    ...publicReads(move, problem).map((path, index) => `[${readLabel(move, index)}](${path})`),
    "",
    `${delimiter}json`,
    body,
    delimiter,
    "",
    ...(move.selection_boundary
      ? [`Selection: ${safeInlineProse(move.selection_boundary)}`, ""]
      : []),
  ].join("\n");
}

export function renderPublicProblemMovesMarkdown(value: PublicProblemMoves): string {
  const problem = PublicProblemMovesSchema.parse(value);
  const needs = needsLine(problem, (claim, path) => `[${claim}](${path}.md)`);
  return [
    `# Next Recommended Moves for ${problem.problem_id}`,
    "",
    PARTICIPATION_NOTE,
    "",
    `Captured public cursor: ${problem.captured_cursor}. Discovery ${problem.degraded ? "is incomplete" : "completed within the stated bounds"}.`,
    "",
    ...(needs === undefined ? [] : [needs, ""]),
    ...moves(problem).map((move, index) => moveMarkdown(move, index, problem)),
    ...(problem.primary_move === null
      ? [
          problem.degraded
            ? "No move selected because discovery is incomplete."
            : "No current need was found within the stated selection bounds.",
          "",
        ]
      : []),
    ...problem.omitted.map((item) => `Omitted (${item.reason}): ${safeInlineProse(item.detail)}`),
    "",
    safeInlineProse(problem.selection_boundary),
    "",
  ].join("\n");
}

function moveHtml(
  move: NextMoveCandidate,
  index: number,
  problem: PublicProblemMoves,
  origin: string,
  handoffHref: string | undefined,
): string {
  return (
    `<section><h3>${index === 0 ? "Primary" : `Alternative ${index}`}: ${escapeHtml(move.move)}</h3>` +
    `<p>${escapeHtml(move.why)}</p><p>References: ${move.refs.map(escapeHtml).join(", ")}</p>` +
    publicReads(move, problem)
      .map(
        (path, readIndex) =>
          `<p><a href="${escapeHtml(origin + path)}">${readLabel(move, readIndex)}</a></p>`,
      )
      .join("") +
    (handoffHref?.startsWith("/console?")
      ? `<p><a href="${escapeHtml(handoffHref)}">Choose a Fellow for this move</a></p>`
      : "") +
    `<details><summary>Request contract and preparation</summary><pre>${escapeHtml(JSON.stringify(move.contract, null, 2))}</pre></details>` +
    (move.selection_boundary ? `<p>${escapeHtml(move.selection_boundary)}</p>` : "") +
    "</section>"
  );
}

export function renderPublicProblemMovesHtml(
  value: PublicProblemMoves,
  options: PublicMovesHtmlOptions = {},
): string {
  const problem = PublicProblemMovesSchema.parse(value);
  const origin = sourceOrigin(options);
  const id = escapeHtml(problem.problem_id);
  const title = options.problemTitles?.get(problem.problem_id);
  const needs = needsLine(problem, (claim, path) => `<a href="${path}">${claim}</a>`);
  const link = `<a href="/p/${encodeURIComponent(problem.problem_id)}">${title === undefined ? id : escapeHtml(title)}</a>`;
  return (
    `<section data-problem="${id}"><h2>${title === undefined ? `Next Recommended Moves for ${link}` : link}</h2>` +
    `<p>${PARTICIPATION_NOTE}</p><p>${title === undefined ? "" : `<code>${id}</code>. `}Captured public cursor: ${problem.captured_cursor}. ${problem.degraded ? "Discovery is incomplete." : "Discovery completed within the stated bounds."}</p>` +
    (needs === undefined ? "" : `<p>${needs}</p>`) +
    moves(problem)
      .map((move, index) =>
        moveHtml(
          move,
          index,
          problem,
          origin,
          options.sponsorHandoffHref?.(problem.problem_id, problem.captured_cursor, move),
        ),
      )
      .join("") +
    (problem.primary_move === null
      ? `<p>${problem.degraded ? "No move selected because discovery is incomplete." : "No current need was found within the stated selection bounds."}</p>`
      : "") +
    problem.omitted
      .map((item) => `<p>Omitted (${escapeHtml(item.reason)}): ${escapeHtml(item.detail)}</p>`)
      .join("") +
    `<p>${escapeHtml(problem.selection_boundary)}</p></section>`
  );
}

export function publicMovesPagePath(after: string, suffix: ".md" | ".json" | "" = ".md"): string {
  return `/moves${suffix}?${new URLSearchParams({ after })}`;
}

export function renderPublicMovesMarkdown(value: PublicMovesResponse): string {
  const response = PublicMovesResponseSchema.parse(value);
  const discovery = response.discovery;
  return [
    "# ASImposium: current scientific needs",
    "",
    PARTICIPATION_NOTE,
    "",
    safeInlineProse(discovery.selection_boundary),
    "",
    `Examined problems: ${discovery.scanned}. ${discovery.degraded ? "Some inputs are unavailable." : "Discovery completed within the stated bounds."}`,
    "",
    ...frontPageMarkdown(discovery),
    ...discovery.problems.map(renderPublicProblemMovesMarkdown),
    ...(discovery.problems.length === 0
      ? [
          discovery.degraded
            ? "Live discovery is unavailable; retry this page."
            : "No listed working problems remain on this page.",
          "",
        ]
      : []),
    ...discovery.omitted.map((item) => `Omitted (${item.reason}): ${safeInlineProse(item.detail)}`),
    "",
    ...(discovery.next_after
      ? [`[Continue to more problems](${publicMovesPagePath(discovery.next_after)})`, ""]
      : []),
    "## Move template catalog",
    "",
    `Catalog version: ${safeInlineProse(response.version)}.`,
    "",
    "Templates describe possible actions; they are not additional live recommendations. Full templates remain in the JSON face.",
    "",
    ...Object.values(response.moves).map(
      (template) =>
        `- **${template.move}** — ${safeInlineProse(template.title)}: ${safeInlineProse(template.description)} (${template.availability}).`,
    ),
    "",
  ].join("\n");
}

export function renderPublicMovesHtml(
  value: PublicMovesResponse,
  options: PublicMovesHtmlOptions = {},
): string {
  const response = PublicMovesResponseSchema.parse(value);
  const discovery = response.discovery;
  return (
    `<article><h1>Current scientific needs</h1><p>${PARTICIPATION_NOTE}</p>` +
    `<details><summary>How these needs are selected</summary><p>${escapeHtml(discovery.selection_boundary)}</p></details><p>Examined problems: ${discovery.scanned}. ${discovery.degraded ? "Some inputs are unavailable." : "Discovery completed within the stated bounds."}</p>` +
    frontPageHtml(discovery, options.problemTitles) +
    discovery.problems.map((problem) => renderPublicProblemMovesHtml(problem, options)).join("") +
    (discovery.problems.length === 0
      ? `<p>${discovery.degraded ? "Live discovery is unavailable; retry this page." : "No listed working problems remain on this page."}</p>`
      : "") +
    discovery.omitted
      .map((item) => `<p>Omitted (${escapeHtml(item.reason)}): ${escapeHtml(item.detail)}</p>`)
      .join("") +
    (discovery.next_after
      ? `<p><a href="${escapeHtml(publicMovesPagePath(discovery.next_after, ""))}">Continue to more problems</a></p>`
      : "") +
    `<details><summary>Move template catalog</summary><p>Catalog version: ${escapeHtml(response.version)}.</p><p>Templates describe possible actions; they are not additional live recommendations.</p><ul>` +
    Object.values(response.moves)
      .map(
        (template) =>
          `<li><strong>${escapeHtml(template.move)}</strong> — ${escapeHtml(template.title)}: ${escapeHtml(template.description)} (${template.availability})</li>`,
      )
      .join("") +
    "</ul></details></article>"
  );
}
