import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { ProblemGovernanceEventSchema } from "@asimposium/contracts";

// Small provider fixtures use the same digest-bound admission as the SQL reader.
export function firstClaimAdmission(id: string) {
  const payload = JSON.stringify(
    ProblemGovernanceEventSchema.parse({
      action: "publish",
      acting_principal: { type: "sponsor", id: "usr_author" },
      source_fellow_id: "F-author",
      previous_status: "private-draft",
      previous_statement_version: 1,
      problem: {
        id,
        title: "Finite graph question",
        status: "sharpening",
        current_statement_version: 1,
        statement: "Does every finite tree have one fewer edge than vertices?",
        falsifier: "A finite tree with a different edge count.",
        motivation: "Establish the exact boundary of the counting invariant.",
        updated_at: "2026-09-07T00:00:00.000Z",
      },
    }),
  );
  const digest = createHash("sha256").update(payload).digest("hex");
  const event = `EV-${id}-admit`;
  return {
    id: event,
    type: "problem.admitted",
    problem_id: id,
    object_id: id,
    object_version: 1,
    seq: 1,
    public_seq: 1,
    payload_json: payload,
    payload_sha256: digest,
    content_sha256: digest,
    redacted_at: null,
  };
}

export const FIRST_CLAIM_CONTENT_TABLES = `
  CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT);
  CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY, provenance_json TEXT);`;

/** Place the admission at sequence one, before any seeded claim, so a caller
 * can exercise either the empty board at cut one or a later review target. */
export function seedFirstClaimAdmission(sql: Database, id: string) {
  const row = firstClaimAdmission(id);
  sql.query("UPDATE events SET seq=seq+1 WHERE problem_id=?").run(id);
  sql
    .query(`INSERT INTO events(id,problem_id,seq,type,object_kind,object_id,object_version,payload_sha256)
      VALUES(?,?,1,'problem.admitted','problem',?,1,?)`)
    .run(row.id, id, id, row.payload_sha256);
  sql
    .query("INSERT INTO event_content VALUES (?,?,?,NULL)")
    .run(row.id, row.payload_sha256, row.payload_json);
}
