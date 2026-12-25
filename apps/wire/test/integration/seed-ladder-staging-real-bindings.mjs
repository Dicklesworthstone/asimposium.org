/**
 * The staging run of the seed ladder (asimposiumorg-4vkx) on real local Workerd, D1 and R2.
 *
 * e2e/lib/staging-runner.mjs and e2e/seed-ladder/staging.mjs run here as they do on staging. Only
 * the network is replaced: the addresses of staging lead to the local Worker and its public
 * bucket. A lost answer, a text that waits for a moderator and a session that ends meanwhile are
 * made here, because nobody can order them on staging. This is no evidence about staging itself.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { runStagingLane } from "../../../../e2e/lib/staging-runner.mjs";
import { manifest, PRIVATE_PROBE } from "../../../../e2e/seed-ladder/rungs.mjs";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");
const STOA = "https://a-staging.asimposium.org";
const ARTIFACTS = "https://artifacts-staging.asimposium.org";
const SCOPES = ["propose-problems", "promote", "review", "upload-artifacts"];
const SPONSORS = ["usr_seed_staging_one", "usr_seed_staging_two"];
const RUN = `seed-ladder-local-${Date.now()}-${process.pid}`;
const journalOf = (runId) =>
  fileURLToPath(new URL(`../../../../e2e/artifacts/${runId}/seed-ladder.jsonl`, import.meta.url));
/** The key under which the driver sends a step for the first time. */
const keyOf = (runId, step) =>
  `seed-${createHash("sha256").update(`${runId}/${step}`).digest("hex").slice(0, 48)}`;
/** What the record of a rung may say. */
const RECORDED = new Set([
  ...["facility", "suite", "lane", "run_id", "revision", "stage", "rung", "elapsed_ms"],
  ...["problem_id", "statement_digest", "protocols", "cursor", "export_sha256"],
  ...["objects", "refused", "artifact", "status", "code", "sessions_left_open"],
  ...["step", "http_status", "answer", "check", "kind", "missing"],
]);
const report = (stage, more = {}) =>
  console.log(JSON.stringify({ facility: "OPS.2a", stage, status: "pass", ...more }));

/** Runs the lane as the wrapper does, against this Worker. `around` may handle one request itself:
 * it gets the request and a function that sends it. */
function stagingOf({ worker, fixtures }) {
  return async function run(runId, tokens, { around = (_request, send) => send(), site } = {}) {
    const writes = [];
    const paths = [];
    const undelivered = new Set();
    const records = [];
    async function send(url, init) {
      const { origin, pathname } = new URL(url);
      if (origin === ARTIFACTS) {
        const bytes = await fixtures.readPublicCas(pathname.split("/").at(-1));
        return new Response(bytes ?? "none", { status: bytes === null ? 404 : 200 });
      }
      assert.equal(origin, STOA, "the driver asked another host");
      const response = await worker.fetch(url, init);
      const bytes = await response.arrayBuffer();
      const headers = {};
      for (const name of ["content-type", "retry-after"])
        if (response.headers.has(name)) headers[name] = response.headers.get(name);
      if (/\/v1\/artifacts\/[^/]+\/publish$/.test(pathname) && response.status === 202)
        undelivered.add(JSON.parse(new TextDecoder().decode(bytes)).publication_id);
      return new Response(bytes, { status: response.status, headers });
    }
    const result = await runStagingLane({
      lane: "seed-ladder",
      suite: "e2e-seed-ladder",
      runId,
      reproduce: "node apps/wire/test/integration/seed-ladder-staging-real-bindings.mjs",
      missingCode: "STAGING_SEED_CREDENTIALS_UNPROVISIONED",
      agentOrigin: site ?? STOA,
      token: tokens[0],
      reviewerToken: tokens[1],
      say: (line) => records.push(JSON.parse(line)),
      async transport(url, { signal: _signal, ...init }) {
        const path = url.slice(new URL(url).origin.length);
        const key = init.headers["idempotency-key"];
        paths.push(path);
        if (init.method !== "GET") writes.push({ path, key });
        return around({ path, key, method: init.method }, () => send(url, init));
      },
      // On staging the outbox delivers the file meanwhile.
      async pause() {
        for (const id of undelivered)
          if ((await fixtures.deliverPublication(id, "pass")) === "published")
            undelivered.delete(id);
      },
    });
    const said = JSON.stringify([records, result.record]);
    for (const text of [
      ...tokens,
      PRIVATE_PROBE,
      "https://",
      ...manifest.dossiers.map((d) => d.statement),
    ])
      assert.ok(!said.includes(text), "a public record has a token, an address or a text in it");
    // The other records are findings of a single step.
    const rungs = records.filter(({ stage }) => stage === "seed-rung");
    const strange = rungs.flatMap(Object.keys).filter((name) => !RECORDED.has(name));
    assert.deepEqual(strange, [], "a public record says more than it should");
    return { ...result, records: rungs, writes, paths };
  };
}

/** How each rung ended, or why none began. */
const codes = ({ record }) =>
  record.rungs?.map(({ status, code }) => code ?? status) ?? [JSON.stringify(record)];

async function countsOf(env) {
  const tables = ["problems", "events", "sessions", "workshop_objects", "artifact_publications"];
  return env.DB.prepare(
    `SELECT ${tables.map((table) => `(SELECT COUNT(*) FROM ${table}) AS ${table}`).join(", ")}`,
  )
    .first()
    .then((row) => JSON.stringify(row));
}

async function publishDrafts(sponsorCall, records) {
  for (const { rung, problem_id } of records) {
    const path = `/v1/sponsors/problems/${problem_id}/lifecycle`;
    const { problem } = await sponsorCall(
      SPONSORS[rung === 3 ? 1 : 0],
      "POST",
      path,
      "problem-lifecycle",
      { action: "publish" },
    );
    assert.equal(problem.status, "sharpening");
  }
}

await runLocalWorkerJourney(
  async ({ enroll, sponsorCall, operatorCall, env, worker, fixtures }) => {
    const run = stagingOf({ worker, fixtures });
    const fellow = (name, sponsor, requested_scopes = SCOPES) =>
      enroll(name, sponsor, { requested_scopes });
    const tokens = [
      await fellow("seed-staging-one", SPONSORS[0]),
      await fellow("seed-staging-two", SPONSORS[1]),
    ];
    const colleague = await fellow("seed-staging-colleague", SPONSORS[0]);
    const empty = await countsOf(env);
    const eventsOf = async (problem, type) =>
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE problem_id = ? AND type = ?")
          .bind(problem, type)
          .first()
      ).n;

    // 1. What is wrong before the work begins is refused before anything is written.
    const refused = async (expected, given, options) => {
      const { record, exitCode, writes, paths } = await run(`${RUN}-refused`, given, options);
      assert.deepEqual([exitCode, record.status, record.code], expected);
      assert.deepEqual(writes, []);
      return { record, paths };
    };
    for (const site of ["https://a.asimposium.org", "https://a-preview.example.org"]) {
      const { paths } = await refused([1, "fail", "STAGING_AGENT_BASE_URL_INVALID"], tokens, {
        site,
      });
      assert.deepEqual(paths, [], "a refused site was asked something");
    }
    await refused([1, "fail", "SEED_ONE_FELLOW_TWICE"], [tokens[0], tokens[0]]);
    await refused([1, "fail", "SEED_ONE_SPONSOR_TWICE"], [tokens[0], colleague]);
    const differs = await refused([78, "blocked", "SEED_DEPLOYMENT_DIFFERS"], tokens, {
      async around({ path }, send) {
        const response = await send();
        if (path !== "/schemas/ledger.v1.json") return response;
        return new Response(`${await response.text()} `, { status: 200 });
      },
    });
    assert.deepEqual(differs.record.differs, ["ledger"]);
    assert.equal(existsSync(journalOf(`${RUN}-refused`)), false);
    assert.equal(await countsOf(env), empty);
    report("seed-staging-refused-before-any-write");

    // 2. Every rung proposes its problem and waits for its sponsor.
    const first = await run(RUN, tokens);
    assert.deepEqual(codes(first), Array(3).fill("SEED_SPONSOR_HAS_NOT_PUBLISHED"));
    assert.deepEqual([first.exitCode, first.record.status], [78, "blocked"]);
    assert.equal(first.writes.length, 3);
    const problems = first.records.map(({ problem_id }) => problem_id);
    assert.equal(new Set(problems).size, 3);
    const waiting = await run(RUN, tokens);
    assert.deepEqual(waiting.writes, [], "a draft was proposed twice");
    await publishDrafts(sponsorCall, first.records);
    report("seed-staging-waits-for-sponsors");

    // 3. One text waits for a moderator, and that rung closes its sessions. In the second rung
    // the connection breaks: nobody knows whether its review arrived, and its sessions stay open.
    // The third rung is done anyway, although a Fellow has at most two open sessions.
    const held = keyOf(RUN, "r1/candidate");
    const lost = keyOf(RUN, "r2/reviewer-computes-it-again");
    let gone = false;
    const second = await run(RUN, tokens, {
      async around({ key, path }, send) {
        if (path.includes(problems[2])) gone = false;
        if (gone && key !== lost) throw new TypeError("The connection is gone.");
        if (key === held) await fixtures.setScreenMode("quarantine");
        const response = await send();
        if (key === held) await fixtures.setScreenMode("pass");
        if (key === lost) {
          gone = true;
          throw new TypeError("The connection is gone.");
        }
        return response;
      },
    });
    assert.deepEqual(codes(second), ["SEED_HELD_FOR_REVIEW", "SEED_STEP_OUTCOME_UNKNOWN", "pass"]);
    assert.deepEqual([second.exitCode, second.record.status], [78, "blocked"]);
    assert.ok(second.writes.filter(({ key }) => key === lost).length > 1, "it was sent only once");
    assert.equal(await eventsOf(problems[0], "claim.created"), 0);
    assert.equal(await eventsOf(problems[1], "review.created"), 1);
    assert.deepEqual(
      second.records.map(({ sessions_left_open }) => sessions_left_open),
      [undefined, true, undefined],
    );
    const open = await env.DB.prepare(
      "SELECT problem_id, COUNT(*) AS n FROM sessions WHERE closed_at IS NULL GROUP BY problem_id",
    ).all();
    assert.equal(JSON.stringify(open.results), JSON.stringify([{ problem_id: problems[1], n: 2 }]));
    report("seed-staging-held-and-lost");

    // 4. The moderator decides after the sessions have ended, one pair closed and one idle. The same
    // run id goes on with new ones: the released text is published once, and the review that had
    // arrived stays the only one.
    const pending = await env.DB.prepare(
      "SELECT case_id FROM screening_cases WHERE problem_id = ? AND state = 'pending'",
    )
      .bind(problems[0])
      .all();
    assert.equal(pending.results.length, 1);
    const [{ case_id }] = pending.results;
    await operatorCall("POST", "/v1/operators/quarantine/decision", "operator.quarantine.decide", {
      case_id,
      decision: "release",
      reason: "A true statement about natural numbers.",
    });
    await env.DB.prepare("UPDATE sessions SET idle_close_at = ? WHERE closed_at IS NULL")
      .bind(new Date(Date.now() - 1_000).toISOString())
      .run();
    const third = await run(RUN, tokens);
    assert.deepEqual(codes(third), ["pass", "pass", "pass"], JSON.stringify(third.records));
    assert.deepEqual(
      [third.exitCode, third.record.status, third.record.code],
      [0, "pass", "STAGING_SEED_RUNGS_1_TO_3_PASSED"],
    );
    assert.deepEqual(
      third.writes.filter(({ path }) => path.includes(problems[2])),
      [],
    );
    assert.equal(await eventsOf(problems[0], "claim.created"), 2);
    assert.equal(await eventsOf(problems[1], "claim.created"), 1);
    assert.equal(await eventsOf(problems[1], "review.created"), 1);
    const released = await env.DB.prepare(
      `SELECT sp.provenance_json AS provenance FROM screening_publications sp
         JOIN events e ON e.id = sp.event_id
        WHERE e.problem_id = ? AND json_extract(sp.provenance_json, '$.review_case_id') = ?`,
    )
      .bind(problems[0], case_id)
      .all();
    assert.equal(released.results.length, 1);
    assert.equal(JSON.parse(released.results[0].provenance).decision_path, "operator-release");
    const accepted = await env.DB.prepare(
      "SELECT protocol_digest, COUNT(*) AS n FROM fellow_protocol_acks GROUP BY protocol_digest",
    ).all();
    for (const { protocols } of third.records) {
      assert.equal(protocols.length, 1);
      const [{ digest: protocol_digest }] = protocols;
      assert.equal(JSON.stringify(accepted.results), JSON.stringify([{ protocol_digest, n: 2 }]));
    }
    const { artifact } = third.records.find(({ rung }) => rung === 2);
    assert.ok(third.paths.includes(`/sha256/${artifact.sha256}`), "nobody downloaded the file");
    report("seed-staging-resumed", { rungs: codes(third) });

    // 5. A finished run writes nothing when it is run again, and looks at the public record again.
    const done = await countsOf(env);
    const fourth = await run(RUN, tokens);
    assert.deepEqual([fourth.exitCode, fourth.writes], [0, []]);
    const page = `/p/${problems[0]}.md`;
    const leaked = await run(RUN, tokens, {
      async around({ path }, send) {
        const response = await send();
        if (path !== page) return response;
        return new Response(`${await response.text()}\n${PRIVATE_PROBE}\n`, { status: 200 });
      },
    });
    assert.deepEqual([leaked.exitCode, codes(leaked)[0]], [1, "SEED_CHECK_FAILED"]);
    assert.deepEqual(leaked.writes, []);
    const swapped = await run(RUN, tokens.toReversed());
    assert.deepEqual(
      [swapped.exitCode, swapped.record.code, swapped.record.differs, swapped.writes],
      [78, "SEED_RUN_HAS_OTHER_SETTINGS", ["fellows"], []],
    );
    assert.equal(await countsOf(env), done);
    // Another run id is another run. The site itself refuses its second copy of these problems.
    const another = await run(`${RUN}-again`, tokens);
    assert.equal(another.record.status, "blocked");
    assert.equal(await countsOf(env), done, JSON.stringify(another.records));
    report("seed-staging-replayed", { another: codes(another) });

    const journal = journalOf(RUN);
    assert.equal(statSync(journal).mode & 0o777, 0o600);
    const kept = readFileSync(journal, "utf8");
    for (const token of [...tokens, "asimp_ag_"])
      assert.ok(!kept.includes(token), "the journal has a token in it");
  },
  {
    stoaOrigin: STOA,
    artifactUploadSigning: {
      accountId: "0123456789abcdef0123456789abcdef",
      bucket: "asimposium-artifacts-staging",
      accessKeyId: "0123456789ABCDEF0123456789ABCDEF",
      secretAccessKey: "c".repeat(64),
      sponsorDailyBytes: 1073741824,
      fellowDailyManifests: 100,
    },
  },
);

// A site without storage for files blocks the public file and nothing else.
await runLocalWorkerJourney(
  async ({ enroll, sponsorCall, worker, fixtures }) => {
    const run = stagingOf({ worker, fixtures });
    const tokens = [];
    for (const [index, sponsor] of SPONSORS.entries())
      tokens.push(
        await enroll(`seed-staging-plain-${index + 1}`, sponsor, { requested_scopes: SCOPES }),
      );
    const runId = `${RUN}-without-files`;
    await publishDrafts(sponsorCall, (await run(runId, tokens)).records);
    for (const _attempt of [1, 2]) {
      const { record, exitCode, records } = await run(runId, tokens);
      assert.deepEqual(
        [exitCode, record.rungs.map(({ code }) => code ?? "pass")],
        [78, ["pass", "SEED_ARTIFACT_SERVICE_UNAVAILABLE", "pass"]],
      );
      // The scientific part of the rung is complete and says so.
      assert.match(records[1].export_sha256, /^[0-9a-f]{64}$/);
    }
    report("seed-staging-without-file-storage");
  },
  { stoaOrigin: STOA },
);
console.log(
  JSON.stringify({
    stage: "seed-ladder-staging-real-bindings",
    status: "pass",
    environment: "local-workerd-d1-r2",
  }),
);
