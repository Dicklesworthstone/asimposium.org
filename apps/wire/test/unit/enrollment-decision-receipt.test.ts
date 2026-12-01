import { describe, expect, test } from "bun:test";
import {
  SPONSOR_ENROLLMENT_RECEIPT_HEADER,
  SPONSOR_ENROLLMENT_RECEIPT_VERSION,
  type SponsorEnrollmentDecision,
  type SponsorEnrollmentDecisionCommand,
  SponsorEnrollmentDecisionResponseSchema,
} from "@asimposium/contracts";
import { createEnrollmentRouter } from "../../src/enrollment/router.ts";
import {
  AesGcmEnrollmentReplayProtector,
  type DecisionAttempt,
  type EnrollmentApprovalCard,
  EnrollmentError,
  type EnrollmentIdempotencyWrite,
  EnrollmentPersistenceError,
  EnrollmentReplayConfigurationError,
  EnrollmentService,
  enrollmentCryptoForTests,
  InMemoryEnrollmentStore,
} from "../../src/enrollment/service.ts";

const sponsor = { type: "sponsor" as const, sponsorId: "usr_receipt_owner" };
const legacyResponseSchema = SponsorEnrollmentDecisionResponseSchema.omit({
  approved_fellow: true,
}).strict();

class ReceiptStore extends InMemoryEnrollmentStore {
  decisionCalls = 0;
  approvalReadsForbidden = false;
  decisionBarrier: (() => Promise<void>) | undefined;
  beforeDeviceDecisionRead: (() => Promise<void>) | undefined;
  failureAfterCommit: EnrollmentError | undefined;

  override async approvalCard(
    enrollmentId: string,
    sponsorId: string,
    now: number,
  ): Promise<EnrollmentApprovalCard> {
    if (this.approvalReadsForbidden) throw new EnrollmentPersistenceError();
    return super.approvalCard(enrollmentId, sponsorId, now);
  }

  override async deviceApprovalCardForDecision(
    enrollmentId: string,
    now: number,
  ): Promise<EnrollmentApprovalCard> {
    await this.beforeDeviceDecisionRead?.();
    return super.deviceApprovalCardForDecision(enrollmentId, now);
  }

  override async decision(
    attempt: DecisionAttempt,
    idempotency?: EnrollmentIdempotencyWrite,
  ): Promise<void> {
    this.decisionCalls += 1;
    await this.decisionBarrier?.();
    await super.decision(attempt, idempotency);
    if (this.failureAfterCommit !== undefined) {
      const failure = this.failureAfterCommit;
      this.failureAfterCommit = undefined;
      throw failure;
    }
  }
}

function fixture(store = new ReceiptStore()) {
  let now = 1_786_800_000_000;
  const protector = new AesGcmEnrollmentReplayProtector(new Uint8Array(32).fill(19));
  const service = new EnrollmentService({
    store,
    clock: { now: () => now },
    replayProtector: protector,
    stoaOrigin: "https://a.asimposium.org",
    agoraOrigin: "https://asimposium.org",
  });
  const app = createEnrollmentRouter({
    service,
    // In-process protocol test, not an authentication or native D1 proof.
    verifiedSponsor: async (request) => ({
      principal: sponsor,
      rawBody: new Uint8Array(await request.arrayBuffer()),
    }),
  });
  return {
    store,
    protector,
    service,
    app,
    now: () => now,
    advance: (milliseconds: number) => {
      now += milliseconds;
    },
  };
}

type Fixture = ReturnType<typeof fixture>;

async function pending(f: Fixture, name = "receipt-fellow") {
  const enrollment = await f.service.mint(sponsor, {
    requested_scopes: ["review", "propose-problems"],
    first_directive: "Read the private brief only after its sponsor assigns it.",
  });
  await f.service.claim({
    enrollment_id: enrollment.enrollmentId,
    secret: enrollment.secret,
    name,
    model: "test-model",
    harness: "test-harness",
  });
  return f.service.approvalCard(sponsor, enrollment.enrollmentId);
}

function receiptFor(card: EnrollmentApprovalCard) {
  return {
    acknowledged: true as const,
    approved_fellow: {
      enrollment_id: card.enrollmentId,
      proposal_id: card.proposalId,
      fellow_id: card.fellowId,
    },
  };
}

function command(card: EnrollmentApprovalCard, f: Fixture): SponsorEnrollmentDecisionCommand {
  return {
    enrollment_id: card.enrollmentId,
    decision: "approve",
    step_up_authenticated_at: Math.floor(f.now() / 1_000),
  };
}

function httpDecision(
  f: Fixture,
  decision: SponsorEnrollmentDecisionCommand,
  preference: string | undefined,
  key = "approval-receipt",
) {
  return f.app.request(`/v1/enrollments/${decision.enrollment_id}/decision`, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "idempotency-key": key,
      ...(preference === undefined ? {} : { [SPONSOR_ENROLLMENT_RECEIPT_HEADER]: preference }),
    },
    body: JSON.stringify(decision),
  });
}

/** Seed a historical sealed receipt through the real store decision transaction. */
async function retainedDecision(
  f: Fixture,
  decision: SponsorEnrollmentDecision,
  response: unknown,
  key: string,
) {
  const enrollmentId = decision.enrollment_id;
  await f.store.decision(
    { enrollmentId, sponsorId: sponsor.sponsorId, decision, now: f.now() },
    {
      scope: "decision",
      principalScope: `sponsor:${sponsor.sponsorId}`,
      key,
      digest: await enrollmentCryptoForTests.sha256Hex(
        JSON.stringify({ sponsor: sponsor.sponsorId, enrollmentId, decision }),
      ),
      now: f.now(),
      encryptedResponse: await f.protector.seal(JSON.stringify(response)),
    },
  );
}

describe("immutable enrollment decision receipts", () => {
  test("returns the exact reviewed proposal and created Fellow without widening its grant", async () => {
    const f = fixture();
    const card = await pending(f);
    const response = await httpDecision(f, command(card, f), SPONSOR_ENROLLMENT_RECEIPT_VERSION);
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("vary")).toBe(SPONSOR_ENROLLMENT_RECEIPT_HEADER);
    expect(SponsorEnrollmentDecisionResponseSchema.parse(await response.json())).toEqual(
      receiptFor(card),
    );
    const fellows = await f.service.fellows(sponsor);
    expect(fellows).toHaveLength(1);
    expect(fellows[0]?.fellowId).toBe(card.fellowId);
    expect(fellows[0]?.grantedScopes).toEqual(["propose-problems", "review"]);
    expect(fellows[0]?.grantedResources.problemBinding).toBeUndefined();
    expect((await f.service.approvalCard(sponsor, card.enrollmentId)).proposalId).toBe(
      card.proposalId,
    );
  });

  test("old clients keep strict acknowledgement-only JSON; opted-in replay recovers the sealed identity", async () => {
    const f = fixture();
    const card = await pending(f);
    const decision = command(card, f);
    const original = await httpDecision(f, decision, undefined);
    expect(original.status).toBe(200);
    expect(legacyResponseSchema.parse(await original.json())).toEqual({ acknowledged: true });

    f.store.approvalReadsForbidden = true;
    for (const preference of [
      SPONSOR_ENROLLMENT_RECEIPT_VERSION,
      "unsupported-receipt-version",
      undefined,
      SPONSOR_ENROLLMENT_RECEIPT_VERSION,
    ]) {
      const replay = await httpDecision(f, decision, preference);
      expect(replay.status).toBe(200);
      const body: unknown = await replay.json();
      if (preference === SPONSOR_ENROLLMENT_RECEIPT_VERSION) {
        expect(SponsorEnrollmentDecisionResponseSchema.parse(body)).toEqual(receiptFor(card));
      } else {
        expect(legacyResponseSchema.parse(body)).toEqual({ acknowledged: true });
      }
    }
    expect(f.store.decisionCalls).toBe(1);
    expect(await f.service.fellows(sponsor)).toHaveLength(1);
  });

  test("a first request with an unknown preference remains compatible", async () => {
    const f = fixture();
    const card = await pending(f);
    const response = await httpDecision(f, command(card, f), "approved-fellow-v2");
    expect(response.status).toBe(200);
    expect(legacyResponseSchema.parse(await response.json())).toEqual({ acknowledged: true });
    const replay = await httpDecision(f, command(card, f), SPONSOR_ENROLLMENT_RECEIPT_VERSION);
    expect(await replay.json()).toEqual(receiptFor(card));
    expect(f.store.decisionCalls).toBe(1);
  });

  test("reduction identifies the exact Fellow while retaining only the reduced scopes", async () => {
    const f = fixture();
    const card = await pending(f);
    const decision: SponsorEnrollmentDecisionCommand = {
      enrollment_id: card.enrollmentId,
      decision: "reduce",
      reduction: { scopes: ["review"] },
      step_up_authenticated_at: Math.floor(f.now() / 1_000),
    };
    const response = await httpDecision(f, decision, SPONSOR_ENROLLMENT_RECEIPT_VERSION);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual(receiptFor(card));
    expect((await f.service.fellows(sponsor))[0]?.grantedScopes).toEqual(["review"]);
    const replay = await httpDecision(f, decision, SPONSOR_ENROLLMENT_RECEIPT_VERSION);
    expect(await replay.json()).toEqual(receiptFor(card));
    expect(f.store.decisionCalls).toBe(1);
  });

  test("denial never emits Fellow identity, including opted-in replay", async () => {
    const f = fixture();
    const card = await pending(f);
    const decision: SponsorEnrollmentDecisionCommand = {
      enrollment_id: card.enrollmentId,
      decision: "deny",
      step_up_authenticated_at: Math.floor(f.now() / 1_000),
    };
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const response = await httpDecision(f, decision, SPONSOR_ENROLLMENT_RECEIPT_VERSION);
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ acknowledged: true });
    }
    expect(await f.service.fellows(sponsor)).toHaveLength(0);
    expect(f.store.decisionCalls).toBe(1);
  });

  test("retained acknowledgement-only approvals replay without inventing a mapping", async () => {
    const f = fixture();
    const card = await pending(f);
    const key = "legacy-approval";
    await retainedDecision(
      f,
      { enrollment_id: card.enrollmentId, decision: "approve" },
      { acknowledged: true },
      key,
    );
    f.store.approvalReadsForbidden = true;
    f.advance(20 * 60 * 1_000);
    const response = await httpDecision(
      f,
      { ...command(card, f), step_up_authenticated_at: 0 },
      SPONSOR_ENROLLMENT_RECEIPT_VERSION,
      key,
    );
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ acknowledged: true });
    expect(f.store.decisionCalls).toBe(1);
  });

  test("receipt replay describes original approval after lifecycle changes and step-up expiry", async () => {
    const f = fixture();
    const card = await pending(f);
    const decision = command(card, f);
    const original = await f.service.decide(sponsor, card.enrollmentId, decision, {
      idempotencyKey: "historical-identity",
    });
    await f.service.transitionFellow(
      sponsor,
      {
        fellow_id: card.fellowId,
        status: "paused",
        confirm: "change-fellow-lifecycle",
        step_up_authenticated_at: Math.floor(f.now() / 1_000),
      },
      { idempotencyKey: "pause-after-approval" },
    );
    f.advance(20 * 60 * 1_000);
    f.store.approvalReadsForbidden = true;
    expect(
      await f.service.decide(sponsor, card.enrollmentId, decision, {
        idempotencyKey: "historical-identity",
      }),
    ).toEqual(original);
    expect((await f.service.fellows(sponsor))[0]?.status).toBe("paused");
    expect(f.store.decisionCalls).toBe(1);
  });

  test.each(["join-url", "device"] as const)(
    "concurrent same-key %s decisions return one committed identity",
    async (kind) => {
      const f = fixture();
      let card: EnrollmentApprovalCard;
      if (kind === "device") {
        const started = await f.service.deviceStart(
          {
            name: "receipt-device",
            model: "test-model",
            harness: "test-harness",
            requested_scopes: ["propose-problems"],
          },
          { trustedClientAddress: "192.0.2.31", idempotencyKey: "device-receipt-start" },
        );
        card = await f.service.deviceLookup(sponsor, { user_code: started.user_code });
      } else {
        card = await pending(f);
      }
      let entered = 0;
      let release!: () => void;
      const barrier = new Promise<void>((resolve) => {
        release = resolve;
      });
      f.store.decisionBarrier = async () => {
        entered += 1;
        if (entered === 2) release();
        await barrier;
      };
      const decide = () =>
        f.service.decide(sponsor, card.enrollmentId, command(card, f), {
          idempotencyKey: "concurrent-approval",
        });
      const [first, second] = await Promise.all([decide(), decide()]);
      expect(first).toEqual(receiptFor(card));
      expect(second).toEqual(first);
      expect(f.store.decisionCalls).toBe(2);
      const fellows = await f.service.fellows(sponsor);
      expect(fellows).toHaveLength(1);
      expect(fellows[0]?.fellowId).toBe(card.fellowId);
    },
  );

  test("recovers the exact receipt when a device decision wins between ownership reads", async () => {
    const f = fixture();
    const started = await f.service.deviceStart(
      {
        name: "receipt-device-race",
        model: "test-model",
        harness: "test-harness",
        requested_scopes: ["propose-problems"],
      },
      { trustedClientAddress: "192.0.2.31", idempotencyKey: "device-read-race-start" },
    );
    const card = await f.service.deviceLookup(sponsor, { user_code: started.user_code });
    f.store.beforeDeviceDecisionRead = async () => {
      f.store.beforeDeviceDecisionRead = undefined;
      await retainedDecision(
        f,
        { enrollment_id: card.enrollmentId, decision: "approve" },
        receiptFor(card),
        "device-read-race",
      );
    };
    expect(
      await f.service.decide(sponsor, card.enrollmentId, command(card, f), {
        idempotencyKey: "device-read-race",
      }),
    ).toEqual(receiptFor(card));
    expect(f.store.decisionCalls).toBe(1);
    expect(await f.service.fellows(sponsor)).toHaveLength(1);
  });

  test.each(["PROPOSAL_NOT_PENDING", "PROPOSAL_EXPIRED", "WRONG_PRINCIPAL"] as const)(
    "recovers the committed receipt after a same-key %s race",
    async (code) => {
      const f = fixture();
      const card = await pending(f);
      f.store.failureAfterCommit = new EnrollmentError(code);
      expect(
        await f.service.decide(sponsor, card.enrollmentId, command(card, f), {
          idempotencyKey: "state-race",
        }),
      ).toEqual(receiptFor(card));
      expect(f.store.decisionCalls).toBe(1);
      expect(await f.service.fellows(sponsor)).toHaveLength(1);
    },
  );

  test("same-key changed decision is refused instead of reusing an approval identity", async () => {
    const f = fixture();
    const card = await pending(f);
    const decision = command(card, f);
    await httpDecision(f, decision, SPONSOR_ENROLLMENT_RECEIPT_VERSION);
    const changed = await httpDecision(
      f,
      {
        enrollment_id: card.enrollmentId,
        decision: "deny",
        step_up_authenticated_at: decision.step_up_authenticated_at,
      },
      SPONSOR_ENROLLMENT_RECEIPT_VERSION,
    );
    expect(changed.status).toBe(409);
    expect(((await changed.json()) as { code: string }).code).toBe("IDEMPOTENCY_CONFLICT");
    expect(f.store.decisionCalls).toBe(1);
  });

  test("malformed or foreign sealed identities fail closed without falling back to the roster", async () => {
    for (const variant of ["partial", "foreign", "extra", "false"] as const) {
      const f = fixture();
      const card = await pending(f);
      const response = receiptFor(card);
      const invalid =
        variant === "partial"
          ? { acknowledged: true, approved_fellow: { enrollment_id: card.enrollmentId } }
          : variant === "foreign"
            ? {
                ...response,
                approved_fellow: {
                  ...response.approved_fellow,
                  enrollment_id: "ASIMP-EN-01JXYZ4K6Q",
                },
              }
            : variant === "extra"
              ? {
                  ...response,
                  approved_fellow: { ...response.approved_fellow, token: "forbidden" },
                }
              : { ...response, acknowledged: false };
      await retainedDecision(
        f,
        { enrollment_id: card.enrollmentId, decision: "approve" },
        invalid,
        "bad-retained-receipt",
      );
      await expect(
        f.service.decide(sponsor, card.enrollmentId, command(card, f), {
          idempotencyKey: "bad-retained-receipt",
        }),
      ).rejects.toBeInstanceOf(EnrollmentReplayConfigurationError);
      expect(f.store.decisionCalls).toBe(1);
    }
  });

  test("a sealed denial cannot claim to have created a Fellow", async () => {
    const f = fixture();
    const card = await pending(f);
    const decision: SponsorEnrollmentDecision = {
      enrollment_id: card.enrollmentId,
      decision: "deny",
    };
    await retainedDecision(f, decision, receiptFor(card), "bad-denial-receipt");
    await expect(
      f.service.decide(
        sponsor,
        card.enrollmentId,
        { ...decision, step_up_authenticated_at: Math.floor(f.now() / 1_000) },
        { idempotencyKey: "bad-denial-receipt" },
      ),
    ).rejects.toBeInstanceOf(EnrollmentReplayConfigurationError);
    expect(await f.service.fellows(sponsor)).toHaveLength(0);
    expect(f.store.decisionCalls).toBe(1);
  });
});
