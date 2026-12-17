/**
 * The one canonical JSON codec for integrity digests (bead asimposiumorg-phg).
 *
 * Rules, pinned by golden vectors in fixtures/canonical-json.vectors.json:
 * - object keys sorted by UTF-16 code unit (JavaScript's default sort), not by
 *   code point, so a key with a surrogate pair sorts before U+E000..U+FFFF;
 * - strings, booleans, null and numbers serialized exactly as JSON.stringify
 *   (so -0 is "0", 1.0 is "1", 1e21 is "1e+21");
 * - no whitespace;
 * - non-finite numbers, undefined, functions, symbols and bigints are refused,
 *   including as object members and array holes (never silently dropped).
 *
 * Callers may supply their own error factory so a refusal keeps the caller's
 * error class (Krater's input error, the split service's TypeError).
 */

export class CanonicalJsonError extends TypeError {
  constructor(message: string) {
    super(message);
    this.name = "CanonicalJsonError";
  }
}

export type CanonicalJsonRefusal = (message: string) => never;

const refuseDefault: CanonicalJsonRefusal = (message) => {
  throw new CanonicalJsonError(message);
};

export function canonicalJson(
  value: unknown,
  refuse: CanonicalJsonRefusal = refuseDefault,
): string {
  if (value === null || typeof value === "boolean" || typeof value === "string") {
    return JSON.stringify(value);
  }
  if (typeof value === "number") {
    if (!Number.isFinite(value)) refuse("canonical JSON numbers must be finite.");
    return JSON.stringify(value);
  }
  // Array.from visits holes as undefined, so a sparse array is refused rather
  // than serialized as invalid JSON ("[1,,3]").
  if (Array.isArray(value))
    return `[${Array.from(value, (item) => canonicalJson(item, refuse)).join(",")}]`;
  if (typeof value === "object") {
    const record = value as Readonly<Record<string, unknown>>;
    return `{${Object.keys(record)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key], refuse)}`)
      .join(",")}}`;
  }
  return refuse("canonical JSON values must be JSON values.");
}

export class AmbiguousRecordError extends Error {}

// Compare decimal values without converting the significand to a float.
// Trailing zeros and exponent notation alone don't change a ledger pin.
function decimalKey(token: string) {
  const [mantissa = "", exponent = "0"] = token.toLowerCase().split("e");
  const [whole = "", fraction = ""] = mantissa.replace(/^-/, "").split(".");
  const digits = (whole + fraction).replace(/^0+/, "");
  if (!digits) return "0";
  let end = digits.length;
  while (digits[end - 1] === "0") end--;
  const scale = Number(exponent) - fraction.length + (digits.length - end);
  return `${token.startsWith("-") ? "-" : ""}${digits.slice(0, end)}e${scale}`;
}

// Valid JSON has one colon outside strings per object member. JSON.parse
// collapses duplicate keys (even escaped aliases), losing at least one such
// member. Compare counts without implementing a second string/key decoder.
export function parseUnambiguousJson(text: string): unknown {
  const number = /[0-9eE+.-]+/y;
  let members = 0;
  let quoted = false;
  let depth = 0;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (ch === '"') quoted = !quoted;
    else if (quoted) {
      if (ch === "\\") i++;
    } else if (ch === ":") members++;
    else if (ch === "{" || ch === "[") {
      if (++depth > 128) throw new Error("Record nested too deeply");
    } else if (ch === "}" || ch === "]") depth--;
    else if (ch === "-" || (ch && ch >= "0" && ch <= "9")) {
      // Inspect the original token before JSON.parse can round a cursor
      // to an integer or underflow a nonzero value to zero. JSON.parse
      // remains responsible for syntax, including malformed exponents.
      number.lastIndex = i;
      const token = number.exec(text)?.[0];
      if (!token) throw new Error("Invalid number");
      i = number.lastIndex - 1;
      const value = Number(token);
      const serialized = String(value);
      if (
        !Number.isFinite(value) ||
        (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
        (token !== serialized && decimalKey(token) !== decimalKey(serialized))
      )
        throw new AmbiguousRecordError("Number outside supported JSON range");
    }
  }
  const parsed: unknown = JSON.parse(text, (_, value: unknown) => {
    if (value && typeof value === "object" && !Array.isArray(value))
      members -= Object.keys(value).length;
    return value;
  });
  if (members !== 0) throw new AmbiguousRecordError("Duplicate JSON member");
  return parsed;
}
