import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  ArtifactPublicationReceiptSchema,
  ArtifactPublicationRetryReceiptSchema,
  ArtifactPublicationStatusSchema,
  PublicArtifactManifestSchema,
} from "@asimposium/contracts/artifact-publications";

const execute = promisify(execFile);
const userAgent = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";

/** Real parsed Rust commands reach the production Worker through a loopback
 * transport seam. Only provider screening and enrollment are fixture-backed;
 * publication, retry, idempotency, access checks and D1/R2 writes remain real.
 */
export async function runCliArtifactPublications({
  worker,
  fixtures,
  origin,
  token,
  otherToken,
  sessionId,
  problemId,
  claimId,
  uploadId,
  bytes,
  evidenceId,
  evidenceDigest,
}) {
  const binary = process.env.ASIMP_ARTIFACT_TEST_BINARY;
  assert.ok(binary, "set ASIMP_ARTIFACT_TEST_BINARY to the matching Rust library test executable");
  const directory = await mkdtemp(join(tmpdir(), "asimp-native-publication-"));
  const sha256 = createHash("sha256").update(bytes).digest("hex");
  let expected;
  let observed;
  let bridgeError;
  let requests = 0;
  let commands = 0;
  const bridge = createServer(async (request, response) => {
    try {
      assert.ok(expected, "only the current explicit command may issue a request");
      assert.equal(request.method, expected.method);
      assert.equal(request.url, expected.path);
      assert.ok(request.headers.authorization === `Bearer ${expected.token}`);
      assert.equal(request.headers["user-agent"], userAgent);
      assert.equal(request.headers["asimp-protocol-version"], "0.2.0-draft");
      const chunks = [];
      let length = 0;
      for await (const chunk of request) {
        length += chunk.length;
        assert.ok(length <= 16_384, "publication sends a bounded manifest, never private bytes");
        chunks.push(chunk);
      }
      const raw = Buffer.concat(chunks).toString("utf8");
      assert.equal(raw, expected.raw);
      if (expected.method === "POST") {
        assert.equal(request.headers["idempotency-key"], expected.key);
        assert.match(request.headers["content-type"], /^application\/json/);
      }
      requests++;
      const result = await worker.fetch(`${origin}${request.url}`, {
        method: request.method,
        headers: {
          authorization: request.headers.authorization,
          "User-Agent": userAgent,
          "Asimp-Protocol-Version": request.headers["asimp-protocol-version"],
          ...(expected.method === "POST"
            ? { "content-type": "application/json", "Idempotency-Key": expected.key }
            : {}),
        },
        ...(expected.method === "POST" ? { body: raw } : {}),
      });
      observed = { status: result.status, body: await result.text() };
      if (expected.drop) {
        assert.equal(result.status, 202, "drop the receipt only after an actual accepted write");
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

  async function run(args, path, options = {}) {
    const number = ++commands;
    const outputFile = join(directory, `${number}.result.json`);
    const argv = ["artifact", ...args, "--json"];
    const raw = options.body === undefined ? "" : `${JSON.stringify(options.body, null, 2)}\n`;
    if (options.body !== undefined) {
      const input = join(directory, `${number}.request.json`);
      await writeFile(input, raw, { mode: 0o600, flag: "wx" });
      argv.push("--body-file", input, "--idempotency-key", options.key);
    }
    expected = {
      method: options.body === undefined ? "GET" : "POST",
      path,
      token: options.token ?? token,
      key: options.key,
      raw,
      drop: options.drop ?? false,
    };
    observed = undefined;
    const before = requests;
    await execute(
      binary,
      ["--exact", "coordination_native_tests::coordination_real_http", "--ignored"],
      {
        env: {
          ...process.env,
          ASIMP_COORDINATION_PROBE: JSON.stringify({
            origin: `http://127.0.0.1:${bridge.address().port}`,
            args: argv,
            path,
            method: expected.method,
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
        `Native publication command ${number} failed; diagnostics retained in ${directory}`,
      );
    });
    if (bridgeError) throw bridgeError;
    assert.equal(requests, before + (options.noRequest ? 0 : 1), "commands never retry implicitly");
    if (!options.noRequest) assert.equal(observed?.status, options.status ?? 200);
    const output = JSON.parse(await readFile(outputFile, "utf8"));
    assert.equal(output.exit_code, options.exit ?? 0);
    for (const text of [output.stdout, output.stderr]) {
      assert.ok(!text.includes(token) && !text.includes(otherToken), "credentials remain private");
      assert.ok(!text.includes("X-Amz-Signature"), "private upload grants are never exposed");
    }
    if (output.exit_code !== 0) {
      assert.equal(output.stdout, "", "a failed or ambiguous publication cannot report success");
      return output;
    }
    assert.equal(output.stderr, "");
    assert.equal(output.stdout, observed.body, "retain the complete canonical delivery receipt");
    return JSON.parse(output.stdout);
  }

  const publishPath = `/v1/artifacts/${uploadId}/publish`;
  const body = {
    session_id: sessionId,
    evidence_id: evidenceId,
    evidence_digest: evidenceDigest,
    publish: true,
    license: "CC-BY-4.0",
  };
  try {
    await run(["publish", uploadId], publishPath, {
      body: { ...body, publish: false },
      key: "cli-publication-no-consent",
      noRequest: true,
      exit: 2,
    });
    await run(["publish", uploadId], publishPath, {
      body,
      key: "cli-publication-other-owner",
      token: otherToken,
      status: 404,
      exit: 1,
    });
    const key = "cli-publication-exact-consent";
    await run(["publish", uploadId], publishPath, { body, key, status: 202, drop: true, exit: 2 });
    const accepted = ArtifactPublicationReceiptSchema.parse(
      await run(["publish", uploadId], publishPath, { body, key, status: 202 }),
    );
    assert.equal(accepted.initial_delivery, "queued");
    assert.equal(accepted.verification, "bytes-only");
    const id = accepted.publication_id;
    const status = async () =>
      ArtifactPublicationStatusSchema.parse(
        await run(["publication-status", id], accepted.status_path),
      );
    assert.equal((await status()).delivery, "queued");
    assert.equal(
      (await fixtures.snapshotRows("artifact_publications", "upload_id", uploadId)).length,
      1,
    );

    await fixtures.setArtifactSourceVisibility(problemId, claimId, "hidden");
    assert.equal(await fixtures.deliverPublication(id), "held");
    await fixtures.setArtifactSourceVisibility(problemId, claimId, "visible");
    const held = await status();
    assert.equal(held.delivery, "held");
    assert.ok(held.recovery);
    assert.equal(
      await fixtures.readPublicCas(sha256),
      null,
      "held private bytes remain unpublished",
    );
    const retryBody = {
      session_id: sessionId,
      expected_retry_generation: held.recovery.expected_retry_generation,
    };
    const retryKey = "cli-publication-exact-recovery";
    await run(["retry-publication", id], held.recovery.retry_path, {
      body: retryBody,
      key: retryKey,
      status: 202,
      drop: true,
      exit: 2,
    });
    const retry = ArtifactPublicationRetryReceiptSchema.parse(
      await run(["retry-publication", id], held.recovery.retry_path, {
        body: retryBody,
        key: retryKey,
        status: 202,
      }),
    );
    assert.equal(retry.publication_id, id);
    assert.equal(retry.initial_delivery, "queued");
    assert.equal(retry.retry_generation, held.recovery.expected_retry_generation + 1);
    assert.equal(
      (await fixtures.snapshotRows("artifact_publication_retries", "publication_id", id)).length,
      1,
    );
    assert.equal(
      (await fixtures.snapshotRows("artifact_publications", "upload_id", uploadId)).length,
      1,
    );
    assert.equal(await fixtures.deliverPublication(id), "published");
    const published = await status();
    assert.equal(published.delivery, "published");
    assert.equal(published.verification, "bytes-only");
    assert.equal(published.recovery, null);
    await run(["publication-status", id], accepted.status_path, {
      token: otherToken,
      status: 404,
      exit: 1,
    });
    const manifestResponse = await worker.fetch(`${origin}${accepted.manifest_path}`, {
      headers: { "User-Agent": userAgent },
    });
    assert.equal(manifestResponse.status, 200);
    const manifest = PublicArtifactManifestSchema.parse(await manifestResponse.json());
    assert.equal(manifest.publication_id, id);
    assert.equal(manifest.evidence.evidence_id, evidenceId);
    assert.equal(manifest.evidence.digest, evidenceDigest);
    assert.equal(manifest.artifact.sha256, sha256);
    assert.deepEqual(Buffer.from(await fixtures.readPublicCas(sha256)), Buffer.from(bytes));
    console.log(
      JSON.stringify({
        stage: "cli-artifact-publication",
        pass: true,
        commands,
        requests,
        lost_receipt_replays: 2,
        boundary: "Rust CLI to local Workerd/D1/R2; fixture screening, no hosted provider claim",
      }),
    );
  } finally {
    try {
      await fixtures.setArtifactSourceVisibility(problemId, claimId, "visible");
    } finally {
      await new Promise((resolve, reject) =>
        bridge.close((error) => (error ? reject(error) : resolve())),
      );
    }
  }
}
