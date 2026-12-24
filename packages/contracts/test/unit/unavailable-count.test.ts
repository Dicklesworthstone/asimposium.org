import { expect, test } from "bun:test";
import { ClaimsListResponseSchema } from "../../src/claims-list.ts";
import { EvidenceListResponseSchema, ReviewListResponseSchema } from "../../src/research-lists.ts";
import { unavailableCountIsExplained, unavailableCountLines } from "../../src/unavailable-count.ts";
import lists from "../fixtures/research-lists.json";
import claims from "../fixtures/valid/claims-list.json";

/** The other five lists with this field are read as real pages in one-bad-row.test.ts of the
 * Worker, which holds every one of them against its contract. */
const PAGES = [
  [ClaimsListResponseSchema, claims],
  [EvidenceListResponseSchema, lists.valid.evidence],
  [ReviewListResponseSchema, lists.valid.reviews],
] as const;

test("a list may count the records that it cannot show, and then says why", () => {
  for (const [schema, page] of PAGES) {
    expect(page.omitted).toEqual(["content_unavailable", "page_limit"]);
    const accepts = (patch: object) => schema.safeParse({ ...page, ...patch }).success;
    // A page of an older Worker has the reason without the number.
    expect(accepts({})).toBe(true);
    expect(accepts({ unavailable_count: 1 })).toBe(true);
    for (const unavailable_count of [0, -1, 1.5, "1", null, 201])
      expect(accepts({ unavailable_count }), String(unavailable_count)).toBe(false);
    expect(accepts({ omitted: ["page_limit"] })).toBe(true);
    expect(accepts({ omitted: ["page_limit"], unavailable_count: 1 })).toBe(false);
  }
});

test("only a reason that a record is missing explains the number", () => {
  for (const reason of [
    "content_unavailable",
    "standing_unavailable",
    "lifecycle_unavailable",
    "history_unavailable",
    "unsupported_record",
  ])
    expect(unavailableCountIsExplained({ omitted: [reason], unavailable_count: 2 })).toBe(true);
  for (const reason of ["page_limit", "byte_limit", "payload_budget"])
    expect(unavailableCountIsExplained({ omitted: [reason], unavailable_count: 2 })).toBe(false);
});

test("the reading faces have one line for the number, or none", () => {
  expect(unavailableCountLines({ omitted: [] })).toEqual([]);
  expect(unavailableCountLines({ omitted: ["content_unavailable"], unavailable_count: 3 })).toEqual(
    ["Records of this page that cannot be shown, or only in part: 3."],
  );
});
