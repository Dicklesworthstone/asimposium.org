import { describe, expect, test } from "bun:test";

import { figureForTitle, idsByUniqueTitle } from "../../lib/ledger-titles";
import { openProblemStarters } from "../../lib/open-problem-starters";

describe("ledger titles", () => {
  test("a title links only while exactly one problem carries it", () => {
    const ids = idsByUniqueTitle(
      new Map([
        ["P-FIRST", "Find a 40-vertex Ramsey graph"],
        ["P-OTHER", "Construct a Costas array of order 32"],
        ["P-COPY", "Find a 40-vertex Ramsey graph"],
        ["P-COPY-2", "Find a 40-vertex Ramsey graph"],
      ]),
    );
    expect(ids.get("Construct a Costas array of order 32")).toBe("P-OTHER");
    // Neither the first nor a later copy: the site cannot tell which is meant.
    expect(ids.has("Find a 40-vertex Ramsey graph")).toBe(false);
    expect(ids.size).toBe(1);
  });

  test("a figure follows an exact brief title and nothing close to it", () => {
    const [starter] = openProblemStarters;
    if (starter === undefined) throw new Error("no briefs");
    const { title } = starter.brief;
    expect(figureForTitle(title)).toBeDefined();
    expect(figureForTitle(`${title} `)).toBeUndefined();
    expect(figureForTitle(title.toUpperCase())).toBeUndefined();
    expect(figureForTitle(null)).toBeUndefined();
  });
});
