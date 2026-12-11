import { test } from "bun:test";
import assert from "node:assert/strict";
import type { R2Bucket } from "@cloudflare/workers-types";
import { artifactSha256 } from "../../src/krater/artifact-inspection.ts";
import {
  deliverArtifactPublication,
  PUBLICATION_LEASE_MS,
} from "../../src/krater/artifact-publication-outbox.ts";
import {
  readEvidenceArtifacts,
  readPublicArtifactManifest,
} from "../../src/krater/artifact-publication-read.ts";
import {
  PUBLICATION_AUDIT_INTERVAL_MS,
  PUBLICATION_AUDIT_RETRY_MS,
  PUBLICATION_REPAIR_BINDING_LIMIT,
  reconcilePublishedArtifact,
  reconcilePublishedArtifacts,
} from "../../src/krater/artifact-publication-reconcile.ts";
import {
  ArtifactPublicationError,
  publicationStorageAvailable,
  requestArtifactPublication,
} from "../../src/krater/artifact-publication-store.ts";
import { publicationFixture } from "./artifact-publication-fixture.ts";

type Fixture = Awaited<ReturnType<typeof publicationFixture>>;
const notFound = (error: unknown) =>
  error instanceof ArtifactPublicationError && error.code === "NOT_FOUND";
const health = (f: Fixture, digest = f.digest) =>
  f.sql.query("SELECT * FROM artifact_publication_availability WHERE sha256 = ?").get(digest) as {
    state: string;
    checked_at: number;
    next_check_at: number;
    failure_code: string | null;
    lease_token: string | null;
    binding_after: string;
  };
const historical = (f: Fixture) => ({
  jobs: f.sql.query("SELECT * FROM artifact_publication_jobs ORDER BY publication_id").all(),
  publications: f.sql.query("SELECT * FROM artifact_publications ORDER BY publication_id").all(),
  audit: f.sql.query("SELECT * FROM artifact_publication_audit ORDER BY seq").all(),
  events: f.sql.query("SELECT * FROM events ORDER BY id").all(),
});
function due(f: Fixture, digest = f.digest) {
  f.sql
    .query("UPDATE artifact_publication_availability SET next_check_at = ? WHERE sha256 = ?")
    .run(f.clock(), digest);
}
function hide(f: Fixture, target: string, visibility = "hidden") {
  f.sql
    .query(`INSERT INTO content_controls SELECT ?,?,?,COALESCE(MAX(version),0)+1
    FROM content_controls WHERE problem_id = ? AND target_ref = ?`)
    .run(f.problem, target, visibility, f.problem, target);
}
async function publish(f: Fixture, upload = f.upload, key = "publication") {
  const receipt = await requestArtifactPublication(f.options, f.actor, upload, f.input, key);
  assert.equal(await deliverArtifactPublication(f.drainer, receipt.publication_id), "published");
  return receipt.publication_id;
}
async function delivered(kind: "claim" | "hypothesis" = "claim") {
  const f = await publicationFixture(kind);
  const id = await publish(f);
  due(f);
  return { ...f, id };
}
async function another(f: Fixture, index: number, bytes = f.bytes) {
  const upload = `AU-${index.toString(16).padStart(32, "0")}`;
  const digest = await artifactSha256(bytes);
  f.sql
    .query(`INSERT INTO artifact_uploads SELECT ?,fellow_id,sponsor_id,problem_id,state,
    ?,?,encoding,content_type FROM artifact_uploads WHERE upload_id = ?`)
    .run(upload, digest, bytes.length, f.upload);
  f.privateStore.data.set(`cas/sha256/${digest}`, { bytes, httpMetadata: {} });
  const id = await publish(f, upload, `publication-${index}`);
  due(f, digest);
  return { id, digest };
}

test("healthy audits preserve delivery history and do not rescreen or recopy bytes", async () => {
  const f = await delivered();
  const before = historical(f);
  assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "available");
  assert.deepEqual(historical(f), before);
  assert.equal(f.publicStore.writes(), 1);
  assert.equal(f.screens(), 1);
  assert.equal(health(f).next_check_at, f.clock() + PUBLICATION_AUDIT_INTERVAL_MS);
  assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "idle");
  f.sql.close();
});

test("missing public bytes recover exactly and existing pollers rediscover the original delivery", async () => {
  for (const kind of ["claim", "hypothesis"] as const) {
    const f = await delivered(kind);
    const original = await readPublicArtifactManifest(
      f.db,
      f.options.artifactOrigin,
      f.problem,
      f.id,
    );
    const page = await readEvidenceArtifacts(f.db, f.options.artifactOrigin, f.problem, "E-1");
    const before = historical(f);
    f.publicStore.data.delete(`sha256/${f.digest}`);
    f.privateStore.hooks.get = () => {
      assert.equal(
        health(f).state,
        "unavailable",
        "missing bytes stop being advertised before repair",
      );
    };
    assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "repaired");
    assert.deepEqual(f.publicStore.data.get(`sha256/${f.digest}`)!.bytes, f.bytes);
    assert.deepEqual(
      await readPublicArtifactManifest(f.db, f.options.artifactOrigin, f.problem, f.id),
      original,
    );
    const resumed = await readEvidenceArtifacts(
      f.db,
      f.options.artifactOrigin,
      f.problem,
      "E-1",
      page.through,
      undefined,
      page.evidence_digest,
      page.availability_generation,
    );
    assert.equal(resumed.restarted, true);
    assert.deepEqual(resumed.artifacts, page.artifacts);
    assert.equal(resumed.availability_generation, page.availability_generation + 2);
    assert.deepEqual(historical(f), before);
    assert.equal(f.screens(), 1);
    assert.equal(f.publicStore.writes(), 2);
    f.sql.close();
  }
});

test("corruption hides every binding of a shared key and never overwrites the conflicting object", async () => {
  for (const damage of ["bytes", "metadata"] as const) {
    const f = await delivered();
    const second = await another(f, 2);
    assert.equal(f.count("artifact_publication_availability"), 1);
    const key = `sha256/${f.digest}`;
    const good = f.publicStore.data.get(key)!;
    const bad = {
      bytes: good.bytes.slice(),
      httpMetadata: { ...good.httpMetadata },
    };
    if (damage === "bytes") bad.bytes[0]! ^= 1;
    else bad.httpMetadata.contentType = "text/html";
    f.publicStore.data.set(key, bad);
    const before = historical(f);
    assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "unavailable");
    assert.equal(health(f).failure_code, "corrupt");
    for (const id of [f.id, second.id]) {
      assert.equal(await publicationStorageAvailable(f.db, id), false);
      await assert.rejects(
        readPublicArtifactManifest(f.db, f.options.artifactOrigin, f.problem, id),
        notFound,
      );
    }
    const absent = await readEvidenceArtifacts(f.db, f.options.artifactOrigin, f.problem, "E-1");
    assert.deepEqual(absent.artifacts, []);
    assert.equal(f.publicStore.data.get(key), bad);
    assert.equal(f.publicStore.writes(), 1);
    f.publicStore.data.set(key, good);
    f.advance(PUBLICATION_AUDIT_RETRY_MS);
    assert.equal(await reconcilePublishedArtifact(f.drainer, second.id), "available");
    const recovered = await readEvidenceArtifacts(
      f.db,
      f.options.artifactOrigin,
      f.problem,
      "E-1",
      absent.through,
      undefined,
      absent.evidence_digest,
      absent.availability_generation,
    );
    assert.equal(recovered.restarted, true);
    assert.equal(recovered.artifacts.length, 2);
    assert.deepEqual(historical(f), before);
    assert.equal(f.publicStore.writes(), 1);
    f.sql.close();
  }
});

test("a public storage outage is not treated as a missing key", async () => {
  const f = await delivered();
  f.publicStore.hooks.get = () => {
    throw new Error("R2 unavailable");
  };
  assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "unavailable");
  assert.equal(health(f).failure_code, "storage-unavailable");
  assert.equal(f.publicStore.writes(), 1);
  assert.equal(f.privateStore.writes(), 0);
  f.publicStore.hooks.get = undefined;
  f.advance(PUBLICATION_AUDIT_RETRY_MS);
  assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "available");
  f.sql.close();
});

test("missing or corrupt private bytes leave a missing public key unavailable", async () => {
  for (const corrupt of [false, true]) {
    const f = await delivered();
    const publicKey = `sha256/${f.digest}`;
    const privateKey = `cas/sha256/${f.digest}`;
    f.publicStore.data.delete(publicKey);
    if (corrupt) f.privateStore.data.get(privateKey)!.bytes = new Uint8Array(f.bytes.length);
    else f.privateStore.data.delete(privateKey);
    assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "unavailable");
    assert.equal(health(f).failure_code, "private-unavailable");
    assert.equal(f.publicStore.data.has(publicKey), false);
    assert.equal(f.publicStore.writes(), 1);
    f.privateStore.data.set(privateKey, { bytes: f.bytes, httpMetadata: {} });
    f.advance(PUBLICATION_AUDIT_RETRY_MS);
    assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "repaired");
    f.sql.close();
  }
});

test("hidden sources cannot recreate public bytes, including a control during private hashing", async () => {
  for (const duringRead of [false, true]) {
    const f = await delivered();
    f.publicStore.data.delete(`sha256/${f.digest}`);
    if (duringRead) f.privateStore.hooks.get = () => hide(f, f.id);
    else hide(f, f.id);
    assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "unavailable");
    assert.equal(health(f).failure_code, "source-unavailable");
    assert.equal(f.publicStore.data.has(`sha256/${f.digest}`), false);
    assert.equal(f.publicStore.writes(), 1);
    f.sql.close();
  }
});

test("recovery requires a valid historical release receipt and never creates consent", async () => {
  const f = await delivered();
  f.publicStore.data.delete(`sha256/${f.digest}`);
  // Deliberately corrupt this unit fixture's durable receipt, bypassing the
  // production immutability trigger solely to exercise recovery's refusal.
  f.sql.exec("DROP TRIGGER artifact_publication_job_transition");
  f.sql
    .query(
      "UPDATE artifact_publication_jobs SET screen_receipt_json = '{}' WHERE publication_id = ?",
    )
    .run(f.id);
  assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "unavailable");
  assert.equal(health(f).failure_code, "release-unavailable");
  assert.equal(f.publicStore.writes(), 1);
  assert.equal(f.screens(), 1);
  f.sql.close();
});

test("overlapping audits repair once and an expired lease cannot dispatch a public PUT", async () => {
  const f = await delivered();
  f.publicStore.data.delete(`sha256/${f.digest}`);
  const outcomes = await Promise.all([
    reconcilePublishedArtifact(f.drainer, f.id),
    reconcilePublishedArtifact(f.drainer, f.id),
  ]);
  assert.deepEqual(outcomes.sort(), ["idle", "repaired"]);
  assert.equal(f.publicStore.writes(), 2);
  due(f);
  f.publicStore.data.delete(`sha256/${f.digest}`);
  f.privateStore.hooks.get = () => f.advance(PUBLICATION_LEASE_MS + 1);
  assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "lost");
  assert.equal(f.publicStore.writes(), 2);
  assert.equal(f.publicStore.data.has(`sha256/${f.digest}`), false);
  f.sql.close();
});

test("a new verified delivery invalidates an older audit lease for the shared key", async () => {
  const f = await delivered();
  const upload = `AU-${"b".repeat(32)}`;
  f.sql
    .query(`INSERT INTO artifact_uploads SELECT ?,fellow_id,sponsor_id,problem_id,state,
    sha256,size_bytes,encoding,content_type FROM artifact_uploads WHERE upload_id = ?`)
    .run(upload, f.upload);
  const queued = await requestArtifactPublication(
    f.options,
    f.actor,
    upload,
    f.input,
    "concurrent-delivery",
  );
  let deliveredDuringRead = false;
  const publicBucket = {
    ...f.publicStore.bucket,
    async get(key: string) {
      if (!deliveredDuringRead) {
        deliveredDuringRead = true;
        assert.equal(
          await deliverArtifactPublication(f.drainer, queued.publication_id),
          "published",
        );
      }
      return f.publicStore.bucket.get(key);
    },
  } as unknown as R2Bucket;
  assert.equal(await reconcilePublishedArtifact({ ...f.drainer, publicBucket }, f.id), "lost");
  assert.equal(health(f).state, "available");
  assert.equal(health(f).lease_token, null);
  assert.equal(health(f).next_check_at, f.clock() + PUBLICATION_AUDIT_INTERVAL_MS);
  assert.equal(f.publicStore.writes(), 1, "the newer delivery verifies the same existing bytes");
  assert.equal(await publicationStorageAvailable(f.db, queued.publication_id), true);
  f.sql.close();
});

test("bounded shared-source retries eventually reach a later lawful binding", async () => {
  const f = await delivered();
  const ids = [f.id];
  for (let i = 0; i < PUBLICATION_REPAIR_BINDING_LIMIT; i++) ids.push((await another(f, i + 2)).id);
  ids.sort();
  for (const id of ids.slice(0, -1)) hide(f, id);
  f.publicStore.data.delete(`sha256/${f.digest}`);
  assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "unavailable");
  assert.equal(health(f).binding_after, ids[PUBLICATION_REPAIR_BINDING_LIMIT - 1]);
  assert.equal(f.publicStore.writes(), 1);
  f.advance(PUBLICATION_AUDIT_RETRY_MS);
  assert.equal(await reconcilePublishedArtifact(f.drainer, f.id), "repaired");
  assert.equal(f.publicStore.writes(), 2);
  assert.equal(
    (await readEvidenceArtifacts(f.db, f.options.artifactOrigin, f.problem, "E-1")).artifacts
      .length,
    1,
  );
  f.sql.close();
});

test("a failing earliest object backs off so the next due key is audited", async () => {
  const f = await delivered();
  const second = await another(
    f,
    2,
    new TextEncoder().encode("theorem second : True := by trivial\n"),
  );
  f.sql
    .query("UPDATE artifact_publication_availability SET next_check_at = ? WHERE sha256 = ?")
    .run(f.clock() - 1, f.digest);
  f.publicStore.data.get(`sha256/${f.digest}`)!.httpMetadata.contentType = "text/html";
  assert.equal((await reconcilePublishedArtifacts(f.drainer, 1)).unavailable, 1);
  assert.equal((await reconcilePublishedArtifacts(f.drainer, 1)).available, 1);
  assert.equal(health(f, second.digest).next_check_at, f.clock() + PUBLICATION_AUDIT_INTERVAL_MS);
  assert.equal((await reconcilePublishedArtifacts(f.drainer, 1)).idle, 0);
  await assert.rejects(reconcilePublishedArtifacts(f.drainer, 17), /LIMIT_INVALID/);
  f.sql.close();
});
