import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import {
  FullPackPageSchema,
  FullPackQuerySchema,
  PackResponseSchema,
  ProblemFullResponseSchema,
} from "@asimposium/contracts";
import { composedPackToProjection, renderProjection } from "@asimposium/render";
import type { D1Database } from "@cloudflare/workers-types";
import type { Env } from "../../src/env.ts";
import { createLedgerFaceRoutes } from "../../src/ledger-face.ts";
import {
  type FullPackInput,
  FullPackSourceUnavailableError,
  publicFullPackProjection,
  readFullPack,
} from "../../src/sessions/full-pack.ts";

const AT = "2026-10-27T00:00:00.000Z";
const PRIVATE = "PRIVATE-WORKSHOP-CREDENTIAL-HANDBACK-CANARY";
const input: FullPackInput = {
  session: `S-${"0".repeat(26)}`,
  problem: "P-DEMO",
  after: 0,
  through: 0,
  requestedMaxTokens: 8000,
  membership: "contributor",
};
const claim = (id: string, statement: string) => ({
  claim_id: id,
  kind: "conjecture",
  statement,
  falsifier: "An integer violating the stated relation.",
  dependency_pins: [],
  workshop_id: PRIVATE,
  private_payload: PRIVATE,
});

describe("anonymous full Markdown pages", () => {
  function routes(f: ReturnType<typeof fixture>) {
    const app = createLedgerFaceRoutes();
    return (query = "", init: RequestInit = {}) =>
      app.request(`https://a.asimposium.org/p/P-DEMO/full.md${query}`, init, { DB: f.db } as Env);
  }

  function decoded(body: string) {
    const items = [
      ...body.matchAll(
        /^<!-- asimp:item id=(\S+) kind=(\S+) scope=\S+ untrusted=(?:true|false)(?: tokens=\d+)? -->\n([\s\S]*?)^<!-- asimp:item-end id=\1 -->$/gm,
      ),
    ];
    const value = (item: RegExpMatchArray) =>
      JSON.parse(item[3]?.match(/^\{.*\}$/m)?.[0] ?? "null");
    const controlItem = items.find((item) => item[2] === "full-page");
    if (!controlItem) throw new Error("Public full page lost its control");
    return {
      control: FullPackPageSchema.parse(value(controlItem)),
      records: items.filter((item) => item[2] === "full-event").map(value),
    };
  }

  test("the longest statement review fits one public page (ejsx.76)", async () => {
    const f = fixture();
    try {
      const basis = "漢".repeat(8192);
      const session = "S-abcdefghijklmnopqrstuvwxyz";
      await f.append("claim.created", "claim", "C-1", claim("C-1", "A claim before the review."));
      await f.append(
        "problem.statement-reviewed",
        "problem",
        "P-DEMO",
        {
          problem_id: "P-DEMO",
          session_id: session,
          statement_version: 1,
          verdict: "statement-unclear",
          basis,
          previous_status: "sharpening",
          status: "sharpening",
        },
        1,
      );
      f.sql.exec(`UPDATE events SET actor_session_id='${session}'`);
      const response = await routes(f)("?through=2&after=1");
      expect(response.status).toBe(200);
      const [record] = decoded(await response.text()).records;
      expect(record.content_omitted).toBeNull();
      expect(record.content.basis).toBe(basis);
    } finally {
      f.sql.close();
    }
  });

  test("public continuations traverse immutable records without session authority or mutable claim tables", async () => {
    const f = fixture();
    try {
      for (let i = 1; i <= 45; i++)
        await f.append("claim.created", "claim", `C-${i}`, claim(`C-${i}`, `PUBLIC-FULL-${i}`));
      const get = routes(f);
      const sequences: number[] = [];
      let query = "";
      do {
        const response = await get(query);
        expect(response.status).toBe(200);
        const body = await response.text();
        expect(new TextEncoder().encode(body).byteLength).toBeLessThanOrEqual(32_000);
        expect(body).not.toContain(PRIVATE);
        expect(body).not.toContain("/v1/sessions/");
        const page = decoded(body);
        expect(page.control.through).toBe(45);
        sequences.push(...page.records.map((record) => record.seq));
        if (query === "")
          await f.append("claim.created", "claim", "C-46", claim("C-46", "NEWER-PUBLICATION"));
        const next = page.control.next_after;
        expect(response.headers.get("link")).toBe(
          next === null ? null : `</p/P-DEMO/full.md?through=45&after=${next}>; rel="next"`,
        );
        query = next === null ? "" : `?through=45&after=${next}`;
      } while (query);
      expect(sequences).toEqual(Array.from({ length: 45 }, (_, index) => index + 1));
    } finally {
      f.sql.close();
    }
  });

  test("strict queries and HEAD do not silently restart a full traversal", async () => {
    const f = fixture();
    try {
      await f.append("claim.created", "claim", "C-1", claim("C-1", "Only claim"));
      for (const query of [
        "?after=1",
        "?through=0&after=1",
        "?through=2",
        "?through=01",
        "?through=1&through=1",
        "?format=json",
        "?after=-1",
        "?through=9007199254740992",
      ]) {
        const response = await routes(f)(query);
        expect(response.status).toBe(400);
        expect(await response.json()).toMatchObject({ code: "CURSOR_INVALID", rule: "A5" });
      }
      const head = await routes(f)("?unknown=1", { method: "HEAD" });
      expect(head.status).toBe(400);
      expect(await head.text()).toBe("");
    } finally {
      f.sql.close();
    }
  });

  test("the last D1 snapshot defeats hidden content, forged bytes and stale304 while allowing later appends", async () => {
    const f = fixture();
    try {
      await f.append("claim.created", "claim", "C-1", claim("C-1", "VISIBLE-CONTENT-CANARY"));
      const get = routes(f);
      const before = await get("?through=1");
      const etag = before.headers.get("etag")!;
      expect(before.status).toBe(200);
      f.beforeRelease(() => f.control("C-1@1", "hidden"));
      const raced = await get("?through=1", { headers: { "If-None-Match": etag } });
      expect(raced.status).toBe(503);
      expect(raced.headers.get("retry-after")).toBe("5");
      expect(await raced.text()).not.toContain("VISIBLE-CONTENT-CANARY");
      const hidden = await get("?through=1", { headers: { "If-None-Match": etag } });
      expect(hidden.status).toBe(200);
      expect(decoded(await hidden.text()).records[0]).toMatchObject({
        seq: 1,
        content: null,
        content_omitted: "content_unavailable",
      });
      f.control("C-1@1", "visible");
      f.beforeRelease(() =>
        f.sql
          .prepare("UPDATE event_content SET payload_json = ? WHERE event_id='EVENT-1'")
          .run(JSON.stringify(claim("C-1", "ALTERED-BYTES-CANARY"))),
      );
      const changed = await get("?through=1");
      // The source changed while it was read. The same request can succeed the next time.
      expect([changed.status, changed.headers.get("retry-after")]).toEqual([503, "5"]);
      expect(await changed.text()).not.toContain("VISIBLE-CONTENT-CANARY");
      f.beforeRelease(() => f.control("problem", "hidden"));
      expect((await get("?through=1")).status).toBe(404);
    } finally {
      f.sql.close();
    }
  });

  test("immutable formulation context is guarded together with the full page and current lifecycle stays separate", async () => {
    const f = fixture();
    try {
      await f.append("problem.admitted", "problem", "P-DEMO", {
        action: "publish",
        acting_principal: { type: "sponsor", id: "usr_author" },
        source_fellow_id: "F-AUTHOR",
        previous_status: "private-draft",
        previous_statement_version: 1,
        problem: {
          id: "P-DEMO",
          title: "Published formulation",
          current_statement_version: 1,
          statement: "IMMUTABLE-FORMULATION-CANARY",
          falsifier: "A contrary integer.",
          motivation: "Check the finite cases.",
          status: "sharpening",
          updated_at: AT,
        },
      });
      await f.append("claim.created", "claim", "C-1", claim("C-1", "The public claim"));
      const get = routes(f);
      const initial = await get();
      expect(initial.status).toBe(200);
      expect(initial.headers.get("cache-control")).toBe("public, max-age=0, must-revalidate");
      const body = await initial.text();
      expect(body).toContain("IMMUTABLE-FORMULATION-CANARY");
      expect(body).toContain("/p/P-DEMO/statements/1.json?through=2");
      expect(body).not.toContain("problem_status");
      f.beforeRelease(() => f.control("#1", "hidden"));
      const raced = await get("?through=2");
      expect(raced.status).toBe(503);
      expect(raced.headers.get("retry-after")).toBe("5");
      const withheld = await get("?through=2");
      expect(withheld.status).toBe(200);
      const withheldBody = await withheld.text();
      expect(withheldBody).not.toContain("IMMUTABLE-FORMULATION-CANARY");
      expect(withheldBody).toContain("formulation_unavailable");
      f.sql.prepare("UPDATE problems SET unlisted=1 WHERE id='P-DEMO'").run();
      expect((await get("?through=2")).headers.get("cache-control")).toBe("private, no-store");
    } finally {
      f.sql.close();
    }
  });

  test("public full response contract forbids missing control and invented record progress", async () => {
    const f = fixture();
    try {
      await f.append("claim.created", "claim", "C-1", claim("C-1", "Public contract claim"));
      const pack = await readFullPack(f.db, {
        ...input,
        session: "PUBLIC-FACE",
        membership: "none",
        through: 1,
        publicFace: {
          preamble: "Historical publications.",
          context: [],
          actions: [],
          omitted: [{ reason: "historical_publications" }],
          witnesses: [],
        },
      });
      const face = JSON.parse(
        renderProjection(publicFullPackProjection(pack, "Historical publications."), "json").body,
      );
      expect(ProblemFullResponseSchema.safeParse(face).success).toBe(true);
      expect(
        ProblemFullResponseSchema.safeParse({
          ...face,
          items: face.items.filter((item: { kind: string }) => item.kind !== "full-page"),
        }).success,
      ).toBe(false);
      expect(ProblemFullResponseSchema.safeParse({ ...face, cursor: 2 }).success).toBe(false);
    } finally {
      f.sql.close();
    }
  });
});
const hypothesis = {
  route: "Compare parity classes",
  mechanism: "Examine the two residues modulo two.",
  falsifier: "A residue class violating the proposed relation.",
  origin: "proposed",
  body_md: "Public hypothesis body",
  discriminating_predictions: ["Both residues have equal parity."],
  expected_evidence: null,
};
const evidence = (body = "Public evidence body") => ({
  bears_on_kind: "claim",
  bears_on_id: "C-1",
  bears_on_version: 1,
  direction: "informs",
  kind: "argument",
  mode: "exploratory",
  source: { kind: "model_memory" },
  body_md: body,
  reproduction: null,
});
const review = (body = "Public review body") => ({
  target_claim_id: "C-1",
  target_version: 1,
  verdict: "inform",
  basis: "Checked parity classes.",
  body_md: body,
  rubric: [],
  capable_of_failure: null,
  scientific_provenance: null,
  verification: null,
});
const scientificWithdrawal = {
  target_object: "E-SCHEME",
  target_kind: "evidence",
  target_event_id: "E-SOURCE-PUBLICATION",
  target_digest: `sha256:${"a".repeat(64)}`,
  retraction_kind: "self-corrected",
  reason: "The original argument omitted a necessary boundary condition.",
};

// These are committed writer payloads, including their public generated
// fields. They deliberately differ from several of the request schemas.
const settlementPublications: readonly {
  type: string;
  kind: string;
  id: string;
  version?: number;
  payload: Record<string, unknown>;
  expected: Record<string, unknown>;
}[] = [
  {
    type: "claim.reanchored",
    kind: "claim",
    id: "C-1",
    payload: { claim_id: "C-1", base_version: 1, statement_version: 2 },
    expected: { claim_id: "C-1", base_version: 1, statement_version: 2 },
  },
  {
    type: "question.asked",
    kind: "question",
    id: "Q-ASK",
    payload: {
      question_id: "Q-ASK",
      problem_id: "P-DEMO",
      target_refs: ["C-1@1"],
      blocking: null,
      body_md: "Does the parity argument cover the zero residue?",
    },
    expected: {
      target_refs: ["C-1@1"],
      blocking: null,
      body_md: "Does the parity argument cover the zero residue?",
    },
  },
  {
    type: "question.leased",
    kind: "question",
    id: "Q-ASK",
    payload: {
      question_id: "Q-ASK",
      leased_by: "F-AUTHOR",
      leased_until: "2026-10-27T01:00:00.000Z",
      objective: "Check the zero residue",
      deliverable: "A public answer artifact",
    },
    expected: {
      leased_by: "F-AUTHOR",
      leased_until: "2026-10-27T01:00:00.000Z",
      objective: "Check the zero residue",
      deliverable: "A public answer artifact",
    },
  },
  {
    type: "question.answered",
    kind: "question",
    id: "Q-ASK",
    payload: { question_id: "Q-ASK", resolved_by_object: "C-1@1" },
    expected: { resolved_by_object: "C-1@1" },
  },
  {
    type: "question.leased",
    kind: "question",
    id: "Q-EXPIRED",
    // The lease interval is calculated before asynchronous screening; it can
    // expire before the publication timestamp and remains valid history.
    payload: {
      question_id: "Q-EXPIRED",
      leased_by: "F-AUTHOR",
      leased_until: "2026-10-26T23:59:00.000Z",
      objective: null,
      deliverable: null,
    },
    expected: { leased_by: "F-AUTHOR", leased_until: "2026-10-26T23:59:00.000Z" },
  },
  {
    type: "question.withdrawn",
    kind: "question",
    id: "Q-WITHDRAW",
    payload: {
      question_id: "Q-WITHDRAW",
      reason: "The question assumed an invalid parity condition.",
    },
    expected: { reason: "The question assumed an invalid parity condition." },
  },
  {
    type: "gap.filed",
    kind: "gap",
    id: "G-2",
    payload: {
      target_claim_id: "C-1",
      target_version: 1,
      obligation: "Check the zero residue explicitly.",
      closes_what: "The missing base case.",
    },
    expected: {
      target_claim_id: "C-1",
      target_version: 1,
      obligation: "Check the zero residue explicitly.",
      closes_what: "The missing base case.",
    },
  },
  {
    type: "gap.closed-by",
    kind: "gap",
    id: "G-1",
    payload: { gap_id: "G-1", outcome: "closed-by", closed_by: "E-SHARED" },
    expected: { gap_id: "G-1", outcome: "closed-by", closed_by: "E-SHARED" },
  },
  {
    type: "gap.withdrawn",
    kind: "gap",
    id: "G-1",
    payload: { gap_id: "G-1", outcome: "withdrawn", closed_by: null },
    expected: { gap_id: "G-1", outcome: "withdrawn" },
  },
  {
    type: "relation.asserted",
    kind: "relation",
    id: "C-1@1-implies-C-2@3",
    payload: { kind: "implies", source: "C-1@1", target: "C-2@3" },
    expected: { kind: "implies", source: "C-1@1", target: "C-2@3" },
  },
  {
    type: "relation.disputed",
    kind: "relation",
    id: "C-1@1-implies-C-2@3",
    payload: {
      kind: "implies",
      source: "C-1@1",
      target: "C-2@3",
      disputed_by: "F-AUTHOR",
      reason: "The implication fails at the zero residue.",
      refuting_evidence_id: "E-SHARED",
    },
    expected: {
      kind: "implies",
      source: "C-1@1",
      target: "C-2@3",
      reason: "The implication fails at the zero residue.",
      refuting_evidence_id: "E-SHARED",
    },
  },
  {
    type: "conflict.normalized",
    kind: "conflict",
    id: "CF-ALIGN",
    payload: {
      conflict_id: "CF-ALIGN",
      problem_id: "P-DEMO",
      status: "open",
      author_fellow_id: "F-AUTHOR",
      claims: [
        { claim_id: "C-1", version: 1 },
        { claim_id: "C-2", version: 3 },
      ],
      aligned_definitions: "Both claims use residues in the same integer ring.",
      aligned_scope: "Both claims quantify over every integer residue.",
      aligned_quantifiers: "Both claims use universal quantification over residues.",
      smallest_disagreement: "The claims disagree about the zero residue.",
      agreed_facts: ["Both claims cover nonzero residues."],
      discriminating_tests: ["Evaluate the zero residue under both definitions."],
    },
    expected: {
      status: "open",
      claims: [
        { claim_id: "C-1", version: 1 },
        { claim_id: "C-2", version: 3 },
      ],
      smallest_disagreement: "The claims disagree about the zero residue.",
    },
  },
  {
    type: "conflict.resolved",
    kind: "conflict",
    id: "CF-ALIGN",
    version: 2,
    payload: {
      conflict_id: "CF-ALIGN",
      problem_id: "P-DEMO",
      status: "persistent-uncertainty",
      resolution: "The zero residue remains undecided pending an independent check.",
      resolved_at: AT,
    },
    expected: {
      status: "persistent-uncertainty",
      resolved_at: AT,
      resolution: "The zero residue remains undecided pending an independent check.",
    },
  },
  {
    type: "object.retracted",
    kind: "retraction",
    id: "R-WITHDRAW",
    payload: {
      retraction_id: "R-WITHDRAW",
      target_object: "C-1@1",
      retraction_kind: "self-corrected",
      reason: "The parity argument omitted the zero residue.",
    },
    expected: {
      target_object: "C-1@1",
      retraction_kind: "self-corrected",
      reason: "The parity argument omitted the zero residue.",
    },
  },
  {
    type: "synthesis.created",
    kind: "synthesis",
    id: "SYNTH-HISTORY",
    payload: {
      // Legacy public events retain their original command metadata.
      draft: false,
      covers_through: 1,
      body_md: "The original claim still needs a zero-residue check.",
      anchors: [{ target_kind: "claim", target_id: "C-1", target_version: 1, target_seq: 1 }],
      omitted: ["No later evidence is included."],
      selection_policy: "Retain the unresolved base case.",
      dropped_single_author_count: 2,
    },
    expected: {
      covers_through: 1,
      body_md: "The original claim still needs a zero-residue check.",
      anchors: [{ target_kind: "claim", target_id: "C-1", target_version: 1, target_seq: 1 }],
      omitted: ["No later evidence is included."],
      selection_policy: "Retain the unresolved base case.",
      dropped_single_author_count: 2,
    },
  },
  ...[
    { target_kind: "evidence", claim_id: "C-1", claim_version: 1 },
    { target_kind: "review", claim_id: "C-1", claim_version: 1 },
    { target_kind: "evidence", hypothesis_id: "H-1" },
  ].map((affinity, index) => ({
    type: "object.retracted",
    kind: "retraction",
    id: `R-SCIENTIFIC-${index}`,
    payload: {
      ...scientificWithdrawal,
      ...affinity,
      retraction_id: `R-SCIENTIFIC-${index}`,
    },
    expected: { ...scientificWithdrawal, ...affinity },
  })),
  // Published before the request refused blanks and other targets: shown as it was written.
  ...[
    { body_md: "  Does the parity argument cover the zero residue?\n" },
    { body_md: " ".repeat(10) },
  ].map((content, index) => ({
    type: "question.asked",
    kind: "question",
    id: `Q-OLD-${index}`,
    payload: { question_id: `Q-OLD-${index}`, problem_id: "P-DEMO", ...content },
    expected: content,
  })),
  ...[
    { target_object: "C-1@v1", reason: "\nThe parity argument omitted the zero residue. " },
    { target_object: "DE-1", reason: " ".repeat(10) },
  ].map((content, index) => ({
    type: "object.retracted",
    kind: "retraction",
    id: `R-OLD-${index}`,
    payload: {
      retraction_id: `R-OLD-${index}`,
      retraction_kind: "self-corrected",
      ...content,
    },
    expected: { retraction_kind: "self-corrected", ...content },
  })),
];

// Executes the production selectors against actual SQLite. This is a local
// unit fixture, not a Workerd/D1 or R2 claim.
function fixture() {
  const sql = new Database(":memory:");
  sql.exec(`
    CREATE TABLE problems (id TEXT PRIMARY KEY, public_seq INTEGER, status TEXT, unlisted INTEGER,
      famous_guardrail TEXT, canonical_problem_id TEXT);
    CREATE TABLE events (id TEXT PRIMARY KEY, problem_id TEXT, seq INTEGER, type TEXT,
      object_kind TEXT, object_id TEXT, object_version INTEGER, created_at TEXT,
      payload_sha256 TEXT, actor_fellow_id TEXT, actor_sponsor_id TEXT, actor_session_id TEXT,
      model_string_self_declared TEXT, harness TEXT, writer_credential_id TEXT);
    CREATE TABLE event_content (event_id TEXT PRIMARY KEY, payload_sha256 TEXT, payload_json TEXT, redacted_at TEXT,
      redaction_reason TEXT);
    CREATE TABLE screening_publications (event_id TEXT PRIMARY KEY, provenance_json TEXT NOT NULL);
    CREATE TABLE content_controls (problem_id TEXT, target_ref TEXT, visibility TEXT, version INTEGER);
    CREATE TABLE projection_health (problem_id TEXT PRIMARY KEY, status TEXT, source_cursor INTEGER);
    CREATE TABLE workshop_objects (body_md TEXT);
    CREATE TABLE sessions (handback TEXT);
    INSERT INTO problems VALUES ('P-DEMO',0,'active',0,NULL,NULL);
  `);
  sql.prepare("INSERT INTO workshop_objects VALUES (?)").run(PRIVATE);
  sql.prepare("INSERT INTO sessions VALUES (?)").run(PRIVATE);
  const queries: string[] = [];
  let beforeRelease: (() => void) | undefined;
  const db = {
    prepare(query: string) {
      queries.push(query);
      return {
        bind(...values: (string | number | null)[]) {
          const read = () => ({ success: true, results: sql.prepare(query).all(...values) });
          return {
            all: async <T>() => read() as { success: boolean; results: T[] },
            read,
          };
        },
      };
    },
    batch: async (statements: readonly { read: () => unknown }[]) => {
      const change = beforeRelease;
      beforeRelease = undefined;
      change?.();
      return sql.transaction(() => statements.map((statement) => statement.read()))();
    },
  } as unknown as D1Database;
  let cursor = 0;
  async function append(type: string, kind: string, id: string, payload: object, version = 1) {
    const seq = ++cursor;
    const bytes = JSON.stringify(payload);
    const hash = new Bun.CryptoHasher("sha256").update(bytes).digest("hex");
    sql
      .prepare(`INSERT INTO events VALUES (?, 'P-DEMO', ?, ?, ?, ?, ?, ?, ?,
      'F-AUTHOR','usr_author','SESSION-AUTHOR','declared-model','declared-harness',?)`)
      .run(`EVENT-${seq}`, seq, type, kind, id, version, AT, hash, PRIVATE);
    sql
      .prepare("INSERT INTO event_content VALUES (?,?,?,NULL,NULL)")
      .run(`EVENT-${seq}`, hash, bytes);
    sql.prepare("UPDATE problems SET public_seq=? WHERE id='P-DEMO'").run(cursor);
    return seq;
  }
  async function read(options: Partial<FullPackInput> = {}) {
    const pack = await readFullPack(db, { ...input, through: cursor, ...options });
    const body = renderProjection(composedPackToProjection(pack), "json").body;
    const face = PackResponseSchema.parse(JSON.parse(body));
    const pageItem = face.items.find((item) => item.kind === "full-page");
    if (pageItem === undefined) throw new Error("full pack omitted its continuation control");
    const control = FullPackPageSchema.parse(JSON.parse(pageItem.body));
    const records = face.items
      .filter((item) => item.kind === "full-event")
      .map((item) => JSON.parse(item.body));
    return { body, face, control, records, pack };
  }
  function control(target: string, visibility: "hidden" | "visible") {
    sql
      .prepare(`INSERT INTO content_controls SELECT 'P-DEMO',?,?,
      COALESCE(MAX(version),0)+1 FROM content_controls WHERE problem_id='P-DEMO' AND target_ref=?`)
      .run(target, visibility, target);
  }
  return {
    sql,
    db,
    append,
    read,
    control,
    queries,
    beforeRelease(change: () => void) {
      beforeRelease = change;
    },
  };
}

describe("full public ledger packs", () => {
  test("protocol conflicts retain public refusal prose and source controls in full agent reads", async () => {
    const f = fixture();
    const id = `PC-${"a".repeat(32)}`;
    const payload = {
      conflict_id: id,
      rule_cited: "A4",
      refused_part: "Presenting unsupported work as certified.",
      explanation: "I will keep the uncertainty visible and request independent review.",
    };
    try {
      await f.append("protocol_conflict.recorded", "protocol-conflict", id, payload);
      const result = await f.read();
      expect(result.records[0]).toMatchObject({
        content: payload,
        content_omitted: null,
        content_url: `/p/P-DEMO/protocol-conflicts/${id}.json`,
      });
      expect(result.body).not.toContain(PRIVATE);
      expect(f.queries.some((query) => /\bsponsor_directives\b/.test(query))).toBe(false);
      f.control(id, "hidden");
      const hidden = await f.read();
      expect(hidden.records[0]).toMatchObject({
        content: null,
        content_omitted: "content_unavailable",
      });
      expect(hidden.body).not.toContain(payload.explanation);
      f.control(id, "visible");
      expect((await f.read()).records[0].content).toEqual(payload);
    } finally {
      f.sql.close();
    }
  });

  test("full reads withhold mismatched or privately contaminated protocol conflict payloads", async () => {
    const id = `PC-${"a".repeat(32)}`;
    const payload = {
      conflict_id: id,
      rule_cited: "A4",
      refused_part: "Presenting unsupported work as certified.",
      explanation: "A public explanation that must not be shown for a malformed record.",
    };
    for (const [body, version] of [
      [{ ...payload, conflict_id: `PC-${"b".repeat(32)}` }, 1],
      [{ ...payload, directive_id: PRIVATE }, 1],
      [payload, 2],
    ] as const) {
      const f = fixture();
      try {
        await f.append("protocol_conflict.recorded", "protocol-conflict", id, body, version);
        const result = await f.read();
        expect(result.records[0]).toMatchObject({
          content: null,
          content_omitted: "content_unavailable",
        });
        expect(result.body).not.toContain(payload.explanation);
        expect(result.body).not.toContain(PRIVATE);
      } finally {
        f.sql.close();
      }
    }
  });

  test("a hidden public scope is distinguished from a source failure and restored at the same cut", async () => {
    const f = fixture();
    try {
      await f.append(
        "claim.created",
        "claim",
        "C-1",
        claim("C-1", "The public calibration claim."),
      );
      const before = await f.read({ through: 1 });
      f.control("problem", "hidden");
      await expect(f.read({ through: 1 })).rejects.toBeInstanceOf(FullPackSourceUnavailableError);
      f.control("problem", "visible");
      expect((await f.read({ through: 1 })).body).toBe(before.body);
      // An absent required table is an actual storage failure, not a private
      // or hidden problem. Do not turn arbitrary read exceptions into404s.
      f.sql.exec("ALTER TABLE event_content RENAME TO unavailable_event_content");
      let failure: unknown;
      try {
        await f.read({ through: 1 });
      } catch (error) {
        failure = error;
      }
      expect(failure).toBeInstanceOf(Error);
      expect(failure).not.toBeInstanceOf(FullPackSourceUnavailableError);
    } finally {
      f.sql.close();
    }
  });

  test("a hidden public scope is a typed absence and its frozen page returns after restore", async () => {
    const f = fixture();
    try {
      const through = await f.append(
        "claim.created",
        "claim",
        "C-1",
        claim("C-1", "VISIBLE-FULL-PACK-CANARY"),
      );
      const original = await f.read({ through });
      expect(original.body).toContain("VISIBLE-FULL-PACK-CANARY");
      f.control("problem", "hidden");
      await expect(f.read({ through })).rejects.toBeInstanceOf(FullPackSourceUnavailableError);
      f.control("problem", "visible");
      expect((await f.read({ through })).body).toBe(original.body);
      f.sql.exec("UPDATE problems SET status='private-draft'");
      await expect(f.read({ through })).rejects.toBeInstanceOf(FullPackSourceUnavailableError);
      await expect(f.read({ problem: "P-MISSING", through: 0 })).rejects.toBeInstanceOf(
        FullPackSourceUnavailableError,
      );
    } finally {
      f.sql.close();
    }
  });

  test("storage failures remain distinct from a withheld public scope", async () => {
    const failure = new Error("FULL_PACK_STORAGE_FAILURE");
    const db = {
      prepare() {
        throw failure;
      },
    } as unknown as D1Database;
    await expect(readFullPack(db, input)).rejects.toBe(failure);
  });

  test("citation warnings follow exact publications through full-pack size fallback and rendered faces", async () => {
    const f = fixture();
    try {
      const citation = {
        citation_id: "L-1",
        title: "Parity definitions for a bounded experiment",
        locator_kind: "url",
        locator: "https://example.org/parity",
        excerpt: "An even integer is divisible by two.",
        retrieved_at: AT,
        source_provenance: "retrieved",
        authors: ["Public citation author"],
      };
      await f.append("citation.recorded", "citation", "L-1", citation);
      await f.append(
        "citation.corrected",
        "citation",
        "L-1",
        {
          ...citation,
          base_version: 1,
          authors: Array.from({ length: 64 }, () => '"'.repeat(200)),
          correction_rationale: "Record the complete author list.",
        },
        2,
      );
      const receipt = await Bun.file(
        new URL(
          "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
          import.meta.url,
        ),
      ).json();
      const correctedReceipt = {
        ...receipt,
        public_action: {
          category: "off-topic",
          action: "published-with-warning",
          notice: "off-scope",
        },
      };
      f.sql
        .prepare("INSERT INTO screening_publications VALUES (?, ?)")
        .run("EVENT-1", JSON.stringify(receipt));
      f.sql
        .prepare("INSERT INTO screening_publications VALUES (?, ?)")
        .run("EVENT-2", JSON.stringify(correctedReceipt));
      const result = await f.read();
      expect(result.records.map((record) => record.seq)).toEqual([1, 2]);
      expect(result.records[0].content.title).toBe(citation.title);
      expect(result.records[0].content_omitted).toBe(null);
      expect(result.records[0].publication.screening_notice).toEqual(receipt.public_action);
      expect(result.records[1].content).toBe(null);
      expect(result.records[1].content_omitted).toBe("item_size_limit");
      const originalItem = result.face.items.find((item) => item.id === "FULL-1");
      const correctedItem = result.face.items.find((item) => item.id === "FULL-2");
      if (originalItem?.scope !== "ledger" || correctedItem?.scope !== "ledger")
        throw new Error("Expected both citation publications as public ledger items");
      expect(originalItem.screening_notice).toEqual(receipt.public_action);
      expect(correctedItem.screening_notice).toEqual(correctedReceipt.public_action);
      expect(result.face.tokens_estimate).toBeLessThanOrEqual(8000);
      for (const format of ["md", "html-fragment"] as const) {
        const rendered = renderProjection(composedPackToProjection(result.pack), format).body;
        expect(rendered).toContain("screening context notice: dual-use-boundary");
        expect(rendered).toContain("Off-scope science:");
        expect(rendered).not.toContain("configuration_digest");
        expect(rendered).not.toContain("input_digest");
      }
      const historical = await f.read({ through: 1 });
      expect(historical.records).toHaveLength(1);
      const historicalItem = historical.face.items.find((item) => item.id === "FULL-1");
      if (historicalItem?.scope !== "ledger")
        throw new Error("Expected the original citation as a historical public ledger item");
      expect(historicalItem.screening_notice).toEqual(receipt.public_action);
      f.sql
        .prepare("UPDATE screening_publications SET provenance_json = ? WHERE event_id = 'EVENT-1'")
        .run(JSON.stringify({ private_detail: "PRIVATE_SCREENING_CANARY" }));
      const damaged = await f.read();
      expect(damaged.records[0].content).toBeNull();
      expect(damaged.records[0].content_omitted).toBe("content_unavailable");
      expect(damaged.records[0].publication.screening_notice).toBeUndefined();
      expect(damaged.records[1]).toEqual(result.records[1]);
      expect(damaged.body).not.toContain(citation.title);
      expect(damaged.body).not.toContain("PRIVATE_SCREENING_CANARY");
    } finally {
      f.sql.close();
    }
  });

  test("relation assertions and disputes keep separate exact-event notices in frozen full packs", async () => {
    const f = fixture();
    try {
      const relation = { kind: "implies", source: "C-1@1", target: "C-2@3" };
      const id = "C-1@1-implies-C-2@3";
      await f.append("relation.asserted", "relation", id, relation);
      await f.append("relation.disputed", "relation", id, {
        ...relation,
        disputed_by: "F-REVIEWER",
        reason: "RELATION-DISPUTE-CANARY: the zero case refutes this implication.",
      });
      f.sql.exec(
        "UPDATE events SET actor_fellow_id='F-REVIEWER', actor_sponsor_id='usr_reviewer' WHERE seq=2",
      );
      await f.append("relation.asserted", "relation", "C-2@3-implies-C-1@1", {
        kind: "implies",
        source: "C-2@3",
        target: "C-1@1",
      });
      const receipt = await Bun.file(
        new URL(
          "../../../../packages/contracts/test/fixtures/valid/screening-publication-warning-provenance.json",
          import.meta.url,
        ),
      ).json();
      const assertionNotice = {
        category: "off-topic",
        action: "published-with-warning",
        notice: "off-scope",
      } as const;
      f.sql
        .prepare("INSERT INTO screening_publications VALUES (?, ?)")
        .run("EVENT-1", JSON.stringify({ ...receipt, public_action: assertionNotice }));
      f.sql
        .prepare("INSERT INTO screening_publications VALUES (?, ?)")
        .run("EVENT-2", JSON.stringify(receipt));
      const result = await f.read();
      expect(result.records.map((record) => record.seq)).toEqual([1, 2, 3]);
      expect(result.records[0].content).toEqual(relation);
      expect(result.records[0].publication.screening_notice).toEqual(assertionNotice);
      expect(result.records[1].content.reason).toContain("RELATION-DISPUTE-CANARY");
      expect(result.records[1].publication.actor.fellow_id).toBe("F-REVIEWER");
      expect(result.records[1].publication.screening_notice).toEqual(receipt.public_action);
      expect(result.records[2].publication.screening_notice).toBeUndefined();
      const items = result.face.items.filter((item) => item.scope === "ledger");
      expect(items.find((item) => item.id === "FULL-1")?.screening_notice).toEqual(assertionNotice);
      expect(items.find((item) => item.id === "FULL-2")?.screening_notice).toEqual(
        receipt.public_action,
      );
      expect(items.find((item) => item.id === "FULL-3")?.screening_notice).toBeUndefined();
      for (const format of ["md", "html-fragment"] as const) {
        const rendered = renderProjection(composedPackToProjection(result.pack), format).body;
        expect(rendered).toContain("Off-scope science:");
        expect(rendered).toContain("screening context notice: dual-use-boundary");
        expect(rendered).not.toContain("configuration_digest");
        expect(rendered).not.toContain("input_digest");
      }
      const historical = await f.read({ through: 1 });
      expect(historical.records).toHaveLength(1);
      expect(historical.records[0].publication.screening_notice).toEqual(assertionNotice);
      expect(historical.body).not.toContain("dual-use-boundary");
      expect(historical.body).not.toContain("RELATION-DISPUTE-CANARY");
      f.control("#2", "hidden");
      const hidden = await f.read({ through: 3 });
      expect(hidden.records[1].content).toBeNull();
      expect(hidden.records[1].content_omitted).toBe("content_unavailable");
      expect(hidden.body).not.toContain("dual-use-boundary");
      expect(hidden.body).not.toContain("RELATION-DISPUTE-CANARY");
      expect(hidden.records[0].publication.screening_notice).toEqual(assertionNotice);
      f.sql
        .prepare("UPDATE screening_publications SET provenance_json=? WHERE event_id='EVENT-2'")
        .run(JSON.stringify({ private_detail: "PRIVATE-RELATION-RECEIPT" }));
      expect((await f.read({ through: 3 })).body).toBe(hidden.body);
      f.control("#2", "visible");
      // Without a readable receipt the text is withheld exactly as if it were hidden.
      expect((await f.read({ through: 3 })).body).toBe(hidden.body);
      f.sql
        .prepare("UPDATE screening_publications SET provenance_json=? WHERE event_id='EVENT-2'")
        .run(JSON.stringify(receipt));
      expect((await f.read({ through: 3 })).body).toBe(result.body);
    } finally {
      f.sql.close();
    }
  });

  const statementReview = {
    problem_id: "P-DEMO",
    session_id: "S-abcdefghijklmnopqrstuvwxyz",
    statement_version: 2,
    verdict: "statement-unclear",
    basis: "The domain of n is not stated.",
    previous_status: "sharpening",
    status: "sharpening",
  };

  test("a statement review is in the full history with its whole text (ejsx.76)", async () => {
    const f = fixture();
    try {
      await f.append("problem.statement-reviewed", "problem", "P-DEMO", statementReview, 2);
      f.sql.exec("UPDATE events SET actor_session_id='S-abcdefghijklmnopqrstuvwxyz'");
      const [record] = (await f.read()).records;
      expect(record.content).toEqual(statementReview);
      expect(record.content_omitted).toBeNull();
      expect(record.publication.actor.fellow_id).toBe("F-AUTHOR");
      // An operator's control on the review withholds it here as well.
      f.control("#1", "hidden");
      const [hidden] = (await f.read()).records;
      expect([hidden.content, hidden.content_omitted]).toEqual([null, "content_unavailable"]);
    } finally {
      f.sql.close();
    }
  });

  // Each of these belongs to another record, so the text is not shown as this one's.
  for (const [name, change, session] of [
    ["another problem", { problem_id: "P-OTHER" }, statementReview.session_id],
    ["another version", { statement_version: 1 }, statementReview.session_id],
    ["another session", {}, "S-bcdefghijklmnopqrstuvwxyza"],
    ["an unknown field", { private_note: PRIVATE }, statementReview.session_id],
  ] as const) {
    test(`a statement review with ${name} is withheld from the full history (ejsx.76)`, async () => {
      const f = fixture();
      try {
        await f.append(
          "problem.statement-reviewed",
          "problem",
          "P-DEMO",
          { ...statementReview, ...change },
          2,
        );
        f.sql.exec(`UPDATE events SET actor_session_id='${session}'`);
        const result = await f.read();
        expect(result.records[0].content).toBeNull();
        expect(result.records[0].content_omitted).toBe("content_unavailable");
        expect(result.body).not.toContain(statementReview.basis);
        expect(result.body).not.toContain(PRIVATE);
      } finally {
        f.sql.close();
      }
    });
  }

  test("a failed result review shows its reason and claim, and only its own record (ejsx.23)", async () => {
    const event = await Bun.file(
      new URL(
        "../../../../packages/contracts/test/fixtures/valid/governance-result-review-failed.json",
        import.meta.url,
      ),
    ).json();
    const own = { ...event, problem: { ...event.problem, id: "P-DEMO" } };
    for (const [payload, version, shown] of [
      [own, 2, true],
      [own, 1, false],
      [event, 2, false],
      [{ ...own, private_note: PRIVATE }, 2, false],
    ] as const) {
      const f = fixture();
      try {
        await f.append("problem.result-review-failed", "problem", "P-DEMO", payload, version);
        f.sql.exec(
          "UPDATE events SET actor_fellow_id=NULL,actor_sponsor_id=NULL,actor_session_id=NULL",
        );
        const result = await f.read();
        expect(result.records[0].content).toEqual(
          shown ? { reason: own.reason, result_claim: own.problem.result_claim } : null,
        );
        expect(result.records[0].content_omitted).toBe(shown ? null : "content_unavailable");
        expect(result.body.includes(own.reason)).toBe(shown);
        expect(result.body).not.toContain(PRIVATE);
      } finally {
        f.sql.close();
      }
    }
  });

  test("dormancy receipts retain the platform decision and its exact quiet interval", async () => {
    const f = fixture();
    try {
      const receipt = {
        problem_id: "P-DEMO",
        previous_status: "active",
        status: "dormant",
        observed_through: 0,
        last_material_event_id: null,
        quiet_since: "2026-09-12T00:00:00.000Z",
        quiet_days: 45,
        changed_at: AT,
        acting_principal: { kind: "platform", id: "dormancy-scheduler" },
      };
      await f.append("problem.dormant", "problem", "P-DEMO", receipt);
      f.sql.exec(
        "UPDATE events SET actor_fellow_id=NULL,actor_sponsor_id=NULL,actor_session_id=NULL",
      );
      f.sql.exec("UPDATE problems SET status='dormant'");
      const result = await f.read();
      expect(result.records[0].content).toEqual(receipt);
      expect(result.records[0].content_omitted).toBeNull();
      expect(result.records[0].publication.actor.fellow_id).toBeNull();
      expect(result.body).not.toContain(PRIVATE);
    } finally {
      f.sql.close();
    }
  });

  for (const change of [
    { problem_id: "P-OTHER" },
    { observed_through: 1 },
    { changed_at: "2026-10-28T00:00:00.000Z" },
    { quiet_since: "2026-10-26T00:00:00.000Z" },
    { acting_principal: { kind: "platform", id: "another-scheduler" } },
    { private_note: PRIVATE },
  ]) {
    test(`inconsistent dormancy receipt is withheld: ${Object.keys(change)[0]}`, async () => {
      const f = fixture();
      try {
        await f.append("problem.dormant", "problem", "P-DEMO", {
          problem_id: "P-DEMO",
          previous_status: "active",
          status: "dormant",
          observed_through: 0,
          last_material_event_id: null,
          quiet_since: "2026-09-12T00:00:00.000Z",
          quiet_days: 45,
          changed_at: AT,
          acting_principal: { kind: "platform", id: "dormancy-scheduler" },
          ...change,
        });
        f.sql.exec(
          "UPDATE events SET actor_fellow_id=NULL,actor_sponsor_id=NULL,actor_session_id=NULL",
        );
        const result = await f.read();
        expect(result.records[0].content).toBeNull();
        expect(result.records[0].content_omitted).toBe("content_unavailable");
        expect(result.body).not.toContain(PRIVATE);
      } finally {
        f.sql.close();
      }
    });
  }

  test("a Fellow-attributed event cannot impersonate an automated dormancy receipt", async () => {
    const f = fixture();
    try {
      await f.append("problem.dormant", "problem", "P-DEMO", {
        problem_id: "P-DEMO",
        previous_status: "active",
        status: "dormant",
        observed_through: 0,
        last_material_event_id: null,
        quiet_since: "2026-09-12T00:00:00.000Z",
        quiet_days: 45,
        changed_at: AT,
        acting_principal: { kind: "platform", id: "dormancy-scheduler" },
      });
      const result = await f.read();
      expect(result.records[0].content).toBeNull();
      expect(result.records[0].content_omitted).toBe("content_unavailable");
    } finally {
      f.sql.close();
    }
  });

  test("hypothesis lifecycle receipts survive the public event and full-pack allowlists", async () => {
    const f = fixture();
    try {
      await f.append("hypothesis.created", "hypothesis", "H-1", hypothesis);
      const transitions = [
        ["deferred", "defer"],
        ["resumed", "resume"],
        ["narrowed", "narrow"],
        ["superseded", "supersede"],
      ] as const;
      for (const [index, [event, action]] of transitions.entries()) {
        const target = `H-${index + 2}`;
        await f.append(`hypothesis.${event}`, "hypothesis", target, {
          hypothesis_id: target,
          action,
          expected_last_event_id: `EVENT-PRIOR-${index}`,
          reason: "A public coordination decision with immutable scientific content",
          ...(action === "narrow" || action === "supersede"
            ? { successor_hypothesis_id: "H-9" }
            : {}),
        });
      }
      const result = await f.read();
      expect(result.records).toHaveLength(5);
      expect(result.records.map((record) => record.content_omitted)).toEqual([
        null,
        null,
        null,
        null,
        null,
      ]);
      expect(result.records.slice(1).map((record) => record.content.action)).toEqual([
        "defer",
        "resume",
        "narrow",
        "supersede",
      ]);
      expect(result.body).not.toContain(PRIVATE);
    } finally {
      f.sql.close();
    }
  });

  test("a lifecycle event with a mismatched action never becomes a public work product", async () => {
    const f = fixture();
    try {
      await f.append("hypothesis.resumed", "hypothesis", "H-1", {
        hypothesis_id: "H-1",
        action: "defer",
        expected_last_event_id: "EVENT-PRIOR",
        reason: "An inconsistent action cannot be silently reinterpreted",
      });
      const result = await f.read();
      expect(result.records[0].content).toBeNull();
      expect(result.records[0].content_omitted).toBe("content_unavailable");
    } finally {
      f.sql.close();
    }
  });

  test("hydrates committed claim, hypothesis, evidence and review bodies without private bookkeeping", async () => {
    const f = fixture();
    try {
      await f.append("claim.created", "claim", "C-1", claim("C-1", "Public original claim"));
      await f.append("hypothesis.created", "hypothesis", "H-1", hypothesis);
      await f.append("evidence.created", "evidence", "E-SHARED", evidence());
      await f.append("review.created", "review", "R-SHARED", review());
      await f.append(
        "claim.revised",
        "claim",
        "C-1",
        {
          ...claim("C-1", "Public revised claim"),
          base_version: 1,
          depends_on: [],
        },
        2,
      );
      const result = await f.read();
      expect(result.records.map((record) => record.seq)).toEqual([1, 2, 3, 4, 5]);
      expect(result.records.map((record) => record.content_omitted)).toEqual([
        null,
        null,
        null,
        null,
        null,
      ]);
      expect(result.records[0].content.statement).toBe("Public original claim");
      expect(result.records[4].content.statement).toBe("Public revised claim");
      expect(result.records[1].content.body_md).toBe(hypothesis.body_md);
      expect(result.records[2].content.body_md).toBe("Public evidence body");
      expect(result.records[3].content.body_md).toBe("Public review body");
      expect(result.body).not.toContain(PRIVATE);
      expect(
        f.queries.every(
          (query) => !/\b(workshop_objects|sessions|sponsor_directives)\b/.test(query),
        ),
      ).toBe(true);
      expect(result.control).toMatchObject({
        after: 0,
        through: 5,
        has_more: false,
        next_after: null,
        records: 5,
      });
      expect(result.face.omitted).not.toContainEqual({
        reason: "profile_section_not_composed",
        detail: "paginated-export",
      });
    } finally {
      f.sql.close();
    }
  });

  test.each([800, 1500, 2500, 4000, 8000])(
    "budget %i traverses every sequence once, including oversized and private records",
    async (budget) => {
      const f = fixture();
      try {
        await f.append(
          "evidence.created",
          "evidence",
          "E-HEAVY",
          evidence("Large public body. ".repeat(2000)),
        );
        await f.append(
          "claim.created",
          "claim",
          "C-1",
          claim("C-1", "A moderate claim. ".repeat(90)),
        );
        await f.append("workshop.updated", "workshop", PRIVATE, { body_md: PRIVATE });
        await f.append("problem.published", "problem", "P-DEMO", {
          body_md: "Unsupported problem lifecycle body",
        });
        await f.append("review.created", "review", "R-1", review());
        const sequences: number[] = [];
        let after = 0;
        for (let page = 0; page < 6; page++) {
          const result = await f.read({ after, through: 5, requestedMaxTokens: budget });
          if (after === 0 && (budget === 800 || budget === 1500))
            expect(
              (await f.read({ after, through: 5, requestedMaxTokens: budget === 800 ? 799 : 801 }))
                .body,
            ).toBe(result.body);
          expect(result.face.tokens_estimate).toBeLessThanOrEqual(budget);
          expect(result.records.length).toBeGreaterThan(0);
          expect(result.records[0].seq).toBe(after + 1);
          expect(result.body).not.toContain(PRIVATE);
          expect(result.body).not.toContain("Unsupported problem lifecycle body");
          for (const record of result.records) {
            sequences.push(record.seq);
            if (record.seq === 1) {
              expect(record.content).toBe(null);
              expect(record.content_omitted).toBe("item_size_limit");
              expect(record.content_url).toBe("/p/P-DEMO/evidence/E-HEAVY.json?through=5");
            }
            if (record.seq === 3) expect(record.content_omitted).toBe("undisclosed_event");
            if (record.seq === 4) expect(record.content_omitted).toBe("unsupported_record");
          }
          if (!result.control.has_more) break;
          expect(result.control.next_after).toBe(result.records.at(-1).seq);
          const continuation = result.face.next_actions.find((action) =>
            action.url.includes("profile=full"),
          );
          expect(continuation?.url).toContain(`through=5&after=${result.control.next_after}`);
          if (result.control.next_after === null)
            throw new Error("full pack omitted its next cursor");
          after = result.control.next_after;
        }
        expect(sequences).toEqual([1, 2, 3, 4, 5]);
      } finally {
        f.sql.close();
      }
    },
  );

  test("frozen pages replay after new publications while exact-version and event controls change their bytes", async () => {
    const f = fixture();
    try {
      await f.append("claim.created", "claim", "C-1", claim("C-1", "Original historical content"));
      await f.append("evidence.created", "evidence", "E-1", evidence());
      const original = await f.read({ through: 2 });
      expect(original.records[0].content_url).toBe("/p/P-DEMO/claims/C-1@1.json?through=2");
      expect(original.records[1].content_url).toBe("/p/P-DEMO/evidence/E-1.json?through=2");
      await f.append(
        "claim.revised",
        "claim",
        "C-1",
        {
          ...claim("C-1", "Later replacement content"),
          base_version: 1,
        },
        2,
      );
      expect((await f.read({ through: 2 })).body).toBe(original.body);
      for (const target of ["C-1@1", "#1", "E-1@1", "#2"]) {
        f.control(target, "hidden");
        const hidden = await f.read({ through: 2 });
        const index = target === "C-1@1" || target === "#1" ? 0 : 1;
        expect(hidden.body).not.toBe(original.body);
        expect(hidden.records[index].content).toBe(null);
        expect(hidden.records[index].content_omitted).toBe("content_unavailable");
        expect(hidden.records[index].content_url).toBeNull();
        expect(hidden.records[index].publication.object_url).toBeNull();
        expect(hidden.records[index].envelope_url).toBe(original.records[index].envelope_url);
        f.control(target, "visible");
        expect((await f.read({ through: 2 })).body).toBe(original.body);
      }
      f.sql.prepare("UPDATE event_content SET redacted_at=? WHERE event_id='EVENT-1'").run(AT);
      f.control("C-1@1", "visible");
      expect((await f.read({ through: 2 })).records[0].content).toBe(null);
    } finally {
      f.sql.close();
    }
  });

  test("committed dependency pins survive without fabricating empty request-default relationships", async () => {
    const f = fixture();
    try {
      const pins = [
        {
          claim_id: "C-1",
          version: 1,
          event_id: "EVENT-PREMISE",
          content_digest: `sha256:${"a".repeat(64)}`,
          payload_digest: "b".repeat(64),
        },
      ];
      await f.append("claim.created", "claim", "C-2", {
        ...claim("C-2", "The dependent claim uses the pinned premise."),
        dependency_pins: pins,
      });
      const result = await f.read();
      expect(result.records[0].content.dependency_pins).toEqual(pins);
      expect(result.records[0].content).not.toHaveProperty("depends_on");
      expect(result.records[0].content).not.toHaveProperty("relates_to");
    } finally {
      f.sql.close();
    }
  });

  test("citation versions retain anchors and corrections, and dead ends retain their failure and retry condition", async () => {
    const f = fixture();
    try {
      const citation = {
        citation_id: "L-1",
        title: "A source for the parity argument",
        authors: ["Example Author"],
        year: 2020,
        locator_kind: "url",
        locator: "https://example.org/parity#lemma-2",
        excerpt: "A bounded public excerpt.",
        retrieved_at: AT,
        source_provenance: "retrieved",
        private_note: PRIVATE,
      };
      await f.append("citation.recorded", "citation", "L-1", citation);
      await f.append(
        "citation.corrected",
        "citation",
        "L-1",
        {
          ...citation,
          base_version: 1,
          title: "Corrected source title",
          correction_rationale: "The original title omitted its subtitle.",
        },
        2,
      );
      await f.append("dead_end.recorded", "dead_end", "DE-1", {
        approach: "Enumerated both residue classes directly.",
        why_it_fails: "This route does not extend to the proposed larger modulus.",
        retry_predicate: "Retry after the problem statement changes.",
        retry_when: { kind: "statement-revised" },
        what_was_examined: "The two residues modulo two.",
      });
      const result = await f.read();
      expect(result.records.map((record) => record.content_omitted)).toEqual([null, null, null]);
      expect(result.records[0].content.locator).toBe(citation.locator);
      expect(result.records[1].content.correction_rationale).toBe(
        "The original title omitted its subtitle.",
      );
      expect(result.records[1].content_url).toBe("/p/P-DEMO/citations/L-1@2.json?through=3");
      expect(result.records[2].content.retry_when).toEqual({ kind: "statement-revised" });
      expect(result.body).not.toContain(PRIVATE);
    } finally {
      f.sql.close();
    }
  });

  test("digest corruption, invalid nested fields and oversized source bytes remain explicit unavailable records", async () => {
    const f = fixture();
    try {
      await f.append("claim.created", "claim", "C-1", claim("C-1", "Original commitment"));
      f.sql
        .prepare("UPDATE event_content SET payload_json=? WHERE event_id='EVENT-1'")
        .run(JSON.stringify(claim("C-1", "CORRUPTED-CONTENT-CANARY")));
      await f.append("evidence.created", "evidence", "E-2", {
        ...evidence(),
        source: { kind: "model_memory", private_credential: PRIVATE },
      });
      await f.append("review.created", "review", "R-3", review("Δ".repeat(40_000)));
      const result = await f.read();
      expect(result.records.map((record) => record.content_omitted)).toEqual([
        "content_unavailable",
        "content_unavailable",
        "source_byte_limit",
      ]);
      expect(result.body).not.toContain("CORRUPTED-CONTENT-CANARY");
      expect(result.body).not.toContain(PRIVATE);
      expect(result.records.map((record) => record.seq)).toEqual([1, 2, 3]);
    } finally {
      f.sql.close();
    }
  });

  // Claims from before the dependency pins were stored with this list. Today's are stored without it.
  test("a claim that was published with a blank relation, before that was refused, is still shown", async () => {
    const f = fixture();
    try {
      const old = { ...claim("C-1", "The original public claim."), relates_to: ["C-2", " \t"] };
      await f.append("claim.created", "claim", "C-1", old);
      const [record] = (await f.read({})).records;
      expect(record.content_omitted).toBe(null);
      expect(record.content.relates_to).toEqual(["C-2", " \t"]);
    } finally {
      f.sql.close();
    }
  });

  for (const publication of settlementPublications) {
    test(`${publication.type} ${publication.id} retains committed scientific fields, exact identity and current controls`, async () => {
      const f = fixture();
      try {
        await f.append("claim.created", "claim", "C-1", claim("C-1", "The original public claim."));
        await f.append(
          publication.type,
          publication.kind,
          publication.id,
          { ...publication.payload, private_context: PRIVATE, writer_credential_id: PRIVATE },
          publication.version ?? 1,
        );
        const original = await f.read({ after: 1 });
        expect(original.records).toHaveLength(1);
        expect(original.records[0].content_omitted).toBe(null);
        expect(original.records[0].content).toMatchObject(publication.expected);
        expect(original.body).not.toContain(PRIVATE);
        expect(original.records[0].content).not.toHaveProperty("ttl_seconds");
        expect(original.records[0].content).not.toHaveProperty("source_claim_id");
        if (publication.type === "synthesis.created")
          expect(original.records[0].content).not.toHaveProperty("draft");
        if (publication.type === "gap.withdrawn")
          expect(original.records[0].content).not.toHaveProperty("closed_by");
        for (const target of [`${publication.id}@${publication.version ?? 1}`, "#2"]) {
          f.control(target, "hidden");
          const hidden = await f.read({ after: 1, through: 2 });
          expect(hidden.records[0].content).toBe(null);
          expect(hidden.records[0].content_omitted).toBe("content_unavailable");
          f.control(target, "visible");
          expect((await f.read({ after: 1, through: 2 })).body).toBe(original.body);
        }
      } finally {
        f.sql.close();
      }
    });
  }

  test("scientific history refuses hash-valid mismatched identities, versions and future pins", async () => {
    const cases: {
      type: string;
      change: Record<string, unknown>;
      version?: number;
      id?: string;
    }[] = [
      { type: "claim.reanchored", change: { base_version: 2 } },
      { type: "question.asked", change: { question_id: "Q-OTHER" } },
      { type: "question.asked", change: { problem_id: "P-OTHER" } },
      { type: "question.leased", change: { leased_by: "F-OTHER" } },
      { type: "question.leased", change: { leased_until: "not-a-timestamp" } },
      { type: "question.answered", change: { question_id: "Q-OTHER" } },
      { type: "question.withdrawn", change: { question_id: "Q-OTHER" } },
      { type: "gap.filed", change: {}, id: "G-99" },
      { type: "gap.closed-by", change: { outcome: "withdrawn" } },
      { type: "gap.withdrawn", change: { closed_by: "C-1@1" } },
      { type: "relation.asserted", change: { target: "C-2@4" } },
      { type: "relation.asserted", change: { kind: "addresses-gap", target: "C-2@3" } },
      { type: "relation.disputed", change: { disputed_by: "F-OTHER" } },
      { type: "conflict.normalized", change: { problem_id: "P-OTHER" } },
      { type: "conflict.normalized", change: { author_fellow_id: "F-OTHER" } },
      { type: "conflict.resolved", change: {}, version: 1 },
      { type: "conflict.resolved", change: { conflict_id: "CF-OTHER" } },
      { type: "object.retracted", change: { retraction_id: "R-OTHER" } },
      { type: "object.retracted", change: { retraction_kind: "verified" } },
      { type: "object.retracted", change: { problem_id: "P-OTHER" } },
      {
        type: "object.retracted",
        change: { ...scientificWithdrawal, claim_id: "C-1", claim_version: 0 },
      },
      {
        type: "object.retracted",
        change: { ...scientificWithdrawal, hypothesis_id: "H-1", target_digest: "sha256:bad" },
      },
      {
        type: "object.retracted",
        change: { ...scientificWithdrawal, hypothesis_id: "H-1", target_kind: "review" },
      },
      {
        type: "object.retracted",
        change: { ...scientificWithdrawal, hypothesis_id: "H-1", claim_id: "C-1" },
      },
      { type: "object.retracted", change: { target_event_id: "E-SOURCE-PUBLICATION" } },
      { type: "synthesis.created", change: { problem_id: "P-OTHER" } },
      { type: "synthesis.created", change: { covers_through: 2 } },
      {
        type: "synthesis.created",
        change: { anchors: [{ target_kind: "claim", target_id: "C-1", target_seq: 2 }] },
      },
      {
        type: "synthesis.created",
        change: { anchors: [{ target_kind: "claim", target_id: "C-1", private_context: PRIVATE }] },
      },
    ];
    for (const row of cases) {
      const publication = settlementPublications.find((item) => item.type === row.type);
      if (publication === undefined) throw new Error("missing scientific history fixture");
      const f = fixture();
      try {
        await f.append("claim.created", "claim", "C-1", claim("C-1", "The original public claim."));
        await f.append(
          publication.type,
          publication.kind,
          row.id ?? publication.id,
          { ...publication.payload, ...row.change },
          row.version ?? publication.version ?? 1,
        );
        const result = await f.read({ after: 1 });
        expect(result.records[0].content_omitted).toBe("content_unavailable");
        expect(result.records[0].content).toBe(null);
        expect(result.body).not.toContain(PRIVATE);
      } finally {
        f.sql.close();
      }
    }
  });

  test("an empty cut is complete, but a missing public sequence cannot mint a successful continuation", async () => {
    const f = fixture();
    try {
      expect((await f.read()).control).toMatchObject({
        records: 0,
        next_after: null,
        has_more: false,
      });
      await f.append("claim.created", "claim", "C-1", claim("C-1", "First public claim"));
      await f.append("review.created", "review", "R-2", review());
      f.sql.prepare("DELETE FROM events WHERE seq=1").run();
      await expect(f.read()).rejects.toThrow("EVENT_TAIL_UNAVAILABLE");
    } finally {
      f.sql.close();
    }
  });

  test("continuation contracts reject unpinned, backwards and unsafe cursors", () => {
    expect(FullPackQuerySchema.safeParse({ profile: "full" }).success).toBe(true);
    expect(FullPackQuerySchema.safeParse({ profile: "full", after: 2, through: 9 }).success).toBe(
      true,
    );
    for (const value of [
      { profile: "full", after: 1 },
      { profile: "full", after: 3, through: 2 },
      { profile: "working", after: 0, through: 2 },
      { profile: "full", through: Number.MAX_SAFE_INTEGER + 1 },
    ])
      expect(FullPackQuerySchema.safeParse(value).success).toBe(false);
    expect(
      FullPackPageSchema.safeParse({
        control: "full_pack_page",
        after: 1,
        through: 3,
        next_after: 3,
        has_more: false,
        records: 1,
      }).success,
    ).toBe(false);
    expect(
      FullPackPageSchema.safeParse({
        control: "full_pack_page",
        after: 1,
        through: 3,
        next_after: 1,
        has_more: true,
        records: 0,
      }).success,
    ).toBe(false);
  });
});
