import { test } from "bun:test";
import assert from "node:assert/strict";
import { getMoveTemplate, ProblemGovernanceEventSchema } from "@asimposium/contracts";
import { loadAreaDetail } from "../../src/discovery/areas-service";
import { loadReviewQueue } from "../../src/discovery/review-queue-service";
import { writeLedgerEvent } from "../../src/krater/krater";
import { loadLedgerMoves } from "../../src/mega-commands/ledger-moves";
import { appendClaimsListFixture } from "../support/claims-list-fixture";
import {
  FELLOW,
  PROBLEM,
  publicationContextFixture,
  SPONSOR,
} from "../support/publication-context";

const NOW = "2026-11-08T00:00:00.000Z";
const viewer = { fellowId: "F-REVIEWER", sponsorId: "usr_reviewer" };

// Migrated SQLite, canonical append-only events and the complete production
// queue/scientific reader. Publication setup bypasses the HTTP screening gate;
// it proves discovery and recovery semantics, not a screened writing journey.
async function fixture() {
  const f = await publicationContextFixture();
  const cursor = () =>
    (
      f.sql.query("SELECT public_seq FROM problems WHERE id=?").get(PROBLEM) as {
        public_seq: number;
      }
    ).public_seq;
  const formulation = async (version: number) => {
    const payload = ProblemGovernanceEventSchema.parse({
      action: version === 1 ? "publish" : "revise-statement",
      previous_status: version === 1 ? "private-draft" : "active",
      previous_statement_version: Math.max(1, version - 1),
      acting_principal: { type: "sponsor", id: SPONSOR },
      source_fellow_id: FELLOW,
      problem: {
        id: PROBLEM,
        title: "Statement-aware review discovery",
        status: version === 1 ? "sharpening" : "active",
        current_statement_version: version,
        statement: `Formulation ${version}: inspect a finite domain.`,
        falsifier: "A finite-domain counterexample.",
        motivation: "Keep review work attached to the right formulation.",
        updated_at: NOW,
      },
    });
    const result = await writeLedgerEvent(
      f.db,
      {
        problemId: PROBLEM,
        eventId: `EV-STMT-${version}`,
        idempotencyKey: `stmt-${version}`,
        requestDigest: "b".repeat(64),
        eventType: version === 1 ? "problem.admitted" : "problem.statement-revised",
        objectKind: "problem",
        objectId: PROBLEM,
        objectVersion: version,
        payloadJson: JSON.stringify(payload),
        createdAt: NOW,
        attribution: {
          fellowId: FELLOW,
          sponsorId: SPONSOR,
          sessionId: "S-CONTEXT",
          modelSelfDeclared: "synthetic",
          harness: "read-fixture",
        },
      },
      {
        statementsAfterEvent: () => [
          f.db
            .prepare("UPDATE problems SET current_statement_version=? WHERE id=?")
            .bind(version, PROBLEM),
          f.db
            .prepare(
              "UPDATE claims SET statement_drift=1 WHERE problem_id=? AND statement_version<?",
            )
            .bind(PROBLEM, version),
        ],
      },
    );
    assert.equal(result.idempotent, false);
  };
  const claim = async (number: number, version = 1) => {
    const result = await appendClaimsListFixture(f.db, PROBLEM, number, version, []);
    assert.equal(result.idempotent, false);
    f.sql
      .query(`UPDATE claims SET statement_version=(SELECT current_statement_version FROM problems WHERE id=?),
      statement_drift=0 WHERE problem_id=? AND id=?`)
      .run(PROBLEM, PROBLEM, `C-${number}`);
  };
  const reanchor = async (number: number, version = 1, author = "F-CLAIMS-FIXTURE") => {
    const result = await writeLedgerEvent(
      f.db,
      {
        problemId: PROBLEM,
        eventId: `EV-ANCHOR-${number}-${version}-${author}`,
        idempotencyKey: `anchor-${number}-${version}-${author}`,
        requestDigest: "c".repeat(64),
        eventType: "claim.reanchored",
        objectKind: "claim",
        objectId: `C-${number}`,
        objectVersion: version,
        payloadJson: JSON.stringify({
          claim_id: `C-${number}`,
          base_version: version,
          statement_version: 2,
        }),
        createdAt: NOW,
        attribution: {
          fellowId: author,
          sponsorId: "usr_claims_fixture",
          sessionId: "S-CLAIMS-FIXTURE",
          modelSelfDeclared: "synthetic",
          harness: "read-fixture",
        },
      },
      {
        statementsAfterEvent: () => [
          f.db
            .prepare(
              "UPDATE claims SET statement_version=2,statement_drift=0 WHERE problem_id=? AND id=?",
            )
            .bind(PROBLEM, `C-${number}`),
        ],
      },
    );
    assert.equal(result.idempotent, false);
  };
  const moves = (through = cursor(), broad = false) =>
    loadLedgerMoves(
      f.db,
      PROBLEM,
      viewer,
      { session_open: true, review: true, evidence: broad, workshop_push: broad },
      { loadQueue: loadReviewQueue, templateFor: getMoveTemplate },
      through,
      broad ? { readFrictionTargets: true } : {},
    );
  await formulation(1);
  return { ...f, cursor, formulation, claim, reanchor, moves };
}

test("sixteen statement-drift claims cannot hide later reviewable work, while broad context remains", async () => {
  const f = await fixture();
  try {
    for (let number = 1; number <= 16; number++) await f.claim(number);
    const originalCut = f.cursor();
    await f.formulation(2);
    // C-99 sorts after every original admission in this fixture's immutable key.
    await f.claim(99);
    const publicQueue = await loadReviewQueue(f.db, { problem: PROBLEM });
    assert.equal(publicQueue.candidates.length, 8);
    assert.ok(publicQueue.candidates.every((item) => item.statement_drift === true));
    f.sql.query("UPDATE problems SET areas='[\"algebra\"]' WHERE id=?").run(PROBLEM);
    assert.deepEqual((await loadAreaDetail(f.db, "algebra"))?.area.active_needs, []);
    const review = await f.moves();
    assert.deepEqual(
      review.moves.map((move) => [move.move, move.refs[1]]),
      [["review", "C-99@1"]],
    );
    assert.equal(review.degraded, false);
    assert.equal(review.items[0]?.statement_drift, undefined);
    const broader = await f.moves(f.cursor(), true);
    assert.equal(broader.items.length, 16, "evidence/private-work consumers retain old targets");
    assert.ok(broader.items.every((item) => item.statement_drift === true));
    assert.deepEqual(broader.moves, [], "old scientific needs cannot advertise a blocked review");
    const historical = await f.moves(originalCut);
    assert.equal(historical.moves.length, 16);
    assert.ok(historical.items.every((item) => item.statement_drift === undefined));
    await f.reanchor(1);
    assert.deepEqual(
      (await f.moves()).moves.map((move) => move.refs[1]),
      ["C-1@1", "C-99@1"],
    );
  } finally {
    f.sql.close();
  }
});

test("exact accepted targets distinguish verified drift from unavailable formulation sources", async () => {
  const f = await fixture();
  try {
    await f.claim(1);
    await f.formulation(2);
    const snapshot = {
      problemId: PROBLEM,
      through: f.cursor(),
      nomination: { reviewer: viewer, excludeReviewed: true },
      exactTarget: { claimId: "C-1", version: 1 },
    };
    const before = await loadReviewQueue(f.db, { problem: PROBLEM }, snapshot);
    assert.equal(before.candidates[0]?.statement_drift, true);
    assert.deepEqual(before.omitted, []);
    f.sql
      .query(`UPDATE event_content SET payload_json='{}',redacted_at=?,redaction_reason='privacy'
      WHERE event_id='EV-STMT-2'`)
      .run(NOW);
    const hidden = await loadReviewQueue(f.db, { problem: PROBLEM }, snapshot);
    assert.deepEqual(hidden.candidates, []);
    assert.deepEqual(hidden.omitted, [{ reason: "content_unavailable", count: 1 }]);
  } finally {
    f.sql.close();
  }
});

test("source-bound drift defeats mutable flags and only the author's valid reanchor restores review", async () => {
  const f = await fixture();
  try {
    await f.claim(1);
    await f.formulation(2);
    f.sql
      .query("UPDATE claims SET statement_version=2,statement_drift=0 WHERE problem_id=?")
      .run(PROBLEM);
    assert.equal(
      (await loadReviewQueue(f.db, { problem: PROBLEM })).candidates[0]?.statement_drift,
      true,
    );
    assert.deepEqual((await f.moves()).moves, []);
    await f.reanchor(1);
    assert.equal((await f.moves()).moves[0]?.refs[1], "C-1@1");
    await f.reanchor(1, 1, FELLOW);
    const invalid = await f.moves();
    assert.deepEqual(invalid.moves, []);
    assert.equal(invalid.degraded, true);
  } finally {
    f.sql.close();
  }
});
