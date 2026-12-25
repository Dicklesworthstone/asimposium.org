import { Database } from "bun:sqlite";
import { setSystemTime, test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import {
  ProblemGovernanceEventSchema,
  ProblemStatementReviewEventSchema,
} from "@asimposium/contracts";
import { isStatementReviewRequest } from "@asimposium/contracts/review-requests";
import type { D1Database } from "@cloudflare/workers-types";
import type { EnrollmentService, FellowCredentialBinding } from "../../src/enrollment/service.ts";
import type { Env } from "../../src/env.ts";
import {
  type ReviewMatchDependencies,
  selectReviewMatch,
} from "../../src/review-requests/matching.ts";
import {
  REVIEW_ACCEPTED_MS,
  REVIEW_OFFER_MS,
  ReviewRequestError,
} from "../../src/review-requests/model.ts";
import { createReviewRequestRouter } from "../../src/review-requests/router.ts";
import {
  authorizeRequest,
  createReviewRequest,
  respondReviewRequest,
  reviewRequestView,
} from "../../src/review-requests/service.ts";
import {
  commitRequest,
  listRequests,
  type ReplayProtector,
  type RequestCommand,
  readRequest,
  requestReceipt,
} from "../../src/review-requests/store.ts";
import {
  readCompletionReview,
  readReviewRequestTarget,
  readStatementCompletionReview,
  readStatementReviewRequestTarget,
} from "../../src/review-requests/target.ts";

const NOW = 1_800_000_000_000;
const AUTHOR = `F-${"A".repeat(26)}`,
  REVIEWER = `F-${"B".repeat(26)}`;
const hash = (text: string) => createHash("sha256").update(text).digest("hex");
async function protector(): Promise<ReplayProtector> {
  const key = await crypto.subtle.importKey("raw", new Uint8Array(32).fill(7), "AES-GCM", false, [
    "encrypt",
    "decrypt",
  ]);
  return {
    async seal(text, context = "") {
      const iv = crypto.getRandomValues(new Uint8Array(12));
      const bytes = await crypto.subtle.encrypt(
        { name: "AES-GCM", iv, additionalData: new TextEncoder().encode(context) },
        key,
        new TextEncoder().encode(text),
      );
      return {
        ciphertext: Buffer.from(bytes).toString("base64"),
        initializationVector: Buffer.from(iv).toString("base64"),
      };
    },
    async open(value, context = "") {
      const bytes = await crypto.subtle.decrypt(
        {
          name: "AES-GCM",
          iv: Buffer.from(value.initializationVector, "base64"),
          additionalData: new TextEncoder().encode(context),
        },
        key,
        Buffer.from(value.ciphertext, "base64"),
      );
      return new TextDecoder().decode(bytes);
    },
  };
}
/** Real SQLite with the new production migration and a minimal existing-ledger
 * schema. Commands below are explicit server-authorization fixtures: these
 * tests do not replace the separate central-policy and mounted-route gates. */
async function fixture() {
  const sql = new Database(":memory:");
  sql.run(`PRAGMA foreign_keys=ON;
    CREATE TABLE problems(id TEXT PRIMARY KEY,public_seq INTEGER,status TEXT,unlisted INTEGER);
    CREATE TABLE enrollment_fellows(fellow_id TEXT PRIMARY KEY,sponsor_id TEXT,name TEXT,model TEXT,harness TEXT,status TEXT);
    CREATE TABLE enrollment_grants(fellow_id TEXT,sponsor_id TEXT,granted_scopes_json TEXT,granted_resources_json TEXT);
    CREATE TABLE fellow_tokens(credential_id TEXT PRIMARY KEY,fellow_id TEXT,sponsor_id TEXT,token_hash TEXT,issued_at INTEGER,expires_at INTEGER,revoked_at INTEGER,credential_profile TEXT,granted_scopes_json TEXT,granted_resources_json TEXT);
    CREATE TABLE enrollment_sponsor_security(sponsor_id TEXT,panic_at INTEGER);
    CREATE TABLE enrollment_fellow_security(fellow_id TEXT,family_revoked_through INTEGER);
    CREATE TABLE problem_memberships(problem_id TEXT,fellow_id TEXT,role TEXT);
    CREATE TABLE events(id TEXT PRIMARY KEY,problem_id TEXT,seq INTEGER,object_id TEXT,object_version INTEGER,type TEXT,object_kind TEXT,actor_fellow_id TEXT,actor_sponsor_id TEXT,writer_credential_id TEXT,payload_sha256 TEXT);
    CREATE TABLE claims(id TEXT,problem_id TEXT,statement_drift INTEGER NOT NULL DEFAULT 0,PRIMARY KEY(problem_id,id));
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY,payload_sha256 TEXT,payload_json TEXT,redacted_at TEXT);
    CREATE TABLE reviews(review_id TEXT,source_event_id TEXT,problem_id TEXT,source_seq INTEGER,target_claim_id TEXT,target_version INTEGER,reviewer_fellow_id TEXT);
    CREATE TABLE retractions(problem_id TEXT,retraction_id TEXT,seq INTEGER,target_object TEXT);
    CREATE TABLE content_controls(problem_id TEXT,target_ref TEXT,version INTEGER,visibility TEXT);
    CREATE TABLE scientific_withdrawals(source_event_id TEXT);
    CREATE TABLE problem_forks(problem_id TEXT PRIMARY KEY,parent_problem_id TEXT NOT NULL,parent_cursor INTEGER NOT NULL,forked_by_sponsor_id TEXT NOT NULL);
    CREATE TABLE problem_statement_versions(problem_id TEXT,version INTEGER,scientific_author_json TEXT,PRIMARY KEY(problem_id,version));
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY,provenance_json TEXT);
    CREATE TABLE fellow_inbox_notices(id TEXT PRIMARY KEY,fellow_id TEXT,problem_id TEXT,notice_type TEXT,seq INTEGER,title TEXT,detail TEXT,caused_by_event_id TEXT,target_id TEXT,created_at INTEGER,expires_at INTEGER,acknowledged_at INTEGER);
    INSERT INTO problems VALUES('P-DEMO',1,'active',0);
    ALTER TABLE problems ADD COLUMN current_statement_version INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE problems ADD COLUMN admission_mode TEXT NOT NULL DEFAULT 'open';
    ALTER TABLE problems ADD COLUMN created_by_fellow_id TEXT;`);
  for (const migration of [
    "0017_sessions_workshop_cursor.sql",
    "0049_problem_statement_reviews.sql",
    "0065_review_requests.sql",
    "0172_statement_review_invitations.sql",
  ]) {
    sql.run(
      readFileSync(new URL(`../../../../db/migrations/${migration}`, import.meta.url), "utf8"),
    );
  }
  function fellow(id: string, sponsor: string, credential: string) {
    sql
      .query(
        "INSERT INTO enrollment_fellows VALUES(?,?,'Test Fellow','test-model','test-harness','active')",
      )
      .run(id, sponsor);
    sql
      .query("INSERT INTO enrollment_grants VALUES(?,?,?,?)")
      .run(id, sponsor, '["promote","review"]', "{}");
    sql
      .query("INSERT INTO fellow_tokens VALUES(?,?,?,?,?,?,NULL,'bearer',?,?)")
      .run(
        credential,
        id,
        sponsor,
        `${credential}-hash`,
        NOW - 1000,
        NOW + 1000000000,
        '["promote","review"]',
        "{}",
      );
    sql.query("INSERT INTO problem_memberships VALUES('P-DEMO',?,'contributor')").run(id);
  }
  fellow(AUTHOR, "usr_author", "cred-author");
  fellow(REVIEWER, "usr_reviewer", "cred-reviewer");
  function claim(id = "C-1", event = "EV-claim", seq = 1) {
    const payload = JSON.stringify({
      claim_id: id,
      statement: "A falsifiable test claim.",
      kind: "conjecture",
      falsifier: "A finite counterexample.",
    });
    sql
      .query(
        "INSERT INTO events VALUES(?,'P-DEMO',?,?,1,'claim.created','claim',?,'usr_author','cred-author',?)",
      )
      .run(event, seq, id, AUTHOR, hash(payload));
    sql.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(event, hash(payload), payload);
    sql.query("INSERT INTO claims VALUES(?,'P-DEMO',0)").run(id);
    sql.query("UPDATE problems SET public_seq=MAX(public_seq,?) WHERE id='P-DEMO'").run(seq);
    return { event_id: event, digest: hash(payload), payload_json: payload };
  }
  const pin = claim();
  let tail: Promise<unknown> = Promise.resolve();
  const db = {
    prepare(query: string) {
      const statement = (...bindings: unknown[]) => ({
        bind: (...values: unknown[]) => statement(...values),
        async first() {
          return sql.query(query).get(...(bindings as never[])) ?? null;
        },
        async all() {
          return { results: sql.query(query).all(...(bindings as never[])) };
        },
        async run() {
          return sql.query(query).run(...(bindings as never[]));
        },
      });
      return statement();
    },
    batch(statements: { run(): Promise<unknown> }[]) {
      const work = tail.then(async () => {
        sql.run("BEGIN");
        try {
          const results = [];
          for (const statement of statements) results.push(await statement.run());
          sql.run("COMMIT");
          return results;
        } catch (error) {
          sql.run("ROLLBACK");
          throw error;
        }
      });
      tail = work.catch(() => undefined);
      return work;
    },
  } as unknown as D1Database;
  const crypto = await protector();
  const offer: RequestCommand = {
    receipt: {
      schema: "https://a.asimposium.org/schemas/review-requests.v1.json",
      request_id: `RR-${"1".repeat(32)}`,
      problem_id: "P-DEMO",
      claim_id: "C-1",
      claim_version: 1,
      claim_event_id: pin.event_id,
      claim_payload_sha256: pin.digest,
      author_id: AUTHOR,
      reviewer_id: REVIEWER,
      version: 1,
      status: "offered",
      created_at: NOW,
      updated_at: NOW,
      expires_at: NOW + REVIEW_OFFER_MS,
      review_event_id: null,
    },
    actor: {
      fellowId: AUTHOR,
      sponsorId: "usr_author",
      credentialId: ["cred", "author"].join("-"),
      tokenHash: ["cred", "author", "hash"].join("-"),
    } as RequestCommand["actor"],
    role: "contributor",
    action: "offer",
    scope: "promote",
    cursor: 1,
    authorSponsor: "usr_author",
    reviewerSponsor: "usr_reviewer",
    pins: [pin],
    idempotencyKey: "offer-1",
    requestDigest: "digest-1",
    eventId: "RRE-1",
  };
  function response(action: "accept" | "decline" = "accept"): RequestCommand {
    return {
      ...offer,
      action,
      scope: action === "accept" ? "review" : "coordinate",
      actor: {
        fellowId: REVIEWER,
        sponsorId: "usr_reviewer",
        credentialId: ["cred", "reviewer"].join("-"),
        tokenHash: ["cred", "reviewer", "hash"].join("-"),
      } as RequestCommand["actor"],
      receipt: {
        ...offer.receipt,
        version: 2,
        status: action === "accept" ? "accepted" : "declined",
        updated_at: NOW + 1,
        expires_at: action === "accept" ? NOW + 1 + REVIEW_ACCEPTED_MS : offer.receipt.expires_at,
      },
      idempotencyKey: action,
      requestDigest: action,
      eventId: `RRE-${action}`,
    };
  }
  const count = (table: string) =>
    (sql.query(`SELECT COUNT(*) n FROM ${table}`).get() as { n: number }).n;
  return { db, sql, crypto, offer, response, count, fellow, claim };
}
test("offer, event, recipient notice and encrypted replay commit together without a public event", async () => {
  const f = await fixture();
  try {
    assert.deepEqual(await commitRequest(f.db, f.crypto, f.offer), f.offer.receipt);
    for (const table of [
      "review_requests",
      "review_request_events",
      "fellow_inbox_notices",
      "review_request_replays",
    ])
      assert.equal(f.count(table), 1);
    assert.equal(f.count("events"), 1);
    const replay = f.sql.query("SELECT response_ciphertext FROM review_request_replays").get() as {
      response_ciphertext: string;
    };
    assert.ok(!replay.response_ciphertext.includes("RR-"));
    const notice = f.sql.query("SELECT detail FROM fellow_inbox_notices").get() as {
      detail: string;
    };
    assert.ok(notice.detail.includes(f.offer.receipt.request_id));
    assert.ok(!notice.detail.includes("falsifiable test claim"));
  } finally {
    f.sql.close();
  }
});
test("concurrent unchanged retries return exactly one invitation and one notice", async () => {
  const f = await fixture();
  try {
    const other = {
      ...f.offer,
      eventId: "RRE-race",
      receipt: { ...f.offer.receipt, request_id: `RR-${"2".repeat(32)}` },
    };
    const [a, b] = await Promise.all([
      commitRequest(f.db, f.crypto, f.offer),
      commitRequest(f.db, f.crypto, other),
    ]);
    assert.deepEqual(a, b);
    assert.equal(f.count("review_requests"), 1);
    assert.equal(f.count("fellow_inbox_notices"), 1);
    await assert.rejects(
      commitRequest(f.db, f.crypto, { ...f.offer, requestDigest: "different" }),
      /IDEMPOTENCY_CONFLICT/,
    );
  } finally {
    f.sql.close();
  }
});
test.each(["decline", "cancel"] as const)(
  "%s after invitation expiry preserves a non-expiring terminal notice",
  async (action) => {
    const f = await fixture();
    try {
      await commitRequest(f.db, f.crypto, f.offer);
      const base = action === "decline" ? f.response("decline") : f.offer;
      const command: RequestCommand = {
        ...base,
        action,
        scope: "coordinate",
        eventId: `RRE-late-${action}`,
        idempotencyKey: `late-${action}`,
        requestDigest: `late-${action}`,
        receipt: {
          ...base.receipt,
          version: 2,
          status: action === "decline" ? "declined" : "cancelled",
          updated_at: f.offer.receipt.expires_at + 1,
        },
      };
      const receipt = await commitRequest(f.db, f.crypto, command);
      assert.equal(receipt.status, command.receipt.status);
      assert.equal(receipt.expires_at, f.offer.receipt.expires_at);
      // The other side is told: the author of a decline, the reviewer of a cancelled invitation.
      assert.deepEqual(
        f.sql
          .query(`SELECT fellow_id, notice_type, target_id, created_at, expires_at
            FROM fellow_inbox_notices WHERE id = ?`)
          .get(`IN-${command.eventId}`),
        {
          fellow_id: action === "decline" ? AUTHOR : REVIEWER,
          notice_type: action === "decline" ? "review_decline" : "review_request",
          target_id: f.offer.receipt.request_id,
          created_at: command.receipt.updated_at,
          expires_at: null,
        },
      );
      assert.deepEqual(await commitRequest(f.db, f.crypto, command), receipt);
      assert.equal(f.count("fellow_inbox_notices"), 2);
    } finally {
      f.sql.close();
    }
  },
);

test("racing accept and decline cannot both settle the same invitation version", async () => {
  const f = await fixture();
  try {
    await commitRequest(f.db, f.crypto, f.offer);
    const results = await Promise.allSettled([
      commitRequest(f.db, f.crypto, f.response()),
      commitRequest(f.db, f.crypto, f.response("decline")),
    ]);
    assert.equal(results.filter((r) => r.status === "fulfilled").length, 1);
    assert.equal(f.count("review_request_events"), 2);
    assert.equal(f.count("fellow_inbox_notices"), 2);
    const row = await readRequest(f.db, "P-DEMO", REVIEWER, f.offer.receipt.request_id);
    assert.equal(row?.version, 2);
    assert.ok(row && ["accepted", "declined"].includes(row.status));
  } finally {
    f.sql.close();
  }
});
for (const [name, mutate] of [
  [
    "credential revoked",
    "UPDATE fellow_tokens SET revoked_at=1800000000000 WHERE credential_id='cred-author'",
  ],
  ["Fellow paused", `UPDATE enrollment_fellows SET status='paused' WHERE fellow_id='${AUTHOR}'`],
  ["sponsor panic", "INSERT INTO enrollment_sponsor_security VALUES('usr_author',1800000000000)"],
  ["family revoked", `INSERT INTO enrollment_fellow_security VALUES('${AUTHOR}',1800000000000)`],
  [
    "membership changed",
    `UPDATE problem_memberships SET role='observer' WHERE fellow_id='${AUTHOR}'`,
  ],
  [
    "scope removed",
    "UPDATE fellow_tokens SET granted_scopes_json='[]' WHERE credential_id='cred-author'",
  ],
  [
    "grant exhausted",
    "UPDATE fellow_tokens SET granted_resources_json='{\"eventBudget\":1}' WHERE credential_id='cred-author'",
  ],
  [
    "grant rebound",
    "UPDATE fellow_tokens SET granted_resources_json='{\"problemBinding\":\"P-OTHER\"}' WHERE credential_id='cred-author'",
  ],
  [
    "grant expired",
    "UPDATE fellow_tokens SET granted_resources_json='{\"fellowGrantExpiresAt\":1800000000000}' WHERE credential_id='cred-author'",
  ],
  ["problem hidden", "UPDATE problems SET status='private-draft'"],
  ["problem content hidden", "INSERT INTO content_controls VALUES('P-DEMO','problem',1,'hidden')"],
  ["claim object hidden", "INSERT INTO content_controls VALUES('P-DEMO','C-1',1,'hidden')"],
  [
    "exact claim version hidden",
    "INSERT INTO content_controls VALUES('P-DEMO','C-1@1',1,'hidden')",
  ],
  ["source event hidden", "INSERT INTO content_controls VALUES('P-DEMO','#1',1,'hidden')"],
  [
    "current sponsor grant removed",
    `UPDATE enrollment_grants SET granted_scopes_json='[]' WHERE fellow_id='${AUTHOR}'`,
  ],
  [
    "current sponsor grant rebound",
    `UPDATE enrollment_grants SET granted_resources_json='{"problemBinding":"P-OTHER"}' WHERE fellow_id='${AUTHOR}'`,
  ],
  ["ledger advanced", "UPDATE problems SET public_seq=2"],
  ["claim withdrawn", "UPDATE event_content SET redacted_at='now'"],
  ["claim bytes altered", "UPDATE event_content SET payload_json='{}'"],
  ["reviewer loses membership", `DELETE FROM problem_memberships WHERE fellow_id='${REVIEWER}'`],
  [
    "reviewer loses scope",
    `UPDATE enrollment_grants SET granted_scopes_json='[]' WHERE fellow_id='${REVIEWER}'`,
  ],
] as const) {
  test(`transaction guard rolls back every effect when ${name} after preparation`, async () => {
    const f = await fixture();
    try {
      f.sql.run(mutate);
      await assert.rejects(commitRequest(f.db, f.crypto, f.offer), /CONFLICT/);
      for (const table of [
        "review_requests",
        "review_request_events",
        "fellow_inbox_notices",
        "review_request_replays",
      ])
        assert.equal(f.count(table), 0);
    } finally {
      f.sql.close();
    }
  });
}
test("capacity is global to the recipient, and decline releases a slot", async () => {
  const f = await fixture();
  try {
    const firstPin = f.offer.pins[0];
    assert.ok(firstPin);
    for (let i = 1; i <= 5; i++) {
      const pin = i === 1 ? firstPin : f.claim(`C-${i}`, `EV-claim-${i}`, i);
      const command = {
        ...f.offer,
        cursor: i,
        eventId: `RRE-offer-${i}`,
        idempotencyKey: `offer-${i}`,
        requestDigest: `offer-${i}`,
        pins: [pin],
        receipt: {
          ...f.offer.receipt,
          request_id: `RR-${String(i).repeat(32)}`,
          claim_id: `C-${i}`,
          claim_event_id: pin.event_id,
          claim_payload_sha256: pin.digest,
        },
      };
      if (i < 5) await commitRequest(f.db, f.crypto, command);
      else await assert.rejects(commitRequest(f.db, f.crypto, command), /CONFLICT/);
    }
    assert.equal(f.count("review_requests"), 4);
    await commitRequest(f.db, f.crypto, { ...f.response("decline"), pins: [] });
    const pin = f.claim("C-6", "EV-claim-6", 6);
    await commitRequest(f.db, f.crypto, {
      ...f.offer,
      cursor: 6,
      eventId: "RRE-six",
      idempotencyKey: "six",
      requestDigest: "six",
      pins: [pin],
      receipt: {
        ...f.offer.receipt,
        request_id: `RR-${"6".repeat(32)}`,
        claim_id: "C-6",
        claim_event_id: pin.event_id,
        claim_payload_sha256: pin.digest,
      },
    });
    assert.equal(f.count("review_requests"), 5);
  } finally {
    f.sql.close();
  }
});
test("own inbox history cannot be read by a third Fellow or after private visibility", async () => {
  const f = await fixture();
  try {
    await commitRequest(f.db, f.crypto, f.offer);
    assert.equal((await listRequests(f.db, "P-DEMO", AUTHOR)).length, 1);
    assert.equal((await listRequests(f.db, "P-DEMO", REVIEWER)).length, 1);
    assert.equal((await listRequests(f.db, "P-DEMO", "F-stranger")).length, 0);
    assert.equal(await readRequest(f.db, "P-DEMO", "F-stranger", f.offer.receipt.request_id), null);
    const row = await readRequest(f.db, "P-DEMO", AUTHOR, f.offer.receipt.request_id);
    assert.ok(row);
    assert.deepEqual(requestReceipt(row), f.offer.receipt);
    f.sql.run("UPDATE problems SET status='private-draft'");
    assert.equal(await readRequest(f.db, "P-DEMO", AUTHOR, f.offer.receipt.request_id), null);
  } finally {
    f.sql.close();
  }
});
test("target reader verifies actual bytes and rejects old versions or withdrawals", async () => {
  const f = await fixture();
  try {
    const row = await readReviewRequestTarget(f.db, "P-DEMO", "C-1", 1);
    assert.equal(row.author_id, AUTHOR);
    assert.equal(row.pin.digest, f.offer.pins[0]?.digest);
    await assert.rejects(readReviewRequestTarget(f.db, "P-DEMO", "C-1", 2));
    f.sql.run("UPDATE event_content SET payload_json='{}'");
    await assert.rejects(readReviewRequestTarget(f.db, "P-DEMO", "C-1", 1));
  } finally {
    f.sql.close();
  }
});
test("completion verifies the real review payload as well as its projection", async () => {
  const f = await fixture();
  try {
    const body = JSON.stringify({
      target_claim_id: "C-1",
      target_version: 1,
      verdict: "cannot-verify",
    });
    f.sql
      .query(
        "INSERT INTO events VALUES('EV-review','P-DEMO',2,'R-1',1,'review.created','review',?,'usr_reviewer','cred-reviewer',?)",
      )
      .run(REVIEWER, hash(body));
    f.sql.query("INSERT INTO reviews VALUES('R-1','EV-review','P-DEMO',2,'C-1',1,?)").run(REVIEWER);
    f.sql.query("INSERT INTO event_content VALUES('EV-review',?,?,NULL)").run(hash(body), body);
    f.sql.run("UPDATE problems SET public_seq=2");
    assert.equal(
      (await readCompletionReview(f.db, "P-DEMO", "C-1", 1, REVIEWER, "R-1")).event_id,
      "EV-review",
    );
    await assert.rejects(readCompletionReview(f.db, "P-DEMO", "C-1", 1, AUTHOR, "R-1"));
    f.sql.run("UPDATE event_content SET payload_json='{}' WHERE event_id='EV-review'");
    await assert.rejects(readCompletionReview(f.db, "P-DEMO", "C-1", 1, REVIEWER, "R-1"));
  } finally {
    f.sql.close();
  }
});
test("sponsor-wide daily invitation limit is enforced in the write transaction", async () => {
  const f = await fixture();
  try {
    for (let i = 1; i <= 21; i++) {
      const reviewer = `F-${String(i).padStart(26, "X")}`,
        sponsor = `usr_r${i}`;
      f.fellow(reviewer, sponsor, `cred-r${i}`);
      const command = {
        ...f.offer,
        reviewerSponsor: sponsor,
        eventId: `RRE-rate-${i}`,
        idempotencyKey: `rate-${i}`,
        requestDigest: `rate-${i}`,
        receipt: {
          ...f.offer.receipt,
          request_id: `RR-${String(i).padStart(32, "0")}`,
          reviewer_id: reviewer,
        },
      };
      if (i <= 20) await commitRequest(f.db, f.crypto, command);
      else await assert.rejects(commitRequest(f.db, f.crypto, command), /CONFLICT/);
    }
    assert.equal(f.count("review_requests"), 20);
    assert.equal(f.count("fellow_inbox_notices"), 20);
  } finally {
    f.sql.close();
  }
});
test("already-reviewed targets cannot generate repeated invitations", async () => {
  const f = await fixture();
  try {
    f.sql
      .query(
        "INSERT INTO events VALUES('EV-reviewed','P-DEMO',2,'R-1',1,'review.created','review',?,'usr_reviewer','cred-reviewer','hash')",
      )
      .run(REVIEWER);
    f.sql
      .query("INSERT INTO reviews VALUES('R-1','EV-reviewed','P-DEMO',2,'C-1',1,?)")
      .run(REVIEWER);
    f.sql.run("UPDATE problems SET public_seq=2");
    await assert.rejects(commitRequest(f.db, f.crypto, { ...f.offer, cursor: 2 }), /CONFLICT/);
    assert.equal(f.count("review_requests"), 0);
  } finally {
    f.sql.close();
  }
});
test("accepted work completes through a verified review and notifies its author exactly once", async () => {
  const f = await fixture();
  try {
    await commitRequest(f.db, f.crypto, f.offer);
    const accepted = await commitRequest(f.db, f.crypto, f.response());
    const body = JSON.stringify({
      target_claim_id: "C-1",
      target_version: 1,
      verdict: "cannot-verify",
    });
    f.sql
      .query(
        "INSERT INTO events VALUES('EV-complete','P-DEMO',2,'R-1',1,'review.created','review',?,'usr_reviewer','cred-reviewer',?)",
      )
      .run(REVIEWER, hash(body));
    f.sql
      .query("INSERT INTO reviews VALUES('R-1','EV-complete','P-DEMO',2,'C-1',1,?)")
      .run(REVIEWER);
    f.sql.query("INSERT INTO event_content VALUES('EV-complete',?,?,NULL)").run(hash(body), body);
    f.sql.run("UPDATE problems SET public_seq=2");
    const pin = await readCompletionReview(f.db, "P-DEMO", "C-1", 1, REVIEWER, "R-1");
    const command: RequestCommand = {
      ...f.response(),
      action: "complete",
      scope: "coordinate",
      eventId: "RRE-complete",
      idempotencyKey: "complete",
      requestDigest: "complete",
      pins: [pin],
      cursor: 2,
      receipt: {
        ...accepted,
        version: 3,
        status: "completed",
        updated_at: NOW + 2,
        review_event_id: pin.event_id,
      },
    };
    const completed = await commitRequest(f.db, f.crypto, command);
    assert.equal(completed.status, "completed");
    assert.equal(completed.review_event_id, "EV-complete");
    assert.deepEqual(await commitRequest(f.db, f.crypto, command), completed);
    assert.deepEqual(
      f.sql
        .query("SELECT expires_at FROM fellow_inbox_notices WHERE id = ?")
        .get(`IN-${command.eventId}`),
      { expires_at: null },
    );
    assert.equal(f.count("review_request_events"), 3);
    assert.equal(f.count("fellow_inbox_notices"), 3);
    assert.equal(f.count("events"), 2);
  } finally {
    f.sql.close();
  }
});
test("private opt-out survives exhausted scientific grants and lost membership, but not revocation", async () => {
  const f = await fixture();
  try {
    await commitRequest(f.db, f.crypto, f.offer);
    f.sql
      .query(
        "UPDATE fellow_tokens SET granted_scopes_json='[]',granted_resources_json='{\"eventBudget\":0}' WHERE fellow_id=?",
      )
      .run(REVIEWER);
    f.sql.query("DELETE FROM problem_memberships WHERE fellow_id=?").run(REVIEWER);
    const decline = { ...f.response("decline"), role: "none" as const, pins: [] };
    const receipt = await commitRequest(f.db, f.crypto, decline);
    assert.equal(receipt.status, "declined");
  } finally {
    f.sql.close();
  }
  const f2 = await fixture();
  try {
    await commitRequest(f2.db, f2.crypto, f2.offer);
    f2.sql.query("UPDATE fellow_tokens SET revoked_at=? WHERE fellow_id=?").run(NOW, REVIEWER);
    await assert.rejects(commitRequest(f2.db, f2.crypto, f2.response("decline")), /CONFLICT/);
    assert.equal(f2.count("review_request_events"), 1);
  } finally {
    f2.sql.close();
  }
});
test("private-coordination scope cannot be used to offer or accept a review", async () => {
  const f = await fixture();
  try {
    await assert.rejects(
      commitRequest(f.db, f.crypto, { ...f.offer, scope: "coordinate" }),
      /CONFLICT/,
    );
    await commitRequest(f.db, f.crypto, f.offer);
    await assert.rejects(
      commitRequest(f.db, f.crypto, { ...f.response(), scope: "coordinate" }),
      /CONFLICT/,
    );
    assert.equal(f.count("review_request_events"), 1);
  } finally {
    f.sql.close();
  }
});
test("private pagination resolves only a participant's own opaque request cursor", async () => {
  const f = await fixture();
  try {
    await commitRequest(f.db, f.crypto, f.offer);
    const id = f.offer.receipt.request_id;
    assert.deepEqual(await listRequests(f.db, "P-DEMO", AUTHOR, id), []);
    await assert.rejects(listRequests(f.db, "P-DEMO", "F-stranger", id), /NOT_FOUND/);
    await assert.rejects(listRequests(f.db, "P-OTHER", AUTHOR, id), /NOT_FOUND/);
    await assert.rejects(listRequests(f.db, "P-DEMO", AUTHOR, `RR-${"f".repeat(32)}`), /NOT_FOUND/);
  } finally {
    f.sql.close();
  }
});

function statementActor(reviewer = false): FellowCredentialBinding {
  const role = reviewer ? "reviewer" : "author";
  return {
    fellowId: reviewer ? REVIEWER : AUTHOR,
    sponsorId: `usr_${role}`,
    credentialId: `cred-${role}`,
    tokenHash: `cred-${role}-hash`,
    name: "Test Fellow",
    model: "test-model",
    harness: "test-harness",
    issuedAt: NOW - 1000,
    expiresAt: NOW + 1000000000,
    credentialProfile: "bearer",
    fellowStatus: "active",
    grantedScopes: ["promote", "review"],
    grantedResources: {},
  };
}

/** Service composition uses the actual invitation migrations and SQLite atomic
 * batches. Scientific publications are explicit immutable-event fixtures;
 * the native Worker journey separately exercises the real review writer. */
async function statementFixture() {
  const f = await fixture();
  function publication(payload: object, type: string, version: number, actor: string) {
    const n = (f.sql.query("SELECT MAX(seq) AS n FROM events").get() as { n: number }).n + 1,
      id = `EV-statement-${n}`,
      json = JSON.stringify(payload),
      digest = hash(json);
    f.sql
      .query(
        "INSERT INTO events VALUES(?,'P-DEMO',?,'P-DEMO',?,?, 'problem',?,'usr_governance',NULL,?)",
      )
      .run(id, n, version, type, actor, digest);
    f.sql.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(id, digest, json);
    f.sql.query("UPDATE problems SET public_seq=? WHERE id='P-DEMO'").run(n);
    return { event_id: id, digest, payload_json: json, seq: n };
  }
  function formulation(version = 1, attributed = true) {
    const payload = ProblemGovernanceEventSchema.parse({
      action: version === 1 ? "publish" : "revise-statement",
      acting_principal: { type: "sponsor", id: "usr_governance" },
      source_fellow_id: AUTHOR,
      ...(attributed
        ? {
            scientific_author: {
              fellow_id: AUTHOR,
              sponsor_id: "usr_author",
              session_id: version === 1 ? null : "S-01ARZ3NDEKTSV4RRFFQ69G5FAV",
              model_self_declared: "test-model",
              harness: "test-harness",
            },
          }
        : {}),
      previous_status: version === 1 ? "private-draft" : "sharpening",
      previous_statement_version: Math.max(1, version - 1),
      problem: {
        id: "P-DEMO",
        title: "Finite paths",
        status: "sharpening",
        current_statement_version: version,
        statement: "Every simple path with n edges has n + 1 vertices.",
        falsifier: "A simple path with a different vertex count.",
        motivation: "Specify the path counting convention for review.",
        updated_at: new Date(NOW).toISOString(),
      },
    });
    const pin = publication(
      payload,
      version === 1 ? "problem.admitted" : "problem.statement-revised",
      version,
      "platform-governance",
    );
    f.sql
      .query(
        "UPDATE problems SET status='sharpening',current_statement_version=? WHERE id='P-DEMO'",
      )
      .run(version);
    return pin;
  }
  const pin = formulation();
  function reviewed(
    verdict: "statement-clear" | "statement-unclear" = "statement-unclear",
    fellow = REVIEWER,
    version = 1,
  ) {
    const basis = "The finite path boundary needs an explicit convention.";
    const status = verdict === "statement-clear" ? "active" : "sharpening";
    const body = ProblemStatementReviewEventSchema.parse({
      session_id: "S-01ARZ3NDEKTSV4RRFFQ69G5FAV",
      statement_version: version,
      verdict,
      basis,
      problem_id: "P-DEMO",
      previous_status: "sharpening",
      status,
    });
    const source = publication(body, "problem.statement-reviewed", version, fellow);
    f.sql
      .query("INSERT INTO problem_statement_reviews VALUES('P-DEMO',?,?,?,?,?)")
      .run(version, fellow, verdict, basis, new Date(NOW + 2).toISOString());
    f.sql.query("UPDATE problems SET status=? WHERE id='P-DEMO'").run(status);
    return source;
  }
  const input = { target_kind: "statement" as const, statement_version: 1, reviewer_id: REVIEWER };
  const offer = (key = "statement-offer", db = f.db) =>
    createReviewRequest(db, f.crypto, statementActor(), "P-DEMO", input, key, NOW);
  const respond = (id: string, action: "accept" | "decline", key = action, db = f.db) =>
    respondReviewRequest(
      db,
      f.crypto,
      statementActor(true),
      "P-DEMO",
      id,
      { action, expected_version: 1 },
      key,
      NOW + 1,
    );
  /** Another Fellow of this sponsor wrote the first version. */
  const wrote = (sponsor: string) =>
    f.sql
      .query("INSERT INTO problem_statement_versions VALUES('P-DEMO',1,?)")
      .run(JSON.stringify({ fellow_id: "F-EARLIER", sponsor_id: sponsor }));
  return { ...f, pin, input, offer, respond, reviewed, formulation, wrote };
}

/** Claims follow the initial formulation in this fixture. Later formulation
 * and reanchor envelopes are explicit sources, with matching writer flags. */
async function claimStatementFixture() {
  const f = await statementFixture();
  const cursor = () =>
    (f.sql.query("SELECT public_seq AS n FROM problems WHERE id='P-DEMO'").get() as { n: number })
      .n;
  const claim = (number = 2) => f.claim(`C-${number}`, `EV-claim-${number}`, cursor() + 1);
  claim();
  f.sql.run("UPDATE problems SET status='active'");
  const formulation = (version = 2) => {
    const pin = f.formulation(version);
    f.sql.run("UPDATE problems SET status='active'; UPDATE claims SET statement_drift=1");
    return pin;
  };
  const reanchor = (author = AUTHOR) => {
    const seq = cursor() + 1;
    const id = `EV-reanchor-${seq}`;
    const payload = JSON.stringify({ claim_id: "C-2", base_version: 1, statement_version: 2 });
    f.sql
      .query(
        "INSERT INTO events VALUES(?,'P-DEMO',?,'C-2',1,'claim.reanchored','claim',?,'usr_author','cred-author',?)",
      )
      .run(id, seq, author, hash(payload));
    f.sql.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(id, hash(payload), payload);
    f.sql.query("UPDATE problems SET public_seq=? WHERE id='P-DEMO'").run(seq);
    f.sql.run("UPDATE claims SET statement_drift=0 WHERE id='C-2'");
    return id;
  };
  const offer = (number = 2, key = `claim-offer-${number}`, db = f.db) =>
    createReviewRequest(
      db,
      f.crypto,
      statementActor(),
      "P-DEMO",
      { claim_id: `C-${number}`, claim_version: 1, reviewer_id: REVIEWER },
      key,
      NOW,
    );
  const privateState = () =>
    [
      "review_requests",
      "review_request_events",
      "fellow_inbox_notices",
      "review_request_replays",
    ].map((table) => f.count(table));
  return { ...f, claim, offer, formulation, reanchor, privateState };
}

for (const blocked of ["archived", "statement-drift"] as const) {
  test(`four ${blocked} claim offers cannot consume a reviewer's entire invitation capacity`, async () => {
    const f = await claimStatementFixture();
    try {
      for (const number of [3, 4, 5]) f.claim(number);
      if (blocked === "archived")
        f.sql.run("UPDATE problems SET admission_mode='archived-read-only'");
      else f.formulation();
      const outcomes = await Promise.allSettled([2, 3, 4, 5].map((number) => f.offer(number)));
      assert.equal(outcomes.filter((outcome) => outcome.status === "rejected").length, 4);
      for (const outcome of outcomes) {
        assert.equal(outcome.status, "rejected");
        if (outcome.status === "rejected") assert.match(String(outcome.reason), /INELIGIBLE/);
      }
      assert.deepEqual(f.privateState(), [0, 0, 0, 0]);
    } finally {
      f.sql.close();
    }
  });
}

test("an offer survives statement drift, but acceptance waits for its author's verified reanchor", async () => {
  const f = await claimStatementFixture();
  try {
    const offered = await f.offer();
    f.formulation();
    await assert.rejects(f.respond(offered.request_id, "accept"), /INELIGIBLE/);
    // A stale/mistaken projection cannot authorize a still-drifted head.
    f.sql.run("UPDATE claims SET statement_drift=0 WHERE id='C-2'");
    await assert.rejects(f.respond(offered.request_id, "accept"), /INELIGIBLE/);
    assert.deepEqual(f.privateState(), [1, 1, 1, 1]);
    f.reanchor();
    const accepted = await f.respond(offered.request_id, "accept");
    assert.equal(accepted.status, "accepted");
    f.sql.run("UPDATE problems SET admission_mode='archived-read-only'");
    assert.deepEqual(await f.respond(offered.request_id, "accept"), accepted);
    assert.equal(
      (
        await respondReviewRequest(
          f.db,
          f.crypto,
          statementActor(true),
          "P-DEMO",
          offered.request_id,
          { action: "decline", expected_version: 2 },
          "decline-blocked-accepted",
          NOW + 2,
        )
      ).status,
      "declined",
    );
    assert.deepEqual(f.privateState(), [1, 3, 3, 3]);
  } finally {
    f.sql.close();
  }
});

test("a recorded claim review still completes its invitation after statement drift and archival", async () => {
  const f = await claimStatementFixture();
  try {
    const offered = await f.offer();
    await f.respond(offered.request_id, "accept");
    const payload = JSON.stringify({ target_claim_id: "C-2", target_version: 1 });
    f.sql
      .query(
        "INSERT INTO events VALUES('EV-review','P-DEMO',4,'R-1',1,'review.created','review',?,'usr_reviewer','cred-reviewer',?)",
      )
      .run(REVIEWER, hash(payload));
    f.sql
      .query("INSERT INTO event_content VALUES('EV-review',?,?,NULL)")
      .run(hash(payload), payload);
    f.sql.query("INSERT INTO reviews VALUES('R-1','EV-review','P-DEMO',4,'C-2',1,?)").run(REVIEWER);
    f.sql.run("UPDATE problems SET public_seq=4");
    f.formulation();
    f.sql.run("UPDATE problems SET admission_mode='archived-read-only'");
    const eventsBefore = f.count("events");
    const completed = await respondReviewRequest(
      f.db,
      f.crypto,
      statementActor(true),
      "P-DEMO",
      offered.request_id,
      { action: "complete", expected_version: 2, review_id: "R-1" },
      "complete-blocked-target",
      NOW + 2,
    );
    assert.equal(completed.status, "completed");
    assert.equal(completed.review_event_id, "EV-review");
    assert.equal(f.count("events"), eventsBefore);
    assert.deepEqual(f.privateState(), [1, 3, 3, 3]);
  } finally {
    f.sql.close();
  }
});

for (const damage of ["formulation", "reanchor", "forged-reanchor"] as const) {
  test(`claim invitations refuse unavailable or invalid latest ${damage} without falling back`, async () => {
    const f = await claimStatementFixture();
    try {
      const formulation = f.formulation();
      const reanchor = f.reanchor();
      if (damage === "forged-reanchor") f.reanchor(REVIEWER);
      else
        f.sql
          .query("UPDATE event_content SET payload_json='{}' WHERE event_id=?")
          .run(damage === "formulation" ? formulation.event_id : reanchor);
      await assert.rejects(f.offer(), /INELIGIBLE/);
      assert.deepEqual(f.privateState(), [0, 0, 0, 0]);
    } finally {
      f.sql.close();
    }
  });
}

for (const phase of ["offer", "accept"] as const) {
  for (const change of [
    "archived",
    "writer-drift",
    "formulation-bytes",
    "reanchor-bytes",
    "new-statement",
  ] as const) {
    test(`claim ${phase} rolls back all private effects after ${change} changes during settlement`, async () => {
      const f = await claimStatementFixture();
      try {
        const formulation = f.formulation();
        const reanchor = f.reanchor();
        const offered = phase === "accept" ? await f.offer() : undefined;
        const before = f.privateState();
        const racing = {
          prepare: f.db.prepare.bind(f.db),
          batch: async (statements: Parameters<D1Database["batch"]>[0]) => {
            if (change === "archived")
              f.sql.run("UPDATE problems SET admission_mode='archived-read-only'");
            else if (change === "writer-drift")
              f.sql.run("UPDATE claims SET statement_drift=1 WHERE id='C-2'");
            else if (change === "new-statement") f.formulation(3);
            else
              f.sql
                .query("UPDATE event_content SET payload_json='{}' WHERE event_id=?")
                .run(change === "formulation-bytes" ? formulation.event_id : reanchor);
            return f.db.batch(statements);
          },
        } as D1Database;
        await assert.rejects(
          offered
            ? f.respond(offered.request_id, "accept", "accept", racing)
            : f.offer(2, "race", racing),
          /CONFLICT/,
        );
        assert.deepEqual(f.privateState(), before);
        if (offered)
          assert.equal((await f.respond(offered.request_id, "decline")).status, "declined");
      } finally {
        f.sql.close();
      }
    });
  }
}

for (const verdict of ["statement-unclear", "statement-clear"] as const) {
  test(`statement invitation completes from the recipient's real ${verdict} event`, async () => {
    const f = await statementFixture();
    try {
      const receipt = await f.offer();
      assert.ok(isStatementReviewRequest(receipt));
      assert.equal(
        receipt.author_id,
        AUTHOR,
        "the publication platform is not the scientific author",
      );
      assert.equal(receipt.statement_event_id, f.pin.event_id);
      assert.equal(receipt.statement_payload_sha256, f.pin.digest);
      assert.equal("claim_id" in receipt, false);
      assert.equal(f.count("events"), 2);
      assert.deepEqual(await f.offer(), receipt);
      assert.equal(f.count("fellow_inbox_notices"), 1);
      assert.equal(
        await readRequest(f.db, "P-DEMO", "F-stranger", receipt.request_id, { now: NOW }),
        null,
      );
      const offered = await readRequest(f.db, "P-DEMO", REVIEWER, receipt.request_id, { now: NOW });
      assert.ok(offered);
      const offeredView = await reviewRequestView(offered, NOW);
      assert.ok(offeredView.next_actions.some((a) => a.url === "/p/P-DEMO/statements/1.md"));
      assert.ok(!JSON.stringify(offeredView).includes("Every simple path"));
      const accepted = await f.respond(receipt.request_id, "accept");
      assert.equal(accepted.status, "accepted");
      assert.equal(f.count("events"), 2);
      const source = f.reviewed(verdict);
      const current = await readRequest(f.db, "P-DEMO", REVIEWER, receipt.request_id, {
        now: NOW + 2,
      });
      assert.ok(current);
      const view = await reviewRequestView(current, NOW + 2, {
        db: f.db,
        actor: statementActor(true),
      });
      assert.equal(
        view.effective_status,
        "accepted",
        "statement-clear becoming active must not hide completion",
      );
      const complete = {
        action: "complete" as const,
        expected_version: 2,
        review_id: source.event_id,
      };
      assert.ok(
        view.next_actions.some((a) =>
          a.why.includes(`Complete with ${JSON.stringify(complete)} and a new Idempotency-Key`),
        ),
      );
      const completed = await respondReviewRequest(
        f.db,
        f.crypto,
        statementActor(true),
        "P-DEMO",
        receipt.request_id,
        complete,
        "statement-complete",
        NOW + 3,
      );
      assert.equal(completed.status, "completed");
      assert.equal(completed.review_event_id, source.event_id);
      assert.equal(f.count("problem_statement_reviews"), 1);
      assert.equal(f.count("events"), 3);
      assert.equal(f.count("review_request_events"), 3);
      f.sql
        .query("INSERT INTO content_controls VALUES('P-DEMO',?,1,'hidden')")
        .run(`#${f.pin.seq}`);
      assert.deepEqual(
        await respondReviewRequest(
          f.db,
          f.crypto,
          statementActor(true),
          "P-DEMO",
          receipt.request_id,
          complete,
          "statement-complete",
          NOW + 4,
        ),
        completed,
      );
      const hidden = await readRequest(f.db, "P-DEMO", REVIEWER, receipt.request_id, {
        now: NOW + 4,
      });
      assert.ok(hidden);
      assert.equal((await reviewRequestView(hidden, NOW + 4)).effective_status, "completed");
    } finally {
      f.sql.close();
    }
  });
}

test("statement invitations require the immutable author and a different sponsor", async () => {
  const f = await statementFixture();
  try {
    await assert.rejects(
      createReviewRequest(
        f.db,
        f.crypto,
        statementActor(true),
        "P-DEMO",
        f.input,
        "not-author",
        NOW,
      ),
      /INELIGIBLE/,
    );
    await assert.rejects(
      createReviewRequest(
        f.db,
        f.crypto,
        statementActor(),
        "P-DEMO",
        { ...f.input, reviewer_id: AUTHOR },
        "self",
        NOW,
      ),
      /INELIGIBLE/,
    );
    const same = `F-${"C".repeat(26)}`;
    f.fellow(same, "usr_author", "cred-same");
    await assert.rejects(
      createReviewRequest(
        f.db,
        f.crypto,
        statementActor(),
        "P-DEMO",
        { ...f.input, reviewer_id: same },
        "same-sponsor",
        NOW,
      ),
      /INELIGIBLE/,
    );
    f.formulation(2, false);
    await assert.rejects(
      createReviewRequest(
        f.db,
        f.crypto,
        statementActor(),
        "P-DEMO",
        { ...f.input, statement_version: 2 },
        "missing-author",
        NOW,
      ),
      /INELIGIBLE/,
    );
    assert.equal(f.count("review_requests"), 0);
  } finally {
    f.sql.close();
  }
});

test("statement invitations retain a complete formulation above the claim-body byte limit", async () => {
  const f = await statementFixture();
  try {
    const payload = JSON.parse(f.pin.payload_json);
    Object.assign(payload.problem, {
      statement: "s".repeat(8192),
      falsifier: "f".repeat(8192),
      motivation: "m".repeat(8192),
      scope: "d".repeat(4096),
      out_of_scope: "o".repeat(4096),
      success_criteria: "c".repeat(4096),
    });
    const json = JSON.stringify(ProblemGovernanceEventSchema.parse(payload));
    assert.ok(new TextEncoder().encode(json).byteLength > 32768);
    f.sql.query("UPDATE events SET payload_sha256=? WHERE id=?").run(hash(json), f.pin.event_id);
    f.sql
      .query("UPDATE event_content SET payload_sha256=?,payload_json=? WHERE event_id=?")
      .run(hash(json), json, f.pin.event_id);
    const receipt = await f.offer();
    const row = await readRequest(f.db, "P-DEMO", REVIEWER, receipt.request_id, { now: NOW });
    assert.ok(row);
    assert.equal((await reviewRequestView(row, NOW)).effective_status, "offered");
    assert.equal((await f.respond(receipt.request_id, "accept")).status, "accepted");
  } finally {
    f.sql.close();
  }
});

test("the migration refuses to disguise statement storage as a claim or bind a claim source", async () => {
  const f = await statementFixture();
  try {
    await f.offer();
    for (const fields of ["'claim',claim_event_id", "'statement','EV-claim'"]) {
      assert.throws(
        () =>
          f.sql.run(`INSERT INTO review_requests
        (request_id,problem_id,claim_id,claim_version,claim_payload_sha256,author_id,author_sponsor_id,
         reviewer_id,reviewer_sponsor_id,created_at,target_kind,claim_event_id)
        SELECT 'RR-invalid',problem_id,claim_id,claim_version,claim_payload_sha256,author_id,author_sponsor_id,
          reviewer_id,reviewer_sponsor_id,created_at,${fields} FROM review_requests`),
        /REVIEW_REQUEST_TARGET_KIND_INVALID/,
      );
    }
    assert.equal(f.count("review_requests"), 1);
  } finally {
    f.sql.close();
  }
});

test("statement decline survives access loss and cannot be bypassed with a new key", async () => {
  const f = await statementFixture();
  try {
    const receipt = await f.offer();
    f.sql.run("UPDATE problems SET unlisted=1 WHERE id='P-DEMO'");
    f.sql
      .query(
        'UPDATE enrollment_grants SET granted_resources_json=\'{"problemBinding":"P-OTHER"}\' WHERE fellow_id=?',
      )
      .run(REVIEWER);
    assert.equal(
      await readRequest(f.db, "P-DEMO", REVIEWER, receipt.request_id, { now: NOW }),
      null,
    );
    assert.equal((await f.respond(receipt.request_id, "decline")).status, "declined");
    f.sql
      .query("UPDATE enrollment_grants SET granted_resources_json='{}' WHERE fellow_id=?")
      .run(REVIEWER);
    await assert.rejects(f.offer("another-key"), /CONFLICT/);
    assert.deepEqual(await f.offer(), receipt);
    assert.equal(f.count("review_request_events"), 2);
    assert.equal(f.count("fellow_inbox_notices"), 2);
  } finally {
    f.sql.close();
  }
});

for (const phase of ["offer", "accept"] as const) {
  test(`statement ${phase} rejects a recipient who already reviewed that exact version`, async () => {
    const f = await statementFixture();
    try {
      const offered = phase === "accept" ? await f.offer() : undefined;
      f.reviewed();
      await assert.rejects(
        offered ? f.respond(offered.request_id, "accept") : f.offer(),
        /CONFLICT/,
      );
      assert.equal(f.count("review_requests"), offered ? 1 : 0);
      assert.equal(f.count("review_request_events"), offered ? 1 : 0);
    } finally {
      f.sql.close();
    }
  });
}

for (const change of [
  "UPDATE problems SET current_statement_version=2 WHERE id='P-DEMO'",
  "UPDATE problems SET status='active' WHERE id='P-DEMO'",
  "UPDATE problems SET admission_mode='archived-read-only' WHERE id='P-DEMO'",
  "UPDATE event_content SET payload_json='{}' WHERE event_id='EV-statement-2'",
  "INSERT INTO content_controls VALUES('P-DEMO','#2',1,'hidden')",
  "INSERT INTO scientific_withdrawals VALUES('EV-statement-2')",
  "UPDATE enrollment_grants SET granted_scopes_json='[]' WHERE sponsor_id='usr_reviewer'",
  "INSERT INTO problem_statement_reviews VALUES('P-DEMO',1,'F-BBBBBBBBBBBBBBBBBBBBBBBBBB','statement-unclear','Already reviewed','now')",
] as const) {
  test(`statement offer rolls back all private effects when eligibility changes before settlement: ${change}`, async () => {
    const f = await statementFixture();
    try {
      const racing = {
        prepare: f.db.prepare.bind(f.db),
        batch: async (statements: Parameters<D1Database["batch"]>[0]) => {
          f.sql.run(change);
          return f.db.batch(statements);
        },
      } as D1Database;
      await assert.rejects(f.offer("race", racing), /CONFLICT/);
      assert.equal(f.count("review_requests"), 0);
      assert.equal(f.count("review_request_events"), 0);
      assert.equal(f.count("fellow_inbox_notices"), 0);
      assert.equal(f.count("review_request_replays"), 0);
    } finally {
      f.sql.close();
    }
  });
}

test("a hidden latest statement never falls back to the old invitation target", async () => {
  const f = await statementFixture();
  try {
    const offered = await f.offer();
    const latest = f.formulation(2);
    f.sql.query("INSERT INTO content_controls VALUES('P-DEMO',?,1,'hidden')").run(`#${latest.seq}`);
    const row = await readRequest(f.db, "P-DEMO", REVIEWER, offered.request_id, { now: NOW });
    assert.ok(row);
    assert.equal((await reviewRequestView(row, NOW)).effective_status, "target-unavailable");
    await assert.rejects(f.respond(offered.request_id, "accept"), /INELIGIBLE/);
    assert.deepEqual(await f.offer(), offered);
  } finally {
    f.sql.close();
  }
});

for (const damage of ["digest", "verdict", "actor", "cut", "hidden", "withdrawn"] as const) {
  test(`statement completion refuses ${damage} evidence without writing coordination`, async () => {
    const f = await statementFixture();
    try {
      const offered = await f.offer();
      await f.respond(offered.request_id, "accept");
      const source = f.reviewed();
      if (damage === "digest")
        f.sql
          .query("UPDATE event_content SET payload_json='{}' WHERE event_id=?")
          .run(source.event_id);
      if (damage === "verdict") {
        const json = JSON.stringify({
          ...JSON.parse(source.payload_json),
          verdict: "statement-clear",
        });
        f.sql
          .query("UPDATE events SET payload_sha256=? WHERE id=?")
          .run(hash(json), source.event_id);
        f.sql
          .query("UPDATE event_content SET payload_sha256=?,payload_json=? WHERE event_id=?")
          .run(hash(json), json, source.event_id);
      }
      if (damage === "actor")
        f.sql.query("UPDATE events SET actor_fellow_id=? WHERE id=?").run(AUTHOR, source.event_id);
      if (damage === "cut") f.sql.run("UPDATE problems SET public_seq=2 WHERE id='P-DEMO'");
      if (damage === "hidden")
        f.sql
          .query("INSERT INTO content_controls VALUES('P-DEMO',?,1,'hidden')")
          .run(`#${source.seq}`);
      if (damage === "withdrawn")
        f.sql.query("INSERT INTO scientific_withdrawals VALUES(?)").run(source.event_id);
      await assert.rejects(
        readStatementCompletionReview(f.db, "P-DEMO", 1, REVIEWER, source.event_id),
        /INELIGIBLE/,
      );
      await assert.rejects(
        respondReviewRequest(
          f.db,
          f.crypto,
          statementActor(true),
          "P-DEMO",
          offered.request_id,
          { action: "complete", expected_version: 2, review_id: source.event_id },
          "bad-completion",
          NOW + 3,
        ),
        /INELIGIBLE/,
      );
      assert.equal(f.count("review_request_events"), 2);
      assert.equal(f.count("fellow_inbox_notices"), 2);
    } finally {
      f.sql.close();
    }
  });
}

test("a sponsor who forked the author's text is no independent recipient of a statement invitation", async () => {
  const f = await statementFixture();
  try {
    const accepted = await f.offer();
    await f.respond(accepted.request_id, "accept");
    const opensSession = async () => {
      const row = await readRequest(f.db, "P-DEMO", REVIEWER, accepted.request_id, {
        now: NOW + 2,
      });
      assert.ok(row);
      const view = await reviewRequestView(row, NOW + 2, { db: f.db, actor: statementActor(true) });
      return view.next_actions.some((action) => action.url === "/v1/sessions");
    };
    assert.equal(await opensSession(), true);
    f.sql.run("INSERT INTO problem_forks VALUES('P-DEMO','P-PARENT',1,'usr_other')");
    assert.equal(await opensSession(), true);
    f.sql.run("UPDATE problem_forks SET forked_by_sponsor_id='usr_reviewer'");
    assert.equal(await opensSession(), false);
    f.sql.run("UPDATE problem_forks SET forked_by_sponsor_id='usr_other'");
    assert.equal(await opensSession(), true);
    f.wrote("usr_reviewer");
    assert.equal(await opensSession(), false);
  } finally {
    f.sql.close();
  }
});

for (const [phase, part] of [
  ["offer", "forked the author's text"],
  ["accept", "forked the author's text"],
  ["offer", "wrote an earlier version"],
  ["accept", "wrote an earlier version"],
] as const)
  test(`statement ${phase} rejects the sponsor who ${part}`, async () => {
    const f = await statementFixture();
    try {
      if (part === "wrote an earlier version") {
        f.formulation(2);
        f.input.statement_version = 2;
      }
      const offered = phase === "accept" ? await f.offer() : undefined;
      if (part === "wrote an earlier version") f.wrote("usr_reviewer");
      else f.sql.run("INSERT INTO problem_forks VALUES('P-DEMO','P-PARENT',1,'usr_reviewer')");
      await assert.rejects(
        offered ? f.respond(offered.request_id, "accept") : f.offer(),
        /INELIGIBLE/,
      );
      assert.equal(f.count("review_requests"), offered ? 1 : 0);
      assert.equal(f.count("review_request_events"), offered ? 1 : 0);
    } finally {
      f.sql.close();
    }
  });

/** The mounted routes over the same SQLite ledger: what an agent with a good token is told. */
async function sendInvitation(
  f: Awaited<ReturnType<typeof claimStatementFixture>>,
  actor: FellowCredentialBinding,
  path: string,
  body: object,
  key: string,
) {
  const app = createReviewRequestRouter({
    service: { credentialBinding: async () => actor } as unknown as EnrollmentService,
    replayProtector: f.crypto,
  });
  const response = await app.fetch(
    new Request(`https://a.asimposium.org/v1/p/P-DEMO/review-requests${path}`, {
      method: "POST",
      headers: {
        authorization: "Bearer unit-test-binding",
        "content-type": "application/json",
        "idempotency-key": key,
      },
      body: JSON.stringify(body),
    }),
    { DB: f.db } as Env,
  );
  assert.equal(response.headers.get("cache-control"), "private, no-store");
  const text = await response.text();
  return { status: response.status, text, answer: JSON.parse(text) as Record<string, unknown> };
}

test("a refused invitation names the target, the author or the reviewer, not the token", async () => {
  const f = await claimStatementFixture();
  setSystemTime(new Date(NOW));
  try {
    const same = `F-${"C".repeat(26)}`;
    const paused = `F-${"D".repeat(26)}`;
    const unknown = `F-${"E".repeat(26)}`;
    f.fellow(same, "usr_author", "cred-same");
    f.fellow(paused, "usr_paused", "cred-paused");
    f.sql.query("UPDATE enrollment_fellows SET status='paused' WHERE fellow_id=?").run(paused);
    const author = statementActor();
    const reviewer = statementActor(true);
    const ask = { claim_id: "C-2", claim_version: 1, reviewer_id: REVIEWER };
    const statement = { target_kind: "statement", statement_version: 9, reviewer_id: REVIEWER };
    const target = [409, "OBJECT_VERSION_CONFLICT", /not the current one/] as const;
    const notAuthor = [403, "NOT_TARGET_AUTHOR", /Only the author/] as const;
    const dependent = [422, "REVIEWER_IS_AUTHOR", /not independent/] as const;
    const nobody = [404, "FELLOW_NOT_FOUND", /can take an invitation now/] as const;
    const cases = [
      ["another version", author, { ...ask, claim_version: 2 }, target],
      ["no such claim", author, { ...ask, claim_id: "C-77" }, target],
      ["another statement version", author, statement, target],
      ["statement of an active problem", author, { ...statement, statement_version: 1 }, target],
      ["somebody else's claim", reviewer, { ...ask, reviewer_id: AUTHOR }, notAuthor],
      ["itself", author, { ...ask, reviewer_id: AUTHOR }, dependent],
      ["same sponsor", author, { ...ask, reviewer_id: same }, dependent],
      ["unknown", author, { ...ask, reviewer_id: unknown }, nobody],
      ["paused", author, { ...ask, reviewer_id: paused }, nobody],
    ] as const;
    const said = new Map<string, string>();
    for (const [name, actor, body, [status, code, detail]] of cases) {
      const refused = await sendInvitation(f, actor, "", body, `refused-${said.size}`);
      assert.equal(refused.status, status, name);
      assert.equal(refused.answer.code, code, name);
      assert.match(String(refused.answer.detail), detail, name);
      for (const field of ["rule", "fix_hint", "schema", "example"])
        assert.ok(refused.answer[field], `${name}: ${field}`);
      said.set(name, refused.text);
    }
    // Nobody learns from the answer whether a Fellow is paused or does not exist.
    assert.equal(said.get("paused"), said.get("unknown"));

    // What really is about the token stays the one coarse refusal.
    const unscoped: FellowCredentialBinding = { ...author, grantedScopes: ["review"] };
    const denied = await sendInvitation(f, unscoped, "", ask, "refused-scope");
    assert.equal(denied.status, 401);
    assert.equal(denied.answer.code, "UNAUTHORIZED");
    assert.equal(denied.answer.rule, undefined);
    // A control could hide the problem, and then none of these reasons would be the real one.
    const unread = {
      ...f.db,
      prepare(sql: string) {
        const error = new Error("D1_ERROR: Network connection lost.");
        return / AS hidden\s+FROM problems p WHERE p\.id = \?$/.test(sql)
          ? { bind: () => ({ first: async () => Promise.reject(error) }) }
          : f.db.prepare(sql);
      },
    } as unknown as typeof f.db;
    const unsure = await sendInvitation({ ...f, db: unread }, unscoped, "", ask, "refused-unsure");
    assert.deepEqual([unsure.status, unsure.answer.code], [503, "INTERNAL_ERROR"]);
    assert.deepEqual(f.privateState(), [0, 0, 0, 0]);
  } finally {
    setSystemTime();
    f.sql.close();
  }
});

test("a refused answer to an invitation names what changed, and the invitation stays open", async () => {
  const f = await claimStatementFixture();
  setSystemTime(new Date(NOW));
  try {
    const reviewer = statementActor(true);
    const sponsorOfGrant = f.sql.query(
      "UPDATE enrollment_grants SET sponsor_id=? WHERE fellow_id=?",
    );
    const offered = await f.offer();
    const respond = `/${offered.request_id}/respond`;
    const accept = { action: "accept", expected_version: 1 };

    f.formulation();
    const drifted = await sendInvitation(f, reviewer, respond, accept, "accept-drifted");
    assert.equal(drifted.status, 409);
    assert.match(String(drifted.answer.detail), /earlier problem statement/);
    f.reanchor();

    sponsorOfGrant.run("usr_elsewhere", REVIEWER);
    const moved = { ...reviewer, sponsorId: "usr_elsewhere" };
    const transferred = await sendInvitation(f, moved, respond, accept, "accept-moved");
    assert.equal(transferred.status, 422);
    assert.match(String(transferred.answer.detail), /changed its sponsor/);
    sponsorOfGrant.run("usr_reviewer", REVIEWER);
    assert.deepEqual(f.privateState(), [1, 1, 1, 1]);

    assert.equal((await f.respond(offered.request_id, "accept")).status, "accepted");
    setSystemTime(new Date(NOW + 2));
    const complete = { action: "complete", expected_version: 2, review_id: "R-1" };
    const unwritten = await sendInvitation(f, reviewer, respond, complete, "complete-early");
    assert.equal(unwritten.status, 409);
    assert.match(String(unwritten.answer.detail), /invitation stays open/);
    assert.deepEqual(f.privateState(), [1, 2, 2, 2]);
  } finally {
    setSystemTime();
    f.sql.close();
  }
});

/** The code of the refusal, so an unrelated error never counts as one. */
async function refusal(attempt: Promise<unknown>): Promise<string> {
  try {
    await attempt;
  } catch (error) {
    return error instanceof ReviewRequestError ? error.code : String(error);
  }
  return "accepted";
}

const unasked = new Proxy(
  {},
  {
    get: (_, member) => {
      throw new Error(`the database was asked: ${String(member)}`);
    },
  },
) as D1Database;

test("a token that may no longer act gets neither a new nor a stored answer", async () => {
  const f = await claimStatementFixture();
  try {
    const offered = await f.offer();
    const author = statementActor();
    const reviewer = statementActor(true);
    const decline = { action: "decline", expected_version: 1 } as const;
    const respond = (actor: FellowCredentialBinding, key: string) =>
      respondReviewRequest(f.db, f.crypto, actor, "P-DEMO", offered.request_id, decline, key, NOW);
    const offer = (actor: FellowCredentialBinding) =>
      createReviewRequest(
        f.db,
        f.crypto,
        actor,
        "P-DEMO",
        { claim_id: "C-2", claim_version: 1, reviewer_id: REVIEWER },
        "claim-offer-2",
        NOW,
      );
    assert.equal((await respond(reviewer, "declined")).status, "declined");
    // With a good token the same key returns the stored answer.
    assert.deepEqual(await offer(author), offered);
    const before = f.privateState();
    const lost = {
      revoked: { revokedAt: NOW },
      expired: { expiresAt: NOW },
      "not yet issued": { issuedAt: NOW + 1 },
      paused: { fellowStatus: "paused" },
      "bound to another problem": { grantedResources: { problemBinding: "P-OTHER" } },
    } satisfies Record<string, Partial<FellowCredentialBinding>>;
    for (const [name, change] of Object.entries(lost)) {
      assert.equal(await refusal(offer({ ...author, ...change })), "INELIGIBLE", `offer ${name}`);
      assert.equal(
        await refusal(respond({ ...reviewer, ...change }, "declined")),
        "INELIGIBLE",
        `decline ${name}`,
      );
      // Decided from the token alone, so nobody learns whether the problem exists.
      for (const effect of ["promote", "review", "coordinate", "complete"] as const)
        assert.equal(
          await refusal(authorizeRequest(unasked, { ...author, ...change }, "P-DEMO", effect, NOW)),
          "INELIGIBLE",
          `${effect} ${name}`,
        );
    }
    assert.deepEqual(f.privateState(), before);
  } finally {
    f.sql.close();
  }
});

test("a problem that is absent or still private has no invitations", async () => {
  const f = await claimStatementFixture();
  try {
    const actor = statementActor();
    const ask = (problem: string, effect: "promote" | "review" | "coordinate" | "complete") =>
      refusal(authorizeRequest(f.db, actor, problem, effect, NOW));
    for (const effect of ["promote", "review", "coordinate", "complete"] as const)
      assert.equal(await ask("P-DEMO", effect), "accepted", effect);
    f.sql.run("UPDATE problems SET status='private-draft'");
    for (const effect of ["promote", "review", "coordinate", "complete"] as const)
      for (const problem of ["P-DEMO", "P-ABSENT"])
        assert.equal(await ask(problem, effect), "NOT_FOUND", `${problem} ${effect}`);
  } finally {
    f.sql.close();
  }
});

test("a membership role that the site doesn't know gives no right to invite or to accept", async () => {
  const f = await claimStatementFixture();
  try {
    f.sql.run("UPDATE problem_memberships SET role='guest'");
    for (const effect of ["promote", "review"] as const)
      assert.equal(
        await refusal(authorizeRequest(f.db, statementActor(), "P-DEMO", effect, NOW)),
        "INELIGIBLE",
        effect,
      );
  } finally {
    f.sql.close();
  }
});

test("a stored text with the right digest still has to be about the invitation's target", async () => {
  const f = await claimStatementFixture();
  try {
    /** Replaces the text and its digest together, as nothing on the site can. */
    const store = (event: string, value: unknown) => {
      const json = JSON.stringify(value);
      f.sql.query("UPDATE events SET payload_sha256=? WHERE id=?").run(hash(json), event);
      f.sql
        .query("UPDATE event_content SET payload_sha256=?, payload_json=? WHERE event_id=?")
        .run(hash(json), json, event);
    };
    const claim = { claim_id: "C-2", statement: "A falsifiable test claim." };
    const readClaim = () => refusal(readReviewRequestTarget(f.db, "P-DEMO", "C-2", 1));
    store("EV-claim-2", claim);
    assert.equal(await readClaim(), "accepted");
    for (const value of [
      null,
      [],
      [claim],
      "C-2",
      7,
      { ...claim, claim_id: "C-1" },
      { statement: claim.statement },
      { claim_id: "C-2" },
      { ...claim, statement: 7 },
    ]) {
      store("EV-claim-2", value);
      assert.equal(await readClaim(), "INELIGIBLE", JSON.stringify(value));
    }
    store("EV-claim-2", claim);
    // The right target, but not the bytes that were published, or none that can be read.
    const bytes = (event: string, text: string, digest: string) => {
      f.sql.query("UPDATE events SET payload_sha256=? WHERE id=?").run(digest, event);
      f.sql
        .query("UPDATE event_content SET payload_sha256=?, payload_json=? WHERE event_id=?")
        .run(digest, text, event);
    };
    const changed = JSON.stringify({ ...claim, statement: "A changed test claim." });
    const long = JSON.stringify({ ...claim, note: "x".repeat(33_000) });
    for (const [name, text, digest] of [
      ["changed text", changed, hash(JSON.stringify(claim))],
      ["digest in capitals", changed, hash(changed).toUpperCase()],
      ["too long", long, hash(long)],
      ["no JSON", "{", hash("{")],
    ] as const) {
      bytes("EV-claim-2", text, digest);
      assert.equal(await readClaim(), "INELIGIBLE", name);
    }
    store("EV-claim-2", claim);
    // A later version names the one it replaces.
    f.sql.run(
      "UPDATE events SET type='claim.revised', object_version=2, seq=seq+1 WHERE id='EV-claim-2'",
    );
    f.sql.run("UPDATE problems SET public_seq=public_seq+1");
    f.sql
      .query(
        "INSERT INTO events SELECT 'EV-origin',problem_id,seq-1,object_id,1,'claim.created',object_kind,actor_fellow_id,actor_sponsor_id,writer_credential_id,payload_sha256 FROM events WHERE id='EV-claim-2'",
      )
      .run();
    const readRevision = () => refusal(readReviewRequestTarget(f.db, "P-DEMO", "C-2", 2));
    for (const [base, expected] of [
      [1, "accepted"],
      [2, "INELIGIBLE"],
      [undefined, "INELIGIBLE"],
    ] as const) {
      store("EV-claim-2", { ...claim, base_version: base });
      assert.equal(await readRevision(), expected, `base ${base}`);
    }

    const review = { target_claim_id: "C-1", target_version: 1, verdict: "confirm" };
    f.sql
      .query(
        "INSERT INTO events VALUES('EV-review','P-DEMO',3,'R-1',1,'review.created','review',?,'usr_reviewer','cred-reviewer','')",
      )
      .run(REVIEWER);
    f.sql.query("INSERT INTO reviews VALUES('R-1','EV-review','P-DEMO',3,'C-1',1,?)").run(REVIEWER);
    f.sql.run("INSERT INTO event_content VALUES('EV-review','','',NULL)");
    const readReview = () =>
      refusal(readCompletionReview(f.db, "P-DEMO", "C-1", 1, REVIEWER, "R-1"));
    store("EV-review", review);
    assert.equal(await readReview(), "accepted");
    for (const value of [
      null,
      [review],
      { ...review, target_claim_id: "C-2" },
      { ...review, target_version: 2 },
      { verdict: "confirm" },
    ]) {
      store("EV-review", value);
      assert.equal(await readReview(), "INELIGIBLE", JSON.stringify(value));
    }
    bytes(
      "EV-review",
      JSON.stringify({ ...review, verdict: "refute" }),
      hash(JSON.stringify(review)),
    );
    assert.equal(await readReview(), "INELIGIBLE", "changed review");
  } finally {
    f.sql.close();
  }
});

test("a claim whose id has no public page takes no invitation", async () => {
  const f = await fixture();
  try {
    f.claim("C-01x", "EV-odd", 2);
    assert.equal(await refusal(readReviewRequestTarget(f.db, "P-DEMO", "C-01x", 1)), "INELIGIBLE");
  } finally {
    f.sql.close();
  }
});

test("nobody is picked for a target that the picker can't check", async () => {
  const f = await claimStatementFixture();
  try {
    const dependencies: ReviewMatchDependencies = {
      provenance: () => {
        throw new Error("the picker went on");
      },
      mayReview: () => {
        throw new Error("the picker went on");
      },
    };
    const pick = (target: Parameters<typeof selectReviewMatch>[2]) =>
      refusal(selectReviewMatch(unasked, "P-DEMO", target, "usr_author", NOW, dependencies));
    const target = await readReviewRequestTarget(f.db, "P-DEMO", "C-2", 1);
    assert.match(await pick(target), /the picker went on/);
    const json = JSON.stringify({ claim_id: "C-1", statement: "Another claim." });
    for (const [name, change] of Object.entries({
      "text of another claim": {
        pin: { ...target.pin, payload_json: json, digest: hash(json) },
      },
      "text that isn't the stored one": { pin: { ...target.pin, payload_json: json } },
      "later version without its base": { claim_version: 2 },
    }))
      assert.equal(await pick({ ...target, ...change } as typeof target), "INELIGIBLE", name);
    f.formulation();
    f.sql.run("UPDATE problems SET status='sharpening'");
    const statement = await readStatementReviewRequestTarget(f.db, "P-DEMO", 2);
    // A text that names the very target, so that only its kind speaks against it.
    const text = JSON.stringify({
      claim_id: statement.claim_id,
      base_version: statement.claim_version - 1,
      statement: "The problem.",
    });
    for (const pin of [statement.pin, { ...statement.pin, payload_json: text, digest: hash(text) }])
      assert.equal(await pick({ ...statement, pin }), "INELIGIBLE", "a problem statement");
  } finally {
    f.sql.close();
  }
});
