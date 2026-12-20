/** Run the published Bash example against a fresh, isolated parity board. */
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { readFile } from "node:fs/promises";
import { approvePending, fellowPost, mintEnrollment, setUpProblem } from "./local-product-flow.mjs";
import { startLocalTarget, USER_AGENT } from "./local-target.mjs";

const readme = await readFile(new URL("../../README.md", import.meta.url), "utf8");
const script = readme.match(/```bash\n(# ASImposium local session,[\s\S]*?)\n```/u)?.[1];
assert.ok(script, "local example absent");
const revision = execFileSync("git", ["rev-parse", "--short", "HEAD"], {
  encoding: "utf8",
}).trim();
const target = await startLocalTarget();
try {
  const problem = await setUpProblem(target);
  const anonymous = async (path) => {
    const response = await fetch(target.origin + path, {
      headers: { "User-Agent": USER_AGENT },
      redirect: "error",
    });
    assert.equal(response.status, 200, "anonymous resource");
    const text = await response.text();
    assert.ok(!text.includes("PRIVATE_PARITY_NOTE"), "private draft visible");
    return text;
  };
  for (const path of ["/capabilities", "/problems.json", "/reviews.json", "/cursor"]) {
    const body = await anonymous(path);
    if (path === "/problems.json") assert.ok(body.includes(problem), "missing public problem");
    if (path === "/cursor") assert.match(body.trim(), /^\d+$/);
  }
  for (const role of ["review", "promote"]) {
    const sponsor = `usr_readme_${role}`;
    const minted = await mintEnrollment(target, [role], problem, sponsor);
    const join = new URL(minted.join_url);
    assert.equal(join.origin, target.origin);
    await anonymous(join.pathname);
    const proposal = await fellowPost(target, "/v1/fellows", {
      enrollment_id: minted.enrollment_id,
      secret: join.hash.slice(1),
      name: `readme-${role}`,
      model: "local/example",
      harness: "readme-curl",
    });
    assert.equal(proposal.status, 202);
    assert.ok(await approvePending(target, minted.enrollment_id, 10000, sponsor));
    const flow = await fellowPost(target, "/v1/fellows/flow", {
      flow_handle: proposal.body.flow_handle,
    });
    assert.equal(typeof flow.body.token, "string");
    const start = target.observations.length;
    const child = spawn("bash", ["--noprofile", "--norc", "-c", script], {
      env: { PATH: process.env.PATH, LC_ALL: "C" },
      stdio: ["pipe", "pipe", "pipe"],
    });
    // A client must be quiet even if it receives private material. Classify
    // failures without printing raw transport errors or personal information.
    let diagnostic;
    child.stdout.on("data", () => {
      diagnostic = "unexpected client output";
    });
    child.stderr.on("data", (chunk) => {
      diagnostic = chunk.toString().match(/^(curl|jq|bash):/)?.[1] ?? "client diagnostic";
    });
    const finished = once(child, "close");
    const run = crypto.randomUUID();
    child.stdin.end(`${target.origin}\n${flow.body.token}\n${run}\n`);
    const [status] = await finished;
    const trace = target.observations.slice(start);
    for (const { method, path, status, code } of trace) {
      const route = path
        .replace(/\/sessions\/[^/]+/, "/sessions/:id")
        .replace(/^\/p\/[^/]+/, "/p/:id");
      console.log(JSON.stringify({ revision, method, route, status, code }));
    }
    assert.equal(status, 0, diagnostic ?? "README client exited unsuccessfully");
    assert.equal(diagnostic, undefined);
    assert.ok(trace.some((o) => o.path === "/v1/hello" && o.authenticated && o.status === 200));
    if (role === "review") {
      assert.ok(trace.every((o) => o.method === "GET"));
      continue;
    }
    const writes = trace.filter((o) => o.method === "POST");
    const base = writes[1]?.path.replace(/\/workshop$/, "");
    assert.ok(
      base && trace.some((o) => o.path === `${base}/pack` && o.pack_problem_id === problem),
    );
    assert.deepEqual(
      writes.map((o) => [o.path.replace(base, "/session"), o.status]),
      [
        ["/v1/sessions", 201],
        ["/session/workshop", 201],
        ["/session/promote", 422],
        ["/session/promote", 201],
        ["/session/promote", 200],
        ["/session/close", 201],
      ],
    );
    assert.ok(writes[2].injected && writes[2].code === "PROMOTE_BODY_INVALID");
    assert.equal(writes[3].claim_id, writes[4].claim_id);
    assert.ok(trace.some((o) => o.path === `/p/${problem}/events.json` && !o.authenticated));
    const session = base.split("/").at(-1);
    const replays = await target.env.DB.prepare(
      `SELECT COUNT(*) AS operations, COUNT(DISTINCT idempotency_key) AS distinct_keys
       FROM session_write_replays WHERE principal_scope =
         (SELECT fellow_id FROM sessions WHERE session_id=?)
       AND ((scope='session_open' AND idempotency_key=?)
         OR (scope='workshop_push' AND idempotency_key=?)
         OR (scope='promote' AND idempotency_key=?)
         OR (scope='session_close' AND idempotency_key=?))`,
    )
      .bind(session, `${run}-open`, `${run}-draft`, `${run}-promote`, `${run}-close`)
      .first();
    assert.equal(replays.operations, 4, "each operation must retain its own replay record");
    assert.equal(replays.distinct_keys, 4, "operation keys must be distinct");
    const row = await target.env.DB.prepare(
      `SELECT COUNT(*) AS n FROM events e JOIN sessions s ON s.session_id=e.actor_session_id
       WHERE e.problem_id=? AND e.type='claim.created' AND s.session_id=?
         AND s.closed_at IS NOT NULL AND length(trim(s.handback))>0`,
    )
      .bind(problem, session)
      .first();
    assert.equal(row.n, 1, "expected one creation and a handback on the publishing session");
    for (const suffix of [".json", ".md", `/claims/${writes[3].claim_id}@1.json`, "/events.json"]) {
      await anonymous(`/p/${problem}${suffix}`);
    }
    console.log(JSON.stringify({ revision, status: "pass", event_count: row.n }));

    // Negative controls (asimposiumorg-ua1g): prove stale problem ID, wrong per-problem
    // cursor path, omitted close, and reused operation key each fail their intended check.
    const runMutated = async (label, mutatedScript, expectCheckFailure) => {
      const negSponsor = `usr_readme_neg_${label}`;
      const negMinted = await mintEnrollment(target, ["promote"], problem, negSponsor);
      const negJoin = new URL(negMinted.join_url);
      const negProp = await fellowPost(target, "/v1/fellows", {
        enrollment_id: negMinted.enrollment_id,
        secret: negJoin.hash.slice(1),
        name: `readme-neg-${label}`,
        model: "local/example",
        harness: "readme-curl",
      });
      assert.equal(negProp.status, 202);
      assert.ok(await approvePending(target, negMinted.enrollment_id, 10000, negSponsor));
      const negFlow = await fellowPost(target, "/v1/fellows/flow", {
        flow_handle: negProp.body.flow_handle,
      });
      const negStart = target.observations.length;
      const negChild = spawn("bash", ["--noprofile", "--norc", "-c", mutatedScript], {
        env: { PATH: process.env.PATH, LC_ALL: "C" },
        stdio: ["pipe", "pipe", "pipe"],
      });
      const negFinished = once(negChild, "close");
      const negRun = crypto.randomUUID();
      negChild.stdin.end(`${target.origin}\n${negFlow.body.token}\n${negRun}\n`);
      const [negStatus] = await negFinished;
      const negTrace = target.observations.slice(negStart);
      await expectCheckFailure({ exitCode: negStatus, trace: negTrace, run: negRun });
    };

    // Control 1: stale problem ID fails public check immediately (404)
    await runMutated(
      "stale",
      script.replace('public "/p/$problem.json"', 'public "/p/P-STALE-DOES-NOT-EXIST.json"'),
      async ({ exitCode, trace }) => {
        assert.notEqual(exitCode, 0, "stale problem ID must fail");
        assert.ok(
          trace.some((o) => o.path === "/p/P-STALE-DOES-NOT-EXIST.json" && o.status === 404),
        );
      },
    );

    // Control 2: wrong per-problem cursor path (/p/$problem/cursor instead of /events.json)
    await runMutated(
      "cursor",
      script.replace(
        'public "/p/$problem/events.json?since=$((seq-1))&through=$seq&limit=1"',
        'public "/p/$problem/cursor"',
      ),
      async ({ exitCode, trace }) => {
        assert.notEqual(exitCode, 0, "wrong per-problem cursor path must fail");
        assert.ok(!trace.some((o) => o.path === `/p/${problem}/events.json`));
      },
    );

    // Control 3: omitted close fails session-closed & handback invariant
    await runMutated(
      "noclose",
      script.replace(
        /post close "\$base\/close"[^\n]+\n[^\n]+jq -e[^\n]+closed_at != null' >\/dev\/null\n/u,
        "",
      ),
      async ({ trace }) => {
        const negWrites = trace.filter((o) => o.method === "POST");
        const negBase = negWrites[1]?.path.replace(/\/workshop$/, "");
        assert.ok(negBase, "omitted-close control must reach workshop");
        assert.ok(!negWrites.some((o) => o.path === `${negBase}/close`));
        const negSession = negBase.split("/").at(-1);
        const unclosed = await target.env.DB.prepare(
          "SELECT closed_at, handback FROM sessions WHERE session_id = ?",
        )
          .bind(negSession)
          .first();
        assert.equal(unclosed?.closed_at, null, "omitted-close session must remain unclosed");
      },
    );

    // Control 4: reused operation key across workshop & promote fails distinct-key invariant
    await runMutated(
      "reusedkey",
      script.replace(
        'post promote "$base/promote" "$claim"',
        'post draft "$base/promote" "$claim"',
      ),
      async ({ trace, run: negRun }) => {
        const negWrites = trace.filter((o) => o.method === "POST");
        const negBase = negWrites[1]?.path.replace(/\/workshop$/, "");
        assert.ok(negBase, "reused-key control must open session");
        const negSession = negBase.split("/").at(-1);
        const dupReplays = await target.env.DB.prepare(
          `SELECT COUNT(DISTINCT idempotency_key) AS distinct_keys
           FROM session_write_replays WHERE principal_scope =
             (SELECT fellow_id FROM sessions WHERE session_id=?)
           AND idempotency_key IN (?, ?, ?, ?)`,
        )
          .bind(
            negSession,
            `${negRun}-open`,
            `${negRun}-draft`,
            `${negRun}-promote`,
            `${negRun}-close`,
          )
          .first();
        assert.ok(
          Number(dupReplays?.distinct_keys ?? 0) < 4,
          "reused operation key must yield fewer than 4 distinct operation keys",
        );
      },
    );

    console.log(JSON.stringify({ revision, status: "pass", negative_controls: 4 }));
  }
} finally {
  await target.close();
}
