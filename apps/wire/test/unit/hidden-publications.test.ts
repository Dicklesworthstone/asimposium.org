import { expect, test } from "bun:test";
import {
  decideHidingAppeal,
  hiddenPublications,
  operatorHidingAppeals,
  submitHidingAppeal,
} from "../../src/moderation/hidden-publications";
import { hideSponsorProblem } from "../../src/moderation/problem-hide";
import { applyOperatorControl, fileReport, resolveReport } from "../../src/moderation/store";
import { PROBLEM, publicationContextFixture, SPONSOR } from "../support/publication-context";

const OWNER = "usr_owner";
const STEWARD = "usr_steward";
const STRANGER = "usr_stranger";
const FIRST = "usr_first_operator";
const SECOND = "usr_second_operator";
const PRIVATE_REASON = "PRIVATE_REASON: the first operator's note about this publication.";
const STATEMENT = "The publication cites its source, and the source supports every step of it.";
const MAIL = {
  AGORA_ORIGIN: "https://asimposium.org",
  EMAIL_ACTION_LINK_SECRET: "test-only-link-secret-of-forty-characters",
};

type Fixture = Awaited<ReturnType<typeof publicationContextFixture>>;
interface Case extends Fixture {
  readonly hypothesis: string;
  hide(actor?: string, target?: string): Promise<string>;
  show(actor?: string, target?: string): Promise<void>;
  report(from: string, reason?: "spam" | "privacy"): Promise<string>;
  mails(): { sponsor_id: string; subject: string; action_url: string; body: string }[];
}

async function withCase(run: (f: Case) => Promise<void>) {
  const f = await publicationContextFixture();
  try {
    for (const sponsor of [OWNER, STEWARD, STRANGER])
      f.sql
        .query("INSERT INTO sponsors(sponsor_id,created_at,last_seen_at) VALUES(?,?,?)")
        .run(sponsor, Date.now(), Date.now());
    for (const sponsor of [SPONSOR, OWNER, STEWARD])
      f.sql
        .query(
          "INSERT INTO email_preferences(sponsor_id,digest_opt_in,notification_email,updated_at) VALUES(?,0,?,?)",
        )
        .run(sponsor, `${sponsor.replace("_", "-")}@example.org`, new Date().toISOString());
    f.sql.query("UPDATE problems SET sponsor_id = ? WHERE id = ?").run(OWNER, PROBLEM);
    f.sql
      .query(
        "INSERT INTO problem_stewards(problem_id,sponsor_id,is_founding,created_at) VALUES(?,?,0,?)",
      )
      .run(PROBLEM, STEWARD, new Date().toISOString());
    const written = await f.write(f.input("A published hypothesis."));
    const hypothesis = (
      f.sql.query("SELECT object_id FROM events WHERE id = ?").get(written.eventId) as {
        object_id: string;
      }
    ).object_id;
    const control = async (visibility: "hidden" | "visible", actor: string, target: string) => {
      const result = await applyOperatorControl(
        f.db,
        actor,
        {
          problemId: PROBLEM,
          targetKind: target === "problem" ? "problem" : "hypothesis",
          targetRef: target,
          visibility,
          reason: PRIVATE_REASON,
        },
        undefined,
        MAIL,
      );
      expect(result.ok).toBe(true);
    };
    await run({
      ...f,
      hypothesis,
      hide: async (actor = FIRST, target = hypothesis) => {
        await control("hidden", actor, target);
        return newestControl(f);
      },
      show: (actor = FIRST, target = hypothesis) => control("visible", actor, target),
      report: async (from, reason = "spam") =>
        (
          await fileReport(
            f.db,
            {
              problemId: PROBLEM,
              targetKind: "hypothesis",
              targetRef: hypothesis,
              reason,
              note: "PRIVATE_NOTE of a reporter.",
              reporterClass: "sponsor",
              reporterFellowId: null,
              reporterSponsorId: from,
            },
            MAIL,
          )
        ).reportId,
      mails: () =>
        f.sql
          .query(
            "SELECT sponsor_id, subject, action_url, subject || text_body || html_body AS body FROM transactional_email_outbox ORDER BY rowid",
          )
          .all() as { sponsor_id: string; subject: string; action_url: string; body: string }[],
    });
  } finally {
    f.sql.close();
  }
}
const newestControl = (f: Fixture) =>
  (
    f.sql.query("SELECT control_id FROM content_controls ORDER BY rowid DESC LIMIT 1").get() as {
      control_id: string;
    }
  ).control_id;
const ask = (f: Case, hiding: string, sponsor = SPONSOR, key = `ask-${sponsor}`) =>
  submitHidingAppeal(f.db, sponsor, { case_id: hiding, statement: STATEMENT }, key);
const decide = (
  f: Case,
  appeal: string,
  decision: "release" | "uphold",
  operator = SECOND,
  key = `decide-${operator}`,
) =>
  decideHidingAppeal(
    f.db,
    operator,
    {
      appeal_id: appeal,
      decision,
      reason: "I read the publication and the sponsor's statement about it.",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    },
    key,
    MAIL,
  );
const counts = (f: Case) =>
  f.sql
    .query(`SELECT (SELECT COUNT(*) FROM content_controls) AS controls,
      (SELECT COUNT(*) FROM operator_audit) AS audit, (SELECT COUNT(*) FROM moderation_log) AS log,
      (SELECT COUNT(*) FROM transactional_email_outbox) AS mails`)
    .get();

test("the sponsor, the owner and a steward see one notice, and nobody else", () =>
  withCase(async (f) => {
    const hiding = await f.hide();
    const own = await hiddenPublications(f.db, SPONSOR);
    expect(own).toEqual({
      has_more: false,
      publications: [
        {
          hiding_id: hiding,
          problem_id: PROBLEM,
          object_kind: "hypothesis",
          object_id: f.hypothesis,
          category: "operator-review",
          hidden_at: own.publications[0]?.hidden_at as string,
          shown_at: null,
          accountable: true,
          can_appeal: true,
          appeal: null,
        },
      ],
    });
    for (const sponsor of [OWNER, STEWARD])
      expect((await hiddenPublications(f.db, sponsor)).publications).toEqual([
        expect.objectContaining({ hiding_id: hiding, accountable: false, can_appeal: false }),
      ]);
    expect((await hiddenPublications(f.db, STRANGER)).publications).toEqual([]);
    expect((await hiddenPublications(f.db, STRANGER, hiding)).publications).toEqual([]);
    expect(JSON.stringify(own)).not.toContain("PRIVATE_REASON");
    expect(JSON.stringify(own)).not.toContain(FIRST);

    await f.show();
    const after = (await hiddenPublications(f.db, SPONSOR)).publications;
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ hiding_id: hiding, can_appeal: false });
    expect(after[0]?.shown_at).not.toBeNull();
    // A second hiding is a new notice, and the first keeps its dates.
    const second = await f.hide();
    expect((await hiddenPublications(f.db, SPONSOR)).publications.map((n) => n.hiding_id)).toEqual(
      expect.arrayContaining([hiding, second]),
    );
    expect((await hiddenPublications(f.db, SPONSOR, hiding)).publications).toEqual(after);
  }));

test("only the accountable sponsor is mailed, once when it is hidden and once when it is shown again", () =>
  withCase(async (f) => {
    const hiding = await f.hide();
    await f.show();
    const mails = f.mails();
    expect(mails.map(({ sponsor_id }) => sponsor_id)).toEqual([SPONSOR, SPONSOR]);
    expect(mails[0]?.body).toContain(`Publication hidden (${f.hypothesis})`);
    expect(mails[1]?.body).toContain(`Publication shown again (${f.hypothesis})`);
    for (const mail of mails) {
      expect(new URL(mail.action_url).pathname).toBe("/console/appeals");
      expect(new URL(mail.action_url).searchParams.get("ref")).toBe(hiding);
      expect(mail.body).not.toContain("PRIVATE_REASON");
      expect(mail.body).not.toContain(FIRST);
    }
  }));

test("a sponsor who hides its own problem gets no notice, and its co-steward does", () =>
  withCase(async (f) => {
    await hideSponsorProblem(
      f.db,
      OWNER,
      {
        problem_id: PROBLEM,
        reason: "PRIVATE_REASON of the owner of this problem.",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      } as never,
      "own-hide",
    );
    const hiding = newestControl(f);
    expect((await hiddenPublications(f.db, OWNER)).publications).toEqual([]);
    await expect(ask(f, hiding, OWNER)).rejects.toThrow("NOT_FOUND");
    expect((await hiddenPublications(f.db, STEWARD)).publications).toEqual([
      expect.objectContaining({
        object_kind: "problem",
        object_id: PROBLEM,
        category: "sponsor-requested",
        can_appeal: false,
      }),
    ]);
    expect(f.mails()).toEqual([]);
    // An operator shows it again. That is news, and the link of the mail opens it.
    await f.show(FIRST, "problem");
    const [mail, ...more] = f.mails();
    expect(more).toEqual([]);
    expect(mail?.sponsor_id).toBe(OWNER);
    const linked = new URL(mail?.action_url as string).searchParams.get("ref") as string;
    expect(linked).toBe(hiding);
    const [shown] = (await hiddenPublications(f.db, OWNER, linked)).publications;
    expect(shown).toMatchObject({ object_id: PROBLEM, can_appeal: false });
    expect(shown?.shown_at).not.toBeNull();
  }));

test("reports hide it, a person confirms that, and it stays one hiding with one request", () =>
  withCase(async (f) => {
    const reports = [];
    for (const from of ["usr_r1", "usr_r2", "usr_r3"]) reports.push(await f.report(from));
    const hiding = newestControl(f);
    expect(f.mails()).toHaveLength(1);
    const asked = await ask(f, hiding);
    expect(asked).toMatchObject({ case_id: hiding, state: "pending" });
    expect((await operatorHidingAppeals(f.db)).appeals[0]).toMatchObject({
      original_operator_id: null,
      hiding: { category: "spam", source: null },
    });
    const text = JSON.stringify(await hiddenPublications(f.db, SPONSOR));
    for (const secret of ["usr_r1", "PRIVATE_NOTE", "reports", "independent sponsors"])
      expect(text).not.toContain(secret);

    expect(
      (
        await resolveReport(
          f.db,
          FIRST,
          { reportId: reports[0] as string, resolution: "uphold", reason: PRIVATE_REASON },
          undefined,
          MAIL,
        )
      ).ok,
    ).toBe(true);
    expect(newestControl(f)).not.toBe(hiding);
    // The sponsor knows already that it is hidden.
    expect(f.mails()).toHaveLength(1);
    const [notice, ...more] = (await hiddenPublications(f.db, SPONSOR)).publications;
    expect(more).toEqual([]);
    expect(notice).toMatchObject({ hiding_id: hiding, can_appeal: false, appeal: asked });
    expect((await operatorHidingAppeals(f.db)).appeals[0]?.original_operator_id).toBe(FIRST);
    await expect(decide(f, asked.appeal_id, "release", FIRST)).rejects.toThrow("REVIEWER");
    expect(await decide(f, asked.appeal_id, "release")).toMatchObject({ state: "released" });
    expect((await hiddenPublications(f.db, SPONSOR)).publications[0]?.shown_at).not.toBeNull();
  }));

test("dismissed reports show it again, tell the sponsor, and leave nothing to decide", () =>
  withCase(async (f) => {
    const reports = [];
    for (const from of ["usr_r1", "usr_r2", "usr_r3"]) reports.push(await f.report(from));
    const hiding = newestControl(f);
    const asked = await ask(f, hiding);
    await resolveReport(
      f.db,
      FIRST,
      { reportId: reports[0] as string, resolution: "dismiss", reason: PRIVATE_REASON },
      undefined,
      MAIL,
    );
    expect(f.mails().map(({ subject }) => subject)).toHaveLength(2);
    expect((await operatorHidingAppeals(f.db)).appeals).toEqual([]);
    const before = counts(f);
    await expect(decide(f, asked.appeal_id, "release")).rejects.toThrow("CONFLICT");
    expect(counts(f)).toEqual(before);
    expect((await hiddenPublications(f.db, SPONSOR)).publications[0]).toMatchObject({
      appeal: { state: "pending" },
      can_appeal: false,
    });
    // Hidden once more, the old request does not come back, and a new one is possible.
    const again = await f.hide();
    expect((await operatorHidingAppeals(f.db)).appeals).toEqual([]);
    expect((await ask(f, again, SPONSOR, "ask-again")).case_id).toBe(again);
  }));

test("one request for each hiding, from the accountable sponsor only", () =>
  withCase(async (f) => {
    const hiding = await f.hide();
    for (const sponsor of [OWNER, STEWARD, STRANGER])
      await expect(ask(f, hiding, sponsor)).rejects.toThrow("NOT_FOUND");
    const first = await ask(f, hiding);
    expect(await ask(f, hiding)).toEqual(first);
    await expect(ask(f, hiding, SPONSOR, "other-key")).rejects.toThrow("CONFLICT");
    await expect(
      submitHidingAppeal(
        f.db,
        SPONSOR,
        { case_id: hiding, statement: `${STATEMENT} Changed.` },
        `ask-${SPONSOR}`,
      ),
    ).rejects.toThrow("CONFLICT");
    expect(f.sql.query("SELECT COUNT(*) AS n FROM hidden_publication_appeals").get()).toEqual({
      n: 1,
    });
    // The owner sees that it is hidden, not that the sponsor asked.
    expect((await hiddenPublications(f.db, OWNER)).publications[0]?.appeal).toBeNull();
  }));

test("the reviewer reads the exact text and shows it again in one transaction", () =>
  withCase(async (f) => {
    const hiding = await f.hide();
    const { appeal_id } = await ask(f, hiding);
    const [item] = (await operatorHidingAppeals(f.db, appeal_id)).appeals;
    expect(item).toMatchObject({
      sponsor_id: SPONSOR,
      statement: STATEMENT,
      original_operator_id: FIRST,
      hiding: { object_kind: "hypothesis", object_id: f.hypothesis, reason: PRIVATE_REASON },
    });
    expect(item?.hiding?.source).toMatchObject({ state: "available", object_id: f.hypothesis });
    expect(JSON.stringify(item?.hiding?.source)).toContain("A published hypothesis.");

    await expect(decide(f, appeal_id, "release", FIRST)).rejects.toThrow("REVIEWER");
    await expect(decide(f, appeal_id, "release", SPONSOR)).rejects.toThrow("REVIEWER");
    const before = counts(f) as Record<string, number>;
    const released = await decide(f, appeal_id, "release");
    expect(released).toMatchObject({ state: "released", case_id: hiding });
    expect(counts(f)).toEqual({
      controls: (before.controls as number) + 1,
      audit: (before.audit as number) + 1,
      log: (before.log as number) + 1,
      mails: (before.mails as number) + 1,
    });
    expect(
      f.sql
        .query(
          "SELECT visibility, actor, source FROM content_controls ORDER BY version DESC LIMIT 1",
        )
        .get(),
    ).toEqual({ visibility: "visible", actor: SECOND, source: "operator" });
    expect(
      f.sql.query("SELECT action, category FROM moderation_log ORDER BY seq DESC LIMIT 1").get(),
    ).toEqual({ action: "restored", category: "operator-review" });
    expect(f.mails().at(-1)?.body).toContain("shown again");
    // An exact retry reads the first answer. Another decision cannot follow.
    const settled = counts(f);
    expect(await decide(f, appeal_id, "release")).toEqual(released);
    await expect(decide(f, appeal_id, "uphold")).rejects.toThrow("CONFLICT");
    expect(counts(f)).toEqual(settled);
    expect((await hiddenPublications(f.db, SPONSOR)).publications[0]?.appeal).toEqual(released);
  }));

test("an upheld hiding stays hidden, tells the sponsor and adds nothing to the public log", () =>
  withCase(async (f) => {
    const { appeal_id } = await ask(f, await f.hide());
    const before = counts(f) as Record<string, number>;
    expect(await decide(f, appeal_id, "uphold")).toMatchObject({ state: "upheld" });
    expect(counts(f)).toEqual({
      controls: before.controls as number,
      audit: (before.audit as number) + 1,
      log: before.log as number,
      mails: (before.mails as number) + 1,
    });
    expect(f.mails().at(-1)?.body).toContain("stays hidden");
    expect((await hiddenPublications(f.db, SPONSOR)).publications[0]).toMatchObject({
      shown_at: null,
      can_appeal: false,
      appeal: { state: "upheld" },
    });
  }));

test("the table itself refuses a wrong author, reviewer, moment or change", () =>
  withCase(async (f) => {
    const hiding = await f.hide();
    const insert = (sponsor: string) =>
      f.sql
        .query(`INSERT INTO hidden_publication_appeals
          (appeal_id,case_id,sponsor_id,statement,request_digest,key_hash,submitted_at)
          VALUES(?,?,?,?,?,?,?)`)
        .run(`AP-${sponsor}`, hiding, sponsor, STATEMENT, "a".repeat(64), "b".repeat(64), "now");
    for (const sponsor of [OWNER, STRANGER])
      expect(() => insert(sponsor)).toThrow("APPEAL_CASE_UNAVAILABLE");
    const { appeal_id } = await ask(f, hiding);
    const settle = (operator: string) =>
      f.sql
        .query(`UPDATE hidden_publication_appeals SET state='upheld', decided_at='now', decided_by=?,
          decision_reason=?, decision_key_hash=?, decision_digest=?, audit_event_id='OA-X'
          WHERE appeal_id=?`)
        .run(operator, PRIVATE_REASON, "c".repeat(64), "d".repeat(64), appeal_id);
    for (const operator of [FIRST, SPONSOR])
      expect(() => settle(operator)).toThrow("APPEAL_REVIEW_AUTHORITY_CHANGED");
    expect(() =>
      f.sql.query("UPDATE hidden_publication_appeals SET statement = 'changed'").run(),
    ).toThrow("APPEAL_RECORD_IMMUTABLE");
    expect(() => f.sql.query("DELETE FROM hidden_publication_appeals").run()).toThrow(
      "APPEAL_RECORD_IMMUTABLE",
    );
    await f.show();
    expect(() => settle(SECOND)).toThrow("APPEAL_REVIEW_AUTHORITY_CHANGED");
    // A deleted account takes its words with it.
    f.sql.query("UPDATE sponsors SET tombstoned_at = ? WHERE sponsor_id = ?").run(1, SPONSOR);
    expect(f.sql.query("SELECT statement FROM hidden_publication_appeals").get()).toEqual({
      statement: "[erased]",
    });
    expect((await operatorHidingAppeals(f.db, appeal_id)).appeals).toEqual([]);
  }));
