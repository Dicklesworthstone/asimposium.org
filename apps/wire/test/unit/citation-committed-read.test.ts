import { Database } from "bun:sqlite";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { CitationItem } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import {
  CitationReadError,
  loadCommittedCitation,
  loadCommittedCitations,
} from "../../src/ledger/citation-read";

/** SQL unit fixture, not a deployed D1 or migration/chain-integrity proof. */
function fixture() {
  const sqlite = new Database(":memory:");
  sqlite.exec(`
    CREATE TABLE problems (id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER DEFAULT 0);
    CREATE TABLE events (
      id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, type TEXT,
      object_kind TEXT, object_id TEXT, object_version INTEGER,
      payload_sha256 TEXT, created_at TEXT, actor_fellow_id TEXT,
      actor_sponsor_id TEXT, actor_session_id TEXT, model_string_self_declared TEXT, harness TEXT
    );
    CREATE TABLE event_content (
      event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT
    );
    CREATE TABLE citations (problem_id TEXT, citation_id TEXT, title TEXT);
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY, provenance_json TEXT NOT NULL);
    CREATE TABLE content_controls (problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    INSERT INTO problems(id,public_seq,status) VALUES ('P-TEST', 1000, 'active'), ('P-OTHER', 1000, 'active');
    INSERT INTO citations VALUES ('P-TEST', 'L-1', 'PRIVATE_PROJECTION_CANARY');
  `);
  const prepare = (sql: string) => {
    let values: unknown[] = [];
    const statement = {
      bind: (...args: unknown[]) => {
        values = args;
        return statement;
      },
      all: async () => ({ success: true, results: sqlite.query(sql).all(...(values as never[])) }),
    };
    return statement;
  };
  const db = {
    prepare,
    batch: async (statements: Array<{ all: () => Promise<unknown> }>) => {
      sqlite.exec("BEGIN");
      try {
        const result = [];
        for (const statement of statements) result.push(await statement.all());
        sqlite.exec("COMMIT");
        return result;
      } catch (error) {
        sqlite.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  async function event(
    seq: number,
    id: string,
    version: number,
    payload: Record<string, unknown>,
    kind = "citation",
    problem = "P-TEST",
  ) {
    const body = JSON.stringify(payload);
    const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(body));
    const hash = Array.from(new Uint8Array(digest), (byte) =>
      byte.toString(16).padStart(2, "0"),
    ).join("");
    const eventId = `${problem}-${seq}`;
    const type =
      kind === "citation"
        ? version === 1
          ? "citation.recorded"
          : "citation.corrected"
        : kind === "claim"
          ? version === 1
            ? "claim.created"
            : "claim.revised"
          : "evidence.created";
    sqlite
      .query("INSERT INTO events VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        eventId,
        problem,
        seq,
        type,
        kind,
        id,
        version,
        hash,
        "2026-09-15T00:00:00.000Z",
        "F-AUTHOR",
        "SP-AUTHOR",
        "S-SESSION",
        "model-declared",
        "harness-declared",
      );
    sqlite.query("INSERT INTO event_content VALUES (?, ?, ?, NULL)").run(eventId, hash, body);
  }
  return { sqlite, db, event };
}

/** As stored before the rule: every event said `unanchored: true`. */
function citation(
  id = "L-1",
  title = "Published source",
  fields: Partial<Record<"locator" | "excerpt" | "source_provenance", string | null>> = {},
) {
  return {
    citation_id: id,
    title,
    authors: ["Example Author"],
    year: 2026,
    locator_kind: "doi",
    locator: "10.1234/example",
    canonical_locator: "10.1234/example",
    excerpt: "Published bounded excerpt",
    retrieved_at: "2026-09-15",
    source_provenance: "retrieved",
    unanchored: true,
    norm_hash: `citation:doi:${id}`,
    ...fields,
  };
}

// Deliberate decoder seam: these tests prove the SQL selection and commitment
// boundary. The production caller supplies the canonical CitationItemSchema;
// this fixture does not purport to test Zod or its generated schema.
function decodeFixture(value: unknown): CitationItem | undefined {
  const item = value as CitationItem;
  return typeof item.title === "string" && item.title.length > 0 && Array.isArray(item.authors)
    ? item
    : undefined;
}

test("citation lists resolve historical versions from events and ignore mutable projections", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    await event(5, "L-1", 2, citation("L-1", "Corrected source"));
    const current = await loadCommittedCitations(db, "P-TEST", {}, decodeFixture);
    const previous = await loadCommittedCitations(db, "P-TEST", { through: 4 }, decodeFixture);
    assert.equal(current.citations[0]?.version, 2);
    assert.equal(previous.citations[0]?.version, 1);
    assert.equal(previous.citations[0]?.title, "Published source");
    assert.ok(!JSON.stringify(current).includes("PRIVATE_PROJECTION_CANARY"));
  } finally {
    sqlite.close();
  }
});

test("redacted head never revives an earlier version; an available exact historical version remains readable", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    await event(5, "L-1", 2, citation("L-1", "WITHDRAWN_CANARY"));
    sqlite
      .query("UPDATE event_content SET redacted_at = 'redacted' WHERE event_id = ?")
      .run("P-TEST-5");
    const list = await loadCommittedCitations(db, "P-TEST", {}, decodeFixture);
    assert.equal(list.citations.length, 0);
    assert.ok(list.omitted.some((message) => message.includes("unavailable")));
    assert.equal(await loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture), null);
    assert.equal(await loadCommittedCitation(db, "P-TEST", "L-1@2", {}, decodeFixture), null);
    const historical = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(historical?.citation.version, 1);
    assert.deepEqual(
      historical?.versions.map((version) => version.version),
      [1],
    );
    assert.ok(!JSON.stringify(historical).includes("WITHDRAWN_CANARY"));
  } finally {
    sqlite.close();
  }
});

test("current redaction also wins over an old cursor", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    sqlite.query("UPDATE event_content SET redacted_at = 'redacted'").run();
    assert.equal(
      (await loadCommittedCitations(db, "P-TEST", { through: 1 }, decodeFixture)).citations.length,
      0,
    );
    assert.equal(
      await loadCommittedCitation(db, "P-TEST", "L-1@1", { through: 1 }, decodeFixture),
      null,
    );
  } finally {
    sqlite.close();
  }
});

test("tampered and missing content cannot be replaced by retained projections", async () => {
  for (const mutation of [
    'UPDATE event_content SET payload_json = \'{"title":"TAMPERED_CANARY"}\'',
    "UPDATE event_content SET payload_sha256 = 'wrong'",
    "UPDATE event_content SET payload_json = NULL",
  ]) {
    const { sqlite, db, event } = fixture();
    try {
      await event(1, "L-1", 1, citation());
      sqlite.exec(mutation);
      assert.equal(
        (await loadCommittedCitations(db, "P-TEST", {}, decodeFixture)).citations.length,
        0,
      );
      await assert.rejects(
        loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture),
        new CitationReadError("CONTENT_UNAVAILABLE"),
      );
    } finally {
      sqlite.close();
    }
  }
});

test("public cut excludes later events and all private-draft content", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    await event(5, "L-1", 2, citation("L-1", "UNPUBLISHED_CANARY"));
    sqlite.query("UPDATE problems SET public_seq = 4 WHERE id = 'P-TEST'").run();
    assert.equal(
      (await loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture))?.citation.version,
      1,
    );
    assert.equal(await loadCommittedCitation(db, "P-TEST", "L-1@2", {}, decodeFixture), null);
    sqlite.query("UPDATE problems SET status = 'private-draft' WHERE id = 'P-TEST'").run();
    assert.equal(
      (await loadCommittedCitations(db, "P-TEST", {}, decodeFixture)).citations.length,
      0,
    );
    assert.equal(await loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture), null);
  } finally {
    sqlite.close();
  }
});

test("public events in a different problem never satisfy citation or backlink identity", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation("L-1", "OTHER_CANARY"), "citation", "P-OTHER");
    assert.equal(await loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture), null);
    await event(1, "L-1", 1, citation());
    await event(2, "C-1", 1, { statement: "OTHER_CLAIM_CANARY L-1@1" }, "claim", "P-OTHER");
    const result = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(result?.associated_claims.length, 0);
    assert.ok(!JSON.stringify(result).includes("OTHER_CANARY"));
  } finally {
    sqlite.close();
  }
});

test("backlinks match exact IDs and versions and retain the matched claim version", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    await event(2, "C-1", 1, { statement: "See L-10@1." }, "claim");
    await event(3, "C-2", 1, { statement: "See [L-1@1]." }, "claim");
    await event(4, "C-3", 1, { statement: "See L-1@2." }, "claim");
    await event(5, "C-4", 1, { statement: "See L-1." }, "claim");
    const exact = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.deepEqual(
      exact?.associated_claims.map((claim) => claim.claim_id),
      ["C-2"],
    );
    const head = await loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture);
    assert.deepEqual(
      head?.associated_claims.map((claim) => claim.claim_id),
      ["C-2", "C-4"],
    );
    await event(6, "C-2", 2, { statement: "The revision no longer cites that source." }, "claim");
    assert.equal(
      (await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture))?.associated_claims
        .length,
      0,
    );
    const old = await loadCommittedCitation(db, "P-TEST", "L-1@1", { through: 5 }, decodeFixture);
    assert.equal(old?.associated_claims[0]?.version, 1);
  } finally {
    sqlite.close();
  }
});

test("backlink content is digest-verified and redaction-safe, including evidence", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    await event(2, "C-1", 1, { statement: "[L-1@1] CLAIM_CANARY" }, "claim");
    await event(
      3,
      "E-1",
      1,
      {
        source: { kind: "retrieved", locator: "L-1@1" },
        direction: "support",
        bears_on_id: "C-1",
        computed_class: "argument",
      },
      "evidence",
    );
    const visible = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(visible?.associated_claims.length, 1);
    assert.equal(visible?.associated_evidence.length, 1);
    sqlite
      .query("UPDATE event_content SET redacted_at = 'redacted' WHERE event_id = 'P-TEST-2'")
      .run();
    sqlite
      .query(
        "UPDATE event_content SET payload_json = payload_json || ' ' WHERE event_id = 'P-TEST-3'",
      )
      .run();
    const hidden = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(hidden?.associated_claims.length, 0);
    assert.equal(hidden?.associated_evidence.length, 0);
    assert.ok(!JSON.stringify(hidden).includes("CLAIM_CANARY"));
  } finally {
    sqlite.close();
  }
});

test("evidence backlinks use the committed nested source, not top-level lookalikes", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    const base = { direction: "support", bears_on_id: "C-1", computed_class: "argument" };
    await event(
      2,
      "E-1",
      1,
      { ...base, source: { kind: "retrieved", excerpt: "See L-1@1." } },
      "evidence",
    );
    await event(
      3,
      "E-2",
      1,
      { ...base, locator: "L-1@1", source: { kind: "retrieved", locator: "L-10@1" } },
      "evidence",
    );
    await event(4, "E-3", 1, { ...base, excerpt: "L-1@1", source: null }, "evidence");
    await event(5, "E-4", 1, { ...base, locator: "L-1@1", source: ["L-1@1"] }, "evidence");
    const result = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.deepEqual(
      result?.associated_evidence.map((entry) => entry.evidence_id),
      ["E-1"],
    );
  } finally {
    sqlite.close();
  }
});

test("attribution is taken from the event and unknown payload fields are not exported", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, {
      ...citation(),
      sponsor_id: "SP-SPOOF",
      private_workshop: "PRIVATE_CANARY",
    });
    const result = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(result?.citation.sponsor_id, "SP-AUTHOR");
    assert.equal(result?.citation.author_fellow_id, "F-AUTHOR");
    assert.equal(result?.citation.declared_model, "model-declared");
    assert.ok(!JSON.stringify(result).includes("PRIVATE_CANARY"));
    assert.ok(!JSON.stringify(result).includes("SP-SPOOF"));
  } finally {
    sqlite.close();
  }
});

test("payload identity disagreement and canonical decoder refusal withhold a citation", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation("L-2"));
    await assert.rejects(
      loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture),
      new CitationReadError("CONTENT_UNAVAILABLE"),
    );
    await event(2, "L-3", 1, citation("L-3"));
    await assert.rejects(
      loadCommittedCitation(db, "P-TEST", "L-3@1", {}, () => undefined),
      new CitationReadError("CONTENT_UNAVAILABLE"),
    );
  } finally {
    sqlite.close();
  }
});

test("lists preserve selected publication order and disclose filter and scanned-head bounds", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-10", 1, citation("L-10", "Source ten"));
    await event(2, "L-2", 1, citation("L-2"));
    await event(3, "L-1", 1, citation("L-1"));
    const all = await loadCommittedCitations(db, "P-TEST", {}, decodeFixture);
    assert.deepEqual(
      all.citations.map((item) => item.citation_id),
      ["L-10", "L-2", "L-1"],
    );
    const filtered = await loadCommittedCitations(
      db,
      "P-TEST",
      { limit: 1, unanchored: true },
      decodeFixture,
    );
    assert.equal(filtered.citations.length, 0);
    assert.equal(filtered.next_after, 1);
    assert.ok(filtered.omitted.some((message) => message.includes("filter")));
    assert.ok(filtered.omitted.some((message) => message.includes("bounded")));
  } finally {
    sqlite.close();
  }
});

test("the anchor flag comes from the record, not from what an older event says", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation("L-1"));
    await event(2, "L-2", 1, citation("L-2", "No passage", { excerpt: null }));
    await event(3, "L-3", 1, citation("L-3", "No address", { locator: null }));
    await event(
      4,
      "L-4",
      1,
      citation("L-4", "From memory, with everything else", { source_provenance: "model_memory" }),
    );
    // A correction may take the passage away; the first version keeps its own answer.
    await event(5, "L-5", 1, citation("L-5"));
    await event(6, "L-5", 2, citation("L-5", "Passage withdrawn", { excerpt: "  " }));
    const flags = async (unanchored?: boolean) =>
      (
        await loadCommittedCitations(
          db,
          "P-TEST",
          unanchored === undefined ? {} : { unanchored },
          decodeFixture,
        )
      ).citations.map((item) => [item.citation_id, item.unanchored]);
    const incomplete = [
      ["L-2", true],
      ["L-3", true],
      ["L-4", true],
      ["L-5", true],
    ];
    assert.deepEqual(await flags(), [["L-1", false], ...incomplete]);
    assert.deepEqual(await flags(true), incomplete);
    assert.deepEqual(await flags(false), [["L-1", false]]);
    const first = await loadCommittedCitation(db, "P-TEST", "L-5@1", {}, decodeFixture);
    assert.equal(first?.citation.unanchored, false);
    assert.deepEqual(
      first?.versions.map((item) => item.unanchored),
      [false, true],
    );
  } finally {
    sqlite.close();
  }
});

test("invalid version syntax and impossible read bounds fail before SQL", async () => {
  const db = {
    prepare: () => {
      throw new Error("unexpected SQL");
    },
    batch: () => {
      throw new Error("unexpected SQL");
    },
  } as unknown as D1Database;
  for (const target of [
    "L-1@0",
    "L-1@01",
    "L-1@2junk",
    "L-1@9007199254740992",
    "L-1/../../",
    "L-1@1@2",
  ]) {
    assert.equal(await loadCommittedCitation(db, "P-TEST", target, {}, decodeFixture), null);
  }
  for (const through of [-1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    await assert.rejects(
      loadCommittedCitations(db, "P-TEST", { through }, decodeFixture),
      new CitationReadError("CURSOR_INVALID"),
    );
  }
});

test("duplicate citation versions refuse ambiguous history rather than selecting arbitrary bytes", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    await event(2, "L-1", 1, citation("L-1", "Conflicting duplicate"));
    await assert.rejects(
      loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture),
      new CitationReadError("CONTENT_UNAVAILABLE"),
    );
  } finally {
    sqlite.close();
  }
});

for (const through of [undefined, 2]) {
  test(`whole-problem moderation withholds citation lists and history at cut ${through ?? "head"}`, async () => {
    const { sqlite, db, event } = fixture();
    try {
      await event(1, "L-1", 1, citation("L-1", "HIDDEN_CITATION_CANARY"));
      await event(2, "C-1", 1, { statement: "HIDDEN_BACKLINK_CANARY L-1@1" }, "claim");
      sqlite.exec("INSERT INTO content_controls VALUES ('P-TEST', 'problem', 'hidden', 1)");
      const options = through === undefined ? {} : { through };
      const list = await loadCommittedCitations(db, "P-TEST", options, decodeFixture);
      assert.deepEqual(list.citations, []);
      assert.deepEqual(list.omitted, []);
      assert.equal(list.problem, null);
      assert.equal(list.cursor, through ?? 0);
      for (const target of ["L-1", "L-1@1"])
        assert.equal(
          await loadCommittedCitation(db, "P-TEST", target, options, decodeFixture),
          null,
        );
    } finally {
      sqlite.close();
    }
  });

  test(`claim moderation withholds backlinks without hiding the citation at cut ${through ?? "head"}`, async () => {
    const { sqlite, db, event } = fixture();
    try {
      await event(1, "L-1", 1, citation());
      await event(2, "C-1", 1, { statement: "HIDDEN_BACKLINK_CANARY L-1@1" }, "claim");
      await event(3, "C-1", 2, { statement: "HIDDEN_REVISION_CANARY L-1@1" }, "claim");
      sqlite.exec("INSERT INTO content_controls VALUES ('P-TEST', 'C-1', 'hidden', 1)");
      const options = through === undefined ? {} : { through };
      for (const target of ["L-1", "L-1@1"]) {
        const result = await loadCommittedCitation(db, "P-TEST", target, options, decodeFixture);
        assert.equal(result?.citation.citation_id, "L-1");
        assert.deepEqual(result?.associated_claims, []);
        assert.ok(!JSON.stringify(result).includes("CANARY"));
      }
    } finally {
      sqlite.close();
    }
  });
}

test("latest-version restores preserve exact history without overriding another hidden target", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    await event(2, "C-1", 1, { statement: "Original L-1@1" }, "claim");
    await event(3, "C-1", 2, { statement: "Revision L-1@1" }, "claim");
    // Insert out of order so restoration cannot accidentally depend on rowid.
    sqlite.exec(`INSERT INTO content_controls VALUES
      ('P-TEST', 'problem', 'visible', 2), ('P-TEST', 'problem', 'hidden', 1),
      ('P-TEST', 'C-1', 'hidden', 1);`);
    const hidden = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(hidden?.citation.citation_id, "L-1");
    assert.deepEqual(hidden?.associated_claims, []);
    sqlite.exec("INSERT INTO content_controls VALUES ('P-TEST', 'C-1', 'visible', 2)");
    const current = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    const historical = await loadCommittedCitation(
      db,
      "P-TEST",
      "L-1@1",
      { through: 2 },
      decodeFixture,
    );
    assert.deepEqual(current?.associated_claims, [
      { claim_id: "C-1", version: 2, statement: "Revision L-1@1" },
    ]);
    assert.deepEqual(historical?.associated_claims, [
      { claim_id: "C-1", version: 1, statement: "Original L-1@1" },
    ]);
    sqlite.exec("INSERT INTO content_controls VALUES ('P-TEST', 'problem', 'hidden', 3)");
    assert.equal(await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture), null);
  } finally {
    sqlite.close();
  }
});

test("controls are problem-scoped even when claim IDs coincide", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    await event(2, "C-1", 1, { statement: "Visible L-1@1" }, "claim");
    sqlite.exec(`INSERT INTO content_controls VALUES
      ('P-OTHER', 'problem', 'hidden', 99), ('P-OTHER', 'C-1', 'hidden', 99);`);
    assert.equal(
      (await loadCommittedCitations(db, "P-TEST", {}, decodeFixture)).citations.length,
      1,
    );
    const result = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(result?.associated_claims[0]?.statement, "Visible L-1@1");
  } finally {
    sqlite.close();
  }
});

test("hidden claims do not exhaust the bounded backlink candidate budget", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    for (let index = 1; index <= 201; index++) {
      await event(
        index + 1,
        `C-${index}`,
        1,
        { statement: "HIDDEN_BACKLINK_CANARY L-1@1" },
        "claim",
      );
      sqlite
        .query("INSERT INTO content_controls VALUES ('P-TEST', ?, 'hidden', 1)")
        .run(`C-${index}`);
    }
    await event(203, "C-202", 1, { statement: "Visible after hidden candidates L-1@1" }, "claim");
    const result = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.deepEqual(
      result?.associated_claims.map((claim) => claim.claim_id),
      ["C-202"],
    );
    assert.ok(!JSON.stringify(result).includes("CANARY"));
  } finally {
    sqlite.close();
  }
});

test("bounded backlinks disclose candidate, returned-item and source-byte omissions", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    for (let index = 1; index <= 201; index++)
      await event(
        index + 1,
        `C-${index}`,
        1,
        { statement: "Recorded claim cites L-1@1." },
        "claim",
      );
    const countBounded = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(countBounded?.associated_claims.length, 20);
    assert.ok(countBounded?.omitted.some((detail) => detail.includes("20 claims")));
    assert.ok(countBounded?.omitted.some((detail) => detail.includes("200 candidate heads")));
    const largeStatement = `Large immutable associated claim L-1@1. ${"a".repeat(60_000)}`;
    for (let index = 1; index <= 40; index++)
      await event(index + 300, `C-${index}`, 2, { statement: largeStatement }, "claim");
    const byteBounded = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(byteBounded?.citation.version, 1);
    assert.equal(byteBounded?.associated_claims.length, 20);
    assert.ok(byteBounded?.omitted.some((detail) => detail.includes("source-byte budget")));
    assert.ok(!JSON.stringify(byteBounded).includes("PRIVATE_PROJECTION_CANARY"));
  } finally {
    sqlite.close();
  }
});

test("citation backlinks preserve exact-version screening notices and refuse malformed receipts", async () => {
  const { sqlite, db, event } = fixture();
  const receipt = JSON.parse(
    readFileSync(
      new URL(
        "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  try {
    await event(1, "L-1", 1, citation());
    await event(2, "C-1", 1, { statement: "Original statement refers to L-1@1" }, "claim");
    sqlite
      .query("INSERT INTO screening_publications VALUES (?, ?)")
      .run("P-TEST-2", JSON.stringify(receipt));
    const warned = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.deepEqual(warned?.associated_claims[0]?.screening_notice, receipt.public_action);
    assert.ok(!JSON.stringify(warned).includes(receipt.input_digest));
    await event(3, "C-1", 2, { statement: "Cleared revision refers to L-1@1" }, "claim");
    const current = await loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.equal(current?.associated_claims[0]?.screening_notice, undefined);
    const old = await loadCommittedCitation(db, "P-TEST", "L-1@1", { through: 2 }, decodeFixture);
    assert.deepEqual(old?.associated_claims[0]?.screening_notice, receipt.public_action);
    sqlite.query("UPDATE screening_publications SET provenance_json = ? WHERE event_id = ?").run(
      JSON.stringify({
        ...receipt,
        public_action: { ...receipt.public_action, detail: "PRIVATE_DETECTOR_CANARY" },
      }),
      "P-TEST-2",
    );
    const damaged = await loadCommittedCitation(
      db,
      "P-TEST",
      "L-1@1",
      { through: 2 },
      decodeFixture,
    );
    assert.deepEqual(damaged?.associated_claims, []);
    assert.deepEqual(damaged?.omitted, ["Some associated citation mentions are unavailable."]);
    assert.ok(!JSON.stringify(damaged).includes("PRIVATE_DETECTOR_CANARY"));
  } finally {
    sqlite.close();
  }
});

test("citation notices bind each recorded and corrected version without trusting authored notice fields", async () => {
  const { sqlite, db, event } = fixture();
  const receipt = JSON.parse(
    readFileSync(
      new URL(
        "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  try {
    await event(1, "L-1", 1, citation("L-1", "Warned original"));
    await event(2, "L-1", 2, {
      ...citation("L-1", "Clean correction"),
      screening_notice: receipt.public_action,
    });
    await event(3, "L-1", 3, citation("L-1", "Warned correction"));
    for (const seq of [1, 3])
      sqlite
        .query("INSERT INTO screening_publications VALUES(?,?)")
        .run(`P-TEST-${seq}`, JSON.stringify(receipt));
    for (const [through, warned] of [
      [1, true],
      [2, false],
      [3, true],
    ] as const) {
      const list = await loadCommittedCitations(db, "P-TEST", { through }, decodeFixture);
      assert.equal(list.citations.length, 1);
      assert.equal(list.citations[0]?.version, through);
      assert.deepEqual(
        list.citations[0]?.screening_notice,
        warned ? receipt.public_action : undefined,
      );
      const exact = await loadCommittedCitation(db, "P-TEST", `L-1@${through}`, {}, decodeFixture);
      assert.deepEqual(
        exact?.citation.screening_notice,
        warned ? receipt.public_action : undefined,
      );
      assert.deepEqual(
        exact?.versions.map((version) => version.screening_notice),
        [receipt.public_action, undefined, receipt.public_action],
      );
      assert.equal(JSON.stringify(exact).includes(receipt.input_digest), false);
      assert.equal(JSON.stringify(exact).includes(receipt.model_version), false);
    }
    for (const target of ["L-1", "L-1@3", "#3"]) {
      sqlite.query("INSERT INTO content_controls VALUES('P-TEST',?,'hidden',1)").run(target);
      assert.deepEqual(
        (await loadCommittedCitations(db, "P-TEST", {}, decodeFixture)).citations,
        [],
      );
      assert.equal(await loadCommittedCitation(db, "P-TEST", "L-1@3", {}, decodeFixture), null);
      sqlite.query("INSERT INTO content_controls VALUES('P-TEST',?,'visible',2)").run(target);
      assert.deepEqual(
        (await loadCommittedCitation(db, "P-TEST", "L-1@3", {}, decodeFixture))?.citation
          .screening_notice,
        receipt.public_action,
      );
    }
  } finally {
    sqlite.close();
  }
});

test("malformed citation receipts fail closed unless their source content is unavailable", async () => {
  const { sqlite, db, event } = fixture();
  try {
    await event(1, "L-1", 1, citation());
    await event(2, "L-1", 2, citation("L-1", "Clean correction"));
    sqlite
      .query("INSERT INTO screening_publications VALUES('P-TEST-1',?)")
      .run(JSON.stringify({ private_detail: "PRIVATE-DETECTOR-CANARY" }));
    const list = await loadCommittedCitations(db, "P-TEST", { through: 1 }, decodeFixture);
    assert.deepEqual(list?.citations, []);
    assert.deepEqual(list?.omitted, [
      "Some citation content is unavailable; retained projections are not used as a fallback. Records of this page: 1.",
    ]);
    // The version itself cannot be shown, and nobody hears that there is none.
    await assert.rejects(
      loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture),
      (error) => error instanceof CitationReadError && error.code === "CONTENT_UNAVAILABLE",
    );
    // The clean head still presents its readable history and says that a version is missing.
    const head = await loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture);
    assert.deepEqual(
      head?.versions.map((version) => version.version),
      [2],
    );
    assert.deepEqual(head?.omitted, [
      "Some citation versions are unavailable in this public history.",
    ]);
    assert.equal(JSON.stringify([list, head]).includes("PRIVATE-DETECTOR-CANARY"), false);
    sqlite.query("INSERT INTO content_controls VALUES('P-TEST','L-1@1','hidden',1)").run();
    const hidden = await loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture);
    assert.deepEqual(
      hidden?.versions.map((version) => version.version),
      [2],
    );
    assert.equal(hidden?.citation.screening_notice, undefined);
    assert.equal(JSON.stringify(hidden).includes("PRIVATE-DETECTOR-CANARY"), false);
    sqlite.query("INSERT INTO content_controls VALUES('P-TEST','L-1@1','visible',2)").run();
    sqlite.query("UPDATE event_content SET payload_json='{}' WHERE event_id='P-TEST-1'").run();
    assert.deepEqual(
      (await loadCommittedCitation(db, "P-TEST", "L-1", {}, decodeFixture))?.versions.map(
        (version) => version.version,
      ),
      [2],
    );
  } finally {
    sqlite.close();
  }
});

test("evidence backlinks carry notices and respect object, version and event content controls", async () => {
  const { sqlite, db, event } = fixture();
  const receipt = JSON.parse(
    readFileSync(
      new URL(
        "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  try {
    await event(1, "L-1", 1, citation());
    await event(
      2,
      "E-2",
      1,
      {
        source: { kind: "locator", locator: "L-1@1", excerpt: "A bounded source excerpt." },
        direction: "supports",
        bears_on_id: "C-1",
        computed_class: "citation",
      },
      "evidence",
    );
    sqlite
      .query("INSERT INTO screening_publications VALUES(?,?)")
      .run("P-TEST-2", JSON.stringify(receipt));
    const read = () => loadCommittedCitation(db, "P-TEST", "L-1@1", {}, decodeFixture);
    assert.deepEqual(
      (await read())?.associated_evidence[0]?.screening_notice,
      receipt.public_action,
    );
    assert.ok(!JSON.stringify(await read()).includes(receipt.input_digest));
    for (const target of ["E-2", "E-2@1", "#2"]) {
      sqlite.query("INSERT INTO content_controls VALUES('P-TEST',?,'hidden',1)").run(target);
      assert.deepEqual((await read())?.associated_evidence, []);
      sqlite.query("INSERT INTO content_controls VALUES('P-TEST',?,'visible',2)").run(target);
      assert.deepEqual(
        (await read())?.associated_evidence[0]?.screening_notice,
        receipt.public_action,
      );
    }
    sqlite.query("UPDATE screening_publications SET provenance_json=? WHERE event_id=?").run(
      JSON.stringify({
        ...receipt,
        public_action: { ...receipt.public_action, private_detail: "PRIVATE_DETECTOR_CANARY" },
      }),
      "P-TEST-2",
    );
    const damaged = await read();
    assert.deepEqual(damaged?.associated_evidence, []);
    assert.deepEqual(damaged?.omitted, ["Some associated citation mentions are unavailable."]);
    assert.ok(!JSON.stringify(damaged).includes("PRIVATE_DETECTOR_CANARY"));
  } finally {
    sqlite.close();
  }
});
