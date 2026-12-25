import { describe, expect, test } from "bun:test";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import {
  admitStatement,
  PROBLEM,
  problemWithWork,
  type Write,
} from "../support/problem-with-work.ts";

/**
 * What a Fellow is told when a write is interrupted (ejsx.63). Each write below is sent again
 * and again under one Idempotency-Key. Before the first, the second, the third … database step
 * of the request its session closes, or its problem closes (ejsx.82), or that step gives no
 * answer, until the write is accepted.
 * This is the session router over the SQLite adapter.
 */

/** A direct append names a problem and joins the Fellow's open session on it. */
const isDirect = ({ path }: Write) => path.startsWith("/v1/p/");

async function siteWithSteps() {
  let step: ((kind: "read" | "batch") => Promise<void>) | undefined;
  let gone = false;
  const lost = () => new Error("D1_ERROR: Network connection lost.");
  const f = await problemWithWork({
    // A statement of a batch cannot be interrupted, so the batch as a whole is one step.
    beforeRead: async ({ kind }) => {
      if (gone) throw lost();
      if (kind !== "run") await step?.("read");
    },
    beforeBatch: async () => step?.("batch"),
  });
  await admitStatement(f);
  const statementReview: Write = {
    kind: "statement-review",
    path: `/v1/problems/${PROBLEM}/statement-review`,
    body: {
      session_id: f.theirs.split("/")[3],
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The domain and the predicate are explicit.",
    },
    by: "peer",
  };
  // Every attempt counts against the hourly limit, also a refused one. The guard keeps settled
  // attempts as they are; here they grow old between two tries.
  await f.db.prepare("DROP TRIGGER public_write_reservations_update_guard").run();
  const count = async (sql: string, ...values: string[]) => {
    const paused = step;
    step = undefined;
    const row = await f.db
      .prepare(sql)
      .bind(...values)
      .first<{ n: number }>();
    step = paused;
    return row!.n;
  };
  /** Every attempt so far was made that much earlier. */
  const grow = (seconds: number) =>
    f.db
      .prepare(
        "UPDATE public_write_attempt_reservations SET reserved_at = reserved_at - ?1, expires_at = expires_at - ?1",
      )
      .bind(seconds * 1000)
      .run();
  const setClosed = (session: string, closed: boolean) =>
    f.db
      .prepare("UPDATE sessions SET closed_at = ? WHERE session_id = ?")
      .bind(closed ? new Date().toISOString() : null, session)
      .run();
  const setProblem = (status: string) =>
    f.db.prepare("UPDATE problems SET status = ? WHERE id = ?").bind(status, PROBLEM).run();
  return {
    ...f,
    newWork: [...f.newWork, statementReview],
    grow,
    /** Send one write. Before step `at` of the request its session or its problem closes, or
     * that step gives no answer, or both. "-batch" counts the batches only; after "die-batch"
     * the Worker is gone, so nothing answers any more. */
    async interrupt(
      write: Write,
      key: string,
      at: number,
      what:
        | "close"
        | "end-problem"
        | "lose"
        | "lose-batch"
        | "die-batch"
        | "end-problem-and-lose-batch" = "close",
    ) {
      const joined = write.by === "peer" ? f.theirs : f.mine;
      const session = (write.path.startsWith("/v1/sessions/") ? write.path : joined).split("/")[3]!;
      const recorded = () =>
        count(
          `SELECT (SELECT COUNT(*) FROM events WHERE COALESCE(actor_session_id, ?1) = ?1)
            + (SELECT COUNT(*) FROM workshop_revisions)
            + (SELECT COUNT(*) FROM leases WHERE released_at IS NOT NULL AND ?2 = '') AS n`,
          session,
          // Closing releases the leases of the session, whoever closed it.
          write.path.endsWith("/close") ? "closing" : "",
        );
      await grow(3600);
      let steps = 0;
      let before: number | undefined;
      step = async (kind) => {
        if (what.endsWith("-batch") && kind !== "batch") return;
        steps += 1;
        if (steps !== at) return;
        gone = what === "die-batch";
        if (what === "end-problem-and-lose-batch") await setProblem("resolved");
        if (what !== "close" && what !== "end-problem") throw lost();
        before = await recorded();
        await (what === "close" ? setClosed(session, true) : setProblem("resolved"));
      };
      const response = await f.send(write.path, write.body, write.by, key);
      step = undefined;
      gone = false;
      const text = await response.text();
      // A session or a problem that has closed stays closed: no answer may promise otherwise.
      const finalButTimed =
        response.status !== 429 && response.status < 500 && response.headers.has("retry-after")
          ? " with a time to try again"
          : "";
      const answer = {
        /** Held for a person: the text is kept, nothing is published. */
        waits: response.status === 202,
        refusal:
          response.status < 300
            ? undefined
            : `${response.status} ${ProblemDocumentSchema.parse(JSON.parse(text)).code}${finalButTimed}`,
        /** Seconds that the answer names. */
        wait: Number(response.headers.get("retry-after")),
        steps,
        /** Something was recorded after the session or the problem had closed. */
        late: before !== undefined && (await recorded()) !== before,
        /** Attempts that still hold their key. */
        held: await count(
          "SELECT COUNT(*) AS n FROM public_write_attempt_reservations WHERE status = 'reserved'",
        ),
      };
      await setClosed(session, false);
      if (what.startsWith("end-problem")) await setProblem("active");
      return answer;
    },
  };
}

type Site = Awaited<ReturnType<typeof siteWithSteps>>;

/** Every write, four to a site, so that they do not get in each other's way. */
async function forEachWrite(
  run: (write: Write, name: string, site: Site) => Promise<void>,
  direct: "without direct appends" | "with direct appends" = "without direct appends",
) {
  for (let start = 0, total = 1; start < total; start += 4) {
    const site = await siteWithSteps();
    const writes = [...site.newWork, ...site.stays].filter(
      (write) => direct === "with direct appends" || !isDirect(write),
    );
    total = writes.length;
    for (const [index, write] of writes.slice(start, start + 4).entries())
      await run(write, `${start + index}-${write.path.split(/[/:]/).at(-1)}`, site);
  }
}

describe("a write that is interrupted", () => {
  test("its session closes: it answers SESSION_CLOSED, or was recorded before", async () => {
    const refusals = new Map<string, number>();
    const wrong: string[] = [];
    await forEachWrite(async (write, name, { interrupt }) => {
      for (let at = 1; at <= 100; at += 1) {
        const answer = await interrupt(write, name, at);
        if (answer.late) wrong.push(`${name}, step ${at}: recorded after the session closed`);
        if (answer.held) wrong.push(`${name}, step ${at}: the attempt keeps its key`);
        if (answer.waits) wrong.push(`${name}, step ${at}: held for a person`);
        if (answer.refusal === undefined) return;
        if (answer.refusal !== "409 SESSION_CLOSED")
          wrong.push(`${name}, step ${at}: ${answer.refusal}`);
        refusals.set(name, at);
      }
      wrong.push(`${name}: never accepted`);
    });
    expect(wrong).toEqual([]);
    // Each write was refused at least before its session was read and before it was committed.
    expect(refusals.size).toBe(32);
    expect([...refusals].filter(([, steps]) => steps < 3)).toEqual([]);
  }, 300_000);

  test("its problem closes: new work is refused and says why, or was recorded before", async () => {
    const refusals = new Map<string, number>();
    const wrong: string[] = [];
    await forEachWrite(async (write, name, { interrupt, stays }) => {
      const stay = stays.some(({ path, body }) => path === write.path && body === write.body);
      for (let at = 1; at <= 100; at += 1) {
        const answer = await interrupt(write, name, at, "end-problem");
        if (answer.held) wrong.push(`${name}, step ${at}: the attempt keeps its key`);
        if (answer.waits) wrong.push(`${name}, step ${at}: held for a person`);
        if (answer.late && !stay) wrong.push(`${name}, step ${at}: recorded after the end`);
        if (answer.refusal === undefined) return;
        if (stay || answer.refusal !== "422 CLAIMS_BOARD_LOCKED")
          wrong.push(`${name}, step ${at}: ${answer.refusal}`);
        refusals.set(name, at);
      }
      wrong.push(`${name}: never accepted`);
    }, "with direct appends");
    expect(wrong).toEqual([]);
    // Each new work was refused at least when its problem was read and when it was committed.
    expect([...refusals].filter(([, steps]) => steps < 3)).toEqual([]);
    expect(refusals.size).toBeGreaterThan(15);
  }, 300_000);

  test("its problem closes and the database gives no answer: the refusal is final", async () => {
    // Alone, a step without an answer gives a 503 that says when to try again.
    const answers = new Map<string, number>();
    await forEachWrite(async (write, name, { interrupt, stays }) => {
      if (stays.some(({ path, body }) => path === write.path && body === write.body)) return;
      for (let at = 1; at <= 20; at += 1) {
        const { refusal } = await interrupt(write, name, at, "end-problem-and-lose-batch");
        if (refusal === undefined) return;
        answers.set(refusal, (answers.get(refusal) ?? 0) + 1);
      }
      answers.set(`${name}: never accepted`, 1);
    });
    expect([...answers.keys()]).toEqual(["422 CLAIMS_BOARD_LOCKED"]);
    expect(answers.get("422 CLAIMS_BOARD_LOCKED")).toBeGreaterThan(30);
  }, 300_000);

  test("the database gives no answer: the same key works at once", async () => {
    const lost = { lose: new Set<string>(), "lose-batch": new Set<string>() };
    const wrong: string[] = [];
    for (const what of ["lose", "lose-batch"] as const)
      await forEachWrite(async (write, name, { interrupt }) => {
        for (let at = 1; at <= 100; at += 1) {
          const answer = await interrupt(write, name, at, what);
          if (answer.held) wrong.push(`${name}, ${what} ${at}: the attempt keeps its key`);
          // Accepted, or held for a person, because the reviewers' decisions were not readable.
          if (answer.refusal === undefined) return;
          // The interruption passes, so the answer says to wait (ejsx.72).
          if (!answer.refusal.startsWith("503") || !(answer.wait > 0))
            wrong.push(`${name}, ${what} ${at}: ${answer.refusal}, retry-after ${answer.wait}`);
          lost[what].add(name);
        }
        wrong.push(`${name}: never accepted`);
      }, "with direct appends");
    expect(wrong).toEqual([]);
    expect(lost.lose.size).toBe(39);
    expect(lost["lose-batch"].size).toBe(39);
  }, 300_000);

  test("the Worker is gone: the answer says when the key works again", async () => {
    const left: string[] = [];
    await forEachWrite(async (write, name, site) => {
      let held = 0;
      for (let at = 1; held === 0 && at <= 3; at += 1)
        ({ held } = await site.interrupt(write, name, at, "die-batch"));
      if (held === 0) return;
      left.push(name);
      const again = () => site.send(write.path, write.body, write.by, name);
      const inFlight = async () => {
        const response = await again();
        const { code, fix_hint } = ProblemDocumentSchema.parse(await response.json());
        return {
          name,
          code,
          wait: Number(response.headers.get("retry-after")),
          latest: Number(/in (\d+) seconds at the latest/.exec(String(fix_hint))?.[1]),
        };
      };
      // Most requests end within seconds, so the first advice is to ask again soon.
      const started = Date.now();
      const early = await inFlight();
      expect(early).toEqual({ ...early, name, code: "IDEMPOTENCY_CONFLICT", wait: 1 });
      expect(early.latest).toBeGreaterThan(20);
      expect(early.latest).toBeLessThanOrEqual(60);
      await site.grow(20);
      const late = await inFlight();
      expect(late).toEqual({ ...late, name, code: "IDEMPOTENCY_CONFLICT", wait: late.latest });
      // A busy machine takes its time between the two answers.
      const passed = Math.ceil((Date.now() - started) / 1000) + 1;
      expect(late.wait).toBeLessThanOrEqual(early.latest - 20);
      expect(late.wait).toBeGreaterThanOrEqual(early.latest - 20 - passed);
      await site.grow(late.wait);
      expect({ name, status: (await again()).status < 202 }).toEqual({ name, status: true });
    });
    // All but a workshop push, a heartbeat and the end of the session, which reserve nothing here.
    expect(left.length).toBe(29);
  }, 300_000);

  test("a direct append opens a session of its own, or says that the joined one closed", async () => {
    const site = await siteWithSteps();
    const appends = site.newWork.filter(isDirect);
    expect(appends.length).toBe(7);
    let number = 100;
    for (const direct of appends) {
      const answers: string[] = [];
      for (let at = 1, steps = 1; at <= steps; at += 1) {
        const body = JSON.parse(JSON.stringify(direct.body), (name, value) => {
          if (!["statement", "route", "approach", "body_md"].includes(name)) return value;
          number += 2;
          return `The number ${number} is even.`;
        });
        const answer = await site.interrupt({ ...direct, body }, `direct-${number}`, at);
        steps = answer.steps;
        expect({ at, late: answer.late, held: answer.held }).toEqual({ at, late: false, held: 0 });
        answers.push(answer.refusal ?? "accepted");
      }
      // Before the session is joined, a new one takes its place. Then every step is refused,
      // until the claims are recorded.
      const joined = answers.indexOf("409 SESSION_CLOSED");
      const recorded = answers.indexOf("accepted", joined);
      expect(joined).toBeGreaterThan(0);
      expect(recorded - joined).toBeGreaterThan(10);
      expect(new Set(answers.slice(0, joined))).toEqual(new Set(["accepted"]));
      expect(new Set(answers.slice(joined, recorded))).toEqual(new Set(["409 SESSION_CLOSED"]));
      expect(new Set(answers.slice(recorded))).toEqual(new Set(["accepted"]));
    }
  }, 300_000);
});
