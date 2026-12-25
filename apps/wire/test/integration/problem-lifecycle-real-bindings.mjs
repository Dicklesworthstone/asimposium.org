import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { basename, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ProblemCodeSchema, ProblemPublicationPreviewSchema } from "@asimposium/contracts";
import { createTestHarness } from "wrangler";
import { mintServiceEnvelope, serviceEnvelopeHeaders } from "../../../web/lib/service-envelope.ts";
import { eventTypeIsKnown } from "../../src/krater/projection-replay.ts";
import { asAgoraSends } from "../support/operator-sign-in.ts";
import { eventLoopTurn, withLiveConnections } from "./local-worker-connections.mjs";
import { problemLifecycleJourney } from "./problem-lifecycle-journey.mjs";
import { assertProjectionsRebuild } from "./projection-rebuild-check.mjs";
import {
  assertLedgerTriggersRefuse,
  assertSearchHoldsOnlyPublicClaims,
} from "./trigger-probes.mjs";
import { retainWranglerBuilder } from "./wrangler-builder-lifecycle.mjs";

assert.equal(process.versions.bun, undefined, "This lane requires genuine Node");

/** Event types only lane fixtures write (discovery-local-worker competingLedgerWrite). */
const LANE_EVENT_TYPES = new Set(["lane.competing-write"]);
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const origin = "http://127.0.0.1:8787";
const userAgent = "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)";
// Fresh local signing key exercises the actual sponsor ingress; no OAuth claim.
const signingKeys = await crypto.subtle.generateKey("Ed25519", true, ["sign", "verify"]);
const keyId = "problem-lifecycle-local-sponsor";
const publicKeyHex = Buffer.from(
  await crypto.subtle.exportKey("raw", signingKeys.publicKey),
).toString("hex");

// Fresh checkpoint signing key per run (ADR-23): seed secret + public verify key.
const checkpointSeed = Buffer.from(crypto.getRandomValues(new Uint8Array(32)));
const checkpointPrivate = await crypto.subtle.importKey(
  "pkcs8",
  Buffer.concat([Buffer.from("302e020100300506032b657004220420", "hex"), checkpointSeed]),
  { name: "Ed25519" },
  true,
  ["sign"],
);
const checkpointPublicHex = Buffer.from(
  (await crypto.subtle.exportKey("jwk", checkpointPrivate)).x,
  "base64url",
).toString("hex");
export const CHECKPOINT_KEY_ID = "local-checkpoint-1";
export const CHECKPOINT_PUBLIC_KEY_HEX = checkpointPublicHex;

function createLocalWorkerHarness({
  scratch = false,
  localEmail,
  operatorPrincipalIds = [LOCAL_OPERATOR_ID],
  databaseBackupDestinationSha256,
  artifactUploadSigning,
  stoaOrigin = origin,
} = {}) {
  return createTestHarness({
    root,
    workers: [
      {
        // Wrangler's test secret overrides take precedence over workstation
        // .dev.vars. The signer must match this run's fresh public keyring.
        secrets: {
          // Never use a developer's provider key for a scheduled local run.
          RESEND_API_KEY: "",
          ...(localEmail
            ? {
                EMAIL_ACTION_LINK_SECRET: localEmail.linkSecret,
                LOCAL_EMAIL_PROBE: localEmail.probe,
              }
            : {}),
          ...(artifactUploadSigning
            ? { ARTIFACT_UPLOAD_SIGNING: JSON.stringify(artifactUploadSigning) }
            : {}),
          ...(databaseBackupDestinationSha256
            ? { DATABASE_BACKUP_DESTINATION_SHA256: databaseBackupDestinationSha256 }
            : {}),
          SERVICE_ENVELOPE_KEYS: JSON.stringify([{ kid: keyId, publicKeyHex, notBefore: 0 }]),
          CHECKPOINT_SIGNING_KEY: JSON.stringify({
            kid: CHECKPOINT_KEY_ID,
            seedHex: checkpointSeed.toString("hex"),
          }),
          CHECKPOINT_VERIFY_KEYS: JSON.stringify([
            { kid: CHECKPOINT_KEY_ID, publicKeyHex: checkpointPublicHex },
          ]),
        },
        config: {
          name: "asimposium-problem-lifecycle-proof",
          main: `${root}/apps/wire/test/integration/discovery-local-worker.ts`,
          compatibility_date: "2026-08-13",
          compatibility_flags: ["nodejs_compat"],
          d1_databases: [
            {
              binding: "DB",
              database_name: "problem-lifecycle-proof",
              database_id: "00000000-0000-0000-0000-000000000000",
              migrations_dir: `${root}/db/migrations`,
            },
            // A separately migrated, empty database that export/restore
            // journeys restore into; the primary DB is never a restore target.
            ...(scratch
              ? [
                  {
                    binding: "SCRATCH_DB",
                    database_name: "scratch-restore-proof",
                    database_id: "00000000-0000-0000-0000-000000000001",
                    migrations_dir: `${root}/db/migrations`,
                  },
                ]
              : []),
          ],
          r2_buckets: [
            { binding: "ARTIFACTS", bucket_name: "problem-lifecycle-private" },
            { binding: "PUBLIC_ARTIFACTS", bucket_name: "problem-lifecycle-public" },
            ...(scratch ? [{ binding: "BACKUPS", bucket_name: "problem-lifecycle-backups" }] : []),
          ],
          durable_objects: {
            bindings: [
              { name: "KRATER_OUTBOX", class_name: "KraterOutboxDrainer" },
              { name: "HERALD_ROOMS", class_name: "HeraldRoom" },
            ],
          },
          exports: {
            KraterOutboxDrainer: { type: "durable-object", storage: "sqlite" },
            HeraldRoom: { type: "durable-object", storage: "sqlite" },
          },
          rules: [{ type: "Text", globs: ["**/*.md", "**/*.txt"], fallthrough: true }],
          vars: {
            ...(localEmail ? { LOCAL_EMAIL_PORT: String(localEmail.port) } : {}),
            STOA_ORIGIN: stoaOrigin,
            AGORA_ORIGIN: "https://staging.asimposium.org",
            SPONSOR_PROMOTION_RATE_LIMIT: "100",
            // Journeys requiring independent review opt into a second operator.
            OPERATOR_PRINCIPAL_IDS: operatorPrincipalIds.join(","),
            ENROLLMENT_REPLAY_KEY: Buffer.from(Array.from({ length: 32 }, (_, i) => i)).toString(
              "base64url",
            ),
          },
        },
      },
    ],
  });
}

/** The Worker's OPS.2a records for one stage, parsed from captured runtime
 * logs (workerLogs()). Lines that are not OPS.2a JSON are ignored. */
export function opsRecords(logs, stage) {
  const records = [];
  for (const log of logs) {
    let record;
    try {
      record = JSON.parse(log.message);
    } catch {
      continue;
    }
    if (record?.facility === "OPS.2a" && record.stage === stage) records.push(record);
  }
  return records;
}

/** The allowlisted operator in the local harness; operatorCall signs as it. */
export const LOCAL_OPERATOR_ID = "usr_local_operator";

/** 1e7: every notice that a lane leaves behind was named in the log when it was written, whoever
 * wrote it: a route, a scheduled job or a trigger. */
async function assertNoticesWereLogged(db, logs) {
  const named = new Set();
  for (const stage of ["inbox-delivery-job", "disposition-change-job", "lease-expiry-warnings"])
    for (const record of opsRecords(logs, stage))
      for (const id of record.notice_ids ?? []) named.add(id);
  for (const record of opsRecords(logs, "inbox-notice-created")) named.add(record.notice_id);
  const { results } = await db
    .prepare("SELECT id, notice_type, impact_kind FROM fellow_inbox_notices ORDER BY id")
    .all();
  assert.deepEqual(
    results
      .filter(({ id }) => !named.has(id))
      .map(({ id, notice_type, impact_kind }) => `${notice_type} ${impact_kind ?? "-"} ${id}`),
    [],
    "every inbox notice is named in the log by its id",
  );
  console.log(JSON.stringify({ stage: "notice-log", notices: results.length }));
}

// Reuse this real binding/signed-request setup for related product journeys.
// Importing it never starts a journey or certifies another product surface.
export async function runLocalWorkerJourney(journey, options = {}) {
  const origin = options.stoaOrigin ?? "http://127.0.0.1:8787";
  const server = createLocalWorkerHarness(options);
  const releaseWranglerBuilder = retainWranglerBuilder();
  const printInfo = console.info;
  try {
    const { url } = await server.listen();
    console.log(JSON.stringify({ stage: "workerd-started" }));
    const worker = withLiveConnections(server.getWorker(), () => server.getLogs());
    // A lane about one migration applies the files itself, around its own rows.
    if (options.migrate) await options.migrate(worker);
    else await worker.applyD1Migrations("DB");
    if (options.scratch) await worker.applyD1Migrations("SCRATCH_DB");
    console.log(JSON.stringify({ stage: "d1-migrated" }));

    const fixtures = await worker.getExport();
    const env = await worker.getEnv();
    let key = 0;
    let enrollClientSeq = 0;
    // Worker log lines a journey cleared are kept for the end-of-lane
    // credential check, as are the enrollment secrets this harness minted.
    const clearedLogs = [];
    const mintedSecrets = [];
    // A lane that calls a product function itself gets that function's log lines in this process.
    const laneLogs = [];
    console.info = (...line) => {
      laneLogs.push({ message: String(line[0]) });
      printInfo(...line);
    };

    async function call(path, body, token, expected = 200, idempotencyKey, extraHeaders) {
      const response = await worker.fetch(`${origin}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "User-Agent": userAgent,
          ...(token ? { authorization: `Bearer ${token}` } : {}),
          ...(body === undefined
            ? {}
            : {
                "content-type": "application/json",
                "idempotency-key": idempotencyKey ?? `problem-key-${++key}`,
              }),
          ...extraHeaders,
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });

      const raw = await response.text();
      let data;
      try {
        data = JSON.parse(raw);
      } catch {
        throw new Error(
          `${path}: status=${response.status} non-JSON bytes=${Buffer.byteLength(raw)} sha256=${createHash("sha256").update(raw).digest("hex")}`,
        );
      }

      if (expected !== null && expected !== undefined) {
        const code = ProblemCodeSchema.safeParse(data?.code);
        assert.equal(
          response.status,
          expected,
          `${path}: status=${response.status} expected=${expected} code=${code.success ? code.data : "unrecognized"}`,
        );
      }
      return data;
    }

    // Fable §9.1 L1 (b5d68e79): three refusals of distinct bytes put a Fellow
    // in quarantine-first, so a lane that plants policy canaries and then
    // expects benign writes to publish must record the sponsor's clearance,
    // through the real sponsor route. Returns how many Fellows it cleared, so
    // a caller can assert the clearance was needed rather than a no-op.
    async function clearScreeningPosture(sponsorId) {
      const { fellows } = await sponsorCall(
        sponsorId,
        "GET",
        "/v1/sponsors/screening-posture",
        "sponsor.posture.read",
      );
      let cleared = 0;
      for (const fellow of fellows) {
        if (!fellow.quarantine_first) continue;
        await sponsorCall(
          sponsorId,
          "POST",
          "/v1/sponsors/screening-posture/clear",
          "sponsor.posture.clear",
          {
            fellow_id: fellow.fellow_id,
            reason: "Lane fixture: the refused writes were deliberate policy canaries.",
          },
        );
        cleared += 1;
      }
      return cleared;
    }

    const discovery = await call("/openapi.json");
    function discoveredRequest(property) {
      const matches = Object.entries(discovery.paths).filter(([, methods]) =>
        methods.post?.requestBody?.content?.["application/json"]?.schema?.$ref?.endsWith(
          `/properties/${property}`,
        ),
      );
      assert.ok(matches.length > 0, `Missing published request schema: ${property}`);
      const [path] = matches[0];
      return path;
    }

    async function enroll(name, sponsor = "usr_sponsor_problems", declaration = {}) {
      const minted = await fixtures.mint(
        sponsor,
        declaration.requested_scopes,
        declaration.problem_binding,
        declaration.event_budget,
      );
      mintedSecrets.push(minted.secret);
      const clientIp = `2001:db8:fe11::${(++enrollClientSeq).toString(16)}`;
      const claimed = await call(
        discoveredRequest("fellow_registration_request"),
        {
          enrollment_id: minted.enrollmentId,
          secret: minted.secret,
          name,
          model: declaration.model ?? "synthetic-problem-model",
          harness: declaration.harness ?? "local-problem-lifecycle-proof",
        },
        undefined,
        202,
        undefined,
        { "cf-connecting-ip": clientIp },
      );
      await fixtures.approve(sponsor, minted.enrollmentId);
      const issued = await call(discoveredRequest("flow_poll_request"), {
        flow_handle: claimed.flow_handle,
      });
      assert.equal(typeof issued.token, "string");
      return issued.token;
    }

    // Scientific fixture setup follows the same reviewed-publication journey
    // as the console. Preserve the exact reviewed request for an ambiguous
    // retry; never silently refresh a request already bound to its replay key.
    // Explicit pins or malformed bodies pass through untouched, so callers
    // testing the publication contract can exercise stale/invalid previews.
    const publicationReviews = new Map();
    const latestPublicationReviews = new Map();
    async function sponsorCall(
      sponsorId,
      method,
      path,
      action,
      body,
      expected = 200,
      route = path,
      idempotencyKey,
      principalType = "sponsor",
    ) {
      const requestKey = idempotencyKey ?? `local-sponsor-${++key}`;
      if (
        principalType === "sponsor" &&
        method === "POST" &&
        route === path &&
        action === "problem-lifecycle" &&
        body?.action === "publish" &&
        Object.keys(body).length === 1
      ) {
        const target = JSON.stringify([sponsorId, path]);
        const intent = JSON.stringify([sponsorId, path, requestKey]);
        let reviewed = publicationReviews.get(intent);
        if (reviewed === undefined) {
          const previewPath = path.replace(/\/lifecycle$/, "/publication-preview");
          const response = await sponsorCall(
            sponsorId,
            "GET",
            previewPath,
            "problem-publication-preview",
            undefined,
            [200, 403, 404, 409, 422],
          );
          const preview = ProblemPublicationPreviewSchema.safeParse(response);
          if (preview.success) {
            assert.equal(preview.data.acting_sponsor_id, sponsorId);
            assert.equal(`/v1/sponsors/problems/${preview.data.problem.id}/lifecycle`, path);
            reviewed = {
              action: "publish",
              reviewed_statement_version: preview.data.problem.current_statement_version,
              reviewed_digest: preview.data.review_digest,
            };
            latestPublicationReviews.set(target, reviewed);
          } else {
            // Once published, a new preview is deliberately unavailable. A
            // later refusal/replay probe can still submit its prior reviewed
            // formulation. With no prior review, leave the request invalid.
            reviewed = latestPublicationReviews.get(target);
          }
          if (reviewed !== undefined) publicationReviews.set(intent, reviewed);
        }
        if (reviewed !== undefined) body = reviewed;
      }
      const raw = body === undefined ? "" : JSON.stringify(body);
      const envelope = await mintServiceEnvelope({
        privateKey: signingKeys.privateKey,
        kid: keyId,
        now: Math.floor(Date.now() / 1000),
        method,
        route,
        action,
        principalType,
        principalId: sponsorId,
        body: raw,
      });
      const response = await worker.fetch(`${origin}${path}`, {
        method,
        headers: {
          ...serviceEnvelopeHeaders(envelope),
          "User-Agent": userAgent,
          "Idempotency-Key": requestKey,
          ...(body === undefined ? {} : { "Content-Type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: raw }),
      });
      const text = await response.text();
      let data;
      try {
        data = JSON.parse(text);
      } catch {
        throw new Error(
          `${path}: status=${response.status} non-JSON bytes=${Buffer.byteLength(text)} sha256=${createHash("sha256").update(text).digest("hex")}`,
        );
      }
      const code = ProblemCodeSchema.safeParse(data?.code);
      if (response.status >= 500) {
        assert.match(response.headers.get("content-type") ?? "", /^application\/problem\+json\b/);
        assert.equal(response.headers.get("cache-control"), "private, no-store");
      }
      // null: the caller looks at the answer itself, as with call().
      assert.ok(
        expected === null ||
          (Array.isArray(expected) ? expected : [expected]).includes(response.status),
        `${route.split("?")[0]}: signed sponsor call status=${response.status} expected=${expected} code=${code.success ? code.data : "unrecognized"}`,
      );
      if (response.status >= 200 && response.status < 300) {
        assert.equal(response.headers.get("cache-control"), "private, no-store");
      }
      return data;
    }

    // Fixture science is still submitted by a real enrolled Fellow. This
    // helper performs the explicit proposal -> exact sponsor preview ->
    // acceptance journey; it never sends sponsor-authored scientific prose
    // to the lifecycle endpoint. Retained pins preserve ambiguous retries.
    const statementRevisionReviews = new Map();
    const statementRevisionPreparations = new Map();
    async function prepareStatementRevision(problemId, sponsorId, token, formulation, requestKey) {
      const credential = createHash("sha256").update(token).digest("hex");
      const identity = JSON.stringify([problemId, sponsorId, credential, requestKey, formulation]);
      let preparation = statementRevisionReviews.get(identity);
      if (preparation === undefined) {
        // Queue temporary source sessions for this Fellow, while acceptance
        // remains concurrent. Parallel fixture setup must not consume the
        // Fellow's global two-open-session budget or mint competing replay pins.
        const previous = statementRevisionPreparations.get(credential) ?? Promise.resolve();
        preparation = previous
          .catch(() => undefined)
          .then(async () => {
            const current = await call(`/v1/problems/${problemId}`, undefined, token);
            const previousSession = await env.DB.prepare(`SELECT s.session_id FROM sessions s
            JOIN fellow_tokens t ON t.fellow_id = s.fellow_id
            WHERE t.token_hash = ? AND s.problem_id = ? AND s.closed_at IS NULL
              AND julianday(s.idle_close_at) > julianday('now')
            ORDER BY s.opened_at DESC LIMIT 1`)
              .bind(credential, problemId)
              .first();
            const session =
              previousSession ??
              (await call(
                "/v1/sessions",
                { problem_id: problemId, intent: "sharpen-statement" },
                token,
                201,
              ));
            let submitted;
            try {
              const { action: _action, ...authored } = formulation;
              // Proposal keys are Fellow-wide, whereas lifecycle keys are scoped
              // to the problem/sponsor. Distinct input must reach lifecycle's
              // conflict check without accidentally replaying another proposal.
              const proposalKey = `native-proposal-${createHash("sha256").update(identity).digest("hex")}`;
              submitted = await call(
                `/v1/problems/${problemId}/statement-proposals`,
                {
                  ...authored,
                  session_id: session.session_id,
                  base_statement_version: current.problem.current_statement_version,
                },
                token,
                null,
                proposalKey,
              );
            } finally {
              if (!previousSession)
                await call(
                  `/v1/sessions/${session.session_id}/close`,
                  { handback: "Submitted a deliberate statement candidate for steward review." },
                  token,
                  201,
                );
            }
            if (submitted.code) return submitted;
            const preview = await sponsorCall(
              sponsorId,
              "GET",
              `/v1/sponsors/problems/${problemId}/statement-proposals/${submitted.proposal.proposal_id}`,
              "problem-statement-proposal-preview",
              undefined,
              [200, 403, 404, 409],
            );
            if (preview.code) return preview;
            return {
              action: "revise-statement",
              proposal_id: submitted.proposal.proposal_id,
              reviewed_statement_version: submitted.proposal.base_statement_version,
              reviewed_digest: preview.review_digest,
            };
          });
        statementRevisionReviews.set(identity, preparation);
        statementRevisionPreparations.set(credential, preparation);
      }
      return preparation;
    }
    async function reviseStatement(
      problemId,
      sponsorId,
      token,
      formulation,
      expected = 200,
      idempotencyKey,
    ) {
      const requestKey = idempotencyKey ?? `native-statement-${++key}`;
      const reviewed = await prepareStatementRevision(
        problemId,
        sponsorId,
        token,
        formulation,
        requestKey,
      );
      if (reviewed.code) {
        assert.ok(
          (Array.isArray(expected) ? expected : [expected]).includes(reviewed.status),
          `statement proposal journey: status=${reviewed.status} expected=${expected} code=${reviewed.code}`,
        );
        return reviewed;
      }
      const path = `/v1/sponsors/problems/${problemId}/lifecycle`;
      return sponsorCall(
        sponsorId,
        "POST",
        path,
        "problem-lifecycle",
        reviewed,
        expected,
        path,
        requestKey,
      );
    }

    // An operator-signed call as the allowlisted local operator.
    const operatorCall = (
      method,
      path,
      action,
      body,
      expected = 200,
      route = path,
      idempotencyKey,
    ) =>
      sponsorCall(
        LOCAL_OPERATOR_ID,
        method,
        path,
        action,
        asAgoraSends(action, body),
        expected,
        route,
        idempotencyKey,
        "operator",
      );

    const result = await journey({
      localWorkerOrigin: url.origin,
      call,
      enroll,
      fixtures,
      env,
      worker,
      origin,
      userAgent,
      sponsorCall,
      reviseStatement,
      prepareStatementRevision,
      operatorCall,
      clearScreeningPosture,
      // The Worker's own runtime log lines since workerd started (or since
      // clearWorkerLogs), so a lane can assert its OPS.2a records.
      workerLogs: () => server.getLogs(),
      clearWorkerLogs: () => {
        clearedLogs.push(...server.getLogs());
        server.clearLogs();
      },
    });
    // A journey may end with long synchronous work, and the checks below go to D1 directly.
    await eventLoopTurn();
    // 79n: incremental state equals replay. Whatever a lane wrote through the
    // real routes, the projection doctor's dry run must find each problem
    // consistent: rows equal their replay from the log. Exceptions are never
    // silent (x78n):
    // - a problem whose log holds a lane stand-in event (LANE_EVENT_TYPES) or
    //   lawfully redacted content cannot be replayed, so it must report
    //   exactly "unreplayable"; its rows are still compared, and the only
    //   drift allowed is what those events built (assertProjectionsRebuild);
    // - any other expected status is declared by the lane in its result's
    //   projectionParityExpect { problemId: status | { status, drift } } with
    //   the reason in code. Any declared status but "consistent" must list its
    //   drift items exactly ("table:kind:key[:column]"), so the declaration
    //   cannot hide any further drift;
    // - a lane that seeds fixture problems without events names them with
    //   { projectionParitySeeded: (problemId) => boolean }; they are skipped
    //   and counted, and every other problem is still compared. A whole-lane
    //   opt-out ({ projectionParity: false }) remains for lanes that need it.
    // Every lane, opted out or not, is also a runtime census (qnw4): every
    // event type it actually wrote must be one the replay knows, unless the
    // lane names it in { laneEventTypes } as a fixture the Worker never writes.
    const types = await env.DB.prepare("SELECT DISTINCT type FROM events ORDER BY type").all();
    const unknownTypes = (types.results ?? [])
      .map((row) => row.type)
      .filter(
        (type) =>
          !LANE_EVENT_TYPES.has(type) &&
          !(options.laneEventTypes ?? []).includes(type) &&
          !eventTypeIsKnown(type),
      );
    assert.deepEqual(unknownTypes, [], "every event type the lane wrote is known to replay");
    if (options.projectionParity !== false) {
      const declared = result?.projectionParityExpect ?? {};
      const problems = await env.DB.prepare(
        `SELECT p.id,
                EXISTS (SELECT 1 FROM events e WHERE e.problem_id = p.id
                         AND e.type IN (${[...LANE_EVENT_TYPES].map(() => "?").join(", ")})) AS stand_in,
                EXISTS (SELECT 1 FROM events e JOIN event_content c ON c.event_id = e.id
                         WHERE e.problem_id = p.id AND c.redacted_at IS NOT NULL) AS redacted
           FROM problems p ORDER BY p.id`,
      )
        .bind(...LANE_EVENT_TYPES)
        .all();
      // A declaration for a problem the lane did not leave behind (a typo, a
      // step that no longer runs) would check nothing; it is refused.
      const problemIds = new Set((problems.results ?? []).map((row) => row.id));
      assert.deepEqual(
        Object.keys(declared).filter((id) => !problemIds.has(id)),
        [],
        "every projectionParityExpect entry names a problem the lane left",
      );
      const statuses = {};
      const mismatched = [];
      const itemName = (item) =>
        `${item.table}:${item.kind}:${item.key}${item.column ? `:${item.column}` : ""}`;
      const seeded = options.projectionParitySeeded ?? (() => false);
      let skippedSeeded = 0;
      for (const { id, stand_in, redacted } of problems.results ?? []) {
        if (seeded(id)) {
          skippedSeeded += 1;
          continue;
        }
        const declaration =
          typeof declared[id] === "string" ? { status: declared[id] } : declared[id];
        if (declaration !== undefined && declaration.status !== "consistent") {
          assert.ok(
            Array.isArray(declaration.drift),
            `${id}: a declared ${declaration.status} lists its drift items`,
          );
        }
        const expected =
          declaration?.status ?? (stand_in === 1 || redacted === 1 ? "unreplayable" : "consistent");
        if (declared[id] === undefined && expected === "unreplayable") {
          await assertProjectionsRebuild(env.DB, id, {
            standInTypes: LANE_EVENT_TYPES,
            requirePopulated: false,
          });
        }
        const report = await operatorCall(
          "GET",
          `/v1/operators/problems/${encodeURIComponent(id)}/projections`,
          "operator.projections.read",
          undefined,
          200,
          "/v1/operators/problems/:problemId/projections",
        );
        statuses[report.status] = (statuses[report.status] ?? 0) + 1;
        const items = report.drift.map(itemName).sort();
        const driftMatches =
          declaration?.drift === undefined ||
          (!report.drift_truncated &&
            JSON.stringify(items) === JSON.stringify([...declaration.drift].sort()));
        if (report.status !== expected || !driftMatches) {
          mismatched.push({
            problem: id,
            expected,
            status: report.status,
            drift_count: report.drift_count,
            items: items.slice(0, 30),
          });
        }
      }
      console.log(
        JSON.stringify({ stage: "projection-parity", statuses, skippedSeeded, mismatched }),
      );
      assert.deepEqual(
        mismatched,
        [],
        "every problem's projections equal their replay, or its exception is stated",
      );
    }
    // W2.1 (jfi), after the parity sweep: public search holds only public
    // claims, then every guard trigger present must actually refuse on real
    // D1, not merely exist by name (trigger-probes.mjs). The probes run last:
    // one that wrongly succeeds is already a failure, so its mutation never
    // feeds another check.
    await assertSearchHoldsOnlyPublicClaims(env.DB, {
      // Seeded fixture problems never passed through the outbox (see above).
      seeded: options.projectionParitySeeded ?? (() => false),
    });
    // Rule A5 / UBS critical: no credential ever reaches the Worker's logs.
    // No line may carry a Fellow bearer (asimp_ag_ prefix) or the secret
    // material of any enrollment this lane minted.
    const allLogs = [...clearedLogs, ...server.getLogs()];
    await assertNoticesWereLogged(env.DB, [...allLogs, ...laneLogs]);
    const leaks = allLogs.filter(
      (log) =>
        log.message.includes("asimp_ag_") ||
        mintedSecrets.some((secret) => log.message.includes(secret.replace(/^v1\./, ""))),
    );
    assert.deepEqual(
      leaks.map((log) => `${log.level}: ${log.message.length} chars`),
      [],
      "Worker logs never carry a bearer token or enrollment secret",
    );
    console.log(
      JSON.stringify({
        stage: "worker-log-credentials",
        log_lines: allLogs.length,
        enrollment_secrets_checked: mintedSecrets.length,
      }),
    );
    await assertLedgerTriggersRefuse(
      env.DB,
      options.laneName ?? basename(process.argv[1] ?? "").replace(/-real-bindings\.mjs$/, ""),
    );
    return result;
  } finally {
    console.info = printInfo;
    try {
      await server.close();
    } finally {
      await releaseWranglerBuilder();
    }
  }
}

// Moderation assertions can contain private reports and operator decisions.
// Report only a code location on failure. Do not claim success until the
// shared replay, search, credential and trigger checks have also finished.
export async function runModerationJourney(lane, journey, options) {
  const started = performance.now();
  const run = randomUUID();
  const git = spawnSync("git", ["--git-dir=.git", "rev-parse", "HEAD"], {
    cwd: root,
    encoding: "utf8",
    timeout: 5000,
  });
  const revision = git.stdout?.trim();
  const identity = {
    version: 1,
    run_id: run,
    base_revision: git.status === 0 && /^[a-f0-9]{40}$/.test(revision) ? revision : null,
  };
  let phase = "setup";
  let retries = 0;
  let difference = null;
  let errorClass = null;
  try {
    await runLocalWorkerJourney(async (context) => {
      await journey(context, (name, attempts = 0) => {
        phase = name;
        retries += attempts;
        return { ...identity, correlation_id: `${run}-${name}` };
      });
      phase = "postconditions";
    }, options);
    phase = "complete";
  } catch (error) {
    // The class tells an assertion failure from a broken harness; the values
    // that differed stay out of the log.
    errorClass = error instanceof Error ? error.name : typeof error;
    difference =
      (error instanceof Error ? (error.stack ?? "") : "")
        .split("\n")
        .map((line) => /^\s+at .*test\/integration\/([\w.-]+\.mjs:\d+:\d+)/.exec(line)?.[1])
        .find(Boolean) ?? phase;
  }
  console.log(
    JSON.stringify({
      ...identity,
      stage: lane,
      correlation_id: `${run}-summary`,
      phase,
      expected: "pass",
      observed: difference === null ? "pass" : "fail",
      elapsed_ms: Math.round(performance.now() - started),
      retries,
      first_difference: difference,
      error_class: errorClass,
    }),
  );
  if (difference !== null) throw new Error(`${lane} failed during ${phase} at ${difference}`);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runLocalWorkerJourney(problemLifecycleJourney)
    .then((receipt) => {
      console.log(
        JSON.stringify({
          kind: "problem-lifecycle-real-bindings-complete",
          status: "pass",
          receipt,
        }),
      );
      process.exit(0);
    })
    .catch((err) => {
      console.error(
        JSON.stringify({
          kind: "problem-lifecycle-real-bindings-complete",
          status: "fail",
          // The error class tells an assertion failure from a broken harness.
          error_code: typeof err?.code === "string" ? err.code : (err?.name ?? null),
          error_sha256: createHash("sha256")
            .update(err instanceof Error ? err.message : typeof err)
            .digest("hex"),
          // Where it failed: the first lane frame (file:line), never a message
          // or body, so an intermittent failure can be located (2tnr).
          error_at:
            (err instanceof Error ? (err.stack ?? "") : "")
              .split("\n")
              .map((line) => /test\/integration\/([\w.-]+\.mjs):(\d+)/.exec(line))
              .find((match) => match !== null)
              ?.slice(1, 3)
              .join(":") ?? null,
        }),
      );
      process.exit(1);
    });
}
