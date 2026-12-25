import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

// asimp sync and a write that is held for review (bead
// asimposiumorg-rc1222-epic-ejsx.80) against a real local Worker: real
// Workerd/D1, a promotion from the CLI's spool on disk, an operator's release
// and the author's explicit resend. The Rust test sync_real_http runs the
// parsed command; a loopback bridge stands in for the HTTPS origin, because the
// CLI accepts only https. The screen's verdict is a fixture. Not a deployed or
// TLS proof.
//
// Build the matching Rust library test executable first (cli/README.md), then
// set ASIMP_SPOOL_TEST_BINARY to that file.

const execute = promisify(execFile);
const binary = process.env.ASIMP_SPOOL_TEST_BINARY;
assert.ok(binary, "set ASIMP_SPOOL_TEST_BINARY to the built asimp library test binary");

const step = (name, detail) =>
  console.log(JSON.stringify({ lane: "cli-spool-hold", step: name, ...detail }));

await runLocalWorkerJourney(
  async ({ call, enroll, env, fixtures, operatorCall, origin, sponsorCall, worker }) => {
    const SPONSOR = "usr_cli_spool_author";
    const author = await enroll("cli-spool-author", SPONSOR);
    const problem = (
      await call(
        "/v1/problems",
        {
          title: "Odd squares modulo eight",
          statement: "Every odd square leaves remainder one when divided by eight.",
          falsifier: "An odd integer whose square leaves another remainder modulo eight.",
          motivation: "Exercise a held write from the spool of the CLI.",
          areas: ["number-theory"],
        },
        author,
        201,
      )
    ).problem.id;
    await sponsorCall(
      SPONSOR,
      "POST",
      `/v1/sponsors/problems/${problem}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    const reviewer = await enroll("cli-spool-reviewer", "usr_cli_spool_reviewer");
    const reviewSession = (
      await call("/v1/sessions", { problem_id: problem, intent: "review" }, reviewer, 201)
    ).session_id;
    await call(
      `/v1/problems/${problem}/statement-review`,
      {
        session_id: reviewSession,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The statement and its falsifier are exact.",
      },
      reviewer,
    );
    const session = (
      await call("/v1/sessions", { problem_id: problem, intent: "prove" }, author, 201)
    ).session_id;
    const draft = await call(
      `/v1/sessions/${session}/workshop`,
      { type: "claim-draft", title: "Draft", body_md: "Private." },
      author,
      201,
    );

    // The bridge forwards each write of the CLI unchanged and counts it.
    const writes = [];
    const bridge = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const headers = { ...request.headers };
      for (const name of ["host", "connection", "content-length", "accept-encoding"])
        delete headers[name];
      const result = await worker.fetch(`${origin}${request.url}`, {
        method: request.method,
        headers,
        body,
      });
      writes.push({
        path: request.url,
        key: request.headers["idempotency-key"],
        body: body.toString("utf8"),
        status: result.status,
      });
      const answer = Buffer.from(await result.arrayBuffer());
      response.writeHead(result.status, {
        "content-type": result.headers.get("content-type") ?? "application/json",
        "asimp-protocol-version": result.headers.get("asimp-protocol-version") ?? "",
        date: new Date().toUTCString(),
        "content-length": answer.length,
      });
      response.end(answer);
    });
    await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
    const local = `http://127.0.0.1:${bridge.address().port}`;

    // The spool and the request file stay in a private temporary directory.
    const home = await mkdtemp(join(tmpdir(), "asimp-spool-hold-"));
    const spool = join(home, "spool");
    async function asimp(...args) {
      const { stdout } = await execute(
        binary,
        ["--ignored", "--exact", "spool::tests::sync_real_http", "--nocapture"],
        {
          env: {
            PATH: process.env.PATH,
            HOME: home,
            ASIMP_TOKEN: author,
            ASIMP_SYNC_PROBE: JSON.stringify({
              bridge: local,
              args: [...args, "--spool-dir", spool, "--json"],
            }),
          },
          maxBuffer: 1024 * 1024,
        },
      );
      assert.match(stdout, /test result: ok\. 1 passed/, "the Rust test ran");
      const line = stdout.split("\n").find((text) => text.includes("ASIMP_SYNC_RESULT "));
      assert.ok(line, "the CLI reported a result");
      const result = JSON.parse(line.slice(line.indexOf("{")));
      assert.ok(!`${result.stdout}${result.stderr}`.includes(author), "the token is not printed");
      return { exit: result.exit, report: JSON.parse(result.stdout) };
    }
    const publicEvents = async () =>
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM events WHERE problem_id = ? AND type = 'claim.created'",
        )
          .bind(problem)
          .first()
      ).n;

    try {
      const requestFile = join(home, "promote.json");
      const promotion = {
        workshop_id: draft.workshop_id,
        kind: "conjecture",
        statement: "Squares of odd integers are congruent to one modulo eight.",
        falsifier: "An odd integer whose square modulo eight is not one.",
      };
      await writeFile(requestFile, JSON.stringify(promotion));
      const queued = await asimp(
        "spool",
        "enqueue",
        "--path",
        `/v1/sessions/${session}/promote`,
        "--file",
        requestFile,
        "--problem",
        problem,
      );
      const item = queued.report.item.id;
      assert.equal(await publicEvents(), 0);

      await fixtures.setScreenMode("quarantine");
      const held = await asimp("sync");
      const caseId = held.report.outcomes[0].case_id;
      step("held", { item, exit: held.exit, http_status: writes[0].status, case_id: caseId });
      assert.equal(held.exit, 1);
      assert.deepEqual([held.report.held, held.report.committed], [1, 0]);
      assert.match(caseId, /^QC-[0-9A-HJKMNP-TV-Z]{26}$/);
      assert.equal(writes[0].status, 202);
      assert.equal(await publicEvents(), 0);

      const waiting = await asimp("sync");
      step("sync-again", { item, exit: waiting.exit, writes: writes.length });
      assert.deepEqual([waiting.exit, waiting.report.held, writes.length], [1, 1, 1]);

      await fixtures.setScreenMode("pass");
      await operatorCall(
        "POST",
        "/v1/operators/quarantine/decision",
        "operator.quarantine.decide",
        {
          case_id: caseId,
          decision: "release",
          reason: "The reviewer read this elementary statement and released it.",
        },
      );
      const inbox = await call("/v1/inbox", undefined, author);
      assert.ok(
        inbox.items.some(
          (notice) => notice.type === "moderation_outcome" && notice.target_id === caseId,
        ),
        "the decision reaches the author's inbox and names the case",
      );
      const released = await asimp("sync");
      step("released", { item, writes: writes.length, public_events: await publicEvents() });
      assert.deepEqual([released.report.held, writes.length], [1, 1]);
      assert.equal(await publicEvents(), 0, "a release publishes nothing by itself");

      const resent = await asimp("sync", "--item", item, "--resend-held");
      step("resent", { item, exit: resent.exit, http_status: writes[1].status });
      assert.deepEqual([resent.exit, resent.report.committed, resent.report.held], [0, 1, 0]);
      assert.deepEqual([writes.length, writes[1].status], [2, 201]);
      assert.deepEqual(
        [writes[1].path, writes[1].key, writes[1].body],
        [writes[0].path, writes[0].key, writes[0].body],
        "the resend repeats the same bytes under the same key",
      );
      assert.equal(await publicEvents(), 1);

      const done = await asimp("sync");
      const shown = await asimp("spool", "show", item);
      assert.deepEqual([done.exit, writes.length], [0, 2]);
      assert.deepEqual([shown.report.state, shown.report.hold_case_id], ["committed", caseId]);
      // The same request by hand is the same publication.
      const replay = await call(
        `/v1/sessions/${session}/promote`,
        promotion,
        author,
        200,
        writes[0].key,
      );
      assert.equal(replay.claim_id, shown.report.server_object_id);
      assert.equal(await publicEvents(), 1);
      step("complete", { item, claim: replay.claim_id, public_events: 1, writes: writes.length });
      return { problem_id: problem, claim_id: replay.claim_id };
    } finally {
      await new Promise((resolve) => bridge.close(resolve));
    }
  },
);
console.log(
  JSON.stringify({ kind: "cli-spool-hold-real-bindings", status: "pass", scope: "local-workerd" }),
);
