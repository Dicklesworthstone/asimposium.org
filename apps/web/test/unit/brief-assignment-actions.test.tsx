import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import type {
  SaveProblemBriefRequest,
  SponsorFellowSummary,
  SponsorProblemBrief,
} from "@asimposium/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { canonicalBriefAssignment } from "../../lib/brief-enrollment";
import {
  openBriefAssignment,
  type PreparedBriefAssignment,
  sealApprovedFellowProof,
} from "../../lib/brief-assignment-recovery";
import { briefSponsor, privateBrief } from "../fixtures/problem-briefs";
import type { AssignmentState, ApprovedBriefHandoff } from "../../app/console/brief-assignment-card";

mock.module("server-only", () => ({}));

const OWNER = "d4".repeat(32);
const originalRecoveryKey = process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
const originalEnvelopeKey = process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX;
const identity = {
  enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
  proposal_id: "01JXYZ4K6Q0000000000000000",
  fellow_id: "F-BRIEF-NEW",
};
const pin = { briefId: privateBrief.id, version: privateBrief.version };
const unassigned = (): SponsorProblemBrief => ({ ...structuredClone(privateBrief), assigned_fellow_id: undefined });
const eligible = (): SponsorFellowSummary => ({
  fellow_id: identity.fellow_id, name: "brief-fellow", model: "test-model", harness: "test-harness",
  status: "active", granted_scopes: ["propose-problems"], granted_resources: {}, granted_at: Date.now(),
  credentials: [{
    credential_id: "cred-brief", profile: "bearer", issued_at: Date.now(),
    expires_at: Date.now() + 3_600_000, last_used_at: null, active: true,
  }],
});

let realStoa: typeof import("../../lib/stoa");
let realAuth: typeof import("../../auth");
let realNavigation: typeof import("next/navigation");
let realCache: typeof import("next/cache");
let actions: typeof import("../../app/console/brief-assignment-actions");
let component: typeof import("../../app/console/brief-assignment-card");
let editor: typeof import("../../app/console/problem-brief-editor");
let cards: typeof import("../../app/console/cards");
let sponsor: string | null;
let currentBrief: SponsorProblemBrief;
let fellows: SponsorFellowSummary[];
let failFellowRead = false;
let failBriefRead = false;
let cacheThrows = false;
let loseReplyOnce = false;
let mismatchedReceipt = false;
let briefReads = 0;
const saves: { readonly sponsorId: string; readonly body: string; readonly key: string }[] = [];
const receipts = new Map<string, { readonly body: string; readonly brief: SponsorProblemBrief }>();

beforeAll(async () => {
  realStoa = { ...(await import("../../lib/stoa")) };
  realAuth = { ...(await import("../../auth")) };
  realNavigation = { ...(await import("next/navigation")) };
  realCache = { ...(await import("next/cache")) };
  mock.module("@/auth", () => ({
    ...realAuth, auth: async () => sponsor === null ? null : { user: { id: sponsor } },
  }));
  mock.module("next/navigation", () => ({ ...realNavigation, useRouter: () => ({ refresh() {} }) }));
  mock.module("next/cache", () => ({
    ...realCache, revalidatePath() { if (cacheThrows) throw new Error("cache refresh failed"); },
  }));
  mock.module("@/lib/stoa", () => ({
    ...realStoa,
    stoaEnrollmentRecoveryOwner: async (id: string) => id === briefSponsor ? OWNER : "e5".repeat(32),
    stoaFellows: async () => failFellowRead
      ? { ok: false, reason: "unreachable" }
      : { ok: true, data: { fellows, next_cursor: null } },
    stoaProblemBriefs: async () => {
      briefReads += 1;
      return failBriefRead ? { ok: false, reason: "unreachable" }
        : { ok: true, data: { briefs: [currentBrief] } };
    },
    stoaSaveProblemBrief: async (sponsorId: string, request: SaveProblemBriefRequest, key: string) => {
      const body = JSON.stringify(request);
      saves.push({ sponsorId, body, key });
      const prior = receipts.get(key);
      if (prior !== undefined) {
        return prior.body === body ? { ok: true, data: prior.brief }
          : { ok: false, reason: "refused", status: 409, problemCode: "IDEMPOTENCY_CONFLICT" };
      }
      if (sponsorId !== currentBrief.sponsor_id || currentBrief.status !== "active" ||
        request.id !== currentBrief.id || request.expected_version !== currentBrief.version) {
        return { ok: false, reason: "refused", status: 409, problemCode: "BRIEF_VERSION_MISMATCH" };
      }
      const { expected_version, id, ...fields } = request;
      const receipt: SponsorProblemBrief = {
        ...currentBrief, ...fields, id: id!, version: expected_version! + 1,
      };
      currentBrief = structuredClone(receipt);
      receipts.set(key, { body, brief: structuredClone(receipt) });
      if (loseReplyOnce) {
        loseReplyOnce = false;
        return { ok: false, reason: "unreachable" };
      }
      return {
        ok: true,
        data: mismatchedReceipt ? { ...receipt, assigned_fellow_id: "F-WRONG" } : receipt,
      };
    },
  }));
  const specifier: string = "../../app/console/brief-assignment-actions.ts?brief-handoff-unit";
  actions = await import(specifier) as typeof import("../../app/console/brief-assignment-actions");
  component = await import("../../app/console/brief-assignment-card");
  editor = await import("../../app/console/problem-brief-editor");
  cards = await import("../../app/console/cards");
});

beforeEach(() => {
  process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX = "a1".repeat(32);
  process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX = "b2".repeat(32);
  sponsor = briefSponsor;
  currentBrief = unassigned();
  fellows = [eligible()];
  failFellowRead = false;
  failBriefRead = false;
  cacheThrows = false;
  loseReplyOnce = false;
  mismatchedReceipt = false;
  briefReads = 0;
  saves.length = 0;
  receipts.clear();
});

afterAll(() => {
  mock.module("@/lib/stoa", () => realStoa);
  mock.module("@/auth", () => realAuth);
  mock.module("next/navigation", () => realNavigation);
  mock.module("next/cache", () => realCache);
  if (originalRecoveryKey === undefined) delete process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX;
  else process.env.ENROLLMENT_RECOVERY_HMAC_KEY_HEX = originalRecoveryKey;
  if (originalEnvelopeKey === undefined) delete process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX;
  else process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX = originalEnvelopeKey;
});

async function approvalProof(): Promise<string> {
  return sealApprovedFellowProof(briefSponsor, identity, "console-approved-brief");
}

async function prepare(): Promise<PreparedBriefAssignment> {
  const result = await actions.prepareEnrolledBriefAssignment(OWNER, pin, await approvalProof());
  if (!result.ok) throw new Error(result.message);
  return result.prepared;
}

test("a sponsor without Fellows can open a saved brief's capable enrollment with visible grant review", () => {
  const html = renderToStaticMarkup(
    <editor.EditableProblemBrief sponsorId={briefSponsor} brief={unassigned()} fellows={[]}
      onCommitted={() => {}} />,
  );
  expect(html).toContain("Enroll a Fellow for this brief");
  expect(html).toContain("brief_version=4");
  expect(html).not.toContain("statement=");
  const mint = renderToStaticMarkup(
    <cards.MintCard configured recoveryOwner={OWNER} sourceBrief={pin}
      unusedLinks={{ readAt: 0, state: "absent" }} />,
  );
  expect(mint).toMatch(/checked=""[^>]*\/>Propose private-draft problems/);
  expect(mint).toContain("Approval creates the Fellow; a separate confirmation");
  expect(mint).toContain("Adopt assigned version 5 only");
  expect(mint).toContain("Approval alone does not assign");
  expect(mint).not.toContain(privateBrief.statement);
  expect(mint).not.toMatch(/checked=""[^>]*\/>Upload artifacts/);
  const ordinaryMint = renderToStaticMarkup(
    <cards.MintCard configured recoveryOwner={OWNER} unusedLinks={{ readAt: 0, state: "absent" }} />,
  );
  expect(ordinaryMint).toMatch(/checked=""[^>]*\/>Promote finished workshop objects/);
  expect(ordinaryMint).toMatch(/checked=""[^>]*\/>Submit reviews/);
  expect(ordinaryMint).not.toMatch(/checked=""[^>]*\/>Propose private-draft problems/);
  expect(ordinaryMint).not.toMatch(/checked=""[^>]*\/>Upload artifacts/);
  const assigned = renderToStaticMarkup(
    <editor.EditableProblemBrief sponsorId={briefSponsor} brief={privateBrief} fellows={[]}
      onCommitted={() => {}} />,
  );
  expect(assigned).not.toContain("Enroll a Fellow for this brief");
});

test("preparation is read-only and seals the complete server-owned original brief", async () => {
  const prepared = await prepare();
  expect(saves).toHaveLength(0);
  expect(briefReads).toBe(1);
  expect(prepared.pin).toEqual(pin);
  expect(prepared.fellow).toEqual(identity);
  const intent = await openBriefAssignment(briefSponsor, prepared.payload, prepared.key);
  expect(intent.request).toEqual(canonicalBriefAssignment(unassigned(), identity.fellow_id));
  expect(prepared.payload).not.toContain(privateBrief.statement);
});

test("a brief from before blank texts were refused points to its editor, not to an expired handoff", async () => {
  currentBrief = { ...unassigned(), falsifier: "   " };
  const result = await actions.prepareEnrolledBriefAssignment(OWNER, pin, await approvalProof());
  expect(result).toMatchObject({ ok: false, message: expect.stringContaining("use Edit brief") });
  expect(saves).toHaveLength(0);
});

test("missing or forged approval proof and account changes cannot prepare an assignment", async () => {
  for (const proof of ["", "forged", JSON.stringify(identity)]) {
    expect((await actions.prepareEnrolledBriefAssignment(OWNER, pin, proof)).ok).toBe(false);
  }
  const proof = await approvalProof();
  sponsor = "usr_other";
  expect((await actions.prepareEnrolledBriefAssignment(OWNER, pin, proof)).ok).toBe(false);
  sponsor = null;
  expect((await actions.prepareEnrolledBriefAssignment(OWNER, pin, proof)).ok).toBe(false);
  expect(saves).toHaveLength(0);
  expect(briefReads).toBe(0);
});

test("edited, assigned, withdrawn, adopted and foreign source briefs are never silently replaced", async () => {
  const proof = await approvalProof();
  for (const changed of [
    { ...unassigned(), version: 5 },
    { ...unassigned(), assigned_fellow_id: "F-OTHER" },
    { ...unassigned(), status: "withdrawn" as const },
    { ...unassigned(), status: "adopted" as const },
    { ...unassigned(), sponsor_id: "usr_other" },
  ]) {
    currentBrief = changed;
    const result = await actions.prepareEnrolledBriefAssignment(OWNER, pin, proof);
    expect(result.ok).toBe(false);
    expect(saves).toHaveLength(0);
  }
});

test("current active credential and unbound proposal authority are required, including after approval", async () => {
  const proof = await approvalProof();
  const base = eligible();
  for (const changed of [
    { ...base, credentials: [] },
    { ...base, credentials: base.credentials.map((credential) => ({ ...credential, active: false })) },
    { ...base, status: "paused" as const },
    { ...base, granted_scopes: ["review" as const] },
    { ...base, granted_resources: { problem_binding: "P-OTHER" } },
    { ...base, granted_resources: { fellow_grant_expires_at: Date.now() - 1 } },
  ]) {
    fellows = [changed];
    const result = await actions.prepareEnrolledBriefAssignment(OWNER, pin, proof);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("could not be verified");
  }
  expect(saves).toHaveLength(0);
});

test("unavailable reads do not assert a negative ownership or assignment fact", async () => {
  const proof = await approvalProof();
  failFellowRead = true;
  let result = await actions.prepareEnrolledBriefAssignment(OWNER, pin, proof);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.message).toContain("could not be verified");
  failFellowRead = false;
  failBriefRead = true;
  result = await actions.prepareEnrolledBriefAssignment(OWNER, pin, proof);
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.message).toContain("No assignment was sent");
  expect(saves).toHaveLength(0);
});

test("lost assignment delivery recovers the original body and key after the version advances", async () => {
  const prepared = await prepare();
  loseReplyOnce = true;
  expect((await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, true)).ok).toBe(false);
  expect(currentBrief.version).toBe(pin.version + 1);
  expect(currentBrief.assigned_fellow_id).toBe(identity.fellow_id);
  const result = await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, true);
  expect(result).toEqual({ ok: true, briefId: pin.briefId, version: pin.version + 1, fellowId: identity.fellow_id });
  expect(saves).toHaveLength(2);
  expect(saves[1]).toEqual(saves[0]);
  expect(briefReads).toBe(1);
  expect(currentBrief.famous_guardrail).toEqual(privateBrief.famous_guardrail);
});

test("an intervening edit or reassignment blocks a new write with the prepared source version", async () => {
  for (const assigned of [undefined, "F-OTHER"]) {
    currentBrief = unassigned();
    const prepared = await prepare();
    currentBrief = { ...currentBrief, version: 5, statement: "A later canonical edit", assigned_fellow_id: assigned };
    const result = await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, true);
    expect(result.ok).toBe(false);
    expect(currentBrief.statement).toBe("A later canonical edit");
    expect(currentBrief.assigned_fellow_id).toBe(assigned);
    expect(receipts.has(prepared.key)).toBe(false);
  }
});

test("sponsor switch, missing consent, changed key and revoked credentials send no assignment", async () => {
  const prepared = await prepare();
  expect((await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, false)).ok).toBe(false);
  expect((await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key + "-other", true)).ok).toBe(false);
  sponsor = "usr_other";
  expect((await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, true)).ok).toBe(false);
  sponsor = briefSponsor;
  fellows = [{ ...eligible(), credentials: [] }];
  expect((await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, true)).ok).toBe(false);
  expect(saves).toHaveLength(0);
});

test("a mismatched receipt stays unconfirmed and an unchanged retry can recover the authoritative receipt", async () => {
  const prepared = await prepare();
  mismatchedReceipt = true;
  const first = await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, true);
  expect(first.ok).toBe(false);
  if (!first.ok) expect(first.message).toContain("did not match");
  const recovered = await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, true);
  expect(recovered.ok).toBe(true);
  expect(saves[0]).toEqual(saves[1]);
});

test("confirmed assignment survives cache invalidation failure", async () => {
  const prepared = await prepare();
  cacheThrows = true;
  expect((await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, true)).ok).toBe(true);
});

test("ordinary long briefs work, while oversized complete requests refuse without truncation", async () => {
  currentBrief = { ...unassigned(), statement: "s".repeat(8_000), falsifier: "f".repeat(8_000), motivation: "m".repeat(8_000) };
  const prepared = await prepare();
  expect((await actions.assignEnrolledBrief(OWNER, prepared.payload, prepared.key, true)).ok).toBe(true);
  currentBrief = {
    ...unassigned(),
    famous_guardrail: {
      ...privateBrief.famous_guardrail!,
      authoritative_references: Array.from({ length: 80 }, () => "r".repeat(1_000)),
    },
  };
  const original = structuredClone(currentBrief);
  const result = await actions.prepareEnrolledBriefAssignment(OWNER, pin, await approvalProof());
  expect(result.ok).toBe(false);
  if (!result.ok) expect(result.message).toContain("64 KiB");
  expect(currentBrief).toEqual(original);
  expect(saves).toHaveLength(1);
});

test("client dispatch retains uncertainty on every later refusal and never replaces the preparation", async () => {
  const prepared = await prepare();
  const states: AssignmentState[] = [];
  let refreshed = false;
  await component.dispatchPreparedBriefAssignment({
    recoveryOwner: OWNER, prepared, remember: (state) => states.push(state),
    refresh: () => { refreshed = true; },
    send: async (_owner, payload, key) => {
      expect(states[0]).toEqual({ prepared, uncertain: true });
      expect(payload).toBe(prepared.payload);
      expect(key).toBe(prepared.key);
      throw new Error("lost delivery");
    },
  });
  const first = states.at(-1)!;
  expect(first.prepared).toBe(prepared);
  expect(first.uncertain).toBe(true);
  await component.dispatchPreparedBriefAssignment({
    recoveryOwner: OWNER, prepared: first.prepared!, remember: (state) => states.push(state),
    refresh: () => { refreshed = true; },
    send: async () => ({ ok: false, message: "The current credential was revoked." }),
  });
  expect(states.at(-1)?.prepared).toBe(prepared);
  expect(states.at(-1)?.uncertain).toBe(true);
  expect(refreshed).toBe(false);
});

test("client refresh errors cannot erase a confirmed receipt and foreign receipts remain uncertain", async () => {
  const prepared = await prepare();
  const states: AssignmentState[] = [];
  const receipt = { ok: true as const, briefId: pin.briefId, version: pin.version + 1, fellowId: identity.fellow_id };
  await component.dispatchPreparedBriefAssignment({
    recoveryOwner: OWNER, prepared, remember: (state) => states.push(state),
    refresh: () => { throw new Error("router refresh failed"); }, send: async () => receipt,
  });
  expect(states.at(-1)).toEqual({ outcome: receipt });
  await component.dispatchPreparedBriefAssignment({
    recoveryOwner: OWNER, prepared, remember: (state) => states.push(state),
    refresh: () => { throw new Error("must not refresh"); },
    send: async () => ({ ...receipt, fellowId: "F-OTHER" }),
  });
  expect(states.at(-1)?.uncertain).toBe(true);
  expect(states.at(-1)?.prepared).toBe(prepared);
});

test("an uncertain prepared token stays retryable even if later handoff props lose the approval proof", async () => {
  const prepared = await prepare();
  const handoff: ApprovedBriefHandoff = {
    enrollmentId: identity.enrollment_id, proposalId: identity.proposal_id, pin,
  };
  component.retainBriefAssignmentState(OWNER, handoff, { prepared, uncertain: true });
  const html = renderToStaticMarkup(<component.BriefAssignmentCard recoveryOwner={OWNER} handoff={handoff} />);
  expect(html).toContain("Retry the same assignment");
  expect(html).not.toContain("Review private brief assignment</button>");
  expect(html).toContain("a later error cannot");
  const switched = renderToStaticMarkup(
    <component.BriefAssignmentCard recoveryOwner={"f6".repeat(32)} handoff={handoff} />,
  );
  expect(switched).not.toContain("Retry the same assignment");
  expect(switched).toContain("No brief assignment was sent");
});
