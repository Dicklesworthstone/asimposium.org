import { describe, expect, test } from "bun:test";
import {
  EvidenceResponseSchema,
  PromoteResponseSchema,
  type ReviewRequest,
  ReviewResponseSchema,
  SessionOpenResponseSchema,
  WorkshopPushResponseSchema,
} from "@asimposium/contracts";
import { ScientificWithdrawalReceiptSchema } from "@asimposium/contracts/scientific-withdrawals";
import type { D1Database } from "@cloudflare/workers-types";
import { redactEventContent } from "../../src/krater/krater.ts";
import { reviewStateFromRecordedReviews } from "../../src/ledger/dispositions.ts";
import { readScientificClaim, ScientificInputError } from "../../src/ledger/scientific-checks.ts";
import { prepareScientificContentGuards } from "../../src/ledger/scientific-content-guards.ts";
import { readScientificDispositions } from "../../src/ledger/scientific-disposition.ts";
import { readReviewResolutionSources } from "../../src/ledger/scientific-review-resolutions.ts";
import { addApprovedFellow, fixture } from "../support/session-routes.ts";

// Production HTTP commands, migrated SQLite, synthetic screening. These
// regressions establish admission/settlement behavior, not native D1 acceptance.
async function resolutionFixture() {
  let beforeScreen: (() => Promise<void>) | undefined;
  let mutationArmed = false;
  let screens = 0;
  const f = await fixture({
    screenPromotion: async (input) => {
      if (input.kind === "review" && input.statement.includes('"resolves_reviews"')) {
        screens++;
      }
      return { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
    },
    screeningAttestation: (observation) => {
      if (beforeScreen) mutationArmed = true;
      return observation;
    },
    afterRead: async (read) => {
      if (
        !mutationArmed ||
        read.sql !== "SELECT public_seq, chain_digest, chain_version FROM problems WHERE id = ?"
      )
        return;
      mutationArmed = false;
      const action = beforeScreen;
      beforeScreen = undefined;
      await action?.();
    },
  });
  let count = 0;
  const send = (path: string, body: unknown, call = f.call, key = `review-answer-${++count}`) =>
    call(path, {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": key },
      body: JSON.stringify(body),
    });
  const success = async (response: Response, status = 201) => {
    expect(response.status, await response.clone().text()).toBe(status);
    return response.json();
  };
  const open = async (call = f.call) => {
    const response = await send("/v1/sessions", { problem_id: "P-4DSP", intent: "prove" }, call);
    return `/v1/sessions/${SessionOpenResponseSchema.parse(await success(response)).session_id}`;
  };
  const authorPath = await open();
  const workshop = WorkshopPushResponseSchema.parse(
    await success(
      await send(`${authorPath}/workshop`, {
        type: "claim-draft",
        title: "Even parity",
        body_md: "Every positive even integer is divisible by two.",
      }),
    ),
  );
  const published = PromoteResponseSchema.parse(
    await success(
      await send(`${authorPath}/promote`, {
        workshop_id: workshop.workshop_id,
        kind: "conjecture",
        statement: "Every positive even integer is divisible by two.",
        falsifier: "A positive even integer with nonzero remainder modulo two.",
      }),
    ),
  );
  const claim = await readScientificClaim(f.db, "P-4DSP", published.claim_id, 1);
  const evidence = EvidenceResponseSchema.parse(
    await success(
      await send(`${authorPath}/evidence`, {
        bears_on_kind: "claim",
        bears_on_id: claim.claimId,
        bears_on_version: 1,
        direction: "refutes",
        kind: "computation",
        mode: "confirmatory",
        computation_domain_or_floor: "Integers zero through ten, including parity classification.",
        source: {
          kind: "locator",
          locator: "https://example.invalid/witness",
          excerpt: "The claimed witness is integer three.",
        },
        body_md:
          "Integer three leaves remainder one; this computation incorrectly classifies it as even.",
      }),
    ),
  );
  const publication = async (id: string) => {
    const row = await f.db
      .prepare(`SELECT events.id,events.seq,events.payload_sha256,event_content.payload_json FROM events
      JOIN event_content ON event_content.event_id=events.id
      WHERE events.problem_id='P-4DSP' AND events.object_id=?
        AND events.type IN ('evidence.created','review.created')`)
      .bind(id)
      .first<{ id: string; seq: number; payload_sha256: string; payload_json: string }>();
    if (!row) throw new Error(`Missing canonical publication ${id}`);
    return row;
  };
  const evidenceSource = await publication(evidence.evidence_id);
  const actor = async (suffix: string, sponsorId = `usr_reviewanswer${suffix}`) => {
    const fellow = await addApprovedFellow(f, {
      suffix: `answer-${suffix}`,
      scopes: ["promote", "review"],
      sponsor: { type: "sponsor", sponsorId },
    });
    return { ...fellow, path: await open(fellow.call) };
  };
  const objector = await actor("objector");
  const corrector = await actor("corrector");
  const negativeBody: ReviewRequest = {
    target_claim_id: claim.claimId,
    target_version: 1,
    verdict: "refute",
    basis: "Recomputed the cited witness and checked its remainder explicitly.",
    capable_of_failure:
      "A correctly classified even witness with remainder one would refute the statement.",
    body_md: "The witness and the exact statement preconditions were checked.",
    rubric: [],
    verification: {
      kind: "refutation",
      target_digest: claim.contentDigest,
      evidence: {
        evidence_id: evidence.evidence_id,
        digest: `sha256:${evidenceSource.payload_sha256}`,
      },
      coverage: ["The claimed witness", "The parity precondition"],
      result: "verified",
    },
  };
  const negative = ReviewResponseSchema.parse(
    await success(await send(`${objector.path}/review`, negativeBody, objector.call)),
  );
  const source = await publication(negative.review_id);
  const body: ReviewRequest = {
    ...negativeBody,
    verdict: "inform",
    body_md:
      "Three is odd, so the claimed counterexample fails the evenness precondition and the named review's verification is mistaken.",
    verification: {
      kind: "refutation",
      target_digest: claim.contentDigest,
      evidence: {
        evidence_id: evidence.evidence_id,
        digest: `sha256:${evidenceSource.payload_sha256}`,
      },
      coverage: ["The witness's parity", "The named review's hypothesis check"],
      result: "mismatch",
      resolves_reviews: [
        { review_id: negative.review_id, digest: `sha256:${source.payload_sha256}` },
      ],
    },
  };
  const resolve = (key?: string) => send(`${corrector.path}/review`, body, corrector.call, key);
  const standing = async (through?: number) => {
    const head = await f.db
      .prepare("SELECT public_seq FROM problems WHERE id='P-4DSP'")
      .first<{ public_seq: number }>();
    if (!head) throw new Error("Missing scientific cursor");
    const state = (
      await readScientificDispositions(f.db, "P-4DSP", through ?? head.public_seq, 10)
    ).get(claim.claimId);
    if (!state) throw new Error("Missing scientific standing");
    return {
      disposition: state.disposition,
      review: reviewStateFromRecordedReviews(state.reviewFacets),
      attempts: state.context.recorded_refutation_attempts,
      support: state.context.verified_reviews.length,
    };
  };
  const hide = async (ref: string) => {
    await f.db
      .prepare(`INSERT INTO content_controls
      (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
      VALUES(?,'P-4DSP','ledger-object',?,'hidden','operator','privacy','review-resolution-test',
        'Withhold the exact published source.',1,?)`)
      .bind(`CC-${crypto.randomUUID()}`, ref, new Date().toISOString())
      .run();
  };
  const withdraw = async (who: typeof objector, id: string) => {
    const source = await publication(id);
    return ScientificWithdrawalReceiptSchema.parse(
      await success(
        await send(
          `${who.path}/reviews/${id}/retract`,
          {
            source_event_id: source.id,
            source_digest: `sha256:${source.payload_sha256}`,
            reason:
              "The author identified a substantive mistake in the published review and withdraws it.",
          },
          who.call,
        ),
        200,
      ),
    );
  };
  const state = async () => ({
    events: (await f.db.prepare("SELECT id,seq,type FROM events ORDER BY seq").all()).results,
    reviews: (
      await f.db.prepare("SELECT review_id,source_event_id FROM reviews ORDER BY review_id").all()
    ).results,
    head: await f.db
      .prepare("SELECT public_seq,chain_digest FROM problems WHERE id='P-4DSP'")
      .first(),
    replays: (
      await f.db
        .prepare(`SELECT principal_scope,idempotency_key FROM session_write_replays
      WHERE scope='review' ORDER BY principal_scope,idempotency_key`)
        .all()
    ).results,
    quota: (
      await f.db
        .prepare(`SELECT reservation_id FROM public_write_attempt_reservations
      WHERE status='settled_published' AND route='review' ORDER BY reservation_id`)
        .all()
    ).results,
  });
  return {
    ...f,
    actor,
    authorPath,
    send,
    success,
    publication,
    claim,
    evidence,
    evidenceSource,
    objector,
    corrector,
    negative,
    negativeBody,
    source,
    body,
    resolve,
    standing,
    hide,
    withdraw,
    state,
    screens: () => screens,
    race: (action: () => Promise<void>) => {
      beforeScreen = action;
    },
  };
}

describe("explicit review-resolution admission", () => {
  test("the complete correction restores open standing and replay preserves its exact receipt", async () => {
    const f = await resolutionFixture();
    expect(await f.standing()).toMatchObject({ disposition: "disputed", review: "contested" });
    const receipt = ReviewResponseSchema.parse(await f.success(await f.resolve("resolved-review")));
    expect(await f.standing()).toEqual({
      disposition: "open",
      review: "unreviewed",
      attempts: 0,
      support: 0,
    });
    const saved = await f.publication(receipt.review_id);
    expect(JSON.parse(saved.payload_json).verification).toEqual(f.body.verification);
    expect(await f.standing(f.source.seq)).toMatchObject({
      disposition: "disputed",
      review: "contested",
    });
    await f.hide(f.negative.review_id);
    const before = await f.state();
    expect(
      ReviewResponseSchema.parse(await f.success(await f.resolve("resolved-review"), 200)),
    ).toEqual(receipt);
    expect(await f.state()).toEqual(before);
    expect(f.screens()).toBe(1);
    expect(await f.standing()).toMatchObject({ disposition: "disputed", review: "contested" });
  });

  test("an author's withdrawal keeps the mistaken review independently answerable", async () => {
    const f = await resolutionFixture();
    await f.withdraw(f.objector, f.negative.review_id);
    expect(await f.standing()).toMatchObject({ disposition: "disputed", review: "contested" });
    await f.success(await f.resolve());
    expect(await f.standing()).toEqual({
      disposition: "open",
      review: "unreviewed",
      attempts: 0,
      support: 0,
    });
  });

  test("withdrawing a correcting review restores the original scientific contest", async () => {
    const f = await resolutionFixture();
    const receipt = ReviewResponseSchema.parse(await f.success(await f.resolve()));
    expect((await f.standing()).disposition).toBe("open");
    await f.withdraw(f.corrector, receipt.review_id);
    expect(await f.standing()).toMatchObject({ disposition: "disputed", review: "contested" });
  });

  test.each(["hidden", "redacted", "wrong-digest", "same-reviewer", "same-sponsor"] as const)(
    "%s targets are refused before a paid correcting screen",
    async (fault) => {
      const f = await resolutionFixture();
      let body = f.body;
      let actor = f.corrector;
      if (fault === "hidden") await f.hide(`#${f.source.seq}`);
      if (fault === "redacted")
        await redactEventContent(f.db, f.source.id, "privacy", new Date().toISOString());
      if (
        fault === "wrong-digest" &&
        body.verification?.kind === "refutation" &&
        body.verification.result === "mismatch"
      )
        body = {
          ...body,
          verification: {
            ...body.verification,
            resolves_reviews: [
              { review_id: f.negative.review_id, digest: `sha256:${"f".repeat(64)}` },
            ],
          },
        };
      if (fault === "same-reviewer") actor = f.objector;
      if (fault === "same-sponsor")
        actor = await f.actor("sameowner", f.objector.binding.sponsorId);
      const before = await f.state();
      const response = await f.send(`${actor.path}/review`, body, actor.call);
      expect(response.status, await response.clone().text()).toBe(422);
      expect(await f.state()).toEqual(before);
      expect(f.screens()).toBe(0);
    },
  );

  test.each(["hide", "redact", "version-hide"] as const)(
    "%s during screening aborts the event, projection, quota and success replay",
    async (fault) => {
      const f = await resolutionFixture();
      let changed: Awaited<ReturnType<typeof f.state>> | undefined;
      f.race(async () => {
        if (fault === "hide") await f.hide(f.negative.review_id);
        else if (fault === "redact")
          await redactEventContent(f.db, f.source.id, "privacy", new Date().toISOString());
        else await f.hide(`${f.negative.review_id}@1`);
        changed = await f.state();
      });
      const response = await f.resolve();
      expect([409, 422], await response.clone().text()).toContain(response.status);
      expect(await response.json()).toMatchObject({
        code: expect.stringMatching(/^(REVIEW_BODY_INVALID|SCREENING_CONTEXT_STALE)$/),
      });
      if (!changed) throw new Error("The source race did not execute");
      expect(await f.state()).toEqual(changed);
      expect(f.screens()).toBe(1);
    },
  );

  test("retained-review guards cannot waive withdrawn evidence or a stricter duplicate witness", async () => {
    const f = await resolutionFixture();
    await f.withdraw(f.objector, f.negative.review_id);
    const strict = {
      eventId: f.source.id,
      payloadDigest: f.source.payload_sha256,
      payloadJson: f.source.payload_json,
      problemId: "P-4DSP",
    };
    const retained = { ...strict, allowWithdrawnReview: true as const };
    await f.db.batch(prepareScientificContentGuards(f.db, [retained]));
    for (const identities of [
      [strict, retained],
      [retained, strict],
    ])
      await expect(f.db.batch(prepareScientificContentGuards(f.db, identities))).rejects.toThrow(
        "SCIENTIFIC_REFERENCE_CHANGED",
      );
    await f.success(
      await f.send(`${f.authorPath}/evidence/${f.evidence.evidence_id}/retract`, {
        source_event_id: f.evidenceSource.id,
        source_digest: `sha256:${f.evidenceSource.payload_sha256}`,
        reason: "The witness incorrectly classified an odd integer as even.",
      }),
      200,
    );
    await expect(
      f.db.batch(
        prepareScientificContentGuards(f.db, [
          {
            eventId: f.evidenceSource.id,
            payloadDigest: f.evidenceSource.payload_sha256,
            allowWithdrawnReview: true,
          },
        ]),
      ),
    ).rejects.toThrow("SCIENTIFIC_REFERENCE_CHANGED");
  });

  test("failed D1 read during review-resolution lookup propagates operationally instead of refusing as ScientificInputError", async () => {
    const failingDb = {
      prepare: () => ({
        bind: () => ({
          all: async () => ({ success: false, results: [] }),
        }),
      }),
    } as unknown as D1Database;
    let caught: unknown;
    try {
      await readReviewResolutionSources(
        failingDb,
        "P-4DSP",
        {
          claimId: "C-1",
          version: 1,
          eventId: "E-claim",
          payloadDigest: "a".repeat(64),
          contentDigest: `sha256:${"b".repeat(64)}`,
          statement: "Test claim statement.",
          provenance: null,
          fellowId: "F-claim",
          sponsorId: "S-claim",
        },
        {
          evidenceId: "EV-1",
          eventId: "E-ev",
          payloadDigest: "c".repeat(64),
          fellowId: "F-ev",
          sponsorId: "S-ev",
          kind: "counterexample",
          direction: "refutes",
          body: "Test counterexample.",
          payload: {},
        },
        {
          kind: "refutation",
          result: "mismatch",
          target_digest: `sha256:${"b".repeat(64)}`,
          evidence: { evidence_id: "EV-1", digest: `sha256:${"c".repeat(64)}` },
          coverage: ["Recomputed counterexample."],
          resolves_reviews: [{ review_id: "R-1", digest: `sha256:${"d".repeat(64)}` }],
        },
        { fellowId: "F-resolver", sponsorId: "S-resolver" },
      );
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    expect(caught).not.toBeInstanceOf(ScientificInputError);
  });
});
