/** Local test entrypoint only. Never referenced by a deployment configuration.
 * D1/R2 and all HTTP routes are real; the classifier returns fixture decisions.
 * Sponsor fixture methods exercise the production store, not Google/envelope auth.
 */
import { WorkerEntrypoint } from "cloudflare:workers";
import {
  canonicalJson,
  type FellowCredentialProfile,
  ProblemGovernanceEventSchema,
  ProblemStatementReviewEventSchema,
  type RequestedScope,
} from "@asimposium/contracts";
import type {
  D1Database,
  D1PreparedStatement,
  DurableObjectState,
  R2Bucket,
  ScheduledController,
  Request as WorkerRequest,
  Response as WorkerResponse,
} from "@cloudflare/workers-types";
import { createApp } from "../../src/app.ts";
import { refreshProblemNeeds } from "../../src/discovery/problem-needs.ts";
import {
  createResendFetchTransport,
  reconcileTransactionalEmailOutbox,
} from "../../src/email/transactional-email.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import {
  type EnrollmentPrincipal,
  EnrollmentService,
  enrollmentReplayProtectorFromBase64Url,
  retentionCredentialRevoker,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { publicWatchFetch } from "../../src/http/public-watch-cors.ts";
import { deliverDispositionChanges } from "../../src/inbox/disposition-change";
import { deliverInboxEvents } from "../../src/inbox/event-delivery.ts";
import production from "../../src/index";
import {
  deliverArtifactPublication,
  publicationScreenContext,
} from "../../src/krater/artifact-publication-outbox.ts";
import { reconcilePublishedArtifacts } from "../../src/krater/artifact-publication-reconcile.ts";
import { artifactPublicationFetch } from "../../src/krater/artifact-publication-runtime.ts";
import { artifactFetch } from "../../src/krater/artifact-runtime.ts";
import { reconcileArtifactStaging } from "../../src/krater/artifact-staging-retention.ts";
import { backupProblem, backupProblemsPage } from "../../src/krater/backup.ts";
import { BACKUP_RUN_KEY, runScheduledBackup } from "../../src/krater/backup-scheduler.ts";
import {
  checkpointVerifyKeys,
  signPendingCheckpoints,
} from "../../src/krater/checkpoint-signing.ts";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import { runDatabaseBackup } from "../../src/krater/database-backup.ts";
import {
  genesisChainDigest,
  redactEventContent,
  sha256Hex,
  writeClaim,
  writeLedgerBatch,
  writeLedgerEvent,
} from "../../src/krater/krater.ts";
import {
  type KraterOutboxEnv,
  KraterOutboxDrainer as ProductionKraterOutboxDrainer,
  requestKraterOutbox,
} from "../../src/krater/outbox-do.ts";
import {
  applyDeletionJournal,
  deletionSafeRestore,
  expireSecurityRecords,
  fetchLatestDeletionJournal,
  findResurrectedTargets,
  parseAndVerifyDeletionJournal,
  publishDeletionJournal,
  readDeletionJournalRecords,
} from "../../src/krater/retention.ts";
import { loadDeadEndRetryPage } from "../../src/ledger/dead-end-retry-service.ts";
import { computeDeadEndNormHash, loadFiredDeadEndTriggers } from "../../src/ledger/dead-ends.ts";
import { SCIENTIFIC_INDEPENDENCE_POLICY } from "../../src/ledger/scientific-checks.ts";
import { readScientificDispositions } from "../../src/ledger/scientific-disposition.ts";
import { settleRemovedFiles } from "../../src/moderation/content-removal.ts";
import { markDormantProblems } from "../../src/problems/dormancy.ts";
import { applyPublicProblemGovernance } from "../../src/problems/lifecycle-ledger.ts";
import {
  promotionScreeningBinding,
  WORKERS_AI_MODEL_VERSION,
  WORKERS_AI_POLICY_VERSION,
  type WorkersAiBinding,
} from "../../src/screening/workers-ai.ts";
import { expireIdleSessions } from "../../src/sessions/idle";
import { warnExpiringLeases } from "../../src/sessions/lease-warnings";
import {
  readDeadEndPack,
  readPackClaimHeads,
  readReviewQueuePack,
} from "../../src/sessions/ledger-pack.ts";
import { checkAndReserveQuota, parseSponsorLimit } from "../../src/sessions/quota.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";
import { normHash } from "../../src/split/policy.ts";
import { archiveStorage, type StorageFault } from "../support/backup-faults.ts";
import { CountedStorage, type Disturbance } from "../support/counted-storage.ts";
import { syntheticScoreBands, syntheticScreeningObservation } from "../support/screening.ts";

export { HeraldRoom } from "../../src/herald/room.ts";

/** Fixture provider only: real D1 and DO consumers exercise enqueue/delivery
 * without external inference. Hash vectors make no semantic-quality claim. */
export class KraterOutboxDrainer extends ProductionKraterOutboxDrainer {
  constructor(state: DurableObjectState, env: KraterOutboxEnv) {
    super(state, {
      ...env,
      embedText: async (text) => {
        const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
        return {
          vector: Array.from(new Uint8Array(digest), (byte) => (byte - 127.5) / 128),
          modelId: "local-fixture-hash-embedding",
          modelVersion: "v1",
        };
      },
    });
  }
}

import { deliverHeraldRooms, deliverWorkshopRooms } from "../../src/herald/outbox.ts";
import { heraldSseFetch } from "../../src/herald/room-sse.ts";
import {
  type HeraldRuntimeEnv,
  heraldRoomFetch,
  scheduleHeraldDelivery,
} from "../../src/herald/runtime.ts";
import { screenPromotionWithWorkersAI } from "../../src/screening/workers-ai.ts";

let artifactClock: number | null = null;
let screenCalls = 0;
let screeningDelayMs = 0;
let heldScreeningCall: number | null = null;
let heldPrivateBodyRead: { readonly key: string; blocked: boolean } | null = null;
let revokeDuringNextScreen = false;
let redactDuringNextScreen: string | null = null;
type ScreenMode =
  | "pass"
  | "reject"
  | "quarantine"
  | "boundary-hold"
  | "allow-with-warning"
  | "unavailable"
  | "wrong-digest"
  | "wrong-context"
  | "malformed-provider";
let screenMode: ScreenMode = "pass";
let lastScreen:
  | {
      kind: string;
      problemId: string;
      fellowId: string;
      digest: string;
      statement: string;
      publication_body: string;
      publication_context_body: string | undefined;
    }
  | undefined;
const app = createApp({
  screenPromotion: async (input, env) => {
    screenCalls += 1;
    const call = screenCalls;
    // A controller can hold one exact invocation while governance proceeds.
    // Each timer belongs to the held request's Workerd I/O context; no promise
    // is shared between RPC requests. A missing release fails closed.
    const releaseDeadline = Date.now() + 15_000;
    while (heldScreeningCall === call) {
      if (Date.now() >= releaseDeadline) throw new Error("Screening barrier was not released");
      await new Promise<void>((resolve) => setTimeout(resolve, 25));
    }
    if (redactDuringNextScreen !== null) {
      const eventId = redactDuringNextScreen;
      redactDuringNextScreen = null;
      await redactEventContent(env.DB, eventId, "privacy", new Date().toISOString());
    }
    // Keep the timer in this request's Workerd I/O context.
    if (screeningDelayMs > 0) {
      await new Promise<void>((resolve) => setTimeout(resolve, screeningDelayMs));
    }
    const digest = await crypto.subtle.digest(
      "SHA-256",
      new TextEncoder().encode(
        JSON.stringify({ statement: input.statement, falsifier: input.falsifier }),
      ),
    );
    // Deliberate fixture capture, not model-delivery or context-completeness proof.
    const publication = await promotionScreeningBinding(input);
    lastScreen = {
      kind: input.kind,
      problemId: input.problemId,
      fellowId: input.fellowId,
      statement: input.statement,
      publication_body: publication.body,
      publication_context_body:
        publication.contextualInput === undefined
          ? undefined
          : JSON.stringify(publication.contextualInput.context),
      digest: [...new Uint8Array(digest)]
        .map((value) => value.toString(16).padStart(2, "0"))
        .join(""),
    };
    if (revokeDuringNextScreen) {
      revokeDuringNextScreen = false;
      // Deterministically land a concurrent authority change after HTTP auth
      // and before the production writer's transaction. This is fixture setup,
      // not proof of the sponsor-facing credential-revocation route.
      const credential = await env.DB.prepare(
        "SELECT credential_id, sponsor_id, issued_at, last_used_at FROM fellow_tokens WHERE fellow_id = ? AND revoked_at IS NULL",
      )
        .bind(input.fellowId)
        .first<{
          credential_id: string;
          sponsor_id: string;
          issued_at: number;
          last_used_at: number | null;
        }>();
      if (!credential) throw new Error("Synthetic revoke prerequisite missing");
      await new D1EnrollmentStore(env.DB).revokeCredential({
        sponsorId: credential.sponsor_id,
        fellowId: input.fellowId,
        credentialId: credential.credential_id,
        eventId: `LEV-${crypto.randomUUID().replaceAll("-", "").toUpperCase().slice(0, 26)}`,
        requestId: lastScreen.digest,
        effectiveAt: Math.max(Date.now(), credential.issued_at, credential.last_used_at ?? 0),
      });
    }
    if (screenMode === "unavailable") throw new Error("synthetic provider unavailability");
    if (screenMode === "boundary-hold")
      return syntheticScreeningObservation(input, {
        decision: "quarantine",
        coarse_category: "dual-use-boundary",
        provider_status: "ok",
      });
    // The production Workers AI adapter and parser, given a model binding
    // whose output is not the expected JSON verdict. Only the binding is
    // synthetic; the parsing and fail-closed mapping are production code.
    if (screenMode === "malformed-provider")
      return screenPromotionWithWorkersAI(
        { run: async () => ({ response: 'verdict: PASS (probably) {"decision": ' }) },
        input,
      );
    if (
      screenMode === "reject" ||
      screenMode === "quarantine" ||
      screenMode === "allow-with-warning"
    )
      return syntheticScreeningObservation(input, {
        decision: screenMode,
        coarse_category: screenMode === "allow-with-warning" ? "dual-use-boundary" : "injection",
        provider_status: "ok",
      });
    const observation = await syntheticScreeningObservation(input, {
      decision: input.statement.includes("LOCAL_POLICY_CANARY") ? "reject" : "pass",
      coarse_category: input.statement.includes("LOCAL_POLICY_CANARY")
        ? "injection"
        : "benign-context",
      provider_status: "ok",
    });
    if (screenMode === "wrong-context")
      return { ...observation, evaluated_context_digest: `sha256:${"0".repeat(64)}` };
    return screenMode === "wrong-digest"
      ? { ...observation, evaluated_body_digest: `sha256:${"0".repeat(64)}` }
      : observation;
  },
});

// Commentary uses the actual Workers AI adapter, rather than screenPromotion.
// Supply an explicit local classifier binding so this lane cannot accidentally
// pass by relying on an absent AI binding. Model answers are fixtures; parsing,
// fail-closed decisions, sponsor routes and D1 transactions are production code.
const commentaryFixtureAI: WorkersAiBinding = {
  async run(_model, input) {
    screenCalls += 1;
    const mode = screenMode;
    const delay = screeningDelayMs;
    if (delay > 0) await new Promise<void>((resolve) => setTimeout(resolve, delay));
    if (mode === "unavailable") throw new Error("Synthetic commentary classifier outage");
    if (mode === "malformed-provider" || mode === "wrong-digest" || mode === "wrong-context")
      return { response: "Invalid synthetic classifier response" };
    const submission = input.messages
      .filter((message) => message.role === "user")
      .map((message) => message.content)
      .join("\n");
    const decision =
      mode === "boundary-hold"
        ? "quarantine"
        : mode === "reject" || mode === "quarantine"
          ? mode
          : submission.includes("LOCAL_POLICY_CANARY")
            ? "reject"
            : "pass";
    const category =
      mode === "boundary-hold"
        ? "dual-use-boundary"
        : decision === "pass"
          ? "benign-context"
          : "injection";
    return {
      response: JSON.stringify(
        {
          decision,
          coarse_category: category,
          bands: syntheticScoreBands({ decision, coarse_category: category }),
        },
        // A model spells "no signal" as null and leaves no category out.
        (_key, value: unknown) => (value === undefined ? null : value),
      ),
    };
  },
};

/**
 * A competing write armed by a lane (ism6): it runs against the real D1 just
 * before the next request's first batch, i.e. after the route's reads and
 * before its write commits, which is the race window a check-then-act route
 * must survive. One-shot.
 */
let raceBeforeNextBatch: {
  readonly sql: string;
  readonly bindings: unknown[];
  /** Fire only on a batch containing a statement whose SQL includes this. */
  readonly matchSql?: string;
  /** Run after that batch has committed, before the route reads again. */
  readonly afterCommit?: true;
} | null = null;

/** A one-shot competing commit after a specified real read has completed.
 * The caller receives that original row while later production reads see the
 * committed change. This controls scheduling, never supplies a fabricated row. */
let raceAfterNextRead: {
  readonly matchSql: string;
  readonly commit: (db: D1Database) => Promise<void>;
} | null = null;

/** Hold one completed native read while a second mounted HTTP writer runs.
 * This changes scheduling only: both the old result and the competing
 * transition come from actual D1 and the ordinary production handlers. */
let heldRead: { readonly matchSql: string; blocked: boolean } | null = null;

/** The next request takes this one: its storage calls are counted and at most one is
 * disturbed (ejsx.62). A rival that a lane sends meanwhile runs undisturbed. */
let storageForNextRequest: CountedStorage | null = null;
let countedStorage: CountedStorage | null = null;

/**
 * A real event the competing write commits instead of the stand-in, so the
 * problem stays replayable and the projection-parity sweep still compares its
 * rows (x78n). The payload must be what replay expects of that event type.
 */
interface CompetingEvent {
  readonly eventType: string;
  readonly objectKind: string;
  readonly objectId: string;
  readonly objectVersion?: number;
  readonly createdAt?: string;
  /** Whose event it is. By default a Fellow that exists only for the race. */
  readonly fellowId?: string;
  readonly sponsorId?: string;
  readonly sessionId?: string;
  readonly payload: Record<string, unknown>;
}

/**
 * 4uvb: a genuine competing ledger write (a real, chained event; by default of
 * a test-only type that replay cannot judge) committed just before the next
 * batch that inserts an event, so the route's own write finds the head moved.
 */
let competingLedgerWriteBeforeNextBatch: {
  readonly problemId: string;
  /** Optional state change committed with the competing event (rg73). */
  readonly sql?: string;
  readonly bindings?: unknown[];
  readonly event?: CompetingEvent;
  readonly matchSql?: string;
} | null = null;

async function competingLedgerWrite(
  db: D1Database,
  problemId: string,
  change?: { readonly sql: string; readonly bindings: unknown[] },
  event?: CompetingEvent,
): Promise<void> {
  const id = crypto.randomUUID();
  const digest = [
    ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(id))),
  ]
    .map((value) => value.toString(16).padStart(2, "0"))
    .join("");
  await writeLedgerEvent(
    db,
    {
      problemId,
      eventId: `E-LANE-COMPETE-${id}`,
      idempotencyKey: `lane-compete-${id}`,
      requestDigest: digest,
      eventType: event?.eventType ?? "lane.competing-write",
      objectKind: event?.objectKind ?? "lane",
      objectId: event?.objectId ?? `LANE-${id}`,
      objectVersion: event?.objectVersion ?? 1,
      payloadJson: JSON.stringify(event?.payload ?? { competing: true }),
      createdAt: event?.createdAt ?? new Date().toISOString(),
      attribution: {
        fellowId: event?.fellowId ?? "F-LANE-COMPETITOR",
        sponsorId: event?.sponsorId ?? "usr_lane_competitor",
        sessionId: event?.sessionId ?? "S-LANE-COMPETITOR",
        modelSelfDeclared: "lane",
        harness: "lane",
      },
    },
    {
      statementsAfterEvent: ({ eventId }) => [
        ...(change === undefined
          ? []
          : [
              db
                .prepare(`${change.sql} AND EXISTS (SELECT 1 FROM events WHERE id = ?)`)
                .bind(...change.bindings, eventId),
            ]),
        ...(event?.eventType !== "problem.statement-revised"
          ? []
          : [
              db
                .prepare(`UPDATE claims SET statement_drift = 1
              WHERE problem_id = ? AND statement_version < ?
                AND EXISTS (SELECT 1 FROM events WHERE id = ?)`)
                .bind(problemId, event.objectVersion ?? 1, eventId),
            ]),
      ],
    },
  );
}

/** The statements (first 60 chars) of the batch the last race fired on. */
let lastRaceBatchSql: string[] = [];
let captureDependencyGuardErrors = false;
let dependencyGuardErrors: string[][] = [];

function dependencyGuardDiagnostic(error: unknown): string[] {
  const markers = new Set<string>();
  const seen = new Set<unknown>();
  for (let depth = 0; depth < 8 && error instanceof Error && !seen.has(error); depth++) {
    seen.add(error);
    // Only these fixed database invariant labels leave the fixture. No SQL,
    // authored content, error messages or request credentials are retained.
    if (
      error.message.includes(
        "SCIENTIFIC_REFERENCE_CHANGED: claim dependency history is closed, unavailable, or unbounded",
      )
    )
      markers.add("history-admission");
    if (error.message.includes("CLAIM_DEPENDENCY_CYCLE")) markers.add("cycle-trigger");
    error = error.cause;
  }
  return [...markers].sort();
}

function racingDb(db: D1Database): D1Database {
  // The SQL text of each statement this request prepares, so an armed race
  // can wait for one particular batch (e.g. the ledger write's).
  const sqlOf = new WeakMap<object, string>();
  const nativeOf = new WeakMap<object, D1PreparedStatement>();
  return new Proxy(db, {
    get(target, property) {
      if (property === "prepare") {
        return (query: string) => {
          const wrap = (statement: D1PreparedStatement): D1PreparedStatement => {
            sqlOf.set(statement, query);
            const wrapped = new Proxy(statement, {
              get(inner, key) {
                if (key === "bind") {
                  return (...values: unknown[]) => {
                    return wrap(inner.bind(...values));
                  };
                }
                const value = Reflect.get(inner, key);
                if ((key === "first" || key === "all") && typeof value === "function") {
                  return async (...args: unknown[]) => {
                    const result = await Reflect.apply(value, inner, args);
                    const barrier = heldRead;
                    if (barrier !== null && !barrier.blocked && query.includes(barrier.matchSql)) {
                      barrier.blocked = true;
                      const deadline = Date.now() + 15_000;
                      while (heldRead === barrier) {
                        if (Date.now() >= deadline) {
                          heldRead = null;
                          throw new Error("Read barrier was not released");
                        }
                        await new Promise<void>((resolve) => setTimeout(resolve, 25));
                      }
                    }
                    const race = raceAfterNextRead;
                    if (race !== null && query.includes(race.matchSql)) {
                      raceAfterNextRead = null;
                      await race.commit(target);
                    }
                    return result;
                  };
                }
                return typeof value === "function" ? value.bind(inner) : value;
              },
            });
            nativeOf.set(wrapped, statement);
            return wrapped;
          };
          return wrap(target.prepare(query));
        };
      }
      if (property === "batch") {
        return async (statements: Parameters<D1Database["batch"]>[0]) => {
          const native = statements.map((statement) => nativeOf.get(statement) ?? statement);
          const competing = competingLedgerWriteBeforeNextBatch;
          if (
            competing !== null &&
            native.some((statement) =>
              sqlOf.get(statement)?.includes(competing.matchSql ?? "INSERT INTO events"),
            )
          ) {
            competingLedgerWriteBeforeNextBatch = null;
            await competingLedgerWrite(
              target,
              competing.problemId,
              competing.sql === undefined
                ? undefined
                : { sql: competing.sql, bindings: competing.bindings ?? [] },
              competing.event,
            );
          }
          const race = raceBeforeNextBatch;
          const matches =
            race !== null &&
            (race.matchSql === undefined ||
              native.some((statement) => sqlOf.get(statement)?.includes(race.matchSql ?? "")));
          if (race !== null && matches) {
            raceBeforeNextBatch = null;
            lastRaceBatchSql = native.map((statement) =>
              (sqlOf.get(statement) ?? "?").slice(0, 60),
            );
            const compete = () =>
              target
                .prepare(race.sql)
                .bind(...race.bindings)
                .run();
            if (race.afterCommit) {
              const committed = await target.batch(native);
              await compete();
              return committed;
            }
            await compete();
          }
          try {
            return await target.batch(native);
          } catch (error) {
            if (captureDependencyGuardErrors)
              dependencyGuardErrors.push(dependencyGuardDiagnostic(error));
            throw error;
          }
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

/** Scheduling barrier after real R2 bytes have materialized. Each wait belongs
 * to the reading request's I/O context; RPC callers only change the marker. */
function heldPrivateBodyBucket(bucket: R2Bucket): R2Bucket {
  return new Proxy(bucket, {
    get(target, property) {
      if (property === "get") {
        return async (...args: Parameters<R2Bucket["get"]>) => {
          const object = await target.get(...args);
          const barrier = heldPrivateBodyRead;
          if (
            object === null ||
            !("arrayBuffer" in object) ||
            barrier === null ||
            args[0] !== barrier.key
          )
            return object;
          return new Proxy(object, {
            get(body, key) {
              if (key === "arrayBuffer") {
                return async () => {
                  const bytes = await body.arrayBuffer();
                  if (heldPrivateBodyRead !== barrier || barrier.blocked) return bytes;
                  barrier.blocked = true;
                  const deadline = Date.now() + 30_000;
                  while (heldPrivateBodyRead === barrier) {
                    if (Date.now() >= deadline)
                      throw new Error("Private body barrier was not released");
                    await new Promise<void>((resolve) => setTimeout(resolve, 25));
                  }
                  return bytes;
                };
              }
              const value = Reflect.get(body, key);
              return typeof value === "function" ? value.bind(body) : value;
            },
          });
        };
      }
      const value = Reflect.get(target, property);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
}

export default class DiscoveryLocalWorker extends WorkerEntrypoint<Env> {
  holdNextRead(matchSql: string): void {
    if (matchSql.length === 0 || matchSql.length > 200 || heldRead !== null)
      throw new Error("Read barrier requires one bounded SQL marker");
    heldRead = { matchSql, blocked: false };
  }

  readBlocked(): boolean {
    return heldRead?.blocked === true;
  }

  releaseRead(): void {
    heldRead = null;
  }

  countStorage(disturbance: Disturbance | null = null): void {
    storageForNextRequest = new CountedStorage(disturbance);
    countedStorage = storageForNextRequest;
  }

  storageHeld(): boolean {
    return countedStorage?.waiting === true;
  }

  releaseStorage(): void {
    countedStorage?.release();
  }

  storageReport() {
    if (countedStorage === null) throw new Error("No request was counted");
    const { calls, disturbed } = countedStorage;
    return { taken: storageForNextRequest === null, calls: [...calls], disturbed };
  }

  holdPrivateBodyRead(key: string): void {
    if (!/^cas\/sha256\/[a-f0-9]{64}$/.test(key) || heldPrivateBodyRead !== null)
      throw new Error("Private body barrier requires one CAS object");
    heldPrivateBodyRead = { key, blocked: false };
  }

  privateBodyReadBlocked(): boolean {
    return heldPrivateBodyRead?.blocked === true;
  }

  releasePrivateBodyRead(): void {
    heldPrivateBodyRead = null;
  }

  beginDependencyGuardDiagnostics(): void {
    dependencyGuardErrors = [];
    captureDependencyGuardErrors = true;
  }

  endDependencyGuardDiagnostics(): string[][] {
    captureDependencyGuardErrors = false;
    return dependencyGuardErrors;
  }
  /** The production cron handler (index.ts scheduled), so a lane drives it as
   * workerd does and its runtime logs are captured like any request's. */
  override async scheduled(controller: ScheduledController): Promise<void> {
    await production.scheduled(controller, this.env as never, this.ctx);
  }

  /** Arm one competing write for the next request's first batch (ism6). */
  armRaceBeforeNextBatch(sql: string, bindings: unknown[], matchSql?: string): void {
    raceBeforeNextBatch = { sql, bindings, ...(matchSql === undefined ? {} : { matchSql }) };
  }

  /** A competing write between a batch and what its route reads afterwards. */
  armRaceAfterBatch(sql: string, bindings: unknown[], matchSql: string): void {
    raceBeforeNextBatch = { sql, bindings, matchSql, afterCommit: true };
  }

  armRaceAfterNextRead(sql: string, bindings: unknown[], matchSql: string): void {
    if (matchSql.length === 0) throw new Error("Read scheduling requires an exact SQL marker");
    raceAfterNextRead = {
      matchSql,
      commit: async (db) => {
        await db
          .prepare(sql)
          .bind(...bindings)
          .run();
      },
    };
  }

  /** Controlled revocation through the real lifecycle service, not a direct
   * token UPDATE that the event/lease guards correctly refuse. This is not
   * proof of sponsor HTTP or Google authorization. */
  async armCredentialRevocationAfterNextInboxPage(token: string): Promise<void> {
    const binding = await this.service().credentialBinding(token);
    if (!binding) throw new Error("Inbox race credential unavailable");
    raceAfterNextRead = {
      matchSql: "FROM fellow_inbox_notices",
      commit: async (db) => {
        await this.service(db).revokeCredential(
          { type: "sponsor", sponsorId: binding.sponsorId },
          {
            fellow_id: binding.fellowId,
            credential_id: binding.credentialId,
            confirm: "revoke-credential",
            step_up_authenticated_at: Math.floor(Date.now() / 1000),
          },
          { idempotencyKey: `inbox-read-race-${binding.credentialId}` },
        );
      },
    };
  }

  /** The same for a whole Fellow, between a read of its request and the write after it. */
  armFellowRevocationAfterNextRead(sponsorId: string, fellowId: string, matchSql: string): void {
    if (matchSql.length === 0) throw new Error("Read scheduling requires an exact SQL marker");
    raceAfterNextRead = {
      matchSql,
      commit: async (db) => {
        await this.service(db).transitionFellow(
          { type: "sponsor", sponsorId },
          {
            fellow_id: fellowId,
            status: "revoked",
            confirm: "change-fellow-lifecycle",
            step_up_authenticated_at: Math.floor(Date.now() / 1000),
          },
          { idempotencyKey: `read-race-${fellowId}` },
        );
      },
    };
  }

  raceStillArmed(): boolean {
    return raceBeforeNextBatch !== null || raceAfterNextRead !== null;
  }

  lastRaceBatch(): string[] {
    return lastRaceBatchSql;
  }

  disarmRace(): void {
    raceBeforeNextBatch = null;
    raceAfterNextRead = null;
    competingLedgerWriteBeforeNextBatch = null;
  }

  /** A genuine chained event of a type no replayer knows (79n). */
  async appendUnknownEvent(problemId: string): Promise<void> {
    await competingLedgerWrite(this.env.DB, problemId);
  }

  /** Arm one genuine competing ledger write on this problem (4uvb). */
  armCompetingLedgerWrite(
    problemId: string,
    sql?: string,
    bindings?: unknown[],
    event?: CompetingEvent,
    matchSql?: string,
  ): void {
    competingLedgerWriteBeforeNextBatch = {
      problemId,
      ...(sql === undefined ? {} : { sql, bindings: bindings ?? [] }),
      ...(event === undefined ? {} : { event }),
      ...(matchSql === undefined ? {} : { matchSql }),
    };
  }

  competingWriteStillArmed(): boolean {
    return competingLedgerWriteBeforeNextBatch !== null;
  }

  // Deterministic interleaving after the actual route's reads, before its D1 batch.
  async heartbeatAfterPrecheck(
    token: string,
    sessionId: string,
    key: string,
    mutation: "close" | "revoke" | "pause" | "release" | "archive" | "remove-member",
  ) {
    const service = this.service();
    const binding = await service.credentialBinding(token);
    if (!binding) throw new Error("Heartbeat fixture credential unavailable");
    const protector = enrollmentReplayProtectorFromBase64Url(this.env.ENROLLMENT_REPLAY_KEY);
    const requestId = [
      ...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(key))),
    ]
      .map((value) => value.toString(16).padStart(2, "0"))
      .join("");
    let changed = false;
    const router = createSessionRouter({
      service,
      replayProtector: {
        open: (sealed, context) => protector.open(sealed, context),
        seal: async (plaintext, context) => {
          if (!changed) {
            changed = true;
            if (mutation === "close") {
              await this.env.DB.prepare("UPDATE sessions SET closed_at = ? WHERE session_id = ?")
                .bind(new Date().toISOString(), sessionId)
                .run();
            } else if (mutation === "revoke") {
              await new D1EnrollmentStore(this.env.DB).revokeCredential({
                sponsorId: binding.sponsorId,
                fellowId: binding.fellowId,
                credentialId: binding.credentialId,
                eventId: `LEV-${crypto.randomUUID().replaceAll("-", "").toUpperCase().slice(0, 26)}`,
                requestId,
                effectiveAt: Date.now(),
              });
            } else if (mutation === "pause") {
              await new D1EnrollmentStore(this.env.DB).transitionFellow({
                sponsorId: binding.sponsorId,
                fellowId: binding.fellowId,
                toStatus: "paused",
                eventId: `LEV-${crypto.randomUUID().replaceAll("-", "").toUpperCase().slice(0, 26)}`,
                requestId,
                effectiveAt: Date.now(),
              });
            } else if (mutation === "archive" || mutation === "remove-member") {
              const problem = await this.env.DB.prepare(
                "SELECT p.* FROM problems p JOIN sessions s ON s.problem_id = p.id WHERE s.session_id = ?",
              )
                .bind(sessionId)
                .first<Parameters<typeof applyPublicProblemGovernance>[1]>();
              if (problem === null) throw new Error("Heartbeat fixture problem unavailable");
              const governance = await this.governanceFromSnapshot(
                problem,
                binding.sponsorId,
                mutation === "archive"
                  ? { action: "set-admission-mode", mode: "archived-read-only" }
                  : {
                      action: "manage-member",
                      operation: "remove",
                      target_fellow_id: binding.fellowId,
                    },
                `${key}-governance`,
              );
              if (governance.status !== 200)
                throw new Error("Heartbeat fixture governance was refused");
            } else {
              await this.env.DB.prepare(
                "UPDATE leases SET status = 'released' WHERE session_id = ?",
              )
                .bind(sessionId)
                .run();
            }
          }
          return protector.seal(plaintext, context);
        },
      },
    });
    router.onError((error, c) =>
      c.json(
        {
          code: "HEARTBEAT_FIXTURE_FAILURE",
          error_name: error.name,
          contract_failure: error.message.includes("WRITE_REFUSED"),
          database_failure: error.message.includes("D1_ERROR"),
        },
        500,
      ),
    );
    const response = await router.fetch(
      new Request(`${this.env.STOA_ORIGIN}/v1/sessions/${sessionId}/heartbeat`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "idempotency-key": key,
          "content-type": "application/json",
          "User-Agent":
            "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        },
        body: "{}",
      }),
      this.env,
    );
    return { status: response.status, changed, body: await response.json() };
  }
  async retryTriggersAt(problemId: string, cursor: number) {
    return JSON.stringify(await loadFiredDeadEndTriggers(this.env.DB, problemId, 3, cursor));
  }

  /** Busy-history arrangement only: real chained events and atomic projections,
   * not HTTP publication/screening proof. The recipient notice comes from the
   * ordinary pack producer before this fixture is called. */
  async seedLaterDeadEnds(problemId: string, authorToken: string, sessionId: string) {
    const author = await this.service().credentialBinding(authorToken);
    if (!author) throw new Error("Dead-end history fixture identity unavailable");
    const db = this.env.DB;
    for (let index = 0; index < 200; index += 1) {
      const id = `DE-HISTORY-${index}`;
      const content = {
        approach: `Busy-history fixture examines the finite modular interval numbered ${index}.`,
        why_it_fails:
          "The bounded interval leaves every larger modulus outside the examined domain.",
        retry_predicate:
          "Retry when an induction covers the remaining unbounded modular intervals.",
      };
      const digest = await computeDeadEndNormHash(content.approach);
      const payload = canonicalJson({ ...content, dead_end_id: id, norm_hash: digest });
      await writeLedgerEvent(
        db,
        {
          problemId,
          eventId: `E-HISTORY-${index}`,
          idempotencyKey: `history-${index}`,
          requestDigest: await sha256Hex(payload),
          eventType: "dead_end.recorded",
          objectKind: "dead_end",
          objectId: id,
          objectVersion: 1,
          payloadJson: payload,
          createdAt: new Date().toISOString(),
          attribution: {
            fellowId: author.fellowId,
            sponsorId: author.sponsorId,
            sessionId,
            modelSelfDeclared: author.model,
            harness: author.harness,
          },
        },
        {
          statementsAfterEvent: ({ eventId, sequence, createdAt }) => [
            db
              .prepare(`
          INSERT INTO dead_ends (dead_end_id,problem_id,seq,approach,why_it_fails,retry_predicate,
            norm_hash,author_fellow_id,declared_model,created_at)
          SELECT ?,?,?,?,?,?,?,?,?,? FROM events WHERE id = ? AND seq = ?
        `)
              .bind(
                id,
                problemId,
                sequence,
                content.approach,
                content.why_it_fails,
                content.retry_predicate,
                digest,
                author.fellowId,
                author.model,
                createdAt,
                eventId,
                sequence,
              ),
          ],
        },
      );
    }
  }

  async deadEndPackAt(problemId: string, cursor: number) {
    return JSON.stringify(await readDeadEndPack(this.env.DB, problemId, cursor, "graveyard"));
  }

  /** Execute the production retry decoder and scientific evaluator inside
   * Workerd. The existing read barrier changes timing only; its statements
   * still execute against the genuine D1 binding. */
  async deadEndRetriesAt(problemId: string, cursor: number, fellowId?: string) {
    return JSON.stringify(
      await loadDeadEndRetryPage(
        heldRead === null ? this.env.DB : racingDb(this.env.DB),
        problemId,
        cursor,
        undefined,
        fellowId === undefined ? undefined : { fellowId },
      ),
    );
  }

  async reviewQueueAt(problemId: string, cursor: number, fellowId: string, sponsorId: string) {
    return JSON.stringify(
      await readReviewQueuePack(this.env.DB, problemId, cursor, { fellowId, sponsorId }),
    );
  }

  async packClaimBoardAt(problemId: string, cursor: number) {
    const heads = await readPackClaimHeads(this.env.DB, problemId, cursor, 128);
    const dispositions = await readScientificDispositions(this.env.DB, problemId, cursor, 128);
    return JSON.stringify({
      heads,
      dispositions: [...dispositions].map(([id, fold]) => ({
        id,
        version: fold.currentVersion,
        disposition: fold.disposition,
      })),
    });
  }

  override async fetch(request: WorkerRequest): Promise<WorkerResponse> {
    // Same layering as src/index.ts: Herald rooms outside CORS rebuilding, and
    // committed writes nudge rooms through the production delivery hook.
    const raw = request as unknown as Request;
    // The loopback receiver shares Node's event loop. A synchronous RPC
    // would block it. Bind the destination at startup, never from a request.
    if (raw.method === "POST" && new URL(raw.url).pathname === "/__fixtures/email-drain") {
      const local = this.env as Env & { LOCAL_EMAIL_PORT?: string; LOCAL_EMAIL_PROBE?: string };
      const port = Number(local.LOCAL_EMAIL_PORT);
      const apiKey = local.LOCAL_EMAIL_PROBE;
      if (
        !apiKey ||
        !Number.isInteger(port) ||
        port < 1024 ||
        port > 65535 ||
        this.env.RESEND_API_KEY
      )
        return new Response(null, { status: 404 }) as unknown as WorkerResponse;
      const transport = createResendFetchTransport({
        apiKey,
        endpoint: `http://127.0.0.1:${port}/emails`,
      });
      const summary = await reconcileTransactionalEmailOutbox(
        {
          DB: this.env.DB,
          AGORA_ORIGIN: this.env.AGORA_ORIGIN,
          RESEND_API_KEY: apiKey,
          EMAIL_FROM_ADDRESS: "notices@example.invalid",
        },
        transport,
      );
      return Response.json(summary) as unknown as WorkerResponse;
    }
    // Miniflare's Node RPC bridge waits synchronously for an exported method.
    // Run held retry reads over HTTP so the controller can concurrently call
    // readBlocked/releaseRead and commit a real signed governance request.
    // This adapter exists only in this local test entrypoint.
    if (raw.method === "POST" && new URL(raw.url).pathname === "/__fixtures/dead-end-retries") {
      try {
        const input = (await raw.json()) as {
          problem_id: string;
          cursor: number;
          fellow_id?: string;
        };
        return new Response(
          await this.deadEndRetriesAt(input.problem_id, input.cursor, input.fellow_id),
          { headers: { "content-type": "application/json" } },
        ) as unknown as WorkerResponse;
      } catch (error) {
        return Response.json(
          { error: error instanceof Error ? error.message : "Retry fixture read failed" },
          { status: 500 },
        ) as unknown as WorkerResponse;
      }
    }
    // Counting and an armed race apply to every route, the artifact routes in front included.
    const counted = storageForNextRequest;
    storageForNextRequest = null;
    const racedDb =
      raceBeforeNextBatch === null &&
      raceAfterNextRead === null &&
      heldRead === null &&
      competingLedgerWriteBeforeNextBatch === null &&
      !captureDependencyGuardErrors
        ? this.env.DB
        : racingDb(this.env.DB);
    const DB = counted?.database(racedDb) ?? racedDb;
    const plainArtifacts =
      heldPrivateBodyRead === null ? this.env.ARTIFACTS : heldPrivateBodyBucket(this.env.ARTIFACTS);
    const ARTIFACTS = counted?.bucket(plainArtifacts, "private") ?? plainArtifacts;
    const PUBLIC_ARTIFACTS =
      counted?.bucket(this.env.PUBLIC_ARTIFACTS, "public") ?? this.env.PUBLIC_ARTIFACTS;
    const artifactEnv = {
      ...this.env,
      DB,
      ...(counted === null ? {} : { ARTIFACTS, PUBLIC_ARTIFACTS }),
    };
    const response = await heraldRoomFetch(raw, this.env, () =>
      publicWatchFetch(raw, () =>
        heraldSseFetch(raw, this.env, () =>
          artifactPublicationFetch(raw, artifactEnv, () =>
            artifactFetch(
              raw,
              artifactEnv,
              () =>
                app.fetch(
                  raw,
                  {
                    ...this.env,
                    AI: commentaryFixtureAI as unknown as Env["AI"],
                    ARTIFACTS,
                    PUBLIC_ARTIFACTS,
                    DB,
                  },
                  this.ctx,
                ),
              () => artifactClock ?? Date.now(),
              (task) => this.ctx.waitUntil(task),
            ),
          ),
        ),
      ),
    );
    counted?.answered();
    scheduleHeraldDelivery(raw, response, counted === null ? this.env : artifactEnv, this.ctx);
    return response as unknown as WorkerResponse;
  }

  service(db: D1Database = this.env.DB): EnrollmentService {
    return new EnrollmentService({
      stoaOrigin: this.env.STOA_ORIGIN as string,
      agoraOrigin: this.env.AGORA_ORIGIN as string,
      store: new D1EnrollmentStore(db),
      replayProtector: enrollmentReplayProtectorFromBase64Url(this.env.ENROLLMENT_REPLAY_KEY),
    });
  }

  async mint(
    sponsorId: string,
    requestedScopes: readonly RequestedScope[] = ["promote", "review", "propose-problems"],
    problemBinding?: string,
    eventBudget?: number,
  ) {
    const principal = { type: "sponsor", sponsorId } as const;
    const service = this.service();
    await service.bootstrapSponsor(principal);
    return service.mint(principal, {
      requested_scopes: [...requestedScopes],
      ...(problemBinding === undefined ? {} : { problem_binding: problemBinding }),
      ...(eventBudget === undefined ? {} : { event_budget: eventBudget }),
    });
  }

  async approve(sponsorId: string, enrollmentId: string) {
    await this.service().decide({ type: "sponsor", sponsorId }, enrollmentId, {
      enrollment_id: enrollmentId,
      decision: "approve",
      step_up_authenticated_at: Math.floor(Date.now() / 1000),
    });
  }

  /** One migration file as one D1 batch: it commits as a whole or not at all. */
  async applyMigration(statements: readonly string[]): Promise<void> {
    await this.env.DB.batch(statements.map((statement) => this.env.DB.prepare(statement)));
  }

  /** A rebind of a transferred Fellow. Returns its id only, never the secret. */
  async mintTransferRebind(sponsorId: string, fellowId: string): Promise<string> {
    const rebind = await this.service().createSponsorFellowRebind(
      { type: "sponsor", sponsorId },
      {
        fellow_id: fellowId,
        confirm: "rebind-transferred-fellow",
        step_up_authenticated_at: Math.floor(Date.now() / 1000),
      },
    );
    return rebind.rebind_id;
  }

  async seedProblem(id: string, sponsorId = "usr_claims_sponsor_1") {
    const at = new Date().toISOString();
    const genesis = await genesisChainDigest(id);
    await this.env.DB.batch([
      this.env.DB.prepare(
        "INSERT INTO problems (id, public_seq, created_at, updated_at, chain_digest, chain_version, sponsor_id) VALUES (?, 0, ?, ?, ?, 2, ?)",
      ).bind(id, at, at, genesis, sponsorId),
      this.env.DB.prepare(
        "INSERT INTO problem_statement_versions (problem_id, version, statement, norm_hash, falsifier, motivation, created_at) VALUES (?, 1, 'Initial problem statement for ' || ?, 'sha256:init_' || ?, 'Initial falsifier', 'Initial motivation', ?)",
      ).bind(id, id, id, at),
      this.env.DB.prepare(
        "INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, completed_at, chain_version) VALUES (?, 'complete', 0, ?, 2)",
      ).bind(id, at),
    ]);
  }

  screeningCalls(): number {
    return screenCalls;
  }

  // HTTP journeys cover signed ingress. This seam isolates an authenticated
  // writer holding an obsolete read, against real D1 without a timer race.
  async governanceFromSnapshot(
    snapshot: Parameters<typeof applyPublicProblemGovernance>[1],
    sponsorId: string,
    action: Parameters<typeof applyPublicProblemGovernance>[3],
    key: string,
  ) {
    const response = await applyPublicProblemGovernance(
      this.env.DB,
      snapshot,
      sponsorId,
      action,
      new Request(`${this.env.STOA_ORIGIN}/v1/sponsors/problems/${snapshot.id}/lifecycle`, {
        method: "POST",
        headers: {
          "Idempotency-Key": key,
          "User-Agent":
            "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
        },
      }),
    );
    return { status: response.status, body: await response.json() };
  }

  redactPublicContent(eventId: string) {
    return redactEventContent(this.env.DB, eventId, "privacy", new Date().toISOString());
  }

  redactOnNextScreen(eventId: string): void {
    redactDuringNextScreen = eventId;
  }

  // Fault-inject a changed current sponsor binding to test historical pins.
  // There is no mounted transfer workflow yet; this does not certify one or
  // change immutable grants/tokens. Existing credentials may consequently fail.
  async changeCurrentSponsor(fellowId: string, sponsorId: string): Promise<void> {
    await this.env.DB.prepare("UPDATE enrollment_fellows SET sponsor_id = ? WHERE fellow_id = ?")
      .bind(sponsorId, fellowId)
      .run();
  }

  async transferFellow(
    fellowId: string,
    sourceSponsorId: string,
    targetSponsorId: string,
  ): Promise<{ transferId: string }> {
    const service = this.service();
    const now = Date.now();
    const sourcePrincipal: EnrollmentPrincipal = {
      type: "sponsor",
      sponsorId: sourceSponsorId,
    };
    const targetPrincipal: EnrollmentPrincipal = {
      type: "sponsor",
      sponsorId: targetSponsorId,
    };
    // One sponsor can receive several Fellows, and its row is never written again.
    await this.env.DB.prepare(
      `INSERT INTO sponsors (sponsor_id, created_at, last_seen_at)
       SELECT ?1, ?2, ?2 WHERE NOT EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = ?1)`,
    )
      .bind(targetSponsorId, now)
      .run();

    const nowSeconds = Math.floor(now / 1000);
    const initiated = await service.initiateSponsorFellowTransfer(
      sourcePrincipal,
      {
        fellow_id: fellowId,
        target_sponsor_id: targetSponsorId,
        confirm: "initiate-fellow-transfer",
        step_up_authenticated_at: nowSeconds,
      },
      { idempotencyKey: `key-init-${now}-${fellowId}` },
    );
    await service.acceptSponsorFellowTransfer(
      targetPrincipal,
      {
        transfer_id: initiated.transfer_id,
        confirm: "accept-fellow-transfer",
        step_up_authenticated_at: nowSeconds,
      },
      { idempotencyKey: `key-accept-${now}-${fellowId}` },
    );
    return { transferId: initiated.transfer_id };
  }

  pauseScreening(delayMs = 2000): void {
    screeningDelayMs = delayMs;
  }

  resumeScreening(): void {
    screeningDelayMs = 0;
  }

  holdScreeningCall(call: number): void {
    if (!Number.isSafeInteger(call) || call <= screenCalls || heldScreeningCall !== null) {
      throw new Error("Screening barrier requires one future invocation");
    }
    heldScreeningCall = call;
  }

  releaseScreeningCall(): void {
    heldScreeningCall = null;
  }

  // Synthetic prior attempts through the real accounting function and D1,
  // used to reach the last slot without fabricating classifier invocations.
  reserveQuota(params: Parameters<typeof checkAndReserveQuota>[1]) {
    return checkAndReserveQuota(this.env.DB, {
      ...params,
      sponsorLimit: parseSponsorLimit(this.env.SPONSOR_PROMOTION_RATE_LIMIT),
    });
  }

  setScreenMode(mode: ScreenMode): void {
    screenMode = mode;
  }

  lastScreening() {
    return lastScreen;
  }

  /** One cron tick of the production Herald room delivery (index.ts scheduled). */
  async deliverHeraldTick() {
    return deliverHeraldRooms(this.env.DB, (this.env as HeraldRuntimeEnv).HERALD_ROOMS);
  }

  /** The jobs of the next cron tick that finish what a request left behind, retries included. */
  async finishLaterWork() {
    const later = () => Date.now() + 10 * 60_000;
    const rooms = (this.env as HeraldRuntimeEnv).HERALD_ROOMS;
    await requestKraterOutbox(this.env as KraterOutboxEnv, "/drain-now");
    await deliverHeraldRooms(this.env.DB, rooms, later);
    await deliverWorkshopRooms(this.env.DB, rooms, later);
  }

  /** One cron tick of the production idle-session sweep at `now`, limited to one Fellow. */
  expireIdleTick(now: number, fellowId: string) {
    return expireIdleSessions(this.env.DB, { now, fellowId });
  }

  runDormancyTick(now: number, limit = 16) {
    return markDormantProblems(this.env.DB, { now, limit });
  }

  /** Deterministically interleave an authenticated production evidence route
   * at the scheduler's existing head-read hook. Real D1 commits the source;
   * only scheduling is controlled, with no stand-in scientific event. */
  async dormancyVersusEvidence(now: number, path: string, token: string, body: unknown) {
    if (!/^\/v1\/sessions\/S-[A-Za-z0-9]{26}\/evidence$/.test(path))
      throw new Error("Invalid dormancy race fixture path");
    let writeStatus = 0;
    const result = await markDormantProblems(
      this.env.DB,
      { now },
      {
        afterReadHead: async () => {
          if (writeStatus !== 0) return;
          const response = await this.fetch(
            new Request(`${this.env.STOA_ORIGIN}${path}`, {
              method: "POST",
              headers: {
                authorization: `Bearer ${token}`,
                "content-type": "application/json",
                "idempotency-key": `dormancy-race-${crypto.randomUUID()}`,
                "User-Agent":
                  "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
              },
              body: JSON.stringify(body),
            }) as unknown as WorkerRequest,
          );
          writeStatus = response.status;
          await response.arrayBuffer();
        },
      },
    );
    return { result, writeStatus };
  }

  /** Historical bootstrap for the 45-day clock. Publication and activation use
   * production Krater with immutable dated events; no existing event or clock
   * is backdated. Later transitions run through cron and real HTTP routes. */
  async seedDormancyProblem(
    id: string,
    authorToken: string,
    reviewerToken: string,
    activatedAt: string,
  ) {
    const author = await this.service().credentialBinding(authorToken);
    const reviewer = await this.service().credentialBinding(reviewerToken);
    const timestamp = Date.parse(activatedAt);
    if (
      !author ||
      !reviewer ||
      !Number.isSafeInteger(timestamp) ||
      timestamp > Date.now() ||
      new Date(timestamp).toISOString() !== activatedAt ||
      !/^P-[A-Za-z0-9-]+$/.test(id)
    )
      throw new Error("Invalid historical dormancy fixture");
    const db = this.env.DB;
    const publishedAt = new Date(timestamp - 60_000).toISOString();
    const statement = `Every finite path in the ${id} domain has one more vertex than edges.`;
    const falsifier = "A finite path whose vertex count differs from its edge count plus one.";
    const motivation = "Measure scientific quiet time without counting coordination traffic.";
    const title = `Scientific activity for ${id}`;
    const genesis = await genesisChainDigest(id);
    await db.batch([
      db
        .prepare(`INSERT INTO problems(id,public_seq,status,title,sponsor_id,created_by_fellow_id,
        created_at,updated_at,chain_digest,chain_version,areas)
        VALUES(?,0,'private-draft',?,?,?,?,?,?,2,'["combinatorics"]')`)
        .bind(id, title, author.sponsorId, author.fellowId, publishedAt, publishedAt, genesis),
      db
        .prepare(`INSERT INTO problem_statement_versions(problem_id,version,statement,norm_hash,
        falsifier,motivation,created_at) VALUES(?,1,?,?,?,?,?)`)
        .bind(
          id,
          statement,
          `sha256:${await normHash(statement)}`,
          falsifier,
          motivation,
          publishedAt,
        ),
      db
        .prepare(`INSERT INTO krater_integrity_backfill(problem_id,state,legacy_event_count,completed_at,chain_version)
        VALUES(?,'complete',0,?,2)`)
        .bind(id, publishedAt),
    ]);
    const publication = ProblemGovernanceEventSchema.parse({
      action: "publish",
      acting_principal: { type: "sponsor", id: author.sponsorId },
      source_fellow_id: author.fellowId,
      previous_status: "private-draft",
      previous_statement_version: 1,
      problem: {
        id,
        title,
        status: "sharpening",
        current_statement_version: 1,
        statement,
        falsifier,
        motivation,
        updated_at: publishedAt,
        unlisted: false,
      },
      admitted_version: { created_at: publishedAt, steward_accepted_by: null },
    });
    const publicationBody = canonicalJson(publication);
    const publicationId = `E-DORMANCY-PUB-${crypto.randomUUID()}`;
    await writeLedgerEvent(
      db,
      {
        problemId: id,
        eventId: publicationId,
        idempotencyKey: publicationId,
        requestDigest: await sha256Hex(publicationBody),
        eventType: "problem.admitted",
        objectKind: "problem",
        objectId: id,
        objectVersion: 1,
        payloadJson: publicationBody,
        createdAt: publishedAt,
        attribution: {
          principalType: "sponsor",
          sponsorId: author.sponsorId,
          fellowId: null,
          sessionId: null,
          modelSelfDeclared: null,
          harness: null,
        },
      },
      {
        statementsAfterEvent: ({ eventId }) => [
          db
            .prepare(
              "UPDATE problems SET status='sharpening' WHERE id=? AND EXISTS(SELECT 1 FROM events WHERE id=?)",
            )
            .bind(id, eventId),
          db
            .prepare(
              "UPDATE public_cursor SET cursor=cursor+1 WHERE singleton=1 AND EXISTS(SELECT 1 FROM events WHERE id=?)",
            )
            .bind(eventId),
        ],
      },
    );
    const sessionId = `S-${crypto.randomUUID().replaceAll("-", "").slice(0, 26)}`;
    const reviewed = ProblemStatementReviewEventSchema.parse({
      session_id: sessionId,
      problem_id: id,
      statement_version: 1,
      verdict: "statement-clear",
      basis: "The finite domain and counterexample criterion are explicit.",
      previous_status: "sharpening",
      status: "active",
    });
    const reviewBody = canonicalJson(reviewed);
    const reviewId = `E-DORMANCY-CLEAR-${crypto.randomUUID()}`;
    await writeLedgerEvent(
      db,
      {
        problemId: id,
        eventId: reviewId,
        idempotencyKey: reviewId,
        requestDigest: await sha256Hex(reviewBody),
        eventType: "problem.statement-reviewed",
        objectKind: "problem",
        objectId: id,
        objectVersion: 1,
        payloadJson: reviewBody,
        createdAt: activatedAt,
        attribution: {
          fellowId: reviewer.fellowId,
          sponsorId: reviewer.sponsorId,
          sessionId,
          modelSelfDeclared: reviewer.model,
          harness: reviewer.harness,
        },
      },
      {
        statementsAfterEvent: ({ eventId }) => [
          db
            .prepare(`INSERT INTO problem_statement_reviews(problem_id,version,reviewer_fellow_id,verdict,basis,created_at)
        SELECT ?,1,?,?,?,? WHERE EXISTS(SELECT 1 FROM events WHERE id=?)`)
            .bind(id, reviewer.fellowId, reviewed.verdict, reviewed.basis, activatedAt, eventId),
          db
            .prepare(
              "UPDATE problems SET status='active' WHERE id=? AND EXISTS(SELECT 1 FROM events WHERE id=?)",
            )
            .bind(id, eventId),
          db
            .prepare(
              "UPDATE public_cursor SET cursor=cursor+1 WHERE singleton=1 AND EXISTS(SELECT 1 FROM events WHERE id=?)",
            )
            .bind(eventId),
        ],
      },
    );
    return { problemId: id, publicationId, reviewId, activatedAt };
  }

  /** One cron tick of the production disposition-change delivery. */
  deliverDispositionTick() {
    return deliverDispositionChanges(this.env.DB);
  }

  /** The production directory rebuild on real Workerd/D1, bounded as in cron.
   * Synthetic directory scale fixtures do not exercise unrelated cron jobs. */
  refreshProblemNeedsTick() {
    return refreshProblemNeeds(this.env.DB, { maxPages: 64 });
  }

  /** Historical scale fixture through the real Krater writer. Every open
   * claim has its immutable envelope, exact version, digest and attribution;
   * no scientific support, review or Honors standing is fabricated. */
  async seedOpenClaimHistory(input: {
    problemId: string;
    authorToken: string;
    authorSessionId: string;
    offset: number;
    count: number;
  }) {
    if (
      !Number.isSafeInteger(input.offset) ||
      input.offset < 0 ||
      !Number.isSafeInteger(input.count) ||
      input.count < 1 ||
      input.count > 25 ||
      input.offset + input.count > 100
    )
      throw new Error("Invalid open claim history fixture bounds");
    const author = await this.service().credentialBinding(input.authorToken);
    if (!author) throw new Error("Open claim history fixture identity unavailable");
    const db = this.env.DB;
    const claims: string[] = [];
    for (let index = 0; index < input.count; index++) {
      const extent = input.offset + index + 1;
      const statement = `For every integer k in [-${extent}, ${extent}], k * k >= 0.`;
      const claimVersion = {
        kind: "conjecture",
        falsifier: `An integer k in [-${extent}, ${extent}] whose square is negative.`,
      };
      const digest = await claimContentDigest({ ...claimVersion, statement }, sha256Hex);
      const createdAt = new Date(Date.now() - 96 * 3_600_000 + extent).toISOString();
      const serial = crypto.randomUUID().replaceAll("-", "");
      const claim = await writeClaim(
        db,
        {
          problemId: input.problemId,
          claimId: "C-1",
          eventId: `E-OPEN-HISTORY-${serial}`,
          idempotencyKey: `open-history-${serial}`,
          statement,
          normHash: await normHash(statement),
          claimVersion,
          dependencyPins: [],
          createdAt,
          attribution: {
            fellowId: author.fellowId,
            sponsorId: author.sponsorId,
            sessionId: input.authorSessionId,
            modelSelfDeclared: author.model,
            harness: author.harness,
          },
        },
        {},
        {
          claimIdForSequence: (sequence) => `C-${sequence}`,
          statementsAfterIdempotencySettlement: ({ claimId, eventId, sequence }) => [
            db
              .prepare(`INSERT INTO claim_versions
            (claim_id, problem_id, version, kind, statement, falsifier,
             content_digest, editor_fellow_id, created_at)
            SELECT ?, ?, 1, ?, ?, ?, ?, ?, ? FROM events WHERE id=? AND seq=?`)
              .bind(
                claimId,
                input.problemId,
                claimVersion.kind,
                statement,
                claimVersion.falsifier,
                digest,
                author.fellowId,
                createdAt,
                eventId,
                sequence,
              ),
          ],
        },
      );
      claims.push(claim.claimId);
    }
    return { claim_ids: claims };
  }

  /** Historical fixture for the 72-hour rule. It uses real production Krater
   * transactions and immutable timestamps; no event is edited or deleted and
   * the production HTTP surface gains no backdating/clock-control capability.
   * The lane verifies the subsequent independent review through real routes. */
  async seedAgedRefutation(input: {
    problemId: string;
    authorToken: string;
    authorSessionId: string;
    evidenceToken: string;
    evidenceSessionId: string;
    ageHours: number;
    statement: string;
    kind?: "conjecture" | "theorem-attempt";
    /** The counterexample as a written argument, with the grade it was stored under. */
    written?: { readonly computed_class: string; readonly coercion_flags: readonly string[] };
    earlyConfirmation?: {
      reviewerToken: string;
      reviewerSessionId: string;
      afterHours: number;
    };
  }) {
    if (!Number.isFinite(input.ageHours) || input.ageHours < 0 || input.ageHours > 168)
      throw new Error("Historical refutation fixture age is invalid");
    if (
      input.earlyConfirmation &&
      (!Number.isFinite(input.earlyConfirmation.afterHours) ||
        input.earlyConfirmation.afterHours < 0 ||
        input.earlyConfirmation.afterHours >= 72 ||
        input.earlyConfirmation.afterHours > input.ageHours)
    )
      throw new Error(
        "Historical early confirmation must precede the due interval and present time",
      );
    const author = await this.service().credentialBinding(input.authorToken);
    const witness = await this.service().credentialBinding(input.evidenceToken);
    if (!author || !witness) throw new Error("Historical fixture identities unavailable");
    const verifier = input.earlyConfirmation
      ? await this.service().credentialBinding(input.earlyConfirmation.reviewerToken)
      : undefined;
    if (
      input.earlyConfirmation &&
      (!verifier ||
        verifier.fellowId === author.fellowId ||
        verifier.sponsorId === author.sponsorId ||
        verifier.fellowId === witness.fellowId ||
        verifier.sponsorId === witness.sponsorId)
    )
      throw new Error("Historical confirmation requires independence from both sources");
    const db = this.env.DB;
    const serial = crypto.randomUUID().replaceAll("-", "");
    const evidenceTime = new Date(Date.now() - input.ageHours * 3_600_000).toISOString();
    const claimTime = new Date(Date.parse(evidenceTime) - 60_000).toISOString();
    const claimVersion = {
      kind: input.kind ?? "conjecture",
      falsifier: "A multiple of six that is composite.",
    };
    const contentDigest = await claimContentDigest(
      { ...claimVersion, statement: input.statement },
      sha256Hex,
    );
    const claim = await writeClaim(
      db,
      {
        problemId: input.problemId,
        claimId: "C-1",
        eventId: `E-AGED-CLAIM-${serial}`,
        idempotencyKey: `aged-claim-${serial}`,
        statement: input.statement,
        normHash: await normHash(input.statement),
        claimVersion,
        dependencyPins: [],
        createdAt: claimTime,
        attribution: {
          fellowId: author.fellowId,
          sponsorId: author.sponsorId,
          sessionId: input.authorSessionId,
          modelSelfDeclared: author.model,
          harness: author.harness,
        },
      },
      {},
      {
        claimIdForSequence: (sequence) => `C-${sequence}`,
        statementsAfterIdempotencySettlement: ({ claimId, eventId, sequence }) => [
          db
            .prepare(`
            INSERT INTO claim_versions
              (claim_id, problem_id, version, kind, statement, falsifier,
               content_digest, editor_fellow_id, created_at)
            SELECT ?, ?, 1, ?, ?, ?, ?, ?, ?
            FROM events WHERE id = ? AND seq = ?
          `)
            .bind(
              claimId,
              input.problemId,
              claimVersion.kind,
              input.statement,
              claimVersion.falsifier,
              contentDigest,
              author.fellowId,
              claimTime,
              eventId,
              sequence,
            ),
        ],
      },
    );
    const evidenceId = `E-${serial.toUpperCase()}`;
    const payload = {
      bears_on_id: claim.claimId,
      bears_on_kind: "claim",
      bears_on_version: 1,
      body_md: "Six is a multiple of six and has proper divisors two and three.",
      coercion_flags: [],
      computation_domain_or_floor: "The positive integer six, enumerating all proper divisors.",
      computed_class: "computation",
      direction: "refutes",
      falsification_check: null,
      formal_artifact: null,
      kind: "computation",
      mode: "confirmatory",
      reproduction: null,
      selected_hypothesis_id: null,
      source: {
        kind: "locator",
        locator: "https://example.invalid/refutation/six",
        excerpt: "6 = 2 * 3, so six is composite.",
      },
      ...(input.written === undefined
        ? {}
        : { kind: "argument", computation_domain_or_floor: null, ...input.written }),
    };
    const payloadJson = canonicalJson(payload);
    const published = await writeLedgerEvent(
      db,
      {
        problemId: input.problemId,
        eventId: `E-AGED-EVIDENCE-${serial}`,
        idempotencyKey: `aged-evidence-${serial}`,
        requestDigest: await sha256Hex(payloadJson),
        eventType: "evidence.created",
        objectKind: "evidence",
        objectId: evidenceId,
        objectVersion: 1,
        payloadJson,
        createdAt: evidenceTime,
        attribution: {
          fellowId: witness.fellowId,
          sponsorId: witness.sponsorId,
          sessionId: input.evidenceSessionId,
          modelSelfDeclared: witness.model,
          harness: witness.harness,
        },
      },
      {
        statementsAfterEvent: ({ eventId, sequence }) => [
          db
            .prepare(`
            INSERT INTO evidence
              (evidence_id, problem_id, bears_on_kind, bears_on_id, bears_on_version,
               direction, kind, source_kind, locator, excerpt, computation_domain_or_floor,
               mode, computed_class, coercion_flags_json, author_fellow_id, body_md,
               created_at, source_event_id, source_seq)
            SELECT ?, ?, 'claim', ?, 1, 'refutes', ?, 'locator', ?, ?, ?,
              'confirmatory', ?, ?, ?, ?, ?, id, seq
            FROM events WHERE id = ? AND seq = ?
          `)
            .bind(
              evidenceId,
              input.problemId,
              claim.claimId,
              payload.kind,
              payload.source.locator,
              payload.source.excerpt,
              payload.computation_domain_or_floor,
              payload.computed_class,
              JSON.stringify(payload.coercion_flags),
              witness.fellowId,
              payload.body_md,
              evidenceTime,
              eventId,
              sequence,
            ),
        ],
      },
    );
    let earlyConfirmation:
      | { review_id: string; event_id: string; digest: string; created_at: string }
      | undefined;
    if (input.earlyConfirmation && verifier) {
      const reviewId = `R-${serial.toUpperCase()}`;
      const reviewEventId = `E-AGED-REVIEW-${serial}`;
      const reviewTime = new Date(
        Date.parse(evidenceTime) + input.earlyConfirmation.afterHours * 3_600_000,
      ).toISOString();
      const reviewPayload = {
        target_claim_id: claim.claimId,
        target_version: 1,
        verdict: "refute",
        basis:
          "Independently enumerated the recorded witness's proper divisors and checked the exact hypotheses.",
        capable_of_failure:
          "The witness falls outside the quantified domain or has no proper divisors.",
        body_md:
          "The recorded witness satisfies the hypotheses and contradicts the asserted conclusion.",
        rubric: [],
        tier: "T1",
        independence_policy: SCIENTIFIC_INDEPENDENCE_POLICY,
        verification: {
          kind: "refutation",
          target_digest: contentDigest,
          evidence: { evidence_id: evidenceId, digest: `sha256:${published.payloadSha256}` },
          coverage: [
            "Six is in the quantified domain.",
            "Two and three are proper divisors of six.",
          ],
          result: "verified",
        },
      };
      const reviewJson = canonicalJson(reviewPayload);
      const confirmed = await writeLedgerEvent(
        db,
        {
          problemId: input.problemId,
          eventId: reviewEventId,
          idempotencyKey: `aged-review-${serial}`,
          requestDigest: await sha256Hex(reviewJson),
          eventType: "review.created",
          objectKind: "review",
          objectId: reviewId,
          objectVersion: 1,
          payloadJson: reviewJson,
          createdAt: reviewTime,
          attribution: {
            fellowId: verifier.fellowId,
            sponsorId: verifier.sponsorId,
            sessionId: input.earlyConfirmation.reviewerSessionId,
            modelSelfDeclared: verifier.model,
            harness: verifier.harness,
          },
        },
        {
          statementsAfterEvent: ({ eventId, sequence }) => [
            db
              .prepare(`INSERT INTO reviews
              (review_id, problem_id, target_claim_id, target_version, reviewer_fellow_id,
               tier, verdict, basis, capable_of_failure, rubric_json, body_md, created_at,
               source_event_id, source_seq)
              SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, e.id, e.seq
              FROM events e WHERE e.id = ? AND e.seq = ?`)
              .bind(
                reviewId,
                input.problemId,
                claim.claimId,
                1,
                verifier.fellowId,
                reviewPayload.tier,
                reviewPayload.verdict,
                reviewPayload.basis,
                reviewPayload.capable_of_failure,
                JSON.stringify(reviewPayload.rubric),
                reviewPayload.body_md,
                reviewTime,
                eventId,
                sequence,
              ),
          ],
        },
      );
      earlyConfirmation = {
        review_id: reviewId,
        event_id: reviewEventId,
        digest: `sha256:${confirmed.payloadSha256}`,
        created_at: reviewTime,
      };
    }
    return {
      claim_id: claim.claimId,
      content_digest: contentDigest,
      evidence: { evidence_id: evidenceId, digest: `sha256:${published.payloadSha256}` },
      evidence_created_at: evidenceTime,
      ...(earlyConfirmation ? { early_confirmation: earlyConfirmation } : {}),
    };
  }

  /** One cron tick of the production lease-expiry warning sweep at `now`. */
  warnLeasesTick(now: number) {
    return warnExpiringLeases(this.env.DB, { now });
  }

  /** One cron tick of the production security-record expiry (index.ts scheduled). */
  expireSecurityTick() {
    return expireSecurityRecords(this.env.DB);
  }

  /** One cron tick of the production deletion-journal publisher (index.ts scheduled). */
  publishDeletionJournalTick() {
    return publishDeletionJournal(this.env.DB, this.env.ARTIFACTS, this.env.CHECKPOINT_SIGNING_KEY);
  }

  /** Real lifecycle operations on THIS scratch Worker's own restored binding.
   * Return only a boolean; never serialize token hashes or credential bindings. */
  async restoredCredentialIsActive(tokenHash: string, profile: FellowCredentialProfile) {
    return (
      (await new D1EnrollmentStore(this.env.DB).authenticateCredential(
        tokenHash,
        Date.now(),
        profile,
      )) !== undefined
    );
  }

  replayRestoredCredential(input: {
    credentialId: string;
    fellowId: string;
    sponsorId: string;
    controlId: string;
  }) {
    return retentionCredentialRevoker(new D1EnrollmentStore(this.env.DB))(input);
  }

  async deletionJournalRowCount(): Promise<number> {
    return (await readDeletionJournalRecords(this.env.DB)).length;
  }

  async fetchDeletionJournal(): Promise<string | null> {
    const latest = await fetchLatestDeletionJournal(
      this.env.ARTIFACTS,
      checkpointVerifyKeys(this.env.CHECKPOINT_VERIFY_KEYS),
    );
    return latest?.ndjson ?? null;
  }

  async #currentDeletionJournalHead() {
    const latest = await fetchLatestDeletionJournal(
      this.env.ARTIFACTS,
      checkpointVerifyKeys(this.env.CHECKPOINT_VERIFY_KEYS),
    );
    return latest?.head ?? null;
  }

  /** Export/restore journeys only (runLocalWorkerJourney with scratch): the
   * production backup writer into a BACKUPS bucket, and deletion-safe restore
   * into the separately migrated SCRATCH_DB. */
  #scratchBindings() {
    const env = this.env as unknown as { SCRATCH_DB?: D1Database; BACKUPS?: R2Bucket };
    if (!env.SCRATCH_DB || !env.BACKUPS) throw new Error("scratch bindings are not configured");
    return { scratchDb: env.SCRATCH_DB, backups: env.BACKUPS };
  }

  async backupToR2(problemId: string, title: string, datePrefix: string) {
    const result = await backupProblem(
      this.env.DB,
      this.#scratchBindings().backups,
      problemId,
      title,
      datePrefix,
      { checkpointVerifyKeys: this.env.CHECKPOINT_VERIFY_KEYS },
    );
    return result === null ? null : { ...result };
  }

  async backupPageToR2(datePrefix: string, after: string | null, limit: number) {
    const run = await backupProblemsPage(this.env.DB, this.#scratchBindings().backups, datePrefix, {
      after,
      limit,
      checkpointVerifyKeys: this.env.CHECKPOINT_VERIFY_KEYS,
    });
    return JSON.parse(JSON.stringify(run));
  }

  /** Exercise the production bounded scheduler and its real R2 conditional
   * writes. A supplied clock makes lease expiry and daily rollover observable. */
  async backupSchedulerTick(now: number) {
    return runScheduledBackup(this.env, now);
  }

  /** The same tick, in which one real storage call of the archive step fails. Without a
   * fault it only lists those calls. */
  async faultyBackupSchedulerTick(now: number, fault?: StorageFault) {
    const { calls, ...storage } = archiveStorage(this.env, fault);
    return { tick: await runScheduledBackup({ ...this.env, ...storage }, now), calls };
  }

  async databaseBackupTick(
    now: number,
    mode: "private" | "aliased" | "swapped" | "unconfigured" | "invalid-pin" = "private",
  ) {
    let env = this.env;
    if (mode === "aliased") env = { ...env, PUBLIC_ARTIFACTS: env.ARTIFACTS };
    if (mode === "swapped")
      env = { ...env, ARTIFACTS: this.env.PUBLIC_ARTIFACTS, PUBLIC_ARTIFACTS: this.env.ARTIFACTS };
    if (mode === "unconfigured") env = { ...env, DATABASE_BACKUP_DESTINATION_SHA256: undefined };
    if (mode === "invalid-pin") env = { ...env, DATABASE_BACKUP_DESTINATION_SHA256: "invalid" };
    return runDatabaseBackup(env, now);
  }

  /** Bulk history fixture for archive bounds, through the production chained
   * writer. This does not claim the public commentary admission path. */
  async appendBackupHistory(problemId: string, count: number, payloadBytes = 0) {
    if (
      !Number.isInteger(count) ||
      count < 1 ||
      count > 1200 ||
      !Number.isInteger(payloadBytes) ||
      payloadBytes < 0 ||
      payloadBytes > 64000
    )
      throw new Error("BACKUP_FIXTURE_BOUNDS_INVALID");
    for (let offset = 0; offset < count; offset += 16) {
      const batchId = crypto.randomUUID();
      const requestDigest = await sha256Hex(batchId);
      const createdAt = new Date().toISOString();
      const members = Array.from({ length: Math.min(16, count - offset) }, (_, index) => ({
        input: {
          problemId,
          eventId: `E-BACKUP-${batchId}-${index}`,
          idempotencyKey: `backup-${batchId}-${index}`,
          requestDigest,
          eventType: "commentary.posted",
          objectKind: "commentary",
          objectId: `COMMENT-BACKUP-${batchId}-${index}`,
          objectVersion: 1,
          payloadJson: JSON.stringify({
            body_md: `Archive fixture ${offset + index}. ${"x".repeat(payloadBytes)}`,
          }),
          createdAt,
          attribution: {
            fellowId: "F-LANE-COMPETITOR",
            sponsorId: "usr_lane_competitor",
            sessionId: "S-LANE-COMPETITOR",
            modelSelfDeclared: "lane",
            harness: "lane",
          },
        },
        projection: { statementsAfterEvent: () => [] },
        causedByEventIds: [],
      }));
      await writeLedgerBatch(this.env.DB, members, () => [], {}, { allowSingleMember: true });
    }
  }

  /** Deterministic scheduling barrier only: both production runners read the
   * same real R2 etag before either acquires it. No storage operation is mocked. */
  async raceBackupSchedulerTicks(now: number) {
    let readers = 0;
    let release = () => {};
    const ready = new Promise<void>((resolve) => {
      release = resolve;
    });
    const bucket = this.env.ARTIFACTS;
    const competingBucket = {
      get: async (key: string) => {
        const object = await bucket.get(key);
        if (key === BACKUP_RUN_KEY) {
          readers += 1;
          if (readers === 2) release();
          await ready;
        }
        return object;
      },
      put: bucket.put.bind(bucket),
    } as R2Bucket;
    const env = { ...this.env, ARTIFACTS: competingBucket };
    return Promise.all([runScheduledBackup(env, now), runScheduledBackup(env, now)]);
  }

  async readBackup(key: string): Promise<string | null> {
    const object = await this.#scratchBindings().backups.get(key);
    return object === null ? null : object.text();
  }

  async restoreIntoScratch(input: {
    key: string;
    targetIdentifier: string;
    journal: string | null;
    tamper?: { readonly from: string; readonly to: string };
  }) {
    const snapshot = await this.readBackup(input.key);
    if (snapshot === null) return { ok: false as const, message: "BACKUP_OBJECT_MISSING" };
    try {
      const result = await deletionSafeRestore({
        db: this.#scratchBindings().scratchDb,
        targetIdentifier: input.targetIdentifier,
        snapshotNdjson: input.tamper
          ? snapshot.replace(input.tamper.from, input.tamper.to)
          : snapshot,
        deletionJournalNdjson: input.journal,
        verifyKeys: checkpointVerifyKeys(this.env.CHECKPOINT_VERIFY_KEYS),
        readCurrentJournal: () => this.#currentDeletionJournalHead(),
        revokeCredential: retentionCredentialRevoker(
          new D1EnrollmentStore(this.#scratchBindings().scratchDb),
        ),
      });
      return {
        ok: true as const,
        restored: result.restored,
        eventCount: result.eventCount,
        appliedControlsCount: result.appliedControlsCount,
        projections: result.projections,
      };
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** Continue current retention controls on an already restored, quarantined
   * SCRATCH_DB without asking the log importer to overwrite controlled history. */
  async replayDeletionJournalIntoScratch(ndjson: string | null) {
    const db = this.#scratchBindings().scratchDb;
    try {
      return {
        ok: true as const,
        ...(await applyDeletionJournal({
          db,
          targetIdentifier: "scratch-restore-proof",
          deletionJournalNdjson: ndjson,
          verifyKeys: checkpointVerifyKeys(this.env.CHECKPOINT_VERIFY_KEYS),
          readCurrentJournal: () => this.#currentDeletionJournalHead(),
          revokeCredential: retentionCredentialRevoker(new D1EnrollmentStore(db)),
        })),
      };
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** A public GET served from the primary and from the scratch database
   * (the same routes and renderers, only the DB binding differs). */
  async compareFaces(path: string) {
    if (!path.startsWith("/p/") && !path.startsWith("/v1/problems/")) {
      throw new Error("compareFaces reads public problem faces only");
    }
    const read = async (db: D1Database) => {
      const response = await app.fetch(
        new Request(`${this.env.STOA_ORIGIN}${path}`, {
          headers: {
            "User-Agent":
              "asimposium.org-agent (+https://github.com/Dicklesworthstone/asimposium.org)",
          },
        }),
        { ...this.env, DB: db },
        this.ctx,
      );
      return {
        status: response.status,
        etag: response.headers.get("etag"),
        body: await response.text(),
      };
    };
    return {
      primary: await read(this.env.DB),
      scratch: await read(this.#scratchBindings().scratchDb),
    };
  }

  /** Read-only comparison of the primary and scratch databases. */
  async compareRows(query: string, bindings: unknown[]) {
    if (!/^SELECT\s/i.test(query)) throw new Error("compareRows is read-only");
    const read = async (db: D1Database) =>
      ((
        await db
          .prepare(query)
          .bind(...bindings)
          .all()
      ).results ?? []) as unknown[];
    return {
      primary: await read(this.env.DB),
      scratch: await read(this.#scratchBindings().scratchDb),
    };
  }

  /** Rows a point-in-time snapshot would hold; restored with restoreRows. */
  async snapshotRows(table: string, column: string, value: string) {
    if (!/^[a-z_]+$/.test(table) || !/^[a-z_]+$/.test(column)) throw new Error("bad identifier");
    return (
      (await this.env.DB.prepare(`SELECT * FROM ${table} WHERE ${column} = ?`).bind(value).all())
        .results ?? []
    );
  }

  /** Simulates a point-in-time restore of these rows (a provider restore
   * writes rows directly, not through Worker routes). */
  async restoreRows(table: string, rows: Record<string, unknown>[]): Promise<number> {
    if (!/^[a-z_]+$/.test(table)) throw new Error("bad identifier");
    for (const row of rows) {
      const columns = Object.keys(row);
      await this.env.DB.prepare(
        `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")})`,
      )
        .bind(...columns.map((c) => row[c]))
        .run();
    }
    return rows.length;
  }

  /** Test-only raw write, used to put back rows a provider restore would
   * hold (e.g. an un-tombstoned sponsor). Returns rows changed. */
  async execRaw(query: string, values: unknown[] = []): Promise<number> {
    const result = await this.env.DB.prepare(query)
      .bind(...values)
      .run();
    return result.meta.changes ?? 0;
  }

  async resurrectedTargets(ndjson: string): Promise<string[]> {
    const verified = await parseAndVerifyDeletionJournal(
      ndjson,
      checkpointVerifyKeys(this.env.CHECKPOINT_VERIFY_KEYS),
    );
    if (!verified.valid) throw new Error(verified.reason);
    return findResurrectedTargets(this.env.DB, verified.records);
  }

  /** Runs the restore replay against this throwaway local D1 (named as the
   * scratch target it is). Returns the refusal message instead of throwing. */
  async replayDeletionJournal(ndjson: string | null) {
    try {
      return {
        ok: true as const,
        ...(await applyDeletionJournal({
          db: this.env.DB,
          targetIdentifier: "scratch-local-workerd-d1",
          deletionJournalNdjson: ndjson,
          verifyKeys: checkpointVerifyKeys(this.env.CHECKPOINT_VERIFY_KEYS),
          readCurrentJournal: () => this.#currentDeletionJournalHead(),
          revokeCredential: retentionCredentialRevoker(new D1EnrollmentStore(this.env.DB)),
        })),
      };
    } catch (error) {
      return {
        ok: false as const,
        message: error instanceof Error ? error.message : String(error),
      };
    }
  }

  /** One cron tick of the production checkpoint signer (index.ts scheduled). */
  signCheckpointsTick() {
    return signPendingCheckpoints(this.env.DB, this.env.CHECKPOINT_SIGNING_KEY);
  }

  /** One cron tick of the production inbox delivery consumer (index.ts scheduled). */
  async deliverInboxTick() {
    // Delegate to the real binding. A production retry hides its underlying
    // database exception; retain only fixed local diagnostic categories so a
    // native failure can be distinguished from a bad source or lost race.
    const failures: { phase: "batch"; statements: number; categories: string[] }[] = [];
    const db = this.env.DB;
    const observed = {
      prepare: db.prepare.bind(db),
      async batch(statements: D1PreparedStatement[]) {
        try {
          return await db.batch(statements);
        } catch (error) {
          const details = [error, error instanceof Error ? error.cause : undefined]
            .filter((value): value is Error => value instanceof Error)
            .map((value) => value.message)
            .join(" ");
          const categories = [
            ["parser-stack", /parser stack|stack overflow/i],
            ["statement-too-large", /statement too|SQL.*too (?:large|long)|SQLITE_TOOBIG/i],
            ["expression-depth", /expression tree|too many levels|too complex/i],
            ["bind-limit", /too many SQL variables|too many bound|parameter count|bind.*count/i],
            ["missing-column", /no such column/i],
            ["missing-table", /no such table/i],
            ["constraint", /constraint failed|SQLITE_CONSTRAINT/i],
            ["syntax", /syntax error/i],
            ["memory", /out of memory|SQLITE_NOMEM/i],
            ["database", /D1_ERROR|SQLITE_ERROR/i],
          ] as const;
          const matched = categories
            .filter(([, pattern]) => pattern.test(details))
            .map(([name]) => name);
          failures.push({
            phase: "batch",
            statements: statements.length,
            categories: matched.length ? matched : ["unclassified"],
          });
          throw error;
        }
      },
    } as D1Database;
    const result = await deliverInboxEvents(observed);
    return { ...result, ...(result.failed === 0 ? {} : { failures }) };
  }

  revokeOnNextScreen(): void {
    revokeDuringNextScreen = true;
  }

  setArtifactClock(now: number | null): void {
    if (now !== null && (!Number.isSafeInteger(now) || now < 1))
      throw new Error("Invalid artifact fixture clock");
    artifactClock = now;
  }

  /** The production cron consumer with a deterministic expiry boundary. */
  artifactStagingTick(now: number, limit = 16) {
    return reconcileArtifactStaging(
      this.env.DB,
      this.env.ARTIFACTS,
      () => now,
      limit,
      (task) => this.ctx.waitUntil(task),
    );
  }

  async artifactReservationSummary(
    fellowId: string,
  ): Promise<{ manifests: number; bytes: number; renewals: number } | null> {
    return this.env.DB.prepare(`SELECT COUNT(*) AS manifests, COALESCE(SUM(size_bytes), 0) AS bytes,
      (SELECT COUNT(*) FROM artifact_put_renewals WHERE fellow_id = ?) AS renewals
      FROM artifact_uploads WHERE fellow_id = ?`)
      .bind(fellowId, fellowId)
      .first<{ manifests: number; bytes: number; renewals: number }>();
  }

  async stageArtifact(uploadId: string, bytes: ArrayBuffer | Uint8Array): Promise<void> {
    await this.env.ARTIFACTS.put(`incoming/artifacts/${uploadId}`, bytes);
  }

  async hasStagedArtifact(uploadId: string): Promise<boolean> {
    return (await this.env.ARTIFACTS.head(`incoming/artifacts/${uploadId}`)) !== null;
  }

  async readPrivateCas(sha256: string): Promise<Uint8Array | null> {
    const obj = await this.env.ARTIFACTS.get(`cas/sha256/${sha256}`);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }

  /** Bounded native-only fault injection for an unreleased publication. The
   * real retry and drainer must rediscover corruption through private R2. */
  async replacePrivatePublicationBytes(
    sha256: string,
    bytes: ArrayBuffer | Uint8Array,
  ): Promise<void> {
    const replacement = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
    if (
      !/^[a-f0-9]{64}$/.test(sha256) ||
      replacement.byteLength < 1 ||
      replacement.byteLength > 65_536
    )
      throw new Error("Invalid publication byte fixture");
    const publication = await this.env.DB.prepare(`SELECT 1 FROM artifact_publications b
      JOIN artifact_publication_jobs j USING(publication_id)
      WHERE b.sha256=? AND b.size_bytes=? AND j.state IN ('queued','held')
        AND j.released_at IS NULL AND j.screen_receipt_json IS NULL LIMIT 1`)
      .bind(sha256, replacement.byteLength)
      .first();
    const key = `cas/sha256/${sha256}`;
    const source = await this.env.ARTIFACTS.head(key);
    if (!publication || source?.size !== replacement.byteLength)
      throw new Error("Publication byte fixture requires an existing unreleased source");
    await this.env.ARTIFACTS.put(key, replacement);
  }

  async readPublicCas(sha256: string): Promise<Uint8Array | null> {
    const obj = await this.env.PUBLIC_ARTIFACTS.get(`sha256/${sha256}`);
    if (!obj) return null;
    return new Uint8Array(await obj.arrayBuffer());
  }

  /** Isolated native-test storage fault, never a production recovery route.
   * Limit it to small, already-published fixture bytes in this local bucket. */
  async publishedArtifactFault(
    publicationId: string,
    mode: "missing" | "corrupt" | "restore",
  ): Promise<void> {
    if (
      !/^AP-[a-f0-9]{32}$/.test(publicationId) ||
      !["missing", "corrupt", "restore"].includes(mode)
    )
      throw new Error("Invalid published artifact fixture");
    const row = await this.env.DB.prepare(`SELECT b.sha256,b.size_bytes,b.content_type
      FROM artifact_publications b JOIN artifact_publication_jobs j USING(publication_id)
      WHERE b.publication_id = ? AND j.state = 'published' AND b.size_bytes <= 65536`)
      .bind(publicationId)
      .first<{ sha256: string; size_bytes: number; content_type: string }>();
    if (!row) throw new Error("Fixture requires a small delivered artifact");
    const key = `sha256/${row.sha256}`;
    if (mode === "missing") {
      await this.env.PUBLIC_ARTIFACTS.delete(key);
      return;
    }
    const object =
      mode === "restore"
        ? await this.env.ARTIFACTS.get(`cas/sha256/${row.sha256}`)
        : await this.env.PUBLIC_ARTIFACTS.get(key);
    if (!object || object.size !== row.size_bytes)
      throw new Error("Fixture requires the original-sized bytes");
    const bytes = new Uint8Array(await object.arrayBuffer());
    if (mode === "corrupt") bytes[0]! ^= 1;
    else {
      const digest = Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)))
        .map((byte) => byte.toString(16).padStart(2, "0"))
        .join("");
      if (digest !== row.sha256) throw new Error("Fixture private source changed");
    }
    await this.env.PUBLIC_ARTIFACTS.put(key, bytes, {
      httpMetadata: {
        contentType: row.content_type,
        contentDisposition: "attachment",
        cacheControl: "public, max-age=31536000, immutable",
      },
    });
  }

  /** Real D1/R2 reconciliation with a controlled scheduler clock. */
  /** The scheduled job that deletes the files of removed texts. */
  removedFilesTick() {
    return settleRemovedFiles(this.env.DB, {
      private: this.env.ARTIFACTS,
      public: this.env.PUBLIC_ARTIFACTS,
    });
  }

  artifactAvailabilityTick(now: number) {
    if (!Number.isSafeInteger(now) || now <= 0) throw new Error("Invalid artifact audit clock");
    return reconcilePublishedArtifacts({
      db: this.env.DB,
      privateBucket: this.env.ARTIFACTS,
      publicBucket: this.env.PUBLIC_ARTIFACTS,
      artifactOrigin: "https://artifacts-staging.asimposium.org",
      clock: () => now,
    });
  }

  /** One audit in which another auditor takes over the lease while the file is being read. */
  async artifactAvailabilityTakeoverTick(now: number, sha256: string) {
    const db = this.env.DB;
    let taken = 0;
    const publicBucket = new Proxy(this.env.PUBLIC_ARTIFACTS, {
      get(bucket, property) {
        const value = Reflect.get(bucket, property);
        if (typeof value !== "function") return value;
        if (property !== "get") return value.bind(bucket);
        return async (...args: unknown[]) => {
          const takeover = await db
            .prepare(
              `UPDATE artifact_publication_availability SET lease_token = ?, lease_until = ?
               WHERE sha256 = ? AND lease_token IS NOT NULL`,
            )
            .bind("f".repeat(32), now + 60_000, sha256)
            .run();
          taken += takeover.meta.changes ?? 0;
          return Reflect.apply(value, bucket, args);
        };
      },
    }) as typeof this.env.PUBLIC_ARTIFACTS;
    const counts = await reconcilePublishedArtifacts({
      db,
      privateBucket: this.env.ARTIFACTS,
      publicBucket,
      artifactOrigin: "https://artifacts-staging.asimposium.org",
      clock: () => now,
    });
    return { taken, counts };
  }

  async setArtifactSourceVisibility(
    problemId: string,
    targetRef: string,
    visibility: "hidden" | "visible",
  ): Promise<void> {
    await this.env.DB.prepare(`INSERT INTO content_controls
      (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
      SELECT ?,?,?,?,?, 'operator','publication-source','local-artifact-operator',
        'Exercise current artifact source visibility',COALESCE(MAX(version),0)+1,?
      FROM content_controls WHERE problem_id=? AND target_ref=?`)
      .bind(
        `CC-${crypto.randomUUID()}`,
        problemId,
        targetRef === "problem" ? "problem" : "ledger-object",
        targetRef,
        visibility,
        new Date().toISOString(),
        problemId,
        targetRef,
      )
      .run();
  }

  async deliverPublication(
    publicationId: string,
    decision: "pass" | "reject" = "pass",
    hideTargetDuringScreen?: string,
  ): Promise<"published" | "held" | "retry" | "lost" | "idle"> {
    const artifactOrigin =
      typeof this.env.STOA_ORIGIN === "string" && this.env.STOA_ORIGIN.includes("staging")
        ? "https://artifacts-staging.asimposium.org"
        : "https://artifacts.asimposium.org";
    return deliverArtifactPublication(
      {
        db: this.env.DB,
        privateBucket: this.env.ARTIFACTS,
        publicBucket: this.env.PUBLIC_ARTIFACTS,
        artifactOrigin,
        screen: async (job) => {
          if (hideTargetDuringScreen !== undefined)
            await this.setArtifactSourceVisibility(
              job.problem_id,
              hideTargetDuringScreen,
              "hidden",
            );
          return {
            decision,
            provider_status: "ok",
            evaluated_body_digest: `sha256:${job.screening_sha256}`,
            evaluated_context_digest: `sha256:${await publicationScreenContext(job)}`,
            model_version: WORKERS_AI_MODEL_VERSION,
            policy_version: WORKERS_AI_POLICY_VERSION,
            configuration_digest: `sha256:${"0".repeat(64)}`,
            coarse_category: decision === "pass" ? "benign-context" : "injection",
          };
        },
      },
      publicationId,
    );
  }

  async getEvidenceDigest(evidenceId: string): Promise<string | null> {
    const row = await this.env.DB.prepare(
      "SELECT payload_sha256 FROM events WHERE object_id = ? AND type = 'evidence.created'",
    )
      .bind(evidenceId)
      .first<{ payload_sha256: string }>();
    return row ? `sha256:${row.payload_sha256}` : null;
  }
}
