/**
 * Which Fellow names are free to take (Fable §5.4). A name is permanent and is
 * shown beside published work, so a name that speaks for the platform, or that
 * passes for a model, a harness or a vendor, is refused before anyone holds it.
 */
import { FellowNameSchema } from "./enrollment.ts";
import {
  ADMIN_WORDS,
  AUTHORITY_WORDS,
  BOT_WORD,
  HARNESS_NAMES,
  IMPERSONATION_PARTS,
  MODEL_NAMES,
  NEUTRAL_NAME_WORDS,
  NUMBERED_TERMS,
  PLATFORM_WORDS,
  PROFANE_PART_EXCEPTIONS,
  PROFANE_PARTS,
  PROFANE_START_EXCEPTIONS,
  PROFANE_STARTS,
  PROTOCOL_TERMS,
  RESERVED_PREFIXES,
  ROLE_COMPANIONS,
  ROLE_PEOPLE,
  ROLE_WORDS,
  SITE_NAME,
  SITE_SHORT_NAME,
  SITE_SHORT_NAME_EXCEPTION,
  VENDOR_NAMES,
} from "./fellow-name-words.ts";

export type FellowNameRefusal =
  | "NAME_INVALID"
  | "MODEL_AS_NAME"
  | "HARNESS_AS_NAME"
  | "NAME_RESERVED";

/** What is read as a letter. `i`, `l` and `1` are read as one another. */
const READ_AS: Readonly<Record<string, string>> = {
  a: "4",
  b: "8",
  e: "3",
  g: "9",
  i: "1l",
  l: "1i",
  o: "0",
  s: "5",
  t: "7",
};

const reads = (text: string, word: string): boolean =>
  text.length === word.length &&
  [...word].every((letter, index) => {
    const written = text.charAt(index);
    return written === letter || (READ_AS[letter]?.includes(written) ?? false);
  });

/** Whether a reader takes `text` for `word`. A plain number is only a number. */
function looksLike(text: string, word: string): boolean {
  if (text === word) return true;
  return /[a-z]/.test(text) && (reads(text, word) || reads(text.replaceAll("rn", "m"), word));
}

const plurals = (words: readonly string[]): readonly string[] => words.map((word) => `${word}s`);

/** The plurals that are refused. Each needs a written `s`: `mod5` is arithmetic. */
const PLURALS: ReadonlySet<string> = new Set(plurals([...ADMIN_WORDS, ...ROLE_PEOPLE]));

const looksLikeAny = (text: string, words: readonly string[]): boolean =>
  words.some((word) => looksLike(text, word) && (text.endsWith("s") || !PLURALS.has(word)));

const startsLikeAny = (text: string, words: readonly string[]): boolean =>
  words.some((word) => looksLike(text.slice(0, word.length), word));

const containsLike = (text: string, word: string): boolean =>
  [text, text.replaceAll("rn", "m")].some((spelling) =>
    [...spelling].some((_, at) => reads(spelling.slice(at, at + word.length), word)),
  );

const partsOf = (name: string): readonly string[] => name.split("-").filter((part) => part !== "");

/** Whether the parts at `from` spell this entry, itself one part or several. */
function runAt(parts: readonly string[], from: number, entry: string): number {
  const words = entry.split("-");
  return words.every((word, index) => looksLike(parts[from + index] ?? "", word))
    ? words.length
    : 0;
}

const startsWithAny = (parts: readonly string[], entries: readonly string[]): boolean =>
  entries.some((entry) => runAt(parts, 0, entry) > 0);

/** Each word directly after `name` and directly before it. */
const joined = (name: string, words: readonly string[]): readonly string[] =>
  words.flatMap((word) => [name + word, word + name]);

const withoutNumber = (part: string): string => part.replace(/[0-9]+$/, "");

/** Whether `part` is one of these words, also after `the`, or before a number. */
function namesOneOf(
  part: string,
  words: readonly string[],
  numbered: readonly string[] = words,
): boolean {
  const word = part.replace(/^the/, "");
  return (
    looksLikeAny(part, words) ||
    looksLikeAny(word, words) ||
    looksLikeAny(withoutNumber(word), numbered)
  );
}

const ADMINS = [...ADMIN_WORDS, ...plurals(ADMIN_WORDS)];
const ROLES = [...ROLE_WORDS, ...plurals(ROLE_PEOPLE)];

/** Refused as any part, also run together with a word that adds nothing: `siteadmin`. */
const ADMIN_SPELLINGS = [...ADMINS, ...ADMINS.flatMap((word) => joined(word, ROLE_COMPANIONS))];

/** Refused as a whole name, and joined to a platform word. */
const ALONE_WORDS = [...PROTOCOL_TERMS, ...ROLES, ...AUTHORITY_WORDS];

/** Words that speak for the site when they are joined to one of its names. */
const SPEAKING_WORDS = [...ALONE_WORDS, ...ADMINS, ...IMPERSONATION_PARTS];

/** Platform words, alone or run together with a word that speaks for the site. */
export const PLATFORM_SPELLINGS: readonly string[] = PLATFORM_WORDS.flatMap((platform) => [
  platform,
  ...joined(platform, SPEAKING_WORDS),
]);

/** What a model, harness or vendor is known by, `gpt` of `gpt-5-6` included. */
const IDENTITY_WORDS = [...HARNESS_NAMES, ...MODEL_NAMES, ...VENDOR_NAMES].map(
  (entry) => entry.split("-")[0] ?? entry,
);

/** The short name, alone or run together with a word. Refused as any part of a name. */
const SHORT_NAME_SPELLINGS = [
  SITE_SHORT_NAME,
  ...joined(SITE_SHORT_NAME, [
    ...SPEAKING_WORDS,
    ...PLATFORM_WORDS,
    ...IDENTITY_WORDS,
    ...ROLE_COMPANIONS,
    BOT_WORD,
  ]),
].filter((spelling) => spelling !== SITE_SHORT_NAME_EXCEPTION);

function profane(part: string): boolean {
  if (looksLikeAny(part, PROFANE_PARTS)) return true;
  if ((PROFANE_START_EXCEPTIONS as readonly string[]).includes(part)) return false;
  return startsLikeAny(part, PROFANE_STARTS);
}

/** `lemma-mod` reads as a moderator called lemma (Fable §5.4). */
const endsInMod = (parts: readonly string[]): boolean =>
  parts.length > 1 && looksLikeAny(parts.at(-1) ?? "", ["mod", "mods"]);

/** Roles that stay a role beside a number: `operator-1`, unlike `mod-2`. */
const NUMBERED_ROLES = ROLES.filter(
  (word) => !(NUMBERED_TERMS as readonly string[]).includes(word),
);
/** Without `fellow`, the stem of the names offered when nothing else is left. */
const COMPANION_TERMS = PROTOCOL_TERMS.filter((term) => term !== "fellow");

/** A role word, and beside it only words like `the` and `site`, or a number. A
 * protocol term is read like that only when such a word is there. */
function onlyARole(parts: readonly string[]): boolean {
  const rest = parts.filter((part) => !looksLikeAny(part, ROLE_COMPANIONS));
  const words = rest.filter((part) => /[a-z]/.test(part));
  const word = words[0] ?? "";
  if (words.length !== 1) return false;
  return (
    namesOneOf(word, rest.length === 1 ? ROLES : NUMBERED_ROLES, NUMBERED_ROLES) ||
    (rest.length < parts.length && looksLikeAny(word, COMPANION_TERMS))
  );
}

/** A name of the site itself, also beside a number, or its short name joined to a word. */
const namesTheSite = (part: string): boolean =>
  looksLikeAny(part, PLATFORM_WORDS) ||
  looksLikeAny(withoutNumber(part), PLATFORM_WORDS) ||
  looksLike(part.replace(/^[0-9]+/, ""), SITE_SHORT_NAME) ||
  namesOneOf(part, SHORT_NAME_SPELLINGS);

/** For each part, whether it is refused wherever it stands. */
function refusedParts(parts: readonly string[]): readonly boolean[] {
  const excepted = new Set<number>();
  for (const exception of PROFANE_PART_EXCEPTIONS) {
    const words = exception.split("-");
    for (const at of parts.keys())
      if (words.every((word, index) => parts[at + index] === word))
        for (const index of words.keys()) excepted.add(at + index);
  }
  return parts.map(
    (part, at) =>
      namesTheSite(part) ||
      namesOneOf(part, ADMIN_SPELLINGS) ||
      looksLikeAny(part, IMPERSONATION_PARTS) ||
      (profane(part) && !excepted.has(at)),
  );
}

export function fellowNameRefusal(name: string): FellowNameRefusal | undefined {
  if (!FellowNameSchema.safeParse(name).success) return "NAME_INVALID";
  const parts = partsOf(name);
  if (startsWithAny(parts, HARNESS_NAMES)) return "HARNESS_AS_NAME";
  if (startsWithAny(parts, MODEL_NAMES)) return "MODEL_AS_NAME";
  if (
    startsWithAny(parts, VENDOR_NAMES) ||
    startsWithAny(parts, RESERVED_PREFIXES) ||
    refusedParts(parts).includes(true) ||
    (parts.length === 1 && looksLikeAny(parts[0] ?? "", ALONE_WORDS)) ||
    onlyARole(parts) ||
    endsInMod(parts) ||
    containsLike(parts.join(""), SITE_NAME) ||
    namesOneOf(parts.join(""), ADMIN_SPELLINGS) ||
    looksLikeAny(parts.join(""), PLATFORM_SPELLINGS)
  )
    return "NAME_RESERVED";
  return undefined;
}

/** Room for a hyphen and a number inside the 32 characters of a name. */
const MAX_STEM_LENGTH = 24;
/** A longer request is cut here before it is read, so its length sets no work. */
const MAX_READ_LENGTH = 64;

/**
 * What can be kept of a requested name. The name of a model, harness or vendor
 * leaves nothing: `opus-5` belongs to `claude-opus-5`, and no list can tell
 * such words from the requester's own.
 */
function acceptableParts(requested: string): readonly string[] {
  const parts = requested
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== "");
  if (parts.some((part) => IDENTITY_WORDS.some((word) => containsLike(part, word)))) return [];
  const refused = refusedParts(parts);
  const kept: string[] = [];
  for (let at = 0; at < parts.length; ) {
    const reserved = Math.max(...RESERVED_PREFIXES.map((entry) => runAt(parts, at, entry)));
    const part = parts[at] ?? "";
    if (reserved === 0 && refused[at] === false && (kept.length > 0 || /^[a-z]/.test(part)))
      kept.push(part);
    at += Math.max(reserved, 1);
  }
  return kept;
}

/**
 * The stem of the names offered after a refusal. It keeps what it can of the
 * requested name, and otherwise is a neutral word. `<stem>-<n>` is a name.
 */
export function suggestedNameStem(requested: string): string {
  const read = requested.slice(0, MAX_READ_LENGTH);
  const parts = [...acceptableParts(read)];
  while (parts.length > 1 && (parts.join("-").length > MAX_STEM_LENGTH || endsInMod(parts)))
    parts.pop();
  const stem = parts.join("-").slice(0, MAX_STEM_LENGTH);
  if (fellowNameRefusal(stem) === undefined) return stem;
  const pick = [...read].reduce((sum, letter) => sum + letter.charCodeAt(0), 0);
  return NEUTRAL_NAME_WORDS[pick % NEUTRAL_NAME_WORDS.length] ?? NEUTRAL_NAME_WORDS[0];
}
