import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import { type SponsorWorkshopView, SponsorWorkshopViewSchema } from "@asimposium/contracts";
import {
  type SponsorDirectiveReceipt,
  type SponsorDirectiveRequest,
  SponsorDirectiveRequestSchema,
} from "@asimposium/contracts/directives";
import { renderToStaticMarkup } from "react-dom/server";
import type { StoaCall } from "../../lib/stoa";
import {
  parseWorkshopRevisionTarget,
  workshopRevisionDirective,
  workshopRevisionInstructionLimit,
  type WorkshopRevisionRequestState,
} from "../../lib/workshop-revision-request";

mock.module("server-only", () => ({}));

const SPONSOR = "usr_workshop_revision_request";
const TARGET = {
  problem_id: "P-4DSP",
  fellow_id: "fellow-01JXYZ",
  workshop_id: `W-${"0".repeat(26)}`,
  expected_workshop_version: 3,
};
const NOTE = "Address the validator's missing evidence target and explain the corrected bound.";
const PRIVATE_BODY = "PRIVATE_SCIENTIFIC_BODY_NEVER_COPIED_TO_DIRECTIVE";
const PRIVATE_TITLE = "PRIVATE_DRAFT_TITLE_NEVER_COPIED_TO_DIRECTIVE";

function source(currentVersion = 3, state: "open" | "archived" | "discarded" = "open") {
  return SponsorWorkshopViewSchema.parse({
    schema: "https://a.asimposium.org/schemas/sessions.v1.json",
    fellow_id: TARGET.fellow_id,
    problem_id: TARGET.problem_id,
    objects: [{
      workshop_id: TARGET.workshop_id,
      type: "claim-draft",
      title: PRIVATE_TITLE,
      body_md: PRIVATE_BODY,
      relates_to: [],
      workshop_seq: 8,
      created_at: "2026-11-14T12:00:00.000Z",
      version: 3,
      current_version: currentVersion,
      state,
    }],
    has_more: false,
    next_cursor: null,
  });
}

function receipt(request: SponsorDirectiveRequest): SponsorDirectiveReceipt {
  return {
    schema: "https://a.asimposium.org/schemas/directives.v1.json",
    directive_id: `DIR-${"a".repeat(32)}`,
    fellow_id: request.fellow_id,
    problem_id: request.problem_id ?? null,
    verb: request.verb,
    text: request.text ?? null,
    created_at: 1_793_016_000_000,
    delivered: true,
    acknowledged_at: null,
  };
}

function form(instruction = NOTE, confirmed = true): FormData {
  const value = new FormData();
  value.set("instruction", instruction);
  if (confirmed) value.set("confirm_revision_request", "yes");
  return value;
}

test("correction focus names one exact private revision, respects the shared cap and never truncates", () => {
  const longest = {
    ...TARGET,
    problem_id: `P-${"A".repeat(31)}`,
    expected_workshop_version: Number.MAX_SAFE_INTEGER,
  };
  expect(parseWorkshopRevisionTarget(longest)).toEqual(longest);
  const limit = workshopRevisionInstructionLimit(longest);
  expect(limit).toBeGreaterThanOrEqual(200);
  const instruction = "x".repeat(limit);
  const request = workshopRevisionDirective(longest, instruction);
  expect(request?.text).toHaveLength(500);
  expect(SponsorDirectiveRequestSchema.safeParse(request).success).toBe(true);
  expect(request?.text).toContain(`/v1/sessions/:id/workshop/${TARGET.workshop_id}?version=${Number.MAX_SAFE_INTEGER}`);
  expect(request?.text?.split(TARGET.workshop_id)).toHaveLength(2);
  expect(request?.text?.endsWith(instruction)).toBe(true);
  expect(workshopRevisionDirective(longest, `${instruction}x`)).toBeUndefined();
  expect(workshopRevisionDirective(TARGET, " \n ")).toBeUndefined();
  expect(workshopRevisionDirective(TARGET, `  ${NOTE}  `)).toEqual(workshopRevisionDirective(TARGET, NOTE));
});

test("reference validation rejects replacement text, invalid revisions and identifier whitespace", () => {
  for (const target of [
    { ...TARGET, body_md: PRIVATE_BODY },
    { ...TARGET, expected_workshop_version: 0 },
    { ...TARGET, expected_workshop_version: Number.MAX_SAFE_INTEGER + 1 },
    { ...TARGET, workshop_id: `${TARGET.workshop_id}\n` },
    { ...TARGET, problem_id: "P-4DSP\n" },
    { ...TARGET, fellow_id: " fellow-01JXYZ" },
  ]) expect(parseWorkshopRevisionTarget(target)).toBeUndefined();
});

describe("private workshop revision request", () => {
  let realStoa: typeof import("../../lib/stoa");
  let realAuth: typeof import("../../auth");
  let realCache: typeof import("next/cache");
  let ask: typeof import("../../app/console/workshop-actions").requestWorkshopRevisionAction;
  let component: typeof import("../../app/console/workshop-revision-request");
  let authSponsor: string | null = SPONSOR;
  let revisionResult: StoaCall<SponsorWorkshopView>;
  let directiveResult: StoaCall<SponsorDirectiveReceipt> | undefined;
  let dispatchThrows = false;
  let refreshThrows = false;
  const reads: unknown[] = [];
  const publications: unknown[] = [];
  const deliveries: { principal: string; request: SponsorDirectiveRequest; key: string }[] = [];
  const refreshes: string[] = [];

  beforeAll(async () => {
    realStoa = { ...(await import("../../lib/stoa")) };
    realAuth = { ...(await import("../../auth")) };
    realCache = { ...(await import("next/cache")) };
    mock.module("@/auth", () => ({
      ...realAuth,
      auth: async () => authSponsor === null ? null : { user: { id: authSponsor } },
    }));
    mock.module("@/lib/stoa", () => ({
      ...realStoa,
      stoaSponsorWorkshopRevision: async (principal: string, request: unknown) => {
        reads.push({ principal, request });
        return revisionResult;
      },
      stoaIssueDirective: async (principal: string, request: SponsorDirectiveRequest, key: string) => {
        deliveries.push({ principal, request, key });
        if (dispatchThrows) throw new Error("PRIVATE_TRANSPORT_DIAGNOSTIC");
        return directiveResult ?? { ok: true, data: receipt(request) };
      },
      stoaSponsorWorkshopMutation: async (...args: unknown[]) => {
        publications.push(args);
        throw new Error("A revision request must never edit or publish scientific text");
      },
    }));
    mock.module("next/cache", () => ({
      ...realCache,
      revalidatePath: (path: string) => {
        if (refreshThrows) throw new Error("Cache failure after durable delivery");
        refreshes.push(path);
      },
    }));
    const actionPath: string = "../../app/console/workshop-actions.ts?hermetic-revision-request";
    ask = (await import(actionPath)).requestWorkshopRevisionAction;
    const componentPath: string = "../../app/console/workshop-revision-request.tsx?hermetic-revision-request";
    component = await import(componentPath);
  });

  beforeEach(() => {
    authSponsor = SPONSOR;
    revisionResult = { ok: true, data: source() };
    directiveResult = undefined;
    dispatchThrows = false;
    refreshThrows = false;
    reads.length = 0;
    publications.length = 0;
    deliveries.length = 0;
    refreshes.length = 0;
  });

  afterAll(() => {
    mock.module("@/lib/stoa", () => realStoa);
    mock.module("@/auth", () => realAuth);
    mock.module("next/cache", () => realCache);
  });

  test("the form names the exact revision, makes focus replacement explicit and requires confirmation", () => {
    const html = renderToStaticMarkup(<component.WorkshopRevisionRequestForm sponsorId={SPONSOR} target={TARGET} available />);
    expect(html).toContain("Ask Fellow to revise");
    expect(html).toContain(`${TARGET.workshop_id}?version=3`);
    expect(html).toContain("current focus");
    expect(html).toContain('name="instruction"');
    expect(html).toContain('name="confirm_revision_request"');
    expect(html).toContain('type="checkbox"');
    expect(html).toContain('required=""');
    expect(html).toContain(`maxLength="${workshopRevisionInstructionLimit(TARGET)}"`);
    expect(html).not.toContain('name="body_md"');
    expect(html).not.toContain("data-workshop-revision-request-pending");
    expect(publications).toEqual([]);
    expect(deliveries).toEqual([]);
  });

  test("new requests require the same sponsor, a strict pin and a single explicit confirmation", async () => {
    for (const principal of [null, "owner@example.com", "usr_another_account"]) {
      authSponsor = principal;
      expect((await ask(SPONSOR, TARGET, { status: "idle" }, form())).status).toBe("refused");
    }
    authSponsor = SPONSOR;
    const injected = { ...TARGET, body_md: PRIVATE_BODY };
    expect((await ask(SPONSOR, injected, { status: "idle" }, form())).status).toBe("refused");
    for (const value of [form(NOTE, false), form(" "), form("x".repeat(501))]) {
      expect((await ask(SPONSOR, TARGET, { status: "idle" }, value)).status).toBe("invalid");
    }
    for (const field of ["instruction", "confirm_revision_request"]) {
      const duplicated = form();
      duplicated.append(field, field === "instruction" ? "Different request" : "yes");
      expect((await ask(SPONSOR, TARGET, { status: "idle" }, duplicated)).status).toBe("invalid");
    }
    expect(reads).toEqual([]);
    expect(deliveries).toEqual([]);
  });

  test("only an owned exact current draft dispatches a private focus and returns a matched delivery receipt", async () => {
    const value = form();
    value.set("body_md", "Browser-supplied scientific replacement");
    const state = await ask(SPONSOR, TARGET, { status: "idle" }, value);
    expect(state.status).toBe("delivered");
    expect(reads).toEqual([{
      principal: SPONSOR,
      request: { fellow_id: TARGET.fellow_id, problem_id: TARGET.problem_id, object: { workshop_id: TARGET.workshop_id, version: 3 } },
    }]);
    expect(deliveries).toHaveLength(1);
    expect(deliveries[0]?.principal).toBe(SPONSOR);
    expect(deliveries[0]?.request).toEqual(workshopRevisionDirective(TARGET, NOTE));
    expect(deliveries[0]?.key).toMatch(/^workshop-revision-[a-f0-9]{64}$/);
    expect(JSON.stringify(deliveries)).not.toContain(PRIVATE_BODY);
    expect(JSON.stringify(deliveries)).not.toContain(PRIVATE_TITLE);
    expect(JSON.stringify(deliveries)).not.toContain("Browser-supplied");
    expect(publications).toEqual([]);
    expect(refreshes).toEqual(["/console", `/console/inbox/${TARGET.fellow_id}`]);
  });

  test("a stale or closed draft keeps the note and requires review before a new request", async () => {
    for (const data of [source(4), source(3, "archived"), source(3, "discarded")]) {
      revisionResult = { ok: true, data };
      const state = await ask(SPONSOR, TARGET, { status: "idle" }, form());
      expect(state).toMatchObject({ status: "refused", instruction: NOTE, currentVersion: data.objects[0]?.current_version });
    }
    expect(deliveries).toEqual([]);
  });

  test("crossed ownership or an unavailable exact source cannot dispatch or reflect private diagnostics", async () => {
    for (const result of [
      { ok: false, reason: "refused", status: 404, detail: PRIVATE_BODY } as const,
      { ok: true, data: { ...source(), fellow_id: "fellow-another" } } as const,
      { ok: true, data: { ...source(), problem_id: "P-OTHER" } } as const,
    ]) {
      revisionResult = result;
      const state = await ask(SPONSOR, TARGET, { status: "idle" }, form());
      expect(state).toMatchObject({ status: "refused", instruction: NOTE });
      expect(JSON.stringify(state)).not.toContain(PRIVATE_BODY);
    }
    expect(deliveries).toEqual([]);
  });

  test("a lost receipt retries the original body and key even after the Fellow changes the draft", async () => {
    dispatchThrows = true;
    const first = await ask(SPONSOR, TARGET, { status: "idle" }, form());
    expect(first.status).toBe("unconfirmed");
    dispatchThrows = false;
    revisionResult = { ok: true, data: source(4, "archived") };
    const second = await ask(SPONSOR, TARGET, first, form("A different browser instruction"));
    expect(second.status).toBe("delivered");
    expect(deliveries).toHaveLength(2);
    expect(deliveries[1]).toEqual(deliveries[0]);
    expect(reads).toHaveLength(2);
    expect(publications).toEqual([]);
  });

  test("ownership loss and later terminal failures preserve the original unknown delivery", async () => {
    directiveResult = { ok: false, reason: "unreachable" };
    const first = await ask(SPONSOR, TARGET, { status: "idle" }, form());
    if (first.status !== "unconfirmed") throw new Error("Expected an ambiguous first delivery");
    revisionResult = { ok: false, reason: "refused", status: 404 };
    const lostOwner = await ask(SPONSOR, TARGET, first, new FormData());
    expect(lostOwner).toMatchObject({ status: "unconfirmed", attempt: first.attempt });
    expect(deliveries).toHaveLength(1);
    revisionResult = { ok: true, data: source() };
    for (const principal of [null, "usr_another_account"]) {
      authSponsor = principal;
      expect(await ask(SPONSOR, TARGET, first, new FormData())).toMatchObject({ status: "unconfirmed", attempt: first.attempt });
    }
    expect(deliveries).toHaveLength(1);
    authSponsor = SPONSOR;
    for (const result of [
      { ok: false, reason: "refused", status: 403 } as const,
      { ok: false, reason: "unconfigured" } as const,
    ]) {
      directiveResult = result;
      expect(await ask(SPONSOR, TARGET, first, new FormData())).toMatchObject({ status: "unconfirmed", attempt: first.attempt });
    }
  });

  test("forged retained identity, version and key never dispatch", async () => {
    directiveResult = { ok: false, reason: "unreachable" };
    const first = await ask(SPONSOR, TARGET, { status: "idle" }, form());
    if (first.status !== "unconfirmed") throw new Error("Expected an ambiguous first delivery");
    for (const attempt of [
      { ...first.attempt, sponsorId: "usr_forged" },
      { ...first.attempt, target: { ...TARGET, expected_workshop_version: 4 } },
      { ...first.attempt, key: `${first.attempt.key}0` },
      { ...first.attempt, instruction: "Changed request" },
    ]) {
      const previous: WorkshopRevisionRequestState = { ...first, attempt };
      expect((await ask(SPONSOR, TARGET, previous, new FormData())).status).toBe("refused");
    }
    expect(deliveries).toHaveLength(1);
    expect(reads).toHaveLength(1);
  });

  test("transport errors and substituted receipts never claim delivery; initial definitive refusal retains the note", async () => {
    const request = workshopRevisionDirective(TARGET, NOTE);
    if (!request) throw new Error("Invalid test request");
    for (const data of [
      { ...receipt(request), fellow_id: "fellow-other" },
      { ...receipt(request), problem_id: "P-OTHER" },
      { ...receipt(request), text: "Unrelated instruction" },
      { ...receipt(request), verb: "forbid" as const },
      { ...receipt(request), delivered: false } as unknown as SponsorDirectiveReceipt,
    ]) {
      directiveResult = { ok: true, data };
      expect((await ask(SPONSOR, TARGET, { status: "idle" }, form())).status).toBe("unconfirmed");
    }
    for (const status of [408, 429, 500, 503]) {
      directiveResult = { ok: false, reason: "refused", status };
      expect((await ask(SPONSOR, TARGET, { status: "idle" }, form())).status).toBe("unconfirmed");
    }
    directiveResult = { ok: false, reason: "refused", status: 403, detail: PRIVATE_BODY };
    const refused = await ask(SPONSOR, TARGET, { status: "idle" }, form());
    expect(refused).toMatchObject({ status: "refused", instruction: NOTE });
    expect(JSON.stringify(refused)).not.toContain(PRIVATE_BODY);
    expect(refreshes).toEqual([]);
  });

  test("the same confirmed request recovers across reloads and refresh errors cannot undo its receipt", async () => {
    refreshThrows = true;
    for (const instruction of [NOTE, `  ${NOTE}  `, "Explain the missing evidence target."]) {
      expect((await ask(SPONSOR, TARGET, { status: "idle" }, form(instruction))).status).toBe("delivered");
    }
    expect(deliveries[0]?.key).toBe(deliveries[1]?.key);
    expect(deliveries[1]?.key).not.toBe(deliveries[2]?.key);
    expect(deliveries[0]?.request).toEqual(deliveries[1]?.request);
  });
});
