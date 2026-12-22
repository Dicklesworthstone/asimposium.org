import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import {
  PRODUCTION_STOA_ORIGIN,
  ProblemDocumentSchema,
  PROJECTION_DOCTOR_TABLES,
  type ProjectionDoctorReport,
} from "@asimposium/contracts";
import { renderToStaticMarkup } from "react-dom/server";
import { payloadDigest, SERVICE_ENVELOPE_HEADER } from "../../lib/service-envelope";

mock.module("server-only", () => ({}));

const OPERATOR = "usr_1234567890abcdef";
const PROBLEM = "P-4DSP";
const REASON = "The claim list misses a row that the log has.";
const AUDIT = "OA-00000000000000000000000001";
const report: ProjectionDoctorReport = {
  problem_id: PROBLEM,
  mode: "dry-run",
  source_cursor: 12,
  status: "drift",
  tables: PROJECTION_DOCTOR_TABLES.map((table) => ({ table, rebuilt_rows: 1, live_rows: 1 })),
  drift: [
    { table: "claim_versions", key: "P-4DSP@C-1@1", kind: "missing_row" },
    { table: "claims", key: "P-4DSP@C-2", kind: "column", column: "status" },
    { table: "reviews", key: "P-4DSP@R-9", kind: "orphan_row" },
  ],
  drift_count: 3,
  drift_truncated: false,
  unreplayable_events: 0,
  integrity: {
    events: 12, chain_sound: true, backfill_pending: false, head_matches: true,
    content_mismatches: 0, redacted: 0, checkpoint: null, sound: true,
  },
  repairable: false,
};
const health = { problem_id: PROBLEM, mode: "dry-run", health: { searchable: 4, indexed: 3, missing: 1, stale: 0 } };
const repaired = {
  problem_id: PROBLEM, mode: "repair", source_cursor: 12, inserted: 2, status: "consistent", audit_event_id: AUDIT,
};
const rebuilt = {
  problem_id: PROBLEM, mode: "rebuild",
  before: { searchable: 4, indexed: 3, missing: 1, stale: 0 },
  after: { searchable: 4, indexed: 4, missing: 0, stale: 0 },
  audit_event_id: AUDIT,
};

const envKeys = [
  "STOA_ORIGIN", "SERVICE_ENVELOPE_PRIVATE_KEY_HEX", "SERVICE_ENVELOPE_KID", "OPERATOR_PRINCIPAL_IDS",
] as const;
const previousEnv = new Map(envKeys.map((key) => [key, process.env[key]]));
const realFetch = globalThis.fetch;
let realAuth: typeof import("../../auth");
let actions: typeof import("../../app/admin/maintenance/actions");
let page: typeof import("../../app/admin/maintenance/page").default;
let identity: string | null;
let signIn: number;
const answers = new Map<string, () => Response>();
const calls: { method: string; path: string; body: string; claims: Record<string, unknown> }[] = [];

const REPORT = `/v1/operators/problems/${PROBLEM}/projections`;
const INDEX = `/v1/operators/problems/${PROBLEM}/search-index`;

beforeAll(async () => {
  realAuth = { ...(await import("../../auth")) };
  mock.module("@/auth", () => ({
    ...realAuth,
    auth: async () => (identity === null ? null : { user: { id: identity }, authIssuedAt: signIn }),
    signIn: async () => {},
  }));
  actions = await import("../../app/admin/maintenance/actions");
  page = (await import("../../app/admin/maintenance/page")).default;
});
beforeEach(() => {
  identity = OPERATOR;
  signIn = Math.floor(Date.now() / 1000) - 5;
  process.env.STOA_ORIGIN = PRODUCTION_STOA_ORIGIN;
  process.env.SERVICE_ENVELOPE_PRIVATE_KEY_HEX = "24".repeat(32);
  process.env.SERVICE_ENVELOPE_KID = "maintenance-test";
  process.env.OPERATOR_PRINCIPAL_IDS = OPERATOR;
  calls.length = 0;
  answers.clear();
  answers.set(REPORT, () => Response.json(report));
  answers.set(INDEX, () => Response.json(health));
  answers.set(`${REPORT}/repair`, () => Response.json(repaired));
  answers.set(`${INDEX}/rebuild`, () => Response.json(rebuilt));
  globalThis.fetch = mock(async (url: string | URL | Request, init?: RequestInit) => {
    const path = new URL(String(url)).pathname;
    calls.push({
      method: init?.method ?? "GET",
      path,
      body: typeof init?.body === "string" ? init.body : "",
      claims: JSON.parse(new Headers(init?.headers).get(SERVICE_ENVELOPE_HEADER) ?? "{}").claims,
    });
    const answer = answers.get(path);
    if (answer === undefined) throw new Error(`no answer for ${path}`);
    return answer();
  }) as unknown as typeof fetch;
});
afterAll(() => {
  globalThis.fetch = realFetch;
  mock.module("@/auth", () => realAuth);
  for (const [key, value] of previousEnv) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function form(changes: Readonly<Record<string, string | null>> = {}): FormData {
  const data = new FormData();
  const fields = { expected_operator_id: OPERATOR, problem_id: PROBLEM, reason: REASON, confirmed: "yes", ...changes };
  for (const [name, value] of Object.entries(fields)) if (value !== null) data.set(name, value);
  return data;
}
const idle = { status: "idle" } as const;
const show = async (query: Record<string, string | string[]> = { problem: PROBLEM }) =>
  renderToStaticMarkup(await page({ searchParams: Promise.resolve(query) }));
/** The document passes the contract, so it is one the Worker could send. */
const refusal = (status: number, code: string, extensions: Record<string, unknown> = {}) => () =>
  Response.json(
    ProblemDocumentSchema.parse({
      type: "https://asimposium.org/errors/" + code,
      title: "Refused",
      status,
      code,
      detail: "PRIVATE_WORKER_DETAIL",
      fix_hint: "Read the report.",
      ...extensions,
    }),
    { status, headers: { "content-type": "application/problem+json" } },
  );

test("both commands sign the reason and the session's sign-in time for the exact problem", async () => {
  for (const [run, path, action] of [
    [actions.repairProjectionsAction, `${REPORT}/repair`, "operator.projections.repair"],
    [actions.rebuildSearchIndexAction, `${INDEX}/rebuild`, "operator.search-index.rebuild"],
  ] as const) {
    calls.length = 0;
    const state = await run(idle, form({ reason: `  ${REASON}  ` }));
    expect(state).toMatchObject({ status: "done", auditEventId: AUDIT });
    const body = JSON.stringify({ reason: REASON, step_up_authenticated_at: signIn });
    expect(calls).toEqual([
      {
        method: "POST",
        path,
        body,
        claims: expect.objectContaining({
          principal_type: "operator", principal_id: OPERATOR, action,
          route: path.replace(PROBLEM, ":problemId"),
          payload_sha256: await payloadDigest(body),
        }),
      },
    ]);
  }
});

test("a repair that found nothing missing claims neither a change nor an audit entry", async () => {
  answers.set(`${REPORT}/repair`, () => Response.json({ ...repaired, inserted: 0, audit_event_id: null }));
  const state = await actions.repairProjectionsAction(idle, form());
  expect(state).toMatchObject({ status: "done", auditEventId: null });
  expect(state.status === "done" && state.message).toContain("nothing was inserted");
});

test("no command leaves without the same operator, a recent sign-in, a reason and a confirmation", async () => {
  const run = actions.repairProjectionsAction;
  const now = Math.floor(Date.now() / 1000);
  for (const [who, time] of [
    [null, now], ["usr_fedcba0987654321", now], [OPERATOR, now - 3600], [OPERATOR, now + 45],
  ] as const) {
    identity = who;
    signIn = time;
    expect((await run(idle, form())).status).toBe("refused");
  }
  identity = OPERATOR;
  signIn = now;
  process.env.OPERATOR_PRINCIPAL_IDS = `${OPERATOR},usr_fedcba0987654321`;
  expect((await run(idle, form({ expected_operator_id: "usr_fedcba0987654321" }))).status).toBe("refused");
  const twice = form();
  twice.append("problem_id", "P-OTHER");
  expect((await run(idle, twice)).status).toBe("refused");
  expect((await run(idle, form({ step_up_authenticated_at: String(now) }))).status).toBe("refused");
  for (const changes of [
    { confirmed: null }, { reason: "short" }, { reason: " ".repeat(40) }, { reason: "x".repeat(1001) },
    { problem_id: "../private" },
  ] as Record<string, string | null>[]) {
    const state = await run(idle, form(changes));
    expect(state.status).toBe("invalid");
  }
  expect(calls).toEqual([]);
});

test("a refusal says what happened to the rows, and a lost answer claims nothing", async () => {
  for (const [status, code, text] of [
    [409, "PROJECTION_DRIFT_NOT_REPAIRABLE", "changed nothing"],
    [409, "PROJECTION_REBUILD_UNREPLAYABLE", "Nothing was changed"],
    [409, "PROJECTION_LOG_INTEGRITY_FAILED", "Nothing was rebuilt"],
    [409, "PROJECTION_REPAIR_INCOMPLETE", "Missing rows were inserted"],
    [403, "STEP_UP_REQUIRED", "Nothing was changed"],
    [404, "ROUTE_NOT_FOUND", "knows no problem"],
  ] as const) {
    answers.set(`${REPORT}/repair`, refusal(status, code));
    const state = await actions.repairProjectionsAction(idle, form());
    expect(state.status, code).toBe("refused");
    expect(JSON.stringify(state), code).toContain(text);
    expect(JSON.stringify(state)).not.toContain("PRIVATE_WORKER_DETAIL");
  }
  answers.set(`${INDEX}/rebuild`, refusal(422, "SECRET_SHAPED_CONTENT", {
    rule: "P7",
    schema: "https://a.asimposium.org/schemas/sessions.v1.json",
    example: { reason: REASON },
  }));
  const secret = await actions.rebuildSearchIndexAction(idle, form());
  expect(secret).toMatchObject({ status: "invalid", reason: "" });
  for (const answer of [
    refusal(503, "ENROLLMENT_UNAVAILABLE"),
    () => Response.json({ ...rebuilt, problem_id: "P-OTHER" }),
    () => Response.json({ ...rebuilt, after: { ...rebuilt.after, missing: 1 } }),
    () => { throw new Error("PRIVATE_NETWORK_FAILURE"); },
  ]) {
    answers.set(`${INDEX}/rebuild`, answer);
    const state = await actions.rebuildSearchIndexAction(idle, form());
    expect(state.status).toBe("unconfirmed");
    expect(JSON.stringify(state)).not.toContain("PRIVATE_NETWORK_FAILURE");
  }
});

test("the page names every difference and offers a repair only when it can help", async () => {
  const drifted = await show();
  // The page sends both reads at once, so either may arrive first.
  expect(calls.map((call) => `${call.method} ${call.path}`).sort()).toEqual([`GET ${REPORT}`, `GET ${INDEX}`]);
  for (const text of [
    "Stored rows differ from the log.", "P-4DSP@C-1@1", "Missing", "No event behind it", "status</code> differs",
    "it cannot fix this", "The index differs from the searchable claims.",
  ])
    expect(drifted).toContain(text);
  const fieldset = (html: string, legend: string) =>
    /<fieldset([^>]*)>/.exec(html.slice(html.lastIndexOf("<fieldset", html.indexOf(legend))))?.[1];
  expect(fieldset(drifted, "Insert the missing rows")).toContain("disabled");
  expect(fieldset(drifted, "Replace this problem")).not.toContain("disabled");

  const missing = { ...report, drift: [report.drift[0]], drift_count: 1, repairable: true };
  answers.set(REPORT, () => Response.json(missing));
  expect(fieldset(await show(), "Insert the missing rows")).not.toContain("disabled");
  answers.set(REPORT, () => Response.json({ ...report, status: "consistent", drift: [], drift_count: 0, repairable: true }));
  const consistent = await show();
  expect(consistent).toContain("The stored rows equal the log.");
  expect(fieldset(consistent, "Insert the missing rows")).not.toContain("disabled");

  // An old sign-in may read. It may not change anything.
  signIn = Math.floor(Date.now() / 1000) - 3600;
  const readOnly = await show();
  expect(readOnly).toContain("The stored rows equal the log.");
  expect(fieldset(readOnly, "Insert the missing rows")).toContain("disabled");
  expect(fieldset(readOnly, "Replace this problem")).toContain("disabled");
});

test("an unreadable check is never shown as a healthy one", async () => {
  answers.set(REPORT, () => { throw new Error("PRIVATE_NETWORK_FAILURE"); });
  answers.set(INDEX, refusal(404, "ROUTE_NOT_FOUND"));
  const html = await show();
  expect(html).toContain("This check could not be read. That says nothing about the rows.");
  expect(html).toContain("The Worker knows no problem with this identifier.");
  expect(html).not.toContain("The stored rows equal the log.");
  expect(html).not.toContain("The index holds every searchable claim");
  expect(html).not.toContain("PRIVATE_");
  expect(html.match(/<fieldset disabled/g)).toHaveLength(2);
});

test("anonymous visitors, sponsors and malformed queries read nothing", async () => {
  for (const who of [null, "usr_fedcba0987654321"]) {
    identity = who;
    const html = await show();
    expect(html).not.toContain("<textarea");
    expect(html).not.toContain("Stored rows differ");
  }
  identity = OPERATOR;
  for (const query of [{ problem: [PROBLEM, "P-OTHER"] }, { problem: PROBLEM, extra: "x" }, { problem: "../private" }] as const) {
    const html = await show(query as unknown as Record<string, string>);
    expect(html).toContain("Choose one valid problem identifier.");
  }
  expect(calls).toEqual([]);
});
