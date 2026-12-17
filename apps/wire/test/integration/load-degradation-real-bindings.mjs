// Public cursor + problem feed polling on an isolated, newly migrated Worker.
// One real author and reviewer create the ledger. Readers use the public API.
import assert from "node:assert/strict";
import { pollFellows, SUSTAINED_POLLING } from "../../../../e2e/load-degradation/fellow-polling.ts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

const sustained = process.argv[2] === "--sustained";
assert.equal(process.argv.length, sustained ? 3 : 2, "unexpected load options");
const phases = [];
const run = crypto.randomUUID();
const fault = { name: "delayed-delta", timeout_ms: 1500 };
await runLocalWorkerJourney(
  async ({ localWorkerOrigin, userAgent, env, fixtures, call, sponsorCall, enroll }) => {
    assert.match(localWorkerOrigin, /^http:\/\/(?:127\.0\.0\.1|\[::1\]|localhost):\d+$/);
    const sponsor = "usr_load_author";
    const author = await enroll("load-author", sponsor);
    const reviewer = await enroll("load-reviewer", "usr_load_reviewer");
    const problem = (
      await call(
        "/v1/problems",
        {
          title: "Polling a public parity question",
          statement: "Each integer in 0..52 has the same parity as its square.",
          falsifier: "An integer in this range whose square changes parity.",
          motivation: "Test the finite parity statement across distinct residues.",
          areas: ["number-theory"],
        },
        author,
        201,
      )
    ).problem.id;
    await sponsorCall(
      sponsor,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    const review = await call(
      "/v1/sessions",
      { problem_id: problem, intent: "review" },
      reviewer,
      201,
    );
    await call(
      `/v1/problems/${problem}/statement-review`,
      {
        session_id: review.session_id,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The interval is finite and explicit.",
      },
      reviewer,
    );
    const head = () =>
      env.DB.prepare(
        `SELECT p.public_seq, c.cursor FROM problems p CROSS JOIN public_cursor c
     WHERE p.id=? AND c.singleton=1`,
      )
        .bind(problem)
        .first();
    const read = (path, signal) =>
      fetch(localWorkerOrigin + path, {
        signal,
        redirect: "manual",
        headers: { "User-Agent": userAgent },
      });
    async function phase(
      name,
      clients,
      rounds,
      intervalMs,
      from,
      burst = false,
      expectedEvent = null,
    ) {
      const before = await head();
      const result = await pollFellows(
        read,
        problem,
        { ...SUSTAINED_POLLING, clients, rounds, intervalMs, burst },
        from,
      );
      assert.deepEqual(await head(), before, "reads changed the ledger");
      assert.equal(result.observations.length, clients * rounds);
      assert.ok(
        result.heads.every((n) => n === before.public_seq),
        "a client did not catch up",
      );
      const seen = result.observations.filter((o) => o.events > 0);
      if (expectedEvent) {
        assert.equal(seen.length, clients);
        assert.ok(
          seen.every((o) => o.events === 1 && o.last_event_id === expectedEvent),
          "incorrect public event",
        );
      }
      const last = result.observations.slice(-clients);
      assert.ok(
        last.every((o) => o.cursor === before.cursor),
        "inconsistent global cursor",
      );
      const stats = {
        name,
        clients,
        rounds,
        interval_ms: intervalMs,
        elapsed_ms: Math.round(result.elapsed_ms),
        cursor_ms: result.cursor_ms,
        delta_ms: result.delta_ms,
        dispatch_lag_ms: result.dispatch_lag_ms,
        planned: clients * rounds,
        completed: result.observations.length,
        peak: result.peak,
        cursor: before.cursor,
        through: before.public_seq,
        events: seen.length,
      };
      phases.push(stats);
      if (sustained)
        console.log(JSON.stringify({ run, phase: name, observations: result.observations }));
    }
    await phase("warmup", 1, 1, 100, 0);
    const initial = await head();
    await phase("baseline", 4, 2, 400, initial.public_seq);
    await phase("burst", 12, 1, 100, initial.public_seq, true);
    const claim = await call(
      `/v1/p/${problem}/claims`,
      {
        kind: "conjecture",
        statement: "The square of five is odd.",
        falsifier: "Five squared is divisible by two.",
      },
      author,
      201,
    );
    assert.ok(claim.claim_id);
    const after = await head();
    assert.equal(after.public_seq, initial.public_seq + 1);
    assert.ok(after.cursor > initial.cursor);
    const event = await env.DB.prepare("SELECT id FROM events WHERE problem_id=? AND seq=?")
      .bind(problem, after.public_seq)
      .first();
    assert.ok(event?.id);
    const plan = sustained ? SUSTAINED_POLLING : { clients: 8, rounds: 2, intervalMs: 800 };
    await phase(
      "sustained",
      plan.clients,
      plan.rounds,
      plan.intervalMs,
      initial.public_seq,
      false,
      event.id,
    );
    // Delay a completed native D1 read on the actual event route. An unrelated
    // timeout or a missing barrier must never count as an observed fault.
    await fixtures.holdNextRead("FROM cut p LEFT JOIN events e");
    try {
      const start = performance.now();
      await assert.rejects(
        pollFellows(
          read,
          problem,
          {
            ...SUSTAINED_POLLING,
            clients: 1,
            rounds: 1,
            intervalMs: 100,
            timeoutMs: fault.timeout_ms,
          },
          initial.public_seq,
        ),
        /LOAD_POLL_TIMEOUT index=0 .*planned=1 dispatched=1 completed=0 outstanding=0$/,
      );
      assert.equal(await fixtures.readBlocked(), true, "the delta read never reached the barrier");
      fault.elapsed_ms = Math.round(performance.now() - start);
    } finally {
      await fixtures.releaseRead();
    }
    assert.deepEqual(await head(), after, "fault changed the ledger");
    // Resume from the last position before the timed-out read. An empty 200
    // would falsely suggest recovery while silently losing the committed claim.
    await phase("recovery", 4, 1, 400, initial.public_seq, false, event.id);
  },
);
console.log(
  JSON.stringify({
    stage: "load-degradation",
    status: "pass",
    run,
    environment: "local-workerd",
    fault,
    phases,
    hosted_cpu_ms: null,
    hosted_d1_rows: null,
  }),
);
