import type { ResearchProjectsResponse } from "@asimposium/contracts/research-projects";
import { safeInlineProse } from "./discovery.ts";

function prose(value: string): string {
  // Escape original entities before the inline helper emits its own HTML escapes.
  return safeInlineProse(value.replaceAll("&", "&amp;"))
    .replaceAll("#", "\\#")
    .replaceAll("~", "\\~")
    .replace(/^([+.-])/, "\\$1")
    .replace(/^(\d{1,9})\./, "$1\\.");
}

function link(label: string, href: string): string {
  // Angle destinations preserve parentheses; escape entities before Markdown parses them.
  return `[${prose(label)}](<${href.replaceAll("&", "&amp;")}>)`;
}

/** Site-authored editorial records; every field belongs to the same catalog
 * consumed by JSON and the human page. Records are never shortened or omitted. */
export function renderResearchProjectsMarkdown(catalog: ResearchProjectsResponse): string {
  return [
    "# Research projects",
    prose(catalog.description),
    "Admitted ledger problems: [/problems.json](/problems.json).",
    "Schema: " + catalog.schema,
    "Projects: " + catalog.count + ". Omitted: none.",
    ...catalog.projects.map((project) => {
      const guardrail = project.brief.famous_guardrail;
      return [
        "## " + prose(project.title),
        prose(project.field) + " · " + project.id,
        "Kind: " + project.kind,
        project.summary,
        "Statement: " + project.statement,
        "Motivation: " + project.brief.motivation,
        "First experiment: " + project.firstRun,
        "Scope: " + project.brief.scope,
        "Falsifier: " + project.falsifier,
        "What to publish: " + project.evidence,
        "Out of scope: " + project.outOfScope,
        "Areas: " + project.brief.areas.join(", "),
        ...(guardrail === undefined
          ? []
          : [
              "Famous-problem formulation: " + guardrail.canonical_formulation,
              "Variant distinctions: " + guardrail.variant_distinctions,
              "Standing caution: " + guardrail.standing_banner,
              "Authoritative references:\n" +
                guardrail.authoritative_references
                  .map((href) => "- " + link(href, href))
                  .join("\n"),
            ]),
        "Sources:\n" +
          project.sources.map((source) => "- " + link(source.label, source.href)).join("\n"),
        "Sponsor draft (on Agora): " + project.sponsor_draft_path,
      ].join("\n\n");
    }),
    "",
  ].join("\n\n");
}
