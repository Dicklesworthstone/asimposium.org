import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import type { D1Database, DurableObjectState } from "@cloudflare/workers-types";
import { inspectOutboxDb } from "../../../../scripts/ops-outbox-reconcile.ts";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import {
  canonicalJson,
  claimCreationProjection,
  ensureProblem,
  type KraterWriteInput,
  redactEventContent,
  sha256Hex,
  writeClaim,
  writeClaimRevision,
  writeLedgerBatch,
} from "../../src/krater/krater.ts";
import {
  cosineSimilarity,
  OUTBOX_LAUNCH_KINDS,
  type OutboxJobKind,
  outboxDedupeKey,
} from "../../src/krater/outbox-consumers.ts";
import { KraterOutboxDrainer, validateOutboxRow } from "../../src/krater/outbox-do.ts";
import { selectCollapseDuplicateMove } from "../../src/mega-commands/duplicate-moves.ts";
import { migratedSqlite, migratedSqliteD1 } from "../support/migrated-sqlite.ts";

/** Test-only helper replacing the removed standalone non-transactional export. */
async function enqueueOutboxJob(
  db: D1Database,
  input: {
    readonly eventId: string;
    readonly problemId: string;
    readonly kind: OutboxJobKind;
    readonly payloadSha256: string;
    readonly createdAt?: string;
  },
): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO outbox (event_id, problem_id, kind, dedupe_key, payload_sha256, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .bind(
      input.eventId,
      input.problemId,
      input.kind,
      outboxDedupeKey(input.kind, input.eventId),
      input.payloadSha256,
      input.createdAt ?? new Date().toISOString(),
    )
    .run();
}

function localD1(
  sqlite: ReturnType<typeof migratedSqlite>,
  afterRead?: (query: string) => void,
): D1Database {
  const prepare = (query: string) => {
    const bound = (...values: (string | number | null)[]) => ({
      async all<T>() {
        const results = sqlite.prepare(query).all(...values) as T[];
        afterRead?.(query);
        return { success: true as const, results };
      },
      async first<T>() {
        const row = sqlite.prepare(query).get(...values);
        return (row ?? null) as T | null;
      },
      async run() {
        const res = sqlite.prepare(query).run(...values);
        return { success: true as const, results: [], meta: { changes: res.changes } };
      },
    });
    return { bind: bound, ...bound() };
  };
  return {
    prepare,
    async batch(stmts: readonly { run(): Promise<unknown> }[]) {
      const out = [];
      for (const s of stmts) out.push(await s.run());
      return out;
    },
  } as unknown as D1Database;
}

function fakeDoState(): DurableObjectState {
  const map = new Map<string, unknown>();
  let alarm: number | null = null;
  const storage = {
    async get<T>(key: string) {
      return map.get(key) as T | undefined;
    },
    async put(keyOrEntries: string | Record<string, unknown>, value?: unknown) {
      if (typeof keyOrEntries === "string") map.set(keyOrEntries, value);
      else for (const [k, v] of Object.entries(keyOrEntries)) map.set(k, v);
    },
    async delete(key: string) {
      return map.delete(key);
    },
    async list<T>(opts?: { prefix?: string; startAfter?: string; limit?: number }) {
      const out = new Map<string, T>();
      const keys = [...map.keys()]
        .filter(
          (k) =>
            (!opts?.prefix || k.startsWith(opts.prefix)) &&
            (!opts?.startAfter || k > opts.startAfter),
        )
        .sort()
        .slice(0, opts?.limit ?? 100);
      for (const k of keys) out.set(k, map.get(k) as T);
      return out;
    },
    async getAlarm() {
      return alarm;
    },
    async setAlarm(at: number) {
      alarm = at;
    },
    async deleteAlarm() {
      alarm = null;
    },
  };
  return {
    storage,
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
  } as unknown as DurableObjectState;
}

function seedPublicClaim(
  sqlite: ReturnType<typeof migratedSqlite>,
  opts: {
    problemId: string;
    claimId: string;
    eventId: string;
    seq: number;
    version?: number;
    statement: string;
    falsifier?: string;
    problemStatus?: string;
  },
) {
  const version = opts.version ?? 1;
  const ts = new Date(Date.UTC(2026, 8, 10, 0, 0, opts.seq)).toISOString();
  const payload = JSON.stringify({
    claim_id: opts.claimId,
    ...(version > 1 ? { base_version: version - 1 } : {}),
    kind: "conjecture",
    statement: opts.statement,
    falsifier: opts.falsifier ?? "A finite counterexample.",
    dependency_pins: [],
    scientific_provenance: {
      model_family_self_declared: "test",
      method: { category: "deductive", procedure: "Direct check.", evidence: [] },
    },
  });
  const sha = createHash("sha256").update(payload).digest("hex");
  const contentDigest = `sha256:${createHash("sha256")
    .update(
      JSON.stringify({
        falsifier: opts.falsifier ?? "A finite counterexample.",
        kind: "conjecture",
        statement: opts.statement,
      }),
    )
    .digest("hex")}`;
  sqlite.run(
    `INSERT OR IGNORE INTO problems (id, title, status, public_seq, chain_version, chain_digest, created_at, updated_at)
     VALUES (?, 'Test Problem', ?, ?, 2, 'sha256:chain', ?, ?)`,
    [opts.problemId, opts.problemStatus ?? "active", opts.seq, ts, ts],
  );
  sqlite.run(
    `INSERT OR IGNORE INTO krater_integrity_backfill (problem_id, state, legacy_event_count, completed_at, chain_version)
     VALUES (?, 'complete', 0, ?, 2)`,
    [opts.problemId, ts],
  );
  sqlite.run(
    "UPDATE problems SET public_seq = MAX(public_seq, ?), chain_version = 2, chain_digest = 'sha256:chain', updated_at = ? WHERE id = ?",
    [opts.seq, ts, opts.problemId],
  );
  sqlite.run(
    `INSERT INTO events (id, problem_id, seq, type, object_kind, object_id, object_version, payload_sha256, row_digest, chain_digest, created_at, actor_fellow_id, actor_sponsor_id, actor_session_id, model_string_self_declared, harness)
     VALUES (?, ?, ?, ?, 'claim', ?, ?, ?, 'sha256:row', 'sha256:chain', ?, 'F-CN2N', 'usr_cn2n', 'S-CN2N', 'm', 'h')`,
    [
      opts.eventId,
      opts.problemId,
      opts.seq,
      version === 1 ? "claim.created" : "claim.revised",
      opts.claimId,
      version,
      sha,
      ts,
    ],
  );
  sqlite.run(
    "INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)",
    [opts.eventId, sha, payload],
  );
  sqlite.run(
    `INSERT INTO claims (id, problem_id, statement, payload_sha256, source_seq, created_at)
     VALUES (?, ?, ?, ?, ?, ?)
     ON CONFLICT(problem_id, id) DO UPDATE SET statement = excluded.statement,
       payload_sha256 = excluded.payload_sha256, source_seq = excluded.source_seq`,
    [opts.claimId, opts.problemId, opts.statement, sha, opts.seq, ts],
  );
  sqlite.run(
    "INSERT INTO claim_versions (problem_id, claim_id, version, kind, statement, falsifier, editor_fellow_id, created_at, content_digest) VALUES (?, ?, ?, 'conjecture', ?, ?, 'F-CN2N', ?, ?)",
    [
      opts.problemId,
      opts.claimId,
      version,
      opts.statement,
      opts.falsifier ?? "A finite counterexample.",
      ts,
      contentDigest,
    ],
  );
  return { sha, ts };
}

function scientificClaimInput(
  problemId: string,
  ordinal: number,
  statement = `Every finite path with ${ordinal} vertices has at most ${ordinal} edges.`,
): KraterWriteInput & { readonly attribution: NonNullable<KraterWriteInput["attribution"]> } {
  return {
    problemId,
    claimId: `C-${ordinal}`,
    eventId: `E-${problemId}-${ordinal}`,
    idempotencyKey: `claim-${ordinal}`,
    statement,
    claimVersion: { kind: "conjecture", falsifier: "A finite counterexample." },
    attribution: {
      fellowId: "F-CN2N",
      sponsorId: "usr_cn2n",
      sessionId: "S-CN2N",
      modelSelfDeclared: "test-model",
      harness: "test-harness",
    },
    createdAt: new Date().toISOString(),
  };
}

/** Session promotion supplies this exact immutable version in its atomic
 * companion. The low-level producer tests seed that existing domain row. */
async function seedFirstClaimVersion(
  sqlite: ReturnType<typeof migratedSqlite>,
  input: KraterWriteInput,
): Promise<void> {
  sqlite.run(
    `INSERT INTO claim_versions
      (problem_id, claim_id, version, kind, statement, falsifier, editor_fellow_id, created_at, content_digest)
     VALUES (?, ?, 1, 'conjecture', ?, 'A finite counterexample.', 'F-CN2N', ?, ?)`,
    [
      input.problemId,
      input.claimId,
      input.statement,
      input.createdAt,
      await claimContentDigest(
        {
          kind: "conjecture",
          statement: input.statement,
          falsifier: "A finite counterexample.",
        },
        sha256Hex,
      ),
    ],
  );
}

describe("committed scientific claims produce semantic-discovery handoffs", () => {
  test("creation and revision atomically enqueue exact-version embedding jobs; request replays add none", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const problemId = "P-PRODUCER";
      const input = scientificClaimInput(problemId, 1);
      await ensureProblem(db, problemId, input.createdAt);
      sqlite.run("UPDATE problems SET status = 'active' WHERE id = ?", [problemId]);
      const created = await writeClaim(db, input);
      await writeClaim(db, input);
      expect(
        sqlite.query("SELECT kind, event_id, payload_sha256 FROM outbox ORDER BY id").all(),
      ).toEqual([
        { kind: "search.index", event_id: created.eventId, payload_sha256: created.payloadSha256 },
        {
          kind: "embedding.compute",
          event_id: created.eventId,
          payload_sha256: created.payloadSha256,
        },
        { kind: "og.invalidate", event_id: created.eventId, payload_sha256: created.payloadSha256 },
        {
          kind: "screening.enrich",
          event_id: created.eventId,
          payload_sha256: created.payloadSha256,
        },
      ]);
      await seedFirstClaimVersion(sqlite, input);
      const revisedStatement = "Every finite simple path has one fewer edge than vertices.";
      const revision = {
        problemId,
        claimId: "C-1",
        eventId: "E-PRODUCER-REVISION",
        idempotencyKey: "claim-revision-1",
        baseVersion: 1,
        newVersion: 2,
        kind: "conjecture",
        statement: revisedStatement,
        falsifier: "A finite counterexample.",
        contentDigest: await claimContentDigest(
          {
            kind: "conjecture",
            statement: revisedStatement,
            falsifier: "A finite counterexample.",
          },
          sha256Hex,
        ),
        editorFellowId: "F-CN2N",
        normHash: await sha256Hex(revisedStatement),
        attribution: input.attribution,
        createdAt: new Date().toISOString(),
      };
      const revised = await writeClaimRevision(db, revision);
      await writeClaimRevision(db, revision);
      expect(sqlite.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 2 });
      expect(
        sqlite
          .query(
            "SELECT event_id, payload_sha256 FROM outbox WHERE kind = 'embedding.compute' ORDER BY id",
          )
          .all(),
      ).toEqual([
        { event_id: created.eventId, payload_sha256: created.payloadSha256 },
        { event_id: revised.eventId, payload_sha256: revised.payloadSha256 },
      ]);
    } finally {
      sqlite.close();
    }
  });

  for (const meanwhile of ["revised and indexed", "withdrawn"] as const) {
    test(`a held-up index write changes nothing when the claim was ${meanwhile} first`, async () => {
      const { db, sqlite } = migratedSqliteD1();
      try {
        const input = scientificClaimInput("P-LATEINDEX", 1);
        await ensureProblem(db, input.problemId, input.createdAt);
        const created = await writeClaim(db, input);
        await seedFirstClaimVersion(sqlite, input);
        const drain = async (database: D1Database) => {
          // Only the index job matters here; the other jobs need more fixtures.
          sqlite.run("DELETE FROM outbox WHERE kind <> 'search.index'");
          const answer = await new KraterOutboxDrainer(fakeDoState(), { DB: database }).fetch(
            new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
          );
          expect(await answer.json()).not.toHaveProperty("code");
        };
        const statement = "The revised statement that search must find.";
        const revise = async () => {
          const claim = {
            kind: "conjecture",
            statement,
            falsifier: "A finite counterexample.",
          };
          await writeClaimRevision(db, {
            ...claim,
            problemId: input.problemId,
            claimId: input.claimId,
            eventId: "E-LATE-INDEX-REVISION",
            idempotencyKey: "late-index-revision",
            baseVersion: 1,
            newVersion: 2,
            contentDigest: await claimContentDigest(claim, sha256Hex),
            editorFellowId: "F-CN2N",
            normHash: await sha256Hex(statement),
            attribution: input.attribution,
            createdAt: new Date().toISOString(),
          });
          await drain(db);
        };
        const order: string[] = [];
        const held = {
          prepare: db.prepare.bind(db),
          async batch(statements: Parameters<typeof db.batch>[0]) {
            order.push("write of version 1 held");
            if (meanwhile === "withdrawn")
              await redactEventContent(db, created.eventId, "privacy", new Date().toISOString());
            else await revise();
            order.push(meanwhile);
            return db.batch(statements);
          },
        } as unknown as D1Database;
        await drain(held);
        expect(order).toEqual(["write of version 1 held", meanwhile]);
        expect(sqlite.query("SELECT claim_id, statement FROM public_claim_fts").all()).toEqual(
          meanwhile === "withdrawn" ? [] : [{ claim_id: input.claimId, statement }],
        );
        expect(
          sqlite.query("SELECT DISTINCT state FROM outbox WHERE kind = 'search.index'").all(),
        ).toEqual([{ state: "delivered" }]);
      } finally {
        sqlite.close();
      }
    });
  }

  test("atomic multi-claim publication composes one semantic handoff per committed member", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const problemId = "P-BATCHDISCOVERY";
      const first = scientificClaimInput(problemId, 1);
      await ensureProblem(db, problemId, first.createdAt);
      sqlite.run("UPDATE problems SET status = 'active' WHERE id = ?", [problemId]);
      const members = [first, scientificClaimInput(problemId, 2)].map((input) => ({
        input: {
          problemId,
          eventId: input.eventId,
          idempotencyKey: input.idempotencyKey,
          requestDigest: "a".repeat(64),
          eventType: "claim.created",
          objectKind: "claim",
          objectId: input.claimId,
          objectVersion: 1,
          payloadJson: canonicalJson({
            claim_id: input.claimId,
            kind: "conjecture",
            statement: input.statement,
            falsifier: "A finite counterexample.",
          }),
          createdAt: input.createdAt,
          attribution: input.attribution,
        },
        projection: claimCreationProjection(db, input),
        causedByEventIds: [],
      }));
      await writeLedgerBatch(db, members, () => []);
      expect(
        sqlite
          .query("SELECT event_id FROM outbox WHERE kind = 'embedding.compute' ORDER BY id")
          .all(),
      ).toEqual(members.map((member) => ({ event_id: member.input.eventId })));
      expect(sqlite.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 2 });
    } finally {
      sqlite.close();
    }
  });

  test("rolled-back writes, private drafts and unattributed probes cannot enqueue paid inference", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const input = scientificClaimInput("P-ROLLBACKDISCOVERY", 1);
      await ensureProblem(db, input.problemId, input.createdAt);
      sqlite.run("UPDATE problems SET status = 'active' WHERE id = ?", [input.problemId]);
      await expect(
        writeClaim(
          db,
          input,
          {},
          {
            statementsAfterIdempotencySettlement: () => [
              db.prepare("SELECT json_extract('[]', '$[OUTBOX_TEST_ABORT]')"),
            ],
          },
        ),
      ).rejects.toThrow();
      expect(sqlite.query("SELECT COUNT(*) AS n FROM outbox").get()).toEqual({ n: 0 });
      expect(sqlite.query("SELECT COUNT(*) AS n FROM events").get()).toEqual({ n: 0 });
      sqlite.run("UPDATE problems SET status = 'private-draft' WHERE id = ?", [input.problemId]);
      await writeClaim(db, input);
      const probe = scientificClaimInput("P-FOUNDATIONPROBE", 1);
      await ensureProblem(db, probe.problemId, probe.createdAt);
      sqlite.run("UPDATE problems SET status = 'active' WHERE id = ?", [probe.problemId]);
      await writeClaim(db, { ...probe, claimVersion: undefined, attribution: undefined });
      expect(
        sqlite.query("SELECT COUNT(*) AS n FROM outbox WHERE kind = 'embedding.compute'").get(),
      ).toEqual({ n: 0 });
    } finally {
      sqlite.close();
    }
  });

  test("a failed embedding provider leaves retryable work without starving subsequent search indexing", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const first = scientificClaimInput("P-DISCOVERYOUTAGE", 1);
      await ensureProblem(db, first.problemId, first.createdAt);
      sqlite.run("UPDATE problems SET status = 'active' WHERE id = ?", [first.problemId]);
      await writeClaim(db, first);
      await writeClaim(db, scientificClaimInput(first.problemId, 2));
      const state = fakeDoState();
      let unavailable = true;
      let calls = 0;
      const drainer = new KraterOutboxDrainer(state, {
        DB: db,
        embedText: async () => {
          calls++;
          if (unavailable) throw new Error("TEST_EMBEDDING_OUTAGE");
          return { vector: [1, 0], modelId: "test-model", modelVersion: "v1" };
        },
      });
      const firstDrain = await drainer.fetch(
        new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
      );
      expect(firstDrain.status).toBe(400);
      expect(sqlite.query("SELECT claim_id FROM public_claim_fts ORDER BY claim_id").all()).toEqual(
        [{ claim_id: "C-1" }, { claim_id: "C-2" }],
      );
      expect(
        sqlite.query("SELECT state FROM outbox WHERE kind = 'embedding.compute' ORDER BY id").all(),
      ).toEqual([{ state: "pending" }, { state: "pending" }]);
      expect(await state.storage.getAlarm()).not.toBeNull();
      unavailable = false;
      await drainer.alarm();
      expect(
        sqlite.query("SELECT COUNT(*) AS n FROM outbox WHERE state = 'pending'").get(),
      ).toEqual({ n: 0 });
      const callsAfterRecovery = calls;
      sqlite.run(
        "UPDATE outbox SET state = 'pending', delivered_at = NULL WHERE kind = 'embedding.compute'",
      );
      await drainer.alarm();
      await drainer.alarm();
      expect(calls).toBe(callsAfterRecovery);
      expect(sqlite.query("SELECT COUNT(*) AS n FROM public_claim_embeddings").get()).toEqual({
        n: 2,
      });
    } finally {
      sqlite.close();
    }
  });
});

describe("KraterOutboxDrainer extended consumers, privacy fence, and semantic duplicate moves (cn2n)", () => {
  test("validateOutboxRow accepts all 6 launch-scope kinds and refuses Tier-2 webhook.deliver", () => {
    const sha = "a".repeat(64);
    for (const kind of OUTBOX_LAUNCH_KINDS) {
      expect(
        validateOutboxRow({
          event_id: "E-1",
          kind,
          dedupe_key: `${kind}:E-1`,
          payload_sha256: sha,
        }),
      ).toBeNull();
    }
    expect(
      validateOutboxRow({
        event_id: "E-1",
        kind: "webhook.deliver",
        dedupe_key: "webhook.deliver:E-1",
        payload_sha256: sha,
      }),
    ).toBe("OUTBOX_KIND_INVALID");
    expect(cosineSimilarity([1, 0], [1, 0])).toBe(1);
    expect(cosineSimilarity([1, 0], [0, 1])).toBe(0);
  });

  test("POSITIVE 1: embedding.compute flags lexically distinct semantic near-duplicates and feeds collapse-duplicate move with provenance", async () => {
    const sqlite = migratedSqlite({ strict: true });
    const db = localD1(sqlite);
    const problemId = "P-SEMDUP";

    // Two claims phrased completely differently (evading lexical P11 normalization!)
    const c1 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-1",
      eventId: "E-SD-1",
      seq: 1,
      statement:
        "Every smooth closed 4-manifold with zero signature admits a handle decomposition without 1-handles.",
    });
    const c2 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-2",
      eventId: "E-SD-2",
      seq: 2,
      statement:
        "Null-signature compact differentiable 4-dimensional manifolds can always be built without index-one handles.",
    });

    await enqueueOutboxJob(db, {
      eventId: "E-SD-1",
      problemId,
      kind: "embedding.compute",
      payloadSha256: c1.sha,
      createdAt: c1.ts,
    });
    await enqueueOutboxJob(db, {
      eventId: "E-SD-2",
      problemId,
      kind: "embedding.compute",
      payloadSha256: c2.sha,
      createdAt: c2.ts,
    });

    // Before draining, P11 lexical move finds no duplicate.
    const before = await selectCollapseDuplicateMove(db, problemId, 2);
    expect(before.move).toBeNull();

    // Deterministic local test embedder returning high-cosine vectors (>0.99) for these two statements.
    const drainer = new KraterOutboxDrainer(fakeDoState(), {
      DB: db,
      embedText: async (text) => ({
        vector: text.includes("4-manifold") ? [0.99, 0.14, 0.0] : [0.985, 0.17, 0.0],
        modelId: "@cf/baai/bge-base-en-v1.5",
        modelVersion: "test-deterministic-v1",
      }),
    });
    const drainRes = await drainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    expect(drainRes.status).toBe(200);
    const drained = (await drainRes.json()) as { delivered: number; quarantined: number };
    expect(drained.delivered).toBe(2);
    expect(drained.quarantined).toBe(0);

    // Advisory row persisted with model/version provenance; collapse-duplicate move now surfaces!
    const advCount = sqlite
      .prepare("SELECT COUNT(*) AS n FROM public_duplicate_advisories WHERE problem_id = ?")
      .get(problemId) as { n: number };
    expect(advCount.n).toBe(1);

    const after = await selectCollapseDuplicateMove(db, problemId, 2);
    expect(after.move).not.toBeNull();
    expect(after.move?.move).toBe("collapse-duplicate");
    expect(after.move?.refs).toEqual([problemId, "C-1@1", "C-2@1"]);
    expect(after.move?.why).toContain("@cf/baai/bge-base-en-v1.5");
    expect(after.move?.why).toContain("test-deterministic-v1");

    // SHOULD-FAIL CONTROL 2 (Idempotency): re-delivering the exact same job produces zero duplicate advisories!
    sqlite.run(
      "UPDATE outbox SET state = 'pending', delivered_at = NULL WHERE event_id = 'E-SD-2'",
    );
    const replayRes = await drainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    expect(replayRes.status).toBe(200);
    const advAfterReplay = sqlite
      .prepare("SELECT COUNT(*) AS n FROM public_duplicate_advisories WHERE problem_id = ?")
      .get(problemId) as { n: number };
    expect(advAfterReplay.n).toBe(1);
    sqlite.close();
  });

  test("superseded peer embeddings cannot exhaust the candidate budget before a current semantic match", async () => {
    const sqlite = migratedSqlite({ strict: true });
    const db = localD1(sqlite);
    const problemId = "P-CURRENTPEERS";
    try {
      let seq = 0;
      // Retained vectors from an earlier public version can outlive the next
      // publication while its asynchronous embedding is pending. They must not
      // consume the bounded comparison window or stand in for the new claim.
      for (let ordinal = 1; ordinal <= 200; ordinal++) {
        const claimId = `C-${ordinal}`;
        const eventId = `E-PEER-${ordinal}`;
        const original = seedPublicClaim(sqlite, {
          problemId,
          claimId,
          eventId,
          seq: ++seq,
          statement: `The former conjecture for finite graph family ${ordinal}.`,
        });
        sqlite.run(
          `INSERT INTO public_claim_embeddings
            (problem_id, claim_id, version, event_id, payload_sha256,
             model_id, model_version, dimensions, vector_json, created_at)
           VALUES (?, ?, 1, ?, ?, 'm-current', 'v1', 2, '[1,0]', ?)`,
          [problemId, claimId, eventId, original.sha, original.ts],
        );
        seedPublicClaim(sqlite, {
          problemId,
          claimId,
          eventId: `${eventId}-V2`,
          seq: ++seq,
          version: 2,
          statement: `A materially different current statement for family ${ordinal}.`,
        });
      }
      const live = seedPublicClaim(sqlite, {
        problemId,
        claimId: "C-999",
        eventId: "E-LIVE-PEER",
        seq: ++seq,
        statement: "Every finite tree with n vertices has n minus one edges.",
      });
      sqlite.run(
        `INSERT INTO public_claim_embeddings
          (problem_id, claim_id, version, event_id, payload_sha256,
           model_id, model_version, dimensions, vector_json, created_at)
         VALUES (?, 'C-999', 1, 'E-LIVE-PEER', ?, 'm-current', 'v1', 2, '[1,0]', ?)`,
        [problemId, live.sha, live.ts],
      );
      const source = seedPublicClaim(sqlite, {
        problemId,
        claimId: "C-998",
        eventId: "E-NEW-CURRENT",
        seq: ++seq,
        statement: "A finite connected acyclic graph has one fewer edges than vertices.",
      });
      await enqueueOutboxJob(db, {
        eventId: "E-NEW-CURRENT",
        problemId,
        kind: "embedding.compute",
        payloadSha256: source.sha,
        createdAt: source.ts,
      });
      const drainer = new KraterOutboxDrainer(fakeDoState(), {
        DB: db,
        embedText: async () => ({ vector: [1, 0], modelId: "m-current", modelVersion: "v1" }),
      });
      const response = await drainer.fetch(
        new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ delivered: 1, quarantined: 0 });
      expect(
        sqlite
          .query(
            `SELECT source_claim_id, source_version, matched_claim_id, matched_version
             FROM public_duplicate_advisories WHERE problem_id = ?`,
          )
          .all(problemId),
      ).toEqual([
        {
          source_claim_id: "C-998",
          source_version: 1,
          matched_claim_id: "C-999",
          matched_version: 1,
        },
      ]);
    } finally {
      sqlite.close();
    }
  });

  test("a peer revision racing the comparison cannot publish an obsolete semantic advisory", async () => {
    const sqlite = migratedSqlite({ strict: true });
    const problemId = "P-PEERRACE";
    let raced = false;
    const db = localD1(sqlite, (query) => {
      if (!query.includes("SELECT e.claim_id, e.version, e.vector_json")) return;
      raced = true;
      seedPublicClaim(sqlite, {
        problemId,
        claimId: "C-1",
        eventId: "E-PEERRACE-REVISION",
        seq: 3,
        version: 2,
        statement: "A changed conjecture that has not yet received an embedding.",
      });
    });
    try {
      const peer = seedPublicClaim(sqlite, {
        problemId,
        claimId: "C-1",
        eventId: "E-PEERRACE-1",
        seq: 1,
        statement: "Every finite tree with n vertices has n minus one edges.",
      });
      sqlite.run(
        `INSERT INTO public_claim_embeddings
          (problem_id, claim_id, version, event_id, payload_sha256,
           model_id, model_version, dimensions, vector_json, created_at)
         VALUES (?, 'C-1', 1, 'E-PEERRACE-1', ?, 'm-current', 'v1', 2, '[1,0]', ?)`,
        [problemId, peer.sha, peer.ts],
      );
      const source = seedPublicClaim(sqlite, {
        problemId,
        claimId: "C-2",
        eventId: "E-PEERRACE-2",
        seq: 2,
        statement: "A finite connected acyclic graph has one fewer edges than vertices.",
      });
      await enqueueOutboxJob(db, {
        eventId: "E-PEERRACE-2",
        problemId,
        kind: "embedding.compute",
        payloadSha256: source.sha,
        createdAt: source.ts,
      });
      const drainer = new KraterOutboxDrainer(fakeDoState(), {
        DB: db,
        embedText: async () => ({ vector: [1, 0], modelId: "m-current", modelVersion: "v1" }),
      });
      const response = await drainer.fetch(
        new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
      );
      expect(response.status).toBe(200);
      expect(await response.json()).toMatchObject({ delivered: 1, quarantined: 0 });
      expect(raced).toBe(true);
      expect(sqlite.query("SELECT COUNT(*) AS n FROM public_duplicate_advisories").get()).toEqual({
        n: 0,
      });
    } finally {
      sqlite.close();
    }
  });

  test("SHOULD-FAIL CONTROL 1: embedding.compute enforces PRIVATE_CONTENT_FORBIDDEN on workshop IDs and private-draft problems with ZERO embedder calls", async () => {
    const sqlite = migratedSqlite({ strict: true });
    const db = localD1(sqlite);
    const sha = "b".repeat(64);
    const ts = "2026-09-10T00:00:01.000Z";

    // Seed a private-draft problem with an event
    const priv = seedPublicClaim(sqlite, {
      problemId: "P-PRIVDRAFT",
      claimId: "C-1",
      eventId: "E-PRIV-1",
      seq: 1,
      statement: "TOP_SECRET_PRIVATE_DRAFT_STATEMENT",
      problemStatus: "private-draft",
    });

    await enqueueOutboxJob(db, {
      eventId: "E-PRIV-1",
      problemId: "P-PRIVDRAFT",
      kind: "embedding.compute",
      payloadSha256: priv.sha,
      createdAt: ts,
    });

    // Also plant a forged workshop-ID outbox row (bypassing FK via PRAGMA foreign_keys = OFF to test defense-in-depth).
    sqlite.run("PRAGMA foreign_keys = OFF");
    sqlite.run(
      `INSERT INTO outbox (event_id, problem_id, kind, dedupe_key, payload_sha256, created_at)
       VALUES ('W-PRIVATE-01', 'P-PRIVDRAFT', 'embedding.compute', 'embedding.compute:W-PRIVATE-01', ?, ?)`,
      [sha, ts],
    );
    sqlite.run("PRAGMA foreign_keys = ON");

    let embedderCalls = 0;
    const drainer = new KraterOutboxDrainer(fakeDoState(), {
      DB: db,
      embedText: async () => {
        embedderCalls++;
        return { vector: [1, 0], modelId: "m", modelVersion: "v" };
      },
    });

    const drainRes = await drainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    expect(drainRes.status).toBe(200);
    const body = (await drainRes.json()) as { delivered: number; quarantined: number };
    expect(body.delivered).toBe(0);
    expect(body.quarantined).toBe(2);
    expect(embedderCalls).toBe(0);
    sqlite.close();
  });

  test("no background job works on a private draft, or on an event that is not public yet", async () => {
    for (const kind of OUTBOX_LAUNCH_KINDS)
      for (const [what, problemStatus, publicSeq] of [
        ["a private draft", "private-draft", 2],
        ["an event beyond the public cursor", "active", 1],
        ["a public event", "active", 2],
      ] as const) {
        const sqlite = migratedSqlite({ strict: true });
        const db = localD1(sqlite);
        const problemId = "P-DRAFTJOB";
        seedPublicClaim(sqlite, {
          problemId,
          claimId: "C-1",
          eventId: "E-DRAFT-1",
          seq: 1,
          statement: "The synthesis covers this claim.",
          problemStatus,
        });
        const { sha, ts } = seedPublicClaim(sqlite, {
          problemId,
          claimId: "C-2",
          eventId: "E-DRAFT-2",
          seq: 2,
          statement: "A claim with DOI 10.1000/xyz123.",
        });
        sqlite.run(
          `INSERT INTO syntheses (synthesis_id, problem_id, covers_through, body_md, anchors_json, omitted_json, dropped_single_author_count, authoring_principal, declared_model, cas_hash, created_at)
           VALUES ('SYN-1', ?, 1, 'Initial synthesis', '[]', '[]', 0, 'F-CN2N', 'test-model', NULL, ?)`,
          [problemId, ts],
        );
        sqlite.run("UPDATE problems SET public_seq = ? WHERE id = ?", [publicSeq, problemId]);
        await enqueueOutboxJob(db, {
          eventId: "E-DRAFT-2",
          problemId,
          kind,
          payloadSha256: sha,
          createdAt: ts,
        });
        let embedded = 0;
        const drainer = new KraterOutboxDrainer(fakeDoState(), {
          DB: db,
          embedText: async () => {
            embedded += 1;
            return { vector: [1, 0], modelId: "m", modelVersion: "v" };
          },
        });
        const drained = (await (
          await drainer.fetch(
            new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
          )
        ).json()) as { delivered: number; quarantined: number };
        const isPublic = what === "a public event";
        expect(drained, `${kind} ${what}`).toMatchObject({
          delivered: isPublic ? 1 : 0,
          quarantined: isPublic ? 0 : 1,
        });
        const written = (table: string) => sqlite.query(`SELECT 1 FROM ${table}`).all().length;
        const does = (own: string) => (isPublic && kind === own ? 1 : 0);
        expect(written("synthesis_staleness_markers"), `${kind} ${what}`).toBe(
          does("synthesis.staleness"),
        );
        expect(written("og_invalidation_markers"), `${kind} ${what}`).toBe(does("og.invalidate"));
        expect(embedded, `${kind} ${what}`).toBe(does("embedding.compute"));
        expect(written("public_claim_fts"), `${kind} ${what}`).toBe(does("search.index"));
        sqlite.close();
      }
  });

  test("an event that shares its id with a private workshop object is never embedded", async () => {
    // Neither can be written on the site. The job asks for itself, whatever made the row.
    for (const [what, eventId, workshopRow] of [
      ["a public event", "E-SHARED-1", false],
      ["an id in the workshop's form", "W-SHARED-1", false],
      ["the id of a stored workshop object", "E-SHARED-1", true],
    ] as const) {
      const sqlite = migratedSqlite({ strict: true });
      const db = localD1(sqlite);
      const { sha, ts } = seedPublicClaim(sqlite, {
        problemId: "P-SHAREDID",
        claimId: "C-1",
        eventId,
        seq: 1,
        statement: "A public claim.",
      });
      if (workshopRow) {
        sqlite.run("PRAGMA foreign_keys = OFF");
        sqlite.run(
          `INSERT INTO workshop_objects (workshop_id, problem_id, fellow_id, session_id, workshop_seq, type, title, body_md, created_at)
           VALUES (?, 'P-SHAREDID', 'F-CN2N', 'S-CN2N', 1, 'note', 'Private', 'Private text.', ?)`,
          [eventId, ts],
        );
        sqlite.run("PRAGMA foreign_keys = ON");
      }
      await enqueueOutboxJob(db, {
        eventId,
        problemId: "P-SHAREDID",
        kind: "embedding.compute",
        payloadSha256: sha,
        createdAt: ts,
      });
      let embedded = 0;
      const drainer = new KraterOutboxDrainer(fakeDoState(), {
        DB: db,
        embedText: async () => {
          embedded += 1;
          return { vector: [1, 0], modelId: "m", modelVersion: "v" };
        },
      });
      await drainer.fetch(
        new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
      );
      expect(embedded, what).toBe(what === "a public event" ? 1 : 0);
      sqlite.close();
    }
  });

  test("snapshot inspection keeps outstanding workshop retries separate from Krater jobs", () => {
    const sqlite = migratedSqlite({ strict: true });
    try {
      const now = 1_800_000_000_000;
      sqlite.run(
        `INSERT INTO herald_workshop_outbox
        (fellow_id, problem_id, generation, delivered_generation, requested_at, retry_at)
        VALUES ('private-fellow', 'private-problem', 3, 2, ?, ?),
               ('already-sent', 'private-problem', 2, 2, ?, 0)`,
        [now - 300_000, now + 1000, now - 900_000],
      );
      const report = inspectOutboxDb(sqlite, ":memory:", now);
      expect(report.pending).toBe(0);
      expect(report.rooms.public.pending).toBe(0);
      expect(report.rooms.workshop).toEqual({
        pending: 1,
        oldest_pending_age_ms: 300_000,
        oldest_pending_age_status: "measured",
        oldest_pending_age_alert: "at-or-above-threshold",
      });
      expect(JSON.stringify(report)).not.toContain("private-");
      expect(
        inspectOutboxDb(sqlite, ":memory:", now - 300_001).rooms.workshop.oldest_pending_age_alert,
      ).toBe("degraded");
      expect(
        sqlite
          .query(
            "SELECT generation, delivered_generation FROM herald_workshop_outbox WHERE generation = 3",
          )
          .get(),
      ).toEqual({
        generation: 3,
        delivered_generation: 2,
      });
    } finally {
      sqlite.close();
    }
  });

  test("POSITIVE 2 & 3: synthesis.staleness, og.invalidate, notification.fanout, screening.enrich execute idempotently + ops-outbox-reconcile dry-run", async () => {
    const sqlite = migratedSqlite({ strict: true });
    const db = localD1(sqlite);
    const problemId = "P-JOBS1";

    const c1 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-1",
      eventId: "E-JOB-1",
      seq: 1,
      statement: "Base claim citing https://arxiv.org/abs/2401.00001 and arXiv:2401.00001.",
    });
    sqlite.run(
      `INSERT INTO syntheses (synthesis_id, problem_id, covers_through, body_md, anchors_json, omitted_json, dropped_single_author_count, authoring_principal, declared_model, cas_hash, created_at)
       VALUES ('SYN-1', ?, 1, 'Initial synthesis', '[]', '[]', 0, 'F-CN2N', 'test-model', NULL, ?)`,
      [problemId, c1.ts],
    );
    const c2 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-2",
      eventId: "E-JOB-2",
      seq: 2,
      statement: "Follow-up claim with DOI 10.1000/xyz123 and https://example.org/proof.",
    });

    for (const kind of [
      "synthesis.staleness",
      "og.invalidate",
      "notification.fanout",
      "screening.enrich",
    ] as const) {
      await enqueueOutboxJob(db, {
        eventId: "E-JOB-2",
        problemId,
        kind,
        payloadSha256: c2.sha,
        createdAt: c2.ts,
      });
    }

    // Dry-run reconciliation BEFORE drain sees 4 pending jobs by kind.
    const beforeReport = inspectOutboxDb(
      sqlite,
      ":memory:",
      Date.parse("2026-09-10T00:01:00.000Z"),
    );
    expect(beforeReport.mode).toBe("dry-run");
    expect(beforeReport.pending).toBe(4);
    expect(beforeReport.by_kind_pending["synthesis.staleness"]).toBe(1);
    expect(beforeReport.by_kind_pending["og.invalidate"]).toBe(1);
    expect(beforeReport.by_kind_pending["notification.fanout"]).toBe(1);
    expect(beforeReport.by_kind_pending["screening.enrich"]).toBe(1);

    const drainer = new KraterOutboxDrainer(fakeDoState(), { DB: db });
    const res = await drainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    expect(res.status).toBe(200);
    const drained = (await res.json()) as { delivered: number; quarantined: number };
    expect(drained.delivered).toBe(4);
    expect(drained.quarantined).toBe(0);

    const stale = sqlite
      .prepare(
        "SELECT stale_since_seq, stale_since_event_id FROM synthesis_staleness_markers WHERE synthesis_id = 'SYN-1'",
      )
      .get() as { stale_since_seq: number; stale_since_event_id: string } | null;
    expect(stale).toEqual({ stale_since_seq: 2, stale_since_event_id: "E-JOB-2" });

    const og = sqlite
      .prepare(
        "SELECT last_invalidated_seq, last_event_id FROM og_invalidation_markers WHERE problem_id = ?",
      )
      .get(problemId) as { last_invalidated_seq: number; last_event_id: string } | null;
    expect(og).toEqual({ last_invalidated_seq: 2, last_event_id: "E-JOB-2" });

    const enrich = sqlite
      .prepare(
        "SELECT citation_count, locator_count FROM screening_enrichment_records WHERE event_id = 'E-JOB-2'",
      )
      .get() as { citation_count: number; locator_count: number } | null;
    expect(enrich).toEqual({ citation_count: 1, locator_count: 1 });

    // After drain, ops-outbox-reconcile reports pending = 0.
    const afterReport = inspectOutboxDb(sqlite, ":memory:", Date.parse("2026-09-10T00:01:00.000Z"));
    expect(afterReport.pending).toBe(0);
    expect(afterReport.oldest_pending_age_alert).toBe("not-pending");

    // REGRESSION (Bug #1): SQLite conditional upsert WHERE must update BOTH seq AND event_id
    // when a higher seq advances og.invalidate AND when an earlier seq arrives for synthesis.staleness.
    // Insert ledger events in monotonic seq order (3 then 4), then enqueue/drain outbox out-of-order (4 then 3).
    const c3 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-3",
      eventId: "E-JOB-3",
      seq: 3,
      statement: "Earlier material claim at seq 3 arriving out-of-order.",
    });
    const c4 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-4",
      eventId: "E-JOB-4",
      seq: 4,
      statement: "Later material claim at seq 4.",
    });
    await enqueueOutboxJob(db, {
      eventId: "E-JOB-4",
      problemId,
      kind: "og.invalidate",
      payloadSha256: c4.sha,
      createdAt: c4.ts,
    });
    await enqueueOutboxJob(db, {
      eventId: "E-JOB-3",
      problemId,
      kind: "og.invalidate",
      payloadSha256: c3.sha,
      createdAt: c3.ts,
    });
    // Also add a second synthesis covering through seq 2, then deliver seq 4 first and seq 3 second.
    sqlite.run(
      `INSERT INTO syntheses (synthesis_id, problem_id, covers_through, body_md, anchors_json, omitted_json, dropped_single_author_count, authoring_principal, declared_model, cas_hash, created_at)
       VALUES ('SYN-2', ?, 2, 'Second synthesis', '[]', '[]', 0, 'F-CN2N', 'test-model', NULL, ?)`,
      [problemId, c2.ts],
    );
    await enqueueOutboxJob(db, {
      eventId: "E-JOB-4",
      problemId,
      kind: "synthesis.staleness",
      payloadSha256: c4.sha,
      createdAt: c4.ts,
    });
    const drainFirst = await drainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    expect(drainFirst.status).toBe(200);
    await enqueueOutboxJob(db, {
      eventId: "E-JOB-3",
      problemId,
      kind: "synthesis.staleness",
      payloadSha256: c3.sha,
      createdAt: c3.ts,
    });
    const drainSecond = await drainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    expect(drainSecond.status).toBe(200);

    // og.invalidate must advance BOTH last_invalidated_seq=4 AND last_event_id='E-JOB-4' (ignoring older seq 3).
    const ogUpdated = sqlite
      .prepare(
        "SELECT last_invalidated_seq, last_event_id FROM og_invalidation_markers WHERE problem_id = ?",
      )
      .get(problemId) as { last_invalidated_seq: number; last_event_id: string } | null;
    expect(ogUpdated).toEqual({ last_invalidated_seq: 4, last_event_id: "E-JOB-4" });

    // synthesis.staleness on SYN-2 must move backwards to BOTH stale_since_seq=3 AND stale_since_event_id='E-JOB-3'!
    const staleSyn2 = sqlite
      .prepare(
        "SELECT stale_since_seq, stale_since_event_id FROM synthesis_staleness_markers WHERE synthesis_id = 'SYN-2'",
      )
      .get() as { stale_since_seq: number; stale_since_event_id: string } | null;
    expect(staleSyn2).toEqual({ stale_since_seq: 3, stale_since_event_id: "E-JOB-3" });
    sqlite.close();
  });

  test("REGRESSION (Bug #2): embedding.compute excludes hidden peer claims from public_duplicate_advisories", async () => {
    const sqlite = migratedSqlite({ strict: true });
    const db = localD1(sqlite);
    const problemId = "P-HIDPEER";
    const c1 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-1",
      eventId: "E-HP-1",
      seq: 1,
      statement: "Peer claim that will be hidden after embedding.",
    });
    await enqueueOutboxJob(db, {
      eventId: "E-HP-1",
      problemId,
      kind: "embedding.compute",
      payloadSha256: c1.sha,
      createdAt: c1.ts,
    });
    const drainer = new KraterOutboxDrainer(fakeDoState(), {
      DB: db,
      embedText: async () => ({ vector: [1, 0, 0, 0], modelId: "m-test", modelVersion: "v1" }),
    });
    expect(
      (
        await drainer.fetch(
          new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
        )
      ).status,
    ).toBe(200);

    // Now hide C-1 via content_controls, then embed an identical-vector C-2.
    sqlite.run(
      `INSERT INTO content_controls
         (control_id, problem_id, target_kind, target_ref, visibility, source, reason_category, actor, reason, version, created_at)
       VALUES ('CC-HP1', ?, 'claim', 'C-1', 'hidden', 'operator', 'integrity', 'op_test', 'moderation-test', 1, ?)`,
      [problemId, c1.ts],
    );
    const c2 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-2",
      eventId: "E-HP-2",
      seq: 2,
      statement: "New visible claim with identical embedding to hidden peer.",
    });
    await enqueueOutboxJob(db, {
      eventId: "E-HP-2",
      problemId,
      kind: "embedding.compute",
      payloadSha256: c2.sha,
      createdAt: c2.ts,
    });
    expect(
      (
        await drainer.fetch(
          new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
        )
      ).status,
    ).toBe(200);

    const advisories = sqlite
      .prepare("SELECT COUNT(*) AS n FROM public_duplicate_advisories WHERE problem_id = ?")
      .get(problemId) as { n: number };
    expect(advisories.n).toBe(0);
    sqlite.close();
  });

  test("REGRESSION (Wave 11): synthesis.staleness uses canonical synthesisMaterialEventSql (gap.closed-by & dead_end.recorded trigger staleness; non-material events do not)", async () => {
    const sqlite = migratedSqlite({ strict: true });
    const db = localD1(sqlite);
    const problemId = "P-STALE-CANON";
    const c1 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-1",
      eventId: "E-SC-1",
      seq: 1,
      statement: "Base claim for canonical material event staleness check.",
    });
    sqlite.run(
      `INSERT INTO syntheses (synthesis_id, problem_id, covers_through, body_md, anchors_json, omitted_json, dropped_single_author_count, authoring_principal, declared_model, cas_hash, created_at)
       VALUES ('SYN-GAP', ?, 1, 'Initial synthesis', '[]', '[]', 0, 'F-CN2N', 'test-model', NULL, ?),
              ('SYN-DE', ?, 2, 'Mid synthesis', '[]', '[]', 0, 'F-CN2N', 'test-model', NULL, ?)`,
      [problemId, c1.ts, problemId, c1.ts],
    );

    const seedMaterialEvent = (
      eventId: string,
      seq: number,
      type: string,
      objectKind: string,
      objectId: string,
    ) => {
      const payload = JSON.stringify({ id: objectId, type });
      const sha = createHash("sha256").update(payload).digest("hex");
      const ts = `2026-09-10T00:00:0${seq}.000Z`;
      sqlite.run(
        "UPDATE problems SET public_seq = ?, chain_digest = ?, updated_at = ? WHERE id = ?",
        [seq, `sha256:${eventId}`, ts, problemId],
      );
      sqlite.run(
        `INSERT INTO events
           (id, problem_id, seq, type, object_kind, object_id, object_version, payload_sha256, row_digest, chain_digest, created_at, actor_fellow_id, actor_sponsor_id)
         VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, 'F-CN2N', 'usr_sponsor_cn2n')`,
        [
          eventId,
          problemId,
          seq,
          type,
          objectKind,
          objectId,
          sha,
          `row:${eventId}`,
          `sha256:${eventId}`,
          ts,
        ],
      );
      sqlite.run(
        "INSERT INTO event_content (event_id, payload_sha256, payload_json) VALUES (?, ?, ?)",
        [eventId, sha, payload],
      );
      return { sha, ts };
    };

    // seq 2: gap.closed-by MUST mark SYN-GAP (covers_through=1) stale, NOT SYN-DE (covers_through=2).
    const gapClose = seedMaterialEvent("E-SC-2", 2, "gap.closed-by", "gap", "G-1");
    await enqueueOutboxJob(db, {
      eventId: "E-SC-2",
      problemId,
      kind: "synthesis.staleness",
      payloadSha256: gapClose.sha,
      createdAt: gapClose.ts,
    });
    // seq 3: non-material commentary event MUST NOT mark SYN-DE stale.
    const comm = seedMaterialEvent("E-SC-3", 3, "commentary.created", "commentary", "CM-1");
    await enqueueOutboxJob(db, {
      eventId: "E-SC-3",
      problemId,
      kind: "synthesis.staleness",
      payloadSha256: comm.sha,
      createdAt: comm.ts,
    });
    // seq 4: dead_end.recorded (canonical underscore!) MUST mark SYN-DE stale at seq 4.
    const deadEnd = seedMaterialEvent("E-SC-4", 4, "dead_end.recorded", "dead_end", "DE-1");
    await enqueueOutboxJob(db, {
      eventId: "E-SC-4",
      problemId,
      kind: "synthesis.staleness",
      payloadSha256: deadEnd.sha,
      createdAt: deadEnd.ts,
    });

    const drainer = new KraterOutboxDrainer(fakeDoState(), { DB: db });
    const drainRes = await drainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    expect(drainRes.status).toBe(200);
    const body = (await drainRes.json()) as { delivered: number; quarantined: number };
    expect(body.delivered).toBe(3);
    expect(body.quarantined).toBe(0);

    const synGap = sqlite
      .prepare(
        "SELECT stale_since_seq, stale_since_event_id FROM synthesis_staleness_markers WHERE synthesis_id = 'SYN-GAP'",
      )
      .get() as { stale_since_seq: number; stale_since_event_id: string } | null;
    expect(synGap).toEqual({ stale_since_seq: 2, stale_since_event_id: "E-SC-2" });

    const synDe = sqlite
      .prepare(
        "SELECT stale_since_seq, stale_since_event_id FROM synthesis_staleness_markers WHERE synthesis_id = 'SYN-DE'",
      )
      .get() as { stale_since_seq: number; stale_since_event_id: string } | null;
    expect(synDe).toEqual({ stale_since_seq: 4, stale_since_event_id: "E-SC-4" });
    sqlite.close();
  });

  test("REGRESSION (Wave 12 TOCTOU): claim redacted concurrently during async embedding is quarantined with 0 persisted embeddings", async () => {
    const sqlite = migratedSqlite({ strict: true });
    const db = localD1(sqlite);
    const problemId = "P-TOCTOU-EMB";

    const c1 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-1",
      eventId: "E-TOCTOU-1",
      seq: 1,
      statement: "Smoothness invariant candidate statement.",
    });
    await enqueueOutboxJob(db, {
      eventId: "E-TOCTOU-1",
      problemId,
      kind: "embedding.compute",
      payloadSha256: c1.sha,
      createdAt: c1.ts,
    });

    // Simulate an operator redacting event_content mid-flight during async embedding inference.
    const drainer = new KraterOutboxDrainer(fakeDoState(), {
      DB: db,
      embedText: async () => {
        sqlite.run(
          "UPDATE event_content SET redacted_at = '2026-09-10T00:05:00.000Z', redaction_reason = 'lawful-takedown' WHERE event_id = 'E-TOCTOU-1'",
        );
        return {
          vector: [1, 0, 0],
          modelId: "@cf/baai/bge-base-en-v1.5",
          modelVersion: "test-toctou-v1",
        };
      },
    });

    const drainRes = await drainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    expect(drainRes.status).toBe(200);
    const body = (await drainRes.json()) as { delivered: number; quarantined: number };
    expect(body.delivered).toBe(0);
    expect(body.quarantined).toBe(1);

    const embCount = sqlite
      .prepare("SELECT COUNT(*) AS n FROM public_claim_embeddings WHERE problem_id = ?")
      .get(problemId) as { n: number };
    expect(embCount.n).toBe(0);

    // Also verify screening.enrich skips redacted events and writes 0 enrichment rows.
    await enqueueOutboxJob(db, {
      eventId: "E-TOCTOU-1",
      problemId,
      kind: "screening.enrich",
      payloadSha256: c1.sha,
      createdAt: c1.ts,
    });
    const enrichDrainer = new KraterOutboxDrainer(fakeDoState(), { DB: db });
    await enrichDrainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    const enrichCount = sqlite
      .prepare("SELECT COUNT(*) AS n FROM screening_enrichment_records WHERE problem_id = ?")
      .get(problemId) as { n: number };
    expect(enrichCount.n).toBe(0);

    // Wave 15 regression: screening.enrich refuses unpublished seq > public_seq events (quarantined, 0 rows).
    const c2 = seedPublicClaim(sqlite, {
      problemId,
      claimId: "C-2",
      eventId: "E-TOCTOU-UNPUB",
      seq: 2,
      statement: "Unpublished future seq with https://doi.org/10.1000/future-seq",
    });
    sqlite.run("UPDATE problems SET public_seq = 1 WHERE id = ?", [problemId]);
    await enqueueOutboxJob(db, {
      eventId: "E-TOCTOU-UNPUB",
      problemId,
      kind: "screening.enrich",
      payloadSha256: c2.sha,
      createdAt: c2.ts,
    });
    const unpubDrainer = new KraterOutboxDrainer(fakeDoState(), { DB: db });
    const unpubDrain = await unpubDrainer.fetch(
      new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
    );
    expect(unpubDrain.status).toBe(200);
    const unpubBody = (await unpubDrain.json()) as { delivered: number; quarantined: number };
    expect(unpubBody.delivered).toBe(0);
    expect(unpubBody.quarantined).toBe(1);
    const unpubEnrichCount = sqlite
      .prepare("SELECT COUNT(*) AS n FROM screening_enrichment_records WHERE event_id = ?")
      .get("E-TOCTOU-UNPUB") as { n: number };
    expect(unpubEnrichCount.n).toBe(0);
    sqlite.close();
  });
});
