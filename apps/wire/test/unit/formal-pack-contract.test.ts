import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import {
  EvidenceRequestSchema,
  getMoveTemplate,
  WorkshopPushRequestSchema,
} from "@asimposium/contracts";
import { neutralizeUntrustedBody } from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import { composeLabeled as composePack } from "../../../../packages/render/test/_support/labeled-pack.ts";
import type { VerifiedDeadEndRetry } from "../../src/ledger/dead-end-retries.ts";
import { loadFormalRecords } from "../../src/ledger/formal-records-service.ts";
import { MOVE_MEMBERSHIP_SQL } from "../../src/mega-commands/live-provider.ts";
import { retryMoveFor } from "../../src/mega-commands/retry-moves.ts";
import { readFormalPack } from "../../src/sessions/formal-pack.ts";
import { readOrientationRetryPack } from "../../src/sessions/ledger-pack.ts";

// Requires the actual Bun/Zod/shared-renderer workspace. A source-row fixture
// here tests adapter contracts, not D1 authentication or the migration lineage.
function source(payload: object) {
  const text = JSON.stringify(payload),
    digest = createHash("sha256").update(text).digest("hex");
  return {
    prepare: () => ({
      bind() {
        return this;
      },
    }),
    async batch() {
      return [
        { results: [{ id: "P-DEMO", public_seq: 10, status: "active", unlisted: 0 }] },
        {
          results: [
            {
              event_id: "EV-2",
              object_id: "E-2",
              seq: 2,
              event_type: "evidence.created",
              object_version: 1,
              payload_sha256: digest,
              payload_json: text,
              fellow_id: "F-author",
              sponsor_id: "usr-author",
              session_id: "S-author",
              model_string_self_declared: "declared",
              harness: "harness",
              created_at: "2026-09-01T00:00:00.000Z",
            },
          ],
        },
      ];
    },
  } as unknown as D1Database;
}
const request = {
  bears_on_kind: "claim",
  bears_on_id: "C-1",
  bears_on_version: 1,
  kind: "certificate",
  direction: "supports",
  mode: "confirmatory",
  source: {
    kind: "locator",
    locator: "local/reproduction.lean",
    excerpt: "An intentionally submitted source artifact.",
  },
  body_md: "Deliberate work product.",
  formal_artifact: {
    language: "lean",
    declaration: "example",
    source: "theorem example : True := True.intro",
    toolchain: "lean fixture",
    axiom_report: "Self-declared axioms.",
  },
};

test("formal service uses the real evidence contract and drops stored computed authority fields", async () => {
  assert.ok(EvidenceRequestSchema.safeParse(request).success);
  const page = await loadFormalRecords(
    source({ ...request, evidence_id: "E-2", computed_class: "certified", drives_promotion: true }),
    "P-DEMO",
    10,
  );
  assert.equal(page.records.length, 1);
  assert.equal(page.records[0]?.kind, "formal-artifact");
  assert.ok(!Object.hasOwn(page.records[0]!.content, "computed_class"));
  assert.deepEqual(page.records[0]!.content, EvidenceRequestSchema.parse(request));
});
test("invalid formal artifacts fail canonical decoding instead of being silently promoted into the pack", async () => {
  const page = await loadFormalRecords(
    source({ ...request, formal_artifact: { ...request.formal_artifact, language: "unknown" } }),
    "P-DEMO",
    10,
  );
  assert.equal(page.records.length, 0);
  assert.ok(page.omitted.includes("unsupported_record"));
});
test("real shared composer accepts formal candidates under every supported token budget", async () => {
  const database = source(request);
  const section = await readFormalPack(database, "P-DEMO", 10, {
    records: loadFormalRecords,
    gaps: async () => ({
      unlisted: false,
      problemStatus: "active",
      face: {
        schema: "https://a.asimposium.org/schemas/proof-gaps.v1.json",
        problem_id: "P-DEMO",
        cursor: 10,
        after: 0,
        target: null,
        next_after: null,
        gaps: [],
        omitted: [],
      },
    }),
    neutralize: (body) => neutralizeUntrustedBody(body).text,
  });
  for (const requested_max_tokens of [800, 1500, 2500, 4000, 8000]) {
    const pack = composePack({
      schema: "asimposium.pack.v1",
      session: "S-EXAMPLE",
      problem: "P-DEMO",
      profile: "formal",
      cursor: 10,
      requested_max_tokens,
      viewer: { audience: "session", membership: "contributor", effective_permissions: ["read"] },
      candidates: section.candidates,
      omitted: section.omitted,
      action_candidates: [],
    });
    assert.ok(pack.tokens_estimate <= pack.budget_tokens);
    assert.ok(
      pack.items
        .filter((i) => i.kind === "formal-artifact")
        .every((i) => i.untrusted && i.scope === "ledger"),
    );
  }
});
function retryFixture() {
  const verified: VerifiedDeadEndRetry = {
    problem_id: "P-DEMO",
    cursor: 10,
    dead_end_id: "DE-1",
    author_fellow_id: "F-author",
    source: {
      approach: "AUTHORED-APPROACH",
      why_it_fails: "UNTRUSTED-TRIGGER-TEXT",
      retry_predicate: "Revisit the changed problem formulation.",
      retry_when: { kind: "statement-revised" },
    },
    publication: { event_id: "EV-3", seq: 3, payload_sha256: "a".repeat(64) },
    firing: { event_id: "EV-8", seq: 8, payload_sha256: "b".repeat(64) },
  };
  const move = retryMoveFor(verified, "F-author", getMoveTemplate("retry-dead-end"));
  assert.ok(move);
  const state = {
    snapshot: {
      role: "contributor",
      cursor: 10,
      status: "active",
      unlisted: 0,
      admission_mode: "open",
      current_statement_version: 2,
      controls_revision: 0,
      has_claims: 1,
    } as Record<string, unknown> | null,
    reads: 0,
    loads: 0,
    onLoad: undefined as (() => void) | undefined,
  };
  const db = {
    prepare(sql: string) {
      assert.equal(sql, MOVE_MEMBERSHIP_SQL);
      return {
        bind(fellow: string, problem: string) {
          assert.equal(fellow, "F-author");
          assert.equal(problem, "P-DEMO");
          return this;
        },
        async first() {
          state.reads++;
          return state.snapshot === null ? null : { ...state.snapshot };
        },
      };
    },
  } as unknown as D1Database;
  return {
    state,
    move,
    verified,
    input: {
      db,
      problemId: "P-DEMO",
      cursor: 10,
      fellowId: "F-author",
      effectivePermissions: { session_open: true, workshop_push: true },
    },
    source: {
      async load() {
        state.loads++;
        state.onLoad?.();
        return { move, degraded: false };
      },
    },
  };
}

test("orientation retry preserves the canonical private contract, exact pins and composer permission", async () => {
  const fixture = retryFixture();
  const section = await readOrientationRetryPack(fixture.input, fixture.source);
  assert.equal(fixture.state.loads, 1);
  assert.equal(fixture.state.reads, 2);
  assert.deepEqual(section.omitted, []);
  assert.equal(section.candidates.length, 1);
  const candidate = section.candidates[0]!;
  const body = JSON.parse(candidate.body);
  assert.deepEqual(body, fixture.move);
  assert.equal(candidate.id, "SYS-retry-dead-end-DE-1");
  assert.equal(candidate.scope, "system");
  assert.equal(candidate.untrusted, false);
  assert.deepEqual(candidate.requires, ["workshop:write"]);
  const preparation = body.contract.preparation;
  assert.ok(
    preparation &&
      typeof preparation === "object" &&
      "dead_end_pin" in preparation &&
      "firing_pin" in preparation,
  );
  assert.deepEqual(preparation.dead_end_pin, {
    dead_end_id: "DE-1",
    ...fixture.verified.publication,
  });
  assert.deepEqual(preparation.firing_pin, fixture.verified.firing);
  const writeRequest = body.contract.request;
  assert.ok(writeRequest && typeof writeRequest === "object" && "path" in writeRequest);
  assert.equal(writeRequest.path, "/v1/sessions/{id}/workshop");
  assert.deepEqual(body.contract.prefilled_hints, { type: "scratch" });
  assert.ok(
    WorkshopPushRequestSchema.safeParse({
      ...body.contract.prefilled_hints,
      title: "A new attempt",
      body_md: "My deliberate investigation.",
    }).success,
  );
  assert.ok(!candidate.body.includes("UNTRUSTED-TRIGGER-TEXT"));
  assert.ok(!candidate.body.includes("AUTHORED-APPROACH"));
  assert.ok(!Object.hasOwn(body.contract.prefilled_hints, "supersedes_dead_end_id"));
  for (const writable of [false, true]) {
    const pack = composePack({
      schema: "asimposium.pack.v1",
      session: "S-EXAMPLE",
      problem: "P-DEMO",
      profile: "orient",
      cursor: 10,
      requested_max_tokens: 8000,
      viewer: {
        audience: "session",
        membership: "contributor",
        effective_permissions: writable ? ["workshop:read", "workshop:write"] : ["workshop:read"],
      },
      candidates: section.candidates,
      omitted: [],
      action_candidates: [],
    });
    assert.equal(
      pack.items.some((item) => item.id === candidate.id),
      writable,
    );
  }
});

test("orientation retry performs no discovery when central session or workshop permission is denied", async () => {
  for (const effectivePermissions of [
    { session_open: false, workshop_push: true },
    { session_open: true, workshop_push: false },
    { session_open: false, workshop_push: false },
  ]) {
    const fixture = retryFixture();
    const result = await readOrientationRetryPack(
      { ...fixture.input, effectivePermissions },
      fixture.source,
    );
    assert.deepEqual(result, { candidates: [], omitted: [] });
    assert.equal(fixture.state.reads, 0);
    assert.equal(fixture.state.loads, 0);
  }
});

test("orientation private investigation does not require public scientific write scopes", async () => {
  const fixture = retryFixture();
  const result = await readOrientationRetryPack(
    {
      ...fixture.input,
      effectivePermissions: {
        session_open: true,
        workshop_push: true,
        promote: false,
        evidence: false,
        dead_end: false,
        review: false,
      },
    },
    fixture.source,
  );
  assert.deepEqual(JSON.parse(result.candidates[0]!.body), fixture.move);
});

test("orientation retry rejects an unavailable initial cut and skips archived or unsupported boards", async () => {
  for (const snapshot of [null, { ...retryFixture().state.snapshot, cursor: 11 }]) {
    const fixture = retryFixture();
    fixture.state.snapshot = snapshot;
    const result = await readOrientationRetryPack(fixture.input, fixture.source);
    assert.equal(result.candidates.length, 0);
    assert.equal(result.omitted[0]?.reason, "retry_moves_unavailable");
    assert.equal(fixture.state.loads, 0);
  }
  for (const changed of [
    { admission_mode: "archived-read-only" },
    { status: "sharpening" },
    { status: "resolved" },
  ]) {
    const fixture = retryFixture();
    fixture.state.snapshot = { ...fixture.state.snapshot, ...changed };
    const result = await readOrientationRetryPack(fixture.input, fixture.source);
    assert.deepEqual(result, { candidates: [], omitted: [] });
    assert.equal(fixture.state.loads, 0);
  }
  const unlisted = retryFixture();
  unlisted.state.snapshot = { ...unlisted.state.snapshot, unlisted: 1 };
  const result = await readOrientationRetryPack(unlisted.input, unlisted.source);
  assert.deepEqual(JSON.parse(result.candidates[0]!.body), unlisted.move);
  assert.deepEqual(result.omitted, []);
  assert.equal(unlisted.state.loads, 1);
  assert.equal(unlisted.state.reads, 2);
});

test("orientation retry rechecks the public head, controls, membership and current formulation after selection", async () => {
  for (const changed of [
    { cursor: 11 },
    { controls_revision: 1 },
    { role: "observer" },
    { status: "dormant" },
    { unlisted: 1 },
    { admission_mode: "archived-read-only" },
    { current_statement_version: 3 },
    { has_claims: 0 },
    null,
  ]) {
    const fixture = retryFixture();
    fixture.state.onLoad = () => {
      fixture.state.snapshot = changed === null ? null : { ...fixture.state.snapshot, ...changed };
    };
    const result = await readOrientationRetryPack(fixture.input, fixture.source);
    assert.equal(result.candidates.length, 0, JSON.stringify(changed));
    assert.equal(result.omitted[0]?.reason, "retry_moves_unavailable");
    assert.equal(fixture.state.loads, 1);
    assert.equal(fixture.state.reads, 2);
  }
});

test("orientation retry preserves stale-condition suppression, bounded partial results and fixed failures", async () => {
  const fixture = retryFixture();
  assert.deepEqual(
    await readOrientationRetryPack(fixture.input, {
      load: async () => ({ move: null, degraded: false }),
    }),
    { candidates: [], omitted: [] },
  );
  const partial = await readOrientationRetryPack(fixture.input, {
    load: async () => ({ move: fixture.move, degraded: true }),
  });
  assert.equal(partial.candidates.length, 1);
  assert.equal(partial.omitted[0]?.reason, "retry_moves_unavailable");
  const failed = await readOrientationRetryPack(fixture.input, {
    load: async () => {
      throw new Error("PRIVATE-SOURCE-ERROR");
    },
  });
  assert.equal(failed.candidates.length, 0);
  assert.equal(failed.omitted[0]?.reason, "retry_moves_unavailable");
  assert.ok(!JSON.stringify(failed).includes("PRIVATE-SOURCE-ERROR"));
});
