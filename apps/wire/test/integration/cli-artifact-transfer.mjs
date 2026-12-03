import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdtemp, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  ArtifactPartsMissingProblemSchema,
  ArtifactStatusResponseSchema,
} from "@asimposium/contracts/artifact-uploads";

const execute = promisify(execFile);
const digest = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** Exercise the Rust command against the existing native artifact harness.
 * Only the test seam accepts loopback HTTP. Production origins remain HTTPS.
 * Dropped responses happen after real Workerd/D1/R2 mutations, not mock receipts.
 */
export async function runCliArtifactTransfers({
  worker,
  origin,
  token,
  sessionId,
  problemId,
  archiveBytes,
}) {
  const binary = process.env.ASIMP_ARTIFACT_TEST_BINARY;
  assert.ok(binary, "set ASIMP_ARTIFACT_TEST_BINARY to the matching Rust library test executable");
  const directory = await mkdtemp(join(tmpdir(), "asimp-native-artifact-"));
  const textBytes = Buffer.from("theorem cli_artifact_transfer : True := by trivial\n");
  const textPath = join(directory, "proof.lean");
  const archivePath = join(directory, "lake.tar.gz");
  const changedPath = join(directory, "changed.tar.gz");
  const changedBytes = Buffer.from(archiveBytes);
  changedBytes[changedBytes.length - 1] ^= 1;
  await Promise.all([
    writeFile(textPath, textBytes, { mode: 0o600 }),
    writeFile(archivePath, archiveBytes, { mode: 0o600 }),
    writeFile(changedPath, changedBytes, { mode: 0o600 }),
  ]);
  let mode = "lost-receipts";
  let lostPart = false;
  let lostCompletion = false;
  let lostRecovery = false;
  let interruptedUpload;
  let storageFaults = 0;
  let repairBefore;
  const repairProblems = [];
  let bridgeError;
  const requests = [];
  const bridge = createServer(async (request, response) => {
    try {
      assert.match(
        request.url,
        /^\/v1\/artifacts(?:\/AU-[a-f0-9]{32}(?:\/(?:resumable|complete|resume|parts\/[1-4]))?)?$/,
      );
      assert.ok(
        request.headers.authorization === `Bearer ${token}`,
        "the CLI must use the intended Fellow credential",
      );
      assert.equal(request.headers["asimp-protocol-version"], "0.2.0-draft");
      assert.equal(
        request.headers["user-agent"],
        "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
      );
      const chunks = [];
      let size = 0;
      for await (const chunk of request) {
        size += chunk.length;
        assert.ok(size <= 5 * 1024 * 1024, "the CLI never sends an oversized part");
        chunks.push(chunk);
      }
      const body = Buffer.concat(chunks);
      requests.push({ method: request.method, path: request.url, size, sha256: digest(body) });
      if (mode === "interrupt-part-two" && request.url.endsWith("/parts/2")) {
        response.destroy();
        return;
      }
      const headers = {};
      for (const name of [
        "authorization",
        "user-agent",
        "content-type",
        "content-length",
        "idempotency-key",
        "asimp-protocol-version",
        "signature-input",
        "signature",
        "content-digest",
      ]) {
        if (typeof request.headers[name] === "string") headers[name] = request.headers[name];
      }
      if (
        request.url.endsWith("/complete") &&
        ["missing-acknowledged", "missing-again", "corrupt-acknowledged"].includes(mode) &&
        (storageFaults === 0 || mode === "missing-again")
      ) {
        const uploadId = request.url.split("/")[3];
        const observed = await ownerStatus(uploadId);
        const part = observed.resumable.uploaded_parts.at(-1);
        assert.ok(part, "the fault follows a real immutable part acknowledgment");
        const key = `incoming/artifacts/${uploadId}/parts/${part.part_number}/${part.sha256}`;
        if (storageFaults === 0) {
          repairBefore = {
            uploadId,
            key,
            partNumber: part.part_number,
            status: observed,
            parts: await env.DB.prepare(
              "SELECT * FROM artifact_upload_parts WHERE upload_id=? ORDER BY part_number",
            )
              .bind(uploadId)
              .all(),
            accounting: await uploadAccounting(),
          };
        }
        if (mode === "corrupt-acknowledged") {
          const corrupt = Buffer.from(textBytes);
          corrupt[0] ^= 1;
          await env.ARTIFACTS.put(key, corrupt);
        } else {
          await env.ARTIFACTS.delete(key);
          assert.equal(await env.ARTIFACTS.head(key), null);
        }
        storageFaults += 1;
      }
      const result = await worker.fetch(`${origin}${request.url}`, {
        method: request.method,
        headers,
        ...(request.method === "GET" ? {} : { body: new Uint8Array(body) }),
      });
      const bytes = Buffer.from(await result.arrayBuffer());
      if (request.url.endsWith("/complete") && result.status === 503 && storageFaults > 0) {
        const problem = JSON.parse(bytes);
        if (mode === "corrupt-acknowledged") {
          assert.equal(problem.code, "INTERNAL_ERROR");
          assert.equal(problem.artifact_part_repair, undefined);
        } else {
          const repair = ArtifactPartsMissingProblemSchema.parse(problem).artifact_part_repair;
          assert.deepEqual(repair, {
            upload_id: repairBefore.uploadId,
            sha256: repairBefore.status.sha256,
            authorization_generation: repairBefore.status.authorization.generation,
            missing_parts: [repairBefore.partNumber],
          });
          repairProblems.push(repair);
        }
      }
      if (
        mode === "lost-resume-receipt" &&
        request.url.endsWith("/resume") &&
        result.ok &&
        !lostRecovery
      ) {
        lostRecovery = true;
        response.destroy();
        return;
      }
      if (
        mode === "interrupt-part-two" &&
        request.url === "/v1/artifacts" &&
        result.status === 201
      ) {
        interruptedUpload = JSON.parse(bytes).upload_id;
      }
      if (mode === "lost-receipts" && result.ok) {
        if (!lostPart && request.method === "PUT") {
          lostPart = true;
          response.destroy();
          return;
        }
        if (!lostCompletion && request.url.endsWith("/complete")) {
          lostCompletion = true;
          response.destroy();
          return;
        }
      }
      response.writeHead(result.status, Object.fromEntries(result.headers));
      response.end(bytes);
    } catch (error) {
      bridgeError = error;
      response.writeHead(500);
      response.end();
    }
  });
  await new Promise((resolve) => bridge.listen(0, "127.0.0.1", resolve));
  const local = `http://127.0.0.1:${bridge.address().port}`;
  const env = await worker.getEnv();
  const before = await env.DB.prepare(
    "SELECT COUNT(*) AS n FROM events WHERE object_kind IN ('claim', 'evidence', 'review', 'synthesis')",
  ).first();
  async function run(args, expected = 0) {
    const start = requests.length;
    const { stdout, stderr } = await execute(
      binary,
      [
        "--exact",
        "artifact_upload::tests::artifact_transfer_real_http",
        "--ignored",
        "--nocapture",
      ],
      {
        env: {
          ...process.env,
          ASIMP_ARTIFACT_TEST_ORIGIN: local,
          ASIMP_ARTIFACT_TEST_TOKEN: token,
          ASIMP_ARTIFACT_TEST_ARGS: JSON.stringify(["artifact", ...args]),
          ASIMP_ARTIFACT_TEST_EXPECTED_EXIT: String(expected),
        },
        timeout: 120000,
        maxBuffer: 1024 * 1024,
      },
    );
    if (bridgeError) throw bridgeError;
    for (const output of [stdout, stderr]) {
      assert.ok(!output.includes(token));
      assert.ok(!output.includes("X-Amz-Signature"));
      assert.ok(!output.includes(textPath));
      assert.ok(!output.includes(archivePath));
      assert.ok(!output.includes("cli_artifact_transfer"));
    }
    const match = stdout.match(/^ASIMP_ARTIFACT_RESULT=(.+)$/m);
    assert.ok(
      match,
      JSON.stringify({
        message: "the Rust test must report the actual transfer result",
        marker_present: stdout.includes("ASIMP_ARTIFACT_RESULT="),
        marker_after_serial_test_prefix: stdout.includes(
          "test artifact_upload::tests::artifact_transfer_real_http ... ASIMP_ARTIFACT_RESULT=",
        ),
        running_one_test: /^running 1 test$/m.test(stdout),
        one_test_passed: /^test result: ok\. 1 passed; 0 failed; 0 ignored;/m.test(stdout),
        stdout_sha256: digest(stdout),
      }),
    );
    const result = JSON.parse(match[1]);
    assert.equal(result.exit_code, expected);
    if (expected === 0) ArtifactStatusResponseSchema.parse(result.receipt);
    return { ...result, requests: requests.slice(start) };
  }
  async function assertBytes(receipt, bytes) {
    assert.equal(receipt.state, "verified");
    assert.equal(receipt.verification, "bytes-only");
    assert.equal(receipt.storage, "private");
    assert.equal(receipt.sha256, digest(bytes));
    const response = await worker.fetch(`${origin}${receipt.content_path}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(Buffer.from(await response.arrayBuffer()), Buffer.from(bytes));
  }
  async function ownerPost(path, body, idempotencyKey, expected = 201) {
    const response = await worker.fetch(`${origin}${path}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        "user-agent": "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        "idempotency-key": idempotencyKey,
      },
      body: JSON.stringify(body),
    });
    assert.equal(response.status, expected, "owned session setup must use the real Worker");
    return response.json();
  }
  async function ownerStatus(upload) {
    const response = await worker.fetch(`${origin}/v1/artifacts/${upload}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    assert.equal(response.status, 200);
    return ArtifactStatusResponseSchema.parse(await response.json());
  }
  async function uploadAccounting() {
    return env.DB.prepare(`SELECT COUNT(*) AS manifests, COALESCE(SUM(size_bytes),0) AS reserved_bytes,
      (SELECT COUNT(*) FROM artifact_put_renewals) AS renewals,
      (SELECT COUNT(*) FROM artifact_upload_authorizations) AS authorizations
      FROM artifact_uploads`).first();
  }
  async function assertRepairReceiptsUnchanged() {
    assert.deepEqual(await uploadAccounting(), repairBefore.accounting);
    assert.deepEqual(
      (
        await env.DB.prepare(
          "SELECT * FROM artifact_upload_parts WHERE upload_id=? ORDER BY part_number",
        )
          .bind(repairBefore.uploadId)
          .all()
      ).results,
      repairBefore.parts.results,
      "repair retains the original part receipts and never charges another reservation",
    );
  }
  try {
    const text = await run([
      "upload",
      sessionId,
      "--file",
      textPath,
      "--encoding",
      "text",
      "--idempotency-key",
      "cli-artifact-text",
      "--json",
    ]);
    assert.ok(lostPart && lostCompletion, "both ambiguous responses must follow real commits");
    assert.equal(text.requests.filter((request) => request.method === "PUT").length, 1);
    await assertBytes(text.receipt, textBytes);

    mode = "interrupt-part-two";
    await run(
      [
        "upload",
        sessionId,
        "--file",
        archivePath,
        "--encoding",
        "lake-archive",
        "--idempotency-key",
        "cli-artifact-archive",
      ],
      2,
    );
    assert.ok(interruptedUpload, "recover the exact interrupted manifest");
    const pending = await worker.fetch(`${origin}/v1/artifacts/${interruptedUpload}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    const progress = ArtifactStatusResponseSchema.parse(await pending.json());
    assert.deepEqual(
      progress.resumable.uploaded_parts.map((part) => part.part_number),
      [1],
    );

    mode = "normal";
    const changed = await run(
      [
        "resume",
        interruptedUpload,
        "--file",
        changedPath,
        "--idempotency-key",
        "cli-artifact-archive",
      ],
      2,
    );
    assert.deepEqual(
      changed.requests.map((request) => request.method),
      ["GET"],
    );
    await ownerPost(
      `/v1/sessions/${sessionId}/close`,
      {
        handback: "Native artifact recovery closes the original upload authorization.",
        promote: [],
        keep: [],
        discard: [],
      },
      "cli-artifact-original-close",
    );
    const replacement = await ownerPost(
      "/v1/sessions",
      {
        problem_id: problemId,
        intent: "explore",
      },
      "cli-artifact-replacement-session",
    );
    assert.notEqual(
      replacement.session_id,
      sessionId,
      "recovery uses a different owned live session",
    );
    const generation = progress.recovery.expected_generation;
    const stale = await run(
      [
        "resume",
        interruptedUpload,
        "--file",
        archivePath,
        "--session",
        replacement.session_id,
        "--expected-generation",
        String(generation + 1),
        "--idempotency-key",
        "cli-artifact-stale-generation",
      ],
      1,
    );
    assert.equal(stale.requests.filter((request) => request.method === "PUT").length, 0);
    assert.deepEqual(
      stale.requests.map((request) => request.method),
      ["GET", "POST"],
    );
    assert.ok(stale.requests[1].path.endsWith("/resume"));
    assert.deepEqual(
      await ownerStatus(interruptedUpload),
      progress,
      "stale authorization must preserve the complete status",
    );

    const recoveryArgs = [
      "resume",
      interruptedUpload,
      "--file",
      archivePath,
      "--session",
      replacement.session_id,
      "--expected-generation",
      String(generation),
      "--idempotency-key",
      "cli-artifact-recovery",
      "--json",
    ];
    mode = "lost-resume-receipt";
    const uncertain = await run(recoveryArgs, 2);
    assert.ok(lostRecovery, "the lost recovery receipt must follow an actual authorization commit");
    assert.deepEqual(
      uncertain.requests.map((request) => request.method),
      ["GET", "POST"],
    );
    const recovered = await ownerStatus(interruptedUpload);
    assert.equal(recovered.authorization.generation, generation + 1);
    assert.equal(recovered.authorization.session_id, replacement.session_id);
    assert.equal(recovered.authorization.original_session_id, sessionId);
    for (const field of ["sha256", "size_bytes", "encoding", "created_at", "expires_at"]) {
      assert.deepEqual(
        recovered[field],
        progress[field],
        "authorization recovery retains the immutable declaration",
      );
    }
    assert.deepEqual(recovered.resumable.uploaded_parts, progress.resumable.uploaded_parts);
    mode = "normal";
    const resumed = await run(recoveryArgs);
    assert.deepEqual(
      resumed.requests.filter((request) => request.method === "PUT").map((request) => request.path),
      [`/v1/artifacts/${interruptedUpload}/parts/2`],
    );
    await assertBytes(resumed.receipt, archiveBytes);
    assert.equal(
      resumed.receipt.authorization.generation,
      generation + 1,
      "unchanged recovery replay must not advance generation again",
    );
    assert.equal(resumed.receipt.authorization.session_id, replacement.session_id);
    assert.equal(resumed.receipt.authorization.original_session_id, sessionId);
    assert.equal(resumed.receipt.expires_at, progress.expires_at);
    assert.deepEqual(
      resumed.receipt.resumable.uploaded_parts[0],
      progress.resumable.uploaded_parts[0],
    );
    const verified = await run([
      "resume",
      interruptedUpload,
      "--file",
      archivePath,
      "--idempotency-key",
      "cli-artifact-archive",
    ]);
    assert.deepEqual(
      verified.requests.map((request) => request.method),
      ["GET"],
    );

    mode = "missing-acknowledged";
    storageFaults = 0;
    const repaired = await run([
      "upload",
      replacement.session_id,
      "--file",
      archivePath,
      "--encoding",
      "lake-archive",
      "--idempotency-key",
      "cli-artifact-missing-acknowledged",
    ]);
    assert.equal(storageFaults, 1);
    assert.equal(repairProblems.length, 1);
    assert.deepEqual(
      repaired.requests
        .filter((request) => request.method === "PUT")
        .map((request) => request.path),
      [1, 2, 2].map((number) => `/v1/artifacts/${repairBefore.uploadId}/parts/${number}`),
      "only the confirmed missing slice is resent after the original two parts",
    );
    assert.equal(
      repaired.requests.filter((request) => request.path.endsWith("/complete")).length,
      2,
    );
    await assertRepairReceiptsUnchanged();
    await assertBytes(repaired.receipt, archiveBytes);

    mode = "missing-again";
    storageFaults = 0;
    const repeated = await run(
      [
        "upload",
        replacement.session_id,
        "--file",
        textPath,
        "--encoding",
        "text",
        "--idempotency-key",
        "cli-artifact-missing-again",
      ],
      1,
    );
    assert.equal(storageFaults, 2);
    assert.equal(repeated.requests.filter((request) => request.method === "PUT").length, 2);
    assert.equal(
      repeated.requests.filter((request) => request.path.endsWith("/complete")).length,
      2,
    );
    assert.equal((await ownerStatus(repairBefore.uploadId)).state, "presigned");
    await assertRepairReceiptsUnchanged();

    mode = "corrupt-acknowledged";
    storageFaults = 0;
    const corrupt = await run(
      [
        "upload",
        replacement.session_id,
        "--file",
        textPath,
        "--encoding",
        "text",
        "--idempotency-key",
        "cli-artifact-corrupt-acknowledged",
      ],
      1,
    );
    assert.equal(corrupt.requests.filter((request) => request.method === "PUT").length, 1);
    assert.equal(
      corrupt.requests.filter((request) => request.path.endsWith("/complete")).length,
      1,
    );
    assert.equal((await ownerStatus(repairBefore.uploadId)).state, "presigned");
    const preserved = await env.ARTIFACTS.get(repairBefore.key);
    assert.ok(preserved);
    assert.notEqual(digest(Buffer.from(await preserved.arrayBuffer())), digest(textBytes));
    await assertRepairReceiptsUnchanged();
    const after = await env.DB.prepare(
      "SELECT COUNT(*) AS n FROM events WHERE object_kind IN ('claim', 'evidence', 'review', 'synthesis')",
    ).first();
    assert.equal(
      after.n,
      before.n,
      "private uploads never publish claims, evidence, reviews or syntheses",
    );
    console.log(
      JSON.stringify({
        stage: "cli-artifact-transfer",
        pass: true,
        cases: 10,
        boundary:
          "Rust CLI transport to local Workerd/D1/R2; no deployed or provider-presigned-PUT claim",
      }),
    );
    return {
      sessionId: replacement.session_id,
      publicationUploadId: text.receipt.upload_id,
      publicationBytes: textBytes,
    };
  } finally {
    await new Promise((resolve, reject) =>
      bridge.close((error) => (error ? reject(error) : resolve())),
    );
  }
}
