/**
 * Which sentences of a synthesis name no ledger object (rule P13).
 *
 * The text is read through the same Markdown parser that shows it, so the sentences here are the
 * sentences a reader sees. Nothing guesses which of them assert something: every sentence names an
 * object from the validated anchors, or its author marks it as background, or it is listed.
 *
 * In doubt this splits. Two sentences taken for one would let the reference of the first cover the
 * second, and then an assertion without a source would pass unlisted.
 *
 * A saved draft is judged by the version of these rules that it was saved under. A change that can
 * alter a verdict therefore needs a new version, and the old one stays.
 */
import type { SynthesisAnchor } from "@asimposium/contracts";
import type { Definition, FootnoteDefinition, PhrasingContent, RootContent } from "mdast";
import { parseScientificMarkdown } from "./markdown-tree.ts";

export const SYNTHESIS_SENTENCE_RULES = 1;
const MAX_DEPTH = 64;

export interface SynthesisSentence {
  /** Counted from 1, in reading order. */
  readonly position: number;
  /** As a reader sees it: without Markdown marks, with every run of blanks as one. */
  readonly text: string;
}
interface Sentence {
  text: string;
  /** Where a reference counts for this sentence: its own text, its footnotes, and a formula or
   * code block that belongs to it. */
  sources: string[];
  /** A lead-in or a table head stands for what follows it, so a reference there counts too. */
  covers?: readonly Sentence[];
}

/** An object id as the ledger writes it, with or without an exact version. */
const OBJECT_ID =
  /(?<![\p{L}\p{N}_-])(?:[A-Z]{1,5}-[A-Z0-9][A-Z0-9-]*|S(?=@))(?:@[0-9]+)?(?![\p{L}\p{N}_-])/gu;

/** These say where a part begins and assert nothing. Every other heading is read as a sentence. */
const SECTION_TITLES = new Set(
  `summary|overview|synthesis|state|state of the problem|current state|status|statement|the statement|
  problem|the problem|scope|definitions|notation|background|context|claims|supported claims|open claims|
  disputed claims|refuted claims|evidence|strongest evidence|objections|strongest objections|reviews|
  hypotheses|live hypotheses|killed hypotheses|gaps|open gaps|proof gaps|questions|open questions|conflicts|
  open conflicts|dead ends|citations|sources|references|literature|results|negative results|limits|
  limitations|omitted|what is left out|next work|next steps|recommended next work|recommendations|notes`
    .split("|")
    .map((title) => title.trim()),
);

/** A full stop after one of these ends no sentence, unless a new one clearly starts. */
const ABBREVIATIONS = new Set(
  `e.g i.e cf vs viz resp approx ca etc al fig figs eq eqs eqn eqns thm thms lem prop props cor def defs
  sec secs ch chap no nos vol vols p pp ref refs ed eds w.r.t s.t a.e a.s w.l.o.g st dr prof`.split(
    /\s+/,
  ),
);

const squeeze = (text: string) => text.replace(/\s+/gu, " ").trim();
/** Digits, dashes and signs alone say nothing. A formula does. */
const says = (text: string) => /\p{L}|\$/u.test(text);

interface Inline {
  text: string;
  /** The same length as text. A formula or code is one opaque word: a stop in it ends nothing. */
  mask: string;
  /** A footnote mark, or the title of a link, at its place in the text. */
  readonly notes: { readonly at: number; readonly text: string }[];
  readonly breaks: number[];
}
interface Page {
  readonly source: string;
  readonly footnotes: ReadonlyMap<string, FootnoteDefinition>;
  /** The text of each note, read once. A note inside a note adds nothing, or notes that name each
   * other would grow without end. */
  readonly noteTexts: Map<string, string>;
  readonly used: Set<string>;
  readonly definitions: Definition[];
}

function flatten(nodes: readonly PhrasingContent[], page: Page, into: Inline, depth = 0): Inline {
  const plain = (text: string) => {
    into.text += text;
    into.mask += text;
  };
  const opaque = (text: string) => {
    into.text += text;
    into.mask += "x".repeat(text.length);
  };
  for (const node of nodes) {
    if (depth > MAX_DEPTH) {
      plain(page.source.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0));
      continue;
    }
    switch (node.type) {
      case "text":
      case "html":
        plain(node.value);
        break;
      case "inlineCode":
        opaque(node.value);
        break;
      case "inlineMath":
        opaque(`$${node.value}$`);
        break;
      case "break":
        into.breaks.push(into.text.length);
        plain("\n");
        break;
      case "image":
      case "imageReference":
        plain(node.alt ?? "");
        break;
      case "footnoteReference": {
        const text = noteText(node.identifier.toUpperCase(), page);
        if (text !== undefined) into.notes.push({ at: into.text.length, text });
        break;
      }
      default:
        if ("children" in node) flatten(node.children, page, into, depth + 1);
    }
    if (node.type === "linkReference" || node.type === "imageReference")
      page.used.add(node.identifier.toUpperCase());
    if ((node.type === "link" || node.type === "image") && node.title) plain(` (${node.title})`);
  }
  return into;
}
const inline = (nodes: readonly PhrasingContent[], page: Page) =>
  flatten(nodes, page, { text: "", mask: "", notes: [], breaks: [] });

function noteText(id: string, page: Page): string | undefined {
  const known = page.noteTexts.get(id);
  if (known !== undefined) return known;
  const note = page.footnotes.get(id);
  if (note === undefined) return undefined;
  page.noteTexts.set(id, "");
  const text = plainText(note.children, page, 0);
  page.noteTexts.set(id, text);
  return text;
}

/** All text of some blocks, to look for references in it. */
function plainText(nodes: readonly RootContent[], page: Page, depth: number): string {
  if (depth > MAX_DEPTH) return "";
  return nodes
    .map((node) => {
      if (node.type === "paragraph" || node.type === "heading")
        return inline(node.children, page).text;
      if ("value" in node) return node.value;
      return "children" in node ? plainText(node.children as RootContent[], page, depth + 1) : "";
    })
    .join("\n");
}

/** Where the sentences of one block end. It looks back and ahead only a few characters, so that a
 * text of nothing but stops costs no more than any other. */
const NEAR = 48;
function ends(mask: string, breakList: readonly number[]): number[] {
  const breaks = new Set(breakList);
  const found: number[] = [];
  let start = 0;
  const stop = (at: number) => {
    if (at > start) found.push(at);
    start = at;
  };
  for (let at = 0; at < mask.length; at += 1) {
    if (breaks.has(at)) {
      stop(at);
      continue;
    }
    if (!/[\p{Sentence_Terminal}…]/u.test(mask[at]!)) continue;
    let after = at + 1;
    while (after < mask.length && /[\p{Sentence_Terminal}…]/u.test(mask[after]!)) after += 1;
    const signs = mask.slice(at, after);
    while (after < mask.length && /["'”’»)\]}]/u.test(mask[after]!)) after += 1;
    // Scripts without blanks between sentences have stops of their own.
    const needsBlank = /^[.!?…]+$/u.test(signs);
    if (after < mask.length && needsBlank && !/\s/u.test(mask[after]!)) {
      at = after - 1;
      continue;
    }
    const before = mask.slice(Math.max(start, at - NEAR), at).trimStart();
    // "1. The bound …" at the start of a line of text is a number, not a sentence.
    if (signs === "." && at - start < 8 && /^\(?(?:[0-9]{1,3}|[A-Za-z]|[ivx]+)$/u.test(before))
      continue;
    const word = /[^\s("'“‘[]*$/u.exec(before)?.[0].toLowerCase() ?? "";
    const next = mask.slice(after, after + NEAR).trimStart();
    const goesOn = /^[\p{Ll}\p{N}([$]/u.test(next) || next.search(OBJECT_ID) === 0;
    if (signs === "." && ABBREVIATIONS.has(word) && next !== "" && goesOn) continue;
    stop(after);
    at = after - 1;
  }
  stop(mask.length);
  return found;
}

function sentencesOf({ text, mask, notes, breaks }: Inline): Sentence[] {
  const sentences: Sentence[] = [];
  let start = 0;
  let nextNote = 0;
  for (const end of ends(mask, breaks)) {
    const own = squeeze(text.slice(start, end));
    const beside: string[] = [];
    for (; nextNote < notes.length && notes[nextNote]!.at <= end; nextNote += 1)
      beside.push(notes[nextNote]!.text);
    start = end;
    const previous = sentences.at(-1);
    // "The bound holds. (C-12)" and "The bound holds. See C-12." name the source of the sentence before.
    const pointer = own.replace(OBJECT_ID, " ").replace(/\b(?:see|also|and|cf)\b/giu, " ");
    if (previous !== undefined && own !== "" && own.search(OBJECT_ID) >= 0 && !says(pointer))
      previous.sources.push(own, ...beside);
    else if (says(own)) sentences.push({ text: own, sources: [own, ...beside] });
    else if (previous !== undefined) previous.sources.push(...beside);
  }
  return sentences;
}

const isTitle = (text: string) =>
  SECTION_TITLES.has(
    squeeze(text.replace(OBJECT_ID, " ").replace(/^[\s0-9.)(]+/u, ""))
      .toLowerCase()
      .replace(/(?: (?:of|for|on))?[\s:.]*$/u, ""),
  );

function blocks(nodes: readonly RootContent[], page: Page, depth = 0): Sentence[] {
  const all: Sentence[] = [];
  /** The last sentence of the paragraph right before this block. */
  let last: Sentence | undefined;
  let interrupted = false;
  const lead = (covered: readonly Sentence[]) => {
    if (last !== undefined && /:$/u.test(last.text)) last.covers = covered;
    last = undefined;
  };
  for (const node of nodes) {
    if (depth > MAX_DEPTH) {
      const text = squeeze(
        page.source.slice(node.position?.start.offset ?? 0, node.position?.end.offset ?? 0),
      );
      if (says(text)) all.push({ text, sources: [text] });
      continue;
    }
    switch (node.type) {
      case "paragraph": {
        const found = sentencesOf(inline(node.children, page));
        const first = found[0];
        // "… is at most $$x$$ where n is odd." is one sentence around a displayed formula.
        if (
          interrupted &&
          last !== undefined &&
          first !== undefined &&
          /^\p{Ll}/u.test(first.text)
        ) {
          last.text = `${last.text} ${first.text}`;
          last.sources.push(...first.sources);
          found.shift();
        }
        all.push(...found);
        last = found.at(-1) ?? last;
        interrupted = false;
        continue;
      }
      case "math":
      case "code": {
        const text = squeeze(node.type === "math" ? `$${node.value}$` : node.value);
        if (last !== undefined) last.sources.push(text);
        else if (says(text)) all.push({ text, sources: [text] });
        interrupted = true;
        continue;
      }
      case "heading": {
        const text = squeeze(inline(node.children, page).text);
        if (says(text) && !isTitle(text)) all.push({ text, sources: [text] });
        break;
      }
      case "list":
      case "blockquote": {
        const inside =
          node.type === "list"
            ? node.children.flatMap((item) => blocks(item.children, page, depth + 1))
            : blocks(node.children, page, depth + 1);
        lead(inside);
        all.push(...inside);
        break;
      }
      case "table": {
        const [head, ...rows] = node.children.map((row): Sentence => {
          const cells = row.children.map((cell) => inline(cell.children, page));
          return {
            text: squeeze(cells.map(({ text }) => text).join(" | ")),
            sources: cells.flatMap(({ text, notes }) => [text, ...notes.map((note) => note.text)]),
          };
        });
        const said = rows.filter(({ text }) => says(text));
        lead(said);
        if (head !== undefined && says(head.text)) all.push({ ...head, covers: said });
        all.push(...said);
        break;
      }
      case "html":
        all.push(...sentencesOf({ text: node.value, mask: node.value, notes: [], breaks: [] }));
        break;
      case "footnoteDefinition":
        all.push(...blocks(node.children, page, depth + 1));
        break;
      case "definition":
        page.definitions.push(node);
        break;
      default:
        break;
    }
    last = undefined;
    interrupted = false;
  }
  return all;
}

function notesOf(nodes: readonly RootContent[], found: Map<string, FootnoteDefinition>, depth = 0) {
  if (depth > MAX_DEPTH) return found;
  for (const node of nodes) {
    if (node.type === "footnoteDefinition" && !found.has(node.identifier.toUpperCase()))
      found.set(node.identifier.toUpperCase(), node);
    if ("children" in node) notesOf(node.children as RootContent[], found, depth + 1);
  }
  return found;
}

function read(source: string): Sentence[] {
  const tree = parseScientificMarkdown(source);
  const page: Page = {
    source,
    footnotes: notesOf(tree.children, new Map()),
    noteTexts: new Map(),
    used: new Set(),
    definitions: [],
  };
  const sentences = blocks(tree.children, page);
  // The Markdown face shows link definitions, the page does not. A name that no link uses, or a
  // title, would be text that only agents read.
  for (const { identifier, label, title } of page.definitions) {
    const text = squeeze(
      [page.used.has(identifier.toUpperCase()) ? "" : (label ?? identifier), title ?? ""].join(" "),
    );
    if (says(text)) sentences.push({ text, sources: [text] });
  }
  return sentences;
}

/** Every sentence of a synthesis, as a reader sees it. */
export function synthesisSentences(source: string): readonly SynthesisSentence[] {
  return read(source).map(({ text }, index) => ({ position: index + 1, text }));
}

/** Whether a text names an object from the validated anchors, in the version that they pin. */
export function namesAnchor(text: string, anchors: readonly SynthesisAnchor[]): boolean {
  return [...text.matchAll(OBJECT_ID)].some(([token]) => {
    const [id, version] = token.split("@");
    return anchors.some(
      ({ target_kind, target_id, target_version }) =>
        (id === target_id || (id === "S" && target_kind === "statement")) &&
        (version === undefined ||
          target_version === undefined ||
          Number(version) === target_version),
    );
  });
}

export interface SynthesisSentenceCheck {
  /** Sentences that name no anchor and that their author does not call background. */
  readonly open: readonly SynthesisSentence[];
  /** Marked sentences, as a reader sees them and in reading order. */
  readonly background: readonly SynthesisSentence[];
  /** Marks that fit no sentence without a reference: the text changed, or they never fitted. */
  readonly unknownMarks: readonly string[];
}

/** A mark is the text of its sentence, with or without the Markdown marks of the source. */
export function checkSynthesisSentences(
  source: string,
  anchors: readonly SynthesisAnchor[],
  marks: readonly string[] = [],
): SynthesisSentenceCheck {
  const known = new Map<string, boolean>();
  const named = ({ sources }: Sentence) =>
    sources.some((text) => {
      const found = known.get(text) ?? namesAnchor(text, anchors);
      known.set(text, found);
      return found;
    });
  const without = read(source).flatMap((sentence, index) =>
    named(sentence) || sentence.covers?.some(named) === true
      ? []
      : [{ position: index + 1, text: sentence.text }],
  );
  const texts = new Set(without.map(({ text }) => text));
  const marked = new Set<string>();
  const unknownMarks: string[] = [];
  // Marks repeat parts of the source. More text than that fits no sentence, and is not parsed.
  const fits = marks.reduce((sum, mark) => sum + mark.length, 0) <= source.length;
  for (const mark of marks) {
    const plain = squeeze(mark);
    const text = texts.has(plain)
      ? plain
      : fits
        ? [
            squeeze(
              read(mark)
                .map((sentence) => sentence.text)
                .join(" "),
            ),
          ].find((candidate) => texts.has(candidate))
        : undefined;
    if (text === undefined) unknownMarks.push(mark);
    else marked.add(text);
  }
  return {
    open: without.filter(({ text }) => !marked.has(text)),
    background: without.filter(({ text }) => marked.has(text)),
    unknownMarks,
  };
}
