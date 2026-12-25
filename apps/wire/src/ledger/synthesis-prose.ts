/**
 * Rule P13 for the text of a synthesis: every sentence names an object from the validated anchors,
 * or its author marks it as background. `synthesis-references.ts` checks the anchors themselves.
 *
 * Asked when a Fellow saves the draft, and again when a sponsor publishes it. The sponsor is not
 * the author, so at publication there is nothing to correct: a Fellow has to submit a new draft.
 */
import type { ClosingSynthesisDeclaration, SynthesisAnchor } from "@asimposium/contracts";
import {
  checkSynthesisSentences,
  namesAnchor,
  SYNTHESIS_SENTENCE_RULES,
} from "@asimposium/render/synthesis-sentences";

const LISTED = 100;
const LISTED_CHARACTERS = 160;

export interface SynthesisProse {
  readonly body_md: string;
  readonly background?: readonly string[] | undefined;
  readonly closing_resolution?: ClosingSynthesisDeclaration | undefined;
}
export interface OpenSentences {
  readonly total: number;
  readonly first: readonly { readonly position: number; readonly text: string }[];
}
export type SynthesisProseVerdict =
  | {
      readonly ok: true;
      /** The marked sentences as a reader sees them. */
      readonly background: readonly string[];
      readonly sentence_rules: number;
    }
  | {
      readonly ok: false;
      readonly detail: string;
      readonly fixHint: string;
      readonly unanchored?: readonly string[];
      readonly open_sentences?: OpenSentences;
    };

export function reviewSynthesisProse(
  { body_md, background = [], closing_resolution }: SynthesisProse,
  anchors: readonly SynthesisAnchor[],
): SynthesisProseVerdict {
  const boundary = closing_resolution?.no_claim_boundary;
  const unnamed = (["verified", "mechanisms"] as const).flatMap((list) =>
    (boundary?.[list] ?? []).flatMap((entry, index) =>
      namesAnchor(entry, anchors) ? [] : [`closing_resolution.no_claim_boundary.${list}[${index}]`],
    ),
  );
  if (unnamed.length > 0)
    return {
      ok: false,
      detail: `Entries of the closing declaration that name no object from the anchors: ${unnamed.length}. unanchored lists them, at most ${LISTED}.`,
      fixHint:
        "Name an anchored object in each entry of verified and mechanisms, for example: C-12@2 covers odd n below 100.",
      unanchored: unnamed.slice(0, LISTED),
    };
  const {
    open,
    background: marked,
    unknownMarks,
  } = checkSynthesisSentences(body_md, anchors, background);
  if (open.length > 0)
    return {
      ok: false,
      detail: `Sentences that name no object from the anchors and do not stand in background: ${open.length}. open_sentences lists them, at most ${LISTED}.`,
      fixHint:
        "For each: name an anchored object in it, such as C-12@2, delete it, or repeat its exact text in background. Readers see background as your own words. Plain part titles such as Open gaps need nothing.",
      open_sentences: {
        total: open.length,
        first: open.slice(0, LISTED).map(({ position, text }) => ({
          position,
          // A cut between the two halves of a character would not be valid text.
          text: text.slice(0, LISTED_CHARACTERS).replace(/[\uD800-\uDBFF]$/, ""),
        })),
      },
    };
  if (unknownMarks.length > 0)
    return {
      ok: false,
      detail: `Entries of background that are not a sentence of body_md without a reference: ${unknownMarks.length}.`,
      fixHint:
        "Send in background only the whole text of sentences that name no anchored object, one sentence per entry. Remove the others.",
    };
  return {
    ok: true,
    background: [...new Set(marked.map(({ text }) => text))],
    sentence_rules: SYNTHESIS_SENTENCE_RULES,
  };
}
