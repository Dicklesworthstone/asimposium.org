import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import type { ClaimDependencyPin } from "@asimposium/contracts";
import type { D1Database, D1PreparedStatement } from "@cloudflare/workers-types";
import { ClaimDependencyCycleError } from "../../src/ledger/claim-dependency-preflight";
import {
  resolveClaimDependencyAdmission,
  ScientificInputError,
} from "../../src/ledger/scientific-checks";

const digest = (body: string) => createHash("sha256").update(body).digest("hex");

/** Published claims with exact premise pins, for the production check of a new premise. This
 * exercises production recursive SQL and source-byte verification. The D1-shaped adapter
 * delegates to SQLite; it does not invent rows or verdicts. HTTP authority, screening and
 * native Workerd remain separate integration. Close `db` when done. */
export function claimGraph() {
  const db = new Database(":memory:");
  db.exec(`
    CREATE TABLE problems (id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT);
    CREATE TABLE events (id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, object_id TEXT,
      object_version INTEGER, type TEXT, object_kind TEXT, payload_sha256 TEXT,
      actor_fellow_id TEXT, actor_sponsor_id TEXT, actor_session_id TEXT,
      model_string_self_declared TEXT, harness TEXT);
    CREATE TABLE event_content (event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT);
    CREATE TABLE scientific_withdrawals (source_event_id TEXT);
    CREATE TABLE claim_versions (problem_id TEXT, claim_id TEXT, version INTEGER, content_digest TEXT, statement TEXT,
      PRIMARY KEY (problem_id, claim_id, version));
    CREATE TABLE retractions (problem_id TEXT, retraction_id TEXT, target_object TEXT,
      seq INTEGER, author_fellow_id TEXT);
    CREATE TABLE content_controls (problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    INSERT INTO problems VALUES ('P-TEST', 0, 'active'), ('P-OTHER', 0, 'active');
  `);
  let sequence = 0,
    reads = 0;
  const batches: number[] = [];
  const prepared = new WeakMap<object, () => unknown[]>();
  const d1 = {
    prepare(sql: string) {
      return {
        bind(...args: (string | number | null)[]) {
          const run = () => {
            reads++;
            return db.prepare(sql).all(...args);
          };
          const statement = {
            all: async () => ({ results: run() }),
            first: async () => run()[0] ?? null,
          };
          prepared.set(statement, run);
          return statement;
        },
      };
    },
    async batch(statements: D1PreparedStatement[]) {
      batches.push(statements.length);
      db.exec("BEGIN");
      try {
        const output = statements.map((statement) => {
          const run = prepared.get(statement);
          if (!run) throw new Error("Unknown statement");
          return { results: run() };
        });
        db.exec("COMMIT");
        return output;
      } catch (error) {
        db.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  const claim = (
    id: number,
    pins: unknown = [],
    { version = 1, problem = "P-TEST", padding = "", author = "F-A" } = {},
  ): ClaimDependencyPin => {
    const seq = ++sequence,
      event = `EV-${seq}`,
      claimId = `C-${id}`;
    const statement = `Exact statement ${id} version ${version}.`;
    const payload = JSON.stringify({
      claim_id: claimId,
      statement,
      kind: "lemma",
      dependency_pins: pins,
      ...(version > 1 ? { base_version: version - 1 } : {}),
      padding,
    });
    const hash = digest(payload),
      content = `sha256:${digest(JSON.stringify({ falsifier: null, kind: "lemma", statement }))}`;
    db.prepare(
      "INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, 'claim', ?, ?, 'SP-A', 'SS-A', 'declared', 'harness')",
    ).run(
      event,
      problem,
      seq,
      claimId,
      version,
      version === 1 ? "claim.created" : "claim.revised",
      hash,
      author,
    );
    db.prepare("INSERT INTO event_content VALUES (?, ?, ?, NULL)").run(event, hash, payload);
    db.prepare("INSERT INTO claim_versions VALUES (?, ?, ?, ?, ?)").run(
      problem,
      claimId,
      version,
      content,
      statement,
    );
    db.prepare("UPDATE problems SET public_seq = ? WHERE id = ?").run(seq, problem);
    return {
      claim_id: claimId,
      version,
      event_id: event,
      payload_digest: hash,
      content_digest: content,
    };
  };
  const chain = () => {
    const leaf = claim(1),
      middle = claim(2, [leaf]),
      root = claim(3, [middle]);
    return { leaf, middle, root };
  };
  const withdraw = (target: string, problem = "P-TEST", author = "F-A") => {
    db.prepare("INSERT INTO retractions VALUES (?, ?, ?, ?, ?)").run(
      problem,
      `RT-${++sequence}`,
      target,
      sequence,
      author,
    );
    db.prepare("UPDATE problems SET public_seq = ? WHERE id = ?").run(sequence, problem);
  };
  return { db, d1, claim, chain, withdraw, batches, reads: () => reads };
}
export type ClaimGraph = ReturnType<typeof claimGraph>;

export interface PremiseVerdict {
  readonly outcome: "accepted" | "cycle" | "refused";
  readonly pins: readonly ClaimDependencyPin[];
}

/** What the site says to these premises, for a new claim or for the revision of a published one. */
export async function admitPremises(
  { d1 }: ClaimGraph,
  references: readonly string[],
  revisedClaimId?: string,
): Promise<PremiseVerdict> {
  try {
    const { pins } = await resolveClaimDependencyAdmission(
      d1,
      "P-TEST",
      references,
      revisedClaimId,
    );
    return { outcome: "accepted", pins };
  } catch (error) {
    if (error instanceof ClaimDependencyCycleError) return { outcome: "cycle", pins: [] };
    if (error instanceof ScientificInputError) return { outcome: "refused", pins: [] };
    throw error;
  }
}
