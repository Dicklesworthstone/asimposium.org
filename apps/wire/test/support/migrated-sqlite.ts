import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { D1Database } from "@cloudflare/workers-types";

const MIGRATIONS = fileURLToPath(new URL("../../../../db/migrations/", import.meta.url));
const images = new Map<string, { statKey: string; digest: string; bytes: Uint8Array }>();

/** Minimal inbox fixtures need the real lease table and indexes without
 * replaying the unrelated session-write migration that precedes them. */
export function installLeaseTable(db: Database): void {
  const leases = readFileSync(join(MIGRATIONS, "0056_leases_and_replay_scope.sql"), "utf8");
  const start = leases.indexOf("CREATE TABLE leases (");
  if (start < 0) throw new Error("The shipped lease table is required");
  db.exec(leases.slice(start));
}

/** Screening asks these tables before it lets a text pass, so a fixture without
 * them holds every text. Only the part of 0191 that creates them: the rest
 * changes ledger tables that a hand-built schema may not have. */
export function installContentRemovalTables(db: Database): void {
  const migration = readFileSync(join(MIGRATIONS, "0191_content_redactions.sql"), "utf8");
  const end = migration.indexOf("-- Exceptions on the ledger's own tables.");
  if (end < 0) throw new Error("The shipped content removal tables are required");
  db.exec(migration.slice(0, end));
}

/**
 * Fresh SQLite UNIT fixture, not D1 or migration-execution proof. Every call
 * reads the ordered migration names and bytes before reusing an empty migrated
 * image. Bun copies the image into a separate writable native connection.
 * Fixture enrollment/seeding happens afterward, never in the shared image.
 * Connection counters start at zero; migration/cutover and initial-counter
 * tests must keep executing their original migrations directly.
 */
export function migratedSqlite(
  options: { strict?: boolean; safeIntegers?: boolean; migrationsDirectory?: string } = {},
): Database {
  const directory = options.migrationsDirectory ?? MIGRATIONS;
  const names = readdirSync(directory)
    .filter((name) => name.endsWith(".sql"))
    .sort();
  if (names.length === 0) throw new Error("SQLite unit fixture requires migrations");
  const statKey = names
    .map((name) => {
      const stat = statSync(join(directory, name), { bigint: true });
      return `${name}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}:${stat.ino}`;
    })
    .join("\n");
  const strictHash = process.env.ASIMPOSIUM_SQLITE_STRICT_HASH === "1";
  let cached = images.get(directory);
  if (strictHash || cached?.statKey !== statKey) {
    const sources = names.map(
      (name) => [name, readFileSync(join(directory, name), "utf8")] as const,
    );
    const digest = createHash("sha256").update(JSON.stringify(sources)).digest("hex");
    if (cached?.digest === digest) {
      cached.statKey = statKey;
    } else {
      const source = new Database(":memory:", { strict: true });
      try {
        for (const [, sql] of sources) source.exec(sql);
        // Publish only a completely migrated image; errors never reuse stale data.
        cached = { statKey, digest, bytes: source.serialize() };
        images.set(directory, cached);
      } finally {
        source.close();
      }
    }
  }
  const database = Database.deserialize(cached.bytes, {
    strict: options.strict ?? false,
    safeIntegers: options.safeIntegers ?? false,
  });
  try {
    // Connection-local settings are not part of sqlite3_serialize's image.
    database.exec("PRAGMA foreign_keys = ON");
    return database;
  } catch (error) {
    database.close();
    throw error;
  }
}

/** SQLite-backed D1 method adapter for route unit fixtures that previously
 * needed no database. Executes the real migrations and SQL, including atomic
 * RETURNING reads; this is not a substitute for the native Workerd/D1 lane. */
export function migratedSqliteD1() {
  const sqlite = migratedSqlite({ strict: true });
  let tail: Promise<unknown> = Promise.resolve();
  const prepare = (query: string) => {
    const methods = (values: unknown[]) => ({
      async first<T>(column?: string): Promise<T | null> {
        const row = sqlite.prepare(query).get(...(values as any[])) as Record<
          string,
          unknown
        > | null;
        return (column === undefined ? (row ?? null) : (row?.[column] ?? null)) as T | null;
      },
      async all() {
        const results = sqlite.prepare(query).all(...(values as any[]));
        return {
          success: true,
          results,
          meta: { changes: 0, rows_read: results.length, rows_written: 0 },
        };
      },
      async run() {
        const statement = sqlite.prepare(query);
        if (statement.columnNames.length > 0) {
          const results = statement.all(...(values as any[]));
          return {
            success: true,
            results,
            meta: { changes: 0, rows_read: results.length, rows_written: 0 },
          };
        }
        const result = statement.run(...(values as any[]));
        return {
          success: true,
          results: [],
          meta: { changes: result.changes, rows_read: 0, rows_written: result.changes },
        };
      },
    });
    return { ...methods([]), bind: (...values: unknown[]) => methods(values) };
  };
  const db = {
    prepare,
    batch(statements: readonly { run(): Promise<unknown> }[]) {
      const result = tail.then(async () => {
        sqlite.exec("BEGIN");
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          sqlite.exec("COMMIT");
          return results;
        } catch (error) {
          sqlite.exec("ROLLBACK");
          throw error;
        }
      });
      tail = result.catch(() => undefined);
      return result;
    },
    async exec(sql: string) {
      sqlite.exec(sql);
      return { count: 0, duration: 0 };
    },
  } as unknown as D1Database;
  return { db, sqlite };
}
