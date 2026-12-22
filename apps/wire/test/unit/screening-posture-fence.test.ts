import { describe, expect, setSystemTime, test } from "bun:test";
import type { Env } from "../../src/env";
import { writeLedgerEvent } from "../../src/krater/krater";
import { decideScreeningAppeal, submitScreeningAppeal } from "../../src/moderation/appeals-store";
import {
  clearPosture,
  isScreeningPostureChangedError,
  POSTURE_WINDOW_MS,
  PostureClearanceRefusedError,
  postureOf,
  recordRefusal,
  screeningPostureGuardStatement,
  sponsorPostures,
} from "../../src/moderation/posture";
import { type CaseDecision, decideScreeningCase } from "../../src/moderation/store";
import type { ScreenedPublication } from "../../src/screening/ingress";
import { screenPublicCandidate } from "../../src/screening/public-candidate";
import {
  FELLOW,
  OTHER,
  PROBLEM,
  publicationContextFixture,
  SPONSOR,
} from "../support/publication-context";
import { syntheticScreeningObservation } from "../support/screening";

// Native SQLite unit proof over the shipped migrations and production writer.
// Provider decisions are synthetic; this is not a Workerd/Workers-AI gate.
type Fixture = Awaited<ReturnType<typeof publicationContextFixture>>;
const refusal = (f: Fixture, n: number) =>
  recordRefusal(f.db, {
    fellowId: FELLOW,
    sponsorId: SPONSOR,
    problemId: PROBLEM,
    outcome: "reject",
    coarseCategory: "injection",
    inputDigest: n.toString(16).padStart(64, "0"),
  });

function publication(value: Response | ScreenedPublication): ScreenedPublication {
  if (value instanceof Response) throw new Error("The test expected a screened publication.");
  return value;
}

async function releasedCandidate(f: Fixture) {
  const candidate = f.input("The exact candidate the operator reviewed.");
  const held = await screenPublicCandidate(
    (input) =>
      syntheticScreeningObservation(input, {
        decision: "quarantine",
        coarse_category: "injection",
        provider_status: "ok",
      }),
    { DB: f.db } as Env,
    candidate,
    { sponsorId: SPONSOR, route: "hypotheses" },
  );
  if (!(held instanceof Response)) throw new Error("Expected a retained private case.");
  const { case_id: caseId } = (await held.json()) as { case_id: string };
  expect(caseId).toMatch(/^QC-/);
  await refusal(f, 2);
  await refusal(f, 3);
  expect((await postureOf(f.db, FELLOW)).quarantineFirst).toBe(true);
  expect(
    (
      await decideScreeningCase(f.db, "operator", {
        caseId,
        decision: "release",
        reason: "Reviewed this exact candidate and its bounded public context.",
      })
    ).ok,
  ).toBe(true);
  return { candidate, screened: publication(await f.screen(candidate)), caseId };
}

describe("publication authority is checked in the ledger transaction", () => {
  test("legacy mixed outcomes cannot block publication or create a clearable sponsor posture", async () => {
    setSystemTime(new Date("2026-10-25T12:00:00.000Z"));
    const f = await publicationContextFixture();
    try {
      for (const [index, [digest, outcome]] of (
        [
          ["a", "quarantine"],
          ["a", "reject"],
          ["b", "quarantine"],
        ] as const
      ).entries()) {
        f.sql
          .query(`INSERT INTO screening_refusals
            (refusal_id, fellow_id, sponsor_id, problem_id, outcome, coarse_category,
             input_digest, created_at) VALUES (?, ?, ?, ?, ?, 'injection', ?, ?)`)
          .run(
            `SR-legacy-${index}`,
            FELLOW,
            SPONSOR,
            PROBLEM,
            outcome,
            digest.repeat(64),
            "2026-10-25T11:00:00.000Z",
          );
      }
      expect(await sponsorPostures(f.db, SPONSOR)).toEqual([
        {
          fellow_id: FELLOW,
          name: "context-0",
          quarantine_first: false,
          since: "2026-10-25T11:00:00.000Z",
        },
      ]);
      await expect(
        clearPosture(f.db, {
          fellowId: FELLOW,
          clearedByClass: "sponsor",
          clearedBy: SPONSOR,
          reason: "Two distinct refusals have not engaged this posture.",
        }),
      ).rejects.toBeInstanceOf(PostureClearanceRefusedError);
      const candidate = f.input();
      const committed = await f.write(candidate, publication(await f.screen(candidate)));
      expect(f.state().events).toEqual([{ id: committed.eventId, seq: committed.seq }]);
      setSystemTime(new Date(Date.now() + 4 * POSTURE_WINDOW_MS));
      expect(await sponsorPostures(f.db, SPONSOR)).toEqual([]);
    } finally {
      setSystemTime();
      f.sql.close();
    }
  });

  test("an engaged posture after screening cannot publish an event or replay receipt", async () => {
    const f = await publicationContextFixture();
    try {
      await refusal(f, 1);
      await refusal(f, 2);
      const candidate = f.input();
      const screened = publication(await f.screen(candidate));
      const before = f.state();
      await refusal(f, 3);
      try {
        await f.write(candidate, screened);
        throw new Error("A stale passing screen published after quarantine engaged.");
      } catch (error) {
        expect(isScreeningPostureChangedError(error)).toBe(true);
      }
      expect(f.state()).toEqual(before);
    } finally {
      f.sql.close();
    }
  });

  test("an aged posture still holds publication and stays clearable in the sponsor console", async () => {
    setSystemTime(new Date("2026-10-01T00:00:00.000Z"));
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const screened = publication(await f.screen(candidate));
      for (const n of [1, 2, 3]) await refusal(f, n);
      const before = f.state();
      const active = await sponsorPostures(f.db, SPONSOR);
      expect(active).toEqual([
        {
          fellow_id: FELLOW,
          name: "context-0",
          quarantine_first: true,
          since: "2026-10-01T00:00:00.000Z",
        },
      ]);
      setSystemTime(new Date(Date.now() + 4 * POSTURE_WINDOW_MS));
      expect((await postureOf(f.db, FELLOW)).refusalsInWindow).toBe(0);
      expect(await sponsorPostures(f.db, SPONSOR)).toEqual(active);
      expect(await sponsorPostures(f.db, "another-sponsor")).toEqual([]);
      const held = await f.screen(candidate);
      expect(held).toBeInstanceOf(Response);
      if (!(held instanceof Response)) throw new Error("Expected the aged posture to hold.");
      expect(held.status).toBe(202);
      expect(await held.json()).toMatchObject({ posture: "quarantine-first" });
      try {
        await f.write(candidate, screened);
        throw new Error("An aged posture silently granted publication authority.");
      } catch (error) {
        expect(isScreeningPostureChangedError(error)).toBe(true);
      }
      expect(f.state()).toEqual(before);

      await clearPosture(f.db, {
        fellowId: FELLOW,
        clearedByClass: "sponsor",
        clearedBy: SPONSOR,
        reason: "Reviewed and corrected the cause of the original refusals.",
      });
      expect(await sponsorPostures(f.db, SPONSOR)).toEqual([]);
      const fresh = f.input("A fresh candidate after explicit sponsor clearance.");
      const committed = await f.write(fresh, publication(await f.screen(fresh)));
      expect(f.state().events).toEqual([{ id: committed.eventId, seq: committed.seq }]);
    } finally {
      setSystemTime();
      f.sql.close();
    }
  });

  test("a committed publication remains replayable after a later posture change", async () => {
    const f = await publicationContextFixture();
    try {
      const candidate = f.input();
      const screened = publication(await f.screen(candidate));
      const member = f.command(candidate, screened);
      const committed = await writeLedgerEvent(f.db, member.input, member.projection);
      const before = f.state();
      for (const n of [1, 2, 3]) await refusal(f, n);
      // A new request attempt mints a fresh event ID but elects the existing
      // idempotency key. Its eventless companion must not gate the old receipt.
      const retry = f.command(candidate, screened, "E-CONTEXT-RETRY");
      const replay = await writeLedgerEvent(
        f.db,
        {
          ...member.input,
          eventId: retry.input.eventId,
        },
        retry.projection,
      );
      expect(replay.eventId).toBe(committed.eventId);
      expect(replay.seq).toBe(committed.seq);
      expect(replay.idempotent).toBe(true);
      expect(f.state()).toEqual(before);
    } finally {
      f.sql.close();
    }
  });

  test("a losing write with no public event does not spuriously abort its transaction", async () => {
    const f = await publicationContextFixture();
    try {
      for (const n of [1, 2, 3]) await refusal(f, n);
      const before = f.state();
      await f.db.batch([
        screeningPostureGuardStatement(f.db, {
          eventId: "E-NOT-COMMITTED",
          problemId: PROBLEM,
          fellowId: FELLOW,
          inputDigest: "a".repeat(64),
          contextDigest: "b".repeat(64),
        }),
      ]);
      expect(f.state()).toEqual(before);
    } finally {
      f.sql.close();
    }
  });

  test("an exact durable operator release permits its reviewed publication under the posture", async () => {
    const f = await publicationContextFixture();
    try {
      const { candidate, screened, caseId } = await releasedCandidate(f);
      expect(screened.provenance.review_case_id).toBe(caseId);
      const committed = await f.write(candidate, screened);
      expect(f.state().events).toEqual([{ id: committed.eventId, seq: committed.seq }]);
      expect((await postureOf(f.db, FELLOW)).quarantineFirst).toBe(true);
    } finally {
      f.sql.close();
    }
  });

  test("a release never authorizes a different case, candidate digest or context", async () => {
    const f = await publicationContextFixture();
    try {
      const { candidate, screened } = await releasedCandidate(f);
      const before = f.state();
      const provenance = screened.provenance;
      if (provenance.decision_path !== "operator-release")
        throw new Error("Expected an operator release");
      for (const change of [
        { review_case_id: `QC-${"0".repeat(26)}` },
        { input_digest: "0".repeat(64) },
        { context_digest: "0".repeat(64) },
      ]) {
        try {
          await f.write(candidate, {
            ...screened,
            provenance: { ...provenance, ...change },
          });
          throw new Error("A mismatched release authorized publication.");
        } catch (error) {
          expect(isScreeningPostureChangedError(error)).toBe(true);
        }
        expect(f.state()).toEqual(before);
      }
    } finally {
      f.sql.close();
    }
  });
});

describe("what a person has to decide stays with a person", () => {
  type Verdict = Parameters<typeof syntheticScreeningObservation>[1];
  const TEXT = "A text that somebody has to look at.";
  const setup = async () => {
    const f = await publicationContextFixture();
    const screenAs = (verdict: Verdict, text = TEXT) =>
      screenPublicCandidate(
        (input) => syntheticScreeningObservation(input, verdict),
        { DB: f.db } as Env,
        f.input(text),
        { sponsorId: SPONSOR, route: "hypotheses" },
      );
    const quarantine = (coarse_category: Verdict["coarse_category"]): Verdict => ({
      decision: "quarantine",
      coarse_category,
      provider_status: "ok",
    });
    /** Another publication of the same Fellow changes what surrounds the text. */
    const publishAnother = async (text: string) =>
      f.write(f.input(text), publication(await f.screen(f.input(text))));
    const answer = async (value: Response | ScreenedPublication) => {
      if (!(value instanceof Response)) return { published: true } as const;
      const body = (await value.json()) as { code: string; case_id: string };
      return { published: false, status: value.status, ...body } as const;
    };
    const decide = async (caseId: string, decision: CaseDecision) => {
      expect(
        (
          await decideScreeningCase(f.db, "operator", {
            caseId,
            decision,
            reason: "Read the whole text with what surrounds it.",
          })
        ).ok,
      ).toBe(true);
      await Bun.sleep(2); // Decisions are ordered by the millisecond.
    };
    const held = async (value: Response | ScreenedPublication) => {
      const result = await answer(value);
      if (result.published) throw new Error("The text was published without a person.");
      expect(result.status).toBe(202);
      return result.case_id;
    };
    const category = (caseId: string) =>
      f.sql
        .query("SELECT coarse_category, state FROM screening_cases WHERE case_id = ?")
        .get(caseId);
    return { f, screenAs, quarantine, publishAnother, answer, decide, held, category };
  };

  test("a rejected text goes back to a reviewer when its surroundings change", async () => {
    const { f, screenAs, quarantine, publishAnother, answer, decide, held, category } =
      await setup();
    try {
      const first = await held(await screenAs(quarantine("injection")));
      await decide(first, "confirm_rejection");
      expect(await answer(await f.screen(f.input(TEXT)))).toMatchObject({ status: 403 });

      await publishAnother("Another hypothesis, and nobody objects to it.");
      const second = await held(await f.screen(f.input(TEXT)));
      expect(second).not.toBe(first);
      expect(category(second)).toEqual({ coarse_category: "injection", state: "pending" });
      // Asking again finds the same case. Other white space is not another text.
      expect(await held(await f.screen(f.input(TEXT)))).toBe(second);
      await held(await f.screen(f.input(`  ${TEXT.replace(" ", "\n  ")} `)));
      // Another text, and the same text by somebody else, are screened as usual.
      expect(await answer(await f.screen(f.input("A corrected text.")))).toEqual({
        published: true,
      });
      expect(await answer(await f.screen({ ...f.input(TEXT), fellowId: OTHER }))).toEqual({
        published: true,
      });

      // The newest decision counts: after a release the screen may decide again.
      await decide(second, "release");
      publication(await f.screen(f.input(TEXT)));
      await publishAnother("A third hypothesis.");
      expect(await answer(await f.screen(f.input(TEXT)))).toEqual({ published: true });
    } finally {
      f.sql.close();
    }
  });

  test("a text rejected during an outage waits again, and nobody is told of a new outage", async () => {
    const { f, screenAs, publishAnother, decide, held, category } = await setup();
    try {
      const first = await held(
        await screenAs({
          decision: "quarantine",
          coarse_category: "provider-unavailable",
          provider_status: "timeout",
        }),
      );
      await decide(first, "confirm_rejection");
      await publishAnother("Another hypothesis, and nobody objects to it.");
      const second = await held(await f.screen(f.input(TEXT)));
      expect(category(second)).toEqual({ coarse_category: "benign-context", state: "pending" });
    } finally {
      f.sql.close();
    }
  });

  test("an appeal that was granted ends it, and one that was refused does not", async () => {
    for (const [decision, published] of [
      ["release", true],
      ["uphold", false],
    ] as const) {
      const { f, screenAs, quarantine, publishAnother, answer, decide, held } = await setup();
      try {
        const caseId = await held(await screenAs(quarantine("injection")));
        await decide(caseId, "confirm_rejection");
        const appeal = await submitScreeningAppeal(
          f.db,
          SPONSOR,
          { case_id: caseId, statement: "This is ordinary mathematics and harms nobody." },
          "sponsor-appeal",
        );
        await decideScreeningAppeal(
          f.db,
          "operator-two",
          {
            appeal_id: appeal.appeal_id,
            decision,
            reason: "A second person read the whole text with what surrounds it.",
            step_up_authenticated_at: Math.floor(Date.now() / 1000),
          },
          "appeal-decision",
        );
        await publishAnother("Another hypothesis, and nobody objects to it.");
        expect(await answer(await f.screen(f.input(TEXT)))).toMatchObject({ published });
      } finally {
        f.sql.close();
      }
    }
  });

  test("an open boundary review is not settled by other surroundings, an ordinary hold is", async () => {
    for (const [category, published] of [
      ["dual-use-boundary", false],
      ["injection", true],
    ] as const) {
      const { f, screenAs, quarantine, publishAnother, answer, held } = await setup();
      try {
        await held(await screenAs(quarantine(category)));
        await publishAnother("Another hypothesis, and nobody objects to it.");
        expect(await answer(await f.screen(f.input(TEXT)))).toMatchObject({ published });
      } finally {
        f.sql.close();
      }
    }
  });
});
