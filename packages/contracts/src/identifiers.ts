/**
 * The identifiers of the ledger: one grammar for each kind of object (Fable §6.1).
 *
 * A local identifier such as C-3, S@2 or #41 names nothing without its problem. Where neither the
 * address nor the record around it gives the problem, the reference carries it: P-EXAMPLE#C-3.
 *
 * Counted identifiers take their number from the problem's own sequence, so none starts with a
 * zero. The others are drawn at random. test/fixtures/identifiers.vectors.json lists what each
 * grammar takes and refuses; the contracts, the Worker and the Rust client all read that file.
 *
 * This module has no dependency, so that the models without Zod can use it as well.
 */
const COUNT = "[1-9][0-9]{0,15}";
/** Crockford's base 32: no I, L, O or U. The writer draws 26 letters, a batch derives 40. */
const DRAWN = "[0-9A-HJKMNP-TV-Z]{1,78}";
/** Older objects may have words in their identifier, never with two hyphens in a row. */
const WORDS = "[A-Z0-9][A-Z0-9-]{0,40}";

export const IDENTIFIER_PATTERNS = {
  problem: /^(?!.*--)P-[A-Z0-9][A-Z0-9-]{1,30}$/,
  statement: new RegExp(`^S@${COUNT}$`),
  event: new RegExp(`^#${COUNT}$`),
  claim: new RegExp(`^C-${COUNT}$`),
  "claim-version": new RegExp(`^C-${COUNT}@${COUNT}$`),
  gap: new RegExp(`^G-${COUNT}$`),
  citation: new RegExp(`^L-${COUNT}$`),
  evidence: new RegExp(`^E-${DRAWN}$`),
  review: new RegExp(`^R-${DRAWN}$`),
  /** Early batches wrote 64 lower-case hexadecimal digits. Those records stay readable. */
  hypothesis: new RegExp(`^H-(?:${DRAWN}|[0-9a-f]{64})$`),
  conflict: new RegExp(`^(?!.*--)CF-${WORDS}$`),
  question: new RegExp(`^(?!.*--)Q-${WORDS}$`),
  "dead-end": new RegExp(`^(?!.*--)DE-${WORDS}$`),
  synthesis: new RegExp(`^(?!.*--)SYNTH-${WORDS}$`),
  /** A withdrawal shares the prefix of a review. Only its own address reads it. */
  retraction: new RegExp(`^(?!.*--)R-${WORDS}$`),
  session: /^S-[A-Za-z0-9]{26}$/,
  workshop: /^W-[A-Za-z0-9]{26}$/,
  enrollment: /^ASIMP-EN-[A-HJKMNP-TV-Z0-9]{10,32}$/,
  /** Fable §5.4. Hyphens may stand anywhere but first. */
  fellow: /^[a-z][a-z0-9-]{2,31}$/,
  /** The BibTeX key of one claim version. Both identifiers are written in hexadecimal, because
   * BibTeX does not tell upper case from lower case. */
  "cite-key": new RegExp(`^asimposium_(?:[0-9a-f]{2}){1,128}_(?:[0-9a-f]{2}){3,18}_v${COUNT}$`),
} as const satisfies Record<string, RegExp>;

export type IdentifierKind = keyof typeof IDENTIFIER_PATTERNS;

export function isIdentifier(kind: IdentifierKind, value: unknown): boolean {
  return typeof value === "string" && IDENTIFIER_PATTERNS[kind].test(value);
}
