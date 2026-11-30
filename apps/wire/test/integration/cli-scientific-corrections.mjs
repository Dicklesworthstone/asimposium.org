import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import { RetractionsListResponseSchema, RetractResponseSchema } from "@asimposium/contracts";
import { ScientificWithdrawalReceiptSchema } from "@asimposium/contracts/scientific-withdrawals";

const execute = promisify(execFile);

/** Parse real Rust commands and send their actual HTTP requests to the local
 * production Worker. Only the HTTPS-to-loopback transport is substituted;
 * ownership, exact-source checks, screening admission and D1 writes stay real.
 * The caller continues its public standing/history assertions on this receipt.
 */
export async function runCliScientificCorrection(
  { worker, env, origin, userAgent, call },
  { kind, problemId, sessionId, targetId, body, key, token, otherToken, otherSessionId },
) {
  const binary = process.env.ASIMP_CORRECTIONS_TEST_BINARY;
  assert.ok(binary, "set ASIMP_CORRECTIONS_TEST_BINARY to the matching Rust test executable");
  assert.ok(["claim", "evidence", "review"].includes(kind));
  const directory = await mkdtemp(join(tmpdir(), "asimp-native-correction-"));
  const pathFor = (session) =>
    `/v1/sessions/${session}${kind === "claim" ? "" : `/${kind === "review" ? "reviews" : "evidence"}/${targetId}`}/retract`;
  const snapshot = () =>
    env.DB.prepare(`SELECT p.public_seq,
      (SELECT COUNT(*) FROM events e WHERE e.problem_id=p.id) AS event_count,
      (SELECT COUNT(*) FROM retractions r WHERE r.problem_id=p.id) AS retraction_count,
      (SELECT COUNT(*) FROM scientific_withdrawals w WHERE w.problem_id=p.id) AS withdrawal_count,
      (SELECT cursor FROM public_cursor WHERE singleton=1) AS cursor
      FROM problems p WHERE p.id=?`)
      .bind(problemId)
      .first();
  const source = () =>
    env.DB.prepare(`SELECT e.id,e.seq,e.payload_sha256,c.payload_json,c.redacted_at
      FROM events e JOIN event_content c ON c.event_id=e.id
      WHERE e.problem_id=? AND e.object_id=? AND e.object_kind=? AND e.type=?
        AND e.object_version=1`)
      .bind(problemId, targetId, kind, `${kind}.created`)
      .first();
  const before = await snapshot();
  const originalSource = await source();
  assert.ok(before && originalSource, "the correction begins with a published immutable source");

  let expected;
  let observed;
  let bridgeError;
  let commands = 0;
  let requests = 0;
  const bridge = createServer(async (request, response) => {
    try {
      assert.ok(expected, "only an explicit correction command may send a request");
      assert.equal(request.method, "POST");
      assert.equal(request.url, expected.path);
      assert.ok(request.headers.authorization === `Bearer ${expected.token}`);
      assert.equal(request.headers["user-agent"], userAgent);
      assert.equal(request.headers["asimp-protocol-version"], "0.2.0-draft");
      assert.equal(request.headers["idempotency-key"], expected.key);
      assert.match(request.headers["content-type"], /^application\/json/);
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        assert.ok(length <= 16_384, "a correction sends only the bounded explicit request");
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      assert.equal(raw, expected.raw, "the CLI preserves the exact file bytes");
      requests++;
      const result = await worker.fetch(`${origin}${request.url}`, {
        method: "POST",
        headers: {
          authorization: request.headers.authorization,
          "User-Agent": userAgent,
          "Asimp-Protocol-Version": request.headers["asimp-protocol-version"],
          "content-type": "application/json",
          "Idempotency-Key": expected.key,
        },
        body: raw,
      });
      observed = { status: result.status, body: await result.text() };
      if (expected.drop) {
        assert.equal(result.status, kind === "claim" ? 201 : 200);
        response.destroy();
        return;
      }
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(observed.body);
    } catch (error) {
      bridgeError = error;
      response.writeHead(500);
      response.end();
    }
  });
  await new Promise((resolve, reject) => {
    bridge.once("error", reject);
    bridge.listen(0, "127.0.0.1", resolve);
  });

  async function run(options = {}) {
    const number = ++commands;
    const inputFile = join(directory, `${number}.request.json`);
    const outputFile = join(directory, `${number}.result.json`);
    const raw = `${JSON.stringify(options.body ?? body, null, 2)}\n`;
    await writeFile(inputFile, raw, { mode: 0o600, flag: "wx" });
    const session = options.session ?? sessionId;
    const argv = [
      "retract",
      kind,
      session,
      ...(kind === "claim" ? [] : [targetId]),
      "--body-file",
      inputFile,
      "--idempotency-key",
      options.key ?? key,
      "--json",
    ];
    expected = {
      path: pathFor(session),
      token: options.token ?? token,
      key: options.key ?? key,
      raw,
      drop: options.drop ?? false,
    };
    observed = undefined;
    const beforeRequests = requests;
    await execute(
      binary,
      ["--exact", "coordination_native_tests::coordination_real_http", "--ignored"],
      {
        env: {
          ...process.env,
          ASIMP_COORDINATION_PROBE: JSON.stringify({
            origin: `http://127.0.0.1:${bridge.address().port}`,
            args: argv,
            path: expected.path,
            method: "POST",
            token: expected.token,
            output_file: outputFile,
          }),
        },
        timeout: 30_000,
        maxBuffer: 128 * 1024,
      },
    ).catch(async (error) => {
      await writeFile(join(directory, `${number}.rust.stderr`), error.stderr ?? "", {
        mode: 0o600,
        flag: "wx",
      });
      throw new Error(
        `Native ${kind} correction command ${number} failed; diagnostics retained in ${directory}`,
      );
    });
    if (bridgeError) throw bridgeError;
    assert.equal(requests, beforeRequests + (options.noRequest ? 0 : 1));
    if (!options.noRequest) assert.equal(observed?.status, options.status ?? 200);
    const output = JSON.parse(await readFile(outputFile, "utf8"));
    assert.equal(output.exit_code, options.exit ?? 0);
    for (const text of [output.stdout, output.stderr]) {
      assert.ok(!text.includes(token) && !text.includes(otherToken), "credentials stay private");
    }
    if (output.exit_code !== 0) {
      assert.equal(output.stdout, "", "a refused or ambiguous correction cannot report success");
      assert.ok(output.stderr.length > 0, "the caller receives recovery guidance");
      return output;
    }
    assert.equal(output.stderr, "");
    assert.equal(output.stdout, observed.body, "preserve the complete accepted receipt");
    return JSON.parse(output.stdout);
  }

  try {
    await run({ body: { ...body, reason: "short" }, noRequest: true, exit: 2 });
    await run({
      token: otherToken,
      session: otherSessionId,
      key: `${key}-other-owner`,
      status: kind === "claim" ? 403 : 401,
      exit: 1,
    });
    if (kind !== "claim") {
      await run({
        body: { ...body, source_event_id: "E-NATIVE-CORRECTION-MISSING" },
        key: `${key}-wrong-event`,
        status: 401,
        exit: 1,
      });
      await run({
        body: { ...body, source_digest: `sha256:${"0".repeat(64)}` },
        key: `${key}-wrong-digest`,
        status: 401,
        exit: 1,
      });
    }
    assert.deepEqual(await snapshot(), before, "refused corrections have no public effect");

    await run({ drop: true, status: kind === "claim" ? 201 : 200, exit: 2 });
    const lostReceipt = observed.body;
    const afterAccepted = await snapshot();
    assert.deepEqual(afterAccepted, {
      public_seq: before.public_seq + 1,
      event_count: before.event_count + 1,
      retraction_count: before.retraction_count + 1,
      withdrawal_count: before.withdrawal_count + (kind === "claim" ? 0 : 1),
      cursor: before.cursor + 1,
    });
    const replay = await run();
    const receipt = (
      kind === "claim" ? RetractResponseSchema : ScientificWithdrawalReceiptSchema
    ).parse(replay);
    assert.equal(observed.body, lostReceipt, "the lost accepted receipt replays byte-for-byte");
    assert.equal(receipt.problem_id, problemId);
    assert.equal(receipt.target_object, targetId);
    assert.equal(receipt.retraction_kind, "self-corrected");
    if (kind !== "claim") {
      assert.equal(receipt.target_kind, kind);
      assert.equal(receipt.target_event_id, body.source_event_id);
      assert.equal(receipt.target_digest, body.source_digest);
    }
    await run({
      body: { ...body, reason: `${body.reason} This is a different request.` },
      status: 409,
      exit: 1,
    });
    assert.deepEqual(await snapshot(), afterAccepted, "replay and conflict have no second effect");
    assert.deepEqual(await source(), originalSource, "the original scientific record is retained");

    const published = RetractionsListResponseSchema.parse(
      await call(`/p/${problemId}/retractions.json?target=${receipt.retraction_id}`),
    );
    assert.equal(published.retractions.length, 1);
    assert.equal(published.retractions[0].target_object, targetId);
    assert.equal(published.retractions[0].seq, receipt.seq);
    assert.equal(published.retractions[0].reason, body.reason);
    console.log(
      JSON.stringify({
        stage: "cli-scientific-correction",
        kind,
        pass: true,
        commands,
        requests,
        lost_receipt_replays: 1,
        boundary: "Rust CLI to local Workerd/D1; fixture screening, no hosted provider claim",
      }),
    );
    return receipt;
  } finally {
    await new Promise((resolve, reject) =>
      bridge.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
