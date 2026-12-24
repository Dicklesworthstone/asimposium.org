import { Database } from "bun:sqlite";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import type { GapFileRequest, GapTransitionRequest } from "@asimposium/contracts";
import type { D1Database } from "@cloudflare/workers-types";
import {
  type ProofGapDecoders,
  ProofGapReadError,
  readProofGaps,
} from "../../src/ledger/proof-gaps-read.ts";
import { loadProofGapContext, loadProofGaps } from "../../src/ledger/proof-gaps-service.ts";
import { readFormalGapSection } from "../../src/sessions/formal-pack.ts";
import { readResearchFrontierPack } from "../../src/sessions/research-frontier-pack.ts";

const date = "2026-09-01T00:00:00.000Z";
// Query/hash/history tests supply known write-schema fixtures. The production
// adapter uses the actual Zod write schemas; these callbacks do not test Zod.
const decoders: ProofGapDecoders = {
  filed: (value) => value as GapFileRequest,
  settled: (value) => value as GapTransitionRequest,
};
const payload = {
  target_claim_id: "C-1",
  target_version: 1,
  obligation: "Establish the missing uniform estimate.",
  closes_what: "The convergence step.",
};
async function hash(text: string) {
  return [...new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)))]
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
}
function fixture() {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE problems(id TEXT PRIMARY KEY,public_seq INTEGER,status TEXT,unlisted INTEGER);
    CREATE TABLE events(id TEXT PRIMARY KEY,problem_id TEXT,seq INTEGER,type TEXT,object_kind TEXT,
      object_id TEXT,object_version INTEGER,payload_sha256 TEXT,created_at TEXT,
      actor_fellow_id TEXT,actor_sponsor_id TEXT,actor_session_id TEXT,model_string_self_declared TEXT,harness TEXT);
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY,payload_sha256 TEXT,payload_json TEXT,redacted_at TEXT);
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY,provenance_json TEXT NOT NULL);
    CREATE TABLE content_controls(problem_id TEXT,target_ref TEXT,version INTEGER,visibility TEXT,
      PRIMARY KEY(problem_id,target_ref,version));
    CREATE TABLE leases(problem_id TEXT,object_id TEXT,object_ref TEXT,status TEXT,leased_until TEXT);
    INSERT INTO problems VALUES('P-DEMO',0,'active',0),('P-OTHER',0,'active',0);`);
  let beforeBatch: (() => void) | undefined;
  const statements: string[] = [];
  const db = {
    prepare(text: string) {
      statements.push(text);
      return {
        bind(...args: (string | number | null)[]) {
          return {
            async first() {
              return sql.query(text).get(...args) ?? null;
            },
            all() {
              return { results: sql.query(text).all(...args) };
            },
          };
        },
      };
    },
    async batch(queries: { all(): unknown }[]) {
      beforeBatch?.();
      beforeBatch = undefined;
      sql.exec("BEGIN");
      try {
        const results = [];
        // SQLite executes synchronously; finish this fixture transaction before
        // yielding so independent production D1 reads can be tested in parallel.
        for (const q of queries) results.push(q.all());
        sql.exec("COMMIT");
        return results;
      } catch (error) {
        sql.exec("ROLLBACK");
        throw error;
      }
    },
  } as unknown as D1Database;
  async function add(
    seq: number,
    type = "gap.filed",
    id = `G-${seq}`,
    body: unknown = payload,
    problem = "P-DEMO",
    publish = true,
  ) {
    const text = JSON.stringify(body),
      digest = await hash(text),
      event = `${problem}-${seq}`;
    sql
      .query("INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        event,
        problem,
        seq,
        type,
        "gap",
        id,
        1,
        digest,
        date,
        "F-author",
        "usr-original",
        "S-source",
        "declared-model",
        "declared-harness",
      );
    sql.query("INSERT INTO event_content VALUES(?,?,?,NULL)").run(event, digest, text);
    if (publish)
      sql
        .query("UPDATE problems SET public_seq = MAX(public_seq,?) WHERE id = ?")
        .run(seq, problem);
    return event;
  }
  const read = (query = {}, options?: string, decode = decoders) =>
    readProofGaps(db, "P-DEMO", query, decode, options);
  return {
    sql,
    db,
    add,
    read,
    statements,
    beforeBatch(fn: () => void) {
      beforeBatch = fn;
    },
    close() {
      sql.close();
    },
  };
}

test("gap records come from hashed event content and original attribution without a projection table", async () => {
  const f = fixture();
  try {
    await f.add(2);
    const result = await f.read();
    assert.equal(result.face.gaps[0]?.status, "open");
    assert.deepEqual(result.face.gaps[0]?.content, payload);
    assert.equal(result.face.gaps[0]?.filing.sponsor_id, "usr-original");
    assert.ok(f.statements.every((s) => !s.includes("proof_gaps")));
  } finally {
    f.close();
  }
});
test("historical reads keep the open gap before its recorded settlement", async () => {
  const f = fixture();
  try {
    await f.add(2);
    await f.add(4, "gap.closed-by", "G-2", {
      gap_id: "G-2",
      outcome: "closed-by",
      closed_by: "C-8@2",
    });
    assert.equal((await f.read({ through: 2 })).face.gaps[0]?.status, "open");
    const current = (await f.read()).face.gaps[0];
    assert.equal(current?.status, "closed-by");
    assert.equal(current?.closed_by, "C-8@2");
  } finally {
    f.close();
  }
});
for (const leaseType of ["lease.acquired", "lease.released", "lease.challenged"]) {
  test(`${leaseType} preserves the exact open and settled scientific gap history`, async () => {
    const f = fixture();
    try {
      const filing = await f.add(2);
      await f.add(3, leaseType, "G-2", { lease_id: "L-1", object_ref: "G-2" });
      const open = (await f.read({ through: 3 })).face;
      assert.equal(open.gaps[0]?.status, "open");
      assert.equal(open.gaps[0]?.last_event.event_id, filing);
      assert.deepEqual(open.omitted, []);
      const settlement = await f.add(4, "gap.closed-by", "G-2", {
        gap_id: "G-2",
        outcome: "closed-by",
        closed_by: "C-8@2",
      });
      await f.add(5, leaseType, "G-2", { lease_id: "L-2", object_ref: "G-2" });
      const closed = (await f.read()).face;
      assert.equal(closed.gaps[0]?.status, "closed-by");
      assert.equal(closed.gaps[0]?.closed_by, "C-8@2");
      assert.equal(closed.gaps[0]?.last_event.event_id, settlement);
      assert.deepEqual(closed.omitted, []);
      await f.add(6, "gap.partial", "G-2", { gap_id: "G-2" });
      const unknown = (await f.read()).face;
      assert.equal(unknown.gaps[0]?.status, "unavailable");
      assert.ok(unknown.omitted.includes("history_unavailable"));
    } finally {
      f.close();
    }
  });
}
test("settlement notices belong to their exact event and remain separate from filing notices", async () => {
  const f = fixture();
  const receipt = JSON.parse(
    readFileSync(
      new URL(
        "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
        import.meta.url,
      ),
      "utf8",
    ),
  );
  const filingNotice = {
    category: "off-topic",
    action: "published-with-warning",
    notice: "off-scope",
  };
  try {
    const filing = await f.add(2);
    await f.add(3);
    const settlement = await f.add(4, "gap.closed-by", "G-2", {
      gap_id: "G-2",
      outcome: "closed-by",
      closed_by: "C-8@2",
    });
    f.sql
      .query("INSERT INTO screening_publications VALUES(?,?)")
      .run(filing, JSON.stringify({ ...receipt, public_action: filingNotice }));
    f.sql
      .query("INSERT INTO screening_publications VALUES(?,?)")
      .run(settlement, JSON.stringify(receipt));
    const past = (await f.read({ through: 3 })).face;
    const current = (await f.read()).face;
    assert.equal(past.gaps[0]?.status, "open");
    assert.equal(past.gaps[0]?.last_event_screening_notice, undefined);
    assert.deepEqual(past.gaps[0]?.screening_notice, filingNotice);
    assert.deepEqual(current.gaps[0]?.screening_notice, filingNotice);
    assert.deepEqual(current.gaps[0]?.last_event_screening_notice, receipt.public_action);
    assert.equal(current.gaps[0]?.last_event.event_id, settlement);
    assert.equal(current.gaps[1]?.last_event_screening_notice, undefined);
    assert.ok(!JSON.stringify(current).includes(receipt.input_digest));
    assert.ok(!JSON.stringify(current).includes(receipt.model_version));
    f.sql
      .query("UPDATE screening_publications SET provenance_json=? WHERE event_id=?")
      .run(JSON.stringify({ ...receipt, private_detail: "PRIVATE_CANARY" }), settlement);
    // Without a readable receipt the decision is withheld exactly as if it were hidden.
    const damaged = (await f.read()).face;
    assert.ok(damaged.omitted.includes("content_unavailable"));
    assert.ok(!JSON.stringify(damaged).includes("PRIVATE_CANARY"));
    f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','#4',1,'hidden')");
    const withheld = (await f.read()).face;
    assert.deepEqual(damaged, withheld);
    const hidden = withheld.gaps[0]!;
    assert.equal(hidden.status, "unavailable");
    assert.equal(hidden.closed_by, null);
    assert.equal(hidden.last_event_screening_notice, undefined);
    assert.deepEqual(hidden.screening_notice, filingNotice);
    f.sql
      .query("UPDATE screening_publications SET provenance_json=? WHERE event_id=?")
      .run(JSON.stringify(receipt), settlement);
    f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','#4',2,'visible')");
    assert.deepEqual((await f.read()).face, current);
  } finally {
    f.close();
  }
});
for (const outcome of ["closed-by", "withdrawn"] as const) {
  for (const mutation of ["redacted", "corrupt", "oversized", "mismatched", "hidden-filing"]) {
    test(`${outcome} ${mutation} cannot qualify an unavailable gap decision with a warning`, async () => {
      const f = fixture();
      const receipt = readFileSync(
        new URL(
          "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
          import.meta.url,
        ),
        "utf8",
      );
      try {
        await f.add(2);
        const decision = await f.add(3, `gap.${outcome}`, "G-2", {
          gap_id: mutation === "mismatched" ? "G-99" : "G-2",
          outcome,
          ...(outcome === "closed-by" ? { closed_by: "C-8@2" } : {}),
        });
        f.sql.query("INSERT INTO screening_publications VALUES(?,?)").run(decision, receipt);
        if (mutation === "redacted")
          f.sql
            .query("UPDATE event_content SET redacted_at=? WHERE event_id=?")
            .run(date, decision);
        else if (mutation === "hidden-filing")
          f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','#2',1,'hidden')");
        else if (mutation === "corrupt" || mutation === "oversized")
          f.sql
            .query("UPDATE event_content SET payload_json=? WHERE event_id=?")
            .run(mutation === "corrupt" ? "{}" : "x".repeat(17000), decision);
        const gap = (await f.read()).face.gaps[0]!;
        assert.equal(gap.status, "unavailable");
        assert.equal(gap.last_event_screening_notice, undefined);
      } finally {
        f.close();
      }
    });
  }
}
test("withdrawn settlement content leaves unknown history, never a known closure or closing reference", async () => {
  const f = fixture();
  try {
    await f.add(2);
    const id = await f.add(3, "gap.closed-by", "G-2", {
      gap_id: "G-2",
      outcome: "closed-by",
      closed_by: "E-7",
    });
    f.sql.query("UPDATE event_content SET redacted_at=? WHERE event_id=?").run(date, id);
    const result = await f.read();
    assert.equal(result.face.gaps[0]?.status, "unavailable");
    assert.equal(result.face.gaps[0]?.closed_by, null);
    assert.ok(result.face.omitted.includes("content_unavailable"));
    assert.equal((await f.read({}, date)).face.gaps.length, 0);
  } finally {
    f.close();
  }
});
for (const mutation of ["altered", "redacted", "missing", "oversized", "digest-splice"]) {
  test(`filing ${mutation} content is withheld before the decoder`, async () => {
    const f = fixture();
    try {
      const id = await f.add(2);
      let calls = 0;
      if (mutation === "missing") f.sql.query("DELETE FROM event_content WHERE event_id=?").run(id);
      else if (mutation === "redacted")
        f.sql.query("UPDATE event_content SET redacted_at=? WHERE event_id=?").run(date, id);
      else if (mutation === "digest-splice")
        f.sql
          .query("UPDATE event_content SET payload_sha256=? WHERE event_id=?")
          .run("f".repeat(64), id);
      else
        f.sql
          .query("UPDATE event_content SET payload_json=? WHERE event_id=?")
          .run(mutation === "oversized" ? "x".repeat(17000) : "{}", id);
      const result = await f.read({}, undefined, {
        ...decoders,
        filed(v) {
          calls++;
          return v as GapFileRequest;
        },
      });
      assert.equal(calls, 0);
      assert.equal(result.face.gaps[0]?.content, null);
      assert.ok(result.face.omitted.includes("content_unavailable"));
    } finally {
      f.close();
    }
  });
}
test("schema-invalid committed filing is unavailable rather than a fabricated empty obligation", async () => {
  const f = fixture();
  try {
    await f.add(2);
    const result = await f.read({}, undefined, { ...decoders, filed: () => null });
    assert.equal(result.face.gaps[0]?.content, null);
    assert.deepEqual(result.face.omitted, ["content_unavailable", "history_unavailable"]);
  } finally {
    f.close();
  }
});
for (const type of ["gap.reopened", "gap.reduced-to", "gap.partial", "gap.filed"]) {
  test(`unsupported or duplicate lifecycle ${type} is not interpreted as open`, async () => {
    const f = fixture();
    try {
      await f.add(2);
      await f.add(3, type, "G-2", payload);
      const result = await f.read();
      assert.equal(result.face.gaps[0]?.status, "unavailable");
      assert.ok(result.face.omitted.includes("history_unavailable"));
    } finally {
      f.close();
    }
  });
}
test("a mismatched terminal payload cannot name a different gap or outcome", async () => {
  const f = fixture();
  try {
    await f.add(2);
    await f.add(3, "gap.closed-by", "G-2", { gap_id: "G-9", outcome: "withdrawn" });
    assert.equal((await f.read()).face.gaps[0]?.status, "unavailable");
  } finally {
    f.close();
  }
});
test("multiple settlements are explicitly ambiguous", async () => {
  const f = fixture();
  try {
    await f.add(2);
    for (const n of [3, 4])
      await f.add(n, "gap.withdrawn", "G-2", {
        gap_id: "G-2",
        outcome: "withdrawn",
        closed_by: null,
      });
    assert.equal((await f.read()).face.gaps[0]?.status, "unavailable");
  } finally {
    f.close();
  }
});
test("pagination advances over withheld records and keeps the original cursor during appends", async () => {
  const f = fixture();
  try {
    for (let n = 1; n <= 10; n++) await f.add(n);
    f.sql.exec("UPDATE event_content SET redacted_at='withdrawn' WHERE event_id='P-DEMO-8'");
    const first = await f.read();
    assert.equal(first.face.next_after, 8);
    await f.add(11);
    const next = await f.read({ through: first.face.cursor, after: first.face.next_after });
    assert.deepEqual(
      next.face.gaps.map((g) => g.gap_id),
      ["G-9", "G-10"],
    );
    assert.equal(next.face.next_after, null);
  } finally {
    f.close();
  }
});
test("a filing that cannot be shown at the end of a full page hides no later filing from the packs", async () => {
  const f = fixture();
  try {
    for (let n = 1; n <= 9; n++) await f.add(n);
    f.sql.exec("UPDATE events SET created_at = 'long ago' WHERE id = 'P-DEMO-8'");
    const first = await f.read();
    assert.deepEqual(
      first.face.gaps.map((g) => g.filing.seq),
      [1, 2, 3, 4, 5, 6, 7],
    );
    assert.equal(first.face.next_after, 8);
    assert.deepEqual(first.face.omitted, ["content_unavailable", "page_limit"]);
    assert.deepEqual(first.leftOut, [8]);
    const context = await loadProofGapContext(f.db, "P-DEMO", 9);
    assert.equal(context.gaps.length, 7);
    assert.equal(context.history_next_after, 8);
    assert.deepEqual(context.omitted, ["content_unavailable"]);
    // A reader that does not say what it left out may not skip a filing.
    await assert.rejects(
      loadProofGapContext(f.db, "P-DEMO", 9, async (...args) => {
        const { leftOut: _unsaid, ...page } = await loadProofGaps(...args);
        return page;
      }),
      ProofGapReadError,
    );
  } finally {
    f.close();
  }
});
test("an exact gap target is reachable without walking earlier pages", async () => {
  const f = fixture();
  try {
    for (let n = 1; n <= 12; n++) await f.add(n);
    const result = await f.read({ target: "G-12", through: 12 });
    assert.deepEqual(
      result.face.gaps.map((g) => g.gap_id),
      ["G-12"],
    );
    assert.equal(result.face.next_after, null);
  } finally {
    f.close();
  }
});
test("private problems are refused while direct unlisted reads are marked private", async () => {
  const f = fixture();
  try {
    await f.add(2);
    f.sql.exec("UPDATE problems SET status='private-draft' WHERE id='P-DEMO'");
    await assert.rejects(
      f.read(),
      (e: unknown) => e instanceof ProofGapReadError && e.code === "not-found",
    );
    f.sql.exec("UPDATE problems SET status='active',unlisted=1 WHERE id='P-DEMO'");
    assert.equal((await f.read()).unlisted, true);
  } finally {
    f.close();
  }
});
test("visibility is rechecked with content, not only before the read transaction", async () => {
  const f = fixture();
  try {
    await f.add(2);
    f.beforeBatch(() => f.sql.exec("UPDATE problems SET status='private-draft' WHERE id='P-DEMO'"));
    await assert.rejects(f.read(), ProofGapReadError);
  } finally {
    f.close();
  }
});
test("cross-problem and unpublished events never enter this snapshot", async () => {
  const f = fixture();
  try {
    await f.add(1);
    await f.add(2, "gap.filed", "G-2", payload, "P-OTHER");
    await f.add(9, "gap.filed", "G-9", payload, "P-DEMO", false);
    assert.deepEqual(
      (await f.read()).face.gaps.map((g) => g.gap_id),
      ["G-1"],
    );
  } finally {
    f.close();
  }
});
test("future and incoherent cursors are refused rather than clamped", async () => {
  const f = fixture();
  try {
    await f.add(2);
    for (const query of [
      { through: 3 },
      { after: 3 },
      { through: -1 },
      { after: 1.5 },
      { target: "G-2", after: 0 },
    ])
      await assert.rejects(f.read(query), ProofGapReadError);
  } finally {
    f.close();
  }
});
test("unowned selection filters settled history and active leases before its page bound", async () => {
  const f = fixture();
  try {
    for (let n = 1; n < 40; n += 2) {
      await f.add(n);
      await f.add(n + 1, "gap.withdrawn", `G-${n}`, {
        gap_id: `G-${n}`,
        outcome: "withdrawn",
        closed_by: null,
      });
    }
    await f.add(41);
    await f.add(42);
    await f.add(43);
    f.sql
      .query("INSERT INTO leases VALUES(?,?,?,?,?)")
      .run("P-DEMO", "G-41", "G-41", "active", "2026-10-01T00:00:00.000Z");
    f.sql
      .query("INSERT INTO leases VALUES(?,?,?,?,?)")
      .run("P-DEMO", "G-42", "G-42", "active", date);
    assert.deepEqual(
      (await f.read({}, date)).face.gaps.map((g) => g.gap_id),
      ["G-42", "G-43"],
    );
    assert.equal((await f.read({ through: 1 }, date)).face.gaps[0]?.status, "open");
  } finally {
    f.close();
  }
});
test("released and cross-problem leases do not hide an unowned gap", async () => {
  const f = fixture();
  try {
    await f.add(2);
    f.sql.exec(
      "INSERT INTO leases VALUES('P-DEMO','G-2','G-2','released','2026-10-01T00:00:00.000Z'),('P-OTHER','G-2','G-2','active','2026-10-01T00:00:00.000Z')",
    );
    assert.equal((await f.read({}, date)).face.gaps.length, 1);
  } finally {
    f.close();
  }
});

async function settledPrefix(f: ReturnType<typeof fixture>, count = 16) {
  for (let index = 1; index <= count; index++) {
    const filing = index * 2;
    await f.add(filing);
    await f.add(filing + 1, "gap.withdrawn", `G-${filing}`, {
      gap_id: `G-${filing}`,
      outcome: "withdrawn",
      closed_by: null,
    });
  }
}
async function frontier(f: ReturnType<typeof fixture>, cursor: number) {
  return readResearchFrontierPack(f.db, "P-DEMO", cursor, {
    gaps: loadProofGaps,
    hypotheses: async () => ({
      unlisted: false,
      face: {
        schema: "https://a.asimposium.org/schemas/hypotheses.v1.json",
        problem_id: "P-DEMO",
        cursor,
        after: 0,
        next_after: null,
        hypotheses: [],
        omitted: [],
      },
    }),
  });
}
test("formal and arrival context recover late open and leased gaps beyond sixteen settled filings", async () => {
  const f = fixture();
  try {
    await settledPrefix(f);
    await f.add(34);
    await f.add(35, "lease.acquired", "G-34", { lease_id: "L-late", object_ref: "G-34" });
    f.sql
      .query("INSERT INTO leases VALUES(?,?,?,?,?)")
      .run("P-DEMO", "G-34", "G-34", "active", "2026-10-01T00:00:00.000Z");
    await f.add(36);
    const history = (await loadProofGaps(f.db, "P-DEMO", { through: 36 })).face;
    assert.equal(history.gaps.length, 8);
    assert.ok(history.gaps.every((gap) => gap.status === "withdrawn"));
    assert.equal(history.next_after, 16);
    const context = await loadProofGapContext(f.db, "P-DEMO", 36);
    assert.deepEqual(
      context.gaps.filter((gap) => gap.status === "open").map((gap) => gap.gap_id),
      ["G-34", "G-36"],
    );
    assert.equal(context.history_next_after, 16);
    assert.equal(context.nominal_open_next_after, null);
    assert.equal(context.gaps.find((gap) => gap.gap_id === "G-34")?.last_event.seq, 34);
    const formal = await readFormalGapSection(f.db, "P-DEMO", 36, {
      gaps: loadProofGaps,
      neutralize: (body) => body,
    });
    const arrival = await frontier(f, 36);
    for (const section of [formal, arrival]) {
      assert.deepEqual(
        section.candidates
          .filter((candidate) => candidate.scope === "ledger")
          .map((candidate) => candidate.id),
        ["G-34", "G-36"],
      );
      assert.ok(
        section.omitted.some((item) =>
          item.detail.includes("history beyond eight admissions is unexamined"),
        ),
      );
      assert.ok(section.omitted.some((item) => item.detail.includes("through=36&after=16")));
    }
    // Historical pagination remains unfiltered and an exact late obligation
    // still has the same source pin; context selection is not a public filter.
    assert.deepEqual((await loadProofGaps(f.db, "P-DEMO", { through: 36 })).face, history);
    const exact = (await loadProofGaps(f.db, "P-DEMO", { through: 36, target: "G-34" })).face;
    assert.equal(exact.gaps[0]?.status, "open");
    assert.equal(exact.gaps[0]?.filing.seq, 34);
  } finally {
    f.close();
  }
});

for (const mutation of ["corrupt", "missing", "redacted"]) {
  test(`late open context preserves ${mutation} terminal history as uncertainty`, async () => {
    const f = fixture();
    try {
      await settledPrefix(f);
      await f.add(34);
      const terminal = "P-DEMO-3";
      if (mutation === "missing")
        f.sql.query("DELETE FROM event_content WHERE event_id=?").run(terminal);
      else if (mutation === "redacted")
        f.sql.query("UPDATE event_content SET redacted_at=? WHERE event_id=?").run(date, terminal);
      else
        f.sql.query("UPDATE event_content SET payload_json=? WHERE event_id=?").run("{}", terminal);
      const context = await loadProofGapContext(f.db, "P-DEMO", 34);
      assert.equal(context.gaps[0]?.gap_id, "G-34", "verified open work receives first priority");
      const unknown = context.gaps.find((gap) => gap.gap_id === "G-2");
      assert.equal(unknown?.status, "unavailable");
      assert.equal(unknown?.closed_by, null);
      assert.ok(context.omitted.includes("history_unavailable"));
      const formal = await readFormalGapSection(f.db, "P-DEMO", 34, {
        gaps: loadProofGaps,
        neutralize: (body) => body,
      });
      const record = formal.candidates.find((candidate) => candidate.id === "G-2");
      assert.ok(record);
      assert.equal(JSON.parse(record.body).status, "unavailable");
      const arrival = await frontier(f, 34);
      assert.deepEqual(
        arrival.candidates.map((candidate) => candidate.id),
        ["G-34"],
      );
      assert.ok(arrival.omitted.some((item) => item.reason === "open_proof_gaps_unavailable"));
    } finally {
      f.close();
    }
  });
}

test("context bounds both selections, preserves both continuations and masks a late hidden obligation", async () => {
  const f = fixture();
  try {
    await settledPrefix(f);
    for (let seq = 34; seq <= 43; seq++) await f.add(seq);
    let decoded = 0;
    const context = await loadProofGapContext(
      f.db,
      "P-DEMO",
      43,
      (db, problem, query, unownedAt, selection) =>
        readProofGaps(
          db,
          problem,
          query,
          {
            ...decoders,
            filed(value) {
              decoded++;
              return value as GapFileRequest;
            },
          },
          unownedAt,
          selection,
        ),
    );
    assert.equal(decoded, 16);
    assert.equal(context.gaps.length, 16);
    assert.equal(context.history_next_after, 16);
    assert.equal(context.nominal_open_next_after, 41);
    const arrival = await frontier(f, 43);
    assert.deepEqual(
      arrival.candidates.map((candidate) => candidate.id),
      ["G-34", "G-35", "G-36"],
    );
    for (const after of [16, 36, 41])
      assert.ok(arrival.omitted.some((item) => item.detail.includes(`through=43&after=${after}`)));
    f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','G-34',1,'hidden')");
    const hidden = await loadProofGapContext(f.db, "P-DEMO", 43);
    const withheld = hidden.gaps.find((gap) => gap.gap_id === "G-34");
    assert.equal(withheld?.status, "unavailable");
    assert.equal(withheld?.content, null);
    assert.ok(hidden.omitted.includes("content_unavailable"));
    const hiddenArrival = await frontier(f, 43);
    assert.ok(!hiddenArrival.candidates.some((candidate) => candidate.id === "G-34"));
    assert.ok(hiddenArrival.omitted.some((item) => item.reason === "open_proof_gaps_unavailable"));
  } finally {
    f.close();
  }
});

function control(
  f: ReturnType<typeof fixture>,
  target: string,
  version = 1,
  visibility = "hidden",
  problem = "P-DEMO",
) {
  f.sql
    .query("INSERT INTO content_controls VALUES(?,?,?,?)")
    .run(problem, target, version, visibility);
}

for (const ref of ["G-2", "G-2@1", "#2"]) {
  test(`${ref} hide applies before decoding and to exact, historical and formal-pack reads`, async () => {
    const f = fixture();
    try {
      await f.add(2);
      const before = await f.read({ through: 2 });
      control(f, ref);
      let decoded = 0;
      const hidden = await f.read({ through: 2, target: "G-2" }, undefined, {
        ...decoders,
        filed: (v) => {
          decoded++;
          return v as GapFileRequest;
        },
      });
      assert.equal(decoded, 0);
      assert.equal(hidden.face.gaps[0]?.content, null);
      assert.equal(
        hidden.face.gaps[0]?.status,
        "unavailable",
        "unreadable history establishes neither an open nor a settled obligation",
      );
      assert.ok(hidden.face.omitted.includes("content_unavailable"));
      const section = await readFormalGapSection(f.db, "P-DEMO", 2, {
        gaps: (db, problem, query, unownedAt, selection) =>
          readProofGaps(db, problem, query, decoders, unownedAt, selection),
        neutralize: (body) => body,
      });
      assert.ok(!JSON.stringify(section).includes(payload.obligation));
      assert.ok(section.omitted.some((o) => o.reason === "content_unavailable"));
      assert.equal(JSON.parse(section.candidates.find((c) => c.id === "G-2")!.body).content, null);
      control(f, ref, 2, "visible");
      assert.deepEqual(await f.read({ through: 2 }), before);
    } finally {
      f.close();
    }
  });
}

test("hidden settlement retains its envelope but not a known closure or closing reference", async () => {
  const f = fixture();
  try {
    await f.add(2);
    await f.add(3, "gap.closed-by", "G-2", {
      gap_id: "G-2",
      outcome: "closed-by",
      closed_by: "E-PRIVATE",
    });
    const before = await f.read();
    control(f, "#3");
    const hidden = await f.read();
    assert.deepEqual(hidden.face.gaps[0]?.content, payload);
    assert.equal(hidden.face.gaps[0]?.status, "unavailable");
    assert.equal(hidden.face.gaps[0]?.closed_by, null);
    assert.ok(!JSON.stringify(hidden).includes("E-PRIVATE"));
    assert.equal((await f.read({ through: 2 })).face.gaps[0]?.status, "open");
    control(f, "#3", 2, "visible");
    assert.deepEqual(await f.read(), before);
  } finally {
    f.close();
  }
});

test("whole-problem hide is rechecked at the source batch and a restore preserves history", async () => {
  const f = fixture();
  try {
    await f.add(2);
    const before = await f.read();
    f.beforeBatch(() => control(f, "problem"));
    await assert.rejects(
      f.read(),
      (e: unknown) => e instanceof ProofGapReadError && e.code === "not-found",
    );
    await assert.rejects(f.read({ target: "G-2", through: 2 }), ProofGapReadError);
    control(f, "problem", 2, "visible");
    assert.deepEqual(await f.read(), before);
  } finally {
    f.close();
  }
});

test("hidden gap admissions retain bounded continuation and exact target scoping", async () => {
  const f = fixture();
  try {
    for (let i = 1; i <= 9; i++) {
      await f.add(i);
      if (i <= 8) control(f, `G-${i}`);
    }
    control(f, "G-9", 1, "hidden", "P-OTHER");
    control(f, "G-9@2");
    const first = await f.read();
    assert.equal(first.face.next_after, 8);
    assert.ok(first.face.gaps.every((g) => g.content === null));
    const next = await f.read({ through: 9, after: 8 });
    assert.deepEqual(
      next.face.gaps.map((g) => g.gap_id),
      ["G-9"],
    );
    assert.deepEqual(next.face.gaps[0]?.content, payload);
  } finally {
    f.close();
  }
});

test("canonical formal pack preserves ambiguous obligations rather than dropping them as settled", async () => {
  const f = fixture();
  try {
    await f.add(2);
    await f.add(3, "gap.reopened", "G-2");
    const section = await readFormalGapSection(f.db, "P-DEMO", 3, {
      gaps: (db, p, q, unownedAt, selection) =>
        readProofGaps(db, p, q, decoders, unownedAt, selection),
      neutralize: (s) => s,
    });
    const item = section.candidates.find((c) => c.id === "G-2")!;
    assert.equal(item.scope, "ledger");
    assert.equal(item.untrusted, true);
    assert.equal(JSON.parse(item.body).status, "unavailable");
    assert.equal(JSON.parse(item.body).content.obligation, payload.obligation);
    assert.ok(section.omitted.some((o) => o.reason === "history_unavailable"));
    assert.ok(f.statements.every((s) => !s.includes("proof_gaps")));
  } finally {
    f.close();
  }
});
