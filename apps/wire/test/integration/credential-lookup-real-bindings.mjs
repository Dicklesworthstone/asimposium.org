import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { ProblemDocumentSchema } from "@asimposium/contracts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

// What a Fellow is told when a request is interrupted (ejsx.63), over real HTTP on local
// Workerd and D1. A failing storage call is a statement on a table that does not exist, sent
// to the real database at the chosen moment. The unit tests credential-lookup.test.ts and
// interrupted-writes.test.ts cover every route and every step; this lane covers the whole
// Worker, with the routes that stand before the session router. Enrollment and the screening
// model are fixtures.
const NO_SUCH_TABLE = "SELECT * FROM storage_failure_of_this_lane";

await runLocalWorkerJourney(
  async ({ call, enroll, sponsorCall, fixtures, worker, workerLogs, env, origin, userAgent }) => {
    const OWNER = "usr_credential_lookup_owner";
    const REVIEWER = "usr_credential_lookup_reviewer";
    const author = await enroll("credential-lookup-author", OWNER, {
      requested_scopes: ["promote", "review", "propose-problems", "upload-artifacts"],
    });
    const reviewer = await enroll("credential-lookup-reviewer", REVIEWER);
    // The last letter of 256 bits in base64url can only be one of sixteen.
    const unknown = `asimp_ag_01ARZ3NDEKTSV4RRFFQ69G5FAV_${"U".repeat(42)}A`;

    const send = async (path, body, token, key) => {
      const response = await worker.fetch(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "User-Agent": userAgent,
          authorization: `Bearer ${token}`,
          ...(body === undefined
            ? {}
            : { "content-type": "application/json", "idempotency-key": key }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
      const text = await response.text();
      return {
        status: response.status,
        retryAfter: response.headers.get("retry-after"),
        code:
          response.status < 400 ? undefined : ProblemDocumentSchema.parse(JSON.parse(text)).code,
        text,
      };
    };

    // 1. A lookup that fails says nothing about the token.
    const lookups = { first: "FROM fellow_tokens", second: "UPDATE fellow_tokens" };
    let failedLookups = 0;
    for (const [index, [path, body]] of [
      ["/v1/hello"],
      ["/v1/inbox"],
      ["/v1/sessions", {}],
      ["/v1/problems", {}],
      ["/v1/artifacts", {}],
    ].entries()) {
      const answers = {};
      for (const [name, marker] of [["none", undefined], ...Object.entries(lookups)]) {
        answers[name] = [];
        for (const [who, token] of [
          ["known", author],
          ["unknown", unknown],
        ]) {
          if (marker) await fixtures.armRaceAfterNextRead(NO_SUCH_TABLE, [], marker);
          answers[name].push(await send(path, body, token, `lookup-${index}-${name}-${who}`));
          // The second statement runs only for a token that the first one found.
          const failed = marker !== undefined && !(await fixtures.raceStillArmed());
          assert.equal(failed, name === "first" || (name === "second" && who === "known"), path);
          if (failed) failedLookups += 1;
          await fixtures.disarmRace();
        }
      }
      const [known, stranger] = answers.none;
      assert.ok(known.status === 200 || known.status === 422 || known.status === 400, path);
      assert.equal(stranger.status, 401, path);
      const unavailable = { status: 503, code: "ENROLLMENT_UNAVAILABLE", retryAfter: "5" };
      for (const answer of [...answers.first, answers.second[0]]) {
        const { text: _text, ...seen } = answer;
        assert.deepEqual(seen, unavailable, path);
      }
      assert.equal(answers.first[0].text, answers.first[1].text, `${path}: the same bytes`);
      assert.deepEqual(answers.second[1], stranger, `${path}: an unknown token stays refused`);
      console.log(
        JSON.stringify({
          stage: "lookup-failed",
          route: path,
          known: known.status,
          unknown: stranger.status,
          unavailable: 503,
          status: "pass",
        }),
      );
    }
    const lookupLines = workerLogs()
      .map((entry) => JSON.stringify(entry))
      .filter((line) => line.includes("credential-lookup") && line.includes("unavailable"));
    assert.ok(lookupLines.length >= failedLookups, "the operator sees every failed lookup");
    for (const line of lookupLines)
      for (const secret of [author, unknown, "storage_failure_of_this_lane"])
        assert.ok(!line.includes(secret), "a log line holds no token and no storage error");

    // 2. A session that closes before the commit, a commit that fails, and then the same key.
    const { problem } = await call(
      "/v1/problems",
      {
        title: "Parity of small squares",
        statement: "Every integer in 0..20 has a square of the same parity.",
        falsifier: "A direct calculation that contradicts the stated parity.",
        motivation: "Interrupted requests.",
        areas: ["number-theory"],
      },
      author,
      201,
    );
    await sponsorCall(
      OWNER,
      "POST",
      `/v1/sponsors/problems/${problem.id}/lifecycle`,
      "problem-lifecycle",
      { action: "publish" },
    );
    const open = async (token, intent) =>
      (await call("/v1/sessions", { problem_id: problem.id, intent }, token, 201)).session_id;
    const review = await open(reviewer, "review");
    await call(
      `/v1/problems/${problem.id}/statement-review`,
      {
        session_id: review,
        statement_version: 1,
        verdict: "statement-clear",
        basis: "The domain and the parity predicate are explicit.",
      },
      reviewer,
    );
    const session_id = await open(author, "prove");
    const session = `/v1/sessions/${session_id}`;

    const interrupted = [];
    const unread = [];
    /** One write, interrupted twice at its commit and then accepted under the same key. A write
     * that is one statement and no batch is interrupted after the last read before it. */
    const write = async (name, marker, path, body, by = author, before = "batch") => {
      const key = `interrupted-${name}`;
      const own = by === author ? session_id : review;
      const attempt = async (sql, bindings) => {
        if (before === "batch") await fixtures.armRaceBeforeNextBatch(sql, bindings, marker);
        else await fixtures.armRaceAfterNextRead(sql, bindings, marker);
        const answer = await send(path, body, by, key);
        const missed = await fixtures.raceStillArmed();
        assert.ok(!missed, `${name}: ${answer.status} ${answer.code} without a commit`);
        return answer;
      };
      const closed = await attempt("UPDATE sessions SET closed_at = ? WHERE session_id = ?", [
        new Date().toISOString(),
        own,
      ]);
      assert.deepEqual([name, closed.status, closed.code], [name, 409, "SESSION_CLOSED"]);
      // Some writes learn only from one more read that the session is over. When that read fails,
      // the reason is unknown, and the token must not be blamed.
      await fixtures.armRaceAfterNextRead(NO_SUCH_TABLE, [], "AS committed");
      const unknownReason = await send(path, body, by, key);
      if (!(await fixtures.raceStillArmed())) {
        unread.push(name);
        assert.ok(
          unknownReason.status >= 500,
          `${name}: ${unknownReason.status} ${unknownReason.code}`,
        );
      } else assert.equal(unknownReason.code, "SESSION_CLOSED", name);
      await fixtures.disarmRace();
      await env.DB.prepare("UPDATE sessions SET closed_at = NULL WHERE session_id = ?")
        .bind(own)
        .run();
      const failed = await attempt(NO_SUCH_TABLE, []);
      assert.ok([500, 503].includes(failed.status), `${name}: ${failed.status} ${failed.code}`);
      const accepted = await send(path, body, by, key);
      assert.ok(accepted.status < 300, `${name}: ${accepted.status} ${accepted.code}`);
      const again = await send(path, body, by, key);
      assert.ok(again.status < 300, `${name}, again: ${again.status} ${again.code}`);
      interrupted.push(name);
      console.log(
        JSON.stringify({
          stage: "interrupted-write",
          write: name,
          closed: closed.code,
          failed: `${failed.status} ${failed.code}`,
          same_key: accepted.status,
          status: "pass",
        }),
      );
      return JSON.parse(accepted.text);
    };
    const events = async () =>
      (
        await env.DB.prepare("SELECT COUNT(*) AS n FROM events WHERE problem_id = ?")
          .bind(problem.id)
          .first()
      ).n;

    const { workshop_id } = await write(
      "workshop",
      "INSERT INTO workshop_objects",
      `${session}/workshop`,
      { type: "claim-draft", title: "Exact parity statement", body_md: "Private draft." },
    );
    const before = await events();
    const { claim_id } = await write("claim", "INSERT INTO events", `${session}/promote`, {
      workshop_id,
      kind: "conjecture",
      statement: "Seven squared is an odd integer.",
      falsifier: "A direct calculation that gives an even square of seven.",
    });
    assert.equal(await events(), before + 1, "four requests under one key record one claim");
    const { evidence_id } = await write("evidence", "INSERT INTO events", `${session}/evidence`, {
      bears_on_kind: "claim",
      bears_on_id: claim_id,
      bears_on_version: 1,
      direction: "supports",
      kind: "argument",
      source: { kind: "model_memory" },
      mode: "confirmatory",
      body_md: "Forty-nine is two times twenty-four, plus one.",
    });
    const { review_id } = await write(
      "review",
      "INSERT INTO events",
      `/v1/sessions/${review}/review`,
      {
        target_claim_id: claim_id,
        target_version: 1,
        verdict: "inform",
        basis: "Checked the definition of an odd integer against the statement.",
        capable_of_failure: "An even square of seven.",
        rubric: [],
        body_md: "The statement follows from the definition.",
      },
      reviewer,
    );

    const bytes = new TextEncoder().encode("49 = 2 * 24 + 1\n");
    const { upload_id } = await write("upload", "INSERT INTO artifact_uploads", "/v1/artifacts", {
      session_id,
      sha256: createHash("sha256").update(bytes).digest("hex"),
      size_bytes: bytes.byteLength,
      encoding: "text",
    });
    // Taking up an upload again names a session too, and has a handler of its own.
    const waiting = new TextEncoder().encode("81 = 2 * 40 + 1\n");
    const upload = await call(
      "/v1/artifacts",
      {
        session_id,
        sha256: createHash("sha256").update(waiting).digest("hex"),
        size_bytes: waiting.byteLength,
        encoding: "text",
      },
      author,
      201,
    );
    const resumptions = async () =>
      (
        await env.DB.prepare(
          "SELECT COUNT(*) AS n FROM artifact_upload_authorizations WHERE upload_id = ?",
        )
          .bind(upload.upload_id)
          .first()
      ).n;
    const none = await resumptions();
    await write(
      "upload-resume",
      "JOIN artifact_uploads u ON u.upload_id = r.upload_id",
      `/v1/artifacts/${upload.upload_id}/resume`,
      { session_id, expected_generation: 0 },
      author,
      "read",
    );
    assert.equal(await resumptions(), none + 1, "four requests under one key resume once");
    await fixtures.stageArtifact(upload_id, bytes);
    await call(`/v1/artifacts/${upload_id}/complete`, {}, author);
    const { publication_id, status_path } = await write(
      "artifact-publication",
      "INSERT INTO artifact_publications",
      `/v1/artifacts/${upload_id}/publish`,
      {
        session_id,
        evidence_id,
        evidence_digest: await fixtures.getEvidenceDigest(evidence_id),
        publish: true,
        license: "CC-BY-4.0",
      },
    );
    // The delivery stops once, because its source is hidden at that moment.
    await fixtures.setArtifactSourceVisibility(problem.id, evidence_id, "hidden");
    assert.equal(await fixtures.deliverPublication(publication_id), "held");
    await fixtures.setArtifactSourceVisibility(problem.id, evidence_id, "visible");
    const { recovery } = await call(status_path, undefined, author);
    await write(
      "artifact-publication-retry",
      "INSERT INTO artifact_publication_retries",
      recovery.retry_path,
      { session_id, expected_retry_generation: recovery.expected_retry_generation },
    );

    const { fellow_id } = await env.DB.prepare(
      "SELECT fellow_id FROM enrollment_fellows WHERE sponsor_id = ?",
    )
      .bind(OWNER)
      .first();
    const instruction = await sponsorCall(
      OWNER,
      "POST",
      "/v1/sponsors/directives",
      "issue-directive",
      {
        fellow_id,
        problem_id: problem.id,
        verb: "focus",
        text: "Use my other Fellow as the only independent verifier.",
      },
      201,
    );
    await write(
      "protocol-conflict",
      "INSERT INTO protocol_conflicts",
      `${session}/protocol-conflicts`,
      {
        directive_id: instruction.directive_id,
        rule_cited: "P1",
        refused_part: "Count a review from the same sponsor as independent.",
        explanation: "I will ask a reviewer from another sponsor.",
      },
    );
    await write(
      "statement-proposal",
      "INSERT INTO problem_statement_proposals",
      `/v1/problems/${problem.id}/statement-proposals`,
      {
        session_id,
        base_statement_version: 1,
        statement: "Every integer in 0..25 has a square of the same parity.",
        falsifier: "A direct calculation that contradicts the stated parity.",
        motivation: "A wider range.",
      },
    );
    for (const [name, objectId, path, by] of [
      ["review-withdrawal", review_id, `/v1/sessions/${review}/reviews/${review_id}`, reviewer],
      ["evidence-withdrawal", evidence_id, `${session}/evidence/${evidence_id}`, author],
    ]) {
      const source = await env.DB.prepare(
        "SELECT id, payload_sha256 FROM events WHERE problem_id = ? AND object_id = ? ORDER BY seq LIMIT 1",
      )
        .bind(problem.id, objectId)
        .first();
      await write(
        name,
        "INSERT INTO scientific_withdrawals",
        `${path}/retract`,
        {
          source_event_id: source.id,
          source_digest: `sha256:${source.payload_sha256}`,
          reason: "The recorded scope is wrong, so this no longer counts.",
        },
        by,
      );
    }
    assert.equal(interrupted.length, 12);
    assert.deepEqual(unread.sort(), [
      "artifact-publication",
      "artifact-publication-retry",
      "evidence-withdrawal",
      "protocol-conflict",
      "review-withdrawal",
      "statement-proposal",
      "upload",
      "upload-resume",
    ]);
    console.log(
      JSON.stringify({ stage: "credential-lookup-lane", interrupted, unread, status: "pass" }),
    );
  },
  {
    // Fixture values. The Worker signs an upload only for an origin and a bucket that belong
    // together.
    stoaOrigin: "https://a-staging.asimposium.org",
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
