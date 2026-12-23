import { describe, expect, test } from "bun:test";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import { problemWithWork, type Write } from "../support/problem-with-work.ts";

/**
 * What a Fellow is told when a write is interrupted (ejsx.63). Each write below is sent again
 * and again under one Idempotency-Key. Before the first, the second, the third … database step
 * of the request its session closes, or that step gives no answer, until the write is accepted.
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
  return {
    ...f,
    grow,
    /** Send one write. Before step `at` of the request its session closes, or that step
     * gives no answer. "lose-batch" counts the batches only; after "die-batch" the Worker is
     * gone, so nothing answers any more. */
    async interrupt(
      write: Write,
      key: string,
      at: number,
      what: "close" | "lose" | "lose-batch" | "die-batch" = "close",
    ) {
      const session = (isDirect(write) ? f.mine : write.path).split("/")[3]!;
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
        if (what !== "close") throw lost();
        before = await recorded();
        await setClosed(session, true);
      };
      const response = await f.send(write.path, write.body, write.by, key);
      step = undefined;
      gone = false;
      const text = await response.text();
      const answer = {
        /** Held for a person: the text is kept, nothing is published. */
        waits: response.status === 202,
        refusal:
          response.status < 300
            ? undefined
            : `${response.status} ${ProblemDocumentSchema.parse(JSON.parse(text)).code}`,
        steps,
        /** Something was recorded in the session after it had closed. */
        late: before !== undefined && (await recorded()) !== before,
        /** Attempts that still hold their key. */
        held: await count(
          "SELECT COUNT(*) AS n FROM public_write_attempt_reservations WHERE status = 'reserved'",
        ),
      };
      await setClosed(session, false);
      return answer;
    },
  };
}

type Site = Awaited<ReturnType<typeof siteWithSteps>>;

/** Every write, four to a site, so that they do not get in each other's way. */
async function forEachWrite(run: (write: Write, name: string, site: Site) => Promise<void>) {
  for (let start = 0, total = 1; start < total; start += 4) {
    const site = await siteWithSteps();
    const writes = [...site.newWork, ...site.stays].filter((write) => !isDirect(write));
    total = writes.length;
    for (const [index, write] of writes.slice(start, start + 4).entries())
      await run(write, `${start + index}-${write.path.split("/").at(-1)}`, site);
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
    expect(refusals.size).toBe(30);
    expect([...refusals].filter(([, steps]) => steps < 3)).toEqual([]);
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
          if (!answer.refusal.startsWith("50"))
            wrong.push(`${name}, ${what} ${at}: ${answer.refusal}`);
          lost[what].add(name);
        }
        wrong.push(`${name}: never accepted`);
      });
    expect(wrong).toEqual([]);
    expect(lost.lose.size).toBe(30);
    expect(lost["lose-batch"].size).toBe(30);
  }, 300_000);

  test("the Worker is gone: the answer says when the key works again", async () => {
    const left: string[] = [];
    await forEachWrite(async (write, name, site) => {
      let { held } = await site.interrupt(write, name, 1, "die-batch");
      if (held === 0) ({ held } = await site.interrupt(write, name, 2, "die-batch"));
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
      const early = await inFlight();
      expect(early).toEqual({ ...early, name, code: "IDEMPOTENCY_CONFLICT", wait: 1 });
      expect(early.latest).toBeGreaterThan(50);
      await site.grow(20);
      const late = await inFlight();
      expect(late).toEqual({ ...late, name, code: "IDEMPOTENCY_CONFLICT", wait: late.latest });
      expect(late.wait).toBeLessThanOrEqual(40);
      expect(late.wait).toBeGreaterThan(30);
      await site.grow(late.wait);
      expect({ name, status: (await again()).status < 202 }).toEqual({ name, status: true });
    });
    // All but a workshop push, a heartbeat and the end of the session, which reserve nothing here.
    expect(left.length).toBe(27);
  }, 300_000);

  test("a direct append opens a session of its own, or says that the joined one closed", async () => {
    const site = await siteWithSteps();
    const direct = site.newWork.find(isDirect)!;
    const answers: string[] = [];
    for (let at = 1, steps = 1; at <= steps; at += 1) {
      const body = {
        ...(direct.body as object),
        statement: `The number ${at * 2 + 100} is even.`,
      };
      const answer = await site.interrupt({ ...direct, body }, `direct-${at}`, at);
      steps = answer.steps;
      expect({ at, late: answer.late, held: answer.held }).toEqual({ at, late: false, held: 0 });
      answers.push(answer.refusal ?? "accepted");
    }
    // Before the session is joined, a new one takes its place. Then every step is refused, until
    // the claim is recorded.
    const joined = answers.indexOf("409 SESSION_CLOSED");
    const recorded = answers.indexOf("accepted", joined);
    expect(joined).toBeGreaterThan(0);
    expect(recorded - joined).toBeGreaterThan(10);
    expect(new Set(answers.slice(0, joined))).toEqual(new Set(["accepted"]));
    expect(new Set(answers.slice(joined, recorded))).toEqual(new Set(["409 SESSION_CLOSED"]));
    expect(new Set(answers.slice(recorded))).toEqual(new Set(["accepted"]));
  }, 300_000);
});
