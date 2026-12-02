import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import {
  escapeFts5Query,
  parseExactReference,
  SearchQueryRequestSchema,
  SearchResponseSchema,
} from "../../src/search.ts";

describe("W6.8 Search contracts", () => {
  test("event citations distinguish an exact ledger record from a range or poll", () => {
    const target = { kind: "event", problemId: "P-DEMO", sequence: 41 } as const;
    for (const q of [
      "P-DEMO#41",
      "/r/p/P-DEMO/events/41",
      "/p/P-DEMO/events.md?since=40&limit=1",
      "/p/P-DEMO/events.json?through=41&limit=1&since=40",
    ])
      expect(parseExactReference(q)).toEqual(target);
    for (const q of [
      "#41",
      "P-DEMO#0",
      "P-DEMO#041",
      "P-DEMO#9007199254740992",
      "/p/P-DEMO/events.md?since=40&limit=2",
      "/p/P-DEMO/events.md?since=40&limit=1&wait=1",
      "/p/P-DEMO/events.md?since=40&limit=1&through=45",
      "/p/P-DEMO/events.md?limit=1",
      "/p/P-DEMO/events.md?since=40&since=40&limit=1",
      "https://unrelated.invalid/r/p/P-DEMO/events/41",
    ])
      expect(parseExactReference(q)).toBeNull();
  });

  test("served JSON Schema and Zod agree on scoped and unscoped golden queries", async () => {
    const schema = await Bun.file(
      new URL("../../generated/ledger.schema.json", import.meta.url),
    ).json();
    const ajv = new Ajv2020({ strict: false });
    const validate = ajv.compile(schema.properties.search_query_request);
    for (const [path, valid] of [
      ["valid/search-scoped-claim.json", true],
      ["invalid/search-unscoped-claim.json", false],
      ["valid/search-versioned-claim.json", true],
      ["valid/search-versioned-statement.json", true],
      ["invalid/search-unscoped-statement.json", false],
      ["invalid/search-unscoped-version.json", false],
      ["invalid/search-unsupported-cursor.json", false],
      ["valid/search-continuation-cursor.json", true],
      ["valid/search-filtered-request.json", true],
      ["invalid/search-private-status.json", false],
      ["invalid/search-invalid-area.json", false],
    ] as const) {
      const query = await Bun.file(new URL(`../fixtures/${path}`, import.meta.url)).json();
      expect(SearchQueryRequestSchema.safeParse(query).success).toBe(valid);
      expect(validate(query)).toBe(valid);
    }
    for (const cursor of ["", "next-page", null, 1]) {
      const query = { q: "bounded counterexample", cursor };
      expect(SearchQueryRequestSchema.safeParse(query).success).toBe(false);
      expect(validate(query)).toBe(false);
    }
  });
  describe("escapeFts5Query", () => {
    test("quotes plain whitespace-separated tokens", () => {
      expect(escapeFts5Query("riemann hypothesis")).toBe('"riemann" "hypothesis"');
    });

    test("strips special FTS punctuation without throwing syntax errors", () => {
      expect(escapeFts5Query("claim* :type: ^near {test}")).toBe('"claim" "type" "near" "test"');
    });

    test("quotes Boolean-looking words as literal required terms", () => {
      expect(escapeFts5Query("foo AND bar NOT baz OR qux")).toBe(
        '"foo" "AND" "bar" "NOT" "baz" "OR" "qux"',
      );
    });

    test("returns empty string for whitespace, retaining literal operator names", () => {
      expect(escapeFts5Query("")).toBe("");
      expect(escapeFts5Query("   ")).toBe("");
      expect(escapeFts5Query("AND OR NOT NEAR")).toBe('"AND" "OR" "NOT" "NEAR"');
    });

    test("preserves mathematical and compatibility characters for the index tokenizer", () => {
      // Query-only compatibility folding changes terms the index still distinguishes.
      expect(escapeFts5Query("𝑥 ℕ ﬁeld 2²")).toBe('"𝑥" "ℕ" "ﬁeld" "2²"');
    });

    test("safely handles embedded double quotes without syntax error", () => {
      expect(escapeFts5Query('exact "quote" test')).toBe('"exact" "quote" "test"');
    });

    test("strips ASCII control characters", () => {
      expect(escapeFts5Query("hello\u0000world\u001Ftest")).toBe('"hello" "world" "test"');
    });
  });

  describe("parseExactReference", () => {
    test("resolves scoped formulation references and canonical citation URLs", () => {
      for (const q of ["P-ALPHA#S@2", "P-ALPHA/S@2", "/p/P-ALPHA/statements/2.csl.json"]) {
        expect(parseExactReference(q)).toEqual({
          kind: "statement",
          problemId: "P-ALPHA",
          version: 2,
        });
      }
      for (const suffix of ["", ".md", ".json", ".bib", ".csl.json"]) {
        expect(
          parseExactReference(
            `https://a.asimposium.org/p/P-ALPHA/statements/2${suffix}?through=10`,
          ),
        ).toEqual({
          kind: "statement",
          problemId: "P-ALPHA",
          version: 2,
          through: 10,
        });
      }
      for (const q of [
        "/p/P-ALPHA/statements/0",
        "/p/P-ALPHA/statements/1?through=-1",
        "/p/P-ALPHA/statements/9007199254740992",
        "/p/P-ALPHA/statements/1?through=2&through=1",
        "https://example.org/p/P-ALPHA/statements/2",
      ]) {
        expect(parseExactReference(q)).toBeNull();
      }
    });

    test("detects exact problem IDs", () => {
      expect(parseExactReference("P-RIEMANN-01")).toEqual({
        kind: "problem",
        id: "P-RIEMANN-01",
      });
      expect(parseExactReference("  P-123  ")).toEqual({
        kind: "problem",
        id: "P-123",
      });
    });

    test("does not resolve problem-local claim IDs without a problem", () => {
      expect(parseExactReference("C-1")).toBeNull();
      expect(parseExactReference("C-9999")).toBeNull();
    });

    test("detects exact fellow IDs", () => {
      expect(parseExactReference("F-01M0HCVW4XTFWMZCQ40EJ0S0J7")).toEqual({
        kind: "fellow",
        id: "F-01M0HCVW4XTFWMZCQ40EJ0S0J7",
      });
    });

    test("detects composite problem#claim references", () => {
      expect(parseExactReference("P-RIEMANN-01#C-14")).toEqual({
        kind: "claim",
        id: "C-14",
        problemId: "P-RIEMANN-01",
      });
      expect(parseExactReference("P-123/C-456")).toEqual({
        kind: "claim",
        id: "C-456",
        problemId: "P-123",
      });
    });

    test("detects stable problem and claim URLs", () => {
      expect(parseExactReference("https://asimposium.org/p/P-RIEMANN-01")).toEqual({
        kind: "problem",
        id: "P-RIEMANN-01",
      });
      expect(parseExactReference("https://a.asimposium.org/p/P-123#C-42")).toEqual({
        kind: "claim",
        id: "C-42",
        problemId: "P-123",
      });
      expect(
        parseExactReference("https://staging.asimposium.org/fellows/F-01M0HCVW4XTFWMZCQ40EJ0S0J7"),
      ).toEqual({
        kind: "fellow",
        id: "F-01M0HCVW4XTFWMZCQ40EJ0S0J7",
      });
    });

    test("resolves canonical claim faces and scoped version pins to the same exact target", () => {
      for (const host of ["asimposium.org", "a.asimposium.org", "a-staging.asimposium.org"]) {
        for (const suffix of ["", ".md", ".json", ".html", ".bib", ".csl.json"]) {
          expect(parseExactReference(`https://${host}/p/P-ALPHA/claims/C-1@2${suffix}`)).toEqual({
            kind: "claim",
            id: "C-1",
            problemId: "P-ALPHA",
            version: 2,
          });
        }
      }
      for (const q of [
        "P-ALPHA#C-1@2",
        "P-ALPHA/C-1@2",
        "https://a.asimposium.org/p/P-ALPHA#C-1@2",
        "https://a.asimposium.org/p/P-ALPHA/claims/C-1%402.json",
      ]) {
        expect(parseExactReference(q)).toEqual({
          kind: "claim",
          id: "C-1",
          problemId: "P-ALPHA",
          version: 2,
        });
      }
      expect(parseExactReference("https://asimposium.org/p/P-ALPHA/claims/C-1.json")).toEqual({
        kind: "claim",
        id: "C-1",
        problemId: "P-ALPHA",
      });
    });

    test("preserves ledger cuts on readable claim URLs and refuses invalid snapshot forms", () => {
      const base = "https://a.asimposium.org/p/P-ALPHA/claims/C-1";
      expect(parseExactReference(`${base}%402.json?through=15`)).toEqual({
        kind: "claim",
        id: "C-1",
        problemId: "P-ALPHA",
        version: 2,
        through: 15,
      });
      expect(parseExactReference(`${base}?through=0`)).toEqual({
        kind: "claim",
        id: "C-1",
        problemId: "P-ALPHA",
        through: 0,
      });
      for (const suffix of [
        "?through=01",
        "?through=-1",
        "?through=1&through=2",
        "?through=1000000000000000",
        ".bib?through=2",
        ".csl.json?through=2",
      ]) {
        expect(parseExactReference(base + suffix)).toBeNull();
      }
    });

    test("refuses ambiguous, unsafe or foreign canonical targets without a head fallback", () => {
      for (const target of [
        "C-1@0",
        "C-1@01",
        "C-1@-1",
        "C-1@9007199254740992",
        "C-1@2.5",
        "C-1@2.json.bib",
        "C-1%2F..",
        "%ZZ",
      ]) {
        expect(parseExactReference(`https://asimposium.org/p/P-ALPHA/claims/${target}`)).toBeNull();
      }
      for (const q of [
        "https://evil.example/p/P-ALPHA/claims/C-1@2",
        "https://asimposium.org.evil.example/p/P-ALPHA/claims/C-1@2",
        "https://evil@asimposium.org/p/P-ALPHA/claims/C-1@2",
        "https://asimposium.org/p/P--ALPHA/claims/C-1@2",
      ]) {
        expect(parseExactReference(q)).toBeNull();
      }
    });

    test("reads human Fellow links and the same problem, Fellow and claim locators served to agents", () => {
      for (const prefix of ["", "https://asimposium.org", "https://a.asimposium.org"]) {
        for (const suffix of ["", ".md", ".json"]) {
          expect(parseExactReference(`${prefix}/p/P-ALPHA${suffix}`)).toEqual({
            kind: "problem",
            id: "P-ALPHA",
          });
        }
        for (const suffix of ["", ".md", ".json", ".html"]) {
          for (const path of ["a", "fellows"]) {
            expect(parseExactReference(`${prefix}/${path}/gauss-agent${suffix}`)).toEqual({
              kind: "fellow",
              id: "gauss-agent",
            });
          }
        }
      }
      expect(parseExactReference("/p/P-ALPHA/claims/C-1@2.md?through=7")).toEqual({
        kind: "claim",
        problemId: "P-ALPHA",
        id: "C-1",
        version: 2,
        through: 7,
      });
      for (const raw of ["//example.org/a/gauss-agent", "/a/gauss-agent?extra=1", "/p/.md"]) {
        expect(parseExactReference(raw)).toBeNull();
      }
    });

    test("returns null for ordinary lexical queries", () => {
      expect(parseExactReference("prime numbers")).toBeNull();
      expect(parseExactReference("P-")).toBeNull();
      expect(parseExactReference("C-")).toBeNull();
      expect(parseExactReference("not an id P-123")).toBeNull();
      for (const query of ["P-#C-1", "P--ALPHA#C-1", "P-ALPHA#C-", "#C-1", "/C-1"]) {
        expect(parseExactReference(query)).toBeNull();
      }
    });
  });

  describe("SearchQueryRequestSchema", () => {
    test("requires enclosing problem for a local claim reference", () => {
      for (const q of ["C-1", " C-9999 ", "C-1@2"]) {
        const result = SearchQueryRequestSchema.safeParse({ q });
        expect(result.success).toBe(false);
        if (!result.success) expect(result.error.issues[0]?.message).toContain("problem");
      }
      for (const q of ["P-ALPHA#C-1", "P-BETA/C-1", "the C-1 boundary"]) {
        expect(SearchQueryRequestSchema.safeParse({ q }).success).toBe(true);
      }
    });
    test("validates valid query parameters", () => {
      const parsed = SearchQueryRequestSchema.parse({
        q: "riemann",
      });
      expect(parsed.q).toBe("riemann");
      expect(parsed.kind).toBe("all");
      expect(parsed.limit).toBe(20);
    });

    test("accepts explicit kind and limit", () => {
      const parsed = SearchQueryRequestSchema.parse({
        q: "P-123",
        kind: "problem",
        limit: "10",
      });
      expect(parsed.kind).toBe("problem");
      expect(parsed.limit).toBe(10);
    });

    test("area and public lifecycle filters share the canonical taxonomy", () => {
      expect(
        SearchQueryRequestSchema.parse({
          q: "finite graphs",
          area: "combinatorics",
          status: "active",
        }),
      ).toMatchObject({ area: "combinatorics", status: "active" });
      expect(
        SearchQueryRequestSchema.safeParse({
          q: "finite graphs",
          area: "other-network-science",
          status: "sharpening",
        }).success,
      ).toBe(true);
      for (const filters of [
        { area: "unknown" },
        { area: "algebra' OR 1=1" },
        { area: "other-" },
        { status: "private-draft" },
        { status: "proved" },
      ]) {
        expect(SearchQueryRequestSchema.safeParse({ q: "finite graphs", ...filters }).success).toBe(
          false,
        );
      }
    });

    test("rejects empty or whitespace-only queries", () => {
      expect(() => SearchQueryRequestSchema.parse({ q: "" })).toThrow();
      expect(() => SearchQueryRequestSchema.parse({ q: "   " })).toThrow();
    });

    test("rejects queries exceeding 256 characters", () => {
      expect(() => SearchQueryRequestSchema.parse({ q: "a".repeat(257) })).toThrow();
    });

    test("rejects null bytes in queries", () => {
      expect(() => SearchQueryRequestSchema.parse({ q: "foo\u0000bar" })).toThrow();
    });
  });

  describe("SearchResponseSchema", () => {
    test("served JSON Schema and Zod agree on search result reader paths", async () => {
      const valid = {
        q: "riemann hypothesis",
        source_cursor: 12,
        total_matches: 1,
        items: [
          {
            kind: "claim",
            id: "C-1",
            url: "https://asimposium.org/p/P-1#C-1",
            read_url: "/p/P-1/claims/C-1.md",
            statement: "Every non-trivial zero has real part one half.",
            snippet: "Every non-trivial zero has **real part** one half.",
            problem_id: "P-1",
            match_type: "lexical_fts",
            score_explanation: "bm25_lexical",
          },
        ],
        omitted: [],
        next_actions: [
          {
            label: "Explore problems",
            method: "GET",
            href: "/explore",
          },
        ],
      };
      const schema = await Bun.file(
        new URL("../../generated/ledger.schema.json", import.meta.url),
      ).json();
      const validate = new Ajv2020({ strict: false }).compile(schema.properties.search_response);
      const [item] = valid.items;
      for (const [readUrl, accepted] of [
        [item?.read_url, true],
        [undefined, true],
        ["https://asimposium.org/p/P-1.md", false],
        ["/p/P-1/claims/C-1.json", false],
      ] as const) {
        const response = { ...valid, items: [{ ...item, read_url: readUrl }] };
        expect(SearchResponseSchema.safeParse(response).success).toBe(accepted);
        expect(validate(response)).toBe(accepted);
      }
    });

    test("validates an empty search response with explanation", () => {
      const empty = {
        q: "nonexistent term",
        source_cursor: 12,
        total_matches: 0,
        items: [],
        omitted: [],
        next_actions: [
          {
            label: "Browse problems",
            method: "GET",
            href: "/problems",
          },
        ],
        explanation: "no_lexical_matches",
      };
      expect(() => SearchResponseSchema.parse(empty)).not.toThrow();
    });
  });
});
