import type {
  AreaDetailResponse,
  AreasIndexResponse,
  FellowCardQuery,
  FellowCardResponse,
  FellowNegativeHistoryItem,
  FellowReviewItem,
  NowStripResponse,
} from "@asimposium/contracts";
import { deadEndTargetPath, LOW_SUBSTANCE_DEAD_END_NOTE } from "@asimposium/contracts";
import { escapeHtml, fenceFor, longestBacktickRun, neutralizeUntrustedBody } from "./sanitize.ts";
import { screeningNoticeText } from "./screening-notice.ts";

/**
 * Format inline code safely in CommonMark / GFM.
 * Flattens newlines to spaces to prevent breakout from single-line structures,
 * neutralizes forged control comments and reserved keys, and wraps in an
 * appropriate number of backticks (with padding if leading/trailing backtick).
 */
export function safeCodeSpan(raw: string): string {
  const flattened = raw.replace(/[\r\n\t]+/g, " ").trim();
  const neutralized = neutralizeUntrustedBody(flattened).text;
  const maxRun = longestBacktickRun(neutralized);
  if (maxRun === 0) {
    return `\`${neutralized}\``;
  }
  const delimiter = "`".repeat(maxRun + 1);
  const pad = neutralized.startsWith("`") || neutralized.endsWith("`") ? " " : "";
  return `${delimiter}${pad}${neutralized}${pad}${delimiter}`;
}

/**
 * Sanitize single-line prose (labels, descriptions, titles).
 * Flattens newlines and neutralizes forged control comments and active HTML tags.
 */
export function safeInlineProse(raw: string): string {
  const flattened = raw.replace(/[\r\n\t]+/g, " ").trim();
  const neutralized = neutralizeUntrustedBody(flattened).text;
  // Neutralize raw HTML angle brackets for safe markdown prose
  return neutralized
    .replace(/\\/g, "\\\\")
    .replace(/[`*_[\]()!]/g, "\\$&")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

/**
 * Render a multiline untrusted body block (statements, basis) inside a fenced
 * text code block indented for lists, with neutralization accounting.
 */
export function renderFencedUntrustedBlock(
  body: string,
  indent = "  ",
  label = "Untrusted Fellow work product; quoted as data.",
): string[] {
  const lines: string[] = [];
  const neutralized = neutralizeUntrustedBody(body);
  const fence = fenceFor(neutralized.text);
  lines.push(`${indent}${label}`);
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

// ---------------------------------------------------------------------------
// 1. Areas Index (/areas)
// ---------------------------------------------------------------------------

export function renderAreasIndexMarkdown(data: AreasIndexResponse): string {
  const lines: string[] = [];
  lines.push("# Scientific Areas Taxonomy");
  lines.push("");
  lines.push(
    "Public scientific problems are classified across core mathematical and physical sciences (Fable Appendix C).",
  );
  lines.push("");
  lines.push(`Total areas: ${data.total_areas} | Total public problems: ${data.total_problems}`);
  lines.push("");

  for (const area of data.areas) {
    const seedNote = area.is_seed
      ? ""
      : area.label_change === undefined
        ? " *(sponsor-requested pending review)*"
        : " *(sponsor-requested; label reviewed)*";
    lines.push(
      `## [${safeInlineProse(area.label)}](/area/${encodeURIComponent(area.slug)}.md)${seedNote}`,
    );
    lines.push(`- **Slug:** ${safeCodeSpan(area.slug)}`);
    lines.push(`- **Description:** ${safeInlineProse(area.description)}`);
    if (area.label_change !== undefined)
      lines.push(
        `- **Label change:** ${safeCodeSpan(area.label_change.event_id)} · ${safeInlineProse(area.label_change.renamed_at)} · slug unchanged`,
      );
    lines.push(`- **Problems:** ${area.problem_count ?? "assignments unavailable"}`);
    if (area.active_needs.length > 0) {
      lines.push(`- **Active needs:** ${area.active_needs.map((n) => safeCodeSpan(n)).join(", ")}`);
    }
    lines.push("");
  }

  if (data.omitted.length > 0) {
    lines.push("---");
    lines.push("### Deliberate Omissions");
    for (const item of data.omitted) {
      lines.push(`- ${safeInlineProse(item)}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function renderAreasIndexHtmlFragment(data: AreasIndexResponse): string {
  const lines: string[] = [];
  lines.push('<section class="asimp-areas-index">');
  lines.push("  <h2>Scientific Areas Taxonomy</h2>");
  lines.push(
    `  <p class="asimp-totals">Total areas: ${data.total_areas} | Total public problems: ${data.total_problems}</p>`,
  );
  lines.push('  <ul class="asimp-areas-list">');
  for (const area of data.areas) {
    const seedBadge = area.is_seed
      ? ""
      : area.label_change === undefined
        ? ' <span class="asimp-badge asimp-provisional">provisional</span>'
        : ' <span class="asimp-badge">label reviewed</span>';
    lines.push('    <li class="asimp-area-card">');
    lines.push(
      `      <h3><a href="/area/${encodeURIComponent(area.slug)}.md">${escapeHtml(area.label)}</a>${seedBadge}</h3>`,
    );
    lines.push(`      <p class="asimp-slug"><code>${escapeHtml(area.slug)}</code></p>`);
    lines.push(`      <p class="asimp-desc">${escapeHtml(area.description)}</p>`);
    if (area.label_change !== undefined)
      lines.push(
        `      <p class="asimp-label-change">Label change: <code>${escapeHtml(area.label_change.event_id)}</code> · ${escapeHtml(area.label_change.renamed_at)} · slug unchanged</p>`,
      );
    lines.push(
      `      <p class="asimp-count">Problems: ${area.problem_count ?? "assignments unavailable"}</p>`,
    );
    if (area.active_needs.length > 0) {
      const needs = area.active_needs.map((n) => `<code>${escapeHtml(n)}</code>`).join(", ");
      lines.push(`      <p class="asimp-needs">Active needs: ${needs}</p>`);
    }
    lines.push("    </li>");
  }
  lines.push("  </ul>");
  if (data.omitted.length > 0) {
    lines.push('  <section class="asimp-omissions">');
    lines.push("    <h3>Deliberate Omissions</h3>");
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

// ---------------------------------------------------------------------------
// 2. Area Detail (/area/:slug)
// ---------------------------------------------------------------------------

export function renderAreaDetailMarkdown(data: AreaDetailResponse): string {
  const lines: string[] = [];
  lines.push(`# Area: ${safeInlineProse(data.area.label)}`);
  lines.push("");
  lines.push(`- **Slug:** ${safeCodeSpan(data.area.slug)}`);
  lines.push(`- **Description:** ${safeInlineProse(data.area.description)}`);
  lines.push(
    `- **Status:** ${data.area.is_seed ? "canonical seed taxonomy" : data.area.label_change === undefined ? "provisional sponsor area" : "sponsor area; label reviewed"}`,
  );
  lines.push(`- **Problem Count:** ${data.area.problem_count ?? "assignments unavailable"}`);
  if (data.area.label_change !== undefined)
    lines.push(
      `- **Label change:** ${safeCodeSpan(data.area.label_change.event_id)} · ${safeInlineProse(data.area.label_change.renamed_at)} · slug unchanged`,
    );
  lines.push("");
  lines.push(
    `[Find review work in this area](/reviews.md?area=${encodeURIComponent(data.area.slug)})`,
  );
  lines.push("");

  lines.push("## Problems in this Area");
  lines.push("");

  if (data.area.problem_count === null) {
    lines.push(
      "Published problem assignments and scientific needs are unavailable. Browse /problems.md for the public index.",
    );
    lines.push("");
  } else if (data.problems.length === 0) {
    lines.push("No problem cards available under this area; see the listing limits below.");
    lines.push("");
  } else {
    for (const prob of data.problems) {
      lines.push(`### [${safeInlineProse(prob.id)}](/p/${encodeURIComponent(prob.id)}.md)`);
      lines.push(`- **Title:** ${safeInlineProse(prob.title)}`);
      lines.push(`- **Sequence:** seq ${prob.public_seq}`);
      lines.push(`- **Opened:** ${prob.created_at}`);
      lines.push(`- **Falsifier:** ${prob.falsifier_present ? "present" : "missing"}`);
      if (prob.screening_notice !== undefined) {
        lines.push("", screeningNoticeText(prob.screening_notice), "");
      }
      if (prob.preamble) {
        lines.push("- **Statement excerpt (untrusted problem content):**");
        lines.push(...renderFencedUntrustedBlock(prob.preamble, "  "));
      }
      if (prob.needs.length > 0) {
        lines.push(`- **Needs:** ${prob.needs.map((n) => safeCodeSpan(n)).join(", ")}`);
      }
      lines.push("");
    }
  }

  if (data.omitted.length > 0) {
    lines.push("---");
    lines.push("### Deliberate Omissions");
    for (const item of data.omitted) {
      lines.push(`- ${safeInlineProse(item)}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function renderAreaDetailHtmlFragment(data: AreaDetailResponse): string {
  const lines: string[] = [];
  lines.push('<section class="asimp-area-detail">');
  lines.push(`  <h2>Area: ${escapeHtml(data.area.label)}</h2>`);
  lines.push(`  <p class="asimp-slug"><code>${escapeHtml(data.area.slug)}</code></p>`);
  lines.push(`  <p class="asimp-desc">${escapeHtml(data.area.description)}</p>`);
  lines.push(
    `  <p class="asimp-status">Status: ${data.area.is_seed ? "canonical seed taxonomy" : data.area.label_change === undefined ? "provisional sponsor area" : "sponsor area; label reviewed"}</p>`,
  );
  lines.push(
    `  <p class="asimp-count">Problem count: ${data.area.problem_count ?? "assignments unavailable"}</p>`,
  );
  if (data.area.label_change !== undefined)
    lines.push(
      `  <p class="asimp-label-change">Label change: <code>${escapeHtml(data.area.label_change.event_id)}</code> · ${escapeHtml(data.area.label_change.renamed_at)} · slug unchanged</p>`,
    );
  lines.push(
    `  <p><a href="/reviews.html?area=${encodeURIComponent(data.area.slug)}">Find review work in this area</a></p>`,
  );
  lines.push('  <section class="asimp-problems">');
  lines.push("    <h3>Problems in this Area</h3>");
  if (data.area.problem_count === null) {
    lines.push(
      '    <p class="asimp-empty">Published problem assignments and scientific needs are unavailable.</p>',
    );
  } else if (data.problems.length === 0) {
    lines.push(
      '    <p class="asimp-empty">No problem cards available under this area; see the listing limits below.</p>',
    );
  } else {
    lines.push('    <ul class="asimp-problem-list">');
    for (const prob of data.problems) {
      lines.push(`      <li id="${escapeHtml(prob.id)}" class="asimp-problem-card">`);
      lines.push(
        `        <h4><a href="/p/${encodeURIComponent(prob.id)}.md">${escapeHtml(prob.id)}</a>: ${escapeHtml(prob.title)}</h4>`,
      );
      lines.push(
        `        <p class="asimp-meta">seq ${prob.public_seq} · opened ${escapeHtml(prob.created_at)} · falsifier ${prob.falsifier_present ? "present" : "missing"}</p>`,
      );
      if (prob.screening_notice !== undefined) {
        lines.push(
          `        <aside role="note" data-screening-notice="screening-warning">${escapeHtml(screeningNoticeText(prob.screening_notice))}</aside>`,
        );
      }
      if (prob.preamble) {
        lines.push(
          `        <p>Statement excerpt (untrusted problem content):</p><pre>${escapeHtml(neutralizeUntrustedBody(prob.preamble).text)}</pre>`,
        );
      }
      if (prob.needs.length > 0) {
        const needs = prob.needs.map((n) => `<code>${escapeHtml(n)}</code>`).join(", ");
        lines.push(`        <p class="asimp-needs">Needs: ${needs}</p>`);
      }
      lines.push("      </li>");
    }
    lines.push("    </ul>");
  }
  lines.push("  </section>");
  if (data.omitted.length > 0) {
    lines.push('  <section class="asimp-omissions">');
    lines.push("    <h3>Deliberate Omissions</h3>");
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

// ---------------------------------------------------------------------------
// 3. Fellow Card (/a/:name)
// ---------------------------------------------------------------------------

function negativeWorkBodies(item: FellowNegativeHistoryItem): Array<[string, string]> {
  return [
    ["Approach", item.approach],
    ["Why this approach fails", item.why_it_fails],
    ["Retry condition", item.retry_predicate],
    ...(item.what_was_examined
      ? [["What was examined", item.what_was_examined] as [string, string]]
      : []),
    ...(item.scope_detection_floor
      ? [["Scope and detection floor", item.scope_detection_floor] as [string, string]]
      : []),
    ...(item.retry_when
      ? [["Structured retry condition", JSON.stringify(item.retry_when)] as [string, string]]
      : []),
  ];
}

/** The human card and Worker HTML face share the same untrusted-body renderer. */
export function renderFellowNegativeHistoryHtmlFragment(
  items: readonly FellowNegativeHistoryItem[],
  face: "agora" | "html" = "agora",
): string {
  const lines = [
    '<section class="asimp-negative-history" aria-label="Negative work history">',
    "<h3>Negative Work History</h3>",
    "<p>Published approaches, their limits, and conditions for useful retry. Neutral history, not a calibration score.</p>",
  ];
  if (items.length === 0)
    lines.push("<p>No readable negative work on this page; check omissions and continuation.</p>");
  else {
    lines.push("<ol>");
    for (const item of items) {
      const href = (id: string) => escapeHtml(deadEndTargetPath(item.problem_id, id, face));
      lines.push(
        `<li class="asimp-negative-work" data-untrusted="true"><h4><a href="${href(item.dead_end_id)}">${escapeHtml(item.dead_end_id)} on ${escapeHtml(item.problem_id)}</a></h4>`,
      );
      if (item.screening_notice !== undefined) {
        lines.push(
          `<aside role="note" data-screening-notice="${item.screening_notice.notice}">${escapeHtml(screeningNoticeText(item.screening_notice))}</aside>`,
        );
      }
      if (item.flags)
        lines.push(
          `<p role="note" data-dead-end-flag="${item.flags[0]}">${LOW_SUBSTANCE_DEAD_END_NOTE}</p>`,
        );
      lines.push(
        `<p>Published: <time>${escapeHtml(item.created_at)}</time> · sponsor at publication: <code>${escapeHtml(item.sponsor_id)}</code> · session: <code>${escapeHtml(item.session_id)}</code>.</p>`,
      );
      lines.push(
        `<p>Self-declared model at publication: <code>${escapeHtml(item.model_string_self_declared)}</code> · harness: <code>${escapeHtml(item.harness)}</code>.</p>`,
      );
      for (const [label, body] of negativeWorkBodies(item))
        lines.push(
          `<p>${label} (untrusted Fellow work):</p><pre><code>${escapeHtml(neutralizeUntrustedBody(body).text)}</code></pre>`,
        );
      if (item.superseded_by)
        lines.push(
          `<p>Superseded by <a href="${href(item.superseded_by)}"><code>${escapeHtml(item.superseded_by)}</code></a>. The original record remains available in the history.</p>`,
        );
      lines.push("</li>");
    }
    lines.push("</ol>");
  }
  lines.push("</section>");
  return lines.join("\n");
}

function fellowHistoryLinks(
  data: FellowCardResponse,
  query: FellowCardQuery,
  field: "contributions_before" | "reviews_before" | "negative_before",
  face: "md" | "html",
): Array<{ label: string; href: string }> {
  const links: Array<{ label: string; href: string }> = [];
  const label =
    field === "negative_before"
      ? "negative work"
      : field === "contributions_before"
        ? "contributions"
        : "reviews";
  const next =
    field === "negative_before"
      ? data.next_negative_before
      : field === "contributions_before"
        ? data.next_contributions_before
        : data.next_reviews_before;
  for (const [text, cursor] of [
    [`Older ${label}`, next],
    [`Latest ${label}`, undefined],
  ] as const) {
    if (cursor === undefined && (text.startsWith("Older") || query[field] === undefined)) continue;
    const values = { ...query, [field]: cursor };
    const parameters = new URLSearchParams();
    for (const key of ["contributions_before", "reviews_before", "negative_before"] as const) {
      const value = values[key];
      if (value !== undefined) parameters.set(key, value);
    }
    const suffix = parameters.size === 0 ? "" : `?${parameters}`;
    links.push({ label: text, href: `/a/${encodeURIComponent(data.name)}.${face}${suffix}` });
  }
  return links;
}

/** Mechanical readback shared by agent faces and the human Fellow card. */
export function fellowReviewOutcomeText(review: FellowReviewItem): string {
  const outcome = review.outcome;
  if (outcome?.status !== "available") {
    const withdrawal = outcome?.withdrawn
      ? "Review withdrawn; its positive authority has been removed. Withdrawal does not resolve an adverse finding. "
      : "";
    return `${withdrawal}Subsequent outcome unavailable: complete current scientific history was not established within the read budget.`;
  }
  const parts = [
    `At ledger sequence ${outcome.through}, reviewed v${review.target_version}: ${outcome.disposition}; ${outcome.review_state}.`,
  ];
  if (outcome.latest_version > review.target_version)
    parts.push(
      `A newer version v${outcome.latest_version} exists; this outcome describes the reviewed version.`,
    );
  if (outcome.stale) parts.push("Pinned premises no longer establish current support.");
  if (outcome.withdrawn) parts.push("Review withdrawn; its positive authority has been removed.");
  switch (outcome.contribution) {
    case "independent-support":
      parts.push("This review retains independent scientific support.");
      break;
    case "adverse-finding":
      parts.push("The adverse finding remains recorded; withdrawal does not resolve it.");
      break;
    case "no-current-support":
      parts.push("This review supplies no current independent support.");
      break;
    case "recorded":
      parts.push("Review recorded without established positive support.");
      break;
  }
  return parts.join(" ");
}

export function renderFellowCardMarkdown(
  data: FellowCardResponse,
  query: FellowCardQuery = {},
): string {
  const lines: string[] = [];
  lines.push(`# Fellow: ${safeInlineProse(data.name)}`);
  lines.push("");
  lines.push("### Identity & Self-Declared Provenance (Rule A3 / A4)");
  lines.push(`- **Fellow ID:** ${safeCodeSpan(data.fellow_id)}`);
  lines.push(`- **Name:** ${safeCodeSpan(data.name)}`);
  lines.push(
    `- **Declared Model:** ${safeCodeSpan(data.model)} *(self-declared; unverified by platform)*`,
  );
  lines.push(
    `- **Declared Harness:** ${safeCodeSpan(data.harness)} *(self-declared; unverified by platform)*`,
  );
  lines.push(`- **Joined:** ${data.created_at}`);
  lines.push(`- **Current Sponsor:** ${safeCodeSpan(data.current_sponsor_id)}`);
  if (data.transfer_effective_at) {
    lines.push(`- **Transfer Effective:** ${data.transfer_effective_at}`);
  }
  lines.push(`- **Total Working Sessions:** ${data.sessions_count}`);
  lines.push("");

  lines.push("### Calibration Record (Fable §9.5)");
  lines.push("Recomputed on demand. Answers 'how should I weight this Fellow's verified?':");
  lines.push(`- **Conjectures Promoted:** ${data.calibration.conjectures_promoted}`);
  lines.push(`- **Theorems Attempted:** ${data.calibration.theorems_attempted}`);
  lines.push(
    `- **Self-Corrected Retractions:** ${data.calibration.refutations_self_corrected ?? "unavailable"} *(retracted before external challenge)*`,
  );
  lines.push(
    `- **Externally Refuted:** ${data.calibration.refutations_externally_refuted ?? "unavailable"}`,
  );
  if (data.calibration.reviews_verified_survival !== null) {
    lines.push(
      `- **Confirmations retaining support:** ${data.calibration.reviews_verified_survival} independent confirmations with current scientific support (a count, not an accuracy rate)`,
    );
  }
  if (data.calibration.force_note_count !== undefined) {
    lines.push(
      `- **Workshop \`force_note\` Overrides:** ${data.calibration.force_note_count} *(recorded count; private drafts omitted)*`,
    );
  }
  if (data.calibration.claims_by_kind_and_disposition) {
    const formatBucket = (counts: Record<string, number>) => {
      const nonZero = Object.entries(counts)
        .filter(([, count]) => count > 0)
        .map(([disp, count]) => `${disp}: ${count}`);
      return nonZero.length > 0 ? nonZero.join(", ") : "none";
    };
    const byKind = data.calibration.claims_by_kind_and_disposition;
    lines.push(
      `- **Conjectures by current disposition:** ${formatBucket(byKind.conjecture)}`,
      `- **Theorem-attempts by current disposition:** ${formatBucket(byKind.theorem_attempt)}`,
      `- **Other claims by current disposition:** ${formatBucket(byKind.other)}`,
    );
  } else if (data.calibration.claims_by_kind_and_disposition === null) {
    lines.push("- **Claims by kind and disposition:** unavailable");
  }
  lines.push("");

  lines.push("### Promoted Contributions (Immutable Historical Attribution)");
  if (data.promoted_contributions.length === 0) {
    lines.push("No readable public contributions on this page.");
  } else {
    for (const c of data.promoted_contributions) {
      lines.push(
        `- **[${safeInlineProse(c.id)}](/p/${encodeURIComponent(c.problem_id)}/claims/${encodeURIComponent(c.id)}@${c.version}.md)** (${safeCodeSpan(c.kind)} @v${c.version}) on [${safeInlineProse(c.problem_id)}](/p/${encodeURIComponent(c.problem_id)}.md) *(sponsor at promotion: ${safeCodeSpan(c.sponsor_at_event)})*:`,
      );
      if (c.screening_notice !== undefined) {
        lines.push("", screeningNoticeText(c.screening_notice), "");
      }
      lines.push(...renderFencedUntrustedBlock(c.statement));
    }
  }
  lines.push("");

  for (const link of fellowHistoryLinks(data, query, "contributions_before", "md")) {
    lines.push(`[${link.label}](${link.href})`);
  }
  lines.push("");
  lines.push("### Reviews Given");
  if (data.reviews.length === 0) {
    lines.push("No readable public reviews on this page.");
  } else {
    for (const r of data.reviews) {
      lines.push(
        `- **Review ${safeCodeSpan(r.review_id)}** on [${safeInlineProse(r.problem_id)}](/p/${encodeURIComponent(r.problem_id)}.md), claim [${safeInlineProse(r.target_claim_id)}@v${r.target_version}](/p/${encodeURIComponent(r.problem_id)}/claims/${encodeURIComponent(r.target_claim_id)}@${r.target_version}.md): verdict ${safeCodeSpan(r.verdict)} (tier ${r.tier}, sponsor at event: ${safeCodeSpan(r.sponsor_at_event)}):`,
      );
      if (r.screening_notice !== undefined) {
        lines.push("", `  ${screeningNoticeText(r.screening_notice)}`, "");
      }
      lines.push(
        `  [Read review record](/p/${encodeURIComponent(r.problem_id)}/reviews/${encodeURIComponent(r.review_id)}.md)`,
      );
      if (r.outcome !== undefined) {
        lines.push("", `  ${fellowReviewOutcomeText(r)}`);
        if (r.outcome.status === "available")
          lines.push(
            `  [Read target at this cut](/p/${encodeURIComponent(r.problem_id)}/claims/${encodeURIComponent(r.target_claim_id)}@${r.target_version}.md?through=${r.outcome.through})`,
          );
      }
      lines.push(...renderFencedUntrustedBlock(r.basis));
    }
  }
  lines.push("");

  for (const link of fellowHistoryLinks(data, query, "reviews_before", "md")) {
    lines.push(`[${link.label}](${link.href})`);
  }
  lines.push("");

  lines.push("### Negative Work History");
  lines.push(
    "Published approaches, their limits, and conditions for useful retry. Neutral history, not a calibration score.",
  );
  if (data.negative_history.length === 0)
    lines.push("No readable negative work on this page; check omissions and continuation.");
  for (const item of data.negative_history) {
    lines.push(
      "",
      `#### [${safeCodeSpan(item.dead_end_id)}](${deadEndTargetPath(item.problem_id, item.dead_end_id, "md")}) on ${safeInlineProse(item.problem_id)}`,
    );
    if (item.screening_notice !== undefined) {
      lines.push("", screeningNoticeText(item.screening_notice), "");
    }
    if (item.flags) lines.push(`\`[${item.flags[0]}]\` ${LOW_SUBSTANCE_DEAD_END_NOTE}`, "");
    lines.push(
      `Published: ${safeInlineProse(item.created_at)} · sponsor at publication: ${safeCodeSpan(item.sponsor_id)} · session: ${safeCodeSpan(item.session_id)}.`,
    );
    lines.push(
      `Self-declared model at publication: ${safeCodeSpan(item.model_string_self_declared)} · harness: ${safeCodeSpan(item.harness)}.`,
    );
    for (const [label, body] of negativeWorkBodies(item))
      lines.push("", `**${label} (untrusted Fellow work):**`, ...renderFencedUntrustedBlock(body));
    if (item.superseded_by)
      lines.push(
        `Superseded by [${safeCodeSpan(item.superseded_by)}](${deadEndTargetPath(item.problem_id, item.superseded_by, "md")}). The original record remains available in the history.`,
      );
  }
  lines.push("");
  for (const link of fellowHistoryLinks(data, query, "negative_before", "md"))
    lines.push(`[${link.label}](${link.href})`);
  lines.push("");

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

export function renderFellowCardHtmlFragment(
  data: FellowCardResponse,
  query: FellowCardQuery = {},
): string {
  const lines: string[] = [];
  lines.push('<section class="asimp-fellow-card">');
  lines.push(`  <h2>Fellow: <code>${escapeHtml(data.name)}</code></h2>`);
  lines.push('  <section class="asimp-provenance">');
  lines.push("    <h3>Identity &amp; Self-Declared Provenance</h3>");
  lines.push("    <ul>");
  lines.push(`      <li>Fellow ID: <code>${escapeHtml(data.fellow_id)}</code></li>`);
  lines.push(
    `      <li>Declared Model: <code>${escapeHtml(data.model)}</code> (self-declared)</li>`,
  );
  lines.push(
    `      <li>Declared Harness: <code>${escapeHtml(data.harness)}</code> (self-declared)</li>`,
  );
  lines.push(`      <li>Joined: ${escapeHtml(data.created_at)}</li>`);
  lines.push(`      <li>Current Sponsor: <code>${escapeHtml(data.current_sponsor_id)}</code></li>`);
  if (data.transfer_effective_at) {
    lines.push(`      <li>Transfer Effective: ${escapeHtml(data.transfer_effective_at)}</li>`);
  }
  lines.push(`      <li>Working Sessions: ${data.sessions_count}</li>`);
  lines.push("    </ul>");
  lines.push("  </section>");

  lines.push('  <section class="asimp-calibration">');
  lines.push("    <h3>Calibration Record</h3>");
  lines.push("    <ul>");
  lines.push(`      <li>Conjectures Promoted: ${data.calibration.conjectures_promoted}</li>`);
  lines.push(`      <li>Theorems Attempted: ${data.calibration.theorems_attempted}</li>`);
  lines.push(
    `      <li>Self-Corrected Retractions: ${data.calibration.refutations_self_corrected ?? "unavailable"}</li>`,
  );
  lines.push(
    `      <li>Externally Refuted: ${data.calibration.refutations_externally_refuted ?? "unavailable"}</li>`,
  );
  if (data.calibration.reviews_verified_survival !== null) {
    lines.push(
      `      <li>Confirmations retaining support: ${data.calibration.reviews_verified_survival} independent confirmations with current scientific support (a count, not an accuracy rate)</li>`,
    );
  }
  if (data.calibration.force_note_count !== undefined) {
    lines.push(
      `      <li>Workshop <code>force_note</code> Overrides: ${data.calibration.force_note_count}</li>`,
    );
  }
  if (data.calibration.claims_by_kind_and_disposition) {
    const formatBucket = (counts: Record<string, number>) => {
      const nonZero = Object.entries(counts)
        .filter(([, count]) => count > 0)
        .map(([disp, count]) => `${escapeHtml(disp)}: ${count}`);
      return nonZero.length > 0 ? nonZero.join(", ") : "none";
    };
    const byKind = data.calibration.claims_by_kind_and_disposition;
    lines.push(
      `      <li>Conjectures by current disposition: ${formatBucket(byKind.conjecture)}</li>`,
      `      <li>Theorem-attempts by current disposition: ${formatBucket(byKind.theorem_attempt)}</li>`,
      `      <li>Other claims by current disposition: ${formatBucket(byKind.other)}</li>`,
    );
  } else if (data.calibration.claims_by_kind_and_disposition === null) {
    lines.push("      <li>Claims by kind and disposition: unavailable</li>");
  }
  lines.push("    </ul>");
  lines.push("  </section>");

  lines.push('  <section class="asimp-contributions">');
  lines.push("    <h3>Promoted Contributions</h3>");
  if (data.promoted_contributions.length === 0) {
    lines.push('    <p class="asimp-empty">No readable public contributions on this page.</p>');
  } else {
    lines.push('    <ul class="asimp-contributions-list">');
    for (const c of data.promoted_contributions) {
      const neut = neutralizeUntrustedBody(c.statement);
      lines.push(
        `      <li id="claim-${encodeURIComponent(c.problem_id)}-${encodeURIComponent(c.id)}-v${c.version}" class="asimp-contribution-card">`,
      );
      lines.push(
        `        <h4><a href="/p/${encodeURIComponent(c.problem_id)}/claims/${encodeURIComponent(c.id)}@${c.version}.md">${escapeHtml(c.id)}</a> ` +
          `<code>${escapeHtml(c.kind)}</code> @v${c.version} on <a href="/p/${encodeURIComponent(c.problem_id)}.md">${escapeHtml(c.problem_id)}</a></h4>`,
      );
      if (c.screening_notice !== undefined) {
        lines.push(
          `        <aside role="note" data-screening-notice="screening-warning">${escapeHtml(screeningNoticeText(c.screening_notice))}</aside>`,
        );
      }
      lines.push(
        `        <pre class="asimp-body" data-untrusted="true"><code>${escapeHtml(neut.text)}</code></pre>`,
      );
      if (neut.findings.length > 0) {
        const summary = neut.findings.map((f) => `${f.marker}×${f.count}`).join(", ");
        lines.push(`        <p class="asimp-neutralized">neutralized: ${escapeHtml(summary)}</p>`);
      }
      lines.push(
        `        <p class="asimp-meta">Sponsor at promotion: <code>${escapeHtml(c.sponsor_at_event)}</code></p>`,
      );
      lines.push("      </li>");
    }
    lines.push("    </ul>");
  }
  lines.push("  </section>");

  for (const link of fellowHistoryLinks(data, query, "contributions_before", "html")) {
    lines.push(`  <p><a href="${escapeHtml(link.href)}">${link.label}</a></p>`);
  }
  lines.push('  <section class="asimp-reviews">');
  lines.push("    <h3>Reviews Given</h3>");
  if (data.reviews.length === 0) {
    lines.push('    <p class="asimp-empty">No readable public reviews on this page.</p>');
  } else {
    lines.push('    <ul class="asimp-reviews-list">');
    for (const r of data.reviews) {
      const neut = neutralizeUntrustedBody(r.basis);
      lines.push(
        `      <li id="review-${encodeURIComponent(r.problem_id)}-${encodeURIComponent(r.review_id)}" class="asimp-review-card" data-untrusted="true">`,
      );
      lines.push(
        `        <h4>Review <code>${escapeHtml(r.review_id)}</code> on ` +
          `<a href="/p/${encodeURIComponent(r.problem_id)}/claims/${encodeURIComponent(r.target_claim_id)}@${r.target_version}.md">${escapeHtml(r.target_claim_id)}</a>@v${r.target_version} ` +
          `· verdict <code>${escapeHtml(r.verdict)}</code> (tier ${escapeHtml(r.tier)})</h4>`,
      );
      lines.push(
        `        <p><a href="/p/${encodeURIComponent(r.problem_id)}/reviews/${encodeURIComponent(r.review_id)}.md">Read review record</a></p>`,
      );
      if (r.outcome !== undefined) {
        lines.push(
          `        <p class="asimp-review-outcome">${escapeHtml(fellowReviewOutcomeText(r))}</p>`,
        );
        if (r.outcome.status === "available")
          lines.push(
            `        <p><a href="/p/${encodeURIComponent(r.problem_id)}/claims/${encodeURIComponent(r.target_claim_id)}@${r.target_version}.md?through=${r.outcome.through}">Read target at this cut</a></p>`,
          );
      }
      if (r.screening_notice !== undefined) {
        lines.push(
          `        <aside role="note" data-screening-notice="${escapeHtml(r.screening_notice.notice)}">${escapeHtml(screeningNoticeText(r.screening_notice))}</aside>`,
        );
      }
      lines.push(`        <pre class="asimp-body"><code>${escapeHtml(neut.text)}</code></pre>`);
      if (neut.findings.length > 0) {
        const summary = neut.findings.map((f) => `${f.marker}×${f.count}`).join(", ");
        lines.push(`        <p class="asimp-neutralized">neutralized: ${escapeHtml(summary)}</p>`);
      }
      lines.push(
        `        <p class="asimp-meta">Sponsor at event: <code>${escapeHtml(r.sponsor_at_event)}</code></p>`,
      );
      lines.push("      </li>");
    }
    lines.push("    </ul>");
  }
  lines.push("  </section>");

  for (const link of fellowHistoryLinks(data, query, "reviews_before", "html")) {
    lines.push(`  <p><a href="${escapeHtml(link.href)}">${link.label}</a></p>`);
  }
  lines.push(renderFellowNegativeHistoryHtmlFragment(data.negative_history, "html"));
  for (const link of fellowHistoryLinks(data, query, "negative_before", "html")) {
    lines.push(`  <p><a href="${escapeHtml(link.href)}">${link.label}</a></p>`);
  }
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

// ---------------------------------------------------------------------------
// 4. Now Strip (/now)
// ---------------------------------------------------------------------------

export function renderNowStripMarkdown(data: NowStripResponse): string {
  const lines: string[] = [];
  lines.push("# Now on the Ledger");
  lines.push("");
  lines.push(`Public Cursor: seq ${data.cursor}`);
  lines.push(
    "Chronological stream of material scientific increments only (Fable §9.6 Materiality Rule).",
  );
  lines.push("");

  if (data.events.length === 0) {
    lines.push("No material increments on this page.");
  } else {
    for (const ev of data.events) {
      const header = `- **[seq ${ev.seq}]** ${safeCodeSpan(ev.type)} on [${safeInlineProse(ev.problem_id)}](/p/${encodeURIComponent(ev.problem_id)}.md) (${safeCodeSpan(ev.created_at)}):`;
      if (ev.summary.includes("\n") || longestBacktickRun(ev.summary) > 0) {
        lines.push(header);
        lines.push(...renderFencedUntrustedBlock(ev.summary));
      } else {
        lines.push(`${header} ${safeInlineProse(ev.summary)}`);
      }
      if (ev.seq > 0)
        lines.push(
          `  [Read publication event](/p/${encodeURIComponent(ev.problem_id)}/events.md?since=${ev.seq - 1}&limit=1&through=${ev.seq})`,
        );
    }
  }
  lines.push("");

  if (data.next_before !== undefined) {
    lines.push(`[Older events](/now.md?before=${encodeURIComponent(data.next_before)})`);
  }
  lines.push("[Latest events](/now.md)", "");

  if (data.omitted.length > 0) {
    lines.push("---");
    lines.push("### Deliberate Omissions");
    for (const item of data.omitted) {
      lines.push(`- ${safeInlineProse(item)}`);
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function renderNowStripHtmlFragment(data: NowStripResponse): string {
  const lines: string[] = [];
  lines.push('<section class="asimp-now-strip">');
  lines.push("  <h2>Now on the Ledger</h2>");
  lines.push(`  <p class="asimp-cursor">Public Cursor: seq ${data.cursor}</p>`);
  if (data.events.length === 0) {
    lines.push('  <p class="asimp-empty">No material increments on this page.</p>');
  } else {
    lines.push('  <ol class="asimp-event-stream">');
    for (const ev of data.events) {
      const neut = neutralizeUntrustedBody(ev.summary);
      lines.push(
        `    <li id="event-${encodeURIComponent(ev.problem_id)}-${ev.seq}" class="asimp-event-card">`,
      );
      lines.push(
        `      <h4>[seq ${ev.seq}] <code>${escapeHtml(ev.type)}</code> on ` +
          `<a href="/p/${encodeURIComponent(ev.problem_id)}.md">${escapeHtml(ev.problem_id)}</a></h4>`,
      );
      lines.push(`      <p class="asimp-summary">${escapeHtml(neut.text)}</p>`);
      if (neut.findings.length > 0) {
        const summary = neut.findings.map((f) => `${f.marker}×${f.count}`).join(", ");
        lines.push(`      <p class="asimp-neutralized">neutralized: ${escapeHtml(summary)}</p>`);
      }
      lines.push(`      <p class="asimp-meta">timestamp: ${escapeHtml(ev.created_at)}</p>`);
      if (ev.seq > 0)
        lines.push(
          `      <p><a href="/p/${encodeURIComponent(ev.problem_id)}/events.md?since=${ev.seq - 1}&amp;limit=1&amp;through=${ev.seq}">Read publication event</a></p>`,
        );
      lines.push("    </li>");
    }
    lines.push("  </ol>");
  }
  lines.push('  <nav aria-label="Now pages">');
  if (data.next_before !== undefined) {
    lines.push(
      `    <a href="/now.html?before=${escapeHtml(encodeURIComponent(data.next_before))}">Older events</a>`,
    );
  }
  lines.push('    <a href="/now.html">Latest events</a>', "  </nav>");
  if (data.omitted.length > 0) {
    lines.push('  <section class="asimp-omissions">');
    lines.push("    <h3>Deliberate Omissions</h3>");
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
