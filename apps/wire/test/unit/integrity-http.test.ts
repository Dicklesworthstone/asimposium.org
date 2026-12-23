import { afterEach, expect, test } from "bun:test";
import { AdminReportResolutionRequestSchema, ProblemDocumentSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { createIntegrityCaseRouter } from "../../src/moderation/integrity-http.ts";
import { openIntegrityCase } from "../../src/moderation/integrity-store.ts";
import { operatorReportResolution } from "../../src/moderation/operator-http.ts";
import {
  FELLOW,
  INTEGRITY_OPERATOR,
  INTEGRITY_REPORTER,
  INTEGRITY_RESPONSE,
  integrityCaseFixture,
  openRequest,
  resolveRequest,
  SPONSOR,
} from "../support/integrity-cases.ts";
import { signedInNow } from "../support/operator-sign-in.ts";

type Fixture = Awaited<ReturnType<typeof integrityCaseFixture>>;
const fixtures: Fixture[] = [];
afterEach(() => {
  for (const f of fixtures.splice(0)) f.sql.close();
});
async function setup() {
  const f = await integrityCaseFixture();
  fixtures.push(f);
  await f.publish();
  const reported = await f.report();
  return { ...f, reportId: reported.report_id };
}
const OPERATOR_PATH = "/v1/operators/integrity/cases";
const SPONSOR_PATH = "/v1/sponsors/integrity/cases";

test("private integrity HTTP binds each signed action and preserves sponsor-only history access", async () => {
  const f = await setup();
  let sponsorId = SPONSOR;
  const verified: string[] = [];
  const app = createIntegrityCaseRouter({
    db: f.db,
    verifiedOperator: async (request, route, action) => {
      verified.push(`${route} ${action}`);
      return {
        principal: {
          type: "operator",
          operatorId: INTEGRITY_OPERATOR,
          serviceEnvelopeKid: "fixture",
        },
        rawBody: new Uint8Array(await request.arrayBuffer()),
      };
    },
    verifiedSponsor: async (request, route, action) => {
      verified.push(`${route} ${action}`);
      return {
        principal: { type: "sponsor", sponsorId },
        rawBody: new Uint8Array(await request.arrayBuffer()),
      };
    },
  });
  async function post(path: string, body: unknown, expected: number, key = "http-integrity") {
    const response = await app.request(`https://a.asimposium.org${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
    expect(response.status).toBe(expected);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    const data = (await response.json()) as Record<string, unknown>;
    if (expected >= 400) expect(ProblemDocumentSchema.safeParse(data).success).toBe(true);
    return data;
  }
  const opened = await post(`${OPERATOR_PATH}/open`, openRequest(f.reportId), 200);
  const read = { case_id: opened.case_id };
  const detail = await post(`${SPONSOR_PATH}/read`, read, 200);
  expect(detail.report_id).toBeUndefined();
  sponsorId = "usr_integrity_other";
  await post(`${SPONSOR_PATH}/read`, read, 404);
  const responseBody = {
    case_id: opened.case_id,
    expected_revision: 1,
    response: INTEGRITY_RESPONSE,
  };
  await post(`${SPONSOR_PATH}/respond`, responseBody, 404, "foreign");
  sponsorId = SPONSOR;
  const replied = await post(`${SPONSOR_PATH}/respond`, responseBody, 200, "own");
  expect(replied.revision).toBe(2);
  expect(await post(`${SPONSOR_PATH}/respond`, responseBody, 200, "own")).toEqual(replied);
  const stale = await post(`${SPONSOR_PATH}/respond`, responseBody, 409, "new-key-stale-version");
  expect(stale.code).toBe("OBJECT_VERSION_CONFLICT");
  await post(`${SPONSOR_PATH}/query`, {}, 200);
  await post(`${OPERATOR_PATH}/read`, read, 200);
  await post(`${OPERATOR_PATH}/query`, {}, 200);
  expect(verified).toContain(`${OPERATOR_PATH}/open operator.integrity.cases.open`);
  expect(verified).toContain(`${SPONSOR_PATH}/respond sponsor.integrity.cases.respond`);
  expect(verified).toContain(`${SPONSOR_PATH}/read sponsor.integrity.cases.read`);
});

test("private operator reads exclude both parties before pagination and follow transfers", async () => {
  const f = await setup();
  const request = openRequest(f.reportId);
  const first = await openIntegrityCase(f.db, INTEGRITY_OPERATOR, request, "first");
  const other = "usr_integrity_other";
  const report = await f.report("C-1@1", other);
  const second = await openIntegrityCase(
    f.db,
    INTEGRITY_OPERATOR,
    openRequest(report.report_id),
    "second",
  );
  let operatorId = INTEGRITY_OPERATOR;
  const app = createIntegrityCaseRouter({
    db: f.db,
    verifiedOperator: async (request) => ({
      principal: { type: "operator", operatorId, serviceEnvelopeKid: "fixture" },
      rawBody: new Uint8Array(await request.arrayBuffer()),
    }),
  });
  async function post(operation: string, body: unknown, status = 200) {
    const result = await app.request(`https://a.asimposium.org${OPERATOR_PATH}/${operation}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "conflict-check" },
      body: JSON.stringify(body),
    });
    expect(result.status).toBe(status);
    expect(result.headers.get("cache-control")).toBe("private, no-store");
    return result.json();
  }
  await f.publish("C-2");
  const pending = await f.report("C-2@1");
  operatorId = SPONSOR;
  const refused = await post("open", openRequest(pending.report_id), 403);
  expect(ProblemDocumentSchema.parse(refused).code).toBe("WRITE_REFUSED");
  const dismiss = (operator: string, db = f.db) =>
    operatorReportResolution(
      db,
      operator,
      {
        report_id: pending.report_id,
        resolution: "dismiss",
        reason: "The publication has adequate attribution.",
        ...signedInNow(),
      },
      "dismiss-pending",
    );
  const denied = await dismiss(SPONSOR);
  expect(denied.status).toBe(404);
  expect(denied.headers.get("cache-control")).toBe("private, no-store");
  const problem = ProblemDocumentSchema.parse(await denied.json());
  expect(problem.code).toBe("MODERATION_TARGET_NOT_FOUND");
  const example = AdminReportResolutionRequestSchema.parse(
    "example" in problem ? problem.example : undefined,
  );
  expect(example.reason).not.toContain("adequate attribution");
  expect((await dismiss(INTEGRITY_OPERATOR)).status).toBe(200);
  expect(await (await dismiss(SPONSOR)).json()).toEqual(problem);
  expect(await post("open", openRequest(pending.report_id), 403)).toEqual(refused);
  operatorId = INTEGRITY_OPERATOR;
  expect(await post("query", { limit: 1 })).toMatchObject({ has_more: true });
  for (const [reporter, own, visible] of [
    [INTEGRITY_REPORTER, first, second],
    [other, second, first],
  ] as const) {
    operatorId = reporter;
    await post("read", { case_id: own.case_id }, 404);
    for (const revision of [1, 2]) {
      const denied = await post("resolve", resolveRequest(own.case_id, revision), 404);
      expect(ProblemDocumentSchema.parse(denied).code).toBe("MODERATION_TARGET_NOT_FOUND");
    }
    await post("read", { case_id: visible.case_id });
    expect(await post("query", { limit: 1 })).toMatchObject({
      cases: [{ case_id: visible.case_id }],
      has_more: false,
      next_cursor: null,
    });
  }
  const now = Date.now();
  f.sql
    .query(`INSERT INTO sponsor_fellow_transfers
      (transfer_id,fellow_id,source_sponsor_id,target_sponsor_id,status,transfer_manifest_json,
       request_digest,created_at,expires_at,resolved_at)
      VALUES(?,?,?,?,'accepted','{}',?,?,?,?)`)
    .run(
      `TRF-${"A".repeat(26)}`,
      FELLOW,
      SPONSOR,
      INTEGRITY_OPERATOR,
      "a".repeat(64),
      now,
      now + 1000,
      now,
    );
  // The operator was eligible at the start of the request. The transfer
  // completes between the eligibility query and the stored receipt read.
  let transferred = false;
  const duringReplay = {
    prepare(sql: string) {
      if (!transferred && sql.includes("FROM operator_command_receipts")) {
        f.sql
          .query("UPDATE enrollment_fellows SET sponsor_id = ? WHERE fellow_id = ?")
          .run(INTEGRITY_OPERATOR, FELLOW);
        transferred = true;
      }
      return f.db.prepare(sql);
    },
  } as D1Database;
  const replay = await dismiss(INTEGRITY_OPERATOR, duringReplay);
  expect(transferred).toBe(true);
  expect(replay.status).toBe(404);
  expect(await replay.json()).toEqual(problem);
  for (operatorId of [INTEGRITY_OPERATOR, SPONSOR]) {
    await post("read", { case_id: first.case_id }, 404);
    expect(await post("query", {})).toMatchObject({ cases: [], has_more: false });
  }
  await expect(openIntegrityCase(f.db, INTEGRITY_OPERATOR, request, "first")).rejects.toThrow(
    "NOT_FOUND",
  );
  await expect(
    openIntegrityCase(
      f.db,
      INTEGRITY_OPERATOR,
      {
        ...request,
        public_notice: !request.public_notice,
      },
      "first",
    ),
  ).rejects.toThrow("NOT_FOUND");
  expect((await dismiss(INTEGRITY_OPERATOR)).status).toBe(404);
});

test("only authenticated signed bytes are parsed, never the unsigned transport body", async () => {
  const f = await setup();
  const opened = await openIntegrityCase(f.db, INTEGRITY_OPERATOR, openRequest(f.reportId), "seed");
  const app = createIntegrityCaseRouter({
    db: f.db,
    verifiedSponsor: async () => ({
      principal: { type: "sponsor", sponsorId: SPONSOR },
      rawBody: new TextEncoder().encode(JSON.stringify({ case_id: opened.case_id })),
    }),
  });
  const response = await app.request(`https://a.asimposium.org${SPONSOR_PATH}/read`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ case_id: `IC-${"0".repeat(26)}`, sponsor_id: "usr_foreign" }),
  });
  expect(response.status).toBe(200);
  expect(((await response.json()) as { case: { case_id: string } }).case.case_id).toBe(
    opened.case_id,
  );
});

test("missing authority, wrong human role, schema drift and stale operator auth fail privately", async () => {
  const f = await setup();
  const unavailable = createIntegrityCaseRouter({ db: f.db });
  const send = (app: ReturnType<typeof createIntegrityCaseRouter>, path: string, body: unknown) =>
    app.request(`https://a.asimposium.org${path}`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "refusal" },
      body: JSON.stringify(body),
    });
  const missing = await send(unavailable, `${OPERATOR_PATH}/open`, openRequest(f.reportId));
  expect(missing.status).toBe(503);
  // A missing setting waits for the operator, not for the clock.
  expect(missing.headers.get("retry-after")).toBeNull();
  expect(missing.headers.get("cache-control")).toBe("private, no-store");
  const app = createIntegrityCaseRouter({
    db: f.db,
    verifiedOperator: async (request) => ({
      principal: {
        type: "operator",
        operatorId: INTEGRITY_OPERATOR,
        serviceEnvelopeKid: "fixture",
      },
      rawBody: new Uint8Array(await request.arrayBuffer()),
    }),
    verifiedSponsor: async (request) => ({
      principal: {
        type: "operator",
        operatorId: INTEGRITY_OPERATOR,
        serviceEnvelopeKid: "fixture",
      },
      rawBody: new Uint8Array(await request.arrayBuffer()),
    }),
  });
  for (const [path, body, status, code] of [
    [`${SPONSOR_PATH}/query`, {}, 403, "WRONG_PRINCIPAL"],
    [`${OPERATOR_PATH}/query?limit=20`, {}, 422, "SCHEMA_INVALID"],
    [
      `${OPERATOR_PATH}/open`,
      { ...openRequest(f.reportId), subject_sponsor_id: SPONSOR },
      422,
      "SCHEMA_INVALID",
    ],
    [
      `${OPERATOR_PATH}/open`,
      { ...openRequest(f.reportId), auth_issued_at: 0 },
      403,
      "STEP_UP_REQUIRED",
    ],
  ] as const) {
    const response = await send(app, path, body);
    expect(response.status).toBe(status);
    expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
    expect(ProblemDocumentSchema.parse(await response.json()).code).toBe(code);
  }
  expect(f.sql.query("SELECT COUNT(*) AS n FROM integrity_cases").get()).toEqual({ n: 0 });
});

test("fresh operator authentication can renew a retry without replacing its accepted intent", async () => {
  const f = await setup();
  const app = createIntegrityCaseRouter({
    db: f.db,
    verifiedOperator: async (request) => ({
      principal: {
        type: "operator",
        operatorId: INTEGRITY_OPERATOR,
        serviceEnvelopeKid: "fixture",
      },
      rawBody: new Uint8Array(await request.arrayBuffer()),
    }),
  });
  const send = (body: unknown) =>
    app.request(`https://a.asimposium.org${OPERATOR_PATH}/open`, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "fresh-retry" },
      body: JSON.stringify(body),
    });
  const request = openRequest(f.reportId);
  const first = await send({ ...request, auth_issued_at: request.auth_issued_at - 1 });
  expect(first.status).toBe(200);
  const receipt = await first.json();
  const replay = await send(request);
  expect(replay.status).toBe(200);
  expect(await replay.json()).toEqual(receipt);
  const changed = await send({ ...request, concern: "plagiarism" });
  expect(changed.status).toBe(409);
  expect(ProblemDocumentSchema.parse(await changed.json()).code).toBe("IDEMPOTENCY_CONFLICT");
});
