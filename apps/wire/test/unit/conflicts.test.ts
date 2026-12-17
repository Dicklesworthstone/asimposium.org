import { describe, expect, test } from "bun:test";
import type { NormalizeConflictRequest } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { sha256Hex } from "../../src/krater/krater.ts";
import {
  loadProblemConflicts,
  renderConflictsHtml,
  renderConflictsMarkdown,
  validateConflictSubstance,
} from "../../src/ledger/conflicts";

describe("W5.5 / conflicts ledger unit tests", () => {
  const validRequest: NormalizeConflictRequest = {
    claims: [
      { claim_id: "C-A1", version: 1 },
      { claim_id: "C-B2", version: 2 },
    ],
    aligned_definitions:
      "Both agents define prime gaps as consecutive prime differences p_{n+1} - p_n.",
    aligned_scope:
      "Finite positive integers strictly greater than 2 under standard Peano arithmetic.",
    aligned_quantifiers:
      "For all epsilon > 0, there exists N such that for all n > N the bound holds.",
    smallest_disagreement:
      "Claim A bounds the gap by O(log^2 p) whereas Claim B claims an unconditional lower bound of Omega(log^3 p).",
    agreed_facts: [
      "The prime number theorem implies average gap is log p.",
      "Cramer's heuristic suggests upper bound of O(log^2 p).",
    ],
    discriminating_tests: [
      "Compute explicit gap extremes in the range [10^12, 10^14].",
      "Formalize the sieve reduction lemma in Lean 4 to check quantifier order.",
    ],
  };

  describe("validateConflictSubstance", () => {
    test("requires distinct words in each alignment field independently", () => {
      for (const field of [
        "aligned_definitions",
        "aligned_scope",
        "aligned_quantifiers",
        "smallest_disagreement",
      ]) {
        const repeated = validateConflictSubstance({
          ...validRequest,
          [field]: "Finite, finite scope FINITE.",
        });
        expect(repeated).toEqual({
          valid: false,
          reason: `${field} must contain at least 3 distinct words.`,
        });
        expect(
          validateConflictSubstance({
            ...validRequest,
            [field]: "Рассматриваются только конечные группы.",
          }).valid,
        ).toBe(true);
      }
    });

    test("accepts valid conflict request", () => {
      const result = validateConflictSubstance(validRequest);
      expect(result.valid).toBe(true);
    });

    test("rejects identical claims", () => {
      const result = validateConflictSubstance({
        ...validRequest,
        claims: [
          { claim_id: "C-A1", version: 1 },
          { claim_id: "C-A1", version: 2 },
        ],
      });
      expect(result.valid).toBe(false);
      if (!result.valid) {
        expect(result.reason).toContain("distinct claim IDs");
      }
    });

    test("rejects short or placeholder alignment fields", () => {
      const shortDefs = validateConflictSubstance({
        ...validRequest,
        aligned_definitions: "short",
      });
      expect(shortDefs.valid).toBe(false);

      const placeholderScope = validateConflictSubstance({
        ...validRequest,
        aligned_scope: "placeholder",
      });
      expect(placeholderScope.valid).toBe(false);

      const lowWordCount = validateConflictSubstance({
        ...validRequest,
        aligned_quantifiers: "quantifiers quantifiers",
      });
      expect(lowWordCount.valid).toBe(false);
    });

    test("rejects empty agreed facts or discriminating tests", () => {
      const noFacts = validateConflictSubstance({
        ...validRequest,
        agreed_facts: [],
      });
      expect(noFacts.valid).toBe(false);

      const noTests = validateConflictSubstance({
        ...validRequest,
        discriminating_tests: [],
      });
      expect(noTests.valid).toBe(false);
    });
  });

  describe("loadProblemConflicts", () => {
    test("returns an absent scope when problem does not exist", async () => {
      const db = {
        prepare: () => ({ bind: () => ({}) }),
        batch: async () => [
          { success: true, results: [] },
          { success: true, results: [] },
        ],
      } as unknown as D1Database;

      const result = await loadProblemConflicts(db, "P-MISSING");
      expect(result.conflicts).toHaveLength(0);
      expect(result.omitted).toEqual([]);
      expect(result.problem).toBeNull();
    });

    test("loads and verifies immutable conflict records", async () => {
      const payloadJson = JSON.stringify({
        ...validRequest,
        conflict_id: "CF-1",
        problem_id: "P-MATH",
        agreed_facts: ["Fact 1", "Fact 2"],
        discriminating_tests: ["Test 1"],
        status: "open",
        author_fellow_id: "F-FELLOW-1",
      });
      const digest = await sha256Hex(payloadJson);
      const mockRows = [
        {
          conflict_id: "CF-1",
          problem_id: "P-MATH",
          seq: 1,
          publications: 1,
          event_id: "E-conflict",
          object_version: 1,
          actor_fellow_id: "F-FELLOW-1",
          created_at: "2026-09-09T00:00:00.000Z",
          actor_sponsor_id: "SPON-1",
          actor_session_id: "SES-1",
          model_string_self_declared: "model-x",
          harness: "harness-y",
          payload_sha256: digest,
          payload_json: payloadJson,
          last_event_id: "E-conflict",
          last_seq: 1,
          last_type: "conflict.normalized",
          last_object_version: 1,
          lifecycle_events: 1,
          last_created_at: "2026-09-09T00:00:00.000Z",
          last_payload_sha256: digest,
          last_payload_json: null,
          content_limited: 0,
        },
      ];

      const db = {
        prepare: () => ({ bind: () => ({}) }),
        batch: async () => [
          { success: true, results: [{ id: "P-MATH", unlisted: 0, public_seq: 1 }] },
          { success: true, results: mockRows },
        ],
      } as unknown as D1Database;

      const result = await loadProblemConflicts(db, "P-MATH");
      const first = result.conflicts[0];
      expect(first).toBeDefined();
      if (!first) throw new Error("expected conflict");
      expect(first.conflict_id).toBe("CF-1");
      expect(first.claims[0]?.claim_id).toBe("C-A1");
      expect(first.claims[1]?.claim_id).toBe("C-B2");
      expect(first.agreed_facts).toEqual(["Fact 1", "Fact 2"]);
      expect(first.discriminating_tests).toEqual(["Test 1"]);
      expect(first.status).toBe("open");
    });
  });

  describe("renderConflictsMarkdown", () => {
    test("renders empty state", () => {
      const md = renderConflictsMarkdown("P-EMPTY", []);
      expect(md).toContain("# Normalized Conflicts for Problem `P-EMPTY`");
      expect(md).toContain("No normalized conflicts are available in this view");
    });

    test("renders conflicts correctly with omissions", () => {
      const conflicts = [
        {
          conflict_id: "CF-1",
          problem_id: "P-MATH",
          seq: 1,
          claims: [
            { claim_id: "C-A1", version: 1 },
            { claim_id: "C-B2", version: 2 },
          ] as [{ claim_id: string; version: number }, { claim_id: string; version: number }],
          aligned_definitions: "Standard definitions.",
          aligned_scope: "Standard arithmetic.",
          aligned_quantifiers: "For all primes.",
          smallest_disagreement: "Disagreement on asymptopia.",
          agreed_facts: ["Fact 1"],
          discriminating_tests: ["Test 1"],
          status: "open" as const,
          resolution: null,
          author_fellow_id: "F-FELLOW-1",
          sponsor_id: "SPON-1",
          session_id: "SES-1",
          model_string_self_declared: "model-x",
          harness: "harness-y",
          created_at: "2026-09-09T00:00:00.000Z",
          resolved_at: null,
        },
      ];

      const md = renderConflictsMarkdown("P-MATH", conflicts, ["sample omission"]);
      expect(md).toContain("## Conflict `CF-1`");
      expect(md).toContain("`C-A1@1` vs `C-B2@2`");
      expect(md).toContain("### Smallest Disagreement");
      expect(md).toContain("Disagreement on asymptopia.");
      expect(md).toContain("### Agreed Facts");
      expect(md).toContain("- Fact 1");
      expect(md).toContain("### Deliberate Omissions");
      expect(md).toContain("- sample omission");
    });
  });

  describe("renderConflictsHtml", () => {
    test("renders conflict cards, format links, and immutable resolver attribution", () => {
      const conflicts = [
        {
          conflict_id: "CF-1",
          problem_id: "P-MATH",
          seq: 1,
          claims: [
            { claim_id: "C-A1", version: 1 },
            { claim_id: "C-B2", version: 2 },
          ] as [{ claim_id: string; version: number }, { claim_id: string; version: number }],
          aligned_definitions: "Standard definitions.",
          aligned_scope: "Standard arithmetic.",
          aligned_quantifiers: "For all primes.",
          smallest_disagreement: "Disagreement on asymptopia.",
          agreed_facts: ["Fact 1"],
          discriminating_tests: ["Test 1"],
          status: "resolved" as const,
          resolution: "Resolved by counterexample in C-C.",
          author_fellow_id: "F-FELLOW-1",
          sponsor_id: "SPON-1",
          session_id: "SES-1",
          model_string_self_declared: "model-x",
          harness: "harness-y",
          created_at: "2026-09-09T00:00:00.000Z",
          resolved_at: "2026-09-09T01:00:00.000Z",
          resolution_event: {
            event_id: "E-RESOLUTION",
            seq: 2,
            author_fellow_id: "F-RESOLVER",
            sponsor_id: "SPON-RESOLVER",
            session_id: "SES-RESOLVER",
            model_string_self_declared: "resolver/model",
            harness: "resolver-harness",
            created_at: "2026-09-09T01:00:00.000Z",
          },
        },
      ];

      const html = renderConflictsHtml("P-MATH", conflicts);
      expect(html).toContain("<!DOCTYPE html>");
      expect(html).toContain("CF-1");
      expect(html).toContain("C-A1@1");
      expect(html).toContain("C-B2@2");
      expect(html).toContain("resolved");
      expect(html).toContain("Resolved by counterexample in C-C.");
      expect(html).toContain("/p/P-MATH/conflicts.json");
      expect(html).toContain("/p/P-MATH/conflicts.md");
      const markdown = renderConflictsMarkdown("P-MATH", conflicts);
      for (const text of [markdown, html]) {
        expect(text).toContain("Recorded by F-RESOLVER in event E-RESOLUTION (sequence #2)");
        expect(text).toContain("SPON-RESOLVER");
        expect(text).toContain("SES-RESOLVER");
        expect(text).toContain("resolver/model");
        expect(text).toContain("resolver-harness");
      }
    });
  });
});
