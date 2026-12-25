/**
 * Removing the text of public objects for good (asimposiumorg-r8l). Hiding can be
 * undone; this cannot. The event keeps its number, author, type, time and digest, so
 * the chain and every checkpoint still verify. This module decides what is text, finds
 * every place that holds it, and builds the one transaction that clears them all. The
 * operator command and the replay after a restore both use it.
 *
 * Nothing in here logs, returns or throws a removed text.
 */
import {
  type AdminContentRemovalResponse,
  CONTENT_REMOVAL_MAX_EVENTS,
  CONTENT_REMOVAL_MAX_ROWS,
  type ContentRemovalCategory,
  canonicalJson,
  LOW_SUBSTANCE_DEAD_END,
  REMOVED_TEXT_MARKER,
} from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement, R2Bucket } from "@cloudflare/workers-types";
import { reviewCarriesWeight } from "../ledger/review-weight.ts";
import { type AuthoredText, authoredText, normHash } from "../split/policy.ts";
import { casKeyForHash, storeWorkshopBody } from "./cas.ts";
import { claimContentDigest } from "./claim-version.ts";
import {
  checkedD1Batch,
  checkedD1Rows,
  eventContentHiddenSql,
  REDACTED_PAYLOAD_JSON,
} from "./public-content.ts";

type Json = Record<string, unknown>;
const MARK = REMOVED_TEXT_MARKER;
const MARK_SQL = `'${MARK}'`;

/** What a row loses. Nothing outside these columns ever changes. */
interface Clearing {
  /** Text columns that always hold something. */
  readonly text?: readonly string[];
  /** Text columns that may be empty. What was empty stays empty. */
  readonly optional?: readonly string[];
  /** Other columns, each with its value in SQL. */
  readonly other?: Readonly<Record<string, string>>;
}
const clearingSql = ({ text = [], optional = [], other = {} }: Clearing) =>
  [
    ...text.map((column) => `${column} = ${MARK_SQL}`),
    ...optional.map((column) => `${column} = iif(${column} IS NULL, NULL, ${MARK_SQL})`),
    ...Object.entries(other).map(([column, value]) => `${column} = ${value}`),
  ].join(", ");
const clearedColumns = ({ text = [], optional = [], other = {} }: Clearing) => [
  ...text,
  ...optional,
  ...Object.keys(other),
];

export class ContentRemovalError extends Error {
  readonly code: "TOO_LARGE" | "CHANGED_MEANWHILE" | "UNAVAILABLE";
  constructor(code: "TOO_LARGE" | "CHANGED_MEANWHILE" | "UNAVAILABLE") {
    super(`CONTENT_REMOVAL_${code}`);
    this.code = code;
    this.name = "ContentRemovalError";
  }
}

/** One event whose text goes, with its content as it still stands. */
export interface RemovalEvent {
  readonly id: string;
  readonly problemId: string;
  readonly seq: number;
  readonly type: string;
  readonly objectKind: string;
  readonly objectId: string | null;
  readonly objectVersion: number | null;
  readonly payloadSha256: string;
  readonly fellowId: string | null;
  readonly sponsorId: string | null;
  readonly payload: Json;
}

/** What is kept of an event: everything a projection needs except its text. */
export interface RetainedContent {
  readonly payload: Json;
  readonly norm_hash?: string;
  readonly content_digest?: string;
}

/* ------------------------------------------------------------------ text or not */

/** Fields whose value is an id, a time, a digest or a word from a closed list. */
const STRUCTURAL_KEYS: ReadonlySet<string> = new Set([
  "action",
  "admission_mode",
  "author_fellow_id",
  "bears_on_id",
  "bears_on_kind",
  "citation_id",
  "claim_id",
  "closed_by",
  "commentary_id",
  "computed_class",
  "conflict_id",
  "content_digest",
  "coverage_digest",
  "created_at",
  "created_by_fellow_id",
  "dead_end_id",
  "decision",
  "digest",
  "direction",
  "directive_id",
  "disputed_by",
  "event_id",
  "expected_last_event_id",
  "fellow_id",
  "gap_id",
  "hypothesis_id",
  "id",
  "independence_policy",
  "killed_by_evidence_id",
  "kind",
  "lease_id",
  "leased_at",
  "leased_by",
  "leased_until",
  "locator_kind",
  "mode",
  "norm_hash",
  "object_id",
  "object_kind",
  "object_ref",
  "operation",
  "origin",
  "outcome",
  "previous_status",
  "problem_id",
  "publication_event_id",
  "published_by_principal_id",
  "question_id",
  "reaches",
  "recorded_at",
  "resolution_direction",
  "resolved_at",
  "resolved_by_object",
  "retraction_id",
  "retraction_kind",
  "retrieved_at",
  "scope_id",
  "selected_hypothesis_id",
  "session_id",
  "source",
  "source_fellow_id",
  "source_kind",
  "source_provenance",
  "sponsor_id",
  "status",
  "steward_accepted_by",
  "successor_hypothesis_id",
  "supersedes_commentary_id",
  "supersedes_dead_end_id",
  "synthesis_id",
  "target",
  "target_claim_id",
  "target_digest",
  "target_event_id",
  "target_id",
  "target_kind",
  "target_object",
  "target_sponsor_id",
  "tier",
  "updated_at",
  "verdict",
]);
/** Containers whose own fields are judged one by one. */
const CONTAINER_KEYS: ReadonlySet<string> = new Set([
  "admitted_version",
  "claims",
  "dependency_pins",
  "disclosures",
  "governance",
  "problem",
  "publication_review",
  "retry_when",
  "revision_review",
  "source",
  "stewards",
  "target",
]);
/** Who wrote it (Rule A3), and the pins that prove a concession. Never text. */
const VERBATIM_KEYS: ReadonlySet<string> = new Set([
  "acting_principal",
  "concession",
  "scientific_author",
]);
const STRUCTURAL_VALUE = /^[A-Za-z0-9][A-Za-z0-9._:@/#+-]{0,199}(?![\s\S])/;
const FLAG_VALUE = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*(?![\s\S])/;
/** What the server noted about a source, `p8_model_memory_caps_at_assertion` for one. */
const COERCION_FLAG = /^[a-z][a-z0-9]*(?:[-_][a-z0-9]+)*(?![\s\S])/;
const OBJECT_REFERENCE = /^(?:P-[A-Z0-9-]+\/)?[A-Z]+-[A-Z0-9]+(?:@[0-9]+)?(?![\s\S])/;
const DIGEST = /^(?:sha256:)?[0-9a-f]{64}(?![\s\S])/;
/** The rubric values that say what a review found, not why (ledger/review-weight.ts). */
const FINDINGS: ReadonlySet<unknown> = new Set(["statement-defect", "statement-fails-review"]);

const isObject = (value: unknown): value is Json =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The "norm hash" of a citation is its address or title in plain words, no digest. */
const isStructural = (key: string, value: string): boolean =>
  key === "norm_hash"
    ? DIGEST.test(value)
    : STRUCTURAL_KEYS.has(key) && STRUCTURAL_VALUE.test(value);

function collectTexts(value: unknown, texts: Set<string>): void {
  if (typeof value === "string") texts.add(value);
  else if (Array.isArray(value)) for (const item of value) collectTexts(item, texts);
  else if (isObject(value))
    for (const [key, item] of Object.entries(value))
      if (typeof item !== "string" || !isStructural(key, item)) collectTexts(item, texts);
}

/** The same shape with every string replaced, for values a reader needs non-empty. */
export function blankText(value: unknown): unknown {
  if (typeof value === "string") return MARK;
  if (Array.isArray(value)) return value.slice(0, 1).map(blankText);
  if (isObject(value))
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, blankText(item)]));
  return value;
}

function keepStructure(value: Json, texts: Set<string>): Json {
  const kept: Json = {};
  for (const [key, item] of Object.entries(value)) {
    if (VERBATIM_KEYS.has(key) || item === null || ["number", "boolean"].includes(typeof item)) {
      kept[key] = item;
    } else if (typeof item === "string") {
      const structural = isStructural(key, item);
      if (!structural) texts.add(item);
      kept[key] = structural ? item : MARK;
    } else if (CONTAINER_KEYS.has(key)) {
      const inner = (part: unknown) => (isObject(part) ? keepStructure(part, texts) : null);
      kept[key] = Array.isArray(item) ? item.map(inner) : inner(item);
    } else if (key === "famous_guardrail" || key === "resolution_no_claim_boundary") {
      // The guard still binds after its wording is gone, so it may not vanish.
      collectTexts(item, texts);
      kept[key] = blankText(item);
    } else if (Array.isArray(item)) {
      const allowed =
        key === "coercion_flags" || key === "areas"
          ? (part: unknown) =>
              typeof part === "string" && (key === "areas" ? FLAG_VALUE : COERCION_FLAG).test(part)
          : key === "rubric"
            ? (part: unknown) => FINDINGS.has(part)
            : key === "target_refs"
              ? (part: unknown) => typeof part === "string" && OBJECT_REFERENCE.test(part)
              : () => false;
      for (const part of item) if (!allowed(part)) collectTexts(part, texts);
      kept[key] = item.filter(allowed);
    } else {
      collectTexts(item, texts);
      kept[key] = {};
    }
  }
  return kept;
}

/** Split one payload into what stays and the texts that go. */
export function splitContent(type: string, payload: Json): { kept: Json; texts: Set<string> } {
  const texts = new Set<string>();
  const kept = keepStructure(payload, texts);
  if (type === "review.created") {
    // A review that carried weight must keep it and an empty one must stay empty:
    // no standing may rise or fall because a wording is gone.
    const weighty = reviewCarriesWeight({
      basis: payload.basis,
      capableOfFailure: payload.capable_of_failure,
      bodyMd: payload.body_md,
    });
    if ("capable_of_failure" in payload) kept.capable_of_failure = weighty ? MARK : null;
    kept.rubric = Array.isArray(kept.rubric) ? kept.rubric : [];
  }
  if (type === "dead_end.recorded" && JSON.stringify(payload).includes(LOW_SUBSTANCE_DEAD_END))
    kept.flags = [LOW_SUBSTANCE_DEAD_END];
  if (type === "citation.recorded" || type === "citation.corrected")
    kept.norm_hash = `citation:removed:${payload.citation_id}@${Number(payload.version ?? 1)}`;
  return { kept, texts };
}

async function sha256Hex(text: string): Promise<string> {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return Array.from(new Uint8Array(bytes), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** What a projection is rebuilt from once the text is gone. Digests are taken now,
 * because nothing can compute them later. */
export async function retainContent(type: string, payload: Json): Promise<RetainedContent> {
  const { kept } = splitContent(type, payload);
  const statement = payload.statement;
  if ((type === "claim.created" || type === "claim.revised") && typeof statement === "string") {
    const falsifier = typeof payload.falsifier === "string" ? payload.falsifier : null;
    return {
      payload: kept,
      norm_hash: await normHash(statement),
      content_digest: await claimContentDigest(
        { kind: String(payload.kind), statement, falsifier },
        sha256Hex,
      ),
    };
  }
  const problem = payload.problem;
  if (isObject(problem) && typeof problem.statement === "string")
    return { payload: kept, norm_hash: await normHash(problem.statement) };
  return { payload: kept };
}

/** True when the event holds text at all. A lease release or a relation does not. */
export function holdsText(type: string, payload: Json): boolean {
  return splitContent(type, payload).texts.size > 0;
}

/** Screening cases: the text itself, and what stood next to somebody else's text. */
const SCREENING_CASES = [
  { cases: "screening_cases", appeals: "screening_case_appeals", author: "fellow_id" },
  {
    cases: "sponsor_screening_cases",
    appeals: "sponsor_screening_case_appeals",
    author: "sponsor_id",
  },
] as const;

const jsonRows = async <T>(statement: D1PreparedStatement): Promise<T[]> =>
  checkedD1Rows(await statement.all<T>(), "CONTENT_REMOVAL_READ_UNAVAILABLE");

/* ------------------------------------------------------- the same words, and copies */

/** What stands for a character, not for a letter: a line break as JSON writes it, also inside
 * JSON inside JSON, and an entity of HTML. */
const UNSAID = /\\+(?:[nrtbf]|u[0-9a-f]{4})|&(?:[a-z]+|#\d+|#x[0-9a-f]+);/gi;
const spaces = (found: string) => " ".repeat(found.length);
const blankUnsaid = (value: string) => value.replace(UNSAID, spaces);
/** Where a link of Markdown leads. The sentence around it says the same without. */
const LINK_TARGET = /(?<=\])\([^()\s]*\)/g;
const NO_LETTERS = /[^\p{L}\p{N}]+/gu;
const MARKS = /\p{M}*/uy;
const otherLetters = new Map<string, string>();
/** The letters of one character: ² is 2, ½ is 12, Ü is u, and ß is ss. */
function lettersOf(char: string): string {
  let said = otherLetters.get(char);
  if (said === undefined) {
    said = char.normalize("NFKD").toUpperCase().toLowerCase().replace(NO_LETTERS, "");
    if (otherLetters.size < 5_000) otherLetters.set(char, said);
  }
  return said;
}

/**
 * What a text says, and where each of its letters stands: its letters and digits alone, small.
 * Spaces, line breaks, punctuation, markup, characters that nobody sees and other forms of the
 * same letter make no other text. The search for copies, the comparison of a text that is sent
 * again and the replay on a restored database all use this one form.
 */
function read(value: string): { readonly said: string; readonly at: readonly number[] } {
  const plain = blankUnsaid(value);
  let said = "";
  const at: number[] = [];
  for (let index = 0; index < plain.length; ) {
    const code = plain.codePointAt(index) as number;
    const capital = code >= 65 && code <= 90;
    if (code < 128) {
      if (capital || (code >= 97 && code <= 122) || (code >= 48 && code <= 57)) {
        said += String.fromCharCode(capital ? code + 32 : code);
        at.push(index);
      }
      index += 1;
      continue;
    }
    const char = String.fromCodePoint(code);
    const letters = lettersOf(char);
    said += letters;
    for (let each = 0; each < letters.length; each += 1) at.push(index);
    index += char.length;
  }
  return { said, at };
}
const letters = (value: string) => read(value).said;

/** Shorter texts are too common to look for, and too easy to guess from a digest. In bytes,
 * because one Chinese character says more than one letter. */
const WHOLE_FIELD_BYTES = 20;
const SENTENCE_BYTES = 32;
const bytesOf = (said: string) => new TextEncoder().encode(said).length;

const SENTENCE_BREAK = /(?<=[.!?][^\p{L}\p{N}\s]{0,3})\s+|(?<=[。！？])/u;
/** "Statement: …", "b) …": what somebody writes in front of a sentence that they repeat. */
const LABEL =
  /^[^\p{L}\p{N}]*(?:[\p{L}\p{N}][^:：]{0,39}[:：]|[\p{L}\p{N}]{1,3}[.)])(?=[^\p{L}\p{N}])/u;

/**
 * The parts of a text that somebody can repeat alone, each by what it says: every paragraph,
 * line, table cell and sentence, also one that runs over a line break, and each of them without
 * the label in front of it and without the addresses of its links. The value is the part as it
 * is written.
 */
function partsOf(text: string, bytes: number): Map<string, string> {
  const written = new Set([text]);
  for (const paragraph of text.split(/(?:\r?\n[^\p{L}\p{N}\r\n]*){2,}/u))
    for (const line of new Set([paragraph, ...paragraph.split(/\r?\n/)]))
      for (const cell of new Set([line, ...line.split("|")]))
        for (const part of [cell, ...cell.split(SENTENCE_BREAK)])
          for (const said of new Set([part, part.replace(LINK_TARGET, "")]))
            written.add(said).add(said.replace(LABEL, ""));
  const parts = new Map<string, string>();
  for (const part of written) {
    const said = letters(part);
    if (bytesOf(said) >= bytes) parts.set(said, part);
  }
  return parts;
}

interface Search {
  /** What goes from a private copy, by what it says, the longest first. */
  readonly passages: readonly string[];
  /** For SQL: the longest words of each passage, and how many of them make a copy possible. */
  readonly terms: string;
  /** For SQL: each passage exactly as it was published, plain and inside JSON. */
  readonly exact: string;
  /** Texts nobody looked for: too short, or beyond the longest ones. */
  readonly short: number;
  readonly further: number;
}
const MAX_FIELDS = 240;
const MAX_PARTS = 160;
const WORDS_OF_A_PASSAGE = 3;
/** A long text is also known by its beginning. */
const BEGINNING = 300;
const longestFirst = (a: string, b: string) => b.length - a.length || (a < b ? -1 : 1);
const lowerAscii = (value: string) =>
  value.replace(/[A-Z]+/g, (capitals) => capitals.toLowerCase());

/** Characters that nobody sees and that can stand inside a word: the soft hyphen, the joiners
 * and spaces without width, and the byte order mark. */
const INSIDE_A_WORD = [0xad, 0x200b, 0x200c, 0x200d, 0x2060, 0xfeff];
const UNSEEN = new RegExp(`[${String.fromCharCode(...INSIDE_A_WORD)}]`, "g");
const NOT_ASCII = /[^\p{ASCII}]/u;
const WORD = /[a-z0-9]{2,}|[^\p{ASCII}\p{P}\p{S}\p{Z}\p{C}\p{M}]+/gu;
/** The longest words of a passage, as SQL finds them. SQLite makes only A to Z small, so other
 * alphabets are looked for in small and in capital letters too. */
function termsOf(written: string): (string | number | null)[][] {
  const plain = blankUnsaid(written).replace(UNSEEN, "");
  const composed = plain.normalize("NFC");
  const forms = NOT_ASCII.test(plain)
    ? new Set([plain, composed, composed.toLowerCase(), composed.toUpperCase()])
    : [plain];
  return [...forms].flatMap((form) => {
    const words = (lowerAscii(form).match(WORD) ?? []).flatMap((word) =>
      NOT_ASCII.test(word) ? (word.match(/.{1,6}/gsu) ?? []) : [word],
    );
    const longest = [...new Set(words)]
      .sort((a, b) => bytesOf(b) - bytesOf(a) || (a < b ? -1 : 1))
      .slice(0, WORDS_OF_A_PASSAGE);
    if (longest.length === 0) return [];
    const none = Array.from({ length: WORDS_OF_A_PASSAGE - longest.length }, () => null);
    return [[longest.length === WORDS_OF_A_PASSAGE ? 2 : 1, ...longest, ...none]];
  });
}

/**
 * SQL cannot read a text as `read` does. It only chooses the rows that hold two of the three
 * longest words of a passage; what a chosen row says is decided here, by `says`. A copy in which
 * two of these words are written with other letters is not found.
 */
function searchFor(texts: Iterable<string>, least = WHOLE_FIELD_BYTES): Search {
  const fields = new Map<string, string>();
  const parts = new Map<string, string>();
  let short = 0;
  for (const text of texts) {
    // One coined word, such as constructed-counterexample, is a term that many use: finding it
    // elsewhere does not make a copy.
    if (text === MARK || FLAG_VALUE.test(text.trim())) continue;
    const said = letters(text);
    if (bytesOf(said) >= least) fields.set(said, text);
    else if (said !== "") short += 1;
    for (const [part, written] of partsOf(text, SENTENCE_BYTES))
      if (part !== said) parts.set(part, written);
  }
  const chosen = new Map<string, string>();
  const choose = (from: ReadonlyMap<string, string>, most: number): number => {
    const open = [...from].filter(([said]) => !chosen.has(said));
    open.sort(([a], [b]) => longestFirst(a, b));
    for (const [said, written] of open.slice(0, most)) chosen.set(said, written);
    return Math.max(0, open.length - most);
  };
  const further = choose(fields, MAX_FIELDS) + choose(parts, MAX_PARTS);
  const beginnings = [...chosen.values()].map((text) => {
    const { at } = read(text);
    return (at.length > BEGINNING ? text.slice(0, (at[BEGINNING - 1] as number) + 1) : text).trim();
  });
  // A row that holds a longer passage holds the shorter ones inside it too, so SQL looks for
  // those alone. This is what a search in a large table costs.
  const smallest = new Map<string, string>();
  for (const [said, written] of [...beginnings, ...chosen.values()]
    .map((text) => [letters(text), text] as const)
    .sort(([a], [b]) => longestFirst(b, a)))
    if (![...smallest.keys()].some((inside) => said.includes(inside))) smallest.set(said, written);
  return {
    passages: [
      ...new Set([...chosen.keys()].flatMap((said) => [said, said.slice(0, BEGINNING)])),
    ].sort(longestFirst),
    terms: JSON.stringify([...smallest.values()].flatMap(termsOf)),
    exact: JSON.stringify([
      ...new Set(
        beginnings.flatMap((text) => [text, JSON.stringify(text).slice(1, -1)]).map(lowerAscii),
      ),
    ]),
    short,
    further,
  };
}

/** Where these passages stand in a value. A value that was cut off can end inside one. */
function placesIn(value: string, passages: readonly string[]): [start: number, end: number][] {
  const linked = value.replace(LINK_TARGET, spaces);
  return [
    ...placesOf(value, read(value), passages),
    ...(linked === value ? [] : placesOf(value, read(linked), passages)),
  ];
}
function placesOf(
  value: string,
  { said, at }: ReturnType<typeof read>,
  passages: readonly string[],
): [start: number, end: number][] {
  const places: [start: number, end: number][] = [];
  const add = (from: number, to: number) => {
    let start = at[from] as number;
    // Inside JSON the backslashes before a character belong to it.
    while (value[start - 1] === "\\") start -= 1;
    const last = at[to - 1] as number;
    MARKS.lastIndex = last + String.fromCodePoint(value.codePointAt(last) as number).length;
    MARKS.test(value);
    places.push([start, Math.max(MARKS.lastIndex, last + 1)]);
  };
  for (const passage of passages) {
    for (let found = said.indexOf(passage); found >= 0; found = said.indexOf(passage, found + 1))
      add(found, found + passage.length);
    const cut = said.lastIndexOf(passage.slice(0, SENTENCE_BYTES));
    if (cut >= 0 && said.length - cut < passage.length && passage.startsWith(said.slice(cut)))
      add(cut, said.length);
  }
  return places;
}
const says = (value: string, passages: readonly string[]) => placesIn(value, passages).length > 0;

function cutFrom(value: string, passages: readonly string[]): string {
  const places = placesIn(value, passages);
  if (places.length === 0) return value;
  places.sort(([a], [b]) => a - b);
  const kept: string[] = [];
  let from = 0;
  for (let index = 0; index < places.length; ) {
    const [start, first] = places[index] as [number, number];
    let end = first;
    for (index += 1; index < places.length; index += 1) {
      const [again, further] = places[index] as [number, number];
      if (again > end) break;
      end = Math.max(end, further);
    }
    kept.push(value.slice(from, start), end - start < MARK.length ? "[removed]" : MARK);
    from = end;
  }
  return kept.join("") + value.slice(from);
}
/** The value without these texts. Everything else in it stays as it is, and it never
 * becomes longer, so it still fits where it stood. */
export const withoutPassages = (value: string, texts: readonly string[]): string =>
  cutFrom(value, texts.map(letters));

/** The same for a column that holds JSON. Only its strings are cut, so it stays JSON with
 * every field. Null when the words are still there, spelled by its structure: then nobody
 * can cut them out, and the column goes. */
export function jsonWithoutPassages(value: string, texts: readonly string[]): string | null {
  const passages = texts.map(letters);
  if (!says(value, passages)) return value;
  const cut = (item: unknown): unknown => {
    if (typeof item === "string") return cutFrom(item, passages);
    if (Array.isArray(item)) return item.map(cut);
    if (isObject(item))
      return Object.fromEntries(Object.entries(item).map(([key, part]) => [key, cut(part)]));
    return item;
  };
  let parsed: unknown;
  try {
    parsed = JSON.parse(value);
  } catch {
    return null;
  }
  const kept = JSON.stringify(cut(parsed));
  return says(kept, passages) ? null : kept;
}

/** What an event says, as opposed to what stands next to it. A falsifier is often one
 * common sentence that somebody else uses too. */
function mainText({ payload }: RemovalEvent, texts: ReadonlySet<string>): string {
  for (const key of ["statement", "body_md", "body"])
    if (typeof payload[key] === "string") return payload[key];
  return [...texts].sort(longestFirst)[0] ?? "";
}

/** The operator's reason stays for good, so it may not repeat even a short text. */
export function repeatsRemovedText(
  reason: string,
  { texts, search }: Pick<RemovalPlan, "texts" | "search">,
): boolean {
  const short = [...texts].filter((text) => !FLAG_VALUE.test(text.trim())).map(letters);
  return says(reason, [...search.passages, ...short.filter((said) => said.length >= 5)]);
}

/* -------------------------------------------------- a removed text is sent again */

/** Digests by which one removed text is known again after its words are gone: of the
 * whole, and of each part that somebody can repeat alone. */
export interface TextDigests {
  readonly whole: string;
  readonly parts: readonly string[];
  /** Whether it is what the object says, or stands next to it, as a falsifier does. */
  readonly main: boolean;
}

/** Digest → the part as it is written. */
const digestsOf = async (parts: ReadonlyMap<string, string>): Promise<Map<string, string>> =>
  new Map(
    await Promise.all(
      [...parts].map(async ([said, written]) => [await sha256Hex(said), written] as const),
    ),
  );
const partsOfAll = (texts: Iterable<string>, bytes: number): Map<string, string> =>
  new Map([...texts].flatMap((text) => [...partsOf(text, bytes)]));

/** What a removal keeps to know its texts again. A short text could be guessed from its
 * digest and is left out. */
export async function removedTextDigests(
  texts: Iterable<string>,
  mainTexts: ReadonlySet<string> = new Set(),
): Promise<TextDigests[]> {
  const digests = new Map<string, TextDigests>();
  for (const text of texts) {
    const said = letters(text);
    if (text === MARK || bytesOf(said) < WHOLE_FIELD_BYTES) continue;
    const whole = await sha256Hex(said);
    const parts = [...(await digestsOf(partsOf(text, SENTENCE_BYTES))).keys()];
    digests.set(whole, {
      whole,
      parts: parts.filter((part) => part !== whole).sort(),
      main: mainTexts.has(text) || digests.get(whole)?.main === true,
    });
  }
  return [...digests.values()].sort((a, b) => (a.whole < b.whole ? -1 : 1));
}

/** More of them are not looked for, and count as gone. */
const MAX_STANDING_TEXTS = 40;
const MAX_STANDING_PLACES = 200;
/**
 * Those of these texts that everybody could read elsewhere in the ledger when they were
 * removed, and still can. Many use the same falsifier or the same introduction, and such
 * words do not tell which text was removed. The operator was shown every such place. A place
 * that came later does not count: whoever hides the words in a longer sentence would
 * otherwise free them for everybody.
 */
async function stillPublic(
  db: D1Database,
  texts: readonly { readonly text: string; readonly removedAt: string }[],
): Promise<ReadonlySet<string>> {
  const asked = texts.slice(0, MAX_STANDING_TEXTS);
  const places = await jsonRows<{ payload_json: string; created_at: string }>(
    db
      .prepare(
        `${TERMS}, content AS MATERIALIZED (
           SELECT e.id, e.created_at, ${haystack(["c.payload_json"])} AS hay FROM events e
             JOIN event_content c ON c.event_id = e.id AND c.payload_sha256 = e.payload_sha256
             JOIN problems p ON p.id = e.problem_id
            WHERE c.redacted_at IS NULL AND e.seq <= p.public_seq AND p.status <> 'private-draft'
              AND e.created_at < ?2 AND NOT ${eventContentHiddenSql("e")})
         SELECT content.created_at, stored.payload_json FROM content
           JOIN event_content stored ON stored.event_id = content.id
          WHERE ${holds("hay")} ORDER BY content.created_at LIMIT ${MAX_STANDING_PLACES}`,
      )
      .bind(
        JSON.stringify(asked.flatMap(({ text }) => termsOf(text))),
        asked
          .map(({ removedAt }) => removedAt)
          .sort()
          .at(-1) ?? "",
      ),
  );
  return new Set(
    asked
      .filter(({ text, removedAt }) =>
        places.some(
          (place) => place.created_at < removedAt && says(place.payload_json, [letters(text)]),
        ),
      )
      .map(({ text }) => text),
  );
}

/** Newer decisions of a person that are compared. With more, the text stays held. */
const MAX_NEWER_RELEASES = 200;
const PERSONS_RELEASES = SCREENING_CASES.map(
  ({ cases, appeals }) => `SELECT
      coalesce(json_extract(c.contextual_input_json, '$.current_candidate.statement'),
        json_extract(c.candidate_json, '$.statement')) AS statement,
      coalesce(json_extract(c.contextual_input_json, '$.current_candidate.falsifier'),
        json_extract(c.candidate_json, '$.falsifier')) AS falsifier,
      coalesce(a.decided_at, c.decided_at) AS released_at
    FROM ${cases} c LEFT JOIN ${appeals} a ON a.case_id = c.case_id AND a.state = 'released'
    WHERE (c.state = 'released' AND c.decided_by <> ?2)
      OR (c.state = 'rejected' AND a.decided_by <> ?2)`,
).join(" UNION ALL ");

/** True when an operator removed a file with these bytes for good. Only the first removal of
 * its last publication deletes a file, so a file that others still use is not meant. */
export async function removedFileNeedsPerson(db: D1Database, sha256: string): Promise<boolean> {
  const found = await db
    .prepare(
      "SELECT EXISTS (SELECT 1 FROM content_redaction_files WHERE sha256 = ? AND state <> 'still-used') AS removed",
    )
    .bind(sha256)
    .first<{ removed: number }>();
  if (found === null) throw new Error("CONTENT_REMOVAL_READ_UNAVAILABLE");
  return found.removed === 1;
}

/**
 * True when an operator removed a text of this statement for good, or one of its longer
 * sentences, and no person has released these words since. It binds every author on every
 * problem: a text that endangers somebody does not become harmless when another account
 * sends it. The removal and the releases are decisions of persons, and the newest one
 * counts. A screen that passes the text, or a hold that ended because an outage was over,
 * is no such decision. A release frees the sentences that the person read, for everybody,
 * and no other sentence of the removed text.
 */
export async function removedTextNeedsPerson(
  db: D1Database,
  sent: AuthoredText,
  automaton: string,
): Promise<boolean> {
  const said = await digestsOf(partsOfAll(sent.texts, WHOLE_FIELD_BYTES));
  const rows = await jsonRows<{ digest: string; removed_at: string }>(
    db
      .prepare(
        `SELECT t.text_digest AS digest, MAX(r.created_at) AS removed_at
           FROM content_removed_texts t JOIN content_removals r ON r.removal_id = t.removal_id
          WHERE t.text_digest IN (SELECT value FROM json_each(?)) GROUP BY t.text_digest`,
      )
      .bind(JSON.stringify([...said.keys()])),
  );
  if (rows.length === 0) return false;
  const known = rows.map(({ digest, removed_at: removedAt }) => ({
    digest,
    text: said.get(digest) ?? "",
    removedAt,
  }));
  const standing = await stillPublic(db, known);
  const removed = known.filter(({ text }) => !standing.has(text));
  const oldest = removed.map(({ removedAt }) => removedAt).sort()[0];
  if (oldest === undefined) return false;
  const releases = await jsonRows<{
    statement: string | null;
    falsifier: string | null;
    released_at: string;
  }>(
    db
      .prepare(
        `SELECT statement, falsifier, released_at FROM (${PERSONS_RELEASES}) WHERE released_at > ?1
          ORDER BY released_at DESC LIMIT ${MAX_NEWER_RELEASES}`,
      )
      .bind(oldest, automaton),
  );
  /** The newest release of each sentence. The newest cases come first. */
  const released = new Map<string, string>();
  for (const { statement, falsifier, released_at: at } of releases) {
    if (statement === null) continue;
    const parts = partsOfAll(authoredText(statement, falsifier).texts, WHOLE_FIELD_BYTES);
    for (const digest of (await digestsOf(parts)).keys())
      if (!released.has(digest)) released.set(digest, at);
  }
  return removed.some(({ digest, removedAt }) => (released.get(digest) ?? "") <= removedAt);
}

/* ------------------------------------------- the object's own rows in the ledger */

interface OwnRows {
  readonly table: string;
  /** The row's name in the answer and in every trigger of migration 0191. */
  readonly key: string;
  /** How an event names the row. */
  readonly match: string;
  /** What goes, or null when the whole row is a copy and is deleted. */
  readonly set: Clearing | null;
}

const retainedOf = (type: string, table: string, id: string, path: string) =>
  `(SELECT json_extract(kept.retained_json, '$.payload.${path}')
    FROM events source JOIN content_redactions kept ON kept.event_id = source.id
    WHERE source.problem_id = ${table}.problem_id AND source.object_id = ${table}.${id}
      AND source.type = '${type}')`;

const CITATION_TEXT: Clearing = {
  text: ["title"],
  optional: ["locator", "canonical_locator", "excerpt"],
  other: {
    authors_json: "'[]'",
    norm_hash: "'citation:removed:' || citation_id || '@' || version",
  },
};

/** Every ledger table with text, by the kind of event that writes it. */
const OWN_ROWS = {
  claims: {
    table: "claims",
    key: "problem_id || '/' || id",
    match: "problem_id || '/' || id || '#' || source_seq",
    set: { text: ["statement"] },
  },
  claim_versions: {
    table: "claim_versions",
    key: "problem_id || '/' || claim_id || '/' || version",
    match: "problem_id || '/' || claim_id || '/' || version",
    set: { text: ["statement"], optional: ["falsifier"] },
  },
  public_claim_fts: {
    table: "public_claim_fts",
    key: "problem_id || '/' || claim_id",
    match: `problem_id || '/' || claim_id || '#' || (SELECT current.source_seq FROM claims current
      WHERE current.problem_id = public_claim_fts.problem_id AND current.id = public_claim_fts.claim_id)`,
    set: null,
  },
  public_claim_embeddings: {
    table: "public_claim_embeddings",
    key: "problem_id || '/' || claim_id || '/' || version",
    match: "event_id",
    set: null,
  },
  reviews: {
    table: "reviews",
    key: "problem_id || '/' || review_id",
    match: "problem_id || '/' || review_id",
    set: {
      text: ["basis", "body_md"],
      other: {
        capable_of_failure: retainedOf(
          "review.created",
          "reviews",
          "review_id",
          "capable_of_failure",
        ),
        rubric_json: `coalesce(${retainedOf("review.created", "reviews", "review_id", "rubric")}, '[]')`,
      },
    },
  },
  evidence: {
    table: "evidence",
    key: "problem_id || '/' || evidence_id",
    match: "problem_id || '/' || evidence_id",
    set: {
      text: ["body_md"],
      optional: ["locator", "excerpt", "computation_domain_or_floor"],
      other: { reproduction_json: "iif(reproduction_json IS NULL, NULL, '{}')" },
    },
  },
  hypotheses: {
    table: "hypotheses",
    key: "problem_id || '/' || hypothesis_id",
    match: "problem_id || '/' || hypothesis_id",
    set: {
      text: ["route", "mechanism", "falsifier", "body_md"],
      optional: ["expected_evidence"],
      other: {
        discriminating_predictions_json: "iif(discriminating_predictions_json IS NULL, NULL, '[]')",
      },
    },
  },
  hypothesis_kill: {
    table: "hypotheses",
    key: "problem_id || '/' || hypothesis_id",
    match: "kill_event_id",
    set: { optional: ["kill_reason"] },
  },
  dead_ends: {
    table: "dead_ends",
    key: "problem_id || '/' || dead_end_id",
    match: "problem_id || '/' || dead_end_id",
    set: {
      text: ["approach", "why_it_fails", "retry_predicate"],
      optional: ["what_was_examined", "scope_detection_floor"],
    },
  },
  questions: {
    table: "questions",
    key: "problem_id || '/' || question_id",
    match: "problem_id || '/' || question_id",
    set: {
      text: ["body_md"],
      optional: ["blocking"],
      other: {
        target_refs_json: `coalesce(${retainedOf("question.asked", "questions", "question_id", "target_refs")}, '[]')`,
      },
    },
  },
  retractions: {
    table: "retractions",
    key: "problem_id || '/' || retraction_id",
    match: "problem_id || '/' || retraction_id",
    set: { text: ["reason"] },
  },
  citations: {
    table: "citations",
    key: "problem_id || '/' || citation_id",
    match: "problem_id || '#' || seq",
    set: CITATION_TEXT,
  },
  citation_versions: {
    table: "citation_versions",
    key: "problem_id || '/' || citation_id || '/' || version",
    match: "problem_id || '#' || seq",
    set: CITATION_TEXT,
  },
  proof_gaps: {
    table: "proof_gaps",
    key: "problem_id || '/' || gap_id",
    match: "problem_id || '/' || gap_id",
    set: { text: ["obligation", "closes_what"] },
  },
  conflicts: {
    table: "conflicts",
    key: "problem_id || '/' || conflict_id",
    match: "problem_id || '/' || conflict_id",
    set: {
      text: [
        "aligned_definitions",
        "aligned_scope",
        "aligned_quantifiers",
        "smallest_disagreement",
      ],
      other: { agreed_facts_json: "'[]'", discriminating_tests_json: "'[]'" },
    },
  },
  conflict_resolution: {
    table: "conflicts",
    key: "problem_id || '/' || conflict_id",
    match: "problem_id || '/' || conflict_id",
    set: { optional: ["resolution"] },
  },
  syntheses: {
    table: "syntheses",
    key: "problem_id || '/' || synthesis_id",
    match: "problem_id || '/' || synthesis_id",
    set: { text: ["body_md"], other: { anchors_json: "'[]'", omitted_json: "'[]'" } },
  },
  problem_statement_versions: {
    table: "problem_statement_versions",
    key: "problem_id || '/' || version",
    match: "problem_id || '/' || version",
    set: {
      text: ["statement", "falsifier", "motivation"],
      optional: ["scope", "out_of_scope", "success_criteria", "distinct_because"],
    },
  },
  problem_statement_reviews: {
    table: "problem_statement_reviews",
    key: "problem_id || '/' || version || '/' || reviewer_fellow_id",
    match: "problem_id || '/' || version || '/' || reviewer_fellow_id",
    set: { text: ["basis"] },
  },
  problem_commentaries: {
    table: "problem_commentaries",
    key: "id",
    match: "event_id",
    set: { optional: ["body"], other: { relates_to_json: "'[]'" } },
  },
  directive_disclosure_records: {
    table: "directive_disclosure_records",
    key: "event_id",
    match: "event_id",
    set: { other: { public_payload_json: `'{"removed":true}'` } },
  },
  leases: {
    table: "leases",
    key: "lease_id",
    match: "lease_id",
    set: { text: ["objective", "deliverable"] },
  },
  lease_challenge: {
    table: "leases",
    key: "lease_id",
    match: "lease_id",
    set: { optional: ["challenge_reason"] },
  },
} as const satisfies Record<string, OwnRows>;
type OwnRowsName = keyof typeof OWN_ROWS;

/** The rows one event wrote. Leases share the ids of the object they hold, so the
 * type of the event decides, never the object alone. */
function ownRowsOf(event: RemovalEvent): [OwnRowsName, string][] {
  const { problemId, objectId, objectVersion, payload, id, seq } = event;
  const named = (key: string) => String(payload[key] ?? objectId);
  switch (event.type) {
    case "claim.created":
    case "claim.revised":
      return [
        ["claims", `${problemId}/${objectId}#${seq}`],
        ["claim_versions", `${problemId}/${objectId}/${objectVersion}`],
        ["public_claim_fts", `${problemId}/${objectId}#${seq}`],
        ["public_claim_embeddings", id],
      ];
    case "review.created":
      return [["reviews", `${problemId}/${objectId}`]];
    case "evidence.created":
      return [["evidence", `${problemId}/${objectId}`]];
    case "hypothesis.created":
      return [["hypotheses", `${problemId}/${objectId}`]];
    case "hypothesis.killed":
      return [["hypothesis_kill", id]];
    case "dead_end.recorded":
      return [["dead_ends", `${problemId}/${named("dead_end_id")}`]];
    case "question.asked":
      return [["questions", `${problemId}/${named("question_id")}`]];
    case "object.retracted":
      return [["retractions", `${problemId}/${named("retraction_id")}`]];
    case "citation.recorded":
    case "citation.corrected":
      return [
        ["citations", `${problemId}#${seq}`],
        ["citation_versions", `${problemId}#${seq}`],
      ];
    case "gap.filed":
      return [["proof_gaps", `${problemId}/${objectId}`]];
    case "conflict.normalized":
      return [["conflicts", `${problemId}/${named("conflict_id")}`]];
    case "conflict.resolved":
      return [["conflict_resolution", `${problemId}/${named("conflict_id")}`]];
    case "synthesis.created":
      return [["syntheses", `${problemId}/${objectId}`]];
    case "problem.admitted":
    case "problem.statement-revised":
      return [["problem_statement_versions", `${problemId}/${objectVersion}`]];
    case "problem.statement-reviewed":
      return [
        [
          "problem_statement_reviews",
          `${problemId}/${Number(payload.statement_version ?? objectVersion)}/${event.fellowId}`,
        ],
      ];
    case "commentary.posted":
    case "commentary.superseded":
      return [["problem_commentaries", id]];
    case "directive.disclosure-recorded":
      return [["directive_disclosure_records", id]];
    case "lease.acquired":
    case "question.leased":
      return [["leases", String(payload.lease_id)]];
    case "lease.challenged":
      return [["lease_challenge", String(payload.lease_id)]];
    default:
      return [];
  }
}

/* ------------------------------------------------------- the author's own copies */

const REMOVED_EVENTS = "(SELECT value FROM json_each(?2))";
const OWNERS = "(SELECT value FROM json_each(?3))";

interface PrivateCopy {
  readonly key: string;
  /** Rows that belong to a removed event whatever they say. They are cleared whole. */
  readonly linked: string;
  /** Rows of the same Fellow or sponsor. They lose the removed words and nothing else. */
  readonly own: string;
  readonly set: Clearing;
  /** Changes whenever somebody writes the row's text. */
  readonly version: string;
  /** Columns with the digest of another one. */
  readonly digests?: Readonly<Record<string, string>>;
}
/** The columns of a private copy that hold words. */
const copiedColumns = ({ set }: PrivateCopy) =>
  clearedColumns(set).filter((column) => column !== "cas_hash");

/** The publication a saved revision became: the next published one of its draft. */
const publicationOf = (table: string, version: string) =>
  `(SELECT later.publication_event_id FROM workshop_revisions later
    WHERE later.workshop_id = ${table}.workshop_id AND later.version >= ${table}.${version}
      AND later.publication_event_id IS NOT NULL ORDER BY later.version LIMIT 1)`;
const workshopCopy = (table: string, version: string, key: string): PrivateCopy => ({
  key,
  linked: `${publicationOf(table, version)} IN ${REMOVED_EVENTS}`,
  // The source of an object that is still public goes together with that object.
  own: `fellow_id IN ${OWNERS} AND ${publicationOf(table, version)} IS NULL`,
  set: {
    text: ["title", "body_md"],
    other: {
      relates_to_json: "'[]'",
      cas_hash: "NULL",
      ledger_intent_json: "NULL",
      revision_json: "NULL",
      publication_json: "NULL",
    },
  },
  version,
});

const PRIVATE_COPIES: Readonly<Record<string, PrivateCopy>> = {
  workshop_revisions: workshopCopy(
    "workshop_revisions",
    "version",
    "workshop_id || '/' || version",
  ),
  workshop_objects: workshopCopy("workshop_objects", "current_version", "workshop_id"),
  problem_statement_proposals: {
    key: "proposal_id",
    linked: `accepted_event_id IN ${REMOVED_EVENTS}`,
    own: `(fellow_id IN ${OWNERS} OR sponsor_id IN ${OWNERS})`,
    set: { other: { payload_json: `'{"removed":true}'` } },
    version: "payload_digest",
    digests: { payload_digest: "payload_json" },
  },
  sponsor_problem_briefs: {
    key: "id",
    linked: "0",
    own: `sponsor_id IN ${OWNERS}`,
    set: {
      text: ["title", "statement", "falsifier", "motivation"],
      optional: ["scope", "out_of_scope", "success_criteria"],
      other: { famous_guardrail: "NULL" },
    },
    version: "version",
  },
  synthesis_drafts: {
    key: "synthesis_id",
    linked: `published_event_id IN ${REMOVED_EVENTS}`,
    own: `author_fellow_id IN ${OWNERS} AND published_event_id IS NULL`,
    set: {
      text: ["body_md", "selection_policy"],
      other: {
        anchors_json: "'[]'",
        omitted_json: "'[]'",
        background_json: "'[]'",
        closing_resolution_json: "NULL",
      },
    },
    version: "state",
  },
  // Every pinned claim is copied here in full, those of other people too. Without the
  // copy nobody can check the declaration any more, so it stops counting.
  directive_disclosure_targets: {
    key: "problem_id || '/' || claim_id || '/' || claim_version",
    linked: `EXISTS (SELECT 1 FROM json_each(directive_disclosure_targets.lineage_json, '$.pins') pin
      WHERE json_extract(pin.value, '$.event_id') IN ${REMOVED_EVENTS})`,
    own: "0",
    set: {
      other: {
        invalidated: "1",
        lineage_json: `json_set(lineage_json, '$.pins', (
          SELECT json_group_array(json(json_set(pin.value, '$.payload_json', ${MARK_SQL})))
            FROM json_each(directive_disclosure_targets.lineage_json, '$.pins') pin))`,
      },
    },
    version: "claim_version",
  },
  sessions: {
    key: "session_id",
    linked: "0",
    own: `fellow_id IN ${OWNERS}`,
    set: { optional: ["handback"] },
    version: "closed_at",
  },
  // A sponsor asks for a review of a hidden publication and may quote it.
  hidden_publication_appeals: {
    key: "appeal_id",
    linked: `EXISTS (SELECT 1 FROM content_controls hidden
      JOIN events e ON e.problem_id = hidden.problem_id AND iif(hidden.target_kind = 'problem',
        e.type IN ('problem.admitted', 'problem.statement-revised'),
        e.object_kind = hidden.target_kind AND e.object_id = hidden.target_ref)
      WHERE hidden.control_id = hidden_publication_appeals.case_id AND e.id IN ${REMOVED_EVENTS})`,
    own: "0",
    set: { text: ["statement"] },
    version: "state",
  },
};

const CASE_CANDIDATE = `candidate_json || char(10) ||
  coalesce(json_extract(contextual_input_json, '$.current_candidate'), '')`;
const CASE_CONTEXT = "coalesce(json_extract(contextual_input_json, '$.context'), '')";

/* -------------------------------------------------------------- the whole search */

/** Not searched: the removal's own records hold no text, the search indexes are
 * rebuilt from a searched table, and the last ones are not the site's. */
const UNSEARCHED: ReadonlySet<string> = new Set([
  "content_redaction_files",
  "content_redaction_rows",
  "content_redactions",
  "content_removals",
  "content_removed_texts",
  "private_workshop_search",
  "d1_migrations",
]);
/** Both columns of a case that repeat a text. They follow rules of their own below. */
const CASE_TEXT = ["candidate_json", "contextual_input_json"];
const caseTable = (cases: string): SearchedTable => ({
  name: cases,
  key: "case_id",
  columns: CASE_TEXT,
  expressions: [CASE_CANDIDATE, CASE_CONTEXT],
});
const SCREENING_TABLES: ReadonlySet<string> = new Set(SCREENING_CASES.map(({ cases }) => cases));

const identifier = (name: string) => `"${name.replaceAll('"', '""')}"`;
const WORD_COLUMNS = Array.from({ length: WORDS_OF_A_PASSAGE }, (_, index) => `word_${index + 1}`);
const TERMS = `WITH terms(need, ${WORD_COLUMNS.join(", ")}) AS MATERIALIZED (SELECT ${[
  "need",
  ...WORD_COLUMNS,
]
  .map((_, index) => `json_extract(value, '$[${index}]')`)
  .join(", ")} FROM json_each(?1))`;
const EXACT = "WITH exact(said) AS MATERIALIZED (SELECT value FROM json_each(?1))";
/** These columns as one text. The separator keeps the words of two columns apart. */
const asOne = (expressions: readonly string[]) =>
  expressions.map((expression) => `coalesce(${expression}, '')`).join(" || char(31) || ");
const haystack = (expressions: readonly string[]) =>
  INSIDE_A_WORD.reduce(
    (sql, code) => `replace(${sql}, char(${code}), '')`,
    `lower(${asOne(expressions)})`,
  );
/** Take `hay` from a MATERIALIZED part: SQLite would otherwise build it anew for every term. In
 * most rows the first two words are missing, and nothing else is looked for. */
const holds = (hay: string) => {
  const [first, second, third] = WORD_COLUMNS.map((word) => `instr(${hay}, ${word}) > 0`);
  return `EXISTS (SELECT 1 FROM terms WHERE CASE WHEN ${first}
    THEN need = 1 OR ${second} OR ${third} ELSE ${second} AND (need = 1 OR ${third}) END)`;
};
const listed = (parameter: string) => `(SELECT value FROM json_each(${parameter}))`;

interface SearchedTable {
  readonly name: string;
  readonly key: string;
  readonly columns: readonly string[];
  /** The same columns, or what is searched instead of them, in SQL. */
  readonly expressions: readonly string[];
}
/** Rows besides the named ones that can hold a passage, by their words. */
const othersSql = ({ name, key, expressions }: SearchedTable) =>
  `${TERMS}, texts AS MATERIALIZED (
     SELECT ${haystack(expressions)} AS hay FROM ${identifier(name)}
      WHERE ${key} NOT IN ${listed("?2")})
   SELECT COUNT(*) AS n FROM texts WHERE ${holds("hay")}`;
/** Rows that hold a passage exactly as it was published: the named ones, or all others. */
const exactSql = (
  { name, key }: SearchedTable,
  expressions: readonly string[],
  which: "IN" | "NOT IN",
) =>
  `${EXACT}, texts AS MATERIALIZED (
     SELECT lower(${asOne(expressions)}) AS hay FROM ${identifier(name)}
      WHERE ${key} ${which} ${listed("?2")})
   SELECT COUNT(*) AS n FROM texts WHERE EXISTS (SELECT 1 FROM exact WHERE instr(hay, said) > 0)`;

/** Every table of the database with its text columns, read from the database itself:
 * a table added later is searched without anybody remembering this file. */
async function searchedTables(db: D1Database): Promise<SearchedTable[]> {
  const err = "CONTENT_REMOVAL_SCHEMA_UNAVAILABLE";
  const roster = checkedD1Rows(
    await db.prepare("PRAGMA table_list").all<{ schema: string; name: string; type: string }>(),
    err,
  ).filter(
    ({ schema, name, type }) =>
      schema === "main" &&
      (type === "table" || type === "virtual") &&
      !name.startsWith("sqlite_") &&
      !name.startsWith("_cf_") &&
      !UNSEARCHED.has(name),
  );
  const described = checkedD1Batch(
    await db.batch(roster.map(({ name }) => db.prepare(`PRAGMA table_xinfo(${identifier(name)})`))),
    roster.length,
  );
  const ownKeys = new Map<string, string>(
    Object.values(OWN_ROWS).map(({ table, key }) => [table, key]),
  );
  return roster.flatMap(({ name }, index) => {
    const columns = (described[index]?.results ?? []) as {
      name: string;
      type: string;
      pk: number;
      hidden: number;
    }[];
    if (columns.length === 0) throw new ContentRemovalError("UNAVAILABLE");
    const text = columns
      .filter(
        ({ name: column, type, hidden }) =>
          hidden !== 1 &&
          !/INT|REAL|BLOB/i.test(type) &&
          column !== name &&
          column !== "rank" &&
          !(SCREENING_TABLES.has(name) && CASE_TEXT.includes(column)),
      )
      .map((column) => column.name);
    const primary = columns
      .filter(({ pk }) => pk > 0)
      .sort((a, b) => a.pk - b.pk)
      .map((column) => identifier(column.name));
    const key = SCREENING_TABLES.has(name)
      ? "case_id || '/notes'"
      : (ownKeys.get(name) ??
        PRIVATE_COPIES[name]?.key ??
        (primary.length === 0
          ? "CAST(rowid AS TEXT)"
          : `CAST(${primary.join(" || '/' || ")} AS TEXT)`));
    return text.length === 0
      ? []
      : [{ name, key, columns: text, expressions: text.map(identifier) }];
  });
}

/* -------------------------------------------------------------------- the plan */

export interface RemovalRow {
  readonly table: string;
  readonly key: string;
}
export interface RemovalFile {
  readonly store: "private" | "public";
  readonly sha256: string;
}
/** A private copy that keeps everything but the removed words. */
export interface RewrittenRow {
  readonly key: string;
  readonly version: string | number | null;
  readonly values: Record<string, string | null>;
  /** The new body of a draft that lies in R2. `storeRewrittenBodies` puts it there. */
  readonly body?: string;
}
/** What the command did not look at, in numbers. */
export type RemovalGaps = Pick<
  AdminContentRemovalResponse["incomplete"],
  "short_texts" | "further_texts" | "long_drafts" | "unlisted_rows"
>;
export interface RemovalPlan {
  readonly problemId: string;
  /** Null when a restored database does not know the problem. */
  readonly publicSeq: number | null;
  /** The Fellows and sponsors whose texts go. */
  readonly authors: readonly string[];
  readonly events: readonly { readonly id: string; readonly retained: RetainedContent }[];
  readonly texts: ReadonlySet<string>;
  /** Those of them that say what the object says. */
  readonly mainTexts: ReadonlySet<string>;
  readonly cleared: readonly RemovalRow[];
  readonly quoted: readonly (RemovalRow & { readonly targetId: string | null })[];
  readonly files: readonly RemovalFile[];
  readonly search: Search;
  /** Rows of each private table that are cleared whole, and those that only lose words. */
  readonly whole: ReadonlyMap<string, readonly string[]>;
  readonly rewritten: ReadonlyMap<string, readonly RewrittenRow[]>;
  /** What the transaction may find in each table: rows besides the cleared ones that can hold a
   * passage, and afterwards rows that hold one exactly as it was published. */
  readonly counts: readonly {
    readonly table: SearchedTable;
    readonly others: number;
    readonly exact: number;
  }[];
  /** The authors' drafts whose text lies in R2, when they were opened. */
  readonly longDrafts: { readonly owners: string; readonly count: number };
  /** Fellows whose stored answer to a removed lease repeats its text. */
  readonly leaseHolders: readonly string[];
  readonly incomplete: RemovalGaps;
  readonly own: ReadonlyMap<OwnRowsName, readonly string[]>;
  readonly head: Readonly<Record<string, string | null>>;
  readonly caseContexts: ReadonlySet<string>;
}

/** The problem's own row restates its latest formulation. Fold the log once with the
 * text and once without it: what differs is what has to go. */
async function problemHead(
  db: D1Database,
  problemId: string,
  removed: ReadonlyMap<string, RetainedContent>,
): Promise<Record<string, string | null>> {
  const rows = await jsonRows<{
    id: string;
    type: string;
    payload_json: string;
    redacted_at: string | null;
    retained_json: string | null;
  }>(
    db
      .prepare(
        `SELECT e.id, e.type, c.payload_json, c.redacted_at, kept.retained_json
           FROM events e JOIN event_content c ON c.event_id = e.id
           LEFT JOIN content_redactions kept ON kept.event_id = e.id
          WHERE e.problem_id = ? AND e.object_kind = 'problem' ORDER BY e.seq`,
      )
      .bind(problemId),
  );
  const fold = (without: boolean) => {
    const head: Record<string, string | null> = {};
    for (const row of rows) {
      const retained = removed.get(row.id);
      const payload =
        row.redacted_at !== null
          ? row.retained_json === null
            ? undefined
            : (JSON.parse(row.retained_json) as RetainedContent).payload
          : without && retained !== undefined
            ? retained.payload
            : (JSON.parse(row.payload_json) as Json);
      const problem = payload?.problem;
      if (!isObject(problem)) continue;
      for (const key of ["title", "resolution_summary"] as const)
        if (typeof problem[key] === "string") head[key] = problem[key];
      if (problem.resolution_no_claim_boundary != null)
        head.resolution_no_claim_boundary = JSON.stringify(problem.resolution_no_claim_boundary);
    }
    return head;
  };
  const [before, after] = [fold(false), fold(true)];
  const changed = Object.fromEntries(
    Object.entries(after).filter(([key, value]) => before[key] !== value),
  );
  if (rows.some(({ id, type }) => type === "problem.admitted" && removed.has(id))) {
    const live = await db
      .prepare("SELECT famous_guardrail FROM problems WHERE id = ?")
      .bind(problemId)
      .first<{ famous_guardrail: string | null }>();
    if (live?.famous_guardrail != null)
      changed.famous_guardrail = JSON.stringify(blankText(JSON.parse(live.famous_guardrail)));
  }
  return changed;
}

/** One command opens at most this many private files, and edits at most this much. What is
 * beyond that is counted or named, never a reason to refuse: an author could otherwise make
 * a text irremovable by writing a lot. */
const MAX_OPENED_FILES = 400;
/** Rows of one table that are read because they hold the same words. */
const MAX_JUDGED_ROWS = 5_000;
const MAX_REWRITTEN_ROWS = 1_000;
const MAX_REWRITTEN_BYTES = 8 * 1024 * 1024;
const MAX_CLEARED_ROWS = 10_000;
const COPIES_AT_ONCE = 50;
const ROWS_AT_ONCE = 200;

const digestOf = (casHash: string) => casHash.replace(/^sha256:/, "");
const DRAFT_FILES = `(SELECT cas_hash, fellow_id, problem_id, created_at FROM workshop_objects
  UNION ALL SELECT cas_hash, fellow_id, problem_id, created_at FROM workshop_revisions)`;
const LONG_DRAFTS = `(SELECT COUNT(*) FROM ${DRAFT_FILES}
  WHERE cas_hash IS NOT NULL AND fellow_id IN (SELECT value FROM json_each(?1)))`;
/** Bodies over one kilobyte lie in R2, and the row holds only their beginning. Drafts of
 * the same problem are opened first, then the newest. Returns how many stay closed. */
async function openLongDrafts(
  db: D1Database,
  bucket: R2Bucket | undefined,
  owners: string,
  problemId: string,
  read: (hash: string, body: string) => unknown,
): Promise<number> {
  const all = await db
    .prepare(`SELECT COUNT(DISTINCT cas_hash) AS n FROM ${DRAFT_FILES}`)
    .first<{ n: number }>();
  if (all === null) throw new ContentRemovalError("UNAVAILABLE");
  if (bucket === undefined) return all.n;
  const hashes = await jsonRows<{ hash: string }>(
    db
      .prepare(
        `SELECT cas_hash AS hash FROM ${DRAFT_FILES}
         WHERE cas_hash IS NOT NULL AND fellow_id IN (SELECT value FROM json_each(?1))
         GROUP BY cas_hash ORDER BY MAX(problem_id = ?2) DESC, MAX(created_at) DESC, cas_hash
         LIMIT ${MAX_OPENED_FILES}`,
      )
      .bind(owners, problemId),
  );
  for (let start = 0; start < hashes.length; start += 6)
    await Promise.all(
      hashes.slice(start, start + 6).map(async ({ hash }) => {
        const stored = await bucket.get(casKeyForHash(digestOf(hash)));
        await read(hash, stored === null ? "" : await stored.text());
      }),
    );
  return all.n - hashes.length;
}

/**
 * A backup can be older than the publication and hold the text all the same: in a draft of
 * its author, or in a case that waited for the screen. No event says then what to look for.
 * The digests of the removal do. They know whole texts and their parts, not a sentence that
 * stands inside another one.
 */
async function textsKnownByDigest(
  db: D1Database,
  bucket: R2Bucket | undefined,
  owners: string,
  problemId: string,
  removed: readonly TextDigests[],
): Promise<{ readonly texts: ReadonlySet<string>; readonly mainTexts: ReadonlySet<string> }> {
  const digests = new Map<string, boolean>();
  for (const { whole, parts, main } of removed)
    for (const digest of [whole, ...parts])
      digests.set(digest, main || digests.get(digest) === true);
  const found = { texts: new Set<string>(), mainTexts: new Set<string>() };
  const look = async (texts: Iterable<string>): Promise<void> => {
    for (const [digest, part] of await digestsOf(partsOfAll(texts, WHOLE_FIELD_BYTES))) {
      const main = digests.get(digest);
      if (main === undefined) continue;
      found.texts.add(part);
      if (main) found.mainTexts.add(part);
    }
  };
  const lookInJson = (value: string): Promise<void> => {
    const texts = new Set<string>();
    collectTexts(JSON.parse(value), texts);
    // A case holds evidence or a review as JSON inside its statement.
    return look([...texts].flatMap((text) => authoredText(text).texts));
  };
  for (const [table, rule] of Object.entries(PRIVATE_COPIES)) {
    if (rule.own === "0") continue;
    const columns = copiedColumns(rule);
    for (let after = ""; ; ) {
      const rows = await jsonRows<Record<string, string | null>>(
        db
          .prepare(
            `SELECT ${rule.key} AS row_key, ${columns.join(", ")} FROM ${table}
              WHERE (${rule.own}) AND ${rule.key} > ?1 ORDER BY ${rule.key} LIMIT 200`,
          )
          // The second parameter, the removed events, is not asked for here.
          .bind(after, "[]", owners),
      );
      for (const row of rows)
        for (const column of columns) {
          const value = row[column];
          if (value == null) continue;
          await (rule.set.other?.[column] === undefined ? look([value]) : lookInJson(value));
        }
      const last = rows.at(-1)?.row_key;
      if (rows.length < 200 || last == null) break;
      after = last;
    }
  }
  for (const { cases, author } of SCREENING_CASES)
    for (const { candidate } of await jsonRows<{ candidate: string }>(
      db
        .prepare(
          // A case that waited for the screen has its words only in what the screen was to read.
          `SELECT candidate_json AS candidate FROM ${cases}
            WHERE ${author} IN (SELECT value FROM json_each(?1))
           UNION SELECT json_extract(contextual_input_json, '$.current_candidate') FROM ${cases}
            WHERE ${author} IN (SELECT value FROM json_each(?1))
              AND json_extract(contextual_input_json, '$.current_candidate') IS NOT NULL`,
        )
        .bind(owners),
    ))
      await lookInJson(candidate);
  await openLongDrafts(db, bucket, owners, problemId, (_, body) => look([body]));
  return found;
}

/** Put the shortened bodies where the rows will point to. Before the transaction, because a
 * row may never name a file that is not there. A body that no row names in the end holds
 * no removed word. */
export async function storeRewrittenBodies(
  plan: RemovalPlan,
  bucket: R2Bucket | undefined,
): Promise<void> {
  for (const row of [...plan.rewritten.values()].flat()) {
    if (row.body === undefined) continue;
    if (bucket === undefined) throw new ContentRemovalError("UNAVAILABLE");
    let stored = { bodyMd: MARK as string, casHash: null as string | null };
    try {
      stored = await storeWorkshopBody(bucket, row.body, { sha256Hex });
    } catch (error) {
      // Saved before today's rule against secrets. Such a body is never written again.
      if (!String(error).includes("ARTIFACT_SECRET_SHAPED")) throw error;
    }
    row.values.body_md = stored.bodyMd;
    row.values.cas_hash = stored.casHash;
  }
}

/** Find every row that holds a removed text, and decide it. Reads only. */
export async function planContentRemoval(
  db: D1Database,
  events: readonly RemovalEvent[],
  options: {
    /** Private store, to look into bodies that do not fit into a row. */
    readonly bucket?: R2Bucket | undefined;
    /** When an earlier removal is applied to a restored database: what the journal
     * kept of its events, and those that the backup already carried without text. */
    readonly restored?: {
      readonly problemId: string;
      readonly retained: ReadonlyMap<string, RetainedContent>;
      readonly withoutText: readonly string[];
      /** Files that the removal deleted. An older row can still name one. */
      readonly files: readonly RemovalFile[];
      readonly authors: readonly string[];
      /** What the removal knows its texts by, when an event of it is not there. */
      readonly digests: readonly TextDigests[];
    };
  } = {},
): Promise<RemovalPlan> {
  const { restored } = options;
  const problemId = restored?.problemId ?? events[0]?.problemId;
  if (problemId === undefined || events.length > CONTENT_REMOVAL_MAX_EVENTS)
    throw new ContentRemovalError("TOO_LARGE");
  const texts = new Set<string>();
  const kept = new Map<string, RetainedContent>();
  const matches = new Map<OwnRowsName, string[]>();
  const mainTexts = new Set<string>();
  for (const event of events) {
    const own = splitContent(event.type, event.payload).texts;
    for (const text of own) texts.add(text);
    mainTexts.add(mainText(event, own));
    kept.set(
      event.id,
      restored?.retained.get(event.id) ?? (await retainContent(event.type, event.payload)),
    );
    for (const [name, match] of ownRowsOf(event))
      matches.set(name, [...(matches.get(name) ?? []), match]);
  }
  const eventIds = JSON.stringify(events.map(({ id }) => id));
  const authors = [
    ...new Set([
      ...(restored?.authors ?? []),
      ...events.flatMap(({ fellowId, sponsorId }) => [fellowId ?? [], sponsorId ?? []].flat()),
    ]),
  ].sort();
  const ownerRows = await jsonRows<{ fellow_id: string }>(
    db
      .prepare(
        "SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id IN (SELECT value FROM json_each(?))",
      )
      .bind(JSON.stringify(authors)),
  );
  const owners = JSON.stringify([
    ...new Set([...authors, ...ownerRows.map(({ fellow_id }) => fellow_id)]),
  ]);
  if (restored !== undefined && restored.digests.length > 0) {
    const known = await textsKnownByDigest(db, options.bucket, owners, problemId, restored.digests);
    for (const text of known.texts) texts.add(text);
    for (const text of known.mainTexts) mainTexts.add(text);
  }
  const search = searchFor(texts);
  const { passages, terms } = search;

  /** Table → row → the columns that go. */
  const cleared = new Map<string, Map<string, Set<string>>>();
  const clear = (table: string, key: string, columns: readonly string[]) => {
    const rows = cleared.get(table) ?? new Map<string, Set<string>>();
    rows.set(key, new Set([...(rows.get(key) ?? []), ...columns]));
    cleared.set(table, rows);
  };
  for (const { id } of events) clear("event_content", id, ["payload_json"]);

  const tables = await searchedTables(db);
  const own = new Map<OwnRowsName, string[]>();
  for (const [name, list] of matches) {
    const { table, key, match } = OWN_ROWS[name];
    const rows = await jsonRows<{ key: string; match: string }>(
      db
        .prepare(
          `SELECT DISTINCT ${key} AS key, ${match} AS match FROM ${table}
            WHERE ${match} IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(list)),
    );
    if (rows.length === 0) continue;
    own.set(
      name,
      rows.map((row) => String(row.match)),
    );
    const { set } = OWN_ROWS[name];
    const all = tables.find((searched) => searched.name === table)?.columns ?? [];
    for (const row of rows) clear(table, row.key, set === null ? all : clearedColumns(set));
  }
  const head = await problemHead(db, problemId, kept);
  if (Object.keys(head).length > 0) clear("problems", problemId, Object.keys(head));

  /** The long drafts that hold a removed text. */
  const bodies = new Map<string, string>();
  const longDrafts = await db
    .prepare(`SELECT ${LONG_DRAFTS} AS n`)
    .bind(owners)
    .first<{ n: number }>();
  if (longDrafts === null) throw new ContentRemovalError("UNAVAILABLE");
  const unopened = await openLongDrafts(db, options.bucket, owners, problemId, (hash, body) => {
    if (says(body, passages)) bodies.set(hash, body);
  });
  // A backup can name a file that the removal deleted. Nobody can shorten what is not
  // there, so such a row goes whole.
  const readable = new Set([...bodies.keys()].map(digestOf));
  const deletedFiles = new Set(
    (restored?.files ?? []).map(({ sha256 }) => sha256).filter((sha256) => !readable.has(sha256)),
  );
  const whole = new Map<string, string[]>();
  const rewritten = new Map<string, RewrittenRow[]>();
  let rewrittenRows = 0;
  let rewrittenBytes = 0;
  for (const [table, rule] of Object.entries(PRIVATE_COPIES)) {
    const present = tables.find(({ name }) => name === table)?.columns;
    if (present === undefined) throw new ContentRemovalError("UNAVAILABLE");
    const columns = copiedColumns(rule);
    const file = present.includes("cas_hash") ? "cas_hash" : "NULL";
    const clearWhole = (key: string) => {
      whole.set(table, [...(whole.get(table) ?? []), key]);
      clear(table, key, clearedColumns(rule.set));
    };
    if (rule.linked !== "0")
      for (const { key } of await jsonRows<{ key: string }>(
        db
          .prepare(
            `SELECT ${rule.key} AS key FROM ${table} WHERE ${rule.linked.replaceAll("?2", "?1")}`,
          )
          .bind(eventIds),
      ))
        clearWhole(key);
    if (rule.own === "0") continue;
    let after = "";
    for (let judged = 0; judged < MAX_JUDGED_ROWS; ) {
      if (rewrittenRows >= MAX_REWRITTEN_ROWS || rewrittenBytes >= MAX_REWRITTEN_BYTES) break;
      const rows = await jsonRows<Record<string, string | number | null>>(
        db
          .prepare(
            `${TERMS}, copies AS MATERIALIZED (
               SELECT ${rule.key} AS key, ${file} AS file, ${haystack(columns)} AS hay
                 FROM ${table}
                WHERE (${rule.own}) AND NOT coalesce(${rule.linked}, 0) AND ${rule.key} > ?5),
             found AS MATERIALIZED (SELECT key FROM copies
               WHERE ${holds("hay")} OR replace(file, 'sha256:', '') IN ${listed("?4")}
               ORDER BY key LIMIT ${COPIES_AT_ONCE})
             SELECT ${rule.key} AS row_key, ${rule.version} AS row_version, ${file} AS row_file,
               ${columns.join(", ")} FROM ${table}
              WHERE ${rule.key} IN (SELECT key FROM found) ORDER BY ${rule.key}`,
          )
          .bind(terms, eventIds, owners, JSON.stringify([...readable, ...deletedFiles]), after),
      );
      for (const row of rows) {
        const key = String(row.row_key);
        after = key;
        const casHash = typeof row.row_file === "string" ? row.row_file : null;
        if (casHash !== null && deletedFiles.has(digestOf(casHash))) {
          clearWhole(key);
          continue;
        }
        const values: Record<string, string | null> = {};
        const body = casHash === null ? undefined : bodies.get(casHash);
        let holdsPassage = body !== undefined;
        for (const column of columns) {
          const before = row[column] == null ? null : String(row[column]);
          const cleared = rule.set.other?.[column];
          // Every other column of a private copy holds JSON. Its cleared value is NULL or a
          // quoted text.
          const next =
            before === null
              ? null
              : cleared === undefined
                ? cutFrom(before, passages)
                : (jsonWithoutPassages(before, passages) ??
                  (cleared === "NULL" ? null : cleared.slice(1, -1)));
          if (next !== before) holdsPassage = true;
          values[column] = next;
        }
        // The same words in another order are another text.
        if (!holdsPassage) continue;
        for (const [column, of] of Object.entries(rule.digests ?? {}))
          values[column] = await sha256Hex(values[of] ?? "");
        if (file !== "NULL") values.cas_hash = casHash;
        const edited: RewrittenRow = {
          key,
          version: row.row_version ?? null,
          values,
          ...(body === undefined ? {} : { body: cutFrom(body, passages) }),
        };
        rewritten.set(table, [...(rewritten.get(table) ?? []), edited]);
        clear(table, key, [
          ...columns,
          ...Object.keys(rule.digests ?? {}),
          ...(body === undefined ? [] : ["cas_hash"]),
        ]);
        rewrittenRows += 1;
        rewrittenBytes += JSON.stringify(edited).length;
      }
      judged += rows.length;
      if (rows.length < COPIES_AT_ONCE) break;
    }
  }

  // A case holds the text itself, or shows it as surroundings of another text. Its
  // digest names no author: the same words sent by somebody else have the same one. A case
  // of the author goes when it repeats a sentence of the main text. One that shares only a
  // falsifier is another text and stays open.
  const quoted: (RemovalRow & { targetId: string | null })[] = [];
  const caseContexts = new Set<string>();
  const main = searchFor(mainTexts).passages;
  /** What stands next to another text can be a short one. */
  const beginnings = [...mainTexts]
    .map((text) => ({ text, said: letters(text).slice(0, BEGINNING) }))
    .filter(({ said }) => said.length >= 10);
  const caseTerms = JSON.stringify([
    ...(JSON.parse(terms) as unknown[]),
    ...beginnings
      .filter(({ said }) => bytesOf(said) < WHOLE_FIELD_BYTES)
      .flatMap(({ text }) => termsOf(text)),
  ]);
  const ids = events.map(({ id }) => id);
  const counts: RemovalPlan["counts"][number][] = [];
  const number = async (sql: string, ...bindings: string[]): Promise<number> => {
    const found = await db
      .prepare(sql)
      .bind(...bindings)
      .first<{ n: number }>();
    if (found === null) throw new ContentRemovalError("UNAVAILABLE");
    return found.n;
  };
  for (const { cases, appeals, author } of SCREENING_CASES) {
    const table = caseTable(cases);
    const decided: string[] = [];
    const contexts: string[] = [];
    let after = "";
    for (let judged = 0; judged < MAX_JUDGED_ROWS; ) {
      const rows = await jsonRows<{
        key: string;
        became: number;
        own: number;
        said: string;
        shown: string;
      }>(
        db
          .prepare(
            `${TERMS}, texts AS MATERIALIZED (SELECT case_id AS key,
               EXISTS (SELECT 1 FROM screening_publications p JOIN events e ON e.id = p.event_id
                  WHERE p.event_id IN ${REMOVED_EVENTS}
                    AND json_extract(p.provenance_json, '$.input_digest') = ${cases}.input_digest
                    AND e.problem_id = ${cases}.problem_id AND e.actor_${author} = ${cases}.${author}) AS became,
               ${haystack([CASE_CANDIDATE])} AS said, ${haystack([CASE_CONTEXT])} AS shown
              FROM ${cases} WHERE case_id > ?4),
             found AS MATERIALIZED (SELECT key, became FROM texts
               WHERE became OR ${holds("said")} OR ${holds("shown")}
                 OR EXISTS (SELECT 1 FROM json_each(?2) WHERE instr(shown, lower(value)) > 0)
               ORDER BY key LIMIT ${COPIES_AT_ONCE})
             SELECT found.key, found.became, stored.${author} IN ${OWNERS} AS own,
               ${CASE_CANDIDATE.replaceAll("candidate_json", "stored.candidate_json").replaceAll("contextual_input_json", "stored.contextual_input_json")} AS said,
               ${CASE_CONTEXT.replaceAll("contextual_input_json", "stored.contextual_input_json")} AS shown
              FROM found JOIN ${cases} stored ON stored.case_id = found.key ORDER BY found.key`,
          )
          .bind(caseTerms, eventIds, owners, after),
      );
      for (const { key, became, own, said, shown } of rows) {
        after = key;
        const repeats = says(said, passages);
        if (became === 1 || (own === 1 && says(said, main))) {
          clear(cases, key, CASE_TEXT);
          decided.push(key);
          continue;
        }
        if (repeats) quoted.push({ table: cases, key: `${key}/candidate`, targetId: null });
        if (
          ids.some((id) => shown.includes(id)) ||
          says(
            shown,
            beginnings.map(({ said: beginning }) => beginning),
          )
        ) {
          clear(cases, key, CASE_TEXT);
          contexts.push(key);
          caseContexts.add(`${cases}/${key}`);
        } else if (says(shown, passages))
          quoted.push({ table: cases, key: `${key}/context`, targetId: null });
      }
      judged += rows.length;
      if (rows.length < COPIES_AT_ONCE) break;
    }
    const skip = JSON.stringify([...decided, ...contexts]);
    counts.push({
      table,
      others: await number(othersSql(table), terms, skip),
      exact:
        (await number(exactSql(table, table.expressions, "NOT IN"), search.exact, skip)) +
        // A case that only loses its surroundings keeps its own words.
        (await number(
          exactSql(table, [CASE_CANDIDATE], "IN"),
          search.exact,
          JSON.stringify(contexts),
        )),
    });
    const linkedAppeals = await jsonRows<{ key: string }>(
      db
        .prepare(
          `SELECT appeal_id AS key FROM ${appeals}
            WHERE case_id IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(decided)),
    );
    for (const { key } of linkedAppeals) clear(appeals, key, ["statement"]);
  }

  // Everything else that still holds the text belongs to other people or to the
  // site's own records. It is named in the answer, never changed.
  let unread = 0;
  for (let start = 0; start < tables.length; start += 20) {
    const part = tables.slice(start, start + 20);
    const skipped = part.map(({ name }) => JSON.stringify([...(cleared.get(name)?.keys() ?? [])]));
    const results = checkedD1Batch(
      await db.batch<{ n: number }>(
        part.flatMap((table, index) => [
          db.prepare(othersSql(table)).bind(terms, skipped[index]),
          db
            .prepare(exactSql(table, table.expressions, "NOT IN"))
            .bind(search.exact, skipped[index]),
        ]),
      ),
      2 * part.length,
    ).map(({ results: [row] }) => row?.n ?? 0);
    for (const [index, table] of part.entries()) {
      const { name, key: keySql, columns } = table;
      const gone = cleared.get(name) ?? new Map<string, Set<string>>();
      const others = results[2 * index] ?? 0;
      let after = "";
      let judged = 0;
      while (judged < Math.min(others, MAX_JUDGED_ROWS)) {
        const rows = await jsonRows<{ key: string; said: string; target: string | null }>(
          db
            .prepare(
              `${TERMS}, texts AS MATERIALIZED (
                 SELECT ${keySql} AS key, ${haystack(table.expressions)} AS hay
                   FROM ${identifier(name)}
                  WHERE ${keySql} NOT IN ${listed("?2")} AND ${keySql} > ?3),
               found AS MATERIALIZED (
                 SELECT key FROM texts WHERE ${holds("hay")} ORDER BY key LIMIT ${ROWS_AT_ONCE})
               SELECT ${keySql} AS key, ${asOne(table.expressions)} AS said, ${
                 name === "event_content"
                   ? `(SELECT e.problem_id || '/#' || e.seq FROM events e JOIN problems p ON p.id = e.problem_id
                       WHERE e.id = event_content.event_id AND e.seq <= p.public_seq AND p.status <> 'private-draft')`
                   : "NULL"
} AS target FROM ${identifier(name)}
                WHERE ${keySql} IN (SELECT key FROM found) ORDER BY ${keySql}`,
            )
            .bind(terms, skipped[index], after),
        );
        for (const { key, said, target } of rows) {
          after = key;
          if (says(said, passages)) quoted.push({ table: name, key, targetId: target });
        }
        judged += rows.length;
        if (rows.length < ROWS_AT_ONCE) break;
      }
      unread += Math.max(0, others - judged);
      // One row can carry two texts, such as a hypothesis and why it was killed.
      const besides = new Map<string, { columns: string[]; keys: string[] }>();
      for (const [key, lost] of gone) {
        const rest = columns.filter((column) => !lost.has(column));
        const same = besides.get(rest.join()) ?? { columns: rest, keys: [] };
        same.keys.push(key);
        if (rest.length > 0) besides.set(rest.join(), same);
      }
      let exact = results[2 * index + 1] ?? 0;
      for (const { columns: rest, keys } of besides.values()) {
        const expressions = rest.map(identifier);
        exact += await number(
          exactSql(table, expressions, "IN"),
          search.exact,
          JSON.stringify(keys),
        );
        for (const { key, said } of await jsonRows<{ key: string; said: string }>(
          db
            .prepare(
              `${TERMS}, texts AS MATERIALIZED (
                 SELECT ${keySql} AS key, ${haystack(expressions)} AS hay, ${asOne(expressions)} AS said
                   FROM ${identifier(name)} WHERE ${keySql} IN ${listed("?2")})
               SELECT key, said FROM texts WHERE ${holds("hay")}`,
            )
            .bind(terms, JSON.stringify(keys)),
        ))
          if (says(said, passages))
            quoted.push({ table: name, key: `${key}/rest`, targetId: null });
      }
      counts.push({ table, others, exact });
    }
  }

  const clearedRows = [...cleared].flatMap(([table, rows]) =>
    [...rows.keys()].map((key) => ({ table, key })),
  );
  if (clearedRows.length > MAX_CLEARED_ROWS) throw new ContentRemovalError("TOO_LARGE");
  // Public rows first: the operator can act on those.
  quoted.sort((a, b) => Number(a.targetId === null) - Number(b.targetId === null));
  const files = await jsonRows<{ store: "private" | "public"; sha256: string }>(
    db
      .prepare(
        `SELECT store, sha256 FROM (
           SELECT 'private' AS store, sha256 FROM artifact_publications
             WHERE event_id IN (SELECT value FROM json_each(?1)) OR evidence_event_id IN (SELECT value FROM json_each(?1))
           UNION SELECT 'public', sha256 FROM artifact_publications
             WHERE event_id IN (SELECT value FROM json_each(?1)) OR evidence_event_id IN (SELECT value FROM json_each(?1))
           UNION SELECT 'private', replace(cas_hash, 'sha256:', '') FROM workshop_objects
             WHERE cas_hash IS NOT NULL AND workshop_id IN (SELECT value FROM json_each(?2))
           UNION SELECT 'private', replace(cas_hash, 'sha256:', '') FROM workshop_revisions
             WHERE cas_hash IS NOT NULL AND workshop_id || '/' || version IN (SELECT value FROM json_each(?3))
           UNION SELECT json_extract(value, '$.store'), json_extract(value, '$.sha256') FROM json_each(?4))
         ORDER BY store, sha256`,
      )
      .bind(
        eventIds,
        JSON.stringify([...(cleared.get("workshop_objects")?.keys() ?? [])]),
        JSON.stringify([...(cleared.get("workshop_revisions")?.keys() ?? [])]),
        JSON.stringify(restored?.files ?? []),
      ),
  );
  const cursor = await db
    .prepare("SELECT public_seq FROM problems WHERE id = ?")
    .bind(problemId)
    .first<{ public_seq: number }>();
  if (cursor === null && restored === undefined) throw new ContentRemovalError("UNAVAILABLE");
  return {
    problemId,
    publicSeq: cursor?.public_seq ?? null,
    authors,
    events: [
      ...[...kept].map(([id, retained]) => ({ id, retained })),
      ...(restored?.withoutText ?? []).flatMap((id) => {
        const retained = restored?.retained.get(id);
        return retained === undefined ? [] : [{ id, retained }];
      }),
    ],
    texts,
    mainTexts,
    cleared: clearedRows,
    quoted: quoted.slice(0, CONTENT_REMOVAL_MAX_ROWS),
    files: files.map(({ store, sha256 }) => ({ store, sha256 })),
    search,
    whole,
    rewritten,
    counts,
    longDrafts: { owners, count: longDrafts.n },
    leaseHolders: events.flatMap(({ type, fellowId }) =>
      type.startsWith("lease.") && fellowId !== null ? [fellowId] : [],
    ),
    incomplete: {
      short_texts: search.short,
      further_texts: search.further,
      long_drafts: unopened,
      unlisted_rows: unread + Math.max(0, quoted.length - CONTENT_REMOVAL_MAX_ROWS),
    },
    own,
    head,
    caseContexts,
  };
}

/* -------------------------------------------------------------- the transaction */

export interface RemovalHeader {
  readonly removalId: string;
  readonly operatorId: string;
  readonly targetKind: string;
  readonly targetId: string;
  readonly category: ContentRemovalCategory;
  readonly auditEventId: string;
  readonly idempotencyKeyHash: string;
  readonly requestDigest: string;
  readonly stepUpAuthenticatedAt: number;
  readonly createdAt: string;
}

/** SQLite has no way to raise an error outside a trigger; this overflows on purpose. */
const refuseUnless = (condition: string) =>
  `SELECT CASE WHEN ${condition} THEN 0 ELSE abs(-9223372036854775807 - 1) END`;

const headerStatement = (
  db: D1Database,
  header: RemovalHeader,
  problemId: string,
  eventCount: number,
  incomplete: RemovalGaps,
) =>
  db
    .prepare(
      `INSERT INTO content_removals (removal_id, operator_id, problem_id, target_kind, target_id,
         category, audit_event_id, idempotency_key_hash, request_digest, step_up_authenticated_at,
         event_count, created_at, incomplete_json) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      header.removalId,
      header.operatorId,
      problemId,
      header.targetKind,
      header.targetId,
      header.category,
      header.auditEventId,
      header.idempotencyKeyHash,
      header.requestDigest,
      header.stepUpAuthenticatedAt,
      eventCount,
      header.createdAt,
      JSON.stringify(incomplete),
    );
const textStatement = (db: D1Database, removalId: string, texts: readonly TextDigests[]) =>
  db
    .prepare(
      `INSERT INTO content_removed_texts (removal_id, text_no, text_digest, is_whole)
       SELECT ?1, json_extract(value, '$[0]'), json_extract(value, '$[1]'), json_extract(value, '$[2]')
         FROM json_each(?2)`,
    )
    .bind(
      removalId,
      JSON.stringify(
        texts.flatMap(({ whole, parts }, index) => [
          [index, whole, 1],
          ...parts.map((part) => [index, part, 0]),
        ]),
      ),
    );
const sealStatement = (db: D1Database, removalId: string) =>
  db
    .prepare("UPDATE content_removals SET sealed_at = created_at WHERE removal_id = ?")
    .bind(removalId);

const fileStatement = (db: D1Database, removalId: string, files: readonly RemovalFile[]) =>
  db
    .prepare(
      `INSERT INTO content_redaction_files (store, sha256, removal_id)
       SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?1 FROM json_each(?2)`,
    )
    .bind(removalId, JSON.stringify(files.map(({ store, sha256 }) => [store, sha256])));

/** D1 takes two megabytes in one value. */
const EDIT_BYTES = 1_000_000;
/** Write the shortened private copies, but only over the text that was read. */
function rewriteStatements(
  db: D1Database,
  table: string,
  rule: PrivateCopy,
  rows: readonly RewrittenRow[],
): D1PreparedStatement[] {
  const columns = Object.keys(rows[0]?.values ?? {});
  const parts: string[][] = [[]];
  let size = 0;
  for (const { key, version, values } of rows) {
    const edit = JSON.stringify([key, version, ...columns.map((column) => values[column] ?? null)]);
    if (size + edit.length > EDIT_BYTES && size > 0) {
      parts.push([]);
      size = 0;
    }
    parts.at(-1)?.push(edit);
    size += edit.length;
  }
  return parts.flatMap((edits) => [
    db
      .prepare(
        `UPDATE ${table} SET ${columns.map((column, index) => `${column} = edit.new_${index}`).join(", ")}
          FROM (SELECT json_extract(value, '$[0]') AS edited_key, json_extract(value, '$[1]') AS edited_version,
            ${columns.map((_, index) => `json_extract(value, '$[${index + 2}]') AS new_${index}`).join(", ")}
            FROM json_each(?1)) edit
          WHERE ${rule.key} = edit.edited_key AND ${rule.version} IS edit.edited_version`,
      )
      .bind(`[${edits.join(",")}]`),
    // Its author wrote on in between: then nothing at all happens, and the caller searches again.
    db.prepare(refuseUnless("changes() = ?1")).bind(edits.length),
  ]);
}

/**
 * One transaction: record, clear, search again, seal. If a single statement fails or
 * the last search still finds the text, nothing at all is changed. `effects` are the
 * caller's own statements (audit, public log, journal).
 */
export function contentRemovalStatements(
  db: D1Database,
  plan: RemovalPlan,
  header: RemovalHeader,
  removedTexts: readonly TextDigests[],
  effects: readonly D1PreparedStatement[],
): D1PreparedStatement[] {
  const id = header.removalId;
  const byTable = new Map<string, string[]>();
  for (const { table, key } of plan.cleared)
    byTable.set(table, [...(byTable.get(table) ?? []), key]);
  const keys = (table: string) => JSON.stringify(byTable.get(table) ?? []);
  const statements: D1PreparedStatement[] = [
    headerStatement(db, header, plan.problemId, plan.events.length, plan.incomplete),
    // A version added since the search would keep its text unseen.
    db
      .prepare(refuseUnless("(SELECT public_seq FROM problems WHERE id = ?1) IS ?2"))
      .bind(plan.problemId, plan.publicSeq),
    // Of a long draft the tables hold only the beginning, so a new one has to be opened first.
    db
      .prepare(refuseUnless(`${LONG_DRAFTS} IS ?2`))
      .bind(plan.longDrafts.owners, plan.longDrafts.count),
    // Somebody wrote the words into another row since the search.
    ...plan.counts.map(({ table, others }) =>
      db
        .prepare(refuseUnless(`(${othersSql(table)}) <= ?3`))
        .bind(plan.search.terms, keys(table.name), others),
    ),
    db
      .prepare(
        `INSERT INTO content_redactions (event_id, removal_id, retained_json)
         SELECT json_extract(value, '$[0]'), ?1, json_extract(value, '$[1]') FROM json_each(?2)`,
      )
      .bind(
        id,
        JSON.stringify(plan.events.map((event) => [event.id, canonicalJson(event.retained)])),
      ),
    db
      .prepare(
        `INSERT INTO content_redaction_rows (table_name, row_key, removal_id, outcome, target_id)
         SELECT json_extract(value, '$[0]'), json_extract(value, '$[1]'), ?1,
           json_extract(value, '$[2]'), json_extract(value, '$[3]') FROM json_each(?2)`,
      )
      .bind(
        id,
        JSON.stringify([
          ...plan.cleared.map(({ table, key }) => [table, key, "cleared", null]),
          ...plan.quoted.map(({ table, key, targetId }) => [table, key, "quoted", targetId]),
        ]),
      ),
    textStatement(db, id, removedTexts),
    fileStatement(db, id, plan.files),
    db
      .prepare(
        `UPDATE event_content SET payload_json = '${REDACTED_PAYLOAD_JSON}', redacted_at = ?2,
           redaction_reason = ?3
          WHERE redacted_at IS NULL
            AND event_id IN (SELECT event_id FROM content_redactions WHERE removal_id = ?1)`,
      )
      .bind(id, header.createdAt, header.category),
  ];
  // The search tables first: their rows are found through the claims they copy.
  const names = [...plan.own.keys()].sort(
    (a, b) => Number(OWN_ROWS[a].set !== null) - Number(OWN_ROWS[b].set !== null),
  );
  for (const name of names) {
    const { table, match, set } = OWN_ROWS[name];
    const where = `WHERE ${match} IN (SELECT value FROM json_each(?))`;
    statements.push(
      db
        .prepare(
          set === null
            ? `DELETE FROM ${table} ${where}`
            : `UPDATE ${table} SET ${clearingSql(set)} ${where}`,
        )
        .bind(JSON.stringify(plan.own.get(name))),
    );
  }
  const head = Object.entries(plan.head);
  if (head.length > 0)
    statements.push(
      db
        .prepare(`UPDATE problems SET ${head.map(([key]) => `${key} = ?`).join(", ")} WHERE id = ?`)
        .bind(...head.map(([, value]) => value), plan.problemId),
    );
  for (const [table, rule] of Object.entries(PRIVATE_COPIES)) {
    const keysOfWhole = plan.whole.get(table) ?? [];
    if (keysOfWhole.length > 0)
      statements.push(
        db
          .prepare(
            `UPDATE ${table} SET ${clearingSql(rule.set)}
              WHERE ${rule.key} IN (SELECT value FROM json_each(?))`,
          )
          .bind(JSON.stringify(keysOfWhole)),
      );
    const edited = plan.rewritten.get(table) ?? [];
    if (edited.length > 0) statements.push(...rewriteStatements(db, table, rule, edited));
  }
  for (const { cases, appeals } of SCREENING_CASES) {
    const all = byTable.get(cases) ?? [];
    const contexts = all.filter((key) => plan.caseContexts.has(`${cases}/${key}`));
    const whole = all.filter((key) => !plan.caseContexts.has(`${cases}/${key}`));
    if (whole.length > 0)
      statements.push(
        db
          .prepare(
            `UPDATE ${cases} SET contextual_input_json = NULL,
               candidate_json = json_object('kind', json_extract(candidate_json, '$.kind'),
                 'statement', ${MARK_SQL}, 'falsifier', NULL),
               decided_at = iif(state = 'pending', ?2, decided_at),
               state = iif(state = 'pending', 'superseded', state)
              WHERE case_id IN (SELECT value FROM json_each(?1))`,
          )
          .bind(JSON.stringify(whole), header.createdAt),
      );
    if (contexts.length > 0)
      statements.push(
        db
          .prepare(
            `UPDATE ${cases} SET contextual_input_json = json_remove(contextual_input_json, '$.context')
              WHERE case_id IN (SELECT value FROM json_each(?1))`,
          )
          .bind(JSON.stringify(contexts)),
      );
    if (byTable.has(appeals))
      statements.push(
        db
          .prepare(
            `UPDATE ${appeals} SET statement = ${MARK_SQL}
              WHERE appeal_id IN (SELECT value FROM json_each(?1))`,
          )
          .bind(keys(appeals)),
      );
  }
  // An index keeps the words of a row that changed or went until its segments are merged:
  // also of an older version, and of a claim that was hidden before.
  for (const [index, copied] of [
    ["public_claim_fts", ["public_claim_fts", "claims", "claim_versions"]],
    ["private_workshop_search", ["workshop_objects", "workshop_revisions"]],
  ] as const)
    if (copied.some((table) => byTable.has(table)))
      statements.push(db.prepare(`INSERT INTO ${index}(${index}) VALUES ('optimize')`));
  // The stored answer to a lease repeats it. No other answer to a write repeats a text;
  // the test "no stored answer" holds that. A second try with the same key asks anew.
  if (plan.leaseHolders.length > 0)
    statements.push(
      db
        .prepare(
          `DELETE FROM session_write_replays WHERE scope = 'acquire_lease'
            AND principal_scope IN (SELECT value FROM json_each(?))`,
        )
        .bind(JSON.stringify(plan.leaseHolders)),
    );
  statements.push(...effects);
  // A row that was to lose the words still has them, or one of the records above repeats them.
  for (const { table, exact } of plan.counts)
    statements.push(
      db
        .prepare(refuseUnless(`(${exactSql(table, table.expressions, "NOT IN")}) <= ?3`))
        .bind(plan.search.exact, "[]", exact),
    );
  statements.push(sealStatement(db, id));
  return statements;
}

/** What the log compares before and after: the ledger rows of the removed objects, which
 * change, and the newest checkpoint, which does not. */
export async function removalStateDigests(
  db: D1Database,
  plan: Pick<RemovalPlan, "own" | "problemId">,
): Promise<{ readonly projection_digest: string; readonly checkpoint_digest: string | null }> {
  const rows: unknown[] = [];
  for (const [name, matches] of plan.own) {
    const { table, key, match, set } = OWN_ROWS[name];
    const found = await jsonRows<Json>(
      db
        .prepare(
          `SELECT ${set === null ? `${key} AS key` : "*"} FROM ${table}
            WHERE ${match} IN (SELECT value FROM json_each(?)) ORDER BY ${key}`,
        )
        .bind(JSON.stringify(matches)),
    );
    rows.push([name, found]);
  }
  const checkpoint = await db
    .prepare(
      `SELECT checkpoint_digest FROM integrity_checkpoints WHERE problem_id = ?
        ORDER BY checkpoint_seq DESC LIMIT 1`,
    )
    .bind(plan.problemId)
    .first<{ checkpoint_digest: string }>();
  return {
    projection_digest: await sha256Hex(canonicalJson(rows)),
    checkpoint_digest: checkpoint?.checkpoint_digest ?? null,
  };
}

/** A plan that no longer fits the database fails as a whole; the caller plans again. */
export function removalChangedMeanwhile(error: unknown): boolean {
  return /integer overflow/i.test(String(error instanceof Error ? error.message : error));
}

/* ------------------------------------------------------------------ the events */

interface ContentRow {
  id: string;
  problem_id: string;
  seq: number;
  type: string;
  object_kind: string;
  object_id: string | null;
  object_version: number | null;
  payload_sha256: string;
  actor_fellow_id: string | null;
  actor_sponsor_id: string | null;
  payload_json: string;
}

/** Load events by a trusted condition, only those whose text is still there. */
export async function readRemovalEvents(
  db: D1Database,
  condition: string,
  bindings: readonly (string | number)[],
): Promise<RemovalEvent[]> {
  const rows = await jsonRows<ContentRow>(
    db
      .prepare(
        `SELECT e.id, e.problem_id, e.seq, e.type, e.object_kind, e.object_id, e.object_version,
                e.payload_sha256, e.actor_fellow_id, e.actor_sponsor_id, c.payload_json
           FROM events e JOIN event_content c ON c.event_id = e.id
          WHERE c.redacted_at IS NULL AND (${condition}) ORDER BY e.seq LIMIT 1001`,
      )
      .bind(...bindings),
  );
  return rows.flatMap((row) => {
    const payload: unknown = JSON.parse(row.payload_json);
    if (!isObject(payload) || !holdsText(row.type, payload)) return [];
    return [
      {
        id: row.id,
        problemId: row.problem_id,
        seq: row.seq,
        type: row.type,
        objectKind: row.object_kind,
        objectId: row.object_id,
        objectVersion: row.object_version,
        payloadSha256: row.payload_sha256,
        fellowId: row.actor_fellow_id,
        sponsorId: row.actor_sponsor_id,
        payload,
      },
    ];
  });
}
