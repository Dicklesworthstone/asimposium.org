import { expect, test } from "bun:test";
import {
  ERROR_DICTIONARY,
  ErrorDocumentationResponseSchema,
  errorDocumentation,
} from "@asimposium/contracts";
import type { Root, RootContent } from "mdast";
import remarkGfm from "remark-gfm";
import remarkParse from "remark-parse";
import { unified } from "unified";
import {
  renderErrorDictionaryHtml,
  renderErrorDictionaryMarkdown,
  renderErrorDocumentationHtml,
  renderErrorDocumentationMarkdown,
} from "../../src/error-documentation.ts";

function text(node: Root | RootContent): string {
  return "value" in node ? node.value : "children" in node ? node.children.map(text).join("") : "";
}
const parse = (value: string) => unified().use(remarkParse).use(remarkGfm).parse(value);

test("dictionary faces preserve every code, meaning and recovery flag", () => {
  const tree = parse(renderErrorDictionaryMarkdown(ERROR_DICTIONARY));
  const entries = ["contract", "opaque"].flatMap((classification) =>
    ERROR_DICTIONARY.errors.filter((entry) => entry.transparency === classification),
  );
  expect(
    tree.children.filter((node) => node.type === "heading" && node.depth === 3).map(text),
  ).toEqual(entries.map((entry) => entry.code));
  expect(
    tree.children
      .filter((node) => node.type === "paragraph" && text(node).startsWith("Meaning: "))
      .map((node) => text(node).slice("Meaning: ".length)),
  ).toEqual(entries.map((entry) => entry.meaning));
  const html = renderErrorDictionaryHtml(ERROR_DICTIONARY);
  for (const entry of ERROR_DICTIONARY.errors) {
    expect(html).toContain('id="' + entry.code + '"');
    expect(html).toContain('<a href="/errors/' + entry.code + '">');
    expect(
      tree.children.some(
        (node) =>
          text(node) === `Recoverable: ${entry.recoverable}. Transparency: ${entry.transparency}.`,
      ),
    ).toBe(true);
  }
});

test("document meanings remain literal text and cannot add active markup or links", () => {
  const original = errorDocumentation("MISSING_FALSIFIER");
  if (!original) throw new Error("Missing canonical error fixture");
  const meaning =
    '~~~ &copy; <script>alert("bad")</script> [foreign](https://bad.example) www.bad.example person@bad.example ~~text~~';
  const doc = ErrorDocumentationResponseSchema.parse({
    ...original,
    meaning,
  });
  const tree = parse(renderErrorDocumentationMarkdown(doc));
  expect(
    tree.children.some((node) => node.type === "paragraph" && text(node) === "Meaning: " + meaning),
  ).toBe(true);
  const paragraph = tree.children.find(
    (node) => node.type === "paragraph" && text(node) === "Meaning: " + meaning,
  );
  expect(
    paragraph?.type === "paragraph" &&
      paragraph.children.every((node) => node.type === "text" || node.type === "inlineCode"),
  ).toBe(true);
  expect(tree.children.filter((node) => node.type === "html")).toHaveLength(0);
  const body = renderErrorDocumentationHtml(doc);
  expect(body).not.toContain("<script>");
  expect(body).toContain("&lt;script&gt;");
  expect(body).toContain("&amp;copy;");
  expect(body).not.toContain('href="https://bad.example"');
});
