import { describe, expect, setSystemTime, test } from "bun:test";
import type { Env } from "../../src/env";
import { writeLedgerEvent } from "../../src/krater/krater";
import { decideScreeningAppeal, submitScreeningAppeal } from "../../src/moderation/appeals-store";
import { operatorContentRemoval } from "../../src/moderation/content-removal";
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
import {
  type CaseDecision,
  categoryLeftToReviewer,
  decideScreeningCase,
  sponsorCaseActorId,
} from "../../src/moderation/store";
import {
  isScreeningDecisionChangedError,
  type ScreenedPublication,
  screeningDecisionGuardStatement,
} from "../../src/screening/ingress";
import { screenPublicCandidate } from "../../src/screening/public-candidate";
import { authoredText, isSaidIn } from "../../src/split/policy";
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

/** What a write failed with. `rejects.toSatisfy` hands over the promise itself in Bun 1.4.4. */
const failureOf = (write: Promise<unknown>): Promise<unknown> =>
  write.then(
    () => undefined,
    (error: unknown) => error,
  );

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
    f.sql.exec(`INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES('usr_stranger',1,1);
      INSERT INTO enrollment_fellows(fellow_id,sponsor_id,name,model,harness,created_at)
      VALUES('F-STRANGER','usr_stranger','stranger','model','harness',1)`);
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
      const body = (await value.clone().json()) as { code: string; case_id: string };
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
    /** Held for a person although the screen passed. The answer names no category
     * and no posture, and the public log says no more than the answer. */
    const leftToPerson = async (value: Response | ScreenedPublication) => {
      const caseId = await held(value);
      expect(await answer(value)).toEqual({
        published: false,
        status: 202,
        code: "SCREENING_HOLD",
        review: "required",
        appeal: "SPONSOR_APPEAL_AVAILABLE",
        case_id: caseId,
      } as unknown as Awaited<ReturnType<typeof answer>>);
      return caseId;
    };
    /** A person rejects this text, and then its surroundings change. */
    const rejectedBefore = async (text: string) => {
      await decide(await held(await screenAs(quarantine("injection"), text)), "confirm_rejection");
      await publishAnother(`Another hypothesis, for ${text.length} characters.`);
    };
    const appeal = (caseId: string) =>
      submitScreeningAppeal(
        f.db,
        SPONSOR,
        { case_id: caseId, statement: "This is ordinary mathematics and harms nobody." },
        `sponsor-appeal-${caseId}`,
      );
    const decideAppeal = async (appealId: string, decision: "release" | "uphold") => {
      await decideScreeningAppeal(
        f.db,
        "operator-two",
        {
          appeal_id: appealId,
          decision,
          reason: "A second person read the whole text with what surrounds it.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        `appeal-decision-${appealId}`,
      );
      await Bun.sleep(2);
    };
    /** The newest entry of the public moderation log. */
    const logged = () =>
      f.sql.query("SELECT action, category FROM moderation_log ORDER BY seq DESC LIMIT 1").get();
    const category = (caseId: string) =>
      f.sql
        .query("SELECT coarse_category, state FROM screening_cases WHERE case_id = ?")
        .get(caseId);
    /** An operator removes the text of its newest publication for good. */
    const removeText = async (text: string) => {
      const { problem, seq } = f.sql
        .query(`SELECT e.problem_id AS problem, e.seq FROM events e
          JOIN event_content c ON c.event_id = e.id
          WHERE json_extract(c.payload_json, '$.body_md') = ? ORDER BY e.created_at DESC LIMIT 1`)
        .get(text) as { problem: string; seq: number };
      const target = `${problem}/#${seq}`;
      const response = await operatorContentRemoval(
        f.db,
        "operator",
        {
          target_kind: "event",
          target_id: target,
          confirm_target_id: target,
          category: "privacy",
          reason: "The text endangers a person who is named in it.",
          step_up_authenticated_at: Math.floor(Date.now() / 1000),
        },
        `removal-of-${target}`,
        {},
      );
      expect(response.status, await response.clone().text()).toBe(200);
      await Bun.sleep(2);
    };
    return {
      f,
      removeText,
      screenAs,
      quarantine,
      publishAnother,
      answer,
      decide,
      held,
      leftToPerson,
      rejectedBefore,
      appeal,
      decideAppeal,
      category,
      logged,
    };
  };

  test("a rejected text goes back to a reviewer when its surroundings change", async () => {
    const {
      f,
      screenAs,
      quarantine,
      publishAnother,
      answer,
      decide,
      held,
      leftToPerson,
      category,
      logged,
    } = await setup();
    try {
      const first = await held(await screenAs(quarantine("injection")));
      await decide(first, "confirm_rejection");
      expect(logged()).toEqual({ action: "rejected", category: "injection" });
      expect(await answer(await f.screen(f.input(TEXT)))).toMatchObject({ status: 403 });

      await publishAnother("Another hypothesis, and nobody objects to it.");
      const second = await leftToPerson(await f.screen(f.input(TEXT)));
      expect(second).not.toBe(first);
      expect(category(second)).toEqual({ coarse_category: "injection", state: "pending" });
      expect(logged()).toEqual({ action: "quarantined", category: "left-to-reviewer" });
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
      expect(logged()).toEqual({ action: "released", category: "left-to-reviewer" });
      publication(await f.screen(f.input(TEXT)));
      await publishAnother("A third hypothesis.");
      expect(await answer(await f.screen(f.input(TEXT)))).toEqual({ published: true });
    } finally {
      f.sql.close();
    }
  });

  test("a text rejected during an outage waits again, and nobody is told of a new outage", async () => {
    const { f, screenAs, publishAnother, decide, held, leftToPerson, category } = await setup();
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
      const second = await leftToPerson(await f.screen(f.input(TEXT)));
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
      const s = await setup();
      const { f, screenAs, quarantine, publishAnother, answer, decide, held } = s;
      try {
        const caseId = await held(await screenAs(quarantine("injection")));
        await decide(caseId, "confirm_rejection");
        await s.decideAppeal((await s.appeal(caseId)).appeal_id, decision);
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
        const first = await screenAs(quarantine(category));
        const caseId = await held(first);
        // Asking again gives the same answer, with the category that it named.
        expect(await answer(await screenAs(quarantine(category)))).toEqual(await answer(first));
        expect(await answer(first)).toMatchObject({ case_id: caseId, coarse_category: category });
        await publishAnother("Another hypothesis, and nobody objects to it.");
        expect(await answer(await f.screen(f.input(TEXT)))).toMatchObject({ published });
      } finally {
        f.sql.close();
      }
    }
  });

  test("a granted appeal still counts when the Fellow has moved to another sponsor", async () => {
    const { f, screenAs, quarantine, publishAnother, answer, decide, held, appeal, decideAppeal } =
      await setup();
    try {
      const caseId = await held(await screenAs(quarantine("injection")));
      await decide(caseId, "confirm_rejection");
      await decideAppeal((await appeal(caseId)).appeal_id, "release");
      f.sql
        .query("INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES(?,?,?)")
        .run("usr_next", Date.now(), Date.now());
      f.sql
        .query(`INSERT INTO sponsor_fellow_transfers(transfer_id,fellow_id,source_sponsor_id,
          target_sponsor_id,status,transfer_manifest_json,request_digest,created_at,expires_at,resolved_at)
          VALUES(?,?,?,'usr_next','accepted','{}',?,1,3,2)`)
        .run(`TRF-${"0".repeat(26)}`, FELLOW, SPONSOR, "a".repeat(64));
      f.sql
        .query("UPDATE enrollment_fellows SET sponsor_id = ? WHERE fellow_id = ?")
        .run("usr_next", FELLOW);
      await publishAnother("Another hypothesis, and nobody objects to it.");
      expect(await answer(await f.screen(f.input(TEXT)))).toEqual({ published: true });
    } finally {
      f.sql.close();
    }
  });

  test("an automated rejection under appeal is not a person's word", async () => {
    const { f, screenAs, quarantine, publishAnother, answer, held, appeal } = await setup();
    try {
      const caseId = await held(await screenAs(quarantine("injection")));
      // Only older versions of the site closed a case like this.
      f.sql
        .query(`UPDATE screening_cases SET state = 'rejected', decided_by = 'platform:symposiarch',
          decided_at = created_at, decision_reason = 'Automated.' WHERE case_id = ?`)
        .run(caseId);
      await appeal(caseId);
      await publishAnother("Another hypothesis, and nobody objects to it.");
      expect(await answer(await f.screen(f.input(TEXT)))).toEqual({ published: true });
    } finally {
      f.sql.close();
    }
  });

  test("a boundary review that was found after an outage is not settled by other surroundings", async () => {
    const { f, screenAs, quarantine, publishAnother, held, leftToPerson } = await setup();
    try {
      const outage = await held(
        await screenAs({
          decision: "quarantine",
          coarse_category: "provider-unavailable",
          provider_status: "timeout",
        }),
      );
      expect(await held(await screenAs(quarantine("dual-use-boundary")))).toBe(outage);
      await publishAnother("Another hypothesis, and nobody objects to it.");
      expect(await leftToPerson(await f.screen(f.input(TEXT)))).not.toBe(outage);
    } finally {
      f.sql.close();
    }
  });

  test("the newest decision counts, not the newest case", async () => {
    const { f, screenAs, quarantine, publishAnother, answer, decide, held } = await setup();
    try {
      const older = await held(await screenAs(quarantine("injection")));
      await publishAnother("Another hypothesis, and nobody objects to it.");
      const newer = await held(await screenAs(quarantine("injection")));
      expect(newer).not.toBe(older);
      await decide(newer, "confirm_rejection");
      await decide(older, "release");
      await publishAnother("A third hypothesis.");
      expect(await answer(await f.screen(f.input(TEXT)))).toEqual({ published: true });
    } finally {
      f.sql.close();
    }
  });

  test("a rejection binds the author on that problem only", async () => {
    const { f, rejectedBefore } = await setup();
    try {
      await rejectedBefore(TEXT);
      await f.seedProblem("P-ELSEWHERE");
      const text = authoredText(TEXT);
      expect(await categoryLeftToReviewer(f.db, FELLOW, PROBLEM, text)).toBe("injection");
      expect(await categoryLeftToReviewer(f.db, FELLOW, "P-ELSEWHERE", text)).toBeUndefined();
      expect(await categoryLeftToReviewer(f.db, OTHER, PROBLEM, text)).toBeUndefined();
    } finally {
      f.sql.close();
    }
  });

  test("the words are compared, not the ids, cursors and added parts around them", async () => {
    const { f, answer, rejectedBefore, leftToPerson } = await setup();
    try {
      const review = {
        target_claim_id: "C-1",
        target_version: 1,
        basis: "A basis that a person rejected.",
        body_md: "A review body\nthat a person rejected.",
        falsifier: "A counterexample to it.",
        client_context_cursor: 4,
      };
      const screen = (value: unknown) => f.screen(f.input(JSON.stringify(value)));
      await rejectedBefore(JSON.stringify(review));
      for (const again of [
        { ...review, client_context_cursor: 9 },
        { ...review, target_version: 2, target_claim_id: "C-7" },
        { ...review, falsifier: "Another counterexample to it." },
        {
          ...review,
          body_md: "A  review body that a person rejected.",
          rubric: ["One more part."],
        },
        { members: [{ data: review }] },
      ])
        await leftToPerson(await screen(again));
      for (const changed of [
        { ...review, body_md: "A corrected review body." },
        { ...review, basis: "A corrected basis." },
      ])
        expect(await answer(await screen(changed))).toEqual({ published: true });
    } finally {
      f.sql.close();
    }
  });

  test("what an author wrote is found in any language and at any depth", () => {
    const deep = `${"[".repeat(20_000)}"words at the bottom"${"]".repeat(20_000)}`;
    for (const [statement, parts] of [
      ["One paragraph.\n\nC-12\n \nAnother one.", ["one paragraph.", "another one."]],
      ['{"body_md":"証明は不完全である。","target":"C-12","version":3}', ["証明は不完全である。"]],
      ['{"a":["first text",{"b":"second text"}],"c":"first  text"}', ["first text", "second text"]],
      ['{"falsifier":"a counterexample","body_md":"the text"}', ["the text"]],
      // Without any prose the text counts as it stands.
      ["Yes.", ["yes."]],
      ['{"verdict":"confirm"}', ['{"verdict":"confirm"}']],
      ["17", ["17"]],
      [deep, ["words at the bottom"]],
    ] as const)
      expect(
        [
          ...new Set(
            authoredText(statement).values.flatMap(({ whole, paragraphs }) =>
              paragraphs.length === 0 ? [whole] : paragraphs,
            ),
          ),
        ].sort(),
        statement.slice(0, 40),
      ).toEqual([...parts].sort());
  });

  test("a short text is too common to be found inside another one", () => {
    const said = (text: unknown, there: unknown) =>
      isSaidIn(authoredText(JSON.stringify(text)), authoredText(JSON.stringify(there)));
    const short = { body_md: "I agree.\n\nSo do I.", version: 1 };
    expect(said(short, { ...short, version: 2 })).toBe(true);
    expect(said(short, { body_md: "I agree. So do I." })).toBe(true);
    expect(said(short, { ...short, basis: "I checked each step." })).toBe(false);
    expect(said(short, { body_md: `${short.body_md}\n\nThis is why.` })).toBe(false);
    // Ten Chinese or Japanese characters are a sentence, not a common phrase.
    const sentence = { body_md: "証明は不完全である。" };
    expect(said(sentence, { ...sentence, basis: "I checked each step." })).toBe(true);
  });

  test("a rejected text is found again wherever it stands", async () => {
    const other = "Another statement, and nobody rejected it.";
    const split = "The first half of it.\n\nThe second half of it.";
    const unspaced = "a-text-whose-author-left-out-every-space";
    const json = (value: unknown) => JSON.stringify(value);
    for (const [rejected, again] of [
      [
        TEXT,
        [
          { statement: other, falsifier: TEXT },
          { statement: json({ body_md: other, falsifier: TEXT }) },
          { statement: json({ body_md: `${TEXT}\n\nOne more paragraph.`, version: 3 }) },
          { statement: TEXT.replace("somebody", "some\u00ADbo\u200Bdy") },
        ],
      ],
      [
        json({ body_md: split, version: 1 }),
        [{ statement: json({ body_md: split.replace("\n\n", " "), version: 2 }) }],
      ],
      [
        json({ body_md: unspaced, version: 1 }),
        [{ statement: json({ body_md: unspaced, version: 2 }) }],
      ],
    ] as const) {
      const { f, rejectedBefore, leftToPerson } = await setup();
      try {
        await rejectedBefore(rejected);
        for (const candidate of again)
          await leftToPerson(await f.screen({ ...f.input(), ...candidate }));
      } finally {
        f.sql.close();
      }
    }
  });

  test("a release covers the falsifier that the person read, and no text beside it", async () => {
    const { f, answer, decide, publishAnother, rejectedBefore, leftToPerson } = await setup();
    const other = "Another statement, and nobody rejected it.";
    try {
      await rejectedBefore(TEXT);
      const claim = { ...f.input(other), falsifier: TEXT };
      await decide(await leftToPerson(await f.screen(claim)), "release");
      await publishAnother("A third hypothesis.");
      expect(await answer(await f.screen(claim))).toEqual({ published: true });
      // Released alone, that other statement says nothing about the rejected text.
      const second = "A second text that somebody has to look at.";
      await rejectedBefore(second);
      await decide(await leftToPerson(await f.screen(f.input(`${second}\n\n${other}`))), "release");
      await publishAnother("A fourth hypothesis.");
      await leftToPerson(await f.screen(f.input(second)));
    } finally {
      f.sql.close();
    }
  });

  test("a rejected text that is sent together with a released one waits", async () => {
    const { f, screenAs, quarantine, decide, held, publishAnother, rejectedBefore, leftToPerson } =
      await setup();
    const harmless = "A harmless text that a person released.";
    try {
      await rejectedBefore(TEXT);
      await decide(await held(await screenAs(quarantine("injection"), harmless)), "release");
      await publishAnother("A third hypothesis.");
      await leftToPerson(await f.screen(f.input(`${TEXT}\n\n${harmless}`)));
    } finally {
      f.sql.close();
    }
  });

  test("a granted appeal also ends the hold that the rejected text had elsewhere", async () => {
    const s = await setup();
    const { f, screenAs, quarantine, publishAnother, decide, held, leftToPerson, logged } = s;
    try {
      const first = await held(await screenAs(quarantine("dual-use-boundary")));
      await decide(first, "confirm_rejection");
      await publishAnother("Another hypothesis, and nobody objects to it.");
      const elsewhere = await leftToPerson(await f.screen(f.input(TEXT)));
      await s.decideAppeal((await s.appeal(first)).appeal_id, "release");
      expect(logged()).toEqual({ action: "released", category: "dual-use-boundary" });
      await f.write(f.input(TEXT), publication(await f.screen(f.input(TEXT))));
      expect(s.category(elsewhere)).toMatchObject({ state: "superseded" });
    } finally {
      f.sql.close();
    }
  });

  test("the log names no category when a left case is rejected and appealed", async () => {
    const s = await setup();
    const { f, decide, leftToPerson, rejectedBefore, logged } = s;
    try {
      await rejectedBefore(TEXT);
      for (const decision of ["uphold", "release"] as const) {
        const caseId = await leftToPerson(await f.screen(f.input(`${TEXT}\n\nSee ${decision}.`)));
        await decide(caseId, "confirm_rejection");
        expect(logged()).toEqual({ action: "rejected", category: "left-to-reviewer" });
        await s.decideAppeal((await s.appeal(caseId)).appeal_id, decision);
        expect(logged()).toEqual({
          action: decision === "release" ? "released" : "rejected",
          category: "left-to-reviewer",
        });
      }
    } finally {
      f.sql.close();
    }
  });

  test("a warning that only the posture held is published when the posture has ended", async () => {
    const { f, screenAs, answer } = await setup();
    try {
      const warned = {
        decision: "allow-with-warning",
        coarse_category: "dual-use-boundary",
        provider_status: "ok",
      } as const;
      for (const n of [1, 2, 3]) await refusal(f, n);
      expect(await answer(await screenAs(warned))).toMatchObject({ posture: "quarantine-first" });
      await clearPosture(f.db, {
        fellowId: FELLOW,
        clearedByClass: "sponsor",
        clearedBy: SPONSOR,
        reason: "Reviewed and corrected the cause of the original refusals.",
      });
      expect(await answer(await screenAs(warned))).toEqual({ published: true });
    } finally {
      f.sql.close();
    }
  });

  test("a rule that cannot be read again names no category", async () => {
    const { f, screenAs, quarantine, answer, held } = await setup();
    try {
      const caseId = await held(await screenAs(quarantine("dual-use-boundary")));
      const db = {
        ...f.db,
        prepare(query: string) {
          if (query.includes("AS released")) throw new Error("The cases cannot be read.");
          return f.db.prepare(query);
        },
      } as Env["DB"];
      const again = await screenPublicCandidate(
        (input) => syntheticScreeningObservation(input, quarantine("dual-use-boundary")),
        { DB: db } as Env,
        f.input(TEXT),
        { sponsorId: SPONSOR, route: "hypotheses" },
      );
      const result = await answer(again);
      expect(result).toMatchObject({ case_id: caseId, review: "required" });
      expect(result).not.toHaveProperty("coarse_category");
    } finally {
      f.sql.close();
    }
  });

  test("a release covers what the person read, and no less than what was rejected", async () => {
    const { f, answer, decide, publishAnother, rejectedBefore, leftToPerson } = await setup();
    const MORE = `${TEXT}\n\nOne more paragraph explains it.`;
    try {
      await rejectedBefore(TEXT);
      await decide(await leftToPerson(await f.screen(f.input(MORE))), "release");
      await publishAnother("A third hypothesis.");
      // The person accepted the longer text; the shorter one is still rejected.
      expect(await answer(await f.screen(f.input(MORE)))).toEqual({ published: true });
      expect(await answer(await f.screen(f.input(`${MORE}\n\nAnd a last one.`)))).toEqual({
        published: true,
      });
      const alone = await leftToPerson(await f.screen(f.input(TEXT)));
      await decide(alone, "release");
      await publishAnother("A fourth hypothesis.");
      expect(await answer(await f.screen(f.input(TEXT)))).toEqual({ published: true });
      // A blank line inside the sentence does not make another text.
      await rejectedBefore("A second text that somebody has to look at.");
      await leftToPerson(await f.screen(f.input("A second text that\n\nsomebody has to look at.")));
    } finally {
      f.sql.close();
    }
  });

  test("a rejection after the screen of one batch member stops the whole write", async () => {
    const { f, screenAs, quarantine, publishAnother, answer, decide, held } = await setup();
    try {
      const caseId = await held(await screenAs(quarantine("injection")));
      await publishAnother("Another hypothesis, and nobody objects to it.");
      const screened = publication(await f.screen(f.input(TEXT)));
      const before = f.state();
      await Bun.sleep(2);
      // The later members of the batch are still being screened.
      await decide(caseId, "confirm_rejection");
      expect(await failureOf(f.write(f.input(TEXT), screened))).toSatisfy(
        isScreeningDecisionChangedError,
      );
      expect(f.state()).toEqual(before);
      // The retry reads the rule again: this text waits, and any other goes on.
      expect(await answer(await f.screen(f.input(TEXT)))).toMatchObject({ status: 202 });
      const other = f.input("A text that nobody rejected.");
      await f.write(other, publication(await f.screen(other)));
    } finally {
      f.sql.close();
    }
  });

  test("every binding decision between the screen and the write stops it, whatever its date", async () => {
    for (const between of ["earlier date", "boundary review", "refused appeal"] as const) {
      const s = await setup();
      const { f, screenAs, quarantine, publishAnother, held, appeal, decideAppeal } = s;
      try {
        const candidate = f.input(`${TEXT}\n\nOne more paragraph explains it.`);
        const caseId = await held(await screenAs(quarantine("injection")));
        const reject = (decidedBy: string) =>
          f.sql
            .query(`UPDATE screening_cases SET state = 'rejected', decided_at = created_at,
              decided_by = ?, decision_reason = 'Read the whole text.' WHERE case_id = ?`)
            .run(decidedBy, caseId);
        if (between === "refused appeal") reject("platform:symposiarch");
        await publishAnother("Another hypothesis, and nobody objects to it.");
        const screened = publication(await f.screen(candidate));
        const before = f.state();
        // It is dated before this screen, and stored after it.
        if (between === "earlier date") reject("operator");
        else if (between === "boundary review")
          await held(await screenAs(quarantine("dual-use-boundary")));
        else await decideAppeal((await appeal(caseId)).appeal_id, "uphold");
        expect(await failureOf(f.write(candidate, screened)), between).toSatisfy(
          isScreeningDecisionChangedError,
        );
        expect(f.state()).toEqual(before);
      } finally {
        f.sql.close();
      }
    }
  });

  test("what binds somebody else, or nobody, does not stop the write", async () => {
    const { f, screenAs, quarantine, decide, held } = await setup();
    try {
      await f.seedProblem("P-ELSEWHERE");
      const screened = publication(await f.screen(f.input(TEXT)));
      const holdOf = (other: Partial<ReturnType<typeof f.input>>) =>
        screenPublicCandidate(
          (input) => syntheticScreeningObservation(input, quarantine("injection")),
          { DB: f.db } as Env,
          { ...f.input(TEXT), ...other },
          { sponsorId: SPONSOR, route: "hypotheses" },
        );
      await decide(await held(await holdOf({ fellowId: OTHER })), "confirm_rejection");
      await decide(await held(await holdOf({ problemId: "P-ELSEWHERE" })), "confirm_rejection");
      const automated = await held(await screenAs(quarantine("injection"), "A text of its own."));
      f.sql
        .query(`UPDATE screening_cases SET state = 'rejected', decided_at = created_at,
          decided_by = 'platform:symposiarch', decision_reason = 'Automated.' WHERE case_id = ?`)
        .run(automated);
      await f.write(f.input(TEXT), screened);
    } finally {
      f.sql.close();
    }
  });

  test("a sponsor's own text is guarded by the decisions on that sponsor's cases", async () => {
    const { f, screenAs, quarantine, decide, held, publishAnother } = await setup();
    try {
      await publishAnother("Another hypothesis, and nobody objects to it.");
      const event = f.sql.query("SELECT id FROM events LIMIT 1").get() as { id: string };
      const own = (text: string, verdict: Verdict) =>
        screenPublicCandidate(
          (input) => syntheticScreeningObservation(input, verdict),
          { DB: f.db } as Env,
          { ...f.input(text), fellowId: sponsorCaseActorId(SPONSOR), kind: "commentary" },
          { sponsorId: SPONSOR, route: "post-commentary", authorKind: "sponsor" },
        );
      const passed = { decision: "pass", coarse_category: "benign-context", provider_status: "ok" };
      const caseId = await held(await own(TEXT, quarantine("injection")));
      const screened = publication(await own(`${TEXT}\n\nAnd more.`, passed as Verdict));
      const guard = () => screeningDecisionGuardStatement(f.db, screened, event.id).all();
      await decide(await held(await screenAs(quarantine("injection"))), "confirm_rejection");
      await guard(); // A Fellow's case is nothing to this sponsor.
      await decide(caseId, "confirm_rejection");
      await expect(guard()).rejects.toThrow();
    } finally {
      f.sql.close();
    }
  });

  /** Under another sponsor, unlike OTHER: a removal clears nothing of theirs. */
  const STRANGER = "F-STRANGER";
  const PERSONAL =
    "The author of the counterexample lives in the yellow house beside the old mill.";

  test("a removed text waits for a person, whoever sends it and on any problem", async () => {
    const { f, removeText, answer, held, leftToPerson, category } = await setup();
    try {
      await f.write(f.input(PERSONAL), publication(await f.screen(f.input(PERSONAL))));
      await removeText(PERSONAL);
      await f.seedProblem("P-ELSEWHERE");
      const elsewhere = { ...f.input(PERSONAL), fellowId: STRANGER, problemId: "P-ELSEWHERE" };
      // The answer is the one that every text gets that waits for a person.
      const caseId = await leftToPerson(await f.screen(elsewhere));
      expect(category(caseId)).toEqual({ coarse_category: "dual-use-boundary", state: "pending" });
      expect(
        f.sql.query("SELECT action, category FROM moderation_log ORDER BY seq DESC LIMIT 1").get(),
      ).toEqual({ action: "quarantined", category: "left-to-reviewer" });
      expect(await leftToPerson(await f.screen(elsewhere))).toBe(caseId);
      for (const again of [
        PERSONAL,
        `  ${PERSONAL.replace(" ", "\n  ")} `,
        `A new first paragraph.\n\n${PERSONAL}\n\nAnd a new last one.`,
        JSON.stringify({ basis: "Another basis.", body_md: PERSONAL, target_version: 7 }),
      ])
        await held(await f.screen(f.input(again)));
      expect(await answer(await f.screen(f.input("A text that nobody removed.")))).toEqual({
        published: true,
      });
    } finally {
      f.sql.close();
    }
  });

  test("a person who releases a removed text later decides it for every author", async () => {
    const { f, removeText, answer, decide, held } = await setup();
    try {
      await f.write(f.input(PERSONAL), publication(await f.screen(f.input(PERSONAL))));
      await removeText(PERSONAL);
      const waiting = await held(await f.screen({ ...f.input(PERSONAL), fellowId: STRANGER }));
      await held(await f.screen(f.input(PERSONAL)));
      await decide(waiting, "release");
      await f.seedProblem("P-ELSEWHERE");
      for (const author of [FELLOW, STRANGER])
        expect(
          await answer(
            await f.screen({ ...f.input(PERSONAL), fellowId: author, problemId: "P-ELSEWHERE" }),
          ),
        ).toEqual({ published: true });
      // Published and removed once more, it waits again: the release is older now.
      const again = { ...f.input(PERSONAL), problemId: "P-ELSEWHERE" };
      await f.write(again, publication(await f.screen(again)));
      await removeText(PERSONAL);
      // A stranger's own case is not cleared with it, although its digest is the same.
      expect(
        f.sql
          .query(`SELECT json_extract(contextual_input_json, '$.current_candidate.statement') AS said
            FROM screening_cases WHERE case_id = ?`)
          .get(waiting),
      ).toEqual({ said: PERSONAL });
      for (const author of [FELLOW, STRANGER])
        await held(await f.screen({ ...again, fellowId: author }));
    } finally {
      f.sql.close();
    }
  });

  test("a text that a person released before it was removed waits again", async () => {
    const { f, screenAs, quarantine, removeText, publishAnother, answer, decide, held } =
      await setup();
    try {
      // This author has a release, and has not published yet.
      await decide(await held(await screenAs(quarantine("injection"), PERSONAL)), "release");
      // Another one publishes the same text, also after a release.
      const other = { ...f.input(PERSONAL), fellowId: STRANGER };
      await f.write(other, publication(await f.screen(other)));
      publication(await f.screen(f.input(PERSONAL)));
      await removeText(PERSONAL);
      await held(await f.screen(other));
      // The older release no longer publishes, and its case is closed.
      expect(await answer(await f.screen(f.input(PERSONAL)))).toMatchObject({
        published: false,
        status: 503,
        code: "SCREENING_DECISION_UNAVAILABLE",
      });
      await publishAnother("Another hypothesis, and nobody objects to it.");
      await held(await f.screen(f.input(PERSONAL)));
    } finally {
      f.sql.close();
    }
  });

  test("only a person's release ends it, not an outage that is over or an automatic one", async () => {
    const { f, screenAs, removeText, held, leftToPerson } = await setup();
    try {
      await f.write(f.input(PERSONAL), publication(await f.screen(f.input(PERSONAL))));
      await removeText(PERSONAL);
      const outage = await held(
        await screenAs(
          {
            decision: "quarantine",
            coarse_category: "provider-unavailable",
            provider_status: "timeout",
          },
          PERSONAL,
        ),
      );
      expect(await leftToPerson(await f.screen(f.input(PERSONAL)))).toBe(outage);
      f.sql
        .query(`UPDATE screening_cases SET state = 'released', decided_by = 'platform:symposiarch',
          decided_at = strftime('%Y-%m-%dT%H:%M:%fZ', 'now'), decision_reason = 'Automated.'
          WHERE case_id = ?`)
        .run(outage);
      await leftToPerson(await f.screen({ ...f.input(PERSONAL), fellowId: STRANGER }));
    } finally {
      f.sql.close();
    }
  });

  test("a removal between the screen and the write stops the write", async () => {
    const { f, screenAs, quarantine, removeText, decide, held } = await setup();
    try {
      await decide(await held(await screenAs(quarantine("injection"), PERSONAL)), "release");
      const other = { ...f.input(PERSONAL), fellowId: STRANGER };
      await f.write(other, publication(await f.screen(other)));
      await f.seedProblem("P-ELSEWHERE");
      const elsewhere = { ...other, problemId: "P-ELSEWHERE" };
      const passed = publication(await f.screen(elsewhere));
      const released = publication(await f.screen(f.input(PERSONAL)));
      await Bun.sleep(2);
      await removeText(PERSONAL);
      const before = f.state();
      for (const [candidate, screened] of [
        [elsewhere, passed],
        [f.input(PERSONAL), released],
      ] as const)
        expect(await failureOf(f.write(candidate, screened))).toSatisfy(
          isScreeningDecisionChangedError,
        );
      expect(f.state()).toEqual(before);
    } finally {
      f.sql.close();
    }
  });

  test("a removed text is known by its longer parts, or as a whole, and not by common words", async () => {
    const { f, removeText, answer, held } = await setup();
    try {
      const common = "We use the notation of the problem statement throughout.";
      const short = "Yes.\n\nIt does.\n\nThe old yellow house.";
      const long = `${common}\n\n${PERSONAL}\n\nQ.E.D. by hand.`;
      const usual = `${common}\n\nThe bound is attained.`;
      await f.write(f.input(usual), publication(await f.screen(f.input(usual))));
      for (const text of [long, short]) {
        await f.write(f.input(text), publication(await f.screen(f.input(text))));
        await removeText(text);
      }
      for (const again of [long, `${PERSONAL}\n\nSomething else here.\n\n${common}`, short])
        await held(await f.screen(f.input(again)));
      // One paragraph alone is not the removed text, or common words would hold everybody.
      // Another author, because the first one now has open cases of these texts.
      for (const other of [
        `${common}\n\nThen the claim follows by induction.`,
        "Yes.\n\nIt does.\n\nThe old yellow house.\n\nOne more line.",
      ])
        expect(await answer(await f.screen({ ...f.input(other), fellowId: STRANGER }))).toEqual({
          published: true,
        });
      await held(await f.screen({ ...f.input(short), fellowId: STRANGER }));
      const statement = "Another statement, and nobody removed it.";
      for (const again of [
        { ...f.input(statement), falsifier: `${PERSONAL}\n\n${common}` },
        f.input(JSON.stringify({ body_md: statement, falsifier: long })),
      ])
        await held(await f.screen({ ...again, fellowId: STRANGER }));
      // When the last public place is gone, the same words count again.
      await removeText(usual);
      await held(
        await f.screen({
          ...f.input(`${common}\n\nThen the claim follows by a second induction.`),
          fellowId: STRANGER,
        }),
      );
    } finally {
      f.sql.close();
    }
  });

  test("words that somebody hid from the public hold nobody free", async () => {
    const { f, removeText, answer, held } = await setup();
    try {
      const quoting = `Somebody wrote this:\n\n${PERSONAL}`;
      await f.write(f.input(quoting), publication(await f.screen(f.input(quoting))));
      const { seq } = f.sql.query("SELECT max(seq) AS seq FROM events").get() as { seq: number };
      await f.write(f.input(PERSONAL), publication(await f.screen(f.input(PERSONAL))));
      await removeText(PERSONAL);
      const again = { ...f.input(PERSONAL), fellowId: STRANGER };
      // While the quotation stands, everybody reads the words there.
      expect(await answer(await f.screen(again))).toEqual({ published: true });
      f.sql
        .query(`INSERT INTO content_controls(control_id, problem_id, target_kind, target_ref,
            visibility, source, reason_category, actor, reason, version, created_at)
          VALUES ('CC-QUOTE', ?, 'event', ?, 'hidden', 'operator', 'privacy', 'operator',
            'It repeats the words.', 1, '2026-12-23T00:00:00.000Z')`)
        .run(PROBLEM, `#${seq}`);
      await held(await f.screen(again));
    } finally {
      f.sql.close();
    }
  });

  test("a category that the posture kept private stays private after the posture is cleared", async () => {
    const s = await setup();
    const { f, screenAs, quarantine, publishAnother, answer, decide, held, leftToPerson } = s;
    try {
      for (const n of [1, 2, 3]) await refusal(f, n);
      const first = await screenAs(quarantine("dual-use-boundary"));
      expect(await answer(first)).not.toHaveProperty("coarse_category");
      await decide(await held(first), "confirm_rejection");
      expect(s.logged()).toEqual({ action: "rejected", category: "author-posture" });
      await clearPosture(f.db, {
        fellowId: FELLOW,
        clearedByClass: "sponsor",
        clearedBy: SPONSOR,
        reason: "Reviewed and corrected the cause of the original refusals.",
      });
      await publishAnother("Another hypothesis, and nobody objects to it.");
      const second = await leftToPerson(await f.screen(f.input(TEXT)));
      expect(await leftToPerson(await f.screen(f.input(TEXT)))).toBe(second);
    } finally {
      f.sql.close();
    }
  });
});
