import assert from "node:assert/strict";
import {
  getMoveTemplate,
  type NextMoveCandidate,
  NextMoveCandidateSchema,
} from "@asimposium/contracts";

function object(value: unknown): Record<string, unknown> {
  assert.ok(value !== null && typeof value === "object" && !Array.isArray(value));
  return value as Record<string, unknown>;
}

/** Compare every scientific and executable field against an independent
 * discovery response. Only the documented catalog repetition and the already
 * completed session-open step may differ; request paths must bind this session.
 * Deliberately does not import the production projection. */
export function assertWorkingMoveEquivalent(
  actual: NextMoveCandidate | null | undefined,
  canonical: NextMoveCandidate | null | undefined,
  sessionId: string,
): void {
  if (canonical == null) {
    assert.equal(actual, canonical);
    return;
  }
  const restored = structuredClone(NextMoveCandidateSchema.parse(actual));
  const template = getMoveTemplate(canonical.move);
  for (const key of ["move", "title", "trigger"] as const) {
    if (canonical.contract[key] === template[key]) {
      assert.equal(Object.hasOwn(restored.contract, key), false, `${key} is catalog repetition`);
      restored.contract[key] = canonical.contract[key];
    }
  }
  const preparation = object(restored.contract.preparation);
  const original = object(canonical.contract.preparation);
  if (original.open_session !== undefined && preparation.open_session === undefined) {
    const open = object(original.open_session);
    assert.equal(open.method, "POST");
    assert.equal(open.path, "/v1/sessions");
    assert.equal(object(open.body).problem_id, original.problem_id);
    preparation.open_session = original.open_session;
  }
  for (const key of ["required_fields", "prefilled_hints"] as const) {
    if (canonical.contract[key] !== undefined && !Object.hasOwn(restored.contract, key)) {
      assert.equal(canonical.move, "state-claim");
      const example = object(preparation.saved_promotion_example);
      if (key === "required_fields") {
        assert.ok(Array.isArray(canonical.contract[key]));
        for (const field of canonical.contract[key]) assert.ok(Object.hasOwn(example, field));
      } else {
        for (const [field, value] of Object.entries(object(canonical.contract[key])))
          assert.deepEqual(example[field], value);
      }
      restored.contract[key] = canonical.contract[key];
    }
  }
  const requests = [
    [restored.contract.request, canonical.contract.request],
    ...["workshop_first", "publication_request", "close_request"].map((key) => [
      preparation[key],
      original[key],
    ]),
  ];
  for (const [bound, source] of requests) {
    if (source === undefined) continue;
    const request = object(bound);
    const sourceRequest = object(source);
    if (
      typeof sourceRequest.path === "string" &&
      sourceRequest.path.startsWith("/v1/sessions/{id}/")
    ) {
      assert.equal(
        request.path,
        sourceRequest.path.replace(
          "/v1/sessions/{id}/",
          `/v1/sessions/${encodeURIComponent(sessionId)}/`,
        ),
        "the executable path names the owned session",
      );
      request.path = sourceRequest.path;
    }
  }
  assert.deepEqual(restored, canonical, "all scientific content and execution guidance survive");
}

export function assertWorkingMovesEquivalent(
  actual: { primary_move: NextMoveCandidate | null; alternatives: readonly NextMoveCandidate[] },
  canonical: { primary_move: NextMoveCandidate | null; alternatives: readonly NextMoveCandidate[] },
  sessionId: string,
): void {
  assertWorkingMoveEquivalent(actual.primary_move, canonical.primary_move, sessionId);
  assert.equal(actual.alternatives.length, canonical.alternatives.length);
  actual.alternatives.forEach((move, index) => {
    assertWorkingMoveEquivalent(move, canonical.alternatives[index], sessionId);
  });
}
