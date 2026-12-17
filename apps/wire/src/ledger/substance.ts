let words: Intl.Segmenter | undefined;

/** P6 counts distinct descriptive words. Normalize only for the comparison,
 * leaving the published text and request digest exactly as submitted. */
export function hasDistinctWords(text: string, minimum: number): boolean {
  const normalized = text
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{Nd}]+/gu, " ");
  // A fixed locale keeps word boundaries independent of the host locale.
  // Segmentation also handles prose that has no spaces between words.
  words ??= new Intl.Segmenter("en", { granularity: "word" });
  const distinct = new Set<string>();
  for (const { segment, isWordLike } of words.segment(normalized)) {
    // Preserve the two-character minimum without counting combining marks
    // or the two UTF-16 halves of one symbol as separate letters.
    if (!isWordLike || !/[\p{L}\p{Nd}]\p{M}*[\p{L}\p{Nd}]/u.test(segment)) continue;
    distinct.add(segment);
    if (distinct.size >= minimum) return true;
  }
  return false;
}
