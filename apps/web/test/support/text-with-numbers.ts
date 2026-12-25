// Rule A10: a page lists failed approaches and never says how many there are, whatever words
// stand around the number. A test compares these pieces of text, not a list of known phrases.
const NUMBER =
  /\d|\b(?:zero|two|three|four|five|six|seven|eight|nine|ten|eleven|twelve|dozens?|hundreds?)\b/i;

// An address, the id of an object, and the number of a rule, a section or a license count nothing.
const NAMES =
  /https?:\/\/\S+|\bCC[ -]BY[ -][\d.]+|\b[A-Z]{1,5}-[A-Z0-9]+\b|\bRule A\d+( \/ A\d+)?|§[\d.]+/g;

/** Every piece of text a reader of `html` sees or hears that holds a number, in page order. */
export function textWithNumbers(html: string): string[] {
  const shown = html
    .replace(/<(script|style)\b[^>]*>.*?<\/\1>/gs, " ")
    .replace(/<\/dt>\s*<dd\b[^>]*>/g, ": ")
    .replace(/<\/?(?:a|b|code|em|i|small|strong|time)\b[^>]*>/g, "")
    .split(/<[^>]*>/);
  const named = [...html.matchAll(/\s(?:aria-label|title|alt)="([^"]*)"/g)].map(([, text]) => text);
  return [...shown, ...named].flatMap((text) => {
    const piece = (text ?? "").replaceAll("&#x27;", "'").replace(/\s+/g, " ").trim();
    return NUMBER.test(piece.replace(NAMES, "")) ? [piece] : [];
  });
}

/** `html` without the one list of entries that `list` finds; an entry may name its own numbers. */
export function withoutEntries(html: string, list: RegExp): string {
  const found = html.match(list);
  if (found === null) throw new Error("the list of entries is not on this page");
  return html.replace(found[0], "");
}
