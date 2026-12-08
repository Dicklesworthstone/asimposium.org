import { test } from "bun:test";
import assert from "node:assert/strict";
import type { CitationItem } from "@asimposium/contracts/citations";
import {
  CLAIMS_LIST_SCHEMA_ID,
  type ClaimListEntry,
  type ClaimsListResponse,
} from "@asimposium/contracts/claims-list";
import { neutralizeUntrustedBody } from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import type { CommittedCitationsRead } from "../../src/ledger/citation-read.ts";
import { loadProblemCitations } from "../../src/ledger/citations.ts";
import { loadClaimsList } from "../../src/ledger/claims-list-read.ts";
import {
  type LiteraturePackDependencies,
  readLiteraturePack,
} from "../../src/sessions/literature-pack.ts";
import { appendClaimsListFixture } from "../support/claims-list-fixture.ts";
import { publicationContextFixture } from "../support/publication-context.ts";

// Composition and actual-SQL unit fixtures. Neither is native Workerd/D1/R2
// acceptance; the pack journey exercises those separately.
const db = {} as D1Database;
const PROBLEM = "P-LITERATURE";
const CURSOR = 100;
const created = "2026-11-14T00:00:00.000Z";

function citation(seq = 1, memory = false): CitationItem {
  return {
    citation_id: `L-${seq}`,
    problem_id: PROBLEM,
    version: 1,
    seq,
    title: "A recorded source",
    authors: ["Source author"],
    locator_kind: memory ? "model_memory" : "url",
    locator: memory ? null : "https://example.invalid/paper",
    excerpt: memory ? null : "An exact source excerpt.",
    retrieved_at: memory ? null : created,
    source_provenance: memory ? "model_memory" : "retrieved",
    unanchored: memory,
    norm_hash: `citation-${seq}`,
    author_fellow_id: "F-author",
    sponsor_id: "usr-author",
    session_id: "S-author",
    declared_model: "declared-model",
    harness: "declared-harness",
    created_at: created,
  };
}
function citationPage(citations: CitationItem[] = []): CommittedCitationsRead {
  return {
    problem: { id: PROBLEM, unlisted: 0 },
    cursor: CURSOR,
    after: 0,
    scanned_through: CURSOR,
    next_after: null,
    unanchored: null,
    citations,
    omitted: [],
  };
}
function claim(seq = 2, kind: ClaimListEntry["kind"] = "literature-claim"): ClaimListEntry {
  return {
    id: `C-${seq}`,
    version: 1,
    kind,
    statement: `The recorded source at L-1 states proposition ${seq}.`,
    source_seq: seq,
    created_at: created,
    stale: false,
  };
}
function claimPage(
  claims: ClaimListEntry[] = [],
  after = 0,
  next_after: number | null = null,
): ClaimsListResponse {
  return {
    schema: CLAIMS_LIST_SCHEMA_ID,
    problem_id: PROBLEM,
    cursor: CURSOR,
    after,
    scanned_through: next_after ?? claims.at(-1)?.source_seq ?? after,
    next_after,
    count: claims.length,
    claims,
    omitted: next_after === null ? [] : ["page_limit"],
  };
}
function deps(overrides: Partial<LiteraturePackDependencies> = {}): LiteraturePackDependencies {
  return {
    citations: async () => citationPage(),
    claims: async (_db, _problem, query) => ({
      face: claimPage([], query?.after ?? 0),
      unlisted: false,
    }),
    neutralize: (body) => neutralizeUntrustedBody(body).text,
    ...overrides,
  };
}
const read = (dependencies = deps()) => readLiteraturePack(db, PROBLEM, CURSOR, dependencies);

const sqlDependencies: LiteraturePackDependencies = {
  citations: loadProblemCitations,
  claims: loadClaimsList,
  neutralize: (body) => neutralizeUntrustedBody(body).text,
};

async function ordinaryClaimPrefix() {
  const fixture = await publicationContextFixture();
  await fixture.seedProblem(PROBLEM);
  for (let number = 1; number <= 16; number++)
    await appendClaimsListFixture(fixture.db, PROBLEM, number);
  return fixture;
}

function hideClaim(fixture: Awaited<ReturnType<typeof publicationContextFixture>>, target: string) {
  fixture.sql
    .query(`INSERT INTO content_controls
    (control_id,problem_id,target_kind,target_ref,visibility,source,reason_category,actor,reason,version,created_at)
    VALUES(?,?,'claim',?,'hidden','operator','privacy','operator','fixture',1,?)`)
    .run(`CC-literature-${target}`, PROBLEM, target, created);
}

test("SQL literature selection reaches relevant heads after sixteen ordinary claims", async () => {
  const fixture = await ordinaryClaimPrefix();
  try {
    await appendClaimsListFixture(fixture.db, PROBLEM, 17, 1, [], "literature-claim");
    await appendClaimsListFixture(fixture.db, PROBLEM, 18, 1, [], "novelty-claim");
    for (const after of [0, 8]) {
      const ordinary = await loadClaimsList(fixture.db, PROBLEM, { through: 18, after });
      assert.deepEqual(
        ordinary.face.claims.map((item) => item.id),
        Array.from({ length: 8 }, (_, index) => `C-${after + index + 1}`),
      );
      assert.equal(ordinary.face.next_after, after + 8);
    }
    const canonical = await loadClaimsList(fixture.db, PROBLEM, { through: 18, after: 16 });
    assert.deepEqual(
      canonical.face.claims.map((item) => item.id),
      ["C-17", "C-18"],
    );
    const result = await readLiteraturePack(fixture.db, PROBLEM, 18, sqlDependencies);
    assert.deepEqual(
      result.candidates.filter((item) => item.scope === "ledger").map((item) => item.id),
      ["C-17@1", "C-18@1"],
    );
    assert.deepEqual(result.omitted, []);
  } finally {
    fixture.sql.close();
  }
});

test("SQL literature candidates remain bounded with an exact public continuation", async () => {
  const fixture = await ordinaryClaimPrefix();
  try {
    for (let number = 17; number <= 33; number++)
      await appendClaimsListFixture(fixture.db, PROBLEM, number, 1, [], "literature-claim");
    const pages: ClaimsListResponse[] = [];
    const result = await readLiteraturePack(fixture.db, PROBLEM, 33, {
      ...sqlDependencies,
      claims: async (database, problem, query, selection) => {
        assert.equal(selection, "literature");
        const result = await loadClaimsList(database, problem, query, selection);
        pages.push(result.face);
        return result;
      },
    });
    assert.deepEqual(
      pages.map((page) => [page.after, page.count, page.next_after]),
      [
        [0, 8, 24],
        [24, 8, 32],
      ],
    );
    assert.deepEqual(
      result.candidates.filter((item) => item.scope === "ledger").map((item) => item.id),
      Array.from({ length: 16 }, (_, index) => `C-${index + 17}@1`),
    );
    assert.ok(result.omitted.some((item) => item.detail.includes("through=33&after=32")));
    const continuation = await loadClaimsList(fixture.db, PROBLEM, { through: 33, after: 32 });
    assert.deepEqual(
      continuation.face.claims.map((item) => item.id),
      ["C-33"],
    );
  } finally {
    fixture.sql.close();
  }
});

test("SQL literature selection uses the latest head at its cut without reviving hidden revisions", async () => {
  const fixture = await ordinaryClaimPrefix();
  const selected = async (through: number) =>
    readLiteraturePack(fixture.db, PROBLEM, through, sqlDependencies);
  const ids = (section: Awaited<ReturnType<typeof selected>>) =>
    section.candidates.filter((item) => item.scope === "ledger").map((item) => item.id);
  try {
    await appendClaimsListFixture(fixture.db, PROBLEM, 17, 1, [], "literature-claim");
    await appendClaimsListFixture(fixture.db, PROBLEM, 18);
    await appendClaimsListFixture(fixture.db, PROBLEM, 17, 2, [], "definition");
    await appendClaimsListFixture(fixture.db, PROBLEM, 18, 2, [], "novelty-claim");
    assert.deepEqual(ids(await selected(17)), ["C-17@1"]);
    assert.deepEqual(ids(await selected(20)), ["C-18@2"]);
    hideClaim(fixture, "C-18@2");
    const current = await selected(20);
    assert.deepEqual(ids(current), []);
    assert.ok(current.omitted.some((item) => item.reason === "content_unavailable"));
    assert.ok(!JSON.stringify(current).includes("fixture path 18"));
    assert.deepEqual(ids(await selected(17)), ["C-17@1"]);
    hideClaim(fixture, "C-17@1");
    const historical = await selected(17);
    assert.deepEqual(ids(historical), []);
    assert.ok(historical.omitted.some((item) => item.reason === "content_unavailable"));
    assert.ok(!JSON.stringify(historical).includes("fixture path 17"));
  } finally {
    fixture.sql.close();
  }
});

for (const fault of [
  "hidden-ordinary",
  "redacted",
  "missing",
  "malformed",
  "unknown-kind",
  "digest",
] as const) {
  test(`SQL literature selection retains ${fault} source uncertainty`, async () => {
    const fixture = await ordinaryClaimPrefix();
    try {
      await appendClaimsListFixture(
        fixture.db,
        PROBLEM,
        17,
        1,
        [],
        fault === "hidden-ordinary" ? "definition" : "literature-claim",
      );
      await appendClaimsListFixture(fixture.db, PROBLEM, 18, 1, [], "novelty-claim");
      const event = `EV-${PROBLEM}-17-1`;
      if (fault === "hidden-ordinary") hideClaim(fixture, "C-17");
      else if (fault === "redacted")
        fixture.sql
          .query(
            "UPDATE event_content SET redacted_at=?,redaction_reason='privacy' WHERE event_id=?",
          )
          .run(created, event);
      else {
        // Damaged-source unit fixtures only; normal immutable writes refuse this.
        fixture.sql.exec("DROP TRIGGER event_content_lawful_redaction_only");
        if (fault === "missing")
          fixture.sql
            .query("UPDATE event_content SET payload_sha256=? WHERE event_id=?")
            .run("b".repeat(64), event);
        else if (fault === "malformed")
          fixture.sql
            .query("UPDATE event_content SET payload_json='{' WHERE event_id=?")
            .run(event);
        else if (fault === "unknown-kind")
          fixture.sql
            .query(
              "UPDATE event_content SET payload_json=json_set(payload_json,'$.kind','unrecognized') WHERE event_id=?",
            )
            .run(event);
        else
          fixture.sql
            .query(
              "UPDATE event_content SET payload_json=json_set(payload_json,'$.statement','CORRUPT-LITERATURE') WHERE event_id=?",
            )
            .run(event);
      }
      const candidates = await loadClaimsList(fixture.db, PROBLEM, { through: 18 }, "literature");
      assert.deepEqual(
        candidates.face.claims.map((item) => item.id),
        ["C-18"],
      );
      assert.deepEqual(candidates.face.omitted, ["content_unavailable"]);
      const result = await readLiteraturePack(fixture.db, PROBLEM, 18, sqlDependencies);
      assert.deepEqual(
        result.candidates.filter((item) => item.scope === "ledger").map((item) => item.id),
        ["C-18@1"],
      );
      assert.ok(result.omitted.some((item) => item.reason === "content_unavailable"));
      assert.ok(!JSON.stringify(result).includes("CORRUPT-LITERATURE"));
      assert.ok(!JSON.stringify(result).includes("fixture path 17"));
    } finally {
      fixture.sql.close();
    }
  });
}

test("literature combines exact sources and relevant claim summaries without upgrading them", async () => {
  const calls: unknown[] = [];
  const result = await read(
    deps({
      citations: async (_db, problem, query) => {
        calls.push(["citations", problem, query]);
        return citationPage([citation(), citation(4, true)]);
      },
      claims: async (_db, problem, query, selection) => {
        calls.push(["claims", problem, query, selection]);
        return {
          face: claimPage([claim(), claim(3, "novelty-claim"), claim(5, "conjecture")]),
          unlisted: false,
        };
      },
    }),
  );
  assert.deepEqual(calls, [
    ["citations", PROBLEM, { through: CURSOR, limit: 20 }],
    ["claims", PROBLEM, { through: CURSOR, after: 0 }, "literature"],
  ]);
  const records = result.candidates
    .filter((item) => item.scope === "ledger")
    .sort((a, b) => a.stable_prefix! - b.stable_prefix!);
  assert.deepEqual(
    records.map((item) => item.id),
    ["L-1@1", "C-2@1", "L-4@1", "C-3@1"],
  );
  assert.ok(records.every((item) => item.untrusted));
  const literature = JSON.parse(records[1]!.body);
  assert.equal(literature.kind, "literature-claim");
  assert.equal(literature.source, `/p/${PROBLEM}/claims/C-2@1.md?through=${CURSOR}`);
  assert.equal(literature.stale, false);
  assert.equal(literature.disposition, undefined);
  const memory = JSON.parse(records[2]!.body);
  assert.equal(memory.unanchored, true);
  assert.equal(memory.source_provenance, "model_memory");
  assert.equal(memory.retrieved_at, null);
  assert.equal(memory.sponsor_id, "usr-author");
  assert.ok(result.omitted.some((item) => item.reason === "profile_summary"));
});

test("literature advances across withheld claim heads and preserves real source omissions", async () => {
  const seen: number[] = [];
  const result = await read(
    deps({
      claims: async (_db, _problem, query) => {
        const after = query?.after ?? 0;
        seen.push(after);
        return {
          face:
            after === 0
              ? { ...claimPage([], 0, 8), omitted: ["page_limit", "content_unavailable"] }
              : claimPage([{ ...claim(9), version: 3, stale: true }], after),
          unlisted: false,
        };
      },
    }),
  );
  assert.deepEqual(seen, [0, 8]);
  const selected = result.candidates.find((item) => item.id === "C-9@3");
  assert.ok(selected);
  assert.equal(JSON.parse(selected.body).stale, true);
  assert.ok(result.omitted.some((item) => item.reason === "content_unavailable"));
  assert.ok(!result.omitted.some((item) => item.reason === "candidate_limit"));
});

test("bounded citation and claim windows expose usable cursor-pinned continuations", async () => {
  let claimCalls = 0;
  const result = await read(
    deps({
      citations: async () => ({
        ...citationPage([citation()]),
        scanned_through: 20,
        next_after: 20,
        omitted: ["The citation candidate page is bounded."],
      }),
      claims: async (_db, _problem, query) => {
        claimCalls++;
        const after = query?.after ?? 0;
        return { face: claimPage([], after, after + 8), unlisted: false };
      },
    }),
  );
  assert.equal(claimCalls, 2);
  assert.ok(
    result.omitted.some((item) =>
      item.detail.includes("citations.md?through=100&after=20&limit=20"),
    ),
  );
  assert.ok(result.omitted.some((item) => item.detail.includes("claims.md?through=100&after=16")));
  assert.ok(!result.candidates.some((item) => item.id === "SYS-literature-empty"));
});

test("a failed source does not erase the other public source or leak the failure", async () => {
  for (const failed of ["citations", "claims"] as const) {
    const result = await read(
      deps({
        citations: async () => {
          if (failed === "citations") throw new Error("PRIVATE-SQL-ROW");
          return citationPage([citation()]);
        },
        claims: async () => {
          if (failed === "claims") throw new Error("PRIVATE-SQL-ROW");
          return { face: claimPage([claim()]), unlisted: false };
        },
      }),
    );
    assert.equal(result.candidates.filter((item) => item.scope === "ledger").length, 1);
    assert.ok(result.omitted.some((item) => item.reason === `literature_${failed}_unavailable`));
    assert.ok(!JSON.stringify(result).includes("PRIVATE-SQL-ROW"));
    assert.ok(!result.candidates.some((item) => item.id === "SYS-literature-empty"));
  }
});

test("claim pages reject a changed cursor, wrong scope, loop and duplicate instead of mixing cuts", async () => {
  const faults = ["cursor", "scope", "loop", "duplicate"] as const;
  for (const fault of faults) {
    const result = await read(
      deps({
        citations: async () => citationPage([citation()]),
        claims: async (_db, _problem, query) => {
          const after = query?.after ?? 0;
          if (after === 0) return { face: claimPage([claim(2)], 0, 8), unlisted: false };
          let face = claimPage([claim(9)], after);
          if (fault === "cursor") face = { ...face, cursor: 101 };
          if (fault === "scope") face = { ...face, problem_id: "P-FOREIGN" };
          if (fault === "loop") face = { ...face, next_after: 8, omitted: ["page_limit"] };
          if (fault === "duplicate") face = { ...face, claims: [{ ...claim(9), id: "C-2" }] };
          return { face, unlisted: false };
        },
      }),
    );
    assert.deepEqual(
      result.candidates.filter((item) => item.scope === "ledger").map((item) => item.id),
      ["L-1@1"],
    );
    assert.ok(
      result.omitted.some((item) => item.reason === "literature_claims_unavailable"),
      fault,
    );
  }
});

test("corrupt publication screening provenance refuses the whole literature profile", async () => {
  for (const source of ["citations", "claims"] as const) {
    const dependencies = deps({
      [source]: async () => {
        throw new Error("PUBLIC_SCREENING_RECEIPT_UNAVAILABLE");
      },
    });
    await assert.rejects(read(dependencies), /PUBLIC_SCREENING_RECEIPT_UNAVAILABLE/);
  }
});

test("citation scope and missing public scope cannot become an empty bibliography", async () => {
  for (const problem of [null, { id: "P-FOREIGN", unlisted: 0 }]) {
    const result = await read(deps({ citations: async () => ({ ...citationPage(), problem }) }));
    assert.ok(result.omitted.some((item) => item.reason === "literature_citations_unavailable"));
    assert.ok(!result.candidates.some((item) => item.id === "SYS-literature-empty"));
  }
});

test("oversized citations remain exact references, never clipped source claims", async () => {
  const result = await read(
    deps({
      citations: async () =>
        citationPage([{ ...citation(), authors: Array(64).fill("x".repeat(200)) }]),
      neutralize: (body) => (body.length > 1000 ? body.repeat(2) : body),
    }),
  );
  const record = result.candidates.find((item) => item.kind === "citation");
  assert.ok(record);
  const body = JSON.parse(record.body);
  assert.equal(body.content_omitted, "whole-record-size-limit");
  assert.equal(body.source, `/p/${PROBLEM}/citations/L-1@1.md?through=${CURSOR}`);
  assert.equal(body.authors, undefined);
  assert.ok(result.omitted.some((item) => item.reason === "item_too_large"));
});

test("screening notices remain attached to the exact citation and claim publication", async () => {
  const notice = {
    category: "off-topic",
    action: "published-with-warning",
    notice: "off-scope",
  } as const;
  const result = await read(
    deps({
      citations: async () => citationPage([{ ...citation(), screening_notice: notice }]),
      claims: async () => ({
        face: claimPage([{ ...claim(), screening_notice: notice }]),
        unlisted: false,
      }),
    }),
  );
  const records = result.candidates.filter((item) => item.scope === "ledger");
  assert.equal(records.length, 2);
  for (const record of records) {
    assert.deepEqual(record.screening_notice, notice);
    assert.equal(JSON.parse(record.body).screening_notice, undefined);
    assert.equal(record.untrusted, true);
  }
  assert.deepEqual(result.omitted, []);
});

test("only a fully available empty selection yields the honest empty baseline", async () => {
  const empty = await read();
  assert.ok(empty.candidates.some((item) => item.id === "SYS-literature-empty"));
  assert.deepEqual(empty.omitted, []);
  await assert.rejects(readLiteraturePack(db, PROBLEM, Number.MAX_SAFE_INTEGER + 1, deps()));
  await assert.rejects(readLiteraturePack(db, "../private", CURSOR, deps()));
});
