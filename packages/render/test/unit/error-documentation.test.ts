import { expect, test } from "bun:test";
import { errorDictionary, errorDocumentation } from "@asimposium/contracts";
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
import { escapeHtml } from "../../src/sanitize.ts";

const text = (node: Root | RootContent): string =>
  "value" in node ? node.value : "children" in node ? node.children.map(text).join("") : "";

test("human and markdown references preserve the contract projection and specimen boundary", () => {
  const document = errorDocumentation("MISSING_FALSIFIER")!;
  const html = renderErrorDocumentationHtml(document);
  const markdown = renderErrorDocumentationMarkdown(document);
  const parsed = text(unified().use(remarkParse).use(remarkGfm).parse(markdown));
  for (const value of [
    document.code,
    document.meaning,
    document.fix_hint,
    document.recovery_guidance,
    document.specimen_notice!,
  ]) {
    expect(html).toContain(escapeHtml(value));
    expect(parsed).toContain(value);
  }
  expect(html).toContain('href="/errors/MISSING_FALSIFIER.json"');
  expect(markdown).toContain("[JSON](/errors/MISSING_FALSIFIER.json)");
});

test("HTML escapes scientific specimen content and teaching strings", () => {
  const document = errorDocumentation("MISSING_FALSIFIER")!;
  if (document.transparency !== "contract") throw new Error("Expected teaching reference fixture");
  const injected = { ...document, meaning: '<script>alert("x")</script>' };
  const html = renderErrorDocumentationHtml(injected);
  expect(html).not.toContain("<script>");
  expect(html).toContain("&lt;script&gt;");
});

test("opaque references contain no specimen section on either face", () => {
  const document = errorDocumentation("POLICY_DENIED")!;
  expect(renderErrorDocumentationHtml(document)).not.toContain("Published specimen");
  expect(renderErrorDocumentationMarkdown(document)).not.toContain("Published specimen");
});

test("both dictionary faces link every registered code to its appropriate reference", () => {
  const dictionary = errorDictionary();
  const html = renderErrorDictionaryHtml(dictionary);
  const markdown = renderErrorDictionaryMarkdown(dictionary);
  for (const entry of dictionary.errors) {
    expect(html).toContain(`href="/errors/${entry.code}"`);
    expect(markdown).toContain(`](/errors/${entry.code}.md)`);
  }
});
