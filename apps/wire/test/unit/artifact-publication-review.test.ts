import { test } from "bun:test";
import assert from "node:assert/strict";
import {
  ArtifactPublicationRetryReceiptSchema,
  ArtifactPublicationRetryRequestSchema,
  ArtifactPublicationStatusSchema,
} from "@asimposium/contracts/artifact-publications";
import { validatedProblem } from "../../src/http/envelope.ts";
import {
  handleArtifactPublicationHttp,
  type PublicationHttpOperations,
} from "../../src/krater/artifact-publication-http.ts";
import {
  deliverArtifactPublication,
  drainArtifactPublications,
  PUBLICATION_LEASE_MS,
} from "../../src/krater/artifact-publication-outbox.ts";
import { retryArtifactPublication } from "../../src/krater/artifact-publication-retry.ts";
import {
  artifactPublicationReviewReceiptValid,
  openArtifactPublicationReview,
  reconcileArtifactPublicationReviews,
} from "../../src/krater/artifact-publication-review.ts";
import {
  publicationHash,
  publicationStatus,
  readPublicationJob,
  requestArtifactPublication,
} from "../../src/krater/artifact-publication-store.ts";
import { readArtifactManifest } from "../../src/krater/artifact-store.ts";
import {
  decideScreeningAppeal,
  submitScreeningAppeal,
} from "../../src/moderation/appeals-store.ts";
import {
  operatorQuarantineCase,
  operatorQuarantineQueue,
} from "../../src/moderation/operator-http.ts";
import { decideScreeningCase } from "../../src/moderation/store.ts";
import { publicationFixture } from "./artifact-publication-fixture.ts";

async function queued() {
  const f = await publicationFixture();
  const receipt = await requestArtifactPublication(
    f.options,
    f.actor,
    f.upload,
    f.input,
    "publish",
  );
  const options = {
    ...f.options,
    readUpload: (actor: typeof f.actor, id: string, at: number) =>
      readArtifactManifest(f.db, actor, id, at),
  };
  return { ...f, options, id: receipt.publication_id };
}
type Fixture = Awaited<ReturnType<typeof queued>>;
const job = async (f: Fixture) => {
  const result = await readPublicationJob(f.db, f.id);
  assert.ok(result);
  return result;
};
async function hold(
  f: Fixture,
  decision: "quarantine" | "reject" | "allow-with-warning" = "quarantine",
) {
  assert.equal(
    await deliverArtifactPublication(
      {
        ...f.drainer,
        screen: async (j, c) => ({
          ...(await f.drainer.screen(j, c)),
          decision,
          coarse_category: "dual-use-boundary",
        }),
      },
      f.id,
    ),
    "held",
  );
  const row = await job(f);
  assert.ok(row.review_case_id);
  return row.review_case_id;
}
async function approve(f: Fixture) {
  const row = await job(f);
  assert.ok(row.review_case_id);
  const decision = await decideScreeningCase(f.db, "operator-one", {
    caseId: row.review_case_id,
    decision: "release",
    reason: "The complete immutable artifact is legitimate reproducible research.",
  });
  assert.equal(decision.ok, true);
  return decision;
}
const retry = async (f: Fixture, key = "owner-consent", generation?: number, session = f.session) =>
  retryArtifactPublication(
    f.options,
    f.actor,
    f.id,
    {
      session_id: session,
      expected_retry_generation: generation ?? (await job(f)).retry_generation,
    },
    key,
  );
function control(f: Fixture, target = f.targetId, visibility = "hidden") {
  f.sql
    .query(`INSERT INTO content_controls SELECT ?,?,?,COALESCE(MAX(version),0)+1
    FROM content_controls WHERE problem_id=? AND target_ref=?`)
    .run(f.problem, target, visibility, f.problem, target);
}

async function interruptScreens(f: Fixture, lostLease = false) {
  let calls = 0;
  const drainer = {
    ...f.drainer,
    screen: async (...args: Parameters<typeof f.drainer.screen>) => {
      await f.drainer.screen(...args);
      if (++calls === 3 && lostLease) f.advance(PUBLICATION_LEASE_MS + 1);
      throw new Error("screen response lost after dispatch");
    },
  };
  for (let n = 0; n < 3; n++) {
    assert.equal(
      await deliverArtifactPublication(drainer, f.id),
      n < 2 ? "retry" : lostLease ? "lost" : "held",
    );
    f.advance(3_600_000);
  }
  assert.equal(f.screens(), 3);
  assert.equal((await job(f)).last_screen_json, null);
}

for (const lostLease of [false, true]) {
  test(`exhausted ${lostLease ? "crashed lease" : "lost result"} reaches review, fresh consent and delivery without a fourth screen`, async () => {
    const f = await queued();
    await interruptScreens(f, lostLease);
    assert.equal((await job(f)).review_case_id, null);
    await assert.rejects(() => retry(f), /CONFLICT/);

    // The scheduled reconciler repairs already stranded work, including a
    // third paid dispatch whose Worker died before it could persist its hold.
    await drainArtifactPublications(f.drainer);
    await drainArtifactPublications(f.drainer);
    const held = await job(f);
    assert.equal(held.state, "held");
    assert.equal(held.last_screen_json, null);
    assert.equal(held.screen_attempts, 3);
    assert.ok(held.review_case_id);
    assert.equal(f.count("screening_cases"), 1);
    assert.equal(f.count("artifact_publication_reviews"), 1);
    const pending = ArtifactPublicationStatusSchema.parse(publicationStatus(held));
    assert.equal(pending.delivery, "held");
    if (pending.delivery !== "held") throw new Error("expected held status");
    assert.equal(pending.review?.state, "pending");
    assert.equal(pending.recovery, null);
    await assert.rejects(() => retry(f), /CONFLICT/);

    const response = await operatorQuarantineCase(f.db, held.review_case_id);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("cache-control"), "private, no-store");
    const detail = (await response.json()) as {
      item: Record<string, string>;
      outcome: string;
      candidate: { statement: string };
    };
    assert.equal(detail.item.decision_path, "artifact-screening-interrupted");
    for (const field of [
      "coarse_category",
      "provider_status",
      "model_version",
      "policy_version",
      "configuration_digest",
    ])
      assert.equal(detail.item[field], "not-recorded");
    assert.equal(detail.outcome, "provider-unavailable");
    assert.equal(await publicationHash(detail.candidate.statement), held.screening_sha256);
    const queue = await operatorQuarantineQueue(f.db);
    assert.equal(queue.status, 200);
    assert.ok(!(await queue.text()).includes("theorem example"));
    const witness = f.sql
      .query("SELECT observation_json FROM artifact_publication_reviews")
      .get() as { observation_json: string };
    const observation = JSON.parse(witness.observation_json);
    assert.equal(observation.version, "artifact-publication-interruption-v1");
    assert.equal(observation.result, "not-recorded");
    assert.equal(observation.screen_attempts, 3);
    assert.equal(observation.decision, undefined);
    assert.equal(observation.provider_status, undefined);
    assert.equal(observation.configuration_digest, undefined);
    assert.throws(
      () => f.sql.query("UPDATE artifact_publication_jobs SET screen_attempts=0").run(),
      /STATE_CONFLICT/,
    );

    await approve(f);
    await drainArtifactPublications(f.drainer);
    assert.equal((await job(f)).state, "held");
    assert.equal(f.publicStore.writes(), 0);
    const approved = ArtifactPublicationStatusSchema.parse(publicationStatus(await job(f)));
    assert.equal(approved.delivery, "held");
    if (approved.delivery !== "held") throw new Error("expected held status");
    assert.equal(approved.review?.state, "approved");
    assert.ok(approved.recovery);

    f.sql
      .query("UPDATE sessions SET closed_at=? WHERE session_id=?")
      .run(new Date(f.clock()).toISOString(), f.session);
    await assert.rejects(() => retry(f), /NOT_ALLOWED/);
    const session = `S-${"B".repeat(26)}`;
    f.sql
      .query(
        "INSERT INTO sessions(session_id,fellow_id,problem_id,opened_at,idle_close_at,closed_at) VALUES(?,?,?,?,?,NULL)",
      )
      .run(
        session,
        f.actor.fellowId,
        f.problem,
        new Date(f.clock() - 1000).toISOString(),
        new Date(f.clock() + 100000).toISOString(),
      );
    const accepted = ArtifactPublicationRetryReceiptSchema.parse(
      await retry(f, "recovered-owner-consent", 0, session),
    );
    assert.equal(accepted.initial_delivery, "release-authorized");
    assert.equal(accepted.publication_id, f.id);
    assert.equal(accepted.retry_generation, 0);
    const authorized = await job(f);
    assert.equal(authorized.last_screen_json, null);
    assert.equal(authorized.screen_attempts, 3);
    assert.equal(await artifactPublicationReviewReceiptValid(f.db, authorized), true);
    assert.deepEqual(
      f.sql.query("SELECT prior_last_screen_json FROM artifact_publication_review_releases").get(),
      { prior_last_screen_json: "null" },
    );
    assert.equal(f.publicStore.writes(), 0);
    assert.deepEqual(await retry(f, "recovered-owner-consent", 0, session), accepted);
    assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
    assert.equal((await job(f)).last_screen_json, null);
    assert.equal((await job(f)).screen_attempts, 3);
    assert.equal(f.screens(), 3);
    assert.equal(f.publicStore.writes(), 1);
    assert.equal(f.count("artifact_publication_review_releases"), 1);
    assert.equal(f.count("artifact_publications"), 1);
    assert.equal(f.count("artifact_publication_jobs"), 1);
    assert.equal(f.count("events"), 3);
    assert.equal(f.reservations(), 1);
  });
}

test("interrupted review waits for exhausted budget and the original live private bytes and evidence", async () => {
  const f = await queued();
  assert.equal(
    await openArtifactPublicationReview(f.db, f.drainer.privateBucket, f.id, f.clock()),
    false,
  );
  await interruptScreens(f);
  const key = `cas/sha256/${f.digest}`;
  const stored = f.privateStore.data.get(key);
  assert.ok(stored);
  f.privateStore.data.delete(key);
  await drainArtifactPublications(f.drainer);
  assert.equal(f.count("screening_cases"), 0);
  f.privateStore.data.set(key, stored);
  control(f);
  f.advance(3_600_000);
  await drainArtifactPublications(f.drainer);
  assert.equal(f.count("screening_cases"), 0);
  control(f, f.targetId, "visible");
  f.advance(3_600_000);
  await drainArtifactPublications(f.drainer);
  assert.equal(f.count("screening_cases"), 1);
  assert.equal(f.screens(), 3);
  assert.equal(f.publicStore.writes(), 0);
});

test("interrupted review registration refuses invented provider metadata and recovers the same case", async () => {
  const f = await queued();
  await interruptScreens(f);
  f.hooks.beforeRun = (sql) => {
    if (!sql.startsWith("INSERT INTO artifact_publication_reviews")) return;
    f.hooks.beforeRun = undefined;
    f.sql.query("UPDATE screening_cases SET provider_status='ok'").run();
  };
  await drainArtifactPublications(f.drainer);
  assert.equal(f.count("artifact_publication_reviews"), 0);
  assert.equal(f.count("screening_cases"), 1);
  f.sql.query("UPDATE screening_cases SET provider_status='not-recorded'").run();
  f.advance(60_000);
  await drainArtifactPublications(f.drainer);
  assert.equal(f.count("artifact_publication_reviews"), 1);
  assert.equal(f.count("screening_cases"), 1);
  assert.equal(f.screens(), 3);
  assert.equal(f.publicStore.writes(), 0);
});

test("reconciliation cannot turn an unexhausted operational hold into manual screening authority", async () => {
  const f = await queued();
  f.sql
    .query(
      "UPDATE artifact_publication_jobs SET state='held', failure_code='dependency-unavailable'",
    )
    .run();
  await reconcileArtifactPublicationReviews(
    f.db,
    f.drainer.privateBucket,
    f.drainer.artifactOrigin,
    f.clock(),
    4,
  );
  assert.equal(
    await openArtifactPublicationReview(f.db, f.drainer.privateBucket, f.id, f.clock()),
    false,
  );
  assert.equal(f.count("screening_cases"), 0);
  assert.equal(f.screens(), 0);
});

for (const decision of ["quarantine", "reject", "allow-with-warning"] as const) {
  test(`${decision} artifact hold exposes exact private operator material and requires fresh owner release`, async () => {
    const f = await queued(),
      caseId = await hold(f, decision);
    const initial = await job(f),
      observation = initial.last_screen_json;
    const pending = ArtifactPublicationStatusSchema.parse(publicationStatus(initial));
    assert.equal(pending.delivery, "held");
    if (pending.delivery !== "held") throw new Error("expected held status");
    assert.deepEqual(pending.review, {
      case_id: caseId,
      state: "pending",
      sponsor_case_path: `/v1/sponsors/screening-cases/${caseId}`,
    });
    assert.equal(pending.recovery, null);
    const queue = await operatorQuarantineQueue(f.db),
      detail = await operatorQuarantineCase(f.db, caseId);
    assert.equal(queue.status, 200);
    assert.equal(detail.status, 200);
    const operator = (await detail.json()) as { candidate: { kind: string; statement: string } };
    assert.equal(operator.candidate.kind, "artifact-publication");
    assert.equal(await publicationHash(operator.candidate.statement), initial.screening_sha256);
    assert.equal(
      JSON.parse(operator.candidate.statement).items[0].text,
      new TextDecoder().decode(f.bytes),
    );
    assert.ok(!(await queue.text()).includes("theorem example"));
    assert.ok(!JSON.stringify(pending).includes("theorem example"));
    assert.equal(f.publicStore.writes(), 0);
    await approve(f);
    const notice = f.sql
      .query("SELECT detail FROM fellow_inbox_notices ORDER BY seq DESC LIMIT 1")
      .get() as { detail: string };
    assert.match(notice.detail, /publication status.*current owned session/);
    const accepted = ArtifactPublicationRetryReceiptSchema.parse(await retry(f));
    assert.equal(accepted.initial_delivery, "release-authorized");
    assert.equal(accepted.retry_generation, 0);
    if (accepted.initial_delivery !== "release-authorized")
      throw new Error("expected reviewed release");
    assert.equal(accepted.review_case_id, caseId);
    assert.equal(f.publicStore.writes(), 0);
    const authorized = await job(f);
    assert.equal(authorized.state, "release-authorized");
    assert.equal(authorized.screen_attempts, 1);
    assert.equal(authorized.last_screen_json, observation);
    assert.ok(authorized.screen_receipt_json);
    assert.equal(
      JSON.parse(authorized.screen_receipt_json).version,
      "artifact-publication-operator-review-v1",
    );
    assert.equal(JSON.parse(authorized.screen_receipt_json).provider_status, undefined);
    assert.equal(await artifactPublicationReviewReceiptValid(f.db, authorized), true);
    assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
    assert.equal(f.screens(), 1);
    assert.equal(f.publicStore.writes(), 1);
    assert.equal(f.reservations(), 1);
    assert.equal(f.count("artifact_publication_review_releases"), 1);
    assert.deepEqual(await retry(f), accepted);
    assert.deepEqual(
      f.sql.query("SELECT state FROM artifact_publication_audit ORDER BY seq").all(),
      ["queued", "held", "release-authorized", "published"].map((state) => ({ state })),
    );
  });
}

test("exhausted three-call outage can be manually reviewed without another paid screen", async () => {
  const f = await queued();
  const drainer = {
    ...f.drainer,
    screen: async (
      j: Parameters<typeof f.drainer.screen>[0],
      c: Parameters<typeof f.drainer.screen>[1],
    ) => ({
      ...(await f.drainer.screen(j, c)),
      decision: "quarantine" as const,
      provider_status: "timeout" as const,
      coarse_category: "provider-unavailable",
    }),
  };
  for (let n = 0; n < 3; n++) {
    assert.equal(await deliverArtifactPublication(drainer, f.id), n === 2 ? "held" : "retry");
    f.advance(3_600_000);
  }
  assert.equal((await job(f)).screen_attempts, 3);
  await approve(f);
  await retry(f);
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
  assert.equal(f.screens(), 3);
  assert.equal((await job(f)).screen_attempts, 3);
});

test("operator consent retains generation eight after all source recoveries", async () => {
  const f = await queued();
  for (let generation = 0; generation < 8; generation++) {
    control(f);
    assert.equal(await deliverArtifactPublication(f.drainer, f.id), "held");
    control(f, f.targetId, "visible");
    f.advance(1);
    const receipt = await retry(f, `binding-${generation}`, generation);
    assert.equal(receipt.initial_delivery, "queued");
  }
  await hold(f);
  await approve(f);
  const receipt = ArtifactPublicationRetryReceiptSchema.parse(
    await retry(f, "final-owner-consent", 8),
  );
  assert.equal(receipt.retry_generation, 8);
  assert.equal(receipt.initial_delivery, "release-authorized");
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
  assert.equal(f.count("artifact_publication_retries"), 8);
  assert.deepEqual(
    f.sql
      .query(
        "SELECT state FROM artifact_publication_retry_audit WHERE retry_generation=8 ORDER BY seq",
      )
      .all(),
    ["queued", "held", "release-authorized", "published"].map((state) => ({ state })),
  );
});

for (const interrupted of [false, true]) {
  test(`${interrupted ? "interrupted" : "screened"} model-only released case cannot masquerade as operator approval`, async () => {
    const f = await queued();
    if (interrupted) {
      await interruptScreens(f);
      await drainArtifactPublications(f.drainer);
    } else await hold(f);
    const caseId = (await job(f)).review_case_id;
    assert.ok(caseId);
    f.sql
      .query(
        "UPDATE screening_cases SET state='released',decided_at=?,decided_by='platform:model',decision_reason=? WHERE case_id=?",
      )
      .run(new Date().toISOString(), "A model-only decision is not operator review.", caseId);
    const status = ArtifactPublicationStatusSchema.parse(publicationStatus(await job(f)));
    assert.equal(status.delivery, "held");
    if (status.delivery !== "held") throw new Error("expected held");
    assert.equal(status.review?.state, "unavailable");
    assert.equal(status.recovery, null);
    await assert.rejects(() => retry(f), /CONFLICT/);
    assert.equal(f.publicStore.writes(), 0);
  });
}

for (const state of ["rejected", "superseded"] as const) {
  test(`${state} artifact case cannot release bytes`, async () => {
    const f = await queued(),
      caseId = await hold(f);
    if (state === "rejected")
      await decideScreeningCase(f.db, "operator-one", {
        caseId,
        decision: "confirm_rejection",
        reason: "The complete material remains inappropriate for publication.",
      });
    else {
      // Seed a historical supersession. Live writers must recheck the hold
      // inside the publication transaction before making this transition.
      f.sql
        .query(`UPDATE screening_cases SET state='superseded', decided_at=?,
          decided_by='platform:symposiarch', decision_reason='Historical supersession.'
          WHERE case_id=? AND state='pending'`)
        .run(new Date().toISOString(), caseId);
    }
    assert.equal((await job(f)).review_state, state);
    await assert.rejects(() => retry(f), /CONFLICT/);
    assert.equal(f.count("artifact_publication_review_releases"), 0);
    assert.equal(f.publicStore.writes(), 0);
  });
}

test("independent operator appeal release preserves the original rejection and both audits", async () => {
  const f = await queued(),
    caseId = await hold(f);
  await decideScreeningCase(f.db, "operator-one", {
    caseId,
    decision: "confirm_rejection",
    reason: "The initial reviewer confirmed a contextual policy hold.",
  });
  const appeal = await submitScreeningAppeal(
    f.db,
    f.actor.sponsorId,
    {
      case_id: caseId,
      statement: "The complete artifact contains a benign and reproducible research example.",
    },
    "sponsor-appeal",
  );
  await decideScreeningAppeal(
    f.db,
    "operator-two",
    {
      appeal_id: appeal.appeal_id,
      decision: "release",
      reason: "Independent review of the complete artifact confirms legitimate research.",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    },
    "appeal-decision",
  );
  assert.equal((await job(f)).review_state, "approved");
  const notice = f.sql
    .query("SELECT detail FROM fellow_inbox_notices ORDER BY seq DESC LIMIT 1")
    .get() as { detail: string };
  assert.match(notice.detail, /publication status.*current owned session/);
  await retry(f);
  const release = (await job(f)).screen_receipt_json;
  assert.ok(release);
  const receipt = JSON.parse(release);
  assert.equal(receipt.decision_kind, "operator-appeal");
  assert.equal(f.count("operator_audit"), 2);
  assert.equal(
    (
      f.sql.query("SELECT state FROM screening_cases WHERE case_id=?").get(caseId) as {
        state: string;
      }
    ).state,
    "rejected",
  );
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
  assert.equal(f.screens(), 1);
});

test("same-key concurrent consent replays once and competing keys cannot duplicate authorization", async () => {
  const f = await queued();
  await hold(f);
  await approve(f);
  const activity = () =>
    f.sql
      .query<{ last_activity_at: string | null }, [string]>(
        "SELECT last_activity_at FROM sessions WHERE session_id=?",
      )
      .get(f.session)!.last_activity_at;
  const quiet = () => f.sql.query("UPDATE sessions SET last_activity_at=NULL").run();
  quiet();
  const receipts = await Promise.all(Array.from({ length: 12 }, () => retry(f)));
  assert.ok(activity(), "fresh owner consent is work in its session (ejsx.10)");
  quiet();
  assert.equal(new Set(receipts.map((r) => JSON.stringify(r))).size, 1);
  assert.equal(f.count("artifact_publication_review_releases"), 1);
  await assert.rejects(() => retry(f, "other-key"), /CONFLICT/);
  await assert.rejects(() => retry(f, "owner-consent", 1), /CONFLICT/);
  assert.deepEqual(await retry(f), receipts[0]);
  assert.equal(activity(), null, "a refused consent and a replay are not");
  assert.equal(f.publicStore.writes(), 0);
});

test("approved artifact accepts a replacement active session and replays after session closure", async () => {
  const f = await queued();
  await hold(f);
  await approve(f);
  f.sql
    .query("UPDATE sessions SET closed_at=? WHERE session_id=?")
    .run(new Date(f.clock()).toISOString(), f.session);
  await assert.rejects(() => retry(f), /NOT_ALLOWED/);
  const session = `S-${"B".repeat(26)}`;
  f.sql
    .query(
      "INSERT INTO sessions(session_id,fellow_id,problem_id,opened_at,idle_close_at,closed_at) VALUES(?,?,?,?,?,NULL)",
    )
    .run(
      session,
      f.actor.fellowId,
      f.problem,
      new Date(f.clock() - 1000).toISOString(),
      new Date(f.clock() + 100000).toISOString(),
    );
  const receipt = await retry(f, "owner-consent", 0, session);
  f.sql
    .query("UPDATE sessions SET closed_at=? WHERE session_id=?")
    .run(new Date(f.clock()).toISOString(), session);
  assert.deepEqual(await retry(f, "owner-consent", 0, session), receipt);
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
});

for (const change of [
  "bytes",
  "missing-bytes",
  "evidence",
  "target",
  "publication",
  "private",
  "withdrawn",
  "hidden",
  "revoked",
  "membership",
  "sponsor",
] as const) {
  test(`approval cannot release after ${change} changes`, async () => {
    const f = await queued();
    await hold(f);
    await approve(f);
    if (change === "bytes") {
      const stored = f.privateStore.data.get(`cas/sha256/${f.digest}`);
      assert.ok(stored);
      stored.bytes = new TextEncoder().encode("changed content");
    }
    if (change === "missing-bytes") f.privateStore.data.delete(`cas/sha256/${f.digest}`);
    if (change === "evidence")
      f.sql.query("UPDATE event_content SET payload_json='{}' WHERE event_id='EV-1'").run();
    if (change === "target")
      f.sql.query("UPDATE event_content SET payload_json='{}' WHERE event_id=?").run(f.targetEvent);
    if (change === "publication")
      f.sql
        .query("UPDATE event_content SET payload_json='{}' WHERE event_id=?")
        .run((await job(f)).event_id);
    if (change === "private") f.sql.query("UPDATE problems SET status='private-draft'").run();
    if (change === "withdrawn")
      f.sql.query("INSERT INTO scientific_withdrawals VALUES('EV-1')").run();
    if (change === "hidden") control(f);
    if (change === "revoked") f.sql.query("UPDATE fellow_tokens SET revoked_at=?").run(f.clock());
    if (change === "membership") f.sql.query("DELETE FROM problem_memberships").run();
    if (change === "sponsor")
      f.sql.query("UPDATE enrollment_fellows SET sponsor_id='different-sponsor'").run();
    await assert.rejects(() => retry(f));
    assert.equal((await job(f)).state, "held");
    assert.equal(f.count("artifact_publication_review_releases"), 0);
    assert.equal(f.publicStore.writes(), 0);
  });
}

for (const interrupted of [false, true]) {
  for (const change of ["source", "session", "revoke", "privacy"] as const) {
    test(`commit-time ${change} race refuses ${interrupted ? "interrupted" : "screened"} reviewed release and its consent receipt`, async () => {
      const f = await queued();
      if (interrupted) {
        await interruptScreens(f);
        await drainArtifactPublications(f.drainer);
      } else await hold(f);
      await approve(f);
      f.hooks.beforeRun = (sql) => {
        if (!sql.startsWith("INSERT INTO artifact_publication_review_releases")) return;
        f.hooks.beforeRun = undefined;
        if (change === "source")
          f.sql.query("UPDATE event_content SET payload_json='{}' WHERE event_id='EV-1'").run();
        if (change === "session") f.sql.query("UPDATE sessions SET closed_at='closed'").run();
        if (change === "revoke")
          f.sql.query("UPDATE fellow_tokens SET revoked_at=?").run(f.clock());
        if (change === "privacy") f.sql.query("UPDATE problems SET status='private-draft'").run();
      };
      await assert.rejects(() => retry(f));
      assert.equal((await job(f)).state, "held");
      assert.equal(f.count("artifact_publication_review_releases"), 0);
      assert.equal(f.publicStore.writes(), 0);
    });
  }
}

test("a crash before case registration is repaired once without another screen", async () => {
  const f = await queued();
  let interrupted = true;
  f.hooks.beforeRun = (sql) => {
    if (interrupted && sql.startsWith("INSERT INTO artifact_publication_reviews")) {
      interrupted = false;
      throw new Error("modeled interruption");
    }
  };
  await deliverArtifactPublication(
    {
      ...f.drainer,
      screen: async (j, c) => ({
        ...(await f.drainer.screen(j, c)),
        decision: "quarantine" as const,
      }),
    },
    f.id,
  );
  assert.equal(f.count("screening_cases"), 1);
  assert.equal(f.count("artifact_publication_reviews"), 0);
  await drainArtifactPublications(f.drainer);
  await drainArtifactPublications(f.drainer);
  assert.equal(f.count("screening_cases"), 1);
  assert.equal(f.count("artifact_publication_reviews"), 1);
  assert.equal(f.count("moderation_log"), 1);
  assert.equal(f.screens(), 1);
});

test("a failed review registration backs off without monopolizing the pending queue", async () => {
  const f = await queued();
  f.hooks.beforeRun = (sql) => {
    if (sql.startsWith("INSERT INTO artifact_publication_reviews")) throw new Error("interruption");
  };
  await deliverArtifactPublication(
    {
      ...f.drainer,
      screen: async (j, c) => ({
        ...(await f.drainer.screen(j, c)),
        decision: "quarantine" as const,
      }),
    },
    f.id,
  );
  f.hooks.beforeRun = undefined;
  const original = f.privateStore.data.get(`cas/sha256/${f.digest}`);
  assert.ok(original);
  f.privateStore.data.delete(`cas/sha256/${f.digest}`);
  await drainArtifactPublications(f.drainer);
  assert.equal(f.count("artifact_publication_review_attempts"), 1);
  f.privateStore.data.set(`cas/sha256/${f.digest}`, original);
  await drainArtifactPublications(f.drainer);
  assert.equal(f.count("artifact_publication_reviews"), 0);
  f.advance(60001);
  await drainArtifactPublications(f.drainer);
  assert.equal(f.count("artifact_publication_reviews"), 1);
  assert.equal(f.screens(), 1);
});

test("uncertain reviewed public PUT reconciles without rescreening or duplicate copy", async () => {
  const f = await queued();
  await hold(f);
  await approve(f);
  await retry(f);
  let unavailable = true;
  f.publicStore.hooks.get = () => {
    if (unavailable) throw new Error("readback unavailable");
  };
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "retry");
  assert.equal((await job(f)).state, "release-authorized");
  assert.equal(f.publicStore.writes(), 1);
  unavailable = false;
  f.advance(3_600_000);
  assert.equal(await deliverArtifactPublication(f.drainer, f.id), "published");
  assert.equal(f.publicStore.writes(), 1);
  assert.equal(f.screens(), 1);
});

test("review and owner consent records are immutable, and a forged unaudited receipt cannot release", async () => {
  const f = await queued();
  await hold(f);
  await approve(f);
  assert.throws(
    () =>
      f.sql.query("UPDATE artifact_publication_reviews SET candidate_digest=?").run("a".repeat(64)),
    /IMMUTABLE/,
  );
  assert.throws(() => f.sql.query("DELETE FROM artifact_publication_reviews").run(), /IMMUTABLE/);
  const row = await job(f);
  assert.throws(
    () =>
      f.sql
        .query(`UPDATE artifact_publication_jobs SET state='release-authorized',
    released_at=updated_at,screen_receipt_json='{"version":"artifact-publication-operator-review-v1"}'
    WHERE publication_id=?`)
        .run(f.id),
    /STATE_CONFLICT/,
  );
  assert.equal((await job(f)).last_screen_json, row.last_screen_json);
  await retry(f);
  assert.throws(
    () =>
      f.sql
        .query("UPDATE artifact_publication_review_releases SET decision_digest=?")
        .run("a".repeat(64)),
    /IMMUTABLE/,
  );
  assert.throws(
    () => f.sql.query("DELETE FROM artifact_publication_review_releases").run(),
    /IMMUTABLE/,
  );
});

test("existing owner retry route returns a truthful validated release-authorized receipt", async () => {
  const f = await queued();
  await hold(f);
  await approve(f);
  const ops: PublicationHttpOperations = {
    authenticate: async () => f.actor,
    problem: validatedProblem,
    decodeRequest: () => undefined,
    decodeRetryRequest: (value) => {
      const p = ArtifactPublicationRetryRequestSchema.safeParse(value);
      return p.success ? p.data : undefined;
    },
    publish: async () => {
      throw new Error("unused");
    },
    inventory: async () => {
      throw new Error("unused");
    },
    retry: async (actor, id, input, key) =>
      ArtifactPublicationRetryReceiptSchema.parse(
        await retryArtifactPublication(f.options, actor, id, input, key),
      ),
    status: async () => ArtifactPublicationStatusSchema.parse(publicationStatus(await job(f))),
    manifest: async () => {
      throw new Error("unused");
    },
    evidence: async () => {
      throw new Error("unused");
    },
  };
  const request = () =>
    new Request(`https://a.asimposium.org/v1/artifact-publications/${f.id}/retry`, {
      method: "POST",
      headers: {
        authorization: "Bearer owner",
        "content-type": "application/json",
        "idempotency-key": "http-consent",
      },
      body: JSON.stringify({ session_id: f.session, expected_retry_generation: 0 }),
    });
  const response = await handleArtifactPublicationHttp(request(), ops);
  assert.ok(response);
  assert.equal(response.status, 202);
  assert.match(response.headers.get("cache-control") ?? "", /private/);
  const receipt = ArtifactPublicationRetryReceiptSchema.parse(await response.json());
  assert.equal(receipt.initial_delivery, "release-authorized");
  const replay = await handleArtifactPublicationHttp(request(), ops);
  assert.ok(replay);
  assert.deepEqual(await replay.json(), receipt);
  assert.equal(f.publicStore.writes(), 0);
});
