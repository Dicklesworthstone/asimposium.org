type Edit = "same" | "removed" | "added";
interface SourceSpan { kind: Edit; text: string }

/** Compare authored source, preserving spacing, Unicode and LaTeX exactly.
 * Bound the longest-common-subsequence table on an anonymous page. Long
 * divergent passages retain their full text as one replacement. */
export function formulationDiff(before: string, after: string) {
  const tokenize = (value: string) => value.match(/[\p{L}\p{M}\p{N}_]+|\s+|[^\s]/gu) ?? [];
  const old = tokenize(before);
  const next = tokenize(after);
  let first = 0;
  while (first < old.length && first < next.length && old[first] === next[first]) first++;
  let endOld = old.length;
  let endNext = next.length;
  while (endOld > first && endNext > first && old[endOld - 1] === next[endNext - 1]) {
    endOld--;
    endNext--;
  }

  const spans: SourceSpan[] = [];
  function append(kind: Edit, text: string) {
    if (text === "") return;
    const last = spans.at(-1);
    if (last?.kind === kind) last.text += text;
    else spans.push({ kind, text });
  }
  append("same", old.slice(0, first).join(""));
  const rows = endOld - first;
  const cols = endNext - first;
  const grouped = rows * cols > 250_000;
  if (grouped || rows === 0 || cols === 0) {
    append("removed", old.slice(first, endOld).join(""));
    append("added", next.slice(first, endNext).join(""));
  } else {
    const width = cols + 1;
    const lengths = new Uint16Array((rows + 1) * width);
    for (let i = rows - 1; i >= 0; i--) {
      for (let j = cols - 1; j >= 0; j--) {
        const cell = i * width + j;
        lengths[cell] = old[first + i] === next[first + j]
          ? 1 + lengths[cell + width + 1]!
          : Math.max(lengths[cell + width]!, lengths[cell + 1]!);
      }
    }
    let i = 0;
    let j = 0;
    while (i < rows || j < cols) {
      const cell = i * width + j;
      if (i < rows && j < cols && old[first + i] === next[first + j]) {
        append("same", old[first + i]!);
        i++;
        j++;
      } else if (i < rows && (j === cols || lengths[cell + width]! >= lengths[cell + 1]!)) {
        append("removed", old[first + i]!);
        i++;
      } else {
        append("added", next[first + j]!);
        j++;
      }
    }
  }
  append("same", old.slice(endOld).join(""));
  return { spans, grouped };
}
