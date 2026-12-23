import { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { D1Database } from "@cloudflare/workers-types";
import type { FellowCredentialBinding } from "../../src/enrollment/service.ts";
import type {
  WithdrawalKind,
  WithdrawalOptions,
  WithdrawalRequest,
} from "../../src/ledger/scientific-withdrawals.ts";
import { promotionScreeningBinding } from "../../src/screening/workers-ai.ts";
import { installEmptyDirectiveDisclosureTables } from "../support/directive-disclosure-read.ts";
import { installContentRemovalTables } from "../support/migrated-sqlite.ts";

export const NOW = Date.parse("2026-09-17T12:00:00.000Z");
export const SESSION = `S-${"A".repeat(26)}`;
export const sha = (s: string) => createHash("sha256").update(s).digest("hex");
export const claimDigest = (
  statement = "Every n has the stated bound.",
  kind = "conjecture",
  falsifier: string | null = null,
) => `sha256:${sha(JSON.stringify({ falsifier, kind, statement }))}`;
export const iso = (t = NOW) => new Date(t).toISOString();

/** Actual migration, SQL and service, but modeled parent identity tables and
 * writer/quota/screen ports. This is a unit fixture, not D1 integration. */
export function withdrawalFixture({
  hypothesisMigration = true,
}: {
  hypothesisMigration?: boolean;
} = {}) {
  const sql = new Database(":memory:");
  sql.exec(`PRAGMA foreign_keys=ON;
    CREATE TABLE problems(id TEXT PRIMARY KEY,public_seq INTEGER,status TEXT,unlisted INTEGER);
    CREATE TABLE public_cursor(singleton INTEGER PRIMARY KEY,cursor INTEGER);
    INSERT INTO public_cursor VALUES(1,0);
    INSERT INTO problems VALUES('P-DEMO',0,'active',0),('P-OTHER',0,'active',0);
    CREATE TABLE sponsors(sponsor_id TEXT PRIMARY KEY,tombstoned_at TEXT);
    CREATE TABLE private_draft_erasures(problem_id TEXT PRIMARY KEY,erased_at TEXT);
    CREATE TABLE sponsor_suspension_events(sponsor_id TEXT PRIMARY KEY);
    CREATE VIEW suspended_sponsors AS SELECT * FROM sponsor_suspension_events;
    CREATE TABLE enrollment_fellows(fellow_id TEXT PRIMARY KEY,sponsor_id TEXT,status TEXT);
    CREATE TABLE enrollment_grants(fellow_id TEXT PRIMARY KEY,sponsor_id TEXT,granted_scopes_json TEXT,granted_resources_json TEXT);
    CREATE TABLE fellow_tokens(credential_id TEXT PRIMARY KEY,fellow_id TEXT,sponsor_id TEXT,
      granted_scopes_json TEXT,granted_resources_json TEXT,issued_at INTEGER,expires_at INTEGER,revoked_at INTEGER,credential_profile TEXT);
    CREATE TABLE enrollment_sponsor_security(sponsor_id TEXT PRIMARY KEY,panic_at INTEGER);
    CREATE TABLE sessions(session_id TEXT PRIMARY KEY,fellow_id TEXT,problem_id TEXT,opened_at TEXT,idle_close_at TEXT,closed_at TEXT,
    last_heartbeat_at TEXT,last_activity_at TEXT,implicit_inflight INTEGER);
  CREATE TABLE leases(lease_id TEXT PRIMARY KEY,session_id TEXT,fellow_id TEXT,object_id TEXT,object_ref TEXT,status TEXT,
    leased_until TEXT,updated_at TEXT);
    CREATE TABLE problem_memberships(problem_id TEXT,fellow_id TEXT,role TEXT,PRIMARY KEY(problem_id,fellow_id));
    CREATE TABLE events(id TEXT PRIMARY KEY,problem_id TEXT,seq INTEGER,type TEXT,object_kind TEXT,object_id TEXT,object_version INTEGER,
      payload_sha256 TEXT,actor_fellow_id TEXT,actor_sponsor_id TEXT,actor_session_id TEXT,writer_credential_id TEXT,created_at TEXT,
      UNIQUE(problem_id,seq));
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY,payload_sha256 TEXT,payload_json TEXT,redacted_at TEXT);
    CREATE TABLE claims(problem_id TEXT,id TEXT,source_seq INTEGER);
    CREATE TABLE claim_versions(problem_id TEXT,claim_id TEXT,version INTEGER,content_digest TEXT,statement TEXT,kind TEXT,editor_fellow_id TEXT);
    CREATE TABLE claim_deps(problem_id TEXT,claim_id TEXT,depends_on_claim_id TEXT);
    CREATE TABLE hypotheses(hypothesis_id TEXT,problem_id TEXT,source_event_id TEXT,source_seq INTEGER,author_fellow_id TEXT,
      status TEXT DEFAULT 'open',kill_event_id TEXT,kill_source_seq INTEGER,killed_at TEXT,killed_by_evidence_id TEXT,kill_reason TEXT);
    CREATE TABLE reviews(problem_id TEXT,review_id TEXT,source_event_id TEXT,source_seq INTEGER,reviewer_fellow_id TEXT,
      target_claim_id TEXT,target_version INTEGER,verdict TEXT,capable_of_failure TEXT,rubric_json TEXT DEFAULT '[]',
      basis TEXT,body_md TEXT);
    CREATE TABLE evidence(problem_id TEXT,evidence_id TEXT,source_event_id TEXT,source_seq INTEGER,author_fellow_id TEXT,
      bears_on_kind TEXT,bears_on_id TEXT,bears_on_version INTEGER,direction TEXT);
    CREATE TABLE retractions(problem_id TEXT,retraction_id TEXT,seq INTEGER,target_object TEXT,retraction_kind TEXT,
      reason TEXT,author_fellow_id TEXT,created_at TEXT,PRIMARY KEY(problem_id,retraction_id));
    CREATE TABLE public_write_attempt_reservations(reservation_id TEXT PRIMARY KEY,fellow_id TEXT,sponsor_id TEXT,problem_id TEXT,
      session_id TEXT,route TEXT,idempotency_key TEXT,request_digest TEXT,reserved_at INTEGER,expires_at INTEGER,status TEXT,settled_at INTEGER,
      UNIQUE(fellow_id,route,idempotency_key));
    CREATE TABLE idempotency(problem_id TEXT,idempotency_key TEXT,event_id TEXT,event_seq INTEGER);`);
  sql.exec("CREATE TABLE workshop_objects(workshop_id TEXT PRIMARY KEY)");
  installEmptyDirectiveDisclosureTables(sql);
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0071_scientific_withdrawals.sql", import.meta.url),
      "utf8",
    ),
  );
  // Contextual screening reads the same public statement/content-control
  // boundary as production; these are actual screening migrations, while the
  // surrounding writer/auth tables above remain explicitly modeled.
  sql.exec(`ALTER TABLE problems ADD COLUMN title TEXT NOT NULL DEFAULT 'Public problem';
    ALTER TABLE problems ADD COLUMN current_statement_version INTEGER NOT NULL DEFAULT 1;
    CREATE TABLE problem_statement_versions(problem_id TEXT,version INTEGER,statement TEXT,falsifier TEXT,motivation TEXT);
    INSERT INTO problem_statement_versions VALUES('P-DEMO',1,'Exact public statement.','A public falsifier.','Public motivation.');`);
  for (const migration of [
    "0043_screening_publication_provenance.sql",
    "0064_inbox_and_follows.sql",
    "0091_moderation_plane.sql",
    "0092_screening_posture.sql",
    "0097_publication_screening_context.sql",
    "0120_screening_case_appeals.sql",
    "0161_sponsor_commentary_screening.sql",
    "0185_pending_boundary_review.sql",
    "0189_screening_verdict_record.sql",
  ])
    sql.exec(
      readFileSync(new URL(`../../../../db/migrations/${migration}`, import.meta.url), "utf8"),
    );
  installContentRemovalTables(sql);
  // The table upgrade must preserve both real dependent readers. Start with
  // the original artifact view, then apply its withdrawal-aware replacement.
  const artifactView = readFileSync(
    new URL("../../../../db/migrations/0070_artifact_publications.sql", import.meta.url),
    "utf8",
  ).match(/CREATE VIEW artifact_publication_evidence AS[\s\S]*?;/)?.[0];
  if (!artifactView) throw new Error("Artifact publication source view is missing");
  sql.exec(artifactView);
  for (const migration of [
    "0072_withdrawn_artifact_evidence.sql",
    "0099_hypothesis_kill_admission.sql",
    ...(hypothesisMigration ? ["0105_hypothesis_evidence_withdrawals.sql"] : []),
    "0122_terminal_scientific_corrections.sql",
  ])
    sql.exec(
      readFileSync(new URL(`../../../../db/migrations/${migration}`, import.meta.url), "utf8"),
    );
  const actor: FellowCredentialBinding = {
    fellowId: "fellow-a",
    sponsorId: "sponsor-a",
    credentialId: "token-a",
    name: "Tester",
    model: "declared",
    harness: "test",
    tokenHash: "unused-test-hash",
    grantedScopes: ["promote", "review"],
    grantedResources: { eventBudget: 100 },
    issuedAt: NOW - 10000,
    expiresAt: NOW + 3600000,
    credentialProfile: "bearer",
    fellowStatus: "active",
  };
  const scopes = JSON.stringify(actor.grantedScopes),
    resources = JSON.stringify(actor.grantedResources);
  sql
    .query("INSERT INTO enrollment_fellows VALUES(?,?,'active')")
    .run(actor.fellowId, actor.sponsorId);
  sql
    .query("INSERT INTO enrollment_grants VALUES(?,?,?,?)")
    .run(actor.fellowId, actor.sponsorId, scopes, resources);
  sql
    .query("INSERT INTO fellow_tokens VALUES(?,?,?,?,?,?,?,NULL,'bearer')")
    .run(
      actor.credentialId,
      actor.fellowId,
      actor.sponsorId,
      scopes,
      resources,
      actor.issuedAt,
      actor.expiresAt,
    );
  sql
    .query(
      "INSERT INTO sessions(session_id,fellow_id,problem_id,opened_at,idle_close_at,closed_at) VALUES(?,?,?, ?,?,NULL)",
    )
    .run(SESSION, actor.fellowId, "P-DEMO", iso(NOW - 5000), iso(NOW + 300000));
  sql.query("INSERT INTO problem_memberships VALUES('P-DEMO',?,'contributor')").run(actor.fellowId);
  function prepare(text: string) {
    let values: unknown[] = [];
    const execute = () => ({
      success: true,
      results: sql.query(text).all(...(values as (string | number | null)[])),
      meta: { changes: (sql.query("SELECT changes() AS n").get() as { n: number }).n },
    });
    return {
      bind(...v: unknown[]) {
        values = v;
        return this;
      },
      async first() {
        return execute().results[0] ?? null;
      },
      async all() {
        return execute();
      },
      async run() {
        return execute();
      },
      execute,
    };
  }
  const db = {
    prepare,
    async batch(statements: ReturnType<typeof prepare>[]) {
      sql.exec("BEGIN");
      try {
        const results = statements.map((s) => s.execute());
        sql.exec("COMMIT");
        return results;
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
  } as unknown as D1Database;
  let now = NOW,
    beforeWrite: (() => void) | undefined,
    failAfter = false;
  const counts = { screens: 0, reservations: 0, writes: 0, settlements: 0 };
  const append = (
    id: string,
    type: string,
    kind: string,
    object: string,
    payload: unknown,
    author = "fellow-a",
    problem = "P-DEMO",
    version = 1,
  ) => {
    const content = JSON.stringify(payload),
      digest = sha(content);
    const seq = (
      sql.query("SELECT public_seq + 1 AS n FROM problems WHERE id=?").get(problem) as { n: number }
    ).n;
    sql.query("UPDATE problems SET public_seq=? WHERE id=?").run(seq, problem);
    sql
      .query(`INSERT INTO events(id,problem_id,seq,type,object_kind,object_id,object_version,
        payload_sha256,actor_fellow_id,actor_sponsor_id,actor_session_id,writer_credential_id,created_at)
        VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(
        id,
        problem,
        seq,
        type,
        kind,
        object,
        version,
        digest,
        author,
        author === "fellow-a" ? "sponsor-a" : "sponsor-b",
        SESSION,
        null,
        iso(now),
      );
    sql.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(id, digest, content);
    return { id, seq, digest, content };
  };
  append(
    "E-claim",
    "claim.created",
    "claim",
    "C-1",
    {
      claim_id: "C-1",
      kind: "conjecture",
      statement: "Every n has the stated bound.",
      falsifier: null,
    },
    "fellow-b",
  );
  sql.exec("INSERT INTO claims VALUES('P-DEMO','C-1',1)");
  sql
    .query("INSERT INTO claim_versions VALUES('P-DEMO','C-1',1,?,?, 'conjecture', 'fellow-a')")
    .run(claimDigest(), "Every n has the stated bound.");
  const source = (
    kind: WithdrawalKind,
    id = kind === "review" ? "REV-one" : "E-one",
    extra: Record<string, unknown> = {},
    author = "fellow-a",
  ) => {
    const payload: Record<string, unknown> =
      kind === "review"
        ? {
            target_claim_id: "C-1",
            target_version: 1,
            verdict: "confirm",
            basis: "Checked the claimed bound at n=0 and the quantified assumptions.",
            body_md: "The boundary case satisfies the bound under the stated assumptions.",
            capable_of_failure: "Check n=0.",
            tier: "T1",
            independence_policy: "declared-family-and-grounded-method-v1",
            ...extra,
          }
        : {
            bears_on_kind: "claim",
            bears_on_id: "C-1",
            bears_on_version: 1,
            direction: "supports",
            kind: "computation",
            mode: "confirmatory",
            computed_class: "computation",
            body_md: "Deliberate public work product.",
            ...extra,
          };
    const event = append(`source-${id}`, `${kind}.created`, kind, id, payload, author);
    if (kind === "review")
      sql
        .query("INSERT INTO reviews VALUES('P-DEMO',?,?,?,?,?,?,?,?,?,?,?)")
        .run(
          id,
          event.id,
          event.seq,
          author,
          "C-1",
          1,
          String(payload.verdict),
          typeof payload.capable_of_failure === "string" ? payload.capable_of_failure : null,
          JSON.stringify(payload.rubric ?? []),
          typeof payload.basis === "string" ? payload.basis : null,
          typeof payload.body_md === "string" ? payload.body_md : null,
        );
    else
      sql
        .query("INSERT INTO evidence VALUES('P-DEMO',?,?,?,?,?,?,?,?)")
        .run(
          id,
          event.id,
          event.seq,
          author,
          String(payload.bears_on_kind),
          String(payload.bears_on_id),
          (payload.bears_on_version ?? null) as number | null,
          String(payload.direction),
        );
    const request: WithdrawalRequest = {
      source_event_id: event.id,
      source_digest: `sha256:${event.digest}`,
      reason: "An assumption in my recorded work does not hold.",
    };
    return { event, request, id, kind };
  };
  const hypothesisSource = (
    id = "E-hypothesis",
    extra: Record<string, unknown> = {},
    author = "fellow-a",
  ) => {
    const hypothesisId = String(extra.bears_on_id ?? "H-1");
    if (
      !sql
        .query("SELECT 1 FROM hypotheses WHERE problem_id='P-DEMO' AND hypothesis_id=?")
        .get(hypothesisId)
    ) {
      const target = append(
        `hypothesis-${hypothesisId}`,
        "hypothesis.created",
        "hypothesis",
        hypothesisId,
        {
          route: "A bounded route",
          mechanism: "Check finite residue classes",
          falsifier: "A witnessed exception",
          origin: "proposed",
          expected_evidence: null,
          discriminating_predictions: [],
          body_md: "Original public route.",
        },
        "fellow-b",
      );
      sql
        .query(`INSERT INTO hypotheses(hypothesis_id,problem_id,source_event_id,source_seq,author_fellow_id)
        VALUES(?,'P-DEMO',?,?,'fellow-b')`)
        .run(hypothesisId, target.id, target.seq);
    }
    return source(
      "evidence",
      id,
      {
        bears_on_kind: "hypothesis",
        bears_on_id: hypothesisId,
        bears_on_version: null,
        direction: "refutes",
        kind: "argument",
        source: { kind: "model_memory" },
        mode: "confirmatory",
        computed_class: "assertion",
        coercion_flags: ["p8_model_memory_caps_at_assertion"],
        ...extra,
      },
      author,
    );
  };
  const options: WithdrawalOptions = {
    db,
    clock: () => now,
    async reserve(input) {
      const prior = sql
        .query(
          "SELECT reservation_id,request_digest FROM public_write_attempt_reservations WHERE fellow_id=? AND route=? AND idempotency_key=?",
        )
        .get(input.fellowId, input.route, input.idempotencyKey) as {
        reservation_id: string;
        request_digest: string;
      } | null;
      if (prior) {
        if (prior.request_digest !== input.requestDigest) throw new Error("reservation conflict");
        return prior.reservation_id;
      }
      counts.reservations++;
      const id = crypto.randomUUID();
      sql
        .query(
          "INSERT INTO public_write_attempt_reservations VALUES(?,?,?,?,?,?,?,?,?,?,'reserved',NULL)",
        )
        .run(
          id,
          input.fellowId,
          input.sponsorId,
          input.problemId,
          input.sessionId,
          input.route,
          input.idempotencyKey,
          input.requestDigest,
          now,
          now + 60000,
        );
      return id;
    },
    async settleFailure(id, held) {
      counts.settlements++;
      sql
        .query(
          "UPDATE public_write_attempt_reservations SET status=? WHERE reservation_id=? AND status='reserved'",
        )
        .run(held ? "settled_held" : "settled_failed", id);
    },
    async screen(input) {
      counts.screens++;
      const binding = await promotionScreeningBinding(input);
      return {
        example_id: "unit",
        evaluated_body_digest: binding.bodyDigest,
        evaluated_context_digest: binding.contextDigest,
        decision: "pass",
        provider_status: "ok",
        model_version: "unit-model",
        policy_version: "unit-policy",
        configuration_digest: `sha256:${"1".repeat(64)}`,
        coarse_category: "benign-context",
        category_score_bands: {} as never,
        decision_path: "provider",
        status_code: "SCREENED",
        latency_ms: 0,
        retry_count: 0,
      };
    },
    async writeLedger(input, projection) {
      counts.writes++;
      const hook = beforeWrite;
      beforeWrite = undefined;
      hook?.();
      let committed = false;
      sql.exec("BEGIN");
      try {
        const valid = sql
          .query(`SELECT 1 FROM problems WHERE id=? ${projection.preconditionSql ?? ""}`)
          .get(input.problemId, ...(projection.preconditionBindings as (string | number | null)[]));
        if (!valid) throw new Error("source changed");
        const event = append(
          input.eventId,
          input.eventType,
          input.objectKind,
          input.objectId,
          JSON.parse(input.payloadJson),
          input.attribution.fellowId!,
          input.problemId,
        );
        sql
          .query(
            "UPDATE events SET writer_credential_id=?,actor_session_id=?,actor_sponsor_id=?,created_at=? WHERE id=?",
          )
          .run(
            input.attribution.credentialId!,
            input.attribution.sessionId,
            input.attribution.sponsorId,
            input.createdAt,
            input.eventId,
          );
        const prepared = projection.statementsAfterEvent({
          eventId: input.eventId,
          sequence: event.seq,
          objectId: input.objectId,
          payloadSha256: event.digest,
          createdAt: input.createdAt,
        });
        const statements = Array.isArray(prepared) ? prepared : await prepared;
        for (const statement of statements)
          (statement as unknown as ReturnType<typeof prepare>).execute();
        sql.exec("COMMIT");
        committed = true;
        if (failAfter) {
          failAfter = false;
          throw new Error("lost committed acknowledgment");
        }
        return { eventId: input.eventId, seq: event.seq };
      } catch (error) {
        if (!committed) sql.exec("ROLLBACK");
        throw error;
      }
    },
  };
  return {
    sql,
    db,
    actor,
    source,
    hypothesisSource,
    append,
    options,
    counts,
    clock: (value: number) => {
      now = value;
    },
    before: (hook: () => void) => {
      beforeWrite = hook;
    },
    loseAcknowledgment: () => {
      failAfter = true;
    },
    /** Three counted refusals: this Fellow's writes now wait for review first. */
    engagePosture: (author: Pick<FellowCredentialBinding, "fellowId" | "sponsorId">) => {
      for (const n of [1, 2, 3])
        sql
          .query("INSERT INTO screening_refusals VALUES(?,?,?,'P-DEMO','reject','injection',?,?)")
          .run(`SR-${n}`, author.fellowId, author.sponsorId, String(n).repeat(64), iso(now));
    },
    /** A reviewer rejects every pending case. */
    rejectCases: () => {
      sql
        .query(
          "UPDATE screening_cases SET state='rejected',decided_at=?,decided_by='operator',decision_reason='Rejected during the commit.' WHERE state='pending'",
        )
        .run(iso(now));
    },
    close: () => sql.close(),
  };
}
