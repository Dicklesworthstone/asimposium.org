import { expect, test } from "bun:test";
import type { ClaimDependencyPin } from "@asimposium/contracts";
import type { KraterAtomicSettlement } from "../../src/krater/krater.ts";
import type { ClaimDependencyAncestryNode } from "../../src/ledger/claim-dependency-preflight.ts";
import {
  type PendingClaimDependency,
  PendingClaimDependencyError,
  preparePendingClaimDependencies,
  resolvePendingClaimDependencies,
} from "../../src/sessions/pending-claim-dependencies.ts";
import { sha256Hex } from "../../src/split/policy.ts";

const digest = `sha256:${"a".repeat(64)}`;
const hash = "b".repeat(64);
const node = (id: number, bytes = 120): ClaimDependencyAncestryNode => ({
  eventId: `E-${id}`,
  claimId: `C-${id}`,
  version: 1,
  payloadDigest: hash,
  sourceBytes: bytes,
});
const pin = (id: number): ClaimDependencyPin => ({
  claim_id: `C-${id}`,
  version: 1,
  content_digest: digest,
  event_id: `E-${id}`,
  payload_digest: hash,
});
const pending = (
  eventId: string,
  ancestry: readonly ClaimDependencyAncestryNode[] = [],
  revision?: { claimId: string; version: number },
): PendingClaimDependency => ({
  eventId,
  contentDigest: digest,
  version: 1,
  sourceBytes: 160,
  ancestry,
  ...revision,
});
const plan = (
  references: string[],
  claims: ReadonlyMap<string, PendingClaimDependency>,
  ancestry: readonly ClaimDependencyAncestryNode[] = [],
  publishedPins: ClaimDependencyPin[] = [],
  revisedClaimId?: string,
) =>
  preparePendingClaimDependencies({
    references,
    pendingClaims: claims,
    publishedAncestry: ancestry,
    publishedPins,
    revisedClaimId,
  });

async function settlement(
  claim: PendingClaimDependency,
  sequence: number,
  dependsOn: ClaimDependencyPin[] = [],
): Promise<KraterAtomicSettlement> {
  const claimId = claim.claimId ?? `C-${sequence}`;
  const payloadJson = JSON.stringify({
    claim_id: claimId,
    kind: "definition",
    statement: "A finite sum; tmp:lemma remains authored prose.",
    dependency_pins: dependsOn,
    caused_by: dependsOn.map((dependency) => ({
      event_id: dependency.event_id,
      seq: sequence - 1,
    })),
  });
  return {
    sequence,
    claimId,
    eventId: claim.eventId,
    event: {
      type: claim.version === 1 ? "claim.created" : "claim.revised",
      objectId: claimId,
      objectVersion: claim.version,
      payloadJson,
      payloadSha256: await sha256Hex(payloadJson),
      contentDigest: digest,
      createdAt: "2026-12-14T12:00:00Z",
      fellowId: "F-1",
      sponsorId: "SP-1",
    },
  };
}

test("a pending chain retains direct premises and deduplicates shared ancestry", async () => {
  const lemma = pending("E-lemma", [node(1)]);
  const theoremPlan = plan(["tmp:lemma"], new Map([["tmp:lemma", lemma]]));
  const theorem = pending("E-theorem", theoremPlan.ancestry);
  const joinPlan = plan(
    ["tmp:theorem", "tmp:lemma"],
    new Map([
      ["tmp:lemma", lemma],
      ["tmp:theorem", theorem],
    ]),
  );
  expect(joinPlan.ancestry).toHaveLength(3);
  const first = await settlement(lemma, 10, [pin(1)]);
  const lemmaPins = resolvePendingClaimDependencies(theoremPlan, [first]);
  const second = await settlement(theorem, 11, lemmaPins);
  const pins = resolvePendingClaimDependencies(joinPlan, [first, second]);
  expect(pins.map((entry) => entry.claim_id)).toEqual(["C-11", "C-10"]);
  expect(pins[0]?.payload_digest).toBe(second.event?.payloadSha256);
  expect(first.event?.payloadJson).toContain("tmp:lemma remains authored prose");
});

test("a CAS retry recomputes sequence identities and exact envelope hashes", async () => {
  const lemma = pending("E-lemma");
  const prepared = plan(["tmp:lemma"], new Map([["tmp:lemma", lemma]]));
  const first = resolvePendingClaimDependencies(prepared, [await settlement(lemma, 10)]);
  const retried = resolvePendingClaimDependencies(prepared, [await settlement(lemma, 12)]);
  expect(first[0]?.claim_id).toBe("C-10");
  expect(retried[0]?.claim_id).toBe("C-12");
  expect(first[0]?.event_id).toBe(retried[0]?.event_id);
  expect(first[0]?.payload_digest).not.toBe(retried[0]?.payload_digest);
  expect(first[0]?.content_digest).toBe(retried[0]?.content_digest);
});

test("saved workshop and raw temp aliases resolve the same exact pending publication", async () => {
  const parent = pending("E-parent");
  const reference = "workshop:W-abcdefghijklmnopqrstuvwxyz@3";
  const claims = new Map([
    ["tmp:parent", parent],
    [reference, parent],
  ]);
  const preceding = [await settlement(parent, 14)];
  expect(resolvePendingClaimDependencies(plan([reference], claims), preceding)).toEqual(
    resolvePendingClaimDependencies(plan(["tmp:parent"], claims), preceding),
  );
  expect(() => plan([reference, "tmp:parent"], claims)).toThrow(
    new PendingClaimDependencyError("duplicate"),
  );
  expect(() => plan([reference], new Map([["tmp:parent", parent]]))).toThrow(
    new PendingClaimDependencyError("unavailable"),
  );
});

test("revision parents pin the resulting version and can remove historical premises", async () => {
  const revised = pending("E-revised", [], { claimId: "C-2", version: 2 });
  const prepared = plan(
    ["workshop:W-parent@3"],
    new Map([["workshop:W-parent@3", revised]]),
    [],
    [],
    "C-1",
  );
  expect(prepared.ancestry.map((source) => source.claimId)).toEqual(["C-2"]);
  const settled = await settlement(revised, 20);
  if (settled.event === undefined) throw new Error("expected settled event");
  expect(resolvePendingClaimDependencies(prepared, [settled])).toEqual([
    {
      claim_id: "C-2",
      version: 2,
      content_digest: digest,
      event_id: "E-revised",
      payload_digest: settled.event.payloadSha256,
    },
  ]);
});

test("a revised claim cannot reach its own identity through a new pending premise", () => {
  const parent = pending("E-parent", [node(1)]);
  expect(() => plan(["tmp:parent"], new Map([["tmp:parent", parent]]), [], [], "C-1")).toThrow(
    new PendingClaimDependencyError("cycle"),
  );
});

test("exact references deduplicate but different aliases cannot name one direct premise twice", () => {
  const parent = pending("E-parent");
  const claims = new Map([
    ["tmp:parent", parent],
    ["tmp:alias", parent],
  ]);
  expect(plan(["tmp:parent", "tmp:parent"], claims).direct).toHaveLength(1);
  expect(() => plan(["tmp:parent", "tmp:alias"], claims)).toThrow(
    new PendingClaimDependencyError("duplicate"),
  );
  const revised = pending("E-revised", [], { claimId: "C-1", version: 2 });
  expect(() =>
    plan(["C-1", "tmp:revision"], new Map([["tmp:revision", revised]]), [node(1)], [pin(1)]),
  ).toThrow(new PendingClaimDependencyError("duplicate"));
});

test("published ancestry cannot retain an old version after an earlier pending revision", () => {
  const revised = pending("E-revised", [], { claimId: "C-1", version: 2 });
  const dependent = pending("E-parent", [node(1)]);
  expect(() =>
    plan(
      ["tmp:parent"],
      new Map([
        ["tmp:parent", dependent],
        ["tmp:revision", revised],
      ]),
    ),
  ).toThrow(new PendingClaimDependencyError("unavailable"));
});

test("published direct pins stay exact when unrelated events precede them", async () => {
  const prepared = plan(["C-1"], new Map(), [node(1)], [pin(1)]);
  expect(
    resolvePendingClaimDependencies(prepared, [await settlement(pending("E-other"), 20)]),
  ).toEqual([pin(1)]);
});

test("a pending root and published ancestry share the existing 64-node budget", () => {
  const root = pending(
    "E-parent",
    Array.from({ length: 62 }, (_, i) => node(i + 1)),
  );
  expect(plan(["tmp:parent"], new Map([["tmp:parent", root]])).ancestry).toHaveLength(63);
  expect(() =>
    plan(
      ["tmp:parent"],
      new Map([["tmp:parent", { ...root, ancestry: [...root.ancestry, node(63)] }]]),
    ),
  ).toThrow(new PendingClaimDependencyError("budget"));
});

test("merged source bytes remain bounded and shared ancestors count only once", () => {
  const ancestry = [node(1, 65536), node(2, 65536), node(3, 65536), node(4, 65000)];
  const first = pending("E-first", ancestry);
  const second = pending("E-second", ancestry);
  expect(
    plan(
      ["tmp:first", "tmp:second"],
      new Map([
        ["tmp:first", first],
        ["tmp:second", second],
      ]),
    ).ancestry,
  ).toHaveLength(6);
  expect(() =>
    plan(["tmp:first"], new Map([["tmp:first", { ...first, sourceBytes: 600 }]])),
  ).toThrow(new PendingClaimDependencyError("budget"));
});

test("the resolver checks actual source growth after pins and causes are resolved", async () => {
  const parent = pending("E-parent");
  const prepared = plan(["tmp:parent"], new Map([["tmp:parent", parent]]));
  const source = await settlement(parent, 10);
  const larger = { ...source, event: { ...source.event!, payloadJson: "x".repeat(65537) } };
  expect(() => resolvePendingClaimDependencies(prepared, [larger])).toThrow(
    new PendingClaimDependencyError("budget"),
  );
});

test("missing, changed-version and changed-content pending settlements refuse", async () => {
  const parent = pending("E-parent");
  const prepared = plan(["tmp:parent"], new Map([["tmp:parent", parent]]));
  const source = await settlement(parent, 10);
  for (const preceding of [
    [],
    [{ ...source, event: { ...source.event!, objectVersion: 2 } }],
    [{ ...source, event: { ...source.event!, contentDigest: `sha256:${"c".repeat(64)}` } }],
  ]) {
    expect(() => resolvePendingClaimDependencies(prepared, preceding)).toThrow(
      new PendingClaimDependencyError("unavailable"),
    );
  }
  expect(() => plan(["tmp:missing"], new Map())).toThrow(
    new PendingClaimDependencyError("unavailable"),
  );
});
