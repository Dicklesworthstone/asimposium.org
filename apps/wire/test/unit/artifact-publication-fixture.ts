import { Database } from "bun:sqlite";
import { readFileSync } from "node:fs";
import type { D1Database, D1PreparedStatement, R2Bucket } from "@cloudflare/workers-types";
import type { FellowCredentialBinding } from "../../src/enrollment/service.ts";
import { artifactSha256 } from "../../src/krater/artifact-inspection.ts";
import {
  type PublicationDrainerOptions,
  publicationScreenContext,
} from "../../src/krater/artifact-publication-outbox.ts";
import {
  type PublicationCommandOptions,
  publicationHash,
} from "../../src/krater/artifact-publication-store.ts";

/** Actual new migration/queries, modeled parent tables and a serialized ledger
 * port. This fixture does NOT stand in for real D1/R2 or full-chain integration. */
export async function publicationFixture(targetKind: "claim" | "hypothesis" = "claim") {
  const sql = new Database(":memory:");
  sql.exec(`PRAGMA foreign_keys = ON;
  CREATE TABLE sponsors(sponsor_id TEXT PRIMARY KEY,tombstoned_at INTEGER);
  CREATE TABLE private_draft_erasures(problem_id TEXT PRIMARY KEY,erased_at TEXT);
  CREATE TABLE sponsor_suspension_events(sponsor_id TEXT PRIMARY KEY);
  CREATE VIEW suspended_sponsors AS SELECT * FROM sponsor_suspension_events;
  CREATE TABLE enrollment_fellows(fellow_id TEXT PRIMARY KEY,sponsor_id TEXT,status TEXT);
  CREATE TABLE enrollment_grants(fellow_id TEXT PRIMARY KEY,sponsor_id TEXT,granted_scopes_json TEXT,granted_resources_json TEXT);
  CREATE TABLE fellow_tokens(credential_id TEXT PRIMARY KEY,fellow_id TEXT,sponsor_id TEXT,issued_at INTEGER,expires_at INTEGER,
    revoked_at INTEGER,credential_profile TEXT,granted_scopes_json TEXT,granted_resources_json TEXT);
  CREATE TABLE enrollment_sponsor_security(sponsor_id TEXT PRIMARY KEY,panic_at INTEGER);
  CREATE TABLE problems(id TEXT PRIMARY KEY,status TEXT,unlisted INTEGER,public_seq INTEGER);
  CREATE TABLE sessions(session_id TEXT PRIMARY KEY,fellow_id TEXT,problem_id TEXT,opened_at TEXT,idle_close_at TEXT,closed_at TEXT,
    last_heartbeat_at TEXT,last_activity_at TEXT,implicit_inflight INTEGER);
  CREATE TABLE leases(lease_id TEXT PRIMARY KEY,session_id TEXT,fellow_id TEXT,object_id TEXT,object_ref TEXT,status TEXT,
    leased_until TEXT,updated_at TEXT);
  CREATE TABLE problem_memberships(problem_id TEXT,fellow_id TEXT,role TEXT,PRIMARY KEY(problem_id,fellow_id));
  CREATE TABLE events(id TEXT PRIMARY KEY,problem_id TEXT,seq INTEGER,type TEXT,object_kind TEXT,object_id TEXT,object_version INTEGER,
    payload_sha256 TEXT,actor_fellow_id TEXT,actor_sponsor_id TEXT,actor_session_id TEXT,writer_credential_id TEXT,created_at TEXT,
    UNIQUE(problem_id,seq));
  CREATE TABLE event_content(event_id TEXT PRIMARY KEY,payload_sha256 TEXT,payload_json TEXT,redacted_at TEXT);
  CREATE TABLE evidence(problem_id TEXT,evidence_id TEXT,author_fellow_id TEXT,
    bears_on_kind TEXT,bears_on_id TEXT,bears_on_version INTEGER,source_event_id TEXT,source_seq INTEGER,
    PRIMARY KEY(problem_id,evidence_id));
  CREATE TABLE claim_versions(problem_id TEXT,claim_id TEXT,version INTEGER,editor_fellow_id TEXT,
    PRIMARY KEY(problem_id,claim_id,version));
  CREATE TABLE hypotheses(problem_id TEXT,hypothesis_id TEXT,author_fellow_id TEXT,
    source_event_id TEXT,source_seq INTEGER,status TEXT,PRIMARY KEY(problem_id,hypothesis_id));
  CREATE TABLE scientific_withdrawals(source_event_id TEXT PRIMARY KEY);
  CREATE TABLE content_controls(problem_id TEXT,target_ref TEXT,visibility TEXT,version INTEGER,
    PRIMARY KEY(problem_id,target_ref,version));
  CREATE TABLE artifact_uploads(upload_id TEXT PRIMARY KEY,fellow_id TEXT,sponsor_id TEXT,problem_id TEXT,state TEXT,
    sha256 TEXT,size_bytes INTEGER,encoding TEXT,content_type TEXT);
  CREATE TABLE artifact_upload_authorizations(upload_id TEXT,generation INTEGER,credential_id TEXT,session_id TEXT,
    PRIMARY KEY(upload_id,generation));
  CREATE TABLE public_write_attempt_reservations(reservation_id TEXT PRIMARY KEY,fellow_id TEXT,sponsor_id TEXT,problem_id TEXT,
    session_id TEXT,route TEXT,idempotency_key TEXT,request_digest TEXT,reserved_at INTEGER,expires_at INTEGER,status TEXT,settled_at INTEGER,
    UNIQUE(fellow_id,route,idempotency_key));
  CREATE TABLE public_cursor(singleton INTEGER PRIMARY KEY,cursor INTEGER);
  CREATE TABLE content_redaction_files(store TEXT,sha256 TEXT,removal_id TEXT,state TEXT,PRIMARY KEY(store,sha256,removal_id));
  INSERT INTO public_cursor VALUES(1,2);
  CREATE TABLE idempotency(problem_id TEXT,idempotency_key TEXT,request_digest TEXT,event_id TEXT,event_seq INTEGER,
    PRIMARY KEY(problem_id,idempotency_key));
  CREATE VIEW artifact_upload_write_authority AS
  SELECT c.credential_id,c.fellow_id,c.sponsor_id,c.issued_at,c.expires_at,c.granted_resources_json,
    s.session_id,s.problem_id,s.opened_at,s.idle_close_at
  FROM fellow_tokens c
  JOIN enrollment_fellows f ON f.fellow_id=c.fellow_id AND f.sponsor_id=c.sponsor_id AND f.status='active'
  JOIN enrollment_grants g ON g.fellow_id=f.fellow_id AND g.sponsor_id=f.sponsor_id
    AND g.granted_scopes_json=c.granted_scopes_json AND g.granted_resources_json=c.granted_resources_json
  JOIN sessions s ON s.fellow_id=f.fellow_id AND s.closed_at IS NULL
  JOIN problem_memberships m ON m.problem_id=s.problem_id AND m.fellow_id=f.fellow_id AND m.role IN ('observer','contributor','steward')
  WHERE c.revoked_at IS NULL AND c.credential_profile='bearer'
    AND EXISTS(SELECT 1 FROM json_each(c.granted_scopes_json) scope WHERE scope.value='upload-artifacts')
    AND NOT EXISTS(SELECT 1 FROM enrollment_sponsor_security sec WHERE sec.sponsor_id=c.sponsor_id AND sec.panic_at>=c.issued_at)
    AND (json_extract(c.granted_resources_json,'$.problemBinding') IS NULL OR json_extract(c.granted_resources_json,'$.problemBinding')=s.problem_id);
  CREATE TRIGGER fixture_upload_initial_authority AFTER INSERT ON artifact_uploads BEGIN
    INSERT INTO artifact_upload_authorizations SELECT NEW.upload_id,0,a.credential_id,a.session_id
      FROM artifact_upload_write_authority a WHERE a.fellow_id=NEW.fellow_id
        AND a.sponsor_id=NEW.sponsor_id AND a.problem_id=NEW.problem_id LIMIT 1;
  END;`);
  const moderation = readFileSync(
    new URL("../../../../db/migrations/0091_moderation_plane.sql", import.meta.url),
    "utf8",
  );
  sql.exec(
    moderation.slice(
      moderation.indexOf("CREATE TABLE screening_cases"),
      moderation.indexOf("CREATE TABLE reports"),
    ),
  );
  sql.exec(moderation.slice(moderation.indexOf("CREATE TABLE moderation_log")));
  for (const migration of [
    "0043_screening_publication_provenance.sql",
    "0064_inbox_and_follows.sql",
    "0092_screening_posture.sql",
    "0097_publication_screening_context.sql",
    "0120_screening_case_appeals.sql",
  ]) {
    sql.exec(
      readFileSync(new URL(`../../../../db/migrations/${migration}`, import.meta.url), "utf8"),
    );
  }
  sql.exec(
    readFileSync(
      new URL("../../../../db/migrations/0070_artifact_publications.sql", import.meta.url),
      "utf8",
    ),
  );
  for (const migration of [
    "0072_withdrawn_artifact_evidence.sql",
    "0106_current_artifact_publication_sources.sql",
    "0107_artifact_publication_retries.sql",
    "0128_artifact_publication_reviews.sql",
    "0161_sponsor_commentary_screening.sql",
    "0165_public_content_availability_cursor.sql",
    "0171_artifact_publication_content_recovery.sql",
    "0177_artifact_publication_inventory.sql",
    "0179_artifact_interrupted_screening_review.sql",
    "0181_artifact_availability_generations.sql",
    "0183_artifact_publication_availability.sql",
    "0185_pending_boundary_review.sql",
    "0189_screening_verdict_record.sql",
  ]) {
    sql.exec(
      readFileSync(new URL(`../../../../db/migrations/${migration}`, import.meta.url), "utf8"),
    );
  }
  let instant = 1_800_000_000_000;
  const clock = () => instant;
  const actor = {
    fellowId: "F-AAAAAAAAAAAAAAAAAAAAAAAAAA",
    credentialId: "T-ONE",
    sponsorId: "sponsor-one",
    name: "Example",
    model: "model",
    harness: "harness",
    issuedAt: instant - 1000,
    expiresAt: instant + 86_400_000,
    grantedScopes: ["promote", "upload-artifacts"],
    grantedResources: {},
    fellowStatus: "active",
    tokenHash: "0".repeat(64),
    credentialProfile: "bearer",
  } as FellowCredentialBinding;
  const session = `S-${"A".repeat(26)}`,
    problem = "P-DEMO",
    upload = `AU-${"a".repeat(32)}`;
  const scopes = JSON.stringify(actor.grantedScopes);
  sql.query("INSERT INTO sponsors VALUES(?,NULL)").run(actor.sponsorId);
  sql
    .query("INSERT INTO enrollment_fellows VALUES(?,?,?)")
    .run(actor.fellowId, actor.sponsorId, "active");
  sql
    .query("INSERT INTO enrollment_grants VALUES(?,?,?,?)")
    .run(actor.fellowId, actor.sponsorId, scopes, "{}");
  sql
    .query("INSERT INTO fellow_tokens VALUES(?,?,?,?,?,NULL,'bearer',?,?)")
    .run(
      actor.credentialId,
      actor.fellowId,
      actor.sponsorId,
      actor.issuedAt,
      actor.expiresAt,
      scopes,
      "{}",
    );
  sql.query("INSERT INTO problems VALUES(?,'open',0,2)").run(problem);
  sql
    .query(
      "INSERT INTO sessions(session_id,fellow_id,problem_id,opened_at,idle_close_at,closed_at) VALUES(?,?,?,?,?,NULL)",
    )
    .run(
      session,
      actor.fellowId,
      problem,
      new Date(instant - 1000).toISOString(),
      new Date(instant + 86_400_000).toISOString(),
    );
  sql
    .query("INSERT INTO problem_memberships VALUES(?,?,'contributor')")
    .run(problem, actor.fellowId);
  const targetId = targetKind === "claim" ? "C-1" : "H-1";
  const targetEvent = "TARGET-1";
  const targetJson = JSON.stringify(
    targetKind === "claim"
      ? {
          claim_id: targetId,
          kind: "numerical",
          statement: "The reproducible example returns true.",
          falsifier: "The example returns false.",
        }
      : {
          body_md: "A reproducible candidate mechanism.",
          mechanism: "The example always returns true.",
          falsifier: "The example returns false.",
        },
  );
  const targetDigest = await publicationHash(targetJson);
  sql
    .query("INSERT INTO events VALUES(?,?,1,?,?,?,1,?,?,?,?,?,?)")
    .run(
      targetEvent,
      problem,
      `${targetKind}.created`,
      targetKind,
      targetId,
      targetDigest,
      actor.fellowId,
      actor.sponsorId,
      session,
      actor.credentialId,
      new Date(instant).toISOString(),
    );
  sql
    .query("INSERT INTO event_content VALUES(?,?,?,NULL)")
    .run(targetEvent, targetDigest, targetJson);
  if (targetKind === "claim") {
    sql.query("INSERT INTO claim_versions VALUES(?,?,1,?)").run(problem, targetId, actor.fellowId);
  } else {
    sql
      .query("INSERT INTO hypotheses VALUES(?,?,?,?,1,'open')")
      .run(problem, targetId, actor.fellowId, targetEvent);
  }
  const evidenceJson = JSON.stringify({
    evidence_id: "E-1",
    bears_on_kind: targetKind,
    bears_on_id: targetId,
    bears_on_version: targetKind === "claim" ? 1 : null,
    kind: "computation",
    body_md: "Exact reproducible observation",
  });
  const evidenceDigest = await publicationHash(evidenceJson);
  sql
    .query("INSERT INTO evidence VALUES(?,?,?,?,?,?,'EV-1',2)")
    .run(problem, "E-1", actor.fellowId, targetKind, targetId, targetKind === "claim" ? 1 : null);
  sql
    .query("INSERT INTO events VALUES(?,?,2,'evidence.created','evidence','E-1',1,?,?,?,?,?,?)")
    .run(
      "EV-1",
      problem,
      evidenceDigest,
      actor.fellowId,
      actor.sponsorId,
      session,
      actor.credentialId,
      new Date(instant).toISOString(),
    );
  sql
    .query("INSERT INTO event_content VALUES(?,?,?,NULL)")
    .run("EV-1", evidenceDigest, evidenceJson);
  const bytes = new TextEncoder().encode("theorem example : True := by trivial\n");
  const digest = await artifactSha256(bytes);
  sql
    .query(
      "INSERT INTO artifact_uploads VALUES(?,?,?,?,'verified',?,?,'text','text/plain; charset=utf-8')",
    )
    .run(upload, actor.fellowId, actor.sponsorId, problem, digest, bytes.length);
  type Statement = D1PreparedStatement & { text: string; values: unknown[] };
  function prepare(text: string, values: unknown[] = []): Statement {
    return {
      text,
      values,
      bind(...items: unknown[]) {
        return prepare(text, items);
      },
      async first() {
        const row = sql.query(text).get(...(values as never[])) ?? null;
        hooks.afterRead?.(text);
        return row;
      },
      async all() {
        const results = sql.query(text).all(...(values as never[]));
        hooks.afterRead?.(text);
        return {
          success: true,
          results,
          meta: { changes: 0 },
        };
      },
      async run() {
        hooks.beforeRun?.(text);
        const result = sql.query(text).run(...(values as never[]));
        return { success: true, results: [], meta: { changes: result.changes } };
      },
    } as unknown as Statement;
  }
  const db = {
    prepare,
    async batch(statements: readonly Statement[]) {
      // A competing change can commit just before the batch, never inside it.
      for (const statement of statements) hooks.beforeRun?.(statement.text);
      sql.exec("BEGIN");
      try {
        const results = statements.map((s) => {
          const statement = sql.query(s.text);
          if (statement.columnNames.length > 0) {
            const rows = statement.all(...(s.values as never[]));
            const changed = sql.query("SELECT changes() AS n").get() as { n: number };
            return { success: true, results: rows, meta: { changes: changed.n } };
          }
          const result = statement.run(...(s.values as never[]));
          return { success: true, results: [], meta: { changes: result.changes } };
        });
        sql.exec("COMMIT");
        return results;
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
  } as unknown as D1Database;
  function bucket() {
    const data = new Map<string, { bytes: Uint8Array; httpMetadata: Record<string, string> }>();
    let writes = 0;
    const hooks: { put?: () => void; get?: () => void } = {};
    const port = {
      async get(key: string) {
        hooks.get?.();
        const o = data.get(key);
        if (!o) return null;
        return {
          size: o.bytes.length,
          httpMetadata: o.httpMetadata,
          body: new ReadableStream<Uint8Array>({
            start(c) {
              c.enqueue(o.bytes.slice());
              c.close();
            },
          }),
        };
      },
      async put(key: string, value: Uint8Array, options: { httpMetadata: Record<string, string> }) {
        hooks.put?.();
        if (data.has(key)) return null;
        writes++;
        data.set(key, { bytes: value.slice(), httpMetadata: options.httpMetadata });
        return { size: value.length };
      },
    };
    return { bucket: port as unknown as R2Bucket, data, hooks, writes: () => writes };
  }
  const privateStore = bucket(),
    publicStore = bucket();
  privateStore.data.set(`cas/sha256/${digest}`, { bytes, httpMetadata: {} });
  let reservations = 0,
    screens = 0;
  const hooks: {
    beforeWrite?: () => void;
    beforeRun?: (text: string) => void;
    afterRead?: (text: string) => void;
  } = {};
  let writerTail = Promise.resolve();
  const options: PublicationCommandOptions = {
    db,
    privateBucket: privateStore.bucket,
    artifactOrigin: "https://artifacts-staging.asimposium.org",
    clock,
    async readUpload(owner, id) {
      const row = sql
        .query("SELECT * FROM artifact_uploads WHERE upload_id=? AND fellow_id=? AND sponsor_id=?")
        .get(id, owner.fellowId, owner.sponsorId);
      if (!row) throw new Error("NO_MANIFEST");
      return row as Awaited<ReturnType<PublicationCommandOptions["readUpload"]>>;
    },
    async reserve(input) {
      const old = sql
        .query(
          "SELECT * FROM public_write_attempt_reservations WHERE fellow_id=? AND route=? AND idempotency_key=?",
        )
        .get(input.fellowId, input.route, input.idempotencyKey) as {
        request_digest: string;
        reservation_id: string;
      } | null;
      if (old) {
        if (old.request_digest !== input.requestDigest) throw new Error("KEY_CONFLICT");
        return old.reservation_id;
      }
      reservations++;
      const id = `Q-${reservations}`;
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
          input.now,
          input.now + 60_000,
        );
      return id;
    },
    async writeLedger(input, projection) {
      let unlock!: () => void;
      const prior = writerTail;
      writerTail = new Promise<void>((r) => {
        unlock = r;
      });
      await prior;
      try {
        const old = sql
          .query("SELECT * FROM idempotency WHERE problem_id=? AND idempotency_key=?")
          .get(input.problemId, input.idempotencyKey) as {
          request_digest: string;
          event_id: string;
          event_seq: number;
        } | null;
        if (old) {
          if (old.request_digest !== input.requestDigest) throw new Error("KEY_CONFLICT");
          return { eventId: old.event_id, seq: old.event_seq };
        }
        hooks.beforeWrite?.();
        if (
          !sql
            .query(`SELECT 1 FROM problems WHERE id=?${projection.preconditionSql ?? ""}`)
            .get(input.problemId, ...((projection.preconditionBindings ?? []) as never[]))
        )
          throw new Error("PRECONDITION");
        const seq =
          (
            sql.query("SELECT public_seq FROM problems WHERE id=?").get(input.problemId) as {
              public_seq: number;
            }
          ).public_seq + 1;
        const hash = await publicationHash(input.payloadJson);
        const statements = await projection.statementsAfterEvent({
          sequence: seq,
          eventId: input.eventId,
          objectId: input.objectId,
          payloadSha256: hash,
          createdAt: input.createdAt,
        });
        await db.batch([
          prepare("UPDATE problems SET public_seq=? WHERE id=?", [seq, input.problemId]),
          prepare(
            `INSERT INTO events(id,problem_id,seq,type,object_kind,object_id,object_version,
            payload_sha256,actor_fellow_id,actor_sponsor_id,actor_session_id,writer_credential_id,created_at)
            VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?)`,
            [
              input.eventId,
              input.problemId,
              seq,
              input.eventType,
              input.objectKind,
              input.objectId,
              input.objectVersion,
              hash,
              input.attribution.fellowId,
              input.attribution.sponsorId,
              input.attribution.sessionId,
              input.attribution.credentialId,
              input.createdAt,
            ],
          ),
          prepare("INSERT INTO event_content VALUES(?,?,?,NULL)", [
            input.eventId,
            hash,
            input.payloadJson,
          ]),
          ...statements,
          prepare("INSERT INTO idempotency VALUES(?,?,?,?,?)", [
            input.problemId,
            input.idempotencyKey,
            input.requestDigest,
            input.eventId,
            seq,
          ]),
        ]);
        return { eventId: input.eventId, seq };
      } finally {
        unlock();
      }
    },
  };
  const drainer: PublicationDrainerOptions = {
    db,
    privateBucket: privateStore.bucket,
    publicBucket: publicStore.bucket,
    artifactOrigin: options.artifactOrigin,
    clock,
    async screen(job, _content) {
      screens++;
      return {
        decision: "pass",
        provider_status: "ok",
        evaluated_body_digest: `sha256:${job.screening_sha256}`,
        evaluated_context_digest: `sha256:${await publicationScreenContext(job)}`,
        model_version: "test-model-v1",
        policy_version: "test-policy-v1",
        configuration_digest: `sha256:${"b".repeat(64)}`,
        coarse_category: "benign-context",
      };
    },
  };
  const input = {
    session_id: session,
    evidence_id: "E-1",
    evidence_digest: `sha256:${evidenceDigest}`,
    publish: true as const,
    license: "CC-BY-4.0" as const,
  };
  return {
    sql,
    db,
    actor,
    problem,
    session,
    upload,
    bytes,
    digest,
    evidenceDigest,
    evidenceJson,
    targetKind,
    targetId,
    targetEvent,
    targetDigest,
    targetJson,
    input,
    options,
    drainer,
    privateStore,
    publicStore,
    hooks,
    clock,
    advance: (ms: number) => {
      instant += ms;
    },
    reservations: () => reservations,
    screens: () => screens,
    count: (table: string) =>
      (sql.query(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n,
  };
}
