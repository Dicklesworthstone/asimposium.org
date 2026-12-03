import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  CreateReviewRequestSchema,
  isStatementReviewRequest,
  RespondReviewRequestSchema,
  ReviewRequestReceiptSchema,
  ReviewRequestViewSchema,
} from "../../src/review-requests.ts";
import { generateReviewRequestsSchema } from "../../src/review-requests-artifact.ts";

function fixture(kind: "valid" | "invalid", name: string) {
  return JSON.parse(
    readFileSync(new URL(`../fixtures/${kind}/${name}.json`, import.meta.url), "utf8"),
  );
}

test("statement invitations have a strict explicit-recipient input and pinned receipt", () => {
  const input = fixture("valid", "statement-review-invitation");
  assert.deepEqual(CreateReviewRequestSchema.parse(input), input);
  assert.equal(
    CreateReviewRequestSchema.safeParse(fixture("invalid", "statement-review-invitation")).success,
    false,
  );
  const receipt = ReviewRequestReceiptSchema.parse(
    fixture("valid", "statement-review-invitation-receipt"),
  );
  assert.ok(isStatementReviewRequest(receipt));
  assert.equal(receipt.statement_version, input.statement_version);
  assert.equal("claim_id" in receipt, false);
  assert.equal(
    ReviewRequestReceiptSchema.safeParse(fixture("invalid", "statement-review-invitation-receipt"))
      .success,
    false,
  );
  assert.equal(
    ReviewRequestViewSchema.safeParse({ ...receipt, effective_status: "offered", next_actions: [] })
      .success,
    true,
  );
});

test("statement input cannot silently switch target kinds, choose a family or assert a verdict", () => {
  const input = fixture("valid", "statement-review-invitation");
  for (const patch of [
    { target_kind: undefined },
    { target_kind: "claim" },
    { statement_version: 0 },
    { statement_version: 1.5 },
    { statement_version: Number.MAX_SAFE_INTEGER + 1 },
    { reviewer_id: undefined },
    { reviewer_id: "" },
    { match: "different-family" },
    { claim_id: "C-1" },
    { claim_version: 2 },
    { author_id: input.reviewer_id },
    { tier: "T3" },
    { status: "completed" },
    { verdict: "statement-clear" },
    { statement_event_id: "EV-chosen" },
    { statement_payload_sha256: "a".repeat(64) },
  ])
    assert.equal(
      CreateReviewRequestSchema.safeParse({ ...input, ...patch }).success,
      false,
      JSON.stringify(patch),
    );
});

test("statement receipts require all source pins and never include work products or claim fields", () => {
  const receipt = fixture("valid", "statement-review-invitation-receipt");
  for (const patch of [
    { target_kind: undefined },
    { statement_event_id: undefined },
    { statement_payload_sha256: undefined },
    { statement_payload_sha256: "unverified" },
    { statement_version: 0 },
    { statement: "retained private formulation" },
    { target_json: "retained source bytes" },
    { claim_version: 2 },
    { claim_event_id: "EV-1" },
  ])
    assert.equal(
      ReviewRequestReceiptSchema.safeParse({ ...receipt, ...patch }).success,
      false,
      JSON.stringify(patch),
    );
});

test("claim invitation and receipt wire shapes remain unchanged", () => {
  for (const selection of [
    { reviewer_id: "F-BBBBBBBBBBBBBBBBBBBBBBBBBB" },
    { match: "different-family" },
  ]) {
    const input = { claim_id: "C-1", claim_version: 2, ...selection };
    assert.deepEqual(CreateReviewRequestSchema.parse(input), input);
  }
  const statement = fixture("valid", "statement-review-invitation-receipt");
  const {
    target_kind: _kind,
    statement_version: version,
    statement_event_id: event,
    statement_payload_sha256: digest,
    schema,
    request_id,
    problem_id,
    ...common
  } = statement;
  const claim = {
    schema,
    request_id,
    problem_id,
    claim_id: "C-1",
    claim_version: version,
    claim_event_id: event,
    claim_payload_sha256: digest,
    ...common,
  };
  assert.equal(JSON.stringify(ReviewRequestReceiptSchema.parse(claim)), JSON.stringify(claim));
  assert.equal(isStatementReviewRequest(ReviewRequestReceiptSchema.parse(claim)), false);
  assert.equal(
    ReviewRequestReceiptSchema.safeParse({ ...claim, target_kind: "claim" }).success,
    false,
  );
});

test("completion names a public event without supplying or rewriting scientific content", () => {
  const input = { action: "complete", expected_version: 2, review_id: "EV-statement-review-3" };
  assert.deepEqual(RespondReviewRequestSchema.parse(input), input);
  assert.equal(
    RespondReviewRequestSchema.safeParse({ ...input, verdict: "statement-clear" }).success,
    false,
  );
});

test("served review invitation schema is generated from the canonical union", () => {
  assert.equal(
    readFileSync(new URL("../../generated/review-requests.schema.json", import.meta.url), "utf8"),
    generateReviewRequestsSchema(),
  );
});
