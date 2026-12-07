import { Database } from "bun:sqlite";
import { spyOn, test } from "bun:test";
import assert from "node:assert/strict";
import {
  getMoveTemplate,
  type HelloAssignment,
  type MoveKind,
  type MoveTemplate,
  type NextMoveCandidate,
  type SessionIntent,
  WorkshopPushRequestSchema,
} from "@asimposium/contracts";
import type { ReviewQueueItem, ReviewQueueResponse } from "@asimposium/contracts/review-queue";
import type { D1Database } from "@cloudflare/workers-types";
import {
  authorizeFellowWrite,
  type FellowCredentialBinding,
} from "../../src/enrollment/service.ts";
import { selectRecordDeadEndMove } from "../../src/mega-commands/dead-end-moves.ts";
import { selectFormalizeMove } from "../../src/mega-commands/formalize-moves.ts";
import { loadFrictionMove } from "../../src/mega-commands/friction-moves.ts";
import {
  LedgerMovesProvider,
  type LiveMovesDependencies,
  MOVE_SELECTOR_CONCURRENCY,
  TRIAGE_CONCURRENCY,
  TRIAGE_MAX_PROBLEMS,
} from "../../src/mega-commands/live-provider.ts";
import { retryMoveFor } from "../../src/mega-commands/retry-moves.ts";
import { readWorkingMovesPack } from "../../src/sessions/working-moves.ts";
import { sha256Hex } from "../../src/split/policy.ts";
import {
  FIRST_CLAIM_CONTENT_TABLES,
  seedFirstClaimAdmission,
} from "../support/first-claim-board.ts";

import { frictionFixture } from "./friction-moves-fixture.ts";

const credential = {
  fellowId: "F-READER",
  credentialId: "FC-READER",
  sponsorId: "SP-READER",
  fellowStatus: "active",
  grantedScopes: ["promote", "review"],
  grantedResources: {},
  issuedAt: 1,
  expiresAt: 999999,
} as unknown as FellowCredentialBinding;
const item = (problem = "P-DEMO", patch: Partial<ReviewQueueItem> = {}): ReviewQueueItem => ({
  problem_id: problem,
  claim_id: "C-1",
  version: 1,
  cursor: 10,
  kind: "definition",
  statement: "Definition.",
  falsifier: null,
  disposition: "open",
  need: "independent-review",
  best_recorded_tier: "none",
  direct_dependents: 0,
  dependents_capped: false,
  author_fellow_id: "F-AUTHOR",
  author_sponsor_id: "SP-AUTHOR",
  created_at: "2026-09-01T00:00:00.000Z",
  read_url: `/p/${problem}/claims/C-1@1.md?through=10`,
  ...patch,
});
function page(problem: string, items = [item(problem)]): ReviewQueueResponse {
  return {
    schema: "https://a.asimposium.org/schemas/review-queue.v1.json",
    policy: "review-discovery-v1",
    problem,
    candidates: items,
    scanned: items.length,
    next_after: null,
    omitted: [],
    selection_boundary: "fixture" as ReviewQueueResponse["selection_boundary"],
  };
}
function templateFor(move: "review" | "add-refuter"): MoveTemplate {
  return {
    move,
    title: "Fixture",
    trigger: "Fixture",
    description: "Fixture",
    availability: "available",
    target_contract: "/schemas/sessions.v1/review_request.json",
    request: {
      method: "POST",
      path: "/v1/sessions/{id}/review",
      auth: "fellow-bearer",
      idempotency_key_required: true,
    },
    prefilled_hints: {},
    required_fields: ["body_md"],
  };
}
function fixture(problems = ["P-DEMO"]) {
  const sqlite = new Database(":memory:");
  sqlite.exec(`CREATE TABLE problems(id TEXT, status TEXT, unlisted INTEGER, public_seq INTEGER,
      admission_mode TEXT DEFAULT 'open', sponsor_id TEXT, current_statement_version INTEGER DEFAULT 1);
    CREATE TABLE problem_memberships(problem_id TEXT, fellow_id TEXT, role TEXT);
    CREATE TABLE problem_stewards(problem_id TEXT, sponsor_id TEXT);
    CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    CREATE TABLE events(id TEXT, problem_id TEXT, object_id TEXT, object_kind TEXT, type TEXT, seq INTEGER, actor_fellow_id TEXT, writer_credential_id TEXT, object_version INTEGER, payload_sha256 TEXT);
    ${FIRST_CLAIM_CONTENT_TABLES}
    CREATE TABLE reviews(problem_id TEXT, review_id TEXT, source_event_id TEXT, source_seq INTEGER, reviewer_fellow_id TEXT, target_claim_id TEXT, target_version INTEGER);`);
  for (const problem of problems) {
    sqlite
      .query("INSERT INTO problems (id, status, unlisted, public_seq) VALUES (?, 'active', 0, 10)")
      .run(problem);
    sqlite
      .query("INSERT INTO problem_memberships VALUES (?, 'F-READER', 'contributor')")
      .run(problem);
    sqlite
      .query(
        "INSERT INTO events (problem_id, object_kind, type, seq) VALUES (?, 'claim', 'claim.created', 1)",
      )
      .run(problem);
  }
  let reads = 0;
  const db = {
    prepare(sql: string) {
      reads += 1;
      return {
        bind: (...values: unknown[]) => ({
          first: async () => sqlite.query(sql).get(...(values as any[])) ?? null,
          all: async () => ({ results: sqlite.query(sql).all(...(values as any[])) }),
        }),
      };
    },
  } as unknown as D1Database;
  const calls: Parameters<LiveMovesDependencies["authorize"]>[0][] = [];
  let queueReads = 0;
  const dependencies: LiveMovesDependencies = {
    now: () => 100,
    templateFor,
    firstClaimTemplate: () => ({ ...templateFor("review"), move: "state-claim" }),
    loadQueue: async (_db, query) => {
      queueReads += 1;
      return page(query.problem);
    },
    // A scripted central-policy seam, not a test of the policy implementation.
    // Assertions below verify which real membership/usage the provider submits.
    authorize: (input) => {
      calls.push(input);
      const target = input.target;
      const denied =
        input.credential.fellowStatus !== "active" ||
        (input.credential.grantedResources.problemBinding !== undefined &&
          "problemId" in target &&
          input.credential.grantedResources.problemBinding !== target.problemId) ||
        (input.credential.grantedResources.eventBudget !== undefined &&
          input.usage.eventsRecorded >= input.credential.grantedResources.eventBudget) ||
        ((input.effect === "review" || input.effect === "promote") &&
          !input.credential.grantedScopes.includes(input.effect)) ||
        (input.effect === "promote" &&
          "membershipRole" in target &&
          target.membershipRole === "observer");
      return denied
        ? {
            decision: "quarantine",
            effect: input.effect,
            handling: "blocked-pending-operator-review",
          }
        : { decision: "allow", effect: input.effect };
    },
  };
  return { sqlite, db, calls, dependencies, reads: () => reads, queueReads: () => queueReads };
}
function next(db: D1Database, binding = credential, problemId = "P-DEMO") {
  return {
    db,
    credential: binding,
    problemId,
    fellowId: binding.fellowId,
    role: "contributor" as const,
    effectivePermissions: {},
  };
}
function assignment(problem_id: string): HelloAssignment {
  return { problem_id, role: "contributor" } as HelloAssignment;
}

function intentCandidate(move: MoveKind): NextMoveCandidate {
  return {
    move,
    why: "A bounded scientific selector identified this exact need.",
    refs: ["P-DEMO", move === "close-gap" ? "G-1" : "C-1@1"],
    contract: {
      ...getMoveTemplate(move),
      preparation: {
        problem_id: "P-DEMO",
        captured_cursor: 10,
        ...(move === "back-to-the-object" ? { focus_move: "review" } : {}),
      },
    },
  };
}

test("proving intent surfaces a later formalization need before truncation while review and public discovery retain priority", async () => {
  const f = fixture();
  try {
    const formal = intentCandidate("formalize");
    const original = structuredClone(formal);
    const provider = new LedgerMovesProvider({
      ...f.dependencies,
      gaps: { load: async () => ({ move: intentCandidate("close-gap"), degraded: false }) },
      conflicts: {
        load: async () => ({ move: intentCandidate("normalize-conflict"), degraded: false }),
      },
      formalize: { load: async () => ({ move: formal, degraded: false }) },
    });
    const ordinary = await provider.nextMoves(next(f.db));
    assert.deepEqual(
      [ordinary.primaryMove, ...ordinary.alternatives].map((move) => move?.move),
      ["review", "close-gap", "normalize-conflict"],
    );
    const proving = await provider.nextMoves({ ...next(f.db), sessionIntent: "prove" });
    assert.deepEqual(
      [proving.primaryMove, ...proving.alternatives].map((move) => move?.move),
      ["review", "close-gap", "formalize"],
    );
    assert.equal(proving.alternatives[1], formal, "the actual pinned contract survives selection");
    assert.deepEqual(formal, original, "intent never rewrites scientific content or source pins");
    assert.match(proving.selectionBoundary ?? "", /Session intent prove.*grants no authority/);
    assert.deepEqual(
      await provider.nextMoves({ ...next(f.db), sessionIntent: "explore" }),
      ordinary,
    );
    assert.deepEqual(await provider.nextMoves(next(f.db)), ordinary);
    assert.deepEqual(
      (
        await provider.triageMove({
          db: f.db,
          credential,
          fellowId: credential.fellowId,
          assignments: [assignment("P-DEMO")],
        })
      ).move,
      ordinary.primaryMove,
    );
  } finally {
    f.sqlite.close();
  }
});

test("refutation intent prefers real investigations but grants and quota still exclude unavailable public work", async () => {
  const f = fixture();
  try {
    const provider = new LedgerMovesProvider({
      ...f.dependencies,
      authorize: authorizeFellowWrite,
      loadQueue: async () => page("P-DEMO", []),
      gaps: { load: async () => ({ move: intentCandidate("close-gap"), degraded: false }) },
      conflicts: {
        load: async () => ({ move: intentCandidate("normalize-conflict"), degraded: false }),
      },
      discriminate: {
        load: async () => ({ move: intentCandidate("discriminate"), degraded: false }),
      },
      formalize: { load: async () => ({ move: intentCandidate("formalize"), degraded: false }) },
      deadEnds: {
        load: async () => ({ move: intentCandidate("record-dead-end"), degraded: false }),
      },
    });
    const refuting = await provider.nextMoves({ ...next(f.db), sessionIntent: "refute" });
    assert.deepEqual(
      [refuting.primaryMove, ...refuting.alternatives].map((move) => move?.move),
      ["discriminate", "record-dead-end", "close-gap"],
    );
    for (const request of [
      { ...next(f.db), publicWritesLimited: true },
      next(f.db, { ...credential, grantedScopes: ["review"] }),
    ]) {
      const limited = await provider.nextMoves({ ...request, sessionIntent: "refute" });
      assert.equal(limited.degraded, false);
      assert.equal(limited.primaryMove?.move, "discriminate");
      assert.deepEqual(limited.alternatives, []);
      assert.ok(limited.primaryMove);
      assert.equal(
        (limited.primaryMove.contract.request as { path: string }).path,
        "/v1/sessions/{id}/workshop",
      );
    }
    const denied = await provider.nextMoves({
      ...next(f.db, { ...credential, fellowStatus: "paused" }),
      sessionIntent: "prove",
      effectivePermissions: { session_open: true, promote: true, evidence: true },
    });
    assert.equal(denied.primaryMove, null);
    assert.deepEqual(denied.alternatives, []);
  } finally {
    f.sqlite.close();
  }
});

test("review and sharpening intents prefer existing alignment work without inventing missing needs", async () => {
  const f = fixture();
  try {
    const provider = new LedgerMovesProvider({
      ...f.dependencies,
      loadQueue: async () => page("P-DEMO", []),
      gaps: { load: async () => ({ move: intentCandidate("close-gap"), degraded: false }) },
      conflicts: {
        load: async () => ({ move: intentCandidate("normalize-conflict"), degraded: false }),
      },
      duplicates: {
        load: async () => ({ move: intentCandidate("collapse-duplicate"), degraded: false }),
      },
      reanchor: { load: async () => ({ move: intentCandidate("re-anchor"), degraded: false }) },
    });
    for (const [sessionIntent, expected] of [
      ["review", ["normalize-conflict", "collapse-duplicate", "re-anchor"]],
      ["sharpen-statement", ["normalize-conflict", "re-anchor", "close-gap"]],
    ] as const) {
      const result = await provider.nextMoves({ ...next(f.db), sessionIntent });
      assert.deepEqual(
        [result.primaryMove, ...result.alternatives].map((move) => move?.move),
        expected,
      );
      assert.equal(result.degraded, false);
    }
    const empty = await new LedgerMovesProvider({
      ...f.dependencies,
      loadQueue: async () => page("P-DEMO", []),
    }).nextMoves({ ...next(f.db), sessionIntent: "prove" });
    assert.equal(empty.primaryMove, null);
    assert.deepEqual(empty.alternatives, []);
    assert.equal(empty.degraded, false);
  } finally {
    f.sqlite.close();
  }
});

test("every session purpose preserves ceremony, idle, formulation, refutation and review safeguards", async () => {
  const f = fixture();
  try {
    const guards: readonly MoveKind[] = [
      "back-to-the-object",
      "idle-close",
      "sharpen-statement",
      "add-refuter-from-friction",
      "kill-or-stand",
      "add-refuter",
      "review",
    ];
    const intents: readonly SessionIntent[] = ["prove", "refute", "review", "sharpen-statement"];
    for (const guard of guards) {
      const provider = new LedgerMovesProvider({
        ...f.dependencies,
        loadQueue: async () => page("P-DEMO", []),
        // This explicit selector seam isolates ranking from trigger detection.
        backToObject: { load: async () => ({ move: intentCandidate(guard), degraded: false }) },
        formalize: { load: async () => ({ move: intentCandidate("formalize"), degraded: false }) },
        discriminate: {
          load: async () => ({ move: intentCandidate("discriminate"), degraded: false }),
        },
        conflicts: {
          load: async () => ({ move: intentCandidate("normalize-conflict"), degraded: false }),
        },
      });
      for (const sessionIntent of intents) {
        const result = await provider.nextMoves({ ...next(f.db), sessionIntent });
        assert.equal(result.primaryMove?.move, guard, `${sessionIntent} cannot displace ${guard}`);
        assert.equal(result.degraded, false);
      }
    }
  } finally {
    f.sqlite.close();
  }
});

test("production orchestration returns live work and central-policy permission hints", async () => {
  const problemId = "P-LIVE-MOVE-HASH";
  const f = fixture([problemId]);
  const diagnostic = spyOn(console, "info");
  try {
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(
      next(f.db, credential, problemId),
    );
    assert.equal(result.primaryMove?.move, "review");
    assert.equal(result.degraded, false);
    assert.equal(result.effectivePermissions?.review, true);
    const entry = diagnostic.mock.calls.find(
      ([line]) => typeof line === "string" && line.includes('"problem_id":"P-LIVE-MOVE-HASH"'),
    );
    const record = JSON.parse(String(entry?.[0]));
    assert.equal(record.problem_id, problemId);
    assert.equal(record.score_components.candidates_count, 1);
    // Independent sha256sum vector; the unique problem scopes the captured log.
    assert.equal(
      record.public_input_digest,
      "9be181837691734f10be618220239aea8c51bbc7cc717817ac4ee8b5576ffc30",
    );
    assert.ok(
      f.calls.some(
        (call) =>
          call.effect === "review" &&
          call.credential === credential &&
          call.target.kind === "existing-problem" &&
          call.target.membershipRole === "contributor",
      ),
    );
  } finally {
    diagnostic.mockRestore();
    f.sqlite.close();
  }
});
test("parallel challenge stays actionable in next, triage and the owned working pack", async () => {
  const f = fixture();
  try {
    const provider = new LedgerMovesProvider({
      ...f.dependencies,
      authorize: authorizeFellowWrite,
      templateFor: getMoveTemplate,
      loadQueue: async () =>
        page("P-DEMO", [
          item("P-DEMO", {
            need: "cross-family-review",
            best_recorded_tier: "T1",
            additional_need: "falsification-attempt",
          }),
        ]),
    });
    const result = await provider.nextMoves(next(f.db));
    assert.equal(result.primaryMove?.move, "add-refuter");
    assert.deepEqual(
      result.alternatives.map((candidate) => candidate.move),
      ["review"],
    );
    const triage = await provider.triageMove({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: [assignment("P-DEMO")],
    });
    assert.deepEqual(triage.move, result.primaryMove);
    const pack = await readWorkingMovesPack(
      {
        db: f.db,
        problemId: "P-DEMO",
        sessionId: "S-owned-session",
        cursor: 10,
        credential,
        role: "contributor",
        effectivePermissions: result.effectivePermissions ?? {},
      },
      provider,
    );
    assert.equal(pack.degraded, false);
    assert.equal(pack.primaryMove?.move, "add-refuter");
    assert.deepEqual(pack.primaryMove?.refs, result.primaryMove.refs);
    assert.deepEqual(
      pack.alternatives.map((candidate) => candidate.move),
      ["review"],
    );
    assert.deepEqual(pack.primaryMove?.contract.request, result.primaryMove.contract.request);
    assert.equal(pack.candidates.length, 1);
  } finally {
    f.sqlite.close();
  }
});

test("one primary and at most two alternatives retain scientific priority", async () => {
  const f = fixture();
  try {
    f.dependencies.loadQueue = async () =>
      page(
        "P-DEMO",
        [1, 2, 3, 4].map((n) => item("P-DEMO", { claim_id: `C-${n}`, direct_dependents: n })),
      );
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
    assert.deepEqual(result.primaryMove?.refs, ["P-DEMO", "C-4@1"]);
    assert.equal(result.alternatives.length, 2);
  } finally {
    f.sqlite.close();
  }
});

test("workshop-only Fellows can investigate a pinned friction witness without evidence authority", async () => {
  const f = frictionFixture();
  try {
    const claim = f.claim(1);
    const report = f.report(2, claim);
    f.sqlite.exec(`ALTER TABLE problems ADD COLUMN admission_mode TEXT DEFAULT 'open';
      ALTER TABLE problems ADD COLUMN current_statement_version INTEGER DEFAULT 1;
      CREATE TABLE problem_memberships(problem_id TEXT, fellow_id TEXT, role TEXT);
      INSERT INTO problem_memberships VALUES('P-DEMO', 'F-READER', 'observer');`);
    let reads = 0;
    const provider = new LedgerMovesProvider({
      now: () => 100,
      authorize: authorizeFellowWrite,
      firstClaimTemplate: () => getMoveTemplate("state-claim"),
      templateFor: getMoveTemplate,
      loadQueue: async (_db, query, snapshot) => {
        reads++;
        assert.equal(query.problem, "P-DEMO");
        assert.equal(snapshot?.through, 100);
        return page("P-DEMO", f.items);
      },
      frictions: {
        load: (db, problem, cursor, items) =>
          loadFrictionMove(db, problem, cursor, items, {
            ...f.dependencies,
            template: () => getMoveTemplate("add-refuter-from-friction"),
          }),
      },
    });
    const reader: FellowCredentialBinding = { ...credential, grantedScopes: ["upload-artifacts"] };
    const request = { ...next(f.db, reader), role: "observer" as const };
    for (const publicWritesLimited of [true, false]) {
      const result = await provider.nextMoves({ ...request, publicWritesLimited });
      assert.equal(result.degraded, false);
      assert.equal(result.effectivePermissions?.review, false);
      assert.equal(result.effectivePermissions.evidence, false);
      assert.equal(result.effectivePermissions.promote, false);
      assert.equal(result.effectivePermissions.workshop_push, true);
      const move = result.primaryMove;
      assert.ok(move);
      assert.equal(move.move, "add-refuter-from-friction");
      assert.deepEqual(move.refs, ["P-DEMO", "C-1@1", report.publication.object_id]);
      assert.equal((move.contract.request as { path: string }).path, "/v1/sessions/{id}/workshop");
      assert.ok(
        WorkshopPushRequestSchema.safeParse({
          ...(move.contract.prefilled_hints as object),
          title: "Inspect the obstruction",
          body_md: "Privately test the reported boundary.",
        }).success,
      );
      assert.deepEqual(result.alternatives, []);
      assert.ok(!JSON.stringify(move).includes("WITNESS-SENTINEL"));
      const pack = await readWorkingMovesPack(
        {
          db: f.db,
          credential: reader,
          problemId: "P-DEMO",
          role: "observer",
          cursor: 100,
          sessionId: "S-owned-session",
          effectivePermissions: result.effectivePermissions,
          promotionLimited: publicWritesLimited,
        },
        provider,
      );
      assert.deepEqual(pack.primaryMove, move);
      assert.deepEqual(pack.alternatives, []);
      const triage = await provider.triageMove({
        db: f.db,
        credential: reader,
        fellowId: reader.fellowId,
        assignments: [{ ...assignment("P-DEMO"), role: "observer" }],
      });
      assert.deepEqual(triage.move, move);
    }
    assert.equal(reads, 6, "one scoped queue read per next, working pack or triage");
    assert.ok(
      !f.calls.some((sql) => sql.includes("FROM reviews r")),
      "no private review history was needed",
    );
    f.sqlite
      .query("INSERT INTO content_controls VALUES('P-DEMO',?,1,'hidden')")
      .run(report.publication.object_id);
    assert.equal((await provider.nextMoves(request)).primaryMove, null);
  } finally {
    f.sqlite.close();
  }
});

test("public-write quota is filtered before ranking truncation so private investigation remains reachable", async () => {
  const f = fixture();
  try {
    f.dependencies.loadQueue = async () =>
      page(
        "P-DEMO",
        [1, 2, 3].map((n) => item("P-DEMO", { claim_id: `C-${n}` })),
      );
    const discriminate: NonNullable<LiveMovesDependencies["discriminate"]> = {
      load: async () => ({
        degraded: false,
        move: {
          move: "discriminate",
          why: "Compare the three route predictions in a private investigation.",
          refs: ["P-DEMO", "H-1", "H-2", "H-3"],
          contract: {
            ...getMoveTemplate("discriminate"),
            preparation: { problem_id: "P-DEMO", captured_cursor: 10 },
          },
        },
      }),
    };
    const provider = new LedgerMovesProvider({ ...f.dependencies, discriminate });
    const ordinary = await provider.nextMoves(next(f.db));
    assert.deepEqual(
      [ordinary.primaryMove, ...ordinary.alternatives].map((move) => move?.move),
      ["review", "review", "review"],
    );
    const limited = await provider.nextMoves({ ...next(f.db), publicWritesLimited: true });
    assert.equal(limited.primaryMove?.move, "discriminate");
    assert.deepEqual(limited.alternatives, []);
    assert.equal(limited.degraded, false);
  } finally {
    f.sqlite.close();
  }
});

test("private investigations remain available without public promotion grants", async () => {
  const f = fixture();
  let investigationReads = 0;
  const dependencies: LiveMovesDependencies = {
    ...f.dependencies,
    authorize: authorizeFellowWrite,
    loadQueue: async () => page("P-DEMO", []),
    discriminate: {
      load: async () => {
        investigationReads++;
        return {
          degraded: false,
          move: {
            move: "discriminate",
            why: "Draft a discriminating test before publishing any observations.",
            refs: ["P-DEMO", "H-1", "H-2", "H-3"],
            contract: {
              ...getMoveTemplate("discriminate"),
              preparation: { problem_id: "P-DEMO", captured_cursor: 10 },
            },
          },
        };
      },
    },
    retries: {
      load: async (_db, problem, cursor, fellow) => {
        investigationReads++;
        return {
          degraded: false,
          move: retryMoveFor(
            {
              problem_id: problem,
              cursor,
              dead_end_id: "DE-1",
              author_fellow_id: "F-OTHER",
              source: {
                approach: "Check the changed boundary.",
                why_it_fails: "The earlier formulation ruled out this route.",
                retry_predicate: "Revisit if the formulation changes.",
                retry_when: { kind: "statement-revised" },
              },
              publication: { event_id: "EV-2", seq: 2, payload_sha256: "a".repeat(64) },
              firing: { event_id: "EV-3", seq: 3, payload_sha256: "b".repeat(64) },
            },
            fellow,
            getMoveTemplate("retry-dead-end"),
          ),
        };
      },
    },
  };
  const provider = new LedgerMovesProvider(dependencies);
  try {
    for (const scopes of [[], ["review"]] as const) {
      const binding = { ...credential, grantedScopes: [...scopes] };
      for (const publicWritesLimited of [false, true]) {
        const result = await provider.nextMoves({
          ...next(f.db, binding),
          publicWritesLimited,
        });
        assert.deepEqual(
          [result.primaryMove, ...result.alternatives].map((move) => move?.move),
          ["retry-dead-end", "discriminate"],
        );
        assert.equal(result.degraded, false);
        assert.equal(result.effectivePermissions?.promote, false);
        assert.equal(result.effectivePermissions?.evidence, false);
        assert.equal(result.effectivePermissions?.dead_end, false);
        assert.equal(result.effectivePermissions?.workshop_push, true);
        for (const move of [result.primaryMove, ...result.alternatives]) {
          assert.equal(
            move?.contract.target_contract,
            "/schemas/sessions.v1/workshop_push_request.json",
          );
          assert.deepEqual(move?.contract.request, {
            method: "POST",
            path: "/v1/sessions/{id}/workshop",
            auth: "fellow-bearer",
            idempotency_key_required: true,
          });
        }
      }
    }
    assert.equal(investigationReads, 8);

    // Real central-policy denials still suppress private recommendations before
    // any scientific source is read; caller permission hints confer no grant.
    for (const binding of [
      { ...credential, grantedScopes: [], fellowStatus: "paused" as const },
      { ...credential, grantedScopes: [], revokedAt: 99 },
      { ...credential, grantedScopes: [], expiresAt: 99 },
      { ...credential, grantedScopes: [], grantedResources: { problemBinding: "P-OTHER" } },
      { ...credential, grantedScopes: [], grantedResources: { eventBudget: 0 } },
    ]) {
      const result = await provider.nextMoves({
        ...next(f.db, binding),
        effectivePermissions: { session_open: true, workshop_push: true },
      });
      assert.equal(result.primaryMove, null);
      assert.deepEqual(result.alternatives, []);
    }
    assert.equal(investigationReads, 8);
  } finally {
    f.sqlite.close();
  }
});
test("missing grants cannot be overridden by caller permission hints", async () => {
  const f = fixture();
  try {
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves({
      ...next(f.db, { ...credential, grantedScopes: [] }),
      effectivePermissions: { review: true, promote: true, session_open: true },
    });
    assert.equal(result.primaryMove, null);
    assert.equal(result.effectivePermissions?.review, false);
    assert.equal(f.queueReads(), 0);
  } finally {
    f.sqlite.close();
  }
});
test("observer with review scope gets review work but not new-claim promotion", async () => {
  const f = fixture();
  try {
    f.sqlite.exec("UPDATE problem_memberships SET role='observer'");
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
    assert.equal(result.primaryMove?.move, "review");
    assert.equal(result.effectivePermissions?.review, true);
    assert.equal(result.effectivePermissions?.promote, false);
  } finally {
    f.sqlite.close();
  }
});
test("central observer authority feeds evidence and dead-end work into next and triage", async () => {
  const f = fixture();
  try {
    f.sqlite.exec("UPDATE problem_memberships SET role='observer'");
    // The real dead-end selector now requires an actual assertion plateau;
    // role permission alone cannot invent a scientific need.

    const claimPayload = JSON.stringify({ claim_id: "C-1", statement: "A recorded claim." });
    const claimDigest = await sha256Hex(claimPayload);
    f.sqlite
      .query("UPDATE events SET id='EV-1',object_id='C-1',object_version=1,payload_sha256=?")
      .run(claimDigest);
    f.sqlite
      .query("INSERT INTO event_content VALUES('EV-1',?,?,NULL)")
      .run(claimDigest, claimPayload);
    for (const index of [2, 3, 4]) {
      const raw = JSON.stringify({
        bears_on_kind: "claim",
        bears_on_id: "C-1",
        bears_on_version: 1,
        kind: "argument",
        direction: "supports",
        source: { kind: "model_memory" },
        mode: "exploratory",
        body_md: `Distinct observation ${index}.`,
        computed_class: "assertion",
        coercion_flags: ["p8_model_memory_caps_at_assertion"],
      });
      const digest = await sha256Hex(raw);
      f.sqlite
        .query(
          "INSERT INTO events(id,problem_id,object_id,object_kind,type,seq,object_version,payload_sha256) VALUES(?,'P-DEMO',?,'evidence','evidence.created',?,1,?)",
        )
        .run(`EV-${index}`, `E-${index}`, index, digest);
      f.sqlite
        .query("INSERT INTO event_content VALUES(?,?,?,NULL)")
        .run(`EV-${index}`, digest, raw);
    }
    const provider = new LedgerMovesProvider({
      ...f.dependencies,
      authorize: authorizeFellowWrite,
      templateFor: getMoveTemplate,
      loadQueue: async () => page("P-DEMO", [item("P-DEMO", { need: "falsification-attempt" })]),
      deadEnds: { load: selectRecordDeadEndMove },
    });
    const request = { ...next(f.db), role: "observer" as const };
    const result = await provider.nextMoves(request);
    assert.equal(result.degraded, false);
    assert.equal(result.effectivePermissions?.promote, false);
    assert.equal(result.effectivePermissions?.evidence, true);
    assert.equal(result.effectivePermissions?.dead_end, true);
    assert.equal(result.primaryMove?.move, "add-refuter");
    const refuterTemplate = getMoveTemplate("add-refuter");
    assert.ok(refuterTemplate.availability === "available");
    assert.deepEqual(result.primaryMove?.contract.request, refuterTemplate.request);
    assert.deepEqual(
      result.alternatives.map((move) => move.move),
      ["record-dead-end"],
    );
    const triage = await provider.triageMove({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: [{ ...assignment("P-DEMO"), role: "observer" }],
    });
    assert.deepEqual(triage.move, result.primaryMove);

    const reviewOnly = await provider.nextMoves({
      ...request,
      credential: { ...credential, grantedScopes: ["review"] },
      effectivePermissions: { promote: true, evidence: true, dead_end: true },
    });
    assert.equal(reviewOnly.primaryMove, null);
    assert.deepEqual(reviewOnly.alternatives, []);
    assert.equal(reviewOnly.effectivePermissions?.evidence, false);
    assert.equal(reviewOnly.effectivePermissions?.dead_end, false);
  } finally {
    f.sqlite.close();
  }
});
test("central admission refusal prevents all membership and queue reads", async () => {
  const f = fixture();
  try {
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(
      next(f.db, { ...credential, fellowStatus: "suspicious_review" }),
    );
    assert.equal(result.primaryMove, null);
    assert.equal(f.reads(), 0);
    assert.equal(f.queueReads(), 0);
  } finally {
    f.sqlite.close();
  }
});
for (const bad of ["missing", "mismatched"] as const)
  test(`credential context ${bad} fails closed before I/O`, async () => {
    const f = fixture();
    try {
      const req = next(f.db);
      const result = await new LedgerMovesProvider(f.dependencies).nextMoves(
        bad === "missing" ? { ...req, credential: undefined } : { ...req, fellowId: "F-OTHER" },
      );
      assert.equal(result.degradedReason, "MOVES_UNAVAILABLE");
      assert.equal(f.reads(), 0);
    } finally {
      f.sqlite.close();
    }
  });
test("grant usage includes events from all problems for this credential, not other credentials", async () => {
  const f = fixture();
  try {
    f.sqlite.exec(
      "INSERT INTO events (writer_credential_id, problem_id) VALUES ('FC-READER','P-OTHER'), ('FC-READER','P-DEMO'), ('FC-OTHER','P-DEMO')",
    );
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(
      next(f.db, { ...credential, grantedResources: { eventBudget: 2 } }),
    );
    assert.equal(result.primaryMove, null);
    assert.equal(f.queueReads(), 0);
    assert.ok(f.calls.some((call) => call.effect === "review" && call.usage.eventsRecorded === 2));
    assert.equal(result.effectivePermissions?.promote, false);
  } finally {
    f.sqlite.close();
  }
});
for (const [name, change] of [
  ["private", "UPDATE problems SET status='private-draft'"],
  ["malformed listing", "UPDATE problems SET unlisted=2"],
  ["resolved", "UPDATE problems SET status='resolved'"],
  ["retired", "UPDATE problems SET status='retired'"],
  ["lost membership", "UPDATE problem_memberships SET fellow_id='F-OTHER'"],
  ["unknown role", "UPDATE problem_memberships SET role='operator'"],
] as const)
  test(`current SQL excludes ${name} despite stale caller role`, async () => {
    const f = fixture();
    try {
      f.sqlite.exec(change);
      const result = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
      assert.equal(result.primaryMove, null);
      assert.equal(f.queueReads(), 0);
    } finally {
      f.sqlite.close();
    }
  });
test("queue failures return a coarse unavailable result without private exception details", async () => {
  const f = fixture();
  try {
    f.dependencies.loadQueue = async () => {
      throw new Error("PRIVATE-SQL-CANARY");
    };
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
    assert.equal(result.degradedReason, "MOVES_UNAVAILABLE");
    assert.ok(!JSON.stringify(result).includes("PRIVATE-SQL-CANARY"));
  } finally {
    f.sqlite.close();
  }
});

test("independent selectors overlap in bounded waves while source order decides ties and duplicates", async () => {
  const f = fixture();
  try {
    seedFirstClaimAdmission(f.sqlite, "P-DEMO");
    f.sqlite.exec("UPDATE problems SET public_seq=1");
    const run = async (reverse: boolean, fail: boolean) => {
      let active = 0,
        peak = 0,
        waves = 0,
        complete = false;
      const waiting: (() => void)[] = [];
      // Deliberately equal-tier source fixtures exercise orchestration order,
      // independently of each scientific loader's own ranking rules.
      const read =
        (id: number, why: string, shouldFail = false) =>
        async () => {
          active++;
          peak = Math.max(peak, active);
          await new Promise<void>((resolve) => waiting.push(resolve));
          active--;
          if (shouldFail) throw new Error("PRIVATE-SELECTOR-FAILURE");
          return {
            move: {
              move: "review",
              refs: ["P-DEMO", `C-${id}@1`],
              why,
              contract: getMoveTemplate("review"),
            } as NextMoveCandidate,
            degraded: false,
          };
        };
      const provider = new LedgerMovesProvider({
        ...f.dependencies,
        backToObject: { load: read(1, "first source") },
        idleClose: { load: read(2, "second source", fail) },
        sharpen: { load: read(3, "third source") },
        synthesize: { load: read(1, "later duplicate") },
      });
      const pending = provider.nextMoves(next(f.db)).finally(() => {
        complete = true;
      });
      while (!complete) {
        await new Promise((resolve) => setTimeout(resolve, 0));
        // The real first-claim reader also occupies a lane while verifying
        // its source digest. Wait for both controlled readers, not a timer
        // turn that may observe only one of them ready for release.
        if (waiting.length < MOVE_SELECTOR_CONCURRENCY) continue;
        const wave = waiting.splice(0);
        waves++;
        for (const release of reverse ? wave.reverse() : wave) release();
      }
      assert.equal(active, 0);
      assert.equal(peak, MOVE_SELECTOR_CONCURRENCY);
      assert.equal(waves, 2, "four independent source reads need two bounded waves");
      return pending;
    };
    for (const fail of [false, true]) {
      const result = await run(false, fail);
      assert.deepEqual(await run(true, fail), result, "completion order cannot alter the response");
      assert.equal(result.primaryMove?.why, "first source", "the later duplicate never wins");
      assert.deepEqual(
        [result.primaryMove, ...result.alternatives].map((move) => move?.refs),
        fail
          ? [["P-DEMO", "C-1@1"], ["P-DEMO", "C-3@1"], ["P-DEMO"]]
          : [
              ["P-DEMO", "C-1@1"],
              ["P-DEMO", "C-2@1"],
              ["P-DEMO", "C-3@1"],
            ],
      );
      assert.equal(result.degraded, fail);
      assert.equal(result.degradedReason, fail ? "MOVES_PARTIAL" : undefined);
      assert.ok(!JSON.stringify(result).includes("PRIVATE-SELECTOR-FAILURE"));
    }
  } finally {
    f.sqlite.close();
  }
});

for (const unlisted of [false, true])
  test(`ledger and formalize share in-flight queue pages at one ${unlisted ? "unlisted" : "listed"} cut`, async () => {
    const f = fixture();
    let release = () => {};
    try {
      if (unlisted) f.sqlite.exec("UPDATE problems SET unlisted=1");
      const calls: { after?: string; through?: number; includeUnlisted?: boolean }[] = [];
      const after = "2026-09-01T00:00:00.000Z|EV-1";
      let pause = false;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.dependencies.loadQueue = async (_db, query, snapshot) => {
        assert.ok(snapshot);
        calls.push({
          after: query.after,
          through: snapshot?.through,
          includeUnlisted: snapshot?.includeUnlisted,
        });
        if (pause && query.after === undefined) await gate;
        const result = page(query.problem, [
          item(query.problem, {
            claim_id: query.after === undefined ? "C-1" : "C-2",
            cursor: snapshot.through,
          }),
        ]);
        return query.after === undefined
          ? { ...result, next_after: after, omitted: [{ reason: "page_limit", count: 1 }] }
          : result;
      };
      // The same canonical selectors without shared pages make four source
      // reads. This baseline also captures the complete response for parity.
      const serial = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
      const formalized = await selectFormalizeMove(f.db, "P-DEMO", 10, {
        load: (db, problem, through, after) =>
          f.dependencies.loadQueue(
            db,
            { problem, ...(after === undefined ? {} : { after }) },
            { problemId: problem, through, ...(unlisted ? { includeUnlisted: true } : {}) },
          ),
        template: () => getMoveTemplate("formalize"),
      });
      assert.deepEqual(formalized, { move: null, degraded: false });
      assert.equal(calls.length, 4, "two bounded pages were previously read by each selector");
      calls.length = 0;
      pause = true;
      let formalizeStarted = false;
      const provider = new LedgerMovesProvider({
        ...f.dependencies,
        formalize: {
          load: (...args) => {
            formalizeStarted = true;
            return selectFormalizeMove(...args);
          },
        },
      });
      const pending = provider.nextMoves(next(f.db));
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.equal(
        formalizeStarted,
        true,
        "formalize can start while ledger awaits its first page",
      );
      assert.equal(calls.length, 1, "an in-flight page is shared, not just a completed result");
      release();
      const result = await pending;
      assert.deepEqual(result, serial);
      assert.deepEqual(
        calls,
        [undefined, after].map((after) => ({
          after,
          through: 10,
          includeUnlisted: unlisted ? true : undefined,
        })),
      );
      f.sqlite.exec("UPDATE problems SET public_seq=20");
      const refreshed = await provider.nextMoves(next(f.db));
      assert.equal(refreshed.capturedCursor, 20);
      assert.equal(refreshed.degraded, false);
      assert.equal(calls.length, 4, "a new request obtains a fresh snapshot");
      assert.ok(calls.slice(2).every((call) => call.through === 20));
    } finally {
      release();
      f.sqlite.close();
    }
  });

for (const partial of [false, true])
  test(`a shared queue failure preserves ${partial ? "independent partial work" : "required-source refusal"}`, async () => {
    const f = fixture();
    try {
      let reads = 0,
        formalizeFinished = false;
      const result = await new LedgerMovesProvider({
        ...f.dependencies,
        loadQueue: async () => {
          reads++;
          throw new Error("PRIVATE-QUEUE-FAILURE");
        },
        formalize: {
          load: async (...args) => {
            const result = await selectFormalizeMove(...args);
            formalizeFinished = true;
            return result;
          },
        },
        ...(partial
          ? {
              gaps: {
                load: async () => ({
                  move: {
                    move: "close-gap",
                    refs: ["P-DEMO", "G-1", "C-1@1"],
                    why: "Independent gap",
                    contract: getMoveTemplate("close-gap"),
                  } as NextMoveCandidate,
                  degraded: false,
                }),
              },
            }
          : {}),
      }).nextMoves(next(f.db));
      assert.equal(reads, 1, "failed pages are not retried by a competing selector");
      assert.equal(formalizeFinished, true, "all started reads settle before the response");
      assert.equal(result.primaryMove?.move ?? null, partial ? "close-gap" : null);
      assert.equal(result.degradedReason, partial ? "MOVES_PARTIAL" : "MOVES_UNAVAILABLE");
      assert.ok(!JSON.stringify(result).includes("PRIVATE-QUEUE-FAILURE"));
    } finally {
      f.sqlite.close();
    }
  });
for (const mode of ["open", "approval-required", "invite-only", "archived-read-only"] as const)
  for (const authority of ["outsider", "owner", "steward"] as const)
    test(`nonmember ${authority} receives truthful session admission on ${mode}`, async () => {
      const f = fixture();
      try {
        f.sqlite.exec("UPDATE problem_memberships SET fellow_id='F-OTHER'");
        f.sqlite
          .query("UPDATE problems SET admission_mode = ?, sponsor_id = ?")
          .run(mode, authority === "owner" ? credential.sponsorId : "SP-OWNER");
        if (authority === "steward")
          f.sqlite
            .query("INSERT INTO problem_stewards VALUES ('P-DEMO', ?)")
            .run(credential.sponsorId);
        const result = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
        assert.equal(result.degraded, false);
        assert.equal(
          result.effectivePermissions?.session_open,
          mode !== "archived-read-only" && (mode === "open" || authority !== "outsider"),
        );
        for (const operation of ["workshop_push", "promote", "evidence", "dead_end", "review"])
          assert.equal(result.effectivePermissions?.[operation], false);
        assert.equal(result.primaryMove, null);
        assert.deepEqual(result.alternatives, []);
        assert.equal(f.queueReads(), 0);
      } finally {
        f.sqlite.close();
      }
    });

test("a nonmember cannot spend an exhausted credential grant by opening a new problem", async () => {
  const f = fixture();
  try {
    f.sqlite.exec(`UPDATE problem_memberships SET fellow_id='F-OTHER';
      INSERT INTO events (writer_credential_id, problem_id) VALUES ('FC-READER','P-OTHER')`);
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(
      next(f.db, { ...credential, grantedResources: { eventBudget: 1 } }),
    );
    assert.equal(result.degraded, false);
    assert.equal(result.effectivePermissions?.session_open, false);
    assert.equal(f.queueReads(), 0);
    assert.ok(
      f.calls.some((call) => call.effect === "session.open" && call.usage.eventsRecorded === 1),
      "new admission uses the credential's actual committed usage",
    );
  } finally {
    f.sqlite.close();
  }
});

test("archiving a member's workspace preserves private drafting without scientific moves", async () => {
  const f = fixture();
  try {
    f.sqlite.exec("UPDATE problems SET admission_mode='archived-read-only'");
    const provider = new LedgerMovesProvider(f.dependencies);
    const result = await provider.nextMoves({ ...next(f.db), capturedCursor: 10 });
    assert.equal(result.degraded, false);
    assert.equal(result.capturedCursor, 10);
    assert.equal(result.primaryMove, null);
    assert.deepEqual(result.alternatives, []);
    assert.deepEqual(result.effectivePermissions, {
      read: true,
      session_open: false,
      workshop_push: true,
      promote: false,
      evidence: false,
      dead_end: false,
      review: false,
    });
    const triage = await provider.triageMove({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: [assignment("P-DEMO")],
    });
    assert.equal(triage.move, null);
    assert.equal(triage.degraded, false);
    assert.equal(f.queueReads(), 0, "read-only work does not enter scientific move selection");
    f.sqlite.exec(
      "INSERT INTO events (writer_credential_id, problem_id) VALUES ('FC-READER','P-OTHER')",
    );
    const exhausted = await provider.nextMoves(
      next(f.db, { ...credential, grantedResources: { eventBudget: 1 } }),
    );
    assert.equal(exhausted.effectivePermissions?.workshop_push, false);
    assert.equal(f.queueReads(), 0);
  } finally {
    f.sqlite.close();
  }
});

test("triage chooses higher-consequence eligible work across assigned problems", async () => {
  const f = fixture(["P-AAA", "P-BBB"]);
  try {
    f.dependencies.loadQueue = async (_db, query) =>
      page(query.problem, [
        item(query.problem, { direct_dependents: query.problem === "P-BBB" ? 10 : 0 }),
      ]);
    const result = await new LedgerMovesProvider(f.dependencies).triageMove({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: [assignment("P-AAA"), assignment("P-BBB")],
    });
    assert.deepEqual(result.move?.refs, ["P-BBB", "C-1@1"]);
    assert.equal(result.degraded, false);
  } finally {
    f.sqlite.close();
  }
});
test("historical memberships do not starve working assignments out of triage", async () => {
  const names = ["P-ARCHIVED", "P-DRAFT", "P-LEFT", "P-RESOLVED", "P-RETIRED", "P-WORK"];
  const f = fixture(names);
  try {
    f.sqlite.exec(`
      UPDATE problems SET admission_mode = 'archived-read-only' WHERE id = 'P-ARCHIVED';
      UPDATE problems SET status = 'private-draft' WHERE id = 'P-DRAFT';
      UPDATE problems SET status = 'resolved' WHERE id = 'P-RESOLVED';
      UPDATE problems SET status = 'retired' WHERE id = 'P-RETIRED';
      DELETE FROM problem_memberships WHERE problem_id = 'P-LEFT';
      UPDATE problems SET status = 'dormant', unlisted = 1 WHERE id = 'P-WORK';
    `);
    const result = await new LedgerMovesProvider(f.dependencies).triageMove({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: names.map(assignment),
    });
    assert.deepEqual(result.move?.refs, ["P-WORK", "C-1@1"]);
    assert.equal(result.degraded, false);
    assert.equal(f.queueReads(), 1);
  } finally {
    f.sqlite.close();
  }
});
test("triage has deterministic capped scope and at most two concurrent queue loads", async () => {
  const names = ["P-AAA", "P-BBB", "P-CCC", "P-DDD", "P-EEE", "P-FFF"];
  const f = fixture(names);
  try {
    let active = 0;
    let peak = 0;
    const seen: string[] = [];
    f.dependencies.loadQueue = async (_db, query) => {
      seen.push(query.problem);
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((resolve) => setTimeout(resolve, query.problem === "P-AAA" ? 10 : 1));
      active -= 1;
      return page(query.problem);
    };
    const provider = new LedgerMovesProvider(f.dependencies);
    const req = {
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: names.slice().reverse().map(assignment),
    };
    const result = await provider.triageMove(req);
    assert.equal(seen.length, TRIAGE_MAX_PROBLEMS);
    assert.equal(peak, TRIAGE_CONCURRENCY);
    assert.deepEqual([...seen].sort(), names.slice(0, TRIAGE_MAX_PROBLEMS));
    assert.equal(result.degradedReason, "MOVES_PARTIAL");
    assert.deepEqual(
      (await provider.triageMove({ ...req, assignments: names.map(assignment) })).move,
      result.move,
    );
  } finally {
    f.sqlite.close();
  }
});
test("triage filters problem-bound credentials before considering other assignments", async () => {
  const f = fixture(["P-AAA", "P-BBB"]);
  try {
    const seen: string[] = [];
    f.dependencies.loadQueue = async (_db, query) => {
      seen.push(query.problem);
      return page(query.problem);
    };
    const binding = { ...credential, grantedResources: { problemBinding: "P-BBB" } };
    const result = await new LedgerMovesProvider(f.dependencies).triageMove({
      db: f.db,
      credential: binding,
      fellowId: binding.fellowId,
      assignments: [assignment("P-AAA"), assignment("P-BBB")],
    });
    assert.deepEqual(seen, ["P-BBB"]);
    assert.deepEqual(result.move?.refs, ["P-BBB", "C-1@1"]);
  } finally {
    f.sqlite.close();
  }
});
test("one failed problem does not discard another problem's verified move", async () => {
  const f = fixture(["P-AAA", "P-BBB"]);
  try {
    f.dependencies.loadQueue = async (_db, query) => {
      if (query.problem === "P-AAA") throw new Error("PRIVATE");
      return page(query.problem);
    };
    const result = await new LedgerMovesProvider(f.dependencies).triageMove({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: [assignment("P-AAA"), assignment("P-BBB")],
    });
    assert.deepEqual(result.move?.refs, ["P-BBB", "C-1@1"]);
    assert.equal(result.degradedReason, "MOVES_PARTIAL");
    assert.ok(!JSON.stringify(result).includes("PRIVATE"));
  } finally {
    f.sqlite.close();
  }
});
test("no assignments performs no SQL and does not pretend the engine is uninstalled", async () => {
  const f = fixture();
  try {
    const result = await new LedgerMovesProvider(f.dependencies).triageMove({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: [],
    });
    assert.equal(result.degraded, false);
    assert.equal(result.move, null);
    assert.equal(f.reads(), 0);
  } finally {
    f.sqlite.close();
  }
});

test("an empty active board gives a workshop-first claim move without scanning the review queue", async () => {
  const f = fixture();
  try {
    seedFirstClaimAdmission(f.sqlite, "P-DEMO");
    f.sqlite.exec("UPDATE problems SET public_seq=1");
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
    assert.equal(result.primaryMove?.move, "state-claim");
    assert.equal(f.queueReads(), 0);
    assert.deepEqual(result.primaryMove?.refs, ["P-DEMO"]);
    assert.match(JSON.stringify(result.primaryMove?.contract), /workshop_first/);
    assert.match(JSON.stringify(result.primaryMove?.contract), /captured_cursor":1/);
    assert.match(JSON.stringify(result.primaryMove?.contract), /statements\/1.md\?through=1/);
  } finally {
    f.sqlite.close();
  }
});
for (const invalidation of [
  "UPDATE event_content SET redacted_at='2026-09-08'",
  "UPDATE event_content SET payload_json='{}'",
  "UPDATE problems SET current_statement_version=2",
  "INSERT INTO content_controls VALUES ('P-DEMO','#1','hidden',1)",
]) {
  test(`a first claim requires an available current statement: ${invalidation}`, async () => {
    const f = fixture();
    try {
      seedFirstClaimAdmission(f.sqlite, "P-DEMO");
      f.sqlite.exec("UPDATE problems SET public_seq=1");
      f.sqlite.exec(invalidation);
      const result = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
      assert.equal(result.primaryMove, null);
      assert.deepEqual(result.alternatives, []);
      assert.equal(result.degradedReason, "MOVES_PARTIAL");
      assert.equal(f.queueReads(), 0);
    } finally {
      f.sqlite.close();
    }
  });
}
test("an old published claim, even without its content, prevents inventing an empty board", async () => {
  const f = fixture();
  try {
    let queried = false;
    f.dependencies.loadQueue = async () => {
      queried = true;
      return page("P-DEMO", []);
    };
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
    assert.equal(result.primaryMove, null);
    assert.equal(queried, true);
  } finally {
    f.sqlite.close();
  }
});
test("an observer cannot receive the first-claim promotion move", async () => {
  const f = fixture();
  try {
    f.sqlite.exec(
      "UPDATE problems SET public_seq=0; UPDATE problem_memberships SET role='observer'",
    );
    f.dependencies.loadQueue = async () => page("P-DEMO", []);
    const result = await new LedgerMovesProvider(f.dependencies).nextMoves(next(f.db));
    assert.equal(result.primaryMove, null);
    assert.equal(result.effectivePermissions?.promote, false);
  } finally {
    f.sqlite.close();
  }
});

test("next and triage select statement review for review-only observers while the claims board is locked", async () => {
  const f = fixture();
  try {
    f.sqlite.exec("UPDATE problems SET status='sharpening',public_seq=0");
    f.sqlite.exec("UPDATE problem_memberships SET role='observer'");
    const reviewCredential = {
      ...credential,
      grantedScopes: ["review"],
    } as FellowCredentialBinding;
    let selections = 0;
    const provider = new LedgerMovesProvider({
      ...f.dependencies,
      sharpen: {
        async load(_db, problem, cursor, viewer) {
          selections++;
          assert.equal(viewer?.fellowId, credential.fellowId);
          assert.equal(viewer?.sponsorId, credential.sponsorId);
          return {
            move: {
              move: "sharpen-statement",
              why: "Inspect the exact current formulation before deciding a verdict.",
              refs: [problem, "S@1"],
              contract: {
                ...getMoveTemplate("sharpen-statement"),
                preparation: { problem_id: problem, captured_cursor: cursor },
              },
            },
            degraded: false,
          };
        },
      },
    });
    const result = await provider.nextMoves(next(f.db, reviewCredential));
    assert.equal(result.primaryMove?.move, "sharpen-statement");
    assert.equal(result.effectivePermissions?.review, true);
    assert.equal(result.effectivePermissions?.promote, false);
    assert.deepEqual(result.alternatives, []);
    assert.equal(f.queueReads(), 0);
    const triage = await provider.triageMove({
      db: f.db,
      credential: reviewCredential,
      fellowId: reviewCredential.fellowId,
      assignments: [assignment("P-DEMO")],
    });
    assert.equal(triage.move?.move, "sharpen-statement");
    const denied = await provider.nextMoves(next(f.db, { ...reviewCredential, grantedScopes: [] }));
    assert.equal(denied.primaryMove, null);
    assert.equal(selections, 3);
  } finally {
    f.sqlite.close();
  }
});
test("triage selects a first claim when assigned boards have no existing review need", async () => {
  const f = fixture(["P-AAA", "P-BBB"]);
  try {
    seedFirstClaimAdmission(f.sqlite, "P-AAA");
    seedFirstClaimAdmission(f.sqlite, "P-BBB");
    f.sqlite.exec("UPDATE problems SET public_seq=1");
    const result = await new LedgerMovesProvider(f.dependencies).triageMove({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: [assignment("P-BBB"), assignment("P-AAA")],
    });
    assert.equal(result.move?.move, "state-claim");
    assert.deepEqual(result.move?.refs, ["P-AAA"]);
    assert.equal(f.queueReads(), 0);
  } finally {
    f.sqlite.close();
  }
});
test("triage prioritizes an existing independent check over opening another board", async () => {
  const f = fixture(["P-AAA", "P-BBB"]);
  try {
    seedFirstClaimAdmission(f.sqlite, "P-AAA");
    f.sqlite.exec("UPDATE problems SET public_seq=1 WHERE id='P-AAA'");
    const result = await new LedgerMovesProvider(f.dependencies).triageMove({
      db: f.db,
      credential,
      fellowId: credential.fellowId,
      assignments: [assignment("P-AAA"), assignment("P-BBB")],
    });
    assert.equal(result.move?.move, "review");
    assert.deepEqual(result.move?.refs, ["P-BBB", "C-1@1"]);
  } finally {
    f.sqlite.close();
  }
});
