import { afterAll, beforeAll, beforeEach, describe, expect, mock, test } from "bun:test";
import type {
  AdminAreaRenameRequest,
  AdminContentControlRequest,
  AdminContentRemovalRequest,
  AdminQuarantineDecisionRequest,
  AdminQuarantineItem,
  AdminReportResolutionRequest,
} from "@asimposium/contracts";
import { AdminContentRemovalResponseSchema } from "@asimposium/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import type { AdminModerationKind, AdminModerationState } from "../../lib/admin-moderation";
import type { StoaCall } from "../../lib/stoa";

mock.module("server-only", () => ({}));

const OPERATOR = "usr_operator_moderation";
const CASE = `QC-${"0".repeat(26)}`;
const REPORT = `RP-${"0".repeat(26)}`;
const AT = "2026-11-09T00:00:00.000Z";
const REASON = "Reviewed the exact published target and its context.";
const KEY = "admin-test-one-logical-command";
const IDLE: AdminModerationState = { status: "idle" };
const commands = {
  area: { area_id: "algebra", new_title: "Algebra and Representations", reason: REASON },
  quarantine: { case_id: CASE, decision: "release", reason: REASON },
  report: { report_id: REPORT, resolution: "dismiss", reason: REASON },
  content: { target_id: "P-4DSP/C-12", target_kind: "claim", action: "hide", reason: REASON },
  removal: {
    target_id: "P-4DSP/C-12@2",
    target_kind: "claim",
    confirm_target_id: "P-4DSP/C-12@2",
    category: "privacy",
    reason: REASON,
  },
} as const;
const receipts = {
  area: {
    ok: true,
    area_id: "algebra",
    new_title: "Algebra and Representations",
    audit_event_id: "OA-area",
    renamed_at: AT,
  },
  quarantine: {
    ok: true,
    case_id: CASE,
    decision: "release",
    audit_event_id: "OA-quarantine",
    decided_at: AT,
  },
  report: {
    ok: true,
    report_id: REPORT,
    resolution: "dismiss",
    audit_event_id: "OA-report",
    resolved_at: AT,
  },
  content: {
    ok: true,
    target_id: "P-4DSP/C-12",
    action: "hide",
    audit_event_id: "OA-content",
    applied_at: AT,
  },
  removal: AdminContentRemovalResponseSchema.parse({
    ok: true,
    removal_id: "CR-01KD5B0000000000000000000A",
    audit_event_id: "OA-01KD5B0000000000000000000B",
    target_kind: "claim",
    target_id: "P-4DSP/C-12@2",
    category: "privacy",
    applied_at: AT,
    events: [{ event_id: "evt-9", seq: 9, type: "claim.revised", payload_sha256: "0".repeat(64) }],
    cleared: [
      { table: "event_content", key: "evt-9" },
      { table: "claim_versions", key: "P-4DSP/C-12/2" },
    ],
    cleared_total: 2,
    still_quoted: [
      { table: "event_content", key: "evt-12", target_id: "P-4DSP/#12" },
      { table: "reports", key: "RP-quoting" },
    ],
    files: [{ store: "private", sha256: "1".repeat(64), outcome: "pending" }],
    incomplete: { short_texts: 3, further_texts: 0, long_drafts: 41, unlisted_rows: 0 },
    not_covered: ["copies-already-taken", "outside-caches", "earlier-backups"],
  }),
} as const;

function form(kind: AdminModerationKind): FormData {
  const value = new FormData();
  for (const [name, entry] of Object.entries(commands[kind])) value.set(name, entry);
  value.set("confirmed_review", "yes");
  value.set("expected_operator_id", OPERATOR);
  value.set("idempotency_key", KEY);
  return value;
}

describe("operator moderation commands and honest readback", () => {
  let realStoa: typeof import("../../lib/stoa");
  let realAuth: typeof import("../../auth");
  let actions: typeof import("../../app/admin/actions");
  let controls: typeof import("../../app/admin/moderation-control");
  let removal: typeof import("../../app/admin/content-removal");
  let AdminPage: typeof import("../../app/admin/page").default;
  let authId: string | null;
  let authTime: number;
  let result: StoaCall<unknown>;
  let throws: boolean;
  let queueState: "ok" | "unreachable" | "unconfigured";
  let queueItems: AdminQuarantineItem[];
  let oldOperators: string | undefined;
  const calls: { kind: AdminModerationKind; operator: string; request: unknown; key: string }[] =
    [];

  beforeAll(async () => {
    realStoa = { ...(await import("../../lib/stoa")) };
    realAuth = { ...(await import("../../auth")) };
    oldOperators = process.env.OPERATOR_PRINCIPAL_IDS;
    process.env.OPERATOR_PRINCIPAL_IDS = OPERATOR;
    mock.module("@/auth", () => ({
      ...realAuth,
      auth: async () => (authId === null ? null : { user: { id: authId }, authIssuedAt: authTime }),
    }));
    const run = (kind: AdminModerationKind, operator: string, request: unknown, key: string) => {
      calls.push({ kind, operator, request, key });
      if (throws) throw new Error("PRIVATE_BACKEND_FAILURE_MUST_NOT_BE_RENDERED");
      return result;
    };
    mock.module("@/lib/stoa", () => ({
      ...realStoa,
      stoaAdminRenameArea: async (operator: string, request: AdminAreaRenameRequest, key: string) =>
        run("area", operator, request, key),
      stoaAdminResolveQuarantine: async (
        operator: string,
        request: AdminQuarantineDecisionRequest,
        key: string,
      ) => run("quarantine", operator, request, key),
      stoaAdminResolveReport: async (
        operator: string,
        request: AdminReportResolutionRequest,
        key: string,
      ) => run("report", operator, request, key),
      stoaAdminContentControl: async (
        operator: string,
        request: AdminContentControlRequest,
        key: string,
      ) => run("content", operator, request, key),
      stoaAdminContentRemoval: async (
        operator: string,
        request: AdminContentRemovalRequest,
        key: string,
      ) => run("removal", operator, request, key),
      stoaAdminQuarantineQueue: async () =>
        queueState === "ok"
          ? { ok: true, data: { items: queueItems, total_pending: queueItems.length } }
          : { ok: false, reason: queueState },
      stoaAdminQuarantineCase: async () => ({ ok: false, reason: "unreachable" }),
      stoaAdminReportsQueue: async () =>
        queueState === "ok"
          ? { ok: true, data: { reports: [], total_pending: 0 } }
          : { ok: false, reason: queueState },
      stoaAdminAuditHistory: async () =>
        queueState === "ok"
          ? { ok: true, data: { events: [] } }
          : { ok: false, reason: queueState },
    }));
    const actionModule: string = "../../app/admin/actions.ts?hermetic-moderation-actions";
    actions = await import(actionModule);
    controls = await import("../../app/admin/moderation-control");
    removal = await import("../../app/admin/content-removal");
    AdminPage = (await import("../../app/admin/page")).default;
  });
  beforeEach(() => {
    authId = OPERATOR;
    authTime = Math.floor(Date.now() / 1000);
    result = { ok: true, data: receipts.content };
    throws = false;
    queueState = "ok";
    queueItems = [];
    calls.length = 0;
  });
  afterAll(() => {
    mock.module("@/auth", () => realAuth);
    mock.module("@/lib/stoa", () => realStoa);
    if (oldOperators === undefined) delete process.env.OPERATOR_PRINCIPAL_IDS;
    else process.env.OPERATOR_PRINCIPAL_IDS = oldOperators;
  });

  function run(kind: AdminModerationKind, previous = IDLE, input = form(kind)) {
    const apply =
      kind === "area"
        ? actions.renameAreaAction
        : kind === "quarantine"
          ? actions.resolveQuarantineAction
          : kind === "report"
            ? actions.resolveReportAction
            : kind === "removal"
              ? actions.removeContentAction
              : actions.contentControlAction;
    return apply(previous, input);
  }

  test("each command rechecks the same currently authorized operator and recent authentication", async () => {
    for (const kind of ["quarantine", "report", "content", "area", "removal"] as const) {
      for (const id of [null, "usr_regular_sponsor", "operator@example.com"]) {
        authId = id;
        expect((await run(kind)).status).toBe("refused");
      }
      authId = OPERATOR;
      authTime = Math.floor(Date.now() / 1000) - 3600;
      expect((await run(kind)).status).toBe("refused");
      // The Worker allows operators no clock difference, so Agora does not either.
      for (const ahead of [30, 3600]) {
        authTime = Math.floor(Date.now() / 1000) + ahead;
        expect((await run(kind)).status).toBe("refused");
      }
      authTime = Math.floor(Date.now() / 1000);
    }
    expect(calls).toEqual([]);
  });

  test("another allowlisted account cannot submit a previously rendered operator form", async () => {
    process.env.OPERATOR_PRINCIPAL_IDS = `${OPERATOR},usr_other_operator`;
    authId = "usr_other_operator";
    expect((await run("content")).status).toBe("refused");
    expect(calls).toEqual([]);
    process.env.OPERATOR_PRINCIPAL_IDS = OPERATOR;
  });

  test("confirmed decisions return the matching typed durable audit receipt for every route", async () => {
    for (const kind of ["quarantine", "report", "content", "area", "removal"] as const) {
      result = { ok: true, data: receipts[kind] };
      const state = await run(kind);
      expect(state.status).toBe("committed");
      expect(state.status === "committed" && state.receipt.kind).toBe(kind);
      expect(state.status === "committed" && state.receipt.result).toEqual(receipts[kind]);
      expect(calls.at(-1)).toEqual({
        kind,
        operator: OPERATOR,
        request: { ...commands[kind], step_up_authenticated_at: authTime },
        key: KEY,
      });
      expect(JSON.stringify(state)).not.toContain("step_up_authenticated_at");
      const html = renderToStaticMarkup(<controls.AdminModerationResult state={state} />);
      expect(html).toContain(receipts[kind].audit_event_id);
      expect(html).toContain(AT);
      expect(html).toContain('role="status"');
    }
  });

  test("refuses missing confirmation, duplicate fields, invalid keys and scientific override fields before dispatch", async () => {
    const missing = form("content");
    missing.delete("confirmed_review");
    const duplicate = form("content");
    duplicate.append("action", "restore");
    const invalidKey = form("content");
    invalidKey.set("idempotency_key", "key\n");
    const emptyReason = form("content");
    emptyReason.set("reason", "          ");
    const ownSignIn = form("content");
    ownSignIn.set("step_up_authenticated_at", String(authTime));
    for (const input of [missing, duplicate, invalidKey, emptyReason, ownSignIn])
      expect((await run("content", IDLE, input)).status).toBe("invalid");
    const recoverable = await run("content", IDLE, invalidKey);
    expect(recoverable.status === "invalid" && recoverable.draft).not.toHaveProperty(
      "idempotency_key",
    );
    for (const field of [
      "disposition",
      "scientific_disposition",
      "claim_disposition",
      "status_override",
    ]) {
      const input = form("content");
      input.set(field, "strongly-supported");
      expect((await run("content", IDLE, input)).status).toBe("invalid");
    }
    expect(calls).toEqual([]);
  });

  test("offers only supported whole-object content controls and never broadens a version pin", async () => {
    for (const [kind, target] of [
      ["commentary", "P-4DSP/COM-1"],
      ["relation", "P-4DSP/C-1@1-implies-C-2@1"],
      ["claim", "P-4DSP/C-12@2"],
      ["problem", "P-4DSP/C-12"],
      ["claim", "P-4DSP"],
      ["hypothesis", "P-4DSP/C-12"],
      ["gap", "P-4DSP/G-1/extra"],
      ["evidence", "P-4DSP/E-1\n"],
    ]) {
      const input = form("content");
      input.set("target_kind", kind!);
      input.set("target_id", target!);
      expect((await run("content", IDLE, input)).status).toBe("invalid");
    }
    const ban = form("content");
    ban.set("action", "ban_sponsor");
    expect((await run("content", IDLE, ban)).status).toBe("invalid");
    expect(calls).toEqual([]);
  });

  test("dispatches every supported whole-object kind with the exact target and receipt", async () => {
    for (const [kind, target] of [
      ["problem", "P-4DSP"],
      ["claim", "P-4DSP/C-12"],
      ["hypothesis", "P-4DSP/H-01ARZ3NDEKTSV4RRFFQ69G5FAV"],
      ["evidence", "P-4DSP/E-1"],
      ["review", "P-4DSP/R-1"],
      ["dead_end", "P-4DSP/DE-1"],
      ["gap", "P-4DSP/G-1"],
      ["citation", "P-4DSP/L-1"],
      ["question", "P-4DSP/Q-1"],
      ["conflict", "P-4DSP/CF-1"],
      ["synthesis", "P-4DSP/SYNTH-1"],
      ["retraction", "P-4DSP/R-2"],
      ["commentary", "P-4DSP/COMM-0123456789abcdef"],
    ] as const) {
      const input = form("content");
      input.set("target_kind", kind);
      input.set("target_id", target);
      result = { ok: true, data: { ...receipts.content, target_id: target } };
      const state = await run("content", IDLE, input);
      expect(state.status).toBe("committed");
      expect(calls.at(-1)).toEqual({
        kind: "content",
        operator: OPERATOR,
        key: KEY,
        request: {
          ...commands.content,
          target_kind: kind,
          target_id: target,
          step_up_authenticated_at: authTime,
        },
      });
    }
    expect(calls).toHaveLength(13);
  });

  test("lost responses retain the exact request and key; retries do not create a new command", async () => {
    result = { ok: false, reason: "unreachable" };
    const firstSignIn = authTime - 60;
    authTime = firstSignIn;
    const first = await run("content");
    expect(first.status).toBe("unconfirmed");
    // Signing in again in between does not make the retry a different decision.
    authTime = firstSignIn + 60;
    result = { ok: true, data: receipts.content };
    const replay = await run("content", first);
    expect(replay.status).toBe("committed");
    expect(calls).toEqual(
      [firstSignIn, authTime].map((signIn) => ({
        kind: "content",
        operator: OPERATOR,
        request: { ...commands.content, step_up_authenticated_at: signIn },
        key: KEY,
      })),
    );
    await run("content", replay);
    expect(calls).toHaveLength(3);
    expect(calls[2]).toEqual(calls[1]);
  });

  test("caller-supplied success state cannot replace a durable Worker receipt", async () => {
    const forged: AdminModerationState = {
      status: "committed",
      message: "Forged success must not appear",
      attempt: { kind: "content", key: KEY, request: commands.content },
      receipt: { kind: "content", result: { ...receipts.content, audit_event_id: "OA-forged" } },
    };
    result = { ok: false, reason: "unreachable" };
    const state = await run("content", forged);
    expect(state.status).toBe("unconfirmed");
    expect(state).not.toHaveProperty("receipt");
    expect(JSON.stringify(state)).not.toContain("OA-forged");
    expect(calls).toEqual([
      {
        kind: "content",
        operator: OPERATOR,
        request: { ...commands.content, step_up_authenticated_at: authTime },
        key: KEY,
      },
    ]);
  });

  test("an ambiguous decision cannot change its target, reason, action or retry key", async () => {
    throws = true;
    const first = await run("content");
    expect(first.status).toBe("unconfirmed");
    expect(JSON.stringify(first)).not.toContain("PRIVATE_BACKEND_FAILURE");
    for (const [field, value] of [
      ["target_id", "P-4DSP/C-13"],
      ["reason", "A different reviewed rationale."],
      ["action", "restore"],
      ["idempotency_key", "different-key"],
    ]) {
      const input = form("content");
      input.set(field!, value!);
      const next = await run("content", first, input);
      expect(next.status).toBe("unconfirmed");
      expect("attempt" in next && next.attempt).toEqual("attempt" in first && first.attempt);
    }
    expect(calls).toHaveLength(1);
  });

  test("a malformed or foreign receipt cannot be shown as success", async () => {
    for (const [kind, body] of [
      ["quarantine", { ...receipts.quarantine, case_id: "another-case" }],
      ["quarantine", { ...receipts.quarantine, decision: "confirm_rejection" }],
      ["report", { ...receipts.report, report_id: "another-report" }],
      ["report", { ...receipts.report, resolution: "uphold" }],
      ["content", { ...receipts.content, target_id: "P-OTHER/C-1" }],
      ["content", { ...receipts.content, action: "restore" }],
      ["content", { ...receipts.content, audit_event_id: "" }],
      ["area", { ...receipts.area, area_id: "number-theory" }],
      ["area", { ...receipts.area, new_title: "Other intent" }],
      ["removal", { ...receipts.removal, target_id: "P-4DSP/C-12" }],
      ["removal", { ...receipts.removal, target_kind: "problem" }],
      ["removal", { ...receipts.removal, category: "legal" }],
      ["removal", { ...receipts.removal, removal_id: "" }],
    ] as const) {
      result = { ok: true, data: body };
      const state = await run(kind);
      expect(state.status).toBe("unconfirmed");
      expect(state).not.toHaveProperty("receipt");
    }
  });

  test("distinguishes unconfigured, refused and unavailable responses without reflecting internal details", async () => {
    for (const [failure, status] of [
      [{ ok: false, reason: "unconfigured" }, "refused"],
      [{ ok: false, reason: "refused", status: 403 }, "refused"],
      [{ ok: false, reason: "refused", status: 409 }, "refused"],
      [{ ok: false, reason: "refused", status: 503 }, "unconfirmed"],
    ] as const) {
      result = { ...failure, detail: "PRIVATE_OPERATOR_ERROR" };
      const state = await run("content");
      expect(state.status).toBe(status);
      expect(JSON.stringify(state)).not.toContain("PRIVATE_OPERATOR_ERROR");
      expect(state).not.toHaveProperty("receipt");
    }
  });

  test("unavailable queues and audit history do not masquerade as empty state", async () => {
    for (const source of ["unconfigured", "unreachable"] as const) {
      queueState = source;
      const html = renderToStaticMarkup(await AdminPage());
      expect(html).toContain("Pending case counts are unknown");
      expect(html).toContain("Pending report counts are unknown");
      expect(html).toContain("This does not mean that no decisions were recorded");
      expect(html).not.toContain("No items currently pending quarantine review");
      expect(html).not.toContain("No pending reports are available to you");
      expect(html).not.toContain("No audit entries are available to you");
    }
    queueState = "ok";
    const html = renderToStaticMarkup(await AdminPage());
    expect(html).toContain("No items currently pending quarantine review");
    expect(html).toContain("No pending reports are available to you");
    expect(html).toContain("No audit entries are available to you");
    expect(html).toContain("The latest 100 actions you can view");
  });

  test("the queue shows the operator the verdict an outage hid, and the score bands", async () => {
    const outage = {
      id: CASE,
      target_id: "P-4DSP/promote",
      created_at: AT,
      coarse_category: "provider-unavailable",
      decision_path: "provider-error-fail-closed",
      provider_status: "error",
      input_digest: "a".repeat(64),
      context_frontier_digest: "b".repeat(64),
      model_version: "unavailable",
      policy_version: "unavailable",
      configuration_digest: "c".repeat(64),
      reviewer_state: "pending-operator-review",
      appeal_status: "none",
    } as const;
    queueItems = [outage];
    const before = renderToStaticMarkup(await AdminPage());
    expect(before).toContain(CASE);
    expect(before).not.toContain("Screened again after the outage");
    expect(before).not.toContain("Score bands");

    queueItems = [
      {
        ...outage,
        later_screening: {
          observed_at: "2026-11-09T00:05:00.000Z",
          verdict: "reject",
          coarse_category: "injection",
          same_context: false,
          category_score_bands: { injection: "high", harassment: "low" },
        },
      },
    ];
    const after = renderToStaticMarkup(await AdminPage());
    expect(after).toContain("Screened again after the outage:</strong> refused");
    expect(after).toContain("2026-11-09T00:05:00.000Z");
    expect(after).toContain("Score bands: injection high · harassment low");
    expect(after).toContain("public context had changed by then");
  });

  test("a report's form says before the decision what it changes for readers (ejsx.30)", () => {
    const report = (dismissOnly: boolean) =>
      renderToStaticMarkup(
        <controls.AdminModerationControl
          operatorId={OPERATOR}
          kind="report"
          initialKey={KEY}
          targets={[{ id: REPORT, label: REPORT }]}
          reportDismissOnly={dismissOnly}
        />,
      );
    for (const [html, effect] of [
      [report(false), "Upholding hides the target from the public pages at once."],
      [report(true), "Dismissing changes nothing about what readers can see."],
    ] as const) {
      const described = /<select[^>]*name="resolution"[^>]*>/
        .exec(html)?.[0]
        .match(/aria-describedby="([^"]+)"/)?.[1];
      expect(described).toBeDefined();
      expect(html).toContain(`<p id="${described}" class="quiet">${effect}`);
    }
    expect(report(false)).toContain("An open integrity report does not keep it hidden.");
    expect(report(true)).not.toContain('value="uphold"');
  });

  test("a removal is sent only for one exact object that was typed twice (r8l)", async () => {
    for (const [field, value] of [
      ["confirm_target_id", "P-4DSP/C-12"],
      ["confirm_target_id", ""],
      ["target_id", "P-4DSP/C-12"],
      ["target_kind", "problem"],
      ["target_kind", "relation"],
      ["category", "spam"],
      ["category", ""],
      ["reason", "too short"],
      ["reason", " ".repeat(30)],
      ["confirmed_review", "no"],
    ] as const) {
      const input = form("removal");
      input.set(field, value);
      const state = await run("removal", IDLE, input);
      expect(state.status, `${field}=${value}`).toBe("invalid");
      expect("message" in state && state.message).toStartWith("Nothing was sent.");
    }
    expect(calls).toEqual([]);
  });

  test("a lost answer asks again for the same removal and never for another (r8l)", async () => {
    result = { ok: false, reason: "unreachable" };
    const lost = await run("removal");
    expect(lost.status).toBe("unconfirmed");
    const other = form("removal");
    other.set("target_id", "P-4DSP/C-13");
    other.set("confirm_target_id", "P-4DSP/C-13");
    expect((await run("removal", lost, other)).status).toBe("unconfirmed");
    expect(calls).toHaveLength(1);
    result = { ok: true, data: receipts.removal };
    expect((await run("removal", lost)).status).toBe("committed");
    expect(calls[1]).toEqual(calls[0]);
  });

  test("a Worker without this command changes nothing, and Agora says so (r8l)", async () => {
    result = { ok: false, reason: "refused", status: 404, problemCode: "ROUTE_NOT_FOUND" };
    const state = await run("removal");
    expect(state.status).toBe("refused");
    expect("message" in state && state.message).toBe(
      "This Worker does not offer this command yet. Nothing was changed. Until it is updated, hide the object instead.",
    );
  });

  test("the removal form says what goes, what stays and that nobody can undo it (r8l)", () => {
    const html = renderToStaticMarkup(
      <removal.ContentRemovalControl operatorId={OPERATOR} initialKey={KEY} />,
    );
    expect(html).toContain("This cannot be undone.");
    expect(html).toContain("private drafts lose the same words and keep the rest");
    expect(html).toContain("If you are not sure, hide the object instead.");
    for (const name of ["target_id", "confirm_target_id", "reason", "confirmed_review"])
      expect(
        html.match(/<(?:input|textarea)[^>]*>/g)?.find((tag) => tag.includes(`name="${name}"`)),
      ).toContain('required=""');
    // Nothing is chosen for the operator.
    for (const name of ["target_kind", "category"])
      expect(html).toMatch(
        new RegExp(`<select[^>]*name="${name}"[^>]*>\\s*<option value="" disabled="" selected="">`),
      );
    for (const kind of ["problem", "claim", "event", "relation"])
      expect(html.includes(`value="${kind}"`), kind).toBe(kind !== "relation");
    expect(html).toContain(`name="idempotency_key" value="${KEY}"`);
  });

  test("the answer names other people's quotes and what a removal cannot reach (r8l)", () => {
    const html = renderToStaticMarkup(<removal.RemovalReport result={receipts.removal} />);
    expect(html).toContain("1 event and 2 stored rows lost their text.");
    expect(html).toContain("<code>CR-01KD5B0000000000000000000A</code>");
    expect(html).toContain("Other people repeat a part of this text.");
    expect(html).toContain("The command did not look everywhere.");
    expect(html).toContain("<li>3 short texts of this object, too common");
    expect(html).toContain("<li>41 long private drafts");
    expect(html).not.toContain("<li>0 ");
    expect(html).toContain("<code>P-4DSP/#12</code>");
    expect(html).toContain("<code>reports: RP-quoting</code>");
    expect(html).toContain("1 stored file is not deleted yet.");
    expect(html).toContain("backups that are older than this removal");
  });

  test("server-rendered controls retain native forms, confirmation, supported choices and a stable retry key", () => {
    const html = renderToStaticMarkup(
      <controls.AdminModerationControl operatorId={OPERATOR} kind="content" initialKey={KEY} />,
    );
    expect(html).toContain("<form");
    expect(html).toContain('name="idempotency_key" value="' + KEY + '"');
    expect(html).toContain('name="confirmed_review"');
    for (const kind of [
      "problem",
      "claim",
      "hypothesis",
      "evidence",
      "review",
      "dead_end",
      "gap",
      "citation",
      "question",
      "conflict",
      "synthesis",
      "retraction",
      "commentary",
    ]) {
      expect(html).toContain(`value="${kind}"`);
    }
    expect(html).not.toContain('value="relation"');
    expect(html).not.toContain('value="ban_sponsor"');
  });
});
