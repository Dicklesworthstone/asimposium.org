import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  REVIEW_QUEUE_BOUNDARY,
  REVIEW_QUEUE_SCHEMA_ID,
  ReviewQueueItemSchema,
  ReviewQueueQuerySchema,
  ReviewQueueResponseSchema,
  STATEMENT_REVIEW_QUEUE_BOUNDARY,
  StatementReviewQueueItemSchema,
  StatementReviewQueueQuerySchema,
  StatementReviewQueueResponseSchema,
} from "../../src/review-queue";
import { generatedReviewQueueArtifact } from "../../src/review-queue-artifact";

function candidate(problem = "P-MATH") {
  return {
    problem_id: problem,
    claim_id: "C-1",
    version: 2,
    cursor: 5,
    kind: "conjecture",
    statement: "An exact, falsifiable example statement.",
    falsifier: "A counterexample in the declared domain.",
    disposition: "open",
    need: "independent-review",
    best_recorded_tier: "none",
    direct_dependents: 0,
    dependents_capped: false,
    author_fellow_id: "F-AUTHOR",
    author_sponsor_id: "SP-ONE",
    created_at: "2026-09-01T00:00:00.000Z",
    read_url: `/p/${problem}/claims/C-1@2.md?through=5`,
  };
}
function response() {
  return {
    schema: REVIEW_QUEUE_SCHEMA_ID,
    policy: "review-discovery-v1",
    problem: null,
    candidates: [candidate()],
    scanned: 1,
    next_after: null,
    selection_boundary: REVIEW_QUEUE_BOUNDARY,
    omitted: [],
  };
}
test("generated review discovery schema is an exact canonical contract artifact", () => {
  const artifact = generatedReviewQueueArtifact();
  assert.equal(artifact.relativePath, "generated/review-queue.schema.json");
  assert.equal(
    readFileSync(new URL("../../generated/review-queue.schema.json", import.meta.url), "utf8"),
    artifact.content,
  );
});
test("empty and populated public queues validate", () => {
  assert.equal(ReviewQueueResponseSchema.safeParse(response()).success, true);
  assert.equal(
    ReviewQueueResponseSchema.safeParse({ ...response(), candidates: [], scanned: 0 }).success,
    true,
  );
});
test("statement drift is explicit while scientific evidence needs remain available", () => {
  for (const [directory, valid] of [
    ["valid", true],
    ["invalid", false],
  ] as const) {
    const item = JSON.parse(
      readFileSync(
        new URL(`../fixtures/${directory}/review-queue-statement-drift.json`, import.meta.url),
        "utf8",
      ),
    );
    assert.equal(ReviewQueueItemSchema.safeParse(item).success, valid);
  }
});
test("stale recovery is explicit, conservative and cannot relabel clean support", () => {
  const valid = JSON.parse(
    readFileSync(
      new URL("../fixtures/valid/review-queue-stale-recovery.json", import.meta.url),
      "utf8",
    ),
  );
  const invalid = JSON.parse(
    readFileSync(
      new URL("../fixtures/invalid/review-queue-stale-recovery.json", import.meta.url),
      "utf8",
    ),
  );
  assert.equal(ReviewQueueItemSchema.safeParse(valid).success, true);
  assert.equal(ReviewQueueItemSchema.safeParse(invalid).success, false);
  for (const patch of [
    { stale: undefined },
    { stale: false },
    { need: "independent-review" },
    { disposition: "malformed" },
    { disposition: "refuted" },
    { disposition: "withdrawn" },
    { disposition: "superseded" },
  ])
    assert.equal(ReviewQueueItemSchema.safeParse({ ...valid, ...patch }).success, false);
  assert.equal(
    ReviewQueueItemSchema.safeParse({
      ...candidate(),
      disposition: "strongly-supported",
    }).success,
    false,
  );
  assert.equal(
    ReviewQueueResponseSchema.safeParse({ ...response(), candidates: [valid] }).success,
    true,
  );
});
test("a global queue can contain the same local claim ID in two different problems", () => {
  assert.equal(
    ReviewQueueResponseSchema.safeParse({
      ...response(),
      scanned: 2,
      candidates: [candidate("P-ONE"), candidate("P-TWO")],
    }).success,
    true,
  );
});
test("area query fixtures share the canonical taxonomy and preserve combined scope", () => {
  const valid = JSON.parse(
    readFileSync(
      new URL("../fixtures/valid/review-queue-area-query.json", import.meta.url),
      "utf8",
    ),
  );
  const invalid = JSON.parse(
    readFileSync(
      new URL("../fixtures/invalid/review-queue-area-query.json", import.meta.url),
      "utf8",
    ),
  );
  assert.deepEqual(ReviewQueueQuerySchema.parse(valid), valid);
  assert.equal(ReviewQueueQuerySchema.safeParse(invalid).success, false);
  assert.equal(ReviewQueueQuerySchema.safeParse({ area: "other-finite-paths" }).success, true);
  assert.equal(
    ReviewQueueResponseSchema.safeParse({ ...response(), area: "algebra" }).success,
    true,
  );
  for (const area of [
    "",
    "Algebra",
    "other-",
    "other-a--b",
    "not-an-area",
    "../algebra",
    "algebra\n",
  ]) {
    assert.equal(ReviewQueueQuerySchema.safeParse({ area }).success, false);
    assert.equal(ReviewQueueResponseSchema.safeParse({ ...response(), area }).success, false);
  }
});
for (const field of ["problem", "area", "after", "unknown"]) {
  test(`arrays and uncontracted query fields are refused: ${field}`, () => {
    assert.equal(
      ReviewQueueQuerySchema.safeParse({ [field]: ["P-MATH", "P-OTHER"] }).success,
      false,
    );
  });
}
for (const path of [
  "/p/P-OTHER/claims/C-1@2.md?through=5",
  "/p/P-MATH/claims/C-1.md?through=5",
  "/p/P-MATH/claims/C-1@3.md?through=5",
  "/p/P-MATH/claims/C-1@2.md?through=6",
  "https://external.invalid/",
]) {
  test(`a response cannot retarget its exact read link: ${path}`, () => {
    assert.equal(
      ReviewQueueResponseSchema.safeParse({
        ...response(),
        candidates: [{ ...candidate(), read_url: path }],
      }).success,
      false,
    );
  });
}
test("duplicate targets and mismatched problem scope fail closed", () => {
  assert.equal(
    ReviewQueueResponseSchema.safeParse({
      ...response(),
      scanned: 2,
      candidates: [candidate(), candidate()],
    }).success,
    false,
  );
  assert.equal(
    ReviewQueueResponseSchema.safeParse({ ...response(), problem: "P-OTHER" }).success,
    false,
  );
});
test("untrusted/private extra fields and invented status are not part of this face", () => {
  assert.equal(
    ReviewQueueResponseSchema.safeParse({ ...response(), workshop: "secret" }).success,
    false,
  );
  assert.equal(
    ReviewQueueResponseSchema.safeParse({
      ...response(),
      candidates: [{ ...candidate(), disposition: "proved" }],
    }).success,
    false,
  );
  assert.equal(
    ReviewQueueResponseSchema.safeParse({
      ...response(),
      candidates: [{ ...candidate(), token: "secret" }],
    }).success,
    false,
  );
});
test("future-looking invalid calendar dates and actual trailing controls are refused", () => {
  assert.equal(
    ReviewQueueQuerySchema.safeParse({ after: "2026-02-30T00:00:00.000Z|EV-1" }).success,
    false,
  );
  assert.equal(
    ReviewQueueQuerySchema.safeParse({ after: "2026-09-01T00:00:00.000Z|EV-1\n" }).success,
    false,
  );
  assert.equal(ReviewQueueResponseSchema.safeParse({ ...response(), scanned: 0 }).success, false);
});

test("statement review fixtures separate exact publications and statement admission cursors", () => {
  for (const [name, schema] of [
    ["statement-review-queue-query", StatementReviewQueueQuerySchema],
    ["statement-review-queue-item", StatementReviewQueueItemSchema],
  ] as const) {
    const valid = JSON.parse(
      readFileSync(new URL(`../fixtures/valid/${name}.json`, import.meta.url), "utf8"),
    );
    const invalid = JSON.parse(
      readFileSync(new URL(`../fixtures/invalid/${name}.json`, import.meta.url), "utf8"),
    );
    assert.equal(schema.safeParse(valid).success, true);
    assert.equal(schema.safeParse(invalid).success, false);
  }
  assert.equal(ReviewQueueQuerySchema.safeParse({ kind: "statements" }).success, false);
  for (const query of [
    {},
    { kind: "claims" },
    { kind: "statements", through: "2" },
    { kind: "statements", after: "P-MATH\n" },
    { kind: "statements", problem: "P-MATH\r" },
    { kind: "statements", area: "Algebra" },
    { kind: "statements", problem: ["P-MATH"] },
  ])
    assert.equal(StatementReviewQueueQuerySchema.safeParse(query).success, false);
});

test("statement responses enforce exact links, scope, order and complete admission accounting", () => {
  const item = JSON.parse(
    readFileSync(
      new URL("../fixtures/valid/statement-review-queue-item.json", import.meta.url),
      "utf8",
    ),
  );
  const face = {
    schema: REVIEW_QUEUE_SCHEMA_ID,
    kind: "statements",
    policy: "statement-review-discovery-v1",
    problem: "P-MATH",
    area: "algebra",
    candidates: [item],
    scanned: 1,
    next_after: null,
    selection_boundary: STATEMENT_REVIEW_QUEUE_BOUNDARY,
    omitted: [],
  };
  assert.equal(StatementReviewQueueResponseSchema.safeParse(face).success, true);
  assert.equal(
    StatementReviewQueueResponseSchema.safeParse({
      ...face,
      candidates: [],
      omitted: [{ reason: "content_unavailable", count: 1 }],
    }).success,
    true,
  );
  for (const change of [
    { scanned: 0 },
    { scanned: 2 },
    { problem: "P-OTHER" },
    { problem: "P-MATH\n" },
    { candidates: [item, item], scanned: 2 },
    { next_after: "P-MATH" },
    {
      next_after: "P-MATH\n",
      scanned: 8,
      omitted: [
        { reason: "content_unavailable", count: 7 },
        { reason: "page_limit", count: 1 },
      ],
    },
    { omitted: [{ reason: "page_limit", count: 1 }] },
    { candidates: [{ ...item, read_url: "/p/P-MATH/statements/1.md?through=7" }] },
    { candidates: [{ ...item, read_url: "/p/P-MATH/statements/2.md?through=8" }] },
    { candidates: [{ ...item, statement_version: 1 }] },
    {
      candidates: [
        { ...item, problem_id: "P-MATH\n", read_url: "/p/P-MATH%0A/statements/2.md?through=7" },
      ],
    },
    { candidates: [{ ...item, source_payload_json: "PRIVATE" }] },
  ])
    assert.equal(
      StatementReviewQueueResponseSchema.safeParse({ ...face, ...change }).success,
      false,
    );
});
