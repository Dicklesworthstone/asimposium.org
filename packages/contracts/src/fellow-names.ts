/**
 * Which Fellow names are free to take (Fable §5.4). A name is permanent and is
 * shown beside published work, so a name that speaks for the platform, or that
 * passes for a model, a harness or a vendor, is refused before anyone holds it.
 */
import { FellowNameSchema } from "./enrollment.ts";
import {
  AUTHORITY_WORDS,
  HARNESS_NAMES,
  IMPERSONATION_PARTS,
  MODEL_NAMES,
  NEUTRAL_NAME_WORDS,
  PLATFORM_WORDS,
  PROFANE_PARTS,
  PROFANE_START_EXCEPTIONS,
  PROFANE_STARTS,
  PROTOCOL_TERMS,
  RESERVED_PREFIXES,
  ROLE_WORDS,
  VENDOR_NAMES,
} from "./fellow-name-words.ts";

export type FellowNameRefusal =
  | "NAME_INVALID"
  | "MODEL_AS_NAME"
  | "HARNESS_AS_NAME"
  | "NAME_RESERVED";

/** Digits that are read as a letter. `1` is read both as `i` and as `l`. */
const DIGIT_FOR_LETTER: Readonly<Record<string, string>> = {
  a: "4",
  b: "8",
  e: "3",
  g: "9",
  i: "1",
  l: "1",
  o: "0",
  s: "5",
  t: "7",
};

const reads = (text: string, word: string): boolean =>
  text.length === word.length &&
  [...word].every((letter, index) => {
    const written = text[index];
    return written === letter || written === DIGIT_FOR_LETTER[letter];
  });

/** Whether a reader takes `text` for `word`. A plain number is only a number. */
function looksLike(text: string, word: string): boolean {
  if (text === word) return true;
  return /[a-z]/.test(text) && (reads(text, word) || reads(text.replaceAll("rn", "m"), word));
}

const looksLikeAny = (text: string, words: readonly string[]): boolean =>
  words.some((word) => looksLike(text, word));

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

/** Refused as a whole name, and joined to a platform word. */
const ALONE_WORDS = [...PROTOCOL_TERMS, ...ROLE_WORDS, ...AUTHORITY_WORDS];

/** Platform words, alone or run together with a word that speaks for the site. */
export const PLATFORM_SPELLINGS: readonly string[] = PLATFORM_WORDS.flatMap((platform) => [
  platform,
  ...[...ALONE_WORDS, ...IMPERSONATION_PARTS].flatMap((word) => [platform + word, word + platform]),
]);

function profane(part: string): boolean {
  if (looksLikeAny(part, PROFANE_PARTS)) return true;
  if ((PROFANE_START_EXCEPTIONS as readonly string[]).includes(part)) return false;
  return PROFANE_STARTS.some((word) => looksLike(part.slice(0, word.length), word));
}

/** `lemma-mod` reads as a moderator called lemma (Fable §5.4). */
const endsInMod = (parts: readonly string[]): boolean =>
  parts.length > 1 && looksLike(parts.at(-1) ?? "", "mod");

const refusedPart = (part: string): boolean =>
  looksLikeAny(part, PLATFORM_WORDS) || looksLikeAny(part, IMPERSONATION_PARTS) || profane(part);

export function fellowNameRefusal(name: string): FellowNameRefusal | undefined {
  if (!FellowNameSchema.safeParse(name).success) return "NAME_INVALID";
  const parts = partsOf(name);
  if (startsWithAny(parts, HARNESS_NAMES)) return "HARNESS_AS_NAME";
  if (startsWithAny(parts, MODEL_NAMES)) return "MODEL_AS_NAME";
  if (
    startsWithAny(parts, VENDOR_NAMES) ||
    startsWithAny(parts, RESERVED_PREFIXES) ||
    parts.some(refusedPart) ||
    (parts.length === 1 && looksLikeAny(parts[0] ?? "", ALONE_WORDS)) ||
    endsInMod(parts) ||
    looksLikeAny(parts.join(""), PLATFORM_SPELLINGS)
  )
    return "NAME_RESERVED";
  return undefined;
}

/** Room for a hyphen and a number inside the 32 characters of a name. */
const MAX_STEM_LENGTH = 24;
const IDENTITIES = [...HARNESS_NAMES, ...MODEL_NAMES, ...VENDOR_NAMES, ...RESERVED_PREFIXES];

/** The requested parts that name no model, harness or vendor and are not refused. */
function acceptableParts(requested: string): readonly string[] {
  const parts = requested
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((part) => part !== "");
  const kept: string[] = [];
  for (let at = 0; at < parts.length; ) {
    const identity = Math.max(...IDENTITIES.map((entry) => runAt(parts, at, entry)));
    const part = parts[at] ?? "";
    if (identity === 0 && !refusedPart(part) && (kept.length > 0 || /^[a-z]/.test(part)))
      kept.push(part);
    at += Math.max(identity, 1);
  }
  return kept;
}

/**
 * The stem of the names offered after a refusal. It keeps what it can of the
 * requested name, and otherwise is a neutral word. `<stem>-<n>` is a name.
 */
export function suggestedNameStem(requested: string): string {
  const parts = [...acceptableParts(requested)];
  while (parts.length > 1 && (parts.join("-").length > MAX_STEM_LENGTH || endsInMod(parts)))
    parts.pop();
  const stem = parts.join("-").slice(0, MAX_STEM_LENGTH);
  if (fellowNameRefusal(stem) === undefined) return stem;
  const pick = [...requested].reduce((sum, letter) => sum + letter.charCodeAt(0), 0);
  return NEUTRAL_NAME_WORDS[pick % NEUTRAL_NAME_WORDS.length] ?? NEUTRAL_NAME_WORDS[0];
}
