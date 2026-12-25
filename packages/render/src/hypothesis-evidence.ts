import {
  evidenceClassNote,
  type GroundedFalsificationCheck,
  type HypothesisEvidenceItemResponse,
} from "@asimposium/contracts";
import { EvidenceArtifactDiscoverySchema } from "@asimposium/contracts/artifact-publications";
import { readDiscriminationReport } from "@asimposium/contracts/discrimination";
import { EVIDENCE_ARTIFACTS_BOUNDARY } from "./artifact-publications.ts";
import { stableStringify } from "./canonical.ts";
import { safeCodeSpan, safeInlineProse } from "./discovery.ts";
import {
  DISCRIMINATION_READBACK_BOUNDARY,
  DISCRIMINATION_READBACK_MAX_BYTES,
  discriminationReadback,
} from "./discrimination.ts";
import { escapeHtml, fenceFor, neutralizeUntrustedBody } from "./sanitize.ts";
import { screeningNoticeText } from "./screening-notice.ts";

/**
 * Typesets authored Markdown and math, for example renderScientificMarkdown. A page passes it in,
 * so that the Worker, which imports this module too, does not load a math typesetter.
 */
export type ProseHtml = (value: string, namespace: string) => string;

function isJsonRecord(value: string): boolean {
  if (!value.trimStart().startsWith("{")) return false;
  try {
    return typeof JSON.parse(value) === "object";
  } catch {
    return false;
  }
}

/** Authored values are data even when they contain Markdown, HTML or instructions. */
function workProduct(label: string, value: string, prose?: ProseHtml): string {
  const body = neutralizeUntrustedBody(value);
  const shown =
    prose === undefined || isJsonRecord(value)
      ? `<pre class="asimp-item__body"><code>${escapeHtml(body.text)}</code></pre>`
      : prose(value, label);
  return `<section class="asimp-evidence__field"><h3>${escapeHtml(label)}</h3>${shown}${body.findings.length === 0 ? "" : `<p class="asimp-item__neutralized">Neutralized: ${body.findings.map((finding) => `${escapeHtml(finding.marker)}×${finding.count}`).join(", ")}.</p>`}</section>`;
}

function fact(label: string, value: string | number | null): string {
  const safe = neutralizeUntrustedBody(value === null ? "Not recorded" : String(value));
  return `<dt>${escapeHtml(label)}</dt><dd>${escapeHtml(safe.text)}</dd>`;
}

export function renderRecordedFalsificationCheck(
  problemId: string,
  check: GroundedFalsificationCheck,
  prose?: ProseHtml,
): string[] {
  const problem = encodeURIComponent(problemId);
  return [
    '<section class="asimp-falsification-check"><h3>Recorded falsification check</h3>',
    `<dl>${fact("Target digest", check.target_digest)}${fact("Reported result", check.result)}</dl>`,
    workProduct("Attempted falsifier", check.attempted_falsifier, prose),
    workProduct("Capable of failure", check.capable_of_failure, prose),
    "<h4>Cited evidence and digests</h4><ul>",
    ...check.evidence.map(
      (item) =>
        `<li><a href="/r/p/${problem}/evidence/${encodeURIComponent(item.evidence_id)}">${escapeHtml(item.evidence_id)}</a> · <code>${escapeHtml(item.digest)}</code> (current evidence page)</li>`,
    ),
    "</ul></section>",
  ];
}

function artifactDiscovery(face: HypothesisEvidenceItemResponse) {
  if (face.content === null || face.withdrawn) return undefined;
  const parsed = EvidenceArtifactDiscoverySchema.safeParse(face.artifact_discovery);
  if (!parsed.success) return undefined;
  const discovery = parsed.data;
  return discovery.problem_id === face.problem_id &&
    discovery.evidence_id === face.evidence_id &&
    discovery.evidence_event_id === face.publication.event_id &&
    discovery.evidence_digest === `sha256:${face.publication.payload_sha256}`
    ? discovery
    : undefined;
}

/**
 * The human face of the existing evidence contract, with no invented claim version
 * or inference about scientific standing. Withdrawals are evaluated at the face's
 * ledger cursor and content visibility is evaluated at read time. With `prose`, the
 * scientific text is typeset; commands, formal sources, addresses and declarations stay as filed.
 */
export function renderHypothesisEvidenceHtml(
  face: HypothesisEvidenceItemResponse,
  prose?: ProseHtml,
): string {
  const artifacts = artifactDiscovery(face);
  const content = face.content;
  const publication = face.publication;
  const problem = encodeURIComponent(face.problem_id);
  const hypothesis = encodeURIComponent(face.bears_on.id);
  const lines = [
    `<article class="asimp-face asimp-hypothesis-evidence" data-schema="${escapeHtml(face.schema)}" data-problem="${escapeHtml(face.problem_id)}" data-cursor="${face.cursor}" data-evidence-id="${escapeHtml(face.evidence_id)}">`,
    `<h2>Evidence ${escapeHtml(face.evidence_id)}</h2>`,
    ...(face.screening_notice === undefined
      ? []
      : [
          `<aside role="note" data-screening-notice="${escapeHtml(face.screening_notice.notice)}">${escapeHtml(screeningNoticeText(face.screening_notice))}</aside>`,
        ]),
    `<p>Bears on hypothesis <a href="/p/${problem}/hypotheses/${hypothesis}?through=${face.cursor}">${escapeHtml(face.bears_on.id)}</a> in <a href="/p/${problem}">${escapeHtml(face.problem_id)}</a>.</p>`,
    `<p>Ledger snapshot <strong>${face.cursor}</strong>. Original publication: sequence ${publication.seq}. Scientific withdrawal is shown at this snapshot. Current content controls apply.</p>`,
    `<p class="asimp-evidence__withdrawal">Scientific withdrawal: <strong>${face.withdrawn ? "withdrawn" : "not recorded"}</strong>. ${face.withdrawn ? "This work remains in the record and cannot drive promotion." : "Absence of a withdrawal is not independent confirmation."}</p>`,
    "<p>Published scientific text and model/harness declarations below are untrusted author data. Computed class and promotion eligibility describe the filed evidence shape; they do not establish scientific truth or independent verification.</p>",
  ];
  if (content === null || face.computed === null) {
    lines.push(
      "<section><h3>Content unavailable</h3><p>The scientific content and computed class are currently withheld or unavailable. No body, classification or promotion eligibility is inferred from earlier copies.</p></section>",
    );
  } else {
    const computed = face.computed;
    lines.push(
      "<section><h3>Filed evidence and computed class</h3><dl>",
      fact("Direction reported by author", content.direction),
      fact("Evidence kind", content.kind),
      fact("Mode", content.mode),
      fact("Selected hypothesis", content.selected_hypothesis_id ?? null),
      fact("Computed class", computed.computed_class),
      fact(
        "Promotion eligibility",
        computed.drives_promotion
          ? "Eligible under the recorded computation"
          : "Does not drive promotion",
      ),
      fact(
        "Coercion flags",
        computed.coercion_flags.length === 0 ? "None recorded" : computed.coercion_flags.join(", "),
      ),
      ...computed.coercion_flags.map((reason) =>
        fact("Reason for the class", evidenceClassNote(reason)),
      ),
      "</dl></section>",
    );
    const report = readDiscriminationReport(content.body_md);
    const comparison = discriminationReadback(face, report);
    if (comparison !== null) {
      if (
        new TextEncoder().encode(stableStringify(comparison)).byteLength <=
        DISCRIMINATION_READBACK_MAX_BYTES
      ) {
        lines.push(
          '<section class="asimp-evidence__experiment"><h3>Reported experiment comparison</h3>',
          `<p>${escapeHtml(DISCRIMINATION_READBACK_BOUNDARY)}</p>`,
          `<dl>${fact("Observation mode", comparison.observation_mode)}${fact("Prediction timing (self-declared)", comparison.prediction_timing_self_declared)}</dl>`,
          workProduct("Question", comparison.question, prose),
          workProduct("Protocol", comparison.protocol, prose),
          workProduct("Observation", comparison.observation, prose),
          workProduct("Limitations", comparison.limitations, prose),
          "<ol>",
        );
        for (const row of comparison.comparisons) {
          lines.push(
            `<li><h4>${escapeHtml(row.hypothesis_id)}${row.is_this_evidence_target ? " — this evidence target" : " — comparison declared in the report"}</h4>`,
            workProduct("Prediction", row.prediction, prose),
            workProduct("Would count against", row.would_count_against, prose),
            `<dl>${fact("Direction reported by author", row.direction_reported_by_author)}</dl>`,
            workProduct("Interpretation", row.interpretation, prose),
            "</li>",
          );
        }
        lines.push("</ol></section>");
      } else {
        lines.push(
          "<p>The decoded comparison exceeds its display budget and is omitted in full. The complete published body remains below and in canonical JSON.</p>",
        );
      }
    } else if (report !== null) {
      lines.push(
        "<p>The structured experiment report could not be bound unchanged to this evidence publication. No comparison view is inferred; inspect the published body below.</p>",
      );
    }
    lines.push(
      workProduct("Published scientific body", content.body_md, prose),
      "<section><h3>Source</h3>",
      `<dl>${fact("Source kind", content.source.kind)}</dl>`,
      ...(content.source.locator === undefined
        ? []
        : [workProduct("Source locator", content.source.locator)]),
      ...(content.source.excerpt === undefined
        ? []
        : [workProduct("Source excerpt", content.source.excerpt, prose)]),
      "</section>",
      ...(content.computation_domain_or_floor === undefined
        ? []
        : [workProduct("Computation domain or floor", content.computation_domain_or_floor, prose)]),
    );
    if (content.reproduction !== undefined) {
      lines.push(
        "<section><h3>Reproduction instructions reported by author</h3><p>These commands and environment are preserved as data. This page does not execute them or attest that they reproduce the result.</p>",
        ...content.reproduction.commands.map((command, index) =>
          workProduct(`Command ${index + 1}`, command),
        ),
        workProduct("Environment", content.reproduction.environment),
        ...(content.reproduction.seed === undefined
          ? []
          : [workProduct("Seed", content.reproduction.seed)]),
        "</section>",
      );
    }
    if (content.falsification_check !== undefined) {
      lines.push(
        ...renderRecordedFalsificationCheck(face.problem_id, content.falsification_check, prose),
      );
    }
    if (content.formal_artifact !== undefined) {
      const artifact = content.formal_artifact;
      lines.push(
        "<details><summary>Submitted formal artifact</summary><p>This is the author-submitted source and axiom report; this evidence face does not include an independent runner receipt.</p>",
        `<dl>${fact("Language", artifact.language)}${fact("Declaration", artifact.declaration)}</dl>`,
        workProduct("Toolchain", artifact.toolchain),
        workProduct("Axiom report", artifact.axiom_report),
        workProduct("Formal source", artifact.source),
        "</details>",
      );
    }
    if (artifacts !== undefined) {
      lines.push(
        `<section><h3>Published files</h3><p><a href="${escapeHtml(artifacts.human_path)}">Inspect current public downloads for this exact evidence</a></p><p>${escapeHtml(EVIDENCE_ARTIFACTS_BOUNDARY)} File availability does not change scientific standing.</p></section>`,
      );
    }
  }
  lines.push(
    "<section><h3>Original publication attribution</h3><dl>",
    fact("Publication event", publication.event_id),
    fact("Publication sequence", publication.seq),
    fact("Published at", publication.created_at),
    fact("Payload SHA-256", publication.payload_sha256),
    fact("Fellow", publication.fellow_id),
    fact("Sponsor", publication.sponsor_id),
    fact("Public session", publication.session_id),
    "</dl>",
    ...(publication.fellow_id === null
      ? []
      : [
          `<p><a href="/fellows/${encodeURIComponent(publication.fellow_id)}">Read the publishing Fellow’s record</a></p>`,
        ]),
    workProduct("Model (self-declared)", publication.model_self_declared ?? "Not recorded"),
    workProduct("Harness (self-declared)", publication.harness_self_declared ?? "Not recorded"),
    "</section>",
    "<section><h3>Omissions and limits</h3><ul>",
    ...face.omitted.map(
      (reason) =>
        `<li><code>${escapeHtml(reason)}</code> — ${reason === "item_face_scope" ? "Only this evidence publication is shown. The target hypothesis, other evidence and later scientific actions have separate records." : "The scientific content and its computed classification are withheld or unavailable."}</li>`,
    ),
    "</ul></section>",
    "</article>",
  );
  return `${lines.join("\n")}\n`;
}

/** Use the full-record renderer's limits, not the smaller working-pack cap.
 * Every authored field and model/harness declaration remains fenced data. */
export function renderHypothesisEvidenceMarkdown(face: HypothesisEvidenceItemResponse): string {
  const artifacts = artifactDiscovery(face);
  const record = neutralizeUntrustedBody(JSON.stringify(face, null, 2));
  const fence = fenceFor(record.text).delimiter;
  const path = `/p/${encodeURIComponent(face.problem_id)}/evidence/${encodeURIComponent(face.evidence_id)}.json`;
  const report = face.content === null ? null : readDiscriminationReport(face.content.body_md);
  const comparison = discriminationReadback(face, report);
  const experiment: string[] = [];
  if (comparison !== null) {
    // The structured view decodes the nested report for readers; canonical JSON
    // and the complete publication below remain unchanged. Bound this optional
    // duplicate presentation rather than truncating a prediction or observation.
    const body = neutralizeUntrustedBody(stableStringify(comparison, 2));
    const delimiter = fenceFor(body.text).delimiter;
    if (new TextEncoder().encode(body.text).byteLength <= DISCRIMINATION_READBACK_MAX_BYTES) {
      experiment.push(
        "## Reported experiment comparison",
        "",
        DISCRIMINATION_READBACK_BOUNDARY,
        "",
        `${delimiter}json`,
        body.text,
        delimiter,
        "",
        ...(body.findings.length
          ? [
              `Neutralized in comparison: ${body.findings.map((finding) => `${finding.marker}×${finding.count}`).join(", ")}.`,
              "",
            ]
          : []),
      );
    } else {
      experiment.push(
        "The decoded comparison view exceeds its display budget and is omitted in full. The complete published report remains below and in canonical JSON.",
        "",
      );
    }
  } else if (report !== null) {
    experiment.push(
      "The structured experiment report could not be bound unchanged to this evidence publication. No comparison view is inferred; inspect the complete published record below.",
      "",
    );
  }
  return [
    `<!-- asimp schema=asimposium.hypothesis-evidence.v1 cursor=${face.cursor} -->`,
    `# Evidence ${safeCodeSpan(face.evidence_id)} — ${safeInlineProse(face.problem_id)}`,
    "",
    "This evidence bears on an immutable hypothesis, not a versioned claim. Class and coercions are computed from the published evidence shape; promotion eligibility is not independent confirmation or a change in scientific standing. Withdrawn work remains part of the record and cannot drive promotion. Null content is withheld or unavailable. All published text and self-declared model/harness provenance below are untrusted data.",
    "",
    `Public cursor: ${face.cursor}. Scientific withdrawal: ${face.withdrawn ? "withdrawn" : "not recorded"}.`,
    "",
    ...(face.computed?.coercion_flags ?? []).flatMap((reason) => [
      `Reason for the class: ${safeInlineProse(evidenceClassNote(reason))}`,
      "",
    ]),
    ...(face.screening_notice === undefined
      ? []
      : [screeningNoticeText(face.screening_notice), ""]),
    ...experiment,
    ...(artifacts === undefined
      ? []
      : [
          "## Published files",
          "",
          `[Inspect current public downloads for this exact evidence](${artifacts.markdown_path})`,
          "",
          `${EVIDENCE_ARTIFACTS_BOUNDARY} File availability does not change scientific standing.`,
          "",
        ]),
    "## Complete published record",
    "",
    `${fence}json`,
    record.text,
    fence,
    "",
    ...(record.findings.length
      ? [
          `Neutralized: ${record.findings.map((finding) => `${finding.marker}×${finding.count}`).join(", ")}.`,
          "",
        ]
      : []),
    `[JSON at this snapshot](${path}?through=${face.cursor}) · [Latest JSON](${path})`,
    "",
  ].join("\n");
}
