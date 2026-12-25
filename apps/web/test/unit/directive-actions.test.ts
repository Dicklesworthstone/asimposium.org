import { afterAll, beforeAll, describe, expect, mock, test } from "bun:test";
import type {
  SponsorDirectiveReceipt,
  SponsorDirectiveRequest,
} from "@asimposium/contracts/directives";
import type { AdminContentControlResponse, SponsorProblemHideReceipt } from "@asimposium/contracts";
import type { SponsorWriterCapReceipt, StoaCall } from "../../lib/stoa.ts";

mock.module("server-only", () => ({}));

const VALID_SPONSOR_ID = "usr_1234567890abcdef";
const INVALID_SPONSOR_ID = "not-canonical-sponsor";
const VALID_FELLOW_ID = "FEL-12345678";
const VALID_IDEMPOTENCY_KEY = "idem-directive-test-01";

const VALID_RECEIPT: SponsorDirectiveReceipt = {
  schema: "https://a.asimposium.org/schemas/directives.v1.json",
  directive_id: "DIR-0123456789abcdef0123456789abcdef",
  fellow_id: VALID_FELLOW_ID,
  problem_id: null,
  verb: "focus",
  text: "Investigate lemma 3.1",
  created_at: 1786000000000,
  delivered: true,
  acknowledged_at: null,
};

describe("issueSponsorDirective server action", () => {
  let realStoa: typeof import("../../lib/stoa.ts");
  let realAuth: typeof import("../../auth.ts");
  let currentAuthSponsorId: string | null = VALID_SPONSOR_ID;
  let currentAuthIssuedAt: number | undefined = Math.floor(Date.now() / 1000);
  let realCache: typeof import("next/cache");
  let operatorAllowed = false;
  const hideCalls: unknown[][] = [];
  const operatorCalls: unknown[][] = [];
  const revalidatedPaths: unknown[][] = [];
  const hideReceipt: SponsorProblemHideReceipt = {
    ok: true,
    problem_id: "P-SP4D",
    action: "hide",
    visibility: "hidden",
    actor_kind: "sponsor",
    control_id: `CC-${"0".repeat(26)}`,
    version: 1,
    applied_at: "2026-11-11T12:00:00.000Z",
  };
  let hideResult: StoaCall<SponsorProblemHideReceipt> = { ok: true, data: hideReceipt };
  const operatorReceipt: AdminContentControlResponse = {
    ok: true,
    target_id: "P-SP4D",
    action: "hide",
    audit_event_id: "OA-operator-fixture",
    applied_at: hideReceipt.applied_at,
  };
  let operatorResult: StoaCall<AdminContentControlResponse> = {
    ok: true,
    data: operatorReceipt,
  };
  const capture: {
    lastStoaCallArgs: {
      principalId: string;
      request: SponsorDirectiveRequest;
      idempotencyKey: string;
    } | null;
  } = {
    lastStoaCallArgs: null,
  };
  const getLastStoaCallArgs = () => capture.lastStoaCallArgs;
  const sentText = () => {
    const request = capture.lastStoaCallArgs?.request;
    return request !== undefined && "text" in request ? request.text : "";
  };
  let stoaCallResult: StoaCall<SponsorDirectiveReceipt> = {
    ok: true,
    data: VALID_RECEIPT,
  };
  const writerCapCalls: unknown[][] = [];
  const writerCap: SponsorWriterCapReceipt = {
    id: "P-SP4D",
    writer_cap: 12,
    updated_at: "2026-10-18T20:00:00.000Z",
  };
  let writerCapResult: StoaCall<SponsorWriterCapReceipt> = { ok: true, data: writerCap };
  let issueSponsorDirective: typeof import("../../app/console/directive-actions.ts").issueSponsorDirective;
  let requestProblemWork: typeof import("../../app/console/directive-actions.ts").requestProblemWork;
  let executeDirectorCommand: typeof import("../../app/console/directive-actions.ts").executeDirectorCommand;

  beforeAll(async () => {
    realStoa = { ...(await import("../../lib/stoa.ts")) };
    realAuth = { ...(await import("../../auth.ts")) };
    realCache = { ...(await import("next/cache")) };
    mock.module("next/cache", () => ({
      ...realCache,
      revalidatePath: (...args: unknown[]) => { revalidatedPaths.push(args); },
    }));

    mock.module("@/auth", () => ({
      auth: async () =>
        currentAuthSponsorId
          ? { user: { id: currentAuthSponsorId }, authIssuedAt: currentAuthIssuedAt }
          : null,
    }));

    mock.module("@/lib/stoa", () => ({
      operatorPrincipalIsAllowed: () => operatorAllowed,
      stoaHideProblem: async (...args: unknown[]) => {
        hideCalls.push(args);
        return hideResult;
      },
      stoaAdminContentControl: async (...args: unknown[]) => {
        operatorCalls.push(args);
        return operatorResult;
      },
      stoaIssueDirective: async (
        principalId: string,
        request: SponsorDirectiveRequest,
        idempotencyKey: string,
      ) => {
        capture.lastStoaCallArgs = { principalId, request, idempotencyKey };
        return stoaCallResult;
      },
      stoaSetProblemWriterCap: async (...args: unknown[]) => {
        writerCapCalls.push(args);
        return writerCapResult;
      },
    }));

    const hermeticSpecifier: string =
      "../../app/console/directive-actions.ts?hermetic-directive-actions-test";
    const mod = (await import(hermeticSpecifier)) as typeof import("../../app/console/directive-actions.ts");
    issueSponsorDirective = mod.issueSponsorDirective;
    executeDirectorCommand = mod.executeDirectorCommand;
    requestProblemWork = mod.requestProblemWork;
  });

  afterAll(() => {
    mock.module("@/lib/stoa", () => realStoa);
    mock.module("@/auth", () => realAuth);
    mock.module("next/cache", () => realCache);
  });

  test("rejects when unauthenticated", async () => {
    currentAuthSponsorId = null;
    capture.lastStoaCallArgs = null;

    const request: SponsorDirectiveRequest = {
      fellow_id: VALID_FELLOW_ID,
      verb: "focus",
      text: "Investigate lemma 3.1",
    };

    const res = await issueSponsorDirective(request, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(res).toEqual({
      ok: false,
      message: "Sign in again before issuing a directive.",
    });
    expect(capture.lastStoaCallArgs).toBeNull();
  });

  test("rejects when sponsor id is not canonical", async () => {
    currentAuthSponsorId = INVALID_SPONSOR_ID;
    capture.lastStoaCallArgs = null;

    const request: SponsorDirectiveRequest = {
      fellow_id: VALID_FELLOW_ID,
      verb: "focus",
      text: "Investigate lemma 3.1",
    };

    const res = await issueSponsorDirective(request, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(res).toEqual({
      ok: false,
      message: "Sign in again before issuing a directive.",
    });
    expect(capture.lastStoaCallArgs).toBeNull();
  });

  test("a retained directive cannot move to a different signed-in account", async () => {
    currentAuthSponsorId = "usr_fedcba0987654321";
    capture.lastStoaCallArgs = null;
    stoaCallResult = { ok: true, data: VALID_RECEIPT };
    const request: SponsorDirectiveRequest = {
      fellow_id: VALID_FELLOW_ID,
      verb: "focus",
      text: "Investigate lemma 3.1",
    };

    const result = await issueSponsorDirective(request, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(result).toEqual({
      ok: false,
      message: "Your signed-in account changed. Reload the console before issuing a directive.",
    });
    expect(getLastStoaCallArgs()).toBeNull();
  });

  test("rejects when directive request is invalid (focus without text)", async () => {
    currentAuthSponsorId = VALID_SPONSOR_ID;
    capture.lastStoaCallArgs = null;

    const request = {
      fellow_id: VALID_FELLOW_ID,
      verb: "focus" as const,
    } as unknown as SponsorDirectiveRequest;

    const res = await issueSponsorDirective(request, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(res).toEqual({
      ok: false,
      message: "The directive draft is invalid.",
    });
    expect(capture.lastStoaCallArgs).toBeNull();
  });

  test("rejects when directive request is invalid (unfocus with text)", async () => {
    currentAuthSponsorId = VALID_SPONSOR_ID;
    capture.lastStoaCallArgs = null;

    const request = {
      fellow_id: VALID_FELLOW_ID,
      verb: "unfocus" as const,
      text: "should not be here",
    } as unknown as SponsorDirectiveRequest;

    const res = await issueSponsorDirective(request, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(res).toEqual({
      ok: false,
      message: "The directive draft is invalid.",
    });
    expect(capture.lastStoaCallArgs).toBeNull();
  });

  test("rejects when idempotency key is invalid", async () => {
    currentAuthSponsorId = VALID_SPONSOR_ID;
    capture.lastStoaCallArgs = null;

    const request: SponsorDirectiveRequest = {
      fellow_id: VALID_FELLOW_ID,
      verb: "focus",
      text: "Investigate lemma 3.1",
    };

    // Test invalid keys: empty, with spaces, too long (>160)
    for (const badKey of ["", "has spaces", "x".repeat(161), "invalid@chars!"]) {
      const res = await issueSponsorDirective(request, badKey, VALID_SPONSOR_ID);
      expect(res).toEqual({
        ok: false,
        message: "The directive draft is invalid.",
      });
      expect(capture.lastStoaCallArgs).toBeNull();
    }
  });

  test("maps Stoa unconfigured refusal correctly", async () => {
    currentAuthSponsorId = VALID_SPONSOR_ID;
    capture.lastStoaCallArgs = null;
    stoaCallResult = { ok: false, reason: "unconfigured" };

    const request: SponsorDirectiveRequest = {
      fellow_id: VALID_FELLOW_ID,
      verb: "focus",
      text: "Investigate lemma 3.1",
    };

    const res = await issueSponsorDirective(request, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(res).toEqual({
      ok: false,
      message: "Directive delivery is not configured on this deployment.",
    });
    expect(getLastStoaCallArgs()).not.toBeNull();
    expect(getLastStoaCallArgs()?.principalId).toBe(VALID_SPONSOR_ID);
  });

  test("maps Stoa refused response correctly", async () => {
    currentAuthSponsorId = VALID_SPONSOR_ID;
    capture.lastStoaCallArgs = null;
    stoaCallResult = {
      ok: false,
      reason: "refused",
      status: 403,
      detail: "Fellow not owned by sponsor",
    };

    const request: SponsorDirectiveRequest = {
      fellow_id: VALID_FELLOW_ID,
      verb: "forbid",
      text: "Do not expand this proof path",
    };

    const res = await issueSponsorDirective(request, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(res).toEqual({
      ok: false,
      message:
        "Stoa refused the directive. Refresh the console and check the Fellow assignment.",
    });
  });

  test("maps Stoa unreachable response correctly", async () => {
    currentAuthSponsorId = VALID_SPONSOR_ID;
    capture.lastStoaCallArgs = null;
    stoaCallResult = { ok: false, reason: "unreachable" };

    const request: SponsorDirectiveRequest = {
      fellow_id: VALID_FELLOW_ID,
      verb: "unfocus",
    };

    const res = await issueSponsorDirective(request, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(res).toEqual({
      ok: false,
      message:
        "Directive delivery could not be confirmed. Retry with the same draft.",
    });
  });

  test("returns receipt on Stoa success with valid request and idempotency key", async () => {
    currentAuthSponsorId = VALID_SPONSOR_ID;
    capture.lastStoaCallArgs = null;
    stoaCallResult = { ok: true, data: VALID_RECEIPT };

    const request: SponsorDirectiveRequest = {
      fellow_id: VALID_FELLOW_ID,
      verb: "focus",
      text: "Investigate lemma 3.1",
    };

    const res = await issueSponsorDirective(request, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(res).toEqual({
      ok: true,
      receipt: VALID_RECEIPT,
    });
    expect(getLastStoaCallArgs() as unknown).toEqual({
      principalId: VALID_SPONSOR_ID,
      request,
      idempotencyKey: VALID_IDEMPOTENCY_KEY,
    });
  });

  test("a mismatched directive receipt never reports success", async () => {
    currentAuthSponsorId = VALID_SPONSOR_ID;
    stoaCallResult = { ok: true, data: { ...VALID_RECEIPT, fellow_id: "FEL-87654321" } };
    const result = await issueSponsorDirective({
      fellow_id: VALID_FELLOW_ID, verb: "focus", text: VALID_RECEIPT.text!,
    }, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.message).toContain("did not match");
  });

  describe("executeDirectorCommand", () => {
    test("rejects invalid syntax with supported verbs list", async () => {
      const res = await executeDirectorCommand("unsupported-verb FEL-1234", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("UNKNOWN_DIRECTOR_VERB");
        expect(res.verbs).toBeDefined();
        expect(res.hint).toBeDefined();
      }
    });

    test("rejects when unauthenticated", async () => {
      currentAuthSponsorId = null;
      const res = await executeDirectorCommand("focus FEL-1234 Investigate lemma 3.1", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.message).toBe("Sign in again before issuing a directive.");
      }
    });

    test("a stale palette cannot use another account's directive, governance or operator authority", async () => {
      currentAuthSponsorId = "usr_fedcba0987654321";
      currentAuthIssuedAt = Math.floor(Date.now() / 1000);
      capture.lastStoaCallArgs = null;
      writerCapCalls.length = 0;
      hideCalls.length = 0;
      operatorCalls.length = 0;
      revalidatedPaths.length = 0;
      try {
        for (const isOperator of [false, true]) {
          operatorAllowed = isOperator;
          for (const command of [
            `focus ${VALID_FELLOW_ID} Investigate lemma 3.1`,
            `assign ${VALID_FELLOW_ID} P-SP4D as critic`,
            "cap P-SP4D 12",
            "hide P-SP4D private moderation context",
            `pause ${VALID_FELLOW_ID}`,
          ]) {
            const result = await executeDirectorCommand(command, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
            expect(result).toEqual({
              ok: false,
              message: "Your signed-in account changed. Reload the console before issuing a directive.",
            });
          }
        }
        expect(getLastStoaCallArgs()).toBeNull();
        expect(writerCapCalls).toHaveLength(0);
        expect(hideCalls).toHaveLength(0);
        expect(operatorCalls).toHaveLength(0);
        expect(revalidatedPaths).toHaveLength(0);
      } finally {
        operatorAllowed = false;
      }
    });

    test("executes valid focus command via Stoa", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      stoaCallResult = { ok: true, data: VALID_RECEIPT };

      const res = await executeDirectorCommand(
        `focus ${VALID_FELLOW_ID} Investigate lemma 3.1`,
        VALID_IDEMPOTENCY_KEY,
        VALID_SPONSOR_ID,
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.verb).toBe("focus");
        expect(res.receipt).toEqual(VALID_RECEIPT);
      }
    });

    test("executes valid unfocus command via Stoa", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      stoaCallResult = { ok: true, data: { ...VALID_RECEIPT, verb: "unfocus", text: null } };

      const res = await executeDirectorCommand(
        `unfocus ${VALID_FELLOW_ID}`,
        VALID_IDEMPOTENCY_KEY,
        VALID_SPONSOR_ID,
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.verb).toBe("unfocus");
        expect(res.message).toContain("Focus cleared");
      }
    });

    test("unforbid sends one named prohibition and accepts only the receipt that ends it", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      const forbidden = `DIR-${"a".repeat(32)}`;
      const ended = {
        ...VALID_RECEIPT,
        verb: "unforbid" as const,
        text: null,
        ends_directive_id: forbidden,
      };
      const send = () =>
        executeDirectorCommand(
          `unforbid ${VALID_FELLOW_ID} ${forbidden}`,
          VALID_IDEMPOTENCY_KEY,
          VALID_SPONSOR_ID,
        );
      stoaCallResult = { ok: true, data: ended };
      expect(await send()).toEqual({
        ok: true,
        verb: "unforbid",
        message: `Prohibition ${forbidden} ended for Fellow ${VALID_FELLOW_ID}.`,
        receipt: ended,
      });
      expect(getLastStoaCallArgs()?.request).toEqual({
        fellow_id: VALID_FELLOW_ID,
        verb: "unforbid",
        directive_id: forbidden,
      });
      for (const other of [
        { ...ended, ends_directive_id: `DIR-${"b".repeat(32)}` },
        { ...ended, fellow_id: "FEL-87654321" },
        { ...VALID_RECEIPT, verb: "unfocus" as const, text: null },
      ]) {
        stoaCallResult = { ok: true, data: other };
        const result = await send();
        expect(result.ok ? "accepted" : result.message).toContain("did not match");
      }
      stoaCallResult = { ok: false, reason: "refused", status: 404 };
      const refused = await send();
      expect(refused.ok ? "accepted" : refused.message).toContain("It may have ended already.");
    });

    test("problem handoff binds a private request to the signed-in owner, selected Fellow and exact problem", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      const form = new FormData();
      form.set("fellow_id", VALID_FELLOW_ID);
      const attempt = "af4d8822-7429-43ae-b78b-4544afeabdda";
      const submit = () => requestProblemWork(VALID_SPONSOR_ID, "P-SP4D", attempt, undefined, null, form);

      stoaCallResult = { ok: false, reason: "unreachable" };
      expect((await submit()).ok).toBe(false);
      const first = getLastStoaCallArgs();
      expect(first?.request).toMatchObject({ fellow_id: VALID_FELLOW_ID, problem_id: "P-SP4D", verb: "focus" });
      const receipt = { ...VALID_RECEIPT, problem_id: "P-SP4D", text: sentText() };
      stoaCallResult = { ok: true, data: receipt };
      expect(await submit()).toEqual({
        ok: true, receipt, workshopHref: `/console/workshop/${VALID_FELLOW_ID}/P-SP4D`,
      });
      expect(getLastStoaCallArgs()?.idempotencyKey).toBe(first!.idempotencyKey);

      form.set("fellow_id", "FEL-87654321");
      expect((await submit()).ok).toBe(false);
      expect(getLastStoaCallArgs()?.idempotencyKey).not.toBe(first!.idempotencyKey);
      capture.lastStoaCallArgs = null;
      currentAuthSponsorId = "usr_other_sponsor";
      expect((await submit()).ok).toBe(false);
      currentAuthSponsorId = VALID_SPONSOR_ID;
      form.append("fellow_id", VALID_FELLOW_ID);
      expect((await submit()).ok).toBe(false);
      expect(getLastStoaCallArgs()).toBeNull();
    });

    test("selected move reaches its own problem and changes the retry key when the move or cutoff changes", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      const form = new FormData();
      form.set("fellow_id", VALID_FELLOW_ID);
      const source = { problemId: "P-SP4D", move: "close-gap", through: "20", refs: "G-2,C-1@1" } as const;
      const submit = (move: Parameters<typeof requestProblemWork>[3]) =>
        requestProblemWork(VALID_SPONSOR_ID, "P-SP4D", "af4d8822-7429-43ae-b78b-4544afeabdda", move, null, form);
      stoaCallResult = { ok: false, reason: "unreachable" };
      await submit(source);
      const first = getLastStoaCallArgs()!;
      expect(sentText()).toContain("close-gap");
      expect(sentText()).toContain("ledger sequence 20");
      expect(sentText()).toContain("G-2, C-1@1");
      stoaCallResult = { ok: true, data: { ...VALID_RECEIPT, problem_id: "P-SP4D", text: sentText() } };
      expect((await submit(source)).ok).toBe(true);
      expect(getLastStoaCallArgs()?.idempotencyKey).toBe(first.idempotencyKey);
      for (const next of [{ ...source, through: "21" }, { ...source, move: "formalize" }, { ...source, refs: "G-2,C-1@2" }] as const) {
        expect((await submit(next)).ok).toBe(false);
        expect(getLastStoaCallArgs()?.idempotencyKey).not.toBe(first.idempotencyKey);
      }
      capture.lastStoaCallArgs = null;
      for (const invalid of [
        { ...source, through: "020" }, { ...source, problemId: "P-ELSE" },
        { ...source, move: "send arbitrary text" }, { ...source, through: ["20", "21"] },
        { ...source, through: "9007199254740992" }, { ...source, why: "untrusted" },
        { ...source, refs: "G-2,send anything" }, { ...source, refs: ["G-2", "C-1@1"] },
      ]) {
        expect((await submit(invalid as typeof source)).ok).toBe(false);
      }
      expect(getLastStoaCallArgs()).toBeNull();
    });

    test("minted scientific references reach the signed directive and remain bound to its retry key", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      const form = new FormData();
      form.set("fellow_id", VALID_FELLOW_ID);
      const hypothesis = "H-01K0JQ7PXBN96KQ0F8YQ6T5MZW";
      const evidence = "E-01K0JQ7PXBN96KQ0F8YQ6T5MZY";
      const source = {
        problemId: "P-SP4D", move: "kill-or-stand", through: "20",
        refs: `${hypothesis},${evidence}`,
      } as const;
      const submit = (move: Parameters<typeof requestProblemWork>[3]) =>
        requestProblemWork(VALID_SPONSOR_ID, "P-SP4D", "af4d8822-7429-43ae-b78b-4544afeabdda", move, null, form);

      capture.lastStoaCallArgs = null;
      stoaCallResult = { ok: false, reason: "unreachable" };
      expect((await submit(source)).ok).toBe(false);
      const first = getLastStoaCallArgs();
      expect(first).not.toBeNull();
      expect(sentText()).toContain(`${hypothesis}, ${evidence}`);
      expect(first?.request).toMatchObject({
        fellow_id: VALID_FELLOW_ID, problem_id: "P-SP4D", verb: "focus",
      });
      stoaCallResult = {
        ok: true, data: { ...VALID_RECEIPT, problem_id: "P-SP4D", text: sentText() },
      };
      expect((await submit(source)).ok).toBe(true);
      expect(getLastStoaCallArgs()?.idempotencyKey).toBe(first?.idempotencyKey);
      expect((await submit({ ...source, refs: `${hypothesis},E-2` })).ok).toBe(false);
      expect(getLastStoaCallArgs()?.idempotencyKey).not.toBe(first?.idempotencyKey);

      capture.lastStoaCallArgs = null;
      expect((await submit({ ...source, refs: `${hypothesis},P-OTHER` })).ok).toBe(false);
      expect((await submit({
        ...source, refs: ["A", "B", "C", "D"].map((letter) => "E-" + letter.repeat(78)).join(","),
      })).ok).toBe(false);
      expect(getLastStoaCallArgs()).toBeNull();
    });

    test("assign delivers a private work directive without claiming new membership", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      const text = "Work on problem P-SP4D as critic. Open or resume an authorized session and follow its working pack. This work request does not change your permissions or problem membership.";
      stoaCallResult = {
        ok: true,
        data: { ...VALID_RECEIPT, problem_id: "P-SP4D", text },
      };
      capture.lastStoaCallArgs = null;
      const res = await executeDirectorCommand(
        `assign ${VALID_FELLOW_ID} P-SP4D as critic`,
        VALID_IDEMPOTENCY_KEY,
        VALID_SPONSOR_ID,
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.verb).toBe("assign");
        expect(res.message).toContain("requested role: critic");
        expect(res.message).toContain("permissions and problem membership are unchanged");
        expect(res.receipt?.directive_id).toBe(VALID_RECEIPT.directive_id);
      }
      expect(getLastStoaCallArgs()).toEqual({
        principalId: VALID_SPONSOR_ID,
        request: { fellow_id: VALID_FELLOW_ID, problem_id: "P-SP4D", verb: "focus", text },
        idempotencyKey: VALID_IDEMPOTENCY_KEY,
      });
    });

    test("assignment refuses an inaccessible problem or another sponsor's Fellow", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      stoaCallResult = { ok: false, reason: "refused", status: 403 };
      const result = await executeDirectorCommand(
        `assign ${VALID_FELLOW_ID} P-OTHER as worker`, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID,
      );
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.message).toContain("Stoa refused");
    });

    test("transfer requires the existing bilateral confirmation and never reports a mutation", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      capture.lastStoaCallArgs = null;
      writerCapCalls.length = 0;
      const res = await executeDirectorCommand(
        `transfer ${VALID_FELLOW_ID} usr_sponsor_bob`,
        VALID_IDEMPOTENCY_KEY,
        VALID_SPONSOR_ID,
      );
      expect(res.ok).toBe(false);
      if (!res.ok) {
        expect(res.code).toBe("DIRECTOR_CONFIRMATION_REQUIRED");
        expect(res.message).toContain("Both sponsors must confirm");
        expect(res.handoff?.href).toBe("#transfers-title");
      }
      expect(getLastStoaCallArgs()).toBeNull();
      expect(writerCapCalls).toHaveLength(0);
    });

    test("cap reports only the acknowledged signed Worker mutation", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      writerCapCalls.length = 0;
      writerCapResult = { ok: true, data: writerCap };
      const res = await executeDirectorCommand(
        "cap P-SP4D 12",
        VALID_IDEMPOTENCY_KEY,
        VALID_SPONSOR_ID,
      );
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.verb).toBe("cap");
        expect(res.message).toContain("Stoa confirmed 12 writer slots");
        expect(res.writerCap).toEqual(writerCap);
      }
      expect(writerCapCalls).toEqual([[VALID_SPONSOR_ID, "P-SP4D", 12, VALID_IDEMPOTENCY_KEY]]);
    });

    test("cap transport loss and permission refusals cannot become success", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      for (const failure of [
        { ok: false, reason: "unconfigured" },
        { ok: false, reason: "unreachable" },
        { ok: false, reason: "refused", status: 403 },
      ] as const) {
        writerCapResult = failure;
        const result = await executeDirectorCommand("cap P-SP4D 12", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
        expect(result.ok).toBe(false);
      }
    });

    test("cap rejects a success-shaped receipt for the wrong target or limit", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      for (const receipt of [{ ...writerCap, id: "P-OTHER" }, { ...writerCap, writer_cap: 8 }]) {
        writerCapResult = { ok: true, data: receipt };
        const result = await executeDirectorCommand("cap P-SP4D 12", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.message).toContain("did not match");
      }
    });

    test("sensitive commands preserve their existing confirmation workflows", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      capture.lastStoaCallArgs = null;
      writerCapCalls.length = 0;
      for (const [command, href] of [
        [`pause ${VALID_FELLOW_ID}`, "#fellows-title"],
        [`resume ${VALID_FELLOW_ID}`, "#fellows-title"],
        [`revoke ${VALID_FELLOW_ID}`, "#fellows-title"],
        ["publish P-SP4D", "#problems-title"],
      ]) {
        const result = await executeDirectorCommand(command!, VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID);
        expect(result.ok).toBe(false);
        if (!result.ok) {
          expect(result.code).toBe("DIRECTOR_CONFIRMATION_REQUIRED");
          expect(result.handoff?.href).toBe(href);
        }
      }
      expect(getLastStoaCallArgs()).toBeNull();
      expect(writerCapCalls).toHaveLength(0);
    });

    test("hide sends the owner command with server authentication and preserves reason privacy", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      currentAuthIssuedAt = Math.floor(Date.now() / 1000);
      operatorAllowed = false;
      hideResult = { ok: true, data: hideReceipt };
      hideCalls.length = 0;
      operatorCalls.length = 0;
      revalidatedPaths.length = 0;
      const result = await executeDirectorCommand(
        "hide P-SP4D private moderation context", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID,
      );
      expect(result.ok).toBe(true);
      if (result.ok) {
        expect(result.problemHide).toEqual(hideReceipt);
        expect(result.message).toContain("Hide recorded for P-SP4D");
        expect(result.message).toContain("later operator decisions");
        expect(result.message).not.toContain("private moderation context");
      }
      expect(hideCalls).toEqual([[
        VALID_SPONSOR_ID,
        "P-SP4D",
        {
          problem_id: "P-SP4D",
          reason: "private moderation context",
          step_up_authenticated_at: currentAuthIssuedAt,
        },
        VALID_IDEMPOTENCY_KEY,
      ]]);
      expect(operatorCalls).toHaveLength(0);
      expect(revalidatedPaths).toEqual([["/", "layout"]]);
    });

    test("hide requires recent Google authentication before either authority path", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      hideCalls.length = 0;
      operatorCalls.length = 0;
      revalidatedPaths.length = 0;
      const now = Math.floor(Date.now() / 1000);
      for (const isOperator of [false, true]) {
        operatorAllowed = isOperator;
        for (const time of [undefined, now - 2000, now + 2000, Number.NaN]) {
          currentAuthIssuedAt = time;
          const result = await executeDirectorCommand(
            "hide P-SP4D private moderation context", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID,
          );
          expect(result.ok).toBe(false);
          if (!result.ok) expect(result.code).toBe("STEP_UP_REQUIRED");
        }
      }
      expect(hideCalls).toHaveLength(0);
      expect(operatorCalls).toHaveLength(0);
      expect(revalidatedPaths).toHaveLength(0);
      // A clock half a minute ahead passes for a sponsor and not for an operator, as in the Worker.
      currentAuthIssuedAt = now + 45;
      operatorAllowed = true;
      const operator = await executeDirectorCommand(
        "hide P-SP4D private operator reason", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID,
      );
      expect(!operator.ok && operator.code).toBe("STEP_UP_REQUIRED");
      expect(operatorCalls).toHaveLength(0);
      operatorAllowed = false;
      hideResult = { ok: true, data: hideReceipt };
      expect((await executeDirectorCommand(
        "hide P-SP4D private moderation context", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID,
      )).ok).toBe(true);
      expect(hideCalls).toHaveLength(1);
      currentAuthIssuedAt = now;
    });

    test("authorized operators retain the existing strict signed content-control path", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      currentAuthIssuedAt = Math.floor(Date.now() / 1000);
      operatorAllowed = true;
      operatorResult = { ok: true, data: operatorReceipt };
      operatorCalls.length = 0;
      hideCalls.length = 0;
      revalidatedPaths.length = 0;
      const result = await executeDirectorCommand(
        "hide P-SP4D private operator reason", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID,
      );
      expect(result.ok).toBe(true);
      expect(hideCalls).toHaveLength(0);
      expect(operatorCalls).toEqual([[
        VALID_SPONSOR_ID,
        {
          target_id: "P-SP4D",
          target_kind: "problem",
          action: "hide",
          reason: "private operator reason",
          step_up_authenticated_at: currentAuthIssuedAt,
        },
        VALID_IDEMPOTENCY_KEY,
      ]]);
      expect(revalidatedPaths).toEqual([["/", "layout"]]);
      operatorCalls.length = 0;
      expect((await executeDirectorCommand("hide P-SP4D short", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID)).ok)
        .toBe(false);
      expect(operatorCalls).toHaveLength(0);
      operatorAllowed = false;
    });

    test("hide refusals, transport loss and mismatched receipts never claim success or clear caches", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      currentAuthIssuedAt = Math.floor(Date.now() / 1000);
      operatorAllowed = false;
      revalidatedPaths.length = 0;
      for (const failure of [
        { ok: false, reason: "unconfigured" },
        { ok: false, reason: "unreachable" },
        { ok: false, reason: "refused", status: 404 },
        { ok: false, reason: "refused", status: 409 },
        { ok: true, data: { ...hideReceipt, problem_id: "P-OTHER" } },
      ] as const) {
        hideResult = failure;
        expect((await executeDirectorCommand(
          "hide P-SP4D private moderation context", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID,
        )).ok).toBe(false);
      }
      operatorAllowed = true;
      operatorResult = { ok: true, data: { ...operatorReceipt, action: "restore" } };
      expect((await executeDirectorCommand(
        "hide P-SP4D private moderation context", VALID_IDEMPOTENCY_KEY, VALID_SPONSOR_ID,
      )).ok).toBe(false);
      expect(revalidatedPaths).toHaveLength(0);
      operatorAllowed = false;
      hideResult = { ok: true, data: hideReceipt };
      operatorResult = { ok: true, data: operatorReceipt };
    });

    test("invalid commands and retry keys never reach a mutation", async () => {
      currentAuthSponsorId = VALID_SPONSOR_ID;
      capture.lastStoaCallArgs = null;
      writerCapCalls.length = 0;
      for (const [command, key] of [
        ["cap P-SP4D 17", VALID_IDEMPOTENCY_KEY],
        ["cap P-SP4D 12", ""],
        [`assign ${VALID_FELLOW_ID} P-SP4D`, "invalid key"],
        [null as unknown as string, VALID_IDEMPOTENCY_KEY],
      ]) {
        expect((await executeDirectorCommand(command!, key!, VALID_SPONSOR_ID)).ok).toBe(false);
      }
      expect(getLastStoaCallArgs()).toBeNull();
      expect(writerCapCalls).toHaveLength(0);
    });
  });
});

