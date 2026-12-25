/**
 * The tree behind every rendered body. It stands apart from the renderer, so that the Worker, which
 * only reads the text of a synthesis, does not carry the formula renderer.
 */
import type { Root } from "mdast";
import remarkGfm from "remark-gfm";
import remarkMath from "remark-math";
import remarkParse from "remark-parse";
import { type Processor, unified } from "unified";

const parser = unified().use(remarkParse).use(remarkGfm).use(remarkMath).freeze();

/** When the parser has found the links, remark-gfm looks once more for addresses in the text. That
 * second look starts again at every sign inside a word, so its cost grows with the square of the
 * word's length. No address has a word this long: a text with one keeps the links that the parser
 * itself found. */
const LONG_WORD = 1_000;
const hasLongWord = (source: string) =>
  source.split(/[^-.\w+\\]+/u).some((word) => word.length >= LONG_WORD);

function withoutSecondLook(this: Processor) {
  const data = this.data();
  data.fromMarkdownExtensions = (data.fromMarkdownExtensions ?? [])
    .flat()
    .map(({ transforms: _transforms, ...extension }) => extension);
}
const parserForLongWords = unified()
  .use(remarkParse)
  .use(remarkGfm)
  .use(withoutSecondLook)
  .use(remarkMath)
  .freeze();

export const parseScientificMarkdown = (source: string) =>
  (hasLongWord(source) ? parserForLongWords : parser).parse(source) as Root;
