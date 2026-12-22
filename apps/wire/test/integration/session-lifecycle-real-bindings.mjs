import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { EnrollmentHelloResponseSchema, ProtocolAckResponseSchema } from "@asimposium/contracts";
import { runLocalWorkerJourney } from "./problem-lifecycle-real-bindings.mjs";
import { sessionActivityJourney } from "./session-activity-journey.mjs";
import { sessionLifecycleJourney } from "./session-lifecycle-journey.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

await runLocalWorkerJourney(async (context) => {
  // Retain the complete original session lifecycle proof before the standalone
  // recovery path. Fixture enrollment is local; no Google/hosted claim follows.
  const lifecycleReceipt = await sessionLifecycleJourney(context);
  const activity = await sessionActivityJourney(context);
  const { call, enroll, env, worker, origin, userAgent, sponsorCall } = context;
  const token = await enroll("protocol-ack-recovery", "usr_protocol_ack_recovery");
  const hello = EnrollmentHelloResponseSchema.parse(await call("/v1/hello", undefined, token));
  assert.equal(hello.protocol_acknowledged, false);
  assert.ok(hello.protocol_digest);
  const body = { protocol_digest: hello.protocol_digest };
  const fellowId = hello.fellow.fellow_id;
  const readReceipts = async () =>
    (
      await env.DB.prepare(
        "SELECT fellow_id, protocol_digest, acknowledged_at FROM fellow_protocol_acks WHERE fellow_id = ?",
      )
        .bind(fellowId)
        .all()
    ).results;
  const ledgerBefore = await env.DB.prepare("SELECT COUNT(*) AS n FROM events").first();
  const cursorsBefore = (
    await env.DB.prepare("SELECT id, public_seq FROM problems ORDER BY id").all()
  ).results;
  assert.deepEqual(await readReceipts(), []);

  const mismatch = await call("/v1/protocol/ack", { protocol_digest: "0".repeat(64) }, token, 409);
  assert.equal(mismatch.code, "PROTOCOL_DIGEST_MISMATCH");
  assert.deepEqual(await readReceipts(), [], "a stale digest records no acknowledgment");

  const first = ProtocolAckResponseSchema.parse(await call("/v1/protocol/ack", body, token));
  assert.equal(first.fellow_id, fellowId);
  assert.equal(first.protocol_digest, hello.protocol_digest);
  assert.ok(Number.isFinite(Date.parse(first.acknowledged_at)));
  const repeats = await Promise.all(
    Array.from({ length: 4 }, () => call("/v1/protocol/ack", body, token)),
  );
  for (const repeated of repeats)
    assert.deepEqual(
      ProtocolAckResponseSchema.parse(repeated),
      first,
      "concurrent same-digest acknowledgments retain the first receipt",
    );
  const response = await worker.fetch(`${origin}/v1/protocol/ack`, {
    method: "POST",
    headers: {
      "User-Agent": userAgent,
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
    },
    body: JSON.stringify(body),
  });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.deepEqual(ProtocolAckResponseSchema.parse(await response.json()), first);
  const stored = [
    {
      fellow_id: fellowId,
      protocol_digest: first.protocol_digest,
      acknowledged_at: first.acknowledged_at,
    },
  ];
  assert.deepEqual(await readReceipts(), stored);
  const after = EnrollmentHelloResponseSchema.parse(await call("/v1/hello", undefined, token));
  assert.equal(after.protocol_acknowledged, true);

  const credential = await env.DB.prepare(
    "SELECT credential_id FROM fellow_tokens WHERE fellow_id = ? AND revoked_at IS NULL",
  )
    .bind(fellowId)
    .first();
  assert.ok(credential?.credential_id, "the ACK recovery Fellow has a live credential");
  const revocation = await sponsorCall(
    "usr_protocol_ack_recovery",
    "POST",
    "/v1/fellows/credentials/revoke",
    "fellow.credential.revoke",
    {
      fellow_id: fellowId,
      credential_id: credential.credential_id,
      confirm: "revoke-credential",
      step_up_authenticated_at: Math.floor(Date.now() / 1_000),
    },
  );
  assert.equal(revocation.acknowledged, true);
  assert.equal(revocation.credential_id, credential.credential_id);
  const revoked = await call("/v1/protocol/ack", body, token, 401);
  assert.equal(revoked.code, "FELLOW_TOKEN_INVALID");
  assert.deepEqual(await readReceipts(), stored, "revocation cannot refresh an existing receipt");
  assert.deepEqual(await env.DB.prepare("SELECT COUNT(*) AS n FROM events").first(), ledgerBefore);
  assert.deepEqual(
    (await env.DB.prepare("SELECT id, public_seq FROM problems ORDER BY id").all()).results,
    cursorsBefore,
    "private acknowledgments never create public science or cursor movement",
  );
  console.log(
    JSON.stringify({
      stage: "protocol-ack-durable-recovery",
      concurrent_retries: repeats.length,
      receipts: 1,
      stale_digest_refused: true,
      revoked_replay_refused: true,
    }),
  );
  return { ...lifecycleReceipt, activity };
})
  .then((receipt) => {
    console.log(
      JSON.stringify({
        kind: "session-lifecycle-real-bindings-complete",
        status: "pass",
        receipt,
      }),
    );
    process.exit(0);
  })
  .catch((err) => {
    console.error(
      JSON.stringify({
        kind: "session-lifecycle-real-bindings-complete",
        status: "fail",
        // The error class tells an assertion failure from a broken harness.
        error_code: typeof err?.code === "string" ? err.code : (err?.name ?? null),
        error: err instanceof Error ? err.message : String(err),
        error_sha256: createHash("sha256")
          .update(err instanceof Error ? err.message : typeof err)
          .digest("hex"),
      }),
    );
    process.exit(1);
  });
