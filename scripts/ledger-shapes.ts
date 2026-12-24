#!/usr/bin/env bun
/**
 * Which shapes do the stored events of one database have? The ledger is never rewritten, so every
 * shape that was ever stored has to stay readable. The receipt goes to standard output and holds
 * only event types, field names, JSON types and counts, never a value. Events that are private,
 * hidden or removed are only counted. This runs one SELECT and writes nothing.
 *
 * bun scripts/ledger-shapes.ts --database <name> --config <wrangler file>
 */
import { spawnSync } from "node:child_process";
import { parseArgs } from "node:util";
import { eventContentHiddenSql } from "../apps/wire/src/krater/public-content.ts";

export interface LedgerShape {
  readonly type: string;
  readonly object_kind: string;
  /** Tells old and new reviews apart. */
  readonly independence_policy: string | null;
  /** `path type`, for example `target_refs[] text`. Null: the stored text is no JSON. */
  readonly fields: readonly string[] | null;
  readonly events: number;
}

export interface LedgerShapeReceipt {
  readonly events: number;
  readonly not_public: number;
  readonly shapes: readonly LedgerShape[];
}

interface Row {
  readonly type: string;
  readonly object_kind: string;
  readonly not_public: number;
  readonly independence_policy: string | null;
  readonly fields: string | null;
  readonly events: number;
}

const PUBLIC_SQL = `(p.public_seq IS NOT NULL AND e.seq <= p.public_seq
  AND p.status <> 'private-draft' AND c.payload_json IS NOT NULL AND c.redacted_at IS NULL
  AND NOT ${eventContentHiddenSql("e")})`;

export const LEDGER_SHAPES_SQL = `WITH stored AS (
  SELECT e.type, e.object_kind, CASE WHEN ${PUBLIC_SQL} THEN c.payload_json END AS payload,
    NOT ${PUBLIC_SQL} AS not_public
  FROM events e
  LEFT JOIN event_content c ON c.event_id = e.id
  LEFT JOIN problems p ON p.id = e.problem_id
), shaped AS (
  SELECT type, object_kind, not_public,
    CASE WHEN json_valid(payload) THEN json_extract(payload, '$.independence_policy') END
      AS independence_policy,
    CASE WHEN json_valid(payload) THEN (
      SELECT group_concat(field, char(10)) FROM (
        SELECT DISTINCT tree.fullkey || ' ' || tree.type AS field
        FROM json_tree(CASE WHEN json_valid(payload) THEN payload ELSE 'null' END) tree
        ORDER BY 1)) END AS fields
  FROM stored
)
SELECT type, object_kind, not_public, independence_policy, fields, COUNT(*) AS events
FROM shaped GROUP BY 1, 2, 3, 4, 5 ORDER BY 1, 2, 3, 4, 5`;

const TYPES: Readonly<Record<string, string>> = {
  ...{ array: "array", object: "object", text: "text", integer: "integer", real: "real" },
  ...{ null: "null", true: "boolean", false: "boolean" },
};

/** One list position is like the next, and a name that is no plain word might be a value. */
function fieldOf(line: string): string {
  const end = line.lastIndexOf(" ");
  const type = TYPES[line.slice(end + 1)];
  if (type === undefined) return "(odd name)";
  const path = line
    .slice(1, end)
    .replace(/\[[0-9]+\]/g, "[]")
    // SQLite quotes a name with an underscore.
    .replace(/\."([A-Za-z0-9_]{1,64})"/g, ".$1")
    .replace(/^\./, "");
  if (path === "") return `(whole) ${type}`;
  return /^[A-Za-z0-9_]{1,64}(?:\[\]|\.[A-Za-z0-9_]{1,64})*$/.test(path)
    ? `${path} ${type}`
    : `(odd name) ${type}`;
}

const TAG = /^[A-Za-z0-9._-]{1,64}$/;

export function ledgerShapeReceipt(rows: readonly Row[]): LedgerShapeReceipt {
  const shapes = new Map<string, LedgerShape>();
  let events = 0;
  let notPublic = 0;
  for (const row of rows) {
    events += row.events;
    if (row.not_public !== 0) {
      notPublic += row.events;
      continue;
    }
    const tag = row.independence_policy;
    const shape = {
      type: row.type,
      object_kind: row.object_kind,
      independence_policy: tag === null || TAG.test(tag) ? tag : "(odd tag)",
      fields: row.fields === null ? null : [...new Set(row.fields.split("\n").map(fieldOf))].sort(),
    };
    const key = JSON.stringify(shape);
    shapes.set(key, { ...shape, events: (shapes.get(key)?.events ?? 0) + row.events });
  }
  return { events, not_public: notPublic, shapes: [...shapes.values()] };
}

function main(): void {
  const { values } = parseArgs({
    options: { database: { type: "string" }, config: { type: "string" } },
  });
  if (!values.database || !values.config) {
    console.error("usage: bun scripts/ledger-shapes.ts --database <name> --config <wrangler file>");
    process.exit(64);
  }
  const done = spawnSync(
    "bunx",
    [
      ...["--bun", "wrangler", "d1", "execute", values.database, "--remote", "--json", "--yes"],
      ...["--config", values.config, "--command", LEDGER_SHAPES_SQL],
    ],
    { encoding: "utf8", maxBuffer: 64 * 1024 * 1024 },
  );
  if (done.status !== 0) {
    console.error(
      `The database did not answer (exit ${done.status}). ${done.stderr.slice(0, 600)}`,
    );
    process.exit(1);
  }
  const [answer] = JSON.parse(done.stdout) as { readonly results: readonly Row[] }[];
  console.log(JSON.stringify(ledgerShapeReceipt(answer!.results), null, 2));
}

if (import.meta.main) main();
