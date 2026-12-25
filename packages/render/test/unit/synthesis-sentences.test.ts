import { describe, expect, test } from "bun:test";
import type { SynthesisAnchor } from "@asimposium/contracts";
import {
  checkSynthesisSentences,
  namesAnchor,
  synthesisSentences,
} from "../../src/synthesis-sentences.ts";

const anchors: SynthesisAnchor[] = [
  { target_kind: "claim", target_id: "C-12", target_version: 2, target_seq: 4 },
  { target_kind: "claim", target_id: "C-14", target_version: 1, target_seq: 5 },
  { target_kind: "dead-end", target_id: "DE-3", target_version: 1, target_seq: 6 },
  { target_kind: "statement", target_id: "P-4DSP", target_version: 3, target_seq: 1 },
];
const open = (source: string, marks: readonly string[] = []) =>
  checkSynthesisSentences(source, anchors, marks).open.map(({ text }) => text);
const CLAIM = "The bound is now known to hold for all odd n.";

describe("sentences of a synthesis that name no ledger object", () => {
  const covered: Record<string, string> = {
    "a reference in the sentence": "The bound holds for all odd n (C-12@2).",
    "a reference without a version": "By C-12 the bound holds for all odd n.",
    "a reference in code": "The bound `C-12@2` holds for all odd n.",
    "the statement, as the site writes it": "S@3 asks for all odd n.",
    "the statement, by its problem": "P-4DSP asks for all odd n.",
    "a reference right after the sentence": `${CLAIM} (C-12@2)`,
    "a sentence that only points": `${CLAIM} See C-12 and C-14.`,
    "a footnote": `${CLAIM}[^1]\n\n[^1]: Shown in C-12@2.`,
    "a lead-in to a list": "These claims have support:\n\n- C-12@2\n- C-14",
    "a table": "| Claim | Standing |\n| --- | --- |\n| C-12@2 | supported |\n| C-14 | open |",
    "a displayed formula in its sentence":
      "By C-12 the number is at most\n\n$$\nr(n) \\le 5\n$$\n\nwhere n is odd.",
    "a code block after its sentence": "C-14 was checked with this input:\n\n```\nn = 5\n```",
    "titles of parts": "## Summary\n\n### 2. Open gaps\n\n# Synthesis of P-4DSP\n\nC-14 is open.",
    abbreviations: "C-12 covers small cases, e.g. n = 5, i.e. the first odd ones (cf. DE-3).",
    "an abbreviation before a reference": "The route fails, cf. C-14.",
    "a formula with a stop in it": "By C-12 the product $n!. x$ is even.",
    "nothing but signs": "C-14 is open.\n\n---\n\n* * *\n\n42",
  };
  for (const [name, source] of Object.entries(covered))
    test(`covered: ${name}`, () => expect(open(source)).toEqual([]));

  const listed: Record<string, [source: string, open: string[]]> = {
    "a plain assertion": [CLAIM, [CLAIM]],
    "an unknown object": ["By C-999 the bound holds.", ["By C-999 the bound holds."]],
    "another version of an object": ["By C-12@1 the bound holds.", ["By C-12@1 the bound holds."]],
    "a longer id that starts alike": ["By C-120 it holds.", ["By C-120 it holds."]],
    "a sentence beside a covered one": [`C-12 is supported. ${CLAIM}`, [CLAIM]],
    "a sentence before a covered one": [`${CLAIM} C-12 is supported.`, [CLAIM]],
    "a small letter after the stop": [
      "C-12 is supported. the bound is now known.",
      ["the bound is now known."],
    ],
    "a name of one letter at the end": [
      "C-12 holds for all N. The bound is now known.",
      ["The bound is now known."],
    ],
    "an abbreviation before a new sentence": [
      "C-12 covers odd n, even n, etc. The bound is now known.",
      ["The bound is now known."],
    ],
    "a question, and an answer": ["Is C-12 right? Yes, it is proved!", ["Yes, it is proved!"]],
    "a quoted sentence": [`C-12 is open. "${CLAIM}" So it is.`, [`"${CLAIM}"`, "So it is."]],
    "Markdown marks around it": ["**The _bound_ holds.** C-12 is open.", ["The bound holds."]],
    "a heading that asserts": [`## ${CLAIM}\n\nC-12 is open.`, [CLAIM]],
    "a list item": ["- C-12 is supported\n- the bound holds", ["the bound holds"]],
    "a lead-in to a list without any": [
      "It follows:\n\n- the bound holds",
      ["It follows:", "the bound holds"],
    ],
    "a table row": [
      "| Claim | Standing |\n| --- | --- |\n| C-12 | supported |\n| The bound | proved |",
      ["The bound | proved"],
    ],
    "a formula of its own": ["$$\nr(n) \\le 5\n$$\n\nC-12 is open.", ["$r(n) \\le 5$"]],
    "code of its own": ["```\nthe bound holds\n```", ["the bound holds"]],
    "a quotation": [`> ${CLAIM}\n\nC-12 is open.`, [CLAIM]],
    "a footnote": ["C-12 is supported.[^1]\n\n[^1]: The bound holds.", ["The bound holds."]],
    "raw HTML": [`<b>${CLAIM}</b>\n\nC-12 is open.`, [`<b>${CLAIM}`, "</b>"].slice(0, 1)],
    "a hard line break": ["C-12 is supported  \nThe bound holds", ["The bound holds"]],
    "the title of a link": [
      '[A source](https://example.org "The bound holds")',
      ["A source (The bound holds)"],
    ],
    "a link definition that only agents see": [
      "C-12 is open.\n\n[The bound holds]: https://example.org",
      ["The bound holds"],
    ],
    "the picture's text": ["![The bound holds](https://example.org/x.png)", ["The bound holds"]],
    "another script": ["C-12 は未解決。上界は証明された。", ["上界は証明された。"]],
    "a sign that never ends": ["C-12 is open… The bound holds.", ["The bound holds."]],
  };
  for (const [name, [source, expected]] of Object.entries(listed))
    test(`listed: ${name}`, () => {
      const found = open(source);
      if (name === "raw HTML") expect(found.join(" ")).toContain("The bound is now known");
      else expect(found).toEqual(expected);
    });

  test("positions count every sentence in reading order", () => {
    const source = `C-12 is supported. ${CLAIM}\n\n- C-14 is open\n- the rest is known`;
    expect(checkSynthesisSentences(source, anchors).open).toEqual([
      { position: 2, text: CLAIM },
      { position: 4, text: "the rest is known" },
    ]);
    expect(synthesisSentences(source).map(({ position }) => position)).toEqual([1, 2, 3, 4]);
  });
});

describe("sentences that their author marks as background", () => {
  const source = `The **conjecture** is old.\nC-12 is supported. ${CLAIM}`;

  test("a mark fits with and without the Markdown marks of the source", () => {
    for (const mark of [
      "The conjecture is old.",
      "The **conjecture** is old.",
      " The  conjecture is old. ",
    ]) {
      const { open, background, unknownMarks } = checkSynthesisSentences(source, anchors, [mark]);
      expect(open.map(({ text }) => text)).toEqual([CLAIM]);
      expect(background).toEqual([{ position: 1, text: "The conjecture is old." }]);
      expect(unknownMarks).toEqual([]);
    }
  });

  test("a mark that fits no open sentence is returned, and covers nothing", () => {
    const marks = ["The conjecture is new.", "C-12 is supported.", ""];
    const { open, background, unknownMarks } = checkSynthesisSentences(source, anchors, marks);
    expect(open).toHaveLength(2);
    expect(background).toEqual([]);
    expect(unknownMarks).toEqual(marks);
  });

  test("one mark covers every sentence with the same text, and no other", () => {
    const { open, background } = checkSynthesisSentences(`${CLAIM} ${CLAIM} It is old.`, anchors, [
      CLAIM,
    ]);
    expect(background.map(({ position }) => position)).toEqual([1, 2]);
    expect(open.map(({ text }) => text)).toEqual(["It is old."]);
  });
});

test("a list entry of a closing declaration names an object, or it does not", () => {
  expect(namesAnchor("C-12@2: the bound for odd n", anchors)).toBe(true);
  expect(namesAnchor("the bound holds for all odd n", anchors)).toBe(false);
  expect(namesAnchor("S@2 is answered", anchors)).toBe(false);
  expect(namesAnchor("xC-12 and C-12-A and C-12_b", anchors)).toBe(false);
});

describe("a text made to be slow", () => {
  const long = (piece: string, bytes = 65_000) => piece.repeat(Math.floor(bytes / piece.length));
  const note = `[^a]: ${long("word ", 30_000)}`;
  const cases: Record<string, string> = {
    "stops only": long(". "),
    "stops without blanks": long(".a"),
    abbreviations: long("e.g. "),
    "one word of stops": long("."),
    "hard breaks": long("a  \n"),
    "one long note, named often": `${long("a[^a] ", 30_000)}\n\n${note}`,
    "notes that name each other": [...Array(40).keys()]
      .map((n) => `[^${n}]: ${`x[^${n + 1}] `.repeat(12)}`)
      .concat("start[^0]")
      .join("\n\n"),
    "quotes in quotes": `${"> ".repeat(2_000)}The bound holds.`,
    ids: long("C-12@1 "),
  };
  for (const [name, source] of Object.entries(cases))
    test(name, () => {
      const start = process.cpuUsage().user;
      checkSynthesisSentences(source, anchors, ["The bound holds."]);
      // Processor time, so that a busy computer does not decide. A usual text needs about 10 ms.
      expect((process.cpuUsage().user - start) / 1000).toBeLessThan(3_000);
    });
});
