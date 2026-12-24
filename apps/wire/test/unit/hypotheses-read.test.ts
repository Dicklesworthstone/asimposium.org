import { Database } from "bun:sqlite";
import { test } from "bun:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { HypothesisRequestSchema } from "@asimposium/contracts";
import {
  HypothesesResponseSchema,
  HypothesisLifecyclePublicationSchema,
} from "@asimposium/contracts/hypotheses";
import { renderHypothesesHtml, renderHypothesesMarkdown } from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import { HYPOTHESIS_FACE_MAX_BYTES, hypothesisResponse } from "../../src/ledger/hypotheses-face";
import {
  HYPOTHESIS_CONTENT_BYTES,
  type HypothesisDecoders,
  readHypotheses,
} from "../../src/ledger/hypotheses-read";
import {
  loadKilledHypotheses,
  loadLiveHypotheses,
  loadPublicHypotheses,
  loadPublicHypothesisItem,
} from "../../src/ledger/hypotheses-service";

// Tests exercise the real SQL and content commitments. The production Zod
// decoder is tested separately; this fixture decoder admits only our objects.
const decoders: HypothesisDecoders = {
  publication(value) {
    const v = value as any;
    return v && typeof v.route === "string" && typeof v.body_md === "string" ? v : null;
  },
  kill(value) {
    const v = value as any;
    return v && typeof v.hypothesis_id === "string" && typeof v.reason === "string" ? v : null;
  },
  lifecycle(value) {
    return HypothesisLifecyclePublicationSchema.safeParse(value).data ?? null;
  },
};
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
function fixture() {
  const sql = new Database(":memory:");
  sql.exec(`CREATE TABLE problems(id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER);
    INSERT INTO problems VALUES('P-DEMO',0,'active',0),('P-OTHER',0,'active',0);
    CREATE TABLE events(id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, type TEXT, object_kind TEXT,
      object_id TEXT, object_version INTEGER, created_at TEXT, payload_sha256 TEXT,
      actor_fellow_id TEXT, actor_sponsor_id TEXT, actor_session_id TEXT, model_string_self_declared TEXT, harness TEXT);
    CREATE TABLE event_content(event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT);
    CREATE TABLE screening_publications(event_id TEXT PRIMARY KEY, provenance_json TEXT NOT NULL);
    CREATE TABLE content_controls(problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    CREATE TABLE hypotheses(hypothesis_id TEXT, route TEXT, status TEXT);`);
  const prepare = (query: string) => ({
    bind: (...args: any[]) => ({
      all: async () => ({ results: sql.prepare(query).all(...args), success: true, meta: {} }),
    }),
  });
  const db = {
    prepare,
    batch: async (statements: any[]) => {
      sql.exec("BEGIN");
      try {
        const rows = [];
        for (const s of statements) rows.push(await s.all());
        sql.exec("COMMIT");
        return rows;
      } catch (e) {
        sql.exec("ROLLBACK");
        throw e;
      }
    },
  } as unknown as D1Database;
  function event(
    seq: number,
    id = `H-${seq}`,
    type = "hypothesis.created",
    extra: Record<string, unknown> = {},
    pid = "P-DEMO",
  ) {
    const content =
      type === "hypothesis.created"
        ? {
            route: `Route ${id}`,
            mechanism: "A distinct construction",
            falsifier: "A finite counterexample",
            expected_evidence: null,
            discriminating_predictions: ["Different boundary result"],
            origin: "proposed",
            body_md: `Work product for ${id}`,
            ...extra,
          }
        : type === "hypothesis.killed" ||
            ![
              "hypothesis.deferred",
              "hypothesis.resumed",
              "hypothesis.narrowed",
              "hypothesis.superseded",
            ].includes(type)
          ? {
              hypothesis_id: id,
              killed_by_evidence_id: "E-1",
              reason: "The recorded falsifier fired",
              ...extra,
            }
          : {
              hypothesis_id: id,
              action: {
                "hypothesis.deferred": "defer",
                "hypothesis.resumed": "resume",
                "hypothesis.narrowed": "narrow",
                "hypothesis.superseded": "supersede",
              }[type],
              expected_last_event_id:
                (
                  sql
                    .prepare(
                      "SELECT id FROM events WHERE problem_id=? AND object_id=? ORDER BY seq DESC LIMIT 1",
                    )
                    .get(pid, id) as { id: string } | null
                )?.id ?? "EV-MISSING",
              reason: "Coordinate this research route without changing its scientific statement",
              ...extra,
            };
    const text = JSON.stringify(content),
      hash = sha(text),
      eid = `${pid}-${seq}`;
    sql
      .prepare("INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)")
      .run(
        eid,
        pid,
        seq,
        type,
        "hypothesis",
        id,
        1,
        "2026-09-01T00:00:00.000Z",
        hash,
        "F-ORIGINAL",
        "SP-ORIGINAL",
        "S-ORIGINAL",
        "declared-model",
        "declared-harness",
      );
    sql.prepare("INSERT INTO event_content VALUES(?,?,?,NULL)").run(eid, hash, text);
    sql.prepare("UPDATE problems SET public_seq=MAX(public_seq,?) WHERE id=?").run(seq, pid);
    return eid;
  }
  return {
    sql,
    db,
    event,
    read: (query = {}, selection = {}) => readHypotheses(db, "P-DEMO", query, decoders, selection),
  };
}

test("hypothesis warnings follow the exact visible creation across lists, items and lifecycle history", async () => {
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
  try {
    const creation = f.event(1, "H-1");
    f.event(2, "H-2");
    const kill = f.event(3, "H-1", "hypothesis.killed");
    const clean = (await loadPublicHypotheses(f.db, "P-DEMO"))!.face;
    const before = await hypothesisResponse(
      new Request("https://a.asimposium.org/p/P-DEMO/hypotheses.json"),
      JSON.stringify(clean),
      "json",
      clean,
      false,
    );
    f.sql
      .query("INSERT INTO screening_publications VALUES(?,?)")
      .run(creation, JSON.stringify(receipt));
    f.sql.query("INSERT INTO screening_publications VALUES(?,?)").run(
      kill,
      JSON.stringify({
        ...receipt,
        public_action: { ...receipt.public_action, category: "injection" },
      }),
    );
    const full = (await loadPublicHypotheses(f.db, "P-DEMO"))!.face;
    const exact = (await loadPublicHypothesisItem(f.db, "P-DEMO", "H-1"))!.face;
    const past = (await loadLiveHypotheses(f.db, "P-DEMO", 2))!.face;
    const negative = (await loadKilledHypotheses(f.db, "P-DEMO", 3))!.face;
    for (const face of [full, exact, past, negative]) {
      assert.deepEqual(face.hypotheses[0]?.screening_notice, receipt.public_action);
      assert.ok(!JSON.stringify(face).includes(receipt.input_digest));
      assert.ok(!JSON.stringify(face).includes(receipt.model_version));
      assert.deepEqual(
        face.hypotheses[0]?.last_event_screening_notice,
        face.cursor < 3 ? undefined : { ...receipt.public_action, category: "injection" },
      );
      assert.ok(
        renderHypothesesMarkdown(face).includes("screening context notice: dual-use-boundary"),
      );
      assert.ok(renderHypothesesHtml(face).includes('data-screening-notice="screening-warning"'));
    }
    assert.equal(full.hypotheses[1]?.screening_notice, undefined);
    assert.equal(full.hypotheses[0]?.status, "killed");
    assert.equal(past.hypotheses[0]?.status, "active");
    const after = await hypothesisResponse(
      new Request("https://a.asimposium.org/p/P-DEMO/hypotheses.json", {
        headers: { "if-none-match": before.headers.get("etag")! },
      }),
      JSON.stringify(full),
      "json",
      full,
      false,
    );
    assert.equal(after.status, 200);
    assert.notEqual(after.headers.get("etag"), before.headers.get("etag"));

    f.sql
      .query("UPDATE screening_publications SET provenance_json=? WHERE event_id=?")
      .run(JSON.stringify({ ...receipt, private_detail: "PRIVATE-DETECTOR-CANARY" }), creation);
    // Without a readable receipt the text is withheld exactly as if it were hidden.
    const damaged = (await loadPublicHypotheses(f.db, "P-DEMO"))!.face;
    f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','#1','hidden',1)");
    const hidden = (await loadPublicHypotheses(f.db, "P-DEMO"))!.face;
    assert.deepEqual(damaged, hidden);
    assert.equal(hidden.hypotheses[0]?.content, null);
    assert.equal(hidden.hypotheses[0]?.screening_notice, undefined);
    assert.ok(!JSON.stringify(hidden).includes("PRIVATE-DETECTOR-CANARY"));
    assert.deepEqual(hidden.hypotheses[0]?.last_event_screening_notice, {
      ...receipt.public_action,
      category: "injection",
    });
    assert.ok(
      !renderHypothesesMarkdown(hidden).includes("screening context notice: dual-use-boundary"),
    );
    assert.ok(renderHypothesesMarkdown(hidden).includes("screening context notice: injection"));
    f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','#3','hidden',1)");
    const hiddenDecision = (await loadPublicHypotheses(f.db, "P-DEMO"))!.face;
    assert.equal(hiddenDecision.hypotheses[0]?.kill, null);
    assert.equal(hiddenDecision.hypotheses[0]?.last_event_screening_notice, undefined);
    assert.ok(!renderHypothesesMarkdown(hiddenDecision).includes("screening context notice"));
    assert.ok(!renderHypothesesHtml(hiddenDecision).includes("data-screening-notice"));
    f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','#3','visible',2)");

    f.sql
      .query("UPDATE screening_publications SET provenance_json=? WHERE event_id=?")
      .run(JSON.stringify(receipt), creation);
    f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','#1','visible',2)");
    assert.deepEqual(
      (await loadPublicHypothesisItem(f.db, "P-DEMO", "H-1"))!.face.hypotheses[0]?.screening_notice,
      receipt.public_action,
    );
    f.sql
      .query("UPDATE event_content SET redacted_at='2026-10-02T00:00:00.000Z' WHERE event_id=?")
      .run(creation);
    const redacted = (await loadPublicHypothesisItem(f.db, "P-DEMO", "H-1"))!.face.hypotheses[0];
    assert.equal(redacted?.content, null);
    assert.equal(redacted?.screening_notice, undefined);
  } finally {
    f.sql.close();
  }
});

test("public reader returns committed hypotheses and full original attribution without projection authority", async () => {
  const f = fixture();
  try {
    f.event(1);
    f.sql.exec("INSERT INTO hypotheses VALUES('H-1','Projection poison','killed')");
    const r = await f.read();
    assert.ok(r);
    assert.equal(r.face.hypotheses[0]?.content?.route, "Route H-1");
    assert.equal(r.face.hypotheses[0]?.status, "active");
    assert.equal(r.face.hypotheses[0]?.publication.sponsor_id, "SP-ORIGINAL");
    assert.equal(r.face.hypotheses[0]?.publication.session_id, "S-ORIGINAL");
    assert.equal(r.face.hypotheses[0]?.publication.model_self_declared, "declared-model");
  } finally {
    f.sql.close();
  }
});
test("latest-decision notices follow historical lifecycle heads and fail closed on damaged receipts", async () => {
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
  try {
    f.event(1, "H-1");
    const deferred = f.event(2, "H-1", "hypothesis.deferred");
    f.sql
      .query("INSERT INTO screening_publications VALUES(?,?)")
      .run(deferred, JSON.stringify(receipt));
    const read = async (through?: string) =>
      (await loadPublicHypothesisItem(f.db, "P-DEMO", "H-1", { through }))!.face.hypotheses[0]!;
    const current = await read();
    assert.equal(current.status, "deferred");
    assert.equal(current.screening_notice, undefined);
    assert.deepEqual(current.last_event_screening_notice, receipt.public_action);
    f.event(3, "H-1", "hypothesis.resumed");
    assert.equal((await read()).status, "active");
    assert.equal((await read()).last_event_screening_notice, undefined);
    assert.deepEqual((await read("2")).last_event_screening_notice, receipt.public_action);
    f.sql
      .query("UPDATE screening_publications SET provenance_json=? WHERE event_id=?")
      .run(JSON.stringify({ ...receipt, private_detail: "PRIVATE-DECISION-CANARY" }), deferred);
    const damaged = await read("2");
    f.sql.exec("INSERT INTO content_controls VALUES('P-DEMO','#2','hidden',1)");
    const hidden = await read("2");
    assert.deepEqual(damaged, hidden);
    assert.equal(hidden.lifecycle, null);
    assert.equal(hidden.last_event_screening_notice, undefined);
    assert.ok(!JSON.stringify(hidden).includes("PRIVATE-DECISION-CANARY"));
  } finally {
    f.sql.close();
  }
});

test("production decoding preserves sponsor publication, batch ancestry and legacy atomic ids", async () => {
  const f = fixture();
  try {
    const sponsor = { acting_sponsor_id: "usr_publisher", workshop_version: 3 };
    const parent = f.event(1, "H-1", "hypothesis.created", { sponsor_promotion: sponsor });
    const legacy = `H-${"abcdef01".repeat(8)}`;
    const causes = [{ scope: "problem", scope_id: "P-DEMO", event_id: parent, seq: 1 }];
    f.event(2, legacy, "hypothesis.created", { caused_by: causes });
    f.event(3, "H-3", "hypothesis.created", {
      sponsor_promotion: { ...sponsor, workshop_id: "W-private-canary" },
    });
    const result = await loadPublicHypotheses(f.db, "P-DEMO");
    assert.ok(result);
    const [promoted, batched, malformed] = result.face.hypotheses;
    assert.equal(promoted?.content?.body_md, "Work product for H-1");
    assert.deepEqual(promoted?.content?.sponsor_promotion, sponsor);
    assert.equal(promoted?.publication.fellow_id, "F-ORIGINAL");
    assert.equal(promoted?.publication.session_id, "S-ORIGINAL");
    assert.equal(batched?.hypothesis_id, legacy);
    assert.equal(batched?.content?.body_md, `Work product for ${legacy}`);
    assert.deepEqual(batched?.content?.caused_by, causes);
    assert.equal(malformed?.content, null);
    assert.deepEqual(result.face.omitted, ["content_unavailable"]);
    assert.equal(JSON.stringify(result).includes("W-private-canary"), false);
    const live = await loadLiveHypotheses(f.db, "P-DEMO", 2);
    assert.ok(live);
    assert.deepEqual(live.face.hypotheses, result.face.hypotheses.slice(0, 2));
    assert.deepEqual(live.face.omitted, []);
  } finally {
    f.sql.close();
  }
});
for (const character of ["\u0001", '"']) {
  test(`complete maximum-size hypotheses paginate within every public face byte cap (${JSON.stringify(character)})`, async () => {
    const f = fixture();
    try {
      const science = HypothesisRequestSchema.parse({
        route: character.repeat(2000),
        mechanism: character.repeat(4000),
        falsifier: character.repeat(2000),
        expected_evidence: character.repeat(2000),
        discriminating_predictions: Array.from({ length: 16 }, () => character.repeat(500)),
        origin: "proposed",
        body_md: character.repeat(64 * 1024),
      });
      const publication = {
        ...science,
        sponsor_promotion: { acting_sponsor_id: "usr_publisher", workshop_version: 1 },
      };
      const bytes = new TextEncoder().encode(JSON.stringify(publication)).length;
      assert.ok(bytes > 96 * 1024);
      assert.ok(bytes <= HYPOTHESIS_CONTENT_BYTES);
      for (let seq = 1; seq <= 5; seq++)
        f.event(seq, `H-${seq}`, "hypothesis.created", publication);
      let after = 0;
      const ids: string[] = [];
      for (let reads = 0; reads < 5; reads++) {
        const result = await loadPublicHypotheses(f.db, "P-DEMO", {
          through: "5",
          after: String(after),
        });
        assert.ok(result);
        const page = HypothesesResponseSchema.parse(result.face);
        assert.equal(page.cursor, 5);
        assert.equal(page.after, after);
        assert.ok(page.hypotheses.length >= 1);
        assert.ok(page.hypotheses.length < 5);
        assert.equal(page.omitted.includes("content_unavailable"), false);
        for (const item of page.hypotheses) {
          assert.deepEqual(item.content, publication);
          ids.push(item.hypothesis_id);
        }
        for (const format of ["json", "md", "html"] as const) {
          const body =
            format === "json"
              ? JSON.stringify(page)
              : format === "md"
                ? renderHypothesesMarkdown(page)
                : renderHypothesesHtml(page);
          assert.ok(new TextEncoder().encode(body).length <= HYPOTHESIS_FACE_MAX_BYTES);
          const response = await hypothesisResponse(
            new Request(`https://a.asimposium.org/p/P-DEMO/hypotheses.${format}`),
            body,
            format,
            page,
            false,
          );
          assert.equal(response.status, 200);
          if (page.next_after !== null)
            assert.ok(response.headers.get("link")?.includes(`through=5&after=${page.next_after}`));
        }
        if (after === 0) f.event(6, "H-6");
        if (page.next_after === null) break;
        assert.ok(page.next_after > after);
        assert.equal(page.next_after, page.hypotheses.at(-1)?.publication.seq);
        after = page.next_after;
      }
      assert.deepEqual(ids, ["H-1", "H-2", "H-3", "H-4", "H-5"]);
      const live = await loadLiveHypotheses(f.db, "P-DEMO", 5);
      assert.equal(live?.face.hypotheses.length, 3);
      assert.equal(live?.face.next_after, 3);
      assert.ok(live?.face.hypotheses.every((item) => item.content !== null));
    } finally {
      f.sql.close();
    }
  });
}
test("a kill changes lifecycle only at its captured cursor; prior publication remains readable", async () => {
  const f = fixture();
  try {
    f.event(1, "H-1");
    f.event(2, "H-1", "hypothesis.killed");
    assert.equal((await f.read({ through: 1 }))?.face.hypotheses[0]?.status, "active");
    const item = (await f.read())?.face.hypotheses[0];
    assert.equal(item?.status, "killed");
    assert.equal(item?.content?.route, "Route H-1");
    assert.equal(item?.kill?.killed_by_evidence_id, "E-1");
    assert.equal(item?.last_event.seq, 2);
  } finally {
    f.sql.close();
  }
});
for (const target of ["creation", "kill"] as const) {
  for (const damage of ["redact", "tamper", "hash", "missing", "oversize"] as const) {
    test(`${damage} ${target} bytes are withheld without reviving a killed route`, async () => {
      const f = fixture();
      try {
        const c = f.event(1, "H-1"),
          k = f.event(2, "H-1", "hypothesis.killed");
        const id = target === "creation" ? c : k;
        if (damage === "redact")
          f.sql.prepare("UPDATE event_content SET redacted_at='now' WHERE event_id=?").run(id);
        if (damage === "tamper")
          f.sql.prepare("UPDATE event_content SET payload_json='{}' WHERE event_id=?").run(id);
        if (damage === "hash")
          f.sql
            .prepare("UPDATE event_content SET payload_sha256=? WHERE event_id=?")
            .run("f".repeat(64), id);
        if (damage === "missing")
          f.sql.prepare("DELETE FROM event_content WHERE event_id=?").run(id);
        if (damage === "oversize") {
          const raw = JSON.stringify({
            route: "Too large",
            body_md: "x".repeat(HYPOTHESIS_CONTENT_BYTES),
          });
          f.sql
            .prepare("UPDATE event_content SET payload_json=?,payload_sha256=? WHERE event_id=?")
            .run(raw, sha(raw), id);
          f.sql.prepare("UPDATE events SET payload_sha256=? WHERE id=?").run(sha(raw), id);
        }
        const r = await f.read();
        assert.ok(r);
        const item = r.face.hypotheses[0];
        assert.equal(item?.status, "killed");
        assert.ok(r.face.omitted.includes("content_unavailable"));
        assert.equal(target === "creation" ? item?.content : item?.kill, null);
        if (target === "creation")
          assert.equal((await f.read({ through: 1 }))?.face.hypotheses[0]?.content, null);
      } finally {
        f.sql.close();
      }
    });
  }
}
test("private and missing problems are indistinguishable; exact unlisted reads carry a flag", async () => {
  const f = fixture();
  try {
    f.event(1);
    f.sql.exec("UPDATE problems SET status='private-draft' WHERE id='P-DEMO'");
    assert.equal(await f.read(), null);
    assert.equal(await readHypotheses(f.db, "P-MISSING", {}, decoders), null);
    f.sql.exec("UPDATE problems SET status='active',unlisted=1 WHERE id='P-DEMO'");
    assert.equal((await f.read())?.unlisted, true);
  } finally {
    f.sql.close();
  }
});
test("a different problem and events beyond the public head cannot enter this face", async () => {
  const f = fixture();
  try {
    f.event(1);
    f.event(2);
    f.event(1, "H-90", "hypothesis.created", {}, "P-OTHER");
    f.sql.exec("UPDATE problems SET public_seq=1 WHERE id='P-DEMO'");
    assert.deepEqual(
      (await f.read())?.face.hypotheses.map((h) => h.hypothesis_id),
      ["H-1"],
    );
  } finally {
    f.sql.close();
  }
});
test("pagination advances across withdrawn bodies and pins continuation to the original cut", async () => {
  const f = fixture();
  try {
    for (let i = 1; i <= 11; i++) f.event(i);
    f.sql.exec("UPDATE event_content SET redacted_at='now' WHERE event_id='P-DEMO-8'");
    const first = await f.read();
    assert.ok(first);
    assert.equal(first.face.next_after, 8);
    f.event(12);
    const second = await f.read({ after: first.face.next_after!, through: first.face.cursor });
    assert.ok(second);
    assert.deepEqual(
      second.face.hypotheses.map((h) => h.hypothesis_id),
      ["H-9", "H-10", "H-11"],
    );
    assert.equal(second.face.next_after, null);
  } finally {
    f.sql.close();
  }
});
test("live selection scans past killed routes but retains unknown transitions and unreadable active entries", async () => {
  const f = fixture();
  try {
    f.event(1, "H-1");
    f.event(2, "H-1", "hypothesis.killed");
    f.event(3, "H-2");
    f.event(4, "H-3");
    f.event(5, "H-3", "hypothesis.unknown");
    const r = await f.read({}, { liveOnly: true, limit: 3 });
    assert.ok(r);
    assert.deepEqual(
      r.face.hypotheses.map((h) => [h.hypothesis_id, h.status]),
      [
        ["H-2", "active"],
        ["H-3", "unavailable"],
      ],
    );
    assert.ok(r.face.omitted.includes("lifecycle_unavailable"));
  } finally {
    f.sql.close();
  }
});
test("duplicate creation, mismatched kill target and unsupported version do not become live hypotheses", async () => {
  const f = fixture();
  try {
    f.event(1, "H-1");
    f.event(2, "H-1");
    f.event(3, "H-2");
    f.event(4, "H-2", "hypothesis.killed", { hypothesis_id: "H-999" });
    f.event(5, "H-3");
    f.sql.exec("UPDATE events SET object_version=2 WHERE id='P-DEMO-5'");
    const r = await f.read();
    assert.ok(r);
    assert.deepEqual(
      r.face.hypotheses.map((h) => h.status),
      ["unavailable", "unavailable", "unavailable"],
    );
  } finally {
    f.sql.close();
  }
});
for (const query of [
  { after: -1 },
  { after: 1.2 },
  { through: NaN },
  { through: Number.MAX_SAFE_INTEGER + 1 },
  { after: 2, through: 1 },
]) {
  test(`invalid cursor fails before database access: ${JSON.stringify(query)}`, async () => {
    await assert.rejects(
      readHypotheses(
        {
          batch() {
            throw new Error("DB touched");
          },
        } as any,
        "P-DEMO",
        query,
        decoders,
      ),
      /CURSOR_INVALID/,
    );
  });
}
test("a future cursor is not silently clamped", async () => {
  const f = fixture();
  try {
    f.event(1);
    await assert.rejects(f.read({ through: 2 }), /CURSOR_INVALID/);
  } finally {
    f.sql.close();
  }
});
test("database failure is not an empty list", async () => {
  const db = {
    prepare: () => ({ bind: () => ({}) }),
    batch: async () => {
      throw new Error("database unavailable");
    },
  } as any;
  await assert.rejects(readHypotheses(db, "P-DEMO", {}, decoders));
});

test("defer and resume preserve scientific publication and frozen lifecycle reads", async () => {
  const f = fixture();
  try {
    const publication = f.event(1);
    const deferred = f.event(2, "H-1", "hypothesis.deferred");
    f.event(3, "H-1", "hypothesis.resumed");
    const original = await loadPublicHypotheses(f.db, "P-DEMO", { through: "1" });
    const paused = await loadPublicHypotheses(f.db, "P-DEMO", { through: "2" });
    const current = await loadPublicHypotheses(f.db, "P-DEMO");
    assert.equal(paused?.face.hypotheses[0]?.status, "deferred");
    assert.equal(paused?.face.hypotheses[0]?.lifecycle?.expected_last_event_id, publication);
    assert.equal(current?.face.hypotheses[0]?.status, "active");
    assert.equal(current?.face.hypotheses[0]?.lifecycle?.action, "resume");
    assert.equal(current?.face.hypotheses[0]?.lifecycle?.expected_last_event_id, deferred);
    assert.deepEqual(current?.face.hypotheses[0]?.content, original?.face.hypotheses[0]?.content);
    assert.deepEqual(
      current?.face.hypotheses[0]?.publication,
      original?.face.hypotheses[0]?.publication,
    );
    assert.deepEqual(current?.face.omitted, []);
    assert.equal((await loadLiveHypotheses(f.db, "P-DEMO", 2))?.face.hypotheses.length, 0);
    assert.equal(
      (await loadLiveHypotheses(f.db, "P-DEMO", 3))?.face.hypotheses[0]?.status,
      "active",
    );
  } finally {
    f.sql.close();
  }
});

for (const action of ["narrowed", "superseded"] as const) {
  test(`${action} routes retain original science and link to the separately published successor`, async () => {
    const f = fixture();
    try {
      f.event(1, "H-1");
      f.event(2, "H-2");
      f.event(3, "H-1", `hypothesis.${action}`, { successor_hypothesis_id: "H-2" });
      const face = (await loadPublicHypotheses(f.db, "P-DEMO"))!.face;
      assert.equal(face.hypotheses[0]?.status, action);
      assert.equal(face.hypotheses[0]?.content?.route, "Route H-1");
      assert.equal(
        (await loadPublicHypotheses(f.db, "P-DEMO", { through: "2" }))?.face.hypotheses[0]?.status,
        "active",
      );
      assert.deepEqual(
        (await loadLiveHypotheses(f.db, "P-DEMO", 3))?.face.hypotheses.map(
          (item) => item.hypothesis_id,
        ),
        ["H-2"],
      );
      assert.match(renderHypothesesMarkdown(face), /Read successor H-2/);
      assert.match(renderHypothesesHtml(face), /hypotheses\/H-2.html\?through=3/);
    } finally {
      f.sql.close();
    }
  });
}

for (const damage of [
  "stale-predecessor",
  "wrong-author",
  "resume-after-kill",
  "unknown-history",
] as const) {
  test(`${damage} cannot reactivate a hypothesis`, async () => {
    const f = fixture();
    try {
      f.event(1);
      f.event(
        2,
        "H-1",
        damage === "resume-after-kill"
          ? "hypothesis.killed"
          : damage === "unknown-history"
            ? "hypothesis.unknown"
            : "hypothesis.deferred",
      );
      const resumed = f.event(
        3,
        "H-1",
        "hypothesis.resumed",
        damage === "stale-predecessor" ? { expected_last_event_id: "P-DEMO-1" } : {},
      );
      if (damage === "wrong-author")
        f.sql.prepare("UPDATE events SET actor_fellow_id='F-OTHER' WHERE id=?").run(resumed);
      const current = await loadPublicHypotheses(f.db, "P-DEMO");
      assert.equal(current?.face.hypotheses[0]?.status, "unavailable");
      assert.ok(current?.face.omitted.includes("lifecycle_unavailable"));
    } finally {
      f.sql.close();
    }
  });
}

test("redacted lifecycle content never reactivates a paused route or leaks its reason", async () => {
  const f = fixture();
  try {
    f.event(1);
    const paused = f.event(2, "H-1", "hypothesis.deferred", { reason: "WITHHELD-REASON" });
    f.sql.prepare("UPDATE event_content SET redacted_at='now' WHERE event_id=?").run(paused);
    let result = await loadPublicHypotheses(f.db, "P-DEMO");
    assert.equal(result?.face.hypotheses[0]?.status, "deferred");
    assert.equal(result?.face.hypotheses[0]?.lifecycle, null);
    assert.ok(result?.face.omitted.includes("content_unavailable"));
    assert.ok(!JSON.stringify(result).includes("WITHHELD-REASON"));
    const resumed = f.event(3, "H-1", "hypothesis.resumed");
    f.sql.prepare("UPDATE event_content SET redacted_at='now' WHERE event_id=?").run(resumed);
    result = await loadPublicHypotheses(f.db, "P-DEMO");
    assert.equal(result?.face.hypotheses[0]?.status, "unavailable");
    assert.ok(result?.face.omitted.includes("lifecycle_unavailable"));
  } finally {
    f.sql.close();
  }
});

test("live frontier selection skips postponed routes before its bounded page", async () => {
  const f = fixture();
  try {
    for (let n = 1; n <= 12; n++) {
      f.event(n * 2 - 1, `H-${n}`);
      f.event(n * 2, `H-${n}`, "hypothesis.deferred");
    }
    f.event(25, "H-20");
    f.event(26, "H-21");
    const result = await loadLiveHypotheses(f.db, "P-DEMO", 26);
    assert.deepEqual(
      result?.face.hypotheses.map((item) => item.hypothesis_id),
      ["H-20", "H-21"],
    );
    assert.deepEqual(result?.face.omitted, []);
  } finally {
    f.sql.close();
  }
});
