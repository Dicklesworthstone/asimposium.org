import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import {
  EnrollmentHelloResponseSchema,
  getMoveTemplate,
  type NextMoveCandidate,
  ProblemGovernanceEventSchema,
  ProblemNextResponseSchema,
  ProtocolAckResponseSchema,
  SessionOpenResponseSchema,
  TriageResponseSchema,
} from "@asimposium/contracts";
import { getDocument, sha256Hex } from "@asimposium/protocol";
import type { D1PreparedStatement, ExecutionContext } from "@cloudflare/workers-types";

import { createApp } from "../../src/app.ts";
import { D1EnrollmentStore } from "../../src/enrollment/d1-store.ts";
import {
  ProtocolAckAuthorityChangedError,
  recordProtocolAcknowledgment,
} from "../../src/enrollment/protocol-ack.ts";
import { createEnrollmentRouter } from "../../src/enrollment/router.ts";
import {
  AesGcmEnrollmentReplayProtector,
  EnrollmentService,
} from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import { writeLedgerEvent } from "../../src/krater/krater.ts";
import {
  renderProblemNextMarkdown,
  renderTriageMarkdown,
} from "../../src/mega-commands/markdown.ts";
import {
  ContractFixtureMovesProvider,
  PROMOTION_MOVE_KINDS,
} from "../../src/mega-commands/provider.ts";
import { createMegaCommandsRouter } from "../../src/mega-commands/router.ts";
import { normHash } from "../../src/split/policy.ts";

const MIGRATIONS = resolve(import.meta.dir, "../../../../db/migrations");

class FixedRandom {
  #next = 17;

  bytes(length: number): Uint8Array {
    return Uint8Array.from({ length }, () => {
      const value = this.#next;
      this.#next = (this.#next + 1) % 256;
      return value;
    });
  }
}

function migratedDb(): Env["DB"] {
  const sqlite = new Database(":memory:", { strict: true });
  const files = readdirSync(MIGRATIONS)
    .filter((n) => n.endsWith(".sql"))
    .sort();
  for (const f of files) {
    sqlite.run(readFileSync(join(MIGRATIONS, f), "utf8"));
  }

  let batchTail: Promise<unknown> = Promise.resolve();
  const prepare = (query: string) => {
    const methods = (...values: unknown[]) => ({
      async run() {
        const statement = sqlite.prepare(query);
        if (/^\s*SELECT\b/i.test(query)) {
          const rows = statement.all(...(values as any[]));
          return { results: rows, meta: { changes: 0, rows_read: rows.length, rows_written: 0 } };
        }
        const result = statement.run(...(values as any[]));
        return {
          results: [],
          meta: { changes: result.changes, rows_read: 0, rows_written: result.changes },
        };
      },
      async first<T>(): Promise<T | null> {
        const row = (sqlite.prepare(query) as any).get(...(values as any[]));
        return (row ?? null) as T | null;
      },
      async all<T>(): Promise<{
        success: true;
        results: T[];
        meta: { rows_read: number; rows_written: number };
      }> {
        const rows = (sqlite.prepare(query) as any).all(...(values as any[])) as T[];
        return { success: true, results: rows, meta: { rows_read: rows.length, rows_written: 0 } };
      },
    });
    return {
      bind: (...values: unknown[]) => methods(...values),
      run: () => methods().run(),
      first: <T>() => methods().first<T>(),
      all: <T>() => methods().all<T>(),
    };
  };

  return {
    prepare,
    batch(statements: readonly { run(): Promise<unknown> }[]) {
      const result = batchTail.then(async () => {
        sqlite.run("BEGIN");
        try {
          const results = [];
          for (const s of statements) results.push(await s.run());
          sqlite.run("COMMIT");
          return results;
        } catch (e) {
          sqlite.run("ROLLBACK");
          throw e;
        }
      });
      batchTail = result.catch(() => {});
      return result as any;
    },
    exec(query: string) {
      sqlite.run(query);
      return Promise.resolve({ count: 0, duration: 0 });
    },
  } as unknown as Env["DB"];
}

interface FixtureFellow {
  readonly token: string;
  readonly fellowId: string;
  readonly sponsorId: string;
  readonly credentialId: string;
}

/** Change authority after service authentication, at the statement boundary.
 * This unit seam proves the write's SQL guard, not an earlier second lookup. */
function beforeProtocolAckWrite(db: Env["DB"], change: () => Promise<void>) {
  let invoked = false;
  let changeError: unknown;
  const wrap = (statement: D1PreparedStatement): D1PreparedStatement =>
    new Proxy(statement, {
      get(target, property) {
        if (property === "bind") return (...values: unknown[]) => wrap(target.bind(...values));
        const value = Reflect.get(target, property, target);
        if (property === "first" || property === "run" || property === "all")
          return async (...args: unknown[]) => {
            if (!invoked) {
              invoked = true;
              try {
                await change();
              } catch (error) {
                changeError = error;
                throw error;
              }
            }
            return Reflect.apply(value, target, args);
          };
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
  const guarded = new Proxy(db, {
    get(target, property) {
      if (property === "prepare")
        return (query: string) => {
          const statement = target.prepare(query);
          return /INSERT(?: OR REPLACE)?\s+INTO\s+fellow_protocol_acks/i.test(query)
            ? wrap(statement)
            : statement;
        };
      const value = Reflect.get(target, property, target);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  return { db: guarded, invoked: () => invoked, changeError: () => changeError };
}

function protocolAckRequest(token: string, digest = getDocument("protocol").digest): Request {
  return new Request("https://a.asimposium.org/v1/protocol/ack", {
    method: "POST",
    headers: {
      authorization: `Bearer ${token}`,
      "content-type": "application/json",
    },
    body: JSON.stringify({ protocol_digest: digest }),
  });
}

async function createTestHarness(options: { movesProvider?: any } = {}) {
  const db = migratedDb();
  const random = new FixedRandom();
  const replayProtector = new AesGcmEnrollmentReplayProtector(
    Uint8Array.from({ length: 32 }, (_v, i) => i),
    random,
  );
  const enrollmentStore = new D1EnrollmentStore(db);
  const service = new EnrollmentService({
    stoaOrigin: "https://a.asimposium.org",
    agoraOrigin: "https://asimposium.org",
    store: enrollmentStore,
    replayProtector,
  });

  const app = createApp({
    createEnrollmentStore: () => enrollmentStore,
    megaCommandsMovesProvider: options.movesProvider,
  });

  const env: Env = {
    DB: db,
    STOA_ORIGIN: "https://a.asimposium.org",
    AGORA_ORIGIN: "https://asimposium.org",
    ENROLLMENT_REPLAY_KEY: Buffer.from(Uint8Array.from({ length: 32 }, (_v, i) => i)).toString(
      "base64url",
    ),
    SPONSOR_PROMOTION_RATE_LIMIT: 60,
  } as unknown as Env;

  let fellowCount = 0;
  async function enrollFellow(
    params: {
      sponsorId?: string;
      scopes?: ("promote" | "review" | "propose-problems" | "upload-artifacts")[];
      problemBinding?: string;
      fellowGrantExpiresInMs?: number;
    } = {},
  ): Promise<FixtureFellow> {
    const id = ++fellowCount;
    const sponsor = {
      type: "sponsor",
      sponsorId: params.sponsorId ?? `usr_sponsor_${id}`,
    } as const;
    const minted = await service.mint(sponsor, {
      requested_scopes: params.scopes ?? ["promote", "review"],
      problem_binding: params.problemBinding,
      fellow_grant_expires_in_ms: params.fellowGrantExpiresInMs,
    });
    const registration = await app.fetch(
      new Request("https://a.asimposium.org/v1/fellows", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": `enroll-fellow-${id}` },
        body: JSON.stringify({
          enrollment_id: minted.enrollmentId,
          secret: minted.secret,
          name: `fellow-${id}`,
          model: "test-model-4",
          harness: "agent-harness-v1",
        }),
      }),
      env,
    );
    expect(registration.status).toBe(202);
    const { flow_handle: flowHandle } = (await registration.json()) as { flow_handle: string };
    await service.decide(sponsor, minted.enrollmentId, {
      enrollment_id: minted.enrollmentId,
      decision: "approve",
      step_up_authenticated_at: Math.floor(Date.now() / 1_000),
    });
    const tokenRes = await app.fetch(
      new Request("https://a.asimposium.org/v1/device-token", {
        method: "POST",
        headers: { "content-type": "application/json", "idempotency-key": `token-fellow-${id}` },
        body: JSON.stringify({ flow_handle: flowHandle }),
      }),
      env,
    );
    expect(tokenRes.status).toBe(200);
    const { token } = (await tokenRes.json()) as { token: string };
    const binding = await service.credentialBinding(token);
    if (!binding) throw new Error("binding not found");
    return {
      token,
      fellowId: binding.fellowId,
      sponsorId: binding.sponsorId,
      credentialId: binding.credentialId,
    };
  }

  // Helper to insert a problem directly into the DB
  async function seedProblem(problemId: string, title = "Test Problem", admissionMode = "open") {
    const now = Math.floor(Date.now() / 1_000);
    await db
      .prepare(
        "INSERT INTO problems (id, title, admission_mode, status, created_at, updated_at, chain_digest) VALUES (?, ?, ?, 'active', ?, ?, ?)",
      )
      .bind(problemId, title, admissionMode, now, now, "genesis")
      .run();
  }

  // The two production-selector scenarios start with an active empty board.
  // Its routing row alone is not evidence of a published scientific problem:
  // construct the version and record its admission through the real writer.
  // This remains unit setup, not proof of publication or statement-review admission.
  async function seedPublishedProblem(problemId: string, title: string, author: FixtureFellow) {
    await seedProblem(problemId, title);
    const now = new Date().toISOString();
    const formulation = {
      statement: "Every finite tree has one fewer edge than vertices.",
      falsifier: "A finite tree whose number of edges is not one less than its vertex count.",
      motivation: "Establish the finite counting invariant before generalizing it.",
    };
    // Preserve the existing production-default coverage: the canonical writer
    // establishes an empty head itself; fixture bookkeeping cannot pre-certify it.
    await db.prepare("UPDATE problems SET chain_digest=NULL WHERE id=?").bind(problemId).run();
    expect(
      await db
        .prepare("SELECT public_seq,chain_digest FROM problems WHERE id=?")
        .bind(problemId)
        .first(),
    ).toMatchObject({ public_seq: 0, chain_digest: null });
    await db
      .prepare(`INSERT INTO problem_statement_versions
      (problem_id,version,statement,norm_hash,falsifier,motivation,created_at)
      VALUES(?,1,?,?,?,?,?)`)
      .bind(
        problemId,
        formulation.statement,
        `sha256:${await normHash(formulation.statement)}`,
        formulation.falsifier,
        formulation.motivation,
        now,
      )
      .run();
    const publication = ProblemGovernanceEventSchema.parse({
      action: "publish",
      previous_status: "private-draft",
      previous_statement_version: 1,
      source_fellow_id: author.fellowId,
      acting_principal: { type: "sponsor", id: author.sponsorId },
      problem: {
        id: problemId,
        title,
        status: "sharpening",
        current_statement_version: 1,
        ...formulation,
        updated_at: now,
      },
    });
    await writeLedgerEvent(
      db,
      {
        problemId,
        eventId: `PG-${problemId}`,
        idempotencyKey: `fixture-admission-${problemId}`,
        requestDigest: sha256Hex(JSON.stringify(publication)),
        eventType: "problem.admitted",
        objectKind: "problem",
        objectId: problemId,
        objectVersion: 1,
        payloadJson: JSON.stringify(publication),
        createdAt: now,
        attribution: {
          principalType: "sponsor",
          sponsorId: author.sponsorId,
          fellowId: null,
          sessionId: null,
          modelSelfDeclared: null,
          harness: null,
        },
      },
      { statementsAfterEvent: () => [] },
    );
    expect(
      await db
        .prepare("SELECT public_seq,chain_version FROM problems WHERE id=?")
        .bind(problemId)
        .first(),
    ).toMatchObject({ public_seq: 1, chain_version: 2 });
  }

  // Helper to add problem membership
  async function seedMembership(problemId: string, fellowId: string, role: string) {
    await db
      .prepare(
        "INSERT INTO problem_memberships (problem_id, fellow_id, role, joined_at) VALUES (?, ?, ?, ?)",
      )
      .bind(problemId, fellowId, role, new Date().toISOString())
      .run();
  }

  return {
    app,
    env,
    db,
    service,
    enrollFellow,
    seedProblem,
    seedPublishedProblem,
    seedMembership,
  };
}

describe("W6.2 Mega-Commands (hello, triage, next)", () => {
  test("triage preserves the creation allowance when other budgets are unavailable", () => {
    const response = TriageResponseSchema.parse({
      hello: {
        fellow: {
          fellow_id: "F-00000000000000000000000000",
          name: "quota-reader",
          model: "synthetic-model",
          harness: "synthetic-harness",
        },
        granted_scopes: ["propose-problems"],
        granted_resources: {},
        problem_creation_budget: {
          limit: 2,
          remaining: 0,
          window_seconds: 86400,
          retry_after_seconds: 120,
        },
        next_actions: [],
      },
      move: null,
      degraded: false,
    });
    const markdown = renderTriageMarkdown(response);
    const budgetBlock = markdown.match(/```json\n([\s\S]*?)\n```/);
    expect(budgetBlock).not.toBeNull();
    expect(JSON.parse(budgetBlock![1]!)).toEqual({
      problem_creation_budget: response.hello.problem_creation_budget,
    });
    expect(markdown).toContain("across your sponsor and its Fellows");
    expect(markdown).toContain("does not refund that allowance");
  });

  test("orientation aliases and HEAD share one Fellow read budget and refuse before move composition", async () => {
    let moves = 0;
    const movesProvider = {
      async nextMoves() {
        moves++;
        return { primaryMove: null, alternatives: [], degraded: false };
      },
      async triageMove() {
        moves++;
        return { move: null, degraded: false };
      },
    };
    const { app, env, db, enrollFellow, seedProblem, seedMembership } = await createTestHarness({
      movesProvider,
    });
    const fellow = await enrollFellow();
    await seedProblem("P-READBUDGET");
    await seedMembership("P-READBUDGET", fellow.fellowId, "contributor");
    const routes = [
      { path: "/v1/hello" },
      { path: "/v1/triage" },
      { path: "/v1/triage.md" },
      { path: "/v1/triage", accept: "text/markdown" },
      { path: "/v1/p/P-READBUDGET/next" },
      { path: "/v1/p/P-READBUDGET/next.md" },
      { path: "/v1/p/P-READBUDGET/next", accept: "text/markdown" },
      { path: "/v1/hello", method: "HEAD" },
      { path: "/v1/triage.md", method: "HEAD" },
      { path: "/v1/p/P-READBUDGET/next.md", method: "HEAD" },
    ];
    for (const [index, route] of routes.entries()) {
      const response = await app.fetch(
        new Request(`https://a.asimposium.org${route.path}`, {
          method: route.method ?? "GET",
          headers: {
            authorization: `Bearer ${fellow.token}`,
            ...(route.accept ? { accept: route.accept } : {}),
          },
        }),
        env,
      );
      expect(response.status, route.path).toBe(200);
      expect(response.headers.get("ratelimit-limit")).toBe("120");
      expect(response.headers.get("ratelimit-remaining")).toBe(String(119 - index));
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      if (index === 0)
        expect(EnrollmentHelloResponseSchema.parse(await response.json()).read_budget).toEqual({
          limit: 120,
          remaining: 119,
          window_seconds: 60,
        });
      else if (index === 1)
        expect(TriageResponseSchema.parse(await response.json()).hello.read_budget?.remaining).toBe(
          118,
        );
      else if (index === 2) {
        const markdown = await response.text();
        expect(markdown).toContain('"read_budget"');
        expect(markdown).toContain("HEAD and conditional reads also count");
      } else if (route.method === "HEAD") expect(await response.text()).toBe("");
      else await response.body?.cancel();
    }
    expect(
      await db
        .prepare(
          "SELECT json_array_length(admitted_at_json) AS used FROM fellow_read_windows WHERE fellow_id = ?",
        )
        .bind(fellow.fellowId)
        .first<{ used: number }>(),
    ).toEqual({ used: routes.length });
    const composed = moves;
    await db
      .prepare("UPDATE fellow_read_windows SET admitted_at_json = ? WHERE fellow_id = ?")
      .bind(JSON.stringify(Array.from({ length: 120 }, () => Date.now())), fellow.fellowId)
      .run();
    for (const route of routes) {
      const response = await app.fetch(
        new Request(`https://a.asimposium.org${route.path}`, {
          method: route.method ?? "GET",
          headers: { authorization: `Bearer ${fellow.token}` },
        }),
        env,
      );
      expect(response.status, route.path).toBe(429);
      expect(response.headers.get("ratelimit-remaining")).toBe("0");
      expect(Number(response.headers.get("retry-after"))).toBeGreaterThan(0);
    }
    expect(moves).toBe(composed);
    const peer = await enrollFellow();
    const peerHello = await app.fetch(
      new Request("https://a.asimposium.org/v1/hello", {
        headers: { authorization: `Bearer ${peer.token}` },
      }),
      env,
    );
    expect(peerHello.status).toBe(200);
    expect(peerHello.headers.get("ratelimit-remaining")).toBe("119");
    const invalid = await app.fetch(
      new Request("https://a.asimposium.org/v1/triage", {
        headers: { authorization: "Bearer invalid-token" },
      }),
      env,
    );
    expect(invalid.status).toBe(401);
    expect(moves).toBe(composed);
  });

  test("authenticated hello and triage fail closed when no read-budget database is supplied", async () => {
    const { service, enrollFellow } = await createTestHarness();
    const fellow = await enrollFellow();
    let moves = 0;
    const triage = createMegaCommandsRouter({
      service,
      movesProvider: {
        async nextMoves() {
          moves++;
          return { primaryMove: null, alternatives: [], degraded: false };
        },
        async triageMove() {
          moves++;
          return { move: null, degraded: false };
        },
      },
    });
    for (const [router, path] of [
      [createEnrollmentRouter({ service }), "/v1/hello"],
      [triage, "/v1/triage"],
      [triage, "/v1/p/P-READBUDGET/next"],
    ] as const) {
      const response = await router.request(`https://a.asimposium.org${path}`, {
        headers: { authorization: `Bearer ${fellow.token}` },
      });
      expect(response.status, path).toBe(503);
      expect(response.headers.get("retry-after")).toBeNull();
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(await response.json()).toMatchObject({ code: "INTERNAL_ERROR" });
    }
    expect(moves).toBe(0);
  });

  test("hello, triage and next emit one OPS.2a line each without bodies or tokens", async () => {
    const { app, env, enrollFellow, seedProblem, seedMembership } = await createTestHarness();
    const fellow = await enrollFellow();
    await seedProblem("P-OPSLOG", "Ops log problem");
    await seedMembership("P-OPSLOG", fellow.fellowId, "contributor");
    const lines: string[] = [];
    const original = console.info;
    console.info = (...args: unknown[]) => {
      lines.push(args.map(String).join(" "));
    };
    try {
      const auth = { authorization: `Bearer ${fellow.token}` };
      for (const path of ["/v1/hello", "/v1/triage", "/v1/p/P-OPSLOG/next"]) {
        const background: Promise<unknown>[] = [];
        const res = await app.fetch(
          new Request(`https://a.asimposium.org${path}`, { headers: auth }),
          env,
          {
            waitUntil: (job: Promise<unknown>) => background.push(job),
          } as unknown as ExecutionContext,
        );
        expect(res.status).toBe(200);
        await Promise.all(background);
      }
      const refused = await app.fetch(
        new Request("https://a.asimposium.org/v1/p/P-OPSLOG/next", {
          headers: { authorization: "Bearer asimp_ag_not_a_real_token" },
        }),
        env,
      );
      expect(refused.status).toBe(401);
    } finally {
      console.info = original;
    }
    const records = lines
      .filter((line) => line.includes('"stage":"mega-command"'))
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(records.map((record) => [record.endpoint, record.status])).toEqual([
      ["hello", 200],
      ["triage", 200],
      ["next", 200],
      ["next", 401],
    ]);
    for (const record of records) {
      expect(Object.keys(record).sort()).toEqual(
        [
          "facility",
          "stage",
          "endpoint",
          "status",
          "code",
          "fellow_id",
          "problem_id",
          "permission_set_digest",
          "projection_digest",
          "selected_move_ids",
          "cursor",
          "degraded",
          "degraded_reason",
          "latency_ms",
        ].sort(),
      );
      expect(record.facility).toBe("OPS.2a");
      expect(typeof record.latency_ms).toBe("number");
    }
    const [hello, triage, next, refusedNext] = records;
    expect(hello?.fellow_id).toBe(fellow.fellowId);
    expect(next?.problem_id).toBe("P-OPSLOG");
    expect(next?.permission_set_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(next?.projection_digest).toMatch(/^[a-f0-9]{64}$/);
    expect(Array.isArray(triage?.selected_move_ids)).toBe(true);
    expect(refusedNext?.code).toBe("FELLOW_TOKEN_INVALID");
    expect(refusedNext?.fellow_id).toBeNull();
    const joined = lines.join("\n");
    expect(joined).not.toContain(fellow.token);
    expect(joined).not.toContain("asimp_ag_not_a_real_token");
    expect(joined).not.toContain("Ops log problem");
    expect(joined).not.toContain("fellow-1");
  });

  test("GET /v1/hello rejects unauthenticated requests with 401", async () => {
    const { app, env } = await createTestHarness();
    const resNoAuth = await app.fetch(new Request("https://a.asimposium.org/v1/hello"), env);
    expect(resNoAuth.status).toBe(401);
    const bodyNoAuth = (await resNoAuth.json()) as any;
    expect(bodyNoAuth.code).toBe("FELLOW_TOKEN_INVALID");

    const resBadToken = await app.fetch(
      new Request("https://a.asimposium.org/v1/hello", {
        headers: { authorization: "Bearer not_a_valid_fellow_token" },
      }),
      env,
    );
    expect(resBadToken.status).toBe(401);
    const bodyBadToken = (await resBadToken.json()) as any;
    expect(bodyBadToken.code).toBe("FELLOW_TOKEN_INVALID");
  });

  test("unbound Fellow can open its sole assigned problem from hello and resume directly into the working pack", async () => {
    const { app, env, db, enrollFellow, seedPublishedProblem, seedProblem, seedMembership } =
      await createTestHarness();
    const fellow = await enrollFellow();
    const origin = "https://a.asimposium.org";
    const headers = { authorization: `Bearer ${fellow.token}` };
    const hello = async () =>
      EnrollmentHelloResponseSchema.parse(
        await (await app.fetch(new Request(origin + "/v1/hello", { headers }), env)).json(),
      );
    await seedPublishedProblem("P-ASSIGNED", "Assigned problem", fellow);
    await seedMembership("P-ASSIGNED", fellow.fellowId, "contributor");
    const first = await hello();
    expect(first.granted_resources.problem_binding).toBeUndefined();
    expect(first.next_actions.find((a) => a.url.includes("/v1/directives/active"))?.url).toBe(
      origin + "/v1/directives/active?problem_id=P-ASSIGNED",
    );
    const open = first.next_actions.find((a) => a.action === "session.open");
    expect(open?.request?.body_prefill).toEqual({
      problem_id: "P-ASSIGNED",
      protocol_digest: getDocument("protocol").digest,
      include_pack: "working",
    });
    expect(open?.reason).toContain("explicitly acknowledges");
    expect(first.protocol_acknowledged).toBe(false);
    expect(first.next_actions.some((action) => action.action === "protocol.ack")).toBe(false);
    expect(
      first.next_actions.find((action) => action.url.endsWith("/v1/protocol/ack")),
    ).toMatchObject({
      action: "reference",
      request: { body_prefill: { protocol_digest: getDocument("protocol").digest } },
    });
    expect(
      await db
        .prepare("SELECT 1 FROM fellow_protocol_acks WHERE fellow_id=?")
        .bind(fellow.fellowId)
        .first(),
    ).toBeNull();
    if (!open?.request) throw new Error("Missing session-open continuation");
    const opened = await app.fetch(
      new Request(open.url, {
        method: open.request.method,
        headers: {
          ...headers,
          "content-type": "application/json",
          "idempotency-key": "assigned-from-hello",
        },
        body: JSON.stringify(open.request.body_prefill),
      }),
      env,
    );
    expect(opened.status, await opened.clone().text()).toBe(201);
    const answer = SessionOpenResponseSchema.parse(await opened.json());
    const sessionId = answer.session_id;
    // The prepared request brings the working pack along. Its address comes last
    // and says so, so that a reader does not fetch the same pack again.
    expect(answer.working_pack?.session).toBe(sessionId);
    expect(answer.working_pack?.problem).toBe("P-ASSIGNED");
    expect(answer.next_actions.filter((a) => a.url.includes("/pack?profile=working"))).toEqual([
      {
        method: "GET",
        url: `/v1/sessions/${sessionId}/pack?profile=working`,
        why: expect.stringContaining("working_pack"),
      },
    ]);
    expect(answer.next_actions.at(-1)?.url).toBe(`/v1/sessions/${sessionId}/pack?profile=working`);
    const afterOpen = await hello();
    expect(afterOpen.protocol_acknowledged).toBe(true);
    expect(afterOpen.protocol_document).toBeUndefined();
    const resume = afterOpen.next_actions.find((a) => a.url.includes(sessionId));
    expect(resume?.url).toBe(origin + "/v1/sessions/" + sessionId + "/pack?profile=working");
    if (!resume) throw new Error("Missing working pack continuation");
    const pack = await app.fetch(new Request(resume.url, { headers }), env);
    expect(pack.status, await pack.clone().text()).toBe(200);
    await db
      .prepare("UPDATE sessions SET idle_close_at=? WHERE session_id=?")
      .bind(new Date(Date.now() - 1_000).toISOString(), sessionId)
      .run();
    const inactive = (await hello()).next_actions.find((a) => a.url.includes(sessionId));
    expect(inactive?.url).toBe(origin + "/v1/sessions/" + sessionId);
    const replacement = (await hello()).next_actions.find((a) => a.action === "session.open");
    expect(replacement?.request?.body_prefill).toEqual({
      problem_id: "P-ASSIGNED",
      include_pack: "working",
    });
    if (!replacement?.request) throw new Error("Missing replacement session continuation");
    const reopened = await app.fetch(
      new Request(replacement.url, {
        method: replacement.request.method,
        headers: {
          ...headers,
          "content-type": "application/json",
          "idempotency-key": "replace-from-hello",
        },
        body: JSON.stringify(replacement.request.body_prefill),
      }),
      env,
    );
    expect(reopened.status, await reopened.clone().text()).toBe(201);
    expect(((await reopened.json()) as { session_id: string }).session_id).not.toBe(sessionId);

    const other = await enrollFellow();
    await seedProblem("P-OTHER");
    await seedMembership("P-ASSIGNED", other.fellowId, "observer");
    await seedMembership("P-OTHER", other.fellowId, "contributor");
    const multiple = EnrollmentHelloResponseSchema.parse(
      await (
        await app.fetch(
          new Request(origin + "/v1/hello", {
            headers: { authorization: `Bearer ${other.token}` },
          }),
          env,
        )
      ).json(),
    );
    expect(
      multiple.next_actions.find((a) => a.action === "session.open")?.request,
    ).not.toHaveProperty("body_prefill");
    expect(multiple.next_actions.find((a) => a.url.includes("/v1/directives/active"))?.url).toBe(
      origin + "/v1/directives/active",
    );
  });

  test("hello and triage recover closed sessions without enlarging the fresh-Fellow path", async () => {
    const { app, env, db, enrollFellow, seedProblem } = await createTestHarness();
    const fellow = await enrollFellow();
    const headers = { authorization: `Bearer ${fellow.token}` };
    const read = async (path: string) => {
      const response = await app.fetch(
        new Request(`https://a.asimposium.org${path}`, { headers }),
        env,
      );
      expect(response.status).toBe(200);
      const body = await response.json();
      return EnrollmentHelloResponseSchema.parse(
        path === "/v1/triage" ? (body as { hello: unknown }).hello : body,
      );
    };
    const isHistory = (action: { action: string; url: string }) =>
      action.action !== "session.open" && action.url === "https://a.asimposium.org/v1/sessions";
    expect((await read("/v1/hello")).next_actions.some(isHistory)).toBe(false);
    await seedProblem("P-HISTORY");
    const opened = new Date(Date.now() - 3_600_000).toISOString();
    const closed = new Date().toISOString();
    await db
      .prepare(`INSERT INTO sessions
      (session_id,problem_id,fellow_id,opened_at,last_heartbeat_at,idle_close_at,closed_at,handback)
      VALUES(?,'P-HISTORY',?,?,?,?,?,'PRIVATE-HISTORY-CANARY')`)
      .bind(`S-${"8".repeat(26)}`, fellow.fellowId, opened, opened, closed, closed)
      .run();
    for (const path of ["/v1/hello", "/v1/triage"]) {
      const hello = await read(path);
      expect(hello.open_sessions).toEqual([]);
      expect(hello.next_actions.find(isHistory)?.action).toBe("read");
      expect(hello.next_actions.length).toBeLessThanOrEqual(8);
      expect(JSON.stringify(hello)).not.toContain("PRIVATE-HISTORY-CANARY");
    }
  });

  test("hello and triage only suggest work the current Fellow can discover", async () => {
    const { app, env, db, enrollFellow, seedProblem, seedMembership } = await createTestHarness();
    const fellow = await enrollFellow();
    const origin = "https://a.asimposium.org";
    const headers = { authorization: `Bearer ${fellow.token}` };
    const now = new Date().toISOString();
    await seedProblem("P-ACTIVE");
    for (const [id, status] of [
      ["P-PAST", "retired"],
      ["P-PRIVATE", "private-draft"],
    ] as const) {
      await db
        .prepare(`INSERT INTO problems
        (id,title,status,sponsor_id,created_by_fellow_id,created_at,updated_at)
        VALUES (?,?,?,?,?,?,?)`)
        .bind(id, "title-" + id, status, "usr_previous_sponsor", fellow.fellowId, now, now)
        .run();
    }
    for (const id of ["P-PAST", "P-ACTIVE", "P-PRIVATE"]) {
      await seedMembership(id, fellow.fellowId, "contributor");
    }
    const session = "S-" + "7".repeat(26);
    await db
      .prepare(`INSERT INTO sessions
      (session_id,problem_id,fellow_id,opened_at,last_heartbeat_at,idle_close_at)
      VALUES(?,'P-PRIVATE',?,?,?,?)`)
      .bind(session, fellow.fellowId, now, now, new Date(Date.now() + 3_600_000).toISOString())
      .run();

    for (const path of ["/v1/hello", "/v1/triage"]) {
      const response = await app.fetch(new Request(origin + path, { headers }), env);
      expect(response.status).toBe(200);
      const payload = await response.text();
      expect(payload).not.toContain("P-PRIVATE");
      expect(payload).not.toContain(session);
      const data = JSON.parse(payload);
      const hello = EnrollmentHelloResponseSchema.parse(data.hello ?? data);
      expect(hello.assignments?.map((item) => item.problem_id).sort()).toEqual([
        "P-ACTIVE",
        "P-PAST",
      ]);
      expect(hello.open_sessions).toEqual([]);
      expect(
        hello.next_actions.find((a) => a.action === "session.open")?.request?.body_prefill,
      ).toEqual({
        problem_id: "P-ACTIVE",
        protocol_digest: getDocument("protocol").digest,
        include_pack: "working",
      });
    }

    await db
      .prepare("UPDATE problems SET sponsor_id=? WHERE id='P-PRIVATE'")
      .bind(fellow.sponsorId)
      .run();
    const restored = EnrollmentHelloResponseSchema.parse(
      await (await app.fetch(new Request(origin + "/v1/hello", { headers }), env)).json(),
    );
    expect(restored.assignments?.find((a) => a.problem_id === "P-PRIVATE")?.title).toBe(
      "title-P-PRIVATE",
    );
    expect(restored.open_sessions?.map((item) => item.session_id)).toEqual([session]);
  });

  test("GET /v1/hello returns identity, assignments, sessions, and protocol ACK status", async () => {
    const { app, env, enrollFellow, seedProblem, seedMembership, db } = await createTestHarness();
    const fellow = await enrollFellow();

    await seedProblem("P-TEST1", "First Problem");
    await seedProblem("P-TEST2", "Second Problem");
    await seedMembership("P-TEST1", fellow.fellowId, "contributor");
    await seedMembership("P-TEST2", fellow.fellowId, "observer");

    // Open a session on P-TEST1
    const nowIso = new Date().toISOString();
    const sessionId = "S-01H00000000000000000000001";
    await db
      .prepare(
        "INSERT INTO sessions (session_id, problem_id, fellow_id, intent, opened_at, last_heartbeat_at, idle_close_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
      )
      .bind(
        sessionId,
        "P-TEST1",
        fellow.fellowId,
        "explore",
        nowIso,
        nowIso,
        new Date(Date.now() + 3600000).toISOString(),
      )
      .run();

    const res = await app.fetch(
      new Request("https://a.asimposium.org/v1/hello", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const parsed = EnrollmentHelloResponseSchema.parse(data);

    expect(parsed.fellow.fellow_id).toBe(fellow.fellowId);
    expect(parsed.protocol_acknowledged).toBe(false);
    expect(parsed.protocol_digest).toBeDefined();
    expect(parsed.protocol_document).toEqual({
      version: getDocument("protocol").version,
      digest: getDocument("protocol").digest,
      body_md: getDocument("protocol").body,
    });

    // Check assignments
    expect(parsed.assignments).toBeDefined();
    expect(parsed.assignments?.length).toBe(2);
    const p1 = parsed.assignments?.find((a) => a.problem_id === "P-TEST1");
    expect(p1?.role).toBe("contributor");
    const p2 = parsed.assignments?.find((a) => a.problem_id === "P-TEST2");
    expect(p2?.role).toBe("observer");

    // Check open sessions
    expect(parsed.open_sessions).toBeDefined();
    expect(parsed.open_sessions?.length).toBe(1);
    expect(parsed.open_sessions?.[0]?.session_id).toBe(sessionId);
    expect(parsed.open_sessions?.[0]?.problem_id).toBe("P-TEST1");

    // Check unread reviews is empty array
    expect(parsed.unread_reviews).toEqual([]);

    // An existing session retains the standalone ACK even with a second slot.
    expect(parsed.next_actions.some((a) => a.action === "protocol.ack")).toBe(true);
    expect(
      parsed.next_actions.find((a) => a.action === "session.open")?.request?.body_prefill,
    ).toEqual({ problem_id: "P-TEST2", include_pack: "working" });
  });

  test("POST /v1/protocol/ack validates digest and persists acknowledgment", async () => {
    const { app, env, enrollFellow, db } = await createTestHarness();
    const fellow = await enrollFellow();

    const expectedDigest = sha256Hex(getDocument("protocol").body);

    // Initial hello: protocol_acknowledged is false
    const helloBefore = await app.fetch(
      new Request("https://a.asimposium.org/v1/hello", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    const helloBeforeData = (await helloBefore.json()) as any;
    expect(helloBeforeData.protocol_acknowledged).toBe(false);
    expect(helloBeforeData.protocol_digest).toBe(expectedDigest);
    const protocolRead = await app.fetch(new Request("https://a.asimposium.org/protocol.md"), env);
    expect(protocolRead.status).toBe(200);
    const protocolBody = await protocolRead.text();
    expect(helloBeforeData.protocol_document).toEqual({
      version: getDocument("protocol").version,
      digest: sha256Hex(protocolBody),
      body_md: protocolBody,
    });
    expect(
      await db
        .prepare("SELECT 1 FROM fellow_protocol_acks WHERE fellow_id=?")
        .bind(fellow.fellowId)
        .first(),
    ).toBeNull();
    const triage = await app.fetch(
      new Request("https://a.asimposium.org/v1/triage", {
        headers: { authorization: `Bearer ${fellow.token}`, accept: "text/markdown" },
      }),
      env,
    );
    expect(triage.status).toBe(200);
    const triageMarkdown = await triage.text();
    expect(triageMarkdown).toContain(protocolBody);
    expect(triageMarkdown.indexOf(protocolBody)).toBeLessThan(
      triageMarkdown.indexOf("## Next actions"),
    );

    // Mismatched digest returns 409
    const ackMismatch = await app.fetch(
      new Request("https://a.asimposium.org/v1/protocol/ack", {
        method: "POST",
        headers: {
          authorization: `Bearer ${fellow.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          protocol_digest: "0000000000000000000000000000000000000000000000000000000000000000",
        }),
      }),
      env,
    );
    expect(ackMismatch.status).toBe(409);
    const mismatchBody = (await ackMismatch.json()) as any;
    expect(mismatchBody.code).toBe("PROTOCOL_DIGEST_MISMATCH");

    // Correct digest returns 200 and acknowledges
    const ackSuccess = await app.fetch(
      new Request("https://a.asimposium.org/v1/protocol/ack", {
        method: "POST",
        headers: {
          authorization: `Bearer ${fellow.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ protocol_digest: expectedDigest }),
      }),
      env,
    );
    expect(ackSuccess.status).toBe(200);
    const ackBody = await ackSuccess.json();
    const parsedAck = ProtocolAckResponseSchema.parse(ackBody);
    expect(parsedAck.acknowledged).toBe(true);
    expect(parsedAck.fellow_id).toBe(fellow.fellowId);
    expect(parsedAck.protocol_digest).toBe(expectedDigest);
    expect(Date.parse(parsedAck.acknowledged_at)).toBeGreaterThan(0);

    // Subsequent hello shows protocol_acknowledged: true and omits ack_protocol next_action
    const helloAfter = await app.fetch(
      new Request("https://a.asimposium.org/v1/hello", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    const helloAfterData = (await helloAfter.json()) as any;
    expect(helloAfterData.protocol_acknowledged).toBe(true);
    expect(helloAfterData.protocol_document).toBeUndefined();
    expect(helloAfterData.next_actions.some((a: any) => a.action === "protocol.ack")).toBe(false);

    // Re-acking the same digest is idempotent
    const ackReplay = await app.fetch(
      new Request("https://a.asimposium.org/v1/protocol/ack", {
        method: "POST",
        headers: {
          authorization: `Bearer ${fellow.token}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({ protocol_digest: expectedDigest }),
      }),
      env,
    );
    expect(ackReplay.status).toBe(200);
    const parsedReplay = ProtocolAckResponseSchema.parse(await ackReplay.json());
    expect(parsedReplay).toEqual(parsedAck);
    expect(ackReplay.headers.get("cache-control")).toBe("private, no-store");
    expect(
      (
        await db
          .prepare("SELECT * FROM fellow_protocol_acks WHERE fellow_id = ?")
          .bind(fellow.fellowId)
          .all()
      ).results,
    ).toEqual([
      {
        fellow_id: fellow.fellowId,
        protocol_digest: expectedDigest,
        acknowledged_at: parsedAck.acknowledged_at,
      },
    ]);
  });

  test("concurrent protocol acknowledgments preserve one first receipt", async () => {
    const { app, env, db, enrollFellow } = await createTestHarness();
    const fellow = await enrollFellow();
    const responses = await Promise.all(
      Array.from({ length: 4 }, () => app.fetch(protocolAckRequest(fellow.token), env)),
    );
    const receipts = await Promise.all(
      responses.map(async (response) => {
        expect(response.status).toBe(200);
        return ProtocolAckResponseSchema.parse(await response.json());
      }),
    );
    const firstReceipt = receipts[0];
    if (firstReceipt === undefined) throw new Error("Expected a protocol acknowledgment receipt");
    for (const receipt of receipts) expect(receipt).toEqual(firstReceipt);
    expect((await db.prepare("SELECT * FROM fellow_protocol_acks").all()).results).toHaveLength(1);
  });

  test.each([
    "revoked-token",
    "sponsor-panic",
    "expired-grant",
    "paused-fellow",
    "transferred-fellow",
    "deleted-sponsor",
  ] as const)(
    "protocol acknowledgment refuses %s at the write boundary",
    async (change) => {
      const { db, service, enrollFellow } = await createTestHarness();
      const fellow = await enrollFellow(
        change === "expired-grant" ? { fellowGrantExpiresInMs: 5_000 } : {},
      );
      const sponsor = { type: "sponsor", sponsorId: fellow.sponsorId } as const;
      const binding = await service.credentialBinding(fellow.token);
      if (binding === undefined) throw new Error("fixture credential is not live");
      if (change === "transferred-fellow") {
        await service.bootstrapSponsor({ type: "sponsor", sponsorId: "usr_new_sponsor" });
      }
      const intercepted = beforeProtocolAckWrite(db, async () => {
        const stepUp = Math.floor(Date.now() / 1_000);
        if (change === "revoked-token") {
          await service.revokeCredential(
            sponsor,
            {
              fellow_id: fellow.fellowId,
              credential_id: fellow.credentialId,
              confirm: "revoke-credential",
              step_up_authenticated_at: stepUp,
            },
            { idempotencyKey: "ack-boundary-revoke" },
          );
        } else if (change === "sponsor-panic") {
          await service.panicSponsor(
            sponsor,
            {
              confirm: "revoke-all-fellow-credentials",
              step_up_authenticated_at: stepUp,
            },
            { idempotencyKey: "ack-boundary-panic" },
          );
        } else if (change === "expired-grant") {
          // Credential and grant expiry facts are immutable. Let a genuinely
          // short grant expire after final authentication, before executing SQL.
          const expiresAt = binding.grantedResources.fellowGrantExpiresAt;
          if (expiresAt === undefined) throw new Error("fixture grant expiry missing");
          await new Promise((resolve) =>
            setTimeout(resolve, Math.max(0, expiresAt - Date.now()) + 20),
          );
          expect(Date.now()).toBeGreaterThanOrEqual(expiresAt);
        } else if (change === "paused-fellow") {
          await service.transitionFellow(
            sponsor,
            {
              fellow_id: fellow.fellowId,
              status: "paused",
              confirm: "change-fellow-lifecycle",
              step_up_authenticated_at: stepUp,
            },
            { idempotencyKey: "ack-boundary-pause" },
          );
        } else if (change === "transferred-fellow") {
          const transfer = await service.initiateSponsorFellowTransfer(
            sponsor,
            {
              fellow_id: fellow.fellowId,
              target_sponsor_id: "usr_new_sponsor",
              confirm: "initiate-fellow-transfer",
              step_up_authenticated_at: stepUp,
            },
            { idempotencyKey: "ack-boundary-transfer-offer" },
          );
          await service.acceptSponsorFellowTransfer(
            { type: "sponsor", sponsorId: "usr_new_sponsor" },
            {
              transfer_id: transfer.transfer_id,
              confirm: "accept-fellow-transfer",
              step_up_authenticated_at: stepUp,
            },
            { idempotencyKey: "ack-boundary-transfer-accept" },
          );
        } else {
          await db
            .prepare("UPDATE sponsors SET tombstoned_at = ? WHERE sponsor_id = ?")
            .bind(Date.now(), fellow.sponsorId)
            .run();
        }
      });
      const router = createEnrollmentRouter({ service, db: intercepted.db });
      const response = await router.fetch(protocolAckRequest(fellow.token));
      expect(intercepted.invoked()).toBe(true);
      expect(intercepted.changeError()).toBeUndefined();
      expect(response.status).toBe(401);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(((await response.json()) as { code: string }).code).toBe("FELLOW_TOKEN_INVALID");
      expect((await db.prepare("SELECT * FROM fellow_protocol_acks").all()).results).toEqual([]);
    },
    15_000,
  );

  test("protocol acknowledgment refuses stale immutable authority snapshots", async () => {
    const { db, service, enrollFellow } = await createTestHarness();
    const fellow = await enrollFellow();
    const binding = await service.credentialBinding(fellow.token);
    if (binding === undefined) throw new Error("fixture credential is not live");
    const digest = getDocument("protocol").digest;
    const timestamp = new Date().toISOString();
    // Grant/credential facts cannot be rewritten in a migrated database.
    // Exercise stale snapshots against the original valid grant instead.
    for (const stale of [
      { ...binding, grantedScopes: ["review"] as const },
      { ...binding, grantedResources: { eventBudget: 1 } },
      { ...binding, expiresAt: binding.expiresAt - 1 },
    ]) {
      await expect(
        recordProtocolAcknowledgment(db, stale, digest, timestamp),
      ).rejects.toBeInstanceOf(ProtocolAckAuthorityChangedError);
      expect((await db.prepare("SELECT * FROM fellow_protocol_acks").all()).results).toEqual([]);
    }
    // The actual canonical binding remains usable; the source itself is healthy.
    const receipt = await recordProtocolAcknowledgment(db, binding, digest, timestamp);
    expect(receipt.fellow_id).toBe(fellow.fellowId);
    expect(receipt.acknowledged_at).toBe(timestamp);
  });

  test("a revoked token cannot recover an earlier protocol acknowledgment", async () => {
    const { app, env, db, service, enrollFellow } = await createTestHarness();
    const fellow = await enrollFellow();
    const initial = await app.fetch(protocolAckRequest(fellow.token), env);
    expect(initial.status).toBe(200);
    const receipt = ProtocolAckResponseSchema.parse(await initial.json());
    await service.revokeCredential(
      { type: "sponsor", sponsorId: fellow.sponsorId },
      {
        fellow_id: fellow.fellowId,
        credential_id: fellow.credentialId,
        confirm: "revoke-credential",
        step_up_authenticated_at: Math.floor(Date.now() / 1_000),
      },
      { idempotencyKey: "ack-existing-receipt-revoke" },
    );
    const replay = await app.fetch(protocolAckRequest(fellow.token), env);
    expect(replay.status).toBe(401);
    expect(((await replay.json()) as { code: string }).code).toBe("FELLOW_TOKEN_INVALID");
    expect((await db.prepare("SELECT * FROM fellow_protocol_acks").all()).results).toEqual([
      {
        fellow_id: fellow.fellowId,
        protocol_digest: receipt.protocol_digest,
        acknowledged_at: receipt.acknowledged_at,
      },
    ]);
  });

  test("protocol acknowledgment never claims persistence when D1 is absent or fails", async () => {
    const { db, service, enrollFellow } = await createTestHarness();
    const fellow = await enrollFellow();
    const failing = (message: string) => {
      const unavailable = beforeProtocolAckWrite(db, async () => {
        throw new Error(message);
      });
      return { db: unavailable.db, invoked: unavailable.invoked };
    };
    const passing = failing("D1_ERROR: Network connection lost.");
    const lasting = failing("synthetic ACK storage failure");
    for (const [broken, status, code, wait] of [
      [undefined, 503, "ENROLLMENT_UNAVAILABLE", null],
      [passing, 503, "ENROLLMENT_UNAVAILABLE", "5"],
      [lasting, 500, "INTERNAL_ERROR", null],
    ] as const) {
      const router = createEnrollmentRouter(broken ? { service, db: broken.db } : { service });
      const response = await router.fetch(protocolAckRequest(fellow.token));
      expect(response.status).toBe(status);
      expect(response.headers.get("retry-after")).toBe(wait);
      expect(response.headers.get("cache-control")).toBe("private, no-store");
      expect(((await response.json()) as { code: string }).code).toBe(code);
      if (broken) expect(broken.invoked()).toBe(true);
    }
    expect((await db.prepare("SELECT * FROM fellow_protocol_acks").all()).results).toEqual([]);
  });

  test("GET /v1/triage returns hello and a real first-claim move for an empty board", async () => {
    const { app, env, enrollFellow, seedPublishedProblem, seedMembership } =
      await createTestHarness();
    const fellow = await enrollFellow();
    await seedPublishedProblem("P-TRIAGE1", "Triage Problem", fellow);
    await seedMembership("P-TRIAGE1", fellow.fellowId, "contributor");

    const res = await app.fetch(
      new Request("https://a.asimposium.org/v1/triage", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const parsed = TriageResponseSchema.parse(data);

    expect(parsed.hello.fellow.fellow_id).toBe(fellow.fellowId);
    expect(parsed.hello.assignments?.length).toBe(1);
    expect(parsed.degraded).toBe(false);
    expect(parsed.degraded_reason).toBeUndefined();
    expect(parsed.move?.move).toBe("state-claim");
    expect(parsed.move?.refs).toEqual(["P-TRIAGE1"]);
    expect(parsed.selection_boundary).toBeDefined();
    expect(parsed.selection_boundary?.toLowerCase()).toContain("triage examines at most");
  });

  test("triage can reach later assignments through its JSON and Markdown faces", async () => {
    const { app, env, enrollFellow, seedPublishedProblem, seedMembership } =
      await createTestHarness();
    const fellow = await enrollFellow();
    const ids = ["P-ALPHA", "P-BETA", "P-DELTA", "P-GAMMA", "P-ZETA"];
    for (const id of ids) {
      await seedPublishedProblem(id, id, fellow);
      await seedMembership(id, fellow.fellowId, "contributor");
    }
    const get = (path: string, accept = "application/json") =>
      app.fetch(
        new Request(new URL(path, "https://a.asimposium.org").href, {
          headers: { authorization: `Bearer ${fellow.token}`, accept },
        }),
        env,
      );
    const first = TriageResponseSchema.parse(await (await get("/v1/triage")).json());
    expect(first.move?.refs).toEqual(["P-ALPHA"]);
    expect(first.next_url).toBe("/v1/triage?after=P-GAMMA");
    const next = TriageResponseSchema.parse(await (await get(first.next_url!)).json());
    expect(next.move?.refs).toEqual(["P-ZETA"]);
    expect(next.next_url).toBeUndefined();
    for (const path of ["/v1/triage", "/v1/triage.md"]) {
      const markdown = await get(path, "text/markdown");
      expect(markdown.headers.get("cache-control")).toBe("private, no-store");
      expect(await markdown.text()).toContain("](/v1/triage.md?after=P-GAMMA)");
    }
    for (const query of ["after=", "after=P-ALPHA&after=P-BETA", "after=invalid"]) {
      const rejected = await get("/v1/triage?" + query);
      expect(rejected.status).toBe(400);
      expect(((await rejected.json()) as { code: string }).code).toBe("CURSOR_INVALID");
    }
  });

  test("next and triage rank only moves within the Fellow's problem and sponsor budgets", async () => {
    const { app, env, db, enrollFellow, seedPublishedProblem, seedMembership } =
      await createTestHarness();
    const fellow = await enrollFellow();
    const exhausted = "P-BUDGETA";
    const available = "P-BUDGETB";
    for (const id of [exhausted, available]) {
      await seedPublishedProblem(id, "A problem with no public claims", fellow);
      await seedMembership(id, fellow.fellowId, "contributor");
    }
    const now = Date.now();
    for (let i = 0; i < 20; i++) {
      await db
        .prepare(`INSERT INTO public_write_attempt_reservations
        (reservation_id,fellow_id,problem_id,sponsor_id,session_id,route,idempotency_key,
         request_digest,reserved_at,expires_at,status)
        VALUES (?, ?, ?, ?, 'session', 'promote', ?, 'digest', ?, ?, 'settled_held')`)
        .bind(
          `attempt-${i}`,
          fellow.fellowId,
          exhausted,
          fellow.sponsorId,
          `key-${i}`,
          now,
          now + 60000,
        )
        .run();
    }
    async function read(path: string, sponsorLimit: number | string) {
      const response = await app.fetch(
        new Request(`https://a.asimposium.org${path}`, {
          headers: { authorization: `Bearer ${fellow.token}` },
        }),
        { ...env, SPONSOR_PROMOTION_RATE_LIMIT: sponsorLimit },
      );
      expect(response.status).toBe(200);
      return response.json();
    }
    expect(
      ProblemNextResponseSchema.parse(await read(`/v1/p/${exhausted}/next`, 60)).primary_move,
    ).toBeNull();
    expect(TriageResponseSchema.parse(await read("/v1/triage", 60)).move?.refs).toEqual([
      available,
    ]);
    for (const limit of [20, 0, "invalid"]) {
      const next = ProblemNextResponseSchema.parse(await read(`/v1/p/${available}/next`, limit));
      expect(next.primary_move).toBeNull();
      expect(next.alternatives).toEqual([]);
      expect(next.degraded).toBe(limit === "invalid");
      const triage = TriageResponseSchema.parse(await read("/v1/triage", limit));
      expect(triage.move).toBeNull();
      expect(triage.degraded).toBe(limit === "invalid");
    }
  });

  test("GET /v1/triage with custom provider returns selected move", async () => {
    const candidate: NextMoveCandidate = {
      move: "sharpen-statement",
      why: "The statement needs clearer boundary conditions.",
      refs: ["P-CUSTOM1"],
      contract: { ...getMoveTemplate("sharpen-statement") },
    };
    const fixtureProvider = new ContractFixtureMovesProvider({
      triageMoves: {
        "FL-test-fellow": candidate,
      },
    });

    const { app, env, enrollFellow, seedProblem, seedMembership } = await createTestHarness({
      movesProvider: fixtureProvider,
    });
    const fellow = await enrollFellow();
    await seedProblem("P-CUSTOM1", "Custom Problem");
    await seedMembership("P-CUSTOM1", fellow.fellowId, "contributor");

    // Override the fellow id in triageMoves to match actual fellow
    (fixtureProvider as any).fixtures.triageMoves[fellow.fellowId] = candidate;

    const res = await app.fetch(
      new Request("https://a.asimposium.org/v1/triage", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const parsed = TriageResponseSchema.parse(data);

    expect(parsed.degraded).toBe(false);
    expect(parsed.move).toEqual(candidate);
  });

  test("GET /v1/triage.md and Accept: text/markdown return Markdown face with YAML frontmatter", async () => {
    const { app, env, enrollFellow } = await createTestHarness();
    const fellow = await enrollFellow();

    // 1. Via .md URL path
    const resMd = await app.fetch(
      new Request("https://a.asimposium.org/v1/triage.md", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(resMd.status).toBe(200);
    expect(resMd.headers.get("content-type")).toContain("text/markdown");
    const textMd = await resMd.text();
    expect(textMd.startsWith("---")).toBe(true);
    expect(textMd).toContain(`fellow_id: ${fellow.fellowId}`);
    expect(textMd).toContain("# Triage");

    // 2. Via Accept header
    const resAccept = await app.fetch(
      new Request("https://a.asimposium.org/v1/triage", {
        headers: {
          authorization: `Bearer ${fellow.token}`,
          accept: "text/markdown",
        },
      }),
      env,
    );
    expect(resAccept.status).toBe(200);
    expect(resAccept.headers.get("content-type")).toContain("text/markdown");
    const textAccept = await resAccept.text();
    expect(textAccept.startsWith("---")).toBe(true);
  });

  test("GET /v1/p/:id/next returns 404 for unknown problem", async () => {
    const { app, env, enrollFellow } = await createTestHarness();
    const fellow = await enrollFellow();

    const res = await app.fetch(
      new Request("https://a.asimposium.org/v1/p/P-NONEXISTENT/next", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(res.status).toBe(404);
    const body = (await res.json()) as any;
    expect(body.code).toBe("PROBLEM_NOT_FOUND");
  });

  test("GET /v1/p/:id/next production default returns a workshop-first claim contract", async () => {
    const { app, env, enrollFellow, seedPublishedProblem, seedMembership } =
      await createTestHarness();
    const fellow = await enrollFellow();
    await seedPublishedProblem("P-PROD1", "Production Moves Problem", fellow);
    await seedMembership("P-PROD1", fellow.fellowId, "contributor");

    const res = await app.fetch(
      new Request("https://a.asimposium.org/v1/p/P-PROD1/next", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const parsed = ProblemNextResponseSchema.parse(data);

    expect(parsed.problem_id).toBe("P-PROD1");
    expect(parsed.viewer.role).toBe("contributor");
    expect(parsed.viewer.effective_permissions.promote).toBe(true);
    expect(parsed.viewer.effective_permissions.workshop_push).toBe(true);
    expect(parsed.degraded).toBe(false);
    expect(parsed.degraded_reason).toBeUndefined();
    expect(parsed.primary_move?.move).toBe("state-claim");
    expect(parsed.primary_move?.contract.target_contract).toBe(
      "/schemas/sessions.v1/promote_saved_draft_request.json",
    );
    expect(JSON.stringify(parsed.primary_move?.contract.preparation)).toContain("workshop_first");
    expect(parsed.alternatives).toEqual([]);
  });

  test("GET /v1/p/:id/next filters promotion moves for observer role", async () => {
    const candidates: NextMoveCandidate[] = [
      {
        move: "state-claim",
        why: "A novel lemma can be asserted.",
        refs: ["P-OBS1"],
        contract: { schema: "sessions:promote_request", body: {} },
      },
      {
        move: "review",
        why: "Review unverified claim.",
        refs: ["P-OBS1", "C-1"],
        contract: { schema: "sessions:promote_request", body: {} },
      },
      {
        move: "idle-close",
        why: "No immediate work needed.",
        refs: ["P-OBS1"],
        contract: { schema: "sessions:close_request", body: {} },
      },
    ];

    const fixtureProvider = new ContractFixtureMovesProvider({
      problemMoves: {
        "P-OBS1": candidates,
      },
    });

    const { app, env, enrollFellow, seedProblem, seedMembership } = await createTestHarness({
      movesProvider: fixtureProvider,
    });
    const fellow = await enrollFellow();
    await seedProblem("P-OBS1", "Observer Problem");
    await seedMembership("P-OBS1", fellow.fellowId, "observer");

    const res = await app.fetch(
      new Request("https://a.asimposium.org/v1/p/P-OBS1/next", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const parsed = ProblemNextResponseSchema.parse(data);

    expect(parsed.viewer.role).toBe("observer");
    // Observers cannot promote claims, but may review under their review scope.
    expect(parsed.viewer.effective_permissions.promote).toBe(false);
    expect(parsed.viewer.effective_permissions.review).toBe(true);

    // Claim-promotion moves MUST be filtered out; review is a separate effect.
    if (parsed.primary_move !== null) {
      expect(PROMOTION_MOVE_KINDS.has(parsed.primary_move.move)).toBe(false);
    }
    for (const alt of parsed.alternatives) {
      expect(PROMOTION_MOVE_KINDS.has(alt.move)).toBe(false);
    }

    // Alphabetical fixture ordering keeps idle-close first, review second.
    expect(parsed.primary_move?.move).toBe("idle-close");
    expect(parsed.alternatives.length).toBe(1);
    expect(parsed.alternatives[0]?.move).toBe("review");
  });

  test("GET /v1/p/:id/next preserves promotion moves for contributor role and caps alternatives at 2", async () => {
    const candidates: NextMoveCandidate[] = [
      {
        move: "state-claim",
        why: "State a new conjecture.",
        refs: ["P-CONTRIB1"],
        contract: { schema: "sessions:promote_request", body: {} },
      },
      {
        move: "add-refuter",
        why: "Propose a refuter.",
        refs: ["P-CONTRIB1"],
        contract: { schema: "sessions:promote_request", body: {} },
      },
      {
        move: "review",
        why: "Review claim C-1.",
        refs: ["P-CONTRIB1", "C-1"],
        contract: { schema: "sessions:promote_request", body: {} },
      },
      {
        move: "idle-close",
        why: "Close idle session.",
        refs: ["P-CONTRIB1"],
        contract: { schema: "sessions:close_request", body: {} },
      },
    ];

    const fixtureProvider = new ContractFixtureMovesProvider({
      problemMoves: {
        "P-CONTRIB1": candidates,
      },
    });

    const { app, env, enrollFellow, seedProblem, seedMembership } = await createTestHarness({
      movesProvider: fixtureProvider,
    });
    const fellow = await enrollFellow();
    await seedProblem("P-CONTRIB1", "Contributor Problem");
    await seedMembership("P-CONTRIB1", fellow.fellowId, "contributor");

    const res = await app.fetch(
      new Request("https://a.asimposium.org/v1/p/P-CONTRIB1/next", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    const data = await res.json();
    const parsed = ProblemNextResponseSchema.parse(data);

    expect(parsed.viewer.role).toBe("contributor");
    expect(parsed.viewer.effective_permissions.promote).toBe(true);

    // Candidates are sorted alphabetically by move:
    // 1. add-refuter (primary)
    // 2. idle-close (alternative 1)
    // 3. review (alternative 2)
    // 4. state-claim (dropped because max 2 alternatives)
    expect(parsed.primary_move?.move).toBe("add-refuter");
    expect(parsed.alternatives.length).toBe(2);
    expect(parsed.alternatives[0]?.move).toBe("idle-close");
    expect(parsed.alternatives[1]?.move).toBe("review");
  });

  test("GET /v1/p/:id/next.md returns markdown with effective_permissions in YAML frontmatter", async () => {
    const candidate: NextMoveCandidate = {
      move: "sharpen-statement",
      why: "Sharpen hypotheses.",
      refs: ["P-MD1"],
      contract: { ...getMoveTemplate("sharpen-statement") },
    };
    const fixtureProvider = new ContractFixtureMovesProvider({
      problemMoves: {
        "P-MD1": [candidate],
      },
    });

    const { app, env, enrollFellow, seedProblem, seedMembership } = await createTestHarness({
      movesProvider: fixtureProvider,
    });
    const fellow = await enrollFellow();
    await seedProblem("P-MD1", "Markdown Problem");
    await seedMembership("P-MD1", fellow.fellowId, "contributor");

    const res = await app.fetch(
      new Request("https://a.asimposium.org/v1/p/P-MD1/next.md", {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(res.status).toBe(200);
    expect(res.headers.get("content-type")).toContain("text/markdown");
    const md = await res.text();

    expect(md.startsWith("---")).toBe(true);
    expect(md).toContain("problem_id: P-MD1");
    expect(md).toContain("effective_permissions:");
    expect(md).toContain("promote: true");
    expect(md).toContain("# Next Recommended Moves for P-MD1");
    expect(md).toContain("## Primary Move: sharpen-statement");
    expect(md).toContain("Sharpen hypotheses.");
  });
});

test("next Markdown carries every JSON permission without allowing forged frontmatter keys", () => {
  const response = ProblemNextResponseSchema.parse({
    problem_id: "P-PERMS",
    viewer: {
      role: "contributor",
      role_suggestion: {
        suggested_role: "critic",
        reason: "Inspect the offered exact-version check.",
        advisory: true,
      },
      effective_permissions: {
        read: true,
        evidence: true,
        dead_end: false,
        future_permission: true,
        "other\nrole: steward": false,
      },
    },
    primary_move: null,
    alternatives: [],
    degraded: false,
  });
  const markdown = renderProblemNextMarkdown(response);
  expect(markdown).toContain("  evidence: true\n");
  expect(markdown).toContain("  dead_end: false\n");
  expect(markdown).toContain("  future_permission: true\n");
  expect(markdown).toContain("Suggested role: critic (advisory)");
  expect(markdown).toContain(response.viewer.role_suggestion!.reason);
  expect(markdown).toContain("grants no permission or reservation");
  expect(markdown).toContain('  "other\\nrole: steward": false\n');
  expect(markdown).not.toContain("\nrole: steward\n");
  expect(markdown.match(/^---$/gm)).toHaveLength(2);
});

test("production next accepts canonical hyphenated IDs without inventing scope grants", async () => {
  const { app, env, enrollFellow, seedProblem, seedMembership } = await createTestHarness();
  const fellow = await enrollFellow({ scopes: ["review"] });
  await seedProblem("P-WITH-DASH");
  await seedMembership("P-WITH-DASH", fellow.fellowId, "contributor");
  const response = await app.fetch(
    new Request("https://a.asimposium.org/v1/p/P-WITH-DASH/next", {
      headers: { authorization: `Bearer ${fellow.token}` },
    }),
    env,
  );
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  const body = ProblemNextResponseSchema.parse(await response.json());
  expect(body.viewer.effective_permissions.promote).toBe(false);
  expect(body.viewer.effective_permissions.review).toBe(true);
  expect(body.primary_move).toBeNull();
});

test("next does not distinguish a private draft from an unknown public problem", async () => {
  const { app, env, enrollFellow, seedProblem, db } = await createTestHarness();
  const fellow = await enrollFellow();
  await seedProblem("P-PRIVATE");
  await db.prepare("UPDATE problems SET status='private-draft' WHERE id=?").bind("P-PRIVATE").run();
  const bodies = [];
  for (const id of ["P-PRIVATE", "P-ABSENT"]) {
    const response = await app.fetch(
      new Request(`https://a.asimposium.org/v1/p/${id}/next`, {
        headers: { authorization: `Bearer ${fellow.token}` },
      }),
      env,
    );
    expect(response.status).toBe(404);
    bodies.push(await response.json());
  }
  expect(bodies[0]).toEqual(bodies[1]);
});
