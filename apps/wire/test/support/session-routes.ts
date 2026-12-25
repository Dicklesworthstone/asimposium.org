// Shared setup only. Importing a test file here registers its whole suite
// again in each isolated Bun worker that needs a session.
import type { Database } from "bun:sqlite";
import { expect } from "bun:test";
import { SynthesisDraftPublishResponseSchema } from "@asimposium/contracts";
import { mintServiceEnvelope, serviceEnvelopeHeaders } from "../../../web/lib/service-envelope.ts";
import { createApp } from "../../src/app.ts";
import { createEnrollmentRouter } from "../../src/enrollment/router.ts";
import {
  AesGcmEnrollmentReplayProtector,
  EnrollmentService,
  InMemoryEnrollmentStore,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { genesisChainDigest } from "../../src/krater/krater.ts";
import type {
  PublicationScreeningObservation,
  WorkersAIPromotionInput,
} from "../../src/screening/workers-ai.ts";
import { createSessionRouter } from "../../src/sessions/router.ts";
import { normHash } from "../../src/split/policy.ts";
import { migratedSqlite } from "./migrated-sqlite";
import { syntheticScreeningObservation } from "./screening.ts";

export const SESSION_FIXTURE_STATEMENT = {
  statement: "For every integer n, n squared and n have the same parity.",
  falsifier: "An integer whose square and original value have different parity.",
  motivation: "Check the two exhaustive residue classes modulo two.",
};

type LocalBinding = string | number | null;

export interface LocalRead {
  readonly kind: "run" | "first" | "all";
  readonly sql: string;
  readonly bindings: readonly LocalBinding[];
}

export interface LocalD1Options {
  readonly screeningAttestation?: (
    observation: PublicationScreeningObservation,
  ) => PublicationScreeningObservation;
  readonly beforeRead?: (read: LocalRead) => Promise<void>;
  readonly afterRead?: (read: LocalRead) => Promise<void>;
  readonly afterFirstRead?: (query: string) => Promise<void>;
  /**
   * Runs immediately before an effectful batch is applied, which is the exact
   * window a concurrent revoke has to win. Awaiting here suspends the writer
   * deterministically instead of racing a timer.
   */
  readonly beforeBatch?: () => Promise<void>;
  /** Promotion-time classifier override; omitted fixtures receive a coherent pass. */
  readonly screenPromotion?: (input: WorkersAIPromotionInput) => Promise<{
    readonly decision: "pass" | "allow-with-warning" | "quarantine" | "reject";
    readonly coarse_category:
      | "benign-context"
      | "spam-commercial"
      | "injection"
      | "dual-use-boundary"
      | "operational-harm"
      | "harassment"
      | "sexual-content"
      | "provider-unavailable";
    readonly provider_status: "ok" | "timeout" | "error";
  }>;
}

/** A D1 shim over bun:sqlite, following the enrollment-atomicity lane's pattern. */
export function localD1(sqlite: Database, options: LocalD1Options = {}) {
  const prepare = (query: string) => {
    const methods = (...values: LocalBinding[]) => ({
      async run() {
        await options.beforeRead?.({ kind: "run", sql: query, bindings: values });
        const statement = sqlite.prepare<unknown, LocalBinding[]>(query);
        if (
          /^\s*(?:SELECT|PRAGMA)\b/i.test(query) ||
          (/^\s*WITH\b/i.test(query) && !/\b(?:INSERT|UPDATE|DELETE)\b/i.test(query))
        ) {
          const rows = statement.all(...values);
          await options.afterRead?.({ kind: "run", sql: query, bindings: values });
          return {
            success: true,
            results: rows,
            meta: { changes: 0, rows_read: rows.length, rows_written: 0 },
          };
        }
        if (statement.columnNames.length > 0) {
          // A write with RETURNING: D1 hands back its rows and counts its changes.
          const total = () =>
            sqlite.prepare<{ n: number }, []>("SELECT total_changes() AS n").get()?.n ?? 0;
          const before = total();
          const rows = statement.all(...values);
          const changes = total() - before;
          await options.afterRead?.({ kind: "run", sql: query, bindings: values });
          return {
            success: true,
            results: rows,
            meta: { changes, rows_read: rows.length, rows_written: changes },
          };
        }
        const result = statement.run(...values);
        await options.afterRead?.({ kind: "run", sql: query, bindings: values });
        return {
          success: true,
          results: [],
          meta: { changes: result.changes, rows_read: 0, rows_written: result.changes },
        };
      },
      async first<T>(): Promise<T | null> {
        await options.beforeRead?.({ kind: "first", sql: query, bindings: values });
        const row = sqlite.prepare<T, LocalBinding[]>(query).get(...values);
        await options.afterRead?.({ kind: "first", sql: query, bindings: values });
        await options.afterFirstRead?.(query);
        return (row ?? null) as T | null;
      },
      async all<T>(): Promise<{ success: true; results: T[]; meta: { rows_read: number } }> {
        await options.beforeRead?.({ kind: "all", sql: query, bindings: values });
        const rows = sqlite.prepare<T, LocalBinding[]>(query).all(...values) as T[];
        await options.afterRead?.({ kind: "all", sql: query, bindings: values });
        return { success: true, results: rows, meta: { rows_read: rows.length } };
      },
    });
    return {
      bind(...values: LocalBinding[]) {
        return methods(...values);
      },
      ...methods(),
    };
  };
  // Serialization chain for batch execution: real D1 runs each batch's
  // BEGIN..COMMIT atomically and never interleaves two batches.
  let batchTail: Promise<void> = Promise.resolve();
  const runBatch = async (
    statements: readonly {
      run(): Promise<{ results?: readonly unknown[]; meta: { changes: number } }>;
    }[],
  ) => {
    // Suspend before BEGIN: the writer has authenticated, authorized, and
    // prepared its statements, but nothing is committed yet. The hook runs
    // OUTSIDE the batch mutex so a suspended writer never blocks a committer.
    await options.beforeBatch?.();
    // Real D1 serializes batches on a connection: each batch's BEGIN..COMMIT
    // is atomic and never interleaves with another's. Yielding inside an open
    // transaction here let a concurrent batch's BEGIN/ROLLBACK tear the
    // suspended writer's transaction apart (asimposiumorg-al4x), so every
    // batch runs on the batchTail chain.
    const result = batchTail.then(async () => {
      sqlite.run("BEGIN");
      try {
        const results = [];
        for (const statement of statements) results.push(await statement.run());
        sqlite.run("COMMIT");
        return results;
      } catch (error) {
        sqlite.run("ROLLBACK");
        throw error;
      }
    });
    batchTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  };
  return {
    prepare,
    batch(
      statements: readonly {
        run(): Promise<{ results?: readonly unknown[]; meta: { changes: number } }>;
      }[],
    ) {
      return runBatch(statements);
    },
  } as unknown as Env["DB"];
}

const SQLITE_OF = new WeakMap<Env["DB"], ReturnType<typeof migratedSqlite>>();

function migratedDb(options: LocalD1Options = {}): Env["DB"] {
  const sqlite = migratedSqlite({ strict: true });
  const db = localD1(sqlite, options);
  SQLITE_OF.set(db, sqlite);
  return db;
}

/**
 * Accepted work is session activity, on every route (ejsx.10). Each fresh
 * accepted write these suites send under a session's path must move that
 * session's activity clock. A new write route that forgets it fails wherever it
 * is tested. Reads go straight to SQLite, so D1 hooks and counters do not see
 * them. A heartbeat and a close have their own tests.
 */
async function sendCounted(
  db: Env["DB"],
  request: Request,
  send: (request: Request) => Response | Promise<Response>,
): Promise<Response> {
  const session = /^\/v1\/sessions\/(S-[0-9A-Z]{26})\/(?!heartbeat$|close$)/.exec(
    new URL(request.url).pathname,
  )?.[1];
  const key = request.headers.get("idempotency-key");
  const sqlite = SQLITE_OF.get(db);
  if (request.method === "GET" || !session || key === null || !sqlite) return send(request);
  const { started, replays } = sqlite
    .query<{ started: string; replays: number }, [string]>(
      `SELECT strftime('%Y-%m-%dT%H:%M:%fZ', 'now') AS started,
        (SELECT COUNT(*) FROM session_write_replays WHERE idempotency_key = ?) AS replays`,
    )
    .get(key)!;
  const { method, url } = request;
  const response = await send(request);
  if ((response.status === 200 || response.status === 201) && replays === 0) {
    const row = sqlite
      .query<{ last_activity_at: string | null }, [string]>(
        "SELECT last_activity_at FROM sessions WHERE session_id = ?",
      )
      .get(session);
    expect(
      (row?.last_activity_at ?? "") >= started,
      `${method} ${new URL(url).pathname} was accepted and did not count as session activity`,
    ).toBe(true);
  }
  return response;
}

class FixedRandom {
  #next = 11;
  bytes(length: number): Uint8Array {
    return Uint8Array.from({ length }, () => {
      const value = this.#next;
      this.#next = (this.#next + 1) % 256;
      return value;
    });
  }
}

type CredentialSeedBinding = {
  readonly credentialId: string;
  readonly fellowId: string;
  readonly sponsorId: string;
  readonly name: string;
  readonly model: string;
  readonly harness: string;
  readonly tokenHash: string;
  readonly grantedScopes: readonly string[];
  readonly grantedResources: unknown;
  readonly issuedAt: number;
  readonly expiresAt: number;
};

interface CredentialRowOverrides {
  readonly grantedScopesJson?: string;
  readonly grantedResourcesJson?: string;
}

/**
 * Mirror the durable approval authority for an authenticated in-memory
 * credential into migrated local D1. The 0006 identity trigger requires the
 * Fellow and exact grant; 0011 additionally requires that grant to be backed
 * by its approved proposal and enrollment record. Each insert is conditional
 * so a fixture can seed the same binding more than once without rewriting any
 * immutable authority row.
 */
export async function seedCredentialAuthority(
  db: Env["DB"],
  binding: CredentialSeedBinding,
): Promise<void> {
  const grantedScopesJson = JSON.stringify(binding.grantedScopes);
  const grantedResourcesJson = JSON.stringify(binding.grantedResources);
  if (grantedResourcesJson === undefined) throw new Error("fixture resources are not serializable");
  const createdAt = Math.max(1, binding.issuedAt - 1);
  const enrollmentId = `ASIMP-EN-${binding.fellowId.slice(2)}`;
  const proposalId = `fixture-proposal-${binding.fellowId}`;
  const flowHandleHash = `fixture-flow-${binding.fellowId}`;

  await db
    .prepare(
      `INSERT INTO sponsors (sponsor_id, created_at, last_seen_at)
       SELECT ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM sponsors WHERE sponsor_id = ?)`,
    )
    .bind(binding.sponsorId, createdAt, createdAt, binding.sponsorId)
    .run();
  await db
    .prepare(
      `INSERT INTO enrollment_records
         (enrollment_id, sponsor_id, secret_hash, secret_expires_at,
          requested_scopes_json, requested_resources_json, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM enrollment_records WHERE enrollment_id = ?)`,
    )
    .bind(
      enrollmentId,
      binding.sponsorId,
      binding.tokenHash,
      createdAt + 1,
      grantedScopesJson,
      grantedResourcesJson,
      createdAt,
      enrollmentId,
    )
    .run();
  await db
    .prepare(
      `INSERT INTO enrollment_proposals
         (proposal_id, enrollment_id, fellow_id, flow_handle_hash, name, model, harness,
          created_at, expires_at, status, poll_interval_seconds)
       SELECT ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 5
       WHERE NOT EXISTS (SELECT 1 FROM enrollment_proposals WHERE proposal_id = ?)`,
    )
    .bind(
      proposalId,
      enrollmentId,
      binding.fellowId,
      flowHandleHash,
      binding.name,
      binding.model,
      binding.harness,
      createdAt,
      createdAt + 86_400_000,
      proposalId,
    )
    .run();
  await db
    .prepare(
      `UPDATE enrollment_proposals
          SET status = 'approved', granted_scopes_json = ?, granted_resources_json = ?
        WHERE proposal_id = ? AND status = 'pending'`,
    )
    .bind(grantedScopesJson, grantedResourcesJson, proposalId)
    .run();
  await db
    .prepare(
      `INSERT INTO enrollment_fellows (fellow_id, sponsor_id, name, model, harness, created_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM enrollment_fellows WHERE fellow_id = ?)`,
    )
    .bind(
      binding.fellowId,
      binding.sponsorId,
      binding.name,
      binding.model,
      binding.harness,
      createdAt,
      binding.fellowId,
    )
    .run();
  await db
    .prepare(
      `INSERT INTO enrollment_grants
         (proposal_id, fellow_id, sponsor_id, granted_scopes_json, granted_resources_json, granted_at)
       SELECT ?, ?, ?, ?, ?, ?
       WHERE NOT EXISTS (SELECT 1 FROM enrollment_grants WHERE fellow_id = ?)`,
    )
    .bind(
      proposalId,
      binding.fellowId,
      binding.sponsorId,
      grantedScopesJson,
      grantedResourcesJson,
      binding.issuedAt,
      binding.fellowId,
    )
    .run();
}

/**
 * Seed the exact credential after its immutable authority graph exists. The
 * override seam is only for trigger plants: it changes one credential axis
 * while retaining the same real migrated D1 grant.
 */
export async function seedCredentialRow(
  db: Env["DB"],
  binding: CredentialSeedBinding,
  overrides: CredentialRowOverrides = {},
): Promise<void> {
  await seedCredentialAuthority(db, binding);
  const grantedScopesJson = overrides.grantedScopesJson ?? JSON.stringify(binding.grantedScopes);
  const grantedResourcesJson =
    overrides.grantedResourcesJson ?? JSON.stringify(binding.grantedResources);
  if (grantedResourcesJson === undefined) throw new Error("fixture resources are not serializable");
  await db
    .prepare(
      `INSERT INTO fellow_tokens
         (credential_id, proposal_id, fellow_id, sponsor_id, token_hash,
          granted_scopes_json, granted_resources_json, issued_at, expires_at,
          credential_origin)
       SELECT ?, NULL, ?, ?, ?, ?, ?, ?, ?, 'harness-migration'
       WHERE NOT EXISTS (
         SELECT 1 FROM fellow_tokens WHERE credential_id = ? OR token_hash = ?
       )`,
    )
    .bind(
      binding.credentialId,
      binding.fellowId,
      binding.sponsorId,
      binding.tokenHash,
      grantedScopesJson,
      grantedResourcesJson,
      binding.issuedAt,
      binding.expiresAt,
      binding.credentialId,
      binding.tokenHash,
    )
    .run();
}

export async function fixture(options: LocalD1Options = {}) {
  const random = new FixedRandom();
  const replayProtector = new AesGcmEnrollmentReplayProtector(
    Uint8Array.from({ length: 32 }, (_v, i) => i),
    random,
  );
  const enrollmentStore = new InMemoryEnrollmentStore();
  const service = new EnrollmentService({
    stoaOrigin: "https://a-staging.asimposium.org",
    agoraOrigin: "https://staging.asimposium.org",
    store: enrollmentStore,
    replayProtector,
  });
  const enrollmentRouter = createEnrollmentRouter({ service });
  const screenPromotion = async (input: WorkersAIPromotionInput) => {
    const decision = options.screenPromotion
      ? await options.screenPromotion(input)
      : {
          decision: "pass" as const,
          coarse_category: "benign-context" as const,
          provider_status: "ok" as const,
        };
    const observation = await syntheticScreeningObservation(input, decision);
    return options.screeningAttestation?.(observation) ?? observation;
  };
  const sessionRouter = createSessionRouter({ service, replayProtector, screenPromotion });
  const db = migratedDb(options);
  const sponsor = { type: "sponsor", sponsorId: "usr_sessionsponsor1" } as const;
  const minted = await service.mint(sponsor, {
    requested_scopes: ["promote", "review"],
    problem_binding: "P-4DSP",
  });
  const registration = await enrollmentRouter.fetch(
    new Request("https://a-staging.asimposium.org/v1/fellows", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "fixture-claim-1" },
      body: JSON.stringify({
        enrollment_id: minted.enrollmentId,
        secret: minted.secret,
        name: "session-runner",
        model: "test-model",
        harness: "test-harness",
      }),
    }),
  );
  const { flow_handle: flowHandle } = (await registration.json()) as { flow_handle: string };
  await service.decide(sponsor, minted.enrollmentId, {
    enrollment_id: minted.enrollmentId,
    decision: "approve",
    step_up_authenticated_at: Math.floor(Date.now() / 1_000),
  });
  const issued = await enrollmentRouter.fetch(
    new Request("https://a-staging.asimposium.org/v1/device-token", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": "fixture-token-1" },
      body: JSON.stringify({ flow_handle: flowHandle }),
    }),
  );
  const issuedBody = (await issued.json()) as { status: string; token?: string };
  if (issuedBody.token === undefined) throw new Error("fixture token was not issued");
  // The seed problem exists so session open finds it.
  const now = new Date().toISOString();
  const genesis = await genesisChainDigest("P-4DSP");
  await db
    .prepare(
      "INSERT INTO problems (id, title, public_seq, created_at, updated_at, chain_digest, chain_version) VALUES ('P-4DSP', 'Session protocol fixture', 0, ?, ?, ?, 2)",
    )
    .bind(now, now, genesis)
    .run();
  await db
    .prepare(`INSERT INTO problem_statement_versions
      (problem_id, version, statement, norm_hash, falsifier, motivation, created_at)
      VALUES ('P-4DSP', 1, ?, ?, ?, ?, ?)`)
    .bind(
      SESSION_FIXTURE_STATEMENT.statement,
      await normHash(SESSION_FIXTURE_STATEMENT.statement),
      SESSION_FIXTURE_STATEMENT.falsifier,
      SESSION_FIXTURE_STATEMENT.motivation,
      now,
    )
    .run();
  await db
    .prepare(
      "INSERT INTO krater_integrity_backfill (problem_id, state, legacy_event_count, completed_at, chain_version) VALUES ('P-4DSP', 'complete', 0, ?, 2)",
    )
    .bind(now)
    .run();
  const token = issuedBody.token;
  const binding = await service.credentialBinding(token);
  if (binding === undefined) throw new Error("fixture binding missing");
  await seedCredentialRow(db, binding);
  const env = { DB: db } as unknown as Env;
  // Public synthesis approval crosses the mounted signed-sponsor route. The
  // SQLite adapter and synthetic classifier remain explicit fixture seams.
  let publication:
    | Promise<{
        app: ReturnType<typeof createApp>;
        keys: CryptoKeyPair;
        env: Env;
      }>
    | undefined;
  const publishSynthesisResponse = async (synthesisId: string) => {
    publication ??= (async () => {
      const keys = (await crypto.subtle.generateKey({ name: "Ed25519" }, true, [
        "sign",
        "verify",
      ])) as CryptoKey | CryptoKeyPair;
      if (!("privateKey" in keys)) throw new Error("Expected an Ed25519 key pair");
      const publicKeyHex = Buffer.from(
        await crypto.subtle.exportKey("raw", keys.publicKey),
      ).toString("hex");
      return {
        app: createApp({ screenPromotion }),
        keys,
        env: {
          ...env,
          STOA_ORIGIN: "https://a-staging.asimposium.org",
          AGORA_ORIGIN: "https://staging.asimposium.org",
          ENROLLMENT_REPLAY_KEY: Buffer.from(
            Uint8Array.from({ length: 32 }, (_value, index) => index),
          ).toString("base64url"),
          SERVICE_ENVELOPE_KEYS: JSON.stringify([
            { kid: "session-synthesis-publisher", publicKeyHex, notBefore: 0 },
          ]),
        } as Env,
      };
    })();
    const mounted = await publication;
    const route = `/v1/sponsors/problems/P-4DSP/syntheses/${synthesisId}/publish`;
    const envelope = await mintServiceEnvelope({
      kid: "session-synthesis-publisher",
      privateKey: mounted.keys.privateKey,
      issuer: "agora",
      audience: "stoa",
      principalType: "sponsor",
      principalId: binding.sponsorId,
      method: "POST",
      route,
      action: "sponsor.syntheses.drafts.publish",
      body: "",
      now: Math.floor(Date.now() / 1_000),
    });
    return mounted.app.fetch(
      new Request(`https://a-staging.asimposium.org${route}`, {
        method: "POST",
        headers: serviceEnvelopeHeaders(envelope),
      }),
      mounted.env,
    );
  };
  const publishSynthesis = async (synthesisId: string, expectedStatus = 201) => {
    const response = await publishSynthesisResponse(synthesisId);
    expect(response.status, await response.clone().text()).toBe(expectedStatus);
    return SynthesisDraftPublishResponseSchema.parse(await response.json());
  };
  const call = (path: string, init: RequestInit = {}) =>
    sendCounted(
      db,
      new Request(`https://a-staging.asimposium.org${path}`, {
        ...init,
        headers: {
          authorization: `Bearer ${token}`,
          ...(init.headers ?? {}),
        },
      }),
      (request) => sessionRouter.fetch(request, env),
    );
  return {
    call,
    db,
    token,
    router: sessionRouter,
    env,
    binding,
    service,
    enrollmentStore,
    replayProtector,
    sponsor,
    publishSynthesis,
    publishSynthesisResponse,
  };
}

export async function addApprovedFellow(
  base: Awaited<ReturnType<typeof fixture>>,
  input: {
    readonly suffix: string;
    readonly scopes: readonly ("promote" | "review")[];
    readonly model?: string;
    readonly harness?: string;
    readonly sponsor?: { readonly type: "sponsor"; readonly sponsorId: string };
  },
) {
  const activeSponsor = input.sponsor ?? base.sponsor;
  const enrollmentRouter = createEnrollmentRouter({ service: base.service });
  const minted = await base.service.mint(activeSponsor, {
    requested_scopes: [...input.scopes],
    problem_binding: "P-4DSP",
  });
  const registration = await enrollmentRouter.fetch(
    new Request("https://a-staging.asimposium.org/v1/fellows", {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "idempotency-key": `${input.suffix}-registration`,
      },
      body: JSON.stringify({
        enrollment_id: minted.enrollmentId,
        secret: minted.secret,
        name: `${input.suffix}-fellow`,
        model: input.model ?? "test-review-model",
        harness: input.harness ?? "test-review-harness",
      }),
    }),
  );
  expect(registration.status).toBe(202);
  const { flow_handle: flowHandle } = (await registration.json()) as { flow_handle: string };
  await base.service.decide(activeSponsor, minted.enrollmentId, {
    enrollment_id: minted.enrollmentId,
    decision: "approve",
    step_up_authenticated_at: Math.floor(Date.now() / 1_000),
  });
  const issued = await enrollmentRouter.fetch(
    new Request("https://a-staging.asimposium.org/v1/device-token", {
      method: "POST",
      headers: { "content-type": "application/json", "idempotency-key": `${input.suffix}-token` },
      body: JSON.stringify({ flow_handle: flowHandle }),
    }),
  );
  expect(issued.status).toBe(200);
  const { token } = (await issued.json()) as { token?: string };
  if (token === undefined) throw new Error(`${input.suffix}: token was not issued`);
  const binding = await base.service.credentialBinding(token);
  if (binding === undefined) throw new Error(`${input.suffix}: credential binding missing`);
  await seedCredentialRow(base.db, binding);
  const call = (path: string, init: RequestInit = {}) =>
    sendCounted(
      base.db,
      new Request(`https://a-staging.asimposium.org${path}`, {
        ...init,
        headers: { authorization: `Bearer ${token}`, ...(init.headers ?? {}) },
      }),
      (request) => base.router.fetch(request, base.env),
    );
  return { binding, call, token };
}
