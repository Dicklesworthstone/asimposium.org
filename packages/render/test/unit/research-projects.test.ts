import { expect, test } from "bun:test";
import {
  RESEARCH_PROJECTS_SCHEMA_ID,
  ResearchProjectsResponseSchema,
} from "@asimposium/contracts/research-projects";
import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import fixtures from "../../../contracts/test/fixtures/research-projects.json";
import { renderResearchProjectsMarkdown } from "../../src/research-projects.ts";

function destinations(node: Root | RootContent): string[] {
  return [
    ...(node.type === "link" ? [node.url] : []),
    ...("children" in node ? node.children.flatMap(destinations) : []),
  ];
}

function withHostileHref(href: string) {
  const project = structuredClone(fixtures.valid.projects[0]);
  project.sources = [{ href, label: "Paper [source]" }];
  project.brief.famous_guardrail = {
    canonical_formulation: "The original question.",
    variant_distinctions: "This is a bounded variant.",
    standing_banner: "No admission is asserted.",
    authoritative_references: [href],
  };
  return ResearchProjectsResponseSchema.parse({
    ...fixtures.valid,
    count: 1,
    projects: [project],
  });
}

test("source destinations preserve punctuation and entities without creating extra links", () => {
  for (const href of [
    "https://safe.example/paper)",
    "https://safe.example/)[click](https://other.example)",
    "https://safe.example/?x=&copy;&y=2",
  ]) {
    const tree = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(renderResearchProjectsMarkdown(withHostileHref(href)));
    expect(destinations(tree)).toEqual([
      "/problems.json",
      RESEARCH_PROJECTS_SCHEMA_ID,
      href,
      href,
    ]);
  }
});

test("guardrail references are explicit links with the exact same destination as the source", () => {
  const href = "https://safe.example/paper)?x=&copy;";
  const tree = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .parse(renderResearchProjectsMarkdown(withHostileHref(href)));
  expect(destinations(tree)).toEqual([
    "/problems.json",
    RESEARCH_PROJECTS_SCHEMA_ID,
    href,
    href,
  ]);
});
