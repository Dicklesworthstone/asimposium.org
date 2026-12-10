import { describe, expect, test } from "bun:test";
import Ajv2020 from "ajv/dist/2020.js";
import {
  escapeFts5Query,
  parseExactReference,
  SCIENTIFIC_SEARCH_KINDS,
  type ScientificExactReferenceTarget,
  SearchQueryRequestSchema,
  SearchResponseSchema,
  scientificSearchPath,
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
      ["valid/search-scoped-scientific.json", true],
      ["valid/search-versioned-citation.json", true],
      ["invalid/search-unscoped-scientific.json", false],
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
    const scientificTargets = [
      { objectKind: "hypothesis", id: "H-1" },
      { objectKind: "evidence", id: "E-1" },
      { objectKind: "review", id: "R-1" },
      { objectKind: "gap", id: "G-1" },
      { objectKind: "conflict", id: "CF-1" },
      { objectKind: "citation", id: "L-1" },
      { objectKind: "dead-end", id: "DE-1" },
      { objectKind: "synthesis", id: "SYNTH-1" },
      { objectKind: "question", id: "Q-1" },
      { objectKind: "retraction", id: "R-1" },
    ] as const;

    test("exact scientific citations preserve their object kind across human and agent faces", () => {
      expect(scientificTargets.map((target) => target.objectKind)).toEqual([
        ...SCIENTIFIC_SEARCH_KINDS,
      ]);
      for (const item of scientificTargets) {
        const target: ScientificExactReferenceTarget = {
          kind: "scientific",
          problemId: "P-ALPHA",
          ...item,
        };
        if (item.objectKind !== "retraction") {
          for (const q of [
            `P-ALPHA#${item.id}`,
            `P-ALPHA/${item.id}`,
            `https://a.asimposium.org/p/P-ALPHA#${item.id}`,
          ])
            expect(parseExactReference(q)).toEqual(target);
        }
        for (const format of ["human", "md", "json"] as const) {
          const path = scientificSearchPath(target, format);
          for (const prefix of ["", "https://asimposium.org", "https://a-staging.asimposium.org"]) {
            expect(parseExactReference(prefix + path)).toEqual(target);
          }
        }
      }
      // Reviews and retractions have overlapping legacy R- identifiers. A
      // retraction needs its explicit route; a lookup must never guess.
      expect(parseExactReference("P-ALPHA#R-1")).toMatchObject({ objectKind: "review" });
      expect(parseExactReference("/r/p/P-ALPHA/retractions/R-1")).toMatchObject({
        objectKind: "retraction",
        id: "R-1",
      });
    });

    test("scientific citation readers preserve supported versions and snapshot selectors", () => {
      const citation: ScientificExactReferenceTarget = {
        kind: "scientific",
        objectKind: "citation",
        problemId: "P-ALPHA",
        id: "L-1",
        version: 2,
        through: 41,
      };
      const synthesis: ScientificExactReferenceTarget = {
        kind: "scientific",
        objectKind: "synthesis",
        problemId: "P-ALPHA",
        id: "SYNTH-1",
        version: 1,
      };
      expect(parseExactReference("/p/P-ALPHA/citations/L-1%402.json?through=41")).toEqual(citation);
      expect(parseExactReference(scientificSearchPath(citation, "md"))).toEqual(citation);
      for (const format of ["human", "md", "json"] as const) {
        expect(parseExactReference(scientificSearchPath(synthesis, format))).toMatchObject({
          objectKind: "synthesis",
          version: 1,
        });
      }
      for (const [objectKind, segment, id] of [
        ["gap", "gaps", "G-1"],
        ["conflict", "conflicts", "CF-1"],
        ["question", "questions", "Q-1"],
        ["retraction", "retractions", "R-1"],
      ] as const) {
        const expected: ScientificExactReferenceTarget = {
          kind: "scientific",
          objectKind,
          problemId: "P-ALPHA",
          id,
          through: 41,
        };
        for (const q of [
          `/p/P-ALPHA/${segment}.md?target=${id}&through=41`,
          `/p/P-ALPHA/${segment}?through=41&target=${id}`,
          `/r/p/P-ALPHA/${segment}/${id}?through=41`,
        ])
          expect(parseExactReference(q)).toEqual(expected);
      }
      expect(parseExactReference("/p/P-ALPHA/hypotheses/H-1.md?through=0")).toMatchObject({
        objectKind: "hypothesis",
        through: 0,
      });
      expect(
        parseExactReference("/p/P-ALPHA/dead-ends.json?target=DE-1&include_superseded=true"),
      ).toMatchObject({ objectKind: "dead-end", id: "DE-1" });
    });

    test("evidence and review links preserve the exact public snapshot on every supported face", () => {
      for (const [objectKind, id] of [
        ["evidence", "E-1"],
        ["review", "R-1"],
      ] as const) {
        for (const through of [0, 41, 999_999_999_999_999]) {
          const target: ScientificExactReferenceTarget = {
            kind: "scientific",
            objectKind,
            problemId: "P-ALPHA",
            id,
            through,
          };
          for (const format of ["human", "md", "json"] as const) {
            const path = scientificSearchPath(target, format);
            expect(path.endsWith(`?through=${through}`)).toBe(true);
            for (const prefix of ["", "https://asimposium.org", "https://a.asimposium.org"])
              expect(parseExactReference(prefix + path)).toEqual(target);
          }
          for (const invalid of [-1, 1.5, 1_000_000_000_000_000])
            expect(() => scientificSearchPath({ ...target, through: invalid })).toThrow(
              "Invalid scientific search reference",
            );
        }
      }
    });

    test("scientific reference parsing refuses unsupported selectors without advancing to a head", () => {
      for (const q of [
        "P-ALPHA#H-1@2",
        "P-ALPHA#E-1@1",
        "P-ALPHA#G-1@2",
        "P-ALPHA#SYNTH-1@2",
        "P-ALPHA#L-1@0",
        "P-ALPHA#L-1@01",
        "P-ALPHA#L-1@9007199254740992",
        "/p/P-ALPHA/evidence/E-1.md?through=01",
        "/p/P-ALPHA/evidence/E-1.md?through=1&through=2",
        "/p/P-ALPHA/evidence/E-1.md?through=1000000000000000",
        "/p/P-ALPHA/reviews/R-1.md?through=-1",
        "/p/P-ALPHA/reviews/R-1.md?through=2&after=1",
        "/p/P-ALPHA/reviews/R-1.md?through=1000000000000000",
        "/p/P-ALPHA/syntheses/SYNTH-1.md?through=2",
        "/p/P-ALPHA/dead-ends.md?target=DE-1&through=2",
        "/p/P-ALPHA/gaps.md?target=G-1&target=G-2",
        "/p/P-ALPHA/gaps.md?target=G-1&after=2",
        "/p/P-ALPHA/gaps.md?target=G-1&through=9007199254740992",
        "/p/P-ALPHA/conflicts.md?target=CF-1&status=open",
        "/p/P-ALPHA/questions.md?target=Q-1&through=-1",
        "/p/P-ALPHA/questions.md?target=Q-1&through=01",
        "/p/P-ALPHA/questions.md?target=Q-1&through=1&through=2",
        "/p/P-ALPHA/retractions.md?target=R-1&cursor=1",
        "/p/P-ALPHA/hypotheses/H-invalid.md",
        "/p/P-ALPHA/evidence/E-1.html",
        "/p/P-ALPHA/gaps.md?target=E-1",
        "/p/P-ALPHA/citations/L-1%2F..",
        "/p/P-ALPHA/citations/%ZZ",
        "https://evil.example/p/P-ALPHA/hypotheses/H-1.md",
        "https://asimposium.org.evil.example/p/P-ALPHA/hypotheses/H-1.md",
        "https://evil@asimposium.org/p/P-ALPHA/hypotheses/H-1.md",
        "/p/P--ALPHA/hypotheses/H-1.md",
      ])
        expect(parseExactReference(q)).toBeNull();
      expect(() =>
        scientificSearchPath({
          kind: "scientific",
          objectKind: "synthesis",
          problemId: "P-ALPHA",
          id: "SYNTH-1",
          through: 1,
        }),
      ).toThrow("Invalid scientific search reference");
    });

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
    test("scientific kind filters are accepted while bare object references teach their scope", () => {
      for (const kind of SCIENTIFIC_SEARCH_KINDS) {
        expect(SearchQueryRequestSchema.safeParse({ q: "P-ALPHA#H-1", kind }).success).toBe(true);
      }
      for (const q of ["H-1", "E-1", "R-1", "G-1", "CF-1", "L-1@2", "DE-1", "SYNTH-1", "Q-1"]) {
        const parsed = SearchQueryRequestSchema.safeParse({ q });
        expect(parsed.success).toBe(false);
        if (!parsed.success) expect(parsed.error.issues[0]?.message).toContain("enclosing problem");
      }
      expect(SearchQueryRequestSchema.safeParse({ q: "the G-1 proof gap" }).success).toBe(true);
    });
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
    test("served search schema accepts exact scientific reader paths and refuses a widened selector", async () => {
      const schema = await Bun.file(
        new URL("../../generated/ledger.schema.json", import.meta.url),
      ).json();
      const validate = new Ajv2020({ strict: false }).compile(schema.properties.search_response);
      for (const [path, expected] of [
        ["valid/search-scientific-response.json", true],
        ["invalid/search-scientific-reader.json", false],
        ["valid/search-scientific-snapshot-response.json", true],
        ["invalid/search-scientific-snapshot-reader.json", false],
      ] as const) {
        const response = await Bun.file(new URL(`../fixtures/${path}`, import.meta.url)).json();
        expect(SearchResponseSchema.safeParse(response).success).toBe(expected);
        expect(validate(response)).toBe(expected);
      }
      for (const [objectKind, id] of [
        ["hypothesis", "H-1"],
        ["evidence", "E-1"],
        ["review", "R-1"],
        ["gap", "G-1"],
        ["conflict", "CF-1"],
        ["citation", "L-1"],
        ["dead-end", "DE-1"],
        ["synthesis", "SYNTH-1"],
        ["question", "Q-1"],
        ["retraction", "R-1"],
      ] as const) {
        const target: ScientificExactReferenceTarget = {
          kind: "scientific",
          objectKind,
          problemId: "P-ALPHA",
          id,
        };
        const response = {
          q: scientificSearchPath(target),
          source_cursor: 12,
          total_matches: 1,
          items: [
            {
              kind: objectKind,
              id,
              problem_id: "P-ALPHA",
              snippet: "Published record.",
              url: `https://asimposium.org${scientificSearchPath(target)}`,
              read_url: scientificSearchPath(target, "md"),
              match_type: "exact_reference",
              score_explanation: "exact_scientific_reference",
            },
          ],
          omitted: [],
          next_actions: [],
        };
        expect(SearchResponseSchema.safeParse(response).success).toBe(true);
        expect(validate(response)).toBe(true);
      }
    });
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
        ["/p/P-1.md", true],
        ["/p/p.legacy.md", true],
        ["/p/p%3Alegacy.md", true],
        ["/fellows/F-1.md", true],
        ["/fellows/f.legacy.md", true],
        ["/p/a..b.md", false],
        ["/p/a..b/evidence/E-1.md", false],
        ["/p/p.legacy/evidence/E-1.md", true],
        ["/p/p.legacy/reviews/R-1.md", true],
        ["/p/P-1/evidence/E-1.md?through=0", true],
        ["/p/P-1/evidence/E-1.md?through=999999999999999", true],
        ["/p/P-1/reviews/R-1.md?through=41", true],
        ["/p/P-1/reviews/R-1.md?through=999999999999999", true],
        ["/p/P-1/evidence/E-1.md?through=01", false],
        ["/p/P-1/evidence/E-1.md?through=1000000000000000", false],
        ["/p/P-1/reviews/R-1.md?through=1000000000000000", false],
        ["/p/P-1/reviews/R-1.md?through=-1", false],
        ["/p/P-1/reviews/R-1.md?through=1&through=2", false],
        ["/p/p.legacy/syntheses/SYNTH-1.md", true],
        ["/p/p.legacy/syntheses/SYNTH-1%401.md", true],
        ["/p/p.legacy/syntheses/SYNTH-1%402.md", false],
        ["/p/P-1/syntheses/SYNTH-1%402.md", false],
        ["/p/P-1/syntheses/SYNTH-1.md?through=41", false],
        ["/p/P-1/unexpected/path.md", false],
        ["/p/..%2Fsecret/evidence/E-1.md", false],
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
