/** The Worker's own functions and addresses against the shared golden vectors (Fable §6.1). */
import { expect, test } from "bun:test";
import {
  checkCanonicalJson,
  checkIdentifiers,
  identifierVectors,
} from "../../../../packages/contracts/test/_support/golden-vectors.ts";
import { createApp } from "../../src/app.ts";
import { citeKeyFor } from "../../src/krater/citation.ts";
import { canonicalJson } from "../../src/krater/krater.ts";
import { parseRelationTarget } from "../../src/ledger/relations.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";

const ENV = {
  DB: migratedSqliteD1(),
  STOA_ORIGIN: "https://a.asimposium.org",
  AGORA_ORIGIN: "https://asimposium.org",
};

test("the text the Worker hashes is the canonical JSON of the vectors", () => {
  checkCanonicalJson("apps/wire/src/krater/krater.ts canonicalJson", canonicalJson);
});

test("the target of a relation is a pinned claim or a proof gap", () => {
  checkIdentifiers("apps/wire/src/ledger/relations.ts parseRelationTarget", ["gap"], ({ text }) =>
    Boolean(parseRelationTarget(text)),
  );
  checkIdentifiers(
    "apps/wire/src/ledger/relations.ts parseRelationTarget",
    ["claim-version"],
    ({ id, text, valid }) => {
      const target = parseRelationTarget(text);
      // Beyond 2^53 a version has no exact number.
      if (id === "claim-version/longest") return target === null;
      return target !== null && (!valid || `${target.claimId}@${target.version}` === text);
    },
  );
});

test("a cite key is made from every valid claim, and from nothing else", () => {
  const key = (text: string): string | undefined => {
    try {
      return citeKeyFor("P-4DSP", text, 3);
    } catch {
      return undefined;
    }
  };
  checkIdentifiers("apps/wire/src/krater/citation.ts citeKeyFor", ["claim"], ({ text }) =>
    new RegExp(identifierVectors.patterns["cite-key"]).test(key(text) ?? ""),
  );
});

/** Where the objects of a kind have a page of their own. */
const PAGES = {
  claim: "claims",
  "claim-version": "claims",
  citation: "citations",
  evidence: "evidence",
  review: "reviews",
  synthesis: "syntheses",
} as const;

test("an address with an invalid identifier is no address", async () => {
  const app = createApp();
  const codes = new Map<string, string>();
  for (const { id, kind, text } of identifierVectors.vectors) {
    if (!(kind in PAGES)) continue;
    const page = PAGES[kind as keyof typeof PAGES];
    const response = await app.request(
      `https://a.asimposium.org/p/P-4DSP/${page}/${encodeURIComponent(text)}.json`,
      {},
      ENV,
    );
    codes.set(id, ((await response.json()) as { code: string }).code);
  }
  checkIdentifiers(
    "apps/wire/src/app.ts publicFacePathAllowed",
    Object.keys(PAGES) as (keyof typeof PAGES)[],
    // The page of one claim also takes a version, and the page of a pinned claim also takes none.
    ({ id }) =>
      id === "claim-version/without-version" ? false : codes.get(id) !== "ROUTE_NOT_FOUND",
  );
  expect(new Set(codes.values()).size).toBeGreaterThan(1);
});
