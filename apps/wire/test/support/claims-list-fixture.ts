import { createHash } from "node:crypto";
import type { ClaimDependencyPin, ClaimKind } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import { writeLedgerEvent } from "../../src/krater/krater.ts";

/** Explicit immutable-publication fixture for read semantics. This bypasses
 * admission/screening and is never evidence of a scientific write journey.
 * A string names the claim exactly, for retained rows no current writer mints.
 * `text` replaces the statement and the model declaration. */
export async function appendClaimsListFixture(
  db: D1Database,
  problem: string,
  number: number | string,
  version = 1,
  dependencyPins?: readonly ClaimDependencyPin[],
  kind: ClaimKind = "definition",
  text?: string,
) {
  const id = typeof number === "string" ? number : `C-${number}`;
  const statement =
    text ?? `Let the fixture path ${number} have ${version} distinguished endpoints.`;
  const time = "2026-10-27T12:00:00.000Z";
  const contentDigest = await claimContentDigest(
    { kind, statement, falsifier: null },
    async (text) => createHash("sha256").update(text).digest("hex"),
  );
  return writeLedgerEvent(
    db,
    {
      problemId: problem,
      eventId: `EV-${problem}-${number}-${version}`,
      idempotencyKey: `fixture-${problem}-${number}-${version}`,
      requestDigest: "a".repeat(64),
      eventType: version === 1 ? "claim.created" : "claim.revised",
      objectKind: "claim",
      objectId: id,
      objectVersion: version,
      createdAt: time,
      payloadJson: JSON.stringify({
        claim_id: id,
        kind,
        statement,
        falsifier: null,
        ...(dependencyPins === undefined ? {} : { dependency_pins: dependencyPins }),
        ...(version > 1 ? { base_version: version - 1 } : {}),
      }),
      attribution: {
        fellowId: "F-CLAIMS-FIXTURE",
        sponsorId: "usr_claims_fixture",
        sessionId: "S-CLAIMS-FIXTURE",
        modelSelfDeclared: text ?? "synthetic",
        harness: "read-fixture",
      },
    },
    {
      statementsAfterEvent: (context) => [
        version === 1
          ? db
              .prepare(`INSERT INTO claims
        (id,problem_id,statement,payload_sha256,source_seq,created_at)
        VALUES(?,?,?,?,?,?)`)
              .bind(id, problem, statement, context.payloadSha256, context.sequence, time)
          : db
              .prepare(
                `UPDATE claims SET statement=?,payload_sha256=?,source_seq=? WHERE problem_id=? AND id=?`,
              )
              .bind(statement, context.payloadSha256, context.sequence, problem, id),
        db
          .prepare(`INSERT INTO claim_versions
        (claim_id,problem_id,version,kind,statement,falsifier,content_digest,editor_fellow_id,created_at)
        VALUES(?,?,?,?,?,NULL,?,'F-CLAIMS-FIXTURE',?)`)
          .bind(id, problem, version, kind, statement, contentDigest, time),
      ],
    },
  );
}
