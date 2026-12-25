import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { D1Database, D1PreparedStatement, D1Result } from "@cloudflare/workers-types";
import { createApp } from "../../src/app.ts";
import { CommentaryService } from "../../src/commentary/service.ts";
import { createDirectiveRouter } from "../../src/directives/router.ts";
import { readHonorsDagContexts } from "../../src/discovery/honors-context.ts";
import { readReviewAdmissions } from "../../src/discovery/review-queue-admissions.ts";
import { readEmailOutboxHealth } from "../../src/email/transactional-email.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import type { Env } from "../../src/env.ts";
import {
  deliverHeraldRooms,
  type HeraldDatabase,
  type HeraldNamespace,
  publicRoomHead,
  publicRoomStreamHead,
  registerWorkshopRoom,
} from "../../src/herald/outbox.ts";
import { heraldRoomSchemaReady } from "../../src/herald/runtime.ts";
import { deliverDispositionChanges } from "../../src/inbox/disposition-change.ts";
import { deliverInboxEvents } from "../../src/inbox/event-delivery.ts";
import {
  currentSponsorFollowRows,
  listSponsorFollowRows,
  setSponsorFollow,
} from "../../src/inbox/sponsor-follows.ts";
import { followProblem, notifyProblemFollowersOfStatementRevision } from "../../src/inbox/store.ts";
import { type BackupBucket, backupProblemsPage } from "../../src/krater/backup.ts";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import { captureDatabaseSql } from "../../src/krater/database-backup.ts";
import { doctorProblemIdentifiers } from "../../src/krater/doctor.ts";
import {
  explainUndigestedEventProbe,
  inspectProblem,
  readClaimProjections,
  readEvents,
  rebuildPublicClaimFts,
  searchPublicClaims,
} from "../../src/krater/krater.ts";
import { readProblemLog, readProjectionSnapshot } from "../../src/krater/projection-replay.ts";
import { checkedD1Batch } from "../../src/krater/public-content.ts";
import { expireSecurityRecords, readDeletionJournalRecords } from "../../src/krater/retention.ts";
import {
  countWithheldExportPayloads,
  type PublicExportDatabase,
  PublicExportUnavailableError,
  readPublicExportCut,
} from "../../src/ledger/event-export-snapshot.ts";
import { readPublicEventFeed } from "../../src/ledger/event-feed-read.ts";
import {
  type EventTailDatabase,
  EventTailReadError,
  readPublicEventTail,
} from "../../src/ledger/event-tail-read.ts";
import {
  readPublishedProblemFormulation,
  readPublishedProblemFormulations,
} from "../../src/ledger/problem-formulation-read.ts";
import { readPublishedProblemResolution } from "../../src/ledger/problem-resolution-read.ts";
import { findStaleRoutes } from "../../src/ledger/stale-route.ts";
import { selectNormalizeConflictMove } from "../../src/mega-commands/conflict-moves.ts";
import { selectRecordDeadEndMove } from "../../src/mega-commands/dead-end-moves.ts";
import { selectCollapseDuplicateMove } from "../../src/mega-commands/duplicate-moves.ts";
import { checkCeremonyBreaker } from "../../src/mega-commands/materiality.ts";
import { loadPublicMoves } from "../../src/mega-commands/public-moves.ts";
import {
  operatorScreeningAppeals,
  sponsorScreeningCases,
} from "../../src/moderation/appeals-store.ts";
import {
  queryIntegrityCases,
  readPublicIntegrityNotices,
} from "../../src/moderation/integrity-read.ts";
import { sponsorPostures } from "../../src/moderation/posture.ts";
import { suspendSponsor } from "../../src/moderation/sponsor-suspension.ts";
import {
  applyOperatorControl,
  decideScreeningCase,
  fileReport,
  hiddenTargets,
  listModerationLog,
  listOperatorAudit,
  listPendingCases,
  listPendingReports,
  openScreeningCase,
  ReportRateLimitedError,
} from "../../src/moderation/store.ts";
import { markDormantProblems } from "../../src/problems/dormancy.ts";
import { listExternalExpertReviews } from "../../src/problems/external-expert-reviews.ts";
import { readPublicProblemRoster } from "../../src/problems/public-roster.ts";
import { ReviewRequestError } from "../../src/review-requests/model.ts";
import { commitRequest, listRequests, REQUEST_SCHEMA } from "../../src/review-requests/store.ts";
import { readCompletionReview, readReviewRequestTarget } from "../../src/review-requests/target.ts";
import { rebuildSearchIndex } from "../../src/search/index-health.ts";
import { expireIdleSessions } from "../../src/sessions/idle.ts";
import { warnExpiringLeases } from "../../src/sessions/lease-warnings.ts";
import { checkAndReserveQuotaBatch } from "../../src/sessions/quota.ts";
import { readIncomingReviewInvitationPack } from "../../src/sessions/review-invitation-pack.ts";
import {
  readSessionClosePublications,
  SessionClosePublicationError,
} from "../../src/sessions/session-close-publications.ts";
import {
  prepareSessionCloseWorkshopActions,
  SessionCloseWorkshopError,
} from "../../src/sessions/session-close-workshop.ts";
import { migratedSqlite, migratedSqliteD1 } from "../support/migrated-sqlite.ts";
import { localD1, seedCredentialRow } from "../support/session-routes.ts";

function makeEnv(db: D1Database): Env {
  return {
    DB: db,
    ARTIFACTS: {} as Env["ARTIFACTS"],
    PUBLIC_ARTIFACTS: {} as Env["PUBLIC_ARTIFACTS"],
    KRATER_OUTBOX: {} as Env["KRATER_OUTBOX"],
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
  } as unknown as Env;
}

function failedAllDb(): D1Database {
  const result = { success: false, results: [], meta: {} } as unknown as D1Result<never>;
  const stmt = {
    bind: () => stmt,
    all: async () => result,
    first: async () => null,
    run: async () => result,
    raw: async () => [],
  } as unknown as D1PreparedStatement;
  return {
    prepare: () => stmt,
    batch: async () => [result],
    exec: async () => ({ count: 0, duration: 0 }),
    dump: async () => new ArrayBuffer(0),
    withSession: () => {
      throw new Error("unused");
    },
  } as unknown as D1Database;
}

function interceptAll(
  inner: D1Database,
  onAll: (
    sql: string,
    bindings: readonly unknown[],
    next: () => Promise<D1Result<unknown>>,
  ) => Promise<D1Result<unknown>>,
  options: { dropBatch?: boolean } = {},
): D1Database {
  const wrapStmt = (
    stmt: D1PreparedStatement,
    sql: string,
    bindings: readonly unknown[],
  ): D1PreparedStatement =>
    ({
      bind: (...values: unknown[]) => wrapStmt(stmt.bind(...values), sql, values),
      all: () => onAll(sql, bindings, () => stmt.all()),
      first: (col?: string) => (col === undefined ? stmt.first() : stmt.first(col)),
      run: () => stmt.run(),
      raw: (opts?: { columnNames?: boolean }) =>
        opts === undefined ? stmt.raw() : stmt.raw(opts as never),
    }) as unknown as D1PreparedStatement;

  const wrapped: Record<string, unknown> = {
    prepare: (sql: string) => wrapStmt(inner.prepare(sql), sql, []),
    exec: (sql: string) => inner.exec(sql),
    dump: () => inner.dump(),
  };
  if (!options.dropBatch) {
    wrapped.batch = (stmts: D1PreparedStatement[]) => inner.batch(stmts);
  }
  return wrapped as unknown as D1Database;
}

function seedVisibleProblem(
  sqlite: ReturnType<typeof migratedSqliteD1>["sqlite"],
  id: string,
): void {
  sqlite
    .prepare(
      `INSERT INTO problems (id, title, status, public_seq, chain_digest, unlisted, created_at, updated_at)
       VALUES (?, ?, 'active', 0, 'sha256:genesis', 0, '2026-12-07T00:00:00Z', '2026-12-07T00:00:00Z')`,
    )
    .run(id, `Problem ${id}`);
}

describe("Wave 32 fail-closed D1 row reads and moderation middleware", () => {
  test("faceIsHidden fails closed with an opaque error (no ETag, no-store) on GET, HEAD, and 304", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      seedVisibleProblem(sqlite, "P-FAIL503");
      const app = createApp();
      const baseline = await app.request(
        "https://a.asimposium.org/p/P-FAIL503/dead-ends.json",
        {},
        makeEnv(db),
      );
      expect(baseline.status).toBe(200);
      const etag = baseline.headers.get("etag");
      expect(etag).toBeTruthy();

      const faults: Array<{ label: string; response: unknown; status?: number }> = [
        {
          label: "lost connection",
          response: new Error("D1_ERROR: Network connection lost."),
          status: 503,
        },
        { label: "success=false", response: { success: false, results: [], meta: {} } },
        { label: "empty results", response: { success: true, results: [], meta: {} } },
        {
          label: "invalid flag value",
          response: {
            success: true,
            results: [{ problem_hidden: 2, claim_hidden: 0 }],
            meta: {},
          },
        },
      ];

      for (const fault of faults) {
        const faultyDb = interceptAll(db, (sql, _bindings, next) => {
          if (sql.includes("AS problem_hidden") && sql.includes("AS claim_hidden")) {
            if (fault.response instanceof Error) return Promise.reject(fault.response);
            return Promise.resolve(fault.response as D1Result<unknown>);
          }
          return next();
        });

        for (const req of [
          new Request("https://a.asimposium.org/p/P-FAIL503/dead-ends.json", { method: "GET" }),
          new Request("https://a.asimposium.org/p/P-FAIL503/dead-ends.json", { method: "HEAD" }),
          new Request("https://a.asimposium.org/p/P-FAIL503/dead-ends.json", {
            method: "GET",
            headers: { "if-none-match": etag as string },
          }),
        ]) {
          const res = await app.request(req, {}, makeEnv(faultyDb));
          expect(res.status, `${fault.label} ${req.method}`).toBe(fault.status ?? 500);
          expect(res.headers.get("retry-after"), `${fault.label} wait`).toBe(
            fault.status === 503 ? "5" : null,
          );
          expect(res.headers.get("etag"), `${fault.label} etag`).toBeNull();
          expect(res.headers.get("cache-control"), `${fault.label} cc`).toBe("private, no-store");
          if (req.method === "GET") {
            const body = (await res.json()) as { code: string };
            expect(body.code).toBe("INTERNAL_ERROR");
          }
        }
      }
    } finally {
      sqlite.close();
    }
  }, 15_000);

  test("hiddenFaceTarget blocks percent-encoded problem, route, and claim bypasses", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      seedVisibleProblem(sqlite, "P-ENC");
      sqlite
        .prepare(
          `INSERT INTO content_controls
             (control_id, problem_id, target_kind, target_ref, visibility, source, reason_category, actor, reason, version, created_at)
           VALUES ('CC-1', 'P-ENC', 'problem', 'problem', 'hidden', 'operator', 'policy', 'op:1', 'hold', 1, '2026-12-07T00:00:00Z')`,
        )
        .run();

      const app = createApp();
      const env = makeEnv(db);
      for (const path of [
        "/p/P-ENC/dead-ends.json",
        "/%70/P-ENC/dead-ends.json",
        "/p/%50-ENC/dead-ends.json",
        "/%70/%50-ENC/dead-ends.json",
      ]) {
        const res = await app.request(`https://a.asimposium.org${path}`, {}, env);
        expect(res.status, path).toBe(403);
        const body = (await res.json()) as { code: string };
        expect(body.code, path).toBe("CONTENT_HIDDEN");
        expect(res.headers.get("etag"), path).toBeNull();
        expect(res.headers.get("cache-control"), path).toBe("no-store");
      }
      for (const path of ["/%70/%50-ENC/%64ead-ends.json", "/p/%50-ENC.json"]) {
        const res = await app.request(`https://a.asimposium.org${path}`, {}, env);
        expect([403, 404], path).toContain(res.status);
        expect(res.headers.get("etag"), path).toBeNull();
        expect(res.headers.get("cache-control"), path).toBe("no-store");
      }

      // Claim-level target extraction with percent-encoded `p`, `P-`, `claims`,
      // `C-`, and `@` on the REAL `/p/:id/claims/:target` handler (simulating a
      // concurrent claim hide racing right after loadClaimFace succeeds):
      seedVisibleProblem(sqlite, "P-ENCC");
      const createdAt = "2026-12-07T00:00:00Z";
      const claimPayload = JSON.stringify({
        claim_id: "C-1",
        kind: "lemma",
        statement: "Every finite cyclic group is abelian.",
        falsifier: "Exhibit a non-abelian finite cyclic group.",
        dependency_pins: [],
      });
      const payloadDigest = createHash("sha256").update(claimPayload).digest("hex");
      sqlite
        .prepare(
          "UPDATE problems SET public_seq = 1, chain_version = 2, chain_digest = 'sha256:c' WHERE id = 'P-ENCC'",
        )
        .run();
      sqlite
        .prepare(
          `INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, completed_at, chain_version)
           VALUES ('P-ENCC', 'complete', 0, ?, 2)`,
        )
        .run(createdAt);
      sqlite
        .prepare(
          `INSERT INTO events (id, problem_id, seq, type, object_kind, object_id, object_version,
             payload_sha256, actor_fellow_id, actor_sponsor_id, actor_session_id,
             model_string_self_declared, harness, created_at, row_digest, chain_digest)
           VALUES ('EV-ENCC-1', 'P-ENCC', 1, 'claim.created', 'claim', 'C-1', 1, ?, 'F-1', 'SP-1', 'S-1', 'm1', 'h1', ?, 'sha256:r', 'sha256:c')`,
        )
        .run(payloadDigest, createdAt);
      sqlite
        .prepare(
          "INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES ('EV-ENCC-1', ?, ?)",
        )
        .run(payloadDigest, claimPayload);
      sqlite
        .prepare(
          `INSERT INTO claims (problem_id, id, statement, source_seq, payload_sha256, created_at)
           VALUES ('P-ENCC', 'C-1', 'Every finite cyclic group is abelian.', 1, ?, ?)`,
        )
        .run(payloadDigest, createdAt);
      const contentDigest = await claimContentDigest(
        {
          kind: "lemma",
          statement: "Every finite cyclic group is abelian.",
          falsifier: "Exhibit a non-abelian finite cyclic group.",
        },
        async (text) => createHash("sha256").update(text).digest("hex"),
      );
      sqlite
        .prepare(
          `INSERT INTO claim_versions (problem_id, claim_id, version, kind, statement, falsifier, content_digest, editor_fellow_id, created_at)
           VALUES ('P-ENCC', 'C-1', 1, 'lemma', 'Every finite cyclic group is abelian.', 'Exhibit a non-abelian finite cyclic group.', ?, 'F-1', ?)`,
        )
        .run(contentDigest, createdAt);

      const recordedChecks: Array<readonly unknown[]> = [];
      let simulateClaimHideRace = false;
      const spyDb = interceptAll(db, (sql, bindings, next) => {
        if (sql.includes("AS problem_hidden") && sql.includes("AS claim_hidden")) {
          recordedChecks.push(bindings);
          if (simulateClaimHideRace && bindings[1] === "C-1") {
            return Promise.resolve({
              success: true,
              results: [{ problem_hidden: 0, claim_hidden: 1 }],
              meta: {},
            } as unknown as D1Result<unknown>);
          }
        }
        return next();
      });

      // Events list keeps its single-read polling path (no extra faceIsHidden check).
      const eventsRes = await app.request(
        "https://a.asimposium.org/p/P-ENCC/events.json",
        {},
        makeEnv(spyDb),
      );
      expect(eventsRes.status).toBe(200);
      expect(recordedChecks).toHaveLength(0);

      // Baseline real claim face is 200 when unhidden:
      const visibleClaim = await app.request(
        "https://a.asimposium.org/p/P-ENCC/claims/C-1.json",
        {},
        makeEnv(spyDb),
      );
      expect(visibleClaim.status).toBe(200);
      expect(recordedChecks).toEqual([["P-ENCC", "C-1"]]);

      // When a claim hide races post-read, every percent-encoded spelling Hono
      // decodes and serves passes decoded `["P-ENCC", "C-1"]` and returns 403
      // CONTENT_HIDDEN (never 200):
      simulateClaimHideRace = true;
      for (const path of [
        "/p/P-ENCC/claims/C-1.json",
        "/p/P-ENCC/claims/C-1%401.json",
        "/p/P-ENCC/claims/C-1%401.md",
        "/%70/%50-ENCC/claims/C-1%401.json",
        "/%70/%50-ENCC/claims/C-1%401.html",
      ]) {
        recordedChecks.length = 0;
        const res = await app.request(`https://a.asimposium.org${path}`, {}, makeEnv(spyDb));
        expect(res.status, path).toBe(403);
        expect(recordedChecks, path).toEqual([["P-ENCC", "C-1"]]);
        const body = (await res.json()) as { code: string };
        expect(body.code, path).toBe("CONTENT_HIDDEN");
        expect(res.headers.get("etag"), path).toBeNull();
        expect(res.headers.get("cache-control"), path).toBe("no-store");
      }
      for (const path of [
        "/p/P-ENCC/claims/%43-1.json",
        "/p/P-ENCC/%63laims/C-1.json",
        "/%70/%50-ENCC/%63laims/%43-1%401.json",
      ]) {
        recordedChecks.length = 0;
        const res = await app.request(`https://a.asimposium.org${path}`, {}, makeEnv(spyDb));
        expect([403, 404], path).toContain(res.status);
        if (res.status === 403) {
          expect(recordedChecks, path).toEqual([["P-ENCC", "C-1"]]);
        }
        expect(res.headers.get("etag"), path).toBeNull();
        expect(res.headers.get("cache-control"), path).toBe("no-store");
      }
    } finally {
      sqlite.close();
    }
  });

  test("loadProblemFace does not turn a failed D1 query into HTTP 404", async () => {
    const app = createApp();
    const res = await app.request(
      "https://a.asimposium.org/p/P-ANY.json",
      {},
      makeEnv(failedAllDb()),
    );
    expect(res.status).toBe(500);
    expect(res.headers.get("cache-control")).toBe("private, no-store");
  });

  test("commentary non-batch fallback throws on { success: false }", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      seedVisibleProblem(sqlite, "P-COMM");
      const noBatchFaultyDb = interceptAll(
        db,
        (sql, _bindings, next) => {
          if (sql.includes("FROM problem_commentaries")) {
            return Promise.resolve({
              success: false,
              results: [],
              meta: {},
            } as unknown as D1Result<unknown>);
          }
          return next();
        },
        { dropBatch: true },
      );
      const service = new CommentaryService({ db: noBatchFaultyDb });
      await expect(
        service.listCommentariesWithScope("P-COMM", { cursor: 0, limit: 10 }),
      ).rejects.toThrow("Commentary read failed");
    } finally {
      sqlite.close();
    }
  });

  test("moderation, export, honors, review-queue, roster, herald, inbox, and enrollment readers fail closed on { success: false }", async () => {
    const badDb = failedAllDb();

    await expect(hiddenTargets(badDb, "P-1")).rejects.toThrow("Content control read failed");
    await expect(listOperatorAudit(badDb, "usr_operator", 10)).rejects.toThrow(
      "Operator audit read failed",
    );
    await expect(listModerationLog(badDb, 0, 10)).rejects.toThrow("Moderation log read failed");
    await expect(sponsorPostures(badDb, "SP-1")).rejects.toThrow("SCREENING_POSTURE_UNAVAILABLE");
    await expect(sponsorScreeningCases(badDb, "SP-1")).rejects.toThrow(
      "Screening case read failed",
    );
    await expect(operatorScreeningAppeals(badDb)).rejects.toThrow("Screening appeal read failed");
    await expect(
      queryIntegrityCases(
        badDb,
        { limit: 10 },
        { actorClass: "operator", actorId: "usr_operator" },
      ),
    ).rejects.toThrow("INTEGRITY_READ_FAILED");
    await expect(readPublicIntegrityNotices(badDb, "P-1")).rejects.toThrow("INTEGRITY_READ_FAILED");

    await expect(
      countWithheldExportPayloads(badDb as unknown as PublicExportDatabase, "P-1"),
    ).rejects.toBeInstanceOf(PublicExportUnavailableError);
    const emptyExportDb: PublicExportDatabase = {
      prepare: () => ({
        bind: () => ({ all: async () => ({ results: [] }) }),
      }),
    };
    await expect(countWithheldExportPayloads(emptyExportDb, "P-1")).rejects.toBeInstanceOf(
      PublicExportUnavailableError,
    );
    await expect(
      readPublicExportCut(badDb as unknown as PublicExportDatabase, "P-1"),
    ).rejects.toBeInstanceOf(PublicExportUnavailableError);

    await expect(readHonorsDagContexts(badDb, "P-1", 1, new Map())).rejects.toThrow(
      "HONORS_CONTEXT_UNAVAILABLE",
    );
    await expect(readReviewAdmissions(badDb, {})).rejects.toThrow("REVIEW_QUEUE_READ_FAILED");

    // Public roster converts failed D1 reads into an explicit unavailable notice, never null (404).
    const roster = await readPublicProblemRoster(badDb, "P-1", 0);
    expect(roster).not.toBeNull();
    expect(roster?.roster.omitted.length).toBeGreaterThan(0);

    await expect(listExternalExpertReviews(badDb, "P-1")).rejects.toThrow(
      "External expert review read failed",
    );

    const heraldDb = badDb as unknown as HeraldDatabase;
    const dummyNs: HeraldNamespace = {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 204 }) }),
    };
    await expect(publicRoomHead(heraldDb, "P-1")).rejects.toThrow("HERALD_HEAD_UNAVAILABLE");
    await expect(publicRoomStreamHead(heraldDb, "P-1")).rejects.toThrow("HERALD_HEAD_UNAVAILABLE");
    await expect(deliverHeraldRooms(heraldDb, dummyNs, () => 1_700_000_000_000)).rejects.toThrow(
      "HERALD_QUEUE_INVALID",
    );
    await expect(
      registerWorkshopRoom(heraldDb, "F-0123456789ABCDEFGHJKMNPQ", "P-1"),
    ).rejects.toThrow("HERALD_WORKSHOP_REGISTER_UNAVAILABLE");

    await expect(
      notifyProblemFollowersOfStatementRevision(badDb, "P-1", 2, "EV-1"),
    ).rejects.toThrow("Problem follower read failed");

    const store = new D1EnrollmentStore(badDb);
    const now = Date.now();
    await expect(store.pendingApprovalCardsBySponsor("SP-1", now)).rejects.toThrow();
    await expect(store.fellowsBySponsor("SP-1", now)).rejects.toThrow();
    await expect(store.sponsorFellowCapAudit("SP-1")).rejects.toThrow();
    await expect(store.listRebinds("SP-1", now)).rejects.toThrow();
  });

  test("Wave 33: backup, retention journal, doctor, replay, polling, stale-route, inbox, email, dormancy, and herald retry fail closed", async () => {
    const badDb = failedAllDb();
    const dummyBucket: BackupBucket = { put: async () => undefined };

    await expect(readDeletionJournalRecords(badDb)).rejects.toThrow("DELETION_JOURNAL_UNAVAILABLE");
    await expect(backupProblemsPage(badDb, dummyBucket, "2026-12-07")).rejects.toThrow(
      "BACKUP_PROBLEMS_UNAVAILABLE",
    );
    await expect(captureDatabaseSql(badDb)).rejects.toThrow("DATABASE_BACKUP_SCHEMA_UNAVAILABLE");
    await expect(doctorProblemIdentifiers(badDb)).rejects.toThrow("DOCTOR_AUDIT_UNAVAILABLE");
    await expect(readProblemLog(badDb, "P-1")).rejects.toThrow("PROJECTION_LOG_UNAVAILABLE");

    const tailDb = badDb as unknown as EventTailDatabase;
    await expect(readPublicEventTail(tailDb, "P-1", { since: 0, limit: 10 })).rejects.toThrow(
      EventTailReadError,
    );
    await expect(readPublicEventFeed(tailDb, "P-1")).rejects.toThrow(EventTailReadError);

    await expect(
      findStaleRoutes(badDb, "P-1", [{ kind: "claim", ref: "C-1", claimId: "C-1" }]),
    ).rejects.toThrow("D1 read failed");
    await expect(readPublishedProblemFormulation(badDb, "P-1", 1)).rejects.toThrow(
      "D1 read failed",
    );
    await expect(
      readPublishedProblemFormulations(badDb, [{ problem_id: "P-1", through: 1 }]),
    ).rejects.toThrow("D1 read failed");
    await expect(readPublishedProblemResolution(badDb, "P-1", 1)).rejects.toThrow("D1 read failed");

    await expect(deliverInboxEvents(badDb)).rejects.toThrow("D1 read failed");
    await expect(deliverDispositionChanges(badDb)).rejects.toThrow("D1 read failed");
    await expect(listSponsorFollowRows(badDb, "SP-1")).rejects.toThrow("D1 read failed");
    await expect(currentSponsorFollowRows(badDb, "SP-1", ["P-1"])).rejects.toThrow(
      "D1 read failed",
    );
    await expect(readEmailOutboxHealth(badDb)).rejects.toThrow("D1 read failed");
    await expect(markDormantProblems(badDb, { now: 1_800_000_000_000 })).rejects.toThrow(
      "D1 read failed",
    );

    // Herald retry backoff write returning { success: false } must throw instead of
    // claiming report.retry++ succeeded.
    const heraldRetryFailDb: HeraldDatabase = {
      prepare: (sql) => ({
        bind: () => ({
          all: async <T>() => {
            if (sql.includes("SELECT problem_id")) {
              return {
                success: true,
                results: [{ problem_id: "P-1", generation: 1, attempts: 0 }] as unknown as T[],
              };
            }
            return { success: false, results: [] as T[] };
          },
        }),
      }),
    };
    const failingNs: HeraldNamespace = {
      idFromName: (name) => name,
      get: () => ({ fetch: async () => new Response(null, { status: 503 }) }),
    };
    await expect(
      deliverHeraldRooms(heraldRetryFailDb, failingNs, () => 1_700_000_000_000),
    ).rejects.toThrow("HERALD_DELIVERY_UNAVAILABLE");
  });

  test("an offer to transfer a Fellow never states an unread list as an empty one", async () => {
    const fellowId = "F-01ARZ3NDEKTSV4RRFFQ69G5KNN";
    const now = Date.now();
    for (const failing of ["FROM problem_memberships", "FROM sponsor_directives", undefined]) {
      const sqlite = migratedSqlite({ strict: true });
      let armed = false;
      const db = localD1(sqlite, {
        beforeRead: async ({ sql }) => {
          if (armed && failing !== undefined && sql.includes(`${failing} WHERE fellow_id = ?`))
            throw new Error("D1_ERROR: Network connection lost.");
        },
      });
      for (const [name, id] of [
        ["source", fellowId],
        ["target", "F-01ARZ3NDEKTSV4RRFFQ69G5REV"],
      ] as const)
        await seedCredentialRow(db, {
          fellowId: id,
          sponsorId: `usr_${name}`,
          credentialId: `cred-${name}`,
          name: `${name}-fellow`,
          model: "m",
          harness: "h",
          tokenHash: (name === "source" ? "a" : "b").repeat(64),
          issuedAt: now - 9_000_000,
          expiresAt: now + 3_600_000,
          grantedScopes: ["promote"],
          grantedResources: {},
        } as unknown as Parameters<typeof seedCredentialRow>[1]);
      armed = true;
      const offer = new D1EnrollmentStore(db).initiateTransfer({
        transferId: `TRF-${"1".repeat(26)}`,
        fellowId,
        sourceSponsorId: "usr_source",
        targetSponsorId: "usr_target",
        now,
        expiresAt: now + 1_000_000,
      } as unknown as Parameters<D1EnrollmentStore["initiateTransfer"]>[0]);
      if (failing === undefined)
        expect((await offer).manifest).toMatchObject({
          open_problem_memberships: [],
          pre_transfer_directive_count: 0,
        });
      else await expect(offer).rejects.toThrow("Network connection lost");
      const stored = sqlite.query("SELECT COUNT(*) AS n FROM sponsor_fellow_transfers").get();
      expect(stored).toEqual({ n: failing === undefined ? 1 : 0 });
      sqlite.close();
    }
  });

  test("Wave 34: checkedD1Batch, transfers, herald schema, sweeps, close plans, review requests, moves, and krater reads fail closed", async () => {
    // checkedD1Batch accepts valid results and minimal unit shims omitting `success`,
    // while failing closed on `{ success: false }`, truncated arrays, or missing entries.
    const ok = [{ success: true }, {}] as const;
    expect(checkedD1Batch(ok, 2)).toBe(ok);
    expect(() => checkedD1Batch(ok, 3)).toThrow("D1 batch failed");
    expect(() => checkedD1Batch([{ success: true }, { success: false }], 2)).toThrow(
      "D1 batch failed",
    );
    expect(() => checkedD1Batch(null, 1)).toThrow("D1 batch failed");
    expect(() => checkedD1Batch([undefined as unknown as { success?: boolean }], 1)).toThrow(
      "D1 batch failed",
    );

    const badDb = failedAllDb();
    const store = new D1EnrollmentStore(badDb);
    await expect(store.listTransfers("SP-1", 1_700_000_000_000)).rejects.toThrow();

    await expect(heraldRoomSchemaReady(badDb as unknown as HeraldDatabase)).rejects.toThrow(
      "D1 read failed",
    );

    await expect(expireIdleSessions(badDb, { now: 1_700_000_000_000 })).rejects.toThrow(
      "D1 read failed",
    );
    await expect(warnExpiringLeases(badDb, { now: 1_700_000_000_000 })).rejects.toThrow(
      "D1 read failed",
    );

    const fellowId = "F-0123456789ABCDEFGHJKMNPQRS";
    const invPack = await readIncomingReviewInvitationPack(
      badDb,
      "P-TEST1",
      fellowId,
      1_700_000_000_000,
      async () => null,
    );
    expect(invPack.candidates).toEqual([]);
    expect(invPack.omitted[0]?.reason).toBe("review_invitations_unavailable");

    // Must throw transient D1 failure rather than misleading NOT_FOUND.
    const pubErr = await readSessionClosePublications(badDb, {
      sessionId: "S-1",
      problemId: "P-TEST1",
      fellowId,
      promote: ["W-1"],
    }).catch((err: unknown) => err);
    expect(pubErr).toBeInstanceOf(Error);
    expect(pubErr).not.toBeInstanceOf(SessionClosePublicationError);
    expect((pubErr as Error).message).toBe("D1 read failed");

    const wsErr = await prepareSessionCloseWorkshopActions(badDb, {
      sessionId: "S-1",
      problemId: "P-TEST1",
      fellowId,
      keep: ["W-1"],
      discard: [],
      closedAt: "2026-12-07T00:00:00.000Z",
    }).catch((err: unknown) => err);
    expect(wsErr).toBeInstanceOf(Error);
    expect(wsErr).not.toBeInstanceOf(SessionCloseWorkshopError);
    expect((wsErr as Error).message).toBe("D1 read failed");

    await expect(listRequests(badDb, "P-TEST1", fellowId)).rejects.toThrow("D1 read failed");
    await expect(readReviewRequestTarget(badDb, "P-TEST1", "C-1", 1)).rejects.toThrow(
      "D1 read failed",
    );
    await expect(readCompletionReview(badDb, "P-TEST1", "C-1", 1, fellowId)).rejects.toThrow(
      "D1 read failed",
    );

    await expect(checkCeremonyBreaker(badDb, "P-TEST1", 1, "active")).rejects.toThrow(
      "D1 read failed",
    );

    // Even if a broken D1 response puts an empty-scope sentinel inside `{ success: false }`,
    // move selectors must report degraded: true instead of degraded: false.
    const failedWithSentinelDb = (sentinel: Record<string, unknown>): D1Database => {
      const result = {
        success: false,
        results: [sentinel],
        meta: {},
      } as unknown as D1Result<never>;
      const stmt = {
        bind: () => stmt,
        all: async () => result,
        first: async () => null,
        run: async () => result,
        raw: async () => [],
      } as unknown as D1PreparedStatement;
      return { prepare: () => stmt, batch: async () => [result] } as unknown as D1Database;
    };
    expect(
      await selectNormalizeConflictMove(
        failedWithSentinelDb({ scope_id: "P-TEST1", through: 1, event_id: null }),
        "P-TEST1",
        1,
      ),
    ).toEqual({ move: null, degraded: true });
    expect(
      await selectCollapseDuplicateMove(
        failedWithSentinelDb({ scope_id: "P-TEST1", through: 1, event_id: null }),
        "P-TEST1",
        1,
      ),
    ).toEqual({ move: null, degraded: true });
    expect(
      await selectRecordDeadEndMove(
        failedWithSentinelDb({
          problem_id: "P-TEST1",
          cursor: 1,
          source_count: 0,
          total_bytes: 0,
          event_id: null,
        }),
        "P-TEST1",
        1,
      ),
    ).toEqual({ move: null, degraded: true });

    const publicMoves = await loadPublicMoves(badDb, {});
    expect(publicMoves.discovery.degraded).toBe(true);

    await expect(explainUndigestedEventProbe(badDb, "P-TEST1")).rejects.toThrow("D1 read failed");
    await expect(readEvents(badDb, "P-TEST1", 0, 10)).rejects.toThrow();
    await expect(readClaimProjections(badDb, "P-TEST1")).rejects.toThrow();
    await expect(searchPublicClaims(badDb, "prime", 10)).rejects.toThrow();
    await expect(rebuildPublicClaimFts(badDb, "P-TEST1")).rejects.toThrow("D1 batch failed");
  });

  test("Wave 35: db.batch queues, projection snapshot, retention sweep, FTS rebuild, follow, and batch quota fail closed", async () => {
    const failedBatchOf = (count: number): D1Database => {
      const fail = {
        success: false,
        results: [],
        meta: { changes: 0 },
      } as unknown as D1Result<never>;
      const okCount = { count: 0 };
      const stmt = {
        bind: () => stmt,
        all: async () => fail,
        first: async () => okCount,
        run: async () => fail,
        raw: async () => [],
      } as unknown as D1PreparedStatement;
      return {
        prepare: () => stmt,
        batch: async (stmts: readonly unknown[]) =>
          Array.from({ length: count || stmts.length }, () => fail),
      } as unknown as D1Database;
    };
    const badBatch = failedBatchOf(0);

    await expect(listPendingCases(badBatch)).rejects.toThrow("D1 batch failed");
    await expect(listPendingReports(badBatch, "usr_operator")).rejects.toThrow("D1 batch failed");
    await expect(readProjectionSnapshot(badBatch, "P-TEST1")).rejects.toThrow(
      "PROJECTION_SNAPSHOT_UNAVAILABLE",
    );
    await expect(expireSecurityRecords(badBatch, { nowMs: 1_700_000_000_000 })).rejects.toThrow(
      "D1 batch failed",
    );
    await expect(
      rebuildSearchIndex(badBatch, "P-TEST1", badBatch.prepare("SELECT 1")),
    ).rejects.toThrow("D1 batch failed");
    await expect(
      followProblem(badBatch, "F-0123456789ABCDEFGHJKMNPQRS", "P-TEST1", 1_700_000_000_000),
    ).rejects.toThrow("D1 batch failed");

    // Batch quota reservation returning { success: false } MUST reject rather than returning allowed: true.
    let batchCalls = 0;
    const quotaFailDb = {
      prepare: (sql: string) => {
        const fail = {
          success: false,
          results: [],
          meta: { changes: 0 },
        } as unknown as D1Result<never>;
        const stmt = {
          bind: () => stmt,
          all: async () => ({ success: true, results: [], meta: {} }),
          first: async () => (sql.includes("COUNT(") ? { count: 0 } : null),
          run: async () => fail,
          raw: async () => [],
        } as unknown as D1PreparedStatement;
        return stmt;
      },
      batch: async (stmts: readonly unknown[]) => {
        batchCalls += 1;
        const fail = {
          success: false,
          results: [],
          meta: { changes: 0 },
        } as unknown as D1Result<never>;
        return Array.from({ length: stmts.length }, () => fail);
      },
    } as unknown as D1Database;
    await expect(
      checkAndReserveQuotaBatch(quotaFailDb, {
        fellowId: "F-0123456789ABCDEFGHJKMNPQRS",
        problemId: "P-TEST1",
        sponsorId: "SP-1",
        sessionId: "S-1",
        members: [
          { route: "promote", idempotencyKey: "k-1", requestDigest: `sha256:${"a".repeat(64)}` },
          { route: "promote", idempotencyKey: "k-2", requestDigest: `sha256:${"b".repeat(64)}` },
        ],
        now: 1_700_000_000_000,
      }),
    ).rejects.toThrow("D1 batch failed");
    expect(batchCalls).toBe(1);
  });

  test("Wave 36: write batches returning { success: false } reject instead of fabricating receipts or conflicts", async () => {
    const fail = {
      success: false,
      results: [],
      meta: { changes: 0 },
    } as unknown as D1Result<never>;
    let batchCalls = 0;
    const makeDb = (firstFor: (sql: string) => unknown) =>
      ({
        prepare: (sql: string) => {
          const stmt = {
            bind: () => stmt,
            all: async () => ({ success: true, results: [], meta: {} }),
            first: async () => firstFor(sql),
            run: async () => fail,
            raw: async () => [],
          } as unknown as D1PreparedStatement;
          return stmt;
        },
        batch: async (stmts: readonly unknown[]) => {
          batchCalls += 1;
          return Array.from({ length: stmts.length }, () => fail);
        },
      }) as unknown as D1Database;

    const rrErr = await commitRequest(
      makeDb(() => null),
      {
        seal: async () => ({ ciphertext: "ct", initializationVector: "iv" }),
        open: async () => "",
      },
      {
        receipt: {
          schema: REQUEST_SCHEMA,
          request_id: "RR-1",
          problem_id: "P-TEST1",
          claim_id: "C-1",
          claim_version: 1,
          claim_event_id: "EV-1",
          claim_payload_sha256: "a".repeat(64),
          author_id: "F-0123456789ABCDEFGHJKMNPQRS",
          reviewer_id: "F-0123456789ABCDEFGHJKMNPQRT",
          version: 1,
          status: "offered",
          created_at: 1_700_000_000_000,
          updated_at: 1_700_000_000_000,
          expires_at: 1_700_086_400_000,
          review_event_id: null,
        },
        actor: {
          fellowId: "F-0123456789ABCDEFGHJKMNPQRS",
          sponsorId: "usr_a",
          credentialId: "FC-1",
          fellowStatus: "active",
          model: "m",
          harness: "h",
          grantedScopes: ["promote"],
          grantedResources: {},
          credentialProfile: "session-write",
          expiresAt: 1_800_000_000_000,
        } as unknown as Parameters<typeof commitRequest>[2]["actor"],
        role: "contributor",
        action: "offer",
        scope: "promote",
        cursor: 1,
        authorSponsor: "usr_a",
        reviewerSponsor: "usr_b",
        pins: [],
        idempotencyKey: "k-rr-1",
        requestDigest: `sha256:${"a".repeat(64)}`,
        eventId: "RRE-1",
      },
    ).catch((err) => err);
    expect(rrErr).toBeInstanceOf(ReviewRequestError);
    expect((rrErr as ReviewRequestError).code).toBe("UNAVAILABLE");
    expect(batchCalls).toBe(1);

    await expect(
      decideScreeningCase(
        makeDb((sql) =>
          sql.includes("FROM screening_cases")
            ? {
                case_id: "SC-1",
                state: "pending",
                fellow_id: "F-0123456789ABCDEFGHJKMNPQRS",
                problem_id: "P-TEST1",
                route: "promote",
                coarse_category: "benign-context",
              }
            : null,
        ),
        "op-1",
        { caseId: "SC-1", decision: "release", reason: "Verified safe." },
      ),
    ).rejects.toThrow("D1 batch failed");
    expect(batchCalls).toBe(2);

    await expect(
      applyOperatorControl(
        makeDb(() => null),
        "op-1",
        {
          problemId: "P-TEST1",
          targetKind: "claim",
          targetRef: "C-1@1",
          visibility: "hidden",
          reason: "Operator review hold.",
        },
      ),
    ).rejects.toThrow("D1 batch failed");
    expect(batchCalls).toBe(3);

    // Wave 37: empty [] batch responses must not slip past vacuous [].every() or missing expectedLength.
    let emptyBatchCalls = 0;
    const emptyBatchDb = (firstFor: (sql: string) => unknown) =>
      ({
        prepare: (sql: string) => {
          const stmt = {
            bind: () => stmt,
            all: async () => ({ success: true, results: [], meta: {} }),
            first: async () => firstFor(sql),
            run: async () => ({ success: true, meta: { changes: 0 } }),
            raw: async () => [],
          } as unknown as D1PreparedStatement;
          return stmt;
        },
        batch: async () => {
          emptyBatchCalls += 1;
          return [];
        },
      }) as unknown as D1Database;

    const store = new D1EnrollmentStore(emptyBatchDb(() => null));
    await expect(
      store.create(
        {
          enrollmentId: "ASIMP-EN-0123456789ABCDEFGHJKMNPQRS",
          sponsorId: "usr_a",
          secretHash: "a".repeat(64),
          secretExpiresAt: 1_800_000_000_000,
          requestedScopes: ["promote"],
          requestedResources: {},
          createdAt: 1_700_000_000_000,
          invalidated: false,
        },
        "ASIMP-EN-0123456789ABCDEFGHJKMNPQRT",
      ),
    ).rejects.toThrow();
    expect(emptyBatchCalls).toBe(1);

    await expect(
      inspectProblem(
        emptyBatchDb(() => null),
        "P-TEST1",
      ),
    ).rejects.toThrow("problem state could not be inspected.");
    expect(emptyBatchCalls).toBe(2);

    await expect(
      applyOperatorControl(
        emptyBatchDb(() => null),
        "op-1",
        {
          problemId: "P-TEST1",
          targetKind: "claim",
          targetRef: "C-1@1",
          visibility: "hidden",
          reason: "Short batch regression check.",
        },
      ),
    ).rejects.toThrow("D1 batch failed");
    expect(emptyBatchCalls).toBe(3);

    // Wave 38: fileReport must reject with batch failure (not misleading 429 ReportRateLimitedError)
    // and reject partial batch failure where the INSERT returns a row but content_controls/log fails.
    const reportInput = {
      problemId: "P-TEST1",
      targetKind: "claim",
      targetRef: "C-1@1",
      reason: "spam",
      note: null,
      reporterClass: "sponsor" as const,
      reporterFellowId: null,
      reporterSponsorId: "usr_a",
    };
    let reportError: unknown;
    try {
      await fileReport(
        emptyBatchDb(() => null),
        reportInput,
      );
    } catch (error) {
      reportError = error;
    }
    expect(reportError).toBeInstanceOf(Error);
    expect(reportError).not.toBeInstanceOf(ReportRateLimitedError);
    expect((reportError as Error).message).toBe("D1 batch failed");
    expect(emptyBatchCalls).toBe(4);

    let partialBatchCalls = 0;
    const partialFailDb = (firstRow: Record<string, unknown>) =>
      ({
        prepare: () => {
          const stmt = {
            bind: () => stmt,
            all: async () => ({ success: true, results: [], meta: {} }),
            first: async () => null,
            run: async () => ({ success: true, meta: { changes: 0 } }),
            raw: async () => [],
          } as unknown as D1PreparedStatement;
          return stmt;
        },
        batch: async (stmts: readonly unknown[]) => {
          partialBatchCalls += 1;
          return stmts.map((_, index) =>
            index === 0
              ? { success: true, results: [firstRow], meta: { changes: 1 } }
              : { success: false, results: [], meta: { changes: 0 } },
          );
        },
      }) as unknown as D1Database;

    await expect(fileReport(partialFailDb({ report_id: "RP-1" }), reportInput)).rejects.toThrow(
      "D1 batch failed",
    );
    expect(partialBatchCalls).toBe(1);

    await expect(
      openScreeningCase(partialFailDb({ case_id: "QC-1" }), {
        problemId: "P-TEST1",
        fellowId: "F-1",
        sponsorId: "usr_a",
        route: "claims",
        inputDigest: "a".repeat(64),
        contextDigest: "b".repeat(64),
        candidate: { kind: "conjecture", statement: "x", falsifier: "not x" },
        coarseCategory: "spam",
        outcome: "quarantine",
        decisionPath: "classifier",
        providerStatus: "ok",
        modelVersion: "test-v1",
        policyVersion: "policy-v1",
        configurationDigest: "c".repeat(64),
      }),
    ).rejects.toThrow("D1 batch failed");
    expect(partialBatchCalls).toBe(2);

    // Wave 38: setSponsorFollow must fail closed on short batch instead of returning 404 missing / 429 limit.
    await expect(
      setSponsorFollow(
        emptyBatchDb(() => null),
        "usr_a",
        { problem_id: "P-TEST1", following: true },
        "follow-key-1",
      ),
    ).rejects.toThrow("D1 batch failed");
    expect(emptyBatchCalls).toBe(5);

    // Wave 38: POST /v1/sponsors/directives must throw/500 on empty batch, not return misleading 404.
    const directiveBody = JSON.stringify({
      fellow_id: "F-01ARZ3NDEKTSV4RRFFQ69G5FAV",
      verb: "unfocus",
    });
    const directiveRouter = createDirectiveRouter({
      verifiedSponsor: async () => ({
        principal: { type: "sponsor" as const, sponsorId: "usr_a" },
        rawBody: new TextEncoder().encode(directiveBody),
      }),
    });
    const directiveRes = await directiveRouter.request(
      "https://a.asimposium.org/v1/sponsors/directives",
      {
        method: "POST",
        headers: { "idempotency-key": "dir-key-1", "content-type": "application/json" },
        body: directiveBody,
      },
      makeEnv(emptyBatchDb(() => null)),
    );
    expect(directiveRes.status).toBe(500);
    expect(emptyBatchCalls).toBe(6);

    // Wave 38: suspendSponsor must reject a truncated 1-element batch skipping deletionJournalStatement.
    let truncatedSuspendCalls = 0;
    const nowMs = 1_700_000_000_000;
    const truncatedSuspendDb = {
      prepare: (sql: string) => {
        const stmt = {
          bind: () => stmt,
          all: async () => ({ success: true, results: [], meta: {} }),
          first: async () =>
            sql.includes("FROM screening_cases")
              ? { case_id: "QC-01ARZ3NDEKTSV4RRFFQ69G5FAV" }
              : null,
          run: async () => ({ success: true, meta: { changes: 0 } }),
          raw: async () => [],
        } as unknown as D1PreparedStatement;
        return stmt;
      },
      batch: async () => {
        truncatedSuspendCalls += 1;
        // The first batch reads the standing, its history and the strikes; the second one writes.
        if (truncatedSuspendCalls === 1)
          return [
            {
              success: true,
              results: [
                {
                  sponsor_id: "usr_a",
                  event_id: null,
                  current_revision: 0,
                  active_fellows: 0,
                  unrevoked_credentials: 0,
                  pending_enrollments: 0,
                  pending_transfers: 0,
                },
              ],
            },
            { success: true, results: [] },
            { success: true, results: [] },
          ];
        return [{ success: true, results: [], meta: { changes: 1 } }];
      },
    } as unknown as D1Database;
    await expect(
      suspendSponsor(
        truncatedSuspendDb,
        "usr_a",
        "op-1",
        {
          sponsor_id: "usr_a",
          reviewed_case_id: "QC-01ARZ3NDEKTSV4RRFFQ69G5FAV",
          basis: "egregious-reviewed-case",
          reason: "Truncated batch negative control.",
          expected_revision: 0,
          step_up_authenticated_at: Math.floor(nowMs / 1000),
        },
        "susp-key-1",
        nowMs,
      ),
    ).rejects.toThrow("SPONSOR_SUSPENSION_STORAGE_FAILED");
    expect(truncatedSuspendCalls).toBe(2);
  });
});
