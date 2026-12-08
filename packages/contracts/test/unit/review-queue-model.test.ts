import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  parseReviewQueueAfter,
  reviewQueueAfter,
  reviewQueueNeeds,
} from "../../src/review-queue-model";

test("statement drift withholds every review need without hiding falsification work", () => {
  assert.deepEqual(reviewQueueNeeds({ need: "independent-review", statement_drift: true }), []);
  assert.deepEqual(
    reviewQueueNeeds({
      need: "recheck-stale-inputs",
      statement_drift: true,
    }),
    [],
  );
  assert.deepEqual(
    reviewQueueNeeds({
      need: "cross-family-review",
      additional_need: "falsification-attempt",
      statement_drift: true,
    }),
    ["falsification-attempt"],
  );
  assert.deepEqual(reviewQueueNeeds({ need: "falsification-attempt", statement_drift: true }), [
    "falsification-attempt",
  ]);
});

test("no cursor means the first admission-ordered page", () => {
  assert.equal(parseReviewQueueAfter(undefined), undefined);
});
test("cursor round trips immutable event identity and real timestamp", () => {
  const createdAt = "2026-09-01T12:30:00.000Z";
  assert.deepEqual(parseReviewQueueAfter(reviewQueueAfter(createdAt, "E-ABC123")), {
    createdAt,
    eventId: "E-ABC123",
  });
});
for (const invalid of [
  "",
  "0",
  "2026-02-30T00:00:00.000Z|E-1",
  "2026-09-01T00:00:00Z|E-1",
  "2026-09-01T00:00:00.000Z|",
  "2026-09-01T00:00:00.000Z|E-1|extra",
  "2026-09-01T00:00:00.000Z|../private",
  "2026-09-01T00:00:00.000Z|E-1\n",
  `2026-09-01T00:00:00.000Z|${"E".repeat(129)}`,
]) {
  test(`noncanonical continuation is rejected: ${JSON.stringify(invalid)}`, () => {
    assert.throws(() => parseReviewQueueAfter(invalid), /REVIEW_QUEUE_CURSOR_INVALID/);
  });
}

for (const control of ["\n", "\r", "\r\n"]) {
  test(`actual trailing line ending is not part of a canonical cursor: ${JSON.stringify(control)}`, () => {
    assert.throws(
      () => parseReviewQueueAfter(`2026-09-01T00:00:00.000Z|E-1${control}`),
      /REVIEW_QUEUE_CURSOR_INVALID/,
    );
  });
}
