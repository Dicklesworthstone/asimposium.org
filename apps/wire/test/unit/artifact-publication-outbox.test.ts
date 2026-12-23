import { setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import {
  EvidenceArtifactsSchema,
  PublicArtifactManifestSchema,
} from "@asimposium/contracts/artifact-publications";
import { ArtifactInspectionError, artifactSha256 } from "../../src/krater/artifact-inspection.ts";
import { handleArtifactPublicationHttp } from "../../src/krater/artifact-publication-http.ts";
import {
  deliverArtifactPublication,
  drainArtifactPublications,
  PUBLICATION_LEASE_MS,
} from "../../src/krater/artifact-publication-outbox.ts";
import { artifactPublicationOperations } from "../../src/krater/artifact-publication-runtime.ts";
import {
  ArtifactPublicationError,
  publicationStatus,
  readPublicationJob,
  requestArtifactPublication,
} from "../../src/krater/artifact-publication-store.ts";
import type { ArtifactRuntimeEnv } from "../../src/krater/artifact-runtime.ts";
import { publicationFixture } from "./artifact-publication-fixture.ts";

const queued = async (targetKind: "claim" | "hypothesis" = "claim") => {
  const f = await publicationFixture(targetKind);
  const receipt = await requestArtifactPublication(
    f.options,
    f.actor,
    f.upload,
    f.input,
    "publish-one",
  );
  return { ...f, receipt, id: receipt.publication_id };
};
const errorCode = (code: string) => (e: unknown) =>
  e instanceof ArtifactPublicationError && e.code === code;
const cursor = (f: Awaited<ReturnType<typeof publicationFixture>>) =>
  (f.sql.query("SELECT cursor FROM public_cursor").get() as { cursor: number }).cursor;

function installArchiveGuards(f: Awaited<ReturnType<typeof publicationFixture>>) {
  f.sql.exec("ALTER TABLE problems ADD COLUMN admission_mode TEXT NOT NULL DEFAULT 'open'");
  f.sql.exec(
    readFileSync(
      new URL(
        "../../../../db/migrations/0115_archived_problem_publication_guards.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}

function installMembershipGuards(f: Awaited<ReturnType<typeof publicationFixture>>) {
  installArchiveGuards(f);
  f.sql.exec(`ALTER TABLE problems ADD COLUMN sponsor_id TEXT;
    CREATE TABLE problem_stewards(problem_id TEXT,sponsor_id TEXT);
    ALTER TABLE events ADD COLUMN model_string_self_declared TEXT;
    ALTER TABLE events ADD COLUMN harness TEXT;`);
  f.sql.exec(
    readFileSync(
      new URL(
        "../../../../db/migrations/0116_problem_membership_admission_guards.sql",
        import.meta.url,
      ),
      "utf8",
    ),
  );
}

test("membership removal during artifact commit preserves refusal and rolls back publication", async () => {
  const f = await publicationFixture();
  try {
    installMembershipGuards(f);
    f.hooks.beforeWrite = () =>
      f.sql
        .query("DELETE FROM problem_memberships WHERE problem_id=? AND fellow_id=?")
        .run(f.problem, f.actor.fellowId);
    await assert.rejects(
      requestArtifactPublication(f.options, f.actor, f.upload, f.input, "membership"),
      /PROBLEM_MEMBERSHIP_REQUIRED/,
    );
    assert.equal(f.count("events"), 2);
    assert.equal(f.count("artifact_publications"), 0);
    assert.equal(f.count("artifact_publication_jobs"), 0);
    assert.equal(f.count("idempotency"), 0);
    assert.equal(cursor(f), 2);
    assert.equal(f.publicStore.writes(), 0);
    assert.equal(f.screens(), 0);
  } finally {
    f.sql.close();
  }
});

test("archive during artifact commit preserves the refusal and rolls back the entire publication", async () => {
  const f = await publicationFixture();
  try {
    installArchiveGuards(f);
    f.hooks.beforeWrite = () =>
      f.sql.exec("UPDATE problems SET admission_mode='archived-read-only' WHERE id='P-DEMO'");
    await assert.rejects(
      requestArtifactPublication(f.options, f.actor, f.upload, f.input, "archive"),
      /PROBLEM_ARCHIVED_READ_ONLY/,
    );
    assert.equal(f.count("events"), 2);
    assert.equal(f.count("artifact_publications"), 0);
    assert.equal(f.count("artifact_publication_jobs"), 0);
    assert.equal(f.count("idempotency"), 0);
    assert.equal(cursor(f), 2);
    assert.equal(f.publicStore.writes(), 0);
    assert.equal(f.screens(), 0);
  } finally {
    f.sql.close();
  }
});

for (const guard of [
  "PROBLEM_ARCHIVED_READ_ONLY",
  "PROBLEM_MEMBERSHIP_REQUIRED",
  "PROBLEM_ADMISSION_REQUIRED",
]) {
  test(`accepted artifact receipts win ${guard} after reservation and commit races`, async () => {
    for (const phase of ["reserve", "commit"] as const) {
      const f = await publicationFixture();
      try {
        installArchiveGuards(f);
        const refused = () => {
          if (guard === "PROBLEM_ARCHIVED_READ_ONLY")
            f.sql.exec("UPDATE problems SET admission_mode='archived-read-only' WHERE id='P-DEMO'");
          // Model the precise late admission failure after the accepted winner.
          throw new Error(`D1_ERROR: ${guard}`);
        };
        const options =
          phase === "reserve"
            ? {
                ...f.options,
                reserve: async () => {
                  // A competing identical request commits after the first replay probe.
                  await requestArtifactPublication(
                    f.options,
                    f.actor,
                    f.upload,
                    f.input,
                    "raced-archive",
                  );
                  return refused();
                },
              }
            : {
                ...f.options,
                writeLedger: async (...args: Parameters<typeof f.options.writeLedger>) => {
                  // Preserve receipt recovery even when a commit acknowledgment fails.
                  await f.options.writeLedger(...args);
                  return refused();
                },
              };
        const receipt = await requestArtifactPublication(
          options,
          f.actor,
          f.upload,
          f.input,
          "raced-archive",
        );
        f.privateStore.hooks.get = () => {
          throw new Error("replay must not inspect private bytes");
        };
        assert.deepEqual(
          await requestArtifactPublication(f.options, f.actor, f.upload, f.input, "raced-archive"),
          receipt,
        );
        assert.equal(f.reservations(), 1);
        assert.equal(f.count("events"), 3);
        assert.equal(f.count("artifact_publications"), 1);
        assert.equal(f.count("artifact_publication_jobs"), 1);
        assert.equal(cursor(f), 3);
      } finally {
        f.sql.close();
      }
    }
  });
}

test("artifact runtime reports only exact workspace admission guards as coarse 403 refusals", async () => {
  const f = await publicationFixture();
  try {
    for (const [failure, expectedStatus] of [
      [new Error("D1_ERROR: PROBLEM_ARCHIVED_READ_ONLY"), 403],
      [new Error("batch failed", { cause: new Error("PROBLEM_ARCHIVED_READ_ONLY") }), 403],
      [new Error("PROBLEM_ARCHIVED_READ_ONLY_UNCERTAIN"), 503],
      [new Error("D1_ERROR: PROBLEM_MEMBERSHIP_REQUIRED"), 403],
      [new Error("batch failed", { cause: new Error("PROBLEM_ADMISSION_REQUIRED") }), 403],
      [new Error("PROBLEM_MEMBERSHIP_REQUIRED_UNCERTAIN"), 503],
      [new Error("PROBLEM_ADMISSION_REQUIRED_UNCERTAIN"), 503],
      [new Error("unrelated database outage"), 503],
    ] as const) {
      // Fault injection at the runtime dependency boundary verifies translation;
      // the preceding service tests exercise the actual migration's commit guard.
      const ops = artifactPublicationOperations({
        STOA_ORIGIN: "https://a-staging.asimposium.org",
        DB: {
          prepare() {
            throw failure;
          },
        },
      } as unknown as ArtifactRuntimeEnv);
      const response = await handleArtifactPublicationHttp(
        new Request(`https://a-staging.asimposium.org/v1/artifacts/${f.upload}/publish`, {
          method: "POST",
          headers: {
            authorization: "Bearer fixture-token",
            "content-type": "application/json",
            "idempotency-key": "archive-mapping",
          },
          body: JSON.stringify(f.input),
        }),
        { ...ops, authenticate: async () => f.actor },
      );
      assert.ok(response);
      assert.equal(response.status, expectedStatus);
      assert.equal(response.headers.get("cache-control"), "private, no-store");
      const body = await response.text();
      assert.equal(
        JSON.parse(body).code,
        expectedStatus === 403 ? "WRITE_REFUSED" : "INTERNAL_ERROR",
      );
      assert.equal(body.includes("PROBLEM_ARCHIVED_READ_ONLY"), false);
      assert.equal(body.includes("PROBLEM_MEMBERSHIP_REQUIRED"), false);
      assert.equal(body.includes("PROBLEM_ADMISSION_REQUIRED"), false);
      assert.equal(response.headers.has("retry-after"), expectedStatus === 503);
    }
  } finally {
    f.sql.close();
  }
});

test("a publication after its session names that, and a reason that cannot be read is no refusal", async () => {
  const f = await publicationFixture();
  // The question whether the session is over asks this table whether the write has an answer.
  f.sql.exec(`CREATE TABLE IF NOT EXISTS session_write_replays
    (principal_scope TEXT, scope TEXT, idempotency_key TEXT, claim_token TEXT)`);
  const over = "AS committed";
  const hidden = "SELECT problem_id FROM sessions";
  setSystemTime(f.options.clock?.());
  try {
    for (const [closedAt, fellow, failing, expected] of [
      ["2026-12-23T00:00:00.000Z", f.actor.fellowId, undefined, "409 SESSION_CLOSED"],
      ["2026-12-23T00:00:00.000Z", f.actor.fellowId, over, "503 INTERNAL_ERROR"],
      [null, "F-SOMEBODY", undefined, "403 WRITE_REFUSED"],
      [null, "F-SOMEBODY", hidden, "503 INTERNAL_ERROR"],
    ] as const) {
      f.sql.query("UPDATE sessions SET closed_at = ?, fellow_id = ?").run(closedAt, fellow);
      const db = {
        ...f.options.db,
        prepare(sql: string) {
          const error = new Error("D1_ERROR: Network connection lost.");
          return failing !== undefined && sql.includes(failing)
            ? { bind: () => ({ first: async () => Promise.reject(error) }) }
            : f.options.db.prepare(sql);
        },
      };
      const response = await handleArtifactPublicationHttp(
        new Request(`https://a.asimposium.org/v1/artifacts/${f.upload}/publish`, {
          method: "POST",
          headers: {
            authorization: "Bearer fixture-token",
            "content-type": "application/json",
            "idempotency-key": "after-the-session",
          },
          body: JSON.stringify(f.input),
        }),
        {
          ...artifactPublicationOperations({
            STOA_ORIGIN: "https://a.asimposium.org",
            DB: db,
          } as unknown as ArtifactRuntimeEnv),
          authenticate: async () => f.actor,
        },
      );
      assert.ok(response);
      const { code } = (await response.json()) as { code: string };
      assert.equal(`${response.status} ${code}`, expected, failing ?? "readable");
    }
  } finally {
    setSystemTime();
    f.sql.close();
  }
});

test("publication atomically binds an exact evidence event without modifying its scientific content", async () => {
  const f = await publicationFixture();
  const before = f.sql.query("SELECT * FROM event_content WHERE event_id='EV-1'").get();
  const r = await requestArtifactPublication(f.options, f.actor, f.upload, f.input, "publish-one");
  assert.equal(r.initial_delivery, "queued");
  assert.equal(r.verification, "bytes-only");
  assert.equal(f.count("artifact_publications"), 1);
  assert.equal(f.count("artifact_publication_jobs"), 1);
  assert.equal(f.count("events"), 3);
  assert.equal(f.reservations(), 1);
  assert.equal(cursor(f), 3);
  assert.deepEqual(f.sql.query("SELECT * FROM event_content WHERE event_id='EV-1'").get(), before);
  assert.equal(f.publicStore.writes(), 0);
  assert.equal(f.screens(), 0);
  const publicPayload = JSON.parse(
    (
      f.sql.query("SELECT payload_json FROM event_content WHERE event_id=?").get(r.event_id) as {
        payload_json: string;
      }
    ).payload_json,
  );
  for (const field of ["upload_id", "credential_id", "screeningBody", "replay_ciphertext"])
    assert.equal(field in publicPayload, false);
});
test("exact replay does not repeat storage inspection, reserve quota or create a second event", async () => {
  const f = await queued();
  f.privateStore.hooks.get = () => {
    throw new Error("should not read bytes for replay");
  };
  const again = await requestArtifactPublication(
    f.options,
    f.actor,
    f.upload,
    f.input,
    "publish-one",
  );
  assert.deepEqual(again, f.receipt);
  assert.equal(f.reservations(), 1);
  assert.equal(f.count("events"), 3);
  assert.equal(cursor(f), 3);
});
test("thirty concurrent same-key requests converge on one durable publication", async () => {
  const f = await publicationFixture();
  const rows = await Promise.all(
    Array.from({ length: 30 }, () =>
      requestArtifactPublication(f.options, f.actor, f.upload, f.input, "same-key"),
    ),
  );
  assert.equal(new Set(rows.map((r) => r.publication_id)).size, 1);
  assert.equal(f.count("artifact_publication_jobs"), 1);
  assert.equal(f.count("events"), 3);
  assert.equal(f.reservations(), 1);
  assert.equal(cursor(f), 3);
});
test("changed requests cannot reuse a key and alternate keys cannot duplicate an evidence binding", async () => {
  const f = await queued();
  await assert.rejects(
    requestArtifactPublication(
      f.options,
      f.actor,
      f.upload,
      { ...f.input, evidence_id: "E-2" },
      "publish-one",
    ),
    errorCode("CONFLICT"),
  );
  await assert.rejects(
    requestArtifactPublication(f.options, f.actor, f.upload, f.input, "another-key"),
    errorCode("CONFLICT"),
  );
  assert.equal(f.reservations(), 1);
  assert.equal(f.count("artifact_publications"), 1);
});
test("unverified uploads, wrong evidence pins and another author cannot acquire a public binding", async () => {
  for (const change of ["upload", "digest", "author"]) {
    const f = await publicationFixture();
    if (change === "upload") f.sql.exec("UPDATE artifact_uploads SET state='presigned'");
    if (change === "author") f.sql.exec("UPDATE evidence SET author_fellow_id='somebody-else'");
    await assert.rejects(
      requestArtifactPublication(
        f.options,
        f.actor,
        f.upload,
        change === "digest" ? { ...f.input, evidence_digest: `sha256:${"f".repeat(64)}` } : f.input,
        "key",
      ),
    );
    assert.equal(f.count("artifact_publications"), 0);
    assert.equal(f.reservations(), 0);
  }
});
for (const [name, mutation] of [
  ["revoked token", "UPDATE fellow_tokens SET revoked_at=1800000000000"],
  ["paused Fellow", "UPDATE enrollment_fellows SET status='paused'"],
  ["sponsor panic", "INSERT INTO enrollment_sponsor_security VALUES('sponsor-one',1800000000000)"],
  ["removed membership", "DELETE FROM problem_memberships"],
  ["closed current session", "UPDATE sessions SET closed_at='2027-01-01T00:00:00.000Z'"],
  ["expired credential", "UPDATE fellow_tokens SET expires_at=1800000000000"],
  ["private target", "UPDATE problems SET status='private-draft'"],
  [
    "scope removal",
    "UPDATE fellow_tokens SET granted_scopes_json='[\"upload-artifacts\"]'; UPDATE enrollment_grants SET granted_scopes_json='[\"upload-artifacts\"]'",
  ],
  [
    "changed grant binding",
    'UPDATE fellow_tokens SET granted_resources_json=\'{"problemBinding":"P-OTHER"}\'; UPDATE enrollment_grants SET granted_resources_json=\'{"problemBinding":"P-OTHER"}\'',
  ],
  [
    "exhausted event grant",
    "UPDATE fellow_tokens SET granted_resources_json='{\"eventBudget\":1}'; UPDATE enrollment_grants SET granted_resources_json='{\"eventBudget\":1}'",
  ],
  [
    "expired grant",
    "UPDATE fellow_tokens SET granted_resources_json='{\"fellowGrantExpiresAt\":1800000000000}'; UPDATE enrollment_grants SET granted_resources_json='{\"fellowGrantExpiresAt\":1800000000000}'",
  ],
] as const) {
  test(`commit-time ${name} rolls back the event, binding, job and cursor`, async () => {
    const f = await publicationFixture();
    f.hooks.beforeWrite = () => f.sql.exec(mutation);
    await assert.rejects(requestArtifactPublication(f.options, f.actor, f.upload, f.input, "key"));
    assert.equal(f.count("events"), 2);
    assert.equal(f.count("artifact_publications"), 0);
    assert.equal(f.count("artifact_publication_jobs"), 0);
    assert.equal(cursor(f), 2);
    assert.equal(f.count("public_write_attempt_reservations"), 1);
  });
}
for (const loss of ["closed session", "lost membership", "private draft"] as const)
  test(`a ${loss} is refused before a publication reads or reserves anything`, async () => {
    const f = await publicationFixture();
    if (loss === "closed session")
      f.sql.query("UPDATE sessions SET closed_at=?").run(new Date(f.clock()).toISOString());
    if (loss === "lost membership") f.sql.exec("DELETE FROM problem_memberships");
    if (loss === "private draft") f.sql.exec("UPDATE problems SET status='private-draft'");
    let reads = 0;
    f.privateStore.hooks.get = () => {
      reads += 1;
    };
    await assert.rejects(
      requestArtifactPublication(f.options, f.actor, f.upload, f.input, "refused"),
      { code: "NOT_ALLOWED" },
    );
    assert.equal(reads, 0);
    assert.equal(f.reservations(), 0);
    assert.equal(f.count("artifact_publications"), 0);
  });

test("changing evidence bytes during the storage read cannot pass through a matching digest column", async () => {
  const f = await publicationFixture();
  f.hooks.beforeWrite = () =>
    f.sql.exec("UPDATE event_content SET payload_json='{}' WHERE event_id='EV-1'");
  await assert.rejects(requestArtifactPublication(f.options, f.actor, f.upload, f.input, "key"));
  assert.equal(f.count("artifact_publications"), 0);
  assert.equal(cursor(f), 2);
});
test("a quota reservation for different request bytes cannot authorize publication", async () => {
  const f = await publicationFixture();
  f.hooks.beforeWrite = () =>
    f.sql.exec("UPDATE public_write_attempt_reservations SET request_digest='wrong'");
  await assert.rejects(requestArtifactPublication(f.options, f.actor, f.upload, f.input, "key"));
  assert.equal(f.count("events"), 2);
  assert.equal(f.count("artifact_publications"), 0);
});
test("oversized complete screening documents remain private without creating a publication", async () => {
  const f = await publicationFixture();
  const bytes = new TextEncoder().encode("x".repeat(80_000));
  const digest = await artifactSha256(bytes);
  f.sql.query("UPDATE artifact_uploads SET sha256=?,size_bytes=?").run(digest, bytes.length);
  f.privateStore.data.set(`cas/sha256/${digest}`, { bytes, httpMetadata: {} });
  await assert.rejects(
    requestArtifactPublication(f.options, f.actor, f.upload, f.input, "key"),
    (e) => e instanceof ArtifactInspectionError && e.code === "ARTIFACT_PUBLICATION_TOO_LARGE",
  );
  assert.equal(f.count("events"), 2);
  assert.equal(f.count("artifact_publications"), 0);
  assert.equal(f.publicStore.writes(), 0);
});
test("delivery reaches public R2 only after a durable pass and release authorization", async () => {
  const f = await queued();
  f.publicStore.hooks.put = () => {
    assert.equal(
      (f.sql.query("SELECT state FROM artifact_publication_jobs").get() as { state: string }).state,
      "release-authorized",
    );
    assert.equal(f.count("artifact_publications"), 1);
  };
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
  const job = (await readPublicationJob(f.db, f.id))!;
  assert.equal(job.state, "published");
  assert.equal(job.released_at, f.clock());
  assert.equal(f.screens(), 1);
  assert.equal(cursor(f), 4);
  assert.equal(f.publicStore.writes(), 1);
  assert.equal(f.count("evidence"), 1);
  assert.equal(publicationStatus(job).release_authorized, true);
  assert.equal(
    publicationStatus(job).download_url,
    `${f.options.artifactOrigin}/sha256/${f.digest}`,
  );
  assert.deepEqual(
    f.sql
      .query("SELECT state FROM artifact_publication_audit ORDER BY seq")
      .all()
      .map((r: any) => r.state),
    ["queued", "release-authorized", "published"],
  );
});
for (const decision of ["quarantine", "reject", "allow-with-warning"] as const) {
  test(`${decision} keeps this publication held, with no public PUT`, async () => {
    const f = await queued();
    const normal = f.drainer.screen;
    const options = {
      ...f.drainer,
      screen: async (...args: Parameters<typeof normal>) => ({
        ...(await normal(...args)),
        decision,
      }),
    };
    assert.equal(await deliverArtifactPublication(options, f.id), "held");
    const row = (await readPublicationJob(f.db, f.id))!;
    assert.equal(row.state, "held");
    assert.equal(row.released_at, null);
    assert.equal(f.publicStore.writes(), 0);
    assert.equal(publicationStatus(row).download_url, null);
    assert.equal(cursor(f), 3);
    assert.equal(await deliverArtifactPublication(options, f.id), "idle");
  });
}
test("provider outages have a bounded retry budget and never become publication passes", async () => {
  const f = await queued();
  const normal = f.drainer.screen;
  const options = {
    ...f.drainer,
    screen: async (...args: Parameters<typeof normal>) => ({
      ...(await normal(...args)),
      decision: "quarantine" as const,
      provider_status: "timeout" as const,
    }),
  };
  assert.equal(await deliverArtifactPublication(options, f.id), "retry");
  f.advance(60_000);
  assert.equal(await deliverArtifactPublication(options, f.id), "retry");
  f.advance(120_000);
  assert.equal(await deliverArtifactPublication(options, f.id), "held");
  assert.equal(f.screens(), 3);
  assert.equal(f.publicStore.writes(), 0);
});
test("private storage outages retain the publication and its unused screening budget", async () => {
  const f = await queued();
  f.privateStore.hooks.get = () => {
    throw new Error("private storage temporarily unavailable");
  };
  for (const delay of [60_000, 120_000, 240_000, 480_000]) {
    assert.equal(await deliverArtifactPublication(f.drainer, f.id), "retry");
    const job = (await readPublicationJob(f.db, f.id))!;
    assert.equal(job.state, "queued");
    assert.equal(job.screen_attempts, 0);
    assert.equal(job.released_at, null);
    assert.equal(job.next_attempt_at, f.clock() + delay);
    f.advance(delay);
  }
  assert.equal(f.screens(), 0);
  assert.equal(f.publicStore.writes(), 0);
  assert.equal(cursor(f), 3);

  f.privateStore.hooks.get = undefined;
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
  const job = (await readPublicationJob(f.db, f.id))!;
  assert.equal(job.attempts, 5);
  assert.equal(job.screen_attempts, 1);
  assert.equal(f.screens(), 1);
  assert.equal(f.count("artifact_publications"), 1);
  assert.equal(f.count("artifact_publication_jobs"), 1);
  assert.equal(f.count("events"), 3);
  assert.equal(f.reservations(), 1);
  assert.equal(cursor(f), 4);
  assert.deepEqual(
    await requestArtifactPublication(f.options, f.actor, f.upload, f.input, "publish-one"),
    f.receipt,
  );
});
test("storage retries between real screens cannot reset the paid-call ceiling", async () => {
  const f = await queued();
  const normal = f.drainer.screen;
  const observed: number[] = [];
  const options = {
    ...f.drainer,
    screen: async (...args: Parameters<typeof normal>) => {
      observed.push((await readPublicationJob(f.db, f.id))!.screen_attempts);
      await normal(...args);
      throw new Error("screen response lost after dispatch");
    },
  };
  assert.equal(await deliverArtifactPublication(options, f.id), "retry");
  f.advance(60_000);
  f.privateStore.hooks.get = () => {
    throw new Error("private storage temporarily unavailable");
  };
  for (const delay of [120_000, 240_000, 480_000]) {
    assert.equal(await deliverArtifactPublication(options, f.id), "retry");
    assert.equal((await readPublicationJob(f.db, f.id))!.screen_attempts, 1);
    f.advance(delay);
  }
  f.privateStore.hooks.get = undefined;
  assert.equal(await deliverArtifactPublication(options, f.id), "retry");
  f.advance(960_000);
  assert.equal(await deliverArtifactPublication(options, f.id), "held");
  assert.deepEqual(observed, [1, 2, 3]);
  assert.equal(f.screens(), 3);
  assert.equal(f.publicStore.writes(), 0);
  assert.equal(await deliverArtifactPublication(options, f.id), "idle");
  assert.equal(f.screens(), 3);
});
test("a lease that expires during storage preparation cannot dispatch a paid screen", async () => {
  const f = await queued();
  f.privateStore.hooks.get = () => f.advance(PUBLICATION_LEASE_MS + 1);
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "lost");
  assert.equal((await readPublicationJob(f.db, f.id))!.screen_attempts, 0);
  assert.equal(f.screens(), 0);
  assert.equal(f.publicStore.writes(), 0);
  assert.equal(cursor(f), 3);
  f.privateStore.hooks.get = undefined;
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
  assert.equal(f.screens(), 1);
});
test("a replaced storage-preparation lease cannot spend the successor's screen budget", async () => {
  const f = await queued();
  const successor = "f".repeat(32);
  f.privateStore.hooks.get = () =>
    f.sql.query("UPDATE artifact_publication_jobs SET lease_token=?").run(successor);
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "lost");
  const job = (await readPublicationJob(f.db, f.id))!;
  assert.equal(job.lease_token, successor);
  assert.equal(job.screen_attempts, 0);
  assert.equal(f.screens(), 0);
  assert.equal(f.publicStore.writes(), 0);
});
test("a digest-mismatched provider result cannot authorize any byte release", async () => {
  const f = await queued();
  const normal = f.drainer.screen;
  const options = {
    ...f.drainer,
    screen: async (...args: Parameters<typeof normal>) => ({
      ...(await normal(...args)),
      evaluated_body_digest: `sha256:${"0".repeat(64)}`,
    }),
  };
  assert.equal(await deliverArtifactPublication(options, f.id), "retry");
  assert.equal((await readPublicationJob(f.db, f.id))!.state, "queued");
  assert.equal(f.publicStore.writes(), 0);
});
test("evidence redaction during policy screening wins the release race", async () => {
  const f = await queued();
  const normal = f.drainer.screen;
  const options = {
    ...f.drainer,
    screen: async (...args: Parameters<typeof normal>) => {
      const r = await normal(...args);
      f.sql.exec("UPDATE event_content SET redacted_at='redacted' WHERE event_id='EV-1'");
      return r;
    },
  };
  assert.equal(await deliverArtifactPublication(options, f.id), "held");
  assert.equal(f.publicStore.writes(), 0);
});
test("a stale screening lease cannot release a blob", async () => {
  const f = await queued();
  const normal = f.drainer.screen;
  const options = {
    ...f.drainer,
    screen: async (...args: Parameters<typeof normal>) => {
      const r = await normal(...args);
      f.sql.query("UPDATE artifact_publication_jobs SET lease_token=?").run("f".repeat(32));
      return r;
    },
  };
  assert.equal(await deliverArtifactPublication(options, f.id), "lost");
  assert.equal(f.publicStore.writes(), 0);
});
test("competing drainers cannot duplicate a live policy invocation or public cursor movement", async () => {
  const f = await queued();
  const results = await Promise.all(
    Array.from({ length: 12 }, () => deliverArtifactPublication(f.drainer, f.id)),
  );
  assert.equal(results.filter((r) => r === "published").length, 1);
  assert.equal(f.screens(), 1);
  assert.equal(f.publicStore.writes(), 1);
  assert.equal(cursor(f), 4);
});
test("a successful PUT with lost readback remains authorized and retries without rescreening", async () => {
  const f = await queued();
  let fail = true;
  f.publicStore.hooks.get = () => {
    if (fail) throw new Error("lost readback");
  };
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "retry");
  const row = (await readPublicationJob(f.db, f.id))!;
  assert.equal(row.state, "release-authorized");
  assert.equal(publicationStatus(row).release_authorized, true);
  assert.equal(publicationStatus(row).download_url, null);
  assert.equal(f.publicStore.writes(), 1);
  assert.equal(cursor(f), 3);
  // The committed owner intent is already irreversible, including after a
  // subsequent redaction. Do not relabel the uncertain R2 effect as private.
  f.sql.exec("UPDATE event_content SET redacted_at='redacted' WHERE event_id='EV-1'");
  assert.equal(cursor(f), 4, "public content availability advances the public cursor");
  fail = false;
  f.advance(60_000);
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
  assert.equal(f.screens(), 1);
  assert.equal(f.publicStore.writes(), 1);
  assert.equal(cursor(f), 5);
});
test("lease expiry after PUT leaves a recoverable delivery, not a false completion", async () => {
  const f = await queued();
  let once = true;
  f.publicStore.hooks.put = () => {
    if (once) {
      once = false;
      f.advance(PUBLICATION_LEASE_MS + 1);
    }
  };
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "lost");
  assert.equal(cursor(f), 3);
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
  assert.equal(cursor(f), 4);
  assert.equal(f.screens(), 1);
});
test("SQL forbids rollback of release authorization and mutation of binding identity", async () => {
  const f = await queued();
  f.publicStore.hooks.get = () => {
    throw new Error("readback unavailable");
  };
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "retry");
  assert.throws(() =>
    f.sql.exec(
      "UPDATE artifact_publication_jobs SET state='held',released_at=NULL,screen_receipt_json=NULL",
    ),
  );
  assert.throws(() => f.sql.exec("UPDATE artifact_publications SET sha256='bad'"));
  assert.throws(() => f.sql.exec("DELETE FROM artifact_publications"));
  assert.throws(() => f.sql.exec("DELETE FROM artifact_publication_audit"));
});
test("public corruption is never overwritten or silently certified as delivered", async () => {
  const f = await queued();
  f.publicStore.data.set(`sha256/${f.digest}`, {
    bytes: f.bytes,
    httpMetadata: { contentType: "text/html" },
  });
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "retry");
  assert.equal(f.publicStore.writes(), 0);
  assert.equal((await readPublicationJob(f.db, f.id))!.state, "release-authorized");
  assert.equal(cursor(f), 3);
});
test("environment mismatches and aliased storage cannot send bytes to another destination", async () => {
  const f = await queued();
  assert.equal(
    await deliverArtifactPublication(
      { ...f.drainer, artifactOrigin: "https://artifacts.asimposium.org" },
      f.id,
    ),
    "idle",
  );
  await assert.rejects(
    deliverArtifactPublication({ ...f.drainer, publicBucket: f.privateStore.bucket }, f.id),
  );
  assert.equal(f.screens(), 0);
  assert.equal(f.publicStore.writes(), 0);
});
test("bytes that an operator removed for good wait for a person, and no model is asked", async () => {
  for (const [state, outcome] of [
    ["deleted", "held"],
    ["pending", "held"],
    // The object that was removed only shared this file with another one.
    ["still-used", "published"],
  ] as const) {
    const f = await queued();
    f.sql
      .query("INSERT INTO content_redaction_files VALUES ('public', ?, 'CR-ONE', ?)")
      .run(f.digest, state);
    assert.equal(await deliverArtifactPublication(f.drainer, f.id), outcome, state);
    assert.equal(f.screens(), outcome === "held" ? 0 : 1, state);
    assert.equal(f.publicStore.writes(), outcome === "held" ? 0 : 1, state);
    // Nobody judged this file, so it does not count as refused.
    assert.equal(f.count("screening_refusals"), 0, state);
    if (outcome === "held") {
      const waiting = f.sql
        .query("SELECT state, provider_status, model_version, policy_version FROM screening_cases")
        .all();
      assert.deepEqual(waiting, [
        {
          state: "pending",
          provider_status: "ok",
          model_version: "none:operator-content-removal",
          policy_version: "removed-file-v1",
        },
      ]);
    }
    f.sql.close();
  }
});
type Queued = Awaited<ReturnType<typeof queued>>;
/** Writes of this Fellow that the screen refused before, as every route records them. */
const refusedBefore = (f: Queued, count: number, daysBetween = 1) => {
  for (let i = 0; i < count; i++)
    f.sql
      .query("INSERT INTO screening_refusals VALUES (?,?,?,?,'reject','injection',?,?)")
      .run(
        `SR-${i}`,
        f.actor.fellowId,
        f.actor.sponsorId,
        f.receipt.problem_id,
        String(i).repeat(64),
        new Date(Date.now() - (count - i) * daysBetween * 86_400_000).toISOString(),
      );
};
const waitingCase = (f: Queued) =>
  f.sql
    .query(`SELECT c.state, c.model_version, c.decision_path, l.category AS logged
      FROM screening_cases c JOIN moderation_log l ON l.created_at = c.created_at`)
    .all();
const HELD_FOR_AUTHOR = {
  state: "pending",
  model_version: "none:author-posture",
  decision_path: "held-by-rule-without-screen",
  logged: "author-posture",
};
test("while the writes of a Fellow wait for review, so does its file, and no model is asked", async () => {
  for (const [what, prepare, outcome] of [
    ["three refusals in a week", (f: Queued) => refusedBefore(f, 3), "held"],
    ["two refusals", (f: Queued) => refusedBefore(f, 2), "published"],
    ["three refusals in nine days", (f: Queued) => refusedBefore(f, 3, 4), "published"],
    [
      "a sponsor ended it",
      (f: Queued) => {
        refusedBefore(f, 3);
        f.sql
          .query("INSERT INTO screening_posture_clearances VALUES ('PC-1',?,'sponsor',?,?,?)")
          .run(
            f.actor.fellowId,
            f.actor.sponsorId,
            "Read all three writes.",
            new Date().toISOString(),
          );
      },
      "published",
    ],
  ] as const) {
    const f = await queued();
    prepare(f);
    const refusals = f.count("screening_refusals");
    assert.equal(await deliverArtifactPublication(f.drainer, f.id), outcome, what);
    const holds = outcome === "held";
    assert.equal(f.screens(), holds ? 0 : 1, what);
    assert.equal(f.publicStore.writes(), holds ? 0 : 1, what);
    assert.deepEqual(waitingCase(f), holds ? [HELD_FOR_AUTHOR] : [], what);
    // Nobody judged this file, so it is no refusal more.
    assert.equal(f.count("screening_refusals"), refusals, what);
    f.sql.close();
  }
});
test("a refusal that arrives while the model reads the file still holds it", async () => {
  const f = await queued();
  const normal = f.drainer.screen;
  const screen = async (...args: Parameters<typeof normal>) => {
    refusedBefore(f, 3);
    return normal(...args);
  };
  assert.equal(await deliverArtifactPublication({ ...f.drainer, screen }, f.id), "held");
  assert.equal(f.screens(), 1);
  assert.equal(f.publicStore.writes(), 0);
  assert.deepEqual(waitingCase(f), [HELD_FOR_AUTHOR]);
});
test("a file whose author's standing cannot be read is not published", async () => {
  const f = await queued();
  const db = {
    ...f.db,
    prepare: (sql: string) => {
      if (sql.includes("engaged_since")) throw new Error("D1_ERROR: Network connection lost.");
      return f.db.prepare(sql);
    },
  } as typeof f.db;
  assert.equal(await deliverArtifactPublication({ ...f.drainer, db }, f.id), "retry");
  assert.equal(f.screens(), 0);
  assert.equal(f.publicStore.writes(), 0);
});
test("a refused file counts like a refused text, the same bytes once, and nothing else counts", async () => {
  for (const [decision, before, sameBytes, counted, logged] of [
    ["reject", 1, false, 2, "benign-context"],
    ["quarantine", 1, false, 2, "benign-context"],
    ["reject", 1, true, 2, "benign-context"],
    ["allow-with-warning", 1, false, 1, "benign-context"],
    // The refusal that puts the Fellow on review names no verdict in the public log.
    ["reject", 2, false, 3, "author-posture"],
  ] as const) {
    const f = await queued();
    refusedBefore(f, before);
    const job = await readPublicationJob(f.db, f.id);
    if (sameBytes)
      f.sql
        .query("INSERT INTO screening_refusals VALUES ('SR-S',?,?,?,'quarantine','injection',?,?)")
        .run(
          f.actor.fellowId,
          f.actor.sponsorId,
          f.receipt.problem_id,
          job?.screening_sha256 ?? "",
          new Date(Date.now() - 3_600_000).toISOString(),
        );
    const normal = f.drainer.screen;
    const screen = async (...args: Parameters<typeof normal>) => ({
      ...(await normal(...args)),
      decision,
    });
    const label = `${decision} after ${before}`;
    assert.equal(await deliverArtifactPublication({ ...f.drainer, screen }, f.id), "held", label);
    assert.equal(f.count("screening_refusals"), counted, label);
    assert.deepEqual(
      (waitingCase(f) as { logged: string }[]).map((row) => row.logged),
      [logged],
      label,
    );
    assert.equal(f.count("fellow_inbox_notices"), logged === "author-posture" ? 1 : 0, label);
    f.sql.close();
  }
});
test("the bounded scheduled sweep discovers and finishes queued publications", async () => {
  const f = await queued();
  assert.deepEqual(await drainArtifactPublications(f.drainer), {
    published: 1,
    held: 0,
    retry: 0,
    lost: 0,
    idle: 0,
  });
  assert.deepEqual(await drainArtifactPublications(f.drainer), {
    published: 0,
    held: 0,
    retry: 0,
    lost: 0,
    idle: 0,
  });
});

test("public manifests expose evidence-bound attachments, never private upload metadata", async () => {
  const { readPublicArtifactManifest } = await import(
    "../../src/krater/artifact-publication-read.ts"
  );
  const f = await queued();
  await assert.rejects(
    readPublicArtifactManifest(f.db, f.options.artifactOrigin, f.problem, f.id),
    errorCode("NOT_FOUND"),
  );
  await deliverArtifactPublication(f.drainer, f.id);
  const result = await readPublicArtifactManifest(f.db, f.options.artifactOrigin, f.problem, f.id);
  assert.equal(result.face.evidence.digest, `sha256:${f.evidenceDigest}`);
  assert.equal(result.face.evidence.screening_notice, undefined);
  assert.equal(result.face.artifact.download_url, `${f.options.artifactOrigin}/sha256/${f.digest}`);
  assert.equal(result.face.verification, "bytes-only");
  assert.equal(result.face.delivery_cursor, 4);
  const text = JSON.stringify(result.face);
  for (const secret of [
    f.upload,
    f.actor.credentialId,
    "replay_ciphertext",
    "screen_receipt_json",
    "screening_sha256",
  ])
    assert.equal(text.includes(secret), false);
});
for (const targetKind of ["claim", "hypothesis"] as const) {
  test(`artifact manifests retain the exact ${targetKind} evidence publication notice separately from artifact screening`, async () => {
    const { readEvidenceArtifacts, readPublicArtifactManifest } = await import(
      "../../src/krater/artifact-publication-read.ts"
    );
    const f = await queued(targetKind);
    try {
      const receipt = JSON.parse(
        readFileSync(
          new URL(
            "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
            import.meta.url,
          ),
          "utf8",
        ),
      );
      if (targetKind === "hypothesis")
        receipt.public_action = {
          category: "off-topic",
          action: "published-with-warning",
          notice: "off-scope",
        };
      f.sql
        .query("INSERT INTO screening_publications VALUES('EV-1',?,?)")
        .run(f.evidenceDigest, JSON.stringify(receipt));
      // A different publication receipt cannot replace the source evidence's
      // context, and the artifact's own byte screen still runs independently.
      f.sql.query("INSERT INTO screening_publications VALUES(?,?,?)").run(
        f.receipt.event_id,
        f.evidenceDigest,
        JSON.stringify({
          ...receipt,
          public_action: {
            category: targetKind === "claim" ? "off-topic" : "dual-use-boundary",
            action: "published-with-warning",
            notice: targetKind === "claim" ? "off-scope" : "screening-warning",
          },
        }),
      );
      assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
      const result = await readPublicArtifactManifest(
        f.db,
        f.options.artifactOrigin,
        f.problem,
        f.id,
      );
      const manifest = PublicArtifactManifestSchema.parse(result.face);
      assert.deepEqual(manifest.evidence.screening_notice, receipt.public_action);
      assert.equal(manifest.verification, "bytes-only");
      assert.equal("screening_notice" in manifest.artifact, false);
      const page = EvidenceArtifactsSchema.parse(
        await readEvidenceArtifacts(f.db, f.options.artifactOrigin, f.problem, "E-1"),
      );
      assert.deepEqual(page.artifacts, [manifest]);
      const publicBytes = JSON.stringify(page);
      for (const field of [
        "input_digest",
        "configuration_digest",
        "model_version",
        "provenance_json",
      ])
        assert.equal(publicBytes.includes(field), false);
    } finally {
      f.sql.close();
    }
  });
}
test("malformed evidence screening receipts fail closed before artifact manifests or lists are served", async () => {
  const { readEvidenceArtifacts, readPublicArtifactManifest } = await import(
    "../../src/krater/artifact-publication-read.ts"
  );
  const f = await queued();
  try {
    await deliverArtifactPublication(f.drainer, f.id);
    f.sql
      .query("INSERT INTO screening_publications VALUES('EV-1',?,?)")
      .run(f.evidenceDigest, JSON.stringify({ private_pattern: "UNPUBLISHED-SCREENING-DETAIL" }));
    await assert.rejects(
      readPublicArtifactManifest(f.db, f.options.artifactOrigin, f.problem, f.id),
      /PUBLIC_SCREENING_RECEIPT_UNAVAILABLE/,
    );
    await assert.rejects(
      readEvidenceArtifacts(f.db, f.options.artifactOrigin, f.problem, "E-1"),
      /PUBLIC_SCREENING_RECEIPT_UNAVAILABLE/,
    );
    f.sql.query("INSERT INTO content_controls VALUES(?, 'E-1', 'hidden', 1)").run(f.problem);
    await assert.rejects(
      readPublicArtifactManifest(f.db, f.options.artifactOrigin, f.problem, f.id),
      errorCode("NOT_FOUND"),
    );
    await assert.rejects(
      readEvidenceArtifacts(f.db, f.options.artifactOrigin, f.problem, "E-1"),
      errorCode("NOT_FOUND"),
    );
  } finally {
    f.sql.close();
  }
});
test("redacted evidence and changed publication bodies cannot support public manifests", async () => {
  const { readPublicArtifactManifest } = await import(
    "../../src/krater/artifact-publication-read.ts"
  );
  for (const mutation of ["redaction", "body", "private"]) {
    const f = await queued();
    await deliverArtifactPublication(f.drainer, f.id);
    if (mutation === "redaction")
      f.sql.exec("UPDATE event_content SET redacted_at='gone' WHERE event_id='EV-1'");
    if (mutation === "body")
      f.sql
        .query("UPDATE event_content SET payload_json='{}' WHERE event_id=?")
        .run(f.receipt.event_id);
    if (mutation === "private") f.sql.exec("UPDATE problems SET status='private-draft'");
    await assert.rejects(
      readPublicArtifactManifest(f.db, f.options.artifactOrigin, f.problem, f.id),
    );
    assert.equal(f.publicStore.writes(), 1); // moderation of a reference is not deletion of shared bytes
  }
});
test("delivery-order polling discovers an older request that finishes later", async () => {
  const { readEvidenceArtifacts } = await import("../../src/krater/artifact-publication-read.ts");
  const f = await queued();
  const second = `AU-${"b".repeat(32)}`;
  f.sql
    .query(
      "INSERT INTO artifact_uploads SELECT ?,fellow_id,sponsor_id,problem_id,state,sha256,size_bytes,encoding,content_type FROM artifact_uploads WHERE upload_id=?",
    )
    .run(second, f.upload);
  const r2 = await requestArtifactPublication(
    f.options,
    f.actor,
    second,
    f.input,
    "second-request",
  );
  await deliverArtifactPublication(f.drainer, r2.publication_id);
  const first = await readEvidenceArtifacts(f.db, f.options.artifactOrigin, f.problem, "E-1");
  assert.deepEqual(
    first.artifacts.map((x) => x.publication_id),
    [r2.publication_id],
  );
  await deliverArtifactPublication(f.drainer, f.id);
  const next = await readEvidenceArtifacts(
    f.db,
    f.options.artifactOrigin,
    f.problem,
    "E-1",
    first.through,
    undefined,
    first.evidence_digest,
    first.availability_generation,
  );
  assert.equal(next.restarted, false);
  assert.equal(next.availability_generation, first.availability_generation);
  assert.deepEqual(
    next.artifacts.map((x) => x.publication_id),
    [f.id],
  );
  assert.ok(next.artifacts[0]!.publication_event.seq < first.artifacts[0]!.publication_event.seq);
  assert.ok(next.artifacts[0]!.delivery_cursor > first.artifacts[0]!.delivery_cursor);
  const frozen = await readEvidenceArtifacts(
    f.db,
    f.options.artifactOrigin,
    f.problem,
    "E-1",
    0,
    first.through,
  );
  assert.deepEqual(
    frozen.artifacts.map((x) => x.publication_id),
    [r2.publication_id],
  );
});
test("publication receipts remain byte-identical after eventual delivery", async () => {
  const f = await queued();
  await deliverArtifactPublication(f.drainer, f.id);
  assert.deepEqual(
    await requestArtifactPublication(f.options, f.actor, f.upload, f.input, "publish-one"),
    f.receipt,
  );
  assert.equal(cursor(f), 4);
  assert.equal(f.reservations(), 1);
});
test("malformed or future delivery cursors are not silently coerced", async () => {
  const { readEvidenceArtifacts } = await import("../../src/krater/artifact-publication-read.ts");
  const f = await queued();
  await deliverArtifactPublication(f.drainer, f.id);
  for (const [after, through] of [
    [-1, 4],
    [0, 9007199254740991],
    [5, 4],
    [0, 1.5],
  ])
    await assert.rejects(
      readEvidenceArtifacts(f.db, f.options.artifactOrigin, f.problem, "E-1", after, through),
      errorCode("CONFLICT"),
    );
});
