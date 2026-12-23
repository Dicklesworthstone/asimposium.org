import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { ProblemGovernanceEventSchema, SponsorInboxResponseSchema } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import type { Env } from "../../src/env.ts";
import { SPONSOR_INVITATION_SOURCE_BYTES } from "../../src/inbox/review-invitation-source.ts";
import { createSponsorInboxRouter, readSponsorInbox } from "../../src/inbox/sponsor-inbox.ts";
import { getInboxNotices } from "../../src/inbox/store.ts";
import { sponsorMutationRefusal } from "../../src/moderation/sponsor-suspension.ts";
import { installEmptyDirectiveDisclosureTables } from "../support/directive-disclosure-read.ts";
import { installLeaseTable } from "../support/migrated-sqlite.ts";
import { installCitationReuseReadSchema } from "./citation-reuse-schema.ts";

const NOW = 1_800_000_000_000;
const FELLOW = "fellow-alice";
const SPONSOR = "usr_alice";

// Run the production predicates against SQLite; the separate mounted Worker
// journey exercises real service-envelope authentication and D1 bindings.
function fixture() {
  const sql = new Database(":memory:");
  sql.exec(`
    CREATE TABLE sponsors(sponsor_id TEXT PRIMARY KEY, tombstoned_at TEXT);
    CREATE TABLE enrollment_fellows(fellow_id TEXT PRIMARY KEY, sponsor_id TEXT, name TEXT);
    CREATE TABLE problems(id TEXT PRIMARY KEY, status TEXT, public_seq INTEGER);
    CREATE TABLE problem_memberships(problem_id TEXT, fellow_id TEXT);
    CREATE TABLE events(id TEXT,problem_id TEXT,seq INTEGER,type TEXT,object_kind TEXT,
      object_id TEXT,object_version INTEGER,payload_sha256 TEXT,actor_fellow_id TEXT);
    CREATE TABLE event_content(event_id TEXT,payload_sha256 TEXT,payload_json TEXT,redacted_at TEXT);
    CREATE TABLE content_controls(problem_id TEXT,target_ref TEXT,version INTEGER,visibility TEXT);
    CREATE TABLE scientific_withdrawals(event_id TEXT,problem_id TEXT,seq INTEGER,event_sha256 TEXT,
      retraction_id TEXT,target_kind TEXT,target_object TEXT,source_event_id TEXT,source_sha256 TEXT);
    CREATE TABLE retractions(problem_id TEXT,seq INTEGER,target_object TEXT,author_fellow_id TEXT);
    CREATE TABLE sponsor_directives(notice_id TEXT, sponsor_id TEXT, fellow_id TEXT);
    CREATE TABLE sponsor_suspension_events(event_id TEXT, sponsor_id TEXT);
    CREATE VIEW suspended_sponsors AS SELECT * FROM sponsor_suspension_events;
    CREATE TABLE fellow_inbox_notices(id TEXT PRIMARY KEY, fellow_id TEXT, problem_id TEXT,
      notice_type TEXT, seq INTEGER, title TEXT, detail TEXT, impact_kind TEXT,
      caused_by_event_id TEXT, target_id TEXT, acknowledged_at INTEGER, expires_at INTEGER,
      created_at INTEGER);
    INSERT INTO sponsors VALUES ('usr_alice',NULL),('usr_bob',NULL);
    INSERT INTO enrollment_fellows VALUES
      ('fellow-alice','usr_alice','alice-fellow'),('fellow-bob','usr_bob','bob-fellow');
    INSERT INTO problems VALUES ('P-PUBLIC','active',0),('P-PRIVATE','private-draft',0);
    ALTER TABLE problems ADD COLUMN unlisted INTEGER NOT NULL DEFAULT 0;
    ALTER TABLE problems ADD COLUMN current_statement_version INTEGER NOT NULL DEFAULT 1;
    ALTER TABLE problems ADD COLUMN admission_mode TEXT NOT NULL DEFAULT 'open';
    ALTER TABLE enrollment_fellows ADD COLUMN status TEXT NOT NULL DEFAULT 'active';
    ALTER TABLE problem_memberships ADD COLUMN role TEXT NOT NULL DEFAULT 'contributor';
    ALTER TABLE events ADD COLUMN actor_sponsor_id TEXT;
    ALTER TABLE retractions ADD COLUMN retraction_id TEXT;
    CREATE TABLE enrollment_grants(fellow_id TEXT,sponsor_id TEXT,granted_scopes_json TEXT,granted_resources_json TEXT);
    CREATE TABLE review_requests(request_id TEXT PRIMARY KEY,problem_id TEXT,target_kind TEXT,claim_id TEXT,
      claim_version INTEGER,claim_event_id TEXT,claim_payload_sha256 TEXT,author_id TEXT,author_sponsor_id TEXT,
      reviewer_id TEXT,reviewer_sponsor_id TEXT,created_at INTEGER);
    CREATE TABLE review_request_events(event_id TEXT PRIMARY KEY,request_id TEXT,version INTEGER,action TEXT,
      actor_id TEXT,occurred_at INTEGER,expires_at INTEGER,review_event_id TEXT);
    CREATE TABLE reviews(review_id TEXT,problem_id TEXT,source_event_id TEXT,source_seq INTEGER,
      target_claim_id TEXT,target_version INTEGER,reviewer_fellow_id TEXT);
    CREATE TABLE problem_statement_reviews(problem_id TEXT,version INTEGER,reviewer_fellow_id TEXT,verdict TEXT,basis TEXT);
  `);
  installCitationReuseReadSchema(sql);
  installLeaseTable(sql);
  installEmptyDirectiveDisclosureTables(sql);
  let afterPageRead: (() => void) | undefined;
  let reads = 0;
  let failure: { at: number; message: string } | undefined;
  const failing = () => {
    if (reads === failure?.at) throw new Error(`D1_ERROR: ${failure.message} PRIVATE_SQL_TEXT`);
  };
  const db = {
    prepare(query: string) {
      let values: (string | number | null)[] = [];
      return {
        bind(...bindings: (string | number | null)[]) {
          values = bindings;
          return this;
        },
        async first() {
          reads++;
          failing();
          const result = sql.query(query).get(...values);
          if (query.includes("AS notices_json")) afterPageRead?.();
          return result ?? null;
        },
        async all() {
          reads++;
          failing();
          const results = sql.query(query).all(...values);
          if (query.includes("AS source_answer_reference")) afterPageRead?.();
          return { results };
        },
      };
    },
  } as unknown as D1Database;
  const router = createSponsorInboxRouter({
    db,
    verifiedSponsor: async (request, route, action) => {
      expect(route).toBe("/v1/sponsors/inbox");
      expect(action).toBe("inbox.read");
      const sponsorId = request.headers.get("x-test-sponsor") ?? SPONSOR;
      if (sponsorId === "deny") return new Response('{"code":"WRONG_PRINCIPAL"}', { status: 403 });
      return {
        principal: { type: "sponsor", sponsorId },
        rawBody: new Uint8Array(await request.arrayBuffer()),
      };
    },
  });
  return {
    sql,
    db,
    get reads() {
      return reads;
    },
    onPageRead(callback: () => void) {
      afterPageRead = callback;
    },
    /** Fails the given read, counted from here. */
    failAt(read: number, message: string) {
      failure = { at: reads + read, message };
    },
    event(
      seq: number,
      type: string,
      object: string,
      payload: unknown,
      actor = FELLOW,
      problem = "P-PUBLIC",
    ) {
      const id = `EV-source-${seq}`;
      const body = JSON.stringify(payload);
      const digest = createHash("sha256").update(body).digest("hex");
      sql
        .query("INSERT INTO events VALUES (?,?,?,?,?,?,?,?,?,?)")
        .run(
          id,
          problem,
          seq,
          type,
          type.split(".")[0]!,
          object,
          1,
          digest,
          actor,
          actor === FELLOW ? SPONSOR : "usr_bob",
        );
      sql.query("INSERT INTO event_content VALUES (?,?,?,NULL)").run(id, digest, body);
      sql.query("UPDATE problems SET public_seq = MAX(public_seq, ?) WHERE id=?").run(seq, problem);
      return id;
    },
    add(
      seq: number,
      options: {
        fellow?: string;
        problem?: string | null;
        type?: string;
        acknowledged?: number | null;
        expires?: number | null;
        target?: string | null;
        detail?: string;
        cause?: string | null;
        impactKind?: string;
      } = {},
    ) {
      const id = `${options.fellow ?? FELLOW}-${seq}`;
      sql
        .query(`INSERT INTO fellow_inbox_notices VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
        .run(
          id,
          options.fellow ?? FELLOW,
          options.problem ?? null,
          options.type ?? "impact_echo",
          seq,
          `Notice ${seq}`,
          options.detail ?? "PRIVATE_OWN_NOTICE",
          options.impactKind ?? (options.type ? null : "gap_closed"),
          options.cause ?? null,
          options.target ?? null,
          options.acknowledged ?? null,
          options.expires ?? null,
          NOW,
        );
      return id;
    },
    request(body: unknown = { fellow_id: FELLOW }, sponsor = SPONSOR, query = "") {
      return router.request(
        `https://a.asimposium.org/v1/sponsors/inbox${query}`,
        {
          method: "POST",
          headers: { "content-type": "application/json", "x-test-sponsor": sponsor },
          body: typeof body === "string" ? body : JSON.stringify(body),
        },
        { DB: db } as Env,
      );
    },
    read(
      input: { since?: number; limit?: number; unacknowledged_only?: boolean } = {},
      sponsor = SPONSOR,
    ) {
      return readSponsorInbox(db, sponsor, { fellow_id: FELLOW, ...input }, NOW);
    },
  };
}

async function page(response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("private, no-store");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("x-robots-tag")).toBe("noindex, nofollow");
  return SponsorInboxResponseSchema.parse(await response.json());
}

function invitationFixture(
  kind: "claim" | "statement" = "claim",
  role: "author" | "reviewer" = "reviewer",
) {
  const f = fixture();
  const author = role === "author" ? FELLOW : "fellow-bob";
  const reviewer = role === "reviewer" ? FELLOW : "fellow-bob";
  const authorSponsor = role === "author" ? SPONSOR : "usr_bob";
  const reviewerSponsor = role === "reviewer" ? SPONSOR : "usr_bob";
  const requestId = `RR-${"a".repeat(32)}`;
  const claim = "C-1";
  f.sql.exec(`INSERT INTO problem_memberships VALUES ('P-PUBLIC','fellow-alice','contributor'),('P-PUBLIC','fellow-bob','contributor');
    INSERT INTO enrollment_grants VALUES ('fellow-alice','usr_alice','["promote","review"]','{}'),
      ('fellow-bob','usr_bob','["promote","review"]','{}');`);
  const payload =
    kind === "statement"
      ? ProblemGovernanceEventSchema.parse({
          action: "publish",
          acting_principal: { type: "sponsor", id: "usr_publisher" },
          source_fellow_id: author,
          scientific_author: {
            fellow_id: author,
            sponsor_id: authorSponsor,
            session_id: null,
            model_self_declared: "fixture-model",
            harness: "fixture-harness",
          },
          previous_status: "private-draft",
          previous_statement_version: 1,
          problem: {
            id: "P-PUBLIC",
            title: "Finite paths",
            status: "sharpening",
            current_statement_version: 1,
            statement:
              "INVITATION_SOURCE_PRIVATE_CANARY: every finite path has one more vertex than edges.",
            falsifier: "A finite path with a different vertex count.",
            motivation: "Check the finite boundary.",
            updated_at: new Date(NOW).toISOString(),
          },
        })
      : { claim_id: claim, statement: "INVITATION_SOURCE_PRIVATE_CANARY: a falsifiable claim." };
  const source = f.event(
    1,
    kind === "statement" ? "problem.admitted" : "claim.created",
    kind === "statement" ? "P-PUBLIC" : claim,
    payload,
    author,
  );
  if (kind === "statement")
    f.sql.exec("UPDATE problems SET status='sharpening' WHERE id='P-PUBLIC'");
  const digest = (
    f.sql.query("SELECT payload_sha256 FROM events WHERE id=?").get(source) as {
      payload_sha256: string;
    }
  ).payload_sha256;
  f.sql
    .query("INSERT INTO review_requests VALUES(?,'P-PUBLIC',?,?,1,?,?,?,?,?,?,?)")
    .run(
      requestId,
      kind,
      kind === "statement" ? "P-PUBLIC" : claim,
      source,
      digest,
      author,
      authorSponsor,
      reviewer,
      reviewerSponsor,
      NOW - 10,
    );
  let version = 0;
  function transition(action: "offer" | "accept" | "decline" | "cancel" | "complete") {
    version++;
    const event = `RRE-invitation-${version}`,
      at = NOW - 11 + version;
    f.sql
      .query("INSERT INTO review_request_events VALUES(?,?,?,?,?,?,?,?)")
      .run(
        event,
        requestId,
        version,
        action,
        action === "offer" || action === "cancel" ? author : reviewer,
        at,
        NOW + 100000,
        action === "complete" ? "EV-review-completion" : null,
      );
    const recipient = action === "offer" || action === "cancel" ? reviewer : author;
    const next = (
      f.sql
        .query("SELECT COALESCE(MAX(seq),0)+1 AS seq FROM fellow_inbox_notices WHERE fellow_id=?")
        .get(recipient) as { seq: number }
    ).seq;
    const id = f.add(next, {
      fellow: recipient,
      problem: "P-PUBLIC",
      type: action === "decline" ? "review_decline" : "review_request",
      target: requestId,
      detail: "Untrusted prose names C-999@7 and RR-ffffffffffffffffffffffffffffffff.",
    });
    f.sql
      .query("UPDATE fellow_inbox_notices SET id=?,created_at=? WHERE id=?")
      .run(`IN-${event}`, at, id);
    return `IN-${event}`;
  }
  const noticeId = transition("offer");
  return {
    ...f,
    get reads() {
      return f.reads;
    },
    requestId,
    source,
    digest,
    author,
    reviewer,
    noticeId,
    transition,
    kind,
  };
}

describe("sponsor review invitation context", () => {
  test.each(["claim", "statement"] as const)(
    "%s context pins durable request, source and recipient without Fellow actions",
    async (kind) => {
      const f = invitationFixture(kind);
      try {
        const before = f.sql.query("SELECT * FROM fellow_inbox_notices ORDER BY id").all();
        const result = await f.read();
        expect(result?.items[0]?.review_invitation).toEqual({
          request_id: f.requestId,
          version: 1,
          effective_status: "offered",
          role: "reviewer",
          actionable: true,
          target:
            kind === "claim"
              ? { kind, claim_id: "C-1", version: 1, through: 1 }
              : { kind, version: 1, through: 1 },
        });
        expect(f.reads).toBe(2);
        expect(JSON.stringify(result)).not.toContain("INVITATION_SOURCE_PRIVATE_CANARY");
        expect(JSON.stringify(result)).not.toContain("payload_json");
        expect(JSON.stringify(result)).not.toContain("source_review_invitation_pin");
        expect(JSON.stringify(result)).not.toContain("next_actions");
        expect(f.sql.query("SELECT * FROM fellow_inbox_notices ORDER BY id").all()).toEqual(before);
        expect(await f.read({}, "usr_bob")).toBeUndefined();
        f.transition("accept");
        expect((await f.read())?.items[0]?.review_invitation).toMatchObject({
          version: 2,
          effective_status: "accepted",
          actionable: true,
        });
        f.transition("complete");
        f.sql.exec("UPDATE problems SET status='active' WHERE id='P-PUBLIC'");
        expect((await f.read())?.items[0]?.review_invitation).toMatchObject({
          version: 3,
          effective_status: "completed",
          actionable: false,
        });
      } finally {
        f.sql.close();
      }
    },
  );

  test("an author's acceptance notice explains coordination without offering a recipient handoff", async () => {
    const f = invitationFixture("statement", "author");
    try {
      f.transition("accept");
      expect((await f.read())?.items[0]?.review_invitation).toMatchObject({
        role: "author",
        effective_status: "accepted",
        actionable: false,
      });
    } finally {
      f.sql.close();
    }
  });

  test.each([
    "decline",
    "cancel",
    "expiry",
    "revision",
    "archived",
    "already-reviewed",
    "grant",
    "sponsor",
  ] as const)("%s preserves history without a stale review handoff", async (change) => {
    const f = invitationFixture("statement");
    try {
      if (change === "decline" || change === "cancel") f.transition(change);
      if (change === "expiry") f.sql.exec(`UPDATE review_request_events SET expires_at=${NOW}`);
      if (change === "revision")
        f.sql.exec("UPDATE problems SET current_statement_version=2 WHERE id='P-PUBLIC'");
      if (change === "archived")
        f.sql.exec("UPDATE problems SET admission_mode='archived-read-only' WHERE id='P-PUBLIC'");
      if (change === "already-reviewed")
        f.sql.exec(
          "INSERT INTO problem_statement_reviews VALUES('P-PUBLIC',1,'fellow-alice','statement-unclear','Recorded review')",
        );
      if (change === "grant")
        f.sql.exec(
          "UPDATE enrollment_grants SET granted_scopes_json='[]' WHERE fellow_id='fellow-alice'",
        );
      if (change === "sponsor")
        f.sql.exec("UPDATE review_requests SET reviewer_sponsor_id='usr_previous'");
      const result = await f.read();
      expect(result?.items[0]?.review_invitation?.actionable).toBe(false);
      expect(result?.items[0]?.review_invitation?.target).toEqual({
        kind: "statement",
        version: 1,
        through: 1,
      });
      if (change === "revision")
        expect(result?.items[0]?.review_invitation?.effective_status).toBe("target-unavailable");
      if (change === "expiry")
        expect(result?.items[0]?.review_invitation?.effective_status).toBe("expired");
    } finally {
      f.sql.close();
    }
  });

  test.each([
    "hidden",
    "redacted",
    "withdrawn",
    "digest",
    "payload",
    "foreign-request",
    "foreign-problem",
    "forged-notice",
    "unlisted-roster",
    "unlisted-grant",
  ] as const)(
    "%s keeps the durable notice but omits unverifiable invitation context",
    async (change) => {
      const f = invitationFixture("statement");
      try {
        if (change === "hidden")
          f.sql.exec("INSERT INTO content_controls VALUES ('P-PUBLIC','#1',1,'hidden')");
        if (change === "redacted") f.sql.exec("UPDATE event_content SET redacted_at='hidden'");
        if (change === "withdrawn")
          f.sql
            .query("INSERT INTO scientific_withdrawals(source_event_id) VALUES(?)")
            .run(f.source);
        if (change === "digest") f.sql.exec("UPDATE event_content SET payload_json='{}'");
        if (change === "payload") {
          const body = JSON.stringify({
            problem: { id: "P-FOREIGN", current_statement_version: 1 },
          });
          const digest = createHash("sha256").update(body).digest("hex");
          f.sql.query("UPDATE event_content SET payload_json=?,payload_sha256=?").run(body, digest);
          f.sql.query("UPDATE events SET payload_sha256=?").run(digest);
          f.sql.query("UPDATE review_requests SET claim_payload_sha256=?").run(digest);
        }
        if (change === "foreign-request")
          f.sql.exec(`UPDATE fellow_inbox_notices SET target_id='RR-${"b".repeat(32)}'`);
        if (change === "foreign-problem")
          f.sql.exec("UPDATE review_requests SET problem_id='P-PRIVATE'");
        if (change === "forged-notice")
          f.sql.exec("UPDATE fellow_inbox_notices SET id='forged-notice'");
        if (change === "unlisted-roster") {
          f.sql.exec("UPDATE problems SET unlisted=1 WHERE id='P-PUBLIC'");
          f.sql.exec(
            "UPDATE problem_memberships SET fellow_id='former-fellow' WHERE fellow_id='fellow-alice'",
          );
        }
        if (change === "unlisted-grant") {
          f.sql.exec("UPDATE problems SET unlisted=1 WHERE id='P-PUBLIC'");
          f.sql.exec(
            "UPDATE enrollment_grants SET granted_resources_json='{\"problemBinding\":\"P-OTHER\"}' WHERE fellow_id='fellow-alice'",
          );
        }
        const result = await f.read();
        expect(result?.items).toHaveLength(1);
        expect(result?.items[0]?.review_invitation).toBeUndefined();
        expect(result?.fellow_unacknowledged_count).toBe(1);
      } finally {
        f.sql.close();
      }
    },
  );

  test.each([
    "INSERT INTO content_controls VALUES ('P-PUBLIC','#1',1,'hidden')",
    "UPDATE event_content SET payload_json='{}'",
    "INSERT INTO scientific_withdrawals(source_event_id) VALUES ('EV-source-1')",
    "UPDATE problems SET public_seq=2 WHERE id='P-PUBLIC'",
    "UPDATE problems SET current_statement_version=2 WHERE id='P-PUBLIC'",
    "UPDATE problems SET status='active' WHERE id='P-PUBLIC'",
    "UPDATE enrollment_grants SET granted_scopes_json='[]' WHERE fellow_id='fellow-alice'",
    "UPDATE review_request_events SET action='cancel'",
  ])("the final inbox witness rejects a changed invitation snapshot: %s", async (change) => {
    const f = invitationFixture("statement");
    try {
      f.onPageRead(() => f.sql.exec(change));
      await expect(f.read()).rejects.toThrow("SPONSOR_INBOX_CHANGED");
    } finally {
      f.sql.close();
    }
  });

  test("ownership and lookahead invitation changes cannot escape the final witness", async () => {
    const f = invitationFixture("statement");
    try {
      f.onPageRead(() =>
        f.sql.exec(
          "UPDATE enrollment_fellows SET sponsor_id='usr_bob' WHERE fellow_id='fellow-alice'",
        ),
      );
      expect(await f.read()).toBeUndefined();
    } finally {
      f.sql.close();
    }
    const lookahead = invitationFixture("claim");
    try {
      lookahead.sql.exec("UPDATE fellow_inbox_notices SET seq=2");
      lookahead.add(1, { type: "protocol_notice" });
      lookahead.onPageRead(() =>
        lookahead.sql.exec("UPDATE review_request_events SET expires_at=1"),
      );
      await expect(lookahead.read({ limit: 1 })).rejects.toThrow("SPONSOR_INBOX_CHANGED");
    } finally {
      lookahead.sql.close();
    }
  });

  test("bounded source bodies are deduplicated across notices before either page is returned", async () => {
    const f = invitationFixture("statement");
    try {
      const body = JSON.parse(
        (
          f.sql.query("SELECT payload_json FROM event_content WHERE event_id=?").get(f.source) as {
            payload_json: string;
          }
        ).payload_json,
      );
      // Valid governance snapshots may include many stewards. This retained
      // source is intentionally larger than half the page's byte budget.
      body.governance = {
        created_at: new Date(NOW).toISOString(),
        sponsor_id: "usr_bob",
        created_by_fellow_id: "fellow-bob",
        areas: [],
        famous_guardrail: null,
        admission_mode: "open",
        writer_cap: null,
        stewards: Array.from({ length: 3600 }, (_, n) => ({
          sponsor_id: `usr_steward_${n}`,
          is_founding: false,
          created_at: new Date(NOW).toISOString(),
        })),
      };
      const payload = JSON.stringify(ProblemGovernanceEventSchema.parse(body));
      expect(new TextEncoder().encode(payload).byteLength).toBeGreaterThan(
        SPONSOR_INVITATION_SOURCE_BYTES / 2,
      );
      expect(new TextEncoder().encode(payload).byteLength).toBeLessThan(
        SPONSOR_INVITATION_SOURCE_BYTES,
      );
      const digest = createHash("sha256").update(payload).digest("hex");
      f.sql
        .query("UPDATE event_content SET payload_json=?,payload_sha256=? WHERE event_id=?")
        .run(payload, digest, f.source);
      f.sql.query("UPDATE events SET payload_sha256=? WHERE id=?").run(digest, f.source);
      f.sql.query("UPDATE review_requests SET claim_payload_sha256=?").run(digest);
      f.transition("cancel");
      const result = await f.read();
      expect(result?.items).toHaveLength(2);
      expect(
        result?.items.every((item) => item.review_invitation?.effective_status === "cancelled"),
      ).toBe(true);
      expect(f.reads).toBe(2);
      expect(JSON.stringify(result).length).toBeLessThan(3000);
      f.sql.exec(
        "INSERT INTO problems(id,status,public_seq) VALUES('P-SECOND','sharpening',0); INSERT INTO problem_memberships VALUES('P-SECOND','fellow-alice','contributor')",
      );
      body.problem.id = "P-SECOND";
      const secondPayload = ProblemGovernanceEventSchema.parse(body);
      const secondSource = f.event(
        2,
        "problem.admitted",
        "P-SECOND",
        secondPayload,
        "fellow-bob",
        "P-SECOND",
      );
      const secondDigest = createHash("sha256").update(JSON.stringify(secondPayload)).digest("hex");
      const secondRequest = `RR-${"b".repeat(32)}`;
      f.sql
        .query(
          "INSERT INTO review_requests VALUES(?,'P-SECOND','statement','P-SECOND',1,?,?,'fellow-bob','usr_bob','fellow-alice','usr_alice',?)",
        )
        .run(secondRequest, secondSource, secondDigest, NOW);
      f.sql
        .query(
          "INSERT INTO review_request_events VALUES('RRE-second',?,1,'offer','fellow-bob',?,?,NULL)",
        )
        .run(secondRequest, NOW, NOW + 100000);
      const id = f.add(3, { type: "review_request", problem: "P-SECOND", target: secondRequest });
      f.sql.query("UPDATE fellow_inbox_notices SET id='IN-RRE-second' WHERE id=?").run(id);
      const bounded = await f.read();
      expect(bounded?.items).toHaveLength(3);
      expect(bounded?.items.slice(0, 2).every((item) => item.review_invitation !== undefined)).toBe(
        true,
      );
      expect(bounded?.items[2]?.review_invitation).toBeUndefined();
      expect(bounded?.fellow_unacknowledged_count).toBe(3);
    } finally {
      f.sql.close();
    }
  });
});

function feedback(
  f: ReturnType<typeof fixture>,
  kind = "review",
  hypothesis = false,
  noticeSeq = 1,
) {
  const target = hypothesis ? "H-1" : "C-1@1";
  f.event(
    1,
    hypothesis ? "hypothesis.created" : "claim.created",
    hypothesis ? "H-1" : "C-1",
    hypothesis
      ? { hypothesis_id: "H-1", statement: "A proposed route with a falsifier." }
      : { claim_id: "C-1", statement: "A published statement." },
  );
  const reference = kind === "review" ? "R-ABC" : "E-ABC";
  const cause = f.event(
    2,
    `${kind}.created`,
    reference,
    kind === "review"
      ? { target_claim_id: "C-1", target_version: 1, body_md: "SOURCE_REVIEW_BODY" }
      : {
          bears_on_kind: hypothesis ? "hypothesis" : "claim",
          bears_on_id: hypothesis ? "H-1" : "C-1",
          bears_on_version: hypothesis ? null : 1,
          direction: "informs",
          body_md: "SOURCE_EVIDENCE_BODY",
        },
    "fellow-bob",
  );
  const id = f.add(noticeSeq, { type: "object_critique", problem: "P-PUBLIC", target, cause });
  return { cause, reference, id };
}

describe("sponsor exact publication references", () => {
  test("statement notices recover the exact public revision and cursor after another revision, for both inboxes", async () => {
    const f = fixture();
    try {
      const problem = "P-PUBLIC";
      const revise = (seq: number, version: number) => {
        const publication = ProblemGovernanceEventSchema.parse({
          action: "revise-statement",
          acting_principal: { type: "sponsor", id: SPONSOR },
          source_fellow_id: FELLOW,
          previous_status: "active",
          previous_statement_version: version - 1,
          problem: {
            id: problem,
            title: "Retained formulation",
            status: "active",
            current_statement_version: version,
            statement: `Scientific question at S@${version}.`,
            falsifier: "An admissible counterexample disproves the bound.",
            motivation: "Determine which bounds survive.",
            updated_at: new Date(NOW).toISOString(),
          },
        });
        const cause = f.event(seq, "problem.statement-revised", problem, publication);
        f.sql.query("UPDATE events SET object_version=? WHERE id=?").run(version, cause);
        return cause;
      };
      const first = revise(3, 4);
      f.add(1, {
        problem,
        cause: first,
        type: "statement_revision",
        detail: "Untrusted prose mentions S@999.",
      });
      revise(8, 9);
      const expected = { version: 4, through: 3 };
      const readFellow = () => getInboxNotices(f.db, FELLOW, { limit: 50 }, NOW);
      const fellow = await readFellow();
      expect(fellow.items[0]?.statement_source).toEqual(expected);
      expect(fellow.items[0]?.next_actions?.[0]?.url).toBe(
        "/p/P-PUBLIC/statements/4.json?through=3",
      );
      const sponsor = await f.read();
      expect(sponsor?.items[0]?.statement_source).toEqual(expected);
      expect(JSON.stringify(sponsor)).not.toContain("source_statement_pin");
      const redact = () =>
        f.sql.query("UPDATE event_content SET redacted_at='withdrawn' WHERE event_id=?").run(first);
      f.onPageRead(redact);
      await expect(readFellow()).rejects.toThrow("INBOX_PAGE_CHANGED");
      expect((await readFellow()).items).toEqual([]);
      expect((await readFellow()).unacknowledged_count).toBe(0);
      f.sql.query("UPDATE event_content SET redacted_at=NULL WHERE event_id=?").run(first);
      await expect(f.read()).rejects.toThrow("SPONSOR_INBOX_CHANGED");
      expect((await f.read())?.items).toEqual([]);
      expect((await f.read())?.fellow_unacknowledged_count).toBe(0);
    } finally {
      f.sql.close();
    }
  });
  test.each([
    ["review", false],
    ["evidence", false],
    ["evidence", true],
  ] as const)(
    "%s feedback on a hypothesis=%s exposes only the exact public cause",
    async (kind, hypothesis) => {
      const f = fixture();
      try {
        const { reference } = feedback(f, kind, hypothesis);
        const before = f.sql.query("SELECT * FROM fellow_inbox_notices").all();
        const result = await f.read();
        expect(result?.items[0]?.source_refs).toEqual([reference]);
        expect(JSON.stringify(result)).not.toContain("next_actions");
        expect(JSON.stringify(result)).not.toContain("SOURCE_REVIEW_BODY");
        expect(JSON.stringify(result)).not.toContain("SOURCE_EVIDENCE_BODY");
        expect(JSON.stringify(result)).not.toContain("source_evidence_id");
        expect(JSON.stringify(result)).not.toContain("source_review_id");
        expect(f.sql.query("SELECT * FROM fellow_inbox_notices").all()).toEqual(before);
      } finally {
        f.sql.close();
      }
    },
  );

  test("an answered question exposes its pinned answering claim, never the answer action", async () => {
    const f = fixture();
    try {
      f.event(1, "claim.created", "C-7", { claim_id: "C-7", statement: "A complete answer." });
      f.event(2, "question.asked", "Q-ANSWER", {
        question_id: "Q-ANSWER",
        problem_id: "P-PUBLIC",
        body_md: "Where is the published answer?",
      });
      const cause = f.event(
        3,
        "question.answered",
        "Q-ANSWER",
        { question_id: "Q-ANSWER", resolved_by_object: "C-7@1" },
        "fellow-bob",
      );
      f.add(1, { type: "object_critique", problem: "P-PUBLIC", target: "Q-ANSWER", cause });
      expect((await f.read())?.items[0]?.source_refs).toEqual(["C-7@1"]);
      f.sql.exec("INSERT INTO content_controls VALUES ('P-PUBLIC','C-7',1,'hidden')");
      expect((await f.read())?.items).toEqual([]);
    } finally {
      f.sql.close();
    }
  });

  test.each([
    "hidden",
    "redacted",
    "withdrawn",
    "cross-problem",
    "wrong-target",
    "beyond-public-cut",
  ])("an unavailable %s publication contributes no read reference", async (change) => {
    const f = fixture();
    try {
      const { cause } = feedback(f);
      if (change === "hidden")
        f.sql.exec("INSERT INTO content_controls VALUES ('P-PUBLIC','R-ABC',1,'hidden')");
      else if (change === "redacted")
        f.sql.exec(
          "UPDATE event_content SET redacted_at='2026-11-16' WHERE event_id='EV-source-2'",
        );
      else if (change === "withdrawn")
        f.sql.query("INSERT INTO scientific_withdrawals(source_event_id) VALUES (?)").run(cause);
      else if (change === "cross-problem")
        f.sql.exec("UPDATE events SET problem_id='P-PRIVATE' WHERE id='EV-source-2'");
      else if (change === "wrong-target")
        f.sql.exec("UPDATE fellow_inbox_notices SET target_id='C-2@1'");
      else f.sql.exec("UPDATE problems SET public_seq=1 WHERE id='P-PUBLIC'");
      expect((await f.read())?.items[0]?.source_refs).toBeUndefined();
      const fellow = await getInboxNotices(f.db, FELLOW, { limit: 50 }, NOW);
      if (change === "withdrawn") {
        // This synthetic row has no author-bound withdrawal event. It removes
        // the source link, but is not authority to retire the notice itself.
        expect(
          fellow.items[0]?.next_actions?.some((action) => action.url.includes("/reviews/")),
        ).toBe(false);
      } else {
        expect(fellow.items).toEqual([]);
        expect(fellow.unacknowledged_count).toBe(0);
      }
    } finally {
      f.sql.close();
    }
  });

  test.each(["sponsor", "fellow"])(
    "%s read pins source visibility through its final snapshot",
    async (reader) => {
      for (const change of [
        "INSERT INTO content_controls VALUES ('P-PUBLIC','R-ABC',1,'hidden')",
        "UPDATE event_content SET redacted_at='2026-11-16' WHERE event_id='EV-source-2'",
        "INSERT INTO scientific_withdrawals(source_event_id) VALUES ('EV-source-2')",
      ]) {
        const f = fixture();
        try {
          feedback(f);
          f.onPageRead(() => f.sql.exec(change));
          if (reader === "sponsor") await expect(f.read()).rejects.toThrow("SPONSOR_INBOX_CHANGED");
          else
            await expect(getInboxNotices(f.db, FELLOW, { limit: 50 }, NOW)).rejects.toThrow(
              "INBOX_PAGE_CHANGED",
            );
        } finally {
          f.sql.close();
        }
      }
    },
  );

  test("the sponsor pins the lookahead source as well as returned references", async () => {
    const f = fixture();
    try {
      f.add(1);
      feedback(f, "review", false, 2);
      f.onPageRead(() =>
        f.sql.exec("INSERT INTO content_controls VALUES ('P-PUBLIC','R-ABC',1,'hidden')"),
      );
      await expect(f.read({ limit: 1 })).rejects.toThrow("SPONSOR_INBOX_CHANGED");
    } finally {
      f.sql.close();
    }
  });
});

describe("sponsor inbox reads currently owned Fellow notices", () => {
  test("chronological continuation and Fellow acknowledgement filter never consume notices", async () => {
    const f = fixture();
    try {
      f.add(3);
      f.add(1, { acknowledged: NOW });
      f.add(2);
      f.add(1, { fellow: "fellow-bob", detail: "OTHER_SPONSOR_PRIVATE_CANARY" });
      const before = f.sql.query("SELECT * FROM fellow_inbox_notices ORDER BY id").all();
      const first = await page(await f.request({ fellow_id: FELLOW, limit: 2 }));
      expect(first.items.map((item) => item.seq)).toEqual([1, 2]);
      expect(first.fellow_unacknowledged_count).toBe(2);
      expect(first.next_cursor).toBe(2);
      expect(first.has_more).toBe(true);
      expect(first.omitted).toEqual(["limit_reached"]);
      expect(first.items.every((item) => !("next_actions" in item))).toBe(true);
      expect(JSON.stringify(first)).not.toContain("OTHER_SPONSOR_PRIVATE_CANARY");
      const next = await f.read({ since: first.next_cursor ?? 0, limit: 2 });
      expect(next?.items.map((item) => item.seq)).toEqual([3]);
      expect(next?.next_cursor).toBe(3);
      expect(next?.has_more).toBe(false);
      const unack = await f.read({ unacknowledged_only: true });
      expect(unack?.items.map((item) => item.seq)).toEqual([2, 3]);
      expect((await f.read({ since: 3 }))?.next_cursor).toBeNull();
      expect(f.sql.query("SELECT * FROM fellow_inbox_notices ORDER BY id").all()).toEqual(before);
    } finally {
      f.sql.close();
    }
  });

  test("expiry and problem/hypothesis visibility filter both pages and counts before LIMIT", async () => {
    const f = fixture();
    try {
      f.add(1, { expires: NOW });
      f.add(2, { problem: "P-PRIVATE", detail: "PRIVATE_DRAFT_CANARY" });
      f.add(3, { problem: "P-PUBLIC", type: "object_critique", target: "H-hidden" });
      f.add(4);
      f.add(5);
      const first = await f.read({ limit: 1 });
      expect(first?.items.map((item) => item.seq)).toEqual([4]);
      expect(first?.fellow_unacknowledged_count).toBe(2);
      expect(first?.has_more).toBe(true);
      f.sql
        .query("INSERT INTO problem_memberships(problem_id,fellow_id) VALUES ('P-PRIVATE',?)")
        .run(FELLOW);
      expect((await f.read())?.items.map((item) => item.seq)).toEqual([2, 4, 5]);
      expect((await f.read())?.fellow_unacknowledged_count).toBe(3);
    } finally {
      f.sql.close();
    }
  });

  test.each(["problem", "P-PUBLIC"])(
    "%s hide removes research previews and counts while preserving private appeal recovery",
    async (target) => {
      const f = fixture();
      try {
        const research = f.add(1, { problem: "P-PUBLIC", detail: "HIDDEN_RESEARCH_CANARY" });
        const appeal = f.add(2, {
          problem: "P-PUBLIC",
          type: "moderation_outcome",
          detail: "Your screening appeal was released; resubmit the original request.",
        });
        const account = f.add(3, { type: "protocol_notice" });
        f.sql.query("INSERT INTO content_controls VALUES ('P-PUBLIC',?,1,'hidden')").run(target);
        const first = await f.read({ limit: 1 });
        expect(first?.items.map((item) => item.id)).toEqual([appeal]);
        expect(first?.fellow_unacknowledged_count).toBe(2);
        expect(first?.has_more).toBe(true);
        const next = await f.read({ since: first?.next_cursor ?? 0, limit: 1 });
        expect(next?.items.map((item) => item.id)).toEqual([account]);
        expect(next?.has_more).toBe(false);
        expect(JSON.stringify(first)).not.toContain("HIDDEN_RESEARCH_CANARY");
        f.sql.query("INSERT INTO content_controls VALUES ('P-PUBLIC',?,2,'visible')").run(target);
        expect((await f.read())?.items.map((item) => item.id)).toEqual([research, appeal, account]);
      } finally {
        f.sql.close();
      }
    },
  );

  test("every failed read of the inbox is told apart from an empty inbox, and from one that can pass", async () => {
    const f = fixture();
    try {
      f.add(1);
      const before = f.reads;
      expect((await f.request()).status).toBe(200);
      const reads = f.reads - before;
      expect(reads).toBeGreaterThan(1);
      for (let read = 1; read <= reads; read += 1)
        for (const [message, status, wait] of [
          ["Network connection lost.", 503, "5"],
          ["no such column: detail", 500, null],
        ] as const) {
          f.failAt(read, message);
          const response = await f.request();
          expect([read, response.status, response.headers.get("retry-after")]).toEqual([
            read,
            status,
            wait,
          ]);
          expect(await response.text()).not.toContain("PRIVATE_");
        }
    } finally {
      f.sql.close();
    }
  });

  test("a whole-problem hide during hydration withholds the selected notice and lookahead", async () => {
    for (const reader of ["fellow", "sponsor"] as const) {
      const f = fixture();
      try {
        f.add(1, { type: "protocol_notice" });
        f.add(2, { problem: "P-PUBLIC", detail: "HIDDEN_LOOKAHEAD_CANARY" });
        f.onPageRead(() =>
          f.sql.exec("INSERT INTO content_controls VALUES ('P-PUBLIC','problem',1,'hidden')"),
        );
        if (reader === "fellow") {
          await expect(getInboxNotices(f.db, FELLOW, { limit: 1 }, NOW)).rejects.toThrow(
            "INBOX_PAGE_CHANGED",
          );
        } else {
          const response = await f.request({ fellow_id: FELLOW, limit: 1 });
          expect(response.status).toBe(503);
          expect(await response.text()).not.toContain("HIDDEN_LOOKAHEAD_CANARY");
        }
        const current = await f.read({ limit: 1 });
        expect(current?.fellow_unacknowledged_count).toBe(1);
        expect(current?.has_more).toBe(false);
      } finally {
        f.sql.close();
      }
    }
  });

  test("a transfer carries research notices but excludes former sponsor instructions and counts", async () => {
    const f = fixture();
    try {
      f.add(1);
      const old = f.add(2, { type: "sponsor_directive", detail: "FORMER_SPONSOR_PRIVATE_CANARY" });
      const current = f.add(3, { type: "sponsor_directive", detail: "NEW_SPONSOR_PRIVATE_CANARY" });
      const mismatched = f.add(4, { type: "sponsor_directive", detail: "WRONG_FELLOW_DIRECTIVE" });
      f.sql
        .query("INSERT INTO sponsor_directives VALUES (?,?,?),(?,?,?),(?,?,?)")
        .run(old, SPONSOR, FELLOW, current, "usr_bob", FELLOW, mismatched, "usr_bob", "fellow-bob");
      expect((await f.read())?.items.map((item) => item.seq)).toEqual([1, 2]);
      f.sql
        .query("UPDATE enrollment_fellows SET sponsor_id='usr_bob' WHERE fellow_id=?")
        .run(FELLOW);
      expect(await f.read()).toBeUndefined();
      const transferred = await f.read({}, "usr_bob");
      expect(transferred?.items.map((item) => item.seq)).toEqual([1, 3]);
      expect(transferred?.fellow_unacknowledged_count).toBe(2);
      expect(JSON.stringify(transferred)).not.toContain("FORMER_SPONSOR_PRIVATE_CANARY");
      expect(JSON.stringify(transferred)).not.toContain("WRONG_FELLOW_DIRECTIVE");
    } finally {
      f.sql.close();
    }
  });

  test("wrong sponsor, missing Fellow and tombstoned owner return the same private refusal", async () => {
    const f = fixture();
    try {
      f.add(1);
      const foreign = await f.request({ fellow_id: FELLOW }, "usr_bob");
      const missing = await f.request({ fellow_id: "fellow-missing" });
      f.sql.exec("UPDATE sponsors SET tombstoned_at='2026-01-01' WHERE sponsor_id='usr_alice'");
      const deleted = await f.request();
      for (const response of [foreign, missing, deleted]) {
        expect(response.status).toBe(404);
        expect(response.headers.get("cache-control")).toBe("private, no-store");
      }
      expect(await foreign.json()).toEqual(await missing.json());
      expect(await deleted.text()).not.toContain("PRIVATE_OWN_NOTICE");
    } finally {
      f.sql.close();
    }
  });

  test("transfer or account deletion between selection and release withholds the entire page", async () => {
    for (const change of [
      "UPDATE enrollment_fellows SET sponsor_id='usr_bob' WHERE fellow_id='fellow-alice'",
      "UPDATE sponsors SET tombstoned_at='2026-01-01' WHERE sponsor_id='usr_alice'",
    ]) {
      const f = fixture();
      try {
        f.add(1);
        f.onPageRead(() => f.sql.exec(change));
        const response = await f.request();
        expect(response.status).toBe(404);
        expect(await response.text()).not.toContain("PRIVATE_OWN_NOTICE");
      } finally {
        f.sql.close();
      }
    }
  });

  test("lost problem visibility cannot leak a selected notice or a stale unacknowledged count", async () => {
    const f = fixture();
    try {
      f.add(1);
      f.add(2, { problem: "P-PUBLIC", detail: "WITHHELD_NOTICE" });
      f.onPageRead(() =>
        f.sql.exec("UPDATE problems SET status='private-draft' WHERE id='P-PUBLIC'"),
      );
      const response = await f.request();
      expect(response.status).toBe(503);
      expect(await response.text()).not.toContain("WITHHELD_NOTICE");
      const current = await f.read({ limit: 1 });
      expect(current?.fellow_unacknowledged_count).toBe(1);
    } finally {
      f.sql.close();
    }
  });

  test("signed input rejects caller authority, coercion, invalid cursors and query parameters", async () => {
    const f = fixture();
    try {
      for (const body of [
        { fellow_id: FELLOW, sponsor_id: SPONSOR },
        { fellow_id: FELLOW, since: -1 },
        { fellow_id: FELLOW, since: Number.MAX_SAFE_INTEGER + 1 },
        { fellow_id: FELLOW, limit: 51 },
        { fellow_id: FELLOW, limit: "1" },
        { fellow_id: FELLOW, unacknowledged_only: "true" },
        "{broken",
      ])
        expect((await f.request(body)).status).toBe(422);
      expect((await f.request({ fellow_id: FELLOW }, SPONSOR, "?since=0")).status).toBe(400);
      expect((await f.request({ fellow_id: FELLOW, detail: "x".repeat(2048) })).status).toBe(400);
      const denied = await f.request({ fellow_id: FELLOW }, "deny");
      expect(denied.status).toBe(403);
      expect(denied.headers.get("cache-control")).toBe("private, no-store");
      expect(f.reads).toBe(0);
    } finally {
      f.sql.close();
    }
  });

  test("suspended sponsors retain read access while their mutations remain refused", async () => {
    const f = fixture();
    try {
      f.add(1);
      f.sql.exec("INSERT INTO sponsor_suspension_events VALUES ('SS-test','usr_alice')");
      expect(await sponsorMutationRefusal(f.db, SPONSOR, "POST", "inbox.read")).toBeUndefined();
      expect((await f.read())?.items.length).toBe(1);
      expect((await sponsorMutationRefusal(f.db, SPONSOR, "POST", "workshop.action"))?.status).toBe(
        403,
      );
    } finally {
      f.sql.close();
    }
  });

  test("source-bound impact echoes obey hides and redaction in both private readers", async () => {
    for (const kind of ["dead_end_served", "retry_trigger_fired", "gap_closed"] as const) {
      const f = fixture();
      try {
        const target = kind === "gap_closed" ? "G-1" : "DE-SOURCE";
        const source = f.event(
          1,
          kind === "gap_closed" ? "gap.filed" : "dead_end.recorded",
          target,
          { retry_when: { kind: "statement-revised" } },
        );
        const cause =
          kind === "dead_end_served"
            ? null
            : f.event(
                2,
                kind === "gap_closed" ? "gap.closed-by" : "problem.statement-revised",
                kind === "gap_closed" ? target : "P-PUBLIC",
                {},
                "fellow-bob",
              );
        const notice = f.add(1, {
          type: "impact_echo",
          impactKind: kind,
          problem: "P-PUBLIC",
          target,
          cause,
          detail: "SOURCE_BOUND_IMPACT",
        });
        const readBoth = async (visible: boolean) => {
          const fellow = await getInboxNotices(f.db, FELLOW, { limit: 1 }, NOW);
          const sponsor = await f.read({ limit: 1 });
          expect(fellow.items.map((item) => item.id)).toEqual(visible ? [notice] : []);
          expect(sponsor?.items.map((item) => item.id)).toEqual(visible ? [notice] : []);
          expect(fellow.unacknowledged_count).toBe(visible ? 1 : 0);
          expect(sponsor?.fellow_unacknowledged_count).toBe(visible ? 1 : 0);
          expect(fellow.has_more).toBe(false);
          expect(sponsor?.has_more).toBe(false);
          expect(fellow.next_cursor).toBe(visible ? 1 : null);
          expect(sponsor?.next_cursor).toBe(visible ? 1 : null);
        };
        await readBoth(true);
        for (const reference of [target, target + "@1", "#1", ...(cause === null ? [] : ["#2"])]) {
          f.sql
            .query("INSERT INTO content_controls VALUES ('P-PUBLIC',?,1,'hidden')")
            .run(reference);
          await readBoth(false);
          f.sql
            .query("INSERT INTO content_controls VALUES ('P-PUBLIC',?,2,'visible')")
            .run(reference);
          await readBoth(true);
        }
        for (const event of [source, ...(cause === null ? [] : [cause])]) {
          f.sql
            .query("UPDATE event_content SET redacted_at='redacted' WHERE event_id=?")
            .run(event);
          await readBoth(false);
          f.sql.query("UPDATE event_content SET redacted_at=NULL WHERE event_id=?").run(event);
          await readBoth(true);
        }
      } finally {
        f.sql.close();
      }
    }
  });

  test("impact echoes require their original author and exact causal target", async () => {
    for (const scenario of ["other-author", "other-gap", "other-problem", "other-retry-target"]) {
      const f = fixture();
      try {
        const retry = scenario === "other-retry-target";
        const target = retry ? "DE-SOURCE" : "G-1";
        f.event(
          1,
          retry ? "dead_end.recorded" : "gap.filed",
          target,
          { retry_when: { kind: "gap-closed", gap_id: "G-1" } },
          scenario === "other-author" ? "fellow-bob" : FELLOW,
        );
        const cause = f.event(
          2,
          "gap.closed-by",
          scenario === "other-gap" || retry ? "G-2" : "G-1",
          {},
          "fellow-bob",
          scenario === "other-problem" ? "P-PRIVATE" : "P-PUBLIC",
        );
        f.add(1, {
          type: "impact_echo",
          impactKind: retry ? "retry_trigger_fired" : "gap_closed",
          problem: "P-PUBLIC",
          target,
          cause,
        });
        expect((await getInboxNotices(f.db, FELLOW, { limit: 50 }, NOW)).items).toEqual([]);
        const sponsor = await f.read();
        expect(sponsor?.items).toEqual([]);
        expect(sponsor?.fellow_unacknowledged_count).toBe(0);
      } finally {
        f.sql.close();
      }
    }
  });

  test("an impact source hidden during hydration cannot escape through either reader", async () => {
    for (const reader of ["fellow", "sponsor"] as const) {
      const f = fixture();
      try {
        f.event(1, "dead_end.recorded", "DE-SOURCE", {});
        f.add(1, {
          type: "impact_echo",
          impactKind: "dead_end_served",
          problem: "P-PUBLIC",
          target: "DE-SOURCE",
          detail: "HIDDEN_IMPACT_SOURCE_CANARY",
        });
        f.onPageRead(() =>
          f.sql.exec("INSERT INTO content_controls VALUES ('P-PUBLIC','DE-SOURCE',1,'hidden')"),
        );
        if (reader === "fellow") {
          await expect(getInboxNotices(f.db, FELLOW, { limit: 50 }, NOW)).rejects.toThrow(
            "INBOX_PAGE_CHANGED",
          );
        } else {
          const response = await f.request();
          expect(response.status).toBe(503);
          expect(await response.text()).not.toContain("HIDDEN_IMPACT_SOURCE_CANARY");
        }
      } finally {
        f.sql.close();
      }
    }
  });
});
