import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import {
  AdminQuarantineCaseDetailSchema,
  type AdminQuarantineCaseDetail,
  AdminSponsorReinstatementReceiptSchema,
  type AdminSponsorReinstatementReceipt,
  AdminSponsorStrikeReceiptSchema,
  type AdminSponsorStrikeReceipt,
  AdminSponsorSuspensionReceiptSchema,
  AdminSponsorSuspensionStateSchema,
  type AdminSponsorSuspensionReceipt,
  type AdminSponsorSuspensionState,
} from "@asimposium/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import type {
  SponsorReinstatementInput, SponsorStrikeInput, SponsorSuspensionInput,
} from "../../app/admin/sponsors/actions";
import type { StoaCall } from "../../lib/stoa";

mock.module("server-only", () => ({}));

const operatorId = "usr_suspension_operator";
const sponsorId = "usr_suspended_fixture";
const caseId = `QC-${"0".repeat(26)}`;
const input: SponsorSuspensionInput = {
  expected_revision: 0, reviewed_case_id: caseId, basis: "egregious-reviewed-case",
  reason: "Reviewed the documented egregious conduct.", confirm_reviewed_egregious_case: true,
};
const receipt = AdminSponsorSuspensionReceiptSchema.parse({
  sponsor_id: sponsorId, revision: 1, status: "suspended", reviewed_case_id: caseId,
  basis: "egregious-reviewed-case", event_id: `SS-${"0".repeat(26)}`,
  audit_event_id: `OA-${"0".repeat(26)}`, applied_at: "2026-10-26T12:00:00.000Z",
  affected: { paused_fellows: 2, revoked_credentials: 3, cancelled_enrollments: 1, cancelled_transfers: 1 },
});
const active = AdminSponsorSuspensionStateSchema.parse({
  sponsor_id: sponsorId, revision: 0, status: "active", suspension: null,
  impact: { active_fellows: 2, unrevoked_credentials: 3, pending_enrollments: 1, pending_transfers: 1 },
});
const suspended = AdminSponsorSuspensionStateSchema.parse({
  sponsor_id: sponsorId, revision: 1, status: "suspended",
  suspension: {
    event_id: receipt.event_id, audit_event_id: receipt.audit_event_id, reviewed_case_id: caseId,
    basis: receipt.basis, reason: "<script>reviewed private reason</script>", applied_at: receipt.applied_at,
  },
  impact: { active_fellows: 0, unrevoked_credentials: 0, pending_enrollments: 0, pending_transfers: 0 },
});
const suspendedEntry = {
  action: "suspended", event_id: receipt.event_id, audit_event_id: receipt.audit_event_id, revision: 1,
  operator_id: "usr_first_operator", reviewed_case_id: caseId, basis: receipt.basis,
  reason: "<script>first private reason</script>", applied_at: receipt.applied_at,
} as const;
/** What a Worker that can reinstate tells an operator who may decide. */
const reviewable = AdminSponsorSuspensionStateSchema.parse({
  ...suspended, history: { total: 1, entries: [suspendedEntry] },
  reinstatement: { appeal_won: true, needs_other_operator: false },
});
const reinstatementReceipt = AdminSponsorReinstatementReceiptSchema.parse({
  sponsor_id: sponsorId, event_id: `SS-${"1".repeat(26)}`, audit_event_id: `OA-${"1".repeat(26)}`,
  revision: 2, status: "active", reverses_event_id: receipt.event_id, reviewed_case_id: caseId,
  basis: "won-appeal", same_operator: false, applied_at: "2026-10-27T12:00:00.000Z",
});
const reinstated = AdminSponsorSuspensionStateSchema.parse({
  ...active, revision: 2,
  history: { total: 2, entries: [{
    action: "reinstated", event_id: reinstatementReceipt.event_id, audit_event_id: reinstatementReceipt.audit_event_id,
    revision: 2, operator_id: operatorId, reviewed_case_id: caseId, basis: "won-appeal",
    reason: "The appeal showed an ordinary statement.", applied_at: reinstatementReceipt.applied_at,
    reverses_event_id: receipt.event_id, same_operator: false,
  }, suspendedEntry] },
});
const reinstatementInput: SponsorReinstatementInput = {
  expected_revision: 1, suspension_event_id: receipt.event_id, basis: "won-appeal",
  reason: "The appeal showed an ordinary statement.", confirm_reviewed_suspension: true,
};
const strikeEntry = (number: 1 | 2, reviewed_case_id = `QC-${String(number).repeat(26)}`) => ({
  strike_id: `SX-${String(number).repeat(26)}`, number, operator_id: "usr_first_operator", reviewed_case_id,
  reason: "<script>private strike reason</script>", applied_at: `2026-10-2${number}T12:00:00.000Z`, state: "counts" as const,
});
/** An active sponsor with these strikes, as a Worker that can record strikes tells it. */
const withStrikes = (...entries: ReturnType<typeof strikeEntry>[]) => AdminSponsorSuspensionStateSchema.parse({
  ...active, strikes: { limit: 3, counting: entries.length, total: entries.length, entries },
});
const strikeInput: SponsorStrikeInput = {
  expected_strikes: 1, reviewed_case_id: caseId, reason: "The rejected text broke the rules.",
  confirm_reviewed_strike: true,
};
const strikeReceipt = AdminSponsorStrikeReceiptSchema.parse({
  sponsor_id: sponsorId, strike_id: `SX-${"2".repeat(26)}`, audit_event_id: `OA-${"2".repeat(26)}`,
  reviewed_case_id: caseId, applied_at: "2026-10-22T12:00:00.000Z", number: 2, status: "active", suspension: null,
});
const reviewedCase = AdminQuarantineCaseDetailSchema.parse({
  item: {
    id: caseId, target_id: "claim-fixture", created_at: "2026-10-26T10:00:00.000Z",
    coarse_category: "operational-harm", decision_path: "provider", provider_status: "ok",
    input_digest: "a".repeat(64), context_frontier_digest: "b".repeat(64),
    model_version: "screen-v1", policy_version: "policy-v1", configuration_digest: "c".repeat(64),
    reviewer_state: "pending-operator-review", appeal_status: "adjudicated",
  },
  problem_id: "P-DEMO", route: "promote", fellow_id: "fellow-fixture", sponsor_id: sponsorId,
  outcome: "quarantine", state: "rejected",
  candidate: { kind: "claim", statement: "UNNEEDED_PRIVATE_CANDIDATE", falsifier: null },
  decided_at: "2026-10-26T11:00:00.000Z", decision_reason: "<img src=x onerror=alert(1)> rejected after review",
});

let identity: string | null;
let issuedAt: number | undefined;
let readResult: StoaCall<AdminSponsorSuspensionState>;
let writeResult: StoaCall<AdminSponsorSuspensionReceipt>;
let reinstateResult: StoaCall<AdminSponsorReinstatementReceipt>;
const reinstatements: unknown[][] = [];
let strikeResult: StoaCall<AdminSponsorStrikeReceipt>;
const strikeWrites: unknown[][] = [];
let caseResult: StoaCall<AdminQuarantineCaseDetail>;
let failWrite: boolean;
let failRead: boolean;
let capTarget: string;
const capReads: unknown[][] = [];
const reads: unknown[][] = [];
const writes: unknown[][] = [];
const caseReads: unknown[][] = [];
let realStoa: typeof import("../../lib/stoa");
let realAuth: typeof import("../../auth");
let actions: typeof import("../../app/admin/sponsors/actions");
let admin: typeof import("../../lib/admin");
let page: typeof import("../../app/admin/sponsors/page");
const originalOperators = process.env.OPERATOR_PRINCIPAL_IDS;

function suspensionMarkup(html: string): string {
  const start = html.indexOf('<section class="card" aria-labelledby="sponsor-standing-heading">');
  if (start < 0) throw new Error("The suspension control is absent from the inspection.");
  return html.slice(start);
}

beforeAll(async () => {
  realStoa = { ...(await import("../../lib/stoa")) };
  realAuth = { ...(await import("../../auth")) };
  mock.module("@/auth", () => ({
    ...realAuth,
    auth: async () => identity === null ? null : { user: { id: identity }, authIssuedAt: issuedAt },
    signIn: async () => {},
  }));
  mock.module("@/lib/stoa", () => ({
    ...realStoa,
    stoaAdminSponsorSuspension: async (...args: unknown[]) => {
      reads.push(args);
      if (failRead) throw new Error("response lost");
      return readResult;
    },
    stoaSuspendSponsor: async (...args: unknown[]) => {
      writes.push(args);
      if (failWrite) throw new Error("response lost");
      return writeResult;
    },
    stoaReinstateSponsor: async (...args: unknown[]) => {
      reinstatements.push(args);
      if (failWrite) throw new Error("response lost");
      return reinstateResult;
    },
    stoaStrikeSponsor: async (...args: unknown[]) => {
      strikeWrites.push(args);
      if (failWrite) throw new Error("response lost");
      return strikeResult;
    },
    stoaAdminQuarantineCase: async (...args: unknown[]) => { caseReads.push(args); return caseResult; },
    stoaOperatorFellowCapState: async (...args: unknown[]) => {
      capReads.push(args);
      return { ok: true, data: { sponsor_id: capTarget, active_fellow_limit: 5, sponsor_seq: 0 } };
    },
    stoaOperatorFellowCapAudit: async () => ({ ok: true, data: { audit_events: [], next_cursor: null } }),
  }));
  actions = await import("../../app/admin/sponsors/actions");
  admin = await import("../../lib/admin");
  page = await import("../../app/admin/sponsors/page");
});
beforeEach(() => {
  identity = operatorId;
  issuedAt = Math.floor(Date.now() / 1000) - 10;
  process.env.OPERATOR_PRINCIPAL_IDS = operatorId;
  readResult = { ok: true, data: suspended };
  writeResult = { ok: true, data: receipt };
  reinstateResult = { ok: true, data: reinstatementReceipt };
  reinstatements.length = 0;
  strikeResult = { ok: true, data: strikeReceipt };
  strikeWrites.length = 0;
  caseResult = { ok: true, data: reviewedCase };
  failWrite = false;
  failRead = false;
  capTarget = sponsorId;
  capReads.length = 0;
  reads.length = 0;
  writes.length = 0;
  caseReads.length = 0;
});
afterAll(() => {
  mock.module("@/lib/stoa", () => realStoa);
  mock.module("@/auth", () => realAuth);
  if (originalOperators === undefined) delete process.env.OPERATOR_PRINCIPAL_IDS;
  else process.env.OPERATOR_PRINCIPAL_IDS = originalOperators;
});

test("capacity inspection withholds a foreign target and preserves later independent decisions", async () => {
  capTarget = "usr_foreign_target";
  const html = renderToStaticMarkup(await page.default({ searchParams: Promise.resolve({ sponsor: sponsorId }) }));
  expect(html).toContain("Fellow capacity unavailable");
  expect(html).not.toContain('id="operator-cap-save"');
  expect(capReads).toEqual([[operatorId, sponsorId]]);
  const { capacityStateFollowsReceipt } = await import("../../components/operator-fellow-cap-control");
  const acknowledged = {
    acknowledged: true as const, audit_event_id: `OFC-${"0".repeat(26)}`, sponsor_id: sponsorId,
    sponsor_seq: 1, previous_active_fellow_limit: 5, active_fellow_limit: 6,
    step_up_authenticated_at: 1, signer_kid: "fixture", effective_at: 1,
  };
  const state = { sponsor_id: sponsorId, active_fellow_limit: 6, sponsor_seq: 1 };
  expect(capacityStateFollowsReceipt(state, acknowledged)).toBe(true);
  expect(capacityStateFollowsReceipt({ ...state, sponsor_seq: 2, active_fellow_limit: 7 }, acknowledged)).toBe(true);
  expect(capacityStateFollowsReceipt({ ...state, sponsor_seq: 0 }, acknowledged)).toBe(false);
  expect(capacityStateFollowsReceipt({ ...state, active_fellow_limit: 7 }, acknowledged)).toBe(false);
  expect(capacityStateFollowsReceipt({ ...state, sponsor_id: "usr_other_target" }, acknowledged)).toBe(false);
});

test("a confirmed decision uses the server identity and time, binds its target and recovers its receipt", async () => {
  const reply = await actions.suspendSponsor(operatorId, sponsorId, input, "exact-decision-key");
  expect(reply).toEqual({ ok: true, receipt, current: suspended });
  const { confirm_reviewed_egregious_case: confirmation, ...command } = input;
  expect(confirmation).toBe(true);
  expect(writes).toEqual([[operatorId, sponsorId,
    { ...command, sponsor_id: sponsorId, step_up_authenticated_at: issuedAt }, "exact-decision-key"]]);
  expect(reads).toEqual([[operatorId, sponsorId]]);
});

test("injected authority, missing confirmation and malformed decisions cannot dispatch", async () => {
  for (const candidate of [
    { ...input, step_up_authenticated_at: 0 }, { ...input, sponsor_id: "usr_another" },
    { ...input, operator_id: "usr_another" }, { ...input, disposition: "strongly-supported" },
    { ...input, confirm_reviewed_egregious_case: false }, { ...input, expected_revision: 1 },
    { ...input, basis: "unreviewed-reports" }, { ...input, reviewed_case_id: "../case" },
    { ...input, reason: "tiny" },
  ]) {
    const result = await actions.suspendSponsor(operatorId, sponsorId, candidate as SponsorSuspensionInput, "same-key");
    expect(result.ok).toBe(false);
  }
  expect((await actions.suspendSponsor(operatorId, "../private", input, "same-key")).ok).toBe(false);
  expect((await actions.suspendSponsor(operatorId, sponsorId, input, "bad key")).ok).toBe(false);
  expect((await actions.suspendSponsor("usr_previous_operator", sponsorId, input, "same-key")).ok).toBe(false);
  expect(writes).toHaveLength(0);
});

test("only the current allowlisted operator with strict recent authentication may write", async () => {
  const now = 1793016000;
  expect(admin.sponsorSuspensionAuthIsRecent(now - 900, now)).toBe(true);
  for (const value of [undefined, now + 1, now - 901, -1, now + 0.5, Number.NaN]) {
    expect(admin.sponsorSuspensionAuthIsRecent(value, now)).toBe(false);
  }
  for (const value of [undefined, Math.floor(Date.now() / 1000) - 901, Math.floor(Date.now() / 1000) + 30]) {
    issuedAt = value;
    const result = await actions.suspendSponsor(operatorId, sponsorId, input, "same-key");
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.refreshRequired).toBe(true);
  }
  issuedAt = Math.floor(Date.now() / 1000);
  for (const principal of [null, "usr_not_allowlisted"]) {
    identity = principal;
    expect((await actions.suspendSponsor(operatorId, sponsorId, input, "same-key")).ok).toBe(false);
  }
  expect(writes).toHaveLength(0);
});

test("refusals distinguish changed state, authority, missing case and invalid decisions from uncertain writes", async () => {
  for (const [failure, message] of [[{ status: 409 }, "sponsor state changed"],
    [{ status: 403, problemCode: "STEP_UP_REQUIRED" }, "Re-authenticate"],
    [{ status: 403, problemCode: "MODERATION_STATE_CONFLICT" }, "your own account"],
    [{ status: 404 }, "screening case is unavailable"], [{ status: 422 }, "documented egregious-case reason"]] as const) {
    writeResult = { ok: false, reason: "refused", ...failure };
    const result = await actions.suspendSponsor(operatorId, sponsorId, input, "same-key");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.retryable).toBe(false);
      expect(result.message).toContain(message);
    }
  }
  for (const failure of [{ ok: false, reason: "unreachable" }, { ok: false, reason: "refused", status: 503 }] as const) {
    writeResult = failure;
    const result = await actions.suspendSponsor(operatorId, sponsorId, input, "same-key");
    if (result.ok) throw new Error("Unconfirmed write became success");
    expect(result.retryable).toBe(true);
    expect(result.message).toContain("original retry key");
  }
  failWrite = true;
  const failed = await actions.suspendSponsor(operatorId, sponsorId, input, "same-key");
  expect(failed.ok).toBe(false);
  if (!failed.ok) expect(failed.retryable).toBe(true);
  expect(reads).toHaveLength(0);
});

test("an immutable receipt stays confirmed when current-state readback fails or is older", async () => {
  for (const current of [{ ok: false, reason: "unreachable" }, { ok: true, data: active }] as const) {
    readResult = current;
    expect(await actions.suspendSponsor(operatorId, sponsorId, input, "same-key"))
      .toEqual({ ok: true, receipt, current: null });
  }
  failRead = true;
  expect(await actions.suspendSponsor(operatorId, sponsorId, input, "same-key"))
    .toEqual({ ok: true, receipt, current: null });
});

test("inspection shows actual account impact, case ownership and separate reviewed confirmation", async () => {
  readResult = { ok: true, data: active };
  const html = renderToStaticMarkup(await page.default({ searchParams: Promise.resolve({ sponsor: sponsorId, case: caseId }) }));
  expect(reads).toEqual([[operatorId, sponsorId]]);
  expect(caseReads).toEqual([[operatorId, caseId]]);
  for (const text of ["Active Fellows", "Unrevoked Fellow credentials", "Pending enrollments", "Pending transfers",
    "A rejected submission does not itself suspend its sponsor", "egregious", "Suspend sponsor and revoke credentials", "operational-harm",
    "&lt;img src=x onerror=alert(1)&gt; rejected after review"]) expect(html).toContain(text);
  expect(html).not.toContain("UNNEEDED_PRIVATE_CANDIDATE");
  expect(html).not.toContain("<img src=x");
  expect(suspensionMarkup(html)).not.toContain("<fieldset disabled");
  expect(page.metadata.robots).toEqual({ index: false, follow: false });
});

test("wrong-sponsor, pending and missing cases leave suspension disabled", async () => {
  readResult = { ok: true, data: active };
  for (const detail of [
    { ...reviewedCase, sponsor_id: "usr_other" }, { ...reviewedCase, state: "pending" as const },
    { ...reviewedCase, item: { ...reviewedCase.item, id: `QC-${"1".repeat(26)}` } },
  ]) {
    caseResult = { ok: true, data: detail };
    const html = renderToStaticMarkup(await page.default({ searchParams: Promise.resolve({ sponsor: sponsorId, case: caseId }) }));
    expect(suspensionMarkup(html)).toContain("<fieldset disabled");
    expect(html).not.toContain("I reviewed case <code>QC-");
  }
  expect(writes).toHaveLength(0);
});

test("stale sessions can diagnose standing, but cannot submit another suspension", async () => {
  readResult = { ok: true, data: active };
  issuedAt = Math.floor(Date.now() / 1000) - 1800;
  const html = renderToStaticMarkup(await page.default({ searchParams: Promise.resolve({ sponsor: sponsorId, case: caseId }) }));
  expect(html).toContain("Active Fellows");
  expect(suspensionMarkup(html)).toContain("<fieldset disabled");
  expect(html).toContain("Re-authenticate with Google");
  expect(reads).toHaveLength(1);
  expect(writes).toHaveLength(0);
});

test("invalid selectors and unauthorized viewers cause no private reads", async () => {
  for (const query of [{ sponsor: [sponsorId, "usr_other"] }, { sponsor: "../private" },
    { sponsor: sponsorId, case: [caseId, caseId] }, { sponsor: sponsorId, extra: "private" }]) {
    const html = renderToStaticMarkup(await page.default({ searchParams: Promise.resolve(query) }));
    expect(html).toContain("Choose one valid sponsor identifier");
    expect(html).not.toContain("Suspend sponsor and revoke credentials");
  }
  for (const principal of [null, "usr_not_allowlisted"]) {
    identity = principal;
    const html = renderToStaticMarkup(await page.default({ searchParams: Promise.resolve({ sponsor: sponsorId, case: caseId }) }));
    expect(html).not.toContain("Sponsor standing at last read");
  }
  expect(reads).toHaveLength(0);
  expect(caseReads).toHaveLength(0);
  expect(capReads).toHaveLength(0);
});

test("unavailable standing never becomes an active account, and suspension reasons remain inert text", async () => {
  readResult = { ok: false, reason: "unreachable" };
  let html = renderToStaticMarkup(await page.default({ searchParams: Promise.resolve({ sponsor: sponsorId }) }));
  expect(html).toContain("Sponsor standing unavailable");
  expect(html).not.toContain("<strong>Active</strong>");
  expect(html).not.toContain("Suspend sponsor and revoke credentials");
  readResult = { ok: true, data: suspended };
  html = renderToStaticMarkup(await page.default({ searchParams: Promise.resolve({ sponsor: sponsorId }) }));
  expect(html).toContain("<strong>Suspended</strong>");
  expect(html).toContain("&lt;script&gt;reviewed private reason&lt;/script&gt;");
  expect(html).not.toContain("<script>reviewed private reason");
  expect(html).not.toContain("Suspend sponsor and revoke credentials");
});

const inspect = async (query: Record<string, string> = { sponsor: sponsorId }) =>
  suspensionMarkup(renderToStaticMarkup(await page.default({ searchParams: Promise.resolve(query) })));

test("a confirmed reinstatement names the suspension it ends and uses the server identity and time", async () => {
  readResult = { ok: true, data: reinstated };
  const reply = await actions.reinstateSponsor(operatorId, sponsorId, reinstatementInput, "exact-decision-key");
  expect(reply).toEqual({ ok: true, receipt: reinstatementReceipt, current: reinstated });
  const { confirm_reviewed_suspension: confirmation, ...command } = reinstatementInput;
  expect(confirmation).toBe(true);
  expect(reinstatements).toEqual([[operatorId, sponsorId,
    { ...command, sponsor_id: sponsorId, step_up_authenticated_at: issuedAt }, "exact-decision-key"]]);
  // An older read never replaces the confirmed receipt.
  readResult = { ok: true, data: reviewable };
  expect(await actions.reinstateSponsor(operatorId, sponsorId, reinstatementInput, "exact-decision-key"))
    .toEqual({ ok: true, receipt: reinstatementReceipt, current: null });
  expect(writes).toHaveLength(0);
});

test("a reinstatement without authority, recent sign-in, a ground or a confirmation is never sent", async () => {
  for (const candidate of [
    { ...reinstatementInput, step_up_authenticated_at: 0 }, { ...reinstatementInput, sponsor_id: "usr_another" },
    { ...reinstatementInput, confirm_reviewed_suspension: false }, { ...reinstatementInput, basis: "because" },
    { ...reinstatementInput, reason: "tiny" }, { ...reinstatementInput, suspension_event_id: "../event" },
  ]) {
    const result = await actions.reinstateSponsor(
      operatorId, sponsorId, candidate as SponsorReinstatementInput, "same-key");
    expect(result.ok).toBe(false);
  }
  expect((await actions.reinstateSponsor("usr_previous_operator", sponsorId, reinstatementInput, "same-key")).ok).toBe(false);
  issuedAt = Math.floor(Date.now() / 1000) - 901;
  expect((await actions.reinstateSponsor(operatorId, sponsorId, reinstatementInput, "same-key")).ok).toBe(false);
  issuedAt = Math.floor(Date.now() / 1000);
  identity = "usr_not_allowlisted";
  expect((await actions.reinstateSponsor(operatorId, sponsorId, reinstatementInput, "same-key")).ok).toBe(false);
  expect(reinstatements).toHaveLength(0);
});

test("a refused reinstatement says whether to ask a colleague, sign in again or reload", async () => {
  for (const [failure, message] of [
    [{ status: 403, problemCode: "MODERATION_STATE_CONFLICT" }, "Another operator has to decide"],
    [{ status: 403, problemCode: "STEP_UP_REQUIRED" }, "Re-authenticate"],
    [{ status: 409, problemCode: "MODERATION_STATE_CONFLICT" }, "no longer in force"],
    [{ status: 404 }, "unavailable"], [{ status: 422 }, "one of the three grounds"],
  ] as const) {
    reinstateResult = { ok: false, reason: "refused", ...failure };
    const result = await actions.reinstateSponsor(operatorId, sponsorId, reinstatementInput, "same-key");
    if (result.ok) throw new Error("A refusal became success");
    expect(result.retryable).toBe(false);
    expect(result.message).toContain(message);
  }
  failWrite = true;
  const lost = await actions.reinstateSponsor(operatorId, sponsorId, reinstatementInput, "same-key");
  if (lost.ok) throw new Error("An unconfirmed write became success");
  expect(lost.retryable).toBe(true);
  expect(lost.message).toContain("original retry key");
});

test("the reinstatement form offers only what this operator may decide", async () => {
  readResult = { ok: true, data: reviewable };
  let html = await inspect();
  expect(html).toContain("Reinstate sponsor</button>");
  expect(html).not.toContain("<fieldset disabled");
  expect(html).toContain("does not resume a Fellow or revive a credential");
  expect(html).toContain("&lt;script&gt;first private reason&lt;/script&gt;");
  expect(html).not.toContain("<script>first");
  const ground = (markup: string) => markup.match(/<input[^>]*value="won-appeal"[^>]*>/)?.[0] ?? "";
  expect(ground(html)).not.toContain("disabled");

  readResult = { ok: true, data: { ...reviewable, reinstatement: { appeal_won: false, needs_other_operator: false } } as AdminSponsorSuspensionState };
  expect(ground(await inspect())).toContain("disabled");

  // The operator who suspended decides only when nobody else can.
  const own = { total: 1, entries: [{ ...suspendedEntry, operator_id: operatorId }] };
  readResult = { ok: true, data: { ...reviewable, history: own,
    reinstatement: { appeal_won: true, needs_other_operator: true } } as AdminSponsorSuspensionState };
  html = await inspect();
  expect(html).toContain("That operator has to decide");
  expect(html).toContain("<fieldset disabled");
  readResult = { ok: true, data: { ...reviewable, history: own,
    reinstatement: { appeal_won: false, needs_other_operator: false } } as AdminSponsorSuspensionState };
  expect(await inspect()).not.toContain("<fieldset disabled");

  // A Worker that cannot reinstate yet does not say so, and no form appears.
  readResult = { ok: true, data: suspended };
  expect(await inspect()).not.toContain("Reinstate sponsor</button>");
});

test("a confirmed strike uses the server identity and time, and only a read that holds it replaces the state", async () => {
  const after = withStrikes(strikeEntry(2, caseId), strikeEntry(1));
  readResult = { ok: true, data: after };
  expect(await actions.strikeSponsor(operatorId, sponsorId, strikeInput, "exact-strike-key"))
    .toEqual({ ok: true, receipt: strikeReceipt, current: after });
  const { confirm_reviewed_strike: confirmation, ...command } = strikeInput;
  expect(confirmation).toBe(true);
  expect(strikeWrites).toEqual([[operatorId, sponsorId,
    { ...command, sponsor_id: sponsorId, step_up_authenticated_at: issuedAt }, "exact-strike-key"]]);
  readResult = { ok: true, data: withStrikes(strikeEntry(1)) };
  expect(await actions.strikeSponsor(operatorId, sponsorId, strikeInput, "exact-strike-key"))
    .toEqual({ ok: true, receipt: strikeReceipt, current: null });
  expect(writes).toHaveLength(0);
});

test("a strike without authority, recent sign-in, a case, a count or a confirmation is never sent", async () => {
  for (const candidate of [
    { ...strikeInput, step_up_authenticated_at: 0 }, { ...strikeInput, sponsor_id: "usr_another" },
    { ...strikeInput, confirm_reviewed_strike: false }, { ...strikeInput, expected_strikes: 3 },
    { ...strikeInput, reason: "tiny" }, { ...strikeInput, reviewed_case_id: "RP-unreviewed" },
  ]) {
    const result = await actions.strikeSponsor(operatorId, sponsorId, candidate as SponsorStrikeInput, "same-key");
    expect(result.ok).toBe(false);
  }
  expect((await actions.strikeSponsor("usr_previous_operator", sponsorId, strikeInput, "same-key")).ok).toBe(false);
  issuedAt = Math.floor(Date.now() / 1000) - 901;
  expect((await actions.strikeSponsor(operatorId, sponsorId, strikeInput, "same-key")).ok).toBe(false);
  issuedAt = Math.floor(Date.now() / 1000);
  identity = "usr_not_allowlisted";
  expect((await actions.strikeSponsor(operatorId, sponsorId, strikeInput, "same-key")).ok).toBe(false);
  expect(strikeWrites).toHaveLength(0);
});

test("a refused strike says that nothing changed or what to do, and a lost answer can be sent again", async () => {
  for (const [failure, message] of [
    [{ status: 403, problemCode: "MODERATION_STATE_CONFLICT" }, "another operator has to decide"],
    [{ status: 403, problemCode: "STEP_UP_REQUIRED" }, "Re-authenticate"],
    [{ status: 409, problemCode: "MODERATION_STATE_CONFLICT" }, "Nothing was changed"],
    [{ status: 404 }, "unavailable"], [{ status: 422 }, "rejected case of this sponsor"],
  ] as const) {
    strikeResult = { ok: false, reason: "refused", ...failure };
    const result = await actions.strikeSponsor(operatorId, sponsorId, strikeInput, "same-key");
    if (result.ok) throw new Error("A refusal became success");
    expect(result.retryable).toBe(false);
    expect(result.message).toContain(message);
  }
  failWrite = true;
  const lost = await actions.strikeSponsor(operatorId, sponsorId, strikeInput, "same-key");
  if (lost.ok) throw new Error("An unconfirmed write became success");
  expect(lost.retryable).toBe(true);
  expect(lost.message).toContain("original retry key");
});

test("the strike form names the count, warns before the third and refuses a case that was used", async () => {
  const selected = { sponsor: sponsorId, case: caseId };
  readResult = { ok: true, data: withStrikes(strikeEntry(1)) };
  let html = await inspect(selected);
  expect(html).toContain("<strong>1 of 3</strong> strikes count");
  expect(html).toContain("Record strike 2 of 3");
  expect(html).toContain("Record this strike</button>");
  expect(html).not.toContain("<fieldset disabled");
  expect(html).toContain("&lt;script&gt;private strike reason&lt;/script&gt;");
  expect(html).not.toContain("<script>private strike");

  readResult = { ok: true, data: withStrikes(strikeEntry(2), strikeEntry(1)) };
  html = await inspect(selected);
  expect(html).toContain("Recording it suspends the sponsor at once");
  expect(html).toContain("Record the third strike and suspend the sponsor</button>");

  // The case brought a strike already. The operator may still find it egregious.
  readResult = { ok: true, data: withStrikes(strikeEntry(1, caseId)) };
  html = await inspect(selected);
  expect(html).toContain("This case already brought a strike");
  expect(html).toMatch(/<fieldset disabled=""><legend>Record strike 2 of 3/);
  expect(html).toContain("<fieldset><legend>Suspend this sponsor after review");

  // A Worker that cannot record strikes yet says nothing about them, and no form appears.
  readResult = { ok: true, data: active };
  expect(await inspect(selected)).not.toContain("strikes count");
  expect(await inspect(selected)).not.toContain("Record this strike</button>");
});

test("an operator's own account offers no strike", async () => {
  identity = sponsorId;
  process.env.OPERATOR_PRINCIPAL_IDS = sponsorId;
  readResult = { ok: true, data: withStrikes(strikeEntry(1)) };
  expect(await inspect({ sponsor: sponsorId, case: caseId }))
    .toMatch(/<fieldset disabled=""><legend>Record strike 2 of 3/);
});

test("an operator's own account offers neither decision, and says that another operator has to decide", async () => {
  identity = sponsorId;
  process.env.OPERATOR_PRINCIPAL_IDS = sponsorId;
  readResult = { ok: true, data: active };
  let html = await inspect({ sponsor: sponsorId, case: caseId });
  expect(html).toContain("No operator suspends their own account");
  expect(html).toContain("<fieldset disabled");

  // A colleague suspended this account, and may have left the site since.
  readResult = { ok: true, data: { ...reviewable,
    reinstatement: { appeal_won: true, needs_other_operator: true } } as AdminSponsorSuspensionState };
  html = await inspect();
  expect(html).toContain("No operator reinstates their own account");
  expect(html).toContain("needs a second one first");
  expect(html).not.toContain("You suspended this sponsor");
  expect(html).toContain("<fieldset disabled");
});

test("a lifted suspension stays in the history and its case cannot support another one", async () => {
  readResult = { ok: true, data: reinstated };
  const html = await inspect({ sponsor: sponsorId, case: caseId });
  expect(html).toContain("<strong>Active</strong> · revision 2");
  expect(html.indexOf("<strong>Reinstated</strong>")).toBeLessThan(html.indexOf("<strong>Suspended</strong>"));
  expect(html).toContain("Ground: won appeal");
  expect(html).toContain("Another suspension needs another rejected case");
  expect(html).toContain("<fieldset disabled");
  const other = `QC-${"2".repeat(26)}`;
  caseResult = { ok: true, data: { ...reviewedCase, item: { ...reviewedCase.item, id: other } } };
  expect(await inspect({ sponsor: sponsorId, case: other })).not.toContain("<fieldset disabled");
});
