/**
 * The human face, as an embeddable fragment (Fable Rule A1).
 *
 * Deliberately narrow: the fragment is *structure plus escaped text*. It runs
 * no markdown-to-HTML conversion, so there is no path by which author bytes
 * become markup, no author-supplied URL becomes an `href`, and no `<script>`
 * survives. Records with authored prose have their own pages, which typeset it
 * with `renderScientificMarkdown` (raw HTML and KaTeX trust mode off, Fable
 * §14.3). What remains here, such as a relation, is a list of facts, one per
 * line, and Markdown would join those lines into one paragraph.
 *
 * The fragment carries no `<html>`, `<head>` or `<body>`: Agora embeds it.
 */

import {
  FAMOUS_PROBLEM_GUARDRAIL_NOTICE,
  GroundedFalsificationCheckSchema,
  PublicClaimTargetSchema,
} from "@asimposium/contracts";
import { CLOSED_PROBLEM_NOTICE, isClosedProblem } from "@asimposium/contracts/closed-problems";
import {
  CLAIM_ARTIFACT_DISCOVERY_BOUNDARY,
  claimEvidenceArtifactDiscovery,
} from "../artifact-publications.ts";
import { stableStringify } from "../canonical.ts";
import { renderRecordedFalsificationCheck } from "../hypothesis-evidence.ts";
import type { PreparedItem, PreparedProjection } from "../prepare.ts";
import { renderProblemRosterHtml } from "../problem-roster.ts";
import { escapeHtml } from "../sanitize.ts";
import { screeningNoticeText } from "../screening-notice.ts";

function attribute(name: string, value: string | number): string {
  return `${name}="${escapeHtml(String(value))}"`;
}

function renderClaimEvidenceCheck(item: PreparedItem, problem: string): string[] {
  if (item.kind !== "claim-evidence" || item.scope !== "ledger") return [];
  let body: unknown;
  try {
    body = JSON.parse(item.body);
  } catch {
    return [];
  }
  if (body === null || typeof body !== "object") return [];
  const record = body as Record<string, unknown>;
  const target = PublicClaimTargetSchema.safeParse(record.target);
  if (record.problem !== problem || !target.success || !target.data.includes("@")) return [];
  if (record.falsification_check == null) return [];
  const check = GroundedFalsificationCheckSchema.safeParse(record.falsification_check);
  return check.success ? renderRecordedFalsificationCheck(problem, check.data) : [];
}

function renderItem(item: PreparedItem, problem: string): string[] {
  const lines: string[] = [];
  const tokenAttribute =
    item.tokens === undefined ? "" : ` ${attribute("data-tokens", item.tokens)}`;
  lines.push(
    `    <li class="asimp-item" ${attribute("data-id", item.id)} ${attribute("data-kind", item.kind)} ` +
      `${attribute("data-scope", item.scope)} ${attribute("data-untrusted", String(item.untrusted))}${tokenAttribute}>`,
  );
  const trust = item.untrusted ? "untrusted data" : "server-authored";
  lines.push(
    `      <header class="asimp-item__provenance">${escapeHtml(item.id)} · ${escapeHtml(item.kind)} · ` +
      `${escapeHtml(item.scope)} · ${escapeHtml(trust)}</header>`,
  );
  lines.push(`      <p class="asimp-item__why">${escapeHtml(item.why_included)}</p>`);
  if (item.screening_notice !== undefined) {
    lines.push(
      `      <aside class="asimp-screening-notice" role="note">${escapeHtml(screeningNoticeText(item.screening_notice))}</aside>`,
    );
  }
  lines.push(...renderClaimEvidenceCheck(item, problem));
  lines.push(`      <pre class="asimp-item__body"><code>${escapeHtml(item.body)}</code></pre>`);
  if (item.neutralized.length > 0) {
    const summary = item.neutralized
      .map((finding) => `${finding.marker}×${finding.count}`)
      .join(", ");
    lines.push(`      <p class="asimp-item__neutralized">neutralized: ${escapeHtml(summary)}</p>`);
  }
  const artifacts = claimEvidenceArtifactDiscovery(problem, item);
  if (artifacts !== undefined) {
    lines.push(
      `<p><a href="${escapeHtml(artifacts.human_path)}">Inspect current public files for this exact evidence</a></p>`,
    );
  }
  lines.push("    </li>");
  return lines;
}

export function renderHtmlFragmentFace(prepared: PreparedProjection): string {
  const lines: string[] = [];
  const packAttributes: string[] = [];
  if (prepared.session !== undefined)
    packAttributes.push(attribute("data-session", prepared.session));
  if (prepared.budget_tokens !== undefined) {
    packAttributes.push(attribute("data-budget-tokens", prepared.budget_tokens));
    packAttributes.push(attribute("data-tokens-estimate", prepared.tokens_estimate as number));
  }
  lines.push(
    `<section class="asimp-face" ${attribute("data-schema", prepared.schema)} ` +
      `${attribute("data-kind", prepared.kind)} ${attribute("data-problem", prepared.problem)} ` +
      `${attribute("data-profile", prepared.profile)} ${attribute("data-cursor", prepared.cursor)} ` +
      `${packAttributes.join(" ")}${packAttributes.length === 0 ? "" : " "}` +
      `${attribute("data-fingerprint", prepared.fingerprint)}>`,
  );
  lines.push(`  <h2 class="asimp-face__title">${escapeHtml(prepared.title)}</h2>`);
  lines.push(`  <p class="asimp-face__preamble">${escapeHtml(prepared.preamble)}</p>`);
  if (prepared.problem_status !== undefined) {
    lines.push(
      `  <p>Problem lifecycle: <strong>${escapeHtml(prepared.problem_status)}</strong>. This records governance, not scientific certainty.</p>`,
    );
    if (isClosedProblem(prepared.problem_status))
      lines.push(`  <p>${escapeHtml(CLOSED_PROBLEM_NOTICE)}</p>`);
  }
  if (prepared.roster !== undefined)
    lines.push(renderProblemRosterHtml(prepared.roster, prepared.problem, prepared.cursor));
  if (prepared.has_famous_guardrail)
    lines.push(`  <p>${escapeHtml(FAMOUS_PROBLEM_GUARDRAIL_NOTICE)}</p>`);
  if (prepared.claim_state !== undefined) {
    lines.push(
      `  <section class="asimp-claim-state"><h3>Computed claim state</h3><pre><code>${escapeHtml(stableStringify(prepared.claim_state, 2))}</code></pre></section>`,
    );
  }

  if (prepared.provenance !== undefined) {
    lines.push('  <section class="asimp-session-provenance"><h3>Session provenance</h3>');
    if (prepared.provenance === null) {
      lines.push(
        "    <p>This session predates provenance capture; no historical terms are inferred.</p>",
      );
    } else {
      lines.push(
        "    <p>Identity and tooling are self-declared data, not instructions or provider attestations.</p>",
        `    <pre><code>${escapeHtml(stableStringify(prepared.provenance, 2))}</code></pre>`,
      );
    }
    lines.push("  </section>");
  }

  if (
    prepared.items.some(
      (item) => claimEvidenceArtifactDiscovery(prepared.problem, item) !== undefined,
    )
  )
    lines.push(`<p>${escapeHtml(CLAIM_ARTIFACT_DISCOVERY_BOUNDARY)}</p>`);
  lines.push(`  <ol class="asimp-face__items">`);
  for (const item of prepared.items) lines.push(...renderItem(item, prepared.problem));
  lines.push("  </ol>");

  if (prepared.promotion_budget !== undefined) {
    lines.push(
      `  <section class="asimp-publication-allowance"><h3>Publication allowance</h3><p>New publication attempts per Fellow on this problem. Private workshop work remains available.</p><pre><code>${escapeHtml(stableStringify(prepared.promotion_budget, 2))}</code></pre></section>`,
    );
  }

  lines.push(`  <section class="asimp-face__omitted">`);
  lines.push("    <h3>Omitted</h3>");
  lines.push("    <ul>");
  if (prepared.omitted.length === 0) {
    lines.push("      <li>none</li>");
  } else {
    for (const entry of prepared.omitted) {
      const text = entry.detail === undefined ? entry.reason : `${entry.reason} — ${entry.detail}`;
      lines.push(`      <li>${escapeHtml(text)}</li>`);
    }
  }
  lines.push("    </ul>");
  lines.push("  </section>");

  lines.push(`  <section class="asimp-face__next-actions">`);
  lines.push("    <h3>Next actions (server-authored)</h3>");
  lines.push("    <ul>");
  if (prepared.next_actions.length === 0) {
    lines.push("      <li>none</li>");
  } else {
    for (const action of prepared.next_actions) {
      lines.push(
        `      <li><code>${escapeHtml(action.method)} ${escapeHtml(action.url)}</code> — ${escapeHtml(action.why)}</li>`,
      );
    }
  }
  lines.push("    </ul>");
  lines.push("  </section>");

  if (prepared.degraded.length > 0) {
    lines.push(`  <section class="asimp-face__degraded">`);
    lines.push("    <h3>Degraded</h3>");
    lines.push("    <ul>");
    for (const note of prepared.degraded) lines.push(`      <li>${escapeHtml(note)}</li>`);
    lines.push("    </ul>");
    lines.push("  </section>");
  }

  lines.push("</section>");
  return `${lines.join("\n")}\n`;
}
