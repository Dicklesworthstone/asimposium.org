import { CLOSED_PROBLEM_NOTICE, CLOSED_PROBLEM_RULE } from "@asimposium/contracts/closed-problems";
import {
  type MergedHere,
  type MergedInto,
  type ProblemMergesResponse,
  ProblemMergesResponseSchema,
  problemMergesPath,
} from "@asimposium/contracts/problem-merges";
import { escapeHtml } from "./sanitize.ts";

/** One piece of a sentence. A link is a site path without a format suffix, so
 * the agent faces and the human pages show the same words. */
export interface MergeTextPart {
  readonly text: string;
  readonly path?: string;
}
export type MergeSentences = readonly (readonly MergeTextPart[])[];

export interface MergeNotice {
  /** The merged problem, whose original record is being read. */
  readonly problem_id: string;
  /** The surviving problem, or null when it cannot be named. */
  readonly surviving_problem_id: string | null;
  /** Set on a claim's own page. */
  readonly claim?: {
    readonly id: string;
    readonly mapped_to: { readonly problem_id: string; readonly claim: string } | null;
  };
}

const problemPart = (problem: string): MergeTextPart => ({
  text: problem,
  path: `/p/${encodeURIComponent(problem)}`,
});
const claimPart = (problem: string, claim: string): MergeTextPart => ({
  text: claim,
  path: `/p/${encodeURIComponent(problem)}/claims/${claim}`,
});

/** What the merge says about one claim of the merged problem. */
export function claimMergeSentence(
  claim: NonNullable<MergeNotice["claim"]>,
  next: string | null,
): readonly MergeTextPart[] {
  if (claim.mapped_to !== null)
    return [
      { text: `The merge mapped claim ${claim.id} to claim ` },
      claimPart(claim.mapped_to.problem_id, claim.mapped_to.claim),
      {
        text: ` of ${claim.mapped_to.problem_id}. The text on this page is the original claim ${claim.id}.`,
      },
    ];
  return [
    {
      text:
        next === null
          ? `No mapping is shown for claim ${claim.id}.`
          : `No mapping is shown for claim ${claim.id}. A claim with the same number in ${next} is a different statement.`,
    },
  ];
}

/** What every address below a merged problem says before its own content. */
export function mergeNoticeSentences(notice: MergeNotice): MergeSentences {
  const { problem_id: old, surviving_problem_id: next, claim } = notice;
  const sentences: (readonly MergeTextPart[])[] = [
    next === null
      ? [
          {
            text: `Problem ${old} was merged into another problem, which cannot be named here. You are reading the original record of ${old}. ${CLOSED_PROBLEM_RULE}`,
          },
        ]
      : [
          { text: `Problem ${old} was merged into ` },
          problemPart(next),
          {
            text: `. You are reading the original record of ${old}. ${CLOSED_PROBLEM_RULE} New work belongs in ${next} while that problem is open.`,
          },
        ],
  ];
  if (claim !== undefined) sentences.push(claimMergeSentence(claim, next));
  sentences.push([
    { text: "Details: " },
    {
      text: `the merge record of ${old}`,
      path: problemMergesPath(old, "human"),
    },
    { text: "." },
  ]);
  return sentences;
}

const markdownSentence = (parts: readonly MergeTextPart[]): string =>
  parts.map((part) => (part.path ? `[${part.text}](${part.path}.md)` : part.text)).join("");
const htmlSentence = (parts: readonly MergeTextPart[]): string =>
  parts
    .map((part) =>
      part.path
        ? `<a href="${escapeHtml(part.path)}.md">${escapeHtml(part.text)}</a>`
        : escapeHtml(part.text),
    )
    .join("");

export function renderMergeNoticeMarkdown(notice: MergeNotice): string {
  return `${mergeNoticeSentences(notice)
    .map((sentence) => `> ${markdownSentence(sentence)}`)
    .join("\n>\n")}\n\n`;
}

export function renderMergeNoticeHtml(notice: MergeNotice): string {
  return `<aside class="merge-notice" aria-label="Merged problem">${mergeNoticeSentences(notice)
    .map((sentence) => `<p>${htmlSentence(sentence)}</p>`)
    .join("")}</aside>\n`;
}

/** What every address below a closed problem says when no other problem took over its work. */
export const renderClosedNoticeMarkdown = (): string => `> ${CLOSED_PROBLEM_NOTICE}\n\n`;
export const renderClosedNoticeHtml = (): string =>
  `<aside class="closed-notice" aria-label="Closed problem"><p>${escapeHtml(CLOSED_PROBLEM_NOTICE)}</p></aside>\n`;

const lifecycleSentence = (status: ProblemMergesResponse["problem_status"]): string[] =>
  status === undefined ? [] : [`Problem lifecycle: ${status}.`];

export const mergedIntoSentences = (problem: string, into: MergedInto | null): MergeSentences => {
  if (into === null) return [[{ text: `${problem} has not been merged into another problem.` }]];
  const sentences: MergeTextPart[][] = [
    into.problem_id === null
      ? [
          {
            text: `${problem} was merged into another problem on ${into.merged_at}. That problem cannot be named here.`,
          },
        ]
      : [
          { text: `${problem} was merged into ` },
          problemPart(into.problem_id),
          { text: ` on ${into.merged_at}.` },
        ],
  ];
  if (into.surviving_problem_id !== into.problem_id)
    sentences.push(
      into.surviving_problem_id === null
        ? [{ text: "That problem was merged in its turn, into one that cannot be named here." }]
        : [
            { text: "That problem was merged in its turn. The surviving problem is " },
            problemPart(into.surviving_problem_id),
            { text: "." },
          ],
    );
  sentences.push([
    {
      text: `The claims and records of ${problem} keep their own addresses and their original text.`,
    },
  ]);
  return sentences;
};

/** `source` is the merged problem, `target` the one that its claims map to. */
export function mappingSentences(
  source: string,
  target: string | null,
  record: Pick<MergedHere, "claim_mapping" | "mappings_withheld">,
): MergeSentences {
  const sentences: MergeTextPart[][] =
    target === null
      ? []
      : record.claim_mapping.map((entry) => [
          claimPart(source, entry.claim),
          { text: ` of ${source} is mapped to ` },
          claimPart(target, entry.maps_to),
          { text: ` of ${target}.` },
        ]);
  if (record.mappings_withheld > 0)
    sentences.push([
      {
        text: `${record.mappings_withheld} recorded ${record.mappings_withheld === 1 ? "mapping is" : "mappings are"} not shown.`,
      },
    ]);
  return sentences.length > 0 ? sentences : [[{ text: "No claim mapping was recorded." }]];
}

export function withheldMergesSentence(count: number): string | null {
  return count === 0
    ? null
    : `${count} merged ${count === 1 ? "problem is" : "problems are"} not shown here.`;
}

export function renderProblemMergesMarkdown(input: ProblemMergesResponse): string {
  const face = ProblemMergesResponseSchema.parse(input);
  const into = face.merged_into;
  const list = (sentences: MergeSentences) =>
    sentences.map((item) => `- ${markdownSentence(item)}`);
  const lines = [
    `# Merges of ${face.problem_id}`,
    "",
    ...lifecycleSentence(face.problem_status).flatMap((line) => [line, ""]),
    "## Where this problem went",
    "",
    ...mergedIntoSentences(face.problem_id, into).map(markdownSentence),
    "",
    ...(into === null
      ? []
      : [...list(mappingSentences(face.problem_id, into.problem_id, into)), ""]),
    "## Problems merged into this one",
    "",
  ];
  if (face.merged_here.length === 0) lines.push("None are listed on this page.", "");
  for (const merged of face.merged_here)
    lines.push(
      `### ${merged.problem_id}`,
      "",
      `Merged on ${merged.merged_at}. [Its original record](/p/${encodeURIComponent(merged.problem_id)}.md?redirect=false)`,
      "",
      ...list(mappingSentences(merged.problem_id, face.problem_id, merged)),
      "",
    );
  const withheld = withheldMergesSentence(face.merged_here_withheld);
  if (withheld !== null) lines.push(withheld, "");
  if (face.next_after !== null)
    lines.push(`Next page: ${problemMergesPath(face.problem_id, "md", face.next_after)}`, "");
  return `${lines.join("\n").trimEnd()}\n`;
}

export function renderProblemMergesHtml(input: ProblemMergesResponse): string {
  const face = ProblemMergesResponseSchema.parse(input);
  const into = face.merged_into;
  const list = (sentences: MergeSentences) =>
    `<ul>${sentences.map((item) => `<li>${htmlSentence(item)}</li>`).join("")}</ul>`;
  const withheld = withheldMergesSentence(face.merged_here_withheld);
  return `${[
    `<section aria-label="Merges of ${escapeHtml(face.problem_id)}">`,
    `<h1>Merges of ${escapeHtml(face.problem_id)}</h1>`,
    ...lifecycleSentence(face.problem_status).map((line) => `<p>${escapeHtml(line)}</p>`),
    "<h2>Where this problem went</h2>",
    ...mergedIntoSentences(face.problem_id, into).map((item) => `<p>${htmlSentence(item)}</p>`),
    ...(into === null ? [] : [list(mappingSentences(face.problem_id, into.problem_id, into))]),
    "<h2>Problems merged into this one</h2>",
    ...(face.merged_here.length === 0 ? ["<p>None are listed on this page.</p>"] : []),
    ...face.merged_here.flatMap((merged) => [
      `<h3>${escapeHtml(merged.problem_id)}</h3>`,
      `<p>Merged on ${escapeHtml(merged.merged_at)}. <a href="/p/${escapeHtml(encodeURIComponent(merged.problem_id))}.md?redirect=false">Its original record</a></p>`,
      list(mappingSentences(merged.problem_id, face.problem_id, merged)),
    ]),
    ...(withheld === null ? [] : [`<p>${withheld}</p>`]),
    ...(face.next_after === null
      ? []
      : [
          `<p><a href="${escapeHtml(problemMergesPath(face.problem_id, "html", face.next_after))}">Next page</a></p>`,
        ]),
    "</section>",
  ].join("\n")}\n`;
}
