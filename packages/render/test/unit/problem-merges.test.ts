import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { ProblemMergesResponseSchema } from "@asimposium/contracts/problem-merges";
import {
  renderMergeNoticeHtml,
  renderMergeNoticeMarkdown,
  renderProblemMergesHtml,
  renderProblemMergesMarkdown,
} from "../../src/problem-merges.ts";

const FIXTURES = resolve(import.meta.dir, "../../../contracts/test/fixtures/valid");
const fixture = (name: string) =>
  ProblemMergesResponseSchema.parse(
    JSON.parse(readFileSync(resolve(FIXTURES, `${name}.json`), "utf8")),
  );
const visibleText = (html: string) =>
  html
    .replace(/<\/(?:p|li|h[1-3])>/g, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&amp;/g, "&");
const words = (text: string) =>
  text
    .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
    .replace(/^(?:>|#+|-) ?/gm, "")
    .split(/\s+/)
    .filter(Boolean)
    .join(" ");

describe("the notice above a merged problem's records", () => {
  const mapped = {
    problem_id: "P-OLD",
    surviving_problem_id: "P-NEW",
    claim: { id: "C-3", mapped_to: { problem_id: "P-NEXT", claim: "C-7@2" } },
  };

  test("a mapped claim links the exact version, in the problem the mapping is about", () => {
    const markdown = renderMergeNoticeMarkdown(mapped);
    expect(markdown).toContain("[P-NEW](/p/P-NEW.md)");
    expect(markdown).toContain("[C-7@2](/p/P-NEXT/claims/C-7@2.md)");
    expect(markdown).toContain("The text on this page is the original claim C-3.");
    expect(markdown).toContain("[the merge record of P-OLD](/p/P-OLD/merges.md)");
    for (const line of markdown.trimEnd().split("\n")) expect(line.startsWith(">")).toBe(true);
  });

  test("the notice says where new work belongs, and what the old problem no longer takes", () => {
    const markdown = renderMergeNoticeMarkdown(mapped);
    expect(markdown).toContain("It accepts no new claims or reviews: they belong in ");
    // The other problem can end too. The sentence stays true when it does.
    expect(markdown).toContain("P-NEW while that problem is open.");
    // Withdrawals and commentary are still accepted, so this would be wrong.
    expect(markdown).not.toContain("accepts no new work");
    expect(
      renderMergeNoticeMarkdown({ problem_id: "P-OLD", surviving_problem_id: null }),
    ).toContain("It accepts no new claims or reviews.");
  });

  test("an unmapped claim warns about the same number in the surviving problem", () => {
    const markdown = renderMergeNoticeMarkdown({
      ...mapped,
      claim: { id: "C-3", mapped_to: null },
    });
    expect(markdown).toContain("A claim with the same number in P-NEW is a different statement.");
    expect(markdown).not.toContain("P-NEXT");
  });

  test("a surviving problem that cannot be named is not named", () => {
    const markdown = renderMergeNoticeMarkdown({
      problem_id: "P-OLD",
      surviving_problem_id: null,
      claim: { id: "C-3", mapped_to: null },
    });
    expect(markdown).toContain("which cannot be named here");
    expect(markdown).toContain("No mapping is shown for claim C-3.");
    expect(markdown).not.toContain("null");
  });

  test("Markdown and HTML say the same words", () => {
    for (const notice of [
      mapped,
      { problem_id: "P-OLD", surviving_problem_id: "P-NEW" },
      { problem_id: "P-OLD", surviving_problem_id: null },
    ])
      expect(words(visibleText(renderMergeNoticeHtml(notice)))).toBe(
        words(renderMergeNoticeMarkdown(notice)),
      );
  });
});

describe("the merge record", () => {
  for (const name of ["ledger-merges", "ledger-merges-unnamed-target", "ledger-merges-none"])
    test(`${name}: Markdown and HTML carry the same facts`, () => {
      const face = fixture(name);
      const markdown = renderProblemMergesMarkdown(face);
      const html = renderProblemMergesHtml(face);
      for (const row of face.merged_here) {
        for (const value of [row.problem_id, row.merged_at]) {
          expect(markdown).toContain(value);
          expect(html).toContain(value);
        }
        for (const entry of row.claim_mapping)
          expect(markdown).toContain(
            `[${entry.claim}](/p/${row.problem_id}/claims/${entry.claim}.md) of ${row.problem_id} is mapped to [${entry.maps_to}](/p/${face.problem_id}/claims/${entry.maps_to}.md)`,
          );
      }
      expect(markdown).not.toContain("null");
      expect(html).not.toContain("null");
      expect(words(visibleText(html)).replace(/ Next page.*$/, "")).toBe(
        words(markdown).replace(/ Next page.*$/, ""),
      );
    });

  test("an unnamed target says so and never prints a mapping", () => {
    const markdown = renderProblemMergesMarkdown(fixture("ledger-merges-unnamed-target"));
    expect(markdown).toContain("That problem cannot be named here.");
    expect(markdown).not.toContain("is mapped to");
  });

  test("a renderer refuses a record that breaks the contract", () => {
    const face = fixture("ledger-merges");
    expect(() => renderProblemMergesMarkdown({ ...face, has_more: !face.has_more })).toThrow();
  });
});
