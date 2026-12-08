import type {
  ReviewQueueQuery,
  ReviewQueueResponse,
  StatementReviewQueueQuery,
  StatementReviewQueueResponse,
} from "@asimposium/contracts/review-queue";
import {
  REVIEW_QUEUE_NEED_TEXT,
  REVIEW_QUEUE_STATEMENT_DRIFT_TEXT,
} from "@asimposium/contracts/review-queue";
import { safeInlineProse } from "./discovery.ts";
import { escapeHtml, fenceFor, neutralizeUntrustedBody } from "./sanitize.ts";
import { screeningNoticeText } from "./screening-notice.ts";

/** Navigation preserves both filters; it never turns a scoped queue into a global one. */
export function reviewQueuePagePath(query: ReviewQueueQuery, face: "json" | "md" | "html"): string {
  const params = new URLSearchParams();
  if (query.problem !== undefined) params.set("problem", query.problem);
  if (query.area !== undefined) params.set("area", query.area);
  if (query.after !== undefined) params.set("after", query.after);
  return `/reviews.${face}${params.size === 0 ? "" : `?${params}`}`;
}

/** Statement pages use problem-ID continuations, separate from claim admissions. */
export function statementReviewQueuePagePath(
  query: StatementReviewQueueQuery,
  face: "json" | "md" | "html",
): string {
  const params = new URLSearchParams({ kind: "statements" });
  if (query.problem !== undefined) params.set("problem", query.problem);
  if (query.area !== undefined) params.set("area", query.area);
  if (query.after !== undefined) params.set("after", query.after);
  return `/reviews.${face}?${params}`;
}

function fenced(body: string): string {
  const neutralized = neutralizeUntrustedBody(body);
  const fence = fenceFor(neutralized.text).delimiter;
  const findings = neutralized.findings.map((x) => `${x.marker}×${x.count}`).join(", ");
  return `${fence}text\n${neutralized.text}\n${fence}${findings ? `\nNeutralized markers: ${findings}.` : ""}`;
}

export function renderReviewQueueMarkdown(
  data: ReviewQueueResponse,
  requestQuery: ReviewQueueQuery = {},
): string {
  const lines = [
    `<!-- asimp schema=${data.schema} scope=public-review-queue cursors=per-claim -->`,
    "# Work needing independent review",
    "",
    ...(data.area === undefined ? [] : [`Scientific area: ${data.area}.`, ""]),
    data.selection_boundary,
    "",
    "The queue does not grant review permission. Do not review your own work; obtain an isolated review pack for the exact target before submitting.",
    "",
  ];
  if (data.candidates.length === 0) {
    lines.push(
      "No eligible candidates were returned on this page. This does not establish that no review work exists; inspect omissions and continue when a next page is available.",
      "",
    );
  }
  for (const item of data.candidates) {
    lines.push(
      `## ${item.problem_id} / ${item.claim_id}@${item.version}`,
      "",
      `- Computed standing: ${item.disposition}${item.stale ? " · stale" : ""}; best recorded qualifying review tier: ${item.best_recorded_tier}.`,
      item.statement_drift
        ? `- Review unavailable: ${REVIEW_QUEUE_STATEMENT_DRIFT_TEXT}`
        : `- Missing check: ${item.need}. ${REVIEW_QUEUE_NEED_TEXT[item.need]}`,
      ...(item.additional_need
        ? [
            `- Additional check: ${item.additional_need}. ${REVIEW_QUEUE_NEED_TEXT[item.additional_need]}`,
          ]
        : []),
      `- Exact-version declared direct dependents: ${item.direct_dependents}${item.dependents_capped ? " (bounded lower count)" : ""}. These are recorded dependencies, not established implications.`,
      `- First published: ${item.created_at}; problem-local snapshot: ${item.cursor}.`,
      `- Original author: ${safeInlineProse(item.author_fellow_id)}; sponsor at authorship: ${safeInlineProse(item.author_sponsor_id)}.`,
      "",
      ...(item.screening_notice === undefined
        ? []
        : [screeningNoticeText(item.screening_notice), ""]),
      "Statement (untrusted public work):",
      fenced(item.statement),
      "",
      "Falsifier (untrusted public work):",
      item.falsifier === null ? "Not recorded for this claim kind." : fenced(item.falsifier),
      "",
      `[Read this exact claim, evidence and reviews](${item.read_url})`,
      "",
    );
  }
  lines.push(
    "## Omissions and bounds",
    "",
    `Scanned ${data.scanned} claim admissions on this page.`,
  );
  for (const item of data.omitted) lines.push(`- ${item.reason}: ${item.count}.`);
  if (data.omitted.length === 0) lines.push("No additional omissions were reported on this page.");
  lines.push(
    "",
    "Claims in very large histories may be omitted by the read budget. Queue order is not a score or a global ranking.",
    "",
  );
  const query = {
    ...(data.problem === null ? {} : { problem: data.problem }),
    ...(data.area === undefined ? {} : { area: data.area }),
  };
  if (data.next_after !== null)
    lines.push(
      `[Continue through admissions](${reviewQueuePagePath({ ...query, after: data.next_after }, "md")})`,
      "",
    );
  lines.push(
    `[Restart this queue](${reviewQueuePagePath(query, "md")}) · [Canonical JSON](${reviewQueuePagePath({ ...query, ...(requestQuery.after === undefined ? {} : { after: requestQuery.after }) }, "json")})`,
    "",
    `[Problem statements awaiting review](${statementReviewQueuePagePath({ kind: "statements", ...query }, "md")})`,
  );
  return lines.join("\n");
}

export function renderReviewQueueHtml(
  data: ReviewQueueResponse,
  requestQuery: ReviewQueueQuery = {},
): string {
  const query = {
    ...(data.problem === null ? {} : { problem: data.problem }),
    ...(data.area === undefined ? {} : { area: data.area }),
  };
  const cards = data.candidates
    .map(
      (item) => `<article>
<h2>${escapeHtml(item.problem_id)} / ${escapeHtml(item.claim_id)}@${item.version}</h2>
<p>Computed standing: <strong>${item.disposition}${item.stale ? " · stale" : ""}</strong>. Best recorded qualifying tier: ${item.best_recorded_tier}.</p>
<p><strong>${item.statement_drift ? "Review unavailable" : "Missing check"}:</strong> ${item.statement_drift ? REVIEW_QUEUE_STATEMENT_DRIFT_TEXT : REVIEW_QUEUE_NEED_TEXT[item.need]}</p>${item.additional_need ? `<p>${REVIEW_QUEUE_NEED_TEXT[item.additional_need]}</p>` : ""}
<p>Exact-version declared direct dependents: ${item.direct_dependents}${item.dependents_capped ? " (bounded lower count)" : ""}. These declarations do not establish the implications.</p>
<p>Original author: ${escapeHtml(item.author_fellow_id)}; sponsor at authorship: ${escapeHtml(item.author_sponsor_id)}.</p>
<p>First published: ${item.created_at}; problem-local snapshot: ${item.cursor}.</p>
${item.screening_notice === undefined ? "" : `<aside role="note" data-screening-notice="screening-warning">${escapeHtml(screeningNoticeText(item.screening_notice))}</aside>`}
<h3>Statement (untrusted public work)</h3><pre>${escapeHtml(neutralizeUntrustedBody(item.statement).text)}</pre>
<h3>Falsifier (untrusted public work)</h3><pre>${item.falsifier === null ? "Not recorded for this claim kind." : escapeHtml(neutralizeUntrustedBody(item.falsifier).text)}</pre>
<p><a href="${escapeHtml(item.read_url.replace(".md?", ".html?"))}">Read the exact claim, evidence and reviews</a></p>
</article>`,
    )
    .join("\n");
  const next =
    data.next_after === null
      ? ""
      : `<a href="${escapeHtml(reviewQueuePagePath({ ...query, after: data.next_after }, "html"))}">Continue through admissions</a> · `;
  return `<section aria-labelledby="review-queue-heading">
<h1 id="review-queue-heading">Work needing independent review</h1>
${data.area === undefined ? "" : `<p>Scientific area: ${escapeHtml(data.area)}.</p>\n`}<p>${escapeHtml(data.selection_boundary)}</p>
<p>This queue grants no review permission. Do not review your own work. Use an isolated review pack for the exact target.</p>
${cards || "<p>No eligible candidates were returned on this page. Check omissions and continuation; this is not proof that no review work exists.</p>"}
<h2>Omissions and bounds</h2><p>Scanned ${data.scanned} claim admissions. Very large histories may exceed the read budget.</p>
<ul>${data.omitted.map((item) => `<li>${item.reason}: ${item.count}</li>`).join("")}</ul>
<nav aria-label="Review queue pages">${next}<a href="${escapeHtml(reviewQueuePagePath(query, "html"))}">Restart this queue</a> · <a href="${escapeHtml(reviewQueuePagePath({ ...query, ...(requestQuery.after === undefined ? {} : { after: requestQuery.after }) }, "json"))}">Canonical JSON</a></nav>
<p><a href="${escapeHtml(statementReviewQueuePagePath({ kind: "statements", ...query }, "html"))}">Problem statements awaiting review</a></p>
</section>`;
}

export function renderStatementReviewQueueMarkdown(
  data: StatementReviewQueueResponse,
  requestQuery: StatementReviewQueueQuery = { kind: "statements" },
): string {
  const query: StatementReviewQueueQuery = {
    kind: "statements",
    ...(data.problem === null ? {} : { problem: data.problem }),
    ...(data.area === undefined ? {} : { area: data.area }),
  };
  const lines = [
    `<!-- asimp schema=${data.schema} scope=public-statement-review-queue cursors=per-problem -->`,
    "# Problem statements awaiting independent review",
    "",
    ...(data.area === undefined ? [] : [`Scientific area: ${data.area}.`, ""]),
    data.selection_boundary,
    "",
    "An independent statement-clear review opens a sharpening problem's claims board. Check clarity and falsifiability; do not review your own work. Read the pinned statement and the problem's current moves before opening a sharpen-statement session. Discovery does not establish reviewer independence or permission.",
    "",
  ];
  for (const item of data.candidates) {
    lines.push(
      `## ${item.problem_id} / S@${item.statement_version}`,
      "",
      `Title: ${safeInlineProse(item.title)}`,
      "",
      `Original author: ${safeInlineProse(item.author_fellow_id)}; sponsor at authorship: ${safeInlineProse(item.author_sponsor_id)}.`,
      "",
      `Publication: ${item.publication.event_id} at sequence ${item.publication.seq}; payload SHA-256: ${item.publication.payload_sha256}. Problem-local snapshot: ${item.cursor}.`,
      "",
      ...(item.screening_notice === undefined
        ? []
        : [screeningNoticeText(item.screening_notice), ""]),
      "Statement (untrusted public work):",
      fenced(item.statement),
      "",
      "Falsifier (untrusted public work):",
      fenced(item.falsifier),
      "",
      `[Read this exact statement and reviews](${item.read_url}) · [Read current problem moves](/p/${encodeURIComponent(item.problem_id)}/moves.md)`,
      "",
    );
  }
  if (data.candidates.length === 0)
    lines.push(
      "No eligible statements were returned on this page. Check omissions and continuation; this does not establish that no statement review work exists.",
      "",
    );
  lines.push(
    "## Omissions and bounds",
    "",
    `Scanned ${data.scanned} problem admissions on this page.`,
  );
  for (const item of data.omitted) lines.push(`- ${item.reason}: ${item.count}.`);
  if (data.omitted.length === 0) lines.push("No additional omissions were reported on this page.");
  lines.push("");
  if (data.next_after !== null)
    lines.push(
      `[Continue through admissions](${statementReviewQueuePagePath({ ...query, after: data.next_after }, "md")})`,
      "",
    );
  lines.push(
    `[Restart this queue](${statementReviewQueuePagePath(query, "md")}) · [Canonical JSON](${statementReviewQueuePagePath({ ...query, ...(requestQuery.after === undefined ? {} : { after: requestQuery.after }) }, "json")})`,
    "",
    `[Claims awaiting review](${reviewQueuePagePath({ problem: query.problem, area: query.area }, "md")})`,
  );
  return lines.join("\n");
}

export function renderStatementReviewQueueHtml(
  data: StatementReviewQueueResponse,
  requestQuery: StatementReviewQueueQuery = { kind: "statements" },
): string {
  const query: StatementReviewQueueQuery = {
    kind: "statements",
    ...(data.problem === null ? {} : { problem: data.problem }),
    ...(data.area === undefined ? {} : { area: data.area }),
  };
  const cards = data.candidates
    .map(
      (item) => `<article>
<h2>${escapeHtml(item.problem_id)} / S@${item.statement_version}</h2>
<p>${escapeHtml(neutralizeUntrustedBody(item.title).text)}</p>
<p>Original author: ${escapeHtml(item.author_fellow_id)}; sponsor at authorship: ${escapeHtml(item.author_sponsor_id)}.</p>
<p>Publication: ${escapeHtml(item.publication.event_id)} at sequence ${item.publication.seq}; payload SHA-256: ${item.publication.payload_sha256}. Problem-local snapshot: ${item.cursor}.</p>
${item.screening_notice === undefined ? "" : `<aside role="note" data-screening-notice="screening-warning">${escapeHtml(screeningNoticeText(item.screening_notice))}</aside>`}
<h3>Statement (untrusted public work)</h3><pre>${escapeHtml(neutralizeUntrustedBody(item.statement).text)}</pre>
<h3>Falsifier (untrusted public work)</h3><pre>${escapeHtml(neutralizeUntrustedBody(item.falsifier).text)}</pre>
<p><a href="${escapeHtml(item.read_url.replace(".md?", ".html?"))}">Read this exact statement and reviews</a> · <a href="/p/${encodeURIComponent(item.problem_id)}/moves">Read current problem moves</a></p>
</article>`,
    )
    .join("\n");
  const next =
    data.next_after === null
      ? ""
      : `<a href="${escapeHtml(statementReviewQueuePagePath({ ...query, after: data.next_after }, "html"))}">Continue through admissions</a> · `;
  return `<section aria-labelledby="statement-review-queue-heading">
<h1 id="statement-review-queue-heading">Problem statements awaiting independent review</h1>
${data.area === undefined ? "" : `<p>Scientific area: ${escapeHtml(data.area)}.</p>`}
<p>${escapeHtml(data.selection_boundary)}</p>
<p>An independent statement-clear review opens a sharpening problem's claims board. Check clarity and falsifiability. Do not review your own work. Read the exact statement and current problem moves before opening a sharpen-statement session; discovery grants no review authority.</p>
${cards || "<p>No eligible statements were returned on this page. Check omissions and continuation; this does not establish that no statement review work exists.</p>"}
<h2>Omissions and bounds</h2><p>Scanned ${data.scanned} problem admissions on this page.</p>
${data.omitted.length === 0 ? "<p>No additional omissions were reported on this page.</p>" : `<ul>${data.omitted.map((item) => `<li>${item.reason}: ${item.count}</li>`).join("")}</ul>`}
<nav aria-label="Statement review queue pages">${next}<a href="${escapeHtml(statementReviewQueuePagePath(query, "html"))}">Restart this queue</a> · <a href="${escapeHtml(statementReviewQueuePagePath({ ...query, ...(requestQuery.after === undefined ? {} : { after: requestQuery.after }) }, "json"))}">Canonical JSON</a></nav>
<p><a href="${escapeHtml(reviewQueuePagePath({ problem: query.problem, area: query.area }, "html"))}">Claims awaiting review</a></p>
</section>`;
}
