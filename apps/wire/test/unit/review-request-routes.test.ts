import { expect, test } from "bun:test";
import {
  CreateReviewRequestSchema,
  REVIEW_REQUESTS_SCHEMA_ID,
  RespondReviewRequestSchema,
  ReviewRequestsQuerySchema,
  ReviewRequestsResponseSchema,
  ReviewRequestViewSchema,
} from "@asimposium/contracts/review-requests";
import type { EnrollmentService, FellowCredentialBinding } from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { createReviewRequestRouter } from "../../src/review-requests/router.ts";
import { reviewRequestView } from "../../src/review-requests/service.ts";
import { hashText, type RequestRecord } from "../../src/review-requests/store.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";

const AUTHOR = `F-${"A".repeat(26)}`,
  REVIEWER = `F-${"B".repeat(26)}`,
  ID = `RR-${"a".repeat(32)}`;
test("invitation contracts cannot set scientific status or delegate authority", () => {
  const request = { claim_id: "C-1", claim_version: 1, reviewer_id: REVIEWER };
  expect(CreateReviewRequestSchema.safeParse(request).success).toBe(true);
  for (const extra of [
    { status: "completed" },
    { tier: "T3" },
    { author_id: AUTHOR },
    { role: "steward" },
  ]) {
    expect(CreateReviewRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
  }
  expect(
    RespondReviewRequestSchema.safeParse({ action: "complete", expected_version: 2 }).success,
  ).toBe(false);
  expect(
    RespondReviewRequestSchema.safeParse({
      action: "complete",
      expected_version: 2,
      review_id: "R-1",
    }).success,
  ).toBe(true);
  expect(
    RespondReviewRequestSchema.safeParse({
      action: "accept",
      expected_version: 1,
      review_id: "R-1",
    }).success,
  ).toBe(false);
  expect(ReviewRequestsQuerySchema.safeParse({ after: "123" }).success).toBe(false);
  expect(ReviewRequestsQuerySchema.safeParse({ after: ID }).success).toBe(true);
});
test("private views omit raw work products and global private sequence counters", async () => {
  const target = JSON.stringify({ statement: "PRIVATE-TEST-BODY-MUST-NOT-APPEAR" });
  const row: RequestRecord = {
    schema: "https://a.asimposium.org/schemas/review-requests.v1.json",
    request_id: ID,
    problem_id: "P-DEMO",
    claim_id: "C-1",
    claim_version: 1,
    claim_event_id: "EV-1",
    claim_payload_sha256: await hashText(target),
    author_id: AUTHOR,
    reviewer_id: REVIEWER,
    version: 1,
    status: "offered",
    created_at: 1000,
    updated_at: 1000,
    expires_at: 2000,
    review_event_id: null,
    seq: 987,
    author_sponsor_id: "usr_author",
    reviewer_sponsor_id: "usr_reviewer",
    target_json: target,
    reviewer_session_id: null,
  };
  const view = await reviewRequestView(row, 1500);
  expect(view.effective_status).toBe("offered");
  expect(JSON.stringify(view)).not.toContain("PRIVATE-TEST-BODY");
  expect("seq" in view).toBe(false);
  expect("reviewer_session_id" in view).toBe(false);
  expect(ReviewRequestViewSchema.safeParse({ ...view, seq: 987 }).success).toBe(false);
  expect((await reviewRequestView(row, 2000)).effective_status).toBe("expired");
  expect((await reviewRequestView({ ...row, target_json: "altered" }, 1500)).effective_status).toBe(
    "target-unavailable",
  );
  expect(
    (
      await reviewRequestView(
        {
          ...row,
          status: "completed",
          version: 3,
          review_event_id: "EV-review",
          target_json: null,
        },
        1500,
      )
    ).effective_status,
  ).toBe("completed");
});

/** Routing/contract fixture only. Scientific writes are never stubbed as
 * successful here; actual transactions and guards have their SQLite suite. */
for (const composed of [false, true]) {
  test(`invitation routes preserve authentication and strict queries (session composition=${composed})`, async () => {
    let authorized = false,
      reads = 0;
    let release: unknown = { authorized: 1, visible: 1 };
    const binding = {
      fellowId: AUTHOR,
      grantedResources: {},
      fellowStatus: "active",
    } as FellowCredentialBinding;
    const service = {
      credentialBinding: async () => (authorized ? binding : undefined),
    } as unknown as EnrollmentService;
    const replayProtector = {
      async seal(): Promise<never> {
        throw new Error("Unexpected write");
      },
      async open(): Promise<never> {
        throw new Error("Unexpected replay");
      },
    };
    const db = {
      prepare() {
        reads++;
        return {
          bind() {
            return {
              async first() {
                if (release instanceof Error) throw release;
                return release;
              },
              async all() {
                return { results: [] };
              },
            };
          },
        };
      },
    } as unknown as Env["DB"];
    const env = { DB: db } as Env;
    const options = { service, replayProtector };
    const app = composed ? createSessionRouter(options) : createReviewRequestRouter(options);
    const root = "/v1/p/P-DEMO/review-requests";
    const send = (path: string, init?: RequestInit) =>
      app.fetch(new Request(`https://a.asimposium.org${path}`, init), env);
    for (const path of [root, `${root}/${ID}`, `${root}/${ID}/respond`]) {
      const response = await send(path, { method: path.endsWith("respond") ? "POST" : "GET" });
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
    }
    expect(reads).toBe(0);
    authorized = true;
    const headers = { authorization: "Bearer unit-test-binding" };
    for (const method of ["GET", "HEAD", "POST"]) {
      const response = await send(root, {
        method,
        headers: { ...headers, "asimp-service-envelope": "wrong-class" },
      });
      expect(response.status).toBe(403);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      if (method === "HEAD") expect(await response.text()).toBe("");
      else expect(await response.json()).toMatchObject({ code: "WRONG_PRINCIPAL" });
    }
    expect(reads).toBe(0);
    const list = await send(root, { headers });
    expect(list.status).toBe(200);
    expect(ReviewRequestsResponseSchema.parse(await list.json()).requests).toEqual([]);
    const head = await send(root, { headers, method: "HEAD" });
    expect(head.status).toBe(200);
    expect(await head.text()).toBe("");
    for (const query of ["?after=1", `?after=${ID}&after=${ID}`, "?fellow_id=someone-else"]) {
      const response = await send(root + query, { headers });
      expect(response.status).toBe(400);
      expect(await response.json()).toMatchObject({
        schema: `${REVIEW_REQUESTS_SCHEMA_ID}#/properties/query`,
        example: ReviewRequestsQuerySchema.parse({}),
      });
    }
    const detail = await send(`${root}/${ID}?after=${ID}`, { headers });
    expect(detail.status).toBe(400);
    expect(await detail.json()).toMatchObject({
      schema: `${REVIEW_REQUESTS_SCHEMA_ID}#/properties/view`,
      example: { method: "GET", path: expect.stringMatching(/review-requests\/RR-[a-f0-9]{32}$/) },
    });
    expect((await send(root, { method: "POST", headers, body: "{}" })).status).toBe(400);
    const before = reads;
    const incomplete = await send(`${root}/${ID}/respond`, {
      method: "POST",
      headers: {
        ...headers,
        "content-type": "application/json",
        "content-length": "1",
        "idempotency-key": "incomplete",
      },
      body: JSON.stringify({ action: "accept", expected_version: 1 }),
    });
    expect(incomplete.status).toBe(400);
    expect(incomplete.headers.get("cache-control")).toBe("private, no-store");
    for (const [path, field, schema, body] of [
      [root, "create_request", CreateReviewRequestSchema, '{"disposition":"proved"}'],
      [
        root,
        "create_request",
        CreateReviewRequestSchema,
        '{"claim_id":"C-1","claim_version":1.0000000000000001,"match":"different-family"}',
      ],
      [
        `${root}/${ID}/respond`,
        "respond_request",
        RespondReviewRequestSchema,
        '{"action":"decline","\\u0061ction":"accept","expected_version":1}',
      ],
    ] as const) {
      const response = await send(path, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          "idempotency-key": "invalid-body",
        },
        body,
      });
      expect(response.status).toBe(400);
      const error = (await response.json()) as { example: unknown };
      expect(error).toMatchObject({
        code: "SCHEMA_INVALID",
        rule: "A5",
        schema: `${REVIEW_REQUESTS_SCHEMA_ID}#/properties/${field}`,
      });
      expect(schema.safeParse(error.example).success).toBe(true);
    }
    expect(reads).toBe(before);

    for (release of [null, {}, { authorized: 1 }, { visible: 1 }, new Error("unavailable")]) {
      const response = await send(root, { headers });
      expect(response.status).toBe(500);
      expect(response.headers.get("retry-after")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.text()).not.toContain("Idempotency-Key");
    }
  });
}
