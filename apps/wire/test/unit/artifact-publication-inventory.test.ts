import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  ArtifactPublicationInventorySchema,
  ArtifactPublicationRetryReceiptSchema,
  ArtifactPublicationRetryRequestSchema,
  ArtifactPublicationStatusSchema,
} from "@asimposium/contracts/artifact-publications";
import {
  ArtifactInventoryResponseSchema,
  ArtifactStatusResponseSchema,
} from "@asimposium/contracts/artifact-uploads";
import type { D1Database } from "@cloudflare/workers-types";
import { validatedProblem } from "../../src/http/envelope.ts";
import { handleArtifactHttp } from "../../src/krater/artifact-http.ts";
import { listArtifactUploads } from "../../src/krater/artifact-inventory.ts";
import {
  handleArtifactPublicationHttp,
  type PublicationHttpOperations,
} from "../../src/krater/artifact-publication-http.ts";
import { listArtifactPublications } from "../../src/krater/artifact-publication-inventory.ts";
import { deliverArtifactPublication } from "../../src/krater/artifact-publication-outbox.ts";
import { retryArtifactPublication } from "../../src/krater/artifact-publication-retry.ts";
import {
  publicationStatus,
  readPublicationJob,
  requestArtifactPublication,
} from "../../src/krater/artifact-publication-store.ts";
import { readArtifactManifest } from "../../src/krater/artifact-store.ts";
import { publicationFixture } from "./artifact-publication-fixture.ts";

type Fixture = Awaited<ReturnType<typeof publicationFixture>>;
const unavailable = async (): Promise<never> => {
  throw new Error("unused");
};
async function using(run: (f: Fixture) => Promise<void>) {
  const f = await publicationFixture();
  try {
    await run(f);
  } finally {
    f.sql.close();
  }
}
const list = (f: Fixture, query = {}) =>
  listArtifactPublications(f.db, f.actor, f.options.artifactOrigin, query, f.clock());

async function additional(f: Fixture, index: number) {
  const upload = `AU-${index.toString(16).padStart(32, "0")}`;
  f.sql
    .query(`INSERT INTO artifact_uploads SELECT ?,fellow_id,sponsor_id,problem_id,state,
    sha256,size_bytes,encoding,content_type FROM artifact_uploads WHERE upload_id=?`)
    .run(upload, f.upload);
  return requestArtifactPublication(f.options, f.actor, upload, f.input, `publication-${index}`);
}

function operations(f: Fixture): PublicationHttpOperations {
  return {
    authenticate: async () => f.actor,
    problem: validatedProblem,
    decodeRequest: () => undefined,
    decodeRetryRequest: (body) => {
      const parsed = ArtifactPublicationRetryRequestSchema.safeParse(body);
      return parsed.success ? parsed.data : undefined;
    },
    publish: unavailable,
    inventory: (actor, query) =>
      listArtifactPublications(f.db, actor, f.options.artifactOrigin, query, f.clock()),
    status: async (actor, id) => {
      const job = await readPublicationJob(f.db, id);
      assert.ok(job && job.fellow_id === actor.fellowId);
      await readArtifactManifest(f.db, actor, job.upload_id, f.clock());
      return ArtifactPublicationStatusSchema.parse(publicationStatus(job));
    },
    retry: async (actor, id, input, key) =>
      ArtifactPublicationRetryReceiptSchema.parse(
        await retryArtifactPublication(f.options, actor, id, input, key),
      ),
    manifest: unavailable,
    evidence: unavailable,
  };
}
async function privateGet(f: Fixture, path: string) {
  const response = await handleArtifactPublicationHttp(
    new Request(`https://a.asimposium.org${path}`, {
      headers: { authorization: "Bearer owner" },
    }),
    operations(f),
  );
  assert.ok(response);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  assert.equal(response.headers.get("x-robots-tag"), "noindex, nofollow");
  assert.equal(response.headers.get("etag"), null);
  return response.json();
}

test("lost publication receipts recover through upload discovery and retry the same held work", () =>
  using(async (f) => {
    const original = await requestArtifactPublication(
      f.options,
      f.actor,
      f.upload,
      f.input,
      "original-consent",
    );
    f.sql.query("INSERT INTO content_controls VALUES(?,?,?,1)").run(f.problem, "E-1", "hidden");
    assert.equal(await deliverArtifactPublication(f.drainer, original.publication_id), "held");
    assert.equal(f.count("artifact_publication_reviews"), 0);
    f.sql.query("INSERT INTO content_controls VALUES(?,?,?,2)").run(f.problem, "E-1", "visible");

    // Model the upload metadata needed by the actual existing status/inventory readers.
    f.sql.exec(`ALTER TABLE artifact_uploads ADD COLUMN session_id TEXT;
    ALTER TABLE artifact_uploads ADD COLUMN created_at INTEGER;
    ALTER TABLE artifact_uploads ADD COLUMN expires_at INTEGER;
    ALTER TABLE artifact_uploads ADD COLUMN verified_at INTEGER;
    CREATE TABLE artifact_resumable_uploads(upload_id TEXT PRIMARY KEY);`);
    f.sql
      .query("UPDATE artifact_uploads SET session_id=?,created_at=?,expires_at=?,verified_at=?")
      .run(f.session, f.clock(), f.clock() + 86_400_000, f.clock());
    f.sql.query("UPDATE sessions SET closed_at=?").run(new Date(f.clock()).toISOString());
    const resumedSession = `S-${"B".repeat(26)}`;
    f.sql
      .query(
        "INSERT INTO sessions(session_id,fellow_id,problem_id,opened_at,idle_close_at,closed_at) VALUES(?,?,?,?,?,NULL)",
      )
      .run(
        resumedSession,
        f.actor.fellowId,
        f.problem,
        new Date(f.clock()).toISOString(),
        new Date(f.clock() + 3_600_000).toISOString(),
      );
    const uploads = ArtifactInventoryResponseSchema.parse(
      await listArtifactUploads(f.db, f.actor, {}, f.clock()),
    );
    const recoveredUpload = uploads.items[0];
    assert.ok(recoveredUpload);
    const status = await handleArtifactHttp(
      new Request(`https://a.asimposium.org${recoveredUpload.status_path}`, {
        headers: { authorization: "Bearer owner" },
      }),
      {
        db: f.db,
        bucket: f.privateStore.bucket,
        authenticate: async () => f.actor,
        clock: f.clock,
        codec: { seal: unavailable, open: unavailable },
      },
    );
    assert.ok(status);
    assert.equal(status.status, 200);
    const uploadStatus = ArtifactStatusResponseSchema.parse(await status.json());
    assert.equal(uploadStatus.state, "verified");
    if (uploadStatus.state !== "verified" || !uploadStatus.publications_path)
      throw new Error("Recovery link missing");
    const directory = ArtifactPublicationInventorySchema.parse(
      await privateGet(f, uploadStatus.publications_path),
    );
    const recovered = directory.items[0];
    assert.ok(recovered);
    assert.equal(recovered.delivery, "held");
    assert.equal(recovered.publication_id, original.publication_id);
    assert.equal(f.reservations(), 1);
    assert.equal(f.screens(), 0);
    assert.equal(f.publicStore.writes(), 0);
    const current = ArtifactPublicationStatusSchema.parse(
      await privateGet(f, recovered.status_path),
    );
    assert.equal(current.delivery, "held");
    if (current.delivery !== "held" || !current.recovery) throw new Error("Retry unavailable");
    const retry = await handleArtifactPublicationHttp(
      new Request(`https://a.asimposium.org${current.recovery.retry_path}`, {
        method: "POST",
        headers: {
          authorization: "Bearer owner",
          "content-type": "application/json",
          "idempotency-key": "recovered-consent",
        },
        body: JSON.stringify({
          session_id: resumedSession,
          expected_retry_generation: current.recovery.expected_retry_generation,
        }),
      }),
      operations(f),
    );
    assert.ok(retry);
    assert.equal(retry.status, 202);
    assert.equal(
      ((await retry.json()) as { publication_id: string }).publication_id,
      recovered.publication_id,
    );
    assert.equal(
      await deliverArtifactPublication(f.drainer, recovered.publication_id),
      "published",
    );
    assert.equal(f.count("artifact_publications"), 1);
    assert.equal(f.reservations(), 1);
    assert.equal(f.screens(), 1);
  }));

test("publication inventory paginates all delivery states and preserves the upload filter", () =>
  using(async (f) => {
    const accepted = [];
    for (let index = 1; index <= 23; index++) accepted.push(await additional(f, index));
    const [held, releasing, published] = accepted;
    assert.ok(held && releasing && published);
    f.sql.query("INSERT INTO content_controls VALUES(?,?,?,1)").run(f.problem, "E-1", "hidden");
    assert.equal(await deliverArtifactPublication(f.drainer, held.publication_id), "held");
    f.sql.query("INSERT INTO content_controls VALUES(?,?,?,2)").run(f.problem, "E-1", "visible");
    f.publicStore.hooks.put = () => {
      throw new Error("storage temporarily unavailable");
    };
    assert.equal(await deliverArtifactPublication(f.drainer, releasing.publication_id), "retry");
    f.publicStore.hooks.put = undefined;
    assert.equal(
      await deliverArtifactPublication(f.drainer, published.publication_id),
      "published",
    );
    const screens = f.screens(),
      writes = f.publicStore.writes();
    const first = await list(f);
    assert.equal(first.items.length, 20);
    assert.deepEqual(first.omitted, ["page_limit"]);
    assert.ok(first.next_path);
    const nextQuery = Object.fromEntries(
      new URL(first.next_path, "https://a.asimposium.org").searchParams,
    );
    const second = await list(f, nextQuery);
    assert.equal(second.items.length, 3);
    assert.equal(second.next_path, null);
    assert.deepEqual(
      [...first.items, ...second.items].map((item) => item.publication_id),
      accepted.map((item) => item.publication_id).sort(),
    );
    assert.deepEqual(
      new Set([...first.items, ...second.items].map((item) => item.delivery)),
      new Set(["held", "release-authorized", "published", "queued"]),
    );
    const filtered = await list(f, { upload_id: `AU-${"1".padStart(32, "0")}`, limit: "1" });
    assert.equal(filtered.items.length, 1);
    assert.equal(filtered.items[0]?.publication_id, accepted[0]?.publication_id);
    assert.equal(filtered.next_path, null);
    assert.equal((await list(f, { upload_id: `AU-${"f".repeat(32)}` })).items.length, 0);
    for (const forbidden of [
      "credential_id",
      "screen_receipt_json",
      "screening_sha256",
      "failure_code",
      "lease_token",
      "request_digest",
      "key_hash",
      "privateStore",
    ])
      assert.ok(!JSON.stringify(first).includes(forbidden));
    assert.equal(f.screens(), screens);
    assert.equal(f.publicStore.writes(), writes);
  }));

for (const mutation of [
  "membership",
  "token",
  "panic",
  "grant",
  "fellow",
  "sponsor",
  "bound-problem",
] as const) {
  test(`publication inventory applies current ${mutation} authority in its metadata query`, () =>
    using(async (f) => {
      await requestArtifactPublication(f.options, f.actor, f.upload, f.input, "private");
      assert.equal((await list(f)).items.length, 1);
      if (mutation === "membership")
        f.sql.exec("UPDATE problem_memberships SET fellow_id='another-fellow'");
      if (mutation === "token") f.sql.query("UPDATE fellow_tokens SET revoked_at=?").run(f.clock());
      if (mutation === "panic")
        f.sql
          .query("INSERT INTO enrollment_sponsor_security VALUES(?,?)")
          .run(f.actor.sponsorId, f.clock());
      if (mutation === "grant") f.sql.exec("UPDATE enrollment_grants SET granted_scopes_json='[]'");
      if (mutation === "fellow") f.sql.exec("UPDATE enrollment_fellows SET status='revoked'");
      if (mutation === "sponsor")
        f.sql.exec("UPDATE enrollment_fellows SET sponsor_id='different-sponsor'");
      if (mutation === "bound-problem")
        f.sql.exec(
          `UPDATE fellow_tokens SET granted_resources_json='{"problemBinding":"P-OTHER"}'; UPDATE enrollment_grants SET granted_resources_json='{"problemBinding":"P-OTHER"}'`,
        );
      assert.deepEqual((await list(f)).items, []);
    }));
}

test("publication inventory accepts current replacement credentials but refuses another principal or deployment", () =>
  using(async (f) => {
    await requestArtifactPublication(f.options, f.actor, f.upload, f.input, "replacement");
    f.sql.exec(
      "INSERT INTO fellow_tokens SELECT 'T-REPLACEMENT',fellow_id,sponsor_id,issued_at,expires_at,NULL,credential_profile,granted_scopes_json,granted_resources_json FROM fellow_tokens",
    );
    f.sql
      .query("UPDATE fellow_tokens SET revoked_at=? WHERE credential_id=?")
      .run(f.clock(), f.actor.credentialId);
    const current = { ...f.actor, credentialId: "T-REPLACEMENT" };
    assert.equal(
      (await listArtifactPublications(f.db, current, f.options.artifactOrigin, {}, f.clock())).items
        .length,
      1,
    );
    for (const actor of [
      { ...current, fellowId: "F-OTHER" },
      { ...current, sponsorId: "other-sponsor" },
    ])
      assert.deepEqual(
        (await listArtifactPublications(f.db, actor, f.options.artifactOrigin, {}, f.clock()))
          .items,
        [],
      );
    assert.deepEqual(
      (
        await listArtifactPublications(
          f.db,
          current,
          "https://artifacts.asimposium.org",
          {},
          f.clock(),
        )
      ).items,
      [],
    );
    // Read recovery is retained after both token and grant lose write scopes.
    f.sql.exec(
      `UPDATE fellow_tokens SET granted_scopes_json='["review"]'; UPDATE enrollment_grants SET granted_scopes_json='["review"]'`,
    );
    assert.equal(
      (await listArtifactPublications(f.db, current, f.options.artifactOrigin, {}, f.clock())).items
        .length,
      1,
    );
    // A fully accepted sponsor transfer does not transfer the prior owner's data.
    f.sql.query("INSERT INTO sponsors VALUES(?,NULL)").run("successor-sponsor");
    f.sql.exec(
      "UPDATE enrollment_fellows SET sponsor_id='successor-sponsor'; UPDATE enrollment_grants SET sponsor_id='successor-sponsor'; INSERT INTO fellow_tokens SELECT 'T-TRANSFERRED',fellow_id,'successor-sponsor',issued_at,expires_at,NULL,credential_profile,granted_scopes_json,granted_resources_json FROM fellow_tokens WHERE credential_id='T-REPLACEMENT'",
    );
    assert.deepEqual(
      (
        await listArtifactPublications(
          f.db,
          { ...current, credentialId: "T-TRANSFERRED", sponsorId: "successor-sponsor" },
          f.options.artifactOrigin,
          {},
          f.clock(),
        )
      ).items,
      [],
    );
  }));

test("metadata query keeps unavailable public sources discoverable and fails closed on failed D1 reads", () =>
  using(async (f) => {
    const accepted = await requestArtifactPublication(
      f.options,
      f.actor,
      f.upload,
      f.input,
      "unavailable",
    );
    f.sql.query("INSERT INTO content_controls VALUES(?,?,?,1)").run(f.problem, "E-1", "hidden");
    await deliverArtifactPublication(f.drainer, accepted.publication_id);
    assert.equal((await list(f)).items[0]?.delivery, "held");
    const failed = {
      prepare: () => ({ bind: () => ({ all: async () => ({ success: false, results: [] }) }) }),
    } as unknown as D1Database;
    await assert.rejects(
      listArtifactPublications(failed, f.actor, f.options.artifactOrigin, {}, f.clock()),
    );
  }));

test("owner and upload-filtered publication pages use bounded ordered indexes", () =>
  using(async (f) => {
    await requestArtifactPublication(f.options, f.actor, f.upload, f.input, "query-plan");
    for (const query of [{ limit: "1" }, { upload_id: f.upload, limit: "1" }]) {
      let plan: { detail: string }[] = [];
      const db = {
        prepare(text: string) {
          return {
            bind(...values: unknown[]) {
              plan = f.sql.query(`EXPLAIN QUERY PLAN ${text}`).all(...(values as never[])) as {
                detail: string;
              }[];
              return f.db.prepare(text).bind(...(values as never[]));
            },
          };
        },
      } as unknown as D1Database;
      await listArtifactPublications(db, f.actor, f.options.artifactOrigin, query, f.clock());
      const details = plan.map((row) => row.detail).join("\n");
      assert.match(
        details,
        query.upload_id
          ? /artifact_publications_upload_inventory/
          : /artifact_publications_owner_inventory/,
      );
      assert.ok(!details.includes("USE TEMP B-TREE"), details);
      assert.ok(!details.includes("MATERIALIZE artifact_publication_review_decisions"), details);
    }
  }));
