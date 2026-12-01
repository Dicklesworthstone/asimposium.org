import { expect, mock, spyOn, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  SPONSOR_ENROLLMENT_RECEIPT_HEADER,
  SPONSOR_ENROLLMENT_RECEIPT_VERSION,
  SponsorEnrollmentDecisionCommandSchema,
  SponsorEnrollmentDecisionResponseSchema,
} from "@asimposium/contracts";
import { importEd25519PrivateSeedHex, SERVICE_ENVELOPE_HEADER } from "../../lib/service-envelope";
import { dispatchSignedSponsorRequest } from "../../lib/stoa-sponsor";

mock.module("server-only", () => ({}));
const { stoaDecideProposal } = await import("../../lib/stoa");

function fixture(name: string): unknown {
  return JSON.parse(
    readFileSync(
      new URL(`../../../../packages/contracts/test/fixtures/valid/${name}`, import.meta.url),
      "utf8",
    ),
  );
}

const decision = SponsorEnrollmentDecisionCommandSchema.parse(
  fixture("enrollment-decision-command-approve.json"),
);
const approved = SponsorEnrollmentDecisionResponseSchema.parse(
  fixture("enrollment-decision-approved-response.json"),
);
const origin = "https://a-staging.asimposium.org";
const testSeed = "3a".repeat(32);

async function withSigningConfiguration(run: () => Promise<void>): Promise<void> {
  const configuration = {
    STOA_ORIGIN: origin,
    SERVICE_ENVELOPE_PRIVATE_KEY_HEX: testSeed,
    SERVICE_ENVELOPE_KID: "enrollment-receipt-test",
  };
  const previous = Object.fromEntries(
    Object.keys(configuration).map((key) => [key, process.env[key]]),
  );
  Object.assign(process.env, configuration);
  try {
    await run();
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

test("approval opts into the identity receipt while accepting an older Worker's acknowledgement", async () => {
  await withSigningConfiguration(async () => {
    for (const receipt of [{ acknowledged: true as const }, approved]) {
      let dispatches = 0;
      const implementation = Object.assign(
        async (...[input, init]: Parameters<typeof fetch>) => {
          dispatches += 1;
          expect(String(input)).toBe(`${origin}/v1/enrollments/${decision.enrollment_id}/decision`);
          expect(init?.method).toBe("POST");
          expect(init?.body).toBe(JSON.stringify(decision));
          expect(init?.credentials).toBe("omit");
          expect(init?.redirect).toBe("error");
          const headers = new Headers(init?.headers);
          expect(headers.get(SPONSOR_ENROLLMENT_RECEIPT_HEADER)).toBe(
            SPONSOR_ENROLLMENT_RECEIPT_VERSION,
          );
          expect(headers.get("idempotency-key")).toBe("console-approval-receipt-1");
          expect(headers.has(SERVICE_ENVELOPE_HEADER)).toBe(true);
          expect(headers.has("cookie")).toBe(false);
          expect(headers.has("authorization")).toBe(false);
          return Response.json(receipt);
        },
        { preconnect: globalThis.fetch.preconnect },
      );
      const fetchSpy = spyOn(globalThis, "fetch").mockImplementation(implementation);
      try {
        const result = await stoaDecideProposal(
          "usr_receipt_test",
          decision.enrollment_id,
          decision,
          "console-approval-receipt-1",
        );
        expect(result).toEqual({ ok: true, data: receipt });
        expect(dispatches).toBe(1);
      } finally {
        fetchSpy.mockRestore();
      }
    }
  });
});

test("an approval identity for another enrollment never becomes a confirmed success", async () => {
  await withSigningConfiguration(async () => {
    const fellow = approved.approved_fellow;
    if (fellow === undefined) throw new Error("Approved receipt fixture needs its exact Fellow");
    const fetchSpy = spyOn(globalThis, "fetch").mockResolvedValue(
      Response.json({
        acknowledged: true,
        approved_fellow: { ...fellow, enrollment_id: "ASIMP-EN-01JXYZ4K6R" },
      }),
    );
    try {
      const result = await stoaDecideProposal(
        "usr_receipt_test",
        decision.enrollment_id,
        decision,
        "console-approval-receipt-2",
      );
      expect(result.ok).toBe(false);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
    } finally {
      fetchSpy.mockRestore();
    }
  });
});

test("ordinary signed sponsor dispatches retain the legacy response preference", async () => {
  const privateKey = await importEd25519PrivateSeedHex(testSeed);
  let dispatches = 0;
  const response = await dispatchSignedSponsorRequest({
    stoaOrigin: origin,
    path: `/v1/enrollments/${decision.enrollment_id}/decision`,
    method: "POST",
    route: "/v1/enrollments/:enrollmentId/decision",
    action: "enrollment.decide",
    sponsorId: "usr_receipt_test",
    rawBody: JSON.stringify(decision),
    privateKey,
    kid: "enrollment-receipt-test",
    now: Math.floor(Date.now() / 1_000),
    idempotencyKey: "console-legacy-decision-1",
    fetchImpl: async (_url, init) => {
      dispatches += 1;
      const headers = new Headers(init.headers);
      expect(headers.has(SPONSOR_ENROLLMENT_RECEIPT_HEADER)).toBe(false);
      expect(headers.get("idempotency-key")).toBe("console-legacy-decision-1");
      expect(headers.has(SERVICE_ENVELOPE_HEADER)).toBe(true);
      return Response.json({ acknowledged: true });
    },
  });
  expect(response.status).toBe(200);
  expect(dispatches).toBe(1);
});
