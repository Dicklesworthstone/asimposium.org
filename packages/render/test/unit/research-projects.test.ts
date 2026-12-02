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

function plainText(node: Root | RootContent | undefined): string {
  if (!node) return "";
  return "value" in node
    ? node.value
    : "children" in node
      ? node.children.map(plainText).join("")
      : "";
}

function labels(node: Root | RootContent): string[] {
  return [
    ...(node.type === "link" ? [plainText(node)] : []),
    ...("children" in node ? node.children.flatMap(labels) : []),
  ];
}

function withHostileHref(href: string) {
  const project = structuredClone(fixtures.valid.projects[0]);
  if (!project) throw new Error("Missing project fixture");
  project.sources = [{ href, label: "Paper &copy; [source]" }];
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
    "https://safe.example/)%5Bclick%5D(https://other.example)",
    "https://safe.example/?x=&copy;&y=2",
  ]) {
    const tree = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(renderResearchProjectsMarkdown(withHostileHref(href)));
    expect(destinations(tree)).toEqual(["/problems.json", RESEARCH_PROJECTS_SCHEMA_ID, href, href]);
    expect(labels(tree)).toEqual([
      "/problems.json",
      RESEARCH_PROJECTS_SCHEMA_ID,
      href,
      "Paper &copy; [source]",
    ]);
  }
});

test("leading metadata punctuation remains literal paragraph text", () => {
  for (const prefix of ["#", "-", "+", "1.", "---", "~~~", "~~literal~~"]) {
    const catalog = withHostileHref("https://safe.example/paper");
    const project = catalog.projects[0];
    if (!project) throw new Error("Missing project fixture");
    catalog.description = `${prefix} Description &copy;`;
    project.field = `${prefix} Foreign field`;
    ResearchProjectsResponseSchema.parse(catalog);
    const tree = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(renderResearchProjectsMarkdown(catalog));
    expect(
      tree.children.filter((node) => node.type === "heading" && node.depth === 1),
    ).toHaveLength(1);
    expect(tree.children.find((node) => plainText(node) === catalog.description)?.type).toBe(
      "paragraph",
    );
    expect(
      tree.children.find((node) => plainText(node) === `${project.field} · ${project.id}`)?.type,
    ).toBe("paragraph");
  }
});

test("ASCII punctuation stays literal across editorial metadata and link labels", () => {
  for (const marker of "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~") {
    const text = `${marker.repeat(3)} literal ${marker.repeat(3)}`;
    const catalog = withHostileHref("https://safe.example/paper");
    const project = catalog.projects[0];
    const source = project?.sources[0];
    if (!project || !source) throw new Error("Missing project/source fixture");
    catalog.description = text;
    project.field = text;
    project.title = text;
    project.brief.title = text;
    source.label = text;
    ResearchProjectsResponseSchema.parse(catalog);
    const tree = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(renderResearchProjectsMarkdown(catalog));
    expect(tree.children.find((node) => plainText(node) === text)?.type, marker).toBe("paragraph");
    expect(
      tree.children.find((node) => plainText(node) === `${text} · ${project.id}`)?.type,
      marker,
    ).toBe("paragraph");
    expect(
      tree.children.filter((node) => node.type === "heading" && node.depth === 2),
    ).toHaveLength(1);
    const heading = tree.children.find((node) => node.type === "heading" && node.depth === 2);
    expect(plainText(heading), marker).toBe(text);
    expect(labels(tree).at(-1), marker).toBe(text);
  }
});

test("guardrail references are explicit links with the exact same destination as the source", () => {
  const href = "https://safe.example/paper)?x=&copy;";
  const tree = unified()
    .use(remarkParse)
    .use(remarkGfm)
    .parse(renderResearchProjectsMarkdown(withHostileHref(href)));
  expect(destinations(tree)).toEqual(["/problems.json", RESEARCH_PROJECTS_SCHEMA_ID, href, href]);
  expect(labels(tree)).toEqual([
    "/problems.json",
    RESEARCH_PROJECTS_SCHEMA_ID,
    href,
    "Paper &copy; [source]",
  ]);
});

test("metadata preserves literal entities and cannot introduce extra project headings", () => {
  for (const title of [
    "Safe title\n\n## Injected record",
    "Literal &copy; ###",
    "Literal <b> & words",
  ]) {
    const catalog = withHostileHref("https://safe.example/paper");
    const project = catalog.projects[0];
    if (!project) throw new Error("Missing project fixture");
    project.title = title;
    project.brief.title = title;
    project.field = "Number theory\n\n## Foreign field";
    ResearchProjectsResponseSchema.parse(catalog);
    const tree = unified()
      .use(remarkParse)
      .use(remarkGfm)
      .parse(renderResearchProjectsMarkdown(catalog));
    const headings = tree.children.filter((node) => node.type === "heading" && node.depth === 2);
    expect(headings).toHaveLength(1);
    expect(
      headings[0] && "children" in headings[0]
        ? headings[0].children.map((node) => ("value" in node ? node.value : "")).join("")
        : "",
    ).toBe(title.replace(/[\r\n\t]+/g, " ").trim());
  }
});
