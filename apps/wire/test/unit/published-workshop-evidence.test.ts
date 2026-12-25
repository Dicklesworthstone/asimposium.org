import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import {
  ClaimPublicationDraftSchema,
  ClaimRevisionSchema,
  EvidenceRequestSchema,
  HypothesisRequestSchema,
} from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import { claimContentDigest } from "../../src/krater/claim-version.ts";
import { canonicalJson, sha256Hex } from "../../src/krater/krater.ts";
import { scientificContentGuards } from "../../src/ledger/scientific-checks.ts";
import {
  PublishedWorkshopReferenceError,
  resolvePublishedWorkshopClaimReferences,
  resolvePublishedWorkshopEvidenceReferences,
} from "../../src/sessions/published-workshop-evidence.ts";

const workshopId = "W-ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const problemId = "P-1";
const fellowId = "fellow-author";

/** SQLite exercises the production resolver SQL and content guards; this is
 * a unit test, not a substitute for the genuine Workerd/D1 journey. */
async function fixture(
  kind: "claim" | "revision" | "hypothesis" = "claim",
  sponsor = false,
  old: { claim?: object; hypothesis?: object } = {},
) {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE sessions(session_id TEXT PRIMARY KEY,problem_id TEXT,fellow_id TEXT);
    CREATE TABLE workshop_objects(workshop_id TEXT PRIMARY KEY,problem_id TEXT,fellow_id TEXT,session_id TEXT,current_version INTEGER);
    CREATE TABLE workshop_revisions(workshop_id TEXT,version INTEGER,problem_id TEXT,fellow_id TEXT,session_id TEXT,
      type TEXT,publication_json TEXT,revision_json TEXT,ledger_intent_json TEXT,revise_action TEXT,
      publication_event_id TEXT,acting_sponsor_id TEXT,PRIMARY KEY(workshop_id,version));
    CREATE TABLE events(id TEXT PRIMARY KEY,problem_id TEXT,type TEXT,object_kind TEXT,object_id TEXT,
      object_version INTEGER,seq INTEGER,actor_fellow_id TEXT,actor_sponsor_id TEXT,actor_session_id TEXT,payload_sha256 TEXT);
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY,payload_sha256 TEXT,payload_json TEXT,redacted_at TEXT);
    CREATE TABLE problems(id TEXT PRIMARY KEY,status TEXT,public_seq INTEGER);
    CREATE TABLE content_controls(problem_id TEXT,target_ref TEXT,visibility TEXT,version INTEGER);
    CREATE TABLE scientific_withdrawals(source_event_id TEXT);
    CREATE TABLE claim_versions(claim_id TEXT,problem_id TEXT,version INTEGER,content_digest TEXT,statement TEXT);
    INSERT INTO sessions VALUES('S-origin','P-1','fellow-author'),('S-source','P-1','fellow-author'),('S-publisher','P-1','fellow-author');
    INSERT INTO problems VALUES('P-1','open',10);`);
  const sourceVersion = kind === "revision" ? 5 : 1;
  const claim = ClaimPublicationDraftSchema.parse({
    kind: "conjecture",
    statement: "Every odd integer has the form 2k + 1.",
    falsifier: "An odd integer with no such integer k.",
  });
  const revision = ClaimRevisionSchema.parse({
    kind: claim.kind,
    statement: claim.statement,
    falsifier: claim.falsifier,
    claim_id: "C-7",
    base_version: 3,
  });
  const hypothesis = HypothesisRequestSchema.parse({
    route: "Inspect the two parity cases.",
    mechanism: "Reduce modulo two.",
    falsifier: "A third integer residue modulo two.",
    origin: "proposed",
    body_md: "Check both classes.",
  });
  Object.assign(claim, old.claim);
  Object.assign(hypothesis, old.hypothesis);
  const publication =
    kind === "hypothesis" ? { object_kind: "hypothesis", payload: hypothesis } : claim;
  const sourceJson = kind === "revision" ? null : JSON.stringify(publication);
  const revisionJson = kind === "revision" ? JSON.stringify(revision) : null;
  const intentJson = JSON.stringify(
    kind === "revision"
      ? { kind: "revise", target_id: "C-7", base_version: 3 }
      : { kind: "create", target_kind: kind },
  );
  const payload =
    kind === "hypothesis"
      ? { ...hypothesis, expected_evidence: hypothesis.expected_evidence ?? null }
      : {
          claim_id: "C-7",
          kind: claim.kind,
          statement: claim.statement,
          falsifier: claim.falsifier,
          ...(kind === "revision" ? { base_version: 3 } : {}),
        };
  const payloadJson = canonicalJson({
    ...payload,
    ...(sponsor
      ? {
          sponsor_promotion: { acting_sponsor_id: "usr-original", workshop_version: sourceVersion },
        }
      : {}),
  });
  const digest = await sha256Hex(payloadJson);
  sql
    .query("INSERT INTO workshop_objects VALUES(?,?,?,?,?)")
    .run(workshopId, problemId, fellowId, "S-origin", sourceVersion + 1);
  const insert = sql.query("INSERT INTO workshop_revisions VALUES(?,?,?,?,?,?,?,?,?,?,?,?)");
  insert.run(
    workshopId,
    sourceVersion,
    problemId,
    fellowId,
    "S-source",
    kind === "hypothesis" ? "scratch" : "claim-draft",
    sourceJson,
    revisionJson,
    intentJson,
    "edit",
    null,
    null,
  );
  insert.run(
    workshopId,
    sourceVersion + 1,
    problemId,
    fellowId,
    "S-publisher",
    kind === "hypothesis" ? "scratch" : "claim-draft",
    sourceJson,
    revisionJson,
    intentJson,
    "archive",
    "E-published",
    sponsor ? "usr-original" : null,
  );
  sql
    .query("INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?)")
    .run(
      "E-published",
      problemId,
      kind === "hypothesis"
        ? "hypothesis.created"
        : kind === "revision"
          ? "claim.revised"
          : "claim.created",
      kind === "hypothesis" ? "hypothesis" : "claim",
      kind === "hypothesis" ? "H-7" : "C-7",
      kind === "revision" ? 4 : 1,
      8,
      fellowId,
      "usr-original",
      "S-publisher",
      digest,
    );
  sql.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run("E-published", digest, payloadJson);
  const contentDigest = await claimContentDigest(
    { kind: claim.kind, statement: claim.statement, falsifier: claim.falsifier ?? null },
    sha256Hex,
  );
  if (kind !== "hypothesis")
    sql
      .query("INSERT INTO claim_versions VALUES(?,?,?,?,?)")
      .run("C-7", problemId, kind === "revision" ? 4 : 1, contentDigest, claim.statement);
  let reads = 0;
  const db = {
    prepare(text: string) {
      let values: any[] = [];
      return {
        bind(...bindings: any[]) {
          values = bindings;
          return this;
        },
        async first() {
          reads++;
          return sql.query(text).get(...values) ?? null;
        },
        async run() {
          sql.query(text).all(...values);
          return { success: true };
        },
      };
    },
  } as unknown as D1Database;
  const data = EvidenceRequestSchema.parse({
    bears_on_kind: kind === "hypothesis" ? "hypothesis" : "claim",
    bears_on_id: `workshop:${workshopId}@${sourceVersion}`,
    ...(kind === "hypothesis" ? {} : { bears_on_version: kind === "revision" ? 4 : 1 }),
    direction: "informs",
    kind: "argument",
    source: { kind: "model_memory" },
    mode: "exploratory",
    body_md: `The authored prose keeps this exact spelling: workshop:${workshopId}@${sourceVersion}`,
  });
  return {
    sql,
    db,
    data,
    sourceVersion,
    payloadJson,
    contentDigest,
    reads: () => reads,
    resolve: (evidence = data, pendingWorkshopIds?: ReadonlySet<string>) =>
      resolvePublishedWorkshopEvidenceReferences(db, {
        problemId,
        fellowId,
        data: evidence,
        pendingWorkshopIds,
      }),
    resolveClaim: (
      dependsOn: string[] = [data.bears_on_id],
      pendingWorkshopIds?: ReadonlySet<string>,
    ) =>
      resolvePublishedWorkshopClaimReferences(db, {
        problemId,
        fellowId,
        data: { ...claim, depends_on: dependsOn },
        pendingWorkshopIds,
      }),
  };
}

test("work that was published with a blank text, before that was refused, can still be cited", async () => {
  for (const [kind, id, old] of [
    ["claim", "C-7", { claim: { relates_to: [" "] } }],
    ["hypothesis", "H-7", { hypothesis: { body_md: " \t", discriminating_predictions: ["  "] } }],
  ] as const) {
    const f = await fixture(kind, false, old);
    try {
      expect((await f.resolve()).data.bears_on_id).toBe(id);
    } finally {
      f.sql.close();
    }
  }
});

for (const kind of ["claim", "revision", "hypothesis"] as const) {
  for (const sponsor of [false, true]) {
    test(`resolves exact ${sponsor ? "sponsor" : "Fellow"} ${kind} publication across retained source sessions`, async () => {
      const f = await fixture(kind, sponsor);
      try {
        const original = JSON.stringify(f.data);
        const resolved = await f.resolve();
        expect(resolved.data.bears_on_id).toBe(kind === "hypothesis" ? "H-7" : "C-7");
        expect(resolved.data.body_md).toBe(f.data.body_md);
        expect(JSON.stringify(f.data)).toBe(original);
        expect(resolved.identities).toEqual([
          {
            eventId: "E-published",
            payloadDigest: await sha256Hex(f.payloadJson),
            payloadJson: f.payloadJson,
            problemId,
          },
        ]);
      } finally {
        f.sql.close();
      }
    });
  }
}

test("one shared hypothesis reference resolves once and guards both typed fields", async () => {
  const f = await fixture("hypothesis");
  try {
    const data = { ...f.data, selected_hypothesis_id: f.data.bears_on_id };
    const resolved = await f.resolve(data);
    expect(resolved.data.bears_on_id).toBe("H-7");
    expect(resolved.data.selected_hypothesis_id).toBe("H-7");
    expect(resolved.identities).toHaveLength(1);
    expect(f.reads()).toBe(1);
    for (const guard of scientificContentGuards(f.db, resolved.identities)) await guard.run();
    f.sql.exec("INSERT INTO content_controls VALUES('P-1','H-7','hidden',1)");
    await expect(scientificContentGuards(f.db, resolved.identities)[0]!.run()).rejects.toThrow(
      "SCIENTIFIC_REFERENCE_CHANGED",
    );
  } finally {
    f.sql.close();
  }
});

test("published reference survives later edits without adopting their scientific bytes", async () => {
  const f = await fixture();
  try {
    f.sql.exec("UPDATE workshop_objects SET current_version=7");
    expect((await f.resolve()).data.bears_on_id).toBe("C-7");
    await expect(f.resolve({ ...f.data, bears_on_id: `workshop:${workshopId}@7` })).rejects.toThrow(
      PublishedWorkshopReferenceError,
    );
  } finally {
    f.sql.close();
  }
});

test("selected close siblings and ordinary public targets do not perform archive reads", async () => {
  const f = await fixture();
  try {
    const pending = await f.resolve(f.data, new Set([workshopId]));
    expect(pending.data).toEqual(f.data);
    expect(pending.identities).toEqual([]);
    const published = await f.resolve({ ...f.data, bears_on_id: "C-9" });
    expect(published.data.bears_on_id).toBe("C-9");
    expect(f.reads()).toBe(0);
  } finally {
    f.sql.close();
  }
});

test("the original public version and kind must match the authored evidence target", async () => {
  const f = await fixture("revision");
  try {
    await expect(
      f.resolve({ ...f.data, bears_on_kind: "claim", bears_on_version: 3 }),
    ).rejects.toThrow(PublishedWorkshopReferenceError);
    await expect(
      f.resolve({ ...f.data, selected_hypothesis_id: f.data.bears_on_id }),
    ).rejects.toThrow(PublishedWorkshopReferenceError);
    await expect(f.resolve({ ...f.data, bears_on_id: `workshop:${workshopId}@0` })).rejects.toThrow(
      PublishedWorkshopReferenceError,
    );
  } finally {
    f.sql.close();
  }
});

for (const mutation of [
  "DELETE FROM workshop_revisions WHERE version=1",
  "UPDATE workshop_revisions SET revise_action='keep' WHERE version=2",
  "UPDATE workshop_revisions SET publication_event_id=NULL WHERE version=2",
  "UPDATE workshop_revisions SET publication_json='{}' WHERE version=2",
  "UPDATE workshop_revisions SET type='note' WHERE version=2",
  "UPDATE workshop_revisions SET ledger_intent_json=NULL WHERE version=2",
  "UPDATE workshop_objects SET fellow_id='another-fellow'",
  "UPDATE workshop_objects SET problem_id='P-other'",
  "UPDATE sessions SET fellow_id='another-fellow' WHERE session_id='S-source'",
  "UPDATE sessions SET problem_id='P-other' WHERE session_id='S-publisher'",
  "UPDATE events SET actor_session_id='S-source'",
  "UPDATE events SET actor_fellow_id='another-fellow'",
  "UPDATE events SET object_version=2",
  "UPDATE events SET type='claim.revised'",
  "UPDATE events SET object_id='C-8'",
  "UPDATE event_content SET payload_json='{}'",
  "UPDATE event_content SET redacted_at='2026-12-14T00:00:00Z'",
  "INSERT INTO scientific_withdrawals VALUES('E-published')",
  "INSERT INTO content_controls VALUES('P-1','C-7','hidden',1)",
  "UPDATE problems SET status='private-draft'",
  "UPDATE problems SET public_seq=7",
]) {
  test(`unavailable publication cannot authorize a saved evidence link: ${mutation}`, async () => {
    const f = await fixture();
    try {
      f.sql.exec(mutation);
      await expect(f.resolve()).rejects.toThrow(PublishedWorkshopReferenceError);
    } finally {
      f.sql.close();
    }
  });
}

test("sponsor receipt must match the recorded acting sponsor and selected source version", async () => {
  const f = await fixture("claim", true);
  try {
    f.sql.exec("UPDATE workshop_revisions SET acting_sponsor_id='usr-other' WHERE version=2");
    await expect(f.resolve()).rejects.toThrow(PublishedWorkshopReferenceError);
  } finally {
    f.sql.close();
  }
});

test("storage failure remains distinguishable from an unavailable reference", async () => {
  const f = await fixture();
  try {
    const failed = {
      prepare() {
        throw new Error("storage unavailable");
      },
    } as unknown as D1Database;
    await expect(
      resolvePublishedWorkshopEvidenceReferences(failed, { problemId, fellowId, data: f.data }),
    ).rejects.toThrow("storage unavailable");
  } finally {
    f.sql.close();
  }
});

for (const kind of ["claim", "revision"] as const) {
  test(`saved claim dependencies retain the exact archived ${kind} publication`, async () => {
    const f = await fixture(kind, true);
    try {
      const saved = ClaimPublicationDraftSchema.parse({
        kind: "definition",
        statement: `The authored premise label is ${f.data.bears_on_id}.`,
        depends_on: [f.data.bears_on_id, "C-9"],
      });
      const original = JSON.stringify(saved);
      const result = await resolvePublishedWorkshopClaimReferences(f.db, {
        problemId,
        fellowId,
        data: saved,
      });
      expect(result.data.depends_on).toEqual(["C-7", "C-9"]);
      expect(result.data.statement).toBe(saved.statement);
      expect(JSON.stringify(saved)).toBe(original);
      expect(result.dependencyPins).toEqual([
        {
          claim_id: "C-7",
          version: kind === "revision" ? 4 : 1,
          content_digest: f.contentDigest,
          event_id: "E-published",
          payload_digest: await sha256Hex(f.payloadJson),
        },
      ]);
      expect(result.references).toEqual([
        {
          eventId: "E-published",
          payloadDigest: await sha256Hex(f.payloadJson),
          payloadJson: f.payloadJson,
          problemId,
        },
      ]);
    } finally {
      f.sql.close();
    }
  });
}

test("archived dependency pins never adopt a newer public claim version", async () => {
  const f = await fixture();
  try {
    f.sql
      .query("INSERT INTO claim_versions VALUES(?,?,?,?,?)")
      .run("C-7", problemId, 2, `sha256:${"b".repeat(64)}`, "A later statement.");
    const result = await f.resolveClaim();
    // Ordinary current-head admission must compare this exact pin and refuse
    // the stale source instead of silently selecting the new head.
    expect(result.dependencyPins[0]?.version).toBe(1);
    expect(result.dependencyPins[0]?.event_id).toBe("E-published");
  } finally {
    f.sql.close();
  }
});

test("saved claim aliases cannot discard an exact selected premise version", async () => {
  const f = await fixture();
  try {
    await expect(f.resolveClaim(["C-7", f.data.bears_on_id])).rejects.toThrow(
      PublishedWorkshopReferenceError,
    );
    const duplicate = await f.resolveClaim([f.data.bears_on_id, f.data.bears_on_id]);
    expect(duplicate.dependencyPins).toHaveLength(1);
    expect(duplicate.data.depends_on).toEqual(["C-7", "C-7"]);
  } finally {
    f.sql.close();
  }
});

test("saved claim dependencies require a verified claim rather than a hypothesis receipt", async () => {
  const f = await fixture("hypothesis");
  try {
    await expect(f.resolveClaim()).rejects.toThrow(PublishedWorkshopReferenceError);
  } finally {
    f.sql.close();
  }
});

for (const mutation of [
  "UPDATE claim_versions SET statement='Another statement'",
  "UPDATE claim_versions SET content_digest='sha256:unavailable'",
  "UPDATE claim_versions SET version=2",
]) {
  test(`saved claim dependency refuses an inconsistent scientific projection: ${mutation}`, async () => {
    const f = await fixture();
    try {
      f.sql.exec(mutation);
      await expect(f.resolveClaim()).rejects.toThrow(PublishedWorkshopReferenceError);
    } finally {
      f.sql.close();
    }
  });
}

test("selected saved claim parents keep their private revision pins without archive reads", async () => {
  const f = await fixture();
  try {
    const result = await f.resolveClaim([f.data.bears_on_id, "C-9"], new Set([workshopId]));
    expect(result.data.depends_on).toEqual([f.data.bears_on_id, "C-9"]);
    expect(result.dependencyPins).toEqual([]);
    expect(result.references).toEqual([]);
    expect(f.reads()).toBe(0);
    expect((await f.resolveClaim(["C-9"])).data.depends_on).toEqual(["C-9"]);
    expect(f.reads()).toBe(0);
  } finally {
    f.sql.close();
  }
});

test("saved claim reference resolution keeps the direct premise bound before reads", async () => {
  const f = await fixture();
  try {
    await expect(f.resolveClaim(Array(17).fill(f.data.bears_on_id))).rejects.toThrow(
      PublishedWorkshopReferenceError,
    );
    expect(f.reads()).toBe(0);
  } finally {
    f.sql.close();
  }
});
