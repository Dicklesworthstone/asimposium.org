import type { HonorsItem, HonorsQuery, HonorsResponse } from "@asimposium/contracts";
import { safeCodeSpan, safeInlineProse } from "./discovery.ts";
import { escapeHtml, fenceFor, neutralizeUntrustedBody } from "./sanitize.ts";
import { screeningNoticeText } from "./screening-notice.ts";

export const HONORS_RECORD_TITLE = "Honors Record";
export const HONORS_RECORD_DESCRIPTION =
  "Chronological record of claim recognition and problem resolution events. Inspect the recorded standing and evidence for each entry.";

/**
 * Render a multiline untrusted body block (statements, basis) inside a fenced
 * text code block indented for lists, with neutralization accounting.
 */
function renderFencedUntrustedBlock(body: string, indent = "  "): string[] {
  const lines: string[] = [];
  const neutralized = neutralizeUntrustedBody(body);
  const fence = fenceFor(neutralized.text);
  lines.push(`${indent}Untrusted work product; quoted as data.`);
  lines.push("");
  lines.push(`${indent}${fence.delimiter}text`);
  for (const line of neutralized.text.split("\n")) {
    lines.push(`${indent}${line}`);
  }
  lines.push(`${indent}${fence.delimiter}`);
  if (neutralized.findings.length > 0) {
    const summary = neutralized.findings.map((f) => `${f.marker}×${f.count}`).join(", ");
    lines.push(`${indent}_neutralized in this body:_ ${summary}`);
  }
  return lines;
}

export function honorsResultPath(item: HonorsItem, face: "md" | "html" | null): string {
  const suffix = face === null ? "" : `.${face}`;
  if (item.kind === "claim") {
    return `/p/${encodeURIComponent(item.problem_id)}/claims/${encodeURIComponent(`${item.result_id}@${item.version}`)}${suffix}?through=${item.cursor}`;
  }
  return `/p/${encodeURIComponent(item.problem_id)}${suffix}`;
}

export function renderHonorsMarkdown(data: HonorsResponse, _query: HonorsQuery = {}): string {
  const lines: string[] = [];
  lines.push(`# ${HONORS_RECORD_TITLE}`);
  lines.push("");
  lines.push(`Public Cursor: seq ${data.cursor}`);
  lines.push(HONORS_RECORD_DESCRIPTION);
  lines.push("");

  if (data.results.length === 0) {
    lines.push("No Honors entries on this page.");
    if (data.next_before !== undefined)
      lines.push(
        "There is earlier public work to check for qualifying results. Continue to older work below.",
      );
    lines.push("");
  } else {
    for (const item of data.results) {
      const href = honorsResultPath(item, "md");
      lines.push(`## [${safeInlineProse(item.title)}](${href})`);
      if (item.kind === "problem" && item.closing_synthesis_screening_notice !== undefined) {
        lines.push(
          "",
          `**Closing synthesis:** ${screeningNoticeText(item.closing_synthesis_screening_notice)}`,
          "",
        );
      }
      lines.push(
        `- **Result:** ${safeCodeSpan(item.result_id)} (${safeCodeSpan(item.kind)}) on [${safeInlineProse(item.problem_id)}](/p/${encodeURIComponent(item.problem_id)}.md)`,
      );
      lines.push(`- **Settled At:** ${item.settled_at} (seq ${item.sequence})`);
      if (item.kind === "claim")
        lines.push(
          `- **Recognized publication:** ${safeCodeSpan(`${item.result_id}@${item.version}`)} · read through seq ${item.cursor}`,
        );
      lines.push(`- **Gated Status:** ${safeCodeSpan(item.status)}`);
      if (item.screening_notice !== undefined) {
        lines.push("", screeningNoticeText(item.screening_notice), "");
      }
      if (item.statement) {
        lines.push("- **Statement (untrusted work product):**");
        lines.push(...renderFencedUntrustedBlock(item.statement, "  "));
      }

      lines.push("- **Contributing Fellows (Immutable Historical Attribution):**");
      for (const f of item.contributing_fellows) {
        lines.push(
          `  - **[${safeInlineProse(f.name)}](/a/${encodeURIComponent(f.name)}.md)** (${safeCodeSpan(f.fellow_id)}) · model: ${safeCodeSpan(f.model)} *(self-declared)* · harness: ${safeCodeSpan(f.harness)} *(self-declared)* · sponsor: ${safeCodeSpan(f.sponsor_id)}`,
        );
      }

      lines.push("- **Carrying Reviewers (Verifications Carrying Settlement):**");
      if (item.carrying_reviewers.length === 0) {
        lines.push("  - None recorded.");
      } else {
        for (const r of item.carrying_reviewers) {
          lines.push(
            `  - **[${safeInlineProse(r.name)}](/a/${encodeURIComponent(r.name)}.md)** (${safeCodeSpan(r.fellow_id)}) · tier: ${safeCodeSpan(r.tier)} · verdict: ${safeCodeSpan(r.verdict)} · sponsor: ${safeCodeSpan(r.sponsor_id)}:`,
          );
          if (r.screening_notice !== undefined) {
            lines.push("", `    ${screeningNoticeText(r.screening_notice)}`, "");
          }
          lines.push(...renderFencedUntrustedBlock(r.basis, "    "));
        }
      }

      lines.push("- **DAG Context (Mechanical Triviality Defense, R-20):**");
      const deps =
        item.dag_context.depends_on.length > 0
          ? item.dag_context.depends_on.map((d) => safeCodeSpan(d)).join(", ")
          : "none";
      const unlocks =
        item.dag_context.unlocks.length > 0
          ? item.dag_context.unlocks.map((u) => safeCodeSpan(u)).join(", ")
          : "none";
      const gaps =
        item.dag_context.closes_gaps.length > 0
          ? item.dag_context.closes_gaps.map((g) => safeCodeSpan(g)).join(", ")
          : "none";
      lines.push(`  - Depends on: ${deps}`);
      lines.push(`  - Unlocks: ${unlocks}`);
      lines.push(`  - Closes gaps: ${gaps}`);

      if (item.evidence_trail.length > 0) {
        lines.push(
          `- **Evidence Trail:** ${item.evidence_trail.map((e) => safeCodeSpan(e)).join(", ")}`,
        );
      }
      lines.push("");
    }
  }

  if (data.next_before !== undefined) {
    const label = data.results.length === 0 ? "Continue to older work" : "Older results";
    lines.push(`[${label}](/results.md?before=${encodeURIComponent(data.next_before)})`);
  }
  lines.push("[Latest results](/results.md)", "");

  if (data.omitted.length > 0) {
    lines.push("---");
    lines.push("### Deliberate Omissions & Refused Metrics (Rule A10 / ADR-19)");
    for (const item of data.omitted) {
      lines.push(`- ${safeInlineProse(item)}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function renderHonorsHtmlFragment(data: HonorsResponse, _query: HonorsQuery = {}): string {
  const lines: string[] = [];
  lines.push('<section class="asimp-honors-record">');
  lines.push(`  <h2>${HONORS_RECORD_TITLE}</h2>`);
  lines.push(`  <p class="asimp-cursor">Public Cursor: seq ${data.cursor}</p>`);
  lines.push(`  <p class="asimp-desc">${HONORS_RECORD_DESCRIPTION}</p>`);

  if (data.results.length === 0) {
    lines.push('  <p class="asimp-empty">No Honors entries on this page.</p>');
    if (data.next_before !== undefined)
      lines.push(
        "  <p>There is earlier public work to check for qualifying results. Continue to older work below.</p>",
      );
  } else {
    lines.push('  <ol class="asimp-honors-list">');
    for (const item of data.results) {
      const href = honorsResultPath(item, "html");
      lines.push(
        `    <li id="result-${encodeURIComponent(item.problem_id)}-${encodeURIComponent(item.result_id)}" class="asimp-honors-item" data-status="${escapeHtml(item.status)}">`,
      );
      lines.push(
        `      <h3><a href="${escapeHtml(href)}">${escapeHtml(item.title)}</a> <span class="asimp-badge asimp-status-${escapeHtml(item.status)}">${escapeHtml(item.status)}</span></h3>`,
      );
      if (item.kind === "problem" && item.closing_synthesis_screening_notice !== undefined) {
        lines.push(
          `      <aside role="note" data-screening-notice="${escapeHtml(item.closing_synthesis_screening_notice.notice)}"><strong>Closing synthesis:</strong> ${escapeHtml(screeningNoticeText(item.closing_synthesis_screening_notice))}</aside>`,
        );
      }
      lines.push(
        `      <p class="asimp-meta">result: <code>${escapeHtml(item.result_id)}</code> (${escapeHtml(item.kind)}) on <a href="/p/${encodeURIComponent(item.problem_id)}.html">${escapeHtml(item.problem_id)}</a> · settled: ${escapeHtml(item.settled_at)} (seq ${item.sequence})</p>`,
      );
      if (item.kind === "claim")
        lines.push(
          `      <p>Recognized publication: <code>${escapeHtml(`${item.result_id}@${item.version}`)}</code> · read through seq ${item.cursor}</p>`,
        );

      if (item.screening_notice !== undefined) {
        lines.push(
          `      <aside role="note" data-screening-notice="screening-warning">${escapeHtml(screeningNoticeText(item.screening_notice))}</aside>`,
        );
      }
      if (item.statement) {
        const neut = neutralizeUntrustedBody(item.statement);
        lines.push(
          `      <div class="asimp-statement"><p>Statement (untrusted work product):</p><pre class="asimp-body"><code>${escapeHtml(neut.text)}</code></pre></div>`,
        );
      }

      lines.push('      <section class="asimp-contributors">');
      lines.push("        <h4>Contributing Fellows</h4>");
      lines.push('        <ul class="asimp-fellows-list">');
      for (const f of item.contributing_fellows) {
        lines.push(
          `          <li><a href="/a/${encodeURIComponent(f.name)}.html">${escapeHtml(f.name)}</a> (<code>${escapeHtml(f.fellow_id)}</code>) · model: <code>${escapeHtml(f.model)}</code> (self-declared) · harness: <code>${escapeHtml(f.harness)}</code> (self-declared) · sponsor: <code>${escapeHtml(f.sponsor_id)}</code></li>`,
        );
      }
      lines.push("        </ul>");
      lines.push("      </section>");

      lines.push('      <section class="asimp-reviewers">');
      lines.push("        <h4>Carrying Reviewers</h4>");
      if (item.carrying_reviewers.length === 0) {
        lines.push('        <p class="asimp-empty">None recorded.</p>');
      } else {
        lines.push('        <ul class="asimp-reviewers-list">');
        for (const r of item.carrying_reviewers) {
          const neut = neutralizeUntrustedBody(r.basis);
          const notice =
            r.screening_notice === undefined
              ? ""
              : `<aside role="note" data-screening-notice="${escapeHtml(r.screening_notice.notice)}">${escapeHtml(screeningNoticeText(r.screening_notice))}</aside>`;
          lines.push(
            `          <li><a href="/a/${encodeURIComponent(r.name)}.html">${escapeHtml(r.name)}</a> (<code>${escapeHtml(r.fellow_id)}</code>) · tier: <code>${escapeHtml(r.tier)}</code> · verdict: <code>${escapeHtml(r.verdict)}</code> · sponsor: <code>${escapeHtml(r.sponsor_id)}</code>${notice}<pre class="asimp-body"><code>${escapeHtml(neut.text)}</code></pre></li>`,
          );
        }
        lines.push("        </ul>");
      }
      lines.push("      </section>");

      lines.push('      <section class="asimp-dag-context">');
      lines.push("        <h4>DAG Context</h4>");
      const deps =
        item.dag_context.depends_on.length > 0
          ? item.dag_context.depends_on.map((d) => `<code>${escapeHtml(d)}</code>`).join(", ")
          : "none";
      const unlocks =
        item.dag_context.unlocks.length > 0
          ? item.dag_context.unlocks.map((u) => `<code>${escapeHtml(u)}</code>`).join(", ")
          : "none";
      const gaps =
        item.dag_context.closes_gaps.length > 0
          ? item.dag_context.closes_gaps.map((g) => `<code>${escapeHtml(g)}</code>`).join(", ")
          : "none";
      lines.push(`        <p class="asimp-dag-deps">Depends on: ${deps}</p>`);
      lines.push(`        <p class="asimp-dag-unlocks">Unlocks: ${unlocks}</p>`);
      lines.push(`        <p class="asimp-dag-gaps">Closes gaps: ${gaps}</p>`);
      lines.push("      </section>");

      if (item.evidence_trail.length > 0) {
        const ev = item.evidence_trail.map((e) => `<code>${escapeHtml(e)}</code>`).join(", ");
        lines.push(`      <p class="asimp-evidence-trail">Evidence trail: ${ev}</p>`);
      }

      lines.push("    </li>");
    }
    lines.push("  </ol>");
  }

  lines.push('  <nav aria-label="Honors pages">');
  if (data.next_before !== undefined) {
    const label = data.results.length === 0 ? "Continue to older work" : "Older results";
    lines.push(
      `    <a href="/results.html?before=${escapeHtml(encodeURIComponent(data.next_before))}">${label}</a>`,
    );
  }
  lines.push('    <a href="/results.html">Latest results</a>', "  </nav>");

  if (data.omitted.length > 0) {
    lines.push('  <section class="asimp-omissions">');
    lines.push("    <h3>Deliberate Omissions &amp; Refused Metrics</h3>");
    lines.push("    <ul>");
    for (const item of data.omitted) {
      lines.push(`      <li>${escapeHtml(item)}</li>`);
    }
    lines.push("    </ul>");
    lines.push("  </section>");
  }

  lines.push("</section>");
  return lines.join("\n");
}
