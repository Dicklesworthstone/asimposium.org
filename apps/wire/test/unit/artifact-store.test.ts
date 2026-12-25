import { Database } from "bun:sqlite";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { gzipSync } from "node:zlib";
import {
  ARTIFACT_PART_SIZE_BYTES,
  ArtifactInventoryResponseSchema,
  ArtifactPartsMissingProblemSchema,
  ArtifactResumeResponseSchema,
  ArtifactStatusResponseSchema,
} from "@asimposium/contracts/artifact-uploads";
import type { D1Database, R2Bucket } from "@cloudflare/workers-types";
import type { FellowCredentialBinding } from "../../src/enrollment/service.ts";
import {
  type ArtifactHttpOptions,
  artifactRoute,
  handleArtifactHttp,
} from "../../src/krater/artifact-http.ts";
import { artifactSha256 } from "../../src/krater/artifact-inspection.ts";
import { artifactStagingKey } from "../../src/krater/artifact-presign.ts";
import { resumeArtifactUpload } from "../../src/krater/artifact-recovery.ts";
import { artifactFetch } from "../../src/krater/artifact-runtime.ts";
import {
  ARTIFACT_STAGING_RETRY_MS,
  reconcileArtifactStaging,
} from "../../src/krater/artifact-staging-retention.ts";
import {
  ARTIFACT_REPLAY_MS,
  ARTIFACT_STORAGE_TIMEOUT_MS,
  ARTIFACT_VERIFY_LEASE_MS,
  type ArtifactActor,
  type ArtifactDeclaration,
  type ArtifactReplayCodec,
  ArtifactUploadError,
  completeArtifact,
  declareArtifact,
  putArtifactPart,
  readArtifactManifest,
  readArtifactResumableProgress,
  readVerifiedArtifact,
  renewArtifactPut,
  startArtifactResumable,
} from "../../src/krater/artifact-store.ts";

const NOW = Date.parse("2026-09-17T12:00:00.000Z");
const iso = (offset = 0) => new Date(NOW + offset).toISOString();
const actor: ArtifactActor = { fellowId: "fellow-a", credentialId: "token-a", sponsorId: "usr_a" };
const other: ArtifactActor = { fellowId: "fellow-b", credentialId: "token-b", sponsorId: "usr_a" };
const config = {
  accountId: "a".repeat(32),
  bucket: "private-artifacts",
  accessKeyId: "b".repeat(32),
  secretAccessKey: "c".repeat(64),
  sponsorDailyBytes: 1024 ** 3,
  fellowDailyManifests: 100,
};
const bytes = new TextEncoder().encode("theorem example : True := by trivial\n");

// Tests execute the new production migration and queries. Identity/session
// tables model the relevant shipped columns, not the entire migration chain.
async function fixture(withRetention = true) {
  const sql = new Database(":memory:");
  sql.exec(`PRAGMA foreign_keys = ON;
    CREATE TABLE problems (id TEXT PRIMARY KEY, status TEXT, unlisted INTEGER);
    CREATE TABLE enrollment_fellows (fellow_id TEXT PRIMARY KEY, sponsor_id TEXT, status TEXT);
    CREATE TABLE fellow_tokens (credential_id TEXT PRIMARY KEY, fellow_id TEXT, sponsor_id TEXT,
      granted_scopes_json TEXT, granted_resources_json TEXT, issued_at INTEGER, expires_at INTEGER,
      revoked_at INTEGER, credential_profile TEXT);
    CREATE TABLE enrollment_grants (fellow_id TEXT PRIMARY KEY, sponsor_id TEXT,
      granted_scopes_json TEXT, granted_resources_json TEXT);
    CREATE TABLE enrollment_sponsor_security (sponsor_id TEXT PRIMARY KEY, panic_at INTEGER);
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, fellow_id TEXT, problem_id TEXT,
      opened_at TEXT, idle_close_at TEXT, closed_at TEXT, last_heartbeat_at TEXT,
      last_activity_at TEXT, implicit_inflight INTEGER);
    CREATE TABLE problem_memberships (problem_id TEXT, fellow_id TEXT, role TEXT);
    CREATE TABLE events (writer_credential_id TEXT);
    CREATE TABLE private_draft_erasures (problem_id TEXT PRIMARY KEY);
    CREATE TRIGGER private_draft_erase_content AFTER INSERT ON private_draft_erasures BEGIN SELECT 1; END;
    CREATE TABLE public_cursor (cursor INTEGER);
    INSERT INTO public_cursor VALUES (7);
    INSERT INTO problems VALUES ('P-DEMO', 'private-draft', 1);`);
  for (const [fellow, credential, session] of [
    ["fellow-a", "token-a", `S-${"A".repeat(26)}`],
    ["fellow-b", "token-b", `S-${"B".repeat(26)}`],
  ] as const) {
    sql.query("INSERT INTO enrollment_fellows VALUES (?, 'usr_a', 'active')").run(fellow);
    sql
      .query(
        `INSERT INTO fellow_tokens VALUES (?, ?, 'usr_a', '["upload-artifacts"]', '{}', ?, ?, NULL, 'bearer')`,
      )
      .run(credential, fellow, NOW - 10000, NOW + 7 * 86400000);
    sql
      .query(`INSERT INTO enrollment_grants VALUES (?, 'usr_a', '["upload-artifacts"]', '{}')`)
      .run(fellow);
    sql
      .query(
        "INSERT INTO sessions(session_id,fellow_id,problem_id,opened_at,idle_close_at,closed_at) VALUES(?, ?, 'P-DEMO', ?, ?, NULL)",
      )
      .run(session, fellow, iso(-10000), iso(43200000));
    sql.query("INSERT INTO problem_memberships VALUES ('P-DEMO', ?, 'contributor')").run(fellow);
  }
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0069_artifact_uploads.sql", import.meta.url),
      "utf8",
    ),
  );
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0101_artifact_put_renewals.sql", import.meta.url),
      "utf8",
    ),
  );
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0103_artifact_resumable_parts.sql", import.meta.url),
      "utf8",
    ),
  );
  if (withRetention)
    sql.exec(
      readFileSync(
        new URL("../../../../db/migrations/0124_artifact_staging_retention.sql", import.meta.url),
        "utf8",
      ),
    );
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0138_artifact_upload_inventory.sql", import.meta.url),
      "utf8",
    ),
  );
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0140_artifact_upload_recovery.sql", import.meta.url),
      "utf8",
    ),
  );
  // This focused model omits private content tables. The complete erasure
  // trigger runs against every migration in private-draft-erasure.test.ts.
  sql.exec("DROP TRIGGER private_draft_erase_content");
  let before: ((text: string) => void) | undefined;
  let beforeBatch: (() => void) | undefined;
  let batching = false;
  const prepare = (text: string) => {
    let binds: unknown[] = [];
    const execute = () => {
      before?.(text);
      return {
        success: true,
        results: sql.query(text).all(...(binds as never[])),
        meta: {
          changes: (sql.query("SELECT changes() AS n").get() as { n: number }).n,
        },
      };
    };
    return {
      execute,
      bind(...values: unknown[]) {
        binds = values;
        return this;
      },
      async first() {
        return execute().results[0] ?? null;
      },
      async all() {
        return execute();
      },
      async run() {
        return execute();
      },
    };
  };
  const db = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      beforeBatch?.();
      batching = true;
      try {
        return sql.transaction(() => statements.map((statement) => statement.execute()))();
      } finally {
        batching = false;
      }
    },
  } as unknown as D1Database;
  const key = await crypto.subtle.importKey("raw", new Uint8Array(32).fill(19), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  const codec: ArtifactReplayCodec = {
    async seal(value, context) {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const encrypted = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) },
        key,
        new TextEncoder().encode(value),
      );
      return {
        ciphertext: Buffer.from(encrypted).toString("base64"),
        initializationVector: Buffer.from(iv).toString("base64"),
      };
    },
    async open(value, context) {
      const decoded = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: Buffer.from(value.initializationVector, "base64"),
          additionalData: new TextEncoder().encode(context),
        },
        key,
        Buffer.from(value.ciphertext, "base64"),
      );
      return new TextDecoder().decode(decoded);
    },
  };
  const objects = new Map<string, Uint8Array>();
  const writes: string[] = [];
  const deletions: string[][] = [];
  let onGet: ((key: string) => void) | undefined;
  let onPut: ((key: string) => void | Promise<void>) | undefined;
  let onDelete: ((keys: string[]) => void | Promise<void>) | undefined;
  const bucket = {
    async get(key: string) {
      const value = objects.get(key)?.slice();
      onGet?.(key);
      return value === undefined
        ? null
        : {
            size: value.length,
            body: new ReadableStream<Uint8Array>({
              start(c) {
                c.enqueue(value);
                c.close();
              },
            }),
          };
    },
    async put(
      key: string,
      value: Uint8Array,
      options: {
        onlyIf: { etagDoesNotMatch: string };
        httpMetadata: { contentDisposition: string };
      },
    ) {
      await onPut?.(key);
      assert.equal(options.onlyIf.etagDoesNotMatch, "*");
      assert.equal(options.httpMetadata.contentDisposition, "attachment");
      if (objects.has(key)) return null;
      objects.set(key, value.slice());
      writes.push(key);
      return { key };
    },
    async delete(key: string | string[]) {
      const keys = Array.isArray(key) ? key : [key];
      await onDelete?.(keys);
      for (const key of keys) objects.delete(key);
      deletions.push(keys);
    },
  } as unknown as R2Bucket;
  let instant = NOW;
  const clock = () => instant;
  const declaration: ArtifactDeclaration = {
    sessionId: `S-${"A".repeat(26)}`,
    sha256: await artifactSha256(bytes),
    size: bytes.length,
    encoding: "text" as const,
  };
  const create = (key = "request-1", input = declaration, who = actor, settings = config) =>
    declareArtifact(db, bucket, codec, settings, who, input, key, clock);
  const renew = (id: string, key = "renewal-1", who = actor) =>
    renewArtifactPut(db, bucket, codec, config, who, id, key, clock);
  const renewals = () => sql.query("SELECT * FROM artifact_put_renewals ORDER BY key_hash").all();
  const complete = (id: string, who = actor) => completeArtifact(db, bucket, who, id, clock);
  const read = (id: string, who = actor) => readVerifiedArtifact(db, bucket, who, id, clock);
  const rows = () =>
    sql.query("SELECT * FROM artifact_uploads ORDER BY upload_id").all() as Record<
      string,
      unknown
    >[];
  const audit = () =>
    sql.query("SELECT state FROM artifact_upload_events ORDER BY seq").all() as { state: string }[];
  const grant = (resource: object) => {
    for (const table of ["fellow_tokens", "enrollment_grants"])
      sql.query(`UPDATE ${table} SET granted_resources_json = ?`).run(JSON.stringify(resource));
  };
  return {
    sql,
    db,
    codec,
    bucket,
    objects,
    writes,
    deletions,
    declaration,
    create,
    renew,
    renewals,
    complete,
    read,
    rows,
    audit,
    grant,
    clock,
    now: (value: number) => {
      instant = value;
    },
    before: (hook: ((text: string) => void) | undefined) => {
      before = hook;
    },
    beforeBatch: (hook: (() => void) | undefined) => {
      beforeBatch = hook;
    },
    batching: () => batching,
    onGet: (hook: ((key: string) => void) | undefined) => {
      onGet = hook;
    },
    onPut: (hook: ((key: string) => void | Promise<void>) | undefined) => {
      onPut = hook;
    },
    onDelete: (hook: ((keys: string[]) => void | Promise<void>) | undefined) => {
      onDelete = hook;
    },
  };
}
// "await using(...)" is parsed as an explicit-resource declaration by Bun.
// Keep this helper's name unambiguous so every fixture callback actually runs.
async function withArtifactFixture(run: (f: Awaited<ReturnType<typeof fixture>>) => Promise<void>) {
  const f = await fixture();
  // The refusal asks this table whether the write has a stored answer. Uploads keep none there.
  f.sql.exec(`CREATE TABLE session_write_replays
    (principal_scope TEXT, scope TEXT, idempotency_key TEXT, claim_token TEXT)`);
  try {
    await run(f);
  } finally {
    f.sql.close();
  }
}
const failure = (code: string) => (error: unknown) =>
  error instanceof ArtifactUploadError && error.code === code;

function resumableArchive(memberCount = 2): Uint8Array {
  const blocks: Buffer[] = [];
  for (let member = 0; member < memberCount; member++) {
    const name = `Member${member + 1}.lean`;
    const body = Buffer.alloc(3 * 1024 * 1024, "x");
    const header = Buffer.alloc(512);
    header.write(name);
    header.write("0000644\0", 100);
    header.write("0000000\0", 108);
    header.write("0000000\0", 116);
    header.write(`${body.length.toString(8).padStart(11, "0")}\0`, 124);
    header.write("00000000000\0", 136);
    header.write("        ", 148);
    header.write("0", 156);
    header.write("ustar\0", 257);
    header.write("00", 263);
    header.write(
      `${header
        .reduce((a, b) => a + b, 0)
        .toString(8)
        .padStart(6, "0")}\0 `,
      148,
    );
    blocks.push(header, body);
  }
  blocks.push(Buffer.alloc(1024));
  return gzipSync(Buffer.concat(blocks), { level: 0 });
}

test("resumable HTTP upload recovers acknowledged ranges and verifies a real two-part archive", async () => {
  await withArtifactFixture(async (f) => {
    const archive = resumableArchive();
    const original = await f.create("resumable-large", {
      ...f.declaration,
      encoding: "lake-archive",
      size: archive.length,
      sha256: await artifactSha256(archive),
    });
    const h = http(f);
    const path = `/v1/artifacts/${original.upload_id}`;
    const begin = await h.call(`${path}/resumable`, "POST", {});
    assert.equal(begin.status, 200);
    const before = ArtifactStatusResponseSchema.parse(await begin.json());
    assert.equal(before.resumable?.total_parts, 2);
    assert.deepEqual(before.resumable?.uploaded_parts, []);
    const partPut = (number: number, value: Uint8Array) =>
      h.raw(
        new Request(`https://a.asimposium.org${path}/parts/${number}`, {
          method: "PUT",
          headers: {
            authorization: "Bearer valid-test-token",
            "content-type": "application/octet-stream",
            "idempotency-key": `part-${number}`,
          },
          body: new Uint8Array(value).buffer,
        }),
      );
    // Deliberately upload out of order, then lose the response. Status, not
    // a client-held receipt, reconstructs the acknowledged progress.
    const last = archive.subarray(ARTIFACT_PART_SIZE_BYTES);
    assert.equal((await partPut(2, last)).status, 200);
    const interrupted = ArtifactStatusResponseSchema.parse(await (await h.call(path)).json());
    assert.deepEqual(
      interrupted.resumable?.uploaded_parts.map((p) => p.part_number),
      [2],
    );
    assert.deepEqual(
      interrupted.resumable?.remaining_parts.map((p) => p.part_number),
      [1],
    );
    assert.equal((await h.call(`${path}/complete`, "POST", {})).status, 409);
    assert.equal((await partPut(2, last)).status, 200);
    const different = new Uint8Array(last);
    different[0] = different[0]! ^ 1;
    assert.equal((await partPut(2, different)).status, 409);
    assert.equal((await partPut(1, archive.subarray(0, ARTIFACT_PART_SIZE_BYTES))).status, 200);
    const completed = await h.call(`${path}/complete`, "POST", {});
    assert.equal(completed.status, 200);
    const done = ArtifactStatusResponseSchema.parse(await completed.json());
    assert.equal(done.state, "verified");
    assert.equal(done.verification, "bytes-only");
    assert.deepEqual(done.resumable?.remaining_parts, []);
    const content = new Uint8Array(await (await h.call(`${path}/content`)).arrayBuffer());
    assert.deepEqual(content, new Uint8Array(archive));
    assert.deepEqual(await (await h.call(`${path}/complete`, "POST", {})).json(), done);
    assert.equal(f.rows().length, 1);
    assert.equal(f.rows()[0]!.size_bytes, archive.length);
    assert.equal(f.renewals().length, 0);
    assert.equal(
      f.objects.size,
      1,
      "successful completion retains only the private verified CAS object",
    );
    assert.deepEqual(f.sql.query("SELECT cursor FROM public_cursor").get(), { cursor: 7 });
  });
});

test("resumable choice is replayable and ignores a late whole-object PUT", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    assert.equal(
      (f.sql.query("SELECT COUNT(*) AS n FROM artifact_resumable_uploads").get() as { n: number })
        .n,
      1,
    );
    f.objects.set(artifactStagingKey(original.upload_id), bytes);
    await assert.rejects(f.complete(original.upload_id), failure("NOT_UPLOADED"));
    await assert.rejects(f.renew(original.upload_id), failure("CONFLICT"));
    const unchanged = await f.create();
    assert.deepEqual(unchanged, original, "the original sealed declaration remains exact");
    await putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock);
    assert.equal((await f.complete(original.upload_id)).state, "verified");
    assert.equal(f.rows().length, 1);
  });
});

test("exact part replay repairs missing acknowledged bytes without changing receipts or reservations", async () => {
  await withArtifactFixture(async (f) => {
    f.grant({ artifactBudgetBytes: bytes.length });
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    const receipt = await putArtifactPart(
      f.db,
      f.bucket,
      actor,
      original.upload_id,
      1,
      bytes,
      f.clock,
    );
    const key = `${artifactStagingKey(original.upload_id)}/parts/1/${receipt.sha256}`;
    const immutableParts = f.sql.query("SELECT * FROM artifact_upload_parts").all();
    const originalManifest = f.rows();
    f.objects.delete(key);
    await assert.rejects(f.complete(original.upload_id), failure("PARTS_MISSING"));
    const changed = bytes.slice();
    changed[0] = changed[0]! ^ 1;
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, changed, f.clock),
      failure("CONFLICT"),
    );
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, other, original.upload_id, 1, bytes, f.clock),
      failure("NOT_FOUND"),
    );
    assert.equal(f.objects.has(key), false, "refused replays cannot restore the missing part");
    assert.deepEqual(
      await putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      receipt,
    );
    assert.deepEqual(f.objects.get(key), bytes);
    assert.deepEqual(f.sql.query("SELECT * FROM artifact_upload_parts").all(), immutableParts);
    assert.deepEqual(f.rows(), originalManifest);
    assert.deepEqual(f.audit(), [{ state: "presigned" }]);
    assert.equal(f.renewals().length, 0);
    assert.equal(f.writes.filter((written) => written === key).length, 2);
    assert.deepEqual(f.sql.query("SELECT COUNT(*) AS n FROM events").get(), { n: 0 });
    assert.deepEqual(f.sql.query("SELECT cursor FROM public_cursor").get(), { cursor: 7 });
    assert.equal((await f.complete(original.upload_id)).state, "verified");
    assert.deepEqual((await f.read(original.upload_id)).bytes, bytes);
  });
});

test("acknowledged part recovery never overwrites corrupt existing bytes", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    const receipt = await putArtifactPart(
      f.db,
      f.bucket,
      actor,
      original.upload_id,
      1,
      bytes,
      f.clock,
    );
    const key = `${artifactStagingKey(original.upload_id)}/parts/1/${receipt.sha256}`;
    const corrupt = bytes.slice();
    corrupt[0] = corrupt[0]! ^ 1;
    f.objects.set(key, corrupt);
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      failure("UNAVAILABLE"),
    );
    assert.deepEqual(f.objects.get(key), corrupt);
    assert.equal(f.writes.length, 1);
    assert.equal(f.rows()[0]!.state, "presigned");
  });
});

test("completion teaches only the observed missing acknowledged parts with current private pins", async () => {
  await withArtifactFixture(async (f) => {
    const archive = resumableArchive();
    const original = await f.create("missing-part-repair", {
      ...f.declaration,
      sha256: await artifactSha256(archive),
      size: archive.length,
      encoding: "lake-archive",
    });
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    const receipts = [];
    for (const number of [1, 2]) {
      receipts.push(
        await putArtifactPart(
          f.db,
          f.bucket,
          actor,
          original.upload_id,
          number,
          archive.slice((number - 1) * ARTIFACT_PART_SIZE_BYTES, number * ARTIFACT_PART_SIZE_BYTES),
          f.clock,
        ),
      );
    }
    const partRows = f.sql.query("SELECT * FROM artifact_upload_parts ORDER BY part_number").all();
    const manifest = f.rows();
    f.objects.delete(`${artifactStagingKey(original.upload_id)}/parts/2/${receipts[1]!.sha256}`);
    const path = `/v1/artifacts/${original.upload_id}/complete`;
    const refused = await http(f, "valid-test-token", other).call(path, "POST", {});
    assert.equal(refused.status, 401);
    assert.equal(
      ((await refused.json()) as Record<string, unknown>).artifact_part_repair,
      undefined,
    );
    const response = await http(f).call(path, "POST", {});
    assert.equal(response.status, 503);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const problem = ArtifactPartsMissingProblemSchema.parse(await response.json());
    assert.deepEqual(problem.artifact_part_repair, {
      upload_id: original.upload_id,
      sha256: original.sha256,
      authorization_generation: 0,
      missing_parts: [2],
    });
    assert.deepEqual(
      f.sql.query("SELECT * FROM artifact_upload_parts ORDER BY part_number").all(),
      partRows,
    );
    assert.deepEqual(f.rows(), manifest);
    assert.deepEqual(f.audit(), [{ state: "presigned" }]);
    const corrupt = archive.slice(0, ARTIFACT_PART_SIZE_BYTES);
    corrupt[0] = corrupt[0]! ^ 1;
    f.objects.set(
      `${artifactStagingKey(original.upload_id)}/parts/1/${receipts[0]!.sha256}`,
      corrupt,
    );
    const mixed = await http(f).call(path, "POST", {});
    assert.equal(mixed.status, 503);
    const unavailable = (await mixed.json()) as Record<string, unknown>;
    assert.equal(unavailable.code, "INTERNAL_ERROR");
    assert.equal(
      unavailable.artifact_part_repair,
      undefined,
      "a mixed corrupt/missing read is not a repair instruction",
    );
    assert.equal(f.rows()[0]!.state, "presigned");
  });
});

test("missing-part repair settles authority and cleanup at one atomic boundary", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    const receipt = await putArtifactPart(
      f.db,
      f.bucket,
      actor,
      original.upload_id,
      1,
      bytes,
      f.clock,
    );
    f.objects.delete(`${artifactStagingKey(original.upload_id)}/parts/1/${receipt.sha256}`);
    let standaloneCleanup = false;
    let atomicCleanup = 0;
    f.before((statement) => {
      if (!statement.includes("UPDATE artifact_uploads SET lease_token = NULL")) return;
      if (f.batching()) {
        atomicCleanup += 1;
      } else {
        standaloneCleanup = true;
        // This was the old last asynchronous boundary, after the guarded
        // authority read. A private repair hint must not cross it.
        f.sql
          .query("UPDATE fellow_tokens SET revoked_at=? WHERE credential_id=?")
          .run(NOW, actor.credentialId);
      }
    });
    const response = await http(f).call(`/v1/artifacts/${original.upload_id}/complete`, "POST", {});
    assert.equal(response.status, 503);
    ArtifactPartsMissingProblemSchema.parse(await response.json());
    assert.equal(standaloneCleanup, false);
    assert.equal(atomicCleanup, 1);
    assert.equal(f.rows()[0]!.lease_token, null);
    assert.equal(f.rows()[0]!.lease_until, null);
  });
});

for (const mode of ["revoked", "panic", "closed-session", "lost-grant"] as const)
  test(`missing-part repair withholds pins after final-boundary ${mode}`, async () => {
    await withArtifactFixture(async (f) => {
      const original = await f.create();
      await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
      const receipt = await putArtifactPart(
        f.db,
        f.bucket,
        actor,
        original.upload_id,
        1,
        bytes,
        f.clock,
      );
      f.objects.delete(`${artifactStagingKey(original.upload_id)}/parts/1/${receipt.sha256}`);
      let planted = false;
      f.beforeBatch(() => {
        planted = true;
        f.beforeBatch(undefined);
        if (mode === "revoked")
          f.sql
            .query("UPDATE fellow_tokens SET revoked_at=? WHERE credential_id=?")
            .run(NOW, actor.credentialId);
        if (mode === "panic")
          f.sql.query("INSERT INTO enrollment_sponsor_security VALUES (?, ?)").run("usr_a", NOW);
        if (mode === "closed-session")
          f.sql
            .query("UPDATE sessions SET closed_at=? WHERE session_id=?")
            .run(iso(), f.declaration.sessionId);
        if (mode === "lost-grant")
          f.sql
            .query("UPDATE enrollment_grants SET granted_scopes_json='[]' WHERE fellow_id=?")
            .run(actor.fellowId);
      });
      const response = await http(f).call(
        `/v1/artifacts/${original.upload_id}/complete`,
        "POST",
        {},
      );
      assert.ok(planted);
      assert.equal(response.status, mode === "closed-session" ? 409 : 401);
      const problem = (await response.json()) as Record<string, unknown>;
      assert.equal(problem.code, mode === "closed-session" ? "SESSION_CLOSED" : "UNAUTHORIZED");
      assert.equal(problem.artifact_part_repair, undefined);
      assert.notEqual(problem.code, "ARTIFACT_PARTS_MISSING");
      assert.equal(f.rows()[0]!.state, "presigned");
      assert.equal(f.rows()[0]!.lease_token, null);
      assert.equal(f.writes.length, 1);
    });
  });

for (const mode of [
  "corrupt",
  "storage-error",
  "revoked",
  "closed-session",
  "expired-lease",
] as const)
  test(`completion never exposes part repair for ${mode}`, async () => {
    await withArtifactFixture(async (f) => {
      const original = await f.create();
      await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
      const receipt = await putArtifactPart(
        f.db,
        f.bucket,
        actor,
        original.upload_id,
        1,
        bytes,
        f.clock,
      );
      const key = `${artifactStagingKey(original.upload_id)}/parts/1/${receipt.sha256}`;
      if (mode === "corrupt") {
        const changed = bytes.slice();
        changed[0] = changed[0]! ^ 1;
        f.objects.set(key, changed);
      } else {
        f.objects.delete(key);
        f.onGet(() => {
          if (mode === "storage-error") throw new Error("fixture-storage-unavailable");
          if (mode === "revoked")
            f.sql
              .query("UPDATE fellow_tokens SET revoked_at=? WHERE credential_id=?")
              .run(NOW, actor.credentialId);
          if (mode === "closed-session")
            f.sql
              .query("UPDATE sessions SET closed_at=? WHERE session_id=?")
              .run(iso(), f.declaration.sessionId);
          if (mode === "expired-lease") f.now(NOW + ARTIFACT_VERIFY_LEASE_MS + 1);
        });
      }
      const response = await http(f).call(
        `/v1/artifacts/${original.upload_id}/complete`,
        "POST",
        {},
      );
      assert.equal(
        response.status,
        mode === "revoked"
          ? 401
          : mode === "expired-lease" || mode === "closed-session"
            ? 409
            : 503,
      );
      const problem = (await response.json()) as Record<string, unknown>;
      if (mode === "closed-session") assert.equal(problem.code, "SESSION_CLOSED");
      assert.notEqual(problem.code, "ARTIFACT_PARTS_MISSING");
      assert.equal(problem.artifact_part_repair, undefined);
      assert.equal(f.rows()[0]!.state, "presigned");
      assert.equal(f.writes.length, 1);
    });
  });

for (const state of ["verified", "quarantined", "expired"] as const)
  test(`${state} part replays return the original receipt without restoring staging`, async () => {
    await withArtifactFixture(async (f) => {
      const original = await f.create();
      await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
      const uploaded = bytes.slice();
      if (state === "quarantined") uploaded[0] = uploaded[0]! ^ 1;
      const receipt = await putArtifactPart(
        f.db,
        f.bucket,
        actor,
        original.upload_id,
        1,
        uploaded,
        f.clock,
      );
      if (state === "verified") await f.complete(original.upload_id);
      else if (state === "quarantined")
        await assert.rejects(f.complete(original.upload_id), failure("MISMATCH"));
      else {
        f.now(original.expires_at);
        await assert.rejects(f.complete(original.upload_id), failure("EXPIRED"));
      }
      const key = `${artifactStagingKey(original.upload_id)}/parts/1/${receipt.sha256}`;
      assert.equal(f.objects.has(key), false);
      const writes = f.writes.length;
      assert.deepEqual(
        await putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, uploaded, f.clock),
        receipt,
      );
      assert.equal(f.objects.has(key), false);
      assert.equal(f.writes.length, writes);
      assert.equal(f.rows()[0]!.state, state);
    });
  });

test("acknowledged part recovery refuses a closed session before restoring bytes", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    const receipt = await putArtifactPart(
      f.db,
      f.bucket,
      actor,
      original.upload_id,
      1,
      bytes,
      f.clock,
    );
    const key = `${artifactStagingKey(original.upload_id)}/parts/1/${receipt.sha256}`;
    f.objects.delete(key);
    f.sql
      .query("UPDATE sessions SET closed_at = ? WHERE session_id = ?")
      .run(iso(), f.declaration.sessionId);
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      failure("NOT_ALLOWED"),
    );
    assert.equal(f.objects.has(key), false);
    assert.equal(f.writes.length, 1);
  });
});

test("acknowledged part recovery rechecks revocation after asynchronous storage", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    const receipt = await putArtifactPart(
      f.db,
      f.bucket,
      actor,
      original.upload_id,
      1,
      bytes,
      f.clock,
    );
    const key = `${artifactStagingKey(original.upload_id)}/parts/1/${receipt.sha256}`;
    const immutableParts = f.sql.query("SELECT * FROM artifact_upload_parts").all();
    f.objects.delete(key);
    f.onPut(() => {
      f.sql
        .query("UPDATE fellow_tokens SET revoked_at = ? WHERE credential_id = ?")
        .run(NOW, actor.credentialId);
    });
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      failure("NOT_ALLOWED"),
    );
    // Dispatched storage can finish after revocation, but cannot acknowledge
    // recovery, change the pinned receipt, or restore the revoked access.
    assert.deepEqual(f.sql.query("SELECT * FROM artifact_upload_parts").all(), immutableParts);
    assert.equal(f.rows()[0]!.state, "presigned");
    assert.equal(f.rows()[0]!.lease_token, null);
    await assert.rejects(f.read(original.upload_id), failure("NOT_FOUND"));
  });
});

test("an expired recovery writer cannot report success or clear its successor's lease", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    const receipt = await putArtifactPart(
      f.db,
      f.bucket,
      actor,
      original.upload_id,
      1,
      bytes,
      f.clock,
    );
    const key = `${artifactStagingKey(original.upload_id)}/parts/1/${receipt.sha256}`;
    const immutableParts = f.sql.query("SELECT * FROM artifact_upload_parts").all();
    f.objects.delete(key);
    const successor = "e".repeat(32);
    f.onPut(() => {
      f.now(NOW + ARTIFACT_VERIFY_LEASE_MS + 1);
      f.sql
        .query(
          "UPDATE artifact_uploads SET lease_token = ?, lease_until = ?, updated_at = ? WHERE upload_id = ?",
        )
        .run(successor, f.clock() + ARTIFACT_VERIFY_LEASE_MS, f.clock(), original.upload_id);
    });
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      failure("BUSY"),
    );
    assert.equal(f.rows()[0]!.lease_token, successor);
    assert.deepEqual(f.sql.query("SELECT * FROM artifact_upload_parts").all(), immutableParts);
  });
});

test("a four-part completion stays within its lease when independent storage reads are slow", async () => {
  await withArtifactFixture(async (f) => {
    const archive = resumableArchive(6);
    const original = await f.create("resumable-four-parts", {
      ...f.declaration,
      encoding: "lake-archive",
      size: archive.length,
      sha256: await artifactSha256(archive),
    });
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    for (let part = 1; part <= 4; part++)
      await putArtifactPart(
        f.db,
        f.bucket,
        actor,
        original.upload_id,
        part,
        new Uint8Array(
          archive.subarray((part - 1) * ARTIFACT_PART_SIZE_BYTES, part * ARTIFACT_PART_SIZE_BYTES),
        ),
        f.clock,
      );
    const slowBucket = {
      ...f.bucket,
      async get(key: string) {
        const finished = f.clock() + 13_000;
        // Concurrent operations finish in the same simulated interval;
        // sequential reads would consume four separate storage intervals.
        await new Promise((resolve) => setTimeout(resolve, 0));
        f.now(Math.max(f.clock(), finished));
        return f.bucket.get(key);
      },
    } as R2Bucket;
    f.onPut(() => f.now(f.clock() + 13_000));
    const completed = await completeArtifact(f.db, slowBucket, actor, original.upload_id, f.clock);
    assert.equal(completed.state, "verified");
    assert.equal(f.clock(), NOW + 26_000);
    assert.equal(f.rows().length, 1);
  });
});

test("part boundaries, missing setup, different ownership and expiry are refused before storage", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      failure("CONFLICT"),
    );
    await assert.rejects(
      startArtifactResumable(f.db, f.bucket, other, original.upload_id, f.clock),
      failure("NOT_FOUND"),
    );
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    for (const value of [new Uint8Array(), bytes.subarray(1), new Uint8Array(bytes.length + 1)])
      await assert.rejects(
        putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, value, f.clock),
        failure("MISMATCH"),
      );
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 2, bytes, f.clock),
      failure("MISMATCH"),
    );
    f.now(NOW + 86400000);
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      failure("EXPIRED"),
    );
    assert.equal(f.objects.size, 0);
  });
});

test("failed part receipt commit is resumed against the same private bytes and reservation", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    f.before((text) => {
      if (text.startsWith("UPDATE artifact_upload_parts SET acknowledged_at"))
        throw new Error("injected commit failure");
    });
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      failure("UNAVAILABLE"),
    );
    f.before(undefined);
    const row = await readArtifactManifest(f.db, actor, original.upload_id, NOW);
    assert.deepEqual((await readArtifactResumableProgress(f.db, row))?.uploaded_parts, []);
    const changed = bytes.slice();
    changed[0] = 0;
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, changed, f.clock),
      failure("CONFLICT"),
    );
    await putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock);
    assert.equal(f.writes.length, 1, "retry reuses the exact conditional R2 object");
    assert.equal((await f.complete(original.upload_id)).state, "verified");
    assert.equal(f.rows().length, 1);
  });
});

test("authority lost during R2 part storage cannot acknowledge the part", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    f.onPut(() => {
      f.sql
        .query("UPDATE fellow_tokens SET revoked_at = ? WHERE credential_id = ?")
        .run(NOW, actor.credentialId);
    });
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      failure("NOT_ALLOWED"),
    );
    assert.equal(
      (
        f.sql
          .query(
            "SELECT COUNT(*) AS n FROM artifact_upload_parts WHERE acknowledged_at IS NOT NULL",
          )
          .get() as { n: number }
      ).n,
      0,
    );
    assert.equal(f.rows()[0]!.state, "presigned");
    assert.ok(!f.writes.some((key) => key.startsWith("cas/")));
  });
});

test("an expired part writer cannot acknowledge bytes or clear its successor's lease", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    const successor = "f".repeat(32);
    f.onPut(() => {
      f.now(NOW + 61000);
      f.sql
        .query(
          "UPDATE artifact_uploads SET lease_token = ?, lease_until = ?, updated_at = ? WHERE upload_id = ?",
        )
        .run(successor, NOW + 121000, NOW + 61000, original.upload_id);
    });
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock),
      failure("NOT_ALLOWED"),
    );
    assert.equal(f.rows()[0]!.lease_token, successor);
    assert.equal(
      (
        f.sql
          .query(
            "SELECT COUNT(*) AS n FROM artifact_upload_parts WHERE acknowledged_at IS NOT NULL",
          )
          .get() as { n: number }
      ).n,
      0,
    );
  });
});

test("part storage outage is recoverable and whole-artifact digest mismatch remains quarantined", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    const different = bytes.slice();
    different[0] = (different[0] ?? 0) ^ 1;
    f.onPut(() => {
      throw new Error("storage temporarily down");
    });
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, different, f.clock),
      failure("UNAVAILABLE"),
    );
    f.onPut(undefined);
    await putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, different, f.clock);
    await assert.rejects(f.complete(original.upload_id), failure("MISMATCH"));
    assert.equal(f.rows()[0]!.state, "quarantined");
    assert.equal(f.objects.size, 0);
    await assert.rejects(
      startArtifactResumable(
        f.db,
        f.bucket,
        actor,
        (await f.create("terminal-new")).upload_id,
        () => NOW + 86400000,
      ),
      failure("EXPIRED"),
    );
  });
});

test("manifest reserves private storage and seals the PUT capability; no public event or cursor", async () => {
  await withArtifactFixture(async (f) => {
    const receipt = await f.create();
    assert.equal(receipt.storage, "private");
    assert.match(receipt.put.url, /X-Amz-Signature=/);
    assert.equal(f.rows().length, 1);
    assert.deepEqual(
      f.audit().map((x) => x.state),
      ["presigned"],
    );
    assert.ok(!JSON.stringify(f.rows()).includes("X-Amz-Signature"));
    assert.equal(f.writes.length, 0);
    assert.equal(
      (f.sql.query("SELECT cursor FROM public_cursor").get() as { cursor: number }).cursor,
      7,
    );
    assert.equal(f.sql.query("SELECT * FROM events").all().length, 0);
  });
});

test("thirty same-key admissions share one reservation and the original sealed URL", async () => {
  await withArtifactFixture(async (f) => {
    const receipts = await Promise.all(Array.from({ length: 30 }, () => f.create()));
    for (const receipt of receipts) assert.deepEqual(receipt, receipts[0]);
    assert.equal(f.rows().length, 1);
    assert.equal(f.audit().length, 1);
    f.now(NOW + 60000);
    assert.deepEqual(await f.create(), receipts[0]);
  });
});

test("idempotency conflict does not mint a second manifest or extend its deadline", async () => {
  await withArtifactFixture(async (f) => {
    await f.create();
    await assert.rejects(
      f.create("request-1", { ...f.declaration, sha256: "a".repeat(64) }),
      failure("CONFLICT"),
    );
    f.now(NOW + 86400000);
    await assert.rejects(f.create(), failure("EXPIRED"));
    assert.equal(f.rows().length, 1);
  });
});

for (const [name, mutation] of [
  ["revocation", "UPDATE fellow_tokens SET revoked_at = 1"],
  ["sponsor panic", `INSERT INTO enrollment_sponsor_security VALUES ('usr_a', ${NOW})`],
  ["suspicious account", "UPDATE enrollment_fellows SET status = 'suspicious_review'"],
  ["pause", "UPDATE enrollment_fellows SET status = 'paused'"],
  [
    "missing upload scope",
    `UPDATE fellow_tokens SET granted_scopes_json = '[]'; UPDATE enrollment_grants SET granted_scopes_json = '[]'`,
  ],
  ["closed session", `UPDATE sessions SET closed_at = '${iso()}'`],
  ["idle session", `UPDATE sessions SET idle_close_at = '${iso()}'`],
  ["removed membership", "DELETE FROM problem_memberships"],
] as const)
  test(`transactional admission refuses ${name}`, async () => {
    await withArtifactFixture(async (f) => {
      f.sql.exec(mutation);
      await assert.rejects(f.create(), failure("NOT_ALLOWED"));
      assert.deepEqual(f.rows(), []);
      assert.deepEqual(f.audit(), []);
    });
  });

test("grants constrain binding, expiry and event budget inside admission", async () => {
  for (const resource of [
    { problemBinding: "P-OTHER" },
    { fellowGrantExpiresAt: NOW },
    { eventBudget: 0 },
  ]) {
    await withArtifactFixture(async (f) => {
      f.grant(resource);
      await assert.rejects(f.create(), failure("NOT_ALLOWED"));
    });
  }
});

test("issued-byte budgets are atomic, include failed/pending bytes, and permit same-key replay", async () => {
  await withArtifactFixture(async (f) => {
    f.grant({ artifactBudgetBytes: bytes.length });
    const first = await f.create();
    assert.deepEqual(await f.create(), first);
    await assert.rejects(f.create("request-2"), failure("BUDGET"));
    assert.equal(f.rows().length, 1);
  });
});

test("Fellow rotation and another Fellow cannot reset grant or sponsor budgets", async () => {
  await withArtifactFixture(async (f) => {
    f.grant({ artifactBudgetBytes: bytes.length });
    await f.create();
    f.sql.exec(
      "INSERT INTO fellow_tokens SELECT 'rotated', fellow_id, sponsor_id, granted_scopes_json, granted_resources_json, issued_at, expires_at, NULL, credential_profile FROM fellow_tokens WHERE credential_id = 'token-a'",
    );
    await assert.rejects(
      f.create("request-2", f.declaration, { ...actor, credentialId: "rotated" }),
      failure("BUDGET"),
    );
    const cap = { ...config, sponsorDailyBytes: bytes.length };
    await assert.rejects(
      f.create("other-1", { ...f.declaration, sessionId: `S-${"B".repeat(26)}` }, other, cap),
      failure("BUDGET"),
    );
  });
});

test("daily count and plan's 200 MiB limit stop unbounded capability issuance", async () => {
  await withArtifactFixture(async (f) => {
    await f.create("r1", f.declaration, actor, { ...config, fellowDailyManifests: 1 });
    await assert.rejects(
      f.create("r2", f.declaration, actor, { ...config, fellowDailyManifests: 1 }),
      failure("BUDGET"),
    );
  });
  await withArtifactFixture(async (f) => {
    const big = { ...f.declaration, encoding: "lake-archive" as const, size: 20 * 1024 * 1024 };
    for (let i = 0; i < 10; i++) await f.create(`r${i}`, big);
    await assert.rejects(f.create("too-many", big), failure("BUDGET"));
  });
});

test("uploaded bytes verify into private CAS, download by owner, and survive session close", async () => {
  await withArtifactFixture(async (f) => {
    // Declaring an upload and completing it are each work in the session; a
    // repeated completion is not (ejsx.10).
    const activity = () =>
      f.sql
        .query<{ last_activity_at: string | null }, [string]>(
          "SELECT last_activity_at FROM sessions WHERE session_id = ?",
        )
        .get(f.declaration.sessionId)!.last_activity_at;
    const quiet = () =>
      f.sql
        .query("UPDATE sessions SET last_activity_at = NULL WHERE session_id = ?")
        .run(f.declaration.sessionId);
    const receipt = await f.create();
    assert.ok(activity(), "a declared upload is work");
    quiet();
    f.objects.set(artifactStagingKey(receipt.upload_id), bytes);
    const result = await f.complete(receipt.upload_id);
    assert.ok(activity(), "a completed upload is work");
    quiet();
    assert.equal(result.state, "verified");
    assert.equal(result.content_type, "text/plain; charset=utf-8");
    assert.deepEqual(
      f.audit().map((x) => x.state),
      ["presigned", "verified"],
    );
    assert.deepEqual(await f.complete(receipt.upload_id), result);
    assert.equal(activity(), null, "completing it again is not");
    f.sql.exec(`UPDATE sessions SET closed_at = '${iso()}'`);
    assert.deepEqual((await f.read(receipt.upload_id)).bytes, bytes);
    assert.deepEqual(f.writes, [`cas/sha256/${receipt.sha256}`]);
    assert.equal(
      f.objects.has(artifactStagingKey(receipt.upload_id)),
      false,
      "the staging copy is discarded once the bytes are verified into the CAS",
    );
  });
});

test("missing upload stays pending and a later upload can complete", async () => {
  await withArtifactFixture(async (f) => {
    const receipt = await f.create();
    await assert.rejects(f.complete(receipt.upload_id), failure("NOT_UPLOADED"));
    assert.equal(f.rows()[0]?.state, "presigned");
    assert.equal(f.rows()[0]?.lease_token, null);
    f.objects.set(artifactStagingKey(receipt.upload_id), bytes);
    assert.equal((await f.complete(receipt.upload_id)).state, "verified");
  });
});

test("size, digest and secret failures quarantine without publishing or retaining the secret in audit", async () => {
  for (const [body, code, matching] of [
    [new TextEncoder().encode("x"), "MISMATCH", false],
    [new Uint8Array(bytes.length).fill(65), "MISMATCH", false],
    [new TextEncoder().encode("sk_live_" + "x".repeat(30)), "CONTENT_REFUSED", true],
  ] as const) {
    await withArtifactFixture(async (f) => {
      const input = matching
        ? { ...f.declaration, sha256: await artifactSha256(body), size: body.length }
        : f.declaration;
      const receipt = await f.create("request-1", input);
      f.objects.set(artifactStagingKey(receipt.upload_id), body);
      await assert.rejects(f.complete(receipt.upload_id), failure(code));
      assert.equal(f.rows()[0]?.state, "quarantined");
      assert.equal(f.writes.length, 0);
      assert.equal(f.objects.has(artifactStagingKey(receipt.upload_id)), false);
      assert.ok(!JSON.stringify(f.rows()).includes("sk_live_"));
      assert.deepEqual(
        f.audit().map((x) => x.state),
        ["presigned", "quarantined"],
      );
    });
  }
});

test("concurrent verification has one terminal transition and safely retries busy calls", async () => {
  await withArtifactFixture(async (f) => {
    const receipt = await f.create();
    f.objects.set(artifactStagingKey(receipt.upload_id), bytes);
    const results = await Promise.allSettled(
      Array.from({ length: 20 }, () => f.complete(receipt.upload_id)),
    );
    assert.ok(results.some((r) => r.status === "fulfilled"));
    for (const r of results) if (r.status === "rejected") assert.ok(failure("BUSY")(r.reason));
    assert.deepEqual(
      f.audit().map((x) => x.state),
      ["presigned", "verified"],
    );
    assert.equal((await f.complete(receipt.upload_id)).state, "verified");
  });
});

test("same verified bytes dedupe without exposing another Fellow's manifest", async () => {
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    const b = await f.create(
      "other",
      { ...f.declaration, sessionId: `S-${"B".repeat(26)}` },
      other,
    );
    f.objects.set(artifactStagingKey(a.upload_id), bytes);
    f.objects.set(artifactStagingKey(b.upload_id), bytes);
    await f.complete(a.upload_id);
    await f.complete(b.upload_id, other);
    assert.equal(f.writes.length, 1);
    await assert.rejects(f.read(a.upload_id, other), failure("NOT_FOUND"));
    await assert.rejects(readArtifactManifest(f.db, other, a.upload_id, NOW), failure("NOT_FOUND"));
  });
});

test("corrupt existing CAS is operational failure, not a verdict against the new uploader", async () => {
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    f.objects.set(artifactStagingKey(a.upload_id), bytes);
    f.objects.set(`cas/sha256/${a.sha256}`, new Uint8Array([0]));
    await assert.rejects(f.complete(a.upload_id), failure("UNAVAILABLE"));
    assert.equal(f.rows()[0]?.state, "presigned");
    assert.equal(f.audit().length, 1);
  });
});

test("revocation during storage work prevents a verified manifest or readable private artifact", async () => {
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    f.objects.set(artifactStagingKey(a.upload_id), bytes);
    f.onPut(() => {
      f.sql.exec("UPDATE fellow_tokens SET revoked_at = 1");
    });
    await assert.rejects(f.complete(a.upload_id), failure("NOT_ALLOWED"));
    assert.equal(f.rows()[0]?.state, "presigned");
    await assert.rejects(f.read(a.upload_id), failure("NOT_FOUND"));
    assert.equal(f.audit().length, 1);
  });
});

test("membership removal during download prevents returning already-read bytes", async () => {
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    f.objects.set(artifactStagingKey(a.upload_id), bytes);
    await f.complete(a.upload_id);
    f.onGet(() => f.sql.exec("DELETE FROM problem_memberships"));
    await assert.rejects(f.read(a.upload_id), failure("NOT_FOUND"));
  });
});

test("a lost lease cannot finish or clear another verifier's ownership", async () => {
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    f.objects.set(artifactStagingKey(a.upload_id), bytes);
    f.onPut(() => {
      f.now(NOW + 60001);
      f.sql
        .query(
          "UPDATE artifact_uploads SET lease_token = ?, lease_until = ?, updated_at = ? WHERE upload_id = ?",
        )
        .run("f".repeat(32), NOW + 120001, NOW + 60001, a.upload_id);
    });
    await assert.rejects(f.complete(a.upload_id), failure("BUSY"));
    assert.equal(f.rows()[0]?.lease_token, "f".repeat(32));
    assert.equal(f.rows()[0]?.state, "presigned");
  });
});

test("expiry preserves audit and refuses late completion instead of publishing stale capabilities", async () => {
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    f.objects.set(artifactStagingKey(a.upload_id), bytes);
    f.now(NOW + 86400000);
    await assert.rejects(f.complete(a.upload_id), failure("EXPIRED"));
    assert.equal(f.objects.has(artifactStagingKey(a.upload_id)), false);
    assert.deepEqual(
      f.audit().map((x) => x.state),
      ["presigned", "expired"],
    );
    assert.equal(f.writes.length, 0);
  });
});

test("audit failure rolls back manifest admission; terminal states and identity cannot be rewritten", async () => {
  await withArtifactFixture(async (f) => {
    f.sql.exec(
      "CREATE TRIGGER planted BEFORE INSERT ON artifact_upload_events BEGIN SELECT RAISE(ABORT,'planted'); END",
    );
    await assert.rejects(f.create(), failure("UNAVAILABLE"));
    assert.equal(f.rows().length, 0);
  });
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    f.objects.set(artifactStagingKey(a.upload_id), bytes);
    assert.throws(() =>
      f.sql.exec("UPDATE artifact_uploads SET sha256 = '" + "f".repeat(64) + "'"),
    );
    await f.complete(a.upload_id);
    assert.throws(() => f.sql.exec("UPDATE artifact_uploads SET state = 'presigned'"));
    assert.throws(() => f.sql.exec("UPDATE artifact_upload_events SET state = 'expired'"));
    assert.throws(() => f.sql.exec("DELETE FROM artifact_uploads"));
  });
});

test("database constraints refuse incomplete verification and one-sided leases", async () => {
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    assert.throws(() =>
      f.sql.exec(`UPDATE artifact_uploads SET lease_token = '${"a".repeat(32)}'`),
    );
    assert.throws(() => f.sql.exec(`UPDATE artifact_uploads SET lease_until = ${NOW + 1000}`));
    f.sql.exec(
      `UPDATE artifact_uploads SET lease_token = '${"a".repeat(32)}', lease_until = ${NOW + 1000}`,
    );
    assert.throws(() =>
      f.sql.exec(
        `UPDATE artifact_uploads SET state='verified',content_type='text/plain; charset=utf-8',lease_token=NULL,lease_until=NULL`,
      ),
    );
    assert.equal(f.rows()[0]?.state, "presigned");
    assert.ok(a.upload_id);
  });
});

function http(f: Awaited<ReturnType<typeof fixture>>, token = "valid-test-token", who = actor) {
  let authentications = 0;
  const options: ArtifactHttpOptions = {
    db: f.db,
    bucket: f.bucket,
    codec: f.codec,
    signing: config,
    clock: f.clock,
    authenticate: async (presented) => {
      authentications++;
      if (presented !== "valid-test-token") return undefined;
      const c = f.sql
        .query("SELECT * FROM fellow_tokens WHERE credential_id=?")
        .get(who.credentialId) as Record<string, unknown>;
      const fellow = f.sql
        .query("SELECT status FROM enrollment_fellows WHERE fellow_id=?")
        .get(who.fellowId) as { status: string };
      return {
        ...who,
        grantedScopes: JSON.parse(String(c.granted_scopes_json)),
        grantedResources: JSON.parse(String(c.granted_resources_json)),
        issuedAt: Number(c.issued_at),
        expiresAt: Number(c.expires_at),
        credentialProfile: "bearer",
        fellowStatus: fellow.status,
        ...(c.revoked_at === null ? {} : { revokedAt: Number(c.revoked_at) }),
      } as FellowCredentialBinding;
    },
  };
  const raw = async (request: Request, settings: ArtifactHttpOptions = options) => {
    const response = await handleArtifactHttp(request, settings);
    assert.ok(response);
    return response;
  };
  const call = async (
    path: string,
    method = "GET",
    body?: unknown,
    extra: Record<string, string> = {},
  ) =>
    raw(
      new Request(`https://a.asimposium.org${path}`, {
        method,
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "idempotency-key": "http-manifest-1",
          ...extra,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  const manifest = () => ({
    session_id: f.declaration.sessionId,
    sha256: f.declaration.sha256,
    size_bytes: f.declaration.size,
    encoding: f.declaration.encoding,
  });
  return { call, raw, options, manifest, authentications: () => authentications };
}

test("HTTP completes manifest → PUT bytes → verification → private download and exact replay", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    const created = await h.call("/v1/artifacts", "POST", h.manifest());
    assert.equal(created.status, 201);
    const receipt = (await created.json()) as {
      upload_id: string;
      status_path: string;
      complete_path: string;
    };
    assert.equal(created.headers.get("cache-control"), "private, no-store");
    assert.deepEqual(await (await h.call("/v1/artifacts", "POST", h.manifest())).json(), receipt);
    f.objects.set(artifactStagingKey(receipt.upload_id), bytes);
    const done = await h.call(receipt.complete_path, "POST", {});
    assert.equal(done.status, 200);
    const metadata = (await done.json()) as {
      content_path: string;
      verification: string;
      state: string;
    };
    assert.equal(metadata.verification, "bytes-only");
    assert.equal(metadata.state, "verified");
    assert.deepEqual(await (await h.call(receipt.complete_path, "POST", {})).json(), metadata);
    const status = await h.call(receipt.status_path);
    assert.deepEqual(await status.json(), metadata);
    const download = await h.call(metadata.content_path);
    assert.equal(download.status, 200);
    assert.deepEqual(new Uint8Array(await download.arrayBuffer()), bytes);
    assert.equal(download.headers.get("access-control-allow-origin"), null);
    assert.match(download.headers.get("content-disposition") ?? "", /^attachment;/);
    assert.equal(download.headers.get("content-security-policy"), "sandbox; default-src 'none'");
    assert.equal(f.rows().length, 1);
    assert.equal(f.audit().length, 2);
    assert.equal(h.authentications(), 6);
  });
});

test("HTTP resumable private downloads return exact bounded byte ranges and digest validators", async () => {
  await withArtifactFixture(async (f) => {
    const receipt = await f.create();
    f.objects.set(artifactStagingKey(receipt.upload_id), bytes);
    await f.complete(receipt.upload_id);
    const h = http(f);
    const path = `/v1/artifacts/${receipt.upload_id}/content`;
    const etag = `"sha256:${receipt.sha256}"`;
    const full = await h.call(path);
    assert.equal(full.headers.get("etag"), etag);
    assert.equal(full.headers.get("accept-ranges"), "bytes");
    assert.equal(full.headers.get("content-length"), String(bytes.length));
    const ranges = [
      ["bytes=0-10", 0, 10],
      ["bytes=11-", 11, bytes.length - 1],
      ["bytes=-5", bytes.length - 5, bytes.length - 1],
      ["bytes=2-999999999999999999999999", 2, bytes.length - 1],
      ["bytes=-999999999999999999999999", 0, bytes.length - 1],
      ["BYTES=0001-0002", 1, 2],
    ] as const;
    for (const [range, start, end] of ranges) {
      const response = await h.call(path, "GET", undefined, { range, "if-range": etag });
      assert.equal(response.status, 206, range);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes.slice(start, end + 1));
      assert.equal(response.headers.get("content-range"), `bytes ${start}-${end}/${bytes.length}`);
      assert.equal(response.headers.get("content-length"), String(end - start + 1));
      assert.equal(response.headers.get("etag"), etag);
      assert.equal(response.headers.get("x-artifact-sha256"), receipt.sha256);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(response.headers.get("content-security-policy"), "sandbox; default-src 'none'");
      assert.match(response.headers.get("content-disposition") ?? "", /^attachment;/);
    }
    for (const range of ["bytes=999-", "bytes=2-1", "bytes=-0", "bytes=9007199254740992-"]) {
      const response = await h.call(path, "GET", undefined, { range });
      assert.equal(response.status, 416, range);
      assert.equal(response.headers.get("content-range"), `bytes */${bytes.length}`);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      assert.equal(((await response.json()) as { code: string }).code, "SCHEMA_INVALID");
    }
    for (const range of [
      "bytes=0-1,4-5",
      "items=0-1",
      "bytes=three-ten",
      `bytes=0-${"9".repeat(256)}`,
    ]) {
      const response = await h.call(path, "GET", undefined, { range });
      assert.equal(response.status, 200, range);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
      assert.equal(response.headers.get("content-range"), null);
    }
    assert.equal(f.audit().length, 2, "downloads do not append upload transitions");
  });
});

test("HTTP artifact If-Range falls back safely and HEAD reports the complete verified representation", async () => {
  await withArtifactFixture(async (f) => {
    const receipt = await f.create();
    f.objects.set(artifactStagingKey(receipt.upload_id), bytes);
    await f.complete(receipt.upload_id);
    const h = http(f);
    const path = `/v1/artifacts/${receipt.upload_id}/content`;
    const etag = `"sha256:${receipt.sha256}"`;
    for (const ifRange of [`W/${etag}`, '"different"', "Wed, 21 Oct 2015 07:28:00 GMT", "*"]) {
      const response = await h.call(path, "GET", undefined, {
        range: "bytes=0-10",
        "if-range": ifRange,
      });
      assert.equal(response.status, 200, ifRange);
      assert.deepEqual(new Uint8Array(await response.arrayBuffer()), bytes);
      assert.equal(response.headers.get("content-range"), null);
    }
    for (const range of ["bytes=0-10", "bytes=999-"]) {
      const head = await h.call(path, "HEAD", undefined, { range, "if-range": etag });
      assert.equal(head.status, 200);
      assert.equal(await head.text(), "");
      assert.equal(head.headers.get("content-length"), String(bytes.length));
      assert.equal(head.headers.get("content-range"), null);
      assert.equal(head.headers.get("etag"), etag);
      assert.equal(head.headers.get("accept-ranges"), "bytes");
    }
    const unavailable = await artifactFetch(
      new Request(`https://a.asimposium.org${path}`, { method: "HEAD" }),
      {} as Parameters<typeof artifactFetch>[1],
      () => new Response("Unexpected route fallthrough"),
    );
    assert.equal(unavailable.status, 503, "invalid runtime configuration remains unavailable");
    assert.equal(unavailable.headers.get("retry-after"), null);
    assert.equal(await unavailable.text(), "");
    assert.equal(unavailable.headers.get("etag"), null);
    assert.equal(unavailable.headers.get("content-range"), null);
  });
});

test("HTTP artifact range and conditional headers cannot bypass authority or whole-object integrity", async () => {
  await withArtifactFixture(async (f) => {
    const receipt = await f.create();
    f.objects.set(artifactStagingKey(receipt.upload_id), bytes);
    await f.complete(receipt.upload_id);
    const path = `/v1/artifacts/${receipt.upload_id}/content`;
    const headers = { range: "bytes=0-3", "if-range": `"sha256:${receipt.sha256}"` };
    for (const h of [http(f, "invalid-test-token"), http(f, "valid-test-token", other)]) {
      for (const method of ["GET", "HEAD"]) {
        const refused = await h.call(path, method, undefined, headers);
        assert.equal(refused.status, 401);
        assert.equal(refused.headers.get("content-range"), null);
        assert.equal(refused.headers.get("etag"), null);
        assert.equal(refused.headers.get("x-artifact-sha256"), null);
        if (method === "HEAD") assert.equal(await refused.text(), "");
      }
    }
    // Corruption outside the requested range must still refuse the read.
    const corrupted = bytes.slice();
    const lastByte = corrupted[corrupted.length - 1];
    assert.ok(lastByte !== undefined);
    corrupted[corrupted.length - 1] = lastByte ^ 1;
    f.objects.set(`cas/sha256/${receipt.sha256}`, corrupted);
    for (const range of ["bytes=0-3", "bytes=999-"]) {
      const refused = await http(f).call(path, "GET", undefined, { ...headers, range });
      // Other bytes than the digest says stay other bytes.
      assert.equal(refused.status, 500);
      assert.equal(refused.headers.get("retry-after"), null);
      assert.equal(refused.headers.get("content-range"), null);
      assert.equal(refused.headers.get("etag"), null);
    }
    f.objects.set(`cas/sha256/${receipt.sha256}`, bytes);
    f.onGet(() => f.sql.exec("DELETE FROM problem_memberships"));
    const raced = await http(f).call(path, "GET", undefined, headers);
    assert.equal(raced.status, 401, "authority is rechecked after the full storage read");
    assert.equal(raced.headers.get("content-range"), null);
    assert.equal(raced.headers.get("etag"), null);
  });
});

test("metadata never returns the signed capability, credential, ciphertext or verifier lease", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    const response = await h.call("/v1/artifacts", "POST", h.manifest());
    const created = (await response.json()) as { status_path: string };
    const read = await h.call(created.status_path);
    const text = await read.text();
    for (const secret of [
      "X-Amz-",
      "token-a",
      "replay_ciphertext",
      "replay_iv",
      "lease_token",
      "usr_a",
    ])
      assert.ok(!text.includes(secret));
  });
});

test("private status withholds metadata when the credential is revoked during progress lookup", async () => {
  await withArtifactFixture(async (f) => {
    const upload = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, upload.upload_id, f.clock);
    const path = `/v1/artifacts/${upload.upload_id}`;
    const h = http(f);
    const status = await h.call(path);
    assert.equal(ArtifactStatusResponseSchema.parse(await status.json()).sha256, upload.sha256);
    let revoked = false;
    f.before((sql) => {
      if (!sql.includes("FROM artifact_resumable_uploads")) return;
      f.before(undefined);
      f.sql
        .query("UPDATE fellow_tokens SET revoked_at = ? WHERE credential_id = ?")
        .run(f.clock(), actor.credentialId);
      revoked = true;
    });
    const denied = await h.call(path);
    assert.ok(revoked);
    assert.equal(denied.status, 401);
    assert.equal(denied.headers.get("cache-control"), "private, no-store");
    const raw = await denied.text();
    for (const value of [upload.upload_id, upload.sha256, f.declaration.sessionId])
      assert.ok(!raw.includes(value));
  });
});

test("private inventory recovers lost receipts with stable bounded owner-only pagination", async () => {
  await withArtifactFixture(async (f) => {
    const own = await Promise.all([
      f.create("inventory-a"),
      f.create("inventory-b"),
      f.create("inventory-c"),
    ]);
    const foreign = await f.create(
      "inventory-other",
      { ...f.declaration, sessionId: `S-${"B".repeat(26)}` },
      other,
    );
    const h = http(f);
    let path = "/v1/artifacts?limit=1";
    const recovered: string[] = [];
    do {
      const response = await h.call(path);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const page = ArtifactInventoryResponseSchema.parse(await response.json());
      assert.equal(page.items.length, 1);
      recovered.push(page.items[0]!.upload_id);
      assert.equal(page.items[0]!.original_session_id, f.declaration.sessionId);
      assert.equal(page.items[0]!.problem_id, "P-DEMO");
      assert.equal(page.items[0]!.status_path, `/v1/artifacts/${page.items[0]!.upload_id}`);
      assert.deepEqual(page.omitted, page.next_path ? ["page_limit"] : []);
      for (const secret of [
        foreign.upload_id,
        "X-Amz-",
        "token-a",
        "replay_ciphertext",
        "lease_token",
        "usr_a",
      ])
        assert.ok(!JSON.stringify(page).includes(secret));
      path = page.next_path ?? "";
    } while (path);
    assert.deepEqual(recovered, own.map((row) => row.upload_id).sort());
    assert.equal(new Set(recovered).size, 3);
    assert.equal(f.writes.length, 0, "inventory must not touch private storage");
  });
});

test("inventory uses current read authority after session close and never cleans expired bytes", async () => {
  await withArtifactFixture(async (f) => {
    const receipt = await f.create();
    f.objects.set(artifactStagingKey(receipt.upload_id), bytes);
    f.sql.exec(`UPDATE sessions SET closed_at = '${iso()}'`);
    const h = http(f);
    assert.equal(
      ArtifactInventoryResponseSchema.parse(await (await h.call("/v1/artifacts")).json()).items
        .length,
      1,
    );
    f.now(NOW + ARTIFACT_REPLAY_MS);
    const expired = ArtifactInventoryResponseSchema.parse(
      await (await h.call("/v1/artifacts")).json(),
    );
    assert.equal(expired.items[0]!.state, "expired");
    assert.equal(f.rows()[0]!.state, "presigned");
    assert.equal(f.deletions.length, 0);
    f.sql.exec("UPDATE fellow_tokens SET revoked_at = 1");
    assert.deepEqual(
      ArtifactInventoryResponseSchema.parse(await (await h.call("/v1/artifacts")).json()).items,
      [],
    );
  });
});

test("inventory refuses credential and ownership selectors, repeated fields and unbounded pages", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    for (const query of [
      "token=secret",
      "fellow_id=fellow-b",
      "limit=51",
      "limit=01",
      "limit=1&limit=2",
      "after=not-an-upload",
    ])
      assert.equal((await h.call(`/v1/artifacts?${query}`)).status, 400);
    assert.equal((await http(f, "foreign").call("/v1/artifacts")).status, 401);
  });
});

test("forged identities in headers, cookies and JSON cannot obtain an upload", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f, "forged-token");
    assert.equal(
      (
        await h.call("/v1/artifacts", "POST", h.manifest(), {
          "x-sponsor-id": "usr_a",
          cookie: "token=valid-test-token",
        })
      ).status,
      401,
    );
    assert.equal(f.rows().length, 0);
    const valid = http(f);
    assert.equal(
      (await valid.call("/v1/artifacts", "POST", { ...valid.manifest(), fellow_id: "fellow-b" }))
        .status,
      422,
    );
    assert.equal(f.rows().length, 0);
  });
});

test("HTTP scope and current grant gates run before capability issuance", async () => {
  await withArtifactFixture(async (f) => {
    f.sql.exec(
      `UPDATE fellow_tokens SET granted_scopes_json='[]';UPDATE enrollment_grants SET granted_scopes_json='[]'`,
    );
    const h = http(f);
    assert.equal((await h.call("/v1/artifacts", "POST", h.manifest())).status, 401);
    assert.equal(f.rows().length, 0);
  });
  await withArtifactFixture(async (f) => {
    f.grant({ artifactBudgetBytes: bytes.length });
    const h = http(f);
    assert.equal((await h.call("/v1/artifacts", "POST", h.manifest())).status, 201);
    assert.equal((await h.call("/v1/artifacts", "POST", h.manifest())).status, 201);
    assert.equal(
      (await h.call("/v1/artifacts", "POST", h.manifest(), { "idempotency-key": "new-key" }))
        .status,
      401,
    );
  });
});

test("a Fellow that is no member of the problem gets the coarse refusal, and nothing is stored", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    f.sql.exec("DELETE FROM problem_memberships");
    const refused = await h.call("/v1/artifacts", "POST", h.manifest());
    assert.equal(refused.status, 401);
    assert.equal(((await refused.json()) as { code: string }).code, "UNAUTHORIZED");
    assert.equal(f.rows().length, 0);
    assert.equal(f.audit().length, 0);
  });
});

test("HTTP refuses query credentials, unsupported methods, media types and shape changes", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    assert.equal((await h.call("/v1/artifacts?token=secret", "POST", h.manifest())).status, 400);
    assert.equal((await h.call("/v1/artifacts", "PATCH")).status, 405);
    assert.equal(
      (await h.call("/v1/artifacts", "POST", h.manifest(), { "content-type": "text/plain" }))
        .status,
      415,
    );
    assert.equal(
      (await h.call("/v1/artifacts", "POST", h.manifest(), { "idempotency-key": "" })).status,
      400,
    );
    assert.equal(
      (await h.call("/v1/artifacts", "POST", { ...h.manifest(), size_bytes: "40" })).status,
      422,
    );
    assert.equal(f.rows().length, 0);
  });
});

test("unknown and another Fellow's upload share the same opaque refusal", async () => {
  await withArtifactFixture(async (f) => {
    const otherReceipt = await f.create(
      "other",
      { ...f.declaration, sessionId: `S-${"B".repeat(26)}` },
      other,
    );
    const h = http(f);
    const forbidden = await h.call(`/v1/artifacts/${otherReceipt.upload_id}`);
    const absent = await h.call(`/v1/artifacts/AU-${"e".repeat(32)}`);
    assert.equal(forbidden.status, 401);
    assert.equal(await forbidden.text(), await absent.text());
  });
});

test("HTTP content failures disclose neither patterns nor uploaded bytes and retain private state", async () => {
  await withArtifactFixture(async (f) => {
    const content = new TextEncoder().encode("sk_live_" + "x".repeat(30));
    const receipt = await f.create("bad", {
      ...f.declaration,
      sha256: await artifactSha256(content),
      size: content.length,
    });
    f.objects.set(artifactStagingKey(receipt.upload_id), content);
    const response = await http(f).call(`/v1/artifacts/${receipt.upload_id}/complete`, "POST", {});
    assert.equal(response.status, 403);
    const text = await response.text();
    for (const value of ["sk_live_", "SECRET_SHAPED", "pattern", "example", "schema"])
      assert.ok(!text.includes(value));
    assert.equal(f.rows()[0]?.state, "quarantined");
    assert.equal(f.writes.length, 0);
  });
});

test("HTTP completion cannot change a digest or publish bytes and requires a stable key", async () => {
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    const h = http(f);
    const path = `/v1/artifacts/${a.upload_id}/complete`;
    assert.equal((await h.call(path, "POST", { publish: true })).status, 422);
    assert.equal((await h.call(path, "POST", {}, { "idempotency-key": "" })).status, 400);
    assert.equal(f.rows()[0]?.state, "presigned");
    assert.equal(f.writes.length, 0);
  });
});

test("HTTP reports expired completion without expiring a previously verified download", async () => {
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    const h = http(f);
    f.now(NOW + 86400000);
    const view = (await (await h.call(`/v1/artifacts/${a.upload_id}`)).json()) as { state: string };
    assert.equal(view.state, "expired");
    assert.equal(f.audit().length, 1);
    assert.equal((await h.call(`/v1/artifacts/${a.upload_id}/complete`, "POST", {})).status, 410);
  });
  await withArtifactFixture(async (f) => {
    const a = await f.create();
    f.objects.set(artifactStagingKey(a.upload_id), bytes);
    await f.complete(a.upload_id);
    f.now(NOW + 86400000);
    assert.equal((await http(f).call(`/v1/artifacts/${a.upload_id}/content`)).status, 200);
  });
});

test("router claims only its canonical private paths", () => {
  assert.equal(artifactRoute("/v1/artifacts")?.operation, "declare");
  assert.deepEqual(artifactRoute(`/v1/artifacts/AU-${"a".repeat(32)}/renew`), {
    operation: "renew",
    id: `AU-${"a".repeat(32)}`,
    method: "POST",
  });
  assert.deepEqual(artifactRoute(`/v1/artifacts/AU-${"a".repeat(32)}/parts/4`), {
    operation: "part",
    id: `AU-${"a".repeat(32)}`,
    method: "PUT",
    partNumber: 4,
  });
  for (const path of [
    "/cursor",
    "/v1/inbox",
    "/v1/artifacts/../private",
    "/v1/artifacts/AU-abc",
    `/v1/artifacts/AU-${"a".repeat(32)}/content/extra`,
    `/v1/artifacts/AU-${"a".repeat(32)}/parts/0`,
    `/v1/artifacts/AU-${"a".repeat(32)}/parts/5`,
    `/v1/artifacts/AU-${"a".repeat(32)}/parts/01`,
  ])
    assert.equal(artifactRoute(path), undefined);
});

function manifestRequest(
  body: RequestInit["body"],
  headers: Record<string, string> = {},
  signal?: AbortSignal,
): Request {
  return new Request("https://a.asimposium.org/v1/artifacts", {
    method: "POST",
    body,
    signal,
    duplex: "half",
    headers: {
      authorization: "Bearer valid-test-token",
      "content-type": "application/json",
      "idempotency-key": "body-test",
      ...headers,
    },
  } as RequestInit);
}

test("manifest ingress refuses malformed JSON and UTF-8 without retaining upload bytes", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    for (const body of ["{incomplete", new Uint8Array([0xff, 0xfe]), "[]"]) {
      const response = await h.raw(manifestRequest(body));
      assert.ok([400, 422].includes(response.status));
    }
    assert.equal(f.rows().length, 0);
  });
});

test("oversized and rejected manifest streams are cancelled rather than left uploading", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    for (const mode of ["oversize", "unauthorized", "declared-large", "compressed"] as const) {
      let cancelled = 0;
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          if (mode === "oversize") controller.enqueue(new Uint8Array(8193));
        },
        cancel() {
          cancelled++;
        },
      });
      const headers: Record<string, string> =
        mode === "unauthorized"
          ? { authorization: "Bearer wrong" }
          : mode === "declared-large"
            ? { "content-length": "999999" }
            : mode === "compressed"
              ? { "content-encoding": "gzip" }
              : {};
      const response = await h.raw(manifestRequest(stream, headers));
      assert.equal(response.status, mode === "unauthorized" ? 401 : 400);
      assert.equal(cancelled, 1);
    }
    assert.equal(f.rows().length, 0);
  });
});

test("a client abort interrupts a pending read even after a valid manifest", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    const controller = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(stream) {
        stream.enqueue(new TextEncoder().encode(JSON.stringify(h.manifest())));
      },
      pull() {
        controller.abort();
      },
      cancel() {
        cancelled = true;
      },
    });
    const request = manifestRequest(body, {}, controller.signal);
    assert.equal((await h.raw(request)).status, 400);
    assert.equal(cancelled, true);
    assert.equal(request.body?.locked, false);
    assert.equal(f.rows().length, 0);
  });
});

test("a client that leaves after a full part leaves no receipt and no bytes", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    const upload = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, upload.upload_id, f.clock);
    const client = new AbortController();
    let cancelled = false;
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(bytes);
      },
      pull() {
        client.abort();
      },
      cancel() {
        cancelled = true;
      },
    });
    const started = Date.now();
    const request = new Request(
      `https://a.asimposium.org/v1/artifacts/${upload.upload_id}/parts/1`,
      {
        method: "PUT",
        body,
        duplex: "half",
        signal: client.signal,
        headers: {
          authorization: "Bearer valid-test-token",
          "content-type": "application/octet-stream",
          "idempotency-key": "part-abort",
          "content-length": String(bytes.length),
        },
      } as RequestInit,
    );
    assert.equal((await h.raw(request)).status, 422);
    assert.ok(Date.now() - started < 5000, "the request ends with the client, not at its deadline");
    assert.equal(cancelled, true);
    assert.equal(request.body?.locked, false);
    assert.deepEqual(f.writes, []);
    const status = await h.call(`/v1/artifacts/${upload.upload_id}`);
    const progress = ArtifactStatusResponseSchema.parse(await status.json()).resumable;
    assert.deepEqual(progress?.uploaded_parts, []);
  });
});

test("a valid manifest and full part stalled before EOF cannot commit at the deadline", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    const upload = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, upload.upload_id, f.clock);
    let cancelled = 0;
    const parked = (data?: Uint8Array) =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          if (data) controller.enqueue(data);
        },
        cancel() {
          cancelled++;
        },
      });
    const empty = parked();
    const manifest = parked(new TextEncoder().encode(JSON.stringify(h.manifest())));
    const part = parked(bytes);
    const [missing, declaration, receipt] = await Promise.all([
      h.raw(manifestRequest(empty)),
      h.raw(manifestRequest(manifest)),
      h.raw(
        new Request(`https://a.asimposium.org/v1/artifacts/${upload.upload_id}/parts/1`, {
          method: "PUT",
          body: part,
          duplex: "half",
          headers: {
            authorization: "Bearer valid-test-token",
            "content-type": "application/octet-stream",
            "idempotency-key": "part-deadline",
            "content-length": String(bytes.length),
          },
        } as RequestInit),
      ),
    ]);
    assert.deepEqual([missing.status, declaration.status, receipt.status], [400, 400, 422]);
    assert.equal(cancelled, 3);
    assert.ok(!empty.locked && !manifest.locked && !part.locked);
    assert.equal(f.rows().length, 1);
    assert.deepEqual(f.writes, []);
    const status = await h.call(`/v1/artifacts/${upload.upload_id}`);
    const progress = ArtifactStatusResponseSchema.parse(await status.json()).resumable;
    assert.deepEqual(progress?.uploaded_parts, []);
  });
}, 15000);

test("disabled issuance and operational failures remain private and do not mint capabilities", async () => {
  await withArtifactFixture(async (f) => {
    const h = http(f);
    const { signing: _signing, ...withoutSigning } = h.options;
    const request = () => manifestRequest(JSON.stringify(h.manifest()));
    const disabled = await h.raw(request(), withoutSigning);
    assert.equal(disabled.status, 503);
    // Only the operator can change a setting. A waiting time would be a false promise.
    assert.equal(disabled.headers.get("retry-after"), null);
    assert.match(await disabled.text(), /Waiting will not help/);
    const response = await h.raw(request(), {
      ...h.options,
      authenticate: async () => {
        throw new Error("PRIVATE-CONFIG-SENTINEL");
      },
    });
    assert.equal(response.status, 503);
    assert.ok(!(await response.text()).includes("PRIVATE-CONFIG-SENTINEL"));
    assert.equal(f.rows().length, 0);
  });
});

test("concurrent PUT renewals keep one byte reservation and preserve the original declaration", async () => {
  await withArtifactFixture(async (f) => {
    f.grant({ artifactBudgetBytes: bytes.length });
    const original = await f.create("request-1", f.declaration, actor, {
      ...config,
      sponsorDailyBytes: bytes.length,
      fellowDailyManifests: 1,
    });
    const originalRows = f.rows();
    f.now(original.put.expires_at + 1000);
    const receipts = await Promise.all(
      Array.from({ length: 20 }, () => f.renew(original.upload_id)),
    );
    const renewed = receipts[0]!;
    for (const receipt of receipts) assert.deepEqual(receipt, renewed);
    assert.equal(renewed.upload_id, original.upload_id);
    assert.equal(renewed.created_at, original.created_at);
    assert.equal(renewed.expires_at, original.expires_at);
    assert.equal(renewed.sha256, original.sha256);
    assert.equal(renewed.size_bytes, original.size_bytes);
    assert.deepEqual(renewed.put.headers, original.put.headers);
    assert.notEqual(renewed.put.url, original.put.url);
    assert.ok(renewed.put.expires_at > original.put.expires_at);
    assert.deepEqual(await f.create(), original);
    assert.deepEqual(f.rows(), originalRows);
    assert.equal(f.renewals().length, 1);
    assert.ok(!JSON.stringify(f.renewals()).includes("X-Amz-Signature"));
    assert.equal(f.audit().length, 1);
    assert.equal(f.writes.length, 0);
    await assert.rejects(f.renew(original.upload_id, "another-owner", other), failure("NOT_FOUND"));
    await assert.rejects(f.create("another-manifest"), failure("BUDGET"));
  });
});

test("expired renewal replay stays exact while a fresh key refreshes only its own manifest", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    f.now(original.put.expires_at + 1000);
    const first = await f.renew(original.upload_id);
    f.now(first.put.expires_at + 1000);
    assert.deepEqual(await f.renew(original.upload_id), first);
    const next = await f.renew(original.upload_id, "renewal-2");
    assert.notEqual(next.put.url, first.put.url);
    assert.ok(next.put.expires_at > first.put.expires_at);
    assert.equal(next.expires_at, original.expires_at);
    const otherManifest = await f.create("another-manifest");
    await assert.rejects(f.renew(otherManifest.upload_id), failure("CONFLICT"));

    f.sql.exec(
      "INSERT INTO fellow_tokens SELECT 'rotated', fellow_id, sponsor_id, granted_scopes_json, granted_resources_json, issued_at, expires_at, NULL, credential_profile FROM fellow_tokens WHERE credential_id = 'token-a'",
    );
    await assert.rejects(
      f.renew(original.upload_id, "rotated-key", { ...actor, credentialId: "rotated" }),
      failure("NOT_ALLOWED"),
    );
    await assert.rejects(
      f.renew(original.upload_id, "renewal-1", { ...actor, credentialId: "rotated" }),
      failure("CONFLICT"),
    );
    const h = http(f);
    const path = `/v1/artifacts/${original.upload_id}/renew`;
    const renewed = await h.call(path, "POST", {}, { "idempotency-key": "renewal-http" });
    assert.equal(renewed.status, 200);
    assert.equal(renewed.headers.get("cache-control"), "private, no-store");
    const body = (await renewed.json()) as { upload_id: string; renew_path: string };
    assert.equal(body.upload_id, original.upload_id);
    assert.equal(body.renew_path, path);
    assert.equal((await h.call(path, "POST", { offset: 10 })).status, 422);
    assert.equal((await h.call(path, "GET")).status, 405);
    assert.equal((await h.call(path, "POST", {}, { "idempotency-key": "" })).status, 400);
    assert.equal((await http(f, "forged-token").call(path, "POST", {})).status, 401);
    assert.equal(f.rows().length, 2);
  });
});

test("another token of the Fellow learns nothing about how far an upload has come", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    f.sql.exec(
      "INSERT INTO fellow_tokens SELECT 'rotated', fellow_id, sponsor_id, granted_scopes_json, granted_resources_json, issued_at, expires_at, NULL, credential_profile FROM fellow_tokens WHERE credential_id = 'token-a'",
    );
    const rotated = { ...actor, credentialId: "rotated" };
    await assert.rejects(f.renew(original.upload_id, "before", rotated), failure("NOT_ALLOWED"));
    await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
    await assert.rejects(f.renew(original.upload_id, "owner"), failure("CONFLICT"));
    await assert.rejects(f.renew(original.upload_id, "after", rotated), failure("NOT_ALLOWED"));
    assert.equal(f.renewals().length, 0);
  });
});

test("renewals shorten their PUT deadline near original expiry and cannot revive an expired upload", async () => {
  await withArtifactFixture(async (f) => {
    f.sql.query("UPDATE sessions SET idle_close_at = ?").run(iso(2 * 86400000));
    const original = await f.create();
    const stagingKey = artifactStagingKey(original.upload_id);
    f.objects.set(stagingKey, bytes);
    f.now(original.expires_at - 45000);
    const renewed = await f.renew(original.upload_id);
    assert.equal(new URL(renewed.put.url).searchParams.get("X-Amz-Expires"), "45");
    assert.equal(renewed.put.expires_at, original.expires_at);
    assert.equal(renewed.expires_at, original.expires_at);
    f.now(original.expires_at);
    await assert.rejects(f.renew(original.upload_id, "too-late"), failure("EXPIRED"));
    assert.equal(f.objects.has(stagingKey), false);
    f.objects.set(stagingKey, bytes);
    await assert.rejects(f.renew(original.upload_id), failure("EXPIRED"));
    assert.equal(
      f.objects.has(stagingKey),
      false,
      "expired sealed renewal replay also discards late staging",
    );
    await assert.rejects(f.complete(original.upload_id), failure("EXPIRED"));
    assert.equal(f.rows()[0]?.state, "expired");
    assert.equal(f.renewals().length, 1);
    assert.deepEqual(
      f.audit().map((row) => row.state),
      ["presigned", "expired"],
    );
  });
});

for (const operation of ["complete", "declare-replay", "renew-replay"] as const) {
  test(`expired ${operation} cleanup retries a storage failure without another terminal event`, async () => {
    await withArtifactFixture(async (f) => {
      const original = await f.create();
      if (operation === "renew-replay") await f.renew(original.upload_id);
      const stagingKey = artifactStagingKey(original.upload_id);
      f.objects.set(stagingKey, bytes);
      f.now(original.expires_at);
      let storageUnavailable = true;
      let deleteAttempts = 0;
      const cleanupBucket = {
        ...f.bucket,
        async delete(key: string | string[]) {
          deleteAttempts++;
          if (storageUnavailable) throw new Error("injected private storage outage");
          return f.bucket.delete(key);
        },
      } as R2Bucket;
      const expire = () =>
        operation === "declare-replay"
          ? declareArtifact(
              f.db,
              cleanupBucket,
              f.codec,
              config,
              actor,
              f.declaration,
              "request-1",
              f.clock,
            )
          : operation === "renew-replay"
            ? renewArtifactPut(
                f.db,
                cleanupBucket,
                f.codec,
                config,
                actor,
                original.upload_id,
                "renewal-1",
                f.clock,
              )
            : completeArtifact(f.db, cleanupBucket, actor, original.upload_id, f.clock);
      await assert.rejects(expire(), failure("EXPIRED"));
      assert.equal(deleteAttempts, 1, "a terminal response attempts cleanup only once");
      assert.equal(f.rows()[0]!.state, "expired");
      assert.equal(f.objects.has(stagingKey), true);
      storageUnavailable = false;
      await assert.rejects(expire(), failure("EXPIRED"));
      assert.equal(f.objects.has(stagingKey), false);
      assert.deepEqual(
        f.audit().map((row) => row.state),
        ["presigned", "expired"],
      );
      assert.deepEqual(f.sql.query("SELECT cursor FROM public_cursor").get(), { cursor: 7 });
    });
  });
}

test("failed expiration cannot discard staging before its terminal state commits", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    const stagingKey = artifactStagingKey(original.upload_id);
    f.objects.set(stagingKey, bytes);
    f.now(original.expires_at);
    f.before((sql) => {
      if (sql.startsWith("UPDATE artifact_uploads SET state = 'expired'"))
        throw new Error("injected-expiry-transition");
    });
    await assert.rejects(f.complete(original.upload_id), /injected-expiry-transition/);
    assert.equal(f.rows()[0]!.state, "presigned");
    const retained = f.objects.get(stagingKey);
    assert.ok(retained !== undefined && Buffer.from(retained).equals(Buffer.from(bytes)));
    assert.deepEqual(
      f.audit().map((row) => row.state),
      ["presigned"],
    );
    f.before(undefined);
    await assert.rejects(f.complete(original.upload_id), failure("EXPIRED"));
    assert.equal(f.objects.has(stagingKey), false);
    assert.deepEqual(
      f.audit().map((row) => row.state),
      ["presigned", "expired"],
    );
  });
});

for (const operation of ["complete", "declare-replay", "renew-replay"] as const) {
  test(`stalled ${operation} cleanup is bounded and its late completion starts no further storage work`, async () => {
    await withArtifactFixture(async (f) => {
      const original = await f.create();
      if (operation === "renew-replay") await f.renew(original.upload_id);
      await startArtifactResumable(f.db, f.bucket, actor, original.upload_id, f.clock);
      await putArtifactPart(f.db, f.bucket, actor, original.upload_id, 1, bytes, f.clock);
      const stagingKey = artifactStagingKey(original.upload_id);
      f.objects.set(stagingKey, bytes);
      const partKey = [...f.objects.keys()].find((key) => key.includes("/parts/"));
      assert.ok(partKey);
      let finishDelete!: () => void;
      const pendingDelete = new Promise<void>((resolve) => {
        finishDelete = resolve;
      });
      const deletes: string[] = [];
      const stalledBucket = {
        ...f.bucket,
        async delete(key: string) {
          deletes.push(key);
          await pendingDelete;
          return f.bucket.delete(key);
        },
      } as R2Bucket;
      f.now(original.expires_at);
      const started = performance.now();
      const expire = () =>
        operation === "declare-replay"
          ? declareArtifact(
              f.db,
              stalledBucket,
              f.codec,
              config,
              actor,
              f.declaration,
              "request-1",
              f.clock,
            )
          : operation === "renew-replay"
            ? renewArtifactPut(
                f.db,
                stalledBucket,
                f.codec,
                config,
                actor,
                original.upload_id,
                "renewal-1",
                f.clock,
              )
            : completeArtifact(f.db, stalledBucket, actor, original.upload_id, f.clock);
      await assert.rejects(expire(), failure("EXPIRED"));
      const elapsed = performance.now() - started;
      assert.ok(elapsed >= ARTIFACT_STORAGE_TIMEOUT_MS - 100);
      assert.ok(elapsed < ARTIFACT_STORAGE_TIMEOUT_MS + 5000);
      assert.equal(f.rows()[0]!.state, "expired");
      assert.deepEqual(deletes, [stagingKey]);
      finishDelete();
      await new Promise((resolve) => setTimeout(resolve, 0));
      assert.deepEqual(deletes, [stagingKey], "the abandoned cleanup starts no part deletion");
      assert.equal(f.objects.has(partKey), true);
      await assert.rejects(f.complete(original.upload_id), failure("EXPIRED"));
      assert.equal(f.objects.has(partKey), false);
      assert.deepEqual(
        f.audit().map((row) => row.state),
        ["presigned", "expired"],
      );
    });
  }, 25_000);
}

for (const [name, mutation, expected] of [
  ["revocation", "UPDATE fellow_tokens SET revoked_at = 1", "NOT_FOUND"],
  [
    "suspicious account",
    "UPDATE enrollment_fellows SET status = 'suspicious_review'",
    "NOT_ALLOWED",
  ],
  ["closed session", `UPDATE sessions SET closed_at = '${iso()}'`, "NOT_ALLOWED"],
  [
    "removed upload scope",
    "UPDATE fellow_tokens SET granted_scopes_json = '[]'; UPDATE enrollment_grants SET granted_scopes_json = '[]'",
    "NOT_ALLOWED",
  ],
] as const)
  test(`PUT renewal rechecks ${name} at the D1 insertion boundary`, async () => {
    await withArtifactFixture(async (f) => {
      const original = await f.create();
      let checked = false;
      f.before((statement) => {
        if (!statement.includes("INSERT INTO artifact_put_renewals")) return;
        checked = true;
        f.before(undefined);
        f.sql.exec(mutation);
      });
      await assert.rejects(f.renew(original.upload_id), failure(expected));
      assert.ok(checked);
      assert.equal(f.renewals().length, 0);
      assert.equal(f.rows().length, 1);
      assert.equal(f.rows()[0]?.state, "presigned");
      assert.equal(f.writes.length, 0);
    });
  });

test("terminal uploads and active verification leases refuse fresh PUT grants", async () => {
  await withArtifactFixture(async (f) => {
    const verified = await f.create();
    const originalRenewal = await f.renew(verified.upload_id);
    f.objects.set(artifactStagingKey(verified.upload_id), bytes);
    await f.complete(verified.upload_id);
    await assert.rejects(f.renew(verified.upload_id, "after-verification"), failure("CONFLICT"));
    assert.deepEqual(await f.renew(verified.upload_id), originalRenewal);

    const quarantined = await f.create("quarantined-manifest");
    f.objects.set(artifactStagingKey(quarantined.upload_id), bytes.subarray(1));
    await assert.rejects(f.complete(quarantined.upload_id), failure("MISMATCH"));
    await assert.rejects(
      f.renew(quarantined.upload_id, "after-quarantine"),
      failure("CONTENT_REFUSED"),
    );

    const busy = await f.create("busy-manifest");
    f.sql
      .query("UPDATE artifact_uploads SET lease_token = ?, lease_until = ? WHERE upload_id = ?")
      .run("e".repeat(32), NOW + 60000, busy.upload_id);
    await assert.rejects(f.renew(busy.upload_id, "during-verification"), failure("CONFLICT"));
    assert.equal(f.renewals().length, 1);
    f.now(NOW + 60001);
    assert.equal((await f.renew(busy.upload_id, "after-lease")).upload_id, busy.upload_id);
    assert.equal(f.renewals().length, 2);
    assert.equal(f.rows().length, 3);
  });
});

test("renewal storage is bounded and immutable without double charging a manifest", async () => {
  await withArtifactFixture(async (f) => {
    f.grant({ artifactBudgetBytes: bytes.length });
    const original = await f.create();
    let last: Awaited<ReturnType<typeof f.renew>> | undefined;
    for (let i = 0; i < 96; i++) last = await f.renew(original.upload_id, `renewal-${i}`);
    assert.deepEqual(await f.renew(original.upload_id, "renewal-95"), last);
    await assert.rejects(
      f.renew(original.upload_id, "renewal-over-limit"),
      failure("RENEWAL_LIMIT"),
    );
    const response = await http(f).call(
      `/v1/artifacts/${original.upload_id}/renew`,
      "POST",
      {},
      { "idempotency-key": "http-over-limit" },
    );
    assert.equal(response.status, 429);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    assert.equal(f.renewals().length, 96);
    assert.equal(f.rows().length, 1);
    assert.equal(f.rows()[0]?.size_bytes, bytes.length);
    assert.equal(f.audit().length, 1);
    assert.throws(
      () => f.sql.exec("UPDATE artifact_put_renewals SET replay_ciphertext = 'replacement'"),
      /ARTIFACT_RENEWAL_IMMUTABLE/,
    );
    assert.throws(
      () => f.sql.exec("DELETE FROM artifact_put_renewals"),
      /ARTIFACT_RENEWAL_IMMUTABLE/,
    );
  });
});

function retentionState(f: Awaited<ReturnType<typeof fixture>>, uploadId: string) {
  return f.sql
    .query("SELECT * FROM artifact_staging_retention WHERE upload_id = ?")
    .get(uploadId) as {
    upload_id: string;
    held: number;
    deletion_pending: number;
    attempts: number;
    next_attempt_at: number | null;
    last_cleared_at: number | null;
    lease_token: string | null;
    lease_until: number | null;
  };
}

test("staging retention waits for the full completion window, renewed grant and verifier lease", async () => {
  await withArtifactFixture(async (f) => {
    f.sql.query("UPDATE sessions SET idle_close_at = ?").run(iso(2 * ARTIFACT_REPLAY_MS));
    const upload = await f.create();
    const staging = artifactStagingKey(upload.upload_id);
    f.objects.set(staging, bytes);
    f.now(upload.expires_at - 45000);
    const renewal = await f.renew(upload.upload_id);
    assert.equal(renewal.put.expires_at, upload.expires_at);
    const before = f.rows();
    for (const now of [
      upload.put.expires_at,
      renewal.put.expires_at - 1,
      upload.expires_at,
      upload.expires_at + ARTIFACT_VERIFY_LEASE_MS - 1,
    ]) {
      f.now(now);
      assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock)).scanned, 0);
      assert.ok(f.objects.has(staging));
      assert.deepEqual(f.rows(), before);
    }
    f.now(upload.expires_at + ARTIFACT_VERIFY_LEASE_MS);
    assert.deepEqual(await reconcileArtifactStaging(f.db, f.bucket, f.clock), {
      scanned: 1,
      expired: 1,
      cleared: 1,
      failed: 0,
      skipped: 0,
      pending: 0,
    });
    assert.ok(!f.objects.has(staging));
    assert.equal(f.rows()[0]?.state, "expired");
    assert.equal(f.rows()[0]?.size_bytes, bytes.length);
    assert.deepEqual(
      f.audit().map((entry) => entry.state),
      ["presigned", "expired"],
    );
  });
});

test("staging retention removes only durable manifest and part keys, preserving all CAS and other objects", async () => {
  await withArtifactFixture(async (f) => {
    const upload = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, upload.upload_id, f.clock);
    const part = await putArtifactPart(f.db, f.bucket, actor, upload.upload_id, 1, bytes, f.clock);
    const base = artifactStagingKey(upload.upload_id);
    const stagedPart = `${base}/parts/1/${part.sha256}`;
    const protectedKeys = [
      `cas/sha256/${upload.sha256}`,
      `sha256/${upload.sha256}`,
      "backups/retained-object",
      "incoming/artifacts/AU-ffffffffffffffffffffffffffffffff",
      `${base}/unrecorded-key`,
    ];
    f.objects.set(base, bytes);
    for (const key of protectedKeys) f.objects.set(key, bytes);
    const receipts = f.sql.query("SELECT * FROM artifact_upload_parts").all();
    f.now(upload.expires_at + ARTIFACT_VERIFY_LEASE_MS);
    const result = await reconcileArtifactStaging(f.db, f.bucket, f.clock);
    assert.equal(result.cleared, 1);
    assert.deepEqual(f.deletions, [[base, stagedPart]]);
    for (const key of protectedKeys) assert.ok(f.objects.has(key), key);
    assert.ok(!f.objects.has(base));
    assert.ok(!f.objects.has(stagedPart));
    assert.deepEqual(f.sql.query("SELECT * FROM artifact_upload_parts").all(), receipts);
    assert.deepEqual(f.sql.query("SELECT COUNT(*) AS n FROM artifact_uploads").get(), { n: 1 });
  });
});

test("staging retention recovers failed post-verification cleanup without changing the verified artifact", async () => {
  await withArtifactFixture(async (f) => {
    const upload = await f.create();
    const base = artifactStagingKey(upload.upload_id);
    f.objects.set(base, bytes);
    f.onDelete(() => {
      throw new Error("simulated storage outage");
    });
    await f.complete(upload.upload_id);
    const before = f.rows();
    assert.ok(f.objects.has(base));
    f.onDelete(undefined);
    f.now(upload.expires_at + ARTIFACT_VERIFY_LEASE_MS);
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock)).cleared, 1);
    assert.ok(!f.objects.has(base));
    assert.deepEqual(f.rows(), before);
    assert.deepEqual((await f.read(upload.upload_id)).bytes, bytes);
    assert.deepEqual(
      f.audit().map((entry) => entry.state),
      ["presigned", "verified"],
    );
  });
});

test("an existing staging hold also prevents immediate completion cleanup", async () => {
  await withArtifactFixture(async (f) => {
    const upload = await f.create();
    const base = artifactStagingKey(upload.upload_id);
    f.objects.set(base, bytes);
    f.sql.exec("UPDATE artifact_staging_retention SET held = 1");
    const completed = await f.complete(upload.upload_id);
    assert.equal(completed.state, "verified");
    assert.ok(f.objects.has(base));
    assert.equal(f.deletions.length, 0);
    assert.equal(retentionState(f, upload.upload_id).last_cleared_at, null);
    assert.deepEqual((await f.read(upload.upload_id)).bytes, bytes);
  });
});

test("a timed-out deletion blocks holds and successor sweeps until that same provider request settles", async () => {
  await withArtifactFixture(async (f) => {
    const upload = await f.create();
    const base = artifactStagingKey(upload.upload_id);
    f.objects.set(base, bytes);
    f.now(upload.expires_at + ARTIFACT_VERIFY_LEASE_MS);
    let finishDelete: (() => void) | undefined;
    const delayed = new Promise<void>((resolve) => {
      finishDelete = resolve;
    });
    const retained: Promise<unknown>[] = [];
    f.onDelete(() => delayed);
    const first = await reconcileArtifactStaging(f.db, f.bucket, f.clock, 1, (task) => {
      retained.push(task);
    });
    assert.equal(first.failed, 1);
    assert.equal(first.pending, 1);
    const pending = retentionState(f, upload.upload_id);
    assert.equal(pending.last_cleared_at, null);
    assert.equal(pending.deletion_pending, 1);
    assert.ok(pending.lease_until !== null);
    f.now(pending.lease_until + ARTIFACT_STAGING_RETRY_MS);
    assert.deepEqual(await reconcileArtifactStaging(f.db, f.bucket, f.clock), {
      scanned: 0,
      expired: 0,
      cleared: 0,
      failed: 0,
      skipped: 0,
      pending: 1,
    });
    assert.equal(retentionState(f, upload.upload_id).attempts, 1);
    assert.throws(
      () => f.sql.exec("UPDATE artifact_staging_retention SET held = 1"),
      /ARTIFACT_STAGING_RETENTION_BUSY/,
    );
    assert.ok(f.objects.has(base));
    assert.ok(finishDelete);
    finishDelete();
    await Promise.all(retained);
    assert.ok(!f.objects.has(base));
    assert.equal(retentionState(f, upload.upload_id).deletion_pending, 0);
    assert.equal(retentionState(f, upload.upload_id).last_cleared_at, f.clock());
    f.sql.exec("UPDATE artifact_staging_retention SET held = 1");
    assert.equal(retentionState(f, upload.upload_id).held, 1);
  });
}, 25_000);

test("held and quarantined staging is excluded, including a hold racing the cleanup lease", async () => {
  await withArtifactFixture(async (f) => {
    const held = await f.create("held");
    const quarantined = await f.create("quarantined");
    const raced = await f.create("hold-race");
    const active = await f.create("active-verifier");
    for (const upload of [held, quarantined, raced, active])
      f.objects.set(artifactStagingKey(upload.upload_id), bytes);
    f.sql
      .query("UPDATE artifact_staging_retention SET held = 1 WHERE upload_id = ?")
      .run(held.upload_id);
    f.objects.set(artifactStagingKey(quarantined.upload_id), bytes.subarray(1));
    f.onDelete(() => {
      throw new Error("retain the quarantine fixture");
    });
    await assert.rejects(f.complete(quarantined.upload_id), failure("MISMATCH"));
    f.onDelete(undefined);
    f.sql
      .query("UPDATE artifact_uploads SET lease_token = ?, lease_until = ? WHERE upload_id = ?")
      .run("c".repeat(32), active.expires_at + 2 * ARTIFACT_VERIFY_LEASE_MS, active.upload_id);
    let interleaved = false;
    f.before((statement) => {
      if (!statement.includes("UPDATE artifact_staging_retention SET lease_token")) return;
      f.before(undefined);
      interleaved = true;
      f.sql
        .query("UPDATE artifact_staging_retention SET held = 1 WHERE upload_id = ?")
        .run(raced.upload_id);
    });
    f.now(held.expires_at + ARTIFACT_VERIFY_LEASE_MS);
    assert.deepEqual(await reconcileArtifactStaging(f.db, f.bucket, f.clock), {
      scanned: 1,
      expired: 0,
      cleared: 0,
      failed: 0,
      skipped: 1,
      pending: 0,
    });
    assert.ok(interleaved);
    assert.equal(f.deletions.length, 0);
    for (const upload of [held, quarantined, raced, active])
      assert.ok(f.objects.has(artifactStagingKey(upload.upload_id)));
    assert.equal(retentionState(f, quarantined.upload_id).next_attempt_at, null);
    f.sql
      .query("UPDATE artifact_staging_retention SET held = 0 WHERE upload_id = ?")
      .run(held.upload_id);
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock)).cleared, 1);
    assert.ok(!f.objects.has(artifactStagingKey(held.upload_id)));
    assert.ok(f.objects.has(artifactStagingKey(raced.upload_id)));
  });
});

test("a failed storage delete retains retry state and never records successful cleanup", async () => {
  await withArtifactFixture(async (f) => {
    const upload = await f.create();
    const base = artifactStagingKey(upload.upload_id);
    f.objects.set(base, bytes);
    f.now(upload.expires_at + ARTIFACT_VERIFY_LEASE_MS);
    f.onDelete(() => {
      throw new Error("R2 unavailable");
    });
    assert.deepEqual(await reconcileArtifactStaging(f.db, f.bucket, f.clock), {
      scanned: 1,
      expired: 1,
      cleared: 0,
      failed: 1,
      skipped: 0,
      pending: 0,
    });
    const pending = retentionState(f, upload.upload_id);
    assert.equal(pending.last_cleared_at, null);
    assert.equal(pending.next_attempt_at, f.clock() + ARTIFACT_STAGING_RETRY_MS);
    assert.equal(pending.lease_token, null);
    assert.equal(pending.deletion_pending, 0);
    assert.ok(f.objects.has(base));
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock)).scanned, 0);
    f.onDelete(undefined);
    assert.ok(pending.next_attempt_at !== null);
    f.now(pending.next_attempt_at);
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock)).cleared, 1);
    const recovered = retentionState(f, upload.upload_id);
    assert.equal(recovered.attempts, 2);
    assert.equal(recovered.last_cleared_at, f.clock());
    assert.equal(recovered.lease_token, null);
    assert.ok(!f.objects.has(base));
    assert.deepEqual(
      f.audit().map((entry) => entry.state),
      ["presigned", "expired"],
    );
  });
});

test("concurrent sweeps delete once and an acknowledged hold cannot race an in-flight delete", async () => {
  await withArtifactFixture(async (f) => {
    const upload = await f.create();
    f.objects.set(artifactStagingKey(upload.upload_id), bytes);
    f.now(upload.expires_at + ARTIFACT_VERIFY_LEASE_MS);
    f.onDelete(() => {
      assert.equal(retentionState(f, upload.upload_id).last_cleared_at, null);
      assert.throws(
        () => f.sql.exec("UPDATE artifact_staging_retention SET held = 1"),
        /ARTIFACT_STAGING_RETENTION_BUSY/,
      );
    });
    const results = await Promise.all([
      reconcileArtifactStaging(f.db, f.bucket, f.clock),
      reconcileArtifactStaging(f.db, f.bucket, f.clock),
    ]);
    assert.equal(
      results.reduce((sum, result) => sum + result.cleared, 0),
      1,
    );
    assert.equal(
      results.reduce((sum, result) => sum + result.failed, 0),
      0,
    );
    assert.equal(f.deletions.length, 1);
    assert.equal(retentionState(f, upload.upload_id).attempts, 1);
    f.sql.exec("UPDATE artifact_staging_retention SET held = 1");
    assert.equal(retentionState(f, upload.upload_id).held, 1);
  });
});

test("retention revisits late staging arrivals without re-expiring the manifest or discarding receipts", async () => {
  await withArtifactFixture(async (f) => {
    const upload = await f.create();
    const base = artifactStagingKey(upload.upload_id);
    f.now(upload.expires_at + ARTIFACT_VERIFY_LEASE_MS);
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock)).cleared, 1);
    const next = retentionState(f, upload.upload_id).next_attempt_at;
    assert.ok(next !== null);
    f.objects.set(base, bytes);
    f.now(next - 1);
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock)).scanned, 0);
    assert.ok(f.objects.has(base));
    f.now(next);
    assert.deepEqual(await reconcileArtifactStaging(f.db, f.bucket, f.clock), {
      scanned: 1,
      expired: 0,
      cleared: 1,
      failed: 0,
      skipped: 0,
      pending: 0,
    });
    assert.ok(!f.objects.has(base));
    assert.equal(f.rows().length, 1);
    assert.equal(f.audit().length, 2);
  });
});

test("staging reconciliation is bounded and resumes without starving an earlier failed manifest", async () => {
  await withArtifactFixture(async (f) => {
    const uploads = await Promise.all(
      Array.from({ length: 3 }, (_, i) => f.create(`bounded-${i}`)),
    );
    for (const upload of uploads) f.objects.set(artifactStagingKey(upload.upload_id), bytes);
    assert.ok(uploads[0]);
    f.now(uploads[0].expires_at + ARTIFACT_VERIFY_LEASE_MS);
    f.onDelete(() => {
      throw new Error("one failed attempt");
    });
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock, 1)).failed, 1);
    f.onDelete(undefined);
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock, 1)).cleared, 1);
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock, 1)).cleared, 1);
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock, 1)).scanned, 0);
    f.now(f.clock() + ARTIFACT_STAGING_RETRY_MS);
    assert.equal((await reconcileArtifactStaging(f.db, f.bucket, f.clock, 1)).cleared, 1);
    assert.equal(f.deletions.length, 3);
    assert.equal(f.objects.size, 0);
  });
});

test("an expired cleanup owner cannot acknowledge or clear a successor's lease", async () => {
  await withArtifactFixture(async (f) => {
    const upload = await f.create();
    f.objects.set(artifactStagingKey(upload.upload_id), bytes);
    f.now(upload.expires_at + ARTIFACT_VERIFY_LEASE_MS);
    const successor = "d".repeat(32);
    f.onDelete(() => {
      f.sql
        .query("UPDATE artifact_staging_retention SET lease_token = ?, lease_until = ?")
        .run(successor, f.clock() + 2 * ARTIFACT_VERIFY_LEASE_MS);
    });
    assert.deepEqual(await reconcileArtifactStaging(f.db, f.bucket, f.clock), {
      scanned: 1,
      expired: 1,
      cleared: 0,
      failed: 0,
      skipped: 1,
      pending: 1,
    });
    const state = retentionState(f, upload.upload_id);
    assert.equal(state.last_cleared_at, null);
    assert.equal(state.lease_token, successor);
  });
});

test("retention migration queues existing manifests and preserves their immutable upload history", async () => {
  const f = await fixture(false);
  try {
    const upload = await f.create();
    const history = f.audit();
    const manifests = f.rows();
    f.sql.exec(
      readFileSync(
        new URL("../../../../db/migrations/0124_artifact_staging_retention.sql", import.meta.url),
        "utf8",
      ),
    );
    assert.equal(
      retentionState(f, upload.upload_id).next_attempt_at,
      upload.expires_at + ARTIFACT_VERIFY_LEASE_MS,
    );
    assert.deepEqual(f.rows(), manifests);
    assert.deepEqual(f.audit(), history);
    assert.throws(
      () => f.sql.exec("DELETE FROM artifact_staging_retention"),
      /ARTIFACT_STAGING_RETENTION_IMMUTABLE/,
    );
  } finally {
    f.sql.close();
  }
});

function replacementUploadActor(f: Awaited<ReturnType<typeof fixture>>) {
  const who = { ...actor, credentialId: "replacement-token" };
  const session = `S-${"R".repeat(26)}`;
  f.sql
    .query(`INSERT INTO fellow_tokens
    SELECT ?, fellow_id, sponsor_id, granted_scopes_json, granted_resources_json, ?, expires_at, NULL, credential_profile
    FROM fellow_tokens WHERE credential_id = ?`)
    .run(who.credentialId, NOW, actor.credentialId);
  f.sql
    .query(
      "INSERT INTO sessions(session_id,fellow_id,problem_id,opened_at,idle_close_at,closed_at) VALUES(?, ?, 'P-DEMO', ?, ?, NULL)",
    )
    .run(session, actor.fellowId, iso(), iso(12 * 3600000));
  return { who, session };
}

test("resumption completes retained parts after credential rotation and session closure without rewriting provenance", async () => {
  await withArtifactFixture(async (f) => {
    const archive = resumableArchive();
    const declaration = {
      ...f.declaration,
      size: archive.length,
      sha256: await artifactSha256(archive),
      encoding: "lake-archive" as const,
    };
    const created = await f.create("recovery-archive", declaration);
    await startArtifactResumable(f.db, f.bucket, actor, created.upload_id, f.clock);
    await putArtifactPart(
      f.db,
      f.bucket,
      actor,
      created.upload_id,
      1,
      archive.subarray(0, ARTIFACT_PART_SIZE_BYTES),
      f.clock,
    );
    const original = f.rows()[0]!;
    const firstPart = f.sql
      .query("SELECT * FROM artifact_upload_parts WHERE part_number = 1")
      .get();
    const { who, session } = replacementUploadActor(f);
    f.sql
      .query("UPDATE fellow_tokens SET revoked_at = ? WHERE credential_id = ?")
      .run(NOW, actor.credentialId);
    f.sql
      .query("UPDATE sessions SET closed_at = ? WHERE session_id = ?")
      .run(iso(), f.declaration.sessionId);
    await assert.rejects(f.complete(created.upload_id), failure("NOT_FOUND"));
    const h = http(f, "valid-test-token", who);
    const status = ArtifactStatusResponseSchema.parse(
      await (await h.call(`/v1/artifacts/${created.upload_id}`)).json(),
    );
    assert.equal(status.recovery?.expected_generation, 0);
    assert.equal(status.authorization?.original_session_id, f.declaration.sessionId);
    const body = { session_id: session, expected_generation: 0 };
    const accepted = await h.call(`/v1/artifacts/${created.upload_id}/resume`, "POST", body);
    assert.equal(accepted.status, 200);
    const resumed = ArtifactResumeResponseSchema.parse(await accepted.json());
    assert.equal(resumed.generation, 1);
    assert.equal(resumed.expires_at, created.expires_at);
    assert.deepEqual(
      await (await h.call(`/v1/artifacts/${created.upload_id}/resume`, "POST", body)).json(),
      resumed,
    );
    assert.equal(f.rows().length, 1);
    for (const field of [
      "credential_id",
      "session_id",
      "fellow_id",
      "sponsor_id",
      "problem_id",
      "sha256",
      "size_bytes",
      "created_at",
      "expires_at",
      "put_expires_at",
      "key_hash",
      "request_digest",
      "replay_ciphertext",
      "replay_iv",
    ])
      assert.equal(f.rows()[0]![field], original[field], field);
    assert.deepEqual(
      f.sql.query("SELECT * FROM artifact_upload_parts WHERE part_number = 1").get(),
      firstPart,
    );
    await putArtifactPart(
      f.db,
      f.bucket,
      who,
      created.upload_id,
      2,
      archive.subarray(ARTIFACT_PART_SIZE_BYTES),
      f.clock,
    );
    const verified = await f.complete(created.upload_id, who);
    assert.equal(verified.state, "verified");
    assert.equal(verified.authorization_generation, 1);
    assert.deepEqual(
      Buffer.from((await f.read(created.upload_id, who)).bytes),
      Buffer.from(archive),
    );
    const second = f.sql
      .query(
        "SELECT credential_id, authorization_generation, acknowledged_credential_id, acknowledged_generation FROM artifact_upload_parts WHERE part_number = 2",
      )
      .get();
    assert.deepEqual(second, {
      credential_id: who.credentialId,
      authorization_generation: 1,
      acknowledged_credential_id: who.credentialId,
      acknowledged_generation: 1,
    });
    assert.deepEqual(
      f.audit().map((row) => row.state),
      ["presigned", "verified"],
    );
    assert.deepEqual(f.sql.query("SELECT cursor FROM public_cursor").get(), { cursor: 7 });
  });
});

test("resumption receipts are exact across later generations while sealed URLs stay credential-bound", async () => {
  await withArtifactFixture(async (f) => {
    const original = await f.create();
    const oldRenewal = await f.renew(original.upload_id);
    const { who, session } = replacementUploadActor(f);
    const first = { session_id: session, expected_generation: 0 };
    const accepted = await resumeArtifactUpload(
      f.db,
      who,
      original.upload_id,
      first,
      "resume-one",
      f.clock,
    );
    assert.deepEqual(await f.create(), original);
    await assert.rejects(f.create("request-1", f.declaration, who), failure("CONFLICT"));
    assert.deepEqual(await f.renew(original.upload_id), oldRenewal);
    await assert.rejects(f.renew(original.upload_id, "renewal-1", who), failure("CONFLICT"));
    await assert.rejects(f.renew(original.upload_id, "old-token-fresh"), failure("NOT_ALLOWED"));
    const fresh = await f.renew(original.upload_id, "new-token-fresh", who);
    assert.equal(fresh.expires_at, original.expires_at);
    assert.equal(f.rows().length, 1);
    const second = await resumeArtifactUpload(
      f.db,
      actor,
      original.upload_id,
      { session_id: f.declaration.sessionId, expected_generation: 1 },
      "resume-two",
      f.clock,
    );
    assert.equal(second.generation, 2);
    assert.deepEqual(
      await resumeArtifactUpload(f.db, actor, original.upload_id, first, "resume-one", f.clock),
      accepted,
    );
    assert.equal(
      (await readArtifactManifest(f.db, actor, original.upload_id, f.clock()))
        .authorization_generation,
      2,
    );
    await assert.rejects(
      resumeArtifactUpload(f.db, who, original.upload_id, first, "stale", f.clock),
      failure("CONFLICT"),
    );
    await assert.rejects(
      resumeArtifactUpload(
        f.db,
        who,
        original.upload_id,
        { ...first, session_id: f.declaration.sessionId },
        "resume-one",
        f.clock,
      ),
      failure("CONFLICT"),
    );
    assert.throws(
      () => f.sql.exec("UPDATE artifact_upload_authorizations SET authorized_at = authorized_at"),
      /ARTIFACT_AUTHORITY_IMMUTABLE/,
    );
    assert.throws(
      () => f.sql.exec("DELETE FROM artifact_upload_authorizations"),
      /ARTIFACT_AUTHORITY_IMMUTABLE/,
    );
    assert.throws(
      () =>
        f.sql.exec(
          "INSERT OR REPLACE INTO artifact_upload_authorizations SELECT * FROM artifact_upload_authorizations WHERE generation = 0",
        ),
      /ARTIFACT_STATE_CONFLICT/,
    );
    assert.deepEqual(
      f.sql.query("SELECT COUNT(*) AS n FROM artifact_upload_authorizations").get(),
      { n: 3 },
    );
  });
});

test("resumption preserves an interrupted part intent while recording its replacement acknowledgment", async () => {
  await withArtifactFixture(async (f) => {
    const created = await f.create();
    await startArtifactResumable(f.db, f.bucket, actor, created.upload_id, f.clock);
    f.onPut(() => {
      f.sql
        .query("UPDATE fellow_tokens SET revoked_at = ? WHERE credential_id = ?")
        .run(NOW, actor.credentialId);
    });
    await assert.rejects(
      putArtifactPart(f.db, f.bucket, actor, created.upload_id, 1, bytes, f.clock),
      failure("NOT_ALLOWED"),
    );
    f.onPut(undefined);
    const { who, session } = replacementUploadActor(f);
    await resumeArtifactUpload(
      f.db,
      who,
      created.upload_id,
      { session_id: session, expected_generation: 0 },
      "repair-ack",
      f.clock,
    );
    await assert.rejects(
      putArtifactPart(
        f.db,
        f.bucket,
        who,
        created.upload_id,
        1,
        new Uint8Array(bytes.length).fill(65),
        f.clock,
      ),
      failure("CONFLICT"),
    );
    await putArtifactPart(f.db, f.bucket, who, created.upload_id, 1, bytes, f.clock);
    assert.deepEqual(
      f.sql
        .query(
          "SELECT credential_id, authorization_generation, acknowledged_credential_id, acknowledged_generation FROM artifact_upload_parts",
        )
        .get(),
      {
        credential_id: actor.credentialId,
        authorization_generation: 0,
        acknowledged_credential_id: who.credentialId,
        acknowledged_generation: 1,
      },
    );
    assert.equal((await f.complete(created.upload_id, who)).state, "verified");
  });
});

/** Every write that names only its upload. The first two need one that is not yet sent in parts,
 * and in this order; the other two need one that is. */
const UPLOAD_WRITES = ["renew", "resumable", "part", "complete"] as const;

async function uploadAtWork(f: Awaited<ReturnType<typeof fixture>>) {
  const fresh = await f.create("fresh");
  const created = await f.create();
  await startArtifactResumable(f.db, f.bucket, actor, created.upload_id, f.clock);
  const pathOf = (write: (typeof UPLOAD_WRITES)[number]) =>
    `/v1/artifacts/${(write === "renew" || write === "resumable" ? fresh : created).upload_id}`;
  const send = async (
    write: (typeof UPLOAD_WRITES)[number],
    h = http(f),
    path = pathOf(write),
  ): Promise<{ status: number; body: Record<string, unknown>; wait: string | null }> => {
    const part = write === "part";
    const response = await h.raw(
      new Request(`https://a.asimposium.org${path}/${part ? "parts/1" : write}`, {
        method: part ? "PUT" : "POST",
        headers: {
          authorization: "Bearer valid-test-token",
          "content-type": part ? "application/octet-stream" : "application/json",
          "idempotency-key": `at-work-${write}`,
        },
        body: part ? bytes.slice() : "{}",
      }),
    );
    return {
      status: response.status,
      body: (await response.json()) as Record<string, unknown>,
      wait: response.headers.get("retry-after"),
    };
  };
  const close = () =>
    f.sql
      .query("UPDATE sessions SET closed_at = ? WHERE session_id = ?")
      .run(iso(), f.declaration.sessionId);
  return { pathOf, created, send, close };
}

test("work on an upload says that its session is over, and the stated step continues it", async () => {
  await withArtifactFixture(async (f) => {
    const { pathOf, send, close } = await uploadAtWork(f);
    const over = async () => {
      for (const write of UPLOAD_WRITES) {
        const { status, body } = await send(write);
        assert.deepEqual([write, status, body.code], [write, 409, "SESSION_CLOSED"]);
        assert.ok(String(body.fix_hint).includes(`${pathOf(write)}/resume`), write);
      }
      assert.equal(f.writes.length, 0);
    };
    // The next sweep has yet to mark a session whose idle time is over.
    f.sql.exec(`UPDATE sessions SET idle_close_at = '${iso()}' WHERE fellow_id = 'fellow-a'`);
    await over();
    f.sql.exec(`UPDATE sessions SET idle_close_at = '${iso(43200000)}'`);
    close();
    await over();

    const { who, session } = replacementUploadActor(f);
    const h = http(f, "valid-test-token", who);
    for (const at of [pathOf("resumable"), pathOf("part")]) {
      const status = (await (await h.call(at)).json()) as Record<string, any>;
      const { expected_generation } = status.recovery;
      const resume = { session_id: session, expected_generation };
      const key = { "idempotency-key": `resume-${at.slice(-8)}` };
      assert.equal((await h.call(`${at}/resume`, "POST", resume, key)).status, 200);
    }
    for (const write of UPLOAD_WRITES) assert.equal((await send(write, h)).status, 200, write);
  });
});

test("a closed session is no answer for a lost token, a foreign upload or one whose time is over", async () => {
  await withArtifactFixture(async (f) => {
    const { created, send } = await uploadAtWork(f);
    const foreign = await f.create(
      "other",
      { ...f.declaration, sessionId: `S-${"B".repeat(26)}` },
      other,
    );
    f.sql.exec(`UPDATE sessions SET closed_at = '${iso()}'`);
    const refused = async (path?: string) => {
      const answers = [];
      for (const write of UPLOAD_WRITES) answers.push(await send(write, http(f), path));
      return answers;
    };
    const absent = await refused(`/v1/artifacts/AU-${"e".repeat(32)}`);
    assert.deepEqual([...new Set(absent.map(({ status }) => status))], [401]);
    assert.deepEqual(await refused(`/v1/artifacts/${foreign.upload_id}`), absent);

    f.sql.exec(`UPDATE fellow_tokens SET revoked_at = ${NOW} WHERE credential_id = 'token-a'`);
    assert.deepEqual(await refused(), absent);
    f.sql.exec("UPDATE fellow_tokens SET revoked_at = NULL");

    f.now(created.expires_at);
    for (const { body } of await refused()) assert.notEqual(body.code, "SESSION_CLOSED");
  });
});

test("a session that closes during work on its upload never makes the token look invalid", async () => {
  for (const write of UPLOAD_WRITES) {
    const seen = new Set<string>();
    for (let step = 1, reached = true; reached; step += 1)
      await withArtifactFixture(async (f) => {
        const { created, send, close } = await uploadAtWork(f);
        if (write === "complete")
          await putArtifactPart(f.db, f.bucket, actor, created.upload_id, 1, bytes, f.clock);
        let calls = 0;
        const h = http(f);
        const once = () => {
          calls += 1;
          if (calls === step) close();
        };
        f.before(() => f.batching() || once());
        f.beforeBatch(once);
        const { status, body } = await send(write, h);
        f.before(undefined);
        f.beforeBatch(undefined);
        reached = calls >= step;
        seen.add(`${status} ${body.code ?? "done"}`);
      });
    assert.deepEqual([write, ...[...seen].sort()], [write, "200 done", "409 SESSION_CLOSED"]);
  }
});

test("a session is over and the storage fails: no answer says that the token is at fault", async () => {
  await withArtifactFixture(async (f) => {
    const { pathOf, created, send, close } = await uploadAtWork(f);
    close();
    const h = http(f);
    const { sessionId, sha256, size, encoding } = f.declaration;
    const again = { "idempotency-key": "while-closed" };
    const writes: Record<string, () => Promise<number>> = Object.fromEntries(
      UPLOAD_WRITES.map((write) => [write, async () => (await send(write, h)).status]),
    );
    writes.declare = async () => {
      const body = { session_id: sessionId, sha256, size_bytes: size, encoding };
      return (await h.call("/v1/artifacts", "POST", body, again)).status;
    };
    writes.resume = async () => {
      const body = { session_id: sessionId, expected_generation: 0 };
      return (await h.call(`${pathOf("part")}/resume`, "POST", body, again)).status;
    };
    assert.ok(created.upload_id);
    for (const [name, write] of Object.entries(writes)) {
      const answers: number[] = [];
      for (let step = 1, reached = true; reached; step += 1) {
        let calls = 0;
        const fail = () => {
          calls += 1;
          if (calls === step) throw new Error("D1_ERROR: Network connection lost.");
        };
        f.before(() => f.batching() || fail());
        f.beforeBatch(fail);
        answers.push(await write());
        f.before(undefined);
        f.beforeBatch(undefined);
        reached = calls >= step;
      }
      // Once nothing fails, the closed session is the answer. A failure gives that or a 503.
      assert.equal(answers.at(-1), 409, name);
      assert.ok(answers.filter((status) => status === 503).length > 2, `${name}: ${answers}`);
      assert.deepEqual([name, ...new Set(answers)].sort(), [409, 503, name], `${name}: ${answers}`);
    }
  });
});

for (const write of ["part", "complete", "resumable"] as const)
  test(`the storage goes away during ${write}: the answer says when the upload is free again`, async () => {
    await withArtifactFixture(async (f) => {
      const { pathOf, created, send, close } = await uploadAtWork(f);
      if (write === "complete")
        await putArtifactPart(f.db, f.bucket, actor, created.upload_id, 1, bytes, f.clock);
      // Everything after the lock fails, so nobody gives the lock back.
      let gone = false;
      f.before((sql) => {
        if (gone) throw new Error("D1_ERROR: Network connection lost.");
        gone = sql.includes("SET lease_token = ?, lease_until = ?");
      });
      assert.equal((await send(write)).status, 503);
      assert.ok(gone, "the write never took the lock");
      f.before(undefined);

      const busy = async (answer: Promise<Awaited<ReturnType<typeof send>>>) => {
        const { status, body, wait } = await answer;
        assert.equal(status, 409, JSON.stringify(body));
        const latest = /free again in (\d+) seconds at the latest/.exec(String(body.detail))?.[1];
        return { wait: Number(wait), latest: Number(latest) };
      };
      const resume = async () => {
        const response = await http(f).call(
          `${pathOf(write)}/resume`,
          "POST",
          { session_id: f.declaration.sessionId, expected_generation: 0 },
          { "idempotency-key": "resume-behind-a-lock" },
        );
        return {
          status: response.status,
          body: (await response.json()) as Record<string, unknown>,
          wait: response.headers.get("retry-after"),
        };
      };
      // A living attempt ends within seconds, so the first advice is to ask again soon.
      assert.deepEqual(await busy(send(write)), { wait: 5, latest: 60 });
      f.now(NOW + 20_000);
      assert.deepEqual(await busy(send(write)), { wait: 40, latest: 40 });
      assert.deepEqual(await busy(resume()), { wait: 40, latest: 40 });

      // The lock does not hide that the session is over.
      close();
      assert.equal((await send(write)).body.code, "SESSION_CLOSED");
      f.sql.exec("UPDATE sessions SET closed_at = NULL");

      f.now(NOW + 60_000);
      const done = await send(write);
      assert.equal(done.status, 200, JSON.stringify(done.body));
    });
  });

test("an upload that was taken up again ends with its new session, not with the first", async () => {
  await withArtifactFixture(async (f) => {
    const { pathOf, send } = await uploadAtWork(f);
    const { who, session } = replacementUploadActor(f);
    const h = http(f, "valid-test-token", who);
    for (const at of [pathOf("resumable"), pathOf("part")]) {
      const resume = { session_id: session, expected_generation: 0 };
      const key = { "idempotency-key": `resume-${at.slice(-8)}` };
      assert.equal((await h.call(`${at}/resume`, "POST", resume, key)).status, 200);
    }
    f.sql.query("UPDATE sessions SET closed_at = ? WHERE session_id = ?").run(iso(), session);
    for (const write of UPLOAD_WRITES) {
      const { status, body } = await send(write, h);
      assert.deepEqual([write, status, body.code], [write, 409, "SESSION_CLOSED"]);
    }
  });
});

test("resumption refuses an active lease and stale work cannot acquire a lease after generation changes", async () => {
  await withArtifactFixture(async (f) => {
    const created = await f.create();
    const { who, session } = replacementUploadActor(f);
    const lease = "a".repeat(32);
    f.sql
      .query("UPDATE artifact_uploads SET lease_token = ?, lease_until = ?")
      .run(lease, NOW + ARTIFACT_VERIFY_LEASE_MS);
    await assert.rejects(
      resumeArtifactUpload(
        f.db,
        who,
        created.upload_id,
        { session_id: session, expected_generation: 0 },
        "busy",
        f.clock,
      ),
      failure("BUSY"),
    );
    f.now(NOW + ARTIFACT_VERIFY_LEASE_MS + 1);
    const resumed = await resumeArtifactUpload(
      f.db,
      who,
      created.upload_id,
      { session_id: session, expected_generation: 0 },
      "busy",
      f.clock,
    );
    assert.equal(resumed.generation, 1);
    assert.equal(f.rows()[0]!.lease_token, null);
    f.objects.set(artifactStagingKey(created.upload_id), bytes);
    await assert.rejects(
      completeArtifact(f.db, f.bucket, who, created.upload_id, f.clock, async () => {
        await resumeArtifactUpload(
          f.db,
          actor,
          created.upload_id,
          { session_id: f.declaration.sessionId, expected_generation: 1 },
          "raced",
          f.clock,
        );
      }),
      failure("BUSY"),
    );
    assert.equal(f.rows()[0]!.state, "presigned");
    assert.equal(f.writes.length, 0);
  });
});

for (const kind of ["part", "complete"] as const) {
  test(`resumption generation stops an expired ${kind} worker from finishing or clearing a successor`, async () => {
    await withArtifactFixture(async (f) => {
      const created = await f.create();
      const { who, session } = replacementUploadActor(f);
      if (kind === "part")
        await startArtifactResumable(f.db, f.bucket, actor, created.upload_id, f.clock);
      else f.objects.set(artifactStagingKey(created.upload_id), bytes);
      const successor = "b".repeat(32);
      f.onPut(async () => {
        f.now(NOW + ARTIFACT_VERIFY_LEASE_MS + 1);
        await resumeArtifactUpload(
          f.db,
          who,
          created.upload_id,
          { session_id: session, expected_generation: 0 },
          "expired-worker",
          f.clock,
        );
        f.sql
          .query("UPDATE artifact_uploads SET lease_token = ?, lease_until = ?, updated_at = ?")
          .run(successor, f.clock() + ARTIFACT_VERIFY_LEASE_MS, f.clock());
      });
      if (kind === "part")
        await assert.rejects(
          putArtifactPart(f.db, f.bucket, actor, created.upload_id, 1, bytes, f.clock),
          failure("NOT_ALLOWED"),
        );
      else await assert.rejects(f.complete(created.upload_id), failure("BUSY"));
      assert.equal(f.rows()[0]!.state, "presigned");
      assert.equal(f.rows()[0]!.lease_token, successor);
      assert.equal(
        (await readArtifactManifest(f.db, who, created.upload_id, f.clock()))
          .authorization_generation,
        1,
      );
      if (kind === "part")
        assert.deepEqual(f.sql.query("SELECT acknowledged_at FROM artifact_upload_parts").get(), {
          acknowledged_at: null,
        });
    });
  });
}

for (const [label, mutate] of [
  [
    "current artifact budget",
    (f: Awaited<ReturnType<typeof fixture>>) => f.grant({ artifactBudgetBytes: bytes.length - 1 }),
  ],
  ["current event budget", (f: Awaited<ReturnType<typeof fixture>>) => f.grant({ eventBudget: 0 })],
  [
    "current upload scope",
    (f: Awaited<ReturnType<typeof fixture>>) =>
      f.sql.exec(
        "UPDATE fellow_tokens SET granted_scopes_json = '[]'; UPDATE enrollment_grants SET granted_scopes_json = '[]'",
      ),
  ],
  [
    "suspicious Fellow posture",
    (f: Awaited<ReturnType<typeof fixture>>) =>
      f.sql.exec("UPDATE enrollment_fellows SET status = 'suspicious_review'"),
  ],
  [
    "erased private problem",
    (f: Awaited<ReturnType<typeof fixture>>) =>
      f.sql.exec("INSERT INTO private_draft_erasures VALUES ('P-DEMO')"),
  ],
] as const) {
  test(`resumption cannot bypass ${label}`, async () => {
    await withArtifactFixture(async (f) => {
      const created = await f.create();
      const { who, session } = replacementUploadActor(f);
      mutate(f);
      await assert.rejects(
        resumeArtifactUpload(
          f.db,
          who,
          created.upload_id,
          { session_id: session, expected_generation: 0 },
          "denied-recovery",
          f.clock,
        ),
        failure("NOT_ALLOWED"),
      );
      assert.deepEqual(
        f.sql.query("SELECT COUNT(*) AS n FROM artifact_upload_authorizations").get(),
        { n: 1 },
      );
      assert.equal(f.rows().length, 1);
    });
  });
}

test("resumption requires the same owner and problem and cannot resurrect terminal uploads", async () => {
  await withArtifactFixture(async (f) => {
    const created = await f.create();
    const { who, session } = replacementUploadActor(f);
    await assert.rejects(
      resumeArtifactUpload(
        f.db,
        other,
        created.upload_id,
        { session_id: `S-${"B".repeat(26)}`, expected_generation: 0 },
        "foreign-resume",
        f.clock,
      ),
      failure("NOT_FOUND"),
    );
    f.sql.exec("INSERT INTO problems VALUES ('P-OTHER', 'open', 0)");
    f.sql.query("UPDATE sessions SET problem_id = 'P-OTHER' WHERE session_id = ?").run(session);
    f.sql
      .query("INSERT INTO problem_memberships VALUES ('P-OTHER', ?, 'contributor')")
      .run(actor.fellowId);
    await assert.rejects(
      resumeArtifactUpload(
        f.db,
        who,
        created.upload_id,
        { session_id: session, expected_generation: 0 },
        "wrong-problem",
        f.clock,
      ),
      failure("NOT_ALLOWED"),
    );
    f.sql.query("UPDATE sessions SET problem_id = 'P-DEMO' WHERE session_id = ?").run(session);
    f.now(created.expires_at);
    await assert.rejects(
      resumeArtifactUpload(
        f.db,
        who,
        created.upload_id,
        { session_id: session, expected_generation: 0 },
        "expired",
        f.clock,
      ),
      failure("EXPIRED"),
    );
    assert.deepEqual(
      f.sql.query("SELECT COUNT(*) AS n FROM artifact_upload_authorizations").get(),
      { n: 1 },
    );
    assert.equal(f.deletions.length, 0);
  });
});

test("recovered completion rechecks current grant budgets after asynchronous storage", async () => {
  await withArtifactFixture(async (f) => {
    const created = await f.create();
    const { who, session } = replacementUploadActor(f);
    f.grant({ eventBudget: 1 });
    await resumeArtifactUpload(
      f.db,
      who,
      created.upload_id,
      { session_id: session, expected_generation: 0 },
      "budget-race",
      f.clock,
    );
    f.objects.set(artifactStagingKey(created.upload_id), bytes);
    f.onPut(() => {
      f.sql.query("INSERT INTO events VALUES (?)").run(who.credentialId);
    });
    await assert.rejects(f.complete(created.upload_id, who), failure("NOT_ALLOWED"));
    assert.equal(f.rows()[0]!.state, "presigned");
    await assert.rejects(f.read(created.upload_id, who), failure("NOT_FOUND"));
    assert.deepEqual(
      f.audit().map((row) => row.state),
      ["presigned"],
    );
  });
});
