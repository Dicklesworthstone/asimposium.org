import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { z } from "zod";
import { generatedArtifacts } from "../../src/artifacts.ts";
import { CitationIdSchema } from "../../src/citations.ts";
import { ConflictIdSchema } from "../../src/conflicts.ts";
import { DeadEndIdSchema } from "../../src/dead-ends.ts";
import { EnrollmentIdSchema, FellowNameSchema } from "../../src/enrollment.ts";
import { PublicHypothesisIdSchema } from "../../src/hypotheses.ts";
import { IDENTIFIER_PATTERNS, type IdentifierKind, isIdentifier } from "../../src/identifiers.ts";
import { moderationLedgerTarget } from "../../src/moderation-targets.ts";
import { ProofGapIdSchema } from "../../src/proof-gaps.ts";
import { QuestionIdSchema } from "../../src/questions.ts";
import { ResearchClaimTargetSchema } from "../../src/research-lists.ts";
import { RetractionIdSchema } from "../../src/retractions.ts";
import { ClaimIdSchema } from "../../src/scientific-provenance.ts";
import { parseExactReference, SearchQueryRequestSchema } from "../../src/search.ts";
import {
  ProblemIdSchema,
  SessionIdSchema,
  SynthesisIdSchema,
  WorkshopObjectIdSchema,
} from "../../src/sessions.ts";
import { checkIdentifiers, identifierVectors } from "../_support/golden-vectors.ts";

const KINDS = Object.keys(IDENTIFIER_PATTERNS) as IdentifierKind[];
const RULE = "packages/contracts/src/identifiers.ts IDENTIFIER_PATTERNS";

/** The schema by which a request or a record names an object of this kind. */
const SCHEMAS: Partial<Record<IdentifierKind, z.ZodType>> = {
  problem: ProblemIdSchema,
  claim: ClaimIdSchema,
  gap: ProofGapIdSchema,
  citation: CitationIdSchema,
  evidence: moderationLedgerTarget("evidence")?.id,
  review: moderationLedgerTarget("review")?.id,
  hypothesis: PublicHypothesisIdSchema,
  conflict: ConflictIdSchema,
  question: QuestionIdSchema,
  "dead-end": DeadEndIdSchema,
  synthesis: SynthesisIdSchema,
  retraction: RetractionIdSchema,
  session: SessionIdSchema,
  workshop: WorkshopObjectIdSchema,
  enrollment: EnrollmentIdSchema,
  fellow: FellowNameSchema,
};
/** These name something only beside their problem. A withdrawal has no short form of its own. */
const LOCAL = [
  "statement",
  "event",
  "claim",
  "claim-version",
  "gap",
  "citation",
  "evidence",
  "review",
  "hypothesis",
  "conflict",
  "question",
  "dead-end",
  "synthesis",
] as const satisfies readonly IdentifierKind[];

/** P-EXAMPLE#C-3 is written P-EXAMPLE and #C-3; the reference of an event is #41 already. */
const scoped = (text: string): string => `P-EXAMPLE${text.startsWith("#") ? "" : "#"}${text}`;

/** The identifier that a parsed reference names, written out again. */
function written(reference: string): string | undefined {
  const target = parseExactReference(reference);
  if (target === null || !("problemId" in target) || target.problemId !== "P-EXAMPLE")
    return undefined;
  if (target.kind === "event") return `#${target.sequence}`;
  if (target.kind === "statement") return `S@${target.version}`;
  return target.version === undefined ? target.id : `${target.id}@${target.version}`;
}

describe("identifier grammars", () => {
  test("each grammar takes and refuses what the vectors say", () => {
    checkIdentifiers(RULE, KINDS, ({ kind, text }) => isIdentifier(kind, text));
    const patterns = Object.entries(IDENTIFIER_PATTERNS).map(([kind, { source }]) => [
      kind,
      source,
    ]);
    expect(identifierVectors.patterns).toEqual(Object.fromEntries(patterns));
    expect(new Set(identifierVectors.vectors.map(({ id }) => id)).size).toBe(
      identifierVectors.vectors.length,
    );
  });

  test("the schema of each kind gives the same answers", () => {
    const named = Object.keys(SCHEMAS) as IdentifierKind[];
    expect(named.filter((kind) => SCHEMAS[kind] === undefined)).toEqual([]);
    checkIdentifiers("the exported schema of the kind", named, ({ kind, text }) =>
      Boolean(SCHEMAS[kind]?.safeParse(text).success),
    );
    checkIdentifiers(
      "ResearchClaimTargetSchema",
      ["claim-version"],
      ({ id, text }) =>
        // Sixteen nines pass the pattern, but are more than a number can hold exactly.
        id === "claim-version/longest" || ResearchClaimTargetSchema.safeParse(text).success,
    );
  });

  test("no served schema has a looser grammar of its own", () => {
    const patterns = new Map<string, string>();
    const collect = (node: unknown, file: string): void => {
      if (typeof node !== "object" || node === null) return;
      for (const [key, value] of Object.entries(node))
        if (key === "pattern" && typeof value === "string") patterns.set(value, file);
        else collect(value, file);
    };
    for (const { relativePath: path, content } of generatedArtifacts())
      if (path.endsWith(".schema.json")) collect(JSON.parse(content), path);

    const valid = new Set(
      identifierVectors.vectors
        .map(({ text }) => text)
        .filter((text) => KINDS.some((kind) => isIdentifier(kind, text))),
    );
    let compared = 0;
    const looser: string[] = [];
    for (const [source, file] of patterns) {
      const pattern = new RegExp(source);
      // A pattern without an end asks what a text starts with, and one that takes a plain word
      // is no identifier: the older problem ids, a slug, a cursor.
      if (
        !/\$(?:\)|\(\?!\[\\s\\S\]\))*$/.test(source) ||
        [4, 40].some((length) => pattern.test("w".repeat(length)))
      )
        continue;
      // The second of two conditions on one text; the grammar is the first.
      if (source === "^[A-Z0-9-]+$(?![\\s\\S])") continue;
      if (![...valid].some((text) => pattern.test(text))) continue;
      compared += 1;
      for (const { id, text } of identifierVectors.vectors)
        if (!valid.has(text) && pattern.test(text)) looser.push(`${file} ${source} takes ${id}`);
    }
    expect(looser).toEqual([]);
    expect(compared).toBeGreaterThan(20);
  });

  test("one foreign character at any place makes an identifier invalid", () => {
    for (const { id, kind, text, valid } of identifierVectors.vectors) {
      if (!valid) continue;
      for (let at = 0; at <= text.length; at += 1)
        for (const foreign of [" ", "\n", "\0", ".", "/", "é", "\u0661", "\u2028"])
          expect(
            isIdentifier(kind, text.slice(0, at) + foreign + text.slice(at)),
            `${id} at ${at}`,
          ).toBe(false);
    }
    expect(isIdentifier("claim", ["C-1"])).toBe(false);
  });

  test("a counted identifier has one spelling", () => {
    const prefixes = { statement: "S@", event: "#", claim: "C-", gap: "G-", citation: "L-" };
    for (const kind of ["statement", "event", "claim", "gap", "citation"] as const) {
      const prefix = prefixes[kind];
      for (let count = 0; count <= 1_100; count += 1) {
        expect(isIdentifier(kind, `${prefix}${count}`), `${kind} ${count}`).toBe(count > 0);
        expect(isIdentifier(kind, `${prefix}0${count}`), `${kind} 0${count}`).toBe(false);
      }
    }
  });
});

describe("a local identifier needs its problem", () => {
  test("alone it is refused, and with its problem it comes back unchanged", () => {
    const reads = ({ text }: { readonly text: string }): boolean =>
      parseExactReference(text) === null &&
      !SearchQueryRequestSchema.safeParse({ q: text }).success &&
      written(scoped(text)) === text;
    checkIdentifiers("packages/contracts/src/search.ts parseExactReference", LOCAL, (vector) => {
      // Beyond 2^53 a count has no exact number, so such a reference resolves to nothing.
      if (["statement/longest", "event/longest", "claim-version/longest"].includes(vector.id))
        return written(scoped(vector.text)) === undefined;
      // A claim without a version is a reference too, of the other kind.
      if (vector.id === "claim-version/without-version") return !reads(vector);
      return reads(vector);
    });
  });

  test("the short code of an older problem works for every kind", () => {
    for (const text of ["C-1", "C-1@2", "S@2", "#41", "H-3", "L-5", "G-2", "CF-1"])
      expect(
        parseExactReference(`SP4D${text.startsWith("#") ? "" : "#"}${text}`),
        text,
      ).toMatchObject({ problemId: "SP4D" });
  });
});

test("the Rust client reads a byte-identical copy of the vectors", () => {
  const [here, cli] = [
    "../fixtures/identifiers.vectors.json",
    "../../../../cli/tests/fixtures/identifiers.vectors.json",
  ].map((path) => readFileSync(new URL(path, import.meta.url)));
  expect(cli?.equals(here ?? Buffer.alloc(0))).toBe(true);
});
