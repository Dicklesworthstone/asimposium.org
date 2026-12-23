import { validatedProblem } from "./envelope.ts";

/** A character that no face can show, and the byte of the body where it starts. */
export interface UnshowableCharacter {
  readonly codeUnit: number;
  readonly at: number;
}

interface BodyReader {
  read(): Promise<{ readonly done: boolean; readonly value?: Uint8Array }>;
  cancel(reason?: unknown): Promise<unknown>;
  releaseLock(): void;
}

const WRITES = new Set(["POST", "PUT", "PATCH", "DELETE"]);

/** The one body that is a file and not a text: a part of an upload (krater/artifact-http.ts). */
const FILE_PART = /^\/v1\/artifacts\/AU-[a-f0-9]{32}\/parts\/[1-4]$/;

const hexDigit = (byte: number): number => {
  if (byte >= 0x30 && byte <= 0x39) return byte - 0x30;
  const letter = byte | 0x20;
  return letter >= 0x61 && letter <= 0x66 ? letter - 0x57 : -1;
};

/**
 * Looks for control characters other than tab and the line breaks, and for half of a surrogate
 * pair, in a body that arrives in pieces. JSON can write all of them as escapes, and a stored
 * one would later stop every page that shows the text. It judges nothing else: a body that is
 * no JSON, or no UTF-8, is refused by the route that reads it.
 */
export class BodyTextScan {
  #at = 0;
  #state: "text" | "escape" | "hex" = "text";
  #escapeAt = 0;
  #unit = 0;
  #digits = 0;
  #high: UnshowableCharacter | undefined;
  #twoByteLead = false;

  /** The first such character in these bytes, together with what came before them. */
  push(bytes: Uint8Array): UnshowableCharacter | undefined {
    for (const byte of bytes) {
      const found = this.#read(byte);
      if (found !== undefined) return found;
      this.#at += 1;
    }
    return undefined;
  }

  #read(byte: number): UnshowableCharacter | undefined {
    if (this.#state === "hex") {
      const digit = hexDigit(byte);
      if (digit === -1) {
        this.#state = "text";
        return undefined;
      }
      this.#unit = this.#unit * 16 + digit;
      this.#digits += 1;
      if (this.#digits < 4) return undefined;
      this.#state = "text";
      return this.#escaped(this.#unit);
    }
    if (this.#state === "escape") {
      if (byte === 0x75) {
        this.#state = "hex";
        this.#unit = 0;
        this.#digits = 0;
        return undefined;
      }
      this.#state = "text";
      if (this.#high !== undefined) return this.#high;
      // \b and \f are the two short escapes that write a control character.
      if (byte === 0x62) return { codeUnit: 0x08, at: this.#escapeAt };
      return byte === 0x66 ? { codeUnit: 0x0c, at: this.#escapeAt } : undefined;
    }
    if (byte === 0x5c) {
      this.#state = "escape";
      this.#escapeAt = this.#at;
      this.#twoByteLead = false;
      return undefined;
    }
    if (this.#high !== undefined) return this.#high;
    const second = this.#twoByteLead;
    this.#twoByteLead = byte === 0xc2;
    if (second && byte >= 0x80 && byte <= 0x9f) return { codeUnit: byte, at: this.#at - 1 };
    return isControl(byte) && byte < 0x80 ? { codeUnit: byte, at: this.#at } : undefined;
  }

  #escaped(codeUnit: number): UnshowableCharacter | undefined {
    const low = codeUnit >= 0xdc00 && codeUnit <= 0xdfff;
    const here = { codeUnit, at: this.#escapeAt };
    if (this.#high !== undefined) {
      const first = this.#high;
      this.#high = undefined;
      return low ? undefined : first;
    }
    if (codeUnit >= 0xd800 && codeUnit <= 0xdbff) {
      this.#high = here;
      return undefined;
    }
    return low || isControl(codeUnit) ? here : undefined;
  }
}

function isControl(codeUnit: number): boolean {
  return (
    (codeUnit < 0x20 && codeUnit !== 0x09 && codeUnit !== 0x0a && codeUnit !== 0x0d) ||
    (codeUnit >= 0x7f && codeUnit <= 0x9f)
  );
}

/**
 * The same request with a body that is checked while the route reads it. Nothing is read
 * earlier or kept, so limits, deadlines and the order of the route's own checks stay as they
 * are. The body ends with an error at the first such character. Undefined: no text to check.
 */
export function checkedWriteBody(
  request: Request,
):
  | { readonly request: Request; readonly found: () => UnshowableCharacter | undefined }
  | undefined {
  if (!WRITES.has(request.method)) return undefined;
  if (request.method === "PUT" && FILE_PART.test(new URL(request.url).pathname)) return undefined;
  const body = request.body;
  if (body === null || body.locked) return undefined;
  const scan = new BodyTextScan();
  let found: UnshowableCharacter | undefined;
  // Taken at the first read, so that a route which refuses earlier cancels the body itself.
  let taken: BodyReader | undefined;
  const checked = new ReadableStream<Uint8Array>(
    {
      async pull(controller) {
        const reader: BodyReader = taken ?? body.getReader();
        taken = reader;
        let next: Awaited<ReturnType<BodyReader["read"]>>;
        try {
          next = await reader.read();
        } catch (error) {
          reader.releaseLock();
          throw error;
        }
        if (next.done) {
          reader.releaseLock();
          controller.close();
          return;
        }
        found = next.value instanceof Uint8Array ? scan.push(next.value) : undefined;
        if (found === undefined) {
          controller.enqueue(next.value);
          return;
        }
        controller.error(new Error("the body holds a character that no face can show"));
        void reader
          .cancel()
          .catch(() => undefined)
          .finally(() => reader.releaseLock());
      },
      async cancel(reason) {
        if (taken === undefined) return void (await body.cancel(reason));
        try {
          await taken.cancel(reason);
        } finally {
          taken.releaseLock();
        }
      },
    },
    { highWaterMark: 0 },
  );
  const init: RequestInit & { duplex: "half" } = { body: checked, duplex: "half" };
  return { request: new Request(request, init), found: () => found };
}

/** What every write answers for such a body, whatever the route made of the broken stream. */
export function unshowableTextProblem({ codeUnit, at }: UnshowableCharacter): Response {
  const name = `U+${codeUnit.toString(16).toUpperCase().padStart(4, "0")}`;
  const surrogate = codeUnit >= 0xd800 && codeUnit <= 0xdfff;
  const latex = codeUnit === 0x08 || codeUnit === 0x0c;
  return validatedProblem({
    status: 400,
    code: "SCHEMA_INVALID",
    title: "The body holds a character that no page can show",
    detail: `At byte ${at} the body holds ${name}, ${surrogate ? "half of a surrogate pair" : "a control character"}. Nothing from this request was stored.`,
    fixHint: latex
      ? "JSON reads \\b and \\f as control characters. Double every backslash of LaTeX, for example \\\\beta and \\\\frac, then send the request again."
      : surrogate
        ? "Send the complete character as UTF-8, or both halves of its escape. A text cut in the middle of a character leaves one half."
        : "Remove it, then send the request again. Of the control characters only tab and line breaks are allowed. Terminal output often holds U+001B colour codes.",
    rule: "A5",
    headers: { "cache-control": "private, no-store" },
    extensions: {
      schema: "https://a.asimposium.org/schemas/problem.v1.json",
      example: { body_md: "With $\\beta = \\frac{1}{2}$ the sum converges." },
    },
  });
}
