import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { DurableObjectState } from "@cloudflare/workers-types";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import {
  ensureProblem,
  sha256Hex,
  writeClaim,
  writeClaimRevision,
} from "../../src/krater/krater.ts";
import * as outboxConsumers from "../../src/krater/outbox-consumers.ts";
import { KraterOutboxDrainer } from "../../src/krater/outbox-do.ts";
import { migratedSqliteD1 } from "../support/migrated-sqlite.ts";

const REPO_ROOT = resolve(import.meta.dir, "../../../..");

function validateOutboxBijection(
  kinds: readonly string[],
  registry: Record<string, outboxConsumers.OutboxProducerSpec>,
): string[] {
  const errors: string[] = [];
  for (const kind of kinds) {
    const spec = registry[kind];
    if (!spec) {
      errors.push(`UNPRODUCED_OUTBOX_KIND:${kind}`);
      continue;
    }
    if (spec.disposition === "transactional-producer") {
      if (spec.producers.length === 0) {
        errors.push(`EMPTY_PRODUCERS:${kind}`);
      }
      for (const ref of spec.producers) {
        const [relPath, symbol] = ref.split(":");
        if (!relPath || !symbol) {
          errors.push(`INVALID_PRODUCER_REF:${kind}:${ref}`);
          continue;
        }
        const source = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
        const symIdx = source.indexOf(`function ${symbol}`);
        if (symIdx < 0) {
          errors.push(`PRODUCER_SYMBOL_NOT_FOUND:${kind}:${ref}`);
          continue;
        }
        const nextFn = source.indexOf("\nexport ", symIdx + 1);
        const endIdx = nextFn > symIdx ? nextFn : source.length;
        const slice = source.slice(symIdx, endIdx);
        if (!slice.includes(`'${kind}'`) && !slice.includes(`"${kind}"`)) {
          errors.push(`PRODUCER_MISSING_KIND_LITERAL:${kind}:${ref}`);
        }
      }
    } else {
      const [relPath, symbol] = spec.authority.split(":");
      if (!relPath || !symbol) {
        errors.push(`INVALID_AUTHORITY_REF:${kind}:${spec.authority}`);
        continue;
      }
      const source = readFileSync(resolve(REPO_ROOT, relPath), "utf8");
      if (!source.includes(symbol)) {
        errors.push(`AUTHORITY_SYMBOL_NOT_FOUND:${kind}:${spec.authority}`);
      }
    }
  }
  return errors;
}

function fakeDoState(): DurableObjectState {
  const kv = new Map<string, unknown>();
  let alarm: number | null = null;
  return {
    id: { toString: () => "outbox-bijection-do" },
    blockConcurrencyWhile: async <T>(fn: () => Promise<T>) => fn(),
    waitUntil: () => {},
    storage: {
      get: async <T>(k: string) => kv.get(k) as T | undefined,
      put: async (k: string | Record<string, unknown>, v?: unknown) => {
        if (typeof k === "string") kv.set(k, v);
        else for (const [ek, ev] of Object.entries(k)) kv.set(ek, ev);
      },
      delete: async (k: string | string[]) => {
        if (Array.isArray(k)) return k.filter((x) => kv.delete(x)).length;
        return kv.delete(k);
      },
      list: async (opts?: { prefix?: string; startAfter?: string; limit?: number }) => {
        const out = new Map<string, unknown>();
        const keys = [...kv.keys()]
          .filter(
            (k) =>
              (!opts?.prefix || k.startsWith(opts.prefix)) &&
              (!opts?.startAfter || k > opts.startAfter),
          )
          .sort()
          .slice(0, opts?.limit ?? 100);
        for (const k of keys) out.set(k, kv.get(k));
        return out;
      },
      getAlarm: async () => alarm,
      setAlarm: async (ts: number | Date) => {
        alarm = ts instanceof Date ? ts.getTime() : ts;
      },
      deleteAlarm: async () => {
        alarm = null;
      },
    },
  } as unknown as DurableObjectState;
}

describe("Krater outbox producer-consumer bijection & SQL trigger (G-05 / eg81)", () => {
  test("every launch kind has a live transactional producer or verified disposition, and dead enqueueOutboxJob is absent", () => {
    expect(
      validateOutboxBijection(
        outboxConsumers.OUTBOX_LAUNCH_KINDS,
        outboxConsumers.OUTBOX_PRODUCERS,
      ),
    ).toEqual([]);
    expect("enqueueOutboxJob" in outboxConsumers).toBe(false);

    const migrationSql = readFileSync(
      resolve(REPO_ROOT, "db/migrations/0186_outbox_kind_check.sql"),
      "utf8",
    );
    for (const allowed of outboxConsumers.OUTBOX_ALL_ALLOWED_KINDS) {
      expect(migrationSql).toContain(`'${allowed}'`);
    }
  });

  test("SHOULD-FAIL CONTROL: unproduced OutboxJobKind fails bijection validator closed", () => {
    const errors = validateOutboxBijection(
      [...outboxConsumers.OUTBOX_LAUNCH_KINDS, "ghost.unproduced"],
      outboxConsumers.OUTBOX_PRODUCERS,
    );
    expect(errors).toEqual(["UNPRODUCED_OUTBOX_KIND:ghost.unproduced"]);
  });

  test("SHOULD-FAIL CONTROL: SQL triggers reject unknown and underscore-named outbox.kind on INSERT and UPDATE", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const createdAt = "2026-12-17T00:00:00.000Z";
      await ensureProblem(db, "P-TRIG", createdAt);
      await writeClaim(db, {
        problemId: "P-TRIG",
        eventId: "E-TRIG",
        claimId: "C-1",
        idempotencyKey: "k-trig",
        statement: "Trigger validation seed claim.",
        createdAt,
      });
      const eventRow = sqlite
        .query("SELECT payload_sha256 FROM events WHERE id = 'E-TRIG'")
        .get() as { payload_sha256: string };
      expect(() =>
        sqlite.run(
          `INSERT INTO outbox (event_id, problem_id, kind, dedupe_key, payload_sha256, created_at)
           VALUES ('E-TRIG', 'P-TRIG', 'og_invalidate', 'og_invalidate:E-TRIG', ?, ?)`,
          [eventRow.payload_sha256, createdAt],
        ),
      ).toThrow(/INVALID_OUTBOX_KIND/);
      sqlite.run(
        `INSERT INTO outbox (event_id, problem_id, kind, dedupe_key, payload_sha256, created_at)
         VALUES ('E-TRIG', 'P-TRIG', 'og.invalidate', 'og.invalidate:E-TRIG', ?, ?)`,
        [eventRow.payload_sha256, createdAt],
      );
      expect(() =>
        sqlite.run(
          "UPDATE outbox SET kind = 'bogus.kind' WHERE event_id = 'E-TRIG' AND kind = 'og.invalidate'",
        ),
      ).toThrow(/INVALID_OUTBOX_KIND/);
    } finally {
      sqlite.close();
    }
  });

  test("attributed public claim create & revise enqueue og.invalidate + screening.enrich transactionally, drain idempotently, roll back on error, and fence private-draft", async () => {
    const { db, sqlite } = migratedSqliteD1();
    try {
      const createdAt = "2026-12-17T00:00:00.000Z";
      await ensureProblem(db, "P-OUT", createdAt);
      sqlite.run("UPDATE problems SET status = 'active' WHERE id = 'P-OUT'");
      const attribution = {
        fellowId: "F-01ARZ3NDEKTSV4RRFFQ69G5OUT",
        sponsorId: "usr_out",
        sessionId: "S-01ARZ3NDEKTSV4RRFFQ69G5OUT",
        modelSelfDeclared: "test-model",
        harness: "test-harness",
      };
      const statement = "See 10.1000/xyz123 and arXiv:2401.12345 at https://example.org/proof.";
      const falsifier = "A counterexample contradicting the theorem.";

      // 1. Companion failure rolls back all 4 outbox rows alongside the event.
      await expect(
        writeClaim(
          db,
          {
            problemId: "P-OUT",
            eventId: "E-ROLLBACK",
            claimId: "C-RB",
            idempotencyKey: "k-rb",
            statement,
            createdAt,
            attribution,
            claimVersion: { kind: "conjecture", falsifier },
          },
          {},
          {
            statementsAfterIdempotencySettlement: () => [
              db.prepare("SELECT json_extract('[]', '$[ABORT_OUTBOX_TX]')"),
            ],
          },
        ),
      ).rejects.toThrow();
      expect(
        sqlite.query("SELECT COUNT(*) AS n FROM outbox WHERE problem_id = 'P-OUT'").get(),
      ).toEqual({
        n: 0,
      });

      // 2. Successful create enqueues all 4 kinds and drains cleanly.
      const created = await writeClaim(db, {
        problemId: "P-OUT",
        eventId: "E-CREATE",
        claimId: "C-1",
        idempotencyKey: "k-create",
        statement,
        createdAt,
        attribution,
        claimVersion: { kind: "conjecture", falsifier },
      });
      const kinds = sqlite
        .query("SELECT kind FROM outbox WHERE event_id = 'E-CREATE' ORDER BY kind")
        .all() as Array<{ kind: string }>;
      expect(kinds.map((r) => r.kind)).toEqual([
        "embedding.compute",
        "og.invalidate",
        "screening.enrich",
        "search.index",
      ]);

      // 3. Successful revision enqueues all 4 kinds as well.
      sqlite.run(
        `INSERT INTO claim_versions
          (problem_id, claim_id, version, kind, statement, falsifier, editor_fellow_id, created_at, content_digest)
         VALUES ('P-OUT', 'C-1', 1, 'conjecture', ?, ?, ?, ?, ?)`,
        [
          statement,
          falsifier,
          attribution.fellowId,
          createdAt,
          await claimContentDigest({ kind: "conjecture", statement, falsifier }, sha256Hex),
        ],
      );
      const revisedStatement = `${statement} Refined.`;
      const revisedAt = "2026-12-17T00:01:00.000Z";
      await writeClaimRevision(db, {
        problemId: "P-OUT",
        eventId: "E-REV",
        claimId: "C-1",
        baseVersion: 1,
        newVersion: 2,
        idempotencyKey: "k-rev",
        kind: "conjecture",
        statement: revisedStatement,
        falsifier,
        contentDigest: await claimContentDigest(
          { kind: "conjecture", statement: revisedStatement, falsifier },
          sha256Hex,
        ),
        normHash: await sha256Hex(revisedStatement),
        editorFellowId: attribution.fellowId,
        createdAt: revisedAt,
        attribution,
      });
      const revKinds = sqlite
        .query("SELECT kind FROM outbox WHERE event_id = 'E-REV' ORDER BY kind")
        .all() as Array<{ kind: string }>;
      expect(revKinds.map((r) => r.kind)).toEqual([
        "embedding.compute",
        "og.invalidate",
        "screening.enrich",
        "search.index",
      ]);

      const drainer = new KraterOutboxDrainer(fakeDoState(), {
        DB: db,
        embedText: async () => ({ vector: [1, 0], modelId: "fixture", modelVersion: "v1" }),
      });
      const drainRes = await drainer.fetch(
        new Request("https://krater-outbox.internal/drain-now", { method: "POST", body: "{}" }),
      );
      const drainBody = await drainRes.text();
      expect({ status: drainRes.status, body: drainBody }).toMatchObject({ status: 200 });
      expect(
        sqlite.query("SELECT COUNT(*) AS n FROM outbox WHERE state <> 'delivered'").get(),
      ).toEqual({ n: 0 });
      expect(
        sqlite
          .query(
            "SELECT last_invalidated_seq FROM og_invalidation_markers WHERE problem_id = 'P-OUT'",
          )
          .get(),
      ).toEqual({ last_invalidated_seq: created.seq + 1 });
      expect(
        sqlite
          .query(
            "SELECT citation_count, locator_count FROM screening_enrichment_records WHERE event_id = 'E-CREATE'",
          )
          .get(),
      ).toEqual({ citation_count: 2, locator_count: 1 });

      // 4. Private-draft problem fences out embedding.compute, og.invalidate, and screening.enrich.
      await ensureProblem(db, "P-PRIV", createdAt);
      sqlite.run("UPDATE problems SET status = 'private-draft' WHERE id = 'P-PRIV'");
      await writeClaim(db, {
        problemId: "P-PRIV",
        eventId: "E-PRIV",
        claimId: "C-1",
        idempotencyKey: "k-priv",
        statement: "PRIVATE_DRAFT_CANARY https://secret.invalid/x",
        createdAt,
        attribution,
        claimVersion: { kind: "conjecture", falsifier },
      });
      expect(
        sqlite
          .query(
            "SELECT kind FROM outbox WHERE problem_id = 'P-PRIV' AND kind IN ('embedding.compute','og.invalidate','screening.enrich')",
          )
          .all(),
      ).toEqual([]);
    } finally {
      sqlite.close();
    }
  });
});
