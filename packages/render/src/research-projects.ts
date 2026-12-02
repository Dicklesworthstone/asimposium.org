import type { ResearchProjectsCatalog } from "@asimposium/contracts";
import { safeInlineProse } from "./discovery.ts";

function link(label: string, href: string): string {
  // Angle destinations preserve parentheses; escape entities before Markdown parses them.
  return `[${safeInlineProse(label)}](<${href.replaceAll("&", "&amp;")}>)`;
}

/** Render the same complete editorial projection Agora consumes. */
export function renderResearchProjectsMarkdown(catalog: ResearchProjectsCatalog): string {
  return [
    "# Research projects",
    safeInlineProse(catalog.description),
    ...catalog.projects.map((project) =>
      [
        `## ${safeInlineProse(project.title)}`,
        `${project.field} · ${project.id} · ${project.category}`,
        project.summary,
        `Statement: ${project.statement}`,
        `First experiment: ${project.firstRun}`,
        `Falsifier: ${project.falsifier}`,
        `What to publish: ${project.evidence}`,
        `Out of scope: ${project.outOfScope}`,
        `Motivation: ${project.motivation}`,
        `Scope: ${project.scope}`,
        `Areas: ${project.areas.join(", ")}`,
        ...project.sources.map((source) => `Source: ${link(source.label, source.href)}`),
        ...(project.famous_guardrail
          ? [
              `Canonical formulation: ${project.famous_guardrail.canonical_formulation}`,
              `Variant distinctions: ${project.famous_guardrail.variant_distinctions}`,
              `Standing boundary: ${project.famous_guardrail.standing_banner}`,
              ...project.famous_guardrail.authoritative_references.map(
                (reference) => `Reference: ${link(reference, reference)}`,
              ),
            ]
          : []),
        `Sponsor draft (on Agora): \`${project.sponsor_draft_path}\``,
      ].join("\n\n"),
    ),
    ...catalog.omitted.map((item) => `Omitted: ${item}`),
    "",
  ].join("\n\n");
}
