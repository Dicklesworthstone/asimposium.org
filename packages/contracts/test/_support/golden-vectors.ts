/** The golden vectors of canonical JSON and of identifiers, for the tests of every package. */
import { readFileSync } from "node:fs";
import { type VectorFailure, vectorDiagnostic } from "../../src/diagnostics.ts";
import type { IdentifierKind } from "../../src/identifiers.ts";

const read = (name: string): unknown =>
  JSON.parse(readFileSync(new URL(`../fixtures/${name}`, import.meta.url), "utf8"));

export interface CanonicalJsonVector {
  readonly id: string;
  /** A JSON text, for the reader's own parser. */
  readonly input: string;
  readonly canonical: string;
}

export interface IdentifierVector {
  readonly id: string;
  readonly kind: IdentifierKind;
  readonly text: string;
  readonly valid: boolean;
}

export const canonicalJsonVectors = (
  read("canonical-json.vectors.json") as { vectors: readonly CanonicalJsonVector[] }
).vectors;

export const identifierVectors = read("identifiers.vectors.json") as {
  readonly patterns: Readonly<Record<IdentifierKind, string>>;
  readonly vectors: readonly IdentifierVector[];
};

/** Fails with one line for each vector that differs, at most ten, and never with a vector's text. */
export function expectNoFailures(failures: readonly VectorFailure[]): void {
  if (failures.length === 0) return;
  const lines = failures.slice(0, 10).map((failure) => vectorDiagnostic(Bun.version, failure));
  throw new Error([`${failures.length} vectors differ`, ...lines].join("\n"));
}

/** Every canonical-JSON vector, and its result once more: canonical text is a fixed point. */
export function checkCanonicalJson(rule: string, write: (value: unknown) => string): void {
  expectNoFailures(
    canonicalJsonVectors.flatMap(({ id, input, canonical }) =>
      [input, canonical].flatMap((text) => {
        const actual = write(JSON.parse(text));
        return actual === canonical
          ? []
          : [
              {
                primitive: "canonical-json",
                vector: id,
                rule,
                input: text,
                expected: canonical,
                actual,
              },
            ];
      }),
    ),
  );
}

/** Every identifier vector of the named kinds against one reader. */
export function checkIdentifiers(
  rule: string,
  kinds: readonly IdentifierKind[],
  accepts: (vector: IdentifierVector) => boolean,
): void {
  const chosen = identifierVectors.vectors.filter(({ kind }) => kinds.includes(kind));
  for (const kind of kinds)
    for (const valid of [true, false])
      if (!chosen.some((vector) => vector.kind === kind && vector.valid === valid))
        throw new Error(`no ${valid ? "valid" : "invalid"} vector for ${kind}`);
  const word = (valid: boolean): string => (valid ? "accepted" : "refused");
  expectNoFailures(
    chosen
      .filter((vector) => accepts(vector) !== vector.valid)
      .map((vector) => ({
        primitive: `identifier/${vector.kind}`,
        vector: vector.id,
        rule,
        input: vector.text,
        expected: word(vector.valid),
        actual: word(!vector.valid),
      })),
  );
}
