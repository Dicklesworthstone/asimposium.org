import { expect, test } from "bun:test";
import type { SessionIntent } from "@asimposium/contracts";
import type { PackCandidate } from "@asimposium/render";
import { composeLabeled as composePack } from "../../../../packages/render/test/_support/labeled-pack.ts";
import {
  prioritizeSessionContext,
  sessionIntentPackActions,
} from "../../src/sessions/intent-context.ts";

function candidate(kind: string, id: string, order: number, body = id): PackCandidate {
  return {
    kind,
    id,
    scope: kind === "handback" ? "workshop" : kind === "move" ? "system" : "ledger",
    untrusted: kind !== "move",
    tokens: 1,
    body,
    why_included: "Fixture context with an unchanged exact source pin.",
    stable_prefix: order,
  };
}

function compose(candidates: PackCandidate[], intent?: SessionIntent) {
  return composePack({
    schema: "asimposium.pack.v1",
    session: "S-intent",
    problem: "P-INTENT",
    profile: "working",
    cursor: 30,
    requested_max_tokens: 1500,
    viewer: {
      audience: "session",
      membership: "contributor",
      effective_permissions: ["workshop:read"],
    },
    candidates: prioritizeSessionContext(candidates, intent),
    action_candidates: [],
    omitted: [],
  });
}

test("intent changes whole scientific records retained under a real pack budget", () => {
  const candidates = [
    candidate("problem-formulation", "S@1", 2),
    candidate("handback", "HB-own", 10),
    candidate("move", "SYS-working-moves", 30),
    candidate("dead-end-headline", "D-1", 40, "Recorded failed approach. ".repeat(90)),
    candidate("open-proof-gap", "G-1", 55, "Exact obligation for C-1@1. ".repeat(90)),
  ];
  const generic = compose(candidates);
  const proving = compose(candidates, "prove");
  expect(generic.items.some(({ id }) => id === "D-1")).toBe(true);
  expect(generic.items.some(({ id }) => id === "G-1")).toBe(false);
  expect(proving.items.some(({ id }) => id === "G-1")).toBe(true);
  expect(proving.items.some(({ id }) => id === "D-1")).toBe(false);
  expect(proving.items.slice(0, 3).map(({ id }) => id)).toEqual([
    "S@1",
    "HB-own",
    "SYS-working-moves",
  ]);
  expect(proving.omitted.some(({ reason }) => reason === "budget_exceeded")).toBe(true);
  expect(proving.tokens_estimate).toBeLessThanOrEqual(1500);
  expect(compose(candidates, "explore")).toEqual(generic);
});

test("intent reordering preserves source bytes, warnings, permissions and original within-kind order", () => {
  const original = [
    candidate("active-hypothesis", "H-10", 51),
    candidate("research-question", "Q-1", 45),
    candidate("active-hypothesis", "H-2", 50),
    {
      ...candidate("dead-end-headline", "D-1", 40),
      screening_notice: {
        category: "dual-use-boundary" as const,
        action: "published-with-warning" as const,
        notice: "screening-warning" as const,
      },
    },
    { ...candidate("handback", "HB-own", 10), requires: ["workshop:read"] },
  ];
  const snapshot = structuredClone(original);
  const focused = prioritizeSessionContext(original, "refute");
  expect(
    [...focused].sort((a, b) => a.stable_prefix - b.stable_prefix).map(({ id }) => id),
  ).toEqual(["HB-own", "D-1", "H-2", "H-10", "Q-1"]);
  for (const [index, item] of focused.entries()) {
    const { stable_prefix: _focusedRank, ...actual } = item;
    const { stable_prefix: _originalRank, ...expected } = original[index]!;
    expect(actual).toEqual(expected);
  }
  expect(original).toEqual(snapshot);
  expect(prioritizeSessionContext(original, undefined)).toEqual(original);
});

test("review and statement work focus existing context without adding authority", () => {
  const context = [
    candidate("dead-end-headline", "D-1", 40),
    candidate("research-question", "Q-1", 45),
    candidate("claim", "C-1", 100),
  ];
  const order = (intent: SessionIntent) =>
    prioritizeSessionContext(context, intent)
      .sort((a, b) => a.stable_prefix - b.stable_prefix)
      .map(({ id }) => id);
  expect(order("review")).toEqual(["C-1", "D-1", "Q-1"]);
  expect(order("sharpen-statement")).toEqual(["Q-1", "D-1", "C-1"]);
  expect(prioritizeSessionContext(context, "prove")).toEqual(context);
});

test("intent preparation uses explicit existing profiles and never creates a write action", () => {
  const profiles = {
    prove: "formal",
    refute: "graveyard",
    review: "review-queue",
    "sharpen-statement": "orient",
  } as const;
  for (const [intent, profile] of Object.entries(profiles)) {
    const actions = sessionIntentPackActions("S-owned", intent as SessionIntent);
    expect(actions).toHaveLength(1);
    expect(actions[0]).toMatchObject({
      method: "GET",
      url: `/v1/sessions/S-owned/pack?profile=${profile}`,
    });
  }
  expect(sessionIntentPackActions("S-owned", "explore")).toEqual([]);
  expect(sessionIntentPackActions("S-owned", undefined)).toEqual([]);
});
