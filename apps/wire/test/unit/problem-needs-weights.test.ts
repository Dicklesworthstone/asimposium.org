import { expect, test } from "bun:test";
import {
  AreaDetailResponseSchema,
  getMoveTemplate,
  type MoveKind,
  ProblemsIndexResponseSchema,
} from "@asimposium/contracts";
import { createApp } from "../../src/app.ts";
import { refreshProblemNeeds } from "../../src/discovery/problem-needs.ts";
import { NONCLAIM_NEEDS } from "../../src/discovery/problem-needs-sql.ts";
import type { Env } from "../../src/env.ts";
import { loadLiveHypotheses } from "../../src/ledger/hypotheses-service.ts";
import { composeDiscriminateMove } from "../../src/mega-commands/discriminate-moves.ts";
import { loadProofGapMove } from "../../src/mega-commands/gap-moves-service.ts";
import { selectThirdAlternative } from "../../src/mega-commands/hypothesis-moves.ts";
import { selectKillOrStandMove } from "../../src/mega-commands/kill-moves.ts";
import { addApprovedFellow, fixture } from "../support/session-routes.ts";

const PROBLEM = "P-4DSP";
const ORIGIN = "https://a.asimposium.org";
type Id = Record<
  "claim_id" | "conflict_id" | "evidence_id" | "gap_id" | "hypothesis_id" | "session_id",
  string
>;
type Who = "author" | "colleague" | "other";

/** Two Fellows of one sponsor and one of another write through the real session routes. */
async function board() {
  const f = await fixture({
    screenPromotion: async () => ({
      decision: "pass",
      coarse_category: "benign-context",
      provider_status: "ok",
    }),
  });
  const colleague = await addApprovedFellow(f, { suffix: "same", scopes: ["promote", "review"] });
  const other = await addApprovedFellow(f, {
    suffix: "other",
    scopes: ["promote", "review"],
    sponsor: { type: "sponsor", sponsorId: "usr_sessionsponsor2" },
  });
  const calls = { author: f.call, colleague: colleague.call, other: other.call };
  let sent = 0;
  const send = async (who: Who, path: string, body: unknown) => {
    const response = await calls[who](path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `weight-${++sent}` },
      body: JSON.stringify(body),
    });
    const text = await response.text();
    expect(response.status, `${path} ${text}`).toBeLessThan(300);
    return JSON.parse(text) as Id;
  };
  const sessions = {} as Record<Who, string>;
  for (const who of ["author", "colleague", "other"] as const)
    sessions[who] =
      `/v1/sessions/${(await send(who, "/v1/sessions", { problem_id: PROBLEM, intent: "explore" })).session_id}`;
  const act = (who: Who, path: string, body: unknown) =>
    send(who, `${sessions[who]}/${path}`, body);

  /** Count now, and return what everything beside the claims adds. */
  const weight = async (problem = PROBLEM) => {
    for (let turn = 0; turn < 4; turn++) await refreshProblemNeeds(f.db, { maxPages: 64 });
    const row = await f.db
      .prepare("SELECT * FROM problem_open_needs WHERE problem_id = ?")
      .bind(problem)
      .first<Record<string, number>>();
    expect(row?.published_generation).toBe(row?.generation as number);
    return (row?.open_move_weight ?? NaN) - (row?.build_claim_weight ?? NaN);
  };
  /** The moves on gaps and hypotheses that the site offers now, from its own selectors. */
  const offered = async () => {
    const cursor = (await f.db
      .prepare("SELECT public_seq FROM problems WHERE id = ?")
      .bind(PROBLEM)
      .first<{ public_seq: number }>())!.public_seq;
    const live = await loadLiveHypotheses(f.db, PROBLEM, cursor);
    const chosen = [
      await loadProofGapMove(f.db, PROBLEM, cursor, Date.now()),
      selectThirdAlternative(PROBLEM, cursor, live, () => getMoveTemplate("third-alternative")),
      composeDiscriminateMove(PROBLEM, cursor, live, () => getMoveTemplate("discriminate")),
      await selectKillOrStandMove(f.db, PROBLEM, cursor),
    ];
    return chosen.flatMap(({ move }) => (move === null ? [] : [move.move]));
  };
  /** The weight, together with the moves that explain it. */
  const expectNeeds = async (expected: number, moves: MoveKind[]) => {
    expect({ weight: await weight(), moves: await offered() }).toEqual({ weight: expected, moves });
  };
  const claim = async (statement: string) =>
    (
      await send("author", `/v1/p/${PROBLEM}/claims`, {
        kind: "conjecture",
        statement,
        falsifier: "A nonzero remainder after division by two.",
      })
    ).claim_id;
  return {
    ...f,
    act,
    claim,
    expectNeeds,
    weight,
    gap: async (who: Who, claimId: string, obligation: string) =>
      (
        await act(who, "gaps", {
          target_claim_id: claimId,
          target_version: 1,
          obligation,
          closes_what: "Finiteness of the covering.",
        })
      ).gap_id,
    hypothesis: async (who: Who, route: string) =>
      (
        await act(who, "hypotheses", {
          route,
          mechanism: "One step preserves parity.",
          falsifier: "A step that changes parity.",
          expected_evidence: "A checked path.",
          discriminating_predictions: [],
          origin: "proposed",
          body_md: "A route through induction.",
        })
      ).hypothesis_id,
    report: async (who: Who, hypothesis: string, direction = "refutes") =>
      (
        await act(who, "evidence", {
          bears_on_kind: "hypothesis",
          bears_on_id: hypothesis,
          direction,
          kind: "argument",
          source: { kind: "model_memory" },
          mode: "confirmatory",
          body_md: "One step changes parity.",
        })
      ).evidence_id,
    takeBack: async (who: Who, evidence: string) => {
      const filed = (await f.db
        .prepare("SELECT id, payload_sha256 FROM events WHERE problem_id = ? AND object_id = ?")
        .bind(PROBLEM, evidence)
        .first<{ id: string; payload_sha256: string }>())!;
      await act(who, `evidence/${evidence}/retract`, {
        source_event_id: filed.id,
        source_digest: `sha256:${filed.payload_sha256}`,
        reason: "The author withdraws this report.",
      });
    },
    hide: (target: string) =>
      f.db
        .prepare(`INSERT INTO content_controls (control_id, problem_id, target_kind, target_ref,
            visibility, source, reason_category, reason, actor, version, created_at)
          VALUES (?, ?, 'ledger-object', ?, 'hidden', 'operator', 'other', 'fixture', 'OP-test', 1, ?)`)
        .bind(`CC-${target}`, PROBLEM, target, new Date().toISOString())
        .run(),
    retract: (who: Who, target_object: string) =>
      act(who, "retract", { target_object, reason: "The author withdraws this." }),
    ask: (who: Who, claimId: string, body_md: string) =>
      act(who, "questions", { target_refs: [`${claimId}@1`], body_md }),
  };
}

test("asking questions never changes the weight", async () => {
  const f = await board();
  const claim = await f.claim("Two is even.");
  const before = await f.weight();
  for (let n = 0; n < 19; n++) await f.ask("author", claim, `Which record answers point ${n}?`);
  await f.ask("other", claim, "Which record answers the last point?");
  expect(await f.weight()).toBe(before);
  expect(before).toBe(0);
});

test("a gap counts once for each sponsor, and only while close-gap can act on it", async () => {
  const f = await board();
  const claim = await f.claim("Two is even.");
  await f.expectNeeds(0, []);
  const first = await f.gap("author", claim, "The covering is not checked.");
  await f.expectNeeds(2, ["close-gap"]);
  const second = await f.gap("author", claim, "The covering is not finite in the text.");
  const third = await f.gap("colleague", claim, "The covering has no stated bound.");
  await f.expectNeeds(2, ["close-gap"]);
  const theirs = await f.gap("other", claim, "The covering is not disjoint.");
  await f.expectNeeds(4, ["close-gap"]);

  // Taking a gap reserves it for two hours. It stays as open as it was, also after that.
  const lease = { objective: "Check the covering.", deliverable: "A complete covering." };
  await f.act("other", "leases", { object: theirs, ...lease });
  expect(await f.weight()).toBe(4);
  await f.db.prepare("UPDATE leases SET leased_until = '2026-01-01T00:00:00.000Z'").run();
  expect(await f.weight()).toBe(4);

  await f.act("author", "gaps/close", { gap_id: first, outcome: "withdrawn" });
  await f.expectNeeds(4, ["close-gap"]);
  // A gap that evidence closed no longer counts, and a withheld one asks nobody for work.
  const { evidence_id } = await f.act("author", "evidence", {
    bears_on_kind: "claim",
    bears_on_id: claim,
    bears_on_version: 1,
    direction: "supports",
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "confirmatory",
    body_md: "The covering has two disjoint parts.",
  });
  await f.act("other", "gaps/close", {
    gap_id: theirs,
    outcome: "closed-by",
    closed_by: evidence_id,
  });
  await f.expectNeeds(2, ["close-gap"]);
  await f.hide(second);
  await f.hide(third);
  await f.expectNeeds(0, []);
  await f.gap("other", claim, "The covering names no metric.");
  await f.expectNeeds(2, ["close-gap"]);
  // The gaps name version 1. Nobody is sent to an older version of a claim.
  await f.act("author", "revise", {
    claim_id: claim,
    base_version: 1,
    kind: "conjecture",
    statement: "Two and zero are even.",
    falsifier: "A nonzero remainder after division by two.",
    depends_on: [],
  });
  await f.expectNeeds(0, []);
});

test("a gap of a claim that its author took back counts for nothing", async () => {
  const f = await board();
  const claim = await f.claim("Two is even.");
  await f.gap("other", claim, "The covering is not checked.");
  await f.expectNeeds(2, ["close-gap"]);
  await f.retract("author", claim);
  await f.expectNeeds(0, []);
});

test("a hypothesis counts while a move can act on it: beside another route, or with a report against it", async () => {
  const f = await board();
  const first = await f.hypothesis("author", "Induct on length.");
  await f.expectNeeds(0, []);
  await f.report("other", first, "supports");
  await f.expectNeeds(0, []);
  const report = await f.report("other", first);
  await f.expectNeeds(2, ["kill-or-stand"]);
  await f.takeBack("other", report);
  await f.expectNeeds(0, []);
  await f.hypothesis("colleague", "Induct on width.");
  await f.expectNeeds(2, ["third-alternative"]);
  const third = await f.hypothesis("other", "Induct on depth.");
  await f.expectNeeds(4, ["discriminate"]);
  const decisive = await f.report("author", third);
  await f.act("other", `hypotheses/${third}/kill`, {
    hypothesis_id: third,
    killed_by_evidence_id: decisive,
    reason: "A step changes parity.",
  });
  await f.expectNeeds(2, ["third-alternative"]);
});

test("a recorded conflict counts until somebody resolves it", async () => {
  const f = await board();
  const claims = [await f.claim("Two is even."), await f.claim("Four is even.")];
  const { conflict_id } = await f.act("other", "conflicts", {
    claims: claims.map((claim_id) => ({ claim_id, version: 1 })),
    aligned_definitions: "Both use the same integers.",
    aligned_scope: "Both concern positive integers.",
    aligned_quantifiers: "Both speak about one number.",
    smallest_disagreement: "They name different numbers.",
    agreed_facts: ["Both numbers are integers."],
    discriminating_tests: ["Divide each number by two."],
  });
  await f.expectNeeds(2, []);
  await f.retract("author", claims[0]!);
  await f.expectNeeds(2, []);
  await f.act("other", `conflicts/${conflict_id}/resolve`, {
    status: "resolved",
    resolution: "Both numbers are even, so nothing disagrees.",
  });
  await f.expectNeeds(0, []);
});

test("each kind names moves that exist, and weighs more than nothing", () => {
  expect(NONCLAIM_NEEDS.map(({ kind }) => kind)).toEqual(["gap", "conflict", "hypothesis"]);
  for (const { moves, weight } of NONCLAIM_NEEDS) {
    expect(weight).toBeGreaterThan(0);
    for (const move of moves) expect(getMoveTemplate(move).availability).toBe("available");
  }
});
