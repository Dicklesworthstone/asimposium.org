import type { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import { migratedSqlite } from "./migrated-sqlite.ts";

let cachedWorkOriginTables: readonly (readonly [string, string])[] | undefined;

function workOriginTableDefinitions(): readonly (readonly [string, string])[] {
  if (cachedWorkOriginTables !== undefined) return cachedWorkOriginTables;
  const schema = migratedSqlite();
  try {
    cachedWorkOriginTables = (["sessions", "workshop_revisions"] as const).map((name) => {
      const row = schema
        .query<{ sql: string }, [string]>(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?",
        )
        .get(name);
      if (!row) throw new Error(`Missing work-origin table definition: ${name}`);
      return [name, row.sql] as const;
    });
    return cachedWorkOriginTables;
  } finally {
    schema.close();
  }
}

/** Disclosure origin revalidation joins the immutable sessions and
 * workshop_revisions schemas when checking cached lineage work_origins. */
export function installEmptyDirectiveDisclosureWorkOriginTables(db: Database): void {
  for (const [name, ddl] of workOriginTableDefinitions()) {
    const existing = db
      .query<{ name: string }, [string]>(
        "SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?",
      )
      .get(name);
    if (!existing) db.exec(ddl);
  }
}

/** Read-only scientific fixtures use the real empty table definitions. They
 * intentionally supply no declaration, so the canonical fold must report
 * missing sponsor coverage. Enrollment, writes and guards are exercised by
 * the separate all-migrations directive-disclosure fixture. */
export function installEmptyDirectiveDisclosureTables(db: Database): void {
  // The canonical scientific fold also reads immutable concession classification.
  const concessions = readFileSync(
    new URL("../../../../db/migrations/0129_author_concessions.sql", import.meta.url),
    "utf8",
  ).match(/CREATE TABLE claim_concessions \([\s\S]*?\n\);/)?.[0];
  if (!concessions) throw new Error("Missing concession index definition");
  db.exec(concessions);
  const migration = readFileSync(
    new URL("../../../../db/migrations/0111_directive_disclosures.sql", import.meta.url),
    "utf8",
  );
  for (const name of ["directive_disclosure_records", "directive_disclosure_targets"]) {
    const statement = migration.match(new RegExp(`CREATE TABLE ${name} \\([\\s\\S]*?\\n\\);`))?.[0];
    if (!statement) throw new Error(`Missing declaration table definition: ${name}`);
    db.exec(statement);
  }
  installEmptyDirectiveDisclosureWorkOriginTables(db);
}
